# Roadmap

What exists:

- the node contract, the compiler and three targets;
- the editor, with Group/Ungroup, Code nodes (Codify/Expand) and box
  selection;
- the Plaits analog kick, snare and 808 hi-hat as graphs of drum blocks, each
  proven bit-exact against the original class;
- Felucca's physical models (MIT): string, modal, membrane and sympathetic,
  as block nodes.

These are the next steps, in a sensible order.

## Felucca (hugelton/Felucca)

Licence: the project is GPL-3.0-only, except `phys_dsp.c` and `phys_symp.c`
(MIT, vendored) and `fm6_core.c` (Apache-2.0, the msfa/Dexed 6-operator FM
core). **Open decision:** whether FirmwareDesigner may include Felucca's GPL
engines. Taking them in would make every firmware built with them GPL-3.0. The
options:

- MIT/Apache parts only;
- opt-in `third_party/felucca_gpl/` nodes, tagged `"license": "GPL-3.0-only"`,
  with fdc warning when they are built;
- clean-room float re-implementations written from the design notes in
  Felucca's headers.

- [x] PHYS: string, modal, membrane and sympathetic, as block nodes; example
      `phys_ensemble`.
- [ ] FM6: a DX7 6-operator block node with 32 algorithms and .syx patches
      (Apache core). It needs our own generator for the `SINE`/`FM6_*` tables,
      because Felucca's `gen_tables.py` is GPL.
- [ ] After the licence decision: the ANALOG, NOISE, LOFI, VOICE (Klatt
      formant), PHASE (phase distortion) and DRUM engines. Felucca's integer
      code runs at 44.1 kHz with fixed `CTL = 32` blocks; its float originals
      and our own blocks are the better base on the M7.

## Send / receive, screen UI builder (experimental)

See [SCREEN_UI.md](SCREEN_UI.md). The steps, in order:

1. public variables (`send`/`receive`) with a right-click create menu and a
   panel listing them;
2. the `ui` rate (shared with Lua);
3. page state, `route` and `select`;
4. screen pages with live previews on monochrome OLEDs (NT 256×64 first).

## Lua grid sequencer nodes

See [LUA_NODES.md](LUA_NODES.md). In short: run the existing 8×4 Hyper_Rasp /
mp44 scripts in a `seq.lua_grid` node. It executes on the new `ui` rate, never
in the audio callback, and sample-stamps its notes. The editor gets a grid
widget; on hardware the grid is the NT screen or an mp44 over USB MIDI.

## Before the first hardware test

- [ ] disting NT: load `plaits_drums.o` on the module. Check that it appears,
      that the params and pages look right, that CV triggers are
      sample-accurate, and that the MIDI notes work.
- [ ] disting NT: report `sizeof(Patch)` (DTC) in the build log and warn above
      a budget. The build should print it from a `static_assert`-style probe
      object, or from `nm -S` on a sized symbol.
- [ ] ArPlus: flash `plaits_drums.bin`. Check the gates, the pots, the LEDs,
      and the CPU load (add the DWT meter from arplus-drums' `audio_path.cpp`
      to the shell and print it over USB).

## Library: more of Plaits, granular

The vendored code only has the Plaits *drum* voices so far. For the other
engines:

1. Vendor the shared pieces from `pichenettes/eurorack` the same way as
   before (see NODE_AUTHORING's porting checklist):
   - `plaits/dsp/oscillator/*`: the polyBLEP oscillators, variable-shape,
     string and formant oscillators;
   - `plaits/dsp/fx/*`;
   - `plaits/resources.cc` LUTs, only where they are needed.
2. Wrap each engine whole as a block node, e.g. `plaits.va_native` and
   `plaits.fm_native`. That immediately makes all 16 engines patchable.
3. Decompose them into the generic nodes they are made of. Most engines are
   2-4 oscillators plus a mix or waveshaper. The candidates:
   - virtual analog;
   - waveshaping (a slope oscillator into a waveshaper LUT);
   - 2-op FM (two sine phasors with feedback);
   - the formant/grain engine;
   - the additive engine (a bank of sine oscillators);
   - the swarm, string (Karplus with a delay node) and modal (an SVF bank)
     engines.
4. Each decomposition gets an equivalence test like the drums.

New generic nodes this needs:

- polyBLEP saw/square/triangle;
- a delay line with an SDRAM/DRAM buffer (needs the arena, see below);
- wavetable/LUT lookup;
- a sample-and-hold;
- an envelope follower;
- a slew limiter;
- crossfade and equal-power pan;
- MIDI note to f0.

## Compiler

- [ ] **Memory regions.** Let nodes declare large buffers (`"memory": {"bytes":
      "...", "region": "large"}`). Carve them from `fd::Arena` (DRAM on the NT,
      SDRAM on Daisy) in `init()`. Delays, reverbs, Rumble and CombBody need
      this.
- [ ] **Control-rate change detection.** Recompute control items only when
      their inputs changed, which helps graphs with many knob maths.
- [ ] **UI rate.** A fourth rate for drawing nodes. On the NT these are
      `draw()`/`customUi()`; on the ArPlus they run in the main loop. Values
      cross from audio to UI through a latest-value register, never by locking.
- [ ] **Explicit rate conversion.** Audio → control (sample and hold at the
      block start, peak, or RMS) as nodes rather than errors.
- [ ] **Voices.** A container for polyphony: N instances of a subgraph plus a
      voice allocator.
- [ ] **Parameter smoothing** as a per-param option on `io.param` (a linear
      ramp per block, as arplus-drums does for 40 of its params).
- [ ] **Enum params** (NT `kNT_unitEnum`, with a pot detent on the ArPlus) so
      model selectors can be built.

## Editor

- [ ] Group selection into a new subgraph, and the reverse ("explode").
- [ ] Show values live on wires (scope/meter probes taken from the host render).
- [ ] Real-time host audio: stream from a long-running host process with
      parameters sent over stdin, instead of render-and-loop. The patch code
      stays the same; only the shell differs.
- [ ] Copy and paste between graphs, comments, and colour groups.

## Targets

- [ ] Daisy Seed / Patch / Patch SM (generic) shells.
- [ ] A VST3/CLAP or JUCE shell for DAW use.
- [ ] Re-target arplus-drums: once memory regions and enum params exist, the
      drum engine can be rebuilt as a graph of the existing voice nodes, and
      `fdc build --target arplus` can replace the hand-written engine
      dispatch.
