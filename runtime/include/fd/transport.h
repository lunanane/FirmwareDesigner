// Transport: the host's musical clock as the patch sees it (nodes/seq/transport.h).
//
// The target shell feeds it with Patch::transport(tick, running) at the start of every
// audio block, from the audio context (the same thread that calls process()):
//   - the host preview advances it from the score (bpm / run lines, render_main.cpp);
//   - the Hermod shell passes what the firmware hands an app plugin: the absolute
//     24 PPQN tick count since START (a bar every 96 ticks) and the run flag.
// A patch without a transport node gets a no-op Patch::transport().

#ifndef FD_TRANSPORT_H_
#define FD_TRANSPORT_H_

#include <stdint.h>

namespace fd {

constexpr uint32_t kTicksPerStep = 6;     // 24 PPQN: a 16th note is 6 ticks

struct Transport {
  uint32_t tick = 0;                      // 24 PPQN ticks since START, absolute
  bool running = true;                    // default: running from tick 0 (a patch with no host clock)
};

}  // namespace fd

#endif  // FD_TRANSPORT_H_
