#pragma once
// True shared texture (Zhang 2026-12-31, no shortcuts):
// libmpv D3D11 render API renders the ONE composite picture into ONE
// ID3D11Texture2D. That same texture is then drawn (GPU quad, no
// decode, no DWM thumbnail mirror copy) to BOTH the display swap
// chain and the canvas swap chain inside the same present loop, so
// both show the identical frame. Integrated as the presentation
// engine of the main window (libmpv_engine.hpp), replacing the
// mpv.exe child window + DWM canvas mirror. Only ONE mpv in the
// package: libmpv.
#include <cstdint>

namespace adou::shared {

// Presentation plan: both targets sample the same texture handle in
// the same frame. Pure logic, unit-tested.
struct PresentPlan {
  uint64_t textureId = 0;   // the one shared texture
  uint64_t frameSeq = 0;    // frame rendered into it
  bool displayUsesShared = false;
  bool canvasUsesShared = false;
  bool sameFrame() const {
    return textureId != 0 && displayUsesShared && canvasUsesShared;
  }
};

inline PresentPlan planPresent(uint64_t textureId, uint64_t frameSeq,
                               bool displayOn, bool canvasOn) {
  PresentPlan p;
  p.textureId = textureId;
  p.frameSeq = frameSeq;
  p.displayUsesShared = displayOn && textureId != 0;
  p.canvasUsesShared = canvasOn && textureId != 0;
  return p;
}

// Stage texture size: capped at display resolution (4K display must
// not burn 8K), never upscaled beyond the stage.
inline void textureSize(int stageW, int stageH, int capW, int capH,
                        int& outW, int& outH) {
  outW = stageW > 16 ? stageW : 1920;
  outH = stageH > 16 ? stageH : 1080;
  if (capW > 0 && outW > capW) { outH = outH * capW / outW; outW = capW; }
  if (capH > 0 && outH > capH) { outW = outW * capH / outH; outH = capH; }
  outW &= ~1; outH &= ~1;
  if (outW < 16) outW = 16;
  if (outH < 16) outH = 16;
}

}  // namespace adou::shared
