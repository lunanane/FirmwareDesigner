// Felucca's physical models (DaisySP / Rings lineage, MIT) as block nodes.
//
// The vendored code (third_party/felucca_mit, unmodified) is integer fixed
// point: signals Q20, frequencies cycles/sample Q32, controls Q16, blocks of
// at most 32 samples. These wrappers convert at the edges and split our
// blocks into <= 32-sample pieces. No floats, tables or libm inside.

#ifndef FD_NODES_FELUCCA_PHYS_H_
#define FD_NODES_FELUCCA_PHYS_H_

#include <stdint.h>
#include <string.h>

#include "fd/fd.h"

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-function"
#include "third_party/felucca_mit/phys_dsp.c"
#include "third_party/felucca_mit/phys_symp.c"
#pragma GCC diagnostic pop

/*@fd-node
{
  "type": "felucca.string",
  "label": "Phys String",
  "category": "Felucca",
  "doc": "Extended Karplus-Strong string (DaisySP KarplusString via Felucca, MIT): a noise burst one period long plucks a delay line with dispersion (structure > 0.26) or a curved, buzzing bridge (structure < 0.24), damping filter and DC blocker. bow > 0 sustains it with dust. out = string, exc = excitation.",
  "cpp": "fd::nodes::FeluccaString",
  "inputs": [
    {"name": "trig", "type": "trig", "default": false},
    {"name": "f0", "type": "float", "default": 0.0046, "min": 0, "max": 0.25, "doc": "Hz / sample rate"},
    {"name": "structure", "type": "float", "default": 0.4, "min": 0, "max": 1},
    {"name": "brightness", "type": "float", "default": 0.6, "min": 0, "max": 1},
    {"name": "damping", "type": "float", "default": 0.6, "min": 0, "max": 1},
    {"name": "accent", "type": "float", "default": 0.8, "min": 0, "max": 1},
    {"name": "bow", "type": "float", "default": 0, "min": 0, "max": 1},
    {"name": "pos", "type": "float", "default": 0.2, "min": 0, "max": 1, "doc": "pluck position (0 = plain burst)"}
  ],
  "outputs": [
    {"name": "out", "type": "float"},
    {"name": "exc", "type": "float"}
  ],
  "methods": [
    {"name": "render", "rate": "block",
     "in": ["trig", "f0", "structure", "brightness", "damping", "accent", "bow", "pos"], "out": ["out", "exc"]}
  ]
}
@*/

/*@fd-node
{
  "type": "felucca.modal",
  "label": "Phys Modal",
  "category": "Felucca",
  "doc": "Modal resonator (DaisySP ModalVoice via Felucca, MIT): 12 band-pass modes, stretched by structure (bars, plates, bells), their Q set by damping and brightness, struck through a low-passed impulse or bowed by dust. out = body, exc = exciter.",
  "cpp": "fd::nodes::FeluccaModal",
  "inputs": [
    {"name": "trig", "type": "trig", "default": false},
    {"name": "f0", "type": "float", "default": 0.0092, "min": 0, "max": 0.25},
    {"name": "structure", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "brightness", "type": "float", "default": 0.6, "min": 0, "max": 1},
    {"name": "damping", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "accent", "type": "float", "default": 0.8, "min": 0, "max": 1},
    {"name": "pos", "type": "float", "default": 0.3, "min": 0, "max": 1, "doc": "strike position (0..1 = 0..1/4 of the bar)"},
    {"name": "bow", "type": "float", "default": 0, "min": 0, "max": 1}
  ],
  "outputs": [
    {"name": "out", "type": "float"},
    {"name": "exc", "type": "float"}
  ],
  "methods": [
    {"name": "render", "rate": "block",
     "in": ["trig", "f0", "structure", "brightness", "damping", "accent", "pos", "bow"], "out": ["out", "exc"]}
  ]
}
@*/

/*@fd-node
{
  "type": "felucca.membrane",
  "label": "Phys Membrane",
  "category": "Felucca",
  "doc": "Struck circular membrane (Felucca, MIT): 10 modes at the Bessel-zero ratios of an ideal head, blended by harm into a loaded head's near-harmonic ones (tabla). pos moves the strike from centre to rim; after a hit the pitch drops by bend semitones (toms, tabla glides).",
  "cpp": "fd::nodes::FeluccaMembrane",
  "inputs": [
    {"name": "trig", "type": "trig", "default": false},
    {"name": "f0", "type": "float", "default": 0.0025, "min": 0, "max": 0.25},
    {"name": "harm", "type": "float", "default": 0.3, "min": 0, "max": 1},
    {"name": "brightness", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "damping", "type": "float", "default": 0.5, "min": 0, "max": 1},
    {"name": "accent", "type": "float", "default": 0.8, "min": 0, "max": 1},
    {"name": "pos", "type": "float", "default": 0.4, "min": 0, "max": 1},
    {"name": "bend", "type": "float", "default": 2, "min": 0, "max": 12, "doc": "semitones"}
  ],
  "outputs": [
    {"name": "out", "type": "float"},
    {"name": "exc", "type": "float"}
  ],
  "methods": [
    {"name": "render", "rate": "block",
     "in": ["trig", "f0", "harm", "brightness", "damping", "accent", "pos", "bend"], "out": ["out", "exc"]}
  ]
}
@*/

/*@fd-node
{
  "type": "felucca.sympathetic",
  "label": "Phys Sympathetic",
  "category": "Felucca",
  "doc": "A plucked string with three sympathetic strings ringing along (after Mutable Instruments Rings, via Felucca, MIT): sitar, tanpura, harp-in-a-room. f1..f3 tune the sympathetic strings (0 = off), amount sets how much the main string feeds them.",
  "cpp": "fd::nodes::FeluccaSympathetic",
  "inputs": [
    {"name": "trig", "type": "trig", "default": false},
    {"name": "f0", "type": "float", "default": 0.0046, "min": 0, "max": 0.25},
    {"name": "f1", "type": "float", "default": 0.0069, "min": 0, "max": 0.25},
    {"name": "f2", "type": "float", "default": 0.0092, "min": 0, "max": 0.25},
    {"name": "f3", "type": "float", "default": 0.0138, "min": 0, "max": 0.25},
    {"name": "structure", "type": "float", "default": 0.15, "min": 0, "max": 1, "doc": "below 0.24: buzzing bridge"},
    {"name": "brightness", "type": "float", "default": 0.6, "min": 0, "max": 1},
    {"name": "damping", "type": "float", "default": 0.7, "min": 0, "max": 1},
    {"name": "accent", "type": "float", "default": 0.8, "min": 0, "max": 1},
    {"name": "amount", "type": "float", "default": 0.6, "min": 0, "max": 1}
  ],
  "outputs": [
    {"name": "out", "type": "float"}
  ],
  "methods": [
    {"name": "render", "rate": "block",
     "in": ["trig", "f0", "f1", "f2", "f3", "structure", "brightness", "damping", "accent", "amount"], "out": ["out"]}
  ]
}
@*/

namespace fd {
namespace nodes {

// Float edges <-> Felucca's fixed point.
FD_INLINE uint32_t FeluccaCycles(float f) {  // normalised frequency -> Q32
  if (!(f > 0.0f)) return 0;
  if (f > 0.4999f) f = 0.4999f;
  return static_cast<uint32_t>(f * 4294967296.0f);
}
FD_INLINE int32_t FeluccaQ16(float x) {  // 0..1 -> Q16
  if (!(x > 0.0f)) return 0;
  if (x > 1.0f) x = 1.0f;
  return static_cast<int32_t>(x * 65536.0f);
}
constexpr float kFeluccaOne = 1.0f / 1048576.0f;  // Q20 -> float
constexpr uint32_t kFeluccaSeed = 0x9E3779B9u;    // xorshift needs a non-zero state
constexpr int kFeluccaBlock = 32;

struct FeluccaString {
  px_string_t s;
  void init(const Context&) {
    memset(&s, 0, sizeof s);
    s.rng = kFeluccaSeed;
  }
  void render(bool trig, float f0, float structure, float brightness, float damping, float accent,
              float bow, float pos, float* out, float* exc, int n) {
    if (trig) s.trig = 1;
    int32_t aux[kFeluccaBlock], y[kFeluccaBlock];
    for (int k = 0; k < n; k += kFeluccaBlock) {
      const int m = n - k < kFeluccaBlock ? n - k : kFeluccaBlock;
      px_string_blk_t B;
      px_string_block(&B, &s, FeluccaCycles(f0), FeluccaQ16(structure), FeluccaQ16(brightness),
                      FeluccaQ16(damping), FeluccaQ16(accent), FeluccaQ16(bow), FeluccaQ16(pos));
      px_string_excite(&B, &s, aux, m);
      px_string_run(&B, &s, aux, y, m);
      for (int i = 0; i < m; ++i) {
        out[k + i] = y[i] * kFeluccaOne;
        exc[k + i] = aux[i] * kFeluccaOne;
      }
    }
  }
};

struct FeluccaModal {
  px_modal_t m;
  void init(const Context&) {
    memset(&m, 0, sizeof m);
    m.rng = kFeluccaSeed;
  }
  void render(bool trig, float f0, float structure, float brightness, float damping, float accent,
              float pos, float bow, float* out, float* exc, int n) {
    if (trig) m.trig = 1;
    int32_t aux[kFeluccaBlock], y[kFeluccaBlock];
    for (int k = 0; k < n; k += kFeluccaBlock) {
      const int c = n - k < kFeluccaBlock ? n - k : kFeluccaBlock;
      px_modal_blk_t B;
      px_modal_block(&B, &m, FeluccaCycles(f0), FeluccaQ16(structure), FeluccaQ16(brightness),
                     FeluccaQ16(damping), FeluccaQ16(accent), FeluccaQ16(pos) >> 2, FeluccaQ16(bow));
      px_modal_run(&B, &m, y, aux, c);
      for (int i = 0; i < c; ++i) {
        out[k + i] = y[i] * kFeluccaOne;
        exc[k + i] = aux[i] * kFeluccaOne;
      }
    }
  }
};

struct FeluccaMembrane {
  px_modal_t m;
  void init(const Context&) {
    memset(&m, 0, sizeof m);
    m.rng = kFeluccaSeed;
  }
  void render(bool trig, float f0, float harm, float brightness, float damping, float accent,
              float pos, float bend, float* out, float* exc, int n) {
    if (trig) m.trig = 1;
    if (bend < 0.0f) bend = 0.0f;
    if (bend > 24.0f) bend = 24.0f;
    int32_t aux[kFeluccaBlock], y[kFeluccaBlock];
    for (int k = 0; k < n; k += kFeluccaBlock) {
      const int c = n - k < kFeluccaBlock ? n - k : kFeluccaBlock;
      px_modal_blk_t B;
      px_memb_block(&B, &m, FeluccaCycles(f0), FeluccaQ16(harm), FeluccaQ16(brightness),
                    FeluccaQ16(damping), FeluccaQ16(accent), FeluccaQ16(pos),
                    static_cast<int32_t>(bend * 65536.0f));
      px_modal_run(&B, &m, y, aux, c);
      for (int i = 0; i < c; ++i) {
        out[k + i] = y[i] * kFeluccaOne;
        exc[k + i] = aux[i] * kFeluccaOne;
      }
    }
  }
};

struct FeluccaSympathetic {
  px_symp_t y;
  void init(const Context&) {
    memset(&y, 0, sizeof y);
    y.s.rng = kFeluccaSeed;
    for (int k = 0; k < 6; ++k) y.key[k] = -1;  // force the first coefficient update
  }
  void render(bool trig, float f0, float f1, float f2, float f3, float structure, float brightness,
              float damping, float accent, float amount, float* out, int n) {
    if (trig) y.s.trig = 1;
    const uint32_t f[3] = {FeluccaCycles(f1), FeluccaCycles(f2), FeluccaCycles(f3)};
    int32_t aux[kFeluccaBlock], v[kFeluccaBlock];
    for (int k = 0; k < n; k += kFeluccaBlock) {
      const int c = n - k < kFeluccaBlock ? n - k : kFeluccaBlock;
      px_string_blk_t B;
      px_string_block(&B, &y.s, FeluccaCycles(f0), FeluccaQ16(structure), FeluccaQ16(brightness),
                      FeluccaQ16(damping), FeluccaQ16(accent), 0, 0);
      px_string_excite(&B, &y.s, aux, c);
      px_string_run(&B, &y.s, aux, v, c);
      px_symp_block(&y, f, FeluccaQ16(brightness), FeluccaQ16(damping), FeluccaQ16(amount));
      px_symp_run(&y, v, v, c);
      for (int i = 0; i < c; ++i) out[k + i] = v[i] * kFeluccaOne;
    }
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_FELUCCA_PHYS_H_
