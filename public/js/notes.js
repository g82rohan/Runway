// Meeting notes: a private log of every call. Each meeting gets one record when the first person
// joins a room and is closed when the last one leaves. If the listener was on, the record also
// holds what was said, and a summary written from it by a language model that runs on this
// computer (see summary-worker.js). Nothing is sent to an AI service.
//
// Who can read a meeting's notes: the people who were in the call, plus the CTO and CEO, who see
// all of them. firestore.rules enforces this; nobody can add themselves once a meeting has ended.
//
// Collections
//   meetingNotes/{id}             { room, roomName, title, startedAt, endedAt, live, attendees: [email],
//                                   createdBy, lastPeer, beatAt (server time of its last sign of life), transcribed,
//                                   summary: { overview, points, takeaways, actions, by, at, model } | null }
//   meetingNotes/{id}/lines/{id}  what was said: { email, text, at }
//
// For screens
//   useNotes()                    re-render when notes or summary progress change
//   notes()                       finished and running meetings I may read, newest first
//   noteById(id)
//   noteTitle(note)               its own title, or "<room>, <date>"
//   canSeeAllNotes()              CTO and CEO
//   renameNote(id, title)
//   canDeleteNote(note), deleteNote(id)
//   watchLines(id, onLines)       -> stop; lines sorted by time
//   blocksOf(lines)               consecutive lines by one person merged: [{ email, text, at }]
//   canSummarize()                this computer can run the summarizer
//   summarizeNote(id)             writes (or rewrites) the summary; progress in summaryStatus(id)
//   summaryStatus(id)             { status: 'idle'|'loading'|'writing'|'short'|'unsupported'|'failed', progress, step, steps }
//
// For call.js
//   startNotes({ sessionAlive })  -> stop
//   createMeeting / joinMeeting / beatMeeting / finishMeeting / addLine / markTranscribed

import { useReducer, useEffect } from './lib.js';
import { store, millis } from './store.js';
import { db, myEmail, memberName } from './data.js';
import { uid, now, firstName, formatDate, toDateStr } from './util.js';

const state = { notes: [], ready: false };
const status = new Map(); // note id -> summary progress on this computer
const IDLE = { status: 'idle', progress: 0, step: 0, steps: 0 };
const STALE_AFTER = 150000; // a running meeting nobody is in any more is closed after this long

let version = 0;
const listeners = new Set();
function emit() {
  version++;
  for (const fn of listeners) fn();
}
export function useNotes() {
  const [, force] = useReducer((x) => (x + 1) | 0, 0);
  useEffect(() => {
    listeners.add(force);
    return () => listeners.delete(force);
  }, []);
  return state;
}

const linesPath = (id) => `meetingNotes/${id}/lines`;

export const canSeeAllNotes = () => ['owner', 'ceo'].includes(db.me?.role);
export const notes = () => state.notes;
export const noteById = (id) => state.notes.find((n) => n.id === id) || null;
export const noteTitle = (note) => (note && (note.title || `${note.roomName || 'Meeting'}, ${formatDate(toDateStr(new Date(note.startedAt || now())))}`)) || '';

/* ------------------------------------------------------------------ the log */

let sessionAlive = () => true;

export function startNotes(opts = {}) {
  sessionAlive = opts.sessionAlive || (() => true);
  const me = myEmail();
  const query = canSeeAllNotes() ? {} : { where: [['attendees', 'array-contains', me]] };
  const stopWatch = store.watch(
    'meetingNotes',
    query,
    (docs) => {
      state.notes = docs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
      state.ready = true;
      emit();
    },
    () => {
      state.ready = true;
      emit();
    },
  );
  const tick = setInterval(sweep, 60000);
  const first = setTimeout(sweep, 20000);
  return () => {
    stopWatch();
    clearInterval(tick);
    clearTimeout(first);
    state.notes = [];
    state.ready = false;
    stopWorker();
  };
}

// A meeting whose last person closed the laptop instead of leaving is still marked as running.
// Whoever can see it closes it, timed by its last sign of life.
function sweep() {
  for (const note of state.notes) {
    if (!note.live || sessionAlive(note.id)) continue;
    const last = note.beatAt ? millis(note.beatAt) : note.startedAt || 0;
    if (now() - last < STALE_AFTER) continue;
    // Several people may notice at once; only the one who opened the meeting writes its summary.
    finishMeeting(note.id, Math.max(last, note.startedAt || 0), { summarize: note.createdBy === myEmail() }).catch(() => {});
  }
}

// The first person into an empty room opens the meeting's record.
export function createMeeting(id, { room, roomName, peerId }) {
  const me = myEmail();
  const t = now();
  return store.set('meetingNotes', id, {
    room,
    roomName: String(roomName || 'Meeting room').slice(0, 60),
    title: '',
    startedAt: t,
    endedAt: null,
    live: true,
    attendees: [me],
    createdBy: me,
    lastPeer: peerId,
    beatAt: store.serverTime(),
    transcribed: false,
    summary: null,
  });
}

// Everyone who joins the call afterwards adds themselves, which is what lets them read its notes.
// The rules only allow this while the meeting is running (it showed a sign of life in the last
// few minutes) and the person is in the room.
export const joinMeeting = (id, { peerId }) => store.update('meetingNotes', id, { attendees: store.arrayUnion(myEmail()), lastPeer: peerId });

export const beatMeeting = (id) => store.update('meetingNotes', id, { beatAt: store.serverTime() });

export const markTranscribed = (id) => store.update('meetingNotes', id, { transcribed: true });

export const addLine = (id, text, at) => store.set(linesPath(id), uid(), { email: myEmail(), text: String(text).slice(0, 2000), at });

// Called by the last person out. A call nobody else joined and where nothing was written down is
// not worth a record.
export async function finishMeeting(id, endedAt = now(), { summarize = true } = {}) {
  const lines = await store.list(linesPath(id)).catch(() => []);
  const note = noteById(id) || (await store.get('meetingNotes', id).catch(() => null));
  if (!note) return;
  if (!lines.length && (note.attendees || []).length < 2) {
    await store.remove('meetingNotes', id).catch(() => {});
    return;
  }
  await store.update('meetingNotes', id, { live: false, endedAt, transcribed: lines.length > 0 });
  const newest = lines.reduce((t, l) => Math.max(t, l.at || 0), 0);
  if (summarize && lines.length && (!note.summary || (note.summary.at || 0) < newest)) summarizeNote(id).catch(() => {});
}

export const renameNote = (id, title) => store.update('meetingNotes', id, { title: String(title || '').trim().slice(0, 120) });

// The CTO and CEO can delete any meeting's notes; anyone can delete the notes of a call they were alone in.
export const canDeleteNote = (note) => Boolean(note) && (canSeeAllNotes() || ((note.attendees || []).length === 1 && note.attendees[0] === myEmail()));

export async function deleteNote(id) {
  const lines = await store.list(linesPath(id)).catch(() => []);
  // Lines first: once the record is gone the rules no longer know who may touch them.
  for (let i = 0; i < lines.length; i += 400) {
    await store.batch(lines.slice(i, i + 400).map((l) => ({ op: 'remove', path: linesPath(id), id: l.id })));
  }
  await store.remove('meetingNotes', id);
  status.delete(id);
}

/* ------------------------------------------------------------------ what was said */

export function watchLines(id, onLines) {
  return store.watch(
    linesPath(id),
    {},
    (docs) => onLines(docs.sort((a, b) => (a.at || 0) - (b.at || 0))),
    () => onLines([]),
  );
}

// Someone's consecutive lines read as one paragraph.
export function blocksOf(lines) {
  const blocks = [];
  for (const line of lines) {
    const last = blocks[blocks.length - 1];
    if (last && last.email === line.email && line.at - last.end < 60000) {
      last.text += ` ${line.text}`;
      last.end = line.at;
    } else blocks.push({ email: line.email, text: line.text, at: line.at, end: line.at });
  }
  return blocks;
}

/* ------------------------------------------------------------------ the summary */

export const canSummarize = () => Boolean(navigator.gpu);
export const summaryStatus = (id) => status.get(id) || IDLE;

function setStatus(id, patch) {
  status.set(id, { ...IDLE, ...patch });
  emit();
}

let worker = null;
let idle = null;
let nextJob = 1;
const jobs = new Map(); // job id -> { noteId, resolve, reject }

function stopWorker() {
  clearTimeout(idle);
  if (worker) worker.terminate();
  worker = null;
  for (const job of jobs.values()) job.reject(new Error('stopped'));
  jobs.clear();
}

function getWorker() {
  clearTimeout(idle);
  if (worker) return worker;
  worker = new Worker(new URL('./summary-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (data.type === 'progress') {
      for (const job of jobs.values()) if (summaryStatus(job.noteId).status === 'loading') setStatus(job.noteId, { status: 'loading', progress: data.progress });
      return;
    }
    const job = jobs.get(data.id);
    if (!job) return;
    if (data.type === 'writing') return setStatus(job.noteId, { status: 'writing', step: data.step, steps: data.steps });
    jobs.delete(data.id);
    if (data.type === 'done') job.resolve(data);
    else job.reject(Object.assign(new Error(data.message), { code: data.code }));
    // The model holds over a gigabyte of memory; let it go once nothing is waiting.
    if (!jobs.size) idle = setTimeout(stopWorker, 90000);
  };
  worker.onerror = () => {
    const waiting = [...jobs.values()];
    stopWorker();
    for (const job of waiting) setStatus(job.noteId, { status: 'failed' });
  };
  return worker;
}

export async function summarizeNote(id) {
  const current = summaryStatus(id).status;
  if (current === 'loading' || current === 'writing') return;
  if (!canSummarize()) return setStatus(id, { status: 'unsupported' });
  setStatus(id, { status: 'loading' });
  try {
    const lines = (await store.list(linesPath(id))).sort((a, b) => (a.at || 0) - (b.at || 0));
    const transcript = blocksOf(lines).map((b) => ({ name: firstName(memberName(b.email)) || 'Someone', text: b.text }));
    const words = transcript.reduce((n, b) => n + b.text.split(/\s+/).length, 0);
    if (words < 30) return setStatus(id, { status: 'short' });
    const job = nextJob++;
    const result = await new Promise((resolve, reject) => {
      jobs.set(job, { noteId: id, resolve, reject });
      getWorker().postMessage({ type: 'summarize', id: job, transcript });
    });
    await store.update('meetingNotes', id, { summary: { ...result.summary, by: myEmail(), at: now(), model: result.model } });
    setStatus(id, { status: 'idle' });
  } catch (err) {
    setStatus(id, { status: err && err.code === 'unsupported' ? 'unsupported' : 'failed' });
  }
}
