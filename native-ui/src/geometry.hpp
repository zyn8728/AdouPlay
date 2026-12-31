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

// Pixel-edge rect (Zhang 2026-12-31: 素材紧贴像素边边, two frames
// left a 1px black row): round each EDGE once and derive size by
// subtraction, so a shared edge is one identical number on both
// frames instead of position and size rounding separately.
inline Rect pixelRect(const Rect& r) {
  double x = std::round(r.x), y = std::round(r.y);
  double right = std::round(r.x + r.width);
  double bottom = std::round(r.y + r.height);
  return {x, y, right - x, bottom - y};
}
// 保持比例: derived height rounded to a whole pixel edge, never
// fractional (fractional height = bottom edge between pixels).
inline double keepRatioHeight(double width, double origW, double origH) {
  if (origW <= 0) return std::round(origH);
  return std::max(20.0, std::round(width * origH / origW));
}
// Frame line sits INSIDE the material picture edge by 1 client
// pixel (Zhang 2026-12-31: 图层跟图层框一样, 框压在边边里面):
// layer and frame are the same rect; only the drawn line is
// inset, so two abutting pictures meet with no gap and the line
// never covers the seam. Corners move toward the centroid by
// sqrt(2)px, which insets every edge of a rectangle by 1px
// (axis-aligned or rotated alike).
struct PtD { double x = 0, y = 0; };
// Along the corner angle bisector (unit vectors to both
// neighbours), so every edge insets by exactly insetPx even
// for a non-square frame, rotated or not.
inline PtD insetFrameCorner(PtD corner, PtD prev, PtD next,
                            double insetPx = 1.0) {
  auto unit = [](PtD a, PtD b) {
    double dx = b.x - a.x, dy = b.y - a.y;
    double len = std::sqrt(dx * dx + dy * dy);
    return len > 0 ? PtD{dx / len, dy / len} : PtD{0, 0};
  };
  PtD u = unit(corner, prev), v = unit(corner, next);
  double bx = u.x + v.x, by = u.y + v.y;
  double bl = std::sqrt(bx * bx + by * by);
  if (bl <= 0) return corner;
  double d = insetPx * 1.4142135623730951;
  return {corner.x + bx / bl * d, corner.y + by / bl * d};
}
inline bool isPixelRect(const Rect& r) {
  auto whole = [](double v) { return v == std::round(v); };
  return whole(r.x) && whole(r.y) && whole(r.width) && whole(r.height);
}

// Hit mode for a layer frame in client pixels: dragging the
// middle moves, only the edge/corner band resizes. Edge band
// shrinks for small frames so the middle always moves.
inline std::string layerHitMode(double left, double top, double right,
                                double bottom, double px, double py,
                                bool selected = true) {
  // Unselected layer: grabbing anywhere (incl. edge) selects and
  // MOVES; resize handles only exist on the selected layer
  // (Zhang 17版: 拖动图层还是放大缩小，我要的是移动).
  if (!selected) {
    return (px >= left && px <= right && py >= top && py <= bottom)
               ? "move" : "";
  }
  double e = 7;
  e = std::min(e, std::max(2.0, (right - left) / 4));
  e = std::min(e, std::max(2.0, (bottom - top) / 4));
  if (px < left - e || px > right + e || py < top - e || py > bottom + e)
    return "";
  bool w = std::abs(px - left) <= e, ee = std::abs(px - right) <= e;
  bool n = std::abs(py - top) <= e, ss = std::abs(py - bottom) <= e;
  if (n && w) return "resize-nw";
  if (n && ee) return "resize-ne";
  if (ss && w) return "resize-sw";
  if (ss && ee) return "resize-se";
  if (w) return "resize-w";
  if (ee) return "resize-e";
  if (n) return "resize-n";
  if (ss) return "resize-s";
  if (px > left && px < right && py > top && py < bottom) return "move";
  return "";
}

inline Rect dragLayerRect(const Rect& o, const std::string& mode, double dx,
                          double dy);
// 32版: 图层转黄框跟着转. The picture quad rotates about the
// layer centre in the shader, so the yellow frame, its handles
// and hit-testing must use the same rotated corners — drawing
// the unrotated rect left a portrait frame around a landscape
// picture at 90deg (Zhang photo). Corners in TL,TR,BR,BL order
// of the unrotated rect, rotated clockwise about its centre.
inline void rotatedLayerCorners(const Rect& r, double rotationDeg,
                                PtD pts[4]) {
  double a = rotationDeg * 3.141592653589793 / 180.0;
  double c = std::cos(a), s = std::sin(a);
  if (std::abs(c) < 1e-9) c = 0;
  if (std::abs(s) < 1e-9) s = 0;
  double cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  PtD raw[4] = {{r.x, r.y}, {r.x + r.width, r.y},
                {r.x + r.width, r.y + r.height}, {r.x, r.y + r.height}};
  for (int i = 0; i < 4; ++i) {
    double dx = raw[i].x - cx, dy = raw[i].y - cy;
    pts[i] = {cx + dx * c - dy * s, cy + dx * s + dy * c};
  }
}
// Axis-aligned footprint of the rotated layer (snap guides,
// stage view union): 1080x1920 at 90deg occupies 1920x1080.
inline Rect rotatedLayerFootprint(const Rect& r, double rotationDeg) {
  PtD pts[4];
  rotatedLayerCorners(r, rotationDeg, pts);
  double x0 = pts[0].x, y0 = pts[0].y, x1 = pts[0].x, y1 = pts[0].y;
  for (auto q : pts) {
    x0 = std::min(x0, q.x); y0 = std::min(y0, q.y);
    x1 = std::max(x1, q.x); y1 = std::max(y1, q.y);
  }
  return {x0, y0, x1 - x0, y1 - y0};
}
// Hit-test the frame as drawn: inverse-rotate the point about
// the layer centre into unrotated rect space, then the usual
// middle-moves / edge-resizes rule. px,py in canvas units;
// edgeBand in canvas units (caller divides client px by scale).
inline std::string rotatedLayerHitMode(const Rect& r,
                                       double rotationDeg, double px,
                                       double py, bool selected,
                                       double edgeBand) {
  double a = -rotationDeg * 3.141592653589793 / 180.0;
  double c = std::cos(a), s = std::sin(a);
  double cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  double dx = px - cx, dy = py - cy;
  double lx = cx + dx * c - dy * s, ly = cy + dx * s + dy * c;
  if (!selected)
    return (lx >= r.x && lx <= r.x + r.width && ly >= r.y &&
            ly <= r.y + r.height) ? "move" : "";
  double e = std::min(edgeBand,
                      std::max(2.0, std::min(r.width, r.height) / 4));
  if (lx < r.x - e || lx > r.x + r.width + e || ly < r.y - e ||
      ly > r.y + r.height + e)
    return "";
  bool w = std::abs(lx - r.x) <= e, ee = std::abs(lx - r.x - r.width) <= e;
  bool n = std::abs(ly - r.y) <= e, ss = std::abs(ly - r.y - r.height) <= e;
  if (n && w) return "resize-nw";
  if (n && ee) return "resize-ne";
  if (ss && w) return "resize-sw";
  if (ss && ee) return "resize-se";
  if (w) return "resize-w";
  if (ee) return "resize-e";
  if (n) return "resize-n";
  if (ss) return "resize-s";
  if (lx > r.x && lx < r.x + r.width && ly > r.y &&
      ly < r.y + r.height)
    return "move";
  return "";
}
// Drag a rotated layer: move follows the canvas delta; resize
// follows the layer's own axes and keeps the opposite rotated
// edge fixed in canvas space (centre shifts along the rotated
// axis by half the size change).
inline Rect dragRotatedLayerRect(const Rect& o, const std::string& mode,
                                 double dx, double dy,
                                 double rotationDeg) {
  if (mode == "move" || std::abs(std::fmod(rotationDeg, 360.0)) < 0.01)
    return dragLayerRect(o, mode, dx, dy);
  std::string corner = mode;
  const std::string prefix = "resize-";
  if (corner.rfind(prefix, 0) == 0) corner = corner.substr(prefix.size());
  const bool hasE = corner.find('e') != std::string::npos;
  const bool hasS = corner.find('s') != std::string::npos;
  const bool hasW = corner.find('w') != std::string::npos;
  const bool hasN = corner.find('n') != std::string::npos;
  double a = rotationDeg * 3.141592653589793 / 180.0;
  double c = std::cos(a), s = std::sin(a);
  // Canvas delta in layer-local axes.
  double ldx = dx * c + dy * s, ldy = -dx * s + dy * c;
  double w = o.width, h = o.height;
  double shiftLocalX = 0, shiftLocalY = 0;
  if (hasE) { w += ldx; shiftLocalX += ldx / 2; }
  if (hasW) { w -= ldx; shiftLocalX += ldx / 2; }
  if (hasS) { h += ldy; shiftLocalY += ldy / 2; }
  if (hasN) { h -= ldy; shiftLocalY += ldy / 2; }
  if (w < 20) {  // clamp: pull the dragged edge back, centre follows
    double fix = 20 - w;
    shiftLocalX += (hasW && !hasE) ? -fix / 2 : fix / 2;
    if (!hasE && !hasW) shiftLocalX = 0;
    w = 20;
  }
  if (h < 20) {
    double fix = 20 - h;
    shiftLocalY += (hasN && !hasS) ? -fix / 2 : fix / 2;
    if (!hasS && !hasN) shiftLocalY = 0;
    h = 20;
  }
  double cx = o.x + o.width / 2 + shiftLocalX * c - shiftLocalY * s;
  double cy = o.y + o.height / 2 + shiftLocalX * s + shiftLocalY * c;
  // Cardinal angles keep whole-pixel edges (no 1px seam).
  double norm = std::fmod(std::abs(rotationDeg), 90.0);
  Rect out{cx - w / 2, cy - h / 2, w, h};
  if (norm < 0.01 || norm > 89.99) out = pixelRect(out);
  return out;
}

inline Rect dragLayerRect(const Rect& o, const std::string& mode, double dx,
                          double dy) {
  if (mode == "move") {
    // Edges rounded once: size follows the moved edges, so the
    // frame stays on pixel edges with no fractional bottom/right.
    return pixelRect({o.x + dx, o.y + dy, o.width, o.height});
  }
  std::string corner = mode;
  const std::string prefix = "resize-";
  if (corner.rfind(prefix, 0) == 0) corner = corner.substr(prefix.size());
  const bool hasE = corner.find('e') != std::string::npos;
  const bool hasS = corner.find('s') != std::string::npos;
  const bool hasW = corner.find('w') != std::string::npos;
  const bool hasN = corner.find('n') != std::string::npos;
  // Work in edges: the fixed opposite edge is the original pixel
  // edge exactly; the dragged edge rounds once; size = edge diff.
  double left = std::round(o.x), right = std::round(o.x + o.width);
  double top = std::round(o.y), bottom = std::round(o.y + o.height);
  if (hasE) right = std::round(o.x + o.width + dx);
  if (hasW) left = std::round(o.x + dx);
  if (hasS) bottom = std::round(o.y + o.height + dy);
  if (hasN) top = std::round(o.y + dy);
  if (right - left < 20) {
    if (hasW && !hasE) left = right - 20; else right = left + 20;
  }
  if (bottom - top < 20) {
    if (hasN && !hasS) top = bottom - 20; else bottom = top + 20;
  }
  return {left, top, right - left, bottom - top};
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
  // Every frame on pixel edges first (canvas layers, screen /
  // mapping / stage / display boxes alike): guide lines are then
  // exact pixel edges and a snapped shared edge is set directly
  // equal to the line, never re-rounded from a delta (that second
  // rounding left the 1px black row between two frames).
  out.rect = pixelRect(rect);
  std::vector<Rect> refs;
  for (const auto& r : others)
    if (r.width > 0 && r.height > 0) refs.push_back(pixelRect(r));
  for (const auto& r : guides)
    if (r.width > 0 && r.height > 0) refs.push_back(pixelRect(r));

  struct Cand { double delta, guide, anchor; };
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
        cx.push_back({line - out.rect.x, line, 0});
        cx.push_back({line - (out.rect.x + out.rect.width / 2), line,
                      out.rect.width / 2});
        cx.push_back({line - (out.rect.x + out.rect.width), line,
                      out.rect.width});
      }
      for (double line : {r.y, r.y + r.height / 2, r.y + r.height}) {
        cy.push_back({line - out.rect.y, line, 0});
        cy.push_back({line - (out.rect.y + out.rect.height / 2), line,
                      out.rect.height / 2});
        cy.push_back({line - (out.rect.y + out.rect.height), line,
                      out.rect.height});
      }
    }
    Cand bx{}, by{};
    if (bestSnap(cx, bx)) {
      // Direct equality: snapped edge/centre == guide line. Edge
      // anchors land on a whole pixel; a centre anchor between
      // opposite-parity widths can land on .5, rounded once to
      // the nearest pixel edge (centre off by at most half px).
      out.rect.x = std::round(bx.guide - bx.anchor);
      out.hasGuideX = true;
      out.guideX = bx.guide;
    }
    if (bestSnap(cy, by)) {
      out.rect.y = std::round(by.guide - by.anchor);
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
    for (double line : xLines) {
      // Reject a snap that would shrink below min size instead
      // of clamping after, which would break the shared edge.
      double w = hasE ? line - out.rect.x
                      : out.rect.x + out.rect.width - line;
      if (w >= 20) cs.push_back({line - edgeX, line, 0});
    }
    Cand sx{};
    if (bestSnap(cs, sx)) {
      if (hasE) {
        out.rect.width = sx.guide - out.rect.x;  // right == guide
      } else {
        double right = out.rect.x + out.rect.width;  // fixed edge
        out.rect.x = sx.guide;                       // left == guide
        out.rect.width = right - sx.guide;
      }
      out.hasGuideX = true;
      out.guideX = sx.guide;
    }
  }
  if (hasS || hasN) {
    double edgeY = hasS ? out.rect.y + out.rect.height : out.rect.y;
    std::vector<Cand> cs;
    for (double line : yLines) {
      double h = hasS ? line - out.rect.y
                      : out.rect.y + out.rect.height - line;
      if (h >= 20) cs.push_back({line - edgeY, line, 0});
    }
    Cand sy{};
    if (bestSnap(cs, sy)) {
      if (hasS) {
        out.rect.height = sy.guide - out.rect.y;  // bottom == guide
      } else {
        double bottom = out.rect.y + out.rect.height;  // fixed edge
        out.rect.y = sy.guide;                         // top == guide
        out.rect.height = bottom - sy.guide;
      }
      out.hasGuideY = true;
      out.guideY = sy.guide;
    }
  }
  // A centre guide can be .5; the dragged edge then sits on the
  // nearest pixel edge, opposite edge untouched.
  out.rect = pixelRect(out.rect);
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
      return {pixelRect(hitRect), "screen"};
    }
  }
  if (hasPoint) {
    double pw = std::min(960.0, std::max(320.0, canvas.width * 0.5));
    double ph = std::round(pw * 9 / 16);
    return {pixelRect({px - pw / 2, py - ph / 2, pw, ph}), "point"};
  }
  if (!layers.empty()) {
    Rect f = *std::max_element(layers.begin(), layers.end(),
                               [](const Rect& a, const Rect& b) {
                                 return a.width * a.height < b.width * b.height;
                               });
    return {pixelRect(f), "frame"};
  }
  if (screens.size() == 1 && screens[0].width > 0) {
    const Rect& r = screens[0];
    return {pixelRect(r), "screen"};
  }
  return {pixelRect({0, 0, canvas.width, canvas.height}), "canvas"};
}

// Canvas origin at top-left (Zhang 2026-12-30): logical 0,0 sits at the
// canvas picture area's top-left (+margin); screen frame at 0,0 aligns
// there. No centring. Returns client offset for toClient().
struct CanvasOrigin { double ox, oy; };
inline CanvasOrigin canvasOrigin(double picLeft, double picTop,
                                 double viewX, double viewY, double scale,
                                 double panX, double panY) {
  return {picLeft + 8 - viewX * scale + panX,
          picTop + 8 - viewY * scale + panY};
}


// Preset grid columns from the slots AREA width (not its right
// edge: layout modes move the area, right-edge math overcounted).
inline int presetGridCols(double areaLeft, double areaRight,
                          double slotW) {
  double w = slotW + 10;
  int cols = (int)((areaRight - areaLeft - 24 + 10) / w);
  return std::max(1, cols);
}
// Insert gap for a drag point, clamped to the grid: overshooting
// left/top = front (0), right/bottom = end (count), any row.
// Pointer in a slot's right half inserts after that slot.
inline int presetInsertIndex(double px, double py, double areaLeft,
                             double areaTop, int cols, double slotW,
                             double slotH, double scroll, int count) {
  if (count <= 0) return 0;
  cols = std::max(1, cols);
  double x = px - areaLeft - 12, y = py - areaTop - 6 + scroll;
  int col = (int)std::floor(x / (slotW + 10));
  int row = (int)std::floor(y / (slotH + 10));
  col = std::max(0, std::min(cols - 1, col));
  row = std::max(0, row);
  int idx = row * cols + col;
  if (idx >= count) return count;
  double slotLeft = areaLeft + 12 + col * (slotW + 10);
  if (px > slotLeft + slotW / 2) ++idx;
  // Dragging past the last slot's right/bottom edge = end.
  if (px > areaLeft + 12 + cols * (slotW + 10)) return count;
  return std::max(0, std::min(count, idx));
}

// Preset drag reorder (Zhang 2026-12-31): order = preset identities
// in saved order, visible = indices into order shown in the current
// group, srcVis/insertVis = positions within visible (insertVis is
// the gap before that visible slot, == visible.size() means end).
// Returns the moved preset's new index in order, or -1 if no move.
inline int reorderPresets(std::vector<int>& order,
                          const std::vector<int>& visible,
                          int srcVis, int insertVis) {
  int n = (int)visible.size();
  if (srcVis < 0 || srcVis >= n) return -1;
  if (insertVis < 0) insertVis = 0;
  if (insertVis > n) insertVis = n;
  if (insertVis == srcVis || insertVis == srcVis + 1) return -1;
  int srcGlobal = visible[srcVis];
  int moved = order[srcGlobal];
  order.erase(order.begin() + srcGlobal);
  int destVis = insertVis > srcVis ? insertVis - 1 : insertVis;
  // Recompute visible globals after removal.
  std::vector<int> vis2;
  for (int v : visible) {
    if (v == srcGlobal) continue;
    vis2.push_back(v > srcGlobal ? v - 1 : v);
  }
  int destGlobal;
  if (destVis >= (int)vis2.size())
    destGlobal = vis2.empty() ? (int)order.size() : vis2.back() + 1;
  else
    destGlobal = vis2[destVis];
  order.insert(order.begin() + destGlobal, moved);
  return destGlobal;
}

}  // namespace adou::geo
