# libmpv 共享纹理芯来源与许可证

- 文件：`libmpv-2.dll`（未修改的 LGPL 预编译构建，动态加载）
- 来源：zhongfly/mpv-winbuild GitHub Actions 构建
  - Release：`2026-12-30-26d96d4092`
  - 资产：`mpv-dev-lgpl-x86_64-20261230-git-26d96d4092.7z`
  - 资产 SHA-256：`4b219e4d25a2fb6b2e343147d5a96d715740b2a394b25297de8ff212dc10153f`（已与 release sha256.txt 核对）
  - `libmpv-2.dll` 大小 104217600 字节，SHA-256：`73e2bed56a220a20f7e15648f147641154df8e3984e80becdad04eb7da2349cd`
  - 下载：https://github.com/zhongfly/mpv-winbuild/releases/tag/2026-12-30-26d96d4092
- 许可证：LGPL 构建（mpv LGPLv2.1+ / FFmpeg LGPL），按 LGPL 条款分发。
  对应源码：mpv https://github.com/mpv-player/mpv ，
  FFmpeg https://github.com/FFmpeg/FFmpeg ，
  构建脚本 https://github.com/zhongfly/mpv-winbuild ，
  LGPL 全文 https://www.gnu.org/licenses/lgpl-3.0.txt
- 用途：主软件唯一的 MPV 芯。真共享纹理（D3D11 render API 渲染进
  一张纹理，显示器与画布同帧呈现）。包内没有 mpv.exe，只留这一份。
