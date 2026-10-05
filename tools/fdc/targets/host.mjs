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

export function render(exe, scoreText, wavPath) {
  const scoreFile = wavPath.replace(/\.wav$/, '.score.txt');
  fs.writeFileSync(scoreFile, scoreText);
  return run(exe, [scoreFile, wavPath]);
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
