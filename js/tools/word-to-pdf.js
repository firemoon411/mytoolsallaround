/**
 * 文件处理 → Word 转 PDF
 * 用 docx-preview 在浏览器里把 .docx 排版成页面，再用 html2canvas-pro + jsPDF 逐页生成 PDF。
 * 全程本地处理，文件不会上传。运行库都放在本站 vendor/docx2pdf/ 下，不依赖国外 CDN。
 * 中文使用电脑上已安装的字体显示（文档里指定的字体没有时，浏览器会自动换成系统中文字体）。
 */
(function () {
  const LIB = 'vendor/docx2pdf/';
  const PX2PT = 0.75;   // CSS 像素 → PDF 点（96 dpi → 72 dpi）

  const loaded = {};
  function loadScript(name) {
    if (!loaded[name]) {
      loaded[name] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = LIB + name;
        s.onload = resolve;
        s.onerror = () => { delete loaded[name]; reject(new Error('运行库加载失败，请检查网络后重试')); };
        document.head.appendChild(s);
      });
    }
    return loaded[name];
  }
  const loadRenderer = () => loadScript('jszip.min.js').then(() => loadScript('docx-preview.min.js'));
  const loadPdfLibs = () => Promise.all([loadScript('html2canvas-pro.min.js'), loadScript('jspdf.umd.min.js')]);

  const nextFrame = () => new Promise(r => setTimeout(r, 0));

  /**
   * 一个 Word 页面（section）的内容如果超出了纸张高度（文档里没有 Word 记录的分页位置时会这样），
   * 就要拆成几页。页眉在上边距里、页脚在下边距里，每一页都重复画；正文部分尽量切在两行文字之间。
   * 返回正文切片 [[起点, 终点], ...]，单位为 CSS 像素，相对于 section 顶部；返回 null 表示不用拆。
   */
  function pageSlices(section, pageH, padTop, padBottom) {
    const total = section.scrollHeight;
    if (total <= pageH + 2) return null;
    const bodyEnd = total - padBottom;
    const room = pageH - padTop - padBottom;   // 每页正文高度

    const top = section.getBoundingClientRect().top;
    const marks = [];
    const addRect = r => { if (r.height > 0) marks.push([r.top - top, r.bottom - top]); };
    const article = section.querySelector('article') || section;
    article.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6').forEach(el => {
      if (el.closest('td, th')) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      [...range.getClientRects()].forEach(addRect);
    });
    article.querySelectorAll('tr, img, svg, canvas').forEach(el => {
      if (el.tagName !== 'TR' && el.closest('td, th')) return;
      addRect(el.getBoundingClientRect());
    });

    // y 是否穿过某一行文字 / 某个表格行 / 图片
    const crosses = y => marks.some(([a, b]) => a < y - 0.5 && b > y + 0.5);
    const candidates = [...new Set(marks.map(m => Math.ceil(m[1])))].sort((a, b) => a - b);

    const slices = [];
    let start = padTop;
    while (bodyEnd - start > room + 1) {
      const limit = start + room;
      const minCut = start + room * 0.5;
      let cut = 0;
      for (const c of candidates) {
        if (c > limit) break;
        if (c > minCut && !crosses(c)) cut = c;
      }
      if (!cut) cut = Math.floor(limit);   // 实在找不到（比如一张超长图片），就硬切
      slices.push([start, cut]);
      start = cut;
    }
    slices.push([start, bodyEnd]);
    return slices;
  }

  function pageBox(sec) {
    const cs = getComputedStyle(sec);
    return {
      W: sec.offsetWidth,
      H: parseFloat(cs.minHeight) || sec.offsetHeight,
      padTop: parseFloat(cs.paddingTop) || 0,
      padBottom: parseFloat(cs.paddingBottom) || 0
    };
  }
  const countPages = sec => {
    const b = pageBox(sec);
    const sl = pageSlices(sec, b.H, b.padTop, b.padBottom);
    return sl ? sl.length : 1;
  };

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool w2p-tool">
        <label class="crop-drop" id="w2pDrop">
          <input type="file" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" id="w2pFile" hidden>
          <div class="crop-drop-icon">📄</div>
          <div><strong>点击选择 Word 文件</strong>，或把文件拖到这里</div>
          <div class="crop-hint">支持 .docx 格式 · 在你的浏览器里本地转换，文件不会上传</div>
          <div class="crop-hint">老的 .doc 格式请先用 Word / WPS 打开，另存为 .docx 再转换</div>
        </label>

        <div class="w2p-work" id="w2pWork" hidden>
          <div class="crop-toolbar w2p-toolbar">
            <span class="w2p-name" id="w2pName"></span>
            <span class="crop-pane-meta" id="w2pInfo"></span>
            <label class="crop-label">清晰度
              <select id="w2pScale" class="w2p-select">
                <option value="2">标准（文件较小）</option>
                <option value="3">高清</option>
              </select>
            </label>
            <button type="button" class="crop-btn primary" id="w2pDownload" disabled>下载 PDF</button>
            <button type="button" class="crop-btn" id="w2pPrint" disabled title="用浏览器的打印功能保存，PDF 里的文字可以复制">打印 / 另存为 PDF</button>
            <button type="button" class="crop-btn" id="w2pChange">换一个文件</button>
          </div>
          <div class="crop-hint w2p-hint">下面是转换效果预览。「下载 PDF」直接得到 PDF 文件（每页保存为图片，文字不能复制）；
            想要文字可复制，点「打印 / 另存为 PDF」，在打印窗口的「目标打印机」里选「另存为 PDF」。</div>
          <div class="bgr-status w2p-status" id="w2pStatus" hidden>
            <div id="w2pStatusText"></div>
            <div class="bgr-bar"><div id="w2pBar"></div></div>
          </div>
          <div class="w2p-preview" id="w2pPreview" lang="zh-CN"></div>
          <div id="w2pStyles"></div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('w2pDrop'), fileInput = $('w2pFile'), work = $('w2pWork');
    const preview = $('w2pPreview'), styles = $('w2pStyles');
    const downloadBtn = $('w2pDownload'), printBtn = $('w2pPrint');
    const statusBox = $('w2pStatus'), statusText = $('w2pStatusText'), bar = $('w2pBar');

    let fileName = 'document';
    let job = 0;
    let busy = false;

    function setStatus(text, progress, isError) {
      if (text == null) { statusBox.hidden = true; return; }
      statusBox.hidden = false;
      statusBox.classList.toggle('error', !!isError);
      statusText.textContent = text;
      bar.parentElement.hidden = progress == null;
      if (progress != null) bar.style.width = Math.round(progress * 100) + '%';
    }
    const sections = () => [...preview.querySelectorAll('section.docx')];

    // ---------- 载入并排版 ----------
    async function loadFile(file) {
      if (!file) return;
      if (!/\.docx$/i.test(file.name || '')) {
        alert(/\.doc$/i.test(file.name || '')
          ? '暂不支持老的 .doc 格式，请先用 Word / WPS 打开，另存为 .docx 后再转换'
          : '请选择 Word 文件（.docx）');
        return;
      }
      if (busy) return;
      const my = ++job;
      fileName = file.name.replace(/\.[^.]+$/, '') || 'document';
      drop.hidden = true; work.hidden = false;
      $('w2pName').textContent = file.name;
      $('w2pInfo').textContent = '';
      preview.innerHTML = ''; styles.innerHTML = '';
      downloadBtn.disabled = printBtn.disabled = true;
      setStatus('正在读取文档…');
      try {
        await loadRenderer();
        if (my !== job) return;
        await docx.renderAsync(file, preview, styles, {
          className: 'docx',
          inWrapper: true,
          breakPages: true,
          ignoreLastRenderedPageBreak: false,  // 按 Word 保存时记录的分页位置分页
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
          useBase64URL: true,                   // 图片用 base64，生成 PDF 时才能画出来
          experimental: true                    // 支持制表位对齐（目录里的点线等）
        });
        if (my !== job) return;
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
        const list = sections();
        if (!list.length) throw new Error('文档里没有可显示的内容');
        const n = list.reduce((sum, sec) => sum + countPages(sec), 0);
        $('w2pInfo').textContent = `共 ${n} 页`;
        setStatus(null);
        downloadBtn.disabled = printBtn.disabled = false;
      } catch (err) {
        if (my !== job) return;
        console.error(err);
        setStatus(`读取失败：${err.message || err}。请确认文件是正常的 .docx（没有加密），或点「换一个文件」。`, null, true);
      }
    }

    fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
    ['dragenter', 'dragover'].forEach(ev => container.addEventListener(ev, e => {
      e.preventDefault(); drop.classList.add('over');
    }));
    ['dragleave', 'drop'].forEach(ev => container.addEventListener(ev, e => {
      e.preventDefault(); drop.classList.remove('over');
    }));
    container.addEventListener('drop', e => loadFile(e.dataTransfer.files[0]));
    $('w2pChange').addEventListener('click', () => { if (!busy) { fileInput.value = ''; fileInput.click(); } });

    // ---------- 生成 PDF ----------
    downloadBtn.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      downloadBtn.disabled = printBtn.disabled = true;
      const scale = +$('w2pScale').value;
      try {
        setStatus('正在准备…', 0);
        await loadPdfLibs();
        const list = sections();
        let pdf = null, done = 0;
        for (const sec of list) {
          const { W, H, padTop, padBottom } = pageBox(sec);
          setStatus(`正在生成第 ${done + 1} / ${list.length} 部分…`, done / list.length);
          await nextFrame();

          const shot = await html2canvas(sec, {
            scale,
            backgroundColor: '#ffffff',
            useCORS: true,
            logging: false,
            windowWidth: document.documentElement.scrollWidth,
            onclone: doc => doc.querySelectorAll('section.docx').forEach(s => { s.style.boxShadow = 'none'; })
          });
          const k = shot.width / W;   // 实际缩放比例
          const total = shot.height / k;

          const slices = pageSlices(sec, H, padTop, padBottom);
          for (const slice of slices || [null]) {
            const page = document.createElement('canvas');
            page.width = Math.round(W * k);
            page.height = Math.round(H * k);
            const ctx = page.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, page.width, page.height);
            // 把截图里 [y0, y1) 这一段画到页面的 dy 位置
            const copy = (y0, y1, dy) => {
              const sy = Math.round(y0 * k), sh = Math.min(Math.round((y1 - y0) * k), shot.height - sy);
              if (sh > 0) ctx.drawImage(shot, 0, sy, shot.width, sh, 0, Math.round(dy * k), page.width, sh);
            };
            if (!slice) copy(0, Math.min(total, H), 0);
            else {
              copy(0, padTop, 0);                                  // 页眉
              copy(slice[0], slice[1], padTop);                    // 正文
              copy(total - padBottom, total, H - padBottom);       // 页脚
            }

            const wPt = W * PX2PT, hPt = H * PX2PT;
            const orient = wPt > hPt ? 'l' : 'p';
            if (!pdf) pdf = new jspdf.jsPDF({ unit: 'pt', format: [wPt, hPt], orientation: orient, compress: true });
            else pdf.addPage([wPt, hPt], orient);
            pdf.addImage(page.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, wPt, hPt, undefined, 'FAST');
            page.width = page.height = 0;
          }
          shot.width = shot.height = 0;
          done++;
        }
        setStatus('正在保存…', 1);
        const blob = pdf.output('blob');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `${fileName}.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        setStatus(null);
      } catch (err) {
        console.error(err);
        setStatus(`生成失败：${err.message || err}。可以试试「打印 / 另存为 PDF」。`, null, true);
      } finally {
        busy = false;
        downloadBtn.disabled = printBtn.disabled = false;
      }
    });

    // ---------- 打印 / 另存为 PDF（文字可复制） ----------
    printBtn.addEventListener('click', () => {
      const first = sections()[0];
      if (!first) return;
      const cs = getComputedStyle(first);
      const w = first.offsetWidth * PX2PT;
      const h = (parseFloat(cs.minHeight) || first.offsetHeight) * PX2PT;
      const pageStyle = document.createElement('style');
      pageStyle.textContent = `@page { size: ${w.toFixed(1)}pt ${h.toFixed(1)}pt; margin: 0; }`;
      document.head.appendChild(pageStyle);
      document.body.classList.add('w2p-print');
      const title = document.title;
      document.title = fileName;   // 另存为 PDF 时默认文件名
      const cleanup = () => {
        document.body.classList.remove('w2p-print');
        pageStyle.remove();
        document.title = title;
        window.removeEventListener('afterprint', cleanup);
      };
      window.addEventListener('afterprint', cleanup);
      window.print();
      setTimeout(() => { if (!matchMedia('print').matches) cleanup(); }, 1000);
    });
  }

  MODULES.find(m => m.id === 'file').tools.push({
    id: 'word-to-pdf',
    name: 'Word 转 PDF',
    desc: '把 .docx 文档转换成 PDF，保留排版，在浏览器本地完成',
    render
  });
})();
