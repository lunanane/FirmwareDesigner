# Screen UI

Design a module's screen pages and menu flow visually, next to the patch
that makes the sound. The targets are grey-scale OLEDs, all 4-bit (16
levels), so one `fd::Canvas` covers them:

- **disting NT:** 256×64, drawn into `NT_screen`. Working in the shell; not
  yet tried on the module.
- **SSD1327:** 128×128, I2C at 0x3D. This is Adafruit's 1.5" STEMMA QT
  grey-scale OLED, used in the Hyper_Rasp / AMYboard project next to a
  STEMMA QT quad rotary encoder. Not wired up yet.
  - Lesson from `_HYPER_RASP/HARDWARE.md`: the panel does not reliably read
    back what was written. The shell will keep its own framebuffer and send
    only the changed bands, as Hyper_Rasp's `SSD1327Driver.dirty_bands`
    does.
- **Later:** 1-bit 128×64 SSD1306/SH1106 panels, which take the same canvas
  thresholded.

Try it: `graphs/examples/screen_demo.fdg.json`. A Plaits kick with a KICK
page (three knobs) and a SCOPE page:

- the left encoder flips pages;
- clicking the right encoder moves the focus;
- turning the right encoder edits the focused knob.

`node tools/screens.mjs <graph> --ui "0 turn 1 3"` renders the pages to PNG.

## Nodes

| node | role |
|---|---|
| `ui.encoder`, `ui.button` | Hardware inputs on the ui rate: `delta` (steps since the last frame), `click` / `press` (this frame) and `held`. The NT maps encoders to its left / right encoders and buttons to the front buttons, in node order. |
| `ui.state` | A page / menu index 0..count-1, driven by `delta` or `next` / `prev`, wrapping or clamped. |
| `ui.page` | One screen page. It shows while `index == show_on`; its `active` output gates edits. In the editor it is a live preview of the page. |
| `ui.adjust` | A value edited by encoder steps (`step`, min..max). It only edits while `enable` is true, so wire it to the page's `active`. |
| `ui.route` | Demux: `in` goes to `out<index>`. Mode `hold` keeps the others, mode `zero` zeroes them (for encoder steps). |
| `ui.text`, `ui.value`, `ui.bar`, `ui.knob`, `ui.list`, `ui.scope` | Widgets. Props `page`, `x`, `y`, `w`, `h` place them on a page; `focus` highlights them. The scope captures at audio rate and draws at ui rate. |
| `graph.send` / `graph.receive` | Public variables (below). |

## The ui rate

`ui` is a fourth rate next to init, control and audio. It is the screen
tick: the NT's `draw()` / `customUi()`, a main loop on other targets, never
the audio callback.

- **Inference:** an item fed only by ui values (and literals) runs on the
  ui rate. Mixed with DSP values it runs on the DSP side and reads the ui
  value like a control-rate value. A ui value multiplying an audio signal
  is therefore never sampled at frame rate.
- **Crossings:** values cross between `process()` and `ui()` through member
  registers. Each side reads a register once per call into a local
  snapshot. Triggers are latched by the writer and consumed by the reader.
- **Generated API:**
  - `ui(pages, allPages)` runs the logic, then draws each active page's
    frame and widgets, in node order, into `pages[k]`.
  - `uiTurn(k, steps)` and `uiPress(k, down)` feed the inputs.
  - `kPages[]` and `kUiInputs[]` describe the screens and controls.
- **Canvas:** `fd/canvas.h` stores one byte per grey pixel and provides
  lines, arcs, text and number formatting. It uses no printf or libm,
  because the NT loader resolves only a few C functions.
  - Text uses a 5×7 font generated from reviewable glyph art
    (`tools/gen_font.mjs`).
  - Shells pack the canvas for their panel (`fd::PackNibbles`).

## Editor

- **Live pages:** each Screen Page node shows its page 1:1, rendered by the
  same compiled code as the module (host build, `render ... frames.bin`).
  - While playing, it follows the playhead.
  - When stopped, it shows the state after the recorded inputs.
- **Widget layout:** drag a widget's box inside the page to move it, and
  drag its corner to resize. The boxes outline while the page or a widget
  on it is selected.
- **Inputs:** Encoder / Button nodes have on-node keys (◀ ● ▶). The preview
  replays every recorded turn and press from the start, one per screen
  frame, with consecutive turns merged. *Reset* in the inspector forgets
  them.
- **Rates:** ui-rate nodes and wires are pink.

## Send / receive (public variables)

- `send <name>` takes a value. Each `receive <name>` outputs it.
- The compiler resolves them in flattening: the Send becomes a
  pass-through, and Receive edges are re-pointed at it. They cost nothing at
  run time, and rates and types infer as usual. A Receive shows its Send's
  rate.
- Errors:
  - there may be only one Send per name;
  - a connected Receive without a Send is an error.
- **Scope:** names are global at the top level. Inside a subgraph they are
  local per instance unless `public`, so two instances of a drum don't share
  `decay`.
- **Editor:**
  - Click a pin to arm it, then right-click empty canvas. For an output,
    name a new Send; for an input, pick an existing variable.
  - Right-click with nothing armed to add a Receive or a new Send.
  - The palette's "Public variables" section lists the Sends; drag one out
    to get a Receive.
  - A Receive without a Send is flagged red.

## Steps

1. ~~`send`/`receive`, the right-click menu, the public-variables list.~~
2. ~~The `ui` rate, with registers between audio and ui.~~
3. ~~`ui.state`, `ui.route`, `ui.adjust`.~~ `select` (mux) is still to do.
4. ~~`fd::Canvas`, the host frame renderer, live `ui.page` previews.~~
5. ~~The widgets: text, value, bar, knob, list, scope.~~ Icons and meters
   are still to do.
6. ~~NT shell: `draw()` / `customUi()`.~~ Still to verify on the module,
   including the nibble order (`FD_NT_SCREEN_LOW_FIRST`).
7. An SSD1327 128×128 shell (AMYboard / Hyper_Rasp panel, dirty bands),
   then a 128×64 1-bit one.
8. Faster layout edits: widget geometry as run-time values, so dragging a
   box re-renders in ~40 ms instead of recompiling (~2.5 s).
9. A public variable as a device parameter.
