// Hermod backend of fd/samples.h: the firmware's sample library (hx_smp_*, hxp_abi.h). The catalog is
// /MLR_SAMPLES/<folder>/<file>.WAV on the SD card, streamed by the firmware around the playhead; this
// file only forwards. fd::SampleView and hx_smp_view_t have the same layout, so view() is a copy by
// the firmware straight into the caller's SampleView.
//
// The firmware has HX_SMP_VOICES (4) voices; the patch's voice numbers (kVoices = 8) above that are
// ignored (select does nothing, view reports "nothing bound").

#include <stddef.h>
#include <stdint.h>

extern "C" {
#include <hxp_abi.h>   // a C header: the hx_* services are C functions
}

#include "fd/samples.h"

namespace fd {
namespace samples {

static_assert(sizeof(SampleSpan) == sizeof(hx_smp_span_t), "SampleSpan = hx_smp_span_t");
static_assert(offsetof(SampleSpan, p) == offsetof(hx_smp_span_t, p) && offsetof(SampleSpan, first) == offsetof(hx_smp_span_t, first) &&
              offsetof(SampleSpan, n) == offsetof(hx_smp_span_t, n), "SampleSpan field order");
static_assert(sizeof(SampleView) == sizeof(hx_smp_view_t), "SampleView = hx_smp_view_t");
static_assert(offsetof(SampleView, span) == offsetof(hx_smp_view_t, span) && offsetof(SampleView, ring) == offsetof(hx_smp_view_t, ring) &&
              offsetof(SampleView, mask) == offsetof(hx_smp_view_t, mask) && offsetof(SampleView, lo) == offsetof(hx_smp_view_t, lo) &&
              offsetof(SampleView, hi) == offsetof(hx_smp_view_t, hi) && offsetof(SampleView, length) == offsetof(hx_smp_view_t, length) &&
              offsetof(SampleView, rate) == offsetof(hx_smp_view_t, rate) && offsetof(SampleView, gen) == offsetof(hx_smp_view_t, gen),
              "SampleView field order");

namespace {
bool Mine(int voice) { return voice >= 0 && voice < HX_SMP_VOICES; }
}

int folders() { return hx_smp_folders(); }
const char* folderName(int folder) { return hx_smp_folder_name(folder); }
int files(int folder) { return hx_smp_files(folder); }
const char* fileName(int folder, int file) { return hx_smp_file_name(folder, file); }

void select(int voice, int folder, int file) {
  if (Mine(voice)) hx_smp_select(voice, folder, file);
}
void cue(int voice, uint32_t frame, int dir) {
  if (Mine(voice)) hx_smp_cue(voice, frame, dir);
}
void loop(int voice, uint32_t lo, uint32_t hi, int dir) {
  if (Mine(voice)) hx_smp_loop(voice, lo, hi, dir);
}
void view(int voice, SampleView& v) {
  v = SampleView();
  if (Mine(voice)) hx_smp_view(voice, reinterpret_cast<hx_smp_view_t*>(&v));
}
void seek(int voice, uint32_t frame, int dir) {
  if (Mine(voice)) hx_smp_seek(voice, frame, dir);
}

}  // namespace samples
}  // namespace fd
