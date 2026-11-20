// Implementation of fd::LuaScript (fd/lua_node.h): one Lua 5.4 state per script
// node, the same Lua the Hermod firmware runs. Shared by every target: the host
// preview links third_party/lua (lua_all.c); the Hermod plugin calls the firmware's
// copy through its export table. The target supplies the allocator and the log
// (runtime/src/lua_shim.h) and the sample library (fd/samples.h).
//
// Main loop only: nothing here runs in the audio context (Lua numbers are doubles; on
// the Hermod the compiler's soft-double helpers are only allowed in this file's object).
//
// Deterministic on purpose, so preview renders repeat exactly:
//   - math.random is seeded from the patch seed;
//   - the string-hash seed is fixed (lua_all.c defines luai_makeseed);
//   - scripts cannot reach files (no io / os / package, no dofile / loadfile).

#include <setjmp.h>
#include <stdio.h>
#include <string.h>

#include "lua_shim.h"

namespace fd {
namespace {

LuaScript* Self(lua_State* L) { return *static_cast<LuaScript**>(lua_getextraspace(L)); }

int Clamp(lua_Integer v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : int(v); }

// ---- grid ----
int L_grid_led(lua_State* L) {
  Self(L)->draw_.set(int(luaL_checkinteger(L, 1)) - 1, int(luaL_checkinteger(L, 2)) - 1, Clamp(luaL_optinteger(L, 3, 15), 0, 15));
  return 0;
}
int L_grid_led_all(lua_State* L) {
  LuaScript* s = Self(L);
  const int l = Clamp(luaL_optinteger(L, 1, 0), 0, 15);
  for (int y = 0; y < s->draw_.h; ++y)
    for (int x = 0; x < s->draw_.w; ++x) s->draw_.level[y][x] = uint8_t(l);
  return 0;
}
int L_grid_refresh(lua_State* L) {
  LuaScript* s = Self(L);
  s->shown_ = s->draw_;
  return 0;
}
int L_grid_size_x(lua_State* L) { lua_pushinteger(L, Self(L)->draw_.w); return 1; }
int L_grid_size_y(lua_State* L) { lua_pushinteger(L, Self(L)->draw_.h); return 1; }

// ---- sample library (1-based) ----
int L_folders(lua_State* L) { lua_pushinteger(L, samples::folders()); return 1; }
int L_folder_name(lua_State* L) { lua_pushstring(L, samples::folderName(int(luaL_checkinteger(L, 1)) - 1)); return 1; }
int L_count(lua_State* L) { lua_pushinteger(L, samples::files(int(luaL_checkinteger(L, 1)) - 1)); return 1; }
int L_name(lua_State* L) {
  lua_pushstring(L, samples::fileName(int(luaL_checkinteger(L, 1)) - 1, int(luaL_checkinteger(L, 2)) - 1));
  return 1;
}

// One log line "[chunk] arg\targ...", cut at 200 characters.
int L_print(lua_State* L) {
  const int n = lua_gettop(L);
  char line[200];
  int len = snprintf(line, sizeof line, "[%s] ", Self(L)->chunk_);
  if (len < 0 || len >= int(sizeof line)) len = int(sizeof line) - 1;
  for (int i = 1; i <= n; ++i) {
    size_t k;
    const char* s = luaL_tolstring(L, i, &k);
    if (i > 1 && len < int(sizeof line) - 1) line[len++] = '\t';
    const int room = int(sizeof line) - 1 - len;
    const int m = int(k) < room ? int(k) : room;
    memcpy(line + len, s, size_t(m));
    len += m;
    lua_pop(L, 1);
  }
  line[len] = 0;
  shim::Log(line);
  return 0;
}

// Player objects for play outputs. The C side reads their fields after every
// frame (Out(PlayCmd&)); positions are fractions of the file, folders and
// files 1-based (0 = none).
const char kPrelude[] = R"LUA(
local Player = {}
Player.__index = Player
function Player:sample(folder, file) self.folder, self.file = folder or 0, file or 0 end
function Player:start() self.play = true end
function Player:stop() self.play = false end
function Player:cut(pos, quant)
  self.cut_seq = (self.cut_seq + 1) % 65536
  self.cut_pos, self.cut_quant = pos, quant and true or false
end
function Player:loop(lo, hi, dir) self.lo, self.hi, self.dir = lo or 0, hi or 1, dir or 1 end
function Player:speed(x) self.rate = x end
function Player:level(x) self.gain = x end
function __fd_player()
  return setmetatable({folder = 0, file = 0, play = false, dir = 1, lo = 0, hi = 1, rate = 1, gain = 1,
                       cut_seq = 0, cut_pos = 0, cut_quant = false}, Player)
end
dofile, loadfile = nil, nil
local load_ = load
load = function(chunk, name, mode, env) return load_(chunk, name, "t", env) end   -- text chunks only
)LUA";

// A callback may run at most kBudget * 10000 VM instructions (about 2 ms of
// a Cortex-M7): a runaway loop becomes a script error instead of a hung ui.
constexpr uint32_t kBudget = 200;
// Over budget: a Lua error, which a script could catch with pcall and loop
// on; at twice the budget the protected call is left by longjmp and the state
// is closed (LuaScript::Run / load), which no script can catch.
void CountHook(lua_State* L, lua_Debug*) {
  LuaScript* s = Self(L);
  if (++s->hookTicks_ <= kBudget) return;
  if (s->hookTicks_ > 2 * kBudget && s->escape_) longjmp(*static_cast<jmp_buf*>(s->escape_), 1);
  luaL_error(L, "script took too long (over %d million instructions in one call)", int(kBudget / 100));
}

int Traceback(lua_State* L) {
  luaL_traceback(L, L, lua_tostring(L, 1), 1);
  return 1;
}

double Field(lua_State* L, const char* k, double def) {
  lua_getfield(L, -1, k);
  double v = def;
  if (lua_isboolean(L, -1)) v = lua_toboolean(L, -1) ? 1.0 : 0.0;
  else if (lua_isnumber(L, -1)) v = lua_tonumber(L, -1);
  lua_pop(L, 1);
  return v;
}

}  // namespace

void LuaScript::init(const Context& ctx) { seed_ = ctx.seed; }

// Every Lua API call runs inside a protected call (Setup at load, Frame per
// ui frame): an error anywhere, including out of memory, becomes a script
// error, never an abort of the host / the device.

namespace {

// load(): libraries, bindings, the prelude, the inp / out tables, the script.
// Arguments: the script text as light userdata, its length.
int Setup(lua_State* L) {
  LuaScript* s = Self(L);
  const char* src = static_cast<const char*>(lua_touserdata(L, 1));
  const size_t n = size_t(lua_tointeger(L, 2));
  static const luaL_Reg kLibs[] = {{LUA_GNAME, luaopen_base}, {LUA_COLIBNAME, luaopen_coroutine},
                                   {LUA_TABLIBNAME, luaopen_table}, {LUA_STRLIBNAME, luaopen_string},
                                   {LUA_MATHLIBNAME, luaopen_math}, {LUA_UTF8LIBNAME, luaopen_utf8}};
  for (const luaL_Reg& lib : kLibs) {
    luaL_requiref(L, lib.name, lib.func, 1);
    lua_pop(L, 1);
  }
  static const luaL_Reg kFns[] = {{"grid_led", L_grid_led}, {"grid_led_all", L_grid_led_all},
                                  {"grid_refresh", L_grid_refresh}, {"grid_size_x", L_grid_size_x},
                                  {"grid_size_y", L_grid_size_y}, {"print", L_print}};
  for (const luaL_Reg& f : kFns) lua_register(L, f.name, f.func);
  static const luaL_Reg kSamples[] = {{"folders", L_folders}, {"folder_name", L_folder_name},
                                      {"count", L_count}, {"name", L_name}, {nullptr, nullptr}};
  luaL_newlib(L, kSamples);
  lua_setglobal(L, "samples");

  lua_getglobal(L, "math");
  lua_getfield(L, -1, "randomseed");
  lua_pushinteger(L, lua_Integer(s->seed_));
  lua_call(L, 1, 0);
  lua_pop(L, 1);

  if (luaL_loadbufferx(L, kPrelude, sizeof kPrelude - 1, "=prelude", "t") != LUA_OK) return lua_error(L);
  lua_call(L, 0, 0);
  lua_newtable(L);
  lua_pushvalue(L, -1);
  lua_setglobal(L, "inp");
  s->refInp_ = luaL_ref(L, LUA_REGISTRYINDEX);
  lua_newtable(L);
  for (int k = s->nIn_; k < s->nPorts_; ++k) {
    if (s->types_[k] != LuaScript::kPlay) continue;
    lua_getglobal(L, "__fd_player");
    lua_call(L, 0, 1);
    lua_setfield(L, -2, s->names_[k]);
  }
  lua_pushvalue(L, -1);
  lua_setglobal(L, "out");
  s->refOut_ = luaL_ref(L, LUA_REGISTRYINDEX);

  char name[64];
  snprintf(name, sizeof name, "=%s", s->chunk_);
  if (luaL_loadbufferx(L, src, n, name, "t") != LUA_OK) return lua_error(L);
  lua_call(L, 0, 0);
  return 0;
}

// Calls global fn with the given ints, if it is a function.
void CallIf(lua_State* L, const char* fn, int nargs, const int* args) {
  if (lua_getglobal(L, fn) != LUA_TFUNCTION) {
    lua_pop(L, 1);
    return;
  }
  for (int i = 0; i < nargs; ++i) lua_pushinteger(L, args[i]);
  Self(L)->hookTicks_ = 0;
  lua_call(L, nargs, 0);
}

lua_Number Clamped(lua_Number v, lua_Number lo, lua_Number hi) { return !(v >= lo) ? lo : v > hi ? hi : v; }   // NaN -> lo

// One ui frame: inputs into inp, the callbacks, outputs back into the C caches.
int Frame(lua_State* L) {
  LuaScript* s = Self(L);
  lua_rawgeti(L, LUA_REGISTRYINDEX, s->refInp_);
  for (int k = 0; k < s->nIn_; ++k) {
    switch (s->types_[k]) {
      case LuaScript::kFloat: lua_pushnumber(L, s->num_[k]); break;
      case LuaScript::kInt: lua_pushinteger(L, lua_Integer(s->num_[k])); break;
      case LuaScript::kBool:
      case LuaScript::kTrig: lua_pushboolean(L, s->num_[k] != 0.0f); break;
      default: continue;
    }
    lua_setfield(L, -2, s->names_[k]);
  }
  lua_pop(L, 1);

  if (!s->started_) {
    s->started_ = true;
    CallIf(L, "init", 0, nullptr);
  }
  if (s->keys_) {
    for (int i = 0; i < s->keys_->n; ++i) {
      const int a[3] = {s->keys_->ev[i].x + 1, s->keys_->ev[i].y + 1, s->keys_->ev[i].z};
      CallIf(L, "event_grid", 3, a);
    }
  }
  for (int k = 0; k < s->nIn_; ++k) {
    if (s->types_[k] != LuaScript::kTrig || !s->trig_[k]) continue;
    s->trig_[k] = false;
    char fn[40];
    snprintf(fn, sizeof fn, "on_%s", s->names_[k]);
    CallIf(L, fn, 0, nullptr);
  }
  const int now[1] = {int(s->now_)};
  CallIf(L, "tick", 1, now);

  lua_rawgeti(L, LUA_REGISTRYINDEX, s->refOut_);
  for (int k = s->nIn_; k < s->nPorts_; ++k) {
    const LuaScript::PortType t = s->types_[k];
    if (t == LuaScript::kLeds) continue;
    lua_getfield(L, -1, s->names_[k]);
    if (t == LuaScript::kPlay) {
      if (lua_istable(L, -1)) {
        PlayCmd& c = s->play_[k];
        c.folder = int16_t(Clamped(Field(L, "folder", 0), 0, 4096) - 1);
        c.file = int16_t(Clamped(Field(L, "file", 0), 0, 4096) - 1);
        c.play = Field(L, "play", 0) != 0.0;
        c.dir = Field(L, "dir", 1) < 0 ? -1 : 1;
        c.lo = float(Clamped(Field(L, "lo", 0), 0, 1));
        c.hi = float(Clamped(Field(L, "hi", 1), 0, 1));
        c.speed = float(Clamped(Field(L, "rate", 1), 0, 16));
        c.level = float(Clamped(Field(L, "gain", 1), 0, 4));
        c.cutSeq = uint16_t(uint32_t(Clamped(Field(L, "cut_seq", 0), 0, 4294967295.0)) & 0xFFFFu);
        c.cutPos = float(Clamped(Field(L, "cut_pos", 0), 0, 1));
        c.cutQuant = Field(L, "cut_quant", 0) != 0.0;
      }
    } else if (lua_isnumber(L, -1)) {
      s->num_[k] = float(lua_tonumber(L, -1));
    } else if (lua_isboolean(L, -1)) {
      s->num_[k] = lua_toboolean(L, -1) ? 1.0f : 0.0f;
    }
    lua_pop(L, 1);
    if (t == LuaScript::kTrig) {                       // a trig output fires once per set
      lua_pushnil(L);
      lua_setfield(L, -2, s->names_[k]);
    }
  }
  lua_pop(L, 1);
  return 0;
}

}  // namespace

void LuaScript::load(const char* src, size_t n, const char* chunk, const char* ports) {
  if (L_) lua_close(static_cast<lua_State*>(L_));
  L_ = nullptr;
  chunk_ = chunk;
  started_ = failed_ = false;
  err_[0] = 0;
  keys_ = nullptr;
  budget_ = LuaBudget();
  budget_.cap = shim::kMemCap;
  draw_.w = shown_.w = 16;
  draw_.h = shown_.h = 8;
  draw_.clear();
  shown_.clear();

  // Ports: "a:float,b:keys|c:leds,d:playcmd" (scriptDef in library.mjs validates
  // names and counts; a malformed string here only drops ports).
  nIn_ = nPorts_ = 0;
  static const char* const kTypes[] = {"float", "int", "bool", "trig", "keys", "leds", "playcmd"};
  bool outputs = false;
  for (const char* p = ports; *p && nPorts_ < kMaxPorts;) {
    if (*p == '|') { outputs = true; ++p; continue; }
    if (*p == ',') { ++p; continue; }
    const char* colon = strchr(p, ':');
    if (!colon) break;
    size_t nl = size_t(colon - p);
    if (nl >= sizeof names_[0]) nl = sizeof names_[0] - 1;
    memcpy(names_[nPorts_], p, nl);
    names_[nPorts_][nl] = 0;
    const char* t = colon + 1;
    size_t tl = strcspn(t, ",|");
    types_[nPorts_] = kFloat;
    for (int k = 0; k < 7; ++k)
      if (strlen(kTypes[k]) == tl && !strncmp(t, kTypes[k], tl)) types_[nPorts_] = PortType(k);
    num_[nPorts_] = 0.0f;
    trig_[nPorts_] = false;
    play_[nPorts_] = PlayCmd();
    if (!outputs) ++nIn_;
    ++nPorts_;
    p = t + tl;
  }

  lua_State* L = shim::NewState(this);
  if (!L) {
    snprintf(err_, sizeof err_, "out of memory");
    failed_ = true;
    return;
  }
  L_ = L;
  *static_cast<LuaScript**>(lua_getextraspace(L)) = this;
  lua_sethook(L, CountHook, LUA_MASKCOUNT, 10000);
  hookTicks_ = 0;
  jmp_buf jb;
  escape_ = &jb;
  if (setjmp(jb)) {
    escape_ = nullptr;
    lua_close(L);
    L_ = nullptr;
    Fail("script took too long while loading (and caught its own errors)");
    return;
  }
  lua_pushcfunction(L, Traceback);
  lua_pushcfunction(L, Setup);
  lua_pushlightuserdata(L, const_cast<char*>(src));
  lua_pushinteger(L, lua_Integer(n));
  const int st = lua_pcall(L, 2, 0, 1);
  escape_ = nullptr;
  if (st != LUA_OK) {
    char m[sizeof err_];
    snprintf(m, sizeof m, "load error: %s", lua_tostring(L, -1));
    lua_settop(L, 0);
    Fail(m);
    return;
  }
  lua_settop(L, 0);
}

// A failed script stops: its players go silent (play = false), the other
// outputs keep their last values, and the error is reported once. After a
// runaway (left by longjmp) the state is closed: it is not safe to call again.
void LuaScript::Fail(const char* msg) {
  if (msg != err_) snprintf(err_, sizeof err_, "%s", msg);
  char line[sizeof err_ + 32];
  snprintf(line, sizeof line, "[%s] %s", chunk_, err_);
  shim::Log(line);
  failed_ = true;
  for (int k = nIn_; k < nPorts_; ++k) play_[k].play = false;
}

LuaScript::~LuaScript() {
  if (L_) lua_close(static_cast<lua_State*>(L_));
}

// Inputs and outputs only touch the C-side caches; Frame() moves them in and
// out of Lua under protection.
void LuaScript::In(int k, float v) { if (k < kMaxPorts) num_[k] = v; }
void LuaScript::In(int k, int v) { if (k < kMaxPorts) num_[k] = float(v); }
void LuaScript::In(int k, bool v) {
  if (k >= kMaxPorts) return;
  num_[k] = v ? 1.0f : 0.0f;
  if (types_[k] == kTrig && v) trig_[k] = true;
}

void LuaScript::In(int, const GridKeys* v) {
  keys_ = v;
  if (v && (v->w != draw_.w || v->h != draw_.h)) {
    draw_.w = shown_.w = v->w < 1 ? 1 : v->w < kGridMaxW ? v->w : kGridMaxW;
    draw_.h = shown_.h = v->h < 1 ? 1 : v->h < kGridMaxH ? v->h : kGridMaxH;
  }
}

void LuaScript::Run() {
  ran_ = true;
  if (!L_ || failed_) return;
  lua_State* L = static_cast<lua_State*>(L_);
  jmp_buf jb;
  escape_ = &jb;
  if (setjmp(jb)) {                                  // a runaway that caught its own budget errors
    escape_ = nullptr;
    lua_close(L);
    L_ = nullptr;
    Fail("script took too long (and caught its own errors): stopped");
    return;
  }
  lua_pushcfunction(L, Traceback);
  lua_pushcfunction(L, Frame);
  hookTicks_ = 0;
  const int st = lua_pcall(L, 0, 0, -2);
  escape_ = nullptr;
  if (st != LUA_OK) {
    char m[sizeof err_];
    snprintf(m, sizeof m, "error: %s", lua_tostring(L, -1));
    Fail(m);
  }
  lua_settop(L, 0);
}

void LuaScript::Out(int k, float& v) { v = k < kMaxPorts ? num_[k] : 0.0f; }
void LuaScript::Out(int k, int& v) { v = k < kMaxPorts ? int(num_[k]) : 0; }
void LuaScript::Out(int k, bool& v) {
  if (k >= kMaxPorts) { v = false; return; }
  v = num_[k] >= 0.5f;
  if (types_[k] == kTrig) num_[k] = 0.0f;
}
void LuaScript::Out(int, const GridLeds*& v) { v = &shown_; }
void LuaScript::Out(int k, PlayCmd& v) { v = k < kMaxPorts ? play_[k] : PlayCmd(); }

}  // namespace fd
