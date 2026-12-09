/**
 * 视频处理 → 视频裁剪
 * 两种裁剪可单独用，也可一起用：
 *   1. 按时间截取片段（开始 / 结束时间）
 *   2. 框选画面区域（去掉黑边、改比例等）
 * 用 Mediabunny（vendor/mediabunny，基于浏览器自带的 WebCodecs 硬件编解码）在本地处理，视频不会上传。
 * 不需要 SharedArrayBuffer，可以直接在 GitHub Pages 上运行。
 */
(function () {
  const LIB_URL = new URL('vendor/mediabunny/mediabunny.min.mjs?v=1', document.baseURI).href;
  let libPromise = null;
  const loadLib = () => {
    if (!libPromise) {
      libPromise = import(LIB_URL).catch(err => {
        libPromise = null;
        throw new Error('处理组件加载失败，请检查网络后重试（' + err.message + '）');
      });
    }
    return libPromise;
  };

  const RATIOS = [
    { label: '自由', value: 0 },
    { label: '原比例', value: 'orig' },
    { label: '16:9', value: 16 / 9 },
    { label: '9:16', value: 9 / 16 },
    { label: '1:1', value: 1 },
    { label: '4:3', value: 4 / 3 },
    { label: '3:4', value: 3 / 4 }
  ];
  const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const MIN = 16; // 最小画面（像素）

  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

  // 秒 → 00:01:02.35 / 01:02.35
  function fmtTime(t) {
    if (!isFinite(t)) t = 0;
    t = Math.max(0, t);
    const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60);
    const s = (t % 60).toFixed(2).padStart(5, '0');
    const mm = String(m).padStart(2, '0');
    return h ? `${h}:${mm}:${s}` : `${mm}:${s}`;
  }
  // 支持 "83.5"、"1:23.5"、"1:02:03"
  function parseTime(str) {
    const parts = String(str).trim().replace(/：/g, ':').split(':');
    if (!parts.length || parts.length > 3 || parts.some(p => p === '' || isNaN(+p))) return NaN;
    return parts.reduce((acc, p) => acc * 60 + +p, 0);
  }
  function fmtSize(bytes) {
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool vcrop">
        <label class="crop-drop" id="vcDrop">
          <input type="file" accept="video/*,.mkv,.mov" id="vcFile" hidden>
          <div class="crop-drop-icon">🎬</div>
          <div><strong>点击选择视频</strong>，或把视频拖到这里</div>
          <div class="crop-hint">支持 MP4、MOV、WebM、MKV 等 · 视频只在你的浏览器里处理，不会上传</div>
        </label>
        <div class="vc-unsupported" id="vcUnsupported" hidden>
          当前浏览器不支持本地视频处理。请使用新版 <strong>Chrome</strong> 或 <strong>Edge</strong> 浏览器打开本页。
        </div>

        <div class="crop-work" id="vcWork" hidden>
          <div class="vc-section">
            <div class="vc-section-title">① 截取时间段 <span class="crop-hint">不改就是保留整段</span></div>
            <div class="vc-timeline" id="vcTimeline">
              <div class="vc-track"></div>
              <div class="vc-range" id="vcRange"></div>
              <div class="vc-playhead" id="vcPlayhead"></div>
              <span class="vc-knob" id="vcKnobStart" data-k="start" title="拖动设置开始时间"></span>
              <span class="vc-knob" id="vcKnobEnd" data-k="end" title="拖动设置结束时间"></span>
            </div>
            <div class="crop-toolbar">
              <button type="button" class="crop-btn" id="vcPlay">▶ 播放</button>
              <span class="vc-now" id="vcNow">00:00.00</span>
              <label class="vc-time">开始 <input type="text" id="vcStart" inputmode="decimal"></label>
              <button type="button" class="crop-btn" id="vcSetStart">设为当前位置</button>
              <label class="vc-time">结束 <input type="text" id="vcEnd" inputmode="decimal"></label>
              <button type="button" class="crop-btn" id="vcSetEnd">设为当前位置</button>
              <button type="button" class="crop-btn" id="vcPlaySel">▶ 播放选段</button>
              <button type="button" class="crop-btn" id="vcResetTime">整段</button>
              <span class="crop-hint vc-dur" id="vcSelDur"></span>
            </div>
          </div>

          <div class="vc-section">
            <div class="vc-section-title">② 框选画面区域 <span class="crop-hint">选框是整个画面时就不裁画面</span></div>
            <div class="crop-toolbar">
              <span class="crop-label">比例</span>
              <div class="crop-ratios" id="vcRatios">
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
              <button type="button" class="crop-btn" id="vcResetRect">不裁画面</button>
              <button type="button" class="crop-btn" id="vcChange">换一个视频</button>
            </div>
          </div>

          <div class="crop-compare">
            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>原视频</strong>
                <span class="crop-pane-meta" id="vcOrigInfo"></span>
              </div>
              <div class="crop-pane-body">
                <div class="crop-stage vc-stage" id="vcStage">
                  <video id="vcVideo" playsinline preload="auto"></video>
                  <div class="crop-mask"><div class="crop-hole" id="vcHole"></div></div>
                  <div class="crop-box" id="vcBox">
                    ${HANDLES.map(h => `<span class="crop-handle h-${h}" data-h="${h}"></span>`).join('')}
                  </div>
                </div>
              </div>
              <div class="crop-hint">在画面上拖动可框选区域；拖动选框可移动；拖动边角可调整大小。</div>
            </section>

            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong id="vcResultTitle">裁剪效果预览</strong>
                <span class="crop-pane-meta" id="vcInfo"></span>
              </div>
              <div class="crop-pane-body vc-result-body">
                <canvas id="vcPreview"></canvas>
                <video id="vcResult" controls playsinline hidden></video>
              </div>
              <div class="vc-options">
                <label>保存格式
                  <select id="vcFormat">
                    <option value="mp4">MP4（通用，推荐）</option>
                    <option value="webm">WebM</option>
                  </select>
                </label>
                <label class="vc-check" id="vcFastWrap">
                  <input type="checkbox" id="vcFast"> 快速模式
                  <span class="crop-hint">（只截时间时可用：不重新编码、画质无损、速度快，但开始位置会对齐到最近的关键帧，可能提前一点）</span>
                </label>
              </div>
              <div class="vc-progress" id="vcProgress" hidden>
                <div class="vc-bar"><div id="vcBar"></div></div>
                <span id="vcPct">0%</span>
              </div>
              <div class="vc-msg" id="vcMsg"></div>
              <div class="crop-actions">
                <button type="button" class="crop-btn primary" id="vcRun">开始处理</button>
                <button type="button" class="crop-btn" id="vcCancel" hidden>取消</button>
                <button type="button" class="crop-btn primary" id="vcDownload" hidden>下载结果</button>
              </div>
            </section>
          </div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('vcDrop'), fileInput = $('vcFile'), work = $('vcWork');
    const video = $('vcVideo'), stage = $('vcStage'), box = $('vcBox');
    const preview = $('vcPreview'), resultVideo = $('vcResult');
    const fields = container.querySelectorAll('.crop-fields input');
    const startInput = $('vcStart'), endInput = $('vcEnd');
    const timeline = $('vcTimeline');
    const runBtn = $('vcRun'), cancelBtn = $('vcCancel'), dlBtn = $('vcDownload');
    const msg = $('vcMsg');

    if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
      $('vcUnsupported').hidden = false;
    }

    let file = null, fileName = 'video', srcUrl = null;
    let W = 0, H = 0, D = 0;          // 画面尺寸、时长
    let rect = null, ratio = 0, drag = null;
    let tStart = 0, tEnd = 0;
    let playSel = false;
    let running = null;               // 正在执行的 Conversion
    let result = null;                // { blob, url, ext }

    // ---------- 载入视频 ----------
    function loadFile(f) {
      if (!f) return;
      if (!(f.type.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv|avi|ts|mts)$/i.test(f.name || ''))) {
        alert('请选择视频文件');
        return;
      }
      if (running) return;
      file = f;
      fileName = (f.name || 'video').replace(/\.[^.]+$/, '') || 'video';
      if (srcUrl) URL.revokeObjectURL(srcUrl);
      srcUrl = URL.createObjectURL(f);
      clearResult();
      video.onloadedmetadata = () => {
        W = video.videoWidth; H = video.videoHeight; D = video.duration;
        if (!W || !H) { alert('读不到视频画面，可能是纯音频文件'); return; }
        drop.hidden = true; work.hidden = false;
        $('vcFormat').value = /webm/i.test(f.type) || /\.webm$/i.test(f.name) ? 'webm' : 'mp4';
        $('vcOrigInfo').textContent = `${W} × ${H} · ${fmtTime(D)} · ${fmtSize(f.size)}`;
        tStart = 0; tEnd = D;
        msg.textContent = '';
        resetRect();
        updateTime();
        video.currentTime = Math.min(0.01, D);
      };
      video.onerror = () => alert('浏览器无法播放这个视频（可能是编码格式不支持，例如部分 HEVC/H.265 视频），请换一个视频或换用新版 Chrome / Edge 试试');
      video.src = srcUrl;
    }

    fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
    ['dragenter', 'dragover'].forEach(ev => container.addEventListener(ev, e => {
      e.preventDefault(); drop.classList.add('over');
    }));
    ['dragleave', 'drop'].forEach(ev => container.addEventListener(ev, e => {
      e.preventDefault(); drop.classList.remove('over');
    }));
    container.addEventListener('drop', e => loadFile(e.dataTransfer.files[0]));
    $('vcChange').addEventListener('click', () => { if (running) return; fileInput.value = ''; fileInput.click(); });

    // ---------- 播放 ----------
    const playBtn = $('vcPlay');
    playBtn.addEventListener('click', () => {
      playSel = false;
      if (video.paused) video.play(); else video.pause();
    });
    $('vcPlaySel').addEventListener('click', () => {
      playSel = true;
      video.currentTime = tStart;
      video.play();
    });
    video.addEventListener('play', () => { playBtn.textContent = '⏸ 暂停'; tick(); });
    video.addEventListener('pause', () => { playBtn.textContent = '▶ 播放'; });
    video.addEventListener('seeked', drawFrame);
    video.addEventListener('timeupdate', () => { if (video.paused) drawFrame(); });

    function tick() {
      if (!container.isConnected) { video.pause(); return; }
      if (playSel && video.currentTime >= tEnd) {
        video.pause(); playSel = false;
        video.currentTime = tEnd;
      }
      drawFrame();
      if (!video.paused) requestAnimationFrame(tick);
    }

    // ---------- 时间轴 ----------
    function setStart(t) {
      tStart = clamp(t, 0, Math.max(0, tEnd - 0.1));
      updateTime();
    }
    function setEnd(t) {
      tEnd = clamp(t, Math.min(D, tStart + 0.1), D);
      updateTime();
    }
    function updateTime() {
      const pct = t => (D ? t / D * 100 : 0) + '%';
      $('vcRange').style.left = pct(tStart);
      $('vcRange').style.width = (D ? (tEnd - tStart) / D * 100 : 0) + '%';
      $('vcKnobStart').style.left = pct(tStart);
      $('vcKnobEnd').style.left = pct(tEnd);
      if (document.activeElement !== startInput) startInput.value = fmtTime(tStart);
      if (document.activeElement !== endInput) endInput.value = fmtTime(tEnd);
      $('vcSelDur').textContent = `选段时长 ${fmtTime(tEnd - tStart)}`;
      settingsChanged();
    }
    function drawPlayhead() {
      $('vcPlayhead').style.left = (D ? video.currentTime / D * 100 : 0) + '%';
      $('vcNow').textContent = fmtTime(video.currentTime);
    }

    startInput.addEventListener('change', () => {
      const t = parseTime(startInput.value);
      if (!isNaN(t)) { setStart(t); video.currentTime = tStart; }
      startInput.value = fmtTime(tStart);
    });
    endInput.addEventListener('change', () => {
      const t = parseTime(endInput.value);
      if (!isNaN(t)) { setEnd(t); video.currentTime = tEnd; }
      endInput.value = fmtTime(tEnd);
    });
    $('vcSetStart').addEventListener('click', () => setStart(video.currentTime));
    $('vcSetEnd').addEventListener('click', () => setEnd(video.currentTime));
    $('vcResetTime').addEventListener('click', () => { tStart = 0; tEnd = D; updateTime(); });

    let tDrag = null;
    const timeAt = e => {
      const b = timeline.getBoundingClientRect();
      return clamp((e.clientX - b.left) / b.width, 0, 1) * D;
    };
    timeline.addEventListener('pointerdown', e => {
      if (!D || e.button > 0) return;
      e.preventDefault();
      const k = e.target.dataset.k;
      tDrag = k || 'seek';
      timeline.setPointerCapture(e.pointerId);
      if (!k) { video.currentTime = timeAt(e); playSel = false; }
    });
    timeline.addEventListener('pointermove', e => {
      if (!tDrag) return;
      const t = timeAt(e);
      if (tDrag === 'start') { setStart(t); video.currentTime = tStart; }
      else if (tDrag === 'end') { setEnd(t); video.currentTime = tEnd; }
      else video.currentTime = t;
    });
    const endTDrag = () => { tDrag = null; };
    timeline.addEventListener('pointerup', endTDrag);
    timeline.addEventListener('pointercancel', endTDrag);

    // ---------- 画面选区 ----------
    const currentRatio = () => ratio === 'orig' ? W / H : ratio;

    $('vcRatios').addEventListener('click', e => {
      const btn = e.target.closest('button');
      if (!btn) return;
      container.querySelectorAll('#vcRatios button').forEach(b => b.classList.toggle('active', b === btn));
      ratio = RATIOS[+btn.dataset.i].value;
      if (W) fitRect();
    });
    $('vcResetRect').addEventListener('click', () => {
      ratio = 0;
      container.querySelectorAll('#vcRatios button').forEach(b => b.classList.toggle('active', b.dataset.i === '0'));
      resetRect();
    });

    function resetRect() { rect = { x: 0, y: 0, w: W, h: H }; update(); }
    // 按比例生成居中的最大选区
    function fitRect() {
      const r = currentRatio();
      let w = W, h = H;
      if (r) { if (W / H > r) { w = H * r; } else { h = W / r; } }
      rect = { x: (W - w) / 2, y: (H - h) / 2, w, h };
      update();
    }

    function cornerRect(ax, ay, px, py, r) {
      const sx = px >= ax ? 1 : -1, sy = py >= ay ? 1 : -1;
      const maxW = sx > 0 ? W - ax : ax, maxH = sy > 0 ? H - ay : ay;
      let w = Math.min(Math.abs(px - ax), maxW);
      let h = Math.min(Math.abs(py - ay), maxH);
      if (r) {
        w = Math.min(Math.max(w, h * r), maxW, maxH * r);
        h = w / r;
      }
      w = Math.max(w, Math.min(MIN, maxW)); h = Math.max(h, Math.min(MIN, maxH));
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

    function toVideo(e) {
      const b = video.getBoundingClientRect();
      return {
        x: clamp((e.clientX - b.left) * W / b.width, 0, W),
        y: clamp((e.clientY - b.top) * H / b.height, 0, H)
      };
    }

    stage.addEventListener('pointerdown', e => {
      if (!W || e.button > 0) return;
      e.preventDefault();
      const p = toVideo(e);
      const h = e.target.dataset.h;
      const full = isFull();
      const mode = h ? 'resize' : (e.target === box && !full ? 'move' : 'new');
      drag = { mode, h, start: p, r0: { ...rect } };
      stage.setPointerCapture(e.pointerId);
    });
    stage.addEventListener('pointermove', e => {
      if (!drag) return;
      const p = toVideo(e);
      const r = currentRatio();
      const { mode, r0, start } = drag;
      if (mode === 'move') {
        rect = { ...r0, x: clamp(r0.x + p.x - start.x, 0, W - r0.w), y: clamp(r0.y + p.y - start.y, 0, H - r0.h) };
      } else if (mode === 'resize') {
        rect = resize(r0, drag.h, p, r);
      } else {
        if (!drag.moved && Math.abs(p.x - start.x) < 3 && Math.abs(p.y - start.y) < 3) return;
        drag.moved = true;
        rect = cornerRect(start.x, start.y, p.x, p.y, r);
      }
      update();
    });
    const endDrag = () => { drag = null; };
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);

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

    // 编码器要求宽高为偶数
    function cropRect() {
      const even = v => Math.floor(v / 2) * 2;
      const x = even(rect.x), y = even(rect.y);
      return {
        x, y,
        w: Math.max(2, even(Math.min(Math.round(rect.w), W - x))),
        h: Math.max(2, even(Math.min(Math.round(rect.h), H - y)))
      };
    }
    function isFull() { return rect.x < 1 && rect.y < 1 && rect.w > W - 1 && rect.h > H - 1; }
    function isWholeTime() { return tStart < 0.01 && tEnd > D - 0.01; }

    function update() {
      [box, $('vcHole')].forEach(el => {
        el.style.left = (rect.x / W * 100) + '%';
        el.style.top = (rect.y / H * 100) + '%';
        el.style.width = (rect.w / W * 100) + '%';
        el.style.height = (rect.h / H * 100) + '%';
      });
      const c = cropRect();
      const shown = isFull() ? { x: 0, y: 0, w: W, h: H } : c;
      fields.forEach(f => { if (document.activeElement !== f) f.value = shown[f.dataset.k]; });
      settingsChanged();
      drawFrame();
    }

    // ---------- 右侧：效果预览 ----------
    function drawFrame() {
      drawPlayhead();
      if (!W || !rect || video.readyState < 2) return;
      const c = isFull() ? { x: 0, y: 0, w: W, h: H } : cropRect();
      const s = Math.min(1, 960 / Math.max(c.w, c.h));
      const pw = Math.max(1, Math.round(c.w * s)), ph = Math.max(1, Math.round(c.h * s));
      if (preview.width !== pw) preview.width = pw;
      if (preview.height !== ph) preview.height = ph;
      preview.getContext('2d').drawImage(video, c.x, c.y, c.w, c.h, 0, 0, pw, ph);
    }

    // 设置变了：结果作废，回到预览
    function settingsChanged() {
      if (!rect) return;
      if (result) clearResult();
      const c = isFull() ? null : cropRect();
      const dur = tEnd - tStart;
      $('vcInfo').textContent = `${c ? c.w + ' × ' + c.h : W + ' × ' + H} · ${fmtTime(dur)}`;
      const fast = $('vcFast');
      fast.disabled = !!c;
      $('vcFastWrap').classList.toggle('disabled', !!c);
      if (c) fast.checked = false;
      runBtn.disabled = !!running;
    }

    function clearResult() {
      if (result) URL.revokeObjectURL(result.url);
      result = null;
      resultVideo.pause();
      resultVideo.removeAttribute('src');
      resultVideo.load();
      resultVideo.hidden = true;
      preview.hidden = false;
      dlBtn.hidden = true;
      $('vcResultTitle').textContent = '裁剪效果预览';
      if (!running) msg.textContent = '';
    }

    // ---------- 处理 ----------
    function setProgress(p) {
      $('vcBar').style.width = (p * 100).toFixed(1) + '%';
      $('vcPct').textContent = Math.floor(p * 100) + '%';
    }

    const REASONS = {
      undecodable_source_codec: '浏览器不能解码这种编码',
      unknown_source_codec: '无法识别的编码',
      no_encodable_target_codec: '浏览器没有可用的编码器',
      cannot_copy: '无法直接复制'
    };

    async function run() {
      if (!file || running) return;
      if (typeof VideoEncoder === 'undefined') {
        msg.textContent = '当前浏览器不支持本地视频处理，请使用新版 Chrome 或 Edge。';
        return;
      }
      const crop = isFull() ? null : cropRect();
      const trim = !isWholeTime();
      if (!crop && !trim) {
        msg.textContent = '还没有设置要裁剪的内容：请先调整时间段或框选画面。';
        return;
      }
      video.pause();
      clearResult();
      runBtn.disabled = true;
      cancelBtn.hidden = false;
      $('vcProgress').hidden = false;
      setProgress(0);
      msg.textContent = '正在加载处理组件…';
      const started = performance.now();
      let conv = null;
      try {
        const MB = await loadLib();
        const ext = $('vcFormat').value;
        const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
        const format = ext === 'webm' ? new MB.WebMOutputFormat() : new MB.Mp4OutputFormat({ fastStart: 'in-memory' });
        const output = new MB.Output({ format, target: new MB.BufferTarget() });
        const fast = $('vcFast').checked && !crop;
        const videoOpts = {}; // 需要重新编码时默认就是高画质（不能写 quality，否则会强制重新编码）
        if (crop) videoOpts.crop = { left: crop.x, top: crop.y, width: crop.w, height: crop.h };
        conv = await MB.Conversion.init({
          input, output,
          video: videoOpts,
          trim: trim ? { start: tStart, end: tEnd } : undefined,
          // 精确模式：开头不是关键帧就重新编码画面；快速模式：直接复制，开头对齐到关键帧
          copy: fast ? {} : { boundaryTolerance: 0.05, shiftTolerance: 0.05 },
          showWarnings: false
        });
        const lostVideo = conv.discardedTracks.find(d => d.track.type === 'video');
        const hasVideo = conv.utilizedTracks.some(t => t.type === 'video');
        if (!conv.isValid || !hasVideo) {
          const why = lostVideo ? (REASONS[lostVideo.reason] || lostVideo.reason) : '没有可处理的画面';
          throw new Error(`这个视频无法处理（${why}）。可以试试换成另一种保存格式，或用新版 Chrome / Edge。`);
        }
        const lostAudio = conv.discardedTracks.filter(d => d.track.type === 'audio' && d.reason !== 'discarded_by_user');
        running = conv;
        msg.textContent = crop || !fast ? '正在处理（需要重新编码画面，视频越长越久）…' : '正在处理…';
        conv.onProgress = p => setProgress(p);
        await conv.execute();
        const blob = new Blob([output.target.buffer], { type: format.mimeType });
        result = { blob, url: URL.createObjectURL(blob), ext };
        resultVideo.src = result.url;
        resultVideo.hidden = false;
        preview.hidden = true;
        dlBtn.hidden = false;
        $('vcResultTitle').textContent = '裁剪结果';
        setProgress(1);
        const secs = ((performance.now() - started) / 1000).toFixed(1);
        msg.textContent = `完成，用时 ${secs} 秒，文件大小 ${fmtSize(blob.size)}。可以在上面播放检查，再点「下载结果」。` +
          (lostAudio.length ? ' 注意：原视频的声音无法转换，结果没有声音（可以换一种保存格式再试）。' : '');
      } catch (err) {
        if (err && err.name === 'ConversionCanceledError') msg.textContent = '已取消。';
        else {
          console.error(err);
          msg.textContent = '处理失败：' + (err && err.message || err);
        }
        $('vcProgress').hidden = true;
      } finally {
        running = null;
        runBtn.disabled = false;
        cancelBtn.hidden = true;
      }
    }

    runBtn.addEventListener('click', run);
    cancelBtn.addEventListener('click', () => { if (running) running.cancel(); });
    $('vcFormat').addEventListener('change', settingsChanged);
    $('vcFast').addEventListener('change', settingsChanged);
    dlBtn.addEventListener('click', () => {
      if (!result) return;
      const a = document.createElement('a');
      a.href = result.url;
      a.download = `${fileName}_cut.${result.ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    });

    // 离开页面时停止播放 / 处理
    const obs = new MutationObserver(() => {
      if (!container.isConnected) {
        obs.disconnect();
        video.pause();
        if (running) running.cancel();
      }
    });
    obs.observe(document.getElementById('content') || document.body, { childList: true });
  }

  const mod = MODULES.find(m => m.id === 'video');
  if (mod) {
    mod.tools.push({
      id: 'video-crop',
      name: '视频裁剪',
      desc: '截取视频中的一段，或框选画面区域裁掉多余部分，两者可单独或一起使用',
      render
    });
  }
})();
