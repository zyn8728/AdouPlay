'use strict';
/**
 * 把 build/icon.ico 真嵌入 Windows exe 的 PE 资源（RT_GROUP_ICON），
 * 并把版本信息改成 AdouPlay。Linux 上没有 wine 跑不了 rcedit，
 * 用纯 JS 的 resedit 改资源；electron-builder 仍 signAndEditExecutable:false
 * （未签名），打包后跑本脚本再重新压缩 zip。
 *
 * 用法:
 *   node tools/embed-icon.js <exe路径>            嵌入图标+版本信息
 *   node tools/embed-icon.js --verify <exe路径>   只读校验图标资源
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PELibrary = require('pe-library');
const ResEdit = require('resedit');

const VERSION = require('../package.json').version.split('.').map(Number).concat(0).slice(0, 4);

function iconSummary(entries) {
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(entries);
  // RT_ICON = type 3，实际图标数据条目
  const iconEntries = entries.filter((e) => e.type === 3);
  return {
    groups: groups.map((g) => ({
      id: g.id, lang: g.lang,
      icons: (g.icons || []).map((icon) => ({
        width: icon.width, height: icon.height,
        dataSize: icon.dataSize, iconID: icon.iconID,
      })),
    })),
    iconData: iconEntries.map((e) => {
      const buf = Buffer.from(e.bin);
      return {
        id: e.id, lang: e.lang, bytes: buf.length,
        sha256: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16),
        isPng: buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50,
      };
    }),
  };
}

function main() {
  const args = process.argv.slice(2);
  const verifyOnly = args[0] === '--verify';
  const exePath = verifyOnly ? args[1] : args[0];
  if (!exePath) {
    console.error('用法: node tools/embed-icon.js [--verify] <exe路径>');
    process.exit(2);
  }
  const data = fs.readFileSync(exePath);
  const exe = PELibrary.NtExecutable.from(data, { ignoreCert: true });
  const res = PELibrary.NtExecutableResource.from(exe);

  if (verifyOnly) {
    const summary = iconSummary(res.entries);
    const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
    let strings = {};
    if (viList.length) {
      try {
        strings = viList[0].getStringValues({ lang: 1033, codepage: 1200 }) || {};
      } catch (_e) { strings = {}; }
    }
    console.log(JSON.stringify({ iconGroups: summary, versionStrings: strings }, null, 2));
    const total = summary.iconData.length;
    if (!total) { console.error('FAIL: exe 里没有图标资源'); process.exit(1); }
    return;
  }

  const icoPath = path.join(__dirname, '..', 'build', 'icon.ico');
  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const groupId = groups.length ? groups[0].id : 1;
  const lang = groups.length ? groups[0].lang : 1033;
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries, groupId, lang, iconFile.icons.map((item) => item.data));

  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (viList.length) {
    const vi = viList[0];
    vi.setFileVersion(VERSION[0], VERSION[1], VERSION[2], VERSION[3], 1033);
    vi.setProductVersion(VERSION[0], VERSION[1], VERSION[2], VERSION[3], 1033);
    vi.setStringValues({ lang: 1033, codepage: 1200 }, {
      FileDescription: 'AdouPlay',
      ProductName: 'AdouPlay',
      InternalName: 'AdouPlay',
      OriginalFilename: 'AdouPlay.exe',
      CompanyName: 'AdouPlay',
      FileVersion: VERSION.slice(0, 3).join('.'),
      ProductVersion: VERSION.slice(0, 3).join('.'),
    });
    vi.outputToResourceEntries(res.entries);
  }

  res.outputResource(exe);
  const out = Buffer.from(exe.generate());
  const tmp = exePath + '.tmp';
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, exePath);
  console.log('图标已嵌入: ' + exePath + ' (' + out.length + ' bytes, group=' +
    groupId + ', icons=' + iconFile.icons.length + ')');
}

main();
