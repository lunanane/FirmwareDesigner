// Plaits' voice post-processing as one node: the limiter, the vactrol-style
// low-pass gate and the decay envelope that plaits::Voice puts behind an
// engine (plaits/dsp/voice.cc: ChannelPostProcessor + LPGEnvelope +
// DecayEnvelope). Per-sample, so it can sit behind a block node's output.
//
// The vactrol / decay envelopes run once per 12-sample chunk, like in the
// voice, counted from the first sample after init (the engine nodes count the
// same way, so a trig reaches both on the same chunk boundary). Differences
// from plaits::Voice: the output is a float in volts (+-1.0 = 5 V, hard-clipped
// like the voice's 16-bit output, not inverted); the LPG cutoff is scaled by 48000 / sample rate so
// it stays where it was tuned.

#ifndef FD_NODES_PLAITS_LPG_H_
#define FD_NODES_PLAITS_LPG_H_

#include "fd/fd.h"
#include "plaits/dsp/dsp.h"
#include "plaits/dsp/engine/engine.h"
#include "plaits/dsp/envelope.h"
#include "stmlib/dsp/filter.h"
#include "stmlib/dsp/limiter.h"
#include "stmlib/dsp/units.h"

/*@fd-node
{
  "type": "plaits.lpg",
  "label": "Plaits LPG",
  "category": "Plaits Engines",
  "doc": "The low-pass gate and limiter behind a Plaits engine (plaits::Voice post-processing). in = an engine's out or aux; gain = the engine's voice gain (Plaits: out_gain / aux_gain, a negative gain turns on the soft limiter at -gain, see the engine node doc). level_mode 0 = ping: trig plucks the gate (needs note for the attack speed); level_mode 1 = the gate follows 'level' (Plaits' LEVEL input, 0..1). decay (0..1) is the DECAY knob, colour (0..1) the LPG COLOUR knob. bypass >= 0.5 skips the gate (engines that are already enveloped: bass drum, snare, hi-hat, string, modal, speech words, clocked chiptune) but still applies gain and limiter. env = the voice's internal decay envelope (0..1), which Plaits adds to note (x48 x env^2), timbre and morph when a trigger is patched. out is in volts: +-1.0 of the engine = 5 V.",
  "cpp": "fd::nodes::PlaitsLpg",
  "includeDirs": ["third_party/mi_plaits"],
  "sources": ["third_party/mi_plaits/plaits_fd/rate.cc", "third_party/mi_plaits/stmlib/dsp/units.cc"],
  "onInit": ["plaits::SetSampleRate(ctx_.sampleRate);"],
  "props": {
    "level_mode": {"type": "int", "default": 0, "doc": "0 = ping (trig), 1 = follow the level input"},
    "dcBlock": {"type": "int", "default": 0, "doc": "1 = a ~10 Hz one-pole DC blocker on the input, before the limiter and the gate (removes the engine's DC offset, so the gate's envelope cannot turn it into a thump). 0 = off, bit-exact with plaits::Voice"}
  },
  "inputs": [
    {"name": "in", "type": "float", "default": 0},
    {"name": "trig", "type": "trig", "default": false},
    {"name": "level", "type": "float", "default": 0, "min": 0, "max": 1},
    {"name": "note", "type": "float", "default": 48, "min": 0, "max": 127, "doc": "MIDI semitones: sets the ping attack speed"},
    {"name": "decay", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "colour", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "gain", "type": "float", "default": 0.8, "min": -4, "max": 4},
    {"name": "bypass", "type": "float", "default": 0, "min": 0, "max": 1}
  ],
  "outputs": [
    {"name": "out", "type": "float"},
    {"name": "env", "type": "float", "doc": "plaits::Voice decay envelope"}
  ],
  "methods": [
    {"name": "envelopes", "rate": "audio",
     "in": ["trig", "level", "note", "decay", "colour", "gain", "bypass"], "out": ["env"],
     "call": "{self}.envelopes<{level_mode}>({args})"},
    {"name": "tick", "rate": "audio", "in": ["in", "gain"], "out": ["out"],
     "call": "{self}.tick<{dcBlock}>({args})"}
  ]
}
@*/

namespace fd {
namespace nodes {

struct PlaitsLpg {
  plaits::LPGEnvelope lpg_envelope;
  plaits::DecayEnvelope decay_envelope;
  stmlib::Limiter limiter;
  stmlib::Svf filter;
  float previous_gain;
  float gain_value;
  float gain_increment;
  float hf_bleed;
  int k;
  bool pending_trig;
  bool bypass_lpg;
  bool limit;
  float post_gain;
  float dc_r;
  float dc_x1;
  float dc_y1;

  void init(const fd::Context& ctx) {
    dc_r = 1.0f - 6.2831853f * 10.0f / ctx.sampleRate;
    dc_x1 = 0.0f;
    dc_y1 = 0.0f;
    lpg_envelope.Init();
    decay_envelope.Init();
    limiter.Init();
    filter.Init();
    previous_gain = 0.0f;
    gain_value = 0.0f;
    gain_increment = 0.0f;
    hf_bleed = 0.0f;
    k = 0;
    pending_trig = false;
    bypass_lpg = true;
    limit = false;
    post_gain = 1.0f;
  }

  // Chunk bookkeeping and envelopes: the same sequence as
  // plaits::Voice::Render, once every kBlockSize samples. Runs before the
  // engine (whose timbre / morph / note may use `env`).
  //
  // Called every sample (it is an audio-rate method), so the per-sample part
  // is inline and tiny; the once-per-chunk work is out of line (`update`).
  template <int level_mode>
  FD_INLINE void envelopes(bool trig, float level, float note, float decay, float colour,
                           float gain, float bypass, float& env) {
    if (trig) pending_trig = true;
    if (k == 0) update<level_mode>(level, note, decay, colour, gain, bypass);
    env = decay_envelope.value();
  }

  template <int level_mode>
  __attribute__((noinline)) void update(float level, float note, float decay, float colour,
                                        float gain, float bypass) {
    {
      if (pending_trig) {
        if (!level_mode) lpg_envelope.Trigger();
        decay_envelope.Trigger();
        pending_trig = false;
      }
      float dec = decay < 0.0f ? 0.0f : (decay > 1.0f ? 1.0f : decay);
      float hf = colour < 0.0f ? 0.0f : (colour > 1.0f ? 1.0f : colour);
      const float short_decay = (200.0f * plaits::kBlockSize) / plaits::kSampleRate *
          stmlib::SemitonesToRatio(-96.0f * dec);
      decay_envelope.Process(short_decay * 2.0f);

      float compressed_level = 1.3f * level / (0.3f + fabsf(level));
      CONSTRAIN(compressed_level, 0.0f, 1.0f);

      bypass_lpg = bypass >= 0.5f;
      if (!bypass_lpg) {
        const float decay_tail = (20.0f * plaits::kBlockSize) / plaits::kSampleRate *
            stmlib::SemitonesToRatio(-72.0f * dec + 12.0f * hf) - short_decay;
        if (level_mode) {
          lpg_envelope.ProcessLP(compressed_level, short_decay, decay_tail, hf);
        } else {
          const float attack = plaits::NoteToFrequency(note) * float(plaits::kBlockSize) * 2.0f;
          lpg_envelope.ProcessPing(attack, short_decay, decay_tail, hf);
        }
      } else {
        lpg_envelope.Init();
      }
      limit = gain < 0.0f;
      post_gain = limit ? 1.0f : gain;
      const float g = post_gain * lpg_envelope.gain();
      gain_increment = (g - previous_gain) / static_cast<float>(plaits::kBlockSize);
      gain_value = previous_gain;
      hf_bleed = lpg_envelope.hf_bleed();
      filter.set_f_q<stmlib::FREQUENCY_DIRTY>(
          lpg_envelope.frequency() * (48000.0f / plaits::kSampleRate), 0.4f);
      previous_gain = g;
    }
  }

  // Plaits' Clip16: the voice's output is a 16-bit sample.
  static FD_INLINE float Clip1(float x) { return x < -1.0f ? -1.0f : (x > 1.0f ? 1.0f : x); }

  template <int dc_block>
  void tick(float in, float gain, float& out) {
    float x = in;
    if (dc_block) {
      // y = x - x1 + R y1: a 10 Hz high-pass, before the limiter and the gate.
      const float y = x - dc_x1 + dc_r * dc_y1;
      dc_x1 = x;
      dc_y1 = y;
      x = y;
    }
    if (limit) limiter.Process(-gain, &x, 1);
    if (!bypass_lpg) {
      gain_value += gain_increment;
      const float s = x * gain_value;
      const float lp = filter.Process<stmlib::FILTER_MODE_LOW_PASS>(s);
      out = Clip1(lp + (s - lp) * hf_bleed) * 5.0f;
    } else {
      out = Clip1(x * post_gain) * 5.0f;
    }
    if (++k >= (int)plaits::kBlockSize) k = 0;
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_PLAITS_LPG_H_
