# gpl/: GPL-3.0 node library (opt-in)

Everything in this folder is licensed under **GPL-3.0-only** (see `LICENSE`).
This covers:

- the vendored sources (`third_party/`);
- the node wrappers around them (`nodes/`);
- the library graphs that use them (`graphs/lib/`).

The rest of FirmwareDesigner does not include or link any of it. The compiler,
editor and targets only read node descriptions, so the folder sits beside the
tool as a separate work.

**Using a node from here makes the firmware you build GPL-3.0.** If you
distribute that firmware (sell a module, share a plugin `.o`), you have to
offer its complete corresponding source under GPL-3.0. You also have to let
users install modified versions. Every build reports this: `fdc build` and the
editor's build log list the GPL nodes a patch uses.

Patches that use no node from here are not affected.

Planned contents: Felucca's GPL engines (https://github.com/hugelton/Felucca),
namely ANALOG, PHASE, VOICE, NOISE, LOFI, TRIO, WHEEL, DRUM and FX. Felucca's
MIT and Apache files live in the main tree instead (`third_party/felucca_mit/`).

Layout, mirroring the main tree:

| path | contents |
|---|---|
| `third_party/<name>/` | vendored GPL sources, each with an `ATTRIBUTION.md` |
| `nodes/**/*.h` | `@fd-node` wrappers (tagged `GPL-3.0-only` automatically) |
| `graphs/lib/**/*.fdg.json` | subgraph nodes built from them |
