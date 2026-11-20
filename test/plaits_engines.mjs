// Plaits engine nodes vs. the original engine classes.
//
// For every engine: the FD node (graph: io.note -> plaits.<engine> -> out 1 /
// aux 2, compiled by fdc to a host executable) and the pristine
// pichenettes/eurorack engine class (tools/bench_plaits/ref_engine.cpp, built
// with kSampleRate = 48000 const) render the same score. Every sample of both
// channels must be bit-identical. Then a 32 kHz render of the node checks for
// NaN / silence / runaway level.
//
//   node test/plaits_engines.mjs [engine ...] [--quick]
//
// Needs the upstream checkout (default e:/claude/_hermod_firmware/refs/eurorack,
// override with PLAITS_REF=<dir>).

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../tools/fdc/project.mjs';
import { loadLibrary } from '../tools/fdc/library.mjs';
import * as host from '../tools/fdc/targets/host.mjs';
import { compare, buildHost, renderWav } from './harness.mjs';

const REF = process.env.PLAITS_REF || 'E:/claude/_hermod_firmware/refs/eurorack';
const OUT = path.join(ROOT, 'build', 'test', 'plaits_engines');
const args = process.argv.slice(2);
const quick = args.includes('--quick');
const engines = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/bench_plaits/engines.json'), 'utf8'));
const want = args.filter((a) => !a.startsWith('--'));
const typeOf = (e) => `plaits.${['bass_drum', 'snare_drum', 'hi_hat'].includes(e.id) ? e.id + '_engine' : e.id}`;

fs.mkdirSync(OUT, { recursive: true });
if (!fs.existsSync(REF)) {
  console.error(`upstream checkout not found at ${REF} (set PLAITS_REF)`);
  process.exit(2);
}

const lib = loadLibrary(ROOT);
if (lib.errors.length) { console.error(lib.errors.join('\n')); process.exit(1); }

// The reference executable: every upstream engine, pristine sources.
function buildRef() {
  const exe = path.join(OUT, process.platform === 'win32' ? 'ref_engine.exe' : 'ref_engine');
  const srcMain = path.join(ROOT, 'tools/bench_plaits/ref_engine.cpp');
  if (fs.existsSync(exe) && fs.statSync(exe).mtimeMs > fs.statSync(srcMain).mtimeMs) return exe;
  const walk = (d, o = []) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, o); else if (p.endsWith('.cc') && e.name !== 'voice.cc') o.push(p);
    }
    return o;
  };
  const srcs = [...walk(path.join(REF, 'plaits/dsp')), path.join(REF, 'plaits/resources.cc'),
    path.join(REF, 'stmlib/dsp/units.cc'), path.join(REF, 'stmlib/utils/random.cc')];
  console.log('building reference (pristine upstream engines)...');
  const r = spawnSync('g++', ['-std=gnu++17', '-O2', '-DTEST', '-ffp-contract=off', '-fno-fast-math', `-I${REF}`, srcMain, ...srcs, '-o', exe], { encoding: 'utf8' });
  if (r.status) { console.error(r.stderr); process.exit(1); }
  return exe;
}

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

// All events on 12-sample chunk boundaries at 48 kHz (multiples of 0.0025 s),
// so the original (always 12) and the node see parameter changes alike.
function score(caseNo, { sr = 48000, block = 12, length = 1.0, harmonics = null } = {}) {
  const r0 = rng(77 + caseNo * 7919);
  // harmonics = [lo, hi]: keep param 0 inside a range (speech: see below).
  let draws = 0;
  const r = () => { const v = r0(); return v; };
  const hv = (v) => (harmonics ? harmonics[0] + (harmonics[1] - harmonics[0]) * v : v);
  void draws;
  const lines = [`sr ${sr}`, `block ${block}`, `length ${length}`];
  const q = (x) => x.toFixed(4);
  for (let i = 0; i < 3; ++i) lines.push(`0 param ${i} ${q(i === 0 ? hv(r()) : r())}`);
  lines.push(`0 noteon ${(36 + Math.floor(r() * 36) + (r() < 0.5 ? 0 : r())).toFixed(3)} ${q(0.3 + 0.7 * r())}`);
  const steps = Math.floor(length / 0.0025);
  const at = (k) => (k * 0.0025).toFixed(4);
  let k = 40;
  let held = true;
  while (k < steps - 40) {
    const u = r();
    if (u < 0.5) { const pi = Math.floor(r() * 3); lines.push(`${at(k)} param ${pi} ${q(pi === 0 ? hv(r()) : r())}`); }
    else if (u < 0.7) {
      if (held) { lines.push(`${at(k)} noteoff`); held = false; }
      else { lines.push(`${at(k)} noteon ${(36 + Math.floor(r() * 36)).toFixed(3)} ${q(0.3 + 0.7 * r())}`); held = true; }
    } else if (u < 0.8) lines.push(`${at(k)} pitch ${(36 + r() * 36).toFixed(3)}`);
    k += 20 + Math.floor(r() * 80);
  }
  return lines.join('\n') + '\n';
}

function engineGraph(e, freeRun) {
  const p = (name) => ({ type: 'io.param', props: { name, min: 0, max: 1, default: 0.5 } });
  return {
    format: 'fd-graph/1',
    name: `eq_${e.id}${freeRun ? '_free' : ''}`,
    nodes: {
      note: { type: 'io.note', props: { name: 'Note' } },
      h: p('H'), t: p('T'), m: p('M'),
      engine: { type: typeOf(e), props: { free_run: freeRun ? 1 : 0 } },
      out1: { type: 'io.audio_out', props: { channel: 0 } },
      out2: { type: 'io.audio_out', props: { channel: 1 } },
    },
    edges: [
      ['note.pitch', 'engine.note'], ['note.gate', 'engine.gate'], ['note.trig', 'engine.trig'], ['note.velocity', 'engine.accent'],
      ['h.value', 'engine.harmonics'], ['t.value', 'engine.timbre'], ['m.value', 'engine.morph'],
      ['engine.out', 'out1.in'], ['engine.aux', 'out2.in'],
    ],
  };
}

const refExe = buildRef();
let failures = 0;
const rows = [];
for (const e of engines) {
  if (want.length && !want.includes(e.id)) continue;
  const modes = quick ? [false] : [false, true];
  for (const freeRun of modes) {
    const built = buildHost(engineGraph(e, freeRun), OUT, lib, `test/plaits_engines.mjs (${e.id})`);
    const info = JSON.parse(spawnSync(built.exe, ['--info'], { encoding: 'utf8' }).stdout);
    const names = info.params.map((x) => x.name).join(',');
    if (names !== 'H,T,M') throw new Error(`${e.id}: param order ${names}`);
    const cases = quick ? 2 : 6;
    let pass = 0, peak = 0;
    for (let c = 0; c < cases; ++c) {
      const block = [12, 24, 48][c % 3];
      // Speech: switching from a word (HARMONICS above 1/3) to the formant models while a word
      // plays makes upstream read phonemes_[] out of bounds (layout-dependent), so a case stays
      // in one regime.
      const harmonics = e.id === 'speech' ? (c % 2 ? [0.02, 0.32] : [0.36, 0.95]) : null;
      const sc = score(c + (freeRun ? 100 : 0), { block, harmonics });
      const a = renderWav(built.exe, sc, path.join(OUT, `${e.id}_fd.wav`));
      const scoreFile = path.join(OUT, `${e.id}_ref.score.txt`);
      fs.writeFileSync(scoreFile, sc);
      const refWav = path.join(OUT, `${e.id}_ref.wav`);
      const rr = spawnSync(refExe, [e.id, scoreFile, refWav, freeRun ? '1' : '0'], { encoding: 'utf8' });
      if (rr.status) throw new Error(`reference failed for ${e.id}: ${rr.stderr}`);
      const b = host.readWav(refWav);
      fs.rmSync(refWav); fs.rmSync(scoreFile);
      const cmp = compare(a, b);
      peak = Math.max(peak, cmp.peak || 0);
      if (cmp.ok) ++pass;
      else { ++failures; console.log(`  FAIL ${e.id}${freeRun ? ' (free_run)' : ''} case ${c} block ${block}: ${cmp.why}`); }
    }
    console.log(`${e.id.padEnd(17)}${freeRun ? 'free_run' : 'triggered'}  ${pass}/${cases} bit-identical at 48 kHz (peak ${peak.toFixed(3)})`);
    if (peak < 1e-4) { ++failures; console.log(`  FAIL ${e.id}: silent`); }

    // 32 kHz sanity (the Hermod rate), 32-sample blocks, no reference.
    if (!freeRun) {
      const sc = score(5, { sr: 32000, block: 32, length: 1.0 }).replace(/^(\d+\.\d+) /gm, '$1 ');
      const w = renderWav(built.exe, sc, path.join(OUT, `${e.id}_32k.wav`));
      let bad = 0, pk = 0, sum = 0;
      for (const v of w.data) { if (!Number.isFinite(v)) ++bad; else { pk = Math.max(pk, Math.abs(v)); sum += v * v; } }
      const rms = Math.sqrt(sum / w.data.length);
      const ok = bad === 0 && pk > 1e-4 && pk < 64; // the wavetable engine itself reaches ~19 at some settings (same at 48 kHz)
      if (!ok) ++failures;
      rows.push({ id: e.id, pk, rms, bad });
      console.log(`${' '.repeat(17)}32 kHz sanity: ${ok ? 'ok' : 'FAIL'} (peak ${pk.toFixed(3)}, rms ${rms.toFixed(3)}, non-finite ${bad})`);
    }
  }
}
console.log(failures ? `${failures} FAILURES` : 'all Plaits engine nodes match the original');
process.exit(failures ? 1 : 0);
