#pragma once
// AdouPlay native-ui prototype: layer geometry ported 1:1 from the
// current Electron renderer (renderer/logic.js) so interaction rules
// stay identical to v0.20.13:
//  - dragLayerRect: move / resize-nw|n|ne|w|e|sw|s|se, min size 20,
//    pulling one edge leaves the opposite edge fixed.
//  - snapLayerRect: edge-to-edge and edge-to-centre snapping,
//    threshold 12 canvas units, returns guide lines for drawing.
//  - rectForNewMedia: drop inside a screen frame fills that screen;
//    drop outside lands centred on the mouse point (never jumps into
//    an existing frame); no point (menu add) fills the main frame.
#include <algorithm>
#include <cmath>
#include <string>
#include <vector>

namespace adou::geo {

struct Rect {
  double x = 0, y = 0, width = 0, height = 0;
};

inline Rect dragLayerRect(const Rect& o, const std::string& mode, double dx,
                          double dy) {
  if (mode == "move") {
    return {std::round(o.x + dx), std::round(o.y + dy), o.width, o.height};
  }
  std::string corner = mode;
  const std::string prefix = "resize-";
  if (corner.rfind(prefix, 0) == 0) corner = corner.substr(prefix.size());
  double x = o.x, y = o.y, w = o.width, h = o.height;
  const bool hasE = corner.find('e') != std::string::npos;
  const bool hasS = corner.find('s') != std::string::npos;
  const bool hasW = corner.find('w') != std::string::npos;
  const bool hasN = corner.find('n') != std::string::npos;
  if (hasE) w = o.width + dx;
  if (hasS) h = o.height + dy;
  if (hasW) { x = o.x + dx; w = o.width - dx; }
  if (hasN) { y = o.y + dy; h = o.height - dy; }
  w = std::max(20.0, std::round(w));
  h = std::max(20.0, std::round(h));
  return {std::round(hasW ? o.x + o.width - w : x),
          std::round(hasN ? o.y + o.height - h : y), w, h};
}

struct SnapResult {
  Rect rect;
  bool hasGuideX = false, hasGuideY = false;
  double guideX = 0, guideY = 0;
};

inline SnapResult snapLayerRect(const Rect& rect, const std::string& mode,
                                const std::vector<Rect>& others,
                                const std::vector<Rect>& guides,
                                double threshold = 12) {
  SnapResult out;
  out.rect = rect;
  std::vector<Rect> refs;
  for (const auto& r : others)
    if (r.width > 0 && r.height > 0) refs.push_back(r);
  for (const auto& r : guides)
    if (r.width > 0 && r.height > 0) refs.push_back(r);

  struct Cand { double delta, guide; };
  auto bestSnap = [&](const std::vector<Cand>& cs, Cand& best) {
    bool found = false;
    for (const auto& c : cs) {
      if (std::abs(c.delta) <= threshold &&
          (!found || std::abs(c.delta) < std::abs(best.delta))) {
        best = c;
        found = true;
      }
    }
    return found;
  };

  if (mode == "move") {
    std::vector<Cand> cx, cy;
    for (const auto& r : refs) {
      for (double line : {r.x, r.x + r.width / 2, r.x + r.width}) {
        cx.push_back({line - out.rect.x, line});
        cx.push_back({line - (out.rect.x + out.rect.width / 2), line});
        cx.push_back({line - (out.rect.x + out.rect.width), line});
      }
      for (double line : {r.y, r.y + r.height / 2, r.y + r.height}) {
        cy.push_back({line - out.rect.y, line});
        cy.push_back({line - (out.rect.y + out.rect.height / 2), line});
        cy.push_back({line - (out.rect.y + out.rect.height), line});
      }
    }
    Cand bx{}, by{};
    if (bestSnap(cx, bx)) {
      out.rect.x = std::round(out.rect.x + bx.delta);
      out.hasGuideX = true;
      out.guideX = bx.guide;
    }
    if (bestSnap(cy, by)) {
      out.rect.y = std::round(out.rect.y + by.delta);
      out.hasGuideY = true;
      out.guideY = by.guide;
    }
    return out;
  }

  std::string corner = mode;
  const std::string prefix = "resize-";
  if (corner.rfind(prefix, 0) == 0) corner = corner.substr(prefix.size());
  std::vector<double> xLines, yLines;
  for (const auto& r : refs) {
    xLines.push_back(r.x);
    xLines.push_back(r.x + r.width / 2);
    xLines.push_back(r.x + r.width);
    yLines.push_back(r.y);
    yLines.push_back(r.y + r.height / 2);
    yLines.push_back(r.y + r.height);
  }
  const bool hasE = corner.find('e') != std::string::npos;
  const bool hasW = corner.find('w') != std::string::npos;
  const bool hasS = corner.find('s') != std::string::npos;
  const bool hasN = corner.find('n') != std::string::npos;
  if (hasE || hasW) {
    double edgeX = hasE ? out.rect.x + out.rect.width : out.rect.x;
    std::vector<Cand> cs;
    for (double line : xLines) cs.push_back({line - edgeX, line});
    Cand sx{};
    if (bestSnap(cs, sx)) {
      if (hasE) {
        out.rect.width = std::max(20.0, std::round(out.rect.width + sx.delta));
      } else {
        out.rect.x = std::round(out.rect.x + sx.delta);
        out.rect.width = std::max(20.0, std::round(out.rect.width - sx.delta));
      }
      out.hasGuideX = true;
      out.guideX = sx.guide;
    }
  }
  if (hasS || hasN) {
    double edgeY = hasS ? out.rect.y + out.rect.height : out.rect.y;
    std::vector<Cand> cs;
    for (double line : yLines) cs.push_back({line - edgeY, line});
    Cand sy{};
    if (bestSnap(cs, sy)) {
      if (hasS) {
        out.rect.height = std::max(20.0, std::round(out.rect.height + sy.delta));
      } else {
        out.rect.y = std::round(out.rect.y + sy.delta);
        out.rect.height = std::max(20.0, std::round(out.rect.height - sy.delta));
      }
      out.hasGuideY = true;
      out.guideY = sy.guide;
    }
  }
  return out;
}

struct DropResult {
  Rect rect;
  std::string snapped;  // screen | point | frame | canvas
};

// canvas: stage size; screens: screen frame rects on canvas;
// layers: existing visual layer rects; hasPoint/point: drop point in
// canvas coordinates.
inline DropResult rectForNewMedia(const Rect& canvas,
                                  const std::vector<Rect>& screens,
                                  const std::vector<Rect>& layers,
                                  bool hasPoint, double px, double py) {
  if (hasPoint && !screens.empty()) {
    bool hit = false;
    Rect hitRect;
    for (const auto& r : screens) {
      if (px >= r.x && px <= r.x + r.width && py >= r.y &&
          py <= r.y + r.height) {
        hit = true;
        hitRect = r;
      }
    }
    if (hit) {
      return {{std::round(hitRect.x), std::round(hitRect.y),
               std::round(hitRect.width), std::round(hitRect.height)},
              "screen"};
    }
  }
  if (hasPoint) {
    double pw = std::min(960.0, std::max(320.0, canvas.width * 0.5));
    double ph = std::round(pw * 9 / 16);
    return {{std::round(px - pw / 2), std::round(py - ph / 2),
             std::round(pw), ph},
            "point"};
  }
  if (!layers.empty()) {
    Rect f = *std::max_element(layers.begin(), layers.end(),
                               [](const Rect& a, const Rect& b) {
                                 return a.width * a.height < b.width * b.height;
                               });
    return {{std::round(f.x), std::round(f.y), std::round(f.width),
             std::round(f.height)},
            "frame"};
  }
  if (screens.size() == 1 && screens[0].width > 0) {
    const Rect& r = screens[0];
    return {{std::round(r.x), std::round(r.y), std::round(r.width),
             std::round(r.height)},
            "screen"};
  }
  return {{0, 0, canvas.width, canvas.height}, "canvas"};
}

}  // namespace adou::geo
