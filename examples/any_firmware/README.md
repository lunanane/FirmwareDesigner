# Running a FirmwareDesigner grid app in any firmware

This example takes the MLR graph (`graphs/examples/mlr.fdg.json`: a Lua script,
`grid.in` / `grid.out`, four `sample.player` nodes that stream from files, a
transport node, a mix and four stems) and runs it inside a firmware you already
have, or are writing: an STM32, an RP2040, an ESP32, anything with

- a main loop and an audio callback (interrupt or task),
- an SD card (or any file system) that holds WAV files,
- a monome-style grid (or anything that can send key events and show LEDs),
- an audio output (DAC / I2S) and a musical clock (24 PPQN).

Nothing here depends on a particular board. You write one small file, your
`board.c`, and call seven functions. `pc/` is a complete desktop board: it runs
the whole thing on a PC, and `node test/any_firmware.mjs` checks that its audio
is **bit-identical** to the desktop preview of the same graph.

```
node test/any_firmware.mjs                 # build the PC example, run the scripted session, compare
node examples/any_firmware/pc/build.mjs    # just build it: build/any_firmware/pc_main
```

## Data flow

```
   SD card                       MAIN LOOP (blocks allowed)                  AUDIO ISR / callback
 ┌──────────┐  board_fs_*    ┌────────────────────────────────┐          (never blocks, no card)
 │ WAV files│◄──────────────►│ samples_stream.cc  (producer)  │                    │
 └──────────┘                │   ring + 2 spans per track     │   seqlock record   │
                             │   select / cue / loop / service│───────────────────►│ view() / seek()
                             └───────────────▲────────────────┘  (lock-free, RAM)  │   (consumer)
   grid ──app_grid_key()──►  ┌───────────────┴────────────────┐                    ▼
   (key queue, any ctx)      │ fd_app.cpp  app_main_loop(ms)  │          ┌──────────────────────┐
                             │  keys ► Patch::ui() ► LEDs     │          │ Patch::process()     │
   ◄──board_grid_send()──────│   Lua script (mlr.lua) runs    │          │  sample.player x4    │
   (only when dirty)         │   here, in lua_alloc.cc's arena│          │  mix, stems          │
                             └────────────────────────────────┘          └──────────┬───────────┘
   clock ─app_clock(tick,run)─────────────────────────────────────────────────────►│ app_audio(outs, n)
   (24 PPQN, any context)                                                           ▼
                                                                          outs[0]=MIX, outs[1..4]=T1..T4 ──► DAC
```

## Porting step by step

### 1. Compile the graph to C++

```
node tools/fdc/cli.mjs compile graphs/examples/mlr.fdg.json --out build/gen
```

This writes `build/gen/mlr.h` and `mlr.cpp`: the whole patch as plain C++ (no heap,
no virtual calls) with the Lua script embedded as a string. It needs no target:
the same files work on every board. Re-run it whenever you change the graph.

### 2. Add these files to your firmware

| file | what it does |
|---|---|
| `build/gen/mlr.cpp` | the compiled patch (compile with `-I runtime/include -I nodes -I build/gen`) |
| `runtime/src/lua_node.cc` | the script node runtime, shared by every target (needs `-I runtime/src -I third_party/lua`) |
| `third_party/lua/lua_all.c` | Lua 5.4.7 as one C file: base, coroutine, table, string, math, utf8 (no io / os) |
| `examples/any_firmware/fd_app.cpp` | the shell: the seven `app_*` functions (build with `-DFD_APP_PATCH_HEADER='"mlr.h"' -DFD_APP_PATCH=fdgen::mlr::Patch`) |
| `examples/any_firmware/samples_stream.cc` | the sample library and streaming from the card (`fd/samples.h`) |
| `examples/any_firmware/lua_alloc.cc` | the Lua allocator over a fixed static arena (`runtime/src/lua_shim.h`) |
| `examples/any_firmware/fd_config.h` | every tunable, overridable with `-D` |
| `examples/any_firmware/board.h` | the interface you implement (below) |
| **your `board.c`** | the board functions (below); `pc/pc_board.cpp` is a model |

Compile with C++17. The shell files build clean with `-Wall -Wextra -Werror`.
`pc/build.mjs` is the executable version of this table (one `-c` per file, then link).
For identical results to the desktop preview use `-ffp-contract=off`; on a
Cortex-M with an FPU a fused multiply-add changes the last bit of some samples, which is
inaudible but makes bit-comparison impossible.

### 3. Implement the board functions (`board.h`)

| function | called from | may block? | contract |
|---|---|---|---|
| `board_millis()` | any | no | ms since boot, monotonic, wraps at 2^32 |
| `board_log(line)` | MAIN | briefly | one line, no newline: script errors, unusable WAV files |
| `board_sample_root()` | MAIN | no | e.g. `"/MLR_SAMPLES"`, library = `<root>/<folder>/<name>.wav` |
| `board_fs_open(path, &size)` | MAIN | yes | handle >= 0 and the file size, or < 0 |
| `board_fs_read(h, offset, buf, n)` | MAIN | yes (the card) | bytes read (short only at EOF) or < 0; random access, no file position kept |
| `board_fs_close(h)` | MAIN | yes | |
| `board_fs_list(dir, cb, ctx)` | MAIN | yes | one callback per entry (name, is_dir); any order (the shell sorts); 0 or < 0 |
| `board_grid_send(levels, cols, rows)` | MAIN | briefly | `cols*rows` bytes, 0..15, row-major; called only when the picture changed |

"MAIN" means your main loop or a normal task. **None of these is ever called from
the audio context.** At most `FD_SMP_VOICES` files are open at once (4 for MLR); set
`FD_SMP_KEEP_HANDLES 0` to open and close around every read if your file system
has fewer handles.

### 4. Call the shell (`fd_app.h`)

```c
void app_init(float sample_rate);            // MAIN, once, after the card is mounted
void app_main_loop(uint32_t ms);             // MAIN, every pass (pass board_millis())
void app_audio(float* const* outs, int n);   // AUDIO, every block; outs[c] = n floats
void app_clock(uint32_t tick, int running);  // any context, whenever the clock moves
void app_grid_key(int x, int y, int z);      // grid driver (one context): z = 1 down, 0 up
void app_grid_focus(int on);                 // the app gained / lost the grid
void app_exit(void);                         // MAIN, after audio stopped
int  app_num_outs(void); const char* app_out_name(int c);   // 5: "MIX", "T1" .. "T4"
```

A minimal firmware:

```c
mount_sd_card();
app_init(48000.0f);
start_audio();                    // your callback calls app_clock(...) then app_audio(outs, n)
for (;;) {
    poll_grid();                  // -> app_grid_key(x, y, z)
    app_main_loop(board_millis());
}
```

`pc/pc_main.cpp` is exactly this, with a simulated clock and a scripted grid.

## Threading model

Two contexts, and they may interleave at any instruction:

| context | runs | what it must never do |
|---|---|---|
| **MAIN** (main loop) | `app_main_loop`: key queue -> `Patch::ui()` (the Lua script) -> `samples_service()` (card reads) -> LED push | nothing special: it may take milliseconds, even tens on a slow card |
| **AUDIO** (ISR / callback) | `app_audio`: transport, then `Patch::process()` (players, mixers); the players call `samples::view()` and `samples::seek()` | block, touch the card, allocate, call any `board_*` |

Everything else is built so that neither side ever waits for the other:

- **Grid keys** go through a single-producer single-consumer queue (64 events), so a
  driver interrupt may call `app_grid_key` directly. One context only per queue.
- **The clock** is one 32-bit atomic word (run flag in bit 31, 24 PPQN tick below it).
- **Player commands** (`ui` -> `render`) travel in the player node's own seqlock
  (`nodes/sample/player.h`), tested code you do not touch.
- **Sample data** (`samples_stream.cc`): the producer (main loop) fills a RAM window
  around each playhead; the consumer (audio) only reads RAM. The two meet in a
  **seqlock**: a small record (`gen`, `length`, `rate`, two spans `{first, n}`, the
  ring window `lo..hi`) is published with the sequence counter made odd, the words
  written, the counter made even again (release). The consumer reads the counter
  (acquire), the words, the counter again; if it cut into a publish it uses its
  previous copy and **never waits**. The consumer hands the playhead back in one word
  (`frame << 1 | backward`). Barriers are GCC / clang `__atomic` builtins; on a
  single core an interrupt cannot even interleave a publish with its own reader.
- **Lua** (scripts) runs only in the main loop, so its allocator has no locking.

The rules the producer follows so a reader never sees data change under it are
written at the top of `samples_stream.cc` (data first, record second; trim the ring
window before overwriting; unpublish a span before rewriting it; bump `gen` with
`length = 0` before rebinding a voice).

### What the streamer does (and why)

Per voice, one static block: a **ring** (2048 frames around the playhead, in the play
direction), **span 0** (1024 frames: the start of the loop, so a loop wrap lands in RAM)
and **span 1** (1024 frames around a cued jump target, loaded as soon as the key is
pressed, up to a 16th before the jump). A frame in neither the spans nor the ring is
read as silence and counted as an **underrun** (`fd_smp_get_stats().underruns`),
never as a stall. Choices worth knowing when you tune it:

- A quantised jump is cued the moment its key is pressed, so it lands in RAM as long
  as the card answers within the time to the next 16th. An *unquantised* jump (quantise
  key off) goes anywhere: it costs one pass of the card, so an underrun of a few ms.
- The ring always covers the playhead, independent of the spans; a span is only
  reloaded when the playhead does not depend on it. A reload of span 0 for a new loop
  waits (at most `FD_SMP_LOOP_HOLD_MS`) while the old loop is about to wrap, because the
  player adopts the new loop only when its quantised jump lands.
- Channel 0 of the WAV is played (PCM 16 / 24 / 32, float32, plain or extensible,
  1..8 channels), converted to int16 exactly as the desktop preview does.
- Reads are small (`FD_SMP_READ_BYTES`, 4096) and at most `FD_SMP_IO_PER_PASS` (2) per main-loop
  pass, urgent ring top-ups first. A pass therefore costs a bounded number of card accesses.
  Measured on the PC session (four tracks mostly playing): about 300 reads and 330 KB per second in total
  (a track consumes 96 KB/s at 48 kHz mono 16-bit). If your card has a high per-access latency, raise `FD_SMP_MINFILL` (bigger,
  rarer reads) and `FD_SMP_RING`.

## RAM budget

Measured on the PC build (MLR, 4 voices, defaults, `pc_main` prints these):

| what | bytes | notes |
|---|---|---|
| `sizeof(Patch)` | **4,464** | static, placement-new; the players, mixers, script node state. The Lua heap is NOT in here |
| stream voice buffers | 32,768 | 4 voices x (2048 ring + 2 x 1024 span) frames x 2 bytes = 8 KB per voice |
| stream scratch | 4,096 | one shared read buffer (`FD_SMP_READ_BYTES`) |
| catalog + stream state | ~6,000 | 16 folder names, one folder's 96 file names (40 bytes each), 4 voice records |
| **stream total** | **42,864** | `fd_smp_ram_bytes()` |
| Lua arena | 98,304 (default 96 KB) | all scripts together, `FD_LUA_ARENA_BYTES` |
| Lua heap actually used by `mlr.lua` | **46,944 peak** | what to size the arena from |
| per-script Lua cap | 65,536 (default) | `FD_LUA_SCRIPT_CAP`; the script gets "not enough memory" past it, catchably |

So MLR needs about **4.4 + 42.9 + 64..96 = ~110..145 KB** of RAM, plus your stack and
audio buffers. Squeezing: `FD_LUA_ARENA_BYTES` down to ~56 KB (peak is 47 KB, leave
headroom for the garbage collector: `pc_main` shows the peak for your script),
`FD_SMP_RING` 1024 and `FD_SMP_SPAN` 512 (halves the voice buffers; less slack for a slow
card), fewer voices (`FD_SMP_VOICES`) if your graph has fewer players. Code size
(PC `-O2`, x86-64, indicative only): patch 21 KB, script runtime 17 KB, Lua ~ 220 KB (less with -Os on an ARM core), shell 31 KB (object file sizes, with symbols).
Lua numbers are doubles, so a Cortex-M4F links the soft-double helpers for the script
runtime; it only runs in the main loop.

## Outputs: MIX and stems

`Patch::kNumAudioOut` is 5 and `Patch::kAudioOutNames` is `MIX, T1, T2, T3, T4`. The
shell exposes them as `app_num_outs()` / `app_out_name(c)` and fills `outs[0..4]` in
every `app_audio()` call (it zeroes them first, so a channel the graph does not write is
silent). Channel 0 is the mix (the four tracks at 0.7 each), channels 1..4 are the
dry stems, full scale +-1.0. You choose the mapping:

- **Stereo DAC:** play `outs[0]` on both channels (or pan the stems yourself).
- **Mix and stems out:** MIX to the main pair, T1..T4 to four more channels or jacks.
- **Mix of your own:** ignore `outs[0]`, sum the stems with your own levels / FX sends.

The patch has no audio inputs. Scale `outs[]` to your DAC format in your own callback.

## Grid

- **Size:** `FD_APP_GRID_COLS` x `FD_APP_GRID_ROWS` (default 16 x 8, a monome 128). Up to 16 x 16.
  Coordinates are 0-based from the top left; the script sees them 1-based.
- **Varibright or not:** the patch draws LED levels 0..15, but MLR uses **only 0 and 15**
  (second states are blink rates). On a grid without varibright (series, 40h) light a key for
  level >= 5. A varibright grid shows
  the same two levels; edit the script to use more.
- **Focus and held keys:** if the grid is shared with another page or app, call
  `app_grid_focus(0)` when the app loses it. The shell then sends a release for every key still
  down (otherwise a track stays "held" and the next press counts as the second key of a loop),
  ignores keys, and stops sending LEDs. `app_grid_focus(1)` makes it send the full frame
  again. Keys that go up while the app is hidden are dropped on purpose: the shell already
  released them.
- **LED output** is "push when changed": `board_grid_send` is called from `app_main_loop`
  only when the picture is different from the last one sent.
- Up to 64 key events per ui pass reach the patch (more are dropped); the shell's queue holds 64.

## The clock

The patch has no tempo of its own; it follows the host clock through the `seq.transport`
node. You give it two things with `app_clock(tick, running)`:

- `tick`: the absolute **24 PPQN** tick count since START (a bar of 4/4 = 96 ticks, a 16th =
  6 ticks), below 2^31; 0 at START.
- `running`: 1 while the clock runs. While it is 0 the patch treats every block as a 16th, so
  quantised jumps land at once.

Call it whenever your clock moves (an interrupt, an internal timer, MIDI clock, a sync
input) or simply once per audio block just before `app_audio`. The shell applies the
latest value at the start of the next block, so a 16th is at most one block late. START
must restart `tick` at 0. `pc_main.cpp` shows an internal clock: `tick += bpm * 24 / 60 /
sr` per frame, restarted on `run 1`.

## Checklist and common pitfalls

1. **No heap, no static constructors needed.** The Patch is placement-new'd into static
   storage, buffers are static arrays. If you link with `-nostartfiles`, nothing needs
   `__libc_init_array` for this code (the generated patch has no global objects).
2. **libc for Lua.** `lua_all.c` needs `setjmp/longjmp`, `strtod`, `snprintf`, `math.h`,
   `memcpy` / `strlen`. On newlib-nano add `-u _printf_float -u _scanf_float` or Lua's number
   formatting prints nothing for floats. Do not open the `io` / `os` libraries (they are not
   opened by the script node anyway).
3. **Call `app_init` after the card is mounted.** `Patch::init` runs the script's `init()`
   which lists the library (a blocking directory scan, once).
4. **`app_audio` must never be starved by the main loop.** The main loop may block on the
   card; audio keeps running from RAM. If your audio runs in a normal task, give it a higher
   priority than the main loop, or you will hear the card.
5. **Pass a real `ms` to `app_main_loop`.** Scripts blink and redraw from it. It need not be
   steady; a stalled pass only delays the next redraw.
6. **One context per queue.** `app_grid_key` / `app_grid_focus` from exactly one context.
7. **Sample rate.** Samples play at their own rate against `sample_rate`; any rate works, but
   keep one: the clock, fades and the Lua tick are tuned for 44.1..48 kHz.
8. **Files:** WAV only, folders under `board_sample_root()`: first `FD_SMP_MAX_FOLDERS` (16)
   folders with at least one `.wav`, first `FD_SMP_MAX_FILES` (96) files each, sorted
   case-insensitively, names up to 39 characters. Contiguous (unfragmented) files read fastest.
9. **Voice numbers.** A `sample.player` with `voice >= FD_SMP_VOICES` stays silent and logs once.
10. **Multi-core.** The stream assumes the audio side may interrupt the main side at any point
    (one core, or two cores with the barriers given by `__atomic`). A block that is still reading a
    frame while the main side starts to overwrite it can glitch for one block; it cannot crash.
    The ring keeps 256 frames behind the playhead to make that practically unreachable.
11. **Watch the counters.** `fd_smp_get_stats()` (underruns, reads, restarts, I/O errors),
    `fd_lua_get_stats()` (heap peak), `app_dropped_keys()`: print them over your debug port
    once in a while while you tune `FD_SMP_*`.
12. **Verify on the PC first.** `node test/any_firmware.mjs` renders a scripted performance
    through the shell and compares it bit for bit with the desktop preview; if you change
    the streaming code, run it again. Variants: a simulated slow card (underruns reported, audio
    finite), unquantised jumps (underruns reported, audio identical before and after), and focus loss
    (held keys released).

## Desktop board and test (`pc/`)

| file | purpose |
|---|---|
| `pc/pc_board.cpp`, `pc_board.h` | `board.h` on stdio; simulated clock; a simulated card (each read charges latency + per-KB time, and the main loop is blocked for that long while audio runs on) |
| `pc/pc_main.cpp` | the "firmware": audio callback in blocks (32 frames at 48 kHz), main loop between blocks, scripted grid keys and clock from a score; writes the mix and stems to WAV; prints underruns, card statistics, Lua peak, RAM |
| `pc/alloc_stress.cpp` | stress test of the Lua allocator: churn, the byte budget, arena exhaustion, full coalescing |
| `pc/build.mjs` | the build recipe above |

```
build/any_firmware/pc_main session.score out.wav [--split] [--trace] [--slow]
```

The score is the preview renderer's text format (`samples <dir>`, `bpm`, `length`,
`<t> grid x y z`, `<t> run 0|1`, plus `<t> focus 0|1`), so one file drives both
`pc_main` and `node tools/fdc/cli.mjs render` / `build/.../render`. `--split` also writes
`out.MIX.wav`, `out.T1.wav` ... as mono files; `--slow` simulates a poor card; `--trace`
prints the time of every underrun. Build with `-DFD_SMP_TRACE_MISS` to log every miss with
the stream state and every card job.
