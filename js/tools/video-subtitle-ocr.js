/**
 * 视频处理 → 提取硬字幕
 * 视频里“烧”在画面上的字幕（没有单独的字幕文件）→ 用文字识别（OCR）提取成 SRT / TXT。
 * 流程：框选字幕区域 → 每隔一小段时间取一帧 → 识别文字 → 相同的文字合并成一条带时间的字幕 → 可编辑后导出。
 * 文字识别用 PaddleOCR 的 PP-OCRv5 mobile 模型（中英日、繁体都支持），由 onnxruntime-web 在浏览器里运行；
 * 视频解码用 Mediabunny（WebCodecs）。模型和运行库都放在本站 vendor/，视频不会上传。
 */
(function () {
  const MB_URL = new URL('vendor/mediabunny/mediabunny.min.mjs?v=1', document.baseURI).href;
  // 文字检测/识别引擎在 js/tools/ppocr-engine.js（和「图片文字识别」共用）
  const { getEngine, detect, groupLines, recognize } = window.PPOCR;
  const INTERVALS = [
    { label: '0.2 秒（最准，最慢）', value: 0.2 },
    { label: '0.5 秒（推荐）', value: 0.5 },
    { label: '1 秒（快）', value: 1 }
  ];
  const MIN = 8;              // 选框最小像素
  const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

  // ---------------- 时间格式 ----------------
  function fmtTime(t) {
    if (!isFinite(t)) t = 0;
    t = Math.max(0, t);
    const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60);
    const s = (t % 60).toFixed(2).padStart(5, '0');
    const mm = String(m).padStart(2, '0');
    return h ? `${h}:${mm}:${s}` : `${mm}:${s}`;
  }
  function parseTime(str) {
    const parts = String(str).trim().replace(/：/g, ':').replace(/,/g, '.').split(':');
    if (!parts.length || parts.length > 3 || parts.some(p => p === '' || isNaN(+p))) return NaN;
    return parts.reduce((acc, p) => acc * 60 + +p, 0);
  }
  function srtTime(t) {
    const ms = Math.max(0, Math.round(t * 1000));
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
  }

  // ---------------- 加载运行库和模型 ----------------
  let mbPromise = null;
  const loadMediabunny = () => {
    if (!mbPromise) {
      mbPromise = import(MB_URL).catch(err => {
        mbPromise = null;
        throw new Error('视频组件加载失败，请检查网络后重试（' + err.message + '）');
      });
    }
    return mbPromise;
  };


  // 这一帧的文字是否和上一次识别时一样：
  //  · 上次认出的文字框里，笔画位置几乎完全重合（笔画不受背景影响）
  //  · 并且没有冒出新的、和字幕差不多大的文字框
  function sameText(det, prev) {
    const { mask, dw, sx, sy } = det;
    let inter = 0, uni = 0;
    for (const b of prev.textBoxes) {
      const x0 = Math.max(0, Math.floor(b.x * sx)), x1 = Math.min(dw, Math.ceil((b.x + b.w) * sx));
      const y0 = Math.max(0, Math.floor(b.y * sy)), y1 = Math.min(det.dh, Math.ceil((b.y + b.h) * sy));
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const p = y * dw + x;
        inter += mask[p] & prev.mask[p]; uni += mask[p] | prev.mask[p];
      }
    }
    if (uni && inter / uni < 0.8) return false;
    // 位置一样也可能换了字（同样长度的两句），再比较文字框里的像素：笔画处变化很大说明换字了
    let big = 0, n = 0;
    const W = det.gw;
    for (const b of prev.textBoxes) {
      const x0 = Math.max(0, Math.floor(b.x)), x1 = Math.min(W, Math.ceil(b.x + b.w));
      const y0 = Math.max(0, Math.floor(b.y)), y1 = Math.min(det.gh, Math.ceil(b.y + b.h));
      for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
        const p = y * W + x;
        if (Math.abs(det.gray[p] - prev.gray[p]) > 100) big++;
        n++;
      }
    }
    if (n && big / n > 0.06) return false;
    const minH = prev.textH ? prev.textH * 0.5 : 0;
    const overlaps = (a, b) => {
      const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      return w > 0 && h > 0 && w * h > 0.3 * a.w * a.h;
    };
    return !det.boxes.some(b => b.h >= minH && !prev.boxes.some(p => overlaps(b, p)));
  }

  // 识别检测到的文字框 → { text（多行用 \n 连接）, score, textBoxes, textH }
  async function readBoxes(engine, canvas, boxes) {
    const segs = groupLines(boxes.slice());
    // 字幕各行大小相近：明显比最高那行矮很多的小框（画面杂物）不识别
    const maxH = Math.max(0, ...segs.flatMap(s => s.parts.map(p => p.h)));
    const lines = [], textBoxes = [];
    let sum = 0, cnt = 0, textH = 0;
    for (const seg of segs) {
      const parts = [];
      for (const p of seg.parts) {
        if (p.h < maxH * 0.4) continue;
        const r = await recognize(engine, canvas, p);
        // 只有一个字、把握又不大的，多半是杂物
        if (!r.text || r.score < 0.6 || (norm(r.text).length <= 1 && r.score < 0.9)) continue;
        parts.push(r.text); textBoxes.push(p); textH = Math.max(textH, p.h);
        sum += r.score; cnt++;
      }
      if (parts.length) lines.push(parts.join(' '));
    }
    return { text: lines.join('\n'), score: cnt ? sum / cnt : 0, textBoxes, textH };
  }

  // ---------------- 合并成字幕条 ----------------
  const norm = s => s.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  function similarity(a, b) {
    a = norm(a); b = norm(b);
    if (!a && !b) return 1;
    if (!a || !b) return 0;
    const m = a.length, n = b.length;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      prev = cur;
    }
    return 1 - prev[n] / Math.max(m, n);
  }

  // samples: [{t, text, score}]（按时间排序）→ cues: [{start, end, text}]
  function buildCues(samples, step, tMin, tMax) {
    const groups = [];
    let g = null;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      if (!norm(s.text)) {
        // 中间只缺一帧（闪烁、淡入淡出）时不打断
        const next = samples[i + 1];
        if (g && next && norm(next.text) && similarity(next.text, g.best) >= 0.7) continue;
        g = null;
        continue;
      }
      if (g && similarity(s.text, g.best) >= 0.7) {
        g.items.push(s);
        g.last = s.t;
        g.best = pickBest(g.items);
      } else {
        g = { first: s.t, last: s.t, items: [s], best: s.text };
        groups.push(g);
      }
    }
    return groups.map(g => ({
      start: clamp(g.first - step / 2, tMin, tMax),
      end: clamp(g.last + step / 2, tMin, tMax),
      text: pickBest(g.items)
    })).filter(c => c.end > c.start);
  }
  // 出现次数最多的写法；一样多就取把握最大的
  function pickBest(items) {
    const m = new Map();
    for (const it of items) {
      const e = m.get(it.text) || { n: 0, score: 0 };
      e.n++; e.score = Math.max(e.score, it.score);
      m.set(it.text, e);
    }
    let best = null, be = null;
    for (const [text, e] of m) {
      if (!be || e.n > be.n || (e.n === be.n && e.score > be.score)) { best = text; be = e; }
    }
    return best;
  }

  // ---------------- 界面 ----------------
  function render(container) {
    container.innerHTML = `
      <div class="crop-tool vsub">
        <label class="crop-drop" id="vsDrop">
          <input type="file" accept="video/*,.mkv,.mov" id="vsFile" hidden>
          <div class="crop-drop-icon">💬</div>
          <div><strong>点击选择视频</strong>，或把视频拖到这里</div>
          <div class="crop-hint">适用于字幕直接显示在画面上、没有单独字幕文件的视频 · 视频只在你的浏览器里处理，不会上传</div>
        </label>
        <div class="vc-unsupported" id="vsUnsupported" hidden>
          当前浏览器不支持本地视频处理。请使用新版 <strong>Chrome</strong> 或 <strong>Edge</strong> 浏览器打开本页。
        </div>

        <div class="crop-work" id="vsWork" hidden>
          <div class="crop-compare">
            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>① 框出字幕所在区域</strong>
                <span class="crop-pane-meta" id="vsInfo"></span>
              </div>
              <div class="crop-pane-body">
                <div class="crop-stage vc-stage" id="vsStage">
                  <video id="vsVideo" playsinline preload="auto"></video>
                  <div class="crop-mask"><div class="crop-hole" id="vsHole"></div></div>
                  <div class="crop-box" id="vsBox">
                    ${HANDLES.map(h => `<span class="crop-handle h-${h}" data-h="${h}"></span>`).join('')}
                  </div>
                </div>
              </div>
              <div class="crop-toolbar vs-bar">
                <button type="button" class="crop-btn" id="vsPlay">▶ 播放</button>
                <input type="range" id="vsSeek" min="0" max="1000" value="0" class="vs-seek">
                <span class="vc-now" id="vsNow">00:00.00</span>
              </div>
              <div class="crop-hint">默认框住画面下方。选框只要<strong>刚好包住字幕</strong>就好：框得越准，识别越快、越不容易把画面里的其他文字也认进来。拖到有字幕的位置看一下再调整。</div>
              <div class="crop-toolbar vs-bar">
                <button type="button" class="crop-btn" id="vsPresetBottom">下方字幕</button>
                <button type="button" class="crop-btn" id="vsPresetTop">上方字幕</button>
                <button type="button" class="crop-btn" id="vsPresetAll">整个画面</button>
                <button type="button" class="crop-btn" id="vsChange">换一个视频</button>
              </div>
            </section>

            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>② 识别设置</strong>
              </div>
              <div class="vs-opts">
                <label>识别范围
                  <input type="text" id="vsStart" class="vs-time"> 到 <input type="text" id="vsEnd" class="vs-time">
                  <button type="button" class="crop-btn" id="vsWhole">整段</button>
                </label>
                <label>取帧间隔
                  <select id="vsStep">
                    ${INTERVALS.map(o => `<option value="${o.value}" ${o.value === 0.5 ? 'selected' : ''}>${o.label}</option>`).join('')}
                  </select>
                </label>
                <div class="crop-hint">每隔这么久取一帧画面来识别，字幕的开始/结束时间误差大约是间隔的一半。画面没变化的帧会自动跳过，不会重复识别。</div>
              </div>
              <div class="vs-peek-wrap">
                <div class="crop-label">识别区域预览 <span class="crop-hint" id="vsPeekText"></span></div>
                <canvas id="vsPeek" class="vs-peek"></canvas>
              </div>
              <div class="vc-progress" id="vsProgress" hidden>
                <div class="vc-bar"><div id="vsBar"></div></div>
                <span id="vsPct">0%</span>
              </div>
              <div class="vc-msg" id="vsMsg"></div>
              <div class="crop-actions">
                <button type="button" class="crop-btn primary" id="vsRun">开始识别</button>
                <button type="button" class="crop-btn" id="vsCancel" hidden>停止</button>
              </div>
              <div class="crop-hint vs-note">
                说明：文字识别不是 100% 准确，特殊字体、描边很细、背景很花或字幕很小的时候容易认错，导出前请在下面的列表里检查修改。
                第一次使用需要下载约 21 MB 的识别模型，之后会保存在浏览器里。
              </div>
            </section>
          </div>

          <section class="crop-pane vs-result" id="vsResult" hidden>
            <div class="crop-pane-head">
              <strong>③ 识别结果 <span class="crop-pane-meta" id="vsCount"></span></strong>
              <span class="crop-hint">点时间可跳到那里；文字和时间都可以直接修改</span>
            </div>
            <div class="vs-list" id="vsList"></div>
            <div class="crop-actions">
              <button type="button" class="crop-btn" id="vsAdd">＋ 在当前位置加一条</button>
              <button type="button" class="crop-btn" id="vsCopy">复制全部文字</button>
              <button type="button" class="crop-btn primary" id="vsSrt">导出 SRT 字幕</button>
              <button type="button" class="crop-btn primary" id="vsTxt">导出 TXT 文本</button>
            </div>
          </section>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('vsDrop'), fileInput = $('vsFile'), work = $('vsWork');
    const video = $('vsVideo'), stage = $('vsStage'), box = $('vsBox');
    const peek = $('vsPeek'), seek = $('vsSeek');
    const startInput = $('vsStart'), endInput = $('vsEnd');
    const runBtn = $('vsRun'), cancelBtn = $('vsCancel'), msg = $('vsMsg');
    const list = $('vsList');

    if (typeof VideoDecoder === 'undefined') $('vsUnsupported').hidden = false;

    let file = null, fileName = 'video', srcUrl = null;
    let W = 0, H = 0, D = 0;
    let rect = null, drag = null;
    let tStart = 0, tEnd = 0;
    let running = null;      // { cancel: bool }
    let cues = [];

    // ---------- 载入视频 ----------
    function loadFile(f) {
      if (!f || running) return;
      if (!(f.type.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv|avi|ts|mts)$/i.test(f.name || ''))) {
        alert('请选择视频文件');
        return;
      }
      file = f;
      fileName = (f.name || 'video').replace(/\.[^.]+$/, '') || 'video';
      if (srcUrl) URL.revokeObjectURL(srcUrl);
      srcUrl = URL.createObjectURL(f);
      video.onloadedmetadata = () => {
        W = video.videoWidth; H = video.videoHeight; D = video.duration;
        if (!W || !H) { alert('读不到视频画面，可能是纯音频文件'); return; }
        drop.hidden = true; work.hidden = false;
        $('vsInfo').textContent = `${W} × ${H} · ${fmtTime(D)}`;
        tStart = 0; tEnd = D; showRange();
        msg.textContent = '';
        cues = []; renderList();
        preset('bottom');
        video.currentTime = Math.min(D / 3, D);
      };
      video.onerror = () => alert('浏览器无法播放这个视频（可能是编码格式不支持，例如部分 HEVC/H.265 视频），请换一个视频或换用新版 Chrome / Edge 试试');
      video.src = srcUrl;
    }
    fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
    ['dragenter', 'dragover'].forEach(ev => container.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => container.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
    container.addEventListener('drop', e => loadFile(e.dataTransfer.files[0]));
    $('vsChange').addEventListener('click', () => { if (running) return; fileInput.value = ''; fileInput.click(); });

    // ---------- 播放 ----------
    const playBtn = $('vsPlay');
    playBtn.addEventListener('click', () => { if (video.paused) video.play(); else video.pause(); });
    video.addEventListener('play', () => { playBtn.textContent = '⏸ 暂停'; tick(); });
    video.addEventListener('pause', () => { playBtn.textContent = '▶ 播放'; });
    video.addEventListener('seeked', drawPeek);
    video.addEventListener('timeupdate', () => { if (video.paused) drawPeek(); });
    seek.addEventListener('input', () => { if (D) video.currentTime = seek.value / 1000 * D; });
    function tick() {
      if (!container.isConnected) { video.pause(); return; }
      drawPeek();
      highlightCue();
      if (!video.paused) requestAnimationFrame(tick);
    }

    // ---------- 选框 ----------
    function preset(where) {
      if (where === 'all') rect = { x: 0, y: 0, w: W, h: H };
      else {
        const h = Math.round(H * 0.22);
        rect = { x: Math.round(W * 0.04), y: where === 'top' ? Math.round(H * 0.02) : H - h - Math.round(H * 0.02), w: Math.round(W * 0.92), h };
      }
      updateBox();
    }
    $('vsPresetBottom').addEventListener('click', () => preset('bottom'));
    $('vsPresetTop').addEventListener('click', () => preset('top'));
    $('vsPresetAll').addEventListener('click', () => preset('all'));

    function toVideo(e) {
      const b = video.getBoundingClientRect();
      return { x: clamp((e.clientX - b.left) * W / b.width, 0, W), y: clamp((e.clientY - b.top) * H / b.height, 0, H) };
    }
    function fromCorners(ax, ay, px, py) {
      const x = Math.min(ax, px), y = Math.min(ay, py);
      return { x, y, w: Math.max(MIN, Math.abs(px - ax)), h: Math.max(MIN, Math.abs(py - ay)) };
    }
    stage.addEventListener('pointerdown', e => {
      if (!W || e.button > 0 || running) return;
      e.preventDefault();
      const h = e.target.dataset.h;
      drag = { mode: h ? 'resize' : (e.target === box ? 'move' : 'new'), h, start: toVideo(e), r0: { ...rect } };
      stage.setPointerCapture(e.pointerId);
    });
    stage.addEventListener('pointermove', e => {
      if (!drag) return;
      const p = toVideo(e), { r0, start } = drag;
      if (drag.mode === 'move') {
        rect = { ...r0, x: clamp(r0.x + p.x - start.x, 0, W - r0.w), y: clamp(r0.y + p.y - start.y, 0, H - r0.h) };
      } else if (drag.mode === 'resize') {
        let x0 = r0.x, y0 = r0.y, x1 = r0.x + r0.w, y1 = r0.y + r0.h;
        if (drag.h.includes('w')) x0 = Math.min(p.x, x1 - MIN);
        if (drag.h.includes('e')) x1 = Math.max(p.x, x0 + MIN);
        if (drag.h.includes('n')) y0 = Math.min(p.y, y1 - MIN);
        if (drag.h.includes('s')) y1 = Math.max(p.y, y0 + MIN);
        rect = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      } else {
        if (!drag.moved && Math.abs(p.x - start.x) < 3 && Math.abs(p.y - start.y) < 3) return;
        drag.moved = true;
        rect = fromCorners(start.x, start.y, p.x, p.y);
      }
      rect.x = clamp(rect.x, 0, W - MIN); rect.y = clamp(rect.y, 0, H - MIN);
      rect.w = Math.min(rect.w, W - rect.x); rect.h = Math.min(rect.h, H - rect.y);
      updateBox();
    });
    const endDrag = () => { drag = null; };
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);

    function updateBox() {
      [box, $('vsHole')].forEach(el => {
        el.style.left = (rect.x / W * 100) + '%';
        el.style.top = (rect.y / H * 100) + '%';
        el.style.width = (rect.w / W * 100) + '%';
        el.style.height = (rect.h / H * 100) + '%';
      });
      drawPeek();
    }

    // 区域缩放：字太大或区域太大时缩小，加快速度（字高够大就不影响识别）
    function regionScale(rw, rh) {
      return Math.min(1, 1600 / rw, 1600 / rh);
    }
    function drawPeek() {
      if (!W || !rect) return;
      $('vsNow').textContent = fmtTime(video.currentTime);
      if (document.activeElement !== seek) seek.value = D ? Math.round(video.currentTime / D * 1000) : 0;
      if (video.readyState < 2 || running) return;
      const s = Math.min(1, 640 / rect.w);
      peek.width = Math.max(1, Math.round(rect.w * s));
      peek.height = Math.max(1, Math.round(rect.h * s));
      peek.getContext('2d').drawImage(video, rect.x, rect.y, rect.w, rect.h, 0, 0, peek.width, peek.height);
    }

    // ---------- 识别范围 ----------
    function showRange() {
      startInput.value = fmtTime(tStart);
      endInput.value = fmtTime(tEnd);
    }
    startInput.addEventListener('change', () => {
      const t = parseTime(startInput.value);
      if (!isNaN(t)) tStart = clamp(t, 0, Math.max(0, tEnd - 0.5));
      showRange();
    });
    endInput.addEventListener('change', () => {
      const t = parseTime(endInput.value);
      if (!isNaN(t)) tEnd = clamp(t, Math.min(D, tStart + 0.5), D);
      showRange();
    });
    $('vsWhole').addEventListener('click', () => { tStart = 0; tEnd = D; showRange(); });

    // ---------- 识别 ----------
    function setProgress(p) {
      $('vsBar').style.width = (p * 100).toFixed(1) + '%';
      $('vsPct').textContent = Math.floor(p * 100) + '%';
    }

    // 两帧字幕区域是否基本一样：把小灰度图分成 8×8 的格子，任何一格明显变了就算变了
    // （新字幕出现、换字幕都会让文字所在的格子大变；画面整体轻微变化不会）
    function sameRegion(a, b, gw, gh) {
      if (!a || !b) return false;
      const B = 8;
      for (let by = 0; by < gh; by += B) {
        for (let bx = 0; bx < gw; bx += B) {
          let diff = 0, cnt = 0;
          for (let y = by; y < Math.min(gh, by + B); y++) for (let x = bx; x < Math.min(gw, bx + B); x++) {
            diff += Math.abs(a[y * gw + x] - b[y * gw + x]); cnt++;
          }
          if (diff / cnt > 12) return false;
        }
      }
      return true;
    }

    async function run() {
      if (!file || running) return;
      if (typeof VideoDecoder === 'undefined') {
        msg.textContent = '当前浏览器不支持本地视频处理，请使用新版 Chrome 或 Edge。';
        return;
      }
      video.pause();
      const job = running = { cancel: false };
      runBtn.disabled = true; cancelBtn.hidden = false;
      $('vsProgress').hidden = false; setProgress(0);
      msg.textContent = '正在加载识别模型…';
      const started = performance.now();
      const step = +$('vsStep').value;
      const samples = [];
      let ocrCount = 0;
      let input = null;
      try {
        const [MB, engine] = await Promise.all([
          loadMediabunny(),
          getEngine(p => { msg.textContent = `正在下载识别模型… ${Math.floor(p * 100)}%（只需下载一次）`; })
        ]);
        if (job.cancel) throw new Error('canceled');
        input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
        const track = await input.getPrimaryVideoTrack();
        if (!track) throw new Error('这个文件里没有视频画面');
        if (!(await track.canDecode())) throw new Error('浏览器不能解码这个视频的编码格式，请换用新版 Chrome / Edge，或先用「视频裁剪」转成 MP4 再试');
        const t0 = await track.getFirstTimestamp();
        const sink = new MB.CanvasSink(track, { poolSize: 2 });

        const times = [];
        for (let t = tStart; t <= tEnd + 1e-6; t += step) times.push(t);
        // 区域坐标按比例换算到解码出的画面（处理旋转等情况）
        const r = { ...rect };
        let work = null, wctx = null, gray = null, prevGray = null, prevResult = null;
        const GW = 240;
        msg.textContent = '正在识别…';
        let i = 0;
        for await (const wrapped of sink.canvasesAtTimestamps(times.map(t => t + t0))) {
          if (job.cancel) break;
          const t = times[i++];
          if (!wrapped) { samples.push({ t, text: '', score: 0 }); continue; }
          const fr = wrapped.canvas;
          const sx = fr.width / W, sy = fr.height / H;
          const rx = r.x * sx, ry = r.y * sy, rw = r.w * sx, rh = r.h * sy;
          const sc = regionScale(rw, rh);
          if (!work) {
            work = document.createElement('canvas');
            work.width = Math.max(1, Math.round(rw * sc)); work.height = Math.max(1, Math.round(rh * sc));
            wctx = work.getContext('2d', { willReadFrequently: true });
          }
          wctx.drawImage(fr, rx, ry, rw, rh, 0, 0, work.width, work.height);

          // 小灰度图，用来判断画面有没有变
          const gh = Math.max(1, Math.round(GW * work.height / work.width));
          const g = sameRegion.canvas || (sameRegion.canvas = document.createElement('canvas'));
          g.width = GW; g.height = gh;
          const gctx = g.getContext('2d', { willReadFrequently: true });
          gctx.drawImage(work, 0, 0, GW, gh);
          const gd = gctx.getImageData(0, 0, GW, gh).data;
          gray = new Uint8Array(GW * gh);
          for (let k = 0, j = 0; k < gray.length; k++, j += 4) gray[k] = (gd[j] * 3 + gd[j + 1] * 6 + gd[j + 2]) / 10;

          // 1) 画面几乎没变 → 直接沿用；2) 文字形状没变（只是背景在动）→ 沿用文字；3) 否则重新识别
          let res;
          if (prevResult && sameRegion(gray, prevGray, GW, gh)) {
            res = prevResult;
          } else {
            const det = await detect(engine, work);
            const wd = wctx.getImageData(0, 0, work.width, work.height).data;
            det.gray = new Uint8Array(work.width * work.height);
            for (let k = 0, j = 0; k < det.gray.length; k++, j += 4) det.gray[k] = (wd[j] * 3 + wd[j + 1] * 6 + wd[j + 2]) / 10;
            det.gw = work.width; det.gh = work.height;
            if (prevResult && sameText(det, prevResult)) {
              res = prevResult;
            } else {
              res = { ...(await readBoxes(engine, work, det.boxes)), boxes: det.boxes, mask: det.mask, gray: det.gray };
              ocrCount++;
            }
            prevResult = res; prevGray = gray;
          }
          samples.push({ t, text: res.text, score: res.score });

          // 显示进度和当前画面
          if (i % 2 === 0 || i === times.length) {
            peek.width = work.width; peek.height = work.height;
            const pctx = peek.getContext('2d');
            pctx.drawImage(work, 0, 0);
            pctx.strokeStyle = '#22c55e'; pctx.lineWidth = Math.max(2, work.width / 400);
            for (const b of res.textBoxes) pctx.strokeRect(b.x, b.y, b.w, b.h);
            $('vsPeekText').textContent = `${fmtTime(t)}  ${res.text.replace(/\n/g, ' / ') || '（无字幕）'}`;
            setProgress(i / times.length);
            cues = buildCues(samples, step, tStart, tEnd);
            renderList();
            msg.textContent = `正在识别… ${fmtTime(t)} / ${fmtTime(tEnd)}，已找到 ${cues.length} 条字幕`;
            await new Promise(r => setTimeout(r, 0));
          }
        }
        cues = buildCues(samples, step, tStart, tEnd);
        renderList();
        const secs = ((performance.now() - started) / 1000).toFixed(1);
        if (job.cancel) {
          msg.textContent = `已停止。识别到 ${fmtTime(samples.length ? samples[samples.length - 1].t : tStart)} 为止，找到 ${cues.length} 条字幕。`;
        } else {
          setProgress(1);
          msg.textContent = cues.length
            ? `完成，用时 ${secs} 秒，共 ${cues.length} 条字幕（取了 ${samples.length} 帧，实际识别 ${ocrCount} 帧）。请检查下面的结果再导出。`
            : `完成，但没有识别到文字。请确认选框框住了字幕，再试一次。`;
        }
      } catch (err) {
        if (err && err.message === 'canceled') msg.textContent = '已停止。';
        else { console.error(err); msg.textContent = '识别失败：' + (err && err.message || err); }
        $('vsProgress').hidden = true;
      } finally {
        if (input && input.dispose) try { input.dispose(); } catch (e) {}
        running = null;
        runBtn.disabled = false; cancelBtn.hidden = true;
        $('vsPeekText').textContent = '';
        drawPeek();
      }
    }
    runBtn.addEventListener('click', run);
    cancelBtn.addEventListener('click', () => { if (running) running.cancel = true; });

    // ---------- 结果列表 ----------
    const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    function renderList() {
      $('vsResult').hidden = !cues.length && !running;
      $('vsCount').textContent = cues.length ? `共 ${cues.length} 条` : '';
      list.innerHTML = cues.map((c, i) => `
        <div class="vs-row" data-i="${i}">
          <span class="vs-idx">${i + 1}</span>
          <div class="vs-times">
            <input type="text" class="vs-time" data-k="start" value="${fmtTime(c.start)}" title="开始时间">
            <input type="text" class="vs-time" data-k="end" value="${fmtTime(c.end)}" title="结束时间">
          </div>
          <textarea class="vs-text" rows="${Math.max(1, c.text.split('\n').length)}">${esc(c.text)}</textarea>
          <div class="vs-ops">
            <button type="button" class="crop-btn" data-op="go" title="跳到这里播放">▶</button>
            <button type="button" class="crop-btn" data-op="del" title="删除这一条">✕</button>
          </div>
        </div>`).join('');
    }
    list.addEventListener('change', e => {
      const row = e.target.closest('.vs-row');
      if (!row) return;
      const c = cues[+row.dataset.i];
      if (e.target.classList.contains('vs-text')) c.text = e.target.value;
      else if (e.target.dataset.k) {
        const t = parseTime(e.target.value);
        if (!isNaN(t)) c[e.target.dataset.k] = clamp(t, 0, D);
        e.target.value = fmtTime(c[e.target.dataset.k]);
      }
    });
    list.addEventListener('input', e => {
      if (e.target.classList.contains('vs-text')) {
        cues[+e.target.closest('.vs-row').dataset.i].text = e.target.value;
        e.target.rows = Math.max(1, e.target.value.split('\n').length);
      }
    });
    list.addEventListener('click', e => {
      const btn = e.target.closest('button');
      const row = e.target.closest('.vs-row');
      if (!btn || !row || running) return;
      const i = +row.dataset.i;
      if (btn.dataset.op === 'del') { cues.splice(i, 1); renderList(); }
      else if (btn.dataset.op === 'go') { video.currentTime = cues[i].start + 0.01; video.play(); }
    });
    function highlightCue() {
      const t = video.currentTime;
      list.querySelectorAll('.vs-row').forEach(row => {
        const c = cues[+row.dataset.i];
        row.classList.toggle('now', !!c && t >= c.start && t < c.end);
      });
    }
    $('vsAdd').addEventListener('click', () => {
      const t = video.currentTime;
      cues.push({ start: t, end: Math.min(D, t + 2), text: '' });
      cues.sort((a, b) => a.start - b.start);
      renderList();
      const idx = cues.findIndex(c => c.start === t);
      const ta = list.querySelector(`.vs-row[data-i="${idx}"] .vs-text`);
      if (ta) ta.focus();
    });

    const sorted = () => cues.filter(c => c.text.trim()).sort((a, b) => a.start - b.start);
    function download(text, ext) {
      const blob = new Blob(['﻿' + text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `${fileName}_subtitles.${ext}`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    $('vsSrt').addEventListener('click', () => {
      const s = sorted();
      if (!s.length) return;
      download(s.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text.trim()}\n`).join('\n'), 'srt');
    });
    $('vsTxt').addEventListener('click', () => {
      const s = sorted();
      if (!s.length) return;
      download(s.map(c => c.text.trim()).join('\n'), 'txt');
    });
    $('vsCopy').addEventListener('click', async () => {
      const text = sorted().map(c => c.text.trim()).join('\n');
      try { await navigator.clipboard.writeText(text); $('vsCopy').textContent = '已复制 ✓'; }
      catch (e) { $('vsCopy').textContent = '复制失败'; }
      setTimeout(() => { $('vsCopy').textContent = '复制全部文字'; }, 1500);
    });

    // 离开页面时停止
    const obs = new MutationObserver(() => {
      if (!container.isConnected) {
        obs.disconnect();
        video.pause();
        if (running) running.cancel = true;
      }
    });
    obs.observe(document.getElementById('content') || document.body, { childList: true });
  }

  const mod = MODULES.find(m => m.id === 'video');
  if (mod) {
    mod.tools.push({
      id: 'video-subtitle-ocr',
      name: '提取硬字幕',
      desc: '识别画面上已有的字幕文字（没有字幕文件也行），生成带时间的 SRT 字幕或 TXT 文本',
      render
    });
  }
})();
