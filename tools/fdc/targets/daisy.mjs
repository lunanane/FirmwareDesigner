// Daisy target (Seed, Patch SM): graph + board file -> firmware .bin built
// with libDaisy, flashed over USB DFU.
//
// Bindings, per board, in the graph: "targets": {"<board>": {"bind": {
//   "<param>": "pot:N" | "cv:N" | "encoder:N" | "button:N" | "<element name>",
//   "<trigger>": "gate:N" | "button:N" | "click:N" | "cv:N" | "<element name>" }}}
// Unbound: toggles take buttons, other params the knobs then the encoders;
// button triggers take buttons, other triggers the gates, then the CV inputs.

import fs from 'node:fs';
import path from 'node:path';
import { ROOT, generate, run, includeFlags, loadConfig } from '../project.mjs';

export const name = 'daisy';

const SOM = {
  seed: { header: 'daisy_seed.h', pin: (p) => `daisy::seed::${p}`, define: 'FD_SOM_SEED 1' },
  patch_sm: { header: 'daisy_patch_sm.h', pin: (p) => `daisy::patch_sm::DaisyPatchSM::${p}`, define: 'FD_SOM_PATCH_SM 1' },
};
const ENCODER_STEPS = 64;    // detents for a param's full range

function check(cond, msg) {
  if (!cond) throw new Error(`board: ${msg}`);
}

// Board elements addressable by bindings, per kind.
function elements(board) {
  const pots = [], cvs = [];
  board.analog.forEach((a, i) => (a.cv ? cvs : pots).push({ ...a, analogIndex: i }));
  const buttons = board.buttons.map((x, i) => ({ ...x, buttonIndex: i }));
  return { pots, cvs, gates: board.gates, buttons, encoders: board.encoders,
    switches: buttons.filter((x) => x.latching), pushes: buttons.filter((x) => !x.latching) };
}

function resolveBinding(board, els, s, what) {
  if (s === 'none') return { kind: 'none', index: 0 };
  const byName = (list, kind, idx = (i) => i) => {
    const i = list.findIndex((e) => e.name === s);
    return i >= 0 ? { kind, index: idx(i), name: list[i].name } : null;
  };
  const named = byName(els.pots, 'analog', (i) => els.pots[i].analogIndex) || byName(els.cvs, 'analog', (i) => els.cvs[i].analogIndex)
    || byName(els.gates, 'gate') || byName(els.buttons, 'button') || byName(els.encoders, 'encoder');
  if (named) return named;
  const m = /^(pot|cv|gate|button|encoder|click):(\d+)$/.exec(String(s));
  if (!m) throw new Error(`${board.name}: bad binding "${s}" for ${what} (use pot:N, cv:N, gate:N, button:N, encoder:N, click:N or an element name)`);
  const k = Number(m[2]);
  const list = { pot: els.pots, cv: els.cvs, gate: els.gates, button: els.buttons, encoder: els.encoders, click: els.encoders }[m[1]];
  check(k < list.length, `${board.name} has no ${m[1]}:${k} (for ${what})`);
  if (m[1] === 'pot' || m[1] === 'cv') return { kind: 'analog', index: list[k].analogIndex, name: list[k].name };
  return { kind: m[1] === 'click' ? 'click' : m[1], index: k, name: list[k].name };
}

function bindings(graph, info, board) {
  const bind = (graph.targets && graph.targets[board.name] && graph.targets[board.name].bind) || {};
  const els = elements(board);
  const used = { analog: new Set(), gate: new Set(), button: new Set(), encoder: new Set(), click: new Set() };
  const params = info.params.map((p) => (bind[p.name] ? resolveBinding(board, els, bind[p.name], p.name) : null));
  const trigs = info.triggers.map((t) => (bind[t.name] ? resolveBinding(board, els, bind[t.name], t.name) : null));
  for (const b of [...params, ...trigs]) if (b && b.kind !== 'none') used[b.kind].add(b.index);
  const take = (kind, list, idx = (e, i) => i) => {
    for (let i = 0; i < list.length; ++i) {
      const index = idx(list[i], i);
      if (!used[kind].has(index)) { used[kind].add(index); return { kind, index, name: list[i].name }; }
    }
    return null;
  };
  const analogOf = (e) => e.analogIndex;
  // Toggles: latching switches first (they follow the switch), then momentary
  // buttons (each press flips). Button triggers: momentary buttons first.
  const btnOf = (e) => e.buttonIndex;
  info.params.forEach((p, i) => {
    if (!params[i] && p.widget === 'toggle') params[i] = take('button', els.switches, btnOf) || take('button', els.pushes, btnOf);
  });
  info.params.forEach((p, i) => {
    if (!params[i]) params[i] = take('analog', els.pots, analogOf) || take('encoder', els.encoders) || { kind: 'none', index: 0 };
  });
  info.triggers.forEach((t, i) => {
    if (!trigs[i] && t.widget === 'button') trigs[i] = take('button', els.pushes, btnOf) || take('button', els.switches, btnOf);
  });
  // CV inputs take CV jacks (volts) before triggers fall back to them.
  const cvins = (info.cvIns || []).map((c) => (bind[c.name] ? resolveBinding(board, els, bind[c.name], c.name) : null));
  for (const b of cvins) if (b && b.kind === 'analog') used.analog.add(b.index);
  cvins.forEach((c, i) => { if (!cvins[i]) cvins[i] = take('analog', els.cvs, analogOf) || { kind: 'none', index: 0 }; });
  info.triggers.forEach((t, i) => {
    if (!trigs[i]) trigs[i] = take('gate', els.gates) || take('analog', els.cvs, analogOf) || { kind: 'none', index: 0 };
  });
  for (const [i, b] of cvins.entries()) if (b.kind !== 'analog' && b.kind !== 'none') throw new Error(`${board.name}: CV In "${info.cvIns[i].name}" needs an analog input (cv:N or pot:N)`);
  const describe = (b) => (b.kind === 'none' ? 'unbound' : `${b.name}`);
  return {
    params, trigs, cvins,
    table: [
      ...info.params.map((p, i) => `  param   ${p.name.padEnd(16)} <- ${describe(params[i])}`),
      ...info.triggers.map((t, i) => `  trigger ${t.name.padEnd(16)} <- ${describe(trigs[i])}`),
      ...(info.cvIns || []).map((c, i) => `  cv in   ${c.name.padEnd(16)} <- ${describe(cvins[i])}`),
    ],
  };
}

function boardHeader(graph, board, b) {
  const som = SOM[board.som];
  check(som, `${board.name}: unknown som "${board.som}" (have: ${Object.keys(SOM).join(', ')})`);
  const f = (x) => (Number.isInteger(x) ? `${x}.0f` : `${x}f`);
  const K = { none: 'kSrcNone', analog: 'kSrcAnalog', gate: 'kSrcGate', button: 'kSrcButton', encoder: 'kSrcEncoder', click: 'kSrcEncoderClick' };
  const arr = (type, nm, items) => `static const ${type} ${nm}[${Math.max(1, items.length)}] = {${items.join(', ') || '{}'}};`;
  const analog = board.analog.map((a, i) => {
    const raw = a.raw || [0, 1], range = a.range || (a.cv ? [-5, 5] : [0, 1]);
    if (board.som === 'seed') check(a.pin, `${board.name}: analog[${i}] needs "pin"`);
    else check(a.adc, `${board.name}: analog[${i}] needs "adc" (CV_1..CV_8, ADC_9..ADC_12)`);
    const where = board.som === 'seed' ? som.pin(a.pin) : `daisy::patch_sm::${a.adc}`;
    return `{${where}, ${f(raw[0])}, ${f(raw[1])}, ${f(range[0])}, ${f(range[1])}, ${a.cv ? 'true' : 'false'}}`;
  });
  const L = [
    '// Generated by tools/fdc/targets/daisy.mjs from boards/' + board.name + '.board.json. Do not edit.',
    `#define ${som.define}`,
    `#define FD_BLOCK_SIZE ${board.audio && board.audio.blockSize ? board.audio.blockSize | 0 : 16}`,
    `#define FD_BOARD_TITLE ${JSON.stringify(board.title || board.name)}`,
    `#define FD_PATCH_TITLE ${JSON.stringify(graph.name)}`,
    `#include "${som.header}"`,
    'enum { kSrcNone, kSrcAnalog, kSrcGate, kSrcButton, kSrcEncoder, kSrcEncoderClick };',
    'struct FdSource { int kind; int index; };',
    board.som === 'seed'
      ? 'struct FdAnalog { daisy::Pin pin; float raw_lo, raw_hi, lo, hi; bool cv; };'
      : 'struct FdAnalog { int adc; float raw_lo, raw_hi, lo, hi; bool cv; };',
    'struct FdEncoderPins { daisy::Pin a, b, click; };',
    `static const float kFdFullScaleVolts = ${f((board.audio && board.audio.fullScaleVolts) || 5)};`,
    `static const float kFdEncoderSteps = ${f(ENCODER_STEPS)};`,
    `static const int kFdNumAnalog = ${board.analog.length};`,
    arr('FdAnalog', 'kFdAnalog', analog),
    `static const int kFdNumGates = ${board.gates.length};`,
  ];
  if (board.som === 'seed') {
    L.push(arr('daisy::Pin', 'kFdGatePins', board.gates.map((g) => som.pin(g.pin))));
    L.push(arr('bool', 'kFdGateInvert', board.gates.map((g) => (g.invert === false ? 'false' : 'true'))));
  } else {
    board.gates.forEach((g, i) => check(g.gate === i + 1, `${board.name}: Patch SM gates are {"gate": 1} and {"gate": 2}, in order`));
  }
  L.push(`static const int kFdNumButtons = ${board.buttons.length};`,
    arr('daisy::Pin', 'kFdButtonPins', board.buttons.map((x) => som.pin(x.pin))),
    arr('bool', 'kFdButtonLatching', board.buttons.map((x) => (x.latching ? 'true' : 'false'))),
    `static const int kFdNumEncoders = ${board.encoders.length};`,
    arr('FdEncoderPins', 'kFdEncoders', board.encoders.map((e) => `{${som.pin(e.a)}, ${som.pin(e.b)}, ${som.pin(e.click)}}`)),
    `static const int kFdNumLeds = ${board.leds.length};`,
    arr('daisy::Pin', 'kFdLedPins', board.leds.map((x) => som.pin(x.pin))),
    arr('FdSource', 'kFdParamSource', b.params.map((s) => `{${K[s.kind]}, ${s.index}}`)),
    arr('FdSource', 'kFdTrigSource', b.trigs.map((s) => `{${K[s.kind]}, ${s.index}}`)),
    arr('int', 'kFdCvSource', b.cvins.map((s) => (s.kind === 'analog' ? s.index : -1))), '');
  return L.join('\n');
}

function toolEnv() {
  const local = process.env.LOCALAPPDATA || '';
  const extra = [
    path.join(local, 'Programs', 'gcc-arm-none-eabi', 'gcc-arm-none-eabi-10.3-2021.10', 'bin'),
    path.join(local, 'Programs', 'make', 'bin'),
    path.join(local, 'Programs', 'dfu-util'),
    'C:\\Program Files\\Git\\usr\\bin',
  ];
  return { ...process.env, PATH: [...extra, process.env.PATH].join(path.delimiter) };
}

export function build(graph, outDir, opts = {}) {
  const board = opts.board;
  if (!board) return { ok: false, log: 'daisy target: no board (use --target <board name>, see boards/)' };
  const cfg = loadConfig();
  const libDaisy = path.resolve(cfg.libDaisyDir);
  if (!fs.existsSync(path.join(libDaisy, 'build', 'libdaisy.a'))) {
    return { ok: false, log: `libDaisy not built at ${libDaisy} (set libDaisyDir in fd.config.json, run make there)` };
  }
  const result = generate(graph, outDir, opts);
  let b, header;
  try {
    b = bindings(graph, result.info, board);
    header = boardHeader(graph, board, b);
  } catch (e) {
    return { ok: false, log: e.message, result };
  }
  fs.writeFileSync(path.join(outDir, 'daisy_board.h'), header);
  const shell = path.join(ROOT, 'targets', 'daisy', 'daisy_main.cpp').split(path.sep).join('/');
  fs.writeFileSync(path.join(outDir, 'main.cpp'), [
    `// Generated by FirmwareDesigner: ${result.name} for ${board.title || board.name}`,
    `#define FD_PATCH_NS fdgen::${result.name}`,
    `#include "${result.name}.cpp"`,
    '#include "daisy_board.h"',
    `#include "${shell}"`, ''].join('\n'));
  const rel = (p) => path.relative(outDir, p).split(path.sep).join('/');
  const incs = includeFlags([outDir]).map((x) => x.split(path.sep).join('/'))
    .map((x) => (/third_party/.test(x) ? x.replace(/^-I/, '-isystem ') : x));
  fs.writeFileSync(path.join(outDir, 'Makefile'), [
    `# Generated by FirmwareDesigner for ${board.title || board.name}. Build: make. Flash: fdc flash --target ${board.name}.`,
    `TARGET = ${result.name}`,
    'CPP_SOURCES = main.cpp',
    `C_INCLUDES += ${incs.join(' ')}`,
    `APP_TYPE ?= ${board.app || 'BOOT_NONE'}`,
    'OPT = -O2',
    `LIBDAISY_DIR = ${rel(libDaisy)}`,
    'SYSTEM_FILES_DIR = $(LIBDAISY_DIR)/core',
    'include $(SYSTEM_FILES_DIR)/Makefile', ''].join('\n'));
  const bin = path.join(outDir, 'build', `${result.name}.bin`);
  if (fs.existsSync(bin)) fs.rmSync(bin);
  const r = run('make', ['-j8'], { cwd: outDir, env: toolEnv() });
  const usage = (r.stdout || '').split(/\r?\n/).filter((l) => /^\s*(FLASH|DTCMRAM|SRAM|SDRAM|QSPIFLASH|RAM_D2|ITCMRAM):/.test(l));
  const ok = r.ok && fs.existsSync(bin);
  const log = (ok ? '' : r.log) + `\nboard: ${board.title || board.name} (${board.som}, ${board.app || 'BOOT_NONE'})\nbindings:\n${b.table.join('\n')}\n` +
    (usage.length ? `memory:\n${usage.join('\n')}\n` : '') + (ok ? `firmware: ${bin} (${fs.statSync(bin).size} bytes)\n` : 'build FAILED\n');
  return { ok, log, result, bin, outDir };
}

// libDaisy's own program-dfu (dfu-util to the APP_TYPE's flash address).
// The board must be in DFU mode first: hold BOOT, tap RESET (BOOT_NONE), or
// tap RESET with the Daisy bootloader for BOOT_SRAM apps.
export function flash(built) {
  return run('make', ['program-dfu'], { cwd: built.outDir, env: toolEnv() });
}
