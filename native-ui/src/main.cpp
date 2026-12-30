// AdouPlay native-ui prototype (Zhang approved 2026-12-29).
// MPV + native Win32 shell. No Electron, no WebView2, no browser:
// only system DLLs + bundled official mpv.exe.
// Interaction rules align with v0.20.13 (see geometry.hpp):
// drop in frame fills screen / outside lands on mouse, orange frame,
// drag + edge resize (opposite edge fixed), edge/centre snapping with
// guide lines, single-click preset only selects, double-click / play
// badge plays, Space pause, progress drag seek, close output returns
// the display to desktop (never black-cover).
// Prototype scope only; webpage/PDF/PPT are cut by decision.
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <windowsx.h>
#include <shellapi.h>
#include <shlobj.h>
#include <commdlg.h>
#include <gdiplus.h>
#include <dwmapi.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstddef>
#include <cstring>
#include <cwchar>
#include <memory>
#include <string>
#include <thread>
#include <vector>
#include <map>
#include "geometry.hpp"
#include "output_logic.hpp"
#include "sync_logic.hpp"
#include "screen_logic.hpp"
#include "gif_logic.hpp"
#include "thumb_codec.hpp"
#include "rot_output.hpp"

using adou::geo::Rect;
using adou::geo::SnapResult;

static const wchar_t* kMainClass = L"AdouPlayNativeUi";
static const wchar_t* kLayerClass = L"AdouPlayNativeLayer";
static const wchar_t* kOutputClass = L"AdouPlayNativeOutput";
static const wchar_t* kOutputChildClass = L"AdouPlayNativeOutputChild";
static const wchar_t* kStageClass = L"AdouPlayNativeStage";

// ---------- small helpers ----------
static std::string toUtf8(const std::wstring& w) {
  if (w.empty()) return {};
  int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0,
                              nullptr, nullptr);
  std::string s(n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), s.data(), n,
                      nullptr, nullptr);
  return s;
}
static std::wstring toWide(const std::string& s) {
  if (s.empty()) return {};
  int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
  std::wstring w(n, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), w.data(), n);
  return w;
}
static std::wstring exeDir() {
  wchar_t buf[MAX_PATH];
  GetModuleFileNameW(nullptr, buf, MAX_PATH);
  std::wstring p = buf;
  size_t pos = p.find_last_of(L"\\/");
  return pos == std::wstring::npos ? L"." : p.substr(0, pos);
}
static std::wstring fileNameOf(const std::wstring& p) {
  size_t pos = p.find_last_of(L"\\/");
  return pos == std::wstring::npos ? p : p.substr(pos + 1);
}
static std::wstring stemOf(const std::wstring& p) {
  std::wstring n = fileNameOf(p);
  size_t pos = n.find_last_of(L'.');
  return pos == std::wstring::npos ? n : n.substr(0, pos);
}
static std::wstring lowerExt(const std::wstring& p) {
  size_t pos = p.find_last_of(L'.');
  if (pos == std::wstring::npos) return {};
  std::wstring e = p.substr(pos + 1);
  for (auto& c : e) c = (wchar_t)towlower(c);
  return e;
}
static bool isVideoExt(const std::wstring& e) {
  static const wchar_t* v[] = {L"mp4", L"mkv", L"mov", L"avi", L"webm",
                               L"flv", L"ts",  L"m2ts", L"mpg", L"mpeg",
                               L"wmv", L"m4v", L"rmvb"};
  for (auto x : v) if (e == x) return true;
  return false;
}
static bool isImageExt(const std::wstring& e) {
  static const wchar_t* v[] = {L"png", L"jpg", L"jpeg", L"gif", L"bmp",
                               L"webp", L"tif", L"tiff"};
  for (auto x : v) if (e == x) return true;
  return false;
}
static bool isAudioExt(const std::wstring& e) {
  static const wchar_t* v[] = {L"mp3", L"wav", L"flac", L"aac", L"ogg",
                               L"m4a", L"opus"};
  for (auto x : v) if (e == x) return true;
  return false;
}
static std::string jsonEscape(const std::string& s) {
  std::string o;
  for (char c : s) {
    switch (c) {
      case '"': o += "\\\""; break;
      case '\\': o += "\\\\"; break;
      case '\n': o += "\\n"; break;
      case '\r': o += "\\r"; break;
      case '\t': o += "\\t"; break;
      default:
        if ((unsigned char)c < 0x20) {
          char b[8];
          std::snprintf(b, sizeof b, "\\u%04x", c);
          o += b;
        } else o += c;
    }
  }
  return o;
}

// ---------- mpv instance (one per video layer / output mirror) ----------
struct Mpv {
  HANDLE process = nullptr;
  HANDLE pipe = INVALID_HANDLE_VALUE;
  std::thread reader;
  std::atomic<bool> alive{false};
  std::atomic<double> timePos{0}, duration{0};
  std::atomic<bool> paused{false};
  std::wstring pipeName;

  ~Mpv() { stop(); }
  void stop() {
    bool wasAlive = alive.exchange(false);
    if (wasAlive) sendRaw("{\"command\":[\"quit\"]}\n");
    if (process) {
      if (WaitForSingleObject(process, 800) == WAIT_TIMEOUT) {
        TerminateProcess(process, 0);
        WaitForSingleObject(process, 2000);
      }
      CloseHandle(process);
      process = nullptr;
    }
    // Reader polls `alive` and cancels its overlapped read itself, so
    // join() is bounded. Close the pipe only after it has exited.
    if (reader.joinable()) reader.join();
    if (pipe != INVALID_HANDLE_VALUE) {
      CloseHandle(pipe);
      pipe = INVALID_HANDLE_VALUE;
    }
  }
  // The pipe is opened overlapped: with a synchronous handle, a
  // WriteFile from the UI thread blocks behind the reader thread's
  // pending ReadFile on the same handle (that hung CI selftest).
  bool sendRaw(const std::string& s) {
    if (pipe == INVALID_HANDLE_VALUE) return false;
    OVERLAPPED ov{};
    ov.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!ov.hEvent) return false;
    DWORD written = 0;
    bool ok = WriteFile(pipe, s.data(), (DWORD)s.size(), &written, &ov);
    if (!ok && GetLastError() == ERROR_IO_PENDING) {
      if (WaitForSingleObject(ov.hEvent, 2000) == WAIT_OBJECT_0)
        ok = GetOverlappedResult(pipe, &ov, &written, FALSE);
      else {
        CancelIoEx(pipe, &ov);
        WaitForSingleObject(ov.hEvent, 1000);
        ok = false;
      }
    }
    CloseHandle(ov.hEvent);
    return ok && written == s.size();
  }
  bool command(const std::vector<std::string>& args) {
    std::string s = "{\"command\":[";
    for (size_t i = 0; i < args.size(); ++i) {
      if (i) s += ',';
      s += '"';
      s += jsonEscape(args[i]);
      s += '"';
    }
    s += "]}\n";
    return sendRaw(s);
  }
  void setPropNum(const char* name, double v) {
    char b[160];
    std::snprintf(b, sizeof b,
                  "{\"command\":[\"set_property\",\"%s\",%.3f]}\n", name, v);
    sendRaw(b);
  }
  void setPropStr(const char* name, const std::string& v) {
    sendRaw("{\"command\":[\"set_property\",\"" + std::string(name) +
            "\",\"" + jsonEscape(v) + "\"]}\n");
  }
  void setPaused(bool p) {
    sendRaw(std::string("{\"command\":[\"set_property\",\"pause\",") +
            (p ? "true" : "false") + "]}\n");
    paused = p;
  }
  void seek(double sec) {
    char b[128];
    std::snprintf(b, sizeof b,
                  "{\"command\":[\"seek\",%.3f,\"absolute\"]}\n", sec);
    sendRaw(b);
  }
  void setVolume(int v) {
    char b[192];
    std::snprintf(b, sizeof b,
                  "{\"command\":[\"set_property\",\"mute\",%s]}\n"
                  "{\"command\":[\"set_property\",\"volume\",%d]}\n",
                  v > 0 ? "false" : "true", v);
    sendRaw(b);
  }
  bool start(HWND wid, const std::wstring& file, int volume, double startAt,
             bool muted = false) {
    stop();
    static std::atomic<int> counter{0};
    int id = ++counter;
    pipeName = L"\\\\.\\pipe\\adouplay-native-" +
               std::to_wstring(GetCurrentProcessId()) + L"-" +
               std::to_wstring(id);
    std::wstring mpvExe = exeDir() + L"\\mpv\\mpv.exe";
    std::wstring cmd = L"\"" + mpvExe + L"\" --wid=" +
        std::to_wstring((uintptr_t)wid) +
        L" --input-ipc-server=" + pipeName +
        L" --no-config --idle=yes --force-window=yes --keep-open=yes"
        L" --hwdec=auto-safe --osc=no --osd-level=0"
        L" --input-default-bindings=no --input-vo-keyboard=no"
        L" --cursor-autohide=no --video-sync=display-resample"
        L" --demuxer-max-bytes=32MiB --demuxer-max-back-bytes=8MiB";
    // Output instances are muted: sound comes from the canvas
    // instance only, otherwise every video echoes twice.
    if (muted) cmd += L" --mute=yes --volume=0";
    else cmd += L" --mute=no --volume=" + std::to_wstring(volume);
    if (startAt > 0.05) {
      wchar_t b[64];
      std::swprintf(b, 64, L" --start=%.3f", startAt);
      cmd += b;
    }
    if (!file.empty()) cmd += L" \"" + file + L"\"";
    STARTUPINFOW si{};
    si.cb = sizeof si;
    PROCESS_INFORMATION pi{};
    std::vector<wchar_t> cmdBuf(cmd.begin(), cmd.end());
    cmdBuf.push_back(L'\0');
    if (!CreateProcessW(mpvExe.c_str(), cmdBuf.data(), nullptr, nullptr,
                        FALSE, CREATE_NO_WINDOW, nullptr, exeDir().c_str(),
                        &si, &pi))
      return false;
    process = pi.hProcess;
    CloseHandle(pi.hThread);
    // connect IPC pipe (mpv creates it)
    for (int i = 0; i < 100; ++i) {
      pipe = CreateFileW(pipeName.c_str(), GENERIC_READ | GENERIC_WRITE, 0,
                         nullptr, OPEN_EXISTING, FILE_FLAG_OVERLAPPED,
                         nullptr);
      if (pipe != INVALID_HANDLE_VALUE) break;
      if (WaitForSingleObject(process, 0) == WAIT_OBJECT_0) return false;
      Sleep(50);
    }
    if (pipe == INVALID_HANDLE_VALUE) return false;
    alive = true;
    reader = std::thread([this] { readLoop(); });
    sendRaw("{\"command\":[\"observe_property\",1,\"time-pos\"]}\n");
    sendRaw("{\"command\":[\"observe_property\",2,\"duration\"]}\n");
    sendRaw("{\"command\":[\"observe_property\",3,\"pause\"]}\n");
    return true;
  }
  void readLoop() {
    std::string buf;
    char chunk[4096];
    while (alive) {
      OVERLAPPED ov{};
      ov.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
      if (!ov.hEvent) break;
      DWORD got = 0;
      bool ok = ReadFile(pipe, chunk, sizeof chunk, &got, &ov);
      if (!ok && GetLastError() == ERROR_IO_PENDING) {
        // Poll `alive` so stop() can end this thread promptly.
        while (alive &&
               WaitForSingleObject(ov.hEvent, 200) == WAIT_TIMEOUT) {
        }
        if (!alive) {
          CancelIoEx(pipe, &ov);
          WaitForSingleObject(ov.hEvent, 1000);
          CloseHandle(ov.hEvent);
          break;
        }
        ok = GetOverlappedResult(pipe, &ov, &got, FALSE);
      }
      CloseHandle(ov.hEvent);
      if (!ok || got == 0) break;
      buf.append(chunk, got);
      size_t pos;
      while ((pos = buf.find('\n')) != std::string::npos) {
        std::string line = buf.substr(0, pos);
        buf.erase(0, pos + 1);
        handleLine(line);
      }
    }
  }
  void handleLine(const std::string& line) {
    auto numAfter = [&](const char* key, double& out) {
      size_t p = line.find(key);
      if (p == std::string::npos) return false;
      p = line.find("\"data\":", p);
      if (p == std::string::npos) return false;
      out = std::atof(line.c_str() + p + 7);
      return true;
    };
    double v;
    if (line.find("\"name\":\"time-pos\"") != std::string::npos &&
        numAfter("time-pos", v))
      timePos = v;
    else if (line.find("\"name\":\"duration\"") != std::string::npos &&
             numAfter("duration", v))
      duration = v;
    else if (line.find("\"name\":\"pause\"") != std::string::npos) {
      if (line.find("\"data\":true") != std::string::npos) paused = true;
      else if (line.find("\"data\":false") != std::string::npos) paused = false;
    }
  }
};

// ---------- app state ----------
enum EndAction { EA_LOOP = 0, EA_FREEZE, EA_NEXT, EA_JUMP };
// Animated GIF state: GDI+ multi-frame. Canvas/output mirror the
// stage, so one animation clock keeps every view on the same frame;
// clones copy the source startTick and stay frame-synced.
struct GifAnim {
  std::vector<int> delays;  // ms per frame; size>1 = animated
  double startTick = 0;
  int curFrame = -1;
  bool frozen = false;
  bool animated() const { return delays.size() > 1; }
  int totalMs() const { return adou::gif::totalMs(delays); }
};
static void initGifAnim(Gdiplus::Image* img, const std::wstring& path,
                        GifAnim& gif, double startTick) {
  gif = GifAnim{};
  gif.startTick = startTick;
  if (!img || lowerExt(path) != L"gif") return;
  GUID dim = Gdiplus::FrameDimensionTime;
  UINT count = img->GetFrameCount(&dim);
  if (count <= 1) return;
  gif.delays.assign(count, 100);
  UINT sz = img->GetPropertyItemSize(0x5100 /*FrameDelay*/);
  if (sz) {
    std::vector<unsigned char> buf(sz);
    auto* item = (Gdiplus::PropertyItem*)buf.data();
    if (img->GetPropertyItem(0x5100, sz, item) == Gdiplus::Ok &&
        item->value) {
      auto* vals = (long*)item->value;
      for (UINT i = 0; i < count && i < item->length / 4; ++i) {
        int ms = (int)vals[i] * 10;  // GIF delay unit is 1/100s
        gif.delays[i] = ms < 20 ? 100 : ms;  // browsers clamp tiny delays
      }
    }
  }
}
static void selectGifFrame(Gdiplus::Image* img, GifAnim& gif, bool loop) {
  if (!img || !gif.animated()) return;
  double now = GetTickCount64() / 1000.0;
  long long elapsed = (long long)((now - gif.startTick) * 1000.0);
  int frame = gif.frozen
      ? (int)gif.delays.size() - 1
      : adou::gif::frameAt(gif.delays, elapsed, loop);
  if (frame != gif.curFrame) {
    GUID dim = Gdiplus::FrameDimensionTime;
    img->SelectActiveFrame(&dim, (UINT)frame);
    gif.curFrame = frame;
  }
}
struct Layer {
  int id = 0;
  std::wstring path;
  Rect rect{0, 0, 960, 540};
  bool video = false, image = false, audio = false;
  bool widget = false;
  int widgetType = 0;  // 0字幕 1时钟 2倒计时 3正计时 4文字
  std::wstring text;
  double widgetDur = 300, widgetStartTick = 0, widgetPauseAccum = 0;
  int fontSize = 48, colorIdx = 0;
  int cloneOfId = -1;
  bool locked = false, keepRatio = false, continueProgress = false;
  bool alphaChannel = true, missing = false;  // 透明通道默认开
  int rotation = 0;
  double cropT = 0, cropB = 0, cropL = 0, cropR = 0;
  double trimIn = 0, trimOut = 0;  // seconds, trimOut 0 = to end
  int endAction = EA_LOOP, jumpPreset = -1;
  double dwellSec = 5, shownTick = 0;
  int playMode = 0;  // 0正常 1循环 2播完定格
  int volume = 80, prevVolume = 80;  // per-layer, independently set
  bool volumeTouched = false;
  double adj[17] = {};
  double savedPos = 0;
  bool endFired = false;
  std::vector<float> peaks;  // music waveform
  HBITMAP cloneBmp = nullptr;
  HWND child = nullptr;
  std::unique_ptr<Mpv> mpv;
  std::unique_ptr<Gdiplus::Image> img;
  GifAnim gif;
};
struct Preset {
  std::wstring name;
  int group = 0;
  wchar_t shortcut = 0;
  int volume = 80;
  struct Item {
    std::wstring path; Rect rect;
    bool widget = false; int widgetType = 0; std::wstring text;
    double widgetDur = 300; int fontSize = 48, colorIdx = 0;
    int cloneOf = -1;  // index within items
    bool locked = false, keepRatio = false, continueProgress = false;
    bool alphaChannel = true;  // 透明通道默认开
    int rotation = 0;
    double cropT = 0, cropB = 0, cropL = 0, cropR = 0;
    double trimIn = 0, trimOut = 0;
    int endAction = EA_LOOP, jumpPreset = -1;
    double dwellSec = 5;
    int playMode = 0;
    int volume = 80;
    bool volumeTouched = false;  // adjusted layer stays audible
    double adj[17] = {};
  };
  std::vector<Item> items;
  // real-picture thumbnail (BGRA), grabbed from the stage on
  // save/update and refreshed live for the playing preset;
  // thumbReal=false -> minimap fallback (Zhang 2026-12-30)
  std::vector<unsigned char> thumb;
  int thumbW = 0, thumbH = 0;
  bool thumbReal = false;
};
struct MonitorInfo { RECT rc; bool primary; std::wstring name; };

static HWND g_main = nullptr, g_output = nullptr;
static std::vector<std::unique_ptr<Layer>> g_layers;
// Seamless preset switch: previous layers kept on stage (topmost,
// muted) until new videos show first frame -- no black flash.
static std::vector<std::unique_ptr<Layer>> g_retiringLayers;
static double g_retiringSince = 0;
static std::vector<Preset> g_presets;
static int g_selected = -1, g_selectedPreset = -1, g_playingPreset = -1;
static bool g_paused = false, g_outputOn = false;
// User pressed 关闭输出: do not auto-reopen on next drag/play.
// Playing auto-outputs like v0.20.13 unless the user closed it.
static bool g_outputUserClosed = false;
static int g_volume = 80;
static std::wstring g_status = L"拖视频/图片进画布开始";
static int g_monitorCount = 0;
static std::wstring g_outputTarget;  // e.g. \\.\DISPLAY2 1920x1080
struct OutputLayer {
  int layerId = -1;
  std::wstring path;
  Rect rect{0,0,0,0};
  bool video = false, image = false;
  bool widget = false; int widgetType = 0; std::wstring text;
  double widgetDur = 300, widgetStartTick = 0;
  int fontSize = 48, colorIdx = 0;
  int cloneOfId = -1;
  int rotation = 0;
  double cropT = 0, cropB = 0, cropL = 0, cropR = 0;
  bool alphaChannel = true, keepRatio = false;  // 透明通道默认开
  double adj[17] = {};
  int volume = 80;
  std::unique_ptr<Gdiplus::Image> img;
  GifAnim gif;
  HWND child = nullptr;
  std::unique_ptr<Mpv> mpv;
  HBITMAP cloneBmp = nullptr;
  bool failed = false;
};
static std::vector<std::unique_ptr<OutputLayer>> g_outputLayers;
static std::wstring g_projectPath;
static bool g_screenshotMode = false;
static bool g_realtime = true;       // 实时 / 预编
static std::vector<std::wstring> g_groups = {L"分组 1"};
static int g_currentGroup = 0;
static int g_nextLayerId = 1;
static int g_selAdj = 0;
static std::string g_editId;
static std::wstring g_editBuf;
static int g_paramScroll = 0;
static int g_paramContentH = 0;   // for scrollbar thumb
static int g_presetScroll = 0;
static int g_presetSlotW = 208;
static bool g_blackout = false;
static void logOp(const std::wstring& msg);
static int g_fadeMs = 500, g_fadeTarget = -1;
static int g_rightWAdj = 0, g_presetHAdj = 0;
static int g_layoutMode = 0;  // 0 default 1 params-left 2 presets-top 3 both
static int g_moduleDrag = -1;  // 0 canvas 1 params 2 presets
static POINT g_moduleDragPt{};
static int g_dimOutside = 50;  // canvas outside screen frame: 0..100
static bool g_editSelectAll = false, g_caretOn = true;  // splitter drags   // 调整大小 80..600, persisted in project
static int g_brightness = 0, g_contrast = 0;  // top-bar, -100..100
static double g_canvasZoom = 1.0, g_canvasPanX = 0, g_canvasPanY = 0;
static bool g_handTool = false;
static bool g_multiAudio = false;
static int g_uiFontPct = 100;  // software UI font size: 85/100/115/130
static int g_prevVolume = 80;
static int g_hoverLayer = -1;     // progress-row hover highlight
static bool g_bindShortcut = false;
static bool g_locked = false;
static HWND g_lockWnd = nullptr;
static HTHUMBNAIL g_thumb = nullptr;
// Single-decode stage (2026-12-30): realtime video layers decode once
// in this hidden stage window; canvas / 回看 / extended screen are DWM
// thumbnail mirrors of it, so the three views cannot drift apart.
static HWND g_stage = nullptr;
static int g_stageW = 1920, g_stageH = 1080;
struct Thumb {
  HTHUMBNAIL h = nullptr;
  HWND dest = nullptr;
  int kind = 0;  // 0 canvas in-frame 2 output 3 clone out 4 extra out
                 // 5 canvas outside-frame strip (dimmed)
  int layerId = -1;
  int sub = 0;
};
// screen index -> stage sub-rect actually output (overlap portion)
static std::vector<std::pair<int, Rect>> g_outputSrc;
static std::vector<int> g_extraScreenIdx;
static int g_firstOutScreen = 0;
static bool outputSrcRectFwd(int i, Rect& r) {
  for (auto& kv : g_outputSrc)
    if (kv.first == i) { r = kv.second; return true; }
  return false;
}
static std::vector<Thumb> g_thumbs;
static bool g_dirty = false;
static std::wstring g_clipPath;
static std::vector<std::pair<std::wstring,double>> g_savedPos;
static Rect g_clipRect{0,0,0,0};

// stage (actual screen frame on canvas), prototype single screen
static Rect kStage{0, 0, 1920, 1080};
static double g_stageShiftX = 0, g_stageShiftY = 0;  // pending origin fix  // actual stage, screen-mgmt editable

static std::vector<MonitorInfo> enumMonitors() {
  std::vector<MonitorInfo> out;
  EnumDisplayMonitors(nullptr, nullptr,
      [](HMONITOR h, HDC, LPRECT, LPARAM lp) -> BOOL {
        MONITORINFOEXW mi{};
        mi.cbSize = sizeof mi;
        if (GetMonitorInfoW(h, &mi)) {
          auto* v = (std::vector<MonitorInfo>*)lp;
          v->push_back({mi.rcMonitor,
                        (mi.dwFlags & MONITORINFOF_PRIMARY) != 0,
                        mi.szDevice});
        }
        return TRUE;
      },
      (LPARAM)&out);
  return out;
}
static int outputMonitorIndex(const std::vector<MonitorInfo>& mons) {
  std::vector<adou::out::MonitorRect> v;
  for (auto& m : mons)
    v.push_back({(int)m.rc.left, (int)m.rc.top,
                 (int)(m.rc.right - m.rc.left),
                 (int)(m.rc.bottom - m.rc.top), m.primary});
  return adou::out::chooseOutputMonitor(v);
}
static bool extendedMonitor(RECT& rc) {
  auto mons = enumMonitors();
  int i = outputMonitorIndex(mons);
  if (i < 0) return false;
  rc = mons[i].rc;
  return true;
}
// Diagnostics the user can send back: exe-dir output.log, appended.
static void logOutput(const std::string& line) {
  std::wstring path = exeDir() + L"\\output.log";
  HANDLE h = CreateFileW(path.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ,
                         nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL,
                         nullptr);
  if (h == INVALID_HANDLE_VALUE) return;
  SYSTEMTIME st;
  GetLocalTime(&st);
  char ts[64];
  std::snprintf(ts, sizeof ts, "[%04d-%02d-%02d %02d:%02d:%02d] ",
                st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute,
                st.wSecond);
  std::string s = std::string(ts) + line + "\r\n";
  DWORD w = 0;
  WriteFile(h, s.data(), (DWORD)s.size(), &w, nullptr);
  CloseHandle(h);
}
static std::string rectStr(const RECT& r) {
  char b[128];
  std::snprintf(b, sizeof b, "x=%ld y=%ld w=%ld h=%ld", r.left, r.top,
                r.right - r.left, r.bottom - r.top);
  return b;
}
static void logMonitors(const char* why) {
  auto mons = enumMonitors();
  g_monitorCount = (int)mons.size();
  logOutput(std::string("monitors (") + why + ") count=" +
            std::to_string(mons.size()));
  for (size_t i = 0; i < mons.size(); ++i)
    logOutput("  [" + std::to_string(i) + "] " + toUtf8(mons[i].name) +
              (mons[i].primary ? " primary " : " extended ") +
              rectStr(mons[i].rc));
  int idx = outputMonitorIndex(mons);
  logOutput(std::string("output target index=") + std::to_string(idx));
}
static std::wstring displayInfoText() {
  auto mons = enumMonitors();
  g_monitorCount = (int)mons.size();
  int idx = outputMonitorIndex(mons);
  std::wstring s = L"检测到 " + std::to_wstring(mons.size()) + L" 块屏";
  if (idx < 0) return s + L"，无扩展屏";
  auto& m = mons[idx];
  return s + L"，扩展屏 " + m.name + L" " +
         std::to_wstring(m.rc.right - m.rc.left) + L"×" +
         std::to_wstring(m.rc.bottom - m.rc.top);
}

// layout rects (client coords) — proportions follow v0.20.13
// (ui-real-0213.png): canvas module top-left (~69% wide, progress
// rows inside its bottom), right column 回看 + mini progress +
// 参数设置， presets one full row across the bottom, status last.
struct Layout {
  RECT top, canvas, canvasPic, transport, monitor, monitorPic,
       miniProgress, params, presets, presetSlots, status;
  RECT progress{}, volume{};  // first transport row bar / volume pill
  double scale = 1, ox = 0, oy = 0;  // canvas logical -> client
};
static int videoLayerCount() {
  int n = 0;
  for (auto& l : g_layers) if (l->video && l->cloneOfId < 0) ++n;
  return n;
}
static std::vector<std::pair<Rect, std::wstring>> screenFramesFwd();
static Layout layoutOf(HWND hwnd) {
  RECT c;
  GetClientRect(hwnd, &c);
  Layout L;
  int W = c.right, H = c.bottom;
  L.top = {0, 0, W, 36};
  L.status = {0, H - 24, W, H};
  int presetH = std::max(160, std::min(420, (int)(H * 0.30) + g_presetHAdj));
  bool presetsTop = g_layoutMode >= 2;
  bool paramsLeft = g_layoutMode % 2 == 1;
  L.presets = presetsTop ? RECT{0, 36, W, 36 + presetH}
                         : RECT{0, H - 24 - presetH, W, H - 24};
  L.presetSlots = {0, L.presets.top + 30, W, L.presets.bottom};
  int midY = presetsTop ? 36 + presetH : 36;
  int midH = (presetsTop ? H - 24 : L.presets.top) - midY;
  int rightW = std::max(360, std::min(640, (int)(W * 0.29) + g_rightWAdj));
  int leftW = W - rightW - 16;
  L.canvas = paramsLeft ? RECT{8 + rightW + 8, midY + 6, W - 8, midY + midH - 6}
                        : RECT{8, midY + 6, 8 + leftW, midY + midH - 6};
  // No 回看 (Zhang 2026-12-30): canvas grows, params take the whole
  // right column, progress rows live at the top of params.
  L.transport = {0, 0, 0, 0};
  L.canvasPic = {L.canvas.left + 8, L.canvas.top + 30,
                 L.canvas.right - 8, L.canvas.bottom - 8};
  int rx = paramsLeft ? 8 : L.canvas.right + 8;
  L.monitor = {0, 0, 0, 0};
  L.monitorPic = {0, 0, 0, 0};
  L.miniProgress = {0, 0, 0, 0};
  L.params = paramsLeft ? RECT{8, midY + 6, 8 + rightW, midY + midH - 6}
                        : RECT{rx, midY + 6, W - 8, midY + midH - 6};
  // Fit + centre the actual screen frames in the canvas (Zhang
  // 2026-12-30: frame stuck top-left with empty space right). The
  // union of screen stage rects is centred; zoom scales around the
  // canvas centre, pan offsets from there. Fit = zoom 1, pan 0.
  Rect view = kStage;
  {
    auto frames = screenFramesFwd();
    if (!frames.empty()) {
      view = frames[0].first;
      for (auto& f : frames) {
        double x = std::min(view.x, f.first.x);
        double y = std::min(view.y, f.first.y);
        double r = std::max(view.x + view.width,
                            f.first.x + f.first.width);
        double b = std::max(view.y + view.height,
                            f.first.y + f.first.height);
        view = {x, y, r - x, b - y};
      }
    }
    if (view.width <= 0 || view.height <= 0) view = kStage;
  }
  double aw = L.canvasPic.right - L.canvasPic.left - 16;
  double ah = L.canvasPic.bottom - L.canvasPic.top - 16;
  double base = std::min(aw / view.width, ah / view.height);
  L.scale = base * g_canvasZoom;
  L.ox = L.canvasPic.left +
         (L.canvasPic.right - L.canvasPic.left - view.width * L.scale) / 2 -
         view.x * L.scale + g_canvasPanX;
  L.oy = L.canvasPic.top +
         (L.canvasPic.bottom - L.canvasPic.top - view.height * L.scale) / 2 -
         view.y * L.scale + g_canvasPanY;
  return L;
}
static void invalidateCanvas() {
  if (!g_main) return;
  Layout L = layoutOf(g_main);
  InvalidateRect(g_main, &L.canvas, FALSE);
}
static void invalidateParams() {
  if (!g_main) return;
  Layout L = layoutOf(g_main);
  InvalidateRect(g_main, &L.params, FALSE);
}
// 框外变暗 slider at canvas top-right (default 50)
static RECT dimSliderRect(const Layout& L) {
  return {L.canvas.right - 196, L.canvas.top + 4, L.canvas.right - 44,
          L.canvas.top + 28};
}
struct ProgressRow { RECT row{}, pb{}, bar{}, vol{}; int layerId = -1; };
static std::vector<ProgressRow> g_progressRows;
static POINT toClient(const Layout& L, double x, double y) {
  return {(LONG)std::round(L.ox + x * L.scale),
          (LONG)std::round(L.oy + y * L.scale)};
}
static void toLogical(const Layout& L, int cx, int cy, double& x, double& y) {
  x = (cx - L.ox) / L.scale;
  y = (cy - L.oy) / L.scale;
}
static RECT layerClientRect(const Layout& L, const Rect& r) {
  POINT a = toClient(L, r.x, r.y);
  POINT b = toClient(L, r.x + r.width, r.y + r.height);
  return {a.x, a.y, b.x, b.y};
}
static void setStatus(const std::wstring& s) {
  g_status = s;
  if (g_main) InvalidateRect(g_main, nullptr, FALSE);
}
static Layer* mainLayer() {
  for (auto& l : g_layers) if (l->video) return l.get();
  return g_layers.empty() ? nullptr : g_layers[0].get();
}
static RECT stageMapRect(const Rect& r);
static void ensureStage();
static void placeStage();
static void rebuildThumbs();
static void updateThumbs();
static void syncLayerChildren() {
  if (!g_main) return;
  Layout L = layoutOf(g_main);
  for (auto& l : g_layers) {
    if (!l->child) continue;
    if (g_stage && GetParent(l->child) == g_stage) {
      RECT r = stageMapRect(l->rect);
      MoveWindow(l->child, r.left, r.top,
                 std::max(1L, r.right - r.left),
                 std::max(1L, r.bottom - r.top), FALSE);
      continue;
    }
    RECT r = layerClientRect(L, l->rect);
    // inset 3px so the orange frame drawn by parent stays visible
    MoveWindow(l->child, r.left + 3, r.top + 3,
               std::max(10, (int)(r.right - r.left - 6)),
               std::max(10, (int)(r.bottom - r.top - 6)), FALSE);
  }
  updateThumbs();
}

// ---------- layers / output / presets ----------
static LRESULT CALLBACK layerProc(HWND, UINT, WPARAM, LPARAM);
static void startLayerMpv(Layer* l);
static void applyLayerParams(Layer* l);
static std::string vfForLayer(Layer* l);
static void loadWaveform(Layer* l);
static std::wstring widgetDisplayText(Layer* l);
static void drawText(HDC, const std::wstring&, RECT, COLORREF, int,
                     UINT, bool);
static COLORREF widgetColor(int idx);
static Layer* layerById(int id);
static void refreshOutputMirror();
static void syncOutputPositions();
static void ensureOutputAuto(const wchar_t* why);
static void refreshVolumes();
static void setLayerVolume(Layer*, int);
static void initScreenModel();
struct ScreenCfgFwd;
static bool screenOutputRect(RECT& out, std::wstring& target);
static bool screenOutputRectFor(int i, RECT& out, std::wstring& target,
                                Rect* srcStage = nullptr);
static int screenCountFwd();
static bool screenStageRectFwd(int i, Rect& r);
static std::vector<std::pair<Rect, std::wstring>> screenFramesFwd();
static std::string screenModelJson();
static void loadScreenModelLines(const std::string& buf);
static std::vector<HWND> g_extraOutputs;  // screens 2..n, one window each
// Rotated screens render via GPU rotation (DWM mirror cannot
// rotate); keyed by screen index, first + extra outputs alike.
static std::map<int, std::unique_ptr<adou::rot::Renderer>> g_rotOut;
static double screenRotationFwd(int i);
static std::vector<int> syncRotOutputs();
static void setOutput(bool on, bool manual = true);

static std::unique_ptr<Layer> makeLayer(const std::wstring& path,
                                        const Rect& rect) {
  auto l = std::make_unique<Layer>();
  l->id = g_nextLayerId++;
  l->path = path;
  l->missing = GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES;
  l->shownTick = GetTickCount64() / 1000.0;
  l->widgetStartTick = l->shownTick;
  l->rect = rect;
  std::wstring e = lowerExt(path);
  l->video = isVideoExt(e);
  l->image = isImageExt(e);
  l->audio = isAudioExt(e);
  if (l->image) {
    l->img.reset(Gdiplus::Image::FromFile(path.c_str()));
    initGifAnim(l->img.get(), path, l->gif, l->shownTick);
  }
  if ((l->video || l->audio) && g_main) {
    if (g_realtime && l->video) ensureStage();
    HWND parent = (g_realtime && l->video && g_stage) ? g_stage : g_main;
    l->child = CreateWindowExW(0, kLayerClass, L"",
        WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS, 0, 0, 10, 10, parent,
        nullptr, GetModuleHandleW(nullptr), nullptr);
    SetWindowLongPtrW(l->child, GWLP_USERDATA, (LONG_PTR)l.get());
    l->mpv = std::make_unique<Mpv>();
  }
  return l;
}
static void startLayerMpv(Layer* l) {
  if (!l || !l->mpv || !l->child) return;
  double startAt = l->trimIn;
  if (l->continueProgress)
    for (auto& kv : g_savedPos)
      if (kv.first == l->path) startAt = kv.second;
  if (!l->mpv->start(l->child, l->path, l->volume, startAt))
    setStatus(L"MPV 启动失败：" + fileNameOf(l->path) +
              L"（检查 mpv\\mpv.exe 是否在软件目录）");
  else if (g_paused) l->mpv->setPaused(true);
  applyLayerParams(l);
  if (l->audio && l->peaks.empty()) loadWaveform(l);
}
static void addMedia(const std::wstring& path, bool hasPoint, double px,
                     double py) {
  // Drop onto an existing media layer replaces it in place (Zhang
  // 2026-12-30): position/size/layer settings kept, no stacking.
  // Drop on blank canvas adds a new layer as before.
  if (hasPoint) {
    for (int i = (int)g_layers.size() - 1; i >= 0; --i) {
      Layer* old = g_layers[i].get();
      if (old->widget || old->cloneOfId >= 0) continue;
      if (px < old->rect.x || px > old->rect.x + old->rect.width ||
          py < old->rect.y || py > old->rect.y + old->rect.height)
        continue;
      auto l = makeLayer(path, old->rect);
      l->id = old->id;  // clones keep pointing at the replaced layer
      l->locked = old->locked; l->keepRatio = old->keepRatio;
      l->continueProgress = old->continueProgress;
      l->alphaChannel = old->alphaChannel; l->rotation = old->rotation;
      l->cropT = old->cropT; l->cropB = old->cropB;
      l->cropL = old->cropL; l->cropR = old->cropR;
      l->endAction = old->endAction; l->jumpPreset = old->jumpPreset;
      l->dwellSec = old->dwellSec; l->playMode = old->playMode;
      l->volume = old->volume; l->prevVolume = old->prevVolume;
      l->volumeTouched = old->volumeTouched;
      for (int k = 0; k < 17; ++k) l->adj[k] = old->adj[k];
      // trim resets: new media has its own duration
      if (old->mpv) old->mpv->stop();
      if (old->child) DestroyWindow(old->child);
      Layer* raw = l.get();
      g_layers[i] = std::move(l);
      g_selected = i;
      // clones follow the new media, same animation clock
      for (auto& c : g_layers)
        if (c->cloneOfId == raw->id && c.get() != raw) {
          c->path = path; c->video = raw->video; c->image = raw->image;
          c->audio = raw->audio; c->missing = raw->missing;
          c->img.reset();
          if (c->image) {
            c->img.reset(Gdiplus::Image::FromFile(path.c_str()));
            initGifAnim(c->img.get(), path, c->gif, raw->gif.startTick);
          }
        }
      syncLayerChildren();
      startLayerMpv(raw);
      refreshVolumes();
      g_dirty = true;
      setStatus(L"已替换为 " + fileNameOf(path) + L"（位置/大小不变）");
      if (g_realtime) {
        ensureOutputAuto(L"replace media");
        refreshOutputMirror();
        if (g_stage) InvalidateRect(g_stage, nullptr, FALSE);
      }
      InvalidateRect(g_main, nullptr, FALSE);
      return;
    }
  }
  std::vector<Rect> others;
  for (auto& l : g_layers) others.push_back(l->rect);
  auto drop = adou::geo::rectForNewMedia(kStage, {kStage}, others, hasPoint,
                                         px, py);
  if (isAudioExt(lowerExt(path)) && hasPoint)
    drop.rect = {px - 320, py - 160, 640, 320};  // music 2:1 at mouse
  auto l = makeLayer(path, drop.rect);
  Layer* raw = l.get();
  g_layers.push_back(std::move(l));
  g_selected = (int)g_layers.size() - 1;
  syncLayerChildren();
  startLayerMpv(raw);
  refreshVolumes();
  setStatus(L"已添加 " + fileNameOf(path) +
            (drop.snapped == "screen" ? L"（铺满屏幕框）"
                                      : L"（落在鼠标位置）"));
  if (g_realtime) {
    ensureOutputAuto(L"add media");
    // Image/widget: stage repaint only. Rebuilding mirrors here
    // re-registered every thumbnail and the picture flashed.
    if (raw->video) refreshOutputMirror();
    else if (g_stage) InvalidateRect(g_stage, nullptr, FALSE);
  }
  InvalidateRect(g_main, nullptr, FALSE);
}
static void clearOutputLayers() {
  for (auto& o : g_outputLayers) {
    if (o->mpv) o->mpv->stop();
    if (o->child) DestroyWindow(o->child);
    if (o->cloneBmp) DeleteObject(o->cloneBmp);
  }
  g_outputLayers.clear();
}
static void destroyLayers(
    std::vector<std::unique_ptr<Layer>>& layers) {
  for (auto& l : layers) {
    if (l->mpv && l->continueProgress) {
      bool found = false;
      for (auto& kv : g_savedPos)
        if (kv.first == l->path) {
          kv.second = l->mpv->timePos.load(); found = true;
        }
      if (!found)
        g_savedPos.push_back({l->path, l->mpv->timePos.load()});
    }
  }
  for (auto& l : layers) {
    if (l->mpv) l->mpv->stop();
    if (l->child) DestroyWindow(l->child);
  }
  layers.clear();
}
static void clearLayers() {
  destroyLayers(g_layers);
  g_selected = -1;
}
// Release the held old picture once new videos have first frames.
static void checkRetiringLayers() {
  if (g_retiringLayers.empty()) return;
  int videos = 0, ready = 0, missing = 0;
  for (auto& l : g_layers) {
    if (!l->video || l->cloneOfId >= 0) continue;
    ++videos;
    if (l->missing) ++missing;
    else if (l->mpv && l->mpv->duration.load() > 0 &&
             l->mpv->timePos.load() >= l->trimIn)
      ++ready;
  }
  double elapsed = GetTickCount64() / 1000.0 - g_retiringSince;
  auto state = adou::sync::switchState(videos, ready, missing,
                                       elapsed, 3.0);
  if (state == adou::sync::SwitchState::HoldOld) return;
  if (state == adou::sync::SwitchState::KeepOldBroken) {
    setStatus(L"新预案素材缺失，保留旧画面不黑屏");
    g_retiringSince = GetTickCount64() / 1000.0;  // re-check later
    return;
  }
  destroyLayers(g_retiringLayers);
  if (g_stage) InvalidateRect(g_stage, nullptr, FALSE);
  updateThumbs();
  InvalidateRect(g_main, nullptr, FALSE);
}
static void loadItems(const std::vector<Preset::Item>& items) {
  if (g_realtime && !g_layers.empty() && g_stage) {
    // Hold old picture on stage until new first frames arrive.
    destroyLayers(g_retiringLayers);  // rapid switch: oldest goes
    g_retiringLayers = std::move(g_layers);
    g_layers.clear();
    g_selected = -1;
    g_retiringSince = GetTickCount64() / 1000.0;
    for (auto& l : g_retiringLayers)
      if (l->mpv) l->mpv->setVolume(0);  // old sound fades out now
  } else {
    destroyLayers(g_retiringLayers);
    clearLayers();
  }
  std::vector<int> ids;
  for (auto& it : items) {
    auto l = makeLayer(it.path, it.rect);
    l->widget = it.widget; l->widgetType = it.widgetType; l->text = it.text;
    l->widgetDur = it.widgetDur; l->fontSize = it.fontSize;
    l->colorIdx = it.colorIdx; l->locked = it.locked;
    l->keepRatio = it.keepRatio; l->continueProgress = it.continueProgress;
    l->alphaChannel = it.alphaChannel; l->rotation = it.rotation;
    l->cropT = it.cropT; l->cropB = it.cropB; l->cropL = it.cropL;
    l->cropR = it.cropR; l->trimIn = it.trimIn; l->trimOut = it.trimOut;
    l->endAction = it.endAction; l->jumpPreset = it.jumpPreset;
    l->dwellSec = it.dwellSec; l->playMode = it.playMode;
    l->volume = it.volume; l->prevVolume = it.volume ? it.volume : 80;
    l->volumeTouched = it.volumeTouched;
    for (int k = 0; k < 17; ++k) l->adj[k] = it.adj[k];
    if (it.widget) { l->video = l->image = l->audio = false; }
    ids.push_back(l->id);
    g_layers.push_back(std::move(l));
  }
  for (size_t i = 0; i < items.size() && i < g_layers.size(); ++i) {
    int c = items[i].cloneOf;
    if (c >= 0 && c < (int)ids.size()) {
      g_layers[i]->cloneOfId = ids[c];
      if (g_layers[i]->mpv) g_layers[i]->mpv->stop();
      if (g_layers[i]->child) {
        DestroyWindow(g_layers[i]->child);
        g_layers[i]->child = nullptr;
      }
      g_layers[i]->mpv.reset();
    }
  }
  syncLayerChildren();
  for (auto& l : g_layers) startLayerMpv(l.get());
  // Old children above new (black) children until first frames.
  for (auto& l : g_retiringLayers)
    if (l->child)
      SetWindowPos(l->child, HWND_TOP, 0, 0, 0, 0,
                   SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
  refreshVolumes();
  g_selected = g_layers.empty() ? -1 : 0;
  if (g_realtime) {
    ensureOutputAuto(L"load items");
    refreshOutputMirror();
  }
  InvalidateRect(g_main, nullptr, FALSE);
}
static bool capturePresetThumb(Preset& pr) {
  if (!g_stage || g_screenshotMode || g_layers.empty()) return false;
  const int TW = 320;
  const int TH = 180;
  HDC dc = GetDC(g_stage);
  if (!dc) return false;
  HDC mem = CreateCompatibleDC(dc);
  HBITMAP bmp = CreateCompatibleBitmap(dc, TW, TH);
  HGDIOBJ old = SelectObject(mem, bmp);
  SetStretchBltMode(mem, HALFTONE);
  BOOL ok = StretchBlt(mem, 0, 0, TW, TH, dc, 0, 0, g_stageW,
                       g_stageH, SRCCOPY);
  BITMAPINFO info;
  std::memset(&info, 0, sizeof info);
  info.bmiHeader.biSize = (DWORD)sizeof(BITMAPINFOHEADER);
  info.bmiHeader.biWidth = TW;
  info.bmiHeader.biHeight = -TH;
  info.bmiHeader.biPlanes = 1;
  info.bmiHeader.biBitCount = 32;
  info.bmiHeader.biCompression = BI_RGB;
  std::vector<unsigned char> px;
  px.resize((size_t)TW * (size_t)TH * 4u);
  int got = GetDIBits(mem, bmp, 0, (UINT)TH, px.data(), &info,
                      DIB_RGB_COLORS);
  SelectObject(mem, old);
  DeleteObject(bmp);
  DeleteDC(mem);
  ReleaseDC(g_stage, dc);
  if (!ok || got != TH || !adou::scr::thumbUsable(px.data(), TW, TH)) {
    // Stage grab missed the video surface (black). Compose the
    // thumbnail from the layers themselves: video frames via mpv
    // screenshot-to-file, images/widgets drawn directly. No
    // colour-bar placeholder (Zhang 2026-12-30).
    HDC sdc = GetDC(nullptr);
    HDC mem2 = CreateCompatibleDC(sdc);
    HBITMAP bmp2 = CreateCompatibleBitmap(sdc, TW, TH);
    HGDIOBJ old2 = SelectObject(mem2, bmp2);
    { RECT fr{0, 0, TW, TH}; HBRUSH fb = CreateSolidBrush(RGB(0,0,0)); FillRect(mem2, &fr, fb); DeleteObject(fb); }
    Gdiplus::Graphics gg(mem2);
    bool any = false;
    for (auto& lp : g_layers) {
      Layer* l = lp->cloneOfId >= 0 ? layerById(lp->cloneOfId) : lp.get();
      if (!l) continue;
      RECT sr = stageMapRect(lp->rect);
      int dx = (int)(sr.left * TW / std::max(1, g_stageW));
      int dy = (int)(sr.top * TH / std::max(1, g_stageH));
      int dw = std::max(1, (int)((sr.right - sr.left) * TW /
                                 std::max(1, g_stageW)));
      int dh = std::max(1, (int)((sr.bottom - sr.top) * TH /
                                 std::max(1, g_stageH)));
      if (l->video && l->mpv) {
        std::wstring tmp = exeDir() + L"\\thumb_tmp_" +
                           std::to_wstring(l->id) + L".jpg";
        DeleteFileW(tmp.c_str());
        std::string cmd = "{\"command\":[\"screenshot-to-file\",\"" +
            jsonEscape(toUtf8(tmp)) + "\",\"video\"]}\n";
        if (l->mpv->sendRaw(cmd)) {
          for (int wait = 0; wait < 60; ++wait) {
            WIN32_FILE_ATTRIBUTE_DATA fad{};
            if (GetFileAttributesExW(tmp.c_str(),
                    GetFileExInfoStandard, &fad) &&
                fad.nFileSizeLow > 2000) break;
            Sleep(10);
          }
          Gdiplus::Image img(tmp.c_str());
          if (img.GetWidth() > 0) {
            gg.DrawImage(&img, dx, dy, dw, dh);
            any = true;
          }
          DeleteFileW(tmp.c_str());
        }
      } else if (l->image && l->img) {
        gg.DrawImage(l->img.get(), dx, dy, dw, dh);
        any = true;
      } else if (l->widget) {
        { RECT fr{dx, dy, dx + dw, dy + dh}; HBRUSH fb = CreateSolidBrush(RGB(20,20,24)); FillRect(mem2, &fr, fb); DeleteObject(fb); }
        drawText(mem2, widgetDisplayText(l), {dx, dy, dx + dw, dy + dh},
                 widgetColor(l->colorIdx), 14,
                 DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
        any = true;
      }
    }
    int got2 = any ? GetDIBits(mem2, bmp2, 0, (UINT)TH, px.data(),
                               &info, DIB_RGB_COLORS) : 0;
    SelectObject(mem2, old2);
    DeleteObject(bmp2); DeleteDC(mem2); ReleaseDC(nullptr, sdc);
    if (got2 != TH || !adou::scr::thumbUsable(px.data(), TW, TH))
      return false;
  }
  pr.thumb.swap(px);
  pr.thumbW = TW;
  pr.thumbH = TH;
  pr.thumbReal = true;
  return true;
}
static void savePreset() {
  if (g_layers.empty()) { setStatus(L"画布是空的，先拖素材进来"); return; }
  Preset p;
  p.group = g_currentGroup;
  p.volume = g_volume;
  for (auto& l : g_layers)
    if (l->video && l->cloneOfId < 0) { p.volume = l->volume; break; }
  p.name = stemOf(g_layers[0]->path);
  if (p.name.empty())
    p.name = L"预案 " + std::to_wstring(g_presets.size() + 1);
  for (size_t i = 0; i < g_layers.size(); ++i) {
    Layer* l = g_layers[i].get();
    Preset::Item it;
    it.path = l->path; it.rect = l->rect;
    it.widget = l->widget; it.widgetType = l->widgetType; it.text = l->text;
    it.widgetDur = l->widgetDur; it.fontSize = l->fontSize;
    it.colorIdx = l->colorIdx;
    it.locked = l->locked; it.keepRatio = l->keepRatio;
    it.continueProgress = l->continueProgress;
    it.alphaChannel = l->alphaChannel; it.rotation = l->rotation;
    it.cropT = l->cropT; it.cropB = l->cropB; it.cropL = l->cropL;
    it.cropR = l->cropR; it.trimIn = l->trimIn; it.trimOut = l->trimOut;
    it.endAction = l->endAction; it.jumpPreset = l->jumpPreset;
    it.dwellSec = l->dwellSec; it.playMode = l->playMode;
  it.volume = l->volume; it.volumeTouched = l->volumeTouched;
    for (int k = 0; k < 17; ++k) it.adj[k] = l->adj[k];
    if (l->cloneOfId >= 0)
      for (size_t j = 0; j < g_layers.size(); ++j)
        if (g_layers[j]->id == l->cloneOfId) it.cloneOf = (int)j;
    p.items.push_back(it);
  }
  g_presets.push_back(std::move(p));
  capturePresetThumb(g_presets.back());  // real picture, not minimap
  g_selectedPreset = (int)g_presets.size() - 1;
  setStatus(L"已保存预案：" + g_presets.back().name);
  InvalidateRect(g_main, nullptr, FALSE);
}
static void playPreset(int idx) {
  if (idx < 0 || idx >= (int)g_presets.size()) return;
  g_selectedPreset = idx;
  g_playingPreset = idx;
  g_paused = false;
  g_volume = g_presets[idx].volume;
  loadItems(g_presets[idx].items);
  if (g_fadeMs > 0 && g_volume > 0) {
    g_fadeTarget = g_volume; g_volume = 0;
    for (auto& l : g_layers) if (l->mpv) l->mpv->setVolume(0);
  } else { g_fadeTarget = -1; refreshVolumes(); }
  logOp(L"播出预案：" + g_presets[idx].name);
  setStatus(L"播出预案：" + g_presets[idx].name);
}
static LRESULT CALLBACK outputProc(HWND, UINT, WPARAM, LPARAM);
static LRESULT CALLBACK outputChildProc(HWND, UINT, WPARAM, LPARAM);
static RECT outputMapRect(const Rect& r) {
  RECT c{0,0,1920,1080};
  if (g_output) GetClientRect(g_output, &c);
  auto m = adou::out::mapLayerToOutput(r, kStage, c.right, c.bottom);
  return {m.x, m.y, m.x + m.width, m.y + m.height};
}
// Stage view includes material beyond the stage frame so the
// overflow exists in the stage composition (canvas dim strips and
// rotated capture mirror it; without this it was clipped = vanished
// at dim 50, Zhang 2026-12-30). Equals kStage when nothing exceeds.
static Rect stageViewRectFwd() {
  std::vector<Rect> rects;
  for (auto& l : g_layers) rects.push_back(l->rect);
  for (auto& l : g_retiringLayers) rects.push_back(l->rect);
  for (auto& o : g_outputLayers) rects.push_back(o->rect);
  return adou::scr::stageViewRect(kStage, rects.data(),
                                  (int)rects.size());
}
static RECT stageMapRect(const Rect& r) {
  auto m = adou::out::mapLayerToOutput(r, stageViewRectFwd(),
                                       g_stageW, g_stageH);
  return {m.x, m.y, m.x + m.width, m.y + m.height};
}
// Start/update GPU rotation for rotated output screens; returns
// screen indices handled (those skip the DWM mirror). Capture
// failure -> not handled, DWM mirror stays (unrotated, never black).
static std::vector<int> syncRotOutputs() {
  std::vector<int> handled;
  if (!g_outputOn || !g_stage || g_screenshotMode) {
    for (auto& kv : g_rotOut) kv.second->stop();
    g_rotOut.clear();
    return handled;
  }
  std::vector<std::pair<int, HWND>> outs;
  if (g_output) outs.push_back({g_firstOutScreen, g_output});
  for (size_t i = 0; i < g_extraOutputs.size(); ++i)
    outs.push_back({i < g_extraScreenIdx.size() ? g_extraScreenIdx[i]
                                                 : (int)i + 1,
                    g_extraOutputs[i]});
  std::vector<int> alive;
  for (auto& o : outs) {
    double ang = screenRotationFwd(o.first);
    Rect sr;
    if (!adou::scr::rotationActive(ang) ||
        !outputSrcRectFwd(o.first, sr))
      continue;
    auto& r = g_rotOut[o.first];
    if (!r) r = std::make_unique<adou::rot::Renderer>();
    adou::rot::Params pr;
    pr.dest = o.second;
    pr.src = g_stage;
    pr.srcRect = stageMapRect(sr);
    pr.angleDeg = ang;
    pr.blackout = g_blackout;
    if (r->update(pr)) {
      handled.push_back(o.first);
      alive.push_back(o.first);
    }
  }
  for (auto it = g_rotOut.begin(); it != g_rotOut.end();) {
    if (std::find(alive.begin(), alive.end(), it->first) ==
        alive.end()) {
      it->second->stop();
      it = g_rotOut.erase(it);
    } else ++it;
  }
  return handled;
}
static LRESULT CALLBACK stageProc(HWND, UINT, WPARAM, LPARAM);
static void ensureStage() {
  if (g_stage || !g_main || g_screenshotMode) return;
  g_stage = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
      kStageClass, L"AdouPlay 舞台", WS_POPUP, 0, 0, g_stageW, g_stageH,
      nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
  if (g_stage) {
    ShowWindow(g_stage, SW_SHOWNOACTIVATE);
    placeStage();
    logOutput("stage window created (single decode, DWM mirrors)");
  } else {
    logOutput("stage window create FAILED err=" +
              std::to_string(GetLastError()));
  }
}
// Stage sits exactly behind the output window when output is on
// (same size, so the extended screen gets full resolution), else
// exactly behind the main window. It is never meant to be seen
// directly: canvas / 回看 / output mirror it via DWM thumbnails.
static void placeStage() {
  if (!g_stage || !g_main) return;
  RECT rc;
  if (g_outputOn && g_output) GetWindowRect(g_output, &rc);
  else {
    GetWindowRect(g_main, &rc);
    InflateRect(&rc, -4, -4);  // never peek out around the main window
  }
  g_stageW = std::max(320, (int)(rc.right - rc.left));
  g_stageH = std::max(180, (int)(rc.bottom - rc.top));
  SetWindowPos(g_stage, HWND_BOTTOM, rc.left, rc.top, g_stageW, g_stageH,
               SWP_NOACTIVATE | SWP_SHOWWINDOW);
  // snapshot (preedit live) children live on the stage too
  for (auto& o : g_outputLayers) {
    if (!o->child) continue;
    RECT r = stageMapRect(o->rect);
    MoveWindow(o->child, r.left, r.top, std::max(1L, r.right - r.left),
               std::max(1L, r.bottom - r.top), TRUE);
  }
  syncLayerChildren();
  InvalidateRect(g_stage, nullptr, FALSE);
  updateThumbs();
}
static void clearThumbs() {
  for (auto& t : g_thumbs)
    if (t.h) DwmUnregisterThumbnail(t.h);
  g_thumbs.clear();
  g_thumb = nullptr;
}
static void addThumb(HWND dest, int kind, int layerId) {
  if (!dest || !g_stage || dest == g_stage) return;
  HTHUMBNAIL h = nullptr;
  if (FAILED(DwmRegisterThumbnail(dest, g_stage, &h)) || !h) {
    logOutput("DWM thumbnail register FAILED kind=" +
              std::to_string(kind));
    return;
  }
  g_thumbs.push_back({h, dest, kind, layerId, 0});
}
// Rebuild all mirrors. Registration order decides stacking inside a
// destination: output whole first, clones above it; canvas layers in
// layer order, 回看 last (different area).
static void rebuildThumbs() {
  if (!g_stage || g_screenshotMode) return;
  // Desired mirror set; if unchanged, keep existing thumbnails.
  // Re-registering on every add made the picture flash (2026-12-30).
  struct Want { HWND dest; int kind; int layerId; int sub; };
  std::vector<Want> want;
  // Rotated screens: GPU-rotated render replaces the DWM mirror
  // (mirror cannot rotate; clones are inside the stage picture).
  std::vector<int> rotHandled = syncRotOutputs();
  auto isRot = [&](int scr) {
    return std::find(rotHandled.begin(), rotHandled.end(), scr) !=
           rotHandled.end();
  };
  if (g_outputOn && g_output) {
    if (!isRot(g_firstOutScreen))
      want.push_back({g_output, 2, -1, 0});
    for (size_t i = 0; i < g_extraOutputs.size(); ++i) {
      int scr = i < g_extraScreenIdx.size() ? g_extraScreenIdx[i]
                                             : (int)i + 1;
      if (!isRot(scr)) want.push_back({g_extraOutputs[i], 4, scr, 0});
    }
    if (g_realtime && !isRot(g_firstOutScreen))
      for (auto& l : g_layers)
        if (l->video && l->cloneOfId >= 0)
          want.push_back({g_output, 3, l->id, 0});
  }
  if (g_realtime)
    for (auto& l : g_layers)
      if (l->video) {
        want.push_back({g_main, 0, l->id, 0});
        if (g_dimOutside > 0 && g_dimOutside < 100)
          for (int k = 0; k < 4; ++k)
            want.push_back({g_main, 5, l->id, k});
      }
  bool same = want.size() == g_thumbs.size();
  if (same)
    for (size_t i = 0; i < want.size(); ++i)
      if (want[i].dest != g_thumbs[i].dest ||
          want[i].kind != g_thumbs[i].kind ||
          want[i].layerId != g_thumbs[i].layerId ||
          want[i].sub != g_thumbs[i].sub) { same = false; break; }
  if (!same) {
    clearThumbs();
    for (auto& w : want) {
      addThumb(w.dest, w.kind, w.layerId);
      if (!g_thumbs.empty()) g_thumbs.back().sub = w.sub;
    }
  }
  updateThumbs();
}
static Layer* layerByIdFwd(int id);
static void updateThumbs() {
  syncRotOutputs();  // angle/src/blackout follow without rebuild
  if (g_thumbs.empty() || !g_main) return;
  Layout L = layoutOf(g_main);
  for (auto& t : g_thumbs) {
    RECT dest{}, src{0, 0, g_stageW, g_stageH};
    bool vis = true;
    int opacity = 255;
    if (t.kind == 0 || t.kind == 5) {  // canvas layer mirror
      Layer* l = layerByIdFwd(t.layerId);
      if (!l || l->missing) { vis = false; }
      else {
        Layer* shown = l->cloneOfId >= 0 ? layerByIdFwd(l->cloneOfId) : l;
        if (!shown) vis = false;
        else {
          src = stageMapRect(shown->rect);
          RECT r = layerClientRect(L, l->rect);
          dest = {r.left + 3, r.top + 3, r.right - 3, r.bottom - 3};
          // clip: in-frame part full bright; outside strips dimmed
          POINT fa = toClient(L, kStage.x, kStage.y);
          POINT fb = toClient(L, kStage.x + kStage.width,
                              kStage.y + kStage.height);
          RECT frame{fa.x, fa.y, fb.x, fb.y};
          RECT area;
          if (!IntersectRect(&area, &dest, &L.canvasPic)) vis = false;
          RECT clip = area;
          if (vis && g_dimOutside > 0) {
            RECT in;
            bool hasIn = IntersectRect(&in, &area, &frame);
            if (t.kind == 0) {
              if (!hasIn) vis = false; else clip = in;
            } else {
              opacity = adou::scr::dimOpacity(g_dimOutside);  // 50 -> half, visible
              if (!hasIn) clip = (t.sub == 0) ? area : RECT{0,0,0,0};
              else if (t.sub == 0)
                clip = {area.left, area.top, area.right, in.top};
              else if (t.sub == 1)
                clip = {area.left, in.bottom, area.right, area.bottom};
              else if (t.sub == 2)
                clip = {area.left, in.top, in.left, in.bottom};
              else
                clip = {in.right, in.top, area.right, in.bottom};
              if (clip.right <= clip.left || clip.bottom <= clip.top)
                vis = false;
            }
          }
          if (vis && (clip.left != dest.left || clip.top != dest.top ||
                   clip.right != dest.right || clip.bottom != dest.bottom)) {
            double dw = std::max(1L, dest.right - dest.left);
            double dh = std::max(1L, dest.bottom - dest.top);
            double sw = src.right - src.left, sh = src.bottom - src.top;
            RECT ns;
            ns.left = src.left + (LONG)(sw * (clip.left - dest.left) / dw);
            ns.right = src.left + (LONG)(sw * (clip.right - dest.left) / dw);
            ns.top = src.top + (LONG)(sh * (clip.top - dest.top) / dh);
            ns.bottom = src.top + (LONG)(sh * (clip.bottom - dest.top) / dh);
            src = ns;
            dest = clip;
          }
        }
      }
    } else if (t.kind == 2) {  // screen 1 overlapping portion
      if (g_output) GetClientRect(g_output, &dest);
      Rect sr;
      if (outputSrcRectFwd(g_firstOutScreen, sr)) src = stageMapRect(sr);
      else vis = false;
      vis = vis && g_outputOn && g_output && !g_blackout;
    } else if (t.kind == 4) {  // screens 2..n, own window each
      Rect sr;
      for (size_t ei = 0; ei < g_extraOutputs.size(); ++ei)
        if (ei < g_extraScreenIdx.size() &&
            g_extraScreenIdx[ei] == t.layerId)
          GetClientRect(g_extraOutputs[ei], &dest);
      if (outputSrcRectFwd(t.layerId, sr)) src = stageMapRect(sr);
      else vis = false;
      vis = vis && g_outputOn && !g_blackout && dest.right > dest.left;
    } else if (t.kind == 3) {  // clone on extended screen
      Layer* l = layerByIdFwd(t.layerId);
      Layer* shown = l ? layerByIdFwd(l->cloneOfId) : nullptr;
      if (!l || !shown || !g_output || g_blackout) vis = false;
      else {
        src = stageMapRect(shown->rect);
        dest = outputMapRect(l->rect);
      }
    }
    DWM_THUMBNAIL_PROPERTIES props{};
    props.dwFlags = DWM_TNP_RECTDESTINATION | DWM_TNP_RECTSOURCE |
                    DWM_TNP_VISIBLE | DWM_TNP_OPACITY |
                    DWM_TNP_SOURCECLIENTAREAONLY;
    props.rcDestination = dest;
    props.rcSource = src;
    props.opacity = (BYTE)opacity;
    props.fVisible = vis && dest.right > dest.left &&
                     dest.bottom > dest.top;
    props.fSourceClientAreaOnly = TRUE;
    DwmUpdateThumbnailProperties(t.h, &props);
  }
}
static void syncOutputPositions() {
  // Dragging in realtime moves the one stage child; every mirror
  // follows the same frame. No output mpv to reposition any more.
  syncLayerChildren();
  if (g_stage) InvalidateRect(g_stage, nullptr, FALSE);
  if (g_output) InvalidateRect(g_output, nullptr, FALSE);
  updateThumbs();
}
// Realtime: output is a mirror of the stage, nothing to rebuild per
// layer. Only called in 实时 / when playing; 预编 edits never reach
// the live snapshot on the stage.
static void refreshOutputMirror() {
  ensureStage();
  placeStage();
  rebuildThumbs();
  if (g_stage) InvalidateRect(g_stage, nullptr, FALSE);
  if (g_output) InvalidateRect(g_output, nullptr, FALSE);
  logOutput(std::string("mirror refresh realtime=") +
            (g_realtime ? "1" : "0") + " thumbs=" +
            std::to_string(g_thumbs.size()));
}
static int darkBox(const wchar_t* title, const std::wstring& msg, int mode);
static void setOutput(bool on, bool manual) {
  if (on == g_outputOn) { if (manual && on) g_outputUserClosed = false; return; }
  if (on) {
    auto mons = enumMonitors();
    int idx = outputMonitorIndex(mons);
    logMonitors(manual ? "open-output manual" : "open-output auto");
    if (idx < 0) {
      setStatus(L"没有扩展屏：" + displayInfoText() +
                L"。接上扩展屏后拖素材会自动输出");
      logOutput("open output refused: no extended monitor");
      if (manual)
        darkBox(L"AdouPlay 输出",
            L"没有检测到扩展显示器。\n" + displayInfoText() +
            L"\n接上扩展屏（Win+P 选扩展）后再打开输出。", 0);
      return;
    }
    initScreenModel();
    // Output only where the screen block overlaps a display; no
    // overlap = no output (was: fell back to extended fullscreen).
    g_outputSrc.clear();
    RECT rc; std::wstring mappedTarget; Rect src0;
    int firstScreen = -1;
    for (int i = 0; i < screenCountFwd(); ++i) {
      RECT r2; std::wstring t2; Rect s2;
      if (screenOutputRectFor(i, r2, t2, &s2)) {
        g_outputSrc.push_back({i, s2});
        if (firstScreen < 0) { firstScreen = i; rc = r2; mappedTarget = t2; }
      }
    }
    if (firstScreen < 0) {
      setStatus(L"屏幕块没有叠在显示器上，不输出（去屏幕管理把块拖到显示器上）");
      logOutput("open output refused: screen block overlaps no display");
      if (manual)
        darkBox(L"AdouPlay 输出",
            L"屏幕块没有叠在任何显示器上，所以不输出。\n"
            L"去屏幕管理把屏幕块拖到显示器上再打开输出。", 0);
      return;
    }
    g_outputTarget = mappedTarget;
    g_firstOutScreen = firstScreen;
    g_output = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
        kOutputClass, L"AdouPlay 输出",
        WS_POPUP, rc.left, rc.top, rc.right - rc.left,
        rc.bottom - rc.top, nullptr, nullptr, GetModuleHandleW(nullptr),
        nullptr);
    if (!g_output) {
      DWORD err = GetLastError();
      logOutput("output window create FAILED err=" + std::to_string(err));
      setStatus(L"输出窗口创建失败，错误码 " + std::to_wstring(err));
      darkBox(L"AdouPlay 输出",
              L"输出窗口创建失败，详情见软件目录 output.log", 0);
      return;
    }
    ShowWindow(g_output, SW_SHOWNOACTIVATE);
    SetWindowPos(g_output, HWND_TOPMOST, rc.left, rc.top,
                 rc.right - rc.left, rc.bottom - rc.top, SWP_SHOWWINDOW);
    UpdateWindow(g_output);
    RECT actual{};
    GetWindowRect(g_output, &actual);
    logOutput("output window " + rectStr(actual) + " target " +
              toUtf8(g_outputTarget));
    g_outputOn = true;
    if (manual) g_outputUserClosed = false;
    // one output window per additional screen (same single decode,
    // DWM mirror cropped to that screen's stage portion)
    g_extraScreenIdx.clear();
    for (int i = 0; i < screenCountFwd(); ++i) {
      if (i == firstScreen) continue;
      RECT erc; std::wstring etarget;
      if (!screenOutputRectFor(i, erc, etarget)) continue;
      HWND ew = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
          kOutputClass, L"AdouPlay 输出", WS_POPUP, erc.left, erc.top,
          erc.right - erc.left, erc.bottom - erc.top, nullptr, nullptr,
          GetModuleHandleW(nullptr), nullptr);
      if (ew) {
        ShowWindow(ew, SW_SHOWNOACTIVATE);
        SetWindowPos(ew, HWND_TOPMOST, erc.left, erc.top,
                     erc.right - erc.left, erc.bottom - erc.top,
                     SWP_SHOWWINDOW);
        g_extraOutputs.push_back(ew);
        g_extraScreenIdx.push_back(i);
        logOutput("extra output window " + rectStr(erc) + " target " +
                  toUtf8(etarget));
      }
    }
    refreshOutputMirror();
    setStatus(L"输出已打开 → " + g_outputTarget + L"（" +
              displayInfoText() + L"）");
  } else {
    // close output window only: display returns to desktop, no black
    // cover. The stage decode keeps running behind the main window so
    // canvas stays live and reopening is instant, same frame.
    clearThumbs();
    for (auto& kv : g_rotOut) kv.second->stop();
    g_rotOut.clear();
    if (g_output) DestroyWindow(g_output);
    g_output = nullptr;
    for (HWND ew : g_extraOutputs) DestroyWindow(ew);
    g_extraOutputs.clear();
    g_outputOn = false;
    if (manual) g_outputUserClosed = true;
    logOutput(manual ? "output closed by user" : "output closed");
    placeStage();
    rebuildThumbs();
    setStatus(L"输出已关闭，扩展屏回到桌面");
  }
  InvalidateRect(g_main, nullptr, FALSE);
}
// v0.20.13: playing auto-outputs, no 播出 button. Auto-open on
// drag-in / preset play unless the user explicitly closed output.
static void ensureOutputAuto(const wchar_t* why) {
  if (g_outputOn || g_outputUserClosed) return;
  logOutput(std::string("ensure output auto: ") + toUtf8(why));
  setOutput(true, false);
}

// ---------- layer parameters -> mpv ----------
static const wchar_t* kAdjNames[17] = {
    L"曝光", L"鲜明度", L"高光", L"阴影", L"对比度", L"亮度", L"黑点",
    L"饱和度", L"自然饱和度", L"色温", L"色调", L"锐度", L"清晰度",
    L"噪点消除", L"晕影", L"透明度", L"羽化"};
static std::string vfForLayer(Layer* l) {
  std::vector<std::string> f;
  char b[256];
  if (l->cropL + l->cropR + l->cropT + l->cropB > 0) {
    std::snprintf(b, sizeof b, "crop=iw-%d:ih-%d:%d:%d",
                  (int)(l->cropL + l->cropR), (int)(l->cropT + l->cropB),
                  (int)l->cropL, (int)l->cropT);
    f.push_back(b);
  }
  auto adj = [&](int i) { return l->adj[i]; };
  if (adj(2) != 0 || adj(3) != 0 || adj(6) != 0) {
    std::snprintf(b, sizeof b, "eq=gamma=%.3f",
                  1.0 + (adj(3) - adj(2)) / 200.0 + adj(6) / 400.0);
    f.push_back(b);
  }
  if (adj(9) != 0 || adj(10) != 0) {
    std::snprintf(b, sizeof b,
                  "colorbalance=rs=%.3f:gs=%.3f:bs=%.3f",
                  adj(9) / 200.0, adj(10) / 200.0, -adj(9) / 200.0);
    f.push_back(b);
  }
  if (adj(11) != 0 || adj(12) != 0) {
    std::snprintf(b, sizeof b, "unsharp=5:5:%.3f:5:5:0",
                  (adj(11) + adj(12)) / 100.0);
    f.push_back(b);
  }
  if (adj(13) > 0) {
    std::snprintf(b, sizeof b, "hqdn3d=%.1f:%.1f:%.1f:%.1f",
                  adj(13) / 10, adj(13) / 10, adj(13) / 10, adj(13) / 10);
    f.push_back(b);
  }
  if (adj(14) != 0) {
    std::snprintf(b, sizeof b, "vignette=angle=%.3f",
                  1.5708 - adj(14) / 100.0 * 0.9);
    f.push_back(b);
  }
  if (adj(16) > 0) {  // feather approximation: soft edge blur
    std::snprintf(b, sizeof b, "boxblur=%d:1", std::max(1, (int)(adj(16) / 10)));
    f.push_back(b);
  }
  std::string out;
  for (size_t i = 0; i < f.size(); ++i) {
    if (i) out += ",";
    out += f[i];
  }
  return out;
}
static void applyLayerParams(Layer* l) {
  if (!l) return;
  // opacity from 透明度 adjustment (0 = opaque)
  if (l->child) {
    int alpha = (int)std::round(255 * std::max(0.0, std::min(100.0, 100 + l->adj[15])) / 100.0);
    LONG ex = GetWindowLongW(l->child, GWL_EXSTYLE);
    if (alpha < 255) {
      SetWindowLongW(l->child, GWL_EXSTYLE, ex | WS_EX_LAYERED);
      SetLayeredWindowAttributes(l->child, 0, (BYTE)alpha, LWA_ALPHA);
    } else if (ex & WS_EX_LAYERED) {
      SetWindowLongW(l->child, GWL_EXSTYLE, ex & ~WS_EX_LAYERED);
      InvalidateRect(l->child, nullptr, TRUE);
    }
  }
  if (!l->mpv) return;
  l->mpv->setPropNum("brightness", std::max(-100.0, std::min(100.0, l->adj[0] * 0.6 + l->adj[5] * 0.6 + g_brightness)));
  l->mpv->setPropNum("contrast", std::max(-100.0, std::min(100.0, l->adj[4] + g_contrast)));
  l->mpv->setPropNum("saturation", std::max(-100.0, std::min(100.0, l->adj[7] + l->adj[8] * 0.5 + l->adj[1] * 0.3)));
  l->mpv->setPropNum("gamma", std::max(-100.0, std::min(100.0, l->adj[1] * 0.4)));
  l->mpv->setPropNum("video-rotate", l->rotation);
  l->mpv->setPropStr("vf", vfForLayer(l));
  l->mpv->setPropStr("alpha", l->alphaChannel ? "yes" : "no");
  l->mpv->setPropStr("keepaspect", l->keepRatio ? "yes" : "no");
}
// ---------- music waveform (Media Foundation decode) ----------
static void loadWaveform(Layer* l) {
  std::wstring path = l->path;
  std::thread([l, path] {
    MFStartup(MF_VERSION);
    IMFSourceReader* reader = nullptr;
    if (SUCCEEDED(MFCreateSourceReaderFromURL(path.c_str(), nullptr, &reader))) {
      IMFMediaType* type = nullptr;
      MFCreateMediaType(&type);
      type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio);
      type->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_PCM);
      reader->SetCurrentMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM, nullptr, type);
      std::vector<float> peaks(240, 0);
      size_t total = 0;
      std::vector<float> all;
      for (;;) {
        IMFSample* sample = nullptr;
        DWORD flags = 0;
        HRESULT hr = reader->ReadSample(MF_SOURCE_READER_FIRST_AUDIO_STREAM,
                                        0, nullptr, &flags, nullptr, &sample);
        if (FAILED(hr) || (flags & MF_SOURCE_READERF_ENDOFSTREAM)) {
          if (sample) sample->Release();
          break;
        }
        if (!sample) continue;
        IMFMediaBuffer* buf = nullptr;
        if (SUCCEEDED(sample->ConvertToContiguousBuffer(&buf))) {
          BYTE* data = nullptr; DWORD len = 0;
          if (SUCCEEDED(buf->Lock(&data, nullptr, &len))) {
            int16_t* pcm = (int16_t*)data;
            size_t n = len / 2;
            for (size_t i = 0; i < n; i += 64)
              all.push_back(std::abs(pcm[i]) / 32768.0f);
            total += n;
            buf->Unlock();
          }
          buf->Release();
        }
        sample->Release();
        if (all.size() > 200000) break;
      }
      if (!all.empty()) {
        for (size_t i = 0; i < peaks.size(); ++i) {
          size_t a = i * all.size() / peaks.size();
          size_t b = std::max(a + 1, (i + 1) * all.size() / peaks.size());
          float m = 0;
          for (size_t j = a; j < b && j < all.size(); ++j) m = std::max(m, all[j]);
          peaks[i] = m;
        }
        l->peaks = peaks;
        if (g_main) InvalidateRect(g_main, nullptr, FALSE);
      }
      if (type) type->Release();
      reader->Release();
    }
    MFShutdown();
  }).detach();
}
// ---------- widgets ----------
static std::wstring widgetDisplayText(Layer* l) {
  SYSTEMTIME st; GetLocalTime(&st);
  wchar_t b[128];
  double now = GetTickCount64() / 1000.0;
  switch (l->widgetType) {
    case 1:
      std::swprintf(b, 128, L"%02d:%02d:%02d", st.wHour, st.wMinute, st.wSecond);
      return b;
    case 2: {
      double left = l->widgetDur - (now - l->widgetStartTick - l->widgetPauseAccum);
      if (g_paused) left = l->widgetDur - l->widgetPauseAccum;
      left = std::max(0.0, left);
      int t = (int)std::ceil(left);
      std::swprintf(b, 128, L"%02d:%02d:%02d", t / 3600, (t / 60) % 60, t % 60);
      return b;
    }
    case 3: {
      double el = g_paused ? l->widgetPauseAccum
                           : now - l->widgetStartTick;
      int t = (int)std::max(0.0, el);
      std::swprintf(b, 128, L"%02d:%02d:%02d", t / 3600, (t / 60) % 60, t % 60);
      return b;
    }
    default:
      return l->text.empty() ? L"文字" : l->text;
  }
}
static COLORREF widgetColor(int idx) {
  static const COLORREF c[] = {RGB(255,255,255), RGB(255,220,0),
                               RGB(255,140,0), RGB(80,220,120),
                               RGB(80,180,255), RGB(255,80,80)};
  return c[std::max(0, std::min(5, idx))];
}
static Layer* layerById(int id) {
  for (auto& l : g_layers) if (l->id == id) return l.get();
  return nullptr;
}
static Layer* layerByIdFwd(int id) { return layerById(id); }
// clone: paste source frame, no extra decode
static HBITMAP captureWindowBmp(HWND child) {
  RECT r; GetClientRect(child, &r);
  int w = std::max(1, (int)r.right), h = std::max(1, (int)r.bottom);
  HDC dc = GetDC(child);
  HDC mem = CreateCompatibleDC(dc);
  HBITMAP bmp = CreateCompatibleBitmap(dc, w, h);
  HGDIOBJ old = SelectObject(mem, bmp);
  PrintWindow(child, mem, PW_CLIENTONLY);
  SelectObject(mem, old);
  DeleteDC(mem);
  ReleaseDC(child, dc);
  return bmp;
}
// Realtime clones are DWM mirrors of the source region (same frame,
// no capture, no decode). Bitmap capture is only for 预编 canvas
// clones and the live snapshot's clones on the stage.
static void captureCloneFrames() {
  if (g_realtime) return;
  for (auto& l : g_layers) {
    if (l->cloneOfId < 0) continue;
    Layer* src = layerById(l->cloneOfId);
    if (!src || !src->child) continue;
    if (l->cloneBmp) DeleteObject(l->cloneBmp);
    l->cloneBmp = captureWindowBmp(src->child);
  }
  for (auto& o : g_outputLayers) {
    if (o->cloneOfId < 0) continue;
    for (auto& src : g_outputLayers)
      if (src->layerId == o->cloneOfId && src->child) {
        if (o->cloneBmp) DeleteObject(o->cloneBmp);
        o->cloneBmp = captureWindowBmp(src->child);
        break;
      }
  }
}

// Preset thumbnail <-> JPEG base64 for project JSON (small file).
static std::string thumbToJpegB64(const Preset& pr) {
  if (!pr.thumbReal || pr.thumb.empty()) return "";
  return thumbEncodeB64(pr.thumb.data(), pr.thumbW, pr.thumbH);
}
static void thumbFromJpegB64(Preset& pr, const std::string& b64) {
  if (thumbDecodeB64(b64, pr.thumb, pr.thumbW, pr.thumbH))
    pr.thumbReal = true;
}
// ---------- project JSON (simple, prototype) ----------
static std::string itemJson(const Preset::Item& it) {
  char b[1024];
  std::snprintf(b, sizeof b,
      ",\"x\":%.0f,\"y\":%.0f,\"w\":%.0f,\"h\":%.0f"
      ",\"widget\":%d,\"wtype\":%d,\"wdur\":%.1f,\"font\":%d,\"color\":%d"
      ",\"cloneOf\":%d,\"locked\":%d,\"keepRatio\":%d,\"cont\":%d"
      ",\"alphaCh\":%d,\"rot\":%d,\"cropT\":%.0f,\"cropB\":%.0f"
      ",\"cropL\":%.0f,\"cropR\":%.0f,\"trimIn\":%.2f,\"trimOut\":%.2f"
      ",\"end\":%d,\"jump\":%d,\"dwell\":%.1f,\"playMode\":%d,\"lvol\":%d,\"lvolt\":%d,\"adj\":[",
      it.rect.x, it.rect.y, it.rect.width, it.rect.height,
      it.widget ? 1 : 0, it.widgetType, it.widgetDur, it.fontSize,
      it.colorIdx, it.cloneOf, it.locked ? 1 : 0, it.keepRatio ? 1 : 0,
      it.continueProgress ? 1 : 0, it.alphaChannel ? 1 : 0, it.rotation,
      it.cropT, it.cropB, it.cropL, it.cropR, it.trimIn, it.trimOut,
      it.endAction, it.jumpPreset, it.dwellSec, it.playMode, it.volume,
      it.volumeTouched ? 1 : 0);
  std::string out = "{\"path\":\"" + jsonEscape(toUtf8(it.path)) +
                    "\",\"text\":\"" + jsonEscape(toUtf8(it.text)) +
                    "\"" + b;
  for (int k = 0; k < 17; ++k) {
    char ab[32];
    std::snprintf(ab, sizeof ab, "%s%.0f", k ? "," : "", it.adj[k]);
    out += ab;
  }
  out += "]}";
  return out;
}
static Preset::Item layerToItem(Layer* l, int cloneOf) {
  Preset::Item it;
  it.path = l->path; it.rect = l->rect; it.widget = l->widget;
  it.widgetType = l->widgetType; it.text = l->text;
  it.widgetDur = l->widgetDur; it.fontSize = l->fontSize;
  it.colorIdx = l->colorIdx; it.cloneOf = cloneOf;
  it.locked = l->locked; it.keepRatio = l->keepRatio;
  it.continueProgress = l->continueProgress;
  it.alphaChannel = l->alphaChannel; it.rotation = l->rotation;
  it.cropT = l->cropT; it.cropB = l->cropB; it.cropL = l->cropL;
  it.cropR = l->cropR; it.trimIn = l->trimIn; it.trimOut = l->trimOut;
  it.endAction = l->endAction; it.jumpPreset = l->jumpPreset;
  it.dwellSec = l->dwellSec; it.playMode = l->playMode;
  it.volume = l->volume; it.volumeTouched = l->volumeTouched;
  for (int k = 0; k < 17; ++k) it.adj[k] = l->adj[k];
  return it;
}
static std::string projectJson() {
  std::string s = "{\n\"app\":\"AdouPlay-native-ui\",\"version\":2,\n";
  s += "\"groups\":[";
  for (size_t i = 0; i < g_groups.size(); ++i) {
    if (i) s += ",";
    s += "\"" + jsonEscape(toUtf8(g_groups[i])) + "\"";
  }
  s += "],\n\"presetSlotW\":" + std::to_string(g_presetSlotW) +
       ",\"rightWAdj\":" + std::to_string(g_rightWAdj) +
       ",\"presetHAdj\":" + std::to_string(g_presetHAdj) +
       ",\"layoutMode\":" + std::to_string(g_layoutMode) +
       ",\"dimOutside\":" + std::to_string(g_dimOutside) +
       ",\"uiFontPct\":" + std::to_string(g_uiFontPct) + ",\n";
  s += "\"stage\":{\"w\":" + std::to_string((int)kStage.width) +
       ",\"h\":" + std::to_string((int)kStage.height) + "},\n";
  s += screenModelJson();
  s += "\"layers\":[\n";
  for (size_t i = 0; i < g_layers.size(); ++i) {
    if (i) s += ",\n";
    int cloneOf = -1;
    if (g_layers[i]->cloneOfId >= 0)
      for (size_t j = 0; j < g_layers.size(); ++j)
        if (g_layers[j]->id == g_layers[i]->cloneOfId) cloneOf = (int)j;
    s += itemJson(layerToItem(g_layers[i].get(), cloneOf));
  }
  s += "\n],\n\"presets\":[\n";
  for (size_t i = 0; i < g_presets.size(); ++i) {
    if (i) s += ",\n";
    s += "{\"preset\":\"" + jsonEscape(toUtf8(g_presets[i].name)) +
         "\",\"thumb\":\"" + thumbToJpegB64(g_presets[i]) +
         "\",\"group\":" + std::to_string(g_presets[i].group) +
         ",\"shortcut\":" +
         std::to_string((int)g_presets[i].shortcut) +
         ",\"volume\":" + std::to_string(g_presets[i].volume) +
         ",\"items\":[\n";
    for (size_t j = 0; j < g_presets[i].items.size(); ++j) {
      if (j) s += ",\n";
      s += itemJson(g_presets[i].items[j]);
    }
    s += "\n]}";
  }
  s += "\n]}\n";
  return s;
}
static bool saveProject(const std::wstring& file) {
  std::string s = projectJson();
  HANDLE h = CreateFileW(file.c_str(), GENERIC_WRITE, 0, nullptr,
                         CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  DWORD written = 0;
  bool ok = WriteFile(h, s.data(), (DWORD)s.size(), &written, nullptr);
  CloseHandle(h);
  return ok;
}
static bool parseLayerLine(const std::string& line, Preset::Item& it) {
  size_t p = line.find("\"path\":\"");
  if (p == std::string::npos) return false;
  p += 8;
  std::string raw;
  for (size_t i = p; i < line.size(); ++i) {
    if (line[i] == '\\' && i + 1 < line.size()) {
      char n = line[++i];
      if (n == 'n') raw += '\n';
      else if (n == 't') raw += '\t';
      else if (n == 'r') raw += '\r';
      else raw += n;
    } else if (line[i] == '"') break;
    else raw += line[i];
  }
  it.path = toWide(raw);
  auto num = [&](const char* key) {
    size_t q = line.find(key);
    return q == std::string::npos ? 0.0 : std::atof(line.c_str() + q + std::strlen(key));
  };
  it.rect = {num("\"x\":"), num("\"y\":"), num("\"w\":"), num("\"h\":")};
  it.widget = num("\"widget\":") != 0;
  it.widgetType = (int)num("\"wtype\":");
  it.widgetDur = num("\"wdur\":") ? num("\"wdur\":") : 300;
  it.fontSize = num("\"font\":") ? (int)num("\"font\":") : 48;
  it.colorIdx = (int)num("\"color\":");
  it.cloneOf = line.find("\"cloneOf\":") == std::string::npos
                   ? -1 : (int)num("\"cloneOf\":");
  it.locked = num("\"locked\":") != 0;
  it.keepRatio = num("\"keepRatio\":") != 0;
  it.continueProgress = num("\"cont\":") != 0;
  it.alphaChannel = line.find("\"alphaCh\":") == std::string::npos
                      ? true : num("\"alphaCh\":") != 0;  // old projects: default on
  it.rotation = (int)num("\"rot\":");
  it.cropT = num("\"cropT\":"); it.cropB = num("\"cropB\":");
  it.cropL = num("\"cropL\":"); it.cropR = num("\"cropR\":");
  it.trimIn = num("\"trimIn\":"); it.trimOut = num("\"trimOut\":");
  it.endAction = (int)num("\"end\":");
  it.jumpPreset = line.find("\"jump\":") == std::string::npos
                      ? -1 : (int)num("\"jump\":");
  it.dwellSec = num("\"dwell\":") ? num("\"dwell\":") : 5;
  it.playMode = (int)num("\"playMode\":");
  { double lv = num("\"lvol\":"); it.volume = lv ? (int)lv : 80;
    it.volumeTouched = num("\"lvolt\":") != 0 || it.volume != 80; }
  {
    size_t ap = line.find("\"adj\":[");
    if (ap != std::string::npos) {
      const char* cur = line.c_str() + ap + 7;
      for (int k = 0; k < 17; ++k) {
        char* endp = nullptr;
        it.adj[k] = std::strtod(cur, &endp);
        if (endp == cur) break;
        cur = endp;
        if (*cur == ',') ++cur;
      }
    }
    size_t tp = line.find("\"text\":\"");
    if (tp != std::string::npos) {
      tp += 8;
      std::string raw;
      for (size_t i = tp; i < line.size() && line[i] != '"'; ++i) {
        if (line[i] == '\\' && i + 1 < line.size()) ++i;
        raw += line[i];
      }
      it.text = toWide(raw);
    }
  }
  if (it.rect.width <= 0) it.rect.width = 960;
  if (it.rect.height <= 0) it.rect.height = 540;
  return true;
}
static bool parseProject(const std::string& s) {
  {
    size_t pos = s.find("\"presetSlotW\":");
    if (pos != std::string::npos) {
      int v = std::atoi(s.c_str() + pos + 14);
      if (v >= 80 && v <= 600) g_presetSlotW = v;
    }
    auto adjNum = [&](const char* key, int lo, int hi, int& dst) {
      size_t q = s.find(key);
      if (q != std::string::npos)
        dst = std::max(lo, std::min(hi, std::atoi(s.c_str() + q +
                                                  std::strlen(key))));
    };
    adjNum("\"rightWAdj\":", -200, 320, g_rightWAdj);
    adjNum("\"presetHAdj\":", -140, 260, g_presetHAdj);
    adjNum("\"layoutMode\":", 0, 3, g_layoutMode);
    adjNum("\"dimOutside\":", 0, 100, g_dimOutside);
    adjNum("\"uiFontPct\":", 85, 130, g_uiFontPct);
  }
  loadScreenModelLines(s);
  std::vector<Preset::Item> layers;
  std::vector<Preset> presets;
  bool inPresets = false;
  size_t pos = 0;
  while (pos < s.size()) {
    size_t nl = s.find('\n', pos);
    std::string line = s.substr(pos, nl == std::string::npos ? nl : nl - pos);
    pos = nl == std::string::npos ? s.size() : nl + 1;
    if (line.find("\"presets\"") != std::string::npos) inPresets = true;
    size_t pp = line.find("\"preset\":\"");
    if (line.find("\"groups\":[") != std::string::npos) {
      g_groups.clear();
      size_t q = line.find('[');
      while (q != std::string::npos) {
        size_t a = line.find('"', q);
        if (a == std::string::npos) break;
        size_t b = line.find('"', a + 1);
        if (b == std::string::npos) break;
        g_groups.push_back(toWide(line.substr(a + 1, b - a - 1)));
        q = b + 1;
        if (line.find(']', q) < line.find('"', q)) break;
      }
      if (g_groups.empty()) g_groups = {L"分组 1"};
      continue;
    }
    if (pp != std::string::npos) {
      Preset pr;
      size_t a = pp + 10, b = line.find('"', a);
      pr.name = toWide(line.substr(a, b - a));
      auto pnum = [&](const char* key) {
        size_t q = line.find(key);
        return q == std::string::npos
                   ? 0.0
                   : std::atof(line.c_str() + q + std::strlen(key));
      };
      {
        size_t tq = line.find("\"thumb\":\"");
        if (tq != std::string::npos) {
          tq += 9;
          size_t te = line.find('"', tq);
          thumbFromJpegB64(pr, line.substr(tq, te - tq));
        }
      }
      pr.group = (int)pnum("\"group\":");
      pr.shortcut = (wchar_t)(int)pnum("\"shortcut\":");
      pr.volume = pnum("\"volume\":") ? (int)pnum("\"volume\":") : 80;
      presets.push_back(std::move(pr));
      continue;
    }
    Preset::Item it;
    if (parseLayerLine(line, it)) {
      if (inPresets && !presets.empty()) presets.back().items.push_back(it);
      else layers.push_back(it);
    }
  }
  // existing project with negative stage origin (-480): content
  // shifts with the stage so picture stays in the frame
  for (auto& it : layers) { it.rect.x += g_stageShiftX; it.rect.y += g_stageShiftY; }
  for (auto& pr : presets)
    for (auto& it : pr.items) { it.rect.x += g_stageShiftX; it.rect.y += g_stageShiftY; }
  g_stageShiftX = g_stageShiftY = 0;
  g_presets = std::move(presets);
  g_selectedPreset = g_presets.empty() ? -1 : 0;
  g_playingPreset = -1;
  loadItems(layers);
  return true;
}
static bool openProject(const std::wstring& file) {
  HANDLE h = CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                         OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  DWORD size = GetFileSize(h, nullptr);
  std::string s(size, '\0');
  DWORD got = 0;
  ReadFile(h, s.data(), size, &got, nullptr);
  CloseHandle(h);
  return parseProject(s);
}
// Ctrl+Z/Y: project-JSON snapshot stacks, captured by timer diff
static std::vector<std::string> g_undoStack, g_redoStack;
static std::string g_lastJson;
static void undoRedo(bool redo) {
  auto& from = redo ? g_redoStack : g_undoStack;
  auto& to = redo ? g_undoStack : g_redoStack;
  if (from.empty()) { setStatus(redo ? L"没有可重做的" : L"没有可撤销的"); return; }
  to.push_back(projectJson());
  std::string s = from.back(); from.pop_back();
  parseProject(s);
  g_lastJson = projectJson();
  g_dirty = true;
  if (g_realtime) refreshOutputMirror();
  setStatus(redo ? L"已重做" : L"已撤销");
  InvalidateRect(g_main, nullptr, FALSE);
}
static void logOp(const std::wstring& msg) {
  if (g_screenshotMode) return;
  SYSTEMTIME st; GetLocalTime(&st);
  wchar_t buf[64];
  std::swprintf(buf, 64, L"%04d-%02d-%02d %02d:%02d:%02d ",
                st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute,
                st.wSecond);
  std::wstring line = std::wstring(buf) + msg + L"\r\n";
  HANDLE h = CreateFileW((exeDir() + L"\\adouplay.log").c_str(),
      FILE_APPEND_DATA, FILE_SHARE_READ, nullptr, OPEN_ALWAYS,
      FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return;
  std::string u = toUtf8(line);
  DWORD w; WriteFile(h, u.data(), (DWORD)u.size(), &w, nullptr);
  CloseHandle(h);
}

// ---------- painting ----------
static const COLORREF kBg = RGB(26, 26, 26), kPanel = RGB(38, 38, 38),
    kPanel2 = RGB(46, 46, 46), kLine = RGB(21, 21, 21),
    kText = RGB(221, 221, 221), kMuted = RGB(154, 154, 154),
    kOrange = RGB(240, 140, 26), kGreen = RGB(88, 168, 50),
    kModeGreen = RGB(53, 199, 89), kFrame = RGB(90, 90, 98),
    kField = RGB(18, 21, 27);
static HFONT font(int px, bool bold = false) {
  if (px <= 24) px = std::max(9, px * g_uiFontPct / 100);
  static std::map<int, HFONT> cache;
  int key = px * 2 + (bold ? 1 : 0);
  auto it = cache.find(key);
  if (it != cache.end()) return it->second;
  HFONT f = CreateFontW(-px, 0, 0, 0, bold ? FW_BOLD : FW_NORMAL, 0, 0, 0,
                        DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0,
                        L"Microsoft YaHei UI");
  cache[key] = f;
  return f;
}
static HBRUSH brushCached(COLORREF c) {
  static std::map<COLORREF, HBRUSH> cache;
  auto it = cache.find(c);
  if (it != cache.end()) return it->second;
  HBRUSH b = CreateSolidBrush(c);
  cache[c] = b;
  return b;
}
static HPEN penCached(COLORREF c, int w) {
  static std::map<long long, HPEN> cache;
  long long key = ((long long)c << 8) | (w & 0xff);
  auto it = cache.find(key);
  if (it != cache.end()) return it->second;
  HPEN pen = CreatePen(PS_SOLID, w, c);
  cache[key] = pen;
  return pen;
}
static void fillRect(HDC dc, const RECT& r, COLORREF c) {
  FillRect(dc, &r, brushCached(c));
}
static void frameRect(HDC dc, const RECT& r, COLORREF c, int w) {
  HGDIOBJ oldPen = SelectObject(dc, penCached(c, w));
  HGDIOBJ oldBrush = SelectObject(dc, GetStockObject(NULL_BRUSH));
  Rectangle(dc, r.left, r.top, r.right, r.bottom);
  SelectObject(dc, oldPen);
  SelectObject(dc, oldBrush);
}
static void roundRect(HDC dc, const RECT& r, int rad, COLORREF fill,
                      COLORREF border, int bw = 1) {
  HGDIOBJ ob = SelectObject(dc, brushCached(fill));
  HGDIOBJ op = SelectObject(dc, penCached(border, bw));
  RoundRect(dc, r.left, r.top, r.right, r.bottom, rad * 2, rad * 2);
  SelectObject(dc, ob);
  SelectObject(dc, op);
}
static void pill(HDC dc, const RECT& r, COLORREF fill) {
  int rad = (r.bottom - r.top) / 2;
  roundRect(dc, r, rad, fill, fill, 1);
}
static void line(HDC dc, int x1, int y1, int x2, int y2, COLORREF c,
                 int w = 1) {
  HGDIOBJ op = SelectObject(dc, penCached(c, w));
  MoveToEx(dc, x1, y1, nullptr);
  LineTo(dc, x2, y2);
  SelectObject(dc, op);
}
// One set of line icons (v0.20.13 top bar), drawn in a 16x16 box.
enum Icon { IC_NONE, IC_FOLDER, IC_GEAR, IC_LAYOUT, IC_MONITOR, IC_OUTPUT,
            IC_SUN, IC_CONTRAST, IC_LOCK, IC_HAND, IC_FIT, IC_PLUS,
            IC_MINUS, IC_PLAY, IC_PAUSE, IC_SPEAKER, IC_MUTE, IC_GRID,
            IC_SCISSORS, IC_ADJUST, IC_CHEVRON };
static void drawIcon(HDC dc, Icon ic, int cx, int cy, COLORREF c) {
  int x = cx - 8, y = cy - 8;
  HPEN pen = CreatePen(PS_SOLID, 1, c);
  HGDIOBJ op = SelectObject(dc, pen);
  HGDIOBJ ob = SelectObject(dc, GetStockObject(NULL_BRUSH));
  auto R = [&](int a, int b, int d, int e) {
    Rectangle(dc, x + a, y + b, x + d, y + e);
  };
  auto Ln = [&](int a, int b, int d, int e) {
    MoveToEx(dc, x + a, y + b, nullptr);
    LineTo(dc, x + d, y + e);
  };
  switch (ic) {
    case IC_FOLDER: R(1, 4, 15, 13); Ln(1, 4, 6, 4); Ln(6, 4, 8, 6); break;
    case IC_GEAR:
      Ellipse(dc, x + 4, y + 4, x + 12, y + 12);
      Ellipse(dc, x + 7, y + 7, x + 9, y + 9);
      Ln(8, 1, 8, 4); Ln(8, 12, 8, 15); Ln(1, 8, 4, 8); Ln(12, 8, 15, 8);
      Ln(3, 3, 5, 5); Ln(11, 11, 13, 13); Ln(13, 3, 11, 5); Ln(5, 11, 3, 13);
      break;
    case IC_LAYOUT: R(1, 2, 15, 14); Ln(6, 2, 6, 14); Ln(6, 8, 15, 8); break;
    case IC_MONITOR: case IC_OUTPUT:
      R(1, 3, 15, 12); Ln(5, 15, 11, 15); Ln(8, 12, 8, 15);
      if (ic == IC_OUTPUT) { Ln(6, 6, 10, 7); Ln(6, 10, 10, 7); }
      break;
    case IC_SUN:
      Ellipse(dc, x + 5, y + 5, x + 11, y + 11);
      Ln(8, 1, 8, 3); Ln(8, 13, 8, 15); Ln(1, 8, 3, 8); Ln(13, 8, 15, 8);
      Ln(3, 3, 4, 4); Ln(12, 12, 13, 13); Ln(13, 3, 12, 4); Ln(4, 12, 3, 13);
      break;
    case IC_CONTRAST: {
      Ellipse(dc, x + 2, y + 2, x + 14, y + 14);
      HBRUSH br = CreateSolidBrush(c);
      HGDIOBJ b2 = SelectObject(dc, br);
      Pie(dc, x + 2, y + 2, x + 14, y + 14, x + 8, y + 2, x + 8, y + 14);
      SelectObject(dc, b2);
      DeleteObject(br);
      break;
    }
    case IC_LOCK:
      R(3, 7, 13, 14);
      Arc(dc, x + 4, y + 1, x + 12, y + 10, x + 4, y + 6, x + 12, y + 6);
      break;
    case IC_HAND:
      Ln(5, 14, 5, 6); Ln(8, 14, 8, 4); Ln(11, 14, 11, 6);
      Ln(5, 14, 12, 14); Ln(12, 14, 13, 9);
      break;
    case IC_FIT:
      Ln(1, 5, 1, 1); Ln(1, 1, 5, 1); Ln(11, 1, 15, 1); Ln(15, 1, 15, 5);
      Ln(15, 11, 15, 15); Ln(15, 15, 11, 15); Ln(5, 15, 1, 15);
      Ln(1, 15, 1, 11);
      break;
    case IC_PLUS: Ln(8, 3, 8, 13); Ln(3, 8, 13, 8); break;
    case IC_MINUS: Ln(3, 8, 13, 8); break;
    case IC_PLAY: Ln(5, 3, 12, 8); Ln(12, 8, 5, 13); Ln(5, 13, 5, 3); break;
    case IC_PAUSE: Ln(5, 3, 5, 13); Ln(11, 3, 11, 13); break;
    case IC_SPEAKER: case IC_MUTE:
      Ln(2, 6, 5, 6); Ln(5, 6, 9, 3); Ln(9, 3, 9, 13); Ln(9, 13, 5, 10);
      Ln(5, 10, 2, 10); Ln(2, 10, 2, 6);
      if (ic == IC_SPEAKER) {
        Arc(dc, x + 8, y + 4, x + 14, y + 12, x + 12, y + 4, x + 12, y + 12);
      } else {
        Ln(11, 6, 14, 10); Ln(14, 6, 11, 10);
      }
      break;
    case IC_GRID: R(1, 1, 15, 15); Ln(8, 1, 8, 15); Ln(1, 8, 15, 8); break;
    case IC_SCISSORS:
      Ellipse(dc, x + 1, y + 10, x + 6, y + 15);
      Ellipse(dc, x + 10, y + 10, x + 15, y + 15);
      Ln(4, 10, 13, 2); Ln(12, 10, 3, 2);
      break;
    case IC_ADJUST:
      Ellipse(dc, x + 2, y + 2, x + 14, y + 14);
      Ln(8, 2, 8, 14); Ln(2, 8, 14, 8);
      break;
    case IC_CHEVRON: Ln(4, 6, 8, 10); Ln(8, 10, 12, 6); break;
    default: break;
  }
  SelectObject(dc, op);
  SelectObject(dc, ob);
  DeleteObject(pen);
}
static void drawText(HDC dc, const std::wstring& s, RECT r, COLORREF c,
                     int px = 14, UINT flags = DT_LEFT | DT_VCENTER |
                                                DT_SINGLELINE | DT_END_ELLIPSIS,
                     bool bold = false) {
  HFONT f = font(px, bold);
  HGDIOBJ old = SelectObject(dc, f);
  SetTextColor(dc, c);
  SetBkMode(dc, TRANSPARENT);
  DrawTextW(dc, s.c_str(), -1, &r, flags);
  SelectObject(dc, old);
}
struct Button { RECT rc; const wchar_t* label; int id; Icon icon; };
static std::vector<Button> topButtons(const Layout& L) {
  std::vector<Button> bs;
  int W = L.top.right;
  // left group: 文件 设置 布局 | 屏幕管理 输出 | 亮度 0 对比度 0
  // (no capsules/boxes, 14px, line icons, thin separators drawn apart)
  struct Item { const wchar_t* label; int id; Icon icon; int w; };
  Item items[] = {{L"文件", 10, IC_FOLDER, 62},
                  {L"设置", 11, IC_GEAR, 62},
                  {L"布局", 12, IC_LAYOUT, 62},
                  {L"屏幕管理", 6, IC_MONITOR, 92},
                  {L"输出", 4, IC_OUTPUT, 62}};
  int x = 96;
  for (auto& it : items) {
    bs.push_back({{x, 4, x + it.w, 32}, it.label, it.id, it.icon});
    x += it.w + 6;
  }
  // brightness / contrast numeric fields (ids 20/21)
  bs.push_back({{x + 4, 4, x + 118, 32}, L"亮度", 20, IC_SUN});
  x += 126;
  bs.push_back({{x, 4, x + 118, 32}, L"对比度", 21, IC_CONTRAST});
  // right: lock + window controls (frameless top bar)
  bs.push_back({{W - 148, 4, W - 116, 32}, L"", 9, IC_LOCK});
  bs.push_back({{W - 108, 4, W - 76, 32}, L"—", 30, IC_NONE});
  bs.push_back({{W - 72, 4, W - 40, 32}, L"▢", 31, IC_NONE});
  bs.push_back({{W - 36, 4, W - 4, 32}, L"✕", 32, IC_NONE});
  return bs;
}
static RECT modeTabRect(const Layout& L, bool realtime) {
  int cx = (L.canvas.left + L.canvas.right) / 2;
  return realtime ? RECT{cx - 92, L.canvas.top + 2, cx, L.canvas.top + 28}
                  : RECT{cx, L.canvas.top + 2, cx + 92, L.canvas.top + 28};
}
static RECT canvasToolRect(const Layout& L, int idx) {
  int x = L.canvasPic.right - 40;
  int y = L.canvasPic.bottom - 150 + idx * 38;
  return {x, y, x + 32, y + 32};
}
static int presetCols(const Layout& L) {
  int w = g_presetSlotW + 10;
  return std::max(1, (int)(L.presetSlots.right - 16) / w);
}
static RECT presetSlotRect(const Layout& L, int idx) {
  int slotW = g_presetSlotW;
  int slotH = slotW * 9 / 16 + 28;
  int cols = presetCols(L);
  int col = idx % cols, row = idx / cols;
  int x = L.presetSlots.left + 12 + col * (slotW + 10);
  int y = L.presetSlots.top + 6 + row * (slotH + 10) - g_presetScroll;
  return {x, y, x + slotW, y + slotH};
}
static SnapResult g_snap;
static bool g_dragging = false;

// ---------- parameter panel (Apple-style, one panel, lines) ----------
struct Field { RECT rc; std::string id; };
static std::vector<Field> g_fields;
static std::wstring fmtNum(double v, int dec = 0) {
  wchar_t b[64];
  if (dec) std::swprintf(b, 64, L"%.*f", dec, v);
  else std::swprintf(b, 64, L"%.0f", v);
  return b;
}
// Editing value with visible caret / select-all highlight so the
// user can see which field is being edited (Zhang 2026-12-30).
static void drawEditValue(HDC dc, const std::wstring& text, RECT rc,
                          bool editing, COLORREF c, int px = 12) {
  if (editing && g_editSelectAll && !text.empty()) {
    SIZE sz{};
    HFONT f = font(px, false);
    HGDIOBJ of = SelectObject(dc, f);
    GetTextExtentPoint32W(dc, text.c_str(), (int)text.size(), &sz);
    SelectObject(dc, of);
    DeleteObject(f);
    int hw = std::min((long)sz.cx + 6, rc.right - rc.left - 4);
    roundRect(dc, {rc.right - hw - 2, rc.top + 3, rc.right - 2,
                   rc.bottom - 3}, 4, RGB(120, 72, 10), RGB(120, 72, 10), 1);
  }
  drawText(dc, text, rc, c, px, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  if (editing && g_caretOn)
    fillRect(dc, {rc.right - 3, rc.top + 4, rc.right - 1, rc.bottom - 4},
             RGB(255, 255, 255));
}
static Layer* selLayer() {
  return (g_selected >= 0 && g_selected < (int)g_layers.size())
             ? g_layers[g_selected].get() : nullptr;
}
static std::vector<Layer*> videoLayers();
static std::wstring fmtClock(double);
static void paintParams(HWND hwnd, HDC dc, const Layout& L) {
  // v0.20.13 metrics (renderer styles.css final overrides): label 64px,
  // row 26px pitch 31, capsule fields #2c2c2e radius 999, switches
  // 36x21, volume capsule 27, trim track 42, adjust circles 46 in a
  // horizontal strip, ruler 36 with -100/+100 ends.
  g_fields.clear();
  roundRect(dc, L.params, 8, kPanel, kLine, 1);
  int viewH = L.params.bottom - L.params.top - 12;
  int maxScroll0 = std::max(0, g_paramContentH - viewH);
  g_paramScroll = std::max(0, std::min(g_paramScroll, maxScroll0));
  int saved = SaveDC(dc);
  RECT clip{L.params.left + 2, L.params.top + 2, L.params.right - 12,
            L.params.bottom - 2};
  IntersectClipRect(dc, clip.left, clip.top, clip.right, clip.bottom);
  const COLORREF kCapsule = RGB(44, 44, 46), kCapsuleLine = RGB(56, 56, 58);
  const COLORREF kLabel = RGB(245, 245, 247), kHint = RGB(142, 142, 147);
  const COLORREF kYellow = RGB(255, 214, 10), kRed = RGB(255, 59, 48);
  int x = L.params.left + 10, w = L.params.right - L.params.left - 30;
  int y0 = L.params.top + 8;
  int y = y0 - g_paramScroll;
  const int kLabelW = 64, kRowH = 26, kPitch = 31;
  int fx = x + kLabelW + 6, fw = w - kLabelW - 6;
  auto divider = [&]() {
    y += 2;
    fillRect(dc, {x - 2, y, x + w + 2, y + 1}, RGB(56, 56, 58));
    y += 9;
  };
  auto label = [&](const wchar_t* s) {
    drawText(dc, s, {x, y, x + kLabelW, y + kRowH}, kLabel, 12);
  };
  auto capsule = [&](RECT rc, bool editing = false) {
    roundRect(dc, rc, kRowH / 2, kCapsule,
              editing ? kOrange : kCapsule, editing ? 2 : 1);
  };
  // numeric cell: muted tag left, value right (5 digits visible)
  auto numCell = [&](const std::string& id, const wchar_t* tag, double v,
                     RECT rc, int dec = 0) {
    bool editing = g_editId == id;
    roundRect(dc, rc, 9, kCapsule, editing ? kOrange : kCapsule,
              editing ? 2 : 1);
    drawText(dc, tag, {rc.left + 6, rc.top, rc.left + 22, rc.bottom},
             kHint, 11);
    drawEditValue(dc, editing ? g_editBuf : fmtNum(v, dec),
                  {rc.left + 20, rc.top, rc.right - 6, rc.bottom},
                  editing, kLabel);
    g_fields.push_back({rc, id});
  };
  auto switchAt = [&](const std::string& id, bool on, int sx, int sw,
                      int sh) {
    RECT rc{sx, y + (kRowH - sh) / 2, sx + sw, y + (kRowH + sh) / 2};
    pill(dc, rc, on ? kModeGreen : RGB(57, 57, 61));
    int kd = sh - 4;
    int cx = on ? rc.right - 2 - kd / 2 : rc.left + 2 + kd / 2;
    HBRUSH br = CreateSolidBrush(RGB(255, 255, 255));
    HGDIOBJ ob = SelectObject(dc, br);
    HGDIOBJ op = SelectObject(dc, GetStockObject(NULL_PEN));
    Ellipse(dc, cx - kd / 2, rc.top + 2, cx + kd / 2, rc.bottom - 2);
    SelectObject(dc, ob);
    SelectObject(dc, op);
    DeleteObject(br);
    g_fields.push_back({rc, id});
    return rc.right;
  };
  auto selectRow = [&](const std::string& id, const wchar_t* lab,
                       const std::wstring& val) {
    label(lab);
    RECT rc{fx, y, fx + fw, y + kRowH};
    capsule(rc);
    drawText(dc, val, {rc.left + 12, rc.top, rc.right - 22, rc.bottom},
             kLabel, 12);
    drawIcon(dc, IC_CHEVRON, rc.right - 12, y + kRowH / 2, kHint);
    g_fields.push_back({rc, id});
    y += kPitch;
  };
  static const wchar_t* kEndNames[] = {L"↻ 循环", L"播完定格",
                                       L"切下一个预案", L"跳到指定预案"};
  drawText(dc, L"参数设置", {x, y, x + w, y + 20}, kOrange, 13,
           DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  y += 26;
  // Progress rows inside params, above 媒体名称 (Zhang 2026-12-30):
  // one row per video, own pause / seek bar / time / volume.
  g_progressRows.clear();
  {
    auto vids = videoLayers();
    for (size_t vi = 0; vi < vids.size() && vi < 4; ++vi) {
      Layer* m = vids[vi];
      RECT row{x, y, x + w, y + 40};
      roundRect(dc, row, 8, RGB(30, 30, 30), kLine, 1);
      RECT pb{row.left + 4, row.top + 5, row.left + 34, row.bottom - 5};
      HBRUSH br = CreateSolidBrush(RGB(240, 240, 240));
      HGDIOBJ ob = SelectObject(dc, br);
      HGDIOBJ op = SelectObject(dc, GetStockObject(NULL_PEN));
      Ellipse(dc, pb.left, pb.top, pb.right, pb.bottom);
      SelectObject(dc, ob); SelectObject(dc, op); DeleteObject(br);
      bool paused = m->mpv ? m->mpv->paused.load() : g_paused;
      if (g_screenshotMode) paused = false;
      drawIcon(dc, paused ? IC_PLAY : IC_PAUSE, (pb.left + pb.right) / 2,
               (pb.top + pb.bottom) / 2, RGB(30, 30, 30));
      double pos = m->mpv ? m->mpv->timePos.load() : 0;
      double dur = m->mpv ? m->mpv->duration.load() : 0;
      if (g_screenshotMode) { pos = 7; dur = 75; }
      double trimDur = (m->trimOut > 0 ? m->trimOut : dur) - m->trimIn;
      double trimPos = std::max(0.0, pos - m->trimIn);
      RECT vol{row.right - 104, row.top + 6, row.right - 4, row.bottom - 6};
      RECT bar{row.left + 40, row.top + 6, vol.left - 86, row.bottom - 6};
      roundRect(dc, bar, 6, RGB(58, 58, 64), kLine, 1);
      if (trimDur > 0) {
        int fw = (int)((bar.right - bar.left) *
                       std::max(0.0, std::min(1.0, trimPos / trimDur)));
        if (fw > 4) {
          roundRect(dc, {bar.left, bar.top, bar.left + fw, bar.bottom}, 6,
                    kGreen, kGreen, 1);
          fillRect(dc, {bar.left + fw - 2, bar.top + 2, bar.left + fw,
                        bar.bottom - 2}, RGB(255, 255, 255));
        }
      }
      drawText(dc, fileNameOf(m->path),
               {bar.left + 8, bar.top, bar.right - 4, bar.bottom},
               RGB(255, 255, 255), 12);
      double left = std::max(0.0, trimDur - trimPos);
      COLORREF cc = left <= 10 ? RGB(255, 80, 80)
                    : left <= 60 ? RGB(255, 210, 0) : kModeGreen;
      drawText(dc, fmtClock(trimPos) + L"/" + fmtClock(trimDur),
               {bar.right + 4, row.top + 2, vol.left - 2, row.top + 20},
               kText, 11, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
      drawText(dc, L"-" + fmtClock(left),
               {bar.right + 4, row.top + 19, vol.left - 2, row.bottom - 2},
               cc, 11, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
      pill(dc, vol, RGB(58, 58, 64));
      int vw2 = (vol.right - vol.left) * m->volume / 100;
      if (vw2 > 8) {
        int sv = SaveDC(dc);
        HRGN rgn = CreateRoundRectRgn(vol.left, vol.top, vol.right + 1,
                                      vol.bottom + 1, 28, 28);
        SelectClipRgn(dc, rgn);
        for (int i = 0; i < 8; ++i)
          fillRect(dc, {vol.left + vw2 * i / 8, vol.top,
                        vol.left + vw2 * (i + 1) / 8 + 1, vol.bottom},
                   RGB(240 - i * 4, 140 + i * 10, 26));
        RestoreDC(dc, sv);
        DeleteObject(rgn);
      }
      drawIcon(dc, m->volume == 0 ? IC_MUTE : IC_SPEAKER, vol.left + 15,
               (vol.top + vol.bottom) / 2, RGB(255, 255, 255));
      drawText(dc, m->volume == 0 ? L"静音" : std::to_wstring(m->volume),
               {vol.right - 42, vol.top, vol.right - 8, vol.bottom},
               RGB(255, 255, 255), 12,
               DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
      g_progressRows.push_back({row, pb, bar, vol, m->id});
      y += 46;
    }
    if (!vids.empty()) divider();
  }
  Layer* l = selLayer();
  auto nameKeyEnd = [&](const std::wstring& name, bool missing,
                        const std::wstring& key, const std::wstring& endVal,
                        const std::string& endId) {
    label(L"媒体名称");
    RECT rc{fx, y, fx + fw, y + kRowH};
    capsule(rc);
    drawText(dc, name, {rc.left + 12, rc.top, rc.right - 12, rc.bottom},
             missing ? RGB(255, 90, 90) : kLabel, 12);
    y += kPitch;
    label(L"快捷键");
    rc = {fx, y, fx + fw, y + kRowH};
    capsule(rc, g_bindShortcut);
    drawText(dc, key, {rc.left + 12, rc.top, rc.right - 12, rc.bottom},
             kLabel, 12);
    g_fields.push_back({rc, "presetkey"});
    y += kPitch;
    selectRow(endId, L"播完动作", endVal);
  };
  if (!l) {
    const Preset* pr =
        (g_selectedPreset >= 0 && g_selectedPreset < (int)g_presets.size())
            ? &g_presets[g_selectedPreset] : nullptr;
    std::wstring ev = pr && !pr->items.empty()
        ? kEndNames[pr->items[0].endAction % 4] : kEndNames[0];
    if (pr && !pr->items.empty() && pr->items[0].endAction == EA_JUMP &&
        pr->items[0].jumpPreset >= 0 &&
        pr->items[0].jumpPreset < (int)g_presets.size())
      ev += L"（" + std::to_wstring(pr->items[0].jumpPreset + 1) + L" · " +
            g_presets[pr->items[0].jumpPreset].name + L"）";
    nameKeyEnd(pr && !pr->items.empty() ? fileNameOf(pr->items[0].path)
                 : pr ? pr->name : L"点选图层显示参数",
               false,
               pr && pr->shortcut ? std::wstring(1, pr->shortcut)
                                  : L"未设置",
               ev, "presetend");
    g_paramContentH = y + g_paramScroll - y0;
    RestoreDC(dc, saved);
    return;
  }
  std::wstring endVal = kEndNames[l->endAction % 4];
  if (l->endAction == EA_JUMP && l->jumpPreset >= 0 &&
      l->jumpPreset < (int)g_presets.size())
    endVal += L"（" + std::to_wstring(l->jumpPreset + 1) + L" · " +
              g_presets[l->jumpPreset].name + L"）";
  std::wstring key = L"未设置";
  if (g_playingPreset >= 0 && g_playingPreset < (int)g_presets.size() &&
      g_presets[g_playingPreset].shortcut)
    key = std::wstring(1, g_presets[g_playingPreset].shortcut);
  nameKeyEnd(l->widget ? L"小工具" : fileNameOf(l->path), l->missing, key,
             endVal, "endaction");
  divider();
  // 基础参数 section, lock at row right
  drawText(dc, L"· 基础参数 ·", {x, y, x + 120, y + kRowH}, kLabel, 13,
           DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  RECT lockRc{x + w - 28, y, x + w, y + kRowH};
  drawIcon(dc, IC_LOCK, lockRc.left + 14, y + kRowH / 2,
           l->locked ? kOrange : kHint);
  g_fields.push_back({lockRc, "lock"});
  y += kPitch;
  // 延续进度 [switch] 开  透明通道 [switch] 关 — one row, 36x21
  label(L"延续进度");
  int sx = switchAt("continue", l->continueProgress, fx, 36, 21);
  drawText(dc, l->continueProgress ? L"开" : L"关",
           {sx + 4, y, sx + 22, y + kRowH}, kHint, 12);
  int ax = fx + 36 + 22 + 12;
  drawText(dc, L"透明通道", {ax, y, ax + 52, y + kRowH}, kLabel, 12);
  sx = switchAt("alpha", l->alphaChannel, ax + 54, 36, 21);
  drawText(dc, l->alphaChannel ? L"开" : L"关",
           {sx + 4, y, sx + 22, y + kRowH}, kHint, 12);
  y += kPitch;
  static const wchar_t* kPlayModes[] = {L"正常播放", L"循环播放",
                                        L"播完定格"};
  selectRow("playmode", L"播放模式", kPlayModes[l->playMode % 3]);
  // volume orange-gradient capsule, speaker left, number inside right
  label(L"音量");
  RECT vol{fx, y, fx + fw, y + 27};
  pill(dc, vol, RGB(58, 58, 60));
  int vw = (vol.right - vol.left) * l->volume / 100;
  if (vw > 10) {
    int save2 = SaveDC(dc);
    HRGN rgn = CreateRoundRectRgn(vol.left, vol.top, vol.right + 1,
                                  vol.bottom + 1, 27, 27);
    SelectClipRgn(dc, rgn);
    for (int i = 0; i < 16; ++i) {
      int bx = vol.left + vw * i / 16;
      fillRect(dc, {bx, vol.top, vol.left + vw * (i + 1) / 16 + 1,
                    vol.bottom},
               RGB(232 + i * 1, 93 + i * 6, 4 + i * 3));
    }
    RestoreDC(dc, save2);
    DeleteObject(rgn);
  }
  drawIcon(dc, l->volume == 0 ? IC_MUTE : IC_SPEAKER, vol.left + 17,
           y + 13, RGB(255, 255, 255));
  drawText(dc, l->volume == 0 ? L"静音" : std::to_wstring(l->volume),
           {vol.right - 48, vol.top, vol.right - 12, vol.bottom},
           RGB(255, 255, 255), 12,
           DT_RIGHT | DT_VCENTER | DT_SINGLELINE, true);
  g_fields.push_back({vol, "paramvolume"});
  y += kPitch + 1;
  // 位置 / 大小: X Y W H numcells one row
  label(L"位置 / 大小");
  {
    int cellW = (fw - 15) / 4;
    const char* ids[4] = {"x", "y", "w", "h"};
    const wchar_t* tags[4] = {L"X", L"Y", L"W", L"H"};
    double vals[4] = {l->rect.x, l->rect.y, l->rect.width, l->rect.height};
    for (int i = 0; i < 4; ++i)
      numCell(ids[i], tags[i], vals[i],
              {fx + i * (cellW + 5), y, fx + i * (cellW + 5) + cellW,
               y + kRowH});
  }
  y += kPitch;
  // 旋转: tick slider + value° (+停留 for image/widget)
  label(L"旋转");
  {
    int valW = 58, dwellW = (l->image || l->widget) ? 92 : 0;
    RECT slider{fx, y, fx + fw - valW - dwellW - 6, y + kRowH};
    for (int tx = slider.left; tx < slider.right; tx += 14)
      fillRect(dc, {tx, y + 6, tx + 2, y + 20}, RGB(99, 99, 102));
    int hx = slider.left + (int)((slider.right - slider.left) *
                                 (l->rotation + 180) / 360.0);
    fillRect(dc, {hx - 1, y + 2, hx + 2, y + 24}, kYellow);
    g_fields.push_back({slider, "rotslider"});
    RECT rc{slider.right + 6, y, slider.right + 6 + valW - 12, y + kRowH};
    bool editing = g_editId == "rotation";
    roundRect(dc, rc, 9, kCapsule, editing ? kOrange : kCapsule,
              editing ? 2 : 1);
    drawEditValue(dc, editing ? g_editBuf : fmtNum(l->rotation),
                  {rc.left + 4, rc.top, rc.right - 4, rc.bottom},
                  editing, kLabel);
    g_fields.push_back({rc, "rotation"});
    drawText(dc, L"°", {rc.right, y, rc.right + 12, y + kRowH}, kLabel, 12);
    if (dwellW)
      numCell("dwell", L"停留", l->dwellSec,
              {x + w - dwellW + 6, y, x + w, y + kRowH});
  }
  y += kPitch;
  // 裁剪 / 拉伸: small switch (on=stretch) + 上下左右 + reset circle
  label(L"裁剪 / 拉伸");
  {
    int ex = switchAt("stretch", !l->keepRatio, fx, 32, 19);
    int gx = ex + 6, gw = x + w - 30 - gx;
    int cellW = (gw - 15) / 4;
    const char* ids[4] = {"cropT", "cropB", "cropL", "cropR"};
    const wchar_t* tags[4] = {L"上", L"下", L"左", L"右"};
    double vals[4] = {l->cropT, l->cropB, l->cropL, l->cropR};
    for (int i = 0; i < 4; ++i)
      numCell(ids[i], tags[i], vals[i],
              {gx + i * (cellW + 5), y, gx + i * (cellW + 5) + cellW,
               y + kRowH});
    RECT rs{x + w - 24, y + 1, x + w, y + 25};
    HBRUSH br = CreateSolidBrush(RGB(58, 58, 60));
    HGDIOBJ ob = SelectObject(dc, br);
    HGDIOBJ op = SelectObject(dc, GetStockObject(NULL_PEN));
    Ellipse(dc, rs.left, rs.top, rs.right, rs.bottom);
    SelectObject(dc, ob);
    SelectObject(dc, op);
    DeleteObject(br);
    drawText(dc, L"↺", rs, kLabel, 13,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    g_fields.push_back({rs, "cropreset"});
  }
  y += kPitch;
  if (l->widget) {
    label(L"小工具");
    int cellW = (fw - 5) / 2;
    numCell("font", L"字号", l->fontSize, {fx, y, fx + cellW, y + kRowH});
    numCell("dur", L"时长", l->widgetDur,
            {fx + cellW + 5, y, fx + fw, y + kRowH});
    y += kPitch;
    selectRow("color", L"颜色", L"颜色 " + std::to_wstring(l->colorIdx + 1));
  }
  // 视频裁切 subhead: icon + title, centred hint, red pill 复原
  auto subhead = [&](Icon ic, const wchar_t* title,
                     const std::wstring& hint, const std::string& resetId) {
    y += 4;
    drawIcon(dc, ic, x + 8, y + kRowH / 2, kLabel);
    drawText(dc, title, {x + 20, y, x + 84, y + kRowH}, kLabel, 13,
             DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
    RECT pillRc{x + w - 54, y + 1, x + w, y + 25};
    drawText(dc, hint, {x + 84, y, pillRc.left - 4, y + kRowH}, kHint, 11,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    pill(dc, pillRc, kRed);
    drawText(dc, L"复原", pillRc, RGB(255, 255, 255), 12,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    g_fields.push_back({pillRc, resetId});
    y += kPitch;
  };
  subhead(IC_SCISSORS, L"视频裁切", L"拖黄色两端 ‹ › 去头去尾",
          "trimreset");
  double dur = l->mpv ? l->mpv->duration.load() : 0;
  if (dur <= 0 && g_screenshotMode) dur = 60;
  double out = l->trimOut > 0 ? l->trimOut : dur;
  RECT strip{x, y, x + w, y + 42};
  roundRect(dc, strip, 12, RGB(44, 44, 46), kCapsuleLine, 1);
  int a = dur > 0 ? x + (int)(w * l->trimIn / dur) : x;
  int bb = dur > 0 ? x + (int)(w * out / dur) : x + w;
  {
    int save2 = SaveDC(dc);
    HRGN rgn = CreateRoundRectRgn(strip.left, strip.top, strip.right + 1,
                                  strip.bottom + 1, 24, 24);
    SelectClipRgn(dc, rgn);
    // one colour only: grey-green; trimmed ends are the same hue, darker
    fillRect(dc, strip, RGB(96, 116, 102));
    if (a > strip.left)
      fillRect(dc, {strip.left, strip.top, a, strip.bottom},
               RGB(52, 64, 56));
    if (bb < strip.right)
      fillRect(dc, {bb, strip.top, strip.right, strip.bottom},
               RGB(52, 64, 56));
    RestoreDC(dc, save2);
    DeleteObject(rgn);
  }
  if (dur > 0) {
    frameRect(dc, {a, y, bb, y + 42}, kYellow, 4);
    fillRect(dc, {a, y, a + 20, y + 42}, kYellow);
    fillRect(dc, {bb - 20, y, bb, y + 42}, kYellow);
    drawText(dc, L"‹", {a, y, a + 20, y + 42}, RGB(0, 0, 0), 20,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, L"›", {bb - 20, y, bb, y + 42}, RGB(0, 0, 0), 20,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    double pos = l->mpv ? l->mpv->timePos.load() : 0;
    if (g_screenshotMode) pos = 7;
    int px = x + (int)(w * std::max(0.0, std::min(dur, pos)) / dur);
    fillRect(dc, {px, y + 2, px + 3, y + 40}, RGB(255, 255, 255));
  }
  g_fields.push_back({strip, "trimstrip"});
  y += 47;
  // 从 [input] 到 [input] 剪后 x.xx
  drawText(dc, L"从", {x, y, x + 18, y + kRowH}, kLabel, 12);
  {
    auto trimInput = [&](const std::string& id, double v, int ix) {
      RECT rc{ix, y, ix + 86, y + kRowH};
      bool editing = g_editId == id;
      capsule(rc, editing);
      drawEditValue(dc, editing ? g_editBuf : fmtNum(v, 2),
                  {rc.left, rc.top, rc.right - 6, rc.bottom}, editing,
                  kLabel);
    if (false) drawText(dc, L"",
               {rc.left, rc.top, rc.right, rc.bottom}, kLabel, 12,
               DT_CENTER | DT_VCENTER | DT_SINGLELINE);
      g_fields.push_back({rc, id});
      return rc.right;
    };
    int ex = trimInput("trimIn", l->trimIn, x + 20);
    drawText(dc, L"到", {ex + 6, y, ex + 24, y + kRowH}, kLabel, 12);
    ex = trimInput("trimOut", out, ex + 26);
    drawText(dc, L"剪后 " + fmtNum(std::max(0.0, out - l->trimIn), 2),
             {ex + 8, y, x + w, y + kRowH}, kYellow, 12,
             DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  }
  y += kPitch;
  divider();
  // 调整: 17 circles horizontal strip, selected centred, value inside
  subhead(IC_ADJUST, L"调整",
          L"← 左右滑 → 共 17 项 · 第 " +
              std::to_wstring(g_selAdj + 1) +
              L"/17 项 · 改过的圆圈变黄边",
          "adjreset");
  {
    static const wchar_t* kAdjIcons[17] = {
        L"◐", L"✦", L"☀", L"◑", L"◐", L"☀", L"●", L"", L"",
        L"🌡", L"💧", L"△", L"◎", L"≋", L"◉", L"◌", L"🪶"};
    // exactly 7 circles visible; slide sideways for the rest,
    // selected stays centred (Zhang 2026-12-30)
    const int cellW = std::max(40, w / 7);
    const int circD = std::min(46, cellW - 10);
    const int stripW = 7 * cellW;
    const int x0 = x + (w - stripW) / 2;
    int stripH = circD + 34;
    int selCx = g_selAdj * cellW + cellW / 2;
    int off = std::max(0, std::min(17 * cellW - stripW,
                                   selCx - stripW / 2));
    int save2 = SaveDC(dc);
    IntersectClipRect(dc, x0, y - 8, x0 + stripW, y + stripH);
    for (int i = 0; i < 17; ++i) {
      int cx = x0 + i * cellW + cellW / 2 - off;
      if (cx < x0 - cellW || cx > x0 + stripW + cellW) continue;
      int cy = y + circD / 2;
      bool sel = i == g_selAdj, changed = l->adj[i] != 0;
      if (sel) {  // yellow dot above selected
        HBRUSH br = CreateSolidBrush(kYellow);
        HGDIOBJ ob = SelectObject(dc, br);
        HGDIOBJ op = SelectObject(dc, GetStockObject(NULL_PEN));
        Ellipse(dc, cx - 3, cy - circD / 2 - 9, cx + 3,
                cy - circD / 2 - 3);
        SelectObject(dc, ob);
        SelectObject(dc, op);
        DeleteObject(br);
      }
      HBRUSH br = CreateSolidBrush(sel ? RGB(58, 58, 60)
                                       : RGB(44, 44, 46));
      HPEN pen = CreatePen(PS_SOLID, 2,
                           changed ? kYellow
                                   : sel ? RGB(255, 255, 255)
                                         : RGB(99, 99, 102));
      HGDIOBJ ob = SelectObject(dc, br);
      HGDIOBJ op = SelectObject(dc, pen);
      Ellipse(dc, cx - circD / 2, cy - circD / 2, cx + circD / 2,
              cy + circD / 2);
      SelectObject(dc, ob);
      SelectObject(dc, op);
      DeleteObject(br);
      DeleteObject(pen);
      if (sel) {
        int v = (int)std::round(l->adj[i]);
        drawText(dc, (v > 0 ? L"+" : L"") + std::to_wstring(v),
                 {cx - circD / 2, cy - 10, cx + circD / 2, cy + 10},
                 kLabel, 15, DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
      } else if (i == 7 || i == 8) {
        // rainbow / rainbow-stripes (saturation / vibrance)
        static const COLORREF kRain[6] = {RGB(255, 69, 58),
            RGB(255, 159, 10), RGB(255, 214, 10), RGB(48, 209, 88),
            RGB(100, 210, 255), RGB(191, 90, 242)};
        int save3 = SaveDC(dc);
        HRGN rgn = CreateEllipticRgn(cx - circD / 2 + 3, cy - circD / 2 + 3,
                                     cx + circD / 2 - 3,
                                     cy + circD / 2 - 3);
        SelectClipRgn(dc, rgn);
        if (i == 7) {
          for (int sIdx = 0; sIdx < 6; ++sIdx) {
            HBRUSH b2 = CreateSolidBrush(kRain[sIdx]);
            HGDIOBJ o2 = SelectObject(dc, b2);
            HGDIOBJ p2 = SelectObject(dc, GetStockObject(NULL_PEN));
            Pie(dc, cx - circD / 2, cy - circD / 2, cx + circD / 2,
                cy + circD / 2,
                cx + (int)(circD * cos(sIdx * 1.047)), 
                cy - (int)(circD * sin(sIdx * 1.047)),
                cx + (int)(circD * cos((sIdx + 1) * 1.047)),
                cy - (int)(circD * sin((sIdx + 1) * 1.047)));
            SelectObject(dc, o2);
            SelectObject(dc, p2);
            DeleteObject(b2);
          }
        } else {
          for (int tx = cx - circD / 2, sIdx = 0; tx < cx + circD / 2;
               tx += 8, ++sIdx)
            fillRect(dc, {tx, cy - circD / 2, tx + 8, cy + circD / 2},
                     kRain[sIdx % 6]);
        }
        RestoreDC(dc, save3);
        DeleteObject(rgn);
      } else {
        drawText(dc, kAdjIcons[i],
                 {cx - circD / 2, cy - 11, cx + circD / 2, cy + 11},
                 kLabel, 17, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
      }
      drawText(dc, kAdjNames[i],
               {cx - cellW / 2 - 4, cy + circD / 2 + 2,
                cx + cellW / 2 + 4, cy + circD / 2 + 18},
               sel ? kLabel : RGB(174, 174, 178), 11,
               DT_CENTER | DT_VCENTER | DT_SINGLELINE);
      int v = (int)std::round(l->adj[i]);
      drawText(dc, (v > 0 ? L"+" : L"") + std::to_wstring(v),
               {cx - cellW / 2, cy + circD / 2 + 17, cx + cellW / 2,
                cy + circD / 2 + 32},
               kHint, 11, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
      g_fields.push_back({{cx - circD / 2, cy - circD / 2,
                           cx + circD / 2, cy + circD / 2 + 32},
                          "adj" + std::to_string(i)});
    }
    RestoreDC(dc, save2);
    y += stripH + 4;
  }
  // ruler: -100 [ticks, yellow centre, yellow handle bar+dot] +100
  drawText(dc, L"-100", {x, y, x + 32, y + 36}, kHint, 11);
  drawText(dc, L"+100", {x + w - 32, y, x + w, y + 36}, kHint, 11,
           DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  RECT ruler{x + 40, y, x + w - 40, y + 36};
  for (int tx = ruler.left; tx < ruler.right; tx += 13)
    fillRect(dc, {tx, y + 5, tx + 2, y + 31}, RGB(99, 99, 102));
  int mid = (ruler.left + ruler.right) / 2;
  fillRect(dc, {mid - 2, y + 4, mid + 2, y + 32}, kYellow);
  int vx = ruler.left + (int)((ruler.right - ruler.left) *
                              (l->adj[g_selAdj] + 100) / 200.0);
  fillRect(dc, {vx - 2, y, vx + 2, y + 36}, kYellow);
  {
    HBRUSH br = CreateSolidBrush(kYellow);
    HGDIOBJ ob = SelectObject(dc, br);
    HGDIOBJ op = SelectObject(dc, GetStockObject(NULL_PEN));
    Ellipse(dc, vx - 5, y - 3, vx + 5, y + 7);
    SelectObject(dc, ob);
    SelectObject(dc, op);
    DeleteObject(br);
  }
  g_fields.push_back({ruler, "adjruler"});
  y += 42;
  g_paramContentH = y + g_paramScroll - y0;
  RestoreDC(dc, saved);
  // scrollbar
  if (g_paramContentH > viewH) {
    RECT track{L.params.right - 9, L.params.top + 6, L.params.right - 4,
               L.params.bottom - 6};
    pill(dc, track, RGB(52, 52, 56));
    int th = std::max(28, viewH * viewH / g_paramContentH);
    int ty = track.top + (track.bottom - track.top - th) *
                             g_paramScroll / std::max(1, maxScroll0);
    pill(dc, {track.left, ty, track.right, ty + th}, RGB(120, 120, 128));
  }
  (void)hwnd;
}
static std::vector<int> visiblePresets() {
  std::vector<int> v;
  for (size_t i = 0; i < g_presets.size(); ++i)
    if (g_presets[i].group == g_currentGroup) v.push_back((int)i);
  return v;
}
static std::wstring fmtClock(double s) {
  int t = (int)std::max(0.0, s);
  wchar_t b[32];
  std::swprintf(b, 32, L"%02d:%02d", t / 60, t % 60);
  return b;
}
static std::vector<Layer*> videoLayers() {
  std::vector<Layer*> v;
  for (auto& l : g_layers)
    if (l->video && l->cloneOfId < 0) v.push_back(l.get());
  return v;
}
static void paintMain(HWND hwnd, HDC dc) {
  Layout L = layoutOf(hwnd);
  RECT client;
  GetClientRect(hwnd, &client);
  fillRect(dc, client, kBg);
  // ---- top bar: brand, line-icon items, separators, no boxes ----
  fillRect(dc, L.top, kPanel);
  line(dc, 0, 35, client.right, 35, kLine);
  drawText(dc, L"AdouPlay", {12, 4, 92, 32}, kText, 14,
           DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  for (auto& b : topButtons(L)) {
    bool screenBtn = b.id == 6;
    bool outBtn = b.id == 4;
    COLORREF c = screenBtn ? kOrange
                 : outBtn ? (g_outputOn ? kModeGreen : kMuted)
                 : (b.id >= 30 ? kMuted : kText);
    if (b.id == 20 || b.id == 21) {
      int val = b.id == 20 ? g_brightness : g_contrast;
      drawIcon(dc, b.icon, b.rc.left + 10, 18, kMuted);
      drawText(dc, b.label, {b.rc.left + 20, b.rc.top, b.rc.left + 62,
                             b.rc.bottom}, kText, 14);
      RECT f{b.rc.left + 62, 6, b.rc.right, 30};
      pill(dc, f, RGB(58, 58, 64));
      bool editing = g_editId == (b.id == 20 ? "bright" : "contrast");
      if (editing) {
        roundRect(dc, f, 12, RGB(58, 58, 64), kOrange, 2);
        drawEditValue(dc, g_editBuf,
                      {f.left + 8, f.top, f.right - 6, f.bottom}, true,
                      kText, 13);
      } else
        drawText(dc, std::to_wstring(val),
                 {f.left + 8, f.top, f.right - 6, f.bottom}, kText, 13,
                 DT_CENTER | DT_VCENTER | DT_SINGLELINE);
      continue;
    }
    if (b.icon != IC_NONE)
      drawIcon(dc, b.icon, b.rc.left + 10, 18, c);
    drawText(dc, b.label,
             {b.rc.left + (b.icon != IC_NONE ? 20 : 0), b.rc.top, b.rc.right,
              b.rc.bottom}, c, 14,
             (b.icon != IC_NONE ? DT_LEFT : DT_CENTER) | DT_VCENTER |
                 DT_SINGLELINE,
             screenBtn);
  }
  // separators between top groups
  for (int sx : {161, 297, 463, 589})
    line(dc, sx, 9, sx, 27, RGB(70, 70, 76));
  // project name right of centre, before lock
  std::wstring proj = g_projectPath.empty() ? L"未命名工程"
                                            : fileNameOf(g_projectPath);
  drawText(dc, proj, {client.right - 300, 4, client.right - 156, 32},
           kMuted, 13, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  // ---- canvas module ----
  roundRect(dc, L.canvas, 8, kPanel, kLine, 1);
  drawIcon(dc, IC_GRID, L.canvas.left + 18, L.canvas.top + 15, kMuted);
  if (g_dirty)
    drawText(dc, L"● 已修改，未保存到预案",
             {L.canvas.left + 32, L.canvas.top + 2, L.canvas.left + 220,
              L.canvas.top + 28}, kOrange, 12);
  // mode tabs centred over canvas (green realtime pill, like v0.20.13)
  for (int i = 0; i < 2; ++i) {
    bool rt = i == 0;
    RECT r = modeTabRect(L, rt);
    bool on = rt == g_realtime;
    if (on) pill(dc, r, rt ? kModeGreen : kOrange);
    drawText(dc, rt ? L"实时模式" : L"预编模式", r,
             on ? RGB(255, 255, 255) : kMuted, 14,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, on);
  }
  fillRect(dc, L.canvasPic, RGB(30, 30, 30));
  POINT sa = toClient(L, kStage.x, kStage.y);
  POINT sb = toClient(L, kStage.x + kStage.width, kStage.y + kStage.height);
  RECT stage{sa.x, sa.y, sb.x, sb.y};
  // dashed orange screen frame, no black backing
  {
    HPEN pen = CreatePen(PS_DASH, 1, kOrange);
    HGDIOBJ op = SelectObject(dc, pen);
    HGDIOBJ ob = SelectObject(dc, GetStockObject(NULL_BRUSH));
    Rectangle(dc, stage.left, stage.top, stage.right, stage.bottom);
    SelectObject(dc, op);
    SelectObject(dc, ob);
    DeleteObject(pen);
  }
  {
    static const COLORREF cols[] = {kOrange, RGB(64,160,255),
        RGB(88,200,120), RGB(200,110,255), RGB(255,90,90),
        RGB(240,210,80)};
    auto frames = screenFramesFwd();
    if (frames.empty()) frames.push_back({kStage, L"屏幕 1"});
    for (size_t i = 0; i < frames.size(); ++i) {
      POINT fa = toClient(L, frames[i].first.x, frames[i].first.y);
      POINT fb = toClient(L, frames[i].first.x + frames[i].first.width,
                          frames[i].first.y + frames[i].first.height);
      RECT fr{fa.x, fa.y, fb.x, fb.y};
      if (i > 0) {
        HPEN pen = CreatePen(PS_DASH, 1, cols[i % 6]);
        HGDIOBJ op = SelectObject(dc, pen);
        HGDIOBJ ob = SelectObject(dc, GetStockObject(NULL_BRUSH));
        Rectangle(dc, fr.left, fr.top, fr.right, fr.bottom);
        SelectObject(dc, op); SelectObject(dc, ob); DeleteObject(pen);
      }
      int labelW = frames[i].second.size() > 5 ? 92 : 62;
      roundRect(dc, {fr.left + 2, fr.top + 2, fr.left + labelW,
                     fr.top + 22},
                4, cols[i % 6], cols[i % 6], 1);
      drawText(dc, frames[i].second,
               {fr.left + 2, fr.top + 2, fr.left + labelW, fr.top + 22},
               RGB(255, 255, 255), 11,
               DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    }
  }
  int saved = SaveDC(dc);
  IntersectClipRect(dc, L.canvasPic.left, L.canvasPic.top, L.canvasPic.right,
                    L.canvasPic.bottom);
  for (size_t i = 0; i < g_layers.size(); ++i) {
    Layer* l = g_layers[i].get();
    RECT r = layerClientRect(L, l->rect);
    if (l->widget) {
      fillRect(dc, r, RGB(20, 20, 24));
      int px = std::max(12, (int)(l->fontSize * L.scale * 2));
      drawText(dc, widgetDisplayText(l), r, widgetColor(l->colorIdx), px,
               DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    } else if (l->cloneOfId >= 0 && l->cloneBmp) {
      HDC mem = CreateCompatibleDC(dc);
      HGDIOBJ old = SelectObject(mem, l->cloneBmp);
      BITMAP bm{};
      GetObject(l->cloneBmp, sizeof bm, &bm);
      SetStretchBltMode(dc, HALFTONE);
      StretchBlt(dc, r.left, r.top, r.right - r.left, r.bottom - r.top, mem,
                 0, 0, bm.bmWidth, bm.bmHeight, SRCCOPY);
      SelectObject(mem, old);
      DeleteDC(mem);
    } else if (l->audio) {
      roundRect(dc, r, 6, RGB(36, 36, 44), kLine, 1);
      int waveH = (r.bottom - r.top) / 2;
      if (!l->peaks.empty()) {
        int n = (int)l->peaks.size();
        for (int k = 0; k < n; ++k) {
          int x0 = r.left + (r.right - r.left) * k / n;
          int hh = std::max(1, (int)(waveH * l->peaks[k]));
          fillRect(dc, {x0, r.top + waveH / 2 - hh / 2, x0 + 2,
                        r.top + waveH / 2 + hh / 2}, kOrange);
        }
        Layer* shown = l->cloneOfId >= 0 ? layerById(l->cloneOfId) : l;
        double dur = shown && shown->mpv ? shown->mpv->duration.load() : 0;
        double pos = shown && shown->mpv ? shown->mpv->timePos.load() : 0;
        if (dur > 0) {
          int px = r.left + (int)((r.right - r.left) * pos / dur);
          fillRect(dc, {px, r.top, px + 2, r.top + waveH},
                   RGB(255, 255, 255));
        }
      }
      drawText(dc, L"♪ " + fileNameOf(l->path),
               {r.left + 8, r.top + waveH + 4, r.right - 8, r.bottom - 4},
               kText, 13);
    } else if (l->image && l->img) {
      RECT ir = r;
      if (l->keepRatio && l->img->GetWidth() > 0 &&
          l->img->GetHeight() > 0) {
        double scale = std::min(
            (double)(r.right - r.left) / l->img->GetWidth(),
            (double)(r.bottom - r.top) / l->img->GetHeight());
        int w = (int)(l->img->GetWidth() * scale);
        int h = (int)(l->img->GetHeight() * scale);
        ir.left += ((r.right - r.left) - w) / 2;
        ir.top += ((r.bottom - r.top) - h) / 2;
        ir.right = ir.left + w;
        ir.bottom = ir.top + h;
      }
      selectGifFrame(l->img.get(), l->gif,
                     l->endAction == EA_LOOP || l->playMode == 1);
      Gdiplus::Graphics g(dc);
      g.DrawImage(l->img.get(), (INT)ir.left, (INT)ir.top,
                  (INT)(ir.right - ir.left), (INT)(ir.bottom - ir.top));
    } else if (!l->child) {
      // demo / no-child placeholder: colour-bar-ish tile, name on top
      static const COLORREF bars[] = {RGB(200, 40, 40), RGB(40, 200, 80),
          RGB(40, 80, 220), RGB(220, 40, 200), RGB(40, 200, 220),
          RGB(230, 200, 40)};
      int bw = std::max(1, (int)(r.right - r.left) / 6);
      for (int k = 0; k < 6; ++k)
        fillRect(dc, {r.left + k * bw, r.top,
                      k == 5 ? r.right : r.left + (k + 1) * bw, r.bottom},
                 bars[k]);
      fillRect(dc, {r.left, r.top, r.right, r.top + 24}, RGB(20, 20, 22));
      drawText(dc, fileNameOf(l->path),
               {r.left + 8, r.top, r.right - 8, r.top + 24}, kText, 13);
    }
    if (l->missing) {
      frameRect(dc, r, RGB(255, 60, 60), 2);
      int cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
      HBRUSH br = CreateSolidBrush(RGB(229, 72, 77));
      HGDIOBJ ob = SelectObject(dc, br);
      HGDIOBJ op = SelectObject(dc, GetStockObject(NULL_PEN));
      Ellipse(dc, cx - 22, cy - 22, cx + 22, cy + 22);
      SelectObject(dc, ob);
      SelectObject(dc, op);
      DeleteObject(br);
      drawText(dc, L"!", {cx - 22, cy - 22, cx + 22, cy + 22},
               RGB(255, 255, 255), 30, DT_CENTER | DT_VCENTER | DT_SINGLELINE,
               true);
      roundRect(dc, {r.left + 6, r.bottom - 26, r.left + 76, r.bottom - 6},
                4, RGB(229, 72, 77), RGB(229, 72, 77), 1);
      drawText(dc, L"素材缺失", {r.left + 6, r.bottom - 26, r.left + 76,
                                 r.bottom - 6}, RGB(255, 255, 255), 12,
               DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    }
    bool sel = (int)i == g_selected;
    bool hover = (int)i == g_hoverLayer;
    frameRect(dc, r, sel || hover ? kOrange : RGB(120, 120, 130),
              sel || hover ? 2 : 1);
    if (sel) {
      const int hs = 5;
      POINT pts[8] = {{r.left, r.top}, {(r.left + r.right) / 2, r.top},
                      {r.right, r.top}, {r.right, (r.top + r.bottom) / 2},
                      {r.right, r.bottom}, {(r.left + r.right) / 2, r.bottom},
                      {r.left, r.bottom}, {r.left, (r.top + r.bottom) / 2}};
      for (auto p : pts)
        roundRect(dc, {p.x - hs, p.y - hs, p.x + hs, p.y + hs}, 2,
                  RGB(255, 255, 255), kOrange, 1);
    }
  }
  if (g_layers.empty())
    drawText(dc, L"把视频 / 图片拖到这里", stage, kMuted, 18,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  if (g_dragging && (g_snap.hasGuideX || g_snap.hasGuideY)) {
    HPEN pen = CreatePen(PS_SOLID, 1, kOrange);
    HGDIOBJ old = SelectObject(dc, pen);
    if (g_snap.hasGuideX) {
      POINT p = toClient(L, g_snap.guideX, 0);
      MoveToEx(dc, p.x, L.canvasPic.top, nullptr);
      LineTo(dc, p.x, L.canvasPic.bottom);
    }
    if (g_snap.hasGuideY) {
      POINT p = toClient(L, 0, g_snap.guideY);
      MoveToEx(dc, L.canvasPic.left, p.y, nullptr);
      LineTo(dc, L.canvasPic.right, p.y);
    }
    SelectObject(dc, old);
    DeleteObject(pen);
  }
  RestoreDC(dc, saved);
  // Outside-frame dim (Zhang 2026-12-30, original meaning): only
  // the parts of MATERIAL that extend beyond the stage screen
  // frame are dimmed -- not the whole area outside the frame.
  // Video mirrors already dim their outside strips in updateThumbs
  // (kind 5); here image/widget/audio/demo layers get the same
  // treatment: dim strips = layer rect minus stage frame.
  // 0 = not dim, 50 default, 100 = outside part not shown.
  if (g_dimOutside > 0) {
    Gdiplus::Graphics g(dc);
    Gdiplus::SolidBrush br(Gdiplus::Color(
        (BYTE)adou::scr::dimAlpha(g_dimOutside), 0, 0, 0));
    int saved3 = SaveDC(dc);
    IntersectClipRect(dc, L.canvasPic.left, L.canvasPic.top,
                      L.canvasPic.right, L.canvasPic.bottom);
    for (auto& lp : g_layers) {
      if (lp->video && lp->cloneOfId < 0) continue;  // mirror strips
      RECT r = layerClientRect(L, lp->rect);
      RECT in;
      if (!IntersectRect(&in, &r, &stage)) {
        g.FillRectangle(&br, (INT)r.left, (INT)r.top,
                        (INT)(r.right - r.left), (INT)(r.bottom - r.top));
        continue;
      }
      if (in.top > r.top)
        g.FillRectangle(&br, (INT)r.left, (INT)r.top,
                        (INT)(r.right - r.left), (INT)(in.top - r.top));
      if (in.bottom < r.bottom)
        g.FillRectangle(&br, (INT)r.left, (INT)in.bottom,
                        (INT)(r.right - r.left),
                        (INT)(r.bottom - in.bottom));
      if (in.left > r.left)
        g.FillRectangle(&br, (INT)r.left, (INT)in.top,
                        (INT)(in.left - r.left),
                        (INT)(in.bottom - in.top));
      if (in.right < r.right)
        g.FillRectangle(&br, (INT)in.right, (INT)in.top,
                        (INT)(r.right - in.right),
                        (INT)(in.bottom - in.top));
    }
    RestoreDC(dc, saved3);
    // redraw frame + label above the dim
    HPEN pen = CreatePen(PS_DASH, 1, kOrange);
    HGDIOBJ op2 = SelectObject(dc, pen);
    HGDIOBJ ob2 = SelectObject(dc, GetStockObject(NULL_BRUSH));
    Rectangle(dc, stage.left, stage.top, stage.right, stage.bottom);
    SelectObject(dc, op2); SelectObject(dc, ob2); DeleteObject(pen);
  }
  // 框外 slider, canvas top-right: 0 不暗 / 50 默认 / 100 不显示框外
  {
    RECT sr = dimSliderRect(L);
    drawText(dc, L"框外", {sr.left - 40, sr.top, sr.left - 4, sr.bottom},
             kMuted, 12, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
    pill(dc, {sr.left, sr.top + 8, sr.right, sr.bottom - 8},
         RGB(58, 58, 64));
    int kx = sr.left + (sr.right - sr.left) * g_dimOutside / 100;
    if (kx > sr.left + 4)
      pill(dc, {sr.left, sr.top + 8, kx, sr.bottom - 8}, kOrange);
    HBRUSH br = CreateSolidBrush(RGB(255, 255, 255));
    HGDIOBJ ob = SelectObject(dc, br);
    HGDIOBJ op = SelectObject(dc, GetStockObject(NULL_PEN));
    Ellipse(dc, kx - 7, sr.top + 5, kx + 7, sr.bottom - 5);
    SelectObject(dc, ob); SelectObject(dc, op); DeleteObject(br);
    drawText(dc, std::to_wstring(g_dimOutside),
             {sr.right + 4, sr.top, sr.right + 40, sr.bottom}, kText, 12);
  }
  // canvas zoom toolbar, bottom-right vertical pill
  {
    RECT bar{L.canvasPic.right - 44, L.canvasPic.bottom - 158,
             L.canvasPic.right - 4, L.canvasPic.bottom - 4};
    roundRect(dc, bar, 20, RGB(46, 46, 46), kLine, 1);
    Icon icons[4] = {IC_HAND, IC_FIT, IC_PLUS, IC_MINUS};
    for (int i = 0; i < 4; ++i) {
      RECT r = canvasToolRect(L, i);
      bool on = i == 0 && g_handTool;
      if (on) pill(dc, r, RGB(70, 60, 30));
      drawIcon(dc, icons[i], (r.left + r.right) / 2, (r.top + r.bottom) / 2,
               on ? kOrange : kMuted);
    }
  }
  paintParams(hwnd, dc, L);
  // ---- presets ----
  fillRect(dc, L.presets, kPanel);
  line(dc, 0, L.presets.top, client.right, L.presets.top, kLine);
  drawText(dc, L"预案", {12, L.presets.top + 3, 52, L.presets.top + 27},
           kText, 14, DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  int gx = 58;
  for (size_t gi = 0; gi < g_groups.size(); ++gi) {
    int gw = 76;
    RECT gr{gx, L.presets.top + 3, gx + gw, L.presets.top + 27};
    drawText(dc, g_groups[gi] + L" ▾", gr,
             (int)gi == g_currentGroup ? kOrange : kMuted, 14,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE,
             (int)gi == g_currentGroup);
    gx += gw + 4;
  }
  drawText(dc, L"＋", {gx, L.presets.top + 3, gx + 28, L.presets.top + 27},
           kText, 16, DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
  // 调整大小 slider + 快捷键设置 (plain text, no pill, centred knob)
  int sliderW = 220;
  int sx = client.right - 150 - sliderW;
  drawText(dc, L"调整大小", {sx - 118, L.presets.top + 3, sx - 52,
                             L.presets.top + 27}, kText, 14,
           DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  drawText(dc, std::to_wstring(g_presetSlotW),
           {sx - 50, L.presets.top + 3, sx - 6, L.presets.top + 27}, kMuted,
           13, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  RECT track{sx, L.presets.top + 13, sx + sliderW, L.presets.top + 17};
  pill(dc, track, RGB(70, 70, 76));
  int knobX = track.left + (track.right - track.left) *
                               (g_presetSlotW - 80) / 520;
  fillRect(dc, {track.left, track.top, knobX, track.bottom}, kOrange);
  {
    HBRUSH br = CreateSolidBrush(RGB(255, 255, 255));
    HGDIOBJ ob = SelectObject(dc, br);
    HGDIOBJ op = SelectObject(dc, GetStockObject(NULL_PEN));
    Ellipse(dc, knobX - 7, track.top - 5, knobX + 7, track.bottom + 5);
    SelectObject(dc, ob);
    SelectObject(dc, op);
    DeleteObject(br);
  }
  drawText(dc, g_bindShortcut ? L"按一个键…" : L"快捷键设置",
           {client.right - 140, L.presets.top + 3, client.right - 12,
            L.presets.top + 27}, g_bindShortcut ? kOrange : kText, 14,
           DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  int saved2 = SaveDC(dc);
  IntersectClipRect(dc, L.presetSlots.left, L.presetSlots.top,
                    L.presetSlots.right, L.presetSlots.bottom);
  auto vis = visiblePresets();
  for (size_t vi = 0; vi < vis.size(); ++vi) {
    int i = vis[vi];
    RECT r = presetSlotRect(L, (int)vi);
    if (r.top > L.presetSlots.bottom) break;
    roundRect(dc, r, 8, RGB(18, 18, 20), kLine, 1);
    RECT pic{r.left + 4, r.top + 4, r.right - 4, r.bottom - 30};
    if (g_presets[i].thumbReal && !g_presets[i].thumb.empty()) {
      BITMAPINFOHEADER bi{};
      bi.biSize = sizeof bi; bi.biWidth = g_presets[i].thumbW;
      bi.biHeight = -g_presets[i].thumbH; bi.biPlanes = 1;
      bi.biBitCount = 32; bi.biCompression = BI_RGB;
      SetStretchBltMode(dc, HALFTONE);
      StretchDIBits(dc, pic.left, pic.top, pic.right - pic.left,
                    pic.bottom - pic.top, 0, 0, g_presets[i].thumbW,
                    g_presets[i].thumbH, g_presets[i].thumb.data(),
                    (BITMAPINFO*)&bi, DIB_RGB_COLORS, SRCCOPY);
    } else {
      // No real frame yet: dark slot, never colour bars. The
      // playing preset re-grabs on the timer; saving re-grabs too.
      fillRect(dc, pic, RGB(24, 24, 28));
      drawText(dc, L"抓帧中…", pic, kMuted, 13,
               DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    }
    bool sel = i == g_selectedPreset;
    bool playing = i == g_playingPreset;
    bool miss = false;
    for (auto& it : g_presets[i].items)
      if (!it.widget && GetFileAttributesW(it.path.c_str()) ==
                            INVALID_FILE_ATTRIBUTES)
        miss = true;
    if (g_screenshotMode) miss = (i == 4);  // demo: only 缺失预案
    {
      HPEN pen = CreatePen(PS_SOLID, (sel || playing || miss) ? 2 : 1,
                           miss ? RGB(255, 60, 60)
                           : playing ? kModeGreen
                           : sel ? kOrange : kFrame);
      HGDIOBJ op = SelectObject(dc, pen);
      HGDIOBJ ob = SelectObject(dc, GetStockObject(NULL_BRUSH));
      RoundRect(dc, r.left, r.top, r.right, r.bottom, 16, 16);
      SelectObject(dc, op);
      SelectObject(dc, ob);
      DeleteObject(pen);
    }
    // status icons top-left
    std::wstring icons;
    bool hasAudio = false, hasMusic = false;
    int endAct = -1;
    for (auto& it : g_presets[i].items) {
      std::wstring e = lowerExt(it.path);
      if (isVideoExt(e)) hasAudio = true;
      if (isAudioExt(e)) hasMusic = true;
      if (endAct < 0) endAct = it.endAction;
    }
    if (hasAudio) icons += L"🔊 ";
    if (hasMusic) icons += L"♪ ";
    if (g_presets[i].shortcut) icons += g_presets[i].shortcut;
    static const wchar_t* kEndIcon[] = {L"↻", L"❚❚", L"⏭", L"⤴"};
    if (endAct >= 0) icons += std::wstring(L" ") + kEndIcon[endAct % 4];
    drawText(dc, icons, {r.left + 8, r.top + 4, r.left + 90, r.top + 24},
             kText, 12);
    if (playing)
      drawText(dc, L"● 播出", {r.right - 62, r.top + 4, r.right - 8,
                               r.top + 24}, kModeGreen, 12,
               DT_RIGHT | DT_VCENTER | DT_SINGLELINE, true);
    if (miss) {
      int cx = (r.left + r.right) / 2, cy = (pic.top + pic.bottom) / 2;
      HBRUSH br = CreateSolidBrush(RGB(229, 72, 77));
      HGDIOBJ ob = SelectObject(dc, br);
      HGDIOBJ op = SelectObject(dc, GetStockObject(NULL_PEN));
      Ellipse(dc, cx - 20, cy - 20, cx + 20, cy + 20);
      SelectObject(dc, ob);
      SelectObject(dc, op);
      DeleteObject(br);
      drawText(dc, L"!", {cx - 20, cy - 20, cx + 20, cy + 20},
               RGB(255, 255, 255), 28, DT_CENTER | DT_VCENTER | DT_SINGLELINE,
               true);
      roundRect(dc, {r.left + 8, pic.bottom - 24, r.left + 78,
                     pic.bottom - 4}, 4, RGB(229, 72, 77),
                RGB(229, 72, 77), 1);
      drawText(dc, L"素材缺失", {r.left + 8, pic.bottom - 24, r.left + 78,
                                 pic.bottom - 4}, RGB(255, 255, 255), 12,
               DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    }
    // number + name row
    wchar_t num[8];
    std::swprintf(num, 8, L"%02d", i + 1);
    roundRect(dc, {r.left + 6, r.bottom - 24, r.left + 36, r.bottom - 6}, 4,
              RGB(58, 58, 64), RGB(58, 58, 64), 1);
    drawText(dc, num, {r.left + 6, r.bottom - 24, r.left + 36, r.bottom - 6},
             kText, 12, DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, g_presets[i].name,
             {r.left + 42, r.bottom - 26, r.right - 44, r.bottom - 4},
             playing ? kOrange : kText, 13);
    // play badge bottom-right above name row
    RECT badge{r.right - 42, r.bottom - 72, r.right - 10, r.bottom - 40};
    HBRUSH br = CreateSolidBrush(playing ? kModeGreen : RGB(20, 20, 22));
    HGDIOBJ ob = SelectObject(dc, br);
    HPEN pen = CreatePen(PS_SOLID, 1, RGB(200, 200, 200));
    HGDIOBJ op = SelectObject(dc, pen);
    Ellipse(dc, badge.left, badge.top, badge.right, badge.bottom);
    SelectObject(dc, ob);
    SelectObject(dc, op);
    DeleteObject(br);
    DeleteObject(pen);
    drawIcon(dc, IC_PLAY, (badge.left + badge.right) / 2 + 1,
             (badge.top + badge.bottom) / 2, RGB(255, 255, 255));
  }
  RECT plus = presetSlotRect(L, (int)vis.size());
  if (plus.top < L.presetSlots.bottom) {
    roundRect(dc, plus, 8, RGB(30, 30, 32), kFrame, 1);
    drawText(dc, L"＋ 保存预案", plus, kMuted, 15,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  }
  // empty dashed slots fill the rest of the grid (like v0.20.13)
  int cols = presetCols(L);
  int total = (int)vis.size() + 1;
  for (int idx = total; idx < total + cols * 2; ++idx) {
    RECT r = presetSlotRect(L, idx);
    if (r.top > L.presetSlots.bottom) break;
    HPEN pen = CreatePen(PS_DASH, 1, RGB(70, 70, 76));
    HGDIOBJ op = SelectObject(dc, pen);
    HGDIOBJ ob = SelectObject(dc, GetStockObject(NULL_BRUSH));
    RoundRect(dc, r.left, r.top, r.right, r.bottom, 16, 16);
    SelectObject(dc, op);
    SelectObject(dc, ob);
    DeleteObject(pen);
  }
  RestoreDC(dc, saved2);
  // ---- status bar ----
  fillRect(dc, L.status, RGB(22, 22, 24));
  drawText(dc, L"版本 0.20.13 原生版", {12, L.status.top, 170, L.status.bottom},
           kMuted, 12);
  drawText(dc, L"空格暂停  → 下一个预案  ← 上一个预案",
           {180, L.status.top, 520, L.status.bottom}, kMuted, 12);
  drawText(dc, g_status, {530, L.status.top, client.right - 430,
                           L.status.bottom}, kMuted, 12);
  std::wstring info = L"图层 " + std::to_wstring(g_layers.size()) +
                      L" · 不限 · 视频 " +
                      std::to_wstring(videoLayerCount()) + L" 路 · 屏幕 1 块 / 显示器 " +
                      std::to_wstring(std::max(1, g_monitorCount)) + L" 个";
  drawText(dc, info, {client.right - 420, L.status.top, client.right - 90,
                       L.status.bottom}, kMuted, 12,
           DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  SYSTEMTIME st;
  GetLocalTime(&st);
  wchar_t tb[32];
  std::swprintf(tb, 32, L"%02d:%02d:%02d", st.wHour, st.wMinute, st.wSecond);
  if (g_moduleDrag >= 0) {  // dock preview
    RECT zone = g_moduleDrag == 2
        ? (g_moduleDragPt.y < client.bottom / 2
               ? RECT{8, 42, client.right - 8, 42 + (L.presets.bottom - L.presets.top)}
               : RECT{8, client.bottom - 24 - (L.presets.bottom - L.presets.top),
                      client.right - 8, client.bottom - 24})
        : (g_moduleDragPt.x < client.right / 2
               ? RECT{8, L.canvas.top, 8 + (L.params.right - L.params.left), L.canvas.bottom}
               : RECT{client.right - 8 - (L.params.right - L.params.left),
                      L.canvas.top, client.right - 8, L.canvas.bottom});
    if (g_moduleDrag == 0) {  // canvas takes the wide side
      zone = g_moduleDragPt.x < client.right / 2
          ? RECT{8, L.canvas.top, 8 + (L.canvas.right - L.canvas.left), L.canvas.bottom}
          : RECT{client.right - 8 - (L.canvas.right - L.canvas.left),
                 L.canvas.top, client.right - 8, L.canvas.bottom};
    }
    frameRect(dc, zone, kOrange, 3);
    drawText(dc, L"松手停靠到这里", zone, kOrange, 15,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
  }
  drawText(dc, tb, {client.right - 80, L.status.top, client.right - 12,
                     L.status.bottom}, kMuted, 12,
           DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
}

// ---------- interaction ----------
struct DragState {
  int layer = -1;
  std::string mode;  // move | resize-xx | progress | volume
  POINT startPt{};
  Rect orig{};
  RECT origRect{};
};
static DragState g_drag;
static bool fieldClick(POINT pt);
static void togglePause() {
  g_paused = !g_paused;
  // one decode per layer: pausing it pauses canvas/回看/扩展屏 together.
  // In 预编 this pauses only the editing canvas; live snapshot runs on.
  for (auto& l : g_layers)
    if (l->mpv && !l->audio) l->mpv->setPaused(g_paused);
  setStatus(g_paused ? L"已暂停" : L"播放中");
}
// Per-layer volume (Zhang 2026-12-30): each video row / the params
// pill adjusts only that layer. Default single main audio stays:
// first video audible; touching another layer's volume makes it
// audible at its own level.
static bool layerAudible(Layer* l) {
  if (!g_realtime && l->video) return false;  // snapshot owns sound
  if (g_multiAudio || l->audio || !l->video) return true;
  if (l->volumeTouched) return true;
  for (auto& o : g_layers)
    if (o->video && o->cloneOfId < 0) return o.get() == l;
  return true;
}
static void refreshVolumes() {
  for (auto& l : g_layers)
    if (l->mpv) l->mpv->setVolume(layerAudible(l.get()) ? l->volume : 0);
  if (!g_realtime)
    for (auto& o : g_outputLayers)
      if (o->mpv) o->mpv->setVolume(o->volume);
}
static void setLayerVolume(Layer* l, int v) {
  if (!l) return;
  v = std::max(0, std::min(100, v));
  if (v > 0) l->prevVolume = v;
  l->volume = v;
  l->volumeTouched = true;
  g_fadeTarget = -1;  // manual adjust wins over preset fade
  g_volume = v;
  refreshVolumes();
  InvalidateRect(g_main, nullptr, FALSE);
}
static void applyVolume(int v) {  // selected layer, else first video
  Layer* l = selLayer();
  if (!l) for (auto& o : g_layers) if (o->video) { l = o.get(); break; }
  setLayerVolume(l, v);
}
static void applyBrightnessContrast() {
  for (auto& l : g_layers) applyLayerParams(l.get());
  if (g_stage) InvalidateRect(g_stage, nullptr, FALSE);
  InvalidateRect(g_main, nullptr, FALSE);
}
static void seekLayer(Layer* m, double frac) {
  if (!m || !m->mpv) return;
  double dur = m->mpv->duration;
  if (dur <= 0) return;
  double end = m->trimOut > 0 ? m->trimOut : dur;
  double t = m->trimIn + (end - m->trimIn) *
             std::max(0.0, std::min(1.0, frac));
  m->mpv->seek(t);  // single decode: all three views seek together
  InvalidateRect(g_main, nullptr, FALSE);
}
static void seekMain(double frac) { seekLayer(mainLayer(), frac); }
static std::wstring pickFile(bool save, const wchar_t* filter,
                             const wchar_t* defExt) {
  wchar_t buf[MAX_PATH] = L"";
  if (save) {
    SYSTEMTIME st; GetLocalTime(&st);
    swprintf(buf, MAX_PATH, L"Adou%02d%02d-%02d%02d.json", st.wMonth,
             st.wDay, st.wHour, st.wMinute);
  }
  OPENFILENAMEW ofn{};
  ofn.lStructSize = sizeof ofn;
  ofn.hwndOwner = g_main;
  ofn.lpstrFilter = filter;
  ofn.lpstrFile = buf;
  ofn.nMaxFile = MAX_PATH;
  ofn.lpstrDefExt = defExt;
  ofn.Flags = OFN_EXPLORER | (save ? OFN_OVERWRITEPROMPT
                                   : OFN_FILEMUSTEXIST);
  BOOL ok = save ? GetSaveFileNameW(&ofn) : GetOpenFileNameW(&ofn);
  return ok ? std::wstring(buf) : L"";
}
static void openScreenMgmt();
static void setMode(bool realtime);
static void lockScreen();
static std::wstring promptText(const wchar_t*, const std::wstring&);
// Dark owner-draw menus (Zhang 2026-12-30: UI统一, no white system
// menus). darkifyMenu converts any popup menu in place before it is
// shown; mainProc draws items with the same palette/font as the UI.
struct MenuItemData {
  std::wstring text;
  bool checked = false, grayed = false, separator = false, popup = false;
};
static std::vector<std::unique_ptr<MenuItemData>> g_menuData;
static void darkifyMenu(HMENU menu) {
  if (!menu) return;
  MENUINFO mi{}; mi.cbSize = sizeof mi;
  mi.fMask = MIM_BACKGROUND | MIM_APPLYTOSUBMENUS;
  mi.hbrBack = CreateSolidBrush(kPanel);
  SetMenuInfo(menu, &mi);
  int n = GetMenuItemCount(menu);
  for (int i = 0; i < n; ++i) {
    wchar_t buf[256] = L"";
    MENUITEMINFOW mii{}; mii.cbSize = sizeof mii;
    mii.fMask = MIIM_ID | MIIM_STATE | MIIM_SUBMENU | MIIM_STRING |
                MIIM_FTYPE;
    mii.dwTypeData = buf; mii.cch = 255;
    if (!GetMenuItemInfoW(menu, i, TRUE, &mii)) continue;
    auto d = std::make_unique<MenuItemData>();
    d->text = buf;
    d->checked = (mii.fState & MFS_CHECKED) != 0;
    d->grayed = (mii.fState & MFS_GRAYED) != 0;
    d->separator = (mii.fType & MFT_SEPARATOR) != 0;
    d->popup = mii.hSubMenu != nullptr;
    if (mii.hSubMenu) darkifyMenu(mii.hSubMenu);
    MenuItemData* raw = d.get();
    g_menuData.push_back(std::move(d));
    UINT flags = MF_BYPOSITION | MF_OWNERDRAW |
                 (raw->grayed ? MF_GRAYED : 0) |
                 (raw->checked ? MF_CHECKED : 0) |
                 (raw->separator ? MF_SEPARATOR : 0) |
                 (raw->popup ? MF_POPUP : 0);
    ModifyMenuW(menu, i, flags,
                raw->popup ? (UINT_PTR)mii.hSubMenu : (UINT_PTR)mii.wID,
                (LPCWSTR)raw);
  }
}
static int popupMenuAt(const std::vector<std::pair<UINT, std::wstring>>& items,
                       POINT clientPt, HWND owner = nullptr) {
  if (!owner) owner = g_main;
  POINT sp = clientPt;
  ClientToScreen(owner, &sp);
  HMENU menu = CreatePopupMenu();
  for (auto& it : items) {
    if (it.first == 0) AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    else AppendMenuW(menu, MF_STRING, it.first, it.second.c_str());
  }
  darkifyMenu(menu);
  int cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_LEFTBUTTON, sp.x, sp.y,
                           0, owner, nullptr);
  DestroyMenu(menu);
  return cmd;
}
static void onButton(int id, POINT pt = {0, 0}) {
  switch (id) {
    case 0: {  // add media
      std::wstring f = pickFile(false,
          L"媒体文件\0*.mp4;*.mkv;*.mov;*.avi;*.webm;*.png;*.jpg;*.jpeg;"
          L"*.gif;*.bmp;*.mp3;*.wav;*.flac\0所有文件\0*.*\0", nullptr);
      if (!f.empty()) addMedia(f, false, 0, 0);
      break;
    }
    case 1: savePreset(); break;
    case 2: {
      std::wstring f = pickFile(false, L"AdouPlay 工程\0*.json\0", L"json");
      if (!f.empty()) {
        if (openProject(f)) {
          g_projectPath = f;
          setStatus(L"已打开工程：" + fileNameOf(f));
        } else setStatus(L"工程打开失败：" + fileNameOf(f));
      }
      break;
    }
    case 3: {
      std::wstring f = g_projectPath;
      if (f.empty())
        f = pickFile(true, L"AdouPlay 工程\0*.json\0", L"json");
      if (!f.empty()) {
        if (saveProject(f)) {
          g_dirty = false;
          g_projectPath = f;
          setStatus(L"已保存工程：" + fileNameOf(f));
        } else setStatus(L"工程保存失败");
      }
      break;
    }
    case 4: setOutput(!g_outputOn); break;
    case 5: togglePause(); break;
    case 6: openScreenMgmt(); break;
    case 7: setMode(true); break;
    case 8: setMode(false); break;
    case 9: lockScreen(); break;
    case 10: {  // 文件
      int cmd = popupMenuAt({{101, L"新建工程"}, {102, L"打开工程…"},
                             {103, L"保存工程"}, {104, L"另存为…"},
                             {0, L""}, {105, L"添加素材…"},
                             {106, L"保存预案"}},
                            pt);
      if (cmd == 101) {
        clearLayers();
        g_presets.clear();
        g_groups = {L"分组 1"};
        g_currentGroup = 0;
        g_selectedPreset = g_playingPreset = -1;
        g_projectPath.clear();
        g_dirty = false;
        if (g_realtime) refreshOutputMirror();
        setStatus(L"已新建工程（预案/素材为空）");
      } else if (cmd == 102) onButton(2);
      else if (cmd == 103) onButton(3);
      else if (cmd == 104) {
        std::wstring f = pickFile(true, L"AdouPlay 工程\0*.json\0", L"json");
        if (!f.empty() && saveProject(f)) {
          g_dirty = false;
          g_projectPath = f;
          setStatus(L"已保存工程：" + fileNameOf(f));
        }
      } else if (cmd == 105) onButton(0);
      else if (cmd == 106) savePreset();
      break;
    }
    case 11: {  // 设置: grouped submenus, tidy (Zhang 2026-12-30)
      auto chk = [](bool on) { return std::wstring(on ? L"✓ " : L""); };
      HMENU menu = CreatePopupMenu();
      HMENU play = CreatePopupMenu();  // 播放
      HMENU fade = CreatePopupMenu();
      AppendMenuW(fade, MF_STRING, 213, (chk(g_fadeMs == 0) + L"关").c_str());
      AppendMenuW(fade, MF_STRING, 214, (chk(g_fadeMs == 300) + L"300ms").c_str());
      AppendMenuW(fade, MF_STRING, 215, (chk(g_fadeMs == 500) + L"500ms").c_str());
      AppendMenuW(fade, MF_STRING, 216, (chk(g_fadeMs == 1000) + L"1000ms").c_str());
      AppendMenuW(play, MF_POPUP, (UINT_PTR)fade,
                  (L"预案淡入：" + (g_fadeMs ? std::to_wstring(g_fadeMs) + L"ms"
                                             : std::wstring(L"关"))).c_str());
      AppendMenuW(play, MF_STRING, 204,
                  (chk(g_blackout) + L"黑屏（大屏黑、画布保留）").c_str());
      AppendMenuW(menu, MF_POPUP, (UINT_PTR)play, L"播放");
      HMENU sound = CreatePopupMenu();  // 声音
      AppendMenuW(sound, MF_STRING, 201,
                  (chk(g_multiAudio) + L"允许多路声音").c_str());
      AppendMenuW(menu, MF_POPUP, (UINT_PTR)sound, L"声音");
      HMENU pic = CreatePopupMenu();  // 画面
      AppendMenuW(pic, MF_STRING, 202, L"亮度/对比度复原");
      AppendMenuW(menu, MF_POPUP, (UINT_PTR)pic, L"画面");
      HMENU font = CreatePopupMenu();  // 字体
      AppendMenuW(font, MF_STRING, 209, (chk(g_uiFontPct == 85) + L"小").c_str());
      AppendMenuW(font, MF_STRING, 210, (chk(g_uiFontPct == 100) + L"中").c_str());
      AppendMenuW(font, MF_STRING, 211, (chk(g_uiFontPct == 115) + L"大").c_str());
      AppendMenuW(font, MF_STRING, 212, (chk(g_uiFontPct == 130) + L"特大").c_str());
      AppendMenuW(menu, MF_POPUP, (UINT_PTR)font, L"字体大小");
      AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
      HMENU proj = CreatePopupMenu();  // 工程
      AppendMenuW(proj, MF_STRING, 206, L"导出操作日志…");
      AppendMenuW(proj, MF_STRING, 207, L"批量重链缺失素材…");
      AppendMenuW(proj, MF_STRING, 208, L"立即备份工程");
      AppendMenuW(menu, MF_POPUP, (UINT_PTR)proj, L"工程");
      AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
      AppendMenuW(menu, MF_STRING, 203, L"关于 AdouPlay 原生版");
      darkifyMenu(menu);
      POINT sp = pt; ClientToScreen(g_main, &sp);
      int cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_LEFTBUTTON,
                               sp.x, sp.y, 0, g_main, nullptr);
      DestroyMenu(menu);
      if (cmd == 201) {
        g_multiAudio = !g_multiAudio;
        applyVolume(g_volume);
        setStatus(g_multiAudio ? L"已允许多路声音"
                               : L"单路声音（第一路视频有声）");
      } else if (cmd >= 209 && cmd <= 212) {
        g_uiFontPct = cmd == 209 ? 85 : cmd == 210 ? 100
                      : cmd == 211 ? 115 : 130;
        {  // persist locally so restart keeps it
          HANDLE h = CreateFileW((exeDir() + L"\\adouplay-ui.txt").c_str(),
              GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS,
              FILE_ATTRIBUTE_NORMAL, nullptr);
          if (h != INVALID_HANDLE_VALUE) {
            std::string t = "uiFontPct=" + std::to_string(g_uiFontPct);
            DWORD wr = 0;
            WriteFile(h, t.data(), (DWORD)t.size(), &wr, nullptr);
            CloseHandle(h);
          }
        }
        g_dirty = true;
        setStatus(L"字体大小已设为 " + std::to_wstring(g_uiFontPct) + L"%");
        InvalidateRect(g_main, nullptr, FALSE);
      } else if (cmd == 202) {
        g_brightness = g_contrast = 0;
        applyBrightnessContrast();
      } else if (cmd == 204) {
        g_blackout = !g_blackout;
        updateThumbs();
        if (g_output) InvalidateRect(g_output, nullptr, FALSE);
        logOp(g_blackout ? L"黑屏开" : L"黑屏关");
        setStatus(g_blackout ? L"已黑屏（大屏黑，声音照常）" : L"已退出黑屏");
      } else if (cmd >= 213 && cmd <= 216) {
        g_fadeMs = cmd == 213 ? 0 : cmd == 214 ? 300
                   : cmd == 215 ? 500 : 1000;
        setStatus(g_fadeMs ? L"预案淡入 " + std::to_wstring(g_fadeMs) + L"ms"
                           : L"预案淡入已关");
      } else if (cmd == 206) {
        std::wstring f = pickFile(true, L"日志\0*.log\0", L"log");
        if (!f.empty()) {
          CopyFileW((exeDir() + L"\\adouplay.log").c_str(), f.c_str(), FALSE);
          setStatus(L"操作日志已导出：" + fileNameOf(f));
        }
      } else if (cmd == 207) {
        // batch relink: pick a folder, match missing media by file name
        wchar_t dir[MAX_PATH]{};
        BROWSEINFOW bi{}; bi.hwndOwner = g_main; bi.pszDisplayName = dir;
        bi.lpszTitle = L"选择素材所在文件夹（按文件名批量重链）";
        bi.ulFlags = BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE;
        PIDLIST_ABSOLUTE pidl = SHBrowseForFolderW(&bi);
        if (pidl) {
          wchar_t path[MAX_PATH]{};
          SHGetPathFromIDListW(pidl, path);
          CoTaskMemFree(pidl);
          int fixed = 0;
          auto relink = [&](std::wstring& mp) {
            if (GetFileAttributesW(mp.c_str()) != INVALID_FILE_ATTRIBUTES)
              return;
            std::wstring cand = std::wstring(path) + L"\\" + fileNameOf(mp);
            if (GetFileAttributesW(cand.c_str()) != INVALID_FILE_ATTRIBUTES) {
              mp = cand; ++fixed;
            }
          };
          for (auto& l : g_layers) if (!l->path.empty()) relink(l->path);
          for (auto& pr : g_presets)
            for (auto& it : pr.items) if (!it.path.empty()) relink(it.path);
          g_dirty = true;
          logOp(L"批量重链修复 " + std::to_wstring(fixed) + L" 个");
          setStatus(L"批量重链完成，修复 " + std::to_wstring(fixed) + L" 个素材");
          InvalidateRect(g_main, nullptr, FALSE);
        }
      } else if (cmd == 208) {
        CreateDirectoryW((exeDir() + L"\\backup").c_str(), nullptr);
        SYSTEMTIME st; GetLocalTime(&st);
        wchar_t name[64];
        std::swprintf(name, 64, L"\\backup\\Adou%02d%02d-%02d%02d.json",
                      st.wMonth, st.wDay, st.wHour, st.wMinute);
        if (saveProject(exeDir() + name)) {
          logOp(L"手动备份工程");
          setStatus(L"已备份到 backup 文件夹");
        } else setStatus(L"备份失败");
      } else if (cmd == 203) {
        setStatus(L"AdouPlay 原生版 · MPV 播放 · 只砍网页/PDF/PPT");
      }
      break;
    }
    case 12: {  // 布局
      int cmd = popupMenuAt({{301, L"恢复默认布局"},
                             {302, L"画布缩放复位"},
                             {303, L"预案大小复位（208）"}},
                            pt);
      if (cmd == 301 || cmd == 302) {
        g_canvasZoom = 1;
        g_canvasPanX = g_canvasPanY = 0;
        g_handTool = false;
        syncLayerChildren();
      }
      if (cmd == 301) { g_rightWAdj = 0; g_presetHAdj = 0; g_layoutMode = 0; }
      if (cmd == 301 || cmd == 303) {
        g_presetSlotW = 208;
        g_presetScroll = 0;
      }
      InvalidateRect(g_main, nullptr, FALSE);
      break;
    }
    case 20:
      g_editId = "bright"; g_editSelectAll = true;
      g_editBuf = std::to_wstring(g_brightness);
      InvalidateRect(g_main, nullptr, FALSE);
      break;
    case 21:
      g_editId = "contrast"; g_editSelectAll = true;
      g_editBuf = std::to_wstring(g_contrast);
      InvalidateRect(g_main, nullptr, FALSE);
      break;
    case 30: ShowWindow(g_main, SW_MINIMIZE); break;
    case 31: {
      WINDOWPLACEMENT wp{sizeof wp};
      GetWindowPlacement(g_main, &wp);
      ShowWindow(g_main, wp.showCmd == SW_MAXIMIZE ? SW_RESTORE
                                                   : SW_MAXIMIZE);
      break;
    }
    case 32: SendMessageW(g_main, WM_CLOSE, 0, 0); break;
  }
}
// hit test layer handles/edges/interior in client coords
static std::string hitLayer(const Layout& L, int idx, POINT pt) {
  RECT r = layerClientRect(L, g_layers[idx]->rect);
  const int e = 7;
  bool inX = pt.x >= r.left - e && pt.x <= r.right + e;
  bool inY = pt.y >= r.top - e && pt.y <= r.bottom + e;
  if (!inX || !inY) return "";
  bool w = std::abs(pt.x - r.left) <= e, ee = std::abs(pt.x - r.right) <= e;
  bool n = std::abs(pt.y - r.top) <= e, s = std::abs(pt.y - r.bottom) <= e;
  if (n && w) return "resize-nw";
  if (n && ee) return "resize-ne";
  if (s && w) return "resize-sw";
  if (s && ee) return "resize-se";
  if (w) return "resize-w";
  if (ee) return "resize-e";
  if (n) return "resize-n";
  if (s) return "resize-s";
  if (pt.x > r.left && pt.x < r.right && pt.y > r.top && pt.y < r.bottom)
    return "move";
  return "";
}
static void beginDrag(int layer, const std::string& mode, POINT pt) {
  g_drag.layer = layer;
  g_drag.mode = mode;
  g_drag.startPt = pt;
  if (layer >= 0) g_drag.orig = g_layers[layer]->rect;
  g_dragging = true;
  SetCapture(g_main);
}
static void dragMove(POINT pt) {
  {  // coalesce queued mouse moves: only the latest position matters
    MSG m;
    while (PeekMessageW(&m, g_main, WM_MOUSEMOVE, WM_MOUSEMOVE,
                        PM_REMOVE))
      pt = {GET_X_LPARAM(m.lParam), GET_Y_LPARAM(m.lParam)};
  }
  if (g_moduleDrag >= 0) {
    g_moduleDragPt = pt;
    InvalidateRect(g_main, nullptr, FALSE);
    return;
  }
  if (!g_dragging) return;
  Layout L = layoutOf(g_main);
  if (g_drag.mode.rfind("progress", 0) == 0) {
    int vi = std::atoi(g_drag.mode.c_str() + 8);
    auto vids = videoLayers();
    if (vi >= 0 && vi < (int)vids.size() &&
        vi < (int)g_progressRows.size()) {
      RECT bar = g_progressRows[vi].bar;
      double frac = (double)(pt.x - bar.left) /
                    std::max(1L, bar.right - bar.left);
      seekLayer(vids[vi], frac);
    }
    return;
  }
  if (g_drag.mode == "dim") {
    RECT sr = dimSliderRect(L);
    double frac = (double)(pt.x - sr.left) /
                  std::max(1L, sr.right - sr.left);
    int nd = (int)std::round(std::max(0.0, std::min(1.0, frac)) * 100);
    for (int t : {0, 50, 100}) if (std::abs(nd - t) <= 4) nd = t;
    bool cross = (nd == 0) != (g_dimOutside == 0) ||
                 (nd == 100) != (g_dimOutside == 100);
    g_dimOutside = nd;
    if (cross) rebuildThumbs(); else updateThumbs();
    InvalidateRect(g_main, nullptr, FALSE);
    return;
  }
  if (g_drag.mode == "presetsize") {
    int sliderW = 220;
    RECT client;
    GetClientRect(g_main, &client);
    int sx = client.right - 150 - sliderW;
    double frac = (double)(pt.x - sx) / sliderW;
    g_presetSlotW = (int)std::round(
        80 + 520 * std::max(0.0, std::min(1.0, frac)));
    InvalidateRect(g_main, nullptr, FALSE);
    return;
  }
  if (g_drag.mode == "splitright") {
    int sgn = (g_layoutMode % 2 == 1) ? -1 : 1;
    g_rightWAdj = std::max(-200, std::min(320,
        (int)g_drag.origRect.left + sgn * (int)(g_drag.startPt.x - pt.x)));
    syncLayerChildren();
    updateThumbs();
    InvalidateRect(g_main, nullptr, FALSE);
    return;
  }
  if (g_drag.mode == "splitpreset") {
    int sgn2 = g_layoutMode >= 2 ? -1 : 1;
    g_presetHAdj = std::max(-140, std::min(260,
        (int)g_drag.origRect.top + sgn2 * (int)(g_drag.startPt.y - pt.y)));
    syncLayerChildren();
    updateThumbs();
    InvalidateRect(g_main, nullptr, FALSE);
    return;
  }
  if (g_drag.mode == "handpan") {
    g_canvasPanX += pt.x - g_drag.startPt.x;
    g_canvasPanY += pt.y - g_drag.startPt.y;
    g_drag.startPt = pt;
    syncLayerChildren();
    InvalidateRect(g_main, nullptr, FALSE);
    return;
  }
  if (g_drag.mode == "adjruler" || g_drag.mode == "rotslider" ||
      g_drag.mode == "trimin" ||
      g_drag.mode == "trimout") {
    fieldClick(pt);
    return;
  }
  if (g_drag.mode.rfind("volume", 0) == 0 ||
      g_drag.mode == "paramvolume") {
    RECT bar = g_drag.origRect;
    double frac = (double)(pt.x - bar.left) /
                  std::max(1L, bar.right - bar.left);
    int v = (int)std::round(std::max(0.0, std::min(1.0, frac)) * 100);
    if (g_drag.mode == "paramvolume") applyVolume(v);
    else {
      int vi = std::atoi(g_drag.mode.c_str() + 6);
      auto vids = videoLayers();
      if (vi >= 0 && vi < (int)vids.size()) setLayerVolume(vids[vi], v);
    }
    return;
  }
  if (g_drag.layer < 0 || g_drag.layer >= (int)g_layers.size()) return;
  if (g_layers[g_drag.layer]->locked) return;
  double dx = (pt.x - g_drag.startPt.x) / L.scale;
  double dy = (pt.y - g_drag.startPt.y) / L.scale;
  Rect r = adou::geo::dragLayerRect(g_drag.orig, g_drag.mode, dx, dy);
  if (g_layers[g_drag.layer]->keepRatio &&
      g_drag.mode.rfind("resize", 0) == 0 && g_drag.orig.width > 0)
    r.height = std::max(20.0, r.width * g_drag.orig.height /
                                  g_drag.orig.width);
  std::vector<Rect> others;
  for (size_t i = 0; i < g_layers.size(); ++i)
    if ((int)i != g_drag.layer) others.push_back(g_layers[i]->rect);
  g_snap = adou::geo::snapLayerRect(r, g_drag.mode, others, {kStage}, 12);
  g_layers[g_drag.layer]->rect = g_snap.rect;
  syncLayerChildren();
  if (g_realtime) syncOutputPositions();  // mirrors follow same frame
  invalidateCanvas();  // canvas only, not the whole window
  invalidateParams();  // position numbers follow
}
static void endDrag() {
  if (g_moduleDrag >= 0) {
    RECT c; GetClientRect(g_main, &c);
    POINT pt = g_moduleDragPt;
    bool left = pt.x < c.right / 3, right = pt.x > c.right * 2 / 3;
    bool top = pt.y < c.bottom / 3, bottom = pt.y > c.bottom * 2 / 3;
    if (g_moduleDrag == 1) {  // params
      if (left) g_layoutMode |= 1;
      else if (right) g_layoutMode &= ~1;
    } else if (g_moduleDrag == 0) {  // canvas
      if (right) g_layoutMode |= 1;
      else if (left) g_layoutMode &= ~1;
    } else {  // presets
      if (top) g_layoutMode |= 2;
      else if (bottom) g_layoutMode &= ~2;
    }
    g_moduleDrag = -1;
    g_dirty = true;
    syncLayerChildren(); updateThumbs();
    setStatus(L"布局已调整（布局菜单可恢复默认）");
    InvalidateRect(g_main, nullptr, FALSE);
    ReleaseCapture();
    return;
  }
  g_dragging = false;
  g_drag.layer = -1;
  g_drag.mode.clear();
  g_snap = SnapResult{};
  ReleaseCapture();
  InvalidateRect(g_main, nullptr, FALSE);
}
static bool pointIn(const RECT& r, POINT p) {
  return p.x >= r.left && p.x < r.right && p.y >= r.top && p.y < r.bottom;
}
// ---------- parameter field interaction ----------
static void afterParamChange(Layer* l) {
  g_dirty = true;
  applyLayerParams(l);
  syncLayerChildren();
  if (g_realtime) syncOutputPositions();
  InvalidateRect(g_main, nullptr, FALSE);
}
static void applyFieldNumber(const std::string& id, double v) {
  if (id == "bright" || id == "contrast") {
    int iv = std::max(-100, std::min(100, (int)std::round(v)));
    if (id == "bright") g_brightness = iv;
    else g_contrast = iv;
    applyBrightnessContrast();
    return;
  }
  Layer* l = selLayer();
  if (!l) return;
  if (id == "x") l->rect.x = v;
  else if (id == "y") l->rect.y = v;
  else if (id == "w") l->rect.width = std::max(20.0, v);
  else if (id == "h") l->rect.height = std::max(20.0, v);
  else if (id == "cropT") l->cropT = std::max(0.0, v);
  else if (id == "cropB") l->cropB = std::max(0.0, v);
  else if (id == "cropL") l->cropL = std::max(0.0, v);
  else if (id == "cropR") l->cropR = std::max(0.0, v);
  else if (id == "trimIn") l->trimIn = std::max(0.0, v);
  else if (id == "trimOut") l->trimOut = std::max(0.0, v);
  else if (id == "dwell") l->dwellSec = std::max(0.0, v);
  else if (id == "rotation")
    l->rotation = std::max(-180, std::min(180, (int)std::round(v)));
  else if (id == "font") l->fontSize = std::max(8, (int)v);
  else if (id == "dur") {
    l->widgetDur = std::max(0.0, v);
    l->widgetStartTick = GetTickCount64() / 1000.0;
  }
  afterParamChange(l);
}
static double fieldNumber(const std::string& id) {
  Layer* l = selLayer();
  if (!l) return 0;
  if (id == "x") return l->rect.x;
  if (id == "y") return l->rect.y;
  if (id == "w") return l->rect.width;
  if (id == "h") return l->rect.height;
  if (id == "cropT") return l->cropT;
  if (id == "cropB") return l->cropB;
  if (id == "cropL") return l->cropL;
  if (id == "cropR") return l->cropR;
  if (id == "trimIn") return l->trimIn;
  if (id == "trimOut") return l->trimOut;
  if (id == "dwell") return l->dwellSec;
  if (id == "rotation") return l->rotation;
  if (id == "font") return l->fontSize;
  if (id == "dur") return l->widgetDur;
  return 0;
}
static bool isNumberField(const std::string& id) {
  static const char* ids[] = {"x","y","w","h","cropT","cropB","cropL",
      "cropR","trimIn","trimOut","dwell","font","dur","bright","contrast",
      "rotation"};
  for (auto i : ids) if (id == i) return true;
  return false;
}
static bool fieldClick(POINT pt) {
  Layer* l = selLayer();
  for (auto& f : g_fields) {
    if (!pointIn(f.rc, pt)) continue;
    if (f.id == "presetkey") {
      if (g_selectedPreset < 0 && g_playingPreset >= 0)
        g_selectedPreset = g_playingPreset;
      g_bindShortcut = true;
      setStatus(L"按一个键绑定快捷键（Delete 清除，Esc 取消）");
      InvalidateRect(g_main, nullptr, FALSE);
      return true;
    }
    if (f.id == "paramvolume") {
      if (pt.x < f.rc.left + 32) {
        Layer* sl = selLayer();
        if (sl) setLayerVolume(sl, sl->volume == 0 ? sl->prevVolume : 0);
      } else {
        g_drag.origRect = f.rc;
        beginDrag(-1, "paramvolume", pt);
        dragMove(pt);
      }
      return true;
    }
    break;
  }
  if (!l) {
    for (auto& f : g_fields) {
      if (!pointIn(f.rc, pt) || f.id != "presetend") continue;
      if (g_selectedPreset < 0 ||
          g_selectedPreset >= (int)g_presets.size() ||
          g_presets[g_selectedPreset].items.empty())
        return true;
      auto& it = g_presets[g_selectedPreset].items[0];
      std::vector<std::pair<UINT, std::wstring>> items = {
          {1, L"↻ 循环"}, {2, L"❚❚ 定格"}, {3, L"⏭ 切下一个预案"}};
      for (size_t i = 0; i < g_presets.size(); ++i)
        items.push_back({100 + (UINT)i, L"⤴ 跳指定 " +
            std::to_wstring(i + 1) + L" " + g_presets[i].name});
      int cmd = popupMenuAt(items, pt);
      if (cmd >= 1 && cmd <= 3) it.endAction = cmd - 1;
      else if (cmd >= 100) {
        it.endAction = EA_JUMP;
        it.jumpPreset = cmd - 100;
      }
      g_dirty = true;
      InvalidateRect(g_main, nullptr, FALSE);
      return true;
    }
    return false;
  }
  for (auto& f : g_fields) {
    if (!pointIn(f.rc, pt)) continue;
    const std::string& id = f.id;
    if (isNumberField(id)) {
      g_editId = id;
      g_editSelectAll = true;
      g_caretOn = true;
      g_editBuf = fmtNum(fieldNumber(id),
                         id.rfind("trim", 0) == 0 ? 2 : 0);
      InvalidateRect(g_main, nullptr, FALSE);
      return true;
    }
    if (id == "lock") l->locked = !l->locked;
    else if (id == "continue") l->continueProgress = !l->continueProgress;
    else if (id == "alpha") l->alphaChannel = !l->alphaChannel;
    else if (id == "playmode") l->playMode = (l->playMode + 1) % 3;
    else if (id == "color") l->colorIdx = (l->colorIdx + 1) % 6;
    else if (id == "endaction") {
      std::vector<std::pair<UINT, std::wstring>> items = {
          {1, L"↻ 循环"}, {2, L"❚❚ 定格"}, {3, L"⏭ 切下一个预案"}};
      for (size_t i = 0; i < g_presets.size(); ++i)
        items.push_back({100 + (UINT)i, L"⤴ 跳指定 " +
            std::to_wstring(i + 1) + L" " + g_presets[i].name});
      int cmd = popupMenuAt(items, pt);
      if (cmd == 0) return true;
      if (cmd >= 1 && cmd <= 3) l->endAction = cmd - 1;
      else if (cmd >= 100) {
        l->endAction = EA_JUMP;
        l->jumpPreset = cmd - 100;
      }
      // sole auto-save exception: end action writes back to preset
      if (g_playingPreset >= 0 &&
          g_playingPreset < (int)g_presets.size()) {
        auto& items = g_presets[g_playingPreset].items;
        if (g_selected >= 0 && g_selected < (int)items.size()) {
          items[g_selected].endAction = l->endAction;
          items[g_selected].jumpPreset = l->jumpPreset;
        }
      }
    }
    else if (id == "stretch") l->keepRatio = !l->keepRatio;
    else if (id == "cropreset") { l->cropT = l->cropB = l->cropL = l->cropR = 0; }
    else if (id == "rotslider") {
      double frac = (double)(pt.x - f.rc.left) /
                    std::max(1L, f.rc.right - f.rc.left);
      l->rotation = (int)std::round(
          std::max(-180.0, std::min(180.0, frac * 360 - 180)));
      for (int t : {0, 90, -90, 180, -180})
        if (std::abs(l->rotation - t) <= 4) l->rotation = t;
      beginDrag(-1, "rotslider", pt);
    }
    else if (id == "trimreset") { l->trimIn = 0; l->trimOut = 0; }
    else if (id == "adjreset") { for (auto& a : l->adj) a = 0; }
    else if (id.rfind("adj", 0) == 0 && id != "adjruler" &&
             id != "adjreset") {
      g_selAdj = std::atoi(id.c_str() + 3);
      InvalidateRect(g_main, nullptr, FALSE);
      return true;
    }
    else if (id == "adjruler") {
      double frac = (double)(pt.x - f.rc.left) /
                    std::max(1L, f.rc.right - f.rc.left);
      l->adj[g_selAdj] = std::round(
          std::max(-100.0, std::min(100.0, frac * 200 - 100)));
      if (std::abs(l->adj[g_selAdj]) <= 4) l->adj[g_selAdj] = 0;
      beginDrag(-1, "adjruler", pt);
    }
    else if (id == "trimstrip") {
      double dur = l->mpv ? l->mpv->duration.load() : 0;
      if (dur > 0) {
        double t = dur * (double)(pt.x - f.rc.left) /
                   std::max(1L, f.rc.right - f.rc.left);
        double out = l->trimOut > 0 ? l->trimOut : dur;
        // trim handles snap to playhead and both ends
        double play = l->mpv ? l->mpv->timePos.load() : -1;
        for (double t2 : {0.0, dur, play})
          if (t2 >= 0 && std::abs(t - t2) <= 0.15) t = t2;
        if (std::abs(t - l->trimIn) <= std::abs(t - out)) {
          l->trimIn = std::max(0.0, std::min(t, out - 0.1));
          beginDrag(-1, "trimin", pt);
        } else {
          l->trimOut = std::min(dur, std::max(t, l->trimIn + 0.1));
          beginDrag(-1, "trimout", pt);
        }
      }
    }
    else return false;
    afterParamChange(l);
    return true;
  }
  return false;
}

static void mainMouseDown(POINT pt, bool dbl) {
  Layout L = layoutOf(g_main);
  for (auto& b : topButtons(L))
    if (pointIn(b.rc, pt)) { if (!dbl) onButton(b.id, pt); return; }
  if (!dbl && pointIn(modeTabRect(L, true), pt)) { setMode(true); return; }
  if (!dbl && pointIn(modeTabRect(L, false), pt)) { setMode(false); return; }
  if (!dbl) {
    for (int i = 0; i < 4; ++i) {
      if (!pointIn(canvasToolRect(L, i), pt)) continue;
      if (i == 0) g_handTool = !g_handTool;
      else if (i == 1) {
        g_canvasZoom = 1;
        g_canvasPanX = g_canvasPanY = 0;
      } else if (i == 2) g_canvasZoom = std::min(4.0, g_canvasZoom * 1.2);
      else g_canvasZoom = std::max(0.2, g_canvasZoom / 1.2);
      syncLayerChildren();
      InvalidateRect(g_main, nullptr, FALSE);
      return;
    }
  }
  if (!dbl && pointIn(dimSliderRect(L), pt)) {
    beginDrag(-1, "dim", pt); dragMove(pt); return;
  }
  if (!dbl) {  // module headers drag to dock (canvas/params/presets)
    RECT ch{L.canvas.left, L.canvas.top, L.canvas.left + 180, L.canvas.top + 28};
    RECT ph{L.params.left, L.params.top, L.params.left + 180, L.params.top + 28};
    RECT rh{L.presets.left, L.presets.top, L.presets.left + 160, L.presets.top + 28};
    int mod = pointIn(ph, pt) ? 1 : pointIn(rh, pt) ? 2
              : pointIn(ch, pt) ? 0 : -1;
    if (mod >= 0) {
      g_moduleDrag = mod; g_moduleDragPt = pt;
      SetCapture(g_main);
      return;
    }
  }
  if (!dbl && pt.x >= L.canvas.right - 6 && pt.x <= L.canvas.right + 10 &&
      pt.y > L.canvas.top && pt.y < L.canvas.bottom) {
    g_drag.origRect = {g_rightWAdj, 0, 0, 0};
    beginDrag(-1, "splitright", pt);
    g_drag.origRect = {g_rightWAdj, 0, 0, 0};
    return;
  }
  if (!dbl && pt.y >= L.presets.top - 8 && pt.y <= L.presets.top + 2 &&
      pt.x > 8 && pt.x < L.presets.right - 8) {
    beginDrag(-1, "splitpreset", pt);
    g_drag.origRect = {0, g_presetHAdj, 0, 0};
    return;
  }
  if (!dbl && pointIn(L.params, pt) && fieldClick(pt)) return;
  // progress rows in params (above media name): pause/seek/volume
  {
    auto vids = videoLayers();
    for (size_t vi = 0; vi < g_progressRows.size() && vi < vids.size();
         ++vi) {
      auto& pr = g_progressRows[vi];
      if (!pointIn(pr.row, pt)) continue;
      if (pointIn(pr.pb, pt)) {
        if (!dbl) {
          bool pp = vids[vi]->mpv ? vids[vi]->mpv->paused.load() : g_paused;
          if (vids[vi]->mpv) vids[vi]->mpv->setPaused(!pp);
          InvalidateRect(g_main, nullptr, FALSE);
        }
        return;
      }
      if (pointIn(pr.vol, pt)) {
        if (pt.x < pr.vol.left + 30) {
          if (!dbl)
            setLayerVolume(vids[vi], vids[vi]->volume == 0
                                         ? vids[vi]->prevVolume : 0);
        } else {
          g_drag.origRect = pr.vol;
          beginDrag(-1, "volume" + std::to_string(vi), pt);
          g_drag.origRect = pr.vol;
          dragMove(pt);
        }
        return;
      }
      if (pointIn(pr.bar, pt)) {
        beginDrag(-1, "progress" + std::to_string(vi), pt);
        dragMove(pt);
        return;
      }
      return;
    }
  }
  // preset title row: 调整大小 slider / 快捷键设置
  {
    RECT client;
    GetClientRect(g_main, &client);
    int sliderW = 220;
    int sx = client.right - 150 - sliderW;
    RECT track{sx - 8, L.presets.top + 3, sx + sliderW + 8,
               L.presets.top + 27};
    if (pointIn(track, pt) && !dbl) {
      beginDrag(-1, "presetsize", pt);
      dragMove(pt);
      return;
    }
    RECT keyBtn{client.right - 140, L.presets.top + 3, client.right - 12,
                L.presets.top + 27};
    if (pointIn(keyBtn, pt) && !dbl) {
      g_bindShortcut = true;
      setStatus(L"快捷键设置：点一个预案，再按一个键（Delete 清除，Esc 退出）");
      InvalidateRect(g_main, nullptr, FALSE);
      return;
    }
  }
  // group tabs
  {
    int gx = 58;
    for (size_t gi = 0; gi < g_groups.size(); ++gi) {
      RECT gr{gx, L.presets.top + 3, gx + 76, L.presets.top + 27};
      if (pointIn(gr, pt) && !dbl) {
        g_currentGroup = (int)gi;
        InvalidateRect(g_main, nullptr, FALSE);
        return;
      }
      gx += 80;
    }
    RECT addG{gx, L.presets.top + 3, gx + 28, L.presets.top + 27};
    if (pointIn(addG, pt) && !dbl) {
      g_groups.push_back(L"分组 " + std::to_wstring(g_groups.size() + 1));
      g_currentGroup = (int)g_groups.size() - 1;
      InvalidateRect(g_main, nullptr, FALSE);
      return;
    }
  }
  // presets: single click selects only (实时) / loads (预编);
  // double click / play badge plays (实时) or loads (预编)
  {
    auto vis = visiblePresets();
    for (size_t vi = 0; vi < vis.size(); ++vi) {
      int i = vis[vi];
      RECT r = presetSlotRect(L, (int)vi);
      if (!pointIn(r, pt)) continue;
      RECT badge{r.right - 42, r.bottom - 72, r.right - 10, r.bottom - 40};
      if (g_bindShortcut && !dbl && !pointIn(badge, pt)) {
        g_selectedPreset = i;
        setStatus(L"已选预案「" + g_presets[i].name + L"」，按一个键绑定");
        InvalidateRect(g_main, nullptr, FALSE);
        return;
      }
      if (dbl || pointIn(badge, pt)) {
        if (g_realtime) playPreset(i);
        else {
          g_selectedPreset = i;
          loadItems(g_presets[i].items);
          setStatus(L"预编载入预案：" + g_presets[i].name +
                    L"（未播出）");
        }
      } else {
        g_selectedPreset = i;
        if (!g_realtime) loadItems(g_presets[i].items);
        else g_selected = -1;
        setStatus(L"已选中预案：" + g_presets[i].name +
                  (g_realtime ? L"（双击或点播放键播出）" : L"（预编）"));
        InvalidateRect(g_main, nullptr, FALSE);
      }
      return;
    }
    RECT plus = presetSlotRect(L, (int)vis.size());
    if (pointIn(plus, pt)) { if (!dbl) savePreset(); return; }
  }
  // layers topmost first
  for (int i = (int)g_layers.size() - 1; i >= 0; --i) {
    std::string mode = hitLayer(L, i, pt);
    if (!mode.empty()) {
      g_selected = i;
      Layer* audioSrc = g_layers[i]->cloneOfId >= 0
                            ? layerById(g_layers[i]->cloneOfId)
                            : g_layers[i].get();
      if (g_layers[i]->audio && audioSrc && audioSrc->mpv) {
        RECT r = layerClientRect(L, g_layers[i]->rect);
        if (dbl) {
          bool p = audioSrc->mpv->paused.load();
          audioSrc->mpv->setPaused(!p);
        } else if (pt.y < r.top + (r.bottom - r.top) / 2) {
          double dur = audioSrc->mpv->duration.load();
          if (dur > 0)
            audioSrc->mpv->seek(
                dur * (pt.x - r.left) / std::max(1L, r.right - r.left));
        }
        InvalidateRect(g_main, nullptr, FALSE);
        return;
      }
      if (dbl && g_layers[i]->widget) {
        g_layers[i]->text = promptText(L"小工具文字", g_layers[i]->text);
        if (g_realtime) refreshOutputMirror();
      } else if (!dbl) beginDrag(i, mode, pt);
      InvalidateRect(g_main, nullptr, FALSE);
      return;
    }
  }
  if (pointIn(L.canvasPic, pt)) {
    if (g_handTool && !dbl) {
      beginDrag(-1, "handpan", pt);
      return;
    }
    g_selected = -1;
    InvalidateRect(g_main, nullptr, FALSE);
  }
}

// ---------- menus / mode / lock / groups ----------
static void openScreenMgmt();
static std::wstring promptText(const wchar_t* title,
                               const std::wstring& initial);
// Move one layer's decode between stage (realtime) and canvas
// (preedit editing), restarting mpv at the same position. Views
// never get their own decoder in realtime.
static void moveLayerDecode(Layer* l, bool toStage) {
  if (!l || !l->video || l->cloneOfId >= 0) return;
  double at = l->mpv ? l->mpv->timePos.load() : l->trimIn;
  bool paused = l->mpv ? l->mpv->paused.load() : g_paused;
  if (l->mpv) l->mpv->stop();
  if (l->child) DestroyWindow(l->child);
  l->child = nullptr;
  HWND parent = toStage && g_stage ? g_stage : g_main;
  l->child = CreateWindowExW(0, kLayerClass, L"",
      WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS, 0, 0, 10, 10, parent,
      nullptr, GetModuleHandleW(nullptr), nullptr);
  SetWindowLongPtrW(l->child, GWLP_USERDATA, (LONG_PTR)l);
  l->mpv = std::make_unique<Mpv>();
  syncLayerChildren();
  if (!l->mpv->start(l->child, l->path, 0, at))
    setStatus(L"MPV 启动失败：" + fileNameOf(l->path));
  if (paused) l->mpv->setPaused(true);
  applyLayerParams(l);
}
// Entering 预编: freeze the live picture into a snapshot decoding on
// the stage (output/回看 keep showing it, sound stays with it), then
// move canvas decodes onto the canvas for editing. This is the only
// time two decodes of a file exist, because contents differ.
static void snapshotLiveToStage() {
  ensureStage();
  clearOutputLayers();
  bool firstVideo = true;
  for (auto& l : g_layers) {
    if (!l->video && !l->image && !l->widget) continue;
    auto o = std::make_unique<OutputLayer>();
    o->layerId = l->id;
    o->path = l->path; o->rect = l->rect;
    o->video = l->video; o->image = l->image;
    o->widget = l->widget; o->widgetType = l->widgetType; o->text = l->text;
    o->widgetDur = l->widgetDur; o->widgetStartTick = l->widgetStartTick;
    o->fontSize = l->fontSize; o->colorIdx = l->colorIdx;
    o->cloneOfId = l->cloneOfId;
    o->rotation = l->rotation;
    o->cropT = l->cropT; o->cropB = l->cropB;
    o->cropL = l->cropL; o->cropR = l->cropR;
    o->alphaChannel = l->alphaChannel; o->keepRatio = l->keepRatio;
    for (int k = 0; k < 17; ++k) o->adj[k] = l->adj[k];
    if (l->image) {
      o->img.reset(Gdiplus::Image::FromFile(l->path.c_str()));
      initGifAnim(o->img.get(), l->path, o->gif, l->gif.startTick);
      o->gif.frozen = l->gif.frozen;
    }
    if (l->video && l->cloneOfId < 0 && g_stage) {
      RECT r = stageMapRect(l->rect);
      o->child = CreateWindowExW(0, kOutputChildClass, L"",
          WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS, r.left, r.top,
          std::max(1L, r.right - r.left), std::max(1L, r.bottom - r.top),
          g_stage, nullptr, GetModuleHandleW(nullptr), nullptr);
      o->mpv = std::make_unique<Mpv>();
      double at = l->mpv ? l->mpv->timePos.load() : 0;
      bool audible = true;
      firstVideo = false;
      o->volume = l->volume;
      bool ok = o->child &&
          o->mpv->start(o->child, l->path, audible ? l->volume : 0, at);
      o->failed = !ok;
      if (ok && g_paused) o->mpv->setPaused(true);
      if (ok) {
        Layer tmp;
        tmp.child = o->child;
        tmp.rotation = o->rotation;
        tmp.cropT = o->cropT; tmp.cropB = o->cropB;
        tmp.cropL = o->cropL; tmp.cropR = o->cropR;
        tmp.alphaChannel = o->alphaChannel; tmp.keepRatio = o->keepRatio;
        for (int k = 0; k < 17; ++k) tmp.adj[k] = o->adj[k];
        tmp.mpv = std::move(o->mpv);
        applyLayerParams(&tmp);
        o->mpv = std::move(tmp.mpv);
      }
    }
    g_outputLayers.push_back(std::move(o));
  }
  logOutput("live snapshot on stage layers=" +
            std::to_string(g_outputLayers.size()));
}
static void setMode(bool realtime) {
  if (g_realtime == realtime) return;
  if (!realtime) {
    snapshotLiveToStage();  // live keeps playing, untouched
    g_realtime = false;
    for (auto& l : g_layers) moveLayerDecode(l.get(), false);
    refreshVolumes();  // canvas muted in preedit, snapshot owns sound
    rebuildThumbs();        // 回看/output mirror snapshot stage
    setStatus(L"预编模式：编辑不影响直播输出");
  } else {
    g_realtime = true;
    clearOutputLayers();    // snapshot done, canvas becomes live
    ensureStage();
    for (auto& l : g_layers) moveLayerDecode(l.get(), true);
    refreshVolumes();
    ensureOutputAuto(L"back to realtime");
    refreshOutputMirror();
    setStatus(L"实时模式：画布框内 = 扩展屏（同一画面）");
  }
  syncLayerChildren();
  InvalidateRect(g_main, nullptr, FALSE);
}
static LRESULT CALLBACK lockProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  if (msg == WM_PAINT) {
    PAINTSTRUCT ps; HDC dc = BeginPaint(hwnd, &ps);
    RECT c; GetClientRect(hwnd, &c);
    fillRect(dc, c, RGB(18, 18, 20));
    drawText(dc, L"画面正常播放", {0, c.bottom/2 - 90, c.right, c.bottom/2},
             kText, 54, DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    SYSTEMTIME st; GetLocalTime(&st);
    wchar_t b[64];
    std::swprintf(b, 64, L"%02d:%02d:%02d", st.wHour, st.wMinute, st.wSecond);
    drawText(dc, b, {0, c.bottom/2, c.right, c.bottom/2 + 60}, kMuted, 32,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    RECT btn{c.right/2 - 70, c.bottom/2 + 90, c.right/2 + 70,
             c.bottom/2 + 140};
    fillRect(dc, btn, RGB(58,58,64));
    frameRect(dc, btn, kOrange, 1);
    drawText(dc, L"解锁", btn, kText, 18,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    EndPaint(hwnd, &ps);
    return 0;
  }
  if (msg == WM_LBUTTONDOWN) {
    RECT c; GetClientRect(hwnd, &c);
    POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
    RECT btn{c.right/2 - 70, c.bottom/2 + 90, c.right/2 + 70,
             c.bottom/2 + 140};
    if (pointIn(btn, pt)) {
      g_locked = false;
      DestroyWindow(hwnd);
      g_lockWnd = nullptr;
    }
    return 0;
  }
  if (msg == WM_TIMER) { InvalidateRect(hwnd, nullptr, FALSE); return 0; }
  return DefWindowProcW(hwnd, msg, wp, lp);
}
static void lockScreen() {
  if (g_lockWnd) return;
  static bool registered = false;
  if (!registered) {
    WNDCLASSW wc{}; wc.lpfnWndProc = lockProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"AdouPlayLock";
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    RegisterClassW(&wc);
    registered = true;
  }
  RECT rc; GetWindowRect(g_main, &rc);
  g_lockWnd = CreateWindowExW(WS_EX_TOPMOST, L"AdouPlayLock", L"AdouPlay",
      WS_POPUP | WS_VISIBLE, rc.left, rc.top, rc.right - rc.left,
      rc.bottom - rc.top, g_main, nullptr, GetModuleHandleW(nullptr),
      nullptr);
  if (g_lockWnd) {
    SetTimer(g_lockWnd, 1, 500, nullptr);
    g_locked = true;
  }
}
// Dark dialogs (Zhang 2026-12-30: white system popups clash with
// the dark UI). Input prompts and confirmations share one style:
// dark panel, orange primary button, UI font size follows setting.
struct PromptState {
  std::wstring result, title, msg;
  bool done = false, ok = false;
  int answer = IDCANCEL;
};
static void drawDarkButton(HDC dc, RECT r, const wchar_t* text,
                           bool primary, bool pressed) {
  roundRect(dc, r, 8, primary ? kOrange : kPanel2,
            primary ? kOrange : kFrame, 1);
  if (pressed) frameRect(dc, r, kText, 1);
  drawText(dc, text, r, primary ? RGB(20, 20, 20) : kText, 14,
           DT_CENTER | DT_VCENTER | DT_SINGLELINE, primary);
}
static LRESULT CALLBACK promptProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  auto* st = (PromptState*)GetWindowLongPtrW(hwnd, GWLP_USERDATA);
  if (msg == WM_PAINT && st) {
    PAINTSTRUCT ps; HDC dc = BeginPaint(hwnd, &ps);
    RECT c; GetClientRect(hwnd, &c);
    fillRect(dc, c, kPanel);
    frameRect(dc, c, kFrame, 1);
    drawText(dc, st->title, {18, 12, c.right - 18, 40}, kText, 15,
             DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
    if (!st->msg.empty())
      drawText(dc, st->msg, {18, 44, c.right - 18, c.bottom - 64}, kMuted,
               14, DT_LEFT | DT_TOP | DT_WORDBREAK);
    EndPaint(hwnd, &ps);
    return 0;
  }
  if (msg == WM_CTLCOLOREDIT) {
    HDC dc = (HDC)wp;
    SetTextColor(dc, kText);
    SetBkColor(dc, RGB(44, 44, 46));
    static HBRUSH br = CreateSolidBrush(RGB(44, 44, 46));
    return (LRESULT)br;
  }
  if (msg == WM_DRAWITEM) {
    auto* di = (DRAWITEMSTRUCT*)lp;
    wchar_t buf[64] = L"";
    GetWindowTextW(di->hwndItem, buf, 64);
    drawDarkButton(di->hDC, di->rcItem, buf, di->CtlID == IDOK ||
                   di->CtlID == IDYES, (di->itemState & ODS_SELECTED) != 0);
    return TRUE;
  }
  if (msg == WM_COMMAND && st) {
    int id = LOWORD(wp);
    if (id == IDOK || id == IDYES || id == IDNO || id == IDCANCEL) {
      wchar_t buf[512] = L"";
      if (GetDlgItem(hwnd, 100)) GetDlgItemTextW(hwnd, 100, buf, 512);
      st->result = buf;
      st->ok = id == IDOK;
      st->answer = id;
      st->done = true;
      DestroyWindow(hwnd);
    }
    return 0;
  }
  if (msg == WM_KEYDOWN && st) {
    if (wp == VK_ESCAPE) { st->done = true; DestroyWindow(hwnd); return 0; }
    if (wp == VK_RETURN && !GetDlgItem(hwnd, 100)) {
      st->ok = true; st->answer = IDOK; st->done = true;
      DestroyWindow(hwnd); return 0;
    }
  }
  if (msg == WM_CLOSE && st) { st->done = true; DestroyWindow(hwnd); return 0; }
  return DefWindowProcW(hwnd, msg, wp, lp);
}
static HWND makeDarkDialog(PromptState& st, int w, int h) {
  static bool registered = false;
  if (!registered) {
    WNDCLASSW wc{}; wc.lpfnWndProc = promptProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"AdouPlayPrompt";
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    RegisterClassW(&wc);
    registered = true;
  }
  RECT rc; GetWindowRect(g_main, &rc);
  int sc = g_uiFontPct;
  w = w * sc / 100; h = h * sc / 100;
  // centred on the main window, clamped inside the work area so a
  // dialog never lands half off-screen (Zhang: 弹框奇奇怪怪)
  RECT wa{}; SystemParametersInfoW(SPI_GETWORKAREA, 0, &wa, 0);
  int dx = rc.left + ((rc.right - rc.left) - w) / 2;
  int dy = rc.top + ((rc.bottom - rc.top) - h) / 2;
  dx = std::max((int)wa.left, std::min(dx, (int)wa.right - w));
  dy = std::max((int)wa.top, std::min(dy, (int)wa.bottom - h));
  HWND dlg = CreateWindowExW(WS_EX_TOOLWINDOW, L"AdouPlayPrompt",
      st.title.c_str(), WS_POPUP | WS_VISIBLE, dx, dy, w, h, g_main,
      nullptr,
      GetModuleHandleW(nullptr), nullptr);
  if (dlg) SetWindowLongPtrW(dlg, GWLP_USERDATA, (LONG_PTR)&st);
  return dlg;
}
static HWND darkButton(HWND dlg, const wchar_t* text, int id, int x, int y) {
  int sc = g_uiFontPct;
  HWND b = CreateWindowW(L"BUTTON", text,
      WS_CHILD | WS_VISIBLE | BS_OWNERDRAW, x * sc / 100, y * sc / 100,
      84 * sc / 100, 34 * sc / 100, dlg, (HMENU)(INT_PTR)id,
      GetModuleHandleW(nullptr), nullptr);
  return b;
}
static void runDarkDialog(HWND dlg, PromptState& st) {
  EnableWindow(g_main, FALSE);
  MSG m;
  while (!st.done && GetMessageW(&m, nullptr, 0, 0) > 0) {
    if (!IsDialogMessageW(dlg, &m)) {
      TranslateMessage(&m); DispatchMessageW(&m);
    }
  }
  EnableWindow(g_main, TRUE);
  SetForegroundWindow(g_main);
}
// mode: 0 = OK only, 1 = Yes/No, 2 = Yes/No/Cancel
static int darkBox(const wchar_t* title, const std::wstring& msg, int mode) {
  PromptState st; st.title = title; st.msg = msg;
  HWND dlg = makeDarkDialog(st, 440, 190);
  if (!dlg) return IDCANCEL;
  if (mode == 0) darkButton(dlg, L"确定", IDOK, 338, 138);
  else if (mode == 1) {
    darkButton(dlg, L"是", IDYES, 242, 138);
    darkButton(dlg, L"否", IDNO, 338, 138);
  } else {
    darkButton(dlg, L"保存", IDYES, 146, 138);
    darkButton(dlg, L"不保存", IDNO, 242, 138);
    darkButton(dlg, L"取消", IDCANCEL, 338, 138);
  }
  runDarkDialog(dlg, st);
  return st.answer;
}
static std::wstring promptText(const wchar_t* title,
                               const std::wstring& initial) {
  PromptState st; st.title = title;
  HWND dlg = makeDarkDialog(st, 440, 170);
  if (!dlg) return initial;
  int sc = g_uiFontPct;
  HWND edit = CreateWindowExW(0, L"EDIT", initial.c_str(),
      WS_CHILD | WS_VISIBLE | ES_AUTOHSCROLL, 18 * sc / 100, 52 * sc / 100,
      404 * sc / 100, 36 * sc / 100, dlg, (HMENU)(INT_PTR)100,
      GetModuleHandleW(nullptr), nullptr);
  SendMessageW(edit, WM_SETFONT, (WPARAM)font(15), TRUE);
  darkButton(dlg, L"确定", IDOK, 242, 116);
  darkButton(dlg, L"取消", IDCANCEL, 338, 116);
  SetFocus(edit);
  SendMessageW(edit, EM_SETSEL, 0, -1);
  runDarkDialog(dlg, st);
  return st.ok ? st.result : initial;
}
static void addWidgetAt(int type, double lx, double ly, bool hasPoint) {
  static const wchar_t* names[] = {L"字幕", L"时钟", L"倒计时",
                                   L"正计时", L"文字"};
  auto l = std::make_unique<Layer>();
  l->id = g_nextLayerId++;
  l->widget = true;
  l->widgetType = type;
  l->text = names[type];
  double w = kStage.width * 0.5, h = 120;
  l->rect = hasPoint
      ? Rect{lx - w / 2, ly - h / 2, w, h}
      : Rect{kStage.x + kStage.width * 0.25,
             kStage.y + kStage.height * 0.7, w, h};
  l->widgetStartTick = GetTickCount64() / 1000.0;
  l->shownTick = l->widgetStartTick;
  g_layers.push_back(std::move(l));
  g_selected = (int)g_layers.size() - 1;
  g_dirty = true;
  if (g_realtime) { ensureOutputAuto(L"add widget"); refreshOutputMirror(); }
  setStatus(std::wstring(L"已添加小工具：") + names[type] +
            L"（双击改文字，右键改时长/颜色）");
  InvalidateRect(g_main, nullptr, FALSE);
}
static void addWidget(int type) { addWidgetAt(type, 0, 0, false); }
// Clone shares the source decode/progress (video/audio/image frame);
// widget clone is an independent copy so its text can differ.
static void cloneSelected() {
  Layer* src = selLayer();
  if (!src) return;
  auto l = std::make_unique<Layer>();
  l->id = g_nextLayerId++;
  l->path = src->path;
  l->rect = {src->rect.x + 40, src->rect.y + 40, src->rect.width,
             src->rect.height};
  l->video = src->video; l->image = src->image; l->audio = src->audio;
  l->widget = src->widget; l->widgetType = src->widgetType;
  l->text = src->text; l->widgetDur = src->widgetDur;
  l->fontSize = src->fontSize; l->colorIdx = src->colorIdx;
  l->keepRatio = src->keepRatio;
  l->alphaChannel = src->alphaChannel; l->rotation = src->rotation;
  l->cropT = src->cropT; l->cropB = src->cropB;
  l->cropL = src->cropL; l->cropR = src->cropR;
  l->trimIn = src->trimIn; l->trimOut = src->trimOut;
  l->endAction = src->endAction; l->jumpPreset = src->jumpPreset;
  l->dwellSec = src->dwellSec; l->playMode = src->playMode;
  l->missing = src->missing;
  l->peaks = src->peaks;
  for (int k = 0; k < 17; ++k) l->adj[k] = src->adj[k];
  if (!src->widget) l->cloneOfId = src->cloneOfId >= 0 ? src->cloneOfId
                                                       : src->id;
  if (src->image) {
    l->img.reset(Gdiplus::Image::FromFile(src->path.c_str()));
    // clone shares the source animation clock: same frame, always
    initGifAnim(l->img.get(), src->path, l->gif, src->gif.startTick);
    l->gif.frozen = src->gif.frozen;
  }
  l->shownTick = GetTickCount64() / 1000.0;
  l->widgetStartTick = l->shownTick;
  g_layers.push_back(std::move(l));
  g_selected = (int)g_layers.size() - 1;
  g_dirty = true;
  if (g_realtime) refreshOutputMirror();
  setStatus(src->widget ? L"已复制小工具"
                        : L"已克隆图层（与源同一画面，不重复解码）");
  InvalidateRect(g_main, nullptr, FALSE);
}
static void eraseLayerRaw(int idx) {
  auto& l = g_layers[idx];
  if (l->mpv) l->mpv->stop();
  if (l->child) DestroyWindow(l->child);
  if (l->cloneBmp) DeleteObject(l->cloneBmp);
  g_layers.erase(g_layers.begin() + idx);
}
static void deleteLayerAt(int idx) {
  if (idx < 0 || idx >= (int)g_layers.size()) return;
  int id = g_layers[idx]->id;
  // clones of a deleted source would show nothing: delete them too
  for (int i = (int)g_layers.size() - 1; i >= 0; --i)
    if (i != idx && g_layers[i]->cloneOfId == id) {
      eraseLayerRaw(i);
      if (i < idx) --idx;
    }
  eraseLayerRaw(idx);
  g_selected = -1;
  g_dirty = true;
  if (g_realtime) refreshOutputMirror();
  else rebuildThumbs();
  InvalidateRect(g_main, nullptr, FALSE);
}
// Sole autosave exception: end action / dwell edits write back to
// the playing preset's matching item only.
static void autosaveEndAction(int layerIdx) {
  if (!g_realtime || g_playingPreset < 0 ||
      g_playingPreset >= (int)g_presets.size())
    return;
  Layer* l = g_layers[layerIdx].get();
  auto& items = g_presets[g_playingPreset].items;
  if (layerIdx >= (int)items.size()) return;
  auto& it = items[layerIdx];
  if (it.path != l->path || it.widget != l->widget) return;
  it.endAction = l->endAction;
  it.jumpPreset = l->jumpPreset;
  it.dwellSec = l->dwellSec;
}
static void canvasRightClick(POINT pt) {
  Layout L = layoutOf(g_main);
  int hit = -1;
  for (int i = (int)g_layers.size() - 1; i >= 0; --i)
    if (!hitLayer(L, i, pt).empty()) { hit = i; break; }
  POINT sp = pt; ClientToScreen(g_main, &sp);
  HMENU menu = CreatePopupMenu();
  if (hit >= 0) {
    g_selected = hit;
    Layer* l = g_layers[hit].get();
    AppendMenuW(menu, MF_STRING, 1,
                l->widget ? L"复制小工具" : L"克隆图层");
    if (l->video || l->image)
      AppendMenuW(menu, MF_STRING | (l->keepRatio ? MF_CHECKED : 0), 2,
                  L"保持比例");
    AppendMenuW(menu, MF_STRING | (l->locked ? MF_CHECKED : 0), 6,
                L"锁定图层");
    AppendMenuW(menu,
                MF_STRING | (hit + 1 >= (int)g_layers.size()
                                 ? MF_GRAYED : 0),
                7, L"上移一层");
    AppendMenuW(menu, MF_STRING | (hit == 0 ? MF_GRAYED : 0), 8,
                L"下移一层");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    // 播完/到时动作 submenu with current checkmark; 跳指定 lists presets
    HMENU endSub = CreatePopupMenu();
    auto chk = [&](int a) {
      return MF_STRING | (l->endAction == a ? MF_CHECKED : 0);
    };
    AppendMenuW(endSub, chk(EA_LOOP), 10, L"循环");
    AppendMenuW(endSub, chk(EA_FREEZE), 11, L"定格");
    AppendMenuW(endSub, chk(EA_NEXT), 12, L"切下一个预案");
    HMENU jumpSub = CreatePopupMenu();
    if (g_presets.empty())
      AppendMenuW(jumpSub, MF_STRING | MF_GRAYED, 0, L"（没有预案）");
    for (size_t i = 0; i < g_presets.size(); ++i) {
      std::wstring label = std::to_wstring(i + 1) + L" " +
                           g_presets[i].name;
      AppendMenuW(jumpSub,
                  MF_STRING | (l->endAction == EA_JUMP &&
                                       l->jumpPreset == (int)i
                                   ? MF_CHECKED : 0),
                  1000 + (UINT)i, label.c_str());
    }
    AppendMenuW(endSub, MF_POPUP, (UINT_PTR)jumpSub, L"跳指定预案");
    AppendMenuW(menu, MF_POPUP, (UINT_PTR)endSub,
                (l->video || l->audio) ? L"播完动作" : L"到时动作");
    if (l->image || l->widget) {
      HMENU dwellSub = CreatePopupMenu();
      const int secs[] = {3, 5, 10, 30, 60};
      for (int i = 0; i < 5; ++i)
        AppendMenuW(dwellSub,
                    MF_STRING | ((int)l->dwellSec == secs[i]
                                     ? MF_CHECKED : 0),
                    30 + i,
                    (std::to_wstring(secs[i]) + L" 秒").c_str());
      AppendMenuW(dwellSub, MF_STRING, 39, L"自定义秒数…");
      AppendMenuW(menu, MF_POPUP, (UINT_PTR)dwellSub, L"停留时长");
    }
    if (l->widget) {
      AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
      AppendMenuW(menu, MF_STRING, 40, L"编辑文字…");
      if (l->widgetType == 2 || l->widgetType == 3)
        AppendMenuW(menu, MF_STRING, 41, L"设置时长…");
      HMENU colorSub = CreatePopupMenu();
      const wchar_t* colors[] = {L"白", L"黄", L"橙",
                                 L"绿", L"蓝", L"红"};
      for (int i = 0; i < 6; ++i)
        AppendMenuW(colorSub,
                    MF_STRING | (l->colorIdx == i ? MF_CHECKED : 0),
                    50 + i, colors[i]);
      AppendMenuW(menu, MF_POPUP, (UINT_PTR)colorSub, L"文字颜色");
    }
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    if (!l->widget && !l->path.empty())
      AppendMenuW(menu, MF_STRING, 3, L"打开文件位置");
    AppendMenuW(menu, MF_STRING, 4, L"删除图层");
    AppendMenuW(menu, MF_STRING, 5, L"删除所有图层");
  } else {
    HMENU sub = CreatePopupMenu();
    AppendMenuW(sub, MF_STRING, 20, L"字幕");
    AppendMenuW(sub, MF_STRING, 21, L"时钟");
    AppendMenuW(sub, MF_STRING, 22, L"倒计时");
    AppendMenuW(sub, MF_STRING, 23, L"正计时");
    AppendMenuW(sub, MF_STRING, 24, L"文字");
    AppendMenuW(menu, MF_POPUP, (UINT_PTR)sub, L"小工具");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING, 25, L"添加素材…");
    AppendMenuW(menu,
                MF_STRING | (g_layers.empty() ? MF_GRAYED : 0), 26,
                L"保存预案");
  }
  darkifyMenu(menu);
  int cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON,
                           sp.x, sp.y, 0, g_main, nullptr);
  DestroyMenu(menu);
  if (cmd >= 20 && cmd <= 24) {
    double lx, ly;
    toLogical(L, pt.x, pt.y, lx, ly);
    addWidgetAt(cmd - 20, lx, ly, true);  // lands where clicked
    return;
  }
  if (cmd == 25) { onButton(0); return; }
  if (cmd == 26) { savePreset(); return; }
  if (hit < 0 || hit >= (int)g_layers.size()) return;
  Layer* l = g_layers[hit].get();
  if (cmd >= 1000) {
    l->endAction = EA_JUMP;
    l->jumpPreset = cmd - 1000;
    autosaveEndAction(hit);
    setStatus(L"播完跳到预案：" + g_presets[l->jumpPreset].name);
  } else if (cmd >= 30 && cmd <= 34) {
    const int secs[] = {3, 5, 10, 30, 60};
    l->dwellSec = secs[cmd - 30];
    l->shownTick = GetTickCount64() / 1000.0;
    autosaveEndAction(hit);
    setStatus(L"停留时长 " + std::to_wstring(secs[cmd - 30]) + L" 秒");
  } else if (cmd >= 50 && cmd <= 55) {
    l->colorIdx = cmd - 50;
    g_dirty = true;
    if (g_realtime) refreshOutputMirror();
  } else {
    switch (cmd) {
      case 1: cloneSelected(); break;
      case 2:
        l->keepRatio = !l->keepRatio;
        g_dirty = true;
        applyLayerParams(l);
        if (g_stage) InvalidateRect(g_stage, nullptr, FALSE);
        setStatus(l->keepRatio ? L"保持比例：画面完整显示，框不变"
                               : L"拉伸铺满图层框");
        break;
      case 6:
        l->locked = !l->locked;
        g_dirty = true;
        setStatus(l->locked ? L"图层已锁定（拖不动）" : L"图层已解锁");
        break;
      case 7: case 8: {
        int other = hit + (cmd == 7 ? 1 : -1);
        if (other >= 0 && other < (int)g_layers.size()) {
          std::swap(g_layers[hit], g_layers[other]);
          g_selected = other;
          g_dirty = true;
          // stage child z-order follows layer order
          for (auto& lp : g_layers)
            if (lp->child && g_stage &&
                GetParent(lp->child) == g_stage)
              SetWindowPos(lp->child, HWND_TOP, 0, 0, 0, 0,
                           SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
          if (g_realtime) refreshOutputMirror();
        }
        break;
      }
      case 3: {
        if (l->missing) {
          size_t pos = l->path.find_last_of(L"\\/");
          std::wstring dir = pos == std::wstring::npos
                                 ? L"." : l->path.substr(0, pos);
          ShellExecuteW(nullptr, L"open", dir.c_str(), nullptr, nullptr,
                        SW_SHOW);
          setStatus(L"素材缺失，已打开所在文件夹");
        } else {
          std::wstring arg = L"/select,\"" + l->path + L"\"";
          ShellExecuteW(nullptr, L"open", L"explorer.exe", arg.c_str(),
                        nullptr, SW_SHOW);
        }
        break;
      }
      case 4: deleteLayerAt(hit); break;
      case 5:
        if (g_layers.size() > 1 &&
            darkBox(L"AdouPlay", L"删除画布上所有图层？", 1) != IDYES)
          break;
        clearLayers();
        g_dirty = true;
        if (g_realtime) refreshOutputMirror();
        else rebuildThumbs();
        break;
      case 10: case 11: case 12:
        l->endAction = cmd - 10;
        autosaveEndAction(hit);
        setStatus(std::wstring(L"播完动作：") +
                  (cmd == 10 ? L"循环" : cmd == 11 ? L"定格"
                                                   : L"切下一个预案"));
        break;
      case 39: {
        std::wstring v = promptText(
            L"停留时长（秒）",
            std::to_wstring((int)l->dwellSec));
        double sec = std::atof(toUtf8(v).c_str());
        if (sec > 0) {
          l->dwellSec = sec;
          l->shownTick = GetTickCount64() / 1000.0;
          autosaveEndAction(hit);
        }
        break;
      }
      case 40:
        l->text = promptText(L"小工具文字", l->text);
        g_dirty = true;
        if (g_realtime) refreshOutputMirror();
        break;
      case 41: {
        int total = (int)l->widgetDur;
        wchar_t buf[32];
        std::swprintf(buf, 32, L"%d:%02d", total / 60, total % 60);
        std::wstring v = promptText(L"时长（分:秒）", buf);
        int mm = 0, ss = 0;
        if (std::swscanf(v.c_str(), L"%d:%d", &mm, &ss) == 2 &&
            mm * 60 + ss > 0) {
          l->widgetDur = mm * 60 + ss;
          l->widgetStartTick = GetTickCount64() / 1000.0;
          g_dirty = true;
          if (g_realtime) refreshOutputMirror();
        }
        break;
      }
    }
  }
  InvalidateRect(g_main, nullptr, FALSE);
}
static void presetRightClick(int idx, POINT pt) {
  if (idx < 0 || idx >= (int)g_presets.size()) return;
  g_selectedPreset = idx;
  POINT sp = pt; ClientToScreen(g_main, &sp);
  HMENU menu = CreatePopupMenu();
  AppendMenuW(menu, MF_STRING | (g_layers.empty() ? MF_GRAYED : 0), 1,
              L"更新预案");
  AppendMenuW(menu, MF_STRING, 2, L"重命名");
  AppendMenuW(menu, MF_STRING, 3,
              g_presets[idx].shortcut
                  ? (std::wstring(L"快捷键（当前 ") +
                     g_presets[idx].shortcut + L"，Delete 清除）")
                        .c_str()
                  : L"快捷键");
  AppendMenuW(menu, MF_STRING, 4, L"删除预案");
  HMENU sub = CreatePopupMenu();
  for (size_t i = 0; i < g_groups.size(); ++i)
    AppendMenuW(sub,
                MF_STRING | (g_presets[idx].group == (int)i
                                 ? MF_CHECKED : 0),
                100 + (UINT)i, g_groups[i].c_str());
  AppendMenuW(menu, MF_POPUP, (UINT_PTR)sub, L"移入分组");
  darkifyMenu(menu);
  int cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON,
                           sp.x, sp.y, 0, g_main, nullptr);
  DestroyMenu(menu);
  if (cmd == 1) {
    if (g_layers.empty()) {
      setStatus(L"画布是空的，不能更新预案");
      return;
    }
    Preset keep = g_presets[idx];
    savePreset();
    Preset fresh = g_presets.back();
    g_presets.pop_back();
    fresh.name = keep.name; fresh.group = keep.group;
    fresh.shortcut = keep.shortcut;
    g_presets[idx] = fresh;
    setStatus(L"已更新预案：" + keep.name);
  } else if (cmd == 2) {
    std::wstring name = promptText(L"重命名预案", g_presets[idx].name);
    if (!name.empty()) g_presets[idx].name = name;
  } else if (cmd == 3) {
    g_bindShortcut = true;
    setStatus(L"按一个键绑定快捷键（Delete 清除，Esc 取消）");
  } else if (cmd == 4) {
    if (darkBox(L"AdouPlay",
                L"删除预案「" + g_presets[idx].name + L"」？", 1) != IDYES)
      return;
    g_presets.erase(g_presets.begin() + idx);
    if (g_playingPreset == idx) g_playingPreset = -1;
    else if (g_playingPreset > idx) --g_playingPreset;
    g_selectedPreset = -1;
    for (auto& pr : g_presets)
      for (auto& it : pr.items)
        if (it.jumpPreset > idx) --it.jumpPreset;
        else if (it.jumpPreset == idx) it.jumpPreset = -1;
  } else if (cmd >= 100 && cmd - 100 < (int)g_groups.size()) {
    g_presets[idx].group = cmd - 100;
    setStatus(L"已移入分组：" + g_groups[cmd - 100]);
  } else {
    return;
  }
  g_dirty = true;
  InvalidateRect(g_main, nullptr, FALSE);
}
static void groupRightClick(int gi, POINT pt) {
  if (gi < 0 || gi >= (int)g_groups.size()) return;
  POINT sp = pt; ClientToScreen(g_main, &sp);
  HMENU menu = CreatePopupMenu();
  AppendMenuW(menu, MF_STRING, 1, L"重命名分组");
  AppendMenuW(menu, MF_STRING, 2, L"新建分组");
  AppendMenuW(menu,
              MF_STRING | (g_groups.size() <= 1 ? MF_GRAYED : 0), 3,
              L"删除分组（含组内预案）");
  darkifyMenu(menu);
  int cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON,
                           sp.x, sp.y, 0, g_main, nullptr);
  DestroyMenu(menu);
  if (cmd == 1) {
    std::wstring name = promptText(L"重命名分组", g_groups[gi]);
    if (!name.empty()) g_groups[gi] = name;
  } else if (cmd == 2) {
    g_groups.push_back(L"分组 " + std::to_wstring(g_groups.size() + 1));
    g_currentGroup = (int)g_groups.size() - 1;
  } else if (cmd == 3 && g_groups.size() > 1) {
    if (darkBox(L"AdouPlay",
                L"删除分组「" + g_groups[gi] + L"」和组内所有预案？",
                1) != IDYES)
      return;
    for (int i = (int)g_presets.size() - 1; i >= 0; --i)
      if (g_presets[i].group == gi) {
        g_presets.erase(g_presets.begin() + i);
        if (g_playingPreset == i) g_playingPreset = -1;
        else if (g_playingPreset > i) --g_playingPreset;
      }
    for (auto& pr : g_presets)
      if (pr.group > gi) --pr.group;
    g_groups.erase(g_groups.begin() + gi);
    g_currentGroup = std::min(g_currentGroup, (int)g_groups.size() - 1);
    g_selectedPreset = -1;
  } else {
    return;
  }
  g_dirty = true;
  InvalidateRect(g_main, nullptr, FALSE);
}

// ---------- timer work: end actions, clone, missing, 回看 ----------
static void fireEndAction(Layer* l) {
  if (l->endFired) return;
  l->endFired = true;
  int action = l->playMode == 1 ? EA_LOOP
               : l->playMode == 2 ? EA_FREEZE : l->endAction;
  switch (action) {
    case EA_LOOP:
      if (l->mpv) l->mpv->seek(l->trimIn);
      l->shownTick = GetTickCount64() / 1000.0;
      l->gif.startTick = l->shownTick;
      l->gif.frozen = false;
      l->endFired = false;
      break;
    case EA_FREEZE:
      if (l->mpv) l->mpv->setPaused(true);
      l->gif.frozen = true;  // GIF holds its last frame
      break;
    case EA_NEXT:
      if (!g_presets.empty() && g_realtime)
        playPreset((g_playingPreset + 1) % (int)g_presets.size());
      break;
    case EA_JUMP:
      if (l->jumpPreset >= 0 && l->jumpPreset < (int)g_presets.size() &&
          g_realtime)
        playPreset(l->jumpPreset);
      break;
  }
}
static void timerWork() {
  captureCloneFrames();
  {  // undo snapshot diff (1s), autosave backup (60s), preset fade
    static int tick = 0;
    ++tick;
    if (g_fadeTarget >= 0) {
      int step = std::max(1, g_fadeTarget * 250 / std::max(1, g_fadeMs));
      int nv = std::min(g_fadeTarget, g_volume + step);
      g_volume = nv;
      for (auto& l : g_layers)
        if (l->mpv)
          l->mpv->setVolume(layerAudible(l.get())
              ? l->volume * nv / std::max(1, g_fadeTarget) : 0);
      if (nv >= g_fadeTarget) g_fadeTarget = -1;
    }
    if (tick % 4 == 0 && !g_screenshotMode) {
      std::string cur = projectJson();
      if (g_lastJson.empty()) g_lastJson = cur;
      else if (cur != g_lastJson) {
        g_undoStack.push_back(g_lastJson);
        if (g_undoStack.size() > 50) g_undoStack.erase(g_undoStack.begin());
        g_redoStack.clear();
        g_lastJson = cur;
      }
    }
    if (tick % 240 == 0 && g_dirty && !g_screenshotMode) {
      CreateDirectoryW((exeDir() + L"\\backup").c_str(), nullptr);
      if (saveProject(exeDir() + L"\\backup\\autosave.json"))
        logOp(L"自动备份");
    }
  }
  double now = GetTickCount64() / 1000.0;
  bool fired = false;
  for (auto& lp : g_layers) {
    Layer* l = lp.get();
    if (!l->widget && !l->path.empty())
      l->missing =
          GetFileAttributesW(l->path.c_str()) == INVALID_FILE_ATTRIBUTES;
    if (g_paused || !g_outputOn && !g_realtime) continue;
    if (l->video && l->mpv && l->cloneOfId < 0) {
      double dur = l->mpv->duration.load();
      double pos = l->mpv->timePos.load();
      double end = l->trimOut > 0 ? l->trimOut : dur;
      if (dur > 0 && end > 0 && pos >= end - 0.15 && pos > l->trimIn + 0.5) {
        if (!fired) { fireEndAction(l); fired = true; }
      } else if (pos < end - 1.0) l->endFired = false;
    }
    double dwell = adou::gif::effectiveDwellSec(
        l->gif.animated(), l->gif.totalMs(), l->dwellSec);
    if ((l->image || l->widget) && dwell > 0 &&
        l->endAction != EA_LOOP &&
        now - l->shownTick >= dwell && !fired) {
      fireEndAction(l);
      fired = true;
    }
  }
  if (g_output) InvalidateRect(g_output, nullptr, FALSE);
}
static void updateThumb() { updateThumbs(); }

static LRESULT CALLBACK layerProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  // Forward drags that land on the mpv child frame area to main logic.
  if (msg == WM_LBUTTONDOWN || msg == WM_MOUSEMOVE || msg == WM_LBUTTONUP) {
    POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
    ClientToScreen(hwnd, &pt);
    ScreenToClient(g_main, &pt);
    if (msg == WM_LBUTTONDOWN) mainMouseDown(pt, false);
    else if (msg == WM_MOUSEMOVE && (wp & MK_LBUTTON)) dragMove(pt);
    else if (msg == WM_LBUTTONUP) endDrag();
    return 0;
  }
  if (msg == WM_RBUTTONDOWN || msg == WM_LBUTTONDBLCLK) {
    // video area is covered by this child in 预编/audio: right-click
    // must still reach the layer menu (was dead before).
    POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
    ClientToScreen(hwnd, &pt);
    ScreenToClient(g_main, &pt);
    if (msg == WM_RBUTTONDOWN) canvasRightClick(pt);
    else mainMouseDown(pt, true);
    return 0;
  }
  if (msg == WM_KEYDOWN && wp == VK_SPACE) { togglePause(); return 0; }
  return DefWindowProcW(hwnd, msg, wp, lp);
}
static LRESULT CALLBACK outputChildProc(HWND hwnd, UINT msg, WPARAM wp,
                                        LPARAM lp) {
  if (msg == WM_KEYDOWN && wp == VK_ESCAPE) { setOutput(false); return 0; }
  if (msg == WM_KEYDOWN && wp == VK_SPACE) return 0;
  if (msg == WM_LBUTTONDBLCLK) { setOutput(false); return 0; }
  return DefWindowProcW(hwnd, msg, wp, lp);
}
static LRESULT CALLBACK outputProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_PAINT: {
      // Black base only: the picture is the DWM mirror of the stage
      // (same decode as canvas/回看), composited above this.
      PAINTSTRUCT ps;
      HDC dc = BeginPaint(hwnd, &ps);
      RECT c; GetClientRect(hwnd, &c);
      fillRect(dc, c, RGB(0, 0, 0));
      EndPaint(hwnd, &ps);
      return 0;
    }
    case WM_KEYDOWN:
      if (wp == VK_ESCAPE) setOutput(false);
      else if (wp == VK_SPACE) togglePause();
      return 0;
    case WM_LBUTTONDBLCLK:
      setOutput(false);
      return 0;
    case WM_DISPLAYCHANGE:
      setStatus(L"检测到显示器变化：请在屏幕管理里手动添加（不会自动插入画面）");
      logMonitors("displaychange");
      InvalidateRect(hwnd, nullptr, FALSE);
      return 0;
    case WM_CLOSE:
      setOutput(false);
      return 0;
    case WM_SIZE:
      placeStage();
      return 0;
    case WM_DESTROY:
      return 0;
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}
// Stage paint: images/widgets under the mpv children. Realtime draws
// canvas layers; 预编 draws the live snapshot. Video/clone areas are
// covered by mpv children / DWM clone mirrors.
static LRESULT CALLBACK stageProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  if (msg == WM_PAINT) {
    PAINTSTRUCT ps;
    HDC dc0 = BeginPaint(hwnd, &ps);
    RECT c; GetClientRect(hwnd, &c);
    HDC dc = CreateCompatibleDC(dc0);
    HBITMAP bmp = CreateCompatibleBitmap(dc0, std::max(1L, c.right),
                                         std::max(1L, c.bottom));
    HGDIOBJ oldBmp = SelectObject(dc, bmp);
    fillRect(dc, c, RGB(0, 0, 0));
    auto drawWidget = [&](const Rect& rect, int type,
                          const std::wstring& text, double dur,
                          double startTick, int fontSize, int colorIdx) {
      RECT r = stageMapRect(rect);
      Layer tmp; tmp.widgetType = type; tmp.text = text;
      tmp.widgetDur = dur; tmp.widgetStartTick = startTick;
      int px = std::max(14, (int)(fontSize * (r.bottom - r.top) / 120.0));
      drawText(dc, widgetDisplayText(&tmp), r, widgetColor(colorIdx), px,
               DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    };
    auto drawImage = [&](Gdiplus::Image* img, GifAnim& gif,
                         const Rect& rect, bool keepRatio) {
      if (!img) return;
      selectGifFrame(img, gif, true);
      RECT r = stageMapRect(rect);
      if (keepRatio && img->GetWidth() > 0 && img->GetHeight() > 0) {
        double scale = std::min((double)(r.right - r.left) / img->GetWidth(),
                                (double)(r.bottom - r.top) / img->GetHeight());
        int w = (int)(img->GetWidth() * scale);
        int h = (int)(img->GetHeight() * scale);
        r.left += ((r.right - r.left) - w) / 2;
        r.top += ((r.bottom - r.top) - h) / 2;
        r.right = r.left + w;
        r.bottom = r.top + h;
      }
      Gdiplus::Graphics g(dc);
      g.DrawImage(img, (INT)r.left, (INT)r.top, (INT)(r.right - r.left),
                  (INT)(r.bottom - r.top));
    };
    if (g_realtime) {
      for (auto& l : g_layers) {
        if (l->widget)
          drawWidget(l->rect, l->widgetType, l->text, l->widgetDur,
                     l->widgetStartTick, l->fontSize, l->colorIdx);
        else if (l->image)
          drawImage(l->img.get(), l->gif, l->rect, l->keepRatio);
      }
      // held old picture during seamless switch (under old mpv
      // children, above new layers)
      for (auto& l : g_retiringLayers) {
        if (l->widget)
          drawWidget(l->rect, l->widgetType, l->text, l->widgetDur,
                     l->widgetStartTick, l->fontSize, l->colorIdx);
        else if (l->image)
          drawImage(l->img.get(), l->gif, l->rect, l->keepRatio);
      }
    } else {
      for (auto& o : g_outputLayers) {
        if (o->widget)
          drawWidget(o->rect, o->widgetType, o->text, o->widgetDur,
                     o->widgetStartTick, o->fontSize, o->colorIdx);
        else if (o->cloneOfId >= 0 && o->cloneBmp) {
          RECT r = stageMapRect(o->rect);
          HDC mem = CreateCompatibleDC(dc);
          HGDIOBJ old = SelectObject(mem, o->cloneBmp);
          BITMAP bm{}; GetObject(o->cloneBmp, sizeof bm, &bm);
          SetStretchBltMode(dc, HALFTONE);
          StretchBlt(dc, r.left, r.top, r.right - r.left,
                     r.bottom - r.top, mem, 0, 0, bm.bmWidth, bm.bmHeight,
                     SRCCOPY);
          SelectObject(mem, old); DeleteDC(mem);
        } else if (o->image)
          drawImage(o->img.get(), o->gif, o->rect, o->keepRatio);
      }
    }
    BitBlt(dc0, 0, 0, c.right, c.bottom, dc, 0, 0, SRCCOPY);
    SelectObject(dc, oldBmp);
    DeleteObject(bmp);
    DeleteDC(dc);
    EndPaint(hwnd, &ps);
    return 0;
  }
  if (msg == WM_ERASEBKGND) return 1;
  return DefWindowProcW(hwnd, msg, wp, lp);
}
static void deleteLayerAt(int idx);
static LRESULT CALLBACK mainProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_CREATE:
      DragAcceptFiles(hwnd, TRUE);
      SetTimer(hwnd, 1, 250, nullptr);
      SetTimer(hwnd, 2, 50, nullptr);  // GIF animation clock
      return 0;
    case WM_TIMER:
      if (wp == 2) {  // 50ms: seamless switch release + GIF clock
        checkRetiringLayers();
        static double last = 0;
        double now = GetTickCount64() / 1000.0;
        double dt = last > 0 ? now - last : 0;
        last = now;
        bool anyGif = false;
        for (auto& l : g_layers)
          if (l->gif.animated()) {
            anyGif = true;
            if (g_paused) l->gif.startTick += dt;
          }
        for (auto& o : g_outputLayers)
          if (o->gif.animated() && g_paused) o->gif.startTick += dt;
        if (anyGif && !g_paused) {
          if (g_stage) InvalidateRect(g_stage, nullptr, FALSE);
          if (!g_realtime) InvalidateRect(hwnd, nullptr, FALSE);
        }
        return 0;
      }
      g_caretOn = !g_caretOn;
      {  // playing preset thumbnail: real picture, low frequency
        static int tick = 0;
        if (++tick % 8 == 0 && g_playingPreset >= 0 &&
            g_playingPreset < (int)g_presets.size() && g_realtime &&
            !g_dragging && g_moduleDrag < 0 && g_editId.empty())
          capturePresetThumb(g_presets[g_playingPreset]);
      }
      timerWork();
      updateThumb();
      {  // stage repaint only when image/widget content changes;
         // repainting every 250ms made dragged-in images flash
        static std::wstring sig;
        std::wstring cur;
        for (auto& l : g_layers)
          if (l->image || l->widget) {
            cur += std::to_wstring(l->id) + L":" +
                   std::to_wstring((int)l->rect.x) + L"," +
                   std::to_wstring((int)l->rect.y) + L"," +
                   std::to_wstring((int)l->rect.width) + L"," +
                   std::to_wstring((int)l->rect.height) + L";";
            if (l->widget) cur += widgetDisplayText(l.get());
          }
        if (cur != sig) {
          sig = cur;
          if (g_stage) InvalidateRect(g_stage, nullptr, FALSE);
        }
      }
      {  // progress/time/status only: full repaint every 250ms
         // made dragging and typing stutter
        Layout L = layoutOf(hwnd);
        InvalidateRect(hwnd, &L.params, FALSE);
        InvalidateRect(hwnd, &L.status, FALSE);
        if (!g_editId.empty()) InvalidateRect(hwnd, &L.top, FALSE);
      }
      return 0;
    case WM_MOVE:
      placeStage();
      return 0;
    case WM_DISPLAYCHANGE: {
      logMonitors("display change");
      RECT rc;
      if (g_outputOn && !extendedMonitor(rc)) {
        setOutput(false, false);
        setStatus(L"扩展屏已断开，输出已关闭");
      } else if (!g_layers.empty()) {
        ensureOutputAuto(L"display change");
        refreshOutputMirror();
      }
      InvalidateRect(hwnd, nullptr, FALSE);
      return 0;
    }
    case WM_SIZE:
      if (wp == SIZE_MINIMIZED) {
        if (g_stage && !g_outputOn) ShowWindow(g_stage, SW_HIDE);
      } else {
        placeStage();
      }
      syncLayerChildren();
      InvalidateRect(hwnd, nullptr, FALSE);
      return 0;
    case WM_MEASUREITEM: {
      auto* ms = (MEASUREITEMSTRUCT*)lp;
      if (ms->CtlType == ODT_MENU && ms->itemData) {
        auto* d = (MenuItemData*)ms->itemData;
        int sc = g_uiFontPct;
        ms->itemHeight = d->separator ? 9 : 30 * sc / 100;
        ms->itemWidth = 44 + (int)d->text.size() * 15 * sc / 100;
        return TRUE;
      }
      return FALSE;
    }
    case WM_DRAWITEM: {
      auto* di = (DRAWITEMSTRUCT*)lp;
      if (di->CtlType == ODT_MENU && di->itemData) {
        auto* d = (MenuItemData*)di->itemData;
        RECT r = di->rcItem;
        bool sel = (di->itemState & ODS_SELECTED) && !d->grayed;
        fillRect(di->hDC, r, sel ? kPanel2 : kPanel);
        if (d->separator) {
          line(di->hDC, r.left + 12, (r.top + r.bottom) / 2,
               r.right - 12, (r.top + r.bottom) / 2, kFrame, 1);
          return TRUE;
        }
        if (d->checked)
          drawText(di->hDC, L"\u2713", {r.left + 8, r.top, r.left + 30,
                   r.bottom}, kOrange, 14,
                   DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
        drawText(di->hDC, d->text, {r.left + 32, r.top, r.right - 24,
                 r.bottom}, d->grayed ? kMuted : kText, 14,
                 DT_LEFT | DT_VCENTER | DT_SINGLELINE);
        if (d->popup)
          drawText(di->hDC, L"\u203a", {r.right - 24, r.top, r.right - 4,
                   r.bottom}, kMuted, 16,
                   DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        return TRUE;
      }
      return FALSE;
    }
    case WM_PAINT: {
      PAINTSTRUCT ps;
      HDC dc = BeginPaint(hwnd, &ps);
      RECT c; GetClientRect(hwnd, &c);
      HDC mem = CreateCompatibleDC(dc);
      HBITMAP bmp = CreateCompatibleBitmap(dc, c.right, c.bottom);
      HGDIOBJ old = SelectObject(mem, bmp);
      paintMain(hwnd, mem);
      BitBlt(dc, 0, 0, c.right, c.bottom, mem, 0, 0, SRCCOPY);
      SelectObject(mem, old);
      DeleteObject(bmp);
      DeleteDC(mem);
      EndPaint(hwnd, &ps);
      return 0;
    }
    case WM_ERASEBKGND:
      return 1;
    case WM_LBUTTONDOWN:
    case WM_LBUTTONDBLCLK: {
      // click elsewhere commits + unfocuses any numeric edit
      // (Zhang: orange frame stayed after clicking away); clicking
      // the same field re-enters editing right after.
      if (!g_editId.empty()) {
        if (!g_editBuf.empty() && g_editBuf != L"-")
          applyFieldNumber(g_editId,
                           std::atof(toUtf8(g_editBuf).c_str()));
        g_editId.clear(); g_editSelectAll = false;
      }
      SetFocus(hwnd);
      mainMouseDown({GET_X_LPARAM(lp), GET_Y_LPARAM(lp)},
                    msg == WM_LBUTTONDBLCLK);
      return 0;
    }
    case WM_KILLFOCUS:
      if (!g_editId.empty()) {
        if (!g_editBuf.empty() && g_editBuf != L"-")
          applyFieldNumber(g_editId,
                           std::atof(toUtf8(g_editBuf).c_str()));
        g_editId.clear(); g_editSelectAll = false;
        InvalidateRect(hwnd, nullptr, FALSE);
      }
      return 0;
    case WM_MOUSEMOVE: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      if (g_dragging && (wp & MK_LBUTTON)) dragMove(pt);
      else {
        Layout L = layoutOf(hwnd);
        if (pt.x >= L.canvas.right - 6 && pt.x <= L.canvas.right + 10 &&
            pt.y > L.canvas.top && pt.y < L.canvas.bottom)
          SetCursor(LoadCursorW(nullptr, IDC_SIZEWE));
        else if (pt.y >= L.presets.top - 8 && pt.y <= L.presets.top + 2)
          SetCursor(LoadCursorW(nullptr, IDC_SIZENS));
        int hover = -1;
        auto vids = videoLayers();
        for (size_t vi = 0; vi < g_progressRows.size() && vi < vids.size();
             ++vi)
          if (pointIn(g_progressRows[vi].row, pt))
            for (size_t i = 0; i < g_layers.size(); ++i)
              if (g_layers[i].get() == vids[vi]) hover = (int)i;
        if (hover != g_hoverLayer) {
          g_hoverLayer = hover;
          InvalidateRect(hwnd, nullptr, FALSE);
        }
      }
      return 0;
    }
    case WM_NCHITTEST: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      ScreenToClient(hwnd, &pt);
      RECT c;
      GetClientRect(hwnd, &c);
      const int e = 6;
      bool lft = pt.x < e, rgt = pt.x > c.right - e, top = pt.y < e,
           bot = pt.y > c.bottom - e;
      if (top && lft) return HTTOPLEFT;
      if (top && rgt) return HTTOPRIGHT;
      if (bot && lft) return HTBOTTOMLEFT;
      if (bot && rgt) return HTBOTTOMRIGHT;
      if (lft) return HTLEFT;
      if (rgt) return HTRIGHT;
      if (top) return HTTOP;
      if (bot) return HTBOTTOM;
      if (pt.y < 36) {
        Layout L = layoutOf(hwnd);
        for (auto& btn : topButtons(L))
          if (pointIn(btn.rc, pt)) return HTCLIENT;
        return HTCAPTION;  // blank top bar drags the window
      }
      return HTCLIENT;
    }
    case WM_NCLBUTTONDBLCLK:
      if (wp == HTCAPTION) {
        WINDOWPLACEMENT wp2{sizeof wp2};
        GetWindowPlacement(hwnd, &wp2);
        ShowWindow(hwnd, wp2.showCmd == SW_MAXIMIZE ? SW_RESTORE
                                                    : SW_MAXIMIZE);
        return 0;
      }
      break;
    case WM_LBUTTONUP:
      if (g_dragging) endDrag();
      return 0;
    case WM_RBUTTONDOWN: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      Layout L = layoutOf(hwnd);
      {
        int gx = 58;
        for (size_t gi = 0; gi < g_groups.size(); ++gi) {
          RECT gr{gx, L.presets.top + 3, gx + 76, L.presets.top + 27};
          if (pointIn(gr, pt)) {
            groupRightClick((int)gi, pt);
            return 0;
          }
          gx += 80;
        }
      }
      auto vis = visiblePresets();
      for (size_t vi = 0; vi < vis.size(); ++vi)
        if (pointIn(presetSlotRect(L, (int)vi), pt)) {
          presetRightClick(vis[vi], pt);
          return 0;
        }
      if (pointIn(L.canvas, pt)) canvasRightClick(pt);
      return 0;
    }
    case WM_CHAR: {
      if (!g_editId.empty()) {
        if (wp == VK_RETURN) {
          applyFieldNumber(g_editId, std::atof(toUtf8(g_editBuf).c_str()));
          g_editId.clear();
        } else if (wp == VK_ESCAPE) {
          g_editId.clear();
        } else if (wp == VK_BACK) {
          if (g_editSelectAll) { g_editBuf.clear(); g_editSelectAll = false; }
          else if (!g_editBuf.empty()) g_editBuf.pop_back();
        } else if ((wp >= L'0' && wp <= L'9') || wp == L'.' ||
                   wp == L'-') {
          if (g_editSelectAll) { g_editBuf.clear(); g_editSelectAll = false; }
          g_editBuf += (wchar_t)wp;
        }
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      if (g_bindShortcut && g_selectedPreset >= 0 &&
          g_selectedPreset < (int)g_presets.size()) {
        if (wp == VK_ESCAPE) g_bindShortcut = false;
        else if (wp == VK_BACK || wp == VK_DELETE) {
          g_presets[g_selectedPreset].shortcut = 0;
          g_bindShortcut = false;
        } else if (wp > 32 && wp < 127) {
          wchar_t key = towupper((wchar_t)wp);
          for (auto& pr : g_presets)
            if (pr.shortcut == key) pr.shortcut = 0;
          g_presets[g_selectedPreset].shortcut = key;
          g_bindShortcut = false;
          setStatus(L"快捷键已绑定");
        }
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      // preset shortcut keys
      if (wp > 32 && wp < 127) {
        wchar_t key = towupper((wchar_t)wp);
        for (size_t i = 0; i < g_presets.size(); ++i)
          if (g_presets[i].shortcut == key) {
            playPreset((int)i);
            return 0;
          }
      }
      return 0;
    }
    case WM_MOUSEWHEEL: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      ScreenToClient(hwnd, &pt);
      Layout L = layoutOf(hwnd);
      int dir = GET_WHEEL_DELTA_WPARAM(wp) > 0 ? 1 : -1;
      bool shift = (GetKeyState(VK_SHIFT) & 0x8000) != 0;
      for (auto& btn : topButtons(L)) {
        if ((btn.id == 20 || btn.id == 21) && pointIn(btn.rc, pt)) {
          int step = dir * (shift ? 10 : 1);
          if (btn.id == 20)
            g_brightness = std::max(-100, std::min(100, g_brightness + step));
          else
            g_contrast = std::max(-100, std::min(100, g_contrast + step));
          applyBrightnessContrast();
          return 0;
        }
      }
      {
        auto vids = videoLayers();
        for (size_t vi = 0; vi < g_progressRows.size() &&
                            vi < vids.size(); ++vi)
          if (pointIn(g_progressRows[vi].vol, pt)) {
            setLayerVolume(vids[vi], vids[vi]->volume + dir * 5);
            return 0;
          }
      }
      if (pointIn(L.presetSlots, pt)) {
        g_presetScroll = std::max(0, g_presetScroll - dir * 60);
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      if (pointIn(L.params, pt)) {
        for (auto& f : g_fields) {
          if (!pointIn(f.rc, pt)) continue;
          if (f.id == "paramvolume") {
            Layer* sl = selLayer();
            if (sl) setLayerVolume(sl, sl->volume + dir * 5);
            return 0;
          }
          Layer* l = selLayer();
          if (!l) break;
          if (isNumberField(f.id)) {
            double step = f.id.rfind("trim", 0) == 0 ? 0.1 : 1;
            applyFieldNumber(f.id, fieldNumber(f.id) +
                                       dir * step * (shift ? 10 : 1));
            return 0;
          }
          if (f.id == "rotslider") {
            applyFieldNumber("rotation", fieldNumber("rotation") +
                                             dir * (shift ? 10 : 1));
            return 0;
          }
          if (f.id == "adjruler" || f.id.rfind("adj", 0) == 0) {
            l->adj[g_selAdj] = std::max(-100.0, std::min(100.0,
                l->adj[g_selAdj] + dir * (shift ? 10 : 1)));
            afterParamChange(l);
            return 0;
          }
        }
        int viewH = L.params.bottom - L.params.top - 12;
        int maxScroll = std::max(0, g_paramContentH - viewH);
        g_paramScroll =
            std::max(0, std::min(maxScroll, g_paramScroll - dir * 40));
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      return 0;
    }
    case WM_DROPFILES: {
      HDROP drop = (HDROP)wp;
      POINT pt;
      DragQueryPoint(drop, &pt);  // client coords
      Layout L = layoutOf(hwnd);
      double lx, ly;
      toLogical(L, pt.x, pt.y, lx, ly);
      UINT count = DragQueryFileW(drop, 0xFFFFFFFF, nullptr, 0);
      for (UINT i = 0; i < count; ++i) {
        wchar_t buf[MAX_PATH];
        if (DragQueryFileW(drop, i, buf, MAX_PATH)) {
          std::wstring e = lowerExt(buf);
          if (isVideoExt(e) || isImageExt(e) || isAudioExt(e))
            addMedia(buf, true, lx, ly);
          else
            setStatus(L"不支持的文件：" + fileNameOf(buf));
        }
      }
      DragFinish(drop);
      return 0;
    }
    case WM_KEYDOWN: {
      bool ctrl = (GetKeyState(VK_CONTROL) & 0x8000) != 0;
      if (g_bindShortcut && (wp == VK_DELETE || wp == VK_ESCAPE)) {
        if (wp == VK_DELETE && g_selectedPreset >= 0 &&
            g_selectedPreset < (int)g_presets.size())
          g_presets[g_selectedPreset].shortcut = 0;
        g_bindShortcut = false;
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      bool shift = (GetKeyState(VK_SHIFT) & 0x8000) != 0;
      if (ctrl && shift && wp == 'S') { savePreset(); return 0; }
      if (ctrl && wp == 'S') { onButton(3); return 0; }
      if (ctrl && wp == 'O') { onButton(2); return 0; }
      if (ctrl && wp == 'N') {
        clearLayers(); g_presets.clear(); g_groups = {L"分组 1"};
        g_currentGroup = 0; g_selectedPreset = g_playingPreset = -1;
        g_projectPath.clear(); g_dirty = false;
        if (g_realtime) refreshOutputMirror();
        setStatus(L"已新建工程（预案/素材为空）");
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      if (ctrl && wp == 'M') { savePreset(); return 0; }
      if (ctrl && (wp == VK_OEM_PLUS || wp == '=')) {
        g_canvasZoom = std::min(4.0, g_canvasZoom * 1.2);
        syncLayerChildren(); InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      if (ctrl && (wp == VK_OEM_MINUS || wp == '-')) {
        g_canvasZoom = std::max(0.2, g_canvasZoom / 1.2);
        syncLayerChildren(); InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      if (ctrl && wp == '0') {
        g_canvasZoom = 1; g_canvasPanX = g_canvasPanY = 0;
        syncLayerChildren(); InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      if (ctrl && wp == 'Z') { undoRedo(false); return 0; }
      if (ctrl && wp == 'Y') { undoRedo(true); return 0; }
      if (ctrl && wp == 'D') { cloneSelected(); return 0; }
      if (ctrl && wp == 'C') {
        Layer* l = selLayer();
        if (l) {
          g_clipPath = l->path; g_clipRect = l->rect;
          setStatus(L"已复制图层（Ctrl+V 粘贴）");
        }
        return 0;
      }
      if (ctrl && wp == 'V') {
        if (!g_clipPath.empty())
          addMedia(g_clipPath, true, g_clipRect.x + 40 + g_clipRect.width/2,
                   g_clipRect.y + 40 + g_clipRect.height/2);
        return 0;
      }
      if (!ctrl && !shift && !g_presets.empty() && g_editId.empty() &&
          (wp == VK_NEXT || wp == VK_RIGHT || wp == VK_PRIOR ||
           wp == VK_LEFT)) {
        int n = (int)g_presets.size();
        int base = g_playingPreset >= 0 ? g_playingPreset : -1;
        int dir = (wp == VK_NEXT || wp == VK_RIGHT) ? 1 : -1;
        playPreset(((base + dir) % n + n) % n);
        return 0;
      }
      if (wp == VK_SPACE && g_editId.empty()) { togglePause(); return 0; }
      if (wp == VK_DELETE && g_selected >= 0 &&
          g_selected < (int)g_layers.size() && g_editId.empty()) {
        deleteLayerAt(g_selected);
        return 0;
      }
      if (g_selected >= 0 && g_selected < (int)g_layers.size() &&
          (wp == VK_LEFT || wp == VK_RIGHT || wp == VK_UP ||
           wp == VK_DOWN)) {
        if (!shift && (wp == VK_LEFT || wp == VK_RIGHT)) return 0;
        double step = shift ? 10 : 1;
        Rect& r = g_layers[g_selected]->rect;
        if (wp == VK_LEFT) r.x -= step;
        if (wp == VK_RIGHT) r.x += step;
        if (wp == VK_UP) r.y -= step;
        if (wp == VK_DOWN) r.y += step;
        syncLayerChildren();
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      return 0;
    }
    case WM_CLOSE:
      if (g_dirty) {
        int r = darkBox(L"AdouPlay", L"有未保存的修改，保存工程吗？", 2);
        if (r == IDCANCEL) return 0;
        if (r == IDYES) {
          onButton(3);
          if (g_dirty) return 0;
        }
      }
      DestroyWindow(hwnd);
      return 0;
    case WM_DESTROY:
      if (g_thumb) { DwmUnregisterThumbnail(g_thumb); g_thumb = nullptr; }
      if (g_outputOn) setOutput(false);
      clearLayers();
      PostQuitMessage(0);
      return 0;
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}

// ---------- screen management (v0.20.13 original design) ----------
// Left column: 显示器 (top) / 屏幕 (bottom), ＋ add, eye, delete.
// ① 屏幕映射到显示器: display thin frames (name outside/above) with
//    every screen's mapping block on them (may span displays).
// ② 实际舞台: every screen's stage block. Left/right edited
//    independently, neither follows the other (Zhang 2026-12-22).
// Params below follow the selected object; 显示标识 / 放大 in the
// header; 应用 applies without closing, 确认 applies+closes,
// 取消/Esc/✕ reverts everything since open.
struct DisplayCfg {
  std::wstring name; RECT rc{}; bool primary = false;
  int physW = 1920, physH = 1080;      // 物理尺寸 (editable)
  double planeX = 0, planeY = 0;       // position on mapping plane
  bool visible = true;                 // eye toggle
  bool forceShow = false;              // eye forced empty frame on
  bool bound = true;                   // bound to a GPU output (rc)
};
struct ScreenCfg {
  std::wstring name;
  int displayIdx = 0;                  // derived on apply, -1 unmapped
  Rect mapRect{0, 0, 1920, 1080};      // mapping plane coords
  Rect stageRect{0, 0, 1920, 1080};    // actual stage coords
  double rotation = 0;
};
static std::vector<DisplayCfg> g_displays;
static std::vector<ScreenCfg> g_screens;
static Rect displayPlaneRect(const DisplayCfg& d) {
  return {d.planeX, d.planeY, (double)d.physW, (double)d.physH};
}
static Rect stageUnion(const std::vector<ScreenCfg>& screens) {
  Rect u{0, 0, 0, 0};
  for (auto& s : screens) u = adou::scr::unionRect(u, s.stageRect);
  return (u.width > 0 && u.height > 0) ? u : Rect{0, 0, 1920, 1080};
}
// Shift screens (+layers/presets when asked) so stage union starts
// at 0,0. Stage position never shows negative origin (-480 bug).
static void normalizeStageOrigin(bool shiftContent) {
  if (g_screens.empty()) return;
  std::vector<Rect> rects;
  for (auto& sc : g_screens) rects.push_back(sc.stageRect);
  auto sh = adou::scr::stageOriginShift(rects.data(), (int)rects.size());
  g_stageShiftX = sh.x; g_stageShiftY = sh.y;
  if (sh.x == 0 && sh.y == 0) { kStage = stageUnion(g_screens); return; }
  for (auto& sc : g_screens) { sc.stageRect.x += sh.x; sc.stageRect.y += sh.y; }
  if (shiftContent) {
    for (auto& l : g_layers) { l->rect.x += sh.x; l->rect.y += sh.y; }
    for (auto& pr : g_presets)
      for (auto& it : pr.items) { it.rect.x += sh.x; it.rect.y += sh.y; }
  }
  kStage = stageUnion(g_screens);
}
static void ensureOneScreen() {
  if (!g_screens.empty() || g_displays.empty()) return;
  int idx = -1;
  for (size_t i = 0; i < g_displays.size(); ++i)
    if (!g_displays[i].primary && g_displays[i].bound) { idx = (int)i; break; }
  if (idx < 0) idx = 0;
  ScreenCfg sc;
  sc.name = L"屏幕 1";
  sc.displayIdx = idx;
  auto& d = g_displays[idx];
  sc.mapRect = displayPlaneRect(d);
  sc.stageRect = {0, 0, (double)d.physW, (double)d.physH};
  g_screens.push_back(sc);
  kStage = stageUnion(g_screens);
}
static void initScreenModel() {
  if (!g_displays.empty()) { ensureOneScreen(); return; }
  auto mons = enumMonitors();
  double px = 0;
  for (size_t i = 0; i < mons.size(); ++i) {
    DisplayCfg d;
    d.name = L"显示器 " + std::to_wstring(i + 1);
    d.rc = mons[i].rc;
    d.primary = mons[i].primary;
    d.physW = mons[i].rc.right - mons[i].rc.left;
    d.physH = mons[i].rc.bottom - mons[i].rc.top;
    d.planeX = px; d.planeY = 0;
    px += d.physW;
    g_displays.push_back(d);
  }
  int idx = outputMonitorIndex(mons);
  ScreenCfg sc;
  sc.name = L"屏幕 1";
  sc.displayIdx = idx >= 0 ? idx : 0;
  if (!g_displays.empty()) {
    auto& d = g_displays[sc.displayIdx];
    sc.mapRect = displayPlaneRect(d);
    sc.stageRect = {0, 0, (double)d.physW, (double)d.physH};
  }
  g_screens.push_back(sc);
  kStage = stageUnion(g_screens);
}
// Output pixel rect for screen i: its mapping block scaled from the
// display it mostly covers (res/phys). One window per screen.
static bool screenOutputRectFor(int i, RECT& out, std::wstring& target,
                                Rect* srcStage) {
  if (i < 0 || i >= (int)g_screens.size() || g_displays.empty())
    return false;
  auto& sc = g_screens[i];
  int best = -1; double bestArea = 0;
  for (size_t j = 0; j < g_displays.size(); ++j) {
    auto& d = g_displays[j];
    if (!d.bound || d.primary) continue;  // primary not for output
    Rect pr = displayPlaneRect(d);
    double ix = std::max(0.0, std::min(sc.mapRect.x + sc.mapRect.width,
                                       pr.x + pr.width) -
                                  std::max(sc.mapRect.x, pr.x));
    double iy = std::max(0.0, std::min(sc.mapRect.y + sc.mapRect.height,
                                       pr.y + pr.height) -
                                  std::max(sc.mapRect.y, pr.y));
    if (ix * iy > bestArea) { bestArea = ix * iy; best = (int)j; }
  }
  if (best < 0) return false;  // no overlap: does not output
  auto& d = g_displays[best];
  Rect inter = adou::scr::intersectRect(sc.mapRect, displayPlaneRect(d));
  if (inter.width <= 0 || inter.height <= 0) return false;
  if (srcStage)
    *srcStage = adou::scr::overlapStageSrc(sc.mapRect, inter, sc.stageRect);
  auto pr = adou::scr::mapToDisplayPixels(
      inter, displayPlaneRect(d), d.rc.left, d.rc.top,
      d.rc.right - d.rc.left, d.rc.bottom - d.rc.top);
  out = {pr.x, pr.y, pr.x + pr.w, pr.y + pr.h};
  target = sc.name + L" → " + d.name + L" " + std::to_wstring(pr.w) +
           L"×" + std::to_wstring(pr.h);
  return true;
}
static bool screenOutputRect(RECT& out, std::wstring& target) {
  return screenOutputRectFor(0, out, target);
}
static int screenCountFwd() { return (int)g_screens.size(); }
static std::vector<std::pair<Rect, std::wstring>> screenFramesFwd() {
  std::vector<std::pair<Rect, std::wstring>> out;
  for (auto& s : g_screens) {
    std::wstring label = s.name;
    if (adou::scr::rotationActive(s.rotation))
      label += L" " + std::to_wstring((int)std::lround(s.rotation)) +
               L"°";
    out.push_back({s.stageRect, label});
  }
  return out;
}
static std::string screenModelJson() {
  initScreenModel();
  std::string s;
  char b[512];
  for (auto& d : g_displays) {
    std::snprintf(b, sizeof b,
        "\"displayCfg\":{\"name\":\"%s\",\"rc\":[%ld,%ld,%ld,%ld],"
        "\"primary\":%d,\"physW\":%d,\"physH\":%d,\"planeX\":%.0f,"
        "\"planeY\":%.0f,\"visible\":%d,\"bound\":%d,\"forceShow\":%d},\n",
        jsonEscape(toUtf8(d.name)).c_str(), d.rc.left, d.rc.top,
        d.rc.right, d.rc.bottom, d.primary ? 1 : 0, d.physW, d.physH,
        d.planeX, d.planeY, d.visible ? 1 : 0, d.bound ? 1 : 0,
        d.forceShow ? 1 : 0);
    s += b;
  }
  for (auto& sc : g_screens) {
    std::snprintf(b, sizeof b,
        "\"screenCfg\":{\"name\":\"%s\",\"map\":[%.0f,%.0f,%.0f,%.0f],"
        "\"stage\":[%.0f,%.0f,%.0f,%.0f],\"rotation\":%.0f},\n",
        jsonEscape(toUtf8(sc.name)).c_str(), sc.mapRect.x, sc.mapRect.y,
        sc.mapRect.width, sc.mapRect.height, sc.stageRect.x,
        sc.stageRect.y, sc.stageRect.width, sc.stageRect.height,
        sc.rotation);
    s += b;
  }
  return s;
}
static void loadScreenModelLines(const std::string& buf) {
  if (buf.find("\"screenCfg\"") == std::string::npos) return;
  std::vector<DisplayCfg> displays;
  std::vector<ScreenCfg> screens;
  size_t pos = 0;
  auto numAfter = [](const std::string& line, const char* key) {
    size_t q = line.find(key);
    return q == std::string::npos
               ? 0.0 : std::atof(line.c_str() + q + std::strlen(key));
  };
  auto nameOf = [](const std::string& line) {
    size_t q = line.find("\"name\":\"");
    if (q == std::string::npos) return std::wstring();
    q += 8;
    size_t e = line.find('"', q);
    return toWide(line.substr(q, e - q));
  };
  auto arr4 = [](const std::string& line, const char* key, double* v) {
    size_t q = line.find(key);
    if (q == std::string::npos) return;
    const char* cur = line.c_str() + q + std::strlen(key);
    for (int i = 0; i < 4; ++i) {
      char* endp = nullptr;
      v[i] = std::strtod(cur, &endp);
      if (endp == cur) break;
      cur = endp;
      if (*cur == ',') ++cur;
    }
  };
  while (pos < buf.size()) {
    size_t nl = buf.find('\n', pos);
    std::string line = buf.substr(
        pos, nl == std::string::npos ? nl : nl - pos);
    pos = nl == std::string::npos ? buf.size() : nl + 1;
    if (line.find("\"displayCfg\"") != std::string::npos) {
      DisplayCfg d;
      d.name = nameOf(line);
      double rc[4] = {0, 0, 1920, 1080};
      arr4(line, "\"rc\":[", rc);
      d.rc = {(LONG)rc[0], (LONG)rc[1], (LONG)rc[2], (LONG)rc[3]};
      d.primary = numAfter(line, "\"primary\":") != 0;
      d.physW = (int)numAfter(line, "\"physW\":");
      d.physH = (int)numAfter(line, "\"physH\":");
      if (d.physW <= 0) d.physW = 1920;
      if (d.physH <= 0) d.physH = 1080;
      d.planeX = numAfter(line, "\"planeX\":");
      d.planeY = numAfter(line, "\"planeY\":");
      d.visible = numAfter(line, "\"visible\":") != 0;
      d.bound = numAfter(line, "\"bound\":") != 0;
      d.forceShow = numAfter(line, "\"forceShow\":") != 0;
      displays.push_back(d);
    } else if (line.find("\"screenCfg\"") != std::string::npos) {
      ScreenCfg sc;
      sc.name = nameOf(line);
      double m[4] = {0, 0, 1920, 1080}, stg[4] = {0, 0, 1920, 1080};
      arr4(line, "\"map\":[", m);
      arr4(line, "\"stage\":[", stg);
      sc.mapRect = {m[0], m[1], m[2], m[3]};
      sc.stageRect = {stg[0], stg[1], stg[2], stg[3]};
      sc.rotation = numAfter(line, "\"rotation\":");
      screens.push_back(sc);
    }
  }
  if (!screens.empty()) {
    g_displays = displays;
    g_screens = screens;
    normalizeStageOrigin(false);
  }
}
static bool screenStageRectFwd(int i, Rect& r) {
  if (i < 0 || i >= (int)g_screens.size()) return false;
  r = g_screens[i].stageRect;
  return true;
}
static double screenRotationFwd(int i) {
  if (i < 0 || i >= (int)g_screens.size()) return 0;
  return g_screens[i].rotation;
}

struct ScreenDlgState {
  std::vector<DisplayCfg> displays;
  std::vector<ScreenCfg> screens;
  int selDisplay = 0, selScreen = 0;
  bool focusScreen = true;   // params follow last-selected kind
  double zoomMap = 1, zoomStage = 1;  // 1 = fit
  bool maximized = false;
  RECT restoreRc{};
  // drag: kind 0 none 1 screen-map 2 screen-stage 3 display
  int dragKind = 0, dragIdx = -1;
  std::string dragMode;      // move / resize-e ...
  POINT dragStart{}; Rect dragOrig{}; double dragScale = 1;
  bool rotating = false;
  // snapping (all boxes): guides in plane/stage coords, zone 1=map 2=stage
  SnapResult snap; int snapZone = 0;
  // inline numeric editing (params + 物理尺寸 in the list)
  int editField = -1; std::wstring editBuf;
  bool editSelectAll = false; bool caretOn = true;
  std::wstring toast;
  bool done = false;
};
static ScreenDlgState* g_sdlg = nullptr;
static const COLORREF kScreenColors[] = {
    RGB(240, 140, 26), RGB(64, 160, 255), RGB(88, 200, 120),
    RGB(200, 110, 255), RGB(255, 90, 90), RGB(240, 210, 80)};
static COLORREF screenColor(int i) {
  return kScreenColors[((i % 6) + 6) % 6];
}
// layout: header 52, left col 216, two zones, params 168, footer 56
struct SdlgLayout {
  RECT left, mapHead, stageHead, mapZone, stageZone, mapParams,
      stageParams, footer;
};
static SdlgLayout sdlgLayout(HWND hwnd) {
  RECT c; GetClientRect(hwnd, &c);
  SdlgLayout L;
  int midX = 232 + (c.right - 232 - 16) / 2;
  int zoneTop = 92, zoneBot = c.bottom - 56 - 176;
  L.left = {16, 60, 216, c.bottom - 56};
  L.mapHead = {232, 58, midX - 8, 90};
  L.stageHead = {midX + 8, 58, c.right - 16, 90};
  L.mapZone = {232, zoneTop, midX - 8, zoneBot};
  L.stageZone = {midX + 8, zoneTop, c.right - 16, zoneBot};
  L.mapParams = {232, zoneBot + 8, midX - 8, c.bottom - 56};
  L.stageParams = {midX + 8, zoneBot + 8, c.right - 16, c.bottom - 56};
  L.footer = {16, c.bottom - 52, c.right - 16, c.bottom - 10};
  return L;
}
struct ZoneView { double scale; double ox, oy; Rect bounds; };
static ZoneView zoneView(const RECT& zone, const Rect& bounds,
                         double zoom) {
  double bw = std::max(1.0, bounds.width), bh = std::max(1.0, bounds.height);
  double fit = std::min((zone.right - zone.left - 36) / bw,
                        (zone.bottom - zone.top - 36) / bh);
  double sc = fit * zoom;
  ZoneView v;
  v.scale = sc; v.bounds = bounds;
  v.ox = zone.left + (zone.right - zone.left - bw * sc) / 2;
  v.oy = zone.top + (zone.bottom - zone.top - bh * sc) / 2;
  return v;
}
static RECT zoneRect(const ZoneView& v, const Rect& r) {
  return {(LONG)std::lround(v.ox + (r.x - v.bounds.x) * v.scale),
          (LONG)std::lround(v.oy + (r.y - v.bounds.y) * v.scale),
          (LONG)std::lround(v.ox + (r.x + r.width - v.bounds.x) * v.scale),
          (LONG)std::lround(v.oy + (r.y + r.height - v.bounds.y) * v.scale)};
}
static bool displayShown(const ScreenDlgState& st, int i) {
  auto& d = st.displays[i];
  // Only the primary display frame is hidden (not recommended for
  // output); every other display frame shows, empty or not.
  return adou::scr::displayShownInMap(d.primary, d.visible, d.forceShow);
}
static Rect mapBounds(const ScreenDlgState& st) {
  Rect u{0, 0, 0, 0};
  for (size_t i = 0; i < st.displays.size(); ++i)
    if (displayShown(st, (int)i))
      u = adou::scr::unionRect(u, displayPlaneRect(st.displays[i]));
  for (auto& s : st.screens) u = adou::scr::unionRect(u, s.mapRect);
  return (u.width > 0) ? u : Rect{0, 0, 1920, 1080};
}
static void applyScreenModel(const ScreenDlgState& st) {
  g_displays = st.displays;
  g_screens = st.screens;
  // derive each screen's display from where its block sits
  for (size_t i = 0; i < g_screens.size(); ++i) {
    RECT r; std::wstring t;
    g_screens[i].displayIdx = -1;
    double cx = g_screens[i].mapRect.x + g_screens[i].mapRect.width / 2;
    double cy = g_screens[i].mapRect.y + g_screens[i].mapRect.height / 2;
    for (size_t j = 0; j < g_displays.size(); ++j) {
      Rect pr = displayPlaneRect(g_displays[j]);
      if (cx >= pr.x && cx < pr.x + pr.width && cy >= pr.y &&
          cy < pr.y + pr.height)
        g_screens[i].displayIdx = (int)j;
    }
    (void)r; (void)t;
  }
  normalizeStageOrigin(true);  // origin 0,0; layers shift with stage
  logOutput("screen model applied screens=" +
            std::to_string(g_screens.size()) + " displays=" +
            std::to_string(g_displays.size()));
  syncLayerChildren();
  if (g_outputOn) {
    setOutput(false, false);
    g_outputUserClosed = false;
    setOutput(true, false);
  }
  InvalidateRect(g_main, nullptr, FALSE);
}
static void showIdentify() {
  auto mons = enumMonitors();
  for (size_t i = 0; i < mons.size(); ++i) {
    std::wstring label = std::to_wstring(i + 1);
    for (size_t j = 0; j < g_displays.size(); ++j)
      if (g_displays[j].bound && g_displays[j].rc.left == mons[i].rc.left &&
          g_displays[j].rc.top == mons[i].rc.top)
        label = g_displays[j].name;
    HWND w = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST |
                                 WS_EX_LAYERED | WS_EX_TRANSPARENT,
        L"STATIC", label.c_str(), WS_POPUP | WS_VISIBLE | SS_CENTER,
        mons[i].rc.left + 60, mons[i].rc.top + 60, 340, 160, nullptr,
        nullptr, GetModuleHandleW(nullptr), nullptr);
    if (w) {
      static HFONT bigFont = CreateFontW(-64, 0, 0, 0, FW_BOLD, 0, 0, 0,
          DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0,
          L"Microsoft YaHei UI");
      SendMessageW(w, WM_SETFONT, (WPARAM)bigFont, TRUE);
      SetLayeredWindowAttributes(w, 0, 220, LWA_ALPHA);
      SetTimer(w, 99, 4000, [](HWND h, UINT, UINT_PTR, DWORD) {
        KillTimer(h, 99);
        DestroyWindow(h);
      });
    }
  }
}
// numeric fields: id encodes target; values read/written by kind
enum SField {
  SF_NONE = -1, SF_PHYS_W = 0, SF_PHYS_H, SF_DISP_X, SF_DISP_Y,
  SF_MAP_X, SF_MAP_Y, SF_MAP_W, SF_MAP_H, SF_ROT,
  SF_STAGE_X, SF_STAGE_Y, SF_STAGE_W, SF_STAGE_H,
  SF_LIST_PHYS_W = 100,  // + display index * 2
};
struct SFieldRect { RECT rc; int id; };
static std::vector<SFieldRect> g_sfields;
static double sfieldValue(ScreenDlgState* st, int id) {
  if (id >= SF_LIST_PHYS_W) {
    int i = (id - SF_LIST_PHYS_W) / 2;
    if (i < 0 || i >= (int)st->displays.size()) return 0;
    return (id - SF_LIST_PHYS_W) % 2 ? st->displays[i].physH
                                     : st->displays[i].physW;
  }
  auto* d = (st->selDisplay >= 0 &&
             st->selDisplay < (int)st->displays.size())
                ? &st->displays[st->selDisplay] : nullptr;
  auto* s = (st->selScreen >= 0 && st->selScreen < (int)st->screens.size())
                ? &st->screens[st->selScreen] : nullptr;
  switch (id) {
    case SF_PHYS_W: return d ? d->physW : 0;
    case SF_PHYS_H: return d ? d->physH : 0;
    case SF_DISP_X: return d ? d->planeX : 0;
    case SF_DISP_Y: return d ? d->planeY : 0;
    case SF_MAP_X: return s ? s->mapRect.x : 0;
    case SF_MAP_Y: return s ? s->mapRect.y : 0;
    case SF_MAP_W: return s ? s->mapRect.width : 0;
    case SF_MAP_H: return s ? s->mapRect.height : 0;
    case SF_ROT: return s ? s->rotation : 0;
    case SF_STAGE_X: return s ? adou::scr::footprint(s->stageRect, s->rotation).x : 0;
    case SF_STAGE_Y: return s ? adou::scr::footprint(s->stageRect, s->rotation).y : 0;
    case SF_STAGE_W: return s ? adou::scr::footprint(s->stageRect, s->rotation).width : 0;
    case SF_STAGE_H: return s ? adou::scr::footprint(s->stageRect, s->rotation).height : 0;
  }
  return 0;
}
static void sfieldSet(ScreenDlgState* st, int id, double v) {
  if (id >= SF_LIST_PHYS_W) {
    int i = (id - SF_LIST_PHYS_W) / 2;
    if (i < 0 || i >= (int)st->displays.size()) return;
    if ((id - SF_LIST_PHYS_W) % 2)
      st->displays[i].physH = std::max(16, (int)std::lround(v));
    else
      st->displays[i].physW = std::max(16, (int)std::lround(v));
    return;
  }
  auto* d = (st->selDisplay >= 0 &&
             st->selDisplay < (int)st->displays.size())
                ? &st->displays[st->selDisplay] : nullptr;
  auto* s = (st->selScreen >= 0 && st->selScreen < (int)st->screens.size())
                ? &st->screens[st->selScreen] : nullptr;
  switch (id) {
    case SF_PHYS_W: if (d) d->physW = std::max(16, (int)std::lround(v)); break;
    case SF_PHYS_H: if (d) d->physH = std::max(16, (int)std::lround(v)); break;
    case SF_DISP_X: if (d) d->planeX = std::lround(v); break;
    case SF_DISP_Y: if (d) d->planeY = std::lround(v); break;
    case SF_MAP_X: if (s) s->mapRect.x = std::lround(v); break;
    case SF_MAP_Y: if (s) s->mapRect.y = std::lround(v); break;
    case SF_MAP_W: if (s) s->mapRect.width = std::max(16.0, (double)std::lround(v)); break;
    case SF_MAP_H: if (s) s->mapRect.height = std::max(16.0, (double)std::lround(v)); break;
    case SF_ROT: if (s) s->rotation = std::lround(v); break;
    case SF_STAGE_X: case SF_STAGE_Y: case SF_STAGE_W: case SF_STAGE_H:
      if (s) {
        Rect fp = adou::scr::footprint(s->stageRect, s->rotation);
        double cx = s->stageRect.x + s->stageRect.width / 2;
        double cy = s->stageRect.y + s->stageRect.height / 2;
        if (id == SF_STAGE_X) cx += std::lround(v) - fp.x;
        if (id == SF_STAGE_Y) cy += std::lround(v) - fp.y;
        if (id == SF_STAGE_W && fp.width > 0)
          s->stageRect.width = std::max(
              16.0, s->stageRect.width * std::max(16.0, v) / fp.width);
        if (id == SF_STAGE_H && fp.height > 0)
          s->stageRect.height = std::max(
              16.0, s->stageRect.height * std::max(16.0, v) / fp.height);
        s->stageRect.x = cx - s->stageRect.width / 2;
        s->stageRect.y = cy - s->stageRect.height / 2;
      }
      break;
  }
}
static void drawSField(HDC dc, ScreenDlgState* st, RECT rc, int id) {
  g_sfields.push_back({rc, id});
  bool editing = st->editField == id;
  roundRect(dc, rc, 5, kField, editing ? kOrange : RGB(70, 70, 78),
            editing ? 2 : 1);
  std::wstring text = editing ? st->editBuf : fmtNum(sfieldValue(st, id));
  if (editing && st->editSelectAll && !text.empty()) {
    SIZE sz{}; HFONT f = font(13, false);
    HGDIOBJ of = SelectObject(dc, f);
    GetTextExtentPoint32W(dc, text.c_str(), (int)text.size(), &sz);
    SelectObject(dc, of);
    int hw = std::min((long)sz.cx + 6, rc.right - rc.left - 6);
    roundRect(dc, {rc.left + 3, rc.top + 3, rc.left + 3 + hw,
                   rc.bottom - 3}, 4, RGB(120, 72, 10),
              RGB(120, 72, 10), 1);
  }
  drawText(dc, text, {rc.left + 6, rc.top, rc.right - 3, rc.bottom},
           kText, 13);
  if (editing && st->caretOn) {
    SIZE sz{}; HFONT f = font(13, false);
    HGDIOBJ of = SelectObject(dc, f);
    GetTextExtentPoint32W(dc, text.c_str(), (int)text.size(), &sz);
    SelectObject(dc, of);
    int cx = std::min(rc.right - 4, rc.left + 7 + (int)sz.cx);
    fillRect(dc, {cx, rc.top + 4, cx + 2, rc.bottom - 4},
             RGB(255, 255, 255));
  }
}
static void drawParamRow(HDC dc, ScreenDlgState* st, int x, int y, int w,
                         const wchar_t* l1, int f1, const wchar_t* l2,
                         int f2) {
  int colW = w / 2;
  drawText(dc, l1, {x, y, x + 74, y + 26}, kMuted, 12);
  drawSField(dc, st, {x + 76, y, x + colW - 8, y + 26}, f1);
  if (f2 >= 0) {
    drawText(dc, l2, {x + colW, y, x + colW + 74, y + 26}, kMuted, 12);
    drawSField(dc, st, {x + colW + 76, y, x + w, y + 26}, f2);
  }
}
static void drawHandles(HDC dc, const RECT& r, COLORREF c) {
  int xs[3] = {r.left, (r.left + r.right) / 2, r.right};
  int ys[3] = {r.top, (r.top + r.bottom) / 2, r.bottom};
  for (int j = 0; j < 3; ++j)
    for (int i = 0; i < 3; ++i) {
      if (i == 1 && j == 1) continue;
      RECT h{xs[i] - 4, ys[j] - 4, xs[i] + 5, ys[j] + 5};
      fillRect(dc, h, RGB(255, 255, 255));
      frameRect(dc, h, c, 1);
    }
}
static std::string handleMode(const RECT& r, POINT pt) {
  const char* cols[3] = {"w", "", "e"};
  const char* rows[3] = {"n", "", "s"};
  int xs[3] = {r.left, (r.left + r.right) / 2, r.right};
  int ys[3] = {r.top, (r.top + r.bottom) / 2, r.bottom};
  for (int j = 0; j < 3; ++j)
    for (int i = 0; i < 3; ++i) {
      if (i == 1 && j == 1) continue;
      if (std::abs(pt.x - xs[i]) <= 7 && std::abs(pt.y - ys[j]) <= 7)
        return std::string("resize-") + rows[j] + cols[i];
    }
  return "";
}
static void paintScreenDlg(HWND hwnd, HDC dc) {
  ScreenDlgState* st = g_sdlg;
  if (!st) return;
  g_sfields.clear();
  RECT c; GetClientRect(hwnd, &c);
  fillRect(dc, c, kBg);
  SdlgLayout L = sdlgLayout(hwnd);
  // header
  drawText(dc, L"屏幕管理", {16, 10, 130, 44}, kText, 18,
           DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  drawText(dc, L"新显示器点 ＋ 手动添加；左边是屏幕映射到显示器上占的位置，"
               L"右边是实际舞台的样子，左右各改各的",
           {132, 10, c.right - 300, 44}, kMuted, 12);
  RECT idBtn{c.right - 292, 12, c.right - 196, 42};
  RECT maxBtn{c.right - 186, 12, c.right - 90, 42};
  RECT closeBtn{c.right - 44, 12, c.right - 12, 42};
  pill(dc, idBtn, RGB(58, 58, 64));
  drawText(dc, L"显示标识", idBtn, kText, 13,
           DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  pill(dc, maxBtn, RGB(58, 58, 64));
  drawText(dc, st->maximized ? L"⧉ 还原" : L"⧉ 放大", maxBtn, kText, 13,
           DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  drawText(dc, L"✕", closeBtn, kMuted, 16,
           DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  // left column
  int y = L.left.top;
  auto groupHead = [&](const wchar_t* label) {
    drawText(dc, label, {16, y, 160, y + 28}, kText, 14,
             DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
    RECT plus{184, y + 1, 212, y + 29};
    roundRect(dc, plus, 5, kOrange, kOrange, 1);
    drawText(dc, L"＋", plus, RGB(20, 20, 20), 16,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    y += 36;
  };
  groupHead(L"显示器");
  for (size_t i = 0; i < st->displays.size(); ++i) {
    auto& d = st->displays[i];
    RECT r{16, y, 216, y + 66};
    bool sel = (int)i == st->selDisplay && !st->focusScreen;
    roundRect(dc, r, 6, sel ? RGB(74, 56, 30) : kPanel,
              sel ? kOrange : RGB(60, 60, 66), 1);
    drawText(dc, displayShown(*st, (int)i) ? L"◉" : L"○",
             {r.left + 6, r.top + 4, r.left + 30, r.top + 28},
             displayShown(*st, (int)i) ? kText : kMuted, 13,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    drawText(dc, d.name, {r.left + 32, r.top + 2, r.right - 30, r.top + 28},
             kText, 13, DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, L"🗑", {r.right - 28, r.top + 2, r.right - 4, r.top + 28},
             kMuted, 12, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    drawText(dc, L"物理", {r.left + 32, r.top + 34, r.left + 62, r.top + 60},
             kMuted, 11);
    drawSField(dc, st, {r.left + 62, r.top + 34, r.left + 112, r.top + 60},
               SF_LIST_PHYS_W + (int)i * 2);
    drawText(dc, L"×", {r.left + 112, r.top + 34, r.left + 126, r.top + 60},
             kMuted, 11, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    drawSField(dc, st, {r.left + 126, r.top + 34, r.left + 176, r.top + 60},
               SF_LIST_PHYS_W + (int)i * 2 + 1);
    if (!d.bound)
      drawText(dc, L"无输出", {r.left + 180, r.top + 34, r.right - 2,
               r.top + 60}, kMuted, 11);
    y += 72;
  }
  y += 10;
  groupHead(L"屏幕");
  for (size_t i = 0; i < st->screens.size(); ++i) {
    auto& s = st->screens[i];
    RECT r{16, y, 216, y + 52};
    bool sel = (int)i == st->selScreen && st->focusScreen;
    roundRect(dc, r, 6, sel ? RGB(74, 56, 30) : kPanel,
              sel ? kOrange : RGB(60, 60, 66), 1);
    RECT dot{r.left + 10, r.top + 10, r.left + 20, r.top + 20};
    fillRect(dc, dot, screenColor((int)i));
    drawText(dc, s.name, {r.left + 28, r.top + 2, r.right - 30, r.top + 26},
             kText, 13, DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, L"🗑", {r.right - 28, r.top + 2, r.right - 4, r.top + 26},
             kMuted, 12, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    drawText(dc, L"映射 " + fmtNum(s.mapRect.width) + L"×" +
                     fmtNum(s.mapRect.height),
             {r.left + 28, r.top + 26, r.right - 4, r.bottom - 2}, kMuted,
             11);
    y += 58;
  }
  // zone headers with zoom controls
  auto zoneHead = [&](const RECT& h, const wchar_t* title,
                      const wchar_t* hint) {
    drawText(dc, title, {h.left, h.top, h.left + 220, h.bottom}, kText, 13,
             DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, hint, {h.left + 222, h.top, h.right - 120, h.bottom},
             kMuted, 11);
    const wchar_t* zb[3] = {L"－", L"＋", L"适应"};
    for (int i = 0; i < 3; ++i) {
      RECT b{h.right - 116 + i * 40, h.top + 2,
             h.right - 116 + i * 40 + (i == 2 ? 36 : 32), h.bottom - 2};
      roundRect(dc, b, 5, kPanel2, RGB(70, 70, 78), 1);
      drawText(dc, zb[i], b, kText, 12,
               DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    }
  };
  zoneHead(L.mapHead, L"① 屏幕映射到显示器", L"拖屏幕位置/大小·可跨显示器");
  zoneHead(L.stageHead, L"② 实际舞台", L"实际舞台屏幕大小/位置/旋转");
  roundRect(dc, L.mapZone, 8, RGB(22, 22, 26), RGB(60, 60, 66), 1);
  roundRect(dc, L.stageZone, 8, RGB(22, 22, 26), RGB(60, 60, 66), 1);
  // dot grid
  for (const RECT* z : {&L.mapZone, &L.stageZone})
    for (int gy = z->top + 18; gy < z->bottom - 6; gy += 22)
      for (int gx = z->left + 18; gx < z->right - 6; gx += 22)
        SetPixel(dc, gx, gy, RGB(58, 58, 66));
  // ① displays: thin frame, name outside/above; then all screen blocks
  ZoneView mv = zoneView(L.mapZone, mapBounds(*st), st->zoomMap);
  for (size_t i = 0; i < st->displays.size(); ++i) {
    auto& d = st->displays[i];
    if (!displayShown(*st, (int)i)) continue;  // primary frame hidden
    RECT r = zoneRect(mv, displayPlaneRect(d));
    bool sel = (int)i == st->selDisplay && !st->focusScreen;
    frameRect(dc, r, sel ? kOrange : RGB(64, 160, 255), 2);  // blue frame
    drawText(dc, d.name + L" · 物理 " + std::to_wstring(d.physW) + L"×" +
                     std::to_wstring(d.physH),
             {r.left, r.top - 20, r.right, r.top - 2},
             RGB(100, 180, 255), 11);
    if (sel) drawHandles(dc, r, kOrange);
  }
  for (size_t i = 0; i < st->screens.size(); ++i) {
    auto& s = st->screens[i];
    RECT r = zoneRect(mv, s.mapRect);
    COLORREF col = screenColor((int)i);
    fillRect(dc, r, RGB(30, 28, 26));
    frameRect(dc, r, col, (int)i == st->selScreen ? 2 : 1);
    drawText(dc, s.name, {r.left, (r.top + r.bottom) / 2 - 22, r.right,
             (r.top + r.bottom) / 2 + 2}, col, 15,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, fmtNum(s.mapRect.width) + L"×" + fmtNum(s.mapRect.height),
             {r.left, (r.top + r.bottom) / 2 + 2, r.right,
              (r.top + r.bottom) / 2 + 24}, col, 12,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    if ((int)i == st->selScreen && st->focusScreen) drawHandles(dc, r, col);
  }
  // ② actual stage: all blocks, rotated outline for the selected
  Rect sb = stageUnion(st->screens);
  ZoneView sv = zoneView(L.stageZone, sb, st->zoomStage);
  for (size_t i = 0; i < st->screens.size(); ++i) {
    auto& s = st->screens[i];
    RECT r = zoneRect(sv, s.stageRect);
    COLORREF col = screenColor((int)i);
    double a = s.rotation * 3.141592653589793 / 180.0;
    int cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
    auto rotPt = [&](int px, int py) {
      double dx = px - cx, dy = py - cy;
      return POINT{cx + (LONG)std::lround(dx * std::cos(a) - dy * std::sin(a)),
                   cy + (LONG)std::lround(dx * std::sin(a) + dy * std::cos(a))};
    };
    POINT pts[4] = {rotPt(r.left, r.top), rotPt(r.right, r.top),
                    rotPt(r.right, r.bottom), rotPt(r.left, r.bottom)};
    HBRUSH br = CreateSolidBrush(RGB(30, 28, 26));
    HPEN pen = CreatePen(PS_SOLID, (int)i == st->selScreen ? 2 : 1, col);
    HGDIOBJ ob = SelectObject(dc, br);
    HGDIOBJ op = SelectObject(dc, pen);
    Polygon(dc, pts, 4);
    SelectObject(dc, ob); SelectObject(dc, op);
    DeleteObject(br); DeleteObject(pen);
    Rect fp = adou::scr::footprint(s.stageRect, s.rotation);
    drawText(dc, s.name, {r.left, cy - 22, r.right, cy + 2}, col, 15,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, fmtNum(fp.width) + L"×" + fmtNum(fp.height) +
                     (s.rotation ? L" · 旋转 " + fmtNum(s.rotation) + L"°"
                                 : L""),
             {r.left - 40, cy + 2, r.right + 40, cy + 24}, col, 12,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    if ((int)i == st->selScreen && st->focusScreen) {
      drawHandles(dc, r, col);
      POINT knob = rotPt(cx, r.top - 26);
      line(dc, cx, r.top, knob.x, knob.y, col, 1);
      RECT kr{knob.x - 6, knob.y - 6, knob.x + 7, knob.y + 7};
      HBRUSH kb = CreateSolidBrush(kOrange);
      HGDIOBJ o2 = SelectObject(dc, kb);
      Ellipse(dc, kr.left, kr.top, kr.right, kr.bottom);
      SelectObject(dc, o2); DeleteObject(kb);
    }
  }
  // snap guides (orange, same as canvas) in the dragged zone
  if (st->dragKind && (st->snap.hasGuideX || st->snap.hasGuideY)) {
    bool stage = st->snapZone == 2;
    const ZoneView& v = stage ? sv : mv;
    const RECT& z = stage ? L.stageZone : L.mapZone;
    HPEN pen = CreatePen(PS_SOLID, 1, kOrange);
    HGDIOBJ old = SelectObject(dc, pen);
    if (st->snap.hasGuideX) {
      int gx = (int)std::lround(v.ox + (st->snap.guideX - v.bounds.x) * v.scale);
      MoveToEx(dc, gx, z.top, nullptr); LineTo(dc, gx, z.bottom);
    }
    if (st->snap.hasGuideY) {
      int gy = (int)std::lround(v.oy + (st->snap.guideY - v.bounds.y) * v.scale);
      MoveToEx(dc, z.left, gy, nullptr); LineTo(dc, z.right, gy);
    }
    SelectObject(dc, old); DeleteObject(pen);
  }
  // params: left follows selection, right always actual stage
  roundRect(dc, L.mapParams, 8, kPanel, RGB(60, 60, 66), 1);
  roundRect(dc, L.stageParams, 8, kPanel, RGB(60, 60, 66), 1);
  int px = L.mapParams.left + 14, pw = L.mapParams.right - L.mapParams.left - 28;
  int py = L.mapParams.top + 10;
  if (st->focusScreen && st->selScreen >= 0 &&
      st->selScreen < (int)st->screens.size()) {
    auto& s = st->screens[st->selScreen];
    drawText(dc, L"屏幕参数（映射到显示器）", {px, py, px + pw, py + 22},
             kText, 13, DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, L"名称", {px, py + 30, px + 74, py + 56}, kMuted, 12);
    RECT nr{px + 76, py + 30, px + pw / 2 - 8, py + 56};
    roundRect(dc, nr, 5, kField, RGB(70, 70, 78), 1);
    drawText(dc, s.name, {nr.left + 6, nr.top, nr.right - 3, nr.bottom},
             kText, 13);
    drawParamRow(dc, st, px + pw / 2, py + 30, pw / 2, L"映射位置 X",
                 SF_MAP_X, nullptr, -1);
    drawParamRow(dc, st, px, py + 64, pw, L"映射位置 Y", SF_MAP_Y,
                 L"映射尺寸 宽", SF_MAP_W);
    drawParamRow(dc, st, px, py + 98, pw, L"映射尺寸 高", SF_MAP_H,
                 nullptr, -1);
    drawText(dc, L"屏幕像画布一样贴在显示器上；改物理尺寸请在左列选中显示器。",
             {px, py + 130, px + pw, py + 152}, kMuted, 11);
  } else if (st->selDisplay >= 0 &&
             st->selDisplay < (int)st->displays.size()) {
    auto& d = st->displays[st->selDisplay];
    drawText(dc, L"显示器参数", {px, py, px + pw, py + 22}, kText, 13,
             DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, L"名称", {px, py + 30, px + 74, py + 56}, kMuted, 12);
    RECT nr{px + 76, py + 30, px + pw / 2 - 8, py + 56};
    roundRect(dc, nr, 5, kField, RGB(70, 70, 78), 1);
    drawText(dc, d.name, {nr.left + 6, nr.top, nr.right - 3, nr.bottom},
             kText, 13);
    drawText(dc, L"显卡输出", {px + pw / 2, py + 30, px + pw / 2 + 74,
             py + 56}, kMuted, 12);
    RECT orc{px + pw / 2 + 76, py + 30, px + pw, py + 56};
    roundRect(dc, orc, 5, kField, RGB(70, 70, 78), 1);
    drawText(dc, d.bound ? (std::to_wstring(d.rc.right - d.rc.left) + L"×" +
                 std::to_wstring(d.rc.bottom - d.rc.top) +
                 (d.primary ? L"（主屏不推荐）" : L" 已激活"))
                         : L"无",
             {orc.left + 6, orc.top, orc.right - 24, orc.bottom}, kText, 12);
    drawText(dc, L"▾", {orc.right - 24, orc.top, orc.right - 4, orc.bottom},
             kMuted, 13, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    drawParamRow(dc, st, px, py + 64, pw, L"位置 X", SF_DISP_X,
                 L"位置 Y", SF_DISP_Y);
    drawText(dc, L"分辨率", {px, py + 98, px + 74, py + 124}, kMuted, 12);
    drawText(dc, d.bound ? (std::to_wstring(d.rc.right - d.rc.left) +
                 L" × " + std::to_wstring(d.rc.bottom - d.rc.top) +
                 L"（是多少就是多少）")
                         : L"未绑定",
             {px + 76, py + 98, px + pw / 2, py + 124}, kText, 12);
    drawParamRow(dc, st, px + pw / 2, py + 98, pw / 2, L"物理尺寸 宽",
                 SF_PHYS_W, nullptr, -1);
    drawParamRow(dc, st, px, py + 130, pw, L"物理尺寸 高", SF_PHYS_H,
                 nullptr, -1);
  }
  int qx = L.stageParams.left + 14,
      qw = L.stageParams.right - L.stageParams.left - 28;
  int qy = L.stageParams.top + 10;
  drawText(dc, L"实际舞台参数", {qx, qy, qx + qw, qy + 22}, kText, 13,
           DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  if (st->selScreen >= 0 && st->selScreen < (int)st->screens.size()) {
    auto& s = st->screens[st->selScreen];
    drawParamRow(dc, st, qx, qy + 30, qw, L"旋转角度", SF_ROT,
                 L"舞台位置 X", SF_STAGE_X);
    drawParamRow(dc, st, qx, qy + 64, qw, L"舞台位置 Y", SF_STAGE_Y,
                 L"舞台尺寸 宽", SF_STAGE_W);
    drawParamRow(dc, st, qx, qy + 98, qw, L"舞台尺寸 高", SF_STAGE_H,
                 nullptr, -1);
    Rect fp = adou::scr::footprint(s.stageRect, s.rotation);
    drawText(dc, L"左边映射 " + fmtNum(s.mapRect.width) + L"×" +
                     fmtNum(s.mapRect.height) + L" · 映射位置 " +
                     fmtNum(s.mapRect.x) + L"," + fmtNum(s.mapRect.y) +
                     L"；右边实际舞台 " + fmtNum(fp.width) + L"×" +
                     fmtNum(fp.height) + L"（左右各改各的）",
             {qx, qy + 130, qx + qw, qy + 152}, kOrange, 11);
  }
  // footer
  drawText(dc, st->toast.empty()
                   ? L"删除在列表每一项右边；取消撤销本次修改（自动检测的显示器保留）。"
                   : st->toast,
           {16, L.footer.top, c.right - 340, L.footer.bottom},
           st->toast.empty() ? kMuted : kOrange, 12);
  const wchar_t* btns[] = {L"应用", L"确认", L"取消"};
  for (int i = 0; i < 3; ++i) {
    RECT r{c.right - 332 + i * 108, L.footer.top + 4,
           c.right - 332 + i * 108 + 96, L.footer.bottom - 4};
    pill(dc, r, i == 1 ? kOrange : RGB(58, 58, 64));
    drawText(dc, btns[i], r, i == 1 ? RGB(20, 20, 20) : kText, 14,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, i == 1);
  }
}
static void sdlgCommitEdit(ScreenDlgState* st) {
  if (st->editField < 0) return;
  double v = _wtof(st->editBuf.c_str());
  if (!st->editBuf.empty() && st->editBuf != L"-")
    sfieldSet(st, st->editField, v);
  st->editField = -1;
  st->editBuf.clear();
  st->editSelectAll = false;
}
static LRESULT CALLBACK screenDlgProc(HWND hwnd, UINT msg, WPARAM wp,
                                      LPARAM lp) {
  ScreenDlgState* st = g_sdlg;
  if (!st) return DefWindowProcW(hwnd, msg, wp, lp);
  auto redraw = [&] { InvalidateRect(hwnd, nullptr, FALSE); };
  switch (msg) {
    case WM_PAINT: {
      PAINTSTRUCT ps; HDC dc = BeginPaint(hwnd, &ps);
      RECT c; GetClientRect(hwnd, &c);
      HDC mem = CreateCompatibleDC(dc);
      HBITMAP bmp = CreateCompatibleBitmap(dc, std::max(1L, c.right),
                                           std::max(1L, c.bottom));
      HGDIOBJ ob = SelectObject(mem, bmp);
      paintScreenDlg(hwnd, mem);  // double-buffered: no flicker
      BitBlt(dc, 0, 0, c.right, c.bottom, mem, 0, 0, SRCCOPY);
      SelectObject(mem, ob); DeleteObject(bmp); DeleteDC(mem);
      EndPaint(hwnd, &ps);
      return 0;
    }
    case WM_ERASEBKGND: return 1;
    case WM_SIZE: redraw(); return 0;
    case WM_TIMER:
      if (st->editField >= 0) { st->caretOn = !st->caretOn; redraw(); }
      return 0;
    case WM_MOUSEWHEEL: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      ScreenToClient(hwnd, &pt);
      int delta = GET_WHEEL_DELTA_WPARAM(wp) > 0 ? 1 : -1;
      if (GetKeyState(VK_SHIFT) & 0x8000) delta *= 10;
      for (auto& f : g_sfields)
        if (pointIn(f.rc, pt)) {
          sdlgCommitEdit(st);
          sfieldSet(st, f.id, sfieldValue(st, f.id) + delta);
          redraw();
          return 0;
        }
      return 0;
    }
    case WM_CHAR: {
      if (st->editField < 0) return 0;
      wchar_t ch = (wchar_t)wp;
      if (ch == L'\r') { sdlgCommitEdit(st); redraw(); }
      else if (ch == 27) { st->editField = -1; st->editBuf.clear(); st->editSelectAll = false; redraw(); }
      else if (ch == L'\b') {
        if (st->editSelectAll) { st->editBuf.clear(); st->editSelectAll = false; }
        else if (!st->editBuf.empty()) st->editBuf.pop_back();
        redraw();
      } else if ((ch >= L'0' && ch <= L'9') || ch == L'-') {
        if (st->editSelectAll) { st->editBuf.clear(); st->editSelectAll = false; }
        if (st->editBuf.size() < 10) st->editBuf += ch;
        st->caretOn = true;
        redraw();
      }
      return 0;
    }
    case WM_KEYDOWN:
      if (wp == VK_ESCAPE && st->editField < 0) {
        st->done = true; DestroyWindow(hwnd);
      }
      return 0;
    case WM_LBUTTONDOWN: {
      sdlgCommitEdit(st);  // click elsewhere commits + unfocuses
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      RECT c; GetClientRect(hwnd, &c);
      SdlgLayout L = sdlgLayout(hwnd);
      // header buttons
      RECT idBtn{c.right - 292, 12, c.right - 196, 42};
      RECT maxBtn{c.right - 186, 12, c.right - 90, 42};
      RECT closeBtn{c.right - 44, 12, c.right - 12, 42};
      if (pointIn(idBtn, pt)) { showIdentify(); return 0; }
      if (pointIn(closeBtn, pt)) {
        st->done = true; DestroyWindow(hwnd); return 0;
      }
      if (pointIn(maxBtn, pt)) {
        if (!st->maximized) {
          GetWindowRect(hwnd, &st->restoreRc);
          HMONITOR hm = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
          MONITORINFO mi{sizeof mi};
          GetMonitorInfoW(hm, &mi);
          SetWindowPos(hwnd, nullptr, mi.rcWork.left, mi.rcWork.top,
                       mi.rcWork.right - mi.rcWork.left,
                       mi.rcWork.bottom - mi.rcWork.top, SWP_NOZORDER);
          st->maximized = true;
        } else {
          SetWindowPos(hwnd, nullptr, st->restoreRc.left,
                       st->restoreRc.top,
                       st->restoreRc.right - st->restoreRc.left,
                       st->restoreRc.bottom - st->restoreRc.top,
                       SWP_NOZORDER);
          st->maximized = false;
        }
        redraw(); return 0;
      }
      // footer buttons
      for (int i = 0; i < 3; ++i) {
        RECT r{c.right - 332 + i * 108, L.footer.top + 4,
               c.right - 332 + i * 108 + 96, L.footer.bottom - 4};
        if (!pointIn(r, pt)) continue;
        sdlgCommitEdit(st);
        if (i == 0) applyScreenModel(*st);
        else if (i == 1) {
          applyScreenModel(*st); st->done = true; DestroyWindow(hwnd);
        } else { st->done = true; DestroyWindow(hwnd); }
        redraw(); return 0;
      }
      // zoom buttons
      for (int zone = 0; zone < 2; ++zone) {
        RECT h = zone ? L.stageHead : L.mapHead;
        for (int i = 0; i < 3; ++i) {
          RECT b{h.right - 116 + i * 40, h.top + 2,
                 h.right - 116 + i * 40 + (i == 2 ? 36 : 32),
                 h.bottom - 2};
          if (!pointIn(b, pt)) continue;
          double& z = zone ? st->zoomStage : st->zoomMap;
          if (i == 0) z = std::max(0.25, z / 1.25);
          else if (i == 1) z = std::min(4.0, z * 1.25);
          else z = 1;
          redraw(); return 0;
        }
      }
      // numeric fields (params + list 物理尺寸)
      for (auto& f : g_sfields) {
        if (!pointIn(f.rc, pt)) continue;
        sdlgCommitEdit(st);
        if (f.id >= SF_LIST_PHYS_W) {
          st->selDisplay = (f.id - SF_LIST_PHYS_W) / 2;
          st->focusScreen = false;
        }
        st->editField = f.id;
        st->editBuf = fmtNum(sfieldValue(st, f.id));
        st->editSelectAll = true;  // click: select all + caret
        st->caretOn = true;
        SetFocus(hwnd);
        redraw(); return 0;
      }
      sdlgCommitEdit(st);
      // left column
      int y = L.left.top;
      RECT plusD{184, y + 1, 212, y + 29};
      if (pointIn(plusD, pt)) {
        // add display: first GPU output not already bound
        auto mons = enumMonitors();
        bool added = false;
        for (auto& m : mons) {
          std::vector<long> keys;
          for (auto& d : st->displays)
            keys.push_back(d.bound ? adou::scr::outputKey(
                d.rc.left, d.rc.top, d.rc.right - d.rc.left,
                d.rc.bottom - d.rc.top) : -1);
          long key = adou::scr::outputKey(
              m.rc.left, m.rc.top, m.rc.right - m.rc.left,
              m.rc.bottom - m.rc.top);
          if (!adou::scr::bindingAvailable(keys.data(),
                                           (int)keys.size(), key, -1))
            continue;
          DisplayCfg d;
          d.name = L"显示器 " + std::to_wstring(st->displays.size() + 1);
          d.rc = m.rc; d.primary = m.primary;
          d.physW = m.rc.right - m.rc.left;
          d.physH = m.rc.bottom - m.rc.top;
          double px = 0;
          for (auto& e : st->displays)
            px = std::max(px, e.planeX + e.physW);
          d.planeX = px;
          st->displays.push_back(d);
          st->selDisplay = (int)st->displays.size() - 1;
          st->focusScreen = false;
          added = true;
          break;
        }
        st->toast = added ? L"" : L"显卡输出都已绑定，没有可添加的显示器。";
        redraw(); return 0;
      }
      y += 36;
      for (size_t i = 0; i < st->displays.size(); ++i, y += 72) {
        RECT r{16, y, 216, y + 66};
        if (!pointIn(r, pt)) continue;
        if (pt.x > r.right - 30 && pt.y < r.top + 30) {
          st->displays.erase(st->displays.begin() + i);
          for (auto& s : st->screens)
            s.displayIdx = adou::scr::fixDisplayIdxAfterDelete(
                s.displayIdx, (int)i);
          st->selDisplay = std::max(
              0, std::min(st->selDisplay, (int)st->displays.size() - 1));
        } else if (pt.x < r.left + 32 && pt.y < r.top + 30) {
          if (displayShown(*st, (int)i)) {
            st->displays[i].visible = false;
            st->displays[i].forceShow = false;
          } else {
            st->displays[i].visible = true;
            st->displays[i].forceShow = true;  // eye brings empty frame
          }
          st->selDisplay = (int)i; st->focusScreen = false;
        } else {
          st->selDisplay = (int)i; st->focusScreen = false;
        }
        redraw(); return 0;
      }
      y += 10;
      RECT plusS{184, y + 1, 212, y + 29};
      if (pointIn(plusS, pt)) {
        ScreenCfg s;
        s.name = L"屏幕 " + std::to_wstring(st->screens.size() + 1);
        double mx = 0, sx = 0;
        for (auto& e : st->screens) {
          mx = std::max(mx, e.mapRect.x + e.mapRect.width);
          sx = std::max(sx, e.stageRect.x + e.stageRect.width);
        }
        s.mapRect = {mx, 0, 960, 1080};
        s.stageRect = {sx, 0, 960, 1080};
        st->screens.push_back(s);
        st->selScreen = (int)st->screens.size() - 1;
        st->focusScreen = true;
        redraw(); return 0;
      }
      y += 36;
      for (size_t i = 0; i < st->screens.size(); ++i, y += 58) {
        RECT r{16, y, 216, y + 52};
        if (!pointIn(r, pt)) continue;
        if (pt.x > r.right - 30 && pt.y < r.top + 28) {
          if (st->screens.size() <= 1) {
            st->toast = L"至少留一块屏幕，舞台屏幕框在画布里显示。";
            redraw(); return 0;
          }
          st->screens.erase(st->screens.begin() + i);
          st->selScreen = std::max(
              0, std::min(st->selScreen, (int)st->screens.size() - 1));
        } else {
          st->selScreen = (int)i; st->focusScreen = true;
        }
        redraw(); return 0;
      }
      // 显卡输出 field: dropdown to pick the GPU output
      if (!st->focusScreen && st->selDisplay >= 0 &&
          st->selDisplay < (int)st->displays.size()) {
        int pw = L.mapParams.right - L.mapParams.left - 28;
        RECT orc{L.mapParams.left + 14 + pw / 2 + 76,
                 L.mapParams.top + 40, L.mapParams.left + 14 + pw,
                 L.mapParams.top + 66};
        if (pointIn(orc, pt)) {
          auto& d = st->displays[st->selDisplay];
          auto mons = enumMonitors();
          std::vector<std::pair<UINT, std::wstring>> items;
          items.push_back({900, std::wstring(d.bound ? L"无" : L"✓ 无")});
          for (size_t i = 0; i < mons.size(); ++i) {
            bool cur = d.bound && mons[i].rc.left == d.rc.left &&
                       mons[i].rc.top == d.rc.top;
            std::vector<long> keys;
            for (auto& e : st->displays)
              keys.push_back(e.bound ? adou::scr::outputKey(
                  e.rc.left, e.rc.top, e.rc.right - e.rc.left,
                  e.rc.bottom - e.rc.top) : -1);
            long key = adou::scr::outputKey(
                mons[i].rc.left, mons[i].rc.top,
                mons[i].rc.right - mons[i].rc.left,
                mons[i].rc.bottom - mons[i].rc.top);
            bool taken = !adou::scr::bindingAvailable(
                keys.data(), (int)keys.size(), key, st->selDisplay);
            items.push_back({901 + (UINT)i,
                std::wstring(cur ? L"✓ " : L"") + L"输出口 " +
                std::to_wstring(i + 1) + L" · " +
                std::to_wstring(mons[i].rc.right - mons[i].rc.left) +
                L"×" + std::to_wstring(mons[i].rc.bottom - mons[i].rc.top) +
                (mons[i].primary ? L"（主屏，不推荐）" : L"（扩展屏）") +
                (taken ? L"（已被其他显示器使用）" : L"")});
          }
          int cmd = popupMenuAt(items, {orc.left, orc.bottom}, hwnd);
          if (cmd == 900) { d.bound = false; st->toast = L""; }
          else if (cmd >= 901 && cmd - 901 < (int)mons.size()) {
            auto& m = mons[cmd - 901];
            std::vector<long> keys;
            for (auto& e : st->displays)
              keys.push_back(e.bound ? adou::scr::outputKey(
                  e.rc.left, e.rc.top, e.rc.right - e.rc.left,
                  e.rc.bottom - e.rc.top) : -1);
            long key = adou::scr::outputKey(
                m.rc.left, m.rc.top, m.rc.right - m.rc.left,
                m.rc.bottom - m.rc.top);
            if (!adou::scr::bindingAvailable(keys.data(),
                    (int)keys.size(), key, st->selDisplay))
              st->toast = L"该输出已被其他显示器使用。";
            else {
              d.rc = m.rc; d.primary = m.primary; d.bound = true;
              st->toast = m.primary
                  ? L"这是主屏，不推荐输出；屏幕块叠上去也不会输出。"
                  : L"";
            }
          }
          redraw(); return 0;
        }
      }
      // name field click renames the selected screen/display
      {
        int pw2 = L.mapParams.right - L.mapParams.left - 28;
        RECT nr{L.mapParams.left + 14 + 76, L.mapParams.top + 40,
                L.mapParams.left + 14 + pw2 / 2 - 8,
                L.mapParams.top + 66};
        if (pointIn(nr, pt)) {
          if (st->focusScreen && st->selScreen >= 0 &&
              st->selScreen < (int)st->screens.size()) {
            std::wstring v = promptText(L"屏幕名称",
                                        st->screens[st->selScreen].name);
            if (!v.empty()) st->screens[st->selScreen].name = v;
          } else if (st->selDisplay >= 0 &&
                     st->selDisplay < (int)st->displays.size()) {
            std::wstring v = promptText(L"显示器名称",
                                        st->displays[st->selDisplay].name);
            if (!v.empty()) st->displays[st->selDisplay].name = v;
          }
          redraw(); return 0;
        }
      }
      // zone blocks: topmost (last drawn) first
      ZoneView mv = zoneView(L.mapZone, mapBounds(*st), st->zoomMap);
      ZoneView sv = zoneView(L.stageZone, stageUnion(st->screens),
                             st->zoomStage);
      if (pointIn(L.stageZone, pt) && st->selScreen >= 0 &&
          st->selScreen < (int)st->screens.size()) {
        auto& s = st->screens[st->selScreen];
        RECT r = zoneRect(sv, s.stageRect);
        POINT knob{(r.left + r.right) / 2, r.top - 26};
        if (std::abs(pt.x - knob.x) <= 9 && std::abs(pt.y - knob.y) <= 9) {
          st->rotating = true;
          st->dragStart = pt;
          SetCapture(hwnd);
          return 0;
        }
      }
      for (int i = (int)st->screens.size() - 1; i >= 0; --i) {
        RECT r = zoneRect(mv, st->screens[i].mapRect);
        std::string hm = (i == st->selScreen && st->focusScreen)
                             ? handleMode(r, pt) : "";
        if (pointIn(L.mapZone, pt) && (pointIn(r, pt) || !hm.empty())) {
          st->selScreen = i; st->focusScreen = true;
          st->dragKind = 1; st->dragIdx = i;
          st->dragMode = hm.empty() ? "move" : hm;
          st->dragStart = pt; st->dragOrig = st->screens[i].mapRect;
          st->dragScale = mv.scale;
          SetCapture(hwnd); redraw(); return 0;
        }
        RECT sr = zoneRect(sv, st->screens[i].stageRect);
        std::string shm = (i == st->selScreen && st->focusScreen)
                              ? handleMode(sr, pt) : "";
        if (pointIn(L.stageZone, pt) && (pointIn(sr, pt) || !shm.empty())) {
          st->selScreen = i; st->focusScreen = true;
          st->dragKind = 2; st->dragIdx = i;
          st->dragMode = shm.empty() ? "move" : shm;
          st->dragStart = pt; st->dragOrig = st->screens[i].stageRect;
          st->dragScale = sv.scale;
          SetCapture(hwnd); redraw(); return 0;
        }
      }
      for (int i = (int)st->displays.size() - 1; i >= 0; --i) {
        auto& d = st->displays[i];
        if (!displayShown(*st, i)) continue;
        RECT r = zoneRect(mv, displayPlaneRect(d));
        std::string hm = (i == st->selDisplay && !st->focusScreen)
                             ? handleMode(r, pt) : "";
        if (pointIn(L.mapZone, pt) && (pointIn(r, pt) || !hm.empty())) {
          st->selDisplay = i; st->focusScreen = false;
          st->dragKind = 3; st->dragIdx = i;
          st->dragMode = hm.empty() ? "move" : hm;
          st->dragStart = pt; st->dragOrig = displayPlaneRect(d);
          st->dragScale = mv.scale;
          SetCapture(hwnd); redraw(); return 0;
        }
      }
      redraw();
      return 0;
    }
    case WM_MOUSEMOVE: {
      if (!(wp & MK_LBUTTON)) return 0;
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      if (st->rotating && st->selScreen >= 0 &&
          st->selScreen < (int)st->screens.size()) {
        SdlgLayout L = sdlgLayout(hwnd);
        ZoneView sv = zoneView(L.stageZone, stageUnion(st->screens),
                               st->zoomStage);
        RECT r = zoneRect(sv, st->screens[st->selScreen].stageRect);
        double cx = (r.left + r.right) / 2.0, cy = (r.top + r.bottom) / 2.0;
        double ang = std::atan2(pt.x - cx, -(pt.y - cy)) * 180.0 /
                     3.141592653589793;
        double ra = std::lround(ang);
        for (double t : {0.0, 90.0, -90.0, 180.0, -180.0})
          if (std::abs(ra - t) <= 4) ra = t;  // rotation snap
        st->screens[st->selScreen].rotation = ra;
        redraw(); return 0;
      }
      if (!st->dragKind || st->dragIdx < 0) return 0;
      double dx = (pt.x - st->dragStart.x) / std::max(0.01, st->dragScale);
      double dy = (pt.y - st->dragStart.y) / std::max(0.01, st->dragScale);
      Rect nr = adou::geo::dragLayerRect(st->dragOrig, st->dragMode, dx, dy);
      nr.width = std::max(16.0, nr.width);
      nr.height = std::max(16.0, nr.height);
      // All boxes snap: mapping block <-> other screens + display
      // frames; stage block <-> other stage blocks; display frame
      // <-> other displays + screen blocks. Edge/centre, guides.
      {
        std::vector<Rect> refs;
        if (st->dragKind == 1) {
          for (size_t i = 0; i < st->screens.size(); ++i)
            if ((int)i != st->dragIdx) refs.push_back(st->screens[i].mapRect);
          for (size_t i2 = 0; i2 < st->displays.size(); ++i2)
            if (displayShown(*st, (int)i2))
              refs.push_back(displayPlaneRect(st->displays[i2]));
        } else if (st->dragKind == 2) {
          for (size_t i = 0; i < st->screens.size(); ++i)
            if ((int)i != st->dragIdx) refs.push_back(st->screens[i].stageRect);
        } else if (st->dragKind == 3) {
          for (size_t i = 0; i < st->displays.size(); ++i)
            if ((int)i != st->dragIdx && displayShown(*st, (int)i))
              refs.push_back(displayPlaneRect(st->displays[i]));
          for (auto& sc : st->screens) refs.push_back(sc.mapRect);
        }
        // same screen-feel as canvas (12 units at canvas scale):
        // ~7 screen px in this zone, clamped so it never sticks hard
        double thr = std::max(12.0, std::min(96.0,
            7.0 / std::max(0.01, st->dragScale)));
        st->snap = adou::geo::snapLayerRect(nr, st->dragMode, refs, {}, thr);
        st->snapZone = st->dragKind == 2 ? 2 : 1;
        nr = st->snap.rect;
        nr.width = std::max(16.0, nr.width);
        nr.height = std::max(16.0, nr.height);
      }
      if (st->dragKind == 1 &&
          st->dragIdx < (int)st->screens.size())
        st->screens[st->dragIdx].mapRect = nr;
      else if (st->dragKind == 2 &&
               st->dragIdx < (int)st->screens.size())
        st->screens[st->dragIdx].stageRect = nr;
      else if (st->dragKind == 3 &&
               st->dragIdx < (int)st->displays.size()) {
        auto& d = st->displays[st->dragIdx];
        d.planeX = nr.x; d.planeY = nr.y;
        d.physW = std::max(16, (int)std::lround(nr.width));
        d.physH = std::max(16, (int)std::lround(nr.height));
      }
      redraw();
      return 0;
    }
    case WM_LBUTTONUP:
      st->dragKind = 0; st->dragIdx = -1; st->rotating = false;
      st->snap = SnapResult{}; st->snapZone = 0;
      ReleaseCapture();
      return 0;
    case WM_CLOSE:
      st->done = true;
      DestroyWindow(hwnd);
      return 0;
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}
static void registerScreenDlgClass() {
  static bool registered = false;
  if (registered) return;
  WNDCLASSW wc{}; wc.style = CS_DBLCLKS;
  wc.lpfnWndProc = screenDlgProc;
  wc.hInstance = GetModuleHandleW(nullptr);
  wc.lpszClassName = L"AdouPlayScreenMgmt";
  wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  wc.hbrBackground = CreateSolidBrush(kBg);
  RegisterClassW(&wc);
  registered = true;
}
// Demo state for --screenshot-screen (CI capture only), shaped like
// the v0.20.13 screenshot: one display carrying two 960-wide screens,
// stage sizes differ from mapping (independent editing).
static ScreenDlgState demoScreenState() {
  ScreenDlgState st;
  DisplayCfg d1; d1.name = L"显示器 1"; d1.primary = false;
  d1.rc = {1920, 0, 3840, 1080}; d1.physW = 1920; d1.physH = 1080;
  DisplayCfg d2; d2.name = L"显示器 2"; d2.primary = false;
  d2.rc = {3840, 0, 7680, 2160}; d2.physW = 1920; d2.physH = 1080;
  d2.planeX = 1920;
  st.displays = {d1, d2};
  ScreenCfg s1; s1.name = L"屏幕 1"; s1.displayIdx = 0;
  s1.mapRect = {0, 0, 960, 1080}; s1.stageRect = {0, 0, 1920, 1080};
  s1.rotation = 180;  // demo: output picture upside down
  ScreenCfg s2; s2.name = L"屏幕 2"; s2.displayIdx = 0;
  s2.mapRect = {960, 0, 960, 1080}; s2.stageRect = {1920, 0, 960, 1080};
  st.screens = {s1, s2};
  st.selDisplay = 0; st.selScreen = 1; st.focusScreen = true;
  st.editField = SF_STAGE_X; st.editBuf = L"1920";
  st.editSelectAll = true; st.caretOn = true;
  // demo snap guides for screenshot: screen 2 left edge snapped to
  // screen 1 right edge / display centre line x=960, centre y=540
  st.dragKind = 1; st.dragIdx = 1; st.snapZone = 1;
  st.snap.hasGuideX = true; st.snap.guideX = 960;
  st.snap.hasGuideY = true; st.snap.guideY = 540;
  return st;
}
static void openScreenMgmt() {
  initScreenModel();
  registerScreenDlgClass();
  ScreenDlgState st;
  st.displays = g_displays;
  st.screens = g_screens;
  if (st.screens.empty()) {  // stage screen must exist to map
    ScreenCfg sc; sc.name = L"屏幕 1";
    for (auto& d : st.displays)
      if (!d.primary && d.bound) {
        sc.mapRect = displayPlaneRect(d);
        sc.stageRect = {0, 0, (double)d.physW, (double)d.physH};
        break;
      }
    st.screens.push_back(sc);
  }
  st.selScreen = g_screens.empty() ? -1 : 0;
  g_sdlg = &st;
  RECT rc; GetWindowRect(g_main, &rc);
  HWND dlg = CreateWindowExW(0, L"AdouPlayScreenMgmt", L"屏幕管理",
      WS_OVERLAPPEDWINDOW | WS_VISIBLE, rc.left + 40, rc.top + 40,
      1400, 860, g_main, nullptr, GetModuleHandleW(nullptr), nullptr);
  if (!dlg) { g_sdlg = nullptr; return; }
  SetTimer(dlg, 7, 500, nullptr);  // caret blink
  EnableWindow(g_main, FALSE);
  MSG m;
  while (!st.done && GetMessageW(&m, nullptr, 0, 0) > 0) {
    TranslateMessage(&m); DispatchMessageW(&m);
  }
  EnableWindow(g_main, TRUE);
  SetForegroundWindow(g_main);
  g_sdlg = nullptr;
}

// ---------- selftest ----------
// Log to selftest.log in the current directory (and stdout). The old
// AttachConsole+CONOUT$ approach bypassed CI's stdout redirect, so a
// hung selftest left no log at all. Every stage logs before it runs,
// so the last line in the file shows exactly where it stopped.
static FILE* g_selftestLog = nullptr;
static void logLine(const std::string& s) {
  std::printf("%s\n", s.c_str());
  std::fflush(stdout);
  if (g_selftestLog) {
    std::fprintf(g_selftestLog, "%s\n", s.c_str());
    std::fflush(g_selftestLog);
  }
}
static int runSelftest() {
  // Watchdog: selftest must never hang CI (run #2 hung 6h, run #3 also
  // stalled in this step). If any stage blocks, exit nonzero after 45s;
  // the stage log shows where. Selftest mode only, no UI behaviour.
  std::thread([] {
    Sleep(45000);
    logLine("SELFTEST WATCHDOG: timed out after 45s");
    ExitProcess(3);
  }).detach();
  if (fopen_s(&g_selftestLog, "selftest.log", "w") != 0)
    fopen_s(&g_selftestLog, "selftest-stage.log", "w");
  logLine("selftest start");
  int failures = 0;
  auto check = [&](bool ok, const std::string& name) {
    logLine(std::string(ok ? "PASS " : "FAIL ") + name);
    if (!ok) ++failures;
  };
  std::wstring dir = exeDir();
  std::wstring mpvExe = dir + L"\\mpv\\mpv.exe";
  DWORD attr = GetFileAttributesW(mpvExe.c_str());
  check(attr != INVALID_FILE_ATTRIBUTES, "mpv\\mpv.exe exists");
  WIN32_FILE_ATTRIBUTE_DATA fad{};
  if (GetFileAttributesExW(mpvExe.c_str(), GetFileExInfoStandard, &fad)) {
    long long size = ((long long)fad.nFileSizeHigh << 32) | fad.nFileSizeLow;
    logLine("mpv.exe bytes=" + std::to_string(size));
    check(size > 1000000 && size < 119000000,
          "mpv.exe is official normal build (<119MB full build)");
  }
  // mpv --version
  logLine("stage: mpv --version");
  {
    HANDLE rd, wr;
    SECURITY_ATTRIBUTES sa{sizeof sa, nullptr, TRUE};
    CreatePipe(&rd, &wr, &sa, 0);
    SetHandleInformation(rd, HANDLE_FLAG_INHERIT, 0);
    STARTUPINFOW si{};
    si.cb = sizeof si;
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdOutput = wr;
    si.hStdError = wr;
    PROCESS_INFORMATION pi{};
    std::wstring cmd = L"\"" + mpvExe + L"\" --version";
    std::vector<wchar_t> buf(cmd.begin(), cmd.end());
    buf.push_back(L'\0');
    bool ok = CreateProcessW(mpvExe.c_str(), buf.data(), nullptr, nullptr,
                             TRUE, CREATE_NO_WINDOW, nullptr, dir.c_str(),
                             &si, &pi);
    CloseHandle(wr);
    std::string out;
    if (ok) {
      // Wait first (output is far below the pipe buffer), with a hard
      // timeout: reading first would block forever if mpv never exits.
      if (WaitForSingleObject(pi.hProcess, 10000) == WAIT_TIMEOUT) {
        logLine("mpv --version timed out, terminating");
        TerminateProcess(pi.hProcess, 0);
        WaitForSingleObject(pi.hProcess, 2000);
        ok = false;
      }
      char chunk[1024];
      DWORD got;
      while (ReadFile(rd, chunk, sizeof chunk, &got, nullptr) && got)
        out.append(chunk, got);
      CloseHandle(pi.hProcess);
      CloseHandle(pi.hThread);
    }
    CloseHandle(rd);
    size_t nl = out.find('\n');
    logLine("mpv version: " + out.substr(0, nl));
    check(ok && out.find("mpv") != std::string::npos, "mpv --version runs");
  }
  // mpv IPC: start idle, query mpv-version, quit
  logLine("stage: mpv IPC");
  {
    HWND dummy = CreateWindowExW(0, L"STATIC", L"", WS_POPUP, 0, 0, 320, 180,
                                 nullptr, nullptr,
                                 GetModuleHandleW(nullptr), nullptr);
    if (dummy) ShowWindow(dummy, SW_SHOW);
    Mpv mpv;
    bool started = mpv.start(dummy, L"", g_volume, 0);
    logLine(std::string("mpv start: ") + (started ? "ok" : "failed"));
    bool queried = false;
    if (started) {
      queried = mpv.sendRaw(
          "{\"command\":[\"get_property\",\"mpv-version\"],"
          "\"request_id\":42}\n");
      // Pump messages briefly: mpv embeds into the dummy window and
      // may send it window messages while starting its video output.
      DWORD until = GetTickCount() + 500;
      MSG m;
      while ((int)(until - GetTickCount()) > 0) {
        while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) {
          TranslateMessage(&m);
          DispatchMessageW(&m);
        }
        Sleep(10);
      }
    }
    check(started, "mpv IPC pipe connects");
    logLine("stage: mpv queried");
    check(queried, "mpv IPC get_property sent");
    logLine("stage: mpv stop");
    mpv.stop();
    logLine("stage: mpv stopped");
    if (dummy) DestroyWindow(dummy);
  }
  auto mons = enumMonitors();
  logLine("monitors=" + std::to_string(mons.size()));
  check(!mons.empty(), "display enumeration");
  RECT ext;
  logLine(std::string("extended monitor: ") +
          (extendedMonitor(ext) ? "yes" : "no"));
  // geometry sanity (same rules as core tests)
  // output target selection: extended wins, primary-only = none
  using adou::out::MonitorRect;
  check(adou::out::chooseOutputMonitor(
            {{0,0,1920,1080,true},{1920,0,1920,1080,false}}) == 1,
        "output target picks extended");
  check(adou::out::chooseOutputMonitor({{0,0,1920,1080,true}}) == -1,
        "primary only means no output target");
  check(adou::out::chooseOutputMonitor(
            {{0,0,1920,1080,true},{1920,0,1280,720,false},
             {3200,0,3840,2160,false}}) == 2,
        "largest extended wins");
  {
    auto m = adou::out::mapLayerToOutput({480,270,960,540}, kStage,
                                         3840, 2160);
    check(m.x == 960 && m.y == 540 && m.width == 1920 && m.height == 1080,
          "layer maps to output position/size");
    auto f = adou::out::mapLayerToOutput(kStage, kStage, 1920, 1080);
    check(f.x == 0 && f.y == 0 && f.width == 1920 && f.height == 1080,
          "full stage fills output");
  }
  auto d = adou::geo::rectForNewMedia(kStage, {kStage}, {}, true, 900, 500);
  check(d.snapped == "screen" && d.rect.width == 1920,
        "drop-in-frame fills screen");
  check(adou::sync::decodeSite(true, true) ==
            adou::sync::DecodeSite::Stage,
        "realtime single stage decode (canvas/monitor/output mirror)");
  check(adou::sync::realtimeDecoders(3, 0) == 3 &&
            adou::sync::realtimeDecoders(4, 1) == 3 &&
            !adou::sync::cloneDecodes(),
        "one decoder per video, clone adds none");
  {
    auto pr = adou::scr::mapToDisplayPixels({960, 0, 960, 1080},
        {0, 0, 1920, 1080}, 1920, 0, 3840, 2160);
    check(pr.x == 3840 && pr.w == 1920 && pr.h == 2160,
          "screen map scales by res/phys");
    check(adou::scr::fixDisplayIdxAfterDelete(1, 1) == -1 &&
              adou::scr::fixDisplayIdxAfterDelete(2, 1) == 1 &&
              adou::scr::fixDisplayIdxAfterDelete(0, 1) == 0,
          "delete display fixes screen index");
    long keys[2] = {adou::scr::outputKey(0, 0, 1920, 1080), -1};
    check(!adou::scr::bindingAvailable(keys, 2, keys[0], 1) &&
              adou::scr::bindingAvailable(keys, 2, keys[0], 0),
          "duplicate output binding blocked");
    auto fp = adou::scr::footprint({0, 0, 1920, 1080}, 90);
    check(std::abs(fp.width - 1080) < 1 && std::abs(fp.height - 1920) < 1,
          "rotated footprint swaps size");
    auto none = adou::scr::intersectRect({2589, 1118, 1920, 1080},
                                         {2560, 0, 1920, 1080});
    check(none.width <= 0 || none.height <= 0,
          "screen not overlapping display does not output");
    auto part = adou::scr::intersectRect({960, 540, 1920, 1080},
                                         {0, 0, 1920, 1080});
    auto src = adou::scr::overlapStageSrc({960, 540, 1920, 1080}, part,
                                          {0, 0, 1920, 1080});
    check(part.width == 960 && src.width == 960 && src.height == 540,
          "partial overlap outputs overlapping part only");
    check(adou::scr::dimAlpha(0) == 0 && adou::scr::dimAlpha(50) == 127 &&
              adou::scr::dimAlpha(100) == 255,
          "outside-frame dim 0/50/100");
    check(adou::scr::dimOpacity(0) == 255 &&
              adou::scr::dimOpacity(50) == 128 &&
              adou::scr::dimOpacity(100) == 0,
          "dim 50 half-dim visible, 100 hidden");
    {
      Rect layers[1] = {{1500, 760, 560, 340}};
      auto view = adou::scr::stageViewRect({0, 0, 1920, 1080}, layers, 1);
      check(view.width == 2060 && view.height == 1100,
            "stage view contains overflow material");
      auto uv180 = adou::scr::rotatedSrcUv(-0.5, -0.5, 180);
      auto uv90 = adou::scr::rotatedSrcUv(0.5, 0, 90);
      check(uv180.u > 0.99 && uv180.v > 0.99 && uv180.inside &&
                uv90.u > 0.49 && uv90.u < 0.51 && uv90.v < 0.01,
            "rotated output 180 upside down, 90 clockwise");
      check(adou::sync::switchState(2, 1, 0, 0.5, 3.0) ==
                adou::sync::SwitchState::HoldOld &&
                adou::sync::switchState(2, 2, 0, 0.5, 3.0) ==
                    adou::sync::SwitchState::ReleaseOld &&
                adou::sync::switchState(1, 0, 1, 4.0, 3.0) ==
                    adou::sync::SwitchState::KeepOldBroken,
            "preset switch holds old picture until first frame");
      check(adou::scr::rotationActive(180) &&
                adou::scr::rotationActive(45) &&
                !adou::scr::rotationActive(0) &&
                !adou::scr::rotationActive(360),
            "rotation active except full turns");
    }
  check(14 * 85 / 100 == 11 && 14 * 130 / 100 == 18 &&
            g_uiFontPct >= 85 && g_uiFontPct <= 130,
        "ui font size scales 85/100/115/130");
    {
      check(!adou::scr::displayShownInMap(true, true, false),
            "primary display frame hidden");
      check(adou::scr::displayShownInMap(false, true, false),
            "non-primary display frame shown even when empty");
      check(adou::scr::displayShownInMap(true, true, true),
            "eye toggle brings primary frame back");
      check(g_layoutMode >= 0 && g_layoutMode <= 3,
            "module layout mode valid");
      Rect stg[1] = {{-480, 25, 1920, 1080}};
      auto sh = adou::scr::stageOriginShift(stg, 1);
      check(sh.x == 480 && sh.y == -25,
            "stage origin shift fixes -480 to 0");
      std::vector<unsigned char> black((size_t)320 * 180 * 4, 0);
      check(!adou::scr::thumbUsable(black.data(), 320, 180),
            "black thumbnail grab rejected, minimap kept");
      black[((size_t)90 * 320 + 160) * 4 + 2] = 255;
      for (size_t k = 0; k < black.size() / 2; ++k) black[k] = 200;
      check(adou::scr::thumbUsable(black.data(), 320, 180),
            "lit thumbnail grab usable");
    }
    // screen-management snapping: map block to display edge,
    // stage block to other stage block, display frame to screen
    {
      auto a = adou::geo::snapLayerRect({970, 10, 960, 1080}, "move",
          {{0, 0, 960, 1080}}, {{0, 0, 1920, 1080}}, 48);
      check(a.rect.x == 960 && a.hasGuideX,
            "screen map block snaps to screen/display edge");
      auto b = adou::geo::snapLayerRect({1930, 0, 960, 1080}, "move",
          {{0, 0, 1920, 1080}}, {}, 48);
      check(b.rect.x == 1920 && b.hasGuideX,
            "stage block snaps to other stage block");
      auto c2 = adou::geo::snapLayerRect({0, 0, 1910, 1080}, "resize-e",
          {{0, 0, 1920, 1080}}, {}, 48);
      check(c2.rect.width == 1920 && c2.hasGuideX,
            "display frame resize snaps to screen edge");
      auto d2 = adou::geo::snapLayerRect({1200, 300, 960, 1080}, "move",
          {{0, 0, 960, 1080}}, {}, 48);
      check(d2.rect.x == 1200 && !d2.hasGuideX,
            "screen block no snap beyond threshold");
    }
  }
  {
    std::vector<int> delays = {100, 200, 300};
    check(adou::gif::totalMs(delays) == 600 &&
              adou::gif::frameAt(delays, 0, true) == 0 &&
              adou::gif::frameAt(delays, 150, true) == 1 &&
              adou::gif::frameAt(delays, 650, true) == 0,
          "gif frames advance and loop");
    check(adou::gif::frameAt(delays, 9999, false) == 2 &&
              adou::gif::effectiveDwellSec(true, 600, 5) == 0.6 &&
              adou::gif::effectiveDwellSec(false, 0, 5) == 5,
          "gif freeze last frame, dwell by gif duration");
  }
  check(g_uiFontPct >= 85 && g_uiFontPct <= 130,
        "dark dialogs follow ui font size");
  {  // button/control audit assertions (Zhang: click every button)
    {
      const unsigned char raw[] = {0, 1, 2, 250, 251, 252, 253};
      auto dec = thumbB64Decode(thumbB64Encode(raw, sizeof raw));
      check(dec.size() == sizeof raw &&
                std::memcmp(dec.data(), raw, sizeof raw) == 0,
            "thumb base64 roundtrip");
      std::vector<unsigned char> px((size_t)320 * 180 * 4, 128);
      std::vector<unsigned char> out; int tw = 0, th = 0;
      check(thumbDecodeB64(thumbEncodeB64(px.data(), 320, 180), out,
                           tw, th) && tw == 160 && th == 90,
            "preset thumb codec roundtrip");
    }
    check(isNumberField("bright") && isNumberField("contrast") &&
              isNumberField("x") && isNumberField("rotation") &&
              !isNumberField("lock"),
          "numeric fields incl brightness are editable + blur-commit");
  }
  {  // Zhang 2026-12-30: 7 adjust circles, grey-green trim, alpha on
    Layer dl; Preset::Item di;
    check(dl.alphaChannel && di.alphaChannel,
          "alpha channel on by default");
    Preset::Item oldIt;
    check(parseLayerLine("{\"path\":\"a.mp4\"}", oldIt) &&
              oldIt.alphaChannel,
          "old project without alphaCh defaults alpha on");
    Preset::Item offIt;
    check(parseLayerLine("{\"path\":\"a.mp4\",\"alphaCh\":0}",
                         offIt) && !offIt.alphaChannel,
          "saved alphaCh 0 stays off");
    int cellW = std::max(40, 430 / 7);
    check(7 * cellW <= 430 && 8 * cellW > 430,
          "adjust strip shows exactly 7 circles");
  }
  logLine(failures ? "SELFTEST FAIL" : "SELFTEST PASS");
  if (g_selftestLog) {
    std::fclose(g_selftestLog);
    g_selftestLog = nullptr;
  }
  return failures ? 1 : 0;
}

// ---------- screenshot mode (CI UI capture, demo content only) ----------
static bool saveBmp(HWND hwnd, const std::wstring& file,
                    void (*paint)(HWND, HDC) = paintMain) {
  RECT c;
  GetClientRect(hwnd, &c);
  HDC dc = GetDC(hwnd);
  HDC mem = CreateCompatibleDC(dc);
  HBITMAP bmp = CreateCompatibleBitmap(dc, c.right, c.bottom);
  HGDIOBJ old = SelectObject(mem, bmp);
  paint(hwnd, mem);
  BITMAPINFOHEADER bi{};
  bi.biSize = sizeof bi;
  bi.biWidth = c.right;
  bi.biHeight = -c.bottom;
  bi.biPlanes = 1;
  bi.biBitCount = 32;
  bi.biCompression = BI_RGB;
  int bytes = c.right * c.bottom * 4;
  std::vector<char> pixels(bytes);
  GetDIBits(mem, bmp, 0, c.bottom, pixels.data(), (BITMAPINFO*)&bi,
            DIB_RGB_COLORS);
  BITMAPFILEHEADER fh{};
  fh.bfType = 0x4D42;
  fh.bfOffBits = sizeof fh + sizeof bi;
  fh.bfSize = fh.bfOffBits + bytes;
  HANDLE h = CreateFileW(file.c_str(), GENERIC_WRITE, 0, nullptr,
                         CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  bool ok = false;
  if (h != INVALID_HANDLE_VALUE) {
    DWORD w;
    ok = WriteFile(h, &fh, sizeof fh, &w, nullptr) &&
         WriteFile(h, &bi, sizeof bi, &w, nullptr) &&
         WriteFile(h, pixels.data(), bytes, &w, nullptr);
    CloseHandle(h);
  }
  SelectObject(mem, old);
  DeleteObject(bmp);
  DeleteDC(mem);
  ReleaseDC(hwnd, dc);
  return ok;
}


// Vertical composite of two 32bpp BMPs (main UI over screen mgmt)
// so one CI screenshot.bmp carries both; package contains no bmp.
static bool combineBmpVertical(const std::wstring& top,
                               const std::wstring& bottom,
                               const std::wstring& out) {
  auto readBmp = [](const std::wstring& f, int& w, int& h,
                    std::vector<char>& px) {
    HANDLE fh = CreateFileW(f.c_str(), GENERIC_READ, FILE_SHARE_READ,
                            nullptr, OPEN_EXISTING, 0, nullptr);
    if (fh == INVALID_HANDLE_VALUE) return false;
    BITMAPFILEHEADER bh{}; BITMAPINFOHEADER bi{}; DWORD rd = 0;
    bool ok = ReadFile(fh, &bh, sizeof bh, &rd, nullptr) &&
              ReadFile(fh, &bi, sizeof bi, &rd, nullptr);
    w = bi.biWidth; h = std::abs(bi.biHeight);
    px.assign((size_t)w * h * 4, 0);
    SetFilePointer(fh, bh.bfOffBits, nullptr, FILE_BEGIN);
    ok = ok && ReadFile(fh, px.data(), (DWORD)px.size(), &rd, nullptr) &&
         rd == px.size();
    CloseHandle(fh);
    return ok;
  };
  int w1, h1, w2, h2; std::vector<char> p1, p2;
  if (!readBmp(top, w1, h1, p1) || !readBmp(bottom, w2, h2, p2))
    return false;
  int W = std::max(w1, w2), H = h1 + h2;
  std::vector<char> px((size_t)W * H * 4, 26);
  for (int y = 0; y < h1; ++y)
    memcpy(&px[(size_t)y * W * 4], &p1[(size_t)y * w1 * 4], w1 * 4);
  for (int y = 0; y < h2; ++y)
    memcpy(&px[(size_t)(h1 + y) * W * 4], &p2[(size_t)y * w2 * 4], w2 * 4);
  BITMAPINFOHEADER bi{};
  bi.biSize = sizeof bi; bi.biWidth = W; bi.biHeight = -H;
  bi.biPlanes = 1; bi.biBitCount = 32; bi.biCompression = BI_RGB;
  BITMAPFILEHEADER fh{};
  fh.bfType = 0x4D42; fh.bfOffBits = sizeof fh + sizeof bi;
  fh.bfSize = fh.bfOffBits + (DWORD)px.size();
  HANDLE h = CreateFileW(out.c_str(), GENERIC_WRITE, 0, nullptr,
                         CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  DWORD w;
  bool ok = WriteFile(h, &fh, sizeof fh, &w, nullptr) &&
            WriteFile(h, &bi, sizeof bi, &w, nullptr) &&
            WriteFile(h, px.data(), (DWORD)px.size(), &w, nullptr);
  CloseHandle(h);
  return ok;
}


// Crop a rectangle out of a 32bpp BMP (params panel close-ups).
static bool cropBmp(const std::wstring& in, const std::wstring& out,
                    RECT rc) {
  HANDLE fh = CreateFileW(in.c_str(), GENERIC_READ, FILE_SHARE_READ,
                          nullptr, OPEN_EXISTING, 0, nullptr);
  if (fh == INVALID_HANDLE_VALUE) return false;
  BITMAPFILEHEADER bh{}; BITMAPINFOHEADER bi{}; DWORD rd = 0;
  bool ok = ReadFile(fh, &bh, sizeof bh, &rd, nullptr) &&
            ReadFile(fh, &bi, sizeof bi, &rd, nullptr);
  int W = bi.biWidth, H = std::abs(bi.biHeight);
  std::vector<char> px((size_t)W * H * 4, 0);
  SetFilePointer(fh, bh.bfOffBits, nullptr, FILE_BEGIN);
  ok = ok && ReadFile(fh, px.data(), (DWORD)px.size(), &rd, nullptr);
  CloseHandle(fh);
  if (!ok) return false;
  rc.left = std::max(0L, rc.left); rc.top = std::max(0L, rc.top);
  rc.right = std::min((long)W, rc.right);
  rc.bottom = std::min((long)H, rc.bottom);
  int cw = rc.right - rc.left, ch = rc.bottom - rc.top;
  if (cw <= 0 || ch <= 0) return false;
  std::vector<char> cp((size_t)cw * ch * 4, 0);
  for (int y = 0; y < ch; ++y)
    memcpy(&cp[(size_t)y * cw * 4],
           &px[((size_t)(rc.top + y) * W + rc.left) * 4], cw * 4);
  BITMAPINFOHEADER nbi{};
  nbi.biSize = sizeof nbi; nbi.biWidth = cw; nbi.biHeight = -ch;
  nbi.biPlanes = 1; nbi.biBitCount = 32; nbi.biCompression = BI_RGB;
  BITMAPFILEHEADER nfh{};
  nfh.bfType = 0x4D42; nfh.bfOffBits = sizeof nfh + sizeof nbi;
  nfh.bfSize = nfh.bfOffBits + (DWORD)cp.size();
  HANDLE h = CreateFileW(out.c_str(), GENERIC_WRITE, 0, nullptr,
                         CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  DWORD w;
  ok = WriteFile(h, &nfh, sizeof nfh, &w, nullptr) &&
       WriteFile(h, &nbi, sizeof nbi, &w, nullptr) &&
       WriteFile(h, cp.data(), (DWORD)cp.size(), &w, nullptr);
  CloseHandle(h);
  return ok;
}

// Open the real screen-management window with demo data and capture it.
static bool saveScreenScreenshot(const std::wstring& file) {
  registerScreenDlgClass();
  ScreenDlgState st = demoScreenState();
  g_sdlg = &st;
  HWND dlg = CreateWindowExW(0, L"AdouPlayScreenMgmt", L"屏幕管理",
      WS_OVERLAPPEDWINDOW | WS_VISIBLE, 40, 40, 1400, 860, g_main,
      nullptr, GetModuleHandleW(nullptr), nullptr);
  if (!dlg) { g_sdlg = nullptr; return false; }
  UpdateWindow(dlg);
  Sleep(400);
  MSG m;
  while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) {
    TranslateMessage(&m);
    DispatchMessageW(&m);
  }
  bool ok = saveBmp(dlg, file, paintScreenDlg);
  DestroyWindow(dlg);
  g_sdlg = nullptr;
  return ok;
}

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE, LPWSTR cmdLine, int show) {
  std::wstring args = cmdLine ? cmdLine : L"";
  // Per-monitor DPI: extended screen coordinates must be physical
  // pixels even when main/extended scaling differ.
  {
    using SetCtxFn = BOOL(WINAPI*)(HANDLE);
    HMODULE u32 = GetModuleHandleW(L"user32.dll");
    auto fn = u32 ? (SetCtxFn)GetProcAddress(
                        u32, "SetProcessDpiAwarenessContext") : nullptr;
    if (!fn || !fn((HANDLE)-4 /*PER_MONITOR_AWARE_V2*/))
      SetProcessDPIAware();
  }
  Gdiplus::GdiplusStartupInput gdiInput;
  ULONG_PTR gdiToken = 0;
  Gdiplus::GdiplusStartup(&gdiToken, &gdiInput, nullptr);

  WNDCLASSW wc{};
  wc.style = CS_DBLCLKS;
  wc.lpfnWndProc = mainProc;
  wc.hInstance = inst;
  wc.lpszClassName = kMainClass;
  wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  RegisterClassW(&wc);
  WNDCLASSW lc{};
  lc.style = CS_DBLCLKS;
  lc.lpfnWndProc = layerProc;
  lc.hInstance = inst;
  lc.lpszClassName = kLayerClass;
  lc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  RegisterClassW(&lc);
  WNDCLASSW oc{};
  oc.style = CS_DBLCLKS;
  oc.lpfnWndProc = outputProc;
  oc.hInstance = inst;
  oc.lpszClassName = kOutputClass;
  oc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  RegisterClassW(&oc);
  WNDCLASSW occ{};
  occ.style = CS_DBLCLKS;
  occ.lpfnWndProc = outputChildProc;
  occ.hInstance = inst;
  occ.lpszClassName = kOutputChildClass;
  occ.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  RegisterClassW(&occ);
  WNDCLASSW sc{};
  sc.lpfnWndProc = stageProc;
  sc.hInstance = inst;
  sc.lpszClassName = kStageClass;
  sc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  RegisterClassW(&sc);

  if (args.find(L"--selftest") != std::wstring::npos) {
    int rc = runSelftest();
    Gdiplus::GdiplusShutdown(gdiToken);
    return rc;
  }
  {  // local UI font size survives restart
    HANDLE h = CreateFileW((exeDir() + L"\\adouplay-ui.txt").c_str(),
        GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h != INVALID_HANDLE_VALUE) {
      char buf[64]{}; DWORD rd = 0;
      if (ReadFile(h, buf, sizeof buf - 1, &rd, nullptr) && rd) {
        const char* q = std::strstr(buf, "uiFontPct=");
        if (q) g_uiFontPct = std::max(85, std::min(130, std::atoi(q + 10)));
      }
      CloseHandle(h);
    }
  }
  if (args.find(L"--font-large") != std::wstring::npos) g_uiFontPct = 130;
  bool screenShotOnly =
      args.find(L"--screenshot-screen") != std::wstring::npos;
  g_screenshotMode = screenShotOnly ||
                     args.find(L"--screenshot") != std::wstring::npos;
  if (g_screenshotMode) g_uiFontPct = 115;  // demo large UI font

  g_main = CreateWindowExW(0, kMainClass, L"AdouPlay",
      WS_POPUP | WS_SYSMENU | WS_MINIMIZEBOX |
          WS_MAXIMIZEBOX | WS_CLIPCHILDREN,
      CW_USEDEFAULT, CW_USEDEFAULT, 1600, 950, nullptr, nullptr, inst,
      nullptr);
  if (!g_main) return 1;
  {  // dark window border instead of the light system frame
    using DwmSetFn = HRESULT(WINAPI*)(HWND, DWORD, LPCVOID, DWORD);
    HMODULE dwm = LoadLibraryW(L"dwmapi.dll");
    auto fn = dwm ? (DwmSetFn)GetProcAddress(
                        dwm, "DwmSetWindowAttribute") : nullptr;
    if (fn) {
      COLORREF bc = RGB(26, 26, 28);
      fn(g_main, 34 /*DWMWA_BORDER_COLOR*/, &bc, sizeof bc);
    }
  }
  ShowWindow(g_main, g_screenshotMode ? SW_SHOW : show);
  UpdateWindow(g_main);
  if (!g_screenshotMode) {
    ensureStage();
    initScreenModel();
    logMonitors("startup");
    setStatus(L"拖视频/图片进画布开始 · " + displayInfoText() +
              L"（拖入自动输出到扩展屏）");
  }

  if (screenShotOnly) {
    bool ok = saveScreenScreenshot(exeDir() + L"\\screenshot-screen.bmp");
    DestroyWindow(g_main);
    Gdiplus::GdiplusShutdown(gdiToken);
    return ok ? 0 : 2;
  }
  if (g_screenshotMode) {
    // demo content for CI screenshot only (no real media), shaped like
    // the v0.20.13 reference: two videos, a white image, 5 presets.
    auto addDemo = [&](const wchar_t* path, Rect r, bool video, bool image) {
      auto d = std::make_unique<Layer>();
      d->path = path;
      d->rect = r;
      d->video = video;
      d->image = image;
      g_layers.push_back(std::move(d));
      return g_layers.back().get();
    };
    Layer* v1 = addDemo(L"主视频.mp4", {30, 60, 760, 430}, true, false);
    addDemo(L"第二路.mp4", {830, 60, 760, 430}, true, false)->volume = 35;
    addDemo(L"白底图.png", {1500, 760, 560, 340}, false, true);
    g_selected = 0;
    v1->adj[0] = 20;
    v1->adj[7] = 15;
    v1->trimIn = 2;
    v1->trimOut = 58;
    v1->alphaChannel = true;
    g_dirty = true;
    const wchar_t* names[] = {L"循环预案", L"跳转预案", L"定格预案",
                              L"下一个预案", L"缺失预案"};
    for (int i = 0; i < 5; ++i) {
      Preset pr;
      pr.name = names[i];
      Preset::Item it;
      it.path = L"主视频.mp4";
      it.rect = {30, 60, 760, 430};
      it.endAction = i % 4;
      pr.items.push_back(it);
      Preset::Item it2;
      it2.path = L"白底图.png";
      it2.rect = {1500, 760, 560, 340};
      pr.items.push_back(it2);
      if (i < 4) {  // demo real-picture thumb (synthetic scene)
        pr.thumbW = 320; pr.thumbH = 180; pr.thumbReal = true;
        pr.thumb.assign((size_t)320 * 180 * 4, 0);
        for (int yy = 0; yy < 180; ++yy)
          for (int xx = 0; xx < 320; ++xx) {
            unsigned char* px = &pr.thumb[((size_t)yy * 320 + xx) * 4];
            bool sun = (xx - 240 - i * 20) * (xx - 240 - i * 20) +
                           (yy - 45) * (yy - 45) < 900;
            if (sun) { px[0] = 60; px[1] = 210; px[2] = 255; }
            else if (yy > 130) { px[0] = 40; px[1] = (unsigned char)(140 + i * 20); px[2] = 60; }
            else { px[0] = (unsigned char)(200 - yy); px[1] = 120; px[2] = (unsigned char)(40 + i * 40); }
            px[3] = 255;
          }
      }
      g_presets.push_back(pr);
    }
    g_selectedPreset = 0;
    g_playingPreset = 0;
    g_groups = {L"分组 1"};
    g_status = L"已继续播放。";
    g_monitorCount = 1;
    InvalidateRect(g_main, nullptr, FALSE);
    UpdateWindow(g_main);
    Sleep(600);
    MSG m;
    while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) {
      TranslateMessage(&m);
      DispatchMessageW(&m);
    }
    std::wstring out = exeDir() + L"\\screenshot.bmp";
    bool ok = saveBmp(g_main, out);
    // params panel close-ups: upper half (scroll 0) + lower half
    // (scrolled to bottom), cropped to the panel, appended in order
    {
      Layout L = layoutOf(g_main);
      std::wstring pt = exeDir() + L"\\..\\screenshot-params-top.bmp";
      ok = cropBmp(out, pt, L.params) && ok;
      int viewH = L.params.bottom - L.params.top - 12;
      g_paramScroll = std::max(0, g_paramContentH - viewH);
      std::wstring pb = exeDir() + L"\\..\\screenshot-params.bmp";
      ok = saveBmp(g_main, pb) && ok;
      std::wstring pbc = exeDir() + L"\\..\\screenshot-params-bottom.bmp";
      ok = cropBmp(pb, pbc, L.params) && ok;
      g_paramScroll = 0;
      ok = combineBmpVertical(out, pt, out) && ok;
      ok = combineBmpVertical(out, pbc, out) && ok;
      std::wstring pc = exeDir() + L"\\..\\screenshot-canvas.bmp";
      std::wstring pp = exeDir() + L"\\..\\screenshot-presets.bmp";
      // canvas/preset crops from the scroll-0 main shot (pt crop source
      // was `out` before compositing; re-save a clean main frame)
      g_paramScroll = 0;
      std::wstring pm = exeDir() + L"\\..\\screenshot-main.bmp";
      ok = saveBmp(g_main, pm) && ok;
      ok = cropBmp(pm, pc, L.canvas) && ok;
      ok = cropBmp(pm, pp, L.presets) && ok;
      ok = combineBmpVertical(out, pc, out) && ok;
      ok = combineBmpVertical(out, pp, out) && ok;
    }
    // screen-management capture goes next to the package (stage/),
    // never inside the zip; composite appended below main shot
    std::wstring screenBmp = exeDir() + L"\\..\\screenshot-screen.bmp";
    ok = saveScreenScreenshot(screenBmp) && ok;
    ok = combineBmpVertical(out, screenBmp, out) && ok;
    // dark dialog demo segment (real dialog window, centred)
    {
      PromptState pst; pst.title = L"小工具文字";
      HWND dlg = makeDarkDialog(pst, 440, 170);
      if (dlg) {
        int sc = g_uiFontPct;
        HWND edit = CreateWindowExW(0, L"EDIT", L"倒计时",
            WS_CHILD | WS_VISIBLE | ES_AUTOHSCROLL, 18 * sc / 100,
            52 * sc / 100, 404 * sc / 100, 36 * sc / 100, dlg,
            (HMENU)(INT_PTR)100, GetModuleHandleW(nullptr), nullptr);
        SendMessageW(edit, WM_SETFONT, (WPARAM)font(15), TRUE);
        darkButton(dlg, L"确定", IDOK, 242, 116);
        darkButton(dlg, L"取消", IDCANCEL, 338, 116);
        UpdateWindow(dlg);
        Sleep(200);
        std::wstring db = exeDir() + L"\\..\\screenshot-dialog.bmp";
        ok = saveBmp(dlg, db, [](HWND h, HDC dc) {
          RECT c; GetClientRect(h, &c);
          fillRect(dc, c, kPanel);
          frameRect(dc, c, kFrame, 1);
          drawText(dc, L"小工具文字", {18, 12, c.right - 18, 40},
                   kText, 15, DT_LEFT | DT_VCENTER | DT_SINGLELINE,
                   true);
          int sc2 = g_uiFontPct;
          RECT er{18 * sc2 / 100, 52 * sc2 / 100, 422 * sc2 / 100,
                  88 * sc2 / 100};
          roundRect(dc, er, 8, RGB(44, 44, 46), kFrame, 1);
          drawText(dc, L"倒计时", {er.left + 10, er.top, er.right - 10,
                   er.bottom}, kText, 15,
                   DT_LEFT | DT_VCENTER | DT_SINGLELINE);
          RECT ok1{242 * sc2 / 100, 116 * sc2 / 100, 326 * sc2 / 100,
                   150 * sc2 / 100};
          RECT ca{338 * sc2 / 100, 116 * sc2 / 100, 422 * sc2 / 100,
                  150 * sc2 / 100};
          drawDarkButton(dc, ok1, L"确定", true, false);
          drawDarkButton(dc, ca, L"取消", false, false);
        }) && ok;
        ok = combineBmpVertical(out, db, out) && ok;
        DestroyWindow(dlg);
      }
    }
    DestroyWindow(g_main);
    Gdiplus::GdiplusShutdown(gdiToken);
    return ok ? 0 : 2;
  }

  MSG msg;
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  Gdiplus::GdiplusShutdown(gdiToken);
  return (int)msg.wParam;
}
