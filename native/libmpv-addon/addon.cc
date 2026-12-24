// AdouPlay native libmpv texture core (v0.19.0, item 154).
// One decode per video layer: libmpv D3D11 render API draws into
// triple-buffered DXGI shared textures; Electron imports the NT
// handle and the same VideoFrame is drawn by canvas / monitor /
// output renderers. No CPU pixel copy, no repeated decode.
// The JS side only lets this core take over after a real frame has
// been imported AND drawn by a renderer; until then the old core
// keeps playing, so a failure here can never black the screen.
#define NAPI_VERSION 8
#include <node_api.h>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
// d3d10_1.h (ID3D10Multithread) must come before d3d11.h, otherwise
// the Windows SDK headers raise C1189.
#include <d3d10_1.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using Microsoft::WRL::ComPtr;

// ---- libmpv C API subset (dynamically loaded, LGPL DLL) ----
struct mpv_handle;
struct mpv_render_context;
struct mpv_event {
  int event_id;
  int error;
  uint64_t reply_userdata;
  void* data;
};
struct mpv_event_property {
  const char* name;
  int format;
  void* data;
};
struct mpv_event_end_file {
  int reason;
  int error;
  int64_t playlist_entry_id;
  int64_t playlist_insert_id;
  int playlist_insert_num_entries;
};
struct mpv_event_log_message {
  const char* prefix;
  const char* level;
  const char* text;
  int log_level;
};
struct mpv_render_param {
  int type;
  void* data;
};
struct mpv_d3d11_init_params { void* device; };
struct mpv_d3d11_fbo { void* tex; };

enum {
  MPV_EVENT_NONE = 0,
  MPV_EVENT_SHUTDOWN = 1,
  MPV_EVENT_LOG_MESSAGE = 2,
  MPV_EVENT_START_FILE = 6,
  MPV_EVENT_END_FILE = 7,
  MPV_EVENT_FILE_LOADED = 8,
  MPV_EVENT_IDLE = 11,
  MPV_EVENT_PLAYBACK_RESTART = 21,
  MPV_EVENT_PROPERTY_CHANGE = 22,
};
enum { MPV_FORMAT_NONE = 0, MPV_FORMAT_STRING = 1, MPV_FORMAT_FLAG = 3,
       MPV_FORMAT_INT64 = 4, MPV_FORMAT_DOUBLE = 5 };
enum {
  MPV_RENDER_PARAM_INVALID = 0,
  MPV_RENDER_PARAM_API_TYPE = 1,
  MPV_RENDER_PARAM_FLIP_Y = 4,
  MPV_RENDER_PARAM_ADVANCED_CONTROL = 10,
  MPV_RENDER_PARAM_D3D11_INIT_PARAMS = 21,
  MPV_RENDER_PARAM_D3D11_FBO = 22,
};
enum { MPV_RENDER_UPDATE_FRAME = 1 };

typedef mpv_handle* (*pfn_mpv_create)();
typedef int (*pfn_mpv_initialize)(mpv_handle*);
typedef void (*pfn_mpv_terminate_destroy)(mpv_handle*);
typedef int (*pfn_mpv_set_option_string)(mpv_handle*, const char*, const char*);
typedef int (*pfn_mpv_command)(mpv_handle*, const char**);
typedef int (*pfn_mpv_set_property_string)(mpv_handle*, const char*, const char*);
typedef char* (*pfn_mpv_get_property_string)(mpv_handle*, const char*);
typedef void (*pfn_mpv_free)(void*);
typedef mpv_event* (*pfn_mpv_wait_event)(mpv_handle*, double);
typedef void (*pfn_mpv_wakeup)(mpv_handle*);
typedef int (*pfn_mpv_observe_property)(mpv_handle*, uint64_t, const char*, int);
typedef int (*pfn_mpv_request_log_messages)(mpv_handle*, const char*);
typedef unsigned long (*pfn_mpv_client_api_version)();
typedef const char* (*pfn_mpv_error_string)(int);
typedef int (*pfn_mpv_render_context_create)(mpv_render_context**, mpv_handle*,
                                             mpv_render_param*);
typedef void (*pfn_mpv_render_context_set_update_callback)(
    mpv_render_context*, void (*)(void*), void*);
typedef uint64_t (*pfn_mpv_render_context_update)(mpv_render_context*);
typedef int (*pfn_mpv_render_context_render)(mpv_render_context*,
                                             mpv_render_param*);
typedef void (*pfn_mpv_render_context_report_swap)(mpv_render_context*);
typedef void (*pfn_mpv_render_context_free)(mpv_render_context*);

struct LibMpv {
  HMODULE dll = nullptr;
  std::string path;
  std::string error;
  pfn_mpv_create create = nullptr;
  pfn_mpv_initialize initialize = nullptr;
  pfn_mpv_terminate_destroy terminate_destroy = nullptr;
  pfn_mpv_set_option_string set_option_string = nullptr;
  pfn_mpv_command command = nullptr;
  pfn_mpv_set_property_string set_property_string = nullptr;
  pfn_mpv_get_property_string get_property_string = nullptr;
  pfn_mpv_free free_fn = nullptr;
  pfn_mpv_wait_event wait_event = nullptr;
  pfn_mpv_wakeup wakeup = nullptr;
  pfn_mpv_observe_property observe_property = nullptr;
  pfn_mpv_request_log_messages request_log_messages = nullptr;
  pfn_mpv_client_api_version client_api_version = nullptr;
  pfn_mpv_error_string error_string = nullptr;
  pfn_mpv_render_context_create render_context_create = nullptr;
  pfn_mpv_render_context_set_update_callback render_set_update_callback = nullptr;
  pfn_mpv_render_context_update render_update = nullptr;
  pfn_mpv_render_context_render render_render = nullptr;
  pfn_mpv_render_context_report_swap render_report_swap = nullptr;
  pfn_mpv_render_context_free render_free = nullptr;

  bool load(const std::string& dll_path) {
    if (dll && path == dll_path) return true;
    if (dll) { FreeLibrary(dll); dll = nullptr; }
    path = dll_path;
    std::wstring wide(dll_path.begin(), dll_path.end());
    // UTF-8 path -> wide (paths from JS are UTF-8)
    int need = MultiByteToWideChar(CP_UTF8, 0, dll_path.c_str(), -1, nullptr, 0);
    if (need > 0) {
      wide.resize(need);
      MultiByteToWideChar(CP_UTF8, 0, dll_path.c_str(), -1, &wide[0], need);
      wide.pop_back();
    }
    dll = LoadLibraryExW(wide.c_str(), nullptr,
                         LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR |
                             LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    if (!dll) dll = LoadLibraryW(wide.c_str());
    if (!dll) {
      error = "libmpv-2.dll load failed, Win32 error " +
              std::to_string(GetLastError());
      return false;
    }
    auto sym = [&](const char* name) -> void* {
      return reinterpret_cast<void*>(GetProcAddress(dll, name));
    };
    create = (pfn_mpv_create)sym("mpv_create");
    initialize = (pfn_mpv_initialize)sym("mpv_initialize");
    terminate_destroy = (pfn_mpv_terminate_destroy)sym("mpv_terminate_destroy");
    set_option_string = (pfn_mpv_set_option_string)sym("mpv_set_option_string");
    command = (pfn_mpv_command)sym("mpv_command");
    set_property_string =
        (pfn_mpv_set_property_string)sym("mpv_set_property_string");
    get_property_string =
        (pfn_mpv_get_property_string)sym("mpv_get_property_string");
    free_fn = (pfn_mpv_free)sym("mpv_free");
    wait_event = (pfn_mpv_wait_event)sym("mpv_wait_event");
    wakeup = (pfn_mpv_wakeup)sym("mpv_wakeup");
    observe_property = (pfn_mpv_observe_property)sym("mpv_observe_property");
    request_log_messages =
        (pfn_mpv_request_log_messages)sym("mpv_request_log_messages");
    client_api_version =
        (pfn_mpv_client_api_version)sym("mpv_client_api_version");
    error_string = (pfn_mpv_error_string)sym("mpv_error_string");
    render_context_create =
        (pfn_mpv_render_context_create)sym("mpv_render_context_create");
    render_set_update_callback = (pfn_mpv_render_context_set_update_callback)sym(
        "mpv_render_context_set_update_callback");
    render_update = (pfn_mpv_render_context_update)sym("mpv_render_context_update");
    render_render = (pfn_mpv_render_context_render)sym("mpv_render_context_render");
    render_report_swap =
        (pfn_mpv_render_context_report_swap)sym("mpv_render_context_report_swap");
    render_free = (pfn_mpv_render_context_free)sym("mpv_render_context_free");
    if (!create || !initialize || !terminate_destroy || !command ||
        !render_context_create || !render_render || !render_update) {
      error = "libmpv-2.dll missing render API symbols";
      return false;
    }
    unsigned long v = client_api_version ? client_api_version() : 0;
    // D3D11 render backend needs client API >= 2.6 (mpv 0.42+)
    if (v < ((2ul << 16) | 6ul)) {
      error = "libmpv client API too old for D3D11 render (need >=2.6, got " +
              std::to_string(v >> 16) + "." + std::to_string(v & 0xffff) + ")";
      return false;
    }
    error.clear();
    return true;
  }
  std::string err_str(int code) {
    if (error_string) {
      const char* s = error_string(code);
      if (s) return s;
    }
    return "mpv error " + std::to_string(code);
  }
};

static LibMpv g_lib;
static std::mutex g_lib_mutex;

struct FramePayload {
  int player_id;
  int slot;
  int generation;
  int width;
  int height;
  HANDLE handle;
  int64_t timestamp_us;
  uint64_t frame_seq;
};
struct EventPayload {
  int player_id;
  std::string type;
  std::string name;
  std::string value;
  std::string reason;
  std::string text;
};

struct Slot {
  ComPtr<ID3D11Texture2D> tex;
  HANDLE shared = nullptr;
  std::atomic<bool> busy{false};
};

struct Player {
  int id = 0;
  mpv_handle* mpv = nullptr;
  mpv_render_context* render_ctx = nullptr;
  ComPtr<ID3D11Device> device;
  ComPtr<ID3D11DeviceContext> context;
  ComPtr<ID3D11Query> fence_query;
  std::mutex device_mutex;  // immediate context is single-owner
  int width = 1280;
  int height = 720;
  std::atomic<int> generation{1};
  Slot slots[3];
  std::atomic<bool> stopping{false};
  std::atomic<bool> frame_dirty{false};
  std::mutex wake_mutex;
  std::condition_variable wake_cv;
  std::thread render_thread;
  std::thread event_thread;
  napi_threadsafe_function frame_tsfn = nullptr;
  napi_threadsafe_function event_tsfn = nullptr;
  std::atomic<uint64_t> frames_rendered{0};
  std::atomic<uint64_t> frames_dropped{0};
  std::string init_error;

  bool create_textures_locked() {
    for (auto& s : slots) {
      if (s.shared) { CloseHandle(s.shared); s.shared = nullptr; }
      s.tex.Reset();
      s.busy.store(false);
    }
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = (UINT)width;
    desc.Height = (UINT)height;
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.SampleDesc.Count = 1;
    desc.Usage = D3D11_USAGE_DEFAULT;
    desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    // BGRA shared textures for Electron carry no keyed mutex; the
    // event-query fence below orders producer -> consumer instead.
    desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE;
    for (auto& s : slots) {
      HRESULT hr = device->CreateTexture2D(&desc, nullptr, &s.tex);
      if (FAILED(hr)) {
        init_error = "CreateTexture2D failed hr=" + std::to_string((long)hr);
        return false;
      }
      ComPtr<IDXGIResource1> res;
      hr = s.tex.As(&res);
      if (FAILED(hr)) { init_error = "IDXGIResource1 missing"; return false; }
      hr = res->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ, nullptr,
                                   &s.shared);
      if (FAILED(hr) || !s.shared) {
        init_error = "CreateSharedHandle failed hr=" + std::to_string((long)hr);
        return false;
      }
    }
    return true;
  }

  bool init(const std::string& lib_path, int w, int h) {
    width = w > 16 ? w : 16;
    height = h > 16 ? h : 16;
    {
      std::lock_guard<std::mutex> lock(g_lib_mutex);
      if (!g_lib.load(lib_path)) { init_error = g_lib.error; return false; }
    }
    UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
#ifdef _DEBUG
    flags |= D3D11_CREATE_DEVICE_DEBUG;
#endif
    D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0,
                                  D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_10_0};
    D3D_FEATURE_LEVEL got{};
    HRESULT hr = D3D11CreateDevice(
        nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags, levels,
        ARRAYSIZE(levels), D3D11_SDK_VERSION, &device, &got, &context);
    if (FAILED(hr)) {
      // WARP fallback: still a real frame, just slower; JS health
      // gate decides takeover, never a black screen.
      hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, flags,
                             levels, ARRAYSIZE(levels), D3D11_SDK_VERSION,
                             &device, &got, &context);
      if (FAILED(hr)) {
        init_error = "D3D11CreateDevice failed hr=" + std::to_string((long)hr);
        return false;
      }
    }
    // Multithread protection: decoder thread + render thread share device.
    // The interface is ID3D10Multithread (there is no ID3D11Multithread);
    // it is queried from the device, not the immediate context.
    ComPtr<ID3D10Multithread> mt;
    if (SUCCEEDED(device.As(&mt))) mt->SetMultithreadProtected(TRUE);
    D3D11_QUERY_DESC qd{};
    qd.Query = D3D11_QUERY_EVENT;
    device->CreateQuery(&qd, &fence_query);

    mpv = g_lib.create();
    if (!mpv) { init_error = "mpv_create failed"; return false; }
    auto opt = [&](const char* k, const char* v) {
      g_lib.set_option_string(mpv, k, v);
    };
    opt("config", "no");
    opt("terminal", "no");
    opt("idle", "yes");
    opt("keep-open", "yes");
    opt("osc", "no");
    opt("osd-level", "0");
    opt("input-default-bindings", "no");
    opt("vo", "libmpv");
    opt("hwdec", "d3d11va");
    opt("video-sync", "audio");
    opt("screenshot-format", "jpg");
    int rc = g_lib.initialize(mpv);
    if (rc < 0) {
      init_error = "mpv_initialize: " + g_lib.err_str(rc);
      return false;
    }
    if (g_lib.request_log_messages) g_lib.request_log_messages(mpv, "warn");
    mpv_d3d11_init_params init_params{device.Get()};
    int advanced = 1;
    mpv_render_param params[] = {
        {MPV_RENDER_PARAM_API_TYPE, (void*)"d3d11"},
        {MPV_RENDER_PARAM_D3D11_INIT_PARAMS, &init_params},
        {MPV_RENDER_PARAM_ADVANCED_CONTROL, &advanced},
        {MPV_RENDER_PARAM_INVALID, nullptr},
    };
    rc = g_lib.render_context_create(&render_ctx, mpv, params);
    if (rc < 0 || !render_ctx) {
      init_error = "mpv_render_context_create(d3d11): " + g_lib.err_str(rc);
      return false;
    }
    {
      std::lock_guard<std::mutex> lock(device_mutex);
      if (!create_textures_locked()) return false;
    }
    g_lib.render_set_update_callback(
        render_ctx,
        [](void* data) {
          Player* p = (Player*)data;
          p->frame_dirty.store(true);
          std::lock_guard<std::mutex> lock(p->wake_mutex);
          p->wake_cv.notify_all();
        },
        this);
    if (g_lib.observe_property) {
      g_lib.observe_property(mpv, 1, "time-pos", MPV_FORMAT_DOUBLE);
      g_lib.observe_property(mpv, 2, "duration", MPV_FORMAT_DOUBLE);
      g_lib.observe_property(mpv, 3, "pause", MPV_FORMAT_FLAG);
      g_lib.observe_property(mpv, 4, "hwdec-current", MPV_FORMAT_STRING);
      g_lib.observe_property(mpv, 5, "video-out-params", MPV_FORMAT_STRING);
    }
    render_thread = std::thread([this] { render_loop(); });
    event_thread = std::thread([this] { event_loop(); });
    return true;
  }

  void render_loop() {
    while (!stopping.load()) {
      {
        std::unique_lock<std::mutex> lock(wake_mutex);
        wake_cv.wait_for(lock, std::chrono::milliseconds(250), [&] {
          return stopping.load() || frame_dirty.load();
        });
      }
      if (stopping.load()) break;
      if (!frame_dirty.exchange(false)) continue;
      uint64_t flags = g_lib.render_update(render_ctx);
      if (!(flags & MPV_RENDER_UPDATE_FRAME)) continue;
      int slot_idx = -1;
      for (int i = 0; i < 3; i++) {
        bool expected = false;
        if (slots[i].busy.compare_exchange_strong(expected, true)) {
          slot_idx = i;
          break;
        }
      }
      if (slot_idx < 0) { frames_dropped++; continue; }
      int gen = generation.load();
      int w, h;
      HANDLE handle;
      {
        std::lock_guard<std::mutex> lock(device_mutex);
        Slot& s = slots[slot_idx];
        if (!s.tex) { s.busy.store(false); continue; }
        mpv_d3d11_fbo fbo{s.tex.Get()};
        int flip = 0;
        mpv_render_param rp[] = {
            {MPV_RENDER_PARAM_D3D11_FBO, &fbo},
            {MPV_RENDER_PARAM_FLIP_Y, &flip},
            {MPV_RENDER_PARAM_INVALID, nullptr},
        };
        int rc = g_lib.render_render(render_ctx, rp);
        if (rc < 0) {
          s.busy.store(false);
          frames_dropped++;
          continue;
        }
        // Fence: consumer (Chromium GPU process, another device)
        // must not sample before this render lands. BGRA shared
        // textures have no keyed mutex, so wait the event query.
        if (fence_query) {
          context->End(fence_query.Get());
          context->Flush();
          BOOL done = FALSE;
          for (int spin = 0; spin < 5000; spin++) {
            HRESULT hr = context->GetData(fence_query.Get(), &done,
                                          sizeof(done), 0);
            if (hr == S_OK && done) break;
            if (spin > 100) Sleep(0);
          }
        } else {
          context->Flush();
        }
        w = width; h = height; handle = s.shared;
      }
      frames_rendered++;
      if (g_lib.render_report_swap) g_lib.render_report_swap(render_ctx);
      if (frame_tsfn) {
        auto* payload = new FramePayload{id, slot_idx, gen, w, h, handle,
                                         (int64_t)frames_rendered.load() * 16666,
                                         frames_rendered.load()};
        napi_status st = napi_call_threadsafe_function(
            frame_tsfn, payload, napi_tsfn_nonblocking);
        if (st != napi_ok) {
          delete payload;
          slots[slot_idx].busy.store(false);
        }
      } else {
        slots[slot_idx].busy.store(false);
      }
    }
  }

  void emit_event(const std::string& type, const std::string& name = "",
                  const std::string& value = "",
                  const std::string& reason = "",
                  const std::string& text = "") {
    if (!event_tsfn) return;
    auto* payload = new EventPayload{id, type, name, value, reason, text};
    if (napi_call_threadsafe_function(event_tsfn, payload,
                                      napi_tsfn_nonblocking) != napi_ok) {
      delete payload;
    }
  }

  void event_loop() {
    while (!stopping.load()) {
      mpv_event* ev = g_lib.wait_event(mpv, 0.25);
      if (!ev || ev->event_id == MPV_EVENT_NONE) continue;
      switch (ev->event_id) {
        case MPV_EVENT_FILE_LOADED:
          emit_event("file-loaded");
          break;
        case MPV_EVENT_START_FILE:
          emit_event("start-file");
          break;
        case MPV_EVENT_PLAYBACK_RESTART:
          emit_event("playback-restart");
          break;
        case MPV_EVENT_END_FILE: {
          auto* ef = (mpv_event_end_file*)ev->data;
          const char* reasons[] = {"eof", "stop", "quit", "error", "redirect"};
          std::string r = (ef && ef->reason >= 0 && ef->reason <= 4)
                              ? reasons[ef->reason] : "other";
          emit_event("end-file", "", "", r,
                     ef && ef->error ? g_lib.err_str(ef->error) : "");
          break;
        }
        case MPV_EVENT_PROPERTY_CHANGE: {
          auto* prop = (mpv_event_property*)ev->data;
          if (!prop || !prop->name) break;
          std::string value;
          if (prop->format == MPV_FORMAT_DOUBLE && prop->data) {
            value = std::to_string(*(double*)prop->data);
          } else if (prop->format == MPV_FORMAT_FLAG && prop->data) {
            value = *(int*)prop->data ? "yes" : "no";
          } else if (prop->format == MPV_FORMAT_STRING && prop->data) {
            const char* s = *(char**)prop->data;
            value = s ? s : "";
          }
          emit_event("property-change", prop->name, value);
          break;
        }
        case MPV_EVENT_LOG_MESSAGE: {
          auto* lm = (mpv_event_log_message*)ev->data;
          if (lm) emit_event("log-message", lm->prefix ? lm->prefix : "",
                             lm->level ? lm->level : "", "",
                             lm->text ? lm->text : "");
          break;
        }
        case MPV_EVENT_SHUTDOWN:
          emit_event("shutdown");
          return;
        default:
          break;
      }
    }
  }

  bool resize(int w, int h) {
    if (w < 16 || h < 16) return false;
    if (w == width && h == height) return true;
    std::lock_guard<std::mutex> lock(device_mutex);
    width = w; height = h;
    generation++;
    bool ok = create_textures_locked();
    frame_dirty.store(true);
    wake_cv.notify_all();
    return ok;
  }

  void release_frame(int slot, int gen) {
    if (slot < 0 || slot > 2) return;
    if (gen != generation.load()) return;  // stale generation already freed
    slots[slot].busy.store(false);
  }

  void destroy() {
    if (stopping.exchange(true)) return;
    wake_cv.notify_all();
    if (mpv && g_lib.wakeup) g_lib.wakeup(mpv);
    if (render_thread.joinable()) render_thread.join();
    if (event_thread.joinable()) event_thread.join();
    if (render_ctx) { g_lib.render_free(render_ctx); render_ctx = nullptr; }
    if (mpv) { g_lib.terminate_destroy(mpv); mpv = nullptr; }
    {
      std::lock_guard<std::mutex> lock(device_mutex);
      for (auto& s : slots) {
        if (s.shared) { CloseHandle(s.shared); s.shared = nullptr; }
        s.tex.Reset();
      }
    }
    if (frame_tsfn) {
      napi_release_threadsafe_function(frame_tsfn, napi_tsfn_release);
      frame_tsfn = nullptr;
    }
    if (event_tsfn) {
      napi_release_threadsafe_function(event_tsfn, napi_tsfn_release);
      event_tsfn = nullptr;
    }
  }
};

static std::map<int, std::shared_ptr<Player>> g_players;
static std::mutex g_players_mutex;
static std::atomic<int> g_next_id{1};

static std::string get_string(napi_env env, napi_value v) {
  size_t len = 0;
  napi_get_value_string_utf8(env, v, nullptr, 0, &len);
  std::string s(len, '\0');
  napi_get_value_string_utf8(env, v, &s[0], len + 1, &len);
  return s;
}
static napi_value make_string(napi_env env, const std::string& s) {
  napi_value v;
  napi_create_string_utf8(env, s.c_str(), s.size(), &v);
  return v;
}
static void set_prop(napi_env env, napi_value obj, const char* key,
                     napi_value val) {
  napi_set_named_property(env, obj, key, val);
}
static void set_str(napi_env env, napi_value obj, const char* key,
                    const std::string& s) {
  set_prop(env, obj, key, make_string(env, s));
}
static void set_num(napi_env env, napi_value obj, const char* key, double n) {
  napi_value v;
  napi_create_double(env, n, &v);
  set_prop(env, obj, key, v);
}
static void set_bool(napi_env env, napi_value obj, const char* key, bool b) {
  napi_value v;
  napi_get_boolean(env, b, &v);
  set_prop(env, obj, key, v);
}

static void frame_call_js(napi_env env, napi_value js_cb, void* context,
                          void* data) {
  (void)context;
  auto* payload = (FramePayload*)data;
  if (!env || !js_cb) { delete payload; return; }
  napi_value obj;
  napi_create_object(env, &obj);
  set_num(env, obj, "playerId", payload->player_id);
  set_num(env, obj, "slotId", payload->slot);
  set_num(env, obj, "generation", payload->generation);
  set_num(env, obj, "width", payload->width);
  set_num(env, obj, "height", payload->height);
  set_num(env, obj, "timestampUs", (double)payload->timestamp_us);
  set_num(env, obj, "frameSeq", (double)payload->frame_seq);
  napi_value handle_obj;
  napi_create_object(env, &handle_obj);
  void* buf_data = nullptr;
  napi_value buf;
  napi_create_buffer_copy(env, sizeof(HANDLE), &payload->handle, &buf_data,
                          &buf);
  set_prop(env, handle_obj, "ntHandle", buf);
  set_prop(env, obj, "handle", handle_obj);
  napi_value global;
  napi_get_global(env, &global);
  napi_value argv[1] = {obj};
  napi_call_function(env, global, js_cb, 1, argv, nullptr);
  delete payload;
}
static void event_call_js(napi_env env, napi_value js_cb, void* context,
                          void* data) {
  (void)context;
  auto* payload = (EventPayload*)data;
  if (!env || !js_cb) { delete payload; return; }
  napi_value obj;
  napi_create_object(env, &obj);
  set_num(env, obj, "playerId", payload->player_id);
  set_str(env, obj, "type", payload->type);
  set_str(env, obj, "name", payload->name);
  set_str(env, obj, "value", payload->value);
  set_str(env, obj, "reason", payload->reason);
  set_str(env, obj, "text", payload->text);
  napi_value global;
  napi_get_global(env, &global);
  napi_value argv[1] = {obj};
  napi_call_function(env, global, js_cb, 1, argv, nullptr);
  delete payload;
}

static napi_value Probe(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  std::string path = argc > 0 ? get_string(env, argv[0]) : "";
  napi_value obj;
  napi_create_object(env, &obj);
  std::lock_guard<std::mutex> lock(g_lib_mutex);
  bool ok = g_lib.load(path);
  set_bool(env, obj, "ok", ok);
  set_str(env, obj, "error", ok ? "" : g_lib.error);
  unsigned long v = ok && g_lib.client_api_version
                        ? g_lib.client_api_version() : 0;
  set_str(env, obj, "clientApi",
          std::to_string(v >> 16) + "." + std::to_string(v & 0xffff));
  set_str(env, obj, "backend", ok ? "d3d11" : "");
  return obj;
}

static napi_value Create(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_value obj;
  napi_create_object(env, &obj);
  if (argc < 1) {
    set_bool(env, obj, "ok", false);
    set_str(env, obj, "error", "options required");
    return obj;
  }
  auto get_opt_str = [&](const char* key) {
    napi_value v;
    if (napi_get_named_property(env, argv[0], key, &v) != napi_ok) return std::string();
    napi_valuetype t;
    napi_typeof(env, v, &t);
    return t == napi_string ? get_string(env, v) : std::string();
  };
  auto get_opt_int = [&](const char* key, int dflt) {
    napi_value v;
    if (napi_get_named_property(env, argv[0], key, &v) != napi_ok) return dflt;
    int32_t n = dflt;
    napi_get_value_int32(env, v, &n);
    return (int)n;
  };
  std::string lib_path = get_opt_str("libmpvPath");
  int w = get_opt_int("width", 1280);
  int h = get_opt_int("height", 720);
  auto player = std::make_shared<Player>();
  player->id = g_next_id++;
  // Threadsafe callbacks first so no early frame/event is lost
  napi_value on_frame, on_event, name;
  napi_create_string_utf8(env, "adouplay-native-frame", NAPI_AUTO_LENGTH, &name);
  if (napi_get_named_property(env, argv[0], "onFrame", &on_frame) == napi_ok) {
    napi_create_threadsafe_function(env, on_frame, nullptr, name, 0, 1, nullptr,
                                    nullptr, nullptr, frame_call_js,
                                    &player->frame_tsfn);
  }
  napi_create_string_utf8(env, "adouplay-native-event", NAPI_AUTO_LENGTH, &name);
  if (napi_get_named_property(env, argv[0], "onEvent", &on_event) == napi_ok) {
    napi_create_threadsafe_function(env, on_event, nullptr, name, 0, 1, nullptr,
                                    nullptr, nullptr, event_call_js,
                                    &player->event_tsfn);
  }
  if (!player->init(lib_path, w, h)) {
    set_bool(env, obj, "ok", false);
    set_str(env, obj, "error", player->init_error);
    player->destroy();
    return obj;
  }
  {
    std::lock_guard<std::mutex> lock(g_players_mutex);
    g_players[player->id] = player;
  }
  set_bool(env, obj, "ok", true);
  set_num(env, obj, "id", player->id);
  set_str(env, obj, "backend", "d3d11");
  return obj;
}

static std::shared_ptr<Player> find_player(napi_env env, napi_value v) {
  int32_t id = 0;
  napi_get_value_int32(env, v, &id);
  std::lock_guard<std::mutex> lock(g_players_mutex);
  auto it = g_players.find(id);
  return it == g_players.end() ? nullptr : it->second;
}

static napi_value Command(napi_env env, napi_callback_info info) {
  size_t argc = 16;
  napi_value argv[16];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_value result;
  napi_create_int32(env, -1, &result);
  if (argc < 2) return result;
  auto player = find_player(env, argv[0]);
  if (!player || !player->mpv) return result;
  std::vector<std::string> args;
  for (size_t i = 1; i < argc; i++) args.push_back(get_string(env, argv[i]));
  std::vector<const char*> cargs;
  for (auto& a : args) cargs.push_back(a.c_str());
  cargs.push_back(nullptr);
  int rc = g_lib.command(player->mpv, cargs.data());
  napi_create_int32(env, rc, &result);
  return result;
}

static napi_value SetProperty(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_value result;
  napi_create_int32(env, -1, &result);
  if (argc < 3) return result;
  auto player = find_player(env, argv[0]);
  if (!player || !player->mpv) return result;
  std::string name = get_string(env, argv[1]);
  napi_valuetype t;
  napi_typeof(env, argv[2], &t);
  std::string value;
  if (t == napi_boolean) {
    bool b = false;
    napi_get_value_bool(env, argv[2], &b);
    value = b ? "yes" : "no";
  } else if (t == napi_number) {
    double d = 0;
    napi_get_value_double(env, argv[2], &d);
    value = std::to_string(d);
  } else {
    value = get_string(env, argv[2]);
  }
  int rc = g_lib.set_property_string(player->mpv, name.c_str(), value.c_str());
  napi_create_int32(env, rc, &result);
  return result;
}

static napi_value GetProperty(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_value result;
  napi_get_null(env, &result);
  if (argc < 2) return result;
  auto player = find_player(env, argv[0]);
  if (!player || !player->mpv || !g_lib.get_property_string) return result;
  std::string name = get_string(env, argv[1]);
  char* s = g_lib.get_property_string(player->mpv, name.c_str());
  if (!s) return result;
  result = make_string(env, s);
  if (g_lib.free_fn) g_lib.free_fn(s);
  return result;
}

static napi_value Resize(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_value result;
  napi_get_boolean(env, false, &result);
  if (argc < 3) return result;
  auto player = find_player(env, argv[0]);
  if (!player) return result;
  int32_t w = 0, h = 0;
  napi_get_value_int32(env, argv[1], &w);
  napi_get_value_int32(env, argv[2], &h);
  napi_get_boolean(env, player->resize(w, h), &result);
  return result;
}

static napi_value ReleaseFrame(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_value result;
  napi_get_undefined(env, &result);
  if (argc < 3) return result;
  auto player = find_player(env, argv[0]);
  if (!player) return result;
  int32_t slot = -1, gen = -1;
  napi_get_value_int32(env, argv[1], &slot);
  napi_get_value_int32(env, argv[2], &gen);
  player->release_frame(slot, gen);
  return result;
}

static napi_value Stats(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_value obj;
  napi_create_object(env, &obj);
  if (argc < 1) return obj;
  auto player = find_player(env, argv[0]);
  if (!player) return obj;
  set_num(env, obj, "framesRendered", (double)player->frames_rendered.load());
  set_num(env, obj, "framesDropped", (double)player->frames_dropped.load());
  set_num(env, obj, "width", player->width);
  set_num(env, obj, "height", player->height);
  return obj;
}

static napi_value Destroy(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_value result;
  napi_get_undefined(env, &result);
  if (argc < 1) return result;
  int32_t id = 0;
  napi_get_value_int32(env, argv[0], &id);
  std::shared_ptr<Player> player;
  {
    std::lock_guard<std::mutex> lock(g_players_mutex);
    auto it = g_players.find(id);
    if (it != g_players.end()) {
      player = it->second;
      g_players.erase(it);
    }
  }
  if (player) player->destroy();
  return result;
}

static napi_value Init(napi_env env, napi_value exports) {
  struct Entry { const char* name; napi_callback fn; };
  Entry entries[] = {
      {"probe", Probe},     {"create", Create},   {"command", Command},
      {"setProperty", SetProperty}, {"getProperty", GetProperty},
      {"resize", Resize},   {"releaseFrame", ReleaseFrame},
      {"stats", Stats},     {"destroy", Destroy},
  };
  for (auto& e : entries) {
    napi_value fn;
    napi_create_function(env, e.name, NAPI_AUTO_LENGTH, e.fn, nullptr, &fn);
    napi_set_named_property(env, exports, e.name, fn);
  }
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)

#else  // non-Windows stub: JS falls back to mpv/original, never black
static napi_value Stub(napi_env env, napi_callback_info) {
  napi_value obj;
  napi_create_object(env, &obj);
  napi_value v;
  napi_get_boolean(env, false, &v);
  napi_set_named_property(env, obj, "ok", v);
  napi_create_string_utf8(env, "native libmpv core is Windows-only",
                          NAPI_AUTO_LENGTH, &v);
  napi_set_named_property(env, obj, "error", v);
  return obj;
}
static napi_value Init(napi_env env, napi_value exports) {
  const char* names[] = {"probe", "create", "command", "setProperty",
                         "getProperty", "resize", "releaseFrame", "stats",
                         "destroy"};
  for (auto* n : names) {
    napi_value fn;
    napi_create_function(env, n, NAPI_AUTO_LENGTH, Stub, nullptr, &fn);
    napi_set_named_property(env, exports, n, fn);
  }
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
#endif
