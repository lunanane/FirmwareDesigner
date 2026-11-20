// The any-firmware example (examples/any_firmware): the MLR grid app running through the portable
// shell (fd_app.cpp + streaming samples from files + a fixed Lua arena + a stdio "board") must
// sound exactly like the desktop preview of the same graph.
//
// Session (a scripted performance on the demo loops): quantised jumps on three tracks, a
// forward and a backward two-key loop, a press inside a running loop, a stop, and a menu load
// of another sample (folder 2) on track 3, all with the transport running at 120 BPM.
//
//   A. fast card, no unquantised jumps: must be bit-identical to the preview, zero underruns.
//   B. the same session on a simulated slow card: the underrun counter must report, the audio must
//      stay finite and bounded (no NaN, no crash).
//   C. an unquantised jump (the target was never cued, so it is not in RAM): the stream reports
//      exactly that as underruns on a fast card, and the sound still matches the preview apart
//      from the few milliseconds the card needs.
//
//   node test/any_firmware.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import * as host from '../tools/fdc/targets/host.mjs';
import { readGraph } from '../tools/fdc/project.mjs';
import { build } from '../examples/any_firmware/pc/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'build', 'test', 'any_firmware');
const SR = 48000;
fs.mkdirSync(OUT, { recursive: true });

// ---- demo loops (three folders of one-bar loops at 120 BPM) ----
const lib = path.join(OUT, 'lib');
fs.rmSync(lib, { recursive: true, force: true });
{
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'make_demo_samples.mjs'), lib], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

// ---- the example (PC board) and the preview, built from the same graph ----
const ex = build(path.join(OUT, 'pc'));
{
  // the Lua allocator on its own: churn, byte budget, arena exhaustion, everything coalesces back
  const r = spawnSync(ex.stressExe, [], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  console.log(r.stdout.trim());
}
const graph = readGraph(path.join(ROOT, 'graphs', 'examples', 'mlr.fdg.json'));
const prev = host.build(graph, path.join(OUT, 'preview'), { source: 'graphs/examples/mlr.fdg.json' });
assert.ok(prev.ok, prev.log);

const press = (t, x, y, hold = 0.02) => [`${t.toFixed(4)} grid ${x} ${y} 1`, `${(t + hold).toFixed(4)} grid ${x} ${y} 0`];
// 0-based grid coordinates: the top row is y = 0 (select 0-3, start/stop 5-8, quantise 11, MENU 15),
// track 1 is row y = 1 ... track 4 is y = 4.
const session = [
  ...press(0.51, 8, 1),                                // track 1: quantised jump to column 9, starts it on the 16th
  ...press(0.52, 3, 2), ...press(0.9, 12, 3), ...press(0.7, 5, 4),   // tracks 2, 3 and 4: more voices streaming at once
  '1.01 grid 4 1 1', '1.02 grid 7 1 1', '1.05 grid 7 1 0', '1.06 grid 4 1 0',      // track 1 loop 5..8 forwards
  '1.31 grid 2 2 1', '1.32 grid 9 2 1', '1.35 grid 9 2 0', '1.36 grid 2 2 0',      // track 2 loop 3..10 forwards (a long one)
  '2.01 grid 11 1 1', '2.02 grid 9 1 1', '2.05 grid 9 1 0', '2.06 grid 11 1 0',    // track 1 loop 12..10 backwards
  ...press(2.51, 10, 1),                               // a press inside the running loop keeps it
  '2.71 grid 13 3 1', '2.72 grid 2 3 1', '2.75 grid 2 3 0', '2.76 grid 13 3 0',    // track 3 loop 14..3 backwards (a long one)
  ...press(3.5, 5, 0),                                 // stop track 1
  ...press(3.8, 2, 0),                                 // select track 3 for loading
  '3.9 grid 15 0 1', ...press(3.91, 1, 1), ...press(3.93, 1, 2), '3.97 grid 15 0 0',   // MENU: folder 2, its sample 2 -> track 3
  ...press(4.3, 6, 3), ...press(4.55, 14, 3),          // the new sample on track 3: a jump near its end, then another
  ...press(4.8, 5, 0),                                 // start track 1 again (waits for the 16th)
];
const head = (extra = []) => [`samples ${lib.split(path.sep).join('/')}`, 'sr 48000', 'bpm 120', 'length 5.6', 'block 32', 'fps 1500', ...extra];
const scoreA = head(session).join('\n') + '\n';

// ---- helpers ----
function runPc(score, name, args = []) {
  const f = path.join(OUT, `${name}.score.txt`), w = path.join(OUT, `${name}.pc.wav`);
  fs.writeFileSync(f, score);
  const r = spawnSync(ex.exe, [f, w, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, `${name}: ${r.stdout}\n${r.stderr}`);
  const num = (re) => { const m = r.stdout.match(re); assert.ok(m, `${name}: no "${re}" in\n${r.stdout}`); return Number(m[1]); };
  return {
    wav: host.readWav(w), out: r.stdout, err: r.stderr,
    underruns: num(/^underruns (\d+)/m), luaPeak: num(/lua heap peak (\d+)/), finite: num(/output finite (\d)/),
    maxPass: num(/most reads in one pass (\d+)/), maxRead: num(/largest read (\d+) bytes/), reads: num(/card reads (\d+)/),
    luaArena: num(/lua heap peak \d+ bytes of (\d+)/),
  };
}
function runPreview(score, name) {
  const w = path.join(OUT, `${name}.preview.wav`);
  const r = host.render(prev.exe, score, w);
  assert.ok(r.ok, r.log);
  return host.readWav(w);
}
function compare(a, b) {                               // a, b: {data, channels}
  assert.equal(a.channels, b.channels);
  assert.equal(a.data.length, b.data.length);
  let maxDiff = 0, firstDiff = -1, nDiff = 0;
  for (let i = 0; i < a.data.length; ++i) {
    const d = Math.abs(a.data[i] - b.data[i]);
    if (d > 0) { ++nDiff; if (firstDiff < 0) firstDiff = i; }
    if (d > maxDiff) maxDiff = d;
  }
  return { maxDiff, nDiff, firstDiffFrame: firstDiff < 0 ? -1 : Math.floor(firstDiff / a.channels) };
}
const rms = (w, ch, t0, t1) => {
  let s = 0, n = 0;
  for (let i = Math.round(t0 * SR); i < Math.round(t1 * SR); ++i) { const v = w.data[i * w.channels + ch]; s += v * v; ++n; }
  return Math.sqrt(s / n);
};

// ---- A: fast card, bit-identical to the preview ----
const pvA = runPreview(scoreA, 'A');
const pcA = runPc(scoreA, 'A', ['--split']);
assert.equal(pcA.wav.channels, 5);
const cmpA = compare(pcA.wav, pvA);
for (let c = 0; c < 5; ++c) assert.ok(rms(pvA, c, 0, 5.6) > 0.01, `the session is audible on channel ${c}`);   // a silent session proves nothing
assert.equal(pcA.underruns, 0, `A: underruns ${pcA.underruns}\n${pcA.out}`);
assert.equal(cmpA.nDiff, 0, `A: ${cmpA.nDiff} samples differ from the preview, max ${cmpA.maxDiff}, first at frame ${cmpA.firstDiffFrame}`);
assert.ok(pcA.maxPass <= 2 + 2, `a main-loop pass did ${pcA.maxPass} card reads`);       // FD_SMP_IO_PER_PASS (2) + a header's extra reads
assert.ok(pcA.maxRead <= 4096, `a card read of ${pcA.maxRead} bytes`);
for (const n of ['MIX', 'T1', 'T2', 'T3', 'T4']) assert.ok(fs.existsSync(path.join(OUT, `A.pc.${n}.wav`)), `stem file ${n}`);
console.log(`A  fast card: bit-identical to the preview (${pvA.data.length / 5} frames x 5 outputs), underruns ${pcA.underruns}, ` +
  `card reads ${pcA.reads}, largest read ${pcA.maxRead} B, most reads in a pass ${pcA.maxPass}, Lua heap peak ${pcA.luaPeak} of ${pcA.luaArena} B`);

// ---- B: slow card: underruns are counted, nothing blows up ----
const pcB = runPc(scoreA, 'B', ['--slow']);
assert.ok(pcB.underruns > 0, `B: a slow card must report underruns\n${pcB.out}`);
assert.equal(pcB.finite, 1, 'B: output must be finite');
let peakB = 0;
for (const v of pcB.wav.data) { assert.ok(Number.isFinite(v)); peakB = Math.max(peakB, Math.abs(v)); }
assert.ok(peakB <= 4, `B: output bounded (peak ${peakB})`);
console.log(`B  slow card (25 ms + 1 ms/KB per read): underruns ${pcB.underruns}, output finite, peak ${peakB.toFixed(2)}`);

// ---- C: an unquantised jump lands where nothing was cued ----
{
  // quantise off (top row key 12), then jump around track 1 once it plays: the target is not in RAM
  const sc = head([
    ...press(0.51, 8, 1), ...press(1.0, 11, 0),
    ...press(1.3, 2, 1), ...press(1.6, 13, 1), ...press(1.9, 6, 1),
  ]).join('\n') + '\n';
  const pv = runPreview(sc, 'C');
  const pc = runPc(sc, 'C');
  const cmp = compare(pc.wav, pv);
  assert.ok(pc.underruns >= 3, `C: unquantised jumps are not cued; expected underruns, got ${pc.underruns}`);
  assert.equal(pc.finite, 1);
  // The part before the first unquantised jump is identical, and the sound stays close overall:
  // a jump costs the ms the card needs, then the audio is the same again.
  const first = Math.round(1.3 * SR);
  assert.ok(cmp.firstDiffFrame < 0 || cmp.firstDiffFrame >= first - 64, `C: the render diverged before the first unquantised jump (frame ${cmp.firstDiffFrame})`);
  let late = 0;
  for (let i = Math.round(2.3 * SR) * 5; i < pc.wav.data.length; ++i) late = Math.max(late, Math.abs(pc.wav.data[i] - pv.data[i]));
  assert.ok(late < 1e-6, `C: after the card caught up the sound matches the preview again (max diff ${late})`);
  console.log(`C  unquantised jumps (not cued): underruns ${pc.underruns} reported, identical before the first jump (frame ${cmp.firstDiffFrame < 0 ? 'none' : cmp.firstDiffFrame}), identical again after it`);
}

// ---- D: losing the grid releases the held keys ----
{
  // Preview: hold column 5 of track 1 from 1.0 s, let go at 1.4 s, press column 9 at 1.8 s -> a plain jump.
  // Firmware: the key is still held when the app loses the grid at 1.4 s; the shell must send the release.
  // If it did not, the press at 1.8 s would count as the second key of a two-key loop. Same audio expected.
  const scPrev = head(['1.0 grid 4 1 1', '1.4 grid 4 1 0', ...press(1.8, 8, 1), ...press(2.6, 5, 0)]).join('\n') + '\n';
  const scFw = head(['1.0 grid 4 1 1', '1.4 focus 0', '1.6 grid 4 1 0', '1.7 focus 1', ...press(1.8, 8, 1), ...press(2.6, 5, 0)]).join('\n') + '\n';
  const cmp = compare(runPc(scFw, 'D').wav, runPreview(scPrev, 'D'));
  assert.equal(cmp.nDiff, 0, `D: ${cmp.nDiff} samples differ (first at frame ${cmp.firstDiffFrame}): held keys were not released on focus loss`);
  console.log('D  focus loss: the held key was released, identical to the preview with an explicit release');
}

// ---- forbidden words must not appear in the example ----
{
  const re = new RegExp(["her" + "mod", "h" + "xp", "h" + "x_", "squ" + "arp"].join("|"), "i");   // spelled in pieces so this file stays clean too
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : files.push(p); } };
  walk(path.join(ROOT, 'examples', 'any_firmware'));
  files.push(path.join(ROOT, 'test', 'any_firmware.mjs'));
  for (const f of files) assert.ok(!re.test(fs.readFileSync(f, 'utf8')), `${path.relative(ROOT, f)} mentions a device name`);
}

console.log('any firmware: MLR through the portable shell matches the preview; slow card reports underruns and stays finite');
