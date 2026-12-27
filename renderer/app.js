'use strict';
/* ============================================================
   AdouPlay v0.6.0 — 按原版交互模型：单画布播控区 + 实时/预编。
   内部 previewScene=画布工作副本，programSnapshot=输出回显/实际输出；
   预案单击只选中载入画布编辑（不播出），双击/左下播放标/快捷键/方向键播出；
   v0.6.0 成品语义：预案是编辑好存下的成品，画布只是工作台；
   画布删光/改动不影响已保存预案也不上屏，播出（双击/播放标/快捷键/
   方向键）一律照保存版原样，改预案必须点更新预案才写入。
   屏幕管理（原版模型）：显示器（displayPorts，绑定显卡输出）平铺成
   映射平面，屏幕（screens）压在显示器上（可跨口），实际布局决定
   从画布哪块取画。图层与输出路数均不设上限。
   ============================================================ */
(function () {
  const L = window.PlayoutLogic;
  const $ = (id) => document.getElementById(id);
  const api = window.playout || null; // 普通浏览器预览时为空，界面仍可用

  /* ---------------- 通用小工具 ---------------- */
  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  /* 苹果式喇叭图标：有声=白实心喇叭+三道声波；静音=灰喇叭+红斜杠 */
  function speakerIcon(muted) {
    const body = '<path d="M3 9.5v5h3.2L11 19V5L6.2 9.5H3z" fill="currentColor"/>';
    if (muted) {
      return '<svg class="speaker-svg muted" viewBox="0 0 24 24" aria-hidden="true">' + body +
        '<path d="M4 4l16 16" stroke="#ff453a" stroke-width="2.4" stroke-linecap="round"/></svg>';
    }
    return '<svg class="speaker-svg" viewBox="0 0 24 24" aria-hidden="true">' + body +
      '<path d="M14 9.2a4 4 0 0 1 0 5.6M16.4 6.8a7.4 7.4 0 0 1 0 10.4M18.8 4.4a10.8 10.8 0 0 1 0 15.2" ' +
      'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>';
  }
  /* 音量拉到 0 就是静音：图标/状态都按有效静音显示（Zhang 2026-12-27） */
  const prevVolumeByLayer = new Map();
  function layerVolumePct(layer) {
    return Math.round((layer && layer.volume != null ? layer.volume : 1) * 100);
  }
  function layerEffMuted(layer) {
    return !layer || !!layer.muted || layerVolumePct(layer) <= 0;
  }
  function rememberVolume(layer) {
    const v = layerVolumePct(layer);
    if (layer && v > 0) prevVolumeByLayer.set(layer.id, v);
  }
  function clampNum(v, min, max, fallback) {
    const n = Number(v);
    if (Number.isNaN(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }
  /* v0.6.0 数字框直接手动输入（全局）：点进去全选，直接打字；
     回车/失焦生效，非法/空值回退到改前值，Esc 取消；上下箭头仍可用。
     旧版打字失效根因：清空瞬间 Number('')===0 被当合法值立刻写入
     （宽高被夹到最小值），再打字就接在错误值后面。现在半截输入
     （空、'-'、'.'）在捕获阶段拦下，不触发各参数的 input 处理。 */
  const NUMERIC_RE = /^-?(\d+\.?\d*|\.\d+)$/;
  function isNumberInput(el) {
    return el && el.tagName === 'INPUT' && el.type === 'number';
  }
  document.addEventListener('focusin', (e) => {
    if (!isNumberInput(e.target)) return;
    e.target.dataset.numCommitted = e.target.value;
    setTimeout(() => { try { e.target.select(); } catch (_e) {} }, 0);
  });
  // 鼠标抬起会把光标放回点击处取消全选，点击后再次全选直接打字
  document.addEventListener('click', (e) => {
    if (!isNumberInput(e.target) || e.target.dataset.numClicked) return;
    e.target.dataset.numClicked = '1';
    setTimeout(() => { try { e.target.select(); } catch (_err) {} }, 0);
  });
  document.addEventListener('focusout', (e) => {
    if (isNumberInput(e.target)) delete e.target.dataset.numClicked;
  });
  document.addEventListener('input', (e) => {
    if (!isNumberInput(e.target)) return;
    if (!NUMERIC_RE.test(e.target.value.trim())) e.stopPropagation();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!isNumberInput(e.target)) return;
    e.stopPropagation(); // 打字不触发空格暂停/方向键切预案等快捷键
    if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.target.value = e.target.dataset.numCommitted || e.target.value;
      e.target.blur();
    }
  }, true);
  document.addEventListener('focusout', (e) => {
    const el = e.target;
    if (!isNumberInput(el)) return;
    const committed = el.dataset.numCommitted;
    const opts = {
      min: el.min === '' ? null : Number(el.min),
      max: el.max === '' ? null : Number(el.max),
      step: el.step === '' || el.step === 'any' ? 1 : Number(el.step),
    };
    const fallback = committed != null && committed !== ''
      ? Number(committed) : null;
    const v = L.parseNumberInput(el.value, fallback, opts);
    if (v == null || !Number.isFinite(v)) return;
    if (String(v) !== el.value) el.value = String(v);
    const changed = committed == null || String(v) !== String(committed);
    el.dataset.numCommitted = el.value;
    if (!changed) return;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  /* 数字框滚轮调节（Zhang 2026-12-27）：鼠标放数字框上滚轮
     就改数值，不用先点进去；上滚加、下滚减，按框的 step 走，
     Shift 十倍步进；不带动面板滚动。裁切从/到滚 0.1 秒
     （Shift 1 秒），倒计时时:分:秒滚 1 秒（Shift 10 秒）。
     改完派发 input+change，原有处理照常生效。 */
  document.addEventListener('wheel', (e) => {
    const el = e.target;
    if (!el || el.tagName !== 'INPUT' || el.disabled || el.readOnly) return;
    const dir = e.deltaY < 0 ? 1 : (e.deltaY > 0 ? -1 : 0);
    if (!dir) return;
    const fire = () => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    if (isNumberInput(el)) {
      e.preventDefault(); e.stopPropagation();
      const step = (el.step === '' || el.step === 'any'
        ? 1 : Math.abs(Number(el.step)) || 1) * (e.shiftKey ? 10 : 1);
      const min = el.min === '' ? -Infinity : Number(el.min);
      const max = el.max === '' ? Infinity : Number(el.max);
      const cur = Number(el.value);
      const base = Number.isFinite(cur) ? cur
        : (Number.isFinite(min) ? min : 0);
      const decimals = (String(step).split('.')[1] || '').length;
      const next = Math.max(min, Math.min(max,
        Number((base + dir * step).toFixed(decimals))));
      if (next === cur) return;
      el.value = String(next);
      el.dataset.numCommitted = el.value;
      fire();
      return;
    }
    if (el.id === 'lp-trim-in' || el.id === 'lp-trim-out') {
      const sec = L.parseTrimTime(el.value);
      if (sec == null) return;
      e.preventDefault(); e.stopPropagation();
      const next = Math.max(0, sec + dir * (e.shiftKey ? 1 : 0.1));
      el.value = L.formatTrimTime(next);
      fire();
      return;
    }
    if (el.id === 'lp-countdown-hms' || el.id === 'ws-duration') {
      const sec = L.parseHms(el.value);
      if (sec == null) return;
      e.preventDefault(); e.stopPropagation();
      const next = Math.max(1, sec + dir * (e.shiftKey ? 10 : 1));
      el.value = L.formatHms(next);
      fire();
    }
  }, { passive: false, capture: true });
  // 合同常量（logic.js 提供同名常量；这里固定 UI 选项，避免旧版 logic 缺项）
  const PLAY_MODES = ['loop', 'once', 'times', 'duration'];
  const END_MODES = ['freeze', 'hide', 'black', 'nextCue'];
  const PLAY_MODE_LABEL = {
    loop: '循环播放', once: '播一次', times: '播指定次数', duration: '播指定时长',
  };
  const END_MODE_LABEL = {
    freeze: '定格最后一帧', hide: '隐藏图层', black: '黑场', nextCue: '切换到下一个预案',
  };
  const BLEND_LABEL = {
    normal: '正常', screen: '滤色', multiply: '正片叠底', overlay: '叠加',
    lighten: '变亮', darken: '变暗', difference: '差值',
  };
  const FIT_LABEL = { cover: '裁切铺满', contain: '完整显示（留边）', fill: '拉伸铺满' };
  const WIDGET_LABEL = {
    subtitle: '字幕', clock: '数字时钟', countdown: '倒计时', countup: '正计时',
  };
  const MEDIA_TYPE_LABEL = { video: '视频', image: '图片', pdf: 'PDF/PPT', audio: '音乐' };

  function mediaTypeForPath(p) {
    const t = L.mediaTypeForPath ? L.mediaTypeForPath(p) : null;
    if (t) return t;
    return /\.(pdf|ppt|pptx)$/i.test(String(p)) ? 'pdf' : null;
  }
  function midiMatchesSafe(mapping, msg) {
    if (!mapping || !msg) return false;
    if (L.midiMatches) {
      try { return !!L.midiMatches(mapping, msg); } catch (_e) { /* 落到本地比较 */ }
    }
    return mapping.kind === msg.kind &&
      Number(mapping.channel) === Number(msg.channel) &&
      Number(mapping.number) === Number(msg.number);
  }

  /* ---------------- 图层 / 工程字段兜底 ----------------
     normalizeProject 已做迁移；这里再补齐 UI 依赖的字段，
     保证 v0.1 工程与旧自动存档都能完整打开。 */
  function ensureLayerDefaults(layer) {
    const d = {
      src: '', mediaId: '', opacity: 1, rotation: 0, visible: true, locked: false,
      blend: 'normal', fit: 'fill', fitManual: false, keepAspect: false,
      brightness: 1, contrast: 1, saturation: 1, feather: 0, alphaEnabled: true, url: '', cropStretch: true,
      color: '#1d4ed8', color2: '', text: '', fontSize: 96,
      fontColor: '#ffffff', fontWeight: '700', fontFamily: '',
      bgColor: '#000000', bgOpacity: 0, align: 'center',
      playMode: 'loop', playTimes: 2, playDurationSec: 10, endMode: 'freeze',
      endAction: null, staySec: 0,
      restartOnTake: true, trimIn: 0, trimOut: 0,
      muted: true, volume: 1, playing: true, items: [], showOnCanvas: false, duration: 0,
      widgetKind: 'subtitle', scroll: false, scrollSec: 12, showDate: false,
      countdownSec: 300, countdownEndsAt: 0, countdownRemainingSec: null,
      countupStartedAt: 0, countupElapsedSec: 0, pdfPage: 1,
    };
    Object.keys(d).forEach((k) => { if (layer[k] === undefined) layer[k] = d[k]; });
    // v0.5.0：默认拉伸铺满不裁剪；只有用户手动改过填充方式才保留其选择
    if (layer.fitManual !== true) layer.fit = 'fill';
    if (layer.keepAspect) layer.fit = 'contain'; // 保持比例=框内完整显示，不动框
    layer.crop = Object.assign({ left: 0, top: 0, right: 0, bottom: 0 }, layer.crop || {});
    layer.adjust = Object.assign({ exposure: 0, brilliance: 0, highlights: 0,
      shadows: 0, blackPoint: 0, vibrance: 0, temperature: 0, tint: 0,
      sharpness: 0, definition: 0, noise: 0, vignette: 0 }, layer.adjust || {});
    if (layer.cropUnit !== 'px') { // 清单91 旧百分比换像素
      layer.crop.left = Math.round((Number(layer.crop.left) || 0) / 100 * (layer.width || 0));
      layer.crop.right = Math.round((Number(layer.crop.right) || 0) / 100 * (layer.width || 0));
      layer.crop.top = Math.round((Number(layer.crop.top) || 0) / 100 * (layer.height || 0));
      layer.crop.bottom = Math.round((Number(layer.crop.bottom) || 0) / 100 * (layer.height || 0));
      layer.cropUnit = 'px';
    }
    if (!Array.isArray(layer.items)) layer.items = [];
    layer.feather = Math.max(0, Math.min(100, Number(layer.feather) || 0));
    if (layer.type === 'web') { layer.url = L.normalizeWebUrl(layer.url || layer.src || ''); layer.src = layer.url; }
    if (!PLAY_MODES.includes(layer.playMode)) {
      layer.playMode = layer.loop === false ? 'once' : 'loop';
    }
    if (!END_MODES.includes(layer.endMode)) layer.endMode = 'freeze';
    layer.endAction = L.normalizeLayerEndAction(layer); // 清单112
    layer.staySec = Math.max(0, Math.round(Number(layer.staySec) || 0));
    if (!(layer.pdfPage >= 1)) layer.pdfPage = 1;
    return layer;
  }
  function ensureSceneDefaults(scene) {
    if (scene.groupId === undefined) scene.groupId = '';
    if (scene.isMainKV === undefined) scene.isMainKV = false;
    if (scene.shortcut === undefined) scene.shortcut = '';
    // 清单85：每预案单独音量（null=没单独设，用当前总音量）
    if (scene.outputVolume != null &&
        !Number.isFinite(Number(scene.outputVolume))) scene.outputVolume = null;
    if (scene.outputVolume != null) {
      scene.outputVolume = Math.max(0, Math.min(100,
        Math.round(Number(scene.outputVolume))));
    }
    // 清单84：音乐单曲/多播模式
    if (scene.musicMode !== 'multi') scene.musicMode = 'single';
    if (!L.isValidThumbnail || !L.isValidThumbnail(scene.thumbnail)) {
      scene.thumbnail = '';
    }
    scene.layers = (scene.layers || []).map(ensureLayerDefaults);
    // 清单113：预案播完动作删除，旧数据迁移到主图层后删字段
    if (L.migratePresetEndAction) L.migratePresetEndAction(scene);
    else delete scene.endAction;
    return scene;
  }
  function ensureProjectDefaults(p) {
    p.version = 3;
    if (!p.projectName) p.projectName = '未命名工程';
    p.canvas = L.normalizeCanvas(p.canvas);
    p.media = (p.media || []).map((m) => {
      if (m.groupId === undefined) m.groupId = '';
      return m;
    });
    p.mediaGroups = Array.isArray(p.mediaGroups) ? p.mediaGroups : [];
    p.presetGroups = Array.isArray(p.presetGroups) ? p.presetGroups : [];
    // v0.8.0 分组简化：默认留一个分组，无「全部预案」；未分组预案归入第一个
    if (!p.presetGroups.length) {
      p.presetGroups = [{ id: L.uid('pgroup'), name: '分组 1' }];
    }
    p.scenes = (p.scenes || []).map(ensureSceneDefaults);
    p.scenes.forEach((sc) => {
      if (!p.presetGroups.some((g) => g.id === sc.groupId)) {
        sc.groupId = p.presetGroups[0].id;
      }
    });
    // v0.3.2 空默认：允许零预案，画布是空白工作区，保存预案后才有预案
    if (p.previewSceneId && !p.scenes.some((s) => s.id === p.previewSceneId)) {
      p.previewSceneId = null;
    }
    if (!p.previewScene || !Array.isArray(p.previewScene.layers)) {
      const src = p.scenes.find((s) => s.id === p.previewSceneId) || p.scenes[0];
      p.previewScene = src ? L.clone(src)
        : { id: L.uid('scene'), name: '预案 1', layers: [], groupId: '', isMainKV: false };
      p.previewSceneId = src ? src.id : null;
    }
    ensureSceneDefaults(p.previewScene);
    if (!p.previewScene.id) p.previewScene.id = p.previewSceneId;
    if (!p.programSnapshot || !Array.isArray(p.programSnapshot.layers)) {
      p.programSnapshot = L.clone(p.previewScene);
      p.programSceneId = p.previewSceneId;
    }
    ensureSceneDefaults(p.programSnapshot);
    if (p.programSceneId === undefined) p.programSceneId = null;
    p.mainKVSlots = Array.isArray(p.mainKVSlots) ? p.mainKVSlots.slice(0, 3) : [];
    while (p.mainKVSlots.length < 3) p.mainKVSlots.push(null);
    p.mainKVSlots = p.mainKVSlots.map((id) =>
      (id && p.scenes.some((s) => s.id === id)) ? id : null);
    p.scenes.forEach((s) => { s.isMainKV = p.mainKVSlots.includes(s.id); });
    p.cues = Array.isArray(p.cues) ? p.cues : [];
    p.displayPorts = (Array.isArray(p.displayPorts) ? p.displayPorts : [])
      .map((port, i) => L.normalizeDisplayPort(port, i));
    p.screens = (Array.isArray(p.screens) ? p.screens : []).map((sc, i) =>
      L.normalizeScreen(sc, i));
    p.takeFadeMs = p.takeFadeMs != null ? p.takeFadeMs : 500;
    p.fadeOutMs = p.fadeOutMs != null ? p.fadeOutMs : p.takeFadeMs;
    p.settings = Object.assign(
      { realtime: true, autoWriteback: false, blackoutMute: true,
        blackoutNoEdit: true, blackoutAutoExit: true, transitionType: 'fade',
        midiMappings: {},
        allowMultiAudio: false, playbackCore: 'mpv',
        outputBrightness: 0, outputContrast: 0, outputVolume: 80,
        dismissedOutputs: [], dismissedScreenOutputs: [] },
      p.settings || {});
    // 音频策略迁移：每个预案默认只有一路主声音
    if (L.normalizeSceneAudio) {
      p.scenes.forEach((sc) => L.normalizeSceneAudio(sc, p.settings.allowMultiAudio));
      L.normalizeSceneAudio(p.previewScene, p.settings.allowMultiAudio);
      L.normalizeSceneAudio(p.programSnapshot, p.settings.allowMultiAudio);
    }
    if (!p.settings.midiMappings || typeof p.settings.midiMappings !== 'object') {
      p.settings.midiMappings = {};
    }
    p.settings.playbackCore = L.normalizePlaybackCore(p.settings.playbackCore);
    return p;
  }
  function normalizeToProject(data) {
    // v0.9.0 清单64：先抢救（解包/异版字段/画布副本重建预案），
    // 旧工程打开绝不静默变空白。
    let p = L.salvageProjectData ? L.salvageProjectData(data || {}) : (data || {});
    if (L.normalizeProject) {
      try { p = L.normalizeProject(p); } catch (_e) { p = data || {}; }
    }
    return ensureProjectDefaults(p);
  }

  const STORAGE_KEY_V2 = 'stageplay-project-v3';
  const STORAGE_KEY_OLD = 'stageplay-project-v2';
  const STORAGE_KEY_V1 = 'stageplay-project-v1';
  const SETTINGS_KEY = 'adouplay-settings-v1';
  // 启动存档状态仅供手动恢复备份时参考；启动永远不自动恢复工程。
  let autosaveState = 'none';
  /**
   * v0.4.0（Zhang 定）：每次打开软件都是空的——不恢复上次工程，
   * 预案/素材/画布/屏幕映射全空；要用旧工程手动打开工程文件，
   * 或在文件菜单手动「恢复备份」。界面布局与软件设置（黑屏开关/
   * 转场/音量/MIDI 等）不是工程记录，单独保留。
   */
  function loadInitialProject() {
    const project = normalizeToProject(L.createEmptyProject());
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved && typeof saved === 'object') {
          project.settings = Object.assign({}, project.settings, saved);
          // 清单129 默认 mpv：旧设置没确认过新默认就切 mpv 一次，
          // 之后用户在设置里改原芯会记住（playbackCoreDefaultV2）。
          // 清单161 芯选择跨重启保留：有存档就按存档，无存档默认原生芯
          project.settings.playbackCore =
            L.normalizePlaybackCore(project.settings.playbackCore);
          project.settings.autoWriteback = false; // v0.5.0：编辑不自动改存档预案
          // 清单79：每次打开都自动配好可直接播，删过的记录只在本次/
          // 工程文件内有效，不跨启动残留导致下次打开没屏幕。
          project.settings.dismissedOutputs = [];
          project.settings.dismissedScreenOutputs = [];
          if (!project.settings.midiMappings ||
              typeof project.settings.midiMappings !== 'object') {
            project.settings.midiMappings = {};
          }
        }
      }
    } catch (_e) { /* 设置损坏用默认值，不打扰启动 */ }
    return project;
  }
  function persistSettings() {
    try {
      const copy = Object.assign({}, state.settings);
      delete copy.dismissedOutputs;
      delete copy.dismissedScreenOutputs;
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(copy));
    } catch (_e) { /* 忽略 */ }
  }

  const state = loadInitialProject();
  // 运行时状态（不进工程文件）
  state.displays = [];
  state.selectedLayerId = null;
  state.selectedPortId = null;
  state.selectedScreenId = null;
  state.closedOutputIds = new Set(); // 输出窗口被 Esc/双击关掉的显卡输出
  state.cueIndex = -1;
  state.cueElapsed = 0;
  state.cuePlaying = false;
  state.takeCounter = 0;
  state.blackout = false;
  state.selectedPresetId = state.previewSceneId || null; // 清单100 单击只选中
  state.presetParamsOnly = true; // 点预案：参数只显示名称/快捷键/播完动作；点图层才显示下面
  state.canvasPaused = false;  // 画布传输暂停（预编时只停画布）
  state.programPaused = false; // 输出传输暂停：暂停必静音（监视+输出窗口全停）
  state.locked = false;
  state.identify = null;
  state.missingPaths = new Set();
  state.presenting = false;
  state.outputLive = true;
  state.primaryOutputArmed = false; // 只有主屏时播放才打开主屏输出，不盖控制界面
  state.pendingPresetId = null; // 安全切换预加载中的目标（连点翻页以此为基准）
  state.lastTransition = null;
  state.activePresetGroupId = state.presetGroups[0] ? state.presetGroups[0].id : null;
  state.mediaSearch = '';
  state.canvasZoom = 1;
  state.canvasScale = 0;   // 清单116 手动缩放绝对比例（0=首次适应一次）
  state.canvasPanX = 0;    // 清单116 手形平移
  state.canvasPanY = 0;
  state.handMode = false;
  state.projectPath = '';  // 清单115 当前工程文件路径（保存覆盖原文件）
  state.monitorView = 'all';
  state.coreEpoch = 0; // 清单128 切芯重建输出代次
  state.mpvAvailable = null; // 清单124 mpv 是否真可用（未知先不降预览）
  state.mpvSharedFrames = new Map(); // 清单125 layerId->{url,at,timePos,duration}
  state.nativeHealthyIds = new Set(); // 清单154 原生芯已确认真帧接管
  state.nativePendingIds = new Set(); // 清单154 原生芯确认中（旧芯播不黑）
  state.nativeFrames = new Map(); // 清单154 layerId->{timePos,duration,at}
  state.webInteractLayerId = null; // 清单150 双击进入网页操作
    state.clipboardLayer = null;

  const previewRenderer = window.StageRender.createRenderer($('preview-stage'));
  const programRenderer = window.StageRender.createRenderer($('program-stage'));
  const oldProgramRenderer = window.StageRender.createRenderer($('program-stage-old'));

  function previewScene() { return state.previewScene; }
  function sourceScene() {
    return state.scenes.find((s) => s.id === state.previewSceneId) || null;
  }
  function selectedLayer() {
    const scene = previewScene();
    return scene ? scene.layers.find((l) => l.id === state.selectedLayerId) || null : null;
  }
  function setStatus(msg) { $('status-line').textContent = msg; }
  let toastTimer = null;
  /** 应用内输入框：Electron 不支持 window.prompt（点了没反应，
      这正是「新建不了分组」的根因），分组/重命名统一走这里。
      回车/确定回调输入值，Esc/取消回调 null。 */
  function askText(title, defaultValue, onOk) {
    const old = document.getElementById('ask-dialog');
    if (old && old._askDone) old._askDone(null); else if (old) old.remove();
    const box = document.createElement('div');
    box.id = 'ask-dialog';
    box.className = 'ask-dialog';
    box.innerHTML = '<div class="ask-dialog-title">' + escapeHtml(title) +
      '</div><input type="text" id="ask-dialog-input">' +
      '<div class="ask-dialog-btns"><button class="btn btn-small" ' +
      'id="ask-dialog-cancel">取消</button>' +
      '<button class="btn btn-small btn-accent" id="ask-dialog-ok">确定</button></div>';
    document.body.appendChild(box);
    const input = box.querySelector('#ask-dialog-input');
    input.value = defaultValue || '';
    input.focus(); input.select();
    let finished = false;
    const done = (value) => { if (finished) return; finished = true; box.remove(); if (onOk) onOk(value); };
    box._askDone = done;
    box.querySelector('#ask-dialog-ok').addEventListener('click',
      () => done(input.value));
    box.querySelector('#ask-dialog-cancel').addEventListener('click',
      () => done(null));
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') done(input.value);
      else if (e.key === 'Escape') done(null);
    });
  }
  function showToast(msg) {
    const t = $('toast');
    if (!t) { setStatus(msg); return; }
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 2600);
  }

  /* ============================================================
     操作日志（v0.4.0）：每次切换/黑屏/主KV/播放暂停都记来源与结果，
     持久化最近 1000 条，文件菜单可查看/导出。记录绝不阻塞切换。
     ============================================================ */
  const LOG_KEY = 'stageplay-oplog-v1';
  let opLog = [];
  try {
    const rawLog = localStorage.getItem(LOG_KEY);
    if (rawLog) opLog = L.capLog(JSON.parse(rawLog), 1000);
  } catch (_e) { opLog = []; }
  function logOp(source, action, target, result) {
    try {
      opLog.push({
        t: new Date().toISOString(),
        source: source || '点击', action: action || '',
        target: target || '', result: result || '成功',
      });
      opLog = L.capLog(opLog, 1000);
      localStorage.setItem(LOG_KEY, JSON.stringify(opLog));
    } catch (_e) { /* 日志失败不影响播出 */ }
  }
  function logTimeText(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso || '';
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function renderOpLog() {
    const box = $('log-list');
    if (!box) return;
    if (!opLog.length) {
      box.innerHTML = '<div class="log-empty">暂无记录。切预案、关闭输出、播放暂停都会记在这里。</div>';
      return;
    }
    const rows = [...opLog].reverse().map((e) => {
      const fail = e.result && e.result !== '成功';
      return '<div class="log-row"><span>' + escapeHtml(logTimeText(e.t)) + '</span>' +
        '<span>' + escapeHtml(e.source) + '</span><span>' + escapeHtml(e.action) +
        '</span><span>' + escapeHtml(e.target) + '</span>' +
        '<span class="' + (fail ? 'log-fail' : 'log-ok') + '">' +
        escapeHtml(e.result) + '</span></div>';
    }).join('');
    box.innerHTML = '<div class="log-row head"><span>时间</span><span>来源</span>' +
      '<span>动作</span><span>目标</span><span>结果</span></div>' + rows;
  }
  function openOpLog() {
    renderOpLog();
    $('log-modal').classList.remove('hidden');
  }
  async function exportOpLog(kind) {
    const isCsv = kind === 'csv';
    const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const lines = opLog.map((e) => isCsv
      ? [logTimeText(e.t), e.source, e.action, e.target, e.result].map(esc).join(',')
      : logTimeText(e.t) + '  [' + e.source + '] ' + e.action +
        (e.target ? '「' + e.target + '」' : '') + ' — ' + e.result);
    const text = (isCsv ? '时间,来源,动作,目标,结果\n' : 'AdouPlay 操作日志\n') +
      lines.join('\n') + '\n';
    const name = '操作日志.' + (isCsv ? 'csv' : 'txt');
    if (api && api.saveTextFile) {
      const filePath = await api.saveTextFile({ text: text, defaultName: name });
      if (filePath) setStatus('操作日志已导出：' + filePath);
      return;
    }
    const blob = new Blob(['\ufeff' + text], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  /* ============================================================
     安全切换引擎（v0.4.0）：点预案/预编到输出/主KV/结束动作跳预案/
     快捷键/翻页笔/MIDI 全部走这一条通道（带来源标记）。
     先预加载新预案关键媒体首帧（约 1.5 秒超时），准备好再提交；
     关键素材缺失/加载失败则保持大屏原画面不动并报警；
     快速连点以最后一次为准，旧指令的预加载/转场直接作废。
     ============================================================ */
  const switchGate = L.createSwitchGate();
  let outputTransitionSeq = 0;
  let activeTransition = null; // {startedAt, durationMs, raf}
  function transitionDurationFor(scene) {
    if (state.settings.transitionType === 'cut') return 0;
    const v = scene && scene.fadeInMs != null ? scene.fadeInMs : state.takeFadeMs;
    return clampNum(v, 0, 5000, 500);
  }
  function currentTransitionGain() {
    if (!activeTransition) return 1;
    const p = Math.min(1,
      (performance.now() - activeTransition.startedAt) / activeTransition.durationMs);
    return L.fadeEnvelope(p).into;
  }
  function finishMonitorTransition() {
    if (!activeTransition) return;
    cancelAnimationFrame(activeTransition.raf);
    activeTransition = null;
    const oldStage = $('program-stage-old');
    oldStage.classList.add('hidden');
    oldStage.style.opacity = '0';
    oldProgramRenderer.pauseAll();
    if (programRenderer.setAudioGain) programRenderer.setAudioGain(1);
    if (previewRenderer.setAudioGain) previewRenderer.setAudioGain(1);
    const echo = typeof firstEchoRenderer === 'function' ? firstEchoRenderer() : null;
    if (echo && echo.setAudioGain) echo.setAudioGain(1);
  }
  function beginMonitorTransition(oldScene, durationMs) {
    finishMonitorTransition();
    if (!(durationMs > 0) || !oldScene) return;
    // 清单120：有回显/输出时不再为监视转场多解码一路旧画面，
    // 只做声音淡入（输出窗口自己的淡变不受影响）。
    if (echoActive()) {
      activeTransition = { startedAt: performance.now(), durationMs: durationMs, raf: 0 };
      const stepGain = () => {
        if (!activeTransition) return;
        const p = Math.min(1,
          (performance.now() - activeTransition.startedAt) / activeTransition.durationMs);
        const gain = L.fadeEnvelope(p).into;
        const echo = firstEchoRenderer();
        if (echo && echo.setAudioGain) echo.setAudioGain(gain);
        if (previewRenderer.setAudioGain) previewRenderer.setAudioGain(gain);
        if (p < 1) activeTransition.raf = requestAnimationFrame(stepGain);
        else finishMonitorTransition();
      };
      activeTransition.raf = requestAnimationFrame(stepGain);
      return;
    }
    const oldStage = $('program-stage-old');
    oldStage.classList.remove('hidden');
    oldStage.style.opacity = '1';
    fitMonitors();
    oldProgramRenderer.render(oldScene, state.canvas, {
      restartVideosOnSceneChange: false,
      blackout: false, blackoutMute: state.settings.blackoutMute,
      transportPaused: state.programPaused,
        independentAudioLayerIds: [...(state.independentMusicIds || [])],
      audioEnabled: !outputOwnsAudio() && !canvasOwnsAudio(),
      audioGain: currentTransitionGain(),
      audioGain: 1,
      volumeScale: (state.settings.outputVolume == null
        ? 80 : state.settings.outputVolume) / 100,
      editBadges: false,
    });
    if (programRenderer.setAudioGain) programRenderer.setAudioGain(0);
    activeTransition = {
      startedAt: performance.now(), durationMs: durationMs, raf: 0,
    };
    const step = () => {
      if (!activeTransition) return;
      const p = Math.min(1,
        (performance.now() - activeTransition.startedAt) / activeTransition.durationMs);
      const env = L.fadeEnvelope(p);
      oldStage.style.opacity = String(env.out);
      if (oldProgramRenderer.setAudioGain) oldProgramRenderer.setAudioGain(env.out);
      if (programRenderer.setAudioGain) programRenderer.setAudioGain(env.into);
      if (p < 1) activeTransition.raf = requestAnimationFrame(step);
      else finishMonitorTransition();
    };
    activeTransition.raf = requestAnimationFrame(step);
  }
  // 清单144 切预案预加载：缓存已备好的素材，播出中提前备下一个，
  // 鼠标停在预案格上也提前备；切换时并行等齐，不先黑一下。
  const preloadCache = new Map(); // src -> {ok, el, at}
  let preloadTimer = null;
  function preloadOneMedia(item) {
    if (item.type === 'pdf' || item.type === 'web') return Promise.resolve(true);
    const cached = preloadCache.get(item.src);
    if (cached && cached.ok) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return; settled = true;
        if (ok) {
          preloadCache.set(item.src, { ok: true, at: Date.now() });
          while (preloadCache.size > 24) {
            preloadCache.delete(preloadCache.keys().next().value);
          }
        }
        resolve(ok);
      };
      setTimeout(() => done(true), 1500); // 慢盘超时照常切换，不卡死
      if (item.type === 'image') {
        const img = new Image();
        img.onload = () => done(true);
        img.onerror = () => done(false);
        img.src = item.src;
        if (img.decode) img.decode().then(() => done(true)).catch(() => {});
        return;
      }
      const el = document.createElement(item.type === 'audio' ? 'audio' : 'video');
      el.preload = 'auto'; // 备好首帧，切过去立刻有画面
      el.muted = true;
      el.playsInline = true;
      el.addEventListener('canplay', () => done(true));
      el.addEventListener('loadeddata', () => done(true));
      el.addEventListener('error', () => done(false), true);
      el.src = item.src;
      el.load();
    });
  }
  async function preloadSceneMedia(scene) {
    const key = L.switchKeyMedia(scene);
    const results = await Promise.all(key.map(async (item) => {
      const media = state.media.find((m) => m.id === item.mediaId) ||
        state.media.find((m) => m.url === item.src);
      const displayName = media ? media.name : item.name;
      if (!item.src) return { ok: false, failedName: displayName };
      const p = media && media.path ? media.path
        : (L.fileUrlToPath ? L.fileUrlToPath(item.src) : null);
      if (p && state.missingPaths.has(p)) return { ok: false, failedName: displayName };
      const ok = await preloadOneMedia(item);
      return ok ? { ok: true } : { ok: false, failedName: displayName };
    }));
    return results.find((r) => !r.ok) || { ok: true };
  }
  function schedulePresetPreload(scene) {
    if (!scene || scene.id === state.programSceneId) return;
    clearTimeout(preloadTimer);
    preloadTimer = setTimeout(() => { preloadSceneMedia(scene); }, 180);
  }
  function scheduleNextPresetPreload() {
    const idx = state.scenes.findIndex((sc) => sc.id === state.programSceneId);
    const next = idx >= 0 ? state.scenes[idx + 1] : state.scenes[0];
    if (next) schedulePresetPreload(next);
  }
  /**
   * 统一切换入口。opts: {scene, loadPreviewFirst, source, action,
   * exitBlackout, forceExitBlackout, onCommit}
   * scene 缺省用当前画布（预编到输出）。返回 Promise<boolean> 是否已提交。
   */
  async function requestSwitch(opts) {
    const options = opts || {};
    const source = options.source || '点击';
    const action = options.action || '切预案';
    // v0.6.0 成品语义：播出指定预案一律照保存版原样（画布删光/改动
    // 都不带入）；无 scene 时才是预编到输出，推当前画布（明确动作）。
    const targetScene = options.scene || state.previewScene;
    const token = switchGate.begin();
    if (options.scene) state.pendingPresetId = options.scene.id;
    const pre = await preloadSceneMedia(targetScene);
    if (!switchGate.isCurrent(token)) {
      logOp(source, action, targetScene.name, '已被新指令取代，未切换');
      return false;
    }
    if (state.pendingPresetId === (options.scene && options.scene.id)) {
      state.pendingPresetId = null;
    }
    if (!pre.ok) {
      const msg = '素材「' + pre.failedName + '」找不到或加载失败，未切换，大屏保持原画面';
      showToast(msg);
      setStatus(msg + '。检查素材文件后重试，或在文件菜单批量重新链接。');
      logOp(source, action, targetScene.name, '失败：' + msg);
      return false;
    }
    const oldScene = L.clone(state.programSnapshot);
    if (options.scene && options.loadPreviewFirst !== false) {
      // 画布也载回保存版：点播放必须看见画面，未保存改动丢弃
      loadPreview(options.scene, { force: true, quiet: true, skipRealtime: true });
    }
    if (state.blackout && (options.forceExitBlackout ||
        (options.exitBlackout && state.settings.blackoutAutoExit !== false))) {
      state.blackout = false;
    }
    state.programSnapshot = L.clone(state.previewScene);
    state.programSceneId = state.previewSceneId;
    // 清单85：切预案恢复该预案单独音量
    if (state.previewScene.outputVolume != null) {
      state.settings.outputVolume = L.presetVolumeValue(
        state.previewScene, state.settings.outputVolume);
      syncV5Chrome();
    }
    // 清单78：默认自动播出，不用点「播出」——播放即打开输出窗口
    state.outputLive = true;
    state.presenting = true;
    state.primaryOutputArmed = true;
    state.closedOutputIds.clear();
    // 清单107：点预案播出就自动播放，不停在00:00黑画面——
    // 清掉之前的暂停标志，图层一律 playing（保存版预案本身不改）。
    state.programPaused = false;
    state.canvasPaused = false;
    [state.previewScene, state.programSnapshot].forEach((sc) => {
      (sc.layers || []).forEach((l) => { l.playing = true; });
    });
    // 清单68：播放预案倒计时/正计时自动开始（重播重置）
    if (state.blackout) {
      resetSceneTimers(state.programSnapshot);
      resetSceneTimers(state.previewScene);
    } else {
      startSceneTimers(state.programSnapshot, true);
      startSceneTimers(state.previewScene, true);
    }
    programRestartPending = true;
    const duration = state.blackout ? 0 : transitionDurationFor(state.previewScene);
    outputTransitionSeq += 1;
    state.lastTransition = { id: outputTransitionSeq, durationMs: duration };
    if (options.onCommit) options.onCommit();
    if (duration > 0) beginMonitorTransition(oldScene, duration);
    else finishMonitorTransition();
    renderMonitors();
    renderPresets();
    renderMainKV();
    syncOutputsToMain();
    pushProgram(true);
    touch({ realtime: false });
    logOp(source, action, state.previewScene.name, '成功');
    scheduleNextPresetPreload(); // 清单144 提前备下一个
    setStatus('已播出：预案「' + state.previewScene.name + '」正在输出。' +
      (state.blackout ? '（当前输出已关闭，点显示器图标打开输出）' : ''));
    return true;
  }

  /** 黑屏禁止编辑：只拦实时模式的输出相关编辑，预编后台编辑放行 */
  function blackoutEditBlocked() {
    if (state.blackout && state.settings.blackoutNoEdit && state.settings.realtime) {
      showToast('输出已关闭，已禁止编辑：先打开输出，或切到预编模式后台编辑');
      return true;
    }
    return false;
  }
  function allowMultiAudio() { return !!(state.settings && state.settings.allowMultiAudio); }
  function normalizeAudio(scene) {
    if (L.normalizeSceneAudio) L.normalizeSceneAudio(scene, allowMultiAudio());
  }
  // 计时运行时字段不算编辑修改（播放自动倒数不能把画布标成已修改）
  function stripTimerRuntime(layers) {
    return (layers || []).map((l) => {
      const c = Object.assign({}, l);
      delete c.id; delete c.cloneOf;
      delete c.countdownEndsAt; delete c.countdownRemainingSec;
      delete c.countupStartedAt; delete c.countupElapsedSec;
      return c;
    });
  }
  function isPreviewDirty() {
    const src = sourceScene();
    if (!src) return state.previewScene.layers.length > 0; // 空画布不算未保存
    const pv = state.previewScene;
    return src.name !== pv.name ||
      (src.shortcut || '') !== (pv.shortcut || '') ||
      src.layers.findIndex((l) => l.id === src.soundLayerId) !==
        pv.layers.findIndex((l) => l.id === pv.soundLayerId) ||
      (src.fadeInMs == null ? null : src.fadeInMs) !==
        (pv.fadeInMs == null ? null : pv.fadeInMs) ||
      (src.fadeOutMs == null ? null : src.fadeOutMs) !==
        (pv.fadeOutMs == null ? null : pv.fadeOutMs) ||
      (src.outputVolume == null ? null : src.outputVolume) !==
        (pv.outputVolume == null ? null : pv.outputVolume) ||
      (src.musicMode || 'single') !== (pv.musicMode || 'single') ||
      JSON.stringify(stripTimerRuntime(src.layers)) !==
        JSON.stringify(stripTimerRuntime(pv.layers));
  }

  function projectData() {
    // 缩略图只存预案本体一份；画布/节目副本不重复存，省工程体积
    const previewCopy = Object.assign({}, state.previewScene);
    delete previewCopy.thumbnail;
    delete previewCopy.pendingDefaultName;
    const programCopy = Object.assign({}, state.programSnapshot);
    delete programCopy.thumbnail;
    delete programCopy.pendingDefaultName;
    return {
      app: 'AdouPlay', version: 3, projectName: state.projectName,
      canvas: state.canvas, media: state.media, mediaGroups: state.mediaGroups,
      scenes: state.scenes, presetGroups: state.presetGroups,
      previewScene: previewCopy, previewSceneId: state.previewSceneId,
      programSceneId: state.programSceneId, programSnapshot: programCopy,
      mainKVSlots: state.mainKVSlots, cues: state.cues, screens: state.screens,
      displayPorts: state.displayPorts,
      takeFadeMs: state.takeFadeMs, fadeOutMs: state.fadeOutMs, settings: state.settings,
    };
  }
  function projectJson() { return JSON.stringify(projectData(), null, 2); }
  /* v0.20.3 关软件提示保存：以工程内容指纹判未保存（播放状态/
     计时运行时不算修改；保存/打开/新建后更新基准）。 */
  let savedFingerprint = null;
  function projectFingerprint() {
    const d = projectData();
    const stripScene = (sc) => {
      if (!sc) return sc;
      const c = Object.assign({}, sc);
      delete c.thumbnail; delete c.pendingDefaultName;
      c.layers = stripTimerRuntime(sc.layers).map((l) => {
        const x = Object.assign({}, l); delete x.playing; return x;
      });
      return c;
    };
    return JSON.stringify({
      projectName: d.projectName, canvas: d.canvas, media: d.media,
      scenes: (d.scenes || []).map(stripScene),
      presetGroups: d.presetGroups,
      previewScene: stripScene(d.previewScene),
      previewSceneId: d.previewSceneId,
      screens: d.screens, displayPorts: d.displayPorts,
    });
  }
  function markProjectSaved() { savedFingerprint = projectFingerprint(); }
  function projectDirty() {
    if (savedFingerprint == null) return false;
    return projectFingerprint() !== savedFingerprint;
  }

  /* ---------------- 自动保存 + 撤销/重做 ---------------- */
  let saveTimer = null;
  let screenManagerOpen = false; // 屏幕管理事务中：未应用的修改不进存档/历史
  let lastBackupAt = 0;
  function autosave() {
    if (screenManagerOpen) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const text = JSON.stringify(projectData());
      persistSettings();
      try { localStorage.setItem(STORAGE_KEY_V2, text); }
      catch (_e) { /* 存储满时忽略 */ }
      // 工程自动备份：最多每 30 秒一份，轮转保留最近 5 份（主进程执行）。
      // 备份失败绝不打扰播出；没有桌面版 API（浏览器预览）时跳过。
      const now = Date.now();
      // v0.9.0 清单64：空工程（启动空白/刚新建）不写自动备份，
      // 免得把之前编辑好的工程备份轮转掉、找不回来。
      const hasContent = state.scenes.length > 0 || state.media.length > 0;
      if (hasContent && api && api.backupProject && now - lastBackupAt > 30000) {
        lastBackupAt = now;
        Promise.resolve(api.backupProject(text)).catch(() => {});
      }
    }, 300);
  }

  function localHistory(limit) {
    const stack = [];
    let index = -1;
    return {
      push(snap) {
        if (stack[index] === snap) return;
        stack.length = index + 1;
        stack.push(snap);
        if (stack.length > limit) stack.shift();
        index = stack.length - 1;
      },
      undo() { if (index <= 0) return null; index -= 1; return stack[index]; },
      redo() { if (index >= stack.length - 1) return null; index += 1; return stack[index]; },
      canUndo() { return index > 0; },
      canRedo() { return index < stack.length - 1; },
    };
  }
  let history = null;
  let historyTimer = null;
  let suppressHistory = false;
  function historyCan(which) {
    if (!history) return false;
    const v = history[which];
    return typeof v === 'function' ? !!v.call(history) : !!v;
  }
  function updateUndoButtons() { /* 清单76：顶栏撤销/重做图标已删，快捷键/菜单保留 */ }
  function pushHistoryNow() {
    if (!history || suppressHistory) return;
    history.push(JSON.stringify(projectData()));
    updateUndoButtons();
  }
  function scheduleHistory() {
    if (suppressHistory || screenManagerOpen) return;
    clearTimeout(historyTimer);
    historyTimer = setTimeout(pushHistoryNow, 600);
  }
  function flushHistory() {
    if (historyTimer) { clearTimeout(historyTimer); historyTimer = null; pushHistoryNow(); }
  }
  function resetHistory() {
    history = L.createHistory ? L.createHistory(80) : localHistory(80);
    clearTimeout(historyTimer); historyTimer = null;
    pushHistoryNow();
  }
  function restoreHistorySnapshot(snap) {
    if (snap == null) return false;
    let data = snap;
    if (typeof snap === 'string') {
      try { data = JSON.parse(snap); } catch (_e) { return false; }
    }
    suppressHistory = true;
    try {
      applyProjectData(data, { keepCue: true });
    } finally {
      suppressHistory = false;
    }
    updateUndoButtons();
    return true;
  }
  function undo() {
    flushHistory();
    if (history && restoreHistorySnapshot(
      history.undo(JSON.stringify(projectData())))) setStatus('已撤销。');
  }
  function redo() {
    flushHistory();
    if (history && restoreHistorySnapshot(
      history.redo(JSON.stringify(projectData())))) setStatus('已重做。');
  }

  /* 把一份工程数据装进 state 并全量刷新（打开工程 / 撤销恢复共用） */
  function applyProjectData(data, opts) {
    const options = opts || {};
    const p = normalizeToProject(data);
    // 清单128/129 播放芯是软件设置不是工程内容：打开旧工程不把
    // 默认 mpv 打回原芯/纹理芯，避免切工程就黑屏。
    if (state.settings) {
      p.settings.playbackCore = L.normalizePlaybackCore(state.settings.playbackCore);
      p.settings.playbackCoreDefaultV2 = state.settings.playbackCoreDefaultV2;
    }
    ['projectName', 'canvas', 'media', 'mediaGroups', 'scenes', 'presetGroups', 'previewScene',
      'previewSceneId', 'programSceneId', 'programSnapshot', 'mainKVSlots',
      'cues', 'screens', 'displayPorts', 'takeFadeMs', 'fadeOutMs', 'settings'].forEach((k) => { state[k] = p[k]; });
    state.selectedPresetId = state.previewSceneId;
    state.webInteractLayerId = null; // 清单150 换工程退出网页操作
    if (!previewScene().layers.some((l) => l.id === state.selectedLayerId)) {
      state.selectedLayerId = null;
    }
    if (!options.keepCue) { state.cueIndex = -1; state.cueElapsed = 0; }
    // v0.9.0 清单64 根因之一：打开工程后活动分组停在第一个分组，
    // 预案若在别的分组，预案区看起来全空（像预案全没了）。
    // 打开时切到当前预案/第一个预案所在的分组。
    const focusScene = state.scenes.find((s) => s.id === state.previewSceneId) ||
      state.scenes[0];
    if (focusScene && state.presetGroups.some((g) => g.id === focusScene.groupId)) {
      state.activePresetGroupId = focusScene.groupId;
    } else if (!state.presetGroups.some((g) => g.id === state.activePresetGroupId)) {
      state.activePresetGroupId = state.presetGroups[0].id;
    }
    state.cueIndex = Math.min(state.cueIndex, state.cues.length - 1);
    // 清单79：工程有编排以工程为准；没配屏幕的工程打开也自动配好可播
    if (state.displays && state.displays.length) autoSetupDisplay('project');
    // 清单123 打开工程节目从头播，主时钟重新打点（旧时钟会把
    // 新视频 seek 到旧时刻，画布/输出又不同步）
    stampSyncClock(0);
    syncTopControls();
    renderAll();
    syncOutputsToMain();
    autosave();
    if (!options.keepCue) markProjectSaved();
    checkMissingFiles();
    backfillThumbnails(); // 旧预案没缩略图的打开后补抓
  }

  /* 任何工程修改后调用：自动保存 + 历史快照（防抖）+ 实时模式同步节目。
     opts.realtime=false 表示改动与预览画面无关（素材/屏幕/预案结构等）。 */
  function touch(opts) {
    const options = opts || {};
    normalizeAudio(state.previewScene);
    autosave();
    if (options.history !== false) scheduleHistory();
    if (options.realtime !== false && state.settings.realtime) syncRealtimeProgram();
    updateDirtyUI();
    updatePerf();
  }
  let programRestartPending = false;
  let previewRestartPending = false; // 载入预案时画布视频/音乐从头重播
  function syncRealtimeProgram(force) {
    // 清单81（Zhang 定版）：实时模式画布所见即输出所见，编辑直达输出；
    // 已保存预案仍是成品，画布改动不写回预案，播出照保存版、改预案
    // 点更新预案才写入。预编模式才后台编辑不影响播出（清单82）。
    // force=true 供预编到输出/切回实时等明确推送动作使用。
    if (!force && !state.settings.realtime) {
      renderMonitors();
      return;
    }
    const sameScene = state.programSceneId &&
      state.programSceneId === state.previewSceneId;
    const oldTimers = {};
    if (sameScene && state.programSnapshot) {
      sceneTimerLayers(state.programSnapshot).forEach((l) => {
        oldTimers[l.id] = {
          countdownEndsAt: l.countdownEndsAt,
          countdownRemainingSec: l.countdownRemainingSec,
          countupStartedAt: l.countupStartedAt,
          countupElapsedSec: l.countupElapsedSec,
        };
      });
    }
    state.programSnapshot = L.clone(state.previewScene);
    delete state.programSnapshot.pendingDefaultName;
    state.programSceneId = state.previewSceneId;
    if (sameScene) {
      // 同预案编辑同步：计时不重置，继续走
      sceneTimerLayers(state.programSnapshot).forEach((l) => {
        if (oldTimers[l.id]) Object.assign(l, oldTimers[l.id]);
      });
    } else if (!state.programPaused && !state.blackout) {
      startSceneTimers(state.programSnapshot, true);
      startSceneTimers(state.previewScene, true);
    }
    if (state.previewScene.outputVolume != null) {
      state.settings.outputVolume = L.presetVolumeValue(
        state.previewScene, state.settings.outputVolume);
    }
    renderMonitors();
    syncOutputsToMain();
    pushProgram(false);
  }
  function writebackPreview(silent) {
    const src = sourceScene();
    if (!src) return false;
    const groupId = src.groupId;
    const isMainKV = src.isMainKV;
    const copy = L.clone(state.previewScene);
    copy.id = src.id;
    copy.groupId = groupId;
    copy.isMainKV = isMainKV;
    if (!L.isValidThumbnail(copy.thumbnail) &&
        L.isValidThumbnail(src.thumbnail)) {
      copy.thumbnail = src.thumbnail; // 自动回写不许抹掉已有缩略图
    }
    state.scenes[state.scenes.indexOf(src)] = copy;
    updateDirtyUI();
    if (!silent) renderPresets();
    return true;
  }
  /* ---------------- 预案缩略图（v0.4.0） ----------------
     根因回顾：旧版格子只用 DOM 拼图层占位，视频图层只渲染文件名
     文字，所以真机上看到的只有标题字。现在保存/更新预案时把画布
     合成画面抓成图片存进预案（scene.thumbnail，随工程持久化），
     格子直接显示这张画面；旧预案没图的打开/播放后自动补抓。 */
  function thumbWidgetText(layer) {
    if (layer.widgetKind === 'subtitle') return layer.text || '';
    if (layer.widgetKind === 'clock') {
      return new Date().toLocaleTimeString('zh-CN', { hour12: false });
    }
    if (layer.widgetKind === 'countdown') {
      return L.formatDuration(L.countdownRemaining(layer, Date.now()));
    }
    if (layer.widgetKind === 'countup') {
      return L.formatDuration(L.countupElapsed(layer, Date.now()));
    }
    return WIDGET_LABEL[layer.widgetKind] || '';
  }
  function drawThumbMedia(ctx, layer, media, sx, sy) {
    // 按 fit（cover/contain/fill）把媒体画进图层矩形（画布坐标已缩放）
    const mw = media.videoWidth || media.naturalWidth || 0;
    const mh = media.videoHeight || media.naturalHeight || 0;
    if (!mw || !mh) return false;
    const dx = layer.x * sx, dy = layer.y * sy;
    const dw = layer.width * sx, dh = layer.height * sy;
    let sw = mw, sh = mh, ox = 0, oy = 0, tw = dw, th = dh, tx = dx, ty = dy;
    if (layer.fit === 'cover') {
      const scale = Math.max(dw / mw, dh / mh);
      sw = dw / scale; sh = dh / scale;
      ox = (mw - sw) / 2; oy = (mh - sh) / 2;
    } else if (layer.fit === 'contain') {
      const scale = Math.min(dw / mw, dh / mh);
      tw = mw * scale; th = mh * scale;
      tx = dx + (dw - tw) / 2; ty = dy + (dh - th) / 2;
    }
    // 清单119 缩略图同裁切：框内裁、等比铺满
    const box = L.cropBox ? L.cropBox(layer) : { widthPct: 100, heightPct: 100, marginLeftPct: 0, marginTopPct: 0 };
    if (box.widthPct !== 100 || box.heightPct !== 100) {
      ctx.save();
      ctx.beginPath(); ctx.rect(dx, dy, dw, dh); ctx.clip();
      const cw = dw * box.widthPct / 100, ch = dh * box.heightPct / 100;
      const cx = dx + dw * box.marginLeftPct / 100;
      const cy = dy + dh * box.marginTopPct / 100;
      // fit 计算在子盒坐标里重做
      let s2w = mw, s2h = mh, o2x = 0, o2y = 0, t2w = cw, t2h = ch, t2x = cx, t2y = cy;
      if (layer.fit === 'cover') {
        const sc = Math.max(cw / mw, ch / mh);
        s2w = cw / sc; s2h = ch / sc; o2x = (mw - s2w) / 2; o2y = (mh - s2h) / 2;
      } else if (layer.fit === 'contain') {
        const sc = Math.min(cw / mw, ch / mh);
        t2w = mw * sc; t2h = mh * sc; t2x = cx + (cw - t2w) / 2; t2y = cy + (ch - t2h) / 2;
      }
      ctx.drawImage(media, o2x, o2y, s2w, s2h, t2x, t2y, t2w, t2h);
      ctx.restore();
      return true;
    }
    ctx.drawImage(media, ox, oy, sw, sh, tx, ty, tw, th);
    return true;
  }
  function drawThumbLayer(ctx, layer, sx, sy, mediaEl) {
    if (!layer.visible && layer.type !== 'audio') return;
    ctx.save();
    ctx.globalAlpha = layer.opacity == null ? 1 : layer.opacity;
    if (layer.rotation) {
      const cx = (layer.x + layer.width / 2) * sx;
      const cy = (layer.y + layer.height / 2) * sy;
      ctx.translate(cx, cy);
      ctx.rotate(layer.rotation * Math.PI / 180);
      ctx.translate(-cx, -cy);
    }
    const dx = layer.x * sx, dy = layer.y * sy;
    const dw = layer.width * sx, dh = layer.height * sy;
    try {
      if (layer.type === 'color') {
        if (layer.color2) {
          const g = ctx.createLinearGradient(dx, dy, dx + dw, dy + dh);
          g.addColorStop(0, layer.color || '#333');
          g.addColorStop(1, layer.color2);
          ctx.fillStyle = g;
        } else {
          ctx.fillStyle = layer.color || '#333';
        }
        ctx.fillRect(dx, dy, dw, dh);
      } else if (layer.type === 'text' || layer.type === 'widget') {
        const text = layer.type === 'widget' ? thumbWidgetText(layer) : (layer.text || '');
        if (text) {
          const fontPx = Math.max(6, (layer.fontSize || 96) * sy);
          ctx.font = (layer.fontWeight || '700') + ' ' + fontPx +
            'px "Microsoft YaHei", sans-serif';
          ctx.fillStyle = layer.fontColor || '#ffffff';
          ctx.textAlign = layer.align === 'left' ? 'left'
            : layer.align === 'right' ? 'right' : 'center';
          ctx.textBaseline = 'middle';
          const tx = layer.align === 'left' ? dx + 4
            : layer.align === 'right' ? dx + dw - 4 : dx + dw / 2;
          // 简单折行：按宽度切分，保证标题在缩略图里看得见
          const lines = [];
          let line = '';
          for (const ch of String(text)) {
            if (ctx.measureText(line + ch).width > dw - 8 && line) {
              lines.push(line); line = ch;
            } else line += ch;
          }
          if (line) lines.push(line);
          const shown = lines.slice(0, 4);
          shown.forEach((ln, i) => {
            ctx.fillText(ln, tx,
              dy + dh / 2 + (i - (shown.length - 1) / 2) * fontPx * 1.15, dw - 4);
          });
        }
      } else if (layer.type === 'audio') {
        // 音乐不上大屏：缩略图只在图层位置画一个小标记，不冒充画面
        ctx.fillStyle = 'rgba(240,140,26,0.85)';
        ctx.font = '700 ' + Math.max(8, 28 * sy) + 'px sans-serif';
        ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        ctx.fillText('♪', dx + 3, dy + 2);
      } else if (mediaEl) {
        drawThumbMedia(ctx, layer, mediaEl, sx, sy);
      } else if (layer.type === 'web') {
        ctx.fillStyle = '#20242c'; ctx.fillRect(dx, dy, dw, dh);
        ctx.fillStyle = '#fff';
        ctx.font = '700 ' + Math.max(8, 36 * sy) + 'px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('网页', dx + dw / 2, dy + dh / 2);
      } else if (layer.type === 'pdf') {
        ctx.fillStyle = '#2a2f3a'; ctx.fillRect(dx, dy, dw, dh);
        ctx.fillStyle = '#fff';
        ctx.font = '700 ' + Math.max(8, 40 * sy) + 'px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('PDF', dx + dw / 2, dy + dh / 2);
      }
    } catch (_e) { /* 单层抓取失败不影响整张缩略图 */ }
    ctx.restore();
  }
  function thumbCanvas() {
    const size = L.thumbnailSize(state.canvas, 320);
    const c = document.createElement('canvas');
    c.width = size.width; c.height = size.height;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, c.width, c.height);
    return { canvas: c, ctx: ctx,
      sx: c.width / state.canvas.width, sy: c.height / state.canvas.height };
  }
  function mediaElementIn(renderer, layer) {
    const el = renderer && renderer.elementFor ? renderer.elementFor(layer.id) : null;
    if (!el) return null;
    if (el.tagName === 'VIDEO' || el.tagName === 'IMG') return el;
    if (!el.querySelector) return null;
    // 清单125 共享帧图层视频已停解码，缩略图用共享帧小图
    const shared = el.querySelector('.shared-frame-img');
    if (shared && shared.style.display !== 'none' &&
        shared.complete && shared.naturalWidth > 0) return shared;
    return el.querySelector('video,img');
  }
  /** 同步抓当前画布画面（保存/更新预案时用，元素都在 DOM 里） */
  function captureCanvasThumbnail() {
    if (!state.previewScene.layers.length) return '';
    const t = thumbCanvas();
    state.previewScene.layers.forEach((layer) => {
      let media = null;
      if (layer.type === 'video' || layer.type === 'image' ||
          layer.type === 'playlist') {
        media = mediaElementIn(previewRenderer, layer);
        if (media && media.tagName === 'VIDEO' && media.readyState < 2) {
          media = mediaElementIn(programMediaRenderer(), layer) || media;
        }
        if (media && media.tagName === 'IMG' && !media.complete) media = null;
      }
      drawThumbLayer(t.ctx, layer, t.sx, t.sy, media);
    });
    try { return t.canvas.toDataURL('image/jpeg', 0.72); }
    catch (_e) { return ''; }
  }
  function loadThumbMedia(layer) {
    return new Promise((resolve) => {
      const src = layer.type === 'playlist'
        ? ((layer.items && layer.items[0] && layer.items[0].src) || '')
        : layer.src;
      if (!src) { resolve(null); return; }
      const isVideo = layer.type === 'video' ||
        (layer.type === 'playlist' && /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(src));
      const timer = setTimeout(() => resolve(null), 2500);
      const done = (el) => { clearTimeout(timer); resolve(el); };
      if (isVideo) {
        const v = document.createElement('video');
        v.muted = true; v.preload = 'auto'; v.src = src;
        v.addEventListener('loadeddata', () => {
          const target = Math.min(
            Math.max(0.1, (layer.trimIn || 0) + 0.1),
            Math.max(0.1, (v.duration || 1) - 0.05));
          const onSeek = () => done(v);
          v.addEventListener('seeked', onSeek, { once: true });
          try { v.currentTime = target; } catch (_e) { done(v); }
          setTimeout(() => done(v), 1200);
        }, { once: true });
        v.addEventListener('error', () => done(null), { once: true });
      } else {
        const img = new Image();
        img.onload = () => done(img);
        img.onerror = () => done(null);
        img.src = src;
      }
    });
  }
  /** 异步抓任意预案画面（旧预案补抓用，逐层加载媒体） */
  async function captureSceneThumbnail(scene) {
    if (!scene || !scene.layers.length) return '';
    const t = thumbCanvas();
    for (const layer of scene.layers) {
      let media = null;
      if (layer.type === 'video' || layer.type === 'image' ||
          layer.type === 'playlist') {
        // 正在播/正在编辑的预案优先用现成元素（真当前帧）
        if (scene.id === state.previewSceneId) {
          media = mediaElementIn(previewRenderer, layer);
        }
        if (!media && scene.id === state.programSceneId) {
          media = mediaElementIn(programMediaRenderer(), layer);
        }
        if (media && media.tagName === 'VIDEO' && media.readyState < 2) media = null;
        if (media && media.tagName === 'IMG' && !media.complete) media = null;
        if (!media) media = await loadThumbMedia(layer);
      }
      drawThumbLayer(t.ctx, layer, t.sx, t.sy, media);
    }
    try { return t.canvas.toDataURL('image/jpeg', 0.72); }
    catch (_e) { return ''; }
  }
  let thumbBackfillRunning = false;
  /** 旧预案没缩略图的逐个补抓（打开工程/启动后），不阻塞操作 */
  function backfillThumbnails() {
    if (thumbBackfillRunning) return;
    const missing = state.scenes.filter((sc) =>
      sc.layers.length && !L.isValidThumbnail(sc.thumbnail));
    if (!missing.length) return;
    thumbBackfillRunning = true;
    (async () => {
      for (const scene of missing) {
        if (!state.scenes.includes(scene)) continue;
        const thumb = await captureSceneThumbnail(scene);
        if (thumb && L.isValidThumbnail(thumb)) {
          scene.thumbnail = thumb;
          renderPresets();
        }
      }
      thumbBackfillRunning = false;
      autosave();
    })().catch(() => { thumbBackfillRunning = false; });
  }
  /** 播放/载入后若该预案没缩略图，顺手补一张当前画面 */
  function ensureThumbnailSoon(scene) {
    if (!scene || !scene.layers.length || L.isValidThumbnail(scene.thumbnail)) return;
    setTimeout(() => {
      captureSceneThumbnail(scene).then((thumb) => {
        if (thumb && L.isValidThumbnail(thumb) &&
            state.scenes.includes(scene)) {
          scene.thumbnail = thumb;
          renderPresets();
          autosave();
        }
      }).catch(() => {});
    }, 600);
  }

  /** 清单74：拖素材进来保存预案默认名=素材原文件名（去扩展名）。
      拖入/替换主素材时记 pendingDefaultName（画布名还是旧预案名也生效），
      用户手动改名后清除，绝不覆盖用户改的名字。 */
  function applyPendingPresetName() {
    const pending = state.previewScene.pendingDefaultName;
    if (pending && !state.previewScene.nameEdited) {
      state.previewScene.name = pending;
    } else {
      L.applyDefaultPresetName(state.previewScene, state.media);
    }
    delete state.previewScene.pendingDefaultName;
  }
  function notePendingDefaultName(media) {
    if (!media || media.type === 'audio') return;
    const def = L.stripExtension(media.name || '');
    if (def) {
      state.previewScene.pendingDefaultName = def;
      state.previewScene.nameEdited = false;
    }
  }
  /** 保存预案：把当前画布（图层/名称/快捷键/淡入淡出/主声音）保存回
      当前选中的预案槽位。预编模式下只写预案数据，不动正在播出的输出。 */
  function savePreset() {
    if (!sourceScene()) applyPendingPresetName();
    const thumb = captureCanvasThumbnail();
    if (thumb) state.previewScene.thumbnail = thumb;
    if (state.previewScene.fadeInMs == null) state.previewScene.fadeInMs = state.takeFadeMs;
    if (state.previewScene.fadeOutMs == null) state.previewScene.fadeOutMs = state.fadeOutMs == null ? state.takeFadeMs : state.fadeOutMs;
    if (state.previewScene.outputVolume == null) {
      state.previewScene.outputVolume = state.settings.outputVolume;
    }
    normalizeAudio(state.previewScene);
    if (!sourceScene()) return saveCanvasToSlot(); // 没选中预案：存到下一个空位
    if (!writebackPreview(false)) return false;
    renderPresets();
    renderMainKV();
    updateDirtyUI();
    autosave();
    const msg = '预案「' + state.previewScene.name + '」已保存';
    setStatus(msg + (state.settings.realtime ? '。' : '（输出画面未受影响）。'));
    showToast('💾 ' + msg);
    return true;
  }
  /** ＋保存预案格子/空位/Ctrl+M：把当前画布存进下一个空位，后面自动多一个＋格子。
      只写预案数据，不动正在播出的输出（预编/实时都一样）。 */
  function saveCanvasToSlot() {
    applyPendingPresetName();
    const thumb = captureCanvasThumbnail();
    if (thumb) state.previewScene.thumbnail = thumb;
    if (state.previewScene.fadeInMs == null) state.previewScene.fadeInMs = state.takeFadeMs;
    if (state.previewScene.fadeOutMs == null) state.previewScene.fadeOutMs = state.fadeOutMs == null ? state.takeFadeMs : state.fadeOutMs;
    if (state.previewScene.outputVolume == null) {
      state.previewScene.outputVolume = state.settings.outputVolume;
    }
    normalizeAudio(state.previewScene);
    const saved = ensureSceneDefaults(
      L.saveCanvasAsPreset(state.scenes, state.previewScene));
    saved.groupId = state.activePresetGroupId;
    // 新预案不抢旧预案快捷键（logic 已清空 copy.shortcut），互不冲突
    state.previewSceneId = saved.id;
    state.previewScene.id = saved.id;
    saved.layers.forEach((l, i) => { if (state.previewScene.layers[i]) state.previewScene.layers[i].id = l.id; });
    state.previewScene.soundLayerId = saved.soundLayerId;
    state.previewScene.name = saved.name;
    state.previewScene.shortcut = '';
    renderPresets();
    renderMainKV();
    updateDirtyUI();
    autosave();
    showToast('💾 预案「' + saved.name + '」已保存');
    setStatus('预案「' + saved.name + '」已保存到空位。继续编辑画布，再点＋保存预案存下一个。');
    return true;
  }
  /** 右键更新预案：用当前画布覆盖该预案，不播出、不切换。 */
  function updatePreset(scene) {
    if (scene.id !== state.previewSceneId &&
        !window.confirm('用当前画布覆盖预案「' + scene.name + '」？')) return;
    if (!state.previewScene.layers.length && scene.layers.length &&
        !window.confirm('当前画布是空的，覆盖后预案「' + scene.name + '」会变空。继续吗？')) return;
    const thumb = captureCanvasThumbnail();
    if (thumb) state.previewScene.thumbnail = thumb;
    if (state.previewScene.fadeInMs == null) state.previewScene.fadeInMs = state.takeFadeMs;
    if (state.previewScene.fadeOutMs == null) state.previewScene.fadeOutMs = state.fadeOutMs == null ? state.takeFadeMs : state.fadeOutMs;
    normalizeAudio(state.previewScene);
    const updated = L.updatePresetFromCanvas(state.scenes, scene.id, state.previewScene);
    if (!updated) return;
    ensureSceneDefaults(updated);
    if (scene.id === state.previewSceneId) {
      state.previewScene.name = updated.name;
      updated.layers.forEach((l, i) => { if (state.previewScene.layers[i]) state.previewScene.layers[i].id = l.id; });
      state.previewScene.soundLayerId = updated.soundLayerId;
    }
    renderPresets();
    renderMainKV();
    updateDirtyUI();
    autosave();
    showToast('💾 预案「' + updated.name + '」已更新');
    setStatus('预案「' + updated.name + '」已用当前画布更新（未播出、输出未受影响）。');
  }
  function updateDirtyUI() {
    const dirty = isPreviewDirty();
    $('preview-dirty').classList.toggle('hidden', !dirty);
    document.querySelectorAll('.btn-save-preset').forEach((b) => {
      b.classList.toggle('has-unsaved', dirty);
      b.title = dirty
        ? '有未保存的修改：点此保存预案 (Ctrl+Shift+S)'
        : '保存预案：把当前画布保存回选中的预案槽位 (Ctrl+Shift+S)';
    });
    document.querySelectorAll('.preset-card').forEach((card) => {
      const badge = card.querySelector('.tag-dirty');
      if (badge) {
        badge.classList.toggle('hidden',
          !(dirty && card.dataset.sceneId === state.previewSceneId));
      }
    });
  }

  /* ---------------- 监视器缩放与选中框 ---------------- */
  function fitMonitor(monitorEl, stageEl) {
    const w = monitorEl.clientWidth, h = monitorEl.clientHeight;
    if (!w || !h) return 1;
    const rs = parseFloat(stageEl.dataset.renderScale) || 1;
    stageEl.style.width = state.canvas.width * rs + 'px';
    stageEl.style.height = state.canvas.height * rs + 'px';
    // v0.7.0：输出回显由 renderEcho 按实际布局/显示器切片显示，
    // 这里的全画布 stage 只在没有屏幕时作为回显。
    const fit = Math.min(w / state.canvas.width, h / state.canvas.height);
    let scale = fit;
    let ox = (w - state.canvas.width * scale) / 2;
    let oy = (h - state.canvas.height * scale) / 2;
    if (monitorEl.id === 'preview-monitor') {
      // 清单116：画布不自适应——手动缩放的绝对比例，拖模块大小
      // 只改变可见范围，画布大小不变、实时跟随。首次打开适应一次。
      if (!(state.canvasScale > 0)) state.canvasScale = fit;
      scale = state.canvasScale;
      state.canvasZoom = scale / fit;
      ox = state.canvasPanX; oy = state.canvasPanY; // 左上角锚点+手形平移
    }
    stageEl.style.transform =
      'translate(' + ox + 'px,' + oy + 'px) scale(' + (scale / rs) + ')';
    return scale;
  }

  /* ---- v0.7.0 输出回显：按实际布局形状显示 ----
     全画布视图 = 虚拟布局（每块屏按形状/位置/旋转裁切画面，菱形屏
     就是菱形）；显示器视图 = 该口映射切片（与输出窗口同一套切片）。
     画面完整不偏移、无黑条不切边；没有屏幕时退回全画布 stage。 */
  let echoViews = new Map();
  let echoSignature = '';
  function echoActive() {
    return !!(state.screens.length && state.programSnapshot);
  }
  function destroyEchoViews() {
    echoViews.forEach((view) => {
      if (view.renderer.destroy) view.renderer.destroy();
      view.wrap.remove();
    });
    echoViews = new Map();
    echoSignature = '';
  }
  function ensureEchoViews() {
    const box = $('program-echo');
    if (!box) return false;
    const active = echoActive();
    box.classList.toggle('hidden', !active);
    $('program-stage').style.visibility = active ? 'hidden' : '';
    if (!active) { destroyEchoViews(); return false; }
    const sig = JSON.stringify({
      view: state.monitorView,
      canvas: state.canvas,
      scene: state.programSnapshot.id,
      screens: state.screens.map((sc) => [sc.id, sc.loadRect,
        sc.layoutRect, sc.rotation]),
      ports: state.displayPorts.map((pt) => [pt.id, pt.x, pt.y,
        pt.width, pt.height]),
    });
    if (sig === echoSignature && echoViews.size) return true;
    destroyEchoViews();
    echoSignature = sig;
    let items = [];
    if (state.monitorView && state.monitorView !== 'all') {
      const port = state.displayPorts.find((pt) =>
        pt.id === state.monitorView);
      if (port) {
        items = L.slicesForPort(state.screens, port,
          { width: port.width, height: port.height }, state.canvas)
          .map((sl) => ({ screen: sl.screen, slice: sl, port: port }));
      }
    } else {
      // 清单122：回显只显示已映射到显示器的屏幕（显示给回显），
      // 未映射屏不撑包围盒，已映射画面不偏不留黑边。
      items = L.mappedScreens(state.screens, state.displayPorts)
        .map((sc) => ({ screen: sc }));
    }
    items.forEach((item, i) => {
      const wrap = document.createElement('div');
      wrap.className = 'echo-screen';
      wrap.dataset.screenId = item.screen.id;
      wrap.dataset.layoutRect = JSON.stringify(item.screen.layoutRect);
      const clip = document.createElement('div');
      clip.className = 'echo-clip';
      clip.style.cssText = 'position:absolute;overflow:hidden;background:transparent'; // 清单104/109 回显按舞台框、只给框不黑底
      const stage = document.createElement('div');
      stage.className = 'echo-stage';
      clip.appendChild(stage);
      wrap.appendChild(clip);
      // 输出回显不显示「屏幕 1」标签（Zhang 2026-12-26）
      box.appendChild(wrap);
      echoViews.set(item.screen.id + ':' + i, {
        wrap: wrap, clip: clip, stage: stage,
        renderer: window.StageRender.createRenderer(stage),
        screenId: item.screen.id, slice: item.slice || null,
        portId: item.port ? item.port.id : null,
      });
    });
    return true;
  }
  function layoutEcho() {
    if (!ensureEchoViews()) return;
    const monitor = $('program-monitor');
    const w = monitor.clientWidth;
    const h = monitor.clientHeight;
    if (!w || !h) return;
    let bounds;
    if (state.monitorView && state.monitorView !== 'all') {
      const port = state.displayPorts.find((pt) =>
        pt.id === state.monitorView);
      bounds = port ? L.portRect(port) : L.layoutBounds(state.screens);
    } else {
      bounds = L.layoutBounds(
        L.mappedScreens(state.screens, state.displayPorts));
    }
    if (!bounds) return;
    const scale = Math.min(w / bounds.width, h / bounds.height);
    const ox = (w - bounds.width * scale) / 2;
    const oy = (h - bounds.height * scale) / 2;
    echoViews.forEach((view) => {
      const screen = state.screens.find((sc) => sc.id === view.screenId);
      if (!screen) return;
      if (view.slice) {
        const dest = view.slice.dest;
        view.wrap.style.left = (ox + dest.x * scale) + 'px';
        view.wrap.style.top = (oy + dest.y * scale) + 'px';
        view.wrap.style.width = (dest.width * scale) + 'px';
        view.wrap.style.height = (dest.height * scale) + 'px';
        view.clip.style.left = '0px';
        view.clip.style.top = '0px';
        view.clip.style.width = (dest.width * scale) + 'px';
        view.clip.style.height = (dest.height * scale) + 'px';
        view.clip.style.transform = '';
        const ers = view.renderScale || 1;
        const t = L.sliceTransform(
          { x: view.slice.source.x * ers, y: view.slice.source.y * ers,
            width: view.slice.source.width * ers,
            height: view.slice.source.height * ers },
          { x: 0, y: 0, width: dest.width * scale,
            height: dest.height * scale }, screen.rotation || 0);
        view.stage.style.transform = t.transform;
      } else {
        const fp = L.screenFootprint(screen);
        view.wrap.style.left = (ox + (fp.x - bounds.x) * scale) + 'px';
        view.wrap.style.top = (oy + (fp.y - bounds.y) * scale) + 'px';
        view.wrap.style.width = (fp.width * scale) + 'px';
        view.wrap.style.height = (fp.height * scale) + 'px';
        view.wrap.style.overflow = 'visible';
        const lw = screen.layoutRect.width * scale;
        const lh = screen.layoutRect.height * scale;
        view.clip.style.left = ((fp.width * scale - lw) / 2) + 'px';
        view.clip.style.top = ((fp.height * scale - lh) / 2) + 'px';
        view.clip.style.width = lw + 'px';
        view.clip.style.height = lh + 'px';
        view.clip.style.transform = screen.rotation
          ? 'rotate(' + screen.rotation + 'deg)' : '';
        view.clip.style.border = '1.5px solid ' +
          L.screenColor(state.screens.indexOf(screen));
        const ers2 = view.renderScale || 1;
        view.stage.style.transform = 'scale(' + (scale / ers2) + ') translate(' +
          (-(screen.layoutRect.x - (state.canvas.x || 0)) * ers2) + 'px,' +
          (-(screen.layoutRect.y - (state.canvas.y || 0)) * ers2) + 'px)';
      }
    });
  }
  /** 清单124 当前预览档位：按节目视频路数+mpv是否接管降载 */
  function currentPreviewProfile() {
    const layers = (state.programSnapshot && state.programSnapshot.layers) || [];
    const videos = layers.filter((l) => l.visible && l.playing &&
      l.type === 'video');
    const mpvOwned = L.coreUsesMpv(state.settings.playbackCore) &&
      state.mpvAvailable === true && !state.blackout &&
      L.mpvEligibleLayerIds &&
      L.mpvEligibleLayerIds(state.programSnapshot).length > 0;
    return L.previewProfile
      ? L.previewProfile(videos.length, mpvOwned)
      : { canvasCap: 1600, echoCap: 640, echoFps: 15,
          previewFps: 0, lowFpsPreview: false };
  }
  /** mpv 接管且路数多时，画布里这些图层低帧步进预览 */
  function lowFpsPreviewIds() {
    const ids = new Set();
    if (!currentPreviewProfile().lowFpsPreview) return ids;
    if (!state.settings.realtime) return ids; // 预编编辑保持全帧
    const shared = mpvSharedPreviewIds();
    (L.mpvEligibleLayerIds(state.programSnapshot) || [])
      .forEach((id) => { if (!shared.has(id)) ids.add(id); });
    return ids;
  }
  /* 清单125 只解一份：mpv 接管且已收到 mpv 抓帧的图层，画布/
     回显预览改贴共享帧小图，视频元素从属停解码（摘 src）。
     没收到帧/帧过期（mpv 挂了）自动回退原芯预览，不黑画布。 */
  function mpvSharedIds(canvasOnly) {
    const ids = new Set();
    if (!L.coreUsesMpv(state.settings.playbackCore) ||
        state.mpvAvailable !== true || state.blackout ||
        (canvasOnly && !state.settings.realtime)) return ids;
    const now = Date.now();
    (L.mpvEligibleLayerIds(state.programSnapshot) || []).forEach((id) => {
      const f = state.mpvSharedFrames.get(id);
      if (!f) return;
      // 播放中帧应持续来；暂停时定格帧不过期
      if (!state.programPaused && now - f.at > 4000) return;
      ids.add(id);
    });
    return ids;
  }
  // 画布只在实时共享（预编是编辑画面要自己解码）；回显/进度
  // 是节目画面，预编时也共享 mpv 帧不重复解码。
  function mpvSharedPreviewIds() { return mpvSharedIds(true); }
  function mpvSharedEchoIds() { return mpvSharedIds(false); }
  /* 清单154 原生芯：healthy 才停旧芯解码贴纹理；pending 只藏着
     画确认，旧芯画面照常显示。预编画布是编辑画面不贴节目纹理。 */
  function nativeHealthyIds() {
    return state.settings.playbackCore === 'native' && !state.blackout
      ? state.nativeHealthyIds : new Set();
  }
  function nativePendingIds() {
    return state.settings.playbackCore === 'native' && !state.blackout
      ? state.nativePendingIds : new Set();
  }
  function sharedFrameImg(host, layer, frame) {
    if (!host) return;
    let img = host.querySelector('.shared-frame-img');
    if (!img) {
      img = document.createElement('img');
      img.className = 'shared-frame-img';
      img.alt = '';
      host.appendChild(img);
    }
    if (img.dataset.url !== frame.url) {
      img.dataset.url = frame.url;
      img.src = frame.url;
    }
    img.style.objectFit = (layer && layer.fit) || 'fill';
    img.style.display = '';
  }
  function applySharedFrames() {
    const canvasIds = mpvSharedPreviewIds();
    const echoIds = mpvSharedEchoIds();
    document.body.dataset.sharedPreview = [...echoIds].join(',');
    echoIds.forEach((id) => {
      const frame = state.mpvSharedFrames.get(id);
      const layer = (state.programSnapshot.layers || [])
        .find((l) => l.id === id) ||
        (state.previewScene.layers || []).find((l) => l.id === id);
      if (canvasIds.has(id)) {
        sharedFrameImg(previewRenderer.elementFor(id), layer, frame);
      }
      echoViews.forEach((view) => {
        sharedFrameImg(view.renderer.elementFor(id), layer, frame);
      });
    });
    // 不再共享的图层藏掉旧帧图（回原芯视频/预编编辑画面）
    document.querySelectorAll('.shared-frame-img').forEach((img) => {
      const host = img.closest('[data-layer-id]');
      const inCanvas = img.closest('#preview-stage');
      const ids = inCanvas ? canvasIds : echoIds;
      if (!host || !ids.has(host.dataset.layerId)) img.style.display = 'none';
    });
  }
  function sharedActiveSignature() {
    return [...mpvSharedPreviewIds()].sort().join(',') + '|' +
      [...mpvSharedEchoIds()].sort().join(',');
  }
  let sharedActiveSig = '';
  function noteMpvSharedFrame(frame) {
    if (!frame || !frame.layerId || !frame.url) return;
    state.mpvSharedFrames.set(frame.layerId, frame);
    const sig = sharedActiveSignature();
    if (sig !== sharedActiveSig) {
      // 共享集合变化才重渲染（从属停解码/回退恢复），日常帧只换图
      sharedActiveSig = sig;
      renderMonitors();
    } else {
      applySharedFrames();
    }
  }
  /* 清单126 纹理芯：把画布（实时）/回显里 mpv 图层框的屏幕
     矩形报给主进程，DWM 镜像覆盖窗贴上去。预编画布是编辑
     画面不镜像（回显仍镜像节目画面）；弹窗打开时隐藏覆盖，
     免得盖住设置/菜单。矩形变了才发，100ms 轮询跟拖动。 */
  let textureRectSig = '';
  function reportTextureRects() {
    if (!api.sendTextureRects) return;
    const on = false && state.settings.playbackCore === 'texture' &&
      state.mpvAvailable === true && !state.blackout;
    const modalOpen = !!document.querySelector('.modal:not(.hidden)');
    const items = [];
    if (on && !modalOpen && !document.hidden) {
      const ids = new Set(L.mpvEligibleLayerIds(state.programSnapshot) || []);
      const collect = (stageId, clipId, kind) => {
        const stage = $(stageId); const clipEl = $(clipId);
        if (!stage || !clipEl) return;
        const clip = clipEl.getBoundingClientRect();
        stage.querySelectorAll('[data-layer-id]').forEach((el) => {
          const id = el.dataset.layerId;
          if (!ids.has(id)) return;
          const r = el.getBoundingClientRect();
          items.push({ id: kind + '|' + id, layerId: id, kind,
            x: window.screenX + r.left, y: window.screenY + r.top,
            width: r.width, height: r.height,
            clip: { x: window.screenX + clip.left,
              y: window.screenY + clip.top,
              width: clip.width, height: clip.height } });
        });
      };
      if (state.settings.realtime) {
        collect('preview-stage', 'preview-monitor', 'canvas');
      }
      collect('program-stage', 'program-monitor', 'echo');
    }
    const sig = JSON.stringify(items);
    if (sig === textureRectSig) return;
    textureRectSig = sig;
    api.sendTextureRects(items);
  }
  setInterval(reportTextureRects, 100);

  /** 清单120：回显与画布同源同图层时不再单独解码，暂停隐藏回显
      视频，低分辨率 canvas 复制画布同一帧（回显降分辨率）。 */
  function echoSlaveLayerIds() {
    const ids = mpvSharedEchoIds(); // 清单125 共享帧图层回显也从属
    nativeHealthyIds().forEach((id) => ids.add(id)); // 清单154 原生纹理
    // 暂停也保持从属：回看继续贴画布定格帧。旧逻辑暂停时退出
    // 从属，回看视频重载 src 从 0 播，画面黑、进度归零
    // （Zhang 2026-12-27 真机）。预编仍不从属（realtime 才同源）。
    if (!state.settings.realtime) return ids;
    (state.programSnapshot.layers || []).forEach((layer) => {
      if (layer.type !== 'video' || !layer.visible || !layer.playing) return;
      const pv = (state.previewScene.layers || []).find((l) => l.id === layer.id);
      if (pv && pv.type === 'video' && pv.src === layer.src && pv.playing && pv.visible) {
        ids.add(layer.id);
      }
    });
    return ids;
  }
  let echoSlaveRaf = 0;
  function drawEchoSlaves() {
    const ids = echoSlaveLayerIds();
    if (!ids.size) return;
    echoViews.forEach((view) => {
      ids.forEach((id) => {
        if (mpvSharedEchoIds().has(id)) return; // 共享帧图已贴
        const layer = state.programSnapshot.layers.find((l) => l.id === id);
        const masterEl = previewRenderer.elementFor(id);
        const master = masterEl && masterEl.querySelector('video');
        const host = view.renderer.elementFor(id);
        if (!layer || !master || !host) return;
        let cv = host.querySelector('.shared-slave-canvas');
        if (!cv) {
          cv = document.createElement('canvas');
          cv.className = 'shared-slave-canvas';
          host.appendChild(cv);
        }
        if (master.readyState < 2) return; // 画布先建好，帧就绪再画
        // 清单124 回显小图：路数越多封顶越低（640/480/320）
        const capW = currentPreviewProfile().echoCap;
        const bw = Math.max(2, Math.min(capW, Math.round(layer.width)));
        const bh = Math.max(2, Math.round(bw * layer.height / Math.max(1, layer.width)));
        if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
        const ctx = cv.getContext('2d');
        const box = L.cropBox(layer);
        const sx = bw / layer.width, sy = bh / layer.height;
        const dx = layer.width * box.marginLeftPct / 100 * sx;
        const dy = layer.height * box.marginTopPct / 100 * sy;
        const dw = layer.width * box.widthPct / 100 * sx;
        const dh = layer.height * box.heightPct / 100 * sy;
        try { ctx.drawImage(master, dx, dy, dw, dh); } catch (_e) { /* 未就绪 */ }
      });
    });
  }
  function scheduleEchoSlaves() {
    if (echoSlaveRaf) return;
    // 回显小窗按档位帧率（15/10/8fps），不跟主画面抢解码（清单124）
    const interval = Math.round(1000 /
      Math.max(1, currentPreviewProfile().echoFps || 15));
    const step = () => {
      echoSlaveRaf = 0;
      if (!echoSlaveLayerIds().size) return;
      drawEchoSlaves();
      // 暂停定格不用高频复制，250ms 足够跟上暂停时拖进度换帧
      echoSlaveRaf = setTimeout(step,
        state.programPaused ? 250 : interval);
    };
    echoSlaveRaf = setTimeout(step, interval);
  }
  function firstEchoRenderer() {
    const first = echoViews.values().next();
    return first.done ? null : first.value.renderer;
  }
  function programMediaRenderer() {
    if (echoActive()) {
      // 同源时画布是唯一解码，进度/seek 以画布为准；否则回显第一路
      return echoSlaveLayerIds().size ? previewRenderer
        : (firstEchoRenderer() || programRenderer);
    }
    return programRenderer;
  }
  function renderEcho(restart) {
    if (!ensureEchoViews()) return;
    layoutEcho();
    const slaveIds = echoSlaveLayerIds();
    let first = true;
    echoViews.forEach((view) => {
      view.renderScale = window.PlaybackCore
        ? window.PlaybackCore.cappedRenderScale(state.canvas.width,
          currentPreviewProfile().echoCap) : 1;
      view.renderer.render(state.programSnapshot, state.canvas, {
        renderScale: view.renderScale,
        restartVideosOnSceneChange: !!restart,
        blackout: state.blackout,
        blackoutMute: state.settings.blackoutMute,
        transportPaused: state.programPaused,
        independentAudioLayerIds: [...(state.independentMusicIds || [])],
        // 清单120：回显第一路接管声音+播完回调，隐藏节目渲染器停解码
        audioEnabled: first && !outputOwnsAudio() && !canvasOwnsAudio(),
        audioGain: currentTransitionGain(),
        volumeScale: (state.settings.outputVolume == null
          ? 80 : state.settings.outputVolume) / 100,
        onLayerEnded: first ? handleProgramLayerEnded : null,
        slaveVideoLayerIds: slaveIds,
        nativeVideoLayerIds: nativeHealthyIds(),
        nativePendingLayerIds: nativePendingIds(),
        editBadges: false,
      });
      first = false;
    });
    layoutEcho(); // renderScale 已定，变换按新比例落位（清单121/122）
    drawEchoSlaves();
    scheduleEchoSlaves();
  }
  let previewScale = 1;
  function fitMonitors() {
    previewScale = fitMonitor($('preview-monitor'), $('preview-stage'));
    const zl = $('zoom-label'); if (zl) zl.textContent = Math.round(previewScale * 100) + '%';
    fitMonitor($('program-monitor'), $('program-stage'));
    fitMonitor($('program-monitor'), $('program-stage-old'));
    layoutEcho();
    positionSelectionBox();
  }
  new ResizeObserver(fitMonitors).observe($('preview-monitor'));
  new ResizeObserver(fitMonitors).observe($('program-monitor'));

  function canvasPointFromEvent(e) {
    const monitor = $('preview-monitor');
    const rect = monitor.getBoundingClientRect();
    const ox = state.canvasPanX; const oy = state.canvasPanY; // 清单101/116 左上角锚点+平移
    return {
      x: (e.clientX - rect.left - ox) / previewScale,
      y: (e.clientY - rect.top - oy) / previewScale,
    };
  }
  function topLayerAt(point) {
    return L.topLayerAtPoint(previewScene().layers, point);
  }
  /** 选中状态一处更新：图层列表/参数面板/状态栏/选中框永远一致 */
  function selectLayer(id) {
    state.presetParamsOnly = false;
    state.selectedLayerId = id;
    renderLayers();
    renderLayerProps();
    renderMonitors(); // 状态栏「已选：…」随选中即时更新，不再滞后错位
    positionSelectionBox();
  }

  const selBox = document.createElement('div');
  selBox.className = 'sel-box hidden';
  selBox.innerHTML = ['nw','n','ne','w','e','sw','s','se'].map((h)=>'<div class="sel-handle sel-handle-'+h+'" data-handle="'+h+'"></div>').join('');
  $('preview-overlay').appendChild(selBox);

  function positionSelectionBox() {
    const layer = selectedLayer();
    const monitor = $('preview-monitor');
    if (!layer || !layer.visible) { selBox.classList.add('hidden'); return; }
    const scale = previewScale;
    const ox = state.canvasPanX; const oy = state.canvasPanY; // 清单101/116 左上角锚点+平移
    selBox.classList.remove('hidden');
    selBox.style.left = (ox + layer.x * scale) + 'px';
    selBox.style.top = (oy + layer.y * scale) + 'px';
    selBox.style.width = (layer.width * scale) + 'px';
    selBox.style.height = (layer.height * scale) + 'px';
    selBox.style.transform = layer.rotation ? 'rotate(' + layer.rotation + 'deg)' : '';
  }

  function snapTargets(axis, layer) {
    const size = axis === 'x' ? state.canvas.width : state.canvas.height;
    const len = axis === 'x' ? layer.width : layer.height;
    const targets = [0, (size - len) / 2, size - len];
    state.screens.forEach((sc) => {
      const r = sc.layoutRect;
      const start = axis === 'x' ? r.x : r.y;
      const span = axis === 'x' ? r.width : r.height;
      targets.push(start, start + (span - len) / 2, start + span - len);
    });
    return targets;
  }
  function showSnapGuides(layer, snappedX, snappedY) {
    const monitor = $('preview-monitor');
    const ox = state.canvasPanX; const oy = state.canvasPanY; // 清单101/116 左上角锚点+平移
    const gv = $('snap-guide-v'), gh = $('snap-guide-h');
    if (snappedX != null) {
      gv.classList.remove('hidden');
      gv.style.left = (ox + snappedX * previewScale) + 'px';
    } else gv.classList.add('hidden');
    if (snappedY != null) {
      gh.classList.remove('hidden');
      gh.style.top = (oy + snappedY * previewScale) + 'px';
    } else gh.classList.add('hidden');
  }
  function snapGuideRects() {
    const guides = [{ x: 0, y: 0, width: state.canvas.width, height: state.canvas.height }];
    state.screens.forEach((sc) => guides.push(sc.layoutRect));
    return guides;
  }
  /* 图层拖拽（v0.4.0 根因修复）：旧版移动拖拽挂在选中框上，但选中框
     CSS 是 pointer-events:none（只有手柄可点），点图层本体只选中不拖，
     所以选中了也拖不动。现在点图层本体按下即开始拖动（移动 2px 后生效，
     不影响单击选中/双击编辑），手柄拖角缩放，几何走 logic.dragLayerRect。 */
  let layerDrag = null;
  function beginLayerDrag(e, layer, mode) {
    if (!layer || layer.locked || e.button !== 0) return false;
    layerDrag = {
      layerId: layer.id, mode: mode,
      startX: e.clientX, startY: e.clientY, moved: false,
      pointerId: e.pointerId, orig: { x: layer.x, y: layer.y, width: layer.width, height: layer.height },
    };
    return true;
  }
  window.addEventListener('pointermove', (e) => {
    if (!layerDrag) return;
    const layer = previewScene().layers.find((l) => l.id === layerDrag.layerId);
    if (!layer) { layerDrag = null; return; }
    const dxPx = e.clientX - layerDrag.startX;
    const dyPx = e.clientY - layerDrag.startY;
    if (!layerDrag.moved && Math.hypot(dxPx, dyPx) < 2) return;
    if (!layerDrag.moved && blackoutEditBlocked()) { layerDrag = null; return; }
    layerDrag.moved = true;
    const dx = dxPx / previewScale;
    const dy = dyPx / previewScale;
    const o = layerDrag.orig;
    let guideX = null, guideY = null;
    const others = previewScene().layers.filter((l) =>
      l.id !== layer.id && l.visible !== false);
    const th = Math.min(40, 10 / Math.max(0.05, previewScale));
    if (layerDrag.mode === 'move') {
      const r = L.dragLayerRect(o, 'move', dx, dy);
      const snapped = L.snapLayerRect(o, r, 'move', others, snapGuideRects(), th);
      layer.x = snapped.rect.x; layer.y = snapped.rect.y;
      guideX = snapped.guideX; guideY = snapped.guideY;
    } else if (e.shiftKey &&
        layerDrag.mode.indexOf('resize-') === 0) {
      const corner = layerDrag.mode.slice(7);
      const media = state.media.find((m) => m.id === layer.mediaId);
      const ratio = L.layerAspectRatio(
        { width: o.width, height: o.height, aspectRatio: layer.aspectRatio }, media);
      const r = L.aspectResize(o, corner, dx, dy, ratio);
      layer.x = r.x; layer.y = r.y; layer.width = r.width; layer.height = r.height;
      if (layer.type === 'audio') layer.height = Math.round(layer.width / 2);
    } else {
      const r = L.dragLayerRect(o, layerDrag.mode, dx, dy);
      const snapped = L.snapLayerRect(o, r, layerDrag.mode, others, snapGuideRects(), th);
      layer.x = snapped.rect.x; layer.y = snapped.rect.y;
      layer.width = snapped.rect.width; layer.height = snapped.rect.height;
      guideX = snapped.guideX; guideY = snapped.guideY;
      if (layer.type === 'audio') { // 清单117 音乐框保持 2:1
        layer.height = Math.round(layer.width / 2);
        if (layerDrag.mode.indexOf('n') >= 0) {
          layer.y = o.y + o.height - layer.height;
        }
      }
    }
    showSnapGuides(layer, guideX, guideY);
    syncPropInputs(layer); positionSelectionBox();
    // 清单120：拖动中合并重渲染（50ms 一次），松手立即全量同步，
    // 不再每个 pointermove 克隆+推送+重绘全部监视器卡死 4K。
    if (!layerDrag.renderTimer) {
      layerDrag.renderTimer = setTimeout(() => {
        if (layerDrag) layerDrag.renderTimer = 0;
        renderMonitors(); touch();
      }, 50);
    }
  });
  function endLayerDrag() {
    if (!layerDrag) return;
    const wasMoved = layerDrag.moved;
    if (layerDrag.renderTimer) clearTimeout(layerDrag.renderTimer);
    layerDrag = null;
    if (wasMoved) renderMonitors();
    showSnapGuides(selectedLayer() || { x: 0, y: 0, width: 0, height: 0 },
      null, null);
    if (wasMoved) touch();
  }
  window.addEventListener('pointermove', (e) => {
    if (!handDrag) return;
    const mon = $('preview-monitor');
    const limX = mon ? mon.clientWidth : 2000, limY = mon ? mon.clientHeight : 1200;
    state.canvasPanX = Math.max(-limX, Math.min(limX, handDrag.panX + (e.clientX - handDrag.startX)));
    state.canvasPanY = Math.max(-limY, Math.min(limY, handDrag.panY + (e.clientY - handDrag.startY)));
    fitMonitors(); renderVirtualOverlay();
  });
  window.addEventListener('pointerup', () => { handDrag = null; });
  window.addEventListener('pointercancel', () => { handDrag = null; });
  window.addEventListener('blur', () => { handDrag = null; endLayerDrag(); });
  window.addEventListener('pointerup', endLayerDrag);
  window.addEventListener('pointercancel', endLayerDrag);

  // 手柄：拖角/拖边缩放（选中框本体 pointer-events:none，不挡图层点选）
  selBox.addEventListener('pointerdown', (e) => {
    const handle = e.target.dataset && e.target.dataset.handle;
    if (!handle) return;
    const layer = selectedLayer();
    if (beginLayerDrag(e, layer, 'resize-' + handle)) {
      e.preventDefault(); e.stopPropagation();
    }
  });

  // 画布内禁止原生拖拽（video/img 默认可拖，会吞掉图层拖动的指针事件）
  $('preview-monitor').addEventListener('dragstart', (e) => e.preventDefault());
  // 点预览画面选图层并可直接拖动；双击文字/字幕直接改内容
  let handDrag = null;
  $('preview-monitor').addEventListener('pointerdown', (e) => {
    if (e.target.closest('.canvas-rail')) return;
    // 清单116 手形工具：拖拽平移画布，不选图层不移动图层
    if ((state.handMode || e.button === 1) && e.button !== 2) {
      e.preventDefault();
      handDrag = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY,
        panX: state.canvasPanX, panY: state.canvasPanY };
      return;
    }
    if (e.target.closest('.sel-box')) return;
    if (e.target.closest('.inline-text-editor')) return;
    const layer = topLayerAt(canvasPointFromEvent(e));
    // 清单117 音乐框播放/暂停按钮
    if (layer && layer.type === 'audio' && e.button === 0 &&
        e.target.closest('.stage-audio-toggle')) {
      e.preventDefault(); e.stopPropagation();
      selectLayer(layer.id);
      toggleLayerPlaying(layer);
      return;
    }
    selectLayer(layer ? layer.id : null);
    // 清单86：点/拖音乐图层里的波形=跳转进度；拖名字才移动图层
    if (layer && layer.type === 'audio' && e.button === 0 &&
        e.target.closest('.stage-audio-waveform')) {
      e.preventDefault();
      startWaveformSeek(e, layer);
      return;
    }
    if (layer && e.button === 0) beginLayerDrag(e, layer, 'move');
  });
  function editTextInPlace(layer) {
    const monitor = $('preview-monitor');
    const old = monitor.querySelector('.inline-text-editor');
    if (old) old.remove();
    const ox = state.canvasPanX; const oy = state.canvasPanY; // 清单101/116 左上角锚点+平移
    const ta = document.createElement('textarea');
    ta.className = 'inline-text-editor';
    ta.value = layer.text || '';
    ta.style.left = (ox + layer.x * previewScale) + 'px';
    ta.style.top = (oy + layer.y * previewScale) + 'px';
    ta.style.width = Math.max(160, layer.width * previewScale) + 'px';
    ta.style.height = Math.max(54, layer.height * previewScale) + 'px';
    ta.style.fontSize = Math.max(14, (layer.fontSize || 48) * previewScale) + 'px';
    monitor.appendChild(ta);
    ta.focus(); ta.select();
    let done = false;
    const commit = (save) => {
      if (done) return; done = true;
      if (save) { layer.text = ta.value; renderLayerProps(); renderMonitors(); touch(); }
      ta.remove();
    };
    ta.addEventListener('blur', () => commit(true));
    ta.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Escape') commit(false);
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) commit(true);
    });
    ta.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  }
  // 清单150：双击网页进入操作（可点可滚动），Esc 或右上按钮退出；
  // iframe 跨域时 Esc 不回父页，所以退出按钮常驻可见。
  function syncWebExitBtn() {
    let btn = $('web-exit-btn');
    if (!state.webInteractLayerId) { if (btn) btn.remove(); return; }
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'web-exit-btn';
      btn.className = 'web-exit-btn';
      btn.textContent = '退出网页 Esc';
      btn.title = '退出网页操作，回到拖动缩放';
      btn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      btn.addEventListener('click', (ev) => {
        ev.preventDefault(); ev.stopPropagation(); exitWebInteract();
      });
      $('preview-monitor').appendChild(btn);
    }
  }
  function enterWebInteract(layer) {
    state.webInteractLayerId = layer.id;
    renderMonitors();
    const el = previewRenderer.elementFor(layer.id);
    const frame = el && el.querySelector('iframe.stage-web-frame');
    if (frame) { try { frame.focus(); } catch (_e) {} }
    setStatus('已进入网页：可点击、滚动、输入；按 Esc 或点右上「退出网页」回到拖动。');
  }
  function exitWebInteract() {
    if (!state.webInteractLayerId) return;
    state.webInteractLayerId = null;
    renderMonitors();
    setStatus('已退出网页操作，可拖动缩放图层。');
  }
  $('preview-monitor').addEventListener('dblclick', (e) => {
    if (blackoutEditBlocked()) return;
    const layer = topLayerAt(canvasPointFromEvent(e));
    if (!layer || layer.locked) return;
    selectLayer(layer.id);
    if (layer.type === 'widget' && layer.widgetKind !== 'subtitle') {
      openWidgetSettings(layer); // 清单68：双击倒计时/时钟/正计时弹设置
    } else if (layer.type === 'text' ||
        (layer.type === 'widget' && layer.widgetKind === 'subtitle')) {
      editTextInPlace(layer);
    } else if (layer.type === 'web') {
      enterWebInteract(layer); // 清单150 双击进网页
    } else if (layer.type === 'pdf') {
      flipDoc(1);
    }
  });
  $('preview-monitor').addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const layer = topLayerAt(canvasPointFromEvent(e));
    if (layer) {
      selectLayer(layer.id);
      showContextMenu([
        ...((layer.type === 'widget' || layer.type === 'text')
          ? [{ label: (WIDGET_LABEL[layer.widgetKind] || '文字') + '设置…',
              action: () => openWidgetSettings(layer) }]
          : []),
        ...(layer.type === 'audio' ? [
          { label: (state.previewScene.musicMode !== 'multi' ? '✓ ' : '') +
              '单曲播放', action: () => setMusicMode('single') },
          { label: (state.previewScene.musicMode === 'multi' ? '✓ ' : '') +
              '多播模式', action: () => setMusicMode('multi') },
          { label: '添加音频…', action: () => importMedia() },
          { label: '清空音乐列表', action: () => clearAudioLayers() },
          { divider: true },
        ] : []),
        ...(['video', 'image', 'playlist'].includes(layer.type)
          ? [...layerEndActionMenuItems(layer), { divider: true }] : []),
        { label: '打开文件位置', action: () => openLayerFileLocation(layer) },
        { label: '克隆图层', shortcut: 'Ctrl+D', action: () => duplicateSelectedLayer() },
        { label: (layer.keepAspect ? '✓ ' : '') + '保持比例', action: () => {
            // v0.6.0：不动框，画面在框内保持原始比例完整显示（留边）
            L.applyKeepAspect(layer, !layer.keepAspect);
            renderLayerProps(); renderMonitors(); touch();
            setStatus(layer.keepAspect
              ? '已开启保持比例：框不变，画面在框内按原始比例完整显示。'
              : '已关闭保持比例：画面拉伸铺满图层框。');
          } },
        { label: layer.locked ? '解锁图层' : '锁定图层', action: () => { layer.locked = !layer.locked; renderLayers(); renderLayerProps(); touch(); } },
        { label: '置于顶层', action: () => { L.moveLayerToEdge(previewScene().layers, layer.id, 'top'); renderLayers(); renderMonitors(); touch(); } },
        { label: '置于底层', action: () => { L.moveLayerToEdge(previewScene().layers, layer.id, 'bottom'); renderLayers(); renderMonitors(); touch(); } },
        { label: '铺满画布', action: () => { Object.assign(layer,{x:0,y:0,width:state.canvas.width,height:state.canvas.height}); renderLayerProps(); renderMonitors(); touch(); } },
        { divider: true },
        { label: '删除图层', shortcut: 'Delete', danger: true, action: () => deleteSelectedLayer() },
        { label: '删除所有图层', danger: true, action: () => deleteAllLayers() },
      ], e.clientX, e.clientY);
    } else {
      showContextMenu([
        { label: '添加素材…', action: () => importMedia() },
        { label: '插入文字', action: addTextLayer },
        // v0.8.0 小工具移到画布空白右键；清单152 添加网页进小工具、删色块
        { label: '小工具', children: [
          { label: '添加网页…', action: addWebLayer },
          { label: '滚动字幕', action: () => addWidget('subtitle') },
          { label: '数字时钟', action: () => addWidget('clock') },
          { label: '倒计时', action: () => addWidget('countdown') },
          { label: '正计时', action: () => addWidget('countup') },
          { label: '文字', action: addTextLayer },
        ] },
        { label: '保存预案到空位', shortcut: 'Ctrl+M', action: saveCanvasToSlot },
        { label: '🖥 屏幕管理…', action: () => openScreenManager() },
      ], e.clientX, e.clientY);
    }
  });

  /* ---------------- 渲染监视器 + 推送节目状态 ---------------- */
  let lastNextCueAt = 0;
  /** 清单112：图层播完/图片到时动作。任一视频/图片/播放列表图层
      触发自己的动作；同时播完只跳一次（防双切）。 */
  function handleProgramLayerEnded(layer, action) {
    if (!layer || typeof layer !== 'object' || state.programPaused || state.blackout) return;
    const prog = (state.programSnapshot.layers || []).find((l) => l.id === layer.id) || layer;
    const ea = L.layerEndAction(prog);
    const type = (action && action !== 'nextCue') ? action : ea.type;
    if (type !== 'next' && type !== 'goto') return;
    const now = Date.now();
    if (now - lastNextCueAt < 800) return;
    lastNextCueAt = now;
    if (type === 'goto' && ea.targetId) {
      const target = state.scenes.find((sc) => sc.id === ea.targetId);
      if (target) { recallScene(target, '图层播完', undefined, true); return; }
    }
    advancePreset(1, true, '图层播完');
  }
  /** 设置播完动作（右键/参数面板共用）：改完自动保存到预案，
      不用再点更新预案；只写播完动作相关字段，画布其它未保存
      修改不带进预案。scene 给定=改那个预案的图层（单击未播
      预案时），不给=画布图层所属预案。 */
  function setCanvasLayerEndAction(layer, type, targetId, scene) {
    if (!layer) return;
    scheduleHistory();
    L.setLayerEndAction(layer, type, targetId || '');
    if (layer.type === 'image' && type !== 'freeze' && !(layer.staySec > 0)) {
      layer.staySec = 60; // 选了跳转默认停留 1 分钟，参数面板可改分:秒
    }
    if (type === 'loop') { layer.playMode = 'loop'; layer.loop = true; }
    else if (layer.playMode === 'loop') { layer.playMode = 'once'; layer.loop = false; }
    // 自动保存到预案本体（同 id 图层）
    const savedScene = scene || sourceScene();
    const savedLayer = savedScene && savedScene.layers.find((l) => l.id === layer.id);
    if (savedLayer && savedLayer !== layer) {
      L.setLayerEndAction(savedLayer, type, targetId || '');
      savedLayer.staySec = layer.staySec;
      savedLayer.playMode = layer.playMode;
      savedLayer.loop = layer.loop;
    }
    if (state.settings.realtime && !scene) {
      const pl = state.programSnapshot.layers.find((l) => l.id === layer.id);
      if (pl) {
        L.setLayerEndAction(pl, type, targetId || '');
        pl.staySec = layer.staySec;
        pl.playMode = layer.playMode; pl.loop = layer.loop;
      }
    }
    touch({ realtime: !!scene ? false : undefined });
    renderPresets(); renderMonitors(); renderLayerProps();
    const names = { next: '切下一个预案', goto: '跳指定预案', loop: '循环', freeze: '定格' };
    setStatus('「' + (layer.name || '图层') + '」' +
      (layer.type === 'image' ? '停留到时' : '播完') + '：' + (names[type] || type) +
      (savedScene ? '，已自动保存到预案「' + savedScene.name + '」。' : '。'));
  }
  function layerEndActionMenuItems(layer) {
    const ea = L.layerEndAction(layer);
    const head = layer.type === 'image' ? '停留到时动作' : '播完动作';
    const items = [
      { label: (ea.type === 'next' ? '✓ ' : '　') + head + '：切下一个预案',
        action: () => setCanvasLayerEndAction(layer, 'next') },
      { label: (ea.type === 'goto' ? '✓ ' : '　') + head + '：跳指定预案',
        children: state.scenes.map((sc, i) => ({
          label: (ea.type === 'goto' && ea.targetId === sc.id ? '✓ ' : '　') + (i + 1) + ' · ' + sc.name,
          action: () => setCanvasLayerEndAction(layer, 'goto', sc.id),
        })) },
      { label: (ea.type === 'loop' ? '✓ ' : '　') + head + '：循环',
        action: () => setCanvasLayerEndAction(layer, 'loop') },
      { label: (ea.type === 'freeze' ? '✓ ' : '　') + head + '：定格',
        action: () => setCanvasLayerEndAction(layer, 'freeze') },
    ];
    if (!state.scenes.length) items[1].children = [{ label: '（还没有预案）', action: () => {} }];
    return items;
  }

  /** 已绑定显卡输出、输出设备在线、且有屏幕压上去的显示器 */
  function livePorts() {
    return state.displayPorts.filter((port) =>
      port.outputId != null &&
      state.displays.some((d) => String(d.id) === String(port.outputId)) &&
      state.screens.some((sc) =>
        L.rectIntersection(sc.loadRect, L.portRect(port))));
  }
  /** 输出窗口是否正在播：是则声音归输出窗口，控制端监视器静音，
      避免同一声音响两遍；否则监视器出声方便试听。 */
  /* 真正会打开的输出口：没被关掉，且主屏要已点播放武装过。
     只绑了显示器但输出窗没开时不能把声音判给输出窗，
     否则控制端全静音、输出窗又不存在 = 没声音。 */
  function audioPort() {
    if (!api || !state.outputLive || state.blackout) return null;
    return livePorts().find((port) => {
      if (state.closedOutputIds.has(String(port.outputId))) return false;
      const d = state.displays.find((x) =>
        String(x.id) === String(port.outputId));
      if (d && d.primary && !state.primaryOutputArmed) return false;
      return true;
    }) || null;
  }
  function outputOwnsAudio() {
    // 清单102：关闭输出=输出窗口关掉回桌面，声音不再归输出窗口
    return !!audioPort();
  }
  function audioDisplayId() {
    const port = audioPort();
    return port ? port.outputId : null;
  }
  /* 声音归谁（只出一份）：输出窗真开着归输出窗；没开时实时归画布
     （画布就是节目画面、也是唯一解码，回显从属停解码没法出声，
     以前画布强制静音+回显从属 = 实时没声音、预编反而有声）；
     预编归回显/节目渲染器，画布编辑不发声。 */
  function canvasOwnsAudio() {
    return L.decideAudioOwner
      ? L.decideAudioOwner(!!state.settings.realtime, outputOwnsAudio()) === 'canvas'
      : !!state.settings.realtime && !outputOwnsAudio();
  }
  function renderMonitors() {
    const restart = programRestartPending;
    programRestartPending = false;
    const previewRestart = previewRestartPending;
    previewRestartPending = false;
    // 编辑画布永远静音（只是编辑视图）；输出监视仅在无输出窗口时出声
    const profile124 = currentPreviewProfile();
    document.body.dataset.audioOwner = L.decideAudioOwner
      ? L.decideAudioOwner(!!state.settings.realtime, outputOwnsAudio())
      : '';
    document.body.dataset.previewProfile = JSON.stringify(profile124);
    previewRenderer.render(state.previewScene, state.canvas, {
      renderScale: window.PlaybackCore
        ? window.PlaybackCore.cappedRenderScale(
            state.canvas.width, profile124.canvasCap) : 1,
      lowFpsVideoLayerIds: lowFpsPreviewIds(),
      slaveVideoLayerIds: new Set([...mpvSharedPreviewIds(),
        ...(state.settings.realtime ? nativeHealthyIds() : [])]),
      nativeVideoLayerIds: state.settings.realtime ? nativeHealthyIds() : new Set(),
      nativePendingLayerIds: state.settings.realtime ? nativePendingIds() : new Set(),
      restartVideosOnSceneChange: previewRestart,
      // 清单112/120：实时画布就是节目画面，图层播完以画布这份解码为准
      onLayerEnded: state.settings.realtime ? handleProgramLayerEnded : null,
      audioEnabled: canvasOwnsAudio(),
      audioGain: currentTransitionGain(),
      volumeScale: (state.settings.outputVolume == null
        ? 80 : state.settings.outputVolume) / 100,
      transportPaused: state.canvasPaused ||
        (state.settings.realtime && state.blackout && state.settings.blackoutMute),
      independentAudioLayerIds: [...(state.independentMusicIds || [])],
      editBadges: true,
      webInteractLayerId: state.webInteractLayerId,
    });
    syncWebExitBtn();
    // 清单120：有回显时隐藏节目渲染器不再解码一遍（声音/播完归回显
    // 第一路、同源视频归画布）；没屏幕时才用它当回显。
    if (echoActive()) {
      if (!renderMonitors._programCleared) {
        programRenderer.render({ id: '', layers: [] }, state.canvas, {});
        renderMonitors._programCleared = true;
      }
    } else {
      renderMonitors._programCleared = false;
      programRenderer.render(state.programSnapshot, state.canvas, {
      renderScale: window.PlaybackCore
        ? window.PlaybackCore.cappedRenderScale(
            state.canvas.width, profile124.echoCap) : 1,
      restartVideosOnSceneChange: restart,
      blackout: state.blackout,
      blackoutMute: state.settings.blackoutMute,
      transportPaused: state.programPaused,
        independentAudioLayerIds: [...(state.independentMusicIds || [])],
      audioEnabled: !outputOwnsAudio() && !canvasOwnsAudio(),
      volumeScale: (state.settings.outputVolume == null
        ? 80 : state.settings.outputVolume) / 100,
      editBadges: false,
        onLayerEnded: handleProgramLayerEnded,
        slaveVideoLayerIds: nativeHealthyIds(),
        nativeVideoLayerIds: nativeHealthyIds(),
        nativePendingLayerIds: nativePendingIds(),
      });
    }
    renderEcho(restart);
    applySharedFrames(); // 清单125 共享帧贴回画布/回显（元素复用后补图）
    // 清单75：画布标题只写「画布」，不带素材/预案名
    $('program-scene-name').textContent = state.programSnapshot
      ? '· ' + state.programSnapshot.name : '';
    $('blackout-overlay').classList.add('hidden'); // 清单102 关闭输出不黑盖，显示器回桌面
    // 黑屏禁止编辑：只拦实时模式（编辑直达输出）；预编后台编辑放行
    const editOverlay = $('blackout-edit-overlay');
    if (editOverlay) {
      editOverlay.classList.toggle('hidden',
        !(state.blackout && state.settings.blackoutNoEdit && state.settings.realtime));
    }
    const liveBadge = $('monitor-live-badge');
    if (liveBadge) {
      liveBadge.textContent = state.blackout ? '⬛ 输出已关闭' : '● 播出中';
      liveBadge.classList.toggle('black', state.blackout);
    }
    const mpn = $('monitor-preset-name');
    if (mpn) mpn.textContent = state.programSnapshot
      ? '预案「' + state.programSnapshot.name + '」' : '';
    $('blackout-sub').textContent = state.settings.blackoutMute
      ? '输出已关闭，显示器回桌面 · 点显示器图标打开输出'
      : '输出已关闭，显示器回桌面，声音继续播 · 点显示器图标打开输出';
    $('btn-blackout').classList.toggle('active', state.blackout);
    $('btn-blackout').title = state.blackout
      ? '输出已关闭（显示器回桌面）：点它打开输出恢复画面'
      : '输出开着：点它关闭输出，显示器回桌面';
    $('btn-blackout').setAttribute('aria-pressed', state.blackout ? 'true' : 'false');
    $('btn-blackout').setAttribute('aria-label', state.blackout ? '打开输出' : '关闭输出');
    fitMonitors();
    updateDirtyUI();
    updatePerf();
    renderExtraVideoProgress();
    renderWaveformPanel();
    renderVirtualOverlay();
    renderOutputSummary();
    updateModeUI();
    const cp = $('current-preset-name'); if (cp) cp.textContent = state.previewScene.name;
    syncV5Chrome();
    const si = $('selected-info');
    if (si) {
      const l = selectedLayer();
      si.textContent = state.blackout ? '输出已关闭 · 点任意预案恢复'
        : (state.settings.realtime ? '● 正在播出：预案「' + (state.programSnapshot ? state.programSnapshot.name : '') + '」'
          : '预编模式中：输出仍在播「' + (state.programSnapshot ? state.programSnapshot.name : '') + '」，点「预编到输出」推送')
          + (l ? ' · 已选：' + l.name + '（拖动移动 · 拖角缩放 · Delete 删除）' : '');
    }
  }

  /* v0.9.0 清单63 统一帧同步时钟：播出重启/快进/暂停恢复时打点，
     各输出窗口按同一墙钟对齐（同窗口多屏更进一步只解码一份）。 */
  function stampSyncClock(baseTime, layerId) {
    const clock = {
      epoch: Date.now(),
      baseTime: Math.max(0, Number(baseTime) || 0),
      playing: !state.programPaused && !state.blackout,
    };
    if (layerId) {
      if (!state.syncClock) state.syncClock = { ...clock, layerClocks: {} };
      if (!state.syncClock.layerClocks) state.syncClock.layerClocks = {};
      state.syncClock.layerClocks[layerId] = clock; // 只动这一路
    } else {
      state.syncClock = { ...clock, layerClocks: {} };
    }
  }
  function pushProgram(restartVideos) {
    if (restartVideos) {
      state.takeCounter += 1;
      stampSyncClock(0);
    } else if (state.syncClock) {
      state.syncClock.playing = !state.programPaused && !state.blackout;
    }
    if (api && api.sendProgramState) {
      // 清单120：状态没变不重复推送（拖动/刷新时大量重复 IPC 是卡顿源）
      const payloadText = JSON.stringify({
        canvas: state.canvas,
        scene: state.programSnapshot,
        screens: state.screens,
        displayPorts: state.displayPorts,
        blackout: state.blackout,
        blackoutMute: state.settings.blackoutMute,
        transportPaused: state.programPaused,
        independentAudioLayerIds: [...(state.independentMusicIds || [])],
        outputBrightness: state.settings.outputBrightness || 0,
        outputContrast: state.settings.outputContrast || 0,
        outputVolume: state.settings.outputVolume == null ? 80 : state.settings.outputVolume,
        identify: state.identify,
        audioDisplayId: audioDisplayId(),
        takeCounter: state.takeCounter,
        transition: state.lastTransition,
        seek: { counter: state.seekCounter || 0, time: state.seekTime || 0,
          layerId: state.seekLayerId || '' },
        sync: state.syncClock || null,
        // v0.15.0 mpv 原型：芯选择 + 接管图层（输出窗口据此停原芯解码）
        // 清单126 texture 输出同走 mpv，主进程据 textureCore 镜像预览
        // 清单128 mpv 不可用时直接原芯输出，绝不先藏画面等 mpv 黑屏
        playbackCore: L.normalizePlaybackCore(state.settings.playbackCore),
        textureCore: false, // 清单127 纹理芯隐藏降级，不再镜像
        coreEpoch: state.coreEpoch || 0,
        mpvLayerIds: true
          ? [...new Set([...(L.mpvEligibleLayerIds
              ? L.mpvEligibleLayerIds(state.programSnapshot) : []),
            ...(L.nativeEligibleLayerIds
              ? L.nativeEligibleLayerIds(state.programSnapshot) : [])])] : [],
      });
      if (payloadText !== pushProgram._last) {
        pushProgram._last = payloadText;
        api.sendProgramState(JSON.parse(payloadText));
      }
    }
    updatePerf();
  }

  function updatePerf() {
    const count = (scene) => (scene ? {
      layers: scene.layers.length,
      videos: scene.layers.filter((l) =>
        l.visible && (l.type === 'video' || l.type === 'playlist')).length,
    } : { layers: 0, videos: 0 });
    const p = count(state.previewScene);
    const g = count(state.programSnapshot);
    $('perf-readout').textContent =
      '图层 ' + p.layers + ' · 不限 · 视频 ' + (p.videos + g.videos) + ' 路 · 屏幕 ' +
      state.screens.length + ' 块 / 显示器 ' + state.displayPorts.length + ' 个';
    const lc = $('layer-count'); if (lc) lc.textContent = p.layers + ' 层';
  }

  /* ============================================================
     屏幕管理（v0.3.3 原版模型）
     显示器绑定显卡输出、平铺成映射平面；屏幕压在显示器上（可跨口），
     实际布局决定从画布哪块取画。弹窗是事务：应用/确认才生效，
     取消/X 撤销本次全部修改。
     ============================================================ */
  function displayLogicalSize(d) {
    const size = d.size || d.bounds || {};
    return {
      width: Math.round(size.width || d.physicalWidth || 1920),
      height: Math.round(size.height || d.physicalHeight || 1080),
    };
  }
  function outputLabel(d, index) {
    const size = displayLogicalSize(d);
    return (index + 1) + '，' + size.width + '×' + size.height;
  }
  function syncOutputsToMain() {
    if (api && api.syncOutputs) {
      // 清单102：关闭输出只关输出画面——不给主进程任何输出窗口，
      // 全屏输出窗关掉，显示器回到桌面，不黑屏盖住；打开输出再恢复。
      const ids = (state.outputLive && !state.blackout)
        ? livePorts().filter((port) => {
            if (state.closedOutputIds.has(String(port.outputId))) return false;
            // 清单79：只有主屏时已配好可播，但没播放前不打开主屏全屏
            // 输出盖住控制界面；点播放（primaryOutputArmed）才打开。
            const d = state.displays.find((x) =>
              String(x.id) === String(port.outputId));
            if (d && d.primary && !state.primaryOutputArmed) return false;
            return true;
          }).map((port) => port.outputId)
        : [];
      api.syncOutputs(ids);
    }
    pushProgram(false);
  }
  /** 清单79：打开软件自动配好显示器+屏幕并映射，一打开就能播。
      扩展优先、只有主屏配主屏；删过的不加回；已有编排不覆盖；
      画布自动覆盖实际舞台。返回新增数量。 */
  function autoSetupDisplay(reason) {
    if (!state.displays || !state.displays.length) return 0;
    if (!Array.isArray(state.settings.dismissedOutputs)) {
      state.settings.dismissedOutputs = [];
    }
    if (!Array.isArray(state.settings.dismissedScreenOutputs)) {
      state.settings.dismissedScreenOutputs = [];
    }
    const result = L.autoSetupDisplayScreens(state.displayPorts, state.screens,
      state.displays, state.settings.dismissedOutputs,
      state.settings.dismissedScreenOutputs);
    if (!result.addedPorts.length && !result.addedScreens.length) return 0;
    state.displayPorts = result.ports;
    state.screens = result.screens;
    if (!selectedPort() && state.displayPorts.length) {
      state.selectedPortId = state.displayPorts[0].id;
    }
    if (!selectedScreen() && state.screens.length) {
      state.selectedScreenId = state.screens[0].id;
    }
    const cover = L.canvasCoveringLayout(state.canvas, state.screens);
    const oldCanvas = L.normalizeCanvas(state.canvas);
    if (cover.x !== oldCanvas.x || cover.y !== oldCanvas.y ||
        cover.width !== oldCanvas.width || cover.height !== oldCanvas.height) {
      // 清单87：只扩画布范围，绝不缩放/移动任何图层——已保存预案存什么样就什么样
      state.canvas = L.normalizeCanvas(cover);
    }
    setStatus('已根据显示器自动配好：显示器 ' + state.displayPorts.length +
      ' 个、屏幕 ' + state.screens.length + ' 块并映射好，' +
      '把素材拖到画布或双击预案就能播，不用设置。');
    return result.addedPorts.length + result.addedScreens.length;
  }
  function onDisplaysChanged(displays, initial) {
    const beforeIds = new Set(state.displays.map((d) => String(d.id)));
    state.displays = displays || [];
    if (!initial) {
      const added = state.displays.filter((d) => !beforeIds.has(String(d.id)));
      const removed = [...beforeIds].filter((id) =>
        !state.displays.some((d) => String(d.id) === id));
      if (added.length) {
        // 清单96：工作中多连显示器不要自动塞屏幕进画布/输出；
        // 只提示，用户进屏幕管理手动添加。启动自动配屏保留。
        showToast('检测到新显示器：需要用它时进「屏幕管理」手动添加');
        setStatus('检测到新显示器（共 ' + state.displays.length +
          ' 路），当前画面不变；需要用它时进「屏幕管理」点 ＋ 手动添加。');
      } else if (removed.length) {
        setStatus('有显卡输出已断开，对应输出已关闭，显示器与屏幕编排保留；重新插上会自动恢复。');
      } else {
        setStatus('显示设备参数已变化（分辨率/位置），输出窗口已自动跟随。');
      }
    }
    if (screenManagerOpen) {
      renderScreenManager(); // 清单96：热插只刷新可选输出，手动添加
      return;
    }
    if (initial) { autoSetupDisplay('startup'); markProjectSaved(); }
    renderMonitors();
    syncOutputsToMain();
    renderOutputSummary();
    renderMonitorTabs();
    updatePerf();
  }

  window.AdouPlayDebug = { onDisplaysChanged: onDisplaysChanged,
    getDisplays: () => state.displays };
  function selectedPort() {
    return state.displayPorts.find((p) => p.id === state.selectedPortId) || null;
  }
  function selectedScreen() {
    return state.screens.find((s) => s.id === state.selectedScreenId) || null;
  }
  function screenMapped(screen) {
    return L.screenIsMapped(screen, state.displayPorts);
  }

  /* ---- 事务：打开时快照，应用更新基线，取消还原 ---- */
  let smSnapshot = null;
  const smZoom = { map: 1, layout: 1 };
  let smFocus = 'screen'; // 手柄只给最后选中的一类，避免口/屏边缘重叠时抓错
  const smGeo = { map: null, layout: null };

  /* v0.6.0 打开屏幕管理自动检测扩展显示器：非主屏输出自动添加为显示器
     （绑定+尺寸），不重复；用户删过的（dismissedOutputs）不加回；
     主屏不自动添加，需要时点 ＋ 手动添加。屏幕/映射仍手动。
     自动添加在快照之前，取消不撤销检测结果（下次打开也不会重复）。 */
  function autoDetectExtensionPorts() {
    // 清单96：进屏幕管理也不自动塞新屏幕，点 ＋ 手动添加显示器+屏幕；
    // 启动时已自动配好（清单79）。
    return [];
  }
  function openScreenManager() {
    autoDetectExtensionPorts();
    smSnapshot = {
      displayPorts: L.clone(state.displayPorts),
      screens: L.clone(state.screens),
      canvas: L.clone(state.canvas),
    };
    screenManagerOpen = true;
    if (!selectedPort() && state.displayPorts.length) {
      state.selectedPortId = state.displayPorts[0].id;
    }
    if (!selectedScreen() && state.screens.length) {
      state.selectedScreenId = state.screens[0].id;
    }
    $('screen-modal').classList.remove('hidden');
    $('add-port-popup').classList.add('hidden');
    renderScreenManager();
  }
  function applyScreenManager(closeAfter) {
    // v0.8.2（清单60）：屏幕叠在显示器上必须显示。实际舞台超出画布时
    // 应用自动扩画布覆盖全部舞台（主画布=舞台大框）；清单87：只扩范围，
    // 不缩放图层，已保存预案存什么样就什么样，改预案只能点更新预案。
    const cover = L.canvasFittingLayout(state.canvas, state.screens);
    const oldCanvas = L.normalizeCanvas(state.canvas);
    if (cover.x !== oldCanvas.x || cover.y !== oldCanvas.y ||
        cover.width !== oldCanvas.width || cover.height !== oldCanvas.height) {
      // 清单87+97：画布贴合剩余屏幕（删屏不留黑块），只改范围，
      // 绝不缩放/移动任何图层——已保存预案存什么样就什么样
      state.canvas = L.normalizeCanvas(cover);
      showToast('已按实际舞台自动对齐，屏幕可正常显示');
      setStatus('已按实际舞台自动对齐；已保存预案画面原样不动，叠在显示器上的屏幕正常显示。');
    }
    // 应用即成为新基线：之后再取消只撤销应用之后的修改
    smSnapshot = {
      displayPorts: L.clone(state.displayPorts),
      screens: L.clone(state.screens),
      canvas: L.clone(state.canvas),
    };
    const wasOpen = screenManagerOpen;
    screenManagerOpen = false; // 绕过事务守卫，正常存档/记历史
    syncOutputsToMain();
    renderMonitors();
    renderOutputSummary();
    renderMonitorTabs();
    autosave();
    scheduleHistory();
    logOp('点击', '屏幕管理应用',
      '显示器 ' + state.displayPorts.length + ' 个 / 屏幕 ' + state.screens.length + ' 块',
      '成功');
    screenManagerOpen = wasOpen && !closeAfter;
    if (closeAfter) {
      $('screen-modal').classList.add('hidden');
      $('add-port-popup').classList.add('hidden');
      setStatus('屏幕管理已确认：显示器 ' + state.displayPorts.length +
        ' 个，屏幕 ' + state.screens.length + ' 块。');
    } else {
      showToast('已应用');
      setStatus('屏幕编排已应用到输出（弹窗未关闭，可继续调整）。');
      renderScreenManager();
    }
  }
  function cancelScreenManager() {
    if (smSnapshot) {
      state.displayPorts = L.clone(smSnapshot.displayPorts);
      state.screens = L.clone(smSnapshot.screens);
      if (smSnapshot.canvas) state.canvas = L.clone(smSnapshot.canvas);
    }
    screenManagerOpen = false;
    $('screen-modal').classList.add('hidden');
    $('add-port-popup').classList.add('hidden');
    if (!selectedPort()) {
      state.selectedPortId = state.displayPorts.length
        ? state.displayPorts[0].id : null;
    }
    if (!selectedScreen()) {
      state.selectedScreenId = state.screens.length
        ? state.screens[0].id : null;
    }
    syncOutputsToMain();
    renderMonitors();
    renderOutputSummary();
    renderMonitorTabs();
    setStatus('已取消，本次屏幕管理修改全部撤销。');
  }

  /* ---- 左栏列表 ---- */
  function portMeta(port) {
    let out = '无输出';
    if (port.outputId != null) {
      const idx = state.displays.findIndex((d) =>
        String(d.id) === String(port.outputId));
      out = idx >= 0 ? '输出 ' + (idx + 1) : '输出已断开';
    }
    return '物理 ' + port.width + '×' + port.height +
      ' · 分辨率 ' + (port.resolutionWidth || port.width) + '×' +
      (port.resolutionHeight || port.height) + ' · ' + out;
  }
  function renderPortList() {
    const box = $('sm-port-list');
    box.innerHTML = '';
    if (!state.displayPorts.length) {
      box.innerHTML = '<div class="sm-empty">还没有显示器。<br>' +
        '没检测到显示器；接上后点上面 ＋ 手动添加，' +
        '也可以点上面 ＋ 手动添加。</div>';
      return;
    }
    state.displayPorts.forEach((port) => {
      const row = document.createElement('div');
      row.className = 'sm-item' + (port.id === state.selectedPortId ? ' active' : '');
      row.dataset.portId = port.id;
      row.innerHTML =
        '<button class="sm-eye' + (port.visible ? '' : ' off') +
          '" title="在映射区显示/隐藏这个显示器">👁</button>' +
        '<span class="sm-item-main"><span class="sm-item-name">' +
          escapeHtml(port.name) + '</span><br><span class="sm-item-meta">' +
          escapeHtml(portMeta(port)) + '</span></span>' +
        '<button class="sm-trash" title="删除这个显示器">🗑</button>';
      row.addEventListener('click', (e) => {
        if (e.target.closest('.sm-eye') || e.target.closest('.sm-trash')) return;
        state.selectedPortId = port.id;
        smFocus = 'port';
        renderScreenManager();
      });
      row.querySelector('.sm-eye').addEventListener('click', () => {
        port.visible = !port.visible;
        state.selectedPortId = port.id;
        renderScreenManager();
      });
      row.querySelector('.sm-trash').addEventListener('click', () => {
        if (port.outputId != null) {
          if (!Array.isArray(state.settings.dismissedOutputs)) {
            state.settings.dismissedOutputs = [];
          }
          const oid = String(port.outputId);
          if (!state.settings.dismissedOutputs.includes(oid)) {
            state.settings.dismissedOutputs.push(oid); // 删过的不再自动加回
          }
        }
        state.displayPorts = state.displayPorts.filter((p) => p.id !== port.id);
        if (state.selectedPortId === port.id) {
          state.selectedPortId = state.displayPorts.length
            ? state.displayPorts[0].id : null;
        }
        setStatus('已删除显示器「' + port.name + '」（屏幕保留，点取消可恢复）。');
        renderScreenManager();
      });
      box.appendChild(row);
    });
  }
  function renderScreenList() {
    const box = $('sm-screen-list');
    box.innerHTML = '';
    if (!state.screens.length) {
      box.innerHTML = '<div class="sm-empty">还没有屏幕。<br>点上面 ＋ 添加屏幕，' +
        '它会盖住一块显示器。</div>';
      return;
    }
    state.screens.slice().sort((a, b) => (a.z || 0) - (b.z || 0))
      .forEach((screen) => {
        const row = document.createElement('div');
        row.className = 'sm-item' +
          (screen.id === state.selectedScreenId ? ' active' : '');
        row.dataset.screenId = screen.id;
        const color = L.screenColor(state.screens.indexOf(screen));
        row.innerHTML =
          '<span class="sm-color-dot" style="background:' + color + '"></span>' +
          '<span class="sm-item-main"><span class="sm-item-name">' +
            escapeHtml(screen.name) + '</span><br><span class="sm-item-meta">' +
            '映射 ' + screen.loadRect.width + '×' + screen.loadRect.height +
            (screenMapped(screen) ? '' : ' · 未映射') + '</span></span>' +
          '<button class="sm-trash" title="删除这块屏幕">🗑</button>';
        row.addEventListener('click', (e) => {
          if (e.target.closest('.sm-trash')) return;
          state.selectedScreenId = screen.id;
          smFocus = 'screen';
          renderScreenManager();
        });
        row.querySelector('.sm-trash').addEventListener('click', () => {
          // 清单79：删过的屏幕对应输出不再自动配回（手动添加可恢复）
          if (!Array.isArray(state.settings.dismissedScreenOutputs)) {
            state.settings.dismissedScreenOutputs = [];
          }
          state.displayPorts.forEach((port) => {
            if (port.outputId != null &&
                L.rectIntersection(screen.loadRect, L.portRect(port)) &&
                !state.settings.dismissedScreenOutputs
                  .includes(String(port.outputId))) {
              state.settings.dismissedScreenOutputs.push(String(port.outputId));
            }
          });
          state.screens = state.screens.filter((s) => s.id !== screen.id);
          if (state.selectedScreenId === screen.id) {
            state.selectedScreenId = state.screens.length
              ? state.screens[0].id : null;
          }
          setStatus('已删除屏幕「' + screen.name + '」（点取消可恢复）。');
          renderScreenManager();
        });
        box.appendChild(row);
      });
  }

  /* ---- 添加显示器弹窗 ---- */
  let addPortOutputId = null; // null = 无
  function renderAddPortOutputs() {
    const box = $('add-port-output-list');
    box.innerHTML = '';
    const mkRow = (value, label, tag) => {
      const row = document.createElement('div');
      row.className = 'sm-output-row' +
        (String(addPortOutputId) === String(value) ? ' selected' : '');
      row.dataset.outputId = value == null ? '' : String(value);
      row.innerHTML = '<span>' + escapeHtml(label) + '</span>' +
        (tag ? '<span class="sm-output-tag">' + escapeHtml(tag) + '</span>' : '');
      row.addEventListener('click', () => {
        addPortOutputId = value;
        const d = state.displays.find((x) => String(x.id) === String(value));
        const size = d ? displayLogicalSize(d) : { width: 1920, height: 1080 };
        // 物理尺寸默认=分辨率，可改；分辨率只读显示
        $('add-port-w').value = size.width;
        $('add-port-h').value = size.height;
        const res = $('add-port-resolution');
        if (res) res.textContent = d
          ? size.width + ' × ' + size.height + '（是多少就是多少）'
          : '—（未绑定显示器）';
        renderAddPortOutputs();
      });
      box.appendChild(row);
    };
    mkRow(null, '无', '');
    state.displays.forEach((d, i) => {
      const bound = L.portBoundToOutput(state.displayPorts, d.id, null);
      const tags = [];
      if (d.primary) tags.push('主屏不推荐');
      if (bound) tags.push('已激活');
      mkRow(d.id, outputLabel(d, i), tags.join(' · '));
    });
  }
  function openAddPort() {
    addPortOutputId = null;
    $('add-port-name').value =
      L.nextNumberedName(state.displayPorts, '显示器');
    $('add-port-w').value = 1920;
    $('add-port-h').value = 1080;
    if ($('add-port-resolution')) {
      $('add-port-resolution').textContent = '—（选显示器后自动）';
    }
    renderAddPortOutputs();
    $('add-port-popup').classList.remove('hidden');
    $('add-port-name').focus();
    $('add-port-name').select();
  }
  function confirmAddPort() {
    if (addPortOutputId != null) {
      const bound = L.portBoundToOutput(
        state.displayPorts, addPortOutputId, null);
      if (bound) {
        showToast('该输出已被「' + bound.name + '」使用');
        setStatus('添加失败：该显卡输出已被显示器「' + bound.name +
          '」绑定，一路输出只能绑一个显示器。');
        return;
      }
    }
    const name = $('add-port-name').value.trim() ||
      L.nextNumberedName(state.displayPorts, '显示器');
    const width = Math.max(16, Math.round(Number($('add-port-w').value) || 1920));
    const height = Math.max(16, Math.round(Number($('add-port-h').value) || 1080));
    const boundDisplay = state.displays.find(
      (d) => String(d.id) === String(addPortOutputId));
    const resolution = boundDisplay
      ? displayLogicalSize(boundDisplay) : { width: width, height: height };
    // 新显示器平铺在已有显示器右边，不重叠
    const x = state.displayPorts.length
      ? Math.max(...state.displayPorts.map((p) => p.x + p.width)) : 0;
    const y = state.displayPorts.length
      ? Math.min(...state.displayPorts.map((p) => p.y)) : 0;
    const port = L.createDisplayPort({
      name: name, outputId: addPortOutputId,
      x: x, y: y, width: width, height: height, visible: true,
      physicalWidth: width, physicalHeight: height,
      resolutionWidth: resolution.width, resolutionHeight: resolution.height,
    }, state.displayPorts.length);
    state.displayPorts.push(port);
    if (addPortOutputId != null && Array.isArray(state.settings.dismissedOutputs)) {
      state.settings.dismissedOutputs = state.settings.dismissedOutputs
        .filter((id) => String(id) !== String(addPortOutputId));
    }
    state.selectedPortId = port.id;
    smFocus = 'port';
    $('add-port-popup').classList.add('hidden');
    setStatus('已添加显示器「' + name + '」。点左下 ＋ 添加屏幕盖住它。');
    renderScreenManager();
  }

  /* ---- 添加屏幕（无弹窗，直接生成） ---- */
  function addScreen() {
    const uncovered = state.displayPorts.find((port) =>
      !state.screens.some((sc) =>
        L.rectIntersection(sc.loadRect, L.portRect(port))));
    let loadRect;
    if (uncovered) {
      loadRect = L.portRect(uncovered);
    } else if (state.screens.length) {
      const last = state.screens[state.screens.length - 1].loadRect;
      loadRect = { x: last.x + 80, y: last.y + 80,
        width: last.width, height: last.height };
    } else {
      loadRect = { x: 0, y: 0, width: 1920, height: 1080 };
    }
    const layoutX = state.screens.length
      ? Math.max(...state.screens.map((sc) => {
          const f = L.screenFootprint(sc);
          return f.x + f.width;
        })) : 0;
    const screen = L.createScreen({
      name: L.nextNumberedName(state.screens, '屏幕'),
      loadRect: loadRect,
      layoutRect: { x: layoutX, y: 0,
        width: loadRect.width, height: loadRect.height },
      rotation: 0,
      z: state.screens.length
        ? Math.max(...state.screens.map((sc) => sc.z || 0)) + 1 : 0,
    }, state.screens.length);
    state.screens.push(screen);
    if (uncovered && uncovered.outputId != null &&
        Array.isArray(state.settings.dismissedScreenOutputs)) {
      state.settings.dismissedScreenOutputs =
        state.settings.dismissedScreenOutputs
          .filter((id) => String(id) !== String(uncovered.outputId));
    }
    state.selectedScreenId = screen.id;
    smFocus = 'screen';
    if (uncovered) state.selectedPortId = uncovered.id;
    setStatus('已添加屏幕「' + screen.name + '」' +
      (uncovered ? '，盖住「' + uncovered.name + '」。'
        : '。把它拖到显示器上完成映射。'));
    renderScreenManager();
  }

  /* ---- 双编辑区 ---- */
  function zoneBounds(kind) {
    const rects = [];
    if (kind === 'map') {
      state.displayPorts.filter((p) => p.visible)
        .forEach((p) => rects.push(L.portRect(p)));
      state.screens.forEach((sc) => rects.push(sc.loadRect));
    } else {
      // v0.9.0 清单62：实际舞台就是屏幕摆法，编辑区不画画布框；
      // 画布后台自动跟随舞台范围（应用时扩），位置/大小在参数区调。
      state.screens.forEach((sc) => rects.push(L.screenFootprint(sc)));
    }
    let minX = Infinity, minY = Infinity, maxR = -Infinity, maxB = -Infinity;
    rects.forEach((r) => {
      minX = Math.min(minX, r.x);
      minY = Math.min(minY, r.y);
      maxR = Math.max(maxR, r.x + r.width);
      maxB = Math.max(maxB, r.y + r.height);
    });
    if (!rects.length) return { x: 0, y: 0, width: 1920, height: 1080 };
    return { x: minX, y: minY, width: maxR - minX, height: maxB - minY };
  }
  function zoneGeometry(kind, zone) {
    const bounds = zoneBounds(kind);
    const w = zone.clientWidth || 560;
    const h = zone.clientHeight || 340;
    const fit = Math.min((w - 28) / bounds.width, (h - 28) / bounds.height);
    const scale = fit * smZoom[kind];
    return {
      scale: scale,
      ox: (w - bounds.width * scale) / 2 - bounds.x * scale,
      oy: (h - bounds.height * scale) / 2 - bounds.y * scale,
    };
  }
  function rectEl(kind, type, obj, rect, selected, showHandles) {
    const el = document.createElement('div');
    el.className = 'sm-rect sm-rect-' + type + (selected ? ' selected' : '');
    el.dataset.kind = kind;
    el.dataset.type = type;
    el.dataset.id = obj.id;
    if (type === 'port') {
      // v0.8.1 Zhang 定版：显示器只是框，屏幕像画布一样贴在框里，
      // 块上只标屏幕名；显示器名只在框外上方小字（区分哪个框），
      // 物理尺寸在左列列表选中显示器后编辑，不在映射块上标。
      el.innerHTML = '<span class="sm-port-tag">' + escapeHtml(obj.name) +
        ' · 物理 <span class="sm-rect-size">' + rect.width + '×' +
        rect.height + '</span></span>';
    } else {
      const unmapped = kind === 'map' && !screenMapped(obj);
      if (unmapped) el.classList.add('unmapped');
      // 同一块屏左右同色，一眼对应（原版映射/虚拟同色模型）
      const color = L.screenColor(state.screens.indexOf(obj));
      el.style.borderColor = color;
      el.style.background = 'transparent'; // 清单109 只给框不要底图，同色边框对应
      const shown = kind === 'layout' ? L.screenFootprint(obj) : rect;
      const warns = L.screenWarnings(obj, state.displayPorts, state.canvas);
      el.innerHTML = '<span class="sm-rect-name" style="color:' + color + '">' +
        escapeHtml(obj.name) +
        '<span class="sm-rect-size">' + shown.width + '×' + shown.height +
        (kind === 'layout' && obj.rotation
          ? ' · 旋转 ' + Math.round(obj.rotation) + '°' : '') +
        '</span>' + (unmapped
          ? '<span class="sm-unmapped-tag">未映射（没压在显示器上）</span>'
          : (warns.length
            ? '<span class="sm-unmapped-tag">' + escapeHtml(warns[0]) + '</span>'
            : '')) +
        '</span>';
    }
    if (selected && showHandles) {
      ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].forEach((h) => {
        const handle = document.createElement('span');
        handle.className = 'sm-handle sm-handle-' + h;
        handle.dataset.handle = h;
        el.appendChild(handle);
      });
      if (kind === 'layout' && type === 'screen') {
        const stem = document.createElement('span');
        stem.className = 'sm-rotate-stem';
        el.appendChild(stem);
        const rot = document.createElement('span');
        rot.className = 'sm-rotate-handle';
        rot.dataset.handle = 'rotate';
        rot.title = '拖动旋转';
        el.appendChild(rot);
      }
    }
    el.addEventListener('pointerdown', (e) => startRectDrag(e, kind, type, obj));
    return el;
  }
  function positionZoneRects(kind) {
    const geo = smGeo[kind];
    if (!geo) return;
    document.querySelectorAll('.sm-rect[data-kind="' + kind + '"]')
      .forEach((el) => {
        const isPort = el.dataset.type === 'port';
        const obj = isPort
          ? state.displayPorts.find((p) => p.id === el.dataset.id)
          : state.screens.find((s) => s.id === el.dataset.id);
        if (!obj) return;
        const rect = isPort ? L.portRect(obj)
          : (kind === 'map' ? obj.loadRect : obj.layoutRect);
        el.style.left = (geo.ox + rect.x * geo.scale) + 'px';
        el.style.top = (geo.oy + rect.y * geo.scale) + 'px';
        el.style.width = Math.max(24, rect.width * geo.scale) + 'px';
        el.style.height = Math.max(18, rect.height * geo.scale) + 'px';
        el.style.transform = (!isPort && kind === 'layout' && obj.rotation)
          ? 'rotate(' + obj.rotation + 'deg)' : '';
        const sizeEl = el.querySelector('.sm-rect-size');
        if (sizeEl) {
          const shown = (!isPort && kind === 'layout')
            ? L.screenFootprint(obj) : rect;
          sizeEl.textContent = shown.width + '×' + shown.height +
            (!isPort && kind === 'layout' && obj.rotation
              ? ' · 旋转 ' + Math.round(obj.rotation) + '°' : '');
        }
      });
  }
  function renderZone(kind) {
    const zone = $(kind === 'map' ? 'sm-map-zone' : 'sm-layout-zone');
    if (!zone) return;
    zone.innerHTML = '';
    smGeo[kind] = zoneGeometry(kind, zone);
    const geo = smGeo[kind];
    if (kind === 'map') {
      state.displayPorts.filter((p) => p.visible).forEach((port) => {
        zone.appendChild(rectEl(kind, 'port', port, L.portRect(port),
          port.id === state.selectedPortId, smFocus === 'port'));
      });
    }
    state.screens.slice().sort((a, b) => (a.z || 0) - (b.z || 0))
      .forEach((screen) => {
        zone.appendChild(rectEl(kind, 'screen', screen,
          kind === 'map' ? screen.loadRect : screen.layoutRect,
          screen.id === state.selectedScreenId, smFocus === 'screen'));
      });
    const emptyText = kind === 'map'
      ? (!state.displayPorts.length
          ? '没检测到扩展显示器：接上扩展屏重开，或点左上 ＋ 手动添加'
          : (!state.screens.length ? '点左下 ＋ 添加屏幕，再拖到显示器上' : ''))
      : (!state.screens.length ? '点左下 ＋ 添加屏幕' : '');
    if (emptyText) {
      const empty = document.createElement('div');
      empty.className = 'sm-zone-empty';
      empty.textContent = emptyText;
      zone.appendChild(empty);
    }
    ['v', 'h'].forEach((axis) => {
      const guide = document.createElement('div');
      guide.className = 'sm-guide sm-guide-' + axis + ' hidden';
      guide.id = 'sm-guide-' + kind + '-' + axis;
      zone.appendChild(guide);
    });
    positionZoneRects(kind);
  }
  function showGuides(kind, lineX, lineY) {
    const geo = smGeo[kind];
    const gv = $('sm-guide-' + kind + '-v');
    const gh = $('sm-guide-' + kind + '-h');
    if (gv) {
      gv.classList.toggle('hidden', lineX == null);
      if (lineX != null) gv.style.left = (geo.ox + lineX * geo.scale) + 'px';
    }
    if (gh) {
      gh.classList.toggle('hidden', lineY == null);
      if (lineY != null) gh.style.top = (geo.oy + lineY * geo.scale) + 'px';
    }
  }
  function snapLines(kind, excludeType, excludeId) {
    const xs = [0];
    const ys = [0];
    const add = (r) => {
      xs.push(r.x, r.x + r.width / 2, r.x + r.width);
      ys.push(r.y, r.y + r.height / 2, r.y + r.height);
    };
    if (kind === 'map') {
      state.displayPorts.filter((p) => p.visible &&
        !(excludeType === 'port' && p.id === excludeId))
        .forEach((p) => add(L.portRect(p)));
      state.screens.filter((sc) =>
        !(excludeType === 'screen' && sc.id === excludeId))
        .forEach((sc) => add(sc.loadRect));
    } else {
      state.screens.filter((sc) => sc.id !== excludeId)
        .forEach((sc) => add(L.screenFootprint(sc)));
    }
    return { xs: xs, ys: ys };
  }
  function startRectDrag(e, kind, type, obj) {
    e.preventDefault();
    e.stopPropagation();
    if (type === 'port') state.selectedPortId = obj.id;
    else state.selectedScreenId = obj.id;
    smFocus = type;
    const handle = e.target.dataset && e.target.dataset.handle;
    renderScreenManager(); // 选中态+手柄；拖拽监听挂 window，不怕重建 DOM
    const geo = smGeo[kind];
    const rectKey = type === 'port' ? null
      : (kind === 'map' ? 'loadRect' : 'layoutRect');
    const orig = type === 'port' ? L.portRect(obj)
      : Object.assign({}, obj[rectKey]);
    const startX = e.clientX;
    const startY = e.clientY;
    const lines = snapLines(kind, type, obj.id);
    const threshold = 10 / geo.scale;
    const zoneEl = $(kind === 'map' ? 'sm-map-zone' : 'sm-layout-zone');
    const zoneRect = zoneEl.getBoundingClientRect();

    const applyRect = (rect) => {
      rect.x = Math.round(rect.x);
      rect.y = Math.round(rect.y);
      rect.width = Math.max(16, Math.round(rect.width));
      rect.height = Math.max(16, Math.round(rect.height));
      if (type === 'port') {
        obj.x = rect.x; obj.y = rect.y;
        L.setPortPhysicalSize(obj, rect.width, rect.height);
      } else {
        // v0.8.0：左右各改各的，改右边舞台左边映射纹丝不动，反之亦然
        obj[rectKey] = rect;
      }
      positionZoneRects('map');
      positionZoneRects('layout');
      syncParamInputs();
    };

    const move = (ev) => {
      const dx = (ev.clientX - startX) / geo.scale;
      const dy = (ev.clientY - startY) / geo.scale;
      let guideX = null;
      let guideY = null;
      if (handle === 'rotate') {
        const cx = zoneRect.left + geo.ox +
          (orig.x + orig.width / 2) * geo.scale;
        const cy = zoneRect.top + geo.oy +
          (orig.y + orig.height / 2) * geo.scale;
        let angle = Math.atan2(ev.clientY - cy, ev.clientX - cx) *
          180 / Math.PI + 90;
        angle = ((angle + 540) % 360) - 180;
        const snapped = Math.round(angle / 90) * 90;
        if (Math.abs(angle - snapped) <= 6) {
          angle = snapped === 180 ? 180 : snapped;
        }
        obj.rotation = Math.round(angle);
        positionZoneRects('layout');
        syncParamInputs();
        return;
      }
      let rect;
      if (!handle) {
        rect = { x: orig.x + dx, y: orig.y + dy,
          width: orig.width, height: orig.height };
        // 旋转时按实际占位框吸附（占位与布局矩形的偏移）
        let offX = 0, offY = 0, fw = rect.width, fh = rect.height;
        if (kind === 'layout' && type === 'screen' && obj.rotation) {
          const fp = L.screenFootprint(Object.assign({}, obj,
            { layoutRect: rect }));
          offX = fp.x - rect.x; offY = fp.y - rect.y;
          fw = fp.width; fh = fp.height;
        }
        const candX = [];
        lines.xs.forEach((line) => {
          candX.push(line - offX, line - offX - fw / 2, line - offX - fw);
        });
        const snappedX = L.snapValue(rect.x, candX, threshold);
        if (snappedX !== rect.x) {
          guideX = [snappedX + offX, snappedX + offX + fw / 2,
            snappedX + offX + fw]
            .find((v) => lines.xs.includes(v));
          rect.x = snappedX;
        }
        const candY = [];
        lines.ys.forEach((line) => {
          candY.push(line - offY, line - offY - fh / 2, line - offY - fh);
        });
        const snappedY = L.snapValue(rect.y, candY, threshold);
        if (snappedY !== rect.y) {
          guideY = [snappedY + offY, snappedY + offY + fh / 2,
            snappedY + offY + fh]
            .find((v) => lines.ys.includes(v));
          rect.y = snappedY;
        }
      } else {
        rect = Object.assign({}, orig);
        if (handle.includes('e')) rect.width = orig.width + dx;
        if (handle.includes('s')) rect.height = orig.height + dy;
        if (handle.includes('w')) {
          rect.x = orig.x + dx;
          rect.width = orig.width - dx;
        }
        if (handle.includes('n')) {
          rect.y = orig.y + dy;
          rect.height = orig.height - dy;
        }
        if (rect.width < 16) {
          if (handle.includes('w')) rect.x -= (16 - rect.width);
          rect.width = 16;
        }
        if (rect.height < 16) {
          if (handle.includes('n')) rect.y -= (16 - rect.height);
          rect.height = 16;
        }
        // 移动边吸附到其它矩形边/中心线（可跨显示器，吸附到口右边缘即 3840）
        if (handle.includes('e')) {
          const edge = L.snapValue(rect.x + rect.width, lines.xs, threshold);
          if (edge !== rect.x + rect.width && edge - rect.x >= 16) {
            guideX = edge;
            rect.width = edge - rect.x;
          }
        }
        if (handle.includes('w')) {
          const edge = L.snapValue(rect.x, lines.xs, threshold);
          if (edge !== rect.x && rect.x + rect.width - edge >= 16) {
            guideX = edge;
            rect.width = rect.x + rect.width - edge;
            rect.x = edge;
          }
        }
        if (handle.includes('s')) {
          const edge = L.snapValue(rect.y + rect.height, lines.ys, threshold);
          if (edge !== rect.y + rect.height && edge - rect.y >= 16) {
            guideY = edge;
            rect.height = edge - rect.y;
          }
        }
        if (handle.includes('n')) {
          const edge = L.snapValue(rect.y, lines.ys, threshold);
          if (edge !== rect.y && rect.y + rect.height - edge >= 16) {
            guideY = edge;
            rect.height = rect.y + rect.height - edge;
            rect.y = edge;
          }
        }
      }
      applyRect(rect);
      showGuides(kind, guideX, guideY);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      renderScreenManager();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  /* ---- 底部参数 ---- */
  function numRow(label, bind, value) {
    return '<div class="sm-param-row"><label>' + label + '</label>' +
      '<input type="number" step="1" data-bind="' + bind + '" value="' +
      Math.round(value) + '"></div>';
  }
  function renderParams() {
    // v0.8.2（清单61）：左下参数跟随左边选中对象——选中屏幕只看屏幕
    // 映射参数（不显示显示器参数/显卡输出），选中显示器才看显示器参数；
    // 右下始终是实际舞台参数（对照原版视频）。
    const portBox = $('sm-port-params');
    const screenBox = $('sm-screen-params');
    const port = selectedPort();
    const screen = selectedScreen();
    const focusScreen = smFocus === 'screen' && !!screen;
    if (focusScreen) {
      portBox.innerHTML = '<div class="sm-param-title">屏幕参数（映射到显示器）</div>' +
        '<div class="sm-param-grid">' +
        '<div class="sm-param-row"><label>名称</label>' +
          '<input type="text" data-bind="screen.name" value="' +
          escapeHtml(screen.name) + '"></div>' +
        numRow('映射位置 X', 'screen.loadRect.x', screen.loadRect.x) +
        numRow('映射位置 Y', 'screen.loadRect.y', screen.loadRect.y) +
        numRow('映射尺寸 宽', 'screen.loadRect.width', screen.loadRect.width) +
        numRow('映射尺寸 高', 'screen.loadRect.height', screen.loadRect.height) +
        '</div>' +
        '<div class="sm-param-note">屏幕像画布一样贴在显示器上；' +
        '改物理尺寸请在左列选中显示器。</div>';
    } else if (!port) {
      portBox.innerHTML = '<div class="sm-param-title">显示器参数</div>' +
        '<div class="sm-param-empty">还没有显示器。点左上 ＋ 手动添加，' +
        '选一路显卡输出绑定（也可以选「无」先占位）。</div>';
    } else {
      const options = ['<option value="">无</option>']
        .concat(state.displays.map((d, i) => {
          const bound = L.portBoundToOutput(state.displayPorts, d.id, port.id);
          const tags = [];
          if (d.primary) tags.push('主屏不推荐');
          if (bound) tags.push('已激活');
          return '<option value="' + escapeHtml(String(d.id)) + '"' +
            (String(port.outputId) === String(d.id) ? ' selected' : '') +
            '>' + escapeHtml(outputLabel(d, i) +
              (tags.length ? '（' + tags.join(' · ') + '）' : '')) + '</option>';
        })).join('');
      portBox.innerHTML = '<div class="sm-param-title">显示器参数</div>' +
        '<div class="sm-param-grid">' +
        '<div class="sm-param-row"><label>名称</label>' +
          '<input type="text" data-bind="port.name" value="' +
          escapeHtml(port.name) + '"></div>' +
        '<div class="sm-param-row"><label>显卡输出</label>' +
          '<select data-bind="port.outputId">' + options + '</select></div>' +
        numRow('位置 X', 'port.x', port.x) +
        numRow('位置 Y', 'port.y', port.y) +
        '<div class="sm-param-row"><label>分辨率</label>' +
          '<span>' + (port.resolutionWidth || port.width) + ' × ' +
          (port.resolutionHeight || port.height) +
          '（是多少就是多少）</span></div>' +
        numRow('物理尺寸 宽', 'port.width', port.width) +
        numRow('物理尺寸 高', 'port.height', port.height) +
        '</div>' +
        '<div class="sm-param-note">物理尺寸 = 在这个显示器上显示的画布大小，直接改物理尺寸，不是映射大小</div>';
    }
    if (!screen) {
      screenBox.innerHTML = '<div class="sm-param-title">实际舞台参数</div>' +
        '<div class="sm-param-empty">还没有屏幕。点左下 ＋ 添加屏幕，' +
        '在左边映射到显示器上，右边拖成实际舞台的样子。</div>';
    } else {
      screenBox.innerHTML = '<div class="sm-param-title">实际舞台参数</div>' +
        '<div class="sm-param-grid">' +
        numRow('旋转角度', 'screen.rotation', screen.rotation) +
        numRow('舞台位置 X', 'screen.footprint.x', L.screenFootprint(screen).x) +
        numRow('舞台位置 Y', 'screen.footprint.y', L.screenFootprint(screen).y) +
        numRow('舞台尺寸 宽', 'screen.footprint.width', L.screenFootprint(screen).width) +
        numRow('舞台尺寸 高', 'screen.footprint.height', L.screenFootprint(screen).height) +
        '</div>' +
        '<div class="sm-param-note" id="sm-screen-note"></div>';
      updateScreenNote();
    }
    bindParamInputs();
  }
  function updateScreenNote() {
    const note = $('sm-screen-note');
    const screen = selectedScreen();
    if (!note || !screen) return;
    const warns = L.screenWarnings(screen, state.displayPorts, state.canvas);
    note.className = 'sm-param-note' + (warns.length ? ' warn' : '');
    note.textContent = '左边映射 ' + screen.loadRect.width + '×' +
      screen.loadRect.height + ' · 映射位置 ' + screen.loadRect.x + ',' +
      screen.loadRect.y + '；右边实际舞台 ' +
      L.screenFootprint(screen).width + '×' +
      L.screenFootprint(screen).height + '（左右各改各的）' +
      (warns.length ? ' · ⚠ ' + warns.join('；') : '');
  }
  function syncParamInputs() {
    const port = selectedPort();
    const screen = selectedScreen();
    document.querySelectorAll('[data-bind]').forEach((input) => {
      if (document.activeElement === input) return;
      const bind = input.dataset.bind;
      let value = null;
      if (bind.startsWith('port.') && port) value = port[bind.slice(5)];
      if (bind === 'screen.rotation' && screen) value = screen.rotation;
      if (bind.startsWith('screen.footprint.') && screen) {
        value = L.screenFootprint(screen)[bind.slice(17)];
      }
      if (bind.startsWith('screen.loadRect.') && screen) {
        value = screen.loadRect[bind.slice(16)];
      }
      if (value != null && input.type === 'number') {
        input.value = Math.round(value);
      }
    });
    updateScreenNote();
  }
  function bindParamInputs() {
    document.querySelectorAll('[data-bind]').forEach((input) => {
      const bind = input.dataset.bind;
      input.addEventListener('input', () => {
        const port = selectedPort();
        const screen = selectedScreen();
        if (bind === 'port.name' && port) {
          port.name = input.value;
          renderPortList();
          renderZone('map');
        } else if (bind === 'screen.name' && screen) {
          screen.name = input.value;
          renderScreenList();
          renderZone('map');
          renderZone('layout');
        } else if (bind.startsWith('port.') && port) {
          const key = bind.slice(5);
          const v = Number(input.value);
          if (!Number.isFinite(v)) return;
          if (key === 'width') L.setPortPhysicalSize(port, v, null);
          else if (key === 'height') L.setPortPhysicalSize(port, null, v);
          else port[key] = Math.round(v);
          renderZone('map');
          renderPortList();
        } else if (bind.startsWith('screen.loadRect.') && screen) {
          const key = bind.slice(16);
          const v = Number(input.value);
          if (!Number.isFinite(v)) return;
          screen.loadRect[key] = (key === 'width' || key === 'height')
            ? Math.max(16, Math.round(v)) : Math.round(v);
          renderZone('map');
          renderScreenList();
          updateScreenNote();
        } else if (bind === 'screen.rotation' && screen) {
          const v = Number(input.value);
          if (!Number.isFinite(v)) return;
          screen.rotation = Math.round(v);
          positionZoneRects('layout');
          syncParamInputs();
        } else if (bind.startsWith('screen.footprint.') && screen) {
          const key = bind.slice(17);
          const v = Number(input.value);
          if (!Number.isFinite(v)) return;
          const fp = {};
          fp[key] = (key === 'width' || key === 'height')
            ? Math.max(16, Math.round(v)) : Math.round(v);
          L.setScreenFootprint(screen, fp);
          renderZone('layout');
          renderScreenList();
          updateScreenNote();
        }
      });
      if (bind === 'port.outputId') {
        input.addEventListener('change', () => {
          const port = selectedPort();
          if (!port) return;
          const value = input.value === '' ? null : input.value;
          if (value != null) {
            const bound = L.portBoundToOutput(
              state.displayPorts, value, port.id);
            if (bound) {
              showToast('该输出已被「' + bound.name + '」使用');
              input.value = port.outputId == null ? '' : String(port.outputId);
              return;
            }
          }
          port.outputId = value;
          const d = state.displays.find(
            (x) => String(x.id) === String(value));
          if (d) {
            const size = displayLogicalSize(d);
            port.resolutionWidth = size.width;
            port.resolutionHeight = size.height;
          }
          renderPortList();
          renderParams();
        });
      }
    });
  }
  function renderScreenManager() {
    if (!screenManagerOpen) return;
    renderPortList();
    renderScreenList();
    renderZone('map');
    renderZone('layout');
    renderParams();
  }
  // 兼容旧调用名
  function renderOutputs() { renderOutputSummary(); }
  function renderScreens() { renderScreenManager(); }

  let identifyTimer = null;
  function identifyDisplays() {
    const labels = {};
    state.displays.forEach((d, i) => {
      const port = L.portForOutput(state.displayPorts, d.id);
      const names = port
        ? state.screens.filter((sc) =>
            L.rectIntersection(sc.loadRect, L.portRect(port)))
            .map((sc) => sc.name)
        : [];
      labels[String(d.id)] = {
        index: port ? state.displayPorts.indexOf(port) + 1 : i + 1,
        label: port
          ? port.name + (names.length ? ' · ' + names.join('、') : ' · 无屏幕')
          : '输出 ' + (i + 1) + '（未绑定显示器）',
        resolution: (d.physicalWidth || displayLogicalSize(d).width) + '×' +
          (d.physicalHeight || displayLogicalSize(d).height),
      };
    });
    state.identify = { until: Date.now() + 4000, labels: labels };
    pushProgram(false);
    if (api && api.identifyDisplays) {
      try { api.identifyDisplays(); } catch (_e) { /* 旧主进程靠状态推送 */ }
    }
    clearTimeout(identifyTimer);
    identifyTimer = setTimeout(() => {
      state.identify = null;
      pushProgram(false);
    }, 4200);
    setStatus(api
      ? '已在各输出画面上显示标识（显示器编号与屏幕名，约 4 秒）。'
      : '浏览器预览模式没有真实输出画面，显示标识需在 Windows 桌面版使用。');
  }


  function showContextMenu(items, x, y) {
    const menu = $('context-menu');
    menu.innerHTML = '';
    const build = (list, parent) => {
      list.forEach((item) => {
        if (item.divider) {
          const d = document.createElement('div');
          d.className = 'menu-divider'; parent.appendChild(d); return;
        }
        const btn = document.createElement('button');
        if (item.danger) btn.className = 'danger';
        btn.innerHTML = '<span>' + escapeHtml(item.label) + '</span>' +
          (item.shortcut ? '<span class="menu-shortcut">' +
            escapeHtml(item.shortcut) + '</span>' : '') +
          (item.children ? '<span class="menu-shortcut">▸</span>' : '');
        if (item.children) {
          const wrap = document.createElement('div');
          wrap.className = 'menu-sub-wrap';
          const sub = document.createElement('div');
          sub.className = 'menu-sub';
          build(item.children, sub);
          // v0.8.0 根因修复：子菜单原先只靠 hover 显示，鼠标斜移就消失、
          // 靠右时伸出窗口外，点下去没反应。现在点击父项开关子菜单，
          // 靠右自动向左展开，hover 仍可用。
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const open = wrap.classList.toggle('open');
            if (open) {
              const r = wrap.getBoundingClientRect();
              wrap.classList.toggle('flip',
                r.right + 210 > window.innerWidth);
              sub.style.top = Math.min(-3, window.innerHeight - r.top - sub.offsetHeight - 8) + 'px';
            }
          });
          wrap.appendChild(btn);
          wrap.appendChild(sub);
          parent.appendChild(wrap);
          return;
        }
        btn.addEventListener('click', () => {
          hideContextMenu(); if (item.action) item.action();
        });
        parent.appendChild(btn);
      });
    };
    build(items, menu);
    menu.classList.remove('hidden');
    menu.style.left = Math.max(4, Math.min(x, window.innerWidth - 240)) + 'px';
    menu.style.top = Math.max(4,
      Math.min(y, window.innerHeight - menu.offsetHeight - 8)) + 'px';
  }
  function hideContextMenu() { $('context-menu').classList.add('hidden'); }
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('#context-menu')) hideContextMenu();
    if (!e.target.closest('#main-menu') && !e.target.closest('#menu-dropdown')) hideMenuDropdown();
  });

  function updateModeUI() {
    const realtime = !!state.settings.realtime;
    const rt = $('mode-realtime'), pe = $('mode-preedit');
    if (rt) rt.classList.toggle('active', realtime);
    if (pe) { pe.classList.toggle('active', !realtime); pe.classList.toggle('preedit-active', !realtime); }
    const push = $('btn-push-preedit');
    if (push) push.classList.toggle('hidden', realtime);
    const badge = $('mode-badge');
    if (badge) badge.textContent = realtime ? '实时模式' : '预编模式';
    const pn = $('project-name');
    if (pn) {
      pn.textContent = state.projectName || '未命名工程';
      pn.title = state.projectPath || pn.textContent;
    }
  }
  function renderVirtualOverlay() {
    const overlay = $('virtual-screen-overlay');
    const monitor = $('preview-monitor');
    if (!overlay || !monitor) return;
    overlay.innerHTML = '';
    const ox = state.canvasPanX; const oy = state.canvasPanY; // 清单101/116 左上角锚点+平移
    if (state.screens.length) {
      // 屏幕形状外压暗：画布按实际形状显示（菱形屏就是菱形），
      // 形状内画面正常，编辑仍可点选全部图层。
      const holes = state.screens.map((screen) => {
        const r = screen.layoutRect;
        const cx = ox + (r.x - (state.canvas.x || 0) + r.width / 2) * previewScale;
        const cy = oy + (r.y - (state.canvas.y || 0) + r.height / 2) * previewScale;
        return '<rect x="' + (ox + (r.x - (state.canvas.x || 0)) * previewScale) + '" y="' +
          (oy + (r.y - (state.canvas.y || 0)) * previewScale) + '" width="' +
          (r.width * previewScale) + '" height="' +
          (r.height * previewScale) + '" fill="black" transform="rotate(' +
          (screen.rotation || 0) + ' ' + cx + ' ' + cy + ')"/>';
      }).join('');
      const dim = document.createElement('div');
      dim.className = 'virtual-dim';
      dim.innerHTML = '<svg width="100%" height="100%">' +
        '<defs><mask id="screen-shape-mask">' +
        '<rect x="' + ox + '" y="' + oy + '" width="' +
        (state.canvas.width * previewScale) + '" height="' +
        (state.canvas.height * previewScale) + '" fill="white"/>' +
        holes + '</mask></defs>' +
        '<rect x="' + ox + '" y="' + oy + '" width="' +
        (state.canvas.width * previewScale) + '" height="' +
        (state.canvas.height * previewScale) +
        '" fill="rgba(0,0,0,0.62)" mask="url(#screen-shape-mask)"/></svg>';
      overlay.appendChild(dim);
    }
    state.screens.forEach((screen) => {
      const r = screen.layoutRect;
      const mapped = screenMapped(screen);
      const color = L.screenColor(state.screens.indexOf(screen));
      const box = document.createElement('div');
      box.className = 'virtual-screen-box' + (mapped ? '' : ' disabled');
      box.style.left = (ox + (r.x - (state.canvas.x || 0)) * previewScale) + 'px';
      box.style.top = (oy + (r.y - (state.canvas.y || 0)) * previewScale) + 'px';
      box.style.width = (r.width * previewScale) + 'px';
      box.style.height = (r.height * previewScale) + 'px';
      box.style.borderColor = color;
      box.style.transform = screen.rotation
        ? 'rotate(' + screen.rotation + 'deg)' : '';
      box.innerHTML = '<span style="background:' + color + '">' +
        escapeHtml(screen.name) + (mapped ? '' : '（未映射）') + '</span>';
      overlay.appendChild(box);
    });
  }
  function renderOutputSummary() { /* 清单69：底部显示器信息行不显示 */ }
  let layerClipboard = null; // 清单159 Ctrl+C/V，跨预案
  function copySelectedLayer() {
    const layer = selectedLayer();
    if (!layer) return;
    layerClipboard = L.clone(layer);
    setStatus('已复制图层「' + layer.name + '」，Ctrl+V 粘贴。');
  }
  function pasteLayer() {
    if (!layerClipboard || blackoutEditBlocked()) return;
    const copy = L.clone(layerClipboard);
    copy.id = L.uid('layer');
    delete copy.cloneOf; // 粘贴是独立副本，不是克隆
    copy.x = (copy.x || 0) + 40; copy.y = (copy.y || 0) + 40;
    ensureLayerDefaults(copy);
    if (!allowMultiAudio() && L.isAudioLayer && L.isAudioLayer(copy)) copy.muted = true;
    previewScene().layers.push(copy);
    state.selectedLayerId = copy.id;
    renderLayers(); renderLayerProps(); renderMonitors(); touch();
    setStatus('已粘贴图层「' + copy.name + '」。');
  }
  function duplicateSelectedLayer() {
    if (blackoutEditBlocked()) return null;
    const layer = selectedLayer();
    if (!layer) return null;
    const copy = L.duplicateLayer(previewScene().layers, layer.id);
    if (copy) {
      ensureLayerDefaults(copy);
      if (!allowMultiAudio() && L.isAudioLayer && L.isAudioLayer(copy)) copy.muted = true;
      state.selectedLayerId = copy.id;
    }
    renderLayers(); renderLayerProps(); renderMonitors(); touch();
    return copy;
  }
  function currentPresetIndex(output) {
    // 以当前正在播的预案为基准：快捷键/点击跳到第 5 个后按右去第 6 个，
    // 不跳回跳之前的顺序位置。预加载中的目标最优先，连按不卡同一个。
    const preferProgram = !!(output || state.settings.realtime || state.locked);
    return L.currentPresetIndex(state.scenes, state.pendingPresetId,
      state.programSceneId, state.previewSceneId, preferProgram);
  }
  /* PDF/PPT 逐页（Zhang 2026-12-27）：拖进来就是播放状态，
     翻页笔只翻页、不切预案（翻到头停住）。没有文档时翻页笔
     才切预案。页码只有一个权威，画布/回看/输出三处按同一个
     pdfPage 显示同一页，不各显各的。 */
  function setDocPage(layerId, page, pageCount) {
    [state.previewScene, state.programSnapshot].forEach((scene) => {
      ((scene && scene.layers) || []).forEach((l) => {
        if (l.id === layerId && l.type === 'pdf') {
          l.pdfPage = page;
          if (pageCount > 0) l.pageCount = pageCount;
        }
      });
    });
    renderMonitors();
    pushProgram(false);
    renderLayerProps();
  }
  async function flipDoc(dir) {
    const scenes = [state.programSnapshot, state.previewScene];
    for (const scene of scenes) {
      const layers = ((scene && scene.layers) || [])
        .filter((l) => l.type === 'pdf' && l.visible && l.src);
      if (!layers.length) continue;
      const layer = layers[layers.length - 1];
      if (!(layer.pageCount > 0) && api && api.readDoc && L.fileUrlToPath) {
        try {
          const doc = await api.readDoc(
            L.fileUrlToPath(String(layer.src).split('#')[0]));
          if (doc && doc.pageCount > 0) layer.pageCount = doc.pageCount;
          if (doc && doc.error) { setStatus(doc.error); return true; }
        } catch (_e) { /* 页数读不到就先翻，渲染端会报错提示 */ }
      }
      const target = L.docFlipTarget ? L.docFlipTarget(scene, dir) : null;
      if (!target) {
        // 有文档就只翻页：到头停住，绝不切预案
        setStatus(dir > 0 ? '已经是最后一页。' : '已经是第一页。');
        return true;
      }
      setDocPage(target.layer.id, target.page, layer.pageCount || 0);
      setStatus('第 ' + target.page + ' 页' +
        (layer.pageCount > 0 ? ' / 共 ' + layer.pageCount + ' 页' : '') + '。');
      return true;
    }
    return false;
  }
  function advanceOrFlipDoc(delta, output, source) {
    flipDoc(delta).then((flipped) => {
      if (!flipped) advancePreset(delta, output, source);
    });
  }
  function advancePreset(delta, output, source) {
    if (!state.scenes.length) return;
    const idx = L.nextPresetIndex(currentPresetIndex(output),
      state.scenes.length, delta);
    const scene = state.scenes[idx];
    if (!scene) return;
    if (!state.settings.realtime && !output) {
      // 清单82：预编翻预案只载入排版不播出（锁屏/结束动作 output=true 除外）
      loadPreview(scene);
      setStatus('预编模式：预案 ' + (idx + 1) + '/' + state.scenes.length +
        '「' + scene.name + '」已载入排版，未播出。');
      return;
    }
    recallScene(scene, source || '点击', undefined, !!output); // 方向键/翻页笔直接播，以当前为准
    setStatus('预案 ' + (idx + 1) + '/' + state.scenes.length + '「' + scene.name + '」正在播出。');
  }
  function startPresentation() {
    if (!state.displays.length) { setStatus('未检测到显示设备，请先接上显示器。'); return; }
    // 没有已映射的屏幕（显示器绑了输出且有屏幕压上去）就引导去屏幕管理
    const targets = livePorts();
    if (!targets.length) {
      const msg = !state.displayPorts.length
        ? '还没有显示器：接上扩展屏后进屏幕管理点 ＋ 手动添加。'
        : (!state.screens.length
            ? '还没有屏幕：点左下 ＋ 添加屏幕，拖到显示器上再播出。'
            : '屏幕还没映射到已绑定的显示器上：把屏幕拖到显示器上再播出。');
      showToast(msg);
      setStatus(msg);
      openScreenManager();
      return;
    }
    // 播出当前画布也走安全切换：素材坏了不打开新输出、不切黑大屏
    requestSwitch({
      source: '点击', action: '播出', forceExitBlackout: true,
      onCommit: () => {
        state.closedOutputIds.clear();
        state.outputLive = true;
        state.presenting = true;
        syncOutputsToMain();
      },
    }).then((ok) => {
      if (ok) {
        setStatus('正在播出预案「' + state.previewScene.name + '」到 ' + targets.length +
          ' 个显示器。PageDown 切下一个预案，空格暂停/继续，点显示器图标关闭/打开输出。');
      }
    });
  }
  function stopPresentation() {
    state.presenting = false;
    state.outputLive = false;
    syncOutputsToMain();
    renderMonitors();
    renderOutputSummary();
    setStatus('输出已关闭。双击预案或点播放标可重新播出。');
  }

  /* ============================================================
     预编到输出 / 黑屏 / 锁屏 / 播放控制
     ============================================================ */
  function take(opts) {
    const options = opts || {};
    return requestSwitch({
      source: options.source || '点击',
      action: options.action || '预编到输出',
      exitBlackout: options.exitBlackout !== false,
    });
  }
  $('btn-push-preedit').addEventListener('click', () => {
    take({ exitBlackout: true, source: '点击', action: '预编到输出' }).then((ok) => {
      if (ok) setStatus('预编内容已推送到输出，正在播出预案「' + state.previewScene.name + '」。');
    });
  });
  // 清单78：「播出」按钮已删，播放默认自动播出
  $('btn-prev-preset').addEventListener('click', () => advancePreset(-1));
  $('btn-next-preset').addEventListener('click', () => advancePreset(1));
  $('take-fade-ms').addEventListener('change', (e) => {
    state.takeFadeMs = clampNum(e.target.value, 0, 5000, 500);
    touch({ realtime: false });
  });

  function setBlackout(on, source) {
    const next = !!on;
    if (next === state.blackout) return;
    state.blackout = next;
    if (next) {
      pauseSceneTimers(state.programSnapshot);
      if (state.settings.realtime) pauseSceneTimers(state.previewScene);
    } else if (!state.programPaused) {
      startSceneTimers(state.programSnapshot, false);
      if (state.settings.realtime) startSceneTimers(state.previewScene, false);
    }
    finishMonitorTransition(); // 关闭/打开输出立即结束转场，不淡
    renderMonitors();
    syncOutputsToMain(); // 清单102 关=关输出窗口回桌面，开=重开窗口恢复
    logOp(source || '点击', state.blackout ? '关闭输出' : '打开输出',
      state.programSnapshot ? state.programSnapshot.name : '', '成功');
    setStatus(state.blackout
      ? '已关闭输出：只关输出画面，显示器已回桌面' +
        (state.settings.blackoutMute ? '并静音' : '') +
        '。点显示器图标或调用任意预案打开输出。'
      : '已打开输出，画面恢复。');
  }
  $('btn-blackout').addEventListener('click', () => setBlackout(!state.blackout));

  function setLocked(on) {
    state.locked = !!on;
    $('lock-overlay').classList.toggle('hidden', !state.locked);
    $('unlock-confirm').classList.add('hidden');
    $('btn-unlock').classList.remove('hidden');
    if (state.locked) setStatus('画面正常播放。');
  }
  $('btn-lock').addEventListener('click', () => setLocked(true));
  $('btn-unlock').addEventListener('click', () => {
    $('btn-unlock').classList.add('hidden');
    $('unlock-confirm').classList.remove('hidden');
  });
  $('btn-unlock-yes').addEventListener('click', () => {
    setLocked(false);
    setStatus('已解锁。');
  });
  $('btn-unlock-no').addEventListener('click', () => {
    $('unlock-confirm').classList.add('hidden');
    $('btn-unlock').classList.remove('hidden');
  });

  function mediaLayersOf(scene) {
    return scene ? scene.layers.filter((l) =>
      l.type === 'video' || l.type === 'playlist' || l.type === 'audio') : [];
  }
  function seekLocalVideos(renderer, scene) {
    mediaLayersOf(scene).forEach((layer) => {
      const el = renderer.elementFor ? renderer.elementFor(layer.id) : null;
      const video = !el ? null
        : (el.tagName === 'VIDEO' || el.tagName === 'AUDIO' ? el
          : el.querySelector && el.querySelector('video,audio'));
      if (video) {
        try { video.currentTime = Math.max(0, layer.trimIn || 0); } catch (_e) { /* 未就绪忽略 */ }
      }
    });
  }
  /**
   * 传输控制（单一权威）：scope='canvas'|'program'|'all'。
   * 暂停 = 置暂停标志，渲染器硬暂停+静音全部媒体（含音乐/延续池/输出窗口），
   * 不是只停某一个图层——这是「暂停了还有声音」bug 的根治。
   * 实时模式画布即输出，两边同步；预编模式画布传输只动预编，不碰输出。
   */
  function setAllPlaying(playing, restart, scope, source) {
    if (!playing) finishMonitorTransition(); // 暂停立即结束转场并静音
    const realtime = state.settings.realtime;
    const doCanvas = scope === 'all' || scope === 'canvas' || realtime;
    const doProgram = scope === 'all' || scope === 'program' || realtime;
    if (doCanvas) {
      state.canvasPaused = !playing;
      if (playing) mediaLayersOf(state.previewScene).forEach((l) => { l.playing = true; });
      if (!playing) pauseSceneTimers(state.previewScene);
      else startSceneTimers(state.previewScene, !!restart);
    }
    if (doProgram) {
      const wasPaused = state.programPaused;
      state.programPaused = !playing;
      if (playing) mediaLayersOf(state.programSnapshot).forEach((l) => { l.playing = true; });
      if (!playing) pauseSceneTimers(state.programSnapshot);
      else if (!state.blackout) startSceneTimers(state.programSnapshot, !!restart);
      if (!playing && !wasPaused) {
        // 清单123 暂停同步：冻结主时钟在当前帧，恢复时以此续播，
        // 画布/输出/mpv 停在同一帧不各自漂。
        const mainP = L.mainVideoLayer
          ? L.mainVideoLayer(state.programSnapshot) : null;
        const elP = mainP ? mediaElementOf(programMediaRenderer(), mainP) : null;
        stampSyncClock(elP ? elP.currentTime - (mainP.trimIn || 0) : 0);
        if (state.syncClock) state.syncClock.playing = false;
      }
      if (playing && wasPaused && !restart) {
        // 暂停恢复：以监视器主视频当前时间为基准重新打点，各输出对齐
        const main = L.mainVideoLayer
          ? L.mainVideoLayer(state.programSnapshot) : null;
        const el = main ? mediaElementOf(programMediaRenderer(), main) : null;
        stampSyncClock(el ? el.currentTime - (main.trimIn || 0) : 0);
      }
    }
    renderMonitors();
    renderLayerProps();
    if (restart) {
      if (doCanvas) seekLocalVideos(previewRenderer, state.previewScene);
      if (doProgram) { seekLocalVideos(programMediaRenderer(), state.programSnapshot); seekEchoViews((state.programSnapshot.layers.find((l) => l.type === 'video') || {}).trimIn || 0, ''); }
    }
    if (doProgram) pushProgram(!!restart);
    touch({ realtime: false });
    logOp(source || '点击', playing ? '播放' : '暂停',
      state.programSnapshot ? state.programSnapshot.name : '', '成功');
  }
  $('btn-play-all').addEventListener('click', () => {
    setAllPlaying(true, false, 'canvas');
    setStatus('全部视频/音乐已播放。');
  });
  $('btn-stop-all').addEventListener('click', () => {
    setAllPlaying(false, true, 'canvas');
    setStatus('全部停止：已暂停并回到入点。');
  });
  $('btn-restart-all').addEventListener('click', () => {
    setAllPlaying(true, true, 'canvas');
    setStatus('全部视频/音乐已回到入点重新播放。');
  });

  /* ============================================================
     素材库（分组 / 导入 / 拖拽上屏与替换）
     ============================================================ */
  const MEDIA_DRAG_TYPE = 'application/x-stageplay-media';

  function addMediaPaths(paths) {
    const added = [];
    const duplicates = [];
    (paths || []).forEach((p) => {
      if (!p) return;
      const type = mediaTypeForPath(p);
      if (!type) return;
      const dup = L.findDuplicateMedia(state.media, { path: p });
      if (dup) { duplicates.push(dup); return; } // 同文件不重复导入
      const media = {
        id: L.uid('media'), name: L.fileNameOf(p), path: p,
        url: L.pathToFileUrl(p), type: type, groupId: '',
      };
      state.media.push(media);
      added.push(media);
    });
    added.duplicates = duplicates;
    if (duplicates.length) {
      showToast('素材已在列表里，未重复添加：' +
        duplicates.map((m) => m.name).join('、'));
    }
    if (added.length) {
      renderMedia();
      touch({ realtime: false });
      checkMissingFiles();
      added.forEach(probeMediaMeta);
    }
    return added;
  }
  const thumbProbing = new Set();
  function probeMediaMeta(m) {
    if (m.type === 'video' && m.url) {
      if (thumbProbing.has(m.id)) return;
      thumbProbing.add(m.id);
      const v = document.createElement('video');
      v.preload = 'auto'; v.muted = true; v.playsInline = true; v.src = m.url;
      let captured = false;
      const capture = () => {
        if (captured || !v.videoWidth) return;
        captured = true;
        try {
          const c = document.createElement('canvas');
          c.width = 192; c.height = Math.max(1, Math.round(192 * v.videoHeight / v.videoWidth));
          c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
          m.thumbnail = c.toDataURL('image/jpeg', 0.72); // 抓帧缩略图，不再黑块
        } catch (_e) { /* 抓帧失败保留 video 元素首帧 */ }
        thumbProbing.delete(m.id);
        renderMedia(); autosave();
      };
      v.addEventListener('loadedmetadata', () => {
        if (Number.isFinite(v.duration)) m.duration = v.duration;
        m.width = v.videoWidth; m.height = v.videoHeight;
        // 跳到 1 秒或 10% 处抓帧，避开黑场开头
        try { v.currentTime = Math.min(1, (v.duration || 0) * 0.1); }
        catch (_e) { capture(); }
        renderMedia(); autosave();
      });
      v.addEventListener('seeked', capture);
      v.addEventListener('error', () => thumbProbing.delete(m.id));
      setTimeout(capture, 4000); // seek 不回来也兜底抓当前帧
    } else if (m.type === 'audio' && m.url) {
      const a = document.createElement('audio');
      a.preload = 'metadata'; a.src = m.url;
      a.addEventListener('loadedmetadata', () => {
        if (Number.isFinite(a.duration)) m.duration = a.duration;
        renderMedia(); autosave();
      });
    } else if (m.type === 'image' && m.url) {
      const img = new Image();
      img.onload = () => { m.width = img.naturalWidth; m.height = img.naturalHeight; renderMedia(); autosave(); };
      img.src = m.url;
    }
  }
  function addMediaFilesBrowser(files) {
    // 浏览器预览：没有本地路径，用 blob URL 临时上屏（刷新后失效）
    const added = [];
    files.forEach((f) => {
      const type = mediaTypeForPath(f.name) ||
        (f.type.startsWith('video/') ? 'video'
          : f.type.startsWith('audio/') ? 'audio'
            : f.type.startsWith('image/') ? 'image'
              : (f.type === 'application/pdf' || /\.(ppt|pptx)$/i.test(f.name)) ? 'pdf' : null);
      if (!type) return;
      if (L.findDuplicateMedia(state.media, { name: f.name, size: f.size })) return;
      const media = {
        id: L.uid('media'), name: f.name, path: '', size: f.size,
        url: URL.createObjectURL(f), type: type, groupId: '',
      };
      state.media.push(media);
      added.push(media);
    });
    if (added.length) { renderMedia(); touch({ realtime: false }); added.forEach(probeMediaMeta); }
    return added;
  }
  // 清单70：素材面板已删，添加素材直接上画布（多选依次加，已有文件也照加图层）
  function addMediaListToCanvas(list) {
    let n = 0;
    (list || []).forEach((m) => { if (addLayerFromMedia(m, null)) n += 1; });
    return n;
  }
  async function importMedia() {
    if (api && api.importMedia) {
      const paths = await api.importMedia();
      if (paths && paths.length) {
        const added = addMediaPaths(paths);
        const all = added.concat(added.duplicates || []);
        const n = addMediaListToCanvas(all);
        setStatus(n
          ? '已把 ' + n + ' 个素材放到画布上。'
          : '没有可导入的视频/音乐/图片/PDF/PPT 文件。');
      }
    } else {
      $('file-import-fallback').click();
    }
  }
  $('file-import-fallback').addEventListener('change', (e) => {
    const added = addMediaFilesBrowser([...e.target.files]);
    e.target.value = '';
    const n = addMediaListToCanvas(added);
    setStatus(n
      ? '已把 ' + n + ' 个素材放到画布上（浏览器预览临时文件，刷新后失效）。'
      : '没有可导入的视频/音乐/图片/PDF/PPT 文件。');
  });

  let missingCheckSeq = 0;
  function checkMissingFiles() {
    const seq = ++missingCheckSeq;
    const pathSet = new Set(state.media.map((m) => m.path).filter(Boolean));
    const collect = (scene) => ((scene && scene.layers) || []).forEach((layer) => {
      const p = layer.src && L.fileUrlToPath ? L.fileUrlToPath(layer.src) : null;
      if (p) pathSet.add(p);
      (layer.items || []).forEach((item) => {
        const ip = item.src && L.fileUrlToPath ? L.fileUrlToPath(item.src) : null;
        if (ip) pathSet.add(ip);
      });
    });
    state.scenes.forEach(collect); collect(state.previewScene); collect(state.programSnapshot);
    const paths = [...pathSet];
    if (!api || !api.checkFiles || !paths.length) return;
    Promise.resolve(api.checkFiles(paths)).then((result) => {
      if (!result || seq !== missingCheckSeq) return;
      const before = state.missingPaths || new Set();
      const next = new Set(paths.filter((p) => result[p] === false));
      const newly = [...next].filter((p) => !before.has(p));
      const recovered = [...before].filter((p) => !next.has(p));
      state.missingPaths = next;
      if (newly.length || recovered.length) { renderMedia(); renderPresets(); }
      if (newly.length) {
        const names = newly.map((p) => L.fileNameOf ? L.fileNameOf(p) : p);
        const msg = '素材缺失：' + names.join('、') +
          '（U盘可能已拔掉或文件被移动），相关预案已标红，文件菜单可批量重新链接。';
        showToast(msg);
        setStatus(msg);
        logOp('系统', '素材缺失', names.join('、'), 'U盘拔掉/文件找不到');
      } else if (recovered.length && !next.size) {
        setStatus('素材已找回，缺失提示已清除。');
      }
    }).catch(() => { /* 检查失败不打扰操作 */ });
  }

  // 清单165 U盘拔掉后预案要提示素材缺失：定时复查文件还在不在
  setInterval(checkMissingFiles, 3000);
  window.addEventListener('focus', checkMissingFiles);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkMissingFiles();
  });

  /**
   * 批量重新链接：选文件夹后按文件名匹配丢失素材，更新素材库路径，
   * 并同步所有预案/画布/节目里引用该素材的图层 src，预案引用不断。
   */
  async function relinkMissingMedia() {
    const missing = state.media.filter((m) => m.path && state.missingPaths.has(m.path));
    if (!missing.length) {
      showToast('没有丢失的素材，不需要重新链接');
      return;
    }
    if (!api || !api.pickRelinkFolder) {
      setStatus('批量重新链接需要在 Windows 桌面版里选文件夹使用。');
      return;
    }
    const picked = await api.pickRelinkFolder();
    if (!picked) return;
    const result = L.matchRelink(missing.map((m) => m.path), picked.files || []);
    let fixed = 0;
    missing.forEach((m) => {
      const newPath = result.matched[m.path];
      if (!newPath) return;
      const oldPath = m.path;
      m.path = newPath;
      m.url = L.pathToFileUrl(newPath);
      state.missingPaths.delete(oldPath);
      const fixLayers = (scene) => {
        ((scene && scene.layers) || []).forEach((layer) => {
          if (layer.mediaId === m.id ||
              (L.fileUrlToPath && L.fileUrlToPath(layer.src || '') === oldPath)) {
            layer.src = m.url;
            layer.mediaId = m.id;
          }
          (layer.items || []).forEach((item) => {
            if (L.fileUrlToPath && L.fileUrlToPath(item.src || '') === oldPath) {
              item.src = m.url;
            }
          });
        });
      };
      state.scenes.forEach(fixLayers);
      fixLayers(state.previewScene);
      fixLayers(state.programSnapshot);
      fixed += 1;
    });
    renderMedia();
    renderPresets();
    renderMonitors();
    touch({ realtime: false });
    checkMissingFiles();
    const still = result.stillMissing.length;
    const msg = '重新链接完成：找回 ' + fixed + ' 个' +
      (still ? '，仍有 ' + still + ' 个找不到（' +
        result.stillMissing.map((x) => L.fileNameOf(x)).join('、') + '）' : '，全部找回');
    showToast(msg);
    setStatus(msg + '。');
    logOp('点击', '批量重新链接', picked.dir || '', msg);
  }
  async function openMediaFileLocation(media) {
    // 清单140：此前调用了未定义的函数，点了没反应；现在真正调主进程
    const p = (media && media.path) ||
      (media && media.url && L.fileUrlToPath ? L.fileUrlToPath(media.url) : '');
    if (!p) { showToast('这个图层没有源文件路径'); return; }
    if (!api || !api.showItemInFolder) {
      showToast('打开文件位置需要在 Windows 桌面版使用：' + p);
      setStatus('源文件：' + p);
      return;
    }
    try {
      const result = await api.showItemInFolder(p);
      if (result && result.ok) {
        setStatus('已在资源管理器打开并选中：' + p);
      } else {
        showToast('源文件找不到：' + p);
        setStatus('打开文件位置失败，源文件找不到：' + p + '。可在文件菜单批量重新链接。');
        if (state.missingPaths) state.missingPaths.add(p);
        renderPresets();
      }
    } catch (err) {
      showToast('打开文件位置失败：' + (err && err.message ? err.message : err));
    }
  }
  function openLayerFileLocation(layer) {
    const media = state.media.find((m) => m.id === layer.mediaId) ||
      state.media.find((m) => m.url && m.url === layer.src) ||
      state.media.find((m) => m.path && layer.src &&
        L.fileUrlToPath && L.fileUrlToPath(layer.src) === m.path);
    if (media) { openMediaFileLocation(media); return; }
    const p = layer.src && L.fileUrlToPath ? L.fileUrlToPath(layer.src) : '';
    if (p) { openMediaFileLocation({ name: layer.name, path: p }); return; }
    showToast(layer.type === 'web' ? '网页图层没有本地文件，网址在右侧参数里' : '这个图层没有源文件（文字/色块/小工具）');
  }
  function renderMedia() { /* 清单70：素材面板已删，素材数据仍随工程保存兼容旧工程 */ }
  function addLayerFromMedia(m, point) {
    if (blackoutEditBlocked()) return null;
    let rect;
    if (m.type === 'audio') {
      // 清单117：音乐拖哪落哪（鼠标点为框中心），2:1 框；
      // 没落点（菜单添加）放画布左下并逐首错开。
      const audioCount = state.previewScene.layers
        .filter((l) => l.type === 'audio').length;
      const w = Math.min(640, Math.max(360, state.canvas.width * 0.36));
      const h = Math.round(w / 2);
      rect = point
        ? { x: Math.round(point.x - w / 2), y: Math.round(point.y - h / 2),
            width: Math.round(w), height: h }
        : { x: 40 + audioCount * 36,
            y: Math.max(0, state.canvas.height - h - 40 - audioCount * 36),
            width: Math.round(w), height: h };
    } else {
      // 清单88：落点所在屏幕就铺满该屏幕；已有框就吸附已有框；
      // 都没有才铺满画布。不用手动调。拖到已有图层上替换保留原框。
      rect = L.rectForNewMedia(state.canvas, state.screens,
        state.previewScene.layers, point);
    }
    // 清单134：同素材第二次拖入若与已有同源图层完全重叠，错开一点，
    // 不然盖在下面看着像没显示；新图层 id 独立、各自解码/出画面。
    if (m.type !== 'audio') {
      const overlap = state.previewScene.layers.filter((l) =>
        l.src === m.url && Math.abs(l.x - rect.x) < 2 &&
        Math.abs(l.y - rect.y) < 2 &&
        Math.abs(l.width - rect.width) < 2 &&
        Math.abs(l.height - rect.height) < 2).length;
      if (overlap) { rect.x += 40 * overlap; rect.y += 40 * overlap; }
    }
    const layer = ensureLayerDefaults(L.createLayer(m.type, state.canvas, Object.assign({
      name: m.name, src: m.url, mediaId: m.id, duration: m.duration || 0,
    }, rect)));
    if (!state.settings.realtime) layer.playing = false; // 清单82 预编拉素材不自动播放
    notePendingDefaultName(m); // 清单74
    state.previewScene.layers.push(layer);
    state.selectedLayerId = layer.id;
    // 音频策略：音乐成为主声音（视频自动静音）；第一个视频有声，后加的静音
    if (L.designateNewAudioLayer) {
      L.designateNewAudioLayer(state.previewScene, layer, allowMultiAudio());
    }
    if (m.type === 'audio') {
      setStatus('音乐「' + m.name + '」已加入预案' +
        (layer.muted ? '（已有音乐在响，默认静音，点图层旁喇叭可切换）'
          : '并设为主声音，视频声音已自动静音') +
        (state.settings.realtime ? '，正在播放。' : '（预编中，不自动播放，点「预编到输出」播放）。'));
    } else {
      setStatus('已把「' + m.name + '」放到画布上' +
        (m.type === 'video' && layer.muted && !allowMultiAudio()
          ? '（已有主声音，此视频默认静音，点图层旁喇叭可切换）' : '') +
        (state.settings.realtime ? '，正在播出。' : '（预编中，不自动播放，点「预编到输出」播出）。'));
    }
    renderLayers(); renderLayerProps(); renderMonitors(); touch();
    return layer;
  }
  function replaceLayerWithMedia(layer, m) {
    if (blackoutEditBlocked()) return false;
    if (layer.locked) {
      setStatus('图层「' + layer.name + '」已锁定，不能替换素材。');
      return false;
    }
    const wasSound = state.previewScene.soundLayerId === layer.id;
    layer.type = m.type;
    layer.src = m.url;
    layer.name = m.name;
    layer.mediaId = m.id;
    layer.duration = m.duration || 0;
    if (m.type === 'audio') layer.height = Math.round(layer.width / 2);
    ensureLayerDefaults(layer);
    // 清单82：预编替换素材也不自动播放；实时才自动播
    if (m.type === 'video' || m.type === 'audio') {
      layer.playing = !!state.settings.realtime;
    }
    notePendingDefaultName(m); // 清单74
    if (L.isAudioLayer && L.isAudioLayer(layer)) {
      if (wasSound) state.previewScene.soundLayerId = layer.id;
      else if (L.designateNewAudioLayer) {
        L.designateNewAudioLayer(state.previewScene, layer, allowMultiAudio());
      }
      normalizeAudio(state.previewScene);
    }
    state.selectedLayerId = layer.id;
    setStatus('已用「' + m.name + '」替换图层素材（位置大小不变）。');
    renderLayers();
    renderLayerProps();
    renderMonitors();
    touch();
    return true;
  }
  function dropMediaAtPoint(m, point) {
    const target = topLayerAt(point);
    const compatible = target && !target.locked &&
      ((m.type === 'audio' && target.type === 'audio') ||
       (m.type !== 'audio' && ['video', 'image', 'pdf'].includes(target.type)));
    if (compatible) replaceLayerWithMedia(target, m);
    else addLayerFromMedia(m, point);
  }

  /* 文件/文件夹拖入：递归遍历目录条目 */
  function readEntryFiles(entry) {
    return new Promise((resolve) => {
      if (!entry) { resolve([]); return; }
      if (entry.isFile) {
        entry.file((f) => resolve([f]), () => resolve([]));
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const all = [];
        const readBatch = () => {
          reader.readEntries((entries) => {
            if (!entries.length) {
              Promise.all(all.map(readEntryFiles))
                .then((nested) => resolve(nested.flat()));
              return;
            }
            all.push(...entries);
            readBatch();
          }, () => resolve([]));
        };
        readBatch();
      } else resolve([]);
    });
  }
  async function collectDroppedFiles(dataTransfer) {
    const items = [...(dataTransfer.items || [])];
    const entries = items
      .map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null))
      .filter(Boolean);
    if (entries.length) {
      const nested = await Promise.all(entries.map(readEntryFiles));
      return nested.flat();
    }
    return [...(dataTransfer.files || [])];
  }
  async function handleDroppedFiles(files, point) {
    if (!files.length) return;
    let added = [];
    let hadPaths = false;
    if (api && api.pathForFile) {
      const paths = files.map((f) => api.pathForFile(f)).filter(Boolean);
      hadPaths = paths.length > 0;
      added = addMediaPaths(paths);
      if (!added.length && added.duplicates && added.duplicates.length) {
        // 拖的是已有文件：直接用已有素材上画布，不再重复建一条
        if (point) dropMediaAtPoint(added.duplicates[0], point);
        else addMediaListToCanvas(added.duplicates);
        return;
      }
    }
    if (!added.length && !hadPaths) added = addMediaFilesBrowser(files);
    if (!added.length) {
      const existing = files.map((f) => state.media.find((m) => m.name === f.name)).find(Boolean);
      if (existing) {
        if (point) dropMediaAtPoint(existing, point);
        else addLayerFromMedia(existing, null);
        return;
      }
      setStatus('拖入的文件里没有可导入的视频/音乐/图片/PDF/PPT。');
      return;
    }
    if (point) {
      dropMediaAtPoint(added[0], point);
      addMediaListToCanvas(added.slice(1));
    } else addMediaListToCanvas(added);
    setStatus('已把 ' + added.length + ' 个素材放到画布上。');
  }
  function draggedMediaId(dataTransfer) {
    if (!dataTransfer) return '';
    try {
      return dataTransfer.getData(MEDIA_DRAG_TYPE) || '';
    } catch (_e) { return ''; }
  }
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (draggedMediaId(e.dataTransfer)) return; // 内部拖拽由目标区域处理
    collectDroppedFiles(e.dataTransfer).then((files) => handleDroppedFiles(files, null));
  });
  const previewMonitor = $('preview-monitor');
  previewMonitor.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    previewMonitor.classList.add('drop-over');
    $('preview-drop-hint').classList.remove('hidden');
  });
  previewMonitor.addEventListener('dragleave', () => {
    previewMonitor.classList.remove('drop-over');
    $('preview-drop-hint').classList.add('hidden');
  });
  previewMonitor.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    previewMonitor.classList.remove('drop-over');
    $('preview-drop-hint').classList.add('hidden');
    const point = canvasPointFromEvent(e);
    const mediaId = draggedMediaId(e.dataTransfer) ||
      (e.dataTransfer.getData('text/plain') || '');
    const media = state.media.find((m) => m.id === mediaId);
    if (media) { dropMediaAtPoint(media, point); return; }
    collectDroppedFiles(e.dataTransfer).then((files) => handleDroppedFiles(files, point));
  });

  /* ============================================================
     预案（缩略图网格 + 分组 + 主 KV）
     ============================================================ */
  function loadPreview(scene, opts) {
    const options = opts || {};
    if (!scene) return false;
    if (!options.force && scene.id !== state.previewSceneId && isPreviewDirty()) {
      if (!window.confirm('画布里有未保存回预案的修改，切换预案将丢弃。继续吗？（先点「保存预案」或右键「更新预案」可保留）')) {
        return false;
      }
    }
    state.webInteractLayerId = null; // 清单150 换预案退出网页操作
    state.previewScene = L.clone(scene);
    ensureSceneDefaults(state.previewScene);
    resetSceneTimers(state.previewScene);
    state.previewSceneId = scene.id;
    state.selectedPresetId = scene.id;
    if (scene.groupId) state.activePresetGroupId = scene.groupId;
    state.presetParamsOnly = true; // 点预案先看上面三项，点图层看下面
    state.selectedLayerId = null;
    if (!state.settings.realtime) {
      // 清单82：预编点预案不自动播放，停在入点排版/存预案
      state.canvasPaused = true;
      previewRestartPending = true;
      resetSceneTimers(state.previewScene);
    } else {
      previewRestartPending = true; // 点预案：画布视频/音乐从入点重播
    }
    ensureThumbnailSoon(scene);
    if (!options.quiet) {
      setStatus(scene.id === state.programSceneId
        ? '已选中正在播的预案「' + scene.name + '」载入画布编辑；画布改动不上屏，点更新预案才写入、双击播保存版。'
        : '已选中预案「' + scene.name + '」载入画布编辑，输出保持原样；双击或点左下播放标播出。');
    }
    renderPresets();
    renderLayers();
    renderLayerProps();
    renderMonitors();
    touch({ realtime: false });
    return true;
  }
  /** 清单100：实时单击只选中，不载入画布；画布与输出保持一致，编辑去预编 */
  function selectPresetOnly(scene) {
    if (!scene) return;
    state.selectedPresetId = scene.id;
    // 点预案：参数显示媒体名称/快捷键/播完动作，基础参数以下
    // 先不显示；点画布图层才显示下面（Zhang 2026-12-27）。
    state.presetParamsOnly = true;
    state.selectedLayerId = null; // 点预案先看上面三项，点图层看下面
    renderPresets();
    renderLayers();
    renderLayerProps();
    syncV5Chrome();
    setStatus('已选中预案「' + scene.name +
      '」：画布与输出保持一致；双击播出，要编辑切到预编模式。');
  }
  function selectedScene() {
    return state.scenes.find((s) => s.id === state.selectedPresetId) || null;
  }
  function recallScene(scene, source, action, force) {
    if (!scene) return Promise.resolve(false);
    if (!state.settings.realtime && !force) {
      // 清单82：预编模式点击/双击/播放标预案都不自动播放，只载入排版
      loadPreview(scene);
      setStatus('预编模式：已载入预案「' + scene.name +
        '」排版，未播出；点「预编到输出」才推送。');
      return Promise.resolve(false);
    }
    // 快捷键/方向键播出后释放焦点：选中框/输入框不带走键盘，
    // 连按方向键可一直翻预案，不用鼠标点回来（Zhang 反馈）
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae.blur) ae.blur();
    return requestSwitch({
      scene: scene, source: source || '点击',
      action: action || '切预案', exitBlackout: true,
    });
  }
  // v0.7.0：主 KV 已删除（Zhang 定），默认就是预案 1；
  // 旧工程 mainKVSlots 数据保留兼容但不再有任何入口。
  function recallMainKV(index, source) {
    const scene = state.scenes[index];
    if (scene) recallScene(scene, source || '点击');
  }
  function renderMainKV() { /* 主 KV 入口已删除 */ }
  function syncMainKVFlags() {
    state.scenes.forEach((s) => { s.isMainKV = state.mainKVSlots.includes(s.id); });
  }

  function presetThumbHtml(scene) {
    const cw = state.canvas.width;
    if (L.isValidThumbnail(scene.thumbnail)) {
      return '<div class="preset-thumb"><img class="preset-thumb-img" src="' +
        scene.thumbnail + '" alt=""></div>';
    }
    const ch = state.canvas.height;
    const layers = scene.layers.map((l) => {
      const style = 'left:' + (l.x / cw * 100) + '%;top:' + (l.y / ch * 100) +
        '%;width:' + (l.width / cw * 100) + '%;height:' + (l.height / ch * 100) +
        '%;opacity:' + (l.visible ? (l.opacity == null ? 1 : l.opacity) : 0.25) +
        (l.rotation ? ';transform:rotate(' + l.rotation + 'deg)' : '');
      let inner = '';
      if (l.type === 'color') {
        inner = '<div style="width:100%;height:100%;background:' +
          (l.color2
            ? 'linear-gradient(135deg,' + escapeHtml(l.color) + ',' + escapeHtml(l.color2) + ')'
            : escapeHtml(l.color || '#333')) + '"></div>';
      } else if (l.type === 'image' && l.src) {
        inner = '<img src="' + escapeHtml(l.src) + '" alt="">';
      } else if (l.type === 'text' || l.type === 'widget') {
        const snippet = l.type === 'widget'
          ? (WIDGET_LABEL[l.widgetKind] || '小工具') +
            (l.widgetKind === 'subtitle' && l.text ? ' · ' + l.text : '')
          : (l.text || '');
        inner = '<div class="thumb-text" style="color:' +
          escapeHtml(l.fontColor || '#fff') + '">' + escapeHtml(snippet) + '</div>';
      } else {
        const label = { video: '🎬 ', pdf: 'PDF ', playlist: '☰ ', audio: '♪ ', web: '🌐 ' }[l.type] || '';
        inner = '<div class="thumb-placeholder">' + label + escapeHtml(l.name) + '</div>';
      }
      return '<div class="thumb-layer" style="' + style + '">' + inner + '</div>';
    }).join('');
    return '<div class="preset-thumb">' +
      layers + '</div>';
  }
  function presetGroupOptions(selectedId) {
    return '<option value=""' + (!selectedId ? ' selected' : '') + '>未分组</option>' +
      state.presetGroups.map((g) =>
        '<option value="' + escapeHtml(g.id) + '"' +
        (g.id === selectedId ? ' selected' : '') + '>' + escapeHtml(g.name) + '</option>'
      ).join('');
  }
  /** 右键「快捷键」：按键捕获绑定。Esc 取消，Delete/Backspace 清除，
      同一按键只归一个预案（旧绑定自动解绑），格子小标即时同步。 */
  const RESERVED_KEYS = ['Shift','Control','Alt','Meta',' ','Spacebar','PageDown','PageUp','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Enter','Tab','Escape','Delete','Backspace','Home','End'];
  function validShortcutKey(key) {
    if (!key || RESERVED_KEYS.includes(key)) return '';
    if (key.length === 1 && /[A-Za-z0-9]/.test(key)) return key.toUpperCase();
    if (/^F([1-9]|1[0-2])$/.test(key)) return key;
    return '';
  }
  function capturePresetShortcut(scene) {
    const old = document.getElementById('shortcut-capture');
    if (old) old.remove();
    const box = document.createElement('div');
    box.id = 'shortcut-capture';
    box.className = 'shortcut-capture';
    box.innerHTML = '<div class="shortcut-capture-title">给预案「' +
      escapeHtml(scene.name) + '」设置快捷键</div>' +
      '<div class="shortcut-capture-current">当前：' +
      (scene.shortcut ? escapeHtml(L.shortcutBadgeText(scene)) : '未绑定') + '</div>' +
      '<div class="shortcut-capture-hint">直接按键盘上的字母 / 数字 / F 键绑定；' +
      'Delete 清除，Esc 取消</div>';
    document.body.appendChild(box);
    const done = () => {
      document.removeEventListener('keydown', onKey, true);
      box.remove();
    };
    const onKey = (e) => {
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') { done(); return; }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        L.assignShortcut(state.scenes, scene.id, '');
        if (scene.id === state.previewSceneId) state.previewScene.shortcut = '';
        done(); renderPresets(); touch({ realtime: false });
        setStatus('预案「' + scene.name + '」快捷键已清除。');
        return;
      }
      if (e.isComposing || e.keyCode === 229) return;
      const key = validShortcutKey(e.key);
      if (!key) { setStatus('这个键不能绑，换个字母 / 数字 / F 键。'); return; }
      const cleared = L.assignShortcut(state.scenes, scene.id, key);
      if (scene.id === state.previewSceneId) state.previewScene.shortcut = key;
      if (cleared && cleared.id === state.previewSceneId && scene.id !== state.previewSceneId) {
        state.previewScene.shortcut = '';
      }
      done(); renderPresets(); touch({ realtime: false });
      setStatus('预案「' + scene.name + '」快捷键已设为 ' + key +
        (cleared ? '（原预案「' + cleared.name + '」已自动解绑）' : '') + '。');
    };
    document.addEventListener('keydown', onKey, true);
  }
  /* 清单110 快捷键设置：点开后直接点预案框、按按键设定，不用列表、
     不用逐个右键。一键一预案后设为准，Delete 清除，Esc 退出。 */
  let shortcutSetMode = false;
  let shortcutSetTargetId = null;
  function setShortcutSetMode(on) {
    shortcutSetMode = !!on;
    if (!shortcutSetMode) shortcutSetTargetId = null;
    document.body.classList.toggle('shortcut-set-mode', shortcutSetMode);
    const btn = $('btn-shortcut-set');
    if (btn) {
      btn.classList.toggle('active', shortcutSetMode);
      btn.textContent = shortcutSetMode ? '快捷键设置中…点此退出' : '快捷键设置';
    }
    renderPresets();
    setStatus(shortcutSetMode
      ? '快捷键设置：直接点一个预案框，再按键盘按键就设好；Delete 清除，Esc 退出。'
      : '已退出快捷键设置。');
  }
  function applyShortcutKey(scene, key) {
    const cleared = L.assignShortcut(state.scenes, scene.id, key);
    if (scene.id === state.previewSceneId) state.previewScene.shortcut = key;
    if (cleared && cleared.id === state.previewSceneId &&
        scene.id !== state.previewSceneId) {
      state.previewScene.shortcut = '';
    }
    renderPresets(); touch({ realtime: false });
    setStatus(key
      ? '预案「' + scene.name + '」快捷键已设为 ' + key +
        (cleared ? '（原预案「' + cleared.name + '」已自动解绑）' : '') +
        '。再按别的键就改，点下一个预案框换一个，Esc 退出。'
      : '预案「' + scene.name + '」快捷键已清除。可继续点下一个，Esc 退出。');
  }
  /* 参数里快捷键：点框直接按键，不用再点旁边的「设置」
     （Zhang 2026-12-27）。按 1 再按 2 直接改成 2；Delete 清除，
     Esc 或点别处完成。框里不放小字提示。 */
  function bindShortcutValue(el, scene) {
    if (!el || !scene) return;
    el.addEventListener('click', () => {
      if (el.dataset.capturing) return;
      el.dataset.capturing = '1';
      el.classList.add('capturing');
      const paint = () => {
        el.textContent = scene.shortcut
          ? L.shortcutBadgeText(scene) : '按按键';
      };
      paint();
      setStatus('给预案「' + scene.name +
        '」设快捷键：直接按键盘按键，再按别的键就改，Delete 清除，Esc 完成。');
      const done = () => {
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('pointerdown', onAway, true);
        delete el.dataset.capturing;
        el.classList.remove('capturing');
        renderLayerProps();
      };
      const onAway = (e) => { if (e.target !== el) done(); };
      const onKey = (e) => {
        if (!el.isConnected) { done(); return; }
        e.preventDefault(); e.stopPropagation();
        if (e.key === 'Escape' || e.key === 'Enter') { done(); return; }
        if (e.key === 'Delete' || e.key === 'Backspace') {
          L.assignShortcut(state.scenes, scene.id, '');
          if (scene.id === state.previewSceneId) {
            state.previewScene.shortcut = '';
          }
          paint(); renderPresets(); touch({ realtime: false });
          setStatus('预案「' + scene.name + '」快捷键已清除。');
          return;
        }
        if (e.isComposing || e.keyCode === 229) return;
        const key = validShortcutKey(e.key);
        if (!key) {
          setStatus('这个键不能绑，换个字母 / 数字 / F 键。');
          return;
        }
        const cleared = L.assignShortcut(state.scenes, scene.id, key);
        if (scene.id === state.previewSceneId) {
          state.previewScene.shortcut = key;
        }
        if (cleared && cleared.id === state.previewSceneId &&
            scene.id !== state.previewSceneId) {
          state.previewScene.shortcut = '';
        }
        paint(); renderPresets(); touch({ realtime: false });
        setStatus('预案「' + scene.name + '」快捷键已设为 ' + key +
          (cleared ? '（原预案「' + cleared.name + '」已自动解绑）' : '') +
          '。再按别的键就改，Esc 完成。');
      };
      document.addEventListener('keydown', onKey, true);
      document.addEventListener('pointerdown', onAway, true);
    });
  }
  function buildPresetCard(scene) {
    const card = document.createElement('div');
    const isMissing = L.sceneMissingMedia
      ? L.sceneMissingMedia(scene, state.media, state.missingPaths) : false;
    card.className = 'preset-card' + (isMissing ? ' is-missing' : '') +
      (shortcutSetMode && scene.id === shortcutSetTargetId
        ? ' shortcut-target' : '') +
      (scene.id === (state.selectedPresetId || state.previewSceneId)
        ? ' is-preview' : '') +
      (scene.id === state.programSceneId ? ' is-program' : '');
    card.dataset.sceneId = scene.id;
    card.tabIndex = 0; card.setAttribute('role', 'button');
    card.setAttribute('aria-label', '预案 ' + scene.name);
    card.setAttribute('aria-current', scene.id === state.programSceneId ? 'true' : 'false');
    const presetIndex = state.scenes.indexOf(scene);
    card.title = isMissing ? '素材缺失：文件找不到，文件菜单可批量重新链接' : '实时单击只选中 · 预编单击载入排版 · 双击播出 · 拖拽排序 · 右键更多';
    const kvBadges = '';
    const videoCount = scene.layers.filter((l) =>
      l.type === 'video' || l.type === 'playlist').length;
    const shortcutBadge = L.shortcutBadgeText(scene);
    // 格子左上状态小图标：声音/快捷键/音乐/播完动作（清单147 加回）
    const endIcon = L.presetEndActionIcon ? L.presetEndActionIcon(scene) : null;
    const soundLayer = scene.layers.find((l) => l.id === scene.soundLayerId);
    const hasSound = !!(soundLayer && !soundLayer.muted);
    const hasMusic = scene.layers.some((l) => l.type === 'audio');
    const statusIcons = '<span class="preset-status-icons">' +
      '<span class="preset-status-icon' + (hasSound ? '' : ' icon-muted') +
        '" title="' + (hasSound ? '有声音' : '静音') + '">' +
        speakerIcon(!hasSound) + '</span>' +
      (shortcutBadge
        ? '<span class="preset-status-icon icon-shortcut" title="快捷键 ' +
          escapeHtml(shortcutBadge) + '">' + escapeHtml(shortcutBadge) + '</span>'
        : '') +
      (hasMusic
        ? '<span class="preset-status-icon" title="含音乐图层">♪</span>' : '') +
      (endIcon
        ? '<span class="preset-status-icon icon-end-action" data-end-action="' + endIcon.type +
          '" title="' + endIcon.label + '">' + endIcon.icon + '</span>' : '') +
      '</span>' +
      ((scene.id === (state.selectedPresetId || state.previewSceneId) || scene.id === state.programSceneId)
        ? '<span class="preset-corner"></span>' : '');
    card.innerHTML = presetThumbHtml(scene) + statusIcons +
      (shortcutSetMode
        ? '<span class="preset-shortcut-hint">' +
          (scene.id === shortcutSetTargetId
            ? '按按键设定 · Delete 清除'
            : (scene.shortcut ? '当前 ' + escapeHtml(L.shortcutBadgeText(scene))
              : '点这里设快捷键')) + '</span>'
        : '') +
      '<button class="preset-play-badge" title="播放此预案" aria-label="播放此预案">▶</button>' +
      (scene.id === state.programSceneId ? '<span class="preset-live-badge">● 播出中</span>' : '') +
      (isMissing ? '<span class="preset-missing-badge">素材缺失</span>' +
        '<span class="preset-missing-mark" title="素材缺失">!</span>' : '') +
      '<div class="preset-name-row"><span class="preset-num">' +
        String(presetIndex + 1).padStart(2, '0') + '</span>' +
        '<span class="preset-name" title="' + escapeHtml(scene.name) + '">' + escapeHtml(scene.name) + '</span>' +
        kvBadges +
        '<span class="tag tag-dirty hidden">● 未保存</span></div>' +
      '<div class="preset-meta">' + scene.layers.length + ' 个图层 · ' + videoCount + ' 路视频</div>' +
      ''

    card.draggable = !shortcutSetMode;
    card.addEventListener('mouseenter', () => schedulePresetPreload(scene));
    // 清单100：实时单击只选中不载入画布；预编单击载入排版不播出；
    // 双击直接播放；播放标点按直接播放。
    card.addEventListener('click', (e) => {
      if (shortcutSetMode) {
        e.preventDefault(); e.stopPropagation();
        shortcutSetTargetId = scene.id;
        state.selectedPresetId = scene.id;
        renderPresets(); syncV5Chrome();
        setStatus('给预案「' + scene.name +
          '」设快捷键：直接按键盘按键，Delete 清除，Esc 退出。');
        return;
      }
      if (e.target.closest('.preset-play-badge')) return;
      if (state.settings.realtime) { selectPresetOnly(scene); return; }
      if (scene.id === state.previewSceneId) {
        state.selectedPresetId = scene.id; renderPresets(); return;
      }
      loadPreview(scene);
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); recallScene(scene, '键盘'); }
      if (e.key === ' ') { e.preventDefault(); card.click(); }
    });
    card.addEventListener('dblclick', (e) => {
      if (shortcutSetMode) { e.preventDefault(); return; }
      if (e.target.closest('.preset-play-badge')) return;
      recallScene(scene, '双击');
    });
    const playBadge = card.querySelector('.preset-play-badge');
    if (playBadge) {
      playBadge.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        recallScene(scene, '点击');
      });
      playBadge.addEventListener('dblclick', (e) => e.stopPropagation());
    }
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/x-stageplay-preset', scene.id);
      e.dataTransfer.effectAllowed = 'move';
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => card.classList.remove('dragging'));
    card.addEventListener('dragover', (e) => {
      if (e.dataTransfer.types.includes('text/x-stageplay-preset')) e.preventDefault();
    });
    card.addEventListener('drop', (e) => {
      const draggedId = e.dataTransfer.getData('text/x-stageplay-preset');
      if (!draggedId || draggedId === scene.id) return;
      e.preventDefault(); e.stopPropagation();
      const from = state.scenes.findIndex((sc) => sc.id === draggedId);
      let to = state.scenes.findIndex((sc) => sc.id === scene.id);
      const rect = card.getBoundingClientRect();
      if (e.clientX > rect.left + rect.width / 2 && from > to) to += 1;
      if (e.clientX <= rect.left + rect.width / 2 && from < to) to -= 1;
      L.reorderItem(state.scenes, from, Math.max(0, Math.min(state.scenes.length - 1, to)));
      renderPresets(); touch({ realtime: false });
      setStatus('预案顺序已调整。');
    });
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      // 清单113：预案右键不再有播完动作（改到图层上）
      const groupChildren = state.presetGroups.map((g) => ({
          label: (scene.groupId === g.id ? '✓ ' : '　') + g.name,
          action: () => {
            scene.groupId = g.id; renderPresets();
            touch({ realtime: false });
            setStatus('预案「' + scene.name + '」已移入分组「' + g.name + '」。');
          },
        }));
      showContextMenu([
        { label: '更新预案', action: () => updatePreset(scene) },
        { label: '重命名', action: () => {
          askText('预案名称', scene.name, (name) => {
            if (name && name.trim()) {
              scene.name = name.trim();
              scene.nameEdited = true;
              if (scene.id === state.previewSceneId) {
                state.previewScene.name = scene.name;
                state.previewScene.nameEdited = true;
                delete state.previewScene.pendingDefaultName;
              }
              renderPresets(); renderMonitors(); touch({ realtime: false });
            }
          });
        } },
        { label: '快捷键' + (scene.shortcut ? '（当前 ' +
            L.shortcutBadgeText(scene) + '）' : ''),
          action: () => capturePresetShortcut(scene) },
        { label: '移入分组', children: groupChildren },
        { divider: true },
        { label: '删除预案', danger: true, action: () => deleteScene(scene) },
      ], e.clientX, e.clientY);
    });
    return card;
  }
  function deleteScene(scene) {
    if (!window.confirm('删除预案「' + scene.name + '」？')) return;
    state.scenes = state.scenes.filter((s) => s.id !== scene.id);
    state.cues = state.cues.filter((c) => c.sceneId !== scene.id);
    state.mainKVSlots = state.mainKVSlots.map((id) => (id === scene.id ? null : id));
    syncMainKVFlags();
    if (state.programSceneId === scene.id) {
      const next = state.scenes[0];
      if (next) { state.programSceneId = next.id; state.programSnapshot = L.clone(next); }
      else { state.programSceneId = null; state.programSnapshot = { id: '', name: '', layers: [] }; }
    }
    if (state.selectedPresetId === scene.id) state.selectedPresetId = state.previewSceneId;
    if (state.previewSceneId === scene.id) {
      if (state.scenes.length) {
        loadPreview(state.scenes[0], { force: true, quiet: true });
      } else {
        state.previewScene = { id: L.uid('scene'), name: '预案 1', layers: [],
          groupId: '', isMainKV: false };
        state.previewSceneId = null;
        state.selectedLayerId = null;
        renderMonitors(); renderLayers(); renderLayerProps();
      }
    }
    setStatus('已删除预案「' + scene.name + '」。');
    renderPresets();
    renderMainKV();
    touch({ realtime: false });
  }
  function addSceneGroup() {
    // v0.7.0 根因修复：Electron 不支持 window.prompt，原来点了没反应
    askText('预案分组名称', '分组 ' + (state.presetGroups.length + 1), (name) => {
      if (!name || !name.trim()) return;
      const g = { id: L.uid('pgroup'), name: name.trim() };
      state.presetGroups.push(g);
      state.activePresetGroupId = g.id;
      renderPresets();
      touch({ realtime: false });
      setStatus('已新建分组「' + g.name + '」，右键预案「移入分组」可把预案放进来。');
    });
  }
  function renderPresetGroups() {
    const col = $('preset-groups');
    if (!col) return;
    col.innerHTML = '';
    // v0.8.0：只显示分组名，不显示数量；无全部预案/未分组
    state.presetGroups.forEach((g) => {
      const btn = document.createElement('button');
      btn.className = 'preset-group-btn' +
        (state.activePresetGroupId === g.id ? ' active' : '');
      btn.textContent = g.name + ' ▾';
      btn.addEventListener('click', () => {
        state.activePresetGroupId = g.id; renderPresets();
      });
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showContextMenu([
          { label: '重命名分组', action: () => {
            askText('分组名称', g.name, (name) => {
              if (name && name.trim()) {
                g.name = name.trim(); renderPresets();
                touch({ realtime: false });
              }
            });
          } },
          { label: '删除分组', danger: true, action: () => {
            // 清单105：删除分组不保留预案，分组和里面预案一起删
            if (state.presetGroups.length <= 1) {
              setStatus('至少保留一个分组。'); return;
            }
            const inGroup = state.scenes.filter((sc) => sc.groupId === g.id);
            if (!window.confirm('删除分组「' + g.name + '」？' +
                (inGroup.length
                  ? '里面 ' + inGroup.length + ' 个预案会一起删除，不保留。'
                  : ''))) return;
            const result = L.deletePresetGroup(
              state.presetGroups, state.scenes, g.id);
            state.presetGroups = result.groups;
            state.scenes = result.scenes;
            const removed = new Set(result.removedSceneIds);
            state.cues = state.cues.filter((c) => !removed.has(c.sceneId));
            state.mainKVSlots = state.mainKVSlots.map(
              (id) => (removed.has(id) ? null : id));
            syncMainKVFlags();
            if (removed.has(state.programSceneId)) state.programSceneId = null;
            if (removed.has(state.selectedPresetId)) {
              state.selectedPresetId = state.previewSceneId;
            }
            if (state.activePresetGroupId === g.id) {
              state.activePresetGroupId = state.presetGroups[0].id;
            }
            if (removed.has(state.previewSceneId)) {
              const next = state.scenes.find(
                (sc) => sc.groupId === state.activePresetGroupId) ||
                state.scenes[0];
              if (next) {
                loadPreview(next, { force: true, quiet: true });
              } else {
                state.previewScene = { id: L.uid('scene'), name: '预案 1',
                  layers: [], groupId: state.activePresetGroupId,
                  isMainKV: false };
                ensureSceneDefaults(state.previewScene);
                state.previewSceneId = null;
                state.selectedPresetId = null;
                state.selectedLayerId = null;
                renderMonitors(); renderLayers(); renderLayerProps();
              }
            }
            renderPresets(); touch({ realtime: false });
            setStatus('已删除分组「' + g.name + '」' +
              (inGroup.length ? '，里面预案一起删除。' : '。'));
          } },
        ], e.clientX, e.clientY);
      });
      col.appendChild(btn);
    });
    const add = document.createElement('button');
    add.className = 'preset-group-btn preset-group-add';
    add.textContent = '＋';
    add.title = '新建分组';
    add.setAttribute('aria-label', '新建分组');
    add.addEventListener('click', addSceneGroup);
    col.appendChild(add);
  }
  function renderPresets() {
    applyPresetCardSize();
    renderPresetGroups();
    const wrap = $('preset-list');
    wrap.innerHTML = '';
    if (!state.presetGroups.some((g) => g.id === state.activePresetGroupId)) {
      state.activePresetGroupId = state.presetGroups[0]
        ? state.presetGroups[0].id : null;
    }
    const scenes = state.scenes.filter(
      (sc) => sc.groupId === state.activePresetGroupId);
    // 清单98：空提示文字不要，只留保存预案格
    scenes.forEach((scene) => wrap.appendChild(buildPresetCard(scene)));
    const tile = document.createElement('button');
    tile.className = 'preset-card preset-new-tile preset-save-tile';
    tile.innerHTML = '<span class="preset-new-plus">＋ 保存预案</span>';
    tile.title = '保存预案：把当前画布存进这个空位（Ctrl+M）';
    tile.addEventListener('click', saveCanvasToSlot);
    wrap.appendChild(tile);
    const totalSlots = Math.max(18, Math.ceil((scenes.length + 1) / 9) * 9);
    for (let i = scenes.length + 1; i < totalSlots; i += 1) {
      const empty = document.createElement('button');
      empty.className = 'preset-card preset-empty-slot';
      empty.title = '空位：点击把当前画布保存到这里';
      empty.addEventListener('click', saveCanvasToSlot);
      wrap.appendChild(empty);
    }
    renderMainKV();
    const cp = $('current-preset-name');
    if (cp) cp.textContent = state.previewScene.name;
    updateDirtyUI();
  }
  /* v0.8.0 预案格子大小：标题栏滑杆/加减，格子保持 16:9，记在设置里 */
  function applyPresetCardSize() {
    const w = Math.max(80, Math.min(600,
      Math.round(state.settings.presetCardWidth || 208)));
    state.settings.presetCardWidth = w;
    const list = $('preset-list');
    if (list) list.style.setProperty('--preset-card-w', w + 'px');
    const range = $('preset-size-range');
    if (range && Number(range.value) !== w) range.value = w;
    const pct = (w - 80) / (600 - 80) * 100;
    if (range) range.style.backgroundImage =
      'linear-gradient(to right,#ff9f0a 0 ' + pct + '%,#48484a ' + pct + '% 100%)';
    const bubble = $('preset-size-bubble');
    if (bubble) { bubble.textContent = String(w); bubble.style.left = pct + '%'; }
    return w;
  }
  if ($('btn-shortcut-set')) {
    $('btn-shortcut-set').addEventListener('click', () =>
      setShortcutSetMode(!shortcutSetMode));
  }
  function setPresetCardWidth(w) {
    state.settings.presetCardWidth = w;
    applyPresetCardSize();
    persistSettings();
  }
  if ($('preset-size-range')) {
    $('preset-size-range').addEventListener('input', (e) => {
      setPresetCardWidth(Number(e.target.value));
    });
  }
  function savePreviewAsNewPreset(defaultName) {
    askText('预案名称', defaultName, (name) => {
    if (!name || !name.trim()) return null;
    const copy = ensureSceneDefaults(L.duplicateScene(state.previewScene, ''));
    copy.name = name.trim();
    copy.isMainKV = false;
    const src = sourceScene();
    copy.groupId = src ? src.groupId : '';
    state.scenes.push(copy);
    state.previewScene = L.clone(copy);
    state.previewSceneId = copy.id;
    state.selectedLayerId = null;
    renderPresets();
    renderLayers();
    renderLayerProps();
    renderMonitors();
    touch({ realtime: false });
    setStatus('已保存为预案「' + copy.name + '」，当前画布正在编辑它。');
    return copy;
    });
  }
  $('btn-save-as-preset').addEventListener('click', () => {
    const def = state.previewScene.pendingDefaultName ||
      L.defaultPresetName(state.previewScene, state.media) ||
      state.previewScene.name + ' 副本';
    savePreviewAsNewPreset(def);
  });
  $('btn-update-preset').addEventListener('click', savePreset);
  if ($('btn-save-preset-top')) {
    $('btn-save-preset-top').addEventListener('click', savePreset);
  }

  /* ============================================================
     图层列表与添加
     ============================================================ */
  function layerIcon(layer) {
    if (layer.type === 'widget') {
      return { subtitle: '字', clock: '🕐', countdown: '⏳', countup: '⏱' }[layer.widgetKind] || '▦';
    }
    return {
      video: '🎬', image: '🖼', color: '⬛', text: 'T', playlist: '☰', pdf: '📄', audio: '♪',
    }[layer.type] || '▦';
  }
  function renderLayers() {
    const list = $('layer-list');
    if (!list) return; // 清单93：图层列表模块已删，操作在画布右键/参数
    const scene = previewScene();
    list.innerHTML = '';
    if (!scene.layers.length) {
      list.innerHTML = ''; // 清单69：空图层提示块不显示
      return;
    }
    // 列表顶部 = 最上层
    [...scene.layers].reverse().forEach((layer) => {
      const item = document.createElement('div');
      item.className = 'layer-item' +
        (layer.id === state.selectedLayerId ? ' selected' : '') +
        (layer.visible ? '' : ' is-hidden');
      const isAudio = L.isAudioLayer && L.isAudioLayer(layer);
      const soundOn = isAudio && !layer.muted;
      item.innerHTML =
        '<span class="layer-type-icon">' + layerIcon(layer) + '</span>' +
        '<span class="layer-name" title="' + escapeHtml(layer.name) + '">' +
          escapeHtml(layer.name) + '</span>' +
        (layer.type === 'audio'
          ? '<span class="layer-meta">' +
            (layer.duration ? formatSec(layer.duration) + ' · ' : '') +
            (layer.playing ? '播放中' : '已暂停') + '</span>' : '') +
        (isAudio
          ? '<button class="icon-btn layer-sound-btn' + (soundOn ? ' sound-on' : '') +
            '" data-act="sound" title="' + (soundOn
              ? '主声音（正在出声）；点此全部静音'
              : '静音中；点此设为主声音（其他视频/音乐自动静音）') + '">' +
            speakerIcon(!soundOn) + '</button>' : '') +
        '<button class="icon-btn" data-act="top" title="置顶">⤒</button>' +
        '<button class="icon-btn" data-act="up" title="上移一层">▲</button>' +
        '<button class="icon-btn" data-act="down" title="下移一层">▼</button>' +
        '<button class="icon-btn" data-act="bottom" title="置底">⤓</button>' +
        '<button class="icon-btn' + (layer.visible ? ' active' : '') +
          '" data-act="eye" title="显示/隐藏">' + (layer.visible ? '👁' : '—') + '</button>' +
        '<button class="icon-btn' + (layer.locked ? ' active' : '') +
          '" data-act="lock" title="锁定/解锁">' + (layer.locked ? '🔒' : '🔓') + '</button>';
      item.addEventListener('click', (e) => {
        const act = e.target.dataset && e.target.dataset.act;
        if (act === 'up') L.moveLayer(scene.layers, layer.id, +1);
        else if (act === 'down') L.moveLayer(scene.layers, layer.id, -1);
        else if (act === 'top') L.moveLayerToEdge(scene.layers, layer.id, 'top');
        else if (act === 'bottom') L.moveLayerToEdge(scene.layers, layer.id, 'bottom');
        else if (act === 'eye') layer.visible = !layer.visible;
        else if (act === 'lock') layer.locked = !layer.locked;
        else if (act === 'sound') {
          if (L.toggleSceneSound) {
            L.toggleSceneSound(state.previewScene, layer.id, allowMultiAudio());
          }
          setStatus(layer.muted
            ? '「' + layer.name + '」已静音。'
            : '「' + layer.name + '」已设为主声音，其他视频/音乐自动静音。');
        }
        state.selectedLayerId = layer.id;
        renderLayers();
        renderLayerProps();
        renderMonitors();
        if (act) touch();
      });
      // 素材拖到图层行上 = 替换该图层素材
      item.addEventListener('dragover', (e) => {
        if (![...(e.dataTransfer.types || [])].includes(MEDIA_DRAG_TYPE)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        item.classList.add('drop-target');
      });
      item.addEventListener('dragleave', () => item.classList.remove('drop-target'));
      item.addEventListener('drop', (e) => {
        item.classList.remove('drop-target');
        const media = state.media.find((m) => m.id === draggedMediaId(e.dataTransfer));
        if (!media) return;
        e.preventDefault();
        e.stopPropagation();
        if ((media.type === 'audio') === (layer.type === 'audio')) {
          replaceLayerWithMedia(layer, media);
        } else {
          addLayerFromMedia(media, null);
        }
      });
      list.appendChild(item);
    });
    updatePerf();
  }

  function addLayer(layer, statusMsg) {
    if (blackoutEditBlocked()) return;
    ensureLayerDefaults(layer);
    if (!state.settings.realtime &&
        ['video', 'audio', 'playlist'].includes(layer.type)) {
      layer.playing = false; // 清单82
    }
    state.previewScene.layers.push(layer);
    if (L.designateNewAudioLayer) {
      L.designateNewAudioLayer(state.previewScene, layer, allowMultiAudio());
    }
    state.selectedLayerId = layer.id;
    renderLayers();
    renderLayerProps();
    renderMonitors();
    touch();
    if (statusMsg) setStatus(statusMsg);
  }
  function addTextLayer() {
    addLayer(L.createLayer('text', state.canvas, {
      name: '文字', text: '双击修改文字',
      x: Math.round(state.canvas.width * 0.2), y: Math.round(state.canvas.height * 0.42),
      width: Math.round(state.canvas.width * 0.6), height: 160, fontSize: 96,
    }), '已插入文字图层，双击画布上的文字即可修改。');
  }
  // 清单152 色块入口已删（旧工程色块图层仍正常显示）
  function addWebLayer() {
    askText('网页地址（网址）', 'https://', (value) => {
      if (value == null) return;
      const url = L.normalizeWebUrl(value);
      if (!url) { showToast('网址不对，填 http:// 或 https:// 开头的地址'); return; }
      let name = '网页图层';
      try { name = new URL(url).hostname || name; } catch (_e) {}
      addLayer(L.createLayer('web', state.canvas, {
        name: name, src: url, url: url,
        x: Math.round(state.canvas.width * 0.1),
        y: Math.round(state.canvas.height * 0.1),
        width: Math.round(state.canvas.width * 0.8),
        height: Math.round(state.canvas.height * 0.8),
      }), '已添加网页图层，可拖动缩放、双击进入操作，保存进预案；网址在右侧参数改。');
    });
  }
  function addPlaylistLayer() {
    addLayer(L.createLayer('playlist', state.canvas, {
      name: '播放列表', items: [],
      x: 0, y: 0, width: state.canvas.width, height: state.canvas.height,
    }), '已添加空播放列表，在右侧属性里添加条目。');
  }
  function addWidget(kind) {
    const presets = {
      subtitle: {
        name: '滚动字幕', text: '在这里输入字幕内容', scroll: true, scrollSec: 12,
        x: 0, y: Math.round(state.canvas.height * 0.9),
        width: state.canvas.width, height: Math.round(state.canvas.height * 0.08),
        fontSize: 44,
      },
      clock: {
        name: '数字时钟', showDate: true,
        x: Math.round(state.canvas.width * 0.72), y: 36,
        width: Math.round(state.canvas.width * 0.26), height: 80,
        fontSize: 44, align: 'right',
      },
      countdown: {
        name: '倒计时', countdownSec: 300,
        x: Math.round(state.canvas.width * 0.35), y: Math.round(state.canvas.height * 0.4),
        width: Math.round(state.canvas.width * 0.3), height: 140, fontSize: 96,
      },
      countup: {
        name: '正计时',
        x: Math.round(state.canvas.width * 0.35), y: Math.round(state.canvas.height * 0.4),
        width: Math.round(state.canvas.width * 0.3), height: 140, fontSize: 96,
      },
    };
    addLayer(L.createLayer('widget', state.canvas,
      Object.assign({ widgetKind: kind }, presets[kind])));
  }

  /* ============================================================
     图层属性
     ============================================================ */
  function syncPropInputs(layer) {
    const map = { 'lp-x': layer.x, 'lp-y': layer.y, 'lp-w': layer.width, 'lp-h': layer.height };
    Object.entries(map).forEach(([id, v]) => {
      const el = $(id);
      if (el && document.activeElement !== el) el.value = v;
    });
  }
  function optionsHtml(values, labels, selected) {
    return values.map((v) =>
      '<option value="' + v + '"' + (v === selected ? ' selected' : '') + '>' +
      escapeHtml(labels[v] || v) + '</option>').join('');
  }
  /* 计时器开始/重置时，若节目正播同一预案，同步到节目图层并推送 */
  function applyTimerToProgram(layer, apply) {
    apply(layer);
    if (state.settings.realtime &&
        state.programSceneId === state.previewSceneId && state.programSnapshot) {
      const target = state.programSnapshot.layers.find((l) => l.id === layer.id);
      if (target) apply(target);
    }
    renderMonitors();
    if (state.settings.realtime) pushProgram(false);
    touch();
  }


  /* ---- 清单68 小工具计时：播预案自动开始，暂停停，继续，重播重置 ---- */
  function sceneTimerLayers(scene) {
    return ((scene && scene.layers) || []).filter((l) =>
      l.type === 'widget' && (l.widgetKind === 'countdown' ||
        l.widgetKind === 'countup'));
  }
  function startSceneTimers(scene, fromStart) {
    const now = Date.now();
    sceneTimerLayers(scene).forEach((l) => {
      ensureLayerDefaults(l);
      if (l.widgetKind === 'countdown') L.startCountdown(l, now, fromStart);
      else L.startCountup(l, now, fromStart);
    });
  }
  function pauseSceneTimers(scene) {
    const now = Date.now();
    sceneTimerLayers(scene).forEach((l) => {
      ensureLayerDefaults(l);
      if (l.widgetKind === 'countdown') L.pauseCountdown(l, now);
      else L.pauseCountup(l, now);
    });
  }
  function resetSceneTimers(scene) {
    sceneTimerLayers(scene).forEach((l) => {
      ensureLayerDefaults(l);
      if (l.widgetKind === 'countdown') L.resetCountdown(l);
      else L.resetCountup(l);
    });
  }
  const FONT_OPTIONS = [
    ['', '默认字体'],
    ['"Microsoft YaHei", sans-serif', '微软雅黑'],
    ['SimHei, sans-serif', '黑体'],
    ['SimSun, serif', '宋体'],
    ['KaiTi, serif', '楷体'],
    ['Arial, sans-serif', 'Arial'],
    ['"Arial Black", sans-serif', 'Arial Black'],
    ['"Courier New", monospace', 'Courier New'],
  ];
  function fontOptionsHtml(selected) {
    return FONT_OPTIONS.map(([v, label]) =>
      '<option value="' + escapeHtml(v) + '"' +
      (v === (selected || '') ? ' selected' : '') + '>' + label +
      '</option>').join('');
  }
  /* FlyClock 式设置：双击小工具/文字弹出，时长/字体/字号/字重/颜色/
     背景/透明度/对齐一处改，改完即时预览（画布），参数面板同步。 */
  let widgetSettingsLayerId = null;
  function openWidgetSettings(layer) {
    if (!layer) return;
    ensureLayerDefaults(layer);
    widgetSettingsLayerId = layer.id;
    const kind = layer.type === 'text' ? 'text' : layer.widgetKind;
    $('widget-modal-title').textContent =
      (WIDGET_LABEL[kind] || '文字') + '设置';
    let specific = '';
    if (kind === 'countdown') {
      specific = '<div class="prop-row"><label>时长</label>' +
        '<input type="text" id="ws-duration" value="' +
        L.formatHms(layer.countdownSec) + '" placeholder="时:分:秒">' +
        '<span class="panel-hint">时:分:秒直接打字，如 00:05:00</span></div>';
    } else if (kind === 'clock') {
      specific = '<div class="prop-row"><label>日期</label>' +
        '<label class="inline-check"><input type="checkbox" id="ws-show-date" ' +
        (layer.showDate ? 'checked' : '') + '> 同时显示日期</label></div>';
    } else if (kind === 'subtitle' || kind === 'text') {
      specific = '<div class="prop-row"><label>内容</label>' +
        '<textarea id="ws-text" rows="2">' + escapeHtml(layer.text) +
        '</textarea></div>' +
        (kind === 'subtitle'
          ? '<div class="prop-row"><label>滚动</label>' +
            '<label class="inline-check"><input type="checkbox" id="ws-scroll" ' +
            (layer.scroll ? 'checked' : '') + '> 横向滚动</label>' +
            '<label class="inline-check">一圈秒数</label>' +
            '<input type="number" id="ws-scroll-sec" min="2" step="1" value="' +
            layer.scrollSec + '"></div>' : '');
    }
    $('widget-modal-body').innerHTML = specific +
      '<div class="prop-row"><label>字体</label><select id="ws-font">' +
        fontOptionsHtml(layer.fontFamily) + '</select>' +
      '<label class="inline-check">字号</label>' +
        '<input type="number" id="ws-fontsize" min="8" step="1" value="' +
        layer.fontSize + '"></div>' +
      '<div class="prop-row"><label>字重</label><select id="ws-fontweight">' +
        optionsHtml(['400', '600', '700', '800'], {}, String(layer.fontWeight)) +
        '</select>' +
      '<label class="inline-check">对齐</label><select id="ws-align">' +
        optionsHtml(['left', 'center', 'right'],
          { left: '左', center: '中', right: '右' }, layer.align) +
        '</select></div>' +
      '<div class="prop-row"><label>文字颜色</label>' +
        '<input type="color" id="ws-fontcolor" value="' +
        escapeHtml(layer.fontColor) + '">' +
      '<label class="inline-check">背景颜色</label>' +
        '<input type="color" id="ws-bgcolor" value="' +
        escapeHtml(layer.bgColor || '#000000') + '"></div>' +
      '<div class="prop-row"><label>背景透明度</label>' +
        '<input type="range" id="ws-bg-opacity" min="0" max="1" step="0.01" value="' +
        (layer.bgOpacity || 0) + '">' +
        '<span class="prop-value" id="ws-bg-opacity-val">' +
        Math.round((layer.bgOpacity || 0) * 100) + '%</span></div>' +
      '<div class="prop-row"><label>整体透明度</label>' +
        '<input type="range" id="ws-opacity" min="0" max="1" step="0.01" value="' +
        layer.opacity + '">' +
        '<span class="prop-value" id="ws-opacity-val">' +
        Math.round(layer.opacity * 100) + '%</span></div>';
    const apply = () => {
      const l = state.previewScene.layers.find(
        (x) => x.id === widgetSettingsLayerId);
      if (!l) return;
      const dur = $('ws-duration');
      if (dur) {
        const sec = L.parseHms(dur.value);
        if (sec != null && sec >= 1) {
          l.countdownSec = sec;
          if (!l.countdownEndsAt) l.countdownRemainingSec = null;
        }
      }
      if ($('ws-text')) l.text = $('ws-text').value;
      if ($('ws-show-date')) l.showDate = $('ws-show-date').checked;
      if ($('ws-scroll')) l.scroll = $('ws-scroll').checked;
      if ($('ws-scroll-sec')) {
        l.scrollSec = Math.max(2, Number($('ws-scroll-sec').value) || 12);
      }
      l.fontFamily = $('ws-font').value;
      l.fontSize = Math.max(8, Number($('ws-fontsize').value) || l.fontSize);
      l.fontWeight = $('ws-fontweight').value;
      l.align = $('ws-align').value;
      l.fontColor = $('ws-fontcolor').value;
      l.bgColor = $('ws-bgcolor').value;
      l.bgOpacity = Number($('ws-bg-opacity').value);
      l.opacity = Number($('ws-opacity').value);
      $('ws-bg-opacity-val').textContent =
        Math.round(l.bgOpacity * 100) + '%';
      $('ws-opacity-val').textContent = Math.round(l.opacity * 100) + '%';
      renderMonitors();
      renderLayerProps();
      touch();
    };
    $('widget-modal-body').querySelectorAll('input,select,textarea')
      .forEach((el) => {
        el.addEventListener('input', apply);
        el.addEventListener('change', apply);
      });
    $('widget-modal').classList.remove('hidden');
    const dur = $('ws-duration');
    if (dur) { dur.focus(); dur.select(); }
  }
  function closeWidgetSettings() {
    $('widget-modal').classList.add('hidden');
    widgetSettingsLayerId = null;
  }


  /** 清单112 参数面板：图层播完/到时动作（示意图样式） */
  function layerEndActionHtml(layer) {
    const ea = L.layerEndAction(layer);
    const head = layer.type === 'image' ? '停留到时动作' : '播完动作';
    const radio = (type, label) =>
      '<label class="' + (ea.type === type ? 'on' : '') + '">' +
      '<input type="radio" name="lp-end-action" value="' + type + '"' +
      (ea.type === type ? ' checked' : '') + '> ' + label + '</label>';
    let html = '<div class="prop-section">' + head + '</div>';
    if (layer.type === 'image') {
      const stay = layer.staySec > 0 ? layer.staySec : 60;
      html += '<div class="prop-row"><label>停留时长</label>' +
        '<span class="stay-inputs">' +
        '<input type="number" id="lp-stay-min" min="0" step="1" value="' +
          Math.floor(stay / 60) + '"> 分 ' +
        '<input type="number" id="lp-stay-sec" min="0" max="59" step="1" value="' +
          (stay % 60) + '"> 秒</span></div>' +
        '<div class="panel-hint">图片停留这么久后执行下面的动作。</div>';
    }
    html += '<div class="end-action-radios">' +
      radio('next', '切下一个预案') + radio('goto', '跳指定预案') +
      radio('loop', '循环') + radio('freeze', '定格') + '</div>';
    if (ea.type === 'goto') {
      html += '<div class="prop-row"><label>跳到</label>' +
        '<select id="lp-end-target">' +
        state.scenes.map((sc, i) =>
          '<option value="' + escapeHtml(sc.id) + '"' +
          (ea.targetId === sc.id ? ' selected' : '') + '>' +
          (i + 1) + ' · ' + escapeHtml(sc.name) + '</option>').join('') +
        '</select></div>';
    }
    return html;
  }

  /* 苹果式「调整」17 项：苹果 15 项原顺序 + 透明度/羽化。
     值 -100..100，0 = 原样；旧 5 项仍存旧字段，旧预案不变样。 */
  const ADJUST_ITEMS = [
    { key: 'exposure', label: '曝光', icon: '◐' },
    { key: 'brilliance', label: '鲜明度', icon: '✦' },
    { key: 'highlights', label: '高光', icon: '☀' },
    { key: 'shadows', label: '阴影', icon: '◑' },
    { key: 'contrast', label: '对比度', icon: '◐' },
    { key: 'brightness', label: '亮度', icon: '☀' },
    { key: 'blackPoint', label: '黑点', icon: '●' },
    { key: 'saturation', label: '饱和度', icon: '', cls: 'rainbow' },
    { key: 'vibrance', label: '自然饱和度', icon: '', cls: 'rainbow-stripes' },
    { key: 'temperature', label: '色温', icon: '🌡' },
    { key: 'tint', label: '色调', icon: '💧' },
    { key: 'sharpness', label: '锐度', icon: '△' },
    { key: 'definition', label: '清晰度', icon: '◎' },
    { key: 'noise', label: '噪点消除', icon: '≋' },
    { key: 'vignette', label: '晕影', icon: '◉' },
    { key: 'opacity', label: '透明度', icon: '◌' },
    { key: 'feather', label: '羽化', icon: '🪶' },
  ];
  let adjustSelKey = 'vibrance';
  function adjustValueOf(layer, key) {
    if (key === 'brightness') return Math.round(((layer.brightness == null ? 1 : layer.brightness) - 1) * 100);
    if (key === 'contrast') return Math.round(((layer.contrast == null ? 1 : layer.contrast) - 1) * 100);
    if (key === 'saturation') return Math.round(((layer.saturation == null ? 1 : layer.saturation) - 1) * 100);
    if (key === 'opacity') return Math.round(((layer.opacity == null ? 1 : layer.opacity) - 1) * 100);
    if (key === 'feather') return Math.round(layer.feather || 0);
    return Math.round((layer.adjust && layer.adjust[key]) || 0);
  }
  function setAdjustValue(layer, key, v) {
    const val = Math.max(-100, Math.min(100, Math.round(Number(v) || 0)));
    if (key === 'brightness') layer.brightness = 1 + val / 100;
    else if (key === 'contrast') layer.contrast = 1 + val / 100;
    else if (key === 'saturation') layer.saturation = 1 + val / 100;
    else if (key === 'opacity') layer.opacity = Math.max(0, Math.min(1, 1 + val / 100));
    else if (key === 'feather') layer.feather = Math.max(0, val);
    else { if (!layer.adjust) layer.adjust = {}; layer.adjust[key] = val; }
    return adjustValueOf(layer, key);
  }

  function renderLayerProps() {
    const box = $('layer-props');
    // 单击未播出的预案：参数只显示媒体名称/快捷键/播完动作，
    // 基础参数以下全部隐藏（改播完动作自动保存到该预案）。
    const selScene = selectedScene();
    if (state.presetParamsOnly && selScene && !selectedLayer()) {
      const layer = (L.mainVideoLayer && L.mainVideoLayer(selScene)) ||
        selScene.layers.find((l) => l.type === 'image' || l.type === 'audio') ||
        selScene.layers[0] || null;
      const idx = state.scenes.indexOf(selScene);
      const ea = layer ? L.layerEndAction(layer) : { type: 'loop', targetId: '' };
      const target = ea.type === 'goto'
        ? state.scenes.find((sc) => sc.id === ea.targetId) : null;
      const nextScene = state.scenes.length
        ? state.scenes[(idx + 1) % state.scenes.length] : null;
      const summary = ea.type === 'loop' ? '循环播放'
        : ea.type === 'freeze' ? '播完定格'
        : ea.type === 'next' ? ('切下一个' + (nextScene
            ? '（' + (state.scenes.indexOf(nextScene) + 1) + ' · ' + nextScene.name + '）' : ''))
        : ('跳到 ' + (target
            ? (state.scenes.indexOf(target) + 1) + ' · ' + target.name : '未选预案'));
      box.innerHTML =
        '<div class="param-target preset-only-params">' +
        '<div class="pt-row"><span class="pt-label">媒体名称</span>' +
          '<span class="pt-name" title="' + escapeHtml(layer ? layer.name : selScene.name) + '">' +
          escapeHtml(layer ? layer.name : selScene.name) + '</span></div>' +
        '<div class="pt-row"><span class="pt-label">快捷键设置</span>' +
          '<button type="button" class="pt-capsule pt-shortcut-value" id="lp-shortcut-value" title="点这里直接按键盘按键，Delete 清除，Esc 完成">' +
          escapeHtml(selScene.shortcut ? L.shortcutBadgeText(selScene) : '未设置') + '</button>' +
        '</div>' +
        '<div class="pt-row"><span class="pt-label">播完动作</span>' +
          '<select id="lp-end-action">' +
            '<option value="loop"' + (ea.type === 'loop' ? ' selected' : '') + '>循环播放</option>' +
            '<option value="freeze"' + (ea.type === 'freeze' ? ' selected' : '') + '>播完定格</option>' +
            '<option value="next"' + (ea.type === 'next' ? ' selected' : '') + '>切下一个预案</option>' +
            '<option value="goto"' + (ea.type === 'goto' ? ' selected' : '') + '>跳到指定预案</option>' +
          '</select></div>' +
        (ea.type === 'goto'
          ? '<div class="pt-row"><span class="pt-label">跳到</span>' +
            '<select id="lp-end-target">' +
            state.scenes.map((sc, i) => '<option value="' + escapeHtml(sc.id) + '"' +
              (ea.targetId === sc.id ? ' selected' : '') + '>' +
              (i + 1) + ' · ' + escapeHtml(sc.name) + '</option>').join('') +
            '</select></div>' : '') +
        '<div class="pt-row"><span class="pt-label"></span>' +
          '<span class="pt-end-summary" id="lp-end-summary">' +
          escapeHtml((idx + 1) + ' · ' + selScene.name + '：' + summary) +
          '</span></div></div>';
      const on = (id, event, fn) => { const el = $(id); if (el) el.addEventListener(event, fn); };
      bindShortcutValue($('lp-shortcut-value'), selScene);
      on('lp-end-action', 'change', (e) => {
        if (!layer) return;
        const type = e.target.value;
        const targetId = type === 'goto'
          ? (L.layerEndAction(layer).targetId ||
             (state.scenes[0] && state.scenes[0].id) || '') : '';
        setCanvasLayerEndAction(layer, type, targetId, selScene);
      });
      on('lp-end-target', 'change', (e) => {
        if (layer) setCanvasLayerEndAction(layer, 'goto', e.target.value, selScene);
      });
      return;
    }
    const layer = selectedLayer();
    if (!layer) {
      box.innerHTML = '<div class="empty-note">在画布里点选一个图层。</div>';
      return;
    }
    ensureLayerDefaults(layer);
    // 清单139：照 Zhang 目标图，不要多余。播完动作在图层右键，
    // 保存预案在预案格，文字/小工具双击设置，音乐模式在右键。
    const timed = ['video', 'audio', 'playlist'].includes(layer.type);
    const audible = ['video', 'audio', 'playlist'].includes(layer.type);
    const cropable = ['video', 'image', 'playlist', 'pdf', 'web', 'color'].includes(layer.type);
    const volPct = Math.round((layer.volume == null ? 1 : layer.volume) * 100);
    let essential = '';
    if (layer.type === 'web') {
      essential = '<div class="pt-row"><span class="pt-label">网址</span>' +
        '<input type="text" class="pt-url pt-capsule" id="lp-url" value="' +
        escapeHtml(layer.url || layer.src || '') + '" placeholder="https://"></div>';
    } else if (layer.type === 'color') {
      essential = '<div class="pt-row"><span class="pt-label">颜色</span>' +
        '<input type="color" class="pt-color" id="lp-color" value="' + escapeHtml(layer.color) + '">' +
        '<input type="color" class="pt-color" id="lp-color2" value="' + escapeHtml(layer.color2 || '#000000') + '">' +
        '<label class="pt-check"><input type="checkbox" id="lp-gradient" ' +
          (layer.color2 ? 'checked' : '') + '>渐变</label></div>';
    } else if (layer.type === 'text' || (layer.type === 'widget' && layer.widgetKind === 'subtitle')) {
      essential = '<div class="pt-row"><span class="pt-label">内容</span>' +
        '<input type="text" class="pt-url pt-capsule" id="lp-text" value="' + escapeHtml(layer.text || '') + '"></div>';
    } else if (layer.type === 'widget' && layer.widgetKind === 'countdown') {
      essential = '<div class="pt-row"><span class="pt-label">时长</span>' +
        '<input type="text" class="pt-capsule" id="lp-countdown-hms" value="' + L.formatHms(layer.countdownSec) +
        '" placeholder="时:分:秒"></div>';
    } else if (layer.type === 'pdf') {
      essential = '<div class="pt-row"><span class="pt-label">页码</span>' +
        '<input type="number" class="pt-capsule" id="lp-pdf-page" min="1" step="1" value="' + layer.pdfPage + '">' +
        (layer.pageCount > 0 ? '<span>共 ' + layer.pageCount + ' 页</span>' : '') + '</div>';
    } else if (layer.type === 'playlist') {
      essential = '<div class="pt-row"><span class="pt-label">条目</span><span>' +
        layer.items.length + ' 条</span></div>';
    }
    const trimDur = layer.type === 'video'
      ? (Number(layer.duration) || (layerProgress(state.previewScene, previewRenderer, layer) || {}).duration || 0) : 0;
    const trimNorm = L.normalizeTrim ? L.normalizeTrim(layer, trimDur) : { trimIn: layer.trimIn || 0, trimOut: layer.trimOut || 0 };
    const trimEnd = trimNorm.trimOut > 0 ? trimNorm.trimOut : trimDur;
    const trimMedia = state.media.find((m) => m.id === layer.mediaId);
    const trimThumb = trimMedia && trimMedia.thumbnail ? trimMedia.thumbnail : '';
    const trimHtml = layer.type === 'video'
      ? '<div class="pt-trim"><div class="pt-row pt-subhead">' +
        '<span class="pt-subicon" aria-hidden="true">▭▶</span><span class="pt-subtitle">视频裁切</span>' +
        '<span class="pt-subhint">拖黄色两端 ‹ › 去头去尾</span>' +
        '<span class="menu-spacer"></span>' +
        '<button type="button" class="pt-restore-red" id="lp-trim-reset" title="裁切复原">复原</button></div>' +
        '<div class="pt-trim-wrap">' +
        '<div class="pt-trim-track" id="lp-trim-track" data-duration="' + trimDur + '"' +
          (trimThumb ? ' style="background-image:url(&quot;' + trimThumb + '&quot;)"' : '') + '>' +
        '<div class="pt-trim-dim left" id="lp-trim-dim-l"></div>' +
        '<div class="pt-trim-dim right" id="lp-trim-dim-r"></div>' +
        '<div class="pt-trim-frame" id="lp-trim-frame" style="left:' +
          (trimDur ? trimNorm.trimIn / trimDur * 100 : 0) + '%;right:' +
          (trimDur ? Math.max(0, (trimDur - trimEnd) / trimDur * 100) : 0) + '%">' +
        '<span class="pt-trim-handle left" data-trim="in">‹</span>' +
        '<span class="pt-trim-playhead"></span>' +
        '<span class="pt-trim-handle right" data-trim="out">›</span></div></div></div>' +
        '<div class="pt-row pt-trim-manual"><span>从</span>' +
        '<input type="text" class="pt-capsule" id="lp-trim-in" value="' + L.formatTrimTime(trimNorm.trimIn) + '" title="分:秒.百分秒">' +
        '<span>到</span><input type="text" class="pt-capsule" id="lp-trim-out" value="' +
          (trimDur ? L.formatTrimTime(trimEnd) : '') + '" placeholder="结尾" title="分:秒.百分秒">' +
        '<span class="pt-trim-after" id="lp-trim-after">剪后 ' +
          (trimDur ? L.formatTrimTime(Math.max(0, trimEnd - trimNorm.trimIn)) : '--:--') + '</span>' +
        '<span class="pt-trim-time hidden" id="lp-trim-time"></span></div></div>'
      : '';
    const propScene = selectedScene() ||
      state.scenes.find((sc) => sc.id === state.previewSceneId) || state.previewScene;
    const propIndex = state.scenes.findIndex((sc) => sc.id === propScene.id);
    const endEa = L.layerEndAction(layer);
    const endTarget = endEa.type === 'goto'
      ? state.scenes.find((sc) => sc.id === endEa.targetId) : null;
    const endTargetIndex = endTarget ? state.scenes.indexOf(endTarget) : -1;
    const nextScene = propIndex >= 0 && state.scenes.length
      ? state.scenes[(propIndex + 1) % state.scenes.length] : null;
    const endSummary = endEa.type === 'loop' ? '循环播放'
      : endEa.type === 'freeze' ? '播完定格'
      : endEa.type === 'next' ? ('切下一个' + (nextScene
          ? '（' + (state.scenes.indexOf(nextScene) + 1) + ' · ' + nextScene.name + '）' : ''))
      : ('跳到 ' + (endTarget
          ? (endTargetIndex + 1) + ' · ' + endTarget.name : '未选预案'));
    const shortcutEndHtml =
      '<div class="pt-row"><span class="pt-label">快捷键设置</span>' +
        '<button type="button" class="pt-capsule pt-shortcut-value" id="lp-shortcut-value" title="点这里直接按键盘按键，Delete 清除，Esc 完成">' +
          escapeHtml(propScene.shortcut ? L.shortcutBadgeText(propScene) : '未设置') + '</button>' +
      '</div>' +
      '<div class="pt-row"><span class="pt-label">播完动作</span>' +
        '<select class="pt-capsule" id="lp-end-action">' +
          '<option value="loop"' + (endEa.type === 'loop' ? ' selected' : '') + '>↻ 循环</option>' +
          '<option value="freeze"' + (endEa.type === 'freeze' ? ' selected' : '') + '>播完定格</option>' +
          '<option value="next"' + (endEa.type === 'next' ? ' selected' : '') + '>切下一个预案</option>' +
          '<option value="goto"' + (endEa.type === 'goto' ? ' selected' : '') + '>跳到指定预案</option>' +
        '</select></div>' +
      (endEa.type === 'goto'
        ? '<div class="pt-row"><span class="pt-label">跳到</span>' +
          '<select class="pt-capsule" id="lp-end-target">' +
          state.scenes.map((sc, i) => '<option value="' + escapeHtml(sc.id) + '"' +
            (endEa.targetId === sc.id ? ' selected' : '') + '>' +
            (i + 1) + ' · ' + escapeHtml(sc.name) + '</option>').join('') +
          '</select></div>' : '') +
      '<div class="pt-row"><span class="pt-label"></span>' +
        '<span class="pt-end-summary" id="lp-end-summary">' +
          escapeHtml((propIndex >= 0 ? (propIndex + 1) + ' · ' + propScene.name + '：' : '') + endSummary) +
        '</span></div>';
    const cropCell = (side, label) =>
      '<label class="pt-numcell"><span>' + label + '</span>' +
      '<input type="number" id="lp-crop-' + side + '" min="0" step="1" value="' +
      (layer.crop[side] || 0) + '"></label>';
    const adjVal = (key) => adjustValueOf(layer, key);
    const adjSel = ADJUST_ITEMS.find((it) => it.key === adjustSelKey) || ADJUST_ITEMS[8];
    const adjSelVal = adjVal(adjSel.key);
    const adjustHtml =
      '<div class="pt-adjust"><div class="pt-row pt-subhead">' +
      '<span class="pt-subicon pt-adjust-icon" aria-hidden="true">◉</span>' +
      '<span class="pt-subtitle">调整</span>' +
      '<span class="pt-subhint">← 左右滑 → 共 17 项 · 第 ' +
        (ADJUST_ITEMS.indexOf(adjSel) + 1) + '/17 项 · 改过的圆圈变黄边</span>' +
      '<span class="menu-spacer"></span>' +
      '<button type="button" class="pt-restore-red" id="lp-adjust-reset" title="调整复原">复原</button></div>' +
      '<div class="pt-adjust-strip" id="lp-adjust-strip" role="listbox" aria-label="调整项目">' +
      ADJUST_ITEMS.map((it) => {
        const v = adjVal(it.key);
        const sel = it.key === adjSel.key;
        return '<button type="button" class="pt-adjust-item' + (sel ? ' selected' : '') +
          (v !== 0 ? ' changed' : '') + '" data-adjust="' + it.key + '" role="option" aria-selected="' + sel + '">' +
          '<span class="pt-adjust-circle' + (it.cls ? ' ' + it.cls : '') + '">' +
          (sel ? (v > 0 ? '+' + v : String(v)) : it.icon) + '</span>' +
          '<span class="pt-adjust-name">' + it.label + '</span>' +
          '<span class="pt-adjust-val">' + (v > 0 ? '+' + v : String(v)) + '</span></button>';
      }).join('') + '</div>' +
      '<div class="pt-ruler-row"><span class="pt-ruler-end">-100</span>' +
      '<div class="pt-ruler" id="lp-adjust-ruler" title="拖黄色竖条，点哪到哪，滚轮微调" role="slider" aria-label="' +
        adjSel.label + '" aria-valuemin="-100" aria-valuemax="100" aria-valuenow="' + adjSelVal + '" tabindex="0">' +
      '<span class="pt-ruler-center"></span>' +
      '<span class="pt-ruler-handle" id="lp-adjust-dot" style="left:' +
        ((adjSelVal + 100) / 2) + '%"></span></div>' +
      '<span class="pt-ruler-end">+100</span></div></div>';
    box.innerHTML =
      '<div class="param-target">' +
      '<div class="pt-row"><span class="pt-label">媒体名称</span>' +
        '<span class="pt-capsule pt-name" title="' + escapeHtml(layer.name) + '">' +
          escapeHtml(layer.name) + '</span></div>' +
      shortcutEndHtml +
      '<div class="pt-divider"></div>' +
      '<div class="pt-row pt-section-row"><span class="pt-section">基础参数</span>' +
        '<span class="menu-spacer"></span>' +
        '<button type="button" class="pt-lock' + (layer.locked ? ' locked' : '') + '" id="lp-locked" title="' +
          (layer.locked ? '已锁定：图层不能在画布上移动，点此解锁' : '锁定图层：锁住后不能在画布上移动') + '">' +
          (layer.locked ? '🔒' : '🔓') + '</button></div>' +
      essential +
      (timed
        ? '<div class="pt-row"><span class="pt-label">延续进度</span>' +
            '<label class="pt-switch"><input type="checkbox" id="lp-continue" ' +
            (layer.restartOnTake === false ? 'checked' : '') + '><span></span></label>' +
            '<span class="pt-switch-state">' + (layer.restartOnTake === false ? '开' : '关') + '</span></div>' +
          '<div class="pt-row"><span class="pt-label">播放模式</span>' +
            '<select class="pt-capsule" id="lp-play-mode">' +
            optionsHtml(PLAY_MODES, PLAY_MODE_LABEL, layer.playMode) + '</select></div>'
        : '') +
      (audible
        ? '<div class="pt-row"><span class="pt-label">音量</span>' +
            '<div class="pt-volume-capsule" id="lp-volume-capsule" title="拖动调音量，点喇叭静音">' +
            '<button type="button" class="pt-speaker' + (layerEffMuted(layer) ? ' muted' : '') + '" id="lp-sound-toggle" title="' +
              (layerEffMuted(layer) ? '静音，点此恢复声音' : '有声，点此静音') + '">' +
              speakerIcon(layerEffMuted(layer)) + '</button>' +
            '<div class="pt-volume-fill" id="lp-volume-fill" style="width:' +
              (layer.muted ? 0 : volPct) + '%"></div>' +
            '<input type="number" class="pt-vol-num" id="lp-volume-num" min="0" max="100" step="1" aria-label="音量数字" value="' +
              (layer.muted ? 0 : volPct) + '"></div>' +
            '<input type="range" class="hidden" id="lp-volume" min="0" max="100" step="1" value="' +
              (layer.muted ? 0 : volPct) + '"></div>'
        : '') +
      '<div class="pt-row"><span class="pt-label">位置</span><span class="pt-xy">' +
        '<label class="pt-numcell"><span>X</span><input type="number" id="lp-x" value="' + Math.round(layer.x) + '"></label>' +
        '<label class="pt-numcell"><span>Y</span><input type="number" id="lp-y" value="' + Math.round(layer.y) + '"></label></span></div>' +
      '<div class="pt-row"><span class="pt-label">大小</span><span class="pt-xy">' +
        '<label class="pt-numcell"><span>W</span><input type="number" id="lp-w" value="' + Math.round(layer.width) + '"></label>' +
        '<label class="pt-numcell"><span>H</span><input type="number" id="lp-h" value="' + Math.round(layer.height) + '"></label></span></div>' +
      '<div class="pt-row"><span class="pt-label">文件透明通道</span>' +
        '<label class="pt-switch"><input type="checkbox" id="lp-alpha" ' +
        (layer.alphaEnabled !== false ? 'checked' : '') + '><span></span></label>' +
        '<span class="pt-switch-state">' + (layer.alphaEnabled !== false ? '开' : '关') + '</span></div>' +
      '<div class="pt-row"><span class="pt-label">旋转</span>' +
        '<input type="range" class="pt-rotation-range" id="lp-rotation-range" min="-180" max="180" step="1" value="' +
          layer.rotation + '" title="拖动旋转，中间是 0 度">' +
        '<span class="pt-rotation-val"><input type="number" id="lp-rotation" min="-180" max="180" step="1" value="' +
          layer.rotation + '">°</span></div>' +
      (cropable
        ? '<div class="pt-row"><span class="pt-label">裁剪 / 拉伸</span>' +
            '<label class="pt-switch pt-switch-small"><input type="checkbox" id="lp-stretch" ' +
            (layer.fit === 'fill' ? 'checked' : '') + '><span></span></label><span>拉伸</span>' +
            '<span class="menu-spacer"></span>' +
            '<button type="button" class="pt-reset-crop" id="lp-crop-reset" title="裁剪清零">↺</button></div>' +
          '<div class="pt-row"><span class="pt-label"></span><span class="pt-crop-grid">' +
          cropCell('top', '上') + cropCell('bottom', '下') +
          cropCell('left', '左') + cropCell('right', '右') + '</span></div>'
        : '') +
      trimHtml +
      '<div class="pt-divider"></div>' +
      adjustHtml +
      '</div>';

    const update = () => { renderMonitors(); touch(); };
    const on = (id, event, fn) => { const el = $(id); if (el) el.addEventListener(event, fn); };
    const bindNum = (id, key, min) => on(id, 'input', (e) => {
      const v = Number(e.target.value);
      if (Number.isFinite(v) && (min == null || v >= min)) { layer[key] = v; update(); }
    });
    bindNum('lp-x', 'x'); bindNum('lp-y', 'y');
    bindNum('lp-w', 'width', 10); bindNum('lp-h', 'height', 10);
    bindNum('lp-rotation', 'rotation');
    on('lp-rotation-range', 'input', (e) => {
      layer.rotation = Number(e.target.value) || 0;
      const n = $('lp-rotation'); if (n) n.value = layer.rotation;
      update();
    });
    on('lp-rotation', 'input', (e) => {
      const r = $('lp-rotation-range'); if (r) r.value = e.target.value;
    });
    // 清单163 视频裁切：黄框线拖头尾，无小图，画布实时预览
    (() => {
      const track = $('lp-trim-track'); if (!track) return;
      const frame = $('lp-trim-frame'), label = $('lp-trim-time');
      const srcLayer = (layer.cloneOf && state.previewScene.layers.find((l) => l.id === layer.cloneOf)) || layer;
      let dur = Number(track.dataset.duration) || Number(srcLayer.duration) || 0;
      const paint = () => {
        const n = L.normalizeTrim(srcLayer, dur);
        const end = n.trimOut > 0 ? n.trimOut : dur;
        if (frame && dur > 0) { frame.style.left = (n.trimIn / dur * 100) + '%'; frame.style.right = (Math.max(0, dur - end) / dur * 100) + '%'; }
        if (label) label.textContent = L.formatTrimTime(n.trimIn) + ' - ' + (dur ? L.formatTrimTime(end) : '--:--');
        const dimL = $('lp-trim-dim-l'), dimR = $('lp-trim-dim-r');
        if (dimL && dur > 0) dimL.style.width = (n.trimIn / dur * 100) + '%';
        if (dimR && dur > 0) dimR.style.width = (Math.max(0, (dur - end) / dur * 100)) + '%';
        const after = $('lp-trim-after');
        if (after) after.textContent = '剪后 ' + (dur ? L.formatTrimTime(Math.max(0, end - n.trimIn)) : '--:--');
        const ii = $('lp-trim-in'), oo = $('lp-trim-out');
        if (ii && document.activeElement !== ii) ii.value = L.formatTrimTime(n.trimIn);
        if (oo && document.activeElement !== oo) oo.value = dur ? L.formatTrimTime(end) : '';
        return n;
      };
      const applyTrim = (which, sec) => {
        if (!(dur > 0)) { const pr = layerProgress(state.previewScene, previewRenderer, srcLayer); dur = pr.duration || 0; if (!(dur > 0)) return; }
        if (which === 'in') srcLayer.trimIn = Math.max(0, Math.min(sec, (srcLayer.trimOut > 0 ? srcLayer.trimOut : dur) - 0.1));
        else srcLayer.trimOut = Math.min(dur, Math.max(sec, (srcLayer.trimIn || 0) + 0.1));
        const n = paint(); srcLayer.trimIn = n.trimIn; srcLayer.trimOut = n.trimOut;
        layer.trimIn = n.trimIn; layer.trimOut = n.trimOut;
        // 实时同预案同步节目副本，保存预案时随图层存入
        if (state.programSnapshot) state.programSnapshot.layers.forEach((l) => {
          if (l.id === srcLayer.id || l.cloneOf === srcLayer.id || l.id === layer.id) { l.trimIn = n.trimIn; l.trimOut = n.trimOut; }
        });
        const at = which === 'in' ? n.trimIn : (n.trimOut > 0 ? n.trimOut : dur);
        seekLayerByFraction(state.settings.realtime ? 'program' : 'preview', srcLayer, dur ? at / dur : 0);
        update(); pushProgram(false);
      };
      track.querySelectorAll('.pt-trim-handle').forEach((h) => {
        h.addEventListener('pointerdown', (e) => {
          e.preventDefault(); h.setPointerCapture(e.pointerId);
          const move = (ev) => { const r = track.getBoundingClientRect();
            const frac = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
            if (!(dur > 0)) { const pr = layerProgress(state.previewScene, previewRenderer, srcLayer); dur = pr.duration || 0; }
            applyTrim(h.dataset.trim, frac * dur); };
          const up = () => { h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); touch(); };
          h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); move(e);
        });
      });
      const manual = (id, which) => on(id, 'change', (e) => {
        const sec = L.parseTrimTime(e.target.value);
        if (sec == null) { paint(); return; }
        applyTrim(which, sec); paint();
      });
      manual('lp-trim-in', 'in'); manual('lp-trim-out', 'out');
      on('lp-trim-reset', 'click', () => { srcLayer.trimIn = 0; srcLayer.trimOut = 0; layer.trimIn = 0; layer.trimOut = 0;
        if (state.programSnapshot) state.programSnapshot.layers.forEach((l) => {
          if (l.id === srcLayer.id || l.cloneOf === srcLayer.id || l.id === layer.id) { l.trimIn = 0; l.trimOut = 0; } });
        paint(); update(); pushProgram(false); setStatus('视频裁切已复原。'); });
      paint();
    })();
    on('lp-pdf-page', 'change', (e) => {
      const page = Math.max(1, Math.floor(Number(e.target.value)) || 1);
      setDocPage(layer.id,
        layer.pageCount > 0 ? Math.min(page, layer.pageCount) : page,
        layer.pageCount || 0);
    });
    on('lp-locked', 'click', () => {
      layer.locked = !layer.locked; renderLayers(); renderLayerProps(); touch();
    });
    (() => {
      const scene = selectedScene() ||
        state.scenes.find((sc) => sc.id === state.previewSceneId);
      if (scene) bindShortcutValue($('lp-shortcut-value'), scene);
    })();
    on('lp-end-action', 'change', (e) => {
      const type = e.target.value;
      const targetId = type === 'goto'
        ? (L.layerEndAction(layer).targetId ||
           (state.scenes[0] && state.scenes[0].id) || '') : '';
      setCanvasLayerEndAction(layer, type, targetId);
    });
    on('lp-end-target', 'change', (e) => {
      setCanvasLayerEndAction(layer, 'goto', e.target.value);
    });
    on('lp-continue', 'change', (e) => { layer.restartOnTake = !e.target.checked;
      const st = e.target.closest('.pt-row').querySelector('.pt-switch-state');
      if (st) st.textContent = e.target.checked ? '开' : '关'; touch(); });
    on('lp-play-mode', 'change', (e) => {
      layer.playMode = e.target.value;
      layer.loop = layer.playMode === 'loop';
      if (layer.type !== 'audio') {
        if (layer.playMode === 'loop') L.setLayerEndAction(layer, 'loop');
        else if (L.layerEndAction(layer).type === 'loop') L.setLayerEndAction(layer, 'freeze');
        renderPresets(); renderLayerProps(); // 清单147 格子播完图标跟着变
      }
      update();
    });
    on('lp-sound-toggle', 'click', () => {
      if (!layer.muted && layerVolumePct(layer) <= 0) {
        // 拉到 0 的静音：点喇叭恢复拉之前音量（没有记录给 80）
        layer.volume = (prevVolumeByLayer.get(layer.id) || 80) / 100;
        if (L.normalizeSceneAudio) {
          state.previewScene.soundLayerId = layer.id;
          L.normalizeSceneAudio(state.previewScene, allowMultiAudio());
        }
      } else {
        rememberVolume(layer);
        if (L.toggleSceneSound) L.toggleSceneSound(state.previewScene, layer.id, allowMultiAudio());
      }
      syncLayerAudioToProgram(layer);
      renderLayers(); renderLayerProps(); update();
    });
    const setVolume = (pct) => {
      const v = Math.max(0, Math.min(100, Number(pct) || 0));
      if (v > 0) prevVolumeByLayer.set(layer.id, v);
      layer.volume = v / 100;
      if (v > 0 && layer.muted && L.toggleSceneSound) {
        L.toggleSceneSound(state.previewScene, layer.id, allowMultiAudio());
        if (layer.muted) layer.muted = false;
      }
      const r = $('lp-volume'), n = $('lp-volume-num');
      if (r) r.value = layer.muted ? 0 : v;
      if (n && document.activeElement !== n) n.value = layer.muted ? 0 : v;
      const fill = $('lp-volume-fill');
      if (fill) fill.style.width = (layer.muted ? 0 : v) + '%';
      const spk = $('lp-sound-toggle');
      if (spk) {
        const eff = layerEffMuted(layer);
        spk.innerHTML = speakerIcon(eff);
        spk.classList.toggle('muted', eff);
        spk.title = eff ? '静音，点此恢复声音' : '有声，点此静音';
      }
      syncLayerAudioToProgram(layer);
      update();
    };
    on('lp-volume', 'input', (e) => setVolume(e.target.value));
    on('lp-volume-num', 'input', (e) => setVolume(e.target.value));
    (() => {
      const cap = $('lp-volume-capsule'); if (!cap) return;
      const fromEvent = (e) => {
        const r = cap.getBoundingClientRect();
        setVolume(Math.round(Math.max(0, Math.min(1,
          (e.clientX - r.left) / Math.max(1, r.width))) * 100));
      };
      cap.title = '拖动或滚轮调音量，点喇叭静音';
      cap.addEventListener('wheel', (e) => {
        e.preventDefault();
        const cur = layer.muted ? 0 : layerVolumePct(layer);
        setVolume(cur + (e.deltaY < 0 ? 2 : -2));
        touch({ realtime: false });
      }, { passive: false });
      cap.addEventListener('pointerdown', (e) => {
        if (e.target.closest('#lp-sound-toggle, #lp-volume-num')) return;
        e.preventDefault();
        try { cap.setPointerCapture(e.pointerId); } catch (_e) {}
        fromEvent(e);
        const move = (ev) => { if (ev.buttons) fromEvent(ev); };
        const up = () => { cap.removeEventListener('pointermove', move);
          cap.removeEventListener('pointerup', up); touch(); };
        cap.addEventListener('pointermove', move);
        cap.addEventListener('pointerup', up);
      });
    })();
    on('lp-alpha', 'change', (e) => { layer.alphaEnabled = e.target.checked;
      const st = e.target.closest('.pt-row').querySelector('.pt-switch-state');
      if (st) st.textContent = e.target.checked ? '开' : '关'; update(); });
    on('lp-stretch', 'change', (e) => {
      layer.fit = e.target.checked ? 'fill' : 'contain';
      layer.fitManual = true;
      layer.keepAspect = !e.target.checked;
      update();
    });
    on('lp-crop-reset', 'click', () => {
      layer.crop = { left: 0, top: 0, right: 0, bottom: 0 };
      renderLayerProps(); update();
    });
    ['top', 'bottom', 'left', 'right'].forEach((side) => {
      const apply = (value) => {
        layer.cropUnit = 'px';
        layer.crop[side] = Math.max(0, Math.round(Number(value) || 0));
        const r = $('lp-crop-' + side + '-range'), n = $('lp-crop-' + side);
        if (r) r.value = Math.min(1000, layer.crop[side]);
        if (n && document.activeElement !== n) n.value = layer.crop[side];
        update();
      };
      on('lp-crop-' + side, 'input', (e) => apply(e.target.value));
      on('lp-crop-' + side + '-range', 'input', (e) => apply(e.target.value));
    });
    // 苹果式调整：点圆圈居中选中，刻度点哪到哪 + 滚轮微调
    (() => {
      const strip = $('lp-adjust-strip');
      const ruler = $('lp-adjust-ruler');
      if (!strip || !ruler) return;
      const selBtn = strip.querySelector('.pt-adjust-item.selected');
      if (selBtn) {
        // 只横向滚圆圈排，不带动整个参数面板
        const sr = strip.getBoundingClientRect();
        const br = selBtn.getBoundingClientRect();
        strip.scrollLeft += (br.left - sr.left) - (strip.clientWidth - br.width) / 2;
      }
      strip.querySelectorAll('.pt-adjust-item').forEach((btn) => {
        btn.addEventListener('click', () => {
          adjustSelKey = btn.dataset.adjust;
          renderLayerProps();
        });
      });
      const paintAdjust = () => {
        const v = adjustValueOf(layer, adjustSelKey);
        const item = ADJUST_ITEMS.find((it) => it.key === adjustSelKey);
        const dot = $('lp-adjust-dot');
        if (dot) dot.style.left = ((v + 100) / 2) + '%';
        ruler.setAttribute('aria-valuenow', String(v));
        const btn = strip.querySelector('[data-adjust="' + adjustSelKey + '"]');
        if (btn) {
          btn.classList.toggle('changed', v !== 0);
          const circle = btn.querySelector('.pt-adjust-circle');
          if (circle) circle.textContent = v > 0 ? '+' + v : String(v);
          const val = btn.querySelector('.pt-adjust-val');
          if (val) val.textContent = v > 0 ? '+' + v : String(v);
        }
      };
      const applyFromEvent = (e) => {
        const r = ruler.getBoundingClientRect();
        const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
        setAdjustValue(layer, adjustSelKey, Math.round(frac * 200 - 100));
        paintAdjust(); update();
      };
      ruler.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        try { ruler.setPointerCapture(e.pointerId); } catch (_e) {}
        applyFromEvent(e);
        const move = (ev) => { if (ev.buttons) applyFromEvent(ev); };
        const up = () => {
          ruler.removeEventListener('pointermove', move);
          ruler.removeEventListener('pointerup', up);
          touch();
        };
        ruler.addEventListener('pointermove', move);
        ruler.addEventListener('pointerup', up);
      });
      ruler.addEventListener('wheel', (e) => {
        e.preventDefault();
        const step = e.deltaY < 0 ? 1 : -1;
        setAdjustValue(layer, adjustSelKey,
          adjustValueOf(layer, adjustSelKey) + step * (e.shiftKey ? 10 : 1));
        paintAdjust(); update();
      }, { passive: false });
      ruler.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        setAdjustValue(layer, adjustSelKey,
          adjustValueOf(layer, adjustSelKey) + (e.key === 'ArrowRight' ? 1 : -1));
        paintAdjust(); update();
      });
    })();
    on('lp-adjust-reset', 'click', () => {
      ADJUST_ITEMS.forEach((it) => setAdjustValue(layer, it.key, 0));
      renderLayerProps(); update();
      setStatus('调整已复原。');
    });
    on('lp-url', 'change', (e) => {
      const url = L.normalizeWebUrl(e.target.value);
      if (!url) { showToast('网址不对，填 http:// 或 https:// 开头的地址'); e.target.value = layer.url || ''; return; }
      layer.url = url; layer.src = url;
      try { layer.name = new URL(url).hostname || layer.name; } catch (_e) {}
      renderLayers(); renderLayerProps(); update();
    });
    on('lp-text', 'input', (e) => { layer.text = e.target.value; update(); });
    on('lp-countdown-hms', 'change', (e) => {
      const sec = L.parseHms(e.target.value);
      if (sec == null || sec < 1) { e.target.value = L.formatHms(layer.countdownSec); return; }
      layer.countdownSec = sec;
      if (!layer.countdownEndsAt) layer.countdownRemainingSec = null;
      e.target.value = L.formatHms(sec);
      update();
    });
    if (layer.type === 'color') {
      const applyColor = () => {
        layer.color = $('lp-color').value;
        layer.color2 = $('lp-gradient').checked ? $('lp-color2').value : '';
        update();
      };
      ['lp-color', 'lp-color2', 'lp-gradient'].forEach((id) => on(id, 'input', applyColor));
    }
  }
  function deleteSelectedLayer() {
    if (blackoutEditBlocked()) return;
    const layer = selectedLayer();
    if (!layer || layer.locked) {
      if (layer) setStatus('图层已锁定，先解锁再删除。');
      return;
    }
    state.previewScene.layers =
      state.previewScene.layers.filter((l) => l.id !== layer.id);
    state.selectedLayerId = null;
    renderLayers();
    renderLayerProps();
    renderMonitors();
    touch();
    setStatus('已删除图层「' + layer.name + '」。');
  }
  /** 删除所有图层：清空当前画布。无确认框，Ctrl+Z 可撤销。 */
  function deleteAllLayers() {
    if (blackoutEditBlocked()) return;
    const count = state.previewScene.layers.length;
    if (!count) { setStatus('画布上已经没有图层了。'); return; }
    state.previewScene.layers = [];
    state.selectedLayerId = null;
    renderLayers();
    renderLayerProps();
    renderMonitors();
    touch();
    showToast('已删除全部 ' + count + ' 个图层（Ctrl+Z 可撤销）');
    setStatus('已删除全部 ' + count + ' 个图层。按 Ctrl+Z 可以撤销。');
  }
  function previewVideoElement(layerId) {
    const el = previewRenderer.elementFor ? previewRenderer.elementFor(layerId) : null;
    if (!el) return null;
    return (el.tagName === 'VIDEO' || el.tagName === 'AUDIO') ? el
      : (el.querySelector && el.querySelector('video,audio'));
  }
  function formatSec(sec) {
    if (L.formatDuration) return L.formatDuration(sec);
    const s = Math.max(0, Math.floor(sec || 0));
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' +
      String(s % 60).padStart(2, '0');
  }
  function updateSeekUI() {
    const layer = selectedLayer();
    const seek = $('lp-seek');
    if (!layer || (layer.type !== 'video' && layer.type !== 'audio') || !seek) return;
    const video = previewVideoElement(layer.id);
    const label = $('lp-seek-time');
    if (!video || !Number.isFinite(video.duration) || !video.duration) {
      if (label) label.textContent = '--:-- / --:--';
      return;
    }
    seek.max = video.duration;
    if (document.activeElement !== seek) seek.value = video.currentTime;
    if (label) {
      label.textContent = formatSec(video.currentTime) + ' / ' + formatSec(video.duration);
    }
  }

  /* Cue 时间线 UI 已在 v0.3 移除（按原版模型，预案即流程）；
     工程文件中的 cues 数据保留兼容，不再展示。 */

  /* 清单66：画布位置/大小入口全去掉，后台自动跟随实际舞台 */

  /* ============================================================
     工程保存 / 打开 / 打包
     ============================================================ */
  async function saveProjectFile() {
    // v0.9.0 清单65：默认名 Adou+月日+时间（如 Adou1222-1541），可改
    const defaultName = L.projectFileName
      ? L.projectFileName(new Date()) : 'Adou';
    if (api && api.saveProject) {
      try {
        const result = await api.saveProject(projectJson(), defaultName, state.projectPath);
        if (result && result.error) {
          setStatus('工程保存失败：' + result.error);
          showToast('工程保存失败');
          return false;
        }
        const filePath = typeof result === 'string' ? result
          : (result && result.path);
        if (filePath) {
          state.projectPath = filePath; // 清单115 之后保存覆盖这个文件
          state.projectName = L.projectDisplayName(filePath) || state.projectName;
          syncV5Chrome();
          const counts = result && result.scenes != null
            ? '（预案 ' + result.scenes + ' 个、素材 ' +
              (result.media || 0) + ' 个，已校验写入）' : '';
          setStatus('工程已保存：' + filePath + counts);
          markProjectSaved();
          return true;
        }
        return false; // 用户在保存框点了取消
      } catch (err) {
        setStatus('工程保存失败：' + (err && err.message ? err.message : err));
        return false;
      }
    }
    // 浏览器预览：下载 JSON
    const blob = new Blob([projectJson()], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = defaultName + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    setStatus('工程 JSON 已下载（浏览器预览模式）。');
    markProjectSaved();
    return true;
  }
  function loadProjectText(text, dir, pathLabel) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (_e) {
      setStatus('打开失败：不是有效的 AdouPlay 工程文件。');
      return;
    }
    let project;
    try {
      project = normalizeToProject(data);
      if (dir && L.applyBaseDir) {
        try { project = ensureProjectDefaults(L.applyBaseDir(project, dir)); }
        catch (_e) { /* 基准目录应用失败则按原路径打开 */ }
      }
      setBlackout(false);
      applyProjectData(project);
      // 清单115：显示工程文件名；记住原路径，保存覆盖原文件。
      // 备份恢复（pathLabel 以「备份 」开头）不记路径，避免覆盖备份。
      if (pathLabel && !/^备份 /.test(pathLabel)) {
        const isPath = /[\\/]/.test(pathLabel);
        state.projectPath = isPath ? pathLabel : '';
        const shown = L.projectDisplayName(pathLabel);
        if (shown) state.projectName = shown;
        const pn = $('project-name');
        if (pn) {
          pn.textContent = state.projectName;
          pn.title = state.projectPath || state.projectName;
        }
      } else {
        state.projectPath = '';
      }
    } catch (err) {
      // v0.9.0 清单64：打开出错绝不静默空白，明确报错且不毁当前工程
      setStatus('工程打开失败：' + (err && err.message ? err.message : err) +
        '。当前工程未被替换，可在文件菜单「恢复备份」找回。');
      showToast('工程打开失败，当前工程未被替换');
      return;
    }
    resetHistory();
    setStatus('工程已打开' + (pathLabel ? '：' + pathLabel : '') +
      '（预案 ' + state.scenes.length + ' 个、素材 ' + state.media.length +
      ' 个、屏幕 ' + state.screens.length + ' 块、显示器 ' +
      state.displayPorts.length + ' 个）' +
      (data.version && data.version < 2 ? '（已从 v' + data.version + ' 自动迁移）' : '') +
      '。');
  }
  async function openProjectFile() {
    if (api && api.openProject) {
      const result = await api.openProject();
      if (!result) return;
      if (typeof result === 'string') loadProjectText(result, '', '');
      else loadProjectText(result.text, result.dir || '', result.path || '');
      return;
    }
    $('file-open-fallback').click();
  }
  $('file-open-fallback').addEventListener('change', (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    file.text().then((text) => loadProjectText(text, '', file.name));
  });
  $('btn-package-project').addEventListener('click', async () => {
    if (!api || !api.packageProject) {
      setStatus('工程打包需要把素材文件复制到打包文件夹，请在 Windows 桌面版里使用。');
      return;
    }
    setStatus('正在打包工程与素材…');
    try {
      const result = await api.packageProject(projectJson());
      if (!result) { setStatus('已取消工程打包。'); return; }
      if (result.error) { setStatus('工程打包失败：' + result.error); return; }
      showToast('工程打包完成，共 ' + result.fileCount + ' 个素材文件');
      if (api.showItemInFolder && result.projectFile) api.showItemInFolder(result.projectFile);
      setStatus('工程打包完成：' + result.dir + '（共 ' + result.fileCount + ' 个文件' +
        (result.missing && result.missing.length
          ? '，有 ' + result.missing.length + ' 个素材文件找不到未打包'
          : '') + '）。把整个文件夹拷到演出电脑即可打开。');
    } catch (err) {
      setStatus('工程打包失败：' + (err && err.message ? err.message : err));
    }
  });

  /* ============================================================
     设置与 MIDI
     ============================================================ */
  const MIDI_ACTIONS = [
    ['nextCue', '下一个预案'], ['prevCue', '上一个预案'],
    ['take', '预编到输出'], ['blackout', '关闭输出开关'],
    ['preset1', '预案 1（按顺序）'], ['preset2', '预案 2（按顺序）'],
    ['preset3', '预案 3（按顺序）'], ['preset4', '预案 4（按顺序）'],
  ];
  let midiAccess = null;
  let midiLearningAction = null;

  function syncSettingsUI() {
    $('toggle-realtime').checked = !!state.settings.realtime;
    $('set-realtime').checked = !!state.settings.realtime;
    $('set-blackout-mute').checked = !!state.settings.blackoutMute;
    const bne = $('set-blackout-noedit');
    if (bne) bne.checked = state.settings.blackoutNoEdit !== false;
    const bae = $('set-blackout-autoexit');
    if (bae) bae.checked = state.settings.blackoutAutoExit !== false;
    const tt = $('set-transition-type');
    if (tt) tt.value = state.settings.transitionType === 'cut' ? 'cut' : 'fade';
    const ts = $('set-transition-sec');
    if (ts && document.activeElement !== ts) ts.value = (state.takeFadeMs / 1000).toFixed(1);
    const mam = $('set-allow-multi-audio');
    if (mam) mam.checked = !!state.settings.allowMultiAudio;
    const pc = $('set-playback-core');
    if (pc) pc.value = L.normalizePlaybackCore(state.settings.playbackCore);
    if (api && api.getMpvStatus) {
      api.getMpvStatus().then((s) => {
        state.mpvAvailable = !!(s && (s.available ||
          (s.native && s.native.available)));
        if (s && s.native) {
          state.nativeHealthyIds = new Set(s.native.healthyIds || []);
          state.nativePendingIds = new Set(s.native.pendingIds || []);
        }
        const el = $('mpv-status-text');
        if (el && s) {
          const tex = s.texture || {};
          const nat = s.native || {};
          el.textContent = false && nat.available
            ? '原生纹理芯可用（libmpv D3D11，只解一份分画布/回显/输出；已确认真画面 ' +
              (nat.healthy || 0) + ' 路、确认中 ' + (nat.pending || 0) +
              ' 路）。确认出真帧才接管，4秒未确认自动回退 mpv/原芯绝不黑。诊断日志：' +
              (nat.diagnosticLog || 'userData/logs/native-diagnostic.log')
            : s.fallbackReason
            ? 'MPV 未出画面，已自动回浏览器核心出画面：' + s.fallbackReason +
              '。诊断日志：' + (s.diagnosticLog || 'userData/logs/mpv-diagnostic.log')
            : s.available
              ? 'MPV 芯可用（进程 ' + s.instances + ' 个，已确认出画面 ' +
                (s.healthy || 0) + ' 路）。输出走 mpv 硬解直出，画布/回显共用抓帧小图只解一份；4秒未确认出画面自动回浏览器核心绝不黑。诊断日志：' +
                (s.diagnosticLog || 'userData/logs/mpv-diagnostic.log')
              : 'MPV 不可用，已自动回浏览器核心输出不黑屏。诊断日志：' +
                (s.diagnosticLog || 'userData/logs/mpv-diagnostic.log');
        }
      }).catch(() => {});
    }
  }
  function setRealtime(on) { setMode(on); }
  function setMode(on) {
    state.settings.realtime = !!on;
    syncSettingsUI();
    applyLayoutForMode();
    if (state.settings.realtime) {
      state.canvasPaused = state.programPaused;
      const progScene = state.scenes.find((sc) => sc.id === state.programSceneId);
      if (progScene && progScene.id !== state.previewSceneId) {
        loadPreview(progScene, { force: true, quiet: true });
      }
      syncRealtimeProgram(true);
      showToast('实时模式：画布画面就是输出画面');
      setStatus('实时模式：画布所见即输出所见，编辑直达输出；单击预案只选中，双击照保存版播出，编辑去预编。');
    } else {
      // 清单82：预编后台排版存预案，不自动播放、不影响正在播的输出
      state.canvasPaused = true;
      showToast('预编模式：后台排版，不自动播放');
      setStatus('预编模式：拉素材/点预案都不自动播放，后台排版保存新预案，不影响正在播出的画面；点「预编到输出」才推送。');
    }
    renderMonitors();
    renderPresets();
    pushProgram._last = ''; // 清单128 切模式强制重推输出防黑屏
    pushProgram(false);
    touch({ realtime: false });
  }
  $('toggle-realtime').addEventListener('change', (e) => setRealtime(e.target.checked));
  $('set-realtime').addEventListener('change', (e) => setRealtime(e.target.checked));
  if ($('set-allow-multi-audio')) {
    $('set-allow-multi-audio').addEventListener('change', (e) => {
      state.settings.allowMultiAudio = e.target.checked;
      normalizeAudio(state.previewScene);
      renderLayers(); renderLayerProps(); renderMonitors();
      touch({ realtime: false });
      setStatus(e.target.checked
        ? '已允许多路声音：多个视频/音乐可同时出声（点喇叭逐个开关）。'
        : '已恢复默认：只有一个主声音，其余视频/音乐自动静音。');
    });
  }
  $('set-blackout-mute').addEventListener('change', (e) => {
    state.settings.blackoutMute = e.target.checked;
    renderMonitors();
    pushProgram(false);
    touch({ realtime: false });
    setStatus(e.target.checked
      ? '关闭输出时静音已开启：画面声音一起停。'
      : '关闭输出时静音已关闭：只关画面，音乐继续播。');
  });
  if ($('set-blackout-noedit')) {
    $('set-blackout-noedit').addEventListener('change', (e) => {
      state.settings.blackoutNoEdit = e.target.checked;
      renderMonitors();
      touch({ realtime: false });
      setStatus(e.target.checked
        ? '关闭输出时禁止编辑已开启：实时编辑被拦住，预编可后台编辑。'
        : '关闭输出时禁止编辑已关闭：输出关闭时也能编辑。');
    });
  }
  if ($('set-blackout-autoexit')) {
    $('set-blackout-autoexit').addEventListener('change', (e) => {
      state.settings.blackoutAutoExit = e.target.checked;
      touch({ realtime: false });
      setStatus(e.target.checked
        ? '调用预案自动打开输出已开启。'
        : '调用预案自动打开输出已关闭：切预案后仍关闭输出，点显示器图标打开。');
    });
  }
  if ($('set-playback-core')) {
    $('set-playback-core').addEventListener('change', (e) => {
      state.settings.playbackCore = L.normalizePlaybackCore(e.target.value);
      state.settings.playbackCoreDefaultV2 = true;
      persistSettings();
      // 清单128 切芯自动重建：清共享帧、代次+1 通知主进程停旧
      // mpv/镜像并重建输出，当前预案自动重播，不用手动重点。
      state.coreEpoch = (state.coreEpoch || 0) + 1;
      state.mpvSharedFrames.clear();
      state.nativeHealthyIds.clear();
      state.nativePendingIds.clear();
      state.nativeFrames.clear();
      pushProgram._last = '';
      const hasProgram = state.programSnapshot &&
        state.programSnapshot.layers && state.programSnapshot.layers.length;
      pushProgram(!!hasProgram && !state.blackout);
      renderMonitors();
      touch({ realtime: false });
      setStatus(state.settings.playbackCore === 'browser'
        ? '播放芯已切浏览器核心：输出自动重建并重播当前预案。'
        : '播放芯已切 MPV（默认）：输出自动重建并重播当前预案，起不来自动回退不黑屏。');
      syncSettingsUI();
    });
  }
  if ($('set-transition-type')) {
    $('set-transition-type').addEventListener('change', (e) => {
      state.settings.transitionType = e.target.value === 'cut' ? 'cut' : 'fade';
      touch({ realtime: false });
      setStatus(state.settings.transitionType === 'cut'
        ? '转场已设为直切：切预案立即换画面。'
        : '转场已设为淡入淡出：大屏与监视器一起淡。');
    });
  }
  if ($('set-transition-sec')) {
    $('set-transition-sec').addEventListener('change', (e) => {
      const ms = Math.round(clampNum(e.target.value, 0, 5, 0.5) * 1000);
      state.takeFadeMs = ms;
      state.fadeOutMs = ms;
      const tf = $('take-fade-ms'); if (tf) tf.value = ms;
      syncV5Chrome();
      touch({ realtime: false });
      setStatus('转场时长已设为 ' + (ms / 1000).toFixed(1) + ' 秒。');
    });
  }
  $('btn-settings').addEventListener('click', openSettings);
  $('btn-settings-close').addEventListener('click', () => {
    midiLearningAction = null;
    $('settings-modal').classList.add('hidden');
  });
  $('settings-modal').addEventListener('click', (e) => {
    if (e.target === $('settings-modal')) $('settings-modal').classList.add('hidden');
  });

  function describeMapping(mapping) {
    if (!mapping) return '未绑定';
    const kind = mapping.kind === 'cc' ? 'CC' : 'Note';
    return kind + ' ' + mapping.number + ' · 通道 ' + mapping.channel;
  }
  function renderMidiActions() {
    const box = $('midi-actions');
    if (!box) return; // MIDI 控制区已删
    box.innerHTML = '';
    MIDI_ACTIONS.forEach(([action, label]) => {
      const row = document.createElement('div');
      row.className = 'midi-row' + (midiLearningAction === action ? ' learning' : '');
      const mapping = state.settings.midiMappings[action];
      row.innerHTML =
        '<span class="midi-action">' + escapeHtml(label) + '</span>' +
        '<span class="midi-mapping">' +
          (midiLearningAction === action
            ? '请按下 MIDI 控制器上的按键/旋钮…'
            : escapeHtml(describeMapping(mapping))) + '</span>' +
        '<button class="btn btn-small" data-act="learn">' +
          (midiLearningAction === action ? '取消学习' : '学习') + '</button>' +
        '<button class="btn btn-small" data-act="clear" ' +
          (mapping ? '' : 'disabled') + '>清除</button>';
      row.querySelector('[data-act="learn"]').addEventListener('click', () => {
        if (!midiAccess) {
          $('midi-status').textContent =
            '请先点「启用 MIDI」并允许浏览器/Electron 访问 MIDI 设备，再学习绑定。';
          return;
        }
        midiLearningAction = midiLearningAction === action ? null : action;
        renderMidiActions();
      });
      row.querySelector('[data-act="clear"]').addEventListener('click', () => {
        delete state.settings.midiMappings[action];
        renderMidiActions();
        touch({ realtime: false });
      });
      box.appendChild(row);
    });
  }
  function executeMidiAction(action) {
    if (state.locked && action !== 'nextCue' && action !== 'prevCue') return;
    if (action === 'nextCue') advancePreset(1, false, 'MIDI');
    else if (action === 'prevCue') advancePreset(-1, false, 'MIDI');
    else if (action === 'take') take({ exitBlackout: true, source: 'MIDI' });
    else if (action === 'blackout') setBlackout(!state.blackout, 'MIDI');
    else if (action.startsWith('mainKV')) recallMainKV(Number(action.slice(6)) - 1, 'MIDI');
    else if (action.startsWith('preset')) {
      const scene = state.scenes[Number(action.slice(6)) - 1];
      if (scene) {
        if (state.settings.realtime) recallScene(scene, 'MIDI'); else loadPreview(scene);
      }
      else setStatus('MIDI 触发的预案序号超出当前预案数量。');
    }
  }
  function handleMidiMessage(event) {
    const data = event.data || [];
    const status = data[0] || 0;
    const command = status & 0xf0;
    let kind = null;
    if (command === 0x90 && data[2] > 0) kind = 'noteon';
    else if (command === 0xb0) kind = 'cc';
    if (!kind) return;
    const msg = {
      kind: kind,
      channel: (status & 0x0f) + 1,
      number: data[1],
      value: data[2],
      status: status,
      data: [...data],
    };
    if (midiLearningAction) {
      state.settings.midiMappings[midiLearningAction] = {
        kind: msg.kind, channel: msg.channel, number: msg.number,
      };
      const label = (MIDI_ACTIONS.find(([a]) => a === midiLearningAction) || [])[1];
      midiLearningAction = null;
      renderMidiActions();
      touch({ realtime: false });
      $('midi-status').textContent = '已绑定「' + label + '」← ' + describeMapping(msg) + '。';
      return;
    }
    for (const [action] of MIDI_ACTIONS) {
      const mapping = state.settings.midiMappings[action];
      if (mapping && midiMatchesSafe(mapping, msg)) {
        executeMidiAction(action);
        break;
      }
    }
  }
  function refreshMidiInputs() {
    if (!midiAccess) return;
    const names = [];
    midiAccess.inputs.forEach((input) => {
      input.onmidimessage = handleMidiMessage;
      names.push(input.name || 'MIDI 输入');
    });
    $('midi-inputs').textContent = names.length
      ? '已连接输入：' + names.join('、')
      : '未检测到 MIDI 输入设备，请检查 USB 连接后重新启用。';
    $('midi-status').textContent = names.length
      ? 'MIDI 已启用。为动作点「学习」后按下控制器按键即可绑定；绑定会保存在工程设置里。'
      : 'MIDI 已启用，但没有输入设备。';
  }
  if ($('btn-midi-enable')) $('btn-midi-enable').addEventListener('click', async () => {
    if (!navigator.requestMIDIAccess) {
      $('midi-status').textContent =
        '当前环境不支持 Web MIDI（navigator.requestMIDIAccess 不可用），无法使用 MIDI 控制。';
      return;
    }
    try {
      midiAccess = await navigator.requestMIDIAccess({ sysex: false });
      midiAccess.onstatechange = refreshMidiInputs;
      refreshMidiInputs();
      renderMidiActions();
    } catch (_e) {
      $('midi-status').textContent =
        'MIDI 访问被拒绝或设备不可用，请检查系统权限与设备连接后重试。';
    }
  });

  /* ============================================================
     页签 / 快捷键 / 时钟
     ============================================================ */
  /* ---------------- 快捷键（翻页笔零设置） ---------------- */
  function anyModalOpen() {
    return ['screen-modal','settings-modal','help-modal','widget-modal','log-modal','recovery-modal','close-modal']
      .some((id) => { const el = $(id); return el && !el.classList.contains('hidden'); }) ||
      !!document.getElementById('ask-dialog') || !!document.getElementById('shortcut-capture');
  }
  window.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    // 清单110 快捷键设置模式：按键直接绑到刚点的预案框
    if (shortcutSetMode) {
      if (e.key === 'Escape') {
        e.preventDefault(); setShortcutSetMode(false); return;
      }
      const target = state.scenes.find((sc) => sc.id === shortcutSetTargetId);
      if (target && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === 'Delete') {
          e.preventDefault(); applyShortcutKey(target, ''); return;
        }
        if (!validShortcutKey(e.key)) {
          e.preventDefault();
          setStatus('这个键是系统播控键，换个字母 / 数字 / F 键。');
          return;
        }
        e.preventDefault(); e.stopPropagation();
        applyShortcutKey(target, validShortcutKey(e.key));
        // 不清目标：按 1 再按 2 直接改成 2（Zhang 2026-12-27 bug）；
        // 点别的预案框才换目标，Esc 退出。
        renderPresets();
        return;
      }
      if (e.key !== 'Tab') e.preventDefault();
      return;
    }
    const tag = (e.target.tagName || '').toLowerCase();
    const inField = tag === 'input' || tag === 'textarea' || tag === 'select' ||
      e.target.isContentEditable;
    // 真正打字的字段才拦导航键；滑杆/下拉/按钮聚焦时方向键照样翻预案，
    // 快捷键播出后不用鼠标点回来（Zhang 反馈）
    const inputType = tag === 'input' ? (e.target.type || 'text') : '';
    const inTextField = tag === 'textarea' || e.target.isContentEditable ||
      (tag === 'input' && !['range', 'checkbox', 'radio', 'button'].includes(inputType));
    const isNextKey = e.key === 'PageDown';
    const isPrevKey = e.key === 'PageUp';
    if (state.locked) {
      if (e.code === 'Space') {
        e.preventDefault(); toggleProgressPlay(); // 空格=暂停/继续
      } else if (isNextKey || e.key === 'ArrowRight') {
        e.preventDefault(); advanceOrFlipDoc(1, true, '翻页笔');
      } else if (isPrevKey || e.key === 'ArrowLeft') {
        e.preventDefault(); advanceOrFlipDoc(-1, true, '翻页笔');
      }
      return;
    }
    if (e.key === 'Escape') {
      if (state.webInteractLayerId) { exitWebInteract(); return; } // 清单150
      if (!$('screen-modal').classList.contains('hidden')) {
        if (!$('add-port-popup').classList.contains('hidden')) {
          $('add-port-popup').classList.add('hidden');
        } else {
          cancelScreenManager();
        }
        return;
      }
      if (!$('settings-modal').classList.contains('hidden')) {
        $('settings-modal').classList.add('hidden'); return;
      }
      if (!$('help-modal').classList.contains('hidden')) {
        $('help-modal').classList.add('hidden'); return;
      }
      for (const id of ['widget-modal','log-modal','recovery-modal','close-modal']) {
        const el = $(id);
        if (el && !el.classList.contains('hidden')) { el.classList.add('hidden'); return; }
      }
      const cm = $('context-menu');
      if (cm && !cm.classList.contains('hidden')) { cm.classList.add('hidden'); return; }
      document.querySelectorAll('.menu-dropdown,.submenu').forEach((el) => el.classList.add('hidden'));
      if (state.handMode) { state.handTool = false; document.body.classList.remove('hand-mode'); return; }
      if ($('program-monitor').classList.contains('enlarged')) {
        $('program-monitor').classList.remove('enlarged'); fitMonitors(); return;
      }
      return;
    }
    if (anyModalOpen()) return;
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (inField && e.target.blur) e.target.blur();
      savePreset();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !inTextField) {
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
      if (key === 'y') { e.preventDefault(); redo(); return; }
      if (key === 'm') { e.preventDefault(); saveCanvasToSlot(); return; }
      if (key === 'n') { e.preventDefault(); newProject(); return; }
      if (key === 'o') { e.preventDefault(); openProjectFile(); return; }
      if (key === 's') { e.preventDefault(); saveProjectFile(); return; }
      if (key === 'd') { e.preventDefault(); if (!state.presetParamsOnly && !blackoutEditBlocked()) duplicateSelectedLayer(); return; }
      if (key === 'c') { e.preventDefault(); if (!state.presetParamsOnly) copySelectedLayer(); return; }
      if (key === 'v') { e.preventDefault(); pasteLayer(); return; }
      if (key === '=' || key === '+') { e.preventDefault(); setCanvasZoom(state.canvasZoom * 1.2); return; }
      if (key === '-') { e.preventDefault(); setCanvasZoom(state.canvasZoom / 1.2); return; }
      if (key === '0') { e.preventDefault(); setCanvasZoom(1); return; }
    }
    if (inTextField) return;
    if (e.repeat && !e.key.startsWith('Arrow')) return;
    const formCtl = tag === 'button' || tag === 'select' ||
      (tag === 'input' && ['range','checkbox','radio','button','color'].includes(inputType));
    if (formCtl && (e.code === 'Space' || e.key.startsWith('Arrow') || e.key === 'Enter')) return;
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      const hit = state.scenes.find((sc) => sc.shortcut &&
        sc.shortcut.toLowerCase() === String(e.key).toLowerCase());
      if (hit) {
        e.preventDefault();
        recallScene(hit, '快捷键'); // 快捷键直接播出（预编模式也一样）
        return;
      }
    }
    const layer = selectedLayer();
    if (isNextKey) { e.preventDefault(); advanceOrFlipDoc(1, false, '翻页笔'); return; }
    if (isPrevKey) { e.preventDefault(); advanceOrFlipDoc(-1, false, '翻页笔'); return; }
    if (e.code === 'Space') {
      // 空格 = 视频暂停/继续（Zhang 定），不再切下一个预案；
      // 输入框聚焦时上面已 return，空格正常打字。
      e.preventDefault();
      if (e.target && e.target.blur && tag === 'button') e.target.blur();
      toggleProgressPlay();
      return;
    }
    if (e.key.startsWith('Arrow')) {
      const nudge = e.shiftKey || e.key === 'ArrowUp' || e.key === 'ArrowDown';
      if (!nudge) {
        // 左右键 = 上一个/下一个预案，以当前正在播的为基准
        e.preventDefault();
        advanceOrFlipDoc(e.key === 'ArrowRight' ? 1 : -1, false, '快捷键');
        return;
      }
      if (layer && !layer.locked && state.blackout && state.settings.blackoutNoEdit &&
          state.settings.realtime) {
        e.preventDefault(); blackoutEditBlocked(); return;
      }
      if (layer && !layer.locked) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        if (e.key === 'ArrowLeft') layer.x -= step;
        if (e.key === 'ArrowRight') layer.x += step;
        if (e.key === 'ArrowUp') layer.y -= step;
        if (e.key === 'ArrowDown') layer.y += step;
        renderMonitors(); syncPropInputs(layer); touch();
      }
      return;
    }
    if (inField) return;
    if (e.key === 'Delete') {
      if (!state.presetParamsOnly && !blackoutEditBlocked()) deleteSelectedLayer();
    }
  });

  setInterval(() => {
    const now = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    $('clock').textContent = now;
    if (state.locked) $('lock-clock').textContent = now;
    updateSeekUI();
  }, 250);

  /* ============================================================
     v0.3 模块布局：可移动 / 可调大小 / 折叠隐藏 / 双模式记忆
     ============================================================ */
  const MODULE_TITLES = {
    canvas: '画布', monitor: '回看', params: '参数设置', presets: '预案',
  };
  let layoutsByMode = loadLayouts();
  function loadLayouts() {
    try {
      const raw = localStorage.getItem('stageplay-layout-v3');
      return L.normalizeLayoutsByMode(raw ? JSON.parse(raw) : null);
    } catch (_e) { return L.defaultLayoutsByMode(); }
  }
  function saveLayouts() {
    try { localStorage.setItem('stageplay-layout-v3', JSON.stringify(layoutsByMode)); }
    catch (_e) { /* 隐私模式等情况下忽略 */ }
  }
  function currentLayout() {
    return layoutsByMode[state.settings.realtime ? 'realtime' : 'preedit'];
  }
  function setCurrentLayout(layout) {
    layoutsByMode[state.settings.realtime ? 'realtime' : 'preedit'] =
      L.normalizeLayout(layout);
    saveLayouts();
    applyLayout();
  }
  function applyLayoutForMode() { applyLayout(); }
  function applyLayout() {
    const layout = currentLayout();
    const root = document.documentElement.style;
    root.setProperty('--left-w', layout.sizes.leftWidth + 'px');
    root.setProperty('--right-w', layout.sizes.rightWidth + 'px');
    root.setProperty('--bottom-h', layout.sizes.bottomHeight + 'px');
    root.setProperty('--output-w', layout.sizes.outputWidth + 'px');
    // 先把全部模块收回 store 并缓存引用再清空区域：直接 innerHTML=''
    // 会把模块摘离 DOM，之后 $('module-'+id) 找不到（null.classList），
    // 且模块永久丢失。第二次 applyLayout（切模式/拖停靠）必触发。
    const moduleEls = {};
    ['monitor','params','presets'].forEach((id) => {
      moduleEls[id] = $('module-' + id);
      if (moduleEls[id]) $('module-store').appendChild(moduleEls[id]);
    });
    ['left', 'right', 'bottom'].forEach((zone) => {
      const container = $('zone-' + zone);
      container.innerHTML = '';
      const ids = layout.zones[zone].filter((id) => !layout.hidden.includes(id));
      ids.forEach((id, i) => {
        if (i > 0) container.appendChild(makeModuleSplitter(zone, ids[i - 1], id));
        const el = moduleEls[id];
        if (!el) return;
        el.classList.toggle('collapsed', layout.collapsed.includes(id));
        const sized = layout.sizes.moduleHeights[id];
        if (zone !== 'bottom' && sized && i < ids.length - 1 &&
            !layout.collapsed.includes(id)) {
          el.classList.add('module-sized');
          el.style.height = sized + 'px';
          el.style.width = '';
        } else if (zone === 'bottom' && id === 'output') {
          el.classList.remove('module-sized');
          el.style.height = ''; el.style.width = '';
        } else {
          el.classList.remove('module-sized');
          el.style.height = ''; el.style.width = '';
        }
        container.appendChild(el);
      });
    });
    // 隐藏模块收回 store
    layout.hidden.forEach((id) => { if (moduleEls[id]) $('module-store').appendChild(moduleEls[id]); });
    // 清单70：左侧没模块（素材面板已删）时整区+分隔条隐藏，空间全给画布；
    // 用户把模块拖到左侧时自动回来。
    const leftIds = layout.zones.left.filter((id) => !layout.hidden.includes(id));
    $('zone-left').style.display = leftIds.length ? '' : 'none';
    const leftSplit = document.querySelector('.splitter[data-split="leftWidth"]');
    if (leftSplit) leftSplit.style.display = leftIds.length ? '' : 'none';
    const cvEl = $('module-canvas');
    if (cvEl) cvEl.style.display = layout.hidden.includes('canvas') ? 'none' : '';
    requestAnimationFrame(fitMonitors);
  }
  function makeModuleSplitter(zone, beforeId, afterId) {
    const sp = document.createElement('div');
    sp.className = 'module-splitter ' +
      (zone === 'bottom' ? 'module-splitter-v' : 'module-splitter-h');
    sp.title = '';
    sp.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      sp.classList.add('dragging');
      const layout = currentLayout();
      const startPos = zone === 'bottom' ? e.clientX : e.clientY;
      const beforeEl = $('module-' + beforeId);
      const startSize = zone === 'bottom'
        ? beforeEl.getBoundingClientRect().width
        : beforeEl.getBoundingClientRect().height;
      const startOutputW = layout.sizes.outputWidth;
      let lastValue = null;
      // v0.7.0 去卡顿：拖动中只改样式变量/元素尺寸，绝不每帧重建
      // 整个布局（旧版 setCurrentLayout 每帧搬移全部模块 = 卡死根因）；
      // 松手才写入布局并保存。底部输出宽以起始值为准（旧版每帧
      // cur+delta 累加，越拖越飞）。
      const move = (ev) => {
        const delta = (zone === 'bottom' ? ev.clientX : ev.clientY) - startPos;
        if (zone === 'bottom') {
          if (beforeId === 'output' || afterId === 'output') {
            lastValue = beforeId === 'output'
              ? startOutputW + delta : startOutputW - delta;
            lastValue = Math.max(180, Math.min(720, lastValue));
            document.documentElement.style.setProperty(
              '--output-w', lastValue + 'px');
          } else {
            beforeEl.style.flex = 'none';
            beforeEl.style.width = Math.max(220, startSize + delta) + 'px';
          }
        } else {
          lastValue = Math.max(60, startSize + delta);
          beforeEl.classList.add('module-sized');
          beforeEl.style.height = lastValue + 'px';
        }
        requestAnimationFrame(fitMonitors);
      };
      const up = () => {
        sp.classList.remove('dragging');
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        if (lastValue == null) return;
        if (zone === 'bottom') {
          if (beforeId === 'output' || afterId === 'output') {
            setCurrentLayout(L.resizeLayout(currentLayout(),
              'outputWidth', lastValue));
          }
        } else {
          setCurrentLayout(L.resizeLayout(currentLayout(),
            'moduleHeight:' + beforeId, lastValue));
        }
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    sp.addEventListener('dblclick', () => {
      const layout = currentLayout();
      if (zone === 'bottom') {
        setCurrentLayout(L.resizeLayout(layout, 'outputWidth',
          L.defaultLayout().sizes.outputWidth));
      } else {
        const next = L.normalizeLayout(L.clone(layout));
        delete next.sizes.moduleHeights[beforeId];
        setCurrentLayout(next);
      }
    });
    return sp;
  }
  // 区域分隔条（左/右宽、底部高）
  document.querySelectorAll('.splitter[data-split]').forEach((sp) => {
    const key = sp.dataset.split;
    sp.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      sp.classList.add('dragging');
      const startX = e.clientX, startY = e.clientY;
      const startVal = currentLayout().sizes[key];
      const varName = { leftWidth: '--left-w', rightWidth: '--right-w',
        bottomHeight: '--bottom-h' }[key];
      let lastValue = startVal;
      const move = (ev) => {
        let delta = 0;
        if (key === 'leftWidth') delta = ev.clientX - startX;
        else if (key === 'rightWidth') delta = startX - ev.clientX;
        else if (key === 'bottomHeight') delta = startY - ev.clientY;
        lastValue = startVal + delta;
        // 拖动中只改 CSS 变量，松手才保存（去卡顿）
        document.documentElement.style.setProperty(varName,
          lastValue + 'px');
        requestAnimationFrame(fitMonitors);
      };
      const up = () => {
        sp.classList.remove('dragging');
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        setCurrentLayout(L.resizeLayout(currentLayout(), key, lastValue));
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    sp.addEventListener('dblclick', () => {
      setCurrentLayout(L.resizeLayout(currentLayout(), key,
        L.defaultLayout().sizes[key]));
    });
  });
  // 模块标题栏拖拽停靠
  document.querySelectorAll('.module[data-module]').forEach((el) => {
    const id = el.dataset.module;
    const title = el.querySelector('.module-drag');
    const collapseBtn = el.querySelector('.module-collapse');
    if (collapseBtn) {
      collapseBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        // v0.7.0：折叠/展开只切自身 class + 保存，不重建整个布局
        const layout = L.normalizeLayout(L.clone(currentLayout()));
        if (layout.collapsed.includes(id)) {
          layout.collapsed = layout.collapsed.filter((x) => x !== id);
        } else layout.collapsed.push(id);
        layoutsByMode[state.settings.realtime ? 'realtime' : 'preedit'] =
          layout;
        saveLayouts();
        el.classList.toggle('collapsed', layout.collapsed.includes(id));
        collapseBtn.textContent = layout.collapsed.includes(id) ? '▸' : '▾';
        requestAnimationFrame(fitMonitors);
      });
    }
    if (!title) return;
    title.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button') || e.button !== 0) return;
      const startX = e.clientX, startY = e.clientY;
      let dragging = false;
      const ghost = $('dock-ghost');
      const indicator = $('dock-indicator');
      const move = (ev) => {
        if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 7) return;
        if (!dragging) {
          dragging = true;
          el.classList.add('drag-source');
          ghost.innerHTML = '⠿ ' + MODULE_TITLES[id] +
            '<small>拖到左 / 右 / 底部区域松开停靠</small>';
          ghost.classList.remove('hidden');
        }
        ghost.style.left = (ev.clientX + 14) + 'px';
        ghost.style.top = (ev.clientY + 14) + 'px';
        const target = dockTargetAt(ev.clientX, ev.clientY, id);
        if (target) {
          const r = target.rect;
          indicator.style.left = r.left + 'px';
          indicator.style.top = r.top + 'px';
          indicator.style.width = r.width + 'px';
          indicator.style.height = r.height + 'px';
          indicator.classList.remove('hidden');
        } else indicator.classList.add('hidden');
      };
      const up = (ev) => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        ghost.classList.add('hidden');
        indicator.classList.add('hidden');
        el.classList.remove('drag-source');
        if (!dragging) return;
        const target = dockTargetAt(ev.clientX, ev.clientY, id);
        if (target) {
          setCurrentLayout(L.moveModule(currentLayout(), id, target.zone, target.index));
          setStatus('模块「' + MODULE_TITLES[id] + '」已停靠到' +
            ({ left: '左侧', right: '右侧', bottom: '底部' })[target.zone] +
            '。布局自动保存，实时/预编各记一份。');
        }
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
  });
  function dockTargetAt(x, y, draggedId) {
    const layout = currentLayout();
    const zones = ['left', 'right', 'bottom'].map((zone) => ({
      zone, el: $('zone-' + zone),
    }));
    // 底部区域：指针在底部条或窗口下部
    const bottomRect = $('zone-bottom').getBoundingClientRect();
    let zone = null;
    if (y > bottomRect.top - 30) zone = 'bottom';
    else if (x < window.innerWidth * 0.24) zone = 'left';
    else if (x > window.innerWidth * 0.76) zone = 'right';
    else return null;
    const container = $('zone-' + zone);
    const ids = layout.zones[zone].filter((id) =>
      id !== draggedId && !layout.hidden.includes(id));
    let index = ids.length;
    for (let i = 0; i < ids.length; i += 1) {
      const modEl = $('module-' + ids[i]);
      if (!modEl) continue;
      const r = modEl.getBoundingClientRect();
      const mid = zone === 'bottom' ? r.left + r.width / 2 : r.top + r.height / 2;
      if ((zone === 'bottom' ? x : y) < mid) { index = i; break; }
    }
    const cr = container.getBoundingClientRect();
    let rect;
    if (zone === 'bottom') {
      const w = Math.max(220, cr.width / (ids.length + 1));
      rect = { left: cr.left + index * w, top: cr.top, width: w, height: cr.height };
    } else {
      const h = Math.max(110, cr.height / (ids.length + 1));
      rect = { left: cr.left, top: cr.top + index * h, width: cr.width, height: h };
    }
    return { zone, index, rect };
  }
  function toggleModuleVisible(id) {
    const layout = L.normalizeLayout(L.clone(currentLayout()));
    if (layout.hidden.includes(id)) {
      layout.hidden = layout.hidden.filter((x) => x !== id);
    } else layout.hidden.push(id);
    setCurrentLayout(layout);
  }
  function resetLayout() {
    layoutsByMode[state.settings.realtime ? 'realtime' : 'preedit'] = L.defaultLayout();
    saveLayouts();
    applyLayout();
    setStatus('已恢复默认布局（' +
      (state.settings.realtime ? '实时模式' : '预编模式') + '）。');
  }

  /* ---------------- 菜单 ---------------- */
  function hideMenuDropdown() {
    $('menu-dropdown').classList.add('hidden');
    document.querySelectorAll('.menu-item.open')
      .forEach((b) => b.classList.remove('open'));
  }
  function openSettings() {
    syncSettingsUI();
    $('settings-modal').classList.remove('hidden');
  }
  function menuItems(name) {
    const layout = currentLayout();
    const moduleToggle = (id) => ({
      label: (layout.hidden.includes(id) ? '显示' : '隐藏') + '「' + MODULE_TITLES[id] + '」',
      action: () => toggleModuleVisible(id),
    });
    const menus = {
      file: [
        { label: '新建工程', shortcut: 'Ctrl+N', action: newProject },
        { label: '打开工程…', shortcut: 'Ctrl+O', action: () => openProjectFile() },
        { label: '保存工程', shortcut: 'Ctrl+S', action: () => saveProjectFile() },
        { divider: true },
        { label: '撤销', shortcut: 'Ctrl+Z', action: undo },
        { label: '重做', shortcut: 'Ctrl+Y', action: redo },
        { divider: true },
        { label: '工程打包（工程＋素材带走）', action: () => $('btn-package-project').click() },
        { label: '恢复备份…', action: () => checkBackupRecovery(true) },
        { divider: true },
        { label: '添加素材…', action: importMedia },
        { label: '批量重新链接丢失素材…', action: relinkMissingMedia },
        { label: '操作日志…', action: openOpLog },
      ],
      layout: [
        { label: '恢复默认布局', action: resetLayout },
        { divider: true },
        moduleToggle('canvas'), moduleToggle('monitor'),
        moduleToggle('params'), moduleToggle('presets'),
        { divider: true },
        { label: '拖模块标题栏移动 · 拖分隔条调大小', action: () => {
          setStatus('按住任意模块标题栏（⠿）拖到左/右/底部即可停靠；拖模块之间的分隔条调整大小，双击恢复默认。');
        } },
      ],
      settings: [
        { label: '设置…', action: openSettings },
      ],
    };
    return menus[name] || [];
  }
  document.querySelectorAll('.menu-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      // 设置点开直接进设置，不再弹子菜单
      if (btn.dataset.menu === 'settings') {
        hideMenuDropdown();
        openSettings();
        return;
      }
      const dropdown = $('menu-dropdown');
      const wasOpen = btn.classList.contains('open');
      hideMenuDropdown();
      if (wasOpen) return;
      btn.classList.add('open');
      dropdown.innerHTML = '';
      menuItems(btn.dataset.menu).forEach((item) => {
        if (item.divider) {
          const d = document.createElement('div');
          d.className = 'menu-divider';
          dropdown.appendChild(d);
          return;
        }
        const b = document.createElement('button');
        b.innerHTML = '<span>' + escapeHtml(item.label) + '</span>' +
          (item.shortcut ? '<span class="menu-shortcut">' + escapeHtml(item.shortcut) + '</span>' : '');
        b.addEventListener('click', () => { hideMenuDropdown(); item.action(); });
        dropdown.appendChild(b);
      });
      dropdown.style.left = btn.offsetLeft + 'px';
      dropdown.classList.remove('hidden');
    });
  });

  /* ---------------- 工具条 / 模式 / 插入 ---------------- */
  function newProject() {
    if (!window.confirm('新建工程？当前工程未保存的修改将丢失（自动保存的草稿会被新工程覆盖）。')) return;
    const project = ensureProjectDefaults(L.createEmptyProject());
    state.projectPath = '';
    applyProjectData(project);
    resetHistory();
    setStatus('已新建空工程：显示器和屏幕已自动配好，把素材拖到画布就能播。');
  }
  $('mode-realtime').addEventListener('click', () => setMode(true));
  $('mode-preedit').addEventListener('click', () => setMode(false));
  function setCanvasZoom(zoom) {
    // 清单116 手动缩放：zoom 是相对适应比例的倍数，落成绝对比例保存，
    // 之后拖模块大小画布不再自己变大变小。左上角锚点：平移不变。
    const monitor = $('preview-monitor');
    const fit = Math.min(monitor.clientWidth / state.canvas.width,
      monitor.clientHeight / state.canvas.height) || state.canvasScale || 1;
    state.canvasScale = Math.max(0.02, Math.min(4, fit * zoom));
    if (zoom === 1) { state.canvasPanX = 0; state.canvasPanY = 0; }
    fitMonitors();
    renderVirtualOverlay();
  }
  $('btn-zoom-in').addEventListener('click', () => setCanvasZoom(state.canvasZoom * 1.2));
  $('btn-zoom-out').addEventListener('click', () => setCanvasZoom(state.canvasZoom / 1.2));
  $('btn-zoom-fit').addEventListener('click', () => setCanvasZoom(1));
  $('btn-hand').addEventListener('click', () => {
    state.handMode = !state.handMode;
    $('btn-hand').classList.toggle('active', state.handMode);
    $('preview-monitor').classList.toggle('hand-mode', state.handMode);
    setStatus(state.handMode
      ? '手形工具：按住拖动画布平移，再点一次手形退出。'
      : '已退出手形工具。');
  });

  /* ---------------- 屏幕管理弹窗接线 ---------------- */
  $('btn-add-port').addEventListener('click', openAddPort);
  $('btn-add-screen').addEventListener('click', addScreen);
  $('add-port-confirm').addEventListener('click', confirmAddPort);
  $('add-port-cancel').addEventListener('click',
    () => $('add-port-popup').classList.add('hidden'));
  $('add-port-close').addEventListener('click',
    () => $('add-port-popup').classList.add('hidden'));
  $('btn-screen-apply').addEventListener('click',
    () => applyScreenManager(false));
  $('btn-screen-confirm').addEventListener('click',
    () => applyScreenManager(true));
  $('btn-screen-cancel').addEventListener('click', cancelScreenManager);
  $('btn-screen-close').addEventListener('click', cancelScreenManager);
  $('screen-modal').addEventListener('click', (e) => {
    if (e.target === $('screen-modal')) cancelScreenManager();
  });
  document.querySelectorAll('.sm-zoom').forEach((btn) => {
    btn.addEventListener('click', () => {
      const parts = btn.dataset.zoom.split(':');
      const kind = parts[0];
      if (parts[1] === 'fit') smZoom[kind] = 1;
      else if (parts[1] === '+') smZoom[kind] = Math.min(4, smZoom[kind] * 1.25);
      else smZoom[kind] = Math.max(0.25, smZoom[kind] / 1.25);
      renderZone(kind);
    });
  });
  ['sm-map-zone', 'sm-layout-zone'].forEach((id) => {
    $(id).addEventListener('pointerdown', (e) => {
      if (e.target === $(id) ||
          e.target.classList.contains('sm-zone-empty')) {
        state.selectedPortId = null;
        state.selectedScreenId = null;
        renderScreenManager();
      }
    });
  });
  $('btn-screen-manager').addEventListener('click', openScreenManager);
  if ($('btn-screen-fullscreen')) {
    $('btn-screen-fullscreen').addEventListener('click', () => {
      const box = document.querySelector('.screen-modal-box');
      const full = box.classList.toggle('sm-fullscreen');
      $('btn-screen-fullscreen').textContent = full ? '⛶ 恢复' : '⛶ 放大';
      requestAnimationFrame(() => renderScreenManager());
    });
  }
  if ($('btn-identify-3')) {
    $('btn-identify-3').addEventListener('click', identifyDisplays);
  }
  $('btn-help-close').addEventListener('click', () =>
    $('help-modal').classList.add('hidden'));

  /* ---------------- 实时画面视图 / 进度条 ---------------- */
  function renderMonitorTabs() { /* 清单69：全画布/显示器切换去掉，回显固定按实际布局 */ state.monitorView = 'all'; }
  $('program-monitor').addEventListener('dblclick', () => {
    $('program-monitor').classList.toggle('enlarged');
    requestAnimationFrame(fitMonitors);
  });
  function progressLayer() {
    const sel = selectedLayer();
    if (sel && ['video', 'playlist', 'audio'].includes(sel.type)) return sel;
    return primaryMediaLayer(state.previewScene);
  }
  /** 场景主媒体图层：主声音优先，否则第一个可见视频/播放列表/音乐 */
  function primaryMediaLayer(scene) {
    if (!scene) return null;
    const layers = scene.layers || [];
    return layers.find((l) => l.id === scene.soundLayerId &&
        ['video', 'playlist', 'audio'].includes(l.type)) ||
      layers.find((l) => l.type === 'audio' ||
        (l.visible && (l.type === 'video' || l.type === 'playlist'))) || null;
  }
  function mediaElementOf(renderer, layer) {
    if (!renderer || !layer || !renderer.elementFor) return null;
    const el = renderer.elementFor(layer.id);
    if (!el) return null;
    return (el.tagName === 'VIDEO' || el.tagName === 'AUDIO') ? el
      : (el.querySelector ? el.querySelector('video,audio') : null);
  }
  /* 清单125 共享帧图层进度：画布视频已停解码，时长取 mpv 帧
     报告、当前时间取统一主时钟（与输出同帧），不靠本地元素。 */
  function sharedProgress(layer) {
    if (!layer) return null;
    const srcId = layer.cloneOf || layer.id;
    const nativeFrame = nativeHealthyIds().has(srcId)
      ? state.nativeFrames.get(srcId) : null;
    if (!nativeFrame && !mpvSharedEchoIds().has(srcId)) return null;
    const frame = nativeFrame || state.mpvSharedFrames.get(srcId);
    const duration = frame && Number(frame.duration) || 0;
    if (!(duration > 0)) return null;
    // 清单157 进度跟实际视频走：以原生芯上报的真实 timePos 为准，
    // 加上报后流逝时间平滑；克隆组共用源层同一进度。
    let current = null;
    if (frame.timePos != null && Number.isFinite(Number(frame.timePos))) {
      current = Number(frame.timePos);
      if (!state.programPaused && frame.at) {
        current += Math.max(0, (Date.now() - frame.at) / 1000);
      }
      if (current > duration) current = duration;
    } else if (state.syncClock && state.syncClock.playing && L.expectedSyncTime) {
      current = L.expectedSyncTime(state.syncClock, {...layer, id: srcId}, duration, Date.now());
    }
    if (current == null) current = layer.trimIn || 0;
    current = Math.max(0, Math.min(duration, current));
    return { layer: layer, el: { paused: !!state.programPaused },
      current: current, duration: duration,
      remaining: Math.max(0, duration - current), shared: true };
  }
  function sceneProgress(scene, renderer) {
    const layer = primaryMediaLayer(scene);
    const shared = sharedProgress(layer);
    if (shared) return shared;
    const el = mediaElementOf(renderer, layer);
    if (!layer || !el || !Number.isFinite(el.duration) || !el.duration) {
      return { layer: layer, el: el, current: 0, duration: 0, remaining: 0 };
    }
    return { layer: layer, el: el, current: el.currentTime || 0,
      duration: el.duration,
      remaining: Math.max(0, el.duration - (el.currentTime || 0)) };
  }
  /** 把某渲染器场景里全部视频/音乐 seek 到同一时刻（暂停状态保持） */
  function seekRendererScene(renderer, scene, targetSec, onlyLayerId) {
    mediaLayersOf(scene).filter((layer) => !onlyLayerId ||
      layer.id === onlyLayerId || layer.cloneOf === onlyLayerId ||
      (scene.layers.find((l) => l.id === onlyLayerId) || {}).cloneOf === layer.id)
    .forEach((layer) => {
      const el = mediaElementOf(renderer, layer);
      if (!el || !Number.isFinite(el.duration)) return;
      try {
        el.currentTime = Math.max(0, Math.min(targetSec, el.duration || targetSec));
      } catch (_e) { /* 未就绪忽略 */ }
    });
  }
  /**
   * 进度条拖动 seek。scope: 'program' 输出条 / 'preview' 预编条 /
   * 'canvas' 画布主条。画布与输出是同一预案时两边+输出窗口一起跳；
   * 暂停时拖动保持暂停，只换帧不出声。
   */
  // 清单103/106：实时什么样输出什么样——seek 一次同步画布、节目、
  // 输出回显（回显是独立渲染器，之前漏了它）和输出窗口，同一帧。
  function seekEchoViews(targetSec, layerId) {
    echoViews.forEach((view) => {
      if (layerId) {
        const layer = (state.programSnapshot.layers || [])
          .find((l) => l.id === layerId);
        const el = mediaElementOf(view.renderer, layer);
        if (el && Number.isFinite(el.duration)) {
          try { el.currentTime = Math.min(targetSec, el.duration); }
          catch (_e) { /* 未就绪忽略 */ }
        }
      } else {
        seekRendererScene(view.renderer, state.programSnapshot, targetSec);
      }
    });
  }
  function seekByFraction(scope, fraction) {
    const frac = Math.max(0, Math.min(1, Number(fraction) || 0));
    const sameScene = state.programSceneId &&
      state.programSceneId === state.previewSceneId;
    let target = null;
    // 实时模式画布即输出：哪怕单击选中了别的预案（画布没载入），
    // 拖画布进度条也必须 seek 输出，不能只动选中预案的画布副本。
    if (scope === 'program' || state.settings.realtime) {
      const prog = sceneProgress(state.programSnapshot, programMediaRenderer());
      if (!prog.duration) return;
      const tin = (prog.layer && prog.layer.trimIn) || 0;
      const tout = (prog.layer && prog.layer.trimOut) || prog.duration;
      target = tin + frac * Math.max(0, tout - tin);
      const lid = prog.layer ? (prog.layer.cloneOf || prog.layer.id) : '';
      seekRendererScene(programMediaRenderer(), state.programSnapshot, target, lid);
      seekRendererScene(previewRenderer, state.previewScene, target, lid);
      seekEchoViews(target, lid);
      state.seekCounter = (state.seekCounter || 0) + 1;
      state.seekTime = target;
      state.seekLayerId = lid;
      stampSyncClock(target - ((prog.layer && prog.layer.trimIn) || 0));
      pushProgram(false); // 输出窗口同步 seek
    } else {
      const prog = sceneProgress(state.previewScene, previewRenderer);
      if (!prog.duration) return;
      const tin = (prog.layer && prog.layer.trimIn) || 0;
      const tout = (prog.layer && prog.layer.trimOut) || prog.duration;
      target = tin + frac * Math.max(0, tout - tin);
      seekRendererScene(previewRenderer, state.previewScene, target,
        prog.layer ? (prog.layer.cloneOf || prog.layer.id) : '');
    }
    updateProgressUI();
    syncProgressBars();
  }
  function toggleProgressPlay() {
    // 全局暂停/播放（不是只停选中的图层）：暂停时视频+音乐一起静默
    const paused = state.settings.realtime ? state.programPaused : state.canvasPaused;
    if (paused) {
      setAllPlaying(true, false, 'canvas');
      setStatus('已继续播放。');
    } else {
      setAllPlaying(false, false, state.settings.realtime ? 'all' : 'canvas');
      setStatus('已暂停，全部声音已静默。');
    }
    const icon = paused ? '⏸' : '▶';
    $('btn-progress-play').textContent = icon;
    const right = $('btn-progress-play-right');
    if (right) right.textContent = icon;
    const outBtn = $('btn-output-progress-play');
    if (outBtn) outBtn.textContent = icon;
  }
  $('btn-progress-play').addEventListener('click', toggleProgressPlay);
  // 清单83：进度条右边播放/暂停二合一键
  if ($('btn-progress-play-right')) {
    $('btn-progress-play-right').addEventListener('click', toggleProgressPlay);
  }
  $('global-seek').addEventListener('input', (e) => {
    seekByFraction('canvas', Number(e.target.value) / 100);
  });
  const PROG_COLORS = { green: '#58a832', yellow: '#e8c832', red: '#e83a2a' };
  function paintProgress(fillEl, timeEl, prog, opts) {
    const pct = prog.duration ? (prog.current / prog.duration) * 100 : 0;
    const color = PROG_COLORS[L.progressColor(prog.remaining)];
    if (fillEl) {
      fillEl.style.width = pct + '%';
      fillEl.style.background = color;
      fillEl.dataset.color = L.progressColor(prog.remaining);
    }
    if (timeEl) {
      timeEl.textContent = prog.duration
        ? formatSec(prog.current) + ' / ' + formatSec(prog.duration) +
          ((opts && opts.hideCountdown) ? '' : ' · 倒数 -' + formatSec(prog.remaining))
        : '';
      timeEl.style.color = prog.duration ? color : '';
      timeEl.dataset.remaining = String(Math.round(prog.remaining));
    }
    return pct;
  }
  /* 清单77：播几个视频就显示几个进度条 */
  function videoLayersOf(scene) {
    return ((scene && scene.layers) || []).filter((l) =>
      l.visible && (l.type === 'video' || l.type === 'playlist'));
  }
  function layerProgress(scene, renderer, layer) {
    const shared = sharedProgress(layer);
    if (shared) return shared;
    const el = mediaElementOf(renderer, layer);
    if (!layer || !el || !Number.isFinite(el.duration) || !el.duration) {
      return { layer: layer, el: el, current: 0, duration: 0, remaining: 0 };
    }
    return { layer: layer, el: el, current: el.currentTime || 0,
      duration: el.duration,
      remaining: Math.max(0, el.duration - (el.currentTime || 0)) };
  }
  function seekLayerByFraction(scope, layer, fraction) {
    if (!layer) return;
    const frac = Math.max(0, Math.min(1, Number(fraction) || 0));
    const sameScene = state.programSceneId &&
      state.programSceneId === state.previewSceneId;
    const seekOne = (renderer, scene) => {
      const target = scene && scene.layers.find((l) => l.id === layer.id);
      const el = mediaElementOf(renderer, target);
      if (!el || !Number.isFinite(el.duration) || !el.duration) return null;
      const t = frac * el.duration;
      try { el.currentTime = t; } catch (_e) { /* 未就绪忽略 */ }
      return t;
    };
    let target = null;
    if (scope === 'program' || state.settings.realtime) {
      const shared = sharedProgress(layer);
      if (shared) target = frac * shared.duration; // 清单125 直达 mpv seek
      if (target == null) {
        target = seekOne(programMediaRenderer(), state.programSnapshot);
      }
      seekOne(previewRenderer, state.previewScene);
      if (target != null) seekEchoViews(target, layer.id);
      if (target != null) {
        state.seekCounter = (state.seekCounter || 0) + 1;
        state.seekTime = target;
        state.seekLayerId = layer.cloneOf || layer.id;
        stampSyncClock(target - (layer.trimIn || 0), layer.cloneOf || layer.id);
        pushProgram(false);
      }
    } else {
      seekOne(previewRenderer, state.previewScene);
    }
    updateProgressUI();
    syncProgressBars();
  }
  function toggleLayerPlaying(layer) {
    if (!layer) return;
    const next = !layer.playing;
    layer.playing = next;
    if (state.programSnapshot) {
      const p = state.programSnapshot.layers.find((l) => l.id === layer.id);
      if (p) p.playing = next;
    }
    // 清单137：音乐是单独的东西，播放/暂停音乐不解除视频暂停、
    // 不影响视频；其它图层保持原行为。
    if (layer.type === 'audio') {
      if (!state.independentMusicIds) state.independentMusicIds = new Set();
      if (next) state.independentMusicIds.add(layer.id);
      else state.independentMusicIds.delete(layer.id);
    } else if (next && (state.canvasPaused || state.programPaused)) {
      setAllPlaying(true, false, 'canvas');
    }
    renderMonitors();
    if (state.settings.realtime) pushProgram(false);
    touch({ realtime: false });
  }
  let extraProgressSig = '';
  function renderExtraVideoProgress() {
    const box = $('extra-video-progress');
    if (!box) return;
    // 清单141：全部视频一行一路，音乐不单独行（画布图层里控制）
    const layers = videoLayersOf(state.previewScene);
    const sig = layers.map((l) => l.id + ':' + l.name).join('|') || 'empty';
    const panel = $('transport-panel');
    if (!layers.length) { // 清单149 没有视频不显示占位行，整条收起
      if (panel) panel.style.display = 'none';
      if (sig !== extraProgressSig) { extraProgressSig = sig; box.innerHTML = ''; }
      return;
    }
    if (panel) panel.style.display = '';
    if (sig === extraProgressSig && box.children.length) return;
    extraProgressSig = sig;
    box.innerHTML = '';
    layers.forEach((layer) => {
      const row = document.createElement('div');
      row.className = 'video-progress-row';
      row.dataset.layerId = layer.id;
      row.innerHTML =
        '<button class="vp-toggle" title="播放 / 暂停这一路">⏸</button>' +
        '<span class="vp-bar"><input type="range" class="vp-seek" min="0" max="100" step="0.1" value="0" title="拖动跳转这个视频">' +
        '<span class="vp-name" title="' + escapeHtml(layer.name) + '"><b>' +
          escapeHtml(layer.name) + '</b><span class="vp-sound-state"></span></span>' +
        '<span class="vp-time"><span class="vp-current">00:00 / 00:00</span> ' +
          '<span class="vp-count">倒数 -00:00</span></span></span>' +
        '<span class="vp-volume"><span class="vp-vol-capsule">' +
          '<span class="vp-vol-fill"></span>' +
          '<button class="vp-speaker" title="点喇叭静音/有声">' + speakerIcon(false) + '</button>' +
          '<input type="range" class="vp-vol" min="0" max="100" step="1" value="100" title="拖动调音量">' +
          '<span class="vp-vol-num">100</span></span></span>';
      // 鼠标放进度条上，对应视频亮框（不用点，不误触进度）
      row.addEventListener('mouseenter', () => {
        document.querySelectorAll('#preview-stage [data-layer-id="' + layer.id + '"]')
          .forEach((el) => el.classList.add('hover-highlight'));
        row.classList.add('hover');
      });
      row.addEventListener('mouseleave', () => {
        document.querySelectorAll('#preview-stage .hover-highlight')
          .forEach((el) => el.classList.remove('hover-highlight'));
        row.classList.remove('hover');
      });
      row.querySelector('.vp-seek').addEventListener('input', (e) => {
        const cur = state.previewScene.layers.find((l) => l.id === layer.id);
        seekLayerByFraction('canvas', cur || layer, Number(e.target.value) / 100);
      });
      row.querySelector('.vp-toggle').addEventListener('click', () => {
        const cur = state.previewScene.layers.find((l) => l.id === layer.id);
        toggleLayerPlaying(cur || layer);
        updateProgressUI();
      });
      row.querySelector('.vp-speaker').addEventListener('click', () => {
        const cur = state.previewScene.layers.find((l) => l.id === layer.id) || layer;
        if (!cur.muted && layerVolumePct(cur) <= 0) {
          cur.volume = (prevVolumeByLayer.get(cur.id) || 80) / 100;
          state.previewScene.soundLayerId = cur.id;
          if (L.normalizeSceneAudio) {
            L.normalizeSceneAudio(state.previewScene, allowMultiAudio());
          }
        } else {
          rememberVolume(cur);
          if (L.toggleSceneSound) {
            L.toggleSceneSound(state.previewScene, cur.id, allowMultiAudio());
          }
        }
        syncLayerAudioToProgram(cur);
        renderLayers(); renderLayerProps(); renderMonitors();
        if (state.settings.realtime) pushProgram(false);
        touch({ realtime: false });
        extraProgressSig = '';
        updateProgressUI();
      });
      const setRowVolume = (raw) => {
        const cur = state.previewScene.layers.find((l) => l.id === layer.id) || layer;
        const v = Math.max(0, Math.min(100, Number(raw) || 0));
        if (v > 0) prevVolumeByLayer.set(cur.id, v);
        cur.volume = v / 100;
        if (v > 0 && cur.muted && L.toggleSceneSound) {
          L.toggleSceneSound(state.previewScene, cur.id, allowMultiAudio());
          if (cur.muted) cur.muted = false;
        }
        syncLayerAudioToProgram(cur);
        // 参数面板正显示这个图层时，音量数字/填充一起跟（滚轮调时不脱节）
        if (state.selectedLayerId === cur.id) {
          const n = $('lp-volume-num'), f = $('lp-volume-fill'),
            r2 = $('lp-volume'), spk = $('lp-sound-toggle');
          const pct = cur.muted ? 0 : layerVolumePct(cur);
          if (n && document.activeElement !== n) n.value = pct;
          if (f) f.style.width = pct + '%';
          if (r2) r2.value = pct;
          if (spk) {
            const eff = layerEffMuted(cur);
            spk.innerHTML = speakerIcon(eff);
            spk.classList.toggle('muted', eff);
          }
        }
        renderMonitors();
        if (state.settings.realtime) pushProgram(false);
        touch({ realtime: false });
        updateProgressUI();
      };
      row.querySelector('.vp-vol').addEventListener('input', (e) =>
        setRowVolume(e.target.value));
      // 凡是能拖动调音量的地方，鼠标放上去滚轮都能调（Zhang 2026-12-27）
      const volCapsule = row.querySelector('.vp-vol-capsule');
      volCapsule.title = '拖动或滚轮调音量，点喇叭静音';
      volCapsule.addEventListener('wheel', (e) => {
        e.preventDefault();
        const cur = state.previewScene.layers.find((l) => l.id === layer.id) || layer;
        const now = cur.muted ? 0 : layerVolumePct(cur);
        setRowVolume(now + (e.deltaY < 0 ? 2 : -2));
      }, { passive: false });
      box.appendChild(row);
    });
  }
  function syncLayerAudioToProgram(layer) {
    if (!state.programSnapshot) return;
    state.programSnapshot.layers.forEach((pl) => {
      const src = state.previewScene.layers.find((l) => l.id === pl.id);
      if (src) { pl.muted = src.muted; pl.volume = src.volume; }
    });
    if (state.previewScene.soundLayerId) {
      state.programSnapshot.soundLayerId = state.previewScene.soundLayerId;
    }
  }
  let monitorProgressSig = '';
  function monitorProgressRows() {
    const rows = [];
    const outVideos = videoLayersOf(state.programSnapshot);
    if (outVideos.length) {
      outVideos.forEach((layer, i) => rows.push({
        scope: 'program', layer: layer, tag: '回看',
        id: i === 0 ? 'prog-output-bar' : '',
        fillId: i === 0 ? 'prog-output-fill' : '',
        nameId: i === 0 ? 'prog-output-name' : '',
        timeId: i === 0 ? 'prog-output-time' : '',
        name: layer.name,
      }));
    } else {
      rows.push({ scope: 'program', layer: null, tag: '回看',
        id: 'prog-output-bar', fillId: 'prog-output-fill',
        nameId: 'prog-output-name', timeId: 'prog-output-time',
        name: state.blackout ? '输出已关闭'
          : (state.programSnapshot ? state.programSnapshot.name : '') });
    }
    // 清单95：只显示输出的预案，预编进度行不要
    return rows;
  }
  function setProgName(el, name) {
    if (!el) return;
    const text = name || '';
    if (el.dataset.name === text && el.firstChild) return;
    el.dataset.name = text;
    el.title = text;
    el.innerHTML = '<span class="prog-name-inner">' + escapeHtml(text) +
      '</span><span class="prog-name-gap"></span>' +
      '<span class="prog-name-inner" aria-hidden="true">' + escapeHtml(text) + '</span>';
    requestAnimationFrame(() => {
      const inner = el.querySelector('.prog-name-inner');
      el.classList.toggle('scrolling',
        !!(inner && inner.scrollWidth > el.clientWidth + 2));
    });
  }
  function renderMonitorProgress() {
    const box = $('monitor-progress-list');
    if (!box) return;
    const rows = monitorProgressRows();
    const sig = rows.map((r) => r.scope + ':' +
      (r.layer ? r.layer.id + ':' + r.layer.name : 'none')).join('|') +
      ':' + state.blackout;
    if (sig === monitorProgressSig && box.children.length) return;
    monitorProgressSig = sig;
    box.innerHTML = '';
    rows.forEach((r) => {
      const row = document.createElement('div');
      row.className = 'prog-row';
      const bar = document.createElement('div');
      bar.className = 'prog-bar' + (r.pre ? ' prog-bar-pre' : '');
      if (r.id) bar.id = r.id;
      bar.dataset.scope = r.scope;
      if (r.layer) bar.dataset.layerId = r.layer.id;
      bar.title = '拖动或点击跳转进度';
      bar.innerHTML = '<span class="prog-tag">' + r.tag + '</span>' +
        '<div class="prog-fill' + (r.pre ? ' pre' : '') + '"' +
        (r.fillId ? ' id="' + r.fillId + '"' : '') + '></div>' +
        '<span class="prog-name"' + (r.nameId ? ' id="' + r.nameId + '"' : '') +
        '></span>' +
        '<span class="prog-time"' + (r.timeId ? ' id="' + r.timeId + '"' : '') +
        '></span>';
      let dragging = false;
      const seekFromEvent = (e) => {
        const rect = bar.getBoundingClientRect();
        if (rect.width <= 0) return;
        const frac = (e.clientX - rect.left) / rect.width;
        if (r.layer) seekLayerByFraction(r.scope, r.layer, frac);
        else seekByFraction(r.scope, frac);
      };
      bar.addEventListener('pointerdown', (e) => {
        dragging = true;
        try { bar.setPointerCapture(e.pointerId); } catch (_e) {}
        seekFromEvent(e);
      });
      bar.addEventListener('pointermove', (e) => { if (dragging) seekFromEvent(e); });
      bar.addEventListener('pointerup', () => { dragging = false; });
      bar.addEventListener('pointercancel', () => { dragging = false; });
      row.appendChild(bar);
      // 清单90：输出下方视频进度条右边播放/暂停二合一键（照片位置）
      const toggle = document.createElement('button');
      toggle.className = 'prog-play-toggle';
      toggle.title = '播放 / 暂停';
      toggle.textContent = '⏸';
      if (r.scope === 'program' && r.id) toggle.id = 'btn-output-progress-play';
      toggle.addEventListener('pointerdown', (e) => e.stopPropagation());
      toggle.addEventListener('click', (e) => {
        e.stopPropagation(); toggleProgressPlay();
      });
      row.appendChild(toggle);
      box.appendChild(row);
      setProgName(bar.querySelector('.prog-name'), r.name || '');
    });
  }
  function updateProgressUI() {
    const prog = sceneProgress(state.previewScene, previewRenderer);
    const seek = $('global-seek');
    if (prog.duration) {
      if (document.activeElement !== seek) {
        seek.value = (prog.current / prog.duration) * 100;
      }
      const color = PROG_COLORS[L.progressColor(prog.remaining)];
      seek.style.accentColor = color;
      seek.dataset.color = L.progressColor(prog.remaining);
      $('progress-current').textContent = formatSec(prog.current);
      const dur = $('progress-duration');
      dur.textContent = '倒数 -' + formatSec(prog.remaining);
      dur.style.color = color;
      dur.dataset.remaining = String(Math.round(prog.remaining));
      $('progress-name').textContent = prog.layer ? prog.layer.name : '';
      const icon = prog.el.paused ? '▶' : '⏸';
      $('btn-progress-play').textContent = icon;
      const right = $('btn-progress-play-right');
      if (right) right.textContent = icon;
      const mt = $('monitor-time');
      if (mt) mt.textContent = formatSec(prog.current) + ' / ' +
        formatSec(prog.duration) + ' · 倒数 -' + formatSec(prog.remaining);
    } else {
      $('progress-current').textContent = '00:00';
      $('progress-duration').textContent = '倒数 -00:00';
      $('progress-name').textContent = prog.layer ? prog.layer.name : '';
      const mt = $('monitor-time');
      if (mt) mt.textContent = '';
    }
    renderExtraVideoProgress();
    document.querySelectorAll('#extra-video-progress .video-progress-row')
      .forEach((row) => {
        const layer = state.previewScene.layers
          .find((l) => l.id === row.dataset.layerId);
        if (!layer) return;
        const p = layerProgress(state.previewScene, previewRenderer, layer);
        const input = row.querySelector('.vp-seek');
        if (p.duration && document.activeElement !== input) {
          input.value = (p.current / p.duration) * 100;
        }
        const color = PROG_COLORS[L.progressColor(p.remaining)];
        input.style.accentColor = color;
        input.dataset.color = L.progressColor(p.remaining);
        const pct = p.duration ? Math.max(0, Math.min(100, p.current / p.duration * 100)) : 0;
        input.style.background = 'linear-gradient(to right, rgba(48,209,88,.45) 0 ' +
          pct + '%, #2c2c2e ' + pct + '% 100%)';
        row.querySelector('.vp-current').textContent =
          formatSec(p.current) + ' / ' + formatSec(p.duration);
        const count = row.querySelector('.vp-count');
        count.textContent = '倒数 -' + formatSec(p.remaining);
        count.style.color = p.duration ? color : '';
        count.dataset.remaining = String(Math.round(p.remaining));
        const paused = state.canvasPaused || !layer.playing ||
          (p.el && p.el.paused && !sharedProgress(layer));
        row.querySelector('.vp-toggle').textContent = paused ? '▶' : '⏸';
        const stateEl = row.querySelector('.vp-sound-state');
        stateEl.textContent = layerEffMuted(layer) ? '静音' : '有声';
        stateEl.classList.toggle('on', !layerEffMuted(layer));
        const speaker = row.querySelector('.vp-speaker');
        const mutedNow = layerEffMuted(layer);
        if (speaker.dataset.muted !== String(mutedNow)) {
          speaker.dataset.muted = String(mutedNow);
          speaker.innerHTML = speakerIcon(mutedNow);
        }
        speaker.classList.toggle('muted', mutedNow);
        const vol = layer.muted ? 0 : Math.round((layer.volume == null ? 1 : layer.volume) * 100);
        const volInput = row.querySelector('.vp-vol');
        if (document.activeElement !== volInput) volInput.value = vol;
        const volFill = row.querySelector('.vp-vol-fill');
        if (volFill) volFill.style.width = vol + '%';
        row.querySelector('.vp-vol-num').textContent = String(vol);
      });
    updateWaveformProgress();
  }
  /* 清单123 统一主时钟：每 500ms 把画布/回显视频对到主时钟。
     小漂移微调倍速不跳帧，大漂移 seek；低帧预览图层暂停解码、
     按档位帧率跳到主时钟帧。mpv 输出由主进程同样定期校准，
     原芯输出窗口 alignToClock 同规则——四处同一时钟。 */
  let lastLowFpsStep = 0;
  function alignToMasterClock() {
    // 清单125 共享帧过期（mpv 挂/停抓）回退原芯预览，不黑画布
    const sharedSig = sharedActiveSignature();
    if (sharedSig !== sharedActiveSig) {
      sharedActiveSig = sharedSig;
      renderMonitors();
    }
    const sync = state.syncClock;
    if (!sync || !sync.playing || state.programPaused || state.blackout ||
        !state.settings.realtime) return;
    const profile = currentPreviewProfile();
    const lowIds = lowFpsPreviewIds();
    const now = performance.now();
    const stepDue = !profile.previewFps ||
      now - lastLowFpsStep >= 1000 / profile.previewFps;
    if (stepDue) lastLowFpsStep = now;
    const alignScene = (renderer, scene, isPreview) => {
      ((scene && scene.layers) || []).forEach((layer) => {
        if (layer.type !== 'video' || !layer.visible || !layer.playing) return;
        const el = mediaElementOf(renderer, layer);
        if (!el || !Number.isFinite(el.duration) || !(el.duration > 0)) return;
        const expected = L.expectedSyncTime
          ? L.expectedSyncTime(sync, layer, el.duration, Date.now()) : null;
        if (expected == null) return;
        if (isPreview && lowIds.has(layer.id)) {
          if (!el.paused) el.pause();
          el.playbackRate = 1;
          if (stepDue && Math.abs(el.currentTime - expected) > 0.02) {
            try { el.currentTime = expected; } catch (_e) { /* 未就绪 */ }
          }
          return;
        }
        if (el.paused || el.ended) { el.playbackRate = 1; return; }
        const loop = layer.endAction && layer.endAction.type === 'loop';
        const fix = L.driftCorrection
          ? L.driftCorrection(el.currentTime, expected, el.duration, loop)
          : { action: 'none', rate: 1 };
        if (fix.action === 'seek') {
          try { el.currentTime = fix.target; } catch (_e) { /* 忽略 */ }
          el.playbackRate = 1;
        } else {
          el.playbackRate = fix.rate;
        }
      });
    };
    // 只对齐节目里有的图层（单击选中别的预案时画布副本不乱跳）
    const programIds = new Set(((state.programSnapshot &&
      state.programSnapshot.layers) || []).map((l) => l.id));
    alignScene(previewRenderer, { layers: ((state.previewScene &&
      state.previewScene.layers) || []).filter((l) => programIds.has(l.id)) }, true);
    echoViews.forEach((view) => {
      // 回显从属视频暂停复制画布帧，不单独对齐（同帧来源）
      const slaves = echoSlaveLayerIds();
      ((state.programSnapshot && state.programSnapshot.layers) || [])
        .forEach((layer) => {
          if (slaves.has(layer.id)) return;
          const el = mediaElementOf(view.renderer, layer);
          if (!el || layer.type !== 'video' || el.paused ||
              !Number.isFinite(el.duration) || !(el.duration > 0)) return;
          const expected = L.expectedSyncTime
            ? L.expectedSyncTime(sync, layer, el.duration, Date.now()) : null;
          if (expected == null) return;
          const fix = L.driftCorrection(el.currentTime, expected,
            el.duration, layer.endAction && layer.endAction.type === 'loop');
          if (fix.action === 'seek') {
            try { el.currentTime = fix.target; } catch (_e) { /* 忽略 */ }
            el.playbackRate = 1;
          } else el.playbackRate = fix.rate;
        });
    });
    if (stepDue && lowIds.size) drawEchoSlaves();
  }
  setInterval(alignToMasterClock, 500);
  setInterval(updateProgressUI, 300);
  function syncProgressBars() {
    renderMonitorProgress();
    document.querySelectorAll('#monitor-progress-list .prog-bar')
      .forEach((bar) => {
        const scope = bar.dataset.scope;
        const scene = scope === 'program'
          ? state.programSnapshot : state.previewScene;
        const renderer = scope === 'program'
          ? programMediaRenderer() : previewRenderer;
        const layer = bar.dataset.layerId
          ? scene.layers.find((l) => l.id === bar.dataset.layerId) : null;
        let prog = layer
          ? layerProgress(scene, renderer, layer)
          : sceneProgress(scene, renderer);
        if (scope === 'program' && state.blackout) {
          prog = { current: 0, duration: prog.duration,
            remaining: prog.remaining };
        }
        paintProgress(bar.querySelector('.prog-fill'),
          bar.querySelector('.prog-time'), prog, { hideCountdown: true });
        const tog = bar.parentElement &&
          bar.parentElement.querySelector('.prog-play-toggle');
        if (tog) {
          const paused = scope === 'program'
            ? state.programPaused : state.canvasPaused;
          tog.textContent = paused ? '▶' : '⏸';
        }
        const nameEl = bar.querySelector('.prog-name');
        if (nameEl && !layer) {
          setProgName(nameEl, scope === 'program'
            ? (state.blackout ? '输出已关闭'
              : (state.programSnapshot ? state.programSnapshot.name : ''))
            : state.previewScene.name);
        }
      });
  }
  setInterval(syncProgressBars, 400);

  /* 清单86 音乐波形在画布里：拖音乐进画布，波形显示在该音乐
     图层位置（可移动缩放），波形即进度；底部单独面板已去掉。
     多首音乐各在自己图层显示波形；波形只在控制画布，不上大屏。
     单曲/多播、添加音频/清空列表在图层参数与右键菜单。 */
  const waveformPeaksCache = new Map();
  const waveformLoading = new Set();
  function audioLayersOfPreview() {
    return state.previewScene.layers.filter((l) => l.type === 'audio');
  }
  function waveformLayer() {
    const list = audioLayersOfPreview();
    return list.find((l) => l.id === state.selectedLayerId) || list[0] || null;
  }
  function waveformMediaPath(layer) {
    const media = state.media.find((m) => m.id === layer.mediaId) ||
      state.media.find((m) => m.url && m.url === layer.src);
    if (media && media.path) return media.path;
    return layer.src && L.fileUrlToPath ? L.fileUrlToPath(layer.src) : '';
  }
  async function loadWaveformPeaks(layer) {
    const key = layer.src || layer.id;
    if (!key || waveformPeaksCache.has(key) || waveformLoading.has(key)) return;
    waveformLoading.add(key);
    try {
      let buf = null;
      const path = waveformMediaPath(layer);
      if (api && api.readAudioFile && path) {
        const data = await api.readAudioFile(path);
        if (data) buf = data.buffer.slice(data.byteOffset,
          data.byteOffset + data.byteLength);
      }
      if (!buf && layer.src && !/^blob:/.test(layer.src)) {
        const res = await fetch(layer.src);
        buf = await res.arrayBuffer();
      }
      if (!buf) throw new Error('no audio data');
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const decoded = await ctx.decodeAudioData(buf);
      const ch = decoded.getChannelData(0);
      waveformPeaksCache.set(key, L.waveformPeaks(ch, 360));
      if (ctx.close) ctx.close();
    } catch (_e) {
      // 解码失败用确定性占位波形，进度/跳转仍可用
      const seed = String(key).split('').reduce((a, c) => a + c.charCodeAt(0), 0);
      waveformPeaksCache.set(key, Array.from({ length: 360 }, (_, i) =>
        0.25 + 0.65 * Math.abs(Math.sin((i + seed) * 0.37) *
          Math.sin((i + seed) * 0.11))));
    } finally {
      waveformLoading.delete(key);
      drawCanvasWaveforms();
    }
  }
  function drawLayerWaveform(layer) {
    const el = previewRenderer.elementFor
      ? previewRenderer.elementFor(layer.id) : null;
    const canvas = el && el.querySelector
      ? el.querySelector('.stage-audio-waveform') : null;
    if (!canvas) return;
    loadWaveformPeaks(layer);
    const prog = layerProgress(state.previewScene, previewRenderer, layer);
    const frac = prog.duration ? prog.current / prog.duration : 0;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(50, canvas.clientWidth || layer.width || 460);
    const h = Math.max(24, canvas.clientHeight || 40);
    if (canvas.width !== Math.round(w * dpr) ||
        canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const peaks0 = waveformPeaksCache.get(layer.src || layer.id) || [];
    const sig = Math.round(frac * 500) + '|' + peaks0.length + '|' + w + 'x' + h;
    if (canvas.dataset.drawSig === sig) return; // 清单120 没变化不重绘
    canvas.dataset.drawSig = sig;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#05070a';
    ctx.fillRect(0, 0, w, h);
    const peaks = waveformPeaksCache.get(layer.src || layer.id) || [];
    const n = peaks.length || 360;
    const barW = w / n;
    for (let i = 0; i < n; i += 1) {
      const peak = peaks[i] == null ? 0.12 : peaks[i];
      const bh = Math.max(2, peak * (h - 6));
      ctx.fillStyle = (i / n) <= frac ? '#f08c1a' : '#1f8fe0';
      ctx.fillRect(i * barW, (h - bh) / 2, Math.max(1, barW - 0.6), bh);
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(Math.min(w - 2, frac * w), 0, 2, h);
    canvas.dataset.peaks = String(peaks.length);
    canvas.dataset.fraction = frac.toFixed(4);
    canvas.dataset.layerId = layer.id;
  }
  function drawCanvasWaveforms() {
    audioLayersOfPreview().forEach(drawLayerWaveform);
  }
  // 旧调用点保留：渲染/进度刷新时重画画布内各音乐图层波形
  function renderWaveformPanel() { drawCanvasWaveforms(); }
  function updateWaveformProgress() { drawCanvasWaveforms(); }
  // 点/拖波形跳转（拖名字移动图层、拖手柄缩放，互不打架）
  function startWaveformSeek(e, layer) {
    const canvas = e.target.closest('.stage-audio-waveform');
    if (!canvas || !layer) return;
    const seek = (ev) => {
      const r = canvas.getBoundingClientRect();
      if (r.width > 0) {
        seekLayerByFraction('canvas', layer, (ev.clientX - r.left) / r.width);
      }
      drawLayerWaveform(layer);
    };
    seek(e);
    const move = (ev) => seek(ev);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }
  function setMusicMode(mode) {
    state.previewScene.musicMode = mode === 'multi' ? 'multi' : 'single';
    const list = audioLayersOfPreview();
    if (state.previewScene.musicMode === 'multi') {
      list.forEach((l) => {
        l.muted = false;
        if (state.settings.realtime) l.playing = true;
      });
      if (list.length) state.previewScene.soundLayerId = list[0].id;
    } else {
      const keep = waveformLayer() || list[0];
      list.forEach((l) => {
        const isKeep = keep && l.id === keep.id;
        l.muted = !isKeep;
        if (!isKeep) l.playing = false;
        else if (state.settings.realtime) l.playing = true;
      });
      if (keep) state.previewScene.soundLayerId = keep.id;
      normalizeAudio(state.previewScene);
    }
    renderLayers();
    renderLayerProps();
    renderMonitors();
    touch();
    setStatus(state.previewScene.musicMode === 'multi'
      ? '音乐多播模式：多首音乐可同时播。'
      : '音乐单曲模式：只播一首音乐。');
  }
  function clearAudioLayers() {
    const ids = new Set(audioLayersOfPreview().map((l) => l.id));
    if (!ids.size) return;
    state.previewScene.layers = state.previewScene.layers
      .filter((l) => !ids.has(l.id));
    if (ids.has(state.selectedLayerId)) state.selectedLayerId = null;
    if (ids.has(state.previewScene.soundLayerId)) {
      state.previewScene.soundLayerId = undefined;
    }
    normalizeAudio(state.previewScene);
    renderLayers();
    renderLayerProps();
    renderMonitors();
    touch();
    setStatus('音乐列表已清空。');
  }

  /* ============================================================
     v5 原版式界面控件接线（输出统计/亮度对比度/音量/预案字段）
     ============================================================ */
  function outputFilterCss() {
    const b = 1 + (Number(state.settings.outputBrightness) || 0) / 100;
    const c = 1 + (Number(state.settings.outputContrast) || 0) / 100;
    return 'brightness(' + b + ') contrast(' + c + ')';
  }
  function syncV5Chrome() {
    const stage = $('program-stage');
    if (stage) stage.style.filter = outputFilterCss();
    const sf = $('stat-files'); if (sf) sf.textContent = state.media.length + '个';
    const sp = $('stat-presets'); if (sp) sp.textContent = state.scenes.length + '个';
    // 清单100：参数跟随选中预案（实时只选中也看得到它的名字/快捷键/淡入淡出）
    const propScene = selectedScene() || state.previewScene;
    const nameInput = $('preset-name-input');
    if (nameInput && document.activeElement !== nameInput) {
      nameInput.value = propScene.name || '';
    }
    const scInput = $('preset-shortcut');
    if (scInput && document.activeElement !== scInput) {
      scInput.value = propScene.shortcut || '';
    }
    const fi = $('fade-in-sec'), fo = $('fade-out-sec');
    const fadeIn = propScene.fadeInMs == null
      ? state.takeFadeMs : propScene.fadeInMs;
    const fadeOut = propScene.fadeOutMs == null
      ? (state.fadeOutMs == null ? state.takeFadeMs : state.fadeOutMs)
      : propScene.fadeOutMs;
    if (fi && document.activeElement !== fi) fi.value = (fadeIn / 1000).toFixed(1);
    if (fo && document.activeElement !== fo) fo.value = (fadeOut / 1000).toFixed(1);
    const ob = $('out-brightness'), oc = $('out-contrast'), vol = $('volume-slider');
    if (ob && document.activeElement !== ob) ob.value = state.settings.outputBrightness || 0;
    if (oc && document.activeElement !== oc) oc.value = state.settings.outputContrast || 0;
    if (vol && document.activeElement !== vol) {
      vol.value = state.settings.outputVolume == null ? 80 : state.settings.outputVolume;
    }
  }
  if ($('btn-lock-toolbar')) $('btn-lock-toolbar').addEventListener('click', () => setLocked(true));
  // 清单138 顶栏窗口按钮（无白色系统标题栏）
  [['btn-win-min','minimize'],['btn-win-max','maximize'],['btn-win-close','close']]
    .forEach(([id, action]) => {
      const b = $(id);
      if (b) b.addEventListener('click', () => {
        if (api && api.windowControl) api.windowControl(action);
      });
    });
  /* v0.20.3 关软件提示保存：主进程拦关闭发 close-requested，
     没改动直接关；有未保存弹 保存/不保存/取消。 */
  function requestCloseApp() {
    if (!projectDirty()) {
      if (api && api.confirmClose) api.confirmClose();
      return;
    }
    $('close-modal').classList.remove('hidden');
  }
  if (api && api.onCloseRequested) api.onCloseRequested(requestCloseApp);
  if ($('btn-close-cancel')) $('btn-close-cancel').addEventListener('click', () => {
    $('close-modal').classList.add('hidden');
  });
  if ($('btn-close-discard')) $('btn-close-discard').addEventListener('click', () => {
    $('close-modal').classList.add('hidden');
    if (api && api.confirmClose) api.confirmClose();
  });
  if ($('btn-close-save')) $('btn-close-save').addEventListener('click', async () => {
    const ok = await saveProjectFile();
    if (ok) {
      $('close-modal').classList.add('hidden');
      if (api && api.confirmClose) api.confirmClose();
    }
    // 保存框取消/失败：留在软件里，弹窗保留可再选
  });
  /* v0.20.3 输出音柱：浏览器核心/音乐用 WebAudio 分析节目
     媒体元素（captureStream 不改出声路线）；MPV 电平由主进程
     astats 推送。取两者最大值，峰值白线慢落。 */
  let meterLevel = { l: 0, r: 0 }; let meterPeak = { l: 0, r: 0 };
  let mpvMeterLevel = { l: 0, r: 0 };
  let mpvMeterAt = 0;
  if (api && api.onAudioLevel) api.onAudioLevel((level) => {
    const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
    mpvMeterLevel = (level && typeof level === 'object')
      ? { l: clamp01(level.l), r: clamp01(level.r) }
      : { l: clamp01(level), r: clamp01(level) };
    mpvMeterAt = Date.now();
  });
  const meterTaps = new WeakMap();
  let meterCtx = null;
  function tapMeterElement(el) {
    if (!el || meterTaps.has(el)) return meterTaps.get(el);
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx || !el.captureStream) return null;
      if (!meterCtx) meterCtx = new Ctx();
      if (meterCtx.state === 'suspended') {
        meterCtx.resume().catch(() => {});
      }
      const stream = el.captureStream();
      if (!stream.getAudioTracks().length) return null;
      const src = meterCtx.createMediaStreamSource(stream);
      // 分左右声道分析，只分析不接扬声器，不重复出声
      const splitter = meterCtx.createChannelSplitter(2);
      src.connect(splitter);
      const mk = () => { const a = meterCtx.createAnalyser(); a.fftSize = 512; return a; };
      const analyserL = mk(); const analyserR = mk();
      splitter.connect(analyserL, 0);
      try { splitter.connect(analyserR, 1); } catch (_e) { splitter.connect(analyserR, 0); }
      const tap = { analyserL, analyserR,
        dataL: new Uint8Array(analyserL.fftSize),
        dataR: new Uint8Array(analyserR.fftSize) };
      meterTaps.set(el, tap);
      return tap;
    } catch (_e) { return null; }
  }
  function browserMeterLevel() {
    if (state.blackout || state.programPaused) return { l: 0, r: 0 };
    const level = { l: 0, r: 0 };
    const layers = (state.programSnapshot && state.programSnapshot.layers) || [];
    layers.forEach((layer) => {
      if (!layer.visible || !layer.playing || layer.muted) return;
      if (layer.type !== 'video' && layer.type !== 'audio' &&
          layer.type !== 'playlist') return;
      // 真正在出声的那份元素可能在画布/回看/节目任一渲染器里
      // （从属的那份 src 已摘、静音的那份 captureStream 没声），
      // 逐个找有 src 在播的，优先没静音的。旧逻辑只看一处，
      // 找错就永远 0，音柱不动（Zhang 2026-12-27）。
      const renderers = [previewRenderer, programRenderer];
      echoViews.forEach((v) => renderers.push(v.renderer));
      let el = null;
      for (const r of renderers) {
        if (!r || !r.elementFor) continue;
        const host = r.elementFor(layer.id);
        const cand = host && (host.tagName === 'VIDEO' ||
          host.tagName === 'AUDIO' ? host
          : host.querySelector && host.querySelector('video,audio'));
        if (!cand || cand.paused || cand.ended ||
            !cand.getAttribute('src')) continue;
        if (!cand.muted) { el = cand; break; }
        if (!el) el = cand;
      }
      if (!el) return;
      const tap = tapMeterElement(el);
      if (!tap) return;
      const vol = (layer.volume == null ? 1 : layer.volume) *
        ((state.settings.outputVolume == null ? 80
          : state.settings.outputVolume) / 100);
      const chan = (analyser, data) => {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i += 1) {
          const v = (data[i] - 128) / 128; sum += v * v;
        }
        const rms = Math.sqrt(sum / data.length);
        return Math.min(1, rms * 2.2 * Math.max(vol, 0.35));
      };
      level.l = Math.max(level.l, chan(tap.analyserL, tap.dataL));
      level.r = Math.max(level.r, chan(tap.analyserR, tap.dataR));
    });
    return level;
  }
  setInterval(() => {
    const fillL = $('audio-meter-fill'); if (!fillL) return;
    const browser = browserMeterLevel();
    const mpv = Date.now() - mpvMeterAt < 600 ? mpvMeterLevel : { l: 0, r: 0 };
    const stopped = state.blackout || state.programPaused;
    ['l', 'r'].forEach((ch) => {
      const target = stopped ? 0 : Math.max(browser[ch], mpv[ch]);
      meterLevel[ch] = target > meterLevel[ch] ? target
        : Math.max(target, meterLevel[ch] - (stopped ? 0.3 : 0.06));
      meterPeak[ch] = Math.max(meterLevel[ch],
        meterPeak[ch] - (stopped ? 0.3 : 0.008));
      const fill = ch === 'l' ? fillL : $('audio-meter-fill-r');
      const peak = ch === 'l' ? $('audio-meter-peak') : $('audio-meter-peak-r');
      if (fill) {
        // clip 裁固定渐变：低电平只露底部绿色，冲高才见黄红
        fill.style.clipPath = 'inset(' +
          Math.round((1 - meterLevel[ch]) * 100) + '% 0 0 0)';
        fill.dataset.level = meterLevel[ch].toFixed(3);
      }
      if (peak) {
        peak.style.bottom = Math.round(meterPeak[ch] * 100) + '%';
        peak.style.opacity = meterPeak[ch] > 0.02 ? '0.9' : '0';
      }
    });
    const meter = $('audio-meter');
    if (meter) meter.setAttribute('aria-valuenow',
      String(Math.round(Math.max(meterLevel.l, meterLevel.r) * 100)));
  }, 80);
  if ($('btn-layout-menu')) $('btn-layout-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    const dropdown = $('menu-dropdown');
    const wasOpen = dropdown.dataset.for === 'layout' && !dropdown.classList.contains('hidden');
    hideMenuDropdown();
    if (wasOpen) return;
    dropdown.dataset.for = 'layout';
    dropdown.innerHTML = '';
    menuItems('layout').forEach((item) => {
      if (item.divider) {
        const d = document.createElement('div'); d.className = 'menu-divider';
        dropdown.appendChild(d); return;
      }
      const b = document.createElement('button');
      b.innerHTML = '<span>' + escapeHtml(item.label) + '</span>';
      b.addEventListener('click', () => { hideMenuDropdown(); item.action(); });
      dropdown.appendChild(b);
    });
    const r = $('btn-layout-menu').getBoundingClientRect();
    dropdown.style.left = Math.max(8, r.right - 260) + 'px';
    dropdown.style.top = (r.bottom + 4) + 'px';
    dropdown.classList.remove('hidden');
  });
  // 清单72：右侧只留参数设置页签（合成/保存预案页签已删）
  if ($('preset-name-input')) $('preset-name-input').addEventListener('change', (e) => {
    const name = e.target.value.trim();
    const target = selectedScene();
    if (!name) { e.target.value = (target || state.previewScene).name; return; }
    if (target && target.id !== state.previewSceneId) {
      target.name = name; target.nameEdited = true;
      renderPresets(); touch({ realtime: false });
      setStatus('预案名称已改为「' + name + '」。');
      return;
    }
    state.previewScene.name = name;
    state.previewScene.nameEdited = true;
    delete state.previewScene.pendingDefaultName;
    renderMonitors(); touch({ realtime: false });
    setStatus('预案名称已改为「' + name + '」' +
      (isPreviewDirty() ? '，点「保存预案」保存。' : '。'));
  });
  if ($('preset-shortcut')) $('preset-shortcut').addEventListener('change', (e) => {
    const raw = e.target.value.trim();
    const key = raw ? validShortcutKey(raw.length === 1 ? raw : raw.toUpperCase()) : '';
    if (raw && !key) { e.target.value = ''; setStatus('快捷键只能是单个字母 / 数字 / F 键。'); return; }
    e.target.value = key;
    const targetId = state.selectedPresetId || state.previewSceneId;
    let cleared = null;
    if (targetId) cleared = L.assignShortcut(state.scenes, targetId, key);
    if (targetId === state.previewSceneId) state.previewScene.shortcut = key;
    if (cleared && cleared.id === state.previewSceneId && targetId !== state.previewSceneId) state.previewScene.shortcut = '';
    renderPresets();
    touch({ realtime: false });
    setStatus((key ? '预案快捷键已设为「' + key.toUpperCase() +
        '」，格子角上已标出，按下直接播出。'
      : '预案快捷键已清除。') +
      (cleared ? '「' + cleared.name + '」原来的同键绑定已解绑。' : ''));
  });
  if ($('fade-in-sec')) $('fade-in-sec').addEventListener('change', (e) => {
    state.takeFadeMs = Math.round(clampNum(e.target.value, 0, 5, 0.5) * 1000);
    const selIn = selectedScene();
    if (selIn) selIn.fadeInMs = state.takeFadeMs;
    if (!selIn || selIn.id === state.previewSceneId) {
      state.previewScene.fadeInMs = state.takeFadeMs;
    }
    const tf = $('take-fade-ms'); if (tf) tf.value = state.takeFadeMs;
    touch({ realtime: false });
  });
  if ($('fade-out-sec')) $('fade-out-sec').addEventListener('change', (e) => {
    state.fadeOutMs = Math.round(clampNum(e.target.value, 0, 5, 0.5) * 1000);
    const selOut = selectedScene();
    if (selOut) selOut.fadeOutMs = state.fadeOutMs;
    if (!selOut || selOut.id === state.previewSceneId) {
      state.previewScene.fadeOutMs = state.fadeOutMs;
    }
    touch({ realtime: false });
  });
  ['out-brightness', 'out-contrast'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => {
      state.settings.outputBrightness = clampNum($('out-brightness').value, -100, 100, 0);
      state.settings.outputContrast = clampNum($('out-contrast').value, -100, 100, 0);
      syncV5Chrome(); pushProgram(false); touch({ realtime: false });
    });
  });
  if ($('volume-slider')) $('volume-slider').addEventListener('input', (e) => {
    // 总音量只缩放主声音一路，绝不把所有视频/音乐取消静音
    state.settings.outputVolume = clampNum(e.target.value, 0, 100, 80);
    // 清单85：当前预案单独记音量，切走再切回自动恢复
    if (state.programSnapshot) state.programSnapshot.outputVolume = state.settings.outputVolume;
    const progSrc = state.scenes.find((sc) => sc.id === state.programSceneId);
    if (progSrc) progSrc.outputVolume = state.settings.outputVolume;
    if (state.previewSceneId === state.programSceneId) state.previewScene.outputVolume = state.settings.outputVolume;
    renderMonitors();
    pushProgram(false);
  });
  if ($('volume-slider')) $('volume-slider').addEventListener('change', () => touch({ realtime: false }));
  // 回看标题行只留「回看 ● 播出中」，放大按钮已删（Zhang 2026-12-27）

  /* ============================================================
     操作日志弹窗 / 工程备份恢复
     ============================================================ */
  if ($('btn-log-close')) {
    $('btn-log-close').addEventListener('click', () =>
      $('log-modal').classList.add('hidden'));
  }
  if ($('log-modal')) {
    $('log-modal').addEventListener('click', (e) => {
      if (e.target === $('log-modal')) $('log-modal').classList.add('hidden');
    });
  }
  if ($('btn-log-clear')) {
    $('btn-log-clear').addEventListener('click', () => {
      opLog = [];
      try { localStorage.removeItem(LOG_KEY); } catch (_e) { /* ignore */ }
      renderOpLog();
      setStatus('操作日志已清空。');
    });
  }
  if ($('btn-log-export-txt')) {
    $('btn-log-export-txt').addEventListener('click', () => exportOpLog('txt'));
  }
  if ($('btn-log-export-csv')) {
    $('btn-log-export-csv').addEventListener('click', () => exportOpLog('csv'));
  }

  let pendingBackup = null; // {name, mtime}
  /**
   * 备份恢复：启动时自动存档损坏/丢失且有备份 -> 弹窗问恢复还是新建；
   * 文件菜单手动调用（manual=true）则直接列出最新备份供恢复。
   * 恢复不删除备份；新建空工程也不动备份，之后还能找回。
   */
  async function checkBackupRecovery(manual) {
    if (!manual) return; // v0.4.0：启动不弹窗、不自动恢复，手动入口保留
    if (!api || !api.listBackups) {
      if (manual) setStatus('工程备份需要在 Windows 桌面版里使用。');
      return;
    }
    let backups = [];
    try { backups = await api.listBackups(); } catch (_e) { backups = []; }
    if (!backups.length) {
      if (manual) setStatus('还没有工程备份：编辑工程后会自动备份（保留最近 5 份）。');
      return;
    }
    pendingBackup = backups[0];
    const when = logTimeText(new Date(pendingBackup.mtime).toISOString());
    $('recovery-text').textContent = manual
      ? '最新备份是 ' + when + ' 的工程。要恢复到这份备份吗？当前画布会被备份内容替换。'
      : (autosaveState === 'corrupt'
          ? '上次的自动存档已损坏，无法恢复。找到 ' + when +
            ' 的工程备份，要恢复到这份备份吗？'
          : '没有找到自动存档。找到 ' + when +
            ' 的工程备份，要恢复到这份备份吗？');
    $('recovery-modal').classList.remove('hidden');
  }
  if ($('btn-recovery-restore')) {
    $('btn-recovery-restore').addEventListener('click', async () => {
      $('recovery-modal').classList.add('hidden');
      if (!pendingBackup || !api || !api.readBackup) return;
      const text = await api.readBackup(pendingBackup.name);
      if (!text) {
        showToast('备份读取失败，工程未恢复');
        logOp('点击', '恢复备份', pendingBackup.name, '失败：备份读取失败');
        return;
      }
      loadProjectText(text, '', '备份 ' + pendingBackup.name);
      logOp('点击', '恢复备份', pendingBackup.name, '成功');
      pendingBackup = null;
    });
  }
  if ($('btn-recovery-new')) {
    $('btn-recovery-new').addEventListener('click', () => {
      $('recovery-modal').classList.add('hidden');
      pendingBackup = null;
      setStatus('已新建空工程。备份仍保留，文件菜单「恢复备份…」可找回。');
    });
  }

  /* ============================================================
     汇总渲染 / 启动
     ============================================================ */
  function syncTopControls() {
    $('take-fade-ms').value = state.takeFadeMs;
    syncSettingsUI();
  }
  function renderAll() {
    renderMedia();
    renderPresets();
    renderMainKV();
    renderLayers();
    renderLayerProps();
    renderOutputSummary();
    renderMonitorTabs();
    renderMonitors();
  }

  $('btn-widget-close').addEventListener('click', closeWidgetSettings);
  $('btn-widget-done').addEventListener('click', closeWidgetSettings);
  $('btn-widget-reset').addEventListener('click', () => {
    const l = state.previewScene.layers.find(
      (x) => x.id === widgetSettingsLayerId);
    if (l) {
      applyTimerToProgram(l, (x) => {
        if (x.widgetKind === 'countdown') L.resetCountdown(x);
        else if (x.widgetKind === 'countup') L.resetCountup(x);
      });
      setStatus('计时已重置。');
    }
  });
  $('widget-modal').addEventListener('click', (e) => {
    if (e.target === $('widget-modal')) closeWidgetSettings();
  });

  applyLayout();
  syncTopControls();
  renderAll();
  resetHistory();
  markProjectSaved();
  checkMissingFiles();
  checkBackupRecovery(false);

  if (api) {
    // 清单67：双击工程文件启动/已运行时转交，直接加载预案
    if (api.onOpenProjectFile) {
      api.onOpenProjectFile((payload) => {
        if (payload && payload.text) {
          loadProjectText(payload.text, payload.dir || '', payload.path || '');
        }
      });
    }
    if (api.getPendingProject) {
      api.getPendingProject().then((payload) => {
        if (payload && payload.text) {
          loadProjectText(payload.text, payload.dir || '', payload.path || '');
        }
      }).catch(() => {});
    }
    if (api.onDisplaysChanged) {
      api.onDisplaysChanged((displays) => onDisplaysChanged(displays, false));
    }
    if (api.getMpvStatus) {
      api.getMpvStatus().then((s) => {
        state.mpvAvailable = !!(s && (s.available ||
          (s.native && s.native.available)));
        if (s && s.native) {
          state.nativeHealthyIds = new Set(s.native.healthyIds || []);
          state.nativePendingIds = new Set(s.native.pendingIds || []);
        }
        renderMonitors();
      }).catch(() => {});
    }
    if (api.onMpvLayerEnded) {
      // v0.15.0 mpv 图层播完走同一套播完动作（800ms 去重防与画布重复触发）
      api.onMpvLayerEnded((layerId) => {
        const layer = (state.programSnapshot.layers || [])
          .find((l) => l.id === layerId);
        if (layer) handleProgramLayerEnded(layer, 'nextCue');
      });
    }
    if (api.onMpvStatus) {
      // 清单130 mpv 未出画面回退原芯时界面明说原因+日志位置
      let lastMpvFallback = '';
      api.onMpvStatus((s) => {
        if (!s) return;
        state.mpvAvailable = !!(s.available ||
          (s.native && s.native.available));
        if (s.native) {
          const nextHealthy = new Set(s.native.healthyIds || []);
          const nextPending = new Set(s.native.pendingIds || []);
          const changed = [...nextHealthy].sort().join(',') !==
              [...state.nativeHealthyIds].sort().join(',') ||
            [...nextPending].sort().join(',') !==
              [...state.nativePendingIds].sort().join(',');
          state.nativeHealthyIds = nextHealthy;
          state.nativePendingIds = nextPending;
          if (changed) renderMonitors();
          const nreason = s.native.fallbackReason || '';
          if (nreason && nreason !== lastMpvFallback) {
            lastMpvFallback = nreason;
            showToast('原生芯未出画面，已回退旧芯：' + nreason);
            setStatus('原生芯未确认真画面，已自动回退 mpv/原芯出画面不黑：' +
              nreason + '。诊断日志：' +
              (s.native.diagnosticLog || 'userData/logs/native-diagnostic.log'));
          }
        }
        const reason = s.fallbackReason || '';
        if (reason && reason !== lastMpvFallback) {
          lastMpvFallback = reason;
          showToast('mpv 未出画面，已回原芯：' + reason);
          setStatus('MPV 未出画面，已自动回浏览器核心出画面：' + reason +
            '。诊断日志：' + (s.diagnosticLog || 'userData/logs/mpv-diagnostic.log'));
        }
        if (!reason) lastMpvFallback = '';
        const el = $('mpv-status-text');
        if (el && reason) {
          el.textContent = 'MPV 未出画面，已自动回浏览器核心出画面：' + reason +
            '。诊断日志：' + (s.diagnosticLog || 'userData/logs/mpv-diagnostic.log');
        }
      });
    }
    if (api.onNativeFrameInfo) {
      api.onNativeFrameInfo((info) => {
        if (info && info.layerId) state.nativeFrames.set(info.layerId, info);
      });
    }
    if (api.onMpvPreviewFrame) {
      // 清单125 mpv 共享预览帧：画布/回显贴同一帧小图停解码
      api.onMpvPreviewFrame((frame) => noteMpvSharedFrame(frame));
    }
    if (api.onOutputClosed) {
      api.onOutputClosed((displayId) => {
        // 只关这一路输出窗口，编排不动；点播放重新打开
        state.closedOutputIds.add(String(displayId));
        syncOutputsToMain();
        renderOutputSummary();
        setStatus('一路输出已在输出画面上被关闭（Esc/双击）。双击预案播放可重新打开。');
      });
    }
    if (api.getDisplays) {
      api.getDisplays().then((displays) => {
        onDisplaysChanged(displays, true);
        setStatus(state.screens.length
          ? '已自动配好显示器和屏幕。把素材拖到画布就能播，双击预案播出，点显示器图标关闭/打开输出，翻页笔切预案。'
          : '检测到 ' + displays.length + ' 路显卡输出。把素材拖到画布，保存预案后双击预案播出。');
      }).catch(() => {
        setStatus('获取显示设备失败，请检查显示连接后重启应用。');
      });
    }
  } else {
    onDisplaysChanged([{
      id: 'browser-preview', label: '浏览器预览（无真实输出）',
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      size: { width: 1920, height: 1080 },
      physicalWidth: 1920, physicalHeight: 1080,
      scaleFactor: 1, primary: true, internal: false, rotation: 0,
    }], true);
    setStatus('浏览器预览模式：编排功能可用，真实多屏输出、工程打包与文件检查请在 Windows 桌面版运行。');
  }
})();
