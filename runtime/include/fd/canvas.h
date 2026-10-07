// fd::Canvas: the screen the ui graph draws into. One byte per pixel, grey
// levels 0..15 (all targets are 4-bit OLEDs: disting NT 256x64, SSD1327
// 128x128; 1-bit panels threshold it). Shells pack it into their panel's
// format (PackNibbles) and send it; the editor preview shows it as is.
//
// No printf and no libm: the disting NT loader resolves only a few C
// functions, so numbers are formatted and angles computed here.

#ifndef FD_CANVAS_H_
#define FD_CANVAS_H_

#include <stdint.h>

#include "fd/font5x7.h"

namespace fd {

enum TextAlign { kAlignLeft = 0, kAlignCentre = 1, kAlignRight = 2 };

// sin / cos of a turn fraction (0..1 = 0..360 degrees), ~1e-3 accurate:
// enough for drawing.
inline float TurnSin(float t) {
  t -= float(int(t));
  if (t < 0.0f) t += 1.0f;
  const float x = t < 0.5f ? t : t - 0.5f;          // 0..0.5 -> half wave
  const float y = 16.0f * x * (0.5f - x) / (1.25f - 4.0f * x * (0.5f - x));  // Bhaskara
  return t < 0.5f ? y : -y;
}
inline float TurnCos(float t) { return TurnSin(t + 0.25f); }

// Writes v with `decimals` digits after the point (0..4); returns length.
inline int FormatFloat(char* buf, float v, int decimals) {
  if (decimals < 0) decimals = 0;
  if (decimals > 4) decimals = 4;
  int n = 0;
  if (v < 0.0f) { buf[n++] = '-'; v = -v; }
  float scale = 1.0f;
  for (int k = 0; k < decimals; ++k) scale *= 10.0f;
  uint32_t x = uint32_t(v * scale + 0.5f);
  char digits[16];
  int d = 0;
  do { digits[d++] = char('0' + x % 10); x /= 10; } while (x || d <= decimals);
  while (d > 0) {
    buf[n++] = digits[--d];
    if (d == decimals && decimals > 0) buf[n++] = '.';
  }
  if (n == 2 && buf[0] == '-' && buf[1] == '0') n = 0, buf[n++] = '0';  // no "-0"
  buf[n] = 0;
  return n;
}

struct Canvas {
  uint8_t* px;
  int w, h;

  void clear(int level = 0) {
    for (int i = 0; i < w * h; ++i) px[i] = uint8_t(level);
  }
  void set(int x, int y, int level) {
    if (unsigned(x) < unsigned(w) && unsigned(y) < unsigned(h)) px[y * w + x] = uint8_t(level);
  }
  void hline(int x0, int x1, int y, int level) {
    if (x0 > x1) { const int t = x0; x0 = x1; x1 = t; }
    for (int x = x0; x <= x1; ++x) set(x, y, level);
  }
  void vline(int x, int y0, int y1, int level) {
    if (y0 > y1) { const int t = y0; y0 = y1; y1 = t; }
    for (int y = y0; y <= y1; ++y) set(x, y, level);
  }
  void rect(int x, int y, int rw, int rh, int level) {
    if (rw <= 0 || rh <= 0) return;
    hline(x, x + rw - 1, y, level);
    hline(x, x + rw - 1, y + rh - 1, level);
    vline(x, y, y + rh - 1, level);
    vline(x + rw - 1, y, y + rh - 1, level);
  }
  void fill(int x, int y, int rw, int rh, int level) {
    for (int j = 0; j < rh; ++j) for (int i = 0; i < rw; ++i) set(x + i, y + j, level);
  }
  // 15 - level inside the box: a selection highlight that keeps contrast.
  void invert(int x, int y, int rw, int rh) {
    for (int j = 0; j < rh; ++j) {
      for (int i = 0; i < rw; ++i) {
        const int xx = x + i, yy = y + j;
        if (unsigned(xx) < unsigned(w) && unsigned(yy) < unsigned(h)) px[yy * w + xx] = uint8_t(15 - px[yy * w + xx]);
      }
    }
  }
  void line(int x0, int y0, int x1, int y1, int level) {
    const int dx = x1 > x0 ? x1 - x0 : x0 - x1, sx = x0 < x1 ? 1 : -1;
    const int dy = y1 > y0 ? y0 - y1 : y1 - y0, sy = y0 < y1 ? 1 : -1;
    int err = dx + dy;
    for (;;) {
      set(x0, y0, level);
      if (x0 == x1 && y0 == y1) break;
      const int e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
  }
  // Arc of radius r from turn t0 to t1 (0 = 12 o'clock, clockwise).
  void arc(int cx, int cy, float r, float t0, float t1, int level) {
    const int steps = 8 + int(r * (t1 - t0) * 7.0f);
    for (int k = 0; k <= steps; ++k) {
      const float t = t0 + (t1 - t0) * float(k) / float(steps);
      set(cx + int(r * TurnSin(t) + (TurnSin(t) >= 0 ? 0.5f : -0.5f)),
          cy - int(r * TurnCos(t) + (TurnCos(t) >= 0 ? 0.5f : -0.5f)), level);
    }
  }
  void circle(int cx, int cy, float r, int level) { arc(cx, cy, r, 0.0f, 1.0f, level); }

  // 5x7 text, top-left at (x, y) (scale 2: 10x14). Returns the width.
  static int textWidth(const char* s, int scale = 1) {
    int n = 0;
    while (s[n]) ++n;
    return n ? (n * 6 - 1) * scale : 0;
  }
  int text(int x, int y, const char* s, int level, int scale = 1, int align = kAlignLeft) {
    const int tw = textWidth(s, scale);
    if (align == kAlignCentre) x -= tw / 2;
    else if (align == kAlignRight) x -= tw;
    for (int k = 0; s[k]; ++k, x += 6 * scale) {
      const int c = s[k] < 32 || s[k] > 126 ? '?' : s[k];
      const uint8_t* g = kFont5x7 + (c - 32) * 5;
      for (int col = 0; col < 5; ++col) {
        for (int row = 0; row < 7; ++row) {
          if (!(g[col] >> row & 1)) continue;
          if (scale == 1) set(x + col, y + row, level);
          else fill(x + col * scale, y + row * scale, scale, scale, level);
        }
      }
    }
    return tw;
  }
};

// Two pixels per byte for 4-bit panels; lowFirst: the left pixel in the low
// nibble. dst holds w * h / 2 bytes.
inline void PackNibbles(const Canvas& c, uint8_t* dst, bool lowFirst) {
  for (int i = 0; i < c.w * c.h; i += 2) {
    const uint8_t a = c.px[i] & 15, b = c.px[i + 1] & 15;
    dst[i / 2] = lowFirst ? uint8_t(a | b << 4) : uint8_t(a << 4 | b);
  }
}

}  // namespace fd

#endif  // FD_CANVAS_H_
