// hermod target: build the example voices to .HXP, run them under Unicorn (tools/hermod_plugtest.py) and compare the
// render with the host build of the same graph. Also unit tests of the symbol audit, file names and param groups.
//
//   node test/hermod_target.mjs
//
// Needs the arm-none-eabi toolchain, the Hermod firmware tree (hxp_abi.h) and `py -3` with unicorn + numpy.
// Prints "skip" and exits 0 when the toolchain or the firmware tree is missing.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, readGraph, loadConfig } from '../tools/fdc/project.mjs';
import { loadLibrary } from '../tools/fdc/library.mjs';
import * as hermod from '../tools/fdc/targets/hermod.mjs';
import * as host from '../tools/fdc/targets/host.mjs';
import { requireNoNote } from '../tools/fdc/targets/common.mjs';
import { compile } from '../tools/fdc/compiler.mjs';
import { writeMain } from '../tools/fdc/project.mjs';
import { daisyToolEnv } from '../tools/fdc/targets/common.mjs';
import { buildHost, renderWav } from './harness.mjs';

let fails = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  ${detail}`}`);
  if (!ok) ++fails;
};

// ---- pure functions

check('exported libm functions pass the audit', ['sinf', 'powf', 'memset', 'lrintf', 'truncf'].every((s) => hermod.symbolProblem(s) === null));
const dbl = hermod.symbolProblem('sin');
check('double libm is an error with the float hint', dbl && /double-precision "sin"/.test(dbl) && /sinf/.test(dbl), dbl);
check('soft-double helpers are errors', ['__aeabi_dmul', '__aeabi_f2d', '__adddf3'].every((s) => /double-precision/.test(hermod.symbolProblem(s) || '')));
check('C++ runtime is an error', /C\+\+ runtime/.test(hermod.symbolProblem('__cxa_guard_acquire') || '') && /C\+\+ runtime/.test(hermod.symbolProblem('_Znwj') || ''));
check('other libm is reported as not exported', /not in the Hermod export list/.test(hermod.symbolProblem('fmaxf') || ''));
// Audit policies: services and the Lua API only for the objects that may use them, doubles only in the script runtime.
{
  const lua = hermod.POLICY.script(), audio = hermod.POLICY.audio(), shim = hermod.POLICY.luaShim(), smp = hermod.POLICY.samples();
  check('plain voices reject the Lua API, hx_* and C library calls', ['lua_pcallk', 'luaL_error', 'hx_log', 'hx_smp_view', 'snprintf', 'setjmp'].every((x) => /firmware service/.test(hermod.symbolProblem(x) || '')));
  check('the script runtime may use the Lua API, setjmp and snprintf', ['lua_pcallk', 'luaL_loadbufferx', 'luaopen_base', 'setjmp', 'longjmp', 'snprintf', 'strcspn', 'memchr'].every((x) => hermod.symbolProblem(x, lua) === null));
  check('the script runtime may use the soft-double and 64-bit libgcc helpers, nothing else may', ['__aeabi_dmul', '__aeabi_f2d', '__aeabi_f2lz'].every((x) => hermod.symbolProblem(x, lua) === null) &&
    ['__aeabi_dmul', '__aeabi_f2d'].every((x) => /double-precision/.test(hermod.symbolProblem(x, audio) || '') && /double-precision/.test(hermod.symbolProblem(x, shim) || '') && /double-precision/.test(hermod.symbolProblem(x, smp) || '')));
  check('the script runtime still has no double libm', /double-precision "sin"/.test(hermod.symbolProblem('sin', lua) || '') && /double-precision "pow"/.test(hermod.symbolProblem('pow', lua) || ''));
  check('the samples shim may use hx_smp_*, the Lua shim hx_lua_alloc / hx_log', hermod.symbolProblem('hx_smp_seek', smp) === null && hermod.symbolProblem('hx_lua_alloc', shim) === null &&
    hermod.symbolProblem('hx_log', shim) === null && /firmware service/.test(hermod.symbolProblem('hx_lua_alloc', smp) || ''));
  const c = hermod.hermodExportContract();
  check('the export contract lists the whole public Lua API (Lua 5.4.7) and the services', c.lua.length >= 150 && c.lua.includes('lua_newstate') && c.lua.includes('luaL_openlibs') &&
    c.services.length === 12 && c.clib.includes('snprintf'), c.lua.length);
  check('app decision: grid or several named outputs', hermod.isApp({ nodes: {} }, { grid: true }) && !hermod.isApp({ nodes: {} }, {}) &&
    hermod.isApp({ nodes: { a: { type: 'io.audio_out', props: { name: 'MIX' } }, b: { type: 'io.audio_out', props: { channel: 1, name: 'T1' } } } }) &&
    !hermod.isApp({ nodes: { a: { type: 'io.audio_out' }, b: { type: 'io.audio_out', props: { channel: 1 } } } }) &&
    !hermod.isApp({ nodes: {}, targets: { hermod: { app: false } } }, { grid: true }) && hermod.isApp({ nodes: {}, targets: { hermod: { app: true } } }));
}
check('file names are 8.3 safe', hermod.hxpFileName({ name: 'my_voice-long.name' }) === 'MY_VOICE' && hermod.hxpFileName({ name: 'a' }, { file: 'x.y.hxp' }) === 'XY' &&
  hermod.hxpFileName({ name: '--' }) === 'VOICE');

// file names: derived names must be 8.3 clean (error) or are cut with a warning; an explicit file is cleaned with a warning
{
  const fc = (name, file) => hermod.hxpFileCheck({ name, targets: file ? { hermod: { file } } : undefined });
  check('derived file name with FatFs-illegal characters is an error naming the fix', /"my-voice\.x"/.test(fc('my-voice.x').error || '') && /targets/.test(fc('my-voice.x').error || ''), fc('my-voice.x').error);
  const long = fc('long_graph_name');
  check('a long derived name is cut with a warning', !long.error && long.file === 'LONG_GRA' && long.warn.length === 1 && /set targets\.hermod\.file/.test(long.warn[0]), JSON.stringify(long));
  check('a short clean derived name has no warning', !fc('drum').error && fc('drum').warn.length === 0 && fc('drum').file === 'DRUM');
  check('an explicit file is never an error, a dirty one warns', !fc('a-b', 'x.y').error && fc('a-b', 'x.y').warn.length === 1 && fc('a-b', 'SIMPLEV').warn.length === 0 && fc('a-b', 'TOOLONGNAME').warn.length === 1);
}
// param ranges
{
  const t = (p) => { try { hermod.checkParamRanges([{ name: 'x', min: 0, max: 1, default: 0, ...p }]); } catch (e) { return e.message; } return ''; };
  check('param min >= max is an error', /min \(1\) must be less than max \(1\)/.test(t({ min: 1, max: 1 })) && /must be less/.test(t({ min: 2, max: 1 })));
  check('non-finite param numbers are errors', /min is not a finite number/.test(t({ min: NaN })) && /max is not a finite/.test(t({ max: Infinity })) && /default is not a finite/.test(t({ default: undefined })));
  check('a good param and an enum param pass', t({}) === '' && t({ enums: ['a', 'b'], min: 0, max: 0 }) === '' && /no entries/.test(t({ enums: [] })));
}

const P = (n) => Array.from({ length: n }, (_, i) => ({ name: `p${i}` }));
check('params fill groups of 4 in order', JSON.stringify(hermod.paramGroups(P(6))) === '[0,0,0,0,1,1]');
check('explicit groups first, the rest fills free slots', JSON.stringify(hermod.paramGroups(P(5), { groups: [['p4'], ['p0', 'p1']] })) === '[1,1,0,0,0]' ||
  JSON.stringify(hermod.paramGroups(P(5), { groups: [['p4'], ['p0', 'p1']] })) === '[1,1,0,0,0]');
check('groups as a map', JSON.stringify(hermod.paramGroups(P(3), { groups: { p2: 7 } })) === '[0,0,7]');
const tooMany = (() => { try { hermod.paramGroups(P(33)); } catch (e) { return e.message; } return ''; })();
check('more than 32 params is an error', /33 params/.test(tooMany), tooMany);
const unknown = (() => { try { hermod.paramGroups(P(2), { groups: [['nope']] }); } catch (e) { return e.message; } return ''; })();
check('an unknown param in groups is an error naming it', /unknown param "nope"/.test(unknown), unknown);
const five = (() => { try { hermod.paramGroups(P(5), { groups: [['p0', 'p1', 'p2', 'p3', 'p4']] }); } catch (e) { return e.message; } return ''; })();
check('more than 4 params in a group is an error', /group P1 has 5/.test(five), five);

const lib = loadLibrary(ROOT);
const exampleFile = path.join(ROOT, 'graphs', 'examples', 'hermod_simple_voice.fdg.json');
const example = readGraph(exampleFile);
{
  const r = compile(example, lib, {});
  const g = hermod.glue(example, r.info, 'hxp_abi.h');
  check('glue: groups, names and flags from the graph', JSON.stringify(g.groups) === '[0,0,1,1]' && g.groupNames[0] === 'FILT' && g.groupNames[2] === 'P3' &&
    g.name === 'Simple Voice' && g.flags === 0, JSON.stringify(g));
  check('glue: hxp_param_t table', /\{ "Cutoff", 100\.0f, 8000\.0f, 1800\.0f, HXP_UNIT_HZ, 0, 0, 0, 0 \}/.test(g.text) &&
    /\{ "Decay", 0\.05f, 3\.0f, 0\.5f, HXP_UNIT_SEC, 2, 1, 0, 0 \}/.test(g.text), g.text);
  const gated = JSON.parse(JSON.stringify(example));
  gated.edges.push(['note.gate', 'vca.level']);   // only the edge list matters here
  check('glue: NEEDS_GATE when io.note gate is wired', hermod.glue(gated, { ...r.info, note: { ...r.info.note, gateWired: true } }, 'hxp_abi.h').flags === 1);
}
{
  let msg = '';
  try { requireNoNote({ info: { note: { id: 'n', name: 'N' } } }, 'distingnt'); } catch (e) { msg = e.message; }
  check('other targets reject io.note clearly', /io\.note \(n\) is not supported on distingnt/.test(msg), msg);
}

// ---- builds + Unicorn

const cfg = loadConfig();
const toolchain = spawnSync(cfg.armCxx, ['--version'], { encoding: 'utf8', env: { ...process.env, PATH: `${process.env.LOCALAPPDATA}\\Programs\\gcc-arm-none-eabi\\gcc-arm-none-eabi-10.3-2021.10\\bin;${process.env.PATH}` } });
if (toolchain.status !== 0 || !fs.existsSync(path.join(cfg.hermodDir, 'src', 'plugin', 'hxp_abi.h'))) {
  console.log('skip hermod builds: arm toolchain or the Hermod firmware tree (hermodDir) not found');
  process.exit(fails ? 1 : 0);
}
const OUT = path.join(ROOT, 'build', 'test', 'hermod');
fs.mkdirSync(OUT, { recursive: true });

function plugtest(hxp, args, tag = '') {
  const wav = path.join(OUT, `${path.basename(hxp, '.HXP')}${tag}.plug.wav`);
  const r = spawnSync('py', ['-3', path.join(ROOT, 'tools', 'hermod_plugtest.py'), hxp, '--wav', wav, '--json', ...args], { encoding: 'utf8' });
  if (r.status !== 0) return { ok: false, log: (r.stdout || '') + (r.stderr || '') };
  const info = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
  return { ok: true, info, wav: fs.existsSync(wav) ? host.readWav(wav).data : null, log: r.stdout };   // an app plugin is not rendered
}

// max |a - b| / peak(a)
function relDiff(a, b) {
  if (a.length !== b.length) return Infinity;
  let m = 0, pk = 1e-9;
  for (let i = 0; i < a.length; ++i) {
    m = Math.max(m, Math.abs(a[i] - b[i]));
    pk = Math.max(pk, Math.abs(a[i]));
  }
  return m / pk;
}

// Example voice: note 48 for 0.4 s, 48 kHz, blocks of 48, with the default and with changed params.
{
  const b = hermod.build(JSON.parse(JSON.stringify(example)), path.join(OUT, 'example'), { lib, source: 'test/hermod_target.mjs' });
  check('example builds to an HXP', b.ok && fs.existsSync(path.join(OUT, 'example', 'SIMPLEV.HXP')), b.log);
  if (b.ok) {
    const bad = [...b.relocs.keys()].filter((k) => !hermod.RELOC_OK.has(k));
    check('only relocation types the loader implements', bad.length === 0, bad.join());
    check('no unresolved symbols beyond the exports', b.undef.every((s) => hermod.HERMOD_EXPORTS.has(s)), b.undef.join());
    check('no .init_array / unwind tables', !b.sections.some((s) => /init_array|ARM\.ex/.test(s.name)));
    check('flash footprint is small', b.sizes.text + b.sizes.rodata < 8192, JSON.stringify(b.sizes));
    const hostExe = buildHost({ ...JSON.parse(JSON.stringify(example)), name: 'hermod_ref' }, path.join(OUT, 'host'), lib, 'test/hermod_target.mjs').exe;
    const cases = [
      { name: 'defaults', args: ['--note', '48', '--velocity', '1', '--hold', '0.4'], score: [] },
      { name: 'params + other note', args: ['--note', '60.5', '--velocity', '0.5', '--hold', '0.2', '--param', '0=400', '--param', '2=0.12'],
        score: ['0 param 0 400', '0 param 2 0.12'] },
    ];
    const extra = [
      { name: 'legato note_on mid-note', args: ['--note', '48', '--velocity', '1', '--hold', '0.6', '--legato-at', '0.2', '--legato-note', '55'],
        score: ['0.2 noteon 55 1 1'] },
      { name: 'set_pitch mid-note', args: ['--note', '48', '--velocity', '1', '--hold', '0.6', '--pitch-at', '0.2', '--pitch', '53.5'],
        score: ['0.2 pitch 53.5'] },
    ];
    for (const c of [...cases, ...extra]) {
      const note = c.args[c.args.indexOf('--note') + 1], vel = c.args[c.args.indexOf('--velocity') + 1], hold = c.args[c.args.indexOf('--hold') + 1];
      const sc = ['sr 48000', 'block 48', 'length 1.0', ...c.score.filter((l) => /param/.test(l)), `0 noteon ${note} ${vel}`, ...c.score.filter((l) => !/param/.test(l)), `${hold} noteoff`].join('\n') + '\n';
      const ref = renderWav(hostExe, sc, path.join(OUT, 'ref.wav'));
      const p = plugtest(path.join(OUT, 'example', 'SIMPLEV.HXP'), c.args);
      if (!p.ok) { check(`unicorn run (${c.name})`, false, p.log); continue; }
      const scaled = Float32Array.from(ref.data, (x) => x * 0.2);
      const d = relDiff(scaled, p.wav);
      let pk = 0;
      for (const x of p.wav) pk = Math.max(pk, Math.abs(x));
      check(`unicorn render matches the host render, ${c.name} (rel. diff ${d.toExponential(2)}, peak ${pk.toFixed(3)})`, d < 1e-3 && pk > 0.05, '');
      console.log(`     ${p.info.instr_per_sample.toFixed(1)} instructions/sample, state ${p.info.state_bytes} bytes, flash ${p.info.flash_bytes}, RAM ${p.info.ram_bytes}`);
      if (extra.includes(c)) {
        const plain = plugtest(path.join(OUT, 'example', 'SIMPLEV.HXP'), ['--note', '48', '--velocity', '1', '--hold', '0.6'], '.plain');
        check(`${c.name}: the event changes the sound (not a no-op; the host render, which does not retrigger, matches)`, plain.ok && relDiff(plain.wav, p.wav) > 0.01, plain.ok ? relDiff(plain.wav, p.wav) : plain.log);
      }
      if (c === cases[0]) {
        check('state block was 8-byte aligned and zero before init, render stays inside n', p.info.state_aligned === true && p.info.state_zero_before_init === true && p.info.overruns === 0, JSON.stringify(p.info));
        check('descriptor: name, groups and params as built', p.info.name === 'Simple Voice' && p.info.group_names[0] === 'FILT' &&
          p.info.params.map((q) => q.group).join() === '0,0,1,1' && p.info.params[0].name === 'Cutoff', JSON.stringify(p.info));
      }
    }
  }
}

// Block sizes other than 32: the render must stay finite, inside n, and sound like the 32-block render.
{
  const hxp = path.join(OUT, 'example', 'SIMPLEV.HXP');
  if (fs.existsSync(hxp)) {
    const base = plugtest(hxp, ['--note', '48', '--hold', '0.4'], '.b32');
    for (const [name, blk, seed] of [['random 1..32 (seed 1)', 'random', 1], ['random 1..32 (seed 7)', 'random', 7], ['block 1', '1', 1], ['block 13', '13', 1], ['block 31', '31', 1]]) {
      const p = plugtest(hxp, ['--note', '48', '--hold', '0.4', '--block', blk, '--seed', String(seed), '--samples', blk === '1' ? '4000' : '32000'], `.${blk}${seed}`);
      if (!p.ok) { check(`unicorn run, ${name}`, false, p.log); continue; }
      const n = Math.min(p.wav.length, base.wav.length);
      let pk = 0, bpk = 0;
      for (let i = 0; i < n; ++i) { pk = Math.max(pk, Math.abs(p.wav[i])); bpk = Math.max(bpk, Math.abs(base.wav[i])); }
      check(`${name}: finite, no write past n, peak like the 32-sample render (${pk.toFixed(3)} vs ${bpk.toFixed(3)})`,
        p.info.nonfinite === 0 && p.info.overruns === 0 && pk > 0.05 && Math.abs(pk - bpk) < 0.25 * bpk, JSON.stringify(p.info));
    }
  }
}

// Same-block note-off then note-on: trig fires again (trig-driven envelopes retrigger) and the gate stays high
// (there is no audio between the two events, so the gate has no edge to show).
{
  const g = { format: 'fd-graph/1', name: 'hermod_gatecheck',
    nodes: { n: { type: 'io.note', props: { name: 'Note' } }, o: { type: 'io.audio_out', props: { channel: 0 } } }, edges: [['n.gate', 'o.in']] };
  const hostExe = buildHost(g, path.join(OUT, 'host_gate'), lib, 'test/hermod_target.mjs').exe;
  const render = (lines) => renderWav(hostExe, ['sr 32000', 'block 32', 'length 0.3', ...lines].join('\n') + '\n', path.join(OUT, 'gate.wav')).data;
  const sep = render(['0 noteon 60 1', '0.1 noteoff', '0.2 noteon 62 1']);
  const same = render(['0 noteon 60 1', '0.1 noteoff', '0.1 noteon 62 1']);
  const at = (d, t) => d[Math.floor(t * 32000)];
  check('gate drops after a lone note-off', at(sep, 0.05) === 1 && at(sep, 0.15) === 0 && at(sep, 0.25) === 1);
  check('note-off + note-on in one block: gate stays high', at(same, 0.05) === 1 && at(same, 0.1005) === 1 && at(same, 0.15) === 1 && at(same, 0.25) === 1);
  const ref = buildHost({ ...JSON.parse(JSON.stringify(example)), name: 'hermod_ref2' }, path.join(OUT, 'host_ref2'), lib, 'test/hermod_target.mjs').exe;
  const r2 = (lines) => renderWav(ref, ['sr 32000', 'block 32', 'length 0.5', ...lines].join('\n') + '\n', path.join(OUT, 'retrig.wav')).data;
  const a = r2(['0 noteon 60 1', '0.1 noteoff', '0.1 noteon 62 1', '0.4 noteoff']);
  const b = r2(['0 noteon 60 1', '0.1 noteon 62 1', '0.4 noteoff']);
  check('note-off + note-on in one block retriggers the trig-driven envelope like a plain re-trigger', relDiff(a, b) < 1e-6 && Math.abs(at(a, 0.1005)) > 0.01, relDiff(a, b));
}

// A graph without io.note: note_on fires trigger 0 (velocity), so drum-like graphs still play.
{
  const g = {
    format: 'fd-graph/1', name: 'hermod_drum',
    nodes: {
      t: { type: 'io.trigger', props: { name: 'Hit' } },
      d: { type: 'io.param', props: { name: 'Decay', min: 0.05, max: 1, default: 0.2, unit: 'seconds' } },
      dt: { type: 'env.decay_time' }, env: { type: 'env.exp_decay' }, ph: { type: 'osc.phasor', values: { f: 0.01 } },
      vca: { type: 'math.mul' }, o: { type: 'io.audio_out', props: { channel: 0 } },
    },
    edges: [['d.value', 'dt.seconds'], ['dt.coef', 'env.coef'], ['t.trig', 'env.trig'], ['t.velocity', 'env.start'],
      ['ph.phase', 'vca.a'], ['env.out', 'vca.b'], ['vca.out', 'o.in']],
  };
  const b = hermod.build(g, path.join(OUT, 'drum'), { lib, source: 'test/hermod_target.mjs' });
  check('a graph without io.note builds', b.ok && fs.existsSync(path.join(OUT, 'drum', 'HERMOD_D.HXP')), b.log);
  if (b.ok) {
    const hostExe = buildHost({ ...g, name: 'hermod_drum_ref' }, path.join(OUT, 'host'), lib, 'test/hermod_target.mjs').exe;
    const ref = renderWav(hostExe, 'sr 48000\nblock 48\nlength 1.0\n0 trig 0 0.75\n', path.join(OUT, 'ref2.wav'));
    const p = plugtest(path.join(OUT, 'drum', 'HERMOD_D.HXP'), ['--note', '60', '--velocity', '0.75']);
    check('note_on fires trigger 0 with the velocity', p.ok && relDiff(Float32Array.from(ref.data, (x) => x * 0.2), p.wav) < 1e-3, p.log);
  }
}

// ---- the MLR app plugin: ABI 2 descriptor + app table, loader-relevant facts, then the whole shell run natively
// and compared with the host preview.
{
  const mlr = readGraph(path.join(ROOT, 'graphs', 'examples', 'mlr.fdg.json'));
  const dir = path.join(OUT, 'mlr');
  const b = hermod.build(JSON.parse(JSON.stringify(mlr)), dir, { lib, source: 'graphs/examples/mlr.fdg.json' });
  check('MLR builds to MLR.HXP as an app plugin', b.ok && b.app && fs.existsSync(path.join(dir, 'MLR.HXP')), b.log);
  if (b.ok) {
    const bad = [...b.relocs.keys()].filter((k) => !hermod.RELOC_OK.has(k));
    check('MLR: only relocation types the loader implements', bad.length === 0 && b.relocs.size > 0, [...b.relocs.keys()].join());
    // every undefined symbol must be in the contract the firmware implements (docs/TARGETS.md)
    const c = hermod.hermodExportContract();
    const contract = new Set([...c.libm, ...c.services, ...c.clib, ...c.lua]);
    const notIn = b.undef.filter((x) => !contract.has(x));
    check('MLR: every undefined symbol is in the firmware export contract', notIn.length === 0, notIn.join());
    const noService = b.undef.filter((x) => !/^(hx_|lua|setjmp|longjmp|memcpy|memset|memmove|str|snprintf)/.test(x));
    check('MLR: it needs services only (no libm, no doubles outside the script runtime)', noService.length === 0, noService.join());
    check('MLR: the audio object (patch + shell, player, mixer) uses only the float libm: no doubles, Lua or hx_ symbols', (() => {
      const env = daisyToolEnv();
      const defined = new Set(b.objects.flatMap((o) => [...hermod.definedSymbols(cfg, o, env)]));
      return hermod.undefinedSymbols(cfg, b.objects[0], env).filter((x) => !defined.has(x)).every((x) => hermod.symbolProblem(x) === null);
    })());
    console.log(`     MLR.HXP: flash ${b.sizes.text + b.sizes.rodata} (text ${b.sizes.text} + rodata ${b.sizes.rodata}), shared RAM ${b.sizes.data + b.sizes.bss}`);
    console.log(`     undefined: ${b.undef.join(' ')}`);
    const p = plugtest(path.join(dir, 'MLR.HXP'), []);
    check('MLR: Unicorn loader relocates it, descriptor is ABI 2 with the app table (5 outputs MIX T1..T4, HXP_APP_GRID, MONO, 1 voice)',
      p.ok && p.info.app && p.info.app.num_outs === 5 && p.info.app.out_names.join() === 'MIX,T1,T2,T3,T4' && p.info.app.flags === 1 && p.info.app.in_flash &&
      (p.info.flags & 2) === 2 && p.info.max_voices === 1 && p.info.name === 'MLR' && p.info.params.length === 0, p.ok ? JSON.stringify(p.info) : p.log);
    if (p.ok) console.log(`     MLR state_bytes ${p.info.state_bytes}`);

    // ---- native run of the shell (hxp_app_t) vs the host preview
    const SR = 48000, LEN = 2 * SR;
    const lib1 = path.join(OUT, 'mlr_lib');
    fs.mkdirSync(path.join(lib1, 'a'), { recursive: true });
    {
      const w = Buffer.alloc(44 + LEN * 2);
      w.write('RIFF', 0); w.writeUInt32LE(36 + LEN * 2, 4); w.write('WAVE', 8); w.write('fmt ', 12); w.writeUInt32LE(16, 16);
      w.writeUInt16LE(1, 20); w.writeUInt16LE(1, 22); w.writeUInt32LE(SR, 24); w.writeUInt32LE(SR * 2, 28); w.writeUInt16LE(2, 32); w.writeUInt16LE(16, 34);
      w.write('data', 36); w.writeUInt32LE(LEN * 2, 40);
      for (let i = 0; i < LEN; ++i) w.writeInt16LE(Math.round((-0.9 + 1.8 * i / LEN) * 32767), 44 + 2 * i);
      fs.writeFileSync(path.join(lib1, 'a', 'ramp.wav'), w);
    }
    const hostB = host.build(JSON.parse(JSON.stringify(mlr)), path.join(OUT, 'mlr_host'), { lib, source: 'graphs/examples/mlr.fdg.json' });
    check('MLR host build for the comparison', hostB.ok, hostB.log);
    const objs = fs.readdirSync(path.join(ROOT, 'build', '_objcache')).filter((f) => /^lua_all-.*\.o$/.test(f)).map((f) => path.join(ROOT, 'build', '_objcache', f))
      .sort((a1, b1) => fs.statSync(b1).mtimeMs - fs.statSync(a1).mtimeMs);
    if (hostB.ok && objs.length) {
      const mainCpp = writeMain(dir, b.result.name, 'test/hxp_app_main.cpp', { glue: ['hxp_glue.h'], file: path.join(dir, 'drv_main.cpp') });
      const exe = path.join(dir, process.platform === 'win32' ? 'drv.exe' : 'drv');
      const inc = (d1) => `-I${path.join(ROOT, d1)}`;
      const cc = spawnSync(cfg.hostCxx, ['-std=gnu++17', '-O2', '-ffp-contract=off', '-w', `-I${path.join(cfg.hermodDir, 'src', 'plugin')}`, inc('third_party/lua'), inc('runtime/include'), inc('nodes'),
        `-I${dir}`, mainCpp, path.join(ROOT, 'runtime/src/lua_node.cc'), path.join(ROOT, 'runtime/src/host/lua_shim.cc'), path.join(ROOT, 'runtime/src/host/samples.cc'), objs[0], '-o', exe], { encoding: 'utf8' });
      check('the app shell compiles natively for the driver', cc.status === 0, cc.stderr);
      if (cc.status === 0) {
        const press = (t, x, y, hold = 0.02) => [`${t} grid ${x} ${y} 1`, `${(t + hold).toFixed(4)} grid ${x} ${y} 0`];
        const score = [`samples ${lib1.split(path.sep).join('/')}`, 'length 3', 'block 16', 'fps 1000',
          ...press(0.51, 8, 1), '1.01 grid 4 1 1', '1.02 grid 7 1 1', '1.05 grid 7 1 0', '1.06 grid 4 1 0', ...press(2.0, 11, 0), ...press(2.01, 2, 1),
          // a key still down when the app is hidden gets its release from the shell; the host run has no focus line
          // and sees the same press (and, by the shell, a release at 2.45), so it gets that release as a grid line
          '2.4 grid 9 1 1', '2.45 focus 0', '2.5 focus 1'].join('\n') + '\n';
        const scoreFile = path.join(dir, 'drv.score.txt'), wavFile = path.join(dir, 'drv.wav'), ledFile = path.join(dir, 'drv.leds.txt');
        fs.writeFileSync(scoreFile, score);
        const r = spawnSync(exe, [scoreFile, wavFile, ledFile], { encoding: 'utf8' });
        check('the app shell runs MLR natively', r.status === 0, r.stdout + r.stderr);
        if (r.status === 0) {
          const out = r.stdout;
          check('driver: descriptor ABI 2, state, app table (5 outputs, grid flag)', /desc abi=2 .* flags=2 maxv=1 nparams=0 app=1/.test(out) && /app outs=5 flags=1 names=MIX,T1,T2,T3,T4/.test(out), out);
          check('driver: the LED frame is dirty on the first read', /leds first_dirty=1 /.test(out), out);
          const dw = host.readWav(wavFile);
          const hostWavFile = path.join(OUT, 'mlr_host.wav');
          const hostScore = score.split('\n').filter((l) => !/focus/.test(l)).concat(['2.45 grid 9 1 0']).join('\n') + '\n';   // what the shell's release looks like to a host run
          const rr = host.render(hostB.exe, hostScore, hostWavFile);
          check('host preview render of the same score', rr.ok, rr.log);
          const hw = host.readWav(hostWavFile);
          let md = 0, pk = 0, same = dw.data.length === hw.data.length;
          for (let i = 0; same && i < hw.data.length; ++i) { md = Math.max(md, Math.abs(dw.data[i] - 0.2 * hw.data[i])); pk = Math.max(pk, Math.abs(hw.data[i] * 0.2)); }
          check(`app shell output = 0.2 x the host preview, all 5 outputs (max diff ${md.toExponential(2)}, peak ${pk.toFixed(3)})`, same && md < 1e-4 && pk > 0.05, `${dw.data.length} vs ${hw.data.length}`);
          // dirty flag: grid_leds reports only changes
          const leds = fs.readFileSync(ledFile, 'utf8').trim().split('\n\n');
          check('grid_leds: frames are 16 x 16 hex digits, levels 0 / 15 only, and fewer frames than ui calls (dirty flag)', leds.length > 5 && leds.length < 2500 &&
            leds.every((f1) => f1.split('\n').length === 16 && f1.split('\n').every((ln) => /^[0f]{16}$/.test(ln))), leds.length);
        }
      }
    }
  }
}

// An unsupported double in the compiled code is reported with the symbol (checked on the audit, see symbolProblem above);
// the file-level checks (static constructors, relocation types) run in the build itself.

console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
