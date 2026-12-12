/**
 * 图片处理 → 图片去除水印
 * 用画笔 / 框选把水印（或不想要的文字、杂物）涂出来，AI 模型（MI-GAN）根据周围内容把它“补”回去。
 * 全部在浏览器本地运行，图片不会上传。模型和运行库都放在本站 vendor/ 目录下。
 */
(function () {
  const ORT_DIR = 'vendor/onnxruntime-web/';
  const MODEL_URL = 'vendor/migan/migan_pipeline_v2.onnx';
  const MODEL_BYTES = 28079181;
  const CACHE_NAME = 'watermark-model-v1';
  const MAX_SIDE = 6000;        // 超大图先缩小，避免内存不够
  const MAX_HISTORY = 30;
  const VIEW_MAX = 1400;        // 预览画布的最大边长（显示用，下载时用原尺寸）
  const ZOOMS = [1, 1.5, 2, 3, 4];

  let sessionPromise = null;

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('运行库加载失败'));
      document.head.appendChild(s);
    });
  }

  async function fetchModel(onProgress) {
    const url = new URL(MODEL_URL, location.href).href;
    const cache = 'caches' in window ? await caches.open(CACHE_NAME).catch(() => null) : null;
    let res = cache && await cache.match(url);
    if (res) return new Uint8Array(await res.arrayBuffer());
    res = await fetch(url);
    if (!res.ok) throw new Error(`模型下载失败（${res.status}）`);
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onProgress(Math.min(1, got / MODEL_BYTES));
    }
    const buf = new Uint8Array(got);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
    if (got !== MODEL_BYTES) throw new Error('模型文件不完整，请刷新重试');
    if (cache) cache.put(url, new Response(buf.slice())).catch(() => {});
    return buf;
  }

  function getSession(onProgress) {
    if (!sessionPromise) {
      sessionPromise = (async () => {
        if (!window.ort) await loadScript(ORT_DIR + 'ort.wasm.min.js');
        ort.env.wasm.wasmPaths = new URL(ORT_DIR, location.href).href;
        ort.env.wasm.numThreads = self.crossOriginIsolated
          ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
        const model = await fetchModel(onProgress);
        return ort.InferenceSession.create(model, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all'
        });
      })();
      sessionPromise.catch(() => { sessionPromise = null; });
    }
    return sessionPromise;
  }

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }
  function cloneCanvas(src) {
    const c = makeCanvas(src.width, src.height);
    c.getContext('2d').drawImage(src, 0, 0);
    return c;
  }

  function dilateRadius(W, H) { return Math.max(3, Math.round(Math.min(W, H) / 400)); }

  // 遮罩内每个像素到遮罩边缘的距离（chamfer 3-4 近似，单位约为像素），用来让边缘柔和过渡
  function edgeDistance(msk, w, h) {
    const BIG = 1e6;
    const d = new Float32Array(w * h);
    for (let i = 0; i < d.length; i++) d[i] = msk[i] ? 0 : BIG;   // msk: 255 = 保留（距离 0）
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!d[i]) continue;
      let v = d[i];
      if (x > 0) v = Math.min(v, d[i - 1] + 3);
      if (y > 0) {
        v = Math.min(v, d[i - w] + 3);
        if (x > 0) v = Math.min(v, d[i - w - 1] + 4);
        if (x < w - 1) v = Math.min(v, d[i - w + 1] + 4);
      }
      d[i] = v;
    }
    for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (!d[i]) continue;
      let v = d[i];
      if (x < w - 1) v = Math.min(v, d[i + 1] + 3);
      if (y < h - 1) {
        v = Math.min(v, d[i + w] + 3);
        if (x < w - 1) v = Math.min(v, d[i + w + 1] + 4);
        if (x > 0) v = Math.min(v, d[i + w - 1] + 4);
      }
      d[i] = v;
    }
    for (let i = 0; i < d.length; i++) d[i] /= 3;
    return d;
  }

  // 涂抹遮罩 → 二值数组（1 = 需要补的地方），并向外扩几像素，把水印的描边、阴影也包进去
  function readMask(maskCanvas, W, H) {
    const a = maskCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    let m = new Uint8Array(W * H);
    let any = false;
    for (let i = 0, j = 3; i < m.length; i++, j += 4) if (a[j] > 20) { m[i] = 1; any = true; }
    if (!any) return null;
    const r = dilateRadius(W, H);
    // 可分离的方形膨胀：先横向再纵向
    const tmp = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const row = y * W;
      let last = -1e9;
      for (let x = 0; x < W; x++) { if (m[row + x]) last = x; if (x - last <= r) tmp[row + x] = 1; }
      last = 1e9;
      for (let x = W - 1; x >= 0; x--) { if (m[row + x]) last = x; if (last - x <= r) tmp[row + x] = 1; }
    }
    const out = new Uint8Array(W * H);
    for (let x = 0; x < W; x++) {
      let last = -1e9;
      for (let y = 0; y < H; y++) { if (tmp[y * W + x]) last = y; if (y - last <= r) out[y * W + x] = 1; }
      last = 1e9;
      for (let y = H - 1; y >= 0; y--) { if (tmp[y * W + x]) last = y; if (last - y <= r) out[y * W + x] = 1; }
    }
    return out;
  }

  // 把遮罩分成若干个互不相干的区域（比如四个角各有一个水印），每块单独处理，细节更清楚
  function findRegions(mask, W, H) {
    const CELL = 8;
    const gw = Math.ceil(W / CELL), gh = Math.ceil(H / CELL);
    const grid = new Uint8Array(gw * gh);
    for (let y = 0; y < H; y++) {
      const gy = (y / CELL) | 0;
      for (let x = 0; x < W; x++) if (mask[y * W + x]) grid[gy * gw + ((x / CELL) | 0)] = 1;
    }
    const seen = new Uint8Array(gw * gh);
    let boxes = [];
    const stack = [];
    for (let s = 0; s < grid.length; s++) {
      if (!grid[s] || seen[s]) continue;
      let x0 = gw, y0 = gh, x1 = 0, y1 = 0;
      seen[s] = 1; stack.push(s);
      while (stack.length) {
        const p = stack.pop();
        const px = p % gw, py = (p / gw) | 0;
        if (px < x0) x0 = px; if (px > x1) x1 = px;
        if (py < y0) y0 = py; if (py > y1) y1 = py;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx, ny = py + dy;
          if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
          const q = ny * gw + nx;
          if (grid[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
        }
      }
      boxes.push({ x0: x0 * CELL, y0: y0 * CELL, x1: Math.min(W, (x1 + 1) * CELL), y1: Math.min(H, (y1 + 1) * CELL) });
    }
    // 每块向外留出上下文（模型要看周围才知道该补什么），重叠的合并
    boxes = boxes.map(b => {
      const m = Math.max(64, Math.round(Math.max(b.x1 - b.x0, b.y1 - b.y0) * 0.6));
      return { x0: Math.max(0, b.x0 - m), y0: Math.max(0, b.y0 - m), x1: Math.min(W, b.x1 + m), y1: Math.min(H, b.y1 + m) };
    });
    let merged = true;
    while (merged) {
      merged = false;
      outer: for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j];
        if (a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1) {
          boxes[i] = { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
          boxes.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
    return boxes;
  }

  // 对当前图片 cur 里 mask 标出的地方做修补，直接改写 cur
  async function inpaint(session, cur, mask, W, H, onStep) {
    const regions = findRegions(mask, W, H);
    const ctx = cur.getContext('2d', { willReadFrequently: true });
    for (let k = 0; k < regions.length; k++) {
      onStep(k, regions.length);
      await new Promise(r => setTimeout(r, 30));
      const { x0, y0, x1, y1 } = regions[k];
      const w = x1 - x0, h = y1 - y0, n = w * h;
      const id = ctx.getImageData(x0, y0, w, h);
      const px = id.data;
      const img = new Uint8Array(3 * n);
      const msk = new Uint8Array(n);
      for (let y = 0, j = 0; y < h; y++) {
        const row = (y0 + y) * W + x0;
        for (let x = 0; x < w; x++, j++) {
          const i = j * 4;
          img[j] = px[i]; img[j + n] = px[i + 1]; img[j + 2 * n] = px[i + 2];
          msk[j] = mask[row + x] ? 0 : 255;   // 模型约定：0 = 需要补，255 = 保留
        }
      }
      const out = await session.run({
        image: new ort.Tensor('uint8', img, [1, 3, h, w]),
        mask: new ort.Tensor('uint8', msk, [1, 1, h, w])
      });
      const res = out[session.outputNames[0]].data;
      // 只替换涂抹的地方，其余像素保持原样（模型会轻微改动未涂抹区域）。
      // 遮罩最外面一圈是额外扩出去的（不是水印本身），在这一圈里和原图渐变混合，避免出现方框印子
      const dist = edgeDistance(msk, w, h);
      const feather = dilateRadius(W, H);
      for (let j = 0; j < n; j++) {
        if (msk[j]) continue;
        const i = j * 4;
        const a = Math.min(1, dist[j] / feather), b = 1 - a;
        px[i] = res[j] * a + px[i] * b;
        px[i + 1] = res[j + n] * a + px[i + 1] * b;
        px[i + 2] = res[j + 2 * n] * a + px[i + 2] * b;
      }
      ctx.putImageData(id, x0, y0);
    }
  }

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool wmr-tool">
        <label class="crop-drop" id="wmrDrop">
          <input type="file" accept="image/*" id="wmrFile" hidden>
          <div class="crop-drop-icon">🧽</div>
          <div><strong>点击选择图片</strong>，或把图片拖到这里</div>
          <div class="crop-hint">也可以直接 Ctrl+V 粘贴截图 · AI 在你的浏览器里本地处理，图片不会上传</div>
          <div class="crop-hint">首次使用需下载约 43 MB 的模型和运行库，之后会缓存在浏览器里</div>
        </label>

        <div class="crop-work" id="wmrWork" hidden>
          <div class="crop-toolbar">
            <div class="crop-ratios" id="wmrTools">
              <button type="button" data-tool="brush" class="active" title="快捷键 B">🖌️ 画笔</button>
              <button type="button" data-tool="rect" title="快捷键 R">▭ 框选</button>
              <button type="button" data-tool="erase" title="快捷键 E">🩹 擦掉涂抹</button>
            </div>
            <label class="crop-tol wmr-size" title="快捷键 [ 和 ]">笔刷大小
              <input type="range" id="wmrSize" min="4" max="120" value="28"><span id="wmrSizeVal">28</span>
            </label>
            <label class="crop-tol">缩放
              <select id="wmrZoom">${ZOOMS.map(z => `<option value="${z}">${z === 1 ? '适应窗口' : z * 100 + '%'}</option>`).join('')}</select>
            </label>
            <button type="button" class="crop-btn" id="wmrUndo" disabled title="Ctrl+Z">↶ 撤销</button>
            <button type="button" class="crop-btn" id="wmrRedo" disabled title="Ctrl+Y">↷ 重做</button>
            <button type="button" class="crop-btn" id="wmrClear" disabled>清除涂抹</button>
            <button type="button" class="crop-btn" id="wmrReset" disabled>恢复原图</button>
            <button type="button" class="crop-btn" id="wmrChange">换一张图片</button>
          </div>
          <div class="crop-hint wmr-tip">在右边图上用画笔把水印<strong>涂满（比水印稍大一圈效果更好）</strong>，再点「开始去除」。没去干净可以再涂一次、再去除；按住「对比原图」可以看处理前的样子。</div>

          <div class="crop-compare">
            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>原图</strong>
                <span class="crop-pane-meta" id="wmrOrigInfo"></span>
              </div>
              <div class="crop-pane-body wmr-body" id="wmrLeftBody">
                <div class="wmr-stage"><canvas id="wmrOrig"></canvas></div>
              </div>
            </section>

            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>涂抹要去除的地方</strong>
                <span class="crop-pane-meta" id="wmrInfo"></span>
              </div>
              <div class="crop-pane-body wmr-body" id="wmrRightBody">
                <div class="wmr-stage" id="wmrStage">
                  <canvas id="wmrView"></canvas>
                  <div class="wmr-cursor" id="wmrCursor" hidden></div>
                  <div class="wmr-rect" id="wmrRect" hidden></div>
                </div>
                <div class="bgr-status wmr-status" id="wmrStatus" hidden>
                  <div id="wmrStatusText"></div>
                  <div class="bgr-bar"><div id="wmrBar"></div></div>
                </div>
              </div>
              <div class="crop-actions">
                <button type="button" class="crop-btn primary" id="wmrRun" disabled>✨ 开始去除</button>
                <button type="button" class="crop-btn" id="wmrHold">👁 按住对比原图</button>
              </div>
              <div class="crop-actions">
                <select id="wmrFormat" aria-label="保存格式">
                  <option value="image/png">PNG（无损）</option>
                  <option value="image/jpeg">JPG（体积小）</option>
                </select>
                <button type="button" class="crop-btn primary" id="wmrDownload" disabled>下载结果</button>
              </div>
            </section>
          </div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('wmrDrop'), fileInput = $('wmrFile'), work = $('wmrWork');
    const origView = $('wmrOrig'), view = $('wmrView'), stage = $('wmrStage');
    const cursorEl = $('wmrCursor'), rectEl = $('wmrRect');
    const sizeInput = $('wmrSize'), zoomSel = $('wmrZoom');
    const statusBox = $('wmrStatus'), statusText = $('wmrStatusText'), bar = $('wmrBar');
    const runBtn = $('wmrRun'), undoBtn = $('wmrUndo'), redoBtn = $('wmrRedo');
    const clearBtn = $('wmrClear'), resetBtn = $('wmrReset'), downloadBtn = $('wmrDownload');
    const leftBody = $('wmrLeftBody'), rightBody = $('wmrRightBody');

    let W = 0, H = 0, VW = 0, VH = 0;
    let fileName = 'image';
    let orig = null;        // 原图（处理尺寸）
    let cur = null;         // 当前结果
    let maskC = null;       // 涂抹遮罩，原尺寸
    let curSmall = null;    // cur 的缩小版，用于快速重绘
    let tool = 'brush';
    let busy = false;
    let showOrig = false;
    let edited = false;     // 是否做过去除
    let undoStack = [], redoStack = [];

    function setStatus(text, progress, isError) {
      statusBox.hidden = false;
      statusBox.classList.toggle('error', !!isError);
      statusText.textContent = text;
      bar.parentElement.hidden = progress == null;
      if (progress != null) bar.style.width = Math.round(progress * 100) + '%';
    }

    function maskEmpty() {
      if (!maskC) return true;
      // 在缩小图上检查即可
      const c = makeCanvas(VW, VH), x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(maskC, 0, 0, VW, VH);
      const d = x.getImageData(0, 0, VW, VH).data;
      for (let i = 3; i < d.length; i += 4) if (d[i]) return false;
      return true;
    }

    function updateButtons() {
      const empty = maskEmpty();
      runBtn.disabled = busy || empty;
      clearBtn.disabled = busy || empty;
      undoBtn.disabled = busy || !undoStack.length;
      redoBtn.disabled = busy || !redoStack.length;
      resetBtn.disabled = busy || !edited;
      downloadBtn.disabled = busy || !cur;
      $('wmrInfo').textContent = edited ? '已处理 · 可继续涂抹' : `${W} × ${H} px`;
    }

    // ---------- 历史（撤销 / 重做） ----------
    function snapshot() { return { cur: cloneCanvas(cur), mask: cloneCanvas(maskC), edited }; }
    function pushHistory() {
      undoStack.push(snapshot());
      if (undoStack.length > MAX_HISTORY) undoStack.shift();
      redoStack = [];
    }
    function restore(s) {
      cur = s.cur; maskC = s.mask; edited = s.edited;
      refreshSmall(); redraw(); updateButtons();
    }
    function undo() { if (busy || !undoStack.length) return; redoStack.push(snapshot()); restore(undoStack.pop()); }
    function redo() { if (busy || !redoStack.length) return; undoStack.push(snapshot()); restore(redoStack.pop()); }

    // ---------- 绘制 ----------
    function refreshSmall() {
      curSmall = makeCanvas(VW, VH);
      const x = curSmall.getContext('2d');
      x.imageSmoothingQuality = 'high';
      x.drawImage(cur, 0, 0, VW, VH);
    }
    const overlay = document.createElement('canvas');
    function redraw() {
      if (!cur) return;
      const ctx = view.getContext('2d');
      ctx.clearRect(0, 0, VW, VH);
      if (showOrig) { ctx.drawImage(origView, 0, 0); return; }
      ctx.drawImage(curSmall, 0, 0);
      overlay.width = VW; overlay.height = VH;
      const o = overlay.getContext('2d');
      o.drawImage(maskC, 0, 0, VW, VH);
      o.globalCompositeOperation = 'source-in';
      o.fillStyle = 'rgba(255, 40, 80, 0.55)';
      o.fillRect(0, 0, VW, VH);
      ctx.drawImage(overlay, 0, 0);
    }

    function applyZoom() {
      if (!cur) return;
      const z = +zoomSel.value;
      // “适应窗口”时的显示尺寸
      const bw = Math.max(200, rightBody.clientWidth - 22);
      const bh = Math.max(240, window.innerHeight * 0.65);
      const dispW = Math.round(Math.min(bw / W, bh / H, 1) * W * z) || 1;
      const dispH = Math.round(dispW * H / W) || 1;
      for (const c of [view, origView]) { c.style.width = dispW + 'px'; c.style.height = dispH + 'px'; }
      leftBody.classList.toggle('zoomed', z > 1);
      rightBody.classList.toggle('zoomed', z > 1);
      updateCursorSize();
    }

    // 显示像素 → 原图像素 的比例
    function dispScale() { return W / (view.getBoundingClientRect().width || W); }
    function toImage(e) {
      const r = view.getBoundingClientRect();
      return { x: (e.clientX - r.left) * W / r.width, y: (e.clientY - r.top) * H / r.height };
    }
    function brushPx() { return +sizeInput.value * dispScale(); }  // 笔刷大小按屏幕像素算
    function updateCursorSize() {
      const s = +sizeInput.value;
      cursorEl.style.width = cursorEl.style.height = s + 'px';
      cursorEl.style.marginLeft = cursorEl.style.marginTop = (-s / 2) + 'px';
    }

    // ---------- 鼠标 / 触摸涂抹 ----------
    let drawing = false, last = null, rectStart = null;
    function strokeTo(p) {
      const x = maskC.getContext('2d');
      x.globalCompositeOperation = tool === 'erase' ? 'destination-out' : 'source-over';
      x.strokeStyle = x.fillStyle = '#fff';
      x.lineCap = x.lineJoin = 'round';
      x.lineWidth = brushPx();
      x.beginPath();
      if (!last || (last.x === p.x && last.y === p.y)) {
        x.arc(p.x, p.y, x.lineWidth / 2, 0, Math.PI * 2);
        x.fill();
      } else {
        x.moveTo(last.x, last.y); x.lineTo(p.x, p.y); x.stroke();
      }
      last = p;
    }
    function moveCursor(e) {
      const r = stage.getBoundingClientRect();
      cursorEl.style.left = (e.clientX - r.left) + 'px';
      cursorEl.style.top = (e.clientY - r.top) + 'px';
    }
    view.addEventListener('pointerdown', e => {
      if (busy || !cur || e.button > 0) return;
      e.preventDefault();
      view.setPointerCapture(e.pointerId);
      pushHistory();
      drawing = true; last = null;
      const p = toImage(e);
      if (tool === 'rect') {
        rectStart = { e: { x: e.clientX, y: e.clientY }, p };
      } else {
        strokeTo(p); redraw();
      }
    });
    view.addEventListener('pointermove', e => {
      moveCursor(e);
      if (!drawing) return;
      if (tool === 'rect') {
        const r = stage.getBoundingClientRect();
        const x0 = Math.min(rectStart.e.x, e.clientX) - r.left, y0 = Math.min(rectStart.e.y, e.clientY) - r.top;
        Object.assign(rectEl.style, {
          left: x0 + 'px', top: y0 + 'px',
          width: Math.abs(e.clientX - rectStart.e.x) + 'px', height: Math.abs(e.clientY - rectStart.e.y) + 'px'
        });
        rectEl.hidden = false;
      } else {
        strokeTo(toImage(e)); redraw();
      }
    });
    function endDraw(e) {
      if (!drawing) return;
      drawing = false;
      if (tool === 'rect') {
        rectEl.hidden = true;
        const a = rectStart.p, b = toImage(e);
        const x0 = Math.max(0, Math.min(a.x, b.x)), y0 = Math.max(0, Math.min(a.y, b.y));
        const x1 = Math.min(W, Math.max(a.x, b.x)), y1 = Math.min(H, Math.max(a.y, b.y));
        if (x1 - x0 >= 2 && y1 - y0 >= 2) {
          const x = maskC.getContext('2d');
          x.globalCompositeOperation = 'source-over';
          x.fillStyle = '#fff';
          x.fillRect(x0, y0, x1 - x0, y1 - y0);
        } else {
          undoStack.pop();   // 只是点了一下，没有框出东西
        }
        rectStart = null;
      }
      redraw(); updateButtons();
    }
    view.addEventListener('pointerup', endDraw);
    view.addEventListener('pointercancel', endDraw);
    view.addEventListener('pointerenter', () => { cursorEl.hidden = tool === 'rect'; });
    view.addEventListener('pointerleave', () => { cursorEl.hidden = true; });

    // ---------- 去除 ----------
    async function run() {
      if (busy || !cur) return;
      const mask = readMask(maskC, W, H);
      if (!mask) return;
      busy = true; updateButtons();
      try {
        setStatus('正在加载 AI 模型…', 0);
        const session = await getSession(p => setStatus(`正在下载 AI 模型… ${Math.round(p * 100)}%（仅首次需要）`, p));
        pushHistory();
        const t0 = performance.now();
        await inpaint(session, cur, mask, W, H, (k, n) =>
          setStatus(n > 1 ? `正在去除…（第 ${k + 1} / ${n} 处）` : '正在去除…（通常几秒）', n > 1 ? k / n : null));
        console.log('[watermark] inpaint ms', Math.round(performance.now() - t0));
        const mx = maskC.getContext('2d');
        mx.clearRect(0, 0, W, H);
        edited = true;
        statusBox.hidden = true;
        refreshSmall(); redraw();
      } catch (err) {
        console.error(err);
        const local = location.protocol === 'file:'
          ? '（直接双击打开本地文件时无法加载模型，请用在线网址访问）' : '';
        setStatus(`处理失败：${err.message || err}${local}。请检查网络后重试。`, null, true);
      } finally {
        busy = false; updateButtons();
      }
    }

    // ---------- 载入图片 ----------
    function loadFile(file) {
      if (!file || !file.type.startsWith('image/')) { alert('请选择图片文件'); return; }
      fileName = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const s = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
        W = Math.max(1, Math.round(img.naturalWidth * s));
        H = Math.max(1, Math.round(img.naturalHeight * s));
        const vs = Math.min(1, VIEW_MAX / Math.max(W, H));
        VW = Math.max(1, Math.round(W * vs)); VH = Math.max(1, Math.round(H * vs));
        orig = makeCanvas(W, H);
        const ox = orig.getContext('2d');
        ox.fillStyle = '#fff'; ox.fillRect(0, 0, W, H);   // 透明图垫白，模型只认 RGB
        ox.drawImage(img, 0, 0, W, H);
        URL.revokeObjectURL(url);
        cur = cloneCanvas(orig);
        maskC = makeCanvas(W, H);
        origView.width = view.width = VW;
        origView.height = view.height = VH;
        const vx = origView.getContext('2d');
        vx.imageSmoothingQuality = 'high';
        vx.drawImage(orig, 0, 0, VW, VH);
        undoStack = []; redoStack = []; edited = false;
        statusBox.hidden = true;
        drop.hidden = true; work.hidden = false;
        $('wmrOrigInfo').textContent = `${img.naturalWidth} × ${img.naturalHeight} px` + (s < 1 ? `（已缩小到 ${W} × ${H}）` : '');
        refreshSmall(); applyZoom(); redraw(); updateButtons();
        getSession(() => {}).catch(() => {});   // 提前在后台加载模型
      };
      img.onerror = () => { URL.revokeObjectURL(url); alert('图片无法读取，请换一张试试'); };
      img.src = url;
    }

    fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
    ['dragenter', 'dragover'].forEach(ev => container.addEventListener(ev, e => {
      e.preventDefault(); drop.classList.add('over');
    }));
    ['dragleave', 'drop'].forEach(ev => container.addEventListener(ev, e => {
      e.preventDefault(); drop.classList.remove('over');
    }));
    container.addEventListener('drop', e => { if (!busy) loadFile(e.dataTransfer.files[0]); });

    function onPaste(e) {
      if (!container.isConnected) { document.removeEventListener('paste', onPaste); return; }
      const item = [...(e.clipboardData || {}).items || []].find(i => i.type.startsWith('image/'));
      if (item && !busy) loadFile(item.getAsFile());
    }
    document.addEventListener('paste', onPaste);

    // ---------- 工具栏 ----------
    function setTool(t) {
      tool = t;
      container.querySelectorAll('#wmrTools button').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
      stage.classList.toggle('rect-mode', t === 'rect');
    }
    $('wmrTools').addEventListener('click', e => {
      const b = e.target.closest('button');
      if (b) setTool(b.dataset.tool);
    });
    sizeInput.addEventListener('input', () => { $('wmrSizeVal').textContent = sizeInput.value; updateCursorSize(); });
    zoomSel.addEventListener('change', applyZoom);
    undoBtn.addEventListener('click', undo);
    redoBtn.addEventListener('click', redo);
    clearBtn.addEventListener('click', () => {
      if (busy) return;
      pushHistory();
      maskC.getContext('2d').clearRect(0, 0, W, H);
      redraw(); updateButtons();
    });
    resetBtn.addEventListener('click', () => {
      if (busy || !edited) return;
      pushHistory();
      cur = cloneCanvas(orig);
      maskC.getContext('2d').clearRect(0, 0, W, H);
      edited = false;
      refreshSmall(); redraw(); updateButtons();
    });
    $('wmrChange').addEventListener('click', () => { if (!busy) { fileInput.value = ''; fileInput.click(); } });
    runBtn.addEventListener('click', run);

    const hold = $('wmrHold');
    const holdOn = e => { e.preventDefault(); showOrig = true; redraw(); };
    const holdOff = () => { if (showOrig) { showOrig = false; redraw(); } };
    hold.addEventListener('pointerdown', holdOn);
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => hold.addEventListener(ev, holdOff));
    hold.addEventListener('contextmenu', e => e.preventDefault());

    // 放大后左右两边一起滚动
    let syncing = false;
    function sync(from, to) {
      from.addEventListener('scroll', () => {
        if (syncing) { syncing = false; return; }
        syncing = true;
        to.scrollLeft = from.scrollLeft; to.scrollTop = from.scrollTop;
      });
    }
    sync(leftBody, rightBody); sync(rightBody, leftBody);

    function onKey(e) {
      if (!container.isConnected) { document.removeEventListener('keydown', onKey); window.removeEventListener('resize', applyZoom); return; }
      if (work.hidden || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) && e.target.type !== 'range') return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
      else if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); redo(); }
      else if (e.ctrlKey || e.metaKey || e.altKey) return;
      else if (k === '[' || k === ']') {
        sizeInput.value = +sizeInput.value + (k === ']' ? 4 : -4);
        sizeInput.dispatchEvent(new Event('input'));
      }
      else if (k === 'b') setTool('brush');
      else if (k === 'r') setTool('rect');
      else if (k === 'e') setTool('erase');
      else if (k === 'enter') run();
    }
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', applyZoom);

    // ---------- 下载 ----------
    downloadBtn.addEventListener('click', () => {
      if (!cur) return;
      const type = $('wmrFormat').value;
      cur.toBlob(blob => {
        if (!blob) { alert('导出失败，请换一种格式试试'); return; }
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `${fileName}_nowm.${type === 'image/jpeg' ? 'jpg' : 'png'}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }, type, 0.92);
    });
  }

  MODULES.find(m => m.id === 'image').tools.push({
    id: 'remove-watermark',
    name: '图片去除水印',
    desc: '用画笔涂掉水印、文字或杂物，AI 根据周围内容自动补全',
    render
  });
})();
