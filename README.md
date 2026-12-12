# mytoolsallaround1 · 常用功能集合 1（图片处理）

在线访问：https://firemoon411.github.io/mytoolsallaround1/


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

> 本站只放图片处理工具。其他工具在另外两个网站：
>
> - 视频处理工具在 [mytoolsallaround2](https://github.com/firemoon411/mytoolsallaround2)（在线访问：https://firemoon411.github.io/mytoolsallaround2/）
> - 文件处理与其他工具（PDF 转 Word、PDF 拆分、文字翻译、图片文字识别）在 [mytoolsallaround3](https://github.com/firemoon411/mytoolsallaround3)（在线访问：https://firemoon411.github.io/mytoolsallaround3/）

- 🖼️ 图片处理
  - 图片裁剪：拖拽框选、常用比例、自动识别边框、预览并下载（纯浏览器处理，不上传）
  - 图片去除背景：AI 本地抠图，透明 PNG 或纯色背景下载（模型放在 `vendor/`，首次约 58 MB，之后缓存）
  - 图片去除水印：用画笔 / 框选涂掉水印、文字或杂物，AI（MI-GAN 修补模型，`vendor/migan/`，约 28 MB，首次下载后缓存）根据周围内容自动补全；可撤销 / 重做、放大细涂、按住对比原图，原图与结果左右对照（纯浏览器处理，不上传）
  - 图片切割：按「行 × 列」把图片均匀切成多张（如 2×3、1×20），原图上显示切割线，可单张下载或打包 ZIP（纯浏览器处理）
  - 图片拼接：多张图片拼成一张，支持横向拼接、纵向拼接（保留每张完整画面，统一高度/宽度）和宫格布局，可拖动排序、设置间距/边框/底色（纯浏览器处理）

新增功能：在 `js/modules.js` 对应模块的 `tools` 数组中添加一项，提供 `id`、`name`、`desc` 和 `render(container)` 即可。较大的功能可以像 `js/tools/image-crop.js` 一样单独放一个文件，在 `index.html` 里 `js/modules.js` 之后、`js/app.js` 之前引入。

每次修改 CSS/JS 后，把 `index.html` 里引用文件后面的 `?v=数字` 加 1，避免浏览器用旧缓存导致页面显示异常。
