// Screen-management pure logic (v0.20.13 model), unit-tested.
// 显示器: resolution read-only, 物理尺寸 = canvas size shown on it.
// 屏幕: mapRect on the display plane + stageRect on the actual
// stage, edited independently, neither follows the other.
#pragma once
#include <algorithm>
#include <cstddef>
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

// Intersection of two rects; empty (w/h<=0) when they do not overlap.
// A screen block that does not overlap any display must not output.
inline Rect intersectRect(const Rect& a, const Rect& b) {
  double x = std::max(a.x, b.x), y = std::max(a.y, b.y);
  double r = std::min(a.x + a.width, b.x + b.width);
  double bo = std::min(a.y + a.height, b.y + b.height);
  if (r <= x || bo <= y) return {x, y, 0, 0};
  return {x, y, r - x, bo - y};
}
// Portion of the stage shown for the part of mapRect overlapping a
// display: partial overlap outputs only the overlapping part.
inline Rect overlapStageSrc(const Rect& map, const Rect& inter,
                            const Rect& stage) {
  if (map.width <= 0 || map.height <= 0) return stage;
  return {stage.x + stage.width * (inter.x - map.x) / map.width,
          stage.y + stage.height * (inter.y - map.y) / map.height,
          stage.width * inter.width / map.width,
          stage.height * inter.height / map.height};
}
// Dim alpha for canvas outside the screen frame: 0=not dim,
// 50=half, 100=outside not shown.
inline int dimAlpha(int dim) {
  dim = std::max(0, std::min(100, dim));
  return dim * 255 / 100;
}

// Only the primary display frame is hidden in the mapping zone
// (Zhang 2026-12-30: 显示器框恢复蓝色框框，只是主屏幕不显示、
// 也不推荐使用); every other display frame shows, empty or not.
// The eye toggle can force the primary frame back on.
inline bool displayShownInMap(bool primary, bool visible,
                              bool forceShow) {
  if (!visible) return false;
  if (forceShow) return true;
  return !primary;
}
// Stage origin is always 0,0: shift every stage rect so the union
// starts at the origin, preserving relative layout. Fixes the
// -480 origin (stage dragged/loaded with a negative offset made
// canvas layers sit at negative X). Returns the shift applied;
// callers shift layers/preset items by the same amount.
struct Shift { double x = 0, y = 0; };
inline Shift stageOriginShift(const Rect* rects, int count) {
  Rect u{0, 0, 0, 0};
  for (int i = 0; i < count; ++i) u = unionRect(u, rects[i]);
  if (u.width <= 0 || u.height <= 0) return {};
  return {-u.x, -u.y};
}

// Preset thumbnail capture is usable only if it is not (nearly) all
// black: a black grab means PrintWindow missed the video surface,
// keep the minimap instead of showing a black slot.
inline bool thumbUsable(const unsigned char* bgra, int w, int h) {
  if (!bgra || w <= 0 || h <= 0) return false;
  long lit = 0, total = 0;
  for (int y = 0; y < h; y += 4)
    for (int x = 0; x < w; x += 4) {
      const unsigned char* px = bgra + ((std::size_t)y * w + x) * 4;
      if (px[0] > 12 || px[1] > 12 || px[2] > 12) ++lit;
      ++total;
    }
  return total > 0 && lit * 200 > total;  // >0.5% lit
}

// Stage view: the stage window must contain material that extends
// beyond the stage screen frame, otherwise that part is clipped out
// of the stage composition and the canvas outside-frame strips have
// no picture to mirror (Zhang 2026-12-30: 超过舞台框变暗不是变没了,
// default 50 made the overflow vanish). View = stage union layers.
inline Rect stageViewRect(const Rect& stage, const Rect* rects,
                          int count) {
  Rect v = stage;
  for (int i = 0; i < count; ++i) v = unionRect(v, rects[i]);
  return v;
}
// Outside-frame dim: slider 0 = not dim (full opacity), 50 = half
// dim but clearly visible, 100 = outside part not shown.
inline int dimOpacity(int dim) { return 255 - dimAlpha(dim); }

// Rotated output picture: stage portion rotated clockwise by
// rotationDeg into the output window. Normalized coords: p in
// [-.5,.5]^2 over the source portion (x right, y down), q over the
// output. q = R(p) / extent, extent = |cos|+|sin| keeps the whole
// picture visible at arbitrary angles (black corners), exact fill
// at 0/90/180/270. Inverse maps an output point back to source UV.
struct RotUv { double u, v; bool inside; };
inline double rotExtent(double rotationDeg) {
  double a = rotationDeg * 3.141592653589793 / 180.0;
  return std::abs(std::cos(a)) + std::abs(std::sin(a));
}
inline RotUv rotatedSrcUv(double qx, double qy, double rotationDeg) {
  double a = rotationDeg * 3.141592653589793 / 180.0;
  double c = std::cos(a), s = std::sin(a);
  // Snap cardinal angles exact: cos/sin of 90/180/270 leave ~1e-16
  // residue that can push edge points just outside [-.5,.5] under
  // some compilers' constant folding (CI selftest failure).
  auto snap = [](double v) {
    if (std::abs(v) < 1e-9) return 0.0;
    if (std::abs(v - 1) < 1e-9) return 1.0;
    if (std::abs(v + 1) < 1e-9) return -1.0;
    return v;
  };
  c = snap(c); s = snap(s);
  double e = std::abs(c) + std::abs(s);
  double x = qx * e, y = qy * e;
  // inverse of clockwise R: p = (c*x + s*y, -s*x + c*y)
  double px = c * x + s * y, py = -s * x + c * y;
  const double eps = 1e-9;
  RotUv r{px + 0.5, py + 0.5,
          px >= -0.5 - eps && px <= 0.5 + eps && py >= -0.5 - eps &&
              py <= 0.5 + eps};
  return r;
}
inline bool rotationActive(double rotationDeg) {
  double r = std::fmod(std::abs(rotationDeg), 360.0);
  return r > 0.01 && r < 359.99;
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
