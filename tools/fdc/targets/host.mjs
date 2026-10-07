// Host target: graph -> native render executable (preview + tests).

import path from 'node:path';
import fs from 'node:fs';
import { generate, writeMain, run, includeFlags, loadConfig } from '../project.mjs';

export const name = 'host';

export function build(graph, outDir, opts = {}) {
  const cfg = loadConfig();
  const result = generate(graph, outDir, opts);
  const main = writeMain(outDir, result.name, 'targets/host/render_main.cpp');
  const exe = path.join(outDir, process.platform === 'win32' ? 'render.exe' : 'render');
  if (fs.existsSync(exe)) fs.rmSync(exe);
  // -ffp-contract=off: no FMA contraction, so float results are reproducible
  // and comparable with reference renders (test/equivalence).
  const r = run(cfg.hostCxx, [
    '-std=gnu++17', '-O2', '-ffp-contract=off', '-fno-fast-math', '-DTEST',
    '-Wall', '-Wno-unused-variable', '-Wno-unused-but-set-variable',
    ...includeFlags([outDir]), main, '-o', exe,
  ]);
  return { ...r, result, exe };
}

// framesPath (optional): also render the screen pages (readFrames()).
export function render(exe, scoreText, wavPath, framesPath) {
  const scoreFile = wavPath.replace(/\.wav$/, '.score.txt');
  fs.writeFileSync(scoreFile, scoreText);
  return run(exe, [scoreFile, wavPath, ...(framesPath ? [framesPath] : [])]);
}

// Screen frames written by render_main.cpp -> {fps, pages: [{w, h, frames:
// [Uint8Array w*h, ...]}]} (an unchanged frame repeats the previous array).
export function readFrames(file) {
  if (!fs.existsSync(file)) return null;
  const b = fs.readFileSync(file);
  if (b.toString('latin1', 0, 4) !== 'FDFR') throw new Error(`${file}: not a frames file`);
  const n = b.readUInt16LE(4), fps = b.readUInt16LE(6);
  const pages = [];
  for (let k = 0; k < n; ++k) pages.push({ w: b.readUInt16LE(8 + 4 * k), h: b.readUInt16LE(10 + 4 * k), frames: [] });
  let o = 8 + 4 * n;
  while (o < b.length) {
    for (const p of pages) {
      const changed = b[o++];
      if (changed) {
        p.frames.push(new Uint8Array(b.buffer, b.byteOffset + o, p.w * p.h));
        o += p.w * p.h;
      } else p.frames.push(p.frames[p.frames.length - 1] || new Uint8Array(p.w * p.h));
    }
  }
  return { fps, pages };
}

// Read a float32 WAV written by render_main.cpp.
export function readWav(file) {
  const b = fs.readFileSync(file);
  const channels = b.readUInt16LE(22);
  const sr = b.readUInt32LE(24);
  const bytes = b.readUInt32LE(40);
  const data = new Float32Array(b.buffer.slice(b.byteOffset + 44, b.byteOffset + 44 + bytes));
  return { channels, sr, data };
}
