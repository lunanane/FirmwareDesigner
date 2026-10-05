// Derives graphs/examples/audio_fm_kick.fdg.json from the granular Plaits
// kick: the same circuit, but the 808 resonator's pitch also follows the
// module's audio input (audio-rate FM) and the output goes through a tanh
// drive. This is the kind of change the original monolithic class cannot
// take without editing C++.
//
//   node tools/make_fm_kick_example.mjs

import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './fdc/project.mjs';

const src = JSON.parse(fs.readFileSync(path.join(ROOT, 'graphs/lib/plaits/analog_bass_drum.fdg.json'), 'utf8'));
const g = {
  format: 'fd-graph/1',
  name: 'audio_fm_kick',
  label: 'FD Audio FM Kick',
  doc: 'The granular Plaits analog kick with two rewires: audio input 1 frequency-modulates the 808 resonator at audio rate, and the output is driven through tanh. Patch an oscillator into the input and turn up FM Amount.',
  targets: {
    distingnt: { guid: 'FdFk' },
    arplus: { bind: { Kick: 'gate:0', Pitch: 'pot:0', Tone: 'pot:1', Decay: 'pot:2', Punch: 'pot:3', 'FM Amount': 'pot:4', Drive: 'pot:5' } },
  },
  nodes: {},
  edges: [],
};

// Inlets -> panel IO.
const io = {
  trig: ['kick_in', { type: 'io.trigger', props: { name: 'Kick' } }, 'trig'],
  accent: ['kick_in', null, 'velocity'],
  tone: ['p_tone', { type: 'io.param', props: { name: 'Tone', min: 0, max: 1, default: 0.5 } }, 'value'],
  decay: ['p_decay', { type: 'io.param', props: { name: 'Decay', min: 0, max: 1, default: 0.5 } }, 'value'],
  attack_fm: ['p_punch', { type: 'io.param', props: { name: 'Punch', min: 0, max: 1, default: 0.6 } }, 'value'],
  self_fm: ['self_fm', { type: 'math.const', values: { value: 0.3 } }, 'out'],
  f0: ['pitch_f0', { type: 'math.hz_to_f0' }, 'out'],
};
const remap = {};
for (const [id, n] of Object.entries(src.nodes)) {
  if (n.type === 'graph.inlet') {
    const [nid, def, port] = io[id];
    if (def) g.nodes[nid] = def;
    remap[`${id}.out`] = `${nid}.${port}`;
  } else if (n.type === 'graph.outlet') {
    remap[`${id}.value`] = 'drive.x';
  } else {
    g.nodes[id] = JSON.parse(JSON.stringify(n));
  }
}
g.nodes.p_pitch = { type: 'io.param', props: { name: 'Pitch', min: 30, max: 120, default: 50, unit: 'hz', decimals: 1 } };
g.edges.push(['p_pitch.value', 'pitch_f0.hz']);

for (const [a, b] of src.edges) {
  // fm_sum2 -> f_raw becomes fm_sum2 -> (+ external FM) -> f_raw.
  if (a === 'fm_sum2.out' && b === 'f_raw.b') continue;
  g.edges.push([remap[a] || a, remap[b] || b]);
}

// The rewires.
Object.assign(g.nodes, {
  fm_in: { type: 'io.audio_in', props: { channel: 0 } },
  p_fm: { type: 'io.param', props: { name: 'FM Amount', min: 0, max: 1, default: 0 } },
  ext_fm: { type: 'math.mul', doc: 'audio-rate FM depth (input in volts)' },
  fm_sum3: { type: 'math.add' },
  p_drive: { type: 'io.param', props: { name: 'Drive', min: 1, max: 8, default: 1.5 } },
  drive_in: { type: 'math.mul' },
  drive: { type: 'shaper.tanh' },
  out: { type: 'io.audio_out', props: { channel: 0 } },
});
g.edges.push(
  ['fm_in.out', 'ext_fm.a'], ['p_fm.value', 'ext_fm.b'],
  ['fm_sum2.out', 'fm_sum3.a'], ['ext_fm.out', 'fm_sum3.b'],
  ['fm_sum3.out', 'f_raw.b'],
);
// Drive: tanh(out * drive), output fed through tone_lp -> drive_in.
g.edges = g.edges.map(([a, b]) => (b === 'drive.x' ? [a, 'drive_in.a'] : [a, b]));
g.edges.push(['p_drive.value', 'drive_in.b'], ['drive_in.out', 'drive.x'], ['drive.out', 'out.in']);

const out = path.join(ROOT, 'graphs/examples/audio_fm_kick.fdg.json');
fs.writeFileSync(out, JSON.stringify(g, null, 2) + '\n');
console.log(`wrote ${path.relative(ROOT, out)} (${Object.keys(g.nodes).length} nodes, ${g.edges.length} edges)`);
