// The generic app shell (fd_app.h). Everything a device shell must do for a grid app, and
// nothing that depends on a particular board:
//
//   - build the Patch in static storage (placement new, no heap, no static constructors),
//   - run the audio side (transport, then process) in the audio context, in pieces the
//     Patch accepts (FD_MAX_BLOCK),
//   - run the ui side (grid keys in, scripts, LEDs out) and the sample stream in the main loop,
//   - release held keys when the app loses the grid, so no track stays "pressed",
//   - push the LED frame only when it changed,
//   - destroy the Patch on exit so the Lua states are closed.
//
// The Patch type comes from the compiled graph:
//   -DFD_APP_PATCH_HEADER='"mlr.h"'  -DFD_APP_PATCH=fdgen::mlr::Patch

#include <new>
#include <stdint.h>
#include <string.h>

#include "board.h"
#include "fd/canvas.h"
#include "fd_app.h"
#include "fd_config.h"

#ifndef FD_APP_PATCH_HEADER
#error "define FD_APP_PATCH_HEADER (the compiled patch's header) and FD_APP_PATCH (its Patch type), see fd_app.h"
#endif
#include FD_APP_PATCH_HEADER

typedef FD_APP_PATCH Patch;

static_assert(FD_APP_GRID_COLS >= 1 && FD_APP_GRID_COLS <= fd::kGridMaxW && FD_APP_GRID_ROWS >= 1 && FD_APP_GRID_ROWS <= fd::kGridMaxH,
              "grid size out of range");
static_assert((FD_APP_KEY_QUEUE & (FD_APP_KEY_QUEUE - 1)) == 0, "FD_APP_KEY_QUEUE must be a power of two");
static_assert(Patch::kNumAudioOut >= 1, "the patch has no audio output");

namespace {

// ---- the patch, in static storage ----

alignas(Patch) unsigned char g_patchMem[sizeof(Patch)];
Patch* g_patch = nullptr;

// ---- clock: one atomic word, run flag in bit 31 ----

uint32_t g_clock = 0x80000000u;                       // running from tick 0 until told otherwise

// ---- grid keys: a single-producer single-consumer queue, so a driver interrupt can feed it ----
//
// An entry is x | y << 8 | z << 16, or kFocusOn / kFocusOff. Both indexes only grow; the producer
// owns `head`, the consumer (main loop) owns `tail`. Each side reads the other's index with
// acquire and publishes its own with release.

constexpr uint32_t kQueueMask = FD_APP_KEY_QUEUE - 1;
constexpr uint32_t kFocusOn = 0x01000000u, kFocusOff = 0x02000000u;
uint32_t g_queue[FD_APP_KEY_QUEUE];
uint32_t g_head = 0, g_tail = 0, g_dropped = 0;

void Push(uint32_t e) {
  const uint32_t h = __atomic_load_n(&g_head, __ATOMIC_RELAXED);
  if (h - __atomic_load_n(&g_tail, __ATOMIC_ACQUIRE) >= FD_APP_KEY_QUEUE) {
    ++g_dropped;
    return;
  }
  g_queue[h & kQueueMask] = e;
  __atomic_store_n(&g_head, h + 1u, __ATOMIC_RELEASE);
}

// ---- main-loop state ----

uint16_t g_held[fd::kGridMaxH];                       // per row, bit x set while key (x, y) is down
uint8_t g_leds[fd::kGridMaxW * fd::kGridMaxH];        // the frame handed to board_grid_send
bool g_focus = true;
bool g_forceLeds = true;                              // send the frame again at the next pass

void DrainKeys() {
  uint32_t t = __atomic_load_n(&g_tail, __ATOMIC_RELAXED);
  const uint32_t h = __atomic_load_n(&g_head, __ATOMIC_ACQUIRE);
  for (; t != h; ++t) {
    const uint32_t e = g_queue[t & kQueueMask];
    if (e == kFocusOn) {
      g_focus = true;
      g_forceLeds = true;
    } else if (e == kFocusOff) {
      // Hidden: the patch sees a release for every key still down (a track would otherwise stay
      // held, and a later key press would count as the "second key" of a loop).
      for (int y = 0; y < fd::kGridMaxH; ++y)
        for (int x = 0; x < fd::kGridMaxW; ++x)
          if (g_held[y] & (1u << x)) g_patch->gridKey(x, y, 0);
      memset(g_held, 0, sizeof g_held);
      g_focus = false;
    } else if (g_focus) {                             // keys that arrive while hidden belong to someone else
      const int x = int(e & 0xFF), y = int((e >> 8) & 0xFF), z = int((e >> 16) & 1u);
      if (x < fd::kGridMaxW && y < fd::kGridMaxH) {
        if (z) g_held[y] = uint16_t(g_held[y] | (1u << x));
        else g_held[y] = uint16_t(g_held[y] & ~(1u << x));
      }
      g_patch->gridKey(x, y, z);
    }
  }
  __atomic_store_n(&g_tail, t, __ATOMIC_RELEASE);
}

}  // namespace

extern "C" {

void app_init(float sample_rate) {
  if (g_patch) return;
  g_patch = new (g_patchMem) Patch;
  g_patch->gridSize(FD_APP_GRID_COLS, FD_APP_GRID_ROWS);
  g_patch->init(sample_rate, 0);                      // runs the scripts' init(): lists the library
  memset(g_held, 0, sizeof g_held);
  memset(g_leds, 0, sizeof g_leds);
  g_head = g_tail = g_dropped = 0;
  g_focus = true;
  g_forceLeds = true;
}

void app_exit(void) {
  if (!g_patch) return;
  g_patch->~Patch();                                  // closes the script runtimes (their Lua heaps)
  g_patch = nullptr;
  samples_shutdown();
}

int app_num_outs(void) { return Patch::kNumAudioOut; }

const char* app_out_name(int c) { return c >= 0 && c < Patch::kNumAudioOut ? Patch::kAudioOutNames[c] : ""; }

// AUDIO context. No board call, no card access, no waiting.
void app_audio(float* const* outs, int n) {
  if (!g_patch || n <= 0) return;
  constexpr int kOut = Patch::kNumAudioOut;
  constexpr int kIn = Patch::kNumAudioIn > 0 ? Patch::kNumAudioIn : 1;
  static const float kSilence[FD_MAX_BLOCK] = {};
  const float* in[kIn];
  for (int c = 0; c < kIn; ++c) in[c] = kSilence;      // this app has no audio inputs
  const uint32_t clk = __atomic_load_n(&g_clock, __ATOMIC_RELAXED);
  for (int done = 0; done < n;) {
    const int k = n - done < FD_MAX_BLOCK ? n - done : FD_MAX_BLOCK;
    float* out[kOut];
    for (int c = 0; c < kOut; ++c) {
      out[c] = outs[c] + done;
      memset(out[c], 0, size_t(k) * sizeof(float));   // a channel the graph does not write is silent
    }
    g_patch->transport(clk & 0x7FFFFFFFu, (clk >> 31) != 0);
    g_patch->process(in, out, k);
    done += k;
  }
}

void app_clock(uint32_t tick, int running) {
  __atomic_store_n(&g_clock, (tick & 0x7FFFFFFFu) | (running ? 0x80000000u : 0u), __ATOMIC_RELAXED);
}

void app_main_loop(uint32_t ms) {
  if (!g_patch) return;
  DrainKeys();
  fd::Canvas* none[Patch::kNumPages > 0 ? Patch::kNumPages : 1] = {};   // this app draws no screen pages
  g_patch->uiTime(ms);
  g_patch->ui(none, false);
  samples_service();
  if constexpr (Patch::kHasGrid) {
    fd::GridDevice& g = g_patch->grid();
    if (g_focus && (g.dirty || g_forceLeds)) {
      const int cols = g.cols, rows = g.rows;
      for (int y = 0; y < rows; ++y)
        for (int x = 0; x < cols; ++x) g_leds[y * cols + x] = g.level[y][x];
      g.dirty = false;
      g_forceLeds = false;
      board_grid_send(g_leds, cols, rows);
    }
  }
}

void app_grid_key(int x, int y, int z) {
  if (x < 0 || y < 0 || x > 255 || y > 255) return;
  Push(uint32_t(x) | uint32_t(y) << 8 | (z ? 1u << 16 : 0u));
}

void app_grid_focus(int on) { Push(on ? kFocusOn : kFocusOff); }

uint32_t app_patch_bytes(void) { return uint32_t(sizeof(Patch)); }

uint32_t app_dropped_keys(void) { return g_dropped; }

}  // extern "C"
