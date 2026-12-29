// AdouPlay native shell host (Windows only).
//
// Small native shell replacing the Electron shell (~290MB) while
// keeping the UI and operation identical: the existing renderer
// (renderer/index.html + app.js/logic.js/render.js, output.html +
// output.js) runs unchanged in WebView2 (system runtime), and
// bridge/playout-bridge.js exposes the exact window.playout surface
// preload.js exposes today. This host ports main.js + mpv-core.js:
//   - control window (frameless, top bar drag via bridge) +
//     one fullscreen output window per bound display, skip taskbar
//   - display enumeration / hot-plug, identify-displays (~4s)
//   - program-state forwarding; output only stops its browser-core
//     video for mpv layers confirmed to show a real frame
//     (per-slice health), otherwise browser core keeps playing —
//     never a black screen waiting for mpv
//   - mpv.exe sidecar per output video slice (--wid child window,
//     D3D11 hw decode, JSON IPC named pipe): health gate with
//     4s fallback + 30s cooldown + profile retry, master-clock
//     calibration, grab-frame shared preview, EOF/end actions,
//     diagnostic logs. Placements are computed by the renderer's
//     own PlayoutLogic.mpvPlacements in the bridge and handed over
//     as state._hostPlacements, so placement math is not forked.
//   - file dialogs, project save/open (atomic write + read-back
//     validate), project packaging, relink scan, backups rotation,
//     log export, missing-media check, show-in-folder
//   - PDF page count here; PPTX slide model parsed in the bridge
//     (same code as main.js parsePptx); old .ppt via LibreOffice
//   - native drag-drop of files (IDropTarget, CF_HDROP) pushing
//     real paths to the renderer; internal HTML5 drags forwarded
//     to WebView2's own drop target untouched
//   - single instance + .adouplay/.json association, close flow
//     (unsaved prompt lives in the renderer, host only asks)
//
// Known gaps vs Electron build (see README): settings/layout in
// localStorage do not migrate from the Electron userData; native
// texture core is not packaged (it was hidden anyway); WebView2
// runtime must exist (Win11 built in, most Win10; installer
// bootstrapper is packaging-stage work).
#if defined(_WIN32) && defined(ADOU_HAVE_WEBVIEW2)
#define NOMINMAX
// Do NOT define WIN32_LEAN_AND_MEAN here: it strips the RPC/COM
// headers that define MIDL_INTERFACE etc., and WebView2.h then
// fails with C2146 on every ICoreWebView2* interface (CI #1).
#include <windows.h>
#include <windowsx.h>
#include <rpc.h>
#include <rpcndr.h>
#include <objbase.h>
#include <unknwn.h>
#include <WebView2.h>
// WebView2EnvironmentOptions.h intentionally not included:
// nullptr options + env-var browser arguments (see
// createEnvironment), no COM options object to fail QI.
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <shlwapi.h>
#include <shellscalingapi.h>
#include <wrl.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "host_logic.hpp"
#include "json.hpp"
#include "mpv_ipc.hpp"

namespace fs = std::filesystem;
using adou::json::Value;
using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;

namespace {

constexpr UINT WM_APP_MPV_LINE = WM_APP + 1;
constexpr UINT WM_APP_ASYNC_REPLY = WM_APP + 2;
const wchar_t* kControlClass = L"AdouPlayNativeShell";
const wchar_t* kOutputClass = L"AdouPlayNativeOutput";
const wchar_t* kMpvChildClass = L"AdouPlayMpvChild";

/* ---------------- small utilities ---------------- */

std::wstring widen(const std::string& s) {
  if (s.empty()) return L"";
  int n = MultiByteToWideChar(CP_UTF8, 0, s.data(),
                              static_cast<int>(s.size()), nullptr, 0);
  std::wstring out(static_cast<size_t>(n), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()),
                      out.data(), n);
  return out;
}
std::string narrow(const std::wstring& s) {
  if (s.empty()) return "";
  int n = WideCharToMultiByte(CP_UTF8, 0, s.data(),
                              static_cast<int>(s.size()), nullptr, 0,
                              nullptr, nullptr);
  std::string out(static_cast<size_t>(n), '\0');
  WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()),
                      out.data(), n, nullptr, nullptr);
  return out;
}
double nowMs() {
  return static_cast<double>(
      std::chrono::duration_cast<std::chrono::milliseconds>(
          std::chrono::system_clock::now().time_since_epoch())
          .count());
}
std::string lowerExt(const std::wstring& p) {
  size_t dot = p.find_last_of(L'.');
  size_t slash = p.find_last_of(L"\\/");
  if (dot == std::wstring::npos ||
      (slash != std::wstring::npos && dot < slash))
    return "";
  std::string e = narrow(p.substr(dot));
  for (char& c : e) c = static_cast<char>(tolower((unsigned char)c));
  return e;
}
bool readFileBytes(const std::wstring& path, std::string& out) {
  std::ifstream f(fs::path(path), std::ios::binary);
  if (!f) return false;
  out.assign(std::istreambuf_iterator<char>(f),
             std::istreambuf_iterator<char>());
  return f.good() || f.eof();
}
bool writeFileBytes(const std::wstring& path, const std::string& data) {
  std::ofstream f(fs::path(path), std::ios::binary | std::ios::trunc);
  if (!f) return false;
  f.write(data.data(), static_cast<std::streamsize>(data.size()));
  f.flush();
  return f.good();
}
std::string base64Encode(const std::string& in) {
  static const char* t =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve((in.size() + 2) / 3 * 4);
  size_t i = 0;
  while (i + 3 <= in.size()) {
    unsigned v = (unsigned char)in[i] << 16 |
                 (unsigned char)in[i + 1] << 8 | (unsigned char)in[i + 2];
    out += t[(v >> 18) & 63]; out += t[(v >> 12) & 63];
    out += t[(v >> 6) & 63]; out += t[v & 63];
    i += 3;
  }
  size_t rem = in.size() - i;
  if (rem == 1) {
    unsigned v = (unsigned char)in[i] << 16;
    out += t[(v >> 18) & 63]; out += t[(v >> 12) & 63]; out += "==";
  } else if (rem == 2) {
    unsigned v = (unsigned char)in[i] << 16 | (unsigned char)in[i + 1] << 8;
    out += t[(v >> 18) & 63]; out += t[(v >> 12) & 63];
    out += t[(v >> 6) & 63]; out += '=';
  }
  return out;
}
std::wstring exeDir() {
  wchar_t buf[MAX_PATH * 2];
  DWORD n = GetModuleFileNameW(nullptr, buf, MAX_PATH * 2);
  fs::path p(std::wstring(buf, n));
  return p.parent_path().wstring();
}
std::wstring joinPath(const std::wstring& a, const std::wstring& b) {
  return (fs::path(a) / fs::path(b)).wstring();
}
bool fileExists(const std::wstring& p) {
  std::error_code ec;
  return fs::is_regular_file(fs::path(p), ec);
}

/* ---------------- startup log ----------------
   Every startup step and failure goes to startup.log next to the
   exe (fallback %APPDATA%\AdouPlay\logs\startup.log when the exe
   folder is not writable), so a failed launch on a real machine
   leaves evidence instead of just a popup. */
std::wstring g_startupLogPath;
std::string hrStr(HRESULT hr) {
  char buf[16];
  snprintf(buf, sizeof(buf), "0x%08lX",
           static_cast<unsigned long>(hr));
  return buf;
}
void startupLog(const std::string& line) {
  if (g_startupLogPath.empty()) return;
  HANDLE f = CreateFileW(g_startupLogPath.c_str(), FILE_APPEND_DATA,
                         FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                         OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (f == INVALID_HANDLE_VALUE) return;
  SYSTEMTIME st{};
  GetLocalTime(&st);
  char ts[32];
  snprintf(ts, sizeof(ts), "%04d-%02d-%02d %02d:%02d:%02d ", st.wYear,
           st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond);
  std::string body = ts + line + "\n";
  DWORD written = 0;
  WriteFile(f, body.data(), static_cast<DWORD>(body.size()), &written,
            nullptr);
  CloseHandle(f);
}
bool startupLogWritable(const std::wstring& path) {
  HANDLE f = CreateFileW(path.c_str(), FILE_APPEND_DATA,
                         FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                         OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (f == INVALID_HANDLE_VALUE) return false;
  CloseHandle(f);
  return true;
}
void startupLogInit(const std::wstring& exeDirPath) {
  std::wstring beside = joinPath(exeDirPath, L"startup.log");
  std::error_code ec;
  auto size = fs::file_size(fs::path(beside), ec);
  if (!ec && size > 1024ull * 1024) {
    fs::remove(fs::path(beside + L".1"), ec);
    fs::rename(fs::path(beside), fs::path(beside + L".1"), ec);
  }
  if (startupLogWritable(beside)) {
    g_startupLogPath = beside;
    return;
  }
  PWSTR roaming = nullptr;
  std::wstring dir;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_RoamingAppData, 0,
                                     nullptr, &roaming)) &&
      roaming) {
    dir = joinPath(joinPath(roaming, L"AdouPlay"), L"logs");
    CoTaskMemFree(roaming);
  }
  if (!dir.empty()) {
    fs::create_directories(fs::path(dir), ec);
    std::wstring fallback = joinPath(dir, L"startup.log");
    if (startupLogWritable(fallback)) g_startupLogPath = fallback;
  }
}
// Log + Chinese popup naming the exact failure and the log path.
// Never exit silently on a startup failure.
void startupFail(const std::wstring& message) {
  startupLog("FAIL " + narrow(message));
  std::wstring full = message;
  if (!g_startupLogPath.empty())
    full += L"\n\n启动日志：" + g_startupLogPath +
            L"\n把这个文件发给开发者就能定位。";
  MessageBoxW(nullptr, full.c_str(), L"AdouPlay 打开失败",
              MB_OK | MB_ICONERROR);
}
double fileMtimeMs(const std::wstring& p) {
  WIN32_FILE_ATTRIBUTE_DATA d{};
  if (!GetFileAttributesExW(p.c_str(), GetFileExInfoStandard, &d))
    return 0;
  ULARGE_INTEGER u;
  u.LowPart = d.ftLastWriteTime.dwLowDateTime;
  u.HighPart = d.ftLastWriteTime.dwHighDateTime;
  // FILETIME epoch 1601 -> unix ms
  return static_cast<double>(u.QuadPart / 10000ULL - 11644473600000ULL);
}
std::tm localNow() {
  std::time_t t = std::time(nullptr);
  std::tm tm{};
  localtime_s(&tm, &t);
  return tm;
}
std::string quoteArg(const std::wstring& a) {
  // CreateProcess command-line quoting (paths with spaces/quotes).
  std::wstring out = L"\"";
  int backslashes = 0;
  for (wchar_t c : a) {
    if (c == L'\\') { ++backslashes; continue; }
    if (c == L'"') {
      out.append(static_cast<size_t>(backslashes) * 2 + 1, L'\\');
      out += L'"';
    } else {
      out.append(static_cast<size_t>(backslashes), L'\\');
      out += c;
    }
    backslashes = 0;
  }
  out.append(static_cast<size_t>(backslashes) * 2, L'\\');
  out += L'"';
  return narrow(out);
}
std::wstring quoteArgW(const std::wstring& a) {
  return widen(quoteArg(a));
}

/* Atomic write: unique tmp + read-back compare (+ project validate)
   + rename. A bad write never clobbers the original project. */
std::atomic<unsigned long long> g_tmpCounter{0};
bool atomicWriteText(const std::wstring& path, const std::string& body,
                     bool validateProject, std::string& err,
                     int* scenesOut = nullptr, int* mediaOut = nullptr) {
  if (validateProject) {
    int sc = 0, md = 0;
    if (!adou::host::validateProjectJson(body, err, sc, md)) return false;
    if (scenesOut) *scenesOut = sc;
    if (mediaOut) *mediaOut = md;
  }
  std::wstring tmp = path + L".tmp-" +
                     std::to_wstring(GetCurrentProcessId()) + L"-" +
                     std::to_wstring(static_cast<long long>(nowMs())) +
                     L"-" + std::to_wstring(++g_tmpCounter);
  auto cleanup = [&]() {
    std::error_code ec;
    fs::remove(fs::path(tmp), ec);
  };
  if (!writeFileBytes(tmp, body)) {
    err = "写入临时文件失败（原文件未动）";
    cleanup();
    return false;
  }
  std::string back;
  if (!readFileBytes(tmp, back) || back != body) {
    err = "写入校验不一致，已取消保存（原文件未动）";
    cleanup();
    return false;
  }
  if (validateProject) {
    int sc = 0, md = 0;
    if (!adou::host::validateProjectJson(back, err, sc, md)) {
      cleanup();
      return false;
    }
  }
  if (!MoveFileExW(tmp.c_str(), path.c_str(),
                   MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
    err = "保存失败：无法替换原文件（原文件未动）";
    cleanup();
    return false;
  }
  return true;
}

/* ---------------- global state ---------------- */

HINSTANCE g_inst = nullptr;
HWND g_control = nullptr;
ComPtr<ICoreWebView2Environment> g_env;
std::wstring g_exeDir, g_appRoot, g_userData;
std::string g_bridgeScript;    // utf8 file bytes, widened at injection
std::string g_pendingProject;  // utf8 path
bool g_allowClose = false, g_controlReady = false;
bool g_closePending = false, g_controlFailed = false;

struct Win {
  HWND hwnd = nullptr;
  bool control = false;
  std::string displayId;
  ComPtr<ICoreWebView2Controller> controller;
  ComPtr<ICoreWebView2> webview;
  bool ready = false;
  bool intentionalClose = false;
  EventRegistrationToken msgToken{}, navToken{}, failToken{};
  // Keep every WebView2 callback object alive for the window's
  // lifetime; do not rely on the callee AddRef-ing a temporary.
  ComPtr<IUnknown> controllerHandler, msgHandler, navHandler,
      failHandler, scriptHandler;
};
std::map<HWND, std::unique_ptr<Win>> g_wins;
std::map<std::string, HWND> g_outputs;  // displayId -> hwnd

struct Display {
  std::string id, label;
  RECT phys{};                 // physical pixels
  int lx = 0, ly = 0, lw = 0, lh = 0;      // logical bounds
  int wx = 0, wy = 0, ww = 0, wh = 0;      // logical work area
  double scale = 1;
  int rotation = 0;
  bool primary = false;
  bool fake = false;
};
std::vector<Display> g_displays;

Value g_lastState;
bool g_hasState = false;
std::set<std::string> g_desiredOutputs;
double g_identifyUntil = 0;
int g_lastBlackout = -1;
bool g_hasEpoch = false;
double g_lastEpoch = 0;

ComPtr<IUnknown> g_envHandler;
std::wstring g_webViewData;
bool g_envRetriedAltData = false;
bool createEnvironment();

Win* winOf(HWND hwnd) {
  auto it = g_wins.find(hwnd);
  return it == g_wins.end() ? nullptr : it->second.get();
}
Win* controlWin() { return g_control ? winOf(g_control) : nullptr; }
const Display* displayById(const std::string& id) {
  for (auto& d : g_displays)
    if (d.id == id) return &d;
  return nullptr;
}

void postToPage(Win* w, const std::string& jsonText) {
  if (!w || !w->webview) return;
  // Bridge listens for a JSON string (same as preload IPC payloads).
  w->webview->PostWebMessageAsString(widen(jsonText).c_str());
}
void sendEvent(Win* w, const std::string& event, Value args) {
  Value msg = Value::object();
  msg.set("event", Value(event));
  msg.set("args", std::move(args));
  postToPage(w, adou::json::dump(msg));
}
void sendEvent1(Win* w, const std::string& event, Value arg) {
  Value args = Value::array();
  args.push(std::move(arg));
  sendEvent(w, event, std::move(args));
}
void replyInvoke(Win* w, double id, bool ok, Value result,
                 const std::string& error = "") {
  Value msg = Value::object();
  msg.set("id", Value(id));
  msg.set("ok", Value(ok));
  if (ok) msg.set("result", std::move(result));
  else msg.set("error", Value(error.empty() ? "host error" : error));
  postToPage(w, adou::json::dump(msg));
}

void diagLog(const std::string& line);  // defined with mpv manager
void reconcileOutputs();
void sendProgramToOutputs();
void syncMpv();
void pushMpvStatus();
Value mpvStatusPayload();
void stopAllMpv();
void broadcastDisplays();
void deliverProjectFile(const std::string& utf8Path);
void createWebView(Win* w);

/* ---------------- displays ---------------- */

std::string displayIdFor(const std::wstring& deviceName,
                         const std::wstring& deviceId) {
  // Stable numeric id (renderer binds displayPorts by this id).
  std::string s = narrow(deviceName) + "|" + narrow(deviceId);
  unsigned h = 2166136261u;
  for (unsigned char c : s) { h ^= c; h *= 16777619u; }
  return std::to_string(h % 900000000u + 100000000u);
}

std::vector<Display> enumerateDisplays() {
  std::vector<Display> out;
  struct Ctx { std::vector<Display>* v; };
  Ctx ctx{&out};
  EnumDisplayMonitors(
      nullptr, nullptr,
      [](HMONITOR mon, HDC, LPRECT, LPARAM lp) -> BOOL {
        auto* ctx = reinterpret_cast<Ctx*>(lp);
        MONITORINFOEXW mi{};
        mi.cbSize = sizeof(mi);
        if (!GetMonitorInfoW(mon, &mi)) return TRUE;
        Display d;
        d.phys = mi.rcMonitor;
        d.primary = (mi.dwFlags & MONITORINFOF_PRIMARY) != 0;
        UINT dpiX = 96, dpiY = 96;
        if (SUCCEEDED(GetDpiForMonitor(mon, MDT_EFFECTIVE_DPI, &dpiX,
                                       &dpiY)) &&
            dpiX > 0)
          d.scale = dpiX / 96.0;
        auto logical = [&](RECT r, int& x, int& y, int& w, int& h) {
          x = static_cast<int>(std::lround(r.left / d.scale));
          y = static_cast<int>(std::lround(r.top / d.scale));
          w = static_cast<int>(
              std::lround((r.right - r.left) / d.scale));
          h = static_cast<int>(
              std::lround((r.bottom - r.top) / d.scale));
        };
        logical(mi.rcMonitor, d.lx, d.ly, d.lw, d.lh);
        logical(mi.rcWork, d.wx, d.wy, d.ww, d.wh);
        DISPLAY_DEVICEW dd{};
        dd.cb = sizeof(dd);
        std::wstring devId, label;
        if (EnumDisplayDevicesW(mi.szDevice, 0, &dd, 0)) {
          devId = dd.DeviceID;
          label = dd.DeviceString;
        }
        d.id = displayIdFor(mi.szDevice, devId);
        d.label = narrow(label);
        DEVMODEW dm{};
        dm.dmSize = sizeof(dm);
        if (EnumDisplaySettingsW(mi.szDevice, ENUM_CURRENT_SETTINGS,
                                 &dm))
          d.rotation = static_cast<int>(dm.dmDisplayOrientation) * 90;
        ctx->v->push_back(d);
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&ctx));
  // Smoke-test hook parity: ADOUPLAY_FAKE_DISPLAYS=2 appends fake
  // extended displays (headless CI has no real extended screen).
  wchar_t buf[16] = {};
  DWORD n = GetEnvironmentVariableW(L"ADOUPLAY_FAKE_DISPLAYS", buf, 16);
  int fake = n ? _wtoi(buf) : 0;
  fake = std::max(0, std::min(4, fake));
  for (int i = 0; i < fake; ++i) {
    Display d;
    d.id = std::to_string(900001 + i);
    d.label = "FakeExt" + std::to_string(i + 1);
    d.phys = {1920 * (i + 1), 0, 1920 * (i + 2), 1080};
    d.lx = 1920 * (i + 1); d.ly = 0; d.lw = 1920; d.lh = 1080;
    d.wx = d.lx; d.wy = 0; d.ww = 1920; d.wh = 1080;
    d.fake = true;
    out.push_back(d);
  }
  return out;
}

Value serializeDisplays() {
  Value arr = Value::array();
  for (auto& d : g_displays) {
    Value o = Value::object();
    o.set("id", Value(d.id));
    o.set("label", Value(d.label));
    Value b = Value::object();
    b.set("x", Value(d.lx)); b.set("y", Value(d.ly));
    b.set("width", Value(d.lw)); b.set("height", Value(d.lh));
    o.set("bounds", b);
    Value sz = Value::object();
    sz.set("width", Value(d.lw)); sz.set("height", Value(d.lh));
    o.set("size", sz);
    Value wa = Value::object();
    wa.set("x", Value(d.wx)); wa.set("y", Value(d.wy));
    wa.set("width", Value(d.ww)); wa.set("height", Value(d.wh));
    o.set("workArea", wa);
    o.set("scaleFactor", Value(d.scale));
    o.set("rotation", Value(d.rotation));
    o.set("internal", Value(false));
    o.set("primary", Value(d.primary));
    o.set("physicalWidth",
          Value(static_cast<int>(d.phys.right - d.phys.left)));
    o.set("physicalHeight",
          Value(static_cast<int>(d.phys.bottom - d.phys.top)));
    arr.push(std::move(o));
  }
  return arr;
}

/* ---------------- file dialogs (IFileDialog) ---------------- */

struct FilterSpec {
  std::wstring name, pattern;
};
bool showOpenDialog(bool multi, bool folder, const std::wstring& title,
                    const std::vector<FilterSpec>& filters,
                    std::vector<std::wstring>& out) {
  ComPtr<IFileOpenDialog> dlg;
  if (FAILED(CoCreateInstance(CLSID_FileOpenDialog, nullptr,
                              CLSCTX_INPROC_SERVER,
                              IID_PPV_ARGS(&dlg))))
    return false;
  DWORD opts = 0;
  dlg->GetOptions(reinterpret_cast<FILEOPENDIALOGOPTIONS*>(&opts));
  opts |= FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST;
  if (folder) opts |= FOS_PICKFOLDERS;
  else opts |= FOS_FILEMUSTEXIST;
  if (multi) opts |= FOS_ALLOWMULTISELECT;
  dlg->SetOptions(static_cast<FILEOPENDIALOGOPTIONS>(opts));
  if (!title.empty()) dlg->SetTitle(title.c_str());
  std::vector<COMDLG_FILTERSPEC> specs;
  for (auto& f : filters)
    specs.push_back({f.name.c_str(), f.pattern.c_str()});
  if (!specs.empty())
    dlg->SetFileTypes(static_cast<UINT>(specs.size()), specs.data());
  if (FAILED(dlg->Show(g_control))) return false;
  ComPtr<IShellItemArray> items;
  if (FAILED(dlg->GetResults(&items))) return false;
  DWORD count = 0;
  items->GetCount(&count);
  for (DWORD i = 0; i < count; ++i) {
    ComPtr<IShellItem> item;
    if (FAILED(items->GetItemAt(i, &item))) continue;
    LPWSTR p = nullptr;
    if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &p)) && p) {
      out.push_back(p);
      CoTaskMemFree(p);
    }
  }
  return !out.empty();
}
bool showSaveDialog(const std::wstring& title,
                    const std::wstring& defaultName,
                    const std::vector<FilterSpec>& filters,
                    const std::wstring& defaultExt,
                    std::wstring& out) {
  ComPtr<IFileSaveDialog> dlg;
  if (FAILED(CoCreateInstance(CLSID_FileSaveDialog, nullptr,
                              CLSCTX_INPROC_SERVER,
                              IID_PPV_ARGS(&dlg))))
    return false;
  DWORD opts = 0;
  dlg->GetOptions(reinterpret_cast<FILEOPENDIALOGOPTIONS*>(&opts));
  dlg->SetOptions(static_cast<FILEOPENDIALOGOPTIONS>(
      opts | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST |
      FOS_OVERWRITEPROMPT));
  if (!title.empty()) dlg->SetTitle(title.c_str());
  if (!defaultName.empty()) dlg->SetFileName(defaultName.c_str());
  if (!defaultExt.empty()) dlg->SetDefaultExtension(defaultExt.c_str());
  std::vector<COMDLG_FILTERSPEC> specs;
  for (auto& f : filters)
    specs.push_back({f.name.c_str(), f.pattern.c_str()});
  if (!specs.empty())
    dlg->SetFileTypes(static_cast<UINT>(specs.size()), specs.data());
  if (FAILED(dlg->Show(g_control))) return false;
  ComPtr<IShellItem> item;
  if (FAILED(dlg->GetResult(&item))) return false;
  LPWSTR p = nullptr;
  if (FAILED(item->GetDisplayName(SIGDN_FILESYSPATH, &p)) || !p)
    return false;
  out = p;
  CoTaskMemFree(p);
  return true;
}

const std::vector<std::string>& mediaExtensions() {
  static const std::vector<std::string> exts = {
      "mp4", "webm", "mov", "mkv", "avi", "m4v",
      "mp3", "wav", "m4a", "aac", "ogg", "oga", "flac", "opus",
      "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg",
      "pdf", "ppt", "pptx"};
  return exts;
}
std::wstring mediaFilterPattern() {
  std::wstring pat;
  for (auto& e : mediaExtensions()) {
    if (!pat.empty()) pat += L";";
    pat += L"*." + widen(e);
  }
  return pat;
}
Value pathsToValue(const std::vector<std::wstring>& paths) {
  Value arr = Value::array();
  for (auto& p : paths) arr.push(Value(narrow(p)));
  return arr;
}
std::wstring backupDir() { return joinPath(g_userData, L"project-backups"); }

/* ---------------- invoke method implementations ----------------
   Each returns the result Value (bridge resolves with it). Sender
   role was already validated by dispatch(). */

Value doImportMedia() {
  std::vector<std::wstring> paths;
  showOpenDialog(true, false, L"导入素材（视频 / 音乐 / 图片 / PDF / PPT）",
                 {{L"视频 / 音乐 / 图片 / PDF / PPT", mediaFilterPattern()},
                  {L"全部文件", L"*.*"}},
                 paths);
  return pathsToValue(paths);
}

Value doReadAudioFile(const std::string& utf8Path) {
  std::wstring p = widen(utf8Path);
  std::string ext = lowerExt(p);
  static const std::set<std::string> ok = {".mp3", ".wav", ".m4a",
      ".aac", ".ogg", ".oga", ".flac", ".opus"};
  if (!ok.count(ext)) return Value();
  std::error_code ec;
  auto size = fs::file_size(fs::path(p), ec);
  if (ec || size > 200ull * 1024 * 1024) return Value();
  std::string bytes;
  if (!readFileBytes(p, bytes)) return Value();
  return Value(base64Encode(bytes));  // bridge -> Uint8Array
}

Value docError(const std::string& msg) {
  Value o = Value::object();
  o.set("error", Value(msg));
  return o;
}

// Old .ppt: LibreOffice converts to PDF (async, reply deferred).
struct AsyncReply {
  HWND hwnd;
  double id;
  Value result;
};
void postAsyncReply(HWND hwnd, double id, Value result) {
  auto* r = new AsyncReply{hwnd, id, std::move(result)};
  if (!PostMessageW(g_control, WM_APP_ASYNC_REPLY, 0,
                    reinterpret_cast<LPARAM>(r)))
    delete r;
}
Value doReadDocRaw(Win* sender, double invokeId,
                   const std::string& utf8Path, bool& deferred) {
  deferred = false;
  std::wstring p = widen(utf8Path);
  std::string ext = lowerExt(p);
  if (ext != ".pdf" && ext != ".ppt" && ext != ".pptx")
    return docError("不是 PDF/PPT 文件");
  std::error_code ec;
  auto size = fs::file_size(fs::path(p), ec);
  if (ec || size > 300ull * 1024 * 1024)
    return docError("文件太大或不存在");
  double mtime = fileMtimeMs(p);
  if (ext == ".pdf") {
    std::string bytes;
    if (!readFileBytes(p, bytes))
      return docError("文档读取失败：读不到文件");
    Value o = Value::object();
    o.set("kind", Value("pdf"));
    o.set("pageCount", Value(adou::host::pdfPageCount(bytes)));
    o.set("mtimeMs", Value(mtime));
    o.set("size", Value(static_cast<double>(size)));
    return o;
  }
  if (ext == ".pptx") {
    std::string bytes;
    if (!readFileBytes(p, bytes))
      return docError("文档读取失败：读不到文件");
    Value o = Value::object();
    o.set("kind", Value("pptx"));
    o.set("base64", Value(base64Encode(bytes)));
    o.set("mtimeMs", Value(mtime));
    o.set("size", Value(static_cast<double>(size)));
    return o;
  }
  // .ppt binary: soffice -> pdf in userData/doc-cache
  deferred = true;
  HWND hwnd = sender->hwnd;
  std::thread([hwnd, invokeId, p, mtime, size]() {
    std::wstring outDir = joinPath(g_userData, L"doc-cache");
    std::error_code ec2;
    fs::create_directories(fs::path(outDir), ec2);
    std::wstring base = fs::path(p).stem().wstring();
    std::wstring pdfPath = joinPath(
        outDir, base + L"-" +
                    std::to_wstring(static_cast<long long>(mtime)) +
                    L".pdf");
    auto fail = [&]() {
      postAsyncReply(hwnd, invokeId,
                     docError("旧版 .ppt 打不开：请另存为 .pptx 或 PDF 再拖进来"));
    };
    wchar_t soffice[MAX_PATH] = {};
    DWORD found = SearchPathW(nullptr, L"soffice.exe", nullptr, MAX_PATH,
                              soffice, nullptr);
    std::wstring exe = found ? std::wstring(soffice) : L"";
    if (exe.empty()) {
      for (const wchar_t* cand :
           {L"C:\\Program Files\\LibreOffice\\program\\soffice.exe",
            L"C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe"})
        if (fileExists(cand)) { exe = cand; break; }
    }
    if (exe.empty()) { fail(); return; }
    std::wstring cmd = quoteArgW(exe) +
                       L" --headless --convert-to pdf --outdir " +
                       quoteArgW(outDir) + L" " + quoteArgW(p);
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    PROCESS_INFORMATION pi{};
    std::vector<wchar_t> cmdBuf(cmd.begin(), cmd.end());
    cmdBuf.push_back(L'\0');
    if (!CreateProcessW(nullptr, cmdBuf.data(), nullptr, nullptr, TRUE,
                        CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) {
      fail();
      return;
    }
    DWORD wait = WaitForSingleObject(pi.hProcess, 120000);
    if (wait != WAIT_OBJECT_0) TerminateProcess(pi.hProcess, 1);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    std::wstring made = joinPath(outDir, base + L".pdf");
    std::error_code ec3;
    fs::rename(fs::path(made), fs::path(pdfPath), ec3);
    std::string bytes;
    if (wait != WAIT_OBJECT_0 || !readFileBytes(pdfPath, bytes)) {
      postAsyncReply(
          hwnd, invokeId,
          docError("旧版 .ppt 转换失败：请另存为 .pptx 或 PDF"));
      return;
    }
    Value o = Value::object();
    o.set("kind", Value("pdf"));
    o.set("pageCount", Value(adou::host::pdfPageCount(bytes)));
    o.set("pdfPath", Value(narrow(pdfPath)));
    o.set("mtimeMs", Value(mtime));
    o.set("size", Value(static_cast<double>(size)));
    postAsyncReply(hwnd, invokeId, std::move(o));
  }).detach();
  return Value();
}

Value doShowItemInFolder(const std::string& utf8Path) {
  std::string p = utf8Path;
  // trim
  size_t b = p.find_first_not_of(" \t\r\n");
  size_t e = p.find_last_not_of(" \t\r\n");
  p = (b == std::string::npos) ? "" : p.substr(b, e - b + 1);
  if (p.rfind("file:", 0) == 0 || p.rfind("FILE:", 0) == 0)
    p = adou::host::fileUrlToPath(p);
  std::wstring wp = widen(p);
  std::replace(wp.begin(), wp.end(), L'/', L'\\');
  Value o = Value::object();
  o.set("ok", Value(false));
  o.set("path", Value(narrow(wp)));
  if (wp.empty()) return o;
  if (fileExists(wp) || fs::is_directory(fs::path(wp))) {
    PIDLIST_ABSOLUTE pidl = ILCreateFromPathW(wp.c_str());
    if (pidl) {
      HRESULT hr = SHOpenFolderAndSelectItems(pidl, 0, nullptr, 0);
      ILFree(pidl);
      if (SUCCEEDED(hr)) {
        o.set("ok", Value(true));
        return o;
      }
    }
  }
  std::wstring dir = fs::path(wp).parent_path().wstring();
  std::error_code ec;
  if (!dir.empty() && fs::is_directory(fs::path(dir), ec)) {
    ShellExecuteW(nullptr, L"open", dir.c_str(), nullptr, nullptr,
                  SW_SHOWNORMAL);
    o.set("openedFolder", Value(narrow(dir)));
  }
  return o;
}

Value doSaveProject(const std::string& jsonText,
                    const std::string& defaultName,
                    const std::string& existingPath) {
  std::string err;
  int scenes = 0, media = 0;
  if (!adou::host::validateProjectJson(jsonText, err, scenes, media)) {
    Value o = Value::object();
    o.set("error", Value(err));
    return o;
  }
  std::string name = defaultName;
  auto isAdouName = [](const std::string& s) {
    if (s.size() != 13 || s.rfind("Adou", 0) != 0 || s[8] != '-')
      return false;
    for (size_t i = 4; i < s.size(); ++i)
      if (i != 8 && !isdigit((unsigned char)s[i])) return false;
    return true;
  };
  if (!isAdouName(name)) {
    std::tm tm = localNow();
    name = adou::host::projectFileName(tm.tm_mon + 1, tm.tm_mday,
                                       tm.tm_hour, tm.tm_min);
  }
  std::wstring filePath;
  std::string ext = lowerExt(widen(existingPath));
  if (!existingPath.empty() && (ext == ".json" || ext == ".adouplay") &&
      fs::path(widen(existingPath)).is_absolute()) {
    filePath = widen(existingPath);
  } else {
    if (!showSaveDialog(L"保存工程", widen(name) + L".json",
                        {{L"AdouPlay 工程", L"*.json;*.adouplay"}},
                        L"json", filePath))
      return Value();  // canceled
  }
  if (!atomicWriteText(filePath, jsonText, true, err, &scenes, &media)) {
    Value o = Value::object();
    o.set("error", Value(err));
    return o;
  }
  Value o = Value::object();
  o.set("path", Value(narrow(filePath)));
  o.set("scenes", Value(scenes));
  o.set("media", Value(media));
  return o;
}

Value projectPayload(const std::wstring& filePath) {
  std::string text;
  if (!readFileBytes(filePath, text)) return Value();
  Value o = Value::object();
  o.set("text", Value(text));
  o.set("dir", Value(narrow(fs::path(filePath).parent_path().wstring())));
  o.set("path", Value(narrow(filePath)));
  return o;
}
Value doOpenProject() {
  std::vector<std::wstring> paths;
  if (!showOpenDialog(false, false, L"打开工程",
                      {{L"AdouPlay 工程", L"*.json;*.adouplay"}}, paths))
    return Value();
  return projectPayload(paths[0]);
}

Value doCheckFiles(const Value& paths) {
  Value o = Value::object();
  if (paths.isArr()) {
    for (auto& p : paths.arr) {
      if (!p.isStr() || p.str.empty()) continue;
      std::error_code ec;
      bool ok = fs::exists(fs::path(widen(p.str)), ec);
      o.set(p.str, Value(ok));
    }
  }
  return o;
}

std::wstring packageFolderName() {
  std::tm tm = localNow();
  char buf[64];
  snprintf(buf, sizeof(buf), "AdouPlay工程包-%04d%02d%02d-%02d%02d",
           tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour,
           tm.tm_min);
  return widen(buf);
}
// args: [projectJsonText (already relativized by bridge), files]
Value doPackageProject(const std::string& projectText,
                       const Value& files) {
  std::string err;
  int sc = 0, md = 0;
  if (!adou::host::validateProjectJson(projectText, err, sc, md)) {
    Value o = Value::object();
    o.set("error", Value(err));
    return o;
  }
  std::vector<std::wstring> dirs;
  if (!showOpenDialog(false, true, L"选择工程包存放位置", {}, dirs))
    return Value();  // canceled
  std::wstring parent = dirs[0];
  std::wstring packageDir = joinPath(parent, packageFolderName());
  for (int n = 2; fs::exists(fs::path(packageDir)); ++n)
    packageDir = joinPath(parent, packageFolderName() + L"-" +
                                      std::to_wstring(n));
  std::error_code ec;
  fs::create_directories(fs::path(packageDir), ec);
  if (ec) {
    Value o = Value::object();
    o.set("error", Value("创建工程包文件夹失败"));
    return o;
  }
  Value missing = Value::array();
  int fileCount = 0;
  std::wstring pkgCanon =
      fs::weakly_canonical(fs::path(packageDir)).wstring();
  if (files.isArr()) {
    for (auto& f : files.arr) {
      const Value* from = f.find("from");
      const Value* to = f.find("to");
      if (!from || !to || !from->isStr() || !to->isStr()) continue;
      std::wstring dest = fs::weakly_canonical(
                              fs::path(packageDir) / fs::path(widen(to->str)))
                              .wstring();
      // rewritten relative path must not escape the package dir
      if (dest != pkgCanon &&
          dest.rfind(pkgCanon + L"\\", 0) != 0) {
        missing.push(Value(from->str));
        continue;
      }
      std::wstring src = widen(from->str);
      if (!fileExists(src)) {
        missing.push(Value(from->str));
        continue;
      }
      fs::create_directories(fs::path(dest).parent_path(), ec);
      if (fs::copy_file(fs::path(src), fs::path(dest),
                        fs::copy_options::overwrite_existing, ec))
        ++fileCount;
      else
        missing.push(Value(from->str));
    }
  }
  std::wstring projectFile = joinPath(packageDir, L"project.json");
  // pretty-print like main.js JSON.stringify(project, null, 2) is
  // cosmetic; bridge already serialized, keep as-is but validate.
  if (!atomicWriteText(projectFile, projectText, true, err)) {
    Value o = Value::object();
    o.set("error", Value(err));
    return o;
  }
  std::string readme =
      "把整个文件夹拷到演出电脑，在 AdouPlay 文件菜单打开 project.json。\r\n"
      "素材都在 media 文件夹里，工程已改成相对路径，换电脑不丢。\r\n";
  if (!missing.arr.empty())
    readme += "注意：有 " + std::to_string(missing.arr.size()) +
              " 个素材打包时找不到，未拷入。\r\n";
  writeFileBytes(joinPath(packageDir, L"打开说明.txt"), readme);
  Value o = Value::object();
  o.set("dir", Value(narrow(packageDir)));
  o.set("fileCount", Value(fileCount));
  o.set("missing", std::move(missing));
  o.set("projectFile", Value(narrow(projectFile)));
  return o;
}

Value doPickRelinkFolder() {
  std::vector<std::wstring> dirs;
  if (!showOpenDialog(false, true, L"选择素材所在文件夹（批量重新链接）",
                      {}, dirs))
    return Value();
  std::set<std::string> exts;
  for (auto& e : mediaExtensions()) exts.insert("." + e);
  std::vector<std::wstring> found;
  std::function<void(const std::wstring&, int)> walk =
      [&](const std::wstring& dir, int depth) {
        if (depth > 6 || found.size() >= 5000) return;
        std::error_code ec;
        try {
        for (auto& entry :
             fs::directory_iterator(fs::path(dir), ec)) {
          if (found.size() >= 5000) return;
          std::error_code ec2;
          if (entry.is_directory(ec2))
            walk(entry.path().wstring(), depth + 1);
          else if (entry.is_regular_file(ec2) &&
                   exts.count(lowerExt(entry.path().wstring())))
            found.push_back(entry.path().wstring());
        }
        } catch (...) { /* unreadable folder: skip */ }
      };
  walk(dirs[0], 0);
  Value o = Value::object();
  o.set("dir", Value(narrow(dirs[0])));
  o.set("files", pathsToValue(found));
  return o;
}

bool isBackupName(const std::string& n) {
  // autosave-YYYYMMDD-HHMMSS.json
  if (n.size() != 27 || n.rfind("autosave-", 0) != 0 ||
      n.substr(23) != ".json" || n[17] != '-')
    return false;
  for (size_t i = 9; i < 23; ++i)
    if (i != 17 && !isdigit((unsigned char)n[i])) return false;
  return true;
}
Value doBackupProject(const std::string& jsonText) {
  std::string err;
  int sc = 0, md = 0;
  if (!adou::host::validateProjectJson(jsonText, err, sc, md)) {
    Value o = Value::object();
    o.set("error", Value(err));
    return o;
  }
  std::wstring dir = backupDir();
  std::error_code ec;
  fs::create_directories(fs::path(dir), ec);
  std::tm tm = localNow();
  std::string name = adou::host::backupFileName(
      tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour,
      tm.tm_min, tm.tm_sec);
  if (!atomicWriteText(joinPath(dir, widen(name)), jsonText, true, err)) {
    Value o = Value::object();
    o.set("error", Value(err));
    return o;
  }
  std::vector<std::string> names;
  try {
    for (auto& entry : fs::directory_iterator(fs::path(dir), ec))
      names.push_back(narrow(entry.path().filename().wstring()));
  } catch (...) {}
  for (auto& old : adou::host::backupRotation(names, 5)) {
    std::error_code ec2;
    fs::remove(fs::path(joinPath(dir, widen(old))), ec2);
  }
  Value o = Value::object();
  o.set("name", Value(name));
  o.set("dir", Value(narrow(dir)));
  return o;
}
Value doListBackups() {
  Value arr = Value::array();
  std::wstring dir = backupDir();
  std::error_code ec;
  std::vector<std::string> names;
  try {
    for (auto& entry : fs::directory_iterator(fs::path(dir), ec)) {
      std::string n = narrow(entry.path().filename().wstring());
      if (isBackupName(n)) names.push_back(n);
    }
  } catch (...) {}
  std::sort(names.rbegin(), names.rend());
  for (auto& n : names) {
    std::wstring p = joinPath(dir, widen(n));
    std::error_code ec2;
    auto size = fs::file_size(fs::path(p), ec2);
    if (ec2) continue;
    Value o = Value::object();
    o.set("name", Value(n));
    o.set("mtime", Value(fileMtimeMs(p)));
    o.set("size", Value(static_cast<double>(size)));
    arr.push(std::move(o));
  }
  return arr;
}
Value doReadBackup(const std::string& name) {
  if (!isBackupName(name)) return Value();
  std::string text;
  if (!readFileBytes(joinPath(backupDir(), widen(name)), text))
    return Value();
  return Value(text);
}
Value doSaveTextFile(const Value& payload) {
  std::string defaultName = "操作日志.txt";
  std::string text;
  if (const Value* v = payload.find("defaultName"))
    if (v->isStr() && !v->str.empty()) defaultName = v->str;
  if (const Value* v = payload.find("text"))
    if (v->isStr()) text = v->str;
  std::wstring out;
  if (!showSaveDialog(L"导出操作日志", widen(defaultName),
                      {{L"文本文件", L"*.txt"}, {L"CSV", L"*.csv"}},
                      L"txt", out))
    return Value();
  std::string err;
  if (!atomicWriteText(out, text, false, err)) return Value();
  return Value(narrow(out));
}

/* ---------------- mpv sidecar manager (mpv-core.js port) ---------------- */

std::wstring g_mpvExe;
std::wstring g_logDir;
std::wstring g_previewDir;
std::string g_diagLogPath;
long long g_diagBytes = 0;
double g_diagWindowAt = 0;
int g_diagWindowCount = 0, g_diagDropped = 0;

void rotateLog(const std::wstring& file) {
  std::error_code ec;
  auto size = fs::file_size(fs::path(file), ec);
  if (ec || size <= 2ull * 1024 * 1024) return;
  fs::remove(fs::path(file + L".1"), ec);
  fs::rename(fs::path(file), fs::path(file + L".1"), ec);
}
void diagLog(const std::string& line) {
  // Throttled + rotated: diagnostics must never stall playback.
  double now = nowMs();
  std::string prefix;
  if (now - g_diagWindowAt >= 1000) {
    if (g_diagDropped > 0)
      prefix = "[log throttled] dropped " +
               std::to_string(g_diagDropped) + " lines\n";
    g_diagWindowAt = now;
    g_diagWindowCount = 0;
    g_diagDropped = 0;
  }
  bool important = line.find("FALLBACK") != std::string::npos ||
                   line.find("HEALTHY") != std::string::npos ||
                   line.find("诊断启动") != std::string::npos ||
                   line.find("create key=") != std::string::npos ||
                   line.find("回退") != std::string::npos;
  if (!important && ++g_diagWindowCount > 300) {
    ++g_diagDropped;
    return;
  }
  std::error_code ec;
  fs::create_directories(fs::path(g_logDir), ec);
  std::wstring file = joinPath(g_logDir, L"mpv-diagnostic.log");
  std::time_t t = std::time(nullptr);
  std::tm tm{};
  gmtime_s(&tm, &t);
  char ts[32];
  strftime(ts, sizeof(ts), "%Y-%m-%dT%H:%M:%SZ", &tm);
  std::string body = prefix + ts + " " + line + "\n";
  std::ofstream f(fs::path(file), std::ios::binary | std::ios::app);
  if (!f) return;
  f << body;
  g_diagBytes += static_cast<long long>(body.size());
  if (g_diagBytes > 2ll * 1024 * 1024) {
    f.close();
    rotateLog(file);
    g_diagBytes = 0;
  }
}

struct MpvInst {
  unsigned long long id = 0;
  std::string key, layerId, displayId;
  int profile = 0;
  HWND child = nullptr;
  HANDLE proc = nullptr;
  DWORD procId = 0;
  HANDLE pipe = INVALID_HANDLE_VALUE;
  std::wstring pipeName;
  bool connected = false;
  int connectAttempts = 0;
  double nextConnectAt = 0;
  std::vector<std::string> queue;
  std::map<unsigned long long,
           std::pair<std::function<void(const Value*)>, double>>
      pending;  // request_id -> (cb, deadlineMs)
  unsigned long long requestSeq = 0;
  bool dead = false, destroyed = false, healthy = false;
  bool fileLoaded = false, confirming = false;
  double loadStartedAt = 0, healthDeadline = 0, nextHealthAt = 0;
  std::string currentSrc, failedReason, signature;
  Value placement;  // object from bridge
  unsigned long long loadGen = 0;
  int playCount = 0;
  double playElapsedBase = 0, playStartedAt = 0, lastEofAt = 0;
  bool endedFinal = false;
  double durationKnown = 0;
  bool hasTimePos = false;
  double lastTimePos = 0, lastDrift = 0;
  bool hasDrift = false;
  double lastSeekCounter = -1, lastTakeCounter = -1;
  bool hasTakeCounter = false;
  bool previewDirty = true, capturing = false;
  int captureSlot = 0;
  double lastCaptureAt = 0;
  std::vector<std::wstring> previewFiles;
  double nextCalibrateAt = 0;
};
std::map<std::string, std::unique_ptr<MpvInst>> g_mpv;
std::map<unsigned long long, std::string> g_mpvById;
unsigned long long g_mpvSeq = 0, g_pipeSeq = 0;
struct FailedKey {
  double until = 0;
  std::string reason, src;
  int profile = 0;
};
std::map<std::string, FailedKey> g_failedKeys;
std::map<std::string, double> g_endedKeys;
std::string g_mpvLastError, g_mpvFallbackReason;
long long g_previewFrameCount = 0;
int g_sharedFps = 0;
bool g_mpvSyncing = false, g_mpvSyncPending = false;
struct DyingProc {
  HANDLE proc;
  double killAt;
};
std::vector<DyingProc> g_dying;

const std::vector<std::vector<std::string>>& mpvProfiles() {
  static const std::vector<std::vector<std::string>> p = {
      {"--hwdec=auto-safe"},
      {"--vo=gpu-next", "--gpu-api=d3d11", "--hwdec=d3d11va-copy"},
      {"--vo=gpu", "--gpu-api=opengl", "--hwdec=no"}};
  return p;
}
bool mpvAvailable() { return !g_mpvExe.empty() && fileExists(g_mpvExe); }

MpvInst* instById(unsigned long long id) {
  auto it = g_mpvById.find(id);
  if (it == g_mpvById.end()) return nullptr;
  auto it2 = g_mpv.find(it->second);
  return it2 == g_mpv.end() ? nullptr : it2->second.get();
}
void mpvWriteLine(MpvInst* in, const std::string& line) {
  if (in->dead) return;
  if (in->connected && in->pipe != INVALID_HANDLE_VALUE) {
    DWORD written = 0;
    if (WriteFile(in->pipe, line.data(),
                  static_cast<DWORD>(line.size()), &written, nullptr))
      return;
    in->connected = false;
  }
  in->queue.push_back(line);
  if (in->queue.size() > 200)
    in->queue.erase(in->queue.begin(),
                    in->queue.begin() + (in->queue.size() - 200));
}
void mpvCommand(MpvInst* in, Value args) {
  Value o = Value::object();
  o.set("command", std::move(args));
  mpvWriteLine(in, adou::json::dump(o) + "\n");
}
Value cmdArgs(std::initializer_list<Value> items) {
  Value a = Value::array();
  for (auto& v : items) a.push(v);
  return a;
}
void mpvSetProp(MpvInst* in, const std::string& name, Value v) {
  mpvCommand(in, cmdArgs({Value("set_property"), Value(name),
                          std::move(v)}));
}
void mpvCommandAsync(MpvInst* in, Value args, double timeoutMs,
                     std::function<void(const Value*)> cb) {
  if (in->dead || !in->connected) {
    cb(nullptr);
    return;
  }
  unsigned long long id = ++in->requestSeq;
  in->pending[id] = {std::move(cb), nowMs() + timeoutMs};
  Value o = Value::object();
  o.set("command", std::move(args));
  o.set("request_id", Value(static_cast<double>(id)));
  std::string line = adou::json::dump(o) + "\n";
  DWORD written = 0;
  if (!WriteFile(in->pipe, line.data(),
                 static_cast<DWORD>(line.size()), &written, nullptr)) {
    auto it = in->pending.find(id);
    if (it != in->pending.end()) {
      auto fn = std::move(it->second.first);
      in->pending.erase(it);
      fn(nullptr);
    }
  }
}
void mpvGetProp(MpvInst* in, const std::string& name,
                std::function<void(const Value*)> cb) {
  mpvCommandAsync(in, cmdArgs({Value("get_property"), Value(name)}),
                  800, std::move(cb));
}
void resolveAllPending(MpvInst* in) {
  auto pending = std::move(in->pending);
  in->pending.clear();
  in->queue.clear();
  for (auto& kv : pending) kv.second.first(nullptr);
}

void quitMpvProc(MpvInst* in) {
  if (in->connected && in->pipe != INVALID_HANDLE_VALUE) {
    const char* quit = "{\"command\":[\"quit\"]}\n";
    DWORD w = 0;
    WriteFile(in->pipe, quit, static_cast<DWORD>(strlen(quit)), &w,
              nullptr);
  }
  if (in->pipe != INVALID_HANDLE_VALUE) {
    CancelIoEx(in->pipe, nullptr);
    CloseHandle(in->pipe);
    in->pipe = INVALID_HANDLE_VALUE;
  }
  in->connected = false;
  if (in->proc) {
    DWORD code = 0;
    if (GetExitCodeProcess(in->proc, &code) && code == STILL_ACTIVE)
      g_dying.push_back({in->proc, nowMs() + 400});
    else
      CloseHandle(in->proc);
    in->proc = nullptr;
  }
}
void setHealthy(MpvInst* in, bool v);
void onMpvHealthChanged();
void failMpv(MpvInst* in, const std::string& reason) {
  if (in->dead) return;
  in->failedReason = reason;
  diagLog("[" + in->key + "] FALLBACK " + reason);
  in->dead = true;
  ++in->loadGen;
  in->healthy = false;
  if (in->child) ShowWindow(in->child, SW_HIDE);
  resolveAllPending(in);
  quitMpvProc(in);
  g_mpvLastError = reason;
  g_mpvFallbackReason = reason;
  g_failedKeys[in->key] = {nowMs() + 30000, reason, in->currentSrc,
                           in->profile};
  diagLog("[" + in->key + "] 回退原芯：" + reason +
          "（30秒后换档重试，日志 " + g_diagLogPath + "）");
  onMpvHealthChanged();
}
void setHealthy(MpvInst* in, bool v) {
  bool next = v && !in->dead;
  if (in->healthy == next) return;
  in->healthy = next;
  if (in->child) {
    if (next) {
      ShowWindow(in->child, SW_SHOWNOACTIVATE);
      SetWindowPos(in->child, HWND_TOP, 0, 0, 0, 0,
                   SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    } else {
      ShowWindow(in->child, SW_HIDE);
    }
  }
  if (next) {
    g_failedKeys.erase(in->key);
    g_mpvFallbackReason.clear();
    g_mpvLastError.clear();
  }
  onMpvHealthChanged();
}
void onMpvHealthChanged() {
  sendProgramToOutputs();
  pushMpvStatus();
}

Value playLayerOf(MpvInst* in) {
  Value layer = Value::object();
  const Value* scene = g_lastState.find("scene");
  const Value* layers = scene ? scene->find("layers") : nullptr;
  if (layers && layers->isArr())
    for (auto& l : layers->arr)
      if (const Value* id = l.find("id");
          id && id->isStr() && id->str == in->layerId)
        layer = l;
  const Value* sync = in->placement.find("syncLayer");
  Value merged = layer;
  if (sync && sync->isObj())
    for (auto& kv : sync->obj) merged.set(kv.first, kv.second);
  // playTimes/playDurationSec/endMode come from the scene layer
  for (const char* k : {"playTimes", "playDurationSec", "endMode"}) {
    if (const Value* v = layer.find(k)) merged.set(k, *v);
  }
  merged.set("id", Value(in->layerId));
  if (const Value* v = in->placement.find("playMode"))
    if (!merged.find("playMode")) merged.set("playMode", *v);
  return merged;
}
double placementNum(MpvInst* in, const char* key, double dflt = 0) {
  const Value* v = in->placement.find(key);
  return v ? v->asNum(dflt) : dflt;
}
bool placementBool(MpvInst* in, const char* key) {
  const Value* v = in->placement.find(key);
  return v && v->asBool(false);
}
void resetPlayClock(MpvInst* in) {
  in->playCount = 0;
  in->playElapsedBase = 0;
  in->playStartedAt = placementBool(in, "playing") ? nowMs() : 0;
  in->endedFinal = false;
  in->lastEofAt = 0;
}
double elapsedPlaySec(MpvInst* in) {
  return in->playElapsedBase +
         (in->playStartedAt
              ? std::max(0.0, (nowMs() - in->playStartedAt) / 1000)
              : 0);
}
void notePlaying(MpvInst* in, bool playing) {
  if (playing && !in->playStartedAt && !in->endedFinal)
    in->playStartedAt = nowMs();
  else if (!playing && in->playStartedAt) {
    in->playElapsedBase +=
        std::max(0.0, (nowMs() - in->playStartedAt) / 1000);
    in->playStartedAt = 0;
  }
}
void noteLayerEnded(MpvInst* in) {
  const Value* take = g_lastState.find("takeCounter");
  const Value* seek = g_lastState.find("seek");
  const Value* seekCounter = seek ? seek->find("counter") : nullptr;
  std::string key = in->layerId + "|" + in->currentSrc + "|" +
                    (take ? std::to_string((long long)take->asNum()) : "") +
                    "|" +
                    (seekCounter
                         ? std::to_string((long long)seekCounter->asNum())
                         : "");
  double now = nowMs();
  for (auto it = g_endedKeys.begin(); it != g_endedKeys.end();) {
    if (now - it->second > 30000) it = g_endedKeys.erase(it);
    else ++it;
  }
  if (g_endedKeys.count(key)) return;
  g_endedKeys[key] = now;
  if (Win* c = controlWin())
    sendEvent1(c, "mpv-layer-ended", Value(in->layerId));
}
void finishFinal(MpvInst* in, const std::string& action) {
  if (in->dead || in->endedFinal) return;
  in->endedFinal = true;
  notePlaying(in, false);
  mpvSetProp(in, "pause", Value(true));
  if ((action == "hide" || action == "black") && in->child)
    ShowWindow(in->child, SW_HIDE);
  noteLayerEnded(in);
}
void handleEof(MpvInst* in) {
  if (in->dead || in->endedFinal || !in->fileLoaded) return;
  double now = nowMs();
  if (now - in->lastEofAt < 250) return;
  in->lastEofAt = now;
  ++in->playCount;
  Value layer = playLayerOf(in);
  std::string action = adou::host::playEndDecision(
      layer, in->playCount, elapsedPlaySec(in));
  if (action == "loop") {
    double startAt = std::max(0.0, placementNum(in, "trimIn"));
    mpvCommand(in, cmdArgs({Value("seek"), Value(startAt),
                            Value("absolute"), Value("exact")}));
    mpvSetProp(in, "pause", Value(!placementBool(in, "playing")));
    in->previewDirty = true;
    return;
  }
  finishFinal(in, action);
}
bool checkDurationEnd(MpvInst* in) {
  if (in->dead || in->endedFinal || !placementBool(in, "playing"))
    return false;
  Value layer = playLayerOf(in);
  const Value* mode = layer.find("playMode");
  if (!mode || mode->asStr() != "duration") return false;
  double dur = layer.find("playDurationSec")
                   ? layer.find("playDurationSec")->asNum()
                   : 0;
  if (!(dur > 0) || elapsedPlaySec(in) < dur) return false;
  ++in->playCount;
  std::string action = adou::host::playEndDecision(
      layer, in->playCount, elapsedPlaySec(in));
  if (action == "loop") return false;
  finishFinal(in, action);
  return true;
}
bool expectedTime(MpvInst* in, double duration, double& out) {
  if (in->endedFinal) return false;
  const Value* sync = g_lastState.find("sync");
  if (!sync) return false;
  Value layer = playLayerOf(in);
  const Value* mode = layer.find("playMode");
  std::string m = mode ? mode->asStr() : "";
  bool wrap = m == "loop" || m == "times" || m == "duration" ||
              placementBool(in, "loop");
  if (wrap) {
    layer.set("playMode", Value("loop"));
    layer.set("loop", Value(true));
    Value ea = Value::object();
    ea.set("type", Value("loop"));
    layer.set("endAction", ea);
  }
  return adou::host::expectedSyncTime(*sync, layer, duration, nowMs(),
                                      out);
}

void capturePreview(MpvInst* in, std::function<void(bool)> done) {
  if (in->dead || in->capturing || !in->connected ||
      in->currentSrc.empty()) {
    done(false);
    return;
  }
  unsigned long long gen = in->loadGen;
  std::string srcAtStart = in->currentSrc;
  in->capturing = true;
  in->lastCaptureAt = nowMs();
  std::error_code ec;
  fs::create_directories(fs::path(g_previewDir), ec);
  in->captureSlot = in->captureSlot ? 0 : 1;
  std::string safe = in->key;
  for (char& c : safe)
    if (!isalnum((unsigned char)c) && c != '_' && c != '-') c = '_';
  std::wstring file = joinPath(
      g_previewDir, widen(safe) + L"-" +
                        std::to_wstring(in->captureSlot) + L".jpg");
  if (std::find(in->previewFiles.begin(), in->previewFiles.end(),
                file) == in->previewFiles.end())
    in->previewFiles.push_back(file);
  double startedAt = nowMs();
  unsigned long long instId = in->id;
  mpvCommandAsync(
      in,
      cmdArgs({Value("screenshot-to-file"), Value(narrow(file)),
               Value("video")}),
      3000, [instId, gen, srcAtStart, file, startedAt,
             done](const Value* ok) {
        MpvInst* in = instById(instId);
        if (!in) { done(false); return; }
        in->capturing = false;
        if (!ok || in->dead || gen != in->loadGen ||
            srcAtStart != in->currentSrc) {
          done(false);
          return;
        }
        std::error_code ec2;
        auto size = fs::file_size(fs::path(file), ec2);
        double mtime = fileMtimeMs(file);
        if (ec2 || size == 0 || mtime < startedAt - 100) {
          done(false);
          return;
        }
        auto finish = [in, file, done]() {
          in->previewDirty = false;
          ++g_previewFrameCount;
          // file:// URL with cache-buster, same shape as mpv-core.js
          std::string p = narrow(file);
          std::string url = "file:///";
          for (char c : p) {
            if (c == '\\') url += '/';
            else if (c == ' ') url += "%20";
            else if (c == '#') url += "%23";
            else if (c == '?') url += "%3F";
            else url += c;
          }
          url += "?t=" + std::to_string((long long)nowMs());
          Value frame = Value::object();
          frame.set("layerId", Value(in->layerId));
          frame.set("url", Value(url));
          frame.set("timePos",
                    in->hasTimePos ? Value(in->lastTimePos) : Value());
          frame.set("duration", Value(in->durationKnown));
          frame.set("at", Value(nowMs()));
          if (Win* c = controlWin())
            sendEvent1(c, "mpv-preview-frame", frame);
          for (auto& kv : g_outputs)
            if (Win* w = winOf(kv.second))
              sendEvent1(w, "mpv-preview-frame", frame);
          done(true);
        };
        if (!(in->durationKnown > 0)) {
          mpvGetProp(in, "duration",
                     [instId, gen, finish](const Value* dur) {
                       MpvInst* in2 = instById(instId);
                       if (!in2 || gen != in2->loadGen) return;
                       if (dur && dur->asNum() > 0)
                         in2->durationKnown = dur->asNum();
                       mpvGetProp(in2, "time-pos",
                                  [instId, gen, finish](
                                      const Value* pos) {
                                    MpvInst* in3 = instById(instId);
                                    if (!in3 || gen != in3->loadGen)
                                      return;
                                    if (pos && pos->isNum()) {
                                      in3->hasTimePos = true;
                                      in3->lastTimePos = pos->num;
                                    }
                                    finish();
                                  });
                     });
        } else {
          finish();
        }
      });
}

void confirmHealth(MpvInst* in) {
  if (in->dead || in->healthy || in->confirming) return;
  unsigned long long gen = in->loadGen;
  unsigned long long instId = in->id;
  in->confirming = true;
  auto decide = [instId, gen](const std::string& vo, double vw,
                              double vh, bool hasPos, bool shot) {
    MpvInst* in = instById(instId);
    if (!in) return;
    in->confirming = false;
    if (in->dead || gen != in->loadGen || in->healthy) return;
    double elapsed = nowMs() - in->loadStartedAt;
    auto d = adou::host::mpvHealthDecision(
        false, in->connected, in->fileLoaded, vo, vw, vh, hasPos, shot,
        elapsed, 4000);
    if (d.state == "healthy") {
      diagLog("[" + in->key + "] HEALTHY vo=" + vo + " profile=" +
              std::to_string(in->profile));
      setHealthy(in, true);  // only now show child; browser core was
                             // showing until this moment, never black
    } else if (d.state == "fallback") {
      failMpv(in, d.reason + "（4秒未出画面，已回原芯）");
    }
  };
  if (!in->connected || !in->fileLoaded) {
    decide("", 0, 0, false, false);
    return;
  }
  mpvGetProp(in, "current-vo",
             [instId, gen, decide](const Value* voV) {
               MpvInst* in = instById(instId);
               if (!in || gen != in->loadGen) {
                 if (in) in->confirming = false;
                 return;
               }
               std::string vo = voV ? voV->asStr() : "";
               mpvGetProp(
                   in, "video-out-params",
                   [instId, gen, decide, vo](const Value* params) {
                     MpvInst* in = instById(instId);
                     if (!in || gen != in->loadGen) {
                       if (in) in->confirming = false;
                       return;
                     }
                     double vw = 0, vh = 0;
                     if (params) {
                       if (const Value* w = params->find("w"))
                         vw = w->asNum();
                       if (const Value* h = params->find("h"))
                         vh = h->asNum();
                     }
                     mpvGetProp(
                         in, "playback-time",
                         [instId, gen, decide, vo, vw, vh](
                             const Value* pos) {
                           MpvInst* in = instById(instId);
                           if (!in || gen != in->loadGen) {
                             if (in) in->confirming = false;
                             return;
                           }
                           bool hasPos = pos && pos->isNum();
                           if (!vo.empty() && vw > 0 && hasPos) {
                             capturePreview(
                                 in, [decide, vo, vw, vh, hasPos](
                                         bool shot) {
                                   decide(vo, vw, vh, hasPos, shot);
                                 });
                           } else {
                             decide(vo, vw, vh, hasPos, false);
                           }
                         });
                   });
             });
}

void calibrate(MpvInst* in) {
  if (in->dead || in->endedFinal) return;
  if (checkDurationEnd(in)) return;
  const Value* sync = g_lastState.find("sync");
  bool syncPlaying = sync && sync->find("playing") &&
                     sync->find("playing")->asBool(false);
  bool transportPaused = g_lastState.find("transportPaused") &&
                         g_lastState.find("transportPaused")
                             ->asBool(false);
  bool blackout = g_lastState.find("blackout") &&
                  g_lastState.find("blackout")->asBool(false);
  if (!placementBool(in, "playing") || transportPaused || blackout ||
      !syncPlaying) {
    mpvSetProp(in, "speed", Value(1));
    return;
  }
  unsigned long long gen = in->loadGen;
  unsigned long long instId = in->id;
  mpvGetProp(in, "time-pos", [instId, gen](const Value* posV) {
    MpvInst* in = instById(instId);
    if (!in || gen != in->loadGen || in->dead || in->endedFinal)
      return;
    if (!posV || !posV->isNum()) return;
    double pos = posV->num;
    mpvGetProp(in, "duration", [instId, gen, pos](const Value* durV) {
      MpvInst* in = instById(instId);
      if (!in || gen != in->loadGen || in->dead || in->endedFinal)
        return;
      if (!durV || !(durV->asNum() > 0)) return;
      double dur = durV->asNum();
      in->durationKnown = dur;
      in->hasTimePos = true;
      in->lastTimePos = pos;
      double expected = 0;
      if (!expectedTime(in, dur, expected)) return;
      Value layer = playLayerOf(in);
      const Value* mode = layer.find("playMode");
      std::string m = mode ? mode->asStr() : "";
      bool loop = m == "loop" || m == "times" || m == "duration" ||
                  placementBool(in, "loop");
      auto range = adou::host::trimRange(layer, dur);
      double span = std::isinf(range.second)
                        ? dur
                        : range.second - range.first;
      auto fix = adou::host::driftCorrection(
          pos, expected, loop && span > 0 ? span : dur, loop, 0);
      in->lastDrift = fix.diff;
      in->hasDrift = true;
      if (fix.action == "seek") {
        mpvCommand(in, cmdArgs({Value("seek"),
                                Value(std::max(0.0, fix.target)),
                                Value("absolute"), Value("exact")}));
        mpvSetProp(in, "speed", Value(1));
      } else {
        mpvSetProp(in, "speed", Value(fix.rate));
      }
    });
  });
}

void syncInstance(MpvInst* in) {
  if (in->dead) return;
  bool wasPlaying = placementBool(in, "playing");
  // placement was already replaced by syncMpv; wasPlaying read from
  // the new placement is only used for preview-dirty below via
  // prevPlaying stored on the instance through signature trick:
  // (kept simple: pause/resume marks preview dirty in tick when
  // playing flag flips vs lastSyncPlaying)
  std::string filePath;
  if (const Value* v = in->placement.find("filePath"))
    filePath = v->asStr();
  Value layer = playLayerOf(in);
  double trimIn = std::max(0.0, placementNum(in, "trimIn"));
  double trimOut = std::max(0.0, placementNum(in, "trimOut"));
  std::string signature;
  {
    const Value* pm = layer.find("playMode");
    const Value* pt = layer.find("playTimes");
    const Value* pd = layer.find("playDurationSec");
    const Value* ea = layer.find("endAction");
    const Value* eat = ea ? ea->find("type") : nullptr;
    signature = (pm ? pm->asStr() : "") + "|" +
                (pt ? std::to_string(pt->asNum()) : "") + "|" +
                (pd ? std::to_string(pd->asNum()) : "") + "|" +
                (eat ? eat->asStr() : "");
  }
  if (!in->signature.empty() && signature != in->signature)
    resetPlayClock(in);
  in->signature = signature;
  if (!filePath.empty() && filePath != in->currentSrc) {
    setHealthy(in, false);
    in->currentSrc = filePath;
    ++in->loadGen;
    in->previewDirty = true;
    in->hasTimePos = false;
    in->durationKnown = 0;
    in->fileLoaded = false;
    resetPlayClock(in);
    diagLog("[" + in->key + "] loadfile " + filePath);
    in->loadStartedAt = nowMs();
    in->nextHealthAt = nowMs();
    mpvSetProp(in, "start",
               trimIn > 0 ? Value(trimIn) : Value("none"));
    mpvSetProp(in, "end",
               trimOut > 0 ? Value(trimOut) : Value("none"));
    mpvSetProp(in, "loop-file",
               Value(placementBool(in, "loop") ? "inf" : "no"));
    mpvCommand(in, cmdArgs({Value("loadfile"), Value(filePath),
                            Value("replace")}));
    double exp0 = 0;
    double startAt = expectedTime(in, 0, exp0) ? exp0 : trimIn;
    if (startAt > 0)
      mpvCommand(in, cmdArgs({Value("seek"), Value(startAt),
                              Value("absolute"), Value("exact")}));
  }
  notePlaying(in, wasPlaying && !in->endedFinal);
  mpvSetProp(in, "mute", Value(placementBool(in, "muted")));
  mpvSetProp(in, "volume", Value(placementNum(in, "volume", 80)));
  mpvSetProp(in, "loop-file",
             Value(placementBool(in, "loop") ? "inf" : "no"));
  mpvSetProp(in, "start", trimIn > 0 ? Value(trimIn) : Value("none"));
  mpvSetProp(in, "end", trimOut > 0 ? Value(trimOut) : Value("none"));
  const Value* clip = in->placement.find("clip");
  double cl = clip && clip->find("left") ? clip->find("left")->asNum() : 0;
  double ct = clip && clip->find("top") ? clip->find("top")->asNum() : 0;
  double cr = clip && clip->find("right") ? clip->find("right")->asNum() : 0;
  double cb = clip && clip->find("bottom") ? clip->find("bottom")->asNum() : 0;
  double cw = std::max(0.01, 1 - cl - cr);
  double ch = std::max(0.01, 1 - ct - cb);
  if (cw < 0.999 || ch < 0.999) {
    char vf[160];
    snprintf(vf, sizeof(vf), "crop=iw*%.4f:ih*%.4f:iw*%.4f:ih*%.4f",
             cw, ch, cl, ct);
    mpvSetProp(in, "vf", Value(std::string(vf)));
  } else {
    mpvSetProp(in, "vf", Value(""));
  }
  std::string fit = "fill";
  if (const Value* v = in->placement.find("fit")) fit = v->asStr("fill");
  mpvSetProp(in, "keepaspect", Value(fit != "fill"));
  mpvSetProp(in, "panscan", Value(fit == "cover" ? 1 : 0));
  const Value* seek = g_lastState.find("seek");
  if (seek) {
    double counter = seek->find("counter")
                         ? seek->find("counter")->asNum()
                         : 0;
    if (counter != in->lastSeekCounter) {
      in->lastSeekCounter = counter;
      std::string seekLayer =
          seek->find("layerId") ? seek->find("layerId")->asStr() : "";
      if (seekLayer.empty() || seekLayer == in->layerId) {
        resetPlayClock(in);
        notePlaying(in, wasPlaying);
        double t = seek->find("time") ? seek->find("time")->asNum() : 0;
        mpvCommand(in, cmdArgs({Value("seek"),
                                Value(std::max(0.0, t)),
                                Value("absolute"), Value("exact")}));
        in->previewDirty = true;
      }
    }
  }
  const Value* take = g_lastState.find("takeCounter");
  if (take) {
    double tc = take->asNum();
    if (!in->hasTakeCounter || tc != in->lastTakeCounter) {
      bool first = !in->hasTakeCounter;
      in->hasTakeCounter = true;
      in->lastTakeCounter = tc;
      if (!first && !filePath.empty()) {
        resetPlayClock(in);
        notePlaying(in, wasPlaying);
        if (!in->healthy) in->loadStartedAt = nowMs();
        double exp1 = 0;
        double at = expectedTime(in, in->durationKnown, exp1) ? exp1
                                                              : trimIn;
        mpvCommand(in, cmdArgs({Value("seek"), Value(at),
                                Value("absolute"), Value("exact")}));
        mpvSetProp(in, "speed", Value(1));
        in->previewDirty = true;
      }
    }
  }
  mpvSetProp(in, "pause", Value(in->endedFinal || !wasPlaying));
  if (in->child) {
    if (in->healthy && !in->endedFinal) {
      ShowWindow(in->child, SW_SHOWNOACTIVATE);
      SetWindowPos(in->child, HWND_TOP, 0, 0, 0, 0,
                   SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    } else if (!in->healthy) {
      ShowWindow(in->child, SW_HIDE);
    }
  }
}

void destroyInstance(MpvInst* in) {
  if (in->destroyed) return;
  in->destroyed = true;
  in->healthy = false;
  in->dead = true;
  ++in->loadGen;
  resolveAllPending(in);
  quitMpvProc(in);
  if (in->child) {
    DestroyWindow(in->child);
    in->child = nullptr;
  }
  for (auto& f : in->previewFiles) {
    std::error_code ec;
    fs::remove(fs::path(f), ec);
  }
  in->previewFiles.clear();
}

void readerThread(unsigned long long instId, HANDLE pipe) {
  std::string buffer;
  char chunk[8192];
  for (;;) {
    DWORD read = 0;
    if (!ReadFile(pipe, chunk, sizeof(chunk), &read, nullptr) ||
        read == 0)
      break;
    buffer.append(chunk, read);
    size_t pos;
    while ((pos = buffer.find('\n')) != std::string::npos) {
      std::string line = buffer.substr(0, pos);
      buffer.erase(0, pos + 1);
      if (!line.empty() && line.back() == '\r') line.pop_back();
      if (line.empty()) continue;
      auto* heap = new std::string(std::move(line));
      if (!PostMessageW(g_control, WM_APP_MPV_LINE,
                        static_cast<WPARAM>(instId),
                        reinterpret_cast<LPARAM>(heap)))
        delete heap;
    }
  }
}

MpvInst* createInstance(const Value& placement,
                        const std::string& displayId, HWND owner,
                        RECT physRect, int profile) {
  auto in = std::make_unique<MpvInst>();
  in->id = ++g_mpvSeq;
  in->key = placement.find("key") ? placement.find("key")->asStr() : "";
  in->layerId =
      placement.find("layerId") ? placement.find("layerId")->asStr() : "";
  in->displayId = displayId;
  in->profile = profile;
  in->placement = placement;
  in->pipeName = L"\\\\.\\pipe\\adouplay-mpv-" +
                 std::to_wstring(GetCurrentProcessId()) + L"-" +
                 std::to_wstring(++g_pipeSeq);
  in->child = CreateWindowExW(
      WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, kMpvChildClass, L"",
      WS_POPUP, physRect.left, physRect.top,
      std::max(2L, physRect.right - physRect.left),
      std::max(2L, physRect.bottom - physRect.top), owner, nullptr,
      g_inst, nullptr);
  if (!in->child) return nullptr;
  ShowWindow(in->child, SW_HIDE);  // hidden until real frame confirmed
  std::string safe = in->key;
  for (char& c : safe)
    if (!isalnum((unsigned char)c) && c != '_' && c != '-') c = '_';
  std::wstring logFile = joinPath(g_logDir, L"mpv-" + widen(safe) + L".log");
  std::error_code ec;
  fs::create_directories(fs::path(g_logDir), ec);
  rotateLog(logFile);
  std::vector<std::string> args;
  args.push_back("--wid=" + std::to_string(
                                reinterpret_cast<uintptr_t>(in->child)));
  args.push_back("--input-ipc-server=" + narrow(in->pipeName));
  args.push_back("--no-config");
  args.push_back("--idle=yes");
  args.push_back("--force-window=yes");
  args.push_back("--keep-open=yes");
  args.push_back("--msg-level=all=info");
  args.push_back("--log-file=" + narrow(logFile));
  for (auto& a : mpvProfiles()[std::min(
           profile, static_cast<int>(mpvProfiles().size()) - 1)])
    args.push_back(a);
  args.push_back("--osc=no");
  args.push_back("--osd-level=0");
  args.push_back("--input-default-bindings=no");
  args.push_back("--input-vo-keyboard=no");
  args.push_back("--cursor-autohide=no");
  args.push_back("--video-sync=display-resample");
  // Cap demuxer cache (default 150MiB/instance; multi-4K memory).
  args.push_back("--demuxer-max-bytes=32MiB");
  args.push_back("--demuxer-max-back-bytes=8MiB");
  args.push_back("--vd-lavc-skiploopfilter=nonkey");
  args.push_back("--screenshot-format=jpg");
  args.push_back("--screenshot-jpeg-quality=70");
  std::wstring cmd = quoteArgW(g_mpvExe);
  for (auto& a : args) cmd += L" " + quoteArgW(widen(a));
  diagLog("create key=" + in->key + " profile=" +
          std::to_string(profile) + " rect=" +
          std::to_string(physRect.left) + "," +
          std::to_string(physRect.top) + " " +
          std::to_string(physRect.right - physRect.left) + "x" +
          std::to_string(physRect.bottom - physRect.top));
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi{};
  std::vector<wchar_t> cmdBuf(cmd.begin(), cmd.end());
  cmdBuf.push_back(L'\0');
  if (!CreateProcessW(g_mpvExe.c_str(), cmdBuf.data(), nullptr, nullptr,
                      FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si,
                      &pi)) {
    diagLog("[" + in->key + "] spawn failed err=" +
            std::to_string(GetLastError()));
    DestroyWindow(in->child);
    g_failedKeys[in->key] = {nowMs() + 30000, "mpv 启动失败",
                             placement.find("filePath")
                                 ? placement.find("filePath")->asStr()
                                 : "",
                             profile};
    g_mpvLastError = "mpv 启动失败";
    g_mpvFallbackReason = g_mpvLastError;
    return nullptr;
  }
  CloseHandle(pi.hThread);
  in->proc = pi.hProcess;
  in->procId = pi.dwProcessId;
  in->nextConnectAt = nowMs();
  MpvInst* raw = in.get();
  g_mpvById[raw->id] = raw->key;
  g_mpv[raw->key] = std::move(in);
  return raw;
}

void tryConnectPipe(MpvInst* in) {
  if (in->dead || in->connected) return;
  if (in->connectAttempts > 50) {
    failMpv(in, "mpv IPC 未连上（进程没起来，已回原芯）");
    return;
  }
  HANDLE pipe = CreateFileW(in->pipeName.c_str(),
                            GENERIC_READ | GENERIC_WRITE, 0, nullptr,
                            OPEN_EXISTING, 0, nullptr);
  if (pipe == INVALID_HANDLE_VALUE) {
    ++in->connectAttempts;
    in->nextConnectAt = nowMs() + 100;
    return;
  }
  in->pipe = pipe;
  in->connected = true;
  diagLog("[" + in->key + "] ipc connected attempt=" +
          std::to_string(in->connectAttempts));
  std::thread(readerThread, in->id, pipe).detach();
  auto queued = std::move(in->queue);
  in->queue.clear();
  for (auto& line : queued) {
    DWORD w = 0;
    WriteFile(pipe, line.data(), static_cast<DWORD>(line.size()), &w,
              nullptr);
  }
}

void handleMpvLine(unsigned long long instId, const std::string& line) {
  MpvInst* in = instById(instId);
  if (!in || in->dead) return;
  Value msg;
  std::string err;
  if (!adou::json::parse(line, msg, err)) return;
  if (const Value* rid = msg.find("request_id")) {
    unsigned long long id =
        static_cast<unsigned long long>(rid->asNum());
    auto it = in->pending.find(id);
    if (it != in->pending.end()) {
      auto cb = std::move(it->second.first);
      in->pending.erase(it);
      const Value* error = msg.find("error");
      if (error && error->asStr() == "success") {
        const Value* data = msg.find("data");
        Value truthy(true);
        cb(data ? data : &truthy);
      } else {
        cb(nullptr);
      }
    }
  }
  const Value* ev = msg.find("event");
  if (!ev) return;
  std::string event = ev->asStr();
  if (event == "start-file") {
    in->fileLoaded = false;
  } else if (event == "file-loaded") {
    in->fileLoaded = true;
    in->connectAttempts = 0;
    diagLog("[" + in->key + "] file-loaded，确认出帧后才显示子窗口");
    if (!in->healthy && in->child) ShowWindow(in->child, SW_HIDE);
    mpvCommand(in, cmdArgs({Value("video-reload")}));
  } else if (event == "end-file") {
    std::string reason =
        msg.find("reason") ? msg.find("reason")->asStr() : "";
    if (reason == "error")
      failMpv(in, "mpv 文件播放失败（已回原芯）");
    else if (reason == "eof")
      handleEof(in);
  }
}

std::set<std::string> healthyKeys() {
  std::set<std::string> out;
  for (auto& kv : g_mpv)
    if (kv.second->healthy && !kv.second->dead) out.insert(kv.first);
  return out;
}
Value mpvStatusPayload() {
  Value o = Value::object();
  o.set("available", Value(mpvAvailable()));
  o.set("exePath", Value(narrow(g_mpvExe)));
  o.set("instances", Value(static_cast<int>(g_mpv.size())));
  std::set<std::string> healthyLayers;
  Value hk = Value::array();
  for (auto& k : healthyKeys()) hk.push(Value(k));
  for (auto& kv : g_mpv)
    if (kv.second->healthy && !kv.second->dead)
      healthyLayers.insert(kv.second->layerId);
  o.set("healthy", Value(static_cast<int>(healthyLayers.size())));
  o.set("healthyKeys", hk);
  o.set("previewFrames", Value(static_cast<double>(g_previewFrameCount)));
  o.set("sharedFps", Value(g_sharedFps));
  Value drifts = Value::array();
  for (auto& kv : g_mpv) {
    Value d = Value::object();
    d.set("layerId", Value(kv.second->layerId));
    d.set("drift", kv.second->hasDrift ? Value(kv.second->lastDrift)
                                       : Value());
    drifts.push(std::move(d));
  }
  o.set("drifts", std::move(drifts));
  o.set("error", Value(g_mpvLastError));
  o.set("fallbackReason", Value(g_mpvFallbackReason));
  o.set("diagnosticLog", Value(g_diagLogPath));
  Value failed = Value::array();
  for (auto& kv : g_failedKeys) {
    Value f = Value::object();
    f.set("key", Value(kv.first));
    f.set("reason", Value(kv.second.reason));
    f.set("profile", Value(kv.second.profile));
    f.set("retryInMs",
          Value(std::max(0.0, kv.second.until - nowMs())));
    failed.push(std::move(f));
  }
  o.set("failed", std::move(failed));
  Value tex = Value::object();
  tex.set("available", Value(false));
  tex.set("ready", Value(false));
  tex.set("overlays", Value(0));
  tex.set("error", Value("纹理芯已隐藏"));
  o.set("texture", std::move(tex));
  Value nat = Value::object();
  nat.set("available", Value(false));
  nat.set("instances", Value(0));
  nat.set("healthy", Value(0));
  nat.set("healthyIds", Value::array());
  nat.set("pendingIds", Value::array());
  nat.set("error", Value("原生芯未打包（小外壳版）"));
  o.set("native", std::move(nat));
  return o;
}
void pushMpvStatus() {
  if (Win* c = controlWin())
    sendEvent1(c, "mpv-status", mpvStatusPayload());
}
void stopAllMpv() {
  for (auto& kv : g_mpv) destroyInstance(kv.second.get());
  g_mpv.clear();
  g_mpvById.clear();
}

void syncMpv() {
  if (g_mpvSyncing) {
    g_mpvSyncPending = true;
    return;
  }
  g_mpvSyncing = true;
  struct Want {
    Value placement;
    std::string displayId;
    RECT physRect;
    HWND owner;
    double z = 0;
  };
  std::map<std::string, Want> want;
  std::string core = "mpv";
  if (const Value* v = g_lastState.find("playbackCore"))
    core = v->asStr("mpv");
  bool blackout = g_lastState.find("blackout") &&
                  g_lastState.find("blackout")->asBool(false);
  if (mpvAvailable() && g_hasState && core == "mpv" && !blackout) {
    const Value* byDisplay = g_lastState.find("_hostPlacements");
    if (byDisplay && byDisplay->isObj()) {
      for (auto& kv : byDisplay->obj) {
        const std::string& displayId = kv.first;
        auto outIt = g_outputs.find(displayId);
        if (outIt == g_outputs.end()) continue;
        const Display* d = displayById(displayId);
        if (!d || d->fake) continue;
        if (!kv.second.isArr()) continue;
        for (auto& p : kv.second.arr) {
          const Value* key = p.find("key");
          const Value* filePath = p.find("filePath");
          const Value* rect = p.find("rect");
          if (!key || !filePath || filePath->asStr().empty() || !rect)
            continue;
          double rx = rect->find("x") ? rect->find("x")->asNum() : 0;
          double ry = rect->find("y") ? rect->find("y")->asNum() : 0;
          double rw = rect->find("width") ? rect->find("width")->asNum() : 0;
          double rh = rect->find("height") ? rect->find("height")->asNum() : 0;
          RECT pr;
          pr.left = d->phys.left +
                    static_cast<LONG>(std::lround(rx * d->scale));
          pr.top = d->phys.top +
                   static_cast<LONG>(std::lround(ry * d->scale));
          pr.right = pr.left + std::max(
              2L, static_cast<LONG>(std::lround(rw * d->scale)));
          pr.bottom = pr.top + std::max(
              2L, static_cast<LONG>(std::lround(rh * d->scale)));
          Want w;
          w.placement = p;
          w.displayId = displayId;
          w.physRect = pr;
          w.owner = outIt->second;
          w.z = p.find("z") ? p.find("z")->asNum() : 0;
          want[key->asStr()] = std::move(w);
        }
      }
    }
  }
  double now = nowMs();
  for (auto it = g_failedKeys.begin(); it != g_failedKeys.end();) {
    if (now - it->second.until > 10 * 60 * 1000)
      it = g_failedKeys.erase(it);
    else
      ++it;
  }
  for (auto it = g_mpv.begin(); it != g_mpv.end();) {
    MpvInst* in = it->second.get();
    if (!want.count(it->first) || in->dead || !in->child ||
        !IsWindow(in->child)) {
      destroyInstance(in);
      g_mpvById.erase(in->id);
      it = g_mpv.erase(it);
    } else {
      ++it;
    }
  }
  std::vector<Want*> ordered;
  for (auto& kv : want) ordered.push_back(&kv.second);
  std::sort(ordered.begin(), ordered.end(),
            [](Want* a, Want* b) { return a->z < b->z; });
  for (Want* w : ordered) {
    std::string key = w->placement.find("key")->asStr();
    std::string filePath = w->placement.find("filePath")->asStr();
    auto it = g_mpv.find(key);
    MpvInst* in = it == g_mpv.end() ? nullptr : it->second.get();
    if (!in) {
      auto failed = g_failedKeys.find(key);
      if (failed != g_failedKeys.end() &&
          failed->second.src == filePath && now < failed->second.until)
        continue;  // cooldown: browser core shows, no black child
      int profile = 0;
      if (failed != g_failedKeys.end() &&
          failed->second.src == filePath)
        profile = std::min(2, failed->second.profile + 1);
      in = createInstance(w->placement, w->displayId, w->owner,
                          w->physRect, profile);
      if (!in) {
        pushMpvStatus();
        continue;
      }
    } else {
      SetWindowPos(in->child, nullptr, w->physRect.left, w->physRect.top,
                   std::max(2L, w->physRect.right - w->physRect.left),
                   std::max(2L, w->physRect.bottom - w->physRect.top),
                   SWP_NOZORDER | SWP_NOACTIVATE);
      in->displayId = w->displayId;
      bool prevPlaying = placementBool(in, "playing");
      in->placement = w->placement;
      if (prevPlaying != placementBool(in, "playing"))
        in->previewDirty = true;
    }
    syncInstance(in);
  }
  g_mpvSyncing = false;
  if (g_mpvSyncPending) {
    g_mpvSyncPending = false;
    syncMpv();
  }
}

void mpvTick() {
  double now = nowMs();
  // dying processes: grace then terminate
  for (auto it = g_dying.begin(); it != g_dying.end();) {
    DWORD code = 0;
    bool exited = GetExitCodeProcess(it->proc, &code) &&
                  code != STILL_ACTIVE;
    if (exited) {
      CloseHandle(it->proc);
      it = g_dying.erase(it);
    } else if (now >= it->killAt) {
      TerminateProcess(it->proc, 1);
      CloseHandle(it->proc);
      it = g_dying.erase(it);
    } else {
      ++it;
    }
  }
  // collect keys first: failMpv -> health -> sync may erase
  std::vector<std::string> keys;
  for (auto& kv : g_mpv) keys.push_back(kv.first);
  for (auto& key : keys) {
    auto it = g_mpv.find(key);
    if (it == g_mpv.end()) continue;
    MpvInst* in = it->second.get();
    if (in->dead) continue;
    if (in->proc) {
      DWORD code = 0;
      if (GetExitCodeProcess(in->proc, &code) && code != STILL_ACTIVE) {
        failMpv(in, "mpv 进程已退出（code=" + std::to_string(code) +
                        "），见诊断日志");
        continue;
      }
    }
    if (!in->connected && now >= in->nextConnectAt) tryConnectPipe(in);
    if (in->dead) continue;
    // expire pending replies
    std::vector<unsigned long long> expired;
    for (auto& kv : in->pending)
      if (now > kv.second.second) expired.push_back(kv.first);
    for (auto id : expired) {
      auto pit = in->pending.find(id);
      if (pit == in->pending.end()) continue;
      auto cb = std::move(pit->second.first);
      in->pending.erase(pit);
      cb(nullptr);
      if (in->dead) break;
    }
    if (in->dead) continue;
    if (!in->healthy && in->loadStartedAt > 0 && now >= in->nextHealthAt) {
      if (!placementBool(in, "playing")) in->loadStartedAt += 100;
      in->nextHealthAt = now + 300;
      confirmHealth(in);
      if (in->dead) continue;
    }
    if (now >= in->nextCalibrateAt) {
      in->nextCalibrateAt = now + 1000;
      calibrate(in);
      if (in->dead) continue;
    }
    checkDurationEnd(in);
  }
  // shared preview capture: one instance per layer, ~12fps total
  std::map<std::string, MpvInst*> byLayer;
  for (auto& kv : g_mpv)
    if (!byLayer.count(kv.second->layerId))
      byLayer[kv.second->layerId] = kv.second.get();
  if (byLayer.empty()) {
    g_sharedFps = 0;
    return;
  }
  int n = static_cast<int>(byLayer.size());
  int fps = n == 1 ? 8 : n == 2 ? 6 : n == 3 ? 4 : n == 4 ? 3
                                                : std::max(1, 12 / n);
  g_sharedFps = fps;
  double interval = 1000.0 / fps;
  for (auto& kv : byLayer) {
    MpvInst* in = kv.second;
    if (in->dead || in->capturing || in->currentSrc.empty()) continue;
    bool playing = placementBool(in, "playing");
    bool due = in->previewDirty ? now - in->lastCaptureAt >= 200
                                : playing &&
                                      now - in->lastCaptureAt >= interval;
    if (due) capturePreview(in, [](bool) {});
  }
}

/* ---------------- outputs / program state ---------------- */

Value effectiveProgramState(const std::string& displayId) {
  Value state = g_lastState;
  state.erase("_hostPlacements");
  std::string core = "mpv";
  if (const Value* v = state.find("playbackCore")) core = v->asStr("mpv");
  if (core != "browser") core = "mpv";
  Value ids = Value::array();
  if (core == "mpv") {
    // per-slice: a layer stops browser-core only when every slice
    // of it on this display is confirmed showing a real frame
    std::map<std::string, std::vector<std::string>> keysByLayer;
    const Value* byDisplay = g_lastState.find("_hostPlacements");
    const Value* list = byDisplay ? byDisplay->find(displayId) : nullptr;
    if (list && list->isArr()) {
      for (auto& p : list->arr) {
        const Value* lid = p.find("layerId");
        const Value* key = p.find("key");
        if (lid && key) keysByLayer[lid->asStr()].push_back(key->asStr());
      }
    }
    std::set<std::string> healthy = healthyKeys();
    const Value* wanted = state.find("mpvLayerIds");
    if (wanted && wanted->isArr()) {
      for (auto& idv : wanted->arr) {
        std::string id = idv.asStr();
        auto it = keysByLayer.find(id);
        if (it == keysByLayer.end() || it->second.empty()) continue;
        bool all = true;
        for (auto& k : it->second)
          if (!healthy.count(k)) all = false;
        if (all) ids.push(Value(id));
      }
    }
  }
  state.set("textureCore", Value(false));
  state.set("mpvLayerIds", std::move(ids));
  state.set("nativeLayerIds", Value::array());
  state.set("nativePendingLayerIds", Value::array());
  state.set("playbackCore", Value(core));
  return state;
}
void sendProgramToOutputs() {
  if (!g_hasState) return;
  for (auto& kv : g_outputs) {
    Win* w = winOf(kv.second);
    if (w && w->ready)
      sendEvent1(w, "program-state", effectiveProgramState(kv.first));
  }
}

void openOutputWindow(const Display& d) {
  HWND hwnd = CreateWindowExW(
      WS_EX_TOOLWINDOW, kOutputClass, L"AdouPlay",
      WS_POPUP | WS_CLIPCHILDREN, d.phys.left, d.phys.top,
      d.phys.right - d.phys.left, d.phys.bottom - d.phys.top, nullptr,
      nullptr, g_inst, nullptr);
  if (!hwnd) return;
  auto w = std::make_unique<Win>();
  w->hwnd = hwnd;
  w->control = false;
  w->displayId = d.id;
  Win* raw = w.get();
  g_wins[hwnd] = std::move(w);
  g_outputs[d.id] = hwnd;
  ShowWindow(hwnd, SW_SHOWNOACTIVATE);
  createWebView(raw);
}
void closeOutputWindow(const std::string& displayId, bool intentional) {
  auto it = g_outputs.find(displayId);
  if (it == g_outputs.end()) return;
  HWND hwnd = it->second;
  g_outputs.erase(it);
  if (Win* w = winOf(hwnd)) w->intentionalClose = intentional;
  DestroyWindow(hwnd);  // WM_DESTROY cleans g_wins
}
void reconcileOutputs() {
  std::set<std::string> present;
  for (auto& d : g_displays) present.insert(d.id);
  std::set<std::string> wanted;
  bool blackout = g_hasState && g_lastState.find("blackout") &&
                  g_lastState.find("blackout")->asBool(false);
  if (g_identifyUntil > nowMs())
    wanted = present;
  else if (!blackout)
    wanted = g_desiredOutputs;
  std::vector<std::string> toClose;
  for (auto& kv : g_outputs)
    if (!wanted.count(kv.first) || !present.count(kv.first))
      toClose.push_back(kv.first);
  for (auto& id : toClose) closeOutputWindow(id, true);
  for (auto& id : wanted) {
    if (!present.count(id) || g_outputs.count(id)) continue;
    const Display* d = displayById(id);
    if (d && !d->fake) openOutputWindow(*d);
  }
  for (auto& kv : g_outputs) {
    const Display* d = displayById(kv.first);
    if (d)
      SetWindowPos(kv.second, nullptr, d->phys.left, d->phys.top,
                   d->phys.right - d->phys.left,
                   d->phys.bottom - d->phys.top,
                   SWP_NOZORDER | SWP_NOACTIVATE);
  }
}
void stopIdentify() { g_identifyUntil = 0; }
double startIdentify(double durationMs) {
  double ms = std::min(15000.0, std::max(500.0,
                                         durationMs > 0 ? durationMs
                                                        : 4000));
  g_identifyUntil = nowMs() + ms;
  reconcileOutputs();
  return g_identifyUntil;
}
void broadcastDisplays() {
  g_displays = enumerateDisplays();
  if (Win* c = controlWin(); c && c->ready)
    sendEvent1(c, "displays-changed", serializeDisplays());
  reconcileOutputs();
  syncMpv();
}
void deliverProjectFile(const std::string& utf8Path) {
  if (utf8Path.empty()) return;
  Win* c = controlWin();
  if (c && c->ready) {
    Value payload = projectPayload(widen(utf8Path));
    if (!payload.isNull()) sendEvent1(c, "open-project-file", payload);
    if (IsIconic(g_control)) ShowWindow(g_control, SW_RESTORE);
    SetForegroundWindow(g_control);
  } else {
    g_pendingProject = utf8Path;
  }
}

/* ---------------- bridge dispatch ---------------- */

void dispatch(Win* sender, const Value& msg) {
  const Value* methodV = msg.find("method");
  if (!methodV || !methodV->isStr()) return;
  std::string method = methodV->asStr();
  const Value* argsV = msg.find("args");
  Value args = (argsV && argsV->isArr()) ? *argsV : Value::array();
  auto arg = [&](size_t i) -> Value {
    return i < args.arr.size() ? args.arr[i] : Value();
  };
  const Value* idV = msg.find("id");
  bool isInvoke = idV && idV->isNum();
  double invokeId = isInvoke ? idV->num : 0;
  auto reply = [&](Value result) {
    if (isInvoke) replyInvoke(sender, invokeId, true, std::move(result));
  };
  // Sender validation parity with main.js: only the control window
  // may drive the show; an output window may only close itself.
  if (method == "output-close-request") {
    std::string id = arg(0).asStr();
    if (sender->control || sender->displayId != id) return;
    g_desiredOutputs.erase(id);
    if (g_identifyUntil > nowMs()) stopIdentify();
    closeOutputWindow(id, true);
    reconcileOutputs();
    if (Win* c = controlWin())
      sendEvent1(c, "output-closed", Value(id));
    syncMpv();
    return;
  }
  if (!sender->control) {
    if (isInvoke) reply(Value());
    return;
  }
  if (method == "get-displays") {
    g_displays = enumerateDisplays();
    reply(serializeDisplays());
  } else if (method == "window-control") {
    std::string action = arg(0).asStr();
    if (action == "minimize")
      ShowWindow(g_control, SW_MINIMIZE);
    else if (action == "maximize")
      ShowWindow(g_control,
                 IsZoomed(g_control) ? SW_RESTORE : SW_MAXIMIZE);
    else if (action == "close")
      PostMessageW(g_control, WM_CLOSE, 0, 0);
  } else if (method == "window-drag-start") {
    if (!IsZoomed(g_control)) {
      ReleaseCapture();
      SendMessageW(g_control, WM_NCLBUTTONDOWN, HTCAPTION, 0);
    }
  } else if (method == "confirm-close") {
    g_allowClose = true;
    g_closePending = false;
    PostMessageW(g_control, WM_CLOSE, 0, 0);
  } else if (method == "sync-outputs") {
    g_desiredOutputs.clear();
    if (arg(0).isArr())
      for (auto& v : arg(0).arr) g_desiredOutputs.insert(v.asStr());
    reconcileOutputs();
    syncMpv();
  } else if (method == "program-state") {
    Value state = arg(0);
    if (!state.isObj()) return;
    g_lastState = state;
    g_hasState = true;
    bool blackout = state.find("blackout") &&
                    state.find("blackout")->asBool(false);
    if (static_cast<int>(blackout) != g_lastBlackout) {
      g_lastBlackout = blackout;
      reconcileOutputs();  // close output -> desktop, never black cover
    }
    if (const Value* epoch = state.find("coreEpoch")) {
      if (g_hasEpoch && epoch->asNum() != g_lastEpoch) {
        stopAllMpv();
        reconcileOutputs();
      }
      g_hasEpoch = true;
      g_lastEpoch = epoch->asNum();
    }
    sendProgramToOutputs();
    syncMpv();
    sendProgramToOutputs();  // unconfirmed layers: browser core first
  } else if (method == "mpv-status") {
    reply(mpvStatusPayload());
  } else if (method == "texture-rects") {
    // texture core hidden (was laggier); grab-frame preview stays
  } else if (method == "identify-displays") {
    reply(Value(startIdentify(arg(0).asNum(4000))));
  } else if (method == "import-media") {
    reply(doImportMedia());
  } else if (method == "read-audio-file") {
    reply(doReadAudioFile(arg(0).asStr()));
  } else if (method == "read-doc-raw") {
    bool deferred = false;
    Value r = doReadDocRaw(sender, invokeId, arg(0).asStr(), deferred);
    if (!deferred) reply(std::move(r));
  } else if (method == "show-item-in-folder") {
    reply(doShowItemInFolder(arg(0).asStr()));
  } else if (method == "save-project") {
    reply(doSaveProject(arg(0).asStr(), arg(1).asStr(),
                        arg(2).asStr()));
  } else if (method == "open-project") {
    reply(doOpenProject());
  } else if (method == "get-pending-project") {
    if (g_pendingProject.empty()) {
      reply(Value());
    } else {
      std::string p = g_pendingProject;
      g_pendingProject.clear();
      reply(projectPayload(widen(p)));
    }
  } else if (method == "package-project") {
    reply(doPackageProject(arg(0).asStr(), arg(1)));
  } else if (method == "check-files") {
    reply(doCheckFiles(arg(0)));
  } else if (method == "pick-relink-folder") {
    reply(doPickRelinkFolder());
  } else if (method == "backup-project") {
    reply(doBackupProject(arg(0).asStr()));
  } else if (method == "list-backups") {
    reply(doListBackups());
  } else if (method == "read-backup") {
    reply(doReadBackup(arg(0).asStr()));
  } else if (method == "save-text-file") {
    reply(doSaveTextFile(arg(0)));
  } else if (isInvoke) {
    replyInvoke(sender, invokeId, false, Value(),
                "unknown method: " + method);
  }
}

/* ---------------- native file drag-drop ----------------
   WebView2 HTML5 drop gives File objects without paths. Intercept
   OS file drops (CF_HDROP) on the WebView2 child window and push
   real paths; every other drag (internal preset/media drags) is
   forwarded to WebView2's own drop target untouched. */

class DropTarget : public IDropTarget {
 public:
  explicit DropTarget(HWND control) : control_(control) {}
  void setOriginal(IDropTarget* orig) { original_ = orig; }
  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (riid == IID_IUnknown || riid == IID_IDropTarget) {
      *ppv = this;
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return ++ref_; }
  STDMETHODIMP_(ULONG) Release() override {
    ULONG r = --ref_;
    if (r == 0) delete this;
    return r;
  }
  static bool hasFiles(IDataObject* data) {
    FORMATETC fmt{CF_HDROP, nullptr, DVASPECT_CONTENT, -1,
                  TYMED_HGLOBAL};
    return data && data->QueryGetData(&fmt) == S_OK;
  }
  STDMETHODIMP DragEnter(IDataObject* data, DWORD keys, POINTL pt,
                         DWORD* effect) override {
    files_ = hasFiles(data);
    if (files_) {
      *effect = DROPEFFECT_COPY;
      return S_OK;
    }
    if (original_) return original_->DragEnter(data, keys, pt, effect);
    *effect = DROPEFFECT_NONE;
    return S_OK;
  }
  STDMETHODIMP DragOver(DWORD keys, POINTL pt, DWORD* effect) override {
    if (files_) {
      *effect = DROPEFFECT_COPY;
      return S_OK;
    }
    if (original_) return original_->DragOver(keys, pt, effect);
    *effect = DROPEFFECT_NONE;
    return S_OK;
  }
  STDMETHODIMP DragLeave() override {
    if (!files_ && original_) return original_->DragLeave();
    files_ = false;
    return S_OK;
  }
  STDMETHODIMP Drop(IDataObject* data, DWORD keys, POINTL pt,
                    DWORD* effect) override {
    if (!hasFiles(data)) {
      files_ = false;
      if (original_) return original_->Drop(data, keys, pt, effect);
      *effect = DROPEFFECT_NONE;
      return S_OK;
    }
    files_ = false;
    *effect = DROPEFFECT_COPY;
    FORMATETC fmt{CF_HDROP, nullptr, DVASPECT_CONTENT, -1,
                  TYMED_HGLOBAL};
    STGMEDIUM medium{};
    if (FAILED(data->GetData(&fmt, &medium))) return S_OK;
    HDROP drop = static_cast<HDROP>(medium.hGlobal);
    UINT count = DragQueryFileW(drop, 0xFFFFFFFF, nullptr, 0);
    Value paths = Value::array();
    for (UINT i = 0; i < count; ++i) {
      UINT len = DragQueryFileW(drop, i, nullptr, 0);
      std::wstring p(len, L'\0');
      DragQueryFileW(drop, i, p.data(), len + 1);
      // folder drops expand recursively (renderer did this via
      // webkitGetAsEntry in the Electron build)
      std::error_code ec;
      if (fs::is_directory(fs::path(p), ec)) {
        try {
          for (auto& entry :
               fs::recursive_directory_iterator(fs::path(p), ec)) {
            std::error_code ec2;
            if (entry.is_regular_file(ec2))
              paths.push(Value(narrow(entry.path().wstring())));
            if (paths.arr.size() >= 5000) break;
          }
        } catch (...) { /* unreadable subfolder: keep what we have */ }
      } else {
        paths.push(Value(narrow(p)));
      }
    }
    ReleaseStgMedium(&medium);
    POINT client{pt.x, pt.y};
    ScreenToClient(control_, &client);
    double scale = GetDpiForWindow(control_) / 96.0;
    if (scale <= 0) scale = 1;
    if (Win* c = controlWin()) {
      Value args = Value::array();
      args.push(std::move(paths));
      args.push(Value(client.x / scale));
      args.push(Value(client.y / scale));
      sendEvent(c, "drop-files", std::move(args));
    }
    return S_OK;
  }

 private:
  std::atomic<ULONG> ref_{1};
  HWND control_;
  ComPtr<IDropTarget> original_;
  bool files_ = false;
};
DropTarget* g_dropTarget = nullptr;

void installDropTarget() {
  // Find the WebView2 child window (largest Chrome_* child).
  struct Ctx {
    HWND best = nullptr;
    long long area = 0;
  } ctx;
  EnumChildWindows(
      g_control,
      [](HWND child, LPARAM lp) -> BOOL {
        auto* ctx = reinterpret_cast<Ctx*>(lp);
        wchar_t cls[128] = {};
        GetClassNameW(child, cls, 128);
        if (wcsstr(cls, L"Chrome") == nullptr) return TRUE;
        RECT r{};
        GetWindowRect(child, &r);
        long long area = static_cast<long long>(r.right - r.left) *
                         (r.bottom - r.top);
        if (area > ctx->area) {
          ctx->area = area;
          ctx->best = child;
        }
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&ctx));
  if (!ctx.best) return;
  if (!g_dropTarget) g_dropTarget = new DropTarget(g_control);
  // Keep WebView2's own target for internal HTML5 drags. On repeat
  // navigation the prop already points at us; never self-forward.
  auto* orig = reinterpret_cast<IDropTarget*>(
      GetPropW(ctx.best, L"OleDropTargetInterface"));
  if (orig && orig != static_cast<IDropTarget*>(g_dropTarget))
    g_dropTarget->setOriginal(orig);
  RevokeDragDrop(ctx.best);
  RegisterDragDrop(ctx.best, g_dropTarget);
}

/* ---------------- WebView2 windows ---------------- */

std::wstring fileUrlFor(const std::wstring& path) {
  std::string p = narrow(path);
  std::string url = "file:///";
  for (char c : p) {
    if (c == '\\') url += '/';
    else if (c == ' ') url += "%20";
    else if (c == '#') url += "%23";
    else if (c == '?') url += "%3F";
    else url += c;
  }
  return widen(url);
}

void createWebView(Win* w) {
  if (!g_env || w->controller) return;
  HWND hwnd = w->hwnd;
  startupLog(std::string("createWebView ") +
             (w->control ? "control" : "output"));
  auto handler =
      Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
          [hwnd](HRESULT hr, ICoreWebView2Controller* controller)
              -> HRESULT {
            Win* w = winOf(hwnd);
            startupLog("controller completed hr=" + hrStr(hr) +
                       (controller ? " controller=ok" : " controller=null"));
            if (!w) return S_OK;
            if (FAILED(hr) || !controller) {
              if (w->control)
                startupFail(
                    L"界面窗口创建失败（WebView2 控制器错误 " +
                    widen(hrStr(hr)) +
                    L"）。\n请确认 Microsoft Edge WebView2 Runtime "
                    L"已安装且没有被禁用，然后重新打开。");
              return S_OK;
            }
            w->controller = controller;
            controller->get_CoreWebView2(&w->webview);
            if (!w->webview) return S_OK;
            ComPtr<ICoreWebView2Settings> settings;
            if (SUCCEEDED(w->webview->get_Settings(&settings)) &&
                settings) {
              settings->put_IsScriptEnabled(TRUE);
              settings->put_IsWebMessageEnabled(TRUE);
              settings->put_AreDefaultScriptDialogsEnabled(TRUE);
              settings->put_IsStatusBarEnabled(FALSE);
              settings->put_AreDevToolsEnabled(FALSE);
              settings->put_IsZoomControlEnabled(FALSE);
              settings->put_IsBuiltInErrorPageEnabled(FALSE);
            }
            RECT client{};
            GetClientRect(hwnd, &client);
            controller->put_Bounds(client);
            controller->put_IsVisible(TRUE);
            auto msgHandler =
                Callback<ICoreWebView2WebMessageReceivedEventHandler>(
                    [hwnd](ICoreWebView2*,
                           ICoreWebView2WebMessageReceivedEventArgs*
                               args) -> HRESULT {
                      Win* w = winOf(hwnd);
                      if (!w || !args) return S_OK;
                      LPWSTR raw = nullptr;
                      if (FAILED(args->get_WebMessageAsJson(&raw)) ||
                          !raw)
                        return S_OK;
                      std::string text = narrow(raw);
                      CoTaskMemFree(raw);
                      Value msg;
                      std::string err;
                      if (!adou::json::parse(text, msg, err))
                        return S_OK;
                      if (msg.isStr()) {  // bridge posts JSON string
                        Value inner;
                        if (!adou::json::parse(msg.str, inner, err))
                          return S_OK;
                        msg = std::move(inner);
                      }
                      dispatch(w, msg);
                      return S_OK;
                    });
            w->msgHandler = msgHandler;
            w->webview->add_WebMessageReceived(msgHandler.Get(),
                                               &w->msgToken);
            auto navHandler =
                Callback<ICoreWebView2NavigationCompletedEventHandler>(
                    [hwnd](ICoreWebView2*,
                           ICoreWebView2NavigationCompletedEventArgs*
                               args) -> HRESULT {
                      Win* w = winOf(hwnd);
                      BOOL navOk = FALSE;
                      COREWEBVIEW2_WEB_ERROR_STATUS navErr =
                          COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN;
                      if (args) {
                        args->get_IsSuccess(&navOk);
                        args->get_WebErrorStatus(&navErr);
                      }
                      startupLog(
                          std::string("navigation completed success=") +
                          (navOk ? "1" : "0") + " webError=" +
                          std::to_string(static_cast<int>(navErr)));
                      if (!w) return S_OK;
                      if (!navOk && w->control) {
                        startupFail(
                            L"界面文件加载失败（错误码 " +
                            std::to_wstring(static_cast<int>(navErr)) +
                            L"）。\n请确认 renderer 文件夹和 "
                            L"AdouPlay.exe 放在一起、没有被杀毒软件"
                            L"拦截，然后重新打开。");
                        return S_OK;
                      }
                      w->ready = true;
                      if (w->control) {
                        g_controlReady = true;
                        installDropTarget();
                        broadcastDisplays();
                        if (!g_pendingProject.empty()) {
                          std::string p = g_pendingProject;
                          g_pendingProject.clear();
                          Value payload = projectPayload(widen(p));
                          if (!payload.isNull())
                            sendEvent1(w, "open-project-file", payload);
                        }
                        if (g_closePending && !g_allowClose)
                          sendEvent(w, "close-requested",
                                    Value::array());
                      } else {
                        if (g_hasState)
                          sendEvent1(w, "program-state",
                                     effectiveProgramState(
                                         w->displayId));
                        syncMpv();
                      }
                      return S_OK;
                    });
            w->navHandler = navHandler;
            w->webview->add_NavigationCompleted(navHandler.Get(),
                                                &w->navToken);
            auto failHandler =
                Callback<ICoreWebView2ProcessFailedEventHandler>(
                    [hwnd](ICoreWebView2*,
                           ICoreWebView2ProcessFailedEventArgs*)
                        -> HRESULT {
                      Win* w = winOf(hwnd);
                      if (!w) return S_OK;
                      if (w->control) {
                        g_controlReady = false;
                        g_controlFailed = true;
                        if (g_closePending) {
                          g_allowClose = true;
                          PostMessageW(hwnd, WM_CLOSE, 0, 0);
                        }
                      } else if (!w->intentionalClose) {
                        // output renderer died: close + notify like
                        // an external close, never leave a black
                        // window occupying the display
                        PostMessageW(hwnd, WM_CLOSE, 0, 0);
                      }
                      startupLog("webview process failed");
                      return S_OK;
                    });
            w->failHandler = failHandler;
            w->webview->add_ProcessFailed(failHandler.Get(),
                                          &w->failToken);
            // Inject bridge before any page script, then navigate.
            std::wstring page = w->control
                ? joinPath(g_appRoot, L"renderer\\index.html")
                : joinPath(g_appRoot, L"renderer\\output.html");
            std::wstring url = fileUrlFor(page);
            if (!w->control)
              url += L"?displayId=" + widen(w->displayId);
            auto scriptHandler = Callback<
                ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler>(
                [hwnd, url](HRESULT hr, LPCWSTR) -> HRESULT {
                  startupLog("bridge script injected hr=" + hrStr(hr));
                  Win* w = winOf(hwnd);
                  if (w && w->webview) {
                    HRESULT navHr = w->webview->Navigate(url.c_str());
                    startupLog("Navigate hr=" + hrStr(navHr) +
                               " url=" + narrow(url));
                  }
                  return S_OK;
                });
            w->scriptHandler = scriptHandler;
            w->webview->AddScriptToExecuteOnDocumentCreated(
                widen(g_bridgeScript).c_str(), scriptHandler.Get());
            startupLog("controller ready, bridge injected, navigating");
            return S_OK;
          });
  w->controllerHandler = handler;
  HRESULT hr = g_env->CreateCoreWebView2Controller(hwnd, handler.Get());
  startupLog("CreateCoreWebView2Controller hr=" + hrStr(hr));
  if (FAILED(hr) && w->control)
    startupFail(L"界面窗口创建失败（" + widen(hrStr(hr)) +
                L"）。\n请确认 Microsoft Edge WebView2 Runtime "
                L"已安装，然后重新打开。");
}

/* ---------------- window procedures ---------------- */

void resizeWebView(HWND hwnd) {
  Win* w = winOf(hwnd);
  if (!w || !w->controller) return;
  RECT client{};
  GetClientRect(hwnd, &client);
  w->controller->put_Bounds(client);
}

LRESULT CALLBACK ControlWndProc(HWND hwnd, UINT msg, WPARAM wp,
                                LPARAM lp) {
  switch (msg) {
    case WM_NCCALCSIZE:
      if (wp) return 0;  // frameless: client fills the window
      break;
    case WM_NCHITTEST: {
      if (IsZoomed(hwnd)) return HTCLIENT;
      POINT pt{GET_X_LPARAM(lp), GET_Y_LPARAM(lp)};
      RECT r{};
      GetWindowRect(hwnd, &r);
      int edge = static_cast<int>(8 * GetDpiForWindow(hwnd) / 96.0);
      bool left = pt.x < r.left + edge;
      bool right = pt.x >= r.right - edge;
      bool top = pt.y < r.top + edge;
      bool bottom = pt.y >= r.bottom - edge;
      if (top && left) return HTTOPLEFT;
      if (top && right) return HTTOPRIGHT;
      if (bottom && left) return HTBOTTOMLEFT;
      if (bottom && right) return HTBOTTOMRIGHT;
      if (left) return HTLEFT;
      if (right) return HTRIGHT;
      if (top) return HTTOP;
      if (bottom) return HTBOTTOM;
      return HTCLIENT;
    }
    case WM_GETMINMAXINFO: {
      auto* mmi = reinterpret_cast<MINMAXINFO*>(lp);
      double scale = GetDpiForWindow(hwnd) / 96.0;
      if (scale <= 0) scale = 1;
      mmi->ptMinTrackSize.x = static_cast<LONG>(1180 * scale);
      mmi->ptMinTrackSize.y = static_cast<LONG>(720 * scale);
      HMONITOR mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
      MONITORINFO mi{};
      mi.cbSize = sizeof(mi);
      if (GetMonitorInfoW(mon, &mi)) {
        mmi->ptMaxPosition.x = mi.rcWork.left - mi.rcMonitor.left;
        mmi->ptMaxPosition.y = mi.rcWork.top - mi.rcMonitor.top;
        mmi->ptMaxSize.x = mi.rcWork.right - mi.rcWork.left;
        mmi->ptMaxSize.y = mi.rcWork.bottom - mi.rcWork.top;
      }
      return 0;
    }
    case WM_SIZE:
      resizeWebView(hwnd);
      return 0;
    case WM_MOVE:
      if (Win* w = winOf(hwnd); w && w->controller)
        w->controller->NotifyParentWindowPositionChanged();
      return 0;
    case WM_DPICHANGED: {
      RECT* suggested = reinterpret_cast<RECT*>(lp);
      SetWindowPos(hwnd, nullptr, suggested->left, suggested->top,
                   suggested->right - suggested->left,
                   suggested->bottom - suggested->top,
                   SWP_NOZORDER | SWP_NOACTIVATE);
      resizeWebView(hwnd);
      return 0;
    }
    case WM_DISPLAYCHANGE:
    case WM_DEVICECHANGE:
      broadcastDisplays();
      return 0;
    case WM_TIMER:
      if (wp == 1) {
        if (g_identifyUntil && g_identifyUntil <= nowMs()) {
          stopIdentify();
          reconcileOutputs();
          syncMpv();
        }
        mpvTick();
      }
      return 0;
    case WM_APP_MPV_LINE: {
      auto* line = reinterpret_cast<std::string*>(lp);
      handleMpvLine(static_cast<unsigned long long>(wp), *line);
      delete line;
      return 0;
    }
    case WM_APP_ASYNC_REPLY: {
      auto* r = reinterpret_cast<AsyncReply*>(lp);
      if (Win* w = winOf(r->hwnd))
        replyInvoke(w, r->id, true, std::move(r->result));
      delete r;
      return 0;
    }
    case WM_COPYDATA: {
      auto* cds = reinterpret_cast<COPYDATASTRUCT*>(lp);
      std::string path;
      if (cds && cds->lpData && cds->cbData > 0)
        path.assign(static_cast<const char*>(cds->lpData),
                    cds->cbData);
      if (!path.empty())
        deliverProjectFile(path);
      else {
        if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
        SetForegroundWindow(hwnd);
      }
      return TRUE;
    }
    case WM_CLOSE:
      if (g_allowClose || g_controlFailed ||
          (g_closePending && g_controlFailed)) {
        DestroyWindow(hwnd);
        return 0;
      }
      // Ask the renderer (unsaved-changes prompt); it replies with
      // confirm-close. Never trap the user: renderer death above
      // lets the next close through.
      g_closePending = true;
      if (g_controlReady) {
        if (Win* w = winOf(hwnd))
          sendEvent(w, "close-requested", Value::array());
        SetForegroundWindow(hwnd);
      }
      return 0;
    case WM_DESTROY: {
      KillTimer(hwnd, 1);
      stopAllMpv();
      std::vector<std::string> ids;
      for (auto& kv : g_outputs) ids.push_back(kv.first);
      for (auto& id : ids) closeOutputWindow(id, true);
      g_wins.erase(hwnd);
      g_control = nullptr;
      PostQuitMessage(0);
      return 0;
    }
    default:
      break;
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}

LRESULT CALLBACK OutputWndProc(HWND hwnd, UINT msg, WPARAM wp,
                               LPARAM lp) {
  switch (msg) {
    case WM_SIZE:
      resizeWebView(hwnd);
      return 0;
    case WM_MOVE:
      if (Win* w = winOf(hwnd); w && w->controller)
        w->controller->NotifyParentWindowPositionChanged();
      return 0;
    case WM_CLOSE: {
      Win* w = winOf(hwnd);
      if (w && !w->intentionalClose) {
        // External close (Alt+F4 / renderer death): cancel this
        // output, tell the control window, reconcile the rest.
        std::string id = w->displayId;
        g_desiredOutputs.erase(id);
        if (g_identifyUntil > nowMs()) stopIdentify();
        closeOutputWindow(id, true);
        reconcileOutputs();
        if (Win* c = controlWin())
          sendEvent1(c, "output-closed", Value(id));
        syncMpv();
        return 0;
      }
      DestroyWindow(hwnd);
      return 0;
    }
    case WM_DESTROY: {
      Win* w = winOf(hwnd);
      if (w) {
        auto it = g_outputs.find(w->displayId);
        if (it != g_outputs.end() && it->second == hwnd)
          g_outputs.erase(it);
      }
      g_wins.erase(hwnd);
      return 0;
    }
    default:
      break;
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}

LRESULT CALLBACK MpvChildWndProc(HWND hwnd, UINT msg, WPARAM wp,
                                 LPARAM lp) {
  if (msg == WM_ERASEBKGND) {
    RECT r{};
    GetClientRect(hwnd, &r);
    FillRect(reinterpret_cast<HDC>(wp), &r,
             static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH)));
    return 1;
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}

/* ---------------- startup ---------------- */

std::string projectPathFromArgv(int argc, wchar_t** argv) {
  for (int i = 1; i < argc; ++i) {
    std::wstring a = argv[i];
    if (a.empty() || a[0] == L'-') continue;
    std::string ext = lowerExt(a);
    if (ext != ".json" && ext != ".adouplay" && ext != ".stageplay")
      continue;
    if (lowerExt(fs::path(a).filename().wstring()) == ".json" &&
        narrow(fs::path(a).filename().wstring()) == "package.json")
      continue;
    if (fileExists(a)) return narrow(a);
  }
  return "";
}

void registerFileAssociations() {
  // Only from the packaged layout (exe beside renderer/), so a dev
  // build does not steal the association. HKCU, same as Electron.
  if (g_appRoot != g_exeDir) return;
  wchar_t exeBuf[MAX_PATH * 2];
  DWORD n = GetModuleFileNameW(nullptr, exeBuf, MAX_PATH * 2);
  std::wstring exe(exeBuf, n);
  auto setReg = [](const std::wstring& key, const std::wstring& name,
                   const std::wstring& value) {
    HKEY h = nullptr;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, key.c_str(), 0, nullptr, 0,
                        KEY_SET_VALUE, nullptr, &h, nullptr) ==
        ERROR_SUCCESS) {
      RegSetValueExW(h, name.empty() ? nullptr : name.c_str(), 0, REG_SZ,
                     reinterpret_cast<const BYTE*>(value.c_str()),
                     static_cast<DWORD>((value.size() + 1) *
                                        sizeof(wchar_t)));
      RegCloseKey(h);
    }
  };
  const std::wstring progId = L"AdouPlay.Project";
  setReg(L"Software\\Classes\\" + progId, L"", L"AdouPlay 工程");
  setReg(L"Software\\Classes\\" + progId + L"\\DefaultIcon", L"",
         exe + L",0");
  setReg(L"Software\\Classes\\" + progId + L"\\shell\\open\\command", L"",
         L"\"" + exe + L"\" \"%1\"");
  setReg(L"Software\\Classes\\.adouplay", L"", progId);
  // .json: OpenWith candidate only, never steal the default
  HKEY h = nullptr;
  if (RegCreateKeyExW(HKEY_CURRENT_USER,
                      L"Software\\Classes\\.json\\OpenWithProgids", 0,
                      nullptr, 0, KEY_SET_VALUE, nullptr, &h,
                      nullptr) == ERROR_SUCCESS) {
    RegSetValueExW(h, progId.c_str(), 0, REG_NONE, nullptr, 0);
    RegCloseKey(h);
  }
  setReg(L"Software\\Classes\\Applications\\AdouPlay.exe\\shell\\open\\command",
         L"", L"\"" + exe + L"\" \"%1\"");
  setReg(L"Software\\Classes\\Applications\\AdouPlay.exe\\SupportedTypes",
         L".json", L"");
  setReg(L"Software\\Classes\\Applications\\AdouPlay.exe\\SupportedTypes",
         L".adouplay", L"");
}

bool findAppRoot() {
  std::vector<std::wstring> candidates = {
      g_exeDir,
      fs::path(g_exeDir).parent_path().wstring(),
      fs::path(g_exeDir).parent_path().parent_path().wstring(),
      fs::path(g_exeDir)
          .parent_path()
          .parent_path()
          .parent_path()
          .wstring(),
  };
  wchar_t cwd[MAX_PATH * 2];
  if (GetCurrentDirectoryW(MAX_PATH * 2, cwd)) candidates.push_back(cwd);
  for (auto& c : candidates) {
    if (c.empty()) continue;
    startupLog("appRoot candidate: " + narrow(c));
    if (fileExists(joinPath(c, L"renderer\\index.html")) &&
        fileExists(joinPath(c, L"native-shell\\bridge\\playout-bridge.js"))) {
      g_appRoot = c;
      return true;
    }
    if (fileExists(joinPath(c, L"renderer\\index.html")) &&
        fileExists(joinPath(c, L"bridge\\playout-bridge.js"))) {
      g_appRoot = c;
      return true;
    }
  }
  return false;
}
std::wstring bridgePath() {
  std::wstring a = joinPath(g_appRoot, L"bridge\\playout-bridge.js");
  if (fileExists(a)) return a;
  return joinPath(g_appRoot, L"native-shell\\bridge\\playout-bridge.js");
}
void findMpvExe() {
  std::vector<std::wstring> candidates = {
      joinPath(g_exeDir, L"mpv\\mpv.exe"),
      joinPath(g_appRoot, L"mpv\\mpv.exe"),
      joinPath(g_appRoot, L"vendor\\mpv\\mpv.exe"),
      joinPath(g_exeDir, L"vendor\\mpv\\mpv.exe"),
      joinPath(g_exeDir, L"mpv.exe"),
  };
  for (auto& c : candidates)
    if (fileExists(c)) {
      g_mpvExe = c;
      return;
    }
  g_mpvExe = candidates[0];
}

// WebView2 environment creation. Deliberately passes nullptr
// options: the previous build handed the loader a
// CoreWebView2EnvironmentOptions object built on the cross-compile
// WRL shim, whose QueryInterface returned E_NOINTERFACE for
// IID_IUnknown, and CreateCoreWebView2EnvironmentWithOptions
// failed synchronously on the real machine ("WebView2 初始化
// 失败"). Browser arguments go through the loader's documented
// environment variable instead, which needs no COM object.
bool createEnvironment() {
  // Pre-check the runtime so "runtime missing" is reported as
  // itself, not as a generic init failure.
  LPWSTR version = nullptr;
  HRESULT vhr =
      GetAvailableCoreWebView2BrowserVersionString(nullptr, &version);
  startupLog("WebView2 runtime check hr=" + hrStr(vhr) + " version=" +
             (version ? narrow(version) : std::string("(none)")));
  if (version) CoTaskMemFree(version);
  if (FAILED(vhr)) {
    startupFail(
        L"这台电脑没有可用的 Microsoft Edge WebView2 Runtime（" +
        widen(hrStr(vhr)) +
        L"），AdouPlay 小外壳版打不开。\nWindows 11 自带；"
        L"Windows 10 请安装 WebView2 Runtime 后再打开。");
    return false;
  }
  wchar_t existing[1024] = {};
  DWORD n = GetEnvironmentVariableW(
      L"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", existing, 1024);
  std::wstring args = n ? existing : L"";
  if (args.find(L"autoplay-policy") == std::wstring::npos) {
    if (!args.empty()) args += L" ";
    args += L"--autoplay-policy=no-user-gesture-required "
            L"--enable-gpu-rasterization --enable-zero-copy";
    SetEnvironmentVariableW(L"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                            args.c_str());
  }
  startupLog("browser arguments: " + narrow(args));
  auto handler =
      Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
          [](HRESULT hr, ICoreWebView2Environment* env) -> HRESULT {
            startupLog("environment completed hr=" + hrStr(hr) +
                       (env ? " env=ok" : " env=null"));
            if (FAILED(hr) || !env) {
              if (!g_envRetriedAltData) {
                // Profile folder may be locked/corrupt/unwritable:
                // retry once with a fresh folder under %TEMP%.
                g_envRetriedAltData = true;
                wchar_t tempBuf[MAX_PATH] = {};
                GetTempPathW(MAX_PATH, tempBuf);
                g_webViewData =
                    joinPath(tempBuf, L"AdouPlayWebView2Data");
                startupLog("retrying environment, userData=" +
                           narrow(g_webViewData));
                if (!createEnvironment()) PostQuitMessage(1);
                return S_OK;
              }
              startupFail(
                  L"WebView2 初始化失败（" + widen(hrStr(hr)) +
                  L"）。\n请确认 WebView2 Runtime 已安装、"
                  L"杀毒软件没有拦截，然后重新打开。");
              PostQuitMessage(1);
              return S_OK;
            }
            g_env = env;
            std::vector<HWND> hwnds;
            for (auto& kv : g_wins) hwnds.push_back(kv.first);
            for (HWND hwnd : hwnds)
              if (Win* w = winOf(hwnd)) createWebView(w);
            return S_OK;
          });
  g_envHandler = handler;  // keep alive past this call
  std::error_code ec;
  fs::create_directories(fs::path(g_webViewData), ec);
  startupLog("CreateCoreWebView2EnvironmentWithOptions userData=" +
             narrow(g_webViewData) + " options=nullptr");
  HRESULT hr = CreateCoreWebView2EnvironmentWithOptions(
      nullptr, g_webViewData.c_str(), nullptr, handler.Get());
  startupLog("CreateCoreWebView2EnvironmentWithOptions sync hr=" +
             hrStr(hr));
  if (FAILED(hr)) {
    if (!g_envRetriedAltData) {
      g_envRetriedAltData = true;
      wchar_t tempBuf[MAX_PATH] = {};
      GetTempPathW(MAX_PATH, tempBuf);
      g_webViewData = joinPath(tempBuf, L"AdouPlayWebView2Data");
      startupLog("sync failure, retrying userData=" +
                 narrow(g_webViewData));
      return createEnvironment();
    }
    startupFail(L"WebView2 初始化失败（" + widen(hrStr(hr)) +
                L"）。\n请确认 WebView2 Runtime 已安装、"
                L"杀毒软件没有拦截，然后重新打开。");
    return false;
  }
  return true;
}

}  // namespace

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE, PWSTR, int show) {
  g_inst = inst;
  g_exeDir = exeDir();
  startupLogInit(g_exeDir);
  {
    wchar_t exeBuf[MAX_PATH * 2] = {};
    GetModuleFileNameW(nullptr, exeBuf, MAX_PATH * 2);
    wchar_t cwdBuf[MAX_PATH * 2] = {};
    GetCurrentDirectoryW(MAX_PATH * 2, cwdBuf);
    startupLog("--- start pid=" +
               std::to_string(GetCurrentProcessId()) +
               " exe=" + narrow(exeBuf) + " cwd=" + narrow(cwdBuf) +
               " ---");
  }
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  HRESULT oleHr = OleInitialize(nullptr);
  startupLog("OleInitialize hr=" + hrStr(oleHr));
  if (FAILED(oleHr)) {
    HRESULT coHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    startupLog("CoInitializeEx(STA) hr=" + hrStr(coHr));
  }
  int argc = 0;
  wchar_t** argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  std::string projectArg = projectPathFromArgv(argc, argv);
  if (!projectArg.empty()) startupLog("project arg=" + projectArg);

  // Single instance: hand the project file to the running window
  // and bring it to front; never exit silently.
  HANDLE mutex = CreateMutexW(nullptr, FALSE,
                              L"AdouPlayNativeShellSingleInstance");
  DWORD mutexErr = GetLastError();
  startupLog(std::string("single-instance mutex ") +
             (mutex ? "ok" : "FAILED") + " lastError=" +
             std::to_string(mutexErr));
  if (mutex && mutexErr == ERROR_ALREADY_EXISTS) {
    HWND existing = FindWindowW(kControlClass, nullptr);
    startupLog(std::string("already running, existing window ") +
               (existing ? "found" : "NOT found"));
    if (existing) {
      COPYDATASTRUCT cds{};
      cds.dwData = 1;
      cds.cbData = static_cast<DWORD>(projectArg.size());
      cds.lpData = const_cast<char*>(projectArg.data());
      SendMessageW(existing, WM_COPYDATA, 0,
                   reinterpret_cast<LPARAM>(&cds));
      if (IsIconic(existing)) ShowWindow(existing, SW_RESTORE);
      SetForegroundWindow(existing);
    } else {
      startupFail(
          L"AdouPlay 已经在运行，但找不到它的窗口。\n"
          L"请在任务管理器里结束 AdouPlay.exe，再重新打开。");
    }
    return 0;
  }

  if (!findAppRoot()) {
    startupFail(
        L"找不到界面文件（renderer/index.html）。\n"
        L"请先把整个压缩包解压，再打开解压文件夹里的 "
        L"AdouPlay.exe，不要只拷贝 exe、不要在压缩包里直接双击。");
    return 1;
  }
  startupLog("appRoot=" + narrow(g_appRoot));
  if (!readFileBytes(bridgePath(), g_bridgeScript)) {
    startupFail(
        L"找不到 bridge/playout-bridge.js。\n"
        L"请先把整个压缩包解压，再打开解压文件夹里的 "
        L"AdouPlay.exe，不要只拷贝 exe。");
    return 1;
  }
  startupLog("bridge loaded bytes=" +
             std::to_string(g_bridgeScript.size()));
  // userData: keep the legacy folder if it exists (backups/logs),
  // else %APPDATA%\AdouPlay — same rule as the Electron build.
  PWSTR roaming = nullptr;
  std::wstring appData;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_RoamingAppData, 0,
                                     nullptr, &roaming)) &&
      roaming) {
    appData = roaming;
    CoTaskMemFree(roaming);
  }
  std::wstring legacy = joinPath(appData, L"StagePlay播控台");
  g_userData = appData.empty()
                   ? joinPath(g_exeDir, L"AdouPlayData")
                   : (fs::is_directory(fs::path(legacy))
                          ? legacy
                          : joinPath(appData, L"AdouPlay"));
  std::error_code ec;
  fs::create_directories(fs::path(g_userData), ec);
  if (!startupLogWritable(joinPath(g_userData, L".write-probe"))) {
    startupLog("userData not writable: " + narrow(g_userData) +
               ", falling back next to exe");
    g_userData = joinPath(g_exeDir, L"AdouPlayData");
    fs::create_directories(fs::path(g_userData), ec);
  } else {
    fs::remove(fs::path(joinPath(g_userData, L".write-probe")), ec);
  }
  startupLog("userData=" + narrow(g_userData));
  g_logDir = joinPath(g_userData, L"logs");
  fs::create_directories(fs::path(g_logDir), ec);
  g_diagLogPath = narrow(joinPath(g_logDir, L"mpv-diagnostic.log"));
  rotateLog(joinPath(g_logDir, L"mpv-diagnostic.log"));
  {
    auto size = fs::file_size(
        fs::path(joinPath(g_logDir, L"mpv-diagnostic.log")), ec);
    g_diagBytes = ec ? 0 : static_cast<long long>(size);
  }
  wchar_t tempBuf[MAX_PATH];
  GetTempPathW(MAX_PATH, tempBuf);
  g_previewDir = joinPath(
      tempBuf, L"adouplay-mpv-preview-" +
                   std::to_wstring(GetCurrentProcessId()));
  findMpvExe();
  diagLog("--- AdouPlay 原生小外壳诊断启动 pid=" +
          std::to_string(GetCurrentProcessId()) +
          " mpv=" + narrow(g_mpvExe) +
          " available=" + (mpvAvailable() ? "true" : "false") + " ---");
  g_pendingProject = projectArg;
  registerFileAssociations();
  g_displays = enumerateDisplays();
  startupLog("displays=" + std::to_string(g_displays.size()) +
             " mpv=" + narrow(g_mpvExe) + " mpvAvailable=" +
             (mpvAvailable() ? "1" : "0"));

  HICON icon = LoadIconW(inst, MAKEINTRESOURCEW(1));
  auto registerClass = [&](const wchar_t* name, WNDPROC proc,
                           HBRUSH bg) {
    WNDCLASSW wc{};
    wc.lpfnWndProc = proc;
    wc.hInstance = inst;
    wc.lpszClassName = name;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hIcon = icon;
    wc.hbrBackground = bg;
    if (!RegisterClassW(&wc))
      startupLog("RegisterClassW failed err=" +
                 std::to_string(GetLastError()));
  };
  registerClass(kControlClass, ControlWndProc,
                CreateSolidBrush(RGB(0x10, 0x12, 0x16)));
  registerClass(kOutputClass, OutputWndProc,
                static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH)));
  registerClass(kMpvChildClass, MpvChildWndProc,
                static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH)));

  RECT work{};
  SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
  int width = 1600, height = 980;
  int x = work.left + std::max(0L, (work.right - work.left - width) / 2);
  int y = work.top + std::max(0L, (work.bottom - work.top - height) / 2);
  g_control = CreateWindowExW(
      WS_EX_APPWINDOW, kControlClass, L"AdouPlay",
      WS_POPUP | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX |
          WS_SYSMENU | WS_CLIPCHILDREN,
      x, y, width, height, nullptr, nullptr, inst, nullptr);
  if (!g_control) {
    startupFail(L"主窗口创建失败（错误 " +
                std::to_wstring(GetLastError()) + L"）。");
    return 1;
  }
  startupLog("control window created");
  {
    auto w = std::make_unique<Win>();
    w->hwnd = g_control;
    w->control = true;
    g_wins[g_control] = std::move(w);
  }
  ShowWindow(g_control, show == SW_HIDE ? SW_SHOWNORMAL : show);
  UpdateWindow(g_control);
  SetTimer(g_control, 1, 100, nullptr);

  // WebView2 environment (system runtime; user data under
  // userData; nullptr options, see createEnvironment).
  g_webViewData = joinPath(g_userData, L"WebView2Native");
  if (!createEnvironment()) return 1;

  MSG msg;
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  startupLog("message loop ended wParam=" +
             std::to_string(static_cast<long long>(msg.wParam)));
  stopAllMpv();
  OleUninitialize();
  return static_cast<int>(msg.wParam);
}
#elif defined(_WIN32)
// Built without the WebView2 SDK (CI passes -DWEBVIEW2_SDK): stub so
// the target still links; the real host needs the SDK headers.
#define NOMINMAX
#include <windows.h>
int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
  MessageBoxW(nullptr, L"此构建缺少 WebView2 SDK，无法运行。",
              L"AdouPlay", MB_OK | MB_ICONERROR);
  return 1;
}
#endif
