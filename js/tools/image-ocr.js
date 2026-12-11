/**
 * 其他 → 图片文字识别（OCR）
 * 上传 / 拖入 / 粘贴一张图片 → 找出图里的文字并识别（中文、英文为主，也支持繁体、日文）→ 可编辑、复制、下载 TXT。
 * 原图上用绿框标出每一行文字（把握不大的标成橙色），点框可在右边选中那一行。
 * 识别引擎在 js/tools/ppocr-engine.js（PP-OCRv5，和「提取硬字幕」共用同一份模型），图片不会上传。
 */
(function () {
  const MAX_SIDE = 4000;        // 检测时缩放后的最长边上限
  const MAX_PIXELS = 4e6;       // 检测时的像素总数上限（太大会很慢）
  const MIN_SIDE = 960;         // 小图检测前放大到这个尺寸
  const LOW_SCORE = 0.75;       // 低于它的行标橙色，提示可能认错
  const DROP_SCORE = 0.5;       // 低于它的当作杂物丢掉

  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const isCJK = ch => /[　-ヿ㐀-鿿豈-﫿＀-￯]/.test(ch || '');

  // 把识别出的行拼成文字。paragraph=true 时，把同一段里自动换行的几行接起来。
  // 返回 { text, ranges }，ranges[i] 是第 i 行在 text 里的 [开始, 结束)
  function compose(rows, paragraph) {
    let text = '';
    const ranges = [];
    if (!rows.length) return { text, ranges };
    const right = Math.max(...rows.map(r => r.x + r.w));
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i], prev = rows[i - 1];
      if (i > 0) {
        let sep = '\n';
        if (paragraph && prev.parts === 1 && r.parts === 1) {
          const h = Math.min(prev.h, r.h);
          const gap = r.y - (prev.y + prev.h);
          const similar = Math.abs(prev.h - r.h) < 0.35 * Math.max(prev.h, r.h);
          const prevFull = prev.x + prev.w > right - 2.5 * h;    // 上一行几乎写满了才是自动换行
          const aligned = Math.abs(r.x - prev.x) < 3 * h;
          const endsSentence = /[。！？：；.!?:;]$/.test(prev.text) && !prevFull;
          if (gap < 0.6 * h && similar && prevFull && aligned && !endsSentence) {
            sep = isCJK(prev.text.slice(-1)) || isCJK(r.text[0]) ? '' : (prev.text.endsWith('-') ? '' : ' ');
          }
        }
        text += sep;
      }
      ranges.push([text.length, text.length + r.text.length]);
      text += r.text;
    }
    return { text, ranges };
  }

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool iocr">
        <label class="crop-drop" id="ioDrop">
          <input type="file" accept="image/*" id="ioFile" hidden>
          <div class="crop-drop-icon">🔤</div>
          <div><strong>点击选择图片</strong>，或把图片拖到这里，也可以直接 <strong>Ctrl+V 粘贴</strong>截图</div>
          <div class="crop-hint">支持中文（简体、繁体）、英文、日文 · 图片只在你的浏览器里识别，不会上传</div>
        </label>

        <div class="crop-work" id="ioWork" hidden>
          <div class="crop-compare">
            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>原图</strong>
                <span class="crop-pane-meta" id="ioInfo"></span>
              </div>
              <div class="crop-pane-body">
                <div class="io-stage" id="ioStage">
                  <canvas id="ioCanvas"></canvas>
                  <svg id="ioSvg" class="io-svg" preserveAspectRatio="none"></svg>
                </div>
              </div>
              <div class="crop-hint">绿框是识别到的文字，<span class="io-low-tag">橙框</span>表示把握不大、请重点检查。点一个框，右边会选中对应的文字。</div>
              <div class="crop-actions">
                <button type="button" class="crop-btn" id="ioLeft">向左转 90°</button>
                <button type="button" class="crop-btn" id="ioRight">向右转 90°</button>
                <button type="button" class="crop-btn" id="ioChange">换一张图片</button>
              </div>
            </section>

            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>识别结果</strong>
                <span class="crop-pane-meta" id="ioCount"></span>
              </div>
              <div class="io-opts">
                <label><input type="radio" name="ioMode" value="line" checked> 按原图分行</label>
                <label><input type="radio" name="ioMode" value="para"> 合并成段落</label>
              </div>
              <div class="vc-progress" id="ioProgress" hidden>
                <div class="vc-bar"><div id="ioBar"></div></div>
                <span id="ioPct">0%</span>
              </div>
              <div class="vc-msg" id="ioMsg"></div>
              <textarea id="ioText" class="io-text" spellcheck="false" placeholder="识别出的文字会显示在这里，可以直接修改"></textarea>
              <div class="crop-actions">
                <button type="button" class="crop-btn" id="ioCopy">复制文字</button>
                <button type="button" class="crop-btn primary" id="ioTxt">下载 TXT</button>
              </div>
              <div class="crop-hint">
                说明：文字识别不是 100% 准确，手写、艺术字、很小或很模糊的字容易认错，请对照原图检查。
                第一次使用需要下载约 21 MB 的识别模型，之后会保存在浏览器里（和「提取硬字幕」共用）。
              </div>
            </section>
          </div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('ioDrop'), fileInput = $('ioFile'), work = $('ioWork');
    const canvas = $('ioCanvas'), svg = $('ioSvg'), textEl = $('ioText'), msg = $('ioMsg');

    let img = null, fileName = 'image', rotation = 0;
    let rows = [];            // [{x,y,w,h,text,score,parts,boxes:[...]}]
    let ranges = [];
    let dirty = false;        // 用户改过文字后，框和文字的对应关系就不准了
    let jobId = 0;
    let active = -1;

    // ---------- 载入图片 ----------
    function loadFile(f) {
      if (!f) return;
      if (!(f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(f.name || ''))) {
        alert('请选择图片文件');
        return;
      }
      fileName = (f.name || 'image').replace(/\.[^.]+$/, '') || 'image';
      const url = URL.createObjectURL(f);
      const im = new Image();
      im.onload = () => {
        img = im; rotation = 0;
        drop.hidden = true; work.hidden = false;
        draw();
        run();
      };
      im.onerror = () => { URL.revokeObjectURL(url); alert('无法读取这张图片，请换一张试试'); };
      im.src = url;
    }
    fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
    ['dragenter', 'dragover'].forEach(ev => container.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => container.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
    container.addEventListener('drop', e => loadFile(e.dataTransfer.files[0]));
    function onPaste(e) {
      if (!container.isConnected) { document.removeEventListener('paste', onPaste); return; }
      const item = [...((e.clipboardData || {}).items || [])].find(i => i.type.startsWith('image/'));
      if (item) { e.preventDefault(); loadFile(item.getAsFile()); }
    }
    document.addEventListener('paste', onPaste);
    $('ioChange').addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });

    // 按当前旋转角度把图片画到 canvas（识别和显示都用它）
    function draw() {
      const w = img.naturalWidth, h = img.naturalHeight;
      const swap = rotation % 180 !== 0;
      canvas.width = swap ? h : w; canvas.height = swap ? w : h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff';                     // 透明背景当白底，黑字才认得出
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate(rotation * Math.PI / 180);
      ctx.drawImage(img, -w / 2, -h / 2);
      ctx.restore();
      svg.setAttribute('viewBox', `0 0 ${canvas.width} ${canvas.height}`);
      svg.innerHTML = '';
      $('ioInfo').textContent = `${canvas.width} × ${canvas.height}`;
    }
    function rotate(d) {
      if (!img) return;
      rotation = (rotation + d + 360) % 360;
      draw();
      run();
    }
    $('ioLeft').addEventListener('click', () => rotate(-90));
    $('ioRight').addEventListener('click', () => rotate(90));

    // ---------- 识别 ----------
    function setProgress(p) {
      $('ioProgress').hidden = p == null;
      if (p == null) return;
      $('ioBar').style.width = (p * 100).toFixed(1) + '%';
      $('ioPct').textContent = Math.floor(p * 100) + '%';
    }

    async function run() {
      const id = ++jobId;
      rows = []; ranges = []; active = -1; dirty = false;
      textEl.value = ''; $('ioCount').textContent = '';
      drawBoxes();
      const started = performance.now();
      setProgress(0);
      msg.textContent = '正在加载识别模型…';
      try {
        const engine = await PPOCR.getEngine(p => {
          if (id === jobId) { msg.textContent = `正在下载识别模型… ${Math.floor(p * 100)}%（只需下载一次）`; setProgress(p * 0.3); }
        });
        if (id !== jobId) return;
        msg.textContent = '正在查找文字位置…';
        setProgress(0.3);
        await new Promise(r => setTimeout(r, 30));
        const det = await PPOCR.detect(engine, canvas, { maxSide: MAX_SIDE, maxPixels: MAX_PIXELS, minSide: MIN_SIDE });
        if (id !== jobId) return;
        const segs = PPOCR.groupLines(det.boxes.slice());
        const total = segs.reduce((a, s) => a + s.parts.length, 0);
        let done = 0;
        const out = [];
        for (const seg of segs) {
          const parts = [];
          for (const p of seg.parts) {
            const r = await PPOCR.recognize(engine, canvas, p);
            if (id !== jobId) return;
            done++;
            if (r.text && r.score >= DROP_SCORE) parts.push({ ...p, text: r.text, score: r.score });
            if (done % 4 === 0 || done === total) {
              setProgress(0.35 + 0.65 * done / total);
              msg.textContent = `正在识别文字… ${done} / ${total}`;
              await new Promise(r => setTimeout(r, 0));
            }
          }
          if (!parts.length) continue;
          const u = PPOCR.unionBox(parts);
          out.push({
            ...u,
            text: parts.map(p => p.text).join('   '),
            score: Math.min(...parts.map(p => p.score)),
            parts: parts.length,
            boxes: parts
          });
          // 边识别边显示
          rows = out; showText(); drawBoxes();
        }
        rows = out;
        showText(); drawBoxes();
        setProgress(null);
        const secs = ((performance.now() - started) / 1000).toFixed(1);
        const low = rows.filter(r => r.score < LOW_SCORE).length;
        msg.textContent = rows.length
          ? `完成，用时 ${secs} 秒，识别出 ${rows.length} 行文字${low ? `，其中 ${low} 行把握不大（橙框）` : ''}。`
          : '没有找到文字。如果图片是横躺或倒着的，可以先旋转再识别。';
      } catch (err) {
        if (id !== jobId) return;
        console.error(err);
        setProgress(null);
        const local = location.protocol === 'file:' ? '（直接双击打开本地文件时无法加载模型，请用在线网址访问）' : '';
        msg.textContent = '识别失败：' + (err && err.message || err) + local;
      }
    }

    function mode() { return container.querySelector('input[name="ioMode"]:checked').value; }
    function showText() {
      const r = compose(rows, mode() === 'para');
      textEl.value = r.text; ranges = r.ranges; dirty = false;
      $('ioCount').textContent = rows.length ? `${rows.length} 行` : '';
    }
    container.querySelectorAll('input[name="ioMode"]').forEach(el => el.addEventListener('change', () => {
      if (dirty && !confirm('切换排版会丢掉你对文字的修改，继续吗？')) {
        container.querySelector(`input[name="ioMode"][value="${mode() === 'para' ? 'line' : 'para'}"]`).checked = true;
        return;
      }
      showText(); setActive(-1);
    }));
    textEl.addEventListener('input', () => { dirty = true; setActive(-1); });

    // ---------- 原图上的框 ----------
    function drawBoxes() {
      const sw = Math.max(2, Math.max(canvas.width, canvas.height) / 400);
      svg.innerHTML = rows.map((r, i) => r.boxes.map(b => `
        <rect data-i="${i}" class="io-box${r.score < LOW_SCORE ? ' low' : ''}${i === active ? ' active' : ''}"
          x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" stroke-width="${sw}">
          <title>${esc(b.text)}（把握 ${Math.round(b.score * 100)}%）</title>
        </rect>`).join('')).join('');
    }
    function setActive(i) {
      active = i;
      svg.querySelectorAll('.io-box').forEach(el => el.classList.toggle('active', +el.dataset.i === i));
    }
    svg.addEventListener('click', e => {
      const el = e.target.closest('.io-box');
      if (!el) return;
      const i = +el.dataset.i;
      setActive(i);
      if (dirty || !ranges[i]) return;
      textEl.focus();
      textEl.setSelectionRange(ranges[i][0], ranges[i][1]);
      // 让选中的行滚到可见位置
      const lineNo = textEl.value.slice(0, ranges[i][0]).split('\n').length - 1;
      const lh = parseFloat(getComputedStyle(textEl).lineHeight) || 22;
      textEl.scrollTop = Math.max(0, lineNo * lh - textEl.clientHeight / 3);
    });
    // 在文字里点一下，原图上对应的框会高亮
    const syncFromCaret = () => {
      if (dirty) return;
      const pos = textEl.selectionStart;
      setActive(ranges.findIndex(([a, b]) => pos >= a && pos <= b));
    };
    textEl.addEventListener('click', syncFromCaret);
    textEl.addEventListener('keyup', syncFromCaret);

    // ---------- 复制 / 下载 ----------
    $('ioCopy').addEventListener('click', async () => {
      const btn = $('ioCopy');
      if (!textEl.value) return;
      try { await navigator.clipboard.writeText(textEl.value); btn.textContent = '已复制 ✓'; }
      catch (e) { textEl.select(); document.execCommand('copy'); btn.textContent = '已复制 ✓'; }
      setTimeout(() => { btn.textContent = '复制文字'; }, 1500);
    });
    $('ioTxt').addEventListener('click', () => {
      if (!textEl.value) return;
      const blob = new Blob(['﻿' + textEl.value.replace(/\r?\n/g, '\r\n')], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `${fileName}_ocr.txt`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    // 离开页面时停止
    window.addEventListener('hashchange', () => { jobId++; }, { once: true });
  }

  MODULES.find(m => m.id === 'other').tools.push({
    id: 'image-ocr',
    name: '图片文字识别',
    desc: '识别图片里的文字（中英文为主），在图上标出位置，可复制或下载成文本',
    render
  });
})();
