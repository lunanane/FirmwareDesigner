// plaits.lpg (limiter + low-pass gate + envelopes) behind an engine node vs. the
// original plaits::Voice (pristine upstream, tools/bench_plaits/ref_voice.cpp).
// The Voice delays its trigger by 4 blocks (kTriggerDelay 5 minus the block being written) and quantises to 16 bits, so the FD
// note events are shifted by 4 chunks and samples must agree within 2.5 LSB of
// the 16-bit output (the node does not invert; both clip).
//
//   node test/plaits_voice.mjs [engine ...]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../tools/fdc/project.mjs';
import { loadLibrary } from '../tools/fdc/library.mjs';
import * as host from '../tools/fdc/targets/host.mjs';
import { buildHost, renderWav } from './harness.mjs';

const REF = process.env.PLAITS_REF || 'E:/claude/_hermod_firmware/refs/eurorack';
const OUT = path.join(ROOT, 'build', 'test', 'plaits_voice');
fs.mkdirSync(OUT, { recursive: true });
const engines = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/bench_plaits/engines.json'), 'utf8'));
// A spread: plain LPG, limiter + LPG, limiter + enveloped, drum, speech, chiptune.
const DEFAULT = ['va', 'waveshaping', 'noise', 'swarm', 'string', 'bass_drum', 'chiptune', 'six_op_a'];
const want = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const list = engines.filter((e) => (want.length ? want.includes(e.id) : DEFAULT.includes(e.id)));
const typeOf = (e) => `plaits.${['bass_drum', 'snare_drum', 'hi_hat'].includes(e.id) ? e.id + '_engine' : e.id}`;

const lib = loadLibrary(ROOT);
if (lib.errors.length) { console.error(lib.errors.join('\n')); process.exit(1); }

function buildRef() {
  const exe = path.join(OUT, process.platform === 'win32' ? 'ref_voice.exe' : 'ref_voice');
  const src = path.join(ROOT, 'tools/bench_plaits/ref_voice.cpp');
  if (fs.existsSync(exe) && fs.statSync(exe).mtimeMs > fs.statSync(src).mtimeMs) return exe;
  const walk = (d, o = []) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, o); else if (p.endsWith('.cc')) o.push(p);
    }
    return o;
  };
  const srcs = [...walk(path.join(REF, 'plaits/dsp')), path.join(REF, 'plaits/resources.cc'),
    path.join(REF, 'stmlib/dsp/units.cc'), path.join(REF, 'stmlib/utils/random.cc')];
  console.log('building reference Voice...');
  const r = spawnSync('g++', ['-std=gnu++17', '-O2', '-DTEST', '-include', 'stdio.h', '-ffp-contract=off', `-I${REF}`, src, ...srcs, '-o', exe], { encoding: 'utf8' });
  if (r.status) { console.error(r.stderr); process.exit(1); }
  return exe;
}

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

// One pitch for the whole case (the Voice applies pitch at once, the node at note-on).
function scores(caseNo) {
  const r = rng(555 + caseNo * 31);
  const note = (36 + Math.floor(r() * 30)).toFixed(3);
  const q = (x) => x.toFixed(4);
  const at = (k) => (k * 0.0025).toFixed(5);
  const head = ['sr 48000', 'block 12', 'length 1'];
  const common = [`0 pitch ${note}`];
  const gates = [];
  for (let i = 0; i < 4; ++i) common.push(`0 param ${i} ${q(r())}`);
  let k = 20, held = false;
  while (k < 360) {
    const u = r();
    if (u < 0.35) common.push(`${at(k)} param ${Math.floor(r() * 4)} ${q(r())}`);
    else if (!held) { gates.push([k, `noteon ${note} 0.8`]); held = true; }
    else if (u < 0.8) { gates.push([k, 'noteoff']); held = false; }
    k += 30 + Math.floor(r() * 60);
  }
  // Events must be in time order (the renderers stop at the first future event).
  const mk = (shift) => {
    const ev = [...common.map((l) => [Number(l.split(' ')[0]), l]), ...gates.map(([kk, e]) => [kk * 0.0025 + shift, `${(kk * 0.0025 + shift).toFixed(5)} ${e}`])];
    ev.sort((x, y) => x[0] - y[0]);
    return [...head, ...ev.map((x) => x[1])].join('\n') + '\n';
  };
  return { ref: mk(0), fd: mk(4 * 12 / 48000) };
}

function voiceGraph(e) {
  const p = (name, d) => ({ type: 'io.param', props: { name, min: 0, max: 1, default: d } });
  const enveloped = e.enveloped;
  const lpg = (gain) => ({ type: 'plaits.lpg', props: { level_mode: 0 }, values: { gain, bypass: enveloped ? 1 : 0, colour: 0.5 } });
  const g = {
    format: 'fd-graph/1', name: `voice_${e.id}`,
    nodes: {
      note: { type: 'io.note', props: { name: 'Note' } },
      h: p('H', 0.5), t: p('T', 0.5), m: p('M', 0.5), d: p('D', 0.5),
      engine: { type: typeOf(e), props: { free_run: 0 }, values: { accent: 0.8, ...(e.id === 'chiptune' ? { envelope_shape: 0 } : {}) } },
      lpg_out: lpg(e.out_gain), lpg_aux: lpg(e.aux_gain),
      out1: { type: 'io.audio_out', props: { channel: 0 } },
      out2: { type: 'io.audio_out', props: { channel: 1 } },
    },
    edges: [
      ['note.pitch', 'engine.note'], ['note.gate', 'engine.gate'], ['note.trig', 'engine.trig'],
      ['h.value', 'engine.harmonics'], ['t.value', 'engine.timbre'], ['m.value', 'engine.morph'],
      ['engine.out', 'lpg_out.in'], ['engine.aux', 'lpg_aux.in'],
      ['note.trig', 'lpg_out.trig'], ['note.trig', 'lpg_aux.trig'],
      ['note.pitch', 'lpg_out.note'], ['note.pitch', 'lpg_aux.note'],
      ['d.value', 'lpg_out.decay'], ['d.value', 'lpg_aux.decay'],
      ['lpg_out.out', 'out1.in'], ['lpg_aux.out', 'out2.in'],
    ],
  };
  if (e.id === 'chiptune') g.edges.push(['engine.enveloped', 'lpg_out.bypass'], ['engine.enveloped', 'lpg_aux.bypass']);
  if (e.id === 'chiptune') { delete g.nodes.lpg_out.values.bypass; delete g.nodes.lpg_aux.values.bypass; }
  return g;
}

const refExe = buildRef();
let failures = 0;
for (const e of list) {
  const built = buildHost(voiceGraph(e), OUT, lib, `test/plaits_voice.mjs (${e.id})`);
  let worst = 0, pk = 0, n = 0;
  for (let c = 0; c < 3; ++c) {
    const sc = scores(c);
    const a = renderWav(built.exe, sc.fd, path.join(OUT, `${e.id}_fd.wav`));
    const sf = path.join(OUT, `${e.id}_ref.score.txt`), rw = path.join(OUT, `${e.id}_ref.wav`);
    fs.writeFileSync(sf, sc.ref);
    const rr = spawnSync(refExe, [String(e.index), sf, rw, '0'], { encoding: 'utf8' });
    if (rr.status) throw new Error(`ref_voice failed for ${e.id}: ${rr.stderr}`);
    const b = host.readWav(rw);
    fs.rmSync(rw); fs.rmSync(sf);
    for (let i = 0; i < a.data.length; ++i) {
      const fd = (a.data[i] / 5) * 32767, ref = b.data[i] * 32767;
      worst = Math.max(worst, Math.abs(fd - ref));
      pk = Math.max(pk, Math.abs(ref));
      ++n;
    }
  }
  const ok = worst <= 2.5 && pk > 10;
  if (!ok) ++failures;
  console.log(`${e.id.padEnd(14)} ${ok ? 'ok  ' : 'FAIL'} max |node - Voice| = ${worst.toFixed(2)} LSB (16-bit), Voice peak ${pk.toFixed(0)}, ${n} samples`);
}
console.log(failures ? `${failures} FAILURES` : 'plaits.lpg matches plaits::Voice');
process.exit(failures ? 1 : 0);
