'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('playout', {
  /** 当前全部显示设备（显示口） */
  getDisplays: () => ipcRenderer.invoke('get-displays'),
  /** 清单138 顶栏窗口按钮：minimize/maximize/close */
  windowControl: (action) => ipcRenderer.send('window-control', action),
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
