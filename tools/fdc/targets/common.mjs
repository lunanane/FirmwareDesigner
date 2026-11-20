// Pieces the hardware target drivers share: binding pools and the bindings
// table in the build log, and the libDaisy toolchain (Daisy boards, ArPlus).

import fs from 'node:fs';
import path from 'node:path';
import { run, includeFlags } from '../project.mjs';

export const slash = (p) => p.split(path.sep).join('/');

// The graph's explicit bindings for one target ("targets": {key: {"bind": {...}}}).
export const bindMap = (graph, key) => (graph.targets && graph.targets[key] && graph.targets[key].bind) || {};

// io.note (a monophonic note input) exists on the hermod target and in the host preview only.
export function requireNoNote(result, target) {
  if (result.info.note) {
    throw new Error(`io.note (${result.info.note.id}) is not supported on ${target}: it is a note input for the hermod target ` +
      `(and the host preview). Use io.trigger / io.cv_in (V/oct) for this target.`);
  }
}

export const NONE = Object.freeze({ kind: 'none', index: 0 });

// Free hardware inputs per kind. Explicit bindings are marked first, then the
// defaults take what is left in each target's own order.
export class Pool {
  constructor(kinds) {
    this.used = Object.fromEntries(kinds.map((k) => [k, new Set()]));
  }
  mark(b) {
    if (b && this.used[b.kind]) this.used[b.kind].add(b.index);
  }
  // The first free index of `indices`, or null.
  take(kind, indices) {
    const index = indices.find((i) => !this.used[kind].has(i));
    if (index === undefined) return null;
    this.used[kind].add(index);
    return { kind, index };
  }
}

export const range = (n) => [...Array(n).keys()];

// Build-log table: one line per param, trigger and CV in.
// describe(binding, 'param' | 'trigger' | 'cv', index) -> text.
export function bindingTable(info, { params, trigs, cvins }, describe) {
  const rows = (list, bound, what, label) => list.map((x, i) => `  ${label} ${x.name.padEnd(16)} <- ${describe(bound[i], what, i)}`);
  return [
    ...rows(info.params, params, 'param', 'param  '),
    ...rows(info.triggers, trigs, 'trigger', 'trigger'),
    ...rows(info.cvIns || [], cvins, 'cv', 'cv in  '),
  ];
}

// ---- libDaisy (generic Daisy target and ArPlus)

export function daisyToolEnv() {
  const local = process.env.LOCALAPPDATA || '';
  const extra = [
    path.join(local, 'Programs', 'gcc-arm-none-eabi', 'gcc-arm-none-eabi-10.3-2021.10', 'bin'),
    path.join(local, 'Programs', 'make', 'bin'),
    path.join(local, 'Programs', 'dfu-util'),
    'C:\\Program Files\\Git\\usr\\bin',
  ];
  return { ...process.env, PATH: [...extra, process.env.PATH].join(path.delimiter) };
}

// -> the libDaisy directory, or null when it has not been built.
export function libDaisyDir(cfg) {
  const dir = path.resolve(cfg.libDaisyDir);
  return fs.existsSync(path.join(dir, 'build', 'libdaisy.a')) ? dir : null;
}

export const libDaisyMissing = (cfg) => `libDaisy not built at ${path.resolve(cfg.libDaisyDir)} (set libDaisyDir in fd.config.json, run make there)`;

// A libDaisy Makefile. Every path is relative to outDir: make and Windows
// drive letters do not mix. Vendored code is included with -isystem.
export function writeDaisyMakefile(outDir, { comment, name, sources, includeDirs = [], frontDirs = [], app, libDaisy }) {
  const rel = (p) => slash(path.relative(outDir, p));
  const incs = includeFlags([outDir, ...includeDirs], frontDirs).map(slash)
    .map((f) => (/third_party/.test(f) ? f.replace(/^-I/, '-isystem ') : f));
  fs.writeFileSync(path.join(outDir, 'Makefile'), [
    `# ${comment}`,
    `TARGET = ${name}`,
    `CPP_SOURCES = ${sources.join(' ')}`,
    `C_INCLUDES += ${incs.join(' ')}`,
    `APP_TYPE ?= ${app}`,
    'OPT = -O2',
    `LIBDAISY_DIR = ${rel(libDaisy)}`,
    'SYSTEM_FILES_DIR = $(LIBDAISY_DIR)/core',
    'include $(SYSTEM_FILES_DIR)/Makefile', ''].join('\n'));
}

// make -> {r, ok, bin, memory: the linker's region usage lines}
export function makeDaisy(outDir, name) {
  const bin = path.join(outDir, 'build', `${name}.bin`);
  if (fs.existsSync(bin)) fs.rmSync(bin);
  const r = run('make', ['-j8'], { cwd: outDir, env: daisyToolEnv() });
  const memory = (r.stdout || '').split(/\r?\n/).filter((l) => /^\s*(FLASH|DTCMRAM|SRAM|SDRAM|QSPIFLASH|RAM_D2|ITCMRAM):/.test(l));
  return { r, ok: r.ok && fs.existsSync(bin), bin, memory };
}
