# 第三方文件（vendor）

这些文件直接放在本站，供「图片去除背景」在浏览器本地运行，不依赖国外 CDN。

| 目录 | 来源 | 许可 |
| --- | --- | --- |
| `onnxruntime-web/` | npm `onnxruntime-web@1.31.1` 的 `dist/ort.wasm.min.js`、`ort-wasm-simd-threaded.mjs/.wasm` | MIT |
| `isnet-small/` | npm `@imgly/background-removal-data@1.4.5` 中的 `/models/small`（ISNet 量化模型，原样按 4 MB 分片，part-00 ~ part-10） | AGPL-3.0（见该目录 LICENSE.md） |
