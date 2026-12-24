'use strict';
/* 清单154 编译原生 libmpv addon。CI 日志无权限时关键错误发 ::error:: annotation。 */
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const electronVersion = String(pkg.devDependencies.electron).replace(/^[^\d]*/, '');
const addonDir = path.join(root, 'native', 'libmpv-addon');
const nodeGyp = path.join(root, 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
const args = [nodeGyp, 'rebuild', '--target=' + electronVersion, '--arch=x64',
  '--dist-url=https://electronjs.org/headers', '--directory=' + addonDir];
function annotate(text) {
  const esc = String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.log('::error::' + esc.slice(0, 3500));
}
console.log('build native addon for Electron', electronVersion);
const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
if (r.stdout) process.stdout.write(r.stdout);
if (r.stderr) process.stderr.write(r.stderr);
if (r.status !== 0) {
  const lines = ((r.stdout || '') + '\n' + (r.stderr || '')).split(/\r?\n/)
    .filter((l) => /error|C\d{4}|LNK\d+|fatal/i.test(l));
  annotate('build:native failed: ' + (lines.slice(-25).join(' | ') || ('exit ' + r.status)));
  process.exit(r.status || 1);
}
const out = path.join(addonDir, 'build', 'Release', 'adouplay_libmpv.node');
if (!fs.existsSync(out)) { annotate('addon output missing: ' + out); process.exit(1); }
console.log('addon ok:', out, fs.statSync(out).size, 'bytes');
try {
  const dll = path.join(root, 'vendor', 'libmpv', 'libmpv-2.dll');
  if (fs.existsSync(dll)) {
    const res = require(out).probe(dll);
    console.log('probe:', JSON.stringify(res));
    if (!res.ok) annotate('probe failed: ' + JSON.stringify(res));
  } else console.log('probe skipped, no dll');
} catch (e) { annotate('probe threw: ' + ((e && e.stack) || e)); }
