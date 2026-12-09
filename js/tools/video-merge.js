/**
 * 视频处理 → 视频合并
 * 把多个视频按顺序首尾拼接成一个：可添加、拖动排序、删除片段。
 * 各片段分辨率 / 格式 / 帧率 / 声音采样率不同也没关系：画面统一缩放到同一尺寸（可选加黑边、裁满或拉伸），
 * 声音统一转换为 48kHz 双声道，然后重新编码成一个文件。
 * 复用「视频裁剪」的 Mediabunny（vendor/mediabunny，基于浏览器 WebCodecs），全部在本地处理，视频不会上传。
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

  const SR = 48000;      // 输出声音采样率
  const CH = 2;          // 输出声道数
  const AUDIO_CHUNK = 4800; // 每次写入 0.1 秒声音

  const SIZES = [
    { value: 'first', label: '和第 1 个片段一样' },
    { value: 'max', label: '和最大的片段一样' },
    { value: '1920x1080', label: '1920 × 1080（横屏 1080P）' },
    { value: '1280x720', label: '1280 × 720（横屏 720P）' },
    { value: '1080x1920', label: '1080 × 1920（竖屏 1080P）' },
    { value: '720x1280', label: '720 × 1280（竖屏 720P）' },
    { value: '1080x1080', label: '1080 × 1080（方形）' }
  ];
  const FITS = [
    { value: 'contain', label: '完整显示，空白处加黑边（推荐）' },
    { value: 'cover', label: '铺满画面，超出部分裁掉' },
    { value: 'fill', label: '拉伸铺满（可能变形）' }
  ];

  function fmtTime(t) {
    if (!isFinite(t)) t = 0;
    t = Math.max(0, t);
    const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60);
    const s = (t % 60).toFixed(1).padStart(4, '0');
    const mm = String(m).padStart(2, '0');
    return h ? `${h}:${mm}:${s}` : `${mm}:${s}`;
  }
  function fmtSize(bytes) {
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const even = v => Math.max(2, Math.round(v / 2) * 2);
  const isVideoFile = f => f.type.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv|avi|ts|mts)$/i.test(f.name || '');

  /**
   * 把任意采样率 / 声道数的声音流转换成 48kHz 双声道（线性插值），保证片段之间无缝衔接。
   */
  class Resampler {
    constructor(rate) {
      this.step = rate / SR;
      this.buf = [new Float32Array(0), new Float32Array(0)];
      this.pos = 0; // 下一个输出点在 buf 中的位置（小数）
    }
    // 输入各声道数据，返回可输出的 [L, R]
    push(chs) {
      const two = [chs[0], chs[1] || chs[0]];
      const buf = this.buf.map((b, c) => {
        const n = new Float32Array(b.length + two[c].length);
        n.set(b); n.set(two[c], b.length);
        return n;
      });
      const len = buf[0].length;
      if (this.step === 1) {
        this.buf = [new Float32Array(0), new Float32Array(0)];
        return buf;
      }
      const count = Math.max(0, Math.floor((len - 1 - this.pos) / this.step) + 1);
      const out = [new Float32Array(count), new Float32Array(count)];
      let p = this.pos;
      for (let i = 0; i < count; i++, p += this.step) {
        const i0 = Math.floor(p), f = p - i0;
        const i1 = Math.min(i0 + 1, len - 1);
        out[0][i] = buf[0][i0] * (1 - f) + buf[0][i1] * f;
        out[1][i] = buf[1][i0] * (1 - f) + buf[1][i1] * f;
      }
      const keep = Math.floor(p);
      this.pos = p - keep;
      this.buf = buf.map(b => b.slice(Math.min(keep, b.length)));
      return out;
    }
  }

  function render(container) {
    container.innerHTML = `
      <div class="crop-tool vmerge">
        <div class="vc-unsupported" id="vmUnsupported" hidden>
          当前浏览器不支持本地视频处理。请使用新版 <strong>Chrome</strong> 或 <strong>Edge</strong> 浏览器打开本页。
        </div>
        <label class="crop-drop" id="vmDrop">
          <input type="file" accept="video/*,.mkv,.mov" id="vmFile" multiple hidden>
          <div class="crop-drop-icon">🎞️</div>
          <div><strong>点击选择视频（可一次选多个）</strong>，或把视频拖到这里</div>
          <div class="crop-hint">支持 MP4、MOV、WebM、MKV 等 · 视频只在你的浏览器里处理，不会上传</div>
        </label>

        <div class="crop-compare" id="vmWork" hidden>
          <section class="crop-pane">
            <div class="crop-pane-head">
              <strong>片段列表（按从上到下的顺序合并）</strong>
              <span class="crop-pane-meta" id="vmTotal"></span>
            </div>
            <ol class="vm-list" id="vmList"></ol>
            <div class="crop-hint">拖动左侧 ⠿ 可调整顺序（也可以用 ↑ ↓ 按钮）；点缩略图可在右边预览这个片段。</div>
            <div class="crop-actions">
              <button type="button" class="crop-btn" id="vmAdd">＋ 继续添加视频</button>
              <button type="button" class="crop-btn" id="vmClear">全部清空</button>
            </div>
          </section>

          <section class="crop-pane">
            <div class="crop-pane-head">
              <strong id="vmResultTitle">预览</strong>
              <span class="crop-pane-meta" id="vmInfo"></span>
            </div>
            <div class="crop-pane-body vc-result-body vm-result-body">
              <video id="vmPlayer" controls playsinline></video>
            </div>
            <div class="vc-options">
              <label>输出尺寸
                <select id="vmSize">${SIZES.map(s => `<option value="${s.value}">${s.label}</option>`).join('')}</select>
              </label>
              <label>尺寸不同时
                <select id="vmFit">${FITS.map(s => `<option value="${s.value}">${s.label}</option>`).join('')}</select>
              </label>
              <label>保存格式
                <select id="vmFormat">
                  <option value="mp4">MP4（通用，推荐）</option>
                  <option value="webm">WebM</option>
                </select>
              </label>
              <span class="crop-hint" id="vmSizeHint"></span>
            </div>
            <div class="vc-progress" id="vmProgress" hidden>
              <div class="vc-bar"><div id="vmBar"></div></div>
              <span id="vmPct">0%</span>
            </div>
            <div class="vc-msg" id="vmMsg"></div>
            <div class="crop-actions">
              <button type="button" class="crop-btn primary" id="vmRun">开始合并</button>
              <button type="button" class="crop-btn" id="vmCancel" hidden>取消</button>
              <button type="button" class="crop-btn primary" id="vmDownload" hidden>下载结果</button>
            </div>
          </section>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('vmDrop'), fileInput = $('vmFile'), work = $('vmWork'), list = $('vmList');
    const player = $('vmPlayer'), msg = $('vmMsg');
    const runBtn = $('vmRun'), cancelBtn = $('vmCancel'), dlBtn = $('vmDownload');

    const supported = typeof VideoEncoder !== 'undefined' && typeof VideoDecoder !== 'undefined';
    if (!supported) $('vmUnsupported').hidden = false;

    let clips = [];        // { id, file, name, w, h, dur, hasAudio, thumb, url, error }
    let nextId = 1;
    let running = null;    // { cancel() }
    let result = null;     // { blob, url, ext }
    let previewUrl = null;

    // ---------- 添加片段 ----------
    async function readClip(clip) {
      const MB = await loadLib();
      const input = new MB.Input({ source: new MB.BlobSource(clip.file), formats: MB.ALL_FORMATS });
      try {
        const vt = await input.getPrimaryVideoTrack();
        if (!vt) throw new Error('没有画面（可能是纯音频文件）');
        if (!(await vt.canDecode())) throw new Error('浏览器不能解码这种视频编码');
        clip.w = await vt.getDisplayWidth();
        clip.h = await vt.getDisplayHeight();
        const t0 = await vt.getFirstTimestamp();
        clip.dur = Math.max(0, (await vt.computeDuration()) - t0);
        const at = await input.getPrimaryAudioTrack();
        clip.hasAudio = !!(at && await at.canDecode());
        try {
          const sink = new MB.CanvasSink(vt, { width: 160, height: 90, fit: 'contain' });
          const wc = await sink.getCanvas(t0 + Math.min(0.5, clip.dur / 2));
          if (wc) {
            const c = document.createElement('canvas');
            c.width = 160; c.height = 90;
            c.getContext('2d').drawImage(wc.canvas, 0, 0);
            clip.thumb = c.toDataURL('image/jpeg', 0.7);
          }
        } catch (e) { /* 缩略图失败不影响合并 */ }
      } catch (err) {
        clip.error = err && err.message || String(err);
      } finally {
        input.dispose();
        clip.loading = false;
      }
    }

    async function addFiles(files) {
      if (running) return;
      const vids = [...files].filter(isVideoFile);
      if (!vids.length) { if (files.length) alert('请选择视频文件'); return; }
      const added = vids.map(f => ({
        id: nextId++, file: f, name: f.name || 'video', loading: true,
        w: 0, h: 0, dur: 0, hasAudio: false, thumb: null, error: null
      }));
      clips.push(...added);
      drop.hidden = true; work.hidden = false;
      changed();
      for (const c of added) {
        await readClip(c).catch(err => { c.error = err.message; c.loading = false; });
        changed();
      }
      if (!player.src && clips.length) showClip(clips.find(c => !c.error) || clips[0]);
    }

    fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });
    $('vmAdd').addEventListener('click', () => { if (!running) fileInput.click(); });
    $('vmClear').addEventListener('click', () => {
      if (running) return;
      clips = [];
      clearResult();
      showClip(null);
      work.hidden = true; drop.hidden = false;
      changed();
    });

    const isFileDrag = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    ['dragenter', 'dragover'].forEach(ev => container.addEventListener(ev, e => {
      if (!isFileDrag(e)) return;
      e.preventDefault(); drop.classList.add('over');
    }));
    ['dragleave', 'drop'].forEach(ev => container.addEventListener(ev, e => {
      if (!isFileDrag(e)) return;
      e.preventDefault(); drop.classList.remove('over');
    }));
    container.addEventListener('drop', e => { if (isFileDrag(e)) addFiles(e.dataTransfer.files); });

    // ---------- 片段列表 ----------
    function renderList() {
      list.innerHTML = clips.map((c, i) => `
        <li class="vm-item${c.error ? ' bad' : ''}" data-id="${c.id}" draggable="true">
          <span class="vm-grip" title="拖动调整顺序">⠿</span>
          <span class="vm-no">${i + 1}</span>
          <button type="button" class="vm-thumb" data-act="show" title="在右边预览">
            ${c.thumb ? `<img src="${c.thumb}" alt="">` : `<span>${c.loading ? '读取中…' : '🎬'}</span>`}
          </button>
          <div class="vm-meta">
            <div class="vm-name" title="${esc(c.name)}">${esc(c.name)}</div>
            <div class="vm-sub">${c.error ? '⚠ 无法使用：' + esc(c.error)
              : c.loading ? '正在读取…'
              : `${c.w} × ${c.h} · ${fmtTime(c.dur)} · ${fmtSize(c.file.size)}${c.hasAudio ? '' : ' · 无声音'}`}</div>
          </div>
          <div class="vm-btns">
            <button type="button" class="crop-btn" data-act="up" title="上移" ${i === 0 ? 'disabled' : ''}>↑</button>
            <button type="button" class="crop-btn" data-act="down" title="下移" ${i === clips.length - 1 ? 'disabled' : ''}>↓</button>
            <button type="button" class="crop-btn vm-del" data-act="del" title="删除">✕</button>
          </div>
        </li>`).join('');
    }

    list.addEventListener('click', e => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const li = btn.closest('.vm-item');
      const i = clips.findIndex(c => c.id === +li.dataset.id);
      if (i < 0) return;
      const act = btn.dataset.act;
      if (act === 'show') { showClip(clips[i]); return; }
      if (running) return;
      if (act === 'up' && i > 0) [clips[i - 1], clips[i]] = [clips[i], clips[i - 1]];
      else if (act === 'down' && i < clips.length - 1) [clips[i + 1], clips[i]] = [clips[i], clips[i + 1]];
      else if (act === 'del') {
        const [gone] = clips.splice(i, 1);
        if (gone.url && player.src === gone.url) showClip(null);
        if (gone.url) URL.revokeObjectURL(gone.url);
      }
      changed();
      if (!clips.length) { work.hidden = true; drop.hidden = false; }
    });

    // 拖动排序（电脑上用鼠标拖）
    let dragId = null;
    list.addEventListener('dragstart', e => {
      const li = e.target.closest('.vm-item');
      if (!li || running) { e.preventDefault(); return; }
      dragId = +li.dataset.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', 'clip');
      li.classList.add('dragging');
    });
    list.addEventListener('dragover', e => {
      if (dragId == null) return;
      e.preventDefault();
      const li = e.target.closest('.vm-item');
      const from = list.querySelector('.dragging');
      if (!li || !from || li === from) return;
      const b = li.getBoundingClientRect();
      const after = e.clientY > b.top + b.height / 2;
      list.insertBefore(from, after ? li.nextSibling : li);
    });
    list.addEventListener('drop', e => { if (dragId != null) e.preventDefault(); });
    list.addEventListener('dragend', () => {
      if (dragId == null) return;
      dragId = null;
      const order = [...list.children].map(li => +li.dataset.id);
      const before = clips.map(c => c.id).join();
      clips.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      if (clips.map(c => c.id).join() !== before) changed(); else renderList();
    });

    // ---------- 右侧预览 ----------
    // 点缩略图：右边播放这个片段；已有合并结果时，出现「查看合并结果」按钮可切回来
    function showClip(clip) {
      player.pause();
      if (!clip) {
        previewUrl = null;
        player.removeAttribute('src'); player.load();
        $('vmResultTitle').textContent = '预览';
        return;
      }
      if (!clip.url) clip.url = URL.createObjectURL(clip.file);
      previewUrl = clip.url;
      player.src = clip.url;
      $('vmResultTitle').textContent = '预览：' + clip.name;
      markActive();
      if (result && !$('vmShowResult')) {
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'crop-btn'; btn.id = 'vmShowResult';
        btn.textContent = '查看合并结果';
        btn.addEventListener('click', () => showResult());
        dlBtn.before(btn);
      }
    }
    function showResult() {
      if (!result) return;
      player.pause();
      player.src = result.url;
      previewUrl = null;
      $('vmResultTitle').textContent = '合并结果';
      markActive();
      const btn = $('vmShowResult'); if (btn) btn.remove();
    }
    function markActive() {
      list.querySelectorAll('.vm-item').forEach(li => {
        const c = clips.find(x => x.id === +li.dataset.id);
        li.classList.toggle('active', !!(c && previewUrl && c.url === previewUrl));
      });
    }

    function outSize() {
      const ok = clips.filter(c => !c.error && !c.loading && c.w);
      if (!ok.length) return null;
      const v = $('vmSize').value;
      let w, h;
      if (v === 'first') { w = ok[0].w; h = ok[0].h; }
      else if (v === 'max') {
        const big = ok.reduce((a, c) => (c.w * c.h > a.w * a.h ? c : a), ok[0]);
        w = big.w; h = big.h;
      } else [w, h] = v.split('x').map(Number);
      return { w: even(w), h: even(h) };
    }

    function changed() {
      renderList();
      if (result) clearResult();
      const ok = clips.filter(c => !c.error && !c.loading);
      const total = ok.reduce((s, c) => s + c.dur, 0);
      $('vmTotal').textContent = clips.length ? `共 ${clips.length} 个 · 合计 ${fmtTime(total)}` : '';
      const size = outSize();
      $('vmInfo').textContent = size ? `输出 ${size.w} × ${size.h} · ${fmtTime(total)}` : '';
      const sizes = new Set(ok.map(c => c.w + 'x' + c.h));
      $('vmSizeHint').textContent = sizes.size > 1
        ? `这些片段尺寸不一样（${[...sizes].map(s => s.replace('x', '×')).join('、')}），会统一成上面选的输出尺寸。`
        : '';
      runBtn.disabled = !!running || ok.length < 1;
      markActive();
    }
    ['vmSize', 'vmFit', 'vmFormat'].forEach(id => $(id).addEventListener('change', changed));

    function clearResult() {
      if (result) {
        if (player.src === result.url) { player.pause(); player.removeAttribute('src'); player.load(); $('vmResultTitle').textContent = '预览'; }
        URL.revokeObjectURL(result.url);
      }
      result = null;
      const btn = $('vmShowResult'); if (btn) btn.remove();
      dlBtn.hidden = true;
      if (!running) { msg.textContent = ''; $('vmProgress').hidden = true; }
    }

    // ---------- 合并 ----------
    function setProgress(p) {
      p = Math.min(1, Math.max(0, p));
      $('vmBar').style.width = (p * 100).toFixed(1) + '%';
      $('vmPct').textContent = Math.floor(p * 100) + '%';
    }

    class Canceled extends Error {}

    async function run() {
      if (running) return;
      if (!supported) { msg.textContent = '当前浏览器不支持本地视频处理，请使用新版 Chrome 或 Edge。'; return; }
      const items = clips.filter(c => !c.error && !c.loading);
      if (!items.length) { msg.textContent = '请先添加视频。'; return; }
      if (clips.some(c => c.loading)) { msg.textContent = '还有视频在读取中，请稍等。'; return; }

      player.pause();
      clearResult();
      runBtn.disabled = true;
      cancelBtn.hidden = false;
      $('vmProgress').hidden = false;
      setProgress(0);
      msg.textContent = '正在加载处理组件…';
      list.classList.add('locked');

      const started = performance.now();
      let canceled = false, output = null;
      const inputs = [];
      running = { cancel() { canceled = true; } };
      const check = () => { if (canceled) throw new Canceled(); };

      try {
        const MB = await loadLib();
        const ext = $('vmFormat').value;
        const size = outSize();
        const fit = $('vmFit').value;
        const format = ext === 'webm' ? new MB.WebMOutputFormat() : new MB.Mp4OutputFormat({ fastStart: 'in-memory' });
        output = new MB.Output({ format, target: new MB.BufferTarget() });

        const vCodec = await MB.getFirstEncodableVideoCodec(format.getSupportedVideoCodecs(), { width: size.w, height: size.h });
        if (!vCodec) throw new Error('浏览器没有可用的视频编码器，可以试试换一种保存格式');
        const videoSource = new MB.VideoSampleSource({
          codec: vCodec,
          quality: MB.QUALITY_HIGH,
          sizeChangeBehavior: 'passThrough', // 各片段尺寸不同，由下面的 transform 统一缩放
          transform: { width: size.w, height: size.h, fit }
        });
        output.addVideoTrack(videoSource);

        const anyAudio = items.some(c => c.hasAudio);
        let audioSource = null, noAudioCodec = false;
        if (anyAudio) {
          const aCodec = await MB.getFirstEncodableAudioCodec(format.getSupportedAudioCodecs(), { numberOfChannels: CH, sampleRate: SR });
          if (aCodec) {
            audioSource = new MB.AudioSampleSource({ codec: aCodec, quality: MB.QUALITY_HIGH });
            output.addAudioTrack(audioSource);
          } else noAudioCodec = true;
        }
        await output.start();

        const total = items.reduce((s, c) => s + c.dur, 0) || 1;
        let offset = 0;      // 当前片段在结果中的开始时间（秒）
        let audioFrames = 0; // 已写入的声音帧数（48kHz）

        const writeAudio = async (L, R) => {
          for (let i = 0; i < L.length; i += AUDIO_CHUNK) {
            check();
            const n = Math.min(AUDIO_CHUNK, L.length - i);
            const data = new Float32Array(n * 2);
            data.set(L.subarray(i, i + n), 0);
            data.set(R.subarray(i, i + n), n);
            const s = new MB.AudioSample({ data, format: 'f32-planar', numberOfChannels: CH, sampleRate: SR, timestamp: audioFrames / SR });
            await audioSource.add(s);
            s.close();
            audioFrames += n;
          }
        };
        const writeSilence = frames => {
          frames = Math.round(frames);
          if (frames <= 0) return;
          const z = new Float32Array(frames);
          return writeAudio(z, z);
        };

        for (let k = 0; k < items.length; k++) {
          const clip = items[k];
          check();
          msg.textContent = `正在处理第 ${k + 1} / ${items.length} 个片段（需要重新编码画面，视频越长越久）…`;
          const input = new MB.Input({ source: new MB.BlobSource(clip.file), formats: MB.ALL_FORMATS });
          inputs.push(input);
          const vt = await input.getPrimaryVideoTrack();
          const t0 = await vt.getFirstTimestamp();
          const end = t0 + clip.dur;
          const clipFrames = Math.round((offset + clip.dur) * SR) - audioFrames; // 本片段应写入的声音帧数

          const videoJob = (async () => {
            const sink = new MB.VideoSampleSink(vt);
            let lastT = -1;
            for await (const s of sink.samples(t0, end)) {
              if (canceled) { s.close(); break; }
              const t = offset + Math.max(0, s.timestamp - t0);
              if (t <= lastT) { s.close(); continue; } // 避免时间戳重复
              lastT = t;
              s.setTimestamp(t);
              s.setDuration(Math.max(0.001, Math.min(s.duration || 0.04, offset + clip.dur - t)));
              await videoSource.add(s);
              s.close();
              setProgress((t + (s.duration || 0)) / total * 0.98);
            }
            check();
          })();

          const audioJob = (async () => {
            if (!audioSource) return;
            const startFrames = audioFrames;
            let written = 0;
            const at = clip.hasAudio ? await input.getPrimaryAudioTrack() : null;
            if (at) {
              const sink = new MB.AudioSampleSink(at);
              let rs = null, first = true;
              for await (const s of sink.samples(t0, end)) {
                if (canceled) { s.close(); break; }
                if (!rs) rs = new Resampler(s.sampleRate);
                if (first) {
                  first = false;
                  const lead = Math.round((s.timestamp - t0) * SR);
                  if (lead > 0) { await writeSilence(Math.min(lead, clipFrames)); written += Math.min(lead, clipFrames); }
                }
                const chs = [];
                const nch = Math.min(2, s.numberOfChannels);
                for (let c = 0; c < nch; c++) {
                  const a = new Float32Array(s.numberOfFrames);
                  s.copyTo(a, { planeIndex: c, format: 'f32-planar' });
                  chs.push(a);
                }
                s.close();
                let [L, R] = rs.push(chs);
                const room = clipFrames - written;
                if (room <= 0) break;
                if (L.length > room) { L = L.subarray(0, room); R = R.subarray(0, room); }
                await writeAudio(L, R);
                written += L.length;
              }
              check();
            }
            // 声音比画面短（或没有声音）就补静音，保证下一个片段声画对齐
            await writeSilence(clipFrames - (audioFrames - startFrames));
          })();

          await Promise.all([videoJob, audioJob]);
          input.dispose();
          offset += clip.dur;
        }

        check();
        msg.textContent = '正在生成文件…';
        await output.finalize();
        const blob = new Blob([output.target.buffer], { type: format.mimeType });
        result = { blob, url: URL.createObjectURL(blob), ext };
        showResult();
        dlBtn.hidden = false;
        setProgress(1);
        const secs = ((performance.now() - started) / 1000).toFixed(1);
        msg.textContent = `完成，用时 ${secs} 秒，文件大小 ${fmtSize(blob.size)}。可以在上面播放检查，再点「下载结果」。` +
          (noAudioCodec ? ' 注意：浏览器无法编码声音，结果没有声音（可以换一种保存格式再试）。' : '');
      } catch (err) {
        if (output && output.state !== 'finalized') { try { await output.cancel(); } catch (e) { /* 忽略 */ } }
        if (err instanceof Canceled || canceled) msg.textContent = '已取消。';
        else {
          console.error(err);
          msg.textContent = '合并失败：' + (err && err.message || err);
        }
        $('vmProgress').hidden = true;
      } finally {
        inputs.forEach(i => { try { i.dispose(); } catch (e) { /* 已释放 */ } });
        running = null;
        runBtn.disabled = false;
        cancelBtn.hidden = true;
        list.classList.remove('locked');
      }
    }

    runBtn.addEventListener('click', run);
    cancelBtn.addEventListener('click', () => { if (running) running.cancel(); });
    dlBtn.addEventListener('click', () => {
      if (!result) return;
      const first = clips.find(c => !c.error);
      const base = first ? first.name.replace(/\.[^.]+$/, '') || 'video' : 'video';
      const a = document.createElement('a');
      a.href = result.url;
      a.download = `${base}_merged.${result.ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    });

    // 离开页面时停止播放 / 处理
    const obs = new MutationObserver(() => {
      if (!container.isConnected) {
        obs.disconnect();
        player.pause();
        if (running) running.cancel();
      }
    });
    obs.observe(document.getElementById('content') || document.body, { childList: true });
  }

  const mod = MODULES.find(m => m.id === 'video');
  if (mod) {
    mod.tools.push({
      id: 'video-merge',
      name: '视频合并',
      desc: '把多个视频按顺序拼接成一个，可拖动排序；尺寸、格式不同也能合并',
      render
    });
  }
})();
