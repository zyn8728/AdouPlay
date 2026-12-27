'use strict';
/**
 * AdouPlay mpv 播放芯原型（v0.15.0，清单121 后续）。
 *
 * 路线：预编译 mpv.exe 独立进程（sidecar）+ JSON IPC 命名管道，
 * 每视频图层一个进程、--wid 嵌入一个定位好的子窗口，硬解直出
 * 到显示器，不经 Chromium 合成。免编译、Linux 交叉打包可带。
 *
 * 为什么不用 libmpv+koffi：LGPL libmpv-2.dll 已验证可下载
 * （zhongfly LGPL 构建，28.4MB 压缩/62MB DLL），但 FFI 绑定包
 * 在本环境触发执行风险检查，未经确认不装入工程；sidecar 是
 * 任务允许的等价原型路线，且进程隔离，mpv 崩了不拖垮主程序。
 * 代价：mpv.exe 是 GPL 构建——独立进程、未修改、随包附 GPL
 * 许可证与源码获取说明（vendor/mpv/LICENSES.md），与 AdouPlay
 * 本体是聚合分发；正式版若改 libmpv LGPL+D3D11 纹理合成，
 * 可去掉 GPL 进程并支持裁剪/旋转/半透明/转场淡变。
 *
 * 原型边界（与 logic.mpvLayerEligible 一致）：只接管输出窗口
 * 视频图层；旋转/裁剪/半透明/播放列表仍原芯；清单125 起
 * 画布/回显预览共用 mpv 这一份解码的抓帧小图（screenshot-
 * to-file 低频，预览不再原芯重复解码）；转场淡变不作用于
 * mpv 子窗口（直切）；图层超出
 * 切片时子窗口按整框落位，靠显示器边缘裁剪，跨屏溢出部分
 * 可能压到邻屏（原型已知限制，正式版按切片裁剪）。
 */
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');

let pipeCounter = 0;

/** 清单130 mpv 启动档位：失败冷却后换档重试（原芯先播不黑）。
    0 默认 vo+自动硬解；1 D3D11 拷贝硬解；2 OpenGL+软解兜底。 */
const MPV_PROFILES = [
  { name: '默认vo/自动硬解', args: ['--hwdec=auto-safe'] },
  { name: 'gpu-next/D3D11拷贝硬解', args: [
    '--vo=gpu-next', '--gpu-api=d3d11', '--hwdec=d3d11va-copy'] },
  { name: 'gpu/OpenGL/软解', args: [
    '--vo=gpu', '--gpu-api=opengl', '--hwdec=no'] },
];
function mpvArgs(opts) {
  const profile = MPV_PROFILES[
    Math.min(MPV_PROFILES.length - 1, Math.max(0, opts.profile || 0))];
  return [
    '--wid=' + opts.wid,
    '--input-ipc-server=' + opts.pipeName,
    '--no-config',
    '--idle=yes',
    '--force-window=yes',
    '--keep-open=yes',
    // 清单130 不再 --really-quiet 吞错误：日志文件+stderr 全留，
    // 黑屏能查到 vo/hwdec 到底卡在哪。
    '--msg-level=all=info',
    ...(opts.logFile ? ['--log-file=' + opts.logFile] : []),
    ...profile.args,
    '--osc=no',
    '--osd-level=0',
    '--input-default-bindings=no',
    '--input-vo-keyboard=no',
    '--cursor-autohide=no',
    '--video-sync=display-resample',
    '--screenshot-format=jpg',
    '--screenshot-jpeg-quality=70',
    // v0.20.3 输出音柱：astats 只分析不改声音，电平走 IPC
    '--af=@adou-meter:astats=metadata=1:reset=1',
  ];
}

/** mpv.exe 路径：打包后 resources/mpv，开发时 vendor/mpv */
function mpvExePath(app) {
  const candidates = [];
  if (app && app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'mpv', 'mpv.exe'));
  }
  candidates.push(path.join(__dirname, 'vendor', 'mpv', 'mpv.exe'));
  candidates.push(path.join(__dirname, '..', 'vendor', 'mpv', 'mpv.exe'));
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (_e) { /* 继续 */ }
  }
  return candidates[0];
}

function hwndOf(win) {
  try {
    const buf = win.getNativeWindowHandle();
    // Windows HWND 是指针大小整数；mpv --wid 收十进制
    return (buf.length >= 8 ? buf.readBigUInt64LE(0)
      : BigInt(buf.readUInt32LE(0))).toString();
  } catch (_e) { return ''; }
}

const LOG_MAX_BYTES = 2 * 1024 * 1024;
/** 日志轮转：超限改名 .1（只留一份），不读全文截尾卡主线程 */
function rotateLogFile(file) {
  try {
    const st = fs.statSync(file);
    if (st.size <= LOG_MAX_BYTES) return st.size;
    try { fs.unlinkSync(file + '.1'); } catch (_e) { /* 无旧轮转 */ }
    fs.renameSync(file, file + '.1');
    return 0;
  } catch (_e) { return 0; }
}

class MpvInstance {
  constructor(opts) {
    this.key = opts.key;
    this.layerId = opts.layerId;
    this.onEnded = opts.onEnded || (() => {});
    this.onError = opts.onError || (() => {});
    this.onHealth = opts.onHealth || (() => {});
    this.onDiagnostic = opts.onDiagnostic || (() => {});
    this.profile = opts.profile || 0;
    this.previewDir = opts.previewDir || '';
    this.healthTimeoutMs = opts.healthTimeoutMs > 0
      ? opts.healthTimeoutMs : 4000;
    this.fileLoaded = false;
    this.loadStartedAt = 0;
    this.healthTimer = null;
    this.confirming = false;
    this.failedReason = '';
    this.stderrTail = '';
    this.healthy = false; // 清单130 真出帧确认才接管，未确认原芯先播不黑
    this.connected = false;
    this.childWindow = opts.childWindow;
    this.pipeName = '\\\\.\\pipe\\adouplay-mpv-' + process.pid +
      '-' + (++pipeCounter);
    this.socket = null;
    this.buffer = '';
    this.queue = [];
    this.dead = false;
    this.currentSrc = '';
    this.lastSeekCounter = -1;
    this.logic = opts.logic || null;
    this.placement = null;
    this.state = null;
    this.requestSeq = 0;
    this.pending = new Map(); // request_id -> resolve
    this.lastDrift = null;
    this.durationKnown = 0;
    this.lastTimePos = null;
    this.loadGen = 0; // 换源代次：旧源的健康确认/抓帧回执作废
    this.playCount = 0; // times 模式已播完次数
    this.playElapsedBase = 0; // duration 模式累计播放秒（暂停不计）
    this.playStartedAt = 0;
    this.endedFinal = false; // times/duration/once 已终局，校准不再拉回
    this.lastEofAt = 0;
    this.playSignature = '';
    this.connectGen = 0;
    this.reconnects = 0;
    this.destroyed = false;
    this.calibrating = false;
    this.stdoutWindowAt = 0;
    this.stdoutWindowCount = 0;
    this.stdoutDropped = 0;
    // 清单125 共享预览帧：抓帧脏标记/节流/双文件乒乓（防读半截）
    this.previewDirty = true;
    this.capturing = false;
    this.captureSlot = 0;
    this.lastCaptureAt = 0;
    this.previewFiles = [];
    const wid = hwndOf(opts.childWindow);
    this.logFile = opts.logDir
      ? path.join(opts.logDir, 'mpv-' +
          String(this.key).replace(/[^a-zA-Z0-9_-]/g, '_') + '.log')
      : '';
    if (this.logFile) {
      try { fs.mkdirSync(path.dirname(this.logFile), { recursive: true }); }
      catch (_e) { /* 日志目录建不了不拖垮播放 */ }
      rotateLogFile(this.logFile); // mpv --log-file 跨会话追加，必须轮转
    }
    const args = mpvArgs({ wid, pipeName: this.pipeName,
      profile: this.profile, logFile: this.logFile });
    this.diag('spawn exe=' + opts.exePath + ' wid=' + wid +
      ' profile=' + this.profile + '(' +
      MPV_PROFILES[this.profile].name + ') args=' + args.join(' '));
    this.proc = spawn(opts.exePath, args,
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + text).slice(-4000);
      // mpv 狂刷日志时节流：每秒最多记 200 行，丢弃数汇总一行，
      // 不让同步写日志卡死主进程（画面优先于诊断完整性）。
      const now = Date.now();
      if (now - this.stdoutWindowAt >= 1000) {
        if (this.stdoutDropped > 0) {
          this.diag('mpv 日志节流：丢弃 ' + this.stdoutDropped + ' 行');
          this.stdoutDropped = 0;
        }
        this.stdoutWindowAt = now;
        this.stdoutWindowCount = 0;
      }
      for (const line of text.split(/\r?\n/).filter(Boolean)) {
        if (++this.stdoutWindowCount > 200) { this.stdoutDropped += 1; continue; }
        this.diag('mpv: ' + line);
      }
    };
    if (this.proc.stdout) this.proc.stdout.on('data', onData);
    if (this.proc.stderr) this.proc.stderr.on('data', onData);
    this.proc.on('error', (e) => {
      this.diag('spawn error: ' + ((e && e.message) || e));
      this.fail('mpv 启动失败：' + ((e && e.message) || e));
    });
    this.proc.on('exit', (code, signal) => {
      this.diag('exit code=' + code + ' signal=' + signal +
        ' healthy=' + this.healthy);
      if (!this.dead) {
        this.fail('mpv 进程已退出（code=' + code + '）' +
          (this.stderrTail ? '，见诊断日志' : ''));
      }
    });
    this.connect(0);
  }

  setHealthy(v) {
    const next = !!v && !this.dead;
    if (this.healthy === next) return;
    this.healthy = next;
    try {
      if (this.childWindow && !this.childWindow.isDestroyed()) {
        if (next) { this.childWindow.showInactive(); this.childWindow.moveTop(); }
        else this.childWindow.hide();
      }
    } catch (_e) { /* 忽略 */ }
    this.onHealth(this);
  }

  diag(line) {
    try { this.onDiagnostic(this, line); } catch (_e) { /* 忽略 */ }
  }

  /** 当前图层完整播放设置：落位 syncLayer 缺 playTimes/
      playDurationSec/trimOut，从节目状态图层补齐（times/duration）。 */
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
  /** 终局（once/times 播满/duration 到时）：定格并只通知一次，
      多切片重复 EOF 由 MpvCore 按 take/seek 代次去重。 */
  finishFinal(action) {
    if (this.dead || this.endedFinal) return;
    this.endedFinal = true;
    this.notePlaying(false);
    this.setProp('pause', true);
    if (action === 'hide' || action === 'black') {
      // 原芯仍被健康门控藏着，藏子窗即图层消失/露底，不黑盖邻层
      try {
        if (this.childWindow && !this.childWindow.isDestroyed()) {
          this.childWindow.hide();
        }
      } catch (_e) { /* 忽略 */ }
    }
    try {
      this.onEnded(this.layerId, {
        src: this.currentSrc,
        takeCounter: this.state && this.state.takeCounter,
        seekCounter: this.state && this.state.seek &&
          this.state.seek.counter,
        playCount: this.playCount,
      });
    } catch (_e) { /* 回调异常不拖垮播放 */ }
  }
  /** EOF：times 未播满/duration 未到时重播本段，到了走播完动作。
      旧实现一律 onEnded，times/duration 在 mpv 芯下只播一遍。 */
  handleEof() {
    if (this.dead || this.endedFinal || !this.fileLoaded) return;
    const now = Date.now();
    if (now - this.lastEofAt < 250) return; // 同一次 EOF 重复事件去重
    this.lastEofAt = now;
    this.playCount += 1;
    const layer = this.playLayer();
    const decide = this.logic && this.logic.playEndDecision
      ? this.logic.playEndDecision : null;
    const action = decide ? decide(layer, {
      playCount: this.playCount,
      elapsedSec: this.elapsedPlaySec(),
    }) : 'freeze';
    if (action === 'loop') {
      const startAt = Math.max(0, Number(layer.trimIn) || 0);
      this.command(['seek', startAt, 'absolute', 'exact']);
      this.setProp('pause', !(this.placement && this.placement.playing));
      this.previewDirty = true;
      return;
    }
    this.finishFinal(action);
  }
  /** duration 到时（视频比指定时长长时不等 EOF） */
  checkDurationEnd() {
    if (this.dead || this.endedFinal || !this.placement ||
        !this.placement.playing) return false;
    const layer = this.playLayer();
    if (layer.playMode !== 'duration' ||
        !(Number(layer.playDurationSec) > 0)) return false;
    if (this.elapsedPlaySec() < Number(layer.playDurationSec)) return false;
    this.playCount += 1;
    const decide = this.logic && this.logic.playEndDecision
      ? this.logic.playEndDecision : null;
    const action = decide ? decide(layer, {
      playCount: this.playCount,
      elapsedSec: this.elapsedPlaySec(),
    }) : 'freeze';
    if (action === 'loop') return false;
    this.finishFinal(action);
    return true;
  }

  resolveAllPending() {
    for (const entry of this.pending.values()) {
      if (entry && typeof entry === 'object') {
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.resolve) entry.resolve(null);
      } else if (typeof entry === 'function') entry(null);
    }
    this.pending.clear();
    this.queue = [];
  }
  /** 优雅退出：先直写 quit 再关管道，宽限后强杀。
      旧 destroy 先置 dead 再 command(['quit'])，quit 永不发出。 */
  quitProc() {
    const sock = this.socket;
    this.socket = null;
    this.connected = false;
    if (sock) {
      try { sock.write(JSON.stringify({ command: ['quit'] }) + '\n'); }
      catch (_e) { /* 管道已断 */ }
      try { sock.end(); } catch (_e) { /* 忽略 */ }
      const killSock = setTimeout(() => {
        try { sock.destroy(); } catch (_e) { /* 忽略 */ }
      }, 300);
      if (killSock.unref) killSock.unref();
    }
    const proc = this.proc;
    if (proc && proc.exitCode == null && !proc.killed) {
      const killTimer = setTimeout(() => {
        try { if (proc.exitCode == null) proc.kill(); } catch (_e) { /* 忽略 */ }
      }, 400);
      if (killTimer.unref) killTimer.unref();
    }
  }

  /** 清单130 失败回退：藏子窗口、退进程、报原因，输出原芯出画面 */
  fail(reason) {
    if (this.dead) return;
    this.failedReason = reason || 'mpv 未出画面';
    this.diag('FALLBACK ' + this.failedReason);
    this.dead = true;
    this.loadGen += 1;
    if (this.healthTimer) { clearInterval(this.healthTimer); this.healthTimer = null; }
    const was = this.healthy;
    this.healthy = false;
    try {
      if (this.childWindow && !this.childWindow.isDestroyed()) {
        this.childWindow.hide();
      }
    } catch (_e) { /* 忽略 */ }
    this.resolveAllPending(); // 等回执的健康/抓帧/校准立刻醒，不挂到超时
    this.quitProc();
    try { this.onError(new Error(this.failedReason)); } catch (_e) { /* 忽略 */ }
    try { this.onHealth(this); } catch (_e) { /* 忽略 */ }
    return was;
  }

  /** 清单130 出画面确认轮询：vo+视频参数+播放时间+抓帧全过才健康 */
  startHealthCheck() {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.loadStartedAt = Date.now();
    this.fileLoaded = false;
    this.healthTimer = setInterval(() => {
      // 暂停时冻结健康超时：暂停定格没新帧不算起不来，
      // 恢复播放后继续确认（仍可凭定格帧确认健康）。
      if (this.placement && !this.placement.playing && this.loadStartedAt) {
        this.loadStartedAt += 300;
      }
      this.confirmHealth().catch(() => {});
    }, 300);
    if (this.healthTimer.unref) this.healthTimer.unref();
  }

  async confirmHealth() {
    if (this.dead || this.healthy || this.confirming) return;
    const gen = this.loadGen;
    this.confirming = true;
    try {
      let vo = null; let params = null; let pos = null; let shot = false;
      if (this.socket && this.fileLoaded) {
        [vo, params, pos] = await Promise.all([
          this.getProp('current-vo'),
          this.getProp('video-out-params'),
          this.getProp('playback-time'),
        ]);
        if (this.dead || gen !== this.loadGen) return; // 已换源/失败，旧结论作废
        if (vo && params && params.w > 0 && pos != null &&
            this.previewDir) {
          const frame = await this.capturePreview(this.previewDir);
          shot = !!frame;
          if (frame) this.diag('confirm frame ok vo=' + vo +
            ' ' + params.w + 'x' + params.h + ' t=' + pos);
        }
      }
      if (this.dead || gen !== this.loadGen || this.healthy) return;
      const decide = this.logic && this.logic.mpvHealthDecision
        ? this.logic.mpvHealthDecision : null;
      const d = decide ? decide({
        ipcConnected: !!this.socket, fileLoaded: this.fileLoaded,
        vo, videoWidth: params && params.w,
        videoHeight: params && params.h, playbackTime: pos,
        screenshotOk: shot,
        elapsedMs: Date.now() - this.loadStartedAt,
        timeoutMs: this.healthTimeoutMs,
      }) : { state: 'pending', reason: '' };
      if (d.state === 'healthy') {
        if (this.healthTimer) {
          clearInterval(this.healthTimer); this.healthTimer = null;
        }
        this.diag('HEALTHY vo=' + vo + ' profile=' + this.profile);
        this.setHealthy(true); // 健康后才 show 子窗，之前原芯画面不被黑盖
      } else if (d.state === 'fallback') {
        this.fail(d.reason + '（' +
          Math.round(this.healthTimeoutMs / 1000) +
          '秒未出画面，已回原芯）');
      }
    } finally {
      this.confirming = false;
    }
  }

  connect(attempt) {
    if (this.dead) return;
    if (attempt > 50 || this.reconnects > 50) {
      this.fail('mpv IPC 未连上（进程没起来，已回原芯）');
      return;
    }
    const gen = ++this.connectGen;
    const sock = net.connect(this.pipeName);
    let retryScheduled = false;
    const retry = () => {
      // error 后通常紧跟 close，只排一次重连；旧 socket 的事件
      // 不能把新连接顶掉或再拉一条重复连接。
      if (retryScheduled || this.dead || gen !== this.connectGen) return;
      retryScheduled = true;
      if (this.socket === sock) { this.socket = null; this.connected = false; }
      this.reconnects += 1;
      setTimeout(() => this.connect(attempt + 1), 100);
    };
    sock.on('connect', () => {
      if (this.dead || gen !== this.connectGen) {
        try { sock.destroy(); } catch (_e) { /* 忽略 */ }
        return;
      }
      this.connected = true;
      this.diag('ipc connected attempt=' + attempt);
      this.socket = sock;
      const pending = this.queue.splice(0);
      for (const line of pending) {
        try { sock.write(line); } catch (_e) { /* 管道已断，靠重连/回退 */ }
      }
    });
    sock.on('data', (chunk) => {
      if (this.socket && this.socket !== sock) return; // 旧连接残数据
      this.buffer += chunk.toString('utf8');
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.request_id != null && this.pending.has(msg.request_id)) {
            const entry = this.pending.get(msg.request_id);
            this.pending.delete(msg.request_id);
            const resolve = typeof entry === 'function'
              ? entry : entry.resolve;
            if (entry && entry.timer) clearTimeout(entry.timer);
            resolve(msg.error === 'success'
              ? (msg.data === undefined ? true : msg.data) : null);
          }
          if (msg.event === 'start-file') {
            this.fileLoaded = false;
          }
          if (msg.event === 'file-loaded') {
            // file-loaded 不等于出画面：子窗继续藏着（原芯在播），
            // video-reload 重建 swapchain，健康确认后才 show。
            this.fileLoaded = true;
            this.reconnects = 0;
            this.diag('file-loaded，确认出帧后才显示子窗口');
            try {
              if (!this.healthy && this.childWindow &&
                  !this.childWindow.isDestroyed()) {
                this.childWindow.hide();
              }
            } catch (_e) { /* 忽略 */ }
            this.command(['video-reload']);
          }
          if (msg.event === 'end-file' && msg.reason === 'error') {
            this.fail('mpv 文件播放失败（已回原芯）');
          }
          if (msg.event === 'end-file' && msg.reason === 'eof') {
            this.handleEof();
          }
        } catch (_e) { /* 非 JSON 行忽略 */ }
      }
    });
    sock.on('error', retry);
    sock.on('close', retry);
  }

  command(args) {
    if (this.dead) return;
    const line = JSON.stringify({ command: args }) + '\n';
    if (this.socket && this.connected) {
      try { this.socket.write(line); return; } catch (_e) { /* 落入队列 */ }
    }
    this.queue.push(line);
    if (this.queue.length > 200) this.queue.splice(0, this.queue.length - 200);
  }

  /** 带回执的命令（清单125 抓帧要等文件写完才通知预览） */
  commandAsync(args, timeoutMs) {
    if (this.dead || !this.socket || !this.connected) {
      return Promise.resolve(null);
    }
    const id = ++this.requestSeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) resolve(null);
      }, timeoutMs || 800);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, timer });
      try {
        this.socket.write(JSON.stringify({
          command: args, request_id: id }) + '\n');
      } catch (_e) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(null);
      }
    });
  }

  /** 查询属性（清单123 定期校准读 time-pos/duration） */
  getProp(name) {
    return this.commandAsync(['get_property', name], 800);
  }

  /**
   * 清单125 只解一份：从 mpv 自己这一份解码里抓一帧小图给
   * 画布/回显预览，预览不再原芯重复解码。video 标志抓的是
   * 解码帧本身（不含 OSD），就是输出那一帧，与主时钟同帧。
   * 双文件乒乓：写 B 时预览还在读 A，不读到半截文件。
   * 成功返回 {layerId,url,timePos,duration,at}，失败 null
   * （控制端保留上一帧/回退原芯预览，不黑画布）。
   */
  async capturePreview(dir) {
    if (this.dead || this.capturing || !this.socket || !this.currentSrc) {
      return null;
    }
    const gen = this.loadGen;
    const srcAtStart = this.currentSrc;
    this.capturing = true;
    this.lastCaptureAt = Date.now();
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.captureSlot = this.captureSlot ? 0 : 1;
      const safe = String(this.key).replace(/[^a-zA-Z0-9_-]/g, '_');
      const file = path.join(dir, safe + '-' + this.captureSlot + '.jpg');
      if (!this.previewFiles.includes(file)) this.previewFiles.push(file);
      const startedAt = Date.now();
      const ok = await this.commandAsync(
        ['screenshot-to-file', file, 'video'], 3000);
      if (ok == null || this.dead || gen !== this.loadGen ||
          srcAtStart !== this.currentSrc) return null; // 旧源帧不冒充新源
      let size = 0; let mtime = 0;
      try {
        const st = fs.statSync(file);
        size = st.size; mtime = st.mtimeMs;
      } catch (_e) { size = 0; }
      if (!(size > 0) || mtime < startedAt - 100) return null;
      if (!(this.durationKnown > 0)) {
        const [dur, pos] = await Promise.all([
          this.getProp('duration'), this.getProp('time-pos')]);
        if (gen !== this.loadGen) return null;
        if (dur > 0) this.durationKnown = dur;
        if (pos != null && Number.isFinite(Number(pos))) {
          this.lastTimePos = Number(pos);
        }
      }
      this.previewDirty = false;
      return {
        layerId: this.layerId,
        url: pathToFileURL(file).href + '?t=' + Date.now(),
        timePos: this.lastTimePos,
        duration: this.durationKnown || 0,
        at: Date.now(),
      };
    } catch (_e) {
      return null;
    } finally {
      this.capturing = false;
    }
  }

  /** 按主时钟算本图层此刻应播时间（无时钟/时长未知返回 null） */
  expectedTime(duration) {
    if (!this.logic || !this.state || !this.placement ||
        this.endedFinal) return null;
    const layer = this.playLayer();
    // times/duration 重播段内按循环回绕算应播时间，否则校准会
    // 把重播到开头的视频 seek 回结尾；带 id 才吃每图层独立时钟。
    const wrap = layer.playMode === 'loop' || layer.playMode === 'times' ||
      layer.playMode === 'duration' || this.placement.loop;
    const syncLayer = wrap
      ? Object.assign({}, layer, { playMode: 'loop', loop: true,
          endAction: { type: 'loop' } })
      : layer;
    return this.logic.expectedSyncTime(
      this.state.sync, syncLayer, duration, Date.now());
  }

  /**
   * 清单123 定期校准：读 mpv 实际 time-pos 与主时钟比，
   * 小漂移微调 speed 不跳帧，大漂移 seek。暂停/无时钟时倍速回 1。
   */
  async calibrate() {
    if (this.dead || !this.placement || !this.state ||
        this.calibrating) return null;
    if (this.checkDurationEnd()) return null;
    if (this.endedFinal || !this.placement.playing ||
        this.state.transportPaused ||
        this.state.blackout || !this.state.sync ||
        !this.state.sync.playing) {
      this.setProp('speed', 1);
      return null;
    }
    this.calibrating = true;
    try {
    const gen = this.loadGen;
    const [pos, dur] = await Promise.all([
      this.getProp('time-pos'), this.getProp('duration')]);
    if (this.dead || gen !== this.loadGen || this.endedFinal) return null;
    if (pos == null || !(dur > 0)) return null;
    // 清单130 校准读到时间不算出画面，健康只认 confirmHealth
    this.durationKnown = dur;
    this.lastTimePos = pos;
    const expected = this.expectedTime(dur);
    if (expected == null) return null;
    const layer = this.playLayer();
    const loop = layer.playMode === 'loop' || layer.playMode === 'times' ||
      layer.playMode === 'duration' || !!this.placement.loop;
    // 裁剪段漂移按段长回绕，不按整片时长
    const range = this.logic.trimRange
      ? this.logic.trimRange(layer, dur) : { start: 0, end: dur };
    const span = range.end === Infinity ? dur : range.end - range.start;
    const fix = this.logic.driftCorrection(
      pos, expected, loop && span > 0 ? span : dur, loop);
    this.lastDrift = fix.diff;
    if (fix.action === 'seek') {
      this.command(['seek', Math.max(0, fix.target), 'absolute', 'exact']);
      this.setProp('speed', 1);
    } else {
      this.setProp('speed', fix.rate);
    }
    return fix;
    } finally {
      this.calibrating = false;
    }
  }

  setProp(name, value) { this.command(['set_property', name, value]); }

  /** v0.20.3 读 astats 电平转 0..1（静音/暂停/无数据为 0） */
  async audioLevel() {
    const zero = { l: 0, r: 0 };
    if (this.dead || !this.placement || this.placement.muted ||
        !this.placement.playing) return zero;
    const meta = await this.getProp('af-metadata/adou-meter');
    if (!meta || typeof meta !== 'object' || !Object.keys(meta).length) {
      // 读不到电平只记一次诊断，真机音柱不动时能查是这里断的
      if (!this.meterDiagDone) {
        this.meterDiagDone = true;
        this.diag('meter af-metadata empty: ' + JSON.stringify(meta));
      }
      return zero;
    }
    const vol = Math.max(0, Math.min(1,
      (Number(this.placement.volume) || 0) / 100));
    // -50dB..0dB 映射（旧 -60 起 + 只看 RMS + 再乘音量，柱子
    // 长期趴在低位看着像不动）；峰值管跳动、RMS 管底，取大者。
    const conv = (db) => {
      const n = Number(db);
      if (!Number.isFinite(n)) return 0;
      return Math.max(0, Math.min(1, (n + 50) / 50));
    };
    const chan = (idx) => Math.max(
      conv(meta['lavfi.astats.' + idx + '.RMS_level']),
      conv(meta['lavfi.astats.' + idx + '.Peak_level']) * 0.92) *
      Math.max(vol, 0.35);
    const overall = Math.max(
      conv(meta['lavfi.astats.Overall.RMS_level']),
      conv(meta['lavfi.astats.Overall.Peak_level']) * 0.92) *
      Math.max(vol, 0.35);
    const l = chan(1);
    const r = chan(2);
    // 单声道/无分声道数据时两边同电平，不假装立体声
    if (!l && !r) return { l: overall, r: overall };
    return { l: l || overall, r: r || overall };
  }

  /** 按落位同步：换源才 loadfile，日常只发属性（不打扰播放） */
  sync(placement, state) {
    if (this.dead) return;
    const wasPlaying = this.placement && this.placement.playing;
    this.placement = placement;
    this.state = state;
    const filePath = placement.filePath;
    const layer = this.playLayer();
    const trimIn = Math.max(0, Number(
      placement.trimIn != null ? placement.trimIn : layer.trimIn) || 0);
    const trimOut = Math.max(0, Number(
      placement.trimOut != null ? placement.trimOut : layer.trimOut) || 0);
    // 播放模式/次数/时长被改：计数重来，不拿旧计数立刻终局
    const signature = [layer.playMode || '', layer.playTimes || '',
      layer.playDurationSec || '',
      layer.endAction && layer.endAction.type || ''].join('|');
    if (this.playSignature && signature !== this.playSignature) {
      this.resetPlayClock();
    }
    this.playSignature = signature;
    if (filePath && filePath !== this.currentSrc) {
      this.setHealthy(false); // 新源确认出画面前原芯先播，子窗藏着不黑盖
      this.currentSrc = filePath;
      this.loadGen += 1;
      this.previewDirty = true; // 清单125 换源立刻抓新帧
      this.lastTimePos = null;
      this.durationKnown = 0; // 旧源时长不能套新源校准/预览
      this.fileLoaded = false;
      this.resetPlayClock();
      this.diag('loadfile ' + filePath);
      this.startHealthCheck();
      // start/end 在 loadfile 前设好：循环回入点、去尾到出点 EOF，
      // times/duration 靠每段 EOF 计数（落位本身不带 trimOut）。
      this.setProp('start', trimIn > 0 ? trimIn : 'none');
      this.setProp('end', trimOut > 0 ? trimOut : 'none');
      this.setProp('loop-file', placement.loop ? 'inf' : 'no');
      this.command(['loadfile', filePath, 'replace']);
      const exp0 = this.expectedTime(0);
      const startAt = exp0 != null ? exp0 : trimIn;
      if (startAt > 0) {
        this.command(['seek', startAt, 'absolute', 'exact']);
      }
    }
    this.notePlaying(!!placement.playing && !this.endedFinal);
    if (wasPlaying !== undefined && wasPlaying !== placement.playing) {
      this.previewDirty = true; // 暂停/恢复定格帧立刻刷新预览
    }
    if (placement.playing && wasPlaying === false && !this.endedFinal) {
      this.calibrate().catch(() => {});
    }
    this.setProp('mute', !!placement.muted);
    this.setProp('volume', placement.volume);
    this.setProp('loop-file', placement.loop ? 'inf' : 'no');
    this.setProp('start', trimIn > 0 ? trimIn : 'none');
    this.setProp('end', trimOut > 0 ? trimOut : 'none'); // 清单163 去尾
    const clip = placement.clip || {};
    const cw = Math.max(0.01, 1 - (clip.left || 0) - (clip.right || 0));
    const ch = Math.max(0.01, 1 - (clip.top || 0) - (clip.bottom || 0));
    this.setProp('vf', (cw < 0.999 || ch < 0.999)
      ? 'crop=iw*' + cw.toFixed(4) + ':ih*' + ch.toFixed(4) +
        ':iw*' + (clip.left || 0).toFixed(4) + ':ih*' + (clip.top || 0).toFixed(4)
      : '');
    this.setProp('keepaspect', placement.fit !== 'fill');
    this.setProp('panscan', placement.fit === 'cover' ? 1 : 0);
    const seek = state && state.seek;
    if (seek && seek.counter !== this.lastSeekCounter) {
      this.lastSeekCounter = seek.counter;
      if (!seek.layerId || seek.layerId === this.layerId) {
        this.resetPlayClock(); // 手动拖进度后重新计次数/时长
        this.notePlaying(!!placement.playing);
        this.command(['seek', Math.max(0, Number(seek.time) || 0),
          'absolute', 'exact']);
        this.previewDirty = true; // seek 后预览立刻同帧
      }
    }
    if (state && state.takeCounter !== this.lastTakeCounter) {
      const first = this.lastTakeCounter === undefined;
      this.lastTakeCounter = state.takeCounter;
      if (!first && filePath) {
        this.resetPlayClock(); // 调用预案重新计次数/时长
        this.notePlaying(!!placement.playing);
        if (!this.healthy) this.loadStartedAt = Date.now();
        const exp1 = this.expectedTime(this.durationKnown || 0);
        this.command(['seek', exp1 != null ? exp1 : trimIn,
          'absolute', 'exact']);
        this.setProp('speed', 1);
        this.previewDirty = true; // 调用预案预览立刻换帧
      }
    }
    // 终局定格不被日常同步的 playing 拉起来重播
    this.setProp('pause', this.endedFinal || !placement.playing);
    try {
      if (this.childWindow && !this.childWindow.isDestroyed()) {
        if (this.healthy && !this.endedFinal) {
          this.childWindow.showInactive();
          this.childWindow.moveTop();
        } else if (!this.healthy) {
          this.childWindow.hide(); // 健康前绝不黑盖原芯画面
        }
      }
    } catch (_e) { /* 忽略 */ }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.healthTimer) { clearInterval(this.healthTimer); this.healthTimer = null; }
    this.healthy = false;
    this.dead = true;
    this.loadGen += 1;
    this.resolveAllPending();
    this.quitProc(); // 先发 quit 再关管道，宽限后强杀（见 quitProc）
    try {
      if (this.childWindow && !this.childWindow.isDestroyed()) {
        this.childWindow.close();
      }
    } catch (_e) { /* 忽略 */ }
    for (const f of this.previewFiles) {
      try { fs.unlinkSync(f); } catch (_e) { /* 忽略 */ }
    }
    this.previewFiles = [];
  }
}

/**
 * 管理全部输出窗口的 mpv 子窗口/进程。
 * deps: {BrowserWindow, logic, exePath, onLayerEnded, onStatus,
 *        onPreviewFrame}（清单125 共享预览帧回调）
 */
class MpvCore {
  constructor(deps) {
    this.BrowserWindow = deps.BrowserWindow;
    this.logic = deps.logic;
    this.exePath = deps.exePath;
    this.onLayerEnded = deps.onLayerEnded || (() => {});
    this.onStatus = deps.onStatus || (() => {});
    this.onPreviewFrame = deps.onPreviewFrame || (() => {});
    this.onAudioLevel = deps.onAudioLevel || (() => {});
    this.onHealth = deps.onHealth || (() => {});
    this.previewDir = path.join(os.tmpdir(),
      'adouplay-mpv-preview-' + process.pid);
    // 清单130 诊断日志：userData/logs/mpv-diagnostic.log
    this.logDir = deps.logDir || path.join(os.tmpdir(), 'adouplay-logs');
    this.diagnosticLog = path.join(this.logDir, 'mpv-diagnostic.log');
    this.fallbackReason = '';
    this.failedKeys = new Map(); // key->{until,reason,profile,src}
    this.getScaleFactor = deps.getScaleFactor || (() => 1);
    this.previewFrameCount = 0;
    this.captureEnabled = true; // 清单126 纹理镜像成功时停抓帧省CPU
    this.sharedFps = 0;
    this.instances = new Map(); // key -> MpvInstance
    this.endedKeys = new Map(); // EOF 终局去重 key -> 时间
    this.syncing = false;
    this.pendingSync = null;
    this.metering = false;
    this.capturingTick = false;
    this.diagBytes = rotateLogFile(this.diagnosticLog);
    this.diagDirReady = false;
    this.diagWindowAt = 0;
    this.diagWindowCount = 0;
    this.diagDropped = 0;
    this.available = process.platform === 'win32' &&
      !!this.exePath && fs.existsSync(this.exePath);
    this.lastError = '';
    this.writeDiag('--- AdouPlay mpv 诊断启动 pid=' + process.pid +
      ' platform=' + process.platform + ' exe=' + this.exePath +
      ' available=' + this.available + ' ---');
    // 清单123：每秒校准全部 mpv 实例到主时钟（状态推送去重后
    // 没有新推送，靠这个定时器防漂移；无实例时空转成本可忽略）
    this.calibrateTimer = setInterval(() => {
      for (const inst of this.instances.values()) {
        inst.calibrate().catch(() => {});
      }
    }, 1000);
    if (this.calibrateTimer.unref) this.calibrateTimer.unref();
    // 清单125 共享预览帧调度：每图层只由一个实例抓帧（同图层
    // 多显示器不重复抓），总预算约12帧/秒分给各路，六路每路
    // 2fps；暂停时只抓脏帧（seek/调用/换源/暂停定格）。
    this.captureTimer = setInterval(() => {
      this.captureTick().catch(() => {});
    }, 200);
    if (this.captureTimer.unref) this.captureTimer.unref();
    // v0.20.3 音柱电平：每 150ms 读有声实例 astats 取最大
    this.meterTimer = setInterval(() => {
      this.meterTick().catch(() => {});
    }, 150);
    if (this.meterTimer.unref) this.meterTimer.unref();
  }

  async meterTick() {
    if (!this.instances.size || this.metering) return;
    this.metering = true;
    try {
      // duration 到时检查搭 150ms 节拍，不等 1 秒校准
      for (const inst of this.instances.values()) inst.checkDurationEnd();
      const levels = await Promise.all(
        [...this.instances.values()].map((i) => i.audioLevel()));
      this.onAudioLevel({
        l: Math.max(0, ...levels.map((v) => (v && v.l) || 0)),
        r: Math.max(0, ...levels.map((v) => (v && v.r) || 0)),
      });
    } finally { this.metering = false; }
  }
  /** 多切片/多显示器同图层终局只通知控制端一次（按 take/seek 代次） */
  noteLayerEnded(layerId, meta) {
    const m = meta || {};
    const key = [layerId, m.src || '', m.takeCounter == null ? '' : m.takeCounter,
      m.seekCounter == null ? '' : m.seekCounter].join('|');
    const now = Date.now();
    for (const [k, at] of this.endedKeys) {
      if (now - at > 30000) this.endedKeys.delete(k);
    }
    if (this.endedKeys.has(key)) return;
    this.endedKeys.set(key, now);
    this.onLayerEnded(layerId);
  }

  async captureTick() {
    if (this.capturingTick) return;
    if (!this.captureEnabled) { this.sharedFps = 0; return; }
    if (!this.instances.size) { this.sharedFps = 0; return; }
    this.capturingTick = true;
    try {
    const byLayer = new Map();
    for (const inst of this.instances.values()) {
      if (!byLayer.has(inst.layerId)) byLayer.set(inst.layerId, inst);
    }
    const profile = this.logic.sharedFrameProfile
      ? this.logic.sharedFrameProfile(byLayer.size, true)
      : { shared: true, fpsPerLayer: 2 };
    this.sharedFps = profile.fpsPerLayer;
    const now = Date.now();
    const interval = 1000 / Math.max(1, profile.fpsPerLayer);
    for (const inst of byLayer.values()) {
      if (inst.dead || inst.capturing || !inst.currentSrc) continue;
      const playing = !!(inst.placement && inst.placement.playing);
      const due = inst.previewDirty
        ? now - inst.lastCaptureAt >= 200
        : playing && now - inst.lastCaptureAt >= interval;
      if (!due) continue;
      const frame = await inst.capturePreview(this.previewDir);
      if (frame) {
        this.previewFrameCount += 1;
        this.onPreviewFrame(frame);
      }
    }
    } finally { this.capturingTick = false; }
  }

  writeDiag(line) {
    try {
      // 节流+轮转：不再每行 mkdir/stat/读全文截尾（狂刷时卡主线程）；
      // 字节数内存累计，超 2MB 改名 .1；每秒超 300 行丢弃并汇总，
      // FALLBACK/HEALTHY 等关键行不丢。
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
      const important = /FALLBACK|HEALTHY|诊断启动|create key=|回退原芯/.test(line);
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

  status() {
    return {
      available: this.available,
      exePath: this.exePath || '',
      instances: this.instances.size,
      healthy: this.healthyLayerIds().size,
      healthyKeys: [...this.healthyKeys()],
      previewFrames: this.previewFrameCount,
      sharedFps: this.sharedFps,
      drifts: this.driftReport ? this.driftReport() : [],
      error: this.lastError,
      fallbackReason: this.fallbackReason,
      diagnosticLog: this.diagnosticLog,
      failed: [...this.failedKeys.entries()].map(([key, v]) => ({
        key, reason: v.reason, profile: v.profile,
        retryInMs: Math.max(0, v.until - Date.now()),
      })),
    };
  }

  /** 清单126 layerId -> mpv 子窗口 HWND（DWM 镜像源，同图层取一） */
  layerWindowHandles() {
    const map = new Map();
    for (const inst of this.instances.values()) {
      if (map.has(inst.layerId) || inst.dead) continue;
      if (inst.childWindow && !inst.childWindow.isDestroyed()) {
        map.set(inst.layerId, hwndOf(inst.childWindow));
      }
    }
    return map;
  }

  /** 清单128 已确认出画面的图层（输出只对这些停原芯，其余原芯播不黑） */
  healthyLayerIds() {
    const ids = new Set();
    for (const inst of this.instances.values()) {
      if (inst.healthy && !inst.dead) ids.add(inst.layerId);
    }
    return ids;
  }
  /** per-slice 健康：key=displayId|screenId|layerId，主进程据此
      判断某路输出的每个切片是否都出画面。 */
  healthyKeys() {
    const keys = new Set();
    for (const [key, inst] of this.instances.entries()) {
      if (inst.healthy && !inst.dead) keys.add(key);
    }
    return keys;
  }

  stopAll() {
    this.pendingSync = null;
    for (const inst of this.instances.values()) inst.destroy();
    this.instances.clear();
  }

  /** 状态含各实例最近漂移（秒，正=落后主时钟），真机排查用 */
  driftReport() {
    return [...this.instances.values()].map((i) => ({
      layerId: i.layerId, drift: i.lastDrift }));
  }

  /**
   * 按节目状态同步。outputWindows: Map displayId -> BrowserWindow。
   * 非 mpv 芯/关闭输出/无输出窗口时全部停掉（回原芯/回桌面）。
   */
  sync(state, outputWindows) {
    // 重入保护：健康/失败回调可能在同步中途再触发同步，
    // 只排队最新一份，当前轮结束后再跑，不交叉建/删实例。
    if (this.syncing) {
      this.pendingSync = { state, outputWindows };
      return this.status();
    }
    this.syncing = true;
    try {
      return this.syncInner(state, outputWindows);
    } finally {
      this.syncing = false;
      if (this.pendingSync) {
        const next = this.pendingSync;
        this.pendingSync = null;
        this.sync(next.state, next.outputWindows);
      }
    }
  }
  syncInner(state, outputWindows) {
    const want = new Map();
    if (this.available && state && (state.playbackCore === 'mpv' || state.playbackCore === 'native') &&
        !state.blackout) {
      for (const [displayId, win] of outputWindows.entries()) {
        if (!win || win.isDestroyed()) continue;
        const bounds = win.getBounds();
        const placements = this.logic.mpvPlacements(
          state, displayId, { width: bounds.width, height: bounds.height });
        for (const p of placements) {
          p.filePath = this.logic.fileUrlToPath(p.src) || '';
          if (!p.filePath) continue;
          want.set(p.key, { placement: p, win, bounds });
        }
      }
    }
    // 失败记录过期太久清掉，Map 不无限长（冷却内/刚过期保留换档信息）
    for (const [key, v] of this.failedKeys) {
      if (Date.now() - v.until > 10 * 60 * 1000) this.failedKeys.delete(key);
    }
    // 停掉不再需要的
    for (const [key, inst] of [...this.instances.entries()]) {
      if (!want.has(key) || inst.dead ||
          !inst.childWindow || inst.childWindow.isDestroyed()) {
        inst.destroy();
        this.instances.delete(key);
      }
    }
    // 新建/更新，按 z 升序保证子窗口层级
    const ordered = [...want.values()]
      .sort((a, b) => a.placement.z - b.placement.z);
    for (const { placement, win, bounds } of ordered) {
      let inst = this.instances.get(placement.key);
      if (!inst) {
        // 清单130 失败冷却30秒内不反复拉起黑子窗口，原芯出画面；
        // 换源立刻重试，冷却后换启动档位重试。
        const failed = this.failedKeys.get(placement.key);
        if (failed && failed.src === placement.filePath &&
            Date.now() < failed.until) continue;
      }
      const rect = {
        x: Math.round(bounds.x + placement.rect.x),
        y: Math.round(bounds.y + placement.rect.y),
        width: Math.max(2, Math.round(placement.rect.width)),
        height: Math.max(2, Math.round(placement.rect.height)),
      };
      if (!inst) {
        const child = new this.BrowserWindow({
          x: rect.x, y: rect.y, width: rect.width, height: rect.height,
          frame: false, resizable: false, movable: false,
          focusable: false, skipTaskbar: true, show: false,
          backgroundColor: '#000000', parent: win,
          webPreferences: { nodeIntegration: false, contextIsolation: true },
        });
        // 不 loadURL（about:blank 渲染层会盖住 mpv 子窗口）；
        // 子窗创建后保持隐藏：健康确认前 show 就是一块黑盖住
        // 原芯画面。确认真出帧后 setHealthy 才 show。
        try { child.hide(); } catch (_e) { /* 忽略 */ }
        const failedPrev = this.failedKeys.get(placement.key);
        const profile = failedPrev && failedPrev.src === placement.filePath
          ? Math.min(MPV_PROFILES.length - 1, failedPrev.profile + 1) : 0;
        this.writeDiag('create key=' + placement.key + ' rect=' +
          JSON.stringify(rect) + ' outputBounds=' +
          JSON.stringify(bounds) + ' scaleFactor=' +
          this.getScaleFactor(bounds) + ' profile=' + profile +
          ' src=' + placement.filePath);
        inst = new MpvInstance({
          logic: this.logic,
          key: placement.key,
          layerId: placement.layerId,
          exePath: this.exePath,
          childWindow: child,
          profile,
          previewDir: this.previewDir,
          logDir: this.logDir,
          onDiagnostic: (i, line) =>
            this.writeDiag('[' + i.key + '] ' + line),
          onEnded: (layerId, meta) => this.noteLayerEnded(layerId, meta),
          onError: (e) => {
            this.lastError = String((e && e.message) || e);
            this.fallbackReason = this.lastError;
            this.failedKeys.set(placement.key, {
              until: Date.now() + 30000, reason: this.lastError,
              profile, src: placement.filePath,
            });
            this.writeDiag('[' + placement.key + '] 回退原芯：' +
              this.lastError + '（30秒后换档重试，日志 ' +
              this.diagnosticLog + '）');
            this.onStatus(this.status());
            this.onHealth();
          },
          onHealth: () => {
            if (inst && inst.healthy) {
              this.failedKeys.delete(placement.key);
              this.fallbackReason = '';
              this.lastError = '';
            }
            this.onStatus(this.status());
            this.onHealth();
          },
        });
        this.instances.set(placement.key, inst);
      } else if (!inst.childWindow.isDestroyed()) {
        inst.childWindow.setBounds(rect);
      }
      inst.sync(placement, state);
      if (!inst.childWindow.isDestroyed()) {
        if (inst.healthy && !inst.endedFinal) {
          inst.childWindow.showInactive();
          inst.childWindow.moveTop();
        } else if (!inst.healthy) {
          inst.childWindow.hide();
        }
      }
    }
    return this.status();
  }
}

module.exports = { MpvCore, MpvInstance, mpvExePath, hwndOf, mpvArgs, MPV_PROFILES, rotateLogFile };
