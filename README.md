# UGUI
my first ugui-learn

## 常用功能集合

个人日常工作与生活工具网站，纯静态页面（HTML + CSS + JavaScript），无需安装或构建。

- 本地使用：直接用浏览器打开 `index.html`。
- 在线访问：可在仓库 Settings → Pages 中开启 GitHub Pages（分支选 `main`，目录选 `/ (root)`）。

### 目录结构

```
index.html       页面框架（顶栏 + 侧边导航 + 内容区）
css/style.css    样式
js/modules.js    模块与功能注册表（新增功能改这里）
js/app.js        导航与路由
```

### 当前模块

- 📁 文件处理
- 🖼️ 图片处理
- 🧰 其他

新增功能：在 `js/modules.js` 对应模块的 `tools` 数组中添加一项，提供 `id`、`name`、`desc` 和 `render(container)` 即可。
