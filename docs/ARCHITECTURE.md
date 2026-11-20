# Architecture

FirmwareDesigner turns node graphs into firmware. A graph is never
interpreted on the device. It is compiled to plain C++ that looks as if it
had been written by hand, then built by the normal toolchain of each target.

```
 nodes/*.h  (C++ + @fd-node metadata) ─┐
 nodes/*.nodes.json  (pure expressions) ├─► library ─┐
 graphs/lib/**.fdg.json (subgraphs)    ─┘             │
                                                      ▼
 graph.fdg.json ──► fdc: flatten ► items ► schedule ► emit ──► <name>.h / <name>.cpp  (fdgen::<name>::Patch)
                                                                      │
                     targets/host/render_main.cpp      ──► render.exe  (preview, tests)
                     targets/distingnt/nt_plugin.cpp   ──► <name>.o    (disting NT plugin)
                     targets/arplus/arplus_main.cpp    ──► <name>.bin  (ArPlus / Daisy Patch SM)
```

Desktop preview is one more backend: the editor recompiles the host target
when the graph's structure changes, and only re-renders when a knob moves.
There is no second, interpreted implementation that could drift from what
runs on the hardware.

## The paradigm in five rules

1. **A node is a small C++ struct with methods.** Its state lives in the
   struct. Its metadata (ports, methods, rates, props) sits next to the code
   in an `@fd-node` block. There are no virtual functions and no base class.
   The compiler calls the methods by name, so the C++ compiler inlines
   everything.

2. **Each method runs at the rate its inputs allow.** There are three rates:
   `init` (once, at start-up or when the sample rate changes), `control`
   (once per block) and `audio` (every sample). A method marked `auto` takes
   the fastest rate among its inputs. Stateful per-sample methods are fixed to
   `audio`.

   So `filter.svf` has `coeffs(f, q)` [auto] and `tick(in)` [audio]:
   - When `f` comes from a knob, the tan() approximation runs once per block.
   - When `f` is modulated by an envelope, it runs every sample.
   - The code generator decides this. The node author does not have to.

   This mirrors how Mutable Instruments' code is written by hand: coefficients
   before the loop, state updates inside it.

3. **Audio-rate work is fused into one per-sample loop.** All audio items
   go into a single `for (i…)` body in dependency order. A granular graph of
   60 tiny nodes therefore compiles to the same loop as one monolithic class.
   This is why the granular Plaits drums are bit-identical to the originals,
   not merely close.

4. **Feedback goes through an explicit one-sample delay (`core.delay1`).**
   Dependencies are tracked per *method*, not per node. `delay1.read()`
   does not depend on `delay1.write()`, so a loop through a z^-1 is a legal
   graph, and a loop without one is a compile error that names the nodes
   involved. The Plaits kick's `lp_out_` (the resonator's lowpass output
   feeding back into "punch" one sample later) is exactly such a node.

5. **Coarse and granular nodes mix freely.** An existing DSP class
   (ChowKick, Elements' resonator, a whole Plaits engine) can be wrapped as
   one *block* node (`render(..., float* out, int n)`). Block nodes take
   control-rate inputs and produce buffers. The compiler splits the fused
   loop where it needs to and keeps buffers only for the values that cross a
   block-node boundary. Start coarse, then decompose a node once you want to
   rewire its insides.

## Signals and types

| type    | C++     | meaning |
|---------|---------|---------|
| `float` | `float` | audio, CV or any number. Audio level is in volts (the disting NT convention). The ArPlus shell maps 5 V to codec full scale. |
| `trig`  | `bool`  | an event. A control-rate trigger read by an audio-rate input is true on sample 0 of the block only (`trig && i == 0`), which is how Plaits handles triggers. |
| `bool`  | `bool`  | a level (gate, comparison) |
| `int`   | `int`   | counts, modes |
| `keys`, `leds`, `play` | `const fd::GridKeys*`, `const fd::GridLeds*`, `fd::PlayCmd` | grid key events, an LED frame, sample-player commands: ui rate only, connect to their own type only ([GRID_APPS.md](GRID_APPS.md)) |

Conversions are implicit: bool → float gives 0/1, float → bool is `>= 0.5`.
An audio-rate signal into a *block* node's input is sampled once per block:
a trigger counts if it fired anywhere in the block, and a value is the
block's last sample. This lets CV gates and V/oct drive whole-model nodes.

Frequencies inside the DSP are *normalised* (`f0 = Hz / sample rate`), as in
Mutable Instruments' code. Use `math.hz_to_f0` / `math.note_to_f0` at the edge.

## Patch IO (what a target maps to hardware)

| node            | rate    | target mapping |
|-----------------|---------|----------------|
| `io.param`      | control | NT: a parameter (int16 with scaling). ArPlus: a pot or CV, from `targets.arplus.bind`. Preview: a slider. |
| `io.trigger`    | control | NT: CV bus edge (sample-accurate) and MIDI note C1+. ArPlus: a gate or CV input. Preview: a step-sequencer row. |
| `io.cv_in`      | control | A CV jack, in volts (`Patch::setCv`). NT: a CV input bus. Daisy, ArPlus and AMYboard: a CV jack (`cv:N`). Preview: a test signal (gates, clock, V/oct note lines, random, envelope, LFO, constant). The node draws it instantly from a JS twin of `sim.stimulus` that matches the C++ bit for bit (`test/stimulus.mjs`). On the node: click a chip to pick a signal, click the rate to step through tempo divisions, drag on the signal for level / transpose (vertical) and shape (horizontal), click the jack to unplug. |
| `io.note`       | control | A monophonic note input: `pitch` (MIDI semitones), `gate`, `velocity`, `trig`; `Patch::noteOn / noteOff / setPitch`. Hermod: the voice's notes. Preview: a default arpeggio. Other targets reject it. |
| `io.audio_in`   | audio   | NT: an input bus. ArPlus: audio in. Preview: a 110 Hz sine. |
| `io.audio_out`  | audio   | NT: an output bus with add/replace mode. ArPlus: L/R out. |

The generated interface is the same for every target:

```cpp
namespace fdgen { namespace <name> {
struct Patch {
  static const int kNumParams, kNumTriggers, kNumAudioIn, kNumAudioOut;
  static const fd::ParamInfo kParams[];      // name, min, max, default, unit
  static const fd::TriggerInfo kTriggers[];
  void init(float sampleRate, uint32_t seed = 0);  // seed: per-instance (fd::Context::seed), default 0
  void setParam(int i, float value);         // real units
  void trigger(int i, float velocity);       // fires at the next process()
  void process(const float* const* in, float* const* out, int n);   // n <= FD_MAX_BLOCK
};
}}
```

A target shell is plain hand-written C++ around that interface. Adding a
target (Daisy Seed, Daisy Patch, a Raspberry Pi, a VST) means writing one
shell file and one small JS driver. The compiler does not change.

## Compiler (tools/fdc/compiler.mjs)

1. **flatten**: subgraph nodes are inlined, with ids prefixed (`kick__resonator`).
   Inlets and outlets become pass-through expressions, so parent literals and
   connections reach the inner nodes.
2. **items**: one schedulable item per C++ method, per pure-expression node
   or per IO node.
3. **deps**: data edges, plus "methods of one node run in declaration order".
4. **liveness**: only what reaches an `io.audio_out` survives. If any method
   of a node is live, the whole node is kept.
5. **order**: a stable topological sort. A cycle is reported as a missing delay.
6. **rates**: inferred in topological order. Feeding an audio-rate signal
   into a control-only input is an error that names both ends.
7. **segments**: audio items get a loop index, and block items run between
   loops. Values that cross loops become stack buffers, all others stay
   loop-local scalars.
8. **emit**: node structs become members, init-rate values become members,
   control values become locals before the loops, and audio values become
   locals inside them.

Read a generated file to see the result (`build/**/<name>.cpp`, or the
"Generated C++" tab in the editor). It is meant to be reviewed like
hand-written code.

## Exactness

The granular rebuilds are checked against the original classes in
`test/equivalence.mjs`:

- 40 randomised scores per drum;
- parameter moves while a hit is still ringing;
- block sizes 1, 7, 16, 32 and 48.

Every sample is compared bit for bit (host build, `-ffp-contract=off`). A
0.2 % change to one constant fails at the first hit, so the test is
sensitive. Three choices make it possible:

- pure nodes emit their expression in exactly the source's operand order;
- literals are printed as the same decimal the original source used;
- the compiler never reassociates.

On ARM, GCC may contract `a * b + c` into an FMA in both versions alike, so
the results can differ in the last bit between host and device, as they
already do for the hand-written code.

## What is deliberately not here (yet)

- **A run-time interpreter.** See the reasoning above. The edit → hear
  latency comes from compiling a small file (about 3 s the first time, then
  about 40 ms re-renders while only values change).
- **UI-rate / draw nodes.** These are planned as a fourth rate, `ui`, mapped
  to the NT's `draw()`/`customUi()` and to the ArPlus main loop. They use
  the same item and method model, scheduled in another callback. See ROADMAP.
- **Polyphony and arrays of nodes.** Planned as graph-level "voice" containers
  that the compiler instantiates N times.
