/**
 * 图片处理 → 图片调色
 * 亮度、对比度、饱和度、色温等滑块 + 一键滤镜，纯浏览器端处理，图片不会上传。
 * 预览用缩小图实时计算，下载时按原图尺寸重新计算。
 */
(function () {
  const PREVIEW_SIDE = 1000;   // 预览图最长边
  const THUMB_SIDE = 144;      // 滤镜缩略图最长边（显示 72px，2 倍清晰）
  const MAX_SIDE = 8000;       // 超大图下载时先缩小，避免内存不够

  // 滑块定义：key, 名称, 最小, 最大
  const GROUPS = [
    { title: '光线', items: [
      ['exposure', '曝光', -100, 100],
      ['brightness', '亮度', -100, 100],
      ['contrast', '对比度', -100, 100],
      ['highlights', '高光', -100, 100],
      ['shadows', '阴影', -100, 100]
    ] },
    { title: '颜色', items: [
      ['temperature', '色温', -100, 100],
      ['tint', '色调', -100, 100],
      ['saturation', '饱和度', -100, 100],
      ['vibrance', '自然饱和度', -100, 100],
      ['hue', '色相', -180, 180]
    ] },
    { title: '效果', items: [
      ['sharpen', '锐化', 0, 100],
      ['vignette', '暗角', -100, 100],
      ['fade', '褪色', 0, 100]
    ] }
  ];
  const KEYS = GROUPS.flatMap(g => g.items.map(i => i[0]));
  const ZERO = Object.fromEntries(KEYS.map(k => [k, 0]));

  const PRESETS = [
    { name: '原图', p: {} },
    { name: '鲜艳', p: { contrast: 15, saturation: 25, vibrance: 30, sharpen: 20 } },
    { name: '清新', p: { exposure: 10, brightness: 10, contrast: -10, shadows: 20, temperature: -12, vibrance: 15, fade: 10 } },
    { name: '日系', p: { exposure: 15, contrast: -20, highlights: -15, shadows: 25, temperature: -8, tint: 5, saturation: -20, fade: 25 } },
    { name: '暖阳', p: { brightness: 5, temperature: 35, tint: 5, saturation: 10, vignette: 15 } },
    { name: '冷调', p: { contrast: 10, temperature: -35, saturation: -10 } },
    { name: '胶片', p: { contrast: 20, highlights: -20, shadows: 15, temperature: 8, saturation: -15, vignette: 20, fade: 20 } },
    { name: '复古', p: { contrast: -15, temperature: 25, tint: 5, saturation: -35, vignette: 30, fade: 35 } },
    { name: '黑白', p: { contrast: 15, saturation: -100 } },
    { name: '高对比黑白', p: { contrast: 45, shadows: -10, saturation: -100, vignette: 20, sharpen: 15 } }
  ];

  const clamp = v => v < 0 ? 0 : v > 255 ? 255 : v;

  /**
   * 调色核心：src/dst 为 RGBA 数组（Uint8ClampedArray），w×h 像素，p 为参数。
   */
  function adjust(src, dst, w, h, p) {
    // 曝光：±2 档
    const ev = Math.pow(2, p.exposure / 50);
    // 白平衡：色温（黄↔蓝）、色调（绿↔品红）
    const t = p.temperature / 100, tn = p.tint / 100;
    const mr = ev * (1 + 0.2 * t + 0.1 * tn);
    const mg = ev * (1 - 0.2 * tn);
    const mb = ev * (1 - 0.2 * t + 0.1 * tn);

    // 亮度（中间调曲线）+ 对比度（以中灰为中心），做成查找表
    const gamma = Math.pow(2, -p.brightness / 100);
    const ct = p.contrast / 100 * 0.9;
    const k = Math.tan((ct + 1) * Math.PI / 4);
    const lut = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      let x = Math.pow(i / 255, gamma);
      x = (x - 0.5) * k + 0.5;
      lut[i] = clamp(x * 255);
    }

    const hl = p.highlights / 100, sh = p.shadows / 100;

    // 色相旋转矩阵
    const a = p.hue * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a);
    const h00 = 0.213 + cos * 0.787 - sin * 0.213, h01 = 0.715 - cos * 0.715 - sin * 0.715, h02 = 0.072 - cos * 0.072 + sin * 0.928;
    const h10 = 0.213 - cos * 0.213 + sin * 0.143, h11 = 0.715 + cos * 0.285 + sin * 0.140, h12 = 0.072 - cos * 0.072 - sin * 0.283;
    const h20 = 0.213 - cos * 0.213 - sin * 0.787, h21 = 0.715 - cos * 0.715 + sin * 0.715, h22 = 0.072 + cos * 0.928 + sin * 0.072;
    const doHue = p.hue !== 0;

    const sat = p.saturation / 100, vib = p.vibrance / 100;
    const fade = p.fade / 100 * 70;
    const vig = p.vignette / 100;
    const cx = w / 2, cy = h / 2, rmax = Math.sqrt(cx * cx + cy * cy) || 1;

    for (let y = 0, i = 0; y < h; y++) {
      const dy2 = (y + 0.5 - cy) * (y + 0.5 - cy);
      for (let x = 0; x < w; x++, i += 4) {
        let r = lut[clamp(src[i] * mr) | 0];
        let g = lut[clamp(src[i + 1] * mg) | 0];
        let b = lut[clamp(src[i + 2] * mb) | 0];

        // 高光 / 阴影：按亮度分区提亮或压暗
        if (hl || sh) {
          const L = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
          const ws = (1 - L) * (1 - L), wh = L * L;
          const d = (sh * ws + hl * wh) * 90;
          r += d; g += d; b += d;
        }

        if (doHue) {
          const r0 = r, g0 = g, b0 = b;
          r = h00 * r0 + h01 * g0 + h02 * b0;
          g = h10 * r0 + h11 * g0 + h12 * b0;
          b = h20 * r0 + h21 * g0 + h22 * b0;
        }

        // 饱和度 / 自然饱和度（对本来就鲜艳的颜色影响小）
        if (sat || vib) {
          const L = 0.299 * r + 0.587 * g + 0.114 * b;
          let f = 1 + sat;
          if (vib) {
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
            const s = mx > 0 ? Math.min(1, (mx - mn) / 255) : 0;
            f += vib > 0 ? vib * (1 - s) : vib;
          }
          if (f < 0) f = 0;
          r = L + (r - L) * f; g = L + (g - L) * f; b = L + (b - L) * f;
        }

        // 褪色：抬高暗部
        if (fade) {
          r += fade * (1 - clamp(r) / 255);
          g += fade * (1 - clamp(g) / 255);
          b += fade * (1 - clamp(b) / 255);
        }

        // 暗角：正值四周变暗，负值四周变亮
        if (vig) {
          const dx = x + 0.5 - cx;
          let wv = Math.sqrt(dx * dx + dy2) / rmax;
          wv = wv > 0.3 ? Math.pow((wv - 0.3) / 0.7, 1.6) : 0;
          if (vig > 0) {
            const m = 1 - vig * 0.75 * wv;
            r *= m; g *= m; b *= m;
          } else {
            const m = -vig * 0.75 * wv;
            r += (255 - r) * m; g += (255 - g) * m; b += (255 - b) * m;
          }
        }

        dst[i] = r; dst[i + 1] = g; dst[i + 2] = b; dst[i + 3] = src[i + 3];
      }
    }

    // 锐化：USM（原图 + 数量 ×（原图 − 3×3 模糊））
    if (p.sharpen > 0 && w > 2 && h > 2) {
      const amt = p.sharpen / 100 * 1.5;
      const c = new Uint8ClampedArray(dst);
      const row = w * 4;
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * row + x * 4;
          for (let ch = 0; ch < 3; ch++) {
            const j = i + ch;
            const blur = (c[j - row - 4] + c[j - row] + c[j - row + 4] +
                          c[j - 4] + c[j] + c[j + 4] +
                          c[j + row - 4] + c[j + row] + c[j + row + 4]) / 9;
            dst[j] = c[j] + amt * (c[j] - blur);
          }
        }
      }
    }
  }

  function isDefault(p) { return KEYS.every(k => p[k] === 0); }

  // 把图片按最长边 side 画到 canvas 上，返回 {canvas, data}
  function sourceAt(img, W, H, side) {
    const s = Math.min(1, side / Math.max(W, H));
    const w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    return { w, h, data: ctx.getImageData(0, 0, w, h) };
  }

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool adj-tool">
        <label class="crop-drop" id="adjDrop">
          <input type="file" accept="image/*" id="adjFile" hidden>
          <div class="crop-drop-icon">🎨</div>
          <div><strong>点击选择图片</strong>，或把图片拖到这里</div>
          <div class="crop-hint">也可以直接 Ctrl+V 粘贴截图 · 在你的浏览器里本地处理，图片不会上传</div>
        </label>

        <div class="crop-work" id="adjWork" hidden>
          <div class="crop-toolbar">
            <span class="crop-label">一键滤镜</span>
            <button type="button" class="crop-btn adj-change" id="adjChange">换一张图片</button>
          </div>
          <div class="adj-presets" id="adjPresets">
            ${PRESETS.map((pr, i) => `
              <button type="button" data-i="${i}" class="${i === 0 ? 'active' : ''}">
                <canvas></canvas><span>${pr.name}</span>
              </button>`).join('')}
          </div>

          <div class="adj-main">
            <div class="crop-compare">
              <section class="crop-pane">
                <div class="crop-pane-head">
                  <strong>原图</strong>
                  <span class="crop-pane-meta" id="adjOrigInfo"></span>
                </div>
                <div class="crop-pane-body crop-checker">
                  <canvas id="adjOrig"></canvas>
                </div>
              </section>

              <section class="crop-pane">
                <div class="crop-pane-head">
                  <strong>调色后</strong>
                  <span class="crop-pane-meta" id="adjInfo"></span>
                </div>
                <div class="crop-pane-body crop-checker">
                  <canvas id="adjPreview"></canvas>
                </div>
                <div class="crop-actions">
                  <select id="adjFormat" aria-label="保存格式">
                    <option value="image/jpeg">JPG（体积小）</option>
                    <option value="image/png">PNG（无损，保留透明）</option>
                  </select>
                  <button type="button" class="crop-btn primary" id="adjDownload">下载结果</button>
                </div>
              </section>
            </div>

            <aside class="adj-panel">
              <div class="adj-panel-head">
                <strong>调整</strong>
                <button type="button" class="crop-btn" id="adjReset">全部重置</button>
              </div>
              ${GROUPS.map(g => `
                <div class="adj-group">
                  <div class="adj-group-title">${g.title}</div>
                  ${g.items.map(([key, label, min, max]) => `
                    <label class="adj-row" title="双击滑块可单独归零">
                      <span class="adj-name">${label}</span>
                      <input type="range" min="${min}" max="${max}" step="1" value="0" data-key="${key}">
                      <span class="adj-val" data-val="${key}">0</span>
                    </label>`).join('')}
                </div>`).join('')}
              <div class="crop-hint">提示：双击滑块可单独归零</div>
            </aside>
          </div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('adjDrop'), fileInput = $('adjFile'), work = $('adjWork');
    const origCanvas = $('adjOrig'), preview = $('adjPreview');
    const formatSel = $('adjFormat'), downloadBtn = $('adjDownload');
    const sliders = [...container.querySelectorAll('input[type=range]')];
    const presetBtns = [...container.querySelectorAll('#adjPresets button')];

    let img = null;
    let W = 0, H = 0;
    let fileName = 'image';
    let objectUrl = null;
    let src = null;          // 预览尺寸的原图像素
    let outData = null;
    let params = { ...ZERO };
    let pending = false;

    // ---------- 载入图片 ----------
    function loadFile(file) {
      if (!file || !file.type.startsWith('image/')) {
        alert('请选择图片文件');
        return;
      }
      fileName = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
      const isPng = /png|webp|gif/.test(file.type);
      const el = new Image();
      el.onload = () => {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = el.src;
        img = el;
        W = el.naturalWidth; H = el.naturalHeight;
        formatSel.value = isPng ? 'image/png' : 'image/jpeg';
        drop.hidden = true; work.hidden = false;
        $('adjOrigInfo').textContent = `${W} × ${H} px`;
        $('adjInfo').textContent = `${W} × ${H} px`;

        src = sourceAt(img, W, H, PREVIEW_SIDE);
        origCanvas.width = preview.width = src.w;
        origCanvas.height = preview.height = src.h;
        origCanvas.getContext('2d').putImageData(src.data, 0, 0);
        outData = new ImageData(src.w, src.h);

        drawThumbs();
        update();
      };
      el.onerror = () => { URL.revokeObjectURL(el.src); alert('图片无法读取，请换一张试试'); };
      el.src = URL.createObjectURL(file);
    }

    function drawThumbs() {
      const t = sourceAt(img, W, H, THUMB_SIDE);
      const out = new ImageData(t.w, t.h);
      presetBtns.forEach((btn, i) => {
        const c = btn.querySelector('canvas');
        c.width = t.w; c.height = t.h;
        adjust(t.data.data, out.data, t.w, t.h, { ...ZERO, ...PRESETS[i].p });
        c.getContext('2d').putImageData(out, 0, 0);
      });
    }

    // ---------- 实时预览 ----------
    function update() {
      if (pending || !src) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        adjust(src.data.data, outData.data, src.w, src.h, params);
        preview.getContext('2d').putImageData(outData, 0, 0);
      });
    }

    function syncSliders() {
      sliders.forEach(s => {
        s.value = params[s.dataset.key];
        setVal(s);
      });
    }
    function setVal(s) {
      const v = +s.value;
      container.querySelector(`[data-val="${s.dataset.key}"]`).textContent = v > 0 ? '+' + v : v;
      s.closest('.adj-row').classList.toggle('changed', v !== 0);
    }
    function markPreset(idx) {
      presetBtns.forEach((b, i) => b.classList.toggle('active', i === idx));
    }

    sliders.forEach(s => {
      s.addEventListener('input', () => {
        params[s.dataset.key] = +s.value;
        setVal(s);
        markPreset(isDefault(params) ? 0 : -1);
        update();
      });
      s.addEventListener('dblclick', () => {
        s.value = 0;
        s.dispatchEvent(new Event('input'));
      });
    });

    $('adjPresets').addEventListener('click', e => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const i = +btn.dataset.i;
      params = { ...ZERO, ...PRESETS[i].p };
      markPreset(i);
      syncSliders();
      update();
    });

    $('adjReset').addEventListener('click', () => {
      params = { ...ZERO };
      markPreset(0);
      syncSliders();
      update();
    });

    // ---------- 选择 / 拖入 / 粘贴 ----------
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

    $('adjChange').addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });

    // ---------- 下载（按原图尺寸重新计算） ----------
    downloadBtn.addEventListener('click', () => {
      if (!img) return;
      const type = formatSel.value;
      downloadBtn.disabled = true;
      downloadBtn.textContent = '处理中…';
      setTimeout(() => {
        try {
          const full = sourceAt(img, W, H, MAX_SIDE);
          const out = new ImageData(full.w, full.h);
          adjust(full.data.data, out.data, full.w, full.h, params);
          const canvas = document.createElement('canvas');
          canvas.width = full.w; canvas.height = full.h;
          const ctx = canvas.getContext('2d');
          if (type === 'image/jpeg') {
            // JPG 不支持透明，先铺白底再叠上结果
            const tmp = document.createElement('canvas');
            tmp.width = full.w; tmp.height = full.h;
            tmp.getContext('2d').putImageData(out, 0, 0);
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, full.w, full.h);
            ctx.drawImage(tmp, 0, 0);
          } else {
            ctx.putImageData(out, 0, 0);
          }
          canvas.toBlob(blob => {
            downloadBtn.disabled = false;
            downloadBtn.textContent = '下载结果';
            if (!blob) { alert('导出失败，请换一种格式试试'); return; }
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `${fileName}_adjusted.${type === 'image/jpeg' ? 'jpg' : 'png'}`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 1000);
          }, type, 0.92);
        } catch (err) {
          console.error(err);
          downloadBtn.disabled = false;
          downloadBtn.textContent = '下载结果';
          alert('图片太大，处理失败，请换一张小一点的图片试试');
        }
      }, 30);
    });
  }

  MODULES.find(m => m.id === 'image').tools.push({
    id: 'adjust',
    name: '图片调色',
    desc: '调整亮度、对比度、饱和度、色温等，一键滤镜，左右对比效果',
    render
  });
})();
