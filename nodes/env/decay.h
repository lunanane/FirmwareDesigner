// Exponential decay envelope: on trigger jump to `start`, then multiply by
// `coef` every sample (multiply first, then output - the order Plaits'
// noise envelopes use).

#ifndef FD_NODES_ENV_DECAY_H_
#define FD_NODES_ENV_DECAY_H_

#include "fd/fd.h"

/*@fd-node
{
  "type": "env.exp_decay",
  "label": "Exp Decay",
  "category": "Envelope",
  "doc": "On trig: level = start. Every sample: level *= coef; out = level. coef close to 1 = long decay.",
  "cpp": "fd::nodes::ExpDecay",
  "inputs": [
    {"name": "trig", "type": "trig", "default": false},
    {"name": "start", "type": "float", "default": 1},
    {"name": "coef", "type": "float", "default": 0.999, "min": 0, "max": 1}
  ],
  "outputs": [
    {"name": "out", "type": "float"}
  ],
  "methods": [
    {"name": "tick", "rate": "audio", "in": ["trig", "start", "coef"], "out": ["out"]}
  ]
}
@*/

/*@fd-node
{
  "type": "env.decay_time",
  "label": "Decay Time",
  "category": "Envelope",
  "doc": "Converts a decay time in seconds (time to fall to about -60 dB) into a per-sample coefficient for Exp Decay.",
  "cpp": "fd::nodes::DecayTime",
  "inputs": [
    {"name": "seconds", "type": "float", "default": 0.3, "min": 0.001, "max": 20}
  ],
  "outputs": [
    {"name": "coef", "type": "float"}
  ],
  "methods": [
    {"name": "compute", "rate": "auto", "in": ["seconds"], "out": ["coef"]}
  ]
}
@*/

namespace fd {
namespace nodes {

struct ExpDecay {
  float level;
  void init(const Context&) { level = 0.0f; }
  FD_INLINE void tick(bool trig, float start, float coef, float& out) {
    if (trig) level = start;
    level *= coef;
    out = level;
  }
};

// -60 dB in `seconds`: coef = 10^(-3 / (seconds * sr)), via a cheap
// exp approximation good enough for envelope times (no libm call, which
// matters on the disting NT, see docs/TARGETS.md).
struct DecayTime {
  float sr;
  void init(const Context& c) { sr = c.sampleRate; }
  FD_INLINE void compute(float seconds, float& coef) {
    float n = seconds * sr;
    if (n < 1.0f) n = 1.0f;
    // ln(1000) = 6.9078. exp(-x) for small x via (1 - x/1024)^1024.
    float x = 1.0f - 6.9077553f / (n * 1024.0f);
    for (int i = 0; i < 10; ++i) x *= x;
    coef = x;
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_ENV_DECAY_H_
