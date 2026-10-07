// Host target shell: offline renderer for any generated Patch.
//
//   render <score.txt> <out.wav>     render a score to a 32-bit float WAV
//   render --info                    print the patch interface as JSON
//
// Score format, one event per line ('#' starts a comment):
//   sr 48000          sample rate (default 48000)
//   block 16          block size (default 16, max FD_MAX_BLOCK)
//   length 2.0        seconds to render (default 2)
//   input sine 110    audio inputs: "sine <hz>" or "silence" (default)
//   <t> param <index> <value>
//   <t> trig <index> [velocity]
//   <t> cv <index> <volts>
// Events take effect at the first block starting at or after time t.
//
// The including main.cpp defines FD_PATCH_NS and includes the patch first.

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <algorithm>
#include <string>
#include <vector>

typedef FD_PATCH_NS::Patch Patch;

namespace {

struct Event {
  double t;
  int kind;  // 0 = param, 1 = trig, 2 = cv
  int index;
  float value;
};

void WriteU32(FILE* f, uint32_t v) { fwrite(&v, 4, 1, f); }
void WriteU16(FILE* f, uint16_t v) { fwrite(&v, 2, 1, f); }

bool WriteWav(const char* path, const std::vector<float>& data, int channels, int sr) {
  FILE* f = fopen(path, "wb");
  if (!f) return false;
  const uint32_t bytes = uint32_t(data.size() * 4);
  fwrite("RIFF", 1, 4, f); WriteU32(f, 36 + bytes); fwrite("WAVE", 1, 4, f);
  fwrite("fmt ", 1, 4, f); WriteU32(f, 16); WriteU16(f, 3);  // IEEE float
  WriteU16(f, uint16_t(channels)); WriteU32(f, uint32_t(sr));
  WriteU32(f, uint32_t(sr * channels * 4)); WriteU16(f, uint16_t(channels * 4)); WriteU16(f, 32);
  fwrite("data", 1, 4, f); WriteU32(f, bytes);
  fwrite(data.data(), 4, data.size(), f);
  fclose(f);
  return true;
}

void JsonString(const char* s) {
  putchar('"');
  for (; *s; ++s) {
    if (*s == '"' || *s == '\\') putchar('\\');
    putchar(*s);
  }
  putchar('"');
}

int PrintInfo() {
  printf("{\"audioIn\": %d, \"audioOut\": %d, \"params\": [", Patch::kNumAudioIn, Patch::kNumAudioOut);
  for (int i = 0; i < Patch::kNumParams; ++i) {
    const fd::ParamInfo& p = Patch::kParams[i];
    printf("%s{\"name\": ", i ? ", " : "");
    JsonString(p.name);
    printf(", \"min\": %.9g, \"max\": %.9g, \"default\": %.9g}", p.min, p.max, p.def);
  }
  printf("], \"triggers\": [");
  for (int i = 0; i < Patch::kNumTriggers; ++i) {
    printf("%s", i ? ", " : "");
    JsonString(Patch::kTriggers[i].name);
  }
  printf("]}\n");
  return 0;
}

}  // namespace

static Patch patch;  // can be large: keep it off the stack

int main(int argc, char** argv) {
  if (argc >= 2 && !strcmp(argv[1], "--info")) return PrintInfo();
  if (argc < 3) {
    fprintf(stderr, "usage: %s <score.txt> <out.wav> | --info\n", argv[0]);
    return 2;
  }
  FILE* sf = fopen(argv[1], "r");
  if (!sf) {
    fprintf(stderr, "cannot open %s\n", argv[1]);
    return 1;
  }
  int sr = 48000, block = 16;
  double length = 2.0;
  float input_hz = 0.0f;
  std::vector<Event> events;
  char line[512];
  int lineno = 0;
  while (fgets(line, sizeof line, sf)) {
    ++lineno;
    char* hash = strchr(line, '#');
    if (hash) *hash = 0;
    char w0[64] = {0}, w1[64] = {0};
    double t;
    int idx;
    float v = 1.0f;
    if (sscanf(line, " %63s", w0) != 1) continue;
    if (!strcmp(w0, "sr")) sscanf(line, " sr %d", &sr);
    else if (!strcmp(w0, "block")) sscanf(line, " block %d", &block);
    else if (!strcmp(w0, "length")) sscanf(line, " length %lf", &length);
    else if (!strcmp(w0, "input")) {
      if (sscanf(line, " input %63s %f", w1, &v) >= 1 && !strcmp(w1, "sine")) input_hz = v;
    } else if (sscanf(line, " %lf %63s %d %f", &t, w1, &idx, &v) >= 3) {
      Event e = {t, !strcmp(w1, "trig") ? 1 : !strcmp(w1, "cv") ? 2 : 0, idx, v};
      if (strcmp(w1, "trig") && strcmp(w1, "param") && strcmp(w1, "cv")) {
        fprintf(stderr, "%s:%d: unknown event '%s'\n", argv[1], lineno, w1);
        return 1;
      }
      events.push_back(e);
    } else {
      fprintf(stderr, "%s:%d: cannot parse: %s\n", argv[1], lineno, line);
      return 1;
    }
  }
  fclose(sf);
  if (block < 1) block = 1;
  if (block > FD_MAX_BLOCK) block = FD_MAX_BLOCK;
  std::stable_sort(events.begin(), events.end(),
                   [](const Event& a, const Event& b) { return a.t < b.t; });

  patch.init(float(sr));

  const int nin = Patch::kNumAudioIn > 0 ? Patch::kNumAudioIn : 1;
  const int nout = Patch::kNumAudioOut > 0 ? Patch::kNumAudioOut : 1;
  std::vector<float> inbuf(nin * FD_MAX_BLOCK, 0.0f), outbuf(nout * FD_MAX_BLOCK, 0.0f);
  std::vector<const float*> inp(nin);
  std::vector<float*> outp(nout);
  for (int c = 0; c < nin; ++c) inp[c] = &inbuf[c * FD_MAX_BLOCK];
  for (int c = 0; c < nout; ++c) outp[c] = &outbuf[c * FD_MAX_BLOCK];

  const long total = long(length * sr);
  std::vector<float> wav;
  wav.reserve(size_t(total) * nout);
  size_t next = 0;
  double phase = 0.0;
  for (long pos = 0; pos < total; pos += block) {
    const int n = int(std::min<long>(block, total - pos));
    const double t = double(pos) / sr;
    while (next < events.size() && events[next].t <= t + 1e-12) {
      const Event& e = events[next++];
      if (e.kind == 1) patch.trigger(e.index, e.value);
      else if (e.kind == 2) patch.setCv(e.index, e.value);
      else patch.setParam(e.index, e.value);
    }
    for (int i = 0; i < n; ++i) {
      const float s = input_hz > 0.0f ? float(sin(phase)) * 0.5f : 0.0f;
      phase += 2.0 * M_PI * input_hz / sr;
      for (int c = 0; c < nin; ++c) inbuf[c * FD_MAX_BLOCK + i] = s;
    }
    patch.process(inp.data(), outp.data(), n);
    for (int i = 0; i < n; ++i)
      for (int c = 0; c < nout; ++c) wav.push_back(outbuf[c * FD_MAX_BLOCK + i]);
  }
  if (!WriteWav(argv[2], wav, nout, sr)) {
    fprintf(stderr, "cannot write %s\n", argv[2]);
    return 1;
  }
  return 0;
}
