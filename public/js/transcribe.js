// Meeting transcription with Whisper (OpenAI's open-source speech model, MIT license), run on this
// computer by transformers.js (Apache 2.0). Nothing is sent to a transcription service: the model
// is downloaded once (and cached by the browser), then each person's own microphone is written
// down on their own machine. That also means every line is known to be theirs.
//
// createTranscriber({ track, onText(text, at), onStatus(status, progress) }) -> { stop() }
//   status: 'loading' (progress 0..1) | 'on' | 'error'

const RATE = 16000; // what Whisper expects
const VOICE = 0.012; // loudness above which a moment counts as speech
const PAUSE = 1.1; // seconds of quiet that end a phrase
const LONGEST = 24; // seconds; a phrase that runs longer is cut here
const SHORTEST = 0.35; // seconds of actual speech needed to bother transcribing
const LEAD_IN = 0.3; // seconds kept from before the first loud moment

let worker = null;
let ready = null; // resolves once the model is loaded
let nextJob = 1;
const jobs = new Map();
const statusListeners = new Set();
let loadState = { status: 'loading', progress: 0 };

function setLoadState(status, progress = 0) {
  loadState = { status, progress };
  for (const fn of statusListeners) fn(status, progress);
}

function loadModel() {
  if (ready) return ready;
  ready = new Promise((resolve, reject) => {
    try {
      worker = new Worker(new URL('./whisper-worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      return reject(err);
    }
    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') setLoadState('loading', data.progress);
      else if (data.type === 'ready') {
        setLoadState('on');
        resolve(data.engine);
      } else if (data.type === 'failed') {
        setLoadState('error');
        reject(new Error(data.message));
      } else if (data.type === 'text') {
        const done = jobs.get(data.id);
        jobs.delete(data.id);
        if (done) done(data.text);
      }
    };
    worker.onerror = (e) => {
      setLoadState('error');
      reject(new Error(e.message || 'The transcriber could not start'));
    };
    worker.postMessage({ type: 'load' });
  });
  ready.catch(() => {
    // Let a later attempt start over (for example after a failed download).
    if (worker) worker.terminate();
    worker = null;
    ready = null;
  });
  return ready;
}

function transcribe(samples) {
  return new Promise((resolve) => {
    const id = nextJob++;
    jobs.set(id, resolve);
    worker.postMessage({ type: 'audio', id, samples, language: (navigator.language || 'en').slice(0, 2).toLowerCase() }, [samples.buffer]);
  });
}

// Whisper fills silence and noise with stock phrases; drop those and bracketed sound descriptions.
function clean(text) {
  const t = String(text || '')
    .replace(/\[[^\]]*\]|\([^)]*\)|♪/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/[\p{L}\p{N}]/u.test(t)) return '';
  if (/^(thanks? (you )?for watching[.!]?|thank you[.!]?|you[.!]?|bye[.!]?|\.+)$/i.test(t)) return '';
  return t;
}

// Averages the input down to 16 kHz. Good enough for speech and works at any device sample rate.
function makeResampler(fromRate) {
  const step = fromRate / RATE;
  let position = 0; // how far into the next output sample's window we are
  let sum = 0;
  let count = 0;
  return (input) => {
    const out = new Float32Array(Math.ceil(input.length / step) + 1);
    let n = 0;
    for (let i = 0; i < input.length; i++) {
      sum += input[i];
      count++;
      position++;
      if (position >= step) {
        out[n++] = sum / count;
        sum = 0;
        count = 0;
        position -= step;
      }
    }
    return out.subarray(0, n);
  };
}

export function createTranscriber({ track, onText, onStatus }) {
  let stopped = false;
  let context = null;
  let node = null;
  let source = null;
  let chain = Promise.resolve(); // phrases are transcribed one at a time, in order

  const report = (status, progress) => !stopped && onStatus(status, progress);
  statusListeners.add(report);
  report(loadState.status === 'on' ? 'loading' : loadState.status, loadState.progress);

  // The phrase being collected.
  let parts = [];
  let length = 0; // samples collected
  let voiced = 0; // of which loud
  let quiet = 0; // samples since the last loud moment
  let startedAt = 0;
  const lead = []; // the last moments before speech starts

  const flush = () => {
    const enough = voiced / RATE >= SHORTEST;
    const samples = enough ? new Float32Array(length) : null;
    if (samples) {
      let at = 0;
      for (const p of parts) {
        samples.set(p, at);
        at += p.length;
      }
    }
    const when = startedAt;
    parts = [];
    length = voiced = quiet = 0;
    if (!samples) return;
    chain = chain
      .then(() => transcribe(samples))
      .then((text) => {
        const t = clean(text);
        if (t) onText(t, when);
      })
      .catch(() => {});
  };

  const feed = (block) => {
    let sum = 0;
    for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
    const loud = Math.sqrt(sum / (block.length || 1)) > VOICE;
    if (!length) {
      if (!loud) {
        lead.push(block);
        let kept = lead.reduce((n, p) => n + p.length, 0);
        while (lead.length > 1 && kept - lead[0].length >= LEAD_IN * RATE) kept -= lead.shift().length;
        return;
      }
      startedAt = Date.now();
      for (const p of lead) {
        parts.push(p);
        length += p.length;
      }
      lead.length = 0;
    }
    parts.push(block);
    length += block.length;
    if (loud) {
      voiced += block.length;
      quiet = 0;
    } else quiet += block.length;
    if (quiet >= PAUSE * RATE || length >= LONGEST * RATE) flush();
  };

  loadModel().then(
    () => {
      if (stopped) return;
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        context = new Ctx();
        const resample = makeResampler(context.sampleRate);
        source = context.createMediaStreamSource(new MediaStream([track]));
        node = context.createScriptProcessor(4096, 1, 1);
        node.onaudioprocess = (e) => !stopped && feed(resample(e.inputBuffer.getChannelData(0)).slice());
        source.connect(node);
        node.connect(context.destination); // it only runs while connected; it outputs silence
        report('on');
      } catch {
        report('error');
      }
    },
    () => report('error'),
  );

  return {
    // Writes down what is left of the current phrase, then lets go of the microphone tap.
    stop() {
      if (stopped) return;
      if (length) flush();
      stopped = true;
      statusListeners.delete(report);
      if (node) node.onaudioprocess = null;
      try {
        if (source) source.disconnect();
        if (node) node.disconnect();
        if (context) context.close();
      } catch {}
    },
  };
}
