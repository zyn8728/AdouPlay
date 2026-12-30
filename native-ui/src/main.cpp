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
#include <cstring>
#include <memory>
#include <string>
#include <thread>
#include <vector>
#include "geometry.hpp"
#include "output_logic.hpp"

using adou::geo::Rect;
using adou::geo::SnapResult;

static const wchar_t* kMainClass = L"AdouPlayNativeUi";
static const wchar_t* kLayerClass = L"AdouPlayNativeLayer";
static const wchar_t* kOutputClass = L"AdouPlayNativeOutput";
static const wchar_t* kOutputChildClass = L"AdouPlayNativeOutputChild";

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
    char b[128];
    std::snprintf(b, sizeof b,
                  "{\"command\":[\"set_property\",\"volume\",%d]}\n", v);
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
    else cmd += L" --volume=" + std::to_wstring(volume);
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
  bool alphaChannel = false, missing = false;
  int rotation = 0;
  double cropT = 0, cropB = 0, cropL = 0, cropR = 0;
  double trimIn = 0, trimOut = 0;  // seconds, trimOut 0 = to end
  int endAction = EA_LOOP, jumpPreset = -1;
  double dwellSec = 5, shownTick = 0;
  int playMode = 0;  // 0正常 1循环 2播完定格
  double adj[17] = {};
  double savedPos = 0;
  bool endFired = false;
  std::vector<float> peaks;  // music waveform
  HBITMAP cloneBmp = nullptr;
  HWND child = nullptr;
  std::unique_ptr<Mpv> mpv;
  std::unique_ptr<Gdiplus::Image> img;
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
    bool alphaChannel = false;
    int rotation = 0;
    double cropT = 0, cropB = 0, cropL = 0, cropR = 0;
    double trimIn = 0, trimOut = 0;
    int endAction = EA_LOOP, jumpPreset = -1;
    double dwellSec = 5;
    int playMode = 0;
    double adj[17] = {};
  };
  std::vector<Item> items;
};
struct MonitorInfo { RECT rc; bool primary; std::wstring name; };

static HWND g_main = nullptr, g_output = nullptr;
static std::vector<std::unique_ptr<Layer>> g_layers;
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
  std::wstring path;
  Rect rect{0,0,0,0};
  bool video = false, image = false;
  bool widget = false; int widgetType = 0; std::wstring text;
  double widgetDur = 300, widgetStartTick = 0;
  int fontSize = 48, colorIdx = 0;
  int cloneOfId = -1;
  std::unique_ptr<Gdiplus::Image> img;
  HWND child = nullptr;
  std::unique_ptr<Mpv> mpv;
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
static bool g_bindShortcut = false;
static bool g_locked = false;
static HWND g_lockWnd = nullptr;
static HTHUMBNAIL g_thumb = nullptr;
static bool g_dirty = false;
static std::wstring g_clipPath;
static std::vector<std::pair<std::wstring,double>> g_savedPos;
static Rect g_clipRect{0,0,0,0};

// stage (actual screen frame on canvas), prototype single screen
static Rect kStage{0, 0, 1920, 1080};  // actual stage, screen-mgmt editable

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

// layout rects (client coords)
struct Layout {
  RECT top, canvas, monitor, progress, volume, params, presets, status;
  double scale = 1, ox = 0, oy = 0;  // canvas logical -> client
};
static Layout layoutOf(HWND hwnd) {
  RECT c;
  GetClientRect(hwnd, &c);
  Layout L;
  int W = c.right, H = c.bottom;
  L.top = {0, 0, W, 44};
  L.status = {0, H - 26, W, H};
  int presetH = 150;
  L.presets = {0, H - 26 - presetH, W, H - 26};
  int midY = 44, midH = H - 26 - presetH - 44;
  int canvasW = (int)(W * 0.52);
  L.canvas = {8, midY + 8, canvasW - 4, midY + midH - 8};
  int rx = canvasW + 4;
  int monH = (int)((W - rx - 8) * 9.0 / 16.0) + 28;
  monH = std::min(monH, midH - 110);
  L.monitor = {rx, midY + 8, W - 8, midY + 8 + monH};
  L.progress = {rx, L.monitor.bottom + 10, W - 8, L.monitor.bottom + 42};
  L.volume = {rx, L.progress.bottom + 10, W - 8, L.progress.bottom + 36};
  L.params = {rx, L.volume.bottom + 8, W - 8, midY + midH - 8};
  // fit stage into canvas area
  double aw = L.canvas.right - L.canvas.left - 24;
  double ah = L.canvas.bottom - L.canvas.top - 24;
  L.scale = std::min(aw / kStage.width, ah / kStage.height);
  L.ox = L.canvas.left + (L.canvas.right - L.canvas.left -
                          kStage.width * L.scale) / 2;
  L.oy = L.canvas.top + (L.canvas.bottom - L.canvas.top -
                         kStage.height * L.scale) / 2;
  return L;
}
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
static void syncLayerChildren() {
  if (!g_main) return;
  Layout L = layoutOf(g_main);
  for (auto& l : g_layers) {
    if (!l->child) continue;
    RECT r = layerClientRect(L, l->rect);
    // inset 3px so the orange frame drawn by parent stays visible
    MoveWindow(l->child, r.left + 3, r.top + 3,
               std::max(10, (int)(r.right - r.left - 6)),
               std::max(10, (int)(r.bottom - r.top - 6)), TRUE);
  }
}

// ---------- layers / output / presets ----------
static LRESULT CALLBACK layerProc(HWND, UINT, WPARAM, LPARAM);
static void startLayerMpv(Layer* l);
static void applyLayerParams(Layer* l);
static std::string vfForLayer(Layer* l);
static void loadWaveform(Layer* l);
static std::wstring widgetDisplayText(Layer* l);
static COLORREF widgetColor(int idx);
static Layer* layerById(int id);
static void refreshOutputMirror();
static void syncOutputPositions();
static void ensureOutputAuto(const wchar_t* why);
static void initScreenModel();
struct ScreenCfgFwd;
static bool screenOutputRect(RECT& out, std::wstring& target);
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
  if (l->image) l->img.reset(Gdiplus::Image::FromFile(path.c_str()));
  if ((l->video || l->audio) && g_main) {
    l->child = CreateWindowExW(0, kLayerClass, L"",
        WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS, 0, 0, 10, 10, g_main,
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
  if (!l->mpv->start(l->child, l->path, g_volume, startAt))
    setStatus(L"MPV 启动失败：" + fileNameOf(l->path) +
              L"（检查 mpv\\mpv.exe 是否在软件目录）");
  else if (g_paused) l->mpv->setPaused(true);
  applyLayerParams(l);
  if (l->audio && l->peaks.empty()) loadWaveform(l);
}
static void addMedia(const std::wstring& path, bool hasPoint, double px,
                     double py) {
  std::vector<Rect> others;
  for (auto& l : g_layers) others.push_back(l->rect);
  auto drop = adou::geo::rectForNewMedia(kStage, {kStage}, others, hasPoint,
                                         px, py);
  auto l = makeLayer(path, drop.rect);
  Layer* raw = l.get();
  g_layers.push_back(std::move(l));
  g_selected = (int)g_layers.size() - 1;
  syncLayerChildren();
  startLayerMpv(raw);
  setStatus(L"已添加 " + fileNameOf(path) +
            (drop.snapped == "screen" ? L"（铺满屏幕框）"
                                      : L"（落在鼠标位置）"));
  if (g_realtime) {
    ensureOutputAuto(L"add media");
    refreshOutputMirror();
  }
  InvalidateRect(g_main, nullptr, FALSE);
}
static void clearOutputLayers() {
  for (auto& o : g_outputLayers) {
    if (o->mpv) o->mpv->stop();
    if (o->child) DestroyWindow(o->child);
  }
  g_outputLayers.clear();
}
static void clearLayers() {
  for (auto& l : g_layers) {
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
  for (auto& l : g_layers) {
    if (l->mpv) l->mpv->stop();
    if (l->child) DestroyWindow(l->child);
  }
  g_layers.clear();
  g_selected = -1;
}
static void loadItems(const std::vector<Preset::Item>& items) {
  clearLayers();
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
  g_selected = g_layers.empty() ? -1 : 0;
  if (g_realtime) {
    ensureOutputAuto(L"load items");
    refreshOutputMirror();
  }
  InvalidateRect(g_main, nullptr, FALSE);
}
static void savePreset() {
  if (g_layers.empty()) { setStatus(L"画布是空的，先拖素材进来"); return; }
  Preset p;
  p.group = g_currentGroup;
  p.volume = g_volume;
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
    for (int k = 0; k < 17; ++k) it.adj[k] = l->adj[k];
    if (l->cloneOfId >= 0)
      for (size_t j = 0; j < g_layers.size(); ++j)
        if (g_layers[j]->id == l->cloneOfId) it.cloneOf = (int)j;
    p.items.push_back(it);
  }
  g_presets.push_back(std::move(p));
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
static void syncOutputPositions() {
  if (!g_outputOn || !g_output) return;
  for (auto& o : g_outputLayers) {
    if (!o->child) continue;
    RECT r = outputMapRect(o->rect);
    MoveWindow(o->child, r.left, r.top, std::max(1L, r.right - r.left),
               std::max(1L, r.bottom - r.top), TRUE);
  }
  InvalidateRect(g_output, nullptr, FALSE);
}
// Rebuild output snapshot from canvas. Only called in 实时 mode /
// when playing: 预编 canvas edits never reach live output.
static void refreshOutputMirror() {
  if (!g_outputOn || !g_output) return;
  clearOutputLayers();
  for (auto& l : g_layers) {
    if (!l->video && !l->image && !l->widget) continue;  // music off screen
    auto o = std::make_unique<OutputLayer>();
    o->path = l->path; o->rect = l->rect;
    o->video = l->video; o->image = l->image;
    o->widget = l->widget; o->widgetType = l->widgetType; o->text = l->text;
    o->widgetDur = l->widgetDur; o->widgetStartTick = l->widgetStartTick;
    o->fontSize = l->fontSize; o->colorIdx = l->colorIdx;
    o->cloneOfId = l->cloneOfId;
    if (l->image) o->img.reset(Gdiplus::Image::FromFile(l->path.c_str()));
    if (l->video && l->cloneOfId < 0) {
      RECT r = outputMapRect(l->rect);
      o->child = CreateWindowExW(0, kOutputChildClass, L"",
          WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS, r.left, r.top,
          std::max(1L, r.right - r.left), std::max(1L, r.bottom - r.top),
          g_output, nullptr, GetModuleHandleW(nullptr), nullptr);
      o->mpv = std::make_unique<Mpv>();
      double at = l->mpv ? l->mpv->timePos.load() : 0;
      bool ok = o->child && o->mpv->start(o->child, l->path, 0, at, true);
      o->failed = !ok;
      logOutput(std::string("output mpv start ") + (ok ? "ok " : "FAILED ") +
                toUtf8(fileNameOf(l->path)) + " at=" + std::to_string(at));
      if (!ok)
        setStatus(L"输出播放启动失败：" + fileNameOf(l->path) +
                  L"（详情见软件目录 output.log）");
      else if (g_paused) o->mpv->setPaused(true);
      if (ok) {
        o->mpv->setPropNum("brightness", std::max(-100.0, std::min(100.0, l->adj[0]*0.6 + l->adj[5]*0.6)));
        o->mpv->setPropNum("contrast", l->adj[4]);
        o->mpv->setPropNum("saturation", std::max(-100.0, std::min(100.0, l->adj[7] + l->adj[8]*0.5)));
        o->mpv->setPropNum("video-rotate", l->rotation);
        o->mpv->setPropStr("vf", vfForLayer(l.get()));
      }
    }
    g_outputLayers.push_back(std::move(o));
  }
  logOutput("output layers=" + std::to_string(g_outputLayers.size()));
  InvalidateRect(g_output, nullptr, FALSE);
}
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
        MessageBoxW(g_main,
            (L"没有检测到扩展显示器。\n" + displayInfoText() +
             L"\n接上扩展屏（Win+P 选扩展）后再打开输出。").c_str(),
            L"AdouPlay 输出", MB_OK | MB_ICONWARNING);
      return;
    }
    RECT rc = mons[idx].rc;
    std::wstring mappedTarget;
    RECT mappedRc;
    initScreenModel();
    if (screenOutputRect(mappedRc, mappedTarget)) rc = mappedRc;
    g_outputTarget = mappedTarget.empty()
        ? mons[idx].name + L" " + std::to_wstring(rc.right - rc.left) +
              L"×" + std::to_wstring(rc.bottom - rc.top)
        : mappedTarget;
    g_output = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
        kOutputClass, L"AdouPlay 输出",
        WS_POPUP, rc.left, rc.top, rc.right - rc.left,
        rc.bottom - rc.top, nullptr, nullptr, GetModuleHandleW(nullptr),
        nullptr);
    if (!g_output) {
      DWORD err = GetLastError();
      logOutput("output window create FAILED err=" + std::to_string(err));
      setStatus(L"输出窗口创建失败，错误码 " + std::to_wstring(err));
      MessageBoxW(g_main, L"输出窗口创建失败，详情见软件目录 output.log",
                  L"AdouPlay 输出", MB_OK | MB_ICONERROR);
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
    refreshOutputMirror();
    setStatus(L"输出已打开 → " + g_outputTarget + L"（" +
              displayInfoText() + L"）");
  } else {
    // close output window only: display returns to desktop, no black cover
    clearOutputLayers();
    if (g_output) DestroyWindow(g_output);
    g_output = nullptr;
    g_outputOn = false;
    if (manual) g_outputUserClosed = true;
    logOutput(manual ? "output closed by user" : "output closed");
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
  l->mpv->setPropNum("brightness", std::max(-100.0, std::min(100.0, l->adj[0] * 0.6 + l->adj[5] * 0.6)));
  l->mpv->setPropNum("contrast", std::max(-100.0, std::min(100.0, l->adj[4])));
  l->mpv->setPropNum("saturation", std::max(-100.0, std::min(100.0, l->adj[7] + l->adj[8] * 0.5 + l->adj[1] * 0.3)));
  l->mpv->setPropNum("gamma", std::max(-100.0, std::min(100.0, l->adj[1] * 0.4)));
  l->mpv->setPropNum("video-rotate", l->rotation);
  l->mpv->setPropStr("vf", vfForLayer(l));
  l->mpv->setPropStr("alpha", l->alphaChannel ? "yes" : "no");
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
// clone: paste source frame, no extra decode
static void captureCloneFrames() {
  for (auto& l : g_layers) {
    if (l->cloneOfId < 0) continue;
    Layer* src = layerById(l->cloneOfId);
    if (!src || !src->child) continue;
    RECT r; GetClientRect(src->child, &r);
    int w = std::max(1, (int)r.right), h = std::max(1, (int)r.bottom);
    HDC dc = GetDC(src->child);
    HDC mem = CreateCompatibleDC(dc);
    HBITMAP bmp = CreateCompatibleBitmap(dc, w, h);
    HGDIOBJ old = SelectObject(mem, bmp);
    PrintWindow(src->child, mem, PW_CLIENTONLY);
    SelectObject(mem, old);
    DeleteDC(mem);
    ReleaseDC(src->child, dc);
    if (l->cloneBmp) DeleteObject(l->cloneBmp);
    l->cloneBmp = bmp;
  }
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
      ",\"end\":%d,\"jump\":%d,\"dwell\":%.1f,\"playMode\":%d,\"adj\":[",
      it.rect.x, it.rect.y, it.rect.width, it.rect.height,
      it.widget ? 1 : 0, it.widgetType, it.widgetDur, it.fontSize,
      it.colorIdx, it.cloneOf, it.locked ? 1 : 0, it.keepRatio ? 1 : 0,
      it.continueProgress ? 1 : 0, it.alphaChannel ? 1 : 0, it.rotation,
      it.cropT, it.cropB, it.cropL, it.cropR, it.trimIn, it.trimOut,
      it.endAction, it.jumpPreset, it.dwellSec, it.playMode);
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
  for (int k = 0; k < 17; ++k) it.adj[k] = l->adj[k];
  return it;
}
static bool saveProject(const std::wstring& file) {
  std::string s = "{\n\"app\":\"AdouPlay-native-ui\",\"version\":2,\n";
  s += "\"groups\":[";
  for (size_t i = 0; i < g_groups.size(); ++i) {
    if (i) s += ",";
    s += "\"" + jsonEscape(toUtf8(g_groups[i])) + "\"";
  }
  s += "],\n\"stage\":{\"w\":" + std::to_string((int)kStage.width) +
       ",\"h\":" + std::to_string((int)kStage.height) + "},\n";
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
  it.alphaChannel = num("\"alphaCh\":") != 0;
  it.rotation = (int)num("\"rot\":");
  it.cropT = num("\"cropT\":"); it.cropB = num("\"cropB\":");
  it.cropL = num("\"cropL\":"); it.cropR = num("\"cropR\":");
  it.trimIn = num("\"trimIn\":"); it.trimOut = num("\"trimOut\":");
  it.endAction = (int)num("\"end\":");
  it.jumpPreset = line.find("\"jump\":") == std::string::npos
                      ? -1 : (int)num("\"jump\":");
  it.dwellSec = num("\"dwell\":") ? num("\"dwell\":") : 5;
  it.playMode = (int)num("\"playMode\":");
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
static bool openProject(const std::wstring& file) {
  HANDLE h = CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                         OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  DWORD size = GetFileSize(h, nullptr);
  std::string s(size, '\0');
  DWORD got = 0;
  ReadFile(h, s.data(), size, &got, nullptr);
  CloseHandle(h);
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
  g_presets = std::move(presets);
  g_selectedPreset = g_presets.empty() ? -1 : 0;
  g_playingPreset = -1;
  loadItems(layers);
  return true;
}

// ---------- painting ----------
static const COLORREF kBg = RGB(32, 32, 34), kPanel = RGB(44, 44, 48),
    kText = RGB(235, 235, 238), kMuted = RGB(160, 160, 168),
    kOrange = RGB(255, 140, 0), kGreen = RGB(60, 200, 110),
    kFrame = RGB(90, 90, 98);
static HFONT font(int px, bool bold = false) {
  return CreateFontW(-px, 0, 0, 0, bold ? FW_BOLD : FW_NORMAL, 0, 0, 0,
                     DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0,
                     L"Microsoft YaHei UI");
}
static void fillRect(HDC dc, const RECT& r, COLORREF c) {
  HBRUSH b = CreateSolidBrush(c);
  FillRect(dc, &r, b);
  DeleteObject(b);
}
static void frameRect(HDC dc, const RECT& r, COLORREF c, int w) {
  HPEN pen = CreatePen(PS_SOLID, w, c);
  HGDIOBJ oldPen = SelectObject(dc, pen);
  HGDIOBJ oldBrush = SelectObject(dc, GetStockObject(NULL_BRUSH));
  Rectangle(dc, r.left, r.top, r.right, r.bottom);
  SelectObject(dc, oldPen);
  SelectObject(dc, oldBrush);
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
  DeleteObject(f);
}
struct Button { RECT rc; const wchar_t* label; int id; };
static std::vector<Button> topButtons(const Layout& L) {
  std::vector<Button> bs;
  const wchar_t* labels[] = {L"添加素材", L"保存预案", L"打开工程",
                             L"保存工程", L"屏幕管理"};
  int x = 12;
  for (int i = 0; i < 5; ++i) {
    int id = i < 4 ? i : 6;
    bs.push_back({{x, 8, x + 92, 36}, labels[i], id});
    x += 100;
  }
  int cx = L.top.right / 2 - 90;
  bs.push_back({{cx, 8, cx + 86, 36}, L"实时模式", 7});
  bs.push_back({{cx + 94, 8, cx + 180, 36}, L"预编模式", 8});
  bs.push_back({{L.top.right - 288, 8, L.top.right - 196, 36},
                g_outputOn ? L"关闭输出" : L"打开输出", 4});
  bs.push_back({{L.top.right - 188, 8, L.top.right - 100, 36},
                g_paused ? L"▶ 播放" : L"❚❚ 暂停", 5});
  bs.push_back({{L.top.right - 92, 8, L.top.right - 12, 36}, L"🔒 锁屏", 9});
  return bs;
}
static RECT presetSlotRect(const Layout& L, int idx) {
  int slotW = 176, slotH = 118, gap = 10;
  int x = L.presets.left + 12 + idx * (slotW + gap);
  int y = L.presets.top + 24;
  return {x, y, x + slotW, y + slotH};
}
static SnapResult g_snap;
static bool g_dragging = false;

// ---------- parameter panel (Apple-style, one panel, lines) ----------
struct Field { RECT rc; std::string id; };
static std::vector<Field> g_fields;
static std::wstring fmtNum(double v, int dec = 0) {
  wchar_t b[64];
  std::swprintf(b, 64, dec ? L"%.*f" : L"%.0f", dec, v);
  return b;
}
static Layer* selLayer() {
  return (g_selected >= 0 && g_selected < (int)g_layers.size())
             ? g_layers[g_selected].get() : nullptr;
}
static void paintParams(HWND hwnd, HDC dc, const Layout& L) {
  g_fields.clear();
  fillRect(dc, L.params, kPanel);
  int x = L.params.left + 10, w = L.params.right - L.params.left - 20;
  int y = L.params.top + 6 - g_paramScroll;
  auto line = [&](int yy) {
    fillRect(dc, {L.params.left + 8, yy, L.params.right - 8, yy + 1},
             RGB(70, 70, 78));
  };
  Layer* l = selLayer();
  if (!l) {
    drawText(dc, L"参数设置", {x, y, x + w, y + 22}, kText, 14,
             DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, g_selectedPreset >= 0 &&
                         g_selectedPreset < (int)g_presets.size()
                     ? (L"预案：" + g_presets[g_selectedPreset].name +
                        (g_presets[g_selectedPreset].shortcut
                             ? L"  快捷键 " +
                                   std::wstring(1, g_presets[g_selectedPreset].shortcut)
                             : L""))
                     : L"点选图层显示参数",
             {x, y + 26, x + w, y + 50}, kMuted, 13);
    return;
  }
  drawText(dc, l->widget ? L"小工具" : fileNameOf(l->path),
           {x, y, x + w - 70, y + 22}, l->missing ? RGB(255,90,90) : kText,
           14, DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  if (l->missing)
    drawText(dc, L"素材缺失", {x + w - 70, y, x + w, y + 22},
             RGB(255, 90, 90), 13, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  y += 26; line(y); y += 6;
  // field helpers
  auto numField = [&](const std::string& id, const wchar_t* label,
                      double v, int fx, int fw, int dec = 0) {
    drawText(dc, label, {fx, y, fx + 34, y + 24}, kMuted, 12);
    RECT rc{fx + 34, y, fx + fw, y + 24};
    bool editing = g_editId == id;
    fillRect(dc, rc, editing ? RGB(70, 60, 30) : RGB(38, 38, 42));
    frameRect(dc, rc, editing ? kOrange : kFrame, 1);
    drawText(dc, editing ? g_editBuf : fmtNum(v, dec),
             {rc.left + 4, rc.top, rc.right - 2, rc.bottom}, kText, 13);
    g_fields.push_back({rc, id});
  };
  auto toggle = [&](const std::string& id, const wchar_t* label, bool on,
                    int fx, int fw) {
    drawText(dc, label, {fx, y, fx + fw - 40, y + 24}, kMuted, 12);
    RECT rc{fx + fw - 38, y + 3, fx + fw - 2, y + 21};
    fillRect(dc, rc, on ? kGreen : RGB(80, 80, 88));
    int cx = on ? rc.right - 9 : rc.left + 9;
    HBRUSH br = CreateSolidBrush(RGB(255,255,255));
    HGDIOBJ old = SelectObject(dc, br);
    Ellipse(dc, cx - 7, y + 5, cx + 7, y + 19);
    SelectObject(dc, old); DeleteObject(br);
    g_fields.push_back({rc, id});
  };
  auto cycle = [&](const std::string& id, const wchar_t* label,
                   const std::wstring& val, int fx, int fw) {
    drawText(dc, label, {fx, y, fx + 62, y + 24}, kMuted, 12);
    RECT rc{fx + 62, y, fx + fw, y + 24};
    fillRect(dc, rc, RGB(38, 38, 42));
    frameRect(dc, rc, kFrame, 1);
    drawText(dc, val, {rc.left + 4, rc.top, rc.right - 2, rc.bottom},
             kText, 13);
    g_fields.push_back({rc, id});
  };
  drawText(dc, L"基础参数", {x, y, x + 90, y + 24}, kText, 14,
           DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  RECT lockRc{x + w - 34, y, x + w, y + 24};
  drawText(dc, l->locked ? L"🔒" : L"🔓", lockRc, kOrange, 15,
           DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  g_fields.push_back({lockRc, "lock"});
  y += 28;
  int half = w / 2;
  toggle("continue", L"延续进度", l->continueProgress, x, half);
  toggle("alpha", L"透明通道", l->alphaChannel, x + half, half);
  y += 28;
  static const wchar_t* kPlayModes[] = {L"正常", L"循环", L"播完定格"};
  cycle("playmode", L"播放模式", kPlayModes[l->playMode % 3], x, half);
  cycle("rotation", L"旋转", std::to_wstring(l->rotation) + L"°",
        x + half, half);
  y += 28;
  int q = w / 4;
  numField("x", L"X", l->rect.x, x, q);
  numField("y", L"Y", l->rect.y, x + q, q);
  numField("w", L"W", l->rect.width, x + 2 * q, q);
  numField("h", L"H", l->rect.height, x + 3 * q, q);
  y += 28;
  numField("cropT", L"上", l->cropT, x, q);
  numField("cropB", L"下", l->cropB, x + q, q);
  numField("cropL", L"左", l->cropL, x + 2 * q, q);
  numField("cropR", L"右", l->cropR, x + 3 * q, q);
  drawText(dc, L"裁剪", {x, y - 28, x + 40, y - 4}, kMuted, 11);
  y += 28;
  static const wchar_t* kEndNames[] = {L"循环", L"定格", L"切下一个预案",
                                       L"跳指定预案"};
  std::wstring endVal = kEndNames[l->endAction % 4];
  if (l->endAction == EA_JUMP && l->jumpPreset >= 0 &&
      l->jumpPreset < (int)g_presets.size())
    endVal += L" " + std::to_wstring(l->jumpPreset + 1) + L" " +
              g_presets[l->jumpPreset].name;
  cycle("endaction", L"播完动作", endVal, x, half + 40);
  if (l->image || l->widget)
    numField("dwell", L"停留", l->dwellSec, x + half + 44, half - 44);
  y += 28;
  if (l->widget) {
    numField("font", L"字号", l->fontSize, x, half);
    numField("dur", L"时长", l->widgetDur, x + half, half);
    y += 28;
    cycle("color", L"颜色", L"颜色 " + std::to_wstring(l->colorIdx + 1),
          x, half);
    cycle("wtext", L"文字", l->text.empty() ? L"（双击改）" : l->text,
          x + half, half);
    y += 28;
  }
  line(y); y += 6;
  // video trim
  drawText(dc, L"✂ 视频裁切", {x, y, x + 110, y + 22}, kText, 14,
           DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  drawText(dc, L"拖两端去头去尾", {x + 120, y, x + w - 50, y + 22},
           kMuted, 11, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  RECT trimReset{x + w - 46, y, x + w, y + 22};
  drawText(dc, L"复原", trimReset, RGB(255, 90, 90), 13,
           DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  g_fields.push_back({trimReset, "trimreset"});
  y += 26;
  double dur = l->mpv ? l->mpv->duration.load() : 0;
  double out = l->trimOut > 0 ? l->trimOut : dur;
  RECT strip{x, y, x + w, y + 26};
  fillRect(dc, strip, RGB(38, 38, 42));
  if (dur > 0) {
    int a = x + (int)(w * l->trimIn / dur);
    int bb = x + (int)(w * out / dur);
    fillRect(dc, {x, y, a, y + 26}, RGB(70, 70, 76));
    fillRect(dc, {bb, y, x + w, y + 26}, RGB(70, 70, 76));
    frameRect(dc, {a, y, bb, y + 26}, RGB(255, 210, 0), 3);
    drawText(dc, L"‹", {a - 2, y, a + 14, y + 26}, RGB(255,210,0), 18,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, L"›", {bb - 14, y, bb + 2, y + 26}, RGB(255,210,0), 18,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    double pos = l->mpv ? l->mpv->timePos.load() : 0;
    int px = x + (int)(w * std::max(0.0, std::min(dur, pos)) / dur);
    fillRect(dc, {px, y, px + 2, y + 26}, RGB(255,255,255));
  }
  g_fields.push_back({strip, "trimstrip"});
  y += 30;
  numField("trimIn", L"从", l->trimIn, x, half, 2);
  numField("trimOut", L"到", out, x + half, half, 2);
  y += 28;
  line(y); y += 6;
  // adjustments: 17 circles, 9 + 8
  drawText(dc, L"◐ 调整", {x, y, x + 80, y + 22}, kText, 14,
           DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  drawText(dc, L"点选后点刻度/滚轮微调", {x + 90, y, x + w - 50, y + 22},
           kMuted, 11, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  RECT adjReset{x + w - 46, y, x + w, y + 22};
  drawText(dc, L"复原", adjReset, RGB(255, 90, 90), 13,
           DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  g_fields.push_back({adjReset, "adjreset"});
  y += 26;
  int cell = w / 9;
  for (int i = 0; i < 17; ++i) {
    int row = i / 9, col = i % 9;
    int cx = x + col * cell + cell / 2;
    int cy = y + row * 52 + 18;
    int r = 16;
    bool changed = l->adj[i] != 0;
    HBRUSH br = CreateSolidBrush(i == g_selAdj ? RGB(80, 60, 20)
                                               : RGB(52, 52, 60));
    HPEN pen = CreatePen(PS_SOLID, changed ? 3 : 1,
                         changed ? RGB(255, 210, 0)
                                 : i == g_selAdj ? kOrange : kFrame);
    HGDIOBJ ob = SelectObject(dc, br);
    HGDIOBJ op = SelectObject(dc, pen);
    Ellipse(dc, cx - r, cy - r, cx + r, cy + r);
    SelectObject(dc, ob); SelectObject(dc, op);
    DeleteObject(br); DeleteObject(pen);
    if (i == g_selAdj)
      drawText(dc, fmtNum(l->adj[i]), {cx - r, cy - 10, cx + r, cy + 10},
               kText, 11, DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    drawText(dc, kAdjNames[i],
             {x + col * cell - 4, cy + r + 1, x + (col + 1) * cell + 4,
              cy + r + 17}, kMuted, 10,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    g_fields.push_back({{cx - r, cy - r, cx + r, cy + r},
                        "adj" + std::to_string(i)});
  }
  y += 108;
  // ruler -100..100
  RECT ruler{x + 6, y, x + w - 6, y + 26};
  fillRect(dc, ruler, RGB(38, 38, 42));
  int mid = (ruler.left + ruler.right) / 2;
  fillRect(dc, {mid - 1, ruler.top + 3, mid + 1, ruler.bottom - 3},
           RGB(255, 210, 0));
  for (int t = -100; t <= 100; t += 20) {
    int tx = ruler.left + (ruler.right - ruler.left) * (t + 100) / 200;
    fillRect(dc, {tx, ruler.bottom - 8, tx + 1, ruler.bottom - 3}, kMuted);
  }
  int vx = ruler.left + (int)((ruler.right - ruler.left) *
                              (l->adj[g_selAdj] + 100) / 200.0);
  fillRect(dc, {std::min(mid, vx), ruler.top + 10, std::max(mid, vx),
                ruler.top + 16}, RGB(255, 210, 0));
  HBRUSH br = CreateSolidBrush(RGB(255, 210, 0));
  HGDIOBJ ob = SelectObject(dc, br);
  Ellipse(dc, vx - 7, ruler.top + 6, vx + 7, ruler.top + 20);
  SelectObject(dc, ob); DeleteObject(br);
  drawText(dc, std::wstring(kAdjNames[g_selAdj]) + L" " + fmtNum(l->adj[g_selAdj]),
           {x, y + 28, x + w, y + 48}, kText, 12,
           DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  g_fields.push_back({ruler, "adjruler"});
  (void)hwnd;
}

static std::vector<int> visiblePresets() {
  std::vector<int> v;
  for (size_t i = 0; i < g_presets.size(); ++i)
    if (g_presets[i].group == g_currentGroup) v.push_back((int)i);
  return v;
}
static void paintMain(HWND hwnd, HDC dc) {
  Layout L = layoutOf(hwnd);
  RECT client; GetClientRect(hwnd, &client);
  fillRect(dc, client, kBg);
  // top bar
  fillRect(dc, L.top, kPanel);
  for (auto& b : topButtons(L)) {
    bool outBtn = b.id == 4;
    bool modeOn = (b.id == 7 && g_realtime) || (b.id == 8 && !g_realtime);
    fillRect(dc, b.rc, (outBtn && g_outputOn) || modeOn
                           ? RGB(30, 90, 55) : RGB(58, 58, 64));
    frameRect(dc, b.rc, (outBtn || b.id == 6) ? kOrange : kFrame, 1);
    drawText(dc, b.label, b.rc, (outBtn || b.id == 6) ? kOrange : kText, 14,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, outBtn);
  }
  drawText(dc, L"AdouPlay", {512, 8, 600, 36}, kMuted, 14);
  // canvas
  fillRect(dc, L.canvas, RGB(24, 24, 27));
  POINT sa = toClient(L, kStage.x, kStage.y);
  POINT sb = toClient(L, kStage.x + kStage.width, kStage.y + kStage.height);
  RECT stage{sa.x, sa.y, sb.x, sb.y};
  frameRect(dc, stage, kFrame, 2);  // screen frame only, no black backing
  drawText(dc, L"屏幕 1", {stage.left + 6, stage.top - 22, stage.left + 120,
                            stage.top - 2}, kMuted, 13);
  // layers (images / placeholders; video is mpv child window)
  for (size_t i = 0; i < g_layers.size(); ++i) {
    Layer* l = g_layers[i].get();
    RECT r = layerClientRect(L, l->rect);
    if (l->widget) {
      fillRect(dc, r, RGB(20, 20, 24));
      int px = std::max(12, (int)(l->fontSize * L.scale * 2));
      drawText(dc, widgetDisplayText(l), r, widgetColor(l->colorIdx),
               px, DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    } else if (l->cloneOfId >= 0 && l->cloneBmp) {
      HDC mem = CreateCompatibleDC(dc);
      HGDIOBJ old = SelectObject(mem, l->cloneBmp);
      BITMAP bm{}; GetObject(l->cloneBmp, sizeof bm, &bm);
      SetStretchBltMode(dc, HALFTONE);
      StretchBlt(dc, r.left, r.top, r.right - r.left, r.bottom - r.top,
                 mem, 0, 0, bm.bmWidth, bm.bmHeight, SRCCOPY);
      SelectObject(mem, old); DeleteDC(mem);
    } else if (l->audio) {
      fillRect(dc, r, RGB(36, 36, 44));
      int waveH = (r.bottom - r.top) / 2;
      if (!l->peaks.empty()) {
        int n = (int)l->peaks.size();
        for (int i = 0; i < n; ++i) {
          int x0 = r.left + (r.right - r.left) * i / n;
          int hh = std::max(1, (int)(waveH * l->peaks[i]));
          fillRect(dc, {x0, r.top + waveH/2 - hh/2, x0 + 2,
                        r.top + waveH/2 + hh/2}, kOrange);
        }
        double dur = l->mpv ? l->mpv->duration.load() : 0;
        double pos = l->mpv ? l->mpv->timePos.load() : 0;
        if (dur > 0) {
          int px = r.left + (int)((r.right - r.left) * pos / dur);
          fillRect(dc, {px, r.top, px + 2, r.top + waveH},
                   RGB(255,255,255));
        }
      }
      drawText(dc, L"♪ " + fileNameOf(l->path),
               {r.left + 8, r.top + waveH + 4, r.right - 8, r.bottom - 4},
               kText, 13);
    } else if (l->image && l->img) {
      Gdiplus::Graphics g(dc);
      g.DrawImage(l->img.get(), (INT)r.left, (INT)r.top,
                  (INT)(r.right - r.left), (INT)(r.bottom - r.top));
    } else if (!l->child) {
      fillRect(dc, r, RGB(52, 52, 60));
      drawText(dc, fileNameOf(l->path),
               {r.left + 8, r.top + 8, r.right - 8, r.top + 34}, kText, 14);
    }
    if (l->missing) {
      frameRect(dc, r, RGB(255, 60, 60), 3);
      drawText(dc, L"!", r, RGB(255, 60, 60), 48,
               DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
      drawText(dc, L"素材缺失", {r.left, r.bottom - 28, r.right, r.bottom - 4},
               RGB(255, 90, 90), 13, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    }
    bool sel = (int)i == g_selected;
    frameRect(dc, r, sel ? kOrange : RGB(120, 120, 130), sel ? 3 : 1);
    if (sel) {
      const int hs = 5;
      POINT pts[8] = {{r.left, r.top}, {(r.left + r.right) / 2, r.top},
                      {r.right, r.top}, {r.right, (r.top + r.bottom) / 2},
                      {r.right, r.bottom}, {(r.left + r.right) / 2, r.bottom},
                      {r.left, r.bottom}, {r.left, (r.top + r.bottom) / 2}};
      for (auto p : pts)
        fillRect(dc, {p.x - hs, p.y - hs, p.x + hs, p.y + hs}, kOrange);
    }
  }
  if (g_layers.empty())
    drawText(dc, L"把视频 / 图片拖到这里", stage, kMuted, 18,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  // snap guides
  if (g_dragging && (g_snap.hasGuideX || g_snap.hasGuideY)) {
    HPEN pen = CreatePen(PS_SOLID, 1, kOrange);
    HGDIOBJ old = SelectObject(dc, pen);
    if (g_snap.hasGuideX) {
      POINT p = toClient(L, g_snap.guideX, 0);
      MoveToEx(dc, p.x, L.canvas.top, nullptr);
      LineTo(dc, p.x, L.canvas.bottom);
    }
    if (g_snap.hasGuideY) {
      POINT p = toClient(L, 0, g_snap.guideY);
      MoveToEx(dc, L.canvas.left, p.y, nullptr);
      LineTo(dc, L.canvas.right, p.y);
    }
    SelectObject(dc, old);
    DeleteObject(pen);
  }
  // monitor （回看）
  fillRect(dc, L.monitor, kPanel);
  RECT monTitle{L.monitor.left + 10, L.monitor.top + 4, L.monitor.right - 10,
                L.monitor.top + 26};
  drawText(dc, g_outputOn ? (L"回看 ● 播出中 → " + g_outputTarget)
                          : (L"回看 ○ 未输出 · " + displayInfoText()),
           monTitle,
           g_outputOn ? kGreen : kMuted, 14, DT_LEFT | DT_VCENTER |
           DT_SINGLELINE, true);
  RECT monPic{L.monitor.left + 10, L.monitor.top + 30, L.monitor.right - 10,
              L.monitor.bottom - 10};
  fillRect(dc, monPic, RGB(16, 16, 18));
  frameRect(dc, monPic, kFrame, 1);
  Layer* m = mainLayer();
  if (m && m->image && m->img) {
    Gdiplus::Graphics g(dc);
    g.DrawImage(m->img.get(), (INT)monPic.left, (INT)monPic.top,
                (INT)(monPic.right - monPic.left),
                (INT)(monPic.bottom - monPic.top));
  } else if (m) {
    drawText(dc, fileNameOf(m->path), monPic, kText, 16,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
    drawText(dc, L"（原型：回看显示状态，画面在画布/输出）",
             {monPic.left, monPic.bottom - 30, monPic.right, monPic.bottom - 6},
             kMuted, 12, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  } else {
    drawText(dc, L"无画面", monPic, kMuted, 15,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  }
  // progress
  double pos = 0, dur = 0;
  if (m && m->mpv) { pos = m->mpv->timePos; dur = m->mpv->duration; }
  fillRect(dc, L.progress, RGB(58, 58, 64));
  if (dur > 0) {
    RECT fill = L.progress;
    fill.right = fill.left + (LONG)((fill.right - fill.left) * pos / dur);
    fillRect(dc, fill, kGreen);
  }
  auto fmt = [](double s) {
    int t = (int)std::max(0.0, s);
    wchar_t b[32];
    std::swprintf(b, 32, L"%02d:%02d", t / 60, t % 60);
    return std::wstring(b);
  };
  drawText(dc, m ? fileNameOf(m->path) : L"", 
           {L.progress.left + 8, L.progress.top, L.progress.right - 130,
            L.progress.bottom}, kText, 13);
  drawText(dc, fmt(pos) + L" / " + fmt(dur),
           {L.progress.right - 125, L.progress.top, L.progress.right - 8,
            L.progress.bottom}, kText, 13,
           DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  // volume
  drawText(dc, L"音量", {L.volume.left, L.volume.top, L.volume.left + 44,
                          L.volume.bottom}, kMuted, 13);
  RECT volBar{L.volume.left + 48, L.volume.top + 4, L.volume.right - 52,
              L.volume.bottom - 4};
  fillRect(dc, volBar, RGB(58, 58, 64));
  RECT volFill = volBar;
  volFill.right = volFill.left + (volBar.right - volBar.left) * g_volume / 100;
  fillRect(dc, volFill, kOrange);
  drawText(dc, g_volume == 0 ? L"静音" : std::to_wstring(g_volume),
           {L.volume.right - 48, L.volume.top, L.volume.right,
            L.volume.bottom}, kText, 13, DT_RIGHT | DT_VCENTER | DT_SINGLELINE);
  paintParams(hwnd, dc, L);
  // presets (group tabs + slots of current group)
  fillRect(dc, L.presets, kPanel);
  int gx = L.presets.left + 12;
  for (size_t gi = 0; gi < g_groups.size(); ++gi) {
    int gw = 90;
    RECT gr{gx, L.presets.top + 2, gx + gw, L.presets.top + 24};
    if ((int)gi == g_currentGroup) fillRect(dc, gr, RGB(58,58,64));
    drawText(dc, g_groups[gi], gr,
             (int)gi == g_currentGroup ? kOrange : kMuted, 13,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    gx += gw + 6;
  }
  drawText(dc, L"＋", {gx, L.presets.top + 2, gx + 30, L.presets.top + 24},
           kText, 16, DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
  auto vis = visiblePresets();
  for (size_t vi = 0; vi < vis.size(); ++vi) {
    int i = vis[vi];
    RECT r = presetSlotRect(L, (int)vi);
    if (r.left > L.presets.right) break;
    fillRect(dc, r, RGB(38, 38, 42));
    // thumbnail: layer rects mini-map
    for (auto& it : g_presets[i].items) {
      RECT tr{r.left + 6 + (int)((r.right - r.left - 12) * it.rect.x / kStage.width),
              r.top + 6 + (int)((r.bottom - r.top - 40) * it.rect.y / kStage.height),
              r.left + 6 + (int)((r.right - r.left - 12) * (it.rect.x + it.rect.width) / kStage.width),
              r.top + 6 + (int)((r.bottom - r.top - 40) * (it.rect.y + it.rect.height) / kStage.height)};
      fillRect(dc, tr, RGB(70, 70, 82));
    }
    bool sel = i == g_selectedPreset;
    bool playing = i == g_playingPreset;
    bool miss = false;
    for (auto& it : g_presets[i].items)
      if (!it.widget && GetFileAttributesW(it.path.c_str()) ==
                            INVALID_FILE_ATTRIBUTES) miss = true;
    frameRect(dc, r, miss ? RGB(255,60,60) : playing ? kGreen
                     : sel ? kOrange : kFrame,
              (sel || playing || miss) ? 3 : 1);
    if (miss)
      drawText(dc, L"!", r, RGB(255,60,60), 40,
               DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
    std::wstring icons;
    if (g_presets[i].shortcut) icons += g_presets[i].shortcut;
    drawText(dc, icons, {r.left + 6, r.top + 4, r.left + 60, r.top + 22},
             kOrange, 12);
    drawText(dc, std::to_wstring(i + 1) + L"  " + g_presets[i].name,
             {r.left + 8, r.bottom - 28, r.right - 40, r.bottom - 4}, kText,
             13);
    RECT badge{r.right - 34, r.bottom - 62, r.right - 6, r.bottom - 34};
    fillRect(dc, badge, RGB(20, 20, 22));
    frameRect(dc, badge, kOrange, 1);
    drawText(dc, L"▶", badge, kOrange, 15,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  }
  RECT plus = presetSlotRect(L, (int)vis.size());
  if (plus.left < L.presets.right) {
    frameRect(dc, plus, kFrame, 1);
    drawText(dc, L"＋ 保存预案", plus, kMuted, 15,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  }
  // status
  fillRect(dc, L.status, RGB(26, 26, 29));
  drawText(dc, g_status, {12, L.status.top, client.right - 12, L.status.bottom},
           kMuted, 13);
}

// ---------- interaction ----------
struct DragState {
  int layer = -1;
  std::string mode;  // move | resize-xx | progress | volume
  POINT startPt{};
  Rect orig{};
};
static DragState g_drag;
static bool fieldClick(POINT pt);
static void togglePause() {
  g_paused = !g_paused;
  for (auto& l : g_layers)
    if (l->mpv && !l->audio) l->mpv->setPaused(g_paused);
  for (auto& o : g_outputLayers) if (o->mpv) o->mpv->setPaused(g_paused);
  setStatus(g_paused ? L"已暂停" : L"播放中");
}
static void applyVolume(int v) {
  g_volume = std::max(0, std::min(100, v));
  for (auto& l : g_layers) if (l->mpv) l->mpv->setVolume(g_volume);
  // output instances stay muted (no double audio)
  InvalidateRect(g_main, nullptr, FALSE);
}
static void seekMain(double frac) {
  Layer* m = mainLayer();
  if (!m || !m->mpv) return;
  double dur = m->mpv->duration;
  if (dur <= 0) return;
  double t = dur * std::max(0.0, std::min(1.0, frac));
  m->mpv->seek(t);
  for (auto& o : g_outputLayers)
    if (o->mpv && o->path == m->path) o->mpv->seek(t);
  InvalidateRect(g_main, nullptr, FALSE);
}
static std::wstring pickFile(bool save, const wchar_t* filter,
                             const wchar_t* defExt) {
  wchar_t buf[MAX_PATH] = L"";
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
static void onButton(int id) {
  switch (id) {
    case 0: {  // add media (no drop point -> fill main frame/screen)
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
  if (!g_dragging) return;
  Layout L = layoutOf(g_main);
  if (g_drag.mode == "progress") {
    double frac = (double)(pt.x - L.progress.left) /
                  std::max(1L, L.progress.right - L.progress.left);
    seekMain(frac);
    return;
  }
  if (g_drag.mode == "adjruler" || g_drag.mode == "trimin" ||
      g_drag.mode == "trimout") {
    fieldClick(pt);
    return;
  }
  if (g_drag.mode == "volume") {
    RECT bar{L.volume.left + 48, L.volume.top, L.volume.right - 52,
             L.volume.bottom};
    double frac = (double)(pt.x - bar.left) / std::max(1L, bar.right - bar.left);
    applyVolume((int)std::round(frac * 100));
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
  // live-follow the dragged layer on output without restarting mpv
  if (g_realtime) {
    for (auto& o : g_outputLayers)
      if (o->path == g_layers[g_drag.layer]->path) o->rect = g_snap.rect;
    syncOutputPositions();
  }
  InvalidateRect(g_main, nullptr, FALSE);
}
static void endDrag() {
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
  if (g_realtime) {
    for (auto& o : g_outputLayers)
      if (o->path == l->path) o->rect = l->rect;
    syncOutputPositions();
  }
  InvalidateRect(g_main, nullptr, FALSE);
}
static void applyFieldNumber(const std::string& id, double v) {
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
  if (id == "font") return l->fontSize;
  if (id == "dur") return l->widgetDur;
  return 0;
}
static bool isNumberField(const std::string& id) {
  static const char* ids[] = {"x","y","w","h","cropT","cropB","cropL",
      "cropR","trimIn","trimOut","dwell","font","dur"};
  for (auto i : ids) if (id == i) return true;
  return false;
}
static bool fieldClick(POINT pt) {
  Layer* l = selLayer();
  if (!l) return false;
  for (auto& f : g_fields) {
    if (!pointIn(f.rc, pt)) continue;
    const std::string& id = f.id;
    if (isNumberField(id)) {
      g_editId = id;
      g_editBuf = fmtNum(fieldNumber(id),
                         id.rfind("trim", 0) == 0 ? 2 : 0);
      InvalidateRect(g_main, nullptr, FALSE);
      return true;
    }
    if (id == "lock") l->locked = !l->locked;
    else if (id == "continue") l->continueProgress = !l->continueProgress;
    else if (id == "alpha") l->alphaChannel = !l->alphaChannel;
    else if (id == "playmode") l->playMode = (l->playMode + 1) % 3;
    else if (id == "rotation") l->rotation = (l->rotation + 90) % 360;
    else if (id == "color") l->colorIdx = (l->colorIdx + 1) % 6;
    else if (id == "endaction") {
      l->endAction = (l->endAction + 1) % 4;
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
      beginDrag(-1, "adjruler", pt);
    }
    else if (id == "trimstrip") {
      double dur = l->mpv ? l->mpv->duration.load() : 0;
      if (dur > 0) {
        double t = dur * (double)(pt.x - f.rc.left) /
                   std::max(1L, f.rc.right - f.rc.left);
        double out = l->trimOut > 0 ? l->trimOut : dur;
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
    if (pointIn(b.rc, pt)) { if (!dbl) onButton(b.id); return; }
  if (!dbl && pointIn(L.params, pt) && fieldClick(pt)) return;
  if (pointIn(L.progress, pt)) {
    beginDrag(-1, "progress", pt);
    dragMove(pt);
    return;
  }
  if (pointIn(L.volume, pt)) {
    beginDrag(-1, "volume", pt);
    dragMove(pt);
    return;
  }
  // group tabs
  {
    int gx = L.presets.left + 12;
    for (size_t gi = 0; gi < g_groups.size(); ++gi) {
      RECT gr{gx, L.presets.top + 2, gx + 90, L.presets.top + 24};
      if (pointIn(gr, pt) && !dbl) {
        g_currentGroup = (int)gi;
        InvalidateRect(g_main, nullptr, FALSE);
        return;
      }
      gx += 96;
    }
    RECT addG{gx, L.presets.top + 2, gx + 30, L.presets.top + 24};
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
      RECT badge{r.right - 34, r.bottom - 62, r.right - 6, r.bottom - 34};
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
      if (g_layers[i]->audio && g_layers[i]->mpv) {
        RECT r = layerClientRect(L, g_layers[i]->rect);
        if (dbl) {
          bool p = g_layers[i]->mpv->paused.load();
          g_layers[i]->mpv->setPaused(!p);
        } else if (pt.y < r.top + (r.bottom - r.top) / 2) {
          double dur = g_layers[i]->mpv->duration.load();
          if (dur > 0)
            g_layers[i]->mpv->seek(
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
  if (pointIn(L.canvas, pt)) {
    g_selected = -1;
    InvalidateRect(g_main, nullptr, FALSE);
  }
}

// ---------- menus / mode / lock / groups ----------
static void openScreenMgmt();
static std::wstring promptText(const wchar_t* title,
                               const std::wstring& initial);
static void setMode(bool realtime) {
  if (g_realtime == realtime) return;
  g_realtime = realtime;
  if (realtime) {
    ensureOutputAuto(L"back to realtime");
    refreshOutputMirror();
    setStatus(L"实时模式：画布 = 输出");
  } else {
    setStatus(L"预编模式：编辑不影响直播输出");
  }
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
// simple text prompt dialog (native EDIT + OK/Cancel)
struct PromptState { std::wstring result; bool done = false, ok = false; };
static LRESULT CALLBACK promptProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  auto* st = (PromptState*)GetWindowLongPtrW(hwnd, GWLP_USERDATA);
  if (msg == WM_COMMAND && st) {
    if (LOWORD(wp) == IDOK) {
      wchar_t buf[512] = L"";
      GetDlgItemTextW(hwnd, 100, buf, 512);
      st->result = buf; st->ok = true; st->done = true;
      DestroyWindow(hwnd);
    } else if (LOWORD(wp) == IDCANCEL) {
      st->done = true; DestroyWindow(hwnd);
    }
    return 0;
  }
  if (msg == WM_CLOSE && st) { st->done = true; DestroyWindow(hwnd); return 0; }
  return DefWindowProcW(hwnd, msg, wp, lp);
}
static std::wstring promptText(const wchar_t* title,
                               const std::wstring& initial) {
  static bool registered = false;
  if (!registered) {
    WNDCLASSW wc{}; wc.lpfnWndProc = promptProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"AdouPlayPrompt";
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
    RegisterClassW(&wc);
    registered = true;
  }
  PromptState st;
  RECT rc; GetWindowRect(g_main, &rc);
  HWND dlg = CreateWindowExW(WS_EX_DLGMODALFRAME, L"AdouPlayPrompt", title,
      WS_POPUP | WS_CAPTION | WS_SYSMENU | WS_VISIBLE,
      rc.left + 300, rc.top + 200, 420, 150, g_main, nullptr,
      GetModuleHandleW(nullptr), nullptr);
  if (!dlg) return initial;
  SetWindowLongPtrW(dlg, GWLP_USERDATA, (LONG_PTR)&st);
  HWND edit = CreateWindowExW(WS_EX_CLIENTEDGE, L"EDIT", initial.c_str(),
      WS_CHILD | WS_VISIBLE | ES_AUTOHSCROLL, 16, 16, 388, 30, dlg,
      (HMENU)100, GetModuleHandleW(nullptr), nullptr);
  CreateWindowW(L"BUTTON", L"确定", WS_CHILD | WS_VISIBLE | BS_DEFPUSHBUTTON,
      220, 64, 84, 32, dlg, (HMENU)IDOK, GetModuleHandleW(nullptr), nullptr);
  CreateWindowW(L"BUTTON", L"取消", WS_CHILD | WS_VISIBLE,
      320, 64, 84, 32, dlg, (HMENU)IDCANCEL, GetModuleHandleW(nullptr),
      nullptr);
  SetFocus(edit);
  SendMessageW(edit, EM_SETSEL, 0, -1);
  EnableWindow(g_main, FALSE);
  MSG m;
  while (!st.done && GetMessageW(&m, nullptr, 0, 0) > 0) {
    if (!IsDialogMessageW(dlg, &m)) {
      TranslateMessage(&m); DispatchMessageW(&m);
    }
  }
  EnableWindow(g_main, TRUE);
  SetForegroundWindow(g_main);
  return st.ok ? st.result : initial;
}
static void addWidget(int type) {
  static const wchar_t* names[] = {L"字幕", L"时钟", L"倒计时",
                                   L"正计时", L"文字"};
  auto l = std::make_unique<Layer>();
  l->id = g_nextLayerId++;
  l->widget = true;
  l->widgetType = type;
  l->text = names[type];
  l->rect = {kStage.x + kStage.width * 0.25, kStage.y + kStage.height * 0.7,
             kStage.width * 0.5, 120};
  l->widgetStartTick = GetTickCount64() / 1000.0;
  l->shownTick = l->widgetStartTick;
  g_layers.push_back(std::move(l));
  g_selected = (int)g_layers.size() - 1;
  if (g_realtime) { ensureOutputAuto(L"add widget"); refreshOutputMirror(); }
  setStatus(std::wstring(L"已添加小工具：") + names[type] +
            L"（双击改文字/时长）");
  InvalidateRect(g_main, nullptr, FALSE);
}
static void cloneSelected() {
  Layer* src = selLayer();
  if (!src || src->widget) return;
  auto l = std::make_unique<Layer>();
  l->id = g_nextLayerId++;
  l->path = src->path;
  l->rect = {src->rect.x + 40, src->rect.y + 40, src->rect.width,
             src->rect.height};
  l->video = src->video; l->image = src->image; l->audio = src->audio;
  l->cloneOfId = src->id;
  if (src->image) l->img.reset(Gdiplus::Image::FromFile(src->path.c_str()));
  g_layers.push_back(std::move(l));
  g_selected = (int)g_layers.size() - 1;
  if (g_realtime) refreshOutputMirror();
  setStatus(L"已克隆图层（共享源进度，不重复解码）");
  InvalidateRect(g_main, nullptr, FALSE);
}
static void deleteLayerAt(int idx) {
  if (idx < 0 || idx >= (int)g_layers.size()) return;
  auto& l = g_layers[idx];
  if (l->mpv) l->mpv->stop();
  if (l->child) DestroyWindow(l->child);
  if (l->cloneBmp) DeleteObject(l->cloneBmp);
  g_layers.erase(g_layers.begin() + idx);
  g_selected = -1;
  if (g_realtime) refreshOutputMirror();
  InvalidateRect(g_main, nullptr, FALSE);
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
    AppendMenuW(menu, MF_STRING, 1, L"克隆图层");
    AppendMenuW(menu, MF_STRING | (l->keepRatio ? MF_CHECKED : 0), 2,
                L"保持比例");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING, 10, L"播完：循环");
    AppendMenuW(menu, MF_STRING, 11, L"播完：定格");
    AppendMenuW(menu, MF_STRING, 12, L"播完：切下一个预案");
    AppendMenuW(menu, MF_STRING, 13, L"播完：跳指定预案");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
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
  }
  int cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON,
                           sp.x, sp.y, 0, g_main, nullptr);
  DestroyMenu(menu);
  if (cmd >= 20 && cmd <= 24) { addWidget(cmd - 20); return; }
  if (hit < 0) return;
  Layer* l = g_layers[hit].get();
  switch (cmd) {
    case 1: cloneSelected(); break;
    case 2: l->keepRatio = !l->keepRatio; break;
    case 3: {
      if (l->missing) {
        std::wstring dir = l->path.substr(0, l->path.find_last_of(L"\\/"));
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
      clearLayers();
      if (g_realtime) refreshOutputMirror();
      break;
    case 10: case 11: case 12: case 13:
      l->endAction = cmd - 10;
      if (cmd == 13 && !g_presets.empty())
        l->jumpPreset = (l->jumpPreset + 1) % (int)g_presets.size();
      break;
  }
  InvalidateRect(g_main, nullptr, FALSE);
}
static void presetRightClick(int idx, POINT pt) {
  POINT sp = pt; ClientToScreen(g_main, &sp);
  HMENU menu = CreatePopupMenu();
  AppendMenuW(menu, MF_STRING, 1, L"更新预案");
  AppendMenuW(menu, MF_STRING, 2, L"重命名");
  AppendMenuW(menu, MF_STRING, 3, L"快捷键");
  AppendMenuW(menu, MF_STRING, 4, L"删除预案");
  HMENU sub = CreatePopupMenu();
  for (size_t i = 0; i < g_groups.size(); ++i)
    AppendMenuW(sub, MF_STRING, 100 + (UINT)i, g_groups[i].c_str());
  AppendMenuW(menu, MF_POPUP, (UINT_PTR)sub, L"移入分组");
  int cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON,
                           sp.x, sp.y, 0, g_main, nullptr);
  DestroyMenu(menu);
  if (idx < 0 || idx >= (int)g_presets.size()) return;
  if (cmd == 1) {
    Preset keep = g_presets[idx];
    savePreset();
    Preset fresh = g_presets.back();
    g_presets.pop_back();
    fresh.name = keep.name; fresh.group = keep.group;
    fresh.shortcut = keep.shortcut;
    g_presets[idx] = fresh;
    setStatus(L"已更新预案：" + keep.name);
  } else if (cmd == 2) {
    g_presets[idx].name = promptText(L"重命名预案", g_presets[idx].name);
  } else if (cmd == 3) {
    g_selectedPreset = idx;
    g_bindShortcut = true;
    setStatus(L"按一个键绑定快捷键（Delete 清除，Esc 取消）");
  } else if (cmd == 4) {
    g_presets.erase(g_presets.begin() + idx);
    if (g_playingPreset == idx) g_playingPreset = -1;
    g_selectedPreset = -1;
  } else if (cmd >= 100) {
    g_presets[idx].group = cmd - 100;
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
      for (auto& o : g_outputLayers)
        if (o->mpv && o->path == l->path) o->mpv->seek(l->trimIn);
      l->shownTick = GetTickCount64() / 1000.0;
      l->endFired = false;
      break;
    case EA_FREEZE:
      if (l->mpv) l->mpv->setPaused(true);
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
    if ((l->image || l->widget) && l->dwellSec > 0 &&
        l->endAction != EA_LOOP &&
        now - l->shownTick >= l->dwellSec && !fired) {
      fireEndAction(l);
      fired = true;
    }
  }
  if (g_output) InvalidateRect(g_output, nullptr, FALSE);
}
static void updateThumb() {
  Layout L = layoutOf(g_main);
  RECT pic{L.monitor.left + 10, L.monitor.top + 30, L.monitor.right - 10,
           L.monitor.bottom - 10};
  if (g_outputOn && g_output) {
    if (!g_thumb) {
      if (FAILED(DwmRegisterThumbnail(g_main, g_output, &g_thumb)))
        g_thumb = nullptr;
    }
    if (g_thumb) {
      DWM_THUMBNAIL_PROPERTIES props{};
      props.dwFlags = DWM_TNP_RECTDESTINATION | DWM_TNP_VISIBLE |
                      DWM_TNP_OPACITY;
      props.rcDestination = pic;
      props.opacity = 255;
      props.fVisible = TRUE;
      DwmUpdateThumbnailProperties(g_thumb, &props);
    }
  } else if (g_thumb) {
    DwmUnregisterThumbnail(g_thumb);
    g_thumb = nullptr;
  }
}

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
      PAINTSTRUCT ps;
      HDC dc = BeginPaint(hwnd, &ps);
      RECT c; GetClientRect(hwnd, &c);
      fillRect(dc, c, RGB(0, 0, 0));
      for (auto& o : g_outputLayers) {
        if (o->widget) {
          RECT r = outputMapRect(o->rect);
          Layer tmp; tmp.widgetType = o->widgetType; tmp.text = o->text;
          tmp.widgetDur = o->widgetDur;
          tmp.widgetStartTick = o->widgetStartTick;
          int px = std::max(14, (int)(o->fontSize * (r.bottom - r.top) / 120.0));
          drawText(dc, widgetDisplayText(&tmp), r,
                   widgetColor(o->colorIdx), px,
                   DT_CENTER | DT_VCENTER | DT_SINGLELINE, true);
        } else if (o->cloneOfId >= 0) {
          Layer* src = layerById(o->cloneOfId);
          if (src && src->cloneBmp) {}
          // clone frame captured on canvas layer with same cloneOfId
          for (auto& cl : g_layers)
            if (cl->cloneOfId == o->cloneOfId && cl->cloneBmp) {
              RECT r = outputMapRect(o->rect);
              HDC mem = CreateCompatibleDC(dc);
              HGDIOBJ old = SelectObject(mem, cl->cloneBmp);
              BITMAP bm{}; GetObject(cl->cloneBmp, sizeof bm, &bm);
              SetStretchBltMode(dc, HALFTONE);
              StretchBlt(dc, r.left, r.top, r.right - r.left,
                         r.bottom - r.top, mem, 0, 0, bm.bmWidth,
                         bm.bmHeight, SRCCOPY);
              SelectObject(mem, old); DeleteDC(mem);
              break;
            }
        } else if (o->image && o->img) {
          RECT r = outputMapRect(o->rect);
          Gdiplus::Graphics g(dc);
          g.DrawImage(o->img.get(), (INT)r.left, (INT)r.top,
                      (INT)(r.right - r.left), (INT)(r.bottom - r.top));
        }
      }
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
    case WM_CLOSE:
      setOutput(false);
      return 0;
    case WM_SIZE:
      syncOutputPositions();
      return 0;
    case WM_DESTROY:
      return 0;
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}
static LRESULT CALLBACK mainProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_CREATE:
      DragAcceptFiles(hwnd, TRUE);
      SetTimer(hwnd, 1, 250, nullptr);
      return 0;
    case WM_TIMER:
      timerWork();
      updateThumb();
      InvalidateRect(hwnd, nullptr, FALSE);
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
      syncLayerChildren();
      InvalidateRect(hwnd, nullptr, FALSE);
      return 0;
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
      SetFocus(hwnd);
      mainMouseDown({GET_X_LPARAM(lp), GET_Y_LPARAM(lp)}, false);
      return 0;
    case WM_LBUTTONDBLCLK:
      mainMouseDown({GET_X_LPARAM(lp), GET_Y_LPARAM(lp)}, true);
      return 0;
    case WM_MOUSEMOVE:
      if (g_dragging && (wp & MK_LBUTTON))
        dragMove({GET_X_LPARAM(lp), GET_Y_LPARAM(lp)});
      return 0;
    case WM_LBUTTONUP:
      if (g_dragging) endDrag();
      return 0;
    case WM_RBUTTONDOWN: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      Layout L = layoutOf(hwnd);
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
          if (!g_editBuf.empty()) g_editBuf.pop_back();
        } else if ((wp >= L'0' && wp <= L'9') || wp == L'.' ||
                   wp == L'-') {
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
      if (wp > 32 && wp < 127 && g_realtime) {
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
      if (pointIn(L.volume, pt)) {
        applyVolume(g_volume + dir * 5);
        return 0;
      }
      if (pointIn(L.params, pt)) {
        for (auto& f : g_fields) {
          if (!pointIn(f.rc, pt)) continue;
          Layer* l = selLayer();
          if (!l) break;
          if (isNumberField(f.id)) {
            double step = f.id.rfind("trim", 0) == 0 ? 0.1 : 1;
            applyFieldNumber(f.id, fieldNumber(f.id) +
                                       dir * step * (shift ? 10 : 1));
            return 0;
          }
          if (f.id == "adjruler" || f.id.rfind("adj", 0) == 0) {
            l->adj[g_selAdj] = std::max(-100.0, std::min(100.0,
                l->adj[g_selAdj] + dir * (shift ? 10 : 1)));
            afterParamChange(l);
            return 0;
          }
        }
        g_paramScroll = std::max(0, g_paramScroll - dir * 40);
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
      if (ctrl && wp == 'S') { onButton(3); return 0; }
      if (ctrl && wp == 'O') { onButton(2); return 0; }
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
      if ((wp == VK_NEXT || wp == VK_RIGHT) && ctrl == false &&
          g_selected < 0 && !g_presets.empty() && g_realtime) {
        playPreset((g_playingPreset + 1) % (int)g_presets.size());
        return 0;
      }
      if (wp == VK_NEXT && !g_presets.empty() && g_realtime) {
        playPreset((g_playingPreset + 1) % (int)g_presets.size());
        return 0;
      }
      if (wp == VK_PRIOR && !g_presets.empty() && g_realtime) {
        int n = (int)g_presets.size();
        playPreset((g_playingPreset - 1 + n) % n);
        return 0;
      }
      if (wp == VK_SPACE && g_editId.empty()) { togglePause(); return 0; }
      if (wp == VK_DELETE && g_selected >= 0 &&
          g_selected < (int)g_layers.size()) {
        auto& l = g_layers[g_selected];
        if (l->mpv) l->mpv->stop();
        if (l->child) DestroyWindow(l->child);
        g_layers.erase(g_layers.begin() + g_selected);
        g_selected = -1;
        refreshOutputMirror();
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      if (g_selected >= 0 && g_selected < (int)g_layers.size() &&
          (wp == VK_LEFT || wp == VK_RIGHT || wp == VK_UP ||
           wp == VK_DOWN)) {
        double step = (GetKeyState(VK_SHIFT) & 0x8000) ? 10 : 1;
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
        int r = MessageBoxW(hwnd, L"有未保存的修改，保存工程吗？",
                            L"AdouPlay",
                            MB_YESNOCANCEL | MB_ICONQUESTION);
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

// ---------- screen management (v0.20.13 model) ----------
// 显示器: resolution read-only, 物理尺寸 editable (canvas size shown
// on that display). 屏幕: left-centre mapping block on the display
// and right-centre actual-stage block, edited independently.
struct DisplayCfg {
  std::wstring name; RECT rc{}; bool primary = false;
  int physW = 1920, physH = 1080;
};
struct ScreenCfg {
  std::wstring name;
  int displayIdx = 0;
  Rect mapRect{0, 0, 1920, 1080};    // on display, display pixels
  Rect stageRect{0, 0, 1920, 1080};  // actual stage
};
static std::vector<DisplayCfg> g_displays;
static std::vector<ScreenCfg> g_screens;
static void initScreenModel() {
  if (!g_displays.empty()) return;
  auto mons = enumMonitors();
  for (size_t i = 0; i < mons.size(); ++i) {
    DisplayCfg d;
    d.name = L"显示器 " + std::to_wstring(i + 1);
    d.rc = mons[i].rc;
    d.primary = mons[i].primary;
    d.physW = mons[i].rc.right - mons[i].rc.left;
    d.physH = mons[i].rc.bottom - mons[i].rc.top;
    g_displays.push_back(d);
  }
  int idx = outputMonitorIndex(mons);
  ScreenCfg sc;
  sc.name = L"屏幕 1";
  sc.displayIdx = idx >= 0 ? idx : 0;
  if (!g_displays.empty()) {
    auto& d = g_displays[sc.displayIdx];
    sc.mapRect = {0, 0, (double)(d.rc.right - d.rc.left),
                  (double)(d.rc.bottom - d.rc.top)};
    sc.stageRect = {0, 0, (double)d.physW, (double)d.physH};
  }
  g_screens.push_back(sc);
  kStage = sc.stageRect;
}
static bool screenOutputRect(RECT& out, std::wstring& target) {
  if (g_screens.empty() || g_displays.empty()) return false;
  auto& sc = g_screens[0];
  if (sc.displayIdx < 0 || sc.displayIdx >= (int)g_displays.size())
    return false;
  auto& d = g_displays[sc.displayIdx];
  if (d.primary && g_displays.size() > 1) return false;
  out = {d.rc.left + (LONG)sc.mapRect.x, d.rc.top + (LONG)sc.mapRect.y,
         d.rc.left + (LONG)(sc.mapRect.x + sc.mapRect.width),
         d.rc.top + (LONG)(sc.mapRect.y + sc.mapRect.height)};
  target = sc.name + L" → " + d.name + L" " +
           std::to_wstring(out.right - out.left) + L"×" +
           std::to_wstring(out.bottom - out.top);
  return true;
}
struct ScreenDlgState {
  std::vector<DisplayCfg> displays;
  std::vector<ScreenCfg> screens;
  int selDisplay = 0, selScreen = 0;
  int dragMode = 0;  // 1 map move 2 map resize 3 stage move 4 stage resize
  POINT dragStart{}; Rect dragOrig{};
  bool done = false;
};
static ScreenDlgState* g_sdlg = nullptr;
static RECT sdlgMapArea(HWND hwnd) {
  RECT c; GetClientRect(hwnd, &c);
  return {240, 60, 240 + (c.right - 480) / 2 - 10, c.bottom - 90};
}
static RECT sdlgStageArea(HWND hwnd) {
  RECT c; GetClientRect(hwnd, &c);
  int x = 240 + (c.right - 480) / 2 + 10;
  return {x, 60, c.right - 20, c.bottom - 90};
}
static RECT blockInArea(const RECT& area, const Rect& r, double totalW,
                        double totalH) {
  double sx = (area.right - area.left) / std::max(1.0, totalW);
  double sy = (area.bottom - area.top) / std::max(1.0, totalH);
  double sc = std::min(sx, sy);
  int ox = area.left + (int)(((area.right - area.left) - totalW * sc) / 2);
  int oy = area.top + (int)(((area.bottom - area.top) - totalH * sc) / 2);
  return {ox + (int)(r.x * sc), oy + (int)(r.y * sc),
          ox + (int)((r.x + r.width) * sc),
          oy + (int)((r.y + r.height) * sc)};
}
static void applyScreenModel(const ScreenDlgState& st) {
  g_displays = st.displays;
  g_screens = st.screens;
  if (!g_screens.empty()) kStage = g_screens[0].stageRect;
  logOutput("screen model applied screens=" +
            std::to_string(g_screens.size()));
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
    HWND w = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST |
                                 WS_EX_LAYERED | WS_EX_TRANSPARENT,
        L"STATIC", std::to_wstring(i + 1).c_str(),
        WS_POPUP | WS_VISIBLE | SS_CENTER,
        mons[i].rc.left + 60, mons[i].rc.top + 60, 220, 160, nullptr,
        nullptr, GetModuleHandleW(nullptr), nullptr);
    if (w) {
      SetLayeredWindowAttributes(w, 0, 200, LWA_ALPHA);
      SetTimer(w, 99, 4000, [](HWND h, UINT, UINT_PTR, DWORD) {
        KillTimer(h, 99);
        DestroyWindow(h);
      });
    }
  }
}
static LRESULT CALLBACK screenDlgProc(HWND hwnd, UINT msg, WPARAM wp,
                                      LPARAM lp) {
  ScreenDlgState* st = g_sdlg;
  if (!st) return DefWindowProcW(hwnd, msg, wp, lp);
  switch (msg) {
    case WM_PAINT: {
      PAINTSTRUCT ps; HDC dc = BeginPaint(hwnd, &ps);
      RECT c; GetClientRect(hwnd, &c);
      fillRect(dc, c, kBg);
      drawText(dc, L"屏幕管理", {16, 10, 200, 40}, kText, 18,
               DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
      // left column: displays then screens
      int y = 60;
      drawText(dc, L"显示器  ＋", {16, y, 220, y + 24}, kOrange, 14,
               DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
      y += 28;
      for (size_t i = 0; i < st->displays.size(); ++i) {
        auto& d = st->displays[i];
        RECT r{16, y, 220, y + 52};
        fillRect(dc, r, (int)i == st->selDisplay ? RGB(58,58,64)
                                                 : RGB(40,40,44));
        drawText(dc, d.name + (d.primary ? L"（主）" : L""),
                 {r.left + 8, r.top + 2, r.right - 30, r.top + 24}, kText,
                 13);
        drawText(dc, L"分辨率 " +
                         std::to_wstring(d.rc.right - d.rc.left) + L"×" +
                         std::to_wstring(d.rc.bottom - d.rc.top) +
                         L"  物理 " + std::to_wstring(d.physW) + L"×" +
                         std::to_wstring(d.physH),
                 {r.left + 8, r.top + 26, r.right - 4, r.bottom - 2},
                 kMuted, 11);
        drawText(dc, L"✕", {r.right - 28, r.top, r.right - 4, r.top + 24},
                 kMuted, 13, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        y += 58;
      }
      y += 8;
      drawText(dc, L"屏幕  ＋", {16, y, 220, y + 24}, kOrange, 14,
               DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
      y += 28;
      for (size_t i = 0; i < st->screens.size(); ++i) {
        RECT r{16, y, 220, y + 36};
        fillRect(dc, r, (int)i == st->selScreen ? RGB(58,58,64)
                                                : RGB(40,40,44));
        drawText(dc, st->screens[i].name,
                 {r.left + 8, r.top, r.right - 30, r.bottom}, kText, 13);
        drawText(dc, L"✕", {r.right - 28, r.top, r.right - 4, r.bottom},
                 kMuted, 13, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        y += 42;
      }
      // centre areas
      RECT mapArea = sdlgMapArea(hwnd), stageArea = sdlgStageArea(hwnd);
      drawText(dc, L"屏幕映射到显示器", {mapArea.left, 34, mapArea.right, 58},
               kMuted, 13, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
      drawText(dc, L"实际舞台", {stageArea.left, 34, stageArea.right, 58},
               kMuted, 13, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
      frameRect(dc, mapArea, kFrame, 1);
      frameRect(dc, stageArea, kFrame, 1);
      if (st->selScreen >= 0 && st->selScreen < (int)st->screens.size()) {
        auto& sc = st->screens[st->selScreen];
        double dw = 1920, dh = 1080;
        if (sc.displayIdx >= 0 && sc.displayIdx < (int)st->displays.size()) {
          auto& d = st->displays[sc.displayIdx];
          dw = d.rc.right - d.rc.left; dh = d.rc.bottom - d.rc.top;
        }
        RECT mb = blockInArea(mapArea, sc.mapRect, dw, dh);
        fillRect(dc, mb, RGB(60, 45, 20));
        frameRect(dc, mb, kOrange, 2);
        drawText(dc, sc.name + L" " + fmtNum(sc.mapRect.width) + L"×" +
                         fmtNum(sc.mapRect.height),
                 mb, kText, 13, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        RECT sb = blockInArea(stageArea, sc.stageRect,
                              std::max(1920.0, sc.stageRect.width),
                              std::max(1080.0, sc.stageRect.height));
        fillRect(dc, sb, RGB(25, 50, 35));
        frameRect(dc, sb, kGreen, 2);
        drawText(dc, sc.name + L" " + fmtNum(sc.stageRect.width) + L"×" +
                         fmtNum(sc.stageRect.height),
                 sb, kText, 13, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
      }
      // bottom buttons
      const wchar_t* btns[] = {L"显示标识", L"应用", L"取消", L"确认"};
      for (int i = 0; i < 4; ++i) {
        RECT r{c.right - 420 + i * 104, c.bottom - 52,
               c.right - 420 + i * 104 + 92, c.bottom - 14};
        fillRect(dc, r, i == 3 ? RGB(30,90,55) : RGB(58,58,64));
        frameRect(dc, r, kOrange, 1);
        drawText(dc, btns[i], r, kText, 14,
                 DT_CENTER | DT_VCENTER | DT_SINGLELINE);
      }
      drawText(dc, L"拖块移动，拖右下角改大小；点物理尺寸可改",
               {16, c.bottom - 52, 460, c.bottom - 14}, kMuted, 12);
      EndPaint(hwnd, &ps);
      return 0;
    }
    case WM_LBUTTONDOWN: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      RECT c; GetClientRect(hwnd, &c);
      for (int i = 0; i < 4; ++i) {
        RECT r{c.right - 420 + i * 104, c.bottom - 52,
               c.right - 420 + i * 104 + 92, c.bottom - 14};
        if (!pointIn(r, pt)) continue;
        if (i == 0) showIdentify();
        else if (i == 1) applyScreenModel(*st);
        else if (i == 2) { st->done = true; DestroyWindow(hwnd); }
        else { applyScreenModel(*st); st->done = true; DestroyWindow(hwnd); }
        return 0;
      }
      // left column clicks
      int y = 60;
      if (pt.x < 230 && pt.y >= y && pt.y < y + 24) {
        auto mons = enumMonitors();
        if (st->displays.size() < mons.size()) {
          size_t i = st->displays.size();
          DisplayCfg d;
          d.name = L"显示器 " + std::to_wstring(i + 1);
          d.rc = mons[i].rc; d.primary = mons[i].primary;
          d.physW = d.rc.right - d.rc.left;
          d.physH = d.rc.bottom - d.rc.top;
          st->displays.push_back(d);
        }
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      y += 28;
      for (size_t i = 0; i < st->displays.size(); ++i, y += 58) {
        RECT r{16, y, 220, y + 52};
        if (!pointIn(r, pt)) continue;
        if (pt.x > r.right - 30) {
          if (st->displays.size() > 1)
            st->displays.erase(st->displays.begin() + i);
        } else {
          st->selDisplay = (int)i;
          if (pt.y > r.top + 26) {
            auto& d = st->displays[i];
            std::wstring v = promptText(
                L"物理尺寸（宽×高）",
                std::to_wstring(d.physW) + L"x" + std::to_wstring(d.physH));
            int w = 0, h = 0;
            if (std::swscanf(v.c_str(), L"%dx%d", &w, &h) == 2 && w > 0 &&
                h > 0) {
              d.physW = w; d.physH = h;
            }
          }
        }
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      y += 8;
      if (pt.x < 230 && pt.y >= y && pt.y < y + 24) {
        ScreenCfg sc;
        sc.name = L"屏幕 " + std::to_wstring(st->screens.size() + 1);
        sc.displayIdx = st->selDisplay;
        st->screens.push_back(sc);
        st->selScreen = (int)st->screens.size() - 1;
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      y += 28;
      for (size_t i = 0; i < st->screens.size(); ++i, y += 42) {
        RECT r{16, y, 220, y + 36};
        if (!pointIn(r, pt)) continue;
        if (pt.x > r.right - 30) {
          if (st->screens.size() > 1)
            st->screens.erase(st->screens.begin() + i);
          st->selScreen = 0;
        } else st->selScreen = (int)i;
        InvalidateRect(hwnd, nullptr, FALSE);
        return 0;
      }
      // block drags
      if (st->selScreen >= 0 && st->selScreen < (int)st->screens.size()) {
        auto& sc = st->screens[st->selScreen];
        RECT mapArea = sdlgMapArea(hwnd), stageArea = sdlgStageArea(hwnd);
        double dw = 1920, dh = 1080;
        if (sc.displayIdx >= 0 && sc.displayIdx < (int)st->displays.size()) {
          auto& d = st->displays[sc.displayIdx];
          dw = d.rc.right - d.rc.left; dh = d.rc.bottom - d.rc.top;
        }
        RECT mb = blockInArea(mapArea, sc.mapRect, dw, dh);
        RECT sb = blockInArea(stageArea, sc.stageRect,
                              std::max(1920.0, sc.stageRect.width),
                              std::max(1080.0, sc.stageRect.height));
        auto nearCorner = [](const RECT& r, POINT p) {
          return std::abs(p.x - r.right) < 14 &&
                 std::abs(p.y - r.bottom) < 14;
        };
        if (pointIn(mb, pt)) {
          st->dragMode = nearCorner(mb, pt) ? 2 : 1;
          st->dragStart = pt; st->dragOrig = sc.mapRect;
          SetCapture(hwnd);
        } else if (pointIn(sb, pt)) {
          st->dragMode = nearCorner(sb, pt) ? 4 : 3;
          st->dragStart = pt; st->dragOrig = sc.stageRect;
          SetCapture(hwnd);
        }
      }
      return 0;
    }
    case WM_MOUSEMOVE: {
      if (!st->dragMode || !(wp & MK_LBUTTON)) return 0;
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      auto& sc = st->screens[st->selScreen];
      RECT area = st->dragMode <= 2 ? sdlgMapArea(hwnd)
                                    : sdlgStageArea(hwnd);
      double totalW = 1920, totalH = 1080;
      if (st->dragMode <= 2 && sc.displayIdx >= 0 &&
          sc.displayIdx < (int)st->displays.size()) {
        auto& d = st->displays[sc.displayIdx];
        totalW = d.rc.right - d.rc.left; totalH = d.rc.bottom - d.rc.top;
      }
      double sc_ = std::min((area.right - area.left) / totalW,
                            (area.bottom - area.top) / totalH);
      double dx = (pt.x - st->dragStart.x) / sc_;
      double dy = (pt.y - st->dragStart.y) / sc_;
      Rect& target = st->dragMode <= 2 ? sc.mapRect : sc.stageRect;
      target = st->dragOrig;
      if (st->dragMode % 2 == 1) { target.x += dx; target.y += dy; }
      else {
        target.width = std::max(64.0, target.width + dx);
        target.height = std::max(64.0, target.height + dy);
      }
      InvalidateRect(hwnd, nullptr, FALSE);
      return 0;
    }
    case WM_LBUTTONUP:
      st->dragMode = 0;
      ReleaseCapture();
      return 0;
    case WM_KEYDOWN:
      if (wp == VK_ESCAPE) { st->done = true; DestroyWindow(hwnd); }
      return 0;
    case WM_CLOSE:
      st->done = true;
      DestroyWindow(hwnd);
      return 0;
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}
static void openScreenMgmt() {
  initScreenModel();
  static bool registered = false;
  if (!registered) {
    WNDCLASSW wc{}; wc.style = CS_DBLCLKS;
    wc.lpfnWndProc = screenDlgProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpszClassName = L"AdouPlayScreenMgmt";
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    RegisterClassW(&wc);
    registered = true;
  }
  ScreenDlgState st;
  st.displays = g_displays;
  st.screens = g_screens;
  g_sdlg = &st;
  RECT rc; GetWindowRect(g_main, &rc);
  HWND dlg = CreateWindowExW(0, L"AdouPlayScreenMgmt", L"屏幕管理",
      WS_OVERLAPPEDWINDOW | WS_VISIBLE, rc.left + 40, rc.top + 40,
      1180, 720, g_main, nullptr, GetModuleHandleW(nullptr), nullptr);
  if (!dlg) { g_sdlg = nullptr; return; }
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
  logLine(failures ? "SELFTEST FAIL" : "SELFTEST PASS");
  if (g_selftestLog) {
    std::fclose(g_selftestLog);
    g_selftestLog = nullptr;
  }
  return failures ? 1 : 0;
}

// ---------- screenshot mode (CI UI capture, demo content only) ----------
static bool saveBmp(HWND hwnd, const std::wstring& file) {
  RECT c;
  GetClientRect(hwnd, &c);
  HDC dc = GetDC(hwnd);
  HDC mem = CreateCompatibleDC(dc);
  HBITMAP bmp = CreateCompatibleBitmap(dc, c.right, c.bottom);
  HGDIOBJ old = SelectObject(mem, bmp);
  paintMain(hwnd, mem);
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

  if (args.find(L"--selftest") != std::wstring::npos) {
    int rc = runSelftest();
    Gdiplus::GdiplusShutdown(gdiToken);
    return rc;
  }
  g_screenshotMode = args.find(L"--screenshot") != std::wstring::npos;

  g_main = CreateWindowExW(0, kMainClass, L"AdouPlay",
      WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN, CW_USEDEFAULT, CW_USEDEFAULT,
      1440, 860, nullptr, nullptr, inst, nullptr);
  if (!g_main) return 1;
  ShowWindow(g_main, g_screenshotMode ? SW_SHOW : show);
  UpdateWindow(g_main);
  if (!g_screenshotMode) {
    initScreenModel();
    logMonitors("startup");
    setStatus(L"拖视频/图片进画布开始 · " + displayInfoText() +
              L"（拖入自动输出到扩展屏）");
  }

  if (g_screenshotMode) {
    // demo content for CI screenshot only (no real media)
    auto demo = std::make_unique<Layer>();
    demo->path = L"开场视频.mp4";
    demo->rect = {120, 80, 1280, 720};
    demo->video = true;
    g_layers.push_back(std::move(demo));
    auto demo2 = std::make_unique<Layer>();
    demo2->path = L"Logo.png";
    demo2->rect = {1420, 80, 400, 300};
    demo2->image = true;
    g_layers.push_back(std::move(demo2));
    g_selected = 0;
    Preset p;
    p.name = L"开场视频";
    g_presets.push_back(p);
    Preset p2;
    p2.name = L"主画面";
    g_presets.push_back(p2);
    g_selectedPreset = 0;
    g_playingPreset = 0;
    g_layers[0]->adj[0] = 20; g_layers[0]->adj[7] = 15;
    g_layers[0]->trimIn = 2; g_layers[0]->trimOut = 58;
    auto demo3 = std::make_unique<Layer>();
    demo3->widget = true; demo3->widgetType = 2;
    demo3->text = L"倒计时"; demo3->widgetDur = 300;
    demo3->widgetStartTick = GetTickCount64() / 1000.0;
    demo3->rect = {480, 880, 960, 120};
    g_layers.push_back(std::move(demo3));
    g_groups = {L"分组 1", L"分组 2"};
    g_status = L"原生版界面（CI 截图，演示内容）· 拖入自动输出扩展屏";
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
