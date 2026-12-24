'use strict';
/**
 * 场景渲染器：把一个场景的图层渲染进一个「主画布」尺寸的容器。
 * 控制端的预编/节目监视器和每个全屏输出窗口共用同一套渲染逻辑。
 *
 * 按 layer.id 复用 DOM 元素（尤其是 <video>），所以 播出切换、
 * 属性拖动时视频不会从头重播。v0.2 新增：播放列表、小工具
 * （字幕/时钟/倒计时/正计时）、播放/结束模式（loop/once/times/duration
 * + freeze/hide/black/nextCue）、时间裁剪、画面裁剪、效果滤镜、
 * PDF 图层、黑场暂停、切换延续进度（同源视频元素池复用）。
 * v0.3.1：音乐（audio）图层；音频只允许一路渲染出声——调用方用
 * options.audioEnabled 指定唯一出声的渲染器（画布编辑/监视/多屏幕切片/
 * 多显示器之间不重复出声），options.volumeScale 为输出总音量系数，
 * options.editBadges=true 时音乐图层显示♪标记（仅编辑画布）。
 */
(function (root) {
  const L = root.PlayoutLogic || {};

  /* PlayoutLogic 缺字段时的兜底（旧版 logic.js 也能跑） */
  function trimRangeOf(layer, duration) {
    if (L.trimRange) return L.trimRange(layer, duration);
    const start = Math.max(0, layer.trimIn || 0);
    let end = layer.trimOut > 0 ? layer.trimOut : Infinity;
    if (duration > 0) end = Math.min(end, duration);
    return { start: start, end: end <= start ? Infinity : end };
  }
  function endDecisionOf(layer, state) {
    if (L.playEndDecision) return L.playEndDecision(layer, state);
    if (L.videoEndAction) return L.videoEndAction(layer);
    return (layer.playMode || (layer.loop === false ? 'once' : 'loop')) === 'loop'
      ? 'loop' : (layer.endMode || 'freeze');
  }

  function createRenderer(container) {
    container.classList.add('stage-canvas');
    /** layerId -> {el, type, playlistState} */
    const elements = new Map();
    /** 延续进度池：src -> 被移除的视频图层元素（切回同源素材时复用其进度） */
    const continuePool = new Map();
    let lastSceneId = null;
    let widgetTimer = null;
    /** 最近一次 render 的 options：{restartVideosOnSceneChange, blackout, blackoutMute, onLayerEnded} */
    let currentOptions = {};
    /** 本渲染器是否负责出声（全局只应有一个渲染器为 true） */
    function audioOn() { return currentOptions.audioEnabled === true; }
    function isIndependentAudio(layer) {
      const ids = currentOptions.independentAudioLayerIds;
      return !!(layer && layer.type === 'audio' && ids &&
        (typeof ids.has === 'function' ? ids.has(layer.id) : ids.includes(layer.id)));
    }
    function effMuted(layer) {
      return !audioOn() || !!layer.muted ||
        (!!currentOptions.transportPaused && !isIndependentAudio(layer)) ||
        !!(currentOptions.blackout && currentOptions.blackoutMute);
    }
    /** 传输暂停时媒体一律不播（单一权威：options.transportPaused）。
        黑场默认连声音一起停（blackoutMute）；关掉黑屏静音后黑场只盖画面，
        音乐/视频声音继续播（画面由调用方黑场遮罩盖住）。 */
    function transportStopped(layer) {
      // 清单137：独立音乐不受视频暂停影响（黑屏静音仍停）
      return (!!currentOptions.transportPaused && !isIndependentAudio(layer)) ||
        !!(currentOptions.blackout && currentOptions.blackoutMute);
    }
    /** 清单120 回显从属视频：同帧画布复制，不再单独解码一遍 */
    /** 清单124 mpv 接管多路时画布预览低帧步进：暂停连续解码，
        由控制端按主时钟定期跳帧，画面仍在、时钟仍准。 */
    function isLowFpsVideo(layer) {
      const ids = currentOptions.lowFpsVideoLayerIds;
      return !!(layer && layer.type === 'video' && ids &&
        (typeof ids.has === 'function' ? ids.has(layer.id) : ids.includes(layer.id)));
    }
    function isSlaveVideo(layer) {
      const ids = currentOptions.slaveVideoLayerIds;
      return !!(layer && layer.type === 'video' && ids &&
        (typeof ids.has === 'function' ? ids.has(layer.cloneOf||layer.id) : ids.includes(layer.cloneOf||layer.id)));
    }
    /** 清单154 原生纹理芯图层：healthy=已确认真帧可接管；
        pending=确认中，canvas 先藏着画、旧芯画面照常显示不黑。 */
    function nativeStateOf(layer) {
      if (!layer || layer.type !== 'video') return '';
      const has = (ids) => !!(ids &&
        (typeof ids.has === 'function' ? ids.has(layer.id) : ids.includes(layer.id)));
      const src={id:layer.cloneOf||layer.id}; const hasSrc=(ids)=>!!(ids&&(typeof ids.has==='function'?ids.has(src.id):ids.includes(src.id)));
      if (hasSrc(currentOptions.nativeVideoLayerIds)) return 'healthy';
      if (hasSrc(currentOptions.nativePendingLayerIds)) return 'pending';
      return '';
    }
    function ensureNativeCanvas(el, layer) {
      let cv = el.querySelector(':scope > canvas.native-texture-canvas');
      if (!cv) {
        cv = document.createElement('canvas');
        cv.className = 'native-texture-canvas';
        cv.dataset.nativeLayerId = layer.cloneOf || layer.id;
        cv.style.cssText = 'position:absolute;left:0;top:0;display:block;pointer-events:none;';
        const black = el.querySelector('.stage-blackout-layer');
        if (black) el.insertBefore(cv, black); else el.appendChild(cv);
      }
      cv.dataset.nativeLayerId = layer.cloneOf || layer.id;
      return cv;
    }
    function effVolume(layer) {
      const scale = currentOptions.volumeScale == null ? 1 : currentOptions.volumeScale;
      // audioGain：切换转场时的淡入/淡出增益（0..1），与总音量相乘
      const gain = currentOptions.audioGain == null ? 1 : currentOptions.audioGain;
      const v = (layer.volume == null ? 1 : layer.volume) * scale * gain;
      return Math.max(0, Math.min(1, v));
    }
    /** 转场动画逐帧调用：只改增益，不重渲染、不碰静音/暂停状态，
        所以暂停/黑屏静音时淡变绝不会把声音 resurrect 回来。 */
    function setAudioGain(gain) {
      currentOptions.audioGain = Math.max(0, Math.min(1, Number(gain) || 0));
      elements.forEach(function (entry) {
        const v = mediaEl(entry);
        if (v && entry.layer) v.volume = effVolume(entry.layer);
      });
    }
    function mediaEl(entry) {
      return entry.el.querySelector('video,audio');
    }

    function buildElement(layer) {
      const el = document.createElement('div');
      el.className = 'stage-layer';
      el.dataset.layerId = layer.id;
      if (layer.type === 'video') {
        const v = document.createElement('video');
        v.autoplay = true;
        v.playsInline = true;
        v.preload = 'auto';
        el.appendChild(v);
        const black = document.createElement('div');
        black.className = 'stage-blackout-layer';
        black.style.display = 'none';
        el.appendChild(black);
      } else if (layer.type === 'image') {
        el.appendChild(document.createElement('img'));
      } else if (layer.type === 'text' || layer.type === 'widget') {
        const t = document.createElement('div');
        t.className = 'stage-text';
        const span = document.createElement('span');
        span.className = 'stage-text-inner';
        t.appendChild(span);
        el.appendChild(t);
      } else if (layer.type === 'playlist') {
        const v = document.createElement('video');
        v.autoplay = true;
        v.playsInline = true;
        v.preload = 'auto';
        const img = document.createElement('img');
        img.style.display = 'none';
        el.appendChild(v);
        el.appendChild(img);
        const black = document.createElement('div');
        black.className = 'stage-blackout-layer';
        black.style.display = 'none';
        el.appendChild(black);
      } else if (layer.type === 'audio') {
        const a = document.createElement('audio');
        a.autoplay = true;
        a.preload = 'auto';
        el.appendChild(a);
        const badge = document.createElement('div');
        badge.className = 'stage-audio-badge';
        // 清单117：2:1 音乐框，上波形+进度，下播放/暂停+名字（波形不上大屏）
        const wave = document.createElement('canvas');
        wave.className = 'stage-audio-waveform';
        wave.title = '波形就是进度：点/拖波形跳转';
        badge.appendChild(wave);
        const footer = document.createElement('div');
        footer.className = 'stage-audio-footer';
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'stage-audio-toggle';
        toggle.textContent = '⏸';
        toggle.title = '播放/暂停这首音乐';
        footer.appendChild(toggle);
        const badgeLabel = document.createElement('div');
        badgeLabel.className = 'stage-audio-label';
        badgeLabel.title = '拖名字移动音乐图层';
        footer.appendChild(badgeLabel);
        badge.appendChild(footer);
        el.appendChild(badge);
        const black = document.createElement('div');
        black.className = 'stage-blackout-layer';
        black.style.display = 'none';
        el.appendChild(black);
      } else if (layer.type === 'web') {
        // 清单146 网页图层：沙箱 iframe，只显示不抢画布拖动/输出点击
        const frame = document.createElement('iframe');
        frame.className = 'stage-web-frame';
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.style.pointerEvents = 'none';
        el.appendChild(frame);
        const label = document.createElement('div');
        label.className = 'stage-web-label';
        el.appendChild(label);
      } else if (layer.type === 'pdf') {
        const embed = document.createElement('embed');
        embed.type = 'application/pdf';
        embed.style.width = '100%';
        embed.style.height = '100%';
        embed.style.display = 'block';
        embed.style.border = 'none';
        el.appendChild(embed);
      }
      return el;
    }

    /* ---------- 视频结束/裁剪处理 ---------- */
    // duration 模式的计时是简单墙钟：从首次播放/重启动作起算，
    // 暂停与黑场期间也继续累计（不做暂停扣除），到时由 200ms tick 触发结束。
    function elapsedSecOf(entry) {
      return entry.playStartedAt ? (performance.now() - entry.playStartedAt) / 1000 : 0;
    }
    function markPlayStarted(entry, layer) {
      if (!entry.playStartedAt && layer.playing && layer.visible) {
        entry.playStartedAt = performance.now();
      }
    }
    function resetPlayState(entry) {
      entry.playCount = 0;
      entry.playStartedAt = 0;
      entry.endNotified = false;
    }
    function notifyLayerEnded(entry, layer, action) {
      if (entry.endNotified) return; // 每次结束只回调一次
      entry.endNotified = true;
      if (typeof currentOptions.onLayerEnded === 'function') {
        try { currentOptions.onLayerEnded(layer, action); } catch (_e) { /* 回调异常不影响渲染 */ }
      }
    }
    function notifyNextCue(entry, layer) { notifyLayerEnded(entry, layer, 'nextCue'); }

    /**
     * 视频播完一遍（自然结束/裁剪出点）或 duration 到时（reason='duration'）。
     * 按 playEndDecision 决定重播还是走 endMode；nextCue 视觉上定格并回调。
     */
    function handleVideoEnd(entry, layer, reason) {
      if (entry.ended) return;
      const v = mediaEl(entry);
      entry.playCount = (entry.playCount || 0) + 1;
      const action = endDecisionOf(layer, {
        playCount: entry.playCount,
        elapsedSec: elapsedSecOf(entry),
      });
      const range = trimRangeOf(layer, v.duration || 0);
      if (action === 'loop') {
        entry.ended = false;
        entry.endNotified = false;
        try { v.currentTime = range.start; } catch (_e) { /* 未就绪忽略 */ }
        if (!isSlaveVideo(layer) && !isLowFpsVideo(layer) && layer.playing &&
            (layer.visible || layer.type === 'audio') && !transportStopped(layer)) {
          v.play().catch(function () {});
        }
      } else {
        entry.ended = action;
        v.pause();
        if ((action === 'freeze' || action === 'nextCue' || action === 'next' || action === 'goto') && reason !== 'duration') {
          const end = range.end === Infinity ? (v.duration || 0) : range.end;
          try { v.currentTime = Math.max(range.start, end - 0.04); } catch (_e) { /* ignore */ }
        }
        if (action === 'nextCue' || action === 'next' || action === 'goto') notifyLayerEnded(entry, layer, action);
      }
      applyEndedVisibility(entry, layer);
    }

    function applyEndedVisibility(entry, layer) {
      const black = entry.el.querySelector('.stage-blackout-layer');
      if (black) black.style.display = entry.ended === 'black' ? '' : 'none';
      entry.el.style.visibility = entry.ended === 'hide' ? 'hidden' : '';
    }

    function wireVideo(entry, layerRef) {
      const v = mediaEl(entry);
      if (!v || v.dataset.wired) return;
      v.dataset.wired = '1';
      v.addEventListener('timeupdate', function () {
        const layer = entry.layer;
        if (!layer || (layer.type !== 'video' && layer.type !== 'audio') ||
            entry.ended) return;
        const range = trimRangeOf(layer, v.duration || 0);
        if (range.end !== Infinity && v.currentTime >= range.end - 0.03 && !v.paused) {
          handleVideoEnd(entry, layer);
        }
      });
      v.addEventListener('ended', function () {
        const layer = entry.layer;
        if (!layer) return;
        if (layer.type === 'playlist') {
          advancePlaylistItem(entry, layer, true);
        } else if (layer.type === 'video' || layer.type === 'audio') {
          handleVideoEnd(entry, layer);
        }
      });
      v.addEventListener('loadedmetadata', function () {
        const layer = entry.layer;
        if (!layer || (layer.type !== 'video' && layer.type !== 'audio')) return;
        const range = trimRangeOf(layer, v.duration || 0);
        if (range.start > 0 && v.currentTime < range.start) {
          try { v.currentTime = range.start; } catch (_e) { /* ignore */ }
        }
      });
    }

    /* ---------- 播放列表 ---------- */
    function playlistShow(entry, layer) {
      const items = layer.items || [];
      const st = entry.playlistState;
      const v = entry.el.querySelector('video');
      const img = entry.el.querySelector('img');
      if (!items.length) {
        v.style.display = 'none';
        img.style.display = 'none';
        return;
      }
      const item = items[Math.min(st.index, items.length - 1)];
      st.shownSrc = item.src;
      if (item.type === 'image') {
        markPlayStarted(entry, layer);
        v.pause();
        v.style.display = 'none';
        img.style.display = '';
        if (img.getAttribute('src') !== item.src) img.src = item.src;
        img.style.objectFit = layer.fit;
      } else {
        img.style.display = 'none';
        v.style.display = '';
        if (v.getAttribute('src') !== item.src) {
          v.src = item.src;
          try { v.currentTime = 0; } catch (_e) { /* ignore */ }
        }
        v.style.objectFit = layer.fit;
        v.muted = effMuted(layer);
        v.volume = effVolume(layer);
        markPlayStarted(entry, layer);
        if (layer.playing && layer.visible && !entry.ended && !transportStopped(layer)) {
          v.play().catch(function () {});
        } else v.pause();
      }
    }

    /** 播放列表整轮播完（或 duration 到时）：按 playEndDecision 重播或结束 */
    function finishPlaylist(entry, layer) {
      if (entry.ended) return;
      entry.playCount = (entry.playCount || 0) + 1;
      const action = endDecisionOf(layer, {
        playCount: entry.playCount,
        elapsedSec: elapsedSecOf(entry),
      });
      if (action === 'loop') {
        entry.ended = false;
        entry.endNotified = false;
        entry.playlistState.index = 0;
        entry.playlistState.elapsed = 0;
        entry.playlistState.since = performance.now();
        applyEndedVisibility(entry, layer);
        playlistShow(entry, layer);
        return;
      }
      entry.ended = action; // freeze/hide/black/next/goto（跳转视觉先定格）
      const v = entry.el.querySelector('video');
      if (v) v.pause();
      applyEndedVisibility(entry, layer);
      if (action === 'nextCue' || action === 'next' || action === 'goto') notifyLayerEnded(entry, layer, action);
    }

    function advancePlaylistItem(entry, layer, force) {
      if (!L.advancePlaylist) return;
      const items = layer.items || [];
      const st = entry.playlistState;
      const item = items[st.index];
      let itemDuration = item ? item.duration : 0;
      if (item && item.type === 'video' && !(itemDuration > 0)) {
        itemDuration = force ? 0.0001 : 0; // 未设时长：等 ended 事件
        if (!force) return;
      }
      if (item && item.type === 'image' && !(itemDuration > 0)) itemDuration = 5;
      // 整轮是否重播由 finishPlaylist 按 playMode 决定，这里不直接循环
      const result = L.advancePlaylist(items, st, force ? itemDuration : 0, itemDuration, false);
      st.index = result.index;
      st.elapsed = result.elapsed;
      st.since = performance.now();
      if (result.finished) {
        finishPlaylist(entry, layer);
        return;
      }
      if (result.changed) playlistShow(entry, layer);
    }

    function tickPlaylists() {
      if (!L.advancePlaylist) return;
      const now = performance.now();
      elements.forEach(function (entry) {
        const layer = entry.layer;
        if (!layer || layer.type !== 'playlist' || entry.ended) return;
        if (!layer.playing || !layer.visible || currentOptions.blackout) {
          entry.playlistState.since = now;
          return;
        }
        const st = entry.playlistState;
        const item = (layer.items || [])[st.index];
        if (!item) return;
        let itemDuration = item.duration;
        if (item.type === 'image' && !(itemDuration > 0)) itemDuration = 5;
        if (!(itemDuration > 0)) { st.since = now; return; } // 视频播完整段由 ended 驱动
        const dt = (now - st.since) / 1000;
        st.since = now;
        const result = L.advancePlaylist(layer.items, st, dt, itemDuration, false);
        st.index = result.index;
        st.elapsed = result.elapsed;
        if (result.finished) {
          finishPlaylist(entry, layer);
        } else if (result.changed) {
          playlistShow(entry, layer);
        }
      });
    }

    /* ---------- 小工具 ---------- */
    function widgetText(layer) {
      const now = Date.now();
      if (layer.widgetKind === 'clock' && L.formatClock) {
        return L.formatClock(new Date(now), layer.showDate);
      }
      if (layer.widgetKind === 'countdown' && L.formatDuration && L.countdownRemaining) {
        return L.formatDuration(L.countdownRemaining(layer, now));
      }
      if (layer.widgetKind === 'countup' && L.formatDuration && L.countupElapsed) {
        return L.formatDuration(L.countupElapsed(layer, now));
      }
      return layer.text || '';
    }

    /** duration 播放模式到时触发结束（墙钟计时，见 elapsedSecOf 注释） */
    function tickDurations() {
      if (currentOptions.blackout) return; // 黑场期间不触发，解除后立即结算
      elements.forEach(function (entry) {
        const layer = entry.layer;
        if (!layer || entry.ended) return;
        if (layer.type !== 'video' && layer.type !== 'playlist' &&
            layer.type !== 'audio') return;
        if (layer.playMode !== 'duration' || !(layer.playDurationSec > 0)) return;
        if (!entry.playStartedAt) return;
        if (elapsedSecOf(entry) < layer.playDurationSec) return;
        if (layer.type === 'video' || layer.type === 'audio') {
          handleVideoEnd(entry, layer, 'duration');
        }
        else finishPlaylist(entry, layer);
      });
    }


    /** 清单112 图片停留到时：只在画面正常播时累计，暂停/黑场冻结；
        循环=重新计时，定格=什么都不做，切下一个/跳指定回调上层。 */
    function tickImageStay() {
      const now = performance.now();
      elements.forEach(function (entry) {
        const layer = entry.layer;
        if (!layer || layer.type !== 'image') return;
        const stay = Number(layer.staySec) || 0;
        const action = layer.endAction && layer.endAction.type;
        if (!(stay > 0) || !action || action === 'freeze' || entry.ended) {
          entry.stayAcc = 0; entry.staySince = now; return;
        }
        const key = layer.src + '|' + stay + '|' + action + '|' +
          (layer.endAction.targetId || '');
        if (entry.stayKey !== key) {
          entry.stayKey = key; entry.stayAcc = 0; entry.staySince = now;
          entry.endNotified = false;
        }
        if (!layer.playing || !layer.visible || transportStopped() ||
            currentOptions.blackout) {
          entry.staySince = now; return;
        }
        entry.stayAcc = (entry.stayAcc || 0) + (now - (entry.staySince || now)) / 1000;
        entry.staySince = now;
        if (entry.stayAcc >= stay) {
          entry.stayAcc = 0;
          if (action !== 'loop') {
            entry.ended = action;
            notifyLayerEnded(entry, layer, action);
          }
        }
      });
    }

    function tickWidgets() {
      elements.forEach(function (entry) {
        const layer = entry.layer;
        if (!layer || layer.type !== 'widget' || layer.widgetKind === 'subtitle') return;
        const span = entry.el.querySelector('.stage-text-inner');
        if (span) {
          const text = widgetText(layer);
          if (span.textContent !== text) span.textContent = text;
        }
      });
      tickPlaylists();
      tickDurations();
      tickImageStay();
    }

    function ensureTimer() {
      if (widgetTimer) return;
      widgetTimer = setInterval(tickWidgets, 200);
    }

    /* ---------- 图层样式 ---------- */
    function applyCrop(child, layer) {
      if (!child) return;
      // 清单119/148：框内裁，只拉裁的那一边铺满，对边不动
      const box = L.cropBox ? L.cropBox(layer)
        : { widthPct: 100, heightPct: 100, marginLeftPct: 0, marginTopPct: 0 };
      child.style.width = box.widthPct + '%';
      child.style.height = box.heightPct + '%';
      child.style.marginLeft = box.marginLeftPct ? box.marginLeftPct + '%' : '';
      child.style.marginTop = box.marginTopPct ? box.marginTopPct + '%' : '';
      child.style.clipPath = '';
    }

    function applyLayer(entry, layer) {
      const el = entry.el;
      entry.layer = layer;
      // 清单121 播放芯：按实际显示像素建框（renderScale<=1），
      // 不按画布原尺寸光栅 4K 图层再缩小；坐标语义不变。
      const rs = currentOptions.renderScale > 0
        ? Math.min(1, currentOptions.renderScale) : 1;
      el.style.left = layer.x * rs + 'px';
      el.style.top = layer.y * rs + 'px';
      el.style.width = layer.width * rs + 'px';
      el.style.height = layer.height * rs + 'px';
      el.style.opacity = String(layer.opacity);
      el.style.transform = layer.rotation ? 'rotate(' + layer.rotation + 'deg)' : '';
      el.style.mixBlendMode = layer.blend && layer.blend !== 'normal' ? layer.blend : '';
      el.style.display = (layer.visible || layer.type === 'audio') ? '' : 'none';
      // 清单118：编辑画布素材带框（只编辑画布，输出/回显不带）
      el.classList.toggle('edit-frame', !!currentOptions.editBadges &&
        ['video', 'image', 'playlist', 'pdf', 'web'].includes(layer.type));
      el.classList.toggle('shared-slave', isSlaveVideo(layer));
      el.classList.toggle('low-fps-preview', isLowFpsVideo(layer));
      const filters = [];
      if (layer.brightness != null && layer.brightness !== 1) filters.push('brightness(' + layer.brightness + ')');
      if (layer.contrast != null && layer.contrast !== 1) filters.push('contrast(' + layer.contrast + ')');
      if (layer.saturation != null && layer.saturation !== 1) filters.push('saturate(' + layer.saturation + ')');
      el.style.filter = filters.join(' ');
      // 清单139 羽化：四边渐隐；透明通道关掉时垫黑底
      const feather = Math.max(0, Math.min(100, Number(layer.feather) || 0));
      if (feather > 0) {
        const f = Math.min(45, feather / 2);
        const mask = 'linear-gradient(to right, transparent 0, #000 ' + f + '%, #000 ' + (100-f) + '%, transparent 100%), linear-gradient(to bottom, transparent 0, #000 ' + f + '%, #000 ' + (100-f) + '%, transparent 100%)';
        el.style.webkitMaskImage = mask;
        el.style.maskImage = mask;
        el.style.webkitMaskComposite = 'source-in';
        el.style.maskComposite = 'intersect';
      } else {
        el.style.webkitMaskImage = ''; el.style.maskImage = '';
      }
      if (layer.alphaEnabled === false && ['video','image','playlist','web','pdf'].includes(layer.type)) {
        el.style.background = '#000';
      }

      if (layer.type !== 'text' && layer.type !== 'widget' &&
          layer.type !== 'color') el.style.background = '';
      if (layer.type === 'color') {
        el.style.background = layer.color2
          ? 'linear-gradient(135deg,' + layer.color + ',' + layer.color2 + ')'
          : layer.color;
      } else if (layer.type === 'text' || layer.type === 'widget') {
        const t = el.firstChild;
        const span = t.firstChild;
        const text = layer.type === 'widget' ? widgetText(layer) : layer.text;
        if (span.textContent !== text) span.textContent = text;
        t.style.fontSize = layer.fontSize * rs + 'px';
        t.style.color = layer.fontColor;
        t.style.fontWeight = layer.fontWeight;
        // v0.10.0 清单68 FlyClock 式：字体 + 背景色/背景透明度
        t.style.fontFamily = layer.fontFamily || '';
        el.style.background = (layer.bgOpacity > 0 && L.hexToRgba)
          ? L.hexToRgba(layer.bgColor || '#000000', layer.bgOpacity) : '';
        t.style.textAlign = layer.align;
        t.style.justifyContent =
          layer.align === 'left' ? 'flex-start' : layer.align === 'right' ? 'flex-end' : 'center';
        const scrolling = layer.type === 'widget' && layer.widgetKind === 'subtitle' && layer.scroll;
        span.classList.toggle('stage-text-scroll', !!scrolling);
        if (scrolling) span.style.animationDuration = Math.max(2, layer.scrollSec || 12) + 's';
        else span.style.animationDuration = '';
        t.style.overflow = scrolling ? 'hidden' : '';
        span.style.whiteSpace = scrolling ? 'nowrap' : '';
      } else if (layer.type === 'image') {
        const img = el.firstChild;
        if (img.getAttribute('src') !== layer.src) img.src = layer.src;
        img.style.objectFit = layer.fit;
        applyCrop(img, layer);
      } else if (layer.type === 'video') {
        const v = el.querySelector('video');
        if (isSlaveVideo(layer) || isLowFpsVideo(layer)) v.autoplay = false;
        if (isSlaveVideo(layer)) {
          // 清单125 从属视频彻底不解码：连 src 都摘掉释放解码器，
          // 画面由共享帧小图/同帧 canvas 画（只解一份）。
          if (v.getAttribute('src')) {
            v.removeAttribute('src');
            v.preload = 'none';
            try { v.load(); } catch (_e) { /* 忽略 */ }
          }
          entry.ended = false;
        } else if (v.getAttribute('src') !== layer.src) {
          v.preload = 'auto';
          v.src = layer.src;
          entry.ended = false;
          resetPlayState(entry);
          applyEndedVisibility(entry, layer);
        }
        v.style.objectFit = layer.fit;
        applyCrop(v, layer);
        // 清单154 原生纹理 canvas 与 video 同框同裁剪；pending 时
        // 透明藏着画（旧芯画面在下面照常播），healthy 才显形接管
        const nativeState = nativeStateOf(layer);
        const ncv = ensureNativeCanvas(el, layer);
        applyCrop(ncv, layer);
        ncv.style.display = nativeState ? 'block' : 'none';
        ncv.style.opacity = nativeState === 'healthy' ? '1' : '0';
        ncv.dataset.nativeState = nativeState;
        el.dataset.nativeState = nativeState;
        v.loop = false; // 循环由结束逻辑统一处理（支持时间裁剪/次数/时长）
        if (isSlaveVideo(layer)) {
          // 从属：暂停隐藏，画面由上层同帧 canvas 画（少一路 4K 解码）
          v.muted = true;
          v.style.visibility = 'hidden';
          if (!v.paused) v.pause();
        } else if (isLowFpsVideo(layer)) {
          // 低帧预览：画面可见但暂停连续解码，控制端跳帧校准
          v.style.visibility = '';
          v.muted = true;
          if (!v.paused) v.pause();
        } else {
          v.style.visibility = '';
          v.muted = effMuted(layer);
          v.volume = effVolume(layer);
        }
        markPlayStarted(entry, layer);
        if (!isSlaveVideo(layer) && !isLowFpsVideo(layer) && layer.playing && layer.visible && !entry.ended && !transportStopped(layer)) {
          if (v.paused) v.play().catch(function () { /* 自动播放被拦时静默 */ });
        } else if (!v.paused) {
          v.pause();
        }
      } else if (layer.type === 'audio') {
        const a = el.querySelector('audio');
        if (a.getAttribute('src') !== layer.src) {
          a.src = layer.src;
          entry.ended = false;
          resetPlayState(entry);
          applyEndedVisibility(entry, layer);
        }
        a.muted = effMuted(layer);
        a.volume = effVolume(layer);
        // ♪标记+波形：编辑画布始终可见（波形即进度，清单86）；
        // 大屏/监视默认不显示，用户勾「在大屏显示音乐标记」也只显示
        // 名字标记，波形永不上输出。
        const badge = el.querySelector('.stage-audio-badge');
        if (badge) {
          const edit = !!currentOptions.editBadges;
          const show = edit || !!layer.showOnCanvas;
          badge.style.display = show ? 'flex' : 'none';
          badge.classList.toggle('waveform-on', edit);
          const labelEl = badge.querySelector('.stage-audio-label');
          const label = '🎵 ' + (layer.name || '音乐') +
            (layer.muted ? '（静音）' : '（主声音）');
          if (labelEl && labelEl.textContent !== label) {
            labelEl.textContent = label;
          }
          const wave = badge.querySelector('.stage-audio-waveform');
          if (wave) wave.style.display = edit ? 'block' : 'none';
          const toggle = badge.querySelector('.stage-audio-toggle');
          if (toggle) {
            toggle.style.display = edit ? '' : 'none';
            const icon = (layer.playing && !transportStopped(layer) && !entry.ended) ? '⏸' : '▶';
            if (toggle.textContent !== icon) toggle.textContent = icon;
          }
        }
        markPlayStarted(entry, layer);
        if (layer.playing && !entry.ended && !transportStopped(layer)) {
          if (a.paused) a.play().catch(function () { /* 自动播放被拦时静默 */ });
        } else if (!a.paused) {
          a.pause();
        }
      } else if (layer.type === 'playlist') {
        const st = entry.playlistState;
        const itemsKey = (layer.items || []).map(function (i) { return i.src; }).join('|');
        if (st.itemsKey !== itemsKey) {
          st.itemsKey = itemsKey;
          st.index = 0;
          st.elapsed = 0;
          st.since = performance.now();
          entry.ended = false;
          resetPlayState(entry);
          applyEndedVisibility(entry, layer);
        }
        playlistShow(entry, layer);
        const v = el.querySelector('video');
        const img = el.querySelector('img');
        applyCrop(v, layer);
        applyCrop(img, layer);
      } else if (layer.type === 'web') {
        const frame = el.querySelector('iframe');
        const url = L.normalizeWebUrl ? L.normalizeWebUrl(layer.url || layer.src || '') : (layer.url || layer.src || '');
        if (frame && frame.getAttribute('src') !== url) {
          if (url) frame.src = url; else frame.removeAttribute('src');
        }
        if (frame) {
          applyCrop(frame, layer);
          // 清单150：双击进入网页后可点可滚动（仅编辑画布），Esc/按钮退出
          const interact = !!currentOptions.editBadges &&
            currentOptions.webInteractLayerId === layer.id;
          frame.style.pointerEvents = interact ? 'auto' : 'none';
          el.classList.toggle('web-interacting', interact);
        }
        const label = el.querySelector('.stage-web-label');
        if (label) {
          label.textContent = url ? '' : '网页图层：右侧参数填网址';
          label.style.display = url ? 'none' : 'flex';
        }
      } else if (layer.type === 'pdf') {
        const embed = el.querySelector('embed');
        if (embed) {
          embed.style.width = '100%';
          embed.style.height = '100%';
          const page = Math.max(1, Math.floor(layer.pdfPage) || 1);
          const base = String(layer.src || '').split('#')[0];
          const fullSrc = base ? base + '#toolbar=0&navpanes=0&page=' + page : '';
          // 只在 src/页码变化时重设，避免每次 render 都重新加载 PDF
          if (entry.pdfKey !== fullSrc) {
            entry.pdfKey = fullSrc;
            if (fullSrc) embed.src = fullSrc;
            else embed.removeAttribute('src');
          }
        }
      }
    }

    function restartEntry(entry, layer) {
      entry.ended = false;
      resetPlayState(entry);
      applyEndedVisibility(entry, layer);
      if (layer.type === 'video' || layer.type === 'audio') {
        const v = mediaEl(entry);
        const range = trimRangeOf(layer, v.duration || 0);
        try { v.currentTime = range.start; } catch (_e) { /* 未就绪忽略 */ }
        markPlayStarted(entry, layer);
        if (!isSlaveVideo(layer) && !isLowFpsVideo(layer) && layer.playing &&
            (layer.visible || layer.type === 'audio') && !transportStopped(layer)) {
          v.play().catch(function () {});
        }
      } else if (layer.type === 'image') {
        entry.stayAcc = 0; entry.staySince = performance.now(); entry.stayKey = '';
      } else if (layer.type === 'playlist') {
        entry.playlistState.index = 0;
        entry.playlistState.elapsed = 0;
        entry.playlistState.since = performance.now();
        const v = entry.el.querySelector('video');
        if (v) { try { v.currentTime = 0; } catch (_e) { /* ignore */ } }
        playlistShow(entry, layer);
      }
    }

    /**
     * @param scene   {id, layers[]}，layers[0] 在最底
     * @param canvas  {width, height} 主画布尺寸
     * @param options {
   *   restartVideosOnSceneChange: boolean, // 调用预案时传 true：视频/音乐/
   *     播放列表一律从入点重播（即使 scene id 没变，如重复点同一预案）。
     *     注意只应在播出切换那一次 render 传 true，日常属性刷新不要传。
     *   blackout: boolean,     // 黑场：暂停所有视频（不销毁元素），解除后恢复
     *   blackoutMute: boolean, // 黑场时同时静音
     *   audioEnabled: boolean, // 本渲染器是否出声（全局只允许一个为 true）
     *   volumeScale: number,   // 输出总音量系数 0~1（乘以图层音量）
     *   editBadges: boolean,   // 编辑画布显示音乐♪标记
     *   onLayerEnded: function(layer, 'nextCue'), // endMode='nextCue' 播完时回调
     * }
     * 黑色遮罩本身由调用方/输出窗口绘制，这里只负责暂停与静音。
     */
    function render(scene, canvas, options) {
      const opts = options || {};
      currentOptions = opts;
      const rs = opts.renderScale > 0 ? Math.min(1, opts.renderScale) : 1;
      container.dataset.renderScale = String(rs);
      container.style.width = canvas.width * rs + 'px';
      container.style.height = canvas.height * rs + 'px';
      ensureTimer();

      lastSceneId = scene ? scene.id : null;

      const seen = new Set();
      const layers = scene ? scene.layers : [];
      layers.forEach(function (layer, i) {
        seen.add(layer.id);
        let entry = elements.get(layer.id);
        if (!entry || entry.type !== layer.type) {
          if (entry) entry.el.remove();
          entry = null;
          // 清单139 延续进度：勾了的图层切回同源素材复用旧元素续播；
          // 没勾照旧从入点重播。
          const poolKey = layer.type + '|' + (layer.src || '');
          if (layer.restartOnTake === false && continuePool.has(poolKey)) {
            entry = continuePool.get(poolKey);
            continuePool.delete(poolKey);
            entry.layer = layer;
            entry.ended = false;
          } else {
            entry = {
              el: buildElement(layer),
              type: layer.type,
              layer: layer,
              ended: false,
              playCount: 0,
              playStartedAt: 0,
              endNotified: false,
              pdfKey: '',
              playlistState: { index: 0, elapsed: 0, since: performance.now(), itemsKey: '' },
            };
          }
          elements.set(layer.id, entry);
          container.appendChild(entry.el);
          wireVideo(entry);
        }
        entry.el.style.zIndex = String(i + 1);
        applyLayer(entry, layer);
        // 调用预案：即使 scene id 未变也从入点重播（视频/音乐/播放列表一律）
        if (opts.restartVideosOnSceneChange && layer.restartOnTake !== false &&
            (layer.type === 'video' || layer.type === 'playlist' ||
             layer.type === 'image' || layer.type === 'audio')) {
          restartEntry(entry, layer);
        }
      });
      // 黑场：暂停并（按需）静音所有视频元素，不销毁；解除时 applyLayer 已恢复
      // playing && visible && !ended 的图层播放与原静音状态。
      if (opts.transportPaused || (opts.blackout && opts.blackoutMute)) {
        // 黑屏/传输暂停：视频与音乐一并暂停并静音（解除后自动恢复），
        // 包括延续进度池里的元素——暂停了绝不能还有声音。
        elements.forEach(function (entry) {
          const v = mediaEl(entry);
          if (!v) return;
          v.pause();
          v.muted = true;
        });
        continuePool.forEach(function (entry) {
          const v = mediaEl(entry);
          if (v) { v.pause(); v.muted = true; }
        });
      }
      for (const [id, entry] of [...elements.entries()]) {
        if (!seen.has(id)) {
          const v = mediaEl(entry);
          // 切走的预案立即静音暂停，旧音乐/视频声音不与新预案重叠
          if (v) v.muted = true;
          if (entry.layer && entry.layer.restartOnTake === false &&
              (entry.type === 'video' || entry.type === 'audio')) {
            if (v) v.pause();
            entry.el.remove();
            continuePool.set(entry.type + '|' + (entry.layer.src || ''), entry);
          } else {
            if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
            entry.el.remove();
          }
          elements.delete(id);
        }
      }
    }

    /** 取某图层当前 DOM 元素（控制端播放进度 seek 用） */
    function elementFor(layerId) {
      const entry = elements.get(layerId);
      return entry ? entry.el : null;
    }

    /** 立即暂停并静音本渲染器全部媒体（含延续池） */
    function pauseAll() {
      elements.forEach(function (entry) {
        const v = mediaEl(entry);
        if (v) { v.pause(); v.muted = true; }
      });
      continuePool.forEach(function (entry) {
        const v = mediaEl(entry);
        if (v) { v.pause(); v.muted = true; }
      });
    }
    /** 销毁渲染器：停声并释放全部媒体（输出窗口关屏时必须调用，
        否则被移除的 video/audio 元素会在后台继续出声） */
    function destroy() {
      pauseAll();
      elements.forEach(function (entry) {
        const v = mediaEl(entry);
        if (v) { v.removeAttribute('src'); v.load(); }
        entry.el.remove();
      });
      continuePool.forEach(function (entry) {
        const v = mediaEl(entry);
        if (v) { v.removeAttribute('src'); v.load(); }
        entry.el.remove();
      });
      elements.clear();
      continuePool.clear();
      if (widgetTimer) { clearInterval(widgetTimer); widgetTimer = null; }
    }

    return { render: render, elementFor: elementFor, pauseAll: pauseAll, destroy: destroy, setAudioGain: setAudioGain };
  }

  root.StageRender = { createRenderer: createRenderer };
})(window);
