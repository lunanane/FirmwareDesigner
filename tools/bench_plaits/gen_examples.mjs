// Generates graphs/examples/plaits_<engine>.fdg.json: Note In -> engine ->
// LPG -> out 1 (+ aux -> out 2). Four knobs (Harmonics, Timbre, Morph, Decay).
//   node tools/bench_plaits/gen_examples.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const engines = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/bench_plaits/engines.json'), 'utf8'));
const typeOf = (e) => `plaits.${['bass_drum', 'snare_drum', 'hi_hat'].includes(e.id) ? e.id + '_engine' : e.id}`;

// A sensible starting point per engine, so the example already sounds like something.
const START = {
  va_vcf: [0.5, 0.45, 0.3], phase_distortion: [0.4, 0.5, 0.5], six_op_a: [0.1, 0.5, 0.4], six_op_b: [0.1, 0.5, 0.4], six_op_c: [0.1, 0.5, 0.4],
  wave_terrain: [0.3, 0.5, 0.5], string_machine: [0.2, 0.4, 0.5], chiptune: [0.2, 0.3, 0.5],
  va: [0.3, 0.5, 0.5], waveshaping: [0.3, 0.5, 0.5], fm: [0.3, 0.4, 0.2], grain: [0.4, 0.5, 0.5], additive: [0.3, 0.5, 0.5],
  wavetable: [0.3, 0.5, 0.5], chord: [0.3, 0.5, 0.5], speech: [0.3, 0.5, 0.5], swarm: [0.3, 0.5, 0.5], noise: [0.5, 0.5, 0.5],
  particle: [0.3, 0.5, 0.5], string: [0.3, 0.5, 0.5], modal: [0.4, 0.5, 0.5], bass_drum: [0.4, 0.5, 0.5], snare_drum: [0.5, 0.5, 0.5], hi_hat: [0.5, 0.5, 0.5],
};
// Per-engine level trim for the Hermod, in dB on top of the default outScale (0.2). Measured on the plugin
// (tools/hermod_plugtest.py, loudest 250 ms RMS over the default patch and 3 Harmonics / Timbre / Morph sets, notes
// A2 and A4), aiming at a common -20 dBFS RMS (synth bus full scale = 1.0) and capped so the largest peak
// stays <= 2.5 (the firmware soft-clips the bus). Table and method: docs/PLAITS_ENGINES.md "Hermod level trim".
const TRIM_DB = {
  additive: 10.5, bass_drum: 5.5, chiptune: -13.5, chord: 3, fm: -1.5, grain: 5.5, hi_hat: 8.5, modal: -0.5, noise: 4,
  particle: 7.5, phase_distortion: 0.5, six_op_a: -12.5, six_op_b: -11.5, six_op_c: -9, snare_drum: 7, speech: 10.5,
  string: 5, string_machine: 12.5, swarm: 4, va: -0.5, va_vcf: 0.5, wave_terrain: -0.5, waveshaping: 0.5, wavetable: 5,
};
const outScale = (id) => Math.round(0.2 * 10 ** (TRIM_DB[id] / 20) * 10000) / 10000;
// Hermod file names (8.3, upper case) and model names (<= 12 characters).
const HX = {
  va_vcf: ['VAVCF', 'PL VA-VCF'], phase_distortion: ['PD', 'PL PhaseDist'], six_op_a: ['FMA', 'PL 6op FM A'], six_op_b: ['FMB', 'PL 6op FM B'],
  six_op_c: ['FMC', 'PL 6op FM C'], wave_terrain: ['TERRN', 'PL WaveTerrn'], string_machine: ['STRMC', 'PL StringMch'], chiptune: ['CHIP', 'PL Chiptune'],
  va: ['VA', 'PL VA'], waveshaping: ['WSHPR', 'PL Waveshape'], fm: ['FM2OP', 'PL 2op FM'], grain: ['GRAIN', 'PL Grain'], additive: ['ADD', 'PL Harmonic'],
  wavetable: ['WTABL', 'PL Wavetable'], chord: ['CHORD', 'PL Chords'], speech: ['SPCH', 'PL Speech'], swarm: ['SWARM', 'PL Swarm'], noise: ['NOISE', 'PL Noise'],
  particle: ['PARTC', 'PL Particle'], string: ['STRNG', 'PL String'], modal: ['MODAL', 'PL Modal'], bass_drum: ['BD', 'PL Bass Drum'], snare_drum: ['SD', 'PL Snare'],
  hi_hat: ['HH', 'PL Hi-Hat'],
};

for (const e of engines) {
  const [h, t, m] = START[e.id];
  const param = (name, def, x, y, extra = {}) => ({ type: 'io.param', props: { name, min: 0, max: 1, default: def, decimals: 2, ...extra }, pos: [x, y] });
  const bypass = e.enveloped ? 1 : 0;
  const lpg = (gain, y) => ({
    type: 'plaits.lpg', values: { gain, bypass }, props: { level_mode: 0, dcBlock: 1 }, pos: [40, y],
  });
  const g = {
    format: 'fd-graph/1',
    name: `plaits_${e.id}`,
    label: `Plaits ${e.label}`,
    doc: `Mutable Instruments Plaits engine ${e.index} (${e.label}) as a voice: Note In -> plaits.${e.id} -> low-pass gate -> out 1 (aux -> out 2). ` +
      `Harmonics / Timbre / Morph are the Plaits knobs, Decay is the LPG decay. ` +
      (e.enveloped ? 'This engine is already enveloped, so the LPG is bypassed (it still applies the voice gain). ' : '') +
      'Vendored from pichenettes/eurorack (MIT), see third_party/mi_plaits/ATTRIBUTION.md.',
    targets: {
      hermod: { file: `PL_${HX[e.id][0]}`, name: HX[e.id][1], author: 'FirmwareDesigner', groups: [['Harmonics', 'Timbre'], ['Morph', 'Decay']], groupNames: ['TONE', 'MORPH'], outScale: outScale(e.id) },
    },
    nodes: {
      note: { type: 'io.note', props: { name: 'Note' }, pos: [40, 40] },
      harmonics: param('Harmonics', h, 260, 40),
      timbre: param('Timbre', t, 380, 40),
      morph: param('Morph', m, 500, 40),
      decay: param('Decay', 0.5, 620, 40),
      engine: { type: typeOf(e), props: { free_run: 0 }, pos: [40, 160] },
      lpg_out: lpg(e.out_gain, 400),
      lpg_aux: lpg(e.aux_gain, 520),
      out1: { type: 'io.audio_out', props: { channel: 0 }, pos: [40, 660] },
      out2: { type: 'io.audio_out', props: { channel: 1 }, pos: [260, 660] },
    },
    edges: [
      ['note.pitch', 'engine.note'], ['note.gate', 'engine.gate'], ['note.trig', 'engine.trig'], ['note.velocity', 'engine.accent'],
      ['harmonics.value', 'engine.harmonics'], ['timbre.value', 'engine.timbre'], ['morph.value', 'engine.morph'],
      ['engine.out', 'lpg_out.in'], ['engine.aux', 'lpg_aux.in'],
      ['note.trig', 'lpg_out.trig'], ['note.trig', 'lpg_aux.trig'],
      ['note.pitch', 'lpg_out.note'], ['note.pitch', 'lpg_aux.note'],
      ['decay.value', 'lpg_out.decay'], ['decay.value', 'lpg_aux.decay'],
      ['lpg_out.out', 'out1.in'], ['lpg_aux.out', 'out2.in'],
    ],
  };
  if (e.id === 'speech' || e.id === 'chiptune') {
    // The engine decides per call whether it is already enveloped.
    g.edges.push(['engine.enveloped', 'lpg_out.bypass'], ['engine.enveloped', 'lpg_aux.bypass']);
    delete g.nodes.lpg_out.values.bypass;
    delete g.nodes.lpg_aux.values.bypass;
  }
  fs.writeFileSync(path.join(ROOT, 'graphs/examples', `plaits_${e.id}.fdg.json`), JSON.stringify(g, null, 2) + '\n');
}
console.log(`wrote ${engines.length} example graphs`);
