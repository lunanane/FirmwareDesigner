// Include-dir handling for vendored trees (tools/fdc/vendor.mjs): the full Plaits
// tree (mi_plaits) goes first on the include path only for graphs that use a
// node declaring it; a node needing a different file of the same name is refused;
// identical files and sources are shared.
//   node test/vendor_trees.mjs
import assert from 'node:assert/strict';
import { ROOT } from '../tools/fdc/project.mjs';
import { loadLibrary } from '../tools/fdc/library.mjs';
import { compile } from '../tools/fdc/compiler.mjs';

const lib = loadLibrary(ROOT);
assert.deepEqual(lib.errors, []);
const g = (nodes, edges) => ({ name: 't', nodes, edges });
const outN = (ch) => ({ type: 'io.audio_out', props: { channel: ch } });
let n = 0;
const ok = (name, fn) => { fn(); console.log('ok  ', name); n++; };
const throws = (name, re, fn) => { assert.throws(fn, re); console.log('ok  ', name); n++; };

const va = { type: 'plaits.va' };
ok('a Plaits node puts third_party/mi_plaits first', () => {
  const r = compile(g({ e: va, o: outN(0) }, [['e.out', 'o.in']]), lib);
  assert.deepEqual(r.info.includeDirs, ['third_party/mi_plaits']);
});
ok('a graph without one keeps the default include path', () => {
  const r = compile(g({ s: { type: 'osc.phasor' }, o: outN(0) }, [['s.phase', 'o.in']]), lib);
  assert.deepEqual(r.info.includeDirs, []);
});
ok('identical shared headers/sources mix (units.cc is compiled once)', () => {
  const r = compile(g({ e: va, u: { type: 'math.semitones_to_ratio' }, o: outN(0), p: outN(1) },
    [['e.out', 'o.in'], ['u.out', 'p.in']]), lib);
  const units = r.info.sources.filter((s) => s.endsWith('stmlib/dsp/units.cc'));
  assert.deepEqual(units, ['third_party/mi_plaits/stmlib/dsp/units.cc']);
});
throws('drum *_native nodes (mi_drums dsp.h) are refused next to a Plaits engine', /different file/, () =>
  compile(g({ e: va, d: { type: 'plaits.analog_bass_drum_native' }, o: outN(0), p: outN(1) },
    [['e.out', 'o.in'], ['d.out', 'p.in']]), lib));
throws('filter.svf (mi_drums filter.h) is refused next to a Plaits engine', /different file/, () =>
  compile(g({ e: va, f: { type: 'filter.svf' }, o: outN(0), p: outN(1) },
    [['e.out', 'o.in'], ['e.out', 'f.in'], ['f.lp', 'p.in']]), lib));
console.log(`${n} passed`);
