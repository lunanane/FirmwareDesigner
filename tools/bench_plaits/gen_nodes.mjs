// Generates nodes/plaits/engines/<id>.h (one @fd-node per Plaits engine) from
// engines.json, deps.json (node `sources`) and sizes.json (shared RAM).
//   node tools/bench_plaits/gen_nodes.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const rd = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/bench_plaits', f), 'utf8'));
const engines = rd('engines.json'), deps = rd('deps.json'), sizes = rd('sizes.json');
const dir = path.join(ROOT, 'nodes/plaits/engines');
fs.mkdirSync(dir, { recursive: true });
const camel = (s) => s.split('_').map((w) => w[0].toUpperCase() + w.slice(1)).join('');
const round16 = (n) => Math.ceil(n / 16) * 16;

// What the three knobs and aux do, per engine (Plaits manual, checked against the code).
const CTL = {
  va_vcf: ['filter response and resonance blend', 'filter cutoff', 'waveform: saw, pulse width, sub oscillator', 'high-passed filter output'],
  phase_distortion: ['modulator frequency ratio', 'modulation amount', 'modulator asymmetry / pulse width', 'second (sync) voice'],
  six_op: ['patch within the bank (quantised, 32 patches)', 'brightness (operator levels)', 'envelope control (rate / decay scaling)', 'second FM voice mix'],
  wave_terrain: ['terrain selection', 'path radius', 'path offset', 'terrain output, other axis'],
  string_machine: ['chord type', 'registration (waveform mix)', 'chorus depth and filter', 'dry filtered output'],
  chiptune: ['chord type', 'arpeggiator pattern (or the envelope shape, see envelope_shape)', 'pulse width', 'bass note'],
  va: ['detune between the two oscillators', 'variable waveshape of oscillator 1', 'variable waveshape of oscillator 2 / sync', 'sum of the two oscillators'],
  waveshaping: ['waveshaper waveform', 'wavefolder amount', 'waveform asymmetry', 'waveshaper-only output'],
  fm: ['frequency ratio', 'modulation index', 'feedback', 'sub oscillator'],
  grain: ['formant ratio', 'formant frequency', 'formant width / shape', 'grainlet output'],
  additive: ['number of bumps', 'index of the prominent harmonic', 'bump shape / width', 'alternate harmonic output'],
  wavetable: ['bank', 'row (wave)', 'column (wave)', 'low-fi variant'],
  chord: ['chord type', 'inversion and transposition', 'waveform / stack shape', 'root note'],
  speech: ['model: formant, SAM, LPC words', 'species / formant shift', 'phoneme or word segment', 'the other speech model'],
  swarm: ['pitch randomness', 'grain density', 'grain duration / envelope', 'sine-only swarm'],
  noise: ['filter response (LP to HP)', 'clock frequency', 'filter resonance / frequency spread', 'second filtered noise'],
  particle: ['frequency randomness', 'particle density', 'filter type / diffusion', 'unfiltered dust'],
  string: ['inharmonicity / structure', 'excitation brightness and dust', 'decay time (damping)', 'excitation signal'],
  modal: ['structure (mode spacing)', 'brightness', 'damping (decay)', 'excitation signal'],
  bass_drum: ['attack punch', 'tone / brightness', 'decay', 'transient click part'],
  snare_drum: ['balance of tonal and noise', 'tone', 'decay', 'noise part'],
  hi_hat: ['balance of metallic and noise', 'high-pass cutoff', 'decay', 'noise part'],
};

for (const e of engines) {
  // WavetableEngine::LoadUserData fills 4 * 64 wave pointers into a 64-pointer
  // allocation (an upstream over-run, harmless in the module's big shared RAM),
  // so its scratch must really be 256 pointers.
  const bufExpr = e.id === 'wavetable' ? '256 * sizeof(void*)' : String(round16(sizes[e.id].alloc));
  const buf = e.id === 'wavetable' ? 1024 : round16(sizes[e.id].alloc);
  const cppName = 'Plaits' + camel(e.id);
  const [ch, ct, cm, ca] = CTL[e.id.startsWith('six_op') ? 'six_op' : e.id];
  const extras = e.id === 'speech' ? [
    { name: 'prosody', default: 0, doc: "Plaits' prosody amount (the voice sets it from the frequency-modulation knob when a trigger is patched): replays the pitch contour of LPC words" },
    { name: 'speed', default: 0, doc: 'word playback speed amount (the voice sets it from the morph-modulation knob)' },
  ] : e.id === 'chiptune' ? [
    { name: 'envelope_shape', default: 2, min: 0, max: 2, doc: "0..1 = the engine's built-in envelope (the voice uses the timbre-modulation knob); 2 = none (ChiptuneEngine::NO_ENVELOPE)" },
  ] : [];
  const outs = [
    { name: 'out', type: 'float', doc: `main output (voice gain ${e.out_gain})` },
    { name: 'aux', type: 'float', doc: `aux output: ${ca} (voice gain ${e.aux_gain})` },
  ];
  if (e.id === 'speech' || e.id === 'chiptune') {
    outs.push({ name: 'enveloped', type: 'float', doc: '1 while the engine reports already_enveloped (bypass the LPG)' });
  }
  const ins = [
    { name: 'trig', type: 'trig', default: false },
    { name: 'gate', type: 'float', default: 0, min: 0, max: 1, doc: 'level; >= 0.5 sets TRIGGER_HIGH (six-op sustain). A trig counts as high for its chunk.' },
    { name: 'note', type: 'float', default: 48, min: 0, max: 127, doc: 'MIDI semitones (60 = C4), like io.note pitch' },
    { name: 'harmonics', type: 'float', default: 0.5, min: 0, max: 1, doc: ch },
    { name: 'timbre', type: 'float', default: 0.5, min: 0, max: 1, doc: ct },
    { name: 'morph', type: 'float', default: 0.5, min: 0, max: 1, doc: cm },
    { name: 'accent', type: 'float', default: 0.8, min: 0, max: 1, doc: 'velocity / level (Plaits uses 0.8 when no LEVEL is patched)' },
    ...extras.map((x) => ({ name: x.name, type: 'float', default: x.default, min: x.min ?? 0, max: x.max ?? 1, doc: x.doc })),
  ];
  const def = {
    type: `plaits.${['bass_drum', 'snare_drum', 'hi_hat'].includes(e.id) ? e.id + '_engine' : e.id}`,
    label: `Plaits ${e.label}`,
    category: 'Plaits Engines',
    doc: `Plaits engine ${e.index} (${e.label}) whole: plaits::${e.cls}, called as plaits::Voice calls it (12-sample chunks). ` +
      `Outputs are the raw engine floats (about +-1). The Plaits voice scales them by out_gain ${e.out_gain} / aux_gain ${e.aux_gain} ` +
      `(negative = soft limiter at -gain) and ${e.enveloped ? 'bypasses the low-pass gate (the engine is already enveloped)' : 'runs them through the low-pass gate (plaits.lpg)'}. ` +
      `HARMONICS: ${ch}. TIMBRE: ${ct}. MORPH: ${cm}. ` +
      `Engine scratch RAM ${buf} B, inside the node. free_run = 1 is the "trigger not patched" mode of the original.`,
    cpp: `fd::nodes::${cppName}`,
    includeDirs: ['third_party/mi_plaits'],
    sources: deps[e.id],
    onInit: ['plaits::SetSampleRate(ctx_.sampleRate);'],
    props: { free_run: { type: 'int', default: 0, doc: "1 = Plaits' trigger-unpatched mode (drums and strings free-run, chiptune plays chords, speech holds a vowel...)" } },
    inputs: ins,
    outputs: outs,
    methods: [{ name: 'render', rate: 'block', in: ins.map((i) => i.name), out: outs.map((o) => o.name), call: '{self}.render<{free_run}>({args})' }],
  };
  const sig = ins.map((i) => (i.type === 'trig' ? 'bool trig' : `float ${i.name}`)).join(', ');
  const outsig = outs.map((o) => `float* ${o.name}`).join(', ');
  const pre = e.id === 'speech' ? '    engine.set_prosody_amount(prosody);\n    engine.set_speed(speed);\n'
    : e.id === 'chiptune' ? '    engine.set_envelope_shape(envelope_shape);\n' : '';
  const dataArg = e.bank !== undefined ? `plaits::fm_patches_table[${e.bank}]` : 'NULL';
  const runExtra = outs.length > 2 ? ', enveloped' : '';
  const G = `FD_NODES_PLAITS_ENGINES_${e.id.toUpperCase()}_H_`;
  const text = `// Generated by tools/bench_plaits/gen_nodes.mjs from tools/bench_plaits/engines.json.
// Plaits engine ${e.index}: ${e.label}. Do not edit by hand.

#ifndef ${G}
#define ${G}

#include "plaits/engine_common.h"
#include "plaits/dsp/${e.hdr}"
#include "plaits/resources.h"

/*@fd-node
${JSON.stringify(def, null, 2)}
@*/

namespace fd {
namespace nodes {

struct ${cppName} : PlaitsEngineBase<plaits::${e.cls}, ${bufExpr}> {
  void init(const fd::Context&) { setup(${dataArg}, ${e.enveloped ? 'true' : 'false'}); }

  template <int unpatched>
  void render(${sig}, ${outsig}, int n) {
${pre}    run<unpatched>(trig, gate, note, harmonics, timbre, morph, accent, out, aux, n${runExtra});
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // ${G}
`;
  fs.writeFileSync(path.join(dir, `${e.id}.h`), text);
}
console.log(`wrote ${engines.length} node headers to ${path.relative(ROOT, dir)}`);
