// One-pole lowpass: y += coef * (x - y). The same update as stmlib's
// ONE_POLE macro, so graphs built from it match Mutable Instruments code
// bit for bit.

#ifndef FD_NODES_FILTER_ONE_POLE_H_
#define FD_NODES_FILTER_ONE_POLE_H_

#include "fd/fd.h"

/*@fd-node
{
  "type": "filter.one_pole",
  "label": "One Pole LP",
  "category": "Filter",
  "doc": "y += coef * (in - y). coef in 0..1 (1 = no filtering). Use math nodes to derive coef from a time constant.",
  "cpp": "fd::nodes::OnePole",
  "inputs": [
    {"name": "in", "type": "float", "default": 0},
    {"name": "coef", "type": "float", "default": 0.1, "min": 0, "max": 1}
  ],
  "outputs": [
    {"name": "out", "type": "float"},
    {"name": "hp", "type": "float", "doc": "in - y, read before the update"}
  ],
  "methods": [
    {"name": "tick", "rate": "audio", "in": ["in", "coef"], "out": ["out", "hp"]}
  ]
}
@*/

namespace fd {
namespace nodes {

struct OnePole {
  float y;
  void init(const Context&) { y = 0.0f; }
  FD_INLINE void tick(float in, float coef, float& out, float& hp) {
    hp = in - y;
    y += coef * (in - y);
    out = y;
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_FILTER_ONE_POLE_H_
