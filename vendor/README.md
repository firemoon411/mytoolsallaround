# 第三方文件（vendor）

这些文件直接放在本站，供「图片去除背景」「图片去除水印」「图片切割」在浏览器本地运行，不依赖国外 CDN。

| 目录 | 来源 | 许可 |
| --- | --- | --- |
| `onnxruntime-web/` | npm `onnxruntime-web@1.31.1` 的 `dist/ort.wasm.min.js`、`ort-wasm-simd-threaded.mjs/.wasm` | MIT |
| `isnet-small/` | npm `@imgly/background-removal-data@1.4.5` 中的 `/models/small`（ISNet 量化模型，原样按 4 MB 分片，part-00 ~ part-10） | AGPL-3.0（见该目录 LICENSE.md） |
| `migan/migan_pipeline_v2.onnx` | Picsart **MI-GAN** 图像修补模型的 ONNX 完整流程版（输入 uint8 图片 + 遮罩，输出修补后的图片），原样取自 npm `migan-onnx@1.0.0`（约 28 MB，「图片去除水印」用，由 `onnxruntime-web/` 运行） | MIT（见该目录 LICENSE） |
| `jszip/jszip.min.js` | npm `jszip@3.10.2` 的 `dist/jszip.min.js`（「图片切割」打包 ZIP 用） | MIT |
