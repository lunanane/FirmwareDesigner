// The editor's JS test signals (tools/fdc/shared/stimulus.mjs) against the
// C++ sim.stimulus the preview renders: identical, except for the last bits
// of expf / sinf in the envelope and LFO.
//
//   node test/stimulus.mjs

import path from 'node:path';
import { ROOT } from '../tools/fdc/project.mjs';
import { loadLibrary } from '../tools/fdc/library.mjs';
import { STIM_KINDS, simulateStimulus } from '../tools/fdc/shared/stimulus.mjs';
import { buildHost, renderWav } from './harness.mjs';

const lib = loadLibrary(ROOT);
const dir = path.join(ROOT, 'build', 'test', 'stimulus');
const SR = 48000, SECONDS = 1.5;
const CASES = [
  { rate: 4, level: 5, offset: 0, shape: 0.35, seed: 1 },
  { rate: 7.3, level: -2.5, offset: 1.25, shape: 0.8, seed: 42 },
  { rate: 0.6, level: 8, offset: -3, shape: 0, seed: 0 },
];

let fails = 0;
for (const kind of STIM_KINDS) {
  CASES.forEach((values, k) => {
    const name = `stim_${kind}_${k}`;
    const graph = { format: 'fd-graph/1', name, nodes: {
      s: { type: 'sim.stimulus', props: { kind }, values },
      o: { type: 'io.audio_out', props: { channel: 0 } },
    }, edges: [['s.out', 'o.in']] };
    const { exe } = buildHost(graph, dir, lib);
    const wav = renderWav(exe, `sr ${SR}\nblock 16\nlength ${SECONDS}\n`, path.join(dir, `${name}.wav`));
    const js = simulateStimulus(kind, values, SR, wav.data.length);
    let maxDiff = 0, exact = 0;
    for (let i = 0; i < js.length; ++i) {
      const d = Math.abs(js[i] - wav.data[i]);
      if (d === 0) ++exact;
      maxDiff = Math.max(maxDiff, d);
    }
    const tol = kind === 'envelope' || kind === 'lfo' ? 1e-5 : 0;
    const ok = maxDiff <= tol;
    if (!ok) ++fails;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${kind.padEnd(13)} case ${k}: ${exact}/${js.length} samples exact, max |diff| ${maxDiff.toExponential(2)}`);
  });
}
console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
