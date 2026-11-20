// Compiler unit tests: scheduling rules and error messages.
//
//   node test/compiler.mjs

import { ROOT } from '../tools/fdc/project.mjs';
import { loadLibrary } from '../tools/fdc/library.mjs';
import { compile, compileForEditor } from '../tools/fdc/compiler.mjs';
import { codifyNodes, makePortOf } from '../tools/fdc/shared/graph_ops.mjs';
import { parseProgram } from '../tools/fdc/shared/expr_lang.mjs';

const lib = loadLibrary(ROOT);
let fails = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  ${detail}`}`);
  if (!ok) ++fails;
};
const graph = (nodes, edges) => ({ format: 'fd-graph/1', name: 't', nodes, edges });
const tryCompile = (g) => {
  try {
    return { r: compile(g, lib) };
  } catch (e) {
    return { err: e.message };
  }
};
const loopOf = (src) => src.slice(src.indexOf('for (int i = 0; i < n; ++i)'));

// Feedback without a delay is an error naming the loop.
{
  const { err } = tryCompile(graph({
    a: { type: 'math.add' }, b: { type: 'filter.one_pole' }, o: { type: 'io.audio_out' },
  }, [['a.out', 'b.in'], ['b.out', 'a.a'], ['b.out', 'o.in']]));
  check('cycle without delay is rejected', err && /feedback loop/.test(err) && /a, b|b, a/.test(err), err);
}

// The same loop through core.delay1 compiles.
{
  const { r, err } = tryCompile(graph({
    a: { type: 'math.add' }, b: { type: 'filter.one_pole' }, z: { type: 'core.delay1' }, o: { type: 'io.audio_out' },
  }, [['z.out', 'a.a'], ['a.out', 'b.in'], ['b.out', 'z.in'], ['b.out', 'o.in']]));
  check('cycle through z^-1 compiles', r && /n_z\.read\(/.test(r.source) && r.source.indexOf('n_z.read(') < r.source.indexOf('n_z.write('), err);
}

// SVF coefficients: hoisted out of the loop for a knob, per sample for audio-rate f.
{
  const knob = tryCompile(graph({
    p: { type: 'io.param', props: { name: 'F', min: 0, max: 0.4, default: 0.1 } },
    f: { type: 'filter.svf' }, nz: { type: 'noise.white' }, o: { type: 'io.audio_out' },
  }, [['p.value', 'f.f'], ['nz.out', 'f.in'], ['f.lp', 'o.in']])).r;
  check('svf coeffs hoisted for a knob', knob && !/coeffs/.test(loopOf(knob.source)) && /n_f\.coeffs\(v_p_value/.test(knob.source));
  const mod = tryCompile(graph({
    ph: { type: 'osc.phasor' }, f: { type: 'filter.svf' }, nz: { type: 'noise.white' }, o: { type: 'io.audio_out' },
  }, [['ph.phase', 'f.f'], ['nz.out', 'f.in'], ['f.lp', 'o.in']])).r;
  check('svf coeffs per sample when f is audio-rate', mod && /coeffs/.test(loopOf(mod.source)));
  const lit = tryCompile(graph({ f: { type: 'filter.svf' }, nz: { type: 'noise.white' }, o: { type: 'io.audio_out' } },
    [['nz.out', 'f.in'], ['f.lp', 'o.in']])).r;
  check('svf coeffs at init for literals', lit && /void Patch::init[\s\S]*n_f\.coeffs\(0\.01f, 0\.707f\)[\s\S]*void Patch::process/.test(lit.source));
}

// Audio into a block method's scalar input is sampled once per block: a
// value takes the block's last sample, a trigger fires if it fired anywhere.
{
  const { r, err } = tryCompile(graph({
    nz: { type: 'noise.white' }, g: { type: 'cv.gate_to_trig' }, bd: { type: 'plaits.analog_bass_drum_native' },
    o: { type: 'io.audio_out' },
  }, [['nz.out', 'bd.tone'], ['nz.out', 'g.volts'], ['g.trig', 'bd.trig'], ['bd.out', 'o.in']]));
  check('audio into a block input is sampled per block',
    r && /n_bd\.render<0>\(fd::AnyTrue\(b_g_trig, n\), [^,]+, [^,]+, b_nz_out\[n - 1\]/.test(r.source), err || (r && r.source));
}

// Audio into a fixed control-rate method is an error naming both ends.
{
  const lib2 = { ...lib, nodes: new Map(lib.nodes) };
  lib2.nodes.set('test.ctl', { type: 'test.ctl', kind: 'cpp', cpp: 'Ctl', props: {}, origin: 'test',
    inputs: [{ name: 'x', type: 'float', default: 0 }], outputs: [{ name: 'y', type: 'float' }],
    methods: [{ name: 'step', rate: 'control', in: ['x'], out: ['y'] }] });
  let err;
  try {
    compile(graph({ nz: { type: 'noise.white' }, c: { type: 'test.ctl' }, o: { type: 'io.audio_out' } },
      [['nz.out', 'c.x'], ['c.y', 'o.in']]), lib2);
  } catch (e) { err = e.message; }
  check('audio into a control-rate method is rejected', err && /nz\.out is audio-rate/.test(err) && /c\.x/.test(err), err);
}

// One source per input.
{
  const { err } = tryCompile(graph({
    a: { type: 'math.const' }, b: { type: 'math.const' }, o: { type: 'io.audio_out' },
  }, [['a.out', 'o.in'], ['b.out', 'o.in']]));
  check('two connections into one input are rejected', err && /more than one connection/.test(err), err);
}

// Dead code is dropped; params stay in the interface.
{
  const { r } = tryCompile(graph({
    p: { type: 'io.param', props: { name: 'Unused' } }, nz: { type: 'noise.white' }, dead: { type: 'filter.one_pole' },
    o: { type: 'io.audio_out' },
  }, [['nz.out', 'dead.in'], ['p.value', 'o.in']]));
  check('dead nodes are eliminated', r && !/n_dead/.test(r.source) && !/n_nz/.test(r.source) && r.info.params.length === 1);
}

// A block node between two audio regions splits the loop and buffers only what crosses.
{
  const { r } = tryCompile(graph({
    t: { type: 'io.trigger', props: { name: 'T' } }, bd: { type: 'plaits.analog_bass_drum_native' },
    lp: { type: 'filter.one_pole' }, o: { type: 'io.audio_out' },
  }, [['t.trig', 'bd.trig'], ['bd.out', 'lp.in'], ['lp.out', 'o.in']]));
  check('block node output is a buffer read in the loop', r && /b_bd_out\[i\]/.test(r.source) && r.info.stats.sampleLoops === 1);
}

// Unknown node types and ports are reported with the node id.
{
  const { err } = tryCompile(graph({ x: { type: 'nope.nope' } }, []));
  check('unknown node type is reported', err && /unknown node type "nope\.nope" \(node x\)/.test(err), err);
  const e2 = tryCompile(graph({ a: { type: 'math.const' }, o: { type: 'io.audio_out' } }, [['a.bogus', 'o.in']])).err;
  check('unknown port is reported', e2 && /has no output "bogus"/.test(e2), e2);
}

// Codify: two separate maths chains become two distinct Code nodes, and the
// code language reports errors with line numbers.
{
  const portOf = makePortOf((t) => lib.nodes.get(t));
  const g = graph({
    p: { type: 'io.param', props: { name: 'P' } },
    a: { type: 'math.mul', values: { b: 2 } }, b: { type: 'math.add', values: { b: 1 } },
    lp: { type: 'filter.one_pole' },
    c: { type: 'math.sub', values: { a: 1 } }, d: { type: 'math.mul', values: { b: 3 } },
    o: { type: 'io.audio_out' },
  }, [['p.value', 'a.a'], ['a.out', 'b.a'], ['b.out', 'lp.in'], ['lp.out', 'c.b'], ['c.out', 'd.a'], ['d.out', 'o.in']]);
  const r = codifyNodes(g, ['a', 'b', 'lp', 'c', 'd'], { portOf });
  check('codify makes one Code node per cluster, with distinct ids',
    r.created.length === 2 && new Set(r.created).size === 2 && r.skipped.includes('lp'), JSON.stringify(r.created));
  const c = tryCompile(r.graph);
  check('codified graph compiles', !!c.r, c.err);
  check('Code node lines keep their own rate', c.r && /v_code__s_b_result = \(\(v_code__in_p_out \* 2\.0f\) \+ 1\.0f\)/.test(c.r.source.split('for (int i')[0]),
    c.r && c.r.source);
  let err;
  try { parseProgram('x = 1\nout y = x +'); } catch (e) { err = e.message; }
  check('code errors name the line', /^line 2:/.test(err || ''), err);
  try { err = undefined; parseProgram('out y = foo(1)'); } catch (e) { err = e.message; }
  check('unknown functions are reported', /unknown function foo/.test(err || ''), err);
}

// Licences: a GPL-tagged node (as loaded from gpl/) is reported, also when it
// sits inside a subgraph; graphs without one report nothing.
{
  const lib2 = { ...lib, nodes: new Map(lib.nodes) };
  lib2.nodes.set('test.gpl_gain', { ...lib.nodes.get('math.mul'), type: 'test.gpl_gain', license: 'GPL-3.0-only' });
  const sub = graph({ i: { type: 'graph.inlet', props: { name: 'x' } }, g: { type: 'test.gpl_gain' },
    o: { type: 'graph.outlet', props: { name: 'y' } } }, [['i.out', 'g.a'], ['g.out', 'o.value']]);
  lib2.nodes.set('test.wrap', { type: 'test.wrap', kind: 'subgraph', subgraph: 'test', graph: sub,
    inputs: [{ name: 'x', type: 'float' }], outputs: [{ name: 'y', type: 'float' }], props: {}, origin: 'test' });
  const g = graph({ n: { type: 'noise.white' }, w: { type: 'test.wrap' }, o: { type: 'io.audio_out' } },
    [['n.out', 'w.x'], ['w.y', 'o.in']]);
  const lic = compile(g, lib2).info.licenses;
  check('GPL node inside a subgraph is reported', JSON.stringify(lic) === '{"GPL-3.0-only":["test.gpl_gain"]}', JSON.stringify(lic));
  const clean = compile(graph({ n: { type: 'noise.white' }, o: { type: 'io.audio_out' } }, [['n.out', 'o.in']]), lib).info.licenses;
  check('graphs without GPL nodes report no licence', JSON.stringify(clean) === '{}', JSON.stringify(clean));
}

// Public variables: a Receive is wired to its Send at compile time (any
// order, no run-time cost); names are local per subgraph instance unless
// public.
{
  const g = graph({
    r: { type: 'graph.receive', props: { name: 'level' } }, o: { type: 'io.audio_out' },
    p: { type: 'io.param', props: { name: 'Level' } }, s: { type: 'graph.send', props: { name: 'level' } },
  }, [['r.value', 'o.in'], ['p.value', 's.value']]);
  const { r, err } = tryCompile(g);
  check('receive reads its send (defined later)', r && /out\[0\]\[i\] = v_s_out;/.test(r.source) && /v_s_out = v_p_value/.test(r.source), err || (r && r.source));
  check('a receive runs at its send\'s rate', r && r.info.nodeRates.r === 'control', r && JSON.stringify(r.info.nodeRates));
  const e1 = tryCompile(graph({ r: { type: 'graph.receive', props: { name: 'nope' } }, o: { type: 'io.audio_out' } },
    [['r.value', 'o.in']])).err;
  check('receive without a send is reported', e1 && /Receive "nope" \(node r\) has no Send/.test(e1), e1);
  const e2 = tryCompile(graph({ a: { type: 'graph.send', props: { name: 'x' } }, b: { type: 'graph.send', props: { name: 'x' } } }, [])).err;
  check('two sends of one name are reported', e2 && /two Sends named "x"/.test(e2), e2);

  // Two instances of a subgraph with an inner send/receive "v": no clash.
  // A public receive inside reads the top-level send "shared".
  const lib2 = { ...lib, nodes: new Map(lib.nodes) };
  const sub = graph({
    i: { type: 'graph.inlet', props: { name: 'x' } }, s: { type: 'graph.send', props: { name: 'v' } },
    r: { type: 'graph.receive', props: { name: 'v' } }, pub: { type: 'graph.receive', props: { name: 'shared', public: true } },
    m: { type: 'math.mul' }, o: { type: 'graph.outlet', props: { name: 'y' } },
  }, [['i.out', 's.value'], ['r.value', 'm.a'], ['pub.value', 'm.b'], ['m.out', 'o.value']]);
  lib2.nodes.set('test.vsub', { type: 'test.vsub', kind: 'subgraph', subgraph: 'test', graph: sub,
    inputs: [{ name: 'x', type: 'float' }], outputs: [{ name: 'y', type: 'float' }], props: {}, origin: 'test' });
  let src, err3;
  try {
    src = compile(graph({
      n: { type: 'noise.white' }, k: { type: 'io.param', props: { name: 'K' } }, sh: { type: 'graph.send', props: { name: 'shared' } },
      a: { type: 'test.vsub' }, b: { type: 'test.vsub' }, add: { type: 'math.add' }, o: { type: 'io.audio_out' },
    }, [['n.out', 'a.x'], ['k.value', 'b.x'], ['k.value', 'sh.value'], ['a.y', 'add.a'], ['b.y', 'add.b'], ['add.out', 'o.in']]), lib2).source;
  } catch (e) { err3 = e.message; }
  check('subgraph sends are local per instance, public ones global',
    src && /v_a__m_out = \(v_a__s_out \* v_sh_out\)/.test(src) && /v_b__m_out = \(v_b__s_out \* v_sh_out\)/.test(src), err3 || src);
}

// Screen UI: ui-rate logic runs in Patch::ui(); values cross to process()
// through registers (triggers latched), audio is never sampled at frame
// rate; widgets draw on their page.
{
  const g = graph({
    enc: { type: 'ui.encoder', props: { name: 'E' } },
    st: { type: 'ui.state', props: { count: 4 } },
    adj: { type: 'ui.adjust', props: { min: 0, max: 1, default: 0.5, step: 0.1 } },
    pg: { type: 'ui.page', props: { title: 'P' } },
    val: { type: 'ui.value', props: { label: 'V' } },
    sc: { type: 'ui.scope' },
    nz: { type: 'noise.white' }, gain: { type: 'math.mul' }, o: { type: 'io.audio_out' },
  }, [['enc.delta', 'st.delta'], ['st.index', 'pg.index'], ['enc.delta', 'adj.delta'], ['adj.value', 'gain.b'],
    ['nz.out', 'gain.a'], ['gain.out', 'o.in'], ['gain.out', 'sc.in'], ['adj.value', 'val.value']]);
  const { r, err } = tryCompile(g);
  const ui = r && r.source.slice(r.source.indexOf('void Patch::ui('));
  const proc = r && r.source.slice(r.source.indexOf('void Patch::process('), r.source.indexOf('void Patch::ui('));
  check('ui graph compiles', !!r, err);
  check('ui logic runs in ui(), not process()', r && /n_st\.tick\(/.test(ui) && !/n_st\.tick\(/.test(proc) && /n_adj\.tick\(/.test(ui));
  check('a ui value crosses to the audio side through a register', r && /r_adj_value = v_adj_value;/.test(ui) &&
    /const float q_adj_value = r_adj_value;/.test(proc) && /v_gain_out = \(v_nz_out \* q_adj_value\)/.test(proc), proc);
  check('widgets draw inside their page block', r && /if \(pages\[0\] && \(allPages \|\| v_pg_active\)\) \{[\s\S]*n_pg\.frame\(c, "P"\)[\s\S]*n_val\.draw\(c,[\s\S]*n_sc\.draw\(c,/.test(ui), ui);
  check('the scope captures at audio rate', r && /n_sc\.capture\(v_gain_out/.test(proc));
  check('rates on screen: ui for the logic', r && r.info.nodeRates.st === 'ui' && r.info.nodeRates.gain === 'audio', r && JSON.stringify(r.info.nodeRates));
  check('pages and ui inputs are in the interface', r && r.info.pages.length === 1 && r.info.uiInputs[0].name === 'E' &&
    /kNumPages = 1/.test(r.header) && /kNumUiInputs = 1/.test(r.header));
  const e = tryCompile(graph({ a: { type: 'ui.page' }, b: { type: 'ui.page' }, v: { type: 'ui.value' } }, [])).err;
  check('a widget without a page among several is reported', e && /widget v: set its page/.test(e), e);
}

// Editor preview: auditioning a library graph keeps its node ids; probes
// become extra channels after the patch outputs, unknown sources are skipped.
{
  const sub = lib.nodes.get('plaits.hi_hat').graph;
  const r = compileForEditor(sub, lib, { probes: ['metal.out', 'vca.out', 'nope.out'] });
  check('audition keeps node ids (rates per on-screen id)', r.info.audition && r.info.nodeRates.metal === 'audio' && !r.info.nodeRates.fdprobe0,
    JSON.stringify(r.info.nodeRates));
  check('probes map to channels after the outputs', JSON.stringify(r.info.probes) ===
    JSON.stringify([{ source: 'metal.out', channel: 1 }, { source: 'vca.out', channel: 2 }]) && r.info.outChannels === 1,
    JSON.stringify(r.info.probes));
  const w = compile(graph({ k: { type: 'io.knob', props: { name: 'K' } }, t: { type: 'io.toggle', props: { name: 'T' } },
    b: { type: 'io.button', props: { name: 'B' } }, m: { type: 'math.mul' }, o: { type: 'io.audio_out' } },
  [['k.value', 'm.a'], ['t.value', 'm.b'], ['m.out', 'o.in']]), lib).info;
  check('control widgets compile to params / triggers', w.params.map((p) => p.widget).join() === 'knob,toggle' &&
    w.triggers.map((t) => t.widget).join() === 'button', JSON.stringify([w.params, w.triggers]));
}

// io.note: a monophonic note input (pitch / gate / velocity control values, a trig like io.trigger).
{
  const g = graph({ n: { type: 'io.note', props: { name: 'N' } }, f0: { type: 'math.note_to_f0' }, ph: { type: 'osc.phasor' },
    e: { type: 'env.exp_decay' }, m: { type: 'math.mul' }, g: { type: 'math.mul' }, o: { type: 'io.audio_out' } },
  [['n.pitch', 'f0.note'], ['f0.out', 'ph.f'], ['n.trig', 'e.trig'], ['n.velocity', 'e.start'], ['ph.phase', 'm.a'], ['e.out', 'm.b'],
    ['m.out', 'g.a'], ['n.gate', 'g.b'], ['g.out', 'o.in']]);
  const { r, err } = tryCompile(g);
  check('io.note compiles', !!r, err);
  const hdr = r ? r.header : '', src = r ? r.source : '';
  check('Patch has kNumNotes = 1 and the note methods', /kNumNotes = 1/.test(hdr) && /void noteOn\(float note, float vel, bool legato\)/.test(hdr) &&
    /void noteOff\(\)/.test(hdr) && /void setPitch\(float note\)/.test(hdr), hdr);
  check('legato noteOn does not set trig', /if \(!legato\) note_trig_ = true;/.test(hdr));
  check('note outputs are control values read once per block', /const float v_n_pitch = note_pitch_;/.test(src) &&
    /const float v_n_gate = note_gate_ \? 1\.0f : 0\.0f;/.test(src) && /const float v_n_velocity = note_vel_;/.test(src) &&
    /const bool v_n_trig = note_trig_;/.test(src) && src.indexOf('v_n_pitch') < src.indexOf('for (int i = 0; i < n; ++i)'), src);
  check('trig fires on sample 0 of an audio consumer only', /n_e\.tick\(\(v_n_trig && i == 0\)/.test(src), loopOf(src));
  check('trig is cleared after the block, note-off deferred when it shares the block', /note_trig_ = false;\n {2}if \(note_off_\)/.test(src), src.slice(-400));
  check('info reports the note input', r && r.info.note && r.info.note.name === 'N');
  const two = tryCompile(graph({ a: { type: 'io.note', props: { name: 'A' } }, b: { type: 'io.note', props: { name: 'B' } } }, [])).err;
  check('two io.note nodes are rejected', two && /at most one Note In/.test(two) && /a, b/.test(two), two);
  const none = tryCompile(graph({ t: { type: 'io.trigger', props: { name: 'T' } }, o: { type: 'io.audio_out' } }, [['t.velocity', 'o.in']])).r;
  check('without io.note: kNumNotes = 0 and no-op note methods', none && /kNumNotes = 0/.test(none.header) && /void noteOn\(float, float, bool\) \{\}/.test(none.header) &&
    !/note_pitch_/.test(none.header) && none.info.note === null);
  const prev = compileForEditor(g, lib, {});
  check('the editor preview accepts a graph with io.note', prev && prev.info.note && prev.info.audioOut === 1);
}

console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
