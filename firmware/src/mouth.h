// Picks a mouth shape from speech audio. Plain C++, so firmware/tools/mouth.cpp can check it on a computer.
#pragma once
#include <math.h>
#include <stddef.h>
#include <stdint.h>

enum class Mouth : uint8_t { Closed, Ah, Ee, Oh, Oo, Teeth };

struct MouthShape { Mouth mouth; float open; };  // open: 0 to 1, from loudness.

constexpr size_t MOUTH_WINDOW = 640;  // 40 ms at 16 kHz

inline float bandEnergy(const int16_t* s, size_t n, float centre, float width) {
  // Second-order band-pass, as in the RBJ audio cookbook.
  const float w = 2 * (float)M_PI * centre / 16000, alpha = sinf(w) * width / (2 * centre), a0 = 1 + alpha;
  const float b = alpha / a0, a1 = -2 * cosf(w) / a0, a2 = (1 - alpha) / a0;
  float x1 = 0, x2 = 0, y1 = 0, y2 = 0, sum = 0;
  for (size_t i = 0; i < n; i++) {
    const float x = s[i], y = b * (x - x2) - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    sum += y * y;
  }
  return sum / n;
}

// Vowels differ in their first two resonances: a high first one opens the jaw (ah), a high second one
// spreads the lips (ee), and two low ones round them (oh, oo).
inline MouthShape mouthShape(const int16_t* s, size_t n) {
  float sum = 0;
  int crossings = 0;
  for (size_t i = 0; i < n; i++) {
    sum += (float)s[i] * s[i];
    if (i && (s[i] < 0) != (s[i - 1] < 0)) crossings++;
  }
  const float loud = n ? sqrtf(sum / n) : 0;
  if (loud < 350) return {Mouth::Closed, 0};
  const float open = fminf(1, loud / 7000);
  if (crossings > (int)n / 4) return {Mouth::Teeth, open};
  const float low = bandEnergy(s, n, 350, 300), mid = bandEnergy(s, n, 850, 450), high = bandEnergy(s, n, 2400, 1000);
  if (mid > low * 1.1f) return {Mouth::Ah, open};
  if (high > mid * 0.13f && high > low * 0.008f) return {Mouth::Ee, open};
  return {mid > low * 0.12f ? Mouth::Oh : Mouth::Oo, open};
}
