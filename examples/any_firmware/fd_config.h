// Tunables of the portable shell, in one place. Every value can be overridden
// from the compiler command line (-DFD_SMP_RING=4096) or by defining it before
// this header is first included. The defaults are what the MLR example needs on
// a 48 kHz device with a ~10 MB/s SD card; the RAM cost of each is noted.

#ifndef FD_CONFIG_H_
#define FD_CONFIG_H_

// ---- sample streaming (samples_stream.cc) -----------------------------------

// Players that can stream at once (the patch's sample.player "voice" props are
// 0 .. FD_SMP_VOICES-1; a player with a higher voice number stays silent).
// MLR has 4 tracks. RAM: FD_SMP_VOICES * (RING + 2 * SPAN) * 2 bytes.
#ifndef FD_SMP_VOICES
#define FD_SMP_VOICES 4
#endif

// Ring: frames kept around the playhead, in the play direction (power of two).
// This is what the card has to keep topped up. Bigger = more tolerance for a
// slow or stalled card.
#ifndef FD_SMP_RING
#define FD_SMP_RING 2048u
#endif

// Span: frames held for the start of the loop (span 0) and for a cued jump
// target (span 1). Loop wraps and quantised jumps land inside a span, so they
// never wait for the card.
#ifndef FD_SMP_SPAN
#define FD_SMP_SPAN 1024u
#endif

// Ring frames kept behind the playhead (forward) / ahead of it (backward). The
// player interpolates between frame n and n+1, and a block that started just
// before a refill still reads here.
#ifndef FD_SMP_BACK
#define FD_SMP_BACK 256u
#endif

// A ring top-up smaller than this many frames is not worth a card access.
#ifndef FD_SMP_MINFILL
#define FD_SMP_MINFILL 512u
#endif

// A ring with fewer frames than this ahead of the playhead is refilled before
// any span or header work ("urgent").
#ifndef FD_SMP_URGENT
#define FD_SMP_URGENT 768u
#endif

// Bytes per card read (one scratch buffer shared by all voices). Each read
// converts at most this many bytes of file data.
#ifndef FD_SMP_READ_BYTES
#define FD_SMP_READ_BYTES 4096u
#endif

// Card reads per samples_service() call (= per main-loop pass). More catches up
// faster after a burst but lengthens a pass.
#ifndef FD_SMP_IO_PER_PASS
#define FD_SMP_IO_PER_PASS 2
#endif

// After a failed read the voice waits this long before it tries again.
#ifndef FD_SMP_RETRY_MS
#define FD_SMP_RETRY_MS 200u
#endif

// A loop() change reloads span 0 (the loop start). The OLD loop may still wrap for up to a 16th, until the
// player's quantised jump lands, so the reload waits while the old loop's wrap is closer than this (and at most
// this long). Set it to at least one 16th at your slowest tempo (15 / BPM seconds: 250 ms at 60 BPM).
#ifndef FD_SMP_LOOP_HOLD_MS
#define FD_SMP_LOOP_HOLD_MS 300u
#endif

// 1: every voice keeps its file open (FD_SMP_VOICES handles). 0: open and close
// around every read, for file systems with very few handles.
#ifndef FD_SMP_KEEP_HANDLES
#define FD_SMP_KEEP_HANDLES 1
#endif

// Catalog limits: the library is <root>/<folder>/<file>.wav, the first
// FD_SMP_MAX_FOLDERS folders and the first FD_SMP_MAX_FILES files of a folder
// (sorted case-insensitively). RAM: one folder's names are cached,
// FD_SMP_MAX_FILES * FD_SMP_NAME_LEN bytes, plus the folder names.
#ifndef FD_SMP_MAX_FOLDERS
#define FD_SMP_MAX_FOLDERS 16
#endif
#ifndef FD_SMP_MAX_FILES
#define FD_SMP_MAX_FILES 96
#endif
#ifndef FD_SMP_NAME_LEN
#define FD_SMP_NAME_LEN 40          // names up to 39 characters; longer ones are ignored
#endif
#ifndef FD_SMP_PATH_LEN
#define FD_SMP_PATH_LEN 160
#endif

// Most channels a WAV may have (channel 0 is played, the rest skipped).
#ifndef FD_SMP_MAX_CH
#define FD_SMP_MAX_CH 8
#endif

// 1: PCM16 files are converted exactly as the desktop preview does (via float,
// so renders are bit-identical). 0: copy the 16-bit value as is (cheaper, and
// differs from the preview by at most 1 LSB).
#ifndef FD_SMP_PREVIEW_EXACT
#define FD_SMP_PREVIEW_EXACT 1
#endif

// ---- script runtime (lua_alloc.cc) ------------------------------------------

// One static arena for every Lua state's heap, and the byte cap of one script.
#ifndef FD_LUA_ARENA_BYTES
#define FD_LUA_ARENA_BYTES (96u * 1024u)
#endif
#ifndef FD_LUA_SCRIPT_CAP
#define FD_LUA_SCRIPT_CAP (64u * 1024u)
#endif

// ---- shell (fd_app.cpp) -----------------------------------------------------

// Size of your grid. Up to 16 x 16 (fd/grid.h). 16 x 8 is a monome 128.
#ifndef FD_APP_GRID_COLS
#define FD_APP_GRID_COLS 16
#endif
#ifndef FD_APP_GRID_ROWS
#define FD_APP_GRID_ROWS 8
#endif

// Key events that may wait between app_grid_key() and the next main-loop pass
// (a power of two).
#ifndef FD_APP_KEY_QUEUE
#define FD_APP_KEY_QUEUE 64
#endif

#endif  // FD_CONFIG_H_
