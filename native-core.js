'use strict';
/**
 * AdouPlay 原生纹理芯（v0.19.0，清单154，Zhang 2026-12-24 批准
 * 云端编译原生芯 +「不要又黑屏」）。
 *
 * 路线：自写 Node-API addon（native/libmpv-addon）动态加载 LGPL
 * libmpv-2.dll，D3D11 render API 把每图层只解一份、画进三块
 * 轮换的 DXGI 共享纹理；主进程用 Electron sharedTexture 导入
 * NT handle，同一帧发给画布/回显/各输出窗口的 renderer 画到
 * 图层 canvas 上。不抓图、不回读像素、不重复解码。
 *
 * 不黑屏铁律（与清单130 同一条）：
 *  - 原生芯确认出真画面之前，旧芯（原芯）照常播，绝不先藏；
 *  - 「真画面」= 共享纹理被至少一个 renderer 真正画出来并回执
 *    （native-frame-drawn），file-loaded / 导入成功都不算；
 *  - 4 秒未确认 -> 该图层原生芯判失败、冷却 30 秒，自动回退
 *    mpv.exe 芯，mpv 也起不来就原芯，显示器不黑；
 *  - 已接管后帧流断了（播放中 4 秒无新帧）同样立刻回退，
 *    原芯先恢复画面，原因写诊断日志。
 */
const path = require('path');
const fs = require('fs');

function firstExisting(candidates) {
  for (const p of candidates) {
    try { if (p && fs.existsSync(p)) return p; } catch (_e) { /* 继续 */ }
  }
  return candidates[0] || '';
}
function addonPath(app) {
  const c = [];
  if (app && app.isPackaged) {
    c.push(path.join(process.resourcesPath, 'native', 'adouplay_libmpv.node'));
  }
  c.push(path.join(__dirname, 'native', 'libmpv-addon', 'build', 'Release',
    'adouplay_libmpv.node'));
  c.push(path.join(__dirname, 'native', 'adouplay_libmpv.node'));
  return firstExisting(c);
}
function libmpvPath(app) {
  const c = [];
  if (process.env.ADOUPLAY_LIBMPV_PATH) c.push(process.env.ADOUPLAY_LIBMPV_PATH);
  if (app && app.isPackaged) {
    c.push(path.join(process.resourcesPath, 'libmpv', 'libmpv-2.dll'));
    c.push(path.join(process.resourcesPath, 'libmpv-2.dll'));
  }
  c.push(path.join(__dirname, 'vendor', 'libmpv', 'libmpv-2.dll'));
  return firstExisting(c);
}

const LOG_MAX_BYTES = 2 * 1024 * 1024;
function rotateLogFile(file) {
  try {
    const st = fs.statSync(file);
    if (st.size <= LOG_MAX_BYTES) return st.size;
    try { fs.unlinkSync(file + '.1'); } catch (_e) { /* 无旧轮转 */ }
    fs.renameSync(file, file + '.1');
    return 0;
  } catch (_e) { return 0; }
}

class NativeInstance {
  constructor(deps) {
    this.core = deps.core;
    this.layerId = deps.layerId;
    this.addon = deps.addon;
    this.libPath = deps.libPath;
    this.width = deps.width;
    this.height = deps.height;
    this.healthy = false; // 真帧画出回执才 true，之前旧芯播不黑
    this.dead = false;
    this.currentSrc = '';
    this.loadStartedAt = 0;
    this.lastFrameAt = 0;
    this.lastDrawnAt = 0;
    this.framesSent = 0;
    this.framesDrawn = 0;
    this.timePos = null;
    this.duration = 0;
    this.hwdec = '';
    this.placement = null;
    this.state = null;
    this.lastSeekCounter = -1;
    this.lastTakeCounter = undefined;
    this.failedReason = '';
    this.destroyed = false;
    this.playCount = 0;
    this.playElapsedBase = 0;
    this.playStartedAt = 0;
    this.endedFinal = false;
    this.lastEofAt = 0;
    this.playSignature = '';
    this.lastSentSeq = 0; // 已发出帧最大 frameSeq（单调）
    this.lastDrawnSeq = 0; // 控制端已确认画出的最大 seq
    this.lastOutputDrawnSeq = 0; // 输出端已确认画出的最大 seq
    this.loadWatermarkSeq = 0; // 换源时刻 seq，旧源回执不能算新源健康
    this.outputFramesDrawn = 0;
    this.lastOutputDrawnAt = 0;
    this.lastWatchdogAt = 0;
    const created = this.addon.create({
      libmpvPath: this.libPath,
      width: this.width,
      height: this.height,
      onFrame: (frame) => this.core.onNativeFrame(this, frame),
      onEvent: (ev) => this.onEvent(ev),
    });
    if (!created || !created.ok) {
      throw new Error((created && created.error) || 'native addon create failed');
    }
    this.playerId = created.id;
    this.backend = created.backend || 'd3d11';
    this.core.diag('[' + this.layerId + '] native player ' + this.playerId +
      ' backend=' + this.backend + ' size=' + this.width + 'x' + this.height);
  }

  onEvent(ev) {
    if (this.dead || !ev) return;
    if (ev.type === 'file-loaded') {
      this.core.diag('[' + this.layerId + '] file-loaded（不算出画面，等真帧回执）');
    } else if (ev.type === 'end-file') {
      if (ev.reason === 'eof') this.handleEof();
      else if (ev.reason === 'error') {
        this.fail('原生芯文件播放失败：' + (ev.text || 'error'));
      }
    } else if (ev.type === 'property-change') {
      if (ev.name === 'time-pos') this.timePos = Number(ev.value);
      else if (ev.name === 'duration') this.duration = Number(ev.value) || 0;
      else if (ev.name === 'hwdec-current') this.hwdec = ev.value || '';
    } else if (ev.type === 'log-message' && ev.text) {
      this.core.diag('[' + this.layerId + '] libmpv ' + ev.name + '/' +
        ev.value + ' ' + String(ev.text).trim());
    }
  }

  command(...args) {
    if (this.dead) return -1;
    try { return this.addon.command(this.playerId, ...args.map(String)); }
    catch (_e) { return -1; }
  }
  setProp(name, value) {
    if (this.dead) return -1;
    try { return this.addon.setProperty(this.playerId, name, value); }
    catch (_e) { return -1; }
  }
  getProp(name) {
    if (this.dead) return null;
    try {
      const v = this.addon.getProperty(this.playerId, name);
      return v == null ? null : v;
    } catch (_e) { return null; }
  }

  playLayer() {
    const layers = (this.state && this.state.scene &&
      this.state.scene.layers) || [];
    const layer = layers.find((l) => l && l.id === this.layerId) || {};
    const syncLayer = (this.placement && this.placement.syncLayer) || {};
    return Object.assign({}, layer, syncLayer, {
      id: this.layerId,
      playMode: layer.playMode || syncLayer.playMode,
      playTimes: layer.playTimes,
      playDurationSec: layer.playDurationSec,
      endMode: layer.endMode,
      trimIn: syncLayer.trimIn != null ? syncLayer.trimIn : layer.trimIn,
      trimOut: syncLayer.trimOut != null ? syncLayer.trimOut : layer.trimOut,
    });
  }
  resetPlayClock() {
    this.playCount = 0;
    this.playElapsedBase = 0;
    this.playStartedAt = (this.placement && this.placement.playing)
      ? Date.now() : 0;
    this.endedFinal = false;
    this.lastEofAt = 0;
  }
  elapsedPlaySec() {
    return this.playElapsedBase + (this.playStartedAt
      ? Math.max(0, (Date.now() - this.playStartedAt) / 1000) : 0);
  }
  notePlaying(playing) {
    if (playing && !this.playStartedAt && !this.endedFinal) {
      this.playStartedAt = Date.now();
    } else if (!playing && this.playStartedAt) {
      this.playElapsedBase +=
        Math.max(0, (Date.now() - this.playStartedAt) / 1000);
      this.playStartedAt = 0;
    }
  }
  finishFinal(action) {
    if (this.dead || this.endedFinal) return;
    this.endedFinal = true;
    this.notePlaying(false);
    this.setProp('pause', true);
    try {
      this.core.noteLayerEnded(this.layerId, {
        src: this.currentSrc,
        takeCounter: this.state && this.state.takeCounter,
        seekCounter: this.state && this.state.seek &&
          this.state.seek.counter,
      });
    } catch (_e) { /* 回调异常不拖垮播放 */ }
  }
  /** EOF：times 未播满/duration 未到重播，到了走播完动作；
      重复 EOF 去重，终局后 watchdog 不再当帧流中断。 */
  handleEof() {
    if (this.dead || this.endedFinal) return;
    const now = Date.now();
    if (now - this.lastEofAt < 250) return;
    this.lastEofAt = now;
    this.playCount += 1;
    const layer = this.playLayer();
    const decide = this.core.logic && this.core.logic.playEndDecision
      ? this.core.logic.playEndDecision : null;
    const action = decide ? decide(layer, {
      playCount: this.playCount,
      elapsedSec: this.elapsedPlaySec(),
    }) : 'freeze';
    if (action === 'loop') {
      this.command('seek', Math.max(0, Number(layer.trimIn) || 0),
        'absolute', 'exact');
      this.setProp('pause', !(this.placement && this.placement.playing));
      return;
    }
    this.finishFinal(action);
  }
  checkDurationEnd() {
    if (this.dead || this.endedFinal || !this.placement ||
        !this.placement.playing) return false;
    const layer = this.playLayer();
    if (layer.playMode !== 'duration' ||
        !(Number(layer.playDurationSec) > 0)) return false;
    if (this.elapsedPlaySec() < Number(layer.playDurationSec)) return false;
    this.playCount += 1;
    const decide = this.core.logic && this.core.logic.playEndDecision
      ? this.core.logic.playEndDecision : null;
    const action = decide ? decide(layer, {
      playCount: this.playCount,
      elapsedSec: this.elapsedPlaySec(),
    }) : 'freeze';
    if (action === 'loop') return false;
    this.finishFinal(action);
    return true;
  }

  expectedTime(duration) {
    if (!this.core.logic || !this.state || !this.placement ||
        this.endedFinal) return null;
    const layer = this.playLayer();
    const wrap = layer.playMode === 'loop' || layer.playMode === 'times' ||
      layer.playMode === 'duration' || this.placement.loop;
    const syncLayer = wrap
      ? Object.assign({}, layer, { playMode: 'loop', loop: true,
          endAction: { type: 'loop' } })
      : layer;
    return this.core.logic.expectedSyncTime(
      this.state.sync, syncLayer, duration, Date.now());
  }

  sync(placement, state) {
    if (this.dead) return;
    this.placement = placement;
    this.state = state;
    const filePath = placement.filePath;
    const layer = this.playLayer();
    const trimIn = Math.max(0, Number(
      placement.trimIn != null ? placement.trimIn : layer.trimIn) || 0);
    const trimOut = Math.max(0, Number(
      placement.trimOut != null ? placement.trimOut : layer.trimOut) || 0);
    const signature = [layer.playMode || '', layer.playTimes || '',
      layer.playDurationSec || '',
      layer.endAction && layer.endAction.type || ''].join('|');
    if (this.playSignature && signature !== this.playSignature) {
      this.resetPlayClock();
    }
    this.playSignature = signature;
    if (filePath && filePath !== this.currentSrc) {
      this.setHealthy(false); // 新源真帧确认前旧芯先播，不黑
      this.currentSrc = filePath;
      this.loadStartedAt = Date.now();
      this.lastFrameAt = 0;
      this.lastDrawnAt = 0;
      this.lastOutputDrawnAt = 0;
      this.loadWatermarkSeq = this.lastSentSeq; // 旧源帧回执不算新源
      this.timePos = null;
      this.duration = 0;
      this.resetPlayClock();
      this.core.diag('[' + this.layerId + '] loadfile ' + filePath);
      this.setProp('start', trimIn > 0 ? trimIn : 'none');
      this.setProp('end', trimOut > 0 ? trimOut : 'none');
      this.setProp('loop-file', placement.loop ? 'inf' : 'no');
      this.command('loadfile', filePath, 'replace');
      const exp0 = this.expectedTime(0);
      const startAt = exp0 != null ? exp0 : trimIn;
      if (startAt > 0) this.command('seek', startAt, 'absolute', 'exact');
    }
    // 尺寸跟落位走（输出实际像素封顶 4K），变太多才重建纹理
    const wantW = Math.max(16, Math.min(3840, Math.round(placement.renderWidth || this.width)));
    const wantH = Math.max(16, Math.min(2160, Math.round(placement.renderHeight || this.height)));
    if (Math.abs(wantW - this.width) > Math.max(32, this.width * 0.1) ||
        Math.abs(wantH - this.height) > Math.max(32, this.height * 0.1)) {
      this.width = wantW; this.height = wantH;
      try { this.addon.resize(this.playerId, wantW, wantH); } catch (_e) { /* 忽略 */ }
      this.core.diag('[' + this.layerId + '] resize ' + wantW + 'x' + wantH);
    }
    this.notePlaying(!!placement.playing && !this.endedFinal);
    // 未接管前原生芯静音，声音由旧芯出；接管后才交声音，避免双声
    this.setProp('mute', !this.healthy || !!placement.muted);
    this.setProp('volume', placement.volume);
    this.setProp('loop-file', placement.loop ? 'inf' : 'no');
    this.setProp('start', trimIn > 0 ? trimIn : 'none');
    this.setProp('end', trimOut > 0 ? trimOut : 'none');
    this.setProp('keepaspect', placement.fit !== 'fill');
    this.setProp('panscan', placement.fit === 'cover' ? 1 : 0);
    const seek = state && state.seek;
    if (seek && seek.counter !== this.lastSeekCounter) {
      this.lastSeekCounter = seek.counter;
      if (!seek.layerId || seek.layerId === this.layerId) {
        this.resetPlayClock();
        this.notePlaying(!!placement.playing);
        if (!this.healthy) {
          this.loadStartedAt = Date.now();
          this.loadWatermarkSeq = this.lastSentSeq;
        }
        this.command('seek', Math.max(0, Number(seek.time) || 0),
          'absolute', 'exact');
      }
    }
    if (state && state.takeCounter !== this.lastTakeCounter) {
      const first = this.lastTakeCounter === undefined;
      this.lastTakeCounter = state.takeCounter;
      if (!first && filePath) {
        this.resetPlayClock();
        this.notePlaying(!!placement.playing);
        if (!this.healthy) {
          this.loadStartedAt = Date.now();
          this.loadWatermarkSeq = this.lastSentSeq;
        }
        const exp1 = this.expectedTime(this.duration || 0);
        this.command('seek', exp1 != null ? exp1 : trimIn,
          'absolute', 'exact');
        this.setProp('speed', 1);
      }
    }
    this.setProp('pause', this.endedFinal || !placement.playing);
  }

  setHealthy(v) {
    const next = !!v && !this.dead;
    if (this.healthy === next) return;
    this.healthy = next;
    if (next) {
      this.core.diag('[' + this.layerId + '] HEALTHY 真帧已画出，接管' +
        ' hwdec=' + (this.hwdec || '?') + ' frames=' + this.framesDrawn);
      if (this.placement) this.setProp('mute', !!this.placement.muted);
    }
    this.core.onHealth(this);
  }

  /** renderer 真正画出这一帧的回执：只认单调递增、且是换源后
      发出的 frameSeq；重复/乱序/旧源回执不计数、不续 watchdog、
      不冒充健康。返回是否接受（输出回执且为当前源帧）。 */
  noteDrawn(frameSeq, fromOutput) {
    if (this.dead) return false;
    const seq = Number(frameSeq);
    if (!Number.isFinite(seq) || seq <= 0) return false;
    if (fromOutput) {
      if (seq <= this.lastOutputDrawnSeq) return false;
      this.lastOutputDrawnSeq = seq;
      if (seq <= this.loadWatermarkSeq) return false; // 旧源帧
      this.framesDrawn += 1;
      this.outputFramesDrawn += 1;
      this.lastOutputDrawnAt = Date.now();
      this.lastDrawnAt = Date.now();
      if (!this.healthy) this.setHealthy(true);
      return true;
    }
    if (seq <= this.lastDrawnSeq) return false;
    this.lastDrawnSeq = seq;
    if (seq <= this.loadWatermarkSeq) return false;
    this.framesDrawn += 1;
    // 画布画出不算输出接管（OBS 抓显示器黑的教训），不续 watchdog
    return true;
  }

  fail(reason) {
    if (this.dead) return;
    this.failedReason = reason || '原生芯未出画面';
    this.core.diag('[' + this.layerId + '] FALLBACK ' + this.failedReason +
      '（旧芯继续出画面，不黑）');
    this.healthy = false;
    this.dead = true;
    try { this.addon.destroy(this.playerId); } catch (_e) { /* 忽略 */ }
    // onInstanceFailed 已发 status+health，不再重复发一遍
    try { this.core.onInstanceFailed(this, this.failedReason); }
    catch (_e) { /* 忽略 */ }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.dead = true;
    this.healthy = false;
    try { this.addon.destroy(this.playerId); } catch (_e) { /* 忽略 */ }
  }
}

class NativeCore {
  constructor(deps) {
    this.app = deps.app;
    this.logic = deps.logic;
    this.sharedTexture = deps.sharedTexture || null;
    this.getTargets = deps.getTargets || (() => []);
    this.onLayerEnded = deps.onLayerEnded || (() => {});
    this.onStatus = deps.onStatus || (() => {});
    this.onHealthCb = deps.onHealth || (() => {});
    this.onFrameInfo = deps.onFrameInfo || (() => {});
    this.logDir = deps.logDir;
    this.diagnosticLog = path.join(this.logDir, 'native-diagnostic.log');
    this.instances = new Map(); // layerId -> NativeInstance
    this.failed = new Map(); // layerId|src -> {until, reason}
    this.endedKeys = new Map();
    this.syncing = false;
    this.pendingSync = null;
    this.watchdogRunning = false;
    this.calibrating = false;
    this._lastSig = '';
    this.diagBytes = this.logDir ? rotateLogFile(this.diagnosticLog) : 0;
    this.diagDirReady = false;
    this.diagWindowAt = 0;
    this.diagWindowCount = 0;
    this.diagDropped = 0;
    this.fallbackReason = '';
    this.lastError = '';
    this.addon = null;
    this.addonFile = addonPath(this.app);
    this.libFile = libmpvPath(this.app);
    this.probeResult = null;
    this.available = false;
    if (process.platform === 'win32') {
      try {
        if (!fs.existsSync(this.addonFile)) {
          this.lastError = '原生 addon 未找到：' + this.addonFile;
        } else if (!fs.existsSync(this.libFile)) {
          this.lastError = 'libmpv-2.dll 未找到：' + this.libFile;
        } else if (!this.sharedTexture ||
                   typeof this.sharedTexture.importSharedTexture !== 'function' ||
                   typeof this.sharedTexture.sendSharedTexture !== 'function') {
          this.lastError = 'Electron sharedTexture API 不可用';
        } else {
          // .node 是本工程 CI 编译的 addon；加载失败只回退不黑屏
          this.addon = require(this.addonFile);
          this.probeResult = this.addon.probe(this.libFile);
          this.available = !!(this.probeResult && this.probeResult.ok);
          if (!this.available) {
            this.lastError = (this.probeResult && this.probeResult.error) ||
              'libmpv 探针失败';
          }
        }
      } catch (e) {
        this.addon = null;
        this.available = false;
        this.lastError = '原生芯加载失败：' + ((e && e.message) || e);
      }
    } else {
      this.lastError = '原生芯只支持 Windows';
    }
    this.diag('--- AdouPlay 原生纹理芯诊断 pid=' + process.pid +
      ' platform=' + process.platform + ' available=' + this.available +
      ' addon=' + this.addonFile + ' libmpv=' + this.libFile +
      (this.probeResult ? ' clientApi=' + this.probeResult.clientApi : '') +
      (this.lastError ? ' error=' + this.lastError : '') + ' ---');
    // v0.20.14：原生芯未打包/不可用时不启看门狗与校准定时器，
    // 不让隐藏芯在后台每 250ms 空转唤醒主进程。
    if (this.available) {
      this.watchTimer = setInterval(() => this.watchdog(), 500);
      if (this.watchTimer.unref) this.watchTimer.unref();
      this.calibrateTimer = setInterval(() => this.calibrateAll(), 250);
      if (this.calibrateTimer.unref) this.calibrateTimer.unref();
    }
  }

  diag(line) {
    try {
      if (!this.logDir) return;
      // 节流+轮转同 mpv 芯：不每行 mkdir/stat/读全文，超 2MB 改名 .1，
      // 每秒超 300 行丢弃汇总，关键行不丢。
      const now = Date.now();
      let prefix = '';
      if (now - this.diagWindowAt >= 1000) {
        if (this.diagDropped > 0) {
          prefix = '[log throttled] dropped ' + this.diagDropped + ' lines\n';
          this.diagDropped = 0;
        }
        this.diagWindowAt = now;
        this.diagWindowCount = 0;
      }
      const important = /FALLBACK|HEALTHY|诊断|真帧已画出/.test(line);
      if (!important && ++this.diagWindowCount > 300) {
        this.diagDropped += 1;
        return;
      }
      if (!this.diagDirReady) {
        fs.mkdirSync(this.logDir, { recursive: true });
        this.diagDirReady = true;
      }
      const body = prefix + new Date().toISOString() + ' ' + line + '\n';
      fs.appendFileSync(this.diagnosticLog, body);
      this.diagBytes += Buffer.byteLength(body);
      if (this.diagBytes > LOG_MAX_BYTES) {
        rotateLogFile(this.diagnosticLog);
        this.diagBytes = 0;
      }
    } catch (_e) { /* 日志失败不拖垮播放 */ }
  }
  noteLayerEnded(layerId, meta) {
    const m = meta || {};
    const key = [layerId, m.src || '',
      m.takeCounter == null ? '' : m.takeCounter,
      m.seekCounter == null ? '' : m.seekCounter].join('|');
    const now = Date.now();
    for (const [k, at] of this.endedKeys) {
      if (now - at > 30000) this.endedKeys.delete(k);
    }
    if (this.endedKeys.has(key)) return;
    this.endedKeys.set(key, now);
    this.onLayerEnded(layerId);
  }

  status() {
    return {
      available: this.available,
      backend: this.available ? 'libmpv-d3d11-shared-texture' : '',
      clientApi: this.probeResult ? this.probeResult.clientApi : '',
      instances: this.instances.size,
      healthy: this.healthyLayerIds().size,
      healthyIds: [...this.healthyLayerIds()],
      pendingIds: [...this.pendingLayerIds()],
      pending: [...this.instances.values()].filter((i) => !i.healthy).length,
      framesSent: [...this.instances.values()]
        .reduce((a, i) => a + i.framesSent, 0),
      framesDrawn: [...this.instances.values()]
        .reduce((a, i) => a + i.framesDrawn, 0),
      error: this.lastError,
      fallbackReason: this.fallbackReason,
      diagnosticLog: this.diagnosticLog,
      failed: [...this.failed.entries()].map(([key, v]) => ({
        key, reason: v.reason,
        retryInMs: Math.max(0, v.until - Date.now()),
      })),
    };
  }

  healthyLayerIds() {
    const ids = new Set();
    for (const inst of this.instances.values()) {
      if (inst.healthy && !inst.dead) ids.add(inst.layerId);
    }
    return ids;
  }
  pendingLayerIds() {
    const ids = new Set();
    for (const inst of this.instances.values()) {
      if (!inst.healthy && !inst.dead) ids.add(inst.layerId);
    }
    return ids;
  }

  onHealth(inst) {
    if (inst && inst.healthy) {
      this.fallbackReason = '';
      this.lastError = '';
    }
    try { this.onStatus(this.status()); } catch (_e) { /* 忽略 */ }
    try { this.onHealthCb(inst); } catch (_e) { /* 忽略 */ }
  }

  onInstanceFailed(inst, reason) {
    this.lastError = reason;
    this.fallbackReason = reason;
    const src = inst.currentSrc || '';
    this.failed.set(inst.layerId + '|' + src, {
      until: Date.now() + 30000, reason,
    });
    if (this.instances.get(inst.layerId) === inst) {
      this.instances.delete(inst.layerId);
    }
    this._lastSig = ''; // 下次 sync 重新发 pending/healthy 集合
    try { this.onStatus(this.status()); } catch (_e) { /* 忽略 */ }
    try { this.onHealthCb(inst); } catch (_e) { /* 忽略 */ }
  }

  /** 4 秒未确认真帧 / 接管后帧流断 -> 回退，旧芯一直在播不黑。
      暂停/黑场/终局定格时冻结计时：暂停多久都不算帧流中断，
      恢复播放后从暂停前剩余时间继续算，不一恢复就误杀。 */
  watchdog() {
    if (this.watchdogRunning) return;
    this.watchdogRunning = true;
    try {
      const now = Date.now();
      for (const inst of [...this.instances.values()]) {
        const delta = inst.lastWatchdogAt
          ? Math.max(0, now - inst.lastWatchdogAt) : 0;
        inst.lastWatchdogAt = now;
        if (inst.dead || !inst.currentSrc) continue;
        const playing = !!(inst.placement && inst.placement.playing &&
          !(inst.state && (inst.state.transportPaused || inst.state.blackout)));
        if (!playing || inst.endedFinal) {
          if (inst.loadStartedAt) inst.loadStartedAt += delta;
          if (inst.lastDrawnAt) inst.lastDrawnAt += delta;
          if (inst.lastOutputDrawnAt) inst.lastOutputDrawnAt += delta;
          continue;
        }
        if (!inst.healthy && inst.loadStartedAt &&
            now - inst.loadStartedAt > 4000) {
          inst.fail('原生芯4秒未确认真画面（帧发出 ' + inst.framesSent +
            '、画出回执 ' + inst.framesDrawn + '），已回退 mpv/原芯');
        } else if (inst.healthy && inst.lastDrawnAt &&
                   now - inst.lastDrawnAt > 4000) {
          inst.fail('原生芯帧流中断4秒，已回退 mpv/原芯');
        }
      }
    } finally {
      this.watchdogRunning = false;
    }
  }

  calibrateAll() {
    if (this.calibrating) return;
    this.calibrating = true;
    try {
    for (const inst of [...this.instances.values()]) {
      if (inst.dead || !inst.placement || !inst.state) continue;
      if (inst.checkDurationEnd()) continue;
      if (inst.endedFinal || !inst.placement.playing ||
          inst.state.transportPaused ||
          inst.state.blackout || !inst.state.sync || !inst.state.sync.playing) {
        inst.setProp('speed', 1);
        if (inst.endedFinal) inst.setProp('pause', true);
        const p0 = Number(inst.getProp('time-pos'));
        const d0 = Number(inst.getProp('duration'));
        if (Number.isFinite(p0) && d0 > 0) this.onFrameInfo({
          layerId: inst.layerId, timePos: p0, duration: d0,
          healthy: inst.healthy, at: Date.now() });
        continue;
      }
      const pos = Number(inst.getProp('time-pos'));
      const dur = Number(inst.getProp('duration'));
      if (!Number.isFinite(pos) || !(dur > 0)) continue;
      inst.timePos = pos;
      inst.duration = dur;
      const expected = inst.expectedTime(dur);
      if (expected == null) continue;
      const layer = inst.playLayer();
      const loop = layer.playMode === 'loop' || layer.playMode === 'times' ||
        layer.playMode === 'duration' || !!inst.placement.loop;
      const range = this.logic && this.logic.trimRange
        ? this.logic.trimRange(layer, dur) : { start: 0, end: dur };
      const span = range.end === Infinity ? dur : range.end - range.start;
      const fix = this.logic.driftCorrection(
        pos, expected, loop && span > 0 ? span : dur, loop);
      if (fix.action === 'seek') {
        inst.command('seek', Math.max(0, fix.target), 'absolute', 'exact');
        inst.setProp('speed', 1);
      } else {
        inst.setProp('speed', fix.rate);
      }
      this.onFrameInfo({
        layerId: inst.layerId, timePos: pos, duration: dur,
        healthy: inst.healthy, at: Date.now(),
      });
    }
    } finally {
      this.calibrating = false;
    }
  }

  /**
   * addon 渲染线程交来一帧共享纹理：导入并发给全部目标窗口。
   * 槽位释放只发生一次：全部发送落定、或 1 秒超时（某窗口
   * 挂死 promise 永不落定也不能把三缓冲槽位全占死）。
   * 乱序/重复 frameSeq 直接丢弃并释放槽位。
   */
  async onNativeFrame(inst, frame) {
    if (!frame || !frame.handle) {
      this.releaseSlot(inst, frame);
      return;
    }
    let released = false;
    let slotTimer = null;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      if (slotTimer) clearTimeout(slotTimer);
      this.releaseSlot(inst, frame);
    };
    if (inst.dead) { releaseOnce(); return; }
    const seq = Number(frame.frameSeq);
    if (Number.isFinite(seq) && seq > 0) {
      if (seq <= inst.lastSentSeq) { releaseOnce(); return; }
      inst.lastSentSeq = seq;
    }
    inst.lastFrameAt = Date.now();
    inst.framesSent += 1;
    let targets = [];
    try {
      targets = this.getTargets().filter((w) => w && !w.isDestroyed());
    } catch (_e) { targets = []; }
    if (!targets.length) { releaseOnce(); return; }
    slotTimer = setTimeout(() => {
      this.diag('[' + inst.layerId + '] 共享纹理槽位超时释放 seq=' +
        frame.frameSeq + '（有窗口发送未落定）');
      releaseOnce();
    }, 1000);
    if (slotTimer.unref) slotTimer.unref();
    let settled = 0;
    const done = () => {
      settled += 1;
      if (settled >= targets.length) releaseOnce();
    };
    for (const win of targets) {
      let imported = null;
      try {
        imported = this.sharedTexture.importSharedTexture({
          textureInfo: {
            pixelFormat: 'bgra',
            codedSize: { width: frame.width, height: frame.height },
            timestamp: frame.timestampUs || 0,
            handle: frame.handle,
          },
        });
        const sent = this.sharedTexture.sendSharedTexture({
          frame: win.webContents.mainFrame,
          importedSharedTexture: imported,
        }, {
          layerId: inst.layerId,
          frameSeq: frame.frameSeq,
          width: frame.width,
          height: frame.height,
        });
        Promise.resolve(sent).then(() => {
          try { imported.release(); } catch (_e) { /* 忽略 */ }
          done();
        }).catch((e) => {
          try { imported.release(); } catch (_e) { /* 忽略 */ }
          this.diag('[' + inst.layerId + '] sendSharedTexture 失败：' +
            ((e && e.message) || e));
          done();
        });
      } catch (e) {
        if (imported) { try { imported.release(); } catch (_e) { /* 忽略 */ } }
        this.diag('[' + inst.layerId + '] importSharedTexture 失败：' +
          ((e && e.message) || e));
        done();
      }
    }
  }

  releaseSlot(inst, frame) {
    if (!frame) return;
    try {
      this.addon.releaseFrame(inst.playerId, frame.slotId, frame.generation);
    } catch (_e) { /* 忽略 */ }
  }

  noteDrawn(layerId, frameSeq, fromOutput) {
    const inst = this.instances.get(layerId);
    return inst ? inst.noteDrawn(frameSeq, fromOutput) : false;
  }

  /**
   * 按节目状态同步。placements: layerId -> placement（主进程按
   * 输出落位算好渲染尺寸/声音）。非原生/关闭输出时全部停。
   */
  sync(state, placements) {
    // 重入保护：健康/失败回调经主进程立刻再 sync 时只排队最新
    // 一份，当前轮结束后再跑，不交叉建/删实例。
    if (this.syncing) {
      this.pendingSync = { state, placements };
      return this.status();
    }
    this.syncing = true;
    try {
      return this.syncInner(state, placements);
    } finally {
      this.syncing = false;
      if (this.pendingSync) {
        const next = this.pendingSync;
        this.pendingSync = null;
        this.sync(next.state, next.placements);
      }
    }
  }
  syncInner(state, placements) {
    const want = new Map();
    if (this.available && state && state.playbackCore === 'native' &&
        !state.blackout) {
      for (const [layerId, p] of (placements || new Map()).entries()) want.set(layerId, p);
    }
    for (const [layerId, inst] of [...this.instances.entries()]) {
      if (!want.has(layerId) || inst.dead) {
        inst.destroy();
        this.instances.delete(layerId);
      }
    }
    for (const [layerId, placement] of want.entries()) {
      let inst = this.instances.get(layerId);
      if (!inst) {
        const failed = this.failed.get(layerId + '|' + placement.filePath);
        if (failed && Date.now() < failed.until) continue; // 冷却期走 mpv/原芯
        try {
          inst = new NativeInstance({
            core: this, layerId, addon: this.addon, libPath: this.libFile,
            width: Math.max(16, Math.min(3840,
              Math.round(placement.renderWidth || 1280))),
            height: Math.max(16, Math.min(2160,
              Math.round(placement.renderHeight || 720))),
          });
          this.instances.set(layerId, inst);
        } catch (e) {
          const reason = '原生芯启动失败：' + ((e && e.message) || e) +
            '，已回退 mpv/原芯';
          this.lastError = reason;
          this.fallbackReason = reason;
          this.failed.set(layerId + '|' + placement.filePath, {
            until: Date.now() + 30000, reason,
          });
          this.diag('[' + layerId + '] FALLBACK ' + reason);
          try { this.onStatus(this.status()); } catch (_e) { /* 忽略 */ }
          try { this.onHealthCb(null); } catch (_e) { /* 忽略 */ }
          continue;
        }
      }
      inst.sync(placement, state);
    }
    // pending 集合变化必须通知控制端先把藏着画的 canvas 建好，
    // 否则帧没地方画、永远等不到真帧回执（旧芯仍在播不黑）
    const sig = [...this.healthyLayerIds()].sort().join(',') + '|' +
      [...this.pendingLayerIds()].sort().join(',');
    if (sig !== this._lastSig) {
      this._lastSig = sig;
      try { this.onStatus(this.status()); } catch (_e) { /* 忽略 */ }
    }
    return this.status();
  }

  stopAll() {
    this.pendingSync = null;
    this._lastSig = '';
    for (const inst of this.instances.values()) inst.destroy();
    this.instances.clear();
  }
}

module.exports = { NativeCore, NativeInstance, addonPath, libmpvPath, rotateLogFile };
