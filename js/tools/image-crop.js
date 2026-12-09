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

    // 按当前比例生成居中的最大选区（自由比例时取图片中间 80%）
    function resetRect() {
      const r = currentRatio();
      let w = W * 0.8, h = H * 0.8;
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
      let mode = h ? 'resize' : (e.target === box ? 'move' : 'new');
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
