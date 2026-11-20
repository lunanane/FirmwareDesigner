// A desktop implementation of board.h with plain stdio: the model for your own board.c.
//
// Two things make it a useful test bench instead of a plain wrapper:
//   - the clock is SIMULATED (pc_main sets it from the number of audio frames rendered), so a run
//     is deterministic and does not depend on how fast the PC is;
//   - the card is SIMULATED: every read charges simulated time (latency + per-KB cost), and
//     pc_main keeps the main loop blocked for that long while audio keeps running. A slow card
//     therefore produces exactly the underruns a slow SD card would.

#include <dirent.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

#include "../board.h"
#include "pc_board.h"

namespace {

constexpr int kMaxHandles = 16;
FILE* g_file[kMaxHandles];
char g_root[512] = "samples";
uint32_t g_ms = 0;
uint32_t g_latencyUs = 0, g_usPerKb = 0;
uint64_t g_costUs = 0;
uint32_t g_readsThisPass = 0;
pc_board_stats_t g_stats;

}  // namespace

extern "C" {

void pc_board_set_root(const char* dir) { snprintf(g_root, sizeof g_root, "%s", dir); }
void pc_board_set_time_ms(uint32_t ms) { g_ms = ms; }
void pc_board_set_card(uint32_t latency_us, uint32_t us_per_kb) { g_latencyUs = latency_us; g_usPerKb = us_per_kb; }
uint64_t pc_board_take_cost_us(void) { const uint64_t c = g_costUs; g_costUs = 0; return c; }
void pc_board_pass_begin(void) { g_readsThisPass = 0; }
void pc_board_get_stats(pc_board_stats_t* s) { *s = g_stats; }

uint32_t board_millis(void) { return g_ms; }

void board_log(const char* line) { fprintf(stderr, "%s\n", line); }

const char* board_sample_root(void) { return g_root; }

int board_fs_open(const char* path, uint32_t* size) {
  for (int h = 0; h < kMaxHandles; ++h) {
    if (g_file[h]) continue;
    FILE* f = fopen(path, "rb");
    if (!f) return -1;
    fseek(f, 0, SEEK_END);
    *size = uint32_t(ftell(f));
    g_file[h] = f;
    return h;
  }
  return -1;                                           // out of handles
}

int32_t board_fs_read(int h, uint32_t offset, void* buf, uint32_t n) {
  if (h < 0 || h >= kMaxHandles || !g_file[h]) return -1;
  if (fseek(g_file[h], long(offset), SEEK_SET) != 0) return -1;
  const size_t got = fread(buf, 1, n, g_file[h]);
  g_costUs += g_latencyUs + uint64_t(got) * g_usPerKb / 1024u;
  ++g_stats.reads;
  g_stats.bytes += uint32_t(got);
  if (got > g_stats.max_read_bytes) g_stats.max_read_bytes = uint32_t(got);
  if (++g_readsThisPass > g_stats.max_reads_per_pass) g_stats.max_reads_per_pass = g_readsThisPass;
  return int32_t(got);
}

void board_fs_close(int h) {
  if (h < 0 || h >= kMaxHandles || !g_file[h]) return;
  fclose(g_file[h]);
  g_file[h] = nullptr;
}

int board_fs_list(const char* dir, board_list_cb cb, void* ctx) {
  DIR* d = opendir(dir);
  if (!d) return -1;
  ++g_stats.lists;
  while (dirent* e = readdir(d)) {
    char p[1024];
    snprintf(p, sizeof p, "%s/%s", dir, e->d_name);
    struct stat st;
    const int isDir = stat(p, &st) == 0 && S_ISDIR(st.st_mode);
    if (cb(e->d_name, isDir, ctx)) break;
  }
  closedir(d);
  return 0;
}

void board_grid_send(const uint8_t*, int, int) { ++g_stats.led_frames; }

}  // extern "C"
