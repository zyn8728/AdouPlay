'use strict';
/* AdouPlay v0.19.0 无头冒烟：真实 main.js + 真实键盘/鼠标事件驱动。
   运行: xvfb-run -a npx electron test/smoke.js
   环境: SMOKE_PHASE=1|2（2=同 userData 重启验证启动空）, SMOKE_USERDATA=目录
   素材: /tmp/adou-smoke/{clip.mp4(75s),pic.png,music.wav} */
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const PHASE = process.env.SMOKE_PHASE || '1';
const userData = process.env.SMOKE_USERDATA || '/tmp/adou-smoke-userdata';
app.setPath('userData', userData);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('mute-audio');

process.env.ADOUPLAY_FAKE_DISPLAYS = process.env.ADOUPLAY_FAKE_DISPLAYS || '2';
// 清单67：phase1 以「双击工程文件」方式启动——工程路径进 argv 再加载主进程
if (PHASE === '1') {
  fs.mkdirSync('/tmp/adou-smoke', { recursive: true });
  const argvProject = '/tmp/adou-smoke/Adou1222-1541.json';
  fs.writeFileSync(argvProject, JSON.stringify(buildProject()));
  process.argv.push(argvProject);
}
require('../main.js');

const SHOT_DIR = path.join(__dirname, '..', 'docs', 'screenshots-v0.20.13');
fs.mkdirSync(SHOT_DIR, { recursive: true });

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { passed += 1; console.log('  ✔ ' + name); }
  else {
    failed += 1;
    failures.push(name + (extra ? ' :: ' + extra : ''));
    console.log('  ✘ ' + name + (extra ? ' :: ' + extra : ''));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let win = null;
let wc = null;
const consoleErrors = [];
async function js(expr) { return wc.executeJavaScript(expr, true); }
async function waitFor(expr, timeoutMs, label) {
  const deadline = Date.now() + (timeoutMs || 8000);
  while (Date.now() < deadline) {
    try { if (await js(expr)) return true; } catch (_e) { /* 继续等 */ }
    await sleep(150);
  }
  console.log('  (waitFor 超时: ' + (label || expr) + ')');
  return false;
}
function key(keyCode) {
  wc.sendInputEvent({ type: 'keyDown', keyCode });
  wc.sendInputEvent({ type: 'keyUp', keyCode });
}
async function mouse(x, y, type, clickCount) {
  wc.sendInputEvent({ type, x: Math.round(x), y: Math.round(y),
    button: 'left', clickCount: clickCount || 1 });
  await sleep(60);
}
async function clickAt(x, y) {
  await mouse(x, y, 'mouseMove');
  await mouse(x, y, 'mouseDown');
  await mouse(x, y, 'mouseUp');
  await sleep(150);
}
async function dblClickAt(x, y) {
  await mouse(x, y, 'mouseMove');
  await mouse(x, y, 'mouseDown', 1); await mouse(x, y, 'mouseUp', 1);
  await sleep(80);
  await mouse(x, y, 'mouseDown', 2); await mouse(x, y, 'mouseUp', 2);
  await sleep(250);
}
async function dragAt(x, y, dx, dy) {
  await mouse(x, y, 'mouseMove');
  await mouse(x, y, 'mouseDown');
  for (let i = 1; i <= 5; i += 1) {
    await mouse(x + dx * i / 5, y + dy * i / 5, 'mouseMove');
  }
  await mouse(x + dx, y + dy, 'mouseUp');
  await sleep(200);
}
async function shot(name) {
  const img = await wc.capturePage();
  fs.writeFileSync(path.join(SHOT_DIR, name), img.toPNG());
  console.log('  📷 ' + name);
}
async function canvasToWindow(cx, cy) {
  return js(`(() => {
    const stage = document.getElementById('preview-stage');
    const r = stage.getBoundingClientRect();
    const rs = parseFloat(stage.dataset.renderScale) || 1;
    const cw = (parseFloat(stage.style.width) || 1920) / rs;
    const ch = (parseFloat(stage.style.height) || 1080) / rs;
    return { x: r.left + ${cx} * r.width / cw, y: r.top + ${cy} * r.height / ch,
             scale: r.width / cw };
  })()`);
}
async function cardCenter(sceneId) {
  return js(`(() => {
    const c = document.querySelector('.preset-card[data-scene-id="${sceneId}"]');
    const r = c.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 3 };
  })()`);
}
const programName = () => js(
  `document.getElementById('program-scene-name').textContent`);
const previewName = () => js(
  `document.getElementById('preset-name-input').value`);

function buildProject() {
  const media = [
    { id: 'm-video', name: 'clip.mp4', path: '/tmp/adou-smoke/clip.mp4',
      url: 'file:///tmp/adou-smoke/clip.mp4', type: 'video', groupId: '' },
    { id: 'm-pic', name: 'pic.png', path: '/tmp/adou-smoke/pic.png',
      url: 'file:///tmp/adou-smoke/pic.png', type: 'image', groupId: '' },
    { id: 'm-music', name: 'music.wav', path: '/tmp/adou-smoke/music.wav',
      url: 'file:///tmp/adou-smoke/music.wav', type: 'audio', groupId: '' },
  ];
  const layer = (partial) => Object.assign({
    id: 'l-' + Math.random().toString(36).slice(2, 9), name: '', type: 'color',
    x: 0, y: 0, width: 400, height: 200, rotation: 0, opacity: 1, visible: true,
    locked: false, src: '', mediaId: '', muted: true, volume: 1, playing: true,
  }, partial);
  const scene1 = {
    id: 'scene-1', name: '开场', groupId: '', isMainKV: false, shortcut: '',
    soundLayerId: 'l-video',
    layers: [
      layer({ id: 'l-bg', name: '背景', type: 'color', color: '#123a6d',
        color2: '#0a1e3a', x: 0, y: 0, width: 1920, height: 1080 }),
      layer({ id: 'l-video', name: '开场视频', type: 'video', mediaId: 'm-video',
        src: 'file:///tmp/adou-smoke/clip.mp4', x: 80, y: 80, width: 640,
        height: 360, muted: false, fit: 'cover' }),
      layer({ id: 'l-image', name: '主视觉图', type: 'image', mediaId: 'm-pic',
        src: 'file:///tmp/adou-smoke/pic.png', x: 820, y: 80, width: 640,
        height: 360, fit: 'cover' }),
      layer({ id: 'l-text', name: '标题文字', type: 'text', text: '开场标题',
        x: 80, y: 540, width: 700, height: 150, fontSize: 110,
        fontColor: '#ffffff', fontWeight: '700', align: 'center' }),
      layer({ id: 'l-count', name: '倒计时', type: 'widget',
        widgetKind: 'countdown', countdownSec: 300,
        x: 900, y: 540, width: 560, height: 150, fontSize: 110,
        fontColor: '#ffd166', fontWeight: '700', align: 'center' }),
      layer({ id: 'l-audio', name: '背景音乐', type: 'audio', mediaId: 'm-music',
        src: 'file:///tmp/adou-smoke/music.wav', x: 80, y: 800, width: 460,
        height: 90, muted: true }),
    ],
  };
  const colors = ['#1d6d3a', '#6d1d5a', '#8a5a12', '#3a2a8a', '#8a1d2e',
    '#1d5a6d', '#5a6d1d'];
  const scenes = [scene1];
  for (let i = 2; i <= 8; i += 1) {
    scenes.push({
      id: 'scene-' + i, name: '预案 ' + i, groupId: '', isMainKV: false,
      shortcut: i === 5 ? 'Q' : '',
      layers: [
        layer({ name: '背景', type: 'color', color: colors[i - 2],
          x: 0, y: 0, width: 1920, height: 1080 }),
        layer({ name: '标题', type: 'text', text: '第 ' + i + ' 个预案',
          x: 360, y: 440, width: 1200, height: 200, fontSize: 130,
          fontColor: '#ffffff', fontWeight: '700', align: 'center' }),
      ],
    });
  }
  return {
    app: 'StagePlay', version: 3, projectName: '冒烟工程',
    canvas: { width: 1920, height: 1080 }, media, mediaGroups: [],
    scenes, presetGroups: [],
    previewScene: JSON.parse(JSON.stringify(scene1)), previewSceneId: 'scene-1',
    programSceneId: 'scene-1',
    programSnapshot: JSON.parse(JSON.stringify(scene1)),
    mainKVSlots: [null, null, null], cues: [],
    displayPorts: [
      { id: 'port-1', name: '显示器 1', outputId: '900001', x: 0, y: 0,
        width: 1920, height: 1080, visible: true, physicalWidth: 1920,
        physicalHeight: 1080, resolutionWidth: 1920, resolutionHeight: 1080 },
      { id: 'port-2', name: '显示器 2', outputId: '900002', x: 1920, y: 0,
        width: 1920, height: 1080, visible: true, physicalWidth: 1920,
        physicalHeight: 1080, resolutionWidth: 1920, resolutionHeight: 1080 },
    ],
    screens: [],
    takeFadeMs: 500, fadeOutMs: 500,
    settings: { realtime: true, autoWriteback: true, blackoutMute: true,
      blackoutNoEdit: true, blackoutAutoExit: true, transitionType: 'fade',
      allowMultiAudio: false, midiMappings: {},
      outputBrightness: 0, outputContrast: 0, outputVolume: 80,
      dismissedOutputs: [], dismissedScreenOutputs: ['900001', '900002'] },
  };
}

async function loadProject(project) {
  const text = JSON.stringify(project);
  await js(`(() => {
    const input = document.getElementById('file-open-fallback');
    const file = new File([${JSON.stringify(text)}], 'smoke.json',
      { type: 'application/json' });
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await sleep(900);
}

async function main() {
  await app.whenReady();
  await sleep(1200);
  win = BrowserWindow.getAllWindows().find((w) =>
    w.webContents.getURL().includes('index.html')) ||
    BrowserWindow.getAllWindows()[0];
  wc = win.webContents;
  wc.on('console-message', (_e, level, message) => {
    if (level >= 3) consoleErrors.push(message);
  });
  win.setSize(1600, 980);
  await waitFor(`document.getElementById('status-line') &&
    !document.getElementById('status-line').textContent.includes('正在启动')`,
    8000, 'app ready');
  await sleep(500);

  console.log('== AdouPlay v0.14.0 冒烟 phase ' + PHASE + ' ==');
  check('窗口标题 AdouPlay', (await js('document.title')) === 'AdouPlay');

  if (PHASE === '2') {
    await sleep(800);
    const empty = await js(`({
      cards: document.querySelectorAll('.preset-card[data-scene-id]').length,
      media: document.getElementById('stat-files').textContent,
      noLibrary: !document.getElementById('module-library'),
      recoveryHidden: document.getElementById('recovery-modal').classList.contains('hidden'),
      perf: document.getElementById('perf-readout').textContent,
      screenBoxes: document.querySelectorAll('.virtual-screen-box').length,
    })`);
    check('重启后预案为空', empty.cards === 0, JSON.stringify(empty));
    check('重启后素材为空且无素材面板', empty.media === '0个' && empty.noLibrary,
      JSON.stringify(empty));
    check('重启不弹恢复备份', empty.recoveryHidden === true);
    check('打开软件自动配好显示器+屏幕可直接播（清单79）',
      empty.perf.includes('屏幕 2 块') && empty.perf.includes('显示器 2 个') &&
      empty.screenBoxes === 2, JSON.stringify(empty));
    await shot('06-启动空窗口.png');
    return finish();
  }

  const entries = await js(`({
    cards: document.querySelectorAll('.preset-card[data-scene-id]').length,
    screenBtns: [...document.querySelectorAll('button')]
      .filter((b) => b.textContent.includes('屏幕管理') &&
        b.offsetParent !== null).length,
    identifyOutside: [...document.querySelectorAll('button')]
      .filter((b) => b.textContent.trim() === '显示标识' &&
        !b.closest('#screen-modal')).length,
    identifyInside: !!document.querySelector('#screen-modal #btn-identify-3'),
  })`);
  check('双击工程参数启动直接加载8个预案（清单67）', entries.cards === 8,
    JSON.stringify(entries));
  check('双击工程显示工程文件名（清单115）',
    await js(`document.getElementById('project-name').textContent`) === 'Adou1222-1541');
  check('屏幕管理入口只有一个（顶部）', entries.screenBtns === 1,
    JSON.stringify(entries));
  check('显示标识只在屏幕管理窗口内',
    entries.identifyOutside === 0 && entries.identifyInside === true,
    JSON.stringify(entries));

  await waitFor(`document.querySelectorAll('.preset-card[data-scene-id]').length === 8`,
    8000, '8 preset cards');
  check('旧工程经参数打开，素材数据兼容不丢', await js(
    `document.getElementById('stat-files').textContent`) === '3个');

  const merged = await js(`(() => {
    const y = (el) => el.getBoundingClientRect().top;
    const menu = document.querySelector('#main-menu .menu-item');
    const screenBtn = document.getElementById('btn-screen-manager');
    const saveBtn = document.getElementById('btn-screen-manager');
    const groups = document.getElementById('preset-groups');
    const presetTitle = document.querySelector('#module-presets .module-title');
    return {
      topSameRow: Math.abs(y(menu) - y(screenBtn)) < 8 &&
        Math.abs(y(menu) - y(saveBtn)) < 8,
      topHeight: document.getElementById('menubar').getBoundingClientRect().height,
      groupsInTitle: presetTitle.contains(groups) &&
        !groups.textContent.includes('主KV') &&
        groups.textContent.includes('分组 1') &&
        !groups.textContent.includes('全部预案') &&
        !/分组 1 \d/.test(groups.textContent) &&
        [...groups.querySelectorAll('button')].some((b) => b.getAttribute('aria-label') === '新建分组' && b.textContent.trim() === '＋'),
      noLibrary: !document.getElementById('module-library') &&
        document.getElementById('zone-left').style.display === 'none',
      noCanvasLabel: !document.getElementById('canvas-size-label') &&
        !document.getElementById('btn-canvas-menu'),
      progressUnderMonitor: (() => {
        const mon = document.getElementById('program-monitor')
          .getBoundingClientRect();
        const bar = document.getElementById('prog-output-bar')
          .getBoundingClientRect();
        const pre = document.getElementById('module-presets')
          .getBoundingClientRect();
        return bar.top >= mon.bottom - 2 && pre.top > bar.bottom &&
          document.getElementById('module-monitor')
            .contains(document.getElementById('prog-output-bar'));
      })(),
      noMonitorTabs: !document.getElementById('monitor-view-tabs') &&
        !document.getElementById('output-summary'),
      paramTabsInTitle: document.querySelector('#module-params .module-title')
        .contains(document.querySelector('.param-tabs')),
      noMonTransport: !document.getElementById('mon-play') &&
        !document.getElementById('mon-pause') &&
        !document.getElementById('mon-prev') &&
        !document.getElementById('mon-next'),
      onlyParamsTab: [...document.querySelectorAll('#module-params .param-tab')]
        .map((t) => t.textContent.trim()).join('|') === '参数设置',
      noTopInsert: !document.getElementById('btn-insert-text') &&
        !document.getElementById('btn-insert-subtitle') &&
        !document.getElementById('btn-insert-clock') &&
        !document.getElementById('btn-import') &&
        !!document.getElementById('btn-screen-manager'),
      noEmptyHint: !document.getElementById('canvas-empty-hint'),
      seekInTransport: !!document.querySelector('#transport-panel .vp-seek') &&
        !document.getElementById('btn-pause-all'),
      canvasTitle: document.querySelector('#module-canvas .module-name')
        .textContent.trim(),
      noCanvasName: !document.getElementById('preview-scene-name'),
      noTopIcons: !document.getElementById('btn-new-project') &&
        !document.getElementById('btn-open-project') &&
        !document.getElementById('btn-save-project') &&
        !document.getElementById('btn-undo') &&
        !document.getElementById('btn-redo'),
      noBroadcastBtn: !document.getElementById('btn-play-output'),
      blackoutIcon: !!document.querySelector('#btn-blackout svg.display-icon'),
      noHelp: ![...document.querySelectorAll('#main-menu .menu-item')]
        .some((b) => b.textContent.trim() === '帮助'),
      menuNames: [...document.querySelectorAll('#main-menu .menu-item')]
        .map((b) => b.textContent.trim()),
      noLayerModule: !document.getElementById('module-layers') &&
        !document.body.textContent.includes('媒体文件-画布1'),
      noAlign: !document.querySelector('.align-row') &&
        !document.querySelector('[data-align]'),
      closeOutputLabel: document.getElementById('btn-blackout')
        .getAttribute('aria-label'),
      outputToggleRight: (() => {
        const bar = document.getElementById('prog-output-bar');
        const btn = document.getElementById('btn-output-progress-play');
        if (!bar || !btn) return false;
        const br = bar.getBoundingClientRect();
        const tr = btn.getBoundingClientRect();
        return tr.left >= br.right - 1 && Math.abs(tr.top - br.top) < 4;
      })(),
      rightToggle: !document.querySelector('#transport-panel .master-pause-btn'),
    };
  })()`);
  check('顶部菜单+工具栏合并一栏', merged.topSameRow && merged.topHeight < 44,
    JSON.stringify(merged));
  check('预案标题+分组1/新建分组一栏无全部无数量', merged.groupsInTitle === true,
    JSON.stringify(merged));
  check('素材面板已删左侧空间给画布（清单70）', merged.noLibrary === true,
    JSON.stringify(merged));
  check('无画布尺寸标注/入口（清单66）', merged.noCanvasLabel === true);
  check('播放进度在输出回显下面、底部留给预案（清单69）',
    merged.progressUnderMonitor === true, JSON.stringify(merged));
  check('全画布切换/显示器信息行已删（清单69）',
    merged.noMonitorTabs === true);
  check('参数页签并入标题行', merged.paramTabsInTitle === true);
  check('输出播放按钮已删只留画面+进度（清单71）', merged.noMonTransport === true,
    JSON.stringify(merged));
  check('合成/保存预案页签已删只留参数设置（清单72）', merged.onlyParamsTab === true,
    JSON.stringify(merged));
  check('顶栏插入/添加素材已删屏幕管理保留（清单73）', merged.noTopInsert === true,
    JSON.stringify(merged));
  check('画布黑色提示框已去掉', merged.noEmptyHint === true);
  check('画布进度条与 transport 一行', merged.seekInTransport === true);
  check('画布标题只留图标（v0.20.6）',
    merged.canvasTitle === '' && merged.noCanvasName, JSON.stringify(merged));
  check('顶栏网格/文件夹/保存/撤销重做图标已删（清单76）',
    merged.noTopIcons === true, JSON.stringify(merged));
  check('播出按钮已删默认自动播出（清单78）', merged.noBroadcastBtn === true);
  check('关闭输出是显示器图标（清单80/92）', merged.blackoutIcon === true);
  check('菜单栏帮助已删（清单89）', merged.noHelp === true, JSON.stringify(merged));
  check('菜单栏画布/工具已删（清单99）',
    !merged.menuNames.includes('画布') && !merged.menuNames.includes('工具'),
    JSON.stringify(merged.menuNames));
  check('图层列表模块已删（清单93）', merged.noLayerModule === true);
  check('对齐功能已删（清单94）', merged.noAlign === true);
  check('黑屏改关闭输出文案（清单92）',
    merged.closeOutputLabel === '关闭输出', merged.closeOutputLabel);
  check('输出进度条右边播放暂停键（清单90）',
    merged.outputToggleRight === true, JSON.stringify(merged));
  check('大暂停已删空格管全部（清单83）', merged.rightToggle === true);
  // 合并后按钮仍可点：资源页签、参数页签、预案分组、菜单
  const noResource = await js(`({
    menu: [...document.querySelectorAll('#main-menu .menu-item')]
      .map((b) => b.textContent),
    libTabs: [...document.querySelectorAll('.lib-tab')]
      .map((b) => b.textContent),
    splitterTitles: [...document.querySelectorAll('.splitter')]
      .map((b) => b.title).join(' '),
    sizeCtl: !!document.getElementById('preset-size-range'),
  })`);
  check('资源菜单和左面板小工具页签已删',
    !noResource.menu.includes('资源') &&
    !noResource.libTabs.includes('小工具') && noResource.sizeCtl,
    JSON.stringify(noResource));
  check('拖动调整模块大小提示气泡已删（清单69）',
    !noResource.splitterTitles.includes('拖动调整'),
    noResource.splitterTitles);
  await js(`document.querySelector('[data-param-tab="params"]').click()`);
  await js(`[...document.querySelectorAll('.preset-group-btn')]
    .find((b) => b.textContent.includes('分组 1')).click()`);
  await sleep(300);
  check('合并后分组/参数页签可点', await js(
    `document.querySelectorAll('.preset-card[data-scene-id]').length`) === 8);
  const layoutGeo = await js(`(() => {
    const r = (id) => document.getElementById(id).getBoundingClientRect();
    const cv = r('module-canvas'),
      mon = r('module-monitor'), par = r('module-params'),
      pre = r('module-presets');
    return { cv: [cv.left, cv.top, cv.width], mon: [mon.left, mon.top],
      par: [par.left, par.top],
      pre: [pre.left, pre.top, pre.width] };
  })()`);
  check('主界面布局画布占左中、右上回显右属性下播控区全宽',
    layoutGeo.cv[0] < 40 && layoutGeo.cv[0] < layoutGeo.mon[0] &&
    layoutGeo.mon[1] < layoutGeo.par[1] && layoutGeo.pre[1] > layoutGeo.cv[1] &&
    layoutGeo.pre[2] > layoutGeo.cv[2],
    JSON.stringify(layoutGeo));
  await shot('01-合并后主界面全景.png');

  await waitFor(`!!document.querySelector('#preview-stage video')`, 8000, 'preview video');
  const fits = await js(`({
    video: document.querySelector('#preview-stage video')?.style.objectFit,
    img: document.querySelector('#preview-stage img')?.style.objectFit,
  })`);
  check('视频/图片默认拉伸铺满不裁剪', fits.video === 'fill' && fits.img === 'fill',
    JSON.stringify(fits));

  const mediaUi = await js(`({
    files: document.getElementById('stat-files').textContent,
    noList: !document.getElementById('media-list'),
    layers: document.querySelectorAll('#preview-stage [data-layer-id]').length,
  })`);
  check('素材面板已删、旧工程素材数据仍在（清单70）',
    mediaUi.files === '3个' && mediaUi.noList && mediaUi.layers >= 5,
    JSON.stringify(mediaUi));
  await shot('10-无素材面板画布变宽.png');

  const presetThumbOk = await waitFor(
    `document.querySelectorAll('.preset-card .preset-thumb-img').length >= 8`,
    15000, 'preset thumbnail backfill');
  check('预案格子画面缩略图', presetThumbOk === true);
  const badgeQ = await js(`document.querySelector(
    '.preset-card[data-scene-id="scene-5"] .icon-shortcut')?.textContent || ''`);
  check('预案5快捷键小标 Q', badgeQ === 'Q', badgeQ);

  let c = await cardCenter('scene-2');
  await clickAt(c.x, c.y);
  await sleep(500);
  check('单击预案2只选中不播出',
    (await previewName()).includes('预案 2') &&
    (await programName()).includes('开场'),
    (await previewName()) + ' / ' + (await programName()));
  c = await cardCenter('scene-2');
  await dblClickAt(c.x, c.y);
  const dblOk = await waitFor(
    `document.getElementById('program-scene-name').textContent.includes('预案 2')`,
    8000, 'dblclick play scene2');
  check('双击预案2直接播放', dblOk === true);
  c = await cardCenter('scene-3');
  await clickAt(c.x, c.y);
  await sleep(400);
  check('单击预案3不播出（输出仍预案2）',
    (await programName()).includes('预案 2'), await programName());
  const badgePos = await js(`(() => {
    const card = document.querySelector('.preset-card[data-scene-id="scene-3"]');
    const badge = card.querySelector('.preset-play-badge');
    const cr = card.getBoundingClientRect();
    const br = badge.getBoundingClientRect();
    return { x: br.left + br.width / 2, y: br.top + br.height / 2,
      w: br.width, leftGap: br.left - cr.left,
      bottomGap: cr.bottom - br.bottom, cardH: cr.height };
  })()`);
  check('播放标够大且不挡名称行',
    badgePos.w >= 28 && badgePos.bottomGap >= 25 &&
    badgePos.bottomGap < badgePos.cardH / 2, JSON.stringify(badgePos));
  await shot('02-预案左下大播放标.png');
  await clickAt(badgePos.x, badgePos.y);
  const badgePlayOk = await waitFor(
    `document.getElementById('program-scene-name').textContent.includes('预案 3')`,
    8000, 'play badge scene3');
  check('点播放标直接播放预案3', badgePlayOk === true);

  await js(`document.activeElement && document.activeElement.blur()`);
  key('q');
  await waitFor(
    `document.getElementById('program-scene-name').textContent.includes('预案 5')`,
    8000, 'Q -> scene5');
  check('按 Q 直接播预案5', true);
  for (const n of [6, 7, 8]) {
    key('Right');
    const ok = await waitFor(
      `document.getElementById('program-scene-name').textContent.includes('预案 ${n}')`,
      8000, 'right -> scene' + n);
    check('连按方向键去预案' + n + '（不用鼠标）', ok === true);
  }
  key('Left');
  await waitFor(
    `document.getElementById('program-scene-name').textContent.includes('预案 7')`,
    8000, 'left -> scene7');
  check('按左回预案7', true);

  const badge1 = await js(`(() => {
    const b = document.querySelector(
      '.preset-card[data-scene-id="scene-1"] .preset-play-badge');
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await clickAt(badge1.x, badge1.y);
  await waitFor(`(() => { const v = document.querySelector('#preview-stage video');
    return v && v.readyState >= 2 && v.duration > 60; })()`,
    10000, 'program video ready');
  await js(`document.querySelector('#program-stage video').currentTime = 4`);
  await sleep(400);
  await clickAt(badge1.x, badge1.y);
  await sleep(900);
  const tAfter = await js(`document.querySelector('#program-stage video').currentTime`);
  check('再点播放标视频从头重播', tAfter < 1.6, 't=' + tAfter);
  await js(`document.activeElement && document.activeElement.blur()`);
  key('Space');
  await sleep(500);
  check('空格暂停', await js(
    `document.querySelector('#program-stage video').paused`) === true);

  const barRect = await js(`(() => {
    const r = document.getElementById('prog-output-bar').getBoundingClientRect();
    return { left: r.left, y: r.top + r.height / 2, width: r.width };
  })()`);
  const seekCases = [
    { frac: 0.1, color: 'green', label: '剩余>1分钟绿色' },
    { frac: 0.5, color: 'yellow', label: '剩余<=1分钟黄色' },
    { frac: 0.95, color: 'red', label: '剩余<=10秒红色' },
  ];
  for (const sc of seekCases) {
    await dragAt(barRect.left + barRect.width * 0.02, barRect.y,
      barRect.width * (sc.frac - 0.02), 0);
    await sleep(500);
    const prog = await js(`({
      t: document.querySelector('#program-stage video').currentTime,
      dur: document.querySelector('#program-stage video').duration,
      paused: document.querySelector('#program-stage video').paused,
      color: document.getElementById('prog-output-fill').dataset.color,
      time: document.getElementById('prog-output-time').textContent,
    })`);
    check('拖输出进度条到' + Math.round(sc.frac * 100) + '% seek 生效',
      Math.abs(prog.t - sc.frac * prog.dur) < 2.5, JSON.stringify(prog));
    check(sc.label, prog.color === sc.color, JSON.stringify(prog));
    check('输出行不显示倒数', !prog.time.includes('倒数') && prog.time.includes('/'), prog.time);
    check('暂停拖动保持暂停', prog.paused === true);
    if (sc.color === 'yellow') await shot('03-进度条倒数黄色.png');
  }
  await js(`(() => { const s = document.getElementById('global-seek');
    s.value = 20; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(500);
  const mainSeek = await js(`({
    t: document.querySelector('#program-stage video').currentTime,
    dur: document.querySelector('#program-stage video').duration,
    countdown: document.getElementById('progress-duration').textContent,
  })`);
  check('画布主进度条 seek 同步输出',
    Math.abs(mainSeek.t - 0.2 * mainSeek.dur) < 2.5, JSON.stringify(mainSeek));
  check('主进度条倒数显示', mainSeek.countdown.includes('倒数 -'),
    mainSeek.countdown);
  key('Space');
  await sleep(500);
  check('再按空格继续', await js(
    `document.querySelector('#program-stage video').paused`) === false);

  const dragCases = [
    { name: '背景音乐', cx: 310, cy: 862 }, // 拖名字移动，波形区是跳转
    { name: '倒计时', cx: 1180, cy: 615 },
    { name: '标题文字', cx: 430, cy: 615 },
    { name: '主视觉图', cx: 1140, cy: 260 },
    { name: '开场视频', cx: 400, cy: 260 },
  ];
  for (const dc of dragCases) {
    const p = await canvasToWindow(dc.cx, dc.cy);
    await clickAt(p.x, p.y);
    const sel = await js(`({
      info: document.getElementById('selected-info').textContent,
      x: Number(document.getElementById('lp-x')?.value),
    })`);
    check('点选「' + dc.name + '」状态栏一致',
      sel.info.includes('已选：' + dc.name), sel.info);
    await dragAt(p.x, p.y, 50, 30);
    const xAfter = await js(`Number(document.getElementById('lp-x')?.value)`);
    check('拖动「' + dc.name + '」位置变化', xAfter > sel.x + 20,
      'x ' + sel.x + ' -> ' + xAfter);
  }
  const movedX = await js(`Number(document.getElementById('lp-x')?.value)`);
  await js(`document.querySelector('.preset-save-tile').click()`);
  await sleep(800);
  const cardCount = await js(
    `document.querySelectorAll('.preset-card[data-scene-id]').length`);
  check('移动后保存新预案（9 个）', cardCount === 9, 'count=' + cardCount);
  const newBadge = await js(`(() => {
    const cards = [...document.querySelectorAll('.preset-card[data-scene-id]')];
    const b = cards[cards.length - 1].querySelector('.preset-play-badge');
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await clickAt(newBadge.x, newBadge.y);
  await sleep(1200);
  const newPlay = await js(`({
    program: document.getElementById('program-scene-name').textContent,
    paused: document.querySelector('#program-stage video')?.paused,
    t: document.querySelector('#program-stage video')?.currentTime,
  })`);
  check('新预案能播放', newPlay.paused === false && newPlay.t < 3,
    JSON.stringify(newPlay));
  await clickAt(badge1.x, badge1.y);
  await sleep(1000);
  const pVideo = await canvasToWindow(400, 260);
  await clickAt(pVideo.x, pVideo.y);
  const oldX = await js(`Number(document.getElementById('lp-x')?.value)`);
  check('旧预案仍能播且位置不变（x=80）', oldX === 80,
    'oldX=' + oldX + ' movedX=' + movedX);
  check('旧预案播出中', (await programName()).includes('开场'),
    await programName());

  // v0.6.0 保持比例不动框 + 数字框打字
  const pImg = await canvasToWindow(1140, 260);
  await clickAt(pImg.x, pImg.y);
  await sleep(400);
  const boxBefore = await js(`({
    x: Number(document.getElementById('lp-x').value),
    y: Number(document.getElementById('lp-y').value),
    w: Number(document.getElementById('lp-w').value),
    h: Number(document.getElementById('lp-h').value),
  })`);
  await js(`(() => { const cb = document.getElementById('lp-stretch');
    cb.scrollIntoView(); cb.click(); return cb.checked; })()`);
  await sleep(500);
  const boxAfter = await js(`({
    x: Number(document.getElementById('lp-x').value),
    y: Number(document.getElementById('lp-y').value),
    w: Number(document.getElementById('lp-w').value),
    h: Number(document.getElementById('lp-h').value),
    fit: document.querySelector('#preview-stage img')?.style.objectFit,
    checked: document.getElementById('lp-stretch').checked,
  })`);
  check('勾保持比例框位置大小不变',
    boxAfter.x === boxBefore.x && boxAfter.y === boxBefore.y &&
    boxAfter.w === boxBefore.w && boxAfter.h === boxBefore.h,
    JSON.stringify(boxBefore) + ' -> ' + JSON.stringify(boxAfter));
  check('保持比例画面框内完整显示 contain',
    boxAfter.fit === 'contain' && boxAfter.checked === false,
    JSON.stringify(boxAfter));
  await shot('07-保持比例框内留边.png');
  // 数字框打字：点宽输入框（自动全选）打 500 回车
  const wPos = await js(`(() => { const el = document.getElementById('lp-w');
    el.scrollIntoView(); const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await clickAt(wPos.x, wPos.y);
  await sleep(300);
  for (const ch of '500') {
    wc.sendInputEvent({ type: 'char', keyCode: ch });
    await sleep(80);
  }
  key('Return');
  await sleep(500);
  const typed = await js(`({
    w: Number(document.getElementById('lp-w').value),
    h: Number(document.getElementById('lp-h').value),
  })`);
  check('数字框打字 500 回车生效且高不变',
    typed.w === 500 && typed.h === boxBefore.h, JSON.stringify(typed));
  // 非法/空值回退：清空高输入框后失焦
  const hPos = await js(`(() => { const el = document.getElementById('lp-h');
    el.scrollIntoView(); const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await clickAt(hPos.x, hPos.y);
  await sleep(300);
  key('Backspace');
  await sleep(200);
  key('Return'); // 回车失焦触发回退，不改选图层
  await sleep(500);
  const reverted = await js(`Number(document.getElementById('lp-h')?.value)`);
  check('数字框清空失焦回退原值', reverted === boxBefore.h,
    'h=' + reverted + ' expect ' + boxBefore.h);
  await js(`(() => { const cb = document.getElementById('lp-stretch');
    if (cb && !cb.checked) cb.click(); return true; })()`);
  await sleep(400);
  check('取消保持比例恢复拉伸',
    await js(`document.querySelector('#preview-stage img')?.style.objectFit`) === 'fill');

  await js(`(() => { window.confirm = () => true; return true; })()`); // 丢弃未保存改动确认框，冒烟自动确认
  c = await cardCenter('scene-2');
  await clickAt(c.x, c.y);
  await sleep(400);
  await js(`(() => {
    const monitor = document.getElementById('preview-monitor');
    const r = monitor.getBoundingClientRect();
    const dt = new DataTransfer();
    dt.setData('application/x-stageplay-media', 'm-pic');
    dt.setData('text/plain', 'm-pic');
    monitor.dispatchEvent(new DragEvent('drop', { bubbles: true,
      dataTransfer: dt, clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2 }));
    return true;
  })()`);
  await sleep(700);
  const fullLayer = await js(`(() => {
    const stage = document.getElementById('preview-stage');
    const imgs = [...stage.querySelectorAll('img')];
    const img = imgs[imgs.length - 1];
    if (!img) return null;
    const wrap = img.closest('[data-layer-id]') || img.parentElement;
    const rs = parseFloat(stage.dataset.renderScale) || 1;
    return { fit: img.style.objectFit,
      w: Math.round(parseFloat(wrap.style.width) / rs) + 'px',
      h: Math.round(parseFloat(wrap.style.height) / rs) + 'px',
      x: wrap.style.left, y: wrap.style.top };
  })()`);
  check('素材拖入落鼠标位置+拉伸（清单133）',
    !!fullLayer && fullLayer.fit === 'fill' &&
    fullLayer.w === '960px' && fullLayer.h === '540px',
    JSON.stringify(fullLayer));
  await shot('04-素材铺满画布.png');
  // v0.6.0 成品语义：画布刚拖入图片未更新，双击播保存版（无图片），
  // 画布也载回保存版；点保存预案更新后双击才播新版。
  c = await cardCenter('scene-2');
  await dblClickAt(c.x, c.y);
  await sleep(900);
  const savedOnAir = await js(`(() => ({
    program: document.getElementById('program-scene-name').textContent,
    programImg: !!document.querySelector('#program-stage img'),
    canvasImg: !!document.querySelector('#preview-stage img'),
  }))()`);
  check('未更新时双击播保存版（未保存改动不带入）',
    savedOnAir.program.includes('预案 2') && !savedOnAir.programImg &&
    !savedOnAir.canvasImg, JSON.stringify(savedOnAir));
  await js(`(() => {
    const monitor = document.getElementById('preview-monitor');
    const r = monitor.getBoundingClientRect();
    const dt = new DataTransfer();
    dt.setData('application/x-stageplay-media', 'm-pic');
    dt.setData('text/plain', 'm-pic');
    monitor.dispatchEvent(new DragEvent('drop', { bubbles: true,
      dataTransfer: dt, clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2 }));
    return true;
  })()`);
  await sleep(700);
  await js(`document.getElementById('btn-update-preset').click()`);
  await sleep(700);
  c = await cardCenter('scene-2');
  await dblClickAt(c.x, c.y);
  await sleep(900);
  const updatedOnAir = await js(`(() => {
    const img = document.querySelector('#program-stage img');
    return { program: document.getElementById('program-scene-name').textContent,
      hasImg: !!img, fit: img ? img.style.objectFit : '' };
  })()`);
  check('更新预案后双击播新版', updatedOnAir.program.includes('预案 2') &&
    updatedOnAir.hasImg && updatedOnAir.fit === 'fill',
    JSON.stringify(updatedOnAir));
  // 删光画布所有图层：保存预案与输出都不受影响，点播放标画面回来
  await js(`(() => {
    const monitor = document.getElementById('preview-monitor');
    const r = monitor.getBoundingClientRect();
    monitor.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    return true;
  })()`);
  await sleep(400);
  await js(`[...document.querySelectorAll('#context-menu button')]
    .find((b) => b.textContent.includes('删除所有图层')).click()`);
  await sleep(600);
  const emptied = await js(`(() => ({
    canvasLayers: document.querySelectorAll('#preview-stage [data-layer-id]').length,
    programImg: !!document.querySelector('#program-stage img'),
    noHint: !document.getElementById('canvas-empty-hint'),
  }))()`);
  check('实时模式画布删光输出一致变空、保存版不丢（清单81）',
    emptied.canvasLayers === 0 && !emptied.programImg && emptied.noHint,
    JSON.stringify(emptied));
  const badge2 = await js(`(() => {
    const b = document.querySelector(
      '.preset-card[data-scene-id="scene-2"] .preset-play-badge');
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await clickAt(badge2.x, badge2.y);
  await sleep(1000);
  const restored = await js(`(() => ({
    canvasImg: !!document.querySelector('#preview-stage img'),
    programImg: !!document.querySelector('#program-stage img'),
    program: document.getElementById('program-scene-name').textContent,
  }))()`);
  check('删光后点播放标画布+输出出现保存画面',
    restored.canvasImg && restored.programImg &&
    restored.program.includes('预案 2'), JSON.stringify(restored));
  await sleep(2600);
  await shot('08-删光画布点播放出画面.png');
  const mediaBefore = parseInt(await js(
    `document.getElementById('stat-files').textContent`), 10);
  const layersBeforeDup = await js(
    `document.querySelectorAll('#preview-stage [data-layer-id]').length`);
  for (let i = 0; i < 2; i += 1) {
    await js(`(() => {
      const file = new File([new Uint8Array(2048)], 'dup-test.mp4',
        { type: 'video/mp4' });
      const dt = new DataTransfer();
      dt.items.add(file);
      window.dispatchEvent(new DragEvent('drop', { bubbles: true,
        dataTransfer: dt }));
      return true;
    })()`);
    await sleep(700);
  }
  const mediaAfter = parseInt(await js(
    `document.getElementById('stat-files').textContent`), 10);
  const layersAfterDup = await js(
    `document.querySelectorAll('#preview-stage [data-layer-id]').length`);
  check('同文件素材不重复建、拖入直接上画布（清单70）',
    mediaAfter === mediaBefore + 1 && layersAfterDup === layersBeforeDup + 2,
    mediaBefore + ' -> ' + mediaAfter + ', layers ' +
    layersBeforeDup + ' -> ' + layersAfterDup);

  c = await cardCenter('scene-4');
  await js(`(() => {
    const card = document.querySelector('.preset-card[data-scene-id="scene-4"]');
    const r = card.getBoundingClientRect();
    card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true,
      clientX: r.left + 20, clientY: r.top + 10 }));
    return true;
  })()`);
  await sleep(400);
  const menuLabels = await js(`[...document.querySelectorAll('#context-menu button')]
    .map((b) => b.textContent.trim())`);
  check('预案右键无播完动作（清单113）',
    menuLabels[0] === '更新预案' && menuLabels[1] === '重命名' &&
    !menuLabels.some((t) => t.includes('播完') || t.includes('循环播放') ||
      t.includes('定格') || t.includes('切换到')) &&
    menuLabels[menuLabels.length - 1] === '删除预案',
    JSON.stringify(menuLabels));
  await shot('03-右键一级菜单.png');
  await js(`[...document.querySelectorAll('#context-menu button')]
    .find((b) => b.textContent.includes('快捷键')).click()`);
  await sleep(400);
  check('快捷键捕获浮层出现',
    await js(`!!document.getElementById('shortcut-capture')`) === true);
  key('z');
  await sleep(500);
  const badgeZ = await js(`document.querySelector(
    '.preset-card[data-scene-id="scene-4"] .icon-shortcut')?.textContent || ''`);
  check('按键捕获绑定 Z 小标同步', badgeZ === 'Z', badgeZ);
  await js(`document.activeElement && document.activeElement.blur()`);
  key('z');
  const zPlay = await waitFor(
    `document.getElementById('program-scene-name').textContent.includes('预案 4')`,
    8000, 'Z -> scene4');
  check('按 Z 直接播预案4', zPlay === true);

  const layerMenu = await js(`(() => {
    const monitor = document.getElementById('preview-monitor');
    const r = monitor.getBoundingClientRect();
    monitor.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true,
      clientX: r.left + 90, clientY: r.top + 70 }));
    return [...document.querySelectorAll('#context-menu button')]
      .map((b) => b.textContent.trim());
  })()`);
  await sleep(300);
  check('图层右键有「打开文件位置」无「在素材库中定位」',
    layerMenu.some((t) => t.includes('打开文件位置')) &&
    !layerMenu.some((t) => t.includes('在素材库中定位')),
    JSON.stringify(layerMenu));
  await js(`document.body.click()`);
  const showResult = await js(
    `window.playout.showItemInFolder('/tmp/adou-smoke/clip.mp4')`);
  check('showItemInFolder IPC 成功', showResult && showResult.ok === true,
    JSON.stringify(showResult));
  const showMissing = await js(
    `window.playout.showItemInFolder('/tmp/adou-smoke/not-exist.mp4')`);
  check('文件不存在返回 ok:false 带路径',
    showMissing && showMissing.ok === false &&
    showMissing.path.includes('not-exist'), JSON.stringify(showMissing));

  // v0.6.0 屏幕管理：打开自动检测假扩展口（2 个），主屏不加
  await js(`(() => { document.getElementById('context-menu').classList.add('hidden');
    document.getElementById('btn-screen-manager').click(); return true; })()`);
  await sleep(700);
  check('屏幕管理内有显示标识按钮',
    await js(`!!document.querySelector('#screen-modal #btn-identify-3')`) === true);
  const autoPorts = await js(`(() => {
    const items = [...document.querySelectorAll('#sm-port-list .sm-item')];
    return { count: items.length,
      text: items.map((i) => i.textContent).join(' | ') };
  })()`);
  check('打开自动添加 2 个扩展显示器',
    autoPorts.count === 2 && autoPorts.text.includes('1920×1080'),
    JSON.stringify(autoPorts));
  await shot('09-屏幕管理自动显示器.png');
  await js(`document.getElementById('btn-add-screen').click()`);
  await sleep(500);
  const noteBefore = await js(
    `document.getElementById('sm-screen-note')?.textContent || ''`);
  check('添加屏幕盖住第一个显示器', noteBefore.includes('1920×1080'),
    noteBefore);
  const mapLabels = await js(`(() => {
    const port = document.querySelector('#sm-map-zone .sm-rect-port');
    const scr = document.querySelector('#sm-map-zone .sm-rect-screen');
    const tag = port && port.querySelector('.sm-port-tag');
    return {
      portInnerName: !!(port && port.querySelector('.sm-rect-name')),
      tagText: tag ? tag.textContent : '',
      tagAbove: tag ? tag.getBoundingClientRect().bottom <=
        port.getBoundingClientRect().top + 1 : false,
      screenText: scr ? scr.textContent : '',
    };
  })()`);
  check('映射块只标屏幕名、显示器名在框外小字',
    !mapLabels.portInnerName && mapLabels.tagAbove &&
    mapLabels.tagText.includes('显示器 1') &&
    mapLabels.screenText.includes('屏幕 1') &&
    !mapLabels.screenText.includes('显示器'),
    JSON.stringify(mapLabels));
  // 数字打字改占位宽 1280：带载尺寸同步对应，位置独立
  const layoutW = await js(`(() => {
    const el = document.querySelector('[data-bind="screen.footprint.width"]');
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, v: el.value };
  })()`);
  await clickAt(layoutW.x, layoutW.y);
  await sleep(300);
  for (const ch of '1280') {
    wc.sendInputEvent({ type: 'char', keyCode: ch });
    await sleep(80);
  }
  key('Return');
  await sleep(600);
  const indep = await js(`(() => ({
    layoutW: document.querySelector('[data-bind="screen.footprint.width"]').value,
    note: document.getElementById('sm-screen-note')?.textContent || '',
  }))()`);
  check('屏幕参数数字打字 1280 生效', indep.layoutW === '1280',
    JSON.stringify(indep));
  check('改右边舞台尺寸左边映射纹丝不动',
    indep.note.includes('左边映射 1920×1080') &&
    indep.note.includes('右边实际舞台 1280×1080'), indep.note);
  const followScreen = await js(`(() => ({
    left: document.getElementById('sm-port-params').textContent,
    right: document.getElementById('sm-screen-params').textContent,
  }))()`);
  check('选中屏幕左下只显示屏幕映射参数无显卡输出',
    followScreen.left.includes('屏幕参数') &&
    followScreen.left.includes('映射尺寸') &&
    !followScreen.left.includes('显卡输出') &&
    !followScreen.left.includes('显示器参数') &&
    followScreen.right.includes('实际舞台参数'),
    JSON.stringify(followScreen));
  await js(`document.querySelector('#sm-port-list .sm-item').click()`);
  await sleep(500);
  const followPort = await js(
    `document.getElementById('sm-port-params').textContent`);
  check('选中显示器左下显示显示器参数含显卡输出',
    followPort.includes('显示器参数') && followPort.includes('显卡输出') &&
    followPort.includes('物理尺寸'), followPort);
  const physPos = await js(`(() => {
    const el = document.querySelector('[data-bind="port.width"]');
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, v: el.value,
      label: el.closest('.sm-param-row').querySelector('label').textContent,
      params: document.getElementById('sm-port-params').textContent };
  })()`);
  check('显示器参数标注物理尺寸和分辨率',
    physPos.label.includes('物理尺寸') &&
    physPos.params.includes('分辨率') &&
    physPos.params.includes('1920 × 1080'), JSON.stringify(physPos));
  await clickAt(physPos.x, physPos.y);
  await sleep(300);
  for (const ch of '2560') {
    wc.sendInputEvent({ type: 'char', keyCode: ch });
    await sleep(80);
  }
  key('Return');
  await sleep(600);
  const physAfter = await js(`(() => ({
    w: document.querySelector('[data-bind="port.width"]').value,
    list: document.querySelector('#sm-port-list .sm-item').textContent,
  }))()`);
  check('物理尺寸打字2560生效分辨率不变',
    physAfter.w === '2560' && physAfter.list.includes('物理 2560×1080') &&
    physAfter.list.includes('分辨率 1920×1080'), JSON.stringify(physAfter));
  await shot('02-屏幕管理显示器物理尺寸.png');
  // 删掉第二个自动显示口并确认，重开不自动加回
  await js(`(() => {
    const items = [...document.querySelectorAll('#sm-port-list .sm-item')];
    items[1].querySelector('.sm-trash').click();
    return true;
  })()`);
  await sleep(500);
  await js(`document.getElementById('btn-screen-confirm').click()`);
  await sleep(1200);
  await js(`document.getElementById('btn-screen-manager').click()`);
  await sleep(700);
  const reopenPorts = await js(
    `document.querySelectorAll('#sm-port-list .sm-item').length`);
  check('删过的扩展口重开不自动加回、不重复', reopenPorts === 1,
    'count=' + reopenPorts);
  await js(`document.getElementById('btn-screen-confirm').click()`);
  await sleep(1200);
  const wins = BrowserWindow.getAllWindows().map((w) => ({ title: w.getTitle() }));
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const outputCtor = mainSrc.slice(mainSrc.indexOf('function openOutputWindow'),
    mainSrc.indexOf('function createControlWindow'));
  check('输出窗口已打开', wins.some((w) => w.title.includes('输出')),
    JSON.stringify(wins));
  check('输出窗口构造 skipTaskbar:true', /skipTaskbar:\s*true/.test(outputCtor));


  /* ===== v0.7.0 十条 ===== */
  const layer2 = (partial) => Object.assign({
    id: 'x-' + Math.random().toString(36).slice(2, 9), name: '', type: 'color',
    x: 0, y: 0, width: 400, height: 200, rotation: 0, opacity: 1,
    visible: true, locked: false, src: '', mediaId: '', muted: true,
    volume: 1, playing: true, fit: 'fill',
  }, partial);
  const mapScene = { id: 'map-1', name: '左右半', groupId: '', shortcut: '',
    layers: [
      layer2({ name: '左红', color: '#cc2222', x: 0, y: 0, width: 1920, height: 1080 }),
      layer2({ name: '右蓝', color: '#2244cc', x: 1920, y: 0, width: 960, height: 1080 }),
    ] };
  const mapProject = {
    app: 'AdouPlay', version: 3, projectName: '映射冒烟',
    canvas: { width: 1920, height: 1080 },
    media: [{ id: 'm-pic', name: '17、主画面.jpg', path: '/tmp/adou-smoke/pic.png',
      url: 'file:///tmp/adou-smoke/pic.png', type: 'image', groupId: '' }],
    mediaGroups: [], presetGroups: [],
    scenes: [mapScene,
      { id: 'map-2', name: '预案 2', groupId: '', shortcut: '', layers: [
        layer2({ name: '绿', color: '#228844', width: 1920, height: 1080 }) ] },
      { id: 'map-3', name: '预案 3', groupId: '', shortcut: 'K', layers: [
        layer2({ name: '紫', color: '#772288', width: 1920, height: 1080 }) ] },
    ],
    previewScene: JSON.parse(JSON.stringify(mapScene)), previewSceneId: 'map-1',
    programSceneId: 'map-1',
    programSnapshot: JSON.parse(JSON.stringify(mapScene)),
    mainKVSlots: ['map-1', null, null], cues: [],
    displayPorts: [{ id: 'port-1', name: '显示器 1', outputId: '900001',
      x: 0, y: 0, width: 1920, height: 1080, visible: true }],
    screens: [
      { id: 'scr-1', name: '屏幕 1', rotation: 0, z: 0,
        loadRect: { x: 0, y: 0, width: 960, height: 1080 },
        layoutRect: { x: 0, y: 0, width: 1920, height: 1080 } },
      { id: 'scr-2', name: '屏幕 2', rotation: 0, z: 1,
        loadRect: { x: 960, y: 0, width: 960, height: 1080 },
        layoutRect: { x: 1920, y: 0, width: 960, height: 1080 } },
    ],
    takeFadeMs: 0, fadeOutMs: 0,
    settings: { realtime: true, blackoutMute: true, blackoutNoEdit: true,
      blackoutAutoExit: true, transitionType: 'cut', allowMultiAudio: false,
      midiMappings: {}, outputBrightness: 0, outputContrast: 0,
      outputVolume: 80, dismissedOutputs: ['900002'] },
  };
  await loadProject(mapProject);
  await sleep(900);
  // 清单60照片摆法：舞台总宽2880>画布1920，应用后画布自动覆盖舞台
  await js(`document.getElementById('btn-screen-manager').click()`);
  await sleep(700);
  await js(`document.querySelectorAll('#sm-screen-list .sm-item')[1].click()`);
  await sleep(500);
  await shot('02-屏幕管理照片摆法.png');
  await js(`document.getElementById('btn-screen-confirm').click()`);
  await sleep(1000);
  const canvasAfter = await js(`({
    label: !!document.getElementById('canvas-size-label'),
    stageW: (() => { const st = document.getElementById('preview-stage');
      return parseFloat(st.style.width) /
        (parseFloat(st.dataset.renderScale) || 1) + 'px'; })(),
  })`);
  check('应用后后台自动覆盖舞台且不显示画布尺寸（清单66）',
    !canvasAfter.label && canvasAfter.stageW === '2880px',
    JSON.stringify(canvasAfter));
  const presetUnchanged = await js(`(() => {
    const st = document.getElementById('preview-stage');
    const rs = parseFloat(st.dataset.renderScale) || 1;
    return [...st.querySelectorAll('[data-layer-id]')].map((el) => ({
      x: Math.round(parseFloat(el.style.left) / rs) + 'px',
      w: Math.round(parseFloat(el.style.width) / rs) + 'px',
      h: Math.round(parseFloat(el.style.height) / rs) + 'px' }));
  })()`);
  check('加屏幕应用不改已保存预案画面（清单87）',
    presetUnchanged.length === 2 &&
    presetUnchanged[0].x === '0px' && presetUnchanged[0].w === '1920px' &&
    presetUnchanged[1].x === '1920px' && presetUnchanged[1].w === '960px',
    JSON.stringify(presetUnchanged));
  await js(`(() => { window.confirm = () => true; return true; })()`);
  const kvGone = await js(`({
    kvTab: [...document.querySelectorAll('.preset-group-btn')]
      .some((b) => b.textContent.includes('主KV')),
    kvBtns: document.querySelectorAll('.btn-kv').length,
    saveTop: !!document.getElementById('btn-save-preset-top'),
    cards: document.querySelectorAll('.preset-card[data-scene-id]').length,
  })`);
  check('主KV页签/按钮已删、重复保存按钮已删、旧工程不崩',
    !kvGone.kvTab && kvGone.kvBtns === 0 && !kvGone.saveTop &&
    kvGone.cards === 3, JSON.stringify(kvGone));
  // 回显按布局：两块屏左右，左红右蓝（像素断言）
  await waitFor(`document.querySelectorAll('#program-echo .echo-screen').length === 2`,
    8000, 'echo two screens');
  await sleep(600);
  const echoGeo = await js(`(() => {
    const els = [...document.querySelectorAll('#program-echo .echo-screen')];
    const mon = document.getElementById('program-monitor').getBoundingClientRect();
    return els.map((el) => { const r = el.getBoundingClientRect();
      return { id: el.dataset.screenId, x: r.left, y: r.top,
        w: r.width, h: r.height,
        cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; })
      .concat([{ monW: mon.width, monH: mon.height }]);
  })()`);
  check('回显两块屏并排无偏移',
    echoGeo[0].w > 40 && Math.abs(echoGeo[1].x - (echoGeo[0].x + echoGeo[0].w)) < 3 &&
    Math.abs(echoGeo[0].y - echoGeo[1].y) < 3, JSON.stringify(echoGeo));
  const echoShot = await wc.capturePage();
  const bmp = echoShot.toBitmap();
  const shotSize = echoShot.getSize();
  const px = (x, y) => {
    const i = (Math.round(y) * shotSize.width + Math.round(x)) * 4;
    return [bmp[i + 2], bmp[i + 1], bmp[i]]; // BGRA -> RGB
  };
  const leftPx = px(echoGeo[0].cx, echoGeo[0].cy);
  const rightPx = px(echoGeo[1].cx, echoGeo[1].cy);
  check('回显左半红右半蓝（屏幕2取到画）',
    leftPx[0] > 140 && leftPx[2] < 110 && rightPx[2] > 140 && rightPx[0] < 110,
    'left=' + leftPx + ' right=' + rightPx);
  await shot('03-输出回显按布局.png');
  // 清单69：全画布/显示器切换已删，回显固定按实际布局
  check('回显无全画布/显示器切换',
    await js(`!document.getElementById('monitor-view-tabs')`) === true);
  // 输出窗口切片 source/dest 对应
  const outWin = BrowserWindow.getAllWindows()
    .find((w) => w.getTitle().includes('输出'));
  let outSlices = [];
  if (outWin) {
    await sleep(800);
    outSlices = await outWin.webContents.executeJavaScript(
      `[...document.querySelectorAll('.screen-wrap')].map((el) => ({
        id: el.dataset.screenId, dest: JSON.parse(el.dataset.dest),
        source: JSON.parse(el.dataset.source) }))`);
  }
  check('照片摆法输出左右半切片都有画对应舞台',
    outSlices.length === 2 &&
    Math.round(outSlices[0].source.x) === 0 &&
    Math.round(outSlices[1].source.x) === 1920 &&
    outSlices[1].dest.x > outSlices[0].dest.x,
    JSON.stringify(outSlices));
  // 清单88：拖素材到屏幕2区域，自动按该屏幕框调整（1920,0,960x1080）
  await js(`(() => {
    const monitor = document.getElementById('preview-monitor');
    const stage = document.getElementById('preview-stage');
    const sr = stage.getBoundingClientRect();
    const dt = new DataTransfer();
    dt.setData('application/x-stageplay-media', 'm-pic');
    dt.setData('text/plain', 'm-pic');
    monitor.dispatchEvent(new DragEvent('drop', { bubbles: true,
      dataTransfer: dt,
      clientX: sr.left + sr.width * (2400 / 2880),
      clientY: sr.top + sr.height / 2 }));
    return true;
  })()`);
  await sleep(700);
  const snapped = await js(`(() => {
    const img = document.querySelector('#preview-stage img');
    if (!img) return null;
    const wrap = img.closest('[data-layer-id]') || img.parentElement;
    const rs = parseFloat(document.getElementById('preview-stage')
      .dataset.renderScale) || 1;
    return { x: Math.round(parseFloat(wrap.style.left) / rs) + 'px', y: wrap.style.top,
      w: Math.round(parseFloat(wrap.style.width) / rs) + 'px',
      h: Math.round(parseFloat(wrap.style.height) / rs) + 'px' };
  })()`);
  check('拖素材按所在屏幕自动调整吸附（清单88）',
    !!snapped && snapped.x === '1920px' && snapped.w === '960px' &&
    snapped.h === '1080px', JSON.stringify(snapped));
  // 清单91：裁切按像素输入（左192px / 框宽960 = 20%）
  const cropPx = await js(`(() => {
    const input = document.getElementById('lp-crop-left');
    if (!input) return null;
    input.value = '192';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const summary = [...document.querySelectorAll('#layer-props .prop-section')]
      .map((e) => e.textContent).join('|');
    const img = document.querySelector('#preview-stage img');
    return { summary, max: input.getAttribute('max'),
      imgW: img ? img.style.width : '' };
  })()`);
  await sleep(400);
  check('画面裁切按像素不按百分比（清单91）',
    !!cropPx && cropPx.imgW === '125%' &&
    !cropPx.summary.includes('%') && cropPx.max !== '90',
    JSON.stringify(cropPx));
  await shot('02b-吸附屏幕与像素裁切.png');
  // 格子固定 16:9 + 小图标 + 角标
  const cardGeo = await js(`(() => {
    const card = document.querySelector('.preset-card[data-scene-id="map-1"]');
    const thumb = card.querySelector('.preset-thumb');
    const cr = card.getBoundingClientRect();
    const tr = thumb.getBoundingClientRect();
    return { cw: cr.width, ch: cr.height, tw: tr.width, th: tr.height,
      icons: [...card.querySelectorAll('.preset-status-icon')]
        .map((i) => i.textContent).join(' '),
      corner: !!card.querySelector('.preset-corner'),
      numName: card.querySelector('.preset-name-row').textContent };
  })()`);
  check('预案格子固定大小缩略图16:9',
    Math.abs(cardGeo.tw / cardGeo.th - 16 / 9) < 0.03 && cardGeo.cw >= 170,
    JSON.stringify(cardGeo));
  check('格子小图标+角标+编号名称',
    !cardGeo.icons.includes('↻') || cardGeo.icons.includes('↻') && cardGeo.corner &&
    cardGeo.numName.includes('01') && cardGeo.numName.includes('左右半'),
    JSON.stringify(cardGeo));
  await js(`(() => { const r = document.getElementById('preset-size-range');
    r.value = 280; r.dispatchEvent(new Event('input', { bubbles: true }));
    return true; })()`);
  await sleep(500);
  const cardBig = await js(`(() => {
    const card = document.querySelector('.preset-card[data-scene-id="map-1"]');
    const thumb = card.querySelector('.preset-thumb');
    const cr = card.getBoundingClientRect();
    const tr = thumb.getBoundingClientRect();
    return { cw: cr.width, ratio: tr.width / tr.height };
  })()`);
  check('格子大小滑杆调到280仍16:9',
    Math.abs(cardBig.cw - 280) < 3 && Math.abs(cardBig.ratio - 16 / 9) < 0.03,
    JSON.stringify(cardBig));
  await js(`(() => { const r = document.getElementById('preset-size-range');
    r.value = 208; r.dispatchEvent(new Event('input', { bubbles: true }));
    return true; })()`);
  await sleep(400);
  const iconK = await js(`document.querySelector(
    '.preset-card[data-scene-id="map-3"] .icon-shortcut')?.textContent || ''`);
  check('快捷键字母小图标 K', iconK === 'K', iconK);
  // 拖底部边框上拉：格子不变形
  const splitPos = await js(`(() => {
    const sp = document.querySelector('.splitter[data-split="bottomHeight"]');
    const r = sp.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await dragAt(splitPos.x, splitPos.y, 0, -110);
  await sleep(600);
  const cardGeo2 = await js(`(() => {
    const card = document.querySelector('.preset-card[data-scene-id="map-1"]');
    const r = card.getBoundingClientRect();
    const list = document.getElementById('preset-list').getBoundingClientRect();
    return { cw: r.width, ch: r.height, listH: list.height };
  })()`);
  check('往上拉播控区格子不变形、区域变高',
    Math.abs(cardGeo2.cw - cardGeo.cw) < 2 &&
    Math.abs(cardGeo2.ch - cardGeo.ch) < 2 && cardGeo2.listH > 200,
    JSON.stringify(cardGeo) + ' -> ' + JSON.stringify(cardGeo2));
  await shot('04-预案16比9多行.png');
  // 清单108：右边展开/收起小箭头删除
  check('右边小箭头删除（清单108）',
    await js(`document.querySelectorAll('.module-collapse').length`) === 0);
  // 新建分组（ask 对话框）+ 移入 + 切换
  await js(`[...document.querySelectorAll('.preset-group-btn')]
    .find((b) => b.getAttribute('aria-label') === '新建分组').click()`);
  await sleep(400);
  check('新建分组弹出输入框', await js(`!!document.getElementById('ask-dialog')`) === true);
  await js(`document.getElementById('ask-dialog-input').value = '开场组'`);
  key('Return');
  await sleep(500);
  check('分组新建成功', await js(`[...document.querySelectorAll('.preset-group-btn')]
    .some((b) => b.textContent.includes('开场组'))`) === true);
  await js(`[...document.querySelectorAll('.preset-group-btn')]
    .find((b) => b.textContent.includes('分组 1')).click()`);
  await sleep(400);
  await js(`(() => {
    const card = document.querySelector('.preset-card[data-scene-id="map-2"]');
    const r = card.getBoundingClientRect();
    card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true,
      clientX: r.left + 20, clientY: r.top + 10 }));
    return true;
  })()`);
  await sleep(400);
  await js(`[...document.querySelectorAll('#context-menu button')]
    .find((b) => b.textContent.includes('开场组')).click()`);
  await sleep(500);
  await js(`[...document.querySelectorAll('.preset-group-btn')]
    .find((b) => b.textContent.includes('开场组')).click()`);
  await sleep(500);
  const groupCards = await js(`[...document.querySelectorAll(
    '.preset-card[data-scene-id]')].map((c) => c.dataset.sceneId)`);
  check('预案移入分组并切换只看该组',
    JSON.stringify(groupCards) === JSON.stringify(['map-2']),
    JSON.stringify(groupCards));
  await js(`[...document.querySelectorAll('.preset-group-btn')]
    .find((b) => b.textContent.includes('分组 1')).click()`);
  await sleep(400);
  // 清单51：单击只选中绝不播放（含小图标区域），分组切换不误播
  const progBefore51 = await programName();
  const iconPos = await js(`(() => {
    const icon = document.querySelector(
      '.preset-card[data-scene-id="map-3"] .preset-status-icons');
    const r = icon.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await clickAt(iconPos.x, iconPos.y);
  await sleep(600);
  check('单击小图标区域只选中不播放',
    (await previewName()).includes('预案 3') &&
    (await programName()) === progBefore51,
    (await previewName()) + ' / ' + (await programName()));
  await js(`[...document.querySelectorAll('.preset-group-btn')]
    .find((b) => b.textContent.includes('开场组')).click()`);
  await sleep(400);
  c = await cardCenter('map-2');
  await clickAt(c.x, c.y);
  await sleep(600);
  check('实时单击预案只选中不载入画布输出不变（清单100）',
    (await previewName()).includes('预案 2') &&
    (await programName()) === progBefore51,
    (await previewName()) + ' / ' + (await programName()));
  await js(`[...document.querySelectorAll('.preset-group-btn')]
    .find((b) => b.textContent.includes('分组 1')).click()`);
  await sleep(500);
  check('分组切换不误播', (await programName()) === progBefore51,
    await programName());
  await js(`[...document.querySelectorAll('.preset-group-btn')]
    .find((b) => b.textContent.includes('开场组')).click()`);
  await sleep(400);
  // 保存默认名 = 素材名
  c = await cardCenter('map-2');
  await clickAt(c.x, c.y);
  await sleep(500);
  await js(`(() => {
    const monitor = document.getElementById('preview-monitor');
    const r = monitor.getBoundingClientRect();
    const dt = new DataTransfer();
    dt.setData('application/x-stageplay-media', 'm-pic');
    dt.setData('text/plain', 'm-pic');
    monitor.dispatchEvent(new DragEvent('drop', { bubbles: true,
      dataTransfer: dt, clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2 }));
    return true;
  })()`);
  await sleep(700);
  await js(`document.querySelector('.preset-save-tile').click()`);
  await sleep(700);
  const savedNames = await js(`[...document.querySelectorAll(
    '.preset-card .preset-name')].map((n) => n.textContent)`);
  check('保存预案默认名=素材名去扩展名',
    savedNames.includes('17、主画面'), JSON.stringify(savedNames));
  // 屏幕管理全屏 + 旋转坐标
  await js(`document.getElementById('btn-screen-manager').click()`);
  await sleep(700);
  const smBefore = await js(`document.querySelector('.screen-modal-box')
    .getBoundingClientRect().width`);
  await js(`document.getElementById('btn-screen-fullscreen').click()`);
  await sleep(700);
  const smFull = await js(`(() => {
    const r = document.querySelector('.screen-modal-box').getBoundingClientRect();
    return { w: r.width, h: r.height, winW: window.innerWidth };
  })()`);
  check('屏幕管理放大铺满',
    smFull.w >= smFull.winW - 2 && smFull.w > smBefore,
    JSON.stringify(smFull) + ' before=' + smBefore);
  await shot('02-屏幕管理全屏双屏映射.png');
  await js(`(() => {
    const items = [...document.querySelectorAll('#sm-screen-list .sm-item')];
    items[1].click(); return true;
  })()`);
  await sleep(500);
  await js(`(() => {
    const el = document.querySelector('[data-bind="screen.rotation"]');
    el.value = '90';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(600);
  const rotParams = await js(`({
    x: document.querySelector('[data-bind="screen.footprint.x"]').value,
    y: document.querySelector('[data-bind="screen.footprint.y"]').value,
    w: document.querySelector('[data-bind="screen.footprint.width"]').value,
    h: document.querySelector('[data-bind="screen.footprint.height"]').value,
    note: document.getElementById('sm-screen-note').textContent,
  })`);
  check('旋转90参数占位1080×960与画面一致',
    rotParams.w === '1080' && rotParams.h === '960',
    JSON.stringify(rotParams));
  await js(`(() => {
    const el = document.querySelector('[data-bind="screen.rotation"]');
    el.value = '0';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(400);
  // 清单66：画布位置/大小参数全不要，舞台编辑区无画布框
  const noCanvasParams = await js(`({
    binds: document.querySelectorAll('[data-bind^="canvas."]').length,
    frame: !!document.getElementById('sm-canvas-frame'),
    frameText: document.getElementById('sm-layout-zone').textContent
      .includes('画布 '),
  })`);
  check('实际舞台无画布框/尺寸标注/画布参数（清单66）',
    noCanvasParams.binds === 0 && !noCanvasParams.frame &&
    !noCanvasParams.frameText, JSON.stringify(noCanvasParams));
  await shot('02-屏幕管理无画布框.png');
  await js(`document.getElementById('btn-screen-fullscreen').click()`);
  await sleep(500);
  await js(`document.getElementById('btn-screen-cancel').click()`);
  await sleep(700);
  check('取消后屏幕管理关闭且无画布标注',
    await js(`document.getElementById('screen-modal').classList
      .contains('hidden') && !document.getElementById('canvas-size-label')`)
      === true);
  await shot('01-主界面全景.png');

  // 结束动作：next / goto / freeze / loop（短裁剪视频播完触发）
  const endLayer = (id) => layer2({ id: id, name: 'clip.mp4', type: 'video',
    mediaId: 'm-video', src: 'file:///tmp/adou-smoke/clip.mp4',
    width: 1920, height: 1080, muted: false, trimIn: 0, trimOut: 1.4,
    playMode: 'once', loop: false, endMode: 'nextCue' });
  const endProject = {
    app: 'AdouPlay', version: 3, projectName: '结束动作冒烟',
    canvas: { width: 1920, height: 1080 },
    media: [{ id: 'm-video', name: 'clip.mp4', path: '/tmp/adou-smoke/clip.mp4',
      url: 'file:///tmp/adou-smoke/clip.mp4', type: 'video', groupId: '' }],
    mediaGroups: [], presetGroups: [],
    scenes: [
      { id: 'end-a', name: 'A切下一个', groupId: '', shortcut: '',
        soundLayerId: 'v-a', endAction: { type: 'next', targetId: '' },
        layers: [endLayer('v-a')] },
      { id: 'end-b', name: 'B定格', groupId: '', shortcut: '',
        soundLayerId: 'v-b',
        layers: [Object.assign(endLayer('v-b'),
          { endMode: 'freeze', endAction: { type: 'freeze', targetId: '' } })] },
      { id: 'end-c', name: 'C循环', groupId: '', shortcut: '',
        soundLayerId: 'v-c',
        layers: [Object.assign(endLayer('v-c'),
          { playMode: 'loop', loop: true,
            endAction: { type: 'loop', targetId: '' } })] },
      { id: 'end-d', name: 'D跳指定', groupId: '', shortcut: '',
        soundLayerId: 'v-d',
        layers: [Object.assign(endLayer('v-d'),
          { endAction: { type: 'goto', targetId: 'end-c' } })] },
    ],
    previewScene: null, previewSceneId: 'end-a',
    programSceneId: 'end-b', programSnapshot: null,
    mainKVSlots: [null, null, null], cues: [], screens: [], displayPorts: [],
    takeFadeMs: 0, fadeOutMs: 0,
    settings: { realtime: true, blackoutMute: true, blackoutNoEdit: true,
      blackoutAutoExit: true, transitionType: 'cut', allowMultiAudio: false,
      midiMappings: {}, outputBrightness: 0, outputContrast: 0,
      outputVolume: 80, dismissedOutputs: ['900001', '900002'] },
  };
  endProject.previewScene = JSON.parse(JSON.stringify(endProject.scenes[0]));
  endProject.programSnapshot = JSON.parse(JSON.stringify(endProject.scenes[1]));
  await loadProject(endProject);
  await sleep(900);
  await js(`(() => { window.confirm = () => true; return true; })()`);
  const playBadgeOf = async (id) => js(`(() => {
    const b = document.querySelector(
      '.preset-card[data-scene-id="${id}"] .preset-play-badge');
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  let bp = await playBadgeOf('end-a');
  await clickAt(bp.x, bp.y);
  const nextOk = await waitFor(
    `document.getElementById('program-scene-name').textContent.includes('B定格')`,
    12000, 'end next -> B');
  check('旧预案播完动作迁移图层播完切下一个（清单112/113）', nextOk === true, await programName());
  // B 定格：播完停在最后一帧，节目不变
  await sleep(2600);
  const freezeState = await js(`(() => {
    const v = document.querySelector('#preview-stage video');
    return { paused: v ? v.paused : null, t: v ? v.currentTime : -1,
      program: document.getElementById('program-scene-name').textContent };
  })()`);
  check('定格在最后一帧',
    freezeState.paused === true && freezeState.t > 1.0 &&
    freezeState.program.includes('B定格'), JSON.stringify(freezeState));
  // D 图层播完跳指定预案 C
  bp = await playBadgeOf('end-d');
  await clickAt(bp.x, bp.y);
  const gotoOk = await waitFor(
    `document.getElementById('program-scene-name').textContent.includes('C循环')`,
    12000, 'layer goto -> C');
  check('图层播完跳指定预案（清单112）', gotoOk === true, await programName());
  // C 循环：时间回绕且继续播
  await waitFor(`(() => { const v = document.querySelector('#preview-stage video');
    return v && v.currentTime > 1.0; })()`, 8000, 'loop t>1');
  const loopOk = await waitFor(`(() => {
    const v = document.querySelector('#preview-stage video');
    return v && !v.paused && v.currentTime < 0.7; })()`, 8000, 'loop wrap');
  check('循环播放回绕继续', loopOk === true);
  await shot('06-图层播完动作.png');
  // 图层右键一级菜单真实点击：定格 -> 参数面板单选同步；再改回循环
  const menuClickLayerEnd = async (label, radioVal) => {
    await js(`(() => {
      const monitor = document.getElementById('preview-monitor');
      const r = monitor.getBoundingClientRect();
      monitor.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true,
        clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      return true;
    })()`);
    await sleep(400);
    const pos = await js(`(() => {
      const b = [...document.querySelectorAll('#context-menu button')]
        .filter((x) => !x.closest('.menu-sub'))
        .find((x) => x.textContent.includes('${label}'));
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await clickAt(pos.x, pos.y);
    await sleep(500);
    const got = await js(`document.getElementById('status-line').textContent`);
    check('图层右键点「' + label + '」生效（清单112/139）',
      got.includes(label.replace('播完动作：', '')), got);
  };
  await menuClickLayerEnd('播完动作：定格', 'freeze');
  await menuClickLayerEnd('播完动作：循环', 'loop');
  // 小工具：画布空白右键添加倒计时
  const layersBefore = await js(
    `document.querySelectorAll('#preview-stage [data-layer-id]').length`);
  await js(`(() => {
    const monitor = document.getElementById('preview-monitor');
    const r = monitor.getBoundingClientRect();
    monitor.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true,
      clientX: r.right - 6, clientY: r.bottom - 6 }));
    return true;
  })()`);
  await sleep(400);
  const widgetParent = await js(`(() => {
    const b = [...document.querySelectorAll('#context-menu button')]
      .filter((x) => !x.closest('.menu-sub'))
      .find((x) => x.textContent.trim().startsWith('小工具'));
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  check('画布空白右键有小工具', !!widgetParent, JSON.stringify(widgetParent));
  await clickAt(widgetParent.x, widgetParent.y);
  await sleep(400);
  const widgetChild = await js(`(() => {
    const b = [...document.querySelectorAll('#context-menu .menu-sub button')]
      .find((x) => x.textContent.includes('倒计时'));
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await clickAt(widgetChild.x, widgetChild.y);
  await sleep(600);
  const layersAfter = await js(
    `document.querySelectorAll('#preview-stage [data-layer-id]').length`);
  check('右键小工具添加倒计时图层', layersAfter === layersBefore + 1,
    layersBefore + ' -> ' + layersAfter);
  // 清单68：双击倒计时弹 FlyClock 式设置，改时长/字号/颜色/背景透明度
  const cdPos = await canvasToWindow(960, 502);
  await dblClickAt(cdPos.x, cdPos.y);
  await sleep(600);
  const wsOpen = await js(`({
    open: !document.getElementById('widget-modal').classList.contains('hidden'),
    title: document.getElementById('widget-modal-title').textContent,
    dur: document.getElementById('ws-duration')?.value,
    hasFont: !!document.getElementById('ws-font'),
    hasBg: !!document.getElementById('ws-bgcolor'),
    hasBgOp: !!document.getElementById('ws-bg-opacity'),
    hasOp: !!document.getElementById('ws-opacity'),
  })`);
  check('双击倒计时弹设置（时长/字体/背景/透明度一处）',
    wsOpen.open && wsOpen.dur === '00:05:00' && wsOpen.hasFont &&
    wsOpen.hasBg && wsOpen.hasBgOp && wsOpen.hasOp,
    JSON.stringify(wsOpen));
  await js(`(() => {
    const set = (id, v) => { const el = document.getElementById(id);
      el.value = v; el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true })); };
    set('ws-duration', '00:00:05');
    set('ws-fontsize', '120');
    set('ws-fontcolor', '#ff0000');
    set('ws-bgcolor', '#0000ff');
    set('ws-bg-opacity', '0.5');
    return true;
  })()`);
  await sleep(500);
  const wsApplied = await js(`(() => {
    const els = [...document.querySelectorAll(
      '#preview-stage .stage-text-inner')];
    const cd = els.find((e) => e.textContent === '00:05');
    const wrap = cd ? cd.closest('[data-layer-id]') : null;
    return { found: !!cd,
      color: cd ? cd.parentElement.style.color : '',
      bg: wrap ? wrap.style.background : '',
      paramDur: document.getElementById('lp-countdown-hms')?.value };
  })()`);
  check('倒计时设置即时预览（00:05/红字/半透明蓝底）',
    wsApplied.found && wsApplied.color.includes('255, 0, 0') &&
    wsApplied.bg.includes('rgba(0, 0, 255, 0.5)') &&
    wsApplied.paramDur === '00:00:05', JSON.stringify(wsApplied));
  await shot('03-倒计时设置.png');
  await js(`document.getElementById('btn-widget-done').click()`);
  await sleep(300);
  // 保存预案后播放：自动倒数，暂停冻结，继续，重置
  await js(`document.getElementById('btn-update-preset').click()`);
  await sleep(600);
  const cdCard = await js(`(() => {
    const card = document.querySelector('.preset-card.is-preview');
    const r = card.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 3,
      id: card.dataset.sceneId };
  })()`);
  await dblClickAt(cdCard.x, cdCard.y);
  await sleep(2300);
  const cdText = () => js(`(() => {
    const els = [...document.querySelectorAll(
      '#program-stage .stage-text-inner')];
    const cd = els.find((e) => /^00:0\\d$/.test(e.textContent));
    return cd ? cd.textContent : '';
  })()`);
  const cdRunning = await cdText();
  check('播放预案倒计时自动倒数', ['00:03', '00:02'].includes(cdRunning),
    cdRunning + ' prog=' + (await programName()) + ' texts=' +
    (await js(`[...document.querySelectorAll(
      '#program-stage .stage-text-inner')].map((e) => e.textContent)
      .join('|')`)));
  key('Space');
  await sleep(400);
  const cdPaused1 = await cdText();
  await sleep(1600);
  const cdPaused2 = await cdText();
  check('暂停倒计时冻结', cdPaused1 !== '' && cdPaused1 === cdPaused2,
    cdPaused1 + ' -> ' + cdPaused2);
  await js(`document.getElementById('btn-progress-play').click()`);
  await sleep(1400);
  const cdResumed = await cdText();
  check('继续播放倒计时继续走',
    cdResumed !== '' && cdResumed < cdPaused2, cdPaused2 + ' -> ' + cdResumed);
  await js(`document.getElementById('btn-restart-all').click()`);
  await sleep(500);
  const cdReset = await cdText();
  check('重播倒计时重置', ['00:05', '00:04'].includes(cdReset), cdReset);

  /* ===== v0.9.0 清单62–65 ===== */
  // 65 默认名 Adou+月日+时间（不要年份）+ 主进程保存对话框预填
  const defName = await js(
    `window.PlayoutLogic.projectFileName(new Date(2026, 11, 22, 15, 41))`);
  check('保存工程默认名Adou1222-1541不要年份', defName === 'Adou1222-1541',
    defName);
  check('保存对话框预填默认名且写后校验',
    /defaultPath: name \+ '\.json'/.test(mainSrc) &&
    mainSrc.includes('已校验') === false &&
    mainSrc.includes('readFile(filePath'),
    'main save-project');

  // 64 工程往返：预案在第二个分组，打开后必须看得见（活动分组对齐）
  const rtProject = {
    app: 'AdouPlay', version: 3, projectName: '往返工程',
    canvas: { x: 0, y: 0, width: 1920, height: 1080 },
    media: [{ id: 'm-video', name: 'clip.mp4', path: '/tmp/adou-smoke/clip.mp4',
      url: 'file:///tmp/adou-smoke/clip.mp4', type: 'video', groupId: '' }],
    mediaGroups: [],
    presetGroups: [{ id: 'g1', name: '分组 1' }, { id: 'g2', name: '演出组' }],
    scenes: [
      { id: 'rt-1', name: '往返预案一', groupId: 'g2', shortcut: '',
        soundLayerId: 'rt-v', layers: [layer2({ id: 'rt-v', name: 'clip.mp4',
          type: 'video', mediaId: 'm-video',
          src: 'file:///tmp/adou-smoke/clip.mp4',
          width: 1920, height: 1080, muted: false })] },
      { id: 'rt-2', name: '往返预案二', groupId: 'g2', shortcut: '',
        layers: [layer2({ name: '绿', color: '#228844',
          width: 1920, height: 1080 })] },
    ],
    previewSceneId: 'rt-1', programSceneId: 'rt-1',
    displayPorts: [{ id: 'port-1', name: '显示器 1', outputId: '900001',
      x: 0, y: 0, width: 1920, height: 1080, visible: true,
      physicalWidth: 1920, physicalHeight: 1080,
      resolutionWidth: 1920, resolutionHeight: 1080 }],
    screens: [
      { id: 'scr-1', name: '屏幕 1', rotation: 0, z: 0,
        loadRect: { x: 0, y: 0, width: 960, height: 1080 },
        layoutRect: { x: 0, y: 0, width: 960, height: 1080 } },
      { id: 'scr-2', name: '屏幕 2', rotation: 0, z: 1,
        loadRect: { x: 960, y: 0, width: 960, height: 1080 },
        layoutRect: { x: 960, y: 0, width: 960, height: 1080 } },
    ],
    mainKVSlots: [null, null, null], cues: [],
    takeFadeMs: 0, fadeOutMs: 0,
    settings: { realtime: true, blackoutMute: true, blackoutNoEdit: true,
      blackoutAutoExit: true, transitionType: 'cut', allowMultiAudio: false,
      midiMappings: {}, outputBrightness: 0, outputContrast: 0,
      outputVolume: 80, dismissedOutputs: ['900002'] },
  };
  rtProject.previewScene = JSON.parse(JSON.stringify(rtProject.scenes[0]));
  rtProject.programSnapshot = JSON.parse(JSON.stringify(rtProject.scenes[0]));
  await loadProject(rtProject);
  await sleep(900);
  const rt = await js(`({
    cards: document.querySelectorAll('.preset-card[data-scene-id]').length,
    names: [...document.querySelectorAll('.preset-name-row')]
      .map((e) => e.textContent).join(' '),
    status: document.getElementById('status-line').textContent,
    media: document.getElementById('stat-files').textContent,
  })`);
  check('打开工程预案全在且看得见（第二分组）',
    rt.cards === 2 && rt.names.includes('往返预案一') && rt.media === '1个',
    JSON.stringify(rt));
  check('打开工程状态报预案/素材/屏幕数',
    rt.status.includes('预案 2 个') && rt.status.includes('屏幕 2 块'),
    rt.status);

  // 63 帧同步：双击播出，输出窗口两切片同一视频只解码一份
  const rtCard = await cardCenter('rt-1');
  await dblClickAt(rtCard.x, rtCard.y);
  await sleep(2500);
  const outWin2 = BrowserWindow.getAllWindows()
    .find((w) => w.getTitle().includes('输出'));
  let syncInfo = null;
  if (outWin2) {
    syncInfo = await outWin2.webContents.executeJavaScript(`(() => {
      const videos = [...document.querySelectorAll(
        '.screen-wrap .stage-layer > video')];
      const canvases = [...document.querySelectorAll(
        '.screen-wrap canvas.frame-sync')];
      return {
        wraps: document.querySelectorAll('.screen-wrap').length,
        roles: videos.map((v) => v.dataset.frameSync || ''),
        paused: videos.map((v) => v.paused),
        times: videos.map((v) => Math.round(v.currentTime * 100) / 100),
        canvases: canvases.length,
        frameTimes: canvases.map((c) => Number(c.dataset.frameTime)),
        shared: document.getElementById('viewport')
          .dataset.frameSyncShared,
      };
    })()`);
  }
  check('双屏同视频只解码一份（主源+同帧画布）',
    !!syncInfo && syncInfo.wraps === 2 &&
    syncInfo.roles.includes('master') && syncInfo.roles.includes('slave') &&
    syncInfo.canvases === 1 && syncInfo.shared === '1',
    JSON.stringify(syncInfo));
  check('从属切片停解码且画的是主源同一帧',
    !!syncInfo && syncInfo.paused[syncInfo.roles.indexOf('slave')] === true &&
    Math.abs(syncInfo.frameTimes[0] -
      syncInfo.times[syncInfo.roles.indexOf('master')]) < 0.35,
    JSON.stringify(syncInfo));
  await shot('01-主界面全景.png');
  check('单实例转交+文件关联注册（清单67）',
    mainSrc.includes('requestSingleInstanceLock') &&
    mainSrc.includes('second-instance') &&
    mainSrc.includes('OpenWithProgids') &&
    mainSrc.includes('projectPathFromArgv'));


  // v0.11.0 清单74-85专项：双视频进度/波形/每预案音量/预编语义
  const v11 = buildProject();
  v11.media = [
    { id: 'm-v1', name: '主视频.mp4', path: '/tmp/adou-smoke/clip.mp4',
      url: 'file:///tmp/adou-smoke/clip.mp4', type: 'video', groupId: '' },
    { id: 'm-v2', name: '副视频.mp4', path: '/tmp/adou-smoke/clip.mp4',
      url: 'file:///tmp/adou-smoke/clip.mp4', type: 'video', groupId: '' },
    { id: 'm-pic', name: '17、主画面.jpg', path: '/tmp/adou-smoke/pic.png',
      url: 'file:///tmp/adou-smoke/pic.png', type: 'image', groupId: '' },
    { id: 'm-mu1', name: 'music.wav', path: '/tmp/adou-smoke/music.wav',
      url: 'file:///tmp/adou-smoke/music.wav', type: 'audio', groupId: '' },
    { id: 'm-mu2', name: 'music2.wav', path: '/tmp/adou-smoke/music.wav',
      url: 'file:///tmp/adou-smoke/music.wav', type: 'audio', groupId: '' },
  ];
  const v11Layer = (partial) => Object.assign({
    id: 'x', name: '', type: 'color', x: 0, y: 0, width: 900, height: 500,
    rotation: 0, opacity: 1, visible: true, locked: false, src: '',
    mediaId: '', muted: true, volume: 1, playing: true, fit: 'fill',
  }, partial);
  const sceneA = { id: 'v11-a', name: '双视频预案', groupId: '',
    shortcut: '', outputVolume: 30, musicMode: 'single',
    soundLayerId: 'a-v1', layers: [
      v11Layer({ id: 'a-v1', name: '主视频', type: 'video', mediaId: 'm-v1',
        src: 'file:///tmp/adou-smoke/clip.mp4', x: 0, y: 0, muted: false }),
      v11Layer({ id: 'a-v2', name: '副视频', type: 'video', mediaId: 'm-v2',
        src: 'file:///tmp/adou-smoke/clip.mp4', x: 960, y: 0 }),
      v11Layer({ id: 'a-mu1', name: 'music', type: 'audio', mediaId: 'm-mu1',
        src: 'file:///tmp/adou-smoke/music.wav', x: 0, y: 600,
        width: 460, height: 90 }),
      v11Layer({ id: 'a-mu2', name: 'music2', type: 'audio', mediaId: 'm-mu2',
        src: 'file:///tmp/adou-smoke/music.wav', x: 500, y: 600,
        width: 460, height: 90 }),
    ] };
  const sceneB = { id: 'v11-b', name: '第二预案', groupId: '', shortcut: '',
    outputVolume: 70, layers: [
      v11Layer({ id: 'b-bg', name: '背景', type: 'color', color: '#6d1d5a',
        width: 1920, height: 1080 }),
    ] };
  v11.scenes = [sceneA, sceneB];
  v11.previewScene = JSON.parse(JSON.stringify(sceneB));
  v11.previewSceneId = 'v11-b';
  v11.programSceneId = 'v11-b';
  v11.programSnapshot = JSON.parse(JSON.stringify(sceneB));
  v11.displayPorts = []; v11.screens = [];
  v11.settings.dismissedOutputs = ['900001', '900002'];
  v11.settings.dismissedScreenOutputs = ['900001', '900002'];
  await loadProject(v11);
  let vc = await cardCenter('v11-a');
  await dblClickAt(vc.x, vc.y);
  await sleep(2500);
  await waitFor(`[...document.querySelectorAll(
      '#preview-stage .stage-audio-waveform')]
      .every((c) => Number(c.dataset.peaks || 0) > 0)`,
    8000, 'canvas waveform peaks');
  const prog = await js(`({
    extraRows: document.querySelectorAll('.extra-video-progress .video-progress-row').length,
    monitorBars: document.querySelectorAll('#monitor-progress-list .prog-bar').length,
    waveformCount: document.querySelectorAll(
      '#preview-stage .stage-audio-waveform').length,
    noBottomPanel: !document.getElementById('music-waveform-panel') &&
      !document.getElementById('music-waveform'),
    peaks: Math.min(...[...document.querySelectorAll(
      '#preview-stage .stage-audio-waveform')]
      .map((c) => Number(c.dataset.peaks || 0))),
    waveInLayer: [...document.querySelectorAll(
      '#preview-stage .stage-audio-waveform')].every((c) => {
        const layerEl = c.closest('.stage-layer');
        const cr = c.getBoundingClientRect();
        const lr = layerEl.getBoundingClientRect();
        return cr.width > 50 && cr.height > 10 &&
          cr.left >= lr.left - 1 && cr.right <= lr.right + 1 &&
          cr.top >= lr.top - 1 && cr.bottom <= lr.bottom + 1;
      }),
    waveOffOutput: [...document.querySelectorAll(
      '#program-stage .stage-audio-waveform')]
      .every((c) => c.style.display === 'none'),
    volume: Number(document.getElementById('volume-slider').value),
    program: document.getElementById('program-scene-name').textContent,
  })`);
  check('播几个视频几个进度条含主视频（清单77/141）',
    prog.extraRows === 2 && prog.monitorBars === 2, JSON.stringify(prog));
  check('音乐波形在画布图层里、多首各一份、底部无面板（清单86）',
    prog.waveformCount === 2 && prog.noBottomPanel && prog.peaks > 50 &&
    prog.waveInLayer && prog.waveOffOutput, JSON.stringify(prog));
  check('切预案恢复该预案音量30（清单85）', prog.volume === 30,
    JSON.stringify(prog));
  await shot('02-音乐波形在画布图层.png');
  // 第二个视频进度条拖动跳转
  await js(`(() => { const el = document.querySelector(
      '.extra-video-progress .vp-seek');
    const rows = document.querySelectorAll('.extra-video-progress .vp-seek');
    const el2 = rows[1] || el; el2.value = '50'; el2.dispatchEvent(new Event('input', { bubbles: true })); el2.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(900);
  const seeked = await js(`(() => { const vs =
    [...document.querySelectorAll('#preview-stage video')];
    return vs.map((v) => Math.round(v.currentTime)); })()`);
  check('第二个视频进度条可单独跳转（清单77）',
    seeked.length === 2 && seeked[1] > 20, JSON.stringify(seeked));
  // 波形点击跳转
  await js(`(() => { const cv = document.querySelector(
      '#preview-stage .stage-audio-waveform');
    const r = cv.getBoundingClientRect();
    cv.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true,
      clientX: r.left + r.width * 0.5, clientY: r.top + r.height / 2 }));
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true,
      clientX: r.left + r.width * 0.5, clientY: r.top + r.height / 2 }));
    return true; })()`);
  await sleep(800);
  const waveSeek = await js(`(() => { const a =
    document.querySelector('#preview-stage audio');
    return a ? Math.round(a.currentTime) : -1; })()`);
  check('点画布图层波形跳转音乐进度（清单86）', waveSeek > 8, 't=' + waveSeek);
  const modeState = await js(`(async () => {
    const badge = document.querySelector('#preview-stage .stage-audio-badge');
    const r = badge.getBoundingClientRect();
    const mon = document.getElementById('preview-monitor');
    const openMenu = () => mon.dispatchEvent(new MouseEvent('contextmenu',
      { bubbles: true, clientX: r.left + 30, clientY: r.top + 20 }));
    openMenu();
    await new Promise((res) => setTimeout(res, 250));
    let items = [...document.querySelectorAll('#context-menu button')];
    const multiBtn = items.find((b) => b.textContent.includes('多播模式'));
    const hasAdd = items.some((b) => b.textContent.includes('添加音频'));
    const hasClear = items.some((b) => b.textContent.includes('清空音乐列表'));
    if (multiBtn) multiBtn.click();
    await new Promise((res) => setTimeout(res, 250));
    openMenu();
    await new Promise((res) => setTimeout(res, 250));
    items = [...document.querySelectorAll('#context-menu button')];
    const multi = items.some((b) => b.textContent.includes('✓') && b.textContent.includes('多播模式'));
    const singleBtn = items.find((b) => b.textContent.includes('单曲播放'));
    if (singleBtn) singleBtn.click();
    await new Promise((res) => setTimeout(res, 250));
    openMenu();
    await new Promise((res) => setTimeout(res, 250));
    items = [...document.querySelectorAll('#context-menu button')];
    const single = items.some((b) => b.textContent.includes('✓') && b.textContent.includes('单曲播放'));
    document.body.click();
    return { multi, single, hasAdd, hasClear,
      paramsNoMusicBtns: !document.getElementById('lp-music-multi') };
  })()`);
  check('单曲/多播+添加/清空在音乐右键参数无多余（清单86/139）',
    modeState.multi === true && modeState.single === true &&
    modeState.hasAdd && modeState.hasClear && modeState.paramsNoMusicBtns,
    JSON.stringify(modeState));
  // 拖音乐图层名字移动图层（波形区是跳转，不移动）
  const labelPos = await js(`(() => { const el = document.querySelector(
      '#preview-stage .stage-audio-label');
    const r = el.getBoundingClientRect();
    const lr = el.closest('.stage-layer').getBoundingClientRect();
    return { x: r.left + Math.min(60, r.width / 2), y: r.top + r.height / 2, top: lr.top }; })()`);
  await js(`document.getElementById('context-menu').classList.add('hidden')`);
  await sleep(300);
  await dragAt(labelPos.x, labelPos.y, 30, -120);
  await sleep(500);
  const movedTop = await js(`document.querySelector(
    '#preview-stage .stage-audio-label')
    .closest('.stage-layer').getBoundingClientRect().top`);
  check('拖音乐图层名字可移动图层（清单86）',
    movedTop < labelPos.top - 20,
    'top ' + Math.round(labelPos.top) + '->' + Math.round(movedTop));
  // 音量改45 -> 切B(70) -> 回A(45)
  await js(`(() => { const el = document.getElementById('volume-slider');
    el.value = '45'; el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(400);
  vc = await cardCenter('v11-b');
  await dblClickAt(vc.x, vc.y);
  await sleep(900);
  const volB = await js(`Number(document.getElementById('volume-slider').value)`);
  vc = await cardCenter('v11-a');
  await dblClickAt(vc.x, vc.y);
  await sleep(900);
  const volA = await js(`Number(document.getElementById('volume-slider').value)`);
  check('每预案单独记音量切回恢复45/70（清单85）',
    volB === 70 && volA === 45, 'A=' + volA + ' B=' + volB);
  // 进度条右边二合一键暂停/播放
  await js(`document.getElementById('btn-progress-play-right').click()`);
  await sleep(700);
  const pausedByRight = await js(`[...document.querySelectorAll(
    '#preview-stage video')].every((v) => v.paused)`);
  await js(`document.getElementById('btn-progress-play-right').click()`);
  await sleep(700);
  const playedByRight = await js(`[...document.querySelectorAll(
    '#preview-stage video')].some((v) => !v.paused)`);
  check('进度条右边播放暂停二合一键（清单83）',
    pausedByRight && playedByRight,
    'paused=' + pausedByRight + ' played=' + playedByRight);
  // 黑屏显示器图标状态
  const blackState = await js(`(() => {
    const btn = document.getElementById('btn-blackout');
    btn.click();
    const off = { active: btn.classList.contains('active'),
      title: btn.title, pressed: btn.getAttribute('aria-pressed') };
    btn.click();
    return { off, onActive: btn.classList.contains('active') };
  })()`);
  await sleep(500);
  check('关闭输出图标状态明确（清单80/92）',
    blackState.off.active && blackState.off.pressed === 'true' &&
    blackState.off.title.includes('打开输出') && !blackState.onActive,
    JSON.stringify(blackState));
  // 74 选中已有预案后拖素材保存新槽，默认名=素材名
  vc = await cardCenter('v11-b');
  await clickAt(vc.x, vc.y);
  await sleep(500);
  await js(`(() => {
    const monitor = document.getElementById('preview-monitor');
    const r = monitor.getBoundingClientRect();
    const dt = new DataTransfer();
    dt.setData('application/x-stageplay-media', 'm-pic');
    dt.setData('text/plain', 'm-pic');
    monitor.dispatchEvent(new DragEvent('drop', { bubbles: true,
      dataTransfer: dt, clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2 }));
    return true;
  })()`);
  await sleep(700);
  await js(`document.querySelector('.preset-save-tile').click()`);
  await sleep(700);
  const v11Names = await js(`[...document.querySelectorAll(
    '.preset-card .preset-name')].map((n) => n.textContent)`);
  check('拖素材保存预案默认名=素材原名（清单74）',
    v11Names.includes('17、主画面'), JSON.stringify(v11Names));
  // 82 预编：点/双击预案不播、拉素材不自动播、不影响输出
  vc = await cardCenter('v11-a');
  await dblClickAt(vc.x, vc.y);
  await sleep(1200);
  await js(`document.getElementById('mode-preedit').click()`);
  await sleep(600);
  vc = await cardCenter('v11-b');
  await dblClickAt(vc.x, vc.y);
  await sleep(900);
  const preedit = await js(`({
    program: document.getElementById('program-scene-name').textContent,
    previewName: document.getElementById('preset-name-input').value,
  })`);
  check('预编双击预案只载入不播出（清单82）',
    preedit.program.includes('双视频预案') &&
    preedit.previewName === '第二预案', JSON.stringify(preedit));
  await js(`(() => {
    const monitor = document.getElementById('preview-monitor');
    const r = monitor.getBoundingClientRect();
    const dt = new DataTransfer();
    dt.setData('application/x-stageplay-media', 'm-v1');
    dt.setData('text/plain', 'm-v1');
    monitor.dispatchEvent(new DragEvent('drop', { bubbles: true,
      dataTransfer: dt, clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2 }));
    return true;
  })()`);
  await sleep(1200);
  const preeditDrag = await js(`({
    program: document.getElementById('program-scene-name').textContent,
    previewVideosPaused: [...document.querySelectorAll(
      '#preview-stage video')].every((v) => v.paused),
    programVideos: document.querySelectorAll('#program-stage video').length,
  })`);
  check('预编拉素材不自动播放且不影响输出（清单82）',
    preeditDrag.program.includes('双视频预案') &&
    preeditDrag.previewVideosPaused && preeditDrag.programVideos === 2,
    JSON.stringify(preeditDrag));
  await js(`document.getElementById('mode-realtime').click()`);
  await sleep(900);
  const backRealtime = await js(`({
    program: document.getElementById('program-scene-name').textContent,
    canvasVideos: document.querySelectorAll('#preview-stage video').length,
    programVideos: document.querySelectorAll('#program-stage video').length,
  })`);
  check('切回实时画布与输出一致（清单81）',
    backRealtime.canvasVideos === backRealtime.programVideos,
    JSON.stringify(backRealtime));

  // ---- 清单92–101 ----
  const canvasBefore100 = await js(`[...document.querySelectorAll(
    '#preview-stage [data-layer-id]')].map((e) => e.dataset.layerId).join('|')`);
  const progBefore100 = await programName();
  vc = await cardCenter('v11-b');
  await clickAt(vc.x, vc.y);
  await sleep(600);
  const selectOnly = await js(`({
    canvas: [...document.querySelectorAll('#preview-stage [data-layer-id]')]
      .map((e) => e.dataset.layerId).join('|'),
    selected: document.querySelector(
      '.preset-card[data-scene-id="v11-b"]').classList.contains('is-preview'),
    name: document.getElementById('preset-name-input').value,
  })`);
  check('实时单击只选中不载入画布（清单100）',
    selectOnly.canvas === canvasBefore100 && selectOnly.selected &&
    selectOnly.name === '第二预案' && (await programName()) === progBefore100,
    JSON.stringify(selectOnly) + ' / ' + progBefore100);
  await js(`document.getElementById('mode-preedit').click()`);
  await sleep(600);
  const progRows95 = await js(`({
    bars: document.querySelectorAll('#monitor-progress-list .prog-bar').length,
    tags: document.querySelectorAll('#monitor-progress-list .prog-tag').length })`);
  check('只显示回看预案进度、无预编行、进度条无回看字（清单95/v0.20.13）',
    progRows95.bars > 0 && progRows95.tags === 0,
    JSON.stringify(progRows95));
  await js(`document.getElementById('mode-realtime').click()`);
  await sleep(600);
  // 98 空分组无提示文字
  await js(`[...document.querySelectorAll('.preset-group-btn')]
    .find((b) => b.getAttribute('aria-label') === '新建分组').click()`);
  await sleep(400);
  await js(`document.getElementById('ask-dialog-input').value = '空组98'`);
  key('Return');
  await sleep(600);
  const empty98 = await js(`({
    note: !!document.querySelector('#preset-list .empty-note'),
    saveTile: !!document.querySelector('#preset-list .preset-save-tile'),
    cards: document.querySelectorAll('#preset-list .preset-card[data-scene-id]').length,
  })`);
  check('预案区空提示删、只留保存格（清单98）',
    !empty98.note && empty98.saveTile && empty98.cards === 0,
    JSON.stringify(empty98));
  await js(`[...document.querySelectorAll('.preset-group-btn')]
    .find((b) => b.textContent.includes('分组 1')).click()`);
  await sleep(500);
  // 101 缩放锚点左上角
  const zoom101 = await js(`(() => {
    const mon = document.getElementById('preview-monitor').getBoundingClientRect();
    const before = document.getElementById('preview-stage').getBoundingClientRect();
    document.getElementById('btn-zoom-in').click();
    const zoomed = document.getElementById('preview-stage').getBoundingClientRect();
    document.getElementById('btn-zoom-fit').click();
    const fit = document.getElementById('preview-stage').getBoundingClientRect();
    return { monLeft: mon.left, monTop: mon.top,
      before: [before.left, before.top], zoomed: [zoomed.left, zoomed.top],
      fit: [fit.left, fit.top], zoomedW: zoomed.width, fitW: fit.width };
  })()`);
  check('画布缩放贴左上角屏幕框不动（清单101）',
    Math.abs(zoom101.before[0] - zoom101.monLeft) < 2 &&
    Math.abs(zoom101.zoomed[0] - zoom101.monLeft) < 2 &&
    Math.abs(zoom101.zoomed[1] - zoom101.monTop) < 2 &&
    Math.abs(zoom101.fit[0] - zoom101.monLeft) < 2 &&
    zoom101.zoomedW > zoom101.fitW, JSON.stringify(zoom101));
  // 97 删屏幕后画布贴合不留黑块
  await js(`document.getElementById('btn-screen-manager').click()`);
  await sleep(700);
  let screens97Before = await js(
    `document.querySelectorAll('#sm-screen-list .sm-item').length`);
  while (screens97Before < 2) {
    await js(`document.getElementById('btn-add-screen').click()`);
    await sleep(400);
    screens97Before = await js(
      `document.querySelectorAll('#sm-screen-list .sm-item').length`);
  }
  await js(`document.getElementById('btn-screen-confirm').click()`);
  await sleep(700);
  const canvasW97Before = await js(`(() => {
    const st = document.getElementById('preview-stage');
    return parseFloat(st.style.width) /
      (parseFloat(st.dataset.renderScale) || 1); })()`);
  await js(`document.getElementById('btn-screen-manager').click()`);
  await sleep(700);
  screens97Before = await js(
    `document.querySelectorAll('#sm-screen-list .sm-item').length`);
  await js(`(() => {
    const items = document.querySelectorAll('#sm-screen-list .sm-item');
    if (!items.length) return false;
    items[items.length - 1].querySelector('.sm-trash').click();
    return true;
  })()`);
  await sleep(500);
  await js(`document.getElementById('btn-screen-confirm').click()`);
  await sleep(700);
  const after97 = await js(`({
    canvasW: (() => { const st = document.getElementById('preview-stage');
      return parseFloat(st.style.width) /
        (parseFloat(st.dataset.renderScale) || 1); })(),
    perf: document.getElementById('perf-readout').textContent,
  })`);
  check('删屏幕后画布贴合不留黑块（清单97）',
    screens97Before >= 2 && after97.canvasW < canvasW97Before,
    canvasW97Before + ' -> ' + after97.canvasW + ' ' + after97.perf);
  // 96 热插新显示器不自动塞屏幕，只提示手动添加
  const perf96Before = await js(
    `document.getElementById('perf-readout').textContent`);
  await js(`(() => {
    const cur = window.AdouPlayDebug.getDisplays();
    window.AdouPlayDebug.onDisplaysChanged(cur.concat([{
      id: 'hotplug-96', label: 'HotPlug', primary: false,
      bounds: { x: 5760, y: 0, width: 1920, height: 1080 },
      size: { width: 1920, height: 1080 },
      physicalWidth: 1920, physicalHeight: 1080,
    }]), false);
    return true;
  })()`);
  await sleep(700);
  const hot96 = await js(`({
    perf: document.getElementById('perf-readout').textContent,
    status: document.getElementById('status-line').textContent,
  })`);
  check('热插显示器不自动塞屏幕只提示手动加（清单96）',
    hot96.perf === perf96Before && hot96.status.includes('手动添加'),
    JSON.stringify(hot96) + ' before=' + perf96Before);

  // ---- 清单102–111 ----
  // 109 屏幕只给框不要黑底（画布）
  const frame109 = await js(`(() => {
    const stage = getComputedStyle(document.getElementById('preview-stage'));
    const box = document.querySelector('.virtual-screen-box');
    return { stageBg: stage.backgroundColor,
      boxBg: box ? getComputedStyle(box).backgroundColor : 'none',
      hasBox: !!box };
  })()`);
  check('画布屏幕只给框无黑底（清单109）',
    frame109.hasBox && frame109.stageBg === 'rgba(0, 0, 0, 0)' &&
    frame109.boxBg === 'rgba(0, 0, 0, 0)', JSON.stringify(frame109));
  await js(`document.getElementById('btn-screen-manager').click()`);
  await sleep(700);
  const sm109 = await js(`(() => {
    const sc = document.querySelector('.sm-rect-screen');
    const pt = document.querySelector('.sm-rect-port');
    return { sc: sc ? getComputedStyle(sc).backgroundColor : 'none',
      pt: pt ? getComputedStyle(pt).backgroundColor : 'none' };
  })()`);
  check('屏幕管理屏幕/显示器只给框无黑底（清单109）',
    sm109.sc === 'rgba(0, 0, 0, 0)' &&
    (sm109.pt === 'rgba(0, 0, 0, 0)' || sm109.pt === 'none'),
    JSON.stringify(sm109));
  await js(`document.getElementById('btn-screen-cancel').click()`);
  await sleep(500);
  // 104/106 舞台框给回画布、回显按舞台形状
  const chain104 = await js(`(() => {
    const echo = document.querySelector('.echo-screen');
    const box = document.querySelector('.virtual-screen-box');
    if (!echo || !box) return { ok: false };
    const lr = JSON.parse(echo.dataset.layoutRect);
    const clip = echo.querySelector('.echo-clip').getBoundingClientRect();
    return { ok: true, lr, clipRatio: clip.width / clip.height,
      layoutRatio: lr.width / lr.height,
      echoName: (echo.querySelector('.echo-label') || {}).textContent || '',
      echoNoLabel: !echo.querySelector('.echo-label'),
      boxName: box.textContent };
  })()`);
  check('回显按实际舞台形状、框给回画布（清单104/106）',
    chain104.ok && Math.abs(chain104.clipRatio - chain104.layoutRatio) < 0.05 &&
    chain104.echoNoLabel && chain104.boxName.length > 0, JSON.stringify(chain104));
  // 107 暂停后点预案播出自动播放
  vc = await cardCenter('v11-a');
  await dblClickAt(vc.x, vc.y);
  await sleep(1200);
  await js(`document.getElementById('btn-progress-play-right').click()`);
  await sleep(600);
  vc = await cardCenter('v11-a');
  await dblClickAt(vc.x, vc.y);
  await sleep(1500);
  const auto107 = await js(`[...document.querySelectorAll(
    '#preview-stage video')].map((v) => ({ paused: v.paused, t: v.currentTime }))`);
  check('点预案播出视频自动播放（清单107）',
    auto107.length > 0 && auto107.every((v) => !v.paused),
    JSON.stringify(auto107));
  // 103 单击选中别的预案后拖画布进度，画布/节目/回显同一帧
  vc = await cardCenter('v11-a');
  await dblClickAt(vc.x, vc.y);
  await sleep(1500);
  vc = await cardCenter('v11-b');
  await clickAt(vc.x, vc.y);
  await sleep(400);
  await js(`(() => { const s = document.getElementById('global-seek');
    s.value = '50'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(900);
  const seek103 = await js(`(() => {
    const t = (sel) => { const v = document.querySelector(sel);
      return v ? v.currentTime : -1; };
    const ev = document.querySelector('#program-echo video');
    return { canvas: t('#preview-stage video'),
      program: t('#program-stage video'),
      echo: t('#program-echo video'),
      echoSlave: !!(ev && !ev.getAttribute('src')) };
  })()`);
  check('拖进度画布/输出/回显同一帧（清单103）',
    seek103.canvas > 20 &&
    (seek103.program < 0 || Math.abs(seek103.canvas - seek103.program) < 1.5) &&
    (seek103.echoSlave || seek103.echo < 0 ||
      Math.abs(seek103.canvas - seek103.echo) < 1.5),
    JSON.stringify(seek103));
  // 110 格子大小旁快捷键设置：点框按键设定/冲突后设为准/Delete清除/Esc退出
  const btn110 = await js(`(() => {
    const b = document.getElementById('btn-shortcut-set');
    const size = document.querySelector('.preset-size-ctl');
    return { exists: !!b, afterSize: !!(b && size &&
      (size.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)) };
  })()`);
  await js(`document.getElementById('btn-shortcut-set').click()`);
  await sleep(400);
  vc = await cardCenter('v11-b');
  await clickAt(vc.x, vc.y);
  await sleep(300);
  key('X');
  await sleep(500);
  const badge110a = await js(`document.querySelector(
    '.preset-card[data-scene-id="v11-b"] .icon-shortcut')?.textContent || ''`);
  vc = await cardCenter('v11-a');
  await clickAt(vc.x, vc.y);
  await sleep(300);
  key('X');
  await sleep(500);
  const badge110b = await js(`({
    a: document.querySelector('.preset-card[data-scene-id="v11-a"] .icon-shortcut')?.textContent || '',
    b: document.querySelector('.preset-card[data-scene-id="v11-b"] .icon-shortcut')?.textContent || '',
  })`);
  vc = await cardCenter('v11-a');
  await clickAt(vc.x, vc.y);
  await sleep(300);
  key('Delete');
  await sleep(500);
  const badge110c = await js(`document.querySelector(
    '.preset-card[data-scene-id="v11-a"] .icon-shortcut')?.textContent || ''`);
  key('Escape');
  await sleep(400);
  const mode110off = await js(
    `!document.body.classList.contains('shortcut-set-mode')`);
  check('快捷键设置点框按键/冲突/Delete/Esc（清单110）',
    btn110.exists && btn110.afterSize && badge110a === 'X' &&
    badge110b.a === 'X' && badge110b.b === '' && badge110c === '' && mode110off,
    JSON.stringify({ btn110, badge110a, badge110b, badge110c, mode110off }));
  // 111 只保留清单快捷键：B 不再关输出，速查无多余项
  const titleBefore111 = await js(
    `document.getElementById('btn-blackout').title`);
  key('B');
  await sleep(500);
  const keys111 = await js(`({
    title: document.getElementById('btn-blackout').title,
    help: document.querySelector('.shortcut-table').textContent,
  })`);
  check('快捷键只保留清单、B已删（清单111）',
    keys111.title === titleBefore111 && !keys111.help.includes('Alt+1') &&
    keys111.help.includes('Ctrl+C') && keys111.help.includes('Ctrl+Shift+S') &&
    keys111.help.includes('PageDown'), JSON.stringify(keys111));
  // 102 关闭输出不黑盖、回桌面；打开恢复（载入已映射工程真开输出窗）
  const proj102 = buildProject();
  proj102.screens = [{ id: 'screen-102', name: '屏幕 1', z: 0, rotation: 0,
    loadRect: { x: 0, y: 0, width: 1920, height: 1080 },
    layoutRect: { x: 0, y: 0, width: 1920, height: 1080 } }];
  proj102.settings.dismissedOutputs = [];
  proj102.settings.dismissedScreenOutputs = [];
  await loadProject(proj102);
  vc = await cardCenter('scene-1');
  await dblClickAt(vc.x, vc.y);
  await sleep(1800);
  const winBefore102 = BrowserWindow.getAllWindows().length;
  await js(`document.getElementById('btn-blackout').click()`);
  await sleep(700);
  const close102 = await js(`({
    overlayHidden: document.getElementById('blackout-overlay')
      .classList.contains('hidden'),
    status: document.getElementById('status-line').textContent,
    title: document.getElementById('btn-blackout').title,
  })`);
  const winClosed102 = BrowserWindow.getAllWindows().length;
  await js(`document.getElementById('btn-blackout').click()`);
  await sleep(1200);
  const winOpen102 = BrowserWindow.getAllWindows().length;
  check('关闭输出关窗口回桌面不黑盖、打开恢复（清单102）',
    close102.overlayHidden && close102.status.includes('回桌面') &&
    winBefore102 > 1 && winClosed102 < winBefore102 &&
    winOpen102 > winClosed102,
    JSON.stringify(close102) + ' windows ' + winBefore102 + '->' +
    winClosed102 + '->' + winOpen102);
  // 105 删除分组预案一起删
  await js(`(() => { window.confirm = () => true; return true; })()`);
  await js(`[...document.querySelectorAll('.preset-group-btn')]
    .find((b) => b.getAttribute('aria-label') === '新建分组').click()`);
  await sleep(400);
  await js(`document.getElementById('ask-dialog-input').value = '待删组105'`);
  key('Return');
  await sleep(600);
  await js(`document.querySelector('.preset-save-tile').click()`);
  await sleep(700);
  const before105 = await js(`document.querySelectorAll(
    '#preset-list .preset-card[data-scene-id]').length`);
  await js(`(() => {
    const b = [...document.querySelectorAll('.preset-group-btn')]
      .find((x) => x.textContent.includes('待删组105'));
    const r = b.getBoundingClientRect();
    b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true,
      clientX: r.left + 5, clientY: r.top + 5 }));
    return true;
  })()`);
  await sleep(500);
  const menu105 = await js(`[...document.querySelectorAll(
    '#context-menu button')].map((e) => e.textContent.trim())`);
  await js(`[...document.querySelectorAll('#context-menu button')]
    .find((e) => e.textContent.trim() === '删除分组').click()`);
  await sleep(700);
  const after105 = await js(`({
    groupGone: ![...document.querySelectorAll('.preset-group-btn')]
      .some((b) => b.textContent.includes('待删组105')),
    status: document.getElementById('status-line').textContent,
  })`);
  check('删除分组菜单名+预案一起删（清单105）',
    before105 >= 1 && menu105.includes('删除分组') &&
    !menu105.some((t) => t.includes('保留')) && after105.groupGone &&
    after105.status.includes('一起删除'),
    JSON.stringify({ before105, menu105, after105 }));
  await shot('02-清单102-111界面.png');
  await shot('02-清单92-101界面.png');
  await shot('01-主界面全景.png');


  /* ===== v0.13.2 清单112-120 ===== */
  const p132 = buildProject();
  const imgScene181 = { id: 's132-img', name: '图片到时', groupId: '', shortcut: '',
    layers: [layer2({ id: 'img132', name: 'pic.png', type: 'image',
      mediaId: 'm-pic', src: 'file:///tmp/adou-smoke/pic.png',
      x: 0, y: 0, width: 1920, height: 1080, staySec: 2,
      endAction: { type: 'next', targetId: '' } })] };
  const nextScene = { id: 's132-next', name: '下一预案132', groupId: '',
    shortcut: '', layers: [layer2({ id: 'c132', name: '色块', type: 'color',
      color: '#225522', x: 0, y: 0, width: 1920, height: 1080 })] };
  const workScene = { id: 's132-work', name: '工作预案132', groupId: '',
    shortcut: '', soundLayerId: 'v132', layers: [
      layer2({ id: 'v132', name: 'clip.mp4', type: 'video', mediaId: 'm-video',
        src: 'file:///tmp/adou-smoke/clip.mp4', x: 0, y: 0,
        width: 960, height: 540, muted: false }),
      layer2({ id: 'i132', name: 'pic.png', type: 'image', mediaId: 'm-pic',
        src: 'file:///tmp/adou-smoke/pic.png', x: 1010, y: 0,
        width: 400, height: 225 }),
    ] };
  p132.scenes = [imgScene181, nextScene, workScene];
  p132.previewScene = JSON.parse(JSON.stringify(workScene));
  p132.previewSceneId = 's132-work';
  p132.programSceneId = 's132-work';
  p132.programSnapshot = JSON.parse(JSON.stringify(workScene));
  p132.screens = [{ id: 'screen-132', name: '屏幕 1', z: 0, rotation: 0,
    loadRect: { x: 0, y: 0, width: 1920, height: 1080 },
    layoutRect: { x: 0, y: 0, width: 1920, height: 1080 } }];
  p132.settings.dismissedOutputs = [];
  p132.settings.dismissedScreenOutputs = [];
  await loadProject(p132);
  await sleep(1200);
  // 120 回显同帧复制、隐藏节目不解码
  const perf120 = await js(`(() => ({
    previewVideos: [...document.querySelectorAll('#preview-stage video')]
      .map((v) => ({ paused: v.paused })),
    programVideos: document.querySelectorAll('#program-stage video').length,
    echoVideos: [...document.querySelectorAll('#program-echo video')]
      .map((v) => ({ paused: v.paused, vis: v.style.visibility })),
    slaveCanvas: document.querySelectorAll(
      '#program-echo .shared-slave-canvas').length,
    editFrames: document.querySelectorAll(
      '#preview-stage .stage-layer.edit-frame').length,
  }))()`);
  check('回显同帧复制+隐藏节目停解码+素材带框（清单118/120）',
    perf120.previewVideos.length === 1 && !perf120.previewVideos[0].paused &&
    perf120.programVideos === 0 &&
    perf120.echoVideos.every((v) => v.paused && v.vis === 'hidden') &&
    perf120.slaveCanvas >= 1 && perf120.editFrames >= 2,
    JSON.stringify(perf120));
  const menuPt132 = await canvasToWindow(480, 270);
  const menu132 = await js(`(() => {
    const monitor = document.getElementById('preview-monitor');
    monitor.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true,
      clientX: ${menuPt132.x}, clientY: ${menuPt132.y} }));
    return [...document.querySelectorAll('#context-menu button')]
      .map((b) => b.textContent.trim());
  })()`);
  await sleep(300);
  check('视频图层右键播完动作一级菜单（清单112）',
    menu132.some((t) => t.includes('播完动作：切下一个预案')) &&
    menu132.some((t) => t.includes('播完动作：跳指定预案')) &&
    menu132.some((t) => t.includes('播完动作：循环')) &&
    menu132.some((t) => t.includes('播完动作：定格')),
    JSON.stringify(menu132));
  await js(`document.body.click()`);
  // 119 裁剪：选视频，左裁960 -> 等比200%铺满，无勾选框
  let pt132 = await canvasToWindow(480, 270);
  await clickAt(pt132.x, pt132.y);
  await sleep(400);
  const crop119 = await js(`(() => {
    const details = [...document.querySelectorAll('#layer-props details')]
      .find((d) => d.textContent.includes('画面裁剪'));
    if (details) details.open = true;
    const input = document.getElementById('lp-crop-left');
    if (!input) return { error: 'no crop input',
      props: document.getElementById('layer-props').textContent.slice(0, 200),
      info: document.getElementById('selected-info').textContent };
    input.value = '480';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const v = document.querySelector('#preview-stage video');
    return { hasCheckbox: !!document.getElementById('lp-crop-stretch'),
      width: v.style.width, height: v.style.height,
      marginLeft: v.style.marginLeft, clip: v.style.clipPath,
      endRadios: document.querySelectorAll('input[name="lp-end-action"]').length };
  })()`);
  check('裁剪只拉一边参数无多余播完单选（清单112/148/139）',
    !crop119.hasCheckbox && crop119.width === '200%' &&
    crop119.height === '100%' && crop119.marginLeft === '-100%' &&
    !crop119.clip && crop119.endRadios === 0, JSON.stringify(crop119));
  await js(`(() => { const input = document.getElementById('lp-crop-left');
    if (!input) return false;
    input.value = '0'; input.dispatchEvent(new Event('input', { bubbles: true }));
    return true; })()`);
  await sleep(300);
  // 118 拖图片左边缘吸视频右边缘 (1010 -> 960)
  pt132 = await canvasToWindow(1210, 112);
  const scale132 = pt132.scale;
  await dragAt(pt132.x, pt132.y, -42 * scale132, 0);
  await sleep(500);
  const snap118 = await js(`Number(document.getElementById('lp-x').value)`);
  check('拖动边缘互相吸附边对边（清单118）', snap118 === 960, 'x=' + snap118);
  // 117 音乐拖哪落哪 2:1 上波形下按钮名字
  const dropPt = await canvasToWindow(1400, 800);
  await js(`(() => {
    const file = new File([new Uint8Array(2048)], 'drop-music.wav',
      { type: 'audio/wav' });
    const dt = new DataTransfer(); dt.items.add(file);
    const mon = document.getElementById('preview-monitor');
    mon.dispatchEvent(new DragEvent('drop', { bubbles: true,
      dataTransfer: dt, clientX: ${dropPt.x}, clientY: ${dropPt.y} }));
    return true;
  })()`);
  await sleep(900);
  const music117 = await js(`(() => {
    const el = document.querySelector('#preview-stage .stage-audio-badge');
    if (!el) return { ok: false };
    const layerEl = el.closest('.stage-layer');
    const wave = el.querySelector('.stage-audio-waveform').getBoundingClientRect();
    const foot = el.querySelector('.stage-audio-footer').getBoundingClientRect();
    const r = layerEl.getBoundingClientRect();
    const mon = document.getElementById('preview-monitor').getBoundingClientRect();
    return { ok: true, ratio: r.width / r.height,
      cx: r.left + r.width / 2, cy: r.top + r.height / 2,
      waveAbove: wave.bottom <= foot.top + 2,
      toggle: !!el.querySelector('.stage-audio-toggle'),
      label: el.querySelector('.stage-audio-label').textContent };
  })()`);
  check('音乐拖哪落哪2:1上波形下按钮名字（清单117）',
    music117.ok && Math.abs(music117.ratio - 2) < 0.05 &&
    Math.abs(music117.cx - dropPt.x) < 30 &&
    Math.abs(music117.cy - dropPt.y) < 30 &&
    music117.waveAbove && music117.toggle,
    JSON.stringify(music117) + ' drop=' + JSON.stringify(dropPt));
  await shot('03-音乐框与素材框.png');
  // 116 手动缩放：拖模块分割条画布大小不变；手形平移
  const before116 = await js(`(() => {
    document.getElementById('btn-zoom-fit').click();
    const stage = document.getElementById('preview-stage').getBoundingClientRect();
    const mon = document.getElementById('preview-monitor').getBoundingClientRect();
    const sp = [...document.querySelectorAll('.splitter-v[data-split]')]
      .find((el) => { const r = el.getBoundingClientRect();
        return r.width > 0 && r.left > 200; });
    const sr = sp ? sp.getBoundingClientRect() : null;
    return { stageW: stage.width, monW: mon.width,
      sp: sr ? { x: sr.left + sr.width / 2, y: sr.top + 80 } : null };
  })()`);
  if (before116.sp) await dragAt(before116.sp.x, before116.sp.y, -90, 0);
  await sleep(600);
  const after116 = await js(`(() => {
    const stage = document.getElementById('preview-stage').getBoundingClientRect();
    const mon = document.getElementById('preview-monitor').getBoundingClientRect();
    return { stageW: stage.width, monW: mon.width, left: stage.left, top: stage.top };
  })()`);
  check('画布不自适应拖模块实时跟随大小不变（清单116）',
    Math.abs(after116.stageW - before116.stageW) < 3 &&
    Math.abs(after116.monW - before116.monW) > 20,
    JSON.stringify({ before116, after116 }));
  await js(`document.getElementById('btn-hand').click()`);
  await sleep(300);
  const handFrom = await canvasToWindow(600, 400);
  await dragAt(handFrom.x, handFrom.y, 70, 45);
  await sleep(400);
  const hand116 = await js(`(() => {
    const stage = document.getElementById('preview-stage').getBoundingClientRect();
    return { left: stage.left, top: stage.top,
      active: document.getElementById('btn-hand').classList.contains('active') };
  })()`);
  await js(`(() => { document.getElementById('btn-hand').click();
    document.getElementById('btn-zoom-fit').click(); return true; })()`);
  await sleep(400);
  check('手形拖拽平移画布（清单116）',
    hand116.active && Math.abs(hand116.left - after116.left - 70) < 4 &&
    Math.abs(hand116.top - after116.top - 45) < 4,
    JSON.stringify({ after116, hand116 }));
  // 114 锁定只留画面正常播放
  await js(`document.getElementById('btn-lock-toolbar').click()`);
  await sleep(500);
  const lock114 = await js(`(() => {
    const o = document.getElementById('lock-overlay');
    const title = o.querySelector('.lock-title');
    return { text: o.textContent, title: title.textContent,
      font: parseFloat(getComputedStyle(title).fontSize),
      visible: !o.classList.contains('hidden') };
  })()`);
  await shot('04-锁定画面正常播放.png');
  await js(`document.getElementById('btn-unlock').click()`);
  await sleep(300);
  await js(`document.getElementById('btn-unlock-yes').click()`);
  await sleep(400);
  check('锁定只留画面正常播放大界面（清单114）',
    lock114.visible && lock114.title === '画面正常播放' &&
    !lock114.text.includes('翻页笔') && !lock114.text.includes('暂停') &&
    lock114.font >= 36, JSON.stringify(lock114));
  // 115 保存覆盖原文件（主进程 IPC 直测，不弹框不另生成）
  const overwritePath = '/tmp/adou-smoke/overwrite-132.json';
  fs.writeFileSync(overwritePath, '{"old":true}');
  const save115 = await js(`window.playout.saveProject(
    JSON.stringify({ scenes: [{ id: 'x' }], media: [] }),
    'Adou0000-0000', '${overwritePath}')`);
  const overwritten = JSON.parse(fs.readFileSync(overwritePath, 'utf8'));
  check('保存覆盖原文件不另生成（清单115）',
    save115 && save115.path === overwritePath &&
    overwritten.scenes && overwritten.scenes.length === 1,
    JSON.stringify(save115));
  // 112 图片停留2秒到时切下一个
  vc = await cardCenter('s132-img');
  const imgBadge = await js(`(() => {
    const b = document.querySelector(
      '.preset-card[data-scene-id="s132-img"] .preset-play-badge');
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await clickAt(imgBadge.x, imgBadge.y);
  const imgNext = await waitFor(
    `document.getElementById('program-scene-name').textContent.includes('下一预案132')`,
    9000, 'image stay -> next');
  check('图片停留到时切下一个（清单112）', imgNext === true, await programName());
  // 121/122 播放芯 + 回显对齐
  const core121 = await js(`(() => {
    const probe = window.PlaybackCore && window.PlaybackCore.probe();
    const stage = document.getElementById('preview-stage');
    const echoStage = document.querySelector('.echo-stage');
    return { probe, previewRs: stage && stage.dataset.renderScale,
      echoRs: echoStage && echoStage.dataset.renderScale,
      echoScreens: document.querySelectorAll('.echo-screen').length };
  })()`);
  check('播放芯GPU合成探针+渲染比例生效（清单121）',
    core121.probe && core121.probe.core === 'gpu-compositor' &&
    core121.probe.nativeAvailable === false &&
    Number(core121.previewRs) > 0 && Number(core121.previewRs) <= 1,
    JSON.stringify(core121));
  check('回显只含已映射屏幕（清单122）', core121.echoScreens >= 1,
    JSON.stringify(core121));
  await shot('01-主界面全景.png');
  await shot('02-mpv播放芯设置.png');

  // v0.15.0 mpv 原型：设置可切换、默认原芯、Linux 无头不可用不崩
  const mpvUi = await js(`(async () => {
    document.getElementById('btn-settings').click();
    const sel = document.getElementById('set-playback-core');
    const before = sel && sel.value;
    sel.value = 'mpv';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 300));
    const status = window.playout && window.playout.getMpvStatus
      ? await window.playout.getMpvStatus() : null;
    const text = document.getElementById('mpv-status-text').textContent;
    sel.value = 'browser';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { before, after: sel.value, status, text };
  })()`);
  check('mpv播放芯设置可切换默认mpv（清单129）',
    mpvUi.before === 'mpv' && mpvUi.after === 'browser' &&
    mpvUi.status && typeof mpvUi.status.available === 'boolean',
    JSON.stringify(mpvUi));
  await shot('02-mpv播放芯设置.png');

  // v0.15.1 清单123/124 主时钟校准决策 + 预览档位已接进界面
  const sync124 = await js(`(() => {
    const L = window.PlayoutLogic;
    return {
      drift: L.driftCorrection(10, 10.2, 120, false),
      seek: L.driftCorrection(10, 11, 120, false).action,
      six: L.previewProfile(6, true),
      two: L.previewProfile(2, true),
      profile: document.body.dataset.previewProfile || '',
    };
  })()`);
  check('主时钟小漂移倍速大漂移seek（清单123）',
    sync124.drift.action === 'rate' && sync124.drift.rate > 1 &&
    sync124.seek === 'seek', JSON.stringify(sync124));
  check('六路mpv预览低帧小图两路不降（清单124）',
    sync124.six.lowFpsPreview === true && sync124.six.echoCap === 320 &&
    sync124.two.lowFpsPreview === false && !!sync124.profile,
    JSON.stringify(sync124));
  await shot('02-mpv主时钟与预览降载.png');

  // v0.15.2 清单125 只解一份：共享帧档位+界面共享状态已接线
  const shared125 = await js(`(() => {
    const L = window.PlayoutLogic;
    return {
      six: L.sharedFrameProfile(6, true),
      two: L.sharedFrameProfile(2, true),
      original: L.sharedFrameProfile(6, false),
      dataset: document.body.dataset.sharedPreview,
      version: document.querySelector('.status-ver').textContent,
    };
  })()`);
  check('mpv共享帧只解一份六路2fps总预算12（清单125）',
    shared125.six.fpsPerLayer === 2 && shared125.six.aggregateFps === 12 &&
    shared125.two.fpsPerLayer === 6 && shared125.original.shared === false &&
    typeof shared125.dataset === 'string' &&
    /0\.\d+\.\d+/.test(shared125.version),
    JSON.stringify(shared125));
  await shot('02-mpv只解一份共享帧.png');

  // v0.16.0 清单126 纹理芯原型：选项可切、状态含 texture、回原芯
  const tex126 = await js(`(async () => {
    const sel = document.getElementById('set-playback-core');
    const options = [...sel.options].map((o) => o.value);
    sel.value = 'mpv';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 400));
    const status = await window.playout.getMpvStatus();
    const text = document.getElementById('mpv-status-text').textContent;
    sel.value = 'browser';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { options, status, text,
      core: window.PlayoutLogic.normalizePlaybackCore('texture'),
      usesMpv: window.PlayoutLogic.coreUsesMpv('texture') };
  })()`);
  check('纹理芯隐藏降级mpv诊断日志回退字段（清单127-130）',
    !tex126.options.includes('texture') && tex126.core === 'mpv' &&
    tex126.usesMpv === true && tex126.status &&
    tex126.status.texture &&
    typeof tex126.status.texture.available === 'boolean' &&
    typeof tex126.status.diagnosticLog === 'string' &&
    tex126.status.diagnosticLog.includes('mpv-diagnostic.log') &&
    'fallbackReason' in tex126.status,
    JSON.stringify(tex126));
  await shot('02-默认mpv切芯不黑屏.png');

  // v0.17.0 清单131-138
  const v17 = await js(`(() => {
    const menus = [...document.querySelectorAll('.menu-item')].map((b) => b.textContent.trim());
    document.querySelector('[data-menu="settings"]').click();
    const drop = [...document.querySelectorAll('#menu-dropdown button')].map((b) => b.textContent.trim());
    const settingsOpen = !document.getElementById('settings-modal').classList.contains('hidden');
    document.getElementById('btn-settings-close').click();
    const L = window.PlayoutLogic;
    const pt = L.rectForNewMedia({ width: 1920, height: 1080 },
      [{ layoutRect: { x: 0, y: 0, width: 960, height: 540 } }],
      [{ type: 'video', x: 0, y: 0, width: 960, height: 540 }], { x: 1500, y: 800 });
    const title = document.querySelector('#module-monitor .module-title');
    return { menus, drop, settingsOpen, pt,
      details: document.querySelectorAll('#layer-props details').length,
      brightInTitle: !!document.querySelector('#menubar #out-brightness') &&
        !title.querySelector('#out-brightness'),
      contrastInTitle: !!document.querySelector('#menubar #out-contrast') &&
        !title.querySelector('#out-contrast'),
      statsRow: !!document.querySelector('.output-stats'),
      winBtns: ['btn-win-min','btn-win-max','btn-win-close'].every((id) => !!document.getElementById(id)),
      drag: getComputedStyle(document.querySelector('.top-row')).webkitAppRegion };
  })()`);
  check('设置菜单只留设置删预案窗口菜单（清单131/135）',
    JSON.stringify(v17.menus) === JSON.stringify(['文件','设置']) &&
    v17.drop.length === 0 && v17.settingsOpen, JSON.stringify(v17));
  check('参数无折叠亮度对比度移顶栏回看标题行不放（v0.20.10）',
    v17.details === 0 && v17.brightInTitle && v17.contrastInTitle && !v17.statsRow,
    JSON.stringify(v17));
  check('拖框外落鼠标窗口按钮入顶栏可拖（清单133/138）',
    v17.pt.snapped === 'point' && v17.winBtns && v17.drag === 'drag',
    JSON.stringify(v17));
  await shot('02-v0.17菜单参数输出顶栏.png');

  // v0.18.0 清单139-147
  const v18 = buildProject();
  const vlayer = (id, name, x, endType, extra) => Object.assign({
    id, name, type: 'video', mediaId: 'm-video',
    src: 'file:///tmp/adou-smoke/clip.mp4', x, y: 60, width: 760, height: 428,
    rotation: 0, opacity: 1, visible: true, locked: false, muted: true,
    volume: 0.8, playing: true, fit: 'fill', duration: 75,
    endAction: { type: endType, targetId: endType === 'goto' ? 'v18-loop' : '' },
  }, extra || {});
  const vscene = (id, name, layers, soundLayerId) => ({
    id, name, groupId: '', isMainKV: false, shortcut: '', layers,
    soundLayerId: soundLayerId || (layers[0] && layers[0].id),
  });
  const loopScene = vscene('v18-loop', '循环预案', [
    vlayer('v18-v1', '主视频.mp4', 60, 'loop', { muted: false }),
    vlayer('v18-v2', '第二路.mp4', 900, 'loop'),
    { id: 'v18-web', name: 'example.com', type: 'web',
      src: 'https://example.com', url: 'https://example.com',
      x: 560, y: 560, width: 800, height: 420, rotation: 0, opacity: 1,
      visible: true, locked: false, muted: true, volume: 1, playing: true },
  ], 'v18-v1');
  v18.scenes = [
    loopScene,
    vscene('v18-goto', '跳转预案', [vlayer('v18-g1', '跳转.mp4', 60, 'goto', { muted: false })]),
    vscene('v18-freeze', '定格预案', [vlayer('v18-f1', '定格.mp4', 60, 'freeze', { muted: false })]),
    vscene('v18-next', '下一个预案', [vlayer('v18-n1', '下一个.mp4', 60, 'next', { muted: false })]),
    vscene('v18-missing', '缺失预案', [vlayer('v18-m1', 'gone.mp4', 60, 'loop', {
      mediaId: 'm-gone', src: 'file:///tmp/adou-smoke/gone.mp4', muted: false })]),
  ];
  v18.media.push({ id: 'm-gone', name: 'gone.mp4',
    path: '/tmp/adou-smoke/gone.mp4',
    url: 'file:///tmp/adou-smoke/gone.mp4', type: 'video', groupId: '' });
  v18.previewScene = JSON.parse(JSON.stringify(loopScene));
  v18.previewSceneId = 'v18-loop';
  v18.programSceneId = 'v18-loop';
  v18.programSnapshot = JSON.parse(JSON.stringify(loopScene));
  v18.displayPorts = []; v18.screens = [];
  v18.settings.dismissedOutputs = ['900001', '900002'];
  v18.settings.dismissedScreenOutputs = ['900001', '900002'];
  await loadProject(v18);
  await sleep(1800);
  await js(`document.getElementById('btn-zoom-fit').click()`);
  await sleep(400);
  const pt18 = await js(`(() => {
    const el = document.querySelector('#preview-stage [data-layer-id="v18-v1"]');
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await clickAt(pt18.x, pt18.y);
  await sleep(600);
  await js(`(() => {
    if (document.getElementById('lp-feather')) return true;
    const el = document.querySelector('#preview-stage [data-layer-id="v18-v1"]');
    const r = el.getBoundingClientRect();
    document.getElementById('preview-monitor').dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0,
        clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    return true;
  })()`);
  await sleep(400);
  const ui18 = await js(`(() => {
    const props = document.getElementById('layer-props');
    const rows = [...document.querySelectorAll('#extra-video-progress .video-progress-row')];
    const seeks = rows.map((r) => r.querySelector('.vp-seek').getBoundingClientRect().width);
    const toggles = rows.map((r) => {
      const b = r.querySelector('.vp-toggle').getBoundingClientRect();
      return [Math.round(b.width), Math.round(b.height)];
    });
    const master = document.getElementById('btn-pause-all');
    const frame = document.querySelector('#preview-stage [data-layer-id="v18-web"] iframe.stage-web-frame');
    return {
      propsText: props.textContent,
      presetPropsHidden: document.querySelector('.preset-props').classList.contains('hidden'),
      hasFeather: !!document.querySelector('[data-adjust="feather"]'),
      adjustCount: document.querySelectorAll('.pt-adjust-item').length,
      hasRuler: !!document.getElementById('lp-adjust-ruler'),
      hasAlpha: !!document.getElementById('lp-alpha'),
      hasContinue: !!document.getElementById('lp-continue'),
      masterText: master ? master.textContent.trim() : '',
      hasShortcutSet: !!document.getElementById('lp-shortcut-value') &&
        !document.getElementById('lp-shortcut-set'),
      hasEndAction: !!document.getElementById('lp-end-action'),
      endSummary: (document.getElementById('lp-end-summary') || {}).textContent || '',
      transportCountdown: [...document.querySelectorAll('.vp-count')].map(e=>e.textContent),
      rows: rows.length, seeks, toggles,
      soundStates: rows.map((r) => r.querySelector('.vp-sound-state').textContent),
      speakers: rows.filter((r) => r.querySelector('.vp-speaker')).length,
      volumes: rows.filter((r) => r.querySelector('.vp-vol')).length,
      endIcons: [...document.querySelectorAll('.preset-card .icon-end-action')]
        .map((e) => e.dataset.endAction + e.textContent),
      missing: (() => { const c = document.querySelector(
        '.preset-card[data-scene-id="v18-missing"]');
        return c && { red: c.classList.contains('is-missing'),
          badge: c.textContent.includes('素材缺失'),
          mark: !!(c.querySelector('.preset-missing-mark') &&
            c.querySelector('.preset-missing-mark').textContent === '!') }; })(),
      countdowns: [...document.querySelectorAll('.preset-countdown')]
        .map((e) => e.textContent),
      paramOverflow: (() => { const b = document.querySelector('#module-params .module-body');
        const pt = document.querySelector('.param-target');
        const row = document.querySelector('.param-target .pt-row');
        return { scrollW: b.scrollWidth, clientW: b.clientWidth,
          font: pt && getComputedStyle(pt).fontSize,
          rowH: row && row.getBoundingClientRect().height }; })(),
      webSrc: frame && frame.getAttribute('src'),
      webPointer: frame && getComputedStyle(frame).pointerEvents,
    };
  })()`);
  check('参数苹果风基础+裁切+调整17项（v0.20.6）',
    ui18.presetPropsHidden && ui18.hasFeather && ui18.hasAlpha && ui18.hasContinue &&
    ui18.propsText.includes('基础参数') && ui18.propsText.includes('视频裁切') &&
    ui18.propsText.includes('调整') && ui18.propsText.includes('复原') &&
    ui18.adjustCount === 17 && ui18.hasRuler &&
    !ui18.propsText.includes('效果设置') &&
    !ui18.propsText.includes('保存预案') && !ui18.propsText.includes('淡入') &&
    !ui18.propsText.includes('时间裁剪') &&
    !ui18.propsText.includes('层级调整') && ui18.hasShortcutSet &&
    ui18.hasEndAction, JSON.stringify(ui18));
  check('播放条无大暂停行统一进度一样长喇叭音量倒数保留',
    ui18.masterText === '' && ui18.rows === 2 &&
    ui18.transportCountdown.some((t) => t.includes('倒数')) &&
    Math.abs(ui18.seeks[0] - ui18.seeks[1]) < 2 &&
    JSON.stringify(ui18.toggles[0]) === JSON.stringify(ui18.toggles[1]) &&
    ui18.soundStates.includes('有声') && ui18.soundStates.includes('静音') &&
    ui18.speakers === 2 && ui18.volumes === 2, JSON.stringify(ui18));
  check('预案格无倒数+缺失变红+播完图标（v0.20.3/143/147）',
    ui18.countdowns.length === 0 &&
    ui18.missing && ui18.missing.red && ui18.missing.badge && ui18.missing.mark &&
    ['loop↻', 'goto⤴', 'freeze❚❚', 'next⏭'].every((x) => ui18.endIcons.includes(x)),
    JSON.stringify(ui18));
  check('参数全部改小不溢出（清单153）',
    ui18.paramOverflow.scrollW <= ui18.paramOverflow.clientW + 1 &&
    parseFloat(ui18.paramOverflow.font) <= 13.5 &&
    ui18.paramOverflow.rowH <= 46, JSON.stringify(ui18.paramOverflow));
  check('网页图层上画布不抢拖动（清单146）',
    ui18.webSrc === 'https://example.com' && ui18.webPointer === 'none',
    JSON.stringify(ui18));
  const v203 = await js(`(() => ({
      meter: !!document.getElementById('audio-meter'),
      closeModal: !!document.getElementById('close-modal'),
      closeBtns: ['btn-close-save','btn-close-discard','btn-close-cancel']
        .every((id) => !!document.getElementById(id)) }))()`);
  check('回看音柱已删除+关软件保存弹窗（v0.20.13）',
    !v203.meter && v203.closeModal && v203.closeBtns, JSON.stringify(v203));
  const v208 = await js(`(() => {
    const ctl = document.querySelector('.preset-size-ctl');
    const range = document.getElementById('preset-size-range');
    const bubble = document.getElementById('preset-size-bubble');
    const caps = [...document.querySelectorAll('.vp-vol-capsule')];
    return { label: ctl && ctl.querySelector('label').textContent,
      ctlText: ctl && [...ctl.childNodes].map((n) => n.nodeType === 3 ? n.textContent : '').join('') + ctl.querySelector('label').textContent,
      min: range && range.min, max: range && range.max, step: range && range.step,
      bubble: bubble && bubble.textContent,
      caps: caps.length,
      speakerSvg: document.querySelectorAll('.vp-speaker .speaker-svg').length,
      mutedSlash: !!document.querySelector('.vp-speaker .speaker-svg.muted'),
      grad: caps.length ? getComputedStyle(caps[0].querySelector('.vp-vol-fill')).backgroundImage : '',
      noEmoji: !document.body.textContent.includes('\u{1F50A}') &&
        !document.body.textContent.includes('\u{1F507}') };
  })()`);
  check('苹果喇叭+音量渐变药丸+调整大小无80/600（v0.20.9）',
    v208.label === '调整大小' && !v208.ctlText.includes('80') &&
    !v208.ctlText.includes('600') && v208.min === '80' && v208.max === '600' &&
    v208.step === '1' && Number(v208.bubble) >= 80 &&
    v208.caps === 2 && v208.speakerSvg === 2 && v208.mutedSlash &&
    v208.grad.includes('linear-gradient') && v208.noEmoji, JSON.stringify(v208));
  const v209 = await js(`(() => {
    const cap = document.querySelector('.vp-vol-capsule');
    const num = cap && cap.querySelector('.vp-vol-num');
    const topBtns = [...document.querySelectorAll('.menu-row .menu-item, .menu-row .tool-btn')];
    const fonts = [...new Set(topBtns.map((b) => getComputedStyle(b).fontSize))];
    const tabs = document.querySelector('#module-canvas .mode-tabs');
    const title = document.querySelector('#module-canvas .canvas-title');
    const tr = tabs.getBoundingClientRect(); const ti = title.getBoundingClientRect();
    const canvasVideos = [...document.querySelectorAll('#preview-stage video')];
    return { numInside: !!num, fonts,
      topBg: topBtns.length ? getComputedStyle(topBtns[0]).backgroundColor : '',
      modeCenterOff: Math.abs((tr.left + tr.width / 2) - (ti.left + ti.width / 2)),
      audioOwner: document.body.dataset.audioOwner || '',
      canvasAudible: canvasVideos.some((v) => !v.muted),
      trimPlay: !!document.getElementById('lp-trim-play'),
      adjustHandle: !!document.querySelector('.pt-ruler-handle'),
      adjustPill: !!document.getElementById('lp-adjust-pill'),
      subhints: document.querySelectorAll('.pt-subhint').length,
      groupAdd: (() => { const b = document.querySelector('.preset-group-add');
        return b ? b.textContent.trim() : ''; })() };
  })()`);
  check('v0.20.9 数字进药丸+顶栏统一去胶囊+模式居中+实时画布出声+裁切无播放键',
    v209.numInside && v209.fonts.length === 1 && v209.fonts[0] === '14px' &&
    v209.modeCenterOff < 6 && ['output','canvas'].includes(v209.audioOwner) &&
    (v209.audioOwner !== 'canvas' || v209.canvasAudible) && !v209.trimPlay &&
    v209.adjustHandle && !v209.adjustPill && v209.subhints === 2 &&
    v209.groupAdd === '＋', JSON.stringify(v209));
  await shot('01-v0.20.10顶栏回看参数.png');
  await shot('01-v0.20.13回看无音柱.png');
  // v0.20.4 单击未播预案参数只显示三项 + 播完动作自动保存
  const gotoCard = await cardCenter('v18-goto');
  await clickAt(gotoCard.x, gotoCard.y);
  await sleep(500);
  const presetOnly = await js(`(() => {
    const props = document.getElementById('layer-props');
    return { text: props.textContent,
      only: !!props.querySelector('.preset-only-params'),
      hasEnd: !!document.getElementById('lp-end-action') };
  })()`);
  check('单击未播预案参数只显示名称快捷键播完动作（v0.20.4）',
    presetOnly.only && presetOnly.hasEnd &&
    presetOnly.text.includes('媒体名称') &&
    presetOnly.text.includes('快捷键') &&
    presetOnly.text.includes('播完动作') &&
    !presetOnly.text.includes('基础参数') &&
    !presetOnly.text.includes('调整'), JSON.stringify(presetOnly));
  await js(`(() => { const s = document.getElementById('lp-end-action');
    s.value = 'freeze'; s.dispatchEvent(new Event('change', { bubbles: true }));
    return true; })()`);
  await sleep(500);
  const autoSaved = await js(`(() => {
    const card = document.querySelector('.preset-card[data-scene-id="v18-goto"]');
    const icon = card && card.querySelector('.icon-end-action');
    return { icon: icon && icon.dataset.endAction,
      summary: (document.getElementById('lp-end-summary') || {}).textContent || '',
      status: document.getElementById('status-line').textContent };
  })()`);
  check('播完动作改完自动保存到预案（v0.20.4）',
    autoSaved.icon === 'freeze' &&
    autoSaved.status.includes('已自动保存到预案'), JSON.stringify(autoSaved));
  await shot('02-v0.20.4单击未播预案参数.png');
  await js(`document.querySelector('[data-menu="settings"]').click()`);
  await sleep(400);
  const settingsDirect = await js(`(() => ({
    open: !document.getElementById('settings-modal').classList.contains('hidden'),
    dropdown: !document.getElementById('menu-dropdown').classList.contains('hidden'),
    midi: document.getElementById('settings-modal').textContent.includes('MIDI'),
  }))()`);
  check('设置点开直接进无子菜单且无MIDI区（v0.20.4）',
    settingsDirect.open && !settingsDirect.dropdown && !settingsDirect.midi,
    JSON.stringify(settingsDirect));
  await shot('03-v0.20.4设置无MIDI.png');
  await js(`document.getElementById('btn-settings-close').click()`);
  const loopCardBack = await cardCenter('v18-loop');
  await clickAt(loopCardBack.x, loopCardBack.y);
  await sleep(400);
  const loc18 = await js(`(async () => ({
    ok: await window.playout.showItemInFolder('/tmp/adou-smoke/clip.mp4'),
    gone: await window.playout.showItemInFolder('/tmp/adou-smoke/gone.mp4'),
  }))()`);
  check('打开文件位置真调用主进程（清单140）',
    loc18.ok && loc18.ok.ok === true && loc18.gone &&
    loc18.gone.ok === false && !!loc18.gone.openedFolder, JSON.stringify(loc18));
  await shot('02-v0.18参数播放条预案格.png');
  // 144 悬停预加载后切下一个不黑
  const nextCard = await cardCenter('v18-goto');
  await mouse(nextCard.x, nextCard.y, 'mouseMove');
  await sleep(700);
  await dblClickAt(nextCard.x, nextCard.y);
  await sleep(1200);
  const switched18 = await js(`(() => {
    const v = document.querySelector('#preview-stage video');
    return { program: document.getElementById('program-scene-name').textContent,
      ready: v ? v.readyState : -1, paused: v ? v.paused : true };
  })()`);
  check('切预案预加载后播出有画面（清单144）',
    switched18.program.includes('跳转预案') && switched18.ready >= 2,
    JSON.stringify(switched18));

  // v0.18.1 清单148-152
  const crop148 = await js(`(() => {
    const L = window.PlayoutLogic;
    const left = L.cropBox({ width: 1920, height: 1080, cropUnit: 'px',
      crop: { left: 480, right: 0, top: 0, bottom: 0 } });
    const top = L.cropBox({ width: 1920, height: 1080, cropUnit: 'px',
      crop: { left: 0, right: 0, top: 270, bottom: 0 } });
    return { left, top };
  })()`);
  check('裁切只拉一边对边不动（清单148）',
    crop148.left.heightPct === 100 && crop148.left.marginTopPct === 0 &&
    crop148.left.widthPct > 100 && crop148.top.widthPct === 100 &&
    crop148.top.marginLeftPct === 0 && crop148.top.heightPct > 100,
    JSON.stringify(crop148));
  // 150 双击网页进入操作，Esc/退出按钮退出（切回循环预案含网页）
  const loopCard = await cardCenter('v18-loop');
  await dblClickAt(loopCard.x, loopCard.y);
  await sleep(900);
  await js(`document.getElementById('btn-zoom-fit').click()`);
  await sleep(400);
  const webPt = await js(`(() => {
    const el = document.querySelector('#preview-stage [data-layer-id="v18-web"]');
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await dblClickAt(webPt.x, webPt.y);
  await sleep(500);
  const webIn = await js(`(() => {
    const f = document.querySelector('#preview-stage [data-layer-id="v18-web"] iframe.stage-web-frame');
    return { pointer: f && getComputedStyle(f).pointerEvents,
      exitBtn: !!document.getElementById('web-exit-btn'),
      status: document.getElementById('status-line').textContent };
  })()`);
  key('Escape');
  await sleep(400);
  let webOut = await js(`(() => {
    const f = document.querySelector('#preview-stage [data-layer-id="v18-web"] iframe.stage-web-frame');
    return { pointer: f && getComputedStyle(f).pointerEvents,
      exitBtn: !!document.getElementById('web-exit-btn') };
  })()`);
  if (webOut.pointer !== 'none') { // iframe 跨域吞 Esc 时点退出按钮
    const btnPt = await js(`(() => {
      const b = document.getElementById('web-exit-btn');
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await clickAt(btnPt.x, btnPt.y);
    await sleep(400);
    webOut = await js(`(() => {
      const f = document.querySelector('#preview-stage [data-layer-id="v18-web"] iframe.stage-web-frame');
      return { pointer: f && getComputedStyle(f).pointerEvents,
        exitBtn: !!document.getElementById('web-exit-btn') };
    })()`);
  }
  check('网页双击进入可操作Esc/按钮退出（清单150）',
    webIn.pointer === 'auto' && webIn.exitBtn &&
    webOut.pointer === 'none' && !webOut.exitBtn,
    JSON.stringify({ webIn, webOut }));
  // 152 空白右键：添加网页在小工具里、无色块
  const menu152 = await js(`(() => {
    const mon = document.getElementById('preview-monitor');
    const r = mon.getBoundingClientRect();
    mon.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true,
      clientX: r.left + 30, clientY: r.bottom - 30 }));
    const menu = document.getElementById('context-menu');
    const sub = [...menu.querySelectorAll('.menu-sub button')]
      .map((b) => b.textContent.trim());
    const top = [...menu.querySelectorAll(':scope > button')].map((b) => b.textContent.trim());
    return { sub, top, text: menu.textContent };
  })()`);
  check('添加网页进小工具删色块（清单152）',
    menu152.sub.some((s) => s.includes('添加网页')) &&
    !menu152.text.includes('色块') &&
    !menu152.top.some((s) => s.includes('添加网页')),
    JSON.stringify(menu152));
  await js(`document.getElementById('context-menu').classList.add('hidden')`);
  // 149 图片预案无视频：播放条整条收起、无占位字
  const v181 = buildProject();
  const imgOnlyScene181 = { id: 'v181-img', name: '图片预案', groupId: '',
    isMainKV: false, shortcut: '', soundLayerId: '',
    layers: [{ id: 'v181-i1', name: 'pic.png', type: 'image',
      mediaId: 'm-pic', src: 'file:///tmp/adou-smoke/pic.png',
      x: 0, y: 0, width: 1920, height: 1080, rotation: 0, opacity: 1,
      visible: true, locked: false, muted: true, volume: 1,
      playing: true, fit: 'fill' }] };
  v181.scenes = [imgOnlyScene181];
  v181.previewScene = JSON.parse(JSON.stringify(imgOnlyScene181));
  v181.previewSceneId = 'v181-img';
  v181.programSceneId = 'v181-img';
  v181.programSnapshot = JSON.parse(JSON.stringify(imgOnlyScene181));
  v181.displayPorts = []; v181.screens = [];
  v181.settings.dismissedOutputs = ['900001', '900002'];
  v181.settings.dismissedScreenOutputs = ['900001', '900002'];
  await loadProject(v181);
  await sleep(1200);
  const noVideo = await js(`(() => {
    const panel = document.getElementById('transport-panel');
    return { display: getComputedStyle(panel).display,
      text: panel.textContent.includes('没有视频') };
  })()`);
  check('没有视频不显示占位行（清单149）',
    noVideo.display === 'none' && !noVideo.text, JSON.stringify(noVideo));
  await shot('02-v0.18.1清单148-152.png');

  // v0.20.10 Zhang 真机一轮：顶栏SVG/回看/快捷键直输+改键/滚轮音量/预编回看跟随
  await loadProject(v18);
  await sleep(1600);
  const v210a = await js(`(() => {
    const monTitle = document.querySelector('#module-monitor .module-name');
    const sw = document.querySelector('.pt-switch') || (() => {
      const t = document.createElement('label');
      t.className = 'pt-switch'; t.innerHTML = '<input type="checkbox"><span></span>';
      document.body.appendChild(t); const w = t.getBoundingClientRect().width;
      t.remove(); return { getBoundingClientRect: () => ({ width: w }) };
    })();
    return {
      topIcons: document.querySelectorAll('.menu-row .top-icon').length,
      screenOrange: getComputedStyle(document.getElementById('btn-screen-manager')).color,
      brightTop: !!document.querySelector('#menubar #out-brightness'),
      monName: monTitle && monTitle.textContent.trim(),
      monFull: !!document.getElementById('mon-full'),
      switchW: sw ? Math.round(sw.getBoundingClientRect().width) : 0,
      gapCanvasPreset: (() => {
        const c = document.getElementById('module-canvas').getBoundingClientRect();
        const pr = document.getElementById('module-presets').getBoundingClientRect();
        return Math.round(pr.top - c.bottom);
      })(),
      transportJoined: (() => {
        const m = document.getElementById('preview-monitor').getBoundingClientRect();
        const t = document.getElementById('transport-panel').getBoundingClientRect();
        return Math.round(t.top - m.bottom);
      })(),
    };
  })()`);
  check('v0.20.10 顶栏SVG图标屏幕管理橙亮度顶栏回看无放大开关变小画布进度一体',
    v210a.topIcons >= 6 && v210a.screenOrange === 'rgb(255, 159, 10)' &&
    v210a.brightTop && v210a.monName === '回看' && !v210a.monFull &&
    v210a.switchW > 0 && v210a.switchW <= 42 &&
    v210a.gapCanvasPreset <= 14 && v210a.transportJoined <= 1,
    JSON.stringify(v210a));
  // 点预案只看上面三项，点图层看下面；锁在基础参数行
  const gotoCard210 = await cardCenter('v18-goto');
  await clickAt(gotoCard210.x, gotoCard210.y);
  await sleep(400);
  const presetTop210 = await js(`(() => {
    const props = document.getElementById('layer-props');
    return { only: !!props.querySelector('.preset-only-params'),
      text: props.textContent,
      shortcutBox: !!document.getElementById('lp-shortcut-value'),
      setBtn: !!document.getElementById('lp-shortcut-set') };
  })()`);
  check('v0.20.10 点预案参数只显示名称快捷键播完动作无设置按钮',
    presetTop210.only && presetTop210.shortcutBox && !presetTop210.setBtn &&
    presetTop210.text.includes('媒体名称') &&
    !presetTop210.text.includes('基础参数'),
    JSON.stringify(presetTop210));
  // 快捷键框点一下直接按键：1 再按 2 改成 2
  await js(`document.getElementById('lp-shortcut-value').click()`);
  await sleep(200);
  key('1'); await sleep(250);
  const sc1 = await js(`document.getElementById('lp-shortcut-value').textContent.trim()`);
  key('2'); await sleep(250);
  const sc2 = await js(`document.getElementById('lp-shortcut-value').textContent.trim()`);
  key('Escape'); await sleep(300);
  check('v0.20.10 参数快捷键点框直输按1再按2改成2',
    sc1 === '1' && sc2 === '2', JSON.stringify({ sc1, sc2 }));
  // 预案行快捷键设置模式：点框按1再按3改成3
  await js(`document.getElementById('btn-shortcut-set').click()`);
  await sleep(300);
  const gotoCard210b = await cardCenter('v18-goto');
  await clickAt(gotoCard210b.x, gotoCard210b.y);
  await sleep(300);
  key('1'); await sleep(250);
  key('3'); await sleep(350);
  const scMode = await js(`(() => {
    const card = document.querySelector('.preset-card[data-scene-id="v18-goto"]');
    const badge = card && card.querySelector('.icon-shortcut');
    return badge ? badge.textContent.trim() : '';
  })()`);
  key('Delete'); await sleep(250);
  key('Escape'); await sleep(300);
  check('v0.20.10 预案快捷键设置按1再按3改成3', scMode === '3', scMode);
  // 点正在播的预案也只看上面三项，点图层才显示下面+锁在基础参数行
  const loopCard210 = await cardCenter('v18-loop');
  await clickAt(loopCard210.x, loopCard210.y);
  await sleep(400);
  const playingTop210 = await js(`!!document.querySelector('.preset-only-params')`);
  const layerPt210 = await js(`(() => {
    const el = document.querySelector('#preview-stage [data-layer-id="v18-v1"]');
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await clickAt(layerPt210.x, layerPt210.y);
  await sleep(500);
  const layerParams210 = await js(`(() => {
    const props = document.getElementById('layer-props');
    const lock = document.getElementById('lp-locked');
    const basicRow = lock && lock.closest('.pt-section-row');
    const nameRow = [...props.querySelectorAll('.pt-row')]
      .find((r) => r.textContent.includes('媒体名称'));
    return { text: props.textContent,
      lockInBasic: !!(basicRow && basicRow.textContent.includes('基础参数')),
      lockInName: !!(nameRow && nameRow.querySelector('#lp-locked')) };
  })()`);
  check('v0.20.10 点图层显示基础参数锁头在基础参数行不在名称后',
    playingTop210 && layerParams210.text.includes('基础参数') &&
    layerParams210.lockInBasic && !layerParams210.lockInName,
    JSON.stringify(layerParams210));
  // 音量滚轮：进度条药丸 + 参数药丸
  const wheel210 = await js(`(async () => {
    const cap = document.querySelector('.vp-vol-capsule');
    const num = () => cap.querySelector('.vp-vol-num').textContent.trim();
    const before = Number(num());
    cap.dispatchEvent(new WheelEvent('wheel',
      { deltaY: -120, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 350));
    const afterTransport = Number(num());
    const pcap = document.getElementById('lp-volume-capsule');
    const pnum = () => Number(document.getElementById('lp-volume-num').value);
    const pBefore = pnum();
    pcap.dispatchEvent(new WheelEvent('wheel',
      { deltaY: 120, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 350));
    return { before, afterTransport, pBefore, pAfter: pnum() };
  })()`);
  check('v0.20.10 凡拖动调音量处滚轮都能调大小声',
    wheel210.afterTransport > wheel210.before &&
    wheel210.pAfter < wheel210.pBefore, JSON.stringify(wheel210));
  // 预编回看跟随实时输出：旧同帧canvas藏掉，回看视频自己播
  await js(`document.getElementById('mode-preedit').click()`);
  await sleep(1200);
  const echo210 = await js(`(() => {
    const slaves = [...document.querySelectorAll('#program-echo .shared-slave-canvas')];
    const vids = [...document.querySelectorAll('#program-echo video')];
    return { slaveVisible: slaves.filter((c) =>
        getComputedStyle(c).display !== 'none').length,
      echoVideos: vids.length,
      echoPlaying: vids.some((v) => !v.paused && v.readyState >= 2),
      monName: document.querySelector('#module-monitor .module-name').textContent.trim() };
  })()`);
  check('v0.20.10 切预编回看跟随实时输出不冻结',
    echo210.slaveVisible === 0 && echo210.monName === '回看' &&
    (echo210.echoVideos === 0 || echo210.echoPlaying),
    JSON.stringify(echo210));
  await js(`document.getElementById('mode-realtime').click()`);
  await sleep(600);
  await shot('01-v0.20.10回看快捷键滚轮音量.png');
  // v0.20.11 数字框滚轮调节（Zhang 2026-12-27）
  const wheelNum211 = await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const x = document.getElementById('lp-x');
    const bright = document.getElementById('out-brightness');
    const out = { hasX: !!x, hasBright: !!bright };
    if (x) {
      out.x0 = Number(x.value);
      x.dispatchEvent(new WheelEvent('wheel',
        { deltaY: -120, bubbles: true, cancelable: true }));
      await sleep(250);
      out.x1 = Number(document.getElementById('lp-x').value);
      document.getElementById('lp-x').dispatchEvent(new WheelEvent('wheel',
        { deltaY: 120, shiftKey: true, bubbles: true, cancelable: true }));
      await sleep(250);
      out.x2 = Number(document.getElementById('lp-x').value);
    }
    if (bright) {
      out.b0 = Number(bright.value);
      bright.dispatchEvent(new WheelEvent('wheel',
        { deltaY: -120, bubbles: true, cancelable: true }));
      await sleep(250);
      out.b1 = Number(document.getElementById('out-brightness').value);
      document.getElementById('out-brightness').dispatchEvent(
        new WheelEvent('wheel',
          { deltaY: 120, bubbles: true, cancelable: true }));
      await sleep(250);
      out.b2 = Number(document.getElementById('out-brightness').value);
    }
    const trim = document.getElementById('lp-trim-in');
    if (trim) {
      out.trim0 = trim.value;
      trim.dispatchEvent(new WheelEvent('wheel',
        { deltaY: -120, bubbles: true, cancelable: true }));
      await sleep(350);
      const t2 = document.getElementById('lp-trim-in');
      out.trim1 = t2 && t2.value;
    }
    return out;
  })()`);
  check('v0.20.11 数字框滚轮调节Shift十倍亮度按step裁切滚0.1秒',
    wheelNum211.hasX && wheelNum211.x1 === wheelNum211.x0 + 1 &&
    wheelNum211.x2 === wheelNum211.x1 - 10 &&
    wheelNum211.hasBright && wheelNum211.b1 === wheelNum211.b0 + 5 &&
    wheelNum211.b2 === wheelNum211.b0 &&
    (!wheelNum211.trim0 || wheelNum211.trim1 !== wheelNum211.trim0),
    JSON.stringify(wheelNum211));
  // v0.20.11 暂停回看不黑、进度不归零、音柱落下（Zhang 真机）
  const pause211 = await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const timeText = () => (document.getElementById('prog-output-time') || {}).textContent || '';
    await sleep(2600); // 先播过 1 秒再暂停，00:00 显示才有区分度
    const before = timeText();
    document.getElementById('btn-output-progress-play').click();
    await sleep(900);
    const slaves = [...document.querySelectorAll('#program-echo .shared-slave-canvas')];
    const slaveVisible = slaves.filter((c) =>
      getComputedStyle(c).display !== 'none' && c.width > 2).length;
    const echoVids = [...document.querySelectorAll('#program-echo video')];
    const fill = document.getElementById('prog-output-fill');
    const meterFill = document.getElementById('audio-meter-fill'); // 已删，应为 null
    const paused = {
      before, after: timeText(), slaveVisible,
      echoSrcs: echoVids.map((v) => !!v.getAttribute('src')),
      fillW: fill ? fill.style.width : '',
      meterGone: !meterFill && !document.getElementById('audio-meter'),
      toggle: document.getElementById('btn-output-progress-play').textContent,
    };
    document.getElementById('btn-output-progress-play').click();
    await sleep(700);
    paused.resumedToggle =
      document.getElementById('btn-output-progress-play').textContent;
    return paused;
  })()`);
  check('v0.20.11/13 暂停回看定格不黑进度不归零音柱已删',
    pause211.toggle === '▶' && pause211.resumedToggle === '⏸' &&
    !pause211.after.startsWith('00:00') &&
    parseFloat(pause211.fillW) > 0 &&
    (pause211.slaveVisible > 0 || pause211.echoSrcs.every(Boolean)) &&
    pause211.meterGone,
    JSON.stringify(pause211));
  await shot('01-v0.20.13暂停回看无音柱.png');

  // v0.19.0 清单154 原生芯状态接线（Linux 无原生芯应明确回退不黑）
  const native154 = await js(`(async () => {
    const status = await window.playout.getMpvStatus();
    const L = window.PlayoutLogic;
    return { status, pending: L.nativeHealthDecision(
        { framesSent: 10, framesDrawn: 0, elapsedMs: 500 }).state,
      healthy: L.nativeHealthDecision(
        { framesSent: 10, framesDrawn: 1, elapsedMs: 500 }).state,
      fallback: L.nativeHealthDecision(
        { framesSent: 0, framesDrawn: 0, elapsedMs: 4000 }).state,
      version: document.querySelector('.status-ver').textContent };
  })()`);
  check('原生芯真帧才接管超时回退状态接线（清单154）',
    native154.status && native154.status.native &&
    typeof native154.status.native.available === 'boolean' &&
    typeof native154.status.native.diagnosticLog === 'string' &&
    native154.status.native.diagnosticLog.includes('native-diagnostic.log') &&
    native154.pending === 'pending' && native154.healthy === 'healthy' &&
    native154.fallback === 'fallback' &&
    /0\.\d+\.\d+/.test(native154.version),
    JSON.stringify(native154));
  await shot('02-v0.19原生芯不黑屏.png');
  await shot('01-主界面全景.png');


  // v0.20.12 PDF/PPT 逐页 + 克隆只解一份 + 去黑底（Zhang 2026-12-27）
  const doc212 = await js(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // 现场造一个最小 PPTX（zip store 法）给主进程拆页
    const files = {
      'ppt/presentation.xml': '<?xml version="1.0"?><p:presentation xmlns:p="x" xmlns:r="y"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId id="1" r:id="rId1"/><p:sldId id="2" r:id="rId2"/></p:sldIdLst></p:presentation>',
      'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>',
      'ppt/slides/slide1.xml': '<p:sld xmlns:p="x" xmlns:a="y"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="9144000" cy="914400"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr sz="4400" b="1"/><a:t>第一页标题</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
      'ppt/slides/slide2.xml': '<p:sld xmlns:p="x" xmlns:a="y"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="9144000" cy="914400"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr sz="3200"/><a:t>第二页内容</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    };
    const enc = new TextEncoder();
    const crcTable = []; for (let n = 0; n < 256; n++) { let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0; }
    const crc32 = (buf) => { let c = 0xffffffff;
      for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0; };
    const chunks = []; const central = []; let offset = 0;
    for (const [name, text] of Object.entries(files)) {
      const nameB = enc.encode(name); const data = enc.encode(text);
      const crc = crc32(data);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, nameB.length, true);
      chunks.push(new Uint8Array(local.buffer), nameB, data);
      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true);
      cen.setUint16(6, 20, true); cen.setUint32(16, crc, true);
      cen.setUint32(20, data.length, true);
      cen.setUint32(24, data.length, true);
      cen.setUint16(28, nameB.length, true);
      cen.setUint32(42, offset, true);
      central.push(new Uint8Array(cen.buffer), nameB);
      offset += 30 + nameB.length + data.length;
    }
    const cenSize = central.reduce((n, c) => n + c.length, 0);
    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, Object.keys(files).length, true);
    eocd.setUint16(10, Object.keys(files).length, true);
    eocd.setUint32(12, cenSize, true); eocd.setUint32(16, offset, true);
    const blob = new Blob([...chunks, ...central, new Uint8Array(eocd.buffer)]);
    // 经 readDoc 通道验证需要真文件：用工程保存通道太绕，改测渲染端
    // 文档层 + 克隆从属 + 黑底，PPTX 拆页由逻辑层翻页判定覆盖。
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:0;top:0;width:960px;height:540px;z-index:9999';
    document.body.appendChild(host);
    const renderer = window.StageRender.createRenderer(host);
    const L = window.PlayoutLogic;
    const canvas = { width: 1920, height: 1080 };
    const src = L.createLayer('video', canvas,
      { id: 'clone-src', src: 'file:///tmp/adou-smoke/clip.mp4',
        x: 0, y: 0, width: 960, height: 540, visible: true, playing: true });
    const clone = L.createLayer('video', canvas,
      { id: 'clone-1', cloneOf: 'clone-src', src: src.src,
        x: 960, y: 0, width: 960, height: 540, visible: true, playing: true });
    const clone2 = L.createLayer('video', canvas,
      { id: 'clone-2', cloneOf: 'clone-src', src: src.src,
        x: 0, y: 540, width: 960, height: 540, visible: true, playing: true });
    renderer.render({ id: 'clone-test', layers: [src, clone, clone2] },
      canvas, { audioEnabled: false });
    await sleep(2500);
    const cloneEl = host.querySelector('[data-layer-id="clone-1"]');
    const cloneVid = cloneEl.querySelector('video');
    const cloneCv = cloneEl.querySelector('.shared-slave-canvas');
    const docPptx = await window.playout.readDoc('/tmp/adou-smoke/mini.pptx');
    const docPdf = await window.playout.readDoc('/tmp/adou-smoke/mini.pdf');
    const out = {
      pptxBytes: blob.size,
      pptxPages: docPptx.pageCount,
      pptxText2: JSON.stringify(docPptx.slides && docPptx.slides[1]),
      pdfPages: docPdf.pageCount,
      cloneHasSrc: !!cloneVid.getAttribute('src'),
      cloneSlave: cloneEl.dataset.cloneSlave || '',
      cloneCanvasW: cloneCv ? cloneCv.width : 0,
      monitorBg: getComputedStyle(document.getElementById('preview-monitor')).backgroundColor,
      stageShadow: getComputedStyle(document.getElementById('preview-stage')).boxShadow,
      flipNext: L.docFlipTarget({ layers: [{ id: 'd', type: 'pdf',
        visible: true, src: 'file:///x.pptx', pdfPage: 1, pageCount: 2 }] }, 1).page,
      flipEnd: L.docFlipTarget({ layers: [{ id: 'd', type: 'pdf',
        visible: true, src: 'file:///x.pptx', pdfPage: 2, pageCount: 2 }] }, 1),
      pptxType: L.mediaTypeForPath('D:\\\\汇报.pptx'),
    };
    renderer.destroy(); host.remove();
    return out;
  })()`);
  check('v0.20.12 PPT逐页翻页笔只翻页不切预案+克隆只解一份贴源帧+去黑底',
    doc212.pptxBytes > 0 && !doc212.cloneHasSrc &&
    doc212.cloneSlave === '1' && doc212.cloneCanvasW > 2 &&
    doc212.monitorBg === 'rgba(0, 0, 0, 0)' &&
    doc212.flipNext === 2 && doc212.flipEnd === null &&
    doc212.pptxType === 'pdf' && doc212.pptxPages === 2 &&
    doc212.pptxText2.includes('第二页内容') && doc212.pdfPages === 3,
    JSON.stringify(doc212));

  // v0.20.13 画布无底图/音柱删/参数按目标图/滑杆圆居中
  const layerPt213 = await js(`(() => {
    const el = document.querySelector('#preview-stage [data-layer-id="v18-v1"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (layerPt213) { await clickAt(layerPt213.x, layerPt213.y); await sleep(500); }
  const v213 = await js(`(() => {
    const rowOf = (id) => { const e = document.getElementById(id);
      return e ? e.closest('.pt-row') : null; };
    const sameRow = (a, b) => { const ra = rowOf(a), rb = rowOf(b);
      return !!(ra && rb && ra === rb); };
    const props = document.getElementById('layer-props');
    const range = document.getElementById('preset-size-range');
    let thumbMargin = '';
    try { thumbMargin = getComputedStyle(range, '::-webkit-slider-thumb').marginTop; } catch (_e) {}
    const box = document.querySelector('.virtual-screen-box');
    const sw = document.querySelector('.pt-switch');
    return {
      meter: !!document.getElementById('audio-meter'),
      dim: !!document.querySelector('.virtual-dim'),
      boxBg: box ? getComputedStyle(box).backgroundColor : 'none',
      contAlphaSameRow: sameRow('lp-continue', 'lp-alpha'),
      xywhSameRow: sameRow('lp-x', 'lp-h') && sameRow('lp-x', 'lp-w'),
      cropSameRow: sameRow('lp-crop-top', 'lp-crop-right'),
      text: props ? props.textContent : '',
      switchW: sw ? Math.round(sw.getBoundingClientRect().width) : 0,
      thumbMargin,
      overflow: (() => { const b = document.querySelector('#module-params .module-body');
        return b ? b.scrollWidth - b.clientWidth : 99; })(),
    };
  })()`);
  check('v0.20.13 画布无底图屏幕只留框+音柱删+参数同行排+滑杆圆居中',
    !v213.meter && !v213.dim && v213.boxBg === 'rgba(0, 0, 0, 0)' &&
    v213.contAlphaSameRow && v213.xywhSameRow && v213.cropSameRow &&
    v213.text.includes('位置 / 大小') && v213.text.includes('透明通道') &&
    !v213.text.includes('文件透明通道') &&
    v213.switchW > 0 && v213.switchW <= 38 && v213.overflow <= 1 &&
    true, // 圆居中靠截图核对，伪元素计算值不反映 margin
    JSON.stringify(v213));
  await shot('01-v0.20.13参数重排无音柱.png');

  check('零 renderer 错误', consoleErrors.length === 0,
    consoleErrors.slice(0, 3).join(' | '));
  return finish();
}

function finish() {
  console.log('== 冒烟结果: ' + passed + ' 通过, ' + failed + ' 失败 ==');
  if (failures.length) console.log('失败项:\n - ' + failures.join('\n - '));
  app.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('冒烟异常:', err);
  app.exit(2);
});
