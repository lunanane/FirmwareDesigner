// Hermod target: graph -> HXP plugin (an ARM ELF relocatable object the modded
// Squarp Hermod loads from /HERMODX/VOICES/<NAME>.HXP; ABI 2 in the firmware tree,
// src/plugin/hxp_abi.h, design/PLUGINS.md and design/APPS.md). Two kinds:
//   voice plugin  a note-driven mono voice (the default)
//   app plugin    a graph that uses grid nodes, or names more than one io.audio_out
//                 (or targets.hermod.app: true): it keeps all its outputs (MIX + stems),
//                 plays itself, owns a grid page (hxp_app_t, see targets/hermod/hxp_shell.cpp)
//
//   node tools/fdc/cli.mjs build <graph> --target hermod   -> build/hermod/<graph>/<NAME>.HXP
//
// Graph options (all optional), "targets": {"hermod": {...}}:
//   file        file name without extension: 8.3 safe, upper case, max 8 chars (default: graph name; a graph name
//               FatFs cannot hold is an error, a long one is cut with a warning: set file for library graphs)
//   name        name in the model list, max 12 characters (default: graph label / name)
//   author      default "FirmwareDesigner"
//   groups      PARAM page groups: [["Cutoff", "Res"], ["Decay"]] = P1, P2, ... by param name. Params not
//               listed fill the remaining slots in order (4 per group). Or {"Cutoff": 0, "Res": 0, "Decay": 1}.
//   groupNames  up to 8 names for P1..P8 (default "P1".."P8")
//   maxVoices   suggested polyphony limit (default 0 = none)
//   mono        true: never more than one instance per track (HXP_F_MONO)
//   needsGate   force HXP_F_NEEDS_GATE on / off (default: on when io.note's gate output is wired)
//   outScale    audio scale (default 0.2: graph audio is in volts, 5 V = synth bus full scale)
//   app         true / false: force an app plugin / a voice plugin (default: decided by the graph, see above)
//
// Build steps: compile the Patch + targets/hermod/hxp_shell.cpp for Cortex-M7 (-c) and every per-target
// source of the nodes used (script runtime, sample library: each its own object), audit the undefined
// symbols of every object against what that object may use, partial link (ld -r) with --gc-sections
// rooted at hxp_plugin and libgcc, strip unwind tables / comments, reject static constructors, audit
// relocation types, report sizes.
//
// Audit policy (the firmware's export table is the contract, docs/TARGETS.md lists it):
//   - the Patch + shell object (the audio path: players, mixers, DSP): single-precision libm and
//     memcpy / memset / memmove only. No doubles, no Lua, no hx_*.
//   - runtime/src/hermod/samples.cc: the above + hx_smp_*.
//   - runtime/src/hermod/lua_shim.cc: the above + hx_lua_alloc, hx_log.
//   - runtime/src/lua_node.cc (script runtime, MAIN LOOP ONLY): the above + the public Lua API
//     (lua_* luaL_* luaopen_*), setjmp / longjmp and the C library functions it uses, and it may use
//     the libgcc soft-double helpers (Lua numbers are doubles; the helpers are linked into the plugin
//     from libgcc, they are not firmware exports). Nothing else may.

import fs from 'node:fs';
import path from 'node:path';
import { generate, writeMain, run, includeFlags, loadConfig, ROOT } from '../project.mjs';
import { daisyToolEnv } from './common.mjs';

export const name = 'hermod';

// hxp_exports[] of the firmware (hxp_abi.h header comment).
export const HERMOD_EXPORTS = new Set(['memcpy', 'memset', 'memmove', 'sinf', 'cosf', 'tanf', 'expf', 'logf', 'log2f',
  'log10f', 'powf', 'sqrtf', 'tanhf', 'floorf', 'ceilf', 'fmodf', 'atanf', 'atan2f', 'roundf', 'lrintf', 'fabsf',
  'exp2f', 'asinf', 'acosf', 'sinhf', 'coshf', 'truncf']);

// Host services of hxp_abi.h (ABI 2): log, millis, the Lua allocator, the sample library.
export const HERMOD_HX_SERVICES = new Set(['hx_log', 'hx_millis', 'hx_lua_alloc', 'hx_smp_folders', 'hx_smp_folder_name',
  'hx_smp_files', 'hx_smp_file_name', 'hx_smp_select', 'hx_smp_cue', 'hx_smp_loop', 'hx_smp_view', 'hx_smp_seek']);
const HX_SMP = new Set([...HERMOD_HX_SERVICES].filter((x) => x.startsWith('hx_smp_')));

// C library functions the script runtime uses, plus the runaway-script escape.
export const HERMOD_CLIB = new Set(['strlen', 'strcmp', 'strncmp', 'strchr', 'strcspn', 'strstr', 'memchr', 'snprintf', 'setjmp', 'longjmp']);

// The whole public Lua API: every function declared LUA_API / LUALIB_API / LUAMOD_API in lua.h, lauxlib.h and
// lualib.h of third_party/lua (Lua 5.4.7, the same release and luaconf.h as the firmware's).
let luaApi = null;
export function luaApiNames() {
  if (luaApi) return luaApi;
  luaApi = new Set();
  for (const h of ['lua.h', 'lauxlib.h', 'lualib.h']) {
    const text = fs.readFileSync(path.join(ROOT, 'third_party', 'lua', h), 'utf8');
    for (const m of text.matchAll(/(?:LUA_API|LUALIB_API|LUAMOD_API)[^\n;(]*\((\w+)\)\s*\(/g)) luaApi.add(m[1]);
  }
  return luaApi;
}

// Everything the firmware must export for plugins with script nodes and the sample library: the contract
// agent B / the firmware's hxp_exports[] implements (docs/TARGETS.md).
export function hermodExportContract() {
  return { libm: [...HERMOD_EXPORTS], services: [...HERMOD_HX_SERVICES], clib: [...HERMOD_CLIB], lua: [...luaApiNames()].sort() };
}

// What each kind of object may leave undefined (see the audit policy at the top).
//   libm: the float libm + memcpy family; extra: more names; softDouble: libgcc's __aeabi_d* helpers are tolerated
//   (they get linked in from libgcc, they are not firmware exports).
export const POLICY = {
  audio: () => ({ ok: HERMOD_EXPORTS, softDouble: false, what: 'the audio path' }),
  samples: () => ({ ok: new Set([...HERMOD_EXPORTS, ...HX_SMP]), softDouble: false, what: 'the sample library shim' }),
  luaShim: () => ({ ok: new Set([...HERMOD_EXPORTS, 'hx_lua_alloc', 'hx_log', ...luaApiNames()]), softDouble: false, what: 'the Lua shim' }),
  script: () => ({ ok: new Set([...HERMOD_EXPORTS, ...HERMOD_CLIB, ...luaApiNames()]), softDouble: true, what: 'the script runtime (main loop only)' }),
};
// Which policy a per-target source file gets (anything else is held to the strict audio policy plus hx_*).
const SOURCE_POLICY = { 'runtime/src/lua_node.cc': 'script', 'runtime/src/hermod/lua_shim.cc': 'luaShim', 'runtime/src/hermod/samples.cc': 'samples' };

// Relocation types the firmware loader implements.
export const RELOC_OK = new Set(['R_ARM_ABS32', 'R_ARM_REL32', 'R_ARM_THM_CALL', 'R_ARM_THM_JUMP24', 'R_ARM_THM_JUMP11',
  'R_ARM_THM_JUMP8', 'R_ARM_THM_MOVW_ABS_NC', 'R_ARM_THM_MOVT_ABS', 'R_ARM_PREL31', 'R_ARM_NONE', 'R_ARM_V4BX',
  'R_ARM_TARGET1']);

const DOUBLE_LIBM = new Set(['sin', 'cos', 'tan', 'exp', 'log', 'log2', 'log10', 'pow', 'sqrt', 'tanh', 'floor', 'ceil',
  'fmod', 'atan', 'atan2', 'round', 'lrint', 'fabs', 'exp2', 'asin', 'acos', 'sinh', 'cosh', 'trunc', 'fmin', 'fmax',
  'cbrt', 'hypot', 'sincos', 'ldexp', 'frexp', 'modf', 'rint', 'nearbyint', 'copysign', 'expm1', 'log1p']);
// -fsingle-precision-constant is on, so an unsuffixed literal (1.5) is already a float and is not what brings doubles in.
const HINT_FLOAT = 'use the float functions (sinf, powf, ...) and keep the math in float: the double comes from calling a double function (sin, pow, ...) on a float, from a double variable / cast, or from variadic (printf-style) promotion; unsuffixed literals are already float (-fsingle-precision-constant)';
const RE_SOFT_DOUBLE = /^__aeabi_(d|f2d|l2d|ul2d|i2d|ui2d)|^__(extend|trunc)(sf|df)|^__(add|sub|mul|div|neg|eq|ne|lt|le|gt|ge|cmp|unord)df/;

// Why an undefined symbol is a problem, or null when it is allowed: pol = { ok: Set of allowed names, softDouble }.
// The default policy is a plain voice's: the float libm and memcpy family only.
export function symbolProblem(sym, pol = { ok: HERMOD_EXPORTS, softDouble: false }) {
  if (pol.ok.has(sym)) return null;
  if (pol.softDouble && (RE_SOFT_DOUBLE.test(sym) || /^__aeabi_(?!atexit)/.test(sym))) return null;   // libgcc helpers: linked into the plugin
  if (DOUBLE_LIBM.has(sym) || RE_SOFT_DOUBLE.test(sym)) return `double-precision "${sym}": ${HINT_FLOAT}`;
  if (/^__cxa_|^_ZSt|^_ZN(St|Ss)|^_Zn[wa]|^_Zd[la]|^__gxx_|^__dso_handle|^__aeabi_atexit|^atexit/.test(sym)) {
    return `C++ runtime "${sym}" (exceptions, heap new/delete, guards or atexit): the plugin has no C++ runtime`;
  }
  if (sym === '_GLOBAL_OFFSET_TABLE_') return `"${sym}": the plugin was compiled position independent (-fPIC)`;
  if (HERMOD_HX_SERVICES.has(sym) || HERMOD_CLIB.has(sym) || /^lua(L)?_|^luaopen_/.test(sym)) {
    return `"${sym}" is a firmware service a plugin of this kind may not use (${pol.what || 'a plain voice'}): host services and the Lua API are for app plugins with script / sample nodes, and only in their own object`;
  }
  return `"${sym}" is not in the Hermod export list (${[...pol.ok].join(' ')})`;
}

// Is the graph an app plugin? A grid node (compile's info.grid), more than one io.audio_out with a name, or
// targets.hermod.app: true make one; targets.hermod.app: false forces a voice (extra outputs are then dropped).
export function namedAudioOuts(graph) {
  return Object.values(graph.nodes || {}).filter((n) => n.type === 'io.audio_out' && n.props && String(n.props.name || '').trim()).length;
}
export function isApp(graph, info = {}) {
  const opt = (graph.targets && graph.targets.hermod) || {};
  if (opt.app !== undefined) return !!opt.app;
  return !!info.grid || namedAudioOuts(graph) > 1;
}

// 8.3 safe upper-case file name (without extension), at most 8 characters.
export function hxpFileName(graph, opt = (graph.targets && graph.targets.hermod) || {}) {
  const base = String(opt.file || graph.name || 'voice').replace(/.hxp$/i, '').toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 8);
  return base || 'VOICE';
}

// The file name plus what to tell the user: { file, warn: [...], error: string | null }.
// With targets.hermod.file the name is the author's choice (cleaned up, warned about); without it the name is
// derived from the graph name, which must then already be FatFs 8.3 safe (A-Z 0-9 _), or the build fails.
export function hxpFileCheck(graph, opt = (graph.targets && graph.targets.hermod) || {}) {
  const file = hxpFileName(graph, opt);
  const warn = [];
  let error = null;
  if (opt.file) {
    const raw = String(opt.file).replace(/.hxp$/i, '');
    if (/[^A-Za-z0-9_]/.test(raw)) warn.push(`targets.hermod.file "${opt.file}" has characters an 8.3 name cannot hold, using "${file}"`);
    else if (raw.length > 8) warn.push(`targets.hermod.file "${opt.file}" is longer than 8 characters, using "${file}"`);
  } else {
    const raw = String(graph.name || 'voice');
    const bad = [...new Set(raw.match(/[^A-Za-z0-9_]/g) || [])];
    if (bad.length) {
      error = `hermod: the file name is derived from the graph name "${raw}", which contains characters FatFs 8.3 cannot hold (${bad.map((c) => JSON.stringify(c)).join(' ')}); ` +
        'set "targets": {"hermod": {"file": "MYVOICE"}} (A-Z, 0-9, _, at most 8 characters)';
    } else if (raw.length > 8) {
      warn.push(`file name derived from the graph name "${raw}" is cut to "${file}" (8.3); set targets.hermod.file, especially for graphs in a library where names can collide`);
    }
  }
  return { file, warn, error };
}

// Param ranges: finite numbers, min < max (enums are derived from the list and not checked).
export function checkParamRanges(params) {
  for (const p of params) {
    if (Array.isArray(p.enums)) {
      if (!p.enums.length) throw new Error(`hermod: enum param "${p.name}" has no entries`);
      continue;
    }
    for (const k of ['min', 'max', 'default']) {
      if (typeof p[k] !== 'number' || !Number.isFinite(p[k])) throw new Error(`hermod: param "${p.name}": ${k} is not a finite number (${p[k]})`);
    }
    if (!(p.min < p.max)) throw new Error(`hermod: param "${p.name}": min (${p.min}) must be less than max (${p.max})`);
  }
}

// info.params + the "groups" option -> group index per param, or throws.
export function paramGroups(params, opt = {}) {
  const P = params.length;
  if (P > 32) throw new Error(`hermod: ${P} params, the PARAM page has room for 32 (8 groups of 4)`);
  const group = new Array(P).fill(-1);
  const indexOf = (n) => {
    const i = params.findIndex((p) => p.name === n);
    if (i < 0) throw new Error(`hermod: "groups" names unknown param "${n}" (have: ${params.map((p) => p.name).join(', ') || 'none'})`);
    return i;
  };
  const assign = (n, g) => {
    if (!Number.isInteger(g) || g < 0 || g > 7) throw new Error(`hermod: group of "${n}" must be 0..7 (P1..P8), got ${g}`);
    const i = indexOf(n);
    if (group[i] >= 0) throw new Error(`hermod: param "${n}" is in two groups`);
    group[i] = g;
  };
  const g = opt.groups;
  if (Array.isArray(g)) {
    if (g.length > 8) throw new Error('hermod: "groups" has more than 8 groups');
    g.forEach((names, k) => (Array.isArray(names) ? names : [names]).forEach((n) => assign(n, k)));
  } else if (g && typeof g === 'object') {
    for (const [n, k] of Object.entries(g)) assign(n, k);
  } else if (g !== undefined) throw new Error('hermod: "groups" must be an array of name lists or {param: group}');
  const fill = new Array(8).fill(0);
  group.forEach((k) => k >= 0 && ++fill[k]);
  let cur = 0;
  for (let i = 0; i < P; ++i) {
    if (group[i] >= 0) continue;
    while (cur < 8 && fill[cur] >= 4) ++cur;
    if (cur >= 8) throw new Error(`hermod: no room left in P1..P8 for param "${params[i].name}" (explicit "groups" take slots)`);
    group[i] = cur;
    ++fill[cur];
  }
  fill.forEach((c, k) => {
    if (c > 4) throw new Error(`hermod: group P${k + 1} has ${c} params, the PARAM page shows 4`);
  });
  return group;
}

const UNITS = { none: 'HXP_UNIT_NONE', percent: 'HXP_UNIT_PERCENT', hz: 'HXP_UNIT_HZ', semitones: 'HXP_UNIT_SEMI', db: 'HXP_UNIT_DB',
  ms: 'HXP_UNIT_MS', seconds: 'HXP_UNIT_SEC', volts: 'HXP_UNIT_VOLT', enum: 'HXP_UNIT_ENUM' };
const cstr = (s) => JSON.stringify(String(s));
const fl = (x) => {
  const s = String(Number(x));
  return (/[.eE]/.test(s) ? s : `${s}.0`) + 'f';
};

// Does a wire leave io.note's gate output? (top-level edges only)
function gateWired(graph, note) {
  return !!note && (note.gateWired !== undefined ? !!note.gateWired : (graph.edges || []).some((e) => e[0] === `${note.id}.gate`));   // compile's answer counts live consumers only (a gate that fed only a dropped aux output does not)
}

// The generated glue header: everything the shell needs from the graph.
export function glue(graph, info, abiHeader) {
  const opt = (graph.targets && graph.targets.hermod) || {};
  const warn = [];
  let pname = String(opt.name || graph.label || graph.name);
  if (pname.length > 12) {
    warn.push(`model name "${pname}" is longer than 12 characters, cut to "${pname.slice(0, 12)}"`);
    pname = pname.slice(0, 12);
  }
  checkParamRanges(info.params);
  const groups = paramGroups(info.params, opt);
  if (opt.groupNames !== undefined && (!Array.isArray(opt.groupNames) || opt.groupNames.length > 8)) {
    throw new Error('hermod: "groupNames" must be a list of at most 8 names');
  }
  const gnames = Array.from({ length: 8 }, (_, k) => String((opt.groupNames && opt.groupNames[k]) || `P${k + 1}`));
  let flags = 0;
  const needsGate = opt.needsGate !== undefined ? !!opt.needsGate : gateWired(graph, info.note);
  const app = isApp(graph, info);
  if (needsGate) flags |= 1;
  if (opt.mono || app) flags |= 2;                      // an app is one instance
  if (app && (info.audioOut < 1 || info.audioOut > 8)) throw new Error(`hermod: an app plugin has 1..8 audio outputs (HXP_APP_MAX_OUTS), this graph has ${info.audioOut}`);
  if (app) {
    for (const nm of info.audioOutNames || []) if (String(nm).length > 4) warn.push(`output name "${nm}" is longer than 4 characters: the firmware shows only the first 4`);
  }
  const voct = (info.cvIns || []).findIndex((c) => c.mode === 'voct');
  const L = [];
  L.push('// Generated by tools/fdc/targets/hermod.mjs. Do not edit.');
  L.push(`#include <${abiHeader}>`);
  L.push(`#define HX_NAME ${cstr(pname)}`);
  L.push(`#define HX_AUTHOR ${cstr(opt.author || 'FirmwareDesigner')}`);
  L.push(`#define HX_FLAGS ${flags}u`);
  L.push(`#define HX_MAX_VOICES ${app ? 1 : opt.maxVoices | 0}`);
  L.push(`#define HX_APP ${app ? 1 : 0}                 // an app plugin: hxp_app_t, all outputs`);
  L.push(`#define HX_APP_FLAGS ${info.grid ? 'HXP_APP_GRID' : '0'}`);
  L.push(`#define HX_OUT_SCALE ${fl(opt.outScale ?? 0.2)}`);
  L.push(`#define HX_VOCT_CV ${voct}`);
  info.params.forEach((p, i) => {
    if (Array.isArray(p.enums)) L.push(`static const char* const kHxEnum${i}[] = { ${p.enums.map(cstr).join(', ')} };`);
  });
  L.push(`static const char* const kHxGroupNames[8] = { ${gnames.map(cstr).join(', ')} };`);
  L.push('static const hxp_param_t kHxParams[] = {');
  if (!info.params.length) L.push('  { "", 0.0f, 1.0f, 0.0f, 0, 0, 0, 0, 0 },');
  info.params.forEach((p, i) => {
    const en = Array.isArray(p.enums);
    const unit = en ? 'HXP_UNIT_ENUM' : UNITS[p.unit] || 'HXP_UNIT_NONE';
    const min = en ? 0 : p.min, max = en ? p.enums.length - 1 : p.max;
    L.push(`  { ${cstr(p.name)}, ${fl(min)}, ${fl(max)}, ${fl(p.default)}, ${unit}, ${p.decimals | 0}, ${groups[i]}, 0, ${en ? `kHxEnum${i}` : '0'} },`);
  });
  L.push('};', '');
  return { text: L.join('\n'), groups, groupNames: gnames, flags, name: pname, warn, app, outs: app ? info.audioOutNames : [] };
}

// ---------------------------------------------------------------- ELF helpers (binutils text output)

const tool = (cfg, t) => cfg.armCxx.replace(/(g\+\+|c\+\+|gcc)(\.exe)?$/, `${t}$2`);

export function undefinedSymbols(cfg, file, env) {
  return (run(tool(cfg, 'nm'), ['-u', file], { env }).stdout || '')
    .split(/\r?\n/).map((l) => l.trim().split(/\s+/).pop()).filter(Boolean);
}

// readelf -S -W -> [{name, type, flags, size, align}]
export function sections(cfg, file, env) {
  const out = [];
  const re = /^\s*\[\s*\d+\]\s+(\S+)\s+(\S+)\s+[0-9a-f]+\s+[0-9a-f]+\s+([0-9a-f]+)\s+[0-9a-f]+\s*([A-Z]*)\s+\d+\s+\d+\s+(\d+)/;
  for (const l of (run(tool(cfg, 'readelf'), ['-S', '-W', file], { env }).stdout || '').split(/\r?\n/)) {
    const m = re.exec(l);
    if (m) out.push({ name: m[1], type: m[2], size: parseInt(m[3], 16), flags: m[4], align: Number(m[5]) });
  }
  return out;
}

// readelf -r -W -> Map type -> count
export function relocTypes(cfg, file, env) {
  const map = new Map();
  for (const l of (run(tool(cfg, 'readelf'), ['-r', '-W', file], { env }).stdout || '').split(/\r?\n/)) {
    const m = /^[0-9a-f]{8}\s+[0-9a-f]+\s+(R_ARM_\w+)/.exec(l.trim());
    if (m) map.set(m[1], (map.get(m[1]) || 0) + 1);
  }
  return map;
}

// text = executable, rodata = other read-only alloc, data = writable PROGBITS, bss = NOBITS
export function sizeSummary(secs) {
  const s = { text: 0, rodata: 0, data: 0, bss: 0 };
  for (const x of secs) {
    if (!x.flags.includes('A')) continue;
    if (x.type === 'NOBITS') s.bss += x.size;
    else if (x.flags.includes('X')) s.text += x.size;
    else if (x.flags.includes('W')) s.data += x.size;
    else s.rodata += x.size;
  }
  return s;
}

const fail = (log, extra = {}) => ({ ok: false, log, ...extra });

// A copy of the graph without its top-level io.audio_out nodes of channel >= 1
// (kept as it is when channel 0 is not used: the shell then outputs silence).
export function dropExtraOutputs(graph) {
  const outs = Object.entries(graph.nodes).filter(([, n]) => n.type === 'io.audio_out');
  const ch = (n) => (n.props && n.props.channel) | 0;
  if (!outs.some(([, n]) => ch(n) === 0)) return graph;
  const drop = new Set(outs.filter(([, n]) => ch(n) >= 1).map(([id]) => id));
  if (!drop.size) return graph;
  const g = JSON.parse(JSON.stringify(graph));
  for (const id of drop) delete g.nodes[id];
  g.edges = g.edges.filter(([, to]) => !drop.has(String(to).split('.')[0]));
  return g;
}


// Global symbols an object defines (nm --defined-only, upper case type letters = global / weak).
export function definedSymbols(cfg, file, env) {
  const out = new Set();
  for (const l of (run(tool(cfg, 'nm'), ['--defined-only', file], { env }).stdout || '').split(/\r?\n/)) {
    const m = /^\S*\s+([A-Z])\s+(\S+)$/.exec(l.trim());
    if (m) out.add(m[2]);
  }
  return out;
}

// Problems of one object's undefined symbols under its policy (symbols another object of the plugin defines are fine).
function auditObject(cfg, file, env, pol, defined) {
  return undefinedSymbols(cfg, file, env).filter((s) => !defined.has(s)).map((s) => symbolProblem(s, pol)).filter(Boolean);
}

export function build(graph, outDir, opts = {}) {
  const cfg = loadConfig();
  const env = daisyToolEnv();
  const abiDir = path.resolve(cfg.hermodDir, 'src', 'plugin');
  if (!fs.existsSync(path.join(abiDir, 'hxp_abi.h'))) {
    return fail(`hxp_abi.h not found in ${abiDir} (set hermodDir in fd.config.json to the Hermod firmware directory, fw/hermod)`);
  }
  const opt = (graph.targets && graph.targets.hermod) || {};
  // A voice plugin renders audio channel 0 only (hxp_shell.cpp), so everything that only feeds io.audio_out
  // channels >= 1 (an aux output, a second LPG ...) is dropped before compiling: the compiler keeps what reaches
  // any output. An app plugin keeps all its outputs: MIX on channel 0 and the stems after it (HXP_APP_MAX_OUTS).
  // An app is decided by the graph (isApp): named outputs, or a grid node (known only after compiling).
  let result = generate(opt.app !== undefined || namedAudioOuts(graph) > 1 ? graph : dropExtraOutputs(graph), outDir, { ...opts, target: name });
  if (opt.app === undefined && namedAudioOuts(graph) <= 1 && result.info.grid) result = generate(graph, outDir, { ...opts, target: name });
  const info = result.info;
  const app = isApp(graph, info);
  if (info.audioOut < 1) return fail('hermod: the graph has no io.audio_out (channel 0 is the voice output)', { result });
  const fc = hxpFileCheck(graph, opt);
  if (fc.error) return fail(fc.error, { result });
  const file = fc.file;
  let g;
  try {
    g = glue(graph, info, 'hxp_abi.h');
  } catch (e) {
    return fail(e.message, { result });
  }
  fs.writeFileSync(path.join(outDir, 'hxp_glue.h'), g.text);
  const main = writeMain(outDir, result.name, 'targets/hermod/hxp_shell.cpp', { glue: ['hxp_glue.h'] });
  const compiled = path.join(outDir, `${file}.compiled.o`);
  const linked = path.join(outDir, `${file}.linked.o`);
  const hxp = path.join(outDir, `${file}.HXP`);
  const extraSrc = ((info.targetSources && info.targetSources.hermod) || []).filter((f) => /\.(cc|cpp)$/.test(f));
  const extraObj = extraSrc.map((f) => path.join(outDir, `${file}.${path.basename(f, path.extname(f))}.o`));
  for (const f of [compiled, linked, hxp, ...extraObj]) if (fs.existsSync(f)) fs.rmSync(f);
  const cpu = ['-mcpu=cortex-m7', '-mthumb', '-mfpu=fpv5-sp-d16', '-mfloat-abi=hard'];
  // newlib's limits.h hides LLONG_MAX from C++; Lua's luaconf.h needs it to pick 64-bit integers like the firmware's
  // C build of Lua (-DLUA_32BITS=0). Only the per-target sources include Lua.
  const llong = ['-DLLONG_MAX=0x7fffffffffffffffLL', '-DLLONG_MIN=(-0x7fffffffffffffffLL-1)', '-DULLONG_MAX=0xffffffffffffffffULL', '-DLUA_32BITS=0'];
  const compile = (src, obj, more = []) => run(cfg.armCxx, [
    '-std=gnu++17', ...cpu, '-O2', '-fno-pic', '-fno-rtti', '-fno-exceptions', '-fno-threadsafe-statics',
    '-fno-unwind-tables', '-fno-asynchronous-unwind-tables', '-fno-math-errno', '-ffunction-sections', '-fdata-sections',
    '-fsingle-precision-constant', '-nostdlib', '-Wall', '-Wno-unused-variable', '-Wno-unused-but-set-variable',
    '-Wno-missing-field-initializers', ...more, `-I${abiDir}`, ...includeFlags([outDir], result.info.includeDirs), '-c', src, '-o', obj,
  ], { env });
  const r = compile(main, compiled);
  if (!r.ok) return { ...r, result };
  let log = r.log;
  // The per-target sources of the nodes used (script runtime, sample library) are separate objects, so each
  // is audited under its own policy: doubles may only enter through the script runtime.
  for (let k = 0; k < extraSrc.length; ++k) {
    const x = compile(path.join(ROOT, extraSrc[k]), extraObj[k], llong);
    log += x.log;
    if (!x.ok) return { ...x, log, result };
  }
  const objects = [compiled, ...extraObj];

  // Audit 1, before libgcc hides soft-double helpers: what each compiled object needs. Symbols that another
  // object of the plugin defines are internal.
  const defined = new Set();
  for (const o of objects) for (const sym of definedSymbols(cfg, o, env)) defined.add(sym);
  const pols = [POLICY.audio(), ...extraSrc.map((f) => (POLICY[SOURCE_POLICY[f]] || POLICY.audio)())];
  const bad1 = [];
  objects.forEach((o, k) => {
    for (const p of auditObject(cfg, o, env, pols[k], defined)) bad1.push(`${path.basename(o)}: ${p}`);
  });
  if (bad1.length) {
    return fail(log + '\nERROR: the plugin cannot be loaded by the Hermod:\n' + bad1.map((p) => `  ${p}`).join('\n') + '\n', { result });
  }
  const allowed = { ok: new Set(pols.flatMap((p) => [...p.ok])), softDouble: false, what: 'this plugin' };

  // static constructors in the compiled objects (ld -r --gc-sections might drop them silently)
  for (const o of objects) {
    const ctors0 = sections(cfg, o, env).filter((s) => /^\.(init_array|ctors|preinit_array|fini_array|dtors)/.test(s.name) && s.size > 0);
    if (ctors0.length) {
      return fail(log + `\nERROR: static constructors/destructors (${ctors0.map((s) => s.name).join(', ')}) in ${path.basename(o)}: the loader rejects .init_array. ` +
        'Make the offending global/static object constant-initialised (constexpr, plain data), or move it into the Patch state.\n', { result });
    }
  }

  // Partial link: libgcc helpers in, unused sections out (rooted at hxp_plugin).
  const l = run(cfg.armCxx, [...cpu, '-r', '-nostdlib', '-Wl,--gc-sections', '-Wl,-u,hxp_plugin', '-o', linked, ...objects, '-lgcc'], { env });
  log += l.log;
  if (!l.ok) return fail(log, { result });
  const oc = run(tool(cfg, 'objcopy'), ['--wildcard', '-R', '.ARM.exidx*', '-R', '.ARM.extab*', '-R', '.rel.ARM.exidx*',
    '-R', '.comment', '-R', '.note*', '--strip-debug', linked, hxp], { env });
  log += oc.log;
  if (!oc.ok) return fail(log, { result });

  // Audit 2: the final object (the soft-double helpers are inside now, whatever is still undefined must be an export).
  const secs = sections(cfg, hxp, env);
  const ctors = secs.filter((s) => /^\.(init_array|ctors|preinit_array|fini_array|dtors)/.test(s.name) && s.size > 0);
  if (ctors.length) {
    return fail(log + `\nERROR: static constructors/destructors (${ctors.map((s) => s.name).join(', ')}): the loader rejects .init_array. ` +
      'Make the offending global/static object constant-initialised (constexpr, plain data), or move it into the Patch state.\n', { result });
  }
  const undef = undefinedSymbols(cfg, hxp, env);
  const bad = undef.map((s) => [s, symbolProblem(s, allowed)]).filter(([, p]) => p);
  if (bad.length) return fail(log + '\nERROR:\n' + bad.map(([, p]) => `  ${p}`).join('\n') + '\n', { result, undef });
  const relocs = relocTypes(cfg, hxp, env);
  const badRel = [...relocs.keys()].filter((k) => !RELOC_OK.has(k));
  const sz = sizeSummary(secs);
  const bytes = fs.statSync(hxp).size;
  log += `\nundefined symbols (resolved by the Hermod): ${undef.join(' ') || '(none)'}\n`;
  log += `relocations: ${[...relocs].map(([k, v]) => `${k} x${v}`).join(', ') || '(none)'}\n`;
  if (relocs.has('R_ARM_PREL31')) log += 'WARNING: R_ARM_PREL31 present (unwind tables?), the loader rejects it\n';
  if (badRel.length) log += `WARNING: relocation types the loader does not implement: ${badRel.join(' ')}\n`;
  for (const w of [...fc.warn, ...g.warn]) log += `WARNING: ${w}\n`;
  log += `sections: ${secs.filter((s) => s.flags.includes('A')).map((s) => `${s.name}(${s.size})`).join(' ')}\n`;
  log += `largest section alignment: ${Math.max(1, ...secs.filter((s) => s.flags.includes('A')).map((s) => s.align))} bytes\n`;
  log += `flash (text ${sz.text} + rodata ${sz.rodata}) = ${sz.text + sz.rodata} bytes\n`;
  log += `RAM shared by all voices (.data ${sz.data} + .bss ${sz.bss}) = ${sz.data + sz.bss} bytes; per voice: state_bytes = sizeof(State) (the Patch${app ? ' + the app shell\'s key / LED buffers' : ''})\n`;
  log += `params (${info.params.length}), groups: ${g.groupNames.join(' ')}\n`;
  info.params.forEach((p, i) => {
    log += `  [${i}] P${g.groups[i] + 1} ${String(p.name).padEnd(10)} ${p.min}..${p.max} def ${p.default} ${p.unit || ''}\n`;
  });
  log += `flags: ${g.flags & 1 ? 'NEEDS_GATE ' : ''}${g.flags & 2 ? 'MONO ' : ''}${g.flags ? '' : '(none) '}| io.note: ${info.note ? 'yes' : 'no (note_on fires trigger 0)'}\n`;
  if (app) log += `app plugin: ${info.audioOut} outputs (${g.outs.join(' ')}), grid ${info.grid ? 'yes' : 'no'}, transport ${info.transport ? 'yes' : 'no'}\n`;
  log += `plugin: ${hxp} (${bytes} bytes, model "${g.name}")\n`;
  return { ok: !relocs.has('R_ARM_PREL31') && !badRel.length, log, result, obj: hxp, hxp, undef, relocs, sizes: sz, sections: secs, app, outs: g.outs,
    objects, params: info.params.map((p, i) => ({ ...p, group: g.groups[i] })) };
}
