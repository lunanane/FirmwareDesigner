// State-variable filter (stmlib::Svf), all outputs at once.
//
// Two methods: coeffs() runs at the rate of its inputs (once per block when
// f and q only depend on knobs, every sample when f is modulated), tick()
// runs every sample. That split is what lets the compiler hoist coefficient
// maths out of the sample loop exactly where hand-written Mutable
// Instruments code does.

#ifndef FD_NODES_FILTER_SVF_H_
#define FD_NODES_FILTER_SVF_H_

#include "fd/fd.h"
#include "stmlib/dsp/filter.h"

/*@fd-node
{
  "type": "filter.svf",
  "label": "SVF",
  "category": "Filter",
  "doc": "stmlib state-variable filter. f is normalised frequency (Hz / sample rate, < 0.5), q is resonance (0.5 = no peak).",
  "cpp": "fd::nodes::Svf<stmlib::FREQUENCY_{approx}>",
  "props": {
    "approx": {"type": "enum", "options": ["DIRTY", "FAST", "ACCURATE"], "default": "FAST",
               "doc": "tan() approximation used for the coefficient. DIRTY is cheapest."}
  },
  "inputs": [
    {"name": "f", "type": "float", "default": 0.01, "min": 0, "max": 0.49},
    {"name": "q", "type": "float", "default": 0.707, "min": 0.5, "max": 1000},
    {"name": "in", "type": "float", "default": 0}
  ],
  "outputs": [
    {"name": "lp", "type": "float"},
    {"name": "bp", "type": "float"},
    {"name": "hp", "type": "float"},
    {"name": "bp_norm", "type": "float", "doc": "bp scaled by 1/q"}
  ],
  "methods": [
    {"name": "coeffs", "rate": "auto", "in": ["f", "q"], "out": []},
    {"name": "tick", "rate": "audio", "in": ["in"], "out": ["lp", "bp", "hp", "bp_norm"]}
  ]
}
@*/

namespace fd {
namespace nodes {

template <stmlib::FrequencyApproximation approx>
struct Svf {
  stmlib::Svf svf;
  void init(const Context&) { svf.Init(); s1 = s2 = 0.0f; }
  FD_INLINE void coeffs(float f, float q) { svf.set_f_q<approx>(f, q); }
  FD_INLINE void tick(float in, float& lp, float& bp, float& hp, float& bp_norm) {
    // Same expression order as stmlib::Svf::Process.
    const float g = svf.g(), r = svf.r(), h = svf.h();
    hp = (in - r * s1 - g * s1 - s2) * h;
    bp = g * hp + s1;
    s1 = g * hp + bp;
    lp = g * bp + s2;
    s2 = g * bp + lp;
    bp_norm = bp * r;
  }
  float s1 = 0.0f, s2 = 0.0f;
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_FILTER_SVF_H_
