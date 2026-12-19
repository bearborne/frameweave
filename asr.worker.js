// Frameweave Sound: listens to a song and writes down the words with their times.
// Runs in the background so the page stays smooth.
// The model is downloaded once and kept in the browser's storage
// ('transformers-cache'), so later sessions start without downloading it again.
// The song itself never leaves this device: only the model files are downloaded.
'use strict';

// base (about 80 MB) for phones: small (250 MB) ran out of memory on the iPhone.
// PC can pick small for better words.
const MODELS = {
  base: 'onnx-community/whisper-base_timestamped',
  small: 'onnx-community/whisper-small_timestamped',
};
let asr = null, loading = null, which = null;

async function getAsr(m) {
  const want = MODELS[m.model] ? m.model : 'base';
  if (which !== want) { // a different model was picked: drop the old one
    if (asr && asr.dispose) { try { await asr.dispose(); } catch (e) { /* ignore */ } }
    asr = null; loading = null; which = want;
  }
  const MODEL = MODELS[want];
  if (asr) return asr;
  if (!loading) loading = (async () => {
    // a fresh copy of the library each session, never a stored one
    const { pipeline, env } = await import('./vendor/transformers.min.js?s=' + m.bust);
    env.allowLocalModels = false;
    env.useBrowserCache = true;    // keep the model after the first download
    env.useWasmCache = false;
    env.fetch = (url, opts = {}) => fetch(url, { ...opts, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
    env.backends.onnx.wasm.wasmPaths = m.paths;
    env.backends.onnx.wasm.numThreads = 1;
    const files = {};
    return pipeline('automatic-speech-recognition', MODEL, {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: (p) => {
        if (p.status !== 'progress' || !p.file) return;
        files[p.file] = { loaded: p.loaded || 0, total: p.total || 0 };
        let loaded = 0, total = 0;
        for (const f of Object.values(files)) { loaded += f.loaded; total += f.total; }
        postMessage({ type: 'load', loaded, total });
      },
    });
  })();
  try { asr = await loading; } catch (e) { loading = null; throw e; }
  return asr;
}

// Long songs are heard in 28-second pieces that overlap by 2 seconds,
// so no word is cut in half. Words heard twice in the overlap are dropped.
self.onmessage = async (e) => {
  const m = e.data;
  if (m.type !== 'run') return;
  try {
    const run = await getAsr(m);
    postMessage({ type: 'ready' });
    const a = m.audio, sr = 16000, step = 28 * sr, over = 2 * sr;
    const n = Math.max(1, Math.ceil(a.length / step));
    let lastEnd = -1;
    for (let k = 0; k < n; k++) {
      const from = Math.max(0, k * step - (k ? over : 0));
      const piece = a.subarray(from, Math.min(a.length, (k + 1) * step));
      const off = from / sr;
      const opts = { return_timestamps: 'word', task: 'transcribe' };
      if (m.lang) opts.language = m.lang;
      const out = await run(piece, opts);
      const words = [];
      for (const c of (out && out.chunks) || []) {
        const ts = c.timestamp || [];
        const s = off + (ts[0] ?? 0), en = off + (ts[1] ?? ts[0] ?? 0);
        const w = (c.text || '').trim();
        if (!w || s < lastEnd - 0.05) continue;
        words.push({ w, s, e: en });
        lastEnd = Math.max(lastEnd, en);
      }
      postMessage({ type: 'chunk', words, done: k + 1, of: n });
    }
    postMessage({ type: 'done' });
  } catch (err) {
    postMessage({ type: 'error', msg: String((err && err.message) || err) });
  }
};
