// AMYboard target shell (ESP32-S3, ESP-IDF 5.4): any generated Patch as a
// native firmware, replacing AMY / Tulip.
//
// The including main.cpp defines FD_PATCH_NS, includes the patch and then the
// generated "amyboard_bindings.h" (tools/fdc/targets/amyboard.mjs).
//
// Hardware (from the AMYboard sources, MIT - see targets/amyboard/README.md):
//   PCM9211 (I2C 0x40): ADC + S/PDIF and the master clock (512 fs, 44.1 kHz);
//     the ESP32 is I2S *slave* on its clocks, so it must be configured first.
//   PCM5101A DAC; I2S: MCLK 3, BCLK 8 (inverted), WS 2, DOUT 6, DIN 9.
//   ADS1015 (0x48): CV in 1/2, calibrated raw = 20080 + 2003 * V.
//   I2C0 master: SDA 17, SCL 18, 400 kHz.  TRS MIDI in: UART1 RX on GPIO 21.
//
// Tasks: audio on core 1 at top priority, paced by the codec clock (blocking
// I2S read -> process -> write); control on core 0 at low priority every
// 2 ms (CV, MIDI), talking to audio through single-writer plain stores.

#include <math.h>
#include <stdio.h>
#include <string.h>

#include "driver/i2c_master.h"
#include "driver/i2s_std.h"
#include "driver/uart.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

typedef FD_PATCH_NS::Patch Patch;

namespace {

const char* kTag = "fd";
constexpr int kSampleRate = 44100;           // fixed by the PCM9211 clocking
constexpr int kFrames = 32;                  // per process() call (<= FD_MAX_BLOCK)
constexpr int kI2cSda = 17, kI2cScl = 18, kI2cHz = 400000;
constexpr int kMclk = 3, kBclk = 8, kWs = 2, kDout = 6, kDin = 9;
constexpr int kMidiRx = 21;
constexpr uint8_t kPcm9211 = 0x40, kAds1015 = 0x48;
constexpr float kAdsRawAt0V = 20080.0f, kAdsRawPerVolt = 2003.0f;
constexpr float kTrigOnVolts = 1.0f, kTrigOffVolts = 0.5f;
constexpr int kMidiFirstNote = 36;           // C1 -> trigger 0, as on the disting NT

// PCM9211 start-up (register, value), as AMY configures it.
const uint8_t kPcm9211Init[][2] = {
  {0x40, 0x33}, {0x40, 0xC0},  // power down, then normal operation
  {0x34, 0x00}, {0x26, 0x01}, {0x6B, 0x00},  // DIR on RXIN0; main out DIR/ADC auto
  {0x30, 0x04}, {0x31, 0x0A},  // PLL and XTI: 512 fs SCK
  {0x60, 0x44}, {0x61, 0x20}, {0x78, 0x3D}, {0x6F, 0x40},  // DIT / MPO / MPIO
};

i2c_master_bus_handle_t i2c_bus;
i2c_master_dev_handle_t pcm_dev, ads_dev;
bool have_ads = false;
i2s_chan_handle_t tx_chan, rx_chan;
Patch patch;

// Control -> audio. Each slot has one writer (the control task); aligned
// 32-bit stores are atomic on the ESP32-S3, the audio task only reads.
volatile float param_value[Patch::kNumParams > 0 ? Patch::kNumParams : 1];
volatile uint32_t trig_seq[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1];
volatile float trig_vel[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1];
float cv_volts[2];

esp_err_t AddDevice(uint8_t addr, i2c_master_dev_handle_t* dev) {
  i2c_device_config_t cfg = {};
  cfg.dev_addr_length = I2C_ADDR_BIT_LEN_7;
  cfg.device_address = addr;
  cfg.scl_speed_hz = kI2cHz;
  return i2c_master_bus_add_device(i2c_bus, &cfg, dev);
}

void InitI2c() {
  i2c_master_bus_config_t cfg = {};
  cfg.i2c_port = I2C_NUM_0;
  cfg.sda_io_num = (gpio_num_t)kI2cSda;
  cfg.scl_io_num = (gpio_num_t)kI2cScl;
  cfg.clk_source = I2C_CLK_SRC_DEFAULT;
  cfg.glitch_ignore_cnt = 7;
  cfg.flags.enable_internal_pullup = true;
  ESP_ERROR_CHECK(i2c_new_master_bus(&cfg, &i2c_bus));
  ESP_ERROR_CHECK(AddDevice(kPcm9211, &pcm_dev));
  // The PCM9211 can still be in power-on reset: retry each write.
  for (const auto& r : kPcm9211Init) {
    esp_err_t e = ESP_FAIL;
    for (int k = 0; k < 5 && e != ESP_OK; ++k) {
      e = i2c_master_transmit(pcm_dev, r, 2, 50);
      if (e != ESP_OK) vTaskDelay(pdMS_TO_TICKS(10));
    }
    if (e != ESP_OK) ESP_LOGW(kTag, "PCM9211 reg 0x%02x: %s", r[0], esp_err_to_name(e));
  }
  have_ads = AddDevice(kAds1015, &ads_dev) == ESP_OK && i2c_master_probe(i2c_bus, kAds1015, 50) == ESP_OK;
  if (!have_ads) ESP_LOGW(kTag, "ADS1015 (CV in) not found");
}

void InitI2s() {
  i2s_chan_config_t chan = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_AUTO, I2S_ROLE_SLAVE);
  chan.dma_desc_num = 4;
  chan.dma_frame_num = 128;
  ESP_ERROR_CHECK(i2s_new_channel(&chan, &tx_chan, &rx_chan));
  i2s_std_config_t std = {};
  std.clk_cfg.sample_rate_hz = kSampleRate;
  std.clk_cfg.clk_src = I2S_CLK_SRC_EXTERNAL;
  std.clk_cfg.ext_clk_freq_hz = kSampleRate * 512;
  std.clk_cfg.mclk_multiple = I2S_MCLK_MULTIPLE_512;
  std.slot_cfg.data_bit_width = I2S_DATA_BIT_WIDTH_32BIT;
  std.slot_cfg.slot_bit_width = I2S_SLOT_BIT_WIDTH_32BIT;
  std.slot_cfg.slot_mode = I2S_SLOT_MODE_STEREO;
  std.slot_cfg.slot_mask = I2S_STD_SLOT_BOTH;
  std.slot_cfg.ws_width = 32;
  std.slot_cfg.ws_pol = false;
  std.slot_cfg.bit_shift = false;  // 1-bit delay as slave (true would give 2)
  std.gpio_cfg.mclk = (gpio_num_t)kMclk;
  std.gpio_cfg.bclk = (gpio_num_t)kBclk;
  std.gpio_cfg.ws = (gpio_num_t)kWs;
  std.gpio_cfg.dout = (gpio_num_t)kDout;
  std.gpio_cfg.din = (gpio_num_t)kDin;
  std.gpio_cfg.invert_flags.bclk_inv = true;  // the PCM9211 wants it
  ESP_ERROR_CHECK(i2s_channel_init_std_mode(tx_chan, &std));
  ESP_ERROR_CHECK(i2s_channel_init_std_mode(rx_chan, &std));
  static int32_t silence[kFrames * 2] = {};
  size_t loaded = 0;
  i2s_channel_preload_data(tx_chan, silence, sizeof silence, &loaded);
  ESP_ERROR_CHECK(i2s_channel_enable(tx_chan));
  ESP_ERROR_CHECK(i2s_channel_enable(rx_chan));
}

// ADS1015 single-shot conversion of AIN<ch> vs GND, PGA +-2.048 V, 3300 SPS.
bool ReadCv(int ch, float* volts) {
  const uint16_t config = 0x8000 | ((0x4 + ch) << 12) | (0x2 << 9) | 0x0100 | (0x7 << 5) | 0x3;
  const uint8_t w[3] = {0x01, uint8_t(config >> 8), uint8_t(config & 0xff)};
  if (i2c_master_transmit(ads_dev, w, 3, 10) != ESP_OK) return false;
  for (int k = 0; k < 10; ++k) {
    uint8_t reg = 0x01, r[2];
    if (i2c_master_transmit_receive(ads_dev, &reg, 1, r, 2, 10) != ESP_OK) return false;
    if (r[0] & 0x80) break;  // conversion done
    esp_rom_delay_us(100);
  }
  uint8_t reg = 0x00, r[2];
  if (i2c_master_transmit_receive(ads_dev, &reg, 1, r, 2, 10) != ESP_OK) return false;
  const int16_t raw = int16_t((r[0] << 8) | r[1]);
  *volts = (raw - kAdsRawAt0V) / kAdsRawPerVolt;
  return true;
}

void Fire(int t, float velocity) {
  trig_vel[t] = velocity > 1.0f ? 1.0f : velocity;
  trig_seq[t] = trig_seq[t] + 1;
}

void ControlTask(void*) {
  uart_config_t uc = {};
  uc.baud_rate = 31250;
  uc.data_bits = UART_DATA_8_BITS;
  uc.parity = UART_PARITY_DISABLE;
  uc.stop_bits = UART_STOP_BITS_1;
  uc.flow_ctrl = UART_HW_FLOWCTRL_DISABLE;
  uc.source_clk = UART_SCLK_DEFAULT;
  uart_driver_install(UART_NUM_1, 256, 0, 0, nullptr, 0);
  uart_param_config(UART_NUM_1, &uc);
  uart_set_pin(UART_NUM_1, UART_PIN_NO_CHANGE, kMidiRx, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
  bool cv_high[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1] = {};
  uint8_t status = 0, data[2];
  int ndata = 0, ch = 0;
  while (true) {
    // CV inputs, one channel per tick (each about 1 ms).
    if (have_ads) ReadCv(ch, &cv_volts[ch]);
    ch ^= 1;
    for (int i = 0; i < Patch::kNumParams; ++i) {
      const int c = kFdParamCv[i];
      if (c < 0) continue;
      const fd::ParamInfo& p = Patch::kParams[i];
      float u = cv_volts[c] * 0.2f;  // 0..5 V spans the param
      u = u < 0.0f ? 0.0f : (u > 1.0f ? 1.0f : u);
      param_value[i] = p.min + (p.max - p.min) * u;
    }
    for (int t = 0; t < Patch::kNumTriggers; ++t) {
      const int c = kFdTrigCv[t];
      if (c < 0) continue;
      const float v = cv_volts[c];
      if (!cv_high[t] && v > kTrigOnVolts) { cv_high[t] = true; Fire(t, v * 0.2f); }
      else if (cv_high[t] && v < kTrigOffVolts) cv_high[t] = false;
    }
    // TRS MIDI: note on -> trigger (note - 36), velocity / 127.
    uint8_t buf[32];
    const int n = uart_read_bytes(UART_NUM_1, buf, sizeof buf, 0);
    for (int k = 0; k < n; ++k) {
      const uint8_t b = buf[k];
      if (b >= 0xF8) continue;               // realtime bytes
      if (b & 0x80) { status = b; ndata = 0; continue; }
      if ((status & 0xF0) != 0x90) continue;
      data[ndata++] = b;
      if (ndata == 2) {
        ndata = 0;
        const int t = int(data[0]) - kMidiFirstNote;
        if (data[1] > 0 && t >= 0 && t < Patch::kNumTriggers) Fire(t, data[1] * (1.0f / 127.0f));
      }
    }
    vTaskDelay(pdMS_TO_TICKS(2));
  }
}

void AudioTask(void*) {
  static int32_t ibuf[kFrames * 2], obuf[kFrames * 2];
  float in_l[kFrames], in_r[kFrames];
  float out_buf[Patch::kNumAudioOut > 0 ? Patch::kNumAudioOut : 1][kFrames];
  const float* ins[2] = {in_l, in_r};
  float* outs[Patch::kNumAudioOut > 0 ? Patch::kNumAudioOut : 1];
  for (int c = 0; c < Patch::kNumAudioOut; ++c) outs[c] = out_buf[c];
  uint32_t seen[Patch::kNumTriggers > 0 ? Patch::kNumTriggers : 1] = {};
  const float in_scale = kFdFullScaleVolts / 2147483648.0f;
  const float out_scale = 2147483520.0f / kFdFullScaleVolts;
  while (true) {
    size_t got = 0, put = 0;
    i2s_channel_read(rx_chan, ibuf, sizeof ibuf, &got, portMAX_DELAY);
    for (int i = 0; i < kFrames; ++i) {
      in_l[i] = ibuf[2 * i] * in_scale;
      in_r[i] = ibuf[2 * i + 1] * in_scale;
    }
    for (int i = 0; i < Patch::kNumParams; ++i) if (kFdParamCv[i] >= 0) patch.setParam(i, param_value[i]);
    for (int k = 0; k < Patch::kNumCvIn; ++k) if (kFdCvIn[k] >= 0) patch.setCv(k, cv_volts[kFdCvIn[k]]);
    for (int t = 0; t < Patch::kNumTriggers; ++t) {
      const uint32_t s = trig_seq[t];
      if (s != seen[t]) { seen[t] = s; patch.trigger(t, trig_vel[t]); }
    }
    patch.process(ins, outs, kFrames);
    for (int i = 0; i < kFrames; ++i) {
      float l = Patch::kNumAudioOut > 0 ? out_buf[0][i] : 0.0f;
      float r = Patch::kNumAudioOut > 1 ? out_buf[1][i] : l;
      l = l > kFdFullScaleVolts ? kFdFullScaleVolts : (l < -kFdFullScaleVolts ? -kFdFullScaleVolts : l);
      r = r > kFdFullScaleVolts ? kFdFullScaleVolts : (r < -kFdFullScaleVolts ? -kFdFullScaleVolts : r);
      obuf[2 * i] = int32_t(l * out_scale);
      obuf[2 * i + 1] = int32_t(r * out_scale);
    }
    i2s_channel_write(tx_chan, obuf, sizeof obuf, &put, portMAX_DELAY);
  }
}

}  // namespace

extern "C" void app_main(void) {
  ESP_LOGI(kTag, "fd patch %s on AMYboard", FD_PATCH_TITLE);
  InitI2c();                   // the codec clocks must run before I2S starts
  InitI2s();
  patch.init(float(kSampleRate));
  for (int i = 0; i < Patch::kNumParams; ++i) param_value[i] = Patch::kParams[i].def;
  xTaskCreatePinnedToCore(AudioTask, "fd_audio", 8192, nullptr, configMAX_PRIORITIES - 1, nullptr, 1);
  xTaskCreatePinnedToCore(ControlTask, "fd_control", 4096, nullptr, 2, nullptr, 0);
}
