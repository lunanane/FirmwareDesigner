// Gate / trigger detection on a CV signal (Schmitt trigger).

#ifndef FD_NODES_CV_GATE_H_
#define FD_NODES_CV_GATE_H_

#include "fd/fd.h"

/*@fd-node
{
  "type": "cv.gate_to_trig",
  "label": "Gate → Trigger",
  "category": "CV",
  "doc": "Rising above `on` volts fires trig (one sample) and sets gate; falling below `off` re-arms. velocity = the level at the edge / 5 V, clamped to 0..1 (CV accents).",
  "cpp": "fd::nodes::GateToTrig",
  "inputs": [
    {"name": "volts", "type": "float", "default": 0},
    {"name": "on", "type": "float", "default": 1.0, "min": 0, "max": 10},
    {"name": "off", "type": "float", "default": 0.5, "min": 0, "max": 10}
  ],
  "outputs": [
    {"name": "trig", "type": "trig"},
    {"name": "gate", "type": "bool"},
    {"name": "velocity", "type": "float"}
  ],
  "methods": [
    {"name": "tick", "rate": "audio", "in": ["volts", "on", "off"], "out": ["trig", "gate", "velocity"]}
  ]
}
@*/

namespace fd {
namespace nodes {

struct GateToTrig {
  bool high;
  float vel;
  void init(const Context&) { high = false; vel = 0.0f; }
  FD_INLINE void tick(float v, float on, float off, bool& trig, bool& gate, float& velocity) {
    trig = false;
    if (!high && v > on) {
      high = trig = true;
      vel = v * 0.2f > 1.0f ? 1.0f : v * 0.2f;
    } else if (high && v < off) {
      high = false;
    }
    gate = high;
    velocity = vel;
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_CV_GATE_H_
