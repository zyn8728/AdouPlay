# AdouPlay 原生小外壳（native-shell）— 宿主已补齐，待真机验

目标（Zhang 2026-12-29）：最省性能、播放流畅、可商用、体积小、
功能和现在一模一样。

## 先说清：为什么不是「只魔改 MPV」

MPV 是播放器内核：解码、硬解、渲染、格式全、支持采集输入。
但 AdouPlay 的画布编辑、预案、屏幕管理/映射、回看、参数面板、
PDF/PPT 逐页、网页图层、小工具（时钟/倒计时/字幕）、工程文件，
MPV 本体都没有。只改 MPV 源码等于在 C 里重写整个软件，
界面和操作不可能和现在一模一样，还要背 GPL 改版源码公开义务。

能同时满足「小 + 一模一样 + 流畅 + 商用」的路线：

```
┌─────────────────────────────────────────────────────┐
│ 原生小外壳 (C++ Win32, 几 MB)                        │
│  ├─ WebView2 (系统自带运行时) 跑现有界面代码          │
│  │    renderer/app.js+logic.js+render.js 原样复用    │
│  │    → 界面/操作/预案逻辑一模一样, 不是重画         │
│  ├─ bridge/playout-bridge.js 代替 Electron preload   │
│  └─ MPV 内核: 每视频图层一个 mpv 子窗口硬解直出      │
│       阶段1: 现有 mpv.exe --wid (行为与现在相同)     │
│       阶段2: 定制最小 LGPL libmpv + D3D11 纹理合成   │
│              一份解码喂画布/回看/输出, 预览也流畅    │
└─────────────────────────────────────────────────────┘
```

## 体积账（实测 v0.20.13 zip 内容）

| 部件 | 现在 | 原生外壳后 |
|---|---|---|
| Electron 外壳 AdouPlay.exe | 213MB | 删 |
| dxcompiler 等 Chromium 件 | ~50MB | 删 |
| 隐藏原生芯 libmpv-2.dll | 99MB | v0.20.14 已删 |
| mpv.exe | 119MB | 阶段1 保留 119MB；阶段2 换 libmpv（见下） |
| 原生外壳 + 界面代码 | — | 约 5MB（界面代码实测 0.9MB） |
| **装完合计** | **521MB**（v0.20.14 瘦身后约 386MB） | **阶段1 约 130MB；阶段2 约 40–55MB** |

阶段2 体积依据（2026-12-29 核实）：现用 mpv.exe 119MB 主要是
未 strip 符号+全功能 FFmpeg；第三方 strip 后 LGPL libmpv
（全依赖静态进 DLL）实测约 35MB；zhongfly LGPL libmpv-2.dll
未 strip 约 95MiB、7z 约 28MB。再裁 FFmpeg 长尾格式可到
18–30MB，代价是长尾格式打不开——裁不裁由 Zhang 定，
默认保格式。安装包约为装完体积的三分之一上下，
以 CI 实测为准，不承诺具体数字。

## 性能

- 输出：和现在 MPV 芯一样，硬解直出显示器，不经界面合成。
- 内存：删掉 Electron 后少一份 Chromium；WebView2 用系统
  运行时，仍是 Chromium 内核，内存不会变零——省的主要是
  磁盘体积和一份重复运行时。mpv 每路缓存已封顶 32MiB。
- 画布预览：阶段1 与现在相同（抓帧小图）；阶段2 纹理合成
  后一份解码三处同帧、预览流畅，这是多路 4K 的正解，
  需要真机验证后才算数。注：libmpv D3D11 render API 是
  mpv v0.42.0（2026-11）才新增的，很新、实战少，OpenGL/ANGLE
  作回退；克隆贴同一纹理在外壳合成层做，不重复解码；
  透明度/羽化/17 项调整在外壳 shader 做最省性能。
- 采集输入：mpv 走 FFmpeg dshow（`av://dshow:video=设备名`，
  构建需启用 libavdevice），设备枚举/低延迟调优外壳自己做，
  属新功能，阶段2 一并评估。

## 商用 / 许可证

- AdouPlay 本体 MIT；界面代码自有。
- 阶段1：mpv.exe 未修改独立进程 + JSON IPC，聚合分发，
  随包 GPLv3 全文与源码地址（现有 THIRD-PARTY-NOTICES）。
- 阶段2：LGPL 版 libmpv（Meson `-Dgpl=false`，FFmpeg 不开
  `--enable-gpl/--enable-nonfree`）动态链接 DLL：可闭源商用，
  条件是附 LGPL 文本/声明、提供该 DLL 对应 mpv+FFmpeg 源码、
  用户可替换 DLL。静态链接要提供可重链接目标文件，不做。
- 若真去改 GPL 版 MPV 源码并分发：可以收费卖，但必须公开
  整个改版源码（含加进去的界面代码），不能闭源——不走。
- 编解码专利（H.264/HEVC/AAC 等）与版权授权是两回事，
  商用可能另有专利费，要单独评估。
- 以上是工程口径不是法律意见；正式商用建议律师复核 +
  买代码签名证书（现在未签名）。
- 来源：github.com/mpv-player/mpv（v0.42.0 发布说明）、
  ffmpeg.org/legal.html、gnu.org/licenses/gpl-faq.html。

## 阶段划分（每阶段可测、可回退，现版不动）

1. **地基（已完成）**：bridge 协议与 preload 1:1 对应；
   mpv IPC/映射数学/JSON/决策逻辑 C++ 核心 + 单元测试；
   CI 已激活（.github/workflows/native-shell.yml，WebView2 SDK
   + MSVC 编宿主 + 核心单测 + 组装可运行包 artifact）。
2. **功能对齐（代码已补齐，待真机逐项验）**：宿主
   src/win32_host.cpp 已实现 main.js + mpv-core.js 的全部职责：
   控制窗（无边框/顶栏拖窗/最小尺寸/关闭保存询问）+ 每显示器
   全屏输出窗（不进任务栏）；显示器枚举/热插拔/识别 4 秒；
   节目状态转发（mpv 每切片真出帧确认才停浏览器芯，未确认
   浏览器芯照播不黑）；mpv 子窗落位（落位由界面自己的
   PlayoutLogic.mpvPlacements 在 bridge 算好交宿主，不 fork
   数学）、健康门控 4 秒回退+30 秒冷却换档、主时钟校准、
   抓帧共享预览、播完/到时动作、诊断日志；文件对话框、
   工程保存（原子写+读回校验）/打开/打包/重链/备份轮转/
   日志导出/缺失检查/打开文件位置；PDF 页数宿主数、PPTX
   逐页模型 bridge 按 main.js 同款解析、旧 .ppt 走
   LibreOffice；原生拖放文件路径（内部拖拽转发 WebView2
   原目标）；单实例 + .adouplay/.json 关联。功能清单见
   docs/feature-parity.md，「一模一样」以真机验过为准。
3. **内核瘦身**：CI 定制最小 LGPL libmpv（只留需要的格式/
   硬解/gpu-next/采集 dshow），纹理合成替抓帧预览；
   体积与多路 4K 以真机实测为准。
4. **打包**：NSIS 安装包 + WebView2 运行时检测/引导安装 +
   代码签名（需证书）。

## 已知差距（不藏）

- 设置/布局/操作日志存在界面 localStorage 里，Electron 版
  与小外壳版的存储不互通：换小外壳版第一次打开，设置和
  布局是默认的（工程文件、备份、素材不受影响）。
- 原生纹理芯不打包（本来就隐藏选不到）；可见芯仍是
  MPV（默认）+ 浏览器核心，与现版一致。
- 输出窗打开时不抢键盘焦点（Electron 版会抢）；操作手感
  以真机为准，不对再改。
- PDF 图层靠 WebView2 内置 PDF 查看器画 embed，逐页
  #page= 是否听话要真机验；PPTX 逐页模型与现版同款解析。
- 拖放靠拦截 WebView2 子窗口的 OS 拖放（CF_HDROP），
  内部拖拽转发原目标；真机要验拖文件落点与预案拖拽排序
  互不干扰。
- WebView2 运行时：Win11 自带，Win10 多数有；没有的机器
  安装时要联网装引导程序（约几 MB，装完约 100MB 级运行时，
  系统级共享、只装一次）；安装包阶段再做检测/引导。
- 宿主已通过 Windows CI 编译+核心单测（native-shell #7
  Build/Test 通过），还没在真 Windows 上跑过（等 Zhang 真机
  清单逐项验），现在不能承诺已达成「一模一样」。

## 本地交叉编译（不用等 GitHub 排队）

2026-12-29 实测：`native-shell/build-cross.sh` 一条命令在
Linux 上用 llvm-mingw + WebView2 SDK 交叉编译出 Windows 版
并组装 zip，全程约 1 分钟。产物
`dist/AdouPlay-0.20.14-native-win.zip` **48.3MB**，解压装完
**121.5MB**（AdouPlay.exe 1.55MB + WebView2Loader.dll +
界面代码原样 + mpv/mpv.exe 119MB + 许可证）。mingw-w64 缺
WRL，`cross-include/` 是只供交叉编译的垫片头，MSVC/CI
构建不走这条路。未签名，SmartScreen 仍要点「更多信息→
仍要运行」。
