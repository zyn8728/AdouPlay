// Rotated screen output (Zhang 2026-12-30: 旋转180度画面不是倒
// 过来的). DWM thumbnails cannot rotate, so a rotated screen's
// output window renders the stage picture rotated on the GPU:
// Windows.Graphics.Capture grabs the single-decode stage window
// (even occluded), a D3D11 quad rotates it by the screen angle.
// 0/90/180/270 fill exactly, arbitrary angles keep the whole
// picture visible with black corners. Falls back to the plain DWM
// mirror (unrotated) when capture is unavailable -- never black.
#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <memory>

namespace adou::rot {

struct Params {
  HWND dest = nullptr;   // output window
  HWND src = nullptr;    // stage window (single decode)
  RECT srcRect{};        // stage client pixels to show
  double angleDeg = 0;   // clockwise
  bool blackout = false;
};

class Renderer {
 public:
  Renderer();
  ~Renderer();
  Renderer(const Renderer&) = delete;
  Renderer& operator=(const Renderer&) = delete;
  // Start or update. Returns false when capture/rendering is
  // unavailable; caller then keeps the DWM mirror instead.
  bool update(const Params& p);
  void stop();
  bool active() const;

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

}  // namespace adou::rot
