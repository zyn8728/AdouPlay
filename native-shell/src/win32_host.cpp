// AdouPlay native shell host (Windows only) — PHASE 1 SKELETON.
// Not yet compiled on Windows; do not ship. Structure mirrors
// main.js so behavior ports 1:1:
//   - one control window hosting WebView2 (renderer/index.html +
//     bridge/playout-bridge.js injected before page scripts)
//   - one output window per bound display (renderer/output.html),
//     skip taskbar, fullscreen on that display
//   - mpv.exe child windows (--wid) placed over output windows per
//     placement.hpp; JSON IPC over named pipes (mpv_ipc.hpp)
//   - bridge methods = preload.js surface (see bridge file)
//
// Build (CI, windows-latest): CMake + MSVC + WebView2 SDK (NuGet
// Microsoft.Web.WebView2) + WIL. WebView2 runtime is preinstalled
// on Windows 11 and most Windows 10; installer runs the small
// Evergreen bootstrapper only if the runtime is missing.
#ifdef _WIN32
#define NOMINMAX
// Do NOT define WIN32_LEAN_AND_MEAN here: it strips the RPC/COM
// headers that define MIDL_INTERFACE etc., and WebView2.h then
// fails with C2146 on every ICoreWebView2* interface (CI #1).
#include <windows.h>
#include <rpc.h>
#include <rpcndr.h>
#include <objbase.h>
#include <unknwn.h>
#ifdef ADOU_HAVE_WEBVIEW2
#include <WebView2.h>  // SDK headers validated by CI compile
#endif

#include <string>
#include <vector>

#include "mpv_ipc.hpp"
#include "placement.hpp"

namespace {

// TODO(phase1): WebView2 environment/controller creation for the
// control window; inject bridge/playout-bridge.js via
// AddScriptToExecuteOnDocumentCreated; route WebMessageReceived
// JSON to the method table below; reply via PostWebMessageAsJson.
//
// Method table to port from main.js ipcMain handlers:
//   get-displays / displays-changed (EnumDisplayMonitors + WM_DISPLAYCHANGE)
//   window-control / close-requested / confirm-close
//   sync-outputs / program-state / output-close-request / output-closed
//   identify-displays
//   import-media / read-audio-file / read-doc (PDF page count +
//     PPTX unzip/XML model — port from main.js, no new dependency)
//   show-item-in-folder (SHOpenFolderAndSelectItems)
//   save-project / open-project / get-pending-project /
//     open-project-file (argv .adouplay association)
//   package-project / check-files / pick-relink-folder
//   backup-project / list-backups / read-backup / save-text-file
//   mpv-status / mpv-layer-ended / mpv-preview-frame
//
// TODO(phase1): native drag-drop (IDropTarget on control window)
// pushing {event:"drop-files",args:[[paths],x,y]} — replaces
// Electron webUtils.getPathForFile, the one bridge gap.
//
// TODO(phase2): replace mpv.exe sidecar with minimal LGPL libmpv
// build + render API into D3D11 textures composited by the host,
// so canvas/回看/output share one decode with smooth preview and
// crop/rotate/opacity/adjustments apply to mpv layers too. Until
// then behavior matches today's MPV core exactly (grab-frame
// preview, eligible layers only).

LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_DESTROY:
      PostQuitMessage(0);
      return 0;
    default:
      return DefWindowProcW(hwnd, msg, wp, lp);
  }
}

}  // namespace

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE, PWSTR, int show) {
  WNDCLASSW wc{};
  wc.lpfnWndProc = WndProc;
  wc.hInstance = inst;
  wc.lpszClassName = L"AdouPlayNativeShell";
  wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  RegisterClassW(&wc);
  HWND hwnd = CreateWindowExW(0, wc.lpszClassName, L"AdouPlay",
                              WS_OVERLAPPEDWINDOW, CW_USEDEFAULT,
                              CW_USEDEFAULT, 1600, 1000, nullptr,
                              nullptr, inst, nullptr);
  if (!hwnd) return 1;
  ShowWindow(hwnd, show);
  MSG msg;
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  return 0;
}
#else
// Non-Windows: this translation unit is empty; portable core in
// mpv_ipc.hpp / placement.hpp is tested by test/test_core.cpp.
#endif
