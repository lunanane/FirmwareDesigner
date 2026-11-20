// Builds the HXV graphs (they are plain JSON, but 100 nodes and 300 edges are easier to keep right as code):
//
//   node test/hxv_graphs.mjs        writes graphs/lib/hxv/hxv_voice.fdg.json and graphs/examples/hxv_*.fdg.json
//
// Also imported by test/hxv_equiv.mjs, which needs the voice flattened into a top-level graph with a chosen seed.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// hxv_params_t order. [field, UI name, Hermod group 0..7, min, max]
export const PARAMS = [
  ['model', 'MODEL', 0, 0, 1], ['shape', 'SHAPE', 0], ['over', 'OVER', 0], ['spread', 'SPREAD', 0],
  ['sub', 'SUB', 1], ['subwave', 'SUBW', 1, 0, 1], ['drift', 'DRIFT', 1], ['glide', 'GLIDE', 1],
  ['cutoff', 'CUTOFF', 2], ['reso', 'RESO', 2], ['fenv', 'FENV', 2], ['fdecay', 'FDEC', 2],
  ['ftype', 'TYPE', 3, 0, 4], ['accent', 'ACCENT', 3], ['keytrk', 'KEYTRK', 3], ['level', 'LEVEL', 3],
  ['fold', 'FOLD', 4], ['drive', 'DRIVE', 4], ['crush', 'CRUSH', 4], ['grit', 'GRIT', 4],
  ['attack', 'ATTACK', 5], ['decay', 'DECAY', 5], ['sustain', 'SUSTAIN', 5], ['release', 'RELEASE', 5],
  ['lfo_rate', 'RATE', 6], ['lfo_pitch', 'L>PITCH', 6], ['lfo_shape', 'L>SHAPE', 6], ['lfo_cut', 'L>CUT', 6],
  ['env_over', 'E>OVER', 7], ['env_pitch', 'E>PITCH', 7], ['weight', 'WEIGHT', 7],
].map(([field, name, group, min = 0, max = 99]) => ({ field, name, group, min, max }));
export const GROUP_NAMES = ['OSC', 'SUB', 'FILTER', 'FILT2', 'COLOR', 'ENV', 'LFO', 'MOD'];

// voicelab base(): the defaults of every demo patch.
export const BASE = { model: 0, cutoff: 60, reso: 20, fdecay: 40, level: 80, ftype: 0, attack: 0, decay: 50, sustain: 80, release: 30,
  lfo_rate: 40, accent: 50, drift: 25, keytrk: 50 };
export const DEFAULTS = Object.fromEntries(PARAMS.map((p) => [p.field, BASE[p.field] ?? 0]));

// The demo patches (voicelab lab.c: starting values; the demos automate a few of these over time).
export const PATCHES = {
  fat_bass: {
    label: 'HXV Bass', file: 'HXVBASS', mono: true,
    doc: 'voicelab demo 01, the round 4 fat bass: one square-ish saw with a square sub octave and a touch of SPREAD into LP24 and DRIVE, with WEIGHT (post-filter harmonics: the bass reads on a phone speaker). In the demo WEIGHT builds 55 -> 85 together with DRIVE 40 -> 58, CUTOFF 28 -> 38 and FENV 38 -> 50 over 8 bars; turn those up for the same build.',
    p: { shape: 34, sub: 33, subwave: 0, spread: 10, ftype: 1, cutoff: 28, reso: 22, fenv: 38, fdecay: 30, keytrk: 60, drive: 40, weight: 55,
      decay: 45, sustain: 60, release: 12, accent: 60, drift: 20 },
  },
  sh_sequence: {
    label: 'HXV SH Seq', file: 'HXVSEQ', mono: true,
    doc: 'voicelab demo 02, an SH-101 style sequence voice: saw with some pulse, square sub an octave down, plucky LADDER filter, LFO on the pulse width, glide for tied notes. The demo adds SPREAD 14 and more DRIVE in the second half and sweeps CUTOFF 30 -> 52.',
    p: { shape: 30, sub: 25, subwave: 0, ftype: 4, cutoff: 32, reso: 48, fenv: 45, fdecay: 24, accent: 55, keytrk: 60, decay: 30, sustain: 25,
      release: 14, lfo_rate: 35, lfo_shape: 40, drift: 20, glide: 10, drive: 15 },
  },
  quad_lead: {
    label: 'HXV Lead', file: 'HXVLEAD', mono: true,
    doc: 'voicelab demo 03, the quad lead: saw + two detuned SPREAD saws + an octave-down saw sub (SUBW SAW) into the LADDER with drive, glide and a little vibrato. SPREAD past 85 (the demo\'s second half) stacks the third oscillator a fifth up.',
    p: { shape: 0, spread: 45, sub: 33, subwave: 1, ftype: 4, cutoff: 50, reso: 40, fenv: 40, fdecay: 50, keytrk: 70, drive: 45, glide: 22, attack: 2,
      decay: 60, sustain: 70, release: 30, lfo_rate: 52, lfo_pitch: 10, accent: 50, drift: 30 },
  },
  fast_arp: {
    label: 'HXV Arp', file: 'HXVARP', mono: true,
    doc: 'voicelab demo 03b, the fast arp (32nd notes over Fm Db Eb Cm): the quad lead with very short envelopes (DECAY 20, SUSTAIN 0, FDEC 14, RELEASE 8). The demo sweeps CUTOFF 30 -> 58 -> 34, RESO 40 -> 62 and goes SPREAD 45 -> 92 half way.',
    p: { shape: 0, spread: 45, sub: 33, subwave: 1, ftype: 4, cutoff: 30, reso: 40, fenv: 58, fdecay: 14, keytrk: 70, drive: 50, attack: 0, decay: 20,
      sustain: 0, release: 8, accent: 70, drift: 25 },
  },
  pad: {
    label: 'HXV Pad', file: 'HXVPAD', mono: false, maxVoices: 4,
    doc: 'voicelab demo 04, the lush pad (4 voices): SHAPE 62 with a PWM LFO, SPREAD 72, DRIFT 55, slow attack and release, a slow cutoff LFO. The demo also moves CUTOFF 48 -> 70 -> 48 over 16 s.',
    p: { shape: 62, spread: 72, sub: 14, drift: 55, cutoff: 55, reso: 18, fenv: 10, fdecay: 60, attack: 62, decay: 70, sustain: 85, release: 70,
      lfo_rate: 30, lfo_shape: 60, lfo_cut: 25, level: 70 },
  },
  industrial: {
    label: 'HXV Industrial', file: 'HXVIND', mono: true,
    doc: 'voicelab demo 05, the grinder bass: square + sub into a hard clip (DRIVE 92), GRIT, FOLD, CRUSH and an ENV>PITCH zap, LP24. The same demo has two more voices: "metal" = MODEL 1 (PM) OVER 52 SHAPE 60 GRIT 40 DRIVE 88 TYPE 3 (HP) CUTOFF 42 RESO 30 FENV 30 FDEC 18 ENV>PITCH 35 CRUSH 50 DECAY 25 SUSTAIN 0 RELEASE 15, and "screech" = MODEL 1 OVER 30 SHAPE 70 GRIT 92 DRIVE 99 TYPE 2 (BP) CUTOFF 60 RESO 70 ATTACK 45 DECAY 70 SUSTAIN 80 RELEASE 50 CRUSH 35 LEVEL 60.',
    p: { shape: 55, sub: 66, drive: 92, grit: 20, fold: 25, ftype: 1, cutoff: 32, reso: 35, fenv: 55, fdecay: 22, crush: 10, env_pitch: 14, accent: 85,
      decay: 30, sustain: 35, release: 8 },
  },
};

// ------------------------------------------------------------------ the granular voice subgraph
function voiceNodes(seed) {
  const nodes = {}, edges = [];
  const add = (id, type, extra = {}) => { nodes[id] = { type, ...extra }; return id; };
  const E = (a, b) => edges.push([a, b]);
  const inlets = [];
  PARAMS.forEach((p, k) => {
    add(`i_${p.field}`, 'graph.inlet', { props: { name: p.field, default: DEFAULTS[p.field], min: p.min, max: p.max, order: k } });
  });
  const extra = [['pitch', 60, 0], ['gate', 0, 0], ['velocity', 0.8, 0], ['trig', false, 0]];
  extra.forEach(([name, def], k) => {
    add(`i_${name}`, 'graph.inlet', { props: { name, default: def, order: PARAMS.length + k, ...(name === 'trig' ? { type: 'trig' } : {}) } });
  });
  const I = (f) => `i_${f}.out`;

  // mapping: knobs -> coefficients (hxv.c)
  add('map_env', 'hxv.map_env', { doc: 'hxv.c: amp envelope times' });
  add('map_glide', 'hxv.map_glide');
  add('map_mod', 'hxv.map_mod', { doc: 'hxv.c: ENV>PITCH and the LFO block' });
  add('map_filter', 'hxv.map_filter');
  add('map_osc', 'hxv.map_osc');
  add('map_color', 'hxv.map_color');
  add('map_weight', 'hxv.map_weight');
  add('map_amp', 'hxv.map_amp');
  for (const f of ['attack', 'decay', 'sustain', 'release']) E(I(f), `map_env.${f}`);
  E(I('glide'), 'map_glide.glide');
  for (const f of ['env_pitch', 'lfo_rate', 'lfo_pitch', 'lfo_shape', 'lfo_cut']) E(I(f), `map_mod.${f}`);
  for (const f of ['cutoff', 'reso', 'fenv', 'fdecay', 'accent', 'keytrk', 'ftype']) E(I(f), `map_filter.${f}`);
  for (const f of ['model', 'shape', 'over', 'spread', 'sub', 'subwave', 'drift', 'env_over', 'lfo_shape']) E(I(f), `map_osc.${f}`);
  for (const f of ['fold', 'drive', 'crush', 'grit']) E(I(f), `map_color.${f}`);
  E(I('weight'), 'map_weight.weight');
  E(I('level'), 'map_amp.level');

  // control step (hxv_control), once per block
  add('note_inc', 'hxv.note_inc'); E(I('pitch'), 'note_inc.pitch');
  add('key_oct', 'hxv.key_oct'); E(I('pitch'), 'key_oct.pitch');
  add('adsr', 'hxv.adsr');
  E(I('trig'), 'adsr.trig'); E(I('gate'), 'adsr.gate');
  for (const [a, b] of [['atk_inc', 'atk_inc'], ['dec_k', 'dec_k'], ['sus', 'sus'], ['rel_k', 'rel_k']]) E(`map_env.${a}`, `adsr.${b}`);
  add('fenv', 'hxv.fenv');
  E('adsr.retrig', 'fenv.retrig'); E('adsr.run0', 'fenv.run0'); E('map_filter.fdec_k', 'fenv.fdec_k');
  add('drift', 'hxv.drift', { props: { seed } });
  E('adsr.retrig', 'drift.retrig'); E('adsr.run0', 'drift.run0'); E('map_osc.drift_amt', 'drift.drift_amt');
  add('lfo', 'hxv.lfo', { props: { seed } });
  E('adsr.run0', 'lfo.run0'); E('map_mod.lfo_inc', 'lfo.lfo_inc');
  add('glide', 'hxv.glide');
  E('adsr.retrig', 'glide.retrig'); E('adsr.run0', 'glide.run0'); E('note_inc.inc', 'glide.inc'); E('map_glide.glide_k', 'glide.glide_k');
  add('pitch_mod', 'hxv.pitch_mod');
  E('drift.drift', 'pitch_mod.drift'); E('map_osc.drift_amt', 'pitch_mod.drift_amt'); E('lfo.out', 'pitch_mod.lfo');
  E('map_mod.lfo_pitch_c', 'pitch_mod.lfo_pitch'); E('map_mod.env_pitch_c', 'pitch_mod.env_pitch'); E('fenv.out', 'pitch_mod.fenv');
  add('dt', 'hxv.dt'); E('glide.out', 'dt.inc'); E('pitch_mod.pm', 'dt.pm');
  add('detune', 'hxv.detune'); E('dt.dt', 'detune.dt'); E('map_osc.spread_r2', 'detune.r2'); E('map_osc.spread_r3', 'detune.r3');
  add('shape_s', 'hxv.shape_s'); E('map_osc.shape_c', 'shape_s.shape'); E('lfo.out', 'shape_s.lfo'); E('map_mod.lfo_shape_c', 'shape_s.lfo_shape');
  add('shape_pwm', 'hxv.shape_pwm'); E('shape_s.s', 'shape_pwm.s');
  add('over_r', 'hxv.over_r'); E('map_osc.over_r', 'over_r.over_r'); E('fenv.out', 'over_r.fenv'); E('map_osc.env_over_c', 'over_r.env_over');
  add('fcoef', 'hxv.filter_coef');
  E('map_filter.cut_oct', 'fcoef.cut_oct'); E('fenv.out', 'fcoef.fenv'); E('map_filter.fenv_oct', 'fcoef.fenv_oct');
  E('map_filter.accent_c', 'fcoef.accent'); E(I('velocity'), 'fcoef.vel'); E('key_oct.key_oct', 'fcoef.key_oct'); E('map_filter.key', 'fcoef.key');
  E('lfo.out', 'fcoef.lfo'); E('map_mod.lfo_cut_c', 'fcoef.lfo_cut'); E('drift.cut_rand', 'fcoef.cut_rand'); E('map_filter.res_k', 'fcoef.res_k');
  add('gain', 'hxv.gain'); E(I('velocity'), 'gain.vel'); E('map_amp.amp', 'gain.amp');

  // audio: oscillator
  add('phase', 'hxv.phase'); E('adsr.run', 'phase.run'); E('dt.dt', 'phase.dt');
  add('va_core', 'hxv.va_core');
  E('map_osc.va', 'va_core.en'); E('phase.p', 'va_core.p'); E('phase.r0', 'va_core.r0'); E('dt.dt', 'va_core.dt');
  E('shape_pwm.m', 'va_core.m'); E('shape_pwm.w', 'va_core.w'); E('map_osc.pulse_on', 'va_core.pulse');
  add('over', 'hxv.over');
  E('map_osc.over_on', 'over.on'); E('va_core.x', 'over.in'); E('phase.p', 'over.p'); E('phase.r0', 'over.r0'); E('dt.dt', 'over.dt');
  E('over_r.r', 'over.r'); E('map_osc.over_mix', 'over.over_mix');
  add('spread', 'hxv.spread', { props: { seed } });
  E('adsr.run', 'spread.run'); E('map_osc.spread_va', 'spread.on'); E('over.x', 'spread.in'); E('detune.inc2', 'spread.inc2');
  E('detune.inc3', 'spread.inc3'); E('map_osc.spread_mix', 'spread.spread_mix');
  add('pm', 'hxv.pm_core', { props: { seed } });
  E('adsr.run', 'pm.run'); E('map_osc.pm', 'pm.en'); E('phase.p', 'pm.p'); E('dt.dt', 'pm.dt'); E('map_osc.over_r', 'pm.over_r');
  E('map_color.grit_fb', 'pm.grit_fb'); E('shape_pwm.mod_idx', 'pm.mod_idx'); E('map_osc.spread_pm', 'pm.spread');
  E('map_osc.spread_mix', 'pm.spread_mix'); E('detune.inc2', 'pm.inc2');
  add('osc_sum', 'math.add', { doc: 'VA branch + PM branch (the other one is 0)' }); E('spread.x', 'osc_sum.a'); E('pm.x', 'osc_sum.b');
  add('dc', 'hxv.dc'); E('adsr.run', 'dc.run'); E('map_osc.dc_on', 'dc.on'); E('osc_sum.out', 'dc.in');
  add('sub', 'hxv.sub');
  E('map_osc.sub_on', 'sub.on'); E('map_osc.sub_saw', 'sub.saw'); E('dc.x', 'sub.in'); E('phase.p', 'sub.p'); E('phase.r0', 'sub.r0');
  E('phase.cnt', 'sub.cnt'); E('map_osc.sub_l0', 'sub.l0'); E('map_osc.sub_l1', 'sub.l1'); E('map_osc.sub_l2', 'sub.l2');
  add('norm', 'math.mul'); E('sub.x', 'norm.a'); E('map_osc.norm', 'norm.b');
  // colour
  add('grit', 'hxv.grit', { props: { seed } });
  E('adsr.run', 'grit.run'); E('map_color.grit_on', 'grit.on'); E('norm.out', 'grit.in'); E('map_color.grit_am', 'grit.am'); E('map_color.grit_nz', 'grit.nz');
  add('fold', 'hxv.fold'); E('map_color.fold_on', 'fold.on'); E('grit.x', 'fold.in'); E('map_color.fold_g', 'fold.fold_g');
  add('drive', 'hxv.drive');
  E('map_color.drive_on', 'drive.on'); E('map_color.hard_on', 'drive.hard'); E('fold.x', 'drive.in'); E('map_color.drive_g', 'drive.drive_g');
  E('map_color.drive_mk', 'drive.drive_mk'); E('map_color.drive_hard', 'drive.drive_hard');
  // filter
  add('svf', 'hxv.svf');
  E('adsr.run', 'svf.run'); E('map_filter.svf_on', 'svf.on'); E('map_filter.ftype_c', 'svf.ftype'); E('drive.x', 'svf.in');
  for (const k of ['a1', 'a2', 'a3', 'k', 'b1', 'b2', 'b3']) E(`fcoef.${k}`, `svf.${k}`);
  add('ladder', 'hxv.ladder');
  E('adsr.run', 'ladder.run'); E('map_filter.lad_on', 'ladder.on'); E('drive.x', 'ladder.in'); E('fcoef.g', 'ladder.g');
  E('map_filter.lad_k', 'ladder.lad_k'); E('map_filter.lad_mk', 'ladder.lad_mk');
  add('filt_sel', 'hxv.select', { doc: 'LADDER or the SVF' }); E('map_filter.lad_on', 'filt_sel.sel'); E('svf.y', 'filt_sel.a'); E('ladder.y', 'filt_sel.b');
  add('weight', 'hxv.weight');
  E('adsr.run', 'weight.run'); E('map_weight.wt_on', 'weight.on'); E('filt_sel.out', 'weight.in'); E('map_weight.wt_g', 'weight.g');
  E('map_weight.wt_b', 'weight.b'); E('map_weight.wt_mix', 'weight.mix'); E('map_weight.wt_lpk', 'weight.lpk'); E('map_weight.wt_hp', 'weight.hp');
  add('crush', 'hxv.crush');
  E('adsr.run', 'crush.run'); E('map_color.crush_on', 'crush.on'); E('map_color.bits_on', 'crush.bits'); E('weight.y', 'crush.in');
  E('map_color.crush_step', 'crush.step'); E('map_color.crush_q', 'crush.q'); E('map_color.crush_iq', 'crush.iq');
  add('vca', 'hxv.vca'); E('adsr.run', 'vca.run'); E('crush.y', 'vca.y'); E('adsr.e', 'vca.e'); E('gain.gain', 'vca.gain');
  add('o_out', 'graph.outlet', { props: { name: 'out' } }); E('vca.out', 'o_out.value');
  return { nodes, edges };
}

// Rough editor layout: columns by stage.
function layout(nodes) {
  const col = {
    graph: 0, map: 1, ctl: 2, osc: 3, color: 4, filt: 5, out: 6,
  };
  const colOf = (id, type) => {
    if (type === 'graph.inlet') return 0;
    if (type.startsWith('hxv.map_')) return 1;
    if (['hxv.note_inc', 'hxv.key_oct', 'hxv.adsr', 'hxv.fenv', 'hxv.drift', 'hxv.lfo', 'hxv.glide', 'hxv.pitch_mod', 'hxv.dt', 'hxv.detune',
      'hxv.shape_s', 'hxv.shape_pwm', 'hxv.over_r', 'hxv.filter_coef', 'hxv.gain'].includes(type)) return 2;
    if (['hxv.phase', 'hxv.va_core', 'hxv.over', 'hxv.spread', 'hxv.pm_core', 'math.add', 'hxv.dc', 'hxv.sub', 'math.mul'].includes(type)) return 3;
    if (['hxv.grit', 'hxv.fold', 'hxv.drive'].includes(type)) return 4;
    if (['hxv.svf', 'hxv.ladder', 'hxv.select', 'hxv.weight', 'hxv.crush'].includes(type)) return 5;
    return 6;
  };
  const rows = {};
  for (const [id, n] of Object.entries(nodes)) {
    const c = colOf(id, n.type);
    rows[c] = (rows[c] || 0) + 1;
    n.pos = [40 + c * 230, 40 + (rows[c] - 1) * 96];
  }
}

export function voiceGraph(seed = 17) {
  const { nodes, edges } = voiceNodes(seed);
  layout(nodes);
  return {
    format: 'fd-graph/1',
    name: 'hxv_voice',
    doc: 'HXV, rebuilt from its stages: knob mapping (hxv.c) -> control step (note, envelopes, drift, LFO, glide, filter coefficients) -> oscillator (master phase, VA core, OVER, SPREAD, PM core, SUB) -> GRIT -> FOLD -> DRIVE -> filter (SVF or LADDER) -> WEIGHT -> CRUSH -> VCA. Bit-identical to fw/hermod/src/synth/hxv.h at 48 kHz with a 48-sample block (test/hxv_equiv.mjs). Control stages run once per block, which is hxv\'s 1 ms control step only if the block is 48 samples. Parameters are 0..99 numbers as on the Hermod PARAM page (MODEL 0 VA / 1 PM, TYPE 0 LP12 1 LP24 2 BP 3 HP 4 LADDER, SUBW 0 SQR 1 SAW). Output is hxv\'s scale (about +-1): multiply by 5 for volts. Generated by test/hxv_graphs.mjs.',
    export: { type: 'hxv.voice_granular', label: 'HXV Voice (granular)', category: 'HXV',
      doc: 'The complete HXV voice built from granular nodes: open it to repatch any stage. Same ports as hxv.voice.' },
    nodes, edges,
  };
}

// ------------------------------------------------------------------ top-level graphs around a voice
// kind: 'granular' (subgraph instance), 'inline' (the voice's nodes in the top-level graph, for a given seed) or 'block' (hxv.voice).
export function patchGraph({ name, label, doc, values = {}, kind = 'granular', seed = 17, volts = false, hermod, params = true }) {
  const nodes = {}, edges = [];
  nodes.note = { type: 'io.note', props: { name: 'Note' }, pos: [40, 40] };
  const voiceIn = (port, from) => edges.push([from, `voice.${port}`]);
  PARAMS.forEach((p, k) => {
    const v = values[p.field] ?? DEFAULTS[p.field];
    nodes[`p_${p.field}`] = { type: 'io.param', props: { name: p.name, min: p.min, max: p.max, default: v, decimals: 0 }, pos: [200 + (k % 8) * 120, 40 + Math.floor(k / 8) * 60] };
  });
  let outRef;
  if (kind === 'block') {
    nodes.voice = { type: 'hxv.voice', props: { seed }, pos: [200, 340] };
    outRef = 'voice.out';
  } else if (kind === 'granular') {
    nodes.voice = { type: 'hxv.voice_granular', pos: [200, 340] };
    outRef = 'voice.out';
  } else {
    const g = voiceGraph(seed);
    for (const [id, n] of Object.entries(g.nodes)) {
      if (n.type === 'graph.inlet' || n.type === 'graph.outlet') continue;
      nodes[`v-${id}`] = { ...n, pos: undefined };
    }
    const rename = (r) => {
      const [id, port] = r.split('.');
      if (id.startsWith('i_')) return null;
      return `v-${id}.${port}`;
    };
    const inlets = {};
    for (const [id, n] of Object.entries(g.nodes)) if (n.type === 'graph.inlet') inlets[id] = n.props.name;
    for (const [a, b] of g.edges) {
      const [aid, aport] = a.split('.');
      const [bid, bport] = b.split('.');
      if (bid === 'o_out') { outRef = rename(a); continue; }
      if (inlets[aid]) { edges.push([`@${inlets[aid]}`, `v-${bid}.${bport}`]); continue; }
      edges.push([rename(a), `v-${bid}.${bport}`]);
    }
    // resolve the @inlet placeholders to the patch's own sources
    const src = (n) => (n === 'pitch' || n === 'gate' || n === 'velocity' || n === 'trig' ? `note.${n}` : `p_${n}.value`);
    for (const e of edges) if (e[0].startsWith('@')) e[0] = src(e[0].slice(1));
  }
  if (kind !== 'inline') {
    for (const p of PARAMS) voiceIn(p.field, `p_${p.field}.value`);
    for (const n of ['pitch', 'gate', 'velocity', 'trig']) voiceIn(n, `note.${n}`);
  }
  if (volts) {
    nodes.volts = { type: 'math.mul', values: { b: 5 }, pos: [200, 440] };
    edges.push([outRef, 'volts.a']);
    outRef = 'volts.out';
  }
  nodes.out = { type: 'io.audio_out', props: { channel: 0 }, pos: [200, 520] };
  edges.push([outRef, 'out.in']);
  const g = { format: 'fd-graph/1', name, label, doc, nodes, edges };
  if (hermod) g.targets = { hermod };
  return g;
}

function main() {
  const lib = voiceGraph(17);
  const libFile = path.join(ROOT, 'graphs', 'lib', 'hxv', 'hxv_voice.fdg.json');
  fs.mkdirSync(path.dirname(libFile), { recursive: true });
  fs.writeFileSync(libFile, formatGraph(lib));
  console.log('wrote', path.relative(ROOT, libFile));
  for (const [key, pat] of Object.entries(PATCHES)) {
    const groups = GROUP_NAMES.map((_, g) => PARAMS.filter((p) => p.group === g).map((p) => p.name));
    const g = patchGraph({
      name: `hxv_${key}`, label: pat.label, doc: `${pat.doc} Parameters follow the Hermod PARAM page: P1 OSC, P2 SUB, P3 FILTER, P4 FILT2, P5 COLOR, P6 ENV, P7 LFO, P8 MOD. Built from the granular HXV voice (open "voice" to repatch it).`,
      values: pat.p, kind: 'granular',
      hermod: { file: pat.file, name: pat.label, author: 'HermodX', outScale: 1, groups, groupNames: GROUP_NAMES, ...(pat.mono ? { mono: true } : {}), ...(pat.maxVoices ? { maxVoices: pat.maxVoices } : {}) },
    });
    const f = path.join(ROOT, 'graphs', 'examples', `hxv_${key}.fdg.json`);
    fs.writeFileSync(f, formatGraph(g));
    console.log('wrote', path.relative(ROOT, f));
  }
  // the same bass around the whole-voice block node: the quickest way to a plugin
  const bass = PATCHES.fat_bass;
  const g = patchGraph({
    name: 'hxv_block_bass', label: 'HXV Block', doc: 'The fat bass patch around the whole-voice node hxv.voice (hxv.h wrapped as one block node): the reference, and the quickest way to an HXV plugin. Use hxv_fat_bass for the same sound built from granular nodes.',
    values: bass.p, kind: 'block',
    hermod: { file: 'HXVBLK', name: 'HXV Block', author: 'HermodX', outScale: 1, groups: GROUP_NAMES.map((_, k) => PARAMS.filter((p) => p.group === k).map((p) => p.name)), groupNames: GROUP_NAMES, mono: true },
  });
  const f = path.join(ROOT, 'graphs', 'examples', 'hxv_block_bass.fdg.json');
  fs.writeFileSync(f, formatGraph(g));
  console.log('wrote', path.relative(ROOT, f));
}

// One node / edge per line, so diffs and the editor's text view stay readable.
export function formatGraph(g) {
  const head = Object.fromEntries(Object.entries(g).filter(([k]) => k !== 'nodes' && k !== 'edges'));
  const headText = JSON.stringify(head, null, 2).replace(/\n}$/, '');
  const nodes = Object.entries(g.nodes).map(([id, n]) => `    ${JSON.stringify(id)}: ${JSON.stringify(n)}`).join(',\n');
  const edges = g.edges.map((e) => `    ${JSON.stringify(e)}`).join(',\n');
  return `${headText},\n  "nodes": {\n${nodes}\n  },\n  "edges": [\n${edges}\n  ]\n}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
