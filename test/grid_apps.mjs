// Grid apps (docs/GRID_APPS.md): the MLR example end to end on the host
// target. A test library holds one "ramp" sample whose value encodes its own
// position, so the audio output tells where the playhead is:
//
//   value = -0.9 + 1.8 * frame / length      ->  position = (value + 0.9) / 1.8
//
// Checked: quantised jumps land on the next 16th, forward and backward
// two-key loops stay in their region and run the right way, the quantise key,
// stop (fade to silence), the LEDs (playhead, menu), determinism, and the
// compiler's guards (wire types, targets without a script runtime).
//
//   node test/grid_apps.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as host from '../tools/fdc/targets/host.mjs';
import { readGraph, generate } from '../tools/fdc/project.mjs';
import { scriptDef } from '../tools/fdc/library.mjs';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'build', 'test', 'grid_apps');
const SR = 48000;
const LEN = 2 * SR;                       // 2 s = one bar at 120 BPM: column k = 16th k
fs.mkdirSync(OUT, { recursive: true });

// ---- the test library: folder "a" with ramp.wav
const lib = path.join(OUT, 'lib');
fs.mkdirSync(path.join(lib, 'a'), { recursive: true });
{
  const b = Buffer.alloc(44 + LEN * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + LEN * 2, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(LEN * 2, 40);
  for (let i = 0; i < LEN; ++i) b.writeInt16LE(Math.round((-0.9 + 1.8 * i / LEN) * 32767), 44 + 2 * i);
  fs.writeFileSync(path.join(lib, 'a', 'ramp.wav'), b);
}

const graph = readGraph(path.join(ROOT, 'graphs', 'examples', 'mlr.fdg.json'));
const built = host.build(graph, path.join(OUT, 'build'), { source: 'graphs/examples/mlr.fdg.json' });
if (!built.ok) {
  console.error(built.log);
  process.exit(1);
}
assert.deepEqual(built.result.info.audioOutNames, ['MIX', 'T1', 'T2', 'T3', 'T4']);
assert.equal(built.result.info.grid, true);

// Grid keys are 0-based in scores: track 1 is row y = 1, the top row y = 0.
const press = (t, x, y, hold = 0.02) => [`${t} grid ${x} ${y} 1`, `${(t + hold).toFixed(4)} grid ${x} ${y} 0`];
const score = [
  `samples ${lib.split(path.sep).join('/')}`,
  'length 4.2', 'block 16', 'fps 1000',
  // jump, quantised: pressed at 0.51 s, lands on the 16th at 0.625 s
  ...press(0.51, 8, 1),
  // forward loop: hold column 5, press column 8 -> loop 16ths 4..7 forwards
  '1.01 grid 4 1 1', '1.02 grid 7 1 1', '1.05 grid 7 1 0', '1.06 grid 4 1 0',
  // backward loop: hold column 12, press column 10 -> loop 16ths 9..11 backwards
  '2.01 grid 11 1 1', '2.02 grid 9 1 1', '2.05 grid 9 1 0', '2.06 grid 11 1 0',
  // a press inside the running loop re-cuts it and keeps the loop
  ...press(2.51, 10, 1),
  // quantise off (top row key 12), then an immediate jump to column 3
  ...press(3.0, 11, 0), ...press(3.01, 2, 1),
  // stop track 1 (top row key 6)
  ...press(3.5, 5, 0),
  // hold the grid MENU key (top row key 16), load folder 1 / sample 1 on track 1
  '3.9 grid 15 0 1', ...press(3.91, 11, 0), '3.95 grid 0 2 1', '3.97 grid 0 2 0',   // (quantise back on first)
].join('\n') + '\n';

const wav = path.join(OUT, 'mlr.wav'), gridFile = path.join(OUT, 'mlr.grid.bin');
const rr = host.render(built.exe, score, wav, null, gridFile);
assert.ok(rr.ok, rr.log);
const w = host.readWav(wav);
assert.equal(w.channels, 5);
const T1 = (t) => w.data[Math.round(t * SR) * 5 + 1];
const posAt = (t) => (T1(t) + 0.9) / 1.8;
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a.toFixed(4)} vs ${b.toFixed(4)}`);

// Before any key: loaded, stopped, silent.
near(T1(0.3), 0, 1e-6, 'silent before the first key');

// 1. The quantised jump lands at 0.625 s on column 9 (position 0.5); the
//    stopped track stays silent until then.
near(posAt(0.635), 0.5 + 0.010 * SR / LEN, 0.002, 'jump to column 9 lands on the 16th');
near(T1(0.6), 0, 1e-6, 'a stopped track waits for the 16th to start');

// 2. Forward loop over columns 5..8 = positions [0.25, 0.5).
for (let t = 1.13; t < 1.95; t += 0.01) {
  const p = posAt(t);
  assert.ok(p >= 0.25 - 0.002 && p < 0.5 + 0.002, `forward loop region at ${t.toFixed(2)} s: ${p}`);
  const dp = posAt(t + 0.002) - p;
  if (dp > -0.1) assert.ok(dp > 0, `forward loop runs forwards at ${t.toFixed(2)} s`);
}

// 3. Backward loop over columns 10..12 = positions [0.5625, 0.75), downwards; the
//    press on column 11 at 2.51 s re-cuts (at 2.625 s) inside it and keeps the loop.
for (let t = 2.14; t < 2.95; t += 0.01) {
  const p = posAt(t);
  assert.ok(p >= 0.5625 - 0.002 && p < 0.75 + 0.002, `backward loop region at ${t.toFixed(2)} s: ${p}`);
  const dp = posAt(t + 0.002) - p;
  if (dp < 0.1) assert.ok(dp < 0, `backward loop runs backwards at ${t.toFixed(2)} s`);
}

near(posAt(2.635), 0.625 - 0.010 * SR / LEN, 0.002, 'press inside the loop re-cuts to column 11, backwards');

// 4. Quantise off: the jump to column 3 (position 0.125) happens within a few ms.
near(posAt(3.02), 0.125 + 0.008 * SR / LEN, 0.003, 'unquantised jump is immediate');

// 4b. The transport (seq.transport): the clock follows the score's bpm / run lines.
{
  const t1 = (ww, t) => ww.data[Math.round(t * SR) * 5 + 1];
  const pos1 = (ww, t) => (t1(ww, t) + 0.9) / 1.8;
  const render = (extra, name) => {
    const f = path.join(OUT, `${name}.wav`);
    const lines = [`samples ${lib.split(path.sep).join('/')}`, 'length 1.2', 'block 16', 'fps 1000', ...extra, ...press(0.51, 8, 1)];
    assert.ok(host.render(built.exe, lines.join('\n') + '\n', f).ok);
    return host.readWav(f);
  };
  // 90 BPM: a 16th is 0.1667 s, the jump pressed at 0.51 s waits for 0.667 s (not 0.625 s as at 120 BPM)
  const slow = render(['bpm 90'], 'bpm90');
  near(t1(slow, 0.64), 0, 1e-6, '90 BPM: still waiting at 0.64 s');
  near(pos1(slow, 0.68), 0.5 + (0.68 - 2 / 3) * SR / LEN, 0.003, '90 BPM: the jump lands on the 16th at 0.667 s');
  // stopped clock: every block is a step, so the jump lands at once (within a ui frame)
  const stopped = render(['0 run 0'], 'stopped');
  near(pos1(stopped, 0.53), 0.5 + 0.02 * SR / LEN, 0.003, 'stopped clock: a quantised jump lands at once');
  // started again at 0.3 s: the tick count restarts at 0, so the 16ths are 0.3 s + k * 0.125 s (0.425, 0.55, ...)
  const restarted = render(['0 run 0', '0.3 run 1'], 'restarted');
  near(t1(restarted, 0.54), 0, 1e-6, 'restarted clock: waits for the next 16th of the new count (0.55 s)');
  near(pos1(restarted, 0.56), 0.5 + 0.01 * SR / LEN, 0.003, 'restarted clock: lands on 0.3 s + 2 x 125 ms');
}

// 5. Stopped: silent shortly after.
near(T1(3.6), 0, 1e-3, 'stop fades to silence');

// 5b. The menu load at 3.95 s starts the sample on the next 16th (4.0 s).
near(T1(3.99), 0, 1e-6, 'a menu load waits for the 16th');
near(posAt(4.1), 0.1 * SR / LEN, 0.003, 'the loaded sample plays from its start');

// 5c. No clicks: jumps, loop wraps, starts and stops crossfade (a hard jump on
//     the ramp would step by up to 1.8 in one sample).
let maxStep = 0;
for (let i = 1; i < w.data.length / 5; ++i) maxStep = Math.max(maxStep, Math.abs(w.data[i * 5 + 1] - w.data[(i - 1) * 5 + 1]));
assert.ok(maxStep < 0.05, `largest sample-to-sample step ${maxStep.toFixed(4)}`);

// 5d. MIX is the tracks at gain 0.7 (only track 1 has a sample here).
for (const t of [0.7, 1.5, 2.5, 4.1]) near(w.data[Math.round(t * SR) * 5], 0.7 * T1(t), 1e-6, `MIX at ${t} s`);

// 6. LEDs: the playhead is lit in track row 1 (grid row y = 1) while playing,
//    and the menu shows the folder row while MENU is held.
const g = host.readGridFrames(gridFile);
assert.equal(g.cols, 16);
const led = (t, x, y) => g.frames[Math.min(g.frames.length - 1, Math.round(t * g.fps))][y * g.cols + x];
const col = (t) => Math.floor(posAt(t) * 16);
for (const t of [0.8, 1.5, 2.5]) assert.equal(led(t, col(t - 0.001), 1), 15, `playhead LED at ${t} s`);
assert.equal(led(0.8, 5, 0), 15, 'run LED of track 1');
assert.equal(led(3.8, 5, 0), 0, 'run LED off after stop');
assert.equal(led(3.8, 11, 0), 0, 'quantise LED off');
assert.equal(led(4.1, 11, 0), 15, 'quantise LED on again');
assert.equal(led(4.1, 15, 0), 15, 'MENU LED while held');
assert.ok(led(4.1, 0, 1) === 15 || led(4.1, 0, 1) === 0, 'folder 1 blinks in row 2');
assert.equal(led(4.1, 1, 1), 0, 'no folder 2');
assert.ok(led(4.1, 0, 2) === 15 || led(4.1, 0, 2) === 0, 'sample 1 of folder 1 in row 3');
for (const f of g.frames) for (const l of f) assert.ok(l === 0 || l === 15, 'on / off levels only (series grids)');

// 7. Deterministic: the same score renders the same samples.
const wav2 = path.join(OUT, 'mlr2.wav');
assert.ok(host.render(built.exe, score, wav2).ok);
assert.ok(Buffer.compare(fs.readFileSync(wav), fs.readFileSync(wav2)) === 0, 'two renders are identical');

// 8. Compiler guards.
assert.throws(() => generate(graph, path.join(OUT, 'nt'), { source: 'mlr', target: 'distingnt' }),
  /MLR .*not available on the distingnt target yet \(it runs on: host, hermod\)/);
const bad = JSON.parse(JSON.stringify(graph));
bad.edges = bad.edges.filter((e) => e[1] !== 'p1.cmd').concat([['p2.pos', 'p1.cmd']]);
assert.throws(() => generate(bad, path.join(OUT, 'bad'), { source: 'bad' }), /playcmd wires connect only to playcmd ports/);

const dup = JSON.parse(JSON.stringify(graph));
dup.nodes.p2.props.voice = 0;
assert.throws(() => generate(dup, path.join(OUT, 'dup'), { source: 'dup' }), /(p1 and p2|p2 and p1) are both Sample Players with voice 0/);

// 9. Script node definitions are validated (ports are a C array of 32 and a "name:type" string).
const hdr = (ports) => `--[[@fd-node\n${JSON.stringify({ type: 'test.x', inputs: ports, outputs: [] })}\n@]]\n`;
assert.throws(() => scriptDef(hdr(Array.from({ length: 33 }, (_, k) => ({ name: `p${k}` }))), 'x.lua'), /33 ports/);
assert.throws(() => scriptDef(hdr([{ name: 'a:b' }]), 'x.lua'), /port name "a:b"/);
assert.throws(() => scriptDef(hdr([{ name: 'a' }, { name: 'a' }]), 'x.lua'), /used twice/);
assert.ok(!scriptDef('\uFEFF' + hdr([{ name: 'a' }]), 'x.lua').scriptSource.startsWith('\uFEFF'), 'a BOM is stripped');

// 10. The script runtime against hostile scripts (test/lua_node_unit.cpp).
{
  const obj = fs.readdirSync(path.join(ROOT, 'build', '_objcache')).filter((f) => /^lua_all-.*\.o$/.test(f))
    .map((f) => path.join(ROOT, 'build', '_objcache', f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  const exe = path.join(OUT, process.platform === 'win32' ? 'lua_node_unit.exe' : 'lua_node_unit');
  const inc = (d) => `-I${path.join(ROOT, d)}`;
  const c = spawnSync('g++', ['-std=gnu++17', '-O2', inc('runtime/include'), inc('third_party/lua'), path.join(ROOT, 'test', 'lua_node_unit.cpp'),
    path.join(ROOT, 'runtime/src/lua_node.cc'), path.join(ROOT, 'runtime/src/host/lua_shim.cc'), path.join(ROOT, 'runtime/src/host/samples.cc'), obj, '-o', exe], { encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
  const u = spawnSync(exe, [], { encoding: 'utf8' });
  assert.equal(u.status, 0, u.stdout + u.stderr);
}

console.log('grid apps: MLR jumps, loops (both ways), quantise, stop, menu load, no clicks, LEDs, determinism, guards and script runtime ok');
