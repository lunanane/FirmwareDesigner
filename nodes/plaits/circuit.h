// Circuit-level building blocks of Mutable Instruments' "808 revisited"
// drum models (plaits/dsp/drums/analog_*_drum.h, MIT, see
// third_party/mi_drums/ATTRIBUTION.md).
//
// Each block is one stage of the original per-sample loop with its state.
// The arithmetic between stages is left to generic math nodes, so a graph
// built from these blocks reproduces the original models bit for bit and can
// then be rewired freely (see graphs/lib/plaits/).

#ifndef FD_NODES_PLAITS_CIRCUIT_H_
#define FD_NODES_PLAITS_CIRCUIT_H_

#include <math.h>

#include "fd/fd.h"

/*@fd-node
{
  "type": "plaits.trigger_pulse",
  "label": "Trigger Pulse",
  "category": "Plaits",
  "doc": "808 trigger pulse (Q39/Q40, Q45/Q46): `height` for `duration` seconds (the last sample 1 lower), then an exponential tail with time constant `decay`.",
  "cpp": "fd::nodes::TriggerPulse",
  "inputs": [
    {"name": "duration", "type": "float", "default": 0.001, "doc": "seconds"},
    {"name": "decay", "type": "float", "default": 0.0002, "doc": "tail time constant, seconds"},
    {"name": "trig", "type": "trig", "default": false},
    {"name": "height", "type": "float", "default": 10}
  ],
  "outputs": [
    {"name": "out", "type": "float"}
  ],
  "methods": [
    {"name": "config", "rate": "auto", "in": ["duration", "decay"], "out": []},
    {"name": "tick", "rate": "audio", "in": ["trig", "height"], "out": ["out"]}
  ]
}
@*/

/*@fd-node
{
  "type": "plaits.fm_pulse",
  "label": "FM Pulse",
  "category": "Plaits",
  "doc": "808 bass drum FM / retrigger pulses (Q41/Q42, C39): gate = 1 for `duration` seconds after the trigger; retrig jumps to -0.8 when the gate ends and decays with time constant `tail`.",
  "cpp": "fd::nodes::FmPulse",
  "inputs": [
    {"name": "duration", "type": "float", "default": 0.006, "doc": "seconds"},
    {"name": "tail", "type": "float", "default": 0.05, "doc": "seconds"},
    {"name": "trig", "type": "trig", "default": false}
  ],
  "outputs": [
    {"name": "gate", "type": "float"},
    {"name": "retrig", "type": "float"}
  ],
  "methods": [
    {"name": "config", "rate": "auto", "in": ["duration", "tail"], "out": []},
    {"name": "tick", "rate": "audio", "in": ["trig"], "out": ["gate", "retrig"]}
  ]
}
@*/

/*@fd-node
{
  "type": "plaits.diode",
  "label": "Diode",
  "category": "Plaits",
  "doc": "Diode-like shaper from the analog bass drum: linear above 0, soft and compressed below.",
  "include": "plaits/circuit.h",
  "inputs": [
    {"name": "in", "type": "float", "default": 0}
  ],
  "outputs": [
    {"name": "out", "type": "float", "expr": "fd::nodes::Diode({in})"}
  ]
}
@*/

/*@fd-node
{
  "type": "plaits.snare_gains",
  "label": "Snare Mode Gains",
  "category": "Plaits",
  "doc": "Analog snare tone -> gains of the 5 shell modes (808-style 2 modes below tone 2/3, 'what the 808 could have been' above).",
  "cpp": "fd::nodes::SnareGains",
  "inputs": [
    {"name": "tone", "type": "float", "default": 0.5, "min": 0, "max": 1}
  ],
  "outputs": [
    {"name": "g0", "type": "float"},
    {"name": "g1", "type": "float"},
    {"name": "g2", "type": "float"},
    {"name": "g3", "type": "float"},
    {"name": "g4", "type": "float"}
  ],
  "methods": [
    {"name": "compute", "rate": "auto", "in": ["tone"], "out": ["g0", "g1", "g2", "g3", "g4"]}
  ]
}
@*/

/*@fd-node
{
  "type": "plaits.swing_vca",
  "label": "Swing VCA",
  "category": "Plaits",
  "doc": "The 808 hi-hat VCA: asymmetric (positive half x4, negative x0.1) soft saturation, a small offset, times gain. Gives the hat its bite.",
  "include": "plaits/circuit.h",
  "inputs": [
    {"name": "in", "type": "float", "default": 0},
    {"name": "gain", "type": "float", "default": 1}
  ],
  "outputs": [
    {"name": "out", "type": "float", "expr": "fd::nodes::SwingVca({in}, {gain})"}
  ]
}
@*/

namespace fd {
namespace nodes {

FD_INLINE float SwingVca(float s, float gain) {
  s *= s > 0.0f ? 4.0f : 0.1f;
  s = s / (1.0f + fabsf(s));
  return (s + 0.1f) * gain;
}

FD_INLINE float Diode(float x) {
  if (x >= 0.0f) {
    return x;
  } else {
    x *= 2.0f;
    return 0.7f * x / (1.0f + fabsf(x));
  }
}

struct TriggerPulse {
  float sr;
  int duration;
  float decay_coef;
  int remaining;
  float pulse;
  float height;

  void init(const Context& c) {
    sr = c.sampleRate;
    remaining = 0;
    pulse = 0.0f;
    height = 0.0f;
    config(0.001f, 0.0002f);
  }
  FD_INLINE void config(float duration_s, float decay_s) {
    duration = duration_s * sr;
    const float decay_time = decay_s * sr;
    decay_coef = 1.0f - 1.0f / decay_time;
  }
  FD_INLINE void tick(bool trig, float h, float& out) {
    if (trig) {
      remaining = duration;
      height = h;
    }
    float p = 0.0f;
    if (remaining) {
      --remaining;
      p = remaining ? height : height - 1.0f;
      pulse = p;
    } else {
      pulse *= decay_coef;
      p = pulse;
    }
    out = p;
  }
};

struct FmPulse {
  float sr;
  int duration;
  float tail_coef;
  int remaining;
  float retrig;

  void init(const Context& c) {
    sr = c.sampleRate;
    remaining = 0;
    retrig = 0.0f;
    config(0.006f, 0.05f);
  }
  FD_INLINE void config(float duration_s, float tail_s) {
    duration = duration_s * sr;
    const float tail = tail_s * sr;
    tail_coef = 1.0f - 1.0f / tail;
  }
  FD_INLINE void tick(bool trig, float& gate, float& retrig_out) {
    if (trig) remaining = duration;
    float g = 0.0f;
    if (remaining) {
      --remaining;
      g = 1.0f;
      retrig = remaining ? 0.0f : -0.8f;
    } else {
      retrig *= tail_coef;
    }
    gate = g;
    retrig_out = retrig;
  }
};

struct SnareGains {
  void init(const Context&) {}
  FD_INLINE void compute(float tone, float& g0, float& g1, float& g2, float& g3,
                         float& g4) {
    if (tone < 0.666667f) {
      tone *= 1.5f;
      g0 = 1.5f + (1.0f - tone) * (1.0f - tone) * 4.5f;
      g1 = 2.0f * tone + 0.15f;
      g2 = g3 = g4 = 0.0f;
    } else {
      tone = (tone - 0.666667f) * 3.0f;
      g0 = 1.5f - tone * 0.5f;
      g1 = 2.15f - tone * 0.7f;
      g2 = tone;
      tone *= tone;
      g3 = tone;
      tone *= tone;
      g4 = tone;
    }
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_PLAITS_CIRCUIT_H_
