// A native driver for the Hermod app shell (targets/hermod/hxp_shell.cpp), for test/hermod_target.mjs.
//
// It stands in for the firmware: it takes the plugin descriptor, creates the instance, and calls the hxp_app_t
// functions the way hxp_abi.h says (transport + render_multi per block from the audio context, ui and the grid
// from the main loop). The shell and the patch are compiled natively together with the host sample library and
// script runtime, so the whole app runs: the output can be compared with the host preview (render_main.cpp)
// of the same graph and score.
//
//   driver <score.txt> <out.wav> [grid.txt]
//
// Score lines (a subset of render_main.cpp's): length, block, fps, bpm, samples <dir>, gridsize,
// "<t> grid x y z", "<t> run 0|1", and the driver's own "<t> focus 0|1" (grid_focus).
// Prints, on stdout, one line per check: "desc ...", "leds ...", "focus ...". grid.txt gets the LED frame
// (16 lines of 16 hex digits) after every ui() that reported dirty.
//
// Included after the shell (one translation unit), so it sees the shell's `hxp_plugin`.

#include <math.h>
#include <stdio.h>
#include <stdlib.h>

#include <algorithm>
#include <string>
#include <vector>

namespace fd {
namespace host {
const char* sampleRoot = nullptr;
}
}  // namespace fd

namespace {
struct Ev {
  double t;
  int kind;                 // 0 grid, 1 run, 2 focus
  int x, y, z;
};

void U32(FILE* f, uint32_t v) { fwrite(&v, 4, 1, f); }
void U16(FILE* f, uint16_t v) { fwrite(&v, 2, 1, f); }
}  // namespace

alignas(8) static unsigned char g_state[1 << 16];

int main(int argc, char** argv) {
  if (argc < 3) return 2;
  FILE* sf = fopen(argv[1], "r");
  if (!sf) return 1;
  const hxp_desc_t* d = &hxp_plugin;
  const hxp_app_t* app = d->app;
  printf("desc abi=%u state=%u flags=%u maxv=%u nparams=%u app=%d\n", d->abi, d->state_bytes, d->flags, d->max_voices, d->num_params, app ? 1 : 0);
  if (!app) return 3;
  printf("app outs=%u flags=%u names=", app->num_outs, app->flags);
  for (int k = 0; k < app->num_outs; ++k) printf("%s%s", k ? "," : "", app->out_names[k]);
  printf("\n");
  if (d->state_bytes > sizeof g_state) return 4;

  int block = 16, fps = 20, cols = 16, rows = 8;
  double length = 2.0, bpm = 120.0;
  static std::string dir;
  std::vector<Ev> evs;
  char line[512];
  while (fgets(line, sizeof line, sf)) {
    char* h = strchr(line, '#');
    if (h) *h = 0;
    char w0[64] = {0}, w1[64] = {0};
    double t;
    if (sscanf(line, " %63s", w0) != 1) continue;
    if (!strcmp(w0, "length")) sscanf(line, " length %lf", &length);
    else if (!strcmp(w0, "block")) sscanf(line, " block %d", &block);
    else if (!strcmp(w0, "fps")) sscanf(line, " fps %d", &fps);
    else if (!strcmp(w0, "bpm")) sscanf(line, " bpm %lf", &bpm);
    else if (!strcmp(w0, "gridsize")) sscanf(line, " gridsize %d %d", &cols, &rows);
    else if (!strcmp(w0, "samples")) {
      std::string v = strstr(line, "samples") + 7;
      while (!v.empty() && (v[0] == ' ' || v[0] == '\t')) v.erase(0, 1);
      while (!v.empty() && (v.back() == '\n' || v.back() == '\r' || v.back() == ' ')) v.pop_back();
      dir = v;
    } else if (sscanf(line, " %lf %63s", &t, w1) == 2) {
      int x = 0, y = 0, z = 0;
      if (!strcmp(w1, "grid") && sscanf(line, " %*f %*s %d %d %d", &x, &y, &z) == 3) evs.push_back({t, 0, x, y, z});
      else if (!strcmp(w1, "run") && sscanf(line, " %*f %*s %d", &z) == 1) evs.push_back({t, 1, 0, 0, z});
      else if (!strcmp(w1, "focus") && sscanf(line, " %*f %*s %d", &z) == 1) evs.push_back({t, 2, 0, 0, z});
    }
  }
  fclose(sf);
  std::stable_sort(evs.begin(), evs.end(), [](const Ev& a, const Ev& b) { return a.t < b.t; });
  if (!dir.empty()) fd::host::sampleRoot = dir.c_str();
  const int sr = 48000;
  if (block > HXP_MAX_BLOCK) block = HXP_MAX_BLOCK;

  d->init(g_state, float(sr));
  app->grid_size(g_state, cols, rows);
  const int nout = app->num_outs;
  std::vector<float> buf(size_t(nout) * HXP_MAX_BLOCK);
  std::vector<float*> outs(static_cast<size_t>(nout), nullptr);
  for (int c = 0; c < nout; ++c) outs[size_t(c)] = &buf[size_t(c) * HXP_MAX_BLOCK];
  std::vector<float> wav;
  FILE* gf = argc >= 4 ? fopen(argv[3], "wb") : nullptr;

  const long total = long(length * sr);
  double tickPos = 0.0;
  bool running = true;
  const double tps = bpm * 24.0 / (60.0 * sr);
  size_t next = 0;
  long frame = 0;
  int ledDirty = 0, ledFrames = 0, firstDirty = -1, secondDirty = -1;
  for (long pos = 0; pos < total; pos += block) {
    const int n = int(std::min<long>(block, total - pos));
    const double t = double(pos) / sr;
    while (next < evs.size() && evs[next].t <= t + 1e-12) {
      const Ev& e = evs[next++];
      if (e.kind == 0) app->grid_key(g_state, e.x, e.y, e.z);
      else if (e.kind == 1) {
        if (e.z && !running) tickPos = 0.0;
        running = e.z != 0;
      } else app->grid_focus(g_state, e.z);
    }
    if (fps > 0 && t + 1e-12 >= double(frame) / fps) {          // the main loop: ui, then the LEDs
      app->ui(g_state, uint32_t(t * 1000.0 + 0.5));
      int dirty = 0;
      const uint8_t* leds = app->grid_leds(g_state, &dirty);
      if (frame == 0) firstDirty = dirty;
      if (frame == 1) secondDirty = dirty;
      if (dirty && gf) {
        for (int y = 0; y < 16; ++y) {
          for (int x = 0; x < 16; ++x) fputc("0123456789abcdef"[leds[y * 16 + x] & 15], gf);
          fputc('\n', gf);
        }
        fputc('\n', gf);
        ++ledFrames;
      }
      ledDirty += dirty;
      ++frame;
    }
    app->transport(g_state, uint32_t(tickPos + 1e-6), running ? 1 : 0);      // the audio context
    app->render_multi(g_state, outs.data(), n);
    if (running) tickPos += tps * n;
    for (int i = 0; i < n; ++i)
      for (int c = 0; c < nout; ++c) wav.push_back(buf[size_t(c) * HXP_MAX_BLOCK + size_t(i)]);
  }
  if (gf) fclose(gf);
  printf("leds first_dirty=%d second_dirty=%d dirty_frames=%d\n", firstDirty, secondDirty, ledDirty);

  FILE* f = fopen(argv[2], "wb");
  if (!f) return 5;
  const uint32_t bytes = uint32_t(wav.size() * 4);
  fwrite("RIFF", 1, 4, f); U32(f, 36 + bytes); fwrite("WAVE", 1, 4, f);
  fwrite("fmt ", 1, 4, f); U32(f, 16); U16(f, 3); U16(f, uint16_t(nout)); U32(f, uint32_t(sr));
  U32(f, uint32_t(sr * nout * 4)); U16(f, uint16_t(nout * 4)); U16(f, 32);
  fwrite("data", 1, 4, f); U32(f, bytes);
  fwrite(wav.data(), 4, wav.size(), f);
  fclose(f);
  return 0;
}
