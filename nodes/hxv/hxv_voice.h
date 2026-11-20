// HXV synth voice, whole: hxv.h (per-sample DSP) + hxv.c (parameter mapping) wrapped as one block node.
//
// This is the reference and the quickest way to an HXV plugin. The firmware sources are vendored in
// third_party/hxv/ by test/hxv_sync.mjs (source of truth: _hermod_firmware/fw/hermod/src/synth/hxv.h and
// hxv.c). The granular rebuild is nodes/hxv/hxv_stages.h + hxv_map.h (graphs/lib/hxv/hxv_voice.fdg.json).
// Port list = hxv_params_t field order.
//
// Runs at 48 kHz only (HXV_SR is a constant in hxv.h, the Hermod rate). Output is hxv's own scale (about +-1): multiply by 5
// for volts when it goes to io.audio_out (the hermod target applies outScale 0.2).

#ifndef FD_NODES_HXV_VOICE_H_
#define FD_NODES_HXV_VOICE_H_

#include <string.h>
#include "fd/fd.h"
#include "third_party/hxv/hxv.h"
#include "third_party/hxv/hxv.c"   // hxv_coefs / hxv_init (vendored copy of the firmware's hxv.c)

/*@fd-node
{
  "type": "hxv.voice",
  "label": "HXV Voice",
  "category": "HXV",
  "doc": "The complete HXV synth voice (fw/hermod/src/synth/hxv.h) as one node. All parameters are 0..99 (rounded to integers, exactly like the firmware's uint8 fields); model / ftype / subwave are enums. Notes come from io.note: pitch (semitones), gate, velocity, trig. Bit-identical to calling hxv_note_on / hxv_coefs / hxv_render directly. Needs a 48 kHz patch; any block size works (the voice keeps its own 48-sample = 1 ms control period).",
  "cpp": "fd::nodes::HxvVoice<{seed}>",
  "props": {"seed": {"type": "int", "default": 17, "doc": "hxv_init seed (noise, drift and LFO start phase); the per-instance seed (Context.seed, Hermod shell) is added"}},
  "inputs": [
    {"name": "model", "type": "float", "default": 0, "min": 0, "max": 99, "doc": "0 VA, 1 PM"},
    {"name": "shape", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "over", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "spread", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "sub", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "subwave", "type": "float", "default": 0, "min": 0, "max": 99, "doc": "0 square subs, 1 octave-down saws"},
    {"name": "drift", "type": "float", "default": 25, "min": 0, "max": 99},
    {"name": "glide", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "level", "type": "float", "default": 80, "min": 0, "max": 99},
    {"name": "cutoff", "type": "float", "default": 60, "min": 0, "max": 99},
    {"name": "reso", "type": "float", "default": 20, "min": 0, "max": 99},
    {"name": "fenv", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "fdecay", "type": "float", "default": 40, "min": 0, "max": 99},
    {"name": "ftype", "type": "float", "default": 0, "min": 0, "max": 99, "doc": "0 LP12, 1 LP24, 2 BP, 3 HP, 4 LADDER"},
    {"name": "accent", "type": "float", "default": 50, "min": 0, "max": 99},
    {"name": "keytrk", "type": "float", "default": 50, "min": 0, "max": 99},
    {"name": "fold", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "drive", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "crush", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "grit", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "attack", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "decay", "type": "float", "default": 50, "min": 0, "max": 99},
    {"name": "sustain", "type": "float", "default": 80, "min": 0, "max": 99},
    {"name": "release", "type": "float", "default": 30, "min": 0, "max": 99},
    {"name": "lfo_rate", "type": "float", "default": 40, "min": 0, "max": 99},
    {"name": "lfo_pitch", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "lfo_shape", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "lfo_cut", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "env_over", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "env_pitch", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "weight", "type": "float", "default": 0, "min": 0, "max": 99},
    {"name": "pitch", "type": "float", "default": 60, "doc": "MIDI semitones (io.note pitch)"},
    {"name": "gate", "type": "float", "default": 0},
    {"name": "velocity", "type": "float", "default": 0.8, "min": 0, "max": 1},
    {"name": "trig", "type": "trig", "default": false}
  ],
  "outputs": [{"name": "out", "type": "float"}],
  "methods": [
    {"name": "render", "rate": "block", "in": ["model", "shape", "over", "spread", "sub", "subwave", "drift", "glide", "level", "cutoff", "reso", "fenv", "fdecay", "ftype", "accent", "keytrk", "fold", "drive", "crush", "grit", "attack", "decay", "sustain", "release", "lfo_rate", "lfo_pitch", "lfo_shape", "lfo_cut", "env_over", "env_pitch", "weight", "pitch", "gate", "velocity", "trig"], "out": ["out"]}
  ]
}
@*/

namespace fd {
namespace nodes {

template <int Seed>
struct HxvVoice {
  hxv_t v;
  hxv_coef_t c;
  hxv_params_t q, qlast;
  float last_pitch, last_vel;
  bool coefs_valid;

  void init(const Context& c_) {
    hxv_init(&v, (uint32_t)Seed + c_.seed);
    memset(&c, 0, sizeof c);
    memset(&q, 0, sizeof q);
    memset(&qlast, 0, sizeof qlast);
    last_pitch = -1000.0f; last_vel = -1.0f;
    coefs_valid = false;
  }
  static bool Differs(const hxv_params_t& a, const hxv_params_t& b) {
    const uint8_t* x = (const uint8_t*)&a; const uint8_t* y = (const uint8_t*)&b;
    for (size_t i = 0; i < sizeof a; ++i) if (x[i] != y[i]) return true;
    return false;
  }
  static uint8_t U8(float x) {
    int i = (int)(x + 0.5f);
    return (uint8_t)(i < 0 ? 0 : i > 255 ? 255 : i);
  }
  void render(float model, float shape, float over, float spread, float sub, float subwave, float drift, float glide, float level, float cutoff, float reso, float fenv, float fdecay, float ftype, float accent, float keytrk, float fold, float drive, float crush, float grit, float attack, float decay, float sustain, float release, float lfo_rate, float lfo_pitch, float lfo_shape, float lfo_cut, float env_over, float env_pitch, float weight,
              float pitch, float gate, float velocity, bool trig, float* out, int n) {
    q.model = U8(model);
    q.shape = U8(shape);
    q.over = U8(over);
    q.spread = U8(spread);
    q.sub = U8(sub);
    q.subwave = U8(subwave);
    q.drift = U8(drift);
    q.glide = U8(glide);
    q.level = U8(level);
    q.cutoff = U8(cutoff);
    q.reso = U8(reso);
    q.fenv = U8(fenv);
    q.fdecay = U8(fdecay);
    q.ftype = U8(ftype);
    q.accent = U8(accent);
    q.keytrk = U8(keytrk);
    q.fold = U8(fold);
    q.drive = U8(drive);
    q.crush = U8(crush);
    q.grit = U8(grit);
    q.attack = U8(attack);
    q.decay = U8(decay);
    q.sustain = U8(sustain);
    q.release = U8(release);
    q.lfo_rate = U8(lfo_rate);
    q.lfo_pitch = U8(lfo_pitch);
    q.lfo_shape = U8(lfo_shape);
    q.lfo_cut = U8(lfo_cut);
    q.env_over = U8(env_over);
    q.env_pitch = U8(env_pitch);
    q.weight = U8(weight);
    if (!coefs_valid || Differs(q, qlast)) {   // the mapping is a pure function of q
      hxv_coefs(&c, &q);
      qlast = q;
      coefs_valid = true;
    }
    if (trig) {
      hxv_note_on(&v, pitch, velocity, 0);
      last_pitch = pitch; last_vel = velocity;
    } else if (gate >= 0.5f && (pitch != last_pitch || velocity != last_vel)) {
      hxv_note_on(&v, pitch, velocity, 1);                     // legato: pitch / velocity change under a held gate
      last_pitch = pitch; last_vel = velocity;
    }
    if (gate < 0.5f && v.gate) hxv_note_off(&v);
    if (v.stage == 0 && v.seq == v.seen) {                     // idle (hxv_render would return 0 without touching state): skip the calls
      for (int i = 0; i < n; ++i) out[i] = 0.f;
      return;
    }
    for (int i = 0; i < n; ++i) out[i] = hxv_render(&v, &c);
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_HXV_VOICE_H_
