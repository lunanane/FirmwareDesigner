// Grid IO: a monome-style grid of keys and LEDs, shared by grid nodes,
// script nodes and target shells. See docs/GRID_APPS.md.
//
// Data flow in a patch (all on the ui rate, never in the audio callback):
//
//   target shell --gridKey()--> GridDevice --[grid.in]--> GridKeys --> script
//   script --> GridLeds --[grid.out]--> GridDevice --gridLeds()--> target shell
//
// - GridDevice is a Patch member (grid_), present when the patch uses a grid
//   node. The shell feeds key events with Patch::gridKey() from the same
//   thread that calls Patch::ui(), and reads the LED levels back after ui().
// - grid.in hands one frame's key events of a region to whoever is wired to
//   it, in region coordinates. grid.out composites an LED frame into the
//   device at an offset. So two apps can share one grid (rows 1-7 for one,
//   row 8 for another) by wiring two grid.in / grid.out pairs.
// - Coordinates are 0-based here; scripts see them 1-based (monome iii).
// - LED levels are 0..15. A grid without varibright (series, 40h) lights a
//   key at level >= its threshold, so apps meant for those should draw with
//   on/off levels only.

#ifndef FD_GRID_H_
#define FD_GRID_H_

#include <stdint.h>
#include <string.h>

namespace fd {

constexpr int kGridMaxW = 16;
constexpr int kGridMaxH = 16;
constexpr int kGridMaxKeys = 64;          // key events per ui frame (more are dropped)

struct GridKey {
  uint8_t x, y, z;                        // z: 1 press, 0 release
};

// One ui frame's key events of a region (grid.in's output).
struct GridKeys {
  int w = 0, h = 0;                       // region size: the app's grid
  int n = 0;
  GridKey ev[kGridMaxKeys];
};

// An LED frame (a script's / app's output, grid.out's input).
struct GridLeds {
  int w = 0, h = 0;
  uint8_t level[kGridMaxH][kGridMaxW];
  void clear() { memset(level, 0, sizeof level); }
  void set(int x, int y, int l) {
    if (x >= 0 && x < w && y >= 0 && y < h) level[y][x] = uint8_t(l < 0 ? 0 : l > 15 ? 15 : l);
  }
};

// The physical grid as the patch sees it.
struct GridDevice {
  int cols = 16, rows = 8;                // set by the shell (Patch::gridSize)
  GridKey pending[kGridMaxKeys];          // arrived since the last ui()
  int npending = 0;
  GridKey frame[kGridMaxKeys];            // this ui() call's events
  int nframe = 0;
  uint8_t level[kGridMaxH][kGridMaxW];    // what the LEDs should show
  bool dirty = true;                      // level changed since the shell last looked

  void reset() {
    npending = nframe = 0;
    memset(level, 0, sizeof level);
    dirty = true;
  }
  void key(int x, int y, int z) {
    if (x < 0 || y < 0 || x >= cols || y >= rows || npending >= kGridMaxKeys) return;
    pending[npending++] = GridKey{uint8_t(x), uint8_t(y), uint8_t(z ? 1 : 0)};
  }
  // Patch::ui() calls these around the graph.
  void beginFrame() {
    nframe = npending;
    memcpy(frame, pending, sizeof(GridKey) * size_t(npending));
    npending = 0;
  }
  void endFrame() {}
};

}  // namespace fd

#endif  // FD_GRID_H_
