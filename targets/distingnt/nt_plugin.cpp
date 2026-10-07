// disting NT target shell: wraps any generated Patch as an NT algorithm.
//
// The including main.cpp defines FD_PATCH_NS, includes the patch and then
// "nt_glue.h" (generated per graph by tools/fdc/targets/distingnt.mjs: GUID,
// names and the static _NT_parameter table).
//
// Parameters: [trigger inputs][CV inputs][audio inputs][audio outputs + mode][patch params]
// Triggers:   CV bus rising edge (> 1 V, re-arm < 0.5 V), sample-accurate:
//             the block is split at the edge. MIDI note-on from C1 (36)
//             upwards fires trigger 0, 1, ... with velocity / 127.
// Memory:     Patch (hot DSP state) in DTC, the algorithm struct in SRAM.
// Screen:     with Screen Pages, draw() runs Patch::ui() into a 256x64
//             canvas and packs it into NT_screen (nibble order: see
//             FD_NT_SCREEN_LOW_FIRST, not yet verified on hardware). UI
//             encoders are the left / right encoders (turn + push), UI
//             buttons the front buttons 1..4, in node order.

#include <new>
#include <string.h>
#include <distingnt/api.h>

#include "fd/canvas.h"

typedef FD_PATCH_NS::Patch Patch;

// 1: the left pixel of each NT_screen byte is the low nibble.
#ifndef FD_NT_SCREEN_LOW_FIRST
#define FD_NT_SCREEN_LOW_FIRST 0
#endif

namespace {

constexpr float kTrigOnVolts = 1.0f;
constexpr float kTrigOffVolts = 0.5f;
constexpr int kMidiFirstNote = 36;

constexpr int kScreenW = 256, kScreenH = 64;
constexpr bool kHasScreen = Patch::kNumPages > 0;
constexpr int kUiN = Patch::kNumUiInputs > 0 ? Patch::kNumUiInputs : 1;

struct FdAlgorithm : public _NT_algorithm {
  Patch* patch;
  uint8_t screen[kHasScreen ? kScreenW * kScreenH : 1];
  fd::Canvas canvas;
  fd::Canvas* pages[Patch::kNumPages > 0 ? Patch::kNumPages : 1];
  uint32_t uiControl[kUiN];   // the _NT_controls bit for each UI input's press
  int uiEncoder[kUiN];        // 0 / 1: which encoder turns it, -1: none
  bool trigHigh[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1];
  volatile bool midiTrig[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1];
  float midiVel[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1];
};

const uint8_t* ParamPageIo() {
  static uint8_t ids[kFdParamPatchBase > 0 ? kFdParamPatchBase : 1];
  for (int i = 0; i < kFdParamPatchBase; ++i) ids[i] = uint8_t(i);
  return ids;
}

const uint8_t* ParamPagePatch() {
  static uint8_t ids[Patch::kNumParams > 0 ? Patch::kNumParams : 1];
  for (int i = 0; i < Patch::kNumParams; ++i) ids[i] = uint8_t(kFdParamPatchBase + i);
  return ids;
}

_NT_parameterPage g_pages[2];
_NT_parameterPages g_parameterPages;

void calculateRequirements(_NT_algorithmRequirements& req, const int32_t*) {
  req.numParameters = ARRAY_SIZE(kFdParameters);
  req.sram = sizeof(FdAlgorithm);
  req.dram = 0;
  req.dtc = sizeof(Patch);
  req.itc = 0;
}

_NT_algorithm* construct(const _NT_algorithmMemoryPtrs& ptrs, const _NT_algorithmRequirements&,
                         const int32_t*) {
  FdAlgorithm* alg = new (ptrs.sram) FdAlgorithm();
  alg->patch = new (ptrs.dtc) Patch();
  alg->patch->init(float(NT_globals.sampleRate));
  for (int i = 0; i < Patch::kNumTriggers; ++i) {
    alg->trigHigh[i] = false;
    alg->midiTrig[i] = false;
    alg->midiVel[i] = 0.0f;
  }
  // Screen: pages sized for the NT draw on the NT screen.
  alg->canvas = fd::Canvas{alg->screen, kScreenW, kScreenH};
  for (int k = 0; k < Patch::kNumPages; ++k) {
    const bool fits = Patch::kPages[k].w == kScreenW && Patch::kPages[k].h == kScreenH;
    alg->pages[k] = fits ? &alg->canvas : nullptr;
  }
  // UI inputs: encoders take the left, then the right encoder; buttons the
  // front buttons 1..4.
  int encoders = 0, buttons = 0;
  static const uint32_t kButtons[4] = {kNT_button1, kNT_button2, kNT_button3, kNT_button4};
  for (int k = 0; k < Patch::kNumUiInputs; ++k) {
    alg->uiEncoder[k] = -1;
    alg->uiControl[k] = 0;
    if (Patch::kUiInputs[k].kind == 0 && encoders < 2) {
      alg->uiEncoder[k] = encoders;
      alg->uiControl[k] = encoders == 0 ? kNT_encoderButtonL : kNT_encoderButtonR;
      ++encoders;
    } else if (Patch::kUiInputs[k].kind == 1 && buttons < 4) {
      alg->uiControl[k] = kButtons[buttons++];
    }
  }
  int np = 0;
  if (Patch::kNumParams > 0) {
    g_pages[np].name = "Patch";
    g_pages[np].numParams = Patch::kNumParams;
    g_pages[np].params = ParamPagePatch();
    ++np;
  }
  if (kFdParamPatchBase > 0) {
    g_pages[np].name = "Routing";
    g_pages[np].numParams = kFdParamPatchBase;
    g_pages[np].params = ParamPageIo();
    ++np;
  }
  g_parameterPages.numPages = np;
  g_parameterPages.pages = g_pages;
  alg->parameters = kFdParameters;
  alg->parameterPages = &g_parameterPages;
  return alg;
}

void parameterChanged(_NT_algorithm* self, int p) {
  FdAlgorithm* a = static_cast<FdAlgorithm*>(self);
  const int k = p - kFdParamPatchBase;
  if (k >= 0 && k < Patch::kNumParams) a->patch->setParam(k, float(a->v[p]) / kFdParamScale[k]);
}

void step(_NT_algorithm* self, float* busFrames, int numFramesBy4) {
  FdAlgorithm* a = static_cast<FdAlgorithm*>(self);
  Patch& patch = *a->patch;
  const int numFrames = numFramesBy4 * 4;

  const float* in[Patch::kNumAudioIn > 0 ? Patch::kNumAudioIn : 1];
  float* out[Patch::kNumAudioOut > 0 ? Patch::kNumAudioOut : 1];
  float scratch[Patch::kNumAudioOut > 0 ? Patch::kNumAudioOut : 1][FD_MAX_BLOCK];
  for (int c = 0; c < Patch::kNumAudioIn; ++c) in[c] = busFrames + (a->v[kFdParamInBase + c] - 1) * numFrames;
  for (int c = 0; c < Patch::kNumAudioOut; ++c) out[c] = scratch[c];

  // MIDI triggers land at the start of the step.
  for (int t = 0; t < Patch::kNumTriggers; ++t) {
    if (a->midiTrig[t]) {
      a->midiTrig[t] = false;
      patch.trigger(t, a->midiVel[t]);
    }
  }

  int pos = 0;
  while (pos < numFrames) {
    int n = numFrames - pos;
    if (n > FD_MAX_BLOCK) n = FD_MAX_BLOCK;
    // Split at the first CV trigger edge inside [pos + 1, pos + n): the
    // trigger then fires exactly at its sample.
    int edgeAt = -1, edgeTrig = -1;
    float edgeVel = 1.0f;
    for (int t = 0; t < Patch::kNumTriggers; ++t) {
      const float* bus = busFrames + (a->v[kFdParamTrigBase + t] - 1) * numFrames;
      bool high = a->trigHigh[t];
      for (int i = pos; i < pos + n; ++i) {
        const float x = bus[i];
        if (!high && x > kTrigOnVolts) {
          if (edgeAt < 0 || i < edgeAt) {
            edgeAt = i;
            edgeTrig = t;
            edgeVel = x * 0.2f > 1.0f ? 1.0f : x * 0.2f;  // 5 V = full accent
          }
          break;
        } else if (high && x < kTrigOffVolts) {
          high = false;
        }
      }
    }
    if (edgeAt == pos && edgeTrig >= 0) {
      patch.trigger(edgeTrig, edgeVel);
      a->trigHigh[edgeTrig] = true;
      continue;  // rescan the same position for other triggers
    }
    if (edgeAt > pos) n = edgeAt - pos;
    // Advance the edge detectors over the samples we are about to render.
    for (int t = 0; t < Patch::kNumTriggers; ++t) {
      const float* bus = busFrames + (a->v[kFdParamTrigBase + t] - 1) * numFrames;
      for (int i = pos; i < pos + n; ++i) {
        if (a->trigHigh[t] && bus[i] < kTrigOffVolts) a->trigHigh[t] = false;
      }
    }
    // CV inputs: the bus value (volts) at the start of each piece.
    for (int k = 0; k < Patch::kNumCvIn; ++k) patch.setCv(k, busFrames[(a->v[kFdParamCvBase + k] - 1) * numFrames + pos]);
    const float* inSeg[Patch::kNumAudioIn > 0 ? Patch::kNumAudioIn : 1];
    for (int c = 0; c < Patch::kNumAudioIn; ++c) inSeg[c] = in[c] + pos;
    patch.process(inSeg, out, n);
    for (int c = 0; c < Patch::kNumAudioOut; ++c) {
      float* dst = busFrames + (a->v[kFdParamOutBase + 2 * c] - 1) * numFrames + pos;
      const bool replace = a->v[kFdParamOutBase + 2 * c + 1];
      if (replace) {
        for (int i = 0; i < n; ++i) dst[i] = scratch[c][i];
      } else {
        for (int i = 0; i < n; ++i) dst[i] += scratch[c][i];
      }
    }
    pos += n;
  }
}

bool draw(_NT_algorithm* self) {
  if (!kHasScreen) return false;
  FdAlgorithm* a = static_cast<FdAlgorithm*>(self);
  a->canvas.clear();
  a->patch->ui(a->pages);
  fd::PackNibbles(a->canvas, NT_screen, FD_NT_SCREEN_LOW_FIRST != 0);
  return true;  // the screen is ours: no standard parameter line
}

uint32_t hasCustomUi(_NT_algorithm* self) {
  FdAlgorithm* a = static_cast<FdAlgorithm*>(self);
  uint32_t mask = 0;
  for (int k = 0; k < Patch::kNumUiInputs; ++k) {
    mask |= a->uiControl[k];
    if (a->uiEncoder[k] >= 0) mask |= a->uiEncoder[k] == 0 ? kNT_encoderL : kNT_encoderR;
  }
  return mask;
}

void customUi(_NT_algorithm* self, const _NT_uiData& data) {
  FdAlgorithm* a = static_cast<FdAlgorithm*>(self);
  for (int k = 0; k < Patch::kNumUiInputs; ++k) {
    if (a->uiEncoder[k] >= 0 && data.encoders[a->uiEncoder[k]]) a->patch->uiTurn(k, data.encoders[a->uiEncoder[k]]);
    const uint32_t bit = a->uiControl[k];
    if (bit && (data.controls & bit) != (data.lastButtons & bit)) a->patch->uiPress(k, (data.controls & bit) != 0);
  }
}

void midiMessage(_NT_algorithm* self, uint8_t b0, uint8_t b1, uint8_t b2) {
  FdAlgorithm* a = static_cast<FdAlgorithm*>(self);
  if ((b0 & 0xF0) == 0x90 && b2 > 0) {
    const int t = int(b1) - kMidiFirstNote;
    if (t >= 0 && t < Patch::kNumTriggers) {
      a->midiVel[t] = float(b2) * (1.0f / 127.0f);
      a->midiTrig[t] = true;
    }
  }
}

const _NT_factory factory = {
  .guid = FD_NT_GUID,
  .name = FD_NT_NAME,
  .description = FD_NT_DESCRIPTION,
  .numSpecifications = 0,
  .specifications = NULL,
  .calculateStaticRequirements = NULL,
  .initialise = NULL,
  .calculateRequirements = calculateRequirements,
  .construct = construct,
  .parameterChanged = parameterChanged,
  .step = step,
  .draw = kHasScreen ? draw : NULL,
  .midiRealtime = NULL,
  .midiMessage = midiMessage,
  .tags = FD_NT_TAGS,
  .hasCustomUi = Patch::kNumUiInputs > 0 ? hasCustomUi : NULL,
  .customUi = Patch::kNumUiInputs > 0 ? customUi : NULL,
};

}  // namespace

uintptr_t pluginEntry(_NT_selector selector, uint32_t data) {
  switch (selector) {
    case kNT_selector_version:
      return kNT_apiVersionCurrent;
    case kNT_selector_numFactories:
      return 1;
    case kNT_selector_factoryInfo:
      return (uintptr_t)(data == 0 ? &factory : NULL);
    default:
      return 0;
  }
}
