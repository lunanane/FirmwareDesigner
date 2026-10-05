// Phase accumulator and sine (Plaits' interpolated sine table).

#ifndef FD_NODES_OSC_PHASOR_H_
#define FD_NODES_OSC_PHASOR_H_

#include "fd/fd.h"
#include "plaits/dsp/oscillator/sine_oscillator.h"

/*@fd-node
{
  "type": "osc.phasor",
  "label": "Phasor",
  "category": "Source",
  "doc": "Ramp 0..1 at frequency f (normalised, Hz / sample rate). reset (trigger) restarts at phase 0.",
  "cpp": "fd::nodes::Phasor",
  "inputs": [
    {"name": "reset", "type": "trig", "default": false},
    {"name": "f", "type": "float", "default": 0.01, "min": 0, "max": 0.5}
  ],
  "outputs": [
    {"name": "phase", "type": "float"}
  ],
  "methods": [
    {"name": "tick", "rate": "audio", "in": ["reset", "f"], "out": ["phase"]}
  ]
}
@*/

/*@fd-node
{
  "type": "osc.sine_shape",
  "label": "Sine (of phase)",
  "category": "Source",
  "doc": "sin(2 pi phase) from Plaits' 512-point sine table with linear interpolation.",
  "include": "osc/phasor.h",
  "inputs": [
    {"name": "phase", "type": "float", "default": 0}
  ],
  "outputs": [
    {"name": "out", "type": "float", "expr": "plaits::Sine({phase})"}
  ]
}
@*/

namespace fd {
namespace nodes {

struct Phasor {
  float phase;
  void init(const Context&) { phase = 0.0f; }
  FD_INLINE void tick(bool reset, float f, float& out) {
    if (reset) phase = 0.0f;
    out = phase;
    phase += f;
    if (phase >= 1.0f) phase -= 1.0f;
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_OSC_PHASOR_H_
