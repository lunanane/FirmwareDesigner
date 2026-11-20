# FirmwareDesigner

A node-based firmware designer for Eurorack DSP. You patch graphs of small,
reusable DSP nodes in a visual editor, hear them on the desktop, and compile
the same graph to a **disting NT plugin** or to flashable **ArPlus (Daisy
Patch SM)** firmware.

The first case study is Mutable Instruments Plaits. The analog kick and
snare are rebuilt from circuit-level nodes:

- a trigger pulse, a diode, one-pole filters, the SVF resonator, noise;
- a feedback z^-1;
- maths nodes.

Both are **bit-identical** to the original classes (`test/equivalence.mjs`).
After that, every stage can be rewired. `graphs/examples/audio_fm_kick` adds
audio-rate FM from the module's input to the 808 resonator, which the
original class cannot do.

## Quick start

```sh
node tools/serve.mjs                 # editor at http://127.0.0.1:8320
node test/equivalence.mjs            # granular vs. original Plaits drums, bit for bit
node test/compiler.mjs               # scheduling rules and error messages

node tools/fdc/cli.mjs nodes                                                   # list node types
node tools/fdc/cli.mjs build graphs/examples/plaits_drums.fdg.json --target host
node tools/fdc/cli.mjs build graphs/examples/plaits_drums.fdg.json --target distingnt
node tools/fdc/cli.mjs build graphs/examples/plaits_drums.fdg.json --target arplus
node tools/fdc/cli.mjs build graphs/examples/hermod_simple_voice.fdg.json --target hermod   # build/hermod/.../SIMPLEV.HXP
node tools/fdc/cli.mjs flash graphs/examples/plaits_drums.fdg.json --target distingnt   # nt_push.py
node tools/fdc/cli.mjs flash graphs/examples/plaits_drums.fdg.json --target arplus      # flash.py logic
```

It needs Node 20, host `g++`, and `arm-none-eabi-g++` with `make`. These are
the tools already set up for DistingNT-CustomAlgos and arplus-drums. The SDKs
are used in place from those repos (see `docs/TARGETS.md`). There are no npm
dependencies.

## In the editor

- **Data flows top-down.** Inputs are on top of a node, outputs below.
  Drag from an output pin to an input pin to connect them.
- **Adding nodes:** double-click empty canvas to search, or drag from the
  palette.
- **Editing:** the inspector edits props and the values of unconnected
  inputs.
- **Subgraphs:** double-click a subgraph node (dashed border) to open it.
  While it is open, the preview wraps it so you can hear it.
- **Rate colours:** node and wire colours show the rate the compiler chose:
  init (grey), control (blue), audio (orange), block (purple).
- **Preview:** Play renders 2 bars of the step pattern through the host
  build and loops them. With *live* on, moving a slider re-renders in about
  40 ms.
- **Targets:** *Build NT* / *Build ArPlus* show the toolchain log, the symbol
  audit, the memory use and the pin bindings. *Push* / *Flash* send the
  result to the hardware (after a confirmation).

## Layout

| path | what |
|------|------|
| `runtime/include/fd/fd.h` | the only runtime: `Context`, `ParamInfo`, `Arena` |
| `nodes/` | node library: C++ headers with `@fd-node` metadata, `*.nodes.json` expression packs |
| `graphs/lib/` | subgraph nodes (`plaits/analog_bass_drum`, `analog_snare_drum`, `mode_resonator`) |
| `graphs/examples/` | top-level patches |
| `tools/fdc/` | compiler (`compiler.mjs`), library loader, CLI, target drivers |
| `targets/` | hand-written target shells (host renderer, disting NT plugin, ArPlus firmware) |
| `editor/` | the web editor (vanilla JS, SVG) |
| `third_party/` | vendored Mutable Instruments DSP (MIT, see each `ATTRIBUTION.md`) |
| `test/` | equivalence test |

## Docs

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the paradigm (rates,
  methods, fused loops, feedback, IO) and how the compiler works.
- [docs/NODE_AUTHORING.md](docs/NODE_AUTHORING.md): writing C++,
  expression and subgraph nodes; the porting checklist.
- [docs/TARGETS.md](docs/TARGETS.md): the host, disting NT and ArPlus
  details.
- [docs/ROADMAP.md](docs/ROADMAP.md): next steps (more Plaits engines,
  memory regions, a UI rate, voices).
