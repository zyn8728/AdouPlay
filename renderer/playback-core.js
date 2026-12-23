'use strict';
/**
 * AdouPlay 播放芯抽象（v0.14.0，清单121/122）。
 *
 * 现行芯 = Chromium 硬解 + GPU 合成（gpu-compositor）：
 * 视频仍由 Chromium 硬件解码，但图层不再按画布原尺寸（可达
 * 3840+）建 DOM 光栅再缩小，而是按实际显示像素建框：
 * 输出切片按 dest/source、回显封顶 640 宽、编辑画布封顶
 * 1600 宽。解码份数不变、光栅/合成像素大幅减少。
 *
 * 原生芯（libmpv）接口预留：nativeAvailable() 恒 false，
 * 直到原生绑定（render API 纹理进 Chromium 合成，或子窗口
 * HWND 贴图层）+ Windows 真机验证完成才允许切 true。
 * 评估与卡点见 docs/播放芯评估-v0.14.md。操作/界面/预案
 * 数据不依赖芯，换芯不改用户操作。
 */
(function (root) {
  function clampScale(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return 1;
    return Math.max(0.02, Math.min(1, n));
  }
  /** 输出切片渲染比例：图层框建在 dest 实际像素上，不按源画布原尺寸光栅 */
  function outputRenderScale(source, dest, rotation) {
    if (!source || !dest || !(source.width > 0) || !(source.height > 0)) return 1;
    const rot = Number(rotation) || 0;
    const quarter = ((Math.round(rot / 90) % 2) + 2) % 2 === 1 &&
      Math.abs(rot % 90) < 0.001;
    const sx = (quarter ? dest.height : dest.width) / source.width;
    const sy = (quarter ? dest.width : dest.height) / source.height;
    return clampScale(Math.min(sx, sy));
  }
  /** 封顶宽渲染比例（回显/编辑画布小窗不按 4K 原尺寸光栅） */
  function cappedRenderScale(canvasWidth, capWidth) {
    const w = Number(canvasWidth) || 0;
    const cap = Number(capWidth) || 0;
    if (!(w > 0) || !(cap > 0)) return 1;
    return clampScale(cap / w);
  }
  /** 能力探针：只报告，不切换解码路径（WebCodecs 缺解复用/音频同步，
      单独启用会丢格式与播完动作，见评估文档） */
  function probe() {
    const nav = root.navigator || {};
    return {
      core: 'gpu-compositor',
      nativeAvailable: false,
      webCodecs: typeof root.VideoDecoder === 'function',
      requestVideoFrameCallback:
        typeof root.HTMLVideoElement !== 'undefined' &&
        typeof root.HTMLVideoElement.prototype.requestVideoFrameCallback === 'function',
      hardwareConcurrency: nav.hardwareConcurrency || 0,
      devicePixelRatio: root.devicePixelRatio || 1,
    };
  }
  const api = { outputRenderScale, cappedRenderScale, probe, clampScale };
  root.PlaybackCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
