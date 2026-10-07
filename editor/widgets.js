// UI control nodes drawn as live widgets in the patch (vvvv IOBox style):
// knob, encoder, slider, toggle, button. They compile to parameters /
// triggers; here they set the preview value directly.

import { wavePath } from './probes.js';

export const WIDGET_SIZE = {
  cv: [192, 70],
  knob: [84, 78],
  encoder: [84, 78],
  slider: [168, 50],
  toggle: [104, 36],
  button: [104, 40],
};

const TAU = Math.PI * 2;
const ARC0 = Math.PI * 0.75, ARC = Math.PI * 1.5;   // knob sweep: 7:30 -> 4:30

const polar = (cx, cy, r, a) => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
function arc(cx, cy, r, a0, a1) {
  const [x0, y0] = polar(cx, cy, r, a0), [x1, y1] = polar(cx, cy, r, a1);
  return `M${x0.toFixed(2)},${y0.toFixed(2)}A${r},${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${x1.toFixed(2)},${y1.toFixed(2)}`;
}

const CV_MODE = { bipolar5: '±5 V', unipolar5: '0–5 V', unipolar10: '0–10 V', voct: 'V/oct', gate: 'gate' };
const SIM_LABEL = { gates: 'gates', clock: 'clock', voct_arp: 'arpeggio', voct_pent: 'pentatonic line', voct_octaves: 'octaves',
  voct_random: 'random notes', random: 'random S&H', envelope: 'envelope', lfo: 'LFO', constant: 'constant', none: 'no test signal' };

export const norm = (v, lo, hi) => (hi > lo ? Math.min(1, Math.max(0, (v - lo) / (hi - lo))) : 0);

export function fmt(v, decimals) {
  const d = Math.max(0, Math.min(4, decimals ?? 2));
  return Number(v).toFixed(d);
}

// Draws into SVG group g (node-local coordinates). el(tag, attrs, parent).
export function drawWidget(el, g, kind, { w, h, value, min, max, decimals, unit, name, pressed, ...extra }) {
  const u = norm(value, min, max);
  el('text', { class: 'wName', x: 8, y: 14 }, g).textContent = name;
  const unitText = unit && unit !== 'none' ? ({ hz: ' Hz', percent: '%', semitones: ' st', db: ' dB', ms: ' ms', seconds: ' s', volts: ' V' }[unit] || '') : '';
  if (kind === 'knob' || kind === 'encoder') {
    const cx = w / 2, cy = 44, r = 18;
    if (kind === 'knob') {
      el('path', { class: 'wTrack', d: arc(cx, cy, r, ARC0, ARC0 + ARC) }, g);
      if (u > 0.002) el('path', { class: 'wFill', d: arc(cx, cy, r, ARC0, ARC0 + ARC * u) }, g);
      const [px, py] = polar(cx, cy, r - 6, ARC0 + ARC * u);
      el('line', { class: 'wPointer', x1: cx, y1: cy, x2: px, y2: py }, g);
    } else {
      // endless: a ring of dots, the lit one turning with the value
      for (let k = 0; k < 16; ++k) {
        const a = (k / 16) * TAU - Math.PI / 2;
        const [x, y] = polar(cx, cy, r, a);
        const lit = Math.round(u * 32) % 16 === k;
        el('circle', { class: lit ? 'wDotOn' : 'wDot', cx: x, cy: y, r: lit ? 2.6 : 1.6 }, g);
      }
      el('circle', { class: 'wCap', cx, cy, r: r - 7 }, g);
    }
    el('text', { class: 'wValue', x: cx, y: h - 6, 'text-anchor': 'middle' }, g).textContent = fmt(value, decimals) + unitText;
  } else if (kind === 'slider') {
    const x0 = 10, x1 = w - 10, y = 30;
    el('rect', { class: 'wTrackRect', x: x0, y: y - 3, width: x1 - x0, height: 6, rx: 3 }, g);
    el('rect', { class: 'wFillRect', x: x0, y: y - 3, width: (x1 - x0) * u, height: 6, rx: 3 }, g);
    el('circle', { class: 'wThumb', cx: x0 + (x1 - x0) * u, cy: y, r: 6 }, g);
    el('text', { class: 'wValue', x: w - 8, y: 14, 'text-anchor': 'end' }, g).textContent = fmt(value, decimals) + unitText;
  } else if (kind === 'toggle') {
    const on = u >= 0.5;
    el('rect', { class: on ? 'wSwitchOn' : 'wSwitch', x: w - 40, y: 9, width: 30, height: 17, rx: 8.5 }, g);
    el('circle', { class: 'wSwitchKnob', cx: on ? w - 18.5 : w - 31.5, cy: 17.5, r: 6.5 }, g);
  } else if (kind === 'cv') {
    // A jack: mode, the preview's test signal and its live sparkline.
    el('circle', { class: 'wJack', cx: w - 16, cy: 12, r: 6 }, g);
    el('circle', { class: 'wJackHole', cx: w - 16, cy: 12, r: 2.6 }, g);
    el('text', { class: 'wValue', x: w - 28, y: 15, 'text-anchor': 'end' }, g).textContent = CV_MODE[extra.mode] || '';
    const sim = extra.sim || 'none';
    el('text', { class: 'wSim', x: 8, y: h - 7 }, g).textContent = sim === 'none' ? 'preview: no test signal'
      : `preview: ${SIM_LABEL[sim] || sim} · ${fmt(extra.rate, 2)} Hz`;
    const bx = 8, by = 20, bw = w - 16, bh = h - 34;
    el('rect', { class: 'wSpark', x: bx, y: by, width: bw, height: bh, rx: 2 }, g);
    if (extra.sum) {
      const scale = Math.max(extra.sum.peak, 0.5);
      el('path', { class: 'wSparkWave', d: wavePath(extra.sum, bw, bh, scale), transform: `translate(${bx},${by})` }, g);
      el('line', { class: 'playhead', x1: bx, y1: by, x2: bx, y2: by + bh, 'data-playhead': 1, 'data-x0': bx, 'data-w': bw }, g);
      el('text', { class: 'wSparkPeak', x: bx + bw - 3, y: by + 9, 'text-anchor': 'end' }, g).textContent = `±${fmt(extra.sum.peak, 2)} V`;
    }
  } else if (kind === 'button') {
    el('rect', { class: pressed ? 'wPadOn' : 'wPad', x: w - 44, y: 7, width: 36, height: 26, rx: 5 }, g);
  }
}

// New value for a drag (dx, dy in screen pixels since the press).
// Slider: absolute position. Knob / encoder: vertical drag, 150 px for the
// full range (600 px with Shift for fine control).
export function dragValue(kind, start, dy, min, max, fine, localX, w) {
  const range = max - min;
  if (kind === 'slider') return min + range * norm(localX, 10, w - 10);
  const v = start - (dy / (fine ? 600 : 150)) * range;
  return Math.min(max, Math.max(min, v));
}
