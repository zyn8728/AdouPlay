'use strict';
/* 纯逻辑冒烟测试：node test/logic.test.js */
const assert = require('assert');
const L = require('../renderer/logic.js');

const canvas = { width: 1920, height: 1080 };

// 图层不限数量：建 200 层不报错，顺序操作正常
const scene = L.createScene('测试', []);
for (let i = 0; i < 200; i += 1) {
  scene.layers.push(L.createLayer(i % 2 ? 'text' : 'color', canvas, { name: '层' + i }));
}
assert.strictEqual(scene.layers.length, 200);
const topId = scene.layers[199].id;
assert.strictEqual(L.moveLayer(scene.layers, topId, +1), false, '最顶层不能再上移');
assert.strictEqual(L.moveLayer(scene.layers, topId, -1), true);
assert.strictEqual(scene.layers[198].id, topId);
const copy = L.duplicateLayer(scene.layers, topId);
assert.ok(copy && copy.id !== topId);
assert.strictEqual(scene.layers.length, 201);

// 场景复制换新 id
const sceneCopy = L.duplicateScene(scene);
assert.notStrictEqual(sceneCopy.id, scene.id);
assert.notStrictEqual(sceneCopy.layers[0].id, scene.layers[0].id);

// 输出区域：均分拼接无缝覆盖整幅画布
for (const n of [1, 2, 3, 4, 6]) {
  let covered = 0;
  for (let i = 0; i < n; i += 1) {
    const r = L.splitRegion(canvas, n, i);
    assert.strictEqual(r.x, covered, `n=${n} 第${i}路应紧接上一路`);
    assert.strictEqual(r.height, canvas.height);
    covered += r.width;
  }
  assert.strictEqual(covered, canvas.width, `n=${n} 均分应正好覆盖画布宽度`);
}

// 区域夹取
assert.deepStrictEqual(
  L.clampRegion({ x: -50, y: 2000, width: 9999, height: 10 }, canvas),
  { x: 0, y: 1064, width: 1920, height: 16 }
);

// 输出变换：右半幅区域铺满 1920x1080 屏幕
const t = L.outputTransform({ x: 960, y: 0, width: 960, height: 1080 },
  { width: 1920, height: 1080 }, 'stretch');
assert.strictEqual(t.scaleX, 2);
assert.strictEqual(t.offsetX, -1920);
assert.strictEqual(t.scaleY, 1);
// contain 等比留黑边
const tc = L.outputTransform({ x: 0, y: 0, width: 1920, height: 1080 },
  { width: 1920, height: 1920 }, 'contain');
assert.strictEqual(tc.scaleX, 1);
assert.strictEqual(tc.offsetY, 420);

// Cue 推进：跨 cue、循环、播完
const cues = [L.createCue('a', 'A', 5), L.createCue('b', 'B', 10), L.createCue('c', 'C', 3)];
let r = L.advanceCue(cues, { index: 0, elapsed: 4.5 }, 1, true);
assert.deepStrictEqual([r.index, r.elapsed, r.changed, r.finished], [1, 0.5, true, false]);
r = L.advanceCue(cues, { index: 2, elapsed: 2.5 }, 1, true);
assert.deepStrictEqual([r.index, r.elapsed, r.changed], [0, 0.5, true], '循环回到第一个');
r = L.advanceCue(cues, { index: 2, elapsed: 2.5 }, 1, false);
assert.strictEqual(r.finished, true, '不循环时播完结束');
r = L.advanceCue([], { index: 0, elapsed: 0 }, 1, true);
assert.strictEqual(r.finished, true);

// 素材类型与 Windows 路径转 URL
assert.strictEqual(L.mediaTypeForPath('D:\\素材\\开场.MP4'), 'video');
assert.strictEqual(L.mediaTypeForPath('C:/pic/logo.png'), 'image');
assert.strictEqual(L.mediaTypeForPath('C:/doc/readme.txt'), null);
assert.strictEqual(
  L.pathToFileUrl('D:\\素材 视频\\开场.mp4'),
  'file:///D:/%E7%B4%A0%E6%9D%90%20%E8%A7%86%E9%A2%91/%E5%BC%80%E5%9C%BA.mp4'
);
assert.strictEqual(L.fileNameOf('D:\\素材\\开场.mp4'), '开场.mp4');

// ---- 播放模式 / 结束模式决策 ----
assert.deepStrictEqual(L.PLAY_MODES, ['loop', 'once', 'times', 'duration']);
assert.deepStrictEqual(L.END_MODES, ['freeze', 'hide', 'black', 'nextCue']);
assert.strictEqual(L.playEndDecision({ playMode: 'loop', endMode: 'hide' }, { playCount: 99 }), 'loop');
assert.strictEqual(L.playEndDecision({ playMode: 'once', endMode: 'hide' }, { playCount: 1 }), 'hide');
assert.strictEqual(L.playEndDecision({ playMode: 'once', endMode: 'nextCue' }, { playCount: 1 }), 'nextCue');
assert.strictEqual(L.playEndDecision({ playMode: 'once' }, {}), 'freeze', 'endMode 缺省定格');
assert.strictEqual(L.playEndDecision({ playMode: 'once', endMode: 'bogus' }, {}), 'freeze');
// times：playCount 含刚播完的这一次
const timesLayer = { playMode: 'times', playTimes: 3, endMode: 'black' };
assert.strictEqual(L.playEndDecision(timesLayer, { playCount: 1 }), 'loop');
assert.strictEqual(L.playEndDecision(timesLayer, { playCount: 2 }), 'loop');
assert.strictEqual(L.playEndDecision(timesLayer, { playCount: 3 }), 'black');
assert.strictEqual(L.playEndDecision({ playMode: 'times', playTimes: 1, endMode: 'nextCue' }, { playCount: 1 }), 'nextCue');
// duration：未到时重播，到时走 endMode；playDurationSec=0 视为未设置直接结束
const durLayer = { playMode: 'duration', playDurationSec: 30, endMode: 'nextCue' };
assert.strictEqual(L.playEndDecision(durLayer, { playCount: 1, elapsedSec: 10 }), 'loop');
assert.strictEqual(L.playEndDecision(durLayer, { playCount: 2, elapsedSec: 29.9 }), 'loop');
assert.strictEqual(L.playEndDecision(durLayer, { playCount: 2, elapsedSec: 30 }), 'nextCue');
assert.strictEqual(L.playEndDecision({ playMode: 'duration', playDurationSec: 0, endMode: 'hide' },
  { playCount: 1, elapsedSec: 5 }), 'hide');
// videoEndAction 兼容：旧 loop 字段、无 state
assert.strictEqual(L.videoEndAction({ loop: true }), 'loop');
assert.strictEqual(L.videoEndAction({ loop: false, endMode: 'hide' }), 'hide');
assert.strictEqual(L.videoEndAction({ playMode: 'times', playTimes: 2, endMode: 'freeze' }), 'loop');
assert.strictEqual(L.playEndDecision(null, {}), 'freeze');

// 图层新字段默认值与 loop 同步
const pdfLayer = L.createLayer('pdf', canvas);
assert.strictEqual(pdfLayer.pdfPage, 1);
assert.strictEqual(pdfLayer.playTimes, 1);
assert.strictEqual(pdfLayer.playDurationSec, 0);
assert.strictEqual(L.createLayer('video', canvas, { playMode: 'times', playTimes: 3 }).loop, false);
assert.strictEqual(L.createLayer('video', canvas, { loop: false }).playMode, 'once');
const norm = L.normalizeLayer({ type: 'video', playMode: 'duration', playDurationSec: 12, endMode: 'nextCue' }, canvas);
assert.strictEqual(norm.loop, false);
assert.strictEqual(norm.endMode, 'nextCue');
assert.strictEqual(L.normalizeLayer({ type: 'video', loop: false }, canvas).playMode, 'once');
assert.strictEqual(L.normalizeLayer({ type: 'video', playMode: 'bogus', playTimes: 0, pdfPage: 0 }, canvas).playMode, 'loop');
assert.strictEqual(L.normalizeLayer({ type: 'video', playTimes: 0, pdfPage: 0 }, canvas).playTimes, 1);
assert.strictEqual(L.normalizeLayer({ type: 'video', pdfPage: 0 }, canvas).pdfPage, 1);

// ---- 撤销历史 ----
const hist = L.createHistory(3);
assert.strictEqual(hist.canUndo(), false);
assert.strictEqual(hist.undo('A'), null);
hist.push('A');
hist.push('A'); // 连续相同去重
hist.push('B');
assert.strictEqual(hist.canUndo(), true);
assert.strictEqual(hist.undo('C'), 'B');
assert.strictEqual(hist.canRedo(), true);
assert.strictEqual(hist.undo('B'), 'A');
assert.strictEqual(hist.undo('A'), null);
assert.strictEqual(hist.redo('A'), 'B');
assert.strictEqual(hist.redo('B'), 'C');
assert.strictEqual(hist.redo('C'), null);
// push 清空 redo 栈
assert.strictEqual(hist.undo('C'), 'B');
hist.push('X');
assert.strictEqual(hist.canRedo(), false);
assert.strictEqual(hist.redo('X'), null);
// limit 截断最旧
const hist2 = L.createHistory(2);
hist2.push('1'); hist2.push('2'); hist2.push('3');
assert.strictEqual(hist2.undo('4'), '3');
assert.strictEqual(hist2.undo('3'), '2');
assert.strictEqual(hist2.undo('2'), null, '最旧的 1 已被 limit 挤掉');
hist2.clear();
assert.strictEqual(hist2.canUndo(), false);
assert.strictEqual(hist2.canRedo(), false);
// push 变更后状态的用法：undo 跳过与当前相同的栈顶
const hist3 = L.createHistory();
hist3.push('A'); hist3.push('B');
assert.strictEqual(hist3.undo('B'), 'A');
assert.strictEqual(hist3.redo('A'), 'B');

// ---- fileUrlToPath / joinPath ----
assert.strictEqual(L.fileUrlToPath('file:///D:/a%20b.mp4'), 'D:\\a b.mp4');
assert.strictEqual(L.fileUrlToPath('file:///home/u/a%20b.mp4'), '/home/u/a b.mp4');
assert.strictEqual(L.fileUrlToPath('file://server/share/a.mp4'), '\\\\server\\share\\a.mp4');
assert.strictEqual(L.fileUrlToPath('https://example.com/a.mp4'), null);
assert.strictEqual(L.fileUrlToPath(L.pathToFileUrl('D:\\素材 视频\\开场.mp4')), 'D:\\素材 视频\\开场.mp4');
assert.strictEqual(L.joinPath('D:\\proj', 'media/a.mp4'), 'D:\\proj\\media\\a.mp4');
assert.strictEqual(L.joinPath('D:/proj/', 'media\\a.mp4'), 'D:\\proj\\media\\a.mp4');
assert.strictEqual(L.joinPath('/home/u/proj', 'media/a.mp4'), '/home/u/proj/media/a.mp4');
assert.strictEqual(L.joinPath('/home/u/proj/', './media/a.mp4'), '/home/u/proj/media/a.mp4');
assert.strictEqual(L.joinPath('', 'media/a.mp4'), 'media/a.mp4');
assert.strictEqual(L.joinPath('D:\\proj', 'E:\\else\\a.mp4'), 'E:\\else\\a.mp4');

// ---- 工程打包 ----
const pkgInput = {
  version: 2,
  canvas: canvas,
  media: [
    { id: 'm1', name: '开场', path: 'D:\\素材\\开场.mp4', url: 'file:///D:/%E7%B4%A0%E6%9D%90/%E5%BC%80%E5%9C%BA.mp4', type: 'video', groupId: '' },
    { id: 'm2', name: '同名', path: 'E:\\other\\开场.mp4', url: '', type: 'video', groupId: '' },
    { id: 'm3', name: '文档', path: 'D:\\素材\\说明.pdf', url: '', type: 'pdf', groupId: '' },
  ],
  scenes: [{
    id: 's1', name: '预案', groupId: '', isMainKV: false,
    layers: [
      { id: 'l1', type: 'video', src: 'file:///D:/%E7%B4%A0%E6%9D%90/%E5%BC%80%E5%9C%BA.mp4' },
      { id: 'l2', type: 'image', src: 'data:image/png;base64,AAAA' },
      { id: 'l3', type: 'playlist', src: '', items: [
        { src: 'file:///E:/other/%E5%BC%80%E5%9C%BA.mp4', type: 'video', name: '同名', duration: 0 },
        { src: 'https://example.com/x.mp4', type: 'video', name: '远程', duration: 0 },
      ] },
    ],
  }],
  previewScene: { id: 's1', name: '预案', layers: [
    { id: 'l9', type: 'pdf', src: 'file:///D:/%E7%B4%A0%E6%9D%90/%E8%AF%B4%E6%98%8E.pdf', pdfPage: 2 },
  ] },
  programSnapshot: null,
};
const pkgSnapshot = JSON.stringify(pkgInput);
const packed = L.packageProjectData(pkgInput);
assert.strictEqual(JSON.stringify(pkgInput), pkgSnapshot, 'packageProjectData 不得修改入参');
assert.deepStrictEqual(packed.files, [
  { from: 'D:\\素材\\开场.mp4', to: 'media/开场.mp4' },
  { from: 'E:\\other\\开场.mp4', to: 'media/开场-2.mp4' },
  { from: 'D:\\素材\\说明.pdf', to: 'media/说明.pdf' },
]);
assert.strictEqual(packed.project.media[0].path, 'media/开场.mp4');
assert.strictEqual(packed.project.media[0].url, '');
assert.strictEqual(packed.project.media[1].path, 'media/开场-2.mp4');
assert.strictEqual(packed.project.scenes[0].layers[0].src, 'media/开场.mp4', '同源复用同一目标');
assert.strictEqual(packed.project.scenes[0].layers[1].src, 'data:image/png;base64,AAAA', 'data: 不动');
assert.strictEqual(packed.project.scenes[0].layers[2].items[0].src, 'media/开场-2.mp4');
assert.strictEqual(packed.project.scenes[0].layers[2].items[1].src, 'https://example.com/x.mp4', 'http: 不动');
assert.strictEqual(packed.project.previewScene.layers[0].src, 'media/说明.pdf');

// ---- applyBaseDir 还原相对路径（Windows） ----
const restored = L.applyBaseDir(packed.project, 'F:\\演出工程');
assert.strictEqual(restored.media[0].path, 'F:\\演出工程\\media\\开场.mp4');
assert.strictEqual(restored.media[0].url, L.pathToFileUrl('F:\\演出工程\\media\\开场.mp4'));
assert.strictEqual(restored.scenes[0].layers[0].src, L.pathToFileUrl('F:\\演出工程\\media\\开场.mp4'));
assert.strictEqual(restored.scenes[0].layers[1].src, 'data:image/png;base64,AAAA');
assert.strictEqual(restored.scenes[0].layers[2].items[1].src, 'https://example.com/x.mp4');
assert.strictEqual(packed.project.media[0].path, 'media/开场.mp4', 'applyBaseDir 不得修改入参');
const restoredPosix = L.applyBaseDir(packed.project, '/home/u/proj');
assert.strictEqual(restoredPosix.media[1].path, '/home/u/proj/media/开场-2.mp4');

// ---- MIDI 匹配 ----
assert.strictEqual(L.midiMatches({ kind: 'note', channel: 0, number: 60 },
  { kind: 'note', channel: 0, number: 60, value: 100 }), true);
assert.strictEqual(L.midiMatches({ kind: 'note', channel: 0, number: 60 },
  { kind: 'note', channel: 0, number: 60, value: 0 }), false, 'note-off 不触发');
assert.strictEqual(L.midiMatches({ kind: 'cc', channel: 1, number: 7 },
  { kind: 'cc', channel: 1, number: 7, value: 127 }), true);
assert.strictEqual(L.midiMatches({ kind: 'cc', channel: 1, number: 7 },
  { kind: 'cc', channel: 1, number: 7, value: 0 }), false);
assert.strictEqual(L.midiMatches({ kind: 'note', channel: 0, number: 60 },
  { kind: 'note', channel: 1, number: 60, value: 100 }), false);
assert.strictEqual(L.midiMatches(null, { kind: 'note', channel: 0, number: 60, value: 1 }), false);
assert.strictEqual(L.midiMatches({ kind: 'note', channel: 0, number: 60 }, null), false);
assert.strictEqual(L.midiMatches({}, {}), false);

// ---- PDF 素材类型 ----
assert.strictEqual(L.mediaTypeForPath('D:\\doc\\说明.PDF'), 'pdf');
assert.strictEqual(L.mediaTypeForPath('/home/u/a.pdf'), 'pdf');
assert.strictEqual(L.mediaTypeForPath('D:\\doc\\汇报.pptx'), 'pdf', 'pptx 逐页文档');
assert.strictEqual(L.mediaTypeForPath('D:\\doc\\汇报.PPT'), 'pdf', 'ppt 逐页文档');
// 翻页笔只翻页、到头停住不切预案
{
  const scene = { layers: [{ id: 'd1', type: 'pdf', visible: true,
    src: 'file:///D:/a.pptx', pdfPage: 2, pageCount: 3 }] };
  assert.strictEqual(L.docFlipTarget(scene, 1).page, 3);
  scene.layers[0].pdfPage = 3;
  assert.strictEqual(L.docFlipTarget(scene, 1), null, '最后一页停住不切预案');
  assert.strictEqual(L.docFlipTarget(scene, -1).page, 2);
  scene.layers[0].pdfPage = 1;
  assert.strictEqual(L.docFlipTarget(scene, -1), null, '第一页停住不切预案');
  assert.strictEqual(L.docFlipTarget({ layers: [] }, 1), null);
}

// ---- normalizeProject：v0.1 工程迁移 ----
const v01 = {
  version: 1,
  canvas: { width: 3840, height: 1080 },
  media: [
    { id: 'm1', name: '视频', path: 'D:\\a.mp4', url: 'file:///D:/a.mp4', type: 'video' },
    { id: 'm2', name: '文档', path: 'D:\\b.pdf', url: '', type: 'pdf' },
  ],
  scenes: [{
    id: 's1', name: '主画面',
    layers: [{ id: 'l1', type: 'video', src: 'file:///D:/a.mp4', loop: false }],
  }],
  previewSceneId: 's1',
  programSceneId: 's1',
  outputs: {
    '101': { enabled: true, region: { x: 0, y: 0, width: 1920, height: 1080 }, fillMode: 'contain' },
    '102': { enabled: false, region: { x: 1920, y: 0, width: 1920, height: 1080 }, fillMode: 'stretch' },
  },
};
const migrated = L.normalizeProject(v01);
assert.strictEqual(migrated.version, 2);
assert.strictEqual(migrated.outputs, undefined);
assert.strictEqual(migrated.screens.length, 2);
assert.strictEqual(migrated.displayPorts.length, 2, 'v0.1 outputs 迁移为显示口');
assert.strictEqual(migrated.displayPorts[0].outputId, '101', '已启用输出绑定');
assert.strictEqual(migrated.displayPorts[1].outputId, null, '未启用输出不绑定，避免突然播出');
assert.strictEqual(migrated.screens[0].name, '屏幕 1', '虚拟屏改名屏幕');
assert.deepStrictEqual(migrated.screens[0].layoutRect, { x: 0, y: 0, width: 1920, height: 1080 });
assert.deepStrictEqual(migrated.screens[0].loadRect, { x: 0, y: 0, width: 1920, height: 1080 });
assert.strictEqual(migrated.screens[1].layoutRect.x, 1920);
assert.strictEqual(migrated.screens[1].loadRect.x, 1920, '第二块屏平移到映射平面第二口位置');
// previewScene 由 previewSceneId 克隆派生，且与原场景是不同对象
assert.ok(migrated.previewScene);
assert.strictEqual(migrated.previewScene.id, 's1');
assert.notStrictEqual(migrated.previewScene, migrated.scenes[0]);
assert.strictEqual(migrated.previewScene.layers[0].playMode, 'once', 'v0.1 loop:false 迁移为 once');
assert.strictEqual(migrated.previewScene.layers[0].loop, false);
assert.strictEqual(migrated.previewScene.layers[0].playTimes, 1);
assert.strictEqual(migrated.previewScene.layers[0].pdfPage, 1);
assert.deepStrictEqual(migrated.mainKVSlots, [null, null, null]);
assert.strictEqual(migrated.settings.realtime, true, 'v0.3 默认实时模式');
assert.strictEqual(migrated.settings.autoWriteback, false, 'v0.5 编辑不自动改存档预案（移动存新预案不冲突旧预案）');
assert.strictEqual(migrated.settings.blackoutMute, true);
assert.deepStrictEqual(migrated.settings.midiMappings, {});
assert.strictEqual(migrated.media[1].type, 'pdf', 'pdf 素材类型保留');
// 已有 previewScene / mainKVSlots / settings 不被覆盖，槽位补齐到 3
const v2 = L.normalizeProject({
  version: 2, canvas: canvas, media: [], scenes: [],
  previewScene: { id: 'p1', name: '预编', layers: [{ id: 'x', type: 'pdf', src: 'file:///D:/b.pdf', pdfPage: 3 }] },
  mainKVSlots: ['s9'],
  settings: { realtime: true, midiMappings: { take: { kind: 'note', channel: 0, number: 60 } } },
  screens: [{ id: 'sc1', displayId: 7, enabled: true, outputRect: { x: 100, width: 1280 } }],
});
assert.strictEqual(v2.previewSceneId, 'p1');
assert.strictEqual(v2.previewScene.layers[0].pdfPage, 3);
assert.deepStrictEqual(v2.mainKVSlots, ['s9', null, null]);
assert.strictEqual(v2.settings.realtime, true);
assert.strictEqual(v2.settings.blackoutMute, true);
assert.strictEqual(v2.settings.midiMappings.take.number, 60);
assert.strictEqual(v2.displayPorts[0].outputId, '7');
assert.deepStrictEqual(v2.screens[0].loadRect, { x: 100, y: 0, width: 1280, height: 1080 });

// ---- v0.3.3 屏幕管理：显示口/屏幕/切片 ----
{
  const port1 = L.createDisplayPort({ id: 'p1', name: '显示口 1', outputId: '2',
    x: 0, y: 0, width: 1920, height: 1080 });
  const port2 = L.createDisplayPort({ id: 'p2', name: '显示口 2', outputId: null,
    x: 1920, y: 0, width: 1920, height: 1080 });
  // 屏幕 1 横跨两个显示口（视频里的 3840）
  const wide = L.createScreen({ id: 's1', name: '屏幕 1', z: 0,
    loadRect: { x: 0, y: 0, width: 3840, height: 1080 },
    layoutRect: { x: 0, y: 0, width: 3840, height: 1080 } });
  const off = L.createScreen({ id: 's2', name: '屏幕 2', z: 1,
    loadRect: { x: 5000, y: 2000, width: 1920, height: 1080 },
    layoutRect: { x: 0, y: 1080, width: 1920, height: 1080 } });
  assert.deepStrictEqual(
    L.rectIntersection(wide.loadRect, L.portRect(port2)),
    { x: 1920, y: 0, width: 1920, height: 1080 }, '跨口交集为右半');
  assert.strictEqual(L.rectIntersection(off.loadRect, L.portRect(port1)), null);
  assert.strictEqual(L.screenIsMapped(wide, [port1, port2]), true);
  assert.strictEqual(L.screenIsMapped(off, [port1, port2]), false, '没压在显示口上=未映射');
  // 切片：port2 上取屏幕右半，source 为布局右半
  const slice = L.screenPortSlice(wide, port2, { width: 1920, height: 1080 });
  assert.deepStrictEqual(slice.dest, { x: 0, y: 0, width: 1920, height: 1080 });
  assert.deepStrictEqual(slice.source, { x: 1920, y: 0, width: 1920, height: 1080 });
  // 输出分辨率与显示口尺寸不同时 dest 等比缩放
  const scaled = L.screenPortSlice(wide, port1, { width: 3840, height: 2160 });
  assert.deepStrictEqual(scaled.dest, { x: 0, y: 0, width: 3840, height: 2160 });
  assert.deepStrictEqual(scaled.source, { x: 0, y: 0, width: 1920, height: 1080 });
  // 部分重叠：屏幕只压住显示口右下四分之一
  const partial = L.createScreen({ name: '屏幕 3',
    loadRect: { x: 960, y: 540, width: 1920, height: 1080 },
    layoutRect: { x: 100, y: 50, width: 1920, height: 1080 } });
  const ps = L.screenPortSlice(partial, port1, { width: 1920, height: 1080 });
  assert.deepStrictEqual(ps.dest, { x: 960, y: 540, width: 960, height: 540 });
  assert.deepStrictEqual(ps.source, { x: 100, y: 50, width: 960, height: 540 });
  assert.strictEqual(L.screenPortSlice(off, port1), null, '无交集无切片');
  // slicesForPort 按 z 排序且只含相交屏幕
  const slices = L.slicesForPort([off, wide], port1, { width: 1920, height: 1080 });
  assert.strictEqual(slices.length, 1);
  assert.strictEqual(slices[0].screen.id, 's1');
  // 防重复绑定
  assert.strictEqual(L.portBoundToOutput([port1, port2], '2', null).id, 'p1');
  assert.strictEqual(L.portBoundToOutput([port1, port2], '2', 'p1'), null, '排除自身');
  assert.strictEqual(L.portBoundToOutput([port1, port2], null, null), null, '无输出不算绑定');
  assert.strictEqual(L.portForOutput([port1, port2], 2).id, 'p1', '数字 id 也匹配');
  // 旋转变换：90 度时宽高互换缩放
  const t0 = L.sliceTransform({ x: 0, y: 0, width: 1920, height: 1080 },
    { x: 0, y: 0, width: 1920, height: 1080 }, 0);
  assert.strictEqual(t0.scaleX, 1);
  const t90 = L.sliceTransform({ x: 0, y: 0, width: 1920, height: 1080 },
    { x: 0, y: 0, width: 1080, height: 1920 }, 90);
  assert.strictEqual(t90.scaleX, 1, '竖屏 dest 与旋转后 source 等比');
  assert.ok(t90.transform.includes('rotate(-90deg)'));
  // 自动命名不重名
  assert.strictEqual(L.nextNumberedName([{ name: '屏幕 1' }], '屏幕'), '屏幕 2');
  assert.strictEqual(
    L.nextNumberedName([{ name: '屏幕 1' }, { name: '屏幕 3' }], '屏幕'),
    '屏幕 4', '与已有重名时继续递增');
}

// ---- 时间裁剪区间 ----
assert.deepStrictEqual(L.trimRange({ trimIn: 5, trimOut: 20 }, 60), { start: 5, end: 20 });
assert.deepStrictEqual(L.trimRange({ trimIn: 5, trimOut: 0 }, 60), { start: 5, end: 60 });
assert.strictEqual(L.trimRange({ trimIn: 0, trimOut: 0 }, 0).end, Infinity);
assert.deepStrictEqual(L.trimRange({ trimIn: 10, trimOut: 5 }, 60), { start: 10, end: 60 },
  '出点<=入点时回退到结尾');
assert.deepStrictEqual(L.trimRange({ trimIn: -3, trimOut: 999 }, 60), { start: 0, end: 60 });

// ---- v0.3 PPT 式交互辅助 ----
assert.strictEqual(L.nextPresetIndex(0, 4, 1), 1);
assert.strictEqual(L.nextPresetIndex(3, 4, 1), 0, '最后一个再翻页回到第一个');
assert.strictEqual(L.nextPresetIndex(0, 4, -1), 3);
assert.strictEqual(L.nextPresetIndex(-1, 4, 1), 0);
assert.strictEqual(L.nextPresetIndex(0, 0, 1), -1);
assert.strictEqual(L.snapValue(955, [0, 960, 1920], 12), 960, '吸附到画布中心');
assert.strictEqual(L.snapValue(900, [0, 960], 12), 900, '超出阈值不吸附');
assert.deepStrictEqual(
  L.rectForDrop(canvas, { x: 1500, y: 500 }, { x: 960, y: 0, width: 960, height: 1080 }),
  { x: 960, y: 0, width: 960, height: 1080 }, '拖到屏幕上铺满该屏取画区域');
const dropRect = L.rectForDrop(canvas, { x: 960, y: 540 }, null);
assert.strictEqual(dropRect.width, 1344);
assert.strictEqual(dropRect.x + dropRect.width / 2, 960, '无屏幕时以落点为中心');
const order = ['a', 'b', 'c', 'd'];
assert.strictEqual(L.reorderItem(order, 0, 2), true);
assert.deepStrictEqual(order, ['b', 'c', 'a', 'd'], '预案拖拽排序');
assert.strictEqual(L.reorderItem(order, 1, 1), false);


// v0.3 模块布局：默认/移动/缩放/持久化规范化/双模式
{
  const def = L.defaultLayout();
  assert.deepStrictEqual(def.zones.left, [], '清单70 素材面板删，左侧空');
  assert.deepStrictEqual(def.zones.right, ['monitor', 'params']);
  assert.deepStrictEqual(def.zones.bottom, ['presets'], '清单69 底部只留预案');
  const moved = L.moveModule(def, 'params', 'left', 0);
  assert.deepStrictEqual(moved.zones.left, ['params']);
  assert.deepStrictEqual(moved.zones.right, ['monitor']);
  assert.deepStrictEqual(def.zones.right, ['monitor', 'params']); // 不改原对象
  const reordered = L.moveModule(def, 'params', 'right', 0);
  assert.deepStrictEqual(reordered.zones.right, ['params', 'monitor']);
  const resized = L.resizeLayout(def, 'bottomHeight', 9999);
  assert.strictEqual(resized.sizes.bottomHeight, 520);
  const resized2 = L.resizeLayout(def, 'moduleHeight:params', 10);
  assert.strictEqual(resized2.sizes.moduleHeights.params, 90);
  const restored = L.normalizeLayout(JSON.parse(JSON.stringify(moved)));
  assert.deepStrictEqual(restored.zones, moved.zones);
  const broken = L.normalizeLayout({ zones: { left: ['params', 'params', 'bogus'] },
    sizes: { leftWidth: 1 }, hidden: ['layers', 'nope', 'library', 'output'] });
  const all = broken.zones.left.concat(broken.zones.right, broken.zones.bottom);
  assert.strictEqual(new Set(all).size, 3, '清单93 只剩3模块，旧layers/library/output被过滤');
  assert.strictEqual(broken.sizes.leftWidth, 180);
  assert.deepStrictEqual(broken.hidden, [], '旧layers隐藏记录被过滤');
  const both = L.normalizeLayoutsByMode({ realtime: moved });
  assert.deepStrictEqual(both.realtime.zones.left, ['params']);
  assert.deepStrictEqual(both.preedit.zones.left, []);
  const reset = L.defaultLayoutsByMode();
  assert.deepStrictEqual(reset.realtime, reset.preedit);
}

// v0.3.1 音乐素材类型
{
  assert.strictEqual(L.mediaTypeForPath('C:\\music\\bgm.mp3'), 'audio');
  assert.strictEqual(L.mediaTypeForPath('/a/b.wav'), 'audio');
  assert.strictEqual(L.mediaTypeForPath('/a/b.m4a'), 'audio');
  assert.strictEqual(L.mediaTypeForPath('/a/b.ogg'), 'audio');
  assert.strictEqual(L.mediaTypeForPath('/a/b.flac'), 'audio');
  assert.strictEqual(L.mediaTypeForPath('/a/b.mp4'), 'video');
}

// v0.3.1 音频策略：默认只有一路主声音
{
  const canvas = { width: 1920, height: 1080 };
  const v1 = L.createLayer('video', canvas, { name: '视频1' });
  const v2 = L.createLayer('video', canvas, { name: '视频2' });
  const scene = L.createScene('预案', [v1]);
  L.designateNewAudioLayer(scene, v1, false);
  assert.strictEqual(v1.muted, false, '第一个视频有声');
  scene.layers.push(v2);
  L.designateNewAudioLayer(scene, v2, false);
  assert.strictEqual(v2.muted, true, '第二个视频默认静音');
  assert.strictEqual(scene.soundLayerId, v1.id);
  // 喇叭切换到第二个
  L.toggleSceneSound(scene, v2.id, false);
  assert.strictEqual(v2.muted, false);
  assert.strictEqual(v1.muted, true, '切换后第一个自动静音');
  // 再点一次全部静音，且迁移/规范化不复活
  L.toggleSceneSound(scene, v2.id, false);
  assert.strictEqual(scene.soundLayerId, null);
  L.normalizeSceneAudio(scene, false);
  assert.ok(v1.muted && v2.muted, '明确全部静音后保持静音');
  // 音乐加入成为主声音，视频自动静音；第二个音乐默认静音
  const m1 = L.createLayer('audio', canvas, { name: '音乐1' });
  scene.layers.push(m1);
  L.designateNewAudioLayer(scene, m1, false);
  assert.strictEqual(m1.muted, false, '音乐成为主声音');
  assert.ok(v1.muted && v2.muted);
  const m2 = L.createLayer('audio', canvas, { name: '音乐2' });
  scene.layers.push(m2);
  L.designateNewAudioLayer(scene, m2, false);
  assert.strictEqual(m2.muted, true, '第二个音乐默认静音');
  assert.strictEqual(m1.muted, false);
  // 播放列表也算有声图层
  const pl = L.createLayer('playlist', canvas, { name: '列表' });
  scene.layers.push(pl);
  L.designateNewAudioLayer(scene, pl, false);
  assert.strictEqual(pl.muted, true);
  // 允许多路声音时独立开关
  L.toggleSceneSound(scene, v1.id, true);
  assert.strictEqual(v1.muted, false);
  assert.strictEqual(m1.muted, false, '多路模式互不影响');
  // 复制预案保留主声音选择（图层 id 已更换）
  const copy = L.duplicateScene(scene);
  const copySound = copy.layers.find((l) => l.id === copy.soundLayerId);
  assert.ok(copySound, '复制后主声音指向新图层');
  // 删除主声音图层后自动指定下一个
  const scene2 = L.createScene('删', [
    L.createLayer('video', canvas, { name: 'a' }),
    L.createLayer('video', canvas, { name: 'b' }),
  ]);
  L.normalizeSceneAudio(scene2, false);
  assert.strictEqual(scene2.layers[0].muted, false);
  scene2.layers = scene2.layers.filter((l) => l.id !== scene2.soundLayerId);
  L.normalizeSceneAudio(scene2, false);
  assert.strictEqual(scene2.layers[0].muted, false, '主声音被删后下一个接替');
}

// v0.3.1 旧工程迁移：多路未静音只留一路；全静音则第一个有声；音乐素材保留
{
  const old = {
    version: 2, canvas: { width: 1920, height: 1080 },
    media: [{ id: 'm1', name: 'bgm.mp3', path: 'C:\\bgm.mp3', url: 'file:///C:/bgm.mp3', type: 'audio' }],
    scenes: [{
      id: 's1', name: '旧预案',
      layers: [
        { id: 'l1', type: 'video', name: 'v1', muted: false },
        { id: 'l2', type: 'video', name: 'v2', muted: false },
        { id: 'l3', type: 'audio', name: 'bgm', muted: true, src: 'file:///C:/bgm.mp3' },
      ],
    }, {
      id: 's2', name: '全静音旧预案',
      layers: [
        { id: 'l4', type: 'video', name: 'v3', muted: true },
        { id: 'l5', type: 'video', name: 'v4', muted: true },
      ],
    }],
    previewSceneId: 's1',
  };
  const p = L.normalizeProject(old);
  assert.strictEqual(p.media[0].type, 'audio', '音乐素材类型保留');
  const unmuted = p.scenes[0].layers.filter((l) => !l.muted);
  assert.strictEqual(unmuted.length, 1, '迁移后只有一路有声');
  assert.strictEqual(unmuted[0].id, 'l1');
  assert.strictEqual(p.scenes[1].layers[0].muted, false, '旧工程第一个视频有声');
  assert.strictEqual(p.scenes[1].layers[1].muted, true);
  assert.strictEqual(p.settings.allowMultiAudio, false);
}

// v0.3.1 工程打包包含音乐文件
{
  const project = {
    media: [{ id: 'm1', name: 'bgm.mp3', path: 'C:\\music\\bgm.mp3', url: 'file:///C:/music/bgm.mp3', type: 'audio' }],
    scenes: [{ id: 's1', name: 'p', layers: [
      { id: 'l1', type: 'audio', name: 'bgm', src: 'file:///C:/music/bgm.mp3' },
    ] }],
  };
  const packed = L.packageProjectData(project);
  assert.strictEqual(packed.files.length, 1);
  assert.strictEqual(packed.files[0].to, 'media/bgm.mp3');
  assert.strictEqual(packed.project.scenes[0].layers[0].src, 'media/bgm.mp3');
  assert.strictEqual(packed.project.media[0].path, 'media/bgm.mp3');
}

// ---- v0.3.3 旧工程迁移：虚拟屏 -> 显示口 + 屏幕 ----
{
  const legacy = L.normalizeProject({
    canvas: { width: 3840, height: 1080 },
    scenes: [],
    screens: [
      { id: 'sc1', displayId: 7, name: '虚拟屏 1', enabled: true,
        mapRect: { x: 0, y: 0, width: 1920, height: 1080 },
        loadRect: { x: 0, y: 0, width: 1920, height: 1080 }, z: 0 },
      { id: 'sc2', displayId: 7, name: '主屏', enabled: true,
        canvasRegion: { x: 1920, y: 0, width: 1920, height: 1080 },
        outputRect: { x: 1920, y: 0, width: 1920, height: 1080 }, z: 1 },
      { id: 'sc3', displayId: 8, name: '虚拟屏 3', enabled: false,
        mapRect: { x: 0, y: 0, width: 960, height: 1080 },
        loadRect: { x: 0, y: 0, width: 960, height: 1080 }, z: 2 },
    ],
  });
  assert.strictEqual(legacy.displayPorts.length, 2, '按 displayId 分组建显示口');
  assert.strictEqual(legacy.displayPorts[0].outputId, '7');
  assert.strictEqual(legacy.displayPorts[0].width, 3840, '显示口尺寸取 loadRect 包围盒');
  assert.strictEqual(legacy.displayPorts[1].x, 3840, '显示口横排平铺');
  assert.strictEqual(legacy.displayPorts[1].outputId, null, '旧屏全未启用则不绑输出');
  assert.strictEqual(legacy.screens[0].name, '屏幕 1', '虚拟屏 N 改名屏幕 N');
  assert.strictEqual(legacy.screens[1].name, '主屏', '自定义名保留');
  assert.deepStrictEqual(legacy.screens[1].loadRect,
    { x: 1920, y: 0, width: 1920, height: 1080 });
  assert.deepStrictEqual(legacy.screens[1].layoutRect,
    { x: 1920, y: 0, width: 1920, height: 1080 }, 'mapRect/canvasRegion 迁移为 layoutRect');
  assert.strictEqual(legacy.screens[2].loadRect.x, 3840, '第二口屏幕平移进映射平面');
  // 新格式工程原样保留（幂等）
  const again = L.normalizeProject(L.clone(legacy));
  assert.deepStrictEqual(again.displayPorts, legacy.displayPorts, '迁移幂等');
  assert.deepStrictEqual(again.screens, legacy.screens);
  // 夹进 bounds 工具保留
  assert.deepStrictEqual(
    L.clampRectInside({ x: 1800, y: -5, width: 480, height: 2000 }, { width: 1920, height: 1080 }),
    { x: 1440, y: 0, width: 480, height: 1080 });
}

// ---- v0.3.2 保持比例缩放 ----
{
  const orig = { x: 100, y: 100, width: 400, height: 200 }; // ratio 2
  assert.deepStrictEqual(L.aspectResize(orig, 'se', 200, 999, 2),
    { x: 100, y: 100, width: 600, height: 300 }, '角拖以宽为准不变形');
  assert.deepStrictEqual(L.aspectResize(orig, 'nw', -200, 0, 2),
    { x: -100, y: 0, width: 600, height: 300 }, '左上拖对角锚定');
  assert.deepStrictEqual(L.aspectResize(orig, 'e', 100, 0, 2),
    { x: 100, y: 100, width: 500, height: 250 }, '右边拖联动高');
  assert.deepStrictEqual(L.aspectResize(orig, 's', 0, 100, 2),
    { x: 100, y: 100, width: 600, height: 300 }, '下边拖联动宽');
  const tiny = L.aspectResize(orig, 'se', -10000, 0, 2);
  assert.ok(tiny.width >= 20 && tiny.height >= 20, '最小边保护');
  assert.strictEqual(L.layerAspectRatio({ width: 400, height: 200 }, { width: 1920, height: 1080 }),
    1920 / 1080, '素材原始比例优先');
  assert.strictEqual(L.layerAspectRatio({ width: 400, height: 200 }, null), 2);
}

// ---- v0.3.2 空工程 / 演示种子 / 预案保存语义 ----
{
  const empty = L.createEmptyProject();
  assert.deepStrictEqual(empty.scenes, [], '空工程无预案');
  assert.deepStrictEqual(empty.screens, [], '空工程无屏幕（不默认映射）');
  assert.deepStrictEqual(empty.displayPorts, [], '空工程无显示口');
  assert.deepStrictEqual(empty.media, []);
  assert.deepStrictEqual(empty.previewScene.layers, [], '空画布');
  assert.strictEqual(empty.previewSceneId, null);

  const demo = { projectName: '演示工程', media: [],
    scenes: [{ name: '开场', layers: [{ type: 'text', text: 'x' }] },
             { name: '领导致辞', layers: [] }, { name: '颁奖', layers: [] }] };
  assert.strictEqual(L.isDemoSeedProject(demo), true, '演示种子识别');
  const userEdited = JSON.parse(JSON.stringify(demo));
  userEdited.scenes[0].layers.push({ type: 'video', src: 'file:///v.mp4' });
  assert.strictEqual(L.isDemoSeedProject(userEdited), false, '用户加过视频不清空');
  const userMedia = JSON.parse(JSON.stringify(demo));
  userMedia.media = [{ id: 'm' }];
  assert.strictEqual(L.isDemoSeedProject(userMedia), false);
  assert.strictEqual(L.isDemoSeedProject(empty), false);
  assert.strictEqual(L.isDemoSeedProject(null), false);

  // ＋保存预案：画布存入新格子，图层换 id
  const scenes = [];
  const canvasScene = { id: 'pv', name: '预案 1', layers: [{ id: 'l1', type: 'text', text: 'hi' }] };
  const saved = L.saveCanvasAsPreset(scenes, canvasScene);
  assert.strictEqual(scenes.length, 1);
  assert.strictEqual(saved.name, '预案 1');
  assert.notStrictEqual(saved.layers[0].id, 'l1', 'v0.5 新预案图层换新 id，不与旧预案冲突');
  const saved2 = L.saveCanvasAsPreset(scenes, canvasScene);
  assert.strictEqual(saved2.name, '预案 2', '重名自动编号');
  // 更新预案：覆盖内容保留 id/名称/分组
  saved.groupId = 'g1'; saved.shortcut = 'F2';
  const upd = L.updatePresetFromCanvas(scenes, saved.id,
    { id: 'pv', name: '别的名', layers: [{ id: 'l9', type: 'color' }] });
  assert.strictEqual(upd.id, saved.id);
  assert.strictEqual(upd.name, '预案 1');
  assert.strictEqual(upd.groupId, 'g1');
  assert.strictEqual(upd.shortcut, 'F2');
  assert.strictEqual(upd.layers[0].type, 'color');
  assert.strictEqual(L.updatePresetFromCanvas(scenes, '不存在', canvasScene), null);
}

// ---- v0.3.4 安全切换 / 淡变 / 日志 / 重链 / 备份 ----
{
  // 切换门控：连点最后一次为准，旧令牌失效
  const gate = L.createSwitchGate();
  const t1 = gate.begin(); const t2 = gate.begin(); const t3 = gate.begin();
  assert.strictEqual(gate.isCurrent(t1), false, '第一次点击已被取代');
  assert.strictEqual(gate.isCurrent(t2), false);
  assert.strictEqual(gate.isCurrent(t3), true, '最后一次为准');
  gate.cancel();
  assert.strictEqual(gate.isCurrent(t3), false, '取消后全部失效');

  // 淡变包络与音频增益
  assert.deepStrictEqual(L.fadeEnvelope(0), { out: 1, into: 0 });
  assert.deepStrictEqual(L.fadeEnvelope(0.5), { out: 0.5, into: 0.5 });
  assert.deepStrictEqual(L.fadeEnvelope(2), { out: 0, into: 1 }, '进度夹紧');
  assert.strictEqual(L.audioFadeGain(1, 0, 0.25), 0.75);
  assert.strictEqual(L.audioFadeGain(0, 0.8, 0.5), 0.4);
  assert.strictEqual(L.audioFadeGain(0, 1, -1), 0);

  // 关键媒体：可见视频/图片/音乐/播放列表首项；文字色块小工具与隐藏图层不阻塞
  const key = L.switchKeyMedia({ layers: [
    { id: 'a', type: 'video', src: 'file:///v.mp4', visible: true, name: 'V' },
    { id: 'b', type: 'video', src: 'file:///v.mp4', visible: true, name: 'V2' },
    { id: 'c', type: 'text', text: 'hi', visible: true },
    { id: 'd', type: 'widget', widgetKind: 'clock', visible: true },
    { id: 'e', type: 'image', src: 'file:///i.png', visible: false },
    { id: 'f', type: 'audio', src: 'file:///m.mp3', visible: false, name: '音乐' },
    { id: 'g', type: 'playlist', visible: true, name: '列表',
      items: [{ type: 'image', src: 'file:///p.jpg' }] },
    { id: 'h', type: 'color', visible: true },
  ] });
  assert.deepStrictEqual(key.map((k) => k.layerId), ['a', 'f', 'g'], '关键媒体筛选+同源去重');
  assert.strictEqual(key[2].type, 'image', '播放列表取首项类型');

  // 日志上限
  const entries = Array.from({ length: 1005 }, (_, i) => ({ n: i }));
  const capped = L.capLog(entries, 1000);
  assert.strictEqual(capped.length, 1000);
  assert.strictEqual(capped[0].n, 5, '只留最近 1000 条');
  assert.strictEqual(L.capLog(entries.slice(0, 3)).length, 3);

  // 批量重链：按文件名不分大小写，Windows 路径，取最短候选
  const relink = L.matchRelink(
    ['D:\\素材\\开场.MP4', 'D:\\素材\\logo.png', 'D:\\素材\\丢了.mp4'],
    ['E:\\备份\\深\\更深\\开场.mp4', 'E:\\备份\\开场.mp4', 'E:\\x\\LOGO.PNG']);
  assert.strictEqual(relink.matched['D:\\素材\\开场.MP4'], 'E:\\备份\\开场.mp4');
  assert.strictEqual(relink.matched['D:\\素材\\logo.png'], 'E:\\x\\LOGO.PNG');
  assert.deepStrictEqual(relink.stillMissing, ['D:\\素材\\丢了.mp4']);
  assert.strictEqual(L.baseNameOf('C:\\a\\b.mp4'), 'b.mp4');
  assert.strictEqual(L.baseNameOf('/a/b.mp4'), 'b.mp4');

  // 备份轮转：留最近 5 份，只动 autosave-*.json，至少留 1 份
  const names = ['autosave-20261222-100000.json', 'autosave-20261222-110000.json',
    'autosave-20261222-120000.json', 'autosave-20261222-130000.json',
    'autosave-20261222-140000.json', 'autosave-20261222-150000.json',
    'autosave-20261222-160000.json', '别的文件.json', 'readme.txt'];
  assert.deepStrictEqual(L.backupRotation(names, 5),
    ['autosave-20261222-100000.json', 'autosave-20261222-110000.json']);
  assert.deepStrictEqual(L.backupRotation(names.slice(0, 3), 5), []);
  assert.strictEqual(L.backupRotation(names, 0).length, 6, 'keep 至少 1');
  assert.ok(/^autosave-\d{8}-\d{6}\.json$/.test(L.backupFileName(new Date(2026, 11, 22, 9, 5, 3))));
  assert.strictEqual(L.backupFileName(new Date(2026, 11, 22, 9, 5, 3)),
    'autosave-20261222-090503.json');

  // 空工程默认转场 0.5 秒 + 黑屏设置默认值
  const empty2 = L.createEmptyProject();
  assert.strictEqual(empty2.takeFadeMs, 500, '默认转场 0.5 秒');
  assert.strictEqual(empty2.settings.blackoutNoEdit, true);
  assert.strictEqual(empty2.settings.blackoutAutoExit, true);
  assert.strictEqual(empty2.settings.transitionType, 'fade');
}

/* ---- v0.4.0：导航基准 / 快捷键徽标 / 缩略图 / 拖拽几何 / 启动空 ---- */
{
  const scenes = [1, 2, 3, 4, 5, 6].map((n) => ({ id: 's' + n, name: '预案 ' + n }));
  // 播第 2 个 -> 快捷键跳第 5 个（program=s5）-> 按右去第 6 个，不是回第 3 个
  let base = L.currentPresetIndex(scenes, null, 's5', 's2', true);
  assert.strictEqual(base, 4, '实时以正在播的为准');
  assert.strictEqual(L.nextPresetIndex(base, scenes.length, 1), 5, '右键去第 6 个');
  assert.strictEqual(L.nextPresetIndex(base, scenes.length, -1), 3, '左键去第 4 个');
  // 预编以画布载入的为准；pending（预加载目标）最优先
  assert.strictEqual(L.currentPresetIndex(scenes, null, 's5', 's2', false), 1);
  assert.strictEqual(L.currentPresetIndex(scenes, 's3', 's5', 's2', true), 2);
  assert.strictEqual(L.currentPresetIndex(scenes, null, null, null, true), -1);
  assert.strictEqual(L.nextPresetIndex(-1, 6, 1), 0, '无当前时右键去第一个');

  // 快捷键徽标：绑了才显示、大写；同键后绑赢、旧的解绑
  assert.strictEqual(L.shortcutBadgeText({ shortcut: 'q' }), 'Q');
  assert.strictEqual(L.shortcutBadgeText({ shortcut: 'F2' }), 'F2');
  assert.strictEqual(L.shortcutBadgeText({ shortcut: '' }), '');
  assert.strictEqual(L.shortcutBadgeText({}), '');
  const bound = [{ id: 'a', shortcut: 'Q' }, { id: 'b', shortcut: '' }];
  const cleared = L.assignShortcut(bound, 'b', 'q');
  assert.strictEqual(bound[1].shortcut, 'q');
  assert.strictEqual(bound[0].shortcut, '', '同键旧绑定自动解绑');
  assert.strictEqual(cleared.id, 'a');
  L.assignShortcut(bound, 'b', '');
  assert.strictEqual(bound[1].shortcut, '');

  // 缩略图校验与尺寸：标题文字不算图；320 宽按画布比例
  assert.strictEqual(L.isValidThumbnail('预案 1'), false);
  assert.strictEqual(L.isValidThumbnail(''), false);
  assert.strictEqual(L.isValidThumbnail(
    'data:image/jpeg;base64,' + 'A'.repeat(300)), true);
  assert.deepStrictEqual(L.thumbnailSize({ width: 1920, height: 1080 }),
    { width: 320, height: 180 });
  assert.deepStrictEqual(L.thumbnailSize({ width: 3840, height: 1080 }),
    { width: 320, height: 90 });
  // 更新预案时画布没抓到图不抹掉旧缩略图；抓到了用新的
  const thumbA = 'data:image/jpeg;base64,' + 'A'.repeat(300);
  const thumbB = 'data:image/jpeg;base64,' + 'B'.repeat(300);
  const pool = [{ id: 'p1', name: '旧', layers: [], thumbnail: thumbA }];
  L.updatePresetFromCanvas(pool, 'p1', { name: '画布', layers: [], thumbnail: '' });
  assert.strictEqual(pool[0].thumbnail, thumbA, '无新图保留旧缩略图');
  L.updatePresetFromCanvas(pool, 'p1', { name: '画布', layers: [], thumbnail: thumbB });
  assert.strictEqual(pool[0].thumbnail, thumbB, '有新图换新缩略图');
  // 保存预案带缩略图进格子
  const pool2 = [];
  const saved = L.saveCanvasAsPreset(pool2,
    { name: '新预案', layers: [], thumbnail: thumbA });
  assert.strictEqual(saved.thumbnail, thumbA);

  // 图层拖拽几何：移动/四角缩放/最小尺寸
  const orig = { x: 100, y: 50, width: 400, height: 200 };
  assert.deepStrictEqual(L.dragLayerRect(orig, 'move', 30, -20),
    { x: 130, y: 30, width: 400, height: 200 });
  assert.deepStrictEqual(L.dragLayerRect(orig, 'resize-se', 40, 10),
    { x: 100, y: 50, width: 440, height: 210 });
  assert.deepStrictEqual(L.dragLayerRect(orig, 'resize-nw', 40, 10),
    { x: 140, y: 60, width: 360, height: 190 });
  assert.deepStrictEqual(L.dragLayerRect(orig, 'resize-w', 999, 0),
    { x: 480, y: 50, width: 20, height: 200 }, '拖过头夹到最小宽且右边缘不动');
  assert.deepStrictEqual(L.dragLayerRect(orig, 'resize-e', -999, 0).width, 20);

  // 点选命中：最上层优先；隐藏层跳过；音乐标记可点选
  const layers = [
    { id: 'text', type: 'text', visible: true, x: 0, y: 0, width: 500, height: 300 },
    { id: 'count', type: 'widget', visible: true, x: 100, y: 50, width: 200, height: 100 },
    { id: 'hidden', type: 'video', visible: false, x: 0, y: 0, width: 500, height: 300 },
    { id: 'music', type: 'audio', visible: true, x: 600, y: 0, width: 200, height: 80 },
  ];
  assert.strictEqual(L.topLayerAtPoint(layers, { x: 150, y: 80 }).id, 'count');
  assert.strictEqual(L.topLayerAtPoint(layers, { x: 20, y: 20 }).id, 'text');
  assert.strictEqual(L.topLayerAtPoint(layers, { x: 650, y: 40 }).id, 'music');
  assert.strictEqual(L.topLayerAtPoint(layers, { x: 900, y: 900 }), null);

  // 启动空工程：零预案/零素材/零屏幕/零显示口
  const empty = L.createEmptyProject();
  assert.deepStrictEqual(
    [empty.scenes.length, empty.media.length, empty.screens.length,
     empty.displayPorts.length, empty.previewScene.layers.length],
    [0, 0, 0, 0, 0], '每次打开都是空的');
}

// ---- v0.5.0：拉伸铺满 / 新旧预案不冲突 / 倒数颜色 / 素材去重 ----
{
  // 默认拉伸铺满；旧工程 cover（旧默认）迁移为拉伸；手动选的保留
  assert.strictEqual(L.createLayer('image').fit, 'fill', '新图层默认拉伸铺满');
  assert.strictEqual(L.createLayer('video').fit, 'fill');
  assert.strictEqual(L.normalizeLayer({ type: 'image', fit: 'cover' }).fit, 'fill',
    '旧预案图层打开按拉伸，不裁剪');
  assert.strictEqual(
    L.normalizeLayer({ type: 'image', fit: 'cover', fitManual: true }).fit,
    'cover', '手动改过填充方式的保留');
  assert.strictEqual(
    L.normalizeLayer({ type: 'video', fit: 'contain', fitManual: true }).fit,
    'contain');

  // 移动图层存新预案：新旧互不冲突（图层 id 全新、位置各自保留、快捷键不抢）
  const oldScene = { id: 'old', name: '预案 1', shortcut: 'Q',
    soundLayerId: 'lv',
    layers: [{ id: 'lv', type: 'video', x: 0, y: 0, width: 1920, height: 1080 }] };
  const pool = [JSON.parse(JSON.stringify(oldScene))];
  const canvasMoved = JSON.parse(JSON.stringify(oldScene));
  canvasMoved.layers[0].x = 300; canvasMoved.layers[0].y = 120;
  const newScene = L.saveCanvasAsPreset(pool, canvasMoved);
  assert.strictEqual(pool.length, 2);
  assert.strictEqual(newScene.layers[0].x, 300, '新预案按移动后位置保存');
  assert.strictEqual(pool[0].layers[0].x, 0, '旧预案位置不变');
  assert.notStrictEqual(newScene.layers[0].id, pool[0].layers[0].id,
    '新旧图层 id 不同，渲染器不复用旧元素');
  assert.strictEqual(newScene.soundLayerId, newScene.layers[0].id,
    '主声音重映射到新图层 id');
  assert.strictEqual(newScene.shortcut, '', '新预案不抢旧快捷键');
  assert.strictEqual(pool[0].shortcut, 'Q', '旧预案快捷键保留');
  canvasMoved.layers[0].x = 999;
  assert.strictEqual(newScene.layers[0].x, 300, '深拷贝：之后改画布不影响已存预案');
  // 更新预案同样换图层 id
  const upd2 = L.updatePresetFromCanvas(pool, 'old', canvasMoved);
  assert.notStrictEqual(upd2.layers[0].id, 'lv', '更新预案图层换新 id');
  assert.strictEqual(upd2.layers[0].x, 999);
  assert.strictEqual(upd2.shortcut, 'Q', '更新保留快捷键');

  // 进度倒数颜色：>60 绿、<=60 黄、<=10 红
  assert.strictEqual(L.progressColor(3600), 'green');
  assert.strictEqual(L.progressColor(61), 'green');
  assert.strictEqual(L.progressColor(60), 'yellow', '倒数1分钟黄');
  assert.strictEqual(L.progressColor(11), 'yellow');
  assert.strictEqual(L.progressColor(10), 'red', '倒数10秒红');
  assert.strictEqual(L.progressColor(0), 'red');

  // 素材去重：路径斜杠/大小写不敏感；无路径按名称+大小
  const mediaList = [{ id: 'a', name: 'clip.mp4', path: 'D:\\素材\\clip.mp4' }];
  assert.strictEqual(
    L.findDuplicateMedia(mediaList, { path: 'd:/素材/CLIP.MP4' }).id, 'a',
    '同文件不同写法也算重复');
  assert.strictEqual(L.findDuplicateMedia(mediaList, { path: 'D:\\素材\\other.mp4' }), null);
  assert.strictEqual(
    L.findDuplicateMedia([{ id: 'b', name: 'x.png', size: 123 }],
      { name: 'X.PNG', size: 123 }).id, 'b');
  /* ---- v0.6.0 ---- */
  // 保持比例不动框：只改框内填充
  const kr = { x: 100, y: 50, width: 800, height: 800, fit: 'fill', keepAspect: false };
  L.applyKeepAspect(kr, true);
  assert.deepStrictEqual([kr.x, kr.y, kr.width, kr.height], [100, 50, 800, 800],
    '勾保持比例框位置大小不变');
  assert.strictEqual(kr.fit, 'contain', '框内原始比例完整显示');
  L.applyKeepAspect(kr, false);
  assert.strictEqual(kr.fit, 'fill', '取消恢复拉伸铺满');
  assert.deepStrictEqual([kr.width, kr.height], [800, 800]);
  const krNorm = L.normalizeLayer({ type: 'video', keepAspect: true, fit: 'fill' },
    { width: 1920, height: 1080 });
  assert.strictEqual(krNorm.fit, 'contain', '旧工程 keepAspect 迁移为框内完整显示');

  // 自动检测扩展口：非主屏添加、已绑定不重复、删过的不加回、平铺
  const displays = [
    { id: '1', primary: true, size: { width: 1920, height: 1080 } },
    { id: '2', primary: false, size: { width: 3840, height: 2160 } },
    { id: '3', primary: false, size: { width: 1920, height: 1080 } },
  ];
  const auto1 = L.autoDetectPorts([], displays, []);
  assert.strictEqual(auto1.length, 2, '只自动添加扩展口，主屏不加');
  assert.strictEqual(auto1[0].outputId, '2');
  assert.deepStrictEqual([auto1[0].width, auto1[0].height], [3840, 2160], '绑定尺寸');
  assert.strictEqual(auto1[1].x, 3840, '第二个平铺在右边');
  assert.strictEqual(L.autoDetectPorts(auto1, displays, []).length, 0, '不重复添加');
  const auto2 = L.autoDetectPorts([], displays, ['2']);
  assert.strictEqual(auto2.length, 1, '删过的扩展口不自动加回');
  assert.strictEqual(auto2[0].outputId, '3');

  // 数字框手动输入解析
  assert.strictEqual(L.parseNumberInput('1920', 800, { min: 16, step: 1 }), 1920);
  assert.strictEqual(L.parseNumberInput('', 800, { min: 16 }), 800, '空值回退');
  assert.strictEqual(L.parseNumberInput('-', 800, {}), 800, '半截输入回退');
  assert.strictEqual(L.parseNumberInput('abc', 800, {}), 800, '非法回退');
  assert.strictEqual(L.parseNumberInput('5', 800, { min: 16 }), 16, '小于最小夹取');
  assert.strictEqual(L.parseNumberInput('0.55', 0.5, { min: 0, max: 5, step: 0.1 }), 0.6);
  assert.strictEqual(L.parseNumberInput('-90', 0, { step: 1 }), -90);

  // v0.8.0 Zhang 定版：显示器物理尺寸/分辨率分离，左右各改各的
  const scr = L.createScreen({
    name: '屏幕 1',
    loadRect: { x: 0, y: 0, width: 3840, height: 1080 },
    layoutRect: { x: 0, y: 0, width: 1920, height: 540 },
    rotation: 90,
  });
  assert.deepStrictEqual(
    [scr.layoutRect.width, scr.layoutRect.height], [1920, 540],
    '右边舞台大小独立，不被左边映射改掉');
  assert.deepStrictEqual(
    [scr.loadRect.width, scr.loadRect.height], [3840, 1080],
    '左边映射大小独立');
  const prt = L.createDisplayPort({ name: '显示口 1', outputId: '2',
    x: 1920, y: 0, width: 1920, height: 1080 }, 0);
  assert.strictEqual(prt.name, '显示器 1', '旧显示口名迁移为显示器');
  assert.deepStrictEqual([prt.physicalWidth, prt.resolutionWidth],
    [1920, 1920], '物理尺寸与分辨率初始一致');
  L.setPortPhysicalSize(prt, 3840, 2160);
  assert.deepStrictEqual(
    [prt.width, prt.height, prt.resolutionWidth, prt.resolutionHeight],
    [3840, 2160, 1920, 1080], '改物理尺寸分辨率不动');
  const sl = L.screenPortSlice(scr, prt, { width: 1920, height: 1080 });
  assert.ok(sl, '跨显示器右半有切片');
  assert.strictEqual(Math.round(sl.dest.width), 960,
    '物理3840映射到分辨率1920输出时 dest 等比缩放');
  assert.strictEqual(Math.round(sl.source.x), 960,
    '源画面按左右比例对应缩放');
  const tr = L.sliceTransform(sl.source, sl.dest, scr.rotation);
  assert.ok(tr.transform.includes('rotate(-90deg)'), '旋转舞台输出反向取画');

  // 双屏左右半：显示器物理1920，映射各960，舞台各960并排
  const port1 = L.createDisplayPort({ name: '显示器 1', outputId: '2',
    x: 0, y: 0, width: 1920, height: 1080,
    resolutionWidth: 1920, resolutionHeight: 1080 }, 0);
  const scrA = L.createScreen({ name: '屏幕 1',
    loadRect: { x: 0, y: 0, width: 960, height: 1080 },
    layoutRect: { x: 0, y: 0, width: 960, height: 1080 } });
  const scrB = L.createScreen({ name: '屏幕 2',
    loadRect: { x: 960, y: 0, width: 960, height: 1080 },
    layoutRect: { x: 960, y: 0, width: 960, height: 1080 } });
  const sliceA = L.screenPortSlice(scrA, port1);
  const sliceB = L.screenPortSlice(scrB, port1);
  assert.deepStrictEqual(
    [sliceA.dest.x, sliceA.source.x, sliceB.dest.x, sliceB.source.x],
    [0, 0, 960, 960], '显示器左右半分别对应画布左右半');
  // 改物理尺寸为3840：输出画布大小随之变（dest 比例变）
  L.setPortPhysicalSize(port1, 3840, 1080);
  const sliceWide = L.screenPortSlice(scrA, port1,
    { width: 1920, height: 1080 });
  assert.strictEqual(Math.round(sliceWide.dest.width), 480,
    '物理尺寸变大后同一映射块在输出上占位等比变小');
  L.setPortPhysicalSize(port1, 1920, 1080);
  // 画布位置偏移：source 换算到画布本地坐标
  const sliceShift = L.screenPortSlice(scrB, port1, null,
    { x: 960, y: 0, width: 1920, height: 1080 });
  assert.strictEqual(Math.round(sliceShift.source.x), 0,
    '画布移到960后屏幕2取画布左半');
  assert.deepStrictEqual(L.normalizeCanvas({ x: -100, y: 50, width: 800, height: 600 }),
    { x: -100, y: 50, width: 800, height: 600 }, '画布位置规范化');

  // 旋转坐标：90° 占位宽高互换，只改舞台不改映射
  const rotScr = L.createScreen({ name: '屏幕 2',
    loadRect: { x: 960, y: 0, width: 960, height: 1080 },
    layoutRect: { x: 1920, y: 0, width: 1920, height: 1080 },
    rotation: 90 });
  const fp = L.screenFootprint(rotScr);
  assert.deepStrictEqual([fp.width, fp.height], [1080, 1920],
    '90° 占位 1080×1920');
  L.setScreenFootprint(rotScr, { x: 1920, y: 0 });
  const fp2 = L.screenFootprint(rotScr);
  assert.deepStrictEqual([fp2.x, fp2.y], [1920, 0], '打字改舞台位置生效');
  assert.deepStrictEqual([rotScr.loadRect.x, rotScr.loadRect.width],
    [960, 960], '改舞台位置左边映射不动');
  L.setScreenFootprint(rotScr, { width: 540, height: 960 });
  assert.deepStrictEqual(
    [rotScr.layoutRect.width, rotScr.layoutRect.height], [960, 540],
    '90° 改占位尺寸换算回舞台尺寸');
  assert.deepStrictEqual(
    [rotScr.loadRect.width, rotScr.loadRect.height], [960, 1080],
    '改舞台尺寸左边映射纹丝不动');

  // 左右独立：syncScreenSize 不再同步
  const syncScr = L.createScreen({ name: '屏幕 1',
    loadRect: { x: 100, y: 0, width: 960, height: 1080 },
    layoutRect: { x: 500, y: 200, width: 960, height: 1080 } });
  syncScr.layoutRect.width = 800;
  L.syncScreenSize(syncScr, 'layout');
  assert.strictEqual(syncScr.loadRect.width, 960, '改舞台宽映射不同步');
  syncScr.loadRect.height = 700;
  L.syncScreenSize(syncScr, 'load');
  assert.strictEqual(syncScr.layoutRect.height, 1080, '改映射高舞台不同步');

  // 警告提示
  assert.ok(L.screenWarnings(scrB, [port1],
    { x: 0, y: 0, width: 1920, height: 1080 }).length === 0, '正常编排无警告');
  const offScr = L.createScreen({ name: '屏幕 9',
    loadRect: { x: 5000, y: 0, width: 960, height: 1080 },
    layoutRect: { x: 0, y: 0, width: 960, height: 1080 } });
  assert.ok(L.screenWarnings(offScr, [port1],
    { width: 1920, height: 1080 })[0].includes('未映射'), '未映射有提示');
  assert.ok(L.screenWarnings(scrB, [port1],
    { x: 2000, y: 0, width: 1920, height: 1080 })
    .some((w) => w.includes('超出画布')), '舞台超出画布有提示');

  // 清单60照片摆法：画布自动覆盖舞台范围
  const photoPort = L.createDisplayPort({ name: '显示器 1', x: 0, y: 0,
    width: 1920, height: 1080 });
  const photoScr1 = L.createScreen({ name: '屏幕 1',
    loadRect: { x: 0, y: 0, width: 960, height: 1080 },
    layoutRect: { x: 0, y: 0, width: 1920, height: 1080 } });
  const photoScr2 = L.createScreen({ name: '屏幕 2',
    loadRect: { x: 960, y: 0, width: 960, height: 1080 },
    layoutRect: { x: 1920, y: 0, width: 960, height: 1080 } });
  const photoCover = L.canvasCoveringLayout(
    { x: 0, y: 0, width: 1920, height: 1080 }, [photoScr1, photoScr2]);
  assert.deepStrictEqual(photoCover,
    { x: 0, y: 0, width: 2880, height: 1080 }, '画布扩到覆盖舞台2880');
  const slice1 = L.screenPortSlice(photoScr1, photoPort, null, photoCover);
  const slice2 = L.screenPortSlice(photoScr2, photoPort, null, photoCover);
  assert.deepStrictEqual(
    [slice1.dest.x, slice1.dest.width, slice1.source.x, slice1.source.width],
    [0, 960, 0, 1920], '屏幕1左半切片');
  assert.deepStrictEqual(
    [slice2.dest.x, slice2.dest.width, slice2.source.x, slice2.source.width],
    [960, 960, 1920, 960], '屏幕2右半切片取到画');
  assert.ok(L.screenWarnings(photoScr2, [photoPort],
    { x: 0, y: 0, width: 1920, height: 1080 })
    .some((w) => w.includes('自动扩')), '警告提示应用自动扩画布');
  assert.deepStrictEqual(L.canvasFittingLayout(photoCover, [photoScr1]),
    { x: 0, y: 0, width: 1920, height: 1080 }, '清单97 删屏后画布缩回');
  assert.deepStrictEqual(L.canvasFittingLayout(photoCover, []),
    photoCover, '无屏幕保持原画布');

  // 预案结束动作
  const endScene = { id: 's1', name: '预案 1', layers: [
    { id: 'v1', type: 'video', visible: true, playMode: 'loop', loop: true },
    { id: 'a1', type: 'audio', visible: true },
  ] };
  assert.strictEqual(L.presetEndAction(endScene).type, 'loop', '默认循环');
  L.setPresetEndAction(endScene, 'goto', 's2');
  assert.deepStrictEqual(L.presetEndAction(endScene),
    { type: 'goto', targetId: 's2' }, '指定预案保存');
  assert.strictEqual(endScene.layers[0].endMode, 'nextCue',
    '主视频结束模式同步');
  L.setPresetEndAction(endScene, 'freeze');
  assert.strictEqual(endScene.layers[0].playMode, 'once', '定格播一次');
  L.setPresetEndAction(endScene, 'loop');
  assert.strictEqual(endScene.layers[0].loop, true, '循环恢复');

  // 保存默认名 = 素材名去扩展名，用户改名不覆盖
  const nameScene = { name: '预案 1', layers: [
    { type: 'image', visible: true, name: '17、主画面.jpg', mediaId: 'm1' },
  ] };
  assert.strictEqual(L.defaultPresetName(nameScene,
    [{ id: 'm1', name: '17、主画面.jpg' }]), '17、主画面');
  assert.strictEqual(L.applyDefaultPresetName(nameScene,
    [{ id: 'm1', name: '17、主画面.jpg' }]), true);
  assert.strictEqual(nameScene.name, '17、主画面', '自动名换素材名');
  const editedScene = { name: '我的名字', nameEdited: true, layers: [
    { type: 'video', visible: true, name: 'clip.mp4' } ] };
  assert.strictEqual(L.applyDefaultPresetName(editedScene, []), false,
    '用户改名不覆盖');

  // v0.9.0 清单65：保存工程默认名 Adou+月日+时间，不要年份
  assert.strictEqual(
    L.projectFileName(new Date(2026, 11, 22, 15, 41)), 'Adou1222-1541');
  assert.strictEqual(
    L.projectFileName(new Date(2027, 0, 5, 9, 3)), 'Adou0105-0903');

  // v0.9.0 清单64：工程抢救——解包/异版字段/画布副本重建预案
  const salvaged1 = L.salvageProjectData({ project: {
    scenes: [{ id: 's1', name: '预案 1', layers: [] }] } });
  assert.strictEqual(salvaged1.scenes.length, 1, '外层包 project 解包找回预案');
  const salvaged2 = L.salvageProjectData({
    presets: [{ id: 's2', name: '旧预案', layers: [] }] });
  assert.strictEqual(salvaged2.scenes[0].id, 's2', 'presets 字段搬回 scenes');
  const salvaged3 = L.salvageProjectData({ scenes: [],
    previewScene: { id: 'pv', name: '编辑好的', layers: [
      { id: 'l1', type: 'video', src: 'file:///C:/a.mp4' }] } });
  assert.strictEqual(salvaged3.scenes.length, 1, 'scenes 空用画布副本重建预案');
  assert.strictEqual(salvaged3.scenes[0].layers.length, 1, '重建预案图层不丢');
  const salvaged4 = L.salvageProjectData({ scenes: [
    { id: 's3', name: '正常', layers: [] }] });
  assert.strictEqual(salvaged4.scenes.length, 1, '正常工程不乱动');

  // v0.9.0 清单63：统一墙钟应播时间（循环回绕/裁剪入点/非循环钳位）
  const syncLayer = { type: 'video', playMode: 'loop', trimIn: 5, trimOut: 65 };
  assert.strictEqual(L.expectedSyncTime(
    { epoch: 100000, baseTime: 0, playing: true }, syncLayer, 120, 110000),
    15, '入点5+播10秒=15');
  assert.strictEqual(L.expectedSyncTime(
    { epoch: 100000, baseTime: 0, playing: true }, syncLayer, 120, 170000),
    15, '循环区间60秒回绕');
  assert.strictEqual(L.expectedSyncTime(
    { epoch: 100000, baseTime: 30, playing: true }, syncLayer, 120, 100000),
    35, '快进基准30+入点5');
  assert.strictEqual(L.expectedSyncTime(
    { epoch: 100000, baseTime: 0, playing: false }, syncLayer, 120, 110000),
    null, '暂停不对齐');
  assert.strictEqual(L.expectedSyncTime(
    { epoch: 0, baseTime: 0, playing: true },
    { type: 'video', playMode: 'once', trimIn: 0, trimOut: 0 }, 60, 90000),
    59.95, '非循环钳在末尾附近');

}

// v0.10.0 清单67/68：双击工程参数解析 + 倒计时暂停/继续/重置 + 时分秒
{
  assert.strictEqual(L.projectPathFromArgv(
    ['AdouPlay.exe', 'C:\\工程\\Adou1222-1541.json']),
    'C:\\工程\\Adou1222-1541.json', '双击 json 工程路径');
  assert.strictEqual(L.projectPathFromArgv(
    ['electron', '.', '--inspect', '/tmp/x.adouplay']), '/tmp/x.adouplay');
  assert.strictEqual(L.projectPathFromArgv(['electron', 'test/smoke.js']), '');
  assert.strictEqual(L.projectPathFromArgv(['app', '/x/package.json']), '');
  assert.strictEqual(L.projectPathFromArgv(
    ['app', '/x/gone.json'], () => false), '', '不存在的路径跳过');
  const cd = { countdownSec: 300 };
  assert.strictEqual(L.countdownRemaining(cd, 0), 300, '未开始显示总时长');
  L.startCountdown(cd, 1000, true);
  assert.strictEqual(L.countdownRemaining(cd, 61000), 240, '倒数60秒剩240');
  L.pauseCountdown(cd, 61000);
  assert.strictEqual(L.countdownRemaining(cd, 999999), 240, '暂停冻结');
  L.startCountdown(cd, 100000, false);
  assert.strictEqual(L.countdownRemaining(cd, 160000), 180, '继续倒数');
  assert.strictEqual(L.countdownRemaining(cd, 9999999), 0, '到0停0');
  L.resetCountdown(cd);
  assert.strictEqual(L.countdownRemaining(cd, 0), 300, '重置回总时长');
  const cu = {};
  L.startCountup(cu, 1000, true);
  assert.strictEqual(L.countupElapsed(cu, 61000), 60);
  L.pauseCountup(cu, 61000);
  assert.strictEqual(L.countupElapsed(cu, 999999), 60, '正计时暂停冻结');
  L.startCountup(cu, 100000, false);
  assert.strictEqual(L.countupElapsed(cu, 130000), 90, '正计时继续');
  L.resetCountup(cu);
  assert.strictEqual(L.countupElapsed(cu, 130000), 0);
  assert.strictEqual(L.parseHms('00:05:00'), 300);
  assert.strictEqual(L.parseHms('05:00'), 300);
  assert.strictEqual(L.parseHms('90'), 90);
  assert.strictEqual(L.parseHms('1:02:03'), 3723);
  assert.strictEqual(L.parseHms('abc'), null);
  assert.strictEqual(L.formatHms(300), '00:05:00');
  assert.strictEqual(L.hexToRgba('#ff8000', 0.5), 'rgba(255,128,0,0.5)');
  const wl = L.createLayer('widget', { width: 1920, height: 1080 },
    { widgetKind: 'countdown' });
  assert.strictEqual(wl.bgOpacity, 0, '背景默认透明旧工程不变样');
  assert.strictEqual(wl.countdownRemainingSec, null);
}

// v0.11.0 清单74-85：自动配屏/波形峰值/每预案音量/拖素材默认名
{
  const displays = [
    { id: 1, primary: true, size: { width: 1920, height: 1080 } },
    { id: 2, primary: false, size: { width: 1920, height: 1080 } },
    { id: 3, primary: false, size: { width: 1280, height: 720 } },
  ];
  const setup = L.autoSetupDisplayScreens([], [], displays, [], []);
  assert.strictEqual(setup.ports.length, 2, '扩展优先只配扩展显示器');
  assert.strictEqual(setup.screens.length, 2, '每个扩展自动配屏幕');
  assert.strictEqual(setup.screens[0].loadRect.width, 1920, '屏幕映射盖满显示器');
  assert.strictEqual(setup.screens[1].layoutRect.x, 1920, '实际舞台并排');
  assert.strictEqual(setup.screens[1].layoutRect.width, 1280);
  const again = L.autoSetupDisplayScreens(setup.ports, setup.screens,
    displays, [], []);
  assert.strictEqual(again.addedPorts.length + again.addedScreens.length, 0,
    '已有编排不重复配');
  const primaryOnly = L.autoSetupDisplayScreens([], [],
    [displays[0]], [], []);
  assert.strictEqual(primaryOnly.ports.length, 1, '只有主屏也配好');
  assert.strictEqual(primaryOnly.screens.length, 1, '主屏配屏幕可播');
  const dismissed = L.autoSetupDisplayScreens([], [], displays, ['2'], ['3']);
  assert.strictEqual(dismissed.ports.length, 1, '删过的显示器不加回');
  assert.strictEqual(dismissed.screens.length, 0, '删过的屏幕不配回');
  assert.deepStrictEqual(L.waveformPeaks([0, 0.5, -1, 0.2], 4),
    [0, 0.5, 1, 0.2], '波形峰值');
  assert.strictEqual(L.waveformPeaks([], 8).length, 8, '空波形占位');
  assert.strictEqual(L.presetVolumeValue({ outputVolume: 33 }, 80), 33,
    '每预案音量');
  assert.strictEqual(L.presetVolumeValue({}, 66), 66, '没单独设用总音量');
  assert.strictEqual(L.presetVolumeValue({ outputVolume: 999 }, 80), 100);
  const named = { name: '旧预案名', layers: [
    { type: 'video', visible: true, name: '17、主画面.mp4', mediaId: 'm1' }] };
  assert.strictEqual(L.defaultPresetName(named,
    [{ id: 'm1', name: '17、主画面.mp4' }]), '17、主画面',
    '拖素材默认名=原文件名去扩展名');
}


// v0.12.0 清单87-91
{
  const screens = [
    { layoutRect: { x: 0, y: 0, width: 1920, height: 1080 } },
    { layoutRect: { x: 1920, y: 0, width: 960, height: 1080 } },
  ];
  assert.deepStrictEqual(
    L.rectForNewMedia({ width: 2880, height: 1080 }, screens,
      [{ type: 'video', x: 0, y: 0, width: 1920, height: 1080 }],
      { x: 2200, y: 500 }),
    { x: 1920, y: 0, width: 960, height: 1080, snapped: 'screen' },
    '清单88 落点屏幕自动铺满该屏');
  assert.deepStrictEqual(
    L.rectForNewMedia({ width: 1920, height: 1080 }, [],
      [{ type: 'image', x: 100, y: 50, width: 800, height: 450 }], null),
    { x: 100, y: 50, width: 800, height: 450, snapped: 'frame' },
    '清单88 吸附已有框');
  const pt133 = L.rectForNewMedia({ width: 1920, height: 1080 },
    [{ layoutRect: { x: 0, y: 0, width: 960, height: 540 } }],
    [{ type: 'video', x: 0, y: 0, width: 960, height: 540 }],
    { x: 1500, y: 800 });
  assert.strictEqual(pt133.snapped, 'point', '清单133 框外落鼠标不进框');
  assert.strictEqual(pt133.x + pt133.width / 2, 1500, '清单133 中心对准鼠标');
  const old = L.normalizeLayer({ type: 'video', width: 1920, height: 1080,
    crop: { left: 10, right: 0, top: 20, bottom: 0 } },
    { width: 1920, height: 1080 });
  assert.strictEqual(old.crop.left, 192, '清单91 旧百分比换像素');
  assert.strictEqual(old.crop.top, 216);
  assert.strictEqual(old.cropUnit, 'px');
  assert.strictEqual(L.cropPercents(old).left, 10, '像素裁切渲染换算');
  assert.strictEqual(L.createLayer('video', { width: 1920, height: 1080 }).cropUnit,
    'px', '新图层裁切像素');
}

// v0.13.1 清单105/110
{
  const groups = [{ id: 'g1' }, { id: 'g2' }];
  const scenes = [{ id: 'a', groupId: 'g1' }, { id: 'b', groupId: 'g2' },
    { id: 'c', groupId: 'g2' }];
  const r = L.deletePresetGroup(groups, scenes, 'g2');
  assert.deepStrictEqual(r.groups.map((g) => g.id), ['g1'], '清单105 删分组');
  assert.deepStrictEqual(r.scenes.map((x) => x.id), ['a'],
    '清单105 分组预案一起删不保留');
  assert.deepStrictEqual(r.removedSceneIds, ['b', 'c']);
  const bound = [{ id: 'a', shortcut: 'Q' }, { id: 'b', shortcut: '' }];
  const cleared = L.assignShortcut(bound, 'b', 'q');
  assert.strictEqual(bound[1].shortcut, 'q', '清单110 后设为准');
  assert.strictEqual(bound[0].shortcut, '', '清单110 旧绑定自动解绑');
  assert.strictEqual(cleared.id, 'a');
  L.assignShortcut(bound, 'b', '');
  assert.strictEqual(bound[1].shortcut, '', '清单110 Delete清除');
}

// v0.13.2 清单112/113/115/118/119
{
  // 112 图层播完动作
  const v = L.createLayer('video', { width: 1920, height: 1080 });
  assert.strictEqual(L.layerEndAction(v).type, 'loop', '112 视频默认循环');
  L.setLayerEndAction(v, 'goto', 's9');
  assert.deepStrictEqual(v.endAction, { type: 'goto', targetId: 's9' });
  assert.strictEqual(L.playEndDecision(v, { playCount: 1 }), 'goto', '112 播完跳指定');
  L.setLayerEndAction(v, 'next');
  assert.strictEqual(L.playEndDecision(v, { playCount: 1 }), 'next');
  const img = L.createLayer('image', { width: 1920, height: 1080 });
  assert.strictEqual(L.layerEndAction(img).type, 'freeze', '112 图片默认定格');
  img.staySec = 90;
  L.setLayerEndAction(img, 'next');
  assert.strictEqual(img.staySec, 90, '112 图片停留秒数保留');
  // 113 旧预案播完动作迁移到主图层后删除
  const oldScene = { id: 's1', endAction: { type: 'next', targetId: '' }, layers: [
    L.createLayer('video', { width: 1920, height: 1080 }) ] };
  L.migratePresetEndAction(oldScene);
  assert.strictEqual(oldScene.endAction, undefined, '113 预案级字段删除');
  assert.strictEqual(oldScene.layers[0].endAction.type, 'next', '113 迁移到主图层');
  const proj = L.normalizeProject({ scenes: [{ id: 'x', name: '旧', endAction: { type: 'freeze' },
    layers: [{ id: 'v', type: 'video', width: 100, height: 100 }] }] });
  assert.strictEqual(proj.scenes[0].endAction, undefined, '113 旧工程打开不报错且删字段');
  // 115 工程显示名
  assert.strictEqual(L.projectDisplayName('C:\\Users\\Zhang\\Desktop\\Adou1223-1116.json'),
    'Adou1223-1116', '115 双击工程显示文件名');
  assert.strictEqual(L.projectDisplayName('/home/z/我的工程.adouplay'), '我的工程');
  // 118 边缘吸附 边对边/边对中心/缩放
  const other = [{ x: 0, y: 0, width: 960, height: 1080 }];
  const mv = L.snapLayerRect({}, { x: 968, y: 10, width: 400, height: 200 }, 'move', other, [], 14);
  assert.strictEqual(mv.rect.x, 960, '118 移动左边缘吸右边缘');
  assert.strictEqual(mv.guideX, 960);
  const mv2 = L.snapLayerRect({}, { x: 272, y: 10, width: 400, height: 200 }, 'move', other, [], 14);
  assert.strictEqual(mv2.rect.x + 200, 480, '118 中心对中心吸附');
  const rz = L.snapLayerRect({ x: 960, y: 0, width: 400, height: 200 },
    { x: 960, y: 0, width: 948, height: 200 }, 'resize-e',
    [{ x: 1920, y: 0, width: 100, height: 100 }], [], 14);
  assert.strictEqual(rz.rect.width, 960, '118 缩放右边缘吸邻边');
  // 119/148 裁切只拉裁的那一边：对边不动、另一轴不动
  const cropL = { width: 1920, height: 1080, cropUnit: 'px',
    crop: { left: 960, right: 0, top: 0, bottom: 0 } };
  const box = L.cropBox(cropL);
  assert.strictEqual(box.widthPct, 200, '148 裁左半只横向拉2倍');
  assert.strictEqual(box.heightPct, 100, '148 裁左上下不动');
  assert.strictEqual(box.marginLeftPct, -100, '148 右边缘不动铺满框');
  assert.strictEqual(box.marginTopPct, 0, '148 裁左上边缘不动');
  const boxR = L.cropBox({ width: 1920, height: 1080, cropUnit: 'px',
    crop: { left: 0, right: 960, top: 0, bottom: 0 } });
  assert.strictEqual(boxR.marginLeftPct, 0, '148 裁右左边缘不动');
  assert.strictEqual(boxR.heightPct, 100, '148 裁右上下不动');
  const box2 = L.cropBox({ width: 1920, height: 1080, cropUnit: 'px',
    crop: { left: 0, right: 0, top: 270, bottom: 0 } });
  assert.strictEqual(box2.widthPct, 100, '148 裁上左右不动');
  assert.ok(box2.heightPct > 100 && box2.marginTopPct < 0, '148 裁上只纵向拉、下边不动');
  // 148 拉图层一边：对边不动
  const o148 = { x: 100, y: 50, width: 800, height: 450 };
  assert.deepStrictEqual(L.dragLayerRect(o148, 'resize-e', 120, 999),
    { x: 100, y: 50, width: 920, height: 450 }, '148 拉右边左边/上下不动');
  assert.deepStrictEqual(L.dragLayerRect(o148, 'resize-w', 120, 999),
    { x: 220, y: 50, width: 680, height: 450 }, '148 拉左边右边不动');
  assert.deepStrictEqual(L.dragLayerRect(o148, 'resize-s', 999, 80),
    { x: 100, y: 50, width: 800, height: 530 }, '148 拉下边上边不动');
  assert.deepStrictEqual(L.dragLayerRect(o148, 'resize-n', 999, 80),
    { x: 100, y: 130, width: 800, height: 370 }, '148 拉上边下边不动');
  assert.deepStrictEqual(L.cropBox({ width: 100, height: 100, crop: {} }),
    { scale: 1, widthPct: 100, heightPct: 100, marginLeftPct: 0, marginTopPct: 0 });
}

// 121 播放芯渲染比例：输出按 dest 实际像素、回显封顶
{
  const Core = require('../renderer/playback-core.js');
  assert.strictEqual(Core.outputRenderScale(
    { width: 3840, height: 2160 }, { width: 1920, height: 1080 }, 0), 0.5,
    '121 4K源到1080输出按0.5建框');
  assert.strictEqual(Core.outputRenderScale(
    { width: 1920, height: 1080 }, { width: 3840, height: 2160 }, 0), 1,
    '121 放大输出不超1');
  assert.strictEqual(Core.outputRenderScale(
    { width: 1920, height: 1080 }, { width: 1080, height: 1920 }, 90), 1,
    '121 旋转90按换边算');
  assert.strictEqual(Core.cappedRenderScale(3840, 640), 640 / 3840);
  assert.strictEqual(Core.cappedRenderScale(1920, 1600), 1600 / 1920);
  assert.strictEqual(Core.probe().nativeAvailable, false,
    '121 原生芯未验证前不冒充可用');
  // 切片落位不变：缩放 source 后 sliceTransform 与未缩放等价
  const src = { x: 960, y: 0, width: 1920, height: 1080 };
  const dest = { x: 0, y: 0, width: 960, height: 540 };
  const rs = Core.outputRenderScale(src, dest, 0);
  const t1 = L.sliceTransform(src, dest, 0);
  const t2 = L.sliceTransform(
    { x: src.x * rs, y: src.y * rs, width: src.width * rs, height: src.height * rs },
    dest, 0);
  assert.strictEqual(rs * t2.scaleX, t1.scaleX, '121 缩放后总倍率一致');
}
// 122 回显只含已映射屏幕，未映射不撑包围盒
{
  const ports = [L.createDisplayPort({ name: '显示器 1', x: 0, y: 0, width: 1920, height: 1080 })];
  const mapped = L.createScreen({ name: '屏幕 1',
    loadRect: { x: 0, y: 0, width: 1920, height: 1080 },
    layoutRect: { x: 1920, y: 0, width: 1920, height: 1080 } });
  const unmapped = L.createScreen({ name: '屏幕 2',
    loadRect: { x: 5000, y: 0, width: 1920, height: 1080 },
    layoutRect: { x: 0, y: 0, width: 1920, height: 1080 } });
  const echo = L.mappedScreens([unmapped, mapped], ports);
  assert.deepStrictEqual(echo.map((x) => x.name), ['屏幕 1'], '122 回显只含已映射');
  const b = L.layoutBounds(echo);
  assert.strictEqual(b.x, 1920, '122 包围盒不被未映射屏撑到左边');
  assert.strictEqual(L.mappedScreens([unmapped], ports).length, 1, '122 无映射退回全部');
}

// v0.15.0 mpv 原型：资格判定与落位（与输出切片同一套数学）
{
  const port = L.createDisplayPort({ id: 'p1', name: '显示器 1', outputId: '2',
    x: 0, y: 0, width: 1920, height: 1080 });
  const screen = L.createScreen({ id: 's1', name: '屏幕 1', z: 0,
    loadRect: { x: 0, y: 0, width: 1920, height: 1080 },
    layoutRect: { x: 0, y: 0, width: 3840, height: 2160 } });
  const v1 = L.createLayer('video', null, { id: 'v1', src: 'file:///D:/a%204k.mp4',
    x: 0, y: 0, width: 1920, height: 2160, muted: false, volume: 0.5 });
  const v2 = L.createLayer('video', null, { id: 'v2', src: 'file:///D:/b.mp4',
    x: 1920, y: 0, width: 1920, height: 2160, muted: true });
  const rot = L.createLayer('video', null, { id: 'vr', src: 'file:///D:/r.mp4',
    x: 0, y: 0, width: 100, height: 100, rotation: 90 });
  const cropped = L.createLayer('video', null, { id: 'vc', src: 'file:///D:/c.mp4',
    x: 0, y: 0, width: 100, height: 100, crop: { left: 10, top: 0, right: 0, bottom: 0 } });
  const scene = { id: 'sc', layers: [v1, v2, rot, cropped], soundLayerId: 'v1' };
  assert.deepStrictEqual(L.mpvEligibleLayerIds(scene), ['v1', 'v2'],
    'mpv 只接管无旋转无裁剪视频图层');
  const state = { scene, screens: [screen], displayPorts: [port],
    canvas: { x: 0, y: 0, width: 3840, height: 2160 },
    audioDisplayId: '2', outputVolume: 80, transportPaused: false };
  const ps = L.mpvPlacements(state, '2', { width: 1920, height: 1080 });
  assert.strictEqual(ps.length, 2, '两个 4K 图层两个 mpv 落位');
  assert.deepStrictEqual(ps[0].rect, { x: 0, y: 0, width: 960, height: 1080 },
    'mpv 落位按 source->dest 线性映射');
  assert.deepStrictEqual(ps[1].rect, { x: 960, y: 0, width: 960, height: 1080 });
  assert.strictEqual(ps[0].muted, false, '主声音图层 mpv 出声');
  assert.strictEqual(ps[1].muted, true, '非主声音 mpv 静音');
  assert.strictEqual(ps[0].volume, 40, 'mpv 音量=图层×输出');
  assert.strictEqual(L.fileUrlToPath(ps[0].src), 'D:\\a 4k.mp4');
  assert.deepStrictEqual(
    L.mpvPlacements(Object.assign({}, state, { blackout: true }), '2',
      { width: 1920, height: 1080 }), [], '关闭输出无 mpv 落位');
  assert.deepStrictEqual(
    L.mpvPlacements(state, '99', { width: 1920, height: 1080 }), [],
    '无此显示器无落位');
}

// v0.15.1 清单123 主时钟校准 + 清单124 预览档位
{
  assert.strictEqual(L.driftCorrection(10, 10.02, 120, false).action, 'none',
    '123 小漂移不动');
  const behind = L.driftCorrection(10, 10.2, 120, false);
  assert.strictEqual(behind.action, 'rate', '123 中漂移微调倍速');
  assert.ok(behind.rate > 1, '123 落后加速追');
  const ahead = L.driftCorrection(10.2, 10, 120, false);
  assert.ok(ahead.rate < 1, '123 超前减速等');
  assert.strictEqual(L.driftCorrection(10, 11, 120, false).action, 'seek',
    '123 大漂移 seek');
  // 循环回绕：当前 119.9 应播 0.1 只差 0.2，不误 seek
  assert.strictEqual(L.driftCorrection(119.9, 0.1, 120, true).action, 'rate',
    '123 循环回绕环形距离');
  // 六路 mpv：预览低帧+小图；两路不降手感；原芯不低帧
  const six = L.previewProfile(6, true);
  assert.deepStrictEqual(
    [six.canvasCap, six.echoCap, six.previewFps, six.lowFpsPreview],
    [640, 320, 2, true], '124 六路mpv预览降载');
  assert.strictEqual(L.previewProfile(2, true).lowFpsPreview, false,
    '124 两路mpv全帧预览');
  assert.strictEqual(L.previewProfile(4, true).previewFps, 4, '124 四路4fps');
  assert.strictEqual(L.previewProfile(6, false).lowFpsPreview, false,
    '124 原芯画布是解码源不低帧');
  assert.ok(L.previewProfile(6, false).canvasCap <
    L.previewProfile(2, false).canvasCap, '124 原芯多路也降光栅');
}

// v0.15.2 清单125 只解一份：共享帧档位总预算封顶，六路每路2fps
{
  assert.strictEqual(L.sharedFrameProfile(6, true).fpsPerLayer, 2,
    '125 六路每路2fps抓帧');
  assert.strictEqual(L.sharedFrameProfile(6, true).aggregateFps, 12,
    '125 六路抓帧总预算12帧/秒');
  assert.strictEqual(L.sharedFrameProfile(2, true).fpsPerLayer, 6,
    '125 两路预览6fps');
  assert.strictEqual(L.sharedFrameProfile(1, true).fpsPerLayer, 8,
    '125 一路预览8fps');
  assert.strictEqual(L.sharedFrameProfile(6, false).shared, false,
    '125 原芯不共享抓帧');
  assert.ok(L.sharedFrameProfile(12, true).aggregateFps <= 12,
    '125 十二路总预算仍封顶');
}

// v0.16.0 清单126 纹理芯：芯归一 + 覆盖矩形裁剪/缩放
{
  assert.strictEqual(L.normalizePlaybackCore('texture'), 'mpv', '162 原生隐藏旧值迁MPV');
  assert.strictEqual(L.normalizePlaybackCore('native'), 'mpv', '162 原生隐藏');
  assert.strictEqual(L.normalizePlaybackCore('browser'), 'browser', '162 浏览器核心可选');
  assert.strictEqual(L.normalizePlaybackCore('mpv'), 'mpv', '161 其次MPV可选');
  assert.strictEqual(L.normalizePlaybackCore('bogus'), 'mpv', '162 未知默认MPV');
  assert.strictEqual(L.createEmptyProject().settings.playbackCore, 'mpv', '162 空工程默认MPV');
  assert.strictEqual(L.coreUsesMpv('texture'), true, '162 旧值迁MPV');
  assert.strictEqual(L.coreUsesMpv('browser'), false, '162 浏览器不走mpv');
  assert.deepStrictEqual(L.normalizeTrim({trimIn:2,trimOut:8},10), {trimIn:2,trimOut:8,duration:10}, '163 裁切黄框内');
  assert.strictEqual(L.normalizeTrim({trimIn:9.99,trimOut:0},10).trimIn, 9.9, '163 裁切至少留0.1秒');
  assert.strictEqual(L.normalizeTrim({trimIn:1,trimOut:10},10).trimOut, 0, '163 到结尾存0');
  assert.strictEqual(L.formatTrimTime(61.23), '01:01.23', '163 百分秒显示');
  assert.strictEqual(L.parseTrimTime('01:01.23'), 61.23, '163 手动输入百分秒');
  assert.strictEqual(L.parseTrimTime('8.5'), 8.5, '163 手动输入秒');
  assert.strictEqual(L.coreUsesMpv('original'), false, '126 原芯不走mpv');
  const r = L.textureOverlayRect(
    { x: 100, y: 50, width: 640, height: 360 },
    { x: 0, y: 0, width: 500, height: 300 }, 1.5);
  assert.deepStrictEqual([r.x, r.y, r.w, r.h], [150, 75, 600, 375],
    '126 覆盖矩形裁到框内并按缩放');
  assert.ok(r.cropRight > 0.37 && r.cropBottom > 0.3, '126 源裁剪比例');
  assert.strictEqual(L.textureOverlayRect(
    { x: 900, y: 0, width: 100, height: 100 },
    { x: 0, y: 0, width: 500, height: 300 }, 1), null, '126 框外不镜像');
  const { TextureCore } = require('../texture-core.js');
  const tex = new TextureCore({ app: { isPackaged: false,
    getPath: () => '/tmp' } });
  if (process.platform !== 'win32') {
    assert.strictEqual(tex.status().available, false, '126 非Windows纹理芯不可用回退');
    assert.strictEqual(tex.sync('1', [{ id: 'a', src: '2', x: 0, y: 0,
      w: 10, h: 10, visible: true }]), false, '126 非Windows不镜像');
  }
}

// 清单128 mpv 健康门控：未确认出画面不接管，确认后才接管
{
  const { MpvCore } = require('../mpv-core.js');
  const core = Object.create(MpvCore.prototype);
  core.instances = new Map([
    ['a', { layerId: 'v1', healthy: false, dead: false }],
    ['b', { layerId: 'v2', healthy: true, dead: false }],
    ['c', { layerId: 'v3', healthy: true, dead: true }],
  ]);
  assert.deepStrictEqual([...core.healthyLayerIds()], ['v2'],
    '128 只接管已确认出画面的mpv图层，其余原芯不黑');
}

// 清单130 mpv 真出画面判定：file-loaded 不算，超时回退给原因
{
  const base = { ipcConnected: true, fileLoaded: true, vo: 'gpu-next',
    videoWidth: 3840, videoHeight: 2160, playbackTime: 1.2,
    screenshotOk: true, elapsedMs: 500, timeoutMs: 4000 };
  assert.strictEqual(L.mpvHealthDecision(base).state, 'healthy',
    '130 vo+参数+时间+抓帧全过才健康');
  assert.strictEqual(L.mpvHealthDecision(
    Object.assign({}, base, { screenshotOk: false })).state, 'pending',
    '130 未抓到帧不接管');
  const fb = L.mpvHealthDecision(
    Object.assign({}, base, { vo: null, elapsedMs: 4000 }));
  assert.strictEqual(fb.state, 'fallback', '130 超时回退原芯');
  assert.ok(/vo/.test(fb.reason), '130 回退原因指出 vo');
  assert.ok(/IPC/.test(L.mpvHealthDecision(
    { elapsedMs: 9999, timeoutMs: 4000 }).reason), '130 IPC未连原因');
  const { mpvArgs, MPV_PROFILES } = require('../mpv-core.js');
  const a0 = mpvArgs({ wid: '123', pipeName: 'p', profile: 0, logFile: 'x.log' });
  assert.ok(a0.includes('--wid=123') && a0.includes('--force-window=yes') &&
    a0.includes('--log-file=x.log') && !a0.includes('--really-quiet'),
    '130 参数带日志不吞错误');
  assert.ok(mpvArgs({ wid: '1', pipeName: 'p', profile: 2 })
    .includes('--hwdec=no'), '130 兜底档软解');
  assert.strictEqual(MPV_PROFILES.length, 3, '130 三档重试');
  // v0.20.14 瘦身/省内存：demuxer 缓存封顶、软解省 CPU
  assert.ok(a0.includes('--demuxer-max-bytes=32MiB') &&
    a0.includes('--demuxer-max-back-bytes=8MiB'),
    '0.20.14 mpv 缓存封顶省内存');
  assert.ok(a0.includes('--vd-lavc-skiploopfilter=nonkey'),
    '0.20.14 软解兜底省 CPU');
  // v0.20.14 包内不再带隐藏原生芯，商用许可证文件齐全
  const pkg = require('../package.json');
  const extra = JSON.stringify(pkg.build.extraResources);
  assert.ok(!extra.includes('libmpv') && !extra.includes('adouplay_libmpv'),
    '0.20.14 隐藏原生芯不打包');
  assert.ok(extra.includes('GPL-3.0.txt') &&
    extra.includes('THIRD-PARTY-NOTICES.md'),
    '0.20.14 商用许可证随包');
  const fsT = require('fs'); const osT = require('os');
  const pathT = require('path');
  const tmpT = fsT.mkdtempSync(pathT.join(osT.tmpdir(), 'adou-slim-'));
  fsT.writeFileSync(pathT.join(tmpT, 'dxcompiler.dll'), 'x');
  fsT.writeFileSync(pathT.join(tmpT, 'dxil.dll'), 'x');
  fsT.writeFileSync(pathT.join(tmpT, 'AdouPlay.exe'), 'x');
  const slim = require('../scripts/after-pack.js');
  const removed = slim.slimAppOutDir(tmpT).map((r) => r.name).sort();
  assert.deepStrictEqual(removed, ['dxcompiler.dll', 'dxil.dll'],
    '0.20.14 afterPack 只删 WebGPU 编译器');
  assert.ok(fsT.existsSync(pathT.join(tmpT, 'AdouPlay.exe')),
    '0.20.14 afterPack 不动主程序');
}


// 清单139-147 参数/倒数/缺失/打包/网页/播完图标
{
  assert.strictEqual(L.normalizeWebUrl('example.com/live'), 'https://example.com/live', '146 网址补https');
  assert.strictEqual(L.normalizeWebUrl('javascript:alert(1)'), '', '146 非http网址拒绝');
  assert.strictEqual(L.audioLevelFromDb(-60), 0, '音柱-60dB为0');
  assert.strictEqual(L.audioLevelFromDb(0), 1, '音柱0dB满格');
  assert.ok(Math.abs(L.audioLevelFromDb(-30) - 0.5) < 1e-9, '音柱-30dB半格');
  assert.strictEqual(L.audioLevelFromDb('-inf'), 0, '音柱无声为0');
  const missingScene = { layers: [{ type:'video', mediaId:'m1', src:'file:///D:/gone.mp4' }] };
  assert.strictEqual(L.sceneMissingMedia(missingScene,
    [{ id:'m1', path:'D:\\gone.mp4' }], new Set(['D:\\gone.mp4'])), true, '143 缺失判定');
  assert.strictEqual(L.sceneMissingMedia(missingScene, [], new Set()), false, '143 不缺失不红');
  const packedWeb = L.packageProjectData({ scenes:[{ layers:[
    { type:'web', src:'https://example.com', url:'https://example.com' },
    { type:'video', src:'file:///D:/a.mp4' },
  ]}], media:[] });
  assert.strictEqual(packedWeb.files.length, 1, '145 打包只拷本地素材');
  assert.strictEqual(packedWeb.project.scenes[0].layers[0].src, 'https://example.com', '145 网页网址保留');
  assert.strictEqual(packedWeb.project.scenes[0].layers[1].src, 'media/a.mp4', '145 本地素材改相对路径');
  const icons = ['loop','goto','freeze','next'].map((t) =>
    L.presetEndActionIcon({ layers:[{ type:'video', endAction:{ type:t } }] }).icon);
  assert.deepStrictEqual(icons, ['↻','⤴','❚❚','⏭'], '147 四种播完图标');
  const webLayer = L.createLayer('web', { width:1920, height:1080 }, { src:'https://example.com', url:'https://example.com' });
  assert.strictEqual(webLayer.name, '网页图层', '146 网页图层类型');
  assert.strictEqual(webLayer.alphaEnabled, true, '139 透明通道默认开');
  assert.strictEqual(webLayer.feather, 0, '139 羽化默认0');
}

// 清单154 原生纹理芯：资格/落位/真帧判定（不黑屏铁律）
{
  const scene = { soundLayerId: 'v1', layers: [
    { id:'v1', type:'video', visible:true, src:'file:///D:/a.mp4', x:0,y:0,width:1920,height:1080, rotation:30, opacity:0.5, crop:{left:10}, fit:'fill', volume:1, playing:true },
    { id:'v2', type:'video', visible:true, src:'file:///D:/b.mp4', x:0,y:0,width:1280,height:720, fit:'cover', volume:0.5, playing:true },
    { id:'p1', type:'playlist', visible:true, src:'file:///D:/c.mp4' },
    { id:'i1', type:'image', visible:true, src:'file:///D:/d.png' },
  ]};
  assert.deepStrictEqual(L.nativeEligibleLayerIds(scene), ['v1','v2'],
    '154 原生芯旋转裁剪半透明也接管，播放列表/图片不接');
  assert.deepStrictEqual(L.mpvEligibleLayerIds(scene), ['v2'],
    '154 mpv子窗口资格不变');
  const placements = L.nativePlacements(
    { scene, outputVolume: 80, transportPaused: false },
    new Map([['v1', { width: 3840, height: 2160 }]]));
  assert.strictEqual(placements.get('v1').renderWidth, 3840, '154 渲染尺寸取输出最大');
  assert.strictEqual(placements.get('v1').muted, false, '154 主声音出声');
  assert.strictEqual(placements.get('v2').muted, true, '154 非主声音静音只出一路');
  assert.strictEqual(L.nativeHealthDecision(
    { framesSent: 30, framesDrawn: 0, elapsedMs: 1000 }).state, 'pending',
    '154 发帧未画出不接管旧芯继续播');
  assert.strictEqual(L.nativeHealthDecision(
    { framesSent: 30, framesDrawn: 1, elapsedMs: 1000 }).state, 'healthy',
    '154 真帧画出回执才接管');
  const fb154 = L.nativeHealthDecision(
    { framesSent: 0, framesDrawn: 0, elapsedMs: 4000 });
  assert.strictEqual(fb154.state, 'fallback', '154 四秒未确认回退不黑');
  assert.ok(/回退/.test(fb154.reason), '154 回退原因明说');
}

// 清单155 同素材两层独立进度
{
  const sync={epoch:1000,baseTime:10,playing:true,layerClocks:{a:{epoch:1000,baseTime:50,playing:true}}};
  const la={id:'a',playMode:'loop'},lb={id:'b',playMode:'loop'};
  assert.strictEqual(L.expectedSyncTime(sync,la,100,1000),50,'155 拖a只动a');
  assert.strictEqual(L.expectedSyncTime(sync,lb,100,1000),10,'155 b不串');
}
// 清单156 克隆共用源
{ const ls=[{id:'v1',name:'a',x:0,y:0,type:'video'}]; const c=L.duplicateLayer(ls,'v1');
  assert.strictEqual(c.cloneOf,'v1','156 克隆指向源'); assert.ok(c.name.includes('克隆'),'156 改名克隆');
  assert.ok(!L.mpvEligibleLayerIds({layers:ls}).includes(c.id),'156 克隆不重复解码'); }

// ---- 本轮修复：cloneOf remap / crop margin 基准 / mpv clip+单声 /
// normalize 畸形去重 / loop vs times-duration / 克隆时钟+trim 漂移 ----
{
  // duplicateScene / refreshLayerIds：cloneOf 必须指向新场景内的源
  const srcScene = { id: 's1', name: '预案', soundLayerId: 'v1', layers: [
    { id: 'v1', type: 'video', name: '源', src: 'file:///D:/a.mp4' },
    { id: 'v2', type: 'video', name: '克隆', src: 'file:///D:/a.mp4', cloneOf: 'v1' },
    { id: 'v3', type: 'video', name: '克隆的克隆', src: 'file:///D:/a.mp4', cloneOf: 'v2' },
    { id: 'v4', type: 'video', name: 'stale', src: 'file:///D:/b.mp4', cloneOf: 'gone' },
  ] };
  const dup = L.duplicateScene(srcScene);
  assert.strictEqual(dup.layers[1].cloneOf, dup.layers[0].id,
    'duplicateScene cloneOf remap 到新源 id');
  assert.strictEqual(dup.layers[2].cloneOf, dup.layers[0].id,
    '克隆的克隆归一到根源');
  assert.strictEqual(dup.layers[3].cloneOf, undefined,
    '源不在场景内的 stale cloneOf 去掉');
  assert.strictEqual(dup.soundLayerId, dup.layers[0].id);
  const refreshed = L.refreshLayerIds(JSON.parse(JSON.stringify(srcScene)));
  assert.strictEqual(refreshed.layers[1].cloneOf, refreshed.layers[0].id,
    'refreshLayerIds cloneOf remap');
  assert.notStrictEqual(refreshed.layers[0].id, 'v1');

  // crop marginTop 基准：CSS margin % 按容器宽度，16:9 裁上 25%
  // heightPct=133.3，纵移应为 (0.25/0.75)*(1080/1920)*100=18.75
  const cropTop = L.cropBox({ width: 1920, height: 1080, cropUnit: 'px',
    crop: { left: 0, right: 0, top: 270, bottom: 0 } });
  assert.ok(Math.abs(cropTop.marginTopPct - (-18.75)) < 1e-9,
    'crop marginTop 按宽度基准换算');
  const cropLeft = L.cropBox({ width: 1920, height: 1080, cropUnit: 'px',
    crop: { left: 480, right: 0, top: 0, bottom: 0 } });
  assert.ok(Math.abs(cropLeft.marginLeftPct - (-100 / 3)) < 1e-9);

  // loop vs times/duration：残留 endAction=loop 不能无限循环
  assert.strictEqual(L.playEndDecision(
    { playMode: 'times', playTimes: 2, endAction: { type: 'loop' } },
    { playCount: 2 }), 'freeze', 'times 到次停，不被 endAction loop 劫持');
  assert.strictEqual(L.playEndDecision(
    { playMode: 'duration', playDurationSec: 10, endAction: { type: 'loop' } },
    { playCount: 1, elapsedSec: 10 }), 'freeze', 'duration 到时停');
  assert.strictEqual(L.playEndDecision(
    { playMode: 'times', playTimes: 2, endAction: { type: 'next' } },
    { playCount: 2 }), 'next', 'times 到次走 next');
  const normTimes = L.normalizeLayer(
    { id: 't1', type: 'video', playMode: 'times', playTimes: 2,
      endAction: { type: 'loop' } }, canvas);
  assert.strictEqual(normTimes.endAction.type, 'freeze',
    'normalize 时 times+loop 冲突降定格');
  assert.strictEqual(L.layerLoops(
    { type: 'video', playMode: 'times', endAction: { type: 'loop' } }),
    false);

  // normalize 畸形 + 去重
  const bad = L.normalizeProject({
    canvas: { width: 'x', height: null },
    media: [null, 'junk', { id: 'm1', name: 42, path: {}, type: 'bogus' },
      { id: 'm1', name: 'dup', path: 'D:\\b.mp4' }],
    scenes: [null, {
      id: 'sc1', name: 'A', shortcut: 'Q', soundLayerId: 'gone',
      layers: [null, 'junk',
        { id: 'l1', type: 'video', src: 'file:///D:/a.mp4', width: 'x',
          opacity: 9, volume: -1, items: 'no', crop: { left: -5 } },
        { id: 'l1', type: 'video', src: 'file:///D:/a.mp4', cloneOf: 'l1' },
        { id: 'l2', type: 'bogus-type', cloneOf: 'missing' },
        { id: 'l3', type: 'video', src: 'file:///D:/a.mp4', cloneOf: 'l1' },
      ],
    }, { id: 'sc1', name: 'B', shortcut: 'q', layers: [] }],
    screens: 'nope',
    displayPorts: [{ id: 'p1', outputId: '2' }, { id: 'p1', outputId: '2' }],
    settings: { outputVolume: 999, midiMappings: [] },
    cues: [{ id: 'c1', duration: 0 }, null],
  });
  assert.strictEqual(bad.media.length, 2, '畸形 media 条目过滤');
  assert.notStrictEqual(bad.media[0].id, bad.media[1].id, 'media id 去重');
  assert.strictEqual(bad.scenes.length, 2);
  assert.notStrictEqual(bad.scenes[0].id, bad.scenes[1].id, 'scene id 去重');
  assert.strictEqual(bad.scenes[1].shortcut, '', '重复快捷键清掉');
  const bl = bad.scenes[0].layers;
  assert.strictEqual(bl.length, 4, '畸形 layer 条目过滤');
  assert.strictEqual(new Set(bl.map((l) => l.id)).size, 4, 'layer id 去重');
  assert.ok(Number.isFinite(bl[0].width) && bl[0].opacity === 1 &&
    bl[0].volume === 0 && Array.isArray(bl[0].items) &&
    bl[0].crop.left === 0, '畸形数值清洗');
  assert.strictEqual(bl[1].cloneOf, bl[0].id,
    '重复 id 的 cloneOf 按首个解释');
  assert.strictEqual(bl[2].type, 'color', '未知图层类型降级');
  assert.strictEqual(bl[2].cloneOf, undefined, 'stale cloneOf 去掉');
  assert.strictEqual(bl[3].cloneOf, bl[0].id);
  assert.strictEqual(bad.settings.outputVolume, 100);
  assert.deepStrictEqual(bad.settings.midiMappings, {});
  assert.ok(bad.cues[0].duration >= 0.5, 'cue 时长下限防死循环');
  assert.strictEqual(L.normalizeProject(null).scenes.length, 0);
  assert.strictEqual(L.normalizeProject('junk').scenes.length, 0);
  const cyc = { scenes: [] };
  cyc.self = cyc;
  assert.ok(L.normalizeProject(cyc), '循环引用工程不抛错');

  // mpv placement clip + 单声：图层溢出切片只落可见部分，
  // 同图层两块切片只第一块出声
  const port = L.createDisplayPort({ id: 'p1', outputId: '2',
    x: 0, y: 0, width: 1920, height: 1080 });
  const screenA = L.createScreen({ id: 'sa', z: 0,
    loadRect: { x: 0, y: 0, width: 960, height: 1080 },
    layoutRect: { x: 0, y: 0, width: 960, height: 1080 } });
  const screenB = L.createScreen({ id: 'sb', z: 1,
    loadRect: { x: 960, y: 0, width: 960, height: 1080 },
    layoutRect: { x: 960, y: 0, width: 960, height: 1080 } });
  const wide = L.createLayer('video', null, { id: 'w1',
    src: 'file:///D:/w.mp4', x: -480, y: 0, width: 1920, height: 1080,
    muted: false, trimIn: 5, trimOut: 50 });
  const other = L.createLayer('video', null, { id: 'w2',
    src: 'file:///D:/x.mp4', x: 0, y: 0, width: 1920, height: 1080,
    muted: false });
  const mpvScene = { id: 'ms', soundLayerId: 'w1', layers: [wide, other] };
  const placements = L.mpvPlacements(
    { scene: mpvScene, screens: [screenA, screenB], displayPorts: [port],
      canvas: { x: 0, y: 0, width: 1920, height: 1080 },
      audioDisplayId: '2', outputVolume: 80 },
    '2', { width: 1920, height: 1080 });
  const w1ps = placements.filter((pl) => pl.layerId === 'w1');
  assert.strictEqual(w1ps.length, 2, '宽图层两块切片各一落位');
  assert.deepStrictEqual(w1ps[0].rect,
    { x: 0, y: 0, width: 960, height: 1080 },
    'mpv 落位裁到切片 dest，不溢出盖邻屏');
  assert.ok(Math.abs(w1ps[0].clip.left - 0.25) < 1e-9 &&
    Math.abs(w1ps[0].clip.right - 0.25) < 1e-9, 'clip 比例记录被裁部分');
  assert.strictEqual(w1ps[0].trimOut, 50, 'mpv 落位带 trimOut');
  assert.strictEqual(w1ps[0].syncLayer.id, 'w1', 'syncLayer 带 id 查时钟');
  assert.strictEqual(placements.filter((pl) => !pl.muted).length, 1,
    'mpv 只出一路声音（多切片/多未静音也不重复）');

  // 克隆时钟 + trim 漂移
  const sync = { epoch: 1000, baseTime: 0, playing: true,
    layerClocks: { src1: { epoch: 1000, baseTime: 8, playing: true } } };
  const cloneLayer = { id: 'clone1', cloneOf: 'src1', type: 'video',
    playMode: 'loop', trimIn: 10, trimOut: 20 };
  assert.strictEqual(L.expectedSyncTime(sync, cloneLayer, 60, 1000), 18,
    '克隆按源时钟算应播时间');
  assert.strictEqual(
    L.driftCorrection(19.9, 10.1, 60, true, 10).action, 'rate',
    'trim 区间循环回绕按区间长度算漂移，不误 seek');
  assert.deepStrictEqual(L.trimRange({ trimIn: 70, trimOut: 10 }, 60),
    { start: 59.95, end: 60 }, 'trim 入点越片尾夹回');
  const adv = L.advancePlaylist(
    [{ type: 'image', duration: 5 }, { type: 'image', duration: 5 },
     { type: 'video', duration: 0 }],
    { index: 0, elapsed: 0 }, 12, 5, false);
  assert.deepStrictEqual([adv.index, adv.elapsed], [2, 0],
    '播放列表大 dt 一次跨多项，未知时长项从头等 ended');
  assert.strictEqual(L.advancePlaylist(null, null, NaN, NaN, false).finished,
    true, '播放列表畸形入参不抛错');
}

// v0.20.6 调整 17 项：旧工程补齐、钳制、改了调整 mpv 不接管
{
  const old = L.normalizeLayer({ id: 'adj1', type: 'video', src: 'file:///a.mp4' }, { width: 1920, height: 1080 });
  assert.deepStrictEqual(Object.values(old.adjust), Array(12).fill(0), '旧工程 adjust 全 0 不变样');
  const wild = L.normalizeLayer({ id: 'adj2', type: 'video', src: 'file:///a.mp4',
    adjust: { exposure: 999, tint: -999, noise: 'x' } }, { width: 1920, height: 1080 });
  assert.strictEqual(wild.adjust.exposure, 100, 'adjust 上钳 100');
  assert.strictEqual(wild.adjust.tint, -100, 'adjust 下钳 -100');
  assert.strictEqual(wild.adjust.noise, 0, 'adjust 畸形回 0');
  assert.strictEqual(L.mpvLayerEligible(old), true, '没改调整 mpv 可接管');
  wild.adjust.exposure = 10;
  assert.strictEqual(L.mpvLayerEligible(wild), false, '改了调整走浏览器核心保大屏一致');
  const bright = L.normalizeLayer({ id: 'adj3', type: 'video', src: 'file:///a.mp4', brightness: 1.2 },
    { width: 1920, height: 1080 });
  assert.strictEqual(L.mpvLayerEligible(bright), false, '改了亮度走浏览器核心');
}

// v0.20.9 实时没声音：输出窗没开时实时声音归画布，预编归回显，只出一份
assert.strictEqual(L.decideAudioOwner(true, false), 'canvas', '实时无输出窗画布出声');
assert.strictEqual(L.decideAudioOwner(false, false), 'echo', '预编无输出窗回显出声');
assert.strictEqual(L.decideAudioOwner(true, true), 'output', '输出窗开着归输出');
assert.strictEqual(L.decideAudioOwner(false, true), 'output', '预编输出窗开着归输出');

// 清单125 mpv 抓帧：双文件乒乓、失败不发旧帧（假 IPC，不起进程）
(async () => {
  const fs125 = require('fs');
  const os125 = require('os');
  const path125 = require('path');
  const { MpvInstance } = require('../mpv-core.js');
  const inst = Object.create(MpvInstance.prototype);
  Object.assign(inst, {
    key: '2|s1|v1', layerId: 'v1', dead: false, capturing: false,
    captureSlot: 0, lastCaptureAt: 0, previewFiles: [],
    previewDirty: true, currentSrc: 'D:\\clip.mp4',
    socket: {}, durationKnown: 120, lastTimePos: 33.5,
  });
  const dir125 = fs125.mkdtempSync(path125.join(os125.tmpdir(), 'adou125-'));
  inst.commandAsync = async (args) => {
    fs125.writeFileSync(args[1], Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    return true;
  };
  const f1 = await inst.capturePreview(dir125);
  assert.ok(f1 && f1.layerId === 'v1' && f1.duration === 120 &&
    f1.timePos === 33.5 && /\.jpg\?t=/.test(f1.url), '125 抓帧返回共享帧');
  const f2 = await inst.capturePreview(dir125);
  assert.ok(f2 && f2.url !== f1.url, '125 双文件乒乓不读半截');
  inst.commandAsync = async () => null;
  assert.strictEqual(await inst.capturePreview(dir125), null,
    '125 抓帧失败不发旧帧冒充');
  fs125.rmSync(dir125, { recursive: true, force: true });
  console.log('全部逻辑测试通过 ✔');
})().catch((e) => { console.error(e); process.exit(1); });
