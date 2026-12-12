/**
 * 模块与功能注册表
 *
 * 新增功能时，在对应模块的 tools 数组里加一项：
 *   {
 *     id: 'image-compress',      // 唯一标识，会成为网址的一部分：#/image/image-compress
 *     name: '图片压缩',
 *     desc: '把图片压缩到更小体积',
 *     render(container) { ... }   // 在 container 里渲染这个功能的界面
 *   }
 *
 * 新增模块时，在 MODULES 数组里加一项即可，导航会自动出现。
 */
const MODULES = [
  {
    id: 'image',
    name: '图片处理',
    icon: '🖼️',
    desc: '图片压缩、裁剪、格式转换、加水印等',
    tools: []
  },
  {
    id: 'video',
    name: '视频处理',
    icon: '🎬',
    desc: '视频裁剪、视频拆分、视频合并、去除边框、提取硬字幕等',
    tools: []
  }
];
