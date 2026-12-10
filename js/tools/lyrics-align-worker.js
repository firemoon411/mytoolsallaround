/**
 * 「歌词对齐字幕」的后台线程：用 Whisper 听歌，给出每个字/词的时间。
 * 运行库和模型与「语音识别字幕」共用，都在本站 vendor/whisper/，不连接 HuggingFace / CDN。
 *
 * 消息（页面 → worker）：
 *   { type: 'load', model }
 *   { type: 'run', id, audio: Float32Array(16 kHz 单声道, ≤30 秒), language }
 *       → { type: 'result', id, words: [{ text, start, end }] }     识别出的字/词和时间
 *   { type: 'align', id, audio, language, lines: [string] }
 *       → { type: 'aligned', id, lines: [[{ start, end }]] }        已知歌词强制对齐：每句里每个 token 的时间
 */
import { pipeline, env, Tensor } from '../../vendor/whisper/transformers.min.js?v=1';

const BASE = new URL('../../vendor/whisper/', import.meta.url).href;
env.allowLocalModels = false;
env.allowRemoteModels = true;
env.remoteHost = BASE;
env.remotePathTemplate = '{model}/';
env.useBrowserCache = true;
env.backends.onnx.wasm.wasmPaths = BASE;
env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
env.backends.onnx.wasm.proxy = false;

// GitHub 不允许单个文件超过 100 MB，大模型按 40 MB 切成了 .part0、.part1…，这里下载时再拼回来
const SPLIT = {
  'whisper-base/onnx/decoder_model_merged_quantized.onnx': [53707539, 2],
  'whisper-small/onnx/encoder_model_quantized.onnx': [92324809, 3],
  'whisper-small/onnx/decoder_model_merged_quantized.onnx': [156780950, 4]
};
const plainFetch = env.fetch;
env.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : (input.url || String(input));
  const key = url.startsWith(BASE) ? url.slice(BASE.length).split('?')[0] : null;
  const split = key && SPLIT[key];
  if (!split) return plainFetch(input, init);
  const [size, n] = split;
  const headers = { 'content-length': String(size), 'content-type': 'application/octet-stream' };
  const h = init && init.headers;
  const range = h && (typeof h.get === 'function' ? h.get('Range') : h.Range || h.range);
  if (range) return new Response(null, { status: 200, headers });
  let i = 0, reader = null;
  const body = new ReadableStream({
    async pull(ctrl) {
      for (;;) {
        if (!reader) {
          if (i >= n) { ctrl.close(); return; }
          const res = await plainFetch(`${BASE}${key}.part${i++}`);
          if (!res.ok) throw new Error(`模型文件下载失败（${res.status}）`);
          reader = res.body.getReader();
        }
        const { done, value } = await reader.read();
        if (done) { reader = null; continue; }
        ctrl.enqueue(value);
        return;
      }
    },
    cancel() { if (reader) reader.cancel(); }
  });
  return new Response(body, { status: 200, headers });
};

let asr = null, loading = null, modelName = '';

const fileProgress = new Map();
function onProgress(p) {
  if (p.status === 'progress' || p.status === 'done') {
    const cur = fileProgress.get(p.file) || { loaded: 0, total: 0 };
    if (p.status === 'progress') { cur.loaded = p.loaded || 0; cur.total = p.total || cur.total; }
    else cur.loaded = cur.total || cur.loaded;
    fileProgress.set(p.file, cur);
    let loaded = 0, total = 0;
    for (const v of fileProgress.values()) { loaded += v.loaded; total += v.total; }
    postMessage({ type: 'progress', loaded, total });
  }
}

async function load(name) {
  if (asr && modelName === name) return;
  if (loading && modelName === name) return loading;
  if (asr) { try { await asr.dispose(); } catch (e) {} asr = null; }
  modelName = name;
  fileProgress.clear();
  loading = (async () => {
    asr = await pipeline('automatic-speech-recognition', name, {
      dtype: 'q8', device: 'wasm', progress_callback: onProgress
    });
  })();
  try { await loading; } finally { loading = null; }
}

// 识别：返回每个词（中日韩一般是一两个字）的开始/结束时间
async function run({ id, audio, language }) {
  const dur = audio.length / 16000;
  let words = [];
  try {
    const res = await asr(audio, { language, task: 'transcribe', return_timestamps: 'word' });
    words = (res.chunks || []).map(c => ({
      text: c.text,
      start: c.timestamp[0] ?? 0,
      end: c.timestamp[1] ?? c.timestamp[0] ?? dur
    }));
  } catch (err) {
    // 万一逐词时间不可用，退回整句时间（之后按字数平分）
    console.warn('word timestamps failed, fallback to segments', err);
    const res = await asr(audio, { language, task: 'transcribe', return_timestamps: true });
    words = (res.chunks || []).map(c => ({ text: c.text, start: c.timestamp[0] ?? 0, end: c.timestamp[1] ?? dur }));
  }
  postMessage({ type: 'result', id, words });
}

// ---------- 强制对齐：已知歌词 → 每个 token 的时间（Whisper 交叉注意力 + DTW） ----------
function medianFilter(arr, w) {
  const h = w >> 1, n = arr.length, out = new Float32Array(n), tmp = [];
  for (let i = 0; i < n; i++) {
    tmp.length = 0;
    for (let k = i - h; k <= i + h; k++) tmp.push(arr[Math.min(n - 1, Math.max(0, k))]);
    tmp.sort((a, b) => a - b);
    out[i] = tmp[h];
  }
  return out;
}

async function align({ id, audio, language, lines }) {
  const model = asr.model, tok = asr.tokenizer, gc = model.generation_config;
  const nFrames = Math.min(1500, Math.max(1, Math.round(audio.length / 16000 / 0.02)));
  const { input_features } = await asr.processor(audio);
  const prefix = [gc.decoder_start_token_id, gc.lang_to_id[`<|${language}|>`], gc.task_to_id.transcribe, gc.no_timestamps_token_id];
  // 每句单独转成 token，记下每句占哪几个 token
  const ids = [], ranges = [];
  const spaced = language === 'en' || language === 'ko';
  lines.forEach((line, k) => {
    const t = tok.encode((spaced || k > 0 && /^[A-Za-z0-9]/.test(line) ? ' ' : '') + line, { add_special_tokens: false });
    ranges.push([ids.length, ids.length + t.length]);
    ids.push(...t);
  });
  if (!ids.length) { postMessage({ type: 'aligned', id, lines: lines.map(() => []) }); return; }
  if (ids.length > 440 - 4) throw new Error('这一段歌词太长');
  const all = [...prefix, ...ids];
  const decoder_input_ids = new Tensor('int64', BigInt64Array.from(all.map(BigInt)), [1, all.length]);
  const out = await model({ input_features, decoder_input_ids, output_attentions: true });
  const T = ids.length, P = prefix.length;
  // 取对齐头的注意力，按帧在 token 之间标准化，再沿时间做中值滤波，各头取平均
  const M = new Float32Array(T * nFrames);
  const heads = gc.alignment_heads;
  for (const [layer, head] of heads) {
    const ca = out[`cross_attentions.${layer}`];
    const [, H, L, F] = ca.dims;
    const d = ca.data;
    const W = new Float32Array(T * nFrames);
    for (let t = 0; t < T; t++) {
      const base = (head * L + P + t) * F;
      for (let f = 0; f < nFrames; f++) W[t * nFrames + f] = d[base + f];
    }
    for (let f = 0; f < nFrames; f++) {
      let s = 0, s2 = 0;
      for (let t = 0; t < T; t++) { const v = W[t * nFrames + f]; s += v; s2 += v * v; }
      const mean = s / T, std = Math.sqrt(Math.max(1e-10, s2 / T - mean * mean));
      for (let t = 0; t < T; t++) W[t * nFrames + f] = (W[t * nFrames + f] - mean) / std;
    }
    for (let t = 0; t < T; t++) {
      const row = medianFilter(W.subarray(t * nFrames, (t + 1) * nFrames), 7);
      for (let f = 0; f < nFrames; f++) M[t * nFrames + f] += row[f] / heads.length;
    }
  }
  // DTW（token × 帧），代价 = -M
  const INF = 1e30;
  const C = new Float64Array((T + 1) * (nFrames + 1)).fill(INF);
  const B = new Uint8Array((T + 1) * (nFrames + 1));
  const W1 = nFrames + 1;
  C[0] = 0;
  for (let i = 1; i <= T; i++) {
    for (let j = 1; j <= nFrames; j++) {
      const c0 = C[(i - 1) * W1 + j - 1], c1 = C[(i - 1) * W1 + j], c2 = C[i * W1 + j - 1];
      let c = c0, b = 0;
      if (c1 < c) { c = c1; b = 1; }
      if (c2 < c) { c = c2; b = 2; }
      C[i * W1 + j] = c - M[(i - 1) * nFrames + j - 1];
      B[i * W1 + j] = b;
    }
  }
  // 回溯：每个 token 覆盖的帧范围
  const first = new Int32Array(T).fill(nFrames), last = new Int32Array(T).fill(0);
  let i = T, j = nFrames;
  while (i > 0 && j > 0) {
    first[i - 1] = Math.min(first[i - 1], j - 1);
    last[i - 1] = Math.max(last[i - 1], j - 1);
    const b = B[i * W1 + j];
    if (b === 0) { i--; j--; } else if (b === 1) i--; else j--;
  }
  const toks = ids.map((tid, k) => ({ start: first[k] * 0.02, end: (last[k] + 1) * 0.02 }));
  postMessage({ type: 'aligned', id, lines: ranges.map(([a, b]) => toks.slice(a, b)) });
}

self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'load') {
      await load(m.model);
      postMessage({ type: 'ready' });
    } else if (m.type === 'run') {
      await run(m);
    } else if (m.type === 'align') {
      await align(m);
    }
  } catch (err) {
    console.error(err);
    postMessage({ type: 'error', id: m.id, message: (err && err.message) || String(err) });
  }
};
