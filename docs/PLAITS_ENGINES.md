# Plaits engines

All 24 engines of Mutable Instruments Plaits 1.2 as whole-engine block nodes
(category "Plaits Engines"), plus `plaits.lpg` (the voice's low-pass gate,
limiter and decay envelope). The code is vendored in `third_party/mi_plaits`
(MIT, see its `ATTRIBUTION.md`); each node calls the original
`plaits::<Engine>` class.

## Nodes

`plaits.<id>` where id is `va_vcf phase_distortion six_op_a six_op_b six_op_c
wave_terrain string_machine chiptune va waveshaping fm grain additive
wavetable chord speech swarm noise particle string modal` and, because the
drum subgraphs already own those names, `bass_drum_engine snare_drum_engine
hi_hat_engine`. The numbers follow Plaits' engine order (table below).

Inputs (all engines): `trig` (note-on edge), `gate` (level, >= 0.5), `note`
(MIDI semitones, 60 = C4: wire `io.note.pitch`), `harmonics`, `timbre`, `morph`
(0..1), `accent` (velocity, 0..1, default 0.8). Extras: speech has `prosody`
and `speed`; chiptune has `envelope_shape` (0..1 = built-in envelope, 2 = none).
Outputs: `out`, `aux` (raw engine floats, about +-1; speech and chiptune also
`enveloped`, 1 while the engine says it carries its own envelope). Prop
`free_run` = 1 is Plaits' "trigger not patched" mode.

How the node drives the engine: `EngineParameters` are built exactly like
`plaits::Voice` does (rising edge + high bit, `TRIGGER_UNPATCHED` for
`free_run`), inputs are clamped to the Voice's ranges, and the engine renders
in chunks of `kBlockSize` = 12 samples whatever the FD block size is (a small
FIFO; a trigger or parameter change waits for the next chunk, at most 11
samples). The engine's scratch RAM (what Plaits hands out through a
`BufferAllocator`) lives in the node, sized per engine (column "scratch").

`plaits.lpg` reproduces `plaits::Voice`'s post-processing: soft limiter
(negative gain), vactrol low-pass gate (ping from `trig`, or follow `level`
with prop `level_mode` 1), `decay` and `colour` knobs, `bypass` for engines that
are already enveloped. `out` is in volts (+-1 = 5 V). Its `env` output is the
voice's decay envelope that Plaits adds to note (x48 env^2), timbre and morph
when a trigger is patched (not wired in the examples). Per-engine voice gains
and the bypass rule are in each node's doc and in
`tools/bench_plaits/engines.json`.

Examples: `graphs/examples/plaits_<id>.fdg.json` (Note In -> engine -> LPG ->
out 1 / aux -> out 2, four knobs, Hermod file `PL_*.HXP`). The Hermod shell
plays channel 0 only, so `fdc build --target hermod` drops every io.audio_out of
channel >= 1 before compiling (`dropExtraOutputs` in `tools/fdc/targets/hermod.mjs`)
and the aux path and its second LPG cost nothing there. Regenerate with
`node tools/bench_plaits/gen_nodes.mjs` / `gen_examples.mjs` (the node headers
`nodes/plaits/engines/*.h` are generated from `engines.json`).

## Tests

- `node test/plaits_engines.mjs [engine ...] [--quick]`: for each engine, the node
  (fdc host build) and the **pristine upstream class**
  (`tools/bench_plaits/ref_engine.cpp`, `kSampleRate` = 48000 const, upstream
  checkout at `PLAITS_REF`, default `E:/claude/_hermod_firmware/refs/eurorack`)
  render the same random score (parameter moves, retriggers, pitch moves,
  blocks of 12, 24, 48); every sample of out and aux must be bit-identical, in
  triggered and `free_run` modes: 24 engines x 6 cases x 2 modes. Then a 32 kHz
  / 32-sample-block render checks for NaN, silence and runaway level. About 10
  minutes.
- `node test/plaits_voice.mjs`: `engine -> plaits.lpg` against the real
  `plaits::Voice` (pristine, `ref_voice.cpp`) for va, waveshaping, noise, swarm,
  string, bass drum, chiptune and six-op: within 2 LSB of its 16-bit output (the
  Voice truncates, adds 1 LSB, inverts and clips; it delays the trigger by 4
  blocks, which the test compensates).
- `node tools/bench_plaits/probe_overrun.mjs`: canary check that no engine
  writes past the allocator's bytes (found the wavetable over-run below).
- `node tools/bench_plaits/hermod_all.mjs [engine ...]`: builds every example
  for the Hermod and measures it under Unicorn (writes `hermod.json`).

## Cost on the Hermod (32 kHz, Cortex-M7, Unicorn)

Whole example voice: engine + one `plaits.lpg` (out; the aux LPG is pruned on
the Hermod) + glue, blocks of
32, note held, first 128 blocks (4096 samples, the trigger block included).
`avg` / `worst` are instructions per sample (budget 6750 cycles per sample at
216 MHz, about 1.2 cycles per instruction, so even the worst case, additive at
about 950, is under 20 %). One LPG costs about 69 instructions per sample (55 for the per-sample limiter /
gain ramp / state-variable filter / clip, 14 for the once-per-chunk envelope
update; it was 2 x 75 before the update was moved out of line). Engine
wrapper overhead (chunk FIFO, parameter clamps, copy to the block) is 14
instructions per sample (22 before whole chunks were rendered straight into the
block buffer); the Hermod shell adds 6. Per-function profile of a built plugin:
`py -3 -I tools/bench_plaits/profile_fn.py <file.HXP>`. Raw engine vs node, `va`
294 vs 314 (node without LPG) vs 383 (with LPG), `fm` 357 / 377 / 446, `chord`
404 / 424 / 493, `additive` 761 / 781 / 850. Flash = text + rodata of
the partially linked plugin (LUTs the engine does not reference are dropped by
`--gc-sections`); "state" = `sizeof(Patch)` per voice (engine object + scratch
+ LPGs); the shared RAM of every plugin is 12-16 bytes. Every engine links with
only `memset` / `memmove` / `memcpy` (no libm at all, no double precision, no
static constructors).

| # | node | engine | avg | worst | flash B | state B | scratch B | libc imports |
|--:|------|--------|----:|------:|--------:|--------:|----------:|------|
| 0 | `plaits.va_vcf` | VA-VCF | 346 | 386 | 7161 | 424 | 0 | memset |
| 1 | `plaits.phase_distortion` | Phase Distortion | 436 | 495 | 10545 | 736 | 384 | memset |
| 2 | `plaits.six_op_a` | Six-Op FM A | 336 | 462 | 22961 | 10104 | 5568 | memmove memset |
| 3 | `plaits.six_op_b` | Six-Op FM B | 329 | 452 | 22961 | 10104 | 5568 | memmove memset |
| 4 | `plaits.six_op_c` | Six-Op FM C | 324 | 445 | 22961 | 10104 | 5568 | memmove memset |
| 5 | `plaits.wave_terrain` | Wave Terrain | 364 | 409 | 60293 | 680 | 384 | memset |
| 6 | `plaits.string_machine` | String Machine | 530 | 588 | 11909 | 4856 | 4332 | memcpy memmove memset |
| 7 | `plaits.chiptune` | Chiptune | 160 | 177 | 9581 | 728 | 236 | memmove memset |
| 8 | `plaits.va` | Virtual Analog | 384 | 427 | 8201 | 520 | 96 | memset |
| 9 | `plaits.waveshaping` | Waveshaping | 297 | 329 | 15899 | 352 | 0 | memset |
| 10 | `plaits.fm` | 2-Op FM | 446 | 494 | 9173 | 320 | 0 | memset |
| 11 | `plaits.grain` | Grain / Formant | 444 | 502 | 10917 | 400 | 0 | memset |
| 12 | `plaits.additive` | Harmonic (Additive) | 851 | 948 | 9121 | 584 | 144 | memset |
| 13 | `plaits.wavetable` | Wavetable | 419 | 463 | 57805 | 1344 | 1024 (*) | memset |
| 14 | `plaits.chord` | Chords | 493 | 554 | 59781 | 848 | 236 | memcpy memmove memset |
| 15 | `plaits.speech` | Speech | 303 | 333 | 27524 | 15328 | 14656 | memcpy memset |
| 16 | `plaits.swarm` | Swarm | 447 | 496 | 9217 | 784 | 512 | memset |
| 17 | `plaits.noise` | Filtered Noise | 318 | 349 | 6953 | 472 | 96 | memset |
| 18 | `plaits.particle` | Particle | 521 | 584 | 7253 | 16856 | 16384 | memset |
| 19 | `plaits.string` | Inharmonic String | 458 | 520 | 10145 | 16104 | 15520 | memset |
| 20 | `plaits.modal` | Modal | 812 | 905 | 7293 | 672 | 96 | memset |
| 21 | `plaits.bass_drum_engine` | Bass Drum | 393 | 439 | 11269 | 448 | 0 | memset |
| 22 | `plaits.snare_drum_engine` | Snare Drum | 488 | 545 | 11125 | 560 | 0 | memset |
| 23 | `plaits.hi_hat_engine` | Hi-Hat | 447 | 497 | 8921 | 768 | 192 | memset |

(*) wavetable's allocation is 64 pointers, but `LoadUserData` writes 256
(upstream over-run, harmless in the module's large shared RAM): the node
reserves `256 * sizeof(void*)`.

Big flash entries are LUTs: wave terrain, wavetable and chord pull the
`wav_integrated_waves` table (50 kB); the pointer tables in `resources.cc` keep
every small float LUT alive for the engines that index them.

## 48 kHz assumptions at 32 kHz

Fixed (a constant derived from `kSampleRate`, bit-identical at 48 kHz):

| where | what | fix |
|-------|------|-----|
| `dsp.h` `kSampleRate`, `kCorrectedSampleRate`, `a0` | everything that converts Hz to cycles per sample (`NoteToFrequency`, the 2-op FM and wavetable start frequency, six-op DX voices, LPC speech pitch) | `extern float`, `plaits::SetSampleRate` from `onInit`; the 47872.34 I2S correction only applies at exactly 48000 |
| `fx/diffuser.h` (particle engine) | LFO 0.3 Hz written as `0.3f / 48000.0f` | `0.3f / kSampleRate` |
| `fx/ensemble.h` (string machine chorus) | LFO phase increments (0.75 / 6.57 Hz), modulation depth and the 192-sample base delay were in samples at 48 kHz | scaled by `kSampleRate / 48000` |
| `plaits.lpg` (new code) | vactrol cutoff `0.003 + 0.3 g^4 + 0.04 hf` is cycles per sample | scaled by `48000 / kSampleRate` |

Already derived from `kSampleRate` upstream (no change needed): the drum
engines (pulse lengths, filter and decay times), string DC blocker and
stretch, speech frame length and click length, chiptune envelope decay, the
voice's LPG / decay times (`kBlockSize / kSampleRate`).

Not changed, so the character differs slightly at 32 kHz:

- Things smoothed once per 12-sample chunk (`ONE_POLE` / `ParameterInterpolator`
  on harmonics, timbre, morph in additive, chord, fm, modal, waveshaping,
  wavetable, string machine; the vactrol attack coefficient 0.6 per chunk) take
  1.5x longer in milliseconds, because a chunk is 0.375 ms instead of 0.25 ms
  (parameter update rate 2.7 kHz instead of 4 kHz).
- Per-sample smoothing constants: chiptune's aux envelope amount (0.01 per
  sample) and the limiter (`SLOPE` 0.05 attack / 0.00002 release) are 1.5x
  slower in time.
- Reverb-like tunings that are lengths in samples: the particle diffuser's
  allpass delays are 1.5x longer in time at 32 kHz. The string engine's delay
  line holds 1.5x more time, so its lowest note is lower (harmless).
- The LPC speech chip is 8 kHz native and resampled by `rate` (the clock
  divider `6.0f` of the controller is `kSampleRate / 8000`, a vendored change,
  `ATTRIBUTION.md` item 6), so word timing, pitch and formants are right at any
  rate.
- Audio bandwidth: oscillators band-limit by normalised frequency, so high
  notes alias a little earlier in Hz (Nyquist 16 kHz). The oversampled engines
  (2-op FM 4x, phase distortion and wave terrain 2x) keep their fixed FIRs.
- `kMaxBlockSize` 24 / `kBlockSize` 12 are kept.

## Hermod level trim and DC block

`plaits.lpg` has an optional prop `dcBlock` (default 0, bit-exact with `plaits::Voice`): 1 puts a 10 Hz one-pole
high-pass (`y = x - x1 + R y1`, 3 flops) on the node's input, before the limiter and the gate. Some engines
(phase_distortion, va, chiptune, wave_terrain, six_op_c, va_vcf) have a DC offset; behind a gate the envelope turns
it into a thump at note on / off, so it has to go before the gate. All `plaits_<id>` examples set `dcBlock: 1`.

The examples also set `targets.hermod.outScale` per engine (table `TRIM_DB` in `tools/bench_plaits/gen_examples.mjs`,
so regeneration keeps it). Measured on the built plugin with `tools/hermod_plugtest.py` (32 kHz, note held 1.5 s,
notes A2 and A4, loudest 250 ms RMS, default patch plus three Harmonics/Timbre/Morph sets). Target: -20 dBFS RMS on
the synth bus (5 V = 1.0), trim rounded to 0.5 dB and capped so the largest peak over all runs stays <= 2.5 (the
firmware soft-clips the bus). Level depends on pitch for some engines (additive, string_machine, snare: up to 13 dB
between A2 and A4), so "default level" is the mean of A2 and A4. particle is peak-limited (sparse crackle, already at
the +-5 V clip): it stays about 10 dB under the target.

| engine | trim dB | outScale | default level before / after (dBFS RMS) | max DC before / after (V/5) | max peak after |
|---|---|---|---|---|---|
| additive | +10.5 | 0.6699 | -31.1 / -20.6 | 0.000 / 0.000 | 2.36 |
| bass_drum | +5.5 | 0.3767 | -23.4 / -17.9 | 0.000 / 0.000 | 1.22 |
| chiptune | -13.5 | 0.0423 | -6.1 / -19.6 | 0.209 / 0.000 | 0.16 |
| chord | +3.0 | 0.2825 | -20.4 / -17.4 | 0.000 / 0.000 | 1.41 |
| fm | -1.5 | 0.1683 | -17.3 / -19.6 | 0.010 / 0.001 | 0.55 |
| grain | +5.5 | 0.3767 | -23.4 / -17.9 | 0.000 / 0.000 | 1.18 |
| hi_hat | +8.5 | 0.5321 | -26.3 / -17.8 | 0.000 / 0.000 | 2.49 |
| modal | -0.5 | 0.1888 | -18.5 / -19.0 | 0.000 / 0.000 | 0.94 |
| noise | +4.0 | 0.317 | -23.4 / -19.4 | 0.003 / 0.000 | 1.56 |
| particle | +7.5 | 0.4743 | -42.8 / -35.0 | 0.001 / 0.001 | 2.37 |
| phase_distortion | +0.5 | 0.2119 | -20.3 / -19.8 | 0.010 / 0.000 | 0.77 |
| six_op_a | -12.5 | 0.0474 | -6.6 / -19.1 | 0.031 / 0.000 | 0.19 |
| six_op_b | -11.5 | 0.0532 | -5.7 / -17.2 | 0.067 / 0.000 | 0.24 |
| six_op_c | -9.0 | 0.071 | -12.8 / -21.8 | 0.071 / 0.002 | 0.36 |
| snare_drum | +7.0 | 0.4477 | -26.2 / -19.2 | 0.000 / 0.000 | 2.24 |
| speech | +10.5 | 0.6699 | -30.3 / -19.8 | 0.003 / 0.000 | 2.21 |
| string | +5.0 | 0.3557 | -25.2 / -20.4 | 0.000 / 0.000 | 0.98 |
| string_machine | +12.5 | 0.8434 | -32.3 / -19.8 | 0.000 / 0.000 | 1.40 |
| swarm | +4.0 | 0.317 | -24.2 / -20.2 | 0.000 / 0.000 | 1.59 |
| va | -0.5 | 0.1888 | -20.0 / -20.6 | 0.023 / 0.000 | 0.71 |
| va_vcf | +0.5 | 0.2119 | -22.3 / -21.8 | 0.005 / 0.000 | 0.62 |
| wave_terrain | -0.5 | 0.1888 | -18.4 / -18.9 | 0.016 / 0.000 | 0.63 |
| waveshaping | +0.5 | 0.2119 | -21.4 / -20.9 | 0.002 / 0.000 | 0.60 |
| wavetable | +5.0 | 0.3557 | -24.0 / -19.0 | 0.000 / 0.000 | 1.00 |


## Upstream quirks that matter

- The wavetable over-run (above). Chiptune's `voice_[]` is only initialised for
  `kChordNumNotes` of its `kChordNumVoices` entries and several engines leave
  members unset: the nodes live in zeroed memory (the Hermod shell zeroes the
  state block), which is what the module's statics give too.
- Speech: moving HARMONICS from a word (above 1/3) to the formant models while
  a word plays made `LPCSpeechSynthController` index its 15-entry `phonemes_`
  table with the word's playback frame (up to 1023): a read of up to ~14 kB past
  a const table (read only, but it can leave the plugin image on the Hermod and
  feeds garbage coefficients to the filter). Fixed in the vendored copy (a
  documented modification, `ATTRIBUTION.md` item 6): the word is dropped and the
  vowel scan resumes. Everything else is unchanged and bit-identical; a sweep over
  random HARMONICS / TIMBRE / MORPH / triggers shows 4369 out-of-range frame
  states in 200k chunks upstream and none now. The engine nodes also turn NaN
  inputs into 0 (`clamp01` / note clamp are NaN-safe) so table indices stay valid.
- In `plaits::Voice` the naive and SAM speech models compare
  `parameters.trigger == TRIGGER_RISING_EDGE`, which is never true because the
  voice also sets the high bit; the nodes reproduce this, so those models never
  click on a trigger.

## Not included

The Voice's per-note extras (trigger delay of 4 blocks, note averaging, the
modulation-amount knobs and the engine selector) are not in the nodes: build
them from graph nodes; `plaits.lpg`'s `env` output is the internal envelope.
The nodes declare `"includeDirs": ["third_party/mi_plaits"]`: fdc puts the
full upstream tree before the drum subset (`third_party/mi_drums`) for graphs
that use them, so the vendored `#include` lines are upstream's. A patch that also
needs a different copy of a header with the same name (`plaits.*_native` drum nodes,
`filter.svf`, `osc.phasor`, `osc.sine_shape`) is refused with a message naming the file; use
`plaits.bass_drum_engine` etc., or nodes that only need identical files
(`math.semitones_to_ratio`, `cv.voct_to_f0`), which mix fine
(`node test/vendor_trees.mjs`).
