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

using adou::geo::Rect;
using adou::geo::SnapResult;

static const wchar_t* kMainClass = L"AdouPlayNativeUi";
static const wchar_t* kLayerClass = L"AdouPlayNativeLayer";
static const wchar_t* kOutputClass = L"AdouPlayNativeOutput";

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
  bool start(HWND wid, const std::wstring& file, int volume, double startAt) {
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
        L" --demuxer-max-bytes=32MiB --demuxer-max-back-bytes=8MiB"
        L" --volume=" + std::to_wstring(volume);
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
struct Layer {
  std::wstring path;
  Rect rect{0, 0, 960, 540};  // canvas (stage) coordinates
  bool video = false, image = false, audio = false;
  HWND child = nullptr;       // mpv wid host (video/audio)
  std::unique_ptr<Mpv> mpv;
  std::unique_ptr<Gdiplus::Image> img;
};
struct Preset {
  std::wstring name;
  struct Item { std::wstring path; Rect rect; };
  std::vector<Item> items;
};
struct MonitorInfo { RECT rc; bool primary; };

static HWND g_main = nullptr, g_output = nullptr, g_outputChild = nullptr;
static std::vector<std::unique_ptr<Layer>> g_layers;
static std::vector<Preset> g_presets;
static int g_selected = -1, g_selectedPreset = -1, g_playingPreset = -1;
static bool g_paused = false, g_outputOn = false;
static int g_volume = 80;
static std::wstring g_status = L"拖视频/图片进画布开始";
static std::unique_ptr<Mpv> g_outputMpv;
static std::wstring g_projectPath;
static bool g_screenshotMode = false;

// stage (actual screen frame on canvas), prototype single screen
static const Rect kStage{0, 0, 1920, 1080};

static std::vector<MonitorInfo> enumMonitors() {
  std::vector<MonitorInfo> out;
  EnumDisplayMonitors(nullptr, nullptr,
      [](HMONITOR h, HDC, LPRECT, LPARAM lp) -> BOOL {
        MONITORINFO mi{};
        mi.cbSize = sizeof mi;
        if (GetMonitorInfoW(h, &mi)) {
          auto* v = (std::vector<MonitorInfo>*)lp;
          v->push_back({mi.rcMonitor,
                        (mi.dwFlags & MONITORINFOF_PRIMARY) != 0});
        }
        return TRUE;
      },
      (LPARAM)&out);
  return out;
}
static bool extendedMonitor(RECT& rc) {
  for (auto& m : enumMonitors())
    if (!m.primary) { rc = m.rc; return true; }
  return false;
}

// layout rects (client coords)
struct Layout {
  RECT top, canvas, monitor, progress, volume, presets, status;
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
  int canvasW = (int)(W * 0.60);
  L.canvas = {8, midY + 8, canvasW - 4, midY + midH - 8};
  int rx = canvasW + 4;
  int monH = (int)((W - rx - 8) * 9.0 / 16.0) + 28;
  monH = std::min(monH, midH - 110);
  L.monitor = {rx, midY + 8, W - 8, midY + 8 + monH};
  L.progress = {rx, L.monitor.bottom + 10, W - 8, L.monitor.bottom + 42};
  L.volume = {rx, L.progress.bottom + 10, W - 8, L.progress.bottom + 36};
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
static void refreshOutputMirror();

static std::unique_ptr<Layer> makeLayer(const std::wstring& path,
                                        const Rect& rect) {
  auto l = std::make_unique<Layer>();
  l->path = path;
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
  if (!l->mpv->start(l->child, l->path, g_volume, 0))
    setStatus(L"MPV 启动失败：" + fileNameOf(l->path) +
              L"（检查 mpv\\mpv.exe 是否在软件目录）");
  else if (g_paused) l->mpv->setPaused(true);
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
  refreshOutputMirror();
  InvalidateRect(g_main, nullptr, FALSE);
}
static void clearLayers() {
  for (auto& l : g_layers) {
    if (l->mpv) l->mpv->stop();
    if (l->child) DestroyWindow(l->child);
  }
  g_layers.clear();
  g_selected = -1;
}
static void loadItems(const std::vector<Preset::Item>& items) {
  clearLayers();
  for (auto& it : items) {
    auto l = makeLayer(it.path, it.rect);
    Layer* raw = l.get();
    g_layers.push_back(std::move(l));
    (void)raw;
  }
  syncLayerChildren();
  for (auto& l : g_layers) startLayerMpv(l.get());
  g_selected = g_layers.empty() ? -1 : 0;
  refreshOutputMirror();
  InvalidateRect(g_main, nullptr, FALSE);
}
static void savePreset() {
  if (g_layers.empty()) { setStatus(L"画布是空的，先拖素材进来"); return; }
  Preset p;
  p.name = stemOf(g_layers[0]->path);
  if (p.name.empty())
    p.name = L"预案 " + std::to_wstring(g_presets.size() + 1);
  for (auto& l : g_layers) p.items.push_back({l->path, l->rect});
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
  loadItems(g_presets[idx].items);
  setStatus(L"播出预案：" + g_presets[idx].name);
}
static LRESULT CALLBACK outputProc(HWND, UINT, WPARAM, LPARAM);
static void refreshOutputMirror() {
  if (!g_outputOn || !g_output) return;
  Layer* m = mainLayer();
  if (!m) return;
  if (m->video || m->audio) {
    if (!g_outputChild) {
      RECT c; GetClientRect(g_output, &c);
      g_outputChild = CreateWindowExW(0, kLayerClass, L"",
          WS_CHILD | WS_VISIBLE, 0, 0, c.right, c.bottom, g_output, nullptr,
          GetModuleHandleW(nullptr), nullptr);
    }
    if (!g_outputMpv) g_outputMpv = std::make_unique<Mpv>();
    double at = m->mpv ? m->mpv->timePos.load() : 0;
    g_outputMpv->start(g_outputChild, m->path, g_volume, at);
    if (g_paused) g_outputMpv->setPaused(true);
  }
  InvalidateRect(g_output, nullptr, FALSE);
}
static void setOutput(bool on) {
  if (on == g_outputOn) return;
  if (on) {
    RECT rc;
    if (!extendedMonitor(rc)) {
      setStatus(L"没有检测到扩展显示器，画面在回看/画布播放；接上扩展屏再打开输出");
      return;
    }
    g_output = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
        kOutputClass, L"AdouPlay 输出",
        WS_POPUP | WS_VISIBLE, rc.left, rc.top, rc.right - rc.left,
        rc.bottom - rc.top, nullptr, nullptr, GetModuleHandleW(nullptr),
        nullptr);
    g_outputOn = true;
    refreshOutputMirror();
    setStatus(L"输出已打开（扩展屏）");
  } else {
    // close output window only: display returns to desktop, no black cover
    if (g_outputMpv) g_outputMpv->stop();
    if (g_output) DestroyWindow(g_output);
    g_output = nullptr;
    g_outputChild = nullptr;
    g_outputOn = false;
    setStatus(L"输出已关闭，扩展屏回到桌面");
  }
  InvalidateRect(g_main, nullptr, FALSE);
}

// ---------- project JSON (simple, prototype) ----------
static std::string layerJson(const std::wstring& path, const Rect& r) {
  char b[256];
  std::snprintf(b, sizeof b, ",\"x\":%.0f,\"y\":%.0f,\"w\":%.0f,\"h\":%.0f}",
                r.x, r.y, r.width, r.height);
  return "{\"path\":\"" + jsonEscape(toUtf8(path)) + "\"" + b;
}
static bool saveProject(const std::wstring& file) {
  std::string s = "{\n\"app\":\"AdouPlay-native-ui\",\"version\":1,\n";
  s += "\"layers\":[\n";
  for (size_t i = 0; i < g_layers.size(); ++i) {
    if (i) s += ",\n";
    s += layerJson(g_layers[i]->path, g_layers[i]->rect);
  }
  s += "\n],\n\"presets\":[\n";
  for (size_t i = 0; i < g_presets.size(); ++i) {
    if (i) s += ",\n";
    s += "{\"preset\":\"" + jsonEscape(toUtf8(g_presets[i].name)) +
         "\",\"items\":[\n";
    for (size_t j = 0; j < g_presets[i].items.size(); ++j) {
      if (j) s += ",\n";
      s += layerJson(g_presets[i].items[j].path, g_presets[i].items[j].rect);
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
    if (pp != std::string::npos) {
      Preset pr;
      size_t a = pp + 10, b = line.find('"', a);
      pr.name = toWide(line.substr(a, b - a));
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
                             L"保存工程"};
  int x = 12;
  for (int i = 0; i < 4; ++i) {
    bs.push_back({{x, 8, x + 92, 36}, labels[i], i});
    x += 100;
  }
  bs.push_back({{L.top.right - 190, 8, L.top.right - 98, 36},
                g_outputOn ? L"关闭输出" : L"打开输出", 4});
  bs.push_back({{L.top.right - 90, 8, L.top.right - 12, 36},
                g_paused ? L"▶ 播放" : L"❚❚ 暂停", 5});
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

static void paintMain(HWND hwnd, HDC dc) {
  Layout L = layoutOf(hwnd);
  RECT client; GetClientRect(hwnd, &client);
  fillRect(dc, client, kBg);
  // top bar
  fillRect(dc, L.top, kPanel);
  for (auto& b : topButtons(L)) {
    bool outBtn = b.id == 4;
    fillRect(dc, b.rc, outBtn && g_outputOn ? RGB(30, 90, 55) : RGB(58, 58, 64));
    frameRect(dc, b.rc, outBtn ? kOrange : kFrame, 1);
    drawText(dc, b.label, b.rc, outBtn ? kOrange : kText, 14,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE, outBtn);
  }
  drawText(dc, L"AdouPlay 原生原型", {420, 8, 640, 36}, kMuted, 14);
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
    if (l->image && l->img) {
      Gdiplus::Graphics g(dc);
      g.DrawImage(l->img.get(), (INT)r.left, (INT)r.top,
                  (INT)(r.right - r.left), (INT)(r.bottom - r.top));
    } else if (!l->child) {
      fillRect(dc, r, RGB(52, 52, 60));
      drawText(dc, fileNameOf(l->path),
               {r.left + 8, r.top + 8, r.right - 8, r.top + 34}, kText, 14);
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
  drawText(dc, g_outputOn ? L"回看 ● 播出中" : L"回看 ○ 未输出", monTitle,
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
  // presets
  fillRect(dc, L.presets, kPanel);
  drawText(dc, L"预案", {L.presets.left + 12, L.presets.top + 2,
                          L.presets.left + 80, L.presets.top + 22}, kText, 14,
           DT_LEFT | DT_VCENTER | DT_SINGLELINE, true);
  for (size_t i = 0; i < g_presets.size(); ++i) {
    RECT r = presetSlotRect(L, (int)i);
    if (r.left > L.presets.right) break;
    fillRect(dc, r, RGB(38, 38, 42));
    bool sel = (int)i == g_selectedPreset;
    bool playing = (int)i == g_playingPreset;
    frameRect(dc, r, playing ? kGreen : sel ? kOrange : kFrame,
              (sel || playing) ? 3 : 1);
    drawText(dc, std::to_wstring(i + 1) + L"  " + g_presets[i].name,
             {r.left + 8, r.bottom - 28, r.right - 40, r.bottom - 4}, kText,
             13);
    // play badge bottom-right above name row area
    RECT badge{r.right - 34, r.bottom - 62, r.right - 6, r.bottom - 34};
    fillRect(dc, badge, RGB(20, 20, 22));
    frameRect(dc, badge, kOrange, 1);
    drawText(dc, L"▶", badge, kOrange, 15,
             DT_CENTER | DT_VCENTER | DT_SINGLELINE);
  }
  RECT plus = presetSlotRect(L, (int)g_presets.size());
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
static void togglePause() {
  g_paused = !g_paused;
  for (auto& l : g_layers) if (l->mpv) l->mpv->setPaused(g_paused);
  if (g_outputMpv) g_outputMpv->setPaused(g_paused);
  setStatus(g_paused ? L"已暂停" : L"播放中");
}
static void applyVolume(int v) {
  g_volume = std::max(0, std::min(100, v));
  for (auto& l : g_layers) if (l->mpv) l->mpv->setVolume(g_volume);
  if (g_outputMpv) g_outputMpv->setVolume(g_volume);
  InvalidateRect(g_main, nullptr, FALSE);
}
static void seekMain(double frac) {
  Layer* m = mainLayer();
  if (!m || !m->mpv) return;
  double dur = m->mpv->duration;
  if (dur <= 0) return;
  double t = dur * std::max(0.0, std::min(1.0, frac));
  m->mpv->seek(t);
  if (g_outputMpv) g_outputMpv->seek(t);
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
          g_projectPath = f;
          setStatus(L"已保存工程：" + fileNameOf(f));
        } else setStatus(L"工程保存失败");
      }
      break;
    }
    case 4: setOutput(!g_outputOn); break;
    case 5: togglePause(); break;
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
  if (g_drag.mode == "volume") {
    RECT bar{L.volume.left + 48, L.volume.top, L.volume.right - 52,
             L.volume.bottom};
    double frac = (double)(pt.x - bar.left) / std::max(1L, bar.right - bar.left);
    applyVolume((int)std::round(frac * 100));
    return;
  }
  if (g_drag.layer < 0 || g_drag.layer >= (int)g_layers.size()) return;
  double dx = (pt.x - g_drag.startPt.x) / L.scale;
  double dy = (pt.y - g_drag.startPt.y) / L.scale;
  Rect r = adou::geo::dragLayerRect(g_drag.orig, g_drag.mode, dx, dy);
  std::vector<Rect> others;
  for (size_t i = 0; i < g_layers.size(); ++i)
    if ((int)i != g_drag.layer) others.push_back(g_layers[i]->rect);
  g_snap = adou::geo::snapLayerRect(r, g_drag.mode, others, {kStage}, 12);
  g_layers[g_drag.layer]->rect = g_snap.rect;
  syncLayerChildren();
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
static void mainMouseDown(POINT pt, bool dbl) {
  Layout L = layoutOf(g_main);
  for (auto& b : topButtons(L))
    if (pointIn(b.rc, pt)) { if (!dbl) onButton(b.id); return; }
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
  // presets: single click selects only, double click / play badge plays
  for (size_t i = 0; i < g_presets.size(); ++i) {
    RECT r = presetSlotRect(L, (int)i);
    if (!pointIn(r, pt)) continue;
    RECT badge{r.right - 34, r.bottom - 62, r.right - 6, r.bottom - 34};
    if (dbl || pointIn(badge, pt)) playPreset((int)i);
    else {
      g_selectedPreset = (int)i;
      setStatus(L"已选中预案：" + g_presets[i].name +
                L"（双击或点播放键播出）");
      InvalidateRect(g_main, nullptr, FALSE);
    }
    return;
  }
  RECT plus = presetSlotRect(L, (int)g_presets.size());
  if (pointIn(plus, pt)) { if (!dbl) savePreset(); return; }
  // layers topmost first
  for (int i = (int)g_layers.size() - 1; i >= 0; --i) {
    std::string mode = hitLayer(L, i, pt);
    if (!mode.empty()) {
      g_selected = i;
      if (!dbl) beginDrag(i, mode, pt);
      InvalidateRect(g_main, nullptr, FALSE);
      return;
    }
  }
  if (pointIn(L.canvas, pt)) {
    g_selected = -1;
    InvalidateRect(g_main, nullptr, FALSE);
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
static LRESULT CALLBACK outputProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_PAINT: {
      PAINTSTRUCT ps;
      HDC dc = BeginPaint(hwnd, &ps);
      RECT c; GetClientRect(hwnd, &c);
      fillRect(dc, c, RGB(0, 0, 0));
      Layer* m = mainLayer();
      if (m && m->image && m->img) {
        Gdiplus::Graphics g(dc);
        g.DrawImage(m->img.get(), 0, 0, (INT)c.right, (INT)c.bottom);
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
      InvalidateRect(hwnd, nullptr, FALSE);  // progress refresh
      return 0;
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
    case WM_MOUSEWHEEL: {
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      ScreenToClient(hwnd, &pt);
      Layout L = layoutOf(hwnd);
      if (pointIn(L.volume, pt)) {
        int delta = GET_WHEEL_DELTA_WPARAM(wp) > 0 ? 5 : -5;
        applyVolume(g_volume + delta);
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
      if (wp == VK_SPACE) { togglePause(); return 0; }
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
    case WM_DESTROY:
      if (g_outputOn) setOutput(false);
      clearLayers();
      PostQuitMessage(0);
      return 0;
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}

// ---------- selftest ----------
// Log to selftest.log in the current directory (and stdout). The old
// AttachConsole+CONOUT$ approach bypassed CI's stdout redirect, so a
// hung selftest left no log at all. Every stage logs before it runs,
// so the last line in the file shows exactly where it stopped.
static FILE* g_selftestLog = nullptr;
static void logLine(const std::string& s) {
  std::printf("%s\n", s.c_str());
  // Temporary CI diagnostic: workflow-command annotations are readable
  // via the public API, step logs are not (GitHub caps them at 10 per
  // step, so only stage/failure lines). Remove once selftest passes.
  if (s.rfind("stage:", 0) == 0 || s.find("WATCHDOG") != std::string::npos ||
      s.find("FAIL") != std::string::npos ||
      s.find("SELFTEST") != std::string::npos)
    std::printf("::warning title=selftest::%s\n", s.c_str());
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
  SetProcessDPIAware();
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
    g_status = L"原型界面（CI 截图，演示内容）";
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
