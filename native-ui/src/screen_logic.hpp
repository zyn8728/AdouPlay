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
  // Edges each rounded once, size by subtraction (Zhang
  // 2026-12-31 1px row): two output windows sharing an edge get
  // the identical pixel line, no uncovered row between them.
  long x = px + std::lround((map.x - plane.x) * sx);
  long y = py + std::lround((map.y - plane.y) * sy);
  long right = px + std::lround((map.x + map.width - plane.x) * sx);
  long bottom = py + std::lround((map.y + map.height - plane.y) * sy);
  return {x, y, std::max(1L, right - x), std::max(1L, bottom - y)};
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
// 33版 (Zhang: 已绑定选择不了): an already-bound GPU output is
// still selectable; picking it swaps bindings with its current
// holder instead of being blocked. Returns holder index or -1.
inline int bindingHolder(const long* boundKeys, int count, long key,
                         int selfIdx) {
  for (int i = 0; i < count; ++i)
    if (i != selfIdx && boundKeys[i] == key) return i;
  return -1;
}
// Added screen default size = a whole display (Zhang 33版:
// 添加屏幕默认 960x1080 半屏不对, 应跟显示器整屏 1920x1080):
// prefer first bound non-primary display, else first bound,
// else 1920x1080. Never half a display.
struct DispSize { int w = 0, h = 0; bool primary = false, bound = false; };
inline DispSize defaultScreenSize(const DispSize* ds, int count) {
  for (int pass = 0; pass < 2; ++pass)
    for (int i = 0; i < count; ++i)
      if (ds[i].bound && ds[i].w > 0 && ds[i].h > 0 &&
          (pass == 1 || !ds[i].primary))
        return ds[i];
  return {1920, 1080, false, false};
}
// 37版 (Zhang: 添加屏幕也跟着那个新添加的显示器走嘛, 屏幕
// 实际编辑画布也跟着走, 除非手动改): an added screen takes
// the whole size of the newly added / selected display (the
// caller feeds physW/physH, so a manually edited display size
// is what it follows, never overwritten back to the monitor
// resolution), and the right actual-layout green frame takes
// the same size. Existing screens are not touched. No valid
// selection -> the 33版 fallback above.
inline DispSize addedScreenSize(const DispSize* ds, int count,
                                int selIdx) {
  if (ds && selIdx >= 0 && selIdx < count && ds[selIdx].w > 0 &&
      ds[selIdx].h > 0)
    return ds[selIdx];
  return defaultScreenSize(ds, count);
}
// 38版 (Zhang真机37没改好: 显示器1/屏幕1 3840x1080, 新加的
// 显示器2蓝框1920, 添加屏幕2却3840溢出): root cause was the
// dialog resetting selDisplay=0 on open, so 37's "selected"
// display was display 1 again unless Zhang re-clicked display 2.
// An added screen follows the display Zhang actually picked
// (explicit click) or, failing that, the latest added display
// (lastAddedIdx, else the last/newest in the list) -- never the
// stale default selection. -1 when there is no display.
inline int addedScreenTargetIdx(int count, int selIdx,
                                bool selExplicit, int lastAddedIdx) {
  if (count <= 0) return -1;
  if (selExplicit && selIdx >= 0 && selIdx < count) return selIdx;
  if (lastAddedIdx >= 0 && lastAddedIdx < count) return lastAddedIdx;
  return count - 1;
}
// 36版 (Zhang: 新加显示器默认1920嘛, 选择那个显示器就跟着
// 那个显示器的分辨率走, 除非手动改): a newly added display
// defaults to a whole 1920x1080 frame; picking a GPU output
// makes the blue frame follow that monitor's resolution.
// Manual size edits stand until the user re-selects an output
// (selection is the only place that overwrites the size).
inline DispSize newDisplayDefaultSize() { return {1920, 1080, false, false}; }
inline DispSize sizeFollowingMonitor(int w, int h) {
  return (w > 0 && h > 0) ? DispSize{w, h, false, true}
                          : newDisplayDefaultSize();
}
// ＋添加显示器 picks an unbound extended display first (its
// whole resolution, e.g. 1920x1080), never the primary while an
// extended output is free; -1 = none free (add unbound default).
struct MonPick { bool primary = false, available = false; };
inline int pickDisplayToAdd(const MonPick* ms, int count) {
  for (int pass = 0; pass < 2; ++pass)
    for (int i = 0; i < count; ++i)
      if (ms[i].available && (pass == 1 || !ms[i].primary)) return i;
  return -1;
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

// 35版 (Zhang: 这个显示器绑定了主屏但他又不需要显示留着干嘛):
// launch auto-config adds extended displays only. The primary
// display never enters the 显示器 list / gets bound by default;
// adding it is manual (＋) only.
inline bool autoConfigureDisplay(bool primary) { return !primary; }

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

// 39版 (Zhang: 上面的输出是画布的输出, 显示器的输出就是
// 显示器的输出, 关了它就不显示, 就算画布开着也没用): two
// gates in series. Top 输出 = canvas output; the dot beside
// each 显示器 = that display's own output switch. A display
// shows only when BOTH are on; closing one display withdraws
// only its output window (back to desktop, never black cover),
// other displays keep playing.
inline bool displayOutputActive(bool canvasOutputOn,
                                bool displayOutputOn) {
  return canvasOutputOn && displayOutputOn;
}
// Pick which display a screen block outputs to: largest overlap
// among bound non-primary displays. With respectGate, displays
// whose own output switch is off are skipped (their window is
// withdrawn); without it, the caller can tell "overlaps a
// display but every one is gated off" (canvas output stays on,
// no window) from "overlaps nothing" (no output at all).
struct OutputCandidate {
  bool bound = false, primary = false, outputOn = true;
  double overlapArea = 0;
};
inline int pickOutputDisplay(const OutputCandidate* cands, int count,
                             bool respectGate) {
  int best = -1; double bestArea = 0;
  for (int i = 0; i < count; ++i) {
    const auto& c = cands[i];
    if (!c.bound || c.primary) continue;
    if (respectGate && !c.outputOn) continue;
    if (c.overlapArea > bestArea) { bestArea = c.overlapArea; best = i; }
  }
  return best;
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

// Chain (Zhang 2026-12-31, 29版): 素材黄框 -> 虚拟映射(这块
// 就是画布, 没有另外一个画布; 直接在虚拟映射上拖黄框编辑,
// 画布/画面不转、字正) -> 舞台屏幕绿框 -> 屏幕1绿框(实际
// 带载) -> 显示器蓝框. Layer rects and green stage frames live
// in ONE virtual-mapping plane; the green frame's footprint on
// that plane is the region edited/shown on the canvas. Display
// rotation is the present shader's job, downstream of red.
inline double canvasPlaneRotation(double /*stageRotationDeg*/) {
  return 0;
}
struct Pt { double x = 0, y = 0; };
inline Pt rotatePoint(Pt p, Pt centre, double rotationDeg) {
  double a = rotationDeg * 3.141592653589793 / 180.0;
  double c = std::cos(a), sn = std::sin(a);
  if (std::abs(c) < 1e-9) c = 0;
  if (std::abs(sn) < 1e-9) sn = 0;
  double dx = p.x - centre.x, dy = p.y - centre.y;
  return {centre.x + dx * c - dy * sn, centre.y + dx * sn + dy * c};
}
inline Pt unrotatePoint(Pt p, Pt centre, double rotationDeg) {
  return rotatePoint(p, centre, -rotationDeg);
}
// Axis-aligned bounds of a rect rotated about an arbitrary centre
// (canvas view fit / picture-child dest rect).
inline Rect rotatedBounds(const Rect& r, Pt centre, double rotationDeg) {
  Pt pts[4] = {{r.x, r.y}, {r.x + r.width, r.y},
               {r.x + r.width, r.y + r.height}, {r.x, r.y + r.height}};
  double x0 = 1e18, y0 = 1e18, x1 = -1e18, y1 = -1e18;
  for (auto q : pts) {
    Pt t = rotatePoint(q, centre, rotationDeg);
    x0 = std::min(x0, t.x); y0 = std::min(y0, t.y);
    x1 = std::max(x1, t.x); y1 = std::max(y1, t.y);
  }
  return {x0, y0, x1 - x0, y1 - y0};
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
// Green stage frame as it sits on the virtual-mapping canvas:
// the rotated footprint (90deg stage = portrait green frame,
// content inside edited upright on the same plane).
inline Rect virtualFrameRect(const Rect& stage, double rotationDeg) {
  return footprint(stage, rotationDeg);
}
// Inverse: dragging/resizing the green frame on the virtual
// canvas edits its footprint; recover the stored stage rect
// (same centre, unrotated size) for the given rotation.
inline Rect stageRectFromVirtualFrame(const Rect& fp,
                                      double rotationDeg) {
  double a = rotationDeg * 3.141592653589793 / 180.0;
  double c = std::abs(std::cos(a)), sn = std::abs(std::sin(a));
  double w, h;
  double denom = c * c - sn * sn;
  if (std::abs(denom) < 0.05) {  // ~45deg: footprint is square-ish
    w = h = std::max(16.0, (fp.width + fp.height) /
                               (2.0 * std::max(0.01, c + sn)));
  } else {
    w = (c * fp.width - sn * fp.height) / denom;
    h = (c * fp.height - sn * fp.width) / denom;
  }
  w = std::max(16.0, w); h = std::max(16.0, h);
  double cx = fp.x + fp.width / 2, cy = fp.y + fp.height / 2;
  return {cx - w / 2, cy - h / 2, w, h};
}
// Virtual-mapping canvas bounds = union of green footprints.
// This IS the main canvas extent (no separate canvas rect).
inline Rect virtualCanvasBounds(const Rect* stages,
                                const double* rotations, int count) {
  Rect u{0, 0, 0, 0};
  for (int i = 0; i < count; ++i)
    u = unionRect(u, virtualFrameRect(stages[i], rotations[i]));
  return (u.width > 0 && u.height > 0) ? u : Rect{0, 0, 1920, 1080};
}
}  // namespace adou::scr
