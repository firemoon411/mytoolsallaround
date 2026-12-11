/**
 * 视频处理 → 视频去除边框
 * 自动检测视频四周的黑边 / 纯色边框（在整段视频里均匀抽取多帧分析，类似 ffmpeg 的 cropdetect），
 * 可手动微调上下左右要去掉的像素，再导出去掉边框后的视频。
 * 用 Mediabunny（vendor/mediabunny，基于浏览器自带的 WebCodecs）在本地处理，视频不会上传。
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

  const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const SIDES = [['t', '上'], ['b', '下'], ['l', '左'], ['r', '右']];
  const MIN = 16; // 去掉边框后画面至少保留的像素

  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

  function fmtTime(t) {
    if (!isFinite(t)) t = 0;
    t = Math.max(0, t);
    const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60);
    const s = (t % 60).toFixed(2).padStart(5, '0');
    const mm = String(m).padStart(2, '0');
    return h ? `${h}:${mm}:${s}` : `${mm}:${s}`;
  }
  function fmtSize(bytes) {
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  /**
   * 分析一帧画面，返回四边边框宽度（分析图的像素）；整帧几乎是同一种颜色（黑场、淡入淡出）返回 null。
   * 背景色取四个角里互相最接近的那个颜色；容忍视频压缩产生的杂色，以及黑边里的小台标、小水印。
   */
  function analyzeFrame(d, w, h, tol) {
    const t = tol * 2.55;
    const px = (x, y) => { const i = (y * w + x) * 4; return [d[i], d[i + 1], d[i + 2]]; };
    const near = (a, b) => Math.abs(a[0] - b[0]) <= t && Math.abs(a[1] - b[1]) <= t && Math.abs(a[2] - b[2]) <= t;
    const corners = [px(1, 1), px(w - 2, 1), px(1, h - 2), px(w - 2, h - 2)];
    let bg = corners[0], best = -1;
    corners.forEach(c => {
      const n = corners.filter(o => near(c, o)).length;
      if (n > best) { best = n; bg = c; }
    });
    const isBg = i => Math.abs(d[i] - bg[0]) <= t && Math.abs(d[i + 1] - bg[1]) <= t && Math.abs(d[i + 2] - bg[2]) <= t;
    // 一行/一列里与背景色不同的像素占比：≤1.5% 算边框；1.5%～12% 算“稀疏”（可能是边框里的台标、水印）；更多就是画面
    const rowLevel = y => {
      const lo = Math.max(1, w * 0.015), hi = w * 0.12;
      let n = 0;
      for (let x = 0, i = y * w * 4; x < w; x++, i += 4) if (!isBg(i) && ++n > hi) return 2;
      return n > lo ? 1 : 0;
    };
    const colLevel = (x, y0, y1) => {
      const len = y1 - y0 + 1, lo = Math.max(1, len * 0.015), hi = len * 0.12;
      let n = 0;
      for (let y = y0; y <= y1; y++) if (!isBg((y * w + x) * 4) && ++n > hi) return 2;
      return n > lo ? 1 : 0;
    };
    // 从边缘往里扫：稀疏的行可以跨过去，只要后面又是边框；碰到真正的画面就停，返回最后一行边框之后的位置
    const scan = (from, to, step, level) => {
      let last = from - step;
      for (let k = from; k !== to + step; k += step) {
        const lv = level(k);
        if (lv === 2) break;
        if (lv === 0) last = k;
      }
      return last;
    };
    const lastTop = scan(0, h - 1, 1, rowLevel);
    if (lastTop >= h - 1) return null;
    const top = lastTop + 1;
    const bottom = scan(h - 1, top, -1, rowLevel) - 1;
    if (bottom < top) return null;
    const left = scan(0, w - 1, 1, x => colLevel(x, top, bottom)) + 1;
    const right = scan(w - 1, left, -1, x => colLevel(x, top, bottom)) - 1;
    if (right < left) return null;
    // 内容太小（多半是黑场里的一点字幕或噪点），这帧不可靠
    if ((bottom - top + 1) < h * 0.15 || (right - left + 1) < w * 0.15) return null;
    return { t: top, b: h - 1 - bottom, l: left, r: w - 1 - right };
  }

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool vcrop vborder">
        <label class="crop-drop" id="vbDrop">
          <input type="file" accept="video/*,.mkv,.mov" id="vbFile" hidden>
          <div class="crop-drop-icon">🎬</div>
          <div><strong>点击选择视频</strong>，或把视频拖到这里</div>
          <div class="crop-hint">自动找出视频四周的黑边 / 纯色边框并去掉 · 视频只在你的浏览器里处理，不会上传</div>
        </label>
        <div class="vc-unsupported" id="vbUnsupported" hidden>
          当前浏览器不支持本地视频处理。请使用新版 <strong>Chrome</strong> 或 <strong>Edge</strong> 浏览器打开本页。
        </div>

        <div class="crop-work" id="vbWork" hidden>
          <div class="vc-section">
            <div class="vc-section-title">① 自动检测边框 <span class="crop-hint">从整段视频里均匀抽取多帧画面来分析</span></div>
            <div class="crop-toolbar">
              <button type="button" class="crop-btn primary" id="vbDetect">✨ 重新检测</button>
              <label class="crop-tol">灵敏度
                <input type="range" id="vbTol" min="2" max="40" value="10">
                <span id="vbTolVal">10</span>
              </label>
              <label class="crop-tol">抽取帧数
                <select id="vbSamples">
                  <option value="12">12 帧（快）</option>
                  <option value="24" selected>24 帧</option>
                  <option value="48">48 帧（更准）</option>
                </select>
              </label>
              <button type="button" class="crop-btn" id="vbChange">换一个视频</button>
            </div>
            <div class="vb-detect-msg" id="vbDetectMsg"></div>
          </div>

          <div class="vc-section">
            <div class="vc-section-title">② 手动微调 <span class="crop-hint">填写每一边要去掉多少像素，也可以直接在左边画面上拖动边框</span></div>
            <div class="crop-toolbar">
              <div class="vb-sides">
                ${SIDES.map(([k, n]) => `
                  <label class="vb-side">${n}
                    <button type="button" class="vb-step" data-k="${k}" data-d="-2" title="少去掉 2 像素">−</button>
                    <input type="number" min="0" step="2" data-k="${k}">
                    <button type="button" class="vb-step" data-k="${k}" data-d="2" title="多去掉 2 像素">＋</button>
                  </label>`).join('')}
              </div>
            </div>
            <div class="crop-toolbar">
              <label class="vc-check"><input type="checkbox" id="vbSymV"> 上下一样多</label>
              <label class="vc-check"><input type="checkbox" id="vbSymH"> 左右一样多</label>
              <button type="button" class="crop-btn" id="vbRestore">恢复检测结果</button>
              <button type="button" class="crop-btn" id="vbZero">全部归零</button>
            </div>
          </div>

          <div class="crop-compare">
            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>原视频</strong>
                <span class="crop-pane-meta" id="vbOrigInfo"></span>
              </div>
              <div class="crop-pane-body">
                <div class="crop-stage vc-stage" id="vbStage">
                  <video id="vbVideo" playsinline preload="auto"></video>
                  <div class="crop-mask"><div class="crop-hole" id="vbHole"></div></div>
                  <div class="crop-box vb-box" id="vbBox">
                    ${HANDLES.map(h => `<span class="crop-handle h-${h}" data-h="${h}"></span>`).join('')}
                  </div>
                </div>
              </div>
              <div class="vb-player">
                <button type="button" class="crop-btn" id="vbPlay">▶ 播放</button>
                <input type="range" id="vbSeek" min="0" max="1000" value="0">
                <span class="vc-now" id="vbNow">00:00.00</span>
              </div>
              <div class="crop-hint">暗色部分就是会被去掉的边框。拖动白框的边或角可以微调。</div>
            </section>

            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong id="vbResultTitle">去边框效果预览</strong>
                <span class="crop-pane-meta" id="vbInfo"></span>
              </div>
              <div class="crop-pane-body vc-result-body">
                <canvas id="vbPreview"></canvas>
                <video id="vbResult" controls playsinline hidden></video>
              </div>
              <div class="vc-options">
                <label>保存格式
                  <select id="vbFormat">
                    <option value="mp4">MP4（通用，推荐）</option>
                    <option value="webm">WebM</option>
                  </select>
                </label>
              </div>
              <div class="vc-progress" id="vbProgress" hidden>
                <div class="vc-bar"><div id="vbBar"></div></div>
                <span id="vbPct">0%</span>
              </div>
              <div class="vc-msg" id="vbMsg"></div>
              <div class="crop-actions">
                <button type="button" class="crop-btn primary" id="vbRun">开始处理</button>
                <button type="button" class="crop-btn" id="vbCancel" hidden>取消</button>
                <button type="button" class="crop-btn primary" id="vbDownload" hidden>下载结果</button>
              </div>
            </section>
          </div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('vbDrop'), fileInput = $('vbFile'), work = $('vbWork');
    const video = $('vbVideo'), stage = $('vbStage'), box = $('vbBox');
    const preview = $('vbPreview'), resultVideo = $('vbResult');
    const sideInputs = container.querySelectorAll('.vb-side input');
    const runBtn = $('vbRun'), cancelBtn = $('vbCancel'), dlBtn = $('vbDownload'), detectBtn = $('vbDetect');
    const msg = $('vbMsg'), detectMsg = $('vbDetectMsg');
    const tolInput = $('vbTol'), seek = $('vbSeek');

    if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
      $('vbUnsupported').hidden = false;
    }

    let file = null, fileName = 'video', srcUrl = null;
    let W = 0, H = 0, D = 0;
    let bd = { t: 0, b: 0, l: 0, r: 0 };   // 每一边要去掉的像素
    let detected = null;                     // 自动检测结果
    let detecting = 0;                       // 检测任务编号（换视频 / 重新检测时让旧任务作废）
    let drag = null;
    let running = null;
    let result = null;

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
      detecting++;
      video.onloadedmetadata = () => {
        W = video.videoWidth; H = video.videoHeight; D = video.duration;
        if (!W || !H) { alert('读不到视频画面，可能是纯音频文件'); return; }
        drop.hidden = true; work.hidden = false;
        $('vbFormat').value = /webm/i.test(f.type) || /\.webm$/i.test(f.name) ? 'webm' : 'mp4';
        $('vbOrigInfo').textContent = `${W} × ${H} · ${fmtTime(D)} · ${fmtSize(f.size)}`;
        msg.textContent = '';
        detected = null;
        bd = { t: 0, b: 0, l: 0, r: 0 };
        update();
        video.currentTime = Math.min(D * 0.3, 5);
        detect();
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
    $('vbChange').addEventListener('click', () => { if (running) return; fileInput.value = ''; fileInput.click(); });

    // ---------- 自动检测 ----------
    tolInput.addEventListener('input', () => { $('vbTolVal').textContent = tolInput.value; });
    tolInput.addEventListener('change', () => { if (W) detect(); });
    $('vbSamples').addEventListener('change', () => { if (W) detect(); });
    detectBtn.addEventListener('click', () => { if (W) detect(); });

    function seekTo(v, t) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(new Error('读取画面超时')); }, 8000);
        const done = () => { cleanup(); resolve(); };
        const fail = () => { cleanup(); reject(new Error('读取画面失败')); };
        const cleanup = () => { clearTimeout(timer); v.removeEventListener('seeked', done); v.removeEventListener('error', fail); };
        v.addEventListener('seeked', done);
        v.addEventListener('error', fail);
        v.currentTime = t;
      });
    }

    async function detect() {
      const job = ++detecting;
      const n = +$('vbSamples').value, tol = +tolInput.value;
      detectBtn.disabled = true;
      detectMsg.textContent = '正在检测边框…';
      // 用一个单独的隐藏播放器抽帧，不打扰左边正在看的画面
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto';
      v.src = srcUrl;
      try {
        await new Promise((resolve, reject) => {
          v.onloadeddata = resolve;
          v.onerror = () => reject(new Error('无法读取视频画面'));
        });
        // 大于 1920 的视频缩小一半分析，够准也更快
        const s = Math.min(1, 1920 / Math.max(W, H));
        const w = Math.max(8, Math.round(W * s)), h = Math.max(8, Math.round(H * s));
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        let res = null, used = 0;
        for (let i = 0; i < n; i++) {
          if (job !== detecting || !container.isConnected) return;
          // 避开片头片尾（常有黑场、字幕卡），在 3%～97% 之间均匀取
          await seekTo(v, D * (0.03 + 0.94 * (i + 0.5) / n));
          ctx.drawImage(v, 0, 0, w, h);
          const r = analyzeFrame(ctx.getImageData(0, 0, w, h).data, w, h, tol);
          detectMsg.textContent = `正在检测边框… ${i + 1} / ${n}`;
          if (!r) continue;
          used++;
          // 取所有帧里最小的边框：只要有一帧在这里有画面，就不能裁掉
          res = res ? { t: Math.min(res.t, r.t), b: Math.min(res.b, r.b), l: Math.min(res.l, r.l), r: Math.min(res.r, r.r) } : r;
        }
        if (job !== detecting) return;
        if (!res) {
          detected = { t: 0, b: 0, l: 0, r: 0 };
          detectMsg.textContent = '抽取的画面几乎都是纯色，没法判断边框，请手动填写要去掉的像素。';
        } else {
          // 换算回原视频像素，再取偶数（编码器要求），宁可少去一点也不切到画面
          const even = x => Math.floor(x / 2) * 2;
          const toOrig = x => (x > 0 ? even(Math.max(0, Math.floor(x / s))) : 0);
          detected = { t: toOrig(res.t), b: toOrig(res.b), l: toOrig(res.l), r: toOrig(res.r) };
          const { t, b, l, r } = detected;
          if (!t && !b && !l && !r) {
            detectMsg.textContent = `分析了 ${used} 帧，没有发现边框。如果明明有边框，可以调高灵敏度再试，或在下面手动填写。`;
          } else {
            detectMsg.innerHTML = `分析了 ${used} 帧，检测到边框：<strong>上 ${t}、下 ${b}、左 ${l}、右 ${r}</strong> 像素` +
              `，去掉后画面为 <strong>${W - l - r} × ${H - t - b}</strong>。不满意可以调灵敏度，或在下面手动微调。`;
          }
        }
        bd = { ...detected };
        update();
      } catch (err) {
        if (job === detecting) detectMsg.textContent = '检测失败：' + err.message + '。可以在下面手动填写要去掉的像素。';
      } finally {
        if (job === detecting) detectBtn.disabled = false;
        v.removeAttribute('src');
        v.load();
      }
    }

    // ---------- 手动微调 ----------
    const symV = $('vbSymV'), symH = $('vbSymH');
    // 设置某一边，并保证剩下的画面不小于 MIN
    function setSide(k, val) {
      val = Math.max(0, Math.round(val) || 0);
      const mirror = { t: 'b', b: 't', l: 'r', r: 'l' }[k];
      const sym = (k === 't' || k === 'b') ? symV.checked : symH.checked;
      const full = (k === 't' || k === 'b') ? H : W;
      if (sym) {
        val = Math.min(val, Math.floor((full - MIN) / 2));
        bd[k] = val; bd[mirror] = val;
      } else {
        bd[k] = Math.min(val, full - MIN - bd[mirror]);
      }
    }
    sideInputs.forEach(input => input.addEventListener('change', () => {
      setSide(input.dataset.k, +input.value);
      update();
    }));
    container.querySelectorAll('.vb-step').forEach(btn => btn.addEventListener('click', () => {
      if (!W) return;
      setSide(btn.dataset.k, bd[btn.dataset.k] + +btn.dataset.d);
      update();
    }));
    symV.addEventListener('change', () => { if (symV.checked) { setSide('t', Math.max(bd.t, bd.b)); update(); } });
    symH.addEventListener('change', () => { if (symH.checked) { setSide('l', Math.max(bd.l, bd.r)); update(); } });
    $('vbRestore').addEventListener('click', () => { if (detected) { bd = { ...detected }; update(); } });
    $('vbZero').addEventListener('click', () => { bd = { t: 0, b: 0, l: 0, r: 0 }; update(); });

    // 在画面上拖动边框
    function toVideo(e) {
      const b = video.getBoundingClientRect();
      return {
        x: clamp((e.clientX - b.left) * W / b.width, 0, W),
        y: clamp((e.clientY - b.top) * H / b.height, 0, H)
      };
    }
    stage.addEventListener('pointerdown', e => {
      const h = e.target.dataset.h;
      if (!W || e.button > 0 || !h) return;
      e.preventDefault();
      drag = { h };
      stage.setPointerCapture(e.pointerId);
    });
    stage.addEventListener('pointermove', e => {
      if (!drag) return;
      const p = toVideo(e), h = drag.h;
      if (h.includes('n')) setSide('t', p.y);
      if (h.includes('s')) setSide('b', H - p.y);
      if (h.includes('w')) setSide('l', p.x);
      if (h.includes('e')) setSide('r', W - p.x);
      update();
    });
    const endDrag = () => { drag = null; };
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);

    // 实际裁剪区域（编码器要求宽高为偶数；起点向内取偶数，避免留下边框）
    function cropRect() {
      const x = Math.ceil(bd.l / 2) * 2, y = Math.ceil(bd.t / 2) * 2;
      const w = Math.floor((W - bd.r - x) / 2) * 2, h = Math.floor((H - bd.b - y) / 2) * 2;
      return { x, y, w: Math.max(2, w), h: Math.max(2, h) };
    }
    const isNone = () => !bd.t && !bd.b && !bd.l && !bd.r;

    function update() {
      const r = { x: bd.l, y: bd.t, w: W - bd.l - bd.r, h: H - bd.t - bd.b };
      [box, $('vbHole')].forEach(el => {
        el.style.left = (r.x / W * 100) + '%';
        el.style.top = (r.y / H * 100) + '%';
        el.style.width = (r.w / W * 100) + '%';
        el.style.height = (r.h / H * 100) + '%';
      });
      sideInputs.forEach(f => { if (document.activeElement !== f) f.value = bd[f.dataset.k]; });
      settingsChanged();
      drawFrame();
    }

    // ---------- 播放 ----------
    const playBtn = $('vbPlay');
    playBtn.addEventListener('click', () => { if (video.paused) video.play(); else video.pause(); });
    video.addEventListener('play', () => { playBtn.textContent = '⏸ 暂停'; tick(); });
    video.addEventListener('pause', () => { playBtn.textContent = '▶ 播放'; });
    video.addEventListener('seeked', drawFrame);
    video.addEventListener('loadeddata', drawFrame);
    video.addEventListener('timeupdate', () => { if (video.paused) drawFrame(); });
    seek.addEventListener('input', () => { if (D) video.currentTime = seek.value / 1000 * D; });
    function tick() {
      if (!container.isConnected) { video.pause(); return; }
      drawFrame();
      if (!video.paused) requestAnimationFrame(tick);
    }

    function drawFrame() {
      if (D) {
        if (document.activeElement !== seek) seek.value = Math.round(video.currentTime / D * 1000);
        $('vbNow').textContent = fmtTime(video.currentTime);
      }
      if (!W || video.readyState < 2) return;
      const c = isNone() ? { x: 0, y: 0, w: W, h: H } : cropRect();
      const s = Math.min(1, 960 / Math.max(c.w, c.h));
      const pw = Math.max(1, Math.round(c.w * s)), ph = Math.max(1, Math.round(c.h * s));
      if (preview.width !== pw) preview.width = pw;
      if (preview.height !== ph) preview.height = ph;
      preview.getContext('2d').drawImage(video, c.x, c.y, c.w, c.h, 0, 0, pw, ph);
    }

    function settingsChanged() {
      if (!W) return;
      if (result) clearResult();
      const c = isNone() ? { w: W, h: H } : cropRect();
      $('vbInfo').textContent = `${c.w} × ${c.h} · ${fmtTime(D)}`;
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
      $('vbResultTitle').textContent = '去边框效果预览';
      if (!running) msg.textContent = '';
    }

    // ---------- 导出 ----------
    function setProgress(p) {
      $('vbBar').style.width = (p * 100).toFixed(1) + '%';
      $('vbPct').textContent = Math.floor(p * 100) + '%';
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
      if (isNone()) {
        msg.textContent = '四边都是 0，没有要去掉的边框。请先自动检测，或手动填写要去掉的像素。';
        return;
      }
      const crop = cropRect();
      video.pause();
      clearResult();
      runBtn.disabled = true;
      cancelBtn.hidden = false;
      $('vbProgress').hidden = false;
      setProgress(0);
      msg.textContent = '正在加载处理组件…';
      const started = performance.now();
      try {
        const MB = await loadLib();
        const ext = $('vbFormat').value;
        const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
        const format = ext === 'webm' ? new MB.WebMOutputFormat() : new MB.Mp4OutputFormat({ fastStart: 'in-memory' });
        const output = new MB.Output({ format, target: new MB.BufferTarget() });
        // 不要写 quality：写了会强制重新编码声音；画面因为要裁剪本来就会重新编码（默认高画质）
        const conv = await MB.Conversion.init({
          input, output,
          video: { crop: { left: crop.x, top: crop.y, width: crop.w, height: crop.h } },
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
        msg.textContent = '正在处理（需要重新编码画面，视频越长越久）…';
        conv.onProgress = p => setProgress(p);
        await conv.execute();
        const blob = new Blob([output.target.buffer], { type: format.mimeType });
        result = { blob, url: URL.createObjectURL(blob), ext };
        resultVideo.src = result.url;
        resultVideo.hidden = false;
        preview.hidden = true;
        dlBtn.hidden = false;
        $('vbResultTitle').textContent = '去边框结果';
        setProgress(1);
        const secs = ((performance.now() - started) / 1000).toFixed(1);
        msg.textContent = `完成，用时 ${secs} 秒，画面 ${crop.w} × ${crop.h}，文件大小 ${fmtSize(blob.size)}。可以在上面播放检查，再点「下载结果」。` +
          (lostAudio.length ? ' 注意：原视频的声音无法转换，结果没有声音（可以换一种保存格式再试）。' : '');
      } catch (err) {
        if (err && err.name === 'ConversionCanceledError') msg.textContent = '已取消。';
        else {
          console.error(err);
          msg.textContent = '处理失败：' + (err && err.message || err);
        }
        $('vbProgress').hidden = true;
      } finally {
        running = null;
        runBtn.disabled = false;
        cancelBtn.hidden = true;
      }
    }

    runBtn.addEventListener('click', run);
    cancelBtn.addEventListener('click', () => { if (running) running.cancel(); });
    $('vbFormat').addEventListener('change', settingsChanged);
    dlBtn.addEventListener('click', () => {
      if (!result) return;
      const a = document.createElement('a');
      a.href = result.url;
      a.download = `${fileName}_noborder.${result.ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    });

    const obs = new MutationObserver(() => {
      if (!container.isConnected) {
        obs.disconnect();
        detecting++;
        video.pause();
        if (running) running.cancel();
      }
    });
    obs.observe(document.getElementById('content') || document.body, { childList: true });
  }

  const mod = MODULES.find(m => m.id === 'video');
  if (mod) {
    mod.tools.push({
      id: 'video-border',
      name: '视频去除边框',
      desc: '自动检测视频四周的黑边、纯色边框并去掉，可手动微调',
      render
    });
  }
})();
