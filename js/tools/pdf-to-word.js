/**
 * 文件处理 → PDF 转 Word
 * 用 pdf.js 在浏览器里读取 PDF 的文字、字号、位置和图片，重新排成段落，再用 JSZip 写成 .docx。
 * 全程本地处理，文件不会上传。运行库放在本站 vendor/pdfjs/（pdf.js）和 vendor/docx2pdf/（JSZip、docx-preview），
 * 不依赖国外 CDN。
 *
 * 两种转换方式：
 *   - 可编辑文字：文字变成 Word 段落（保留字号、粗体、斜体、缩进、居中等），图片原位放回；
 *     没有文字层的页面（扫描件、整页图片）或文字是乱码的页面，自动把整页作为图片放进去。
 *   - 每页转成图片：版面和 PDF 完全一样，但文字不能编辑。
 */
(function () {
  const PDFJS = 'vendor/pdfjs/';
  const DOCX_LIB = 'vendor/docx2pdf/';
  const abs = p => new URL(p, location.href).href;

  // ---------- 加载运行库 ----------
  let pdfjsPromise = null;
  function loadPdfjs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(abs(PDFJS + 'pdf.min.mjs')).then(lib => {
        lib.GlobalWorkerOptions.workerSrc = abs(PDFJS + 'pdf.worker.min.mjs');
        return lib;
      }).catch(err => { pdfjsPromise = null; throw new Error('运行库加载失败，请检查网络后重试'); });
    }
    return pdfjsPromise;
  }
  const loadedScripts = {};
  function loadScript(src) {
    if (!loadedScripts[src]) {
      loadedScripts[src] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = resolve;
        s.onerror = () => { delete loadedScripts[src]; reject(new Error('运行库加载失败，请检查网络后重试')); };
        document.head.appendChild(s);
      });
    }
    return loadedScripts[src];
  }
  const loadZip = () => loadScript(DOCX_LIB + 'jszip.min.js');
  const loadDocxPreview = () => loadZip().then(() => loadScript(DOCX_LIB + 'docx-preview.min.js'));

  const nextFrame = () => new Promise(r => setTimeout(r, 0));

  // ---------- 小工具 ----------
  const CJK = /[⺀-鿿豈-﫿＀-￯　-〿]/;
  const isCJK = ch => CJK.test(ch || '');
  const isAsciiWord = ch => /[A-Za-z0-9]/.test(ch || '');
  // XML 里不允许出现的控制字符
  const cleanText = s => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '');
  const esc = s => cleanText(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const tw = pt => Math.max(0, Math.round(pt * 20));        // 点 → 缇（1/20 点）
  const EMU = pt => Math.round(pt * 12700);                  // 点 → EMU

  /** 判断一页的文字是不是乱码（PDF 字体缺少编码表时，复制出来是一堆怪字符） */
  function garbageRatio(text) {
    const chars = [...text.replace(/\s/g, '')];
    if (!chars.length) return 0;
    const bad = chars.filter(c => /[-�\u0000-\u001f]/.test(c)).length;
    return bad / chars.length;
  }

  /** PDF 字体名 → Word 字体 */
  function mapFont(rawName, generic) {
    const n = (rawName || '').replace(/^[A-Z]{6}\+/, '');
    const l = n.toLowerCase();
    let latin = null, east = null;
    if (/simsun|songti|song|stsong|宋/.test(l)) east = '宋体';
    else if (/fangsong|fang|仿宋/.test(l)) east = '仿宋';
    else if (/kaiti|kai|楷/.test(l)) east = '楷体';
    else if (/yahei|微软雅黑/.test(l)) east = '微软雅黑';
    else if (/simhei|heiti|hei|黑/.test(l)) east = '黑体';
    else if (/dengxian|等线/.test(l)) east = '等线';
    if (/times/.test(l)) latin = 'Times New Roman';
    else if (/arial|helvetica/.test(l)) latin = 'Arial';
    else if (/calibri/.test(l)) latin = 'Calibri';
    else if (/cambria/.test(l)) latin = 'Cambria';
    else if (/courier|mono/.test(l)) latin = 'Courier New';
    else if (/georgia/.test(l)) latin = 'Georgia';
    else if (/verdana/.test(l)) latin = 'Verdana';
    else if (/tahoma/.test(l)) latin = 'Tahoma';
    else if (/segoe/.test(l)) latin = 'Segoe UI';
    else if (/sans|gothic/.test(l)) latin = 'Arial';
    else if (/serif|roman|mincho|song/.test(l)) latin = 'Times New Roman';
    if (!latin) latin = generic === 'monospace' ? 'Courier New' : generic === 'serif' ? 'Times New Roman' : 'Calibri';
    if (!east) east = generic === 'serif' ? '宋体' : (/sans/.test(generic || '') ? '微软雅黑' : '宋体');
    return { latin, east };
  }

  // ---------- 读取一页 ----------
  /**
   * 读取一页：文字片段、图片位置、页面截图。
   * 返回 { W, H, items, images, canvas, scale }，坐标单位是点，原点在页面左上角。
   */
  async function readPage(lib, page, scale) {
    const vp = page.getViewport({ scale: 1 });
    const W = vp.width, H = vp.height;

    // 页面截图（扫描件整页、图片裁剪、左侧预览都用它）
    const canvas = document.createElement('canvas');
    const maxSide = 5000;
    const s = Math.min(scale, maxSide / Math.max(W, H));
    canvas.width = Math.max(1, Math.round(W * s));
    canvas.height = Math.max(1, Math.round(H * s));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, canvas, viewport: page.getViewport({ scale: s }), background: '#ffffff' }).promise;

    // 图片位置：跟踪绘图指令里的坐标变换
    const ops = await page.getOperatorList();
    const OPS = lib.OPS;
    // 矩阵相乘、坐标变换（自己写，不依赖 pdf.js 内部接口的版本差异）
    const U = {
      transform: (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]],
      applyTransform: (p, m) => [p[0] * m[0] + p[1] * m[2] + m[4], p[0] * m[1] + p[1] * m[3] + m[5]]
    };
    const images = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    const imageOps = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObject].filter(v => v != null));
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i], args = ops.argsArray[i];
      if (fn === OPS.save) stack.push(ctm);
      else if (fn === OPS.restore) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
      else if (fn === OPS.transform) ctm = U.transform(ctm, [...args]);
      else if (fn === OPS.paintFormXObjectBegin) {
        stack.push(ctm);
        if (args && args[0] && args[0].length === 6) ctm = U.transform(ctm, [...args[0]]);
      } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
      else if (imageOps.has(fn)) {
        const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(p => U.applyTransform(p, U.transform(vp.transform, ctm)));
        let x0 = Math.min(...pts.map(p => p[0])), x1 = Math.max(...pts.map(p => p[0]));
        let y0 = Math.min(...pts.map(p => p[1])), y1 = Math.max(...pts.map(p => p[1]));
        x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(W, x1); y1 = Math.min(H, y1);
        if (x1 - x0 >= 6 && y1 - y0 >= 6) images.push({ x0, y0, x1, y1 });
      }
    }

    // 文字
    const tc = await page.getTextContent();
    const fontCache = {};
    const fontOf = id => {
      if (!(id in fontCache)) {
        let f = null;
        try { f = page.commonObjs.get(id); } catch (e) { /* 字体还没加载完时取不到，按普通字体处理 */ }
        const style = tc.styles[id] || {};
        const raw = (f && (f.name || f.fallbackName)) || style.fontFamily || '';
        const fam = mapFont(raw, style.fontFamily);
        fontCache[id] = {
          latin: fam.latin, east: fam.east,
          bold: !!(f && (f.bold || f.black)) || /bold|black|heavy|semibold|demi|粗/i.test(raw),
          italic: !!(f && f.italic) || /italic|oblique/i.test(raw),
          vertical: !!style.vertical
        };
      }
      return fontCache[id];
    };
    const items = [];
    for (const it of tc.items) {
      if (!('str' in it) || !it.str) continue;
      const m = U.transform(vp.transform, it.transform);
      // 横排文字：基线水平（m[1]≈0）；m[2] 不为 0 是倾斜的（斜体）
      const horiz = Math.abs(m[1]) < 0.02 * Math.abs(m[0]);
      const size = horiz ? Math.abs(m[3]) : Math.hypot(m[2], m[3]);
      if (!(size > 0.5)) continue;
      let font = fontOf(it.fontName);
      if (horiz && Math.abs(m[2]) > 0.1 * size && !font.italic) font = { ...font, italic: true };
      const x = m[4], base = m[5];
      const w = horiz ? Math.abs(it.width) : 0;
      items.push({
        str: it.str, x, x1: x + w, base, size,
        top: base - size * 0.88, bottom: base + size * 0.12,
        font, horiz: horiz && !font.vertical
      });
    }
    // 文字颜色：在页面截图上取字形像素的颜色（黑色不记录）
    try {
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      items.forEach(it => { if (it.horiz && it.str.trim()) it.color = sampleColor(img, it, s); });
    } catch (e) { /* 取不到像素时就都按黑色 */ }
    return { W, H, items, images, canvas, scale: s };
  }

  /** 取一个文字片段的颜色：背景是出现最多的颜色，离背景最远的那些像素就是字的颜色 */
  function sampleColor(img, it, s) {
    const x0 = Math.max(0, Math.floor(it.x * s)), x1 = Math.min(img.width, Math.ceil(it.x1 * s));
    const y0 = Math.max(0, Math.floor(it.top * s)), y1 = Math.min(img.height, Math.ceil(it.bottom * s));
    if (x1 - x0 < 2 || y1 - y0 < 2) return null;
    const step = Math.max(1, Math.floor(Math.sqrt((x1 - x0) * (y1 - y0) / 4000)));
    const px = [], count = {};
    let best = null, bestN = 0;
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        const i = (y * img.width + x) * 4, d = img.data;
        const c = [d[i], d[i + 1], d[i + 2]];
        px.push(c);
        const k = (c[0] >> 4) + ',' + (c[1] >> 4) + ',' + (c[2] >> 4);
        count[k] = (count[k] || 0) + 1;
        if (count[k] > bestN) { bestN = count[k]; best = c; }
      }
    }
    const dist = c => Math.abs(c[0] - best[0]) + Math.abs(c[1] - best[1]) + Math.abs(c[2] - best[2]);
    const fg = px.map(c => [dist(c), c]).filter(([d]) => d > 120).sort((a, b) => b[0] - a[0]);
    if (!fg.length) return null;
    const top = fg.slice(0, Math.max(1, Math.ceil(fg.length * 0.4)));
    const avg = [0, 1, 2].map(k => Math.round(top.reduce((sum, [, c]) => sum + c[k], 0) / top.length));
    const chroma = Math.max(...avg) - Math.min(...avg);
    if (Math.max(...avg) < 90 && chroma < 40) return null;   // 黑色、深灰按默认黑色
    return avg.map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
  }

  // ---------- 排版：文字片段 → 行 → 段落 ----------
  function buildLines(items) {
    // 只含空格的片段不要（词与词之间的空格按间距自动补上；很宽的空格其实是制表位，留作间隔）
    const sorted = items.filter(i => i.horiz && i.str.trim() !== '')
      .sort((a, b) => a.base - b.base || a.x - b.x);
    const lines = [];
    for (const it of sorted) {
      const cur = lines[lines.length - 1];
      if (cur && Math.abs(it.base - cur.base) <= 0.4 * Math.max(it.size, cur.size0)) {
        cur.items.push(it);
      } else {
        lines.push({ items: [it], base: it.base, size0: it.size });
      }
    }
    // 竖排、旋转的文字：每段单独一行，按位置放
    items.filter(i => !i.horiz && i.str.trim()).forEach(it => lines.push({ items: [it], base: it.base }));

    for (const ln of lines) {
      ln.items.sort((a, b) => a.x - b.x);
      // 字号：按字数加权的众数
      const cnt = {};
      ln.items.forEach(i => { const k = Math.round(i.size * 2) / 2; cnt[k] = (cnt[k] || 0) + i.str.length; });
      ln.size = +Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0];
      ln.maxSize = Math.max(...ln.items.map(i => i.size));
      ln.base = ln.items.reduce((s, i) => s + i.base * i.str.length, 0) / ln.items.reduce((s, i) => s + i.str.length, 0);
      ln.x0 = Math.min(...ln.items.map(i => i.x));
      ln.x1 = Math.max(...ln.items.map(i => i.x1));
      ln.top = Math.min(...ln.items.map(i => i.top));
      ln.bottom = Math.max(...ln.items.map(i => i.bottom));
      // 一行里间隔很大的地方拆成几段（表单、两栏的标题等），用制表位对齐
      ln.segs = [];
      let seg = null;
      for (const it of ln.items) {
        if (seg && it.x - seg.x1 > 2.5 * ln.size) seg = null;
        if (!seg) { seg = { x0: it.x, x1: it.x1, items: [] }; ln.segs.push(seg); }
        seg.items.push(it);
        seg.x1 = Math.max(seg.x1, it.x1);
      }
      ln.text = ln.items.map(i => i.str).join('');
    }
    return lines.filter(l => l.text.trim());
  }

  /** 一行（或一段）里的文字片段 → Word 的 run 列表 */
  function itemsToRuns(items, size) {
    const runs = [];
    let prev = null;
    for (const it of items) {
      let str = it.str;
      if (prev) {
        const gap = it.x - prev.x1;
        const a = prev.str.slice(-1), b = str[0];
        if (gap > 0.2 * size && !/\s/.test(a) && !/\s/.test(b) && !(isCJK(a) && isCJK(b))) str = ' ' + str;
      }
      const f = it.font;
      const key = [f.latin, f.east, f.bold, f.italic, Math.round(it.size * 2), it.color || ''].join('|');
      const last = runs[runs.length - 1];
      if (last && last.key === key) last.text += str;
      else runs.push({ key, text: str, font: f, size: it.size, color: it.color });
      prev = it;
    }
    return runs;
  }

  /** 一行开头第一个词（中文是第一个字）的宽度 */
  function firstWordWidth(ln) {
    const it = ln.items[0];
    const s = it.str.replace(/^\s+/, '');
    const m = s.match(/^[A-Za-z0-9\u00c0-\u024f'’\-]+/);
    const n = m ? m[0].length : 1;
    const per = it.x1 > it.x && it.str.length ? (it.x1 - it.x) / it.str.length : it.size * (m ? 0.5 : 1);
    return per * n + (m ? per : 0);
  }

  const startsNewItem = t => /^\s*([•·●○■□◆◇▪\-–—*]\s|\d{1,3}[.、．)）]|[（(][一二三四五六七八九十\d]{1,3}[)）]|[一二三四五六七八九十]{1,3}[、.．]|第[一二三四五六七八九十百\d]+[章节条部分])/.test(t);

  /**
   * 把一页的行排成段落和图片块。
   * 返回 { blocks, margins }；块按从上到下排列。
   */
  function layoutPage(pg) {
    const { W, H } = pg;
    // 盖住几乎整页、又有文字压在上面的图片多半是背景或扫描件的底图（文字层是 OCR 出来的），不放进 Word
    const hasText = pg.items.some(i => i.str.trim());
    let images = pg.images.filter(im => !(hasText && (im.x1 - im.x0) * (im.y1 - im.y0) > 0.6 * W * H));
    // 重叠的图片合并成一张（PDF 里一张图常被切成好几条）
    images.sort((a, b) => a.y0 - b.y0);
    const merged = [];
    for (const im of images) {
      const hit = merged.find(m => im.x0 < m.x1 + 1 && im.x1 > m.x0 - 1 && im.y0 < m.y1 + 1 && im.y1 > m.y0 - 1);
      if (hit) { hit.x0 = Math.min(hit.x0, im.x0); hit.y0 = Math.min(hit.y0, im.y0); hit.x1 = Math.max(hit.x1, im.x1); hit.y1 = Math.max(hit.y1, im.y1); }
      else merged.push({ ...im });
    }
    images = merged;
    // 压在图片上的文字（图里的标注）已经截进图片了，不再重复输出
    const inImage = it => images.some(im => {
      const cx = (it.x + Math.max(it.x1, it.x + it.size * 0.5)) / 2, cy = (it.top + it.bottom) / 2;
      return cx > im.x0 && cx < im.x1 && cy > im.y0 && cy < im.y1;
    });
    const lines = buildLines(pg.items.filter(it => !inImage(it)));

    // 正文左右边界
    const textLines = lines.filter(l => l.items.some(i => i.horiz));
    const left = textLines.length ? Math.min(...textLines.map(l => l.x0)) : 72;
    const rightList = textLines.map(l => l.x1).sort((a, b) => a - b);
    const right = rightList.length ? rightList[Math.floor(rightList.length * 0.9)] : W - 72;
    const allTops = [...lines.map(l => l.top), ...images.map(i => i.y0)];
    const allBottoms = [...lines.map(l => l.bottom), ...images.map(i => i.y1)];
    const contentTop = allTops.length ? Math.min(...allTops) : 72;
    const contentBottom = allBottoms.length ? Math.max(...allBottoms) : H - 72;
    const allLefts = [left, ...images.map(i => i.x0)];
    const allRights = [Math.max(right, ...textLines.map(l => l.x1)), ...images.map(i => i.x1)];
    const margins = {
      left: Math.max(14, Math.min(...allLefts) - 1),
      right: Math.max(14, W - Math.max(...allRights) - 1),
      top: Math.max(14, Math.min(contentTop - 2, 72 * 1.5)),
      bottom: Math.max(14, Math.min((H - contentBottom) * 0.6, 54))
    };
    if (margins.left + margins.right > W - 72) margins.left = margins.right = 36;
    const textW = W - margins.left - margins.right;
    const center = margins.left + textW / 2;

    // 行 → 段落
    const paras = [];
    let cur = null;
    for (const ln of lines) {
      const single = ln.segs.length === 1 && ln.items.every(i => i.horiz);
      if (cur && single && cur.single) {
        const prev = cur.lines[cur.lines.length - 1];
        const pitch = ln.base - prev.base;
        const bodyLeft = cur.lines.length > 1 ? cur.lines[1].x0 : null;
        const ok =
          pitch > 0.6 * ln.size && pitch < 2.0 * Math.max(ln.size, prev.size) &&
          (!cur.pitch || Math.abs(pitch - cur.pitch) < 0.25 * ln.size) &&
          Math.abs(ln.size - prev.size) < 0.15 * prev.size &&
          prev.x1 + firstWordWidth(ln) > right - 0.5 * prev.size &&                     // 上一行写满了（下一行第一个词放不下）
          (bodyLeft == null ? ln.x0 <= prev.x0 + 0.5 * ln.size : Math.abs(ln.x0 - bodyLeft) < 0.6 * ln.size) &&
          ln.x0 < prev.x0 + 3 * ln.size &&
          !startsNewItem(ln.text);
        if (ok) {
          if (!cur.pitch) cur.pitch = pitch;
          cur.lines.push(ln);
          continue;
        }
      }
      cur = { lines: [ln], single, pitch: 0 };
      paras.push(cur);
    }

    // 段落属性
    const blocks = [];
    for (const p of paras) {
      const first = p.lines[0], last = p.lines[p.lines.length - 1];
      const size = first.size;
      const x0 = Math.min(...p.lines.map(l => l.x0)), x1 = Math.max(...p.lines.map(l => l.x1));
      const b = {
        type: 'p', top: first.top, bottom: last.bottom, firstBase: first.base, lastBase: last.base,
        size, maxSize: Math.max(...p.lines.map(l => l.maxSize)), pitch: p.pitch, nLines: p.lines.length
      };
      if (!p.single) {
        // 一行里有几段：用制表位
        const ln = first;
        b.align = 'left';
        b.indLeft = ln.segs[0].x0 - margins.left;
        b.firstLine = 0;
        b.tabs = ln.segs.slice(1).map(sg => sg.x0 - margins.left);
        b.runs = [];
        ln.segs.forEach((sg, k) => {
          if (k) b.runs.push({ tab: true });
          b.runs.push(...itemsToRuns(sg.items, ln.size));
        });
      } else {
        // 合并成一段的文字
        const runs = [];
        p.lines.forEach((ln, k) => {
          const r = itemsToRuns(ln.items, ln.size);
          if (k && runs.length && r.length) {
            const prevRun = runs[runs.length - 1];
            const a = prevRun.text.slice(-1), c = r[0].text[0];
            if (a === '-' && /[a-z]/.test(c) && /[a-z]/.test(prevRun.text.slice(-2, -1))) prevRun.text = prevRun.text.slice(0, -1);
            else if (!/\s/.test(a) && !/\s/.test(c) && !(isCJK(a) || isCJK(c))) r[0].text = ' ' + r[0].text;
          }
          r.forEach(run => {
            const lr = runs[runs.length - 1];
            if (lr && lr.key === run.key) lr.text += run.text; else runs.push(run);
          });
        });
        b.runs = runs;
        const bodyLeft = p.lines.length > 1 ? Math.min(...p.lines.slice(1).map(l => l.x0)) : first.x0;
        const singleLine = p.lines.length === 1;
        const mid = (x0 + x1) / 2;
        if (singleLine && Math.abs(mid - center) < 1.5 * size && x0 - margins.left > 2 * size && W - margins.right - x1 > 2 * size) {
          b.align = 'center'; b.indLeft = 0; b.firstLine = 0;
        } else if (singleLine && x0 - margins.left > textW * 0.45 && x1 > right - 1.5 * size) {
          b.align = 'right'; b.indLeft = 0; b.firstLine = 0;
          b.indRight = Math.max(0, W - margins.right - x1);
        } else {
          b.align = p.lines.length > 1 ? 'both' : 'left';
          b.indLeft = bodyLeft - margins.left;
          b.firstLine = first.x0 - bodyLeft;
          b.indRight = singleLine ? 0 : Math.max(0, W - margins.right - x1 - size);
        }
      }
      blocks.push(b);
    }

    // 图片：左右没有文字的放在文字流里（独占一段），旁边有文字的按原位置浮动
    for (const im of images) {
      const beside = lines.some(l => l.bottom > im.y0 + 2 && l.top < im.y1 - 2 && (l.x1 < im.x0 || l.x0 > im.x1));
      const imCenter = (im.x0 + im.x1) / 2;
      blocks.push({
        type: 'img', top: im.y0, bottom: im.y1, im, float: beside,
        align: Math.abs(imCenter - center) < 0.1 * textW ? 'center' : (im.x0 - margins.left < 0.1 * textW ? 'left' : 'right'),
        indLeft: 0
      });
    }
    blocks.sort((a, b) => a.top - b.top);

    // 竖直方向：用固定行距 + 段前间距还原位置
    let prevBottom = margins.top;
    let prevBase = null;
    for (const b of blocks) {
      if (b.type === 'img' && b.float) continue;
      if (b.type === 'p') {
        const lh = Math.max(b.pitch || b.maxSize * 1.3, b.maxSize * 1.1);
        b.lineH = lh;
        // 文字基线大约在行高的 0.8 处
        const lineTop = b.firstBase - lh * 0.8;
        b.before = Math.max(0, lineTop - prevBottom);
        prevBottom = b.firstBase - lh * 0.8 + lh * b.nLines;
        prevBase = b.lastBase;
      } else {
        b.before = Math.max(0, b.top - prevBottom);
        prevBottom = b.bottom;
      }
    }
    return { blocks, margins };
  }

  // ---------- 生成 docx ----------
  function runXml(r) {
    if (r.tab) return '<w:r><w:tab/></w:r>';
    const f = r.font;
    const sz = Math.max(2, Math.round(r.size * 2));
    const props =
      `<w:rFonts w:ascii="${esc(f.latin)}" w:hAnsi="${esc(f.latin)}" w:eastAsia="${esc(f.east)}" w:cs="${esc(f.latin)}"/>` +
      (f.bold ? '<w:b/><w:bCs/>' : '') + (f.italic ? '<w:i/><w:iCs/>' : '') +
      (r.color ? `<w:color w:val="${r.color}"/>` : '') +
      `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`;
    const text = cleanText(r.text);
    if (!text) return '';
    return `<w:r><w:rPr>${props}</w:rPr><w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
  }

  function drawingXml(rid, id, wPt, hPt, anchor) {
    const cx = EMU(wPt), cy = EMU(hPt);
    const graphic =
      `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="image${id}"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>` +
      `</a:graphicData></a:graphic>`;
    if (!anchor) {
      return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/>` +
        `<wp:docPr id="${id}" name="图片 ${id}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
        graphic + `</wp:inline></w:drawing></w:r>`;
    }
    return `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="57150" distR="57150" simplePos="0" relativeHeight="${id}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
      `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${EMU(anchor.x)}</wp:posOffset></wp:positionH>` +
      `<wp:positionV relativeFrom="page"><wp:posOffset>${EMU(anchor.y)}</wp:posOffset></wp:positionV>` +
      `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapSquare wrapText="bothSides"/>` +
      `<wp:docPr id="${id}" name="图片 ${id}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
      graphic + `</wp:anchor></w:drawing></w:r>`;
  }

  function sectPr(W, H, m, last) {
    const orient = W > H ? ' w:orient="landscape"' : '';
    return `<w:sectPr>${last ? '' : '<w:type w:val="nextPage"/>'}<w:pgSz w:w="${tw(W)}" w:h="${tw(H)}"${orient}/>` +
      `<w:pgMar w:top="${tw(m.top)}" w:right="${tw(m.right)}" w:bottom="${tw(m.bottom)}" w:left="${tw(m.left)}" w:header="0" w:footer="0" w:gutter="0"/>` +
      `<w:docGrid w:linePitch="312"/></w:sectPr>`;
  }

  /** 把一个画布区域（单位：点）裁成图片 */
  function cropCanvas(pg, box, type) {
    const s = pg.scale;
    const sx = Math.floor(box.x0 * s), sy = Math.floor(box.y0 * s);
    const sw = Math.max(1, Math.min(pg.canvas.width - sx, Math.ceil((box.x1 - box.x0) * s)));
    const sh = Math.max(1, Math.min(pg.canvas.height - sy, Math.ceil((box.y1 - box.y0) * s)));
    const c = document.createElement('canvas');
    c.width = sw; c.height = sh;
    c.getContext('2d').drawImage(pg.canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    return new Promise(res => c.toBlob(b => { c.width = c.height = 0; res(b); }, type, 0.9));
  }

  const DOC_NS = 'xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

  class DocxWriter {
    constructor() { this.body = []; this.media = []; this.nextId = 1; }
    addImage(blob, ext) {
      const n = this.media.length + 1;
      this.media.push({ name: `image${n}.${ext}`, blob, rid: 'rIdImg' + n });
      return 'rIdImg' + n;
    }
    /** 整页作为一张图片 */
    async addPageImage(pg, last) {
      const blob = await cropCanvas(pg, { x0: 0, y0: 0, x1: pg.W, y1: pg.H }, 'image/jpeg');
      const rid = this.addImage(blob, 'jpg');
      const m = { top: 0, right: 0, bottom: 0, left: 0 };
      // 图片稍微缩一点，避免 Word 因为段落标记多出一页空白
      const k = 0.985;
      const w = pg.W * k, h = pg.H * k;
      this.body.push(`<w:p><w:pPr><w:spacing w:before="${tw(pg.H * (1 - k) / 2)}" w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/>` +
        `${last ? '' : sectPr(pg.W, pg.H, m, false)}</w:pPr>${drawingXml(rid, this.nextId++, w, h)}</w:p>`);
      if (last) this.finalSect = sectPr(pg.W, pg.H, m, true);
    }
    /** 可编辑文字页 */
    async addTextPage(pg, last) {
      const { blocks, margins } = layoutPage(pg);
      const out = [];
      const floats = [];
      for (const b of blocks) {
        if (b.type === 'img') {
          const blob = await cropCanvas(pg, b.im, 'image/jpeg');
          const rid = this.addImage(blob, 'jpg');
          const w = b.im.x1 - b.im.x0, h = b.im.y1 - b.im.y0;
          if (b.float) { floats.push(drawingXml(rid, this.nextId++, w, h, { x: b.im.x0, y: b.im.y0 })); continue; }
          const maxW = pg.W - margins.left - margins.right;
          const k = Math.min(1, maxW / w);
          out.push(`<w:p><w:pPr><w:spacing w:before="${tw(b.before)}" w:after="0" w:line="240" w:lineRule="auto"/>` +
            `<w:ind w:left="${b.align === 'left' ? tw(Math.max(0, b.im.x0 - margins.left)) : 0}"/><w:jc w:val="${b.align}"/></w:pPr>` +
            `${drawingXml(rid, this.nextId++, w * k, h * k)}</w:p>`);
          continue;
        }
        let ppr = `<w:spacing w:before="${tw(b.before)}" w:after="0" w:line="${tw(b.lineH)}" w:lineRule="exact"/>`;
        if (b.tabs && b.tabs.length) ppr = `<w:tabs>${b.tabs.map(t => `<w:tab w:val="left" w:pos="${tw(t)}"/>`).join('')}</w:tabs>` + ppr;
        const fl = b.firstLine || 0;
        const indL = Math.max(0, b.indLeft || 0);
        const ind = fl >= 0
          ? `<w:ind w:left="${tw(indL)}" w:right="${tw(b.indRight || 0)}" w:firstLine="${tw(fl)}"/>`
          : `<w:ind w:left="${tw(indL)}" w:right="${tw(b.indRight || 0)}" w:hanging="${tw(Math.min(-fl, indL))}"/>`;
        ppr += ind + `<w:jc w:val="${b.align}"/>`;
        out.push(`<w:p><w:pPr>${ppr}</w:pPr>${b.runs.map(runXml).join('')}</w:p>`);
      }
      if (!out.length) out.push('<w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr></w:p>');
      // 浮动图片挂在这一页的第一段上（位置相对整页，所以挂在哪段都一样）
      if (floats.length) out[0] = out[0].replace(/<\/w:pPr>/, '</w:pPr>' + floats.join(''));
      // 分节符放在这一页最后一段的段落属性里
      if (!last) {
        const i = out.length - 1;
        out[i] = out[i].replace(/<\/w:pPr>/, sectPr(pg.W, pg.H, margins, false) + '</w:pPr>');
      } else {
        this.finalSect = sectPr(pg.W, pg.H, margins, true);
      }
      this.body.push(...out);
    }
    async build() {
      const zip = new JSZip();
      const exts = new Set(this.media.map(m => m.name.split('.').pop()));
      zip.file('[Content_Types].xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
        (exts.has('jpg') ? '<Default Extension="jpg" ContentType="image/jpeg"/>' : '') +
        (exts.has('png') ? '<Default Extension="png" ContentType="image/png"/>' : '') +
        `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
        `<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>` +
        `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
        `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`);
      zip.file('_rels/.rels',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
        `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`);
      const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
      zip.file('docProps/core.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
        `<dc:title>${esc(this.title || '')}</dc:title><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`);
      zip.file('docProps/app.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>常用功能集合</Application></Properties>`);
      zip.file('word/_rels/document.xml.rels',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        `<Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>` +
        this.media.map(m => `<Relationship Id="${m.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${m.name}"/>`).join('') +
        `</Relationships>`);
      zip.file('word/settings.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
        `<w:defaultTabStop w:val="420"/><w:characterSpacingControl w:val="compressPunctuation"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`);
      zip.file('word/styles.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
        `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="宋体" w:cs="Calibri"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault>` +
        `<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
        `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:widowControl w:val="0"/><w:snapToGrid w:val="0"/></w:pPr></w:style></w:styles>`);
      zip.file('word/document.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${DOC_NS}><w:body>${this.body.join('')}${this.finalSect || ''}</w:body></w:document>`);
      for (const m of this.media) zip.file('word/media/' + m.name, m.blob);
      return zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', compression: 'DEFLATE' });
    }
  }

  // ---------- 界面 ----------
  function render(container) {
    container.innerHTML = `
      <div class="crop-tool p2w-tool">
        <label class="crop-drop" id="p2wDrop">
          <input type="file" accept=".pdf,application/pdf" id="p2wFile" hidden>
          <div class="crop-drop-icon">📑</div>
          <div><strong>点击选择 PDF 文件</strong>，或把文件拖到这里</div>
          <div class="crop-hint">转换成 Word（.docx）· 在你的浏览器里本地转换，文件不会上传</div>
        </label>

        <div class="p2w-work" id="p2wWork" hidden>
          <div class="crop-toolbar p2w-toolbar">
            <span class="p2w-name" id="p2wName"></span>
            <span class="crop-pane-meta" id="p2wInfo"></span>
            <label class="crop-label">转换方式
              <select id="p2wMode" class="p2w-select">
                <option value="text">可编辑文字（推荐）</option>
                <option value="image">每页转成图片（版面完全一样，文字不能编辑）</option>
              </select>
            </label>
            <button type="button" class="crop-btn primary" id="p2wDownload" disabled>下载 Word</button>
            <button type="button" class="crop-btn" id="p2wChange">换一个文件</button>
          </div>
          <div class="crop-hint p2w-hint" id="p2wHint">「可编辑文字」会尽量保留段落、字号、粗体和图片；表格、复杂排版转换后可能需要手动调整一下。
            没有文字层的页面（扫描件、拍照转的 PDF）会整页作为图片放进 Word。</div>
          <div class="p2w-notice" id="p2wNotice" hidden></div>
          <div class="bgr-status p2w-status" id="p2wStatus" hidden>
            <div id="p2wStatusText"></div>
            <div class="bgr-bar"><div id="p2wBar"></div></div>
          </div>
          <div class="crop-compare p2w-compare" id="p2wCompare" hidden>
            <div class="crop-pane">
              <div class="crop-pane-head"><strong>原 PDF</strong></div>
              <div class="p2w-pane-body" id="p2wLeft"></div>
            </div>
            <div class="crop-pane">
              <div class="crop-pane-head"><strong>转换后的 Word</strong><span class="crop-pane-meta">预览，实际以 Word / WPS 打开为准</span></div>
              <div class="p2w-pane-body p2w-docx" id="p2wRight" lang="zh-CN"></div>
              <div id="p2wStyles"></div>
            </div>
          </div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('p2wDrop'), fileInput = $('p2wFile'), work = $('p2wWork');
    const modeSel = $('p2wMode'), downloadBtn = $('p2wDownload');
    const left = $('p2wLeft'), right = $('p2wRight'), styles = $('p2wStyles'), compare = $('p2wCompare');
    const statusBox = $('p2wStatus'), statusText = $('p2wStatusText'), bar = $('p2wBar'), notice = $('p2wNotice');

    let fileName = 'document';
    let fileData = null;      // PDF 原始数据
    let password = null;
    let result = null;        // 生成的 docx
    let job = 0;

    function setStatus(text, progress, isError) {
      if (text == null) { statusBox.hidden = true; return; }
      statusBox.hidden = false;
      statusBox.classList.toggle('error', !!isError);
      statusText.textContent = text;
      bar.parentElement.hidden = progress == null;
      if (progress != null) bar.style.width = Math.round(progress * 100) + '%';
    }

    function openPdf(lib) {
      const task = lib.getDocument({
        data: fileData.slice(0),
        password: password || undefined,
        cMapUrl: abs(PDFJS + 'cmaps/'),
        cMapPacked: true,
        standardFontDataUrl: abs(PDFJS + 'standard_fonts/'),
        wasmUrl: abs(PDFJS + 'wasm/'),
        iccUrl: abs(PDFJS + 'iccs/'),
        fontExtraProperties: true,
        isEvalSupported: false,
        enableXfa: false
      });
      task.onPassword = (update, reason) => {
        const p = prompt(reason === lib.PasswordResponses.INCORRECT_PASSWORD ? '密码不对，请重新输入 PDF 的打开密码：' : '这个 PDF 有打开密码，请输入：');
        if (p == null) { task.destroy(); return; }
        password = p;
        update(p);
      };
      return task;
    }

    async function convert() {
      if (!fileData) return;
      const my = ++job;
      const mode = modeSel.value;
      result = null;
      downloadBtn.disabled = true;
      notice.hidden = true;
      compare.hidden = true;
      left.innerHTML = ''; right.innerHTML = ''; styles.innerHTML = '';
      setStatus('正在读取 PDF…', 0);
      let pdf = null, task = null;
      try {
        const lib = await loadPdfjs();
        await loadZip();
        if (my !== job) return;
        task = openPdf(lib);
        pdf = await task.promise;
        if (my !== job) return;
        const n = pdf.numPages;
        $('p2wInfo').textContent = `共 ${n} 页`;
        const writer = new DocxWriter();
        writer.title = fileName;
        const imagePages = [], garbledPages = [];
        for (let i = 1; i <= n; i++) {
          setStatus(`正在转换第 ${i} / ${n} 页…`, (i - 1) / n);
          await nextFrame();
          if (my !== job) return;
          const page = await pdf.getPage(i);
          const pg = await readPage(lib, page, n > 60 ? 1.5 : 2);
          // 左侧原 PDF 预览
          const thumb = document.createElement('img');
          thumb.className = 'p2w-page';
          thumb.alt = `第 ${i} 页`;
          thumb.src = await new Promise(r => pg.canvas.toBlob(b => r(URL.createObjectURL(b)), 'image/jpeg', 0.8));
          left.appendChild(thumb);

          const text = pg.items.map(t => t.str).join('');
          const chars = text.replace(/\s/g, '').length;
          let asImage = mode === 'image';
          if (!asImage && chars < 5) { asImage = true; imagePages.push(i); }
          else if (!asImage && garbageRatio(text) > 0.3) { asImage = true; garbledPages.push(i); }
          if (asImage) await writer.addPageImage(pg, i === n);
          else await writer.addTextPage(pg, i === n);
          pg.canvas.width = pg.canvas.height = 0;
          page.cleanup();
        }
        setStatus('正在生成 Word 文件…', 1);
        result = await writer.build();
        if (my !== job) return;

        const msgs = [];
        const list = a => a.length > 8 ? a.slice(0, 8).join('、') + ` 等 ${a.length} 页` : a.join('、');
        if (imagePages.length) {
          msgs.push(imagePages.length === n
            ? '这个 PDF 没有文字层（可能是扫描件或拍照生成的），每页都已作为图片放进 Word，文字暂时不能直接编辑。'
            : `第 ${list(imagePages)} 页没有文字层（扫描件或图片），已整页作为图片放进 Word。`);
        }
        if (garbledPages.length) msgs.push(`第 ${list(garbledPages)} 页的文字提取出来是乱码（PDF 的字体缺少编码信息），已整页作为图片放进 Word。`);
        if (msgs.length) { notice.textContent = msgs.join(' '); notice.hidden = false; }

        // 右侧 Word 预览
        setStatus('正在显示预览…', 1);
        try {
          await loadDocxPreview();
          await docx.renderAsync(result, right, styles, {
            className: 'docx', inWrapper: true, breakPages: true, ignoreLastRenderedPageBreak: true, useBase64URL: false, experimental: true
          });
        } catch (e) { console.warn('预览失败', e); right.textContent = '预览失败，但可以直接下载 Word 文件查看。'; }
        if (my !== job) return;
        compare.hidden = false;
        fitPreview();
        setStatus(null);
        downloadBtn.disabled = false;
      } catch (err) {
        if (my !== job) return;
        console.error(err);
        const msg = err && err.name === 'PasswordException' ? '没有输入正确的打开密码'
          : err && err.name === 'InvalidPDFException' ? '文件不是有效的 PDF，或者已经损坏' : (err.message || err);
        setStatus(`转换失败：${msg}。可以点「换一个文件」重试。`, null, true);
      } finally {
        if (task) task.destroy();
      }
    }

    async function loadFile(file) {
      if (!file) return;
      if (!/\.pdf$/i.test(file.name || '') && file.type !== 'application/pdf') { alert('请选择 PDF 文件（.pdf）'); return; }
      fileName = (file.name || 'document').replace(/\.[^.]+$/, '') || 'document';
      password = null;
      drop.hidden = true; work.hidden = false;
      $('p2wName').textContent = file.name;
      $('p2wInfo').textContent = '';
      fileData = new Uint8Array(await file.arrayBuffer());
      convert();
    }

    fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
    ['dragenter', 'dragover'].forEach(ev => container.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => container.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
    container.addEventListener('drop', e => loadFile(e.dataTransfer.files[0]));
    $('p2wChange').addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });
    modeSel.addEventListener('change', convert);

    // Word 预览的页面按窗格宽度缩放，和左边的 PDF 页面一样宽
    function fitPreview() {
      const wrap = right.querySelector('.docx-wrapper');
      const sec = right.querySelector('section.docx');
      if (!wrap || !sec) return;
      wrap.style.zoom = '';
      const avail = right.clientWidth - 32;
      if (avail > 0 && sec.offsetWidth > 0) wrap.style.zoom = Math.min(1.5, avail / sec.offsetWidth);
    }
    window.addEventListener('resize', () => { if (container.isConnected) fitPreview(); });

    // 左右两边一起滚动
    let syncing = false;
    const sync = (a, b) => a.addEventListener('scroll', () => {
      if (syncing) { syncing = false; return; }
      const r = a.scrollTop / Math.max(1, a.scrollHeight - a.clientHeight);
      syncing = true;
      b.scrollTop = r * (b.scrollHeight - b.clientHeight);
    });
    sync(left, right); sync(right, left);

    downloadBtn.addEventListener('click', () => {
      if (!result) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(result);
      a.download = `${fileName}.docx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
  }

  MODULES.find(m => m.id === 'file').tools.push({
    id: 'pdf-to-word',
    name: 'PDF 转 Word',
    desc: '把 PDF 转换成可编辑的 Word（.docx），扫描件自动按图片放入，在浏览器本地完成',
    render
  });
})();
