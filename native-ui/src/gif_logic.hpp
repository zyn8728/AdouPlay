#pragma once
// Animated GIF timing (pure logic, unit-tested): frame delays in ms,
// one playthrough = sum of delays. Loop wraps; freeze holds last frame.
#include <cstddef>
#include <vector>
namespace adou::gif {
inline int totalMs(const std::vector<int>& delays) {
  int t = 0;
  for (int d : delays) t += d > 0 ? d : 100;
  return t;
}
inline int frameAt(const std::vector<int>& delays, long long elapsedMs,
                   bool loop) {
  if (delays.empty()) return 0;
  if (delays.size() == 1) return 0;
  int total = totalMs(delays);
  if (total <= 0) return 0;
  long long t = elapsedMs < 0 ? 0 : elapsedMs;
  if (loop) t %= total;
  else if (t >= total) return (int)delays.size() - 1;
  long long acc = 0;
  for (std::size_t i = 0; i < delays.size(); ++i) {
    acc += delays[i] > 0 ? delays[i] : 100;
    if (t < acc) return (int)i;
  }
  return (int)delays.size() - 1;
}
// End-action dwell for an animated GIF: one full playthrough.
// Static images keep their user dwell.
inline double effectiveDwellSec(bool animated, int totalMsValue,
                                double userDwellSec) {
  if (animated && totalMsValue > 0) return totalMsValue / 1000.0;
  return userDwellSec;
}
}  // namespace adou::gif
