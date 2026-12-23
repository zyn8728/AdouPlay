'use strict';
/**
 * AdouPlay 纹理芯原型（v0.16.0，清单126 T1 式原生纹理共享）。
 *
 * 真纹理共享（libmpv render API -> D3D11 共享纹理 -> Electron
 * sharedTexture 导入）需要原生 addon 编译 + Electron 升级，
 * 本环境无 Windows 编译链、云端 CI 无账号，评估见
 * docs/原生纹理共享评估-v0.16.md。本原型走免编译的等价路线：
 * mpv 子窗口硬解直出大屏，Windows DWM 合成器把同一窗口的
 * 纹理实时镜像到画布/回显覆盖窗（DwmRegisterThumbnail），
 * 不抓图、不回读、不重复解码，预览与输出同帧同帧率。
 * helper 是随包 C# 源码，Windows 上用系统 csc.exe 首次编译
 * 到 userData；任何一步失败都回退清单125 抓帧预览，不黑画布。
 */
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

function helperSourcePath(app) {
  const candidates = [];
  if (app && app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'native',
      'dwm-thumbnail-helper.cs'));
  }
  candidates.push(path.join(__dirname, 'native',
    'dwm-thumbnail-helper.cs'));
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (_e) { /* 继续 */ }
  }
  return candidates[0];
}

function findCsc() {
  const roots = [
    process.env.WINDIR || 'C:\\Windows',
  ];
  const rels = [
    'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ];
  for (const root of roots) {
    for (const rel of rels) {
      const p = path.join(root, rel);
      try { if (fs.existsSync(p)) return p; } catch (_e) { /* 继续 */ }
    }
  }
  return '';
}

class TextureCore {
  constructor(deps) {
    this.app = deps.app;
    this.onStatus = deps.onStatus || (() => {});
    this.proc = null;
    this.ready = false;
    this.count = 0;
    this.error = '';
    this.buffer = '';
    this.lastPayload = '';
    this.available = process.platform === 'win32';
    if (!this.available) this.error = '纹理芯原型只支持 Windows';
  }

  status() {
    return {
      available: this.available,
      ready: this.ready,
      overlays: this.count,
      error: this.error,
    };
  }

  /** 编译（按源码哈希缓存）并启动 helper；失败记 error 不抛 */
  ensureHelper() {
    if (!this.available || this.proc) return !!this.proc;
    try {
      const src = helperSourcePath(this.app);
      const code = fs.readFileSync(src, 'utf8');
      const hash = crypto.createHash('sha256').update(code)
        .digest('hex').slice(0, 12);
      const dir = path.join(this.app.getPath('userData'), 'native');
      fs.mkdirSync(dir, { recursive: true });
      const exe = path.join(dir, 'dwm-thumbnail-helper-' + hash + '.exe');
      if (!fs.existsSync(exe)) {
        const csc = findCsc();
        if (!csc) {
          this.error = '未找到系统 csc.exe，纹理芯不可用，回退抓帧预览';
          return false;
        }
        const r = spawnSync(csc,
          ['/nologo', '/optimize+', '/target:winexe',
            '/out:' + exe, src],
          { windowsHide: true, timeout: 60000, encoding: 'utf8' });
        if (r.status !== 0 || !fs.existsSync(exe)) {
          this.error = '纹理芯 helper 编译失败，回退抓帧预览：' +
            String((r.stdout || '') + (r.stderr || '')).slice(0, 200);
          return false;
        }
      }
      this.proc = spawn(exe, [], { windowsHide: true });
      this.proc.stdout.setEncoding('utf8');
      this.proc.stdout.on('data', (chunk) => {
        this.buffer += chunk;
        let idx;
        while ((idx = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, idx).trim();
          this.buffer = this.buffer.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.ready) this.ready = true;
            if (typeof msg.count === 'number') this.count = msg.count;
            if (msg.ok === false) this.error = String(msg.error || '');
            this.onStatus(this.status());
          } catch (_e) { /* 忽略非 JSON */ }
        }
      });
      this.proc.on('error', (e) => {
        this.error = '纹理芯 helper 启动失败：' + e.message;
        this.proc = null; this.ready = false; this.count = 0;
        this.onStatus(this.status());
      });
      this.proc.on('exit', () => {
        this.proc = null; this.ready = false; this.count = 0;
        this.lastPayload = '';
        this.onStatus(this.status());
      });
      return true;
    } catch (e) {
      this.error = '纹理芯不可用，回退抓帧预览：' + e.message;
      return false;
    }
  }

  /**
   * 同步覆盖窗。items: [{id, src(HWND 字符串), x,y,w,h（物理像素
   * 屏幕坐标）, visible}]；ownerHwnd 为控制窗 HWND 字符串。
   * 返回 helper 是否在跑（true 时可停抓帧省 CPU）。
   */
  sync(ownerHwnd, items) {
    if (!items || !items.length) { this.clear(); return this.ready; }
    if (!this.ensureHelper()) return false;
    const payload = JSON.stringify({
      cmd: 'sync',
      owner: Number(ownerHwnd) || 0,
      items: items.map((it) => ({
        id: String(it.id),
        src: Number(it.src) || 0,
        x: Math.round(it.x), y: Math.round(it.y),
        w: Math.max(2, Math.round(it.w)),
        h: Math.max(2, Math.round(it.h)),
        visible: !!it.visible,
        cropLeft: Math.round((it.cropLeft || 0) * 10000),
        cropTop: Math.round((it.cropTop || 0) * 10000),
        cropRight: Math.round((it.cropRight || 0) * 10000),
        cropBottom: Math.round((it.cropBottom || 0) * 10000),
      })).filter((it) => it.src > 0),
    });
    if (payload === this.lastPayload) return this.ready;
    this.lastPayload = payload;
    try { this.proc.stdin.write(payload + '\n'); } catch (_e) {
      this.ready = false;
      return false;
    }
    return this.ready;
  }

  clear() {
    this.count = 0;
    if (this.proc && this.lastPayload) {
      this.lastPayload = '';
      try {
        this.proc.stdin.write(JSON.stringify(
          { cmd: 'sync', owner: 0, items: [] }) + '\n');
      } catch (_e) { /* 忽略 */ }
    }
  }

  stop() {
    this.clear();
    if (this.proc) {
      try { this.proc.stdin.write('{"cmd":"quit"}\n'); } catch (_e) {}
      const proc = this.proc;
      setTimeout(() => { try { proc.kill(); } catch (_e) {} }, 500)
        .unref();
      this.proc = null;
    }
    this.ready = false;
  }
}

module.exports = { TextureCore, helperSourcePath, findCsc };
