// Writes meeting notes from a transcript with a small open-source language model (Microsoft's
// Phi-3.5 mini, MIT licence) that runs on this computer's graphics card. Nothing is sent to an AI service: the
// model is downloaded once from the Hugging Face hub and cached by the browser.
//
// in:  { type: 'summarize', id, transcript: [{ name, text }] }
// out: { type: 'progress', progress } while the model downloads
//      { type: 'writing', id, step, steps }
//      { type: 'done', id, summary: { overview, points, takeaways, actions }, model }
//      { type: 'failed', id, code: 'unsupported' | 'error', message }

import { loadLibrary, progressReporter } from './engine.js';

const MODEL = 'onnx-community/Phi-3.5-mini-instruct-onnx-web'; // about 2.3 GB, downloaded once per computer
const PART_WORDS = 1100; // a long meeting is read a part at a time

let generator = null;
let loading = null;

async function load() {
  let adapter = null;
  try {
    adapter = self.navigator.gpu ? await self.navigator.gpu.requestAdapter() : null;
  } catch {}
  if (!adapter || !adapter.features.has('shader-f16')) {
    const err = new Error('This computer cannot run the summarizer');
    err.code = 'unsupported';
    throw err;
  }
  const { pipeline } = await loadLibrary();
  generator = await pipeline('text-generation', MODEL, { device: 'webgpu', dtype: 'q4f16', progress_callback: progressReporter() });
}

async function ask(system, user, maxTokens) {
  const out = await generator(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    { max_new_tokens: maxTokens, do_sample: false },
  );
  const turns = out[0].generated_text;
  return String(turns[turns.length - 1].content || '').trim();
}

const RULES = 'You write clear, accurate notes from meeting transcripts. Use only what was said in the transcript. Never invent names, numbers, dates or decisions. The transcript was written down by a machine and may contain small mistakes.';

const FORMAT = `Write the notes in exactly this format: these four headings in capitals, each on its own line, and nothing before or after them.

SUMMARY
Two or three plain sentences saying what the meeting was about and what came out of it.

MAIN POINTS
- one short bullet for each topic that was discussed, with the facts and numbers that were said

TAKEAWAYS
- one short bullet for each decision or conclusion that was reached

NEXT STEPS
- Name: what that person said they will do, and by when if they said

Write ordinary sentences, not titles: only capitalise the first word and names. Start every next step with the name of the person who will do it. If a section has nothing, write "- None" under it.`;

function split(transcript) {
  const parts = [[]];
  let words = 0;
  for (const line of transcript) {
    const n = line.text.split(/\s+/).length;
    if (words && words + n > PART_WORDS) {
      parts.push([]);
      words = 0;
    }
    parts[parts.length - 1].push(line);
    words += n;
  }
  return parts;
}
const asText = (lines) => lines.map((l) => `${l.name}: ${l.text}`).join('\n');

const HEADING = /^[#*\s]*(SUMMARY|MAIN POINTS|TAKEAWAYS|NEXT STEPS)\b[*:\s-]*(.*)$/i;

function parse(text) {
  const sections = { SUMMARY: [], 'MAIN POINTS': [], TAKEAWAYS: [], 'NEXT STEPS': [] };
  let current = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(HEADING);
    // A heading is short; a sentence that merely starts with the word is not one.
    if (m && (m[2].length === 0 || line.length - m[2].length < 20)) {
      current = m[1].toUpperCase();
      if (m[2]) sections[current].push(m[2]);
      continue;
    }
    if (current) sections[current].push(line);
  }
  const tidy = (l) => l.replace(/^([-*•]|\d+[.)])\s*/, '').replace(/\*\*/g, '').trim();
  const bullets = (list) =>
    list
      .map(tidy)
      .filter((l) => l && !/^(none|n\/a|nothing)\.?$/i.test(l))
      .slice(0, 12)
      .map((l) => l.slice(0, 400));
  return {
    overview: sections.SUMMARY.map(tidy).join(' ').slice(0, 1200),
    points: bullets(sections['MAIN POINTS']),
    takeaways: bullets(sections.TAKEAWAYS),
    actions: bullets(sections['NEXT STEPS']),
  };
}

async function summarize(id, transcript) {
  const parts = split(transcript);
  const steps = parts.length > 1 ? parts.length + 1 : 1;
  let source = `Transcript:\n${asText(parts[0])}`;
  if (parts.length > 1) {
    const notes = [];
    for (let i = 0; i < parts.length; i++) {
      self.postMessage({ type: 'writing', id, step: i + 1, steps });
      notes.push(
        await ask(RULES, `This is part ${i + 1} of ${parts.length} of a meeting.\n\n${asText(parts[i])}\n\nList what was discussed, what was decided, and who said they will do what, as short bullets. Keep names.`, 320),
      );
    }
    source = `Notes taken from each part of the meeting, in order:\n${notes.join('\n')}`;
  }
  self.postMessage({ type: 'writing', id, step: steps, steps });
  const text = await ask(RULES, `${source}\n\n${FORMAT}`, 520);
  const summary = parse(text);
  // A model that ignored the format still said something worth keeping.
  if (!summary.overview && !summary.points.length) summary.overview = text.replace(/\s+/g, ' ').slice(0, 1200);
  return summary;
}

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  if (data.type !== 'summarize') return;
  queue = queue.then(async () => {
    try {
      if (!generator) await (loading || (loading = load()));
      self.postMessage({ type: 'done', id: data.id, summary: await summarize(data.id, data.transcript), model: MODEL });
    } catch (err) {
      loading = null;
      self.postMessage({ type: 'failed', id: data.id, code: (err && err.code) || 'error', message: String((err && err.message) || err) });
    }
  });
};
