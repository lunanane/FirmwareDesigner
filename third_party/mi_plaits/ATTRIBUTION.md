# Vendored code: Mutable Instruments Plaits (all 24 engines)

`plaits/` and `stmlib/` are adapted from Mutable Instruments' open-source
firmware, [pichenettes/eurorack](https://github.com/pichenettes/eurorack)
(commit `f4cfa7697095a28d292bff758beb51deb49b5a86`, Plaits 1.2) and its
`stmlib` submodule ([pichenettes/stmlib](https://github.com/pichenettes/stmlib),
commit `d18def816c51d1da0c108236928b2bbd25c17481`), cloned 2026-11-18.
Plaits and stmlib are MIT-licensed (`stmlib/LICENSE` has the notice):

```
Copyright 2012-2021 Emilie Gillet.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

Layout is the upstream layout: `plaits/dsp/**` (engines, `engine2/`, oscillators,
fm, fx, noise, physical_modelling, speech, chords, drums, downsampler),
`plaits/resources.{cc,h}` (all LUTs, wavetables and the three six-op patch
banks) and the parts of `stmlib/` they include (`dsp/`, `utils/`, `stmlib.h`).
It is a separate tree from `../mi_drums` (which stays untouched). Both keep
upstream's `#include "plaits/..."` / `"stmlib/..."` lines, so the copy is chosen
by include-path order: the Plaits nodes declare `"includeDirs":
["third_party/mi_plaits"]`, which fdc puts before `mi_drums` for graphs that use
them (`tools/fdc/vendor.mjs`). A patch that also uses a node needing a
*different* file of the same name (the drum `*_native` nodes, `filter.svf`,
`osc.phasor`, `osc.sine_shape`) is refused by the compiler with a message; nodes that only need
identical files (`stmlib/dsp/units.h`, `random.h`) mix fine.

## What was changed, and why

1. **Include paths: none.** The `#include` lines are upstream's (verified with
   `diff -r --strip-trailing-cr` against `refs/eurorack`: only items 2-4 and 6
   differ, plus the removed and added files below).
2. **`plaits/dsp/dsp.h`**: `kSampleRate`, `kCorrectedSampleRate` and `a0` are
   `extern float` instead of `static const float`, with an inline
   `SetSampleRate(sr)` (the same trick as `mi_drums`). At 48000 it restores the
   original constants exactly (`47872.34f`, `55 / 47872.34f`); at any other rate
   the I2S correction is dropped (corrected rate = rate). The definitions are in
   `plaits_fd/rate.cc` (new file, not upstream). Nodes call
   `plaits::SetSampleRate(ctx_.sampleRate)` from `onInit`.
3. **`plaits/dsp/fx/diffuser.h`**: the LFO frequency `0.3f / 48000.0f` is
   `0.3f / kSampleRate` (particle engine reverb-ish diffuser keeps 0.3 Hz).
4. **`plaits/dsp/fx/ensemble.h`** (string machine chorus): the two LFO phase
   increments (`67289`, `589980`, 0.75 Hz / 6.57 Hz at 48 kHz), the modulation
   depths and the 192-sample base delay are scaled by `kSampleRate / 48000`, so
   rate and delay time in milliseconds stay where Plaits tuned them. At 48000
   the factor is exactly 1.0f: bit-identical to upstream.
5. **Removed (not needed, they pull in hardware headers):** `plaits/dsp/voice.{h,cc}`
   (the voice is rebuilt by the `plaits.lpg` node), `plaits/user_data.h`, the
   Python generators (`*.py`).
6. **`plaits/dsp/speech/lpc_speech_synth_controller.cc`**: before choosing the
   frame table, a switch from a word (bank >= 0) to the formant models
   (bank == -1) while the word plays resets `playback_frame_` /
   `last_playback_frame_` to -1 when they point past `kLPCSpeechSynthNumPhonemes`.
   Upstream indexed the 15-entry `phonemes_` table with the word's frame
   number (up to 1023): an out-of-bounds read of up to ~14 kB past a const
   table. Behaviour in every other case is unchanged. Same file: the LPC chip
   clock `rate_ratio / 6.0f` (8 kHz at 48 kHz) is `rate_ratio / (kSampleRate /
   8000.0f)`, exactly 6.0f at 48000 (bit-identical) and 4.0f at 32000; with
   the hard-coded 6 the speech engine sounded a fifth low (x2/3 pitch and
   formants) at 32 kHz.
7. **Added:** `plaits_fd/rate.cc` (the definitions of the globals in 2).

`plaits/resources.cc` is verbatim. Per-engine linking relies on the nodes'
`sources` lists (only the `.cc` files an engine needs, see
`tools/bench_plaits/deps.mjs`) and on `-ffunction-sections -fdata-sections`
plus gc, which drops every LUT the engine does not reference.

The 48 kHz assumptions that were *not* changed are listed in
`docs/PLAITS_ENGINES.md`.
