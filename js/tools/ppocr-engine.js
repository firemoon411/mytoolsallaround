/**
 * PP-OCRv5 文字识别引擎（「提取硬字幕」和「图片文字识别」共用）
 * PaddleOCR 的 PP-OCRv5 mobile 检测 + 识别模型（中英日、简繁体），由 onnxruntime-web 在浏览器里运行。
 * 模型放在本站 vendor/ppocr-v5/，第一次下载后存进浏览器 Cache Storage。
 * 用法：const engine = await PPOCR.getEngine(onProgress);
 *       const det = await PPOCR.detect(engine, canvas, opts);   // det.boxes: [{x,y,w,h}]
 *       const lines = PPOCR.groupLines(det.boxes.slice());     // [{y, parts:[{x,y,w,h}]}]
 *       const r = await PPOCR.recognize(engine, canvas, box);   // {text, score}
 */
(function () {
  const ORT_DIR = 'vendor/onnxruntime-web/';
  const OCR_DIR = 'vendor/ppocr-v5/';
  const CACHE_NAME = 'ppocr-v5-v1';
  const FILES = [
    { key: 'det', name: 'PP-OCRv5_mobile_det_infer.ort', bytes: 4896928 },
    { key: 'rec', name: 'PP-OCRv5_mobile_rec_infer.onnx', bytes: 16559278 },
    { key: 'dict', name: 'ppocrv5_dict.txt', bytes: 74014 }
  ];
  const DET_MAX_SIDE = 960;   // 检测模型输入的最长边（默认）
  const REC_H = 48;           // 识别模型输入高度

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('识别运行库加载失败'));
      document.head.appendChild(s);
    });
  }

  // 下载模型（存进 Cache Storage，第二次打开不用再下载）
  async function fetchFiles(onProgress) {
    const cache = 'caches' in window ? await caches.open(CACHE_NAME).catch(() => null) : null;
    const total = FILES.reduce((a, f) => a + f.bytes, 0);
    const loaded = FILES.map(() => 0);
    const report = () => onProgress(Math.min(1, loaded.reduce((a, b) => a + b, 0) / total));
    const out = {};
    await Promise.all(FILES.map(async (f, i) => {
      const url = new URL(OCR_DIR + f.name, location.href).href;
      let res = cache && await cache.match(url);
      let buf;
      if (res) {
        buf = new Uint8Array(await res.arrayBuffer());
      } else {
        res = await fetch(url);
        if (!res.ok) throw new Error(`识别模型下载失败（${res.status}）`);
        const reader = res.body.getReader();
        const chunks = [];
        let n = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value); n += value.length;
          loaded[i] = n; report();
        }
        buf = new Uint8Array(n);
        let off = 0;
        for (const c of chunks) { buf.set(c, off); off += c.length; }
        if (buf.length !== f.bytes) throw new Error('识别模型文件不完整，请刷新重试');
        if (cache) cache.put(url, new Response(buf.slice())).catch(() => {});
      }
      loaded[i] = f.bytes; report();
      out[f.key] = buf;
    }));
    return out;
  }

  let enginePromise = null;
  function getEngine(onProgress) {
    if (!enginePromise) {
      enginePromise = (async () => {
        if (!window.ort) await loadScript(ORT_DIR + 'ort.wasm.min.js');
        ort.env.wasm.wasmPaths = new URL(ORT_DIR, location.href).href;
        ort.env.wasm.numThreads = self.crossOriginIsolated
          ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
        const files = await fetchFiles(onProgress);
        const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
        const det = await ort.InferenceSession.create(files.det, opts);
        const rec = await ort.InferenceSession.create(files.rec, opts);
        const lines = new TextDecoder().decode(files.dict).split('\n').map(s => s.replace(/\r$/, ''));
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        return { det, rec, lines, chars: null };
      })();
      enginePromise.catch(() => { enginePromise = null; });
    }
    return enginePromise;
  }

  // ---------------- 文字检测（DB） ----------------
  // 输入：canvas（字幕区域）；输出：文字框 [{x,y,w,h}]（canvas 像素坐标）
  // opts.maxSide：缩放后最长边上限（默认 960）；opts.maxPixels：像素总数上限；opts.minSide：小图放大到的最长边
  async function detect(engine, src, opts) {
    const o = opts || {};
    const sw = src.width, sh = src.height;
    let s = Math.min(1, (o.maxSide || DET_MAX_SIDE) / Math.max(sw, sh));
    if (o.maxPixels) s = Math.min(s, Math.sqrt(o.maxPixels / (sw * sh)));
    if (o.minSide && Math.max(sw, sh) * s < o.minSide) s = Math.min(2, o.minSide / Math.max(sw, sh));
    const dw = Math.max(32, Math.round(sw * s / 32) * 32);
    const dh = Math.max(32, Math.round(sh * s / 32) * 32);
    const c = detect.canvas || (detect.canvas = document.createElement('canvas'));
    c.width = dw; c.height = dh;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(src, 0, 0, dw, dh);
    const px = ctx.getImageData(0, 0, dw, dh).data;
    const n = dw * dh;
    const input = new Float32Array(3 * n);
    // PaddleOCR 用 BGR 顺序 + ImageNet 均值方差
    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    for (let j = 0, i = 0; j < n; j++, i += 4) {
      input[j] = (px[i + 2] / 255 - mean[0]) / std[0];
      input[j + n] = (px[i + 1] / 255 - mean[1]) / std[1];
      input[j + 2 * n] = (px[i] / 255 - mean[2]) / std[2];
    }
    const res = await engine.det.run({ [engine.det.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, dh, dw]) });
    const prob = res[engine.det.outputNames[0]].data;

    // 二值化 + 连通区域
    const mask = new Uint8Array(n);
    for (let p = 0; p < n; p++) mask[p] = prob[p] > 0.3 ? 1 : 0;
    const labels = new Int32Array(n);
    const stack = new Int32Array(n);
    const boxes = [];
    let label = 0;
    for (let p = 0; p < n; p++) {
      if (labels[p] || prob[p] <= 0.3) continue;
      label++;
      let sp = 0, x0 = dw, y0 = dh, x1 = 0, y1 = 0, sum = 0, cnt = 0;
      stack[sp++] = p; labels[p] = label;
      while (sp) {
        const q = stack[--sp];
        const x = q % dw, y = (q - x) / dw;
        sum += prob[q]; cnt++;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x > 0 && !labels[q - 1] && prob[q - 1] > 0.3) { labels[q - 1] = label; stack[sp++] = q - 1; }
        if (x < dw - 1 && !labels[q + 1] && prob[q + 1] > 0.3) { labels[q + 1] = label; stack[sp++] = q + 1; }
        if (y > 0 && !labels[q - dw] && prob[q - dw] > 0.3) { labels[q - dw] = label; stack[sp++] = q - dw; }
        if (y < dh - 1 && !labels[q + dw] && prob[q + dw] > 0.3) { labels[q + dw] = label; stack[sp++] = q + dw; }
      }
      const w = x1 - x0 + 1, h = y1 - y0 + 1;
      if (Math.min(w, h) < 3 || sum / cnt < 0.6) continue;
      // DB 的文字区域是“缩小”过的，按 unclip 比例 1.5 往外扩
      const d = w * h * 1.5 / (2 * (w + h));
      const bx = Math.max(0, x0 - d), by = Math.max(0, y0 - d);
      const bx1 = Math.min(dw, x1 + 1 + d), by1 = Math.min(dh, y1 + 1 + d);
      boxes.push({ x: bx / dw * sw, y: by / dh * sh, w: (bx1 - bx) / dw * sw, h: (by1 - by) / dh * sh });
    }
    return { boxes, mask, dw, dh, sx: dw / sw, sy: dh / sh };
  }

  // 同一行的框合并成一行（从上到下、从左到右）
  function groupLines(boxes) {
    boxes.sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2));
    const lines = [];
    for (const b of boxes) {
      const cy = b.y + b.h / 2;
      const line = lines.find(l => {
        const ov = Math.min(l.y + l.h, b.y + b.h) - Math.max(l.y, b.y);
        return ov > 0.5 * Math.min(l.h, b.h) && Math.abs(cy - (l.y + l.h / 2)) < 0.5 * Math.max(l.h, b.h);
      });
      if (line) line.boxes.push(b), Object.assign(line, unionBox(line.boxes));
      else lines.push({ boxes: [b], ...unionBox([b]) });
    }
    // 一行里相隔太远的框分成几段，分别识别
    const segs = [];
    for (const l of lines) {
      l.boxes.sort((a, b) => a.x - b.x);
      let cur = [l.boxes[0]];
      const parts = [cur];
      for (let i = 1; i < l.boxes.length; i++) {
        const prev = unionBox(cur), b = l.boxes[i];
        if (b.x - (prev.x + prev.w) > 2.5 * Math.max(prev.h, b.h)) { cur = [b]; parts.push(cur); }
        else cur.push(b);
      }
      segs.push({ y: l.y, parts: parts.map(unionBox) });
    }
    return segs;
  }
  function unionBox(list) {
    const x = Math.min(...list.map(b => b.x)), y = Math.min(...list.map(b => b.y));
    const x1 = Math.max(...list.map(b => b.x + b.w)), y1 = Math.max(...list.map(b => b.y + b.h));
    return { x, y, w: x1 - x, h: y1 - y };
  }

  // ---------------- 文字识别（CTC） ----------------
  async function recognize(engine, src, b) {
    const w = Math.max(REC_H / 2, Math.min(REC_H * 60, Math.round(REC_H * b.w / b.h)));
    const c = recognize.canvas || (recognize.canvas = document.createElement('canvas'));
    c.width = w; c.height = REC_H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, b.x, b.y, b.w, b.h, 0, 0, w, REC_H);
    const px = ctx.getImageData(0, 0, w, REC_H).data;
    const n = w * REC_H;
    const input = new Float32Array(3 * n);
    for (let j = 0, i = 0; j < n; j++, i += 4) {
      input[j] = px[i + 2] / 127.5 - 1;
      input[j + n] = px[i + 1] / 127.5 - 1;
      input[j + 2 * n] = px[i] / 127.5 - 1;
    }
    const res = await engine.rec.run({ [engine.rec.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, REC_H, w]) });
    const t = res[engine.rec.outputNames[0]];
    const [, T, C] = t.dims;
    if (!engine.chars) {
      // 0 号是 CTC 空白。这个字典文件第一行就是占位（与模型输出一一对应），不足的补空格
      engine.chars = engine.lines.slice(0, C);
      engine.chars[0] = '';
      while (engine.chars.length < C) engine.chars.push(' ');
      console.log('[ppocr] classes', C, 'dict lines', engine.lines.length);
    }
    const data = t.data;
    let text = '', sum = 0, cnt = 0, prev = -1;
    for (let k = 0; k < T; k++) {
      let best = 0, bp = -1;
      const off = k * C;
      for (let j = 0; j < C; j++) if (data[off + j] > bp) { bp = data[off + j]; best = j; }
      if (best !== 0 && best !== prev) { text += engine.chars[best] || ''; sum += bp; cnt++; }
      prev = best;
    }
    return { text: text.trim(), score: cnt ? sum / cnt : 0 };
  }

  window.PPOCR = { getEngine, detect, groupLines, unionBox, recognize, MODEL_MB: 21 };
})();
