// Six free-running square oscillators summed: the 808's "metallic noise"
// (6 Schmitt-trigger oscillators), as in Plaits' SquareNoise. 32-bit phase
// accumulators, so the pitch is exact and aliasing is part of the sound.

#ifndef FD_NODES_OSC_SQUARE_BANK_H_
#define FD_NODES_OSC_SQUARE_BANK_H_

#include <stdint.h>

#include "fd/fd.h"

/*@fd-node
{
  "type": "osc.square_bank6",
  "label": "Square Bank x6",
  "category": "Source",
  "doc": "Sum of 6 square waves at f0 * r0..r5 (each capped below Nyquist). Defaults are the 808 hi-hat ratios (nominal f0 414 Hz). Output -1 .. 0.98.",
  "cpp": "fd::nodes::SquareBank6",
  "inputs": [
    {"name": "f0", "type": "float", "default": 0.0086, "min": 0, "max": 0.25},
    {"name": "r0", "type": "float", "default": 1.0, "max": 8},
    {"name": "r1", "type": "float", "default": 1.304, "max": 8},
    {"name": "r2", "type": "float", "default": 1.466, "max": 8},
    {"name": "r3", "type": "float", "default": 1.787, "max": 8},
    {"name": "r4", "type": "float", "default": 1.932, "max": 8},
    {"name": "r5", "type": "float", "default": 2.536, "max": 8}
  ],
  "outputs": [
    {"name": "out", "type": "float"}
  ],
  "methods": [
    {"name": "tune", "rate": "auto", "in": ["f0", "r0", "r1", "r2", "r3", "r4", "r5"], "out": []},
    {"name": "tick", "rate": "audio", "in": [], "out": ["out"]}
  ]
}
@*/

namespace fd {
namespace nodes {

struct SquareBank6 {
  uint32_t phase[6];
  uint32_t increment[6];

  void init(const Context&) {
    for (int i = 0; i < 6; ++i) phase[i] = increment[i] = 0;
  }
  FD_INLINE void set(int i, float f0, float ratio) {
    float f = f0 * ratio;
    if (f >= 0.499f) f = 0.499f;
    increment[i] = static_cast<uint32_t>(f * 4294967296.0f);
  }
  FD_INLINE void tune(float f0, float r0, float r1, float r2, float r3, float r4, float r5) {
    set(0, f0, r0); set(1, f0, r1); set(2, f0, r2);
    set(3, f0, r3); set(4, f0, r4); set(5, f0, r5);
  }
  FD_INLINE void tick(float& out) {
    uint32_t noise = 0;
    for (int i = 0; i < 6; ++i) {
      phase[i] += increment[i];
      noise += phase[i] >> 31;
    }
    out = 0.33f * static_cast<float>(noise) - 1.0f;
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_OSC_SQUARE_BANK_H_
