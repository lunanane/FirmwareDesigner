// HXV, granular: the stages of hxv.h (fw/hermod/src/synth/hxv.h) as separate nodes. Every node's body is the
// matching section of hxv_render() / hxv_control() with the same operations in the same order, so the graph in
// graphs/lib/hxv/hxv_voice.fdg.json is bit-identical to hxv.h (test/hxv_equiv.mjs).
//
// Conventions:
//  * run (audio-rate bool, from hxv.adsr) is false while the voice is idle; stateful stages then freeze (as hxv_render
//    returns before touching anything) and filter / weight state is cleared.
//  * on is a control-rate bool: the stage's switch (hxv's flag bit). Off passes the input through (or outputs 0 for
//    stages that are sources).
//  * hxv's control step (every 48 samples = 1 ms) is the block here: the "control" methods run once per block, so the
//    block must be 48 samples for the same drift / LFO / glide time constants. hxv_control reads the envelope after the
//    block's first sample; hxv.adsr / hxv.fenv compute that first sample in their control method (begin / step).

#ifndef FD_NODES_HXV_STAGES_H_
#define FD_NODES_HXV_STAGES_H_

#include <stdint.h>
#include "fd/fd.h"
#include "third_party/hxv/hxv.h"

namespace fd {
namespace nodes {

// hxv_init(seed): the random start state of the spread phases, the LFO phase and the control RNG.
struct HxvSeed { uint32_t rng; float p2, p3, lfo_ph; };
inline HxvSeed HxvSeedState(uint32_t seed) {
  HxvSeed s;
  uint32_t r = seed * 2654435761u + 1u;
  for (int i = 0; i < 3; i++) r = r * 1664525u + 1013904223u;
  s.p2 = (float)(r >> 8) / 16777216.f;
  r = r * 1664525u + 1013904223u;
  s.p3 = (float)(r >> 8) / 16777216.f;
  r = r * 1664525u + 1013904223u;
  s.lfo_ph = (float)(r >> 8) / 16777216.f;
  s.rng = r;
  return s;
}

}  // namespace nodes
}  // namespace fd

/*@fd-node
{
  "type": "hxv.adsr",
  "label": "HXV Amp Env",
  "category": "HXV",
  "doc": "HXV's amplitude envelope: linear attack, exponential decay to sustain, exponential release, retriggered from the current level. begin() (control, once per block) handles the note-on and works out the block's first sample so the control stages can see it; tick() runs every sample. run = false while the voice is idle (stage 0), and on the sample where the release ends. Coefficients come from hxv.map_env.",
  "cpp": "fd::nodes::HxvAdsr",
  "inputs": [
    {"name":"trig","type":"trig","default":false},
    {"name":"gate","type":"bool","default":false},
    {"name":"atk_inc","type":"float","default":0.01},
    {"name":"dec_k","type":"float","default":0.999},
    {"name":"sus","type":"float","default":0.8},
    {"name":"rel_k","type":"float","default":0.999}
  ],
  "outputs": [
    {"name":"retrig","type":"bool","default":false},
    {"name":"run0","type":"bool","default":false},
    {"name":"e","type":"float","default":0},
    {"name":"run","type":"bool","default":false}
  ],
  "methods": [
    {"name":"begin","rate":"control","in":["trig","gate","atk_inc","dec_k","sus","rel_k"],"out":["retrig","run0"]},
    {"name":"tick","rate":"audio","in":["gate","atk_inc","dec_k","sus","rel_k"],"out":["e","run"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.fenv",
  "label": "HXV Filter Env",
  "category": "HXV",
  "doc": "HXV's filter decay envelope: jumps to 1 on a new note, then multiplies by fdec_k every sample. Control rate: out is the value hxv's control step sees (the block's first sample); the state is advanced over the whole block (n multiplies, the same operations as per sample).",
  "cpp": "fd::nodes::HxvFenv",
  "inputs": [
    {"name":"retrig","type":"bool","default":false},
    {"name":"run0","type":"bool","default":false},
    {"name":"fdec_k","type":"float","default":0.999}
  ],
  "outputs": [
    {"name":"out","type":"float","default":0}
  ],
  "methods": [
    {"name":"step","rate":"control","in":["retrig","run0","fdec_k"],"out":["out"],"call":"{self}.step({args}, n)"}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.drift",
  "label": "HXV Drift",
  "category": "HXV",
  "doc": "Analog drift: a smoothed random walk (about 3 Hz at the voice's 1 ms control rate), plus the per-note random filter offset (cut_rand = noise * drift_amt * 12 octaves). One RNG serves both, in hxv's order.",
  "cpp": "fd::nodes::HxvDrift<{seed}>",
  "props": {"seed":{"type":"int","default":17,"doc":"hxv_init seed: must match the voice (noise / drift / LFO start state); the instance seed (Context.seed) is added"}},
  "inputs": [
    {"name":"retrig","type":"bool","default":false},
    {"name":"run0","type":"bool","default":false},
    {"name":"drift_amt","type":"float","default":0}
  ],
  "outputs": [
    {"name":"drift","type":"float","default":0},
    {"name":"cut_rand","type":"float","default":0}
  ],
  "methods": [
    {"name":"step","rate":"control","in":["retrig","run0","drift_amt"],"out":["drift","cut_rand"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.lfo",
  "label": "HXV LFO",
  "category": "HXV",
  "doc": "Per-voice triangle LFO, -1..1, free phase (starts at a seed-dependent phase, never resets). Advances once per control step; lfo_inc is the phase step per step (hxv.map_mod).",
  "cpp": "fd::nodes::HxvLfo<{seed}>",
  "props": {"seed":{"type":"int","default":17,"doc":"hxv_init seed: must match the voice (noise / drift / LFO start state); the instance seed (Context.seed) is added"}},
  "inputs": [
    {"name":"run0","type":"bool","default":false},
    {"name":"lfo_inc","type":"float","default":0}
  ],
  "outputs": [
    {"name":"out","type":"float","default":0}
  ],
  "methods": [
    {"name":"step","rate":"control","in":["run0","lfo_inc"],"out":["out"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.glide",
  "label": "HXV Glide",
  "category": "HXV",
  "doc": "Portamento on the phase increment: one-pole per control step towards the note (glide_k = 1 jumps). A new (non-legato) note snaps to the target when glide is off or the voice never had a pitch.",
  "cpp": "fd::nodes::HxvGlide",
  "inputs": [
    {"name":"retrig","type":"bool","default":false},
    {"name":"run0","type":"bool","default":false},
    {"name":"inc","type":"float","default":0.01},
    {"name":"glide_k","type":"float","default":1}
  ],
  "outputs": [
    {"name":"out","type":"float","default":0}
  ],
  "methods": [
    {"name":"step","rate":"control","in":["retrig","run0","inc","glide_k"],"out":["out"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.filter_coef",
  "label": "HXV Filter Coefs",
  "category": "HXV",
  "doc": "Cutoff modulation and filter coefficients, once per control step: fc = 2^(cut_oct + fenv*fenv_oct*(1 - accent + accent*vel) + key_oct*key + lfo*lfo_cut + cut_rand), 20 Hz .. 13 kHz; TPT g = tan(pi fc / sr). Outputs the SVF stage 1 (a1 a2 a3, resonant k), the LP24 second stage (b1 b2 b3) and the ladder one-pole g.",
  "cpp": "fd::nodes::HxvFilterCoef",
  "inputs": [
    {"name":"cut_oct","type":"float","default":11},
    {"name":"fenv","type":"float","default":0},
    {"name":"fenv_oct","type":"float","default":0},
    {"name":"accent","type":"float","default":0},
    {"name":"vel","type":"float","default":0.8},
    {"name":"key_oct","type":"float","default":0},
    {"name":"key","type":"float","default":0},
    {"name":"lfo","type":"float","default":0},
    {"name":"lfo_cut","type":"float","default":0},
    {"name":"cut_rand","type":"float","default":0},
    {"name":"res_k","type":"float","default":1.6}
  ],
  "outputs": [
    {"name":"g","type":"float","default":0},
    {"name":"a1","type":"float","default":0},
    {"name":"a2","type":"float","default":0},
    {"name":"a3","type":"float","default":0},
    {"name":"k","type":"float","default":0},
    {"name":"b1","type":"float","default":0},
    {"name":"b2","type":"float","default":0},
    {"name":"b3","type":"float","default":0}
  ],
  "methods": [
    {"name":"coeffs","rate":"auto","in":["cut_oct","fenv","fenv_oct","accent","vel","key_oct","key","lfo","lfo_cut","cut_rand","res_k"],"out":["g","a1","a2","a3","k","b1","b2","b3"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.phase",
  "label": "HXV Master Phase",
  "category": "HXV",
  "doc": "The voice's master phase accumulator: p in 0..1, the wrap counter (the SUB flip-flops are its low bits), and r0, the polyBLEP residual of the master wrap that every edge of the oscillator shares. Frozen while the voice is idle (run = false). dt = increment per sample (<= 0.45).",
  "cpp": "fd::nodes::HxvPhase",
  "inputs": [
    {"name":"run","type":"bool","default":false},
    {"name":"dt","type":"float","default":0.01}
  ],
  "outputs": [
    {"name":"p","type":"float","default":0},
    {"name":"r0","type":"float","default":0},
    {"name":"cnt","type":"int","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["run","dt"],"out":["p","r0","cnt"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.va_core",
  "label": "HXV VA Core",
  "category": "HXV",
  "doc": "VA oscillator core: saw(p) - m * saw(p + w), polyBLEP with the shared wrap residual r0. m 0..1 blends saw -> saw+square -> square (SHAPE), w narrows the pulse. pulse = false skips the second saw (plain saw). en = false outputs 0 (PM model).",
  "cpp": "fd::nodes::HxvVaCore",
  "inputs": [
    {"name":"en","type":"bool","default":true},
    {"name":"p","type":"float","default":0},
    {"name":"r0","type":"float","default":0},
    {"name":"dt","type":"float","default":0.01},
    {"name":"m","type":"float","default":0},
    {"name":"w","type":"float","default":0.5},
    {"name":"pulse","type":"bool","default":false}
  ],
  "outputs": [
    {"name":"x","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["en","p","r0","dt","m","w","pulse"],"out":["x"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.over",
  "label": "HXV Over (sync saw)",
  "category": "HXV",
  "doc": "OVER: a saw at r x the master phase, hard-synced at the master wrap (integer r = clean harmonic, in between = sync scream), added to the signal at over_mix. Stateless: derives its phase from p. on = false passes the input through.",
  "cpp": "fd::nodes::HxvOver",
  "inputs": [
    {"name":"on","type":"bool","default":false},
    {"name":"in","type":"float","default":0},
    {"name":"p","type":"float","default":0},
    {"name":"r0","type":"float","default":0},
    {"name":"dt","type":"float","default":0.01},
    {"name":"r","type":"float","default":1},
    {"name":"over_mix","type":"float","default":0}
  ],
  "outputs": [
    {"name":"x","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["on","in","p","r0","dt","r","over_mix"],"out":["x"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.spread",
  "label": "HXV Spread (VA)",
  "category": "HXV",
  "doc": "SPREAD for the VA model: two detuned free-running saws (inc2 / inc3 phase increments, see hxv.detune) added at spread_mix. The fifth mode (SPREAD >= 85) is just different ratios from hxv.map_osc. Frozen while idle.",
  "cpp": "fd::nodes::HxvSpread<{seed}>",
  "props": {"seed":{"type":"int","default":17,"doc":"hxv_init seed: must match the voice (noise / drift / LFO start state); the instance seed (Context.seed) is added"}},
  "inputs": [
    {"name":"run","type":"bool","default":false},
    {"name":"on","type":"bool","default":false},
    {"name":"in","type":"float","default":0},
    {"name":"inc2","type":"float","default":0.01},
    {"name":"inc3","type":"float","default":0.01},
    {"name":"spread_mix","type":"float","default":0}
  ],
  "outputs": [
    {"name":"x","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["run","on","in","inc2","inc3","spread_mix"],"out":["x"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.pm_core",
  "label": "HXV PM Core",
  "category": "HXV",
  "doc": "PM oscillator: a sine carrier at the master phase, phase-modulated by a sine modulator at over_r x pitch (free phase) with self-feedback (GRIT) and index mod_idx. spread: a detuned second carrier (inc2) on the same modulator. en = false outputs 0 (VA model). Frozen while idle.",
  "cpp": "fd::nodes::HxvPmCore<{seed}>",
  "props": {"seed":{"type":"int","default":17,"doc":"hxv_init seed: must match the voice (noise / drift / LFO start state); the instance seed (Context.seed) is added"}},
  "inputs": [
    {"name":"run","type":"bool","default":false},
    {"name":"en","type":"bool","default":false},
    {"name":"p","type":"float","default":0},
    {"name":"dt","type":"float","default":0.01},
    {"name":"over_r","type":"float","default":1},
    {"name":"grit_fb","type":"float","default":0},
    {"name":"mod_idx","type":"float","default":0},
    {"name":"spread","type":"bool","default":false},
    {"name":"spread_mix","type":"float","default":0},
    {"name":"inc2","type":"float","default":0.01}
  ],
  "outputs": [
    {"name":"x","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["run","en","p","dt","over_r","grit_fb","mod_idx","spread","spread_mix","inc2"],"out":["x"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.dc",
  "label": "HXV DC Block",
  "category": "HXV",
  "doc": "The 8 Hz DC blocker HXV puts after PM and after a synced (OVER) VA signal. on = false passes the input through.",
  "cpp": "fd::nodes::HxvDc",
  "inputs": [
    {"name":"run","type":"bool","default":false},
    {"name":"on","type":"bool","default":false},
    {"name":"in","type":"float","default":0}
  ],
  "outputs": [
    {"name":"x","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["run","on","in"],"out":["x"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.sub",
  "label": "HXV Sub",
  "category": "HXV",
  "doc": "SUB: -1, -2, -3 octaves built from the master phase and its wrap counter (bits 0..2 of cnt are the flip-flops), so it is nearly free. saw = false: square subs with polyBLEP on their edges; true: octave-down saws (Moog style). l0..l2 are the three levels (hxv.map_osc stacks them with one knob).",
  "cpp": "fd::nodes::HxvSub",
  "inputs": [
    {"name":"on","type":"bool","default":false},
    {"name":"saw","type":"bool","default":false},
    {"name":"in","type":"float","default":0},
    {"name":"p","type":"float","default":0},
    {"name":"r0","type":"float","default":0},
    {"name":"cnt","type":"int","default":0},
    {"name":"l0","type":"float","default":0},
    {"name":"l1","type":"float","default":0},
    {"name":"l2","type":"float","default":0}
  ],
  "outputs": [
    {"name":"x","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["on","saw","in","p","r0","cnt","l0","l1","l2"],"out":["x"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.grit",
  "label": "HXV Grit",
  "category": "HXV",
  "doc": "GRIT: the amplitude is shaken by white noise (am) and a raw noise layer (nz) is added. on = false passes through. (In PM, GRIT also feeds the modulator: grit_fb.)",
  "cpp": "fd::nodes::HxvGrit<{seed}>",
  "props": {"seed":{"type":"int","default":17,"doc":"hxv_init seed: must match the voice (noise / drift / LFO start state); the instance seed (Context.seed) is added"}},
  "inputs": [
    {"name":"run","type":"bool","default":false},
    {"name":"on","type":"bool","default":false},
    {"name":"in","type":"float","default":0},
    {"name":"am","type":"float","default":0},
    {"name":"nz","type":"float","default":0}
  ],
  "outputs": [
    {"name":"x","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["run","on","in","am","nz"],"out":["x"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.fold",
  "label": "HXV Fold",
  "category": "HXV",
  "doc": "Triangle wavefolder: gain fold_g, folds at +-1. on = false passes through.",
  "cpp": "fd::nodes::HxvFold",
  "inputs": [
    {"name":"on","type":"bool","default":false},
    {"name":"in","type":"float","default":0},
    {"name":"fold_g","type":"float","default":1}
  ],
  "outputs": [
    {"name":"x","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["on","in","fold_g"],"out":["x"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.drive",
  "label": "HXV Drive",
  "category": "HXV",
  "doc": "DRIVE: cubic soft clip after gain drive_g; with hard = true (DRIVE above 60) it blends into a hard clip by drive_hard (fuzz); make-up drive_mk. on = false passes through.",
  "cpp": "fd::nodes::HxvDrive",
  "inputs": [
    {"name":"on","type":"bool","default":false},
    {"name":"hard","type":"bool","default":false},
    {"name":"in","type":"float","default":0},
    {"name":"drive_g","type":"float","default":1},
    {"name":"drive_mk","type":"float","default":1},
    {"name":"drive_hard","type":"float","default":0}
  ],
  "outputs": [
    {"name":"x","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["on","hard","in","drive_g","drive_mk","drive_hard"],"out":["x"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.svf",
  "label": "HXV SVF",
  "category": "HXV",
  "doc": "HXV's TPT state-variable filter: stage 1 resonant (a1 a2 a3, k from hxv.filter_coef), LP24 adds a second Butterworth stage (b1 b2 b3). ftype: 0 LP12, 1 LP24, 2 BP, 3 HP. on = false (LADDER selected) outputs 0 and leaves the state alone; run = false clears the state (end of the release).",
  "cpp": "fd::nodes::HxvSvf",
  "inputs": [
    {"name":"run","type":"bool","default":false},
    {"name":"on","type":"bool","default":true},
    {"name":"ftype","type":"int","default":0},
    {"name":"in","type":"float","default":0},
    {"name":"a1","type":"float","default":1},
    {"name":"a2","type":"float","default":0},
    {"name":"a3","type":"float","default":0},
    {"name":"k","type":"float","default":1},
    {"name":"b1","type":"float","default":1},
    {"name":"b2","type":"float","default":0},
    {"name":"b3","type":"float","default":0}
  ],
  "outputs": [
    {"name":"y","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["run","on","ftype","in","a1","a2","a3","k","b1","b2","b3"],"out":["y"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.ladder",
  "label": "HXV Ladder",
  "category": "HXV",
  "doc": "HXV's LADDER filter: four TPT one-poles (g from hxv.filter_coef) with unit-delay resonance feedback (lad_k, up to self-oscillation) and a saturating input. on = false outputs 0 and leaves the state alone; run = false clears it.",
  "cpp": "fd::nodes::HxvLadder",
  "inputs": [
    {"name":"run","type":"bool","default":false},
    {"name":"on","type":"bool","default":false},
    {"name":"in","type":"float","default":0},
    {"name":"g","type":"float","default":0.1},
    {"name":"lad_k","type":"float","default":0},
    {"name":"lad_mk","type":"float","default":1}
  ],
  "outputs": [
    {"name":"y","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["run","on","in","g","lad_k","lad_mk"],"out":["y"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.weight",
  "label": "HXV Weight",
  "category": "HXV",
  "doc": "WEIGHT: saturates the filtered signal asymmetrically (soft clip of in*g + b), keeps only the harmonics it generates (band 150 Hz .. 2.2 kHz, two one-poles) and adds them back at mix: the missing-fundamental trick that keeps a bass present on small speakers. on = false passes through; run = false clears the state.",
  "cpp": "fd::nodes::HxvWeight",
  "inputs": [
    {"name":"run","type":"bool","default":false},
    {"name":"on","type":"bool","default":false},
    {"name":"in","type":"float","default":0},
    {"name":"g","type":"float","default":4},
    {"name":"b","type":"float","default":0.25},
    {"name":"mix","type":"float","default":0},
    {"name":"lpk","type":"float","default":0.1},
    {"name":"hp","type":"float","default":0.03}
  ],
  "outputs": [
    {"name":"y","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["run","on","in","g","b","mix","lpk","hp"],"out":["y"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.crush",
  "label": "HXV Crush",
  "category": "HXV",
  "doc": "CRUSH: sample-rate reduction (hold, step = 1/hold length), then bit reduction (q = levels, iq = 1/q) when bits = true. on = false passes through.",
  "cpp": "fd::nodes::HxvCrush",
  "inputs": [
    {"name":"run","type":"bool","default":false},
    {"name":"on","type":"bool","default":false},
    {"name":"bits","type":"bool","default":false},
    {"name":"in","type":"float","default":0},
    {"name":"step","type":"float","default":1},
    {"name":"q","type":"float","default":0},
    {"name":"iq","type":"float","default":0}
  ],
  "outputs": [
    {"name":"y","type":"float","default":0}
  ],
  "methods": [
    {"name":"tick","rate":"audio","in":["run","on","bits","in","step","q","iq"],"out":["y"]}
  ]
}
@*/

namespace fd {
namespace nodes {

struct HxvAdsr {
  float env, e0;
  uint8_t stage;
  bool run0_, have0;
  void init(const Context&) { env = 0.0f; e0 = 0.0f; stage = 0; run0_ = false; have0 = false; }
  // hxv_render()'s envelope section for one sample; false = the voice is idle (no output, nothing else advances).
  FD_INLINE bool step(bool gate, float atk_inc, float dec_k, float sus, float rel_k, float& e_out) {
    if (stage == 0) { e_out = 0.f; return false; }
    float e = env;
    if (!gate && stage < 3) stage = 3;
    switch (stage) {
    case 1: e += atk_inc; if (e >= 1.f) { e = 1.f; stage = 2; } break;
    case 2: e = sus + (e - sus) * dec_k; break;
    default: e *= rel_k; if (e < 0.0001f) { stage = 0; e_out = 0.f; return false; } break;   // env keeps its last value, as in hxv
    }
    env = e;
    e_out = e;
    return true;
  }
  FD_INLINE void begin(bool trig, bool gate, float atk_inc, float dec_k, float sus, float rel_k, bool& retrig, bool& run0) {
    retrig = trig;
    if (trig) stage = 1;                       // io.note only fires trig for a non-legato note-on
    run0_ = step(gate, atk_inc, dec_k, sus, rel_k, e0);
    have0 = true;
    run0 = run0_;
  }
  FD_INLINE void tick(bool gate, float atk_inc, float dec_k, float sus, float rel_k, float& e, bool& run) {
    if (have0) { have0 = false; e = e0; run = run0_; }
    else run = step(gate, atk_inc, dec_k, sus, rel_k, e);
  }
};

struct HxvFenv {
  float fenv;
  void init(const Context&) { fenv = 0.0f; }
  FD_INLINE void step(bool retrig, bool run0, float fdec_k, float& out, int n) {
    if (retrig) fenv = 1.f;
    if (run0) {
      fenv *= fdec_k;
      out = fenv;
      for (int i = 1; i < n; ++i) fenv *= fdec_k;
    } else {
      out = fenv;
    }
  }
};

template <int Seed>
struct HxvDrift {
  uint32_t rng;
  float drift, cut_rand;
  void init(const Context& c) { rng = HxvSeedState((uint32_t)Seed + c.seed).rng; drift = 0.0f; cut_rand = 0.0f; }
  FD_INLINE void step(bool retrig, bool run0, float drift_amt, float& o_drift, float& o_cut_rand) {
    if (retrig) {
      rng = rng * 1664525u + 1013904223u;
      cut_rand = (float)(int32_t)rng * (1.f / 2147483648.f) * drift_amt * 12.f;
    }
    if (run0) {
      rng = rng * 1664525u + 1013904223u;
      float n = (float)(int32_t)rng * (1.f / 2147483648.f);
      drift += (n - drift) * 0.02f;
    }
    o_drift = drift;
    o_cut_rand = cut_rand;
  }
};

template <int Seed>
struct HxvLfo {
  float ph, lfo;
  void init(const Context& c) { ph = HxvSeedState((uint32_t)Seed + c.seed).lfo_ph; lfo = 0.0f; }
  FD_INLINE void step(bool run0, float lfo_inc, float& out) {
    if (run0) {
      ph += lfo_inc; if (ph >= 1.f) ph -= 1.f;
      lfo = 1.f - 4.f * (ph < 0.5f ? 0.5f - ph : ph - 0.5f);
    }
    out = lfo;
  }
};

struct HxvGlide {
  float cur;
  void init(const Context&) { cur = 0.0f; }
  FD_INLINE void step(bool retrig, bool run0, float inc, float glide_k, float& out) {
    if (retrig && (glide_k >= 1.f || cur == 0.f)) cur = inc;
    if (run0) cur += (inc - cur) * glide_k;
    out = cur;
  }
};

struct HxvFilterCoef {
  float sr;
  void init(const Context& c) { sr = c.sampleRate; }
  FD_INLINE void coeffs(float cut_oct, float fenv, float fenv_oct, float accent, float vel, float key_oct, float key,
                        float lfo, float lfo_cut, float cut_rand, float res_k,
                        float& o_g, float& o_a1, float& o_a2, float& o_a3, float& o_k, float& o_b1, float& o_b2, float& o_b3) {
    float fc = hxv_exp2(cut_oct + fenv * fenv_oct * (1.f - accent + accent * vel) + key_oct * key + lfo * lfo_cut + cut_rand);
    if (fc > 16000.f) fc = 16000.f;          // hxv.h: the 16 kHz the cutoff knob promises (48 kHz rate)
    if (fc < 20.f) fc = 20.f;
    float g = hxv_tan(3.14159265f * fc / sr);
    o_g = g / (1.f + g);
    float a1 = 1.f / (1.f + g * (g + res_k));
    o_a1 = a1; o_a2 = g * a1; o_a3 = g * g * a1; o_k = res_k;
    float b1 = 1.f / (1.f + g * (g + 1.4142f));
    o_b1 = b1; o_b2 = g * b1; o_b3 = g * g * b1;
  }
};

struct HxvPhase {
  float p;
  uint32_t cnt;
  void init(const Context&) { p = 0.0f; cnt = 0; }
  FD_INLINE void tick(bool run, float dt, float& p_out, float& r0, int& cnt_out) {
    if (run) {
      float q = p + dt;
      if (q >= 1.f) { q -= 1.f; cnt++; }
      p = q;
    }
    p_out = p;
    r0 = hxv_blep(p, dt);
    cnt_out = (int)cnt;
  }
};

struct HxvVaCore {
  void init(const Context&) {}
  FD_INLINE void tick(bool en, float p, float r0, float dt, float m, float w, bool pulse, float& out) {
    if (!en) { out = 0.f; return; }
    float x = 2.f * p - 1.f - r0;
    if (pulse) { float q = p + w; if (q >= 1.f) q -= 1.f; x -= m * hxv_saw(q, dt); }
    out = x;
  }
};

struct HxvOver {
  void init(const Context&) {}
  FD_INLINE void tick(bool on, float in, float p, float r0, float dt, float r, float over_mix, float& out) {
    float x = in;
    if (on) {
      float rr = r;
      float sp = hxv_frac(p * rr), sdt = dt * rr;
      float o = 2.f * sp - 1.f;
      if (sdt < 0.45f) o -= hxv_blep(sp, sdt);
      o -= hxv_frac(rr) * r0;
      x += over_mix * o;
    }
    out = x;
  }
};

template <int Seed>
struct HxvSpread {
  float p2, p3;
  void init(const Context& c) { HxvSeed s = HxvSeedState((uint32_t)Seed + c.seed); p2 = s.p2; p3 = s.p3; }
  FD_INLINE void tick(bool run, bool on, float in, float inc2, float inc3, float spread_mix, float& out) {
    float x = in;
    if (on && run) {
      float q2 = p2 + inc2; if (q2 >= 1.f) q2 -= 1.f; p2 = q2;
      float q3 = p3 + inc3; if (q3 >= 1.f) q3 -= 1.f; p3 = q3;
      x += spread_mix * (hxv_saw(q2, inc2) + hxv_saw(q3, inc3));
    }
    out = x;
  }
};

template <int Seed>
struct HxvPmCore {
  float pm, mfb, p2;
  void init(const Context& c) { pm = 0.0f; mfb = 0.0f; p2 = HxvSeedState((uint32_t)Seed + c.seed).p2; }
  FD_INLINE void tick(bool run, bool en, float p, float dt, float over_r, float grit_fb, float mod_idx, bool spread,
                      float spread_mix, float inc2, float& out) {
    if (!(en && run)) { out = 0.f; return; }
    float q = pm + dt * over_r; if (q >= 1.f) q -= (float)(int)q; pm = q;
    float m = hxv_sin01(hxv_frac(q + mfb * grit_fb + 4.f));
    mfb = m;
    float mod = m * mod_idx;
    float ph = hxv_frac(p + mod + 4.f);
    float x = hxv_sin01(ph);
    if (spread) {
      float q2 = p2 + inc2; if (q2 >= 1.f) q2 -= 1.f; p2 = q2;
      x += spread_mix * hxv_sin01(hxv_frac(q2 + mod + 4.f));
    }
    out = x;
  }
};

struct HxvDc {
  float dc_x, dc_y;
  void init(const Context&) { dc_x = 0.0f; dc_y = 0.0f; }
  FD_INLINE void tick(bool run, bool on, float in, float& out) {
    float x = in;
    if (on && run) {
      float dcx = x;
      x = dcx - dc_x + 0.9984f * dc_y; dc_x = dcx; dc_y = x;
    }
    out = x;
  }
};

struct HxvSub {
  void init(const Context&) {}
  FD_INLINE void tick(bool on, bool saw, float in, float p, float r0, int cnt, float l0, float l1, float l2, float& out) {
    float x = in;
    if (on) {
      const float sub_l[3] = {l0, l1, l2};
      uint32_t k = (uint32_t)cnt;
      if (saw) {
        float sum = 0.f, h = 0.f;
        for (int i = 0; i < 3; i++) {
          uint32_t msk = (2u << i) - 1u;
          float l = sub_l[i];
          sum += l * ((p + (float)(k & msk)) * (2.f / (float)(msk + 1u)) - 1.f);
          if (r0 != 0.f && ((p < 0.5f ? k : k + 1u) & msk) == 0u) h += l;
        }
        x += sum - h * r0;
      } else {
        x += sub_l[0] * (float)(1 - (int)(k << 1 & 2u)) + sub_l[1] * (float)(1 - (int)(k & 2u))
           + sub_l[2] * (float)(1 - (int)(k >> 1 & 2u));
        if (r0 != 0.f) {
          uint32_t a = p < 0.5f ? k - 1u : k, b = a + 1u;
          float h = 0.f;
          for (int i = 0; i < 3; i++) h += sub_l[i] * (float)((int)(a >> i & 1u) - (int)(b >> i & 1u)) * 2.f;
          x += 0.5f * h * r0;
        }
      }
    }
    out = x;
  }
};

template <int Seed>
struct HxvGrit {
  uint32_t state;
  void init(const Context& c) { state = ((uint32_t)Seed + c.seed) * 747796405u + 2891336453u; }
  FD_INLINE void tick(bool run, bool on, float in, float am, float nz, float& out) {
    float x = in;
    if (on && run) {
      state = state * 1664525u + 1013904223u;
      float n = (float)(int32_t)state * (1.f / 2147483648.f);
      x = x * (1.f + am * n) + nz * n;
    }
    out = x;
  }
};

struct HxvFold {
  void init(const Context&) {}
  FD_INLINE void tick(bool on, float in, float fold_g, float& out) {
    float x = in;
    if (on) {
      float t = hxv_frac(x * fold_g * 0.25f + 64.25f);
      x = 1.f - 4.f * (t < 0.5f ? 0.5f - t : t - 0.5f);
    }
    out = x;
  }
};

struct HxvDrive {
  void init(const Context&) {}
  FD_INLINE void tick(bool on, bool hard, float in, float drive_g, float drive_mk, float drive_hard, float& out) {
    float x = in;
    if (on) {
      float d = x * drive_g, y = hxv_soft(d);
      if (hard) {
        float h = d * 1.6f; h = h > 1.f ? 1.f : h < -1.f ? -1.f : h;
        y += drive_hard * (h - y);
      }
      x = y * drive_mk;
    }
    out = x;
  }
};

struct HxvSvf {
  float ic1, ic2, ic3, ic4;
  void init(const Context&) { ic1 = ic2 = ic3 = ic4 = 0.0f; }
  FD_INLINE void tick(bool run, bool on, int ftype, float x, float a1, float a2, float a3, float k,
                      float b1, float b2, float b3, float& out) {
    if (!run) { ic1 = ic2 = ic3 = ic4 = 0.f; out = 0.f; return; }
    if (!on) { out = 0.f; return; }
    float y;
    float v3 = x - ic2;
    float v1 = a1 * ic1 + a2 * v3;
    float v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2.f * v1 - ic1;
    ic2 = 2.f * v2 - ic2;
    switch (ftype) {
    case HXF_LP24: {
      float w3 = v2 - ic4;
      float w1 = b1 * ic3 + b2 * w3;
      float w2 = ic4 + b2 * ic3 + b3 * w3;
      ic3 = 2.f * w1 - ic3;
      ic4 = 2.f * w2 - ic4;
      y = w2; break; }
    case HXF_BP: y = v1 * k; break;
    case HXF_HP: y = x - k * v1 - v2; break;
    default: y = v2; break;
    }
    out = y;
  }
};

struct HxvLadder {
  float ic1, ic2, ic3, ic4, dc_l;
  void init(const Context&) { ic1 = ic2 = ic3 = ic4 = dc_l = 0.0f; }
  FD_INLINE void tick(bool run, bool on, float x, float G, float lad_k, float lad_mk, float& out) {
    if (!run) { ic1 = ic2 = ic3 = ic4 = dc_l = 0.f; out = 0.f; return; }
    if (!on) { out = 0.f; return; }
    float u = hxv_soft(x - lad_k * ic4 * 0.9f);
    float t = (u - ic1) * G; float y1 = t + ic1; ic1 = y1 + t;
    t = (y1 - ic2) * G; float y2 = t + ic2; ic2 = y2 + t;
    t = (y2 - ic3) * G; float y3 = t + ic3; ic3 = y3 + t;
    t = (y3 - dc_l) * G; float y4 = t + dc_l; dc_l = y4 + t;
    ic4 = y4;
    out = y4 * lad_mk;
  }
};

struct HxvWeight {
  float lp, hs;
  void init(const Context&) { lp = hs = 0.0f; }
  FD_INLINE void tick(bool run, bool on, float in, float g, float b, float mix, float lpk, float hp, float& out) {
    if (!run) { lp = hs = 0.f; out = in; return; }
    float y = in;
    if (on) {
      float h = hxv_soft(y * g + b);
      lp += (h - lp) * lpk;
      hs += (lp - hs) * hp;
      y += mix * (lp - hs);
    }
    out = y;
  }
};

struct HxvCrush {
  float acc, hold;
  void init(const Context&) { acc = 0.0f; hold = 0.0f; }
  FD_INLINE void tick(bool run, bool on, bool bits, float in, float step, float q, float iq, float& out) {
    float y = in;
    if (on && run) {
      acc += step;
      if (acc >= 1.f) { acc -= 1.f; hold = y; }
      y = hold;
      if (bits) { float t = y * q; y = (float)(int)(t + (t >= 0.f ? 0.5f : -0.5f)) * iq; }
    }
    out = y;
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_HXV_STAGES_H_
