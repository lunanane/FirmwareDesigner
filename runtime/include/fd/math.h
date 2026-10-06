// Small maths helpers used by Code nodes (core.code). Each one has exactly
// the semantics of the corresponding math.* node (std::min / std::max /
// stmlib CONSTRAIN), so codifying a node chain does not change results.

#ifndef FD_MATH_H_
#define FD_MATH_H_

#include <math.h>

#include "fd/fd.h"

namespace fd {

FD_INLINE float min(float a, float b) { return b < a ? b : a; }
FD_INLINE float max(float a, float b) { return a < b ? b : a; }
FD_INLINE float clamp(float x, float lo, float hi) { return x < lo ? lo : (x > hi ? hi : x); }
FD_INLINE float rectify(float x) { return x < 0.0f ? 0.0f : x; }
FD_INLINE float xfade(float a, float b, float t) { return a + (b - a) * t; }

}  // namespace fd

#endif  // FD_MATH_H_
