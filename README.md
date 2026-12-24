# AdouPlay

Windows 多媒体播控软件：把图片和视频叠成图层，编成预案，输出到电脑连接的显示设备。

当前版本 0.19.0，早期开发阶段。

## 功能

- 目前主要支持图片和视频播放。
- 扩展显示播放。

## 开发

需要 Node.js。

```bash
npm install
npm start
```

测试：

```bash
npm test
```

打包 Windows 版（原生芯由 GitHub Actions 的 windows-native
工作流编译打包，见 `.github/workflows/windows-native.yml`）：

```bash
npm run dist:win
```

## 播放芯

仓库不含 `mpv.exe` / `libmpv-2.dll` 大文件。CI 打包时下载
LGPL libmpv 并编译原生 addon；没有原生芯时软件自动回退
mpv/原芯播放，不黑屏。许可证见 `vendor/mpv/LICENSES.md`
和打包内的 `resources/libmpv/LICENSES.md`。AdouPlay 本体
代码为 MIT。

## 许可证

MIT，见 [LICENSE](LICENSE)。
