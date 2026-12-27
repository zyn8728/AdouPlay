'use strict';
const { contextBridge, ipcRenderer, webUtils, sharedTexture } = require('electron');

contextBridge.exposeInMainWorld('playout', {
  /** 当前全部显示设备（显示口） */
  getDisplays: () => ipcRenderer.invoke('get-displays'),
  /** 清单138 顶栏窗口按钮：minimize/maximize/close */
  windowControl: (action) => ipcRenderer.send('window-control', action),
  /** v0.20.3 关软件提示保存 */
  onCloseRequested: (cb) => ipcRenderer.on('close-requested', () => cb()),
  confirmClose: () => ipcRenderer.send('confirm-close'),
  /** v0.20.3 MPV 输出电平（0..1） */
  onAudioLevel: (cb) => ipcRenderer.on('audio-level', (_e, level) => cb(level)),
  /** 显示设备增删/分辨率变化时回调 */
  onDisplaysChanged: (cb) => ipcRenderer.on('displays-changed', (_e, displays) => cb(displays)),
  /** 告诉主进程打开哪些输出窗口（已绑定且已映射的 displayId 数组） */
  syncOutputs: (enabledIds) => ipcRenderer.send('sync-outputs', enabledIds),
  /** 推送节目状态到全部输出窗口 */
  sendProgramState: (state) => ipcRenderer.send('program-state', state),
  /** 输出窗口接收节目状态 */
  onProgramState: (cb) => ipcRenderer.on('program-state', (_e, state) => cb(state)),
  /** v0.15.0 mpv 原型：图层播完（eof）通知控制端走播完动作 */
  onMpvLayerEnded: (cb) =>
    ipcRenderer.on('mpv-layer-ended', (_e, layerId) => cb(layerId)),
  /** v0.15.0 mpv 原型状态 */
  getMpvStatus: () => ipcRenderer.invoke('mpv-status'),
  onMpvStatus: (cb) => ipcRenderer.on('mpv-status', (_e, s) => cb(s)),
  /** 清单125 mpv 共享预览帧（画布/回显共用同一帧小图，不重复解码） */
  onMpvPreviewFrame: (cb) =>
    ipcRenderer.on('mpv-preview-frame', (_e, frame) => cb(frame)),
  /** 清单126 纹理芯：画布/回显图层框屏幕矩形（DWM 镜像贴位） */
  sendTextureRects: (items) => ipcRenderer.send('texture-rects', items),
  /** 清单154 原生芯帧信息（进度/健康） */
  onNativeFrameInfo: (cb) =>
    ipcRenderer.on('native-frame-info', (_e, info) => cb(info)),
  /** 输出窗口请求关闭自己所在的显示口 */
  requestOutputClose: (displayId) => ipcRenderer.send('output-close-request', displayId),
  /** 某显示口输出被关闭（Esc 等）时通知控制端 */
  onOutputClosed: (cb) => ipcRenderer.on('output-closed', (_e, id) => cb(id)),
  /** 识别显示口：全部显示设备临时打开输出窗口约 4 秒，返回截止时间戳 */
  identifyDisplays: () => ipcRenderer.invoke('identify-displays'),
  /** 打开文件对话框导入素材（视频/图片/PDF），返回绝对路径数组 */
  importMedia: () => ipcRenderer.invoke('import-media'),
  /** 音乐波形：读音乐文件字节（清单84） */
  readAudioFile: (filePath) => ipcRenderer.invoke('read-audio-file', filePath),
  /** PDF/PPT 逐页：读页数/PPTX 逐页模型（画布/回看/输出共用） */
  readDoc: (filePath) => ipcRenderer.invoke('read-doc', filePath),
  /** 打开文件位置：资源管理器选中源文件，返回 {ok, path} */
  showItemInFolder: (filePath) => ipcRenderer.invoke('show-item-in-folder', filePath),
  /** 保存工程：existingPath 有值直接覆盖原文件（清单115），否则弹保存框 */
  saveProject: (jsonText, defaultName, existingPath) =>
    ipcRenderer.invoke('save-project', jsonText, defaultName, existingPath || ''),
  /** 打开工程，返回 {text, dir, path} 或 null（dir 用于解析工程包相对素材） */
  openProject: () => ipcRenderer.invoke('open-project'),
  /** 双击工程文件启动/转交：主进程推送 {text, dir, path} */
  onOpenProjectFile: (cb) =>
    ipcRenderer.on('open-project-file', (_e, payload) => cb(payload)),
  /** 启动时若带工程路径参数，取待打开工程（无则 null） */
  getPendingProject: () => ipcRenderer.invoke('get-pending-project'),
  /**
   * 工程打包：传工程 JSON 文本，返回 {dir, fileCount, missing}；
   * 取消返回 null，出错返回 {error}
   */
  packageProject: (jsonText) => ipcRenderer.invoke('package-project', jsonText),
  /** 批量检查文件是否存在：paths 数组 -> {path: boolean} */
  checkFiles: (paths) => ipcRenderer.invoke('check-files', paths),
  /** 批量重新链接：选文件夹并递归收集媒体文件路径，返回 {dir, files} 或 null */
  pickRelinkFolder: () => ipcRenderer.invoke('pick-relink-folder'),
  /** 工程自动备份（轮转保留最近 5 份），返回 {name, dir} 或 {error} */
  backupProject: (jsonText) => ipcRenderer.invoke('backup-project', jsonText),
  /** 备份列表（新到旧）[{name, mtime, size}] */
  listBackups: () => ipcRenderer.invoke('list-backups'),
  /** 读取一份备份工程文本 */
  readBackup: (name) => ipcRenderer.invoke('read-backup', name),
  /** 保存文本文件（操作日志导出），返回路径或 null */
  saveTextFile: (payload) => ipcRenderer.invoke('save-text-file', payload),
  /** 拖拽进来的 File -> 本地路径（Electron 32+） */
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch (_e) { return ''; }
  },
});

/* 清单154 原生纹理芯接收端：主进程把 libmpv 共享纹理发到本
   窗口，这里把同一帧 VideoFrame 画进所有同图层 canvas（画布/
   回显/输出切片共用一份解码）。画完回执主进程——回执才算
   真画面，接管前旧芯画面照常显示，绝不黑屏等原生芯。 */
try {
  if (sharedTexture &&
      typeof sharedTexture.setSharedTextureReceiver === 'function') {
    sharedTexture.setSharedTextureReceiver(async (payload, meta) => {
      const imported = payload && payload.importedSharedTexture;
      if (!imported) return;
      let frame = null;
      try {
        frame = imported.getVideoFrame();
        const layerId = meta && meta.layerId;
        if (frame && layerId) {
          const selector = 'canvas.native-texture-canvas[data-native-layer-id="' +
            String(layerId).replace(/"/g, '') + '"]';
          let drawn = 0;
          document.querySelectorAll(selector).forEach((cv) => {
            const host = cv.parentElement;
            const dpr = Math.min(2, window.devicePixelRatio || 1);
            const cw = Math.max(2, Math.min(3840,
              Math.round((host ? host.clientWidth : cv.clientWidth) * dpr) ||
              frame.displayWidth || 2));
            const ch = Math.max(2, Math.min(2160,
              Math.round((host ? host.clientHeight : cv.clientHeight) * dpr) ||
              frame.displayHeight || 2));
            if (Math.abs(cv.width-cw)>2 || Math.abs(cv.height-ch)>2) {
              cv.width = cw; cv.height = ch;
            }
            const ctx = cv.getContext('2d');
            if (!ctx) return;
            ctx.drawImage(frame, 0, 0, cw, ch);
            cv.dataset.frameSeq = String(meta.frameSeq || '');
            cv.dataset.frameAt = String(Date.now());
            drawn += 1;
          });
          if (drawn > 0) {
            ipcRenderer.send('native-frame-drawn', {
              layerId, frameSeq: meta.frameSeq || 0, drawn,
            });
          }
        }
      } catch (_e) { /* 画失败不回执，主进程超时回退旧芯不黑 */ }
      finally {
        try { if (frame) frame.close(); } catch (_e) { /* 忽略 */ }
        try { imported.release(); } catch (_e) { /* 忽略 */ }
      }
    });
  }
} catch (_e) { /* sharedTexture 不可用：原生芯不接管，旧芯播 */ }
