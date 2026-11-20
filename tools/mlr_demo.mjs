// The MLR demo: builds graphs/examples/mlr.fdg.json for the host, plays a
// scripted performance on its grid (keys below), and writes
//
//   build/demo/mlr_demo.wav   the MIX output
//   build/demo/mlr_demo.mp4   the grid's LEDs as recorded by the render, with
//                             the audio and a caption per gesture (needs ffmpeg)
//
//   node tools/mlr_demo.mjs
//
// The grid picture is drawn from the patch's own LED frames (grid.bin), not
// re-simulated: what you see is what the script drew.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { ROOT, readGraph } from './fdc/project.mjs';
import * as host from './fdc/targets/host.mjs';

const OUT = path.join(ROOT, 'build', 'demo');
const SAMPLES = path.join(ROOT, 'build', 'samples');
fs.mkdirSync(OUT, { recursive: true });
if (!fs.existsSync(SAMPLES)) spawnSync(process.execPath, [path.join(ROOT, 'tools', 'make_demo_samples.mjs'), SAMPLES], { stdio: 'inherit' });

// ---- the performance: [time, caption, keys...]; a key is [x, y, z] (0-based,
// y 0 = the top row, y 1..4 = tracks 1..4). 120 BPM: one bar = 2 s.
const tap = (x, y) => [[x, y, 1], [x, y, 0, 0.05]];
const hold2 = (a, b, y) => [[a, y, 1], [b, y, 1, 0.03], [b, y, 0, 0.25], [a, y, 0, 0.27]];
const steps = [
  [0.0, 'Track 1 row: press a key to start the beat there', ...tap(0, 1)],
  [2.0, 'Track 3: the bass joins on the next 16th', ...tap(0, 3)],
  [5.96, 'Cuts: jump to any 16th of the sample', ...tap(8, 1)],
  [6.46, '', ...tap(4, 1)],
  [6.96, '', ...tap(12, 1)],
  [7.46, '', ...tap(0, 1)],
  [7.96, 'Hold a key, press one to its right: forward loop', ...hold2(0, 3, 1)],
  [8.96, 'Press inside the loop: re-cut it, the loop stays', ...tap(2, 1)],
  [9.46, '', ...tap(1, 1)],
  [9.96, 'Press outside the loop: the whole sample again', ...tap(8, 1)],
  [11.96, 'Hold a key, press one to its left: backward loop', ...hold2(7, 4, 3)],
  [13.96, '', ...tap(0, 3)],
  [14.2, 'Select track 4 (top row), hold MENU (top right)', [3, 0, 1], [3, 0, 0, 0.05], [15, 0, 1, 0.3]],
  [14.8, 'MENU: row 2 = folders, rows 3-8 = samples. Pick folder 3, sample 1', [2, 1, 1], [2, 1, 0, 0.05], [0, 2, 1, 0.66], [0, 2, 0, 0.7]],
  [15.8, '', [15, 0, 0]],
  [15.96, 'Stop track 3 (top row key 8), start track 2: cut it up', [7, 0, 1], [7, 0, 0, 0.05], ...tap(0, 2)],
  [17.96, '', ...tap(12, 2)],
  [18.46, '', ...tap(4, 2)],
  [18.96, 'Short loop on track 2', ...hold2(8, 10, 2)],
  [19.96, 'Quantise off (top row key 12): cuts land at once', [11, 0, 1], [11, 0, 0, 0.05], ...tap(6, 4)],
  [20.3, '', ...tap(0, 4)],
  [20.62, '', ...tap(10, 4)],
  [20.9, '', ...tap(2, 2)],
  [21.96, 'Stop all (top row keys 6-9)', [5, 0, 1], [5, 0, 0, 0.05], [6, 0, 1, 0.1], [6, 0, 0, 0.15], [7, 0, 1, 0.2], [7, 0, 0, 0.25], [8, 0, 1, 0.3], [8, 0, 0, 0.35]],
];
const LENGTH = 23.5;
const lines = [`samples ${SAMPLES.split(path.sep).join('/')}`, `length ${LENGTH}`, 'block 48', 'fps 1000'];
for (const [t, , ...keys] of steps) {
  for (const [x, y, z, dt = 0] of keys) lines.push(`${(t + dt).toFixed(3)} grid ${x} ${y} ${z}`);
}

const graph = readGraph(path.join(ROOT, 'graphs', 'examples', 'mlr.fdg.json'));
const b = host.build(graph, path.join(OUT, 'mlr_host'), { source: 'graphs/examples/mlr.fdg.json' });
if (!b.ok) { console.error(b.log); process.exit(1); }
const wavAll = path.join(OUT, 'mlr_all.wav'), gridFile = path.join(OUT, 'mlr_demo.grid.bin');
const r = host.render(b.exe, lines.join('\n') + '\n', wavAll, null, gridFile);
if (!r.ok) { console.error(r.log); process.exit(1); }

// MIX (channel 0) as 16-bit stereo for players.
const w = host.readWav(wavAll);
const n = w.data.length / w.channels;
const pcm = Buffer.alloc(44 + n * 4);
pcm.write('RIFF', 0); pcm.writeUInt32LE(36 + n * 4, 4); pcm.write('WAVE', 8); pcm.write('fmt ', 12);
pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(2, 22); pcm.writeUInt32LE(w.sr, 24);
pcm.writeUInt32LE(w.sr * 4, 28); pcm.writeUInt16LE(4, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(n * 4, 40);
let peak = 0;
for (let i = 0; i < n; ++i) peak = Math.max(peak, Math.abs(w.data[i * w.channels]));
const gain = peak > 0.9 ? 0.9 / peak : 1;
for (let i = 0; i < n; ++i) {
  const v = Math.round(Math.max(-1, Math.min(1, w.data[i * w.channels] * gain)) * 32767);
  pcm.writeInt16LE(v, 44 + i * 4);
  pcm.writeInt16LE(v, 46 + i * 4);
}
const wavOut = path.join(OUT, 'mlr_demo.wav');
fs.writeFileSync(wavOut, pcm);
console.log(`audio: ${wavOut} (${(n / w.sr).toFixed(1)} s, peak ${peak.toFixed(2)})`);

// ---- video frames: the 16x8 grid, 30 fps
const g = host.readGridFrames(gridFile);
const FPS = 30, CELL = 40, GAP = 8, PAD = 24, CAP = 64;
const W = PAD * 2 + g.cols * CELL + (g.cols - 1) * GAP, H = PAD * 2 + g.rows * CELL + (g.rows - 1) * GAP + CAP;
const colour = (l) => (l === 0 ? [34, 34, 40] : [Math.round(70 + 185 * l / 15), Math.round(40 + 140 * l / 15), Math.round(10 + 30 * l / 15)]);
const frameDir = path.join(OUT, 'frames');
fs.rmSync(frameDir, { recursive: true, force: true });
fs.mkdirSync(frameDir, { recursive: true });
const nFrames = Math.floor(LENGTH * FPS);
for (let f = 0; f < nFrames; ++f) {
  const lv = g.frames[Math.min(g.frames.length - 1, Math.round(f / FPS * g.fps))];
  const rgb = Buffer.alloc(W * H * 3, 16);
  for (let y = 0; y < g.rows; ++y) {
    for (let x = 0; x < g.cols; ++x) {
      const c = colour(lv[y * g.cols + x]);
      const x0 = PAD + x * (CELL + GAP), y0 = PAD + y * (CELL + GAP);
      for (let yy = 0; yy < CELL; ++yy) {
        for (let xx = 0; xx < CELL; ++xx) {
          const corner = Math.min(xx, CELL - 1 - xx) + Math.min(yy, CELL - 1 - yy);
          if (corner < 3) continue;                       // rounded corners
          const o = ((y0 + yy) * W + x0 + xx) * 3;
          rgb[o] = c[0]; rgb[o + 1] = c[1]; rgb[o + 2] = c[2];
        }
      }
    }
  }
  fs.writeFileSync(path.join(frameDir, `f${String(f).padStart(5, '0')}.png`), png(W, H, rgb));
}

// Captions: each shows until the next one.
const caps = steps.filter((s) => s[1]).map((s, k, a) => ({ t0: s[0], t1: k + 1 < a.length ? a[k + 1][0] : LENGTH, text: s[1] }));
const esc = (s) => s.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\u2019").replace(/,/g, '\\,');
const font = process.platform === 'win32' ? 'C\\:/Windows/Fonts/segoeui.ttf' : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
const draw = caps.map((c) => `drawtext=fontfile='${font}':text='${esc(c.text)}':fontsize=22:fontcolor=white:x=(w-text_w)/2:y=h-${CAP - 14}:enable='between(t,${c.t0},${c.t1})'`).join(',');
const mp4 = path.join(OUT, 'mlr_demo.mp4');
const ff = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', path.join(frameDir, 'f%05d.png'), '-i', wavOut,
  '-vf', draw, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-shortest', mp4], { encoding: 'utf8' });
if (ff.status !== 0) console.error('ffmpeg:', ff.stderr || ff.error);
else console.log(`video: ${mp4}`);

function png(w, h, rgb) {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; ++k) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const x of buf) c = table[(c ^ x) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; ++y) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}
