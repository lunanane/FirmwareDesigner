// HXV parameter mapping (fw/hermod/src/synth/hxv.c hxv_coefs) as nodes: 0..99 knobs -> the coefficients the
// stage nodes of hxv_stages.h take. One node per knob group; each recomputes only when one of its inputs changed
// (the powf / expf calls are slow, hxv runs them in the main loop, not per sample). Float inputs are rounded to
// integers first, like hxv's uint8 fields. Formulas and operand order are copied from hxv.c.

#ifndef FD_NODES_HXV_MAP_H_
#define FD_NODES_HXV_MAP_H_

#include <math.h>
#include <string.h>
#include "fd/fd.h"
#include "third_party/hxv/hxv.h"

namespace fd {
namespace nodes {

inline int HxvU8(float x) { int i = (int)(x + 0.5f); return i < 0 ? 0 : i > 255 ? 255 : i; }
inline float HxvPct(float x) { int v = (int)(x + 0.5f); return (float)(v < 0 ? 0 : v > 99 ? 99 : v) / 99.f; }
inline float HxvT60(float s, float rate) { return expf(-6.9078f / (s * rate)); }
inline float HxvClamp01(float x) { return x < 0.f ? 0.f : x > 1.f ? 1.f : x; }

// Change detector for a node's inputs.
template <int N>
struct HxvKey {
  float k[N];
  bool valid;
  bool changed(const float* in) {
    if (valid) { bool same = true; for (int i = 0; i < N; ++i) if (k[i] != in[i]) { same = false; break; } if (same) return false; }
    memcpy(k, in, sizeof k);
    valid = true;
    return true;
  }
};

}  // namespace nodes
}  // namespace fd

/*@fd-node
{
  "type": "hxv.map_env",
  "label": "HXV Map Env",
  "category": "HXV",
  "doc": "ATTACK / DECAY / SUSTAIN / RELEASE (0..99) -> hxv.adsr coefficients: attack 1 ms .. 3 s (linear), decay / release 10 ms .. 4 s to -60 dB. Recomputed only when an input changes (powf / expf are slow).",
  "cpp": "fd::nodes::HxvMapEnv",
  "inputs": [
    {"name":"attack","type":"float","default":0},
    {"name":"decay","type":"float","default":50},
    {"name":"sustain","type":"float","default":80},
    {"name":"release","type":"float","default":30}
  ],
  "outputs": [
    {"name":"atk_inc","type":"float","default":0},
    {"name":"dec_k","type":"float","default":0},
    {"name":"sus","type":"float","default":0},
    {"name":"rel_k","type":"float","default":0}
  ],
  "methods": [
    {"name":"map","rate":"auto","in":["attack","decay","sustain","release"],"out":["atk_inc","dec_k","sus","rel_k"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.map_glide",
  "label": "HXV Map Glide",
  "category": "HXV",
  "doc": "GLIDE (0..99) -> glide_k per control step: 0 = off (k = 1), otherwise 2 ms .. 1 s to -60 dB. period = samples per control step (hxv: 48 = 1 ms at 48 kHz, so make the block size 48).",
  "cpp": "fd::nodes::HxvMapGlide",
  "inputs": [
    {"name":"glide","type":"float","default":0},
    {"name":"period","type":"float","default":48}
  ],
  "outputs": [
    {"name":"glide_k","type":"float","default":0}
  ],
  "methods": [
    {"name":"map","rate":"auto","in":["glide","period"],"out":["glide_k"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.map_mod",
  "label": "HXV Map Mod",
  "category": "HXV",
  "doc": "ENV>PITCH and the LFO block (RATE, >PITCH, >SHAPE, >CUT, all 0..99) -> coefficients: env_pitch up to +4 octaves at the envelope peak; lfo_inc 0.05 .. 30 Hz as phase per control step (period samples); lfo_pitch +-1 semitone, lfo_shape (PWM) up to 0.5, lfo_cut +-3 octaves.",
  "cpp": "fd::nodes::HxvMapMod",
  "inputs": [
    {"name":"env_pitch","type":"float","default":0},
    {"name":"lfo_rate","type":"float","default":40},
    {"name":"lfo_pitch","type":"float","default":0},
    {"name":"lfo_shape","type":"float","default":0},
    {"name":"lfo_cut","type":"float","default":0},
    {"name":"period","type":"float","default":48}
  ],
  "outputs": [
    {"name":"env_pitch_c","type":"float","default":0},
    {"name":"lfo_inc","type":"float","default":0},
    {"name":"lfo_pitch_c","type":"float","default":0},
    {"name":"lfo_shape_c","type":"float","default":0},
    {"name":"lfo_cut_c","type":"float","default":0}
  ],
  "methods": [
    {"name":"map","rate":"auto","in":["env_pitch","lfo_rate","lfo_pitch","lfo_shape","lfo_cut","period"],"out":["env_pitch_c","lfo_inc","lfo_pitch_c","lfo_shape_c","lfo_cut_c"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.map_filter",
  "label": "HXV Map Filter",
  "category": "HXV",
  "doc": "CUTOFF / RESO / FENV / FDEC / ACCENT / KEYTRK / TYPE (0..99; TYPE 0 LP12, 1 LP24, 2 BP, 3 HP, 4 LADDER) -> filter coefficients: cut_oct = 5 + 9*cutoff (32 Hz .. 16 kHz, as octaves above 1 Hz), fenv_oct up to 7 octaves, fdec_k 5 ms .. 2 s, res_k = 2 - 1.98*reso, ladder feedback lad_k. svf_on / lad_on select the two filter nodes.",
  "cpp": "fd::nodes::HxvMapFilter",
  "inputs": [
    {"name":"cutoff","type":"float","default":60},
    {"name":"reso","type":"float","default":20},
    {"name":"fenv","type":"float","default":0},
    {"name":"fdecay","type":"float","default":40},
    {"name":"accent","type":"float","default":50},
    {"name":"keytrk","type":"float","default":50},
    {"name":"ftype","type":"float","default":0}
  ],
  "outputs": [
    {"name":"ftype_c","type":"int","default":0},
    {"name":"cut_oct","type":"float","default":0},
    {"name":"fenv_oct","type":"float","default":0},
    {"name":"fdec_k","type":"float","default":0},
    {"name":"res_k","type":"float","default":0},
    {"name":"lad_k","type":"float","default":0},
    {"name":"lad_mk","type":"float","default":0},
    {"name":"accent_c","type":"float","default":0},
    {"name":"key","type":"float","default":0},
    {"name":"svf_on","type":"bool","default":false},
    {"name":"lad_on","type":"bool","default":false}
  ],
  "methods": [
    {"name":"map","rate":"auto","in":["cutoff","reso","fenv","fdecay","accent","keytrk","ftype"],"out":["ftype_c","cut_oct","fenv_oct","fdec_k","res_k","lad_k","lad_mk","accent_c","key","svf_on","lad_on"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.map_osc",
  "label": "HXV Map Osc",
  "category": "HXV",
  "doc": "The oscillator block (MODEL, SHAPE, OVER, SPREAD, SUB, SUBWAVE, DRIFT, ENV>OVER, plus the LFO>SHAPE param for the pulse flag; all 0..99) -> coefficients and stage switches. VA: over_r 1x .. 8x; PM: over_r snaps to musical ratios 0.5 .. 8 (60 % of each step) and glides through inharmonic metal. SPREAD: +-60 cents, at 85 and above the third oscillator jumps to a fifth. Sub levels stack -1, -2, -3 octaves with one knob. The *_on outputs fold in the model (va_over = VA and OVER used, ...) so each stage node needs just one switch. norm is the 1/sum-of-levels normalisation.",
  "cpp": "fd::nodes::HxvMapOsc",
  "inputs": [
    {"name":"model","type":"float","default":0},
    {"name":"shape","type":"float","default":0},
    {"name":"over","type":"float","default":0},
    {"name":"spread","type":"float","default":0},
    {"name":"sub","type":"float","default":0},
    {"name":"subwave","type":"float","default":0},
    {"name":"drift","type":"float","default":25},
    {"name":"env_over","type":"float","default":0},
    {"name":"lfo_shape","type":"float","default":0}
  ],
  "outputs": [
    {"name":"va","type":"bool","default":false},
    {"name":"pm","type":"bool","default":false},
    {"name":"shape_c","type":"float","default":0},
    {"name":"over_r","type":"float","default":0},
    {"name":"over_mix","type":"float","default":0},
    {"name":"spread_r2","type":"float","default":0},
    {"name":"spread_r3","type":"float","default":0},
    {"name":"spread_mix","type":"float","default":0},
    {"name":"sub_l0","type":"float","default":0},
    {"name":"sub_l1","type":"float","default":0},
    {"name":"sub_l2","type":"float","default":0},
    {"name":"sub_saw","type":"bool","default":false},
    {"name":"drift_amt","type":"float","default":0},
    {"name":"norm","type":"float","default":0},
    {"name":"env_over_c","type":"float","default":0},
    {"name":"pulse_on","type":"bool","default":false},
    {"name":"over_on","type":"bool","default":false},
    {"name":"spread_va","type":"bool","default":false},
    {"name":"spread_pm","type":"bool","default":false},
    {"name":"sub_on","type":"bool","default":false},
    {"name":"dc_on","type":"bool","default":false}
  ],
  "methods": [
    {"name":"map","rate":"auto","in":["model","shape","over","spread","sub","subwave","drift","env_over","lfo_shape"],"out":["va","pm","shape_c","over_r","over_mix","spread_r2","spread_r3","spread_mix","sub_l0","sub_l1","sub_l2","sub_saw","drift_amt","norm","env_over_c","pulse_on","over_on","spread_va","spread_pm","sub_on","dc_on"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.map_color",
  "label": "HXV Map Color",
  "category": "HXV",
  "doc": "FOLD / DRIVE / CRUSH / GRIT (0..99) -> coefficients and stage switches. FOLD gain 1..7; DRIVE gain 1..16 with make-up, above 60 it blends into a hard clip; CRUSH holds 1..41 samples, above 50 it also reduces to 8 .. 3 bits; GRIT: amplitude noise 0.9, noise layer 0.6, PM modulator feedback 0.9.",
  "cpp": "fd::nodes::HxvMapColor",
  "inputs": [
    {"name":"fold","type":"float","default":0},
    {"name":"drive","type":"float","default":0},
    {"name":"crush","type":"float","default":0},
    {"name":"grit","type":"float","default":0}
  ],
  "outputs": [
    {"name":"fold_g","type":"float","default":0},
    {"name":"fold_on","type":"bool","default":false},
    {"name":"drive_g","type":"float","default":0},
    {"name":"drive_mk","type":"float","default":0},
    {"name":"drive_hard","type":"float","default":0},
    {"name":"drive_on","type":"bool","default":false},
    {"name":"hard_on","type":"bool","default":false},
    {"name":"crush_step","type":"float","default":0},
    {"name":"crush_q","type":"float","default":0},
    {"name":"crush_iq","type":"float","default":0},
    {"name":"crush_on","type":"bool","default":false},
    {"name":"bits_on","type":"bool","default":false},
    {"name":"grit_am","type":"float","default":0},
    {"name":"grit_nz","type":"float","default":0},
    {"name":"grit_fb","type":"float","default":0},
    {"name":"grit_on","type":"bool","default":false}
  ],
  "methods": [
    {"name":"map","rate":"auto","in":["fold","drive","crush","grit"],"out":["fold_g","fold_on","drive_g","drive_mk","drive_hard","drive_on","hard_on","crush_step","crush_q","crush_iq","crush_on","bits_on","grit_am","grit_nz","grit_fb","grit_on"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.map_weight",
  "label": "HXV Map Weight",
  "category": "HXV",
  "doc": "WEIGHT (0..99) -> hxv.weight coefficients: drive 4 .. 24, bias 0.25, mix up to 0.5, band 150 Hz .. 2.2 kHz.",
  "cpp": "fd::nodes::HxvMapWeight",
  "inputs": [
    {"name":"weight","type":"float","default":0}
  ],
  "outputs": [
    {"name":"wt_g","type":"float","default":0},
    {"name":"wt_b","type":"float","default":0},
    {"name":"wt_mix","type":"float","default":0},
    {"name":"wt_lpk","type":"float","default":0},
    {"name":"wt_hp","type":"float","default":0},
    {"name":"wt_on","type":"bool","default":false}
  ],
  "methods": [
    {"name":"map","rate":"auto","in":["weight"],"out":["wt_g","wt_b","wt_mix","wt_lpk","wt_hp","wt_on"]}
  ]
}
@*/

/*@fd-node
{
  "type": "hxv.map_amp",
  "label": "HXV Map Level",
  "category": "HXV",
  "doc": "LEVEL (0..99) -> amp = level^2.",
  "cpp": "fd::nodes::HxvMapAmp",
  "inputs": [
    {"name":"level","type":"float","default":80}
  ],
  "outputs": [
    {"name":"amp","type":"float","default":0}
  ],
  "methods": [
    {"name":"map","rate":"auto","in":["level"],"out":["amp"]}
  ]
}
@*/

namespace fd {
namespace nodes {

struct HxvMapEnv {
  float sr; HxvKey<4> key; float o[4];
  void init(const Context& c) { sr = c.sampleRate; key.valid = false; o[0] = o[1] = o[2] = o[3] = 0.f; }
  FD_INLINE void map(float attack, float decay, float sustain, float release, float& atk_inc, float& dec_k, float& sus, float& rel_k) {
    const float in[4] = {attack, decay, sustain, release};
    if (key.changed(in)) {
      o[0] = 1.f / (0.001f * powf(3000.f, HxvPct(attack)) * sr);
      o[1] = HxvT60(0.01f * powf(400.f, HxvPct(decay)), sr);
      o[3] = HxvT60(0.01f * powf(400.f, HxvPct(release)), sr);
      o[2] = HxvPct(sustain);
    }
    atk_inc = o[0]; dec_k = o[1]; sus = o[2]; rel_k = o[3];
  }
};

struct HxvMapGlide {
  float sr; HxvKey<2> key; float o;
  void init(const Context& c) { sr = c.sampleRate; key.valid = false; o = 1.f; }
  FD_INLINE void map(float glide, float period, float& glide_k) {
    const float in[2] = {glide, period};
    if (key.changed(in)) o = HxvU8(glide) ? 1.f - HxvT60(0.002f * powf(500.f, HxvPct(glide)), sr / period) : 1.f;
    glide_k = o;
  }
};

struct HxvMapMod {
  float sr; HxvKey<6> key; float o[5];
  void init(const Context& c) { sr = c.sampleRate; key.valid = false; for (int i = 0; i < 5; i++) o[i] = 0.f; }
  FD_INLINE void map(float env_pitch, float lfo_rate, float lfo_pitch, float lfo_shape, float lfo_cut, float period,
                     float& env_pitch_c, float& lfo_inc, float& lfo_pitch_c, float& lfo_shape_c, float& lfo_cut_c) {
    const float in[6] = {env_pitch, lfo_rate, lfo_pitch, lfo_shape, lfo_cut, period};
    if (key.changed(in)) {
      float ep = HxvPct(env_pitch);
      o[0] = 4.f * ep * ep;
      o[1] = 0.05f * powf(600.f, HxvPct(lfo_rate)) * period / sr;
      float lp = HxvPct(lfo_pitch);
      o[2] = lp * lp * 0.06f;
      o[3] = HxvPct(lfo_shape) * 0.5f;
      float lc = HxvPct(lfo_cut);
      o[4] = lc * lc * 3.f;
    }
    env_pitch_c = o[0]; lfo_inc = o[1]; lfo_pitch_c = o[2]; lfo_shape_c = o[3]; lfo_cut_c = o[4];
  }
};

struct HxvMapFilter {
  float sr; HxvKey<7> key_; float o[9]; int ft;
  void init(const Context& c) { sr = c.sampleRate; key_.valid = false; for (int i = 0; i < 9; i++) o[i] = 0.f; ft = 0; }
  FD_INLINE void map(float cutoff, float reso, float fenv, float fdecay, float accent, float keytrk, float ftype,
                     int& ftype_c, float& cut_oct, float& fenv_oct, float& fdec_k, float& res_k, float& lad_k, float& lad_mk,
                     float& accent_c, float& key, bool& svf_on, bool& lad_on) {
    const float in[7] = {cutoff, reso, fenv, fdecay, accent, keytrk, ftype};
    if (key_.changed(in)) {
      int t = HxvU8(ftype);
      ft = t < HXF_COUNT ? t : HXF_LP12;
      o[0] = 5.f + 9.f * HxvPct(cutoff);
      o[1] = 7.f * HxvPct(fenv);
      o[2] = HxvT60(0.005f * powf(400.f, HxvPct(fdecay)), sr);
      o[3] = 2.f - 1.98f * HxvPct(reso);
      o[4] = 4.2f * HxvPct(reso);
      o[5] = 1.f + 0.6f * o[4] / 4.2f;
      o[6] = HxvPct(accent);
      o[7] = HxvPct(keytrk);
    }
    ftype_c = ft; cut_oct = o[0]; fenv_oct = o[1]; fdec_k = o[2]; res_k = o[3]; lad_k = o[4]; lad_mk = o[5];
    accent_c = o[6]; key = o[7]; svf_on = ft != HXF_LADDER; lad_on = ft == HXF_LADDER;
  }
};

struct HxvMapOsc {
  HxvKey<9> key; float o[16]; bool va_, saw_, pulse_;
  void init(const Context&) { key.valid = false; for (int i = 0; i < 16; i++) o[i] = 0.f; va_ = true; saw_ = false; pulse_ = false; }
  FD_INLINE void map(float model, float shape, float over, float spread, float sub, float subwave, float drift, float env_over, float lfo_shape,
                     bool& va, bool& pm, float& shape_c, float& over_r, float& over_mix, float& spread_r2, float& spread_r3,
                     float& spread_mix, float& sub_l0, float& sub_l1, float& sub_l2, bool& sub_saw, float& drift_amt, float& norm,
                     float& env_over_c, bool& pulse_on, bool& over_on, bool& spread_va, bool& spread_pm, bool& sub_on, bool& dc_on) {
    const float in[9] = {model, shape, over, spread, sub, subwave, drift, env_over, lfo_shape};
    if (key.changed(in)) {
      int mdl = HxvU8(model);
      va_ = (mdl < HXM_COUNT ? mdl : HXM_VA) == HXM_VA;
      float ov = HxvPct(over), sp = HxvPct(spread), sb = HxvPct(sub);
      o[0] = HxvPct(shape);
      const int eo_raw = HxvU8(env_over);
      if (va_) {
        o[1] = 1.f + 7.f * ov * sqrtf(ov);
        o[2] = ov > 0.f || eo_raw ? 0.8f * (eo_raw ? 1.f : HxvClamp01(ov * 8.f)) : 0.f;
      } else {
        static const float R[10] = { 0.5f, 1.f, 1.5f, 2.f, 3.f, 4.f, 5.f, 6.f, 7.f, 8.f };
        float pos = ov * 9.f; int i = (int)pos; if (i > 8) i = 8;
        float f = pos - (float)i, g = f < 0.6f ? 0.f : (f - 0.6f) / 0.4f;
        g = g * g * (3.f - 2.f * g);
        o[1] = R[i] + (R[i + 1] - R[i]) * g;
        o[2] = 0.f;
      }
      float spread_st = powf(2.f, sp * sp * 0.6f / 12.f);
      if (sp < 0.85f) { o[3] = spread_st; o[4] = 1.f / spread_st; }
      else { float st = powf(2.f, 0.08f / 12.f); o[3] = st; o[4] = 1.4983f / st; }
      saw_ = HxvU8(subwave) == HXS_SAW;
      o[5] = sp > 0.f ? 0.75f * HxvClamp01(sp * 4.f) : 0.f;
      for (int b = 0; b < 3; b++) o[6 + b] = 0.8f * HxvClamp01(sb * 3.f - (float)b);
      o[9] = HxvPct(drift) * 0.008f;
      o[10] = 1.f / (1.f + o[2] + 1.4f * o[5] + o[6] + o[7] + o[8]);
      float eo = HxvPct(env_over);
      o[11] = (va_ ? 7.f : 4.f) * eo * eo;
      pulse_ = o[0] > 0.f || HxvPct(lfo_shape) * 0.5f > 0.f;
    }
    va = va_; pm = !va_; shape_c = o[0]; over_r = o[1]; over_mix = o[2]; spread_r2 = o[3]; spread_r3 = o[4]; spread_mix = o[5];
    sub_l0 = o[6]; sub_l1 = o[7]; sub_l2 = o[8]; sub_saw = saw_; drift_amt = o[9]; norm = o[10]; env_over_c = o[11];
    pulse_on = va_ && pulse_; over_on = va_ && o[2] > 0.f; spread_va = va_ && o[5] > 0.f; spread_pm = !va_ && o[5] > 0.f;
    sub_on = o[6] > 0.f; dc_on = !va_ || o[2] > 0.f;
  }
};

struct HxvMapColor {
  HxvKey<4> key; float o[11]; bool gr_;
  void init(const Context&) { key.valid = false; for (int i = 0; i < 11; i++) o[i] = 0.f; gr_ = false; }
  FD_INLINE void map(float fold, float drive, float crush, float grit,
                     float& fold_g, bool& fold_on, float& drive_g, float& drive_mk, float& drive_hard, bool& drive_on, bool& hard_on,
                     float& crush_step, float& crush_q, float& crush_iq, bool& crush_on, bool& bits_on,
                     float& grit_am, float& grit_nz, float& grit_fb, bool& grit_on) {
    const float in[4] = {fold, drive, crush, grit};
    if (key.changed(in)) {
      float d = HxvPct(drive);
      o[0] = 1.f + 6.f * HxvPct(fold);
      o[1] = 1.f + 15.f * d * d;
      o[2] = 1.f - 0.25f * d;
      o[3] = d > 0.6f ? (d - 0.6f) / 0.4f : 0.f;
      float cr = HxvPct(crush);
      o[4] = cr > 0.f ? 1.f / (1.f + 40.f * cr * cr) : 1.f;
      o[5] = cr > 0.5f ? powf(2.f, 8.f - 10.f * (cr - 0.5f)) : 0.f;
      o[6] = o[5] > 0.f ? 1.f / o[5] : 0.f;
      float gr = HxvPct(grit);
      gr_ = gr > 0.f;
      o[7] = 0.9f * gr;
      o[8] = 0.6f * gr * gr;
      o[9] = 0.9f * gr;
    }
    fold_g = o[0]; fold_on = o[0] > 1.f; drive_g = o[1]; drive_mk = o[2]; drive_hard = o[3]; drive_on = o[1] > 1.f; hard_on = o[3] > 0.f;
    crush_step = o[4]; crush_q = o[5]; crush_iq = o[6]; crush_on = o[4] < 1.f; bits_on = o[5] > 0.f;
    grit_am = o[7]; grit_nz = o[8]; grit_fb = o[9]; grit_on = gr_;
  }
};

struct HxvMapWeight {
  float sr; HxvKey<1> key; float o[5]; bool on_;
  void init(const Context& c) { sr = c.sampleRate; key.valid = false; for (int i = 0; i < 5; i++) o[i] = 0.f; on_ = false; }
  FD_INLINE void map(float weight, float& wt_g, float& wt_b, float& wt_mix, float& wt_lpk, float& wt_hp, bool& wt_on) {
    const float in[1] = {weight};
    if (key.changed(in)) {
      float wt = HxvPct(weight);
      o[0] = 4.f + 20.f * wt;
      o[1] = 0.25f;
      o[2] = 0.5f * wt;
      o[3] = 1.f - expf(-6.2831853f * 2200.f / sr);
      o[4] = 1.f - expf(-6.2831853f * 150.f / sr);
      on_ = wt > 0.f;
    }
    wt_g = o[0]; wt_b = o[1]; wt_mix = o[2]; wt_lpk = o[3]; wt_hp = o[4]; wt_on = on_;
  }
};

struct HxvMapAmp {
  void init(const Context&) {}
  FD_INLINE void map(float level, float& amp) { float lv = HxvPct(level); amp = lv * lv; }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_HXV_MAP_H_
