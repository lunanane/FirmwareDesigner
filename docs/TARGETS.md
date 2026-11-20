# Targets

Every target is one shell file (`targets/<t>/`) plus one driver
(`tools/fdc/targets/<t>.mjs`). The driver writes the generated patch, a
two-line unity `main.cpp` (patch, then shell) and any per-target glue, then
runs the toolchain.

External SDK locations default to the sibling repos and can be overridden in
an untracked `fd.config.json`:

```json
{ "ntApiDir": "E:/claude/DistingNT-CustomAlgos/distingNT_API",
  "arplusDir": "E:/claude/arplus-drums",
  "libDaisyDir": "E:/claude/arplus-drums/libDaisy",
  "hermodDir": "E:/claude/_hermod_firmware/fw/hermod",
  "hostCxx": "g++", "armCxx": "arm-none-eabi-g++" }
```

## host

`fdc build --target host` builds `build/host/<name>/render.exe`:

- `render.exe score.txt out.wav` renders a score (format in
  `targets/host/render_main.cpp`) to 32-bit float WAV.
- `render.exe --info` prints the patch interface.
- Notes for `io.note` patches: `<t> noteon <note> [vel] [legato]`, `<t> noteoff`, `<t> pitch <note>`
  (the editor preview plays a default four-note arpeggio when the graph has an `io.note`).

Flags: `-O2 -ffp-contract=off -DTEST`. These are reproducible floats and the
same settings as the arplus-drums desktop harness.

## distingnt

`fdc build --target distingnt` builds `build/distingnt/<name>/<name>.o`.
`fdc flash --target distingnt` pushes it with `DistingNT-CustomAlgos/tools/nt_push.py`
(USB MIDI SysEx).

- **Toolchain:** the same flags as the API's examples: Cortex-M7 hard float,
  `-Os -fPIC`, `-c` only, no link step.
- **Parameters:** trigger CV inputs, audio inputs, audio outputs (each with
  add/replace mode), then the patch params on a "Patch" page. Each param's
  decimals become `kNT_scaling10/100/1000`, reduced automatically so the
  range fits int16.
- **Triggers:**
  - A CV bus rising through 1 V fires (re-armed below 0.5 V). Velocity is
    `volts / 5`.
  - The block is split at the edge, so the hit is sample-accurate.
  - MIDI note-on from C1 (36) upwards fires trigger 0, 1, …
- **Memory:** `Patch` (all DSP state) goes in DTC and the algorithm struct in
  SRAM. DTC is tight on the NT (a preset failed to restore at about 3 KB
  extra in drumMachine). The build log does not yet print `sizeof(Patch)`.
  See the roadmap.
- **Symbol audit:** the build lists the undefined symbols. It warns on
  anything not known to resolve and fails on `log2f`. Known good: `memcpy`,
  `memset`, `tanhf`, `powf`, `round`, `NT_*`.
- **Caveat:** the vendored MI code needs globals (`plaits::kSampleRate`,
  `stmlib::Random::rng_state_`). Every FD plugin defines its own copy, as
  drumMachine does.

## Boards (Daisy Seed, Patch SM, …)

A **board file** (`boards/<name>.board.json`) describes the physical
hardware: the SOM and the pins of its pots, CV inputs, gates, buttons,
encoders and LEDs. Building for it is `fdc build <graph> --target <name>`, or
picking it in the editor's target menu. To support a new DIY module, write a
new board file; the patch and the compiler don't change. The boards that
ship:

| board | SOM | notes |
|---|---|---|
| `seed` | Daisy Seed | An example breakout. Copy it and edit the pins to match your wiring. |
| `patch_init` | Patch SM | Electrosmith Patch.Init(): 4 knobs, 4 CV, 2 gates, button and toggle. Not yet verified on hardware. |
| `arplus` | Patch SM | Delegates to the dedicated ArPlus target (below). |
| `amyboard` | ESP32-S3 | Dedicated ESP-IDF target: a native app replacing AMY/Tulip. See [targets/amyboard/README.md](../targets/amyboard/README.md). |
| `melon` | XIAO RP2350 | Dedicated arduino-cli target for the WGD Modular Melon (below). |

```json
{
  "title": "My module", "som": "seed", "app": "BOOT_NONE",
  "audio": { "fullScaleVolts": 5, "blockSize": 16 },
  "analog": [
    { "name": "Cutoff", "pin": "A0" },
    { "name": "CV 1", "pin": "A4", "cv": true, "raw": [0, 1], "range": [5, -5] }
  ],
  "gates":    [{ "name": "Gate", "pin": "D9", "invert": true }],
  "buttons":  [{ "name": "Tap", "pin": "D7" }, { "name": "Mode", "pin": "D8", "latching": true }],
  "encoders": [{ "name": "Enc", "a": "D1", "b": "D2", "click": "D3" }],
  "leds":     [{ "name": "LED", "pin": "D13" }]
}
```

- **Pins** use libDaisy's names: Seed `D0..D30` and `A0..A11`; Patch SM
  `A1..D10` for GPIO and `CV_1..CV_8` / `ADC_9..ADC_12` for analog (`"adc"`
  instead of `"pin"`), with gates as `{"gate": 1}` and `{"gate": 2}`.
- **Analog inputs**: `raw` is what the ADC reads (Seed 0..1; Patch SM CV
  -1..1), and `range` is the physical value that maps to. Pots: 0..1 spans the
  param. CV inputs (`"cv": true`): volts, with 0..5 V spanning the param or
  used as a trigger (1 V on / 0.5 V off).
- **Buttons**: momentary buttons fire button triggers or flip a toggle on
  each press. `"latching": true` switches make the toggle follow the switch.
- **Encoders**: 64 detents for a param's full range; the click can be a
  trigger (`click:N`).
- **Bindings** in the graph use `"targets": {"<board>": {"bind": {...}}}` with
  `pot:N`, `cv:N`, `gate:N`, `button:N`, `encoder:N`, `click:N`, or an
  element's name. Unbound items get sensible defaults, and the build log
  prints the table.
- **Memory**: `BOOT_NONE` puts the app in the 128 KB internal flash, which
  holds the examples. Bigger apps use `"app": "BOOT_SRAM"` and the Daisy
  bootloader.
- **Flashing**: `fdc flash --target <board>` runs libDaisy's `program-dfu`.
  Put the board in DFU first (hold BOOT, tap RESET).

## arplus

`fdc build --target arplus` builds `build/arplus/<name>/build/<name>.bin`
with libDaisy. `fdc flash --target arplus` flashes it.

- **Hardware layer:** `arplus::Hardware` and `usb_control` are copied from
  arplus-drums at build time; that repo stays the source of truth. The layer
  handles:
  - the pot mux;
  - CV calibration;
  - jack detection (unpatched CVs never trigger);
  - the `arplus-boot` USB command.
- **Memory:** the app runs from SRAM via the Daisy bootloader (`BOOT_SRAM`,
  QSPI at `0x90040000`), the same layout as arplus-drums.
- **Audio:** 48 kHz, blocks of 16. Controls are read at 1 kHz.
- **Output:** graph out 0 goes to L and out 1 to R (mono patches feed both).
  5 V is codec full scale, with the arplus-drums soft clip on top.
- **Bindings** (`targets.arplus.bind` in the graph):
  - `"<param>": "pot:N"` maps 0..1 onto min..max.
  - `"<param>": "cv:N"` maps 0..5 V onto min..max (default when unpatched).
  - `"<trigger>": "gate:N"` or `"<trigger>": "cv:N"` (1 V / 0.5 V thresholds).
  - Unbound params take the free pots in panel order. Unbound triggers take
    the gates, then the CV inputs.
- **Feedback:** LED k flashes on trigger k.
- **Flashing:** `targets/arplus/flash_bin.py` runs arplus-drums'
  `tools/flash.py` logic on the new binary: USB `arplus-boot`, Daisy
  bootloader detection, then dfu-util. It needs pyserial, dfu-util and the
  WinUSB driver, the same as `flash.py`.

Pot index → panel name: 0 TONE, 1 CHORD, 2 TONIC, 3 CHORD SIZE, 4 RESONANCE,
5 CUTOFF, 6 CONTOUR, 7 ASSIGN, 8 STRINGS, 9 WIDTH.

## melon

The WGD Modular Melon is HAGIWO's MOD2 hardware: a 4 HP module on a Seeed
XIAO RP2350 (Cortex-M33 at 150 MHz with a single-precision FPU, 520 KB SRAM,
2 MB flash). `fdc build --target melon` builds
`build/melon/<name>/build/fd_<name>.ino.uf2` with **arduino-cli** and the
**arduino-pico** core (`rp2040:rp2040`, FQBN `rp2040:rp2040:seeed_xiao_rp2350`),
the same toolchain as the official firmwares
(github.com/wgd-modular/melon-firmwares).

One-time setup:

```
arduino-cli config init --additional-urls https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json
arduino-cli core update-index
arduino-cli core install rp2040:rp2040
arduino-cli lib install "Adafruit NeoPixel"
```

The driver looks for `%LOCALAPPDATA%\Programs\arduino-cli\arduino-cli.exe`,
then `arduino-cli` on the PATH; `arduinoCli` in `fd.config.json` overrides it.

- **Audio:** `PWMAudio` on GPIO1 (DMA, 48 kHz, blocks of 32) into the
  module's RC filter. It is mono: the jack carries the mean of the patch
  outputs, and 5 V is full scale. The PWM gives roughly 10 bits.
- **Cores:** core 0 renders audio. Core 1 reads the controls at about 1 kHz
  and drives the WS2812 LED, which flashes on every trigger.
- **Controls and bindings** (`targets.melon.bind`):

  | binding | hardware |
  |---|---|
  | `pot:0`, `pot:1`, `pot:2` | POT1 (A0), POT2 (A1), POT3 (A2) |
  | `cv:0` | the CV jack. It shares A2 with POT3, so a patch uses one or the other. |
  | `gate:0`, `gate:1` | IN1 (GPIO7), IN2 (GPIO0); digital |
  | `button:0` | the button (GPIO6) |

  - Unbound params take the pots in order, and toggles take the button.
  - Unbound triggers take the gates, then the button.
  - CV ins take the CV jack. Gate-mode CV ins take a free gate jack and read
    0 / 5 V.
  - Anything left over keeps its default value (CV ins: 0 V).
- **CV scaling is not calibrated.** The input stage inverts, and the sources
  disagree on its range. The board file maps the ADC linearly from 5 V at
  raw 0 to 0 V at full scale (`cvScale` in `boards/melon.board.json`).
  Measure the jack and adjust before relying on V/oct.
- **CPU:** 48 kHz leaves about 3100 cycles per sample. All examples build
  (65–73 KB), but none has run on a module yet. If a patch glitches, lower
  `audio.sampleRate` in the board file.
- **Flashing:** `fdc flash --target melon` copies the .uf2 onto the RP2350
  boot drive. To get that drive, hold BOOT on the XIAO and tap RESET.

## hermod

`fdc build graph.fdg.json --target hermod` builds `build/hermod/<graph>/<NAME>.HXP`: a plugin for the modded
Squarp Hermod (own firmware, `E:/claude/_hermod_firmware/fw/hermod`). The file goes to `/HERMODX/VOICES/` on the SD
card; the firmware relocates it into internal flash and runs it from there. The ABI (version 2, descriptor 64 bytes)
is `src/plugin/hxp_abi.h` in the firmware tree (`hermodDir` in `fd.config.json`; the header is included from there,
not copied), `design/PLUGINS.md` and `design/APPS.md` there. Version 1 files no longer load: rebuild every plugin.

There are two kinds of plugin:

- **Voice plugin** (the default): a note-driven mono voice, described below.
- **App plugin**: a graph that **uses grid nodes**, or **names more than one `io.audio_out`** (an output with a
  `name` prop; the unnamed second outputs of the Plaits examples are only dropped), or has
  `"targets": {"hermod": {"app": true}}`. `"app": false` forces a voice. The decision is `isApp()` in
  `tools/fdc/targets/hermod.mjs`. See "App plugins" below.

**Notes: `io.note`.** A monophonic note input, at most one per patch (a second one is a compile error). Outputs:
`pitch` (MIDI semitones, 60 = C4, fractions allowed, follows `set_pitch`), `gate` (0 / 1), `velocity` (0..1, latched at
note-on) and `trig` (fires in the block after a non-legato note-on). pitch, gate and velocity are control-rate values;
trig behaves like `io.trigger`'s. The Patch gets `kNumNotes`, `noteOn(note, vel, legato)`, `noteOff()` and
`setPitch(note)` (empty inline stubs when the graph has no `io.note`). A note-off in the same block as its note-on keeps
the gate high for that block. A note-on that follows a note-off in the same block (no audio rendered between them) fires
`trig` again and the gate **stays high**: no gate edge exists for the graph to see, so retrigger envelopes from `trig`
(`env.exp_decay`, `hxv.adsr` and the other trig inputs do); an edge detector on `gate` would miss the second note. The other targets reject a graph with `io.note` ("io.note is not supported on ...");
the host preview plays it (score lines `noteon` / `noteoff` / `pitch`).

**The shell** (`targets/hermod/hxp_shell.cpp`): state is the Patch object itself (`state_bytes = sizeof(Patch)`, placement
new in `init`, so the firmware's zeroed 8-byte aligned block is enough). `set_param` goes to `setParam`; `note_on` /
`note_off` / `set_pitch` to the `io.note` methods. A graph **without** `io.note` still plays: `note_on` fires
`io.trigger` 0 with the velocity (not when legato) and feeds a V/oct `io.cv_in` with `(note - 60) / 12` volts.
`render` runs `process` with silent audio inputs and takes output channel 0 (mono), multiplied by `outScale` (default
0.2: graph audio is in volts, 5 V = synth bus full scale, like the ArPlus codec mapping). Param table, group names,
flags and the model name are generated into `hxp_glue.h` from the graph.

**App plugins** (MLR is the first: `graphs/examples/mlr.fdg.json` -> `MLR.HXP`). The descriptor's `app` points at an
`hxp_app_t` (hxp_abi.h); the shell (`targets/hermod/hxp_shell.cpp`, `HX_APP`) fills it:

| hxp_app_t | implemented as |
|---|---|
| `num_outs`, `out_names` | `Patch::kNumAudioOut` (1..8), `Patch::kAudioOutNames` (the `io.audio_out` names: MIX, T1..T4; the firmware shows 4 characters) |
| `flags` | `HXP_APP_GRID` when the Patch has a grid |
| `render_multi` | `Patch::process` into all outputs (silence in channels the graph does not write), each times `outScale` |
| `transport` | `Patch::transport(tick, running)`: the absolute 24 PPQN tick count and run flag, before every block (a `seq.transport` node turns them into 16th steps; patches without one ignore it) |
| `ui` | `Patch::uiTime(ms)` + `Patch::ui` (no screen pages are drawn) |
| `grid_size`, `grid_key` | `Patch::gridSize`, `Patch::gridKey`; the shell keeps a bit per key that is down |
| `grid_focus` | 0: a release `gridKey(x, y, 0)` for every key still down (so nothing stays stuck); 1: the next `grid_leds` reports dirty |
| `grid_leds` | a 16 x 16 byte frame (`[y * 16 + x]`, levels 0..15) copied from `grid().level`; `*dirty` = the Patch changed it since the last call (cleared on read) |

The descriptor has `HXP_F_MONO` and `max_voices` 1; `note_on` / `note_off` / `set_pitch` / `render` do nothing (the app
plays itself). `state_bytes` is `sizeof(State)`: the Patch, then the shell's buffers (held keys 32 bytes, LED frame 256
bytes, a flag). The app's `io.param` nodes become `set_param` parameters as for a voice (MLR has none).

**Script nodes and the sample library on the Hermod.** A graph with a script node (`app.mlr`, any `scripts/**/*.lua`) or a
`sample.player` also compiles its per-target sources (`targetSources.hermod` in the node definitions), each into its own
object that is audited on its own and then linked into the plugin:

| source | job | may call |
|---|---|---|
| `runtime/src/lua_node.cc` | `fd::LuaScript`, shared with the host build: one `lua_State` per script, the grid / sample / player bindings, the instruction budget (main loop only) | the public Lua API, `setjmp` / `longjmp`, C string functions, `snprintf`; **libgcc soft-double helpers** |
| `runtime/src/hermod/lua_shim.cc` | the allocator (`hx_lua_alloc` with an `hx_lua_budget_t`, cap 48 KB) and the log (`hx_log`) | `hx_lua_alloc`, `hx_log`, `lua_newstate` |
| `runtime/src/hermod/samples.cc` | `fd::samples` over `hx_smp_*` (`fd::SampleView` and `hx_smp_view_t` have the same layout, static_assert-ed) | `hx_smp_*` |

**Doubles.** Lua's `lua_Number` is a `double`, so `lua_node.cc` compiles to soft-double code (`__aeabi_dmul`, `__aeabi_f2d`,
...) and 64-bit integer helpers (`__aeabi_f2lz`). Those come from libgcc, which is linked into the plugin (they are not
firmware exports), and only `lua_node.cc`'s object may use them: it runs in the main loop only. The object with the Patch
and the shell (the whole audio path: sample player, mixers, DSP) is still audited double-free, exactly as for a voice. The
sample player keeps an integer frame plus a float fraction for this reason.

**The firmware's export contract** (what `hxp_exports[]` must resolve by name; `hermodExportContract()` in hermod.mjs):

- **libm and memory, as for voices:** `memcpy memset memmove sinf cosf tanf expf logf log2f log10f powf sqrtf tanhf floorf ceilf fmodf atanf atan2f roundf lrintf fabsf exp2f asinf acosf sinhf coshf truncf`
- **host services** (hxp_abi.h): `hx_log hx_millis hx_lua_alloc hx_smp_folders hx_smp_folder_name hx_smp_files hx_smp_file_name hx_smp_select hx_smp_cue hx_smp_loop hx_smp_view hx_smp_seek`
- **C library:** `strlen strcmp strncmp strchr strcspn strstr memchr snprintf setjmp longjmp`
- **the whole public Lua 5.4.7 API:** every function declared `LUA_API` / `LUALIB_API` / `LUAMOD_API` in `lua.h`, `lauxlib.h`, `lualib.h` (154 names; the list is read from `third_party/lua`), built against the same `luaconf.h` (64-bit `lua_Integer`, `double` numbers; `lua_getextraspace` is a macro, so `LUA_EXTRASPACE` must match too) and the same newlib `jmp_buf` layout as the plugin toolchain (arm-none-eabi-gcc 10.3).

What MLR.HXP actually leaves undefined (a subset of the above): `hx_log hx_lua_alloc hx_smp_cue hx_smp_file_name hx_smp_files
hx_smp_folder_name hx_smp_folders hx_smp_loop hx_smp_seek hx_smp_select hx_smp_view`, `longjmp setjmp memcpy memset snprintf
strchr strcspn strlen strncmp`, and `lua_callk lua_close lua_createtable lua_error lua_getfield lua_getglobal lua_gettop
lua_isnumber lua_newstate lua_pcallk lua_pushboolean lua_pushcclosure lua_pushinteger lua_pushlightuserdata lua_pushnil
lua_pushnumber lua_pushstring lua_pushvalue lua_rawgeti lua_setfield lua_setglobal lua_sethook lua_settop lua_toboolean
lua_tointegerx lua_tolstring lua_tonumberx lua_touserdata lua_type luaL_checkinteger luaL_checkversion_ luaL_error
luaL_loadbufferx luaL_optinteger luaL_ref luaL_requiref luaL_setfuncs luaL_tolstring luaL_traceback luaopen_base
luaopen_coroutine luaopen_math luaopen_string luaopen_table luaopen_utf8`. The build log prints the exact list for any
plugin; `test/hermod_target.mjs` checks it against the contract.

**Graph options** (`"targets": {"hermod": {...}}`, all optional):

| key | meaning |
|---|---|
| `file` | file name, 8.3 safe: upper case `A-Z0-9_`, at most 8 characters (default: the graph name; a graph name with other characters is a build error, a longer one is cut with a warning). Set `file` for graphs in a library: two names with the same first 8 characters would overwrite each other on the SD card |
| `name` | name in the model list, at most 12 characters (default: graph label) |
| `author` | default `FirmwareDesigner` |
| `groups` | PARAM page groups by param name: `[["Cutoff","Res"],["Decay"]]` = P1, P2 (or `{"Cutoff": 0, "Decay": 1}`). Unlisted params fill the free slots in order, 4 per group; more than 4 in a group or more than 32 params is an error |
| `groupNames` | up to 8 names for P1..P8 (default `P1`..`P8`) |
| `maxVoices` | suggested polyphony limit (default 0 = none) |
| `mono` | `true`: `HXP_F_MONO`, one instance per track |
| `needsGate` | force `HXP_F_NEEDS_GATE` (default: set when `io.note`'s gate output is wired) |
| `outScale` | audio scale, default 0.2 (apps: every output) |
| `app` | `true` / `false`: force an app plugin / a voice plugin (default: decided by the graph, see above) |

Param ranges are checked at build time: `min`, `max` and `default` must be finite and `min < max` (otherwise the build stops naming the param).

Params come from the `io.param` nodes in order (the index is the `set_param` index): name, min, max, default, unit
(`hz`, `seconds`, ... map 1:1 onto `HXP_UNIT_*`), decimals. A param node whose info carries an `enums` list becomes an
`HXP_UNIT_ENUM` param (min 0, max count - 1).

**Toolchain.** `arm-none-eabi-g++` (gcc 10.3): `-std=gnu++17 -mcpu=cortex-m7 -mthumb -mfpu=fpv5-sp-d16 -mfloat-abi=hard
-O2 -fno-pic -fno-rtti -fno-exceptions -fno-threadsafe-statics -fno-unwind-tables -fno-math-errno -ffunction-sections
-fdata-sections -fsingle-precision-constant -nostdlib`. (`-fsingle-precision-constant` makes unsuffixed literals float, so `1.5` costs nothing; doubles still come from calling `sin` / `pow` on floats or from `double` variables, which the audit reports.) Then a partial link `-r --gc-sections -u hxp_plugin ... -lgcc`
(gc works with `-r` in binutils 2.36: only what `hxp_plugin` reaches stays, plus the libgcc members it needs), and
`objcopy` removes `.ARM.exidx/.ARM.extab`, `.comment`, notes and debug info. The result keeps per-function sections
(`.text.<fn>`, `.rodata.<x>`, `.rodata.str1.N`, `.data.*`, `.bss.*`; all `sh_addr` 0, symbol values section relative).
Merging them with a linker script is possible but gives sections a non-zero address in `-r` mode, so it is not done.

**Audits** (an error stops the build and names the symbol):
- undefined symbols must be in the Hermod export list (`memcpy memset memmove sinf cosf tanf expf logf log2f log10f
  powf sqrtf tanhf floorf ceilf fmodf atanf atan2f roundf lrintf fabsf exp2f asinf acosf sinhf coshf truncf`). The
  compiled objects are audited before libgcc is linked in, so double precision (`sin`, `pow`, `__aeabi_dmul`,
  `__aeabi_f2d`, ...) is reported with the hint to use `sinf` / `1.0f` literals instead of silently linking soft-double
  code. C++ runtime symbols (`__cxa_*`, `operator new`) are reported as such.
- **per object** (app plugins with script / sample nodes have several): the Patch + shell object gets only the list
  above, whatever else the plugin contains. The Lua API, `setjmp`, the C string functions and soft-double helpers are
  accepted only in `lua_node.cc`'s object; `hx_lua_alloc` / `hx_log` only in the Lua shim; `hx_smp_*` only in the samples
  shim. A plain voice using any of them is reported as "a firmware service a plugin of this kind may not use". After the
  link, whatever is still undefined must be in the union of what its objects may use.
- `.init_array` / `.ctors` (static constructors) are rejected.
- relocation types are listed in the log; anything outside `R_ARM_ABS32 REL32 THM_CALL THM_JUMP24 THM_JUMP11
  THM_JUMP8 THM_MOVW_ABS_NC THM_MOVT_ABS NONE V4BX TARGET1` (and `PREL31`, which is an error) is a warning.

The build log prints plugin size, flash (text + rodata), shared RAM (`.data` + `.bss`; per voice it is `state_bytes`)
and the param table with groups.

**Unicorn check.** (ABI 2.) For an **app plugin** the harness loads, relocates and prints the descriptor and the app table
(`--json`: `app.num_outs`, `out_names`, `flags`, function addresses in flash) but does not render: the firmware services
(`hx_*`, Lua) resolve to stubs, and emulating them is not worth it. `test/hermod_target.mjs` instead compiles the app shell
natively with the host script runtime and sample library (`test/hxp_app_driver.cpp`, which calls the `hxp_app_t` functions as
the firmware would) and compares MLR's output with the host preview (0.2 x the preview, all five outputs), including the
release the shell sends on `grid_focus(0)`. `py -3 tools/hermod_plugtest.py <file.HXP> [--note 48 --velocity 1 --hold 0.4 --samples 48000
--param IDX=VALUE --wav out.wav --count 1024 --json --legato-at SEC --legato-note N --pitch-at SEC --pitch N --block 32|random --seed S]` is a second, independent loader: it lays the sections out in a
fake flash / RAM, resolves the libm imports against a real newlib (single precision, built once into
`build/hermod/_plugtest/`), applies the relocations, prints the descriptor, renders under Unicorn (Cortex-M7, hard
float, blocks of 32 or random 1..32) and reports instructions per sample. It also checks that the state block is 8-byte
aligned and zero before `init`, and that `render` never writes past its `n` samples. `node test/hermod_target.mjs` runs it on the example and on
a note-less graph and compares the output with the host build (relative difference about 1e-7: only FMA contraction
and constant precision differ).

Example: `graphs/examples/hermod_simple_voice.fdg.json` (Note In -> saw -> SVF -> decay VCA, 4 params in two groups).
