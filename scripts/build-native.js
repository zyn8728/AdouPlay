'use strict';
/* 清单154 编译原生 libmpv addon（Windows CI / 本机 VS 均可）。
   用 Electron 头文件编 Node-API addon，产物
   native/libmpv-addon/build/Release/adouplay_libmpv.node */
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const electronVersion = String(pkg.devDependencies.electron).replace(/^[^\d]*/, '');
const addonDir = path.join(root, 'native', 'libmpv-addon');
const nodeGyp = path.join(root, 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
const args = [
  nodeGyp, 'rebuild',
  '--target=' + electronVersion,
  '--arch=x64',
  '--dist-url=https://electronjs.org/headers',
  '--directory=' + addonDir,
];
console.log('build native addon for Electron', electronVersion);
const r = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: root });
if (r.status !== 0) process.exit(r.status || 1);
const out = path.join(addonDir, 'build', 'Release', 'adouplay_libmpv.node');
if (!fs.existsSync(out)) {
  console.error('addon output missing:', out);
  process.exit(1);
}
console.log('addon ok:', out, fs.statSync(out).size, 'bytes');
