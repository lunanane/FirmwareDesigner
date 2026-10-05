// One-sample delay (z^-1): the only way to close a feedback loop in a graph.
//
// read() and write() are separate methods, so the compiler sees no
// dependency from the delayed input to the output, and the loop is legal.
// Within one sample, read() always runs before write() (method order).

#ifndef FD_NODES_CORE_DELAY1_H_
#define FD_NODES_CORE_DELAY1_H_

#include "fd/fd.h"

/*@fd-node
{
  "type": "core.delay1",
  "label": "z^-1",
  "category": "Core",
  "doc": "One-sample delay for feedback loops. reset (trigger) clears the stored sample before it is read.",
  "cpp": "fd::nodes::Delay1",
  "inputs": [
    {"name": "reset", "type": "trig", "default": false},
    {"name": "in", "type": "float", "default": 0}
  ],
  "outputs": [
    {"name": "out", "type": "float"}
  ],
  "methods": [
    {"name": "read", "rate": "audio", "in": ["reset"], "out": ["out"]},
    {"name": "write", "rate": "audio", "in": ["in"], "out": []}
  ]
}
@*/

namespace fd {
namespace nodes {

struct Delay1 {
  float z;
  void init(const Context&) { z = 0.0f; }
  FD_INLINE void read(bool reset, float& out) {
    if (reset) z = 0.0f;
    out = z;
  }
  FD_INLINE void write(float in) { z = in; }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_CORE_DELAY1_H_
