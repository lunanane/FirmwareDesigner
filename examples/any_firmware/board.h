// The board interface: everything the portable shell (fd_app.cpp,
// samples_stream.cc, lua_alloc.cc) needs from YOUR firmware. Implement these
// functions once (pc/pc_board.cpp is a complete desktop version) and link.
//
// There are two kinds of contexts. Every function says which one may call it:
//
//   MAIN   the main loop / a normal task. May take milliseconds. May block on
//          the card. All the board_fs_* functions, board_log and
//          board_grid_send are called from here ONLY.
//   AUDIO  the audio interrupt or the audio callback. Never blocks, never
//          touches the card. The shell calls NO board function from there.
//
// Everything is plain C so a C firmware can implement it.

#ifndef FD_BOARD_H_
#define FD_BOARD_H_

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// ======================================================================
// A. What YOU implement (the shell calls these)
// ======================================================================

// ---- time ----

// Milliseconds since boot, wrapping at 2^32. Monotonic. Any context.
// The stream uses it for retry back-off. (Scripts get their clock from the
// `ms` you pass to app_main_loop; pass this.) A 1 ms tick is plenty.
uint32_t board_millis(void);

// ---- log ----

// One line of text, no newline: script errors ("[mlr.lua] error: ..."),
// samples that could not be opened. MAIN. May block briefly (UART); the shell
// only logs when something is wrong.
void board_log(const char* line);

// ---- sample library root ----

// The folder that holds the sample library, e.g. "/MLR_SAMPLES" or "0:/samples":
// <root>/<folder>/<name>.wav. No trailing slash. A static string. MAIN.
const char* board_sample_root(void);

// ---- file system (the SD card) ----
//
// All of these are called from MAIN only, and may block for as long as the card
// takes. The shell never calls them from the audio context: a late card shows up
// as an underrun counter, never as an audio stall. Paths use '/' as separator.

// Open `path` for reading. Returns a handle >= 0 (you pick the numbering) and
// stores the file size in bytes in *size. Returns < 0 on any failure. The shell
// keeps at most FD_SMP_VOICES handles open (FD_SMP_KEEP_HANDLES, fd_config.h).
int board_fs_open(const char* path, uint32_t* size);

// Read up to n bytes at byte `offset`. Returns the number of bytes read (less
// than n only at the end of the file) or < 0 on an I/O error. Random access:
// the shell gives the offset on every call and keeps no file position.
int32_t board_fs_read(int handle, uint32_t offset, void* buf, uint32_t n);

// Close a handle from board_fs_open (each is closed once).
void board_fs_close(int handle);

// Called once per entry of a directory. `name` is the bare entry name (no path),
// valid during the call only. is_dir: 1 for a sub-directory, 0 for a file.
// Return 0 to continue, non-zero to stop the listing early.
typedef int (*board_list_cb)(const char* name, int is_dir, void* ctx);

// List a directory (not recursive). "." / ".." / names starting with '.' are
// ignored by the shell. Any order: the shell sorts. Returns 0, or < 0 if the
// directory cannot be read. MAIN.
int board_fs_list(const char* dir, board_list_cb cb, void* ctx);

// ---- grid LEDs ----

// Show an LED frame: `levels` is cols * rows bytes, row-major (index y * cols + x),
// each 0..15. MAIN, called only when something changed (and after
// app_grid_focus(1)). A grid without varibright should light a key for level >= 5;
// the MLR app draws only 0 and 15, so on/off grids look right. May block (serial).
void board_grid_send(const uint8_t* levels, int cols, int rows);

// ======================================================================
// B. What YOU call (implemented by the shell, see fd_app.h)
// ======================================================================
//
//   app_init(sample_rate)        MAIN, once, after the file system works
//   app_audio(outs, n)           AUDIO, every block
//   app_clock(tick, running)     AUDIO or any interrupt, when the clock changes
//   app_main_loop(ms)            MAIN, every pass of the main loop
//   app_grid_key(x, y, z)        MAIN or one grid driver interrupt
//   app_grid_focus(on)           same context as app_grid_key
//   app_exit()                   MAIN, once, after audio stopped

#ifdef __cplusplus
}
#endif

#endif  // FD_BOARD_H_
