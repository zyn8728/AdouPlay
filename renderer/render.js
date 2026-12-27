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

  /* PDF/PPT 文档模型缓存：同一窗口画布/回看共用一份，不各读各的。
     页码权威在图层 pdfPage，三处只按它画同一页。 */
  const docCache = new Map();
  function loadDoc(src) {
    if (!docCache.has(src)) {
      const path = L.fileUrlToPath ? L.fileUrlToPath(src) : '';
      const api = root.playout;
      const promise = (api && api.readDoc && path)
        ? api.readDoc(path).catch((e) => ({ error: String(e && e.message || e) }))
        : Promise.resolve({ error: '文档读取通道不可用' });
      docCache.set(src, promise);
    }
    return docCache.get(src);
  }

  function createRenderer(container) {
    container.classList.add('stage-canvas');
    /** layerId -> {el, type, playlistState} */
    const elements = new Map();
    /** 延续进度池：src -> 被移除的视频图层元素（切回同源素材时复用其进度）。
        有上限+过期：池子无限涨会攥着一堆解码器/旧元素不放（stale）。 */
    const continuePool = new Map();
    const CONTINUE_POOL_MAX = 8;
    const CONTINUE_POOL_TTL_MS = 30 * 60 * 1000;
    let lastSceneId = null;
    let currentSceneIds = new Set();
    let cloneRaf = 0;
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
      const effId = layer && (layer.cloneOf || layer.id);
      return !!(layer && layer.type === 'video' && ids &&
        (typeof ids.has === 'function' ? ids.has(effId) : ids.includes(effId)));
    }
    /* 克隆只解一份（Zhang 2026-12-27：克隆 3 份又卡又不同步）：
       克隆视频一律从属——不建自己的解码，逐帧贴源图层的同一帧，
       所以必然同步、只一份解码。源不在本场景才回退自己解码。 */
    function isCloneSlave(layer) {
      return !!(layer && layer.type === 'video' && layer.cloneOf &&
        currentSceneIds.has(layer.cloneOf));
    }
    function isSlaveVideo(layer) {
      if (isCloneSlave(layer)) return true;
      const ids = currentOptions.slaveVideoLayerIds;
      return !!(layer && layer.type === 'video' && ids &&
        (typeof ids.has === 'function' ? ids.has(layer.cloneOf||layer.id) : ids.includes(layer.cloneOf||layer.id)));
    }
    function drawCloneFrames() {
      elements.forEach(function (entry) {
        const layer = entry.layer;
        if (!isCloneSlave(layer) || !layer.visible) return;
        const source = elements.get(layer.cloneOf);
        if (!source) return;
        // 源画面来源：原生纹理 canvas > mpv 共享帧图 > 浏览器 video
        let master = null;
        const ncv = source.el.querySelector('canvas.native-texture-canvas');
        if (ncv && ncv.style.display !== 'none' && ncv.width > 2) master = ncv;
        if (!master) {
          const img = source.el.querySelector('.shared-frame-img');
          if (img && img.style.display !== 'none' && img.complete &&
              img.naturalWidth > 0) master = img;
        }
        if (!master) {
          const v = source.el.querySelector('video');
          if (v && v.readyState >= 2 && v.videoWidth > 0) master = v;
        }
        if (!master) return;
        let cv = entry.el.querySelector('.shared-slave-canvas');
        if (!cv) {
          cv = document.createElement('canvas');
          cv.className = 'shared-slave-canvas';
          entry.el.appendChild(cv);
        }
        cv.style.display = '';
        const rs = currentOptions.renderScale > 0
          ? Math.min(1, currentOptions.renderScale) : 1;
        const bw = Math.max(2, Math.min(2560, Math.round(layer.width * rs)));
        const bh = Math.max(2, Math.round(bw * layer.height /
          Math.max(1, layer.width)));
        if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
        const ctx = cv.getContext('2d');
        const box = L.cropBox ? L.cropBox(layer)
          : { widthPct: 100, heightPct: 100, marginLeftPct: 0, marginTopPct: 0 };
        const sx = bw / layer.width, sy = bh / layer.height;
        try {
          ctx.drawImage(master,
            layer.width * box.marginLeftPct / 100 * sx,
            layer.height * box.marginTopPct / 100 * sy,
            layer.width * box.widthPct / 100 * sx,
            layer.height * box.heightPct / 100 * sy);
        } catch (_e) { /* 源帧未就绪，下一帧再画 */ }
        entry.el.dataset.cloneSlave = '1';
      });
    }
    function scheduleCloneFrames() {
      if (cloneRaf) return;
      const step = () => {
        cloneRaf = 0;
        let has = false;
        elements.forEach((entry) => {
          if (isCloneSlave(entry.layer)) has = true;
        });
        if (!has) return;
        drawCloneFrames();
        cloneRaf = requestAnimationFrame(step);
      };
      cloneRaf = requestAnimationFrame(step);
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
    /** 媒体此刻应不应该播：playing/visible/ended/传输暂停全算。
        音乐图层不可见也要出声（visible 只管标记）。 */
    function shouldPlayMedia(layer, entry) {
      return !!(layer && layer.playing !== false &&
        (layer.visible || layer.type === 'audio') &&
        !(entry && entry.ended) && !transportStopped(layer));
    }
    function resetRate(v) {
      if (v && v.playbackRate !== 1) {
        try { v.playbackRate = 1; } catch (_e) { /* ignore */ }
      }
    }
    function destroyEntryMedia(entry) {
      if (!entry || !entry.el) return;
      entry.el.querySelectorAll('video,audio').forEach(function (v) {
        try { v.pause(); } catch (_e) { /* ignore */ }
        v.muted = true;
        resetRate(v);
        if (v.getAttribute('src')) {
          v.removeAttribute('src');
          try { v.load(); } catch (_e) { /* ignore */ }
        }
      });
      entry.el.remove();
    }
    function pruneContinuePool(now) {
      const t = now || performance.now();
      for (const [key, entry] of [...continuePool.entries()]) {
        if (t - (entry.pooledAt || 0) > CONTINUE_POOL_TTL_MS) {
          continuePool.delete(key);
          destroyEntryMedia(entry);
        }
      }
      while (continuePool.size > CONTINUE_POOL_MAX) {
        const oldestKey = continuePool.keys().next().value;
        const oldest = continuePool.get(oldestKey);
        continuePool.delete(oldestKey);
        destroyEntryMedia(oldest);
      }
    }
    function poolPut(key, entry) {
      const old = continuePool.get(key);
      if (old && old !== entry) destroyEntryMedia(old);
      continuePool.delete(key); // 刷新 LRU 顺序
      entry.pooledAt = performance.now();
      continuePool.set(key, entry);
      pruneContinuePool(entry.pooledAt);
    }
    function poolTake(key, layer) {
      pruneContinuePool();
      const entry = continuePool.get(key);
      if (!entry) return null;
      continuePool.delete(key);
      // stale 校验：类型/源对不上就销毁，不能拿旧元素顶新图层
      if (entry.type !== layer.type ||
          !entry.layer || entry.layer.src !== layer.src) {
        destroyEntryMedia(entry);
        return null;
      }
      return entry;
    }

    function buildElement(layer) {
      const el = document.createElement('div');
      el.className = 'stage-layer';
      el.dataset.layerId = layer.id;
      if (layer.type === 'video') {
        const v = document.createElement('video');
        v.autoplay = false;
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
        v.autoplay = false;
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
        a.autoplay = false;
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
        // PDF/PPT 逐页：一页一页播，不上下滚动。embed 不吃鼠标
        // （以前每处各开一份、各自滚动，画布/回看/OBS 各显各的页）；
        // 页码只认图层 pdfPage，翻页笔改它、三处一起换页。
        const embed = document.createElement('embed');
        embed.type = 'application/pdf';
        embed.className = 'stage-doc-embed';
        embed.style.cssText = 'width:100%;height:100%;display:block;' +
          'border:none;pointer-events:none;background:#fff';
        el.appendChild(embed);
        const slide = document.createElement('div');
        slide.className = 'stage-doc-slide';
        slide.style.cssText = 'position:absolute;inset:0;display:none;' +
          'overflow:hidden;background:#fff;pointer-events:none';
        el.appendChild(slide);
        const msg = document.createElement('div');
        msg.className = 'stage-doc-msg';
        msg.style.cssText = 'position:absolute;inset:0;display:none;' +
          'align-items:center;justify-content:center;color:#333;' +
          'background:#fff;font-size:28px;padding:24px;text-align:center;' +
          'pointer-events:none';
        el.appendChild(msg);
      }
      return el;
    }

    /* ---------- 视频结束/裁剪处理 ---------- */
    // duration 模式计时只累计真正在播的时间：暂停/黑场/隐藏/定格
    // 期间冻结（同图片停留计时），不能暂停一会儿回来就到时跳走。
    function durationActive(entry, layer) {
      return !!(layer && !currentOptions.blackout &&
        shouldPlayMedia(layer, entry) &&
        (layer.type === 'video' || layer.type === 'audio' ||
         layer.type === 'playlist'));
    }
    function syncPlayClock(entry, layer) {
      const now = performance.now();
      if (durationActive(entry, layer)) {
        if (!entry.playSince) {
          entry.playSince = now;
          if (!entry.playStartedAt) entry.playStartedAt = now;
        }
      } else if (entry.playSince) {
        entry.playAccSec = (entry.playAccSec || 0) +
          (now - entry.playSince) / 1000;
        entry.playSince = 0;
      }
    }
    function elapsedSecOf(entry) {
      return (entry.playAccSec || 0) + (entry.playSince
        ? (performance.now() - entry.playSince) / 1000 : 0);
    }
    function markPlayStarted(entry, layer) {
      syncPlayClock(entry, layer);
    }
    function resetPlayState(entry) {
      entry.playCount = 0;
      entry.playStartedAt = 0;
      entry.playAccSec = 0;
      entry.playSince = 0;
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
      if (!v) return;
      syncPlayClock(entry, layer);
      resetRate(v); // 漂移微调的倍速不能带进下一轮/定格
      entry.playCount = (entry.playCount || 0) + 1;
      const action = endDecisionOf(layer, {
        playCount: entry.playCount,
        elapsedSec: elapsedSecOf(entry),
      });
      const range = trimRangeOf(layer, v.duration || 0);
      if (action === 'loop') {
        entry.ended = false;
        entry.endNotified = false;
        entry.pendingPosition = range.start;
        try { v.currentTime = range.start; } catch (_e) { /* 元数据未到，loadedmetadata 再 seek */ }
        if (!isSlaveVideo(layer) && !isLowFpsVideo(layer) &&
            shouldPlayMedia(layer, entry)) {
          v.play().catch(function () {});
        } else v.pause();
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
      // 输出窗口 autoplay 靠这个判断定格/已结束，不能把 freeze 拉起来重播
      entry.el.dataset.ended = entry.ended ? String(entry.ended) : '';
    }

    function wireVideo(entry, layerRef) {
      const v = mediaEl(entry);
      if (!v || v.dataset.wired) return;
      v.dataset.wired = '1';
      v.addEventListener('timeupdate', function () {
        const layer = entry.layer;
        if (!layer || (layer.type !== 'video' && layer.type !== 'audio')) return;
        const range = trimRangeOf(layer, v.duration || 0);
        if (entry.ended) {
          // 定格/跳转后用户把进度拖回去：解除 ended 才能重播，
          // endNotified 一并清，下次播完还能再通知一次
          const end = range.end === Infinity ? (v.duration || 0) : range.end;
          if (end > 0 && v.currentTime < end - 0.25 &&
              !isSlaveVideo(layer)) {
            entry.ended = false;
            entry.endNotified = false;
            applyEndedVisibility(entry, layer);
            if (!isLowFpsVideo(layer) && shouldPlayMedia(layer, entry) &&
                v.paused) v.play().catch(function () {});
          }
          return;
        }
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
        if (!layer || (layer.type !== 'video' && layer.type !== 'audio' &&
            layer.type !== 'playlist')) return;
        // 元数据没到时排队的 seek（重启/回退恢复位置）优先于入点
        if (entry.pendingPosition != null &&
            Number.isFinite(v.duration) && v.duration > 0) {
          const target = Math.max(0,
            Math.min(entry.pendingPosition, Math.max(0, v.duration - 0.04)));
          entry.pendingPosition = null;
          try { v.currentTime = target; } catch (_e) { /* ignore */ }
          return;
        }
        if (layer.type === 'playlist') return;
        const range = trimRangeOf(layer, v.duration || 0);
        if (range.start > 0 && v.currentTime < range.start) {
          try { v.currentTime = range.start; } catch (_e) { /* ignore */ }
        }
      });
    }

    /* ---------- 播放列表 ---------- */
    function playlistShow(entry, layer) {
      const items = Array.isArray(layer.items) ? layer.items : [];
      const st = entry.playlistState;
      const v = entry.el.querySelector('video');
      const img = entry.el.querySelector('img');
      if (!items.length) {
        v.pause();
        resetRate(v);
        v.style.display = 'none';
        img.style.display = 'none';
        st.shownIndex = -1;
        return;
      }
      const index = Math.max(0, Math.min(st.index || 0, items.length - 1));
      st.index = index;
      const item = items[index] || {};
      // 切到另一项（哪怕同 src 的重复项/整轮循环回第一项）必须从头播，
      // 不能因为 src 没变就停在上一遍的结尾
      const indexChanged = st.shownIndex !== index;
      st.shownIndex = index;
      st.shownSrc = item.src || '';
      if (item.type === 'image') {
        markPlayStarted(entry, layer);
        v.pause();
        resetRate(v);
        v.style.display = 'none';
        img.style.display = '';
        if (item.src) {
          if (img.getAttribute('src') !== item.src) img.src = item.src;
        } else img.removeAttribute('src');
        img.style.objectFit = layer.fit;
      } else {
        img.style.display = 'none';
        v.style.display = '';
        if (!item.src) {
          v.pause();
          if (v.getAttribute('src')) {
            v.removeAttribute('src');
            try { v.load(); } catch (_e) { /* ignore */ }
          }
        } else if (v.getAttribute('src') !== item.src) {
          v.src = item.src;
          entry.pendingPosition = 0;
          resetRate(v);
          try { v.currentTime = 0; } catch (_e) { /* 元数据未到时排队 */ }
        } else if (indexChanged) {
          entry.pendingPosition = 0;
          resetRate(v);
          try { v.currentTime = 0; } catch (_e) { /* ignore */ }
        }
        v.style.objectFit = layer.fit;
        v.muted = effMuted(layer);
        v.volume = effVolume(layer);
        markPlayStarted(entry, layer);
        if (item.src && shouldPlayMedia(layer, entry)) {
          if (v.paused) v.play().catch(function () {});
        } else {
          v.pause();
          resetRate(v);
        }
      }
    }

    /** 播放列表整轮播完（或 duration 到时）：按 playEndDecision 重播或结束 */
    function finishPlaylist(entry, layer) {
      if (entry.ended) return;
      syncPlayClock(entry, layer);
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
        entry.playlistState.shownIndex = -1; // 回第一项从头播
        applyEndedVisibility(entry, layer);
        playlistShow(entry, layer);
        return;
      }
      entry.ended = action; // freeze/hide/black/next/goto（跳转视觉先定格）
      const v = entry.el.querySelector('video');
      if (v) { v.pause(); resetRate(v); }
      applyEndedVisibility(entry, layer);
      if (action === 'nextCue' || action === 'next' || action === 'goto') notifyLayerEnded(entry, layer, action);
    }

    function advancePlaylistItem(entry, layer, force) {
      if (!L.advancePlaylist || entry.ended) return;
      // 暂停/黑场/隐藏时不推进：ended 事件迟到也不能跳过下一项
      if (!shouldPlayMedia(layer, entry) || currentOptions.blackout) return;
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
        // 传输暂停（空格）同样冻结播放列表，不能图片项自己往下走
        if (!shouldPlayMedia(layer, entry) || currentOptions.blackout) {
          entry.playlistState.since = now;
          syncPlayClock(entry, layer);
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
      elements.forEach(function (entry) {
        const layer = entry.layer;
        if (!layer) return;
        syncPlayClock(entry, layer); // 暂停/黑场冻结累计
        if (entry.ended || currentOptions.blackout) return;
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
        if (!layer.playing || !layer.visible || transportStopped(layer) ||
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

    /** 清单156 克隆同步：克隆与源共用一份进度。浏览器芯下克隆有
        自己元素时按源位置校准（大漂移 seek、小漂移微调倍速）；
        源定格/结束克隆跟着定格且不重复通知播完。 */
    function tickCloneSync() {
      elements.forEach(function (entry) {
        const layer = entry.layer;
        if (!layer || !layer.cloneOf) return;
        const source = elements.get(layer.cloneOf);
        if (!source || source === entry || !source.layer) return;
        if (layer.type === 'playlist' && source.layer.type === 'playlist') {
          const st = entry.playlistState;
          const sst = source.playlistState;
          if (sst && (st.index !== sst.index ||
              st.itemsKey !== sst.itemsKey)) {
            st.index = sst.index;
            st.elapsed = sst.elapsed;
            st.since = sst.since;
            st.itemsKey = sst.itemsKey;
            entry.ended = source.ended;
            entry.endNotified = !!source.ended;
            playlistShow(entry, layer);
          }
          return;
        }
        if (layer.type === 'video' && isCloneSlave(layer)) {
          // 克隆贴源同一帧（drawCloneFrames），播完状态跟源走、不重复通知
          entry.ended = source.ended;
          entry.endNotified = !!source.ended;
          applyEndedVisibility(entry, layer);
          return;
        }
        if (layer.type !== 'video' && layer.type !== 'audio') return;
        if (isSlaveVideo(layer)) return;
        const v = mediaEl(entry);
        const sv = mediaEl(source);
        if (!v || !sv || !v.getAttribute('src') ||
            !sv.getAttribute('src')) return;
        if (isLowFpsVideo(layer)) {
          // 低帧步进：克隆跟源同帧跳，不自己连续解码
          if (Math.abs(v.currentTime - sv.currentTime) > 0.1) {
            try { v.currentTime = sv.currentTime; } catch (_e) { /* ignore */ }
          }
          if (!v.paused) v.pause();
          resetRate(v);
          return;
        }
        if (source.ended) {
          entry.ended = source.ended;
          entry.endNotified = true; // 播完只由源通知一次
          if (Math.abs(v.currentTime - sv.currentTime) > 0.1) {
            try { v.currentTime = sv.currentTime; } catch (_e) { /* ignore */ }
          }
          v.pause();
          resetRate(v);
          applyEndedVisibility(entry, layer);
          return;
        }
        if (entry.ended) {
          entry.ended = false;
          entry.endNotified = false;
          applyEndedVisibility(entry, layer);
        }
        if (!shouldPlayMedia(layer, entry) || sv.paused) {
          if (!v.paused) v.pause();
          resetRate(v);
          return;
        }
        if (v.paused) v.play().catch(function () {});
        let diff = sv.currentTime - v.currentTime;
        const range = trimRangeOf(source.layer, sv.duration || v.duration || 0);
        const span = range.end === Infinity
          ? (sv.duration || 0) : range.end - range.start;
        const loops = L.layerLoops ? L.layerLoops(source.layer)
          : source.layer.playMode === 'loop';
        if (loops && span > 0) {
          diff = ((diff % span) + span * 1.5) % span - span / 2;
        }
        if (Math.abs(diff) > 0.35) {
          try { v.currentTime = sv.currentTime; } catch (_e) { /* ignore */ }
          resetRate(v);
        } else if (Math.abs(diff) > 0.04) {
          v.playbackRate = Math.max(0.94, Math.min(1.06, 1 + diff * 0.15));
        } else resetRate(v);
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
      tickCloneSync();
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

    function applyDocLayer(entry, layer) {
      const el = entry.el;
      const embed = el.querySelector('.stage-doc-embed');
      const slide = el.querySelector('.stage-doc-slide');
      const msg = el.querySelector('.stage-doc-msg');
      if (!embed || !slide || !msg) return;
      const page = Math.max(1, Math.floor(layer.pdfPage) || 1);
      const src = String(layer.src || '').split('#')[0];
      const isPptx = /\.pptx$/i.test(src);
      const showMsg = (text) => {
        embed.style.display = 'none';
        slide.style.display = 'none';
        msg.style.display = text ? 'flex' : 'none';
        if (text && msg.textContent !== text) msg.textContent = text;
      };
      if (!src) { showMsg(''); entry.pdfKey = ''; return; }
      // 先问主进程要页数/逐页模型（缓存共用），回来再落页；
      // 期间 PDF 先按当前页显示，不黑屏等。
      const docKey = src + '|' + page;
      if (entry.docKey !== docKey) {
        entry.docKey = docKey;
        loadDoc(src).then((doc) => {
          if (entry.docKey !== docKey || !entry.layer ||
              String(entry.layer.src || '').split('#')[0] !== src) return;
          entry.doc = doc;
          if (doc && doc.pageCount > 0 &&
              entry.layer.pageCount !== doc.pageCount) {
            entry.layer.pageCount = doc.pageCount;
          }
          applyDocLayer(entry, entry.layer);
        });
      }
      const doc = entry.doc;
      if (doc && doc.error) { showMsg(doc.error); return; }
      if (isPptx) {
        if (!doc || doc.kind !== 'pptx') { showMsg('PPT 打开中…'); return; }
        const idx = Math.min(page, doc.slides.length) - 1;
        const data = doc.slides[idx];
        if (!data) { showMsg('PPT 没有页面'); return; }
        embed.style.display = 'none';
        msg.style.display = 'none';
        slide.style.display = 'block';
        const rs = currentOptions.renderScale > 0
          ? Math.min(1, currentOptions.renderScale) : 1;
        const dispH = Math.max(1, layer.height * rs);
        const ptPx = dispH / Math.max(1, doc.slideH / 12700);
        const key = src + '|' + idx + '|' + Math.round(dispH);
        if (entry.slideKey !== key) {
          entry.slideKey = key;
          slide.style.background = data.bg || '#fff';
          slide.textContent = '';
          (data.shapes || []).forEach((sh) => {
            const d = document.createElement('div');
            d.style.cssText = 'position:absolute;overflow:hidden;' +
              'left:' + (sh.x * 100) + '%;top:' + (sh.y * 100) + '%;' +
              'width:' + (sh.w * 100) + '%;height:' + (sh.h * 100) + '%;' +
              (sh.fill ? 'background:' + sh.fill + ';' : '');
            if (sh.img) {
              const img = document.createElement('img');
              img.src = sh.img;
              img.style.cssText = 'width:100%;height:100%;display:block;object-fit:fill';
              d.appendChild(img);
            }
            (sh.paras || []).forEach((runs) => {
              const pEl = document.createElement('div');
              pEl.style.cssText = 'line-height:1.25;white-space:pre-wrap;' +
                'word-break:break-word';
              runs.forEach((run) => {
                const span = document.createElement('span');
                span.textContent = run.text;
                span.style.fontSize = Math.max(6, run.sizePt * ptPx) + 'px';
                span.style.fontWeight = run.bold ? '700' : '400';
                span.style.color = run.color || '#000';
                pEl.appendChild(span);
              });
              d.appendChild(pEl);
            });
            slide.appendChild(d);
          });
        }
        el.dataset.docPage = String(idx + 1);
        el.dataset.docPages = String(doc.slides.length);
        return;
      }
      // PDF（或 .ppt 转好的 PDF）：只显示当前一页，整页铺满、无滚动条
      slide.style.display = 'none';
      msg.style.display = 'none';
      embed.style.display = 'block';
      let base = src;
      if (doc && doc.pdfPath && L.pathToFileUrl) {
        base = L.pathToFileUrl(doc.pdfPath);
      }
      const fullSrc = base + '#toolbar=0&navpanes=0&scrollbar=0' +
        '&view=Fit&page=' + page;
      if (entry.pdfKey !== fullSrc) {
        entry.pdfKey = fullSrc;
        embed.src = fullSrc;
      }
      el.dataset.docPage = String(page);
      if (doc && doc.pageCount) el.dataset.docPages = String(doc.pageCount);
    }

    function applyLayer(entry, layer) {
      const el = entry.el;
      entry.layer = layer;
      el.dataset.layerId = layer.id; // 延续池复用元素时 id 跟着新图层走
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
      // 切预编等离开从属后，旧同帧 canvas 必须藏掉，否则冻结帧
      // 盖住回看自己解码的画面（回看不跟实时输出走，Zhang 2026-12-27）
      const slaveCv = el.querySelector('.shared-slave-canvas');
      if (slaveCv) slaveCv.style.display = isSlaveVideo(layer) ? '' : 'none';
      el.classList.toggle('low-fps-preview', isLowFpsVideo(layer));
      // 苹果式「调整」17 项：旧 5 项字段 + adjust 新增 12 项，
      // 合成一条 CSS 滤镜（近似苹果效果，画布/回显/输出同一条）。
      const adj = layer.adjust || {};
      const av = (k) => Math.max(-100, Math.min(100, Number(adj[k]) || 0));
      let fBright = (layer.brightness == null ? 1 : layer.brightness);
      let fContrast = (layer.contrast == null ? 1 : layer.contrast);
      let fSat = (layer.saturation == null ? 1 : layer.saturation);
      fBright *= 1 + av('exposure') / 150;
      fBright *= 1 + av('brilliance') / 400;
      fContrast *= 1 + av('brilliance') / 300;
      fSat *= 1 + av('brilliance') / 400;
      fBright *= 1 + av('highlights') / 400;
      fContrast *= 1 - av('highlights') / 600;
      fBright *= 1 + av('shadows') / 350;
      fContrast *= 1 - av('shadows') / 500;
      fContrast *= 1 + av('blackPoint') / 250;
      fBright *= 1 - av('blackPoint') / 600;
      fSat *= 1 + av('vibrance') / 150;
      fContrast *= 1 + av('sharpness') / 400;
      fContrast *= 1 + av('definition') / 300;
      fSat *= 1 + av('definition') / 600;
      const filters = [];
      if (Math.abs(fBright - 1) > 0.001) filters.push('brightness(' + fBright.toFixed(3) + ')');
      if (Math.abs(fContrast - 1) > 0.001) filters.push('contrast(' + fContrast.toFixed(3) + ')');
      if (Math.abs(fSat - 1) > 0.001) filters.push('saturate(' + Math.max(0, fSat).toFixed(3) + ')');
      const temp = av('temperature');
      if (temp > 0) filters.push('sepia(' + (temp / 220).toFixed(3) + ')');
      if (temp < 0) filters.push('hue-rotate(' + (temp * 0.12).toFixed(1) + 'deg)');
      if (av('tint')) filters.push('hue-rotate(' + (av('tint') * 0.3).toFixed(1) + 'deg)');
      if (av('noise') > 0) filters.push('blur(' + (av('noise') / 100 * 1.2).toFixed(2) + 'px)');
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
      } else if (av('vignette') > 0) {
        // 晕影：边缘压暗（mask 边缘半透，露出底下黑底）
        const va = Math.max(0.15, 1 - av('vignette') / 140);
        const vmask = 'radial-gradient(ellipse at center, #000 52%, rgba(0,0,0,' + va.toFixed(2) + ') 100%)';
        el.style.webkitMaskImage = vmask; el.style.maskImage = vmask;
        el.style.webkitMaskComposite = ''; el.style.maskComposite = '';
      } else {
        el.style.webkitMaskImage = ''; el.style.maskImage = '';
      }
      // 透明通道关掉垫黑底；顺序不能反——先垫黑再无条件清掉等于没垫。
      // 重新打开透明时也要清掉旧黑底。
      if (layer.alphaEnabled === false && ['video','image','playlist','web','pdf'].includes(layer.type)) {
        el.style.background = '#000';
      } else if (layer.type !== 'text' && layer.type !== 'widget' &&
          layer.type !== 'color') {
        el.style.background = '';
      }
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
        if (layer.src) {
          if (img.getAttribute('src') !== layer.src) img.src = layer.src;
        } else img.removeAttribute('src');
        img.style.objectFit = layer.fit;
        applyCrop(img, layer);
      } else if (layer.type === 'video') {
        const v = el.querySelector('video');
        v.autoplay = false;
        if (isSlaveVideo(layer)) {
          // 清单125 从属视频彻底不解码：连 src 都摘掉释放解码器，
          // 画面由共享帧小图/同帧 canvas 画（只解一份）。
          // 进从属前记下位置/时长，ended/endNotified/playCount 保留：
          // mpv/native 回退原芯时要接着原位置播，不能从头重播、
          // 更不能把已通知过的播完再通知一遍。
          const nowSlave = performance.now();
          if (!entry.wasSlave) {
            entry.wasSlave = true;
            entry.slaveSrc = layer.src || '';
            entry.slaveDuration = v.duration || 0;
            entry.slaveBaseTime = v.getAttribute('src')
              ? (v.currentTime || 0)
              : trimRangeOf(layer, entry.slaveDuration).start;
            entry.slaveSince = nowSlave;
            entry.slavePlaying = shouldPlayMedia(layer, entry);
          } else {
            if (entry.slavePlaying) {
              entry.slaveBaseTime = (entry.slaveBaseTime || 0) +
                (nowSlave - (entry.slaveSince || nowSlave)) / 1000;
            }
            entry.slaveSince = nowSlave;
            entry.slavePlaying = shouldPlayMedia(layer, entry);
            if (entry.slaveSrc !== (layer.src || '')) {
              // 从属期间换了源：回退时按新源从入点播
              entry.slaveSrc = layer.src || '';
              entry.slaveBaseTime =
                trimRangeOf(layer, entry.slaveDuration).start;
              entry.ended = false;
              resetPlayState(entry);
            }
          }
          if (v.getAttribute('src')) {
            v.pause();
            resetRate(v);
            v.removeAttribute('src');
            v.preload = 'none';
            try { v.load(); } catch (_e) { /* 忽略 */ }
          }
        } else {
          let restoring = false;
          if (entry.wasSlave) {
            entry.wasSlave = false;
            restoring = !!layer.src && entry.slaveSrc === layer.src;
            if (restoring) {
              const nowSlave = performance.now();
              let pos = entry.slaveBaseTime || 0;
              // 上次从属渲染时在播才累计到现在；暂停后离开从属
              // （切预编等）不能把暂停时长也算进位置，更不能回 0。
              if (entry.slavePlaying) {
                pos += (nowSlave - (entry.slaveSince || nowSlave)) / 1000;
              }
              entry.slavePlaying = false;
              const range = trimRangeOf(layer, entry.slaveDuration || 0);
              const end = range.end === Infinity
                ? (entry.slaveDuration || 0) : range.end;
              const loops = L.layerLoops ? L.layerLoops(layer)
                : layer.playMode === 'loop';
              if (entry.ended && end > 0) {
                pos = Math.max(range.start, end - 0.04);
              } else if (loops && end > range.start) {
                const span = end - range.start;
                pos = range.start +
                  (((pos - range.start) % span) + span) % span;
              } else if (end > 0) {
                pos = Math.min(pos, Math.max(range.start, end - 0.04));
              }
              entry.pendingPosition = Math.max(0, pos);
            }
          }
          if ((v.getAttribute('src') || '') !== (layer.src || '')) {
            v.preload = 'auto';
            resetRate(v);
            if (layer.src) v.src = layer.src;
            else {
              v.pause();
              v.removeAttribute('src');
              try { v.load(); } catch (_e) { /* ignore */ }
            }
            if (!restoring) {
              entry.ended = false;
              resetPlayState(entry);
              entry.pendingPosition = layer.src
                ? trimRangeOf(layer, 0).start : null;
            }
            applyEndedVisibility(entry, layer);
          }
          if (restoring && entry.pendingPosition != null &&
              Number.isFinite(v.duration) && v.duration > 0) {
            try {
              v.currentTime = Math.min(entry.pendingPosition,
                Math.max(0, v.duration - 0.04));
              entry.pendingPosition = null;
            } catch (_e) { /* 元数据未到，loadedmetadata 再 seek */ }
          }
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
          resetRate(v);
        } else if (isLowFpsVideo(layer)) {
          // 低帧预览：画面可见但暂停连续解码，控制端跳帧校准
          v.style.visibility = '';
          v.muted = true;
          if (!v.paused) v.pause();
          resetRate(v);
        } else {
          v.style.visibility = '';
          v.muted = effMuted(layer);
          v.volume = effVolume(layer);
        }
        markPlayStarted(entry, layer);
        if (!isSlaveVideo(layer) && !isLowFpsVideo(layer) &&
            layer.src && shouldPlayMedia(layer, entry)) {
          if (v.paused) v.play().catch(function () { /* 自动播放被拦时静默 */ });
        } else {
          if (!v.paused) v.pause();
          if (!shouldPlayMedia(layer, entry)) resetRate(v);
        }
      } else if (layer.type === 'audio') {
        const a = el.querySelector('audio');
        a.autoplay = false;
        if ((a.getAttribute('src') || '') !== (layer.src || '')) {
          resetRate(a);
          if (layer.src) a.src = layer.src;
          else {
            a.pause();
            a.removeAttribute('src');
            try { a.load(); } catch (_e) { /* ignore */ }
          }
          entry.ended = false;
          resetPlayState(entry);
          entry.pendingPosition = layer.src
            ? trimRangeOf(layer, 0).start : null;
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
        if (layer.src && shouldPlayMedia(layer, entry)) {
          if (a.paused) a.play().catch(function () { /* 自动播放被拦时静默 */ });
        } else {
          if (!a.paused) a.pause();
          resetRate(a);
        }
      } else if (layer.type === 'playlist') {
        const st = entry.playlistState;
        // itemsKey 带类型/时长：只改时长或图片换视频也要重置，
        // 只比 src 会拿旧进度播新列表
        const itemsKey = (Array.isArray(layer.items) ? layer.items : [])
          .map(function (i) {
            return [i && i.type, i && i.src, i && i.duration].join(':');
          }).join('|');
        const cloneSource = layer.cloneOf
          ? elements.get(layer.cloneOf) : null;
        if (cloneSource && cloneSource.playlistState &&
            cloneSource.layer && cloneSource.layer.type === 'playlist') {
          // 克隆播放列表跟源同项同进度，不自己从第一项播
          st.itemsKey = itemsKey;
          st.index = cloneSource.playlistState.index;
          st.elapsed = cloneSource.playlistState.elapsed;
          st.since = cloneSource.playlistState.since;
          entry.ended = cloneSource.ended;
          entry.endNotified = !!cloneSource.ended;
        } else if (st.itemsKey !== itemsKey) {
          st.itemsKey = itemsKey;
          st.index = 0;
          st.elapsed = 0;
          st.since = performance.now();
          st.shownIndex = -1;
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
        applyDocLayer(entry, layer);
      }
    }

    function restartEntry(entry, layer) {
      entry.ended = false;
      resetPlayState(entry);
      applyEndedVisibility(entry, layer);
      if (layer.type === 'video' || layer.type === 'audio') {
        const v = mediaEl(entry);
        if (!v) return;
        const range = trimRangeOf(layer, v.duration || 0);
        entry.pendingPosition = range.start; // 元数据未到时排队 seek
        resetRate(v);
        try { v.currentTime = range.start; } catch (_e) { /* loadedmetadata 再 seek */ }
        markPlayStarted(entry, layer);
        if (!isSlaveVideo(layer) && !isLowFpsVideo(layer) &&
            layer.src && shouldPlayMedia(layer, entry)) {
          v.play().catch(function () {});
        } else v.pause();
      } else if (layer.type === 'image') {
        entry.stayAcc = 0; entry.staySince = performance.now(); entry.stayKey = '';
      } else if (layer.type === 'playlist') {
        entry.playlistState.index = 0;
        entry.playlistState.elapsed = 0;
        entry.playlistState.since = performance.now();
        entry.playlistState.shownIndex = -1;
        const v = entry.el.querySelector('video');
        if (v) {
          resetRate(v);
          entry.pendingPosition = 0;
          try { v.currentTime = 0; } catch (_e) { /* ignore */ }
        }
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
      const cw = canvas && canvas.width > 0 ? canvas.width : 1920;
      const ch = canvas && canvas.height > 0 ? canvas.height : 1080;
      container.style.width = cw * rs + 'px';
      container.style.height = ch * rs + 'px';
      ensureTimer();
      pruneContinuePool();

      lastSceneId = scene ? scene.id : null;

      const seen = new Set();
      const layers = (scene && Array.isArray(scene.layers))
        ? scene.layers : [];
      currentSceneIds = new Set(layers
        .filter((l) => l && typeof l.id === 'string').map((l) => l.id));
      layers.forEach(function (layer, i) {
        // 畸形/重复 id 图层跳过，不能按 id 串到同一元素上
        if (!layer || typeof layer.id !== 'string' || !layer.id ||
            seen.has(layer.id)) return;
        seen.add(layer.id);
        let entry = elements.get(layer.id);
        if (!entry || entry.type !== layer.type) {
          if (entry) destroyEntryMedia(entry);
          entry = null;
          // 清单139 延续进度：勾了的图层切回同源素材复用旧元素续播；
          // 没勾照旧从入点重播。复用只续位置，ended/endNotified/
          // playCount/倍速全清——旧轮次的定格和通知不能带进新一轮。
          const poolKey = layer.type + '|' + (layer.src || '');
          if (layer.restartOnTake === false && layer.src) {
            entry = poolTake(poolKey, layer);
          }
          if (entry) {
            entry.layer = layer;
            entry.ended = false;
            // wasSlave 保留：applyLayer 靠它估算回退位置续播
            entry.pendingPosition = null;
            resetPlayState(entry);
            resetRate(mediaEl(entry));
            applyEndedVisibility(entry, layer);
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
              playlistState: { index: 0, elapsed: 0, since: performance.now(), itemsKey: '', shownIndex: -1 },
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
        // 传输暂停停视频不误停独立音乐（清单137）；黑屏静音才全停。
        // 延续池里的元素一并停——暂停了绝不能还有声音。
        const blackoutMute = !!(opts.blackout && opts.blackoutMute);
        elements.forEach(function (entry) {
          if (!blackoutMute && entry.layer &&
              isIndependentAudio(entry.layer)) return;
          const v = mediaEl(entry);
          if (!v) return;
          v.pause();
          v.muted = true;
          resetRate(v);
          if (entry.layer) syncPlayClock(entry, entry.layer);
        });
        continuePool.forEach(function (entry) {
          const v = mediaEl(entry);
          if (v) { v.pause(); v.muted = true; resetRate(v); }
        });
      }
      scheduleCloneFrames();
      drawCloneFrames();
      for (const [id, entry] of [...elements.entries()]) {
        if (!seen.has(id)) {
          const v = mediaEl(entry);
          // 切走的预案立即静音暂停，旧音乐/视频声音不与新预案重叠
          if (v) { v.muted = true; resetRate(v); }
          if (entry.layer) syncPlayClock(entry, entry.layer);
          if (entry.layer && entry.layer.restartOnTake === false &&
              entry.layer.src &&
              (entry.type === 'video' || entry.type === 'audio')) {
            if (v) v.pause();
            entry.el.remove();
            poolPut(entry.type + '|' + entry.layer.src, entry);
          } else {
            destroyEntryMedia(entry);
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
        if (v) { v.pause(); v.muted = true; resetRate(v); }
        if (entry.playSince) {
          entry.playAccSec = (entry.playAccSec || 0) +
            (performance.now() - entry.playSince) / 1000;
          entry.playSince = 0;
        }
      });
      continuePool.forEach(function (entry) {
        const v = mediaEl(entry);
        if (v) { v.pause(); v.muted = true; resetRate(v); }
      });
    }
    /** 销毁渲染器：停声并释放全部媒体（输出窗口关屏时必须调用，
        否则被移除的 video/audio 元素会在后台继续出声） */
    function destroy() {
      pauseAll();
      elements.forEach(destroyEntryMedia);
      continuePool.forEach(destroyEntryMedia);
      elements.clear();
      continuePool.clear();
      if (widgetTimer) { clearInterval(widgetTimer); widgetTimer = null; }
      if (cloneRaf) { cancelAnimationFrame(cloneRaf); cloneRaf = 0; }
    }

    return { render: render, elementFor: elementFor, pauseAll: pauseAll, destroy: destroy, setAudioGain: setAudioGain };
  }

  root.StageRender = { createRenderer: createRenderer };
})(window);
