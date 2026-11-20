// Hermod target shell: wraps a generated Patch as an HXP plugin (hxp_abi.h in the Hermod firmware
// tree, ABI 2; design/PLUGINS.md and design/APPS.md there).
//
// The including main.cpp defines FD_PATCH_NS, includes the patch and then "hxp_glue.h" (generated per
// graph by tools/fdc/targets/hermod.mjs: name, flags, the hxp_param_t table, group names, output
// scale, HX_APP).
//
// Voice plugin (HX_APP 0, the default):
//   state          the Patch object itself (state_bytes = sizeof(Patch)), constructed in init()
//   set_param      Patch::setParam
//   note_on/off    io.note methods. A graph without io.note: note_on fires trigger 0 (velocity;
//                  not for legato), and a V/oct io.cv_in gets (note - 60) / 12 volts, so
//                  drum-like graphs and CV-driven voices still play.
//   render         Patch::process without audio inputs; output 0 only (mono), times HX_OUT_SCALE
//                  (graph audio is in volts, 5 V = full scale, see docs/TARGETS.md)
//
// App plugin (HX_APP 1: a graph with grid nodes, or several named io.audio_out): the descriptor's
// `app` points at an hxp_app_t. It plays itself, so the note functions do nothing.
//   num_outs       Patch::kNumAudioOut (<= 8); out_names = Patch::kAudioOutNames (MIX, T1 ...)
//   render_multi   Patch::process into every output, each times HX_OUT_SCALE
//   transport      Patch::transport(tick, running), called before render_multi of every block
//   ui             Patch::uiTime(ms) + Patch::ui (no screen pages are drawn)
//   grid_size/key  Patch::gridSize / gridKey; the shell remembers which keys are down
//   grid_focus     0: releases for every key still down are fed to the patch (nothing stays stuck)
//   grid_leds      a 16 x 16 byte frame copied from Patch::grid().level, dirty flag cleared on read
// State is `State` below: the Patch, and for apps the shell's own small buffers after it.
//
// No heap, no static constructors, no libstdc++ beyond placement new: the plugin must link as a
// relocatable object against the Hermod export list only.

#include <new>
#include <string.h>

typedef FD_PATCH_NS::Patch Patch;

static_assert(alignof(Patch) <= 8, "state is 8-byte aligned by the firmware");
static_assert(Patch::kNumNotes <= 1, "one io.note at most");
static_assert(HXP_MAX_BLOCK <= FD_MAX_BLOCK, "Patch::process takes blocks up to FD_MAX_BLOCK");
static_assert(Patch::kNumParams <= HXP_MAX_PARAMS, "too many params for the PARAM page (32)");
static_assert(!HX_APP || Patch::kNumAudioOut <= HXP_APP_MAX_OUTS, "an app plugin has at most 8 outputs");

namespace {

// What the firmware allocates per instance.
#if HX_APP
struct State {
  Patch patch;
  uint16_t held[16];       // per grid row, bit x set while key (x, y) is down
  uint8_t leds[256];       // the frame handed out by grid_leds: [y * 16 + x]
  bool ledsForce;          // send the frame again at the next grid_leds (focus came back)
};
#else
struct State {
  Patch patch;
};
#endif

Patch* P(void* st) { return &static_cast<State*>(st)->patch; }

void Init(void* st, float sample_rate) {
  State* s = static_cast<State*>(st);
  new (&s->patch) Patch;
  // Per-instance seed (fd::Context::seed): the plugin has no instance index in its ABI, so hash the
  // state address. It is distinct for every live instance (states do not overlap), needs no static
  // data (the plugin links relocatable, no .bss counter), and is stable while the firmware keeps the
  // voice in the same slot. Nodes add it to their compile-time seed prop; 0 would mean "none".
  uint32_t seed = (uint32_t)(uintptr_t)st;
  seed = (seed >> 3) * 2654435761u;
  seed ^= seed >> 15;
  s->patch.init(sample_rate, seed);
#if HX_APP
  memset(s->held, 0, sizeof s->held);
  memset(s->leds, 0, sizeof s->leds);
  s->ledsForce = true;
#endif
}

void SetParam(void* st, int index, float value) { P(st)->setParam(index, value); }

void SetCvNote(Patch* p, float note) {
  const int cv = HX_VOCT_CV;
  if (cv >= 0) p->setCv(cv, (note - 60.0f) * (1.0f / 12.0f));
}

void NoteOn(void* st, float note, float velocity, int legato) {
  if (HX_APP) return;                                   // an app gets no notes
  Patch* p = P(st);
  if (Patch::kNumNotes > 0) {
    p->noteOn(note, velocity, legato != 0);
  } else {
    SetCvNote(p, note);
    if (!legato && Patch::kNumTriggers > 0) p->trigger(0, velocity);
  }
}

void NoteOff(void* st) {
  if (!HX_APP && Patch::kNumNotes > 0) P(st)->noteOff();
}

void SetPitch(void* st, float note) {
  if (HX_APP) return;
  Patch* p = P(st);
  if (Patch::kNumNotes > 0) p->setPitch(note);
  else SetCvNote(p, note);
}

void Render(void* st, float* out, int n) {
  Patch* p = P(st);
  if (n <= 0) return;
  if (n > HXP_MAX_BLOCK) n = HXP_MAX_BLOCK;
  if (Patch::kNumAudioOut < 1) {
    memset(out, 0, size_t(n) * sizeof(float));
    return;
  }
  constexpr int kIn = Patch::kNumAudioIn > 0 ? Patch::kNumAudioIn : 1;
  constexpr int kOut = Patch::kNumAudioOut;
  float silence[HXP_MAX_BLOCK];
  memset(silence, 0, sizeof silence);
  const float* inp[kIn];
  for (int c = 0; c < kIn; ++c) inp[c] = silence;
  // Channel 0 renders straight into out[]; further channels are not used by the voice.
  float scratch[kOut > 1 ? HXP_MAX_BLOCK : 1];
  float* outp[kOut];
  outp[0] = out;
  for (int c = 1; c < kOut; ++c) outp[c] = scratch;
  memset(out, 0, size_t(n) * sizeof(float));   // channel 0 may be unwritten (graph uses io.audio_out channel 1+ only)
  p->process(inp, outp, n);
  for (int i = 0; i < n; ++i) out[i] *= HX_OUT_SCALE;
}

#if HX_APP

// ---------------------------------------------------------------- app plugin (hxp_app_t)

// Audio context. outs[c] gets channel c of the Patch, times HX_OUT_SCALE; a channel the graph does not
// write is silent.
void RenderMulti(void* st, float* const* outs, int n) {
  Patch* p = P(st);
  if (n <= 0) return;
  if (n > HXP_MAX_BLOCK) n = HXP_MAX_BLOCK;
  constexpr int kIn = Patch::kNumAudioIn > 0 ? Patch::kNumAudioIn : 1;
  constexpr int kOut = Patch::kNumAudioOut;
  float silence[HXP_MAX_BLOCK];
  memset(silence, 0, sizeof silence);
  const float* inp[kIn];
  for (int c = 0; c < kIn; ++c) inp[c] = silence;
  for (int c = 0; c < kOut; ++c) memset(outs[c], 0, size_t(n) * sizeof(float));
  p->process(inp, outs, n);
  for (int c = 0; c < kOut; ++c)
    for (int i = 0; i < n; ++i) outs[c][i] *= HX_OUT_SCALE;
}

// Audio context, before RenderMulti of every block.
void Transport(void* st, uint32_t tick, int running) { P(st)->transport(tick, running != 0); }

// Main loop, every pass. No screen pages: a graph's page nodes (if any) get no canvas.
void Ui(void* st, uint32_t ms) {
  Patch* p = P(st);
  fd::Canvas* none[Patch::kNumPages > 0 ? Patch::kNumPages : 1] = {};
  p->uiTime(ms);
  p->ui(none, false);
}

void GridSize(void* st, int cols, int rows) { P(st)->gridSize(cols, rows); }

void GridKey(void* st, int x, int y, int z) {
  State* s = static_cast<State*>(st);
  if (x >= 0 && x < 16 && y >= 0 && y < 16) {
    if (z) s->held[y] = uint16_t(s->held[y] | (1u << x));
    else s->held[y] = uint16_t(s->held[y] & ~(1u << x));
  }
  s->patch.gridKey(x, y, z);
}

// Hidden: the patch sees a release for every key still down. Shown again: the whole frame is sent anew.
void GridFocus(void* st, int on) {
  State* s = static_cast<State*>(st);
  if (on) {
    s->ledsForce = true;
    return;
  }
  for (int y = 0; y < 16; ++y)
    for (int x = 0; x < 16; ++x)
      if (s->held[y] & (1u << x)) s->patch.gridKey(x, y, 0);
  memset(s->held, 0, sizeof s->held);
}

const uint8_t* GridLeds(void* st, int* dirty) {
  State* s = static_cast<State*>(st);
  if constexpr (Patch::kHasGrid) {
    fd::GridDevice& g = s->patch.grid();
    static_assert(sizeof g.level == 256, "the grid frame is 16 x 16 bytes");
    memcpy(s->leds, g.level, sizeof s->leds);
    *dirty = (g.dirty || s->ledsForce) ? 1 : 0;
    g.dirty = false;
    s->ledsForce = false;
  } else {
    *dirty = 0;
  }
  return s->leds;
}

// The firmware calls this once, after the audio context let go of the instance and before it frees the state:
// destroy the Patch, so script nodes close their Lua states (their memory is on the firmware's shared Lua heap).
void Exit(void* st) {
  State* s = static_cast<State*>(st);
  s->~State();
}

const hxp_app_t kHxApp = {
    uint16_t(Patch::kNumAudioOut),
    HX_APP_FLAGS,
    Patch::kAudioOutNames,
    RenderMulti,
    Transport,
    Ui,
    GridSize,
    GridKey,
    GridFocus,
    GridLeds,
    Exit,
};

#endif  // HX_APP

}  // namespace

extern "C" const hxp_desc_t hxp_plugin = {
    HXP_MAGIC,
    HXP_ABI,
    HX_NAME,
    HX_AUTHOR,
    uint32_t(sizeof(State)),
    HX_FLAGS,
    uint16_t(Patch::kNumParams),
    HX_MAX_VOICES,
    kHxGroupNames,
    kHxParams,
    Init,
    SetParam,
    NoteOn,
    NoteOff,
    SetPitch,
    Render,
#if HX_APP
    &kHxApp,
#else
    0,
#endif
};
