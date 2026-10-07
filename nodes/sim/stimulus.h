// Test signals for CV inputs in the preview: what a patched module would
// see at a jack. The editor substitutes one of these for each io.cv_in when
// previewing (the device reads the real jack instead), so a probe shows
// exactly what the patch receives.
//
// Output in volts. Own xorshift generator (seeded), so stimuli never shift
// stmlib::Random, which the drum noise uses: renders stay reproducible.

#ifndef FD_NODES_SIM_STIMULUS_H_
#define FD_NODES_SIM_STIMULUS_H_

#include <math.h>
#include <stdint.h>

#include "fd/fd.h"

/*@fd-node
{
  "type": "sim.stimulus",
  "label": "Test Signal",
  "category": "Test",
  "doc": "A CV test signal in volts. gates / clock: pulses at rate (shape = gate length); voct_*: a note sequence, one step per period (1 V per octave above offset); random: sample-and-hold (shape = glide); envelope: attack-decay retriggered at rate (shape = attack share); lfo: sine to triangle (shape); constant: offset.",
  "cpp": "fd::nodes::Stimulus<fd::nodes::kStim_{kind}>",
  "props": {
    "kind": {"type": "enum", "options": ["gates", "clock", "voct_arp", "voct_pent", "voct_octaves", "voct_random", "random", "envelope", "lfo", "constant"], "default": "gates"}
  },
  "inputs": [
    {"name": "rate", "type": "float", "default": 2, "min": 0.01, "max": 50, "doc": "Hz: pulses / steps / cycles per second"},
    {"name": "level", "type": "float", "default": 5, "min": -10, "max": 10, "doc": "volts: gate height, envelope / random span, LFO amplitude"},
    {"name": "offset", "type": "float", "default": 0, "min": -10, "max": 10, "doc": "volts added (V/oct: the root's voltage)"},
    {"name": "shape", "type": "float", "default": 0.5, "min": 0, "max": 1, "doc": "gate length / glide / attack share / sine to triangle"},
    {"name": "seed", "type": "float", "default": 1, "min": 0, "max": 1000}
  ],
  "outputs": [
    {"name": "out", "type": "float"}
  ],
  "methods": [
    {"name": "tick", "rate": "audio", "in": ["rate", "level", "offset", "shape", "seed"], "out": ["out"]}
  ]
}
@*/

namespace fd {
namespace nodes {

enum StimKind {
  kStim_gates, kStim_clock, kStim_voct_arp, kStim_voct_pent, kStim_voct_octaves, kStim_voct_random,
  kStim_random, kStim_envelope, kStim_lfo, kStim_constant,
};

template <int kind>
struct Stimulus {
  float sr, phase, held, smooth;
  int step;
  bool started;
  uint32_t rng, seeded;

  void init(const Context& c) {
    sr = c.sampleRate;
    phase = 0.0f;
    held = smooth = 0.0f;
    step = 0;
    started = false;
    rng = 0x6a09e667u;
    seeded = 0;
  }
  FD_INLINE float Uniform() {  // xorshift32 -> [0, 1)
    rng ^= rng << 13;
    rng ^= rng >> 17;
    rng ^= rng << 5;
    return (rng >> 8) * (1.0f / 16777216.0f);
  }
  FD_INLINE float NoteOf(int i) {
    static const int8_t arp[] = {0, 4, 7, 12, 7, 4};
    static const int8_t pent[] = {0, 3, 5, 7, 10, 12, 15, 12, 10, 7, 5, 3};
    static const int8_t oct[] = {0, 12, 24, 12};
    if (kind == kStim_voct_arp) return arp[i % 6];
    if (kind == kStim_voct_pent) return pent[i % 12];
    if (kind == kStim_voct_octaves) return oct[i % 4];
    return pent[int(Uniform() * 12.0f) % 12];  // voct_random: random notes of a minor pentatonic
  }
  FD_INLINE void tick(float rate, float level, float offset, float shape, float seed, float& out) {
    const uint32_t s = uint32_t(seed) + 1u;
    if (s != seeded) {  // a new seed restarts the random sequence
      seeded = s;
      rng = 0x6a09e667u ^ (s * 0x9e3779b9u);
    }
    bool wrap = (phase += rate / sr) >= 1.0f;
    if (wrap) {
      phase -= float(int(phase));
      ++step;
    }
    if (!started) {  // the first sample starts a step too
      started = true;
      wrap = true;
    }
    switch (kind) {
      case kStim_gates:
        out = phase < shape ? level : 0.0f;
        break;
      case kStim_clock:  // 5 ms triggers: 5 ms is 0.005 * rate of a period
        out = phase < 0.005f * rate ? level : 0.0f;
        break;
      case kStim_voct_arp: case kStim_voct_pent: case kStim_voct_octaves: case kStim_voct_random:
        if (wrap) held = NoteOf(step) * (1.0f / 12.0f);
        out = offset + held;
        break;
      case kStim_random: {
        if (wrap) held = Uniform();
        const float glide = shape * shape;
        smooth += (held - smooth) * (glide > 0.0f ? (1.0f - glide) * 0.002f : 1.0f);
        out = offset + level * smooth;
        break;
      }
      case kStim_envelope: {
        // shape 0..1 -> attack over 0..25 % of the period, then an exponential decay
        const float attack = (shape < 0.01f ? 0.01f : shape) * 0.25f;
        const float env = phase < attack ? phase / attack : expf(-6.0f * (phase - attack));
        out = offset + level * env;
        break;
      }
      case kStim_lfo: {
        const float sine = sinf(6.2831853f * phase);
        const float tri = phase < 0.5f ? 4.0f * phase - 1.0f : 3.0f - 4.0f * phase;
        out = offset + level * (sine + (tri - sine) * shape);
        break;
      }
      default:
        out = offset;
        break;
    }
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_SIM_STIMULUS_H_
