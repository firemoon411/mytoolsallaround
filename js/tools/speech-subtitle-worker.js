/**
 * 「语音识别字幕」的后台线程：在 Web Worker 里运行 Whisper 语音识别，不卡页面。
 * 运行库 Transformers.js 和模型都放在本站 vendor/whisper/，不连接 HuggingFace / CDN。
 *
 * 消息（页面 → worker）：
 *   { type: 'load', model: 'whisper-base' }
 *   { type: 'run', id, audio: Float32Array(16 kHz 单声道, ≤30 秒), language: 'zh'|'en'|'ja'|'ko'|null }
 * 消息（worker → 页面）：
 *   { type: 'progress', loaded, total }    下载模型的进度
 *   { type: 'ready' }
 *   { type: 'result', id, language, langProbs, noSpeech, chunks: [{ start, end, text }] }
 *   { type: 'error', id?, message }
 */
import { pipeline, env, Tensor } from '../../vendor/whisper/transformers.min.js?v=1';

const BASE = new URL('../../vendor/whisper/', import.meta.url).href;
// 把本站 vendor/whisper/ 当作“模型仓库”，这样所有文件都从本站下载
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
  // 只是询问文件大小（Range: bytes=0-0）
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

const LANGS = ['zh', 'en', 'ja', 'ko'];

let asr = null, loading = null, modelName = '';
let langIds = null, sotId = 0, noSpeechId = null;

// 每个文件的下载进度（模型第一次用要下载，之后浏览器会缓存）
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
    const gc = asr.model.generation_config;
    sotId = gc.decoder_start_token_id;
    langIds = LANGS.map(l => gc.lang_to_id[`<|${l}|>`]);
    noSpeechId = gc.no_timestamps_token_id - 1;   // <|nospeech|>（旧名 <|nocaptions|>）
  })();
  try { await loading; } finally { loading = null; }
}

const softmaxPick = (logits, ids) => {
  let max = -Infinity;
  for (const i of ids) max = Math.max(max, logits[i]);
  const e = ids.map(i => Math.exp(logits[i] - max));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map(v => v / s);
};

// 语种判断 + “这段有没有人说话”：只跑一步解码，看 <|zh|> <|en|> <|ja|> <|ko|> 哪个概率最大
async function detect(audio) {
  const { input_features } = await asr.processor(audio);
  const decoder_input_ids = new Tensor('int64', BigInt64Array.from([BigInt(sotId)]), [1, 1]);
  const out = await asr.model({ input_features, decoder_input_ids });
  const logits = out.logits.data;                // [1, 1, vocab]
  const probs = softmaxPick(logits, langIds);
  let best = 0;
  for (let i = 1; i < probs.length; i++) if (probs[i] > probs[best]) best = i;
  // 不说话的概率：在第二步（语种之后）<|nospeech|> 的概率，这里用第一步近似即可
  let noSpeech = null;
  if (noSpeechId != null) {
    let max = -Infinity;
    for (let i = 0; i < logits.length; i++) if (logits[i] > max) max = logits[i];
    let sum = 0;
    for (let i = 0; i < logits.length; i++) sum += Math.exp(logits[i] - max);
    noSpeech = Math.exp(logits[noSpeechId] - max) / sum;
  }
  const langProbs = {};
  LANGS.forEach((l, i) => { langProbs[l] = probs[i]; });
  return { language: LANGS[best], langProbs, noSpeech };
}

async function run({ id, audio, language }) {
  let info = { language, langProbs: null, noSpeech: null };
  if (!language) info = await detect(audio);
  const res = await asr(audio, {
    language: info.language,
    task: 'transcribe',
    return_timestamps: true
  });
  const dur = audio.length / 16000;
  const chunks = (res.chunks || []).map(c => ({
    start: c.timestamp[0] ?? 0,
    end: c.timestamp[1] ?? dur,
    text: c.text
  }));
  if (!chunks.length && res.text && res.text.trim()) chunks.push({ start: 0, end: dur, text: res.text });
  postMessage({ type: 'result', id, ...info, chunks });
}

self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'load') {
      await load(m.model);
      postMessage({ type: 'ready' });
    } else if (m.type === 'run') {
      await run(m);
    }
  } catch (err) {
    console.error(err);
    postMessage({ type: 'error', id: m.id, message: (err && err.message) || String(err) });
  }
};
