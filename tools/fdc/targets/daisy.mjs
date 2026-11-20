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
import { generate, writeMain, run, loadConfig } from '../project.mjs';
import { NONE, Pool, bindMap, bindingTable, requireNoNote, daisyToolEnv, libDaisyDir, libDaisyMissing, makeDaisy, range, writeDaisyMakefile } from './common.mjs';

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
  if (s === 'none') return NONE;
  const byName = (list, kind, idx = (i) => i) => {
    const i = list.findIndex((e) => e.name === s);
    return i >= 0 ? { kind, index: idx(i) } : null;
  };
  const named = byName(els.pots, 'analog', (i) => els.pots[i].analogIndex) || byName(els.cvs, 'analog', (i) => els.cvs[i].analogIndex)
    || byName(els.gates, 'gate') || byName(els.buttons, 'button') || byName(els.encoders, 'encoder');
  if (named) return named;
  const m = /^(pot|cv|gate|button|encoder|click):(\d+)$/.exec(String(s));
  if (!m) throw new Error(`${board.name}: bad binding "${s}" for ${what} (use pot:N, cv:N, gate:N, button:N, encoder:N, click:N or an element name)`);
  const k = Number(m[2]);
  const list = { pot: els.pots, cv: els.cvs, gate: els.gates, button: els.buttons, encoder: els.encoders, click: els.encoders }[m[1]];
  check(k < list.length, `${board.name} has no ${m[1]}:${k} (for ${what})`);
  if (m[1] === 'pot' || m[1] === 'cv') return { kind: 'analog', index: list[k].analogIndex };
  return { kind: m[1], index: k };
}

function bindings(graph, info, board) {
  const bind = bindMap(graph, board.name);
  const els = elements(board);
  const explicit = (name) => (bind[name] ? resolveBinding(board, els, bind[name], name) : null);
  const pool = new Pool(['analog', 'gate', 'button', 'encoder', 'click']);
  const params = info.params.map((p) => explicit(p.name));
  const trigs = info.triggers.map((t) => explicit(t.name));
  for (const b of [...params, ...trigs]) pool.mark(b);
  const POTS = els.pots.map((e) => e.analogIndex), CVS = els.cvs.map((e) => e.analogIndex);
  const SWITCHES = els.switches.map((e) => e.buttonIndex), PUSHES = els.pushes.map((e) => e.buttonIndex);
  const GATES = range(els.gates.length), ENCODERS = range(els.encoders.length);
  // Toggles: latching switches first (they follow the switch), then momentary
  // buttons (each press flips). Button triggers: momentary buttons first.
  info.params.forEach((p, i) => {
    if (!params[i] && p.widget === 'toggle') params[i] = pool.take('button', SWITCHES) || pool.take('button', PUSHES);
  });
  info.params.forEach((p, i) => { if (!params[i]) params[i] = pool.take('analog', POTS) || pool.take('encoder', ENCODERS) || NONE; });
  info.triggers.forEach((t, i) => {
    if (!trigs[i] && t.widget === 'button') trigs[i] = pool.take('button', PUSHES) || pool.take('button', SWITCHES);
  });
  // CV inputs take CV jacks (volts) before triggers fall back to them.
  const cvins = (info.cvIns || []).map((c) => explicit(c.name));
  for (const b of cvins) if (b && b.kind === 'analog') pool.mark(b);
  cvins.forEach((b, i) => { if (!b) cvins[i] = pool.take('analog', CVS) || NONE; });
  info.triggers.forEach((t, i) => { if (!trigs[i]) trigs[i] = pool.take('gate', GATES) || pool.take('analog', CVS) || NONE; });
  for (const [i, b] of cvins.entries()) if (b.kind !== 'analog' && b.kind !== 'none') throw new Error(`${board.name}: CV In "${info.cvIns[i].name}" needs an analog input (cv:N or pot:N)`);
  const ELEMENTS = { analog: board.analog, gate: board.gates, button: board.buttons, encoder: board.encoders, click: board.encoders };
  const describe = (b) => (b.kind === 'none' ? 'unbound' : ELEMENTS[b.kind][b.index].name);
  return { params, trigs, cvins, table: bindingTable(info, { params, trigs, cvins }, describe) };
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

export function build(graph, outDir, opts = {}) {
  const board = opts.board;
  if (!board) return { ok: false, log: 'daisy target: no board (use --target <board name>, see boards/)' };
  const cfg = loadConfig();
  const libDaisy = libDaisyDir(cfg);
  if (!libDaisy) return { ok: false, log: libDaisyMissing(cfg) };
  const result = generate(graph, outDir, { ...opts, target: name });
  requireNoNote(result, 'daisy');
  let b, header;
  try {
    b = bindings(graph, result.info, board);
    header = boardHeader(graph, board, b);
  } catch (e) {
    return { ok: false, log: e.message, result };
  }
  fs.writeFileSync(path.join(outDir, 'daisy_board.h'), header);
  const title = board.title || board.name;
  writeMain(outDir, result.name, 'targets/daisy/daisy_main.cpp', { title: `${result.name} for ${title}`, glue: ['daisy_board.h'] });
  writeDaisyMakefile(outDir, {
    comment: `Generated by FirmwareDesigner for ${title}. Build: make. Flash: fdc flash --target ${board.name}.`,
    name: result.name, sources: ['main.cpp'], frontDirs: result.info.includeDirs, app: board.app || 'BOOT_NONE', libDaisy,
  });
  const m = makeDaisy(outDir, result.name);
  const log = (m.ok ? '' : m.r.log) + `\nboard: ${title} (${board.som}, ${board.app || 'BOOT_NONE'})\nbindings:\n${b.table.join('\n')}\n` +
    (m.memory.length ? `memory:\n${m.memory.join('\n')}\n` : '') + (m.ok ? `firmware: ${m.bin} (${fs.statSync(m.bin).size} bytes)\n` : 'build FAILED\n');
  return { ok: m.ok, log, result, bin: m.bin, outDir };
}
// libDaisy's own program-dfu (dfu-util to the APP_TYPE's flash address).
// The board must be in DFU mode first: hold BOOT, tap RESET (BOOT_NONE), or
// tap RESET with the Daisy bootloader for BOOT_SRAM apps.
export function flash(built) {
  return run('make', ['program-dfu'], { cwd: built.outDir, env: daisyToolEnv() });
}
