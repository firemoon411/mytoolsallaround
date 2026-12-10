/**
 * 图片处理 → 图片切割
 * 按「行 × 列」把图片均匀切成若干小图（例如 2×3、1×20），可单张下载或打包 ZIP 下载。
 * 纯浏览器端处理，图片不会上传到任何服务器。ZIP 用本站 vendor/docx2pdf/jszip.min.js。
 */
(function () {
  const FORMATS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
  const PRESETS = [[1, 2], [2, 1], [2, 2], [2, 3], [3, 3], [1, 3], [3, 1], [4, 4], [1, 9]];
  const MAX_N = 100;          // 每个方向最多切多少份
  const PREVIEW_SIDE = 1000;  // 预览用缩小图最长边
  const ZIP_SRC = 'vendor/docx2pdf/jszip.min.js';

  let zipPromise = null;
  function loadZip() {
    if (window.JSZip) return Promise.resolve();
    if (!zipPromise) {
      zipPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = ZIP_SRC;
        s.onload = resolve;
        s.onerror = () => { zipPromise = null; reject(new Error('打包组件加载失败，请检查网络后重试')); };
        document.head.appendChild(s);
      });
    }
    return zipPromise;
  }

  // 均分边界：第 i 条线的位置 = round(i × 总长 / 份数)，各块大小最多相差 1 像素
  const cuts = (len, n) => Array.from({ length: n + 1 }, (_, i) => Math.round(i * len / n));

  function saveBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool split-tool">
        <label class="crop-drop" id="splitDrop">
          <input type="file" accept="image/*" id="splitFile" hidden>
          <div class="crop-drop-icon">🖼️</div>
          <div><strong>点击选择图片</strong>，或把图片拖到这里</div>
          <div class="crop-hint">也可以直接 Ctrl+V 粘贴截图 · 图片只在你的浏览器里处理，不会上传</div>
        </label>

        <div class="crop-work" id="splitWork" hidden>
          <div class="crop-toolbar">
            <span class="crop-label">切成</span>
            <div class="crop-fields split-fields">
              <label><input type="number" min="1" max="${MAX_N}" value="2" id="splitRows"> 行</label>
              <span class="split-x">×</span>
              <label><input type="number" min="1" max="${MAX_N}" value="2" id="splitCols"> 列</label>
            </div>
            <button type="button" class="crop-btn" id="splitSwap" title="行数和列数互换">⇄ 互换</button>
            <button type="button" class="crop-btn" id="splitChange">换一张图片</button>
          </div>

          <div class="crop-toolbar">
            <span class="crop-label">常用</span>
            <div class="crop-ratios" id="splitPresets">
              ${PRESETS.map(([r, c]) => `<button type="button" data-r="${r}" data-c="${c}">${r}×${c}</button>`).join('')}
            </div>
          </div>
          <div class="crop-hint split-tip">「行」是上下分几份（横着切几刀 + 1），「列」是左右分几份（竖着切几刀 + 1）。例如 2×3 = 上下 2 份、左右 3 份，共 6 张；1×20 = 竖着切成 20 条。</div>

          <div class="crop-compare">
            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>原图</strong>
                <span class="crop-pane-meta" id="splitOrigInfo"></span>
              </div>
              <div class="crop-pane-body crop-checker">
                <div class="split-stage">
                  <img id="splitImg" alt="待切割图片" draggable="false">
                  <svg class="split-lines" id="splitLines" preserveAspectRatio="none"></svg>
                </div>
              </div>
              <div class="crop-hint">红色虚线就是切割位置。</div>
            </section>

            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>切割结果</strong>
                <span class="crop-pane-meta" id="splitInfo"></span>
              </div>
              <div class="crop-pane-body split-result-body">
                <div class="split-grid" id="splitGrid"></div>
              </div>
              <div class="crop-hint">点击任意一小块可以单独下载它。编号按从左到右、从上到下的顺序。</div>
              <div class="crop-actions">
                <select id="splitFormat" aria-label="保存格式">
                  <option value="image/png">PNG（无损）</option>
                  <option value="image/jpeg">JPG（体积小）</option>
                  <option value="image/webp">WebP</option>
                </select>
                <button type="button" class="crop-btn primary" id="splitZip">打包下载全部（ZIP）</button>
              </div>
              <div class="crop-hint split-status" id="splitStatus"></div>
            </section>
          </div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('splitDrop'), fileInput = $('splitFile'), work = $('splitWork');
    const img = $('splitImg'), lines = $('splitLines'), grid = $('splitGrid');
    const rowsIn = $('splitRows'), colsIn = $('splitCols'), formatSel = $('splitFormat');
    const statusEl = $('splitStatus'), zipBtn = $('splitZip');

    let W = 0, H = 0, rows = 2, cols = 2;
    let fileName = 'image', objectUrl = null;
    let small = null; // 缩小后的预览图（canvas）
    let shown = '';   // 当前已画好的「图片 + 行 + 列」，没变就不重画

    // ---------- 载入图片 ----------
    function loadFile(file) {
      if (!file || !file.type.startsWith('image/')) { alert('请选择图片文件'); return; }
      fileName = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = URL.createObjectURL(file);
      img.onload = () => {
        W = img.naturalWidth; H = img.naturalHeight;
        drop.hidden = true; work.hidden = false;
        formatSel.value = FORMATS[file.type] ? file.type : 'image/png';
        $('splitOrigInfo').textContent = `${W} × ${H} 像素`;
        const s = Math.min(1, PREVIEW_SIDE / Math.max(W, H));
        small = document.createElement('canvas');
        small.width = Math.max(1, Math.round(W * s));
        small.height = Math.max(1, Math.round(H * s));
        const ctx = small.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, small.width, small.height);
        update();
      };
      img.onerror = () => alert('图片无法读取，请换一张试试');
      img.src = objectUrl;
    }

    fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
    ['dragenter', 'dragover'].forEach(ev => container.addEventListener(ev, e => {
      e.preventDefault(); drop.classList.add('over');
    }));
    ['dragleave', 'drop'].forEach(ev => container.addEventListener(ev, e => {
      e.preventDefault(); drop.classList.remove('over');
    }));
    container.addEventListener('drop', e => loadFile(e.dataTransfer.files[0]));
    function onPaste(e) {
      if (!container.isConnected) { document.removeEventListener('paste', onPaste); return; }
      const item = [...(e.clipboardData || {}).items || []].find(i => i.type.startsWith('image/'));
      if (item) loadFile(item.getAsFile());
    }
    document.addEventListener('paste', onPaste);
    $('splitChange').addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });

    // ---------- 行列设置 ----------
    function readInputs() {
      const norm = (input, max) => {
        let v = Math.round(+input.value);
        if (!Number.isFinite(v) || v < 1) v = 1;
        if (v > MAX_N) v = MAX_N;
        if (max && v > max) v = max; // 每块至少 1 像素
        return v;
      };
      rows = norm(rowsIn, H); cols = norm(colsIn, W);
    }
    function setRC(r, c) {
      rowsIn.value = r; colsIn.value = c;
      update();
    }
    [rowsIn, colsIn].forEach(inp => {
      inp.addEventListener('input', () => { if (inp.value !== '') update(); });
      inp.addEventListener('change', () => { update(); rowsIn.value = rows; colsIn.value = cols; });
    });
    $('splitSwap').addEventListener('click', () => setRC(cols, rows));
    $('splitPresets').addEventListener('click', e => {
      const b = e.target.closest('button');
      if (b) setRC(+b.dataset.r, +b.dataset.c);
    });

    // ---------- 预览 ----------
    function update() {
      if (!W) return;
      readInputs();
      const key = `${objectUrl}|${rows}|${cols}`;
      if (key === shown) return;
      shown = key;
      container.querySelectorAll('#splitPresets button').forEach(b =>
        b.classList.toggle('active', +b.dataset.r === rows && +b.dataset.c === cols));

      const xs = cuts(W, cols), ys = cuts(H, rows);

      // 原图上的切割线（SVG 坐标 = 原图像素）
      lines.setAttribute('viewBox', `0 0 ${W} ${H}`);
      let svg = '';
      for (let i = 1; i < cols; i++) svg += `<line x1="${xs[i]}" y1="0" x2="${xs[i]}" y2="${H}"/>`;
      for (let i = 1; i < rows; i++) svg += `<line x1="0" y1="${ys[i]}" x2="${W}" y2="${ys[i]}"/>`;
      lines.innerHTML = svg;

      // 每块尺寸说明
      const pw = [...new Set(xs.slice(1).map((x, i) => x - xs[i]))];
      const ph = [...new Set(ys.slice(1).map((y, i) => y - ys[i]))];
      const sizeText = (a) => a.length === 1 ? a[0] : `${Math.min(...a)}~${Math.max(...a)}`;
      $('splitInfo').textContent = `共 ${rows * cols} 张 · 每张约 ${sizeText(pw)} × ${sizeText(ph)} 像素`;

      // 切割结果小图
      const sx = small.width / W, sy = small.height / H;
      grid.style.gridTemplateColumns = `repeat(${cols}, auto)`;
      grid.style.setProperty('--gap', (rows * cols > 60 ? 2 : 6) + 'px');
      grid.innerHTML = '';
      // 让整体结果大小与原图预览差不多
      const boxMax = 460;
      const k = Math.min(boxMax / small.width, boxMax / small.height, 1);
      const pad = rows * cols > 1;
      let idx = 0;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          idx++;
          const x0 = Math.round(xs[c] * sx), x1 = Math.round(xs[c + 1] * sx);
          const y0 = Math.round(ys[r] * sy), y1 = Math.round(ys[r + 1] * sy);
          const cw = Math.max(1, x1 - x0), ch = Math.max(1, y1 - y0);
          const cell = document.createElement('button');
          cell.type = 'button';
          cell.className = 'split-cell';
          cell.title = `第 ${idx} 张（第 ${r + 1} 行第 ${c + 1} 列）· ${xs[c + 1] - xs[c]} × ${ys[r + 1] - ys[r]} 像素 · 点击下载`;
          cell.dataset.r = r; cell.dataset.c = c;
          const cv = document.createElement('canvas');
          cv.width = cw; cv.height = ch;
          cv.style.width = Math.max(1, cw * k) + 'px';
          cv.style.height = Math.max(1, ch * k) + 'px';
          cv.getContext('2d').drawImage(small, x0, y0, cw, ch, 0, 0, cw, ch);
          cell.appendChild(cv);
          if (pad && rows * cols <= 100) {
            const n = document.createElement('span');
            n.className = 'split-num';
            n.textContent = idx;
            cell.appendChild(n);
          }
          grid.appendChild(cell);
        }
      }
      statusEl.textContent = '';
    }

    // ---------- 导出 ----------
    const digits = () => String(rows * cols).length;
    const pieceName = (r, c, ext) => {
      const idx = String(r * cols + c + 1).padStart(Math.max(2, digits()), '0');
      return `${fileName}_${idx}.${ext}`;
    };

    function pieceBlob(r, c, type) {
      const xs = cuts(W, cols), ys = cuts(H, rows);
      const w = xs[c + 1] - xs[c], h = ys[r + 1] - ys[r];
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (type === 'image/jpeg') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); }
      ctx.drawImage(img, xs[c], ys[r], w, h, 0, 0, w, h);
      return new Promise((resolve, reject) => canvas.toBlob(
        b => b ? resolve(b) : reject(new Error('导出失败，请换一种格式试试')), type, 0.92));
    }

    grid.addEventListener('click', async e => {
      const cell = e.target.closest('.split-cell');
      if (!cell) return;
      const type = formatSel.value, r = +cell.dataset.r, c = +cell.dataset.c;
      try {
        saveBlob(await pieceBlob(r, c, type), pieceName(r, c, FORMATS[type]));
      } catch (err) { alert(err.message); }
    });

    zipBtn.addEventListener('click', async () => {
      if (!W) return;
      readInputs();
      const type = formatSel.value, ext = FORMATS[type];
      const total = rows * cols;
      zipBtn.disabled = true;
      try {
        statusEl.textContent = '正在准备…';
        await loadZip();
        const zip = new JSZip();
        let done = 0;
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            zip.file(pieceName(r, c, ext), await pieceBlob(r, c, type));
            done++;
            statusEl.textContent = `正在切割 ${done} / ${total}…`;
          }
        }
        statusEl.textContent = '正在打包…';
        const blob = await zip.generateAsync({ type: 'blob' }); // 图片本身已压缩，直接存储即可
        saveBlob(blob, `${fileName}_${rows}x${cols}.zip`);
        statusEl.textContent = `已下载 ${total} 张图片（${fileName}_${rows}x${cols}.zip）`;
      } catch (err) {
        statusEl.textContent = '';
        alert(err.message || '打包失败，请重试');
      } finally {
        zipBtn.disabled = false;
      }
    });
  }

  MODULES.find(m => m.id === 'image').tools.push({
    id: 'split',
    name: '图片切割',
    desc: '按行 × 列把图片均匀切成多张（如 2×3、1×20），可打包下载',
    render
  });
})();
