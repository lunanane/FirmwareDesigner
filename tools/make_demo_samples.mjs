// Writes a small sample library for the grid-app demos (MLR) to
// build/samples/ (or the directory given): synthesised one-bar loops at
// 120 BPM, 48 kHz, 16-bit mono, so the 16 grid columns are the bar's 16ths.
//
//   node tools/make_demo_samples.mjs [dir]
//
//   01_beats/  beat_a.wav  beat_b.wav      kick / snare / hats
//   02_bass/   bass_a.wav  bass_b.wav      a sub-y saw bass line
//   03_keys/   stabs.wav                    minor chord stabs
//
// Everything is generated (no recordings), deterministic, MIT like the tool.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(process.argv[2] || path.join(ROOT, 'build', 'samples'));
const SR = 48000;
const BAR = SR * 2;                 // one bar of 4/4 at 120 BPM
const STEP = BAR / 16;

function wav16(file, x) {
  const b = Buffer.alloc(44 + x.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + x.length * 2, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; ++i) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + 2 * i);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, b);
}

let seed = 1;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;

function kick(x, at, amp = 0.9) {
  let ph = 0;
  for (let i = 0; i < SR * 0.4 && at + i < x.length; ++i) {
    const t = i / SR;
    ph += (45 + 120 * Math.exp(-t * 30)) / SR;
    x[at + i] += amp * Math.sin(2 * Math.PI * ph) * Math.exp(-t * 7);
  }
}
function snare(x, at, amp = 0.5) {
  let lp = 0;
  for (let i = 0; i < SR * 0.25 && at + i < x.length; ++i) {
    const t = i / SR;
    lp += 0.5 * (rnd() - lp);
    x[at + i] += amp * (0.7 * lp * Math.exp(-t * 18) + 0.4 * Math.sin(2 * Math.PI * 190 * t) * Math.exp(-t * 25));
  }
}
function hat(x, at, amp = 0.18, len = 0.05) {
  let prev = 0;
  for (let i = 0; i < SR * len && at + i < x.length; ++i) {
    const n = rnd();
    x[at + i] += amp * (n - prev) * Math.exp(-(i / SR) / (len / 4));
    prev = n;
  }
}
function beat(kicks, snares, hats) {
  const x = new Float32Array(BAR);
  kicks.forEach((s) => kick(x, s * STEP));
  snares.forEach((s) => snare(x, s * STEP));
  hats.forEach((s) => hat(x, s * STEP, s % 2 ? 0.12 : 0.2, s === 14 ? 0.18 : 0.05));
  return x;
}
function bass(notes) {
  const x = new Float32Array(BAR);
  let ph = 0, lp = 0, lp2 = 0;
  notes.forEach((n, s) => {
    if (n === null) return;
    const f = 440 * 2 ** ((n - 69) / 12);
    for (let i = 0; i < STEP * 0.9; ++i) {
      const t = i / SR, k = s * STEP + i;
      ph = (ph + f / SR) % 1;
      const saw = 2 * ph - 1;
      const cut = 0.04 + 0.25 * Math.exp(-t * 18);
      lp += cut * (saw - lp);
      lp2 += cut * (lp - lp2);
      x[k] += 0.55 * lp2 * Math.min(1, t * 400) * Math.exp(-t * 3) + 0.25 * Math.sin(2 * Math.PI * ph) * Math.exp(-t * 4);
    }
  });
  return x;
}
function stabs() {
  const x = new Float32Array(BAR);
  const chords = [[57, 60, 64], [55, 58, 62], [53, 57, 60], [55, 59, 62]];
  chords.forEach((c, k) => {
    for (const s of [k * 4, k * 4 + 3]) {
      for (const n of c) {
        const f = 440 * 2 ** ((n - 69) / 12);
        for (let i = 0; i < STEP * 1.5 && s * STEP + i < x.length; ++i) {
          const t = i / SR;
          const v = Math.sin(2 * Math.PI * f * t) + 0.3 * Math.sin(4 * Math.PI * f * t + Math.sin(2 * Math.PI * f * t));
          x[s * STEP + i] += 0.13 * v * Math.min(1, t * 300) * Math.exp(-t * 6);
        }
      }
    }
  });
  return x;
}

const _ = null;
const files = {
  '01_beats/beat_a.wav': beat([0, 6, 8, 11], [4, 12], [0, 2, 4, 6, 8, 10, 12, 14]),
  '01_beats/beat_b.wav': beat([0, 3, 7, 10, 13], [4, 12, 15], [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14]),
  '02_bass/bass_a.wav': bass([33, _, 33, 45, _, 33, 36, _, 33, _, 43, 33, _, 31, 33, 45]),
  '02_bass/bass_b.wav': bass([28, 28, _, 40, 28, _, 31, 33, _, 28, 40, _, 31, _, 26, 28]),
  '03_keys/stabs.wav': stabs(),
};
for (const [rel, x] of Object.entries(files)) {
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  if (peak > 0.95) for (let i = 0; i < x.length; ++i) x[i] *= 0.95 / peak;
  wav16(path.join(out, rel), x);
}
console.log(`wrote ${Object.keys(files).length} samples to ${out}`);
