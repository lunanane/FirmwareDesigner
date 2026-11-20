// HXV equivalence: the voicelab demos rendered
//   (a) straight through hxv.h            (test/hxv/lab_ref.cpp, the lab's patches + note routing),
//   (b) through the hxv.voice node        (hxv.h wrapped whole),
//   (c) through the granular graph        (graphs/lib/hxv/hxv_voice.fdg.json, flattened into a patch with the voice's seed)
// from one schedule, and compared sample by sample. Also checks the vendored hxv sources against the firmware tree
// and renders listening copies to build/hxv/.
//
//   node test/hxv_equiv.mjs [demo ...]     (default: all demos)

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, run } from '../tools/fdc/project.mjs';
import { loadLibrary } from '../tools/fdc/library.mjs';
import * as host from '../tools/fdc/targets/host.mjs';
import { PARAMS, patchGraph } from './hxv_graphs.mjs';

const OUT = path.join(ROOT, 'build', 'hxv');
const REF = path.join(OUT, 'ref');
const BLK = 48, SR = 48000;
fs.mkdirSync(REF, { recursive: true });

// ---------------------------------------------------------------- vendored copy up to date?
{
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'hxv_sync.mjs'), '--check'], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(r.stdout + r.stderr);
    console.error('third_party/hxv is stale: run node test/hxv_sync.mjs');
    process.exit(1);
  }
}

// ---------------------------------------------------------------- (a) reference renders
{
  const exe = path.join(OUT, process.platform === 'win32' ? 'lab_ref.exe' : 'lab_ref');
  const b = run('g++', ['-std=gnu++17', '-O2', '-ffp-contract=off', '-fno-fast-math', '-Wall', '-Wno-unused-function', `-I${ROOT}`,
    path.join(ROOT, 'test', 'hxv', 'lab_ref.cpp'), '-o', exe]);
  if (!b.ok) { console.error(b.log); process.exit(1); }
  const r = run(exe, [REF]);
  if (!r.ok) { console.error(r.log); process.exit(1); }
}

function parseSched(file) {
  const demo = { voices: [], blocks: 0 };
  let cur = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const w = line.trim().split(/\s+/);
    if (!w[0]) continue;
    if (w[0] === 'demo') demo.name = w[1];
    else if (w[0] === 'blocks') demo.blocks = Number(w[1]);
    else if (w[0] === 'voice') { cur = { name: w[1], seed: Number(w[2]), gain: Number(w[3]), events: [] }; demo.voices.push(cur); }
    else cur.events.push({ blk: Number(w[0]), kind: w[1], args: w.slice(2) });
  }
  return demo;
}

const lib = loadLibrary(ROOT);
if (lib.errors.length) { console.error(lib.errors.join('\n')); process.exit(1); }

const builds = new Map();
function build(kind, seed) {
  const key = `${kind}_s${seed}`;
  if (!builds.has(key)) {
    const g = patchGraph({ name: `hxvt_${key}`, label: key, doc: '', kind: kind === 'granular' ? 'inline' : 'block', seed, volts: false });
    const r = host.build(g, path.join(ROOT, 'build', 'test', 'hxv', g.name), { lib, source: 'test/hxv_equiv.mjs' });
    if (!r.ok) throw new Error(`${key}: build failed\n${r.log}`);
    const info = JSON.parse(run(r.exe, ['--info']).stdout);
    builds.set(key, { exe: r.exe, info, stats: r.result.info.stats });
  }
  return builds.get(key);
}

function scoreFor(voice, nblocks, info) {
  const idx = Object.fromEntries(PARAMS.map((p) => [p.field, info.params.findIndex((q) => q.name === p.name)]));
  const t = (blk) => (blk === 0 ? 0 : (blk * BLK - 0.25) / SR).toFixed(9);
  const lines = [`sr ${SR}`, `block ${BLK}`, `length ${((nblocks * BLK + 0.5) / SR).toFixed(9)}`];
  let gate = false;
  const lastOn = new Map();
  for (const e of voice.events) {
    if (e.kind === 'set') {
      const i = idx[e.args[0]];
      if (i < 0) throw new Error(`no param ${e.args[0]}`);
      lines.push(`${t(e.blk)} param ${i} ${e.args[1]}`);
    } else if (e.kind === 'on') {
      const [note, vel, legato] = e.args;
      const leg = Number(legato) && gate ? 1 : 0;   // hxv: legato only counts while the gate is high
      lines.push(`${t(e.blk)} noteon ${note} ${vel} ${leg}`);
      gate = true;
      lastOn.set(e.blk, true);
    } else if (e.kind === 'off') {
      if (lastOn.get(e.blk)) throw new Error(`note-on and note-off in block ${e.blk}: io.note would hold the gate one block longer`);
      lines.push(`${t(e.blk)} noteoff`);
      gate = false;
    }
  }
  return lines.join('\n') + '\n';
}

function readF32(file) {
  const b = fs.readFileSync(file);
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
}

function compare(ref, got) {
  const n = Math.min(ref.length, got.length);
  let first = -1, maxAbs = 0, peak = 0, bad = 0, se = 0, sr2 = 0;
  for (let i = 0; i < n; ++i) {
    const a = ref[i], b = got[i];
    peak = Math.max(peak, Math.abs(a));
    sr2 += a * a;
    if (!(a === b || (a === 0 && b === 0))) {
      if (first < 0) first = i;
      ++bad;
      maxAbs = Math.max(maxAbs, Math.abs(a - b));
      se += (a - b) * (a - b);
    }
  }
  return { ok: first < 0 && ref.length === got.length, first, bad, maxAbs, peak, snr: se ? 10 * Math.log10(sr2 / se) : Infinity, lenOk: ref.length === got.length };
}

// Log-spectral distance (dB, rms over bins and frames) between two renders: 2048-point Hann FFT, hop 2048.
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; ++i) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; ++k) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}
function spectralDistance(a, b) {
  const N = 2048;
  const win = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  let acc = 0, cnt = 0;
  for (let o = 0; o + N <= Math.min(a.length, b.length); o += N) {
    const ra = new Float64Array(N), ia = new Float64Array(N), rb = new Float64Array(N), ib = new Float64Array(N);
    for (let i = 0; i < N; ++i) { ra[i] = a[o + i] * win[i]; rb[i] = b[o + i] * win[i]; }
    fft(ra, ia); fft(rb, ib);
    let ea = 0;
    for (let k = 1; k < N / 2; ++k) ea += ra[k] * ra[k] + ia[k] * ia[k];
    if (ea < 1e-6) continue;   // silence
    for (let k = 1; k < N / 2; ++k) {
      const pa = ra[k] * ra[k] + ia[k] * ia[k] + 1e-9, pb = rb[k] * rb[k] + ib[k] * ib[k] + 1e-9;
      const d = 10 * Math.log10(pa / pb);
      acc += d * d; ++cnt;
    }
  }
  return cnt ? Math.sqrt(acc / cnt) : 0;
}

function writeWav16(file, x, gain) {
  const n = x.length, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; ++i) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i] * gain * 32767))), 44 + i * 2);
  fs.writeFileSync(file, b);
}

// ---------------------------------------------------------------- run
const want = process.argv.slice(2);
const demos = fs.readdirSync(REF).filter((f) => f.endsWith('.sched')).map((f) => f.replace(/\.sched$/, '')).filter((d) => !want.length || want.includes(d));
let failures = 0;
const summary = [];
for (const d of demos) {
  const demo = parseSched(path.join(REF, `${d}.sched`));
  const mix = { ref: null, block: null, granular: null };
  const res = {};
  for (const kind of ['block', 'granular']) {
    let exact = true, worst = { maxAbs: 0, snr: Infinity, bad: 0 }, lsd = 0, n = 0;
    for (const v of demo.voices) {
      const ref = readF32(path.join(REF, `${d}.${v.name}.f32`));
      const b = build(kind, v.seed);
      const wav = path.join(ROOT, 'build', 'test', 'hxv', `${d}_${v.name}_${kind}.wav`);
      const rr = host.render(b.exe, scoreFor(v, demo.blocks, b.info), wav);
      if (!rr.ok) throw new Error(rr.log);
      const got = host.readWav(wav).data;
      const c = compare(ref, got);
      if (!c.ok) {
        exact = false;
        const sd = spectralDistance(ref, got);
        lsd = Math.max(lsd, sd);
        console.log(`  ${d}/${v.name} ${kind}: ${c.lenOk ? '' : 'LENGTH '}first diff at sample ${c.first}, ${c.bad} samples differ, max |diff| ${c.maxAbs.toExponential(2)}, peak ${c.peak.toFixed(3)}, SNR ${c.snr.toFixed(1)} dB, spectral distance ${sd.toFixed(2)} dB`);
        if (c.maxAbs > worst.maxAbs) worst = c;
      }
      for (const key of ['ref', kind]) {
        const src = key === 'ref' ? ref : got;
        if (!mix[key]) mix[key] = new Float32Array(src.length);
        for (let i = 0; i < Math.min(src.length, mix[key].length); ++i) mix[key][i] += src[i] * v.gain;
      }
      ++n;
    }
    res[kind] = { exact, worst, lsd };
    if (!exact) ++failures;
  }
  let pk = 1e-9;
  for (const x of mix.ref) pk = Math.max(pk, Math.abs(x));
  const g = 0.89 / pk;
  for (const key of Object.keys(mix)) if (mix[key]) writeWav16(path.join(OUT, `${d}_${key}.wav`), mix[key], g);
  const line = `${d.padEnd(12)} voices ${demo.voices.length}  ${(demo.blocks * BLK / SR).toFixed(1)} s   hxv.voice ${res.block.exact ? 'BIT-IDENTICAL' : 'DIFFERS'}   granular ${res.granular.exact ? 'BIT-IDENTICAL' : `DIFFERS (max ${res.granular.worst.maxAbs.toExponential(2)})`}`;
  console.log(line);
  summary.push(line);
}
// Instance seed (fd::Context::seed, FD_SEED in the host render): a seed-17 build with FD_SEED=101 must equal the
// seed-118 build, i.e. the seed prop and the instance seed add (poly voices are 17 + 101 * i).
{
  const demo = parseSched(path.join(REF, `${demos[0]}.sched`));
  const v = demo.voices[0];
  for (const kind of ['block', 'granular']) {
    const a = build(kind, 17), b = build(kind, 118);
    const wa = path.join(ROOT, 'build', 'test', 'hxv', `iseed_${kind}_a.wav`), wb = path.join(ROOT, 'build', 'test', 'hxv', `iseed_${kind}_b.wav`);
    process.env.FD_SEED = '101';
    const r1 = host.render(a.exe, scoreFor(v, demo.blocks, a.info), wa);
    delete process.env.FD_SEED;
    const r2 = host.render(b.exe, scoreFor(v, demo.blocks, b.info), wb);
    const x = host.readWav(wa).data, y = host.readWav(wb).data;
    const same = r1.ok && r2.ok && x.length === y.length && x.every((q, i) => q === y[i]);
    const plain = host.render(a.exe, scoreFor(v, demo.blocks, a.info), wa); void plain;
    const z = host.readWav(wa).data;
    const differs = z.some((q, i) => q !== y[i]);
    console.log(`instance seed ${kind}: FD_SEED=101 + prop 17 == prop 118 ${same ? 'ok' : 'FAIL'}; differs from seed 0 ${differs ? 'ok' : 'FAIL'}`);
    if (!same || !differs) ++failures;
  }
}
for (const [k, b] of builds) console.log(`built ${k}: ${JSON.stringify(b.stats)}`);
console.log(failures ? `${failures} FAILED render sets` : 'all renders bit-identical to hxv.h');
process.exit(failures ? 1 : 0);
