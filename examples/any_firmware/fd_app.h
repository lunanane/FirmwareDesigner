// The generic app shell: wraps one FirmwareDesigner Patch (here: the MLR grid
// app) behind a few plain C functions. Your firmware calls these; the shell
// calls the board functions in board.h.
//
//        your main loop ──────────────► app_main_loop(ms)
//        your audio ISR ──────────────► app_clock(tick, run), app_audio(outs, n)
//        your grid driver ────────────► app_grid_key(x, y, z), app_grid_focus(on)
//
// The patch is chosen at build time (the compiled graph, see README):
//   -DFD_APP_PATCH_HEADER='"mlr.h"'  -DFD_APP_PATCH=fdgen::mlr::Patch
//
// No heap is used: the Patch lives in static storage (placement new), the stream
// buffers and the Lua arena are static arrays, sized in fd_config.h.

#ifndef FD_APP_H_
#define FD_APP_H_

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// ---- lifecycle ----

// MAIN, once, before audio starts and after board_fs_* works. Builds the Patch
// (which runs the scripts' init() and lists the sample library, so it may take
// 10..100 ms on a slow card) and sets the grid size (fd_config.h). sample_rate is
// the rate app_audio will run at, in Hz.
void app_init(float sample_rate);

// MAIN, once, after your audio no longer calls app_audio(). Destroys the Patch
// (closes the Lua states) and closes the sample files.
void app_exit(void);

// ---- audio ----

// How many output channels the patch has, and their names ("MIX", "T1" .. "T4").
// Any context, valid after app_init.
int app_num_outs(void);
const char* app_out_name(int channel);

// AUDIO. Renders n frames into outs[0 .. app_num_outs()-1], each outs[c] an array of n
// floats (full scale +-1.0). Any n >= 1 (the shell splits it into patch-sized pieces).
// It applies the latest app_clock() value first, then renders. Never blocks and
// never touches the card: the sample streams are read from RAM only.
void app_audio(float* const* outs, int n);

// ---- clock ----

// The musical clock: the host's absolute 24 PPQN tick count (a bar = 96 ticks) and the
// run flag. Any context, any rate: the shell keeps the last value (one atomic word)
// and applies it at the start of the next app_audio() call, so a change is "quantised
// to the block". While running == 0 the patch treats every block as a 16th, so
// quantised jumps land at once. Call it before the first app_audio() too.
// tick must stay below 2^31.
void app_clock(uint32_t tick, int running);

// ---- main loop ----

// MAIN, every pass. 1..5 ms between passes is typical; a pass may be much longer when
// the card is slow (audio keeps running). In order: feeds the queued grid keys to the
// patch, runs the scripts (ui rate) with the clock `ms` (pass board_millis()), services
// the sample streams (card reads, bounded to FD_SMP_IO_PER_PASS), and sends the LED
// frame with board_grid_send() if it changed.
void app_main_loop(uint32_t ms);

// ---- grid ----

// A key went down (z = 1) or up (z = 0). x, y are 0-based from the top left. Call it
// from ONE context (main loop, or one grid-driver interrupt / thread): a small lock-free
// queue carries the event to the main loop. Events beyond FD_APP_KEY_QUEUE waiting
// are dropped and counted (app_dropped_keys).
void app_grid_key(int x, int y, int z);

// The app got (on = 1) or lost (on = 0) the grid. Losing it releases every key that is
// still held, so no track stays "pressed", and stops LED output. Getting it back
// sends the whole LED frame again. The app has focus after app_init. Same context as
// app_grid_key (the two are ordered with each other).
void app_grid_focus(int on);

// ---- diagnostics ----

typedef struct {
  uint32_t underruns;      // audio blocks that started a miss: the playhead frame was not in RAM (one per episode)
  uint32_t reads;          // card reads
  uint32_t read_bytes;
  uint32_t ring_reads, span_reads, ring_restarts;
  uint32_t io_errors;
  uint32_t selects;
  uint32_t service_calls;
} fd_smp_stats_t;

// Any context (counters are plain words).
void fd_smp_get_stats(fd_smp_stats_t* s);
void fd_smp_reset_stats(void);

// Lua heap, all scripts together: arena size, bytes in use now, high-water mark.
void fd_lua_get_stats(uint32_t* arena_bytes, uint32_t* used, uint32_t* peak);

// Static RAM, in bytes: the Patch (app_patch_bytes) and the sample stream (voice buffers, scratch,
// catalog, state). The Lua arena is FD_LUA_ARENA_BYTES.
uint32_t app_patch_bytes(void);
uint32_t fd_smp_ram_bytes(void);

// Grid key events dropped because the queue was full.
uint32_t app_dropped_keys(void);

// MAIN: forget the sample catalog (the card was swapped, files were added). The next
// catalog call lists the card again. Playing files keep their handles.
void fd_smp_rescan(void);

// MAIN: run the sample stream once. app_main_loop() does this; it is exported for
// tools that run the stream without the shell.
void samples_service(void);

// MAIN: unbind every voice and close its file (app_exit does this).
void samples_shutdown(void);

#ifdef __cplusplus
}
#endif

#endif  // FD_APP_H_
