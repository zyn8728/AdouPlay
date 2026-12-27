'use strict';
/**
 * 纯逻辑层：不依赖 DOM / Electron，可在 Node 里直接单测（test/logic.test.js）。
 * 图层数量不设任何上限，数据模型就是普通数组。
 * v0.2：素材分组/播放列表/小工具、屏幕管理、预案分组/主KV、播放/结束模式、
 * 时间裁剪、画面裁剪、工程迁移（v0.1 -> v0.2）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PlayoutLogic = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  let seq = 0;
  function uid(prefix) {
    seq += 1;
    return (prefix || 'id') + '-' + Date.now().toString(36) + '-' + seq.toString(36) +
      Math.random().toString(36).slice(2, 7);
  }

  function clone(obj) {
    // 畸形工程可能带循环引用/BigInt：JSON 克隆会直接抛错打不开工程。
    // 这里做带祖先集的深克隆，循环处断开为 null，其余语义同 JSON。
    const seen = new Set();
    function walk(v) {
      if (v === null || typeof v !== 'object') {
        return typeof v === 'bigint' ? Number(v) : v;
      }
      if (seen.has(v)) return null;
      seen.add(v);
      let out;
      if (Array.isArray(v)) {
        out = v.map(walk);
      } else {
        out = {};
        Object.keys(v).forEach((k) => {
          if (typeof v[k] !== 'function' && typeof v[k] !== 'undefined') {
            out[k] = walk(v[k]);
          }
        });
      }
      seen.delete(v);
      return out;
    }
    return walk(obj);
  }
  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function finNum(v, fallback) {
    const n = Number(v);
    return Number.isFinite(n) ? n : (fallback || 0);
  }
  function clampNum(v, min, max, fallback) {
    return Math.max(min, Math.min(max, finNum(v, fallback)));
  }
  function strOr(v, fallback) {
    return typeof v === 'string' ? v : (fallback || '');
  }
  /** 图层换新 id 后重映射 cloneOf：指向同场景源图层的新 id；
      源不在本场景/自克隆/成环的 stale cloneOf 直接去掉变独立图层，
      不能再指着旧场景的 id（会误认成别的预案的源、或永远等不到源）。 */
  function remapCloneOf(layers, oldIds) {
    const firstNewByOld = new Map();
    (layers || []).forEach((l, i) => {
      const old = oldIds ? oldIds[i] : l.id;
      if (old != null && old !== '' && !firstNewByOld.has(String(old))) {
        firstNewByOld.set(String(old), l.id);
      }
    });
    (layers || []).forEach((l) => {
      if (!l.cloneOf) return;
      const mapped = firstNewByOld.get(String(l.cloneOf));
      if (mapped && mapped !== l.id) l.cloneOf = mapped;
      else delete l.cloneOf;
    });
    // 克隆的克隆归一到根源；成环断开
    const byId = new Map((layers || []).map((l) => [l.id, l]));
    (layers || []).forEach((l) => {
      if (!l.cloneOf) return;
      const visited = new Set([l.id]);
      let cur = byId.get(l.cloneOf);
      while (cur && cur.cloneOf && !visited.has(cur.id)) {
        visited.add(cur.id);
        cur = byId.get(cur.cloneOf);
      }
      if (!cur || visited.has(cur.id)) delete l.cloneOf;
      else l.cloneOf = cur.id;
    });
  }
  /** 列表 id 去重：缺失/非字符串/重复的换新 id（首个保留，
      外部引用按首个解释），返回处理后的列表。 */
  function dedupeIds(list, prefix) {
    const seen = new Set();
    (list || []).forEach((item) => {
      if (!isObj(item)) return;
      if (typeof item.id !== 'string' || !item.id || seen.has(item.id)) {
        item.id = uid(prefix || 'id');
      }
      seen.add(item.id);
    });
    return list;
  }

  const BLEND_MODES = ['normal', 'screen', 'multiply', 'overlay', 'lighten', 'darken', 'difference'];
  const FIT_MODES = ['cover', 'contain', 'fill'];
  const PLAY_MODES = ['loop', 'once', 'times', 'duration'];
  const END_MODES = ['freeze', 'hide', 'black', 'nextCue'];
  // 清单112：图层播完/到时动作（预案级播完动作已删，清单113）
  const LAYER_END_ACTIONS = ['loop', 'freeze', 'next', 'goto'];
  const WIDGET_KINDS = ['subtitle', 'clock', 'countdown', 'countup'];


  /** 清单112 图层播完动作归一化：优先 endAction，旧工程按
      playMode/endMode 推导（loop->循环，nextCue->切下一个，其余定格）。
      返回 {type,targetId}，不修改入参。 */
  /** 是否真循环：playMode 与 endAction 必须一致。
      times/duration/once 下残留的 endAction=loop 不能让它无限循环
      （次数/时长到了就该停）；图片停留循环不走 playMode，单独放行。 */
  function layerLoops(layer) {
    const l = layer || {};
    if (l.type === 'image') {
      return !!(l.endAction && l.endAction.type === 'loop');
    }
    const mode = l.playMode || (l.loop === false ? 'once' : 'loop');
    if (mode !== 'loop') return false;
    if (l.endAction && LAYER_END_ACTIONS.includes(l.endAction.type)) {
      return l.endAction.type === 'loop';
    }
    return true;
  }
  function normalizeLayerEndAction(layer) {
    const l = layer || {};
    const ea = l.endAction;
    if (ea && LAYER_END_ACTIONS.includes(ea.type)) {
      // playMode=times/duration/once 与 endAction=loop 冲突时以
      // playMode 为准降为定格，否则播指定次数/时长永远停不下来
      if (ea.type === 'loop' && l.type !== 'image' &&
          l.playMode && l.playMode !== 'loop') {
        return { type: 'freeze', targetId: '' };
      }
      return { type: ea.type, targetId: strOr(ea.targetId, '') };
    }
    if (l.playMode === 'loop' || (l.playMode == null && l.loop !== false)) {
      // 图片没有播放模式概念：默认定格，不默认循环跳转
      if (l.type === 'image') return { type: 'freeze', targetId: '' };
      return { type: 'loop', targetId: '' };
    }
    if (l.endMode === 'nextCue') return { type: 'next', targetId: '' };
    return { type: 'freeze', targetId: '' };
  }
  function layerEndAction(layer) { return normalizeLayerEndAction(layer); }
  /** 设置图层播完动作并同步旧字段（渲染决策/旧工程兼容） */
  function setLayerEndAction(layer, type, targetId) {
    if (!layer || !LAYER_END_ACTIONS.includes(type)) return null;
    layer.endAction = { type: type, targetId: targetId || '' };
    if (type === 'loop') {
      if (layer.type !== 'image') { layer.playMode = 'loop'; layer.loop = true; }
      layer.endMode = 'freeze';
    } else {
      if (layer.playMode === 'loop') layer.playMode = 'once';
      layer.loop = false;
      layer.endMode = (type === 'next' || type === 'goto') ? 'nextCue' : 'freeze';
    }
    return layer.endAction;
  }

  const LAYER_TYPES = ['video', 'image', 'color', 'text', 'playlist',
    'widget', 'pdf', 'audio', 'web'];
  const ADJUST_EXTRA_KEYS = ['exposure', 'brilliance', 'highlights',
    'shadows', 'blackPoint', 'vibrance', 'temperature', 'tint',
    'sharpness', 'definition', 'noise', 'vignette'];
  /** 畸形字段清洗（createLayer/normalizeLayer 共用）：数值非有限、
      字符串是对象、布尔是字符串等一律回默认值，渲染层不再拿到 NaN。 */
  function sanitizeLayerFields(layer) {
    if (typeof layer.id !== 'string' || !layer.id) layer.id = uid('layer');
    if (!LAYER_TYPES.includes(layer.type)) layer.type = 'color';
    layer.name = strOr(layer.name, '图层') || '图层';
    layer.src = strOr(layer.src, '');
    layer.mediaId = strOr(layer.mediaId, '');
    layer.url = strOr(layer.url, '');
    if (typeof layer.cloneOf !== 'string' || !layer.cloneOf ||
        layer.cloneOf === layer.id) delete layer.cloneOf;
    layer.x = finNum(layer.x, 0);
    layer.y = finNum(layer.y, 0);
    layer.width = Math.max(1, finNum(layer.width, 1920));
    layer.height = Math.max(1, finNum(layer.height, 1080));
    layer.opacity = clampNum(layer.opacity, 0, 1, 1);
    layer.rotation = finNum(layer.rotation, 0);
    layer.visible = layer.visible !== false;
    layer.locked = layer.locked === true;
    layer.playing = layer.playing !== false;
    layer.muted = layer.muted !== false;
    layer.volume = clampNum(layer.volume, 0, 1, 1);
    if (!BLEND_MODES.includes(layer.blend)) layer.blend = 'normal';
    layer.brightness = clampNum(layer.brightness, 0, 4, 1);
    layer.contrast = clampNum(layer.contrast, 0, 4, 1);
    layer.saturation = clampNum(layer.saturation, 0, 4, 1);
    layer.feather = clampNum(layer.feather, 0, 100, 0);
    // 苹果式「调整」17 项新增 12 项（其余 5 项用旧字段兼容）：
    // 值一律 -100..100，0 = 原样，旧工程没有 adjust 时全 0 不变样。
    var adj = isObj(layer.adjust) ? layer.adjust : {};
    layer.adjust = {};
    ADJUST_EXTRA_KEYS.forEach(function (k) {
      layer.adjust[k] = clampNum(adj[k], -100, 100, 0);
    });
    layer.alphaEnabled = layer.alphaEnabled !== false;
    layer.keepAspect = layer.keepAspect === true;
    layer.fitManual = layer.fitManual === true;
    layer.cropStretch = layer.cropStretch !== false;
    layer.color = strOr(layer.color, '#1d4ed8');
    layer.color2 = strOr(layer.color2, '');
    layer.text = strOr(layer.text, '');
    layer.fontSize = Math.max(1, finNum(layer.fontSize, 96));
    layer.fontColor = strOr(layer.fontColor, '#ffffff');
    layer.fontWeight = strOr(layer.fontWeight, '700');
    layer.fontFamily = strOr(layer.fontFamily, '');
    layer.bgColor = strOr(layer.bgColor, '#000000');
    layer.bgOpacity = clampNum(layer.bgOpacity, 0, 1, 0);
    if (!['left', 'center', 'right'].includes(layer.align)) layer.align = 'center';
    if (!WIDGET_KINDS.includes(layer.widgetKind)) layer.widgetKind = 'subtitle';
    layer.scroll = layer.scroll === true;
    layer.scrollSec = Math.max(1, finNum(layer.scrollSec, 12));
    layer.showDate = layer.showDate === true;
    layer.countdownSec = Math.max(0, finNum(layer.countdownSec, 300));
    layer.countdownEndsAt = Math.max(0, finNum(layer.countdownEndsAt, 0));
    layer.countdownRemainingSec = layer.countdownRemainingSec == null
      ? null : Math.max(0, finNum(layer.countdownRemainingSec, 0));
    layer.countupStartedAt = Math.max(0, finNum(layer.countupStartedAt, 0));
    layer.countupElapsedSec = Math.max(0, finNum(layer.countupElapsedSec, 0));
    layer.trimIn = Math.max(0, finNum(layer.trimIn, 0));
    layer.trimOut = Math.max(0, finNum(layer.trimOut, 0));
    if (layer.trimOut > 0 && layer.trimOut <= layer.trimIn) layer.trimOut = 0;
    layer.restartOnTake = layer.restartOnTake !== false;
    layer.showOnCanvas = layer.showOnCanvas === true;
    layer.staySec = Math.max(0, Math.round(finNum(layer.staySec, 0)));
    layer.playTimes = Math.max(1, Math.floor(finNum(layer.playTimes, 1)) || 1);
    layer.playDurationSec = Math.max(0, finNum(layer.playDurationSec, 0));
    layer.pdfPage = Math.max(1, Math.floor(finNum(layer.pdfPage, 1)) || 1);
    layer.pageCount = Math.max(0, Math.floor(finNum(layer.pageCount, 0)) || 0);
    if (layer.pageCount > 0) layer.pdfPage = Math.min(layer.pdfPage, layer.pageCount);
    const crop = isObj(layer.crop) ? layer.crop : {};
    layer.crop = {
      left: Math.max(0, finNum(crop.left, 0)),
      top: Math.max(0, finNum(crop.top, 0)),
      right: Math.max(0, finNum(crop.right, 0)),
      bottom: Math.max(0, finNum(crop.bottom, 0)),
    };
    layer.items = (Array.isArray(layer.items) ? layer.items : [])
      .filter(isObj)
      .map((item) => ({
        src: strOr(item.src, ''),
        type: item.type === 'image' ? 'image' : 'video',
        name: strOr(item.name, '素材'),
        duration: Math.max(0, finNum(item.duration, 0)),
      }));
    return layer;
  }

  /** 新建图层。type: video | image | color | text | playlist | widget | pdf | audio（音乐）| web（网页） */
  function createLayer(type, canvas, partial) {
    const w = Math.max(1, finNum(canvas && canvas.width, 1920));
    const h = Math.max(1, finNum(canvas && canvas.height, 1080));
    partial = isObj(partial) ? partial : {};
    const base = {
      id: uid('layer'),
      type: type,
      name: {
        video: '视频图层', image: '图片图层', color: '色块图层', text: '文字图层',
        playlist: '播放列表', widget: '小工具', pdf: 'PDF图层', audio: '音乐图层', web: '网页图层',
      }[type] || '图层',
      src: '',            // file:// URL（video/image）
      mediaId: '',        // 来源素材 id（可空）
      x: Math.round(w * 0.1),
      y: Math.round(h * 0.1),
      width: Math.round(w * 0.8),
      height: Math.round(h * 0.8),
      opacity: 1,
      rotation: 0,
      visible: true,
      locked: false,
      blend: 'normal',
      fit: 'fill', // v0.5.0 Zhang 定：默认拉伸铺满，不裁剪画面
      fitManual: false, // 用户手动改过填充方式才为 true，旧工程 cover 视为旧默认迁移为拉伸
      keepAspect: false,
      // 效果
      brightness: 1,
      contrast: 1,
      saturation: 1,
      feather: 0,          // 清单139 羽化 0~100
      adjust: { exposure: 0, brilliance: 0, highlights: 0, shadows: 0,
        blackPoint: 0, vibrance: 0, temperature: 0, tint: 0,
        sharpness: 0, definition: 0, noise: 0, vignette: 0 },
      alphaEnabled: true,  // 清单139 启用文件透明通道
      url: '',             // 清单146 网页图层地址（src 同步保存）
      // 画面裁剪（清单91：四边像素；旧工程百分比打开时换算）
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
      cropUnit: 'px',
      cropStretch: true,
      // color 图层
      color: '#1d4ed8',
      color2: '',         // 非空则为渐变
      // text / widget 图层
      text: '双击修改文字',
      fontSize: 96,
      fontColor: '#ffffff',
      fontWeight: '700',
      fontFamily: '',        // 空 = 默认字体（FlyClock 式设置可选）
      bgColor: '#000000',    // 文字/小工具背景色
      bgOpacity: 0,          // 背景透明度 0~1（0 = 透明底，旧工程不变样）
      align: 'center',
      // video / playlist 图层
      loop: true,             // v0.1 兼容字段，与 playMode 同步（loop === playMode==='loop'）
      playMode: 'loop',       // loop 循环 | once 播一次 | times 播 N 次 | duration 播指定秒数
      playTimes: 1,           // playMode='times' 时的总播放次数
      playDurationSec: 0,     // playMode='duration' 时的总播放秒数（0 = 未设置）
      endMode: 'freeze',      // 旧字段兼容：freeze/hide/black/nextCue（界面已不用）
      endAction: null,        // 清单112 {type:loop|freeze|next|goto,targetId}，null=按旧字段推导
      staySec: 0,             // 清单112 图片停留秒数（0=不自动跳）
      pdfPage: 1,             // pdf/ppt 图层显示页码（从 1 起，三处共用这一个）
      pageCount: 0,           // 总页数（0=还没读出来）
      restartOnTake: true,    // 切换时从头播放；false = 延续进度
      trimIn: 0,              // 时间裁剪入点（秒）
      trimOut: 0,             // 时间裁剪出点（秒，0 = 到结尾）
      muted: true,       // 是否静音；主声音由 scene.soundLayerId 决定（见音频策略）
      volume: 1,
      showOnCanvas: false, // 音乐图层：是否在大屏上显示♪标记（默认只在编辑画布显示）
      playing: true,
      // playlist 图层：items = [{src,type,name,duration}]，duration 秒（视频 0 = 播完整段）
      items: [],
      // widget 图层
      widgetKind: 'subtitle', // subtitle | clock | countdown | countup
      scroll: false,          // 字幕滚动
      scrollSec: 12,          // 字幕滚动一圈秒数
      showDate: false,        // 时钟显示日期
      countdownSec: 300,      // 倒计时总秒数
      countdownEndsAt: 0,     // 倒计时结束时刻（epoch ms，0 = 未开始/已暂停）
      countdownRemainingSec: null, // 暂停时冻结的剩余秒数（null = 未暂停）
      countupStartedAt: 0,    // 正计时开始时刻（epoch ms，0 = 未开始/已暂停）
      countupElapsedSec: 0,   // 正计时已累计秒数（暂停冻结）
    };
    const layer = Object.assign(base, partial);
    layer.crop = Object.assign({ left: 0, top: 0, right: 0, bottom: 0 },
      isObj(partial.crop) ? partial.crop : {});
    // playMode / loop 兼容字段同步：给了 playMode 以它为准，只给了 loop 则反推
    if (partial.playMode) {
      if (!PLAY_MODES.includes(layer.playMode)) layer.playMode = 'loop';
    } else if (partial.loop === false) {
      layer.playMode = 'once';
    }
    if (!END_MODES.includes(layer.endMode)) layer.endMode = 'freeze';
    layer.endAction = normalizeLayerEndAction(layer);
    // endAction=next/goto/freeze 与 playMode=loop 冲突：播完动作是
    // 后设的明确意图，playMode 降为 once，不能一边跳一边循环
    if (layer.type !== 'image' && layer.playMode === 'loop' &&
        layer.endAction.type !== 'loop') {
      layer.playMode = 'once';
    }
    layer.loop = layer.playMode === 'loop';
    return sanitizeLayerFields(layer);
  }

  /** 给旧版图层补齐 v0.2 字段（不覆盖已有值） */
  function normalizeLayer(layer, canvas) {
    const src = isObj(layer) ? layer : {};
    const fresh = createLayer(
      LAYER_TYPES.includes(src.type) ? src.type : 'color', canvas);
    const out = Object.assign(fresh, src);
    out.crop = Object.assign({ left: 0, top: 0, right: 0, bottom: 0 },
      isObj(src.crop) ? src.crop : {});
    // 尺寸先清洗，旧百分比裁切换算才不会乘出 NaN
    out.width = Math.max(1, finNum(out.width, fresh.width));
    out.height = Math.max(1, finNum(out.height, fresh.height));
    // 清单91：旧工程裁切是百分比，按图层框尺寸换算成像素，画面不变
    if (src.cropUnit !== 'px') {
      out.crop.left = Math.round(finNum(out.crop.left, 0) / 100 * out.width);
      out.crop.right = Math.round(finNum(out.crop.right, 0) / 100 * out.width);
      out.crop.top = Math.round(finNum(out.crop.top, 0) / 100 * out.height);
      out.crop.bottom = Math.round(finNum(out.crop.bottom, 0) / 100 * out.height);
    }
    out.cropUnit = 'px';
    if (!src.playMode) out.playMode = src.loop === false ? 'once' : 'loop';
    if (!PLAY_MODES.includes(out.playMode)) out.playMode = 'loop';
    if (!END_MODES.includes(out.endMode)) out.endMode = 'freeze';
    out.endAction = normalizeLayerEndAction(out);
    if (out.type !== 'image' && out.playMode === 'loop' &&
        out.endAction.type !== 'loop') {
      out.playMode = 'once';
    }
    out.loop = out.playMode === 'loop';
    sanitizeLayerFields(out);
    if (out.type === 'web') { out.url = normalizeWebUrl(out.url || out.src || ''); out.src = out.url; }
    // v0.5.0：没手动改过填充方式的图层一律拉伸铺满（旧默认 cover 会裁掉画面两侧）
    if (src.fitManual !== true) out.fit = 'fill';
    // v0.6.0：保持比例 = 画面在框内完整显示（contain），不动图层框
    if (out.keepAspect) out.fit = 'contain';
    if (!FIT_MODES.includes(out.fit)) out.fit = 'fill';
    return out;
  }

  function createScene(name, layers, partial) {
    return Object.assign(
      { id: uid('scene'), name: name || '新预案', layers: layers || [], groupId: '', isMainKV: false },
      partial || {}
    );
  }

  /** 复制场景：图层换新 id，避免与原场景互相干扰 */
  function duplicateScene(scene, nameSuffix) {
    const src = isObj(scene) ? scene : {};
    const copy = clone(src);
    copy.id = uid('scene');
    copy.name = strOr(src.name, '新预案') +
      (nameSuffix === undefined ? ' 副本' : nameSuffix);
    copy.layers = (Array.isArray(copy.layers) ? copy.layers : [])
      .filter(isObj);
    const oldIds = copy.layers.map((l) => l.id);
    copy.layers.forEach((l) => { l.id = uid('layer'); });
    remapCloneOf(copy.layers, oldIds);
    if (copy.soundLayerId) {
      const i = oldIds.indexOf(copy.soundLayerId);
      copy.soundLayerId = i >= 0 ? copy.layers[i].id : undefined;
    }
    return copy;
  }

  function moveLayer(layers, layerId, dir) {
    const i = layers.findIndex((l) => l.id === layerId);
    if (i < 0) return false;
    const j = i + dir;
    if (j < 0 || j >= layers.length) return false;
    const tmp = layers[i];
    layers[i] = layers[j];
    layers[j] = tmp;
    return true;
  }

  /** 层级：置顶 / 置底 */
  function moveLayerToEdge(layers, layerId, edge) {
    const i = layers.findIndex((l) => l.id === layerId);
    if (i < 0) return false;
    const [layer] = layers.splice(i, 1);
    if (edge === 'top') layers.push(layer);
    else layers.unshift(layer);
    return true;
  }

  function duplicateLayer(layers, layerId) {
    if (!Array.isArray(layers)) return null;
    const i = layers.findIndex((l) => l && l.id === layerId);
    if (i < 0) return null;
    const copy = clone(layers[i]);
    copy.id = uid('layer');
    // 清单156 克隆：共用源图层同一份解码/进度，100%同步；
    // 分开拖入同文件没有 cloneOf，仍是独立实例。克隆的克隆指回根源，
    // 根源已不在本场景时指回被克隆的这一层，不能指着 stale id。
    const rootId = layers[i].cloneOf;
    copy.cloneOf = (rootId && rootId !== layers[i].id &&
      layers.some((l) => l && l.id === rootId)) ? rootId : layers[i].id;
    copy.name = strOr(layers[i].name, '图层') + ' 克隆';
    copy.x = finNum(copy.x, 0) + 40;
    copy.y = finNum(copy.y, 0) + 40;
    layers.splice(i + 1, 0, copy);
    return copy;
  }

  /** 把输出区域夹回画布范围内，并保证宽高至少 16px */
  function clampRegion(region, canvas) {
    const r = isObj(region) ? region : {};
    const c = normalizeCanvas(canvas);
    const width = Math.max(16, Math.min(finNum(r.width, c.width), c.width));
    const height = Math.max(16, Math.min(finNum(r.height, c.height), c.height));
    return {
      x: Math.max(0, Math.min(finNum(r.x, 0), c.width - width)),
      y: Math.max(0, Math.min(finNum(r.y, 0), c.height - height)),
      width: width,
      height: height,
    };
  }

  function splitRegion(canvas, count, index) {
    const n = Math.max(1, count);
    const w = canvas.width / n;
    return {
      x: Math.round(index * w),
      y: 0,
      width: Math.round((index + 1) * w) - Math.round(index * w),
      height: canvas.height,
    };
  }

  function fullRegion(canvas) {
    return { x: 0, y: 0, width: canvas.width, height: canvas.height };
  }

  /**
   * 计算输出窗口里主画布的变换：让 region 正好铺满 viewport。
   * fillMode: 'stretch' 拉伸铺满；'contain' 等比缩放、留黑边。
   * viewport 可带 x/y，默认 0。
   */
  function outputTransform(region, viewport, fillMode) {
    const vx = viewport.x || 0;
    const vy = viewport.y || 0;
    if (fillMode === 'contain') {
      const s = Math.min(viewport.width / region.width, viewport.height / region.height);
      return {
        scaleX: s,
        scaleY: s,
        offsetX: vx + (viewport.width - region.width * s) / 2 - region.x * s,
        offsetY: vy + (viewport.height - region.height * s) / 2 - region.y * s,
      };
    }
    const sx = viewport.width / region.width;
    const sy = viewport.height / region.height;
    return { scaleX: sx, scaleY: sy, offsetX: vx - region.x * sx, offsetY: vy - region.y * sy };
  }

  /* ---------------- 屏幕管理（显示器 + 屏幕） ---------------- */

  /** 屏幕配色（保留兼容；界面统一橙色描边） */
  const SCREEN_COLORS = [
    '#e86a2a', '#2a9de8', '#58a832', '#a832c9',
    '#e8c832', '#e8326a', '#32c9b8', '#7a8a99',
  ];
  function screenColor(index) {
    const i = Math.abs(Math.floor(index) || 0) % SCREEN_COLORS.length;
    return SCREEN_COLORS[i];
  }
  function cleanRect(rect, fallback) {
    const r = isObj(rect) ? rect : {};
    const f = isObj(fallback) ? fallback
      : { x: 0, y: 0, width: 1920, height: 1080 };
    const fw = Math.max(16, finNum(f.width, 1920));
    const fh = Math.max(16, finNum(f.height, 1080));
    return {
      x: Math.round(finNum(r.x, finNum(f.x, 0))),
      y: Math.round(finNum(r.y, finNum(f.y, 0))),
      width: Math.max(16, Math.round(finNum(r.width, fw) || fw)),
      height: Math.max(16, Math.round(finNum(r.height, fh) || fh)),
    };
  }
  /**
   * v0.3.3 屏幕管理数据模型（原版模型）：
   *   displayPorts[] 显示器：{id,name,outputId(显卡输出 display id 或 null=无),
   *     x,y,width,height（映射平面坐标）,visible}
   *   screens[] 屏幕：{id,name,loadRect（映射平面：压在哪些显示器上）,
   *     layoutRect（实际布局/画布坐标：从画布哪块取画）,rotation,z}
   * v0.6.0：loadRect（映射）与 layoutRect（实际布局）完全独立，
   * 调右边布局不改左边映射，反之亦然；取画按比例换算。
   */
  function normalizeDisplayPort(port, index) {
    const src = isObj(port) ? port : {};
    // v0.8.0 Zhang 定版：实体叫「显示器 1/2」，本身不能映射，
    // 分辨率是多少就是多少（resolutionWidth/Height，只读）；
    // 可改的是「物理尺寸」= 在该显示器上显示的画布大小
    // （physicalWidth/Height，与 width/height 同步，映射平面坐标）。
    let name = strOr(src.name, '') || ('显示器 ' + ((index || 0) + 1));
    const legacy = /^显示口\s*(\d+)$/.exec(name);
    if (legacy) name = '显示器 ' + legacy[1];
    const width = Math.max(16, Math.round(
      Number(src.physicalWidth != null ? src.physicalWidth : src.width) || 1920));
    const height = Math.max(16, Math.round(
      Number(src.physicalHeight != null ? src.physicalHeight : src.height) || 1080));
    return {
      id: (typeof src.id === 'string' && src.id) ? src.id : uid('port'),
      name: name,
      outputId: src.outputId == null || src.outputId === ''
        ? null : String(src.outputId),
      x: Math.round(Number(src.x) || 0),
      y: Math.round(Number(src.y) || 0),
      width: width,
      height: height,
      physicalWidth: width,
      physicalHeight: height,
      resolutionWidth: Math.max(16, Math.round(
        Number(src.resolutionWidth) || width)),
      resolutionHeight: Math.max(16, Math.round(
        Number(src.resolutionHeight) || height)),
      visible: src.visible !== false,
      autoDetected: src.autoDetected === true,
    };
  }
  /** 改显示器物理尺寸（显示的画布大小），分辨率不动 */
  function setPortPhysicalSize(port, width, height) {
    if (!port) return port;
    if (width != null) port.width = Math.max(16, Math.round(width));
    if (height != null) port.height = Math.max(16, Math.round(height));
    port.physicalWidth = port.width;
    port.physicalHeight = port.height;
    return port;
  }
  function createDisplayPort(partial, index) {
    return normalizeDisplayPort(partial || {}, index);
  }
  function portRect(port) {
    return { x: port.x, y: port.y, width: port.width, height: port.height };
  }
  function normalizeScreen(screen, index) {
    const src = isObj(screen) ? screen : {};
    // v0.8.0 Zhang 定版：左边 loadRect = 屏幕映射到显示器上占的位置/块；
    // 右边 layoutRect = 实际舞台的样子/大小。左右各改各的、互不影响
    // （撤销 v0.7.0 尺寸绑定），画面按对应比例缩放。
    const load = cleanRect(src.loadRect || src.outputRect);
    const layout = cleanRect(src.layoutRect || src.mapRect || src.canvasRegion, load);
    let name = strOr(src.name, '') || ('屏幕 ' + ((index || 0) + 1));
    const legacyName = /^虚拟屏\s*(\d+)$/.exec(name);
    if (legacyName) name = '屏幕 ' + legacyName[1];
    return {
      id: (typeof src.id === 'string' && src.id) ? src.id : uid('screen'),
      name: name,
      loadRect: load,
      layoutRect: layout,
      rotation: finNum(src.rotation, 0),
      z: finNum(src.z, index || 0),
    };
  }
  function createScreen(partial, index) {
    return normalizeScreen(partial || {}, index);
  }
  /** 规范化（左右独立，不做尺寸同步） */
  function syncScreenRects(screen) {
    if (!screen) return screen;
    const n = normalizeScreen(screen, screen.z || 0);
    screen.name = n.name;
    screen.loadRect = n.loadRect;
    screen.layoutRect = n.layoutRect;
    if (screen.rotation == null) screen.rotation = 0;
    return screen;
  }
  /** 两个矩形的交集，无交集返回 null */
  function rectIntersection(a, b) {
    if (!a || !b) return null;
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.width, b.x + b.width);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    if (right <= x || bottom <= y) return null;
    return { x: x, y: y, width: right - x, height: bottom - y };
  }
  /** 屏幕是否压在任意显示器上（已映射） */
  function screenIsMapped(screen, ports) {
    return (ports || []).some((port) =>
      rectIntersection(screen.loadRect, portRect(port)));
  }
  /** 屏幕旋转后的实际占位框（包围盒）：中心不变，90° 时宽高互换。
      参数面板的位置/尺寸显示的就是这个框，与画面一致（v0.7.0）。 */
  function screenFootprint(screen) {
    const r = screen.layoutRect;
    const rad = (Number(screen.rotation) || 0) * Math.PI / 180;
    const c = Math.abs(Math.cos(rad));
    const sn = Math.abs(Math.sin(rad));
    const w = Math.round(r.width * c + r.height * sn);
    const h = Math.round(r.width * sn + r.height * c);
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    return { x: Math.round(cx - w / 2), y: Math.round(cy - h / 2),
      width: w, height: h };
  }
  /** 按占位框改屏幕：位置改中心；尺寸在 90° 整数倍时换算回映射尺寸
      并同步左右（任意角度尺寸为包围盒，只改位置不反推尺寸）。 */
  function setScreenFootprint(screen, fp) {
    if (!screen || !fp) return screen;
    const cur = screenFootprint(screen);
    const cx = (fp.x != null ? fp.x : cur.x) +
      (fp.width != null ? fp.width : cur.width) / 2;
    const cy = (fp.y != null ? fp.y : cur.y) +
      (fp.height != null ? fp.height : cur.height) / 2;
    const rot = ((Math.round((Number(screen.rotation) || 0) / 90) % 4) + 4) % 4;
    const quarter = rot % 2 === 1 &&
      Math.abs(((Number(screen.rotation) || 0) % 90 + 90) % 90) < 0.001;
    if (fp.width != null || fp.height != null) {
      const fw = Math.max(16, Math.round(fp.width != null ? fp.width : cur.width));
      const fh = Math.max(16, Math.round(fp.height != null ? fp.height : cur.height));
      // 只改右边实际舞台大小，左边映射块纹丝不动
      if (quarter) {
        screen.layoutRect.width = fh;
        screen.layoutRect.height = fw;
      } else if (rot % 2 === 0) {
        screen.layoutRect.width = fw;
        screen.layoutRect.height = fh;
      }
    }
    screen.layoutRect.x = Math.round(cx - screen.layoutRect.width / 2);
    screen.layoutRect.y = Math.round(cy - screen.layoutRect.height / 2);
    return screen;
  }
  /** v0.8.0：左右独立，尺寸不再同步（保留函数兼容旧调用）。 */
  function syncScreenSize(screen, _from) {
    return screen;
  }
  /** 全部屏幕布局占位的包围盒（无屏幕返回 null） */
  function layoutBounds(screens) {
    if (!screens || !screens.length) return null;
    let minX = Infinity, minY = Infinity, maxR = -Infinity, maxB = -Infinity;
    screens.forEach((sc) => {
      const f = screenFootprint(sc);
      minX = Math.min(minX, f.x); minY = Math.min(minY, f.y);
      maxR = Math.max(maxR, f.x + f.width);
      maxB = Math.max(maxB, f.y + f.height);
    });
    return { x: minX, y: minY, width: maxR - minX, height: maxB - minY };
  }
  /** 画布要覆盖虚拟布局所需的范围：画布矩形 ∪ 布局包围盒 */
  function canvasCoveringLayout(canvas, screens) {
    const cx = Math.round(Number(canvas && canvas.x) || 0);
    const cy = Math.round(Number(canvas && canvas.y) || 0);
    const b = layoutBounds(screens);
    if (!b) return { x: cx, y: cy, width: canvas.width, height: canvas.height };
    const x = Math.min(cx, b.x);
    const y = Math.min(cy, b.y);
    return { x: x, y: y,
      width: Math.max(cx + canvas.width, b.x + b.width) - x,
      height: Math.max(cy + canvas.height, b.y + b.height) - y };
  }
  /** 清单97：画布贴合剩余屏幕范围（删屏不留黑块）；只改画布范围，
      不动图层/已保存预案。无屏幕保持原画布。 */
  function canvasFittingLayout(canvas, screens) {
    const b = layoutBounds(screens);
    if (!b) return normalizeCanvas(canvas);
    const x = Math.min(0, b.x);
    const y = Math.min(0, b.y);
    return { x: x, y: y,
      width: Math.max(64, b.x + b.width - x),
      height: Math.max(64, b.y + b.height - y) };
  }
  /** 画布矩形规范化：位置 x/y + 大小（v0.8.0 位置也能调） */
  function normalizeCanvas(canvas) {
    const c = isObj(canvas) ? canvas : {};
    return {
      x: Math.round(finNum(c.x, 0)),
      y: Math.round(finNum(c.y, 0)),
      width: Math.max(64, Math.round(finNum(c.width, 1920) || 1920)),
      height: Math.max(64, Math.round(finNum(c.height, 1080) || 1080)),
    };
  }
  /** 屏幕编排问题清单（UI 明确提示用）：未映射/映射超出显示器/布局超出画布 */
  function screenWarnings(screen, ports, canvas) {
    const out = [];
    if (!screenIsMapped(screen, ports)) out.push('未映射：没压在任何显示器上，不会播出');
    const load = screen.loadRect;
    const covered = (ports || []).some((port) => {
      const pr = portRect(port);
      return load.x >= pr.x && load.y >= pr.y &&
        load.x + load.width <= pr.x + pr.width &&
        load.y + load.height <= pr.y + pr.height;
    });
    const spans = (ports || []).filter((port) =>
      rectIntersection(load, portRect(port))).length;
    if (screenIsMapped(screen, ports) && !covered && spans < 2) {
      out.push('映射块有一部分超出显示器，超出的部分不会显示');
    }
    if (canvas) {
      const f = screenFootprint(screen);
      const cx = Number(canvas.x) || 0;
      const cy = Number(canvas.y) || 0;
      if (f.x < cx || f.y < cy || f.x + f.width > cx + canvas.width ||
          f.y + f.height > cy + canvas.height) {
        out.push('实际舞台超出画布，点「应用」画布会自动扩到覆盖舞台，叠在显示器上就能显示');
      }
    }
    return out;
  }
  /** 清单122：已映射到任一显示器的屏幕（显示给输出/回显的那部分）。
      未映射的屏幕不进回显包围盒，否则回显被它撑宽、已映射画面
      偏到一侧留黑边，与显示器实际画面不统一。无映射时退回全部。 */
  function mappedScreens(screens, ports) {
    const mapped = (screens || []).filter((sc) =>
      (ports || []).some((port) => rectIntersection(sc.loadRect, portRect(port))));
    return mapped.length ? mapped : (screens || []).slice();
  }
  /** 某显卡输出已被哪个显示器绑定（excludePortId 排除自身），无则 null */
  function portBoundToOutput(ports, outputId, excludePortId) {
    if (outputId == null || outputId === '') return null;
    return (ports || []).find((port) =>
      String(port.outputId) === String(outputId) &&
      port.id !== excludePortId) || null;
  }
  /**
   * 一块屏幕在一个显示器上的输出切片：
   *   交集 = loadRect ∩ 显示器矩形（映射平面）
   *   dest = 交集换算到输出窗口像素（显示器尺寸 -> 输出分辨率等比缩放）
   *   source = 交集在 loadRect 中的比例位置换算到 layoutRect（画布坐标）
   * 无交集返回 null。outputSize 缺省用显示器尺寸（1:1）。
   */
  function screenPortSlice(screen, port, outputSize, canvas) {
    const inter = rectIntersection(screen.loadRect, portRect(port));
    if (!inter) return null;
    const out = outputSize || { width: port.width, height: port.height };
    const sx = out.width / port.width;
    const sy = out.height / port.height;
    const load = screen.loadRect;
    const layout = screen.layoutRect;
    return {
      intersection: inter,
      dest: {
        x: (inter.x - port.x) * sx,
        y: (inter.y - port.y) * sy,
        width: inter.width * sx,
        height: inter.height * sy,
      },
      source: {
        x: layout.x - (Number(canvas && canvas.x) || 0) +
          (inter.x - load.x) / load.width * layout.width,
        y: layout.y - (Number(canvas && canvas.y) || 0) +
          (inter.y - load.y) / load.height * layout.height,
        width: inter.width / load.width * layout.width,
        height: inter.height / load.height * layout.height,
      },
    };
  }
  /**
   * 切片在输出窗口里的 stage 变换（CSS transform，transform-origin 0 0）：
   * 把 source 区域铺满 dest，并按屏幕旋转角反向旋转取画。
   * 90° 整数倍精确；任意角度为最佳努力（旋转后可能露边/裁切）。
   */
  function sliceTransform(source, dest, rotation) {
    const rot = Number(rotation) || 0;
    const quarter = ((Math.round(rot / 90) % 2) + 2) % 2 === 1 &&
      Math.abs(rot % 90) < 0.001;
    const scaleX = (quarter ? dest.height : dest.width) / source.width;
    const scaleY = (quarter ? dest.width : dest.height) / source.height;
    const cx = source.x + source.width / 2;
    const cy = source.y + source.height / 2;
    const transform =
      'translate(' + (dest.x + dest.width / 2) + 'px,' +
        (dest.y + dest.height / 2) + 'px)' +
      (rot ? ' rotate(' + (-rot) + 'deg)' : '') +
      ' scale(' + scaleX + ',' + scaleY + ')' +
      ' translate(' + (-cx) + 'px,' + (-cy) + 'px)';
    return { transform: transform, scaleX: scaleX, scaleY: scaleY };
  }
  /** 下一个不重名的「前缀 N」 */
  function nextNumberedName(items, prefix) {
    let n = (items || []).length + 1;
    while ((items || []).some((it) => it.name === prefix + ' ' + n)) n += 1;
    return prefix + ' ' + n;
  }
  /**
   * v0.3.2 及以前的 screens（displayId+loadRect+mapRect）迁移为
   * 显示器 + 屏幕：按 displayId 分组建显示器（横排平铺，尺寸取该口
   * 全部 loadRect 的包围盒），屏幕 loadRect 平移到映射平面，
   * layoutRect = 旧 mapRect；「虚拟屏 N」改名「屏幕 N」，自定义名保留。
   * 某显示设备上旧屏全部未启用时，新显示器不绑输出（避免突然播出）。
   */
  function migrateLegacyScreens(legacyScreens, canvas) {
    const groups = [];
    const byDisplay = new Map();
    (legacyScreens || []).forEach((raw) => {
      const key = raw && raw.displayId != null ? String(raw.displayId) : '';
      if (!byDisplay.has(key)) {
        const group = { displayId: key, screens: [] };
        byDisplay.set(key, group);
        groups.push(group);
      }
      byDisplay.get(key).screens.push(raw);
    });
    const displayPorts = [];
    const screens = [];
    let offsetX = 0;
    groups.forEach((group, gi) => {
      let boundW = 0;
      let boundH = 0;
      group.screens.forEach((raw) => {
        const load = cleanRect(raw.loadRect || raw.outputRect);
        boundW = Math.max(boundW, load.x + load.width);
        boundH = Math.max(boundH, load.y + load.height);
      });
      boundW = Math.max(16, boundW || 1920);
      boundH = Math.max(16, boundH || 1080);
      const anyEnabled = group.screens.some((raw) => raw.enabled);
      displayPorts.push(normalizeDisplayPort({
        name: '显示器 ' + (gi + 1),
        outputId: group.displayId && anyEnabled ? group.displayId : null,
        x: offsetX, y: 0, width: boundW, height: boundH, visible: true,
      }, gi));
      group.screens.forEach((raw) => {
        const load = cleanRect(raw.loadRect || raw.outputRect);
        screens.push(normalizeScreen({
          id: raw.id,
          name: raw.name,
          loadRect: { x: load.x + offsetX, y: load.y,
            width: load.width, height: load.height },
          layoutRect: cleanRect(raw.mapRect || raw.canvasRegion ||
            fullRegion(canvas || { width: 1920, height: 1080 })),
          rotation: raw.rotation || 0,
          z: raw.z,
        }, screens.length));
      });
      offsetX += boundW;
    });
    screens.sort((a, b) => (a.z || 0) - (b.z || 0));
    return { displayPorts: displayPorts, screens: screens };
  }
  /** 把矩形夹进 bounds（{width,height}，原点 0,0）内 */
  function clampRectInside(rect, bounds) {
    const width = Math.max(16, Math.min(rect.width, bounds.width));
    const height = Math.max(16, Math.min(rect.height, bounds.height));
    return {
      x: Math.max(0, Math.min(Math.round(rect.x), bounds.width - width)),
      y: Math.max(0, Math.min(Math.round(rect.y), bounds.height - height)),
      width: Math.round(width),
      height: Math.round(height),
    };
  }
  /**
   * 保持比例缩放（纯函数）：拖 handle（nw/n/ne/w/e/sw/s/se）dx/dy（画布坐标），
   * ratio = 宽/高。角拖以宽为准（高=宽/ratio）；边拖 e/w 改宽联动高，
   * n/s 改高联动宽。对边/对角锚定不动。最小边 20。
   */
  function aspectResize(orig, handle, dx, dy, ratio) {
    const r = ratio > 0 ? ratio : (orig.height > 0 ? orig.width / orig.height : 1);
    let w = orig.width;
    let h = orig.height;
    if (handle.includes('e')) w = orig.width + dx;
    if (handle.includes('w')) w = orig.width - dx;
    if (handle === 'n' || handle === 's') {
      h = handle === 's' ? orig.height + dy : orig.height - dy;
      h = Math.max(20, h);
      w = h * r;
    } else {
      w = Math.max(20, w);
      h = w / r;
      if (h < 20) { h = 20; w = h * r; }
    }
    w = Math.round(w);
    h = Math.round(h);
    return {
      x: Math.round(handle.includes('w') ? orig.x + orig.width - w : orig.x),
      y: Math.round(handle.includes('n') ? orig.y + orig.height - h : orig.y),
      width: w,
      height: h,
    };
  }
  /** 图层保持比例的比例来源：素材原始尺寸优先，否则当前图层尺寸 */
  function layerAspectRatio(layer, media) {
    if (media && media.width > 0 && media.height > 0) return media.width / media.height;
    if (layer && layer.naturalWidth > 0 && layer.naturalHeight > 0) {
      return layer.naturalWidth / layer.naturalHeight;
    }
    if (layer && layer.aspectRatio > 0) return layer.aspectRatio;
    return layer && layer.height > 0 ? layer.width / layer.height : 1;
  }

  /** 绑定到某显卡输出的显示器（无则 null） */
  function portForOutput(ports, outputId) {
    return portBoundToOutput(ports, outputId, null);
  }
  /** 某显示器上的全部输出切片（按屏幕 z 排序）：[{screen, dest, source}] */
  function slicesForPort(screens, port, outputSize, canvas) {
    return (screens || []).slice()
      .sort((a, b) => (a.z || 0) - (b.z || 0))
      .map((screen) => {
        const slice = screenPortSlice(screen, port, outputSize, canvas);
        return slice ? Object.assign({ screen: screen }, slice) : null;
      })
      .filter(Boolean);
  }


  /** v0.6.0 保持比例：只改框内画面填充方式，绝不动图层框位置/大小。
      开 = contain（原始比例完整显示、留边）；关 = fill（拉伸铺满）。 */
  function applyKeepAspect(layer, on) {
    if (!layer) return layer;
    layer.keepAspect = !!on;
    layer.fit = on ? 'contain' : 'fill';
    layer.fitManual = true;
    return layer;
  }
  /**
   * v0.6.0 屏幕管理打开时自动检测扩展显示器：非主屏显示输出逐个添加为
   * 显示器（绑定输出+尺寸、平铺在已有显示器右边）。已绑定的不重复；
   * dismissedIds 里的（用户删过的）不自动加回。返回新显示器数组（不改入参）。
   * displays 元素：{id, primary, size|bounds:{width,height}}。
   */
  function autoDetectPorts(ports, displays, dismissedIds) {
    var existing = ports || [];
    var dismissed = {};
    (dismissedIds || []).forEach(function (id) { dismissed[String(id)] = true; });
    var bound = {};
    existing.forEach(function (p) {
      if (p.outputId != null) bound[String(p.outputId)] = true;
    });
    var names = existing.slice();
    var x = existing.length
      ? Math.max.apply(null, existing.map(function (p) { return p.x + p.width; }))
      : 0;
    var y = existing.length
      ? Math.min.apply(null, existing.map(function (p) { return p.y; })) : 0;
    var added = [];
    (displays || []).forEach(function (d) {
      if (!d || d.primary) return; // 扩展显示器 = 非主屏输出
      var id = String(d.id);
      if (bound[id] || dismissed[id]) return;
      var size = d.size || d.bounds || {};
      var w = Math.max(16, Math.round(Number(size.width) || 1920));
      var h = Math.max(16, Math.round(Number(size.height) || 1080));
      var name = nextNumberedName(names, '显示器');
      var port = createDisplayPort({
        name: name, outputId: id, x: x, y: y, width: w, height: h,
        physicalWidth: w, physicalHeight: h,
        resolutionWidth: w, resolutionHeight: h,
        visible: true, autoDetected: true,
      }, names.length);
      added.push(port);
      names.push(port);
      bound[id] = true;
      x += w;
    });
    return added;
  }

  /**
   * 清单79 打开软件自动配好：根据连接显示器自动添加显示器+屏幕并映射，
   * 一打开就能播不用设置。扩展显示器优先（有扩展就不自动配主屏，
   * 避免输出盖住控制界面）；只有主屏时也配好主屏可播。
   * 用户删过的显示器（dismissedOutputs）/删过的屏幕对应输出
   * （dismissedScreenOutputs）不自动加回；已有编排不覆盖：
   * 某显示器上已有屏幕压着就不重复加屏。返回 {ports,screens,addedPorts,addedScreens}
   * 新数组（不改入参对象本身，元素为克隆/新建）。
   */
  function autoSetupDisplayScreens(ports, screens, displays,
      dismissedOutputs, dismissedScreenOutputs) {
    var outPorts = (ports || []).map(function (p) { return clone(p); });
    var outScreens = (screens || []).map(function (sc) { return clone(sc); });
    var dismissed = {};
    (dismissedOutputs || []).forEach(function (id) { dismissed[String(id)] = true; });
    var dismissedScreens = {};
    (dismissedScreenOutputs || []).forEach(function (id) {
      dismissedScreens[String(id)] = true;
    });
    var list = (displays || []).filter(Boolean);
    var extended = list.filter(function (d) { return !d.primary; });
    var targets = extended.length ? extended : list;
    var addedPorts = [];
    var addedScreens = [];
    targets.forEach(function (d) {
      var id = String(d.id);
      if (dismissed[id]) return;
      var port = outPorts.find(function (p) {
        return p.outputId != null && String(p.outputId) === id;
      });
      if (!port) {
        var size = d.size || d.bounds || {};
        var w = Math.max(16, Math.round(Number(size.width) || 1920));
        var h = Math.max(16, Math.round(Number(size.height) || 1080));
        var x = outPorts.length
          ? Math.max.apply(null, outPorts.map(function (p) { return p.x + p.width; }))
          : 0;
        var y = outPorts.length
          ? Math.min.apply(null, outPorts.map(function (p) { return p.y; })) : 0;
        port = createDisplayPort({
          name: nextNumberedName(outPorts, '显示器'), outputId: id,
          x: x, y: y, width: w, height: h,
          physicalWidth: w, physicalHeight: h,
          resolutionWidth: w, resolutionHeight: h,
          visible: true, autoDetected: true,
        }, outPorts.length);
        outPorts.push(port);
        addedPorts.push(port);
      }
      if (dismissedScreens[id]) return;
      var covered = outScreens.some(function (sc) {
        return rectIntersection(sc.loadRect, portRect(port));
      });
      if (covered) return;
      var layoutX = outScreens.length
        ? Math.max.apply(null, outScreens.map(function (sc) {
            return sc.layoutRect.x + sc.layoutRect.width;
          })) : 0;
      var screen = createScreen({
        name: nextNumberedName(outScreens, '屏幕'),
        loadRect: { x: port.x, y: port.y, width: port.width, height: port.height },
        layoutRect: { x: layoutX, y: 0, width: port.width, height: port.height },
        rotation: 0, z: outScreens.length,
      }, outScreens.length);
      outScreens.push(screen);
      addedScreens.push(screen);
    });
    return { ports: outPorts, screens: outScreens,
      addedPorts: addedPorts, addedScreens: addedScreens };
  }

  /** 清单84 音乐波形峰值：采样数据 -> buckets 个 0..1 峰值（纯函数） */
  function waveformPeaks(samples, buckets) {
    var n = Math.max(1, Math.floor(Number(buckets) || 240));
    var data = samples || [];
    var out = [];
    if (!data.length) return new Array(n).fill(0);
    var per = data.length / n;
    for (var i = 0; i < n; i += 1) {
      var start = Math.floor(i * per);
      var end = Math.max(start + 1, Math.floor((i + 1) * per));
      var peak = 0;
      for (var j = start; j < end && j < data.length; j += 1) {
        var v = Math.abs(Number(data[j]) || 0);
        if (v > peak) peak = v;
      }
      out.push(Math.min(1, peak));
    }
    return out;
  }

  /** 清单85 每预案单独音量：scene.outputVolume(0..100)，没设用 fallback */
  function presetVolumeValue(scene, fallback) {
    var v = scene ? Number(scene.outputVolume) : NaN;
    if (!Number.isFinite(v)) {
      v = Number(fallback);
      if (!Number.isFinite(v)) v = 80;
    }
    return Math.max(0, Math.min(100, Math.round(v)));
  }

  /**
   * 数字框手动输入解析：空/非法/半截输入（"-"、"1e"）返回 fallback，
   * 合法数字按 min/max 夹取并按 step 取整（step>=1 取整，<1 保留小数）。
   */
  function parseNumberInput(text, fallback, opts) {
    var o = opts || {};
    var t = String(text == null ? '' : text).trim();
    if (!t || !/^-?(\d+\.?\d*|\.\d+)$/.test(t)) return fallback;
    var v = Number(t);
    if (!Number.isFinite(v)) return fallback;
    if (o.min != null) v = Math.max(o.min, v);
    if (o.max != null) v = Math.min(o.max, v);
    var step = Number(o.step) || 1;
    if (step >= 1) v = Math.round(v);
    else v = Math.round(v / step) * step;
    return Math.round(v * 1000) / 1000;
  }

  /* ---------------- 播放列表 ---------------- */

  function createPlaylistItem(media, duration) {
    return {
      src: media.url || media.src || '',
      type: media.type === 'image' ? 'image' : 'video',
      name: media.name || '素材',
      duration: duration != null ? duration : (media.type === 'image' ? 5 : 0),
    };
  }

  /**
   * 播放列表推进（纯函数）：给定当前项与已播秒数、该项实际时长，
   * 判断是否切到下一项。itemDuration<=0 表示未知/无限（视频未设时长时由 ended 事件驱动）。
   */
  function advancePlaylist(items, state, dt, itemDuration, loop) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return { index: -1, elapsed: 0, changed: false, finished: true };
    const st = isObj(state) ? state : {};
    let index = Math.min(Math.max(Math.floor(finNum(st.index, 0)), 0),
      list.length - 1);
    let elapsed = Math.max(0, finNum(st.elapsed, 0)) +
      Math.max(0, finNum(dt, 0));
    let dur = Math.max(0, finNum(itemDuration, 0));
    let changed = false;
    // dt 很大（窗口挂起/切回来）时一次跨多项，不能一项一项慢慢追
    let guard = list.length * 4 + 4;
    while (dur > 0 && elapsed >= dur && guard > 0) {
      guard -= 1;
      elapsed -= dur;
      if (index + 1 < list.length) {
        index += 1;
        changed = true;
      } else if (loop) {
        index = 0;
        changed = true;
      } else {
        return { index: index, elapsed: dur, changed: changed, finished: true };
      }
      const next = list[index] || {};
      dur = Math.max(0, finNum(next.duration, 0)) ||
        (next.type === 'image' ? 5 : 0);
      // 下一项时长未知（视频播完整段）：停在它开头等 ended 事件，
      // 不能把多余 elapsed 带进去让它一开始就被跳过
      if (!(dur > 0)) elapsed = 0;
    }
    return { index: index, elapsed: elapsed, changed: changed, finished: false };
  }

  /* ---------------- 小工具时间 ---------------- */

  function formatClock(date, showDate) {
    const pad = (n) => String(n).padStart(2, '0');
    const time = pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
    if (!showDate) return time;
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + time;
  }

  /** 秒数 -> HH:MM:SS（>=1 小时）或 MM:SS；负数按 0 */
  function formatDuration(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const pad = (n) => String(n).padStart(2, '0');
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h > 0 ? pad(h) + ':' + pad(m) + ':' + pad(sec) : pad(m) + ':' + pad(sec);
  }

  /** 倒计时剩余秒数：运行中按结束时刻，暂停冻结，未开始显示总时长，到 0 停 0 */
  function countdownRemaining(layer, nowMs) {
    if (layer.countdownEndsAt) {
      return Math.max(0, (layer.countdownEndsAt - nowMs) / 1000);
    }
    if (layer.countdownRemainingSec != null) {
      return Math.max(0, layer.countdownRemainingSec);
    }
    return Math.max(0, layer.countdownSec || 0);
  }
  /** 倒计时开始/继续：fromStart=true 从总时长重来，否则从暂停处继续 */
  function startCountdown(layer, nowMs, fromStart) {
    var remain = fromStart
      ? Math.max(0, layer.countdownSec || 0)
      : countdownRemaining(layer, nowMs);
    layer.countdownRemainingSec = null;
    layer.countdownEndsAt = nowMs + remain * 1000;
    return layer;
  }
  /** 倒计时暂停：冻结剩余秒数（到 0 后暂停仍停 00:00） */
  function pauseCountdown(layer, nowMs) {
    if (layer.countdownEndsAt) {
      layer.countdownRemainingSec = countdownRemaining(layer, nowMs);
      layer.countdownEndsAt = 0;
    }
    return layer;
  }
  /** 倒计时重置：回到总时长、未开始 */
  function resetCountdown(layer) {
    layer.countdownEndsAt = 0;
    layer.countdownRemainingSec = null;
    return layer;
  }
  function countupElapsed(layer, nowMs) {
    var base = Math.max(0, layer.countupElapsedSec || 0);
    if (!layer.countupStartedAt) return base;
    return base + Math.max(0, (nowMs - layer.countupStartedAt) / 1000);
  }
  function startCountup(layer, nowMs, fromStart) {
    if (fromStart) layer.countupElapsedSec = 0;
    layer.countupStartedAt = nowMs;
    return layer;
  }
  function pauseCountup(layer, nowMs) {
    if (layer.countupStartedAt) {
      layer.countupElapsedSec = countupElapsed(layer, nowMs);
      layer.countupStartedAt = 0;
    }
    return layer;
  }
  function resetCountup(layer) {
    layer.countupStartedAt = 0;
    layer.countupElapsedSec = 0;
    return layer;
  }
  /** 时:分:秒 / 分:秒 / 纯秒数 文本 -> 总秒数（FlyClock 式打字），非法返回 null */
  function parseHms(text) {
    if (text == null) return null;
    var t = String(text).trim();
    if (!t) return null;
    if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t));
    var parts = t.split(':');
    if (parts.length < 2 || parts.length > 3) return null;
    var nums = parts.map(function (p) {
      return /^\d+$/.test(p.trim()) ? Number(p.trim()) : NaN;
    });
    if (nums.some(function (n) { return !Number.isFinite(n); })) return null;
    if (nums.length === 2) return nums[0] * 60 + nums[1];
    return nums[0] * 3600 + nums[1] * 60 + nums[2];
  }
  /** 秒数 -> 时:分:秒（设置框回填，始终三段好打字） */
  function formatHms(totalSec) {
    var s = Math.max(0, Math.round(totalSec || 0));
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return pad(Math.floor(s / 3600)) + ':' +
      pad(Math.floor((s % 3600) / 60)) + ':' + pad(s % 60);
  }
  /** #rrggbb + 透明度 -> rgba()（背景色用） */
  function hexToRgba(hex, alpha) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    var a = Math.max(0, Math.min(1, Number(alpha) || 0));
    if (!m) return 'rgba(0,0,0,' + a + ')';
    var n = parseInt(m[1], 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' +
      (n & 255) + ',' + a + ')';
  }

  /* ---------------- 视频播放/结束模式 ---------------- */

  /** 时间裁剪有效区间：返回 {start, end}，end 为 Infinity 表示到结尾 */
  function trimRange(layer, duration) {
    const l = isObj(layer) ? layer : {};
    const dur = Math.max(0, finNum(duration, 0));
    let start = Math.max(0, finNum(l.trimIn, 0));
    // 入点越过片尾时夹回片尾前，不能 seek 到不存在的位置反复 ended
    if (dur > 0) start = Math.min(start, Math.max(0, dur - 0.05));
    let end = finNum(l.trimOut, 0) > 0 ? finNum(l.trimOut, 0) : Infinity;
    if (dur > 0) end = Math.min(end, dur);
    if (end <= start) end = dur > 0 ? dur : Infinity;
    return { start: start, end: end };
  }

  /**
   * 播到裁剪出点/结尾（或 duration 到时）该做什么（纯函数）：
   * 返回 'loop' 表示重播，否则返回 endMode 动作
   * （'freeze' 定格 | 'hide' 隐藏 | 'black' 黑场 | 'nextCue' 推进下一 Cue）。
   * state.playCount = 已完成的播放次数（含刚播完的这一次），缺省按 1；
   * state.elapsedSec = 本轮播放已累计秒数，缺省按 0。
   * - loop：永远重播
   * - times：playCount < playTimes 时重播
   * - duration：playDurationSec > 0 且 elapsedSec < playDurationSec 时重播
   * - once：直接走 endMode
   */
  function playEndDecision(layer, state) {
    if (!layer) return 'freeze';
    const mode = layer.playMode || (layer.loop === false ? 'once' : 'loop');
    const st = state || {};
    const playCount = Math.max(0, finNum(st.playCount, 1));
    const elapsedSec = Math.max(0, finNum(st.elapsedSec, 0));
    // 清单112：播指定次数/时长没到先重播，到了走图层播完动作
    if (mode === 'times') {
      const times = Math.max(1, Math.floor(layer.playTimes) || 1);
      if (playCount < times) return 'loop';
    } else if (mode === 'duration') {
      const dur = Number(layer.playDurationSec) || 0;
      if (dur > 0 && elapsedSec < dur) return 'loop';
    }
    if (layer.endAction && LAYER_END_ACTIONS.includes(layer.endAction.type)) {
      // times/duration/once 已到限：残留 endAction=loop 不再循环
      if (layer.endAction.type === 'loop' && mode !== 'loop') {
        return END_MODES.includes(layer.endMode) &&
          layer.endMode !== 'nextCue' ? layer.endMode : 'freeze';
      }
      return layer.endAction.type; // loop|freeze|next|goto
    }
    if (mode === 'loop') return 'loop';
    return END_MODES.includes(layer.endMode) ? layer.endMode : 'freeze';
  }

  /**
   * 视频播到裁剪出点/结尾时该做什么（v0.2 早期 API，保留兼容）：
   * 等价于 playEndDecision(layer, state)，不传 state 时按刚播完第 1 次判断。
   */
  function videoEndAction(layer, state) {
    return playEndDecision(layer, state);
  }

  /* ---------------- Cue 时间线 ---------------- */

  function createCue(sceneId, name, durationSec) {
    return {
      id: uid('cue'),
      name: name || 'Cue',
      sceneId: sceneId,
      duration: Math.max(0.5, durationSec || 5),
    };
  }

  function advanceCue(cues, state, dt, loop) {
    const list = (Array.isArray(cues) ? cues : []).filter(isObj);
    if (!list.length) return { index: -1, elapsed: 0, changed: false, finished: true };
    const st = isObj(state) ? state : {};
    let index = Math.min(Math.max(Math.floor(finNum(st.index, 0)), 0),
      list.length - 1);
    let elapsed = Math.max(0, finNum(st.elapsed, 0)) +
      Math.max(0, finNum(dt, 0));
    let changed = false;
    const cueDur = (i) => Math.max(0.5, finNum(list[i].duration, 5));
    let guard = list.length * 4 + 4;
    while (elapsed >= cueDur(index) && guard > 0) {
      guard -= 1;
      elapsed -= cueDur(index);
      if (index + 1 < list.length) {
        index += 1;
        changed = true;
      } else if (loop) {
        index = 0;
        changed = true;
      } else {
        return { index: index, elapsed: cueDur(index), changed: changed, finished: true };
      }
    }
    return { index: index, elapsed: elapsed, changed: changed, finished: false };
  }

  /* ---------------- 撤销历史 ---------------- */

  /**
   * 快照式撤销历史（纯逻辑，不依赖 DOM）。
   * 用法：变更前 push(变更前的状态字符串)；undo(当前状态) 返回要恢复的
   * 上一状态并把当前状态存入 redo 栈；redo(当前状态) 反之。
   * 若 push 的是变更后的状态也可工作：undo 时若栈顶恰等于当前状态会跳过它。
   * 连续 push 相同状态自动去重；push 会清空 redo 栈；limit 为栈深上限。
   */
  function createHistory(limit) {
    const cap = limit > 0 ? Math.floor(limit) : 100;
    let past = [];
    let future = [];
    function cappedPush(stack, state) {
      if (stack.length && stack[stack.length - 1] === state) return;
      stack.push(state);
      while (stack.length > cap) stack.shift();
    }
    return {
      push(state) {
        if (state == null) return;
        future = [];
        cappedPush(past, state);
      },
      undo(current) {
        let i = past.length - 1;
        if (i >= 0 && past[i] === current) i -= 1;
        if (i < 0) return null;
        const target = past[i];
        past = past.slice(0, i);
        if (current != null) cappedPush(future, current);
        return target;
      },
      redo(current) {
        let i = future.length - 1;
        if (i >= 0 && future[i] === current) i -= 1;
        if (i < 0) return null;
        const target = future[i];
        future = future.slice(0, i);
        if (current != null) cappedPush(past, current);
        return target;
      },
      canUndo() { return past.length > 0; },
      canRedo() { return future.length > 0; },
      clear() { past = []; future = []; },
    };
  }

  /* ---------------- MIDI ---------------- */

  /**
   * MIDI 映射匹配（纯函数，空值安全）：
   * mapping {kind:'note'|'cc', channel, number} 与
   * msg {kind, channel, number, value} 三者一致且 value > 0 时为 true
   * （note 的 value=0 是 note-off，不触发；cc 的 value=0 也不触发）。
   */
  function midiMatches(mapping, msg) {
    if (!mapping || !msg) return false;
    if (mapping.kind == null || mapping.channel == null || mapping.number == null) return false;
    if (mapping.kind !== msg.kind) return false;
    if (Number(mapping.channel) !== Number(msg.channel)) return false;
    if (Number(mapping.number) !== Number(msg.number)) return false;
    return Number(msg.value) > 0;
  }

  /* ---------------- 工程迁移 ---------------- */

  /**
   * 把任意版本工程数据补齐为 v0.2 结构（v0.1 工程可直接打开）。
   * v0.1 的 outputs{displayId:{enabled,region,fillMode}} 迁移为显示器+屏幕。
   */
  /* ---------------- 音频策略：默认只有一路主声音 ----------------
     scene.soundLayerId 记录主声音图层：
       undefined = 从未指定（旧工程/新预案）-> 自动指定：已有唯一未静音者优先，
                   否则第一个视频/播放列表/音乐图层；
       null      = 用户明确全部静音；
       图层 id   = 该图层有声，其余视频/播放列表/音乐自动静音。
     allowMulti=true（设置「允许多路声音」）时不强制互斥。 */
  const AUDIO_LAYER_TYPES = ['video', 'playlist', 'audio'];
  function isAudioLayer(layer) {
    return !!layer && AUDIO_LAYER_TYPES.includes(layer.type);
  }
  function audioLayersOf(scene) {
    return scene && Array.isArray(scene.layers) ? scene.layers.filter(isAudioLayer) : [];
  }
  function normalizeSceneAudio(scene, allowMulti) {
    if (!scene || !Array.isArray(scene.layers)) return null;
    const audio = audioLayersOf(scene);
    if (!audio.length) {
      if (scene.soundLayerId) scene.soundLayerId = undefined;
      return null;
    }
    if (allowMulti) {
      if (scene.soundLayerId === undefined) {
        const first = audio.find((l) => !l.muted) || audio[0];
        scene.soundLayerId = first.id;
        first.muted = false;
      }
      return scene.soundLayerId;
    }
    let target = null;
    if (scene.soundLayerId === null) {
      target = null; // 用户明确全部静音
    } else if (scene.soundLayerId &&
        audio.some((l) => l.id === scene.soundLayerId)) {
      target = audio.find((l) => l.id === scene.soundLayerId);
    } else {
      // 未指定或指定已失效（图层被删）：已有未静音者优先，否则第一个
      target = audio.find((l) => !l.muted) || audio[0];
    }
    scene.soundLayerId = target ? target.id : null;
    audio.forEach((l) => { l.muted = !target || l.id !== target.id; });
    return scene.soundLayerId;
  }
  /** 点喇叭图标：把某图层设为主声音；再点一次全部静音（allowMulti 时独立开关） */
  /** 声音归谁（只出一份）：输出窗真开着归输出；没开时实时归画布
      （画布=节目画面且是唯一解码，回显从属停解码出不了声），
      预编归回显。以前实时画布强制静音+回显从属 = 实时没声音。 */
  function decideAudioOwner(realtime, hasLiveOutputWindow) {
    if (hasLiveOutputWindow) return 'output';
    return realtime ? 'canvas' : 'echo';
  }
  function toggleSceneSound(scene, layerId, allowMulti) {
    const layer = audioLayersOf(scene).find((l) => l.id === layerId);
    if (!layer) return null;
    if (allowMulti) {
      layer.muted = !layer.muted;
      const first = audioLayersOf(scene).find((l) => !l.muted);
      scene.soundLayerId = first ? first.id : null;
      return scene.soundLayerId;
    }
    if (scene.soundLayerId === layerId && !layer.muted) {
      scene.soundLayerId = null;
    } else {
      scene.soundLayerId = layerId;
    }
    return normalizeSceneAudio(scene, false);
  }
  /** 新加入一个有声图层时的默认归属：
      音乐加入 -> 音乐成为主声音（除非已有音乐在响，第二个音乐默认静音）；
      视频/播放列表加入 -> 尚无主声音时它有声，否则默认静音。 */
  function designateNewAudioLayer(scene, layer, allowMulti) {
    if (!isAudioLayer(layer)) return scene ? scene.soundLayerId : null;
    if (allowMulti) {
      layer.muted = false;
      if (!scene.soundLayerId) scene.soundLayerId = layer.id;
      return scene.soundLayerId;
    }
    const current = audioLayersOf(scene)
      .find((l) => l.id === scene.soundLayerId && l.id !== layer.id);
    if (layer.type === 'audio') {
      if (!current || current.type !== 'audio') scene.soundLayerId = layer.id;
    } else if (!current) {
      scene.soundLayerId = layer.id;
    }
    return normalizeSceneAudio(scene, false);
  }

  function normalizeProject(data) {
    const project = clone(isObj(data) ? data : {});
    project.version = 2;
    project.canvas = normalizeCanvas(project.canvas);
    project.media = (Array.isArray(project.media) ? project.media : [])
      .filter(isObj)
      .map((m) => {
        const media = Object.assign(
          { id: uid('media'), name: '素材', path: '', url: '', type: 'video', groupId: '', kind: 'media', items: [] }, m);
        media.name = strOr(media.name, '素材') || '素材';
        media.path = strOr(media.path, '');
        media.url = strOr(media.url, '');
        media.groupId = strOr(media.groupId, '');
        media.items = (Array.isArray(media.items) ? media.items : [])
          .filter(isObj)
          .map((item) => ({
            src: strOr(item.src, ''),
            type: item.type === 'image' ? 'image' : 'video',
            name: strOr(item.name, '素材'),
            duration: Math.max(0, finNum(item.duration, 0)),
          }));
        if (!['video', 'image', 'pdf', 'audio'].includes(media.type)) {
          media.type = mediaTypeForPath(media.path || media.url || '') || 'video';
        }
        return media;
      });
    dedupeIds(project.media, 'media');
    const normGroups = (list, prefix) => dedupeIds(
      (Array.isArray(list) ? list : []).filter(isObj).map((g) => {
        g.name = strOr(g.name, '分组') || '分组';
        return g;
      }), prefix);
    project.mediaGroups = normGroups(project.mediaGroups, 'mgroup');
    project.presetGroups = normGroups(project.presetGroups, 'group');
    const normalizeScene = (s) => {
      const raw = isObj(s) ? s : {};
      const scene = Object.assign(
        { id: uid('scene'), name: '新预案', groupId: '', isMainKV: false }, raw);
      if (typeof scene.id !== 'string' || !scene.id) scene.id = uid('scene');
      scene.name = strOr(scene.name, '新预案') || '新预案';
      scene.groupId = strOr(scene.groupId, '');
      scene.shortcut = strOr(scene.shortcut, '');
      // 先给重复 id 换新 id 再归一化：否则 cloneOf 指向首个同 id
      // 图层会被误判成自克隆删掉
      const seenLayerIds = new Set();
      scene.layers = (Array.isArray(raw.layers) ? raw.layers : [])
        .filter(isObj)
        .map((l) => {
          if (typeof l.id !== 'string' || !l.id ||
              seenLayerIds.has(l.id)) {
            l = Object.assign({}, l, { id: uid('layer') });
          }
          seenLayerIds.add(l.id);
          return normalizeLayer(l, project.canvas);
        });
      // 同预案图层 id 重复会让渲染器按 id 串元素：首个保留、其余换新，
      // cloneOf/soundLayerId 按首个解释；stale/成环 cloneOf 断开
      dedupeIds(scene.layers, 'layer');
      remapCloneOf(scene.layers, null);
      if (scene.soundLayerId != null &&
          !scene.layers.some((l) => l.id === scene.soundLayerId)) {
        scene.soundLayerId = undefined;
      }
      migratePresetEndAction(scene); // 清单113 旧预案播完动作 -> 主图层
      return scene;
    };
    project.scenes = (Array.isArray(project.scenes) ? project.scenes : [])
      .filter(isObj).map(normalizeScene);
    dedupeIds(project.scenes, 'scene');
    // 快捷键重复：首个保留，其余清掉，避免一键触发两个预案
    const seenShortcuts = new Set();
    project.scenes.forEach((sc) => {
      const key = String(sc.shortcut || '').toLowerCase();
      if (!key) return;
      if (seenShortcuts.has(key)) sc.shortcut = '';
      else seenShortcuts.add(key);
    });
    // 预编工作副本：缺失时按 previewSceneId 从预案克隆一份
    if (isObj(project.previewScene)) {
      project.previewScene = normalizeScene(project.previewScene);
      if (!project.previewSceneId) project.previewSceneId = project.previewScene.id || '';
    } else {
      const src = project.scenes.find((s) => s.id && s.id === project.previewSceneId);
      project.previewScene = src ? clone(src) : null;
    }
    if (typeof project.previewSceneId !== 'string') {
      project.previewSceneId = project.previewScene
        ? project.previewScene.id : '';
    }
    if (typeof project.programSceneId !== 'string') project.programSceneId = '';
    project.programSnapshot = isObj(project.programSnapshot)
      ? normalizeScene(project.programSnapshot) : null;
    // 主 KV 槽位固定 3 个，缺的补 null，多余的截断
    const slots = Array.isArray(project.mainKVSlots) ? project.mainKVSlots : [];
    project.mainKVSlots = [0, 1, 2].map((i) =>
      (typeof slots[i] === 'string' && slots[i]) ? slots[i] : null);
    project.cues = dedupeIds(
      (Array.isArray(project.cues) ? project.cues : []).filter(isObj)
        .map((cue) => {
          cue.name = strOr(cue.name, 'Cue') || 'Cue';
          cue.sceneId = strOr(cue.sceneId, '');
          cue.duration = Math.max(0.5, finNum(cue.duration, 5));
          return cue;
        }), 'cue');
    project.takeFadeMs = Math.max(0, finNum(project.takeFadeMs, 400));
    project.settings = Object.assign(
      { realtime: true, autoWriteback: false, blackoutMute: true, arrowKeysAdvance: false,
        allowMultiAudio: false, midiMappings: {} },
      isObj(project.settings) ? project.settings : {});
    if (project.settings.outputVolume != null) {
      project.settings.outputVolume =
        clampNum(project.settings.outputVolume, 0, 100, 80);
    }
    ['outputBrightness', 'outputContrast'].forEach((k) => {
      if (project.settings[k] != null) {
        project.settings[k] = clampNum(project.settings[k], -100, 100, 0);
      }
    });
    // 音频迁移：旧工程默认只有一路主声音（第一个视频/音乐），其余静音
    project.scenes.forEach((sc) => normalizeSceneAudio(sc, project.settings.allowMultiAudio));
    if (project.previewScene) {
      normalizeSceneAudio(project.previewScene, project.settings.allowMultiAudio);
    }
    if (project.programSnapshot) {
      normalizeSceneAudio(project.programSnapshot, project.settings.allowMultiAudio);
    }
    if (!isObj(project.settings.midiMappings)) {
      project.settings.midiMappings = {};
    }
    if (!Array.isArray(project.screens)) {
      // v0.1 outputs 字典 -> 旧式 screens，再统一迁移为显示器+屏幕
      const outputs = isObj(project.outputs) ? project.outputs : {};
      project.screens = Object.entries(outputs).map(([displayId, rawCfg], i) => {
        const cfg = isObj(rawCfg) ? rawCfg : {};
        const region = isObj(cfg.region) ? cfg.region : null;
        return {
          displayId: displayId,
          name: '虚拟屏 ' + (i + 1),
          enabled: !!cfg.enabled,
          canvasRegion: region ? clampRegion(region, project.canvas)
            : fullRegion(project.canvas),
          outputRect: { x: 0, y: 0,
            width: (region && finNum(region.width, 0)) || project.canvas.width,
            height: (region && finNum(region.height, 0)) || project.canvas.height },
          z: i,
        };
      });
    }
    project.screens = project.screens.filter(isObj);
    const isLegacyScreens = project.screens.some((sc) => !sc.layoutRect);
    if (Array.isArray(project.displayPorts) && !isLegacyScreens) {
      project.displayPorts = project.displayPorts.filter(isObj)
        .map((port, i) => normalizeDisplayPort(port, i));
      project.screens = project.screens.map((sc, i) =>
        normalizeScreen(sc, i));
    } else {
      const migrated = migrateLegacyScreens(project.screens, project.canvas);
      project.displayPorts = migrated.displayPorts;
      project.screens = migrated.screens;
    }
    dedupeIds(project.displayPorts, 'port');
    dedupeIds(project.screens, 'screen');
    // 同一显卡输出被两个显示器重复绑定：首个保留，其余解绑
    const boundOutputs = new Set();
    project.displayPorts.forEach((port) => {
      if (port.outputId == null) return;
      if (boundOutputs.has(String(port.outputId))) port.outputId = null;
      else boundOutputs.add(String(port.outputId));
    });
    delete project.outputs;
    return project;
  }

  /* ---------------- 素材路径 ---------------- */

  function mediaTypeForPath(filePath) {
    const ext = String(filePath).split('.').pop().toLowerCase();
    if (['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v'].includes(ext)) return 'video';
    if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'flac', 'opus'].includes(ext)) return 'audio';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) return 'image';
    if (['pdf', 'ppt', 'pptx'].includes(ext)) return 'pdf'; // PDF/PPT 同为逐页文档图层
    return null;
  }

  /** PDF/PPT 逐页：翻页笔只翻页不切预案。
      返回 {layer, page} 可翻；null = 没有文档或已到头（停住）。 */
  function docFlipTarget(scene, dir) {
    const layers = (scene && Array.isArray(scene.layers)) ? scene.layers : [];
    const layer = layers.filter((l) => l && l.type === 'pdf' && l.visible && l.src)
      .pop() || null;
    if (!layer) return null;
    const page = Math.max(1, Math.floor(finNum(layer.pdfPage, 1)) || 1);
    const count = Math.max(0, Math.floor(finNum(layer.pageCount, 0)) || 0);
    const next = page + (dir > 0 ? 1 : -1);
    if (next < 1) return null;
    if (count > 0 && next > count) return null;
    return { layer: layer, page: next };
  }
  function isDocPath(filePath) {
    return /\.(pdf|ppt|pptx)$/i.test(String(filePath || '').split('#')[0]);
  }

  function pathToFileUrl(filePath) {
    let p = String(filePath).replace(/\\/g, '/');
    if (!p.startsWith('/')) p = '/' + p;
    return 'file://' + p.split('/')
      .map((seg) => (/^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
      .join('/');
  }

  function fileNameOf(filePath) {
    return String(filePath).split(/[\\/]/).pop();
  }

  /**
   * file:// URL -> 本地路径（pathToFileUrl 的逆操作）：
   * file:///D:/a%20b.mp4 -> D:\a b.mp4（Windows 盘符用反斜杠）；
   * file:///home/u/a%20b.mp4 -> /home/u/a b.mp4；
   * file://server/share/a.mp4 -> \\server\share\a.mp4（UNC）。
   * 非 file:// 返回 null。
   */
  function fileUrlToPath(url) {
    const str = String(url == null ? '' : url);
    const m = /^file:\/\/([^/?#]*)([^?#]*)/i.exec(str);
    if (!m) return null;
    const host = m[1];
    const decoded = m[2].split('/').map((seg) => {
      try { return decodeURIComponent(seg); } catch (_e) { return seg; }
    }).join('/');
    if (host && host.toLowerCase() !== 'localhost') {
      return '\\\\' + host + decoded.replace(/\//g, '\\');
    }
    if (/^\/[a-zA-Z]:(\/|$)/.test(decoded)) {
      return decoded.slice(1).replace(/\//g, '\\');
    }
    return decoded;
  }

  function isWindowsPath(p) {
    return /^[a-zA-Z]:/.test(p) || p.includes('\\');
  }

  function isAbsolutePath(p) {
    return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\/.test(p) || p.startsWith('/');
  }

  /**
   * 拼接目录与相对路径。base 含反斜杠或盘符时按 Windows 规则（\ 分隔），
   * 否则按 POSIX（/ 分隔）。rel 已是绝对路径时原样返回；base 为空返回 rel。
   */
  function joinPath(base, rel) {
    const b = String(base == null ? '' : base);
    const r = String(rel == null ? '' : rel);
    if (!r) return b;
    if (isAbsolutePath(r)) return r;
    if (!b) return r;
    const win = isWindowsPath(b);
    const sep = win ? '\\' : '/';
    const cleanRel = r.replace(/^\.[\\/]/, '').replace(/[\\/]/g, sep);
    let cleanBase = b.replace(/[\\/]/g, sep).replace(/[\\/]+$/, '');
    if (win && /^[a-zA-Z]:$/.test(cleanBase)) cleanBase += sep;
    if (!cleanBase) return sep + cleanRel; // base 是根目录 '/' 或 '\'
    return cleanBase + (cleanBase.endsWith(sep) ? '' : sep) + cleanRel;
  }

  /* ---------------- 工程打包 / 相对路径 ---------------- */

  // 收集工程里所有图层（含播放列表项）：scenes / previewScene / programSnapshot
  function eachLayer(project, fn) {
    const scenes = []
      .concat(project.scenes || [])
      .concat(project.previewScene ? [project.previewScene] : [])
      .concat(project.programSnapshot ? [project.programSnapshot] : []);
    scenes.forEach((scene) => (scene.layers || []).forEach(fn));
  }



  /** 清单147 预案格播完动作图标：多图层时跳转/切下一个优先，其次定格、循环。 */
  function presetEndActionIcon(scene) {
    const layers = ((scene && scene.layers) || []).filter((l) =>
      ['video', 'image', 'playlist', 'audio'].includes(l.type));
    if (!layers.length) return null;
    const priority = { goto: 4, next: 3, freeze: 2, loop: 1 };
    let best = null;
    layers.forEach((layer) => {
      const type = layerEndAction(layer).type;
      if (!best || (priority[type] || 0) > (priority[best.type] || 0)) best = { type };
    });
    const map = {
      loop: { icon: '↻', label: '播完循环' },
      goto: { icon: '⤴', label: '播完跳指定预案' },
      freeze: { icon: '❚❚', label: '播完定格' },
      next: { icon: '⏭', label: '播完切下一个预案' },
    };
    return Object.assign({ type: best.type }, map[best.type] || map.loop);
  }
  /** 清单146 网页地址归一：没写协议补 https://，只认 http/https。 */
  function normalizeWebUrl(value) {
    let v = String(value == null ? '' : value).trim();
    if (!v) return '';
    if (/^\/\//.test(v)) v = 'https:' + v;
    else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(v)) v = 'https://' + v;
    return /^https?:\/\//i.test(v) ? v : '';
  }
  /** 清单143 预案是否含缺失素材（按素材路径或图层 file 路径判定）。 */
  function sceneMissingMedia(scene, media, missingPaths) {
    const missing = missingPaths instanceof Set ? missingPaths : new Set(missingPaths || []);
    if (!missing.size || !scene) return false;
    const byId = new Map((media || []).map((m) => [m.id, m]));
    return (scene.layers || []).some((layer) => {
      const m = byId.get(layer.mediaId);
      if (m && m.path && missing.has(m.path)) return true;
      const p = layer.src ? fileUrlToPath(layer.src) : null;
      if (p && missing.has(p)) return true;
      return (layer.items || []).some((item) => {
        const ip = item.src ? fileUrlToPath(item.src) : null;
        return !!(ip && missing.has(ip));
      });
    });
  }
  /** v0.20.3 音柱：dBFS 转 0..1（-60dB 以下为 0，0dB 为满格）。 */
  function audioLevelFromDb(db) {
    const n = Number(db);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(1, (n + 60) / 60));
  }
  /**
   * 工程打包：把所有本地素材收集为待拷贝清单，并把引用改写为相对路径。
   * 返回 {project: 改写后的克隆, files: [{from, to}]}，to 形如 'media/<文件名>'。
   * 同名不同源文件自动加 -2/-3 后缀；同一源文件只拷贝一份。
   * media.path 改为相对路径且 url 清空；图层/播放列表项 src 改为相对路径。
   * 非 file:// 的 src（data: / http: 等）与已是相对路径的引用保持不变。
   * 不修改传入的 project。
   */
  function packageProjectData(project) {
    const out = clone(project || {});
    const files = [];
    const targetBySource = new Map(); // 源路径归一化 key -> 'media/<name>'
    const usedNames = new Set();      // 已占用目标文件名（小写，Windows 不区分大小写）

    function sourceKey(p) {
      const norm = String(p).replace(/\\/g, '/');
      return isWindowsPath(p) ? norm.toLowerCase() : norm;
    }
    function targetFor(from) {
      const key = sourceKey(from);
      if (targetBySource.has(key)) return targetBySource.get(key);
      const baseName = fileNameOf(from) || 'file';
      const dot = baseName.lastIndexOf('.');
      const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
      const ext = dot > 0 ? baseName.slice(dot) : '';
      let name = baseName;
      let n = 2;
      while (usedNames.has(name.toLowerCase())) {
        name = stem + '-' + n + ext;
        n += 1;
      }
      usedNames.add(name.toLowerCase());
      const to = 'media/' + name;
      targetBySource.set(key, to);
      files.push({ from: from, to: to });
      return to;
    }
    function rewriteSrc(holder) {
      if (!holder || typeof holder.src !== 'string') return;
      const from = fileUrlToPath(holder.src);
      if (from) holder.src = targetFor(from);
    }

    (out.media || []).forEach((media) => {
      let from = null;
      if (media.path && isAbsolutePath(media.path)) from = media.path;
      else if (media.url) from = fileUrlToPath(media.url);
      if (from) {
        media.path = targetFor(from);
        media.url = '';
      }
      (media.items || []).forEach(rewriteSrc);
    });
    eachLayer(out, (layer) => {
      if (layer.type === 'web') { layer.url = normalizeWebUrl(layer.url || layer.src || ''); layer.src = layer.url; return; }
      rewriteSrc(layer);
      (layer.items || []).forEach(rewriteSrc);
    });
    return { project: out, files: files };
  }

  /**
   * 打开打包工程时把相对引用还原为绝对路径（返回克隆，不修改入参）：
   * media 的相对 path -> joinPath(baseDir, path)，url 同步为 file:// URL；
   * 图层/播放列表项的相对 src -> file:// URL。
   * 已是 file:/http:/data:/blob: 等绝对引用的 src 保持不变。
   */
  function applyBaseDir(project, baseDir) {
    const out = clone(project || {});
    if (!baseDir) return out;
    const isRelativeRef = (s) =>
      typeof s === 'string' && s !== '' && !isAbsolutePath(s) &&
      !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) && !s.startsWith('//');
    function rewriteSrc(holder) {
      if (holder && isRelativeRef(holder.src)) {
        holder.src = pathToFileUrl(joinPath(baseDir, holder.src));
      }
    }
    (out.media || []).forEach((media) => {
      if (isRelativeRef(media.path)) {
        media.path = joinPath(baseDir, media.path);
        media.url = pathToFileUrl(media.path);
      }
      (media.items || []).forEach(rewriteSrc);
    });
    eachLayer(out, (layer) => {
      rewriteSrc(layer);
      (layer.items || []).forEach(rewriteSrc);
    });
    return out;
  }

  /* ---- v0.3 PPT 式交互辅助 ---- */
  function nextPresetIndex(current, count, delta) {
    if (!count || count < 1) return -1;
    var base = current == null || current < 0 ? (delta < 0 ? 0 : -1) : current;
    return ((base + delta) % count + count) % count;
  }
  function snapValue(value, targets, threshold) {
    var best = null;
    (targets || []).forEach(function (t) {
      var d = Math.abs(value - t);
      if (d <= threshold && (!best || d < best.distance)) best = { value: t, distance: d };
    });
    return best ? best.value : value;
  }
  function rectForDrop(canvas, point, region) {
    if (region && point && point.x >= region.x && point.x <= region.x + region.width &&
        point.y >= region.y && point.y <= region.y + region.height) {
      return { x: region.x, y: region.y, width: region.width, height: region.height };
    }
    var w = Math.round(canvas.width * 0.7), h = Math.round(canvas.height * 0.7);
    var cx = point ? point.x : canvas.width / 2, cy = point ? point.y : canvas.height / 2;
    return {
      x: Math.round(Math.max(0, Math.min(canvas.width - w, cx - w / 2))),
      y: Math.round(Math.max(0, Math.min(canvas.height - h, cy - h / 2))),
      width: w, height: h,
    };
  }
  /** 清单88：新素材框——落点所在屏幕就铺满该屏幕（按屏幕自动调整）；
      不在屏幕里但已有画面框就吸附已有框；都没有才铺满画布。 */
  function rectForNewMedia(canvas, screens, layers, point) {
    var visual = (layers || []).filter(function (l) {
      return l && l.type !== 'audio' && l.width > 0 && l.height > 0;
    });
    if (point && screens && screens.length) {
      var hit = null;
      screens.forEach(function (sc) {
        var r = sc.layoutRect || {};
        if (point.x >= r.x && point.x <= r.x + r.width &&
            point.y >= r.y && point.y <= r.y + r.height) hit = r;
      });
      if (hit) return { x: Math.round(hit.x), y: Math.round(hit.y),
        width: Math.round(hit.width), height: Math.round(hit.height), snapped: 'screen' };
    }
    if (point) {
      // 清单133：没拖进屏幕框就落鼠标位置（中心对准鼠标），
      // 不再自动跳进已有画面框。拖进屏幕框才铺满该屏幕（上面）。
      var pw = Math.min(960, Math.max(320, (canvas.width || 1920) * 0.5));
      var ph = Math.round(pw * 9 / 16);
      return { x: Math.round(point.x - pw / 2), y: Math.round(point.y - ph / 2),
        width: Math.round(pw), height: ph, snapped: 'point' };
    }
    if (visual.length) {
      // 无落点（菜单添加）吸附最大的画面框（主画面）
      var f = visual.slice().sort(function (a, b) {
        return b.width * b.height - a.width * a.height;
      })[0];
      return { x: Math.round(f.x), y: Math.round(f.y),
        width: Math.round(f.width), height: Math.round(f.height), snapped: 'frame' };
    }
    if (screens && screens.length === 1) {
      var only = screens[0].layoutRect || {};
      if (only.width > 0) return { x: Math.round(only.x), y: Math.round(only.y),
        width: Math.round(only.width), height: Math.round(only.height), snapped: 'screen' };
    }
    return { x: 0, y: 0, width: canvas.width, height: canvas.height, snapped: 'canvas' };
  }
  /** 清单91：像素裁切换算成渲染用的百分比（按图层框尺寸） */
  function cropPercents(layer) {
    var c = isObj(layer && layer.crop) ? layer.crop : {};
    var w = Math.max(1, finNum(layer && layer.width, 1));
    var h = Math.max(1, finNum(layer && layer.height, 1));
    var px = function (v) { return Math.max(0, finNum(v, 0)); };
    if (layer && layer.cropUnit !== 'px') {
      return { left: px(c.left), right: px(c.right),
        top: px(c.top), bottom: px(c.bottom) };
    }
    return {
      left: px(c.left) / w * 100,
      right: px(c.right) / w * 100,
      top: px(c.top) / h * 100,
      bottom: px(c.bottom) / h * 100,
    };
  }

  /** 清单119/148 裁剪盒：框内裁、拉伸铺满框，不露黑。
      只拉裁的那一边：裁左只横向拉伸、右边缘不动、上下不动；
      裁上只纵向拉伸、下边缘不动、左右不动（对边不动）。 */
  function cropBox(layer) {
    var c = cropPercents(layer);
    var l = Math.min(90, Math.max(0, c.left || 0)) / 100;
    var t = Math.min(90, Math.max(0, c.top || 0)) / 100;
    var r = Math.min(0.9 - l, Math.max(0, c.right || 0) / 100);
    var b = Math.min(0.9 - t, Math.max(0, c.bottom || 0) / 100);
    if (!l && !t && !r && !b) {
      return { scale: 1, widthPct: 100, heightPct: 100,
        marginLeftPct: 0, marginTopPct: 0 };
    }
    var cw = Math.max(0.05, 1 - l - r);
    var ch = Math.max(0.05, 1 - t - b);
    // CSS margin 百分比一律按容器「宽度」算（margin-top 也不例外）：
    // 纵向要移 t/ch 个框高，换成宽度百分比须乘框高/框宽，
    // 否则 16:9 框裁上会移过头、下边缘对不齐。
    var lw = Math.max(1, finNum(layer && layer.width, 1));
    var lh = Math.max(1, finNum(layer && layer.height, 1));
    return {
      scale: 1 / cw,
      widthPct: 100 / cw,
      heightPct: 100 / ch,
      marginLeftPct: l ? -l / cw * 100 : 0,
      marginTopPct: t ? -t / ch * (lh / lw) * 100 : 0,
    };
  }
  /* ============================================================
     v0.15.0 mpv 播放芯原型（清单121 后续，Zhang「行那换吧」）
     原型边界：只接管输出窗口里的视频图层（每图层一个 mpv
     子窗口硬解直出）；画布/回显仍原芯小图预览。旋转、裁剪、
     半透明、播放列表图层不接管，仍走原芯，避免原型期画面错位。
     ============================================================ */
  function mpvLayerEligible(layer) {
    if (!layer || layer.cloneOf || layer.type !== 'video' || !layer.visible || !layer.src) {
      return false;
    }
    if (Math.abs(Number(layer.rotation) || 0) > 0.001) return false;
    if ((layer.opacity == null ? 1 : Number(layer.opacity)) < 0.99) return false;
    // 调整/滤镜改过就走浏览器核心出画面，保证大屏和画布一致
    // （mpv 子窗口套不了 DOM 滤镜，硬接管会大屏没效果）。
    if (Math.abs((Number(layer.brightness) || 1) - 1) > 0.001) return false;
    if (Math.abs((Number(layer.contrast) || 1) - 1) > 0.001) return false;
    if (Math.abs((Number(layer.saturation) || 1) - 1) > 0.001) return false;
    if ((Number(layer.feather) || 0) > 0) return false;
    var adj = isObj(layer.adjust) ? layer.adjust : {};
    for (var i = 0; i < ADJUST_EXTRA_KEYS.length; i += 1) {
      if (Math.abs(Number(adj[ADJUST_EXTRA_KEYS[i]]) || 0) > 0.001) return false;
    }
    var c = layer.crop || {};
    if ((Number(c.left) || 0) || (Number(c.top) || 0) ||
        (Number(c.right) || 0) || (Number(c.bottom) || 0)) return false;
    return true;
  }
  function mpvEligibleLayerIds(scene) {
    return ((scene && scene.layers) || [])
      .filter(mpvLayerEligible).map(function (l) { return l.id; });
  }
  /* 清单154 原生纹理芯：纹理画进图层 DOM，旋转/裁剪/半透明/
     羽化/滤镜全由画布合成，原生芯只管解一份出帧，所以资格比
     mpv 子窗口宽。播放列表仍原芯（多素材切换逻辑在渲染器）。 */
  function nativeLayerEligible(layer) {
    return !!(layer && !layer.cloneOf && layer.type === 'video' && layer.visible && layer.src);
  }
  function nativeEligibleLayerIds(scene) {
    return ((scene && scene.layers) || [])
      .filter(nativeLayerEligible).map(function (l) { return l.id; });
  }
  /** 原生芯每图层一份落位：渲染尺寸取各输出落位最大者（主进程
      传入 outputRects: layerId->{width,height} 物理像素），没有
      输出时按图层尺寸封顶 1920。声音只出一次（主声音图层）。 */
  /** 主声音图层的有效 id（克隆被指定为主声音时归到源图层，
      源才有解码；soundLayerId=null 是明确全静音；未指定/失效时
      取第一个未静音有声图层）。只出一路声音的判定都走这里。 */
  function soundEffectiveId(scene) {
    const layers = (scene && Array.isArray(scene.layers)) ? scene.layers : [];
    if (scene && scene.soundLayerId === null) return null;
    if (scene && scene.soundLayerId) {
      const found = layers.find((l) => l && l.id === scene.soundLayerId);
      if (found) return found.cloneOf || found.id;
    }
    const first = layers.find((l) => l && isAudioLayer(l) && !l.muted);
    return first ? (first.cloneOf || first.id) : null;
  }
  function nativePlacements(state, outputRects) {
    var out = new Map();
    if (!state || state.blackout) return out;
    var scene = isObj(state.scene) ? state.scene : {};
    var soundId = soundEffectiveId(scene);
    (Array.isArray(scene.layers) ? scene.layers : []).forEach(function (layer) {
      if (!nativeLayerEligible(layer) || out.has(layer.id)) return;
      var rect = (outputRects && outputRects.get)
        ? outputRects.get(layer.id) : null;
      var rw = rect && rect.width > 0 ? rect.width
        : Math.min(1920, Math.max(16, finNum(layer.width, 1280)));
      var rh = rect && rect.height > 0 ? rect.height
        : Math.max(16, Math.round(rw * finNum(layer.height, 720) /
            Math.max(1, finNum(layer.width, 1280))));
      var isSound = state.allowMultiAudio ? !layer.muted
        : soundId === layer.id;
      var ea = layerEndAction(layer);
      out.set(layer.id, {
        layerId: layer.id,
        src: layer.src,
        fit: layer.fit || 'fill',
        muted: !isSound,
        volume: Math.round(clampNum(layer.volume, 0, 1, 1) *
          clampNum(state.outputVolume, 0, 100, 80)),
        loop: layerLoops(layer),
        endAction: ea.type,
        trimIn: Math.max(0, finNum(layer.trimIn, 0)),
        trimOut: Math.max(0, finNum(layer.trimOut, 0)),
        syncLayer: { id: layer.id, cloneOf: layer.cloneOf || '',
          trimIn: layer.trimIn || 0, trimOut: layer.trimOut || 0,
          playMode: layer.playMode, loop: layer.loop, endAction: ea },
        playing: layer.playing !== false && !state.transportPaused,
        renderWidth: Math.max(16, Math.min(3840, Math.round(rw))),
        renderHeight: Math.max(16, Math.min(2160, Math.round(rh))),
      });
    });
    return out;
  }
  /** 清单154 原生芯真画面判定：renderer 画出回执才健康；
      4 秒没回执回退。file-loaded/导入成功都不算。 */
  function nativeHealthDecision(o) {
    o = o || {};
    var elapsed = Number(o.elapsedMs) || 0;
    var timeout = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 4000;
    if (Number(o.framesDrawn) > 0) return { state: 'healthy', reason: '' };
    if (elapsed < timeout) return { state: 'pending', reason: '' };
    return { state: 'fallback',
      reason: '原生芯' + Math.round(timeout / 1000) +
        '秒未确认真画面（发出' + (Number(o.framesSent) || 0) +
        '帧、画出0帧），已回退 mpv/原芯' };
  }
  /**
   * 某显示器上 mpv 子窗口落位：切片 dest/source 与输出窗口完全
   * 同一套数学（screenPortSlice），图层矩形按 source->dest 线性
   * 映射后裁到切片 dest ∩ 输出窗口内，子窗口不许溢出盖邻屏；
   * 被裁掉的比例放在 clip 里（相对图层框的 left/top/right/bottom
   * 0..1），消费端据此裁画面而不是把整幅挤进可见部分。
   * 声音只出一路：主声音图层在本显示器（audioDisplayId）的
   * 第一块切片落位出声，其余切片/图层全静音。
   * 返回 [{key, layerId, screenId, rect, clip, src, fit,
   * volume(0..100), muted, loop, trimIn, trimOut, z}]，z 升序。
   */
  function mpvPlacements(state, displayId, outputSize) {
    if (!state || state.blackout) return [];
    var port = portForOutput(state.displayPorts || [], displayId);
    if (!port) return [];
    var scene = isObj(state.scene) ? state.scene : {};
    var layers = Array.isArray(scene.layers) ? scene.layers : [];
    var soundId = soundEffectiveId(scene);
    var ownsAudio = state.audioDisplayId == null ||
      String(state.audioDisplayId) === String(displayId);
    var outW = Math.max(0, finNum(outputSize && outputSize.width, 0));
    var outH = Math.max(0, finNum(outputSize && outputSize.height, 0));
    var out = [];
    var seenKeys = new Set();
    var audioClaimedBy = new Set();
    slicesForPort(state.screens || [], port, outputSize,
      state.canvas || { x: 0, y: 0 }).forEach(function (slice) {
      if (Math.abs(finNum(slice.screen.rotation, 0)) > 0.001) return;
      var src = slice.source, dst = slice.dest;
      if (!(src.width > 0) || !(src.height > 0)) return;
      var kx = dst.width / src.width, ky = dst.height / src.height;
      layers.forEach(function (layer, i) {
        if (!mpvLayerEligible(layer)) return;
        if (!(finNum(layer.width, 0) > 0) ||
            !(finNum(layer.height, 0) > 0)) return;
        // 清单154 原生芯已接管/确认中的图层 mpv.exe 不再重复解码
        if (state.mpvExcludeLayerIds &&
            state.mpvExcludeLayerIds.includes(layer.id)) return;
        var inter = rectIntersection(
          { x: layer.x, y: layer.y, width: layer.width, height: layer.height },
          src);
        if (!inter) return;
        var key = String(displayId) + '|' + slice.screen.id + '|' + layer.id;
        if (seenKeys.has(key)) return;
        // 落位裁到切片 dest，再裁到输出窗口范围
        var rect = {
          x: dst.x + (inter.x - src.x) * kx,
          y: dst.y + (inter.y - src.y) * ky,
          width: inter.width * kx,
          height: inter.height * ky,
        };
        if (outW > 0 && outH > 0) {
          var clipped = rectIntersection(rect,
            { x: 0, y: 0, width: outW, height: outH });
          if (!clipped) return;
          rect = clipped;
        }
        if (!(rect.width > 0) || !(rect.height > 0)) return;
        seenKeys.add(key);
        var isSound = state.allowMultiAudio ? !layer.muted
          : soundId === layer.id;
        var muted = true;
        // 同图层多切片只第一块出声；非多路模式全局也只第一路
        var claimKey = state.allowMultiAudio ? layer.id : '*';
        if (isSound && ownsAudio && !audioClaimedBy.has(claimKey)) {
          muted = false;
          audioClaimedBy.add(claimKey);
        }
        var ea = layerEndAction(layer);
        out.push({
          key: key,
          layerId: layer.id,
          screenId: slice.screen.id,
          rect: rect,
          clip: {
            left: (inter.x - layer.x) / layer.width,
            top: (inter.y - layer.y) / layer.height,
            right: (layer.x + layer.width - (inter.x + inter.width)) /
              layer.width,
            bottom: (layer.y + layer.height - (inter.y + inter.height)) /
              layer.height,
          },
          src: layer.src,
          fit: layer.fit || 'fill',
          muted: muted,
          volume: Math.round(clampNum(layer.volume, 0, 1, 1) *
            clampNum(state.outputVolume, 0, 100, 80)),
          loop: layerLoops(layer),
          endAction: ea.type,
          trimIn: Math.max(0, finNum(layer.trimIn, 0)),
          trimOut: Math.max(0, finNum(layer.trimOut, 0)),
          // 清单123：mpv 定期校准要按同一主时钟算应播时间，
          // syncLayer 必须带 id/cloneOf 才能查到每图层时钟
          syncLayer: { id: layer.id, cloneOf: layer.cloneOf || '',
            trimIn: layer.trimIn || 0, trimOut: layer.trimOut || 0,
            playMode: layer.playMode, loop: layer.loop,
            endAction: ea },
          playing: layer.playing !== false && !state.transportPaused,
          z: (finNum(slice.screen.z, 0)) * 10000 + i,
        });
      });
    });
    return out.sort(function (a, b) { return a.z - b.z; });
  }
  /** 清单118 图层边缘吸附：移动/缩放时边对边、边对中心。
      others=其它图层矩形，guides=画布/屏幕参考矩形。
      返回 {rect, guideX, guideY}（guide 为吸附线画布坐标或 null）。 */
  function snapLayerRect(orig, rect, mode, others, guides, threshold) {
    var th = threshold == null ? 12 : threshold;
    var out = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    var guideX = null, guideY = null;
    var refs = (others || []).concat(guides || [])
      .filter(function (r) { return r && r.width > 0 && r.height > 0; });
    function bestSnap(candidates) {
      var best = null;
      candidates.forEach(function (c) {
        if (Math.abs(c.delta) <= th && (!best || Math.abs(c.delta) < Math.abs(best.delta))) best = c;
      });
      return best;
    }
    if (mode === 'move') {
      var cx = [], cy = [];
      refs.forEach(function (r) {
        [r.x, r.x + r.width / 2, r.x + r.width].forEach(function (line) {
          cx.push({ delta: line - out.x, guide: line });
          cx.push({ delta: line - (out.x + out.width / 2), guide: line });
          cx.push({ delta: line - (out.x + out.width), guide: line });
        });
        [r.y, r.y + r.height / 2, r.y + r.height].forEach(function (line) {
          cy.push({ delta: line - out.y, guide: line });
          cy.push({ delta: line - (out.y + out.height / 2), guide: line });
          cy.push({ delta: line - (out.y + out.height), guide: line });
        });
      });
      var bx = bestSnap(cx), by = bestSnap(cy);
      if (bx) { out.x = Math.round(out.x + bx.delta); guideX = bx.guide; }
      if (by) { out.y = Math.round(out.y + by.delta); guideY = by.guide; }
      return { rect: out, guideX: guideX, guideY: guideY };
    }
    var corner = String(mode || '').replace(/^resize-/, '');
    var xLines = [], yLines = [];
    refs.forEach(function (r) {
      xLines.push(r.x, r.x + r.width / 2, r.x + r.width);
      yLines.push(r.y, r.y + r.height / 2, r.y + r.height);
    });
    if (corner.indexOf('e') >= 0 || corner.indexOf('w') >= 0) {
      var edgeX = corner.indexOf('e') >= 0 ? out.x + out.width : out.x;
      var sx = bestSnap(xLines.map(function (line) {
        return { delta: line - edgeX, guide: line };
      }));
      if (sx) {
        if (corner.indexOf('e') >= 0) out.width = Math.max(20, Math.round(out.width + sx.delta));
        else { out.x = Math.round(out.x + sx.delta); out.width = Math.max(20, Math.round(out.width - sx.delta)); }
        guideX = sx.guide;
      }
    }
    if (corner.indexOf('s') >= 0 || corner.indexOf('n') >= 0) {
      var edgeY = corner.indexOf('s') >= 0 ? out.y + out.height : out.y;
      var sy = bestSnap(yLines.map(function (line) {
        return { delta: line - edgeY, guide: line };
      }));
      if (sy) {
        if (corner.indexOf('s') >= 0) out.height = Math.max(20, Math.round(out.height + sy.delta));
        else { out.y = Math.round(out.y + sy.delta); out.height = Math.max(20, Math.round(out.height - sy.delta)); }
        guideY = sy.guide;
      }
    }
    return { rect: out, guideX: guideX, guideY: guideY };
  }
  /** 清单115 工程文件名 -> 显示名（去目录去扩展名） */
  function projectDisplayName(filePath) {
    var name = String(filePath || '').split(/[\\/]/).pop() || '';
    return stripExtension(name);
  }
  function reorderItem(list, fromIndex, toIndex) {
    if (!Array.isArray(list) || fromIndex < 0 || fromIndex >= list.length) return false;
    var to = Math.max(0, Math.min(list.length - 1, toIndex));
    if (fromIndex === to) return false;
    var item = list.splice(fromIndex, 1)[0];
    list.splice(to, 0, item);
    return true;
  }

  /* ---- v0.3 可移动/可调大小的模块布局（纯逻辑） ---- */
  // v0.10.0 清单69/70：素材面板与播放进度模块删除（进度并入输出模块下方，
  // 素材拖入/添加直接上画布），左侧空间全部留给画布。
  var LAYOUT_MODULES = ['monitor', 'params', 'presets']; // 清单93：图层列表模块删除
  var LAYOUT_ZONES = ['left', 'right', 'bottom'];
  var LAYOUT_LIMITS = {
    leftWidth: [180, 560], rightWidth: [200, 560], bottomHeight: [120, 520],
    outputWidth: [180, 520], moduleHeight: [90, 900],
  };
  function clampLayoutValue(value, key) {
    var lim = LAYOUT_LIMITS[key];
    var v = Number(value);
    if (!Number.isFinite(v)) v = lim[0];
    return Math.round(Math.max(lim[0], Math.min(lim[1], v)));
  }
  function defaultLayout() {
    return {
      zones: { left: [], right: ['monitor', 'params'], bottom: ['presets'] },
      sizes: { leftWidth: 290, rightWidth: 392, bottomHeight: 316, outputWidth: 320,
        moduleHeights: { monitor: 256, params: 224 } },
      collapsed: [],
      hidden: [],
    };
  }
  function normalizeLayout(input) {
    var base = defaultLayout();
    if (!input || typeof input !== 'object') return base;
    var seen = {};
    LAYOUT_ZONES.forEach(function (zone) {
      var list = (input.zones && Array.isArray(input.zones[zone])) ? input.zones[zone] : [];
      base.zones[zone] = list.filter(function (id) {
        if (LAYOUT_MODULES.indexOf(id) < 0 || seen[id]) return false;
        seen[id] = true; return true;
      });
    });
    // 缺失模块回到默认区，保证永远找得回来
    var def = defaultLayout();
    LAYOUT_ZONES.forEach(function (zone) {
      def.zones[zone].forEach(function (id) {
        if (!seen[id]) { base.zones[zone].push(id); seen[id] = true; }
      });
    });
    var sizes = (input.sizes && typeof input.sizes === 'object') ? input.sizes : {};
    ['leftWidth', 'rightWidth', 'bottomHeight', 'outputWidth'].forEach(function (k) {
      base.sizes[k] = clampLayoutValue(
        sizes[k] == null ? base.sizes[k] : sizes[k], k);
    });
    base.sizes.moduleHeights = {};
    var mh = (sizes.moduleHeights && typeof sizes.moduleHeights === 'object')
      ? sizes.moduleHeights : {};
    Object.keys(mh).forEach(function (id) {
      if (LAYOUT_MODULES.indexOf(id) >= 0) {
        base.sizes.moduleHeights[id] = clampLayoutValue(mh[id], 'moduleHeight');
      }
    });
    if (base.sizes.moduleHeights.params == null) base.sizes.moduleHeights.params = 232;
    if (base.sizes.moduleHeights.monitor == null) base.sizes.moduleHeights.monitor = 256;
    base.collapsed = (Array.isArray(input.collapsed) ? input.collapsed : [])
      .filter(function (id) { return LAYOUT_MODULES.indexOf(id) >= 0; });
    base.hidden = (Array.isArray(input.hidden) ? input.hidden : [])
      .filter(function (id) { return id === 'canvas' || LAYOUT_MODULES.indexOf(id) >= 0; }); // 清单158 画布可隐藏
    return base;
  }
  function moveModule(layout, moduleId, zone, index) {
    var next = normalizeLayout(clone(layout));
    if (LAYOUT_MODULES.indexOf(moduleId) < 0 || LAYOUT_ZONES.indexOf(zone) < 0) return next;
    LAYOUT_ZONES.forEach(function (z) {
      next.zones[z] = next.zones[z].filter(function (id) { return id !== moduleId; });
    });
    var list = next.zones[zone];
    var at = Math.max(0, Math.min(list.length,
      Number.isFinite(index) ? Math.round(index) : list.length));
    list.splice(at, 0, moduleId);
    next.hidden = next.hidden.filter(function (id) { return id !== moduleId; });
    return next;
  }
  function resizeLayout(layout, key, value) {
    var next = normalizeLayout(clone(layout));
    if (key.indexOf('moduleHeight:') === 0) {
      var id = key.slice('moduleHeight:'.length);
      if (LAYOUT_MODULES.indexOf(id) >= 0) {
        next.sizes.moduleHeights[id] = clampLayoutValue(value, 'moduleHeight');
      }
    } else if (LAYOUT_LIMITS[key]) {
      next.sizes[key] = clampLayoutValue(value, key);
    }
    return next;
  }
  function defaultLayoutsByMode() {
    return { realtime: defaultLayout(), preedit: defaultLayout() };
  }
  function normalizeLayoutsByMode(input) {
    var src = (input && typeof input === 'object') ? input : {};
    return {
      realtime: normalizeLayout(src.realtime),
      preedit: normalizeLayout(src.preedit),
    };
  }

  /* ---- v0.3.2 空工程 / 预案保存语义 ---- */
  /** 空工程：无预案、无图层、无素材、无显示器、无屏幕（映射由用户自己建） */
  function createEmptyProject() {
    const canvas = { x: 0, y: 0, width: 1920, height: 1080 };
    const blank = { id: uid('scene'), name: '预案 1', layers: [], groupId: '', isMainKV: false };
    return {
      version: 3, projectName: '未命名工程', canvas: canvas,
      media: [], mediaGroups: [], scenes: [], presetGroups: [],
      previewScene: clone(blank), previewSceneId: null,
      programSceneId: null, programSnapshot: clone(blank),
      mainKVSlots: [null, null, null], cues: [], screens: [], displayPorts: [],
      takeFadeMs: 500, fadeOutMs: 500,
      settings: { realtime: true, autoWriteback: false, blackoutMute: true,
        blackoutNoEdit: true, blackoutAutoExit: true, transitionType: 'fade',
        allowMultiAudio: false, midiMappings: {}, playbackCore: 'mpv',
        outputBrightness: 0, outputContrast: 0, outputVolume: 80 },
    };
  }
  /**
   * 识别 v0.3.1 以前的演示种子存档：工程名「演示工程」+ 三个演示预案
   * （开场/领导致辞/颁奖）+ 无素材 + 无带 src 的媒体图层。
   * 用户在演示基础上加过素材/视频的存档不算种子，不会被清空。
   */
  function isDemoSeedProject(data) {
    if (!data || data.projectName !== '演示工程') return false;
    if ((data.media || []).length) return false;
    const scenes = data.scenes || [];
    if (scenes.length !== 3) return false;
    const names = scenes.map((s) => s.name).sort().join('|');
    if (names !== ['开场', '领导致辞', '颁奖'].sort().join('|')) return false;
    const hasMediaLayer = scenes.some((s) => (s.layers || [])
      .some((l) => l.src && ['video', 'image', 'pdf', 'audio', 'playlist'].includes(l.type)));
    return !hasMediaLayer;
  }
  /**
   * 把当前画布保存为预案并插入 scenes（＋保存预案格子语义）：
   * 新预案图层换新 id，名称取画布名（重名自动加序号），插入位置
   * insertIndex 缺省为末尾。返回新预案。
   */
  /** 换一套全新图层 id 并重映射主声音：新旧预案图层 id 相同会让渲染器
      按 id 复用旧元素（暂停/旧位置），是「存了新预案播不了」的根因之一 */
  function refreshLayerIds(scene) {
    if (!isObj(scene)) return scene;
    scene.layers = (Array.isArray(scene.layers) ? scene.layers : [])
      .filter(isObj);
    const oldIds = scene.layers.map((l) => l.id);
    scene.layers.forEach((l) => { l.id = uid('layer'); });
    remapCloneOf(scene.layers, oldIds);
    if (scene.soundLayerId) {
      const i = oldIds.indexOf(scene.soundLayerId);
      scene.soundLayerId = i >= 0 ? scene.layers[i].id : undefined;
    }
    return scene;
  }
  function saveCanvasAsPreset(scenes, canvasScene, insertIndex) {
    const copy = refreshLayerIds(clone(canvasScene));
    copy.shortcut = ''; // 新预案不抢旧预案的快捷键，互不冲突
    copy.id = uid('scene');
    copy.name = canvasScene.name || ('预案 ' + (scenes.length + 1));
    if (scenes.some((s) => s.name === copy.name)) {
      if (/^预案\s*\d+$/.test(copy.name)) {
        let n = scenes.length + 1;
        while (scenes.some((s) => s.name === '预案 ' + n)) n += 1;
        copy.name = '预案 ' + n;
      } else {
        let n = 2;
        while (scenes.some((s) => s.name === copy.name + ' ' + n)) n += 1;
        copy.name = copy.name + ' ' + n;
      }
    }
    copy.isMainKV = false;
    const at = insertIndex == null
      ? scenes.length
      : Math.max(0, Math.min(scenes.length, insertIndex));
    scenes.splice(at, 0, copy);
    return copy;
  }
  /** 更新预案：用当前画布覆盖已有预案（保留 id/名称/分组/快捷键） */
  function updatePresetFromCanvas(scenes, targetId, canvasScene) {
    const i = scenes.findIndex((s) => s.id === targetId);
    if (i < 0) return null;
    const old = scenes[i];
    const updated = refreshLayerIds(clone(canvasScene));
    updated.id = old.id;
    updated.name = old.name;
    updated.groupId = old.groupId || '';
    if (!updated.endAction && old.endAction) updated.endAction = clone(old.endAction);
    if (old.nameEdited) updated.nameEdited = true;
    updated.isMainKV = !!old.isMainKV;
    if (old.shortcut !== undefined) updated.shortcut = old.shortcut;
    if (!isValidThumbnail(updated.thumbnail) && isValidThumbnail(old.thumbnail)) {
      updated.thumbnail = old.thumbnail;
    }
    scenes[i] = updated;
    return updated;
  }


  /* ---- v0.4.0 安全切换 / 日志 / 重链 / 备份（纯逻辑） ---- */
  /** 切换门控：快速连点以最后一次为准。begin() 发新令牌使旧令牌失效，
      预加载/转场完成时用 isCurrent(token) 判断是否已被取代。 */
  function createSwitchGate() {
    let current = 0;
    return {
      begin: function () { current += 1; return current; },
      isCurrent: function (token) { return token === current; },
      cancel: function () { current += 1; return current; },
      current: function () { return current; },
    };
  }
  /** 交叉淡化包络：progress 0..1 -> 旧场景/旧声音增益与新场景/新声音增益 */
  function fadeEnvelope(progress) {
    const p = Math.max(0, Math.min(1, Number(progress) || 0));
    return { out: 1 - p, into: p };
  }
  function audioFadeGain(from, to, progress) {
    const p = Math.max(0, Math.min(1, Number(progress) || 0));
    const v = (Number(from) || 0) + ((Number(to) || 0) - (Number(from) || 0)) * p;
    return Math.max(0, Math.min(1, v));
  }
  /**
   * 切换前需要预加载的「关键媒体」：可见的视频/图片/PDF/播放列表首项，
   * 以及音乐图层（不可见也要出声）。文字/色块/小工具不阻塞切换。
   * 返回 [{layerId, type, src, name, mediaId}]，同 src 去重。
   */
  function switchKeyMedia(scene) {
    const out = [];
    const seen = new Set();
    ((scene && scene.layers) || []).forEach((layer) => {
      let type = layer.type;
      let src = layer.src || '';
      if (type === 'playlist') {
        const item = (layer.items || [])[0];
        if (!item) return;
        type = item.type === 'image' ? 'image' : 'video';
        src = item.src || '';
      }
      if (!['video', 'image', 'audio', 'pdf'].includes(type)) return;
      if (type !== 'audio' && layer.visible === false) return;
      if (!src) {
        out.push({ layerId: layer.id, type: type, src: '', name: layer.name || type, mediaId: layer.mediaId || '' });
        return;
      }
      if (seen.has(src)) return;
      seen.add(src);
      out.push({ layerId: layer.id, type: type, src: src, name: layer.name || type, mediaId: layer.mediaId || '' });
    });
    return out;
  }
  /** 操作日志上限：保留最近 max 条（默认 1000），返回新数组 */
  function capLog(entries, max) {
    const list = Array.isArray(entries) ? entries : [];
    const limit = Math.max(1, Math.floor(max) || 1000);
    return list.length > limit ? list.slice(list.length - limit) : list.slice();
  }
  function baseNameOf(p) {
    const s = String(p || '').replace(/\\/g, '/');
    const i = s.lastIndexOf('/');
    return i >= 0 ? s.slice(i + 1) : s;
  }
  /**
   * 批量重新链接匹配：missingPaths 按文件名（不分大小写）在候选文件里找。
   * 同名多个候选时取路径最短者（更接近所选文件夹根目录），结果确定。
   * 返回 {matched: {旧路径: 新路径}, stillMissing: [旧路径...]}
   */
  function matchRelink(missingPaths, candidatePaths) {
    const byName = new Map();
    (candidatePaths || []).forEach((c) => {
      if (!c) return;
      const key = baseNameOf(c).toLowerCase();
      if (!key) return;
      const prev = byName.get(key);
      if (!prev || String(c).length < String(prev).length) byName.set(key, c);
    });
    const matched = {};
    const stillMissing = [];
    (missingPaths || []).forEach((old) => {
      const hit = byName.get(baseNameOf(old).toLowerCase());
      if (hit && hit !== old) matched[old] = hit;
      else if (hit === old) matched[old] = hit;
      else stillMissing.push(old);
    });
    return { matched: matched, stillMissing: stillMissing };
  }
  /** 备份文件名：autosave-YYYYMMDD-HHmmss.json（本地时间，字典序=时间序） */
  function backupFileName(date) {
    const d = date instanceof Date ? date : new Date(date || Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    return 'autosave-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
      '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '.json';
  }
  /**
   * 备份轮转：给定已有备份文件名与保留份数，返回应删除的最旧文件列表。
   * 只认 autosave-*.json，其余文件不动；永远至少保留 1 份。
   */
  function backupRotation(names, keep) {
    const limit = keep == null ? 5 : Math.max(1, Math.floor(keep) || 1);
    const backups = (names || [])
      .filter((n) => /^autosave-\d{8}-\d{6}\.json$/.test(String(n)))
      .sort();
    return backups.length > limit ? backups.slice(0, backups.length - limit) : [];
  }

  /* ---- v0.4.0：预案导航基准 / 快捷键徽标 / 缩略图 / 图层拖拽几何 ---- */
  /**
   * 左右/翻页的基准下标：以「当前正在播（或预加载中即将播）」的预案为准，
   * 快捷键/点击跳到第 5 个后按右去第 6 个，绝不跳回跳之前的顺序位置。
   * preferProgram=true（实时/锁屏/输出翻页）优先 programId，否则优先 previewId；
   * pendingId（安全切换预加载目标）永远最优先，连按翻页不卡在同一个。
   */
  function currentPresetIndex(scenes, pendingId, programId, previewId, preferProgram) {
    var list = scenes || [];
    var order = preferProgram
      ? [pendingId, programId, previewId]
      : [pendingId, previewId, programId];
    for (var i = 0; i < order.length; i += 1) {
      if (!order[i]) continue;
      var idx = list.findIndex(function (sc) { return sc.id === order[i]; });
      if (idx >= 0) return idx;
    }
    return -1;
  }
  /** 快捷键徽标文字：绑了才显示，统一大写（如 q -> Q、F2 -> F2） */
  function shortcutBadgeText(scene) {
    var key = scene && scene.shortcut ? String(scene.shortcut).trim() : '';
    return key ? key.toUpperCase() : '';
  }
  /**
   * 给预案绑定快捷键：同一按键只归一个预案（后绑的赢，旧的自动解绑），
   * 返回被解绑的预案（无则 null）。key 为空 = 解绑自己。
   */
  function assignShortcut(scenes, sceneId, key) {
    var normalized = String(key || '').trim();
    var cleared = null;
    (scenes || []).forEach(function (sc) {
      if (sc.id === sceneId) { sc.shortcut = normalized; return; }
      if (normalized && sc.shortcut &&
          String(sc.shortcut).toLowerCase() === normalized.toLowerCase()) {
        sc.shortcut = '';
        cleared = sc;
      }
    });
    return cleared;
  }
  /** 清单105 删除分组：分组和里面预案一起删（不保留），返回删掉的预案 id */
  function deletePresetGroup(groups, scenes, groupId) {
    var removed = (scenes || []).filter(function (sc) {
      return sc.groupId === groupId;
    }).map(function (sc) { return sc.id; });
    return {
      groups: (groups || []).filter(function (g) { return g.id !== groupId; }),
      scenes: (scenes || []).filter(function (sc) {
        return sc.groupId !== groupId;
      }),
      removedSceneIds: removed,
    };
  }
  /** 缩略图是否可用：必须是 data:image 开头的图片数据（标题文字不算） */
  function isValidThumbnail(value) {
    return typeof value === 'string' &&
      /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value) &&
      value.length > 200;
  }
  /** 缩略图像素尺寸：宽固定上限 320，按画布比例算高（格子 196px 宽足够清晰） */
  function thumbnailSize(canvas, maxWidth) {
    var cw = Math.max(1, (canvas && canvas.width) || 1920);
    var ch = Math.max(1, (canvas && canvas.height) || 1080);
    var w = Math.min(maxWidth || 320, cw);
    return { width: Math.round(w), height: Math.max(1, Math.round(w * ch / cw)) };
  }
  /**
   * 图层拖拽几何（移动/缩放共用，app.js 指针事件与单测同一套）：
   * orig 为按下时 {x,y,width,height}，dx/dy 为画布坐标位移。
   * mode='move' 或 'resize-nw|n|ne|w|e|sw|s|se'；最小尺寸 20。
   */
  function dragLayerRect(orig, mode, dx, dy) {
    var o = orig || { x: 0, y: 0, width: 0, height: 0 };
    if (mode === 'move') {
      return { x: Math.round(o.x + dx), y: Math.round(o.y + dy),
        width: o.width, height: o.height };
    }
    var corner = String(mode || '').replace(/^resize-/, '');
    var x = o.x, y = o.y, w = o.width, h = o.height;
    if (corner.indexOf('e') >= 0) w = o.width + dx;
    if (corner.indexOf('s') >= 0) h = o.height + dy;
    if (corner.indexOf('w') >= 0) { x = o.x + dx; w = o.width - dx; }
    if (corner.indexOf('n') >= 0) { y = o.y + dy; h = o.height - dy; }
    w = Math.max(20, Math.round(w));
    h = Math.max(20, Math.round(h));
    return {
      x: Math.round(corner.indexOf('w') >= 0 ? o.x + o.width - w : x),
      y: Math.round(corner.indexOf('n') >= 0 ? o.y + o.height - h : y),
      width: w, height: h,
    };
  }
  /** 点选命中：最上层可见图层；音乐图层靠编辑标记点选（showOnCanvas 无关） */
  function topLayerAtPoint(layers, point) {
    var list = layers || [];
    for (var i = list.length - 1; i >= 0; i -= 1) {
      var l = list[i];
      if (!l.visible && l.type !== 'audio') continue;
      if (point.x >= l.x && point.x <= l.x + l.width &&
          point.y >= l.y && point.y <= l.y + l.height) return l;
    }
    return null;
  }

  /* ---- v0.5.0：进度倒数颜色 / 素材去重 ---- */
  /** 剩余秒数 -> 颜色档：>60 绿、<=60 黄、<=10 红 */
  function progressColor(remainingSec) {
    var r = Number(remainingSec);
    if (!Number.isFinite(r)) return 'green';
    if (r <= 10) return 'red';
    if (r <= 60) return 'yellow';
    return 'green';
  }
  /** 素材去重键：路径统一斜杠/大小写（Windows），无路径用名称+大小 */
  function mediaKey(media) {
    var m = media || {};
    if (m.path) return 'path:' + String(m.path).replace(/\\/g, '/').toLowerCase();
    return 'name:' + String(m.name || '').toLowerCase() + ':' + (m.size || 0);
  }
  function findDuplicateMedia(list, candidate) {
    var key = mediaKey(candidate);
    return (list || []).find(function (m) { return mediaKey(m) === key; }) || null;
  }

  /* ---- v0.7.0：预案结束动作 / 保存默认名 ---- */
  const END_ACTIONS = ['loop', 'freeze', 'next', 'goto'];
  /** 主画面图层：第一个可见视频/播放列表（结束动作以它播完为准） */
  function mainVideoLayer(scene) {
    const layers = (scene && scene.layers) || [];
    return layers.find((l) => l.visible &&
      (l.type === 'video' || l.type === 'playlist')) ||
      layers.find((l) => l.type === 'video' || l.type === 'playlist') || null;
  }
  /** 预案结束动作：scene.endAction={type,targetId}；旧预案按主视频
      playMode/endMode 推导（循环->loop，nextCue->next，其余->freeze）。 */
  function presetEndAction(scene) {
    const ea = scene && scene.endAction;
    if (ea && END_ACTIONS.includes(ea.type)) {
      return { type: ea.type, targetId: ea.targetId || '' };
    }
    const main = mainVideoLayer(scene);
    if (!main || main.playMode === 'loop' || main.loop === true) {
      return { type: 'loop', targetId: '' };
    }
    if (main.endMode === 'nextCue') return { type: 'next', targetId: '' };
    return { type: 'freeze', targetId: '' };
  }
  /** 清单113 旧预案播完动作迁移到主图层后删除预案级字段（兼容旧工程） */
  function migratePresetEndAction(scene) {
    if (!scene) return scene;
    const ea = scene.endAction;
    if (ea && END_ACTIONS.includes(ea.type)) {
      const main = mainVideoLayer(scene) ||
        (scene.layers || []).find((l) => l.type === 'image');
      if (main && !(main.endAction && LAYER_END_ACTIONS.includes(main.endAction.type) &&
          (main.endAction.type === 'next' || main.endAction.type === 'goto'))) {
        setLayerEndAction(main, ea.type, ea.targetId || '');
      }
    }
    delete scene.endAction;
    return scene;
  }
  /** 旧 API 保留兼容（界面已不用）：设置预案结束动作 */

  function setPresetEndAction(scene, type, targetId) {
    if (!scene || !END_ACTIONS.includes(type)) return null;
    scene.endAction = { type: type, targetId: targetId || '' };
    const main = mainVideoLayer(scene);
    if (main) {
      if (type === 'loop') { main.playMode = 'loop'; main.loop = true; }
      else {
        main.playMode = 'once'; main.loop = false;
        main.endMode = (type === 'next' || type === 'goto')
          ? 'nextCue' : 'freeze';
      }
    }
    return scene.endAction;
  }
  /** 去扩展名的素材名（17、主画面.jpg -> 17、主画面） */
  function stripExtension(name) {
    return String(name || '').replace(/\.[^.\\/]+$/, '').trim();
  }
  /** 保存预案默认名：主画面素材名（去扩展名）；无素材返回 ''。
      优先图层 mediaId 对应素材名，其次图层名/源文件名。 */
  function defaultPresetName(scene, mediaList) {
    const layers = (scene && scene.layers) || [];
    const main = layers.find((l) => l.visible &&
        ['video', 'image', 'playlist', 'pdf'].includes(l.type)) ||
      layers.find((l) => ['video', 'image', 'audio'].includes(l.type));
    if (!main) return '';
    const media = (mediaList || []).find((m) => m.id === main.mediaId);
    const raw = (media && media.name) || main.name ||
      (main.src ? fileNameOf(decodeURIComponent(String(main.src))) : '');
    return stripExtension(raw);
  }
  /** 画布名还是自动名（预案 N/新预案/空）时，保存前换成素材默认名；
      用户改过名（nameEdited 或非自动名）绝不覆盖。返回是否改名。 */
  function applyDefaultPresetName(scene, mediaList) {
    if (!scene || scene.nameEdited) return false;
    const cur = String(scene.name || '').trim();
    if (cur && !/^(预案\s*\d+|新预案|未命名.*)$/.test(cur)) return false;
    const def = defaultPresetName(scene, mediaList);
    if (!def) return false;
    scene.name = def;
    return true;
  }


  /** 保存工程默认名（Zhang 定版）：Adou+月日+时间，如 Adou1222-1541，
      不要年份。保存对话框预填，用户可改。 */
  function projectFileName(date) {
    const d = date instanceof Date ? date : new Date(date || Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    return 'Adou' + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
      pad(d.getHours()) + pad(d.getMinutes());
  }

  /** 双击工程文件启动参数（清单67）：从 argv 里挑工程文件路径。
      只认 .json/.adouplay/.stageplay，跳过开关与 Electron/脚本自身参数；
      exists 可选回调过滤不存在的路径。找不到返回 ''。 */
  function projectPathFromArgv(argv, exists) {
    const list = Array.isArray(argv) ? argv : [];
    for (const arg of list) {
      const v = String(arg || '');
      if (!v || v.startsWith('-')) continue;
      if (!/\.(json|adouplay|stageplay)$/i.test(v)) continue;
      if (/(^|[\\/])package\.json$/i.test(v)) continue;
      if (exists && !exists(v)) continue;
      return v;
    }
    return '';
  }

  /**
   * 打开工程前的抢救（v0.9.0 清单64）：旧工程/异常结构尽量找回预案，
   * 绝不静默打开成空白。
   * - 外层包了一层 {project:{...}} / {data:{...}} 时解包；
   * - 预案在 presets 键下（异版字段）时搬回 scenes；
   * - scenes 空但 previewScene/programSnapshot 有图层时，
   *   用画布/节目副本重建一个预案（编辑好的内容不丢）。
   * 返回抢救后的克隆，不修改入参。
   */
  function salvageProjectData(data) {
    let p = clone(isObj(data) ? data : {});
    if (!Array.isArray(p.scenes) && isObj(p.project)) {
      p = clone(p.project);
    }
    if (!Array.isArray(p.scenes) && isObj(p.data)) {
      p = clone(p.data);
    }
    if (!Array.isArray(p.scenes) && Array.isArray(p.presets)) {
      p.scenes = p.presets;
    }
    if (!Array.isArray(p.scenes)) p.scenes = [];
    p.scenes = p.scenes.filter(isObj);
    if (!p.scenes.length) {
      const cand = [p.previewScene, p.programSnapshot]
        .find((s) => s && Array.isArray(s.layers) && s.layers.length);
      if (cand) {
        const scene = clone(cand);
        if (!scene.id) scene.id = uid('scene');
        if (!scene.name) scene.name = '预案 1';
        p.scenes = [scene];
        p.previewSceneId = scene.id;
        p.programSceneId = scene.id;
      }
    }
    return p;
  }

  /**
   * 输出帧同步的统一时钟（v0.9.0 清单63）：控制端在播出/快进/暂停
   * 时下发 sync={epoch(墙钟ms), baseTime(秒), playing}，各输出窗口
   * 按同一墙钟算应播到的时间，漂移超阈值就对齐。同一输出窗口内
   * 多块屏幕更进一步：只解码一份、其余切片画同一帧（output.js）。
   * 返回应播时间（秒），无法计算返回 null。循环图层在裁剪区间内回绕，
   * 非循环钳在区间末尾附近。
   */
  function expectedSyncTime(sync, layer, duration, nowMs) {
    // 清单155 每图层独立时钟：同素材拖两次是两个实例，
    // 拖一路进度只改那一路，不串另一路。克隆共用源的时钟：
    // 时钟打在源 id 上，克隆按 cloneOf 查，不能退回全局时钟漂移。
    if (sync && layer && isObj(sync.layerClocks)) {
      const clock = (layer.cloneOf && sync.layerClocks[layer.cloneOf]) ||
        (layer.id && sync.layerClocks[layer.id]);
      if (isObj(clock)) sync = clock;
    }
    if (!isObj(sync) || !sync.playing || !(finNum(duration, 0) > 0)) {
      return null;
    }
    duration = finNum(duration, 0);
    const range = trimRange(layer || {}, duration);
    const start = range.start;
    const end = range.end === Infinity ? duration : range.end;
    if (!(end > start)) return null;
    // baseTime = epoch 时刻距裁剪入点的秒数（播出重启为 0，快进为目标-入点）
    const base = Math.max(0, finNum(sync.baseTime, 0));
    const elapsed = Math.max(0, (finNum(nowMs, Date.now()) -
      finNum(sync.epoch, 0)) / 1000);
    let t = start + base + elapsed;
    const loop = !layer || layerLoops(layer);
    if (loop) {
      const span = end - start;
      t = start + (((t - start) % span) + span) % span;
    } else {
      t = Math.min(t, Math.max(start, end - 0.05));
    }
    return t;
  }

  /** 清单123 主时钟漂移校准决策：小漂移微调倍速（不跳帧），
      大漂移直接 seek。diff=应播-当前（正=落后要加速）。
      循环图层按环形最短距离算，避免回绕点误判。 */
  function driftCorrection(current, expected, duration, loop, span) {
    var cur = Number(current), exp = Number(expected);
    if (!Number.isFinite(cur) || !Number.isFinite(exp)) {
      return { action: 'none', rate: 1, diff: 0 };
    }
    var diff = exp - cur;
    // 循环回绕的周期是裁剪区间长度（span），不是整片时长：
    // trim 10~20 循环时 19.9 与 10.1 只差 0.2，不能按 60 秒算误 seek
    var dur = Math.max(0, finNum(span, 0)) || Math.max(0, finNum(duration, 0));
    if (loop && dur > 0) {
      diff = ((diff % dur) + dur * 1.5) % dur - dur / 2;
    }
    var ad = Math.abs(diff);
    if (ad <= 0.04) return { action: 'none', rate: 1, diff: diff };
    if (ad > 0.35) return { action: 'seek', rate: 1, diff: diff, target: exp };
    var rate = Math.max(0.94, Math.min(1.06, 1 + diff * 0.15));
    return { action: 'rate', rate: rate, diff: diff };
  }

  /** 清单124 预览档位：视频越多预览越省。mpv 接管且 >=3 路时
      画布预览改低帧步进（暂停解码、按主时钟跳帧），输出 mpv
      全量硬解不变——六路 4K 时预览不再抢六份 Chromium 解码。
      1-2 路保持全帧预览（Zhang 实测两路已流畅，手感不降）。 */
  function previewProfile(videoCount, mpvOwned) {
    var n = Math.max(0, Math.floor(Number(videoCount) || 0));
    if (mpvOwned && n >= 5) {
      return { canvasCap: 640, echoCap: 320, echoFps: 8,
        previewFps: 2, lowFpsPreview: true };
    }
    if (mpvOwned && n >= 3) {
      return { canvasCap: 960, echoCap: 480, echoFps: 10,
        previewFps: 4, lowFpsPreview: true };
    }
    if (n >= 5) {
      return { canvasCap: 960, echoCap: 480, echoFps: 10,
        previewFps: 0, lowFpsPreview: false };
    }
    if (n >= 3) {
      return { canvasCap: 1280, echoCap: 640, echoFps: 15,
        previewFps: 0, lowFpsPreview: false };
    }
    return { canvasCap: 1600, echoCap: 640, echoFps: 15,
      previewFps: 0, lowFpsPreview: false };
  }

  /** 清单125 只解一份：mpv 接管时画布/回显预览不再原芯重复
      解码，改用 mpv 自己那一份解码的抓帧小图（screenshot-to-file
      低频）。抓帧总预算封顶约 12 帧/秒分给各图层，六路时每路
      2fps——预览跳帧、输出全量硬解不变，帧本身就是 mpv 输出
      那一帧，与主时钟同帧。原芯/未接管时 shared=false。 */
  function sharedFrameProfile(videoCount, mpvOwned) {
    var n = Math.max(0, Math.floor(Number(videoCount) || 0));
    if (!mpvOwned || n < 1) {
      return { shared: false, fpsPerLayer: 0, aggregateFps: 0 };
    }
    var fps = n === 1 ? 8 : n === 2 ? 6 : n === 3 ? 4
      : n === 4 ? 3 : Math.max(1, Math.floor(12 / n));
    return { shared: true, fpsPerLayer: fps, aggregateFps: fps * n };
  }

  /** 清单127-129 播放芯归一：默认 mpv；纹理芯真机更卡已隐藏，
      旧 texture 值自动降级 mpv（抓帧预览）；只有明确选原芯才原芯。 */
  function normalizePlaybackCore(v) {
    // 清单162 只显示浏览器核心+MPV，默认MPV；原生芯隐藏，
    // 旧存档 native/texture 一律迁到 MPV（不黑、不丢选择语义）
    if (v === 'browser' || v === 'original' || v === '原芯') return 'browser';
    return 'mpv';
  }
  function coreUsesMpv(v) { return normalizePlaybackCore(v) === 'mpv'; }
  function formatTrimTime(sec) {
    var cs = Math.max(0, Math.round((Number(sec) || 0) * 100));
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return pad(Math.floor(cs / 6000)) + ':' + pad(Math.floor(cs / 100) % 60) + '.' + pad(cs % 100);
  }
  function parseTrimTime(text) {
    var s = String(text == null ? '' : text).trim();
    var m = /^(?:(\d+):)?([0-5]?\d)(?:\.(\d{1,2}))?$/.exec(s);
    if (!m) { var n = Number(s); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null; }
    return Math.round(((Number(m[1]) || 0) * 60 + Number(m[2]) +
      (Number((m[3] || '0').padEnd(2, '0')) / 100)) * 100) / 100;
  }
  /** 清单163 视频裁切归一：黄框内播，框外去头尾；至少留0.1秒 */
  function normalizeTrim(layer, duration) {
    var dur = Math.max(0, Number(duration) || Number(layer && layer.duration) || 0);
    var start = Math.max(0, Number(layer && layer.trimIn) || 0);
    var end = Number(layer && layer.trimOut) || 0;
    if (dur > 0) { start = Math.min(start, Math.max(0, dur - 0.1)); if (end > dur) end = dur; }
    if (end > 0 && end <= start + 0.05) end = dur > 0 ? Math.min(dur, start + 0.1) : start + 0.1;
    return { trimIn: Math.round(start * 100) / 100,
      trimOut: end > 0 && !(dur > 0 && end >= dur - 0.01) ? Math.round(end * 100) / 100 : 0,
      duration: dur };
  }
  /** 清单130 mpv 真出画面判定：file-loaded 不算出画面（vo 黑/
      子窗口被盖时它照样发）。必须同时有 vo、视频参数、播放
      时间、抓帧成功才算健康接管；超时按卡住阶段给原因回退
      原芯，绝不藏原画面等黑屏。 */
  function mpvHealthDecision(o) {
    o = o || {};
    var elapsed = Number(o.elapsedMs) || 0;
    var timeout = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 4000;
    if (o.processExited) return { state: 'fallback', reason: 'mpv 进程已退出' };
    if (o.ipcConnected && o.fileLoaded && o.vo &&
        Number(o.videoWidth) > 0 && Number(o.videoHeight) > 0 &&
        o.playbackTime != null && o.screenshotOk) {
      return { state: 'healthy', reason: '' };
    }
    if (elapsed < timeout) return { state: 'pending', reason: '' };
    var reason = !o.ipcConnected ? 'mpv IPC 未连上（进程没起来）'
      : !o.fileLoaded ? 'mpv 未载入文件（file-loaded 未到）'
      : !o.vo ? 'mpv 视频输出未创建（vo 为空）'
      : !(Number(o.videoWidth) > 0 && Number(o.videoHeight) > 0)
        ? 'mpv 无视频参数（解码未出帧）'
      : o.playbackTime == null ? 'mpv 无播放时间（未开始播放）'
      : 'mpv 抓帧失败（解码帧拿不到）';
    return { state: 'fallback', reason: reason };
  }
  /** 清单126 预览覆盖矩形：渲染端 DIP 屏幕坐标 -> 物理像素，
      并裁到控制窗客户区内（覆盖窗不能溢出画布/回显框）。 */
  function textureOverlayRect(rect, clip, scaleFactor) {
    if (!rect || !(rect.width >= 2) || !(rect.height >= 2)) return null;
    var sf = Number(scaleFactor) > 0 ? Number(scaleFactor) : 1;
    var x = rect.x, y = rect.y;
    var right = rect.x + rect.width, bottom = rect.y + rect.height;
    if (clip) {
      x = Math.max(x, clip.x); y = Math.max(y, clip.y);
      right = Math.min(right, clip.x + clip.width);
      bottom = Math.min(bottom, clip.y + clip.height);
    }
    if (right - x < 2 || bottom - y < 2) return null;
    return {
      x: Math.round(x * sf), y: Math.round(y * sf),
      w: Math.round((right - x) * sf), h: Math.round((bottom - y) * sf),
      // 源裁剪比例：被 clip 裁掉多少，镜像时按比例取源区域
      cropLeft: (x - rect.x) / rect.width,
      cropTop: (y - rect.y) / rect.height,
      cropRight: (rect.x + rect.width - right) / rect.width,
      cropBottom: (rect.y + rect.height - bottom) / rect.height,
    };
  }

  return {
    uid, clone, progressColor, mediaKey, findDuplicateMedia, refreshLayerIds, BLEND_MODES, FIT_MODES, PLAY_MODES, END_MODES, WIDGET_KINDS,
    projectFileName, projectPathFromArgv, salvageProjectData, expectedSyncTime,
    driftCorrection, previewProfile, sharedFrameProfile,
    normalizePlaybackCore, coreUsesMpv, mpvHealthDecision, textureOverlayRect,
    SCREEN_COLORS, screenColor, cleanRect, syncScreenRects, normalizeScreen,
    normalizeDisplayPort, createDisplayPort, portRect, rectIntersection,
    screenIsMapped, screenFootprint, setScreenFootprint, syncScreenSize,
    layoutBounds, mappedScreens, canvasCoveringLayout, canvasFittingLayout, screenWarnings,
    portBoundToOutput, portForOutput, screenPortSlice, setPortPhysicalSize,
    normalizeCanvas,
    sliceTransform, slicesForPort, nextNumberedName, migrateLegacyScreens,
    clampRectInside, aspectResize, layerAspectRatio, applyKeepAspect,
    autoDetectPorts, autoSetupDisplayScreens, waveformPeaks,
    presetVolumeValue, parseNumberInput,
    createEmptyProject, isDemoSeedProject, saveCanvasAsPreset, updatePresetFromCanvas,
    END_ACTIONS, LAYER_END_ACTIONS, layerEndAction, setLayerEndAction,
    normalizeLayerEndAction, layerLoops, soundEffectiveId, migratePresetEndAction, mainVideoLayer, presetEndAction, setPresetEndAction,
    stripExtension, defaultPresetName, applyDefaultPresetName,
    createLayer, normalizeLayer, createScene, duplicateScene,
    moveLayer, moveLayerToEdge, duplicateLayer,
    clampRegion, splitRegion, fullRegion, outputTransform,
    createScreen,
    createPlaylistItem, advancePlaylist,
    formatClock, formatDuration, countdownRemaining, countupElapsed,
    startCountdown, pauseCountdown, resetCountdown,
    startCountup, pauseCountup, resetCountup, parseHms, formatHms, hexToRgba,
    trimRange, normalizeTrim, formatTrimTime, parseTrimTime, videoEndAction, playEndDecision,
    createCue, advanceCue,
    createHistory, midiMatches,
    normalizeProject, AUDIO_LAYER_TYPES, isAudioLayer, audioLayersOf,
    normalizeSceneAudio, toggleSceneSound, designateNewAudioLayer, decideAudioOwner,
    mediaTypeForPath, docFlipTarget, isDocPath, pathToFileUrl, fileUrlToPath, fileNameOf, joinPath,
    packageProjectData, applyBaseDir, normalizeWebUrl, sceneMissingMedia, audioLevelFromDb, presetEndActionIcon,
    nextPresetIndex, currentPresetIndex, shortcutBadgeText, assignShortcut, deletePresetGroup,
    isValidThumbnail, thumbnailSize, dragLayerRect, topLayerAtPoint,
    snapValue, snapLayerRect, rectForDrop, rectForNewMedia, cropPercents, cropBox, projectDisplayName, reorderItem,
    mpvLayerEligible, mpvEligibleLayerIds, mpvPlacements,
    nativeLayerEligible, nativeEligibleLayerIds, nativePlacements, nativeHealthDecision,
    createSwitchGate, fadeEnvelope, audioFadeGain, switchKeyMedia, capLog,
    baseNameOf, matchRelink, backupFileName, backupRotation,
    LAYOUT_MODULES, LAYOUT_ZONES, defaultLayout, normalizeLayout,
    moveModule, resizeLayout, defaultLayoutsByMode, normalizeLayoutsByMode,
  };
});
