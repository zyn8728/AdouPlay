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
      if (ev.reason === 'eof') this.core.onLayerEnded(this.layerId);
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

  expectedTime(duration) {
    if (!this.core.logic || !this.state || !this.placement) return null;
    return this.core.logic.expectedSyncTime(
      this.state.sync, this.placement.syncLayer || this.placement,
      duration, Date.now());
  }

  sync(placement, state) {
    if (this.dead) return;
    this.placement = placement;
    this.state = state;
    const filePath = placement.filePath;
    if (filePath && filePath !== this.currentSrc) {
      this.setHealthy(false); // 新源真帧确认前旧芯先播，不黑
      this.currentSrc = filePath;
      this.loadStartedAt = Date.now();
      this.lastFrameAt = 0;
      this.lastDrawnAt = 0;
      this.timePos = null;
      this.core.diag('[' + this.layerId + '] loadfile ' + filePath);
      this.command('loadfile', filePath, 'replace');
      const exp0 = this.expectedTime(this.duration || 0);
      const startAt = exp0 != null ? exp0 : (placement.trimIn || 0);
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
    this.setProp('pause', !placement.playing);
    // 未接管前原生芯静音，声音由旧芯出；接管后才交声音，避免双声
    this.setProp('mute', !this.healthy || !!placement.muted);
    this.setProp('volume', placement.volume);
    this.setProp('loop-file', placement.loop ? 'inf' : 'no');
    // 时间裁剪出点：到点 eof 走同一套播完动作（循环由 loop-file）
    this.setProp('end', placement.trimOut > 0 ? placement.trimOut : 'none');
    this.setProp('keepaspect', placement.fit !== 'fill');
    this.setProp('panscan', placement.fit === 'cover' ? 1 : 0);
    const seek = state && state.seek;
    if (seek && seek.counter !== this.lastSeekCounter) {
      this.lastSeekCounter = seek.counter;
      if (!seek.layerId || seek.layerId === this.layerId) {
        this.command('seek', Math.max(0, Number(seek.time) || 0),
          'absolute', 'exact');
      }
    }
    if (state && state.takeCounter !== this.lastTakeCounter) {
      const first = this.lastTakeCounter === undefined;
      this.lastTakeCounter = state.takeCounter;
      if (!first && filePath) {
        const exp1 = this.expectedTime(this.duration || 0);
        this.command('seek', exp1 != null ? exp1 : (placement.trimIn || 0),
          'absolute', 'exact');
        this.setProp('speed', 1);
      }
    }
  }

  setHealthy(v) {
    const next = !!v && !this.dead;
    if (this.healthy === next) return;
    this.healthy = next;
    if (next) {
      this.core.diag('[' + this.layerId + '] HEALTHY 真帧已画出，接管' +
        ' hwdec=' + (this.hwdec || '?') + ' frames=' + this.framesDrawn);
      // 接管才交声音
      if (this.placement) this.setProp('mute', !!this.placement.muted);
    }
    this.core.onHealth(this);
  }

  /** renderer 真正画出这一帧的回执：这才算出画面 */
  noteDrawn(frameSeq, fromOutput) {
    if (this.dead) return;
    this.framesDrawn += 1;
    if (fromOutput) { this.outputFramesDrawn = (this.outputFramesDrawn || 0) + 1; this.lastOutputDrawnAt = Date.now(); }
    // 清单162 OBS抓显示器黑：画布画出不算接管，必须输出窗口
    // 真画出才 healthy；无输出窗口时主进程传 fromOutput=true 兜底
    if (fromOutput) { this.lastDrawnAt = Date.now(); if (!this.healthy) this.setHealthy(true); }
  }

  fail(reason) {
    if (this.dead) return;
    this.failedReason = reason || '原生芯未出画面';
    this.core.diag('[' + this.layerId + '] FALLBACK ' + this.failedReason +
      '（旧芯继续出画面，不黑）');
    const was = this.healthy;
    this.healthy = false;
    this.dead = true;
    try { this.addon.destroy(this.playerId); } catch (_e) { /* 忽略 */ }
    this.core.onInstanceFailed(this, this.failedReason);
    if (was) this.core.onHealth(this);
  }

  destroy() {
    if (this.dead) return;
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
    this.watchTimer = setInterval(() => this.watchdog(), 500);
    if (this.watchTimer.unref) this.watchTimer.unref();
    this.calibrateTimer = setInterval(() => this.calibrateAll(), 250);
    if (this.calibrateTimer.unref) this.calibrateTimer.unref();
  }

  diag(line) {
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      try {
        const st = fs.statSync(this.diagnosticLog);
        if (st.size > 2 * 1024 * 1024) {
          const tail = fs.readFileSync(this.diagnosticLog, 'utf8').slice(-512 * 1024);
          fs.writeFileSync(this.diagnosticLog, tail);
        }
      } catch (_e) { /* 首次无文件 */ }
      fs.appendFileSync(this.diagnosticLog,
        new Date().toISOString() + ' ' + line + '\n');
    } catch (_e) { /* 日志失败不拖垮播放 */ }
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
    this.onStatus(this.status());
    this.onHealthCb(inst);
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
    this.onStatus(this.status());
    this.onHealthCb(inst);
  }

  /** 4 秒未确认真帧 / 接管后帧流断 -> 回退，旧芯一直在播不黑 */
  watchdog() {
    const now = Date.now();
    for (const inst of [...this.instances.values()]) {
      if (inst.dead || !inst.currentSrc) continue;
      const playing = !!(inst.placement && inst.placement.playing);
      if (!inst.healthy && inst.loadStartedAt &&
          now - inst.loadStartedAt > 4000) {
        inst.fail('原生芯4秒未确认真画面（帧发出 ' + inst.framesSent +
          '、画出回执 ' + inst.framesDrawn + '），已回退 mpv/原芯');
      } else if (inst.healthy && playing && inst.lastDrawnAt &&
                 now - inst.lastDrawnAt > 4000) {
        inst.fail('原生芯帧流中断4秒，已回退 mpv/原芯');
      }
    }
  }

  calibrateAll() {
    for (const inst of this.instances.values()) {
      if (inst.dead || !inst.placement || !inst.state) continue;
      if (!inst.placement.playing || inst.state.transportPaused ||
          inst.state.blackout || !inst.state.sync || !inst.state.sync.playing) {
        inst.setProp('speed', 1);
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
      const loop = !!(inst.placement.syncLayer &&
        inst.placement.syncLayer.endAction &&
        inst.placement.syncLayer.endAction.type === 'loop');
      const fix = this.logic.driftCorrection(pos, expected, dur, loop);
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
  }

  /**
   * addon 渲染线程交来一帧共享纹理：导入并发给全部目标窗口
   * （控制端画布/回显 + 各输出）。任一 renderer 画出回执才算
   * 真画面。全部发送落定后才释放三缓冲槽位。
   */
  async onNativeFrame(inst, frame) {
    if (inst.dead || !frame || !frame.handle) {
      this.releaseSlot(inst, frame);
      return;
    }
    inst.lastFrameAt = Date.now();
    inst.framesSent += 1;
    const targets = this.getTargets().filter((w) => w && !w.isDestroyed());
    if (!targets.length) {
      this.releaseSlot(inst, frame);
      return;
    }
    let settled = 0;
    const done = () => {
      settled += 1;
      if (settled >= targets.length) this.releaseSlot(inst, frame);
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
    if (inst) inst.noteDrawn(frameSeq, fromOutput);
  }

  /**
   * 按节目状态同步。placements: layerId -> placement（主进程按
   * 输出落位算好渲染尺寸/声音）。非原生/关闭输出时全部停。
   */
  sync(state, placements) {
    const want = new Map();
    if (this.available && state && state.playbackCore === 'native' &&
        !state.blackout) {
      for (const [layerId, p] of placements.entries()) want.set(layerId, p);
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
          this.onStatus(this.status());
          this.onHealthCb(null);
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
      this.onStatus(this.status());
    }
    return this.status();
  }

  stopAll() {
    for (const inst of this.instances.values()) inst.destroy();
    this.instances.clear();
  }
}

module.exports = { NativeCore, addonPath, libmpvPath };
