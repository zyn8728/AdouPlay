#pragma once
// GPU composite math (AdouPlay-16, Zhang: 都走 GPU，CPU 不能冒烟).
// No lavfi movie/overlay graph anymore: each source is hardware
// decoded by libmpv (d3d11va) into a GPU texture and composited
// by shaders into one stage texture (libmpv_engine.hpp). This
// header keeps only the pure math shared with unit tests.
#include <algorithm>
#include <cmath>

namespace adou::comp {

// Cap composite at display resolution (Zhang: display 4K must not
// burn 8K). Scale <=1 fitting stage into maxW x maxH.
inline double capScale(int stageW, int stageH, int maxW, int maxH) {
  if (stageW <= 0 || stageH <= 0 || maxW <= 0 || maxH <= 0) return 1.0;
  double s = std::min((double)maxW / stageW, (double)maxH / stageH);
  return s < 1.0 ? s : 1.0;
}
// Crop in layer-frame pixels -> source uv (GPU quad sampling).
// Frame 1920, cropL 960 => u0=0.5, half the picture gone
// (Zhang 2026-12-31: crop by layer frame, not source proportion;
// remainder stretches to fill the frame).
struct CropUv { double u0, v0, u1, v1; };
inline CropUv cropUv(double w, double h, double cl, double cr,
                     double ct, double cb) {
  w = std::max(2.0, w); h = std::max(2.0, h);
  double u0 = std::max(0.0, std::min(0.95, cl / w));
  double v0 = std::max(0.0, std::min(0.95, ct / h));
  double u1 = std::max(u0 + 0.01, std::min(1.0, 1.0 - cr / w));
  double v1 = std::max(v0 + 0.01, std::min(1.0, 1.0 - cb / h));
  return {u0, v0, u1, v1};
}
// Hardware-decode fallback ladder (AdouPlay-14, Zhang 13版黑屏):
// 0 = d3d11va zero-copy (full GPU), 1 = d3d11va-copy (GPU decode,
// copy stays on GPU), 2 = software decode but STILL GPU render +
// GPU composite (never back to CPU overlay). -1 = exhausted.
inline int nextHwMode(int mode) { return mode < 2 ? mode + 1 : -1; }
inline const char* hwModeName(int mode) {
  return mode == 0 ? "d3d11va" : mode == 1 ? "d3d11va-copy" : "no";
}
// A layer texture's alpha must only be honoured for images with an
// alpha channel. Video/capture/present are opaque: libmpv may
// leave alpha=0 in the BGRA texture, and SrcAlpha blending would
// then composite nothing (black screen, AdouPlay-13).
inline bool layerUsesAlpha(bool image, bool alphaChannel) {
  return image && alphaChannel;
}
// keepRatio letterbox: dest rect inside the layer frame for a
// source aspect (w/h). Frame itself never moves/resizes.
struct DestRect { double x, y, w, h; };
inline DestRect letterbox(double x, double y, double w, double h,
                          double srcAspect) {
  if (srcAspect <= 0 || w <= 0 || h <= 0) return {x, y, w, h};
  double dw = w, dh = w / srcAspect;
  if (dh > h) { dh = h; dw = h * srcAspect; }
  return {x + (w - dw) / 2, y + (h - dh) / 2, dw, dh};
}
// Per-source GPU render size: biggest branch frame, even-aligned,
// clamped so a huge frame never renders beyond display need.
inline void renderSize(double branchW, double branchH, int capW,
                       int capH, int& outW, int& outH) {
  int w = (int)std::lround(branchW), h = (int)std::lround(branchH);
  w = std::max(16, std::min(w, std::max(16, capW)));
  h = std::max(16, std::min(h, std::max(16, capH)));
  outW = w & ~1; outH = h & ~1;
}

// Preset-switch double buffer (Zhang 2026-12-31 approved):
// front stage picture keeps playing; the new preset prepares in
// the back (first frames rendered + composited) and only then
// swaps atomically. Not ready -> keep front. Failed / timed out
// -> STILL keep front (never swap to an incomplete/black back);
// caller drops the pending set and shows a non-blocking status.
enum class SwitchAction { KeepFront, SwapToBack, KeepFrontFailed };
inline constexpr double kSwitchTimeoutSec = 10.0;
inline SwitchAction switchDecision(bool armed, bool frontHasPicture,
                                   bool allNewReady, bool anyFailed,
                                   double elapsedSec) {
  if (!armed || !frontHasPicture) return SwitchAction::SwapToBack;
  if (allNewReady) return SwitchAction::SwapToBack;
  if (anyFailed || elapsedSec >= kSwitchTimeoutSec)
    return SwitchAction::KeepFrontFailed;
  return SwitchAction::KeepFront;
}
// Pause state sync (AdouPlay-22, Zhang: 点预览闪一下就暂停).
// UI pause and engine global pause must never diverge: a play
// entry clears BOTH, a pause entry sets BOTH. Before, playPreset
// cleared only the UI flag, the engine kept globalPaused_=true,
// and the double-buffer swap re-paused the new preset.
struct PauseState {
  bool ui = false;
  bool engine = false;
  void playEntry() { ui = false; engine = false; }
  void setPaused(bool p) { ui = p; engine = p; }
  void toggle() { setPaused(!ui); }
  bool inSync() const { return ui == engine; }
};
inline bool holdOldPicture(bool armed, bool frontHasPicture,
                           bool allNewReady, double elapsedSec) {
  return switchDecision(armed, frontHasPicture, allNewReady, false,
                        elapsedSec) == SwitchAction::KeepFront;
}
// Logical view geometry of the stage texture (stage union layers,
// Zhang 20版: 框外保存的预案显示到框里面). Layer/preset coords are
// logical and never clamped or normalised into the stage frame; the
// texture covers `view`, so a logical rect maps to UV by view
// origin/size only. UV may fall outside [0,1] (rect outside the
// current front view, e.g. while a preset switch is preparing in
// the back): present must show nothing there, never clamp/stretch
// edge pixels into the frame.
struct ViewRect { double x = 0, y = 0, w = 1920, h = 1080; };
struct UvRect { double u0, v0, u1, v1; };
inline UvRect uvForLogical(const ViewRect& view, double x, double y,
                           double w, double h) {
  double vw = view.w > 0 ? view.w : 1, vh = view.h > 0 ? view.h : 1;
  return {(x - view.x) / vw, (y - view.y) / vh,
          (x + w - view.x) / vw, (y + h - view.y) / vh};
}
inline bool viewEqual(const ViewRect& a, const ViewRect& b) {
  return a.x == b.x && a.y == b.y && a.w == b.w && a.h == b.h;
}
// Layer == layer frame, same size/position (Zhang 2026-12-31):
// picture fills EVERY pixel of the frame, edge to edge. Dest
// edges in stage-texture pixels are covered outward (floor the
// top/left, ceil the bottom/right): a fractional shared edge
// (composite cap scale) is then covered by both neighbours
// instead of leaving a 1px uncovered black row, and the frame
// line drawn 1px inside the picture edge never sits on a gap.
struct CoverRect { double x, y, w, h; };
inline CoverRect pixelCoverRect(double x, double y, double w, double h) {
  double x0 = std::floor(x), y0 = std::floor(y);
  double x1 = std::ceil(x + w), y1 = std::ceil(y + h);
  return {x0, y0, x1 - x0, y1 - y0};
}
// Switch publish must not seek (Zhang 25版: 停前一帧闪一下):
// back sources prepare PAUSED at the in-point, so swapping in
// and unpausing is the whole publish -- no seek back after the
// first presented frame, no frozen flash. Capture is live and
// cannot pause-prepare; it swaps in running, also without seek.
inline bool preparePaused(bool capture) { return !capture; }
inline bool publishSeeks(bool /*wasPending*/) { return false; }

// Drag composite deadline: first dirty time wins; refreshing it on
// every mouse-move starved the composite during continuous drag
// (Zhang 17版: 拉画面很卡).
inline double dragDeadline(double firstDirtyAt, double now) {
  return firstDirtyAt > 0 ? firstDirtyAt : now;
}

}  // namespace adou::comp
