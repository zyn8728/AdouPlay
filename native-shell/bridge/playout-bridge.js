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
 * Work that Electron's main.js used to do in Node but that is pure
 * logic over data the page already has lives here instead, so the
 * C++ host stays thin:
 *   - sendProgramState attaches state._hostPlacements (mpv layer
 *     placements per output display, via PlayoutLogic.mpvPlacements)
 *     so the host only has to place mpv child windows.
 *   - packageProject runs PlayoutLogic.packageProjectData here and
 *     hands the host [projectJsonText, files] to copy to disk.
 *   - readDoc asks the host for raw bytes ('read-doc-raw') and does
 *     the PDF page count / PPTX slide parsing here, mirroring
 *     main.js pdfPageCount/parsePptx exactly. (The host may count
 *     PDF pages itself and return pageCount without base64; that
 *     shape is passed straight through.)
 *   - readAudioFile turns the host's base64 into a Uint8Array, the
 *     shape app.js expects from Electron's Buffer.
 *
 * Known gap vs Electron: pathForFile(File) has no WebView2
 * equivalent; the host intercepts drag-drop at the native window
 * level and pushes real paths in (event 'drop-files' with
 * [paths, x, y], x/y in client-area CSS pixels), and the renderer
 * drop handler has one small branch for it. Top-bar window drag
 * likewise has no -webkit-app-region in WebView2, so pointerdown /
 * dblclick on .top-row are forwarded to the host below.
 */
(function () {
  const pending = new Map();
  const listeners = new Map();
  let seq = 0;
  // Cached display list + desired output ids: sendProgramState needs
  // both to compute mpv placements without a host round-trip.
  let cachedDisplays = [];
  let desiredIds = [];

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
      let msg = e.data;
      if (typeof msg === 'string') {
        try { msg = JSON.parse(msg); } catch (_err) { return; }
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error || 'host error'));
      } else if (msg.event) {
        // Update the display cache BEFORE dispatching, so a listener
        // that immediately pushes program state already sees the new
        // display list.
        if (msg.event === 'displays-changed' &&
            Array.isArray(msg.args && msg.args[0])) {
          cachedDisplays = msg.args[0];
        }
        const cbs = listeners.get(msg.event);
        if (cbs) {
          for (const cb of cbs) {
            try { cb.apply(null, msg.args || []); } catch (_err) { /* one bad listener must not kill the bridge */ }
          }
        }
      }
    });
  }

  /* ---------- byte helpers (chunked: big files must not blow the stack) ---------- */

  function base64ToBytes(b64) {
    const clean = String(b64 || '').replace(/\s+/g, '');
    const chunks = [];
    let total = 0;
    // Chunk length is a multiple of 4 so atob never sees a split
    // quantum; padding only occurs in the final chunk.
    const CHUNK = 32768;
    for (let i = 0; i < clean.length; i += CHUNK) {
      const bin = atob(clean.slice(i, i + CHUNK));
      const bytes = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j += 1) bytes[j] = bin.charCodeAt(j);
      chunks.push(bytes);
      total += bytes.length;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }

  function bytesToBase64(bytes) {
    let out = '';
    const CHUNK = 32768;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      out += btoa(String.fromCharCode.apply(
        null, bytes.subarray(i, i + CHUNK)));
    }
    return out;
  }

  function bytesToLatin1(bytes) {
    let out = '';
    const CHUNK = 32768;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return out;
  }

  /* ---------- PDF / PPTX parsing (mirrors main.js) ---------- */

  // Same counting rule as main.js pdfPageCount: /Type /Page not
  // followed by a letter (so /Pages does not count); if none found,
  // fall back to the largest /Count.
  function pdfPageCount(bytes) {
    const text = bytesToLatin1(bytes);
    const pages = (text.match(/\/Type\s*\/Page(?![a-zA-Z])/g) || []).length;
    if (pages > 0) return pages;
    let max = 0;
    for (const m of text.matchAll(/\/Count\s+(\d+)/g)) {
      max = Math.max(max, Number(m[1]) || 0);
    }
    return max;
  }

  function xmlUnescape(t) {
    return String(t || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
      .replace(/&amp;/g, '&');
  }

  async function inflateRaw(comp, maxOutput) {
    const stream = new Blob([comp]).stream()
      .pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxOutput) {
        try { await reader.cancel(); } catch (_e) { /* already closed */ }
        throw new Error('entry too large');
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }

  // Browser counterpart of main.js unzipEntries (zlib.inflateRawSync
  // there, DecompressionStream here). Same contract: Map of
  // name -> bytes, one bad entry skipped, ~128MB per-entry cap.
  async function unzipEntries(buf) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const u16 = (o) => view.getUint16(o, true);
    const u32 = (o) => view.getUint32(o, true);
    // Find End Of Central Directory
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i -= 1) {
      if (u32(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 PPTX（zip）文件');
    const count = u16(eocd + 10);
    let off = u32(eocd + 16);
    const out = new Map();
    const utf8 = new TextDecoder('utf-8');
    for (let n = 0; n < count; n += 1) {
      if (off + 46 > buf.length || u32(off) !== 0x02014b50) break;
      const method = u16(off + 10);
      const compSize = u32(off + 20);
      const nameLen = u16(off + 28);
      const extraLen = u16(off + 30);
      const commentLen = u16(off + 32);
      const localOff = u32(off + 42);
      const name = utf8.decode(buf.subarray(off + 46, off + 46 + nameLen));
      try {
        if (localOff + 30 > buf.length || u32(localOff) !== 0x04034b50) {
          throw new Error('bad local header');
        }
        const lNameLen = u16(localOff + 26);
        const lExtraLen = u16(localOff + 28);
        const dataStart = localOff + 30 + lNameLen + lExtraLen;
        const comp = buf.subarray(dataStart, dataStart + compSize);
        if (method === 0) out.set(name, comp.slice());
        else if (method === 8) {
          out.set(name, await inflateRaw(comp, 128 * 1024 * 1024));
        }
        // other methods: unsupported here, entry skipped like a bad one
      } catch (_e) { /* 单个条目坏了跳过，不整份打不开 */ }
      off += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  }

  // Verbatim port of main.js parsePptx (only unzip is async and
  // Buffer -> Uint8Array / TextDecoder / chunked base64).
  async function parsePptx(buf) {
    const files = await unzipEntries(buf);
    const utf8 = new TextDecoder('utf-8');
    const get = (name) => {
      const b = files.get(name);
      return b ? utf8.decode(b) : '';
    };
    const pres = get('ppt/presentation.xml');
    const szM = pres.match(/<p:sldSz[^>]*cx="(\d+)"[^>]*cy="(\d+)"/);
    const slideW = szM ? Number(szM[1]) : 12192000;
    const slideH = szM ? Number(szM[2]) : 6858000;
    // 页序按 presentation 的 sldIdLst，不按文件名猜
    const rels = {};
    for (const m of get('ppt/_rels/presentation.xml.rels')
        .matchAll(/Id="([^"]+)"[^>]*Target="([^"]+)"/g)) rels[m[1]] = m[2];
    let slideNames = [...pres.matchAll(/<p:sldId[^>]*r:id="([^"]+)"/g)]
      .map((m) => 'ppt/' + String(rels[m[1]] || '').replace(/^\//, '')
        .replace(/^ppt\//, ''))
      .filter((n) => files.has(n));
    if (!slideNames.length) {
      slideNames = [...files.keys()]
        .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
        .sort((a, b) => Number(a.match(/(\d+)/)[1]) - Number(b.match(/(\d+)/)[1]));
    }
    const mimeOf = (name) => ({
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
      gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml',
      webp: 'image/webp', emf: '', wmf: '',
    }[String(name).split('.').pop().toLowerCase()] || '');
    let imgBudget = 80 * 1024 * 1024;
    const slides = slideNames.map((name) => {
      const xml = get(name);
      const relName = name.replace('ppt/slides/', 'ppt/slides/_rels/') + '.rels';
      const srels = {};
      for (const m of get(relName).matchAll(/Id="([^"]+)"[^>]*Target="([^"]+)"/g)) {
        srels[m[1]] = m[2];
      }
      const bgM = xml.match(/<p:bg>[\s\S]*?<a:srgbClr val="([0-9A-Fa-f]{6})"/);
      const shapes = [];
      // 按文档顺序扫 sp/pic，层叠顺序跟原稿一致
      const tokenRe = /<p:(sp|pic)>[\s\S]*?<\/p:\1>/g;
      for (const m of xml.matchAll(tokenRe)) {
        const block = m[0];
        const offM = block.match(/<a:off x="(-?\d+)" y="(-?\d+)"/);
        const extM = block.match(/<a:ext cx="(\d+)" cy="(\d+)"/);
        if (!offM || !extM) continue;
        const shape = {
          x: Number(offM[1]) / slideW, y: Number(offM[2]) / slideH,
          w: Number(extM[1]) / slideW, h: Number(extM[2]) / slideH,
        };
        if (m[1] === 'pic') {
          const rid = (block.match(/r:embed="([^"]+)"/) || [])[1];
          let target = String(srels[rid] || '').replace(/^\//, '');
          if (target.startsWith('../')) target = 'ppt/' + target.slice(3);
          else if (target && !target.startsWith('ppt/')) target = 'ppt/slides/' + target;
          const img = files.get(target);
          const mime = mimeOf(target);
          if (img && mime && img.length <= imgBudget) {
            imgBudget -= img.length;
            shape.img = 'data:' + mime + ';base64,' + bytesToBase64(img);
            shapes.push(shape);
          }
          continue;
        }
        const fillM = block.match(/<p:spPr>[\s\S]*?<a:solidFill>\s*<a:srgbClr val="([0-9A-Fa-f]{6})"/);
        if (fillM) shape.fill = '#' + fillM[1];
        const paras = [];
        for (const pm of block.matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)) {
          const runs = [];
          for (const rm of pm[1].matchAll(/<a:r>([\s\S]*?)<\/a:r>/g)) {
            const text = xmlUnescape((rm[1].match(/<a:t>([\s\S]*?)<\/a:t>/) || [])[1] || '');
            if (!text) continue;
            const rPr = (rm[1].match(/<a:rPr([^>]*)>/) || [])[1] || '';
            const sz = Number((rPr.match(/sz="(\d+)"/) || [])[1]) || 1800;
            const clr = (rm[1].match(/<a:solidFill>\s*<a:srgbClr val="([0-9A-Fa-f]{6})"/) || [])[1];
            runs.push({ text, sizePt: sz / 100, bold: /b="1"/.test(rPr),
              color: clr ? '#' + clr : '' });
          }
          if (runs.length) paras.push(runs);
        }
        if (paras.length) shape.paras = paras;
        if (shape.fill || shape.paras) shapes.push(shape);
      }
      return { bg: bgM ? '#' + bgM[1] : '#ffffff', shapes };
    });
    return { kind: 'pptx', pageCount: slides.length,
      slideW, slideH, slides };
  }

  const docCache = new Map();

  async function readDoc(filePath) {
    const raw = await invoke('read-doc-raw', [filePath]);
    if (!raw || raw.error) return raw || { error: '文档读取失败' };
    const key = String(filePath) + '|' + raw.mtimeMs + '|' + raw.size;
    if (docCache.has(key)) return docCache.get(key);
    let result;
    try {
      if (raw.kind === 'pdf' && typeof raw.pageCount === 'number') {
        // Host counted pages itself (no base64 shipped): pass through.
        result = { kind: 'pdf', pageCount: raw.pageCount };
        if (raw.pdfPath) result.pdfPath = raw.pdfPath;
      } else if (raw.kind === 'pdf') {
        result = { kind: 'pdf',
          pageCount: pdfPageCount(base64ToBytes(raw.base64)) };
        if (raw.pdfPath) result.pdfPath = raw.pdfPath;
      } else if (raw.kind === 'pptx') {
        result = await parsePptx(base64ToBytes(raw.base64));
        if (!result.pageCount) result = { error: 'PPTX 里没有读到页面' };
      } else {
        result = { error: '文档读取失败' };
      }
    } catch (e) {
      result = { error: '文档读取失败：' + String((e && e.message) || e) };
    }
    if (!result.error) {
      if (docCache.size > 8) docCache.clear();
      docCache.set(key, result);
    }
    return result;
  }

  /* ---------- program state / packaging / audio ---------- */

  function computeHostPlacements(state) {
    const L = window.PlayoutLogic;
    if (!L || typeof L.mpvPlacements !== 'function' ||
        typeof L.fileUrlToPath !== 'function') return {};
    const out = {};
    for (const id of desiredIds) {
      const d = cachedDisplays.find((x) => x && String(x.id) === String(id));
      if (!d || !d.bounds) continue;
      const placements = L.mpvPlacements(state, id,
        { width: d.bounds.width, height: d.bounds.height }) || [];
      out[id] = placements
        .map((p) => Object.assign({}, p,
          { filePath: L.fileUrlToPath(p.src) || '' }))
        .filter((p) => p.filePath);
    }
    return out;
  }

  async function packageProject(jsonText) {
    const L = window.PlayoutLogic;
    if (!L || typeof L.packageProjectData !== 'function') {
      return { error: '当前版本不支持工程打包（缺少 packageProjectData）' };
    }
    let packaged;
    try {
      packaged = L.packageProjectData(JSON.parse(jsonText));
    } catch (e) {
      return { error: (e && e.message) || String(e) };
    }
    const files = packaged && Array.isArray(packaged.files)
      ? packaged.files : [];
    return invoke('package-project',
      [JSON.stringify(packaged && packaged.project), files]);
  }

  async function readAudioFile(filePath) {
    const result = await invoke('read-audio-file', [filePath]);
    if (result == null) return null;
    if (typeof result !== 'string') return result;
    return base64ToBytes(result);
  }

  /* ---------- top-bar window drag (WebView2 has no app-region) ---------- */

  function isTopBarDragTarget(e) {
    const t = e && e.target;
    return !!(t && typeof t.closest === 'function' &&
      t.closest('.top-row') &&
      !t.closest('button,input,select,a,[data-no-drag]'));
  }
  function installTopBarDrag() {
    document.addEventListener('pointerdown', (e) => {
      if (isTopBarDragTarget(e)) send('window-drag-start');
    });
    document.addEventListener('dblclick', (e) => {
      if (isTopBarDragTarget(e)) send('window-control', ['maximize']);
    });
  }
  if (typeof document !== 'undefined' && document.addEventListener) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', installTopBarDrag);
    } else {
      installTopBarDrag();
    }
  }

  window.playout = {
    getDisplays: () => invoke('get-displays').then((displays) => {
      if (Array.isArray(displays)) cachedDisplays = displays;
      return displays;
    }),
    windowControl: (action) => send('window-control', [action]),
    onCloseRequested: (cb) => on('close-requested', cb),
    confirmClose: () => send('confirm-close'),
    onDisplaysChanged: (cb) => on('displays-changed', cb),
    syncOutputs: (enabledIds) => {
      desiredIds = Array.isArray(enabledIds) ? enabledIds.slice() : [];
      send('sync-outputs', [enabledIds]);
    },
    sendProgramState: (state) => {
      // state is a fresh object built by app.js per push; attaching
      // the placements here keeps the host free of layout logic.
      // Any failure still sends the state, with empty placements.
      let placements = {};
      try { placements = computeHostPlacements(state); }
      catch (_e) { placements = {}; }
      if (state && typeof state === 'object') {
        state._hostPlacements = placements;
      }
      send('program-state', [state]);
    },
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
    readAudioFile,
    readDoc,
    showItemInFolder: (filePath) => invoke('show-item-in-folder', [filePath]),
    saveProject: (jsonText, defaultName, existingPath) =>
      invoke('save-project', [jsonText, defaultName, existingPath || '']),
    openProject: () => invoke('open-project'),
    onOpenProjectFile: (cb) => on('open-project-file', cb),
    getPendingProject: () => invoke('get-pending-project'),
    packageProject,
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
