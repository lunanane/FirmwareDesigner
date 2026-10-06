// Shared by the tests: drum patches, randomised scores, bit-exact compare,
// and "build + render a graph" on the host target.

import fs from 'node:fs';
import path from 'node:path';
import * as host from '../tools/fdc/targets/host.mjs';

export const DRUMS = {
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
  hh: {
    native: 'plaits.hi_hat_native',
    granular: 'plaits.hi_hat',
    params: { f0: [0.003, 0.03], tone: [0, 1], decay: [0, 1], noisiness: [0, 1] },
  },
};

export function drumGraph(name, type, params) {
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

export function score(drum, caseNo) {
  const r = rng(1000 + caseNo);
  const names = Object.keys(drum.params);
  const blocks = [16, 48, 1, 7, 32];
  const lines = [`block ${blocks[caseNo % blocks.length]}`, 'length 1.5'];
  const pick = (p) => {
    const [lo, hi] = drum.params[p];
    const u = r();
    return u < 0.08 ? lo : u > 0.92 ? hi : lo + (hi - lo) * r();
  };
  names.forEach((p, i) => lines.push(`0 param ${i} ${pick(p)}`));
  let t = 0.01;
  while (t < 1.4) {
    lines.push(`${t.toFixed(4)} trig 0 ${(0.05 + 0.95 * r()).toFixed(4)}`);
    if (r() < 0.6) {
      const i = Math.floor(r() * names.length);
      lines.push(`${(t + 0.02 + 0.1 * r()).toFixed(4)} param ${i} ${pick(names[i])}`);
    }
    t += 0.05 + 0.4 * r();
  }
  return lines.join('\n') + '\n';
}

export function compare(a, b) {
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
  return { ok: first < 0, first, maxDiff, peak, why: first >= 0 ? `first diff at sample ${first}, max |diff| ${maxDiff}` : '' };
}

export function buildHost(graph, dir, lib, source) {
  const r = host.build(graph, path.join(dir, graph.name), { lib, source });
  if (!r.ok) throw new Error(`${graph.name}: host build failed\n${r.log}`);
  return r;
}

export function renderWav(exe, scoreText, wav) {
  const rr = host.render(exe, scoreText, wav);
  if (!rr.ok) throw new Error(rr.log);
  const w = host.readWav(wav);
  fs.rmSync(wav);
  fs.rmSync(wav.replace(/\.wav$/, '.score.txt'), { force: true });
  return w;
}
