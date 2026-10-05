// Equivalence test: granular subgraph rebuilds vs. the original Plaits
// classes (wrapped whole as native block nodes). Both are compiled by fdc
// to host executables and rendered from the same scores; every sample must
// be bit-identical.
//
//   node test/equivalence.mjs [--cases N]

import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../tools/fdc/project.mjs';
import { loadLibrary } from '../tools/fdc/library.mjs';
import * as host from '../tools/fdc/targets/host.mjs';

const N = Number(process.argv[process.argv.indexOf('--cases') + 1]) || 40;
const OUT = path.join(ROOT, 'build', 'test', 'equivalence');

const DRUMS = {
  bd: {
    native: 'plaits.analog_bass_drum_native',
    granular: 'plaits.analog_bass_drum',
    params: { f0: [0.0006, 0.004], tone: [0, 1], decay: [0, 1], attack_fm: [0, 1], self_fm: [0, 1] },
  },
  sd: {
    native: 'plaits.analog_snare_drum_native',
    granular: 'plaits.analog_snare_drum',
    params: { f0: [0.002, 0.012], tone: [0, 1], decay: [0, 1], snappy: [0, 1] },
  },
};

function drumGraph(name, type, params) {
  const nodes = {
    trig: { type: 'io.trigger', props: { name: 'Trig' } },
    drum: { type },
    out: { type: 'io.audio_out', props: { channel: 0 } },
  };
  const edges = [['trig.trig', 'drum.trig'], ['trig.velocity', 'drum.accent'], ['drum.out', 'out.in']];
  for (const [p, [lo, hi]] of Object.entries(params)) {
    nodes[`p_${p}`] = { type: 'io.param', props: { name: p, min: lo, max: hi, default: (lo + hi) / 2 } };
    edges.push([`p_${p}.value`, `drum.${p}`]);
  }
  return { format: 'fd-graph/1', name, nodes, edges };
}

// Deterministic PRNG so failures are reproducible.
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

function score(drum, caseNo) {
  const r = rng(1000 + caseNo);
  const names = Object.keys(drum.params);
  const blocks = [16, 48, 1, 7, 32];
  const lines = [`block ${blocks[caseNo % blocks.length]}`, 'length 1.5'];
  const pick = (p) => {
    const [lo, hi] = drum.params[p];
    // Include the range ends now and then.
    const u = r();
    return u < 0.08 ? lo : u > 0.92 ? hi : lo + (hi - lo) * r();
  };
  names.forEach((p, i) => lines.push(`0 param ${i} ${pick(p)}`));
  let t = 0.01;
  while (t < 1.4) {
    lines.push(`${t.toFixed(4)} trig 0 ${(0.05 + 0.95 * r()).toFixed(4)}`);
    // Move a parameter while the hit rings.
    if (r() < 0.6) {
      const i = Math.floor(r() * names.length);
      lines.push(`${(t + 0.02 + 0.1 * r()).toFixed(4)} param ${i} ${pick(names[i])}`);
    }
    t += 0.05 + 0.4 * r();
  }
  return lines.join('\n') + '\n';
}

function compare(a, b) {
  if (a.data.length !== b.data.length) return { ok: false, why: `length ${a.data.length} vs ${b.data.length}` };
  const ua = new Uint32Array(a.data.buffer), ub = new Uint32Array(b.data.buffer);
  let first = -1, maxDiff = 0, peak = 0;
  for (let i = 0; i < ua.length; ++i) {
    peak = Math.max(peak, Math.abs(a.data[i]));
    if (ua[i] !== ub[i]) {
      if (first < 0) first = i;
      maxDiff = Math.max(maxDiff, Math.abs(a.data[i] - b.data[i]));
    }
  }
  return { ok: first < 0, first, maxDiff, peak };
}

const lib = loadLibrary(ROOT);
if (lib.errors.length) {
  console.error(lib.errors.join('\n'));
  process.exit(1);
}

let failures = 0;
for (const [key, drum] of Object.entries(DRUMS)) {
  const exes = {};
  for (const impl of ['native', 'granular']) {
    const g = drumGraph(`eq_${key}_${impl}`, drum[impl], drum.params);
    const r = host.build(g, path.join(OUT, g.name), { lib, source: `test/equivalence.mjs (${key} ${impl})` });
    if (!r.ok) {
      console.error(r.log);
      process.exit(1);
    }
    exes[impl] = r.exe;
    console.log(`${key} ${impl.padEnd(8)} built: ${JSON.stringify(r.result.info.stats)}`);
  }
  let pass = 0, peak = 0;
  for (let c = 0; c < N; ++c) {
    const sc = score(drum, c);
    const wavs = {};
    for (const impl of ['native', 'granular']) {
      const w = path.join(OUT, `${key}_${impl}_${c}.wav`);
      const rr = host.render(exes[impl], sc, w);
      if (!rr.ok) {
        console.error(rr.log);
        process.exit(1);
      }
      wavs[impl] = host.readWav(w);
    }
    const cmp = compare(wavs.native, wavs.granular);
    peak = Math.max(peak, cmp.peak || 0);
    if (cmp.ok) ++pass;
    else {
      ++failures;
      console.log(`  FAIL ${key} case ${c}: ${cmp.why || `first diff at sample ${cmp.first}, max |diff| ${cmp.maxDiff}`}`);
    }
  }
  console.log(`${key}: ${pass}/${N} cases bit-identical (peak level ${peak.toFixed(3)})`);
}
// Keep the build dirs (generated C++ is worth reading), drop the WAVs.
for (const f of fs.readdirSync(OUT)) if (f.endsWith('.wav') || f.endsWith('.score.txt')) fs.rmSync(path.join(OUT, f));
process.exit(failures ? 1 : 0);
