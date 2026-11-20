// Implements runtime/src/lua_shim.h for a firmware with no usable malloc: the allocator behind
// every Lua state is a small first-fit allocator over ONE static arena, plus a per-script byte
// budget (fd::LuaBudget cap / used / peak, as fd/lua_node.h expects).
//
// Why not malloc: scripts run in the main loop for the life of the app, allocate and free in a
// random pattern (strings, tables, closures) and must fail cleanly ("not enough memory" inside
// the script, caught by its protected call) rather than corrupt the heap or hit a global heap
// you share with the rest of the firmware. A fixed arena has a known worst case, no
// fragmentation surprises across subsystems, and is easy to read in a map file.
//
// The allocator: boundary-tag, first-fit, with coalescing.
//   - The arena is a chain of blocks. Each block starts with an 8-byte header { size | used,
//     size of the previous block }; payloads are 8-byte aligned (Lua needs 8).
//   - Free blocks sit on one doubly linked free list (links stored in the payload, as arena
//     offsets). alloc scans it first-fit, splits the block if the rest is >= 16 bytes.
//   - free merges with the previous and the next block if they are free (O(1), thanks to the
//     prev-size field), so a long run does not fragment into crumbs.
//   - realloc grows in place when the next block is free, shrinks in place always (Lua
//     requires that shrinking never fails), else allocates, copies, frees.
// Lua's access pattern (many small blocks, a few big growing tables) suits first-fit well, and
// the free list is short in practice. Everything here runs in the MAIN context only (scripts
// never run in the audio callback), so there is no locking.
//
// The budget is counted in BYTES REQUESTED, like the desktop backend: `used` changes by
// (new size - old size), an allocation that would exceed `cap` fails. Actual arena use is a
// bit higher (headers, rounding); fd_lua_get_stats reports that.

#include <stdint.h>
#include <string.h>

#include "board.h"
#include "fd_app.h"
#include "fd_config.h"
#include "lua_shim.h"

namespace fd {
namespace shim {

const uint32_t kMemCap = FD_LUA_SCRIPT_CAP;

namespace {

static_assert(FD_LUA_ARENA_BYTES >= 4096 && FD_LUA_ARENA_BYTES % 8 == 0, "arena: a multiple of 8, at least 4 KB");

struct Blk {
  uint32_t size;            // bytes of the whole block, header included; bit 0 = in use
  uint32_t prev;            // size of the block before this one (0 for the first)
};
constexpr uint32_t kHdr = sizeof(Blk);                // 8
constexpr uint32_t kMinBlock = 16;                    // header + two list links
constexpr uint32_t kNone = 0xFFFFFFFFu;

alignas(8) uint8_t g_arena[FD_LUA_ARENA_BYTES];
bool g_init = false;
uint32_t g_freeHead = kNone;                          // offset of the first free block
uint32_t g_used = 0, g_peak = 0;                      // block bytes in use (headers included)

inline Blk* At(uint32_t off) { return reinterpret_cast<Blk*>(g_arena + off); }
inline uint32_t Off(const Blk* b) { return uint32_t(reinterpret_cast<const uint8_t*>(b) - g_arena); }
inline uint32_t Size(const Blk* b) { return b->size & ~1u; }
inline bool Used(const Blk* b) { return (b->size & 1u) != 0; }
inline uint32_t* Links(Blk* b) { return reinterpret_cast<uint32_t*>(b + 1); }   // [0] next, [1] prev (free blocks only)

void ListRemove(Blk* b) {
  uint32_t* l = Links(b);
  if (l[1] != kNone) Links(At(l[1]))[0] = l[0]; else g_freeHead = l[0];
  if (l[0] != kNone) Links(At(l[0]))[1] = l[1];
}
void ListPush(Blk* b) {
  uint32_t* l = Links(b);
  l[0] = g_freeHead;
  l[1] = kNone;
  if (g_freeHead != kNone) Links(At(g_freeHead))[1] = Off(b);
  g_freeHead = Off(b);
}

// The sentinel header at the very end marks "used, size 0": coalescing and scans stop there.
void InitArena() {
  g_init = true;
  const uint32_t total = FD_LUA_ARENA_BYTES - kHdr;
  Blk* first = At(0);
  first->size = total;                                // free
  first->prev = 0;
  Blk* end = At(total);
  end->size = 1;                                      // used, size 0
  end->prev = total;
  g_freeHead = kNone;
  ListPush(first);
}

inline Blk* Next(Blk* b) { return At(Off(b) + Size(b)); }
inline Blk* Prev(Blk* b) { return At(Off(b) - b->prev); }
inline uint32_t Need(size_t n) {
  const uint32_t r = uint32_t((n + kHdr + 7u) & ~size_t(7u));
  return r < kMinBlock ? kMinBlock : r;
}

void Account(int64_t d) {
  g_used = uint32_t(int64_t(g_used) + d);
  if (g_used > g_peak) g_peak = g_used;
}

// b is a block of `have` bytes that has just become ours (not on the list): keep `need`, give the rest back.
void SplitOff(Blk* b, uint32_t have, uint32_t need) {
  if (have - need >= kMinBlock) {
    b->size = need | 1u;
    Blk* rest = At(Off(b) + need);
    rest->size = have - need;                         // free
    rest->prev = need;
    Next(rest)->prev = Size(rest);
    // merge the rest with a free block behind it
    Blk* nx = Next(rest);
    if (!Used(nx)) {
      ListRemove(nx);
      rest->size += Size(nx);
      Next(rest)->prev = Size(rest);
    }
    ListPush(rest);
  } else {
    b->size = have | 1u;
    Next(b)->prev = have;                             // after a grow-in-place the neighbour behind must see the new size
  }
}

void* Alloc(size_t n) {
  if (!g_init) InitArena();
  if (n > FD_LUA_ARENA_BYTES) return nullptr;
  const uint32_t need = Need(n);
  for (uint32_t o = g_freeHead; o != kNone; o = Links(At(o))[0]) {
    Blk* b = At(o);
    if (Size(b) < need) continue;
    const uint32_t have = Size(b);
    ListRemove(b);
    SplitOff(b, have, need);
    Account(Size(b));
    return b + 1;
  }
  return nullptr;
}

void Free(void* p) {
  Blk* b = static_cast<Blk*>(p) - 1;
  Account(-int64_t(Size(b)));
  b->size = Size(b);                                  // free
  Blk* nx = Next(b);
  if (!Used(nx)) {                                    // merge forward
    ListRemove(nx);
    b->size += Size(nx);
  }
  if (b->prev) {
    Blk* pv = Prev(b);
    if (!Used(pv)) {                                  // merge backward
      ListRemove(pv);
      pv->size += Size(b);
      b = pv;
    }
  }
  Next(b)->prev = Size(b);
  ListPush(b);
}

// Resize a live block, in place if possible. Returns the new payload, or nullptr (the old block is untouched).
void* Realloc(void* p, size_t oldN, size_t newN) {
  Blk* b = static_cast<Blk*>(p) - 1;
  const uint32_t cur = Size(b), need = Need(newN);
  if (need <= cur) {                                  // shrink (never fails): give the tail back
    if (cur - need >= kMinBlock) {
      Account(-int64_t(cur - need));
      SplitOff(b, cur, need);
    }
    return p;
  }
  Blk* nx = Next(b);
  if (!Used(nx) && cur + Size(nx) >= need) {          // grow into the free block behind us
    const uint32_t have = cur + Size(nx);
    ListRemove(nx);
    Account(-int64_t(cur));
    SplitOff(b, have, need);
    Account(Size(b));
    return p;
  }
  void* q = Alloc(newN);                              // move
  if (!q) return nullptr;
  memcpy(q, p, oldN < newN ? oldN : newN);
  Free(p);
  return q;
}

// Lua's allocator contract (lua.h): ptr == NULL means a new block (osize is a type tag then);
// nsize == 0 frees; a shrink must succeed.
void* LuaAlloc(void* ud, void* ptr, size_t osize, size_t nsize) {
  LuaBudget* b = static_cast<LuaBudget*>(ud);
  const size_t old = ptr ? osize : 0;
  if (nsize == 0) {
    if (ptr) {
      Free(ptr);
      b->used -= uint32_t(old);
    }
    return nullptr;
  }
  if (nsize > old && b->used - old + nsize > b->cap) return nullptr;   // over this script's budget
  void* p = ptr ? Realloc(ptr, osize, nsize) : Alloc(nsize);
  if (p) {
    b->used = uint32_t(b->used - old + nsize);
    if (b->used > b->peak) b->peak = b->used;
  }
  return p;
}

}  // namespace

lua_State* NewState(LuaScript* s) { return lua_newstate(LuaAlloc, &s->budget_); }

void Log(const char* line) { board_log(line); }

}  // namespace shim
}  // namespace fd

extern "C" void fd_lua_get_stats(uint32_t* arena_bytes, uint32_t* used, uint32_t* peak) {
  if (arena_bytes) *arena_bytes = FD_LUA_ARENA_BYTES;
  if (used) *used = fd::shim::g_used;
  if (peak) *peak = fd::shim::g_peak;
}
