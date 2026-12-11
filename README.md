# mytoolsallaround · 常用功能集合

在线访问：https://firemoon411.github.io/mytoolsallaround/


个人日常工作与生活工具网站，纯静态页面（HTML + CSS + JavaScript），无需安装或构建。

- 本地使用：直接用浏览器打开 `index.html`。
- 在线访问：可在仓库 Settings → Pages 中开启 GitHub Pages（分支选 `main`，目录选 `/ (root)`）。

### 目录结构

```
index.html       页面框架（顶栏 + 侧边导航 + 内容区）
css/style.css    样式
js/modules.js    模块与功能注册表（新增功能改这里）
js/app.js        导航与路由
js/tools/        各个功能的代码（每个功能一个文件）
css/tools/       各个功能的样式
vendor/          第三方运行库与 AI 模型（见 vendor/README.md）
```

### 当前模块

- 📁 文件处理
  - Word 转 PDF：浏览器本地把 .docx 排版成页面再生成 PDF，保留页眉页脚、表格、图片；也可「打印 / 另存为 PDF」得到文字可复制的 PDF（运行库在 `vendor/docx2pdf/`，约 0.8 MB）
  - PDF 转 Word：浏览器本地把 PDF 转成 .docx，尽量保留段落、字号、粗体/斜体、颜色、缩进对齐和图片；扫描件等没有文字层的页面整页作为图片放入；也可选「每页转成图片」（运行库 pdf.js 在 `vendor/pdfjs/`，约 5 MB，用到时才加载）
- 🖼️ 图片处理
  - 图片裁剪：拖拽框选、常用比例、自动识别边框、预览并下载（纯浏览器处理，不上传）
  - 图片去除背景：AI 本地抠图，透明 PNG 或纯色背景下载（模型放在 `vendor/`，首次约 58 MB，之后缓存）
  - 图片切割：按「行 × 列」把图片均匀切成多张（如 2×3、1×20），原图上显示切割线，可单张下载或打包 ZIP（纯浏览器处理）
  - 图片拼接：多张图片拼成一张，支持横向拼接、纵向拼接（保留每张完整画面，统一高度/宽度）和宫格布局，可拖动排序、设置间距/边框/底色（纯浏览器处理）
- 🎬 视频处理
  - 视频裁剪：按开始/结束时间截取片段，或框选画面区域裁剪，原视频与结果左右对照（浏览器 WebCodecs 本地处理，运行库在 `vendor/mediabunny/`，约 0.75 MB；需新版 Chrome / Edge）
  - 视频合并：把多个视频按顺序拼接成一个，可拖动排序、删除；尺寸 / 格式 / 帧率不同时自动统一（加黑边、裁满或拉伸可选），声音统一为 48kHz 双声道（同样用 `vendor/mediabunny/`）
  - 视频去除边框：自动检测视频四周的黑边 / 纯色边框（整段视频均匀抽取多帧分析），可手动微调上下左右要去掉的像素或在画面上拖动，原视频与结果左右对照（同样用 `vendor/mediabunny/`）
  - 提取硬字幕：识别画面上已有的字幕文字（没有字幕文件的视频），框选字幕区域后按间隔取帧识别，相同文字自动合并成带时间的字幕，可编辑后导出 SRT / TXT（PaddleOCR PP-OCRv5 中英文模型，放在 `vendor/ppocr-v5/`，约 21 MB，首次下载后缓存在浏览器）
  - 语音识别字幕：听视频或音频里说的话自动生成带时间的字幕（中文 / 英语 / 日语 / 韩语，可指定或每段自动识别语言），没人说话的部分自动跳过，可编辑后导出 SRT / TXT（OpenAI Whisper 量化模型：标准 base 约 80 MB、高精度 small 约 250 MB，由 Transformers.js 在浏览器后台线程运行，放在 `vendor/whisper/`；繁转简用 `vendor/opencc/`；首次下载后缓存在浏览器）
- 🧰 其他
  - 文字翻译：中文 / 英语 / 日语 / 韩语互译，可自动识别原文语言，可勾选多种目标语言一次翻好，原文和译文都能朗读（Mozilla Firefox 离线翻译模型，由 Bergamot 在浏览器后台线程运行，放在 `vendor/bergamot/`，每个方向约 36 MB，用到哪个方向才下载并缓存；中日、中韩、日韩经英语中转；朗读用浏览器/系统自带语音）

新增功能：在 `js/modules.js` 对应模块的 `tools` 数组中添加一项，提供 `id`、`name`、`desc` 和 `render(container)` 即可。较大的功能可以像 `js/tools/image-crop.js` 一样单独放一个文件，在 `index.html` 里 `js/modules.js` 之后、`js/app.js` 之前引入。

每次修改 CSS/JS 后，把 `index.html` 里引用文件后面的 `?v=数字` 加 1，避免浏览器用旧缓存导致页面显示异常。
