// Whole Plaits drum models as single block nodes: the vendored classes
// called as they are. Useful directly, and the reference the granular
// rebuilds in graphs/lib/plaits/ are tested against (test/equivalence).

#ifndef FD_NODES_PLAITS_DRUMS_NATIVE_H_
#define FD_NODES_PLAITS_DRUMS_NATIVE_H_

#include "fd/fd.h"
#include "plaits/dsp/drums/analog_bass_drum.h"
#include "plaits/dsp/drums/analog_snare_drum.h"
#include "plaits/dsp/drums/hi_hat.h"

/*@fd-node
{
  "type": "plaits.analog_bass_drum_native",
  "label": "Analog BD (native)",
  "category": "Plaits",
  "doc": "plaits::AnalogBassDrum as one block. f0 is normalised (Hz / sample rate); the other controls are 0..1.",
  "cpp": "fd::nodes::AnalogBassDrumNative",
  "globals": ["float plaits::kSampleRate = 48000.0f;"],
  "onInit": ["plaits::kSampleRate = ctx_.sampleRate;"],
  "sources": ["third_party/mi_drums/stmlib/dsp/units.cc"],
  "props": {
    "fm_mode": {"type": "int", "default": 0, "doc": "0 = Plaits' envelope FM (original); 1-5 = drumMachine feedback modes"}
  },
  "inputs": [
    {"name": "trig", "type": "trig", "default": false},
    {"name": "accent", "type": "float", "default": 0.8, "min": 0, "max": 1},
    {"name": "f0", "type": "float", "default": 0.001, "min": 0, "max": 0.1},
    {"name": "tone", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "decay", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "attack_fm", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "self_fm", "type": "float", "default": 0.5, "min": 0, "max": 1}
  ],
  "outputs": [
    {"name": "out", "type": "float"}
  ],
  "methods": [
    {"name": "render", "rate": "block",
     "in": ["trig", "accent", "f0", "tone", "decay", "attack_fm", "self_fm"], "out": ["out"],
     "call": "{self}.render<{fm_mode}>({args})"}
  ]
}
@*/

/*@fd-node
{
  "type": "plaits.analog_snare_drum_native",
  "label": "Analog SD (native)",
  "category": "Plaits",
  "doc": "plaits::AnalogSnareDrum as one block. f0 is normalised (Hz / sample rate); the other controls are 0..1.",
  "cpp": "fd::nodes::AnalogSnareDrumNative",
  "globals": ["float plaits::kSampleRate = 48000.0f;", "uint32_t stmlib::Random::rng_state_ = 1;"],
  "onInit": ["plaits::kSampleRate = ctx_.sampleRate;"],
  "sources": ["third_party/mi_drums/stmlib/dsp/units.cc"],
  "inputs": [
    {"name": "trig", "type": "trig", "default": false},
    {"name": "accent", "type": "float", "default": 0.8, "min": 0, "max": 1},
    {"name": "f0", "type": "float", "default": 0.004, "min": 0, "max": 0.1},
    {"name": "tone", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "decay", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "snappy", "type": "float", "default": 0.5, "min": 0, "max": 1}
  ],
  "outputs": [
    {"name": "out", "type": "float"}
  ],
  "methods": [
    {"name": "render", "rate": "block",
     "in": ["trig", "accent", "f0", "tone", "decay", "snappy"], "out": ["out"]}
  ]
}
@*/

/*@fd-node
{
  "type": "plaits.hi_hat_native",
  "label": "808 Hi-Hat (native)",
  "category": "Plaits",
  "doc": "plaits::HiHat<SquareNoise, SwingVCA, true, false> (the Plaits hi-hat engine's 808 voice) as one block. f0 normalised; tone, decay, noisiness 0..1.",
  "cpp": "fd::nodes::HiHatNative",
  "globals": ["float plaits::kSampleRate = 48000.0f;", "uint32_t stmlib::Random::rng_state_ = 1;"],
  "onInit": ["plaits::kSampleRate = ctx_.sampleRate;"],
  "sources": ["third_party/mi_drums/stmlib/dsp/units.cc"],
  "inputs": [
    {"name": "trig", "type": "trig", "default": false},
    {"name": "accent", "type": "float", "default": 0.8, "min": 0, "max": 1},
    {"name": "f0", "type": "float", "default": 0.0086, "min": 0, "max": 0.1},
    {"name": "tone", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "decay", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "noisiness", "type": "float", "default": 0.2, "min": 0, "max": 1}
  ],
  "outputs": [
    {"name": "out", "type": "float"}
  ],
  "methods": [
    {"name": "render", "rate": "block",
     "in": ["trig", "accent", "f0", "tone", "decay", "noisiness"], "out": ["out"]}
  ]
}
@*/

namespace fd {
namespace nodes {

struct HiHatNative {
  plaits::HiHat<plaits::SquareNoise, plaits::SwingVCA, true, false> hh;
  float temp1[FD_MAX_BLOCK], temp2[FD_MAX_BLOCK];
  void init(const Context&) { hh.Init(); }
  void render(bool trig, float accent, float f0, float tone, float decay,
              float noisiness, float* out, int n) {
    hh.Render(trig, accent, f0, tone, decay, noisiness, temp1, temp2, out, n);
  }
};

struct AnalogBassDrumNative {
  plaits::AnalogBassDrum bd;
  void init(const Context&) { bd.Init(); }
  template <int fm_mode>
  void render(bool trig, float accent, float f0, float tone, float decay,
              float attack_fm, float self_fm, float* out, int n) {
    bd.Render(trig, accent, f0, tone, decay, attack_fm, self_fm, fm_mode, out, n);
  }
};

struct AnalogSnareDrumNative {
  plaits::AnalogSnareDrum sd;
  void init(const Context&) { sd.Init(); }
  void render(bool trig, float accent, float f0, float tone, float decay,
              float snappy, float* out, int n) {
    sd.Render(trig, accent, f0, tone, decay, snappy, out, n);
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_PLAITS_DRUMS_NATIVE_H_
