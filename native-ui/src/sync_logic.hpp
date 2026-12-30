#pragma once
// Single-decode plan (Zhang 2026-12-30: 画布/回看/扩展屏三处各放各的).
// Realtime: each non-clone video layer decodes exactly once, in the
// hidden stage window; canvas, 回看 and the extended screen are DWM
// thumbnail mirrors of that one picture, so pause/seek/preset-switch
// are the same frame everywhere by construction. Clones never decode.
// 预编 is the one exception: the live snapshot keeps playing on the
// stage while the canvas edits different content, so canvas layers
// decode separately there — the two contents are different by design.
namespace adou::sync {

enum class DecodeSite { Stage, Canvas };

inline DecodeSite decodeSite(bool realtime, bool isVideo) {
  return (realtime && isVideo) ? DecodeSite::Stage : DecodeSite::Canvas;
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

}  // namespace adou::sync
