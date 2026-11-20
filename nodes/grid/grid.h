// Grid In / Grid Out: the patch's ends of a monome-style grid (fd/grid.h).
//
//   Grid In   takes this ui frame's key events inside its region and hands
//             them on in region coordinates (keys wire).
//   Grid Out  copies an LED frame (leds wire) into the device at an offset.
//
// Both run on the ui rate and use the Patch's grid_ member, which exists
// because these nodes declare "grid": true.

#ifndef FD_NODES_GRID_GRID_H_
#define FD_NODES_GRID_GRID_H_

#include "fd/fd.h"
#include "fd/grid.h"

/*@fd-node
{
  "type": "grid.in",
  "label": "Grid In",
  "category": "Grid",
  "doc": "Key presses of the grid (or of a region of it: x, y, w, h; w / h 0 = to the edge), in region coordinates. Wire keys to a script or app node.",
  "cpp": "fd::nodes::GridIn",
  "grid": true,
  "props": {
    "x": {"type": "int", "default": 0},
    "y": {"type": "int", "default": 0},
    "w": {"type": "int", "default": 0},
    "h": {"type": "int", "default": 0}
  },
  "inputs": [],
  "outputs": [
    {"name": "keys", "type": "keys"}
  ],
  "methods": [
    {"name": "tick", "rate": "ui", "in": [], "out": ["keys"], "call": "{self}.tick(grid_, {args}, {x}, {y}, {w}, {h})"}
  ]
}
@*/

/*@fd-node
{
  "type": "grid.out",
  "label": "Grid Out",
  "category": "Grid",
  "doc": "Shows an LED frame on the grid, its top-left corner at x, y. Several Grid Outs can share a grid (later ones draw over earlier ones).",
  "cpp": "fd::nodes::GridOut",
  "grid": true,
  "props": {
    "x": {"type": "int", "default": 0},
    "y": {"type": "int", "default": 0}
  },
  "inputs": [
    {"name": "leds", "type": "leds"}
  ],
  "outputs": [],
  "methods": [
    {"name": "tick", "rate": "ui", "sink": true, "in": ["leds"], "out": [], "call": "{self}.tick(grid_, {args}, {x}, {y})"}
  ]
}
@*/

namespace fd {
namespace nodes {

struct GridIn {
  GridKeys keys_;
  void init(const Context&) { keys_ = GridKeys(); }
  void tick(const GridDevice& g, const GridKeys*& keys, int x, int y, int w, int h) {
    keys_.w = w > 0 ? w : g.cols - x;
    keys_.h = h > 0 ? h : g.rows - y;
    keys_.n = 0;
    for (int k = 0; k < g.nframe; ++k) {
      const GridKey e = g.frame[k];
      const int ex = int(e.x) - x, ey = int(e.y) - y;
      if (ex < 0 || ey < 0 || ex >= keys_.w || ey >= keys_.h) continue;
      keys_.ev[keys_.n++] = GridKey{uint8_t(ex), uint8_t(ey), e.z};
    }
    keys = &keys_;
  }
};

struct GridOut {
  void init(const Context&) {}
  void tick(GridDevice& g, const GridLeds* leds, int x, int y) {
    if (!leds) return;
    for (int r = 0; r < leds->h; ++r) {
      const int gy = y + r;
      if (gy < 0 || gy >= g.rows || gy >= kGridMaxH) continue;
      for (int c = 0; c < leds->w; ++c) {
        const int gx = x + c;
        if (gx < 0 || gx >= g.cols || gx >= kGridMaxW) continue;
        if (g.level[gy][gx] != leds->level[r][c]) {
          g.level[gy][gx] = leds->level[r][c];
          g.dirty = true;
        }
      }
    }
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_GRID_GRID_H_
