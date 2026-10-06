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
  "hostCxx": "g++", "armCxx": "arm-none-eabi-g++" }
```

## host

`fdc build --target host` builds `build/host/<name>/render.exe`:

- `render.exe score.txt out.wav` renders a score (format in
  `targets/host/render_main.cpp`) to 32-bit float WAV.
- `render.exe --info` prints the patch interface.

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
