// Builds the desktop example: the compiled MLR patch + the portable shell + the desktop board.
//
//   node examples/any_firmware/pc/build.mjs [outDir]       (default build/any_firmware)
//
// This is also the step-by-step recipe for your own build system: one compiled patch, the
// script runtime and Lua, the five shell files, your board. Each file is compiled on its own
// (-c) and linked at the end, the way a firmware makefile does it. The shell files are built
// with -Wall -Wextra -Werror: they are meant to be dropped into a warning-clean project.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { generate, readGraph, run, includeFlags, loadConfig, ROOT } from '../../../tools/fdc/project.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EX = path.resolve(HERE, '..');

export function build(outDir = path.join(ROOT, 'build', 'any_firmware'), extraFlags = []) {
  const cfg = loadConfig();
  fs.mkdirSync(outDir, { recursive: true });
  const gen = path.join(outDir, 'gen');
  const log = [];

  // (a) the patch: graph -> C++ (mlr.h, mlr.cpp). No target: it is a plain, board-independent patch.
  const graph = readGraph(path.join(ROOT, 'graphs', 'examples', 'mlr.fdg.json'));
  const result = generate(graph, gen, { source: 'graphs/examples/mlr.fdg.json' });

  const cxx = cfg.hostCxx;
  const cc = cfg.hostCc || (/g\+\+(\.exe)?$/.test(cxx) ? cxx.replace(/g\+\+(\.exe)?$/, 'gcc$1') : 'cc');
  const inc = includeFlags([gen, EX, path.join(ROOT, 'runtime', 'src'), path.join(ROOT, 'third_party', 'lua')]);
  const common = ['-std=gnu++17', '-O2', '-ffp-contract=off', '-fno-fast-math', ...extraFlags];
  const patchDefs = [`-DFD_APP_PATCH_HEADER="${result.name}.h"`, `-DFD_APP_PATCH=fdgen::${result.name}::Patch`];
  const objs = [];
  const compile = (src, flags, name) => {
    const o = path.join(outDir, `${name}.o`);
    const r = run(cxx, [...common, ...flags, ...inc, '-c', src, '-o', o]);
    log.push(r.log);
    if (!r.ok) throw Object.assign(new Error(`compile failed: ${src}\n${r.log}`), { log: log.join('\n') });
    objs.push(o);
  };
  const strict = ['-Wall', '-Wextra', '-Werror'];

  // (b) generated and shared code: not ours, not held to -Wextra
  compile(path.join(gen, `${result.name}.cpp`), ['-w'], 'patch');
  compile(path.join(ROOT, 'runtime', 'src', 'lua_node.cc'), ['-w'], 'lua_node');
  // Lua 5.4.7 as one C file; built once and reused while third_party/lua is unchanged
  const luaObj = path.join(ROOT, 'build', '_objcache', 'any_firmware_lua_all.o');
  const luaDir = path.join(ROOT, 'third_party', 'lua');
  const newest = Math.max(...fs.readdirSync(luaDir).map((f) => fs.statSync(path.join(luaDir, f)).mtimeMs));
  if (!fs.existsSync(luaObj) || fs.statSync(luaObj).mtimeMs < newest) {
    fs.mkdirSync(path.dirname(luaObj), { recursive: true });
    const r = run(cc, ['-x', 'c', '-O2', '-ffp-contract=off', '-fno-fast-math', '-w', '-c', path.join(luaDir, 'lua_all.c'), '-o', luaObj]);
    log.push(r.log);
    if (!r.ok) throw Object.assign(new Error(`compile failed: lua_all.c\n${r.log}`), { log: log.join('\n') });
  }
  objs.push(luaObj);

  // (c) the shell and the desktop board
  compile(path.join(EX, 'fd_app.cpp'), [...strict, ...patchDefs], 'fd_app');
  compile(path.join(EX, 'samples_stream.cc'), strict, 'samples_stream');
  compile(path.join(EX, 'lua_alloc.cc'), strict, 'lua_alloc');
  compile(path.join(EX, 'pc', 'pc_board.cpp'), strict, 'pc_board');
  compile(path.join(EX, 'pc', 'pc_main.cpp'), strict, 'pc_main');
  const mainObj = objs.pop();                          // pc_main.o goes into pc_main only
  compile(path.join(EX, 'pc', 'alloc_stress.cpp'), strict, 'alloc_stress');
  const stressObj = objs.pop();
  objs.push(mainObj);

  const exe = path.join(outDir, process.platform === 'win32' ? 'pc_main.exe' : 'pc_main');
  if (fs.existsSync(exe)) fs.rmSync(exe);
  const r = run(cxx, [...objs, '-o', exe]);
  log.push(r.log);
  if (!r.ok) throw Object.assign(new Error(`link failed\n${r.log}`), { log: log.join('\n') });
  // the allocator stress test: the shell's allocator + the script runtime, no patch
  const stressExe = path.join(outDir, process.platform === 'win32' ? 'alloc_stress.exe' : 'alloc_stress');
  const rs = run(cxx, [stressObj, ...objs.filter((o) => !/(patch|fd_app|pc_main).o$/.test(o)), '-o', stressExe]);
  log.push(rs.log);
  if (!rs.ok) throw Object.assign(new Error(`link failed (alloc_stress): ${rs.log}`), { log: log.join(String.fromCharCode(10)) });
  return { exe, stressExe, outDir, gen, name: result.name, log: log.join('\n') };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const r = build(process.argv[2] ? path.resolve(process.argv[2]) : undefined);
    console.log(`built ${r.exe}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
