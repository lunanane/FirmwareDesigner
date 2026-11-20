// Step clock: a free-running tempo clock that fires a trigger on every step
// (16ths by default). Sample-accurate, so players can land quantised jumps on
// it. On Hermod this will be replaced by the firmware's transport (planned
// io.transport node, docs/GRID_APPS.md).

#ifndef FD_NODES_SEQ_CLOCK_H_
#define FD_NODES_SEQ_CLOCK_H_

#include "fd/fd.h"

/*@fd-node
{
  "type": "seq.step_clock",
  "label": "Step Clock",
  "category": "Sequencing",
  "doc": "Fires step on every step at bpm (steps_per_beat 4 = 16ths) while run is on. index counts steps since start.",
  "cpp": "fd::nodes::StepClock",
  "props": {
    "steps_per_beat": {"type": "int", "default": 4}
  },
  "inputs": [
    {"name": "bpm", "type": "float", "default": 120, "min": 20, "max": 300},
    {"name": "run", "type": "bool", "default": true}
  ],
  "outputs": [
    {"name": "step", "type": "trig"},
    {"name": "index", "type": "int"}
  ],
  "methods": [
    {"name": "tick", "rate": "audio", "in": ["bpm", "run"], "out": ["step", "index"], "call": "{self}.tick({args}, {steps_per_beat})"}
  ]
}
@*/

namespace fd {
namespace nodes {

struct StepClock {
  double phase;
  float sr;
  int count;
  bool wasRunning;
  void init(const Context& ctx) {
    sr = ctx.sampleRate;
    phase = 0.0;
    count = -1;
    wasRunning = false;
  }
  FD_INLINE void tick(float bpm, bool run, bool& step, int& index, int stepsPerBeat) {
    step = false;
    if (run && !wasRunning) { phase = 1.0; count = -1; }   // the first step fires at once
    wasRunning = run;
    if (run) {
      if (phase >= 1.0) {
        phase -= 1.0;
        step = true;
        ++count;
      }
      phase += double(bpm) * double(stepsPerBeat) / (60.0 * double(sr));
    }
    index = count < 0 ? 0 : count;
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_SEQ_CLOCK_H_
