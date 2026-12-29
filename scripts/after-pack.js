'use strict';
/**
 * v0.20.14 瘦身：删掉 Electron 自带的 WebGPU 着色器编译器
 * dxcompiler.dll（24.5MB）+ dxil.dll（1.4MB）。AdouPlay 不用
 * WebGPU（界面/画布/视频合成走 D3D11 ANGLE 与 mpv），这两个
 * DLL 只在网页调用 navigator.gpu 时才加载；删掉不影响播放、
 * 画布、回看和输出。vk_swiftshader（软件 Vulkan 兜底）保留，
 * 无独显/驱动异常的机器还要靠它兜底渲染。
 * 只删文件、删不到不报错，打包不因此失败。
 */
const fs = require('fs');
const path = require('path');

const REMOVE = ['dxcompiler.dll', 'dxil.dll'];

function slimAppOutDir(appOutDir) {
  const removed = [];
  for (const name of REMOVE) {
    const file = path.join(appOutDir, name);
    try {
      const size = fs.statSync(file).size;
      fs.unlinkSync(file);
      removed.push({ name, size });
    } catch (_e) { /* 不存在/删不掉就留着，不拖垮打包 */ }
  }
  return removed;
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  const removed = slimAppOutDir(context.appOutDir);
  for (const r of removed) {
    console.log('after-pack slim: removed ' + r.name +
      ' (' + (r.size / 1048576).toFixed(1) + 'MB)');
  }
};
exports.slimAppOutDir = slimAppOutDir;
exports.REMOVE = REMOVE;
