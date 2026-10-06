# Felucca physical models (MIT)

Source: https://github.com/hugelton/Felucca, commit b22a24b64b09ccd9d7e7ddd245858b5d4283365c, `firmware/src/`.

| file | licence | origin |
|---|---|---|
| `phys_dsp.c` | MIT (Copyright (c) 2020 Electrosmith, Corp, Emilie Gillet; fixed-point port 2026 Leo Kuroshita, Hügelton Instruments) | DaisySP physical modelling: modal resonator, string (extended Karplus-Strong), plus Felucca's membrane |
| `phys_symp.c` | MIT (Emilie Gillet; port Leo Kuroshita) | sympathetic strings after Mutable Instruments Rings |

Both files carry their full MIT licence text in their headers. They are
**unmodified**: FirmwareDesigner compiles them through `nodes/felucca/phys.h`,
which wraps them as block nodes.

Felucca as a whole is GPL-3.0-only. Only these two MIT files are vendored here;
no GPL code (`dsp.c`, `eng_*.c`, `drum_voice.c`, `fx.c`, `tools/`) is,
so FirmwareDesigner builds stay free of the GPL.

Number formats (from the files' own notes): signals Q20 (1.0 = 2^20),
frequencies in cycles per sample Q32, controls Q16 0..1. Processing runs in
blocks of at most 32 samples; there are no lookup tables, no floats and no libm
calls, and the models work at any sample rate.
