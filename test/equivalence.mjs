// Equivalence test: granular subgraph rebuilds vs. the original Plaits
// classes (wrapped whole as native block nodes). Both are compiled by fdc
// to host executables and rendered from the same scores; every sample must
// be bit-identical.
//
//   node test/equivalence.mjs [--cases N]

import path from 'node:path';
import { ROOT } from '../tools/fdc/project.mjs';
import { loadLibrary } from '../tools/fdc/library.mjs';
import { DRUMS, drumGraph, score, compare, buildHost, renderWav } from './harness.mjs';

const N = Number(process.argv[process.argv.indexOf('--cases') + 1]) || 40;
const OUT = path.join(ROOT, 'build', 'test', 'equivalence');

const lib = loadLibrary(ROOT);
if (lib.errors.length) {
  console.error(lib.errors.join('\n'));
  process.exit(1);
}

let failures = 0;
for (const [key, drum] of Object.entries(DRUMS)) {
  const exes = {};
  for (const impl of ['native', 'granular']) {
    const r = buildHost(drumGraph(`eq_${key}_${impl}`, drum[impl], drum.params), OUT, lib, `test/equivalence.mjs (${key} ${impl})`);
    exes[impl] = r.exe;
    console.log(`${key} ${impl.padEnd(8)} built: ${JSON.stringify(r.result.info.stats)}`);
  }
  let pass = 0, peak = 0;
  for (let c = 0; c < N; ++c) {
    const sc = score(drum, c);
    const a = renderWav(exes.native, sc, path.join(OUT, `${key}_native_${c}.wav`));
    const b = renderWav(exes.granular, sc, path.join(OUT, `${key}_granular_${c}.wav`));
    const cmp = compare(a, b);
    peak = Math.max(peak, cmp.peak || 0);
    if (cmp.ok) ++pass;
    else {
      ++failures;
      console.log(`  FAIL ${key} case ${c}: ${cmp.why}`);
    }
  }
  console.log(`${key}: ${pass}/${N} cases bit-identical (peak level ${peak.toFixed(3)})`);
}
process.exit(failures ? 1 : 0);
