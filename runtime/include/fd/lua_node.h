// Script nodes: a Lua script with typed ports, run on the ui rate (never in
// the audio callback). See docs/GRID_APPS.md, "A script file is a node type".
//
// Every scripts/**/*.lua file with an @fd-node header becomes a node type. The
// compiler embeds the script text in the patch and emits, per instance,
//
//   n_x.load(kLuaSrc_mlr, sizeof kLuaSrc_mlr - 1, "mlr.lua", "keys:keys,pos1:float|leds:leds,cmd1:playcmd");   // Patch::init
//   n_x.tick<NIN>(uiMs_, <inputs...>, <outputs...>);                                                       // Patch::ui
//
// This header is the same on every target and does not include Lua. The
// LuaScript methods below are one shared implementation, runtime/src/lua_node.cc, on every
// target; only the allocator and the log differ (runtime/src/lua_shim.h):
//   host preview  runtime/src/host/lua_shim.cc    (links third_party/lua)
//   Hermod        runtime/src/hermod/lua_shim.cc  (the firmware's Lua VM through the plugin
//                                                  export table, hx_lua_alloc with a budget)
//
// What a script sees (1-based grid coordinates, as monome iii):
//   inp.<name>                 the latest value of every float / int / bool input
//   out.<name> = v             float / int / bool outputs keep the last value set
//   out.<name>                 a playcmd output is a player object: :sample(folder, file),
//                              :start(), :stop(), :cut(pos, quant), :loop(lo, hi, dir),
//                              :speed(x), :level(x)  (positions are fractions 0..1)
//   init()                     once, before the first event
//   event_grid(x, y, z)        a key of the keys input (z 1 = press, 0 = release)
//   on_<name>()                a trig input fired this frame
//   tick(ms)                   every ui frame, ms = the shell's clock
//   grid_led(x, y, level), grid_led_all(level), grid_refresh(), grid_size_x(), grid_size_y()
//                              draw the leds output (shown after grid_refresh)
//   samples.folders(), samples.folder_name(f), samples.count(f), samples.name(f, i)
//                              the sample library (fd/samples.h), 1-based
//   print(...)                 the shell's log

#ifndef FD_LUA_NODE_H_
#define FD_LUA_NODE_H_

#include <stddef.h>
#include <stdint.h>

#include <type_traits>
#include <utility>

#include "fd/fd.h"
#include "fd/grid.h"
#include "fd/samples.h"

namespace fd {

// The Lua heap of one script: bytes in use, the peak, the cap. Layout = hx_lua_budget_t (Hermod).
struct LuaBudget {
  uint32_t used = 0, peak = 0, cap = 0;
};

class LuaScript {
 public:
  static constexpr int kMaxPorts = 32;
  enum PortType : uint8_t { kFloat, kInt, kBool, kTrig, kKeys, kLeds, kPlay };

  LuaScript() = default;
  LuaScript(const LuaScript&) = delete;
  LuaScript& operator=(const LuaScript&) = delete;
  ~LuaScript();
  void init(const Context& ctx);
  // ports: "in1:type,in2:type|out1:type,..." in the order tick() receives them.
  void load(const char* src, size_t n, const char* chunk, const char* ports);

  // NIN = number of inputs: the first NIN arguments are inputs, the rest
  // outputs (assigned after the script ran this frame).
  template <int NIN, class... A>
  void tick(uint32_t ms, A&&... a) {
    ran_ = false;
    now_ = ms;
    Dispatch<NIN>(std::index_sequence_for<A...>{}, std::forward<A>(a)...);
    if (!ran_) Run();
  }

  const char* error() const { return err_; }
  size_t memPeak() const { return budget_.peak; }

 private:
  template <int NIN, size_t... I, class... A>
  void Dispatch(std::index_sequence<I...>, A&&... a) {
    (Port<NIN, int(I)>(std::forward<A>(a)), ...);
  }
  template <int NIN, int K, class T>
  void Port(T&& v) {
    if constexpr (K < NIN) {
      In(K, v);
    } else {
      if (!ran_) Run();
      Out(K, v);
    }
  }
  void In(int k, float v);
  void In(int k, int v);
  void In(int k, bool v);
  void In(int k, const GridKeys* v);
  void Out(int k, float& v);
  void Out(int k, int& v);
  void Out(int k, bool& v);
  void Out(int k, const GridLeds*& v);
  void Out(int k, PlayCmd& v);
  void Run();
  void Fail(const char* msg);

 public:  // used by the Lua bindings (implementation detail)
  void* L_ = nullptr;                     // lua_State*
  int refInp_ = 0, refOut_ = 0;           // registry refs of the inp / out tables
  uint32_t seed_ = 0;
  const char* chunk_ = "script";
  int nIn_ = 0, nPorts_ = 0;
  char names_[kMaxPorts][24] = {};
  PortType types_[kMaxPorts] = {};
  float num_[kMaxPorts] = {};             // float / int / bool ports, as numbers
  bool trig_[kMaxPorts] = {};
  const GridKeys* keys_ = nullptr;
  PlayCmd play_[kMaxPorts];
  GridLeds draw_, shown_;
  bool ran_ = false, started_ = false, failed_ = false;
  uint32_t now_ = 0;
  char err_[160] = {0};
  LuaBudget budget_;                      // the allocator's accounting (cap set by load())
  uint32_t hookTicks_ = 0;
  void* escape_ = nullptr;               // jmp_buf* while a protected call runs (runaway scripts)                // instruction budget used by the running callback (x10000)
};

}  // namespace fd

#endif  // FD_LUA_NODE_H_
