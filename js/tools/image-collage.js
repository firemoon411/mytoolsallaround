/**
 * 图片处理 → 图片拼接（拼图）
 * 上传多张图片，调整顺序，选择布局（横向拼接 / 纵向拼接 / 宫格），导出成一张图。
 * 横向、纵向拼接保留每张图片的完整画面（只等比缩放，不裁剪）。
 * 纯浏览器端处理，图片不会上传到任何服务器。
 */
(function () {
  const FORMATS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
  const THUMB_SIDE = 1000;     // 每张图的预览缩略图最长边
  const PREVIEW_SIDE = 1400;   // 预览画布最长边
  const MAX_SIDE = 16000;      // 浏览器画布单边上限（留余量）
  const MAX_AREA = 120e6;      // 画布总像素上限（约 1.2 亿）
  const ASPECTS = [['auto', '按第一张'], ['1:1', '1:1'], ['4:3', '4:3'], ['3:4', '3:4'], ['16:9', '16:9'], ['9:16', '9:16']];

  function saveBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /**
   * 计算布局（单位：输出图片的像素）
   * 返回 { W, H, items: [{ i, sx, sy, sw, sh, dx, dy, dw, dh }] }，
   * s* 是在原图上取的区域，d* 是画到结果图上的位置。
   */
  function computeLayout(sizes, o) {
    const n = sizes.length;
    const gap = o.gap, pad = o.pad;
    const items = [];
    let W, H;

    if (o.mode === 'h' || o.mode === 'v') {
      const horiz = o.mode === 'h';
      // 横向：统一高度；纵向：统一宽度
      const side = s => horiz ? s.h : s.w;
      let base;
      if (o.unify === 'max') base = Math.max(...sizes.map(side));
      else if (o.unify === 'custom') base = Math.max(1, o.size);
      else if (o.unify === 'none') base = 0;
      else base = Math.min(...sizes.map(side));

      const dims = sizes.map(s => {
        if (!base) return { w: s.w, h: s.h };
        const k = base / side(s);
        return horiz ? { w: Math.max(1, Math.round(s.w * k)), h: base }
                     : { w: base, h: Math.max(1, Math.round(s.h * k)) };
      });
      const cross = Math.max(...dims.map(d => horiz ? d.h : d.w));
      let pos = pad;
      dims.forEach((d, i) => {
        const room = cross - (horiz ? d.h : d.w);
        const off = o.align === 'start' ? 0 : o.align === 'end' ? room : Math.round(room / 2);
        items.push({
          i, sx: 0, sy: 0, sw: sizes[i].w, sh: sizes[i].h,
          dx: horiz ? pos : pad + off, dy: horiz ? pad + off : pos, dw: d.w, dh: d.h
        });
        pos += (horiz ? d.w : d.h) + gap;
      });
      const main = pos - gap + pad;
      W = horiz ? main : cross + pad * 2;
      H = horiz ? cross + pad * 2 : main;
    } else {
      // 宫格：每格大小相同
      const cols = Math.max(1, Math.min(n, o.cols));
      const rows = Math.ceil(n / cols);
      let ar; // 宽 / 高
      if (o.aspect === 'auto') ar = sizes[0].w / sizes[0].h;
      else { const [a, b] = o.aspect.split(':').map(Number); ar = a / b; }
      const cw = Math.max(1, o.cell);
      const ch = Math.max(1, Math.round(cw / ar));
      sizes.forEach((s, i) => {
        const r = Math.floor(i / cols), c = i % cols;
        // 最后一行不满时居中
        const inRow = r === rows - 1 ? n - r * cols : cols;
        const shift = Math.round((cols - inRow) * (cw + gap) / 2);
        const x = pad + shift + c * (cw + gap), y = pad + r * (ch + gap);
        if (o.fit === 'cover') {
          // 填满格子，多出的部分从中间裁掉
          const k = Math.max(cw / s.w, ch / s.h);
          const sw = Math.min(s.w, cw / k), sh = Math.min(s.h, ch / k);
          items.push({ i, sx: (s.w - sw) / 2, sy: (s.h - sh) / 2, sw, sh, dx: x, dy: y, dw: cw, dh: ch });
        } else {
          // 完整显示，空余处留背景色
          const k = Math.min(cw / s.w, ch / s.h);
          const dw = Math.max(1, Math.round(s.w * k)), dh = Math.max(1, Math.round(s.h * k));
          items.push({ i, sx: 0, sy: 0, sw: s.w, sh: s.h,
            dx: x + Math.round((cw - dw) / 2), dy: y + Math.round((ch - dh) / 2), dw, dh });
        }
      });
      W = pad * 2 + cols * cw + (cols - 1) * gap;
      H = pad * 2 + rows * ch + (rows - 1) * gap;
    }
    return { W, H, items };
  }

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool collage-tool">
        <label class="crop-drop" id="colDrop">
          <input type="file" accept="image/*" id="colFile" multiple hidden>
          <div class="crop-drop-icon">🧩</div>
          <div><strong>点击选择多张图片</strong>，或把图片拖到这里</div>
          <div class="crop-hint">可以一次选多张，之后还能继续添加 · 也支持 Ctrl+V 粘贴截图 · 图片只在你的浏览器里处理，不会上传</div>
        </label>

        <div class="crop-work" id="colWork" hidden>
          <div class="crop-toolbar">
            <span class="crop-label">布局</span>
            <div class="crop-ratios" id="colModes">
              <button type="button" data-mode="h">⇔ 横向拼接</button>
              <button type="button" data-mode="v">⇕ 纵向拼接</button>
              <button type="button" data-mode="grid">▦ 宫格</button>
            </div>
          </div>

          <div class="crop-toolbar" data-for="h v">
            <span class="crop-label" id="colUnifyLabel">统一高度</span>
            <select id="colUnify" class="collage-select">
              <option value="min">以最小的为准（不放大，最清晰）</option>
              <option value="max">以最大的为准（小图会放大）</option>
              <option value="custom">自定义</option>
              <option value="none">不缩放（保持原尺寸）</option>
            </select>
            <label class="crop-fields" id="colSizeWrap"><input type="number" id="colSize" min="10" max="${MAX_SIDE}" value="1000"> 像素</label>
            <span class="crop-label" id="colAlignWrap">对齐
              <select id="colAlign" class="collage-select">
                <option value="center">居中</option>
                <option value="start">靠上</option>
                <option value="end">靠下</option>
              </select>
            </span>
          </div>

          <div class="crop-toolbar" data-for="grid">
            <div class="crop-fields">
              <label>每行 <input type="number" id="colCols" min="1" max="50" value="3"> 张</label>
              <label>每格宽 <input type="number" id="colCell" min="10" max="${MAX_SIDE}" value="600"> 像素</label>
            </div>
            <span class="crop-label">格子比例</span>
            <div class="crop-ratios" id="colAspects">
              ${ASPECTS.map(([v, t]) => `<button type="button" data-v="${v}">${t}</button>`).join('')}
            </div>
            <select id="colFit" class="collage-select">
              <option value="contain">完整显示（空白处留底色）</option>
              <option value="cover">填满格子（裁掉多余部分）</option>
            </select>
          </div>

          <div class="crop-toolbar">
            <div class="crop-fields">
              <label>图片间距 <input type="number" id="colGap" min="0" max="500" value="0"> 像素</label>
              <label>外边框 <input type="number" id="colPad" min="0" max="500" value="0"> 像素</label>
              <label>底色 <input type="color" id="colBg" value="#ffffff"></label>
              <label class="collage-check"><input type="checkbox" id="colTransparent"> 透明底（PNG/WebP）</label>
            </div>
          </div>

          <div class="crop-compare">
            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>图片顺序</strong>
                <span class="crop-pane-meta" id="colCount"></span>
              </div>
              <div class="collage-list" id="colList"></div>
              <div class="crop-hint">拖动图片可以调整顺序，也可以用 ◀ ▶ 按钮移动，✕ 删除。</div>
              <div class="crop-actions">
                <button type="button" class="crop-btn" id="colAdd">＋ 添加图片</button>
                <button type="button" class="crop-btn" id="colReverse">倒序</button>
                <button type="button" class="crop-btn" id="colClear">全部清空</button>
              </div>
            </section>

            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>拼接效果</strong>
                <span class="crop-pane-meta" id="colInfo"></span>
              </div>
              <div class="crop-pane-body crop-checker collage-preview">
                <canvas id="colCanvas"></canvas>
              </div>
              <div class="crop-hint" id="colWarn"></div>
              <div class="crop-actions">
                <select id="colFormat" aria-label="保存格式">
                  <option value="image/png">PNG（无损）</option>
                  <option value="image/jpeg">JPG（体积小）</option>
                  <option value="image/webp">WebP</option>
                </select>
                <button type="button" class="crop-btn primary" id="colDownload">下载拼接图</button>
              </div>
            </section>
          </div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('colDrop'), fileInput = $('colFile'), work = $('colWork');
    const list = $('colList'), canvas = $('colCanvas');
    const ui = {
      unify: $('colUnify'), size: $('colSize'), align: $('colAlign'),
      cols: $('colCols'), cell: $('colCell'), fit: $('colFit'),
      gap: $('colGap'), pad: $('colPad'), bg: $('colBg'), transparent: $('colTransparent'),
      format: $('colFormat')
    };

    let images = [];  // { id, name, img, url, w, h, thumb }
    let nextId = 1;
    let mode = 'h', aspect = 'auto';
    let cellTouched = false; // 用户是否手动改过格子宽度

    // ---------- 载入图片 ----------
    function loadOne(file) {
      return new Promise(resolve => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
          const w = img.naturalWidth, h = img.naturalHeight;
          const s = Math.min(1, THUMB_SIDE / Math.max(w, h));
          const thumb = document.createElement('canvas');
          thumb.width = Math.max(1, Math.round(w * s));
          thumb.height = Math.max(1, Math.round(h * s));
          const ctx = thumb.getContext('2d');
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, thumb.width, thumb.height);
          resolve({ id: nextId++, name: file.name || '粘贴的图片', img, url, w, h, thumb });
        };
        img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
        img.src = url;
      });
    }

    async function addFiles(files) {
      files = [...(files || [])].filter(f => f && f.type.startsWith('image/'));
      if (!files.length) { alert('请选择图片文件'); return; }
      const loaded = await Promise.all(files.map(loadOne));
      const bad = loaded.filter(x => !x).length;
      images.push(...loaded.filter(Boolean));
      if (bad) alert(`有 ${bad} 个文件无法读取，已跳过`);
      if (!images.length) return;
      drop.hidden = true; work.hidden = false;
      if (!cellTouched) {
        // 默认格子宽度：第一张图宽度，限制在 300~1200 之间
        ui.cell.value = Math.max(300, Math.min(1200, images[0].w));
      }
      renderList();
      update();
    }

    fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });
    $('colAdd').addEventListener('click', () => fileInput.click());
    const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
    ['dragenter', 'dragover'].forEach(ev => container.addEventListener(ev, e => {
      if (!hasFiles(e)) return;
      e.preventDefault(); drop.classList.add('over');
    }));
    ['dragleave', 'drop'].forEach(ev => container.addEventListener(ev, e => {
      if (!hasFiles(e)) return;
      e.preventDefault(); drop.classList.remove('over');
    }));
    container.addEventListener('drop', e => { if (hasFiles(e)) addFiles(e.dataTransfer.files); });
    function onPaste(e) {
      if (!container.isConnected) { document.removeEventListener('paste', onPaste); return; }
      const files = [...(e.clipboardData || {}).items || []]
        .filter(i => i.type.startsWith('image/')).map(i => i.getAsFile());
      if (files.length) addFiles(files);
    }
    document.addEventListener('paste', onPaste);

    // ---------- 图片列表（排序） ----------
    function renderList() {
      $('colCount').textContent = `共 ${images.length} 张`;
      list.innerHTML = '';
      images.forEach((im, idx) => {
        const card = document.createElement('div');
        card.className = 'collage-item';
        card.draggable = true;
        card.dataset.id = im.id;
        card.title = `${im.name} · ${im.w} × ${im.h} 像素`;
        const t = document.createElement('img');
        t.src = im.url; t.alt = ''; t.draggable = false;
        card.innerHTML = `<span class="collage-num">${idx + 1}</span>`;
        card.prepend(t);
        const bar = document.createElement('div');
        bar.className = 'collage-item-bar';
        bar.innerHTML = `
          <button type="button" data-act="prev" title="往前移" ${idx === 0 ? 'disabled' : ''}>◀</button>
          <span>${im.w}×${im.h}</span>
          <button type="button" data-act="next" title="往后移" ${idx === images.length - 1 ? 'disabled' : ''}>▶</button>
          <button type="button" data-act="del" title="删除" class="collage-del">✕</button>`;
        card.appendChild(bar);
        list.appendChild(card);
      });
    }

    function move(from, to) {
      if (to < 0 || to >= images.length || from === to) return;
      const [it] = images.splice(from, 1);
      images.splice(to, 0, it);
      renderList(); update();
    }

    list.addEventListener('click', e => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      const id = +b.closest('.collage-item').dataset.id;
      const idx = images.findIndex(x => x.id === id);
      if (b.dataset.act === 'prev') move(idx, idx - 1);
      else if (b.dataset.act === 'next') move(idx, idx + 1);
      else if (b.dataset.act === 'del') {
        URL.revokeObjectURL(images[idx].url);
        images.splice(idx, 1);
        if (!images.length) { work.hidden = true; drop.hidden = false; return; }
        renderList(); update();
      }
    });

    // 拖动排序（鼠标）
    let dragId = null;
    list.addEventListener('dragstart', e => {
      const card = e.target.closest('.collage-item');
      if (!card) return;
      dragId = +card.dataset.id;
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(dragId));
    });
    list.addEventListener('dragover', e => {
      if (dragId == null) return;
      e.preventDefault();
      const card = e.target.closest('.collage-item');
      list.querySelectorAll('.drop-before,.drop-after').forEach(c => c.classList.remove('drop-before', 'drop-after'));
      if (!card || +card.dataset.id === dragId) return;
      const r = card.getBoundingClientRect();
      card.classList.add(e.clientX < r.left + r.width / 2 ? 'drop-before' : 'drop-after');
    });
    list.addEventListener('drop', e => {
      if (dragId == null) return;
      e.preventDefault();
      const card = e.target.closest('.collage-item');
      if (card && +card.dataset.id !== dragId) {
        const from = images.findIndex(x => x.id === dragId);
        const r = card.getBoundingClientRect();
        let to = images.findIndex(x => x.id === +card.dataset.id);
        if (e.clientX >= r.left + r.width / 2) to++;
        if (from < to) to--;
        move(from, to);
      }
    });
    list.addEventListener('dragend', () => {
      dragId = null;
      list.querySelectorAll('.dragging,.drop-before,.drop-after')
        .forEach(c => c.classList.remove('dragging', 'drop-before', 'drop-after'));
    });

    $('colReverse').addEventListener('click', () => { images.reverse(); renderList(); update(); });
    $('colClear').addEventListener('click', () => {
      images.forEach(im => URL.revokeObjectURL(im.url));
      images = [];
      work.hidden = true; drop.hidden = false;
    });

    // ---------- 设置 ----------
    const num = (input, min, max, def) => {
      const v = Math.round(+input.value);
      return Number.isFinite(v) && input.value !== '' ? Math.max(min, Math.min(max, v)) : def;
    };
    function options() {
      return {
        mode, aspect,
        unify: ui.unify.value,
        size: num(ui.size, 10, MAX_SIDE, 1000),
        align: ui.align.value,
        cols: num(ui.cols, 1, 50, 3),
        cell: num(ui.cell, 10, MAX_SIDE, 600),
        fit: ui.fit.value,
        gap: num(ui.gap, 0, 500, 0),
        pad: num(ui.pad, 0, 500, 0)
      };
    }

    function syncControls() {
      container.querySelectorAll('#colModes button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
      container.querySelectorAll('#colAspects button').forEach(b => b.classList.toggle('active', b.dataset.v === aspect));
      container.querySelectorAll('[data-for]').forEach(el => { el.hidden = !el.dataset.for.split(' ').includes(mode); });
      const horiz = mode === 'h';
      $('colUnifyLabel').textContent = horiz ? '统一高度' : '统一宽度';
      $('colSizeWrap').hidden = ui.unify.value !== 'custom';
      $('colAlignWrap').hidden = ui.unify.value !== 'none';
      const [s, e] = horiz ? ['靠上', '靠下'] : ['靠左', '靠右'];
      ui.align.options[1].textContent = s;
      ui.align.options[2].textContent = e;
    }

    $('colModes').addEventListener('click', e => {
      const b = e.target.closest('button');
      if (b) { mode = b.dataset.mode; update(); }
    });
    $('colAspects').addEventListener('click', e => {
      const b = e.target.closest('button');
      if (b) { aspect = b.dataset.v; update(); }
    });
    ui.unify.addEventListener('change', () => {
      if (ui.unify.value === 'custom' && images.length) {
        // 自定义尺寸的初始值 = 当前最小的那一边
        const side = mode === 'h' ? 'h' : 'w';
        ui.size.value = Math.min(...images.map(x => x[side]));
      }
      update();
    });
    ui.cell.addEventListener('input', () => { cellTouched = true; });
    [ui.size, ui.cols, ui.cell, ui.gap, ui.pad].forEach(inp => {
      inp.addEventListener('input', () => { if (inp.value !== '') update(); });
      inp.addEventListener('change', update);
    });
    [ui.align, ui.fit, ui.bg, ui.transparent, ui.format].forEach(el => {
      el.addEventListener('input', update);
      el.addEventListener('change', update);
    });

    // 输出尺寸太大时整体等比缩小，避免浏览器画布崩溃
    function outputScale(L) {
      return Math.min(1, MAX_SIDE / L.W, MAX_SIDE / L.H, Math.sqrt(MAX_AREA / (L.W * L.H)));
    }

    function paint(ctx, L, k, useThumb, type) {
      const w = Math.max(1, Math.round(L.W * k)), h = Math.max(1, Math.round(L.H * k));
      ctx.canvas.width = w; ctx.canvas.height = h;
      const transparent = ui.transparent.checked && type !== 'image/jpeg';
      ctx.clearRect(0, 0, w, h);
      if (!transparent) { ctx.fillStyle = ui.bg.value; ctx.fillRect(0, 0, w, h); }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      for (const it of L.items) {
        const im = images[it.i];
        const src = useThumb ? im.thumb : im.img;
        const ts = useThumb ? im.thumb.width / im.w : 1;
        // 用整数像素边界，避免相邻图片之间出现细缝
        const x0 = Math.round(it.dx * k), y0 = Math.round(it.dy * k);
        const x1 = Math.round((it.dx + it.dw) * k), y1 = Math.round((it.dy + it.dh) * k);
        ctx.drawImage(src, it.sx * ts, it.sy * ts, it.sw * ts, it.sh * ts,
          x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
      }
    }

    // ---------- 预览 ----------
    function update() {
      syncControls();
      if (!images.length) return;
      const L = computeLayout(images.map(x => ({ w: x.w, h: x.h })), options());
      const s = outputScale(L);
      const outW = Math.round(L.W * s), outH = Math.round(L.H * s);
      const k = Math.min(1, PREVIEW_SIDE / Math.max(L.W, L.H));
      paint(canvas.getContext('2d'), L, k, true, ui.format.value);
      $('colInfo').textContent = `结果 ${outW} × ${outH} 像素`;
      $('colWarn').textContent = s < 1
        ? `拼接后尺寸太大（${L.W} × ${L.H}），浏览器画不下，下载时会整体等比缩小到 ${outW} × ${outH}。`
        : (mode === 'grid' && ui.fit.value === 'cover' ? '「填满格子」会裁掉图片超出格子的部分；要保留完整画面请选「完整显示」。' : '');
    }

    // ---------- 导出 ----------
    const dlBtn = $('colDownload');
    dlBtn.addEventListener('click', async () => {
      if (!images.length) return;
      const type = ui.format.value;
      const L = computeLayout(images.map(x => ({ w: x.w, h: x.h })), options());
      const out = document.createElement('canvas');
      dlBtn.disabled = true;
      const old = dlBtn.textContent;
      dlBtn.textContent = '正在生成…';
      try {
        await new Promise(r => setTimeout(r, 30)); // 让按钮文字先刷新
        paint(out.getContext('2d'), L, outputScale(L), false, type);
        const blob = await new Promise((resolve, reject) => out.toBlob(
          b => b ? resolve(b) : reject(new Error('导出失败，图片可能太大，请减少图片或改小尺寸后再试')), type, 0.92));
        const tag = { h: 'horizontal', v: 'vertical', grid: 'grid' }[mode];
        saveBlob(blob, `collage_${tag}_${images.length}.${FORMATS[type]}`);
      } catch (err) {
        alert(err.message || '导出失败');
      } finally {
        out.width = out.height = 0;
        dlBtn.disabled = false;
        dlBtn.textContent = old;
      }
    });

    syncControls();
  }

  MODULES.find(m => m.id === 'image').tools.push({
    id: 'collage',
    name: '图片拼接',
    desc: '多张图片拼成一张：横向拼接、纵向拼接（保留完整画面）或宫格',
    render
  });
})();
