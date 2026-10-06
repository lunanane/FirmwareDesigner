# Screen UI builder (experimental, design)

Goal: design a module's screen pages and menu flow visually, next to the
patch that makes the sound. The targets are grey-scale OLEDs, all 4-bit
(16 levels), so one `fd::Canvas` format covers them:

- **disting NT:** 256×64, drawn into `NT_screen`.
- **SSD1327:** 128×128, I2C at 0x3D. This is Adafruit's 1.5" STEMMA QT
  grey-scale OLED used in the Hyper_Rasp / AMYboard project, next to a
  STEMMA QT quad rotary encoder.
  - Lesson from `_HYPER_RASP/HARDWARE.md`: the panel does not reliably read
    back what was written. The target keeps its own framebuffer and sends
    only the changed bands, as Hyper_Rasp's `SSD1327Driver.dirty_bands`
    does.
- **Later:** 1-bit 128×64 SSD1306/SH1106 panels, which take the same canvas
  dithered or thresholded.

The four encoders of the quad encoder feed `ui.state` / `route` directly.

## Pieces

| node | role |
|---|---|
| `ui.state` | Page / menu state. An encoder (relative) or buttons (next/prev/set) drive an index with wrap or clamp. The output `index` is an int on the `ui` rate. |
| `ui.page` | A frame-like widget showing a live screen preview. Its `page` prop (or pin) says which state index shows it. Several pages can sit anywhere, usually next to the sound patch they control. |
| `ui.text`, `ui.value`, `ui.bar`, `ui.knob`, `ui.scope`, `ui.list`, `ui.icon` | Screen widgets, placed WYSIWYG inside a page preview. Their pins (value, label, selection) are wired to signals, params or receives. The first set comes from the drumMachine pages. |
| `route` | Demux: `in` goes to output *k* while `index == k`, and the other outputs hold. One encoder thus edits different things on different pages (the "super menu"). |
| `select` | Mux: output = input *k* for `index == k`. |
| `send` / `receive` | Public variables: named connections without a wire (see below). |

## Execution

Everything here runs on the `ui` rate, the same one the Lua grid nodes use
(see LUA_NODES.md). On the device that is the main loop or the NT's
`draw()`/`customUi()`; it is never the audio callback. Values cross from
audio to ui through latest-value registers. Encoder and button events arrive
as `ui`-rate triggers.

Page widgets compile to draw calls:

- disting NT: `NT_drawText`, `NT_drawShapeI/F` into `NT_screen`;
- OLED targets: a small `fd::Canvas` framebuffer API (text, line, rect,
  circle, 1/4-bit), flushed by the shell.

The editor preview runs **the same compiled drawing code** on the host. It
renders frames into a buffer that the page widget shows, exactly as audio
preview works. What the editor shows is what the module shows.

## Send / receive (public variables)

- `send <name>` takes a value. Each `receive <name>` outputs it.
- The compiler resolves them into ordinary edges during flattening, so they
  cost nothing at run time. Rates and types infer as usual.
- One send per name; any number of receives.
- **Scope:** names are patch-global. Inside a library subgraph they are local
  unless marked `public`, so two instances of a drum don't share `decay`.
- A public variable can optionally be exposed as a device parameter.
- **Editor:** a "Public variables" panel lists all sends. Drag one out to get
  a receive; they also appear in the node list and quick-add.
- **Creating:** click a pin, right-click empty canvas, and a context menu
  offers *Create public var (send)* or *Create receive*, depending on the
  pin's direction. The new node is wired to that pin.

## Steps

1. `send`/`receive` nodes, compile-time resolution, the right-click menu and
   the public-variables panel.
2. The `ui` rate in the compiler, with audio→ui value registers (shared with
   Lua).
3. `ui.state`, `route` and `select`.
4. `fd::Canvas` and the host frame renderer; `ui.page` previews in the editor.
5. The widget set: text, value, bar, knob, scope, list, icon.
6. NT shell: `draw()`/`customUi()` from the compiled pages, encoders and pots
   into `ui.state`.
7. A 128×64 1-bit OLED target shell.
