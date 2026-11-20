// Desktop driver of the any-firmware example: plays the role of "your firmware".
//
//   pc_main <score.txt> <out.wav> [--split] [--trace] [--slow] [--card-latency-us N] [--card-us-per-kb N]
//
// It calls the shell exactly as a device would:
//   - the audio callback (app_clock + app_audio) in blocks of `block` frames (default 32 @ 48 kHz),
//   - the main loop (app_main_loop) between blocks,
//   - app_grid_key for the scripted key presses.
// Time is simulated: one block = block / sr seconds. A main-loop pass takes no time on a fast
// card; with a simulated slow card the pass is blocked for the card's time and the audio
// blocks keep coming meanwhile (see pc_board.cpp).
//
// The score is the same text format as the desktop preview renderer, so ONE file drives both
// (the subset used here):
//   sr 48000 | block 32 | length 4.0 | bpm 120 | samples <dir>
//   <t> grid <x> <y> <z>        a grid key, 0-based, z 1 = press, 0 = release
//   <t> run <0|1>               stop / start the clock (START restarts the tick count at 0)
//   <t> focus <0|1>             the app loses / gets the grid (app_grid_focus); not in the preview score
// Other lines of the preview score (fps, gridsize, input) are accepted and ignored.
//
// Output: <out.wav> is one float32 WAV with every patch output as a channel (MIX, T1..T4); with
// --split each output is also written as a mono file <out>.<NAME>.wav. It prints the sample
// stream's underrun counter, card statistics and the Lua heap peak.

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <algorithm>
#include <string>
#include <vector>

#include "../fd_app.h"
#include "pc_board.h"

namespace {

struct Event {
  double t;
  int kind;                                            // 0 = grid, 1 = run, 2 = focus
  int a, b, c;
};

void W32(FILE* f, uint32_t v) { fwrite(&v, 4, 1, f); }
void W16(FILE* f, uint16_t v) { fwrite(&v, 2, 1, f); }

bool WriteWav(const std::string& path, const std::vector<float>& data, int channels, int sr) {
  FILE* f = fopen(path.c_str(), "wb");
  if (!f) return false;
  const uint32_t bytes = uint32_t(data.size() * 4);
  fwrite("RIFF", 1, 4, f); W32(f, 36 + bytes); fwrite("WAVE", 1, 4, f);
  fwrite("fmt ", 1, 4, f); W32(f, 16); W16(f, 3);       // IEEE float
  W16(f, uint16_t(channels)); W32(f, uint32_t(sr));
  W32(f, uint32_t(sr * channels * 4)); W16(f, uint16_t(channels * 4)); W16(f, 32);
  fwrite("data", 1, 4, f); W32(f, bytes);
  fwrite(data.data(), 4, data.size(), f);
  fclose(f);
  return true;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: %s <score.txt> <out.wav> [--split] [--slow] [--card-latency-us N] [--card-us-per-kb N]\n", argv[0]);
    return 2;
  }
  bool split = false, trace = false;
  uint32_t latencyUs = 0, usPerKb = 0;
  for (int i = 3; i < argc; ++i) {
    if (!strcmp(argv[i], "--split")) split = true;
    else if (!strcmp(argv[i], "--trace")) trace = true;               // print the time of every new underrun
    else if (!strcmp(argv[i], "--slow")) { latencyUs = 25000; usPerKb = 1000; }   // ~25 ms + 1 ms/KB per read: a poor card
    else if (!strcmp(argv[i], "--card-latency-us") && i + 1 < argc) latencyUs = uint32_t(atol(argv[++i]));
    else if (!strcmp(argv[i], "--card-us-per-kb") && i + 1 < argc) usPerKb = uint32_t(atol(argv[++i]));
    else { fprintf(stderr, "unknown option %s\n", argv[i]); return 2; }
  }

  // ---- the score ----
  FILE* sf = fopen(argv[1], "r");
  if (!sf) { fprintf(stderr, "cannot open %s\n", argv[1]); return 1; }
  int sr = 48000, block = 32;
  double bpm = 120.0, length = 2.0;
  std::string samples = "samples";
  std::vector<Event> events;
  char line[512];
  while (fgets(line, sizeof line, sf)) {
    if (char* hash = strchr(line, '#')) *hash = 0;
    char w0[64] = {0}, w1[64] = {0};
    double t;
    if (sscanf(line, " %63s", w0) != 1) continue;
    if (!strcmp(w0, "sr")) sscanf(line, " sr %d", &sr);
    else if (!strcmp(w0, "block")) sscanf(line, " block %d", &block);
    else if (!strcmp(w0, "length")) sscanf(line, " length %lf", &length);
    else if (!strcmp(w0, "bpm")) sscanf(line, " bpm %lf", &bpm);
    else if (!strcmp(w0, "fps") || !strcmp(w0, "gridsize") || !strcmp(w0, "input")) continue;
    else if (!strcmp(w0, "samples")) {
      const char* d = strstr(line, "samples") + 7;
      while (*d == ' ' || *d == '\t') ++d;
      samples = d;
      while (!samples.empty() && strchr("\r\n \t", samples.back())) samples.pop_back();
    } else if (sscanf(line, " %lf %63s", &t, w1) == 2 && !strcmp(w1, "grid")) {
      int x, y, z;
      if (sscanf(line, " %*f %*s %d %d %d", &x, &y, &z) != 3) { fprintf(stderr, "bad grid line: %s", line); return 1; }
      events.push_back(Event{t, 0, x, y, z});
    } else if (sscanf(line, " %lf %63s", &t, w1) == 2 && !strcmp(w1, "run")) {
      int r = 1;
      sscanf(line, " %*f %*s %d", &r);
      events.push_back(Event{t, 1, r, 0, 0});
    } else if (sscanf(line, " %lf %63s", &t, w1) == 2 && !strcmp(w1, "focus")) {
      int f = 1;
      sscanf(line, " %*f %*s %d", &f);
      events.push_back(Event{t, 2, f, 0, 0});
    } else {
      fprintf(stderr, "cannot parse: %s", line);
      return 1;
    }
  }
  fclose(sf);
  if (block < 1) block = 1;
  if (block > 256) block = 256;
  std::stable_sort(events.begin(), events.end(), [](const Event& a, const Event& b) { return a.t < b.t; });

  // ---- bring up the board and the app ----
  pc_board_set_root(samples.c_str());
  pc_board_set_card(latencyUs, usPerKb);
  pc_board_set_time_ms(0);
  app_init(float(sr));
  pc_board_take_cost_us();                             // the start-up listing is not part of the session
  const int nout = app_num_outs();
  std::vector<std::vector<float>> buf(static_cast<size_t>(nout), std::vector<float>(static_cast<size_t>(block)));
  std::vector<float*> outp(static_cast<size_t>(nout));
  for (int c = 0; c < nout; ++c) outp[size_t(c)] = buf[size_t(c)].data();

  // ---- the session ----
  // The clock is the host's 24 PPQN tick count, advanced once per block. (On a device it comes from
  // your tempo source: an internal timer, MIDI clock, or a sync input.)
  const long total = long(length * sr);
  std::vector<float> wav;
  wav.reserve(size_t(total) * size_t(nout));
  size_t next = 0;
  double tickPos = 0.0;
  bool running = true;
  const double ticksPerSample = bpm * 24.0 / (60.0 * double(sr));
  uint32_t lastUnderruns = 0;
  long nextPass = 0;                                   // the main loop is blocked (card!) until this frame
  for (long pos = 0; pos < total; pos += block) {
    const int n = int(std::min<long>(block, total - pos));
    const double t = double(pos) / sr;
    while (next < events.size() && events[next].t <= t + 1e-12) {   // keys arrive "from the grid driver"
      const Event& e = events[next++];
      if (e.kind == 0) {
        app_grid_key(e.a, e.b, e.c);
      } else if (e.kind == 2) {
        app_grid_focus(e.a);
      } else {
        if (e.a && !running) tickPos = 0.0;            // START restarts the count
        running = e.a != 0;
      }
    }
    if (pos >= nextPass) {                             // a main-loop pass
      const uint32_t ms = uint32_t(t * 1000.0 + 0.5);
      pc_board_set_time_ms(ms);
      pc_board_pass_begin();
      app_main_loop(ms);
      const double cost = double(pc_board_take_cost_us()) * 1e-6 * sr;   // frames the card kept the loop busy
      long blocks = long(ceil(cost / block));
      if (blocks < 1) blocks = 1;
      nextPass = pos + blocks * block;
    }
    app_clock(uint32_t(tickPos + 1e-6), running);
    app_audio(outp.data(), n);                         // the audio interrupt
    if (running) tickPos += ticksPerSample * n;
    if (trace) {
      fd_smp_stats_t s;
      fd_smp_get_stats(&s);
      if (s.underruns != lastUnderruns) printf("underrun at %.4f s (total %u)\n", t, s.underruns);
      lastUnderruns = s.underruns;
    }
    for (int i = 0; i < n; ++i)
      for (int c = 0; c < nout; ++c) wav.push_back(buf[size_t(c)][size_t(i)]);
  }

  fd_smp_stats_t st;
  fd_smp_get_stats(&st);
  pc_board_stats_t bs;
  pc_board_get_stats(&bs);
  uint32_t arena = 0, used = 0, peak = 0;
  fd_lua_get_stats(&arena, &used, &peak);
  bool finite = true;
  for (float v : wav) finite &= std::isfinite(v);
  printf("underruns %u\n", st.underruns);
  printf("card reads %u (%u bytes), largest read %u bytes, most reads in one pass %u, ring reads %u, span reads %u, ring restarts %u, io errors %u\n",
         bs.reads, bs.bytes, bs.max_read_bytes, bs.max_reads_per_pass, st.ring_reads, st.span_reads, st.ring_restarts, st.io_errors);
  printf("lua heap peak %u bytes of %u (in use at the end %u)\n", peak, arena, used);
  printf("RAM: Patch %u bytes, sample stream %u bytes, Lua arena %u bytes\n", app_patch_bytes(), fd_smp_ram_bytes(), arena);
  printf("led frames sent %u, dropped keys %u, output finite %d\n", bs.led_frames, app_dropped_keys(), finite ? 1 : 0);

  app_exit();
  const std::string out = argv[2];
  if (!WriteWav(out, wav, nout, sr)) { fprintf(stderr, "cannot write %s\n", out.c_str()); return 1; }
  if (split) {
    const std::string stem = out.size() > 4 && out.substr(out.size() - 4) == ".wav" ? out.substr(0, out.size() - 4) : out;
    for (int c = 0; c < nout; ++c) {
      std::vector<float> mono(wav.size() / size_t(nout));
      for (size_t i = 0; i < mono.size(); ++i) mono[i] = wav[i * size_t(nout) + size_t(c)];
      WriteWav(stem + "." + app_out_name(c) + ".wav", mono, 1, sr);
    }
  }
  return 0;
}
