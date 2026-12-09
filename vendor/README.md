# 第三方文件（vendor）

这些文件直接放在本站，供「图片去除背景」「Word 转 PDF」「视频裁剪」「视频合并」在浏览器本地运行，不依赖国外 CDN。

| 目录 | 来源 | 许可 |
| --- | --- | --- |
| `onnxruntime-web/` | npm `onnxruntime-web@1.31.1` 的 `dist/ort.wasm.min.js`、`ort-wasm-simd-threaded.mjs/.wasm` | MIT |
| `isnet-small/` | npm `@imgly/background-removal-data@1.4.5` 中的 `/models/small`（ISNet 量化模型，原样按 4 MB 分片，part-00 ~ part-10） | AGPL-3.0（见该目录 LICENSE.md） |
| `docx2pdf/docx-preview.min.js` | npm `docx-preview@0.4.1` 的 `dist/docx-preview.min.js`（.docx 排版成网页） | Apache-2.0 |
| `docx2pdf/jszip.min.js` | npm `jszip@3.10.2` 的 `dist/jszip.min.js`（docx-preview 依赖） | MIT |
| `docx2pdf/html2canvas-pro.min.js` | npm `html2canvas-pro@2.6.6` 的 `dist/html2canvas-pro.min.js`（页面截图） | MIT |
| `docx2pdf/jspdf.umd.min.js` | npm `jspdf@4.2.1` 的 `dist/jspdf.umd.min.js`（生成 PDF） | MIT |
| `mediabunny/mediabunny.min.mjs` | npm `mediabunny@1.66.5` 的 `dist/bundles/mediabunny.min.mjs`（「视频裁剪」「视频合并」用，基于浏览器 WebCodecs 编解码，不需要 SharedArrayBuffer） | MPL-2.0（见该目录 LICENSE） |
