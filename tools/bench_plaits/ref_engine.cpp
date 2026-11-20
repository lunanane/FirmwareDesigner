// Reference renderer for test/plaits_engines.mjs: the ORIGINAL Plaits engine
// classes (pristine pichenettes/eurorack checkout, kSampleRate = 48000 const)
// driven the way plaits::Voice drives them, from the same score file the FD
// host renderer reads. Output: float WAV, 2 channels (out, aux).
//
//   ref_engine <engine id> <score.txt> <out.wav> [free_run]
//
// Score lines understood (same as targets/host/render_main.cpp):
//   sr N | block N | length S | <t> param <i> <v> | <t> noteon <note> [vel] |
//   <t> noteoff | <t> pitch <note>
// Param index 0..2 = harmonics, timbre, morph (io.param order in the test graph).
// An event at time t applies at the first block that starts at or after t.
// Chunks are plaits::kBlockSize samples; the trigger edge is consumed by the
// first chunk of the block it arrives in.

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <new>
#include <string>
#include <vector>

#include "plaits/dsp/engine/additive_engine.h"
#include "plaits/dsp/engine/bass_drum_engine.h"
#include "plaits/dsp/engine/chord_engine.h"
#include "plaits/dsp/engine/fm_engine.h"
#include "plaits/dsp/engine/grain_engine.h"
#include "plaits/dsp/engine/hi_hat_engine.h"
#include "plaits/dsp/engine/modal_engine.h"
#include "plaits/dsp/engine/noise_engine.h"
#include "plaits/dsp/engine/particle_engine.h"
#include "plaits/dsp/engine/snare_drum_engine.h"
#include "plaits/dsp/engine/speech_engine.h"
#include "plaits/dsp/engine/string_engine.h"
#include "plaits/dsp/engine/swarm_engine.h"
#include "plaits/dsp/engine/virtual_analog_engine.h"
#include "plaits/dsp/engine/waveshaping_engine.h"
#include "plaits/dsp/engine/wavetable_engine.h"
#include "plaits/dsp/engine2/chiptune_engine.h"
#include "plaits/dsp/engine2/phase_distortion_engine.h"
#include "plaits/dsp/engine2/six_op_engine.h"
#include "plaits/dsp/engine2/string_machine_engine.h"
#include "plaits/dsp/engine2/virtual_analog_vcf_engine.h"
#include "plaits/dsp/engine2/wave_terrain_engine.h"
#include "plaits/resources.h"

using namespace plaits;

struct Ev { double t; int kind; int index; float value, vel; };

static void WriteU32(FILE* f, uint32_t v) { fwrite(&v, 4, 1, f); }
static void WriteU16(FILE* f, uint16_t v) { fwrite(&v, 2, 1, f); }

struct Entry { const char* id; Engine* (*make)(); bool enveloped; int bank; };
// Zeroed memory like the module's statics (some engines leave members uninitialised).
#define MAKE(T) [] () -> Engine* { void* m = calloc(1, sizeof(T)); return new (m) T; }
static const Entry kEngines[] = {
  {"va_vcf", MAKE(VirtualAnalogVCFEngine), false, -1},
  {"phase_distortion", MAKE(PhaseDistortionEngine), false, -1},
  {"six_op_a", MAKE(SixOpEngine), true, 0},
  {"six_op_b", MAKE(SixOpEngine), true, 1},
  {"six_op_c", MAKE(SixOpEngine), true, 2},
  {"wave_terrain", MAKE(WaveTerrainEngine), false, -1},
  {"string_machine", MAKE(StringMachineEngine), false, -1},
  {"chiptune", MAKE(ChiptuneEngine), false, -1},
  {"va", MAKE(VirtualAnalogEngine), false, -1},
  {"waveshaping", MAKE(WaveshapingEngine), false, -1},
  {"fm", MAKE(FMEngine), false, -1},
  {"grain", MAKE(GrainEngine), false, -1},
  {"additive", MAKE(AdditiveEngine), false, -1},
  {"wavetable", MAKE(WavetableEngine), false, -1},
  {"chord", MAKE(ChordEngine), false, -1},
  {"speech", MAKE(SpeechEngine), false, -1},
  {"swarm", MAKE(SwarmEngine), false, -1},
  {"noise", MAKE(NoiseEngine), false, -1},
  {"particle", MAKE(ParticleEngine), false, -1},
  {"string", MAKE(StringEngine), true, -1},
  {"modal", MAKE(ModalEngine), true, -1},
  {"bass_drum", MAKE(BassDrumEngine), true, -1},
  {"snare_drum", MAKE(SnareDrumEngine), true, -1},
  {"hi_hat", MAKE(HiHatEngine), true, -1},
};

int main(int argc, char** argv) {
  if (argc < 4) { fprintf(stderr, "usage: ref_engine <id> <score> <out.wav> [free_run]\n"); return 2; }
  const Entry* entry = 0;
  for (const Entry& e : kEngines) if (!strcmp(e.id, argv[1])) entry = &e;
  if (!entry) { fprintf(stderr, "unknown engine %s\n", argv[1]); return 2; }
  const bool free_run = argc > 4 && atoi(argv[4]) != 0;

  FILE* sf = fopen(argv[2], "r");
  if (!sf) return 1;
  int sr = 48000, block = 16;
  double length = 2.0;
  std::vector<Ev> events;
  char line[512];
  while (fgets(line, sizeof line, sf)) {
    char* hash = strchr(line, '#'); if (hash) *hash = 0;
    char w0[64] = {0}, w1[64] = {0};
    double t; int idx; float v = 1.0f;
    if (sscanf(line, " %63s", w0) != 1) continue;
    if (!strcmp(w0, "sr")) sscanf(line, " sr %d", &sr);
    else if (!strcmp(w0, "block")) sscanf(line, " block %d", &block);
    else if (!strcmp(w0, "length")) sscanf(line, " length %lf", &length);
    else if (sscanf(line, " %lf %63s", &t, w1) == 2) {
      if (!strcmp(w1, "noteon") || !strcmp(w1, "pitch")) {
        float note = 60.0f, vel = 0.8f; int legato = 0;
        sscanf(line, " %*f %*s %f %f %d", &note, &vel, &legato);
        events.push_back({t, !strcmp(w1, "noteon") ? 5 : 7, 0, note, vel});
      } else if (!strcmp(w1, "noteoff")) events.push_back({t, 6, 0, 0, 0});
      else if (!strcmp(w1, "param") && sscanf(line, " %*f %*s %d %f", &idx, &v) == 2) events.push_back({t, 0, idx, v, 0});
    }
  }
  fclose(sf);

  // Engine setup exactly like plaits::Voice::Init + the first engine switch.
  static uint8_t ram[64 * 1024];
  stmlib::BufferAllocator allocator(ram, sizeof ram);
  Engine* e = entry->make();
  allocator.Free();
  e->Init(&allocator);
  e->LoadUserData(entry->bank >= 0 ? fm_patches_table[entry->bank] : NULL);
  e->Reset();
  bool enveloped = entry->enveloped;
  // plaits::Voice sets these every block; the engines leave them uninitialised.
  if (!strcmp(entry->id, "chiptune")) static_cast<ChiptuneEngine*>(e)->set_envelope_shape(ChiptuneEngine::NO_ENVELOPE);
  if (!strcmp(entry->id, "speech")) { static_cast<SpeechEngine*>(e)->set_prosody_amount(0.0f); static_cast<SpeechEngine*>(e)->set_speed(0.0f); }

  float params[3] = {0.5f, 0.5f, 0.5f};
  float pitch = 60.0f, vel = 0.0f;
  bool gate = false, trig = false, note_off = false;
  const long total = long(length * sr);
  std::vector<float> wav;
  float out[kMaxBlockSize], aux[kMaxBlockSize];
  size_t next = 0;
  for (long pos = 0; pos < total; pos += block) {
    const double t = double(pos) / sr;
    while (next < events.size() && events[next].t <= t + 1e-12) {
      const Ev& ev = events[next++];
      if (ev.kind == 0) { if (ev.index >= 0 && ev.index < 3) params[ev.index] = ev.value; }
      else if (ev.kind == 5) { pitch = ev.value; vel = ev.vel; gate = true; trig = true; }
      else if (ev.kind == 6) { if (trig) note_off = true; else gate = false; }
      else if (ev.kind == 7) pitch = ev.value;
    }
    const int n = int(std::min<long>(block, total - pos));
    for (int done = 0; done < n; done += int(kBlockSize)) {
      EngineParameters p;
      if (free_run) p.trigger = TRIGGER_UNPATCHED;
      else p.trigger = (trig ? TRIGGER_RISING_EDGE : TRIGGER_LOW) | ((trig || gate) ? TRIGGER_HIGH : TRIGGER_LOW);
      trig = false;
      p.note = pitch; p.harmonics = params[0]; p.timbre = params[1]; p.morph = params[2];
      p.accent = vel;
      e->Render(p, out, aux, kBlockSize, &enveloped);
      for (size_t i = 0; i < kBlockSize && done + int(i) < n; ++i) { wav.push_back(out[i]); wav.push_back(aux[i]); }
    }
    if (note_off) { gate = false; note_off = false; }
  }

  FILE* f = fopen(argv[3], "wb");
  const uint32_t bytes = uint32_t(wav.size() * 4);
  fwrite("RIFF", 1, 4, f); WriteU32(f, 36 + bytes); fwrite("WAVE", 1, 4, f);
  fwrite("fmt ", 1, 4, f); WriteU32(f, 16); WriteU16(f, 3); WriteU16(f, 2); WriteU32(f, sr);
  WriteU32(f, sr * 8); WriteU16(f, 8); WriteU16(f, 32);
  fwrite("data", 1, 4, f); WriteU32(f, bytes);
  fwrite(wav.data(), 4, wav.size(), f);
  fclose(f);
  return 0;
}
