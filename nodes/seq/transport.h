// Transport: the host's clock as patch signals, for sample players and sequencers
// that must land on the beat. Replaces Step Clock + BPM in grid apps.
//
// The shell tells the Patch the absolute tick count (24 PPQN, 0 at START, a bar
// every 96 ticks) and the run flag at the start of every block
// (Patch::transport(tick, running); fd/transport.h). This node turns that into
//   step  a trigger on every 16th (every 6 ticks). While the clock is NOT running
//         it fires in every block, so a quantised jump lands at once.
//   run   the run flag
//   tick  the absolute tick count
// All three are block-rate (one value per block), which is what the sample
// player's clock input takes. Steps are block accurate: with 1 ms blocks a step
// is at most 1 ms late.
//
// Host preview: the shell runs its own clock from the score ("bpm <x>",
// "<t> run 0|1"). Hermod: the firmware's clock (internal, MIDI or USB).

#ifndef FD_NODES_SEQ_TRANSPORT_H_
#define FD_NODES_SEQ_TRANSPORT_H_

#include "fd/fd.h"
#include "fd/transport.h"

/*@fd-node
{
  "type": "seq.transport",
  "label": "Transport",
  "category": "Sequencing",
  "doc": "The host's clock: step fires on every 16th of the host's 24 PPQN tick count (and in every block while the clock is stopped, so quantised jumps land at once), run is the run flag, tick the absolute tick count. Block rate: wire step to a Sample Player's clock.",
  "cpp": "fd::nodes::TransportClock",
  "transport": true,
  "inputs": [],
  "outputs": [
    {"name": "step", "type": "trig", "doc": "every 16th; every block while stopped"},
    {"name": "run", "type": "bool"},
    {"name": "tick", "type": "int", "doc": "24 PPQN ticks since START"}
  ],
  "methods": [
    {"name": "tick", "rate": "control", "in": [], "out": ["step", "run", "tick"], "call": "{self}.tick(transport_, {args})"}
  ]
}
@*/

namespace fd {
namespace nodes {

struct TransportClock {
  uint32_t lastStep_;
  bool wasRunning_;
  void init(const Context&) {
    lastStep_ = 0;
    wasRunning_ = false;
  }
  void tick(const fd::Transport& t, bool& step, bool& run, int& ticks) {
    const uint32_t q = t.tick / kTicksPerStep;
    if (!t.running) {
      step = true;                                      // stopped: every block is a step
    } else if (!wasRunning_) {
      step = t.tick % kTicksPerStep == 0;               // (re)started: on the beat if we are on it
    } else {
      step = q != lastStep_;                            // a new 16th (also after the tick count went back)
    }
    lastStep_ = q;
    wasRunning_ = t.running;
    run = t.running;
    ticks = int(t.tick);
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_SEQ_TRANSPORT_H_
