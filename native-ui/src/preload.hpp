#pragma once
// Preload NEXT preset only (Zhang 2026-12-31 approved switch
// method): warm just the next preset's media files into the OS
// cache while the current one plays, so its loadfile/first frame
// does not wait on disk. Never decode all presets. Head =
// container header + first frames, tail = index (mp4 moov often
// at end). Hard caps: per file <=10MiB read, whole next preset
// <=64MiB read, discarded after reading (OS cache holds it, our
// process holds ~256KiB buffer).
#include <cstdint>
#include <vector>

namespace adou::preload {

// Next preset to warm: the one after the playing (or selected)
// preset, wrapping; -1 when there is nothing to preload.
inline int nextPresetIndex(int current, int count) {
  if (count <= 0) return -1;
  if (current < 0) return 0;
  return (current + 1) % count;
}

inline constexpr uint64_t kPerFileCap = 10ull * 1024 * 1024;
inline constexpr uint64_t kTotalCap = 64ull * 1024 * 1024;  // next preset only

struct Range { uint64_t off = 0, len = 0; };

// Ranges to read for one file given remaining total budget.
inline std::vector<Range> plan(uint64_t fileSize, uint64_t budgetLeft) {
  std::vector<Range> out;
  if (fileSize == 0 || budgetLeft == 0) return out;
  uint64_t cap = kPerFileCap < budgetLeft ? kPerFileCap : budgetLeft;
  if (fileSize <= cap) { out.push_back({0, fileSize}); return out; }
  uint64_t head = cap * 4 / 5;          // 8MiB of 10MiB
  uint64_t tail = cap - head;           // 2MiB index tail
  out.push_back({0, head});
  out.push_back({fileSize - tail, tail});
  return out;
}

inline uint64_t planBytes(const std::vector<Range>& r) {
  uint64_t n = 0;
  for (auto& x : r) n += x.len;
  return n;
}

}  // namespace adou::preload
