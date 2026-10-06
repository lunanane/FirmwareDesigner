// Signal probes: a toggled wire shows its signal in a scope placed in a
// column left of the patch, at the height of the wire it watches.

export const SCOPE_W = 230;
export const SCOPE_H = 46;
const SCOPE_GAP = 8;
export const SCOPE_COLS = 230;   // waveform columns

// Min/max per column of one channel of an interleaved buffer.
export function summarize(data, channels, ch, cols = SCOPE_COLS) {
  const frames = Math.floor(data.length / channels);
  const min = new Float32Array(cols), max = new Float32Array(cols);
  let peak = 0;
  for (let c = 0; c < cols; ++c) {
    const a = Math.floor((c * frames) / cols), b = Math.max(a + 1, Math.floor(((c + 1) * frames) / cols));
    let lo = Infinity, hi = -Infinity;
    for (let i = a; i < b && i < frames; ++i) {
      const v = data[i * channels + ch];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (lo === Infinity) lo = hi = 0;
    min[c] = lo;
    max[c] = hi;
    peak = Math.max(peak, Math.abs(lo), Math.abs(hi));
  }
  return { min, max, peak };
}

// entries: [{source, anchorY}] -> [{source, y}] in a column, top-down, each
// as close to its wire as the ones above allow.
export function layoutColumn(entries) {
  const sorted = [...entries].sort((a, b) => a.anchorY - b.anchorY);
  let next = -Infinity;
  return sorted.map((e) => {
    const y = Math.max(e.anchorY - SCOPE_H / 2, next);
    next = y + SCOPE_H + SCOPE_GAP;
    return { ...e, y };
  });
}

// SVG path for a min/max summary in a w x h box, scaled to +-scale.
export function wavePath(sum, w, h, scale) {
  const k = scale > 0 ? (h / 2 - 2) / scale : 0;
  let d = '';
  const n = sum.min.length;
  for (let c = 0; c < n; ++c) {
    const x = ((c + 0.5) * w) / n;
    d += `M${x.toFixed(1)},${(h / 2 - sum.max[c] * k).toFixed(1)}V${(h / 2 - sum.min[c] * k + 0.5).toFixed(1)}`;
  }
  return d;
}
