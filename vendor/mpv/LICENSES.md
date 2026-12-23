# mpv 播放芯（原型）来源与许可证

- 文件：`mpv.exe`（未修改的预编译构建，独立进程 sidecar，
  通过 JSON IPC 命名管道控制，与 AdouPlay 本体聚合分发）
- 来源：zhongfly/mpv-winbuild GitHub Actions 构建
  - Release：`2026-12-22-af4a2cd749`
  - 资产：`mpv-x86_64-20261222-git-af4a2cd749.7z`（34,571,591 字节）
  - 资产 SHA-256：
    `93584f556cecc8b1eeeb48dacbc54b755bcfe04c7c6763b3b215c111fec3742a`
    （与该 Release 的 sha256.txt 一致，已核对）
  - `mpv.exe` 大小 124,798,976 字节，SHA-256：
    `2ed91176c4f4b173b0163b61e74448cb3d67515718d9539e3e4e0bcc9cb18f87`
  - 下载：https://github.com/zhongfly/mpv-winbuild/releases/tag/2026-12-22-af4a2cd749
- 许可证：该 mpv.exe 为 GPL 构建（mpv GPLv2+ / FFmpeg GPL），
  按 GPLv3 条款分发。对应源码：
  - mpv：https://github.com/mpv-player/mpv （commit af4a2cd749 起）
  - FFmpeg：https://github.com/FFmpeg/FFmpeg
  - 构建脚本：https://github.com/zhongfly/mpv-winbuild
  - GPLv3 全文：https://www.gnu.org/licenses/gpl-3.0.txt
- 说明：AdouPlay 本体不链接 mpv 代码，仅以独立进程方式调用；
  删除本目录即完全移除 mpv 芯，软件回原芯。正式版计划评估
  LGPL libmpv（同源 `mpv-dev-lgpl-x86_64` 构建，DLL 62MB）
  + 原生纹理合成，届时不再带 GPL 进程。
