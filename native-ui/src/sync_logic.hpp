#pragma once
// Single-decode plan (Zhang 2026-12-30 model): canvas -> stage
// screen -> mapped screen -> display. Video decode goes to the
// DISPLAY first so the big screen is smoothest; the realtime canvas
// gets a DWM-mirrored copy split from that one decode. Hidden stage
// is only the fallback (no display, rotated screen, clone mirror).
// Clones never decode.
// 预编 is the one exception: the live snapshot keeps playing on the
// stage while the canvas edits different content, so canvas layers
// decode separately there — the two contents are different by design.
namespace adou::sync {

enum class DecodeSite { Display, Stage, Canvas };

inline DecodeSite decodeSite(bool realtime, bool isVideo,
                             bool displayOn, bool needStageFallback) {
  if (!realtime || !isVideo) return DecodeSite::Canvas;
  return (displayOn && !needStageFallback) ? DecodeSite::Display
                                            : DecodeSite::Stage;
}

// Number of mpv decoders for a set of layers in realtime mode:
// one per non-clone video, regardless of how many views show it.
inline int realtimeDecoders(int videos, int clones) {
  return videos - clones > 0 ? videos - clones : 0;
}

inline bool cloneDecodes() { return false; }

// Seamless preset switch (Zhang 2026-12-30: 切换预案为什么会黑屏).
// Old layers stay on the stage (topmost) until every new video has
// a first frame (duration known + time-pos observed); only then are
// they destroyed. Timeout prevents a stuck old picture; missing new
// media keeps the old picture instead of going black.
// First frame presented: mpv playback-restart event, or time-pos
// clearly past the in-point as fallback. Duration alone is not a frame.
inline bool firstFrameReady(bool restartEvent, double duration,
                            double timePos, double trimIn) {
  return restartEvent || (duration > 0 && timePos > trimIn + 0.1);
}

enum class SwitchState { HoldOld, ReleaseOld, KeepOldBroken };
inline SwitchState switchState(int newVideos, int newReady,
                               int newMissing, double elapsedSec,
                               double timeoutSec) {
  if (newMissing > 0 && newReady < newVideos)
    return elapsedSec >= timeoutSec ? SwitchState::KeepOldBroken
                                    : SwitchState::HoldOld;
  if (newReady >= newVideos) return SwitchState::ReleaseOld;
  if (elapsedSec >= timeoutSec) return SwitchState::ReleaseOld;
  return SwitchState::HoldOld;
}

// Default skip first/last frame (Zhang 2026-12-30: 视频播放默认
// 去掉首尾帧): mpv --start begins one frame (40ms) after the
// in-point; end action fires one frame before the out-point, so
// black head/tail frames never flash. User trim values unchanged.
inline double playStart(double trimIn) { return trimIn + 0.04; }
inline double playEnd(double end) { return end - 0.04; }

}  // namespace adou::sync
