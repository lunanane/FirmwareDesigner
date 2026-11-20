# Grid apps: grid IO, script nodes, sample streaming

A *grid app* is a patch that owns a monome-style grid: it reads the keys,
lights the LEDs and drives sound. The first one is **MLR**
(`graphs/examples/mlr.fdg.json`). It is an mlr-style live sample cutter. A Lua
script plays four sample tracks, one grid row each.

**Status.** Phase 1 (the preview) is done and tested. Phase 2 (the Hermod) is
built on the FirmwareDesigner side: the transport node, a double-free player,
the app plugin shell, the script runtime and the sample library for the
Hermod, and `MLR.HXP` itself. What the firmware must provide (the app host,
the grid shell, the SD streaming) is specified in the firmware tree's
`design/APPS.md`; see "Hermod, phase 2" at the end of this page.

```
 Grid In ─keys─►┌─────────────┐─leds─► Grid Out
 MENU button ──►│  MLR script │
          pos1..4│ (mlr.lua)   │cmd1..4 (playcmd wires)
        ┌──────►└─────────────┘──────┐
        │                            ▼
        └──pos── Sample Player ×4 ◄─clock── Transport (host clock)
                     │ out
                     ├──► Mix 4 ──► Audio Out "MIX"
                     └──► Audio Out "T1" .. "T4"   (one stem per track)
```

Try it:

```
node tools/make_demo_samples.mjs           # build/samples: 3 folders of generated loops
node tools/mlr_demo.mjs                    # build/demo/mlr_demo.mp4 + .wav: a scripted performance
node test/grid_apps.mjs                    # the end-to-end test
node tools/serve.mjs                       # the editor; open examples/mlr.fdg.json
```

Running a grid app in your own firmware (any board with an SD card, a grid and a DAC): [examples/any_firmware/README.md](../examples/any_firmware/README.md).

## The patterns

Each piece below is a general mechanism. MLR is only the first app that uses it.

### 1. The grid is patch IO, like audio

`grid.in` hands the patch the key presses of one ui frame. `grid.out` shows an
LED frame. They are ordinary nodes, so the graph shows who owns the grid.

- **Regions:** `grid.in` takes `x, y, w, h` and `grid.out` takes `x, y`
  (0-based offsets on the device). Two apps can share one grid by wiring two
  pairs, for example rows 1-7 for MLR and row 8 for a pattern recorder. A
  script sees its region only: 1-based coordinates inside it, and
  `grid_size_x/y()` report the region's size.
- **Per frame:** up to 64 key events reach the patch per ui frame; more are
  dropped.
- **Two wire types:** `keys` (the frame's key events) and `leds` (a 16×16 LED
  frame).
- **Patch API:** the target shell feeds the grid with `Patch::gridKey(x, y, z)`
  and reads `Patch::grid().level[y][x]` after `ui()` (`fd/grid.h`). Patches
  without grid nodes get no-op stubs.
- **Levels:** 0..15. A grid without varibright (the series 128 is on/off)
  lights a key at level 5 or more, so 8 and 15 look the same there. Apps meant
  for those grids draw with on and off only and use blink rates for a second
  state, as MLR does. The test checks that MLR draws nothing but 0 and 15.

### 2. A script file is a node type

This is the fourth kind of node definition, next to C++, pure expressions and
subgraphs (see NODE_AUTHORING.md):

- Any `scripts/**/*.lua` file with an `@fd-node` header appears in the palette.
- Its ports come from the header, as for C++ nodes.
- The compiler embeds the script text in the patch: it travels inside the
  plugin, and nothing loads it from the card at run time.

```lua
--[[@fd-node
{ "type": "app.mlr", "label": "MLR", "category": "Grid apps",
  "inputs":  [{"name": "keys", "type": "keys"}, {"name": "menu", "type": "bool"},
              {"name": "pos1", "type": "float"}, ...],
  "outputs": [{"name": "leds", "type": "leds"}, {"name": "cmd1", "type": "playcmd"}, ...] }
@]]
```

The grid part of the script contract is monome iii's: `event_grid` and
`grid_led` / `grid_refresh`, 1-based. The rest is an addition for scripts that
live in a patch: `tick(ms)` instead of iii's metros, `on_<name>()` for trigger
inputs, and the `inp` / `out` tables for the node's ports.

| the script... | API |
|---|---|
| is called | `init()`, `event_grid(x, y, z)`, `tick(ms)` every ui frame, `on_<name>()` when a trig input fired |
| reads its inputs | `inp.<name>` |
| sets its outputs | `out.<name> = v`; a `playcmd` output is an object: `out.cmd1:sample(f, i)`, `:start()`, `:stop()`, `:cut(pos, quant)`, `:loop(lo, hi, dir)`, `:speed(x)`, `:level(x)`. Its field `out.cmd1.play` reads back what was last commanded (not what the audio is doing). |
| draws | `grid_led(x, y, l)`, `grid_led_all(l)`, `grid_refresh()`, `grid_size_x()`, `grid_size_y()` |
| browses samples | `samples.folders()`, `samples.folder_name(f)`, `samples.count(f)`, `samples.name(f, i)` (1-based) |

Scripts run on the **ui rate** only, never in the audio callback.

- **Runtime:** `fd/lua_node.h` (`fd::LuaScript`) is the same on every target
  and does not include Lua.
- **Implementation:** one shared file, `runtime/src/lua_node.cc`, on every
  target. It runs Lua 5.4.7, the same release and `luaconf.h` as the Hermod
  firmware, without io / os / package. Each target adds a tiny shim
  (`runtime/src/lua_shim.h`): the allocator behind the Lua state (with a byte
  budget) and a log line. Host: `runtime/src/host/lua_shim.cc` (malloc,
  stderr, 192 KB per script, Lua linked from `third_party/lua`). Hermod:
  `runtime/src/hermod/lua_shim.cc` (`hx_lua_alloc` with an
  `hx_lua_budget_t`, 48 KB per script, `hx_log`; the Lua library is the
  firmware's, reached through the export table).
- **Determinism:** math.random is seeded and the string hash seed is fixed,
  so preview renders repeat bit for bit.
- **Errors:** a script error is reported once with a traceback
  (`[mlr.lua] error: mlr.lua:120: ...`). The node then stops: its players go
  silent, its other outputs keep their last values.
- **Runaway scripts:** one callback may run about 2 million Lua instructions
  (about 2 ms on the M7). Past that, the script errors with "script took too
  long". A script that catches that error and keeps looping is stopped for
  good at twice the budget, so a stuck loop cannot hang the device's main loop.
- **Limits:** 192 KB of Lua heap per script; `load()` takes text only. Every
  Lua call runs protected, so no script can crash the host.

### 3. Rich wires stay on the ui side

`keys`, `leds` and `playcmd` are *opaque* wire types: structured values handed
between ui-rate nodes.

- **Connections:** each connects only to its own type. Wiring `playcmd` into a
  float is a compile error that names both ends.
- **Rates:** they never cross between `process()` (audio) and `ui()`. A node
  that needs its ui input on the audio side does the hand-over itself (pattern
  4). The compiler refuses any other route.

`playcmd` carries an `fd::PlayCmd` (`fd/samples.h`). It is a *state*, not an
event:

- **Followed all the time:** sample, play / stop, loop region, direction,
  speed and level.
- **Acted on once:** a jump fires once per new `cutSeq`.
- **Why:** a frame that is dropped or repeated can never lose or duplicate a
  command.

### 4. A node used on the ui side and the audio side splits its methods

`sample.player` has three methods:

| method | rate | job |
|---|---|---|
| `report` | ui | the playhead (`pos`) for the script to draw |
| `control` | ui | takes the PlayCmd, binds files, cues jumps |
| `render` | block | the audio |

- **Why report and control are separate:** the script reads `pos` from the
  player and sends the player its command. If one method did both, the graph
  would have a cycle (player → script → player) and the compiler would refuse
  it. As two methods, `report` runs before the script and `control` after it,
  in the same frame. This is the `core.delay1` rule applied to the ui side.
- **Hand-over to audio:** `control` passes state to `render` through a seqlock
  inside the node. On the device, `control` runs in the main loop and `render`
  in the audio interrupt. The node's own small, tested code handles that, not
  the compiler.

### 5. One node, a backend per target

The player and the script node are portable. What they stand on differs per
target, so their definitions list `targetSources`:

```json
"targetSources": {"host": ["runtime/src/host/samples.cc"], "hermod": ["runtime/src/hermod/samples.cc"]}
```

- **Preview:** the sample library is a folder on disk, with whole files in RAM.
- **Hermod:** the SD card, streamed by the firmware (`hx_smp_*`);
  `runtime/src/hermod/samples.cc` only forwards to it.
- **Other targets:** a target with no entry refuses the node at compile time:
  "MLR (node mlr) is not available on the distingnt target yet (it runs on:
  host)". You get that message, not a link error.
- **Shared API:** the sample backend has one API on every target
  (`fd/samples.h`):
  - a catalog of folders and files;
  - `select` / `cue` on the ui side;
  - a `SampleView` on the audio side, which says which frames are readable
    right now: two spans (the start of the loop and a cued jump target) plus a
    ring window that a streaming target fills around the playhead. The layout
    is the same as the firmware's `hx_smp_view_t`;
  - `samples::loop(voice, lo, hi, dir)` (ui side): the player tells the
    backend the loop region in frames, whenever the region, direction or the
    file length changes, so the target keeps the loop's start in RAM.

### 6. The clock comes from the host: the Transport node

`seq.transport` (`nodes/seq/transport.h`) replaces the Step Clock and a BPM
parameter in an app. The patch does not make its own tempo; the host tells it:

| output | meaning |
|---|---|
| `step` (trig) | fires on every 16th: every 6 ticks of the host's absolute 24 PPQN tick count. **While the clock is not running it fires in every block**, so a quantised jump lands at once |
| `run` (bool) | the host's run flag |
| `tick` (int) | the absolute tick count (0 at START, a bar every 96 ticks) |

- **Block rate:** one value per block, which is what the sample player's
  `clock` input takes. A 16th is therefore at most one block late (1 ms on the
  Hermod).
- **How it is fed:** the Patch gets `fd::Transport transport_` and
  `void transport(uint32_t tick, bool running)` when a node declares
  `"transport": true` (without one, `transport()` is a no-op). The shell
  calls it at the start of every block, before `process()`, from the audio
  context. Hermod: the firmware's clock (internal, MIDI or USB). Preview:
  `render_main` advances a tick count per block from the score: `bpm <x>`
  (default 120) and `<t> run 0|1` (default running from tick 0; START
  restarts the count at 0, like the Hermod).
- `seq.step_clock` stays as a free-running tempo clock for patches that have
  no host clock.

### 7. Many outputs: a mix and stems

`io.audio_out` has a `name`. MLR writes `MIX` on channel 0 and `T1`..`T4` on
1-4.

- **Interface:** `Patch::kAudioOutNames[]` and `info.audioOutNames` publish
  them. For now the convention is that channel 0 is the mix; an explicit
  mix / stem role on `io.audio_out` comes with the Hermod work.
- **Choice:** a host can offer *MIX* (one jack) or *stems* (one jack per
  track); the Hermod does both (below).

## MLR on the grid (16×8)

| where | key | what |
|---|---|---|
| row 1 | 1-4 | select a track (for loading samples) |
| row 1 | 6-9 | start / stop tracks 1-4 (lit = playing) |
| row 1 | 12 | quantise jumps to the clock's 16ths (lit = on) |
| row 1 | 16 | MENU (hold); a hardware button can do the same (`menu` input) |
| rows 2-5 | any | track 1-4. The lit key is the playhead: steady while playing, slow blink when stopped. **Press:** jump there. Inside a running loop the loop stays; outside it, the whole sample loops forwards again. **Hold one key, press a second:** loop between them, forwards if the second is to the right, backwards if it is to the left (the first key has already jumped). Loop ends blink fast. |
| MENU held | row 1 | track select still works, to pick the target track |
| MENU held | row 2 | the folders of the library, up to 16 (opens on the selected track's folder; the open one blinks) |
| MENU held | rows 3-8 | the samples of the open folder, up to 96. **Press:** load it on the selected track and play it (the loaded one blinks) |

- **Starting on the beat:** a stopped track waits for the next 16th, whether
  it starts from a row key, its start key or a menu load. With quantise off,
  everything happens within one ui frame.
- **Within one 16th:** with quantise on, only the last jump pressed during a
  16th happens.
- **Not in this version:** per-track level, speed or reverse from the grid
  (the player has them), pattern recorders, and saving which sample is on
  which track (lost at power-off; a library's numbering also shifts when files
  are added).

## What the preview build shows (checked by test/grid_apps.mjs)

- **Readable playhead:** a ramp sample makes the output value equal to the
  playhead, so the test reads positions straight from the audio.
- **Jumps:** a quantised jump pressed at 0.51 s lands on the 16th at 0.625 s.
- **Loops:** forward and backward two-key loops stay inside their region and
  run the right way. Unquantised jumps land within milliseconds. Stop fades
  to silence.
- **LEDs:** the playhead LED follows the audio, the menu shows the library,
  and two renders are identical.
- **Clicks:** jumps, loop wraps, new files and stops are declicked over 3 ms
  (the step between the last sample heard and the new one fades out, so even
  events a millisecond apart stay continuous).
- **Checks:** a press inside a loop keeps the loop, LEDs use on/off only, and
  two players on one library voice are a compile error.
- **Transport:** at 90 BPM a jump lands on the 16th at 0.667 s; with the clock
  stopped it lands at once; after `run 1` the 16ths count from the restart.

## Hermod, phase 2

What exists on the FirmwareDesigner side (built and tested; the firmware parts
are in `E:/claude/_hermod_firmware/design/APPS.md`):

1. **App plugins (HXP ABI 2).** A graph is an *app* when it uses grid nodes, or
   names more than one `io.audio_out` (or sets `targets.hermod.app: true`;
   `false` forces a plain voice). Apps keep all their outputs. The descriptor
   gets an `hxp_app_t`: `num_outs` / `out_names` from the Patch, `render_multi`
   = `Patch::process` into every output (times `outScale`), `transport` =
   `Patch::transport`, `ui(ms)` = `uiTime` + `ui`, `grid_size` / `grid_key`
   = `gridSize` / `gridKey`, `grid_leds` = a 16 x 16 frame copied from
   `grid().level` with the dirty flag. The shell remembers which keys are
   down, so `grid_focus(0)` sends a release for each one. An app is
   `HXP_F_MONO`, one voice, and gets no notes. Details: TARGETS.md, "hermod".
   `MLR.HXP` is this build of `graphs/examples/mlr.fdg.json`
   (5 outputs `MIX T1 T2 T3 T4`, `HXP_APP_GRID`).
2. **Scripts run in the firmware's Lua.** The plugin contains
   `runtime/src/lua_node.cc` compiled for the M7 and calls the firmware's Lua
   (the whole public API) through the export table. Each script is its own
   `lua_State` with the firmware's allocator and a budget (48 KB). Lua
   numbers are doubles, so this object alone may use the libgcc soft-double
   helpers; it only runs in the main loop. The audio path (player, mixers) is
   audited double-free.
3. **SD streaming.** `runtime/src/hermod/samples.cc` implements `fd::samples`
   over `hx_smp_*`. The player is double-free (an integer frame plus a float
   fraction) and sends the loop region and each cue to the backend
   (`samples::loop`, `samples::cue`). The streaming itself is firmware.
4. **Grid ownership.** The firmware's grid shell decides what is on the grid
   (Grid Composer, or an app page) and calls `grid_focus`. FirmwareDesigner's
   part is the held-key bookkeeping above.
5. **Outputs: MIX or stems.** `out_names` tells the firmware how many stems
   there are; the track's AUDIO / STEMS lane algorithm (firmware) places them.
6. **Transport.** The `seq.transport` node (above) in place of the Step
   Clock. The firmware hands the plugin the absolute 24 PPQN tick count and the
   run flag before every block; jumps stay quantised to the block, while the
   clock is stopped they land at once.
7. **Threads.** `ui` and `grid_*` run in the main loop, `transport` and
   `render_multi` in the audio interrupt, on one core. The player's seqlock
   relies on that and on 32-bit loads and stores being atomic on the M7.

### Not verified here

The firmware side is not run by FirmwareDesigner's tests. They check what this
repo can: the plugin's descriptor, app table and relocations (through two
independent loaders: the build's audit and the Unicorn harness), the list of
firmware symbols it needs against the export contract, and the whole app shell
running natively (`test/hxp_app_driver.cpp`: the hxp_app_t functions called
as the firmware would, output compared with the preview). Running on the
device needs the firmware's `hx_smp_*`, Lua exports and app host, and the
`MLR_SAMPLES` folder on the card.
