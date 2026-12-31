#pragma once
// GPU engine (AdouPlay-16, Zhang: 都走 GPU，CPU 不能冒烟).
//
// Outward model unchanged (Zhang 2026-12-31): the canvas has ONE
// player, layers are added inside it, preset switch never closes
// the player and the old picture stays until the new first frame.
// Inside, everything picture-shaped is GPU:
//   per-source libmpv instance (one libmpv binary, clones share
//   the source instance/texture) -> hwdec=d3d11va hardware decode
//   -> libmpv D3D11 render API into a GPU texture (GPU scale /
//   colour conversion) -> shader quad composite (position, size,
//   rotation, crop-by-layer-frame, opacity, brightness/contrast/
//   saturation/gamma) into ONE stage texture -> same texture
//   presented same-frame to canvas + display(s).
// No lavfi movie/overlay, no hardware frame ever returns to CPU
// software filters. CPU only does operation logic (diffing layer
// specs, commands, watchdog) plus the explicit cover/freeze grab
// on save/disconnect. Audio: per-source WASAPI direct out,
// per-layer volume property (no amix graph).
//
// AdouPlay-14 black-screen fixes carried over, item by item:
//  1. video/capture texture alpha forced opaque in composite
//     (only alpha-channel images honour texture alpha);
//  2. ClearState before every quad draw and before mpv render
//     (mpv leaves D3D11 state behind);
//  3. libmpv create/destroy/property calls never hold the render
//     lock (ctxMu_) or the spec lock (mu_) -- no render-thread
//     mutual wait;
//  4. present clears the backbuffer first (canvas bg 30,30,30 /
//     display black, frame-only no black fill);
//  5. render BLOCK_FOR_TARGET_TIME=0 (never block on audio clock);
//  6. first-frame flag releases the old-picture hold;
//  7. fallback ladder: 4s without first frame, end-file error or
//     30 consecutive render failures -> d3d11va -> d3d11va-copy ->
//     software decode (still GPU render + GPU composite);
//  8. output.log diagnostics: hwdec-current/vo/ao/format/size,
//     first frame, render errors, mpv warn, end-file.
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <d3d11.h>
#include <dxgi.h>
#include <d3dcompiler.h>
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <functional>
#include <map>
#include <memory>
#include <condition_variable>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
#include "composite.hpp"
#include "../third_party/mpv/client.h"
#include "../third_party/mpv/render.h"
#include "../third_party/mpv/render_d3d11.h"

namespace adou::engine {

struct Target {
  HWND hwnd = nullptr;
  float u0 = 0, v0 = 0, u1 = 1, v1 = 1;
  float rotDeg = 0;
  // Rotation centre/scale in dest-window UV: canvas picture child
  // may be clipped by the canvas area, rotation must stay about
  // the full dest rect centre, not the clipped child centre.
  float rotCx = 0.5f, rotCy = 0.5f, rotSx = 1, rotSy = 1;
  float rotAspect = 0;  // dest w/h; 0 = window aspect
  float srcAspect = 0;  // src rect w/h for rotated fit
  float dimOutside = 0;
  float su0 = 0, sv0 = 0, su1 = 1, sv1 = 1;
  float opacity = 1;
  bool visible = true;
  bool vsync = false;
  // Clear colour behind the (transparent) stage picture: canvas
  // uses its own background (frame only, no black fill), the
  // display uses black.
  float clearR = 0, clearG = 0, clearB = 0;
  // Logical source rect + logical stage rect (Zhang 20版框外):
  // UVs above are only a snapshot for the requested view; present
  // recomputes them against the FRONT texture's view geometry, so
  // while a switch prepares in the back the old picture is never
  // remapped into the new view (outside-frame material appearing
  // inside the frame).
  bool logicalUv = false;
  double srcX = 0, srcY = 0, srcW = 0, srcH = 0;
  double stageX = 0, stageY = 0, stageW = 0, stageH = 0;
};

struct LayerSpec {
  int key = -1;              // source layer id; clones reuse it
  std::string path;
  bool video = false, image = false, audio = false;
  bool capture = false, freeze = false;
  double x = 0, y = 0, w = 960, h = 540;
  double rotation = 0, opacity = 1;
  double cropL = 0, cropR = 0, cropT = 0, cropB = 0;
  double trimIn = 0, trimOut = 0, volume = 0;
  bool keepRatio = false;
  bool useAlpha = false;
  double brightness = 0, contrast = 0, saturation = 0, gamma = 0;
  double srcX = 0, srcY = 0, srcW = 0, srcH = 0;  // freeze crop
};

struct Api {
  HMODULE dll = nullptr;
  decltype(&mpv_create) create = nullptr;
  decltype(&mpv_initialize) initialize = nullptr;
  decltype(&mpv_set_option_string) set_option_string = nullptr;
  decltype(&mpv_command) command = nullptr;
  decltype(&mpv_set_property_string) set_property_string = nullptr;
  decltype(&mpv_set_property) set_property = nullptr;
  decltype(&mpv_get_property_string) get_property_string = nullptr;
  decltype(&mpv_observe_property) observe_property = nullptr;
  decltype(&mpv_wait_event) wait_event = nullptr;
  decltype(&mpv_wakeup) wakeup = nullptr;
  decltype(&mpv_free) free_ = nullptr;
  decltype(&mpv_render_context_create) render_context_create = nullptr;
  decltype(&mpv_render_context_render) render_context_render = nullptr;
  decltype(&mpv_render_context_update) render_context_update = nullptr;
  decltype(&mpv_render_context_set_update_callback)
      render_context_set_update_callback = nullptr;
  decltype(&mpv_render_context_free) render_context_free = nullptr;
  decltype(&mpv_terminate_destroy) terminate_destroy = nullptr;
  decltype(&mpv_error_string) error_string = nullptr;
  decltype(&mpv_request_log_messages) request_log_messages = nullptr;
  bool load(const std::wstring& exeDir, std::string& err) {
    if (dll) return true;
    std::wstring p = exeDir + L"\\libmpv\\libmpv-2.dll";
    dll = LoadLibraryW(p.c_str());
    if (!dll) dll = LoadLibraryW((exeDir + L"\\libmpv-2.dll").c_str());
    if (!dll) {
      err = "LoadLibrary libmpv\\libmpv-2.dll failed err=" +
            std::to_string(GetLastError());
      return false;
    }
    auto sym = [&](const char* n) { return (void*)GetProcAddress(dll, n); };
    create = (decltype(create))sym("mpv_create");
    initialize = (decltype(initialize))sym("mpv_initialize");
    set_option_string =
        (decltype(set_option_string))sym("mpv_set_option_string");
    command = (decltype(command))sym("mpv_command");
    set_property_string =
        (decltype(set_property_string))sym("mpv_set_property_string");
    set_property = (decltype(set_property))sym("mpv_set_property");
    get_property_string =
        (decltype(get_property_string))sym("mpv_get_property_string");
    observe_property =
        (decltype(observe_property))sym("mpv_observe_property");
    wait_event = (decltype(wait_event))sym("mpv_wait_event");
    wakeup = (decltype(wakeup))sym("mpv_wakeup");
    free_ = (decltype(free_))sym("mpv_free");
    render_context_create =
        (decltype(render_context_create))sym("mpv_render_context_create");
    render_context_render =
        (decltype(render_context_render))sym("mpv_render_context_render");
    render_context_update =
        (decltype(render_context_update))sym("mpv_render_context_update");
    render_context_set_update_callback =
        (decltype(render_context_set_update_callback))sym(
            "mpv_render_context_set_update_callback");
    render_context_free =
        (decltype(render_context_free))sym("mpv_render_context_free");
    terminate_destroy =
        (decltype(terminate_destroy))sym("mpv_terminate_destroy");
    error_string = (decltype(error_string))sym("mpv_error_string");
    request_log_messages =
        (decltype(request_log_messages))sym("mpv_request_log_messages");
    bool ok = create && initialize && command && set_property_string &&
              observe_property && wait_event && render_context_create &&
              render_context_render && render_context_update &&
              render_context_free && terminate_destroy;
    if (!ok) err = "libmpv symbols missing";
    return ok;
  }
};

class Engine {
 public:
  std::atomic<bool> alive{false};
  std::atomic<double> timePos{0}, duration{0};
  std::atomic<bool> paused{false};
  std::atomic<bool> frameReady{false};
  std::atomic<uint64_t> frameSeq{0};
  // Incremented when a pending preset switch fails/times out and
  // the old picture is kept; main polls it for a status hint.
  std::atomic<int> switchFailures{0};
  std::function<void(const std::string&)> log;

  ~Engine() { stop(); }

  bool start(const std::wstring& exeDir, int volume, bool muted) {
    if (alive) return true;
    exeDir_ = exeDir;
    defaultVolume_ = volume;
    defaultMuted_ = muted;
    std::string err;
    if (!api_.load(exeDir, err)) { logLine("gpu16 libmpv " + err); return false; }
    if (!initD3D()) return false;
    alive = true;
    {
      std::lock_guard<std::mutex> lk(cleanupMu_);
      cleanupStop_ = false;
    }
    cleanupThread_ = std::thread([this] { cleanupLoop(); });
    renderThread_ = std::thread([this] { renderLoop(); });
    watchdogThread_ = std::thread([this] { watchdogLoop(); });
    logLine("gpu16 engine started: per-source d3d11va hwdec -> GPU "
            "texture -> shader composite -> one stage texture, "
            "canvas/display same frame; CPU logic only");
    return true;
  }

  void stop() {
    if (!alive.exchange(false)) {
      if (!renderThread_.joinable() && sources_.empty()) return;
    }
    if (watchdogThread_.joinable()) watchdogThread_.join();
    {
      std::lock_guard<std::mutex> life(lifecycleMu_);
      std::map<int, std::shared_ptr<Source>> old;
      {
        std::lock_guard<std::mutex> lk(mu_);
        old.swap(sources_);
        for (auto& kv : pendingSources_) old[kv.first] = kv.second;
        pendingSources_.clear();
        pendingSpecs_.clear();
        pendingActive_ = false;
        specs_.clear();
        targets_.clear();
      }
      for (auto& kv : old) destroySource(kv.second);
    }
    if (renderThread_.joinable()) renderThread_.join();
    {
      std::lock_guard<std::mutex> lk(cleanupMu_);
      cleanupStop_ = true;
    }
    cleanupCv_.notify_all();
    if (cleanupThread_.joinable()) cleanupThread_.join();
    releaseTargets();
    releaseStage();
    auto rel = [](auto*& p) { if (p) { p->Release(); p = nullptr; } };
    rel(blend_); rel(cbComp_); rel(cbPresent_); rel(sampler_);
    rel(vsQuad_); rel(psComp_); rel(vsFull_); rel(psPresent_);
    rel(ctx_); rel(dev_);
  }

  // Replace the layer set inside the one player. Sources whose
  // identity (key+path+kind) is unchanged keep decoding at their
  // current position (drag/resize/adjust only recomposite on GPU);
  // new sources start at trim in-point; removed sources stop.
  // The old stage picture stays until every new picture source
  // has its first frame (max 4s), so preset switch never blacks.
  void setLayers(const std::vector<LayerSpec>& specs, int texW, int texH,
                 adou::comp::ViewRect view = {}) {
    if (!alive) return;
    std::lock_guard<std::mutex> life(lifecycleMu_);
    // Group branches by source key (clones share one decode).
    struct Want { LayerSpec first; double vol = 0, bw = 0, bh = 0; };
    std::vector<int> order;
    std::map<int, Want> want;
    for (auto& sp : specs) {
      auto it = want.find(sp.key);
      if (it == want.end()) {
        want[sp.key] = Want{sp, sp.volume, sp.w, sp.h};
        order.push_back(sp.key);
      } else {
        it->second.vol = std::max(it->second.vol, sp.volume);
        it->second.bw = std::max(it->second.bw, sp.w);
        it->second.bh = std::max(it->second.bh, sp.h);
      }
    }
    // --- Double buffer (AdouPlay-19, Zhang approved): if the
    // front picture is playing and any new picture source is not
    // ready, prepare the new set muted in the back and return;
    // old specs/sources keep playing untouched. The render loop
    // swaps atomically once every back first frame is rendered
    // and composited; failure/timeout keeps the old picture.
    auto isPic = [](const LayerSpec& sp) {
      return sp.video || sp.image || sp.capture || sp.freeze;
    };
    {
      bool needsWait = false;
      bool samePending = false;
      std::vector<std::shared_ptr<Source>> superseded;
      {
        std::lock_guard<std::mutex> lk(mu_);
        if (pendingActive_) {
          std::map<int, LayerSpec> pw;
          for (auto& sp : pendingSpecs_)
            if (!pw.count(sp.key)) pw[sp.key] = sp;
          samePending = pw.size() == want.size();
          if (samePending)
            for (auto& kv : want) {
              auto it = pw.find(kv.first);
              if (it == pw.end() || it->second.path != kv.second.first.path ||
                  it->second.video != kv.second.first.video ||
                  it->second.image != kv.second.first.image ||
                  it->second.capture != kv.second.first.capture ||
                  it->second.freeze != kv.second.first.freeze ||
                  it->second.audio != kv.second.first.audio)
                samePending = false;
            }
        }
        if (samePending) {
          // Geometry/volume-only update while preparing.
          pendingSpecs_ = specs;
          pendingTexW_ = texW; pendingTexH_ = texH;
          pendingView_ = view;
          for (int k : order) {
            auto it = pendingSources_.find(k);
            if (it != pendingSources_.end()) {
              int rw, rh;
              adou::comp::renderSize(want[k].bw, want[k].bh, 3840, 2160, rw, rh);
              it->second->wantW = rw; it->second->wantH = rh;
            }
          }
          return;
        }
        if (frontHasPicture_.load())
          for (int k : order) {
            const LayerSpec& sp = want[k].first;
            if (!isPic(sp)) continue;
            auto cur = sources_.find(k);
            if (cur != sources_.end() && sameIdentity(cur->second, sp) &&
                cur->second->firstFrame.load())
              continue;
            auto pen = pendingSources_.find(k);
            if (pen != pendingSources_.end() &&
                sameIdentity(pen->second, sp) &&
                pen->second->firstFrame.load())
              continue;
            needsWait = true;
            break;
          }
        if (!needsWait && pendingActive_) {
          // Superseded by a ready/empty set: drop the back set.
          for (auto& kv : pendingSources_) superseded.push_back(kv.second);
          pendingSources_.clear();
          pendingSpecs_.clear();
          pendingActive_ = false;
        }
      }
      for (auto& src : superseded) queueDestroy(src);
      superseded.clear();
      if (needsWait) {
        std::vector<int> toCreate;
        {
          std::lock_guard<std::mutex> lk(mu_);
          std::map<int, std::shared_ptr<Source>> kept;
          for (auto& kv : pendingSources_) {
            auto w = want.find(kv.first);
            if (w != want.end() && sameIdentity(kv.second, w->second.first))
              kept[kv.first] = kv.second;
            else
              superseded.push_back(kv.second);
          }
          pendingSources_ = kept;
          pendingSpecs_ = specs;
          pendingActive_ = true;
          pendingCreateFailed_ = false;
          pendingSince_ = nowSec();
          pendingTexW_ = texW; pendingTexH_ = texH;
          pendingView_ = view;
          for (int k : order) {
            auto cur = sources_.find(k);
            if (cur != sources_.end() &&
                sameIdentity(cur->second, want[k].first))
              continue;  // reused at publish, keeps playing
            if (pendingSources_.count(k)) continue;
            toCreate.push_back(k);
          }
        }
        for (auto& src : superseded) queueDestroy(src);
        for (int k : toCreate) {
          Want& w = want[k];
          // Muted back, PAUSED at the in-point (capture live):
          // publish is swap+unpause only, never a seek back.
          auto src = createSource(w.first, 0, -1, 0,
                                  adou::comp::preparePaused(
                                      w.first.capture));
          if (!src) {
            std::lock_guard<std::mutex> lk(mu_);
            pendingCreateFailed_ = true;
            continue;
          }
          int rw, rh;
          adou::comp::renderSize(w.bw, w.bh, 3840, 2160, rw, rh);
          src->wantW = rw; src->wantH = rh;
          src->specVolume = 0;
          applyVolume(src, 0);          // pendingVol must not unmute
          // Stays paused at in-point while front keeps playing;
          // first frame still renders for the swap check.
          bool keep = false;
          {
            std::lock_guard<std::mutex> lk(mu_);
            if (pendingActive_ && !pendingSources_.count(k)) {
              pendingSources_[k] = src;
              keep = true;
            }
          }
          if (!keep) queueDestroy(src);
        }
        logLine("gpu19 switch preparing in back, front keeps playing layers=" +
                std::to_string(specs.size()));
        return;
      }
    }
    std::vector<std::shared_ptr<Source>> removed;
    bool anyNewPicture = false;
    {
      std::lock_guard<std::mutex> lk(mu_);
      pendingW_ = std::max(16, texW & ~1);
      pendingH_ = std::max(16, texH & ~1);
      bool same = specsEqual(specs, specs_) && texW == stageReqW_ &&
                  texH == stageReqH_;
      bool missing = false;
      for (int k : order) if (!sources_.count(k)) missing = true;
      if (same && !missing) { presentDirty_ = true; return; }
      // Arm the old-picture hold BEFORE publishing new specs /
      // removing old sources (17版黑屏真根因: hold was armed
      // after the swap, render thread composited the empty new
      // set first, then hold preserved that black frame).
      for (int k : order) {
        const LayerSpec& sp = want[k].first;
        if (!(sp.video || sp.image || sp.capture || sp.freeze))
          continue;
        auto it = sources_.find(k);
        if (it == sources_.end() || !sameIdentity(it->second, sp) ||
            !it->second->firstFrame.load()) {
          awaitingFirst_ = true;
          awaitingSince_ = nowSec();
          frameReady = false;
          break;
        }
      }
      specs_ = specs;
      frontView_ = view;
      stageReqW_ = texW; stageReqH_ = texH;
      compositeDirty_ = true;
      presentDirty_ = true;
      for (auto it = sources_.begin(); it != sources_.end();) {
        if (!want.count(it->first)) {
          removed.push_back(it->second);
          it = sources_.erase(it);
        } else ++it;
      }
    }
    for (auto& s : removed) queueDestroy(s);
    for (int k : order) {
      Want& w = want[k];
      std::shared_ptr<Source> src;
      {
        std::lock_guard<std::mutex> lk(mu_);
        auto it = sources_.find(k);
        if (it != sources_.end()) src = it->second;
      }
      if (src && !sameIdentity(src, w.first)) {
        {
          std::lock_guard<std::mutex> lk(mu_);
          sources_.erase(k);
        }
        queueDestroy(src);
        src.reset();
      }
      int rw, rh;
      adou::comp::renderSize(w.bw, w.bh, 3840, 2160, rw, rh);
      if (!src) {
        double lastFail = 0;
        {
          std::lock_guard<std::mutex> lk(mu_);
          auto f = failAt_.find(k);
          if (f != failAt_.end()) lastFail = f->second;
        }
        if (nowSec() - lastFail < 2.0 && lastFail > 0) continue;
        src = createSource(w.first, 0, -1, w.vol);
        if (!src) {
          std::lock_guard<std::mutex> lk(mu_);
          failAt_[k] = nowSec();
          continue;
        }
        {
          std::lock_guard<std::mutex> lk(mu_);
          failAt_.erase(k);
          sources_[k] = src;
        }
        if (src->picture) anyNewPicture = true;
      } else {
        // Trim moved before current position: jump to new in-point.
        if (w.first.video && !w.first.capture &&
            std::abs(w.first.trimIn - src->trimIn) > 0.01 &&
            src->pos.load() < w.first.trimIn)
          seekSource(src, w.first.trimIn + 0.04);
        src->trimIn = w.first.trimIn;
        src->trimOut = w.first.trimOut;
        if (std::abs(w.vol - src->specVolume) > 0.5) {
          src->specVolume = w.vol;
          applyVolume(src, (int)std::lround(w.vol));
        }
      }
      src->wantW = rw;
      src->wantH = rh;
    }
    if (anyNewPicture) {
      awaitingFirst_ = true;
      awaitingSince_ = nowSec();
      frameReady = false;
    }
    if (anyNewPicture || !removed.empty())
      logLine("gpu16 setLayers layers=" + std::to_string(specs.size()) +
              " sources=" + std::to_string(order.size()) + " stage=" +
              std::to_string(texW) + "x" + std::to_string(texH));
  }

  bool commandKey(int key, const std::vector<std::string>& args) {
    if (args.empty()) return false;
    if (args[0] == "quit") return true;  // player never closes
    if (args[0] == "screenshot-to-file" && args.size() >= 2)
      return screenshotToFile(args[1]);
    auto src = sourceByKey(key);
    if (!src) return false;
    if (args[0] == "seek") src->pendingFrame = true;
    std::vector<const char*> argv;
    for (auto& a : args) argv.push_back(a.c_str());
    argv.push_back(nullptr);
    std::lock_guard<std::mutex> lk(src->mpvMu);
    if (src->dead || !src->mpv) return false;
    return api_.command(src->mpv, argv.data()) >= 0;
  }
  bool command(const std::vector<std::string>& args) {
    return commandKey(firstKey(), args);
  }
  void setPropStrKey(int key, const char* name, const std::string& v) {
    // Per-layer picture props live in LayerSpec + shader now.
    static const char* kShader[] = {"keepaspect", "alpha", "vf",
                                    "video-rotate"};
    for (auto g : kShader) if (std::string(name) == g) return;
    if (std::string(name) == "pause") { setPausedKey(key, v == "yes"); return; }
    auto src = sourceByKey(key);
    if (!src) return;
    std::lock_guard<std::mutex> lk(src->mpvMu);
    if (!src->dead && src->mpv)
      api_.set_property_string(src->mpv, name, v.c_str());
  }
  void setPropNumKey(int key, const char* name, double v) {
    static const char* kShader[] = {"brightness", "contrast",
                                    "saturation", "gamma",
                                    "video-rotate"};
    for (auto g : kShader) if (std::string(name) == g) return;
    if (std::string(name) == "volume") { setVolumeKey(key, (int)v); return; }
    if (std::string(name) == "start") { pendingStart_ = v; return; }
    auto src = sourceByKey(key);
    if (!src) return;
    std::lock_guard<std::mutex> lk(src->mpvMu);
    if (!src->dead && src->mpv)
      api_.set_property(src->mpv, name, MPV_FORMAT_DOUBLE, &v);
  }
  void setPropStr(const char* name, const std::string& v) {
    for (int k : allKeys()) setPropStrKey(k, name, v);
  }
  void setPropNum(const char* name, double v) {
    if (std::string(name) == "start") { pendingStart_ = v; return; }
    for (int k : allKeys()) setPropNumKey(k, name, v);
  }
  std::string getPropStr(const char* name) {
    auto src = sourceByKey(firstKey());
    return src ? getPropSrc(src, name) : std::string();
  }
  void setPropFlag(const char* name, bool v) {
    if (std::string(name) == "pause") { setPaused(v); return; }
    int f = v ? 1 : 0;
    for (int k : allKeys()) {
      auto src = sourceByKey(k);
      if (!src) continue;
      std::lock_guard<std::mutex> lk(src->mpvMu);
      if (!src->dead && src->mpv)
        api_.set_property(src->mpv, name, MPV_FORMAT_FLAG, &f);
    }
  }
  void setPausedKey(int key, bool p) {
    auto src = sourceByKey(key);
    if (src) setPausedSource(src, p);
  }
  void setPaused(bool p) {
    globalPaused_ = p;
    paused = p;
    // Music is independent of video pause (Zhang 2026-12-23):
    // audio-only sources are not touched here.
    std::vector<std::shared_ptr<Source>> front;
    {
      std::lock_guard<std::mutex> lk(mu_);
      for (auto& kv : sources_) front.push_back(kv.second);
    }
    for (auto& src : front)
      if (src->picture || src->video) setPausedSource(src, p);
  }
  void seekKey(int key, double sec) {
    auto src = sourceByKey(key);
    if (src) seekSource(src, sec);
  }
  void seek(double sec) { seekKey(firstKey(), sec); }
  void setVolumeKey(int key, int v) {
    auto src = sourceByKey(key);
    bool inPending = false;
    if (src) {
      std::lock_guard<std::mutex> lk(mu_);
      auto pit = pendingSources_.find(key);
      inPending = pendingActive_ && pit != pendingSources_.end() &&
                  pit->second == src;
    }
    if (src && inPending) src->specVolume = v;  // stays muted in back
    else if (src) applyVolume(src, v);
    else {
      std::lock_guard<std::mutex> lk(mu_);
      pendingVol_[key] = v;
    }
  }
  void setVolume(int v) { setVolumeKey(firstKey(), v); }
  bool sourceState(int key, double& pos, double& dur, bool& isPaused,
                   bool& ready) {
    auto src = sourceByKey(key);
    if (!src) return false;
    pos = src->pos.load();
    dur = src->dur.load();
    if (dur <= 0 && src->trimOut > 0) dur = src->trimOut;
    isPaused = src->pausedSrc.load();
    ready = src->picture ? src->firstFrame.load() : true;
    return true;
  }
  bool screenshotKey(int /*key*/, const std::string& path) {
    return screenshotToFile(path);
  }

  // Cover/freeze grab: the ONLY picture readback to CPU, and only
  // when saving/updating a preset or freezing a capture frame.
  // stageLogical (optional): grab only the stage-frame portion
  // (框内=输出); outside-frame material must not be squeezed into
  // the preset cover (Zhang 20版).
  bool grabThumb(std::vector<unsigned char>& px, int TW, int TH,
                 const adou::comp::ViewRect* stageLogical = nullptr) {
    adou::comp::ViewRect fv;
    { std::lock_guard<std::mutex> lk2(mu_); fv = frontView_; }
    std::lock_guard<std::mutex> lk(ctxMu_);
    if (!tex_[front_] || texW_ <= 0 || !dev_) return false;
    D3D11_TEXTURE2D_DESC d{};
    d.Width = texW_; d.Height = texH_; d.MipLevels = 1; d.ArraySize = 1;
    d.Format = DXGI_FORMAT_B8G8R8A8_UNORM; d.SampleDesc.Count = 1;
    d.Usage = D3D11_USAGE_STAGING;
    d.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    ID3D11Texture2D* st = nullptr;
    if (FAILED(dev_->CreateTexture2D(&d, nullptr, &st))) return false;
    ctx_->CopyResource(st, tex_[front_]);
    D3D11_MAPPED_SUBRESOURCE ms{};
    bool ok = SUCCEEDED(ctx_->Map(st, 0, D3D11_MAP_READ, 0, &ms));
    if (ok) {
      px.assign((size_t)TW * TH * 4, 0);
      const unsigned char* srcp = (const unsigned char*)ms.pData;
      double gx0 = 0, gy0 = 0, gx1 = texW_, gy1 = texH_;
      if (stageLogical) {
        auto uv = adou::comp::uvForLogical(
            fv, stageLogical->x, stageLogical->y, stageLogical->w,
            stageLogical->h);
        gx0 = uv.u0 * texW_; gy0 = uv.v0 * texH_;
        gx1 = uv.u1 * texW_; gy1 = uv.v1 * texH_;
      }
      for (int y = 0; y < TH; ++y) {
        int sy = (int)(gy0 + (gy1 - gy0) * y / TH);
        for (int x = 0; x < TW; ++x) {
          int sx = (int)(gx0 + (gx1 - gx0) * x / TW);
          if (sx < 0 || sx >= texW_ || sy < 0 || sy >= texH_) {
            unsigned char* q = &px[((size_t)y * TW + x) * 4];
            q[0] = q[1] = q[2] = 0; q[3] = 255;
            continue;
          }
          const unsigned char* p = srcp + (size_t)sy * ms.RowPitch + sx * 4;
          unsigned char* q = &px[((size_t)y * TW + x) * 4];
          q[0] = p[0]; q[1] = p[1]; q[2] = p[2]; q[3] = 255;
        }
      }
      ctx_->Unmap(st, 0);
    }
    st->Release();
    return ok;
  }

  void setTextureSize(int w, int h) {
    std::lock_guard<std::mutex> lk(mu_);
    pendingW_ = std::max(16, w & ~1);
    pendingH_ = std::max(16, h & ~1);
    presentDirty_ = true;
  }
  void setTargets(std::vector<Target> targets) {
    std::lock_guard<std::mutex> lk(mu_);
    targets_ = std::move(targets);
    presentDirty_ = true;
  }
  void requestPresent() {
    std::lock_guard<std::mutex> lk(mu_);
    presentDirty_ = true;
    compositeDirty_ = true;
  }

 private:
  struct Source {
    int key = -1;
    std::string path;
    bool video = false, image = false, audio = false;
    bool capture = false, freeze = false, picture = false;
    double trimIn = 0, trimOut = 0, specVolume = 0;
    int hwMode = 0;
    mpv_handle* mpv = nullptr;
    mpv_render_context* render = nullptr;
    ID3D11Texture2D* tex = nullptr;
    ID3D11ShaderResourceView* srv = nullptr;
    ID3D11RenderTargetView* rtv = nullptr;
    int texW = 0, texH = 0;
    std::atomic<int> wantW{960}, wantH{540};
    std::atomic<bool> dead{false}, renderDead{false};
    std::atomic<bool> firstFrame{false}, pendingFrame{false};
    std::atomic<bool> frameAvailable{false};  // playback-restart seen
    std::atomic<bool> pausedSrc{false}, endError{false};
    std::atomic<bool> hwLogged{false}, exhaustedLogged{false};
    std::atomic<double> pos{0}, dur{0}, aspect{0}, createdAt{0};
    std::atomic<int> renderErrs{0};
    std::mutex mpvMu;
    std::thread eventThread;
  };
  struct Swap {
    IDXGISwapChain* swap = nullptr;
    ID3D11RenderTargetView* rtv = nullptr;
    int w = 0, h = 0;
  };
  Api api_;
  std::wstring exeDir_;
  int defaultVolume_ = 100;
  bool defaultMuted_ = false;
  double pendingStart_ = 0;
  std::atomic<bool> globalPaused_{false};
  ID3D11Device* dev_ = nullptr;
  ID3D11DeviceContext* ctx_ = nullptr;
  ID3D11Texture2D* tex_[2] = {nullptr, nullptr};
  ID3D11ShaderResourceView* srv_[2] = {nullptr, nullptr};
  ID3D11RenderTargetView* rtv_[2] = {nullptr, nullptr};
  int front_ = 0, texW_ = 0, texH_ = 0;
  std::atomic<bool> frontHasPicture_{false};
  int pendingW_ = 1920, pendingH_ = 1080;
  int stageReqW_ = 0, stageReqH_ = 0;
  ID3D11VertexShader* vsQuad_ = nullptr;
  ID3D11PixelShader* psComp_ = nullptr;
  ID3D11VertexShader* vsFull_ = nullptr;
  ID3D11PixelShader* psPresent_ = nullptr;
  ID3D11SamplerState* sampler_ = nullptr;
  ID3D11Buffer* cbComp_ = nullptr;
  ID3D11Buffer* cbPresent_ = nullptr;
  ID3D11BlendState* blend_ = nullptr;
  std::mutex mu_, ctxMu_, lifecycleMu_;
  std::vector<LayerSpec> specs_;
  std::map<int, std::shared_ptr<Source>> sources_;
  std::map<int, double> failAt_;
  std::map<int, int> pendingVol_;
  std::vector<Target> targets_;
  std::map<HWND, Swap> swaps_;
  bool presentDirty_ = true, compositeDirty_ = true;
  // Double-buffer pending preset (AdouPlay-19): new sources
  // prepare muted in the back while front specs/sources keep
  // playing; publish is one atomic swap in the render loop.
  bool pendingActive_ = false;
  bool pendingCreateFailed_ = false;
  std::vector<LayerSpec> pendingSpecs_;
  std::map<int, std::shared_ptr<Source>> pendingSources_;
  double pendingSince_ = 0;
  int pendingTexW_ = 0, pendingTexH_ = 0;
  // View geometry of the front texture / preparing back set.
  adou::comp::ViewRect frontView_{}, pendingView_{};
  std::atomic<bool> awaitingFirst_{false};
  std::atomic<double> awaitingSince_{0};
  std::thread renderThread_, watchdogThread_, cleanupThread_;
  // Retired sources are destroyed on this thread, never on the
  // render thread: quit+join+terminate of the old preset used to
  // stall compositing/present right after the swap, freezing the
  // previous frame for a beat (Zhang 25版切换停前一帧闪一下).
  std::mutex cleanupMu_;
  std::condition_variable cleanupCv_;
  std::vector<std::shared_ptr<Source>> cleanupQueue_;
  bool cleanupStop_ = false;
  static double nowSec() { return GetTickCount64() / 1000.0; }
  void logLine(const std::string& s) { if (log) log(s); }

  static bool sameIdentity(const std::shared_ptr<Source>& s,
                           const LayerSpec& sp) {
    return s->path == sp.path && s->capture == sp.capture &&
           s->freeze == sp.freeze && s->video == sp.video &&
           s->image == sp.image && s->audio == sp.audio;
  }
  static bool specsEqual(const std::vector<LayerSpec>& a,
                         const std::vector<LayerSpec>& b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
      const auto& x = a[i]; const auto& y = b[i];
      if (x.key != y.key || x.path != y.path || x.video != y.video ||
          x.image != y.image || x.audio != y.audio ||
          x.capture != y.capture || x.freeze != y.freeze ||
          x.x != y.x || x.y != y.y || x.w != y.w || x.h != y.h ||
          x.rotation != y.rotation || x.opacity != y.opacity ||
          x.cropL != y.cropL || x.cropR != y.cropR ||
          x.cropT != y.cropT || x.cropB != y.cropB ||
          x.trimIn != y.trimIn || x.trimOut != y.trimOut ||
          x.volume != y.volume || x.keepRatio != y.keepRatio ||
          x.useAlpha != y.useAlpha || x.brightness != y.brightness ||
          x.contrast != y.contrast || x.saturation != y.saturation ||
          x.gamma != y.gamma || x.srcX != y.srcX || x.srcY != y.srcY ||
          x.srcW != y.srcW || x.srcH != y.srcH)
        return false;
    }
    return true;
  }
  std::shared_ptr<Source> sourceByKey(int key) {
    std::lock_guard<std::mutex> lk(mu_);
    auto pit = pendingSources_.find(key);
    if (pendingActive_ && pit != pendingSources_.end())
      return pit->second;
    auto it = sources_.find(key);
    return it == sources_.end() ? nullptr : it->second;
  }
  std::vector<std::shared_ptr<Source>> allSources() {
    std::lock_guard<std::mutex> lk(mu_);
    std::vector<std::shared_ptr<Source>> out;
    for (auto& kv : sources_) out.push_back(kv.second);
    for (auto& kv : pendingSources_) out.push_back(kv.second);
    return out;
  }
  std::vector<int> allKeys() {
    std::lock_guard<std::mutex> lk(mu_);
    std::vector<int> out;
    for (auto& kv : sources_) out.push_back(kv.first);
    return out;
  }
  int firstKey() {
    std::lock_guard<std::mutex> lk(mu_);
    return specs_.empty() ? -1 : specs_[0].key;
  }
  std::string getPropSrc(const std::shared_ptr<Source>& src,
                         const char* name) {
    if (!api_.get_property_string) return {};
    std::lock_guard<std::mutex> lk(src->mpvMu);
    if (src->dead || !src->mpv) return {};
    char* v = api_.get_property_string(src->mpv, name);
    if (!v) return {};
    std::string out = v;
    if (api_.free_) api_.free_(v);
    return out;
  }
  void applyVolume(const std::shared_ptr<Source>& src, int v) {
    v = std::max(0, std::min(100, v));
    std::lock_guard<std::mutex> lk(src->mpvMu);
    if (src->dead || !src->mpv) return;
    double vol = v;
    api_.set_property(src->mpv, "volume", MPV_FORMAT_DOUBLE, &vol);
    int mute = (v <= 0 || defaultMuted_) ? 1 : 0;
    api_.set_property(src->mpv, "mute", MPV_FORMAT_FLAG, &mute);
  }
  void setPausedSource(const std::shared_ptr<Source>& src, bool p) {
    src->pausedSrc = p;
    src->pendingFrame = true;
    std::lock_guard<std::mutex> lk(src->mpvMu);
    if (src->dead || !src->mpv) return;
    int f = p ? 1 : 0;
    api_.set_property(src->mpv, "pause", MPV_FORMAT_FLAG, &f);
  }
  void seekSource(const std::shared_ptr<Source>& src, double sec) {
    src->pendingFrame = true;
    std::string s = std::to_string(std::max(0.0, sec));
    const char* cmd[] = {"seek", s.c_str(), "absolute", nullptr};
    std::lock_guard<std::mutex> lk(src->mpvMu);
    if (!src->dead && src->mpv) api_.command(src->mpv, cmd);
  }

  static void onUpdate(void* self) {
    ((Source*)self)->pendingFrame = true;
  }

  // Create one source instance. Called with lifecycleMu_ held,
  // never with mu_/ctxMu_ held (black-screen fix 3).
  std::shared_ptr<Source> createSource(const LayerSpec& sp, int hwMode,
                                       double startPos, double volume,
                                       bool startPaused = false) {
    auto src = std::make_shared<Source>();
    src->key = sp.key; src->path = sp.path;
    src->video = sp.video; src->image = sp.image; src->audio = sp.audio;
    src->capture = sp.capture; src->freeze = sp.freeze;
    src->picture = sp.video || sp.image || sp.capture || sp.freeze;
    src->trimIn = sp.trimIn; src->trimOut = sp.trimOut;
    src->specVolume = volume;
    src->hwMode = hwMode;
    src->createdAt = nowSec();
    src->mpv = api_.create();
    if (!src->mpv) { logLine("gpu16 mpv_create failed key=" +
                             std::to_string(sp.key)); return nullptr; }
    auto opt = [&](const char* k, const char* v) {
      api_.set_option_string(src->mpv, k, v);
    };
    opt("vo", "libmpv");
    opt("keepaspect", "no");  // stretch to frame; shader letterboxes
    opt("sid", "no");         // no subtitles burned into stage
    opt("sub-visibility", "no");
    // Hardware decode straight into GPU texture; ladder step is
    // the only place hwdec ever changes.
    opt("hwdec", adou::comp::hwModeName(hwMode));
    opt("hwdec-codecs", "all");
    // Alpha only for images (keep PNG transparency); video/capture
    // alpha is ignored in composite anyway and alpha=yes can
    // interfere with hwdec paths.
    opt("alpha", sp.image ? "yes" : "no");
    opt("ao", "wasapi");
    opt("audio-client-name", "AdouPlay");
    opt("audio-display", "no");
    opt("idle", "yes");
    opt("keep-open", "yes");
    opt("loop-file", "no");  // end action handled by caller logic
    opt("image-display-duration", "inf");
    opt("osc", "no");
    opt("osd-level", "0");
    opt("input-default-bindings", "no");
    opt("input-vo-keyboard", "no");
    opt("cursor-autohide", "no");
    if (startPaused) opt("pause", "yes");  // back: hold in-point
    opt("video-sync", "audio");
    opt("framedrop", "vo");
    opt("video-latency-hacks", "yes");
    opt("cache", "yes");
    opt("cache-pause", "no");
    opt("demuxer-max-bytes", "64MiB");
    opt("demuxer-max-back-bytes", "16MiB");
    if (sp.capture) opt("demuxer-lavf-format", "dshow");
    double start = startPos >= 0 ? startPos
                     : (sp.video && !sp.capture ? sp.trimIn + 0.04 : 0);
    if (pendingStart_ > 0.001 && sp.video) {
      start = pendingStart_;
      pendingStart_ = 0;
    }
    if (start > 0.001)
      api_.set_option_string(src->mpv, "start",
                             std::to_string(start).c_str());
    int r = api_.initialize(src->mpv);
    if (r < 0) {
      logLine("gpu16 initialize failed key=" + std::to_string(sp.key) +
              " " + api_.error_string(r));
      api_.terminate_destroy(src->mpv);
      return nullptr;
    }
    if (api_.request_log_messages)
      api_.request_log_messages(src->mpv, "warn");
    if (src->picture) {
      mpv_d3d11_init_params init{dev_};
      const char* apiType = MPV_RENDER_API_TYPE_D3D11;
      mpv_render_param params[] = {
          {MPV_RENDER_PARAM_API_TYPE, (void*)apiType},
          {MPV_RENDER_PARAM_D3D11_INIT_PARAMS, &init},
          {MPV_RENDER_PARAM_INVALID, nullptr}};
      r = api_.render_context_create(&src->render, src->mpv, params);
      if (r < 0) {
        logLine("gpu16 D3D11 render context failed key=" +
                std::to_string(sp.key) + " " + api_.error_string(r));
        api_.terminate_destroy(src->mpv);
        return nullptr;
      }
      if (api_.render_context_set_update_callback)
        api_.render_context_set_update_callback(src->render, &Engine::onUpdate,
                                               src.get());
    }
    api_.observe_property(src->mpv, 1, "time-pos", MPV_FORMAT_DOUBLE);
    api_.observe_property(src->mpv, 2, "duration", MPV_FORMAT_DOUBLE);
    api_.observe_property(src->mpv, 3, "pause", MPV_FORMAT_FLAG);
    std::string url = sp.capture ? "av://dshow:video=" + sp.path : sp.path;
    const char* cmd[] = {"loadfile", url.c_str(), "replace", nullptr};
    r = api_.command(src->mpv, cmd);
    double vol = std::max(0.0, std::min(100.0, volume));
    api_.set_property(src->mpv, "volume", MPV_FORMAT_DOUBLE, &vol);
    int mute = (vol <= 0 || defaultMuted_) ? 1 : 0;
    api_.set_property(src->mpv, "mute", MPV_FORMAT_FLAG, &mute);
    if (startPaused) src->pausedSrc = true;
    if (globalPaused_.load() && src->picture) {
      int f = 1;
      api_.set_property(src->mpv, "pause", MPV_FORMAT_FLAG, &f);
      src->pausedSrc = true;
    }
    {
      int pending = -1;
      {
        std::lock_guard<std::mutex> lk(mu_);
        auto pv = pendingVol_.find(sp.key);
        if (pv != pendingVol_.end()) {
          pending = pv->second;
          pendingVol_.erase(pv);
        }
      }
      if (pending >= 0) {
        double v2 = pending;
        api_.set_property(src->mpv, "volume", MPV_FORMAT_DOUBLE, &v2);
        int m2 = v2 <= 0 ? 1 : 0;
        api_.set_property(src->mpv, "mute", MPV_FORMAT_FLAG, &m2);
      }
    }
    src->eventThread = std::thread([this, src] { eventLoop(src); });
    logLine("gpu16 source key=" + std::to_string(sp.key) +
            (sp.capture ? " capture" : sp.image ? " image"
             : sp.audio && !sp.video ? " audio" : " video") +
            " hwdec=" + adou::comp::hwModeName(hwMode) +
            " loadfile=" + std::to_string(r) + " path=" + sp.path);
    return src;
  }

  void queueDestroy(const std::shared_ptr<Source>& src) {
    if (!src) return;
    src->dead = true;
    {
      std::lock_guard<std::mutex> lk(ctxMu_);
      src->renderDead = true;  // render thread skips it at once
    }
    if (!cleanupThread_.joinable()) { destroySource(src); return; }
    {
      std::lock_guard<std::mutex> lk(cleanupMu_);
      cleanupQueue_.push_back(src);
    }
    cleanupCv_.notify_all();
  }
  void cleanupLoop() {
    for (;;) {
      std::vector<std::shared_ptr<Source>> batch;
      {
        std::unique_lock<std::mutex> lk(cleanupMu_);
        cleanupCv_.wait(lk, [&] {
          return cleanupStop_ || !cleanupQueue_.empty();
        });
        batch.swap(cleanupQueue_);
        if (batch.empty() && cleanupStop_) return;
      }
      for (auto& src : batch) destroySource(src);
    }
  }

  // Destroy with no spec/render lock held across libmpv calls.
  void destroySource(const std::shared_ptr<Source>& src) {
    if (!src) return;
    src->dead = true;
    {
      std::lock_guard<std::mutex> lk(ctxMu_);
      src->renderDead = true;  // render thread skips it from here
    }
    if (src->mpv) {
      const char* cmd[] = {"quit", nullptr};
      {
        std::lock_guard<std::mutex> lk(src->mpvMu);
        api_.command(src->mpv, cmd);
      }
      if (api_.wakeup) api_.wakeup(src->mpv);
    }
    if (src->eventThread.joinable()) src->eventThread.join();
    {
      std::lock_guard<std::mutex> lk(ctxMu_);
      if (src->render) {
        api_.render_context_free(src->render);
        src->render = nullptr;
      }
      if (src->rtv) { src->rtv->Release(); src->rtv = nullptr; }
      if (src->srv) { src->srv->Release(); src->srv = nullptr; }
      if (src->tex) { src->tex->Release(); src->tex = nullptr; }
      src->texW = src->texH = 0;
    }
    if (src->mpv) {
      std::lock_guard<std::mutex> lk(src->mpvMu);
      api_.terminate_destroy(src->mpv);
      src->mpv = nullptr;
    }
  }

  void eventLoop(std::shared_ptr<Source> src) {
    while (!src->dead && src->mpv) {
      mpv_event* ev = api_.wait_event(src->mpv, 0.1);
      if (!ev) continue;
      std::string tag = "gpu16 key=" + std::to_string(src->key) + " ";
      if (ev->event_id == MPV_EVENT_PLAYBACK_RESTART) {
        src->frameAvailable = true;
        src->pendingFrame = true;
        std::string dw = getPropSrc(src, "dwidth");
        std::string dh = getPropSrc(src, "dheight");
        double w = std::atof(dw.c_str()), h = std::atof(dh.c_str());
        if (w > 0 && h > 0) src->aspect = w / h;
        if (!src->hwLogged.exchange(true))
          logLine(tag + "playback-restart hwdec-current=" +
                  getPropSrc(src, "hwdec-current") +
                  " vo=" + getPropSrc(src, "current-vo") +
                  " ao=" + getPropSrc(src, "current-ao") +
                  " aid=" + getPropSrc(src, "aid") +
                  " audio=" + getPropSrc(src, "audio-codec") +
                  " video=" + getPropSrc(src, "video-format") + " " +
                  dw + "x" + dh +
                  " pause=" + getPropSrc(src, "pause"));
      } else if (ev->event_id == MPV_EVENT_FILE_LOADED) {
        std::string dw = getPropSrc(src, "dwidth");
        std::string dh = getPropSrc(src, "dheight");
        double w = std::atof(dw.c_str()), h = std::atof(dh.c_str());
        if (w > 0 && h > 0) src->aspect = w / h;
        logLine(tag + "file-loaded duration=" +
                getPropSrc(src, "duration") +
                " aid=" + getPropSrc(src, "aid") +
                " ao=" + getPropSrc(src, "current-ao") +
                " size=" + dw + "x" + dh);
      } else if (ev->event_id == MPV_EVENT_END_FILE) {
        auto* ef = (mpv_event_end_file*)ev->data;
        if (ef && ef->reason == MPV_END_FILE_REASON_ERROR) {
          src->endError = true;
          logLine(tag + "end-file ERROR " +
                  std::string(api_.error_string
                                  ? api_.error_string(ef->error)
                                  : "?") +
                  " (fallback ladder / old picture held)");
        } else if (ef && ef->reason == MPV_END_FILE_REASON_EOF) {
          logLine(tag + "end-file EOF (keep-open freeze)");
        }
      } else if (ev->event_id == MPV_EVENT_LOG_MESSAGE) {
        auto* lm = (mpv_event_log_message*)ev->data;
        if (lm && lm->text) {
          std::string t = lm->text;
          while (!t.empty() && (t.back() == '\n' || t.back() == '\r'))
            t.pop_back();
          logLine(tag + "[" +
                  std::string(lm->prefix ? lm->prefix : "?") + "] " + t);
        }
      } else if (ev->event_id == MPV_EVENT_PROPERTY_CHANGE) {
        auto* prop = (mpv_event_property*)ev->data;
        if (!prop || !prop->data) continue;
        std::string name = prop->name;
        if (name == "time-pos" && prop->format == MPV_FORMAT_DOUBLE)
          src->pos = *(double*)prop->data;
        else if (name == "duration" && prop->format == MPV_FORMAT_DOUBLE)
          src->dur = *(double*)prop->data;
        else if (name == "pause" && prop->format == MPV_FORMAT_FLAG)
          src->pausedSrc = *(int*)prop->data != 0;
      } else if (ev->event_id == MPV_EVENT_SHUTDOWN) {
        return;
      }
    }
  }

  void watchdogLoop() {
    while (alive) {
      Sleep(250);
      if (!alive) break;
      // Engine-level pos/dur follow the first layer source.
      if (auto src = sourceByKey(firstKey())) {
        timePos = src->pos.load();
        duration = src->dur.load();
      }
      for (auto& src : allSources()) {
        if (!alive) break;
        if (!src->picture || src->image || src->freeze) continue;
        if (src->firstFrame.load()) continue;
        double age = nowSec() - src->createdAt.load();
        bool stuck = age > 4.0 || src->endError.load() ||
                     src->renderErrs.load() >= 30;
        if (!stuck) continue;
        int next = adou::comp::nextHwMode(src->hwMode);
        if (next < 0) {
          if (!src->exhaustedLogged.exchange(true))
            logLine("gpu16 key=" + std::to_string(src->key) +
                    " no first frame after fallback ladder exhausted"
                    " (still GPU render/composite, old picture held)");
          continue;
        }
        // Recreate this source one ladder step down, same position.
        std::lock_guard<std::mutex> life(lifecycleMu_);
        if (!alive) break;
        bool inPending = false;
        {
          std::lock_guard<std::mutex> lk(mu_);
          auto pit = pendingSources_.find(src->key);
          inPending = pendingActive_ && pit != pendingSources_.end() &&
                      pit->second == src;
          auto cit = sources_.find(src->key);
          bool inCurrent = cit != sources_.end() && cit->second == src;
          if ((!inPending && !inCurrent) || src->firstFrame.load())
            continue;
        }
        LayerSpec sp;
        bool found = false;
        {
          std::lock_guard<std::mutex> lk(mu_);
          for (auto& s : (inPending ? pendingSpecs_ : specs_))
            if (s.key == src->key) { sp = s; found = true; break; }
        }
        if (!found) continue;
        double pos = src->pos.load();
        logLine("gpu16 key=" + std::to_string(src->key) +
                " fallback " + adou::comp::hwModeName(src->hwMode) +
                " -> " + adou::comp::hwModeName(next) +
                " age=" + std::to_string(age) +
                " renderErrs=" + std::to_string(src->renderErrs.load()));
        auto fresh = createSource(sp, next,
                                  pos > sp.trimIn ? pos : -1,
                                  src->specVolume,
                                  inPending &&
                                      adou::comp::preparePaused(
                                          sp.capture));
        if (!fresh) continue;
        fresh->wantW = src->wantW.load();
        fresh->wantH = src->wantH.load();
        if (inPending) applyVolume(fresh, 0);  // stays paused
        {
          std::lock_guard<std::mutex> lk(mu_);
          if (inPending) pendingSources_[src->key] = fresh;
          else sources_[src->key] = fresh;
        }
        if (!inPending) {
          awaitingFirst_ = true;
          awaitingSince_ = nowSec();
        }
        queueDestroy(src);
      }
    }
  }

  bool screenshotToFile(const std::string& utf8Path) {
    int W = 0, H = 0;
    {
      std::lock_guard<std::mutex> lk(ctxMu_);
      W = texW_; H = texH_;
    }
    if (W <= 0) return false;
    std::vector<unsigned char> px;
    if (!grabThumb(px, W, H)) return false;
    int n = MultiByteToWideChar(CP_UTF8, 0, utf8Path.data(),
                                (int)utf8Path.size(), nullptr, 0);
    std::wstring wp(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, utf8Path.data(),
                        (int)utf8Path.size(), wp.data(), n);
    HANDLE h = CreateFileW(wp.c_str(), GENERIC_WRITE, 0, nullptr,
                           CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    // 32bpp top-down BMP (content-probed by libmpv on freeze load).
    unsigned char hdr[54] = {};
    uint32_t fileSize = 54 + (uint32_t)px.size();
    hdr[0] = 'B'; hdr[1] = 'M';
    memcpy(hdr + 2, &fileSize, 4);
    uint32_t off = 54; memcpy(hdr + 10, &off, 4);
    uint32_t dib = 40; memcpy(hdr + 14, &dib, 4);
    int32_t bw = W, bh = -H;
    memcpy(hdr + 18, &bw, 4); memcpy(hdr + 22, &bh, 4);
    uint16_t planes = 1, bpp = 32;
    memcpy(hdr + 26, &planes, 2); memcpy(hdr + 28, &bpp, 2);
    uint32_t img = (uint32_t)px.size();
    memcpy(hdr + 34, &img, 4);
    DWORD written = 0;
    bool ok = WriteFile(h, hdr, 54, &written, nullptr) &&
              WriteFile(h, px.data(), (DWORD)px.size(), &written, nullptr);
    CloseHandle(h);
    return ok;
  }

  bool initD3D() {
    if (dev_) return true;
    UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    D3D_FEATURE_LEVEL fl;
    HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE,
        nullptr, flags, nullptr, 0, D3D11_SDK_VERSION, &dev_, &fl, &ctx_);
    if (FAILED(hr)) {
      logLine("gpu16 D3D11CreateDevice failed hr=" +
              std::to_string((unsigned)hr));
      return false;
    }
    ID3D10Multithread* mt = nullptr;
    if (SUCCEEDED(ctx_->QueryInterface(__uuidof(ID3D10Multithread),
                                       (void**)&mt))) {
      mt->SetMultithreadProtected(TRUE);
      mt->Release();
    }
    static const char* kShader = R"(
cbuffer Comp : register(b0) {
  float4 dest;    // centre x,y (stage px), half w,h
  float4 uvRect;  // u0,v0,u1,v1
  float4 misc;    // rotRad, opacity, useAlpha, -
  float4 eq;      // brightness, contrast, saturation, gamma (-1..1)
  float4 stage;   // stageW, stageH, -, -
};
struct VSOut { float4 pos : SV_Position; float2 uv : TEXCOORD0; };
VSOut VSQuad(uint id : SV_VertexID) {
  float2 c = float2((id & 1) ? 1.0 : -1.0, (id & 2) ? 1.0 : -1.0);
  float s = sin(misc.x), co = cos(misc.x);
  float2 local = c * dest.zw;
  float2 rot = float2(local.x * co - local.y * s,
                      local.x * s + local.y * co);
  float2 px = dest.xy + rot;
  VSOut o;
  o.pos = float4(px.x / stage.x * 2.0 - 1.0,
                 1.0 - px.y / stage.y * 2.0, 0, 1);
  o.uv = uvRect.xy + (c * 0.5 + 0.5) * (uvRect.zw - uvRect.xy);
  return o;
}
Texture2D tex : register(t0); SamplerState samp : register(s0);
float4 PSComp(VSOut i) : SV_Target {
  float4 col = tex.Sample(samp, saturate(i.uv));
  float3 c = col.rgb;
  c = pow(max(c, 0.0), 1.0 / max(0.2, 1.0 + eq.w));
  c += eq.x * 0.5;
  c = (c - 0.5) * (1.0 + eq.y) + 0.5;
  float luma = dot(c, float3(0.299, 0.587, 0.114));
  c = lerp(float3(luma, luma, luma), c, 1.0 + eq.z);
  // Video/capture opaque (fix 1); only alpha images use tex.a.
  float a = (misc.z > 0.5 ? col.a : 1.0) * misc.y;
  return float4(saturate(c), a);
}
cbuffer Present : register(b1) {
  float4 puvRect;
  float4 pstageRect;
  float4 pmisc;   // rotRad, dimOutside, opacity, dest aspect(w/h)
  float4 pextra;  // rot centre uv + clip scale
  float4 pextra2; // src aspect, unused
};
VSOut VSFull(uint id : SV_VertexID) {
  VSOut o; float2 p = float2((id << 1) & 2, id & 2);
  o.uv = p; o.pos = float4(p * float2(2, -2) + float2(-1, 1), 0, 1);
  return o;
}
float4 PSPresent(VSOut i) : SV_Target {
  float2 c = float2(0.5, 0.5);
  float2 d = (i.uv - pextra.xy) * pextra.zw;
  float2 q = c + d;
  if (abs(pmisc.x) > 0.001) {
    // Whole rotated picture fitted into dest (portrait canvas
    // frame filled exactly at 90deg; landscape output letterboxed,
    // never cropped/stretched). dest-height units throughout.
    float s = sin(pmisc.x), co = cos(pmisc.x);
    float2 phys = float2(d.x * pmisc.w, d.y);
    float2 r = float2(phys.x * co + phys.y * s,
                      -phys.x * s + phys.y * co);
    float b = max(pextra2.x, 0.01);
    float rotW = b * abs(co) + abs(s);
    float rotH = b * abs(s) + abs(co);
    float k = min(pmisc.w / rotW, 1.0 / rotH);
    q = c + float2(r.x / (k * b), r.y / k);
  }
  if (q.x < 0 || q.x > 1 || q.y < 0 || q.y > 1)
    return float4(0, 0, 0, 0);
  float2 uv = puvRect.xy + q * (puvRect.zw - puvRect.xy);
  if (uv.x < 0 || uv.x > 1 || uv.y < 0 || uv.y > 1)
    return float4(0, 0, 0, 0);  // outside front view: nothing
  float4 col = tex.Sample(samp, saturate(uv));
  bool outsideStage = uv.x < pstageRect.x || uv.y < pstageRect.y ||
                      uv.x > pstageRect.z || uv.y > pstageRect.w;
  // Stage alpha is authoritative now (composite forced video
  // opaque, transparent base stays 0): canvas bg / display black
  // shows through empty frame area, no black fill.
  float a = col.a * pmisc.z;
  if (outsideStage) a *= (1.0 - pmisc.y);  // 框外 slider 0/50/100
  return float4(col.rgb, a);
}
)";
    auto compile = [&](const char* entry, const char* target,
                       ID3DBlob** out) {
      ID3DBlob* err = nullptr;
      HRESULT h = D3DCompile(kShader, strlen(kShader), nullptr, nullptr,
                             nullptr, entry, target, 0, 0, out, &err);
      if (FAILED(h))
        logLine(std::string("gpu16 shader ") + entry + " failed " +
                (err ? (char*)err->GetBufferPointer() : ""));
      if (err) err->Release();
      return SUCCEEDED(h);
    };
    ID3DBlob* b1 = nullptr; ID3DBlob* b2 = nullptr;
    ID3DBlob* b3 = nullptr; ID3DBlob* b4 = nullptr;
    if (!compile("VSQuad", "vs_4_0", &b1) ||
        !compile("PSComp", "ps_4_0", &b2) ||
        !compile("VSFull", "vs_4_0", &b3) ||
        !compile("PSPresent", "ps_4_0", &b4))
      return false;
    dev_->CreateVertexShader(b1->GetBufferPointer(), b1->GetBufferSize(),
                             nullptr, &vsQuad_);
    dev_->CreatePixelShader(b2->GetBufferPointer(), b2->GetBufferSize(),
                            nullptr, &psComp_);
    dev_->CreateVertexShader(b3->GetBufferPointer(), b3->GetBufferSize(),
                             nullptr, &vsFull_);
    dev_->CreatePixelShader(b4->GetBufferPointer(), b4->GetBufferSize(),
                            nullptr, &psPresent_);
    b1->Release(); b2->Release(); b3->Release(); b4->Release();
    D3D11_SAMPLER_DESC sd{};
    sd.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
    sd.AddressU = sd.AddressV = sd.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    dev_->CreateSamplerState(&sd, &sampler_);
    auto makeCb = [&](UINT bytes, ID3D11Buffer** out) {
      D3D11_BUFFER_DESC bd{};
      bd.ByteWidth = bytes;
      bd.Usage = D3D11_USAGE_DYNAMIC;
      bd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
      bd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
      dev_->CreateBuffer(&bd, nullptr, out);
    };
    makeCb(80, &cbComp_);
    makeCb(80, &cbPresent_);
    D3D11_BLEND_DESC bld{};
    bld.RenderTarget[0].BlendEnable = TRUE;
    bld.RenderTarget[0].SrcBlend = D3D11_BLEND_SRC_ALPHA;
    bld.RenderTarget[0].DestBlend = D3D11_BLEND_INV_SRC_ALPHA;
    bld.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
    bld.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ONE;
    bld.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
    bld.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
    bld.RenderTarget[0].RenderTargetWriteMask =
        D3D11_COLOR_WRITE_ENABLE_ALL;
    dev_->CreateBlendState(&bld, &blend_);
    return vsQuad_ && psComp_ && vsFull_ && psPresent_ && sampler_ &&
           cbComp_ && cbPresent_ && blend_;
  }

  bool makeTex(int w, int h, ID3D11Texture2D** tex,
               ID3D11ShaderResourceView** srv,
               ID3D11RenderTargetView** rtv) {
    D3D11_TEXTURE2D_DESC d{};
    d.Width = w; d.Height = h; d.MipLevels = 1; d.ArraySize = 1;
    d.Format = DXGI_FORMAT_B8G8R8A8_UNORM; d.SampleDesc.Count = 1;
    d.Usage = D3D11_USAGE_DEFAULT;
    d.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
    if (FAILED(dev_->CreateTexture2D(&d, nullptr, tex))) return false;
    dev_->CreateShaderResourceView(*tex, nullptr, srv);
    dev_->CreateRenderTargetView(*tex, nullptr, rtv);
    float clear[4] = {0, 0, 0, 0};  // transparent, no black fill
    if (*rtv) ctx_->ClearRenderTargetView(*rtv, clear);
    return *srv && *rtv;
  }
  // Composite one quad into the stage back texture. ctxMu_ held.
  void drawCompQuad(ID3D11RenderTargetView* rtv, int stageW, int stageH,
                    ID3D11ShaderResourceView* srv, double cx, double cy,
                    double hw, double hh, float u0, float v0, float u1,
                    float v1, double rotDeg, double opacity, bool useAlpha,
                    double bright, double contrast, double sat,
                    double gamma) {
    ctx_->ClearState();  // fix 2
    float data[20] = {(float)cx, (float)cy, (float)hw, (float)hh,
                      u0, v0, u1, v1,
                      (float)(rotDeg * 3.141592653589793 / 180.0),
                      (float)opacity, useAlpha ? 1.0f : 0.0f, 0,
                      (float)(bright / 100.0), (float)(contrast / 100.0),
                      (float)(sat / 100.0), (float)(gamma / 100.0),
                      (float)stageW, (float)stageH, 0, 0};
    D3D11_MAPPED_SUBRESOURCE ms{};
    if (SUCCEEDED(ctx_->Map(cbComp_, 0, D3D11_MAP_WRITE_DISCARD, 0, &ms))) {
      memcpy(ms.pData, data, sizeof data);
      ctx_->Unmap(cbComp_, 0);
    }
    D3D11_VIEWPORT vp{};
    vp.Width = (float)std::max(1, stageW);
    vp.Height = (float)std::max(1, stageH);
    vp.MaxDepth = 1.0f;
    ctx_->OMSetRenderTargets(1, &rtv, nullptr);
    ctx_->OMSetBlendState(blend_, nullptr, 0xffffffff);
    ctx_->RSSetViewports(1, &vp);
    ctx_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
    ctx_->VSSetShader(vsQuad_, nullptr, 0);
    ctx_->VSSetConstantBuffers(0, 1, &cbComp_);
    ctx_->PSSetShader(psComp_, nullptr, 0);
    ctx_->PSSetConstantBuffers(0, 1, &cbComp_);
    ctx_->PSSetShaderResources(0, 1, &srv);
    ctx_->PSSetSamplers(0, 1, &sampler_);
    ctx_->Draw(4, 0);
    ID3D11ShaderResourceView* nullSrv = nullptr;
    ctx_->PSSetShaderResources(0, 1, &nullSrv);
  }
  bool ensureStage(int w, int h) {
    if (tex_[0] && texW_ == w && texH_ == h) return true;
    // Keep old front picture across resize (scaled copy on GPU),
    // so resizing the stage never flashes empty.
    ID3D11Texture2D* oldTex = tex_[front_];
    ID3D11ShaderResourceView* oldSrv = srv_[front_];
    int oldW = texW_;
    tex_[front_] = nullptr; srv_[front_] = nullptr;
    if (rtv_[front_]) { rtv_[front_]->Release(); rtv_[front_] = nullptr; }
    int back = 1 - front_;
    if (rtv_[back]) { rtv_[back]->Release(); rtv_[back] = nullptr; }
    if (srv_[back]) { srv_[back]->Release(); srv_[back] = nullptr; }
    if (tex_[back]) { tex_[back]->Release(); tex_[back] = nullptr; }
    for (int i = 0; i < 2; ++i) {
      if (!makeTex(w, h, &tex_[i], &srv_[i], &rtv_[i])) {
        logLine("gpu16 stage CreateTexture2D failed");
        releaseStage();
        if (oldSrv) oldSrv->Release();
        if (oldTex) oldTex->Release();
        return false;
      }
    }
    texW_ = w; texH_ = h;
    compositeDirty_ = true;  // specs must redraw at the new size
    if (oldSrv && oldW > 0)
      drawCompQuad(rtv_[front_], w, h, oldSrv, w / 2.0, h / 2.0,
                   w / 2.0, h / 2.0, 0, 0, 1, 1, 0, 1, true, 0, 0, 0, 0);
    if (oldSrv) oldSrv->Release();
    if (oldTex) oldTex->Release();
    logLine("gpu16 stage texture " + std::to_string(w) + "x" +
            std::to_string(h) + " shader composite, same frame to all");
    return true;
  }
  void releaseStage() {
    for (int i = 0; i < 2; ++i) {
      if (rtv_[i]) { rtv_[i]->Release(); rtv_[i] = nullptr; }
      if (srv_[i]) { srv_[i]->Release(); srv_[i] = nullptr; }
      if (tex_[i]) { tex_[i]->Release(); tex_[i] = nullptr; }
    }
    texW_ = texH_ = 0;
    frontHasPicture_ = false;
  }
  void releaseTargets() {
    for (auto& kv : swaps_) {
      if (kv.second.rtv) kv.second.rtv->Release();
      if (kv.second.swap) kv.second.swap->Release();
    }
    swaps_.clear();
  }
  void drawPresentQuad(ID3D11RenderTargetView* rtv, int vpW, int vpH,
                       ID3D11ShaderResourceView* srv, const Target& t) {
    ctx_->ClearState();  // fix 2
    float data[20] = {t.u0, t.v0, t.u1, t.v1,
                      t.su0, t.sv0, t.su1, t.sv1,
                      (float)(t.rotDeg * 3.141592653589793 / 180.0),
                      t.dimOutside, t.opacity,
                      t.rotAspect > 0 ? t.rotAspect
                                      : (vpH ? (float)vpW / (float)vpH
                                             : 1.0f),
                      t.rotCx, t.rotCy, t.rotSx, t.rotSy,
                      t.srcAspect, 0, 0, 0};
    D3D11_MAPPED_SUBRESOURCE ms{};
    if (SUCCEEDED(ctx_->Map(cbPresent_, 0, D3D11_MAP_WRITE_DISCARD, 0,
                            &ms))) {
      memcpy(ms.pData, data, sizeof data);
      ctx_->Unmap(cbPresent_, 0);
    }
    D3D11_VIEWPORT vp{};
    vp.Width = (float)std::max(1, vpW);
    vp.Height = (float)std::max(1, vpH);
    vp.MaxDepth = 1.0f;
    ctx_->OMSetRenderTargets(1, &rtv, nullptr);
    ctx_->OMSetBlendState(blend_, nullptr, 0xffffffff);
    ctx_->RSSetViewports(1, &vp);
    ctx_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    ctx_->VSSetShader(vsFull_, nullptr, 0);
    ctx_->PSSetShader(psPresent_, nullptr, 0);
    ctx_->PSSetConstantBuffers(1, 1, &cbPresent_);
    ctx_->PSSetShaderResources(0, 1, &srv);
    ctx_->PSSetSamplers(0, 1, &sampler_);
    ctx_->Draw(3, 0);
    ID3D11ShaderResourceView* nullSrv = nullptr;
    ctx_->PSSetShaderResources(0, 1, &nullSrv);
  }
  bool ensureSwap(Target& t) {
    RECT rc;
    if (!t.hwnd || !IsWindow(t.hwnd) || !GetClientRect(t.hwnd, &rc))
      return false;
    int w = std::max(1L, rc.right), h = std::max(1L, rc.bottom);
    Swap& s = swaps_[t.hwnd];
    if (!s.swap) {
      IDXGIDevice* dxgiDev = nullptr;
      IDXGIAdapter* adapter = nullptr;
      IDXGIFactory* factory = nullptr;
      dev_->QueryInterface(__uuidof(IDXGIDevice), (void**)&dxgiDev);
      if (dxgiDev) {
        dxgiDev->GetAdapter(&adapter);
        if (adapter)
          adapter->GetParent(__uuidof(IDXGIFactory), (void**)&factory);
      }
      if (!factory) return false;
      DXGI_SWAP_CHAIN_DESC sd{};
      sd.BufferCount = 2;
      sd.BufferDesc.Width = w; sd.BufferDesc.Height = h;
      sd.BufferDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
      sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
      sd.OutputWindow = t.hwnd; sd.SampleDesc.Count = 1;
      sd.Windowed = TRUE;
      sd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
      HRESULT hr = factory->CreateSwapChain(dev_, &sd, &s.swap);
      if (FAILED(hr)) {
        sd.SwapEffect = DXGI_SWAP_EFFECT_DISCARD;
        hr = factory->CreateSwapChain(dev_, &sd, &s.swap);
      }
      factory->Release();
      if (adapter) adapter->Release();
      if (dxgiDev) dxgiDev->Release();
      if (FAILED(hr)) {
        logLine("gpu16 CreateSwapChain failed hr=" +
                std::to_string((unsigned)hr));
        return false;
      }
      s.w = s.h = 0;
    }
    if (s.w != w || s.h != h) {
      if (s.rtv) { s.rtv->Release(); s.rtv = nullptr; }
      if (FAILED(s.swap->ResizeBuffers(0, w, h, DXGI_FORMAT_UNKNOWN, 0)))
        return false;
      ID3D11Texture2D* back = nullptr;
      if (FAILED(s.swap->GetBuffer(0, __uuidof(ID3D11Texture2D),
                                   (void**)&back)))
        return false;
      dev_->CreateRenderTargetView(back, nullptr, &s.rtv);
      back->Release();
      s.w = w; s.h = h;
    }
    return s.rtv != nullptr;
  }
  void presentAll(std::vector<Target>& targets,
                  const adou::comp::ViewRect& fView) {
    if (!srv_[front_]) return;
    for (auto it = swaps_.begin(); it != swaps_.end();) {
      bool wanted = false;
      for (auto& t : targets) if (t.hwnd == it->first) wanted = true;
      if (!wanted || !IsWindow(it->first)) {
        if (it->second.rtv) it->second.rtv->Release();
        if (it->second.swap) it->second.swap->Release();
        it = swaps_.erase(it);
      } else ++it;
    }
    for (auto& t : targets) {
      if (!t.visible || !ensureSwap(t)) continue;
      if (t.logicalUv) {
        auto uv = adou::comp::uvForLogical(fView, t.srcX, t.srcY,
                                           t.srcW, t.srcH);
        t.u0 = (float)uv.u0; t.v0 = (float)uv.v0;
        t.u1 = (float)uv.u1; t.v1 = (float)uv.v1;
        auto sv = adou::comp::uvForLogical(fView, t.stageX,
                                           t.stageY, t.stageW,
                                           t.stageH);
        t.su0 = (float)sv.u0; t.sv0 = (float)sv.v0;
        t.su1 = (float)sv.u1; t.sv1 = (float)sv.v1;
      }
      Swap& s = swaps_[t.hwnd];
      float clear[4] = {t.clearR, t.clearG, t.clearB, 1};  // fix 4
      ctx_->ClearRenderTargetView(s.rtv, clear);
      drawPresentQuad(s.rtv, s.w, s.h, srv_[front_], t);
      s.swap->Present(t.vsync ? 1 : 0, 0);
    }
  }

  void renderLoop() {
    while (alive) {
      std::vector<LayerSpec> specs, pSpecs;
      std::vector<Target> targets;
      std::map<int, std::shared_ptr<Source>> sources, pSources;
      int pw, ph, pTexW = 0, pTexH = 0;
      adou::comp::ViewRect pView{}, fView{};
      bool presentDirty, compositeDirty;
      bool pActive = false, pCreateFailed = false;
      double pSince = 0;
      {
        std::lock_guard<std::mutex> lk(mu_);
        specs = specs_;
        targets = targets_;
        sources = sources_;
        pw = pendingW_; ph = pendingH_;
        presentDirty = presentDirty_;
        compositeDirty = compositeDirty_;
        presentDirty_ = false;
        compositeDirty_ = false;
        pActive = pendingActive_;
        pCreateFailed = pendingCreateFailed_;
        pSpecs = pendingSpecs_;
        pSources = pendingSources_;
        pSince = pendingSince_;
        pTexW = pendingTexW_; pTexH = pendingTexH_;
        pView = pendingView_; fView = frontView_;
      }
      bool worked = false;
      std::vector<std::shared_ptr<Source>> toDestroy;
      struct PubAction {
        std::shared_ptr<Source> src;
        int vol = 0;
        double seek = -1;
        bool picture = false;
      };
      std::vector<PubAction> pubActions;
      {
        std::lock_guard<std::mutex> lk(ctxMu_);
        if (!ensureStage(pw, ph)) { Sleep(50); continue; }
        // 1) libmpv GPU render per source into its GPU texture.
        // Front sources keep playing; back (pending) sources
        // render their first frames muted behind them.
        auto renderOne = [&](const std::shared_ptr<Source>& src) -> bool {
          if (!src->picture || src->renderDead.load() || !src->render)
            return false;
          uint64_t flags = api_.render_context_update(src->render);
          bool nf = (flags & MPV_RENDER_UPDATE_FRAME) ||
                    src->pendingFrame.exchange(false);
          // Never render before mpv has a real frame: rendering an
          // empty context succeeds with a transparent texture and
          // would fake the first frame (black-screen class).
          if (!src->frameAvailable.load() && !src->firstFrame.load()) {
            if (nf) src->pendingFrame = true;
            return false;
          }
          if (!src->tex) nf = true;
          int wantW = src->wantW.load(), wantH = src->wantH.load();
          bool sizeChange = src->tex &&
              (std::abs(wantW - src->texW) > 16 ||
               std::abs(wantH - src->texH) > 16);
          // Size change alone must not swap in a cleared texture
          // mid-play (half/transparent picture): keep the old full
          // texture (quad scales it) until a real new frame.
          if (!nf) return false;
          ID3D11Texture2D* tex = src->tex;
          ID3D11ShaderResourceView* srv = src->srv;
          ID3D11RenderTargetView* rtv = src->rtv;
          bool fresh = false;
          if (!tex || sizeChange) {
            tex = nullptr; srv = nullptr; rtv = nullptr;
            if (!makeTex(wantW, wantH, &tex, &srv, &rtv)) return false;
            fresh = true;
          }
          float clear[4] = {0, 0, 0, 0};
          ctx_->ClearRenderTargetView(rtv, clear);
          mpv_d3d11_fbo fbo{tex};
          int flip = 0;
          int blockForTarget = 0;  // fix 5
          mpv_render_param rp[] = {
              {MPV_RENDER_PARAM_D3D11_FBO, &fbo},
              {MPV_RENDER_PARAM_FLIP_Y, &flip},
              {MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME, &blockForTarget},
              {MPV_RENDER_PARAM_INVALID, nullptr}};
          ctx_->ClearState();  // fix 2
          int rr = api_.render_context_render(src->render, rp);
          if (rr < 0) {
            int errs = ++src->renderErrs;
            if (errs <= 3 || errs % 60 == 0)
              logLine("gpu16 key=" + std::to_string(src->key) +
                      " render failed: " + api_.error_string(rr) +
                      " count=" + std::to_string(errs));
            if (fresh) {
              if (rtv) rtv->Release();
              if (srv) srv->Release();
              if (tex) tex->Release();
            }
            return false;
          }
          src->renderErrs = 0;
          if (fresh) {
            if (src->rtv) src->rtv->Release();
            if (src->srv) src->srv->Release();
            if (src->tex) src->tex->Release();
            src->tex = tex; src->srv = srv; src->rtv = rtv;
            src->texW = wantW; src->texH = wantH;
          }
          if (!src->firstFrame.exchange(true))  // fix 6
            logLine("gpu16 key=" + std::to_string(src->key) +
                    " first frame " + std::to_string(src->texW) + "x" +
                    std::to_string(src->texH) + " hwdec=" +
                    adou::comp::hwModeName(src->hwMode));
          return true;
        };
        bool anyNew = false;
        for (auto& kv : sources) anyNew |= renderOne(kv.second);
        for (auto& kv : pSources) {
          bool dup = false;
          for (auto& c : sources) if (c.second == kv.second) dup = true;
          if (!dup) renderOne(kv.second);
        }
        bool allPictureReady = true, anyPicture = false;
        for (auto& kv : sources)
          if (kv.second->picture) {
            anyPicture = true;
            if (!kv.second->firstFrame.load()) allPictureReady = false;
          }
        // 2) Shader composite into stage back texture (GPU only).
        auto drawBack = [&](const std::vector<LayerSpec>& sp2,
                            const std::map<int, std::shared_ptr<Source>>&
                                srcMap) -> bool {
          int back = 1 - front_;
          float clear[4] = {0, 0, 0, 0};  // transparent base
          ctx_->ClearRenderTargetView(rtv_[back], clear);
          bool drew = false;
          for (auto& sp : sp2) {
            if (!(sp.video || sp.image || sp.capture || sp.freeze))
              continue;
            auto it = srcMap.find(sp.key);
            if (it == srcMap.end()) continue;
            auto& src = it->second;
            if (src->renderDead.load() || !src->srv ||
                !src->firstFrame.load())
              continue;
            double dx = sp.x, dy = sp.y, dw = sp.w, dh = sp.h;
            float u0, v0, u1, v1;
            if (sp.freeze && sp.srcW > 0 && texW_ > 0) {
              u0 = (float)std::max(0.0, sp.srcX / texW_);
              v0 = (float)std::max(0.0, sp.srcY / texH_);
              u1 = (float)std::min(1.0, (sp.srcX + sp.srcW) / texW_);
              v1 = (float)std::min(1.0, (sp.srcY + sp.srcH) / texH_);
            } else {
              auto cuv = adou::comp::cropUv(sp.w, sp.h, sp.cropL,
                                            sp.cropR, sp.cropT, sp.cropB);
              u0 = (float)cuv.u0; v0 = (float)cuv.v0;
              u1 = (float)cuv.u1; v1 = (float)cuv.v1;
              if (sp.keepRatio && src->aspect.load() > 0) {
                double croppedAspect = src->aspect.load() *
                    ((cuv.u1 - cuv.u0) / std::max(0.01, cuv.v1 - cuv.v0));
                auto lb = adou::comp::letterbox(sp.x, sp.y, sp.w, sp.h,
                                                croppedAspect);
                dx = lb.x; dy = lb.y; dw = lb.w; dh = lb.h;
              }
            }
            if (std::abs(sp.rotation) < 0.01) {
              // Picture fills every pixel of the frame: cover
              // fractional edges outward, no 1px black seam
              // between abutting layers (frame line inside edge).
              auto cov = adou::comp::pixelCoverRect(dx, dy, dw, dh);
              dx = cov.x; dy = cov.y; dw = cov.w; dh = cov.h;
            }
            drawCompQuad(rtv_[back], texW_, texH_, src->srv,
                         dx + dw / 2, dy + dh / 2, dw / 2, dh / 2,
                         u0, v0, u1, v1, sp.rotation, sp.opacity,
                         sp.useAlpha, sp.brightness, sp.contrast,
                         sp.saturation, sp.gamma);
            drew = true;
          }
          return drew;
        };
        bool swapped = false;
        auto commitFront = [&](bool drew, bool anyPic) {
          front_ = 1 - front_;
          frontHasPicture_ = drew && anyPic;
          ++frameSeq;
          frameReady = true;
          swapped = true;
        };
        auto compositeCurrent = [&]() {
          if (!anyNew && !compositeDirty) return;
          // Immediate path hold: never timeout-swap to black.
          if (adou::comp::holdOldPicture(
                  awaitingFirst_.load(), frontHasPicture_.load(),
                  allPictureReady, nowSec() - awaitingSince_.load()))
            return;
          bool drew = drawBack(specs, sources);
          commitFront(drew, anyPicture);
          if (allPictureReady) awaitingFirst_ = false;
        };
        if (pActive) {
          // Merged back set: pending sources + reused front ones.
          std::map<int, std::shared_ptr<Source>> merged;
          std::map<int, LayerSpec> firstSpec;
          std::map<int, double> wantVol;
          for (auto& sp : pSpecs) {
            if (!firstSpec.count(sp.key)) firstSpec[sp.key] = sp;
            wantVol[sp.key] = std::max(wantVol[sp.key], sp.volume);
          }
          for (auto& kv : firstSpec) {
            auto pit = pSources.find(kv.first);
            if (pit != pSources.end()) { merged[kv.first] = pit->second; continue; }
            auto cit = sources.find(kv.first);
            if (cit != sources.end() &&
                sameIdentity(cit->second, kv.second))
              merged[kv.first] = cit->second;
          }
          bool ready = true, anyPic = false;
          for (auto& kv : firstSpec) {
            const LayerSpec& sp = kv.second;
            if (!(sp.video || sp.image || sp.capture || sp.freeze))
              continue;
            anyPic = true;
            auto it = merged.find(kv.first);
            if (it == merged.end() || !it->second->firstFrame.load() ||
                !it->second->srv || it->second->renderDead.load())
              ready = false;
          }
          bool failed = pCreateFailed;
          for (auto& kv : pSources)
            if (kv.second->picture && kv.second->endError.load() &&
                !kv.second->firstFrame.load() && kv.second->hwMode >= 2)
              failed = true;
          auto action = adou::comp::switchDecision(
              true, frontHasPicture_.load(), ready, failed,
              nowSec() - pSince);
          if (action == adou::comp::SwitchAction::SwapToBack) {
            if (pTexW > 0 && (pTexW != texW_ || pTexH != texH_))
              ensureStage(std::max(16, pTexW & ~1),
                          std::max(16, pTexH & ~1));
            bool drew = drawBack(pSpecs, merged);
            bool publish = false;
            {
              std::lock_guard<std::mutex> lk(mu_);
              if (pendingActive_ && specsEqual(pendingSpecs_, pSpecs)) {
                for (auto& kv : sources) {
                  bool kept = false;
                  for (auto& m : merged) if (m.second == kv.second) kept = true;
                  if (!kept) toDestroy.push_back(kv.second);
                }
                specs_ = pSpecs;
                frontView_ = pView;
                fView = pView;
                sources_ = merged;
                pendingSources_.clear();
                pendingSpecs_.clear();
                pendingActive_ = false;
                if (pTexW > 0) {
                  pendingW_ = std::max(16, pTexW & ~1);
                  pendingH_ = std::max(16, pTexH & ~1);
                }
                compositeDirty_ = true;
                publish = true;
              }
            }
            if (publish) {
              commitFront(drew, anyPic);
              awaitingFirst_ = false;
              for (auto& kv : merged) {
                PubAction a;
                a.src = kv.second;
                a.vol = (int)std::lround(wantVol[kv.first]);
                a.picture = kv.second->picture;
                // No seek at publish: back was paused AT the
                // in-point, swap+unpause tops the old picture
                // directly (seeking back after presenting the
                // prepared frame froze/flashed it).
                (void)firstSpec;
                pubActions.push_back(a);
              }
              logLine("gpu19 switch swapped to prepared back picture");
            } else {
              compositeCurrent();  // superseded mid-draw; front safe
            }
          } else if (action ==
                     adou::comp::SwitchAction::KeepFrontFailed) {
            bool dropped = false;
            {
              std::lock_guard<std::mutex> lk(mu_);
              if (pendingActive_ && specsEqual(pendingSpecs_, pSpecs)) {
                for (auto& kv : pendingSources_)
                  toDestroy.push_back(kv.second);
                pendingSources_.clear();
                pendingSpecs_.clear();
                pendingActive_ = false;
                dropped = true;
              }
            }
            if (dropped) {
              ++switchFailures;
              logLine("gpu19 switch failed/timeout, old picture kept");
            }
            compositeCurrent();
          } else {
            compositeCurrent();  // front keeps playing
          }
        } else {
          compositeCurrent();
        }
        // 3) Same stage texture to canvas + display, same frame.
        if (swapped || presentDirty) {
          presentAll(targets, fView);
          worked = true;
        }
      }
      // Unpause/volume the new front FIRST, retire old sources
      // on the cleanup thread: render loop never stalls here.
      for (auto& a : pubActions) {
        a.src->specVolume = a.vol;
        applyVolume(a.src, a.vol);
        setPausedSource(a.src,
                        a.picture ? globalPaused_.load() : false);
      }
      for (auto& src : toDestroy) queueDestroy(src);
      if (!worked) Sleep(2);
    }
  }
};

}  // namespace adou::engine
