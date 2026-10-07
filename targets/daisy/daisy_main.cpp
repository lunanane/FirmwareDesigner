// Daisy target shell (Seed or Patch SM): any generated Patch on any board
// described by a board file (boards/*.board.json).
//
// The including main.cpp defines FD_PATCH_NS, includes the patch and then
// the generated "daisy_board.h" (tools/fdc/targets/daisy.mjs): the SOM
// (FD_SOM_SEED / FD_SOM_PATCH_SM), the board's analog inputs, gates,
// buttons, encoders and LEDs, and which of them drives each patch param and
// trigger.
//
// Contexts: the audio callback (48 kHz, FD_BLOCK_SIZE blocks) reads the
// controls every 1 ms, maps them onto params / triggers and renders. The main
// loop flashes LEDs and prints a status line over USB serial.

#if FD_SOM_SEED
#include "daisy_seed.h"
#else
#include "daisy_patch_sm.h"
#endif

using namespace daisy;

typedef FD_PATCH_NS::Patch Patch;

namespace {

constexpr float kSampleRate = 48000.0f;
constexpr size_t kBlockSize = FD_BLOCK_SIZE;
constexpr int kControlEvery = (48 + FD_BLOCK_SIZE - 1) / FD_BLOCK_SIZE;  // about 1 ms
constexpr float kTrigOnVolts = 1.0f, kTrigOffVolts = 0.5f;
constexpr float kButtonVelocity = 1.0f, kGateVelocity = 100.0f / 127.0f;
constexpr uint32_t kLedFlashMs = 30;

#if FD_SOM_SEED
DaisySeed hw;
GateIn gates[kFdNumGates > 0 ? kFdNumGates : 1];
#else
patch_sm::DaisyPatchSM hw;
#endif
Switch buttons[kFdNumButtons > 0 ? kFdNumButtons : 1];
Encoder encoders[kFdNumEncoders > 0 ? kFdNumEncoders : 1];
GPIO leds[kFdNumLeds > 0 ? kFdNumLeds : 1];

Patch patch;
float analog[kFdNumAnalog > 0 ? kFdNumAnalog : 1];       // physical value of each analog input
float param_value[Patch::kNumParams > 0 ? Patch::kNumParams : 1];
bool param_latch[Patch::kNumParams > 0 ? Patch::kNumParams : 1];
bool trig_high[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1];
volatile uint32_t trig_count[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1];
int control_phase = 0;

float RawAnalog(int k) {
#if FD_SOM_SEED
  return hw.adc.GetFloat(k);
#else
  return hw.GetAdcValue(kFdAnalog[k].adc);
#endif
}

bool GateHigh(int k) {
#if FD_SOM_SEED
  return gates[k].State();
#else
  return k == 0 ? hw.gate_in_1.State() : hw.gate_in_2.State();
#endif
}

inline float Clamp01(float u) { return u < 0.0f ? 0.0f : (u > 1.0f ? 1.0f : u); }

void ReadControls() {
#if !FD_SOM_SEED
  hw.ProcessAllControls();
#endif
  for (int k = 0; k < kFdNumAnalog; ++k) {
    const FdAnalog& a = kFdAnalog[k];
    const float u = (RawAnalog(k) - a.raw_lo) / (a.raw_hi - a.raw_lo);
    analog[k] = a.lo + u * (a.hi - a.lo);
  }
  for (int k = 0; k < kFdNumButtons; ++k) buttons[k].Debounce();
  for (int k = 0; k < kFdNumEncoders; ++k) encoders[k].Debounce();
}

void UpdateParams() {
  for (int i = 0; i < Patch::kNumParams; ++i) {
    const fd::ParamInfo& p = Patch::kParams[i];
    const FdSource& s = kFdParamSource[i];
    const float span = p.max - p.min;
    float u;  // 0..1 of the param range
    switch (s.kind) {
      case kSrcAnalog: {
        const FdAnalog& a = kFdAnalog[s.index];
        // Pots: their own range. CV inputs: 0..5 V spans the param.
        u = a.cv ? analog[s.index] * 0.2f : (analog[s.index] - a.lo) / (a.hi - a.lo);
        break;
      }
      case kSrcEncoder:
        param_value[i] += encoders[s.index].Increment() * span / kFdEncoderSteps;
        if (param_value[i] < p.min) param_value[i] = p.min;
        if (param_value[i] > p.max) param_value[i] = p.max;
        patch.setParam(i, param_value[i]);
        continue;
      case kSrcButton:  // a latching switch follows its position, a button flips on each press
        if (kFdButtonLatching[s.index]) param_latch[i] = buttons[s.index].Pressed();
        else if (buttons[s.index].RisingEdge()) param_latch[i] = !param_latch[i];
        u = param_latch[i] ? 1.0f : 0.0f;
        break;
      default:
        continue;
    }
    patch.setParam(i, p.min + span * Clamp01(u));
  }
}

void Fire(int t, float velocity) {
  patch.trigger(t, velocity > 1.0f ? 1.0f : velocity);
  trig_count[t] = trig_count[t] + 1;
}

void DetectTriggers() {
  for (int t = 0; t < Patch::kNumTriggers; ++t) {
    const FdSource& s = kFdTrigSource[t];
    switch (s.kind) {
      case kSrcButton:
        if (buttons[s.index].RisingEdge()) Fire(t, kButtonVelocity);
        break;
      case kSrcEncoderClick:
        if (encoders[s.index].RisingEdge()) Fire(t, kButtonVelocity);
        break;
      case kSrcGate: {
        const bool high = GateHigh(s.index);
        if (high && !trig_high[t]) Fire(t, kGateVelocity);
        trig_high[t] = high;
        break;
      }
      case kSrcAnalog: {  // CV as a trigger: 1 V on, 0.5 V re-arm; accent = volts / 5
        const float v = analog[s.index];
        if (!trig_high[t] && v > kTrigOnVolts) {
          trig_high[t] = true;
          Fire(t, v * 0.2f);
        } else if (trig_high[t] && v < kTrigOffVolts) {
          trig_high[t] = false;
        }
        break;
      }
      default:
        break;
    }
  }
}

inline float SoftClip(float x) {  // linear to 0.75, smooth knee to +-1
  const float a = x < 0.f ? -x : x;
  if (a <= 0.75f) return x;
  const float d = (a - 0.75f) * 4.0f;
  const float y = 0.75f + 0.25f * d / (1.0f + d);
  return x < 0.f ? -y : y;
}

void AudioCallback(AudioHandle::InputBuffer in, AudioHandle::OutputBuffer out, size_t size) {
  if (++control_phase >= kControlEvery) {
    control_phase = 0;
    ReadControls();
    for (int k = 0; k < Patch::kNumCvIn; ++k) if (kFdCvSource[k] >= 0) patch.setCv(k, analog[kFdCvSource[k]]);
    UpdateParams();
    DetectTriggers();
  }
  float buf[Patch::kNumAudioOut > 0 ? Patch::kNumAudioOut : 1][kBlockSize];
  float* outs[Patch::kNumAudioOut > 0 ? Patch::kNumAudioOut : 1];
  for (int c = 0; c < Patch::kNumAudioOut; ++c) outs[c] = buf[c];
  const float* ins[2] = {in[0], in[1]};
  const int n = int(size > kBlockSize ? kBlockSize : size);
  patch.process(ins, outs, n);
  const float g = 1.0f / kFdFullScaleVolts;  // graph audio is in volts
  for (int i = 0; i < n; ++i) {
    const float l = Patch::kNumAudioOut > 0 ? buf[0][i] : 0.0f;
    const float r = Patch::kNumAudioOut > 1 ? buf[1][i] : l;
    out[0][i] = SoftClip(l * g);
    out[1][i] = SoftClip(r * g);
  }
}

}  // namespace

int main(void) {
  hw.Init();
#if FD_SOM_SEED
  if (kFdNumAnalog > 0) {
    AdcChannelConfig cfg[kFdNumAnalog > 0 ? kFdNumAnalog : 1];
    for (int k = 0; k < kFdNumAnalog; ++k) cfg[k].InitSingle(kFdAnalog[k].pin);
    hw.adc.Init(cfg, kFdNumAnalog);
    hw.adc.Start();
  }
  for (int k = 0; k < kFdNumGates; ++k) gates[k].Init(kFdGatePins[k], kFdGateInvert[k]);
#endif
  for (int k = 0; k < kFdNumButtons; ++k) buttons[k].Init(kFdButtonPins[k], 1000.0f);
  for (int k = 0; k < kFdNumEncoders; ++k) encoders[k].Init(kFdEncoders[k].a, kFdEncoders[k].b, kFdEncoders[k].click, 1000.0f);
  for (int k = 0; k < kFdNumLeds; ++k) leds[k].Init(kFdLedPins[k], GPIO::Mode::OUTPUT);
  hw.StartLog(false);

  patch.init(kSampleRate);
  for (int i = 0; i < Patch::kNumParams; ++i) {
    param_value[i] = Patch::kParams[i].def;
    param_latch[i] = Patch::kParams[i].def >= 0.5f * (Patch::kParams[i].min + Patch::kParams[i].max);
  }
  hw.SetAudioBlockSize(kBlockSize);
  hw.StartAudio(AudioCallback);

  // LED k flashes on trigger k.
  uint32_t seen[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1] = {};
  uint32_t lit_until[kFdNumLeds > 0 ? kFdNumLeds : 1] = {};
  uint32_t last_status = 0;
  while (true) {
    const uint32_t now = System::GetNow();
    for (int t = 0; t < Patch::kNumTriggers && t < kFdNumLeds; ++t) {
      if (trig_count[t] != seen[t]) {
        seen[t] = trig_count[t];
        lit_until[t] = now + kLedFlashMs;
      }
      leds[t].Write(now < lit_until[t]);
    }
    if (now - last_status >= 2000) {
      last_status = now;
      hw.PrintLine("fd patch %s on %s", FD_PATCH_TITLE, FD_BOARD_TITLE);
    }
  }
}
