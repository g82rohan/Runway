// Shared by the transcriber and the summarizer workers: the one piece of outside code they run.
// transformers.js itself is served from this site (public/vendor). The engine underneath it
// (21 MB of WebAssembly) still downloads from a CDN, so it is checked against a known fingerprint
// before it is allowed to run.

export const LIBRARY = '/vendor/transformers-3.8.1.min.js';

const ENGINE = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/ort-wasm-simd-threaded.jsep.wasm';
const ENGINE_SHA256 = 'c46655e8a94afc45338d4cb2b840475f88e5012d524509916e505079c00bfa39';

async function verifiedEngine() {
  const res = await fetch(ENGINE);
  if (!res.ok) throw new Error('The engine could not be downloaded');
  const bytes = await res.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  if (hex !== ENGINE_SHA256) throw new Error('The engine did not match its fingerprint');
  return bytes;
}

// The library, ready to use: models come only from the Hugging Face hub, the engine is verified.
export async function loadLibrary() {
  const lib = await import(LIBRARY);
  lib.env.allowLocalModels = false;
  const wasm = lib.env.backends.onnx.wasm;
  // No outside path for the engine's loader script: the copy built into the library is used, and
  // the engine itself is handed over already verified, so nothing else is fetched to run.
  wasm.wasmPaths = undefined;
  wasm.wasmBinary = await verifiedEngine();
  return lib;
}

// Adds up the several files a model downloads into one overall figure, posted as { type: 'progress' }.
export function progressReporter() {
  const sizes = new Map();
  const report = (p) => {
    if (p.status !== 'progress' || !p.total) return;
    sizes.set(p.file, [p.loaded, p.total]);
    let loaded = 0;
    let total = 0;
    for (const [l, t] of sizes.values()) {
      loaded += l;
      total += t;
    }
    self.postMessage({ type: 'progress', progress: total ? loaded / total : 0 });
  };
  report.reset = () => sizes.clear();
  return report;
}
