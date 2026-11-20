// Sample library + sample playback, shared by the sample.player node, script
// nodes and target backends. See docs/GRID_APPS.md.
//
// Three parts:
//
// 1. PlayCmd: what a sequencer (a script, a C++ node) tells one player. It is
//    a *state*, not an event: the player follows sample / play / loop / dir /
//    speed continuously, and acts once on each new cutSeq (a jump). One wire
//    per player carries it, on the ui rate.
//
// 2. The catalog (ui side): folders of sample files, the same view on every
//    target. Host preview: a directory on disk (subfolders = folders).
//    Hermod: /HERMODX/MLR/<folder>/*.WAV on the SD card.
//
// 3. Voices (a player's stream): select() binds a file to a voice on the ui
//    side; the audio side reads frames through a SampleView. A target that
//    streams from a card keeps only a window of the file in RAM and fills it
//    around where the player says it is going (seek / cue), so the view says
//    which frames are readable right now. The host preview holds whole files.
//
// Implemented per target: runtime/src/host/samples.cc (preview). Every
// function is cheap and never blocks; the audio-side ones never touch files.

#ifndef FD_SAMPLES_H_
#define FD_SAMPLES_H_

#include <stdint.h>

namespace fd {

struct PlayCmd {
  int16_t folder = -1, file = -1;         // which sample (catalog indices), -1 = none
  bool play = false;                      // running (false: fade out and hold position)
  int8_t dir = 1;                         // +1 forward, -1 backward
  float lo = 0.0f, hi = 1.0f;             // loop region, fractions of the file (lo < hi)
  float speed = 1.0f;                     // playback rate (1 = original pitch)
  float level = 1.0f;                     // gain
  uint16_t cutSeq = 0;                    // bumped for every jump
  float cutPos = 0.0f;                    // where the latest jump goes (fraction of the file)
  bool cutQuant = false;                  // the jump waits for the player's next clock step
};

// A run of consecutive frames in RAM: frames [first, first + n) are p[0..n).
struct SampleSpan {
  const int16_t* p = nullptr;
  uint32_t first = 0, n = 0;
};

// What the audio side may read of a voice right now. Frame f is readable when
// it is in one of the spans or in the ring window lo <= f < hi (ring[f & mask]).
// The host preview gives the whole file as span 0. A streaming target keeps
// the start of the loop (span 0) and a cued jump target (span 1) in RAM and
// streams the ring around the playhead, so loop wraps and cued jumps never
// wait for the card. Layout identical to hx_smp_view_t (Hermod hxp_abi.h).
struct SampleView {
  SampleSpan span[2];
  const int16_t* ring = nullptr;
  uint32_t mask = 0;
  uint32_t lo = 0, hi = 0;
  uint32_t length = 0;                    // frames in the file, 0 = nothing bound / not loaded yet
  float rate = 48000.0f;                  // the file's sample rate
  uint32_t gen = 0;                       // bumped by every select(): a player that saw another gen restarts

  bool has(uint32_t f) const {
    return (f - span[0].first < span[0].n) || (f - span[1].first < span[1].n) || (f >= lo && f < hi);
  }
  int16_t at(uint32_t f) const {
    if (f - span[0].first < span[0].n) return span[0].p[f - span[0].first];
    if (f - span[1].first < span[1].n) return span[1].p[f - span[1].first];
    return f >= lo && f < hi ? ring[f & mask] : int16_t(0);
  }
};

namespace samples {

constexpr int kVoices = 8;                // players per patch (prop "voice" 0..7)

// ---- catalog (ui side) ----
int folders();
const char* folderName(int folder);
int files(int folder);
const char* fileName(int folder, int file);

// ---- voices ----
void select(int voice, int folder, int file);    // ui side; -1 unbinds. Loads in the background on SD targets.
void cue(int voice, uint32_t frame, int dir);    // ui side: a jump to `frame` is coming (quantised cut): load it ahead
void loop(int voice, uint32_t lo, uint32_t hi, int dir);   // ui side: the loop region in frames: keep where a wrap lands in RAM
void view(int voice, SampleView& v);             // audio side: snapshot for this block
void seek(int voice, uint32_t frame, int dir);   // audio side: the player is at `frame`, moving `dir`

}  // namespace samples
}  // namespace fd

#endif  // FD_SAMPLES_H_
