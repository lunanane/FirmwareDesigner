// Sample player: plays one voice of the sample library (fd/samples.h) under
// the control of a PlayCmd, the way mlr plays a row: jump anywhere, loop a
// region forwards or backwards, quantise jumps to a clock.
//
// The node runs on two sides, like ui.scope:
//   report()   ui rate    the playhead (pos) for the sequencer to draw
//   control()  ui rate    reads the PlayCmd wire, binds files, cues jumps
//   render()   per block  the audio
// report and control are separate methods so a sequencer can read pos and
// write cmd in the same frame without a feedback loop (the read side runs
// first, as with core.delay1).
// Jumps, loop wraps and new files are declicked by offset: the step between
// the last sample heard and the new one fades out over fade_ms (Declick).
// They share state through a small seqlock (Shared below), because on a
// device control() runs in the main loop and render() in the audio
// interrupt, which can cut in at any point.
//
// No doubles: the M7 has single-precision floats only, and the Hermod build
// refuses soft-double code in a plugin's audio path. The playhead is an integer
// frame plus a float fraction in [0, 1); loop bounds are integer frames, so a
// loop wrap keeps the fraction exactly (the region length is a whole number).

#ifndef FD_NODES_SAMPLE_PLAYER_H_
#define FD_NODES_SAMPLE_PLAYER_H_

#include "fd/fd.h"
#include "fd/samples.h"

/*@fd-node
{
  "type": "sample.player",
  "label": "Sample Player",
  "category": "Samples",
  "doc": "Plays one voice of the sample library (host preview: a folder of WAVs; Hermod: the SD card). Follows its PlayCmd wire: which file, play / stop, loop region (lo..hi of the file), direction, speed, and jumps. A jump marked quantised waits for the next clock step, and a new loop region or direction sent with it waits too; with no clock wired, quantised jumps never land. Jumps, loop wraps and stops are declicked over fade_ms. Speed 0 is silent. pos is the playhead as a fraction of the file, for drawing.",
  "cpp": "fd::nodes::SamplePlayer",
  "unique": ["voice"],
  "props": {
    "voice": {"type": "int", "default": 0, "doc": "the library voice it plays (0..7); one player per voice"},
    "fade_ms": {"type": "float", "default": 3, "min": 0.5, "max": 50}
  },
  "inputs": [
    {"name": "cmd", "type": "playcmd", "doc": "from a sequencer / script"},
    {"name": "clock", "type": "trig", "doc": "steps for quantised jumps (16ths from a Transport node)"}
  ],
  "outputs": [
    {"name": "out", "type": "float", "doc": "audio, full scale 1.0"},
    {"name": "pos", "type": "float", "doc": "playhead, fraction of the file (ui rate)"},
    {"name": "playing", "type": "bool"}
  ],
  "targetSources": {"host": ["runtime/src/host/samples.cc"], "hermod": ["runtime/src/hermod/samples.cc"]},
  "methods": [
    {"name": "report", "rate": "ui", "in": [], "out": ["pos", "playing"]},
    {"name": "control", "rate": "ui", "in": ["cmd"], "out": [], "call": "{self}.control({args}, {voice})"},
    {"name": "render", "rate": "block", "in": ["clock"], "out": ["out"], "call": "{self}.render({args}, {voice}, {fade_ms})"}
  ]
}
@*/

namespace fd {
namespace nodes {

struct SamplePlayer {
  // ---- ui side -> audio side (seqlock: odd seq = being written) ----
  struct Shared {
    bool play;
    int8_t dir;
    float lo, hi, speed, level;
    uint16_t cutSeq;
    float cutPos;
    bool cutQuant;
  };
  volatile uint32_t seq_;
  Shared sh_;
  // ---- audio side -> ui side (single words) ----
  volatile float posOut_;
  volatile bool playingOut_;
  volatile uint32_t lenOut_;
  // ---- ui side private ----
  int16_t folder_, file_;
  uint16_t lastCueSeq_;
  // ---- audio side private ----
  Shared cur_;
  float sr_;
  int32_t pi_;                  // playhead: whole frame
  float pf_;                    // ...and the fraction of a frame, [0, 1)
  uint32_t gen_;
  uint16_t doneCut_;            // cutSeq already acted on
  bool pending_;                // a quantised jump waits for the clock
  bool waitStart_;              // ...and the player was silent: it starts with the jump, not before
  float pendPos_;
  float lastRaw_;               // the last sample produced (before gain)
  float off_;                   // declick: the step at the latest event, faded to 0 over fadeLen_
  int fadeLeft_, fadeLen_;
  float gain_;                  // smoothed level * play gate
  bool primed_;
  float actLo_, actHi_;         // the loop region / direction playing now: a quantised jump
  int8_t actDir_;               // brings its new region and direction with it
  // ui side: the loop region last sent to the backend (samples::loop)
  uint32_t loopLo_, loopHi_, loopLen_;
  int8_t loopDir_;

  void init(const Context& ctx) {
    sr_ = ctx.sampleRate;
    seq_ = 0;
    sh_ = Shared{false, 1, 0.0f, 1.0f, 1.0f, 1.0f, 0, 0.0f, false};
    cur_ = sh_;
    posOut_ = 0.0f;
    playingOut_ = false;
    lenOut_ = 0;
    folder_ = file_ = -2;     // anything but -1 / a real index: the first control() binds
    lastCueSeq_ = 0;
    pi_ = 0;
    pf_ = 0.0f;
    loopLo_ = loopHi_ = loopLen_ = 0;
    loopDir_ = 0;
    gen_ = 0;
    doneCut_ = 0;
    pending_ = false;
    waitStart_ = false;
    pendPos_ = 0.0f;
    lastRaw_ = off_ = 0.0f;
    fadeLeft_ = fadeLen_ = 0;
    gain_ = 0.0f;
    primed_ = false;
    actLo_ = 0.0f;
    actHi_ = 1.0f;
    actDir_ = 1;
  }

  // ui rate
  void report(float& pos, bool& playing) {
    pos = posOut_;
    playing = playingOut_;
  }

  void control(const PlayCmd& c, int voice) {
    if (c.folder != folder_ || c.file != file_) {
      folder_ = c.folder;
      file_ = c.file;
      samples::select(voice, folder_, file_);
    }
    const int8_t d = c.dir < 0 ? -1 : 1;
    float flo = Clamp01(c.lo), fhi = Clamp01(c.hi);
    if (fhi <= flo) { flo = 0.0f; fhi = 1.0f; }
    const uint32_t len = lenOut_;
    if (len > 0) {
      uint32_t lo, hi;
      Region(flo, fhi, len, lo, hi);
      if (lo != loopLo_ || hi != loopHi_ || len != loopLen_ || d != loopDir_) {   // the region changed: keep its start in RAM
        loopLo_ = lo; loopHi_ = hi; loopLen_ = len; loopDir_ = d;
        samples::loop(voice, lo, hi, d);
      }
      if (c.cutQuant && c.cutSeq != lastCueSeq_) {   // a quantised jump: tell the backend where it will land
        lastCueSeq_ = c.cutSeq;
        int32_t pi;
        float pf;
        Land(Clamp01(c.cutPos) * float(len), d, lo, hi, pi, pf);
        samples::cue(voice, uint32_t(pi), d);
      }
    }
    seq_ = seq_ + 1u;
    Barrier();
    sh_.play = c.play;
    sh_.dir = d;
    sh_.lo = flo;
    sh_.hi = fhi;
    sh_.speed = c.speed > 0.0f ? (c.speed < 16.0f ? c.speed : 16.0f) : 0.0f;   // NaN -> 0
    sh_.level = c.level >= 0.0f && c.level <= 4.0f ? c.level : c.level > 4.0f ? 4.0f : 0.0f;   // NaN -> 0
    sh_.cutSeq = c.cutSeq;
    sh_.cutPos = Clamp01(c.cutPos);
    sh_.cutQuant = c.cutQuant;
    Barrier();
    seq_ = seq_ + 1u;
  }

  // block rate
  void render(bool clock, float* out, int n, int voice, float fade_ms) {
    const uint32_t s0 = seq_;
    if (!(s0 & 1u)) {                                   // not mid-write: take the new state
      Barrier();
      Shared s = sh_;
      Barrier();
      if (seq_ == s0) cur_ = s;
    }
    SampleView v;
    samples::view(voice, v);
    lenOut_ = v.length;
    fadeLen_ = int(fade_ms * 0.001f * sr_);
    if (fadeLen_ < 1) fadeLen_ = 1;
    if (v.length == 0) {                                 // nothing bound / still loading
      for (int i = 0; i < n; ++i) out[i] = 0.0f;
      playingOut_ = false;
      return;
    }
    const uint32_t len = v.length;
    const bool newFile = v.gen != gen_ || !primed_;
    if (cur_.cutSeq != doneCut_) {                       // a new jump
      doneCut_ = cur_.cutSeq;
      pendPos_ = cur_.cutPos;
      pending_ = true;
      waitStart_ = gain_ < 1e-4f;                        // started from silence: wait for the step
      if (!cur_.cutQuant) clock = true;                  // unquantised: now
    }
    const bool landing = pending_ && clock;
    if (!pending_ || landing || newFile) {               // the region follows the command, except while
      actLo_ = cur_.lo;                                  // a quantised jump waits: then it changes with it
      actHi_ = cur_.hi;
      actDir_ = cur_.dir;
    }
    uint32_t lo, hi;
    Region(actLo_, actHi_, len, lo, hi);
    const int32_t loF = int32_t(lo), hiF = int32_t(hi);
    const int dir = actDir_;
    if (newFile || pi_ < 0 || uint32_t(pi_) >= len) {    // a new file (or a lost playhead): the loop's start
      gen_ = v.gen;
      primed_ = true;
      if (newFile && pending_ && !landing) waitStart_ = true;   // a quantised start: silent until the step
      pi_ = dir > 0 ? loF : hiF - 1;
      pf_ = 0.0f;
      Declick(v);
    }
    if (landing) {
      pending_ = waitStart_ = false;
      Land(pendPos_ * float(len), dir, lo, hi, pi_, pf_);
      Declick(v);
    }
    // Per-sample step = incI whole frames + incF of a frame (NaN or absurd rates read as 0 / capped).
    float inc = v.rate / sr_ * cur_.speed;
    inc = inc >= 0.0f ? (inc < 4096.0f ? inc : 4096.0f) : 0.0f;
    const int32_t incI = int32_t(inc);
    const float incF = inc - float(incI);
    const bool play = cur_.play && !waitStart_ && inc > 0.0f;
    const float target = play ? cur_.level : 0.0f;
    const float gk = 1.0f / float(fadeLen_);
    const float gcoef = 4.0f * gk < 1.0f ? 4.0f * gk : 1.0f;   // ~fade_ms / 4 time constant, never unstable
    const int32_t span = hiF - loF;                      // >= 2
    for (int i = 0; i < n; ++i) {
      float x = Raw(v);
      if (fadeLeft_ > 0) {                               // declick: fade out the step of the last event
        x += off_ * (float(fadeLeft_) * gk);
        --fadeLeft_;
      }
      lastRaw_ = x;
      gain_ += (target - gain_) * gcoef;
      out[i] = x * gain_;
      if (play || gain_ > 1e-4f) {
        if (dir > 0) {
          pi_ += incI;
          pf_ += incF;
          if (pf_ >= 1.0f) { pf_ -= 1.0f; ++pi_; }
        } else {
          pi_ -= incI;
          pf_ -= incF;
          if (pf_ < 0.0f) {
            pf_ += 1.0f;
            if (pf_ >= 1.0f) pf_ = 0.99999994f;          // -1e-9 + 1 rounds to 1
            --pi_;
          }
        }
        if (dir > 0 ? pi_ >= hiF : pi_ < loF) {           // loop wraps (modulo: any distance past either end;
          int32_t r = (pi_ - loF) % span;                // the fraction survives, the span is whole frames)
          if (r < 0) r += span;
          pi_ = loF + r;
          Declick(v);
        }
      }
    }
    samples::seek(voice, uint32_t(pi_ < 0 ? 0 : pi_), dir);
    posOut_ = (float(pi_) + pf_) / float(len);
    playingOut_ = cur_.play;
  }

 private:
  static float Clamp01(float x) { return !(x >= 0.0f) ? 0.0f : x > 1.0f ? 1.0f : x; }   // NaN -> 0

  // The loop region in frames from its fractions of the file: at least 2 frames, else the whole file.
  static void Region(float fl, float fh, uint32_t len, uint32_t& lo, uint32_t& hi) {
    lo = uint32_t(Clamp01(fl) * float(len));
    hi = uint32_t(Clamp01(fh) * float(len));
    if (hi > len) hi = len;
    if (lo >= hi || hi - lo < 2) { lo = 0; hi = len; }
  }

  // Linear interpolation between frame pi and pi + 1; frames not readable (end of file, not streamed in yet) read as 0.
  static float Read(const SampleView& v, int32_t pi, float f) {
    if (pi < 0) return 0.0f;
    const uint32_t i = uint32_t(pi);
    const float a = v.has(i) ? float(v.at(i)) : 0.0f;
    const float b = v.has(i + 1) ? float(v.at(i + 1)) : 0.0f;
    return (a + (b - a) * f) * (1.0f / 32768.0f);
  }

  // The sample at the playhead; silence while waiting for a quantised start.
  float Raw(const SampleView& v) const { return waitStart_ ? 0.0f : Read(v, pi_, pf_); }

  // Call after any jump of the playhead (cut, wrap, new file): the output continues from
  // exactly the last sample heard and glides to the new sound over fadeLen_.
  // Overlapping events stay continuous, since each measures from what was heard.
  void Declick(const SampleView& v) {
    off_ = lastRaw_ - Raw(v);
    fadeLeft_ = fadeLen_;
  }

  // Where a jump to `target` (frames) lands: in the loop; outside it, at the loop's start (forward) or end (backward).
  static void Land(float target, int dir, uint32_t lo, uint32_t hi, int32_t& pi, float& pf) {
    if (target >= float(lo) && target < float(hi)) {
      pi = int32_t(target);
      pf = target - float(pi);
      if (pi < int32_t(lo)) pi = int32_t(lo);
      if (pi >= int32_t(hi)) { pi = int32_t(hi) - 1; pf = 0.0f; }
    } else {
      pi = dir > 0 ? int32_t(lo) : int32_t(hi) - 1;
      pf = 0.0f;
    }
  }
};

}  // namespace nodes
}  // namespace fd

#endif  // FD_NODES_SAMPLE_PLAYER_H_
