// What the shared script runtime (runtime/src/lua_node.cc) needs from its target:
// the allocator behind the Lua state and a way to log one line. One implementation
// per target:
//   host    runtime/src/host/lua_shim.cc     realloc / free with a byte budget, stderr
//   hermod  runtime/src/hermod/lua_shim.cc   the firmware's hx_lua_alloc (budgeted, shared Lua
//                                            heap), hx_log; no stdio on the device
// The Lua library itself is the same 5.4.7 everywhere: third_party/lua on the host, the firmware's
// copy on the Hermod (reached through the plugin export table).

#ifndef FD_LUA_SHIM_H_
#define FD_LUA_SHIM_H_

#include "fd/lua_node.h"
#include "lua.hpp"

namespace fd {
namespace shim {

// A new Lua state whose allocator charges s->budget_ (cap already set by the caller: kMemCap).
lua_State* NewState(LuaScript* s);

// Per-script Lua heap cap in bytes (host: a share like the Hermod's; Hermod: 48 KB, as the firmware's default).
extern const uint32_t kMemCap;

// One log line (no newline), already formatted "[chunk] text".
void Log(const char* line);

}  // namespace shim
}  // namespace fd

#endif  // FD_LUA_SHIM_H_
