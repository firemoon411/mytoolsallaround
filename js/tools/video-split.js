/**
 * 视频处理 → 视频拆分
 * 在时间轴上选好拆分点，把一个视频拆成多个视频文件。
 * 拆分点可以：在播放位置添加、在时间轴上拖动、平均分成 N 段、每隔 N 秒一段、或直接输入时间。
 * 用 Mediabunny（vendor/mediabunny，浏览器自带的 WebCodecs）在本地处理，视频不会上传。
 */
(function () {
  const LIB_URL = new URL('vendor/mediabunny/mediabunny.min.mjs?v=1', document.baseURI).href;
  const ZIP_SRC = 'vendor/jszip/jszip.min.js';
  const MIN_SEG = 0.1;   // 每段最短（秒）
  const MAX_SEGS = 200;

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
  let zipPromise = null;
  function loadZip() {
    if (window.JSZip) return Promise.resolve();
    if (!zipPromise) {
      zipPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = ZIP_SRC;
        s.onload = resolve;
        s.onerror = () => { zipPromise = null; reject(new Error('打包组件加载失败，请检查网络后重试')); };
        document.head.appendChild(s);
      });
    }
    return zipPromise;
  }

  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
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
  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  const REASONS = {
    undecodable_source_codec: '浏览器不能解码这种编码',
    unknown_source_codec: '无法识别的编码',
    no_encodable_target_codec: '浏览器没有可用的编码器',
    cannot_copy: '无法直接复制'
  };

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool vsplit">
        <label class="crop-drop" id="vsDrop">
          <input type="file" accept="video/*,.mkv,.mov" id="vsFile" hidden>
          <div class="crop-drop-icon">✂️</div>
          <div><strong>点击选择视频</strong>，或把视频拖到这里</div>
          <div class="crop-hint">支持 MP4、MOV、WebM、MKV 等 · 视频只在你的浏览器里处理，不会上传</div>
        </label>
        <div class="vc-unsupported" id="vsUnsupported" hidden>
          当前浏览器不支持本地视频处理。请使用新版 <strong>Chrome</strong> 或 <strong>Edge</strong> 浏览器打开本页。
        </div>

        <div id="vsWork" hidden>
          <div class="vsp-grid">
            <section class="crop-pane vsp-player">
              <div class="crop-pane-head">
                <strong>原视频</strong>
                <span class="crop-pane-meta" id="vsOrigInfo"></span>
              </div>
              <div class="vsp-video-wrap"><video id="vsVideo" playsinline preload="auto"></video></div>
              <div class="vsp-timeline" id="vsTimeline" title="点击跳转；拖动白色竖条可移动拆分点">
                <div class="vsp-segs" id="vsSegs"></div>
                <div class="vc-playhead vsp-playhead" id="vsPlayhead"></div>
                <div id="vsMarks"></div>
              </div>
              <div class="crop-toolbar">
                <button type="button" class="crop-btn" id="vsPlay">▶ 播放</button>
                <button type="button" class="crop-btn" id="vsBack" title="后退 1 秒">−1s</button>
                <button type="button" class="crop-btn" id="vsFwd" title="前进 1 秒">+1s</button>
                <span class="vc-now" id="vsNow">00:00.00</span>
                <button type="button" class="crop-btn primary" id="vsAdd">✂ 在当前位置拆分</button>
                <button type="button" class="crop-btn" id="vsChange">换一个视频</button>
              </div>
              <div class="crop-toolbar vsp-auto">
                <span class="crop-label">快速设置</span>
                <label class="vc-time">平均分成 <input type="number" id="vsN" min="2" max="${MAX_SEGS}" value="2"> 段</label>
                <button type="button" class="crop-btn" id="vsEven">应用</button>
                <label class="vc-time">每 <input type="text" id="vsEvery" value="60" inputmode="decimal"> 秒一段</label>
                <button type="button" class="crop-btn" id="vsEveryBtn">应用</button>
                <button type="button" class="crop-btn" id="vsClear">清空拆分点</button>
              </div>
              <div class="crop-toolbar vsp-auto">
                <span class="crop-label">输入时间</span>
                <input type="text" class="vsp-points" id="vsPoints" placeholder="拆分时间点，用逗号或空格隔开，例如 1:30, 3:05.5, 300">
                <button type="button" class="crop-btn" id="vsPointsBtn">应用</button>
              </div>
            </section>

            <section class="crop-pane vsp-side">
              <div class="crop-pane-head">
                <strong id="vsSegTitle">拆分结果</strong>
                <span class="crop-pane-meta" id="vsSegInfo"></span>
              </div>
              <div class="vsp-list" id="vsList"></div>
              <div class="vc-options">
                <label>保存格式
                  <select id="vsFormat">
                    <option value="mp4">MP4（通用，推荐）</option>
                    <option value="webm">WebM</option>
                  </select>
                </label>
                <label class="vc-check">
                  <input type="checkbox" id="vsFast"> 快速模式
                  <span class="crop-hint">（不重新编码、画质无损、速度很快，但每段开头会对齐到最近的关键帧，可能提前一点、和上一段有少许重叠）</span>
                </label>
              </div>
              <div class="vc-progress" id="vsProgress" hidden>
                <div class="vc-bar"><div id="vsBar"></div></div>
                <span id="vsPct">0%</span>
              </div>
              <div class="vc-msg" id="vsMsg"></div>
              <div class="crop-actions">
                <button type="button" class="crop-btn primary" id="vsRun">开始拆分</button>
                <button type="button" class="crop-btn" id="vsCancel" hidden>取消</button>
                <button type="button" class="crop-btn primary" id="vsZip" hidden>全部打包下载（ZIP）</button>
              </div>
            </section>
          </div>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('vsDrop'), fileInput = $('vsFile'), work = $('vsWork');
    const video = $('vsVideo'), timeline = $('vsTimeline'), list = $('vsList');
    const runBtn = $('vsRun'), cancelBtn = $('vsCancel'), zipBtn = $('vsZip'), msg = $('vsMsg');

    if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
      $('vsUnsupported').hidden = false;
    }

    let file = null, fileName = 'video', srcUrl = null;
    let D = 0;
    let points = [];          // 拆分点（秒），升序
    let skip = new Set();     // 不导出的段（按开始时间记，拆分点变化后按位置继承）
    let results = [];         // 每段结果 { blob, url, ext } 或 null
    let running = null, cancelled = false;
    let playUntil = null;     // 播放某一段时的结束时间

    // ---------- 载入 ----------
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
        D = video.duration;
        if (!video.videoWidth) { alert('读不到视频画面，可能是纯音频文件'); return; }
        if (!isFinite(D) || D <= 0) { alert('读不到视频时长'); return; }
        drop.hidden = true; work.hidden = false;
        $('vsFormat').value = /webm/i.test(f.type) || /\.webm$/i.test(f.name) ? 'webm' : 'mp4';
        $('vsOrigInfo').textContent = `${video.videoWidth} × ${video.videoHeight} · ${fmtTime(D)} · ${fmtSize(f.size)}`;
        $('vsEvery').value = D > 600 ? 300 : D > 120 ? 60 : Math.max(1, Math.round(D / 4));
        points = []; skip = new Set();
        msg.textContent = '';
        changed();
        video.currentTime = Math.min(0.01, D);
      };
      video.onerror = () => alert('浏览器无法播放这个视频（可能是编码格式不支持，例如部分 HEVC/H.265 视频），请换一个视频或换用新版 Chrome / Edge 试试');
      video.src = srcUrl;
    }
    fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
    ['dragenter', 'dragover'].forEach(ev => container.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => container.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
    container.addEventListener('drop', e => loadFile(e.dataTransfer.files[0]));
    $('vsChange').addEventListener('click', () => { if (running) return; fileInput.value = ''; fileInput.click(); });

    // ---------- 段 ----------
    const segments = () => {
      const b = [0, ...points, D];
      return b.slice(0, -1).map((s, i) => ({ start: s, end: b[i + 1] }));
    };
    const segKey = s => s.start.toFixed(3);

    // 整理拆分点：排序、去掉离开头/结尾/彼此太近的点
    function setPoints(arr) {
      const out = [];
      arr.filter(t => isFinite(t)).sort((a, b) => a - b).forEach(t => {
        if (t < MIN_SEG || t > D - MIN_SEG) return;
        if (out.length && t - out[out.length - 1] < MIN_SEG) return;
        out.push(t);
      });
      if (out.length > MAX_SEGS - 1) out.length = MAX_SEGS - 1;
      points = out;
      changed();
    }

    // ---------- 播放 ----------
    const playBtn = $('vsPlay');
    playBtn.addEventListener('click', () => {
      playUntil = null;
      if (video.paused) video.play(); else video.pause();
    });
    $('vsBack').addEventListener('click', () => { video.currentTime = clamp(video.currentTime - 1, 0, D); });
    $('vsFwd').addEventListener('click', () => { video.currentTime = clamp(video.currentTime + 1, 0, D); });
    video.addEventListener('play', () => { playBtn.textContent = '⏸ 暂停'; tick(); });
    video.addEventListener('pause', () => { playBtn.textContent = '▶ 播放'; drawPlayhead(); });
    video.addEventListener('seeked', drawPlayhead);
    video.addEventListener('timeupdate', drawPlayhead);
    function tick() {
      if (!container.isConnected) { video.pause(); return; }
      if (playUntil != null && video.currentTime >= playUntil) {
        video.pause(); video.currentTime = playUntil; playUntil = null;
      }
      drawPlayhead();
      if (!video.paused) requestAnimationFrame(tick);
    }
    function drawPlayhead() {
      $('vsPlayhead').style.left = (D ? video.currentTime / D * 100 : 0) + '%';
      $('vsNow').textContent = fmtTime(video.currentTime);
      const t = video.currentTime;
      list.querySelectorAll('.vsp-row').forEach((row, i) => {
        const s = segments()[i];
        row.classList.toggle('now', !!s && t >= s.start && (t < s.end || (i === points.length && t >= s.end)));
      });
    }

    $('vsAdd').addEventListener('click', () => {
      const t = video.currentTime;
      if (t < MIN_SEG || t > D - MIN_SEG) { msg.textContent = '太靠近开头或结尾了，请先把播放位置移到中间再拆分。'; return; }
      if (points.some(p => Math.abs(p - t) < MIN_SEG)) { msg.textContent = '这里已经有拆分点了。'; return; }
      msg.textContent = '';
      setPoints([...points, t]);
    });
    $('vsEven').addEventListener('click', () => {
      const n = clamp(Math.round(+$('vsN').value || 2), 2, MAX_SEGS);
      $('vsN').value = n;
      setPoints(Array.from({ length: n - 1 }, (_, i) => D * (i + 1) / n));
    });
    $('vsEveryBtn').addEventListener('click', () => {
      const step = parseTime($('vsEvery').value);
      if (!(step >= MIN_SEG)) { msg.textContent = '请输入正确的秒数。'; return; }
      if (D / step > MAX_SEGS) { msg.textContent = `段数太多了（最多 ${MAX_SEGS} 段），请把间隔调大一些。`; return; }
      const arr = [];
      for (let t = step; t < D - MIN_SEG / 2; t += step) arr.push(t);
      msg.textContent = '';
      setPoints(arr);
    });
    $('vsClear').addEventListener('click', () => setPoints([]));
    $('vsPointsBtn').addEventListener('click', () => {
      const raw = $('vsPoints').value.split(/[,，;；\s]+/).filter(Boolean);
      const arr = raw.map(parseTime);
      const bad = raw.filter((_, i) => isNaN(arr[i]));
      setPoints(arr);
      msg.textContent = bad.length ? `看不懂这些时间，已忽略：${bad.join('、')}` : '';
    });

    // ---------- 时间轴 ----------
    let tDrag = null;
    const timeAt = e => {
      const b = timeline.getBoundingClientRect();
      return clamp((e.clientX - b.left) / b.width, 0, 1) * D;
    };
    timeline.addEventListener('pointerdown', e => {
      if (!D || e.button > 0 || running) return;
      e.preventDefault();
      const mark = e.target.closest('.vsp-mark');
      timeline.setPointerCapture(e.pointerId);
      if (mark) {
        tDrag = { i: +mark.dataset.i };
        video.currentTime = points[tDrag.i];
      } else {
        tDrag = { seek: true };
        playUntil = null;
        video.currentTime = timeAt(e);
      }
    });
    timeline.addEventListener('pointermove', e => {
      if (!tDrag) return;
      const t = timeAt(e);
      if (tDrag.seek) { video.currentTime = t; return; }
      const i = tDrag.i;
      const lo = (i > 0 ? points[i - 1] : 0) + MIN_SEG;
      const hi = (i < points.length - 1 ? points[i + 1] : D) - MIN_SEG;
      points[i] = clamp(t, lo, hi);
      video.currentTime = points[i];
      changed(true);
    });
    const endTDrag = () => { if (tDrag && !tDrag.seek) changed(); tDrag = null; };
    timeline.addEventListener('pointerup', endTDrag);
    timeline.addEventListener('pointercancel', endTDrag);

    // ---------- 刷新界面 ----------
    function clearResults() {
      results.forEach(r => r && URL.revokeObjectURL(r.url));
      results = [];
      zipBtn.hidden = true;
    }

    // light = 拖动中，只更新时间轴和列表里的时间
    function changed(light) {
      if (!running) clearResults();
      const segs = segments();
      const pct = t => (t / D * 100) + '%';
      $('vsSegs').innerHTML = segs.map((s, i) =>
        `<div class="vsp-seg ${i % 2 ? 'alt' : ''} ${skip.has(segKey(s)) ? 'off' : ''}" style="left:${pct(s.start)};width:${pct(s.end - s.start)}"><span>${i + 1}</span></div>`).join('');
      if (!light || $('vsMarks').children.length !== points.length) {
        $('vsMarks').innerHTML = points.map((p, i) => `<span class="vsp-mark" data-i="${i}" style="left:${pct(p)}" title="拖动可移动拆分点"></span>`).join('');
      } else {
        [...$('vsMarks').children].forEach((m, i) => { m.style.left = pct(points[i]); });
      }
      if (!light) {
        if (document.activeElement !== $('vsPoints')) $('vsPoints').value = points.map(p => fmtTime(p)).join(', ');
        renderList(segs);
      } else {
        list.querySelectorAll('.vsp-row').forEach((row, i) => {
          const s = segs[i];
          row.querySelector('.vsp-range').textContent = `${fmtTime(s.start)} – ${fmtTime(s.end)}`;
          row.querySelector('.vsp-len').textContent = fmtTime(s.end - s.start);
        });
      }
      const n = segs.filter(s => !skip.has(segKey(s))).length;
      $('vsSegInfo').textContent = `共 ${segs.length} 段${n < segs.length ? `，导出 ${n} 段` : ''}`;
      drawPlayhead();
    }

    function renderList(segs) {
      if (segs.length === 1) {
        list.innerHTML = `<div class="vsp-empty">还没有拆分点。<br>播放或在时间轴上点到要拆开的位置，点「✂ 在当前位置拆分」；也可以用下面的“快速设置”。</div>`;
        return;
      }
      list.innerHTML = segs.map((s, i) => {
        const r = results[i];
        return `<div class="vsp-row" data-i="${i}">
          <label class="vsp-no"><input type="checkbox" data-a="use" ${skip.has(segKey(s)) ? '' : 'checked'} title="是否导出这一段"><span>第 ${i + 1} 段</span></label>
          <span class="vsp-range">${fmtTime(s.start)} – ${fmtTime(s.end)}</span>
          <span class="vsp-len">${fmtTime(s.end - s.start)}</span>
          <span class="vsp-btns">
            <button type="button" class="crop-btn" data-a="play" title="播放这一段">▶</button>
            ${i < segs.length - 1 ? `<button type="button" class="crop-btn" data-a="merge" title="去掉这一段后面的拆分点，和下一段合并">合并下一段</button>` : ''}
            ${r ? `<button type="button" class="crop-btn primary" data-a="dl">下载 ${fmtSize(r.blob.size)}</button>` : ''}
          </span>
        </div>`;
      }).join('');
    }

    list.addEventListener('click', e => {
      const el = e.target.closest('[data-a]');
      if (!el) return;
      const i = +el.closest('.vsp-row').dataset.i;
      const s = segments()[i];
      const a = el.dataset.a;
      if (a === 'play') {
        playUntil = s.end;
        video.currentTime = s.start;
        video.play();
      } else if (a === 'merge' && !running) {
        points.splice(i, 1);
        changed();
      } else if (a === 'dl' && results[i]) {
        saveBlob(results[i].blob, partName(i, results[i].ext));
      }
    });
    list.addEventListener('change', e => {
      if (e.target.dataset.a !== 'use') return;
      const s = segments()[+e.target.closest('.vsp-row').dataset.i];
      if (e.target.checked) skip.delete(segKey(s)); else skip.add(segKey(s));
      const segs = segments();
      [...$('vsSegs').children].forEach((el, i) => el.classList.toggle('off', skip.has(segKey(segs[i]))));
      const n = segs.filter(x => !skip.has(segKey(x))).length;
      $('vsSegInfo').textContent = `共 ${segs.length} 段${n < segs.length ? `，导出 ${n} 段` : ''}`;
    });

    const partName = (i, ext) => {
      const w = Math.max(2, String(points.length + 1).length);
      return `${fileName}_part${String(i + 1).padStart(w, '0')}.${ext}`;
    };

    // ---------- 处理 ----------
    function setProgress(p) {
      $('vsBar').style.width = (p * 100).toFixed(1) + '%';
      $('vsPct').textContent = Math.floor(p * 100) + '%';
    }

    async function exportSegment(MB, s, ext, fast, onProgress) {
      const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
      const format = ext === 'webm' ? new MB.WebMOutputFormat() : new MB.Mp4OutputFormat({ fastStart: 'in-memory' });
      const output = new MB.Output({ format, target: new MB.BufferTarget() });
      const conv = await MB.Conversion.init({
        input, output,
        video: {},            // 不能写 quality，否则会强制整段重新编码
        trim: { start: s.start, end: s.end },
        // 精确模式：开头不是关键帧时只重新编码必要的部分；快速模式：直接复制，开头对齐到关键帧
        copy: fast ? {} : { boundaryTolerance: 0.05, shiftTolerance: 0.05 },
        showWarnings: false
      });
      const lostVideo = conv.discardedTracks.find(d => d.track.type === 'video');
      if (!conv.isValid || !conv.utilizedTracks.some(t => t.type === 'video')) {
        const why = lostVideo ? (REASONS[lostVideo.reason] || lostVideo.reason) : '没有可处理的画面';
        throw new Error(`这个视频无法处理（${why}）。可以试试换成另一种保存格式，或用新版 Chrome / Edge。`);
      }
      const lostAudio = conv.discardedTracks.some(d => d.track.type === 'audio' && d.reason !== 'discarded_by_user');
      running = conv;
      conv.onProgress = onProgress;
      await conv.execute();
      const blob = new Blob([output.target.buffer], { type: format.mimeType });
      return { blob, url: URL.createObjectURL(blob), ext, lostAudio };
    }

    async function run() {
      if (!file || running) return;
      if (typeof VideoEncoder === 'undefined') {
        msg.textContent = '当前浏览器不支持本地视频处理，请使用新版 Chrome 或 Edge。';
        return;
      }
      const segs = segments();
      if (segs.length < 2) { msg.textContent = '还没有拆分点：请先在时间轴上选好要拆开的位置。'; return; }
      const todo = segs.map((s, i) => i).filter(i => !skip.has(segKey(segs[i])));
      if (!todo.length) { msg.textContent = '没有勾选要导出的段。'; return; }
      video.pause();
      clearResults();
      renderList(segs);
      cancelled = false;
      running = true;
      runBtn.disabled = true;
      cancelBtn.hidden = false;
      $('vsProgress').hidden = false;
      setProgress(0);
      msg.textContent = '正在加载处理组件…';
      const started = performance.now();
      const ext = $('vsFormat').value, fast = $('vsFast').checked;
      let lostAudio = false, done = 0;
      try {
        const MB = await loadLib();
        for (const i of todo) {
          if (cancelled) break;
          msg.textContent = `正在拆分第 ${i + 1} 段（${done + 1} / ${todo.length}）…`;
          const r = await exportSegment(MB, segs[i], ext, fast, p => setProgress((done + p) / todo.length));
          results[i] = r;
          lostAudio = lostAudio || r.lostAudio;
          done++;
          renderList(segs);
        }
        if (cancelled) throw Object.assign(new Error(), { name: 'ConversionCanceledError' });
        setProgress(1);
        const total = todo.reduce((a, i) => a + results[i].blob.size, 0);
        const secs = ((performance.now() - started) / 1000).toFixed(1);
        msg.textContent = `完成，拆成 ${todo.length} 个视频，共 ${fmtSize(total)}，用时 ${secs} 秒。点每段的「下载」单独保存，或点「全部打包下载」。` +
          (lostAudio ? ' 注意：原视频的声音无法转换，结果没有声音（可以换一种保存格式再试）。' : '');
        zipBtn.hidden = false;
      } catch (err) {
        if (err && err.name === 'ConversionCanceledError') {
          msg.textContent = done ? `已取消，已完成的 ${done} 段仍可下载。` : '已取消。';
        } else {
          console.error(err);
          msg.textContent = '处理失败：' + (err && err.message || err);
        }
        if (done) zipBtn.hidden = false;
        $('vsProgress').hidden = true;
      } finally {
        running = null;
        runBtn.disabled = false;
        cancelBtn.hidden = true;
      }
    }

    runBtn.addEventListener('click', run);
    cancelBtn.addEventListener('click', () => {
      cancelled = true;
      if (running && running.cancel) running.cancel();
    });
    $('vsFormat').addEventListener('change', () => { if (!running) { clearResults(); renderList(segments()); } });
    $('vsFast').addEventListener('change', () => { if (!running) { clearResults(); renderList(segments()); } });

    zipBtn.addEventListener('click', async () => {
      const items = results.map((r, i) => r && { r, i }).filter(Boolean);
      if (!items.length) return;
      zipBtn.disabled = true;
      const old = msg.textContent;
      try {
        msg.textContent = '正在打包…';
        await loadZip();
        const zip = new JSZip();
        items.forEach(({ r, i }) => zip.file(partName(i, r.ext), r.blob));
        // 视频本身已压缩，只存储不再压缩
        const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
        saveBlob(blob, `${fileName}_split.zip`);
        msg.textContent = old;
      } catch (err) {
        msg.textContent = '打包失败：' + (err && err.message || err);
      } finally {
        zipBtn.disabled = false;
      }
    });

    // 离开页面时停止播放 / 处理
    const obs = new MutationObserver(() => {
      if (!container.isConnected) {
        obs.disconnect();
        video.pause();
        cancelled = true;
        if (running && running.cancel) running.cancel();
        clearResults();
      }
    });
    obs.observe(document.getElementById('content') || document.body, { childList: true });
  }

  const mod = MODULES.find(m => m.id === 'video');
  if (mod) {
    mod.tools.push({
      id: 'video-split',
      name: '视频拆分',
      desc: '在时间轴上选好拆分点，把一个视频拆成多个视频文件',
      render
    });
  }
})();
