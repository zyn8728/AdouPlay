'use strict';
/**
 * AdouPlay — Electron 主进程 (v0.2)
 *
 * 职责：
 *  - 枚举 Windows 当前连接的全部显示设备（显示器，数量不固定，随插随拔）
 *  - 监听显示设备热插拔 / 分辨率变化并通知控制窗口
 *  - 为每个「已绑定且有屏幕映射」的显卡输出创建全屏输出窗口
 *    （屏幕可跨口，切片由输出窗口内部渲染），并把节目状态转发过去
 *  - 识别显示器：临时在全部显示设备上打开输出窗口约 4 秒
 *  - 文件对话框（导入素材含 PDF、保存/打开工程、工程打包、素材存在性检查）
 */
const { app, BrowserWindow, screen, ipcMain, dialog, shell, sharedTexture } = require('electron');
const path = require('path');
const fs = require('fs');

// 改名 AdouPlay 后 userData 延续旧目录（备份/布局/设置不丢）；
// 全新安装则用 AdouPlay 目录。此为内部兼容，用户界面不出现旧名。
try {
  const legacyUserData = path.join(app.getPath('appData'), 'StagePlay播控台');
  if (fs.existsSync(legacyUserData)) app.setPath('userData', legacyUserData);
} catch (_e) { /* 忽略，用默认目录 */ }
const APP_ICON = path.join(__dirname, 'build', 'icon.png');

// 清单121 播放芯：GPU 光栅 + 零拷贝纹理上传（Chromium 硬解帧直达
// 合成器，少一次 CPU 复制）；不关硬件加速、不忽略 GPU 黑名单
// （老显卡强开可能崩，宁可回退软件光栅也不要黑屏）。
try {
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  app.commandLine.appendSwitch('enable-zero-copy');
} catch (_e) { /* 忽略 */ }

/* ---- 清单67 双击工程文件直接加载 ----
   便携 zip 无安装器：启动参数带工程路径必须加载；已运行时双击
   由单实例锁转交到已开窗口；Windows 当前用户文件关联尽力注册
   （.adouplay 默认关联 + .json 的「打开方式」候选，不抢 .json 默认）。 */
let pendingProjectPath = '';
try {
  pendingProjectPath = require('./renderer/logic.js')
    .projectPathFromArgv(process.argv, (v) => fs.existsSync(v));
} catch (_e) { pendingProjectPath = ''; }

function readProjectPayload(filePath) {
  try {
    return {
      text: fs.readFileSync(filePath, 'utf8'),
      dir: path.dirname(filePath),
      path: filePath,
    };
  } catch (_e) { return null; }
}
function deliverProjectFile(filePath) {
  if (!filePath) return;
  if (controlWindow && !controlWindow.isDestroyed() &&
      !controlWindow.webContents.isLoading()) {
    const payload = readProjectPayload(filePath);
    if (payload) controlWindow.webContents.send('open-project-file', payload);
    if (controlWindow.isMinimized()) controlWindow.restore();
    controlWindow.focus();
  } else {
    pendingProjectPath = filePath; // 窗口没就绪先排队，加载完再发
  }
}
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit(); // 已有实例在跑：工程路径已由 second-instance 转交过去
} else {
  app.on('second-instance', (_event, argv) => {
    let filePath = '';
    try {
      filePath = require('./renderer/logic.js')
        .projectPathFromArgv(argv, (v) => fs.existsSync(v));
    } catch (_e) { /* 忽略 */ }
    if (filePath) deliverProjectFile(filePath);
    else if (controlWindow && !controlWindow.isDestroyed()) {
      if (controlWindow.isMinimized()) controlWindow.restore();
      controlWindow.focus();
    }
  });
  // macOS 双击文件（Windows 走 argv/second-instance）
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    deliverProjectFile(filePath);
  });
}
/** Windows 当前用户文件关联（尽力而为，失败不影响使用） */
function registerFileAssociations() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const exe = process.execPath;
  const { execFile } = require('child_process');
  const reg = (args) => execFile('reg.exe', args, () => {});
  const progId = 'AdouPlay.Project';
  reg(['add', 'HKCU\\Software\\Classes\\' + progId, '/ve', '/d',
    'AdouPlay 工程', '/f']);
  reg(['add', 'HKCU\\Software\\Classes\\' + progId + '\\DefaultIcon',
    '/ve', '/d', exe + ',0', '/f']);
  reg(['add', 'HKCU\\Software\\Classes\\' + progId + '\\shell\\open\\command',
    '/ve', '/d', '"' + exe + '" "%1"', '/f']);
  // .adouplay 是我们自己的扩展名，可作默认关联
  reg(['add', 'HKCU\\Software\\Classes\\.adouplay', '/ve', '/d', progId, '/f']);
  // .json 不抢默认，只进「打开方式」候选，右键选 AdouPlay 一次后双击即开
  reg(['add', 'HKCU\\Software\\Classes\\.json\\OpenWithProgids',
    '/v', progId, '/t', 'REG_NONE', '/f']);
  reg(['add', 'HKCU\\Software\\Classes\\Applications\\AdouPlay.exe\\shell\\open\\command',
    '/ve', '/d', '"' + exe + '" "%1"', '/f']);
  reg(['add', 'HKCU\\Software\\Classes\\Applications\\AdouPlay.exe\\SupportedTypes',
    '/v', '.json', '/t', 'REG_SZ', '/d', '', '/f']);
  reg(['add', 'HKCU\\Software\\Classes\\Applications\\AdouPlay.exe\\SupportedTypes',
    '/v', '.adouplay', '/t', 'REG_SZ', '/d', '', '/f']);
}

let controlWindow = null;
let allowControlClose = false; // v0.20.3 保存确认后放行关闭
/** displayId(string) -> BrowserWindow */
const outputWindows = new Map();

/* ---- mpv 播放芯（清单129 默认 mpv）：接管输出视频图层，
   mpv 进程/子窗口由 mpv-core.js 管理；清单127 纹理芯已隐藏。 ---- */
let mpvCore = null;
/* ---- 清单154 原生纹理芯：libmpv 只解一份、共享纹理分画布/
   回显/输出。真帧画出回执才接管，4秒未确认回退 mpv/原芯，
   旧芯确认前照常播，绝不黑屏。 ---- */
let nativeCore = null;
function ensureNativeCore() {
  if (nativeCore) return nativeCore;
  try {
    const { NativeCore } = require('./native-core.js');
    nativeCore = new NativeCore({
      app,
      logic: require('./renderer/logic.js'),
      sharedTexture,
      logDir: path.join(app.getPath('userData'), 'logs'),
      getTargets: () => {
        const wins = [];
        // 清单155 输出先收帧，画布后收，显示器不再慢半拍
        for (const win of outputWindows.values()) {
          if (!win.isDestroyed()) wins.push(win);
        }
        if (controlWindow && !controlWindow.isDestroyed()) wins.push(controlWindow);
        return wins;
      },
      onLayerEnded: (layerId) => {
        if (controlWindow && !controlWindow.isDestroyed()) {
          controlWindow.webContents.send('mpv-layer-ended', layerId);
        }
      },
      onStatus: () => {
        if (controlWindow && !controlWindow.isDestroyed()) {
          controlWindow.webContents.send('mpv-status', mpvStatusPayload());
        }
      },
      onHealth: () => {
        // 健康变化立刻重发输出状态并同步 mpv 回退层级
        syncMpvCore();
        sendProgramToOutputs();
        if (controlWindow && !controlWindow.isDestroyed()) {
          controlWindow.webContents.send('mpv-status', mpvStatusPayload());
        }
      },
      onFrameInfo: (info) => {
        if (controlWindow && !controlWindow.isDestroyed()) {
          controlWindow.webContents.send('native-frame-info', info);
        }
      },
    });
  } catch (_e) { nativeCore = null; }
  return nativeCore;
}
/** 原生芯落位：每图层一份，渲染尺寸取各输出落位物理像素最大者 */
function nativePlacementsFor(state) {
  const logic = require('./renderer/logic.js');
  const rects = new Map();
  if (state && !state.blackout) {
    for (const [displayId, win] of outputWindows.entries()) {
      if (!win || win.isDestroyed()) continue;
      const bounds = win.getBounds();
      const scale = (() => {
        try { return screen.getDisplayMatching(bounds).scaleFactor || 1; }
        catch (_e) { return 1; }
      })();
      const port = logic.portForOutput(state.displayPorts || [], displayId);
      if (!port) continue;
      const slices = logic.slicesForPort(state.screens || [], port,
        { width: bounds.width, height: bounds.height },
        state.canvas || { x: 0, y: 0 });
      for (const slice of slices) {
        const kx = slice.dest.width / Math.max(1, slice.source.width);
        const ky = slice.dest.height / Math.max(1, slice.source.height);
        for (const layer of (state.scene && state.scene.layers) || []) {
          if (!logic.nativeLayerEligible(layer)) continue;
          const w = layer.width * kx * scale;
          const h = layer.height * ky * scale;
          const prev = rects.get(layer.id);
          if (!prev || w * h > prev.width * prev.height) {
            rects.set(layer.id, { width: w, height: h });
          }
        }
      }
    }
  }
  const placements = logic.nativePlacements(state, rects);
  for (const p of placements.values()) {
    p.filePath = logic.fileUrlToPath(p.src) || '';
    if (!p.filePath) placements.delete(p.layerId);
  }
  return placements;
}
function syncNativeCore() {
  const core = ensureNativeCore();
  if (!core) return;
  try {
    core.sync(lastProgramState,
      lastProgramState ? nativePlacementsFor(lastProgramState) : new Map());
  } catch (_e) { /* 原生芯不拖垮主流程，旧芯照常播 */ }
}
function ensureMpvCore() {
  if (mpvCore) return mpvCore;
  try {
    const { MpvCore, mpvExePath } = require('./mpv-core.js');
    mpvCore = new MpvCore({
      BrowserWindow,
      logic: require('./renderer/logic.js'),
      exePath: mpvExePath(app),
      // 清单130 诊断日志：userData/logs/mpv-diagnostic.log
      logDir: path.join(app.getPath('userData'), 'logs'),
      getScaleFactor: (bounds) => {
        try {
          return screen.getDisplayMatching(bounds).scaleFactor || 1;
        } catch (_e) { return 1; }
      },
      onLayerEnded: (layerId) => {
        if (controlWindow && !controlWindow.isDestroyed()) {
          controlWindow.webContents.send('mpv-layer-ended', layerId);
        }
      },
      onStatus: (status) => {
        if (controlWindow && !controlWindow.isDestroyed()) {
          controlWindow.webContents.send('mpv-status', mpvStatusPayload());
        }
      },
      // 清单125 只解一份：mpv 抓帧小图给画布/回显预览共用
      onPreviewFrame: (frame) => {
        if (controlWindow && !controlWindow.isDestroyed()) {
          controlWindow.webContents.send('mpv-preview-frame', frame);
        }
      },
      onAudioLevel: (level) => {
        if (controlWindow && !controlWindow.isDestroyed()) {
          controlWindow.webContents.send('audio-level', level);
        }
      },
      // 清单128 mpv 健康变化立刻重发输出状态：确认出画面才停
      // 原芯，起不来/挂了立刻回原芯，显示器不黑。
      onHealth: () => {
        sendProgramToOutputs();
        if (controlWindow && !controlWindow.isDestroyed()) {
          controlWindow.webContents.send('mpv-status', mpvStatusPayload());
        }
      },
    });
  } catch (_e) { mpvCore = null; }
  return mpvCore;
}
function syncMpvCore() {
  syncNativeCore(); // 清单154 原生先行，确认前旧芯播不黑
  const core = ensureMpvCore();
  if (core) {
    try {
      const native = ensureNativeCore();
      const exclude = native && native.available
        ? [...native.healthyLayerIds(), ...native.pendingLayerIds()] : [];
      const stateForMpv = lastProgramState
        ? Object.assign({}, lastProgramState, { mpvExcludeLayerIds: exclude })
        : lastProgramState;
      core.sync(stateForMpv, outputWindows);
    } catch (_e) { /* 原型不拖垮主流程 */ }
  }
  if (!lastProgramState || !lastProgramState.textureCore ||
      lastProgramState.blackout) {
    if (textureCore) textureCore.clear();
    if (core) core.captureEnabled = true;
  }
}

let lastCoreEpoch = null;
/** 清单128 输出实际状态：mpv 只接管已确认出画面的图层，
    其余图层原芯照常播；纹理芯强制关（清单127 更卡隐藏）。 */
function effectiveProgramState(state) {
  if (!state) return state;
  const core = ensureMpvCore();
  const healthy = core ? core.healthyLayerIds() : new Set();
  const native = ensureNativeCore();
  const nativeHealthy = native && state.playbackCore === 'native'
    ? [...native.healthyLayerIds()] : [];
  const nativePending = native && state.playbackCore === 'native'
    ? [...native.pendingLayerIds()] : [];
  const mpvIds = (state.playbackCore === 'native' || state.playbackCore === 'mpv')
    ? (state.mpvLayerIds || []).filter((id) => healthy.has(id) &&
        !nativeHealthy.includes(id) && !nativePending.includes(id)) : []; // pending不让mpv空窗盖黑块
  const ids = [...new Set([...nativeHealthy, ...mpvIds])];
  return Object.assign({}, state, {
    textureCore: false,
    mpvLayerIds: ids,
    nativeLayerIds: nativeHealthy,
    nativePendingLayerIds: nativePending,
    playbackCore: ['mpv','browser','native'].includes(state.playbackCore) ? state.playbackCore : 'mpv',
  });
}
function sendProgramToOutputs() {
  if (!lastProgramState) return;
  const effective = effectiveProgramState(lastProgramState);
  for (const win of outputWindows.values()) {
    if (!win.isDestroyed()) win.webContents.send('program-state', effective);
  }
}

/* ---- 清单126 纹理芯原型：DWM 合成器镜像 mpv 子窗口到画布/
   回显覆盖窗（texture-core.js），失败回退抓帧预览。 ---- */
let textureCore = null;
function ensureTextureCore() { return null; } // 清单160 删纹理镜像芯
function mpvStatusPayload() {
  const core = ensureMpvCore();
  const base = core ? core.status()
    : { available: false, exePath: '', instances: 0, error: 'mpv 芯加载失败' };
  const tex = ensureTextureCore();
  base.texture = tex ? tex.status()
    : { available: false, ready: false, overlays: 0, error: '纹理芯加载失败' };
  const native = ensureNativeCore();
  base.native = native ? native.status()
    : { available: false, instances: 0, healthy: 0, error: '原生芯加载失败' };
  return base;
}
function syncTextureRects(items) {
  // 清单127 纹理芯更卡已隐藏降级：永不镜像，预览走 mpv 抓帧
  if (textureCore) textureCore.clear();
  const core0 = ensureMpvCore();
  if (core0) core0.captureEnabled = true;
  return;
  const core = ensureMpvCore();
  const tex = ensureTextureCore();
  if (!core || !tex || !controlWindow || controlWindow.isDestroyed() ||
      !lastProgramState || !lastProgramState.textureCore ||
      lastProgramState.blackout || controlWindow.isMinimized()) {
    if (tex) tex.clear();
    if (core) core.captureEnabled = true;
    return;
  }
  const logic = require('./renderer/logic.js');
  const handles = core.layerWindowHandles();
  const hwndOf = () => null;
  const overlays = [];
  for (const it of items || []) {
    const src = handles.get(it.layerId);
    if (!src) continue;
    // DIP 屏幕坐标 -> 物理像素（多屏不同缩放由 Electron 换算）
    const phys = screen.dipToScreenRect(controlWindow, {
      x: it.x, y: it.y, width: it.width, height: it.height });
    const clipPhys = it.clip ? screen.dipToScreenRect(controlWindow, it.clip)
      : null;
    const rect = logic.textureOverlayRect(
      { x: phys.x, y: phys.y, width: phys.width, height: phys.height },
      clipPhys, 1);
    if (!rect) continue;
    overlays.push(Object.assign({ id: it.id, src, visible: true }, rect));
  }
  const mirroring = tex.sync(hwndOf(controlWindow), overlays) &&
    overlays.length > 0;
  // 镜像成功就停抓帧（省 jpg 编码）；失败保持抓帧回退
  core.captureEnabled = !mirroring;
}
/** 最近一次节目状态，新开的输出窗口立即用它渲染，避免黑屏等待 */
let lastProgramState = null;
/**
 * 控制端希望启用的显示器：displayId(string) 集合。
 * 语义为「该显卡输出已绑定显示器且有屏幕压上去」；编排细节在节目状态里。
 */
let desiredOutputs = new Set();
/** 识别显示器：截止时间戳（epoch ms），0 表示未在识别 */
let identifyUntil = 0;
let identifyTimer = null;

function serializeDisplays() {
  const primaryId = screen.getPrimaryDisplay().id;
  const real = screen.getAllDisplays().map((d) => ({
    id: String(d.id),
    label: d.label || '',
    bounds: d.bounds, // {x,y,width,height}，逻辑像素
    size: d.size,
    workArea: d.workArea,
    scaleFactor: d.scaleFactor,
    rotation: d.rotation,
    internal: !!d.internal,
    primary: d.id === primaryId,
    // 物理像素分辨率（逻辑尺寸 × 缩放）
    physicalWidth: Math.round(d.size.width * d.scaleFactor),
    physicalHeight: Math.round(d.size.height * d.scaleFactor),
  }));
  // 冒烟测试钩子：ADOUPLAY_FAKE_DISPLAYS=2 时追加 2 个假扩展显示器
  // （无头环境没有真扩展屏，验证自动检测用；正常运行不设此变量）
  const fakeCount = Math.min(4,
    Math.max(0, parseInt(process.env.ADOUPLAY_FAKE_DISPLAYS || '0', 10) || 0));
  for (let i = 0; i < fakeCount; i += 1) {
    real.push({
      id: String(900001 + i), label: 'FakeExt' + (i + 1),
      bounds: { x: 1920 * (i + 1), y: 0, width: 1920, height: 1080 },
      size: { width: 1920, height: 1080 },
      workArea: { x: 1920 * (i + 1), y: 0, width: 1920, height: 1080 },
      scaleFactor: 1, rotation: 0, internal: false, primary: false,
      physicalWidth: 1920, physicalHeight: 1080,
    });
  }
  return real;
}

function broadcastDisplays() {
  const displays = serializeDisplays();
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.webContents.send('displays-changed', displays);
  }
  reconcileOutputWindows(displays);
  return displays;
}

/**
 * 当前应打开输出窗口的显示器集合：
 *  - 正常情况：控制端启用的显示器
 *  - 识别期间：全部当前存在的显示设备（即使未启用），便于现场对号
 */
function effectiveOutputs(present) {
  if (identifyUntil > Date.now()) return new Set(present.keys());
  // 清单102：关闭输出只关输出画面，显示器回桌面——不打开任何
  // 全屏输出窗口黑盖住桌面；打开输出后 desiredOutputs 恢复生效。
  if (lastProgramState && lastProgramState.blackout) return new Set();
  return desiredOutputs;
}

/**
 * 让实际打开的输出窗口与「应启用的显示器 ∩ 当前存在的显示设备」保持一致。
 * 显示器被拔掉 -> 关掉对应窗口；重新插上且仍被启用 -> 自动重新打开。
 */
function reconcileOutputWindows(displays) {
  const present = new Map((displays || serializeDisplays()).map((d) => [d.id, d]));
  const wanted = effectiveOutputs(present);

  for (const [id, win] of [...outputWindows.entries()]) {
    if (!wanted.has(id) || !present.has(id)) {
      outputWindows.delete(id);
      if (!win.isDestroyed()) win.close();
    }
  }
  for (const id of wanted) {
    if (present.has(id) && !outputWindows.has(id)) {
      openOutputWindow(present.get(id));
    }
  }
  // 分辨率/位置变化时，把已有窗口挪到对应显示器的新位置
  for (const [id, win] of outputWindows.entries()) {
    const d = present.get(id);
    if (d && !win.isDestroyed()) {
      win.setBounds(d.bounds);
      if (!win.isFullScreen()) win.setFullScreen(true);
    }
  }
}

function openOutputWindow(display) {
  const win = new BrowserWindow({
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
    frame: false,
    fullscreen: true,
    skipTaskbar: true, // 输出窗口不进任务栏，只留主窗口一个
    icon: APP_ICON,
    autoHideMenuBar: true,
    backgroundColor: '#000000',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 允许 Chromium 内置 PDF 查看器在 iframe/object 里渲染 PDF 素材
      plugins: true,
      // 清单121：输出窗口在扩展屏全屏时不能被后台节流降帧
      backgroundThrottling: false,
    },
  });
  outputWindows.set(display.id, win);
  win.loadFile(path.join(__dirname, 'renderer', 'output.html'), {
    query: { displayId: display.id },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.once('did-finish-load', () => {
    if (lastProgramState && !win.isDestroyed()) {
      win.webContents.send('program-state', effectiveProgramState(lastProgramState));
    }
    syncMpvCore();
  });
  win.on('closed', () => {
    if (outputWindows.get(display.id) === win) outputWindows.delete(display.id);
    syncMpvCore(); // 输出关了，mpv 子窗口/进程跟着停
  });
  return win;
}

function createControlWindow() {
  controlWindow = new BrowserWindow({
    width: 1600,
    height: 980,
    minWidth: 1180,
    minHeight: 720,
    backgroundColor: '#101216',
    frame: false, // 清单138 无白色系统标题栏，窗口按钮在深色顶栏
    autoHideMenuBar: true,
    title: 'AdouPlay',
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      plugins: true, // 控制端监视器里预览 PDF 素材同样需要
      backgroundThrottling: false, // 清单121 控制端切后台输出不降帧
    },
  });
  controlWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // v0.20.3 关软件先问控制端是否保存，未确认不关
  controlWindow.on('close', (event) => {
    if (allowControlClose) return;
    event.preventDefault();
    if (!controlWindow.isDestroyed()) {
      controlWindow.webContents.send('close-requested');
    }
  });
  controlWindow.webContents.once('did-finish-load', () => {
    broadcastDisplays();
    if (pendingProjectPath) {
      const filePath = pendingProjectPath;
      pendingProjectPath = '';
      const payload = readProjectPayload(filePath);
      if (payload) {
        controlWindow.webContents.send('open-project-file', payload);
      }
    }
  });
  controlWindow.on('closed', () => {
    controlWindow = null;
    stopIdentify();
    for (const win of outputWindows.values()) {
      if (!win.isDestroyed()) win.close();
    }
    outputWindows.clear();
  });
}

/* ---------------- 识别显示器 ---------------- */

function stopIdentify() {
  identifyUntil = 0;
  if (identifyTimer) {
    clearTimeout(identifyTimer);
    identifyTimer = null;
  }
}

/**
 * 临时打开全部显示设备的输出窗口约 4 秒（识别编号由控制端经节目状态下发），
 * 到期后 reconcile 回到「已启用显示器」集合。重复调用则重新计时。
 */
function startIdentify(durationMs) {
  const ms = Math.min(15000, Math.max(500, Number(durationMs) || 4000));
  identifyUntil = Date.now() + ms;
  if (identifyTimer) clearTimeout(identifyTimer);
  identifyTimer = setTimeout(() => {
    identifyTimer = null;
    identifyUntil = 0;
    reconcileOutputWindows();
  }, ms);
  reconcileOutputWindows();
  return identifyUntil;
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  registerFileAssociations();
  createControlWindow();
  // 显示设备热插拔与参数变化：输出路数完全由当前连接的设备决定
  screen.on('display-added', broadcastDisplays);
  screen.on('display-removed', broadcastDisplays);
  screen.on('display-metrics-changed', broadcastDisplays);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createControlWindow();
  });
});

app.on('window-all-closed', () => {
  if (textureCore) textureCore.stop();
  if (nativeCore) nativeCore.stopAll();
  if (mpvCore) mpvCore.stopAll();
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => {
  if (textureCore) textureCore.stop();
  if (nativeCore) nativeCore.stopAll();
  if (mpvCore) mpvCore.stopAll();
});

/* ---------------- IPC ---------------- */

ipcMain.handle('get-displays', () => serializeDisplays());
/* 清单138 顶栏窗口按钮 */
ipcMain.on('confirm-close', () => {
  allowControlClose = true;
  if (controlWindow && !controlWindow.isDestroyed()) controlWindow.close();
});
ipcMain.on('window-control', (_event, action) => {
  if (!controlWindow || controlWindow.isDestroyed()) return;
  if (action === 'minimize') controlWindow.minimize();
  else if (action === 'maximize') {
    if (controlWindow.isMaximized()) controlWindow.unmaximize();
    else controlWindow.maximize();
  } else if (action === 'close') controlWindow.close();
});

/** 启动参数带工程文件时，渲染端取待打开工程（与推送二选一，先到先得） */
ipcMain.handle('get-pending-project', () => {
  if (!pendingProjectPath) return null;
  const filePath = pendingProjectPath;
  pendingProjectPath = '';
  return readProjectPayload(filePath);
});

/** 控制端同步「打开哪些输出窗口」（已绑定且已映射的 displayId 数组） */
ipcMain.on('sync-outputs', (_event, enabledIds) => {
  desiredOutputs = new Set((enabledIds || []).map(String));
  reconcileOutputWindows();
  syncMpvCore();
});

/** 控制端推送节目状态 -> 转发给全部输出窗口 */
let lastProgramBlackout = null;
ipcMain.on('program-state', (_event, state) => {
  lastProgramState = state;
  // 清单120：只有关闭/打开输出变化才重排输出窗口，日常推送不反复
  // setBounds/全屏校验（清单102 行为不变）
  const blackout = !!(state && state.blackout);
  if (blackout !== lastProgramBlackout) {
    lastProgramBlackout = blackout;
    reconcileOutputWindows();
  }
  // 清单128 切芯代次变化：停旧 mpv/镜像、重排输出窗口，再按
  // 新芯重建（渲染端已自动重播当前预案），不留旧子窗口黑盖。
  const epoch = state && state.coreEpoch;
  if (epoch != null && lastCoreEpoch != null && epoch !== lastCoreEpoch) {
    const core = ensureMpvCore();
    if (core) core.stopAll();
    if (nativeCore) nativeCore.stopAll();
    if (textureCore) textureCore.clear();
    reconcileOutputWindows();
  }
  if (epoch != null) lastCoreEpoch = epoch;
  sendProgramToOutputs();
  syncMpvCore(); // 按同一节目状态同步 mpv 子窗口/进程
  sendProgramToOutputs(); // 新建实例未健康时原芯先播，健康后 onHealth 再切
});

/** v0.15.0 mpv 原型状态（设置界面显示可用性/进程数/错误） */
ipcMain.handle('mpv-status', () => mpvStatusPayload());

/** 清单154 renderer 真正画出原生帧的回执：这才算真画面接管 */
ipcMain.on('native-frame-drawn', (event, payload) => {
  const core = ensureNativeCore();
  if (!core || !payload) return;
  const fromOutput = outputWindows.size === 0 ||
    [...outputWindows.values()].some((w) => !w.isDestroyed() &&
      w.webContents === event.sender);
  core.noteDrawn(payload.layerId, payload.frameSeq, fromOutput);
});

/** 清单126 纹理芯覆盖矩形（画布/回显图层框，DIP 屏幕坐标） */
ipcMain.on('texture-rects', (_event, items) => {
  try { syncTextureRects(items); } catch (_e) { /* 原型不拖垮主流程 */ }
});

/** 识别显示器：全部显示设备临时打开输出窗口，返回截止时间戳 */
ipcMain.handle('identify-displays', (_event, durationMs) => startIdentify(durationMs));

/** 输出窗口里按 Esc / 双击：请求关闭该显示器输出，并通知控制端取消启用 */
ipcMain.on('output-close-request', (_event, displayId) => {
  const id = String(displayId);
  desiredOutputs.delete(id);
  // 识别期间按 Esc 视为安全退出：结束识别，避免 reconcile 把窗口重新打开
  if (identifyUntil > Date.now()) stopIdentify();
  const win = outputWindows.get(id);
  outputWindows.delete(id);
  if (win && !win.isDestroyed()) win.close();
  reconcileOutputWindows();
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.webContents.send('output-closed', id);
  }
});

const MEDIA_EXTENSIONS = [
  'mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v',
  'mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'flac', 'opus',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg',
  'pdf',
];

/** 打开文件位置：在资源管理器里选中素材源文件；不存在返回 {ok:false,path} */
ipcMain.handle('show-item-in-folder', async (_event, filePath) => {
  // 清单140：规范化路径后在资源管理器选中文件；文件不在也打开所在文件夹
  let p = typeof filePath === 'string' ? filePath.trim() : '';
  if (/^file:/i.test(p)) {
    try { p = decodeURIComponent(new URL(p).pathname).replace(/^\/([a-zA-Z]:)/, '$1'); }
    catch (_e) { /* 保持原样 */ }
  }
  if (process.platform === 'win32') p = p.replace(/\//g, '\\');
  if (!p) return { ok: false, path: p };
  try {
    await fs.promises.access(p, fs.constants.F_OK);
    shell.showItemInFolder(p);
    return { ok: true, path: p };
  } catch (_e) {
    const dir = path.dirname(p);
    try {
      await fs.promises.access(dir, fs.constants.F_OK);
      // 不 await：个别系统打开文件夹会挂住，界面不能跟着卡死
      shell.openPath(dir).catch(() => {});
      return { ok: false, path: p, openedFolder: dir };
    } catch (_e2) {
      return { ok: false, path: p };
    }
  }
});

ipcMain.handle('import-media', async () => {
  const result = await dialog.showOpenDialog(controlWindow, {
    title: '导入素材（视频 / 音乐 / 图片 / PDF）',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '视频 / 音乐 / 图片 / PDF', extensions: MEDIA_EXTENSIONS },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  if (result.canceled) return [];
  return result.filePaths;
});

/** 清单84 音乐波形：读音乐文件字节给渲染端解码画波形（限音频扩展名/200MB） */
ipcMain.handle('read-audio-file', async (_event, filePath) => {
  const p = typeof filePath === 'string' ? filePath : '';
  if (!/\.(mp3|wav|m4a|aac|ogg|oga|flac|opus)$/i.test(p)) return null;
  try {
    const stat = await fs.promises.stat(p);
    if (!stat.isFile() || stat.size > 200 * 1024 * 1024) return null;
    return await fs.promises.readFile(p);
  } catch (_e) { return null; }
});

ipcMain.handle('save-project', async (_event, jsonText, defaultName, existingPath) => {
  // v0.9.0 清单65：默认名 Adou+月日+时间（如 Adou1222-1541，不要年份），可改
  let name = String(defaultName || '');
  if (!/^Adou\d{4}-\d{4}$/.test(name)) {
    try {
      name = require('./renderer/logic.js').projectFileName(new Date());
    } catch (_e) { name = 'Adou'; }
  }
  // 清单115：打开过的工程保存直接覆盖原文件，不另生成新文件
  let filePath = '';
  const existing = String(existingPath || '');
  if (existing && /\.(json|adouplay)$/i.test(existing) &&
      path.isAbsolute(existing)) {
    filePath = existing;
  } else {
    const result = await dialog.showSaveDialog(controlWindow, {
      title: '保存工程',
      defaultPath: name + '.json',
      filters: [{ name: 'AdouPlay 工程', extensions: ['json', 'adouplay'] }],
    });
    if (result.canceled || !result.filePath) return null;
    filePath = result.filePath;
  }
  try {
    // 先写临时文件再改名，写一半崩溃不毁原工程；写完读回校验，
    // 确认预案/素材真的在文件里（清单64：保存打开空白的防线）。
    const tmp = filePath + '.tmp';
    await fs.promises.writeFile(tmp, String(jsonText || ''), 'utf8');
    await fs.promises.rename(tmp, filePath);
    const back = JSON.parse(
      await fs.promises.readFile(filePath, 'utf8'));
    return {
      path: filePath,
      scenes: Array.isArray(back.scenes) ? back.scenes.length : 0,
      media: Array.isArray(back.media) ? back.media.length : 0,
    };
  } catch (e) {
    return { error: (e && e.message) || String(e) };
  }
});

/** 打开工程：返回 {text, dir, path}；dir 为工程文件所在目录（工程包相对素材以此为基准） */
ipcMain.handle('open-project', async () => {
  const result = await dialog.showOpenDialog(controlWindow, {
    title: '打开工程',
    properties: ['openFile'],
    filters: [{ name: 'AdouPlay 工程', extensions: ['json', 'adouplay'] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const filePath = result.filePaths[0];
  const text = await fs.promises.readFile(filePath, 'utf8');
  return { text, dir: path.dirname(filePath), path: filePath };
});

/** 批量检查素材文件是否存在：paths 数组 -> {path: boolean} */
ipcMain.handle('check-files', async (_event, paths) => {
  const result = {};
  await Promise.all((Array.isArray(paths) ? paths : []).map(async (p) => {
    if (typeof p !== 'string' || !p) {
      result[p] = false;
      return;
    }
    try {
      await fs.promises.access(p, fs.constants.F_OK);
      result[p] = true;
    } catch (_e) {
      result[p] = false;
    }
  }));
  return result;
});

function packageFolderName(now) {
  const pad = (n) => String(n).padStart(2, '0');
  return 'AdouPlay工程包-' +
    now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) +
    '-' + pad(now.getHours()) + pad(now.getMinutes());
}

/**
 * 工程打包：选一个父目录，在其下建 AdouPlay工程包-YYYYMMDD-HHmm/，
 * 把工程引用的素材复制进去（相对路径由 logic.packageProjectData 改写），
 * 工程本身写为包根目录的 project.json。
 * 返回 {dir, fileCount, missing:[源路径]}；取消返回 null；出错返回 {error}。
 */
ipcMain.handle('package-project', async (_event, jsonText) => {
  try {
    const result = await dialog.showOpenDialog(controlWindow, {
      title: '选择工程包存放位置',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return null;

    let logic;
    try {
      logic = require('./renderer/logic.js');
    } catch (e) {
      return { error: '加载工程逻辑失败：' + e.message };
    }
    if (!logic || typeof logic.packageProjectData !== 'function') {
      return { error: '当前版本不支持工程打包（缺少 packageProjectData）' };
    }

    const packaged = logic.packageProjectData(JSON.parse(jsonText));
    const project = packaged.project;
    const files = Array.isArray(packaged.files) ? packaged.files : [];

    const parentDir = result.filePaths[0];
    let packageDir = path.join(parentDir, packageFolderName(new Date()));
    // 同一分钟内重复打包不覆盖旧包，自动加序号
    for (let n = 2; fs.existsSync(packageDir); n += 1) {
      packageDir = path.join(parentDir, packageFolderName(new Date()) + '-' + n);
    }
    await fs.promises.mkdir(packageDir, { recursive: true });

    const missing = [];
    let fileCount = 0;
    for (const file of files) {
      const from = file && file.from;
      const to = file && file.to;
      if (!from || !to) continue;
      const dest = path.resolve(packageDir, to);
      // 防止改写后的相对路径逃出工程包目录
      if (dest !== packageDir && !dest.startsWith(packageDir + path.sep)) {
        missing.push(from);
        continue;
      }
      try {
        await fs.promises.access(from, fs.constants.F_OK);
      } catch (_e) {
        missing.push(from); // 源素材不存在：跳过并汇报，不中断打包
        continue;
      }
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.copyFile(from, dest);
      fileCount += 1;
    }

    const projectFile = path.join(packageDir, 'project.json');
    await fs.promises.writeFile(
      projectFile,
      JSON.stringify(project, null, 2),
      'utf8'
    );
    // 清单145：包里带说明，换电脑照着打开；网页图层网址在工程里，不用拷
    await fs.promises.writeFile(
      path.join(packageDir, '打开说明.txt'),
      '把整个文件夹拷到演出电脑，在 AdouPlay 文件菜单打开 project.json。\r\n' +
      '素材都在 media 文件夹里，工程已改成相对路径，换电脑不丢。\r\n' +
      (missing.length ? '注意：有 ' + missing.length + ' 个素材打包时找不到，未拷入。\r\n' : ''),
      'utf8'
    );
    return { dir: packageDir, fileCount, missing, projectFile };
  } catch (e) {
    return { error: (e && e.message) || String(e) };
  }
});

/* ---------------- v0.4.0 素材重链 / 工程备份 / 日志导出 ---------------- */

/** 选一个文件夹，递归收集其中媒体文件路径（重链匹配用，限深限量防卡死） */
ipcMain.handle('pick-relink-folder', async () => {
  const result = await dialog.showOpenDialog(controlWindow, {
    title: '选择素材所在文件夹（批量重新链接）',
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const root = result.filePaths[0];
  const exts = new Set(MEDIA_EXTENSIONS.map((e) => '.' + e));
  const found = [];
  async function walk(dir, depth) {
    if (depth > 6 || found.length >= 5000) return;
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch (_e) { return; }
    for (const entry of entries) {
      if (found.length >= 5000) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
        found.push(full);
      }
    }
  }
  await walk(root, 0);
  return { dir: root, files: found };
});

function backupDir() {
  return path.join(app.getPath('userData'), 'project-backups');
}
/**
 * 工程自动备份：写一份带时间戳的副本到 userData/project-backups，
 * 只保留最近 5 份（轮转规则在 logic.backupRotation，与单测一致）。
 * 先写临时文件再改名，写一半崩溃也不会毁掉已有备份；绝不覆盖唯一副本。
 */
ipcMain.handle('backup-project', async (_event, jsonText) => {
  try {
    const logic = require('./renderer/logic.js');
    const dir = backupDir();
    await fs.promises.mkdir(dir, { recursive: true });
    const name = logic.backupFileName(new Date());
    const tmp = path.join(dir, name + '.tmp');
    await fs.promises.writeFile(tmp, String(jsonText || ''), 'utf8');
    await fs.promises.rename(tmp, path.join(dir, name));
    const names = await fs.promises.readdir(dir);
    for (const old of logic.backupRotation(names, 5)) {
      await fs.promises.unlink(path.join(dir, old)).catch(() => {});
    }
    return { name: name, dir: dir };
  } catch (e) {
    return { error: (e && e.message) || String(e) };
  }
});
/** 备份列表（新到旧）：[{name, mtime, size}] */
ipcMain.handle('list-backups', async () => {
  try {
    const dir = backupDir();
    const names = (await fs.promises.readdir(dir))
      .filter((n) => /^autosave-\d{8}-\d{6}\\.json$/.test(n))
      .sort().reverse();
    const out = [];
    for (const name of names) {
      const st = await fs.promises.stat(path.join(dir, name)).catch(() => null);
      if (st) out.push({ name: name, mtime: st.mtimeMs, size: st.size });
    }
    return out;
  } catch (_e) {
    return [];
  }
});
/** 读取一份备份文本；文件名严格校验，防路径穿越 */
ipcMain.handle('read-backup', async (_event, name) => {
  if (!/^autosave-\d{8}-\d{6}\\.json$/.test(String(name || ''))) return null;
  try {
    return await fs.promises.readFile(path.join(backupDir(), name), 'utf8');
  } catch (_e) {
    return null;
  }
});
/** 保存文本文件（操作日志导出 .txt/.csv），返回路径或 null */
ipcMain.handle('save-text-file', async (_event, payload) => {
  const p = payload || {};
  const result = await dialog.showSaveDialog(controlWindow, {
    title: '导出操作日志',
    defaultPath: p.defaultName || '操作日志.txt',
    filters: [
      { name: '文本文件', extensions: ['txt'] },
      { name: 'CSV', extensions: ['csv'] },
    ],
  });
  if (result.canceled || !result.filePath) return null;
  await fs.promises.writeFile(result.filePath, String(p.text || ''), 'utf8');
  return result.filePath;
});
