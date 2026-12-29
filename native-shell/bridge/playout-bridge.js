'use strict';
/**
 * AdouPlay native-shell bridge.
 *
 * Implements the exact `window.playout` surface preload.js exposes
 * today, but over WebView2 `chrome.webview.postMessage` instead of
 * Electron IPC, so renderer/app.js + logic.js + render.js run
 * UNCHANGED in the native shell. That reuse is what keeps the UI and
 * operation identical while the Electron shell (~290MB) goes away.
 *
 * Protocol (JSON strings both ways):
 *   page -> host : {id, method, args}      invoke, expects reply
 *                  {method, args}          fire-and-forget send
 *   host -> page : {id, ok, result|error}  invoke reply
 *                  {event, args}           pushed event
 *
 * Known gap vs Electron: pathForFile(File) has no WebView2
 * equivalent; the host must intercept drag-drop at the native
 * window level and push real paths in (event 'drop-files'), and the
 * renderer drop handler gains one small branch. Everything else is
 * a 1:1 method mapping (see docs/feature-parity.md).
 */
(function () {
  const pending = new Map();
  const listeners = new Map();
  let seq = 0;

  function post(msg) {
    if (window.chrome && window.chrome.webview) {
      window.chrome.webview.postMessage(JSON.stringify(msg));
    }
  }
  function invoke(method, args) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      post({ id, method, args: args || [] });
    });
  }
  function send(method, args) { post({ method, args: args || [] }); }
  function on(event, cb) {
    if (!listeners.has(event)) listeners.set(event, []);
    listeners.get(event).push(cb);
  }

  if (window.chrome && window.chrome.webview) {
    window.chrome.webview.addEventListener('message', (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch (_err) { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error || 'host error'));
      } else if (msg.event && listeners.has(msg.event)) {
        for (const cb of listeners.get(msg.event)) {
          try { cb.apply(null, msg.args || []); } catch (_err) { /* one bad listener must not kill the bridge */ }
        }
      }
    });
  }

  window.playout = {
    getDisplays: () => invoke('get-displays'),
    windowControl: (action) => send('window-control', [action]),
    onCloseRequested: (cb) => on('close-requested', cb),
    confirmClose: () => send('confirm-close'),
    onDisplaysChanged: (cb) => on('displays-changed', cb),
    syncOutputs: (enabledIds) => send('sync-outputs', [enabledIds]),
    sendProgramState: (state) => send('program-state', [state]),
    onProgramState: (cb) => on('program-state', cb),
    onMpvLayerEnded: (cb) => on('mpv-layer-ended', cb),
    getMpvStatus: () => invoke('mpv-status'),
    onMpvStatus: (cb) => on('mpv-status', cb),
    onMpvPreviewFrame: (cb) => on('mpv-preview-frame', cb),
    sendTextureRects: (items) => send('texture-rects', [items]),
    onNativeFrameInfo: (cb) => on('native-frame-info', cb),
    requestOutputClose: (displayId) => send('output-close-request', [displayId]),
    onOutputClosed: (cb) => on('output-closed', cb),
    identifyDisplays: () => invoke('identify-displays'),
    importMedia: () => invoke('import-media'),
    readAudioFile: (filePath) => invoke('read-audio-file', [filePath]),
    readDoc: (filePath) => invoke('read-doc', [filePath]),
    showItemInFolder: (filePath) => invoke('show-item-in-folder', [filePath]),
    saveProject: (jsonText, defaultName, existingPath) =>
      invoke('save-project', [jsonText, defaultName, existingPath || '']),
    openProject: () => invoke('open-project'),
    onOpenProjectFile: (cb) => on('open-project-file', cb),
    getPendingProject: () => invoke('get-pending-project'),
    packageProject: (jsonText) => invoke('package-project', [jsonText]),
    checkFiles: (paths) => invoke('check-files', [paths]),
    pickRelinkFolder: () => invoke('pick-relink-folder'),
    backupProject: (jsonText) => invoke('backup-project', [jsonText]),
    listBackups: () => invoke('list-backups'),
    readBackup: (name) => invoke('read-backup', [name]),
    saveTextFile: (payload) => invoke('save-text-file', [payload]),
    // No WebView2 equivalent: host pushes real paths on native drop.
    pathForFile: () => '',
    onDropFiles: (cb) => on('drop-files', cb),
  };
})();
