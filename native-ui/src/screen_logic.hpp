// Screen-management pure logic (v0.20.13 model), unit-tested.
// 显示器: resolution read-only, 物理尺寸 = canvas size shown on it.
// 屏幕: mapRect on the display plane + stageRect on the actual
// stage, edited independently, neither follows the other.
#pragma once
#include <algorithm>
#include <cmath>
#include "geometry.hpp"

namespace adou::scr {
using geo::Rect;

inline Rect unionRect(const Rect& a, const Rect& b) {
  if (a.width <= 0 || a.height <= 0) return b;
  if (b.width <= 0 || b.height <= 0) return a;
  double x = std::min(a.x, b.x), y = std::min(a.y, b.y);
  double r = std::max(a.x + a.width, b.x + b.width);
  double bo = std::max(a.y + a.height, b.y + b.height);
  return {x, y, r - x, bo - y};
}

// Map-plane rect -> real display pixels. The display occupies
// planeRect (physical size) on the mapping plane; its real pixel
// rect is (px,py,pw,ph). A screen block over it scales by res/phys.
struct PixRect { long x, y, w, h; };
inline PixRect mapToDisplayPixels(const Rect& map, const Rect& plane,
                                  long px, long py, long pw, long ph) {
  double sx = plane.width > 0 ? (double)pw / plane.width : 1;
  double sy = plane.height > 0 ? (double)ph / plane.height : 1;
  long x = px + std::lround((map.x - plane.x) * sx);
  long y = py + std::lround((map.y - plane.y) * sy);
  long w = std::max(1L, std::lround(map.width * sx));
  long h = std::max(1L, std::lround(map.height * sy));
  return {x, y, w, h};
}

// After deleting display `deleted`, a screen bound to it becomes
// unmapped (-1); later indices shift down. Never points elsewhere.
inline int fixDisplayIdxAfterDelete(int idx, int deleted) {
  if (idx == deleted) return -1;
  if (idx > deleted) return idx - 1;
  return idx;
}

// Duplicate binding blocked: a GPU output (identified by its pixel
// rect origin+size key) may be bound to only one 显示器.
inline bool bindingAvailable(const long* boundKeys, int count, long key,
                             int selfIdx) {
  for (int i = 0; i < count; ++i)
    if (i != selfIdx && boundKeys[i] == key) return false;
  return true;
}
inline long outputKey(long x, long y, long w, long h) {
  return (long)(((long long)(x + 32768) << 42) ^ ((long long)(y + 32768) << 28) ^ ((long long)w << 14) ^ h);
}

// Rotated footprint (bounding box) of a stage rect, as the original
// shows in 实际舞台参数.
inline Rect footprint(const Rect& r, double rotationDeg) {
  double a = rotationDeg * 3.141592653589793 / 180.0;
  double c = std::abs(std::cos(a)), s = std::abs(std::sin(a));
  double w = r.width * c + r.height * s;
  double h = r.width * s + r.height * c;
  double cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  return {cx - w / 2, cy - h / 2, w, h};
}
}  // namespace adou::scr
