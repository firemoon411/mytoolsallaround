/**
 * 其他 → 文字翻译
 * 中文 / 英语 / 日语 / 韩语 互译（可自动识别原文语言），原文和译文都可以朗读。
 *
 * 翻译：Mozilla Firefox 离线翻译模型（Bergamot），在浏览器里本地运行，文字不会上传。
 *   运行库和模型都放在本站 vendor/bergamot/ 下（不依赖国外 CDN）。
 *   Mozilla 只提供「X ↔ 英语」的模型，中日、中韩、日韩之间经英语中转（两步翻译）。
 *   模型 gzip 压缩存放，第一次使用某个方向时下载（每个约 36 MB），存进浏览器 Cache Storage。
 * 朗读：浏览器自带的 Web Speech API（speechSynthesis），用的是电脑/手机系统里装的语音。
 */
(function () {
  const BASE = 'vendor/bergamot/';
  const CACHE_NAME = 'text-translate-v1';
  const MAX_CHARS = 5000;

  const LANGS = {
    zh: { name: '中文', tts: 'zh-CN' },
    en: { name: '英语', tts: 'en-US' },
    ja: { name: '日语', tts: 'ja-JP' },
    ko: { name: '韩语', tts: 'ko-KR' }
  };

  // 每个方向的模型文件及大小（字节，用于显示下载进度）
  const MODELS = {
    zhen: { 'model.zhen.intgemm.alphas.bin.gz': 32726806, 'lex.50.50.zhen.s2t.bin.gz': 4822158, 'vocab.zhen.spm.gz': 738862 },
    jaen: { 'model.jaen.intgemm.alphas.bin.gz': 32577435, 'lex.50.50.jaen.s2t.bin.gz': 4819610, 'vocab.jaen.spm.gz': 746616 },
    koen: { 'model.koen.intgemm.alphas.bin.gz': 32152814, 'lex.50.50.koen.s2t.bin.gz': 4381854, 'vocab.koen.spm.gz': 706864 },
    enzh: { 'model.enzh.intgemm.alphas.bin.gz': 33375922, 'lex.50.50.enzh.s2t.bin.gz': 2536039, 'srcvocab.enzh.spm.gz': 407784, 'trgvocab.enzh.spm.gz': 425748 },
    enja: { 'model.enja.intgemm.alphas.bin.gz': 33052218, 'lex.50.50.enja.s2t.bin.gz': 2341409, 'srcvocab.enja.spm.gz': 404352, 'trgvocab.enja.spm.gz': 431278 },
    enko: { 'model.enko.intgemm.alphas.bin.gz': 33738001, 'lex.50.50.enko.s2t.bin.gz': 3471311, 'srcvocab.enko.spm.gz': 402480, 'trgvocab.enko.spm.gz': 412614 }
  };
  const mb = n => (n / 1048576).toFixed(0) + ' MB';
  const pairBytes = key => Object.values(MODELS[key]).reduce((a, b) => a + b, 0);

  // 翻译路线：直接有模型就一步，否则经英语中转
  function route(from, to) {
    if (from === to) return [];
    if (from === 'en' || to === 'en') return [from + to];
    return [from + 'en', 'en' + to];
  }

  // ---------------- 自动识别语言（按文字种类判断） ----------------
  function detect(text) {
    let ko = 0, kana = 0, han = 0, latin = 0;
    for (const ch of text) {
      const c = ch.codePointAt(0);
      if ((c >= 0xac00 && c <= 0xd7af) || (c >= 0x1100 && c <= 0x11ff) || (c >= 0x3130 && c <= 0x318f)) ko++;
      else if (c >= 0x3040 && c <= 0x30ff) kana++;
      else if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf)) han++;
      else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) latin++;
    }
    const score = {
      ko,
      ja: kana > 0 && kana >= han * 0.05 ? kana + han : 0,
      zh: kana > 0 && kana >= han * 0.05 ? 0 : han,
      en: latin / 4
    };
    let best = null, max = 0;
    for (const k in score) if (score[k] > max) { max = score[k]; best = k; }
    return best;
  }

  // 中文、日文译文：去掉句子间多余空格，半角标点换成全角
  function tidy(text, lang) {
    if (lang !== 'zh' && lang !== 'ja') return text;
    const CJK = '\\u3000-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uff00-\\uffef';
    const fw = lang === 'zh'
      ? { ',': '，', '!': '！', '?': '？', ':': '：', ';': '；' }
      : { ',': '、', '!': '！', '?': '？', ':': '：', ';': '；' };
    return text
      .replace(new RegExp(`([${CJK}])([,!?:;])(?=\\s|[${CJK}]|$)`, 'g'), (m, a, p) => a + fw[p])
      .replace(new RegExp(`([${CJK}])[ \\t]+(?=[${CJK}])`, 'g'), '$1');
  }

  // ---------------- 翻译引擎（Web Worker） ----------------
  let worker = null, msgId = 0;
  const pending = new Map();
  const loaded = new Set();        // worker 里已加载的方向
  let initPromise = null;

  function call(name, ...args) {
    return new Promise((resolve, reject) => {
      const id = ++msgId;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, name, args });
    });
  }

  function resetEngine() {
    if (worker) worker.terminate();
    worker = null;
    initPromise = null;
    loaded.clear();
    for (const p of pending.values()) p.reject(new Error('翻译引擎已重启'));
    pending.clear();
  }

  function initEngine() {
    if (!initPromise) {
      worker = new Worker(BASE + 'translator-worker.js');
      worker.onmessage = ({ data: { id, result, error } }) => {
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        if (error) p.reject(Object.assign(new Error(error.message || '翻译出错'), { name: error.name }));
        else p.resolve(result);
      };
      worker.onerror = e => {
        const err = new Error('翻译引擎加载失败' + (e.message ? '：' + e.message : ''));
        for (const p of pending.values()) p.reject(err);
        pending.clear();
      };
      initPromise = call('initialize', { cacheSize: 4096 }).catch(err => {
        resetEngine();
        throw new Error('翻译引擎启动失败，请刷新页面重试（' + err.message + '）');
      });
    }
    return initPromise;
  }

  async function gunzip(buf) {
    const u8 = new Uint8Array(buf);
    if (!(u8[0] === 0x1f && u8[1] === 0x8b)) return buf; // 服务器已经解压过了
    if (typeof DecompressionStream === 'undefined') throw new Error('浏览器版本太旧，不支持解压模型，请升级浏览器');
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).arrayBuffer();
  }

  // 下载一个文件（优先读浏览器缓存），onBytes(本次新增字节数)
  async function fetchFile(url, size, cache, onBytes) {
    let res = cache ? await cache.match(url).catch(() => null) : null;
    if (res) { onBytes(size); return gunzip(await res.arrayBuffer()); }
    res = await fetch(url);
    if (!res.ok) throw new Error(`模型下载失败（${res.status}），请检查网络后重试`);
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onBytes(value.length);
    }
    const blob = new Blob(chunks);
    if (cache) await cache.put(url, new Response(blob)).catch(() => {});
    if (got < size) onBytes(size - got);
    return gunzip(await blob.arrayBuffer());
  }

  async function loadPair(key, cache, onBytes) {
    const files = MODELS[key];
    const names = Object.keys(files);
    const bufs = await Promise.all(names.map(n =>
      fetchFile(new URL(`${BASE}models/${key}/${n}`, location.href).href, files[n], cache, onBytes)));
    const get = prefix => bufs[names.findIndex(n => n.startsWith(prefix))];
    const vocabs = names.some(n => n.startsWith('srcvocab'))
      ? [get('srcvocab'), get('trgvocab')]
      : [get('vocab')];
    await call('loadTranslationModel', { from: key.slice(0, 2), to: key.slice(2) },
      { model: get('model'), shortlist: get('lex'), vocabs });
  }

  // 确保需要的方向都已加载；不需要的先释放（内存有限，最多同时放 2 个）
  async function ensureModels(keys, onProgress) {
    await initEngine();
    for (const k of [...loaded]) {
      if (!keys.includes(k)) {
        loaded.delete(k);
        await call('freeTranslationModel', { from: k.slice(0, 2), to: k.slice(2) });
      }
    }
    const need = keys.filter(k => !loaded.has(k));
    if (!need.length) return;
    const cache = 'caches' in window ? await caches.open(CACHE_NAME).catch(() => null) : null;
    const total = need.reduce((a, k) => a + pairBytes(k), 0);
    let done = 0;
    onProgress(0, total);
    for (const k of need) {
      await loadPair(k, cache, n => { done += n; onProgress(done, total); });
      loaded.add(k);
    }
  }

  async function translate(text, from, to, onProgress) {
    const keys = route(from, to);
    if (!keys.length) return text;
    await ensureModels(keys, onProgress);
    // 按行翻译，保留原来的换行和空行
    const lines = text.split(/\r?\n/);
    const idx = [], texts = [];
    lines.forEach((l, i) => { if (l.trim()) { idx.push(i); texts.push({ text: l.trim(), html: false }); } });
    if (!texts.length) return '';
    const models = keys.map(k => ({ from: k.slice(0, 2), to: k.slice(2) }));
    let res;
    try {
      res = await call('translate', { models, texts });
    } catch (err) {
      resetEngine(); // 出错（多半是内存不够）后重启引擎，下次重新加载
      throw new Error('翻译出错，请缩短文字后重试（' + err.message + '）');
    }
    const out = lines.map(() => '');
    res.forEach((r, j) => { out[idx[j]] = tidy(r.target.text, to); });
    return out.join('\n');
  }

  // ---------------- 朗读（浏览器自带语音） ----------------
  const synth = window.speechSynthesis;
  let speakingBtn = null;

  function pickVoice(lang) {
    if (!synth) return null;
    const want = LANGS[lang].tts.toLowerCase();
    const vs = synth.getVoices().filter(v => v.lang.toLowerCase().replace('_', '-').startsWith(lang));
    if (!vs.length) return null;
    const rank = v => (v.lang.toLowerCase().replace('_', '-') === want ? 0 : 2) + (v.localService ? 0 : 1);
    return vs.sort((a, b) => rank(a) - rank(b))[0];
  }

  // 长文本分段朗读（有的浏览器一次读太长会中途停掉）
  function chunks(text) {
    const parts = text.replace(/\s+/g, ' ').match(/[^。！？!?.;；\n]+[。！？!?.;；]*\s*/g) || [text];
    const out = [];
    for (const p of parts) {
      if (out.length && (out[out.length - 1] + p).length < 180) out[out.length - 1] += p;
      else out.push(p);
    }
    return out.filter(s => s.trim());
  }

  function stopSpeaking() {
    if (synth) synth.cancel();
    if (speakingBtn) { speakingBtn.textContent = '🔊 朗读'; speakingBtn.classList.remove('primary'); }
    speakingBtn = null;
  }

  function speak(text, lang, rate, btn, onMsg) {
    if (speakingBtn === btn) { stopSpeaking(); return; }
    stopSpeaking();
    text = text.trim();
    if (!text) return;
    if (!synth || typeof SpeechSynthesisUtterance === 'undefined') {
      onMsg('这个浏览器不支持朗读，请换用 Chrome、Edge 或 Safari。');
      return;
    }
    const voice = pickVoice(lang);
    if (!voice && synth.getVoices().length) {
      onMsg(`没有找到${LANGS[lang].name}语音，可能读不出来。可以在电脑/手机的系统设置里添加${LANGS[lang].name}语音（见下方说明）。`);
    } else onMsg('');
    const list = chunks(text);
    speakingBtn = btn;
    btn.textContent = '⏹ 停止';
    btn.classList.add('primary');
    list.forEach((s, i) => {
      const u = new SpeechSynthesisUtterance(s);
      u.lang = voice ? voice.lang : LANGS[lang].tts;
      if (voice) u.voice = voice;
      u.rate = rate;
      if (i === list.length - 1) u.onend = () => { if (speakingBtn === btn) stopSpeaking(); };
      u.onerror = e => {
        if (e.error === 'interrupted' || e.error === 'canceled') return;
        if (speakingBtn === btn) stopSpeaking();
        onMsg('朗读失败（' + e.error + '）。' + (!voice
          ? `系统里可能没有${LANGS[lang].name}语音，请按下方说明添加后刷新页面。`
          : !voice.localService ? '当前用的是在线语音，可能需要能访问外网。' : ''));
      };
      synth.speak(u);
    });
  }

  // ---------------- 界面 ----------------
  function render(container) {
    stopSpeaking();
    const opts = (withAuto, sel) => (withAuto ? '<option value="auto">自动识别</option>' : '') +
      Object.entries(LANGS).map(([k, v]) => `<option value="${k}"${k === sel ? ' selected' : ''}>${v.name}</option>`).join('');

    container.innerHTML = `
      <div class="crop-tool tt-tool">
        <div class="crop-toolbar tt-bar">
          <select id="ttFrom" class="tt-select" aria-label="原文语言">${opts(true, 'auto')}</select>
          <button type="button" class="crop-btn" id="ttSwap" title="交换原文和译文语言">⇄</button>
          <select id="ttTo" class="tt-select" aria-label="译文语言">${opts(false, 'en')}</select>
          <button type="button" class="crop-btn primary" id="ttRun">翻译</button>
          <label class="tt-auto"><input type="checkbox" id="ttAuto" checked> 边输入边翻译</label>
          <label class="tt-auto">朗读语速
            <select id="ttRate" class="tt-select tt-small">
              <option value="0.6">慢</option><option value="0.8">较慢</option>
              <option value="1" selected>正常</option><option value="1.25">较快</option>
            </select>
          </label>
        </div>

        <div class="vc-progress" id="ttProgress" hidden>
          <div class="vc-bar"><div id="ttBarFill"></div></div>
          <span id="ttProgressText"></span>
        </div>

        <div class="crop-compare tt-panes">
          <section class="crop-pane">
            <div class="crop-pane-head">
              <strong>原文</strong>
              <span class="crop-pane-meta" id="ttSrcMeta"></span>
            </div>
            <textarea id="ttSrc" class="tt-text" maxlength="${MAX_CHARS}" placeholder="在这里输入或粘贴要翻译的文字（中文 / 英语 / 日语 / 韩语）&#10;Ctrl + Enter 立即翻译"></textarea>
            <div class="crop-actions">
              <button type="button" class="crop-btn" id="ttSpeakSrc">🔊 朗读</button>
              <button type="button" class="crop-btn" id="ttClear">清空</button>
            </div>
          </section>
          <section class="crop-pane">
            <div class="crop-pane-head">
              <strong>译文</strong>
              <span class="crop-pane-meta" id="ttDstMeta"></span>
            </div>
            <textarea id="ttDst" class="tt-text tt-out" readonly placeholder="翻译结果会显示在这里"></textarea>
            <div class="crop-actions">
              <button type="button" class="crop-btn" id="ttSpeakDst">🔊 朗读</button>
              <button type="button" class="crop-btn" id="ttCopy">复制译文</button>
            </div>
          </section>
        </div>
        <div class="vc-msg" id="ttMsg"></div>

        <div class="crop-hint tt-note">
          · 翻译在你的浏览器里本地完成，文字不会上传。用的是 Mozilla（Firefox 浏览器）的离线翻译模型。<br>
          · 第一次翻译某个方向时要下载模型（每个方向约 36 MB），之后保存在浏览器里，再用就很快。<br>
          · 中日、中韩、日韩之间没有直接的模型，会先翻成英语再翻过去，所以要下载两个模型，准确度也会差一点。<br>
          · 机器翻译难免有错，重要内容请人工核对。<br>
          · 朗读用的是电脑/手机系统自带的语音。没声音或提示找不到语音时：Windows 在「设置 → 时间和语言 → 语言和区域」添加对应语言（含语音）；
            Mac 在「系统设置 → 辅助功能 → 朗读内容 → 系统声音」里添加；手机在系统的「文字转语音」设置里下载语音包。Chrome 自带的「Google」在线语音需要能访问外网。
        </div>
      </div>`;

    const $ = id => container.querySelector('#' + id);
    const fromSel = $('ttFrom'), toSel = $('ttTo'), src = $('ttSrc'), dst = $('ttDst');
    const srcMeta = $('ttSrcMeta'), dstMeta = $('ttDstMeta'), msg = $('ttMsg');
    const prog = $('ttProgress'), barFill = $('ttBarFill'), progText = $('ttProgressText');
    const autoChk = $('ttAuto'), rateSel = $('ttRate');

    let detected = null;    // 自动识别出的原文语言
    let lastTo = 'en';      // 本次实际翻译的目标语言
    let running = false, queued = false, timer = 0;

    const setMsg = t => { msg.textContent = t; };

    function srcLang() {
      return fromSel.value === 'auto' ? detected : fromSel.value;
    }

    function updateSrcMeta() {
      const text = src.value;
      detected = text.trim() ? detect(text) : null;
      const n = text.length;
      let s = n ? `${n} 字` : '';
      if (fromSel.value === 'auto' && detected) s = `识别为：${LANGS[detected].name}` + (s ? ' · ' + s : '');
      if (n >= MAX_CHARS) s += `（最多 ${MAX_CHARS} 字）`;
      srcMeta.textContent = s;
    }

    function showProgress(done, total) {
      prog.hidden = false;
      barFill.style.width = (total ? done / total * 100 : 0).toFixed(1) + '%';
      progText.textContent = done >= total
        ? '正在加载翻译模型…'
        : `第一次使用，正在下载翻译模型 ${mb(done)} / ${mb(total)}`;
    }

    async function run() {
      if (running) { queued = true; return; }
      const text = src.value;
      updateSrcMeta();
      const from = srcLang();
      if (!text.trim() || !from) { dst.value = ''; dstMeta.textContent = ''; setMsg(''); return; }
      let to = toSel.value, same = '';
      // 自动识别时，原文和目标语言相同 → 中文翻成英语，其他翻成中文（不改用户选的目标语言）
      if (fromSel.value === 'auto' && from === to) {
        to = from === 'zh' ? 'en' : 'zh';
        same = `（原文已是${LANGS[from].name}）`;
      }
      running = true;
      setMsg('');
      dstMeta.textContent = '翻译中…';
      try {
        const t0 = performance.now();
        const out = await translate(text, from, to, showProgress);
        prog.hidden = true;
        if (src.value === text || !queued) {
          dst.value = out;
          lastTo = to;
          const via = route(from, to).length > 1 ? '（经英语中转）' : '';
          dstMeta.textContent = from === to ? '' : `${LANGS[from].name} → ${LANGS[to].name}${via}${same} · ${((performance.now() - t0) / 1000).toFixed(1)} 秒`;
        }
      } catch (err) {
        prog.hidden = true;
        dstMeta.textContent = '';
        setMsg(err.message || String(err));
      } finally {
        running = false;
        if (queued) { queued = false; run(); }
      }
    }

    src.addEventListener('input', () => {
      updateSrcMeta();
      clearTimeout(timer);
      if (autoChk.checked) timer = setTimeout(run, 700);
    });
    src.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); clearTimeout(timer); run(); }
    });
    $('ttRun').addEventListener('click', () => { clearTimeout(timer); run(); });
    fromSel.addEventListener('change', () => { updateSrcMeta(); if (src.value.trim()) run(); });
    toSel.addEventListener('change', () => { if (src.value.trim()) run(); });

    $('ttSwap').addEventListener('click', () => {
      const from = srcLang() || (fromSel.value === 'auto' ? null : fromSel.value);
      const to = toSel.value;
      if (!from) { setMsg('先输入文字，或选好原文语言再交换。'); return; }
      fromSel.value = to;
      toSel.value = from;
      if (dst.value.trim()) src.value = dst.value;
      dst.value = '';
      updateSrcMeta();
      if (src.value.trim()) run();
    });

    $('ttClear').addEventListener('click', () => {
      src.value = ''; dst.value = ''; dstMeta.textContent = ''; setMsg('');
      updateSrcMeta(); stopSpeaking(); src.focus();
    });

    $('ttCopy').addEventListener('click', async () => {
      if (!dst.value) return;
      try { await navigator.clipboard.writeText(dst.value); }
      catch (e) { dst.select(); document.execCommand('copy'); }
      setMsg('译文已复制');
    });

    $('ttSpeakSrc').addEventListener('click', e => {
      const lang = srcLang();
      if (!src.value.trim()) return;
      if (!lang) { setMsg('认不出原文是哪种语言，请在左上角选一下。'); return; }
      speak(src.value, lang, +rateSel.value, e.currentTarget, setMsg);
    });
    $('ttSpeakDst').addEventListener('click', e => {
      if (!dst.value.trim()) return;
      speak(dst.value, lastTo, +rateSel.value, e.currentTarget, setMsg);
    });

    // 有的浏览器（Chrome）语音列表是异步加载的，先触发一下
    if (synth) { synth.getVoices(); synth.addEventListener && synth.addEventListener('voiceschanged', () => {}); }

    // 离开页面时停止朗读
    window.addEventListener('hashchange', stopSpeaking, { once: true });
  }

  MODULES.find(m => m.id === 'other').tools.push({
    id: 'translate',
    name: '文字翻译',
    desc: '中文、英语、日语、韩语互译，可自动识别语言，原文译文都能朗读',
    render
  });
})();
