// Hermod side of runtime/src/lua_shim.h. The plugin has no libc of its own: the allocator and the
// log are firmware services (hxp_abi.h: hx_lua_alloc with an hx_lua_budget_t, hx_log).

#include <stddef.h>
#include <stdint.h>

extern "C" {
#include <hxp_abi.h>   // a C header: the hx_* services are C functions
}

#include "../lua_shim.h"

namespace fd {
namespace shim {

// The firmware's default per-script cap in COMPOSER mode (design/APPS.md); the firmware may raise
// it (128 KB in APPS mode) by its own choice when it sees the budget: it owns the cap field only
// through this initial value.
const uint32_t kMemCap = 48 * 1024;

// hx_lua_budget_t is {used, peak, cap}: LuaBudget has the same layout.
static_assert(sizeof(LuaBudget) == sizeof(hx_lua_budget_t), "LuaBudget must match hx_lua_budget_t");
static_assert(offsetof(LuaBudget, used) == offsetof(hx_lua_budget_t, used) &&
              offsetof(LuaBudget, peak) == offsetof(hx_lua_budget_t, peak) &&
              offsetof(LuaBudget, cap) == offsetof(hx_lua_budget_t, cap), "LuaBudget field order");

lua_State* NewState(LuaScript* s) {
  return lua_newstate(reinterpret_cast<lua_Alloc>(hx_lua_alloc), reinterpret_cast<hx_lua_budget_t*>(&s->budget_));
}

void Log(const char* line) { hx_log(line); }

}  // namespace shim
}  // namespace fd
