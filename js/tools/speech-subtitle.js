/**
 * 视频处理 → 语音识别字幕
 * 视频或音频里说的话（没有字幕文字）→ 用语音识别生成带时间的字幕，可编辑后导出 SRT / TXT。
 * 识别用 OpenAI Whisper（多语种，量化版），由 Transformers.js + onnxruntime-web 在浏览器后台线程里运行
 * （js/tools/speech-subtitle-worker.js）。声音解码用 Mediabunny（WebCodecs），不支持时退回浏览器自带解码。
 * 模型和运行库都放在本站 vendor/，音视频不会上传。
 *
 * 流程：解码声音 → 转成 16 kHz 单声道 → 按停顿切成 ≤28 秒的片段（跳过没声音的部分）
 *       → 每段判断语种（自动模式）并识别 → 合成字幕列表。
 */
(function () {
  const MB_URL = new URL('vendor/mediabunny/mediabunny.min.mjs?v=1', document.baseURI).href;
  const WORKER_URL = 'js/tools/speech-subtitle-worker.js?v=15';
  const OPENCC_URL = 'vendor/opencc/t2cn.js';
  const SR = 16000;
  const MAX_SEG = 28;          // 每段最长秒数（Whisper 一次最多听 30 秒）

  const LANGS = [
    { value: '', label: '自动识别（中/英/日/韩）' },
    { value: 'zh', label: '中文' },
    { value: 'en', label: '英语' },
    { value: 'ja', label: '日语' },
    { value: 'ko', label: '韩语' }
  ];
  const LANG_NAME = { zh: '中文', en: '英语', ja: '日语', ko: '韩语' };
  const MODELS = [
    { value: 'whisper-base', label: '标准（约 80 MB，较快）', mb: 80 },
    { value: 'whisper-small', label: '高精度（约 250 MB，慢 3 倍左右）', mb: 250 }
  ];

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
  function fmtDur(sec) {
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return `${sec} 秒`;
    const m = Math.floor(sec / 60), s = sec % 60;
    if (m < 60) return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
    return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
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

  // ---------------- 运行库 ----------------
  let mbPromise = null;
  const loadMediabunny = () => {
    if (!mbPromise) {
      mbPromise = import(MB_URL).catch(err => {
        mbPromise = null;
        throw new Error('解码组件加载失败，请检查网络后重试（' + err.message + '）');
      });
    }
    return mbPromise;
  };

  let openccPromise = null;
  function getT2S() {
    if (!openccPromise) {
      openccPromise = new Promise((resolve, reject) => {
        if (window.OpenCC) return resolve();
        const s = document.createElement('script');
        s.src = OPENCC_URL;
        s.onload = resolve;
        s.onerror = () => reject(new Error('繁简转换组件加载失败'));
        document.head.appendChild(s);
      }).then(() => window.OpenCC.Converter({ from: 't', to: 'cn' }));
      openccPromise.catch(() => { openccPromise = null; });
    }
    return openccPromise;
  }

  // 识别后台线程（换模型或点“停止”时会重建）
  let worker = null, workerModel = '', workerReady = null, pendingReject = null;
  function killWorker() {
    if (worker) worker.terminate();
    worker = null; workerModel = ''; workerReady = null;
    if (pendingReject) { pendingReject(new Error('canceled')); pendingReject = null; }
  }
  function getWorker(model, onProgress) {
    if (worker && workerModel === model) return workerReady;
    killWorker();
    worker = new Worker(WORKER_URL, { type: 'module' });
    workerModel = model;
    const w = worker;
    workerReady = new Promise((resolve, reject) => {
      w.onmessage = e => {
        const m = e.data;
        if (m.type === 'progress') onProgress(m.loaded, m.total);
        else if (m.type === 'ready') resolve(w);
        else if (m.type === 'error') reject(new Error(m.message));
      };
      w.onerror = e => reject(new Error(e.message || '识别组件加载失败'));
      w.postMessage({ type: 'load', model });
    });
    workerReady.catch(() => { if (worker === w) killWorker(); });
    return workerReady;
  }
  let reqId = 0;
  function recognize(w, audio, language) {
    const id = ++reqId;
    return new Promise((resolve, reject) => {
      pendingReject = reject;
      w.onmessage = e => {
        const m = e.data;
        if (m.id !== id) return;
        pendingReject = null;
        if (m.type === 'result') resolve(m);
        else if (m.type === 'error') reject(new Error(m.message));
      };
      w.onerror = e => reject(new Error(e.message || '识别出错'));
      w.postMessage({ type: 'run', id, audio, language: language || null });
    });
  }

  // ---------------- 声音解码 → 16 kHz 单声道 ----------------
  // 带低通的重采样（窗口化 sinc），避免直接抽点产生杂音
  class Down16k {
    constructor(rate) {
      this.rate = rate;
      this.step = rate / SR;
      const cutoff = Math.min(1, SR / rate) * 0.92;      // 相对输入采样率的奈奎斯特
      this.cutoff = cutoff;
      this.half = Math.ceil(8 / cutoff);                  // 每边多少个输入样本
      this.RES = 64;                                       // 每个输入样本细分 64 份查表
      const n = this.half * this.RES + 1;
      this.table = new Float32Array(n + 1);
      for (let i = 0; i <= n; i++) {
        const x = i / this.RES;                            // 距离（输入样本）
        const sx = x * cutoff;
        const sinc = sx === 0 ? 1 : Math.sin(Math.PI * sx) / (Math.PI * sx);
        const win = x >= this.half ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * x / this.half);
        this.table[i] = cutoff * sinc * win;
      }
      this.buf = new Float32Array(0);
      this.bufStart = 0;       // buf[0] 对应的输入样本序号
      this.next = 0;           // 下一个输出点的序号
      this.pushed = 0;         // 已输入的样本总数
    }
    push(x, final) {
      const all = new Float32Array(this.buf.length + x.length);
      all.set(this.buf); all.set(x, this.buf.length);
      this.pushed += x.length;
      const out = [];
      const { half, table, RES, step } = this;
      if (this.step === 1) {
        this.buf = new Float32Array(0); this.bufStart = this.pushed;
        return all;
      }
      for (;;) {
        const p = this.next * step;                       // 输出点在输入中的位置
        if (!final && p + half >= this.pushed) break;
        if (final && p >= this.pushed) break;
        const c = Math.floor(p), frac = p - c;
        let acc = 0;
        for (let k = c - half + 1; k <= c + half; k++) {
          const idx = k - this.bufStart;
          if (idx < 0 || idx >= all.length) continue;
          const d = Math.abs(k - p) * RES;
          const di = d | 0;
          if (di >= table.length - 1) continue;
          acc += all[idx] * (table[di] + (table[di + 1] - table[di]) * (d - di));
        }
        out.push(acc);
        this.next++;
      }
      // 只保留之后还要用的输入
      const keepFrom = Math.max(0, Math.floor(this.next * step) - half - 1);
      const drop = Math.min(all.length, Math.max(0, keepFrom - this.bufStart));
      this.buf = all.slice(drop);
      this.bufStart += drop;
      return Float32Array.from(out);
    }
  }

  function concat(chunks, total) {
    const out = new Float32Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }

  // 返回 Float32Array（16 kHz 单声道），t0~t1 秒
  async function decodeAudio(file, t0, t1, onProgress, job) {
    let viaMB = null;
    try {
      const MB = await loadMediabunny();
      const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
      try {
        const at = await input.getPrimaryAudioTrack();
        if (!at) throw Object.assign(new Error('这个文件里没有声音'), { noAudio: true });
        if (!(await at.canDecode())) throw new Error('cannot decode');
        const sink = new MB.AudioSampleSink(at);
        let rs = null, first = true, total = 0;
        const chunks = [];
        for await (const s of sink.samples(t0, t1)) {
          if (job.cancel) { s.close(); throw new Error('canceled'); }
          if (!rs) rs = new Down16k(s.sampleRate);
          const nch = s.numberOfChannels, n = s.numberOfFrames;
          const mono = new Float32Array(n);
          const tmp = new Float32Array(n);
          for (let c = 0; c < nch; c++) {
            s.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
            for (let i = 0; i < n; i++) mono[i] += tmp[i] / nch;
          }
          if (first) {
            first = false;
            const lead = Math.round((s.timestamp - t0) * SR);
            if (lead > 0) { chunks.push(new Float32Array(lead)); total += lead; }
          }
          const ts = s.timestamp;
          s.close();
          const o = rs.push(mono, false);
          chunks.push(o); total += o.length;
          onProgress(clamp((ts - t0) / Math.max(0.01, t1 - t0), 0, 1));
        }
        if (rs) { const o = rs.push(new Float32Array(0), true); chunks.push(o); total += o.length; }
        viaMB = concat(chunks, total);
        const want = Math.round((t1 - t0) * SR);
        if (viaMB.length > want) viaMB = viaMB.subarray(0, want);
      } finally {
        try { input.dispose(); } catch (e) {}
      }
    } catch (err) {
      if (err.message === 'canceled' || err.noAudio) throw err;
      console.warn('Mediabunny 解码失败，改用浏览器自带解码：', err);
    }
    if (viaMB && viaMB.length) return viaMB;

    // 退回：浏览器自带解码（整个文件读进内存，太大的文件不行）
    if (file.size > 700 * 1024 * 1024) throw new Error('浏览器无法解码这个文件的声音（文件太大或格式不支持）');
    const buf = await file.arrayBuffer();
    let ab;
    try {
      ab = await new OfflineAudioContext(1, 1, SR).decodeAudioData(buf);
    } catch (e) {
      throw new Error('浏览器无法解码这个文件的声音，可能格式不支持。可以先转成 MP3 / MP4 再试');
    }
    const n = ab.length, nch = ab.numberOfChannels;
    const mono = new Float32Array(n);
    for (let c = 0; c < nch; c++) {
      const d = ab.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += d[i] / nch;
    }
    onProgress(1);
    return mono.slice(Math.round(t0 * SR), Math.round(t1 * SR));
  }

  // ---------------- 按停顿切段 ----------------
  // 返回 [{ s, e }]（样本序号），只包含有声音的部分，每段 ≤ MAX_SEG 秒
  function segment(audio) {
    const F = 320;                                   // 20 毫秒一帧
    const nf = Math.floor(audio.length / F);
    if (!nf) return [];
    const db = new Float32Array(nf);
    for (let f = 0; f < nf; f++) {
      let s = 0;
      for (let i = f * F, e = i + F; i < e; i++) s += audio[i] * audio[i];
      db[f] = 10 * Math.log10(s / F + 1e-10);
    }
    const sorted = Array.from(db).sort((a, b) => a - b);
    const floor = sorted[Math.floor(nf * 0.1)];
    const peak = sorted[Math.floor(nf * 0.99)];
    if (peak < -60) return [];                       // 整段几乎没声音
    const thr = Math.max(Math.min(floor + 10, peak - 15), -60);

    // 有声音的帧 → 区间（前后各留 0.3 秒，间隔 < 0.6 秒的连起来）
    const pad = 15, gapJoin = 30;
    const regions = [];
    for (let f = 0; f < nf; f++) {
      if (db[f] <= thr) continue;
      const s = Math.max(0, f - pad), e = Math.min(nf, f + pad + 1);
      const last = regions[regions.length - 1];
      if (last && s - last.e <= gapJoin) last.e = Math.max(last.e, e);
      else regions.push({ s, e });
    }
    // 去掉特别短的（< 0.2 秒，多半是杂音）
    const rs = regions.filter(r => r.e - r.s > 10 + 2 * pad);

    // 太长的区间在最安静的地方切开
    const maxF = MAX_SEG * SR / F, minF = 15 * SR / F;
    const smooth = f => { let s = 0, n = 0; for (let k = f - 5; k <= f + 5; k++) if (k >= 0 && k < nf) { s += db[k]; n++; } return s / n; };
    const pieces = [];
    for (const r of rs) {
      let s = r.s;
      while (r.e - s > maxF) {
        let best = s + maxF, bestV = Infinity;
        for (let f = s + minF; f < s + maxF; f++) {
          const v = smooth(f);
          if (v < bestV) { bestV = v; best = f; }
        }
        pieces.push({ s, e: best });
        s = best;
      }
      pieces.push({ s, e: r.e });
    }
    // 相邻的短片段合在一起（间隔 ≤ 2 秒、总长 ≤ MAX_SEG），一次识别更多内容更快，上下文也更完整
    const segs = [];
    for (const p of pieces) {
      const last = segs[segs.length - 1];
      if (last && p.s - last.e <= 100 && p.e - last.s <= maxF) last.e = p.e;
      else segs.push({ ...p });
    }
    return segs.map(g => ({ s: g.s * F, e: Math.min(audio.length, g.e * F) }));
  }

  // ---------------- 识别结果整理 ----------------
  // Whisper 在没人说话时常见的“幻觉”句子
  const HALLU = [
    /字幕由.{0,12}(提供|製作|制作)/, /amara\.org/i, /字幕志愿者|字幕志願者/, /请不吝点赞|請不吝點贊|點贊.{0,4}訂閱|点赞.{0,4}订阅/,
    /优优独播剧场|優優獨播劇場|YoYo Television/i, /中文字幕.{0,6}(提供|製作|制作)/, /ご視聴ありがとうございました/,
    /시청해\s?주셔서\s?감사합니다/, /subtitles by/i, /MING PAO/i, /^\W*(you|thank you\.?)\W*$/i
  ];
  function collapseRepeats(t) {
    // “哈哈哈哈哈哈…” / “またまたまた…” / “abc abc abc abc” 这种循环，只留两遍
    return t.replace(/(.{1,12}?)\1{3,}/gu, '$1$1');
  }
  function fullWidthPunct(t) {
    const cjk = '[\\u3040-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af]';
    return t
      .replace(new RegExp(`(${cjk})\\s*,\\s*`, 'g'), '$1，')
      .replace(new RegExp(`(${cjk})\\s*\\?`, 'g'), '$1？')
      .replace(new RegExp(`(${cjk})\\s*!`, 'g'), '$1！')
      .replace(new RegExp(`(${cjk})\\s*:\\s*`, 'g'), '$1：')
      .replace(new RegExp(`(${cjk})\\s*;\\s*`, 'g'), '$1；');
  }
  // 太长的一条按标点拆成几条，时间按字数分配
  function splitLong(c) {
    const cjk = /[぀-ヿ㐀-鿿가-힯]/.test(c.text);
    const limit = cjk ? 32 : 84;
    if (c.text.length <= limit || c.end - c.start < 3) return [c];
    const parts = c.text.match(cjk ? /[^。！？；，、!?;,]+[。！？；，、!?;,]*/g : /[^.!?;,]+[.!?;,]*\s*/g) || [c.text];
    const groups = [];
    let cur = '';
    for (const p of parts) {
      if (cur && (cur + p).length > limit) { groups.push(cur); cur = p; }
      else cur += p;
    }
    if (cur) groups.push(cur);
    if (groups.length < 2) return [c];
    const total = groups.reduce((a, g) => a + g.length, 0);
    let t = c.start;
    return groups.map(g => {
      const d = (c.end - c.start) * g.length / total;
      const o = { ...c, start: t, end: t + d, text: g.trim() };
      t += d;
      return o;
    });
  }
  function cleanCues(raw, lang, chinese, t2s) {
    const out = [];
    for (const c of raw) {
      let text = (c.text || '').replace(/\uFFFD/g, '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      text = collapseRepeats(text);
      if (lang === 'zh' || lang === 'ja') {
        text = fullWidthPunct(text);
        if (lang === 'zh' && chinese === 's' && t2s) text = t2s(text);
      }
      if (HALLU.some(r => r.test(text))) continue;
      const last = out[out.length - 1];
      // 同一句连续出现（常见的循环）→ 合并成一条
      if (last && last.text === text && c.start - last.end < 1) { last.end = Math.max(last.end, c.end); continue; }
      out.push({ start: c.start, end: Math.max(c.end, c.start + 0.3), text, lang });
    }
    return out.flatMap(splitLong);
  }

  // ---------------- 页面 ----------------
  function render(container) {
    container.innerHTML = `
      <div class="crop-tool ssub">
        <label class="crop-drop" id="ssDrop">
          <input type="file" accept="video/*,audio/*,.mkv,.mov,.m4a,.aac,.flac,.opus,.ogg,.wav,.mp3,.amr,.wma" id="ssFile" hidden>
          <div class="crop-drop-icon">🎙️</div>
          <div><strong>点击选择视频或音频</strong>，或把文件拖到这里</div>
          <div class="crop-hint">听里面说的话，自动生成带时间的字幕（中文 / 英语 / 日语 / 韩语）· 文件只在你的浏览器里处理，不会上传</div>
        </label>
        <div class="vc-unsupported" id="ssUnsupported" hidden>
          当前浏览器版本太旧，无法在本地运行语音识别。请使用新版 <strong>Chrome</strong> 或 <strong>Edge</strong> 浏览器打开本页。
        </div>

        <div class="crop-work" id="ssWork" hidden>
          <div class="crop-compare">
            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>① 预览</strong>
                <span class="crop-pane-meta" id="ssInfo"></span>
              </div>
              <div class="crop-pane-body ss-player" id="ssPlayer"></div>
              <div class="ss-caption" id="ssCaption"></div>
              <div class="crop-toolbar vs-bar">
                <button type="button" class="crop-btn" id="ssChange">换一个文件</button>
              </div>
            </section>

            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>② 识别设置</strong>
              </div>
              <div class="vs-opts">
                <label>说的是什么语言
                  <select id="ssLang">${LANGS.map(o => `<option value="${o.value}">${o.label}</option>`).join('')}</select>
                </label>
                <div class="crop-hint">知道是哪种语言就直接选上，比自动识别更准、更快。自动识别会每一段单独判断，中英夹杂、多种语言的视频也能用。</div>
                <label>识别模型
                  <select id="ssModel">${MODELS.map(o => `<option value="${o.value}">${o.label}</option>`).join('')}</select>
                </label>
                <div class="crop-hint">中文、日语、韩语建议用“高精度”，错字明显少；英语用“标准”一般就够了。模型第一次使用时下载，之后保存在浏览器里。</div>
                <label>中文输出
                  <select id="ssChinese">
                    <option value="s">简体</option>
                    <option value="raw">保持原样（可能有繁体）</option>
                  </select>
                </label>
                <label>识别范围
                  <input type="text" id="ssStart" class="vs-time"> 到 <input type="text" id="ssEnd" class="vs-time">
                  <button type="button" class="crop-btn" id="ssWhole">整段</button>
                </label>
              </div>
              <div class="vc-progress" id="ssProgress" hidden>
                <div class="vc-bar"><div id="ssBar"></div></div>
                <span id="ssPct">0%</span>
              </div>
              <div class="vc-msg" id="ssMsg"></div>
              <div class="crop-actions">
                <button type="button" class="crop-btn primary" id="ssRun">开始识别</button>
                <button type="button" class="crop-btn" id="ssCancel" hidden>停止</button>
              </div>
              <div class="crop-hint vs-note">
                说明：识别全部在你的电脑上进行，速度取决于电脑性能，“标准”模型大约要花和音频差不多长的时间，“高精度”大约 2～4 倍。
                背景音乐大、多人抢话、口音重或说得很快时容易出错，人名、专有名词也常会写错，导出前请在下面的列表里检查修改。
                没有人说话的部分会自动跳过。
              </div>
            </section>
          </div>

          <section class="crop-pane vs-result" id="ssResult" hidden>
            <div class="crop-pane-head">
              <strong>③ 识别结果 <span class="crop-pane-meta" id="ssCount"></span></strong>
              <span class="crop-hint">点 ▶ 可跳到那里播放；文字和时间都可以直接修改</span>
            </div>
            <div class="vs-list" id="ssList"></div>
            <div class="crop-actions">
              <button type="button" class="crop-btn" id="ssAdd">＋ 在当前位置加一条</button>
              <button type="button" class="crop-btn" id="ssCopy">复制全部文字</button>
              <button type="button" class="crop-btn primary" id="ssSrt">导出 SRT 字幕</button>
              <button type="button" class="crop-btn primary" id="ssTxt">导出 TXT 文本</button>
            </div>
          </section>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('ssDrop'), fileInput = $('ssFile'), work = $('ssWork');
    const player = $('ssPlayer'), caption = $('ssCaption');
    const startInput = $('ssStart'), endInput = $('ssEnd');
    const runBtn = $('ssRun'), cancelBtn = $('ssCancel'), msg = $('ssMsg');
    const list = $('ssList');

    if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') $('ssUnsupported').hidden = false;

    let file = null, fileName = 'audio', srcUrl = null, media = null;
    let D = 0, tStart = 0, tEnd = 0;
    let running = null;      // { cancel: bool }
    let cues = [];

    // ---------- 载入文件 ----------
    function loadFile(f) {
      if (!f || running) return;
      const isVideo = f.type.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv|avi|ts|mts|flv|3gp)$/i.test(f.name || '');
      const isAudio = f.type.startsWith('audio/') || /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|amr|wma|aiff?)$/i.test(f.name || '');
      if (!isVideo && !isAudio) { alert('请选择视频或音频文件'); return; }
      file = f;
      fileName = (f.name || 'audio').replace(/\.[^.]+$/, '') || 'audio';
      if (srcUrl) URL.revokeObjectURL(srcUrl);
      srcUrl = URL.createObjectURL(f);
      if (media) media.pause();
      player.innerHTML = '';
      media = document.createElement(isVideo ? 'video' : 'audio');
      media.controls = true;
      media.preload = 'metadata';
      media.playsInline = true;
      media.className = isVideo ? 'ss-video' : 'ss-audio';
      player.appendChild(media);
      media.addEventListener('timeupdate', highlightCue);
      media.addEventListener('seeked', highlightCue);

      const ready = dur => {
        D = dur;
        drop.hidden = true; work.hidden = false;
        $('ssInfo').textContent = `${isVideo ? '视频' : '音频'} · ${fmtTime(D)} · ${(f.size / 1048576).toFixed(1)} MB`;
        tStart = 0; tEnd = D; showRange();
        msg.textContent = ''; $('ssProgress').hidden = true;
        cues = []; renderList(); caption.textContent = '';
      };
      media.onloadedmetadata = () => {
        if (isFinite(media.duration) && media.duration > 0) ready(media.duration);
        else probeDuration(f).then(ready).catch(() => ready(0));
      };
      media.onerror = () => {
        // 浏览器播放不了（例如部分 HEVC、AMR、WMA），仍然可以尝试只解码声音
        probeDuration(f).then(d => {
          ready(d);
          msg.textContent = '浏览器不能直接播放这个文件，但仍可以尝试识别里面的声音。';
        }).catch(() => alert('无法读取这个文件，可能格式不支持。可以先转成 MP4 / MP3 再试'));
      };
      media.src = srcUrl;
    }
    async function probeDuration(f) {
      const MB = await loadMediabunny();
      const input = new MB.Input({ source: new MB.BlobSource(f), formats: MB.ALL_FORMATS });
      try { return await input.computeDuration(); } finally { try { input.dispose(); } catch (e) {} }
    }
    fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
    ['dragenter', 'dragover'].forEach(ev => container.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => container.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
    container.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) loadFile(f); });
    $('ssChange').addEventListener('click', () => { if (!running) { fileInput.value = ''; fileInput.click(); } });

    // ---------- 识别范围 ----------
    function showRange() { startInput.value = fmtTime(tStart); endInput.value = fmtTime(tEnd); }
    function readRange() {
      const a = parseTime(startInput.value), b = parseTime(endInput.value);
      if (!isNaN(a)) tStart = clamp(a, 0, D);
      if (!isNaN(b)) tEnd = clamp(b, 0, D);
      if (tEnd <= tStart) { tStart = 0; tEnd = D; }
      showRange();
    }
    startInput.addEventListener('change', readRange);
    endInput.addEventListener('change', readRange);
    $('ssWhole').addEventListener('click', () => { tStart = 0; tEnd = D; showRange(); });

    // 记住上次的选择
    try {
      const saved = JSON.parse(localStorage.getItem('speech-subtitle-opts') || '{}');
      if (saved.lang != null && LANGS.some(o => o.value === saved.lang)) $('ssLang').value = saved.lang;
      if (saved.model && MODELS.some(o => o.value === saved.model)) $('ssModel').value = saved.model;
      if (saved.chinese) $('ssChinese').value = saved.chinese;
    } catch (e) {}
    const saveOpts = () => {
      try {
        localStorage.setItem('speech-subtitle-opts', JSON.stringify({
          lang: $('ssLang').value, model: $('ssModel').value, chinese: $('ssChinese').value
        }));
      } catch (e) {}
    };
    ['ssLang', 'ssModel', 'ssChinese'].forEach(id => $(id).addEventListener('change', saveOpts));

    function setProgress(p) {
      $('ssProgress').hidden = false;
      $('ssBar').style.width = (p * 100).toFixed(1) + '%';
      $('ssPct').textContent = Math.floor(p * 100) + '%';
    }

    // ---------- 开始识别 ----------
    async function run() {
      if (!file || running) return;
      readRange();
      if (!(tEnd > tStart) && D > 0) return;
      const lang = $('ssLang').value;
      const model = $('ssModel').value;
      const chinese = $('ssChinese').value;
      const job = { cancel: false };
      running = job;
      runBtn.disabled = true; cancelBtn.hidden = false;
      if (media) media.pause();
      cues = []; renderList();
      const started = performance.now();
      try {
        const end = D > 0 ? tEnd : Infinity;
        // 1) 解码声音（同时加载模型）
        msg.textContent = '正在读取声音…';
        setProgress(0);
        let dlP = 0, decP = 0;
        const mInfo = MODELS.find(m => m.value === model);
        const showLoad = () => setProgress(0.05 * decP + 0.05 * dlP);
        const workerP = getWorker(model, (loaded, total) => {
          dlP = total ? loaded / total : 0;
          if (dlP < 1) msg.textContent = `正在下载识别模型（第一次使用需要，约 ${mInfo.mb} MB）… ${(loaded / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB`;
          showLoad();
        });
        workerP.catch(() => {});
        const t2sP = chinese === 's' && lang !== 'en' && lang !== 'ja' && lang !== 'ko' ? getT2S().catch(() => null) : Promise.resolve(null);
        const audio = await decodeAudio(file, tStart, end, p => { decP = p; showLoad(); }, job);
        if (job.cancel) throw new Error('canceled');
        const segs = segment(audio);
        if (!segs.length) {
          msg.textContent = '这段时间里没有检测到声音。';
          $('ssProgress').hidden = true;
          return;
        }
        const speechSec = segs.reduce((a, s) => a + (s.e - s.s), 0) / SR;
        if (dlP < 1) msg.textContent = `正在加载识别模型…`;
        const w = await workerP;
        const t2s = await t2sP;
        if (job.cancel) throw new Error('canceled');

        // 2) 一段一段识别
        const runStart = performance.now();
        let doneSec = 0;
        const langCount = {};
        for (let i = 0; i < segs.length; i++) {
          if (job.cancel) throw new Error('canceled');
          const seg = segs[i];
          const piece = audio.slice(seg.s, seg.e);
          const off = tStart + seg.s / SR;
          const segDur = (seg.e - seg.s) / SR;
          const res = await recognize(w, piece, lang);
          if (job.cancel) throw new Error('canceled');
          const segLang = res.language || lang || 'zh';
          // 自动模式下“基本确定没人说话”的片段（纯音乐、噪音）直接跳过
          const skip = !lang && res.noSpeech != null && res.noSpeech > 0.8;
          if (!skip) {
            const raw = res.chunks.map(c => ({
              start: off + clamp(c.start, 0, segDur),
              end: off + clamp(c.end, 0, segDur),
              text: c.text
            }));
            const got = cleanCues(raw, segLang, chinese, t2s);
            if (got.length) langCount[segLang] = (langCount[segLang] || 0) + 1;
            cues.push(...got);
          }
          doneSec += segDur;
          const elapsed = (performance.now() - runStart) / 1000;
          const left = elapsed / doneSec * (speechSec - doneSec);
          setProgress(0.1 + 0.9 * doneSec / speechSec);
          renderList();
          msg.textContent = `正在识别… ${fmtTime(off + segDur)} / ${fmtTime(D > 0 ? tEnd : off + segDur)}` +
            (!lang ? `（这一段：${LANG_NAME[segLang] || segLang}）` : '') +
            `，已生成 ${cues.length} 条` + (i + 1 < segs.length ? `，预计还要 ${fmtDur(left)}` : '');
        }
        setProgress(1);
        const secs = (performance.now() - started) / 1000;
        const langs = Object.keys(langCount).map(l => LANG_NAME[l] || l).join('、');
        msg.textContent = cues.length
          ? `完成，用时 ${fmtDur(secs)}，共 ${cues.length} 条字幕` + (!lang && langs ? `（识别到的语言：${langs}）` : '') + '。请检查下面的结果再导出。'
          : '完成，但没有识别出说话内容。如果确定有人说话，可以手动选好语言、换“高精度”模型再试。';
      } catch (err) {
        if (err && err.message === 'canceled') {
          msg.textContent = cues.length ? `已停止，已识别的 ${cues.length} 条保留在下面。` : '已停止。';
          killWorker();     // 正在算的那一段没法中途打断，直接结束后台线程
        } else {
          console.error(err);
          msg.textContent = '识别失败：' + (err && err.message || err);
          if (err && /memory|内存|allocation/i.test(err.message || '')) msg.textContent += '（可能是内存不够，试试“标准”模型或缩短识别范围）';
        }
        $('ssProgress').hidden = true;
      } finally {
        running = null;
        runBtn.disabled = false; cancelBtn.hidden = true;
        renderList();
      }
    }
    runBtn.addEventListener('click', run);
    cancelBtn.addEventListener('click', () => {
      if (!running) return;
      running.cancel = true;
      killWorker();
      msg.textContent = '正在停止…';
    });

    // ---------- 结果列表 ----------
    const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    function renderList() {
      $('ssResult').hidden = !cues.length && !running;
      $('ssCount').textContent = cues.length ? `共 ${cues.length} 条` : '';
      const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 30;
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
      if (running && atBottom) list.scrollTop = list.scrollHeight;
      highlightCue();
    }
    list.addEventListener('change', e => {
      const row = e.target.closest('.vs-row');
      if (!row) return;
      const c = cues[+row.dataset.i];
      if (e.target.classList.contains('vs-text')) c.text = e.target.value;
      else if (e.target.dataset.k) {
        const t = parseTime(e.target.value);
        if (!isNaN(t)) c[e.target.dataset.k] = clamp(t, 0, D || Infinity);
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
      if (!btn || !row) return;
      const i = +row.dataset.i;
      if (btn.dataset.op === 'del') { if (!running) { cues.splice(i, 1); renderList(); } }
      else if (btn.dataset.op === 'go' && media) { media.currentTime = cues[i].start + 0.01; media.play().catch(() => {}); }
    });
    function highlightCue() {
      if (!media) return;
      const t = media.currentTime;
      let text = '';
      list.querySelectorAll('.vs-row').forEach(row => {
        const c = cues[+row.dataset.i];
        const on = !!c && t >= c.start && t < c.end;
        row.classList.toggle('now', on);
        if (on) text = c.text;
      });
      caption.textContent = text;
    }
    $('ssAdd').addEventListener('click', () => {
      if (running) return;
      const t = media ? media.currentTime : 0;
      cues.push({ start: t, end: Math.min(D || t + 2, t + 2), text: '' });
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
    $('ssSrt').addEventListener('click', () => {
      const s = sorted();
      if (!s.length) return;
      download(s.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text.trim()}\n`).join('\n'), 'srt');
    });
    $('ssTxt').addEventListener('click', () => {
      const s = sorted();
      if (!s.length) return;
      download(s.map(c => c.text.trim()).join('\n'), 'txt');
    });
    $('ssCopy').addEventListener('click', async () => {
      const text = sorted().map(c => c.text.trim()).join('\n');
      try { await navigator.clipboard.writeText(text); $('ssCopy').textContent = '已复制 ✓'; }
      catch (e) { $('ssCopy').textContent = '复制失败'; }
      setTimeout(() => { $('ssCopy').textContent = '复制全部文字'; }, 1500);
    });

    // 离开页面时停止
    const obs = new MutationObserver(() => {
      if (!container.isConnected) {
        obs.disconnect();
        if (media) media.pause();
        if (running) { running.cancel = true; killWorker(); }
        if (srcUrl) URL.revokeObjectURL(srcUrl);
      }
    });
    obs.observe(document.getElementById('content') || document.body, { childList: true });
  }

  const mod = MODULES.find(m => m.id === 'video');
  if (mod) {
    mod.tools.push({
      id: 'speech-subtitle',
      name: '语音识别字幕',
      desc: '听视频或音频里说的话，自动生成带时间的字幕（中/英/日/韩，可自动识别语言），导出 SRT 或 TXT',
      render
    });
  }
})();
