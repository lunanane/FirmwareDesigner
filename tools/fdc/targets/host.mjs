// Host target: graph -> native render executable (preview + tests).

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { generate, writeMain, run, includeFlags, loadConfig, ROOT } from '../project.mjs';

export const name = 'host';

export function build(graph, outDir, opts = {}) {
  const cfg = loadConfig();
  const result = generate(graph, outDir, { ...opts, target: name });
  const main = writeMain(outDir, result.name, 'targets/host/render_main.cpp');
  const exe = path.join(outDir, process.platform === 'win32' ? 'render.exe' : 'render');
  if (fs.existsSync(exe)) fs.rmSync(exe);
  // Per-target implementation files of the nodes used (script runtime, sample
  // library): C++ files join the build, C files (Lua) are compiled once into
  // build/_objcache and linked.
  const extra = (result.info.targetSources && result.info.targetSources.host) || [];
  const objs = [];
  for (const rel of extra.filter((f) => f.endsWith('.c'))) {
    const o = cachedCObject(cfg, rel);
    if (!o.ok) return { ...o, result, exe };
    objs.push(o.obj);
  }
  const cxxSources = extra.filter((f) => !f.endsWith('.c')).map((f) => path.join(ROOT, f));
  // -ffp-contract=off: no FMA contraction, so float results are reproducible
  // and comparable with reference renders (test/equivalence).
  const r = run(cfg.hostCxx, [
    '-std=gnu++17', '-O2', '-ffp-contract=off', '-fno-fast-math', '-DTEST',
    '-Wall', '-Wno-unused-variable', '-Wno-unused-but-set-variable',
    ...includeFlags([outDir], result.info.includeDirs), main, ...cxxSources, ...objs, '-o', exe,
  ]);
  return { ...r, result, exe };
}

// A C source compiled once and reused by every later build. The key hashes
// the contents of every .c / .h in the source's directory (lua_all.c includes
// the rest of Lua), the compiler and the flags; the object is written under a
// temporary name and renamed, so a killed build never leaves a half file.
function cachedCObject(cfg, rel) {
  const src = path.join(ROOT, rel);
  const dirOf = path.dirname(src);
  const cc = cfg.hostCc || (/g\+\+(\.exe)?$/.test(cfg.hostCxx) ? cfg.hostCxx.replace(/g\+\+(\.exe)?$/, 'gcc$1')
    : /clang\+\+/.test(cfg.hostCxx) ? cfg.hostCxx.replace(/clang\+\+/, 'clang') : 'cc');
  const flags = ['-O2', '-ffp-contract=off', '-fno-fast-math', '-w'];
  const h = crypto.createHash('sha1').update([rel, cc, ...flags].join('|'));
  for (const f of fs.readdirSync(dirOf).filter((f) => /\.(c|h)$/.test(f)).sort()) h.update(f).update(fs.readFileSync(path.join(dirOf, f)));
  const key = h.digest('hex').slice(0, 12);
  const dir = path.join(ROOT, 'build', '_objcache');
  const obj = path.join(dir, `${path.basename(rel, '.c')}-${key}.o`);
  if (fs.existsSync(obj)) return { ok: true, obj, log: '' };
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${obj}.${process.pid}.tmp`;
  const r = run(cc, ['-x', 'c', ...flags, '-c', src, '-o', tmp]);
  if (r.ok) {
    try { fs.renameSync(tmp, obj); } catch { fs.rmSync(tmp, { force: true }); }   // a parallel build won the race: same object
  } else if (fs.existsSync(tmp)) fs.rmSync(tmp);
  return { ...r, obj };
}

// framesPath (optional): also render the screen pages (readFrames()).
// gridPath (optional): also record the grid LEDs (readGridFrames()).
export function render(exe, scoreText, wavPath, framesPath, gridPath) {
  const scoreFile = wavPath.replace(/\.wav$/, '.score.txt');
  fs.writeFileSync(scoreFile, scoreText);
  const args = [scoreFile, wavPath];
  if (framesPath || gridPath) args.push(framesPath || '-');
  if (gridPath) args.push(gridPath);
  return run(exe, args);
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

// Grid LED frames written by render_main.cpp ("FDGR", u16 cols, u16 rows,
// u16 fps, then per ui frame: u8 changed, cols*rows levels if changed)
// -> {cols, rows, fps, frames: [Uint8Array]}.
export function readGridFrames(file) {
  if (!fs.existsSync(file)) return null;
  const b = fs.readFileSync(file);
  if (b.toString('latin1', 0, 4) !== 'FDGR') throw new Error(`${file}: not a grid frames file`);
  const cols = b.readUInt16LE(4), rows = b.readUInt16LE(6), fps = b.readUInt16LE(8);
  const frames = [];
  let o = 10;
  while (o < b.length) {
    if (b[o++]) {
      frames.push(new Uint8Array(b.buffer, b.byteOffset + o, cols * rows));
      o += cols * rows;
    } else frames.push(frames[frames.length - 1] || new Uint8Array(cols * rows));
  }
  return { cols, rows, fps, frames };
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
