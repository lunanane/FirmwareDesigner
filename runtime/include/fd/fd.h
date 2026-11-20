// FirmwareDesigner runtime: the few types shared by generated patches,
// node implementations and target shells.
//
// Deliberately tiny. Generated code is plain C++ that calls node methods
// directly, so there is no graph interpreter, no virtual dispatch and no heap
// at run time. See docs/ARCHITECTURE.md.

#ifndef FD_FD_H_
#define FD_FD_H_

#include <stddef.h>
#include <stdint.h>

// Largest block a generated Patch::process() accepts. Target shells split
// larger host blocks. Buffers that cross a block-method boundary are stack
// arrays of this size.
#ifndef FD_MAX_BLOCK
#define FD_MAX_BLOCK 48
#endif

#if defined(__GNUC__)
#define FD_INLINE inline __attribute__((always_inline))
#else
#define FD_INLINE inline
#endif

namespace fd {

// Orders memory between the ui side (main loop) and the audio side (an
// interrupt or another thread): nodes that hand data across write it, then
// Barrier(), then publish the index / sequence number that makes it visible.
FD_INLINE void Barrier() {
#if defined(__arm__)
  __asm volatile("dmb" ::: "memory");
#else
  __atomic_thread_fence(__ATOMIC_SEQ_CST);
#endif
}

// Handed to every node's init().
struct Context {
  float sampleRate;
  int maxBlock;
  // Per-instance random seed, 0 = none. Nodes with a "seed" prop add it to the prop (hxv.*), so identical
  // plugin instances (poly voices) get distinct noise / LFO / drift state. Set by Patch::init(sr, seed).
  uint32_t seed = 0;
};

// Units understood by target shells (NT parameter units, editor display).
enum Unit : uint8_t {
  kUnitNone = 0,
  kUnitPercent,
  kUnitHz,
  kUnitSemitones,
  kUnitDb,
  kUnitMs,
  kUnitSeconds,
  kUnitVolts,
  kUnitEnum,
};

// One io.param node. Values are in real units (floats); a shell maps its
// controls onto [min, max].
struct ParamInfo {
  const char* name;
  float min;
  float max;
  float def;
  uint8_t unit;
  uint8_t decimals;          // display / NT fixed-point scaling hint
  const char* const* enumStrings;  // non-null for enum params
};

// One io.cv_in node: a CV jack, in volts.
struct CvInfo {
  const char* name;
  uint8_t mode;              // 0 bipolar5, 1 unipolar5, 2 unipolar10, 3 voct, 4 gate
};

// Screen UI (see fd/canvas.h): one ui.page node, and one encoder / button.
struct Canvas;
struct PageInfo {
  const char* title;
  int w, h;                  // pixels
  int showOn;                // the state index it shows on
};
struct UiInputInfo {
  const char* name;
  uint8_t kind;              // 0 encoder, 1 button
};

// One io.trigger node.
struct TriggerInfo {
  const char* name;
};

// A trigger buffer sampled once per block (audio-rate trigger into a block
// node): did it fire anywhere in the block?
FD_INLINE bool AnyTrue(const float* b, int n) {
  for (int i = 0; i < n; ++i) if (b[i] != 0.0f) return true;
  return false;
}

// Bump allocator over a caller-provided region (SDRAM on Daisy, DRAM on the
// disting NT). Generated init() carves node buffers out of it.
class Arena {
 public:
  Arena(void* base, size_t bytes)
      : p_(static_cast<uint8_t*>(base)), end_(p_ + (base ? bytes : 0)) {}
  void* take(size_t bytes, size_t align = 16) {
    uintptr_t a = (reinterpret_cast<uintptr_t>(p_) + (align - 1)) & ~(uintptr_t)(align - 1);
    uint8_t* q = reinterpret_cast<uint8_t*>(a);
    if (q + bytes > end_) return 0;
    p_ = q + bytes;
    return q;
  }
 private:
  uint8_t* p_;
  uint8_t* end_;
};

}  // namespace fd

#endif  // FD_FD_H_
