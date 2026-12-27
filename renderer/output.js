'use strict';
/**
 * 全屏输出窗口（一路显卡输出一个窗口，v0.3.3 原版屏幕管理模型）：
 * 找到绑定本 displayId 的显示器，对每块压在该显示器上的屏幕取交集切片：
 * 交集在显示器内的位置 -> 输出窗口 dest；交集在屏幕 loadRect 中的
 * 比例位置 -> layoutRect 上的 source（画布取画区域），含旋转取画。
 * 屏幕可跨多个显示器，每个输出窗口只画自己那一份。
 */
(function () {
  const L = window.PlayoutLogic;
  const params = new URLSearchParams(location.search);
  const displayId = params.get('displayId') || '';
  const viewport = document.getElementById('viewport');
  const blackoutEl = document.getElementById('blackout');
  const identifyEl = document.getElementById('identify');
  const identifyIndexEl = identifyEl.querySelector('.identify-index');
  const identifyLabelEl = identifyEl.querySelector('.identify-label');
  const identifyResolutionEl = identifyEl.querySelector('.identify-resolution');

  /** 当前代场景的切片视图 screenId -> {wrapEl, stageEl, renderer}。
      转场时旧代整体移入 fade 容器淡出、新代在下面淡入（声音同步淡变），
      切片 dest/source 计算与平时完全一致，跨口拼接不受转场影响。 */
  let screenViews = new Map();
  let fading = null; // {views:Map, container, raf, startedAt, durationMs}
  let lastState = null;
  let lastTakeCounter = -1;
  let lastTransitionId = null;
  let lastSeekCounter = 0;
  let pendingSeek = null; // 元数据未到时排队的 seek，loadedmetadata 后补上
  let identifyTimer = null;

  /** 本输出的全部切片（按屏幕 z 升序，后画的在上层） */
  function slicesForThisDisplay(state) {
    const port = L.portForOutput(state.displayPorts || [], displayId);
    if (!port) return [];
    return L.slicesForPort(state.screens || [], port,
      { width: window.innerWidth, height: window.innerHeight },
      state.canvas || { x: 0, y: 0 });
  }

  function layerForHost(host) {
    const layers = (lastState && lastState.scene &&
      Array.isArray(lastState.scene.layers)) ? lastState.scene.layers : [];
    return layers.find((l) => l && host && l.id === host.dataset.layerId) ||
      null;
  }
  function effectiveLayerId(layer) {
    return layer ? (layer.cloneOf || layer.id) : '';
  }
  /** 输出 autoplay 该不该拉起这个媒体：playing/visible/定格已结束/
      暂停/黑屏静音/mpv 接管全算，独立音乐不受传输暂停影响。 */
  function mediaShouldPlay(el, host) {
    if (!el || !host || !lastState || !el.getAttribute('src')) return false;
    if (el.dataset.frameSync === 'slave' || el.ended) return false;
    if (host.dataset.ended) return false; // freeze/next/goto 已结束
    if (host.style.display === 'none' || el.style.display === 'none' ||
        el.style.visibility === 'hidden') return false;
    const layer = layerForHost(host);
    if (!layer || layer.playing === false) return false;
    if (layer.type !== 'audio' && !layer.visible) return false;
    const mpvOwned = (lastState.playbackCore === 'native' ||
        lastState.playbackCore === 'mpv') &&
      (lastState.mpvLayerIds || []).includes(effectiveLayerId(layer));
    if (mpvOwned) return false;
    if (lastState.blackout && lastState.blackoutMute) return false;
    if (lastState.blackout && layer.type !== 'audio') return false;
    if (lastState.transportPaused) {
      const independent = layer.type === 'audio' &&
        (lastState.independentAudioLayerIds || []).includes(layer.id);
      if (!independent) return false;
    }
    return true;
  }
  function resetRate(el) {
    if (el && el.playbackRate !== 1) {
      try { el.playbackRate = 1; } catch (_e) { /* ignore */ }
    }
  }

  function destroyView(view) {
    // 帧同步监听先摘掉，销毁后 rVFC/timeupdate 不能再攥着元素回调
    view.wrapEl.querySelectorAll('video').forEach((video) => {
      if (typeof video._frameSyncDetach === 'function') {
        video._frameSyncDetach();
      }
      resetRate(video);
    });
    if (view.renderer && typeof view.renderer.destroy === 'function') {
      try { view.renderer.destroy(); } catch (_e) { /* 忽略销毁异常 */ }
    }
    view.wrapEl.remove();
  }
  function removeScreenView(id) {
    const view = screenViews.get(id);
    if (!view) return;
    screenViews.delete(id);
    destroyView(view);
  }
  function setViewsGain(views, gain) {
    views.forEach((view) => {
      if (view.renderer.setAudioGain) view.renderer.setAudioGain(gain);
    });
  }
  /** 结束/打断转场：旧代立即销毁，新代增益恢复 1（连点最后一次为准） */
  function finishTransition() {
    if (!fading) return;
    cancelAnimationFrame(fading.raf);
    fading.views.forEach(destroyView);
    fading.container.remove();
    fading = null;
    setViewsGain(screenViews, 1);
    viewport.dataset.transitionProgress = '1';
  }
  function startTransition(durationMs, prevState) {
    finishTransition(); // 打断上一场未完成的转场
    if (!(durationMs > 0) || !screenViews.size || !prevState) return false;
    const container = document.createElement('div');
    container.className = 'transition-fade-out';
    container.style.cssText =
      'position:absolute;inset:0;z-index:5000;pointer-events:none;opacity:1;';
    // 旧代视图整体搬进 fade 容器（DOM 搬移不中断视频/音乐播放）
    screenViews.forEach((view) => container.appendChild(view.wrapEl));
    viewport.appendChild(container);
    fading = {
      views: screenViews, container: container,
      startedAt: performance.now(), durationMs: durationMs, raf: 0,
      prevState: prevState,
    };
    screenViews = new Map();
    viewport.dataset.transitionProgress = '0';
    const step = () => {
      if (!fading) return;
      const p = Math.min(1, (performance.now() - fading.startedAt) / fading.durationMs);
      const env = L.fadeEnvelope ? L.fadeEnvelope(p) : { out: 1 - p, into: p };
      fading.container.style.opacity = String(env.out);
      setViewsGain(fading.views, env.out);   // 旧声音淡出
      setViewsGain(screenViews, env.into);   // 新声音淡入
      viewport.dataset.transitionProgress = String(Math.round(p * 1000) / 1000);
      if (p < 1) fading.raf = requestAnimationFrame(step);
      else finishTransition();
    };
    fading.raf = requestAnimationFrame(step);
    return true;
  }

  function ensureScreenView(screen) {
    let view = screenViews.get(screen.id);
    if (!view) {
      const wrapEl = document.createElement('div');
      wrapEl.className = 'screen-wrap';
      wrapEl.dataset.screenId = screen.id;
      const stageEl = document.createElement('div');
      stageEl.className = 'screen-stage';
      wrapEl.appendChild(stageEl);
      viewport.appendChild(wrapEl);
      view = { wrapEl, stageEl, renderer: window.StageRender.createRenderer(stageEl) };
      screenViews.set(screen.id, view);
    }
    return view;
  }

  /* ============================================================
     v0.9.0 清单63 输出帧同步（Zhang 视频：左右两半错位撕裂）
     根源：每块屏幕切片各建一个渲染器、同一视频各播一份，
     两份时钟慢慢漂移，拼接处就错位。
     改法：同一输出窗口内同一图层只解码一份——第一块切片的
     <video> 是主源，其余切片不再自己播，逐帧把主源的同一帧
     画到自己的画布上。两半永远是同一帧，拼接无错位。
     跨显示器（不同输出窗口）用控制端下发的统一墙钟对齐漂移。
     ============================================================ */
  let syncRaf = 0;
  let lastClockCheck = 0;

  function drawSharedFrame(masterVideo, slaveVideo, canvas) {
    const layerEl = slaveVideo.parentElement;
    const lw = layerEl.clientWidth || 0;
    const lh = layerEl.clientHeight || 0;
    if (!lw || !lh || masterVideo.readyState < 2 ||
        !masterVideo.videoWidth) return false;
    // 清单120：从属画布按输出窗口物理尺寸封顶，不按 4K 素材尺寸复制
    const cap = Math.max(1280, window.innerWidth || 0, window.innerHeight || 0);
    const scale = Math.min(1, cap / Math.max(lw, lh));
    const bw = Math.max(2, Math.round(lw * scale));
    const bh = Math.max(2, Math.round(lh * scale));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, bw, bh);
    // 复刻从属 video 的裁剪盒（applyCrop 写的 width/height/margin %）
    const pct = (v, dflt) => {
      const n = parseFloat(v);
      return Number.isFinite(n) ? n : dflt;
    };
    const boxW = bw * pct(slaveVideo.style.width, 100) / 100;
    const boxH = bh * pct(slaveVideo.style.height, 100) / 100;
    const boxX = bw * pct(slaveVideo.style.marginLeft, 0) / 100;
    // CSS margin-top 百分比按容器宽度算，画布换算同样用 bw 不能用 bh
    const boxY = bw * pct(slaveVideo.style.marginTop, 0) / 100;
    // clip-path inset（非拉伸裁剪）同样复刻
    const clip = /inset\(([\d.]+)%\s+([\d.]+)%\s+([\d.]+)%\s+([\d.]+)%\)/
      .exec(slaveVideo.style.clipPath || '');
    ctx.save();
    if (clip) {
      ctx.beginPath();
      ctx.rect(bw * Number(clip[4]) / 100, bh * Number(clip[1]) / 100,
        bw * (1 - (Number(clip[4]) + Number(clip[2])) / 100),
        bh * (1 - (Number(clip[1]) + Number(clip[3])) / 100));
      ctx.clip();
    }
    // object-fit：fill 拉伸 / contain 完整 / cover 裁满
    const fit = slaveVideo.style.objectFit || 'fill';
    const vw = masterVideo.videoWidth;
    const vh = masterVideo.videoHeight;
    let dw = boxW, dh = boxH;
    if (fit === 'contain' || fit === 'cover' ||
        fit === 'scale-down' || fit === 'none') {
      const s = fit === 'cover'
        ? Math.max(boxW / vw, boxH / vh)
        : Math.min(boxW / vw, boxH / vh);
      dw = vw * s;
      dh = vh * s;
      if (fit === 'none') { dw = vw * scale; dh = vh * scale; }
    }
    try {
      ctx.drawImage(masterVideo,
        boxX + (boxW - dw) / 2, boxY + (boxH - dh) / 2, dw, dh);
    } catch (_e) { ctx.restore(); return false; }
    ctx.restore();
    return true;
  }

  function syncGeneration(views) {
    // layerId -> [{video}]（只管 video，音乐/图片无帧同步问题）
    const groups = new Map();
    views.forEach((view) => {
      view.wrapEl.querySelectorAll('.stage-layer').forEach((layerEl) => {
        const video = layerEl.querySelector(':scope > video');
        if (!video) return;
        const id = layerEl.dataset.layerId;
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(video);
      });
    });
    let shared = 0;
    groups.forEach((videos) => {
      // 播放列表切到图片项时 video 隐藏：整组不接管，各自显示图片
      const master = videos.find((v) => v.style.display !== 'none') ||
        videos[0];
      videos.forEach((video) => {
        const layerEl = video.parentElement;
        let canvas = layerEl.querySelector(':scope > canvas.frame-sync');
        if (videos.length < 2 || video === master ||
            master.style.display === 'none' ||
            video.style.display === 'none') {
          if (canvas) canvas.remove();
          const wasSlave = video.dataset.frameSync === 'slave';
          video.dataset.frameSync = videos.length > 1 &&
            video === master && master.style.display !== 'none'
            ? 'master' : '';
          if (video.dataset.frameSync !== 'master' &&
              typeof video._frameSyncDetach === 'function') {
            video._frameSyncDetach();
          }
          if (video.style.visibility === 'hidden') {
            video.style.visibility = '';
          }
          if (wasSlave) {
            // 从从属恢复独立播放（切片数变少等）：playing/隐藏/定格/
            // 暂停全要尊重，不能无条件拉起来
            resetRate(video);
            if (video.paused && mediaShouldPlay(video, layerEl)) {
              video.play().catch(() => {});
            }
          }
          return;
        }
        // 从属切片：停掉自己的解码，画面逐帧画主源同一帧
        shared += 1;
        video.dataset.frameSync = 'slave';
        if (typeof video._frameSyncDetach === 'function') {
          video._frameSyncDetach();
        }
        if (!video.paused) video.pause();
        resetRate(video);
        video.muted = true;
        video.style.visibility = 'hidden';
        if (!canvas) {
          canvas = document.createElement('canvas');
          canvas.className = 'frame-sync';
          canvas.style.cssText =
            'position:absolute;inset:0;width:100%;height:100%;display:block;';
          layerEl.appendChild(canvas);
        }
        if (drawSharedFrame(master, video, canvas)) {
          canvas.dataset.frameTime =
            String(Math.round(master.currentTime * 1000) / 1000);
        }
      });
      if (videos.length > 1 && master.style.display !== 'none') {
        master.dataset.frameSync = 'master';
        // 主源每呈现一帧就立刻把同一帧画给从属切片（定时器兜底）。
        // 监听必须可摘：主源被移除/不再是主源时 detach，
        // rVFC 不能无限自续攥着已销毁元素回调。
        if (typeof master._frameSyncDetach !== 'function') {
          let lastDrawnTime = -1;
          let stopped = false;
          const detach = () => {
            if (stopped) return;
            stopped = true;
            master.removeEventListener('timeupdate', redraw);
            if (master._frameSyncDetach === detach) {
              delete master._frameSyncDetach;
            }
            delete master.dataset.frameSyncWired;
          };
          const redraw = () => {
            if (stopped || !master.isConnected ||
                master.dataset.frameSync !== 'master') {
              detach();
              return;
            }
            // 同一帧不重复画；timeupdate 是窗口被遮挡时逐帧回调的兜底
            if (Math.abs(master.currentTime - lastDrawnTime) < 0.005) return;
            lastDrawnTime = master.currentTime;
            syncGeneration(screenViews);
            if (fading) syncGeneration(fading.views);
          };
          master._frameSyncDetach = detach;
          master.dataset.frameSyncWired = '1';
          master.addEventListener('timeupdate', redraw);
          if (typeof master.requestVideoFrameCallback === 'function') {
            const onFrame = () => {
              if (stopped) return;
              redraw();
              if (!stopped) {
                try { master.requestVideoFrameCallback(onFrame); }
                catch (_e) { detach(); }
              }
            };
            try { master.requestVideoFrameCallback(onFrame); }
            catch (_e) { /* 忽略，timeupdate 兜底 */ }
          }
        }
      } else if (typeof master._frameSyncDetach === 'function') {
        master._frameSyncDetach();
      }
    });
    return shared;
  }

  /** 跨输出窗口统一墙钟对齐：漂移 >0.15s 才 seek，不频繁打扰播放 */
  function alignToClock() {
    const sync = lastState && lastState.sync;
    const active = !!(sync && sync.playing &&
      !lastState.transportPaused && !lastState.blackout);
    const layers = (lastState && lastState.scene &&
      Array.isArray(lastState.scene.layers)) ? lastState.scene.layers : [];
    screenViews.forEach((view) => {
      view.wrapEl.querySelectorAll('.stage-layer').forEach((layerEl) => {
        const video = layerEl.querySelector(':scope > video');
        if (!video) return;
        const layer = layers.find((l) => l && l.id === layerEl.dataset.layerId);
        if (!active || video.dataset.frameSync === 'slave' ||
            video.paused || video.ended || layerEl.dataset.ended ||
            !layer || layer.type !== 'video' ||
            layer.playing === false || !layer.visible ||
            !Number.isFinite(video.duration) || video.duration <= 0) {
          // 校准停用/暂停/定格时倍速必须回 1，不能带着 0.94/1.06 一直漂
          resetRate(video);
          return;
        }
        // 克隆按源图层的 trim/时钟算应播时间，克隆自己的 trim
        // 与源不一致时也不能把克隆 seek 离源
        const sourceLayer = (layer.cloneOf &&
          layers.find((l) => l && l.id === layer.cloneOf)) || layer;
        const expected = L.expectedSyncTime
          ? L.expectedSyncTime(sync, sourceLayer, video.duration, Date.now())
          : null;
        if (expected == null) { resetRate(video); return; }
        const range = L.trimRange
          ? L.trimRange(sourceLayer, video.duration)
          : { start: 0, end: video.duration };
        const span = range.end === Infinity
          ? video.duration : range.end - range.start;
        const loops = L.layerLoops ? L.layerLoops(sourceLayer)
          : !!(sourceLayer.endAction &&
              sourceLayer.endAction.type === 'loop');
        // 清单123 与画布/mpv 同一校准规则：小漂移微调倍速，
        // 大漂移 seek；循环回绕按裁剪区间环形距离
        const fix = L.driftCorrection
          ? L.driftCorrection(video.currentTime, expected, video.duration,
              loops, span)
          : { action: 'none', rate: 1 };
        if (fix.action === 'seek') {
          try { video.currentTime = fix.target; } catch (_e) { /* 忽略 */ }
          resetRate(video);
        } else {
          video.playbackRate = fix.rate;
        }
      });
    });
  }

  let syncPeriod = 0;
  function syncLoop() {
    // 有拼接从属才 16ms 跟帧；没有拼接只 500ms 对一次墙钟，
    // 不再每 16ms 全量扫 DOM（清单120 两个 4K 卡顿源之一）。
    let shared = syncGeneration(screenViews);
    if (fading) shared += syncGeneration(fading.views);
    viewport.dataset.frameSyncShared = String(shared);
    const now = performance.now();
    if (now - lastClockCheck > 500) {
      lastClockCheck = now;
      alignToClock();
    }
    const want = shared > 0 ? 16 : 500;
    if (want !== syncPeriod) {
      syncPeriod = want;
      clearInterval(syncRaf);
      syncRaf = setInterval(syncLoop, want);
    }
  }
  function ensureSyncLoop() {
    if (!syncRaf) { syncPeriod = 16; syncRaf = setInterval(syncLoop, 16); }
    else if (syncPeriod !== 16) syncLoop(); // 有拼接立刻切回跟帧
  }

  function applyScreens(state, restart) {
    // 重复 screen id 只取第一块切片，不能两块共用同一视图互相覆盖
    const seenScreens = new Set();
    const slices = slicesForThisDisplay(state).filter((sl) => {
      if (!sl.screen || seenScreens.has(sl.screen.id)) return false;
      seenScreens.add(sl.screen.id);
      return true;
    });
    const wanted = new Set(slices.map((sl) => sl.screen.id));
    for (const id of [...screenViews.keys()]) {
      if (!wanted.has(id)) removeScreenView(id);
    }
    // 无切片时 viewport 保持纯黑（识别覆盖层仍可显示）
    // 音频只出一次：仅当本输出是控制端指定的出声口、且是第一块
    // 切片时才允许出声，其余切片/输出全部静音渲染。
    const audioDisplayId = state.audioDisplayId;
    const thisDisplayOwnsAudio = audioDisplayId == null ||
      String(audioDisplayId) === String(displayId);
    slices.forEach((slice, sliceIndex) => {
      const screen = slice.screen;
      const view = ensureScreenView(screen);
      const dest = slice.dest;
      view.wrapEl.style.left = dest.x + 'px';
      view.wrapEl.style.top = dest.y + 'px';
      view.wrapEl.style.width = dest.width + 'px';
      view.wrapEl.style.height = dest.height + 'px';
      view.wrapEl.style.zIndex = String(screen.z || 0);
      view.wrapEl.dataset.dest = JSON.stringify(dest);
      view.wrapEl.dataset.source = JSON.stringify(slice.source);
      // 清单121 播放芯：图层按 dest 实际像素建框（renderScale），
      // stage 变换的 source 同步缩放，落位与原来逐像素一致。
      const rs = window.PlaybackCore
        ? window.PlaybackCore.outputRenderScale(slice.source, dest, screen.rotation || 0)
        : 1;
      view.renderScale = rs;
      const t = L.sliceTransform(
        { x: slice.source.x * rs, y: slice.source.y * rs,
          width: slice.source.width * rs, height: slice.source.height * rs },
        { x: 0, y: 0, width: dest.width, height: dest.height },
        screen.rotation || 0);
      view.stageEl.style.transform = t.transform;
      view.renderer.render(state.scene, state.canvas, {
        restartVideosOnSceneChange: restart,
        blackout: !!state.blackout,
        blackoutMute: !!state.blackoutMute,
        transportPaused: !!state.transportPaused,
        independentAudioLayerIds: state.independentAudioLayerIds || [],
        audioEnabled: thisDisplayOwnsAudio && sliceIndex === 0,
        // v0.15.0 mpv 原型接管的视频图层：原芯停解码隐藏，画面由
        // mpv 子窗口直出（少一路 Chromium 4K 解码是换芯目的）
        slaveVideoLayerIds: (state.playbackCore === 'native' || state.playbackCore === 'mpv')
          ? (state.mpvLayerIds || []) : [],
        // 清单154 原生纹理：healthy 显形接管，pending 藏着画确认，
        // 旧芯画面照常显示，确认失败也绝不黑
        nativeVideoLayerIds: state.nativeLayerIds || [],
        nativePendingLayerIds: state.nativePendingLayerIds || [],
        audioGain: fading ? 0 : 1,
        renderScale: view.renderScale || 1,
        volumeScale: state.outputVolume == null
          ? 0.8 : Math.max(0, Math.min(100, state.outputVolume)) / 100,
        editBadges: false,
      });
    });
  }

  function formatResolution(resolution) {
    if (!resolution) return '';
    if (typeof resolution === 'string') return resolution;
    if (resolution.width && resolution.height) {
      return resolution.width + ' × ' + resolution.height;
    }
    return '';
  }

  function applyIdentify(state) {
    if (identifyTimer) {
      clearTimeout(identifyTimer);
      identifyTimer = null;
    }
    const identify = state && state.identify;
    const remaining = identify ? identify.until - Date.now() : 0;
    if (!identify || remaining <= 0) {
      identifyEl.style.display = 'none';
      return;
    }
    const labels = identify.labels || {};
    const info = labels[displayId] || {};
    identifyIndexEl.textContent = info.index != null ? String(info.index) : displayId;
    identifyLabelEl.textContent = info.label || '';
    identifyLabelEl.style.display = info.label ? '' : 'none';
    const resolution = formatResolution(info.resolution);
    identifyResolutionEl.textContent = resolution;
    identifyResolutionEl.style.display = resolution ? '' : 'none';
    identifyEl.style.display = 'flex';
    // 到期自动隐藏，即使控制端不再推送新状态
    identifyTimer = setTimeout(() => {
      identifyTimer = null;
      identifyEl.style.display = 'none';
    }, remaining);
  }

  /** 执行一次 seek：指定图层时源+克隆一起 seek（共用进度）；
      元数据未到的元素排队，loadedmetadata 后补 seek 不能丢。 */
  function runSeek(seek) {
    if (!seek) return;
    const layers = (lastState && lastState.scene &&
      Array.isArray(lastState.scene.layers)) ? lastState.scene.layers : [];
    const seekLayer = seek.layerId
      ? layers.find((l) => l && l.id === seek.layerId) : null;
    const seekEffective = seekLayer
      ? effectiveLayerId(seekLayer) : (seek.layerId || '');
    let stillPending = false;
    screenViews.forEach((view) => {
      view.wrapEl.querySelectorAll('video,audio').forEach((el) => {
        const host = el.closest('[data-layer-id]');
        if (!host || !el.getAttribute('src')) return;
        if (el.dataset.frameSync === 'slave') return; // 主源 seek 后同帧
        if (el.style.display === 'none') return; // 播放列表图片项
        if (seekEffective) {
          const layer = layerForHost(host);
          const eff = layer ? effectiveLayerId(layer)
            : host.dataset.layerId;
          if (eff !== seekEffective) return;
        }
        if (!Number.isFinite(el.duration) || el.duration <= 0) {
          stillPending = true;
          if (!el.dataset.seekWired) {
            el.dataset.seekWired = '1';
            el.addEventListener('loadedmetadata', () => {
              if (pendingSeek) runSeek(pendingSeek);
            });
          }
          return;
        }
        resetRate(el);
        try {
          el.currentTime = Math.max(0,
            Math.min(Number(seek.time) || 0, el.duration));
        } catch (_e) { /* 未就绪忽略，pending 已排队 */ }
      });
    });
    pendingSeek = stillPending ? seek : null;
  }

  function apply() {
    if (!lastState) return;
    const restart = lastState.takeCounter !== lastTakeCounter;
    lastTakeCounter = lastState.takeCounter;
    // 转场：控制端在切换提交时下发 transition{id,durationMs}；新 id 到达
    // 即把当前代场景转入淡出层。黑屏/暂停时立即结束转场不淡。
    const tr = lastState.transition || null;
    if (tr && tr.id !== lastTransitionId) {
      lastTransitionId = tr.id;
      if (tr.durationMs > 0 && !lastState.blackout && !lastState.transportPaused) {
        startTransition(tr.durationMs, lastState);
      } else {
        finishTransition();
      }
    }
    if (lastState.blackout || lastState.transportPaused) finishTransition();
    applyScreens(lastState, restart);
    // 控制端拖进度条：指定图层只 seek 该视频（清单77，克隆同 seek），
    // 未指定全部同步；元数据未到排队补 seek
    const seek = lastState.seek || null;
    if (seek && seek.counter !== lastSeekCounter) {
      lastSeekCounter = seek.counter;
      runSeek(seek);
    } else if (pendingSeek) {
      runSeek(pendingSeek);
    }
    // 转场中途的重复推送（音量/亮度等）不要把新代增益重置为 1
    if (fading) {
      const p = Math.min(1, (performance.now() - fading.startedAt) / fading.durationMs);
      setViewsGain(screenViews, p);
      setViewsGain(fading.views, 1 - p);
    }
    // 清单107：播出自动播放——停住的媒体拉起来，但 playing=false/
    // 隐藏/定格已结束/暂停/黑屏静音/mpv 接管的一律不拉，
    // 独立音乐在传输暂停时照常拉起。
    screenViews.forEach((view) => {
      view.wrapEl.querySelectorAll('video,audio').forEach((el) => {
        const host = el.closest('[data-layer-id]');
        if (el.paused && mediaShouldPlay(el, host)) {
          el.play().catch(() => {});
        }
      });
    });
    ensureSyncLoop();
    const b = 1 + (Number(lastState.outputBrightness) || 0) / 100;
    const c = 1 + (Number(lastState.outputContrast) || 0) / 100;
    // 清单120：亮度对比度没改就不挂滤镜（整屏滤镜每帧复制一遍 4K）
    viewport.style.filter = (b === 1 && c === 1) ? ''
      : 'brightness(' + b + ') contrast(' + c + ')';
    // 输出音量/静音由渲染器按 audioEnabled + volumeScale 统一处理，
    // 这里绝不能把所有 video/audio 取消静音（会造成多路声音）。
    blackoutEl.style.display = 'none'; // 清单102 关闭输出由主进程关窗口回桌面，不黑盖
    applyIdentify(lastState);
  }

  if (window.playout) {
    // MPV 共享帧：贴到源图层宿主上，克隆图层逐帧复制同一帧
    // （只解一份、必然同步；源本身由 mpv 子窗口直出盖在上面）
    if (window.playout.onMpvPreviewFrame) {
      window.playout.onMpvPreviewFrame((frame) => {
        if (!frame || !frame.layerId || !frame.url) return;
        document.querySelectorAll(
          '[data-layer-id="' + frame.layerId + '"]').forEach((host) => {
          let img = host.querySelector('.shared-frame-img');
          if (!img) {
            img = document.createElement('img');
            img.className = 'shared-frame-img';
            img.alt = '';
            img.style.cssText = 'position:absolute;inset:0;width:100%;' +
              'height:100%;object-fit:fill;pointer-events:none';
            host.appendChild(img);
          }
          if (img.dataset.url !== frame.url) {
            img.dataset.url = frame.url;
            img.src = frame.url;
          }
          img.style.display = '';
        });
      });
    }
    window.playout.onProgramState((state) => {
      lastState = state;
      apply();
    });
  }
  window.addEventListener('resize', apply);

  // 安全出口：双击关闭这一显示器的输出（避免主屏被输出盖住时出不来）
  function closeSelf() {
    if (window.playout) window.playout.requestOutputClose(displayId);
  }
  window.addEventListener('dblclick', closeSelf);

  setTimeout(() => { document.getElementById('hint').style.opacity = '0'; }, 3500);
})();
