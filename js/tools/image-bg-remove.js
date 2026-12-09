/**
 * 图片处理 → 图片去除背景
 * 用 AI 抠图模型（ISNet，来自 @imgly/background-removal-data）在浏览器里本地运行，
 * 图片不会上传。模型和运行库都放在本站 vendor/ 目录下，不依赖国外 CDN。
 */
(function () {
  const ORT_DIR = 'vendor/onnxruntime-web/';
  const MODEL_DIR = 'vendor/isnet-small/';
  const MODEL_PARTS = 11;           // part-00.bin ~ part-10.bin
  const MODEL_BYTES = 44342436;
  const CACHE_NAME = 'bg-remove-model-v1';
  const SIZE = 1024;                // 模型输入尺寸
  const MAX_SIDE = 5000;            // 超大图先缩小，避免内存不够

  const COLORS = [
    { label: '透明', value: '' },
    { label: '白色', value: '#ffffff' },
    { label: '黑色', value: '#000000' },
    { label: '证件蓝', value: '#438edb' },
    { label: '证件红', value: '#d9001b' },
    { label: '浅灰', value: '#f0f0f0' }
  ];

  // 模型只加载一次，切换页面后再回来不用重新加载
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

  // 下载模型分片，存进浏览器 Cache Storage，下次直接读本地
  async function fetchModel(onProgress) {
    const cache = 'caches' in window ? await caches.open(CACHE_NAME).catch(() => null) : null;
    const loaded = new Array(MODEL_PARTS).fill(0);
    const report = () => onProgress(loaded.reduce((a, b) => a + b, 0) / MODEL_BYTES);

    const parts = await Promise.all(Array.from({ length: MODEL_PARTS }, async (_, i) => {
      const url = new URL(`${MODEL_DIR}part-${String(i).padStart(2, '0')}.bin`, location.href).href;
      let res = cache && await cache.match(url);
      if (res) {
        const buf = await res.arrayBuffer();
        loaded[i] = buf.byteLength; report();
        return new Uint8Array(buf);
      }
      res = await fetch(url);
      if (!res.ok) throw new Error(`模型下载失败（${res.status}）`);
      const reader = res.body.getReader();
      const chunks = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded[i] += value.length; report();
      }
      const buf = new Uint8Array(loaded[i]);
      let off = 0;
      for (const c of chunks) { buf.set(c, off); off += c.length; }
      if (cache) cache.put(url, new Response(buf.slice())).catch(() => {});
      return buf;
    }));

    const model = new Uint8Array(MODEL_BYTES);
    let off = 0;
    for (const p of parts) { model.set(p, off); off += p.length; }
    if (off !== MODEL_BYTES) throw new Error('模型文件不完整，请刷新重试');
    return model;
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
      sessionPromise.catch(() => { sessionPromise = null; }); // 失败后允许重试
    }
    return sessionPromise;
  }

  // 返回一张与原图同尺寸、背景透明的 canvas
  async function removeBackground(session, img, W, H) {
    // 1. 缩放到 1024×1024 作为模型输入
    const inCanvas = document.createElement('canvas');
    inCanvas.width = inCanvas.height = SIZE;
    const ictx = inCanvas.getContext('2d', { willReadFrequently: true });
    ictx.imageSmoothingQuality = 'high';
    ictx.drawImage(img, 0, 0, SIZE, SIZE);
    const px = ictx.getImageData(0, 0, SIZE, SIZE).data;
    const n = SIZE * SIZE;
    const input = new Float32Array(3 * n);
    for (let i = 0, j = 0; j < n; i += 4, j++) {
      input[j] = (px[i] - 128) / 256;
      input[j + n] = (px[i + 1] - 128) / 256;
      input[j + 2 * n] = (px[i + 2] - 128) / 256;
    }

    // 2. 推理，得到 1024×1024 的前景概率
    const out = await session.run({ input: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) });
    const pred = out[session.outputNames[0]].data;

    // 3. 概率 → 灰度遮罩，再放大到原图尺寸
    const maskSmall = document.createElement('canvas');
    maskSmall.width = maskSmall.height = SIZE;
    const mctx = maskSmall.getContext('2d');
    const mdata = mctx.createImageData(SIZE, SIZE);
    for (let j = 0, i = 0; j < n; j++, i += 4) {
      const v = Math.max(0, Math.min(255, Math.round(pred[j] * 255)));
      mdata.data[i] = mdata.data[i + 1] = mdata.data[i + 2] = v;
      mdata.data[i + 3] = 255;
    }
    mctx.putImageData(mdata, 0, 0);

    const mask = document.createElement('canvas');
    mask.width = W; mask.height = H;
    const bctx = mask.getContext('2d', { willReadFrequently: true });
    bctx.imageSmoothingQuality = 'high';
    bctx.drawImage(maskSmall, 0, 0, W, H);
    const alpha = bctx.getImageData(0, 0, W, H).data;

    // 4. 原图 + 遮罩 → 透明背景结果
    const result = document.createElement('canvas');
    result.width = W; result.height = H;
    const rctx = result.getContext('2d', { willReadFrequently: true });
    rctx.drawImage(img, 0, 0, W, H);
    const rdata = rctx.getImageData(0, 0, W, H);
    for (let i = 3; i < rdata.data.length; i += 4) {
      rdata.data[i] = Math.min(rdata.data[i], alpha[i - 3]);
    }
    rctx.putImageData(rdata, 0, 0);
    return result;
  }

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool bgr-tool">
        <label class="crop-drop" id="bgrDrop">
          <input type="file" accept="image/*" id="bgrFile" hidden>
          <div class="crop-drop-icon">✂️</div>
          <div><strong>点击选择图片</strong>，或把图片拖到这里</div>
          <div class="crop-hint">也可以直接 Ctrl+V 粘贴截图 · AI 在你的浏览器里本地抠图，图片不会上传</div>
          <div class="crop-hint">首次使用需下载约 58 MB 的模型和运行库，之后会缓存在浏览器里</div>
        </label>

        <div class="crop-work" id="bgrWork" hidden>
          <div class="crop-toolbar">
            <span class="crop-label">背景</span>
            <div class="crop-ratios" id="bgrColors">
              ${COLORS.map((c, i) => `<button type="button" data-i="${i}" class="${i === 0 ? 'active' : ''}">${c.value ? `<i class="bgr-swatch" style="background:${c.value}"></i>` : ''}${c.label}</button>`).join('')}
              <label class="crop-btn bgr-custom" title="自定义颜色">
                <input type="color" id="bgrPicker" value="#ffcc00"> 自定义
              </label>
            </div>
            <button type="button" class="crop-btn" id="bgrChange">换一张图片</button>
          </div>

          <div class="crop-compare">
            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>原图</strong>
                <span class="crop-pane-meta" id="bgrOrigInfo"></span>
              </div>
              <div class="crop-pane-body">
                <img id="bgrImg" class="bgr-img" alt="原图">
              </div>
            </section>

            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>去除背景</strong>
                <span class="crop-pane-meta" id="bgrInfo"></span>
              </div>
              <div class="crop-pane-body crop-checker bgr-result">
                <canvas id="bgrPreview" hidden></canvas>
                <div class="bgr-status" id="bgrStatus">
                  <div id="bgrStatusText">准备中…</div>
                  <div class="bgr-bar"><div id="bgrBar"></div></div>
                </div>
              </div>
              <div class="crop-actions">
                <select id="bgrFormat" aria-label="保存格式">
                  <option value="image/png">PNG（保留透明）</option>
                  <option value="image/jpeg">JPG（体积小，透明处填白）</option>
                </select>
                <button type="button" class="crop-btn primary" id="bgrDownload" disabled>下载结果</button>
              </div>
            </section>
          </div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('bgrDrop'), fileInput = $('bgrFile'), work = $('bgrWork');
    const img = $('bgrImg'), preview = $('bgrPreview'), formatSel = $('bgrFormat');
    const statusBox = $('bgrStatus'), statusText = $('bgrStatusText'), bar = $('bgrBar');
    const downloadBtn = $('bgrDownload');

    let W = 0, H = 0;
    let fileName = 'image';
    let objectUrl = null;
    let cut = null;        // 透明背景结果 canvas
    let bg = '';           // 当前背景色，'' 为透明
    let job = 0;           // 防止连续换图时旧结果覆盖新结果

    function setStatus(text, progress, isError) {
      statusBox.hidden = false;
      statusBox.classList.toggle('error', !!isError);
      statusText.textContent = text;
      bar.parentElement.hidden = progress == null;
      if (progress != null) bar.style.width = Math.round(progress * 100) + '%';
    }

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
        const s = Math.min(1, MAX_SIDE / Math.max(W, H));
        W = Math.round(W * s); H = Math.round(H * s);
        drop.hidden = true; work.hidden = false;
        $('bgrOrigInfo').textContent = `${img.naturalWidth} × ${img.naturalHeight} px`;
        process();
      };
      img.onerror = () => alert('图片无法读取，请换一张试试');
      img.src = objectUrl;
    }

    async function process() {
      const my = ++job;
      cut = null;
      preview.hidden = true;
      downloadBtn.disabled = true;
      $('bgrInfo').textContent = '';
      try {
        setStatus('正在加载 AI 模型…', 0);
        const session = await getSession(p => {
          if (my === job) setStatus(`正在下载 AI 模型… ${Math.round(p * 100)}%（仅首次需要）`, p);
        });
        if (my !== job) return;
        setStatus('正在识别主体、去除背景…（通常需要几秒）');
        await new Promise(r => setTimeout(r, 50)); // 让提示先显示出来
        const result = await removeBackground(session, img, W, H);
        if (my !== job) return;
        cut = result;
        statusBox.hidden = true;
        preview.hidden = false;
        downloadBtn.disabled = false;
        $('bgrInfo').textContent = `${W} × ${H} px`;
        drawPreview();
      } catch (err) {
        if (my !== job) return;
        console.error(err);
        const local = location.protocol === 'file:'
          ? '（直接双击打开本地文件时无法加载模型，请用在线网址访问）' : '';
        setStatus(`处理失败：${err.message || err}${local}。请检查网络后点「换一张图片」重试。`, null, true);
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

    function onPaste(e) {
      if (!container.isConnected) { document.removeEventListener('paste', onPaste); return; }
      const item = [...(e.clipboardData || {}).items || []].find(i => i.type.startsWith('image/'));
      if (item) loadFile(item.getAsFile());
    }
    document.addEventListener('paste', onPaste);

    $('bgrChange').addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });

    // ---------- 背景色 ----------
    const colorBtns = () => container.querySelectorAll('#bgrColors button, #bgrColors .bgr-custom');
    $('bgrColors').addEventListener('click', e => {
      const btn = e.target.closest('button');
      if (!btn) return;
      colorBtns().forEach(b => b.classList.toggle('active', b === btn));
      bg = COLORS[+btn.dataset.i].value;
      drawPreview();
    });
    $('bgrPicker').addEventListener('input', e => {
      colorBtns().forEach(b => b.classList.toggle('active', b.classList.contains('bgr-custom')));
      bg = e.target.value;
      drawPreview();
    });

    function compose(canvas, w, h, fill) {
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      if (fill) { ctx.fillStyle = fill; ctx.fillRect(0, 0, w, h); }
      ctx.drawImage(cut, 0, 0, w, h);
    }

    function drawPreview() {
      if (!cut) return;
      const s = Math.min(1, 1000 / Math.max(W, H));
      compose(preview, Math.max(1, Math.round(W * s)), Math.max(1, Math.round(H * s)), bg);
    }

    // ---------- 下载 ----------
    downloadBtn.addEventListener('click', () => {
      if (!cut) return;
      const type = formatSel.value;
      const canvas = document.createElement('canvas');
      compose(canvas, W, H, bg || (type === 'image/jpeg' ? '#ffffff' : ''));
      canvas.toBlob(blob => {
        if (!blob) { alert('导出失败，请换一种格式试试'); return; }
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `${fileName}_nobg.${type === 'image/jpeg' ? 'jpg' : 'png'}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }, type, 0.92);
    });
  }

  MODULES.find(m => m.id === 'image').tools.push({
    id: 'remove-bg',
    name: '图片去除背景',
    desc: 'AI 自动抠图，下载透明背景 PNG，可换纯色背景（如证件照底色）',
    render
  });
})();
