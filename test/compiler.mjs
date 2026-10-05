// Compiler unit tests: scheduling rules and error messages.
//
//   node test/compiler.mjs

import { ROOT } from '../tools/fdc/project.mjs';
import { loadLibrary } from '../tools/fdc/library.mjs';
import { compile } from '../tools/fdc/compiler.mjs';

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

// Audio into a control-only input is an error naming both ends.
{
  const { err } = tryCompile(graph({
    nz: { type: 'noise.white' }, bd: { type: 'plaits.analog_bass_drum_native' }, o: { type: 'io.audio_out' },
  }, [['nz.out', 'bd.tone'], ['bd.out', 'o.in']]));
  check('audio into block-method input is rejected', err && /nz\.out is audio-rate/.test(err) && /bd\.tone/.test(err), err);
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

console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
