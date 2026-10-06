// White noise from stmlib's shared generator.
//
// stmlib::Random is one global LCG, so every noise node draws from the same
// sequence: changing the number or order of noise nodes changes the noise
// each one gets (as in the Mutable Instruments firmware).

#ifndef FD_NODES_CORE_NOISE_H_
#define FD_NODES_CORE_NOISE_H_

#include "fd/fd.h"
#include "stmlib/utils/random.h"

/*@fd-node
{
  "type": "noise.white",
  "label": "White Noise",
  "category": "Source",
  "doc": "Uniform white noise in [-1, 1) from stmlib::Random (shared global state).",
  "cpp": "fd::nodes::WhiteNoise",
  "globals": ["uint32_t stmlib::Random::rng_state_ = 1;"],
  "inputs": [],
  "outputs": [
    {"name": "out", "type": "float"},
    {"name": "uni", "type": "float", "doc": "unipolar 0..1 (the raw GetFloat)"}
  ],
  "methods": [
    {"name": "tick", "rate": "audio", "in": [], "out": ["out", "uni"]}
  ]
}
@*/

/*@fd-node
{
  "type": "noise.clocked",
  "label": "Clocked Noise",
  "category": "Source",
  "doc": "Sample-and-hold noise: a new random value in [-0.5, 0.5) each time the clock (rate f, cycles per sample) wraps. Low f = stepped random, high f = grainy noise.",
  "cpp": "fd::nodes::ClockedNoise",
  "globals": ["uint32_t stmlib::Random::rng_state_ = 1;"],
  "inputs": [
    {"name": "f", "type": "float", "default": 0.1, "min": 0, "max": 1}
  ],
  "outputs": [
    {"name": "out", "type": "float"}
  ],
  "methods": [
    {"name": "tick", "rate": "audio", "in": ["f"], "out": ["out"]}
  ]
}
@*/

namespace fd {
namespace nodes {

struct ClockedNoise {
  float clock, sample;
  void init(const Context&) { clock = sample = 0.0f; }
  FD_INLINE void tick(float f, float& out) {
    clock += f;
    if (clock >= 1.0f) {
      clock -= 1.0f;
      sample = stmlib::Random::GetFloat() - 0.5f;
    }
    out = sample;
  }
};

struct WhiteNoise {
  void init(const Context&) {}
  FD_INLINE void tick(float& out, float& uni) {
    uni = stmlib::Random::GetFloat();
    out = 2.0f * uni - 1.0f;
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_CORE_NOISE_H_
