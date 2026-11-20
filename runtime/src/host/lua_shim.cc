// Host side of runtime/src/lua_shim.h: malloc with a per-script byte budget, log to stderr.

#include <stdio.h>
#include <stdlib.h>

#include "../lua_shim.h"

namespace fd {
namespace shim {

// Per script, like a share of the Hermod's Lua heap: past it, allocation
// fails and the script gets a (catchable, then fatal) memory error.
const uint32_t kMemCap = 192 * 1024;

namespace {

void* Alloc(void* ud, void* ptr, size_t osize, size_t nsize) {
  LuaBudget* b = static_cast<LuaBudget*>(ud);
  const size_t old = ptr ? osize : 0;       // with ptr == NULL, osize is a type tag
  if (nsize == 0) {
    free(ptr);
    b->used -= uint32_t(old);
    return nullptr;
  }
  if (nsize > old && b->used - old + nsize > b->cap) return nullptr;
  void* p = realloc(ptr, nsize);
  if (p) {
    b->used = uint32_t(b->used - old + nsize);
    if (b->used > b->peak) b->peak = b->used;
  }
  return p;
}

}  // namespace

lua_State* NewState(LuaScript* s) { return lua_newstate(Alloc, &s->budget_); }

void Log(const char* line) { fprintf(stderr, "%s\n", line); }

}  // namespace shim
}  // namespace fd
