# AdouPlay 第三方组件与许可证说明

AdouPlay 本体以 MIT 许可证发布（见随包 `LICENSE-AdouPlay.txt`），
可自由商用。安装包内含的第三方组件各自按其许可证分发：

## mpv（resources/mpv/mpv.exe）— GPLv3，独立进程

- 未修改的预编译构建，以独立进程方式运行，通过 JSON IPC
  命名管道控制；AdouPlay 本体不链接 mpv 代码，两者是聚合分发。
- 来源、版本、校验和与对应源码获取地址见
  `resources/mpv/LICENSES.md`；GPLv3 全文见
  `resources/mpv/GPL-3.0.txt`。
- 其中 FFmpeg 同为 GPL 构建，对应源码见 LICENSES.md 链接。
- 删除 `resources/mpv` 目录即完全移除该播放芯，软件自动
  回退浏览器核心播放。

## Electron / Chromium — MIT / BSD 等

- 界面外壳为 Electron（MIT），内含 Chromium。
- 全部第三方许可证文本见安装目录根部的
  `LICENSE.electron.txt` 与 `LICENSES.chromium.html`，随包保留，
  请勿删除。

## 说明

- 本说明不构成法律意见；正式商用分发前建议由法务复核
  GPL 聚合分发与源码提供义务（对应版本源码链接已在
  LICENSES.md 中给出并随包分发）。
- 安装包目前未做代码签名，Windows SmartScreen 会提示
  「更多信息 → 仍要运行」；商用分发建议购买代码签名证书。
