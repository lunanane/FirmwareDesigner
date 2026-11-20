// Reference for the plaits.lpg node: the ORIGINAL plaits::Voice (engine +
// limiter + low-pass gate + envelopes), pristine upstream sources. The score is
// the one read by ref_engine.cpp; the gate is a trigger level, the Voice delays
// it by 5 blocks internally (kTriggerDelay), so the FD side gets its note events
// 5 chunks later. Output: float WAV, 2 channels = the Voice's int16 out / aux
// (as -frame / 32767 so that it is comparable with the node, which does not
// invert).
//   ref_voice <engine index> <score> <out.wav> [chiptune_envelope_shape]
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <vector>

#include "plaits/dsp/voice.h"

using namespace plaits;
struct Ev { double t; int kind; int index; float value; };
static void WriteU32(FILE* f, uint32_t v) { fwrite(&v, 4, 1, f); }
static void WriteU16(FILE* f, uint16_t v) { fwrite(&v, 2, 1, f); }

int main(int argc, char** argv) {
  if (argc < 4) return 2;
  const int engine = atoi(argv[1]);
  FILE* sf = fopen(argv[2], "r");
  if (!sf) return 1;
  int sr = 48000, block = 12;
  double length = 1.0;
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
      if (!strcmp(w1, "noteon")) { float note = 60; sscanf(line, " %*f %*s %f", &note); events.push_back({t, 5, 0, note}); }
      else if (!strcmp(w1, "pitch")) { float note = 60; sscanf(line, " %*f %*s %f", &note); events.push_back({t, 7, 0, note}); }
      else if (!strcmp(w1, "noteoff")) events.push_back({t, 6, 0, 0});
      else if (!strcmp(w1, "param") && sscanf(line, " %*f %*s %d %f", &idx, &v) == 2) events.push_back({t, 0, idx, v});
    }
  }
  fclose(sf);

  static uint8_t ram[128 * 1024];
  stmlib::BufferAllocator allocator(ram, sizeof ram);
  static Voice voice;
  voice.Init(&allocator);

  Patch patch = {};
  Modulations mod = {};
  patch.engine = engine;
  patch.lpg_colour = 0.5f;
  patch.decay = 0.5f;
  patch.harmonics = patch.timbre = patch.morph = 0.5f;
  patch.note = 48.0f;
  // chiptune: the voice puts the timbre-modulation amount into the envelope
  // shape when a trigger is patched and TIMBRE is not.
  patch.timbre_modulation_amount = argc > 4 ? atof(argv[4]) : 0.0f;
  mod.trigger_patched = true;
  mod.level_patched = false;
  mod.engine = 0.0f;

  const long total = long(length * sr);
  std::vector<float> wav;
  size_t next = 0;
  bool gate = false;
  for (long pos = 0; pos < total; pos += block) {
    const double t = double(pos) / sr;
    while (next < events.size() && events[next].t <= t + 1e-12) {
      const Ev& ev = events[next++];
      if (ev.kind == 0) {
        if (ev.index == 0) patch.harmonics = ev.value;
        else if (ev.index == 1) patch.timbre = ev.value;
        else if (ev.index == 2) patch.morph = ev.value;
        else if (ev.index == 3) patch.decay = ev.value;
      } else if (ev.kind == 5) { patch.note = ev.value; gate = true; }
      else if (ev.kind == 7) patch.note = ev.value;
      else if (ev.kind == 6) gate = false;
    }
    const int n = int(std::min<long>(block, total - pos));
    for (int done = 0; done < n; done += int(kBlockSize)) {
      mod.trigger = gate ? 1.0f : 0.0f;
      Voice::Frame frames[kMaxBlockSize];
      voice.Render(patch, mod, frames, kBlockSize);
      for (size_t i = 0; i < kBlockSize && done + int(i) < n; ++i) {
        wav.push_back(-frames[i].out / 32767.0f);
        wav.push_back(-frames[i].aux / 32767.0f);
      }
    }
  }
  if (voice.active_engine() != engine) { fprintf(stderr, "engine %d != %d\n", voice.active_engine(), engine); return 3; }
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
