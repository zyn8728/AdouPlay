# AdouPlay

Windows 多媒体播控软件：把图片和视频叠成图层，编成预案，输出到电脑连接的显示设备。

当前版本 0.1.0，早期开发阶段。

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

打包 Windows 版：

```bash
npm run dist:win
```

## mpv 播放芯

仓库不含 `mpv.exe` 大文件。需要 mpv 芯时，按 `vendor/mpv/LICENSES.md` 的来源下载，把 `mpv.exe` 放到 `vendor/mpv/` 再打包。没有它软件自动用原芯。

mpv.exe 是 GPL 构建，以独立进程方式调用，许可证见 `vendor/mpv/LICENSES.md`。AdouPlay 本体代码为 MIT。

## 许可证

MIT，见 [LICENSE](LICENSE)。
