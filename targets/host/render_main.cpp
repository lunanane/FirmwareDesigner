// Host target shell: offline renderer for any generated Patch.
//
//   render <score.txt> <out.wav> [frames.bin|-] [grid.bin]
//                                    render a score to a 32-bit float WAV, the
//                                    screen pages (if any) to frames.bin and the
//                                    grid LEDs (if the patch has a grid) to grid.bin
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
//   fps 20            screen frames per second (default 20)
//   <t> turn <ui input> <steps>     an encoder (ui.encoder) turned
//   <t> press <ui input> <0|1>      an encoder / button pressed or released
//   <t> noteon <note> [vel] [legato] io.note: MIDI semitones (60 = C4, fractions ok), velocity 0..1
//                                    (default 0.8), legato 0|1 (default 0: fires trig). A patch without
//                                    io.note ignores notes (the hermod target maps them to trigger 0).
//   <t> noteoff                      io.note: gate low
//   <t> pitch <note>                 io.note: glide / pitch CV while a note holds
//   samples <dir>                    the sample library (sample.player, scripts): one subfolder per
//                                    folder, *.wav inside (default $FD_SAMPLES, else ./samples)
//   gridsize <cols> <rows>           the grid (default 16 8)
//   <t> grid <x> <y> <z>             a grid key, 0-based, z 1 = press, 0 = release
//   bpm <x>                          the clock of a patch with a seq.transport node (default 120)
//   <t> run <0|1>                    stop / start that clock (default: running from tick 0; START
//                                    restarts the tick count at 0, like the hermod)
// Events take effect at the first block starting at or after time t.
//
// frames.bin: "FDFR", u16 pages, u16 fps, u16 w, u16 h per page, then per
// frame and page one byte (0 = unchanged, 1 = w*h grey bytes follow).
// grid.bin: "FDGR", u16 cols, u16 rows, u16 fps, then per frame one byte
// (0 = unchanged, 1 = cols*rows LED levels 0..15 follow, row by row).
// Screen and grid frames are taken at fps, after each ui().
//
// The including main.cpp defines FD_PATCH_NS and includes the patch first.

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <algorithm>
#include <string>
#include <vector>

#include "fd/canvas.h"
#include "fd/grid.h"

typedef FD_PATCH_NS::Patch Patch;

// The sample library root for runtime/src/host/samples.cc (score "samples").
namespace fd {
namespace host {
const char* sampleRoot = nullptr;
}
}  // namespace fd

namespace {

struct Event {
  double t;
  int kind;  // 0 = param, 1 = trig, 2 = cv, 3 = turn, 4 = press, 5 = noteon, 6 = noteoff, 7 = pitch, 8 = grid, 9 = run
  int index;
  float value;
  float vel;     // noteon
  int legato;    // noteon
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

// Grid frames: only patches with grid nodes have Patch::grid().
template <class P>
void GridFrame(P& p, FILE* f, std::vector<uint8_t>& last) {
  if constexpr (P::kHasGrid) {
    fd::GridDevice& g = p.grid();
    std::vector<uint8_t> cur(size_t(g.cols * g.rows));
    for (int y = 0; y < g.rows; ++y)
      for (int x = 0; x < g.cols; ++x) cur[size_t(y * g.cols + x)] = g.level[y][x];
    g.dirty = false;
    if (!f) return;
    const bool same = cur == last;
    fputc(same ? 0 : 1, f);
    if (!same) { fwrite(cur.data(), 1, cur.size(), f); last = cur; }
  } else {
    (void)p; (void)f; (void)last;
  }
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
  int sr = 48000, block = 16, fps = 20, gridCols = 16, gridRows = 8;
  double bpm = 120.0;
  static std::string sampleDir;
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
    else if (!strcmp(w0, "fps")) sscanf(line, " fps %d", &fps);
    else if (!strcmp(w0, "bpm")) sscanf(line, " bpm %lf", &bpm);
    else if (!strcmp(w0, "gridsize")) sscanf(line, " gridsize %d %d", &gridCols, &gridRows);
    else if (!strcmp(w0, "samples")) {
      const char* d = strstr(line, "samples") + 7;          // the rest of the line: paths may contain spaces
      while (*d == ' ' || *d == '\t') ++d;
      std::string v = d;
      while (!v.empty() && (v.back() == '\n' || v.back() == '\r' || v.back() == ' ' || v.back() == '\t')) v.pop_back();
      if (!v.empty()) sampleDir = v;
    }
    else if (!strcmp(w0, "input")) {
      if (sscanf(line, " input %63s %f", w1, &v) >= 1 && !strcmp(w1, "sine")) input_hz = v;
    } else if (sscanf(line, " %lf %63s", &t, w1) == 2 && (!strcmp(w1, "noteon") || !strcmp(w1, "noteoff") || !strcmp(w1, "pitch"))) {
      float note = 60.0f, vel = 0.8f;
      int legato = 0;
      Event e = {t, 6, 0, 0.0f, 0.0f, 0};
      if (!strcmp(w1, "noteoff")) {
      } else if (sscanf(line, " %*f %*s %f %f %d", &note, &vel, &legato) >= 1) {
        e.kind = !strcmp(w1, "pitch") ? 7 : 5;
        e.value = note; e.vel = vel; e.legato = legato;
      } else {
        fprintf(stderr, "%s:%d: %s needs a note number\n", argv[1], lineno, w1);
        return 1;
      }
      events.push_back(e);
    } else if (sscanf(line, " %lf %63s", &t, w1) == 2 && !strcmp(w1, "grid")) {
      int x, y, z;
      if (sscanf(line, " %*f %*s %d %d %d", &x, &y, &z) != 3) {
        fprintf(stderr, "%s:%d: grid needs x y z\n", argv[1], lineno);
        return 1;
      }
      events.push_back(Event{t, 8, x, float(y), 0.0f, z});
    } else if (sscanf(line, " %lf %63s %d %f", &t, w1, &idx, &v) >= 3) {
      static const char* const kKinds[] = {"param", "trig", "cv", "turn", "press", "run"};
      int kind = -1;
      for (int k = 0; k < 6; ++k) if (!strcmp(w1, kKinds[k])) kind = k;
      if (kind == 5) kind = 9;          // run
      Event e = {t, kind, idx, v, 0.0f, 0};
      if (kind < 0) {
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

  // FD_SEED: instance seed (fd::Context::seed), added to nodes' seed props; default 0 = none.
  if (!sampleDir.empty()) fd::host::sampleRoot = sampleDir.c_str();
  patch.gridSize(gridCols, gridRows);
  const char* seedEnv = getenv("FD_SEED");
  patch.init(float(sr), seedEnv ? (uint32_t)strtoul(seedEnv, nullptr, 0) : 0u);

  const int nin = Patch::kNumAudioIn > 0 ? Patch::kNumAudioIn : 1;
  const int nout = Patch::kNumAudioOut > 0 ? Patch::kNumAudioOut : 1;
  std::vector<float> inbuf(nin * FD_MAX_BLOCK, 0.0f), outbuf(nout * FD_MAX_BLOCK, 0.0f);
  std::vector<const float*> inp(nin);
  std::vector<float*> outp(nout);
  for (int c = 0; c < nin; ++c) inp[c] = &inbuf[c * FD_MAX_BLOCK];
  for (int c = 0; c < nout; ++c) outp[c] = &outbuf[c * FD_MAX_BLOCK];

  // Screen pages: one canvas each, all drawn every frame (allPages).
  const int npages = Patch::kNumPages;
  std::vector<std::vector<uint8_t>> pix(npages), last(npages);
  std::vector<fd::Canvas> canvas(npages);
  std::vector<fd::Canvas*> pagePtr(npages > 0 ? npages : 1, nullptr);
  for (int k = 0; k < npages; ++k) {
    pix[k].assign(size_t(Patch::kPages[k].w * Patch::kPages[k].h), 0);
    canvas[k] = fd::Canvas{pix[k].data(), Patch::kPages[k].w, Patch::kPages[k].h};
    pagePtr[k] = &canvas[k];
  }
  FILE* frames = argc >= 4 && npages > 0 && strcmp(argv[3], "-") ? fopen(argv[3], "wb") : nullptr;
  FILE* gridf = argc >= 5 && Patch::kHasGrid ? fopen(argv[4], "wb") : nullptr;
  if (gridf) {
    fwrite("FDGR", 1, 4, gridf);
    WriteU16(gridf, uint16_t(gridCols));
    WriteU16(gridf, uint16_t(gridRows));
    WriteU16(gridf, uint16_t(fps));
  }
  std::vector<uint8_t> gridLast;
  if (frames) {
    fwrite("FDFR", 1, 4, frames);
    WriteU16(frames, uint16_t(npages));
    WriteU16(frames, uint16_t(fps));
    for (int k = 0; k < npages; ++k) { WriteU16(frames, uint16_t(Patch::kPages[k].w)); WriteU16(frames, uint16_t(Patch::kPages[k].h)); }
  }
  long frame = 0;

  const long total = long(length * sr);
  std::vector<float> wav;
  wav.reserve(size_t(total) * nout);
  size_t next = 0;
  double phase = 0.0;
  // The transport (fd/transport.h): a tick count (24 PPQN) advanced per block, handed to the patch
  // before every block, like the hermod's audio context does.
  double tickPos = 0.0;
  bool running = true;
  const double ticksPerSample = bpm * 24.0 / (60.0 * double(sr));
  for (long pos = 0; pos < total; pos += block) {
    const int n = int(std::min<long>(block, total - pos));
    const double t = double(pos) / sr;
    while (next < events.size() && events[next].t <= t + 1e-12) {
      const Event& e = events[next++];
      if (e.kind == 1) patch.trigger(e.index, e.value);
      else if (e.kind == 2) patch.setCv(e.index, e.value);
      else if (e.kind == 3) patch.uiTurn(e.index, int(e.value));
      else if (e.kind == 4) patch.uiPress(e.index, e.value != 0.0f);
      else if (e.kind == 5) patch.noteOn(e.value, e.vel, e.legato != 0);
      else if (e.kind == 6) patch.noteOff();
      else if (e.kind == 7) patch.setPitch(e.value);
      else if (e.kind == 8) patch.gridKey(e.index, int(e.value), e.legato);
      else if (e.kind == 9) {
        if (e.index && !running) tickPos = 0.0;      // START: the count restarts
        running = e.index != 0;
      }
      else patch.setParam(e.index, e.value);
    }
    // The screen tick: before the block that starts at or after each frame.
    if (fps > 0 && t + 1e-12 >= double(frame) / fps) {
      for (int k = 0; k < npages; ++k) canvas[k].clear();
      patch.uiTime(uint32_t(t * 1000.0 + 0.5));
      patch.ui(pagePtr.data(), true);
      GridFrame(patch, gridf, gridLast);
      for (int k = 0; frames && k < npages; ++k) {
        const bool same = pix[k] == last[k];
        fputc(same ? 0 : 1, frames);
        if (!same) { fwrite(pix[k].data(), 1, pix[k].size(), frames); last[k] = pix[k]; }
      }
      ++frame;
    }
    for (int i = 0; i < n; ++i) {
      const float s = input_hz > 0.0f ? float(sin(phase)) * 0.5f : 0.0f;
      phase += 2.0 * M_PI * input_hz / sr;
      for (int c = 0; c < nin; ++c) inbuf[c * FD_MAX_BLOCK + i] = s;
    }
    patch.transport(uint32_t(tickPos + 1e-6), running);
    patch.process(inp.data(), outp.data(), n);
    if (running) tickPos += ticksPerSample * n;
    for (int i = 0; i < n; ++i)
      for (int c = 0; c < nout; ++c) wav.push_back(outbuf[c * FD_MAX_BLOCK + i]);
  }
  if (frames) fclose(frames);
  if (gridf) fclose(gridf);
  if (!WriteWav(argv[2], wav, nout, sr)) {
    fprintf(stderr, "cannot write %s\n", argv[2]);
    return 1;
  }
  return 0;
}
