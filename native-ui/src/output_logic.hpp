#pragma once
// Pure output-target / mapping logic, unit-tested without Windows so
// CI can verify the choices that decide whether the extended screen
// gets a picture: which monitor is the output, and where a canvas
// layer lands on it.
#include <algorithm>
#include <cmath>
#include <vector>
#include "geometry.hpp"

namespace adou::out {

struct MonitorRect {
  int x = 0, y = 0, width = 0, height = 0;
  bool primary = false;
};

// Output goes to a non-primary (extended) monitor. With several,
// pick the largest; ties keep enumeration order. -1 = no extended
// monitor (only the main screen), caller must say so, not guess.
inline int chooseOutputMonitor(const std::vector<MonitorRect>& mons) {
  int best = -1;
  long long bestArea = -1;
  for (int i = 0; i < (int)mons.size(); ++i) {
    if (mons[i].primary) continue;
    long long area = (long long)mons[i].width * mons[i].height;
    if (area > bestArea) { bestArea = area; best = i; }
  }
  return best;
}

struct PixelRect { int x = 0, y = 0, width = 0, height = 0; };

// Map a canvas (stage) layer rect onto the output window: the stage
// fills the output exactly (screen mapping), layer keeps its
// relative position/size. Result is in output client pixels.
inline PixelRect mapLayerToOutput(const geo::Rect& layer,
                                  const geo::Rect& stage,
                                  int outW, int outH) {
  if (stage.width <= 0 || stage.height <= 0 || outW <= 0 || outH <= 0)
    return {};
  double sx = outW / stage.width, sy = outH / stage.height;
  PixelRect r;
  // Edges rounded once, size by subtraction: adjacent layers
  // share the identical output pixel line, no 1px gap row.
  r.x = (int)std::round((layer.x - stage.x) * sx);
  r.y = (int)std::round((layer.y - stage.y) * sy);
  int right = (int)std::round((layer.x + layer.width - stage.x) * sx);
  int bottom = (int)std::round((layer.y + layer.height - stage.y) * sy);
  r.width = std::max(1, right - r.x);
  r.height = std::max(1, bottom - r.y);
  return r;
}

}  // namespace adou::out
