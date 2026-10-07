// UI control nodes drawn as live widgets in the patch (vvvv IOBox style):
// knob, encoder, slider, toggle, button. They compile to parameters /
// triggers; here they set the preview value directly.

export const WIDGET_SIZE = {
  cv: [216, 104],
  knob: [84, 78],
  encoder: [84, 78],
  slider: [168, 50],
  toggle: [104, 36],
  button: [104, 40],
  uienc: [136, 40],
  uibtn: [104, 40],
  page: [272, 96],     // per screen: see pageSize()
};

// Screen pages draw their screen 1:1 below an 18 px header.
export const SCREEN_PX = { nt_256x64: [256, 64], oled_128x128: [128, 128], oled_128x64: [128, 64] };
export const PAGE_PAD = 8, PAGE_HEAD = 20;
export function pageSize(screen) {
  const [w, h] = SCREEN_PX[screen] || SCREEN_PX.nt_256x64;
  return [w + 2 * PAGE_PAD, h + PAGE_HEAD + PAGE_PAD];
}

const TAU = Math.PI * 2;
const ARC0 = Math.PI * 0.75, ARC = Math.PI * 1.5;   // knob sweep: 7:30 -> 4:30

const polar = (cx, cy, r, a) => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
function arc(cx, cy, r, a0, a1) {
  const [x0, y0] = polar(cx, cy, r, a0), [x1, y1] = polar(cx, cy, r, a1);
  return `M${x0.toFixed(2)},${y0.toFixed(2)}A${r},${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${x1.toFixed(2)},${y1.toFixed(2)}`;
}

// ---- Screen page: the live screen, its widgets' boxes (drag to move,
// corner to resize)

// {w, h, id, name (title), screen, showOn, boxes: [{id, x, y, w, h, sel}], hint}
function drawPage(el, g, { w, h, id, name, screen, showOn, boxes = [], hint, editing }) {
  const [sw, sh] = SCREEN_PX[screen] || SCREEN_PX.nt_256x64;
  el('text', { class: 'wName', x: 8, y: 14 }, g).textContent = `${name || 'page'}`;
  el('text', { class: 'wValue', x: w - 8, y: 14, 'text-anchor': 'end' }, g).textContent = `shows on ${showOn ?? 0}`;
  const x0 = PAGE_PAD, y0 = PAGE_HEAD;
  el('rect', { class: 'screenBezel', x: x0 - 2, y: y0 - 2, width: sw + 4, height: sh + 4, rx: 2 }, g);
  const fo = el('foreignObject', { x: x0, y: y0, width: sw, height: sh }, g);
  const cv = document.createElement('canvas');
  cv.width = sw;
  cv.height = sh;
  cv.className = 'screen';
  cv.dataset.screen = id;
  fo.appendChild(cv);
  if (hint) el('text', { class: 'cvAxis', x: x0 + sw / 2, y: y0 + sh / 2 + 3, 'text-anchor': 'middle' }, g).textContent = hint;
  // Widget boxes, in screen pixels.
  for (const b of boxes) {
    const r = el('rect', { class: `wbox${b.sel ? ' sel' : ''}${editing ? ' show' : ''}`, x: x0 + b.x, y: y0 + b.y, width: b.w, height: b.h,
      'data-wbox': b.id, 'data-page': id }, g);
    el('title', {}, r).textContent = `${b.id}: drag to move, corner to resize`;
    if (b.sel) el('rect', { class: 'whandle', x: x0 + b.x + b.w - 3, y: y0 + b.y + b.h - 3, width: 6, height: 6, 'data-whandle': b.id, 'data-page': id }, g);
  }
}

// ---- CV In: a jack with a test-signal generator for the preview

const CV_MODE = { bipolar5: '±5 V', unipolar5: '0–5 V', unipolar10: '0–10 V', voct: 'V/oct', gate: 'gate' };
const CV_RANGE = { bipolar5: [-5, 5], unipolar5: [0, 5], unipolar10: [0, 10], voct: [0, 1], gate: [0, 5] };
const NOTE = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

// Signal chips on the widget. Clicking the active "notes" chip steps through
// its patterns; the jack (un)patches the cable.
export const CV_CHIPS = [
  { id: 'gates', kinds: ['gates'], tip: 'Gates at the rate. Drag ↔ on the signal: gate length, ↕: level', icon: 'M2,12V4H6V12H10V4H14V12' },
  { id: 'clock', kinds: ['clock'], tip: 'Clock: 5 ms triggers at the rate. Drag ↕: level', icon: 'M3,12V4M6.5,12V4M10,12V4M13.5,12V4' },
  { id: 'notes', kinds: ['voct_pent', 'voct_arp', 'voct_octaves', 'voct_random'],
    tip: 'V/oct notes, one per step. Click again: pentatonic line → arpeggio → octaves → random notes. Drag ↕: transpose', icon: 'M2,12H5.5V9H9V6H12.5V3H14' },
  { id: 'random', kinds: ['random'], tip: 'Random sample & hold. Drag ↔: glide, ↕: span. ⟳ re-rolls', icon: 'M2,8H4.5V4H7.5V11H10.5V6H13.5V9' },
  { id: 'envelope', kinds: ['envelope'], tip: 'Attack-decay envelope at the rate. Drag ↔: attack, ↕: level', icon: 'M2,12L5,4C6.5,9 9,11.5 14,12' },
  { id: 'lfo', kinds: ['lfo'], tip: 'LFO. Drag ↔: sine to triangle, ↕: depth', icon: 'M2,8C3.7,1.5 5.8,1.5 8,8S12.3,14.5 14,8' },
  { id: 'constant', kinds: ['constant'], tip: 'A constant voltage. Drag ↕: volts', icon: 'M2,6.5H14M2,10.5H14' },
];
export const chipOf = (sim) => CV_CHIPS.find((c) => c.kinds.includes(sim));
const RANDOM_KINDS = new Set(['random', 'voct_random']);

// Musical divisions of the preview tempo (steps per beat).
export const DIVISIONS = [[0.25, '1 bar'], [0.5, '1/2'], [1, '1/4'], [2, '1/8'], [3, '1/8T'], [4, '1/16'], [8, '1/32']];
export function divisionOf(rate, bpm) {
  const perBeat = (rate * 60) / bpm;
  const d = DIVISIONS.find(([k]) => Math.abs(k - perBeat) < 1e-3 * k);
  return d ? d[1] : null;
}

export function noteName(volts) {
  const s = Math.round(volts * 12);
  return NOTE[((s % 12) + 12) % 12] + Math.floor(s / 12);
}
export const fmtCv = (mode, v) => (mode === 'voct' ? noteName(v) : `${v.toFixed(Math.abs(v) >= 10 ? 1 : 2)} V`);

// Shown voltage span: the mode's range, widened to what the signal reaches;
// V/oct: the notes played, a semitone of air around them.
function cvSpan(mode, sum) {
  let lo = Math.min(...sum.min), hi = Math.max(...sum.max);
  if (mode === 'voct') return hi - lo < 1 / 12 ? [lo - 1 / 12, hi + 1 / 12] : [lo - 1 / 24, hi + 1 / 24];
  const [a, b] = CV_RANGE[mode] || CV_RANGE.bipolar5;
  lo = Math.min(lo, a);
  hi = Math.max(hi, b);
  return hi > lo ? [lo, hi] : [lo - 1, hi + 1];
}

const SIGNAL_CLASS = (sim) => (sim === 'gates' || sim === 'clock' ? 'cvWave trig' : sim.startsWith('voct') ? 'cvWave notes' : 'cvWave');

// {w, h, id, name, mode, sim, rate, bpm, sum (column min/max of the signal), dragText}
function drawCv(el, g, { w, h, id, name, mode, sim = 'none', rate, bpm, sum, dragText }) {
  const fmtV = (v) => `${+v.toFixed(2)} V`;
  el('text', { class: 'wName', x: 8, y: 14 }, g).textContent = name;
  el('text', { class: 'wValue', x: w - 26, y: 14, 'text-anchor': 'end' }, g).textContent = CV_MODE[mode] || '';
  // The jack: click to (un)patch. Patched shows the plugged cable.
  const patched = sim !== 'none';
  const jack = el('g', { class: 'cvJack', 'data-cv': 'jack', 'data-id': id }, g);
  el('title', {}, jack).textContent = patched ? 'Unplug the test signal (the jack reads 0 V)' : 'Plug the test signal back in';
  el('circle', { class: 'wJack', cx: w - 14, cy: 10, r: 6 }, jack);
  el('circle', { class: patched ? 'cvPlug' : 'wJackHole', cx: w - 14, cy: 10, r: patched ? 3.6 : 2.6 }, jack);
  if (patched) el('path', { class: 'cvCable', d: `M${w - 14},6.4C${w - 14},-6 ${w - 2},-4 ${w + 6},-12` }, jack);

  const bx = 8, by = 20, bw = w - 16, bh = h - 46;
  el('rect', { class: 'wSpark cvBox', x: bx, y: by, width: bw, height: bh, rx: 2, 'data-cv': 'wave', 'data-id': id }, g);
  if (!patched || !sum) {
    el('text', { class: 'cvAxis', x: bx + bw / 2, y: by + bh / 2 + 3, 'text-anchor': 'middle' }, g).textContent =
      patched ? '…' : 'unpatched · reads 0 V';
  } else {
    const [lo, hi] = cvSpan(mode, sum);
    const yOf = (v) => by + bh - 3 - ((v - lo) / (hi - lo)) * (bh - 6);
    const hline = (v, cls) => el('line', { class: cls, x1: bx + 1, x2: bx + bw - 1, y1: yOf(v), y2: yOf(v) }, g);
    if (lo < 0 && hi > 0) hline(0, 'cvGrid');
    if (mode === 'gate' && hi > 1) hline(1, 'cvGrid thresh');
    // The signal: one vertical stroke per column (min..max), joined.
    const n = sum.min.length;
    let d = '';
    for (let c = 0; c < n; ++c) {
      const x = (bx + ((c + 0.5) * bw) / n).toFixed(1);
      d += `${c ? 'L' : 'M'}${x},${yOf(sum.max[c]).toFixed(1)}V${(yOf(sum.min[c]) + 0.01).toFixed(1)}`;
    }
    el('path', { class: SIGNAL_CLASS(sim), d, 'pointer-events': 'none' }, g);
    if (mode === 'voct') {
      // Note names where the pitch changes, where there is room.
      let lastX = -99, last = NaN;
      for (let c = 0; c < n; ++c) {
        const v = sum.max[c];
        if (Math.abs(v - last) < 1e-4) continue;
        last = v;
        const x = bx + (c * bw) / n;
        if (x - lastX < 22 || x > bx + bw - 14) continue;
        lastX = x;
        const above = yOf(v) - 3;  // above the step, or below it near the top
        el('text', { class: 'cvNote', x: x + 1.5, y: above < by + 9 ? yOf(v) + 9 : above }, g).textContent = noteName(v);
      }
    } else {
      el('text', { class: 'cvAxis', x: bx + bw - 3, y: by + 9, 'text-anchor': 'end' }, g).textContent = fmtV(hi);
      el('text', { class: 'cvAxis', x: bx + bw - 3, y: by + bh - 3, 'text-anchor': 'end' }, g).textContent = fmtV(lo);
    }
    // The live voltage: top right for V/oct (the note names start top left).
    const liveRight = mode === 'voct';
    el('text', { class: 'cvLive', x: liveRight ? bx + bw - 4 : bx + 4, y: by + 10, 'text-anchor': liveRight ? 'end' : 'start', 'data-cv-live': id }, g);
    el('line', { class: 'playhead', x1: bx, y1: by, x2: bx, y2: by + bh, 'data-playhead': 1, 'data-x0': bx, 'data-w': bw }, g);
    if (dragText) el('text', { class: 'cvDrag', x: bx + bw / 2, y: by + bh / 2 + 4, 'text-anchor': 'middle' }, g).textContent = dragText;
  }

  // Footer: signal chips, re-roll, rate.
  const fy = h - 22;
  const active = chipOf(sim);
  CV_CHIPS.forEach((c, k) => {
    const chip = el('g', { class: `cvChip${c === active ? ' on' : ''}`, 'data-cv': 'chip', 'data-chip': c.id, 'data-id': id,
      transform: `translate(${8 + k * 18},${fy})` }, g);
    el('title', {}, chip).textContent = c.tip;
    el('rect', { width: 16, height: 16, rx: 3 }, chip);
    el('path', { d: c.icon }, chip);
  });
  if (!patched) return;
  const rateText = el('text', { class: 'cvRate', x: w - 8, y: fy + 12, 'text-anchor': 'end', 'data-cv': 'rate', 'data-id': id }, g);
  // The tempo division when the rate is one, else Hz; both in the tooltip.
  const hz = `${fmt(rate, rate < 1 ? 2 : 1)} Hz`;
  const div = divisionOf(rate, bpm);
  rateText.textContent = sim === 'constant' ? '' : div || hz;
  el('title', {}, rateText).textContent = `${div ? `${div} at ${bpm} BPM = ` : ''}${hz}. Click: next tempo division (Shift: previous)`;
  if (RANDOM_KINDS.has(sim)) {
    const roll = el('text', { class: 'cvRoll', x: w - 70, y: 14, 'text-anchor': 'end', 'data-cv': 'seed', 'data-id': id }, g);
    roll.textContent = '⟳';
    el('title', {}, roll).textContent = 'Re-roll the random sequence (seed + 1)';
  }
}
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
    drawCv(el, g, { w, h, ...extra });
  } else if (kind === 'page') {
    drawPage(el, g, { w, h, name, ...extra });
  } else if (kind === 'uienc' || kind === 'uibtn') {
    // Virtual encoder / button: turns and presses go to the screen preview.
    // icons as paths (12 x 12, centred in the key)
    const ICON = { left: 'M8,1L2,6L8,11Z', right: 'M4,1L10,6L4,11Z', press: 'M6,2.5A3.5,3.5 0 1 1 5.99,2.5Z' };
    const keys = kind === 'uienc' ? [['turn:-1', 'left', 'turn left'], ['press', 'press', 'click'], ['turn:1', 'right', 'turn right']]
      : [['press', 'press', 'press']];
    keys.forEach(([act, icon, tip], k) => {
      const kx = w - 8 - (keys.length - k) * 26;
      const b = el('g', { class: 'uiKey', 'data-ui': act, 'data-id': extra.id }, g);
      el('title', {}, b).textContent = `${tip} (the screen preview replays every turn / press from the start)`;
      el('rect', { x: kx, y: 8, width: 24, height: 22, rx: 4 }, b);
      el('path', { d: ICON[icon], transform: `translate(${kx + 6},${13})` }, b);
    });
    if (extra.count) el('text', { class: 'cvAxis', x: 8, y: h - 6 }, g).textContent = `${extra.count} events`;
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
