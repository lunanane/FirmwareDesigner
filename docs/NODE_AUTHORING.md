# Writing nodes

There are four kinds of node definition (the fourth, Lua script nodes, is
described in [GRID_APPS.md](GRID_APPS.md#2-a-script-file-is-a-node-type)). All of them appear in the editor
palette as soon as the file exists; reload the page (or `node tools/fdc/cli.mjs nodes`).

## 1. C++ node (`nodes/**/*.h`)

A struct with `init(const fd::Context&)` plus one or more methods. The
metadata block (`/*@fd-node {JSON} @*/`) sits in the same header:

```cpp
/*@fd-node
{
  "type": "filter.one_pole",            // unique, "category.name"
  "label": "One Pole LP",
  "category": "Filter",
  "doc": "y += coef * (in - y).",
  "cpp": "fd::nodes::OnePole",          // may use {prop} placeholders: "fd::nodes::Svf<stmlib::FREQUENCY_{approx}>"
  "props": {},                          // compile-time choices (enum / int / float / string)
  "inputs":  [{"name": "in", "type": "float", "default": 0},
              {"name": "coef", "type": "float", "default": 0.1, "min": 0, "max": 1}],
  "outputs": [{"name": "out", "type": "float"}],
  "methods": [{"name": "tick", "rate": "audio", "in": ["in", "coef"], "out": ["out"]}]
}
@*/
struct OnePole {
  float y;
  void init(const fd::Context&) { y = 0.0f; }
  FD_INLINE void tick(float in, float coef, float& out) { y += coef * (in - y); out = y; }
};
```

Method rules:

- **Call signature:** inputs first, in the order listed in `in`, then outputs
  as references, in the order listed in `out`.
- **`rate`:**
  - `audio`: called every sample.
  - `control`: called once per block.
  - `init`: called once.
  - `auto`: takes the fastest rate among its inputs. Use it for coefficient
    setters and for stateless maths that happens to live in a struct.
  - `block`: called once per block as `method(inputs..., float* out..., int n)`.
    Use this to wrap existing buffer-based DSP whole.
- **Execution order:** the methods of one node run in the order they are
  listed. Put setters before `tick`.
- **Feedback:** split the read side and the write side into separate methods
  (see `core/delay1.h`).
- **Custom calls:** `"call": "{self}.render<{fm_mode}>({args})"` overrides how
  the call is emitted (used for template parameters).

Other optional fields:

| field | purpose |
|-------|---------|
| `include` | header to include (default: this file, relative to `nodes/`) |
| `sources` | `.cc` files to compile once into the unity build (repo-relative) |
| `includeDirs` | repo-relative directories that go on the include path BEFORE the default ones (`third_party/mi_drums` ...) for every graph that uses this node, e.g. `["third_party/mi_plaits"]`, so a vendored tree keeps upstream's own `#include "plaits/..."` lines. If another live node uses a header of the same name that is a different file in the default tree, compiling fails with a clear message (the two copies share include guards and symbols). Identical files and their `sources` are shared. See `tools/fdc/vendor.mjs`; every target passes `result.info.includeDirs` to `includeFlags()` |
| `globals` | definitions emitted once, e.g. `"float plaits::kSampleRate = 48000.0f;"` |
| `onInit`  | statements run in `Patch::init()` before nodes init, e.g. `"plaits::kSampleRate = ctx_.sampleRate;"` |

Keep `init()` allocation-free. The targets have no heap.

## 2. Pure expression node (`nodes/**/*.nodes.json`)

For stateless maths. Each output is an expression template, inlined at
whatever rate its inputs have:

```json
{"type": "math.madd", "label": "a*b+c", "category": "Math",
 "inputs": [{"name": "a", "type": "float", "default": 1}, ...],
 "outputs": [{"name": "out", "type": "float", "expr": "({a} * {b} + {c})"}]}
```

`{name}` is replaced by an input's value or a prop. `ctx_.sampleRate` is
available. Write the expression in exactly the operand order of the code you
are porting if you need bit-exact results. `x * 0.5f` and `0.5f * x` are
equal, but `a + b + c` and `a + (b + c)` are not.

## 3. Subgraph node (`graphs/lib/**/*.fdg.json`)

Any graph with an `export` block becomes a node. Its `graph.inlet` and
`graph.outlet` nodes become the ports, ordered by their `order` prop:

```json
"export": {"type": "plaits.analog_bass_drum", "label": "Analog BD", "category": "Plaits"}
```

Double-click a subgraph node in the editor to open it. While it is open, the
preview wraps it automatically (trig inlets become triggers, other inlets
become sliders), so you can hear it as you edit. Saving changes every graph
that uses it.

## Porting checklist (from the disting NT work)

- Vendor only the files you need into `third_party/<name>/`. Keep the original
  include paths (do not rewrite `#include` lines: select the tree with `includeDirs`) and record your changes in `ATTRIBUTION.md`.
- Hard-coded sample rates become runtime globals set from `onInit`.
- Prefer the source's own fast approximations. For the disting NT, avoid libm
  calls that its loader does not resolve. `fdc build --target distingnt`
  audits the undefined symbols and fails on known-bad ones (`log2f`).
- To decompose a model:
  1. Wrap it whole as a `block` node first.
  2. Rebuild it from small nodes as a subgraph.
  3. Add both to `test/equivalence.mjs` and keep going until it is
     bit-identical.
  4. Rewire it freely after that.

## Nodes that need the host: grid, transport, per-target sources

- `"grid": true` gives the Patch a `fd::GridDevice grid_` (call templates may pass `grid_`); see GRID_APPS.md.
- `"transport": true` gives the Patch a `fd::Transport transport_` (the host's absolute 24 PPQN tick count and run flag,
  `fd/transport.h`) fed by `Patch::transport(tick, running)` at the start of every block. A call template passes it
  with `{self}.tick(transport_, {args})`; `nodes/seq/transport.h` is the example. A patch without such a node gets a
  no-op `transport()`.
- `"targetSources": {"host": [...], "hermod": [...]}` lists the files a target compiles for the node (a runtime
  backend). A target with no entry refuses the node at compile time. On the Hermod each file is its own object with its
  own symbol audit (docs/TARGETS.md): keep audio-path code double-free.
