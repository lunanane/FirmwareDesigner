// ArPlus (Zlosynth, Daisy Patch SM) target shell: wraps any generated Patch
// as standalone firmware.
//
// The including main.cpp defines FD_PATCH_NS, includes the patch and then the
// generated "arplus_bindings.h", which maps each patch param / trigger onto
// the panel:
//   kFdParamSource[i]  = {kSrcPot | kSrcCv | kSrcNone, index}
//   kFdTrigSource[i]   = {kSrcGate | kSrcCv | kSrcNone, index}
//
// Hardware access comes from arplus-drums (src/hw/arplus_hw.*: pots via the
// mux, CV calibration, jack detection) and src/usb_control.* (so
// "fdc flash --target arplus" can restart the module into the bootloader).
//
// Contexts: audio callback at 3 kHz (16-sample blocks) reads controls every
// 3rd block (1 kHz), detects triggers, renders. The main loop drives LEDs and
// USB.

#include "daisy_patch_sm.h"
#include "hw/arplus_hw.h"
#include "usb_control.h"

using namespace daisy;

typedef FD_PATCH_NS::Patch Patch;

namespace {

constexpr size_t kBlockSize = 16;
constexpr int kBlocksPerControlTick = 3;  // 48 samples = 1 ms
constexpr float kSampleRate = 48000.0f;
constexpr float kFullScaleVolts = 5.0f;   // graph audio is in volts
constexpr float kCvTriggerOn = 1.0f, kCvTriggerOff = 0.5f;
constexpr float kGateVelocity = 100.0f / 127.0f;
constexpr uint32_t kLedFlashMs = 30;

arplus::Hardware hw;
Patch patch;
int control_phase = 0;
bool trig_high[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1];
volatile uint32_t trig_count[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1];

// Linear to 0.75, then a smooth knee to +-1 (as arplus-drums).
inline float SoftClip(float x) {
  const float a = x < 0.f ? -x : x;
  if (a <= 0.75f) return x;
  const float d = (a - 0.75f) * 4.0f;
  const float y = 0.75f + 0.25f * d / (1.0f + d);
  return x < 0.f ? -y : y;
}

// Toggle params bound to a button latch on each press.
bool param_latch[Patch::kNumParams > 0 ? Patch::kNumParams : 1];
bool param_button_was[Patch::kNumParams > 0 ? Patch::kNumParams : 1];
bool trig_button_was[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1];

void UpdateParams() {
  for (int i = 0; i < Patch::kNumParams; ++i) {
    const fd::ParamInfo& p = Patch::kParams[i];
    float u;  // 0..1
    if (kFdParamSource[i].kind == kSrcButton) {
      const bool down = hw.button[kFdParamSource[i].index];
      if (down && !param_button_was[i]) param_latch[i] = !param_latch[i];
      param_button_was[i] = down;
      u = param_latch[i] ? 1.0f : 0.0f;
    } else if (kFdParamSource[i].kind == kSrcPot) u = hw.pot[kFdParamSource[i].index];
    else if (kFdParamSource[i].kind == kSrcCv) {
      const int c = kFdParamSource[i].index;
      u = hw.cv_plugged[c] ? hw.cv[c] * (1.0f / 5.0f) : (p.def - p.min) / (p.max - p.min);
    } else continue;
    if (u < 0.0f) u = 0.0f;
    if (u > 1.0f) u = 1.0f;
    patch.setParam(i, p.min + (p.max - p.min) * u);
  }
}

void DetectTriggers() {
  for (int t = 0; t < Patch::kNumTriggers; ++t) {
    const int k = kFdTrigSource[t].kind, idx = kFdTrigSource[t].index;
    if (k == kSrcButton) {  // press edge, full accent (buttons are debounced in hw)
      const bool down = hw.button[idx];
      if (down && !trig_button_was[t]) {
        patch.trigger(t, 1.0f);
        trig_count[t] = trig_count[t] + 1;
      }
      trig_button_was[t] = down;
      continue;
    }
    float level;
    if (k == kSrcGate) level = (idx == 0 ? hw.som.gate_in_1.State() : hw.som.gate_in_2.State()) ? 5.0f : 0.0f;
    else if (k == kSrcCv) level = hw.cv_plugged[idx] ? hw.ReadCvNow(idx) : 0.0f;
    else continue;
    if (!trig_high[t] && level > kCvTriggerOn) {
      trig_high[t] = true;
      float vel = k == kSrcGate ? kGateVelocity : level * 0.2f;
      patch.trigger(t, vel > 1.0f ? 1.0f : vel);
      trig_count[t] = trig_count[t] + 1;
    } else if (trig_high[t] && level < kCvTriggerOff) {
      trig_high[t] = false;
    }
  }
}

void AudioCallback(AudioHandle::InputBuffer in, AudioHandle::OutputBuffer out, size_t size) {
  if (++control_phase >= kBlocksPerControlTick) {
    control_phase = 0;
    hw.ProcessControls();
    hw.ProcessAudioProbe(in[0][size - 1]);
    UpdateParams();
  }
  // CV inputs in volts; unpatched jacks read 0 V (the probe pattern is not CV).
  for (int k = 0; k < Patch::kNumCvIn; ++k) {
    const int c = kFdCvSource[k];
    if (c >= 0) patch.setCv(k, hw.cv_plugged[c] ? hw.ReadCvNow(c) : 0.0f);
  }
  DetectTriggers();

  float buf[Patch::kNumAudioOut > 0 ? Patch::kNumAudioOut : 1][kBlockSize];
  float* outs[Patch::kNumAudioOut > 0 ? Patch::kNumAudioOut : 1];
  for (int c = 0; c < Patch::kNumAudioOut; ++c) outs[c] = buf[c];
  const float* ins[2] = {in[0], in[1]};
  const int n = int(size > kBlockSize ? kBlockSize : size);
  patch.process(ins, outs, n);

  const float g = 1.0f / kFullScaleVolts;
  for (int i = 0; i < n; ++i) {
    const float l = Patch::kNumAudioOut > 0 ? buf[0][i] : 0.0f;
    const float r = Patch::kNumAudioOut > 1 ? buf[1][i] : l;
    out[0][i] = SoftClip(l * g);
    out[1][i] = SoftClip(r * g);
  }
}

}  // namespace

int main(void) {
  hw.som.Init();
  hw.ConfigureAudio();
  hw.som.StartLog(false);
  usb_control::Init();
  hw.InitPanel();

  patch.init(kSampleRate);
  for (int t = 0; t < Patch::kNumTriggers; ++t) {
    trig_high[t] = false;
    trig_count[t] = 0;
  }

  hw.som.SetAudioBlockSize(kBlockSize);
  hw.som.StartAudio(AudioCallback);

  // LED k flashes on trigger k.
  uint32_t seen[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1] = {};
  uint32_t lit_until[arplus::kNumLeds] = {};
  uint32_t last_status = 0;
  while (true) {
    usb_control::Process();
    const uint32_t now = System::GetNow();
    bool changed = false;
    for (int t = 0; t < Patch::kNumTriggers && t < arplus::kNumLeds; ++t) {
      if (trig_count[t] != seen[t]) {
        seen[t] = trig_count[t];
        lit_until[t] = now + kLedFlashMs;
      }
      const bool on = now < lit_until[t];
      if (on != hw.led[t]) {
        hw.led[t] = on;
        changed = true;
      }
    }
    if (changed) hw.WriteLeds();
    if (now - last_status >= 2000) {
      last_status = now;
      hw.som.PrintLine("fd patch %s running", FD_PATCH_TITLE);
    }
  }
}
