// Runs Whisper off the main thread so a call stays smooth while speech is written down.
// transformers.js (Apache 2.0) is served from this site (public/vendor); models (MIT) come from the
// Hugging Face hub. Uses the graphics card when the browser allows it (WebGPU), otherwise a smaller
// model on the CPU.

import { loadLibrary, progressReporter } from './engine.js';

let transcriber = null;

async function load() {
  const { pipeline } = await loadLibrary();
  const progress_callback = progressReporter();

  let gpu = null;
  try {
    gpu = self.navigator.gpu ? await self.navigator.gpu.requestAdapter() : null;
  } catch {}
  if (gpu) {
    try {
      transcriber = await pipeline('automatic-speech-recognition', 'onnx-community/whisper-base', {
        device: 'webgpu',
        dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
        progress_callback,
      });
      return 'webgpu';
    } catch {
      progress_callback.reset();
    }
  }
  transcriber = await pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny', { device: 'wasm', dtype: 'q8', progress_callback });
  return 'wasm';
}

self.onmessage = async ({ data }) => {
  if (data.type === 'load') {
    try {
      self.postMessage({ type: 'ready', engine: await load() });
    } catch (err) {
      self.postMessage({ type: 'failed', message: String((err && err.message) || err) });
    }
    return;
  }
  if (data.type === 'audio') {
    let text = '';
    try {
      const out = await transcriber(data.samples, { language: data.language, task: 'transcribe' });
      text = Array.isArray(out) ? out.map((o) => o.text).join(' ') : out.text;
    } catch {
      // A phrase that fails is skipped; the meeting goes on.
    }
    self.postMessage({ type: 'text', id: data.id, text });
  }
};
