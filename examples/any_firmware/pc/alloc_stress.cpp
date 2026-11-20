// Stress test of lua_alloc.cc: real Lua code churns the arena (tables, strings, closures, garbage
// collection), runs a script into its byte budget, then into the arena's end, and checks that the
// allocator recovers every time and returns all memory when the state closes.
//
//   alloc_stress            exit code 0 = ok

#include <stdio.h>
#include <string.h>

#include "../fd_app.h"
#include "../fd_config.h"
#include "fd/lua_node.h"
#include "lua.hpp"
#include "lua_shim.h"

namespace {

int g_fail = 0;
void Check(bool ok, const char* what) {
  if (!ok) {
    printf("FAIL: %s\n", what);
    ++g_fail;
  }
}

// Runs `code` in a fresh state with this budget; returns the pcall status and the error text.
int Run(fd::LuaScript& s, const char* code, char* err, size_t errN) {
  lua_State* L = fd::shim::NewState(&s);
  if (!L) {
    snprintf(err, errN, "no state");
    return -1;
  }
  luaL_requiref(L, "_G", luaopen_base, 1);
  luaL_requiref(L, "table", luaopen_table, 1);
  luaL_requiref(L, "string", luaopen_string, 1);
  lua_pop(L, 3);
  int rc = luaL_loadstring(L, code) || lua_pcall(L, 0, 0, 0);
  snprintf(err, errN, "%s", rc ? lua_tostring(L, -1) : "");
  lua_close(L);
  return rc;
}

}  // namespace

int main() {
  char err[200];
  uint32_t arena = 0, used0 = 0, peak0 = 0;
  fd_lua_get_stats(&arena, &used0, &peak0);

  // 1. churn: many small objects of mixed sizes, kept and dropped, with full collections between rounds
  {
    fd::LuaScript s;
    s.budget_.cap = FD_LUA_SCRIPT_CAP;
    const int rc = Run(s,
        "local keep = {}\n"
        "for round = 1, 40 do\n"
        "  for i = 1, 200 do\n"
        "    local t = {i, tostring(i) .. string.rep('x', i % 37), {i}}\n"
        "    if i % 3 == 0 then keep[#keep + 1] = t end\n"
        "    if i % 50 == 0 then local f = function() return t end; keep[#keep + 1] = f end\n"
        "  end\n"
        "  for i = #keep, 1, -2 do table.remove(keep, i) end\n"
        "  if #keep > 300 then keep = {} end\n"
        "  collectgarbage()\n"
        "end\n"
        "local s = ''\n"
        "for i = 1, 300 do s = s .. 'ab' end\n"                  // a string that grows: realloc in place and by moving
        "assert(#s == 600)\n",
        err, sizeof err);
    Check(rc == 0, "churn script ran");
    if (rc) printf("  %s\n", err);
    Check(s.budget_.used == 0, "the state's budget is back to 0 after close");
  }
  uint32_t used1 = 0, peak1 = 0;
  fd_lua_get_stats(&arena, &used1, &peak1);
  Check(used1 == used0, "every arena byte is free again after the churn (blocks coalesced back)");

  // 2. the byte budget: a script that allocates without end must fail with "not enough memory",
  //    catchably, and the same state must keep working afterwards.
  {
    fd::LuaScript s;
    s.budget_.cap = 16 * 1024;
    const int rc = Run(s,
        "local t = {}\n"
        "local ok, e = pcall(function() while true do t[#t + 1] = string.rep('y', 100) .. #t end end)\n"
        "assert(not ok and tostring(e):find('memory'), 'expected a memory error, got ' .. tostring(e))\n"
        "t = nil; collectgarbage()\n"
        "local u = {}; for i = 1, 100 do u[i] = i end\n",       // still alive and allocating
        err, sizeof err);
    Check(rc == 0, "the budget stops a runaway script and the state survives");
    if (rc) printf("  %s\n", err);
    Check(s.budget_.peak <= 16 * 1024, "the budget was never exceeded");
  }
  fd_lua_get_stats(&arena, &used1, &peak1);
  Check(used1 == used0, "the arena is whole after the budget test");

  // 3. the arena itself: two scripts with a budget larger than their share, so the ARENA runs out first
  {
    fd::LuaScript a, b;
    a.budget_.cap = b.budget_.cap = 0xFFFFFFFFu / 2;
    lua_State* La = fd::shim::NewState(&a);
    lua_State* Lb = fd::shim::NewState(&b);
    Check(La && Lb, "two states share the arena");
    luaL_requiref(La, "_G", luaopen_base, 1);
    luaL_requiref(Lb, "_G", luaopen_base, 1);
    lua_pop(La, 1);
    lua_pop(Lb, 1);
    const char* hog = "local t = {} local ok = pcall(function() while true do t[#t + 1] = {1, 2, 3, #t} end end) t = nil collectgarbage() return ok";
    Check(!(luaL_loadstring(La, hog) || lua_pcall(La, 0, 1, 0)) && lua_toboolean(La, -1) == 0, "A fills the arena and gets a memory error, not a crash");
    lua_pop(La, 1);
    Check(!(luaL_loadstring(Lb, "local t = {} for i = 1, 500 do t[i] = {i} end return #t") || lua_pcall(Lb, 0, 1, 0)) && lua_tointeger(Lb, -1) == 500,
          "B allocates fine once A has released its memory");
    lua_close(La);
    lua_close(Lb);
  }
  fd_lua_get_stats(&arena, &used1, &peak1);
  Check(used1 == used0, "the arena is whole after the arena-exhaustion test");

  printf("lua_alloc stress: %s (arena %u bytes, peak %u)\n", g_fail ? "FAILED" : "ok", arena, peak1);
  return g_fail ? 1 : 0;
}
