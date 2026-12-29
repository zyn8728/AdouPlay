#pragma once
// Screen-mapping placement math, ported in spirit from
// renderer/logic.js mpvPlacements: a layer rect on the actual stage
// is mapped into a screen's block on a display; the mpv child window
// is placed at the mapped rect, clipped by the display edge.
#include <algorithm>
#include <cmath>

namespace adou::geom {

struct Rect {
  double x = 0, y = 0, w = 0, h = 0;
  bool empty() const { return w <= 0 || h <= 0; }
};

inline Rect intersect(const Rect& a, const Rect& b) {
  double x = std::max(a.x, b.x);
  double y = std::max(a.y, b.y);
  double r = std::min(a.x + a.w, b.x + b.w);
  double bot = std::min(a.y + a.h, b.y + b.h);
  if (r <= x || bot <= y) return {};
  return {x, y, r - x, bot - y};
}

// Map `layer` (stage coords) through screen stage-rect -> display
// block rect. Returns display pixel rect, or empty if the layer does
// not touch this screen. Independent X/Y scale: left (display block)
// and right (stage) sizes are edited independently by design.
inline Rect mapLayerToDisplay(const Rect& layer, const Rect& screenStage,
                              const Rect& screenBlock) {
  if (layer.empty() || screenStage.empty() || screenBlock.empty())
    return {};
  Rect hit = intersect(layer, screenStage);
  if (hit.empty()) return {};
  double sx = screenBlock.w / screenStage.w;
  double sy = screenBlock.h / screenStage.h;
  return {screenBlock.x + (hit.x - screenStage.x) * sx,
          screenBlock.y + (hit.y - screenStage.y) * sy,
          hit.w * sx, hit.h * sy};
}

struct IntRect {
  int x = 0, y = 0, w = 0, h = 0;
  bool empty() const { return w <= 0 || h <= 0; }
};

inline IntRect roundRect(const Rect& r) {
  if (r.empty()) return {};
  int x = static_cast<int>(std::lround(r.x));
  int y = static_cast<int>(std::lround(r.y));
  int right = static_cast<int>(std::lround(r.x + r.w));
  int bottom = static_cast<int>(std::lround(r.y + r.h));
  return {x, y, std::max(0, right - x), std::max(0, bottom - y)};
}

}  // namespace adou::geom
