// Screen UI nodes: page state, value editing, routing, pages and the widgets
// drawn on them. Everything here runs on the `ui` rate (the shell's screen /
// main-loop tick, never the audio callback) and draws into fd::Canvas.
//
// Widgets share props: page (the ui.page node they sit on), x, y, w, h (in
// screen pixels). Draw methods ("draw": true) are called by the compiler
// inside their page's block of Patch::ui(); `c` is the page's canvas.

#ifndef FD_NODES_UI_UI_H_
#define FD_NODES_UI_UI_H_

#include "fd/canvas.h"
#include "fd/fd.h"

/*@fd-node
{
  "type": "ui.page",
  "label": "Screen Page",
  "category": "Screen UI",
  "doc": "One screen page. It shows while index == show_on (index usually comes from a UI State). Widgets name this node in their page prop and are drawn on it in their order. The editor shows a live preview of every page.",
  "cpp": "fd::nodes::UiPage",
  "page": true,
  "widget": "page",
  "props": {
    "title": {"type": "string", "default": ""},
    "show_on": {"type": "int", "default": 0},
    "screen": {"type": "enum", "options": ["nt_256x64", "oled_128x128", "oled_128x64"], "default": "nt_256x64"}
  },
  "inputs": [
    {"name": "index", "type": "int", "default": 0, "doc": "the current page / menu state"}
  ],
  "outputs": [
    {"name": "active", "type": "bool", "doc": "true while this page shows: gate edits with it"}
  ],
  "methods": [
    {"name": "update", "rate": "ui", "in": ["index"], "out": ["active"], "call": "{self}.update({args}, {show_on})"},
    {"name": "frame", "rate": "ui", "draw": true, "in": [], "out": [], "call": "{self}.frame(c, {str_title})"}
  ]
}
@*/

/*@fd-node
{
  "type": "ui.state",
  "label": "UI State",
  "category": "Screen UI",
  "doc": "A page / menu index 0..count-1, driven by an encoder (delta) or buttons (next / prev); wraps around or stops at the ends. Feed it to Screen Pages and Routes.",
  "cpp": "fd::nodes::UiState",
  "props": {
    "count": {"type": "int", "default": 3},
    "wrap": {"type": "bool", "default": true},
    "start": {"type": "int", "default": 0}
  },
  "inputs": [
    {"name": "delta", "type": "int", "default": 0, "doc": "encoder steps"},
    {"name": "next", "type": "trig"},
    {"name": "prev", "type": "trig"},
    {"name": "reset", "type": "trig", "doc": "back to start"}
  ],
  "outputs": [
    {"name": "index", "type": "int"}
  ],
  "methods": [
    {"name": "tick", "rate": "ui", "in": ["delta", "next", "prev", "reset"], "out": ["index"], "call": "{self}.tick({args}, {count}, {wrap}, {start})"}
  ]
}
@*/

/*@fd-node
{
  "type": "ui.adjust",
  "label": "UI Adjust",
  "category": "Screen UI",
  "doc": "A value edited by an encoder: each step adds `step`, clamped to min..max. Edits only while `enable` is true (wire a page's active, so one encoder edits a different value on every page).",
  "cpp": "fd::nodes::UiAdjust",
  "props": {
    "min": {"type": "float", "default": 0},
    "max": {"type": "float", "default": 1},
    "default": {"type": "float", "default": 0.5},
    "step": {"type": "float", "default": 0.01}
  },
  "inputs": [
    {"name": "delta", "type": "int", "default": 0},
    {"name": "enable", "type": "bool", "default": true}
  ],
  "outputs": [
    {"name": "value", "type": "float"}
  ],
  "methods": [
    {"name": "tick", "rate": "ui", "in": ["delta", "enable"], "out": ["value"], "call": "{self}.tick({args}, {min}, {max}, {default}, {step})"}
  ]
}
@*/

/*@fd-node
{
  "type": "ui.route",
  "label": "UI Route",
  "category": "Screen UI",
  "doc": "Demux: `in` goes to out<index>; the other outputs hold their last value (mode hold) or read 0 (mode zero: for encoder steps). One encoder thus edits different things on different pages.",
  "cpp": "fd::nodes::UiRoute",
  "props": {
    "mode": {"type": "enum", "options": ["hold", "zero"], "default": "hold"}
  },
  "inputs": [
    {"name": "in", "type": "float", "default": 0},
    {"name": "index", "type": "int", "default": 0}
  ],
  "outputs": [
    {"name": "out0", "type": "float"}, {"name": "out1", "type": "float"},
    {"name": "out2", "type": "float"}, {"name": "out3", "type": "float"}
  ],
  "methods": [
    {"name": "tick", "rate": "ui", "in": ["in", "index"], "out": ["out0", "out1", "out2", "out3"], "call": "{self}.tick({args}, {idx_mode})"}
  ]
}
@*/

/*@fd-node
{
  "type": "ui.text",
  "label": "Text",
  "category": "Screen Widgets",
  "doc": "Static text on a page.",
  "cpp": "fd::nodes::UiText",
  "widgetProps": true,
  "props": {
    "page": {"type": "string", "default": ""},
    "x": {"type": "int", "default": 4}, "y": {"type": "int", "default": 4},
    "w": {"type": "int", "default": 60}, "h": {"type": "int", "default": 9},
    "text": {"type": "string", "default": "Text"},
    "size": {"type": "int", "default": 1, "min": 1, "max": 3},
    "align": {"type": "enum", "options": ["left", "centre", "right"], "default": "left"},
    "level": {"type": "int", "default": 15, "min": 1, "max": 15}
  },
  "inputs": [
    {"name": "focus", "type": "bool", "default": false}
  ],
  "outputs": [],
  "methods": [
    {"name": "draw", "rate": "ui", "draw": true, "in": ["focus"], "out": [], "call": "{self}.draw(c, {x}, {y}, {w}, {h}, {args}, {str_text}, {size}, {idx_align}, {level})"}
  ]
}
@*/

/*@fd-node
{
  "type": "ui.value",
  "label": "Value",
  "category": "Screen Widgets",
  "doc": "A label over a number (with unit). focus highlights it.",
  "cpp": "fd::nodes::UiValue",
  "widgetProps": true,
  "props": {
    "page": {"type": "string", "default": ""},
    "x": {"type": "int", "default": 4}, "y": {"type": "int", "default": 14},
    "w": {"type": "int", "default": 56}, "h": {"type": "int", "default": 26},
    "label": {"type": "string", "default": "Value"},
    "unit": {"type": "string", "default": ""},
    "decimals": {"type": "int", "default": 2, "min": 0, "max": 4},
    "size": {"type": "int", "default": 2, "min": 1, "max": 3}
  },
  "inputs": [
    {"name": "value", "type": "float", "default": 0},
    {"name": "focus", "type": "bool", "default": false}
  ],
  "outputs": [],
  "methods": [
    {"name": "draw", "rate": "ui", "draw": true, "in": ["value", "focus"], "out": [], "call": "{self}.draw(c, {x}, {y}, {w}, {h}, {args}, {str_label}, {str_unit}, {decimals}, {size})"}
  ]
}
@*/

/*@fd-node
{
  "type": "ui.bar",
  "label": "Bar",
  "category": "Screen Widgets",
  "doc": "A horizontal bar for value in min..max, with its label.",
  "cpp": "fd::nodes::UiBar",
  "widgetProps": true,
  "props": {
    "page": {"type": "string", "default": ""},
    "x": {"type": "int", "default": 4}, "y": {"type": "int", "default": 44},
    "w": {"type": "int", "default": 120}, "h": {"type": "int", "default": 9},
    "label": {"type": "string", "default": "Level"},
    "min": {"type": "float", "default": 0},
    "max": {"type": "float", "default": 1}
  },
  "inputs": [
    {"name": "value", "type": "float", "default": 0},
    {"name": "focus", "type": "bool", "default": false}
  ],
  "outputs": [],
  "methods": [
    {"name": "draw", "rate": "ui", "draw": true, "in": ["value", "focus"], "out": [], "call": "{self}.draw(c, {x}, {y}, {w}, {h}, {args}, {str_label}, {min}, {max})"}
  ]
}
@*/

/*@fd-node
{
  "type": "ui.knob",
  "label": "Knob",
  "category": "Screen Widgets",
  "doc": "A knob drawing: a 270 degree arc for value in min..max, the value inside, the label below.",
  "cpp": "fd::nodes::UiKnob",
  "widgetProps": true,
  "props": {
    "page": {"type": "string", "default": ""},
    "x": {"type": "int", "default": 4}, "y": {"type": "int", "default": 12},
    "w": {"type": "int", "default": 40}, "h": {"type": "int", "default": 48},
    "label": {"type": "string", "default": "Knob"},
    "min": {"type": "float", "default": 0},
    "max": {"type": "float", "default": 1},
    "decimals": {"type": "int", "default": 2, "min": 0, "max": 4}
  },
  "inputs": [
    {"name": "value", "type": "float", "default": 0},
    {"name": "focus", "type": "bool", "default": false}
  ],
  "outputs": [],
  "methods": [
    {"name": "draw", "rate": "ui", "draw": true, "in": ["value", "focus"], "out": [], "call": "{self}.draw(c, {x}, {y}, {w}, {h}, {args}, {str_label}, {min}, {max}, {decimals})"}
  ]
}
@*/

/*@fd-node
{
  "type": "ui.list",
  "label": "List",
  "category": "Screen Widgets",
  "doc": "A menu list: items separated by | , the item at index highlighted; scrolls to keep it visible.",
  "cpp": "fd::nodes::UiList",
  "widgetProps": true,
  "props": {
    "page": {"type": "string", "default": ""},
    "x": {"type": "int", "default": 4}, "y": {"type": "int", "default": 12},
    "w": {"type": "int", "default": 80}, "h": {"type": "int", "default": 48},
    "items": {"type": "string", "default": "Kick|Snare|Hat"}
  },
  "inputs": [
    {"name": "index", "type": "int", "default": 0}
  ],
  "outputs": [],
  "methods": [
    {"name": "draw", "rate": "ui", "draw": true, "in": ["index"], "out": [], "call": "{self}.draw(c, {x}, {y}, {w}, {h}, {args}, {str_items})"}
  ]
}
@*/

/*@fd-node
{
  "type": "ui.scope",
  "label": "Scope",
  "category": "Screen Widgets",
  "doc": "An oscilloscope of an audio signal: the last `window_ms` as min / max columns, +-range volts tall. Captures at audio rate, draws at ui rate.",
  "cpp": "fd::nodes::UiScope",
  "widgetProps": true,
  "props": {
    "page": {"type": "string", "default": ""},
    "x": {"type": "int", "default": 132}, "y": {"type": "int", "default": 12},
    "w": {"type": "int", "default": 120}, "h": {"type": "int", "default": 48},
    "label": {"type": "string", "default": ""},
    "range": {"type": "float", "default": 5},
    "window_ms": {"type": "float", "default": 40}
  },
  "inputs": [
    {"name": "in", "type": "float", "default": 0},
    {"name": "focus", "type": "bool", "default": false}
  ],
  "outputs": [],
  "methods": [
    {"name": "capture", "rate": "audio", "in": ["in"], "out": [], "call": "{self}.capture({args}, {window_ms})"},
    {"name": "draw", "rate": "ui", "draw": true, "in": ["focus"], "out": [], "call": "{self}.draw(c, {x}, {y}, {w}, {h}, {args}, {str_label}, {range})"}
  ]
}
@*/

namespace fd {
namespace nodes {

// Level conventions: 15 = foreground, 8 = labels, 4 = frames / tracks.
constexpr int kUiFg = 15, kUiLabel = 8, kUiTrack = 4;

inline void UiFocus(Canvas& c, int x, int y, int w, int h, bool focus) {
  if (focus) c.rect(x - 2, y - 2, w + 4, h + 4, 10);
}

struct UiPage {
  bool active;
  void init(const Context&) { active = false; }
  FD_INLINE void update(int index, bool& out, int show_on) { out = active = index == show_on; }
  void frame(Canvas& c, const char* title) {
    if (!title[0]) return;
    c.text(2, 1, title, kUiFg);
    c.hline(0, c.w - 1, 9, kUiTrack);
  }
};

struct UiState {
  int index;
  bool started;
  void init(const Context&) { index = 0; started = false; }
  FD_INLINE void tick(int delta, bool next, bool prev, bool reset, int& out, int count, bool wrap, int start) {
    if (count < 1) count = 1;
    if (!started || reset) { index = start; started = true; }
    index += delta + (next ? 1 : 0) - (prev ? 1 : 0);
    if (wrap) index = ((index % count) + count) % count;
    else index = index < 0 ? 0 : (index >= count ? count - 1 : index);
    out = index;
  }
};

struct UiAdjust {
  float value;
  bool started;
  void init(const Context&) { value = 0.0f; started = false; }
  FD_INLINE void tick(int delta, bool enable, float& out, float lo, float hi, float def, float step) {
    if (!started) { value = def; started = true; }
    if (enable && delta) value += float(delta) * step;
    value = value < lo ? lo : (value > hi ? hi : value);
    out = value;
  }
};

struct UiRoute {
  float held[4];
  void init(const Context&) { for (float& h : held) h = 0.0f; }
  FD_INLINE void tick(float in, int index, float& o0, float& o1, float& o2, float& o3, int mode) {
    for (int k = 0; k < 4; ++k) {
      if (k == index) held[k] = in;
      else if (mode == 1) held[k] = 0.0f;
    }
    o0 = held[0]; o1 = held[1]; o2 = held[2]; o3 = held[3];
  }
};

struct UiText {
  void init(const Context&) {}
  void draw(Canvas& c, int x, int y, int w, int h, bool focus, const char* text, int size, int align, int level) {
    const int tx = align == kAlignCentre ? x + w / 2 : align == kAlignRight ? x + w : x;
    c.text(tx, y, text, level, size, align);
    UiFocus(c, x, y, w, h, focus);
  }
};

struct UiValue {
  void init(const Context&) {}
  void draw(Canvas& c, int x, int y, int w, int h, float value, bool focus, const char* label, const char* unit,
            int decimals, int size) {
    char buf[24];
    int n = FormatFloat(buf, value, decimals);
    for (int k = 0; unit[k] && n < 22; ++k) buf[n++] = unit[k];
    buf[n] = 0;
    c.text(x, y, label, kUiLabel);
    c.text(x, y + 10, buf, kUiFg, size);
    UiFocus(c, x, y, w, h, focus);
  }
};

struct UiBar {
  void init(const Context&) {}
  void draw(Canvas& c, int x, int y, int w, int h, float value, bool focus, const char* label, float lo, float hi) {
    const int lw = label[0] ? Canvas::textWidth(label) + 4 : 0;
    c.text(x, y + (h - 7) / 2, label, kUiLabel);
    const int bx = x + lw, bw = w - lw;
    float u = hi > lo ? (value - lo) / (hi - lo) : 0.0f;
    u = u < 0.0f ? 0.0f : (u > 1.0f ? 1.0f : u);
    c.rect(bx, y, bw, h, kUiTrack);
    c.fill(bx + 1, y + 1, int(float(bw - 2) * u + 0.5f), h - 2, 12);
    UiFocus(c, x, y, w, h, focus);
  }
};

struct UiKnob {
  void init(const Context&) {}
  void draw(Canvas& c, int x, int y, int w, int h, float value, bool focus, const char* label, float lo, float hi,
            int decimals) {
    const float r = float((w < h - 10 ? w : h - 10) / 2 - 1);
    const int cx = x + w / 2, cy = y + int(r) + 1;
    float u = hi > lo ? (value - lo) / (hi - lo) : 0.0f;
    u = u < 0.0f ? 0.0f : (u > 1.0f ? 1.0f : u);
    const float t0 = -0.375f, t1 = 0.375f;   // 7:30 to 4:30
    c.arc(cx, cy, r, t0, t1, kUiTrack);
    if (u > 0.0f) {
      c.arc(cx, cy, r, t0, t0 + (t1 - t0) * u, kUiFg);
      c.arc(cx, cy, r - 1.0f, t0, t0 + (t1 - t0) * u, kUiFg);
    }
    // pointer: a tick just inside the arc; the value sits in the middle
    const float t = t0 + (t1 - t0) * u;
    for (float d = 3.0f; d <= 6.0f; d += 1.0f) {
      c.set(cx + int(TurnSin(t) * (r - d) + 0.5f), cy - int(TurnCos(t) * (r - d) + 0.5f), kUiFg);
    }
    char buf[16];
    FormatFloat(buf, value, decimals);
    c.text(cx, cy - 3, buf, kUiLabel, 1, kAlignCentre);
    c.text(cx, y + h - 7, label, kUiFg, 1, kAlignCentre);
    UiFocus(c, x, y, w, h, focus);
  }
};

struct UiList {
  int top;
  void init(const Context&) { top = 0; }
  void draw(Canvas& c, int x, int y, int w, int h, int index, const char* items) {
    const int rowH = 10, rows = h / rowH > 0 ? h / rowH : 1;
    if (index < top) top = index;
    if (index >= top + rows) top = index - rows + 1;
    if (top < 0) top = 0;
    int k = 0;
    const char* s = items;
    while (*s) {
      char buf[32];
      int n = 0;
      while (*s && *s != '|') { if (n < 31) buf[n++] = *s; ++s; }
      buf[n] = 0;
      if (*s == '|') ++s;
      if (k >= top && k < top + rows) {
        const int ry = y + (k - top) * rowH;
        if (k == index) {
          c.fill(x, ry, w, rowH - 1, kUiFg);
          c.text(x + 3, ry + 1, buf, 0);
        } else {
          c.text(x + 3, ry + 1, buf, kUiLabel);
        }
      }
      ++k;
    }
  }
};

struct UiScope {
  static constexpr int kCols = 128;
  float lo[kCols], hi[kCols];
  float curLo, curHi;
  int col, count, perCol;
  float sr;
  void init(const Context& ctx) {
    sr = ctx.sampleRate;
    for (int k = 0; k < kCols; ++k) lo[k] = hi[k] = 0.0f;
    curLo = 1e9f; curHi = -1e9f;
    col = count = 0;
    perCol = 1;
  }
  FD_INLINE void capture(float v, float window_ms) {
    if (v < curLo) curLo = v;
    if (v > curHi) curHi = v;
    if (++count >= perCol) {
      lo[col] = curLo; hi[col] = curHi;
      col = (col + 1) % kCols;
      curLo = 1e9f; curHi = -1e9f;
      count = 0;
      const int p = int(window_ms * 0.001f * sr / float(kCols));
      perCol = p < 1 ? 1 : p;
    }
  }
  void draw(Canvas& c, int x, int y, int w, int h, bool focus, const char* label, float range) {
    c.rect(x, y, w, h, 3);
    c.hline(x + 1, x + w - 2, y + h / 2, 2);
    const float k = range > 0.0f ? float(h / 2 - 1) / range : 0.0f;
    for (int i = 0; i < w - 2; ++i) {
      const int s = (col + (i * kCols) / (w - 2)) % kCols;   // oldest on the left
      int y0 = y + h / 2 - int(hi[s] * k), y1 = y + h / 2 - int(lo[s] * k);
      y0 = y0 < y + 1 ? y + 1 : y0;
      y1 = y1 > y + h - 2 ? y + h - 2 : y1;
      if (y1 >= y0) c.vline(x + 1 + i, y0, y1, kUiFg);
    }
    if (label[0]) c.text(x + 3, y + 2, label, kUiLabel);
    UiFocus(c, x, y, w, h, focus);
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_UI_UI_H_
