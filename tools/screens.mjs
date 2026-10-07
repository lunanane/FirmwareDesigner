#!/usr/bin/env node
// Dev tool: render a graph's screen pages to PNG (what the module shows).
//
//   node tools/screens.mjs <graph.fdg.json> [--at 1.0] [--scale 3] [--out dir]
//        [--ui "0 turn 0 1; 0 press 1 1; 0.05 press 1 0"]
//
// Builds the host target, plays a short score (with the given ui events),
// and writes <out>/<graph>_<page>.png from the frame at time --at.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ROOT, readGraph } from './fdc/project.mjs';
import { loadLibrary } from './fdc/library.mjs';
import { simulateCvIns } from './fdc/compiler.mjs';
import * as host from './fdc/targets/host.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const file = args.find((a) => a.endsWith('.json'));
if (!file) {
  console.error('usage: node tools/screens.mjs <graph.fdg.json> [--at s] [--scale n] [--out dir] [--ui "events; ..."]');
  process.exit(2);
}
const at = Number(opt('--at', '1.0')), scale = Number(opt('--scale', '3'));
const outDir = path.resolve(opt('--out', path.join(ROOT, 'build', 'screens')));
const uiEvents = (opt('--ui', '') || '').split(';').map((s) => s.trim()).filter(Boolean);

// CV ins play their preview test signals, as in the editor.
const graph = simulateCvIns(readGraph(file), loadLibrary(ROOT)).graph;
const dir = path.join(ROOT, 'build', 'host', graph.name);
const b = host.build(graph, dir);
if (!b.ok) { console.error(b.log); process.exit(1); }
fs.mkdirSync(outDir, { recursive: true });
const wav = path.join(dir, 'screens.wav'), frames = path.join(dir, 'screens.frames');
const r = host.render(b.exe, [`length ${at + 0.1}`, 'fps 20', ...uiEvents].join('\n') + '\n', wav, frames);
if (!r.ok) { console.error(r.log); process.exit(1); }
const fr = host.readFrames(frames);
if (!fr) { console.error('this graph has no screen pages'); process.exit(1); }

// OLED look: off pixels dark, lit ones a warm white by level.
const shade = (l) => [Math.round(10 + l * 15.3), Math.round(10 + l * 14.6), Math.round(14 + l * 12.8)];

function png(w, h, rgb) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; ++k) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 255] ^ (c >>> 8);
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
  ihdr[8] = 8; ihdr[9] = 2;   // 8-bit RGB
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; ++y) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const k = Math.min(fr.pages[0].frames.length - 1, Math.round(at * fr.fps));
b.result.info.pages.forEach((info, p) => {
  const { w, h, frames: list } = fr.pages[p];
  const px = list[k];
  const W = w * scale, H = h * scale;
  const rgb = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; ++y) {
    for (let x = 0; x < W; ++x) {
      const [rr, gg, bb] = shade(px[Math.floor(y / scale) * w + Math.floor(x / scale)]);
      const o = (y * W + x) * 3;
      rgb[o] = rr; rgb[o + 1] = gg; rgb[o + 2] = bb;
    }
  }
  const f = path.join(outDir, `${graph.name}_${info.id}.png`);
  fs.writeFileSync(f, png(W, H, rgb));
  console.log(`${f}  (${info.title || info.id}, ${w}x${h}, frame ${k})`);
});
