# Lua grid nodes (design)

> Built differently: every `scripts/**/*.lua` file with an `@fd-node` header is
> now its own node type, with grid `keys` / `leds` wires and an iii-style API.
> See [GRID_APPS.md](GRID_APPS.md). The notes below are the original plan for
> running the existing 8×4 scripts unchanged; that is still to do on top of it.

Goal: prototype 8×4 grid sequencer scripts and the synthesis they play in one
patch. The scripts already written for Hyper_Rasp (`E:/claude/_HYPER_RASP/scripts/*.lua`)
and the mp44 macropad (`E:/claude/MacroPad_Mp44/iii-mp44`, which runs the same
files) should run unchanged. The Lua loop runs locally: in the desktop preview
and on the device, never in the cloud.

## The script contract

Use the subset that both hosts share (derived from monome iii):

| direction | API |
|---|---|
| host → script | `event_grid(x, y, z)`, `event_midi(248, 0, 0)` at 24 PPQN, `framework_tick()`, `start_playback()`, `stop_playback()`, `set_param(name, value)`, `set_pattern(steps)`, `root_note_changed(n)`, `scale_changed(pcs)` |
| script → host | `grid_led(x, y, level, role)`, `grid_led_bg`, `grid_led_all`, `grid_refresh()`, `midi_note_on(note, vel, ch)`, `midi_note_off(...)`, `pattern_changed(steps)`, `set_root_note`, `current_root_note`, `set_scale`, `current_scale`, `euclidean(k, n)` |
| declarations | `PARAMS` (pages of 4), `FOLLOWS_TRANSPORT`, `GRID_WIDTH = 8`, `GRID_HEIGHT = 4` |

The grid is 1-based with the origin at the top left. Levels run 0..15, and
colours come from role names, never from RGB values in the script. Lua is
5.4/5.5 (the scripts use `//` and bit operators).

## In the graph

`seq.lua_grid` node:

- **props:**
  - `script`: a path below `scripts/`, or inline text;
  - `voices`: polyphony of the note outputs;
  - `drum_map`: notes mapped to trigger outputs, for drum scripts like
    `grid_seq` and `euclid_trigger`.
- **inputs:**
  - `bpm` (control rate), or `clock` (trigger, 24 PPQN), for an external clock;
  - `run` (bool).
- **outputs:**
  - per voice: `trig`, `gate`, `note` (MIDI note, float), `velocity`;
  - per drum-map row: `trig_k` and `vel_k`.

  These connect straight into the drum models (`trig`, `accent`) or through
  `math.note_to_f0` into oscillators.
- **parameters:** the script's `PARAMS` become `io.param`-like parameters, so
  the disting NT shows them and the ArPlus can bind them to pots.

## Execution model

Lua never runs in the audio callback. The node is the first user of a fourth
rate, `ui` (see ROADMAP):

1. The `ui` part runs in the shell's main loop at 1 kHz. It advances the clock,
   calls the script (`event_midi(248)` for each pulse that is due, plus
   `framework_tick`), and collects the note events, each stamped with the
   sample time of its pulse.
2. A lock-free single-producer/single-consumer queue carries the stamped
   events to the audio side. The audio side fires each one at its exact sample,
   the same way the disting NT shell already splits blocks at trigger edges.
3. The clock is scheduled a few milliseconds ahead of the audio clock, so a
   slow script call (about 2-6 ms on the RP2040, about 4× less on the M7) only
   uses up the lead time and never drops a step. This is Hyper_Rasp's
   tick-stamping model.

Per target:

- **host / preview:** Lua 5.4 (MIT, vendored in `third_party/lua`) is built into
  `render.exe`, and the events are stamped deterministically, so offline renders
  repeat exactly. `math.random` is seeded per render.
- **editor:** an 8×4 grid widget on the node shows the LED levels with their
  role colours. Clicks call `event_grid`, and `PARAMS` appear as controls. For
  live play the grid runs in the browser: Fengari, a Lua 5.3 VM in JS, handles
  `//` and the bit operators. Its note events become the preview score, and the
  loop re-renders as the pattern changes.
- **disting NT:** draw the 8×4 grid on the 256×64 screen, with pots and encoders
  as the cursor and a press as `z`. A USB-MIDI grid can also play it: the mp44
  sends notes, and notes map to keys.
- **ArPlus:** it has no grid, so an external grid over USB MIDI plays it (the
  mp44 again). `arplus::Hardware`'s 7 buttons can page between views.

Memory on the M7: an idle state is about 11 KB, and each script running uses
20-40 KB. Scripts are compiled to stripped bytecode on the host with the same
`luaconf` (`LUA_32BITS` on the device, as mp44 does) and streamed from flash.
The incremental GC is tuned the way mp44 found works (pause 115, stepmul 1000).

## Steps

1. Vendor Lua 5.4 into `third_party/lua`, build it into the host renderer, and
   write a conformance harness modelled on mp44's `tools/test_engine.lua` that
   runs all 8 scripts headless.
2. Add the `seq.lua_grid` node and the `ui` rate in the compiler, with event
   stamping and the SPSC queue in `runtime/include/fd`.
3. Add the editor grid widget, run by Fengari in the browser, feeding the
   preview score.
4. Bring it to the targets: Lua on the disting NT (DRAM heap), the grid on the
   NT screen, and MIDI grid input on the ArPlus.
