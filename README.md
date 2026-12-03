# FirmwareDesigner

Patch synth voices, drums and grid apps as node graphs, hear them on your
computer, and compile the same graph to firmware for Eurorack modules and DIY
boards.

![The editor with the audio_fm_kick example: the node graph, the palette on the left, and the preview with step pattern and sliders on the right](docs/img/editor.jpg)

**License: noncommercial.** [PolyForm Noncommercial 1.0.0](LICENSE): use, change
and share it for any noncommercial purpose. Commercial use needs a separate
licence. Third-party files keep their own terms, listed in [NOTICE](NOTICE).

## What it does

- **Small nodes, plain C++ out.** The compiler works out how often each node
  has to run (once, per block or per sample), merges the per-sample nodes into
  one loop and writes readable C++ with no dynamic graph behind it.
- **Open up the classics.** The Mutable Instruments Plaits kick, snare and
  hi-hat are rebuilt from circuit-level nodes (pulse, diode, filters,
  resonator) and tested **bit-identical** to the original code. Then you can
  rewire any stage: `audio_fm_kick` adds audio-rate FM to the 808 resonator,
  which the original cannot do.
- **Sound sources included:** all 24 Plaits engines, physical models (string,
  modal, membrane, sympathetic), the HXV synth voice, and sample players that
  stream from files.
- **Screens and grids:** design OLED pages next to the patch, and write
  monome-style grid apps in Lua. The MLR example is a live sample cutter.
- **No npm packages.** The editor is plain JavaScript served by a small Node
  script.

## Quick start

You need [Node.js](https://nodejs.org) 20 or newer and `g++` on your PATH.
Development happens on Windows; other systems are untested.

```sh
git clone https://github.com/lunanane/FirmwareDesigner.git
cd FirmwareDesigner
node tools/serve.mjs          # then open http://127.0.0.1:8320
```

Pick `examples/audio_fm_kick` from the menu at the top and press **Play**. With
*live* on, the sound follows the sliders.

From the command line:

```sh
node tools/fdc/cli.mjs nodes                                                     # list all nodes
node tools/fdc/cli.mjs compile graphs/examples/plaits_drums.fdg.json             # C++ only
node tools/fdc/cli.mjs build graphs/examples/plaits_drums.fdg.json --target host # desktop renderer
node tools/fdc/cli.mjs build graphs/examples/plaits_drums.fdg.json --target seed # Daisy Seed firmware
```

## Using the editor

- **Data flows from top to bottom.** Inputs are on top of a node, outputs below.
  Drag from pin to pin to connect.
- **Add a node** by double-clicking the empty canvas, or drag it from the
  palette.
- **Colours show the rate** the compiler chose: init (grey), control (blue),
  audio (orange), block (purple), ui (pink).
- **Look and listen inside:** Alt+click a wire for a scope; press L to listen at
  a node.
- **Subgraphs** have a small ⧉ mark. Double-click to open one.
  Ctrl+G groups the selection into a new one.
- **Code nodes:** *Codify* turns a selection into an editable C++ node,
  *Expand* turns it back into nodes.
- **Build and Flash** use the target chosen at the top right. The log shows the
  toolchain output and how the patch is bound to the hardware's controls.

## Targets

| target | hardware | what you need besides `g++` |
|---|---|---|
| `host` | your computer (preview, WAV rendering) | nothing |
| `distingnt` | Expert Sleepers disting NT plugin | `arm-none-eabi-g++`, [distingNT_API](https://github.com/expertsleepersltd/distingNT_API) |
| `seed` | Daisy Seed on your own carrier board | `arm-none-eabi-g++`, `make`, [libDaisy](https://github.com/electro-smith/libDaisy) |
| `patch_init` | Electrosmith Patch.Init() | as `seed` |
| `melon` | WGD Modular Melon (XIAO RP2350) | `arduino-cli` with the arduino-pico core |
| `amyboard` | AMYboard (ESP32-S3) | ESP-IDF 5.4.1 |
| `arplus` | ArPlus (Daisy Patch SM) | libDaisy and the `arplus-drums` hardware layer, not public yet |
| `hermod` | Squarp Hermod running the HermodX firmware | the HermodX source, not public yet |

Tell FirmwareDesigner where your SDKs are in a file called `fd.config.json` in
the repository root. The built-in defaults are the author's own paths, so you
need this for every target except `host`:

```json
{
  "ntApiDir": "C:/sdk/distingNT_API",
  "libDaisyDir": "C:/sdk/libDaisy"
}
```

**Flash** for the disting NT and the ArPlus uses helper scripts that are not public
yet. For the disting NT, build the `.o` file and copy it to the module's SD card.

For your own Daisy module, copy `boards/seed.board.json` and edit the pins; the
patch stays the same. To run a grid app in a firmware of your own, see
[examples/any_firmware](examples/any_firmware/README.md).
[docs/TARGETS.md](docs/TARGETS.md) has the details for each target.

> **Experimental.** The automated tests run on the desktop, and not every target
> has been tried on real hardware. Keep a copy of your module's original
> firmware, and start with the volume down.

## Examples

All in `graphs/examples/`:

| graph | what it shows |
|---|---|
| `plaits_drums` | kick, snare and hi-hat built from drum blocks |
| `audio_fm_kick` | the kick rewired with audio-rate FM |
| `plaits_*` | the Plaits engines, one graph each |
| `phys_ensemble` | physical models |
| `hxv_*` | basses, pads, leads and sequences with the HXV voice |
| `cv_playground`, `controls_demo` | CV inputs, knobs, buttons |
| `screen_demo` | OLED pages and encoders |
| `mlr` | a grid sample cutter in Lua; run `node tools/make_demo_samples.mjs` first |

## Tests

```sh
node test/compiler.mjs       # scheduling rules and error messages
node test/equivalence.mjs    # rebuilt Plaits drums against the originals, bit for bit
node test/graph_ops.mjs      # group, ungroup, codify, expand
node test/grid_apps.mjs      # MLR from key press to audio
```

Some other tests in `test/` compare against source trees outside this
repository: `plaits_engines` and `plaits_voice` need a checkout of
[pichenettes/eurorack](https://github.com/pichenettes/eurorack) (set
`PLAITS_REF`), and `hxv_sync` and `hermod_target` need the HermodX source.

## Repository layout

| path | contents |
|---|---|
| `editor/` | the web editor |
| `tools/fdc/` | the compiler, command line and target drivers |
| `nodes/` | the node library: C++ headers and expression packs |
| `graphs/lib/`, `graphs/examples/` | subgraph nodes and example patches |
| `scripts/` | Lua grid apps |
| `runtime/` | the small runtime the generated code uses |
| `targets/`, `boards/` | target shells and board pin files |
| `third_party/` | vendored DSP code and Lua, with attributions |
| `gpl/` | reserved for optional GPL-3.0 nodes; empty for now |

## Documentation

- [Architecture](docs/ARCHITECTURE.md): rates, fused loops, feedback, how the compiler works
- [Writing nodes](docs/NODE_AUTHORING.md): C++, expression and subgraph nodes
- [Targets](docs/TARGETS.md) and [screen UI](docs/SCREEN_UI.md)
- [Grid apps](docs/GRID_APPS.md) and [Lua nodes](docs/LUA_NODES.md)
- [Plaits engines](docs/PLAITS_ENGINES.md) and [HXV nodes](docs/HXV_NODES.md)
- [Roadmap](docs/ROADMAP.md)

## Credits

The Plaits, Elements, Peaks and Braids code is by Emilie Gillet (Mutable
Instruments). The physical models come from DaisySP (Electrosmith) through Leo
Kuroshita's [Felucca](https://github.com/hugelton/Felucca). Scripting uses
[Lua](https://www.lua.org). FirmwareDesigner is an independent project, not
affiliated with the makers of the hardware it supports.
