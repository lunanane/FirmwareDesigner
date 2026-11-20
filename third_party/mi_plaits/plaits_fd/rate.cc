// FD addition (not from upstream): definitions of the run-time sample-rate
// globals that plaits/dsp/dsp.h declares. See ATTRIBUTION.md.
#include "plaits/dsp/dsp.h"

namespace plaits {

float kSampleRate = 48000.0f;
float kCorrectedSampleRate = 47872.34f;
float a0 = (440.0f / 8.0f) / 47872.34f;

}  // namespace plaits
