/**
 * 视频处理 → 歌词对齐字幕
 * 提供歌曲视频（或音频）+ 歌词文字 → 每句歌词对上演唱时间，导出 SRT / LRC。
 *
 * 自动对齐分两步（都在浏览器后台线程里用 Whisper 运行，见 js/tools/lyrics-align-worker.js，模型与「语音识别字幕」共用）：
 *   1) 粗对齐：把歌分成 ≤28 秒的段落做语音识别（带逐词时间），识别出的字和歌词逐字比对（编辑距离 DP），
 *      比对上的字给出每句的大致时间；没比对上的句子按字数插值。
 *   2) 精对齐：按粗对齐结果把歌词分到 ≤28 秒的音频窗口，把“已知歌词”直接喂给 Whisper（强制对齐），
 *      用交叉注意力 + DTW 得到每个字的时间，取每句的开始 / 结束。
 * 唱歌（尤其伴奏大、拖长音、和声）对识别很不友好，结果一定要人工检查，所以下面有完整的校对工具：
 *   时间轴（波形 + 每句的色块，可拖动 / 拉伸）、打点模式（边听边按空格）、逐句微调、整体平移、撤销。
 */
(function () {
  const MB_URL = new URL('vendor/mediabunny/mediabunny.min.mjs?v=1', document.baseURI).href;
  const WORKER_URL = 'js/tools/lyrics-align-worker.js?v=17';
  const OPENCC_URL = 'vendor/opencc/t2cn.js';
  const SR = 16000;
  const MAX_SEG = 28;

  const LANGS = [
    { value: '', label: '根据歌词自动判断' },
    { value: 'zh', label: '中文' },
    { value: 'en', label: '英语' },
    { value: 'ja', label: '日语' },
    { value: 'ko', label: '韩语' }
  ];
  const LANG_NAME = { zh: '中文', en: '英语', ja: '日语', ko: '韩语' };
  const MODELS = [
    { value: 'whisper-small', label: '高精度（约 250 MB，推荐）', mb: 250 },
    { value: 'whisper-base', label: '标准（约 80 MB，快但容易对错）', mb: 80 }
  ];

  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
  const median = arr => {
    if (!arr.length) return NaN;
    const s = [...arr].sort((a, b) => a - b);
    return s[s.length >> 1];
  };

  // ---------------- 时间格式 ----------------
  function fmtTime(t) {
    if (t == null || !isFinite(t)) return '';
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
  function lrcTime(t) {
    const cs = Math.max(0, Math.round(t * 100));
    const m = Math.floor(cs / 6000), s = Math.floor(cs / 100) % 60, c = cs % 100;
    return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}]`;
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

  // 后台线程（换模型或点“停止”时会重建）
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
  function callWorker(w, msg) {
    const id = ++reqId;
    return new Promise((resolve, reject) => {
      pendingReject = reject;
      w.onmessage = e => {
        const m = e.data;
        if (m.id !== id) return;
        pendingReject = null;
        if (m.type === 'error') reject(new Error(m.message));
        else resolve(m);
      };
      w.onerror = e => reject(new Error(e.message || '处理出错'));
      w.postMessage({ ...msg, id });
    });
  }

  // ---------------- 声音解码 → 16 kHz 单声道 ----------------
  class Down16k {
    constructor(rate) {
      this.step = rate / SR;
      const cutoff = Math.min(1, SR / rate) * 0.92;
      this.half = Math.ceil(8 / cutoff);
      this.RES = 64;
      const n = this.half * this.RES + 1;
      this.table = new Float32Array(n + 1);
      for (let i = 0; i <= n; i++) {
        const x = i / this.RES, sx = x * cutoff;
        const sinc = sx === 0 ? 1 : Math.sin(Math.PI * sx) / (Math.PI * sx);
        const win = x >= this.half ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * x / this.half);
        this.table[i] = cutoff * sinc * win;
      }
      this.buf = new Float32Array(0);
      this.bufStart = 0; this.next = 0; this.pushed = 0;
    }
    push(x, final) {
      const all = new Float32Array(this.buf.length + x.length);
      all.set(this.buf); all.set(x, this.buf.length);
      this.pushed += x.length;
      const { half, table, RES, step } = this;
      if (step === 1) { this.buf = new Float32Array(0); this.bufStart = this.pushed; return all; }
      const out = [];
      for (;;) {
        const p = this.next * step;
        if (!final && p + half >= this.pushed) break;
        if (final && p >= this.pushed) break;
        const c = Math.floor(p);
        let acc = 0;
        for (let k = c - half + 1; k <= c + half; k++) {
          const idx = k - this.bufStart;
          if (idx < 0 || idx >= all.length) continue;
          const d = Math.abs(k - p) * RES, di = d | 0;
          if (di >= table.length - 1) continue;
          acc += all[idx] * (table[di] + (table[di + 1] - table[di]) * (d - di));
        }
        out.push(acc);
        this.next++;
      }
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
  async function decodeAudio(file, onProgress, job) {
    let viaMB = null;
    try {
      const MB = await loadMediabunny();
      const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
      try {
        const at = await input.getPrimaryAudioTrack();
        if (!at) throw Object.assign(new Error('这个文件里没有声音'), { noAudio: true });
        if (!(await at.canDecode())) throw new Error('cannot decode');
        const dur = await input.computeDuration().catch(() => 0);
        const sink = new MB.AudioSampleSink(at);
        let rs = null, first = true, total = 0;
        const chunks = [];
        for await (const s of sink.samples()) {
          if (job.cancel) { s.close(); throw new Error('canceled'); }
          if (!rs) rs = new Down16k(s.sampleRate);
          const nch = s.numberOfChannels, n = s.numberOfFrames;
          const mono = new Float32Array(n), tmp = new Float32Array(n);
          for (let c = 0; c < nch; c++) {
            s.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
            for (let i = 0; i < n; i++) mono[i] += tmp[i] / nch;
          }
          if (first) {
            first = false;
            const lead = Math.round(Math.max(0, s.timestamp) * SR);
            if (lead > 0) { chunks.push(new Float32Array(lead)); total += lead; }
          }
          const ts = s.timestamp;
          s.close();
          const o = rs.push(mono, false);
          chunks.push(o); total += o.length;
          if (dur) onProgress(clamp(ts / dur, 0, 1));
        }
        if (rs) { const o = rs.push(new Float32Array(0), true); chunks.push(o); total += o.length; }
        viaMB = concat(chunks, total);
      } finally {
        try { input.dispose(); } catch (e) {}
      }
    } catch (err) {
      if (err.message === 'canceled' || err.noAudio) throw err;
      console.warn('Mediabunny 解码失败，改用浏览器自带解码：', err);
    }
    if (viaMB && viaMB.length) return viaMB;
    if (file.size > 700 * 1024 * 1024) throw new Error('浏览器无法解码这个文件的声音（文件太大或格式不支持）');
    let ab;
    try {
      ab = await new OfflineAudioContext(1, 1, SR).decodeAudioData(await file.arrayBuffer());
    } catch (e) {
      throw new Error('浏览器无法解码这个文件的声音，可能格式不支持。可以先转成 MP3 / MP4 再试');
    }
    const n = ab.length, nch = ab.numberOfChannels, mono = new Float32Array(n);
    for (let c = 0; c < nch; c++) {
      const d = ab.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += d[i] / nch;
    }
    onProgress(1);
    return mono;
  }

  // 每 20 毫秒的音量（dB），用于切段和画波形
  function frameDb(audio) {
    const F = 320, nf = Math.floor(audio.length / F), db = new Float32Array(nf);
    for (let f = 0; f < nf; f++) {
      let s = 0;
      for (let i = f * F, e = i + F; i < e; i++) s += audio[i] * audio[i];
      db[f] = 10 * Math.log10(s / F + 1e-10);
    }
    return db;
  }

  // 把有声音的部分切成 ≤28 秒的段落（在最安静的地方切），返回 [{ s, e }]（样本序号）
  function segment(audio, db) {
    const F = 320, nf = db.length;
    if (!nf) return [];
    const sorted = Array.from(db).sort((a, b) => a - b);
    const floor = sorted[Math.floor(nf * 0.1)], peak = sorted[Math.floor(nf * 0.99)];
    if (peak < -60) return [];
    const thr = Math.max(Math.min(floor + 10, peak - 25), -60);
    const pad = 15, gapJoin = 50;
    const regions = [];
    for (let f = 0; f < nf; f++) {
      if (db[f] <= thr) continue;
      const s = Math.max(0, f - pad), e = Math.min(nf, f + pad + 1);
      const last = regions[regions.length - 1];
      if (last && s - last.e <= gapJoin) last.e = Math.max(last.e, e);
      else regions.push({ s, e });
    }
    const rs = regions.filter(r => r.e - r.s > 10 + 2 * pad);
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
    const segs = [];
    for (const p of pieces) {
      const last = segs[segs.length - 1];
      if (last && p.s - last.e <= 100 && p.e - last.s <= maxF) last.e = p.e;
      else segs.push({ ...p });
    }
    return segs.map(g => ({ s: g.s * F, e: Math.min(audio.length, g.e * F) }));
  }

  // ---------------- 歌词整理 ----------------
  const CREDIT = /^(作词|作詞|作曲|编曲|編曲|词|詞|曲|演唱|原唱|歌手|制作人|製作人|监制|監製|混音|母带|和声|和聲|吉他|贝斯|鼓|弦乐|出品|发行|發行|录音|錄音|lyrics?|composer|arranger|written by|produced by|作詞者|作曲者|編曲者|작사|작곡|편곡)\s*[:：]/i;
  const SECTION = /^[\[【(（]?\s*(intro|verse|pre-?chorus|chorus|bridge|hook|outro|interlude|rap|前奏|间奏|間奏|尾奏|副歌|主歌|桥段|repeat|x\d+)\s*\d*\s*[\]】)）]?\s*[:：]?$/i;
  // 返回 [{ text, trans, t }]：t 是歌词里自带的 LRC 时间（有的话）
  function parseLyrics(raw, withTrans) {
    const rows = [];
    for (let line of raw.replace(/\r/g, '').split('\n')) {
      let t = null;
      const tags = line.match(/^(\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/);
      if (tags) {
        const m = tags[0].match(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/);
        t = +m[1] * 60 + +m[2] + (m[3] ? +('0.' + m[3]) : 0);
        line = line.slice(tags[0].length);
      } else if (/^\s*\[[a-z]{2,6}:.*\]\s*$/i.test(line)) continue;      // [ti:歌名] 之类的信息行
      line = line.replace(/\s+/g, ' ').trim();
      if (!line) continue;
      if (CREDIT.test(line) || SECTION.test(line)) continue;
      rows.push({ text: line, t });
    }
    const out = [];
    if (withTrans) {
      for (let i = 0; i < rows.length; i += 2) {
        out.push({ text: rows[i].text, trans: rows[i + 1] ? rows[i + 1].text : '', t: rows[i].t });
      }
    } else rows.forEach(r => out.push({ text: r.text, trans: '', t: r.t }));
    return out;
  }
  function guessLang(text) {
    const c = re => (text.match(re) || []).length;
    const hangul = c(/[가-힯ᄀ-ᇿ㄰-㆏]/g);
    const kana = c(/[぀-ヿ]/g);
    const han = c(/[㐀-鿿]/g);
    const latin = c(/[A-Za-z]/g);
    if (hangul > 0 && hangul >= kana && hangul * 2 >= han) return 'ko';
    if (kana > 0 && kana * 4 >= han * 0.3 && kana >= 3) return 'ja';
    if (han > 0 && han * 3 >= latin) return 'zh';
    return latin ? 'en' : 'zh';
  }

  // 比对用的“字”：统一大小写、全半角、繁简、片假名→平假名，去掉标点空格
  function normUnits(text, lang, t2s) {
    let s = text.normalize('NFKC').toLowerCase();
    if (lang === 'zh' && t2s) s = t2s(s);
    const out = [];
    for (let ch of s) {
      if (!/[\p{L}\p{N}]/u.test(ch)) continue;
      const cp = ch.codePointAt(0);
      if (lang === 'ja' && cp >= 0x30a1 && cp <= 0x30f6) ch = String.fromCodePoint(cp - 0x60);
      out.push(ch);
    }
    return out;
  }

  // ---------------- 第 1 步：识别结果和歌词逐字比对 ----------------
  // lyr: [{ c, line, pos }]，asr: [{ c, start, end }]；返回 match[i] = asr 下标或 -1
  function alignUnits(lyr, asr) {
    const n = lyr.length, m = asr.length;
    const match = new Int32Array(n).fill(-1);
    if (!n || !m) return match;
    const MATCH = 2, MIS = -1, GAP = -1;
    const W = m + 1;
    const tb = new Uint8Array((n + 1) * W);     // 0 斜（配对） 1 上（歌词字没听到） 2 左（多听出的字）
    let prev = new Float32Array(W), cur = new Float32Array(W);
    // 识别结果开头多出来的字不扣分（前奏里的杂音、幻听）
    for (let j = 0; j <= m; j++) { prev[j] = 0; tb[j] = 2; }
    for (let i = 1; i <= n; i++) {
      cur[0] = prev[0] + GAP; tb[i * W] = 1;
      const a = lyr[i - 1].c;
      for (let j = 1; j <= m; j++) {
        const d = prev[j - 1] + (a === asr[j - 1].c ? MATCH : MIS);
        const u = prev[j] + GAP;
        const l = cur[j - 1] + GAP;
        let best = d, b = 0;
        if (u > best) { best = u; b = 1; }
        if (l > best) { best = l; b = 2; }
        cur[j] = best; tb[i * W + j] = b;
      }
      [prev, cur] = [cur, prev];
    }
    // 结尾多出来的识别字也不扣分：从最后一行的最高分开始回溯
    let j = 0, bestV = -Infinity;
    for (let k = 0; k <= m; k++) if (prev[k] > bestV) { bestV = prev[k]; j = k; }
    let i = n;
    while (i > 0 && j > 0) {
      const b = tb[i * W + j];
      if (b === 0) { if (lyr[i - 1].c === asr[j - 1].c) match[i - 1] = j - 1; i--; j--; }
      else if (b === 1) i--;
      else j--;
    }
    return match;
  }

  // 根据比对结果估计每句的时间；返回 [{ start, end, conf }]（没把握的句子按字数插值，conf = 0）
  function roughTimes(lines, lang, t2s, words, total, audioStart) {
    const lyr = [], lineLen = [];
    lines.forEach((l, li) => {
      const u = normUnits(l.text, lang, t2s);
      lineLen.push(u.length);
      u.forEach((c, pos) => lyr.push({ c, line: li, pos }));
    });
    const asr = [];
    for (const w of words) {
      const u = normUnits(w.text, lang, t2s);
      const d = Math.max(0.02, w.end - w.start) / Math.max(1, u.length);
      u.forEach((c, k) => asr.push({ c, start: w.start + d * k, end: w.start + d * (k + 1) }));
    }
    const match = alignUnits(lyr, asr);
    const cd = clamp(median(asr.map(a => a.end - a.start)) || 0.3, 0.12, 0.6);
    const per = lines.map(() => []);
    lyr.forEach((u, i) => { if (match[i] >= 0) per[u.line].push({ pos: u.pos, a: asr[match[i]] }); });
    const res = lines.map((l, li) => {
      const ms = per[li], len = Math.max(1, lineLen[li]);
      const conf = ms.length / len;
      if (!ms.length || (ms.length < 2 && len > 3) || conf < 0.15) return { start: null, end: null, conf: 0, n: len };
      const start = median(ms.map(m => m.a.start - m.pos * cd));
      const end = median(ms.map(m => m.a.end + (len - 1 - m.pos) * cd));
      return { start: Math.max(0, start), end: Math.max(start + 0.5, end), conf, n: len };
    });
    // 顺序不对的（比后面的句子还晚 / 比前面的还早）当作没把握
    for (let pass = 0; pass < 2; pass++) {
      let lastStart = -Infinity;
      for (let i = 0; i < res.length; i++) {
        const r = res[i];
        if (r.start == null) continue;
        let nextStart = Infinity;
        for (let k = i + 1; k < res.length; k++) if (res[k].start != null) { nextStart = res[k].start; break; }
        if (r.start < lastStart - 0.5 || r.start > nextStart + 0.5) {
          // 和前后矛盾：留下比对上字更多的那个
          if (r.conf < 0.6) { r.start = r.end = null; r.conf = 0; continue; }
        }
        lastStart = r.start;
      }
    }
    // 插值：两个有把握的句子之间，没把握的句子按字数平分；开头 / 结尾没把握的按平时的语速往前 / 往后推
    const rates = res.filter(r => r.start != null && r.conf >= 0.3).map(r => (r.end - r.start) / (r.n + 2));
    const rate = clamp(median(rates) || 0.35, 0.15, 1);
    let i = 0;
    while (i < res.length) {
      if (res[i].start != null) { i++; continue; }
      let j = i;
      while (j < res.length && res[j].start == null) j++;
      const chars = res.slice(i, j).reduce((s, r) => s + r.n + 2, 0);
      const need = chars * rate * 1.2;
      let a, b;
      if (i > 0 && j < res.length) { a = res[i - 1].end; b = res[j].start; }
      else if (j < res.length) { b = res[j].start; a = Math.max(audioStart, Math.min(b - need, b - 1)); }
      else if (i > 0) { a = res[i - 1].end; b = Math.min(total, a + need); }
      else { a = audioStart; b = Math.min(total, a + Math.max(need, (total - a) * 0.9)); }
      if (b <= a) b = a + (j - i);
      let t = a;
      for (let k = i; k < j; k++) {
        const d = (b - a) * (res[k].n + 2) / chars;
        res[k].start = t; res[k].end = t + d * 0.9; res[k].conf = 0;
        t += d;
      }
      i = j;
    }
    return res;
  }

  // ---------------- 第 2 步：分窗口强制对齐 ----------------
  // 从第 i 句开始取一组句子，配一个 ≤28 秒的音频窗口。
  // 前面带上上一句当“引子”（结果不用）：句子之间的空档会被并进相邻的字，有了引子，空档就落在引子里，
  // 这一组第一句的开始时间才准。retry = 上一次窗口没装下（粗对齐估计偏早），这次用整 28 秒、按语速估计装几句。
  const LIMIT = 28;
  function nextChunk(i, rough, fine, total, retry, rate) {
    const n = rough.length;
    let ctx = i > 0 ? i - 1 : null;
    const ctxT = ctx != null ? (fine[ctx] || rough[ctx]) : null;
    let t0 = ctx != null ? Math.max(0, ctxT.start - 0.5) : Math.max(0, rough[i].start - 2);
    if (ctx != null && !retry && rough[i].end + 1.5 - t0 > LIMIT) { ctx = null; t0 = Math.max(0, rough[i].start - 1); }
    // 第一句没把握：窗口往前多放一些（最多到上一句、歌曲开头）
    if (!retry && rough[i].conf < 0.3) {
      const lo = ctx != null ? ctxT.start - 0.5 : i > 0 ? rough[i - 1].end - 0.5 : 0;
      t0 = Math.max(0, lo, Math.min(t0, rough[i].start - 6), rough[i].end + 1.5 - LIMIT);
    }
    const ids = [i];
    let chars = rough[i].n + (ctx != null ? rough[ctx].n : 0);
    let j = i + 1, t1;
    if (retry) {
      let used = (ctx != null ? (ctxT.end - ctxT.start) : 0) + (rough[i].n + 2) * rate;
      while (j < n && used + (rough[j].n + 2) * rate <= LIMIT * 0.75 && chars + rough[j].n <= 160) {
        used += (rough[j].n + 2) * rate; chars += rough[j].n; ids.push(j); j++;
      }
      t1 = Math.min(total, t0 + LIMIT);
    } else {
      while (j < n && rough[j].end + 1.5 - t0 <= LIMIT && chars + rough[j].n <= 160) { ids.push(j); chars += rough[j].n; j++; }
      const last = rough[j - 1], next = rough[j];
      t1 = last.end + 1.5;
      if (next) t1 = Math.max(last.end + 0.3, Math.min(t1, next.start + 0.2));
      // 最后一句没把握 / 已经是全曲最后：窗口往后多放一些
      if (last.conf < 0.3 || !next) t1 = Math.max(t1, Math.min(next ? next.start + 0.2 : Infinity, last.end + 6));
      t1 = Math.min(t1, t0 + 29.5, total || Infinity);
    }
    if (t1 <= t0 + 0.5) t1 = Math.min(t0 + 1, total || t0 + 1);
    return { ctx, lines: ids, t0, t1 };
  }
  const LEAD = 0.2;
  // 一组的强制对齐结果 → 每句开始 / 结束
  function chunkTimes(tokLines, t0) {
    const all = tokLines.flat();
    const m = clamp(median(all.map(t => t.end - t.start)) || 0.25, 0.08, 0.8);
    const capStart = Math.max(0.8, 3 * m), capEnd = Math.max(1.2, 4 * m);
    return tokLines.map(toks => {
      if (!toks.length) return null;
      const f = toks[0], l = toks[toks.length - 1];
      // 句子之间的空档会被并进前一句的最后一个字或后一句的第一个字，太长的截掉
      let s = f.start, e = l.end;
      if (f.end - f.start > capStart) s = f.end - Math.max(0.25, 1.5 * m);
      if (l.end - l.start > capEnd) e = l.start + capEnd;
      // 注意力给出的时间整体略偏晚（实测 0.15～0.35 秒），字幕宁可稍早出现
      // 每个字都挤在一起（平均不到 0.06 秒）说明这句不在窗口里
      const avg = (l.end - f.start) / toks.length;
      return { start: Math.max(0, t0 + s - LEAD), end: t0 + Math.max(e, s + 0.3), squeezed: toks.length > 1 && avg < 0.06 };
    });
  }

  // ---------------- 页面 ----------------
  function render(container) {
    container.innerHTML = `
      <div class="crop-tool lya">
        <label class="crop-drop" id="laDrop">
          <input type="file" accept="video/*,audio/*,.mkv,.mov,.m4a,.aac,.flac,.opus,.ogg,.wav,.mp3,.wma" id="laFile" hidden>
          <div class="crop-drop-icon">🎵</div>
          <div><strong>点击选择歌曲视频或音频</strong>，或把文件拖到这里</div>
          <div class="crop-hint">再贴上歌词，自动把每句歌词对上演唱时间，生成 SRT / LRC 字幕（中文 / 英语 / 日语 / 韩语）· 文件只在你的浏览器里处理，不会上传</div>
        </label>
        <div class="vc-unsupported" id="laUnsupported" hidden>
          当前浏览器版本太旧，无法在本地运行自动对齐。请使用新版 <strong>Chrome</strong> 或 <strong>Edge</strong> 浏览器打开本页。
        </div>

        <div class="crop-work" id="laWork" hidden>
          <div class="crop-compare">
            <section class="crop-pane">
              <div class="crop-pane-head">
                <strong>① 预览</strong>
                <span class="crop-pane-meta" id="laInfo"></span>
              </div>
              <div class="crop-pane-body ss-player" id="laPlayer"></div>
              <div class="ss-caption" id="laCaption"></div>
              <div class="crop-toolbar vs-bar">
                <button type="button" class="crop-btn" id="laChange">换一个文件</button>
              </div>
            </section>

            <section class="crop-pane">
              <div class="crop-pane-head"><strong>② 歌词</strong></div>
              <textarea id="laLyrics" class="la-lyrics" placeholder="把歌词贴在这里，一句一行。&#10;&#10;· 副歌重复的地方请按实际演唱写全（不要写“×2”）&#10;· “作词：”“作曲：”、[Chorus] 这类行会自动忽略&#10;· 带时间的 LRC 歌词也可以直接贴"></textarea>
              <div class="vs-opts la-opts">
                <label>歌词语言
                  <select id="laLang">${LANGS.map(o => `<option value="${o.value}">${o.label}</option>`).join('')}</select>
                  <span class="crop-hint" id="laLangGuess"></span>
                </label>
                <label>歌词格式
                  <select id="laTrans">
                    <option value="0">每行一句</option>
                    <option value="1">原文和翻译交替（每句下一行是翻译）</option>
                  </select>
                </label>
                <label>对齐模型
                  <select id="laModel">${MODELS.map(o => `<option value="${o.value}">${o.label}</option>`).join('')}</select>
                </label>
                <div class="crop-hint">模型第一次使用时下载，之后保存在浏览器里（和「语音识别字幕」共用）。唱歌比说话难识别得多，建议用“高精度”。</div>
              </div>
              <div class="vc-progress" id="laProgress" hidden>
                <div class="vc-bar"><div id="laBar"></div></div>
                <span id="laPct">0%</span>
              </div>
              <div class="vc-msg" id="laMsg"></div>
              <div class="crop-actions">
                <button type="button" class="crop-btn primary" id="laRun">自动对齐</button>
                <button type="button" class="crop-btn" id="laManual" title="不用自动对齐，边听边按空格给每句打时间">手动打点</button>
                <button type="button" class="crop-btn" id="laCancel" hidden>停止</button>
              </div>
              <div class="crop-hint vs-note">
                说明：自动对齐在你的电脑上运行，一首 4 分钟的歌用“高精度”大约要 5～15 分钟（看电脑性能）。
                伴奏很响、和声多、说唱很快、拖长音的地方容易对不准，<strong>结果一定要在下面检查一遍</strong>：
                标黄的句子是没把握的，重点听一下。
              </div>
            </section>
          </div>

          <section class="crop-pane vs-result la-result" id="laResult" hidden>
            <div class="crop-pane-head">
              <strong>③ 校对时间轴 <span class="crop-pane-meta" id="laCount"></span></strong>
              <span class="crop-hint">点一句选中它，再用下面的按钮或拖动色块调整</span>
            </div>

            <div class="la-tl-bar">
              <button type="button" class="crop-btn" id="laPlay">▶ 播放</button>
              <span class="la-now" id="laNow">00:00.00</span>
              <span class="la-sp"></span>
              <label class="crop-hint">显示范围
                <select id="laZoom">
                  <option value="10">10 秒</option>
                  <option value="20" selected>20 秒</option>
                  <option value="40">40 秒</option>
                  <option value="0">整首</option>
                </select>
              </label>
            </div>
            <div class="la-timeline" id="laTimeline"><canvas id="laCanvas"></canvas></div>
            <div class="crop-hint la-tl-hint">时间轴：灰色是声音波形，蓝色块是每句歌词。点空白处跳到那里；拖动色块整体移动，拖动色块左右边缘调整开始 / 结束。</div>

            <div class="la-tools">
              <div class="la-sel" id="laSel">先在下面列表或时间轴上点一句</div>
              <div class="la-btns">
                <span class="la-grp"><b>开始</b>
                  <button type="button" class="crop-btn" data-act="s-0.1">−0.1</button>
                  <button type="button" class="crop-btn" data-act="s+0.1">+0.1</button>
                  <button type="button" class="crop-btn" data-act="s=now" title="把开始时间设为当前播放位置">设为当前</button>
                </span>
                <span class="la-grp"><b>结束</b>
                  <button type="button" class="crop-btn" data-act="e-0.1">−0.1</button>
                  <button type="button" class="crop-btn" data-act="e+0.1">+0.1</button>
                  <button type="button" class="crop-btn" data-act="e=now" title="把结束时间设为当前播放位置">设为当前</button>
                </span>
                <span class="la-grp"><b>整句</b>
                  <button type="button" class="crop-btn" data-act="m-0.1">−0.1</button>
                  <button type="button" class="crop-btn" data-act="m+0.1">+0.1</button>
                  <button type="button" class="crop-btn" data-act="playline">▶ 只播这句</button>
                </span>
              </div>
              <label class="vc-check la-after"><input type="checkbox" id="laAfter"> 调整开始时间 / 整句移动时，后面所有句子跟着一起移动</label>
              <div class="la-btns">
                <span class="la-grp"><b>全部平移</b>
                  <button type="button" class="crop-btn" data-act="all-0.5">−0.5 秒</button>
                  <button type="button" class="crop-btn" data-act="all-0.1">−0.1 秒</button>
                  <button type="button" class="crop-btn" data-act="all+0.1">+0.1 秒</button>
                  <button type="button" class="crop-btn" data-act="all+0.5">+0.5 秒</button>
                </span>
                <span class="la-grp">
                  <button type="button" class="crop-btn" id="laUndo" title="撤销（Ctrl+Z）">↶ 撤销</button>
                  <button type="button" class="crop-btn" id="laTap">🎯 打点模式</button>
                </span>
              </div>
              <div class="la-tap" id="laTapPanel" hidden>
                <div>打点模式：播放歌曲，<strong>每句开始唱的时候按一下空格键</strong>（或点下面的大按钮），当前句的开始时间就定在那一刻，然后自动跳到下一句。</div>
                <div class="la-tap-line" id="laTapLine"></div>
                <div class="la-btns">
                  <button type="button" class="crop-btn primary la-tap-btn" id="laTapBtn">这一句开始了（空格）</button>
                  <button type="button" class="crop-btn" id="laTapEnd" title="可选：一句唱完、后面有较长间奏时按，设定这句的结束时间">这一句唱完了（回车）</button>
                  <button type="button" class="crop-btn" id="laTapBack">← 退回上一句</button>
                </div>
                <div class="crop-hint">按键会自动减去 0.15 秒的反应时间。按错了可以点“退回上一句”或“撤销”，从那句前面一点重新播放再按。</div>
              </div>
            </div>

            <div class="vs-list la-list" id="laList"></div>
            <div class="crop-actions la-export">
              <label class="vc-check"><input type="checkbox" id="laHold"> 导出时每句一直显示到下一句开始（中间不留空白）</label>
            </div>
            <div class="crop-actions">
              <button type="button" class="crop-btn" id="laCopy">复制 LRC 文字</button>
              <button type="button" class="crop-btn primary" id="laSrt">导出 SRT 字幕</button>
              <button type="button" class="crop-btn primary" id="laLrc">导出 LRC 歌词</button>
            </div>
          </section>
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const drop = $('laDrop'), fileInput = $('laFile'), work = $('laWork');
    const player = $('laPlayer'), caption = $('laCaption'), msg = $('laMsg');
    const runBtn = $('laRun'), manualBtn = $('laManual'), cancelBtn = $('laCancel');
    const lyricsBox = $('laLyrics'), list = $('laList');
    const canvas = $('laCanvas'), tlBox = $('laTimeline');

    if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') $('laUnsupported').hidden = false;

    let file = null, fileName = 'song', srcUrl = null, media = null, D = 0;
    let audio16 = null, dbFrames = null, decodeJob = null, decodeP = null;
    let running = null;
    let lines = [];           // [{ text, trans, start, end, conf }]
    let sel = -1;
    let lang = 'zh';
    const undoStack = [];

    // ---------- 载入文件 ----------
    function loadFile(f) {
      if (!f || running) return;
      const isVideo = f.type.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv|avi|ts|mts|flv|3gp)$/i.test(f.name || '');
      const isAudio = f.type.startsWith('audio/') || /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|wma|aiff?)$/i.test(f.name || '');
      if (!isVideo && !isAudio) { alert('请选择视频或音频文件'); return; }
      file = f;
      fileName = (f.name || 'song').replace(/\.[^.]+$/, '') || 'song';
      if (srcUrl) URL.revokeObjectURL(srcUrl);
      srcUrl = URL.createObjectURL(f);
      if (media) media.pause();
      player.innerHTML = '';
      media = document.createElement(isVideo ? 'video' : 'audio');
      media.controls = true;
      media.preload = 'auto';
      media.playsInline = true;
      media.className = isVideo ? 'ss-video' : 'ss-audio';
      player.appendChild(media);
      media.addEventListener('timeupdate', onTime);
      media.addEventListener('seeked', onTime);
      media.addEventListener('play', () => { $('laPlay').textContent = '⏸ 暂停'; tick(); });
      media.addEventListener('pause', () => { $('laPlay').textContent = '▶ 播放'; onTime(); });

      if (decodeJob) decodeJob.cancel = true;
      audio16 = null; dbFrames = null; decodeP = null;
      const ready = dur => {
        D = dur || 0;
        drop.hidden = true; work.hidden = false;
        $('laInfo').textContent = `${isVideo ? '视频' : '音频'} · ${fmtTime(D)} · ${(f.size / 1048576).toFixed(1)} MB`;
        msg.textContent = ''; $('laProgress').hidden = true;
        startDecode();
        drawTimeline();
      };
      media.onloadedmetadata = () => {
        if (isFinite(media.duration) && media.duration > 0) ready(media.duration);
        else probeDuration(f).then(ready).catch(() => ready(0));
      };
      media.onerror = () => {
        probeDuration(f).then(d => {
          ready(d);
          msg.textContent = '浏览器不能直接播放这个文件（无法边听边校对），建议先用「视频裁剪」或其他工具转成 MP4 / MP3。';
        }).catch(() => alert('无法读取这个文件，可能格式不支持。可以先转成 MP4 / MP3 再试'));
      };
      media.src = srcUrl;
    }
    async function probeDuration(f) {
      const MB = await loadMediabunny();
      const input = new MB.Input({ source: new MB.BlobSource(f), formats: MB.ALL_FORMATS });
      try { return await input.computeDuration(); } finally { try { input.dispose(); } catch (e) {} }
    }
    // 读入声音（用于画波形和自动对齐），载入文件后就在后台开始
    function startDecode(onProgress) {
      if (decodeP) return decodeP;
      const job = { cancel: false };
      decodeJob = job;
      const f = file;
      decodeP = decodeAudio(f, p => { if (job.onProgress) job.onProgress(p); }, job).then(a => {
        if (job.cancel || f !== file) throw new Error('canceled');
        audio16 = a;
        dbFrames = frameDb(a);
        if (!D) D = a.length / SR;
        drawTimeline();
        return a;
      });
      decodeP.catch(err => { if (decodeJob === job) decodeP = null; if (err.message !== 'canceled') console.warn(err); });
      if (onProgress) job.onProgress = onProgress;
      return decodeP;
    }
    fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
    ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
    drop.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) loadFile(f); });
    $('laChange').addEventListener('click', () => { if (!running) { fileInput.value = ''; fileInput.click(); } });

    // ---------- 设置 ----------
    try {
      const saved = JSON.parse(localStorage.getItem('lyrics-align-opts') || '{}');
      if (saved.model && MODELS.some(o => o.value === saved.model)) $('laModel').value = saved.model;
      if (saved.trans) $('laTrans').value = saved.trans;
      if (saved.hold) $('laHold').checked = true;
    } catch (e) {}
    const saveOpts = () => {
      try {
        localStorage.setItem('lyrics-align-opts', JSON.stringify({
          model: $('laModel').value, trans: $('laTrans').value, hold: $('laHold').checked
        }));
      } catch (e) {}
    };
    ['laModel', 'laTrans', 'laHold'].forEach(id => $(id).addEventListener('change', saveOpts));
    function updateGuess() {
      const t = lyricsBox.value;
      $('laLangGuess').textContent = !$('laLang').value && t.trim() ? `（看起来是${LANG_NAME[guessLang(t)]}）` : '';
    }
    lyricsBox.addEventListener('input', updateGuess);
    $('laLang').addEventListener('change', updateGuess);

    function setProgress(p) {
      $('laProgress').hidden = false;
      $('laBar').style.width = (p * 100).toFixed(1) + '%';
      $('laPct').textContent = Math.floor(p * 100) + '%';
    }

    function readLyrics() {
      const parsed = parseLyrics(lyricsBox.value, $('laTrans').value === '1');
      if (!parsed.length) { alert('请先在“② 歌词”里贴上歌词'); lyricsBox.focus(); return null; }
      lang = $('laLang').value || guessLang(parsed.map(p => p.text).join('\n'));
      return parsed;
    }
    function confirmReplace() {
      return !lines.some(l => l.start != null) || confirm('重新开始会替换下面已经校对的时间，确定吗？');
    }

    // ---------- 手动打点 ----------
    manualBtn.addEventListener('click', () => {
      if (!file || running) return;
      const parsed = readLyrics();
      if (!parsed || !confirmReplace()) return;
      pushUndo();
      lines = parsed.map(p => ({ text: p.text, trans: p.trans, start: p.t, end: null, conf: p.t != null ? 1 : -1 }));
      fillEnds();
      sel = 0;
      showResult();
      setTap(true);
      if (media) { media.currentTime = 0; }
      msg.textContent = '已进入打点模式：播放歌曲，每句开始唱时按空格键。';
      $('laResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    // ---------- 自动对齐 ----------
    async function run() {
      if (!file || running) return;
      const parsed = readLyrics();
      if (!parsed || !confirmReplace()) return;
      const model = $('laModel').value;
      const job = { cancel: false };
      running = job;
      runBtn.disabled = true; manualBtn.disabled = true; cancelBtn.hidden = false;
      if (media) media.pause();
      setTap(false);
      const started = performance.now();
      try {
        msg.textContent = '正在读取声音…';
        setProgress(0);
        let dlP = 0, decP = audio16 ? 1 : 0;
        const mInfo = MODELS.find(m => m.value === model);
        const showLoad = () => setProgress(0.03 * decP + 0.04 * dlP);
        const workerP = getWorker(model, (loaded, total) => {
          dlP = total ? loaded / total : 0;
          if (dlP < 1) msg.textContent = `正在下载对齐模型（第一次使用需要，约 ${mInfo.mb} MB）… ${(loaded / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB`;
          showLoad();
        });
        workerP.catch(() => {});
        const t2sP = lang === 'zh' ? getT2S().catch(() => null) : Promise.resolve(null);
        const audio = await startDecode(p => { decP = p; showLoad(); });
        if (job.cancel) throw new Error('canceled');
        const total = audio.length / SR;
        const segs = segment(audio, dbFrames);
        if (!segs.length) throw new Error('这个文件里几乎没有声音');
        const segSec = segs.reduce((a, s) => a + (s.e - s.s), 0) / SR;
        if (dlP < 1) msg.textContent = '正在加载对齐模型…';
        const w = await workerP;
        const t2s = await t2sP;
        if (job.cancel) throw new Error('canceled');

        // 第 1 步：识别（占进度的 7%~80%）
        const words = [];
        const runStart = performance.now();
        let doneSec = 0;
        for (let i = 0; i < segs.length; i++) {
          if (job.cancel) throw new Error('canceled');
          const seg = segs[i];
          const off = seg.s / SR, segDur = (seg.e - seg.s) / SR;
          const res = await callWorker(w, { type: 'run', audio: audio.slice(seg.s, seg.e), language: lang });
          let rep = 0, prevText = '';
          for (const x of res.words) {
            const s = clamp(x.start, 0, segDur), e = clamp(x.end, s, segDur);
            if (e - s < 0.01 && x.start > segDur) continue;
            // Whisper 听不清时会陷入循环（同一个词重复很多遍），只留前两遍
            const tx = x.text.trim();
            rep = tx === prevText ? rep + 1 : 0; prevText = tx;
            if (rep >= 2) continue;
            words.push({ text: x.text, start: off + s, end: off + e });
          }
          doneSec += segDur;
          const el = (performance.now() - runStart) / 1000;
          const left = el / doneSec * (segSec - doneSec) * 1.15;
          setProgress(0.07 + 0.73 * doneSec / segSec);
          msg.textContent = `第 1 步：听歌识别… ${fmtTime(off + segDur)} / ${fmtTime(total)}` + (i + 1 < segs.length ? `，预计还要 ${fmtDur(left)}` : '');
        }
        if (job.cancel) throw new Error('canceled');

        const rough = roughTimes(parsed, lang, t2s, words, total, segs[0].s / SR);
        // 歌词里自带 LRC 时间的，直接当作粗对齐结果
        parsed.forEach((p, i) => { if (p.t != null && rough[i].conf < 0.5) { rough[i].start = p.t; rough[i].conf = 0.5; } });

        // 第 2 步：强制对齐（80%~100%）
        const n = parsed.length;
        const fine = rough.map(() => null);
        const lineText = p => p.text.replace(/\s+/g, ' ');
        const chunks = [];
        let i = 0, retry = false, guard = 0;
        while (i < n && guard++ < n * 3) {
          if (job.cancel) throw new Error('canceled');
          const rates = fine.map((f, k) => f ? (f.end - f.start) / (rough[k].n + 2) : null).filter(v => v != null);
          const rate = clamp(median(rates) || 0.35, 0.12, 1);
          const ch = nextChunk(i, rough, fine, total, retry, rate);
          chunks.push(ch);
          msg.textContent = `第 2 步：逐字精细对齐… 第 ${i + 1} / ${n} 句`;
          let accepted = 0;
          try {
            const res = await callWorker(w, {
              type: 'align',
              audio: audio.slice(Math.floor(ch.t0 * SR), Math.floor(ch.t1 * SR)),
              language: lang,
              lines: (ch.ctx != null ? [ch.ctx, ...ch.lines] : ch.lines).map(k => lineText(parsed[k]))
            });
            const times = chunkTimes(res.lines, ch.t0);
            const off = ch.ctx != null ? 1 : 0;
            for (let k = 0; k < ch.lines.length; k++) {
              const t = times[k + off];
              // 挤在窗口最后、或字都挤成一团：这句（和后面的）没装进窗口，下一轮重新对
              if (!t || t.squeezed || t.start >= ch.t1 - 0.4) break;
              fine[ch.lines[k]] = t;
              accepted++;
            }
          } catch (err) {
            if (err.message === 'canceled') throw err;
            console.warn('align chunk failed', err);
          }
          if (accepted === ch.lines.length) { i += accepted; retry = false; }
          else if (accepted > 0) { i += accepted; retry = true; }
          else if (!retry) retry = true;
          else { i++; retry = false; }        // 实在对不上，这句用粗对齐的时间
          setProgress(0.8 + 0.2 * i / n);
        }

        pushUndo();
        lines = parsed.map((p, i) => {
          const r = rough[i], f = fine[i];
          let start = r.start, end = r.end;
          // 精细结果和有把握的粗结果差太远时，不信精细结果
          if (f && !(r.conf >= 0.5 && Math.abs(f.start - r.start) > 3)) { start = f.start; end = f.end; }
          return { text: p.text, trans: p.trans, start, end, conf: r.conf };
        });
        tidy();
        sel = 0;
        showResult();
        setProgress(1);
        const weak = lines.filter(l => l.conf < 0.3).length;
        msg.textContent = `完成，用时 ${fmtDur((performance.now() - started) / 1000)}（${LANG_NAME[lang]}，共 ${lines.length} 句）。` +
          (weak ? `有 ${weak} 句标黄（没把握），请重点检查。` : '请播放检查一遍再导出。');
      } catch (err) {
        if (err && err.message === 'canceled') {
          msg.textContent = '已停止。';
          killWorker();
        } else {
          console.error(err);
          msg.textContent = '对齐失败：' + (err && err.message || err);
          if (err && /memory|内存|allocation/i.test(err.message || '')) msg.textContent += '（可能是内存不够，试试“标准”模型）';
        }
        $('laProgress').hidden = true;
      } finally {
        running = null;
        runBtn.disabled = false; manualBtn.disabled = false; cancelBtn.hidden = true;
      }
    }
    runBtn.addEventListener('click', run);
    cancelBtn.addEventListener('click', () => {
      if (!running) return;
      running.cancel = true;
      killWorker();
      msg.textContent = '正在停止…';
    });

    // ---------- 时间整理 ----------
    // 开始时间按顺序、不重叠；结束时间不超过下一句开始
    function tidy() {
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (l.start == null) continue;
        l.start = Math.max(0, l.start);
        if (l.end == null || l.end <= l.start) l.end = l.start + 2;
        const next = lines.slice(i + 1).find(x => x.start != null);
        if (next && l.end > next.start - 0.05) l.end = Math.max(l.start + 0.1, next.start - 0.05);
        if (D && l.end > D) l.end = D;
      }
    }
    // 只有开始时间的句子：结束 = 下一句开始（最长 8 秒）
    function fillEnds() {
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (l.start == null) { l.end = null; continue; }
        const next = lines.slice(i + 1).find(x => x.start != null);
        if (l.end == null || l.end <= l.start) l.end = Math.min(next ? next.start - 0.05 : l.start + 5, l.start + 8);
        if (l.end <= l.start) l.end = l.start + 0.1;
      }
    }

    // ---------- 撤销 ----------
    function pushUndo() {
      undoStack.push(JSON.stringify({ lines, sel }));
      if (undoStack.length > 200) undoStack.shift();
    }
    function undo() {
      const s = undoStack.pop();
      if (!s) return;
      const o = JSON.parse(s);
      lines = o.lines; sel = o.sel;
      renderList(); drawTimeline(); updateSel();
    }
    $('laUndo').addEventListener('click', undo);

    // ---------- 结果列表 ----------
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    function showResult() {
      $('laResult').hidden = false;
      renderList(); updateSel();
      requestAnimationFrame(drawTimeline);
    }
    function confClass(l) {
      if (l.start == null) return 'none';
      if (l.conf < 0) return 'manual';
      return l.conf >= 0.3 ? 'ok' : 'weak';
    }
    function renderList() {
      $('laCount').textContent = lines.length ? `共 ${lines.length} 句` : '';
      list.innerHTML = lines.map((l, i) => `
        <div class="vs-row la-row ${i === sel ? 'sel' : ''}" data-i="${i}">
          <span class="vs-idx"><i class="la-dot ${confClass(l)}" title="${{ ok: '比对上了', weak: '没把握，请检查', none: '还没有时间', manual: '' }[confClass(l)]}"></i>${i + 1}</span>
          <div class="vs-times">
            <input type="text" class="vs-time" data-k="start" value="${fmtTime(l.start)}" placeholder="开始" title="开始时间">
            <input type="text" class="vs-time" data-k="end" value="${fmtTime(l.end)}" placeholder="结束" title="结束时间">
          </div>
          <div class="la-texts">
            <input type="text" class="vs-text la-text" data-k="text" value="${esc(l.text)}">
            ${l.trans || $('laTrans').value === '1' ? `<input type="text" class="vs-text la-text la-trans" data-k="trans" value="${esc(l.trans || '')}" placeholder="翻译">` : ''}
          </div>
          <div class="vs-ops">
            <button type="button" class="crop-btn" data-op="play" title="只播这一句">▶</button>
            <button type="button" class="crop-btn" data-op="ins" title="在这句后面插入一句">＋</button>
            <button type="button" class="crop-btn" data-op="del" title="删除这一句">✕</button>
          </div>
        </div>`).join('');
      highlight();
    }
    function refreshRow(i) {
      const row = list.querySelector(`.la-row[data-i="${i}"]`);
      if (!row) return;
      const l = lines[i];
      row.querySelector('[data-k="start"]').value = fmtTime(l.start);
      row.querySelector('[data-k="end"]').value = fmtTime(l.end);
      const dot = row.querySelector('.la-dot');
      dot.className = 'la-dot ' + confClass(l);
    }
    function refreshAll() {
      lines.forEach((_, i) => refreshRow(i));
      drawTimeline(); updateSel(); highlight();
    }
    function select(i, seek) {
      if (i < 0 || i >= lines.length) return;
      sel = i;
      list.querySelectorAll('.la-row.sel').forEach(r => r.classList.remove('sel'));
      const row = list.querySelector(`.la-row[data-i="${i}"]`);
      if (row) {
        row.classList.add('sel');
        const lr = list.getBoundingClientRect(), rr = row.getBoundingClientRect();
        if (rr.top < lr.top || rr.bottom > lr.bottom) list.scrollTop += rr.top - lr.top - lr.height / 3;
      }
      if (seek && media && lines[i].start != null) media.currentTime = lines[i].start;
      updateSel(); drawTimeline();
    }
    function updateSel() {
      const l = lines[sel];
      $('laSel').innerHTML = l
        ? `第 ${sel + 1} 句：<strong>${esc(l.text)}</strong>　<span class="crop-hint">${l.start != null ? fmtTime(l.start) + ' → ' + fmtTime(l.end) : '还没有时间'}</span>`
        : '先在下面列表或时间轴上点一句';
      updateTapLine();
    }
    list.addEventListener('focusin', e => {
      const row = e.target.closest('.la-row');
      if (row && +row.dataset.i !== sel) select(+row.dataset.i, false);
    });
    list.addEventListener('click', e => {
      const row = e.target.closest('.la-row');
      if (!row) return;
      const i = +row.dataset.i;
      const btn = e.target.closest('button');
      if (!btn) { if (i !== sel || e.target === row || e.target.classList.contains('vs-idx')) select(i, !e.target.closest('input')); return; }
      if (btn.dataset.op === 'del') {
        pushUndo(); lines.splice(i, 1);
        if (sel >= lines.length) sel = lines.length - 1;
        renderList(); drawTimeline(); updateSel();
      } else if (btn.dataset.op === 'ins') {
        pushUndo();
        const l = lines[i], next = lines[i + 1];
        const s = l.end != null ? l.end + 0.05 : null;
        lines.splice(i + 1, 0, { text: '', trans: '', start: s, end: s != null ? Math.min(s + 2, next && next.start != null ? next.start - 0.05 : s + 2) : null, conf: -1 });
        sel = i + 1;
        renderList(); drawTimeline(); updateSel();
        const inp = list.querySelector(`.la-row[data-i="${i + 1}"] .la-text`);
        if (inp) inp.focus();
      } else if (btn.dataset.op === 'play') { select(i, false); playLine(i); }
    });
    list.addEventListener('change', e => {
      const row = e.target.closest('.la-row');
      if (!row) return;
      const l = lines[+row.dataset.i], k = e.target.dataset.k;
      if (k === 'text' || k === 'trans') { pushUndo(); l[k] = e.target.value; updateSel(); drawTimeline(); return; }
      if (k === 'start' || k === 'end') {
        const v = e.target.value.trim();
        pushUndo();
        if (!v) { if (k === 'start') { l.start = null; l.end = null; } else l.end = null; fillEnds(); }
        else {
          const t = parseTime(v);
          if (!isNaN(t)) { l[k] = clamp(t, 0, D || Infinity); if (k === 'start' && l.conf !== -1) l.conf = 1; fillEnds(); }
        }
        refreshAll();
      }
    });

    // ---------- 选中句的调整 ----------
    function shiftFrom(i, d) {
      for (let k = i + 1; k < lines.length; k++) {
        if (lines[k].start != null) { lines[k].start = Math.max(0, lines[k].start + d); lines[k].end = Math.max(lines[k].start + 0.1, lines[k].end + d); }
      }
    }
    function act(a) {
      const now = media ? media.currentTime : 0;
      if (a.startsWith('all')) {
        const d = parseFloat(a.slice(3));
        pushUndo();
        lines.forEach(l => { if (l.start != null) { l.start = Math.max(0, l.start + d); l.end = Math.max(l.start + 0.1, l.end + d); } });
        refreshAll();
        return;
      }
      const l = lines[sel];
      if (!l) return;
      if (a === 'playline') { playLine(sel); return; }
      const after = $('laAfter').checked;
      pushUndo();
      const kind = a[0];
      if (a.endsWith('=now')) {
        if (kind === 's') {
          const old = l.start;
          l.start = now;
          if (l.end == null || l.end <= l.start) l.end = null;
          if (after && old != null) shiftFrom(sel, now - old);
          // 前一句的结束不能晚于这句开始
          const prev = lines.slice(0, sel).reverse().find(x => x.start != null);
          if (prev && prev.end > now - 0.05) prev.end = Math.max(prev.start + 0.1, now - 0.05);
          fillEnds();
        } else {
          if (l.start == null || now <= l.start) { alert('结束时间要在开始时间之后'); undoStack.pop(); return; }
          l.end = now;
        }
        if (l.conf !== -1) l.conf = 1;
      } else {
        if (l.start == null) { undoStack.pop(); return; }
        const d = parseFloat(a.slice(1));
        if (kind === 's') { l.start = clamp(l.start + d, 0, l.end - 0.1); if (after) shiftFrom(sel, d); }
        else if (kind === 'e') l.end = Math.max(l.start + 0.1, l.end + d);
        else { const dd = Math.max(d, -l.start); l.start += dd; l.end += dd; if (after) shiftFrom(sel, dd); }
        if (l.conf !== -1) l.conf = 1;
      }
      refreshAll();
    }
    container.querySelector('.la-tools').addEventListener('click', e => {
      const b = e.target.closest('button[data-act]');
      if (b) act(b.dataset.act);
    });

    // ---------- 播放 ----------
    let stopAt = null;
    function playLine(i) {
      const l = lines[i];
      if (!media || !l || l.start == null) return;
      media.currentTime = l.start;
      stopAt = l.end;
      media.play().catch(() => {});
    }
    $('laPlay').addEventListener('click', () => {
      if (!media) return;
      stopAt = null;
      if (media.paused) media.play().catch(() => {}); else media.pause();
    });
    let raf = 0;
    function tick() {
      cancelAnimationFrame(raf);
      const loop = () => {
        onTime();
        if (media && !media.paused) raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);
    }
    let lastCur = -2;
    function onTime() {
      if (!media) return;
      const t = media.currentTime;
      if (stopAt != null && t >= stopAt) { media.pause(); stopAt = null; }
      $('laNow').textContent = fmtTime(t);
      highlight();
      followView(t);
      drawTimeline();
    }
    function curIndex(t) {
      let cur = -1;
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (l.start != null && t >= l.start && t < l.end) { cur = i; break; }
      }
      return cur;
    }
    function highlight() {
      if (!media) return;
      const cur = curIndex(media.currentTime);
      const l = lines[cur];
      caption.innerHTML = l ? esc(l.text) + (l.trans ? `<div class="la-cap-trans">${esc(l.trans)}</div>` : '') : '';
      if (cur !== lastCur) {
        list.querySelectorAll('.la-row.now').forEach(r => r.classList.remove('now'));
        const row = list.querySelector(`.la-row[data-i="${cur}"]`);
        if (row) row.classList.add('now');
        lastCur = cur;
      }
    }

    // ---------- 打点模式 ----------
    let tapOn = false;
    const REACT = 0.15;
    function setTap(on) {
      tapOn = on;
      $('laTapPanel').hidden = !on;
      $('laTap').classList.toggle('primary', on);
      $('laTap').textContent = on ? '🎯 退出打点' : '🎯 打点模式';
      updateTapLine();
    }
    function updateTapLine() {
      if (!tapOn) return;
      const l = lines[sel];
      const next = lines[sel + 1];
      $('laTapLine').innerHTML = l
        ? `<div class="la-tap-cur">第 ${sel + 1} 句：${esc(l.text)}</div>` + (next ? `<div class="crop-hint">下一句：${esc(next.text)}</div>` : '<div class="crop-hint">（最后一句）</div>')
        : '';
    }
    $('laTap').addEventListener('click', () => {
      setTap(!tapOn);
      if (tapOn && sel < 0) select(0, false);
    });
    function tapStart() {
      if (!media || sel < 0 || sel >= lines.length) return;
      const t = Math.max(0, media.currentTime - (media.paused ? 0 : REACT));
      pushUndo();
      const l = lines[sel];
      l.start = t; l.end = null; l.conf = -1;
      for (let k = sel - 1; k >= 0; k--) {
        const p = lines[k];
        if (p.start == null) continue;
        if (p.end == null || p.end > t - 0.05 || p.end <= p.start) p.end = Math.max(p.start + 0.1, Math.min(t - 0.05, p.start + 8));
        break;
      }
      // 后面已有的时间如果比这句还早，清掉（重新打）
      for (let k = sel + 1; k < lines.length; k++) if (lines[k].start != null && lines[k].start <= t) { lines[k].start = null; lines[k].end = null; }
      fillEnds();
      if (sel < lines.length - 1) sel++;
      refreshAll();
      select(sel, false);
    }
    function tapEnd() {
      if (!media) return;
      const t = Math.max(0, media.currentTime - (media.paused ? 0 : REACT));
      // 结束的是最近一句已经开始的
      let k = sel;
      while (k >= 0 && (lines[k].start == null || lines[k].start > t)) k--;
      if (k < 0) return;
      pushUndo();
      lines[k].end = Math.max(lines[k].start + 0.1, t);
      refreshAll();
    }
    $('laTapBtn').addEventListener('click', tapStart);
    $('laTapEnd').addEventListener('click', tapEnd);
    $('laTapBack').addEventListener('click', () => {
      if (sel > 0) select(sel - 1, false);
      const l = lines[sel];
      if (media && l && l.start != null) media.currentTime = Math.max(0, l.start - 2);
    });
    const onKey = e => {
      if (!container.isConnected || $('laResult').hidden) return;
      const tag = (e.target.tagName || '').toLowerCase();
      const typing = tag === 'textarea' || (tag === 'input' && e.target.type === 'text') || tag === 'select';
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) { e.preventDefault(); undo(); return; }
      if (!tapOn || typing) return;
      if (e.code === 'Space') { e.preventDefault(); tapStart(); }
      else if (e.key === 'Enter') { e.preventDefault(); tapEnd(); }
    };
    document.addEventListener('keydown', onKey);

    // ---------- 时间轴 ----------
    let view0 = 0;                  // 显示范围的起点（秒）
    const span = () => { const z = +$('laZoom').value; return z > 0 && D > 0 ? Math.min(z, D) : Math.max(D, 1); };
    function followView(t) {
      const s = span();
      if (D <= s) { view0 = 0; return; }
      if (t < view0 || t > view0 + s * 0.85) view0 = clamp(t - s * 0.15, 0, D - s);
    }
    $('laZoom').addEventListener('change', () => { if (media) { view0 = 0; followView(media.currentTime); } drawTimeline(); });
    function drawTimeline() {
      if ($('laResult').hidden) return;
      const dpr = window.devicePixelRatio || 1;
      const W = tlBox.clientWidth, H = 96;
      if (!W) return;
      if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
        canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
        canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
      }
      const g = canvas.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      const s = span(), x = t => (t - view0) / s * W;
      // 刻度
      g.fillStyle = '#9ca3af'; g.font = '10px sans-serif';
      const step = s <= 12 ? 1 : s <= 25 ? 2 : s <= 60 ? 5 : s <= 180 ? 15 : 30;
      for (let t = Math.ceil(view0 / step) * step; t <= view0 + s; t += step) {
        const px = x(t);
        g.fillRect(px, 0, 1, 4);
        g.fillText(fmtTime(t).replace(/\.\d+$/, ''), px + 2, 11);
      }
      // 波形
      const wTop = 14, wH = 38;
      if (dbFrames) {
        g.fillStyle = '#d1d5db';
        const fps = 50;
        for (let px = 0; px < W; px++) {
          const a = Math.floor((view0 + px / W * s) * fps), b = Math.max(a + 1, Math.floor((view0 + (px + 1) / W * s) * fps));
          let mx = -100;
          for (let f = a; f < b && f < dbFrames.length; f++) if (dbFrames[f] > mx) mx = dbFrames[f];
          const v = clamp((mx + 50) / 50, 0, 1);
          const h = v * wH;
          g.fillRect(px, wTop + (wH - h) / 2, 1, Math.max(1, h));
        }
      } else {
        g.fillStyle = '#9ca3af';
        g.fillText(decodeP ? '正在读取波形…' : '', 6, wTop + wH / 2);
      }
      // 每句的色块
      const bTop = 56, bH = 34;
      lines.forEach((l, i) => {
        if (l.start == null) return;
        const x0 = x(l.start), x1 = x(l.end);
        if (x1 < 0 || x0 > W) return;
        const weak = l.conf >= 0 && l.conf < 0.3;
        g.fillStyle = i === sel ? '#f97316' : weak ? '#fbbf24' : '#3b82f6';
        g.globalAlpha = i === sel ? 0.95 : 0.75;
        g.fillRect(x0, bTop, Math.max(2, x1 - x0), bH);
        g.globalAlpha = 1;
        g.fillStyle = i === sel ? '#c2410c' : '#1e3a8a';
        g.fillRect(x0, bTop, 2, bH);
        g.save();
        g.beginPath(); g.rect(x0 + 3, bTop, Math.max(0, x1 - x0 - 5), bH); g.clip();
        g.fillStyle = '#fff'; g.font = '12px sans-serif';
        g.fillText(`${i + 1}. ${l.text}`, x0 + 5, bTop + 21);
        g.restore();
      });
      // 播放位置
      if (media) {
        const px = x(media.currentTime);
        g.fillStyle = '#ef4444';
        g.fillRect(px - 1, 0, 2, H);
      }
    }
    window.addEventListener('resize', drawTimeline);

    // 拖动
    let drag = null;
    const EDGE = 7;
    function hit(px, py) {
      const W = tlBox.clientWidth, s = span();
      const x = t => (t - view0) / s * W;
      if (py < 52) return null;
      // 选中的句子优先
      const order = lines.map((_, i) => i).sort((a, b) => (b === sel) - (a === sel));
      for (const i of order) {
        const l = lines[i];
        if (l.start == null) continue;
        const x0 = x(l.start), x1 = x(l.end);
        if (px >= x0 - EDGE && px <= x1 + EDGE) {
          if (Math.abs(px - x0) <= EDGE) return { i, mode: 's' };
          if (Math.abs(px - x1) <= EDGE) return { i, mode: 'e' };
          if (px > x0 && px < x1) return { i, mode: 'm' };
        }
      }
      return null;
    }
    canvas.addEventListener('pointermove', e => {
      if (drag) return;
      const h = hit(e.offsetX, e.offsetY);
      canvas.style.cursor = !h ? 'pointer' : h.mode === 'm' ? 'grab' : 'ew-resize';
    });
    canvas.addEventListener('pointerdown', e => {
      const W = tlBox.clientWidth, s = span();
      const t = view0 + e.offsetX / W * s;
      const h = hit(e.offsetX, e.offsetY);
      if (!h) { if (media) { stopAt = null; media.currentTime = clamp(t, 0, D || t); } return; }
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      const l = lines[h.i];
      if (h.i !== sel) select(h.i, false);
      drag = { ...h, x: e.offsetX, s0: l.start, e0: l.end, moved: false, snap: JSON.stringify({ lines, sel }) };
    });
    canvas.addEventListener('pointermove', e => {
      if (!drag) return;
      const W = tlBox.clientWidth, s = span();
      const d = (e.offsetX - drag.x) / W * s;
      if (Math.abs(e.offsetX - drag.x) > 2) drag.moved = true;
      if (!drag.moved) return;
      const l = lines[drag.i];
      const prev = lines.slice(0, drag.i).reverse().find(x => x.start != null);
      const next = lines.slice(drag.i + 1).find(x => x.start != null);
      const lo = prev ? prev.start + 0.1 : 0, hi = next ? next.end - 0.1 : (D || Infinity);
      if (drag.mode === 's') l.start = clamp(drag.s0 + d, lo, l.end - 0.1);
      else if (drag.mode === 'e') l.end = clamp(drag.e0 + d, l.start + 0.1, next ? next.end - 0.1 : (D || Infinity));
      else {
        const len = drag.e0 - drag.s0;
        l.start = clamp(drag.s0 + d, lo, Math.max(lo, hi - len));
        l.end = l.start + len;
      }
      // 推开相邻句子的边界
      if (prev && prev.end > l.start - 0.05) prev.end = Math.max(prev.start + 0.1, l.start - 0.05);
      if (next && l.end > next.start - 0.05) next.start = Math.min(next.end - 0.1, l.end + 0.05);
      if (l.conf !== -1) l.conf = 1;
      drawTimeline();
      updateSel();
    });
    const endDrag = () => {
      if (!drag) return;
      if (drag.moved) {
        undoStack.push(drag.snap);
        lines.forEach((_, i) => refreshRow(i));
      } else if (media && lines[drag.i].start != null) {
        stopAt = null;
        media.currentTime = lines[drag.i].start;
      }
      drag = null;
      drawTimeline();
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('wheel', e => {
      const s = span();
      if (D <= s) return;
      e.preventDefault();
      view0 = clamp(view0 + (e.deltaX || e.deltaY) / tlBox.clientWidth * s, 0, D - s);
      drawTimeline();
    }, { passive: false });

    // ---------- 导出 ----------
    function timed() {
      const out = lines.filter(l => l.start != null && (l.text.trim() || l.trans.trim()))
        .map(l => ({ ...l })).sort((a, b) => a.start - b.start);
      const hold = $('laHold').checked;
      out.forEach((l, i) => {
        const next = out[i + 1];
        if (hold && next) l.end = next.start;
        if (next && l.end > next.start) l.end = next.start;
        if (l.end <= l.start) l.end = l.start + 0.5;
      });
      return out;
    }
    function check() {
      const out = timed();
      if (!out.length) { alert('还没有带时间的歌词'); return null; }
      const miss = lines.filter(l => l.start == null && l.text.trim()).length;
      if (miss && !confirm(`还有 ${miss} 句没有时间，导出时会跳过它们。继续吗？`)) return null;
      return out;
    }
    const joinText = l => [l.text.trim(), (l.trans || '').trim()].filter(Boolean).join('\n');
    function toLrc(out) {
      const rows = [];
      out.forEach((l, i) => {
        rows.push(lrcTime(l.start) + l.text.trim());
        if ((l.trans || '').trim()) rows.push(lrcTime(l.start) + l.trans.trim());
        const next = out[i + 1];
        // 后面有较长空档（间奏），加一个空行让歌词消失
        if (!next || next.start - l.end > 2) rows.push(lrcTime(l.end));
      });
      return rows.join('\n');
    }
    function download(text, ext) {
      const blob = new Blob(['﻿' + text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `${fileName}_lyrics.${ext}`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    $('laSrt').addEventListener('click', () => {
      const out = check();
      if (!out) return;
      download(out.map((l, i) => `${i + 1}\n${srtTime(l.start)} --> ${srtTime(l.end)}\n${joinText(l)}\n`).join('\n'), 'srt');
    });
    $('laLrc').addEventListener('click', () => {
      const out = check();
      if (out) download(toLrc(out), 'lrc');
    });
    $('laCopy').addEventListener('click', async () => {
      const out = timed();
      if (!out.length) return;
      try { await navigator.clipboard.writeText(toLrc(out)); $('laCopy').textContent = '已复制 ✓'; }
      catch (e) { $('laCopy').textContent = '复制失败'; }
      setTimeout(() => { $('laCopy').textContent = '复制 LRC 文字'; }, 1500);
    });

    // 离开页面时停止
    const obs = new MutationObserver(() => {
      if (!container.isConnected) {
        obs.disconnect();
        document.removeEventListener('keydown', onKey);
        window.removeEventListener('resize', drawTimeline);
        if (media) media.pause();
        if (running) { running.cancel = true; killWorker(); }
        if (decodeJob) decodeJob.cancel = true;
        if (srcUrl) URL.revokeObjectURL(srcUrl);
      }
    });
    obs.observe(document.getElementById('content') || document.body, { childList: true });
  }

  const mod = MODULES.find(m => m.id === 'video');
  if (mod) {
    mod.tools.push({
      id: 'lyrics-align',
      name: '歌词对齐字幕',
      desc: '提供歌曲视频和歌词，自动把每句歌词对上演唱时间（中/英/日/韩），可边听边校对，导出 SRT 或 LRC',
      render
    });
  }
})();
