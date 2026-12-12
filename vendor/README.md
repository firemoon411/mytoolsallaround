# 第三方文件（vendor）

这些文件直接放在本站，供「图片去除背景」「图片去除水印」「图片切割」「视频裁剪」「视频合并」「提取硬字幕」「语音识别字幕」「歌词对齐字幕」在浏览器本地运行，不依赖国外 CDN。

| 目录 | 来源 | 许可 |
| --- | --- | --- |
| `onnxruntime-web/` | npm `onnxruntime-web@1.31.1` 的 `dist/ort.wasm.min.js`、`ort-wasm-simd-threaded.mjs/.wasm` | MIT |
| `isnet-small/` | npm `@imgly/background-removal-data@1.4.5` 中的 `/models/small`（ISNet 量化模型，原样按 4 MB 分片，part-00 ~ part-10） | AGPL-3.0（见该目录 LICENSE.md） |
| `migan/migan_pipeline_v2.onnx` | Picsart **MI-GAN** 图像修补模型的 ONNX 完整流程版（输入 uint8 图片 + 遮罩，输出修补后的图片），原样取自 npm `migan-onnx@1.0.0`（约 28 MB，「图片去除水印」用，由 `onnxruntime-web/` 运行） | MIT（见该目录 LICENSE） |
| `jszip/jszip.min.js` | npm `jszip@3.10.2` 的 `dist/jszip.min.js`（「图片切割」打包 ZIP 用） | MIT |
| `mediabunny/mediabunny.min.mjs` | npm `mediabunny@1.66.5` 的 `dist/bundles/mediabunny.min.mjs`（「视频裁剪」「视频合并」用，基于浏览器 WebCodecs 编解码，不需要 SharedArrayBuffer） | MPL-2.0（见该目录 LICENSE） |
| `ppocr-v5/` | npm `pdfmarkdown-ppocrv5-models@1.0.0`：PaddleOCR **PP-OCRv5 mobile** 文字检测模型（`.ort`）、识别模型（`.onnx`，中英日、简繁体）和字典，原样未改（「提取硬字幕」用，引擎代码在 `js/tools/ppocr-engine.js`，由 `onnxruntime-web/` 运行） | Apache-2.0（见该目录 LICENSE） |
| `whisper/transformers.min.js` | npm `@huggingface/transformers@4.3.2` 的 `dist/transformers.min.js`（「语音识别字幕」用，在 Web Worker 里运行 Whisper） | Apache-2.0（见该目录 LICENSE） |
| `whisper/ort-wasm-simd-threaded.asyncify.mjs/.wasm` | npm `onnxruntime-web@1.31.0-dev.20260914-8d85527a0`（上面 transformers.js 内置的 onnxruntime 版本对应的 wasm） | MIT |
| `whisper/whisper-base/`、`whisper/whisper-small/` | OpenAI Whisper base / small 的 ONNX 量化版（Xenova/transformers.js q8 格式），取自 npm `sts-whisper-base@1.0.0`、`sts-whisper-small@1.0.0`。超过 50 MB 的 .onnx 按 40 MB 切成 `.part0`、`.part1`…（GitHub 单文件上限 100 MB），由 `js/tools/speech-subtitle-worker.js` 下载时拼回 | MIT（Whisper 模型）/ Apache-2.0 |
| `opencc/t2cn.js` | npm `opencc-js@1.4.2` 的 `dist/umd/t2cn.js`（识别结果繁体转简体） | MIT / Apache-2.0（见该目录 LICENSE） |
