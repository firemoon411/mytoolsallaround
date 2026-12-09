/**
 * 图片处理 → 图片裁剪
 * 纯浏览器端处理，图片不会上传到任何服务器。
 */
(function () {
  const RATIOS = [
    { label: '自由', value: 0 },
    { label: '原图比例', value: 'orig' },
    { label: '1:1', value: 1 },
    { label: '4:3', value: 4 / 3 },
    { label: '3:4', value: 3 / 4 },
    { label: '16:9', value: 16 / 9 },
    { label: '9:16', value: 9 / 16 },
    { label: '3:2', value: 3 / 2 },
    { label: '2:3', value: 2 / 3 }
  ];
  const FORMATS = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp'
  };
  const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const MIN = 1; // 最小选区（原图像素）

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool">
        <label class="crop-drop" id="cropDrop">
          <input type="file" accept="image/*" id="cropFile" hidden>
          <div class="crop-drop-icon">🖼️</div>
          <div><strong>点击选择图片</strong>，或把图片拖到这里</div>
          <div class="crop-hint">也可以直接 Ctrl+V 粘贴截图 · 图片只在你的浏览器里处理，不会上传</div>
        </label>

        <div class="crop-work" id="cropWork" hidden>
          <div class="crop-toolbar">
            <span class="crop-label">比例</span>
            <div class="crop-ratios" id="cropRatios">
              ${RATIOS.map((r, i) => `<button type="button" data-i="${i}" class="${i === 0 ? 'active' : ''}">${r.label}</button>`).join('')}
            </div>
          </div>

          <div class="crop-toolbar">
            <span class="crop-label">选区</span>
            <div class="crop-fields">
              <label>X <input type="number" min="0" data-k="x"></label>
              <label>Y <input type="number" min="0" data-k="y"></label>
              <label>宽 <input type="number" min="1" data-k="w"></label>
              <label>高 <input type="number" min="1" data-k="h"></label>
            </div>
            <button type="button" class="crop-btn" id="cropReset">重置选区</button>
            <button type="button" class="crop-btn" id="cropChange">换一张图片</button>
          </div>

          <div class="crop-toolbar">
            <span class="crop-label">边框</span>
            <button type="button" class="crop-btn primary" id="cropAuto">✨ 自动识别边框</button>
            <label class="crop-tol">灵敏度
              <input type="range" id="cropTol" min="0" max="100" value="30">
              <span id="cropTolVal">30</span>
            </label>
            <span class="crop-auto-msg" id="cropAutoMsg">自动去掉图片四周的纯色（白边、黑边等）或透明边</span>
          </div>

          <div class="crop-compare">
            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>原图</strong>
                <span class="crop-pane-meta" id="cropOrigInfo"></span>
              </div>
              <div class="crop-pane-body">
                <div class="crop-stage" id="cropStage">
                  <img id="cropImg" alt="待裁剪图片" draggable="false">
                  <div class="crop-mask"><div class="crop-hole" id="cropHole"></div></div>
                  <div class="crop-box" id="cropBox">
                    ${HANDLES.map(h => `<span class="crop-handle h-${h}" data-h="${h}"></span>`).join('')}
                  </div>
                </div>
              </div>
              <div class="crop-hint">在图片上拖动可框选新区域；拖动选框可移动；拖动边角可调整大小。</div>
            </section>

            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>裁剪结果</strong>
                <span class="crop-pane-meta" id="cropInfo"></span>
              </div>
              <div class="crop-pane-body crop-checker">
                <canvas id="cropPreview"></canvas>
              </div>
              <div class="crop-actions">
                <select id="cropFormat" aria-label="保存格式">
                  <option value="image/png">PNG（无损）</option>
                  <option value="image/jpeg">JPG（体积小）</option>
                  <option value="image/webp">WebP</option>
                </select>
                <button type="button" class="crop-btn primary" id="cropDownload">下载裁剪结果</button>
              </div>
            </section>
          </div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('cropDrop'), fileInput = $('cropFile'), work = $('cropWork');
    const stage = $('cropStage'), img = $('cropImg'), box = $('cropBox');
    const info = $('cropInfo'), preview = $('cropPreview'), formatSel = $('cropFormat');
    const fields = container.querySelectorAll('.crop-fields input');

    let W = 0, H = 0;               // 原图尺寸
    let rect = null;                // 选区（原图像素）{x,y,w,h}
    let ratio = 0;                  // 0 = 自由
    let fileName = 'image';
    let objectUrl = null;
    let drag = null;
    let previewQueued = false;

    // ---------- 载入图片 ----------
    function loadFile(file) {
      if (!file || !file.type.startsWith('image/')) {
        alert('请选择图片文件');
        return;
      }
      fileName = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = URL.createObjectURL(file);
      img.onload = () => {
        W = img.naturalWidth; H = img.naturalHeight;
        drop.hidden = true; work.hidden = false;
        if (file.type === 'image/jpeg') formatSel.value = 'image/jpeg';
        else if (file.type === 'image/webp') formatSel.value = 'image/webp';
        else formatSel.value = 'image/png';
        resetRect();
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

    $('cropChange').addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });
    $('cropReset').addEventListener('click', resetRect);

    // ---------- 比例 ----------
    function currentRatio() {
      return ratio === 'orig' ? W / H : ratio;
    }

    $('cropRatios').addEventListener('click', e => {
      const btn = e.target.closest('button');
      if (!btn) return;
      container.querySelectorAll('#cropRatios button').forEach(b => b.classList.toggle('active', b === btn));
      ratio = RATIOS[+btn.dataset.i].value;
      if (W) resetRect();
    });

    // ---------- 自动识别边框 ----------
    const tolInput = $('cropTol');
    tolInput.addEventListener('input', () => { $('cropTolVal').textContent = tolInput.value; });

    function setRatioFree() {
      ratio = 0;
      container.querySelectorAll('#cropRatios button').forEach(b => b.classList.toggle('active', b.dataset.i === '0'));
    }

    // 找出四周与背景色相近（或透明）的边，返回内容区域（原图像素），找不到返回 null
    function detectBorder(tol) {
      const s = Math.min(1, 2000 / Math.max(W, H)); // 大图先缩小再分析，速度更快
      const w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);
      const d = ctx.getImageData(0, 0, w, h).data;
      const px = (x, y) => { const i = (y * w + x) * 4; return [d[i], d[i + 1], d[i + 2], d[i + 3]]; };

      // 背景色：四个角里最多角都相近的那个颜色
      const corners = [px(0, 0), px(w - 1, 0), px(0, h - 1), px(w - 1, h - 1)];
      const t = tol * 2.55;
      const near = (a, b) => (a[3] < 16 && b[3] < 16) ||
        (Math.abs(a[0] - b[0]) <= t && Math.abs(a[1] - b[1]) <= t &&
         Math.abs(a[2] - b[2]) <= t && Math.abs(a[3] - b[3]) <= t);
      let bg = corners[0], best = -1;
      corners.forEach(c => {
        const n = corners.filter(o => near(c, o)).length;
        if (n > best) { best = n; bg = c; }
      });

      const isBg = (x, y) => {
        const i = (y * w + x) * 4;
        return near(bg, [d[i], d[i + 1], d[i + 2], d[i + 3]]);
      };
      // 一行/一列里“非背景”像素不超过 0.3% 就算作边框，避免噪点、压缩杂色干扰
      const rowIsBg = y => { let n = 0, lim = Math.max(1, w * 0.003); for (let x = 0; x < w; x++) if (!isBg(x, y) && ++n > lim) return false; return true; };
      const colIsBg = (x, y0, y1) => { let n = 0, lim = Math.max(1, (y1 - y0 + 1) * 0.003); for (let y = y0; y <= y1; y++) if (!isBg(x, y) && ++n > lim) return false; return true; };

      let top = 0, bottom = h - 1;
      while (top < h && rowIsBg(top)) top++;
      if (top >= h) return null; // 整张图都是同一种颜色
      while (bottom > top && rowIsBg(bottom)) bottom--;
      let left = 0, right = w - 1;
      while (left < w && colIsBg(left, top, bottom)) left++;
      while (right > left && colIsBg(right, top, bottom)) right--;

      const x0 = Math.max(0, Math.floor(left / s)), y0 = Math.max(0, Math.floor(top / s));
      const x1 = Math.min(W, Math.ceil((right + 1) / s)), y1 = Math.min(H, Math.ceil((bottom + 1) / s));
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }

    $('cropAuto').addEventListener('click', () => {
      const msg = $('cropAutoMsg');
      const r = detectBorder(+tolInput.value);
      if (!r) { msg.textContent = '整张图几乎是同一种颜色，没有找到内容'; return; }
      if (r.x === 0 && r.y === 0 && r.w === W && r.h === H) {
        msg.textContent = '没有发现可去除的边框，可以调高灵敏度再试';
        return;
      }
      setRatioFree();
      rect = r;
      update();
      msg.textContent = `已去掉边框：上 ${r.y}、下 ${H - r.y - r.h}、左 ${r.x}、右 ${W - r.x - r.w} px。不满意可以调灵敏度或手动拖动微调`;
    });

    // 按当前比例生成居中的最大选区（自由比例时为整张原图）
    function resetRect() {
      const r = currentRatio();
      let w = W, h = H;
      if (r) {
        if (W / H > r) { h = H; w = h * r; } else { w = W; h = w / r; }
      }
      rect = { x: (W - w) / 2, y: (H - h) / 2, w, h };
      update();
    }

    // ---------- 选区计算 ----------
    const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

    // 以 (ax, ay) 为固定点，拖到 (px, py) 形成的矩形
    function cornerRect(ax, ay, px, py, r) {
      const sx = px >= ax ? 1 : -1, sy = py >= ay ? 1 : -1;
      const maxW = sx > 0 ? W - ax : ax, maxH = sy > 0 ? H - ay : ay;
      let w = Math.min(Math.abs(px - ax), maxW);
      let h = Math.min(Math.abs(py - ay), maxH);
      if (r) {
        w = Math.min(Math.max(w, h * r), maxW, maxH * r);
        h = w / r;
      }
      w = Math.max(w, MIN); h = Math.max(h, MIN);
      return { x: sx > 0 ? ax : ax - w, y: sy > 0 ? ay : ay - h, w, h };
    }

    function resize(r0, hnd, p, r) {
      const right = r0.x + r0.w, bottom = r0.y + r0.h;
      if (hnd.length === 2) {
        const ax = hnd.includes('w') ? right : r0.x;
        const ay = hnd.includes('n') ? bottom : r0.y;
        return cornerRect(ax, ay, p.x, p.y, r);
      }
      if (hnd === 'e' || hnd === 'w') {
        let w = hnd === 'e' ? clamp(p.x - r0.x, MIN, W - r0.x) : clamp(right - p.x, MIN, right);
        let h = r0.h, y = r0.y;
        if (r) {
          const cy = r0.y + r0.h / 2, maxH = 2 * Math.min(cy, H - cy);
          h = w / r;
          if (h > maxH) { h = maxH; w = h * r; }
          y = cy - h / 2;
        }
        return { x: hnd === 'e' ? r0.x : right - w, y, w, h };
      }
      // n / s
      let h = hnd === 's' ? clamp(p.y - r0.y, MIN, H - r0.y) : clamp(bottom - p.y, MIN, bottom);
      let w = r0.w, x = r0.x;
      if (r) {
        const cx = r0.x + r0.w / 2, maxW = 2 * Math.min(cx, W - cx);
        w = h * r;
        if (w > maxW) { w = maxW; h = w / r; }
        x = cx - w / 2;
      }
      return { x, y: hnd === 's' ? r0.y : bottom - h, w, h };
    }

    // ---------- 鼠标 / 触摸 ----------
    function toImage(e) {
      const b = img.getBoundingClientRect();
      return {
        x: clamp((e.clientX - b.left) * W / b.width, 0, W),
        y: clamp((e.clientY - b.top) * H / b.height, 0, H)
      };
    }

    stage.addEventListener('pointerdown', e => {
      if (!W || e.button > 0) return;
      e.preventDefault();
      const p = toImage(e);
      const h = e.target.dataset.h;
      // 选框是整张图时无处可移动，直接在图上拖动即为框选新区域
      const full = rect.w >= W - 0.5 && rect.h >= H - 0.5;
      let mode = h ? 'resize' : (e.target === box && !full ? 'move' : 'new');
      drag = { mode, h, start: p, r0: { ...rect } };
      stage.setPointerCapture(e.pointerId);
    });

    stage.addEventListener('pointermove', e => {
      if (!drag) return;
      const p = toImage(e);
      const r = currentRatio();
      const { mode, r0, start } = drag;
      if (mode === 'move') {
        rect = {
          ...r0,
          x: clamp(r0.x + p.x - start.x, 0, W - r0.w),
          y: clamp(r0.y + p.y - start.y, 0, H - r0.h)
        };
      } else if (mode === 'resize') {
        rect = resize(r0, drag.h, p, r);
      } else {
        // 新框选：移动足够距离后才生效，避免误点清掉选区
        if (!drag.moved && Math.abs(p.x - start.x) < 2 && Math.abs(p.y - start.y) < 2) return;
        drag.moved = true;
        rect = cornerRect(start.x, start.y, p.x, p.y, r);
      }
      update();
    });

    const endDrag = () => { drag = null; };
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);

    // ---------- 数值输入 ----------
    fields.forEach(input => input.addEventListener('change', () => {
      const v = { ...rect };
      fields.forEach(f => { v[f.dataset.k] = Math.round(+f.value || 0); });
      const r = currentRatio();
      v.w = clamp(v.w, MIN, W); v.h = clamp(v.h, MIN, H);
      if (r) {
        if (input.dataset.k === 'h') v.w = v.h * r; else v.h = v.w / r;
        if (v.w > W) { v.w = W; v.h = W / r; }
        if (v.h > H) { v.h = H; v.w = H * r; }
      }
      v.x = clamp(v.x, 0, W - v.w); v.y = clamp(v.y, 0, H - v.h);
      rect = v;
      update();
    }));

    // ---------- 显示 ----------
    function rounded() {
      const x = Math.round(rect.x), y = Math.round(rect.y);
      return {
        x, y,
        w: Math.max(1, Math.min(Math.round(rect.w), W - x)),
        h: Math.max(1, Math.min(Math.round(rect.h), H - y))
      };
    }

    function update() {
      [box, $('cropHole')].forEach(el => {
        el.style.left = (rect.x / W * 100) + '%';
        el.style.top = (rect.y / H * 100) + '%';
        el.style.width = (rect.w / W * 100) + '%';
        el.style.height = (rect.h / H * 100) + '%';
      });
      const c = rounded();
      $('cropOrigInfo').textContent = `${W} × ${H} px`;
      info.textContent = `${c.w} × ${c.h} px`;
      fields.forEach(f => { if (document.activeElement !== f) f.value = c[f.dataset.k]; });
      if (!previewQueued) {
        previewQueued = true;
        requestAnimationFrame(() => { previewQueued = false; drawPreview(); });
      }
    }

    function drawPreview() {
      const c = rounded();
      const max = 1000;
      const s = Math.min(1, max / Math.max(c.w, c.h));
      preview.width = Math.max(1, Math.round(c.w * s));
      preview.height = Math.max(1, Math.round(c.h * s));
      const ctx = preview.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, c.x, c.y, c.w, c.h, 0, 0, preview.width, preview.height);
    }

    // ---------- 下载 ----------
    $('cropDownload').addEventListener('click', () => {
      const c = rounded();
      const type = formatSel.value;
      const canvas = document.createElement('canvas');
      canvas.width = c.w; canvas.height = c.h;
      const ctx = canvas.getContext('2d');
      if (type === 'image/jpeg') { // JPG 不支持透明，透明部分填白色
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, c.w, c.h);
      }
      ctx.drawImage(img, c.x, c.y, c.w, c.h, 0, 0, c.w, c.h);
      canvas.toBlob(blob => {
        if (!blob) { alert('导出失败，请换一种格式试试'); return; }
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `${fileName}_cropped.${FORMATS[type]}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }, type, 0.92);
    });
  }

  MODULES.find(m => m.id === 'image').tools.push({
    id: 'crop',
    name: '图片裁剪',
    desc: '拖拽框选裁剪区域，支持常用比例，预览后下载',
    render
  });
})();
