// Meetings: voice and video rooms, like a voice channel. Audio and video travel directly between
// the browsers in the room (WebRTC); the database only carries the small messages that set those
// connections up and who is in which room. There is no media server, which keeps this free and
// private, and suits a handful of people per room rather than a crowd.
//
// Safety: sound and picture are encrypted between the browsers (WebRTC's DTLS-SRTP). A connection
// is only ever set up with someone who is listed in the same room, as themselves: the rules stop
// anyone writing a setup message or a room entry under another person's name, and this file
// ignores anything from a sender who is not on the room's list. So nobody can listen unseen.
//
// Every call is one meeting with a private record (see notes.js). The people in a room all point
// at the same record: the one the longest-present person is in.
//
// Collections
//   meetings/{roomId}        rooms: { name, order, transcript: { id, by, startedAt } | null }
//                            The room 'main' always exists, with or without a record.
//   meetingPeers/{peerId}    one per open tab in a room: { room, email, joinedAt, seenAt, mic, cam, share, session }
//                            peerId is "<email>~<random>"; session is the meeting record's id
//   meetingSignals/{id}      connection setup messages between two peers, readable only by the
//                            person they are for and deleted once read

import { useReducer, useEffect } from './lib.js';
import { store } from './store.js';
import { TURN_SERVERS } from './config.js';
import { myEmail, canManage, memberName } from './data.js';
import { uid, now } from './util.js';
import { createTranscriber } from './transcribe.js';
import { startNotes, noteById, createMeeting, joinMeeting, beatMeeting, finishMeeting, addLine, markTranscribed, watchLines, summarizeNote } from './notes.js';

export const MAIN_ROOM = 'main';
const HEARTBEAT = 30000;
const ALIVE_FOR = 100000; // a peer that has not checked in for this long has gone (closed laptop, lost tab)
const DIAL_TIMEOUT = 12000; // a connection that has not come up by then is torn down and dialled again
const DEVICES_KEY = 'runway.call.devices';
const ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }, ...(TURN_SERVERS || [])];

const state = {
  rooms: [], // room records
  peers: [], // everyone in any room
  call: null, // the call this tab is in
  lines: [], // what has been written down in the meeting I am in
};

/* ------------------------------------------------------------------ change notification */

let version = 0;
const listeners = new Set();
function emit() {
  version++;
  for (const fn of listeners) fn();
}
// Re-render the calling component whenever anything about meetings changes.
export function useCall() {
  const [, force] = useReducer((x) => (x + 1) | 0, 0);
  useEffect(() => {
    listeners.add(force);
    return () => listeners.delete(force);
  }, []);
  return state;
}

// The same object useCall() hands to components, for code outside them.
export const callState = () => state;

/* ------------------------------------------------------------------ rooms and who is in them */

// Each peer stamps its record with its own clock, and clocks differ between computers. So a peer's
// last sign of life is timed by when this tab saw the stamp change, not by the stamp itself. Only
// records that were already there when this tab started are judged by their stamp.
const heard = new Map(); // peer id -> [stamp, when this tab first saw that stamp]
let heardAny = false;
function notePeers(docs) {
  const t = now();
  for (const p of docs) {
    const h = heard.get(p.id);
    if (!h || h[0] !== p.seenAt) heard.set(p.id, [p.seenAt, heardAny ? t : Math.min(p.seenAt || 0, t)]);
  }
  for (const id of [...heard.keys()]) if (!docs.some((p) => p.id === id)) heard.delete(id);
  heardAny = true;
}
const isAlive = (p) => {
  const h = heard.get(p.id);
  return now() - (h ? h[1] : Math.min(p.seenAt || 0, now())) < ALIVE_FOR;
};

export function rooms() {
  const extra = state.rooms.filter((r) => r.id !== MAIN_ROOM && r.name).sort((a, b) => (a.order || 0) - (b.order || 0));
  const main = state.rooms.find((r) => r.id === MAIN_ROOM);
  return [{ id: MAIN_ROOM, ...main, name: (main && main.name) || 'Meeting room' }, ...extra];
}
export const roomById = (id) => rooms().find((r) => r.id === id) || null;
// People in a room, in the order they joined.
export const peersIn = (roomId) =>
  state.peers.filter((p) => p.room === roomId && isAlive(p)).sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0) || (a.id < b.id ? -1 : 1));
export const peopleInCalls = () => new Set(state.peers.filter(isAlive).map((p) => p.email)).size;

export function createRoom(name) {
  const id = uid();
  store.set('meetings', id, { name: String(name).trim().slice(0, 40), order: now(), createdBy: myEmail(), createdAt: now(), transcript: null });
  return id;
}
export const renameRoom = (id, name) => store.set('meetings', id, { name: String(name).trim().slice(0, 40) }, true);
export const deleteRoom = (id) => (id === MAIN_ROOM ? Promise.resolve() : store.remove('meetings', id));

// Start listening for rooms and who is in them. Call once the workspace has loaded; returns stop().
export function startMeetings() {
  const stops = [
    store.watch('meetings', {}, (docs) => {
      state.rooms = docs;
      onRoomChange();
      emit();
    }),
    store.watch('meetingPeers', {}, (docs) => {
      // An entry is only believed if its id carries its owner's address (the rules require it).
      const peers = docs.filter((p) => typeof p.email === 'string' && String(p.id).startsWith(`${p.email}~`));
      notePeers(peers);
      state.peers = peers;
      syncConnections();
      syncSession();
      emit();
    }),
    startNotes({ sessionAlive: (id) => state.peers.some((p) => p.session === id && isAlive(p)) }),
  ];
  // People drop out of the list by going quiet, which no update announces.
  const tick = setInterval(() => {
    syncConnections();
    syncSession();
    emit();
  }, 15000);
  const bye = () => {
    if (state.call) store.remove('meetingPeers', state.call.peerId).catch(() => {});
  };
  window.addEventListener('pagehide', bye);
  return () => {
    stops.forEach((stop) => stop());
    heard.clear();
    heardAny = false;
    clearInterval(tick);
    window.removeEventListener('pagehide', bye);
    leaveRoom();
  };
}

/* ------------------------------------------------------------------ devices */

function savedDevices() {
  try {
    return JSON.parse(localStorage.getItem(DEVICES_KEY)) || {};
  } catch {
    return {};
  }
}
const audioConstraints = (id) => ({ echoCancellation: true, noiseSuppression: true, autoGainControl: true, ...(id && { deviceId: { ideal: id } }) });
const videoConstraints = (id) => ({ width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, ...(id && { deviceId: { ideal: id } }) });

// { mics, cams, speakers }: each [{ id, label }]. Labels are only available once the browser has
// been allowed to use a microphone or camera.
export async function listDevices() {
  const out = { mics: [], cams: [], speakers: [] };
  if (!navigator.mediaDevices?.enumerateDevices) return out;
  const kinds = { audioinput: 'mics', videoinput: 'cams', audiooutput: 'speakers' };
  for (const d of await navigator.mediaDevices.enumerateDevices()) {
    const list = out[kinds[d.kind]];
    if (list && d.deviceId) list.push({ id: d.deviceId, label: d.label || `${d.kind === 'audiooutput' ? 'Speaker' : d.kind === 'videoinput' ? 'Camera' : 'Microphone'} ${list.length + 1}` });
  }
  return out;
}

// kind: 'mic' | 'cam' | 'speaker'. Remembered on this device.
export async function setDevice(kind, id) {
  const devices = { ...savedDevices(), [kind]: id };
  try {
    localStorage.setItem(DEVICES_KEY, JSON.stringify(devices));
  } catch {}
  const c = state.call;
  if (!c) return;
  c.devices = devices;
  if (kind === 'mic' && c.micTrack) {
    const wasOn = c.mic;
    await acquireMic();
    setMicEnabled(wasOn);
  }
  if (kind === 'cam' && c.cam) {
    await stopCam();
    await toggleCam();
  }
  emit();
}

/* ------------------------------------------------------------------ joining and leaving */

const explain = (err, what) =>
  err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')
    ? `The browser is blocking the ${what}. Allow it for this site in the address bar`
    : err && (err.name === 'NotFoundError' || err.name === 'OverconstrainedError')
      ? `No ${what} was found`
      : `The ${what} could not be started`;

export async function joinRoom(roomId) {
  if (state.call) {
    if (state.call.roomId === roomId) return;
    await leaveRoom();
  }
  const me = myEmail();
  // Join the meeting already running in the room, or start a new one.
  const running = peersIn(roomId).find((p) => p.session);
  const c = {
    roomId,
    peerId: `${me}~${uid(10)}`,
    joinedAt: now(),
    session: running ? running.session : uid(),
    madeSession: !running,
    inNote: false, // true once I am on the meeting's record, which is what lets me read and add to it
    entering: false,
    published: false,
    beats: 0,
    devices: savedDevices(),
    mic: false,
    cam: false,
    share: false,
    micTrack: null,
    camTrack: null,
    shareTrack: null,
    preview: null, // my own camera or shared screen, for my tile
    conns: new Map(),
    early: new Map(), // connection details that arrived before the offer they belong to
    handled: new Set(),
    queue: Promise.resolve(),
    seq: 0,
    speaking: new Set(),
    meters: new Map(),
    notice: '',
    transcriber: null,
    transcribing: { status: 'off', progress: 0 },
    stops: [],
  };
  state.call = c;
  emit();

  await acquireMic();
  if (state.call !== c) return; // left while the browser was asking for the microphone
  setMicEnabled(Boolean(c.micTrack));

  // Clear out records a crashed tab of mine may have left behind.
  for (const p of state.peers) if (p.email === me && !isAlive(p)) store.remove('meetingPeers', p.id).catch(() => {});

  await publish(true).catch(() => {});
  if (state.call !== c) return;
  c.published = true;
  syncSession();
  c.stops.push(
    store.watch('meetingSignals', { where: [['toEmail', '==', me], ['to', '==', c.peerId]] }, (docs) => {
      for (const s of docs.sort((a, b) => (a.n || 0) - (b.n || 0))) {
        if (c.handled.has(s.id)) continue;
        c.handled.add(s.id);
        store.remove('meetingSignals', s.id).catch(() => {});
        c.queue = c.queue
          .then(async () => {
            if (state.call === c && (await trusted(c, s))) await onSignal(c, s);
          })
          .catch(() => {});
      }
    }),
  );
  const beat = setInterval(() => {
    publish().catch(() => {});
    syncSession();
    // The longest-present person keeps the meeting's record marked as alive.
    const first = peersIn(c.roomId)[0];
    if (c.inNote && first && first.id === c.peerId && c.beats++ % 2 === 0) beatMeeting(c.session).catch(() => {});
  }, HEARTBEAT);
  const meter = setInterval(measure, 160);
  c.stops.push(() => clearInterval(beat), () => clearInterval(meter));
  syncConnections();
  onRoomChange();
  emit();
}

function publish(first) {
  const c = state.call;
  if (!c) return Promise.resolve();
  const data = { room: c.roomId, email: myEmail(), joinedAt: c.joinedAt, seenAt: now(), mic: c.mic, cam: c.cam, share: c.share, session: c.session };
  return store.set('meetingPeers', c.peerId, data, !first);
}

export async function leaveRoom() {
  const c = state.call;
  if (!c) return;
  // The last one out switches the listener off and closes the meeting's record.
  if (peersIn(c.roomId).every((p) => p.id === c.peerId)) {
    if (transcriptOf(c.roomId)) store.set('meetings', c.roomId, { transcript: null }, true).catch(() => {});
    if (c.inNote) finishMeeting(c.session).catch(() => {});
  }
  state.call = null;
  stopTranscriber(c);
  for (const stop of c.stops) stop();
  for (const conn of c.conns.values()) closeConn(conn);
  for (const t of [c.micTrack, c.camTrack, c.shareTrack]) if (t) t.stop();
  if (c.audioContext) c.audioContext.close().catch(() => {});
  store.remove('meetingPeers', c.peerId).catch(() => {});
  state.lines = [];
  stopLines();
  watchedTranscript = null;
  emit();
}

/* ------------------------------------------------------------------ the meeting's record */

// Everyone in a room belongs to one meeting: the one the longest-present person is in. Two people
// who walk into an empty room at the same moment each start one; this settles them on the same.
function syncSession() {
  const c = state.call;
  if (!c || !c.published) return;
  const first = peersIn(c.roomId).find((p) => p.session);
  if (first && first.id !== c.peerId && first.session !== c.session) {
    const dropped = c.madeSession && c.inNote ? c.session : null;
    c.session = first.session;
    c.madeSession = false;
    c.inNote = false;
    publish().catch(() => {});
    if (dropped) finishMeeting(dropped, now(), { summarize: false }).catch(() => {}); // empty, so it is removed
    followLines();
  }
  if (!c.inNote && !c.entering) enterMeeting(c);
}

async function enterMeeting(c) {
  c.entering = true;
  const session = c.session;
  const info = { room: c.roomId, roomName: (roomById(c.roomId) || {}).name, peerId: c.peerId };
  try {
    const seen = noteById(session);
    if (!seen || !(seen.attendees || []).includes(myEmail())) {
      let exists = true; // a record I may not read yet is one that exists
      try {
        exists = Boolean(await store.get('meetingNotes', session));
      } catch {}
      if (exists) await joinMeeting(session, info);
      else await createMeeting(session, info);
    }
    if (state.call === c && c.session === session) {
      c.inNote = true;
      followLines();
      emit();
    }
  } catch {
    // The record may not be there yet. Try again shortly, and on every heartbeat after that.
    setTimeout(() => state.call === c && syncSession(), 2500);
  } finally {
    c.entering = false;
  }
}

/* ------------------------------------------------------------------ microphone, camera, screen */

async function acquireMic() {
  const c = state.call;
  if (!c) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(c.devices.mic) });
    if (state.call !== c) return stream.getTracks().forEach((t) => t.stop());
    if (c.micTrack) c.micTrack.stop();
    c.micTrack = stream.getAudioTracks()[0] || null;
    c.notice = '';
    watchLevel(c, c.peerId, c.micTrack);
    for (const conn of c.conns.values()) if (conn.audio) conn.audio.sender.replaceTrack(c.micTrack).catch(() => {});
    if (c.transcriber) restartTranscriber(c);
    else if (watchedTranscript) startTranscriber(c, watchedTranscript); // it was waiting for a microphone
  } catch (err) {
    c.notice = `${explain(err, 'microphone')}. You can still listen`;
  }
}

function setMicEnabled(on) {
  const c = state.call;
  if (!c) return;
  c.mic = Boolean(on && c.micTrack);
  if (c.micTrack) c.micTrack.enabled = c.mic;
  publish().catch(() => {});
  emit();
}

export async function toggleMic() {
  const c = state.call;
  if (!c) return;
  if (!c.micTrack) {
    await acquireMic();
    return setMicEnabled(true);
  }
  setMicEnabled(!c.mic);
}

function sendVideo(c) {
  const track = c.shareTrack || c.camTrack || null;
  c.preview = track ? new MediaStream([track]) : null;
  for (const conn of c.conns.values()) if (conn.video) conn.video.sender.replaceTrack(track).catch(() => {});
  publish().catch(() => {});
  emit();
}

async function stopCam() {
  const c = state.call;
  if (!c || !c.camTrack) return;
  c.camTrack.stop();
  c.camTrack = null;
  c.cam = false;
  sendVideo(c);
}

export async function toggleCam() {
  const c = state.call;
  if (!c) return;
  if (c.cam) return stopCam();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(c.devices.cam) });
    if (state.call !== c) return stream.getTracks().forEach((t) => t.stop());
    c.camTrack = stream.getVideoTracks()[0];
    c.camTrack.onended = () => stopCam();
    c.cam = true;
    c.notice = '';
    sendVideo(c);
  } catch (err) {
    c.notice = explain(err, 'camera');
    emit();
  }
}

function stopShare() {
  const c = state.call;
  if (!c || !c.shareTrack) return;
  c.shareTrack.onended = null;
  c.shareTrack.stop();
  c.shareTrack = null;
  c.share = false;
  sendVideo(c);
}

export const canShareScreen = () => Boolean(navigator.mediaDevices?.getDisplayMedia);

// Sharing a screen takes the place of the camera picture until it stops.
export async function toggleShare() {
  const c = state.call;
  if (!c) return;
  if (c.share) return stopShare();
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: false });
    if (state.call !== c) return stream.getTracks().forEach((t) => t.stop());
    c.shareTrack = stream.getVideoTracks()[0];
    c.shareTrack.onended = () => stopShare(); // the browser's own "Stop sharing" button
    c.share = true;
    sendVideo(c);
  } catch (err) {
    if (err && err.name !== 'NotAllowedError' && err.name !== 'AbortError') {
      c.notice = 'The screen could not be shared';
      emit();
    }
  }
}

/* ------------------------------------------------------------------ connections between peers */

// Of two peers, the one whose id sorts later makes the call, so exactly one side starts.
function syncConnections() {
  const c = state.call;
  if (!c) return;
  const others = peersIn(c.roomId).filter((p) => p.id !== c.peerId);
  for (const p of others) if (!c.conns.has(p.id) && c.peerId > p.id) startConn(c, p.id);
  for (const id of [...c.conns.keys()]) {
    if (!others.some((p) => p.id === id)) {
      closeConn(c.conns.get(id));
      c.conns.delete(id);
      c.speaking.delete(id);
    }
  }
}

function send(c, to, cid, kind, data) {
  return store
    .set('meetingSignals', uid(), { room: c.roomId, email: myEmail(), from: c.peerId, to, toEmail: to.slice(0, to.lastIndexOf('~')), cid, kind, data: JSON.stringify(data), n: now() * 1000 + (c.seq++ % 1000), at: now() })
    .catch(() => {});
}

function makeConn(c, otherId, cid) {
  const pc = new RTCPeerConnection({ iceServers: ICE });
  const conn = { id: otherId, cid, pc, stream: new MediaStream(), pending: [], audio: null, video: null, state: 'connecting' };
  c.conns.set(otherId, conn);
  pc.onicecandidate = (e) => e.candidate && send(c, otherId, cid, 'ice', e.candidate.toJSON());
  pc.ontrack = (e) => {
    conn.stream.addTrack(e.track);
    if (e.track.kind === 'audio') watchLevel(c, otherId, e.track);
    emit();
  };
  pc.onconnectionstatechange = () => {
    conn.state = pc.connectionState;
    if (pc.connectionState === 'failed' && c.conns.get(otherId) === conn) {
      // Try again from scratch. Only the calling side redials, so the two do not collide.
      closeConn(conn);
      c.conns.delete(otherId);
      setTimeout(() => state.call === c && syncConnections(), 1500);
    }
    emit();
  };
  // A setup message can get lost, and nothing would ever answer it. Give up on a connection that
  // has not come up in time; the calling side then dials again.
  setTimeout(() => {
    if (state.call !== c || c.conns.get(otherId) !== conn || pc.connectionState === 'connected') return;
    closeConn(conn);
    c.conns.delete(otherId);
    syncConnections();
    emit();
  }, DIAL_TIMEOUT);
  return conn;
}

function closeConn(conn) {
  if (!conn) return;
  conn.pc.onicecandidate = conn.pc.ontrack = conn.pc.onconnectionstatechange = null;
  try {
    conn.pc.close();
  } catch {}
  conn.state = 'closed';
}

function attachLocal(c, conn) {
  if (conn.audio) conn.audio.sender.replaceTrack(c.micTrack || null).catch(() => {});
  if (conn.video) conn.video.sender.replaceTrack(c.shareTrack || c.camTrack || null).catch(() => {});
}

async function startConn(c, otherId) {
  const conn = makeConn(c, otherId, uid(8));
  // Both lines are opened up front, so turning a camera on later needs no new handshake.
  conn.audio = conn.pc.addTransceiver('audio', { direction: 'sendrecv' });
  conn.video = conn.pc.addTransceiver('video', { direction: 'sendrecv' });
  attachLocal(c, conn);
  try {
    await conn.pc.setLocalDescription(await conn.pc.createOffer());
    send(c, otherId, conn.cid, 'offer', conn.pc.localDescription.toJSON());
  } catch {
    closeConn(conn);
    c.conns.delete(otherId);
  }
}

// A setup message counts only if it comes from someone listed in this room, as themselves.
// Their entry can reach this tab a moment after their first message, so wait briefly for it.
async function trusted(c, s) {
  if (typeof s.from !== 'string' || typeof s.email !== 'string' || !s.from.startsWith(`${s.email}~`) || s.room !== c.roomId) return false;
  for (let i = 0; i < 25; i++) {
    const p = state.peers.find((x) => x.id === s.from);
    if (p) return p.room === c.roomId && p.email === s.email && isAlive(p);
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (state.call !== c) return false;
  }
  return false;
}

async function onSignal(c, s) {
  let data;
  try {
    data = JSON.parse(s.data);
  } catch {
    return;
  }
  if (s.kind === 'offer') {
    closeConn(c.conns.get(s.from));
    const conn = makeConn(c, s.from, s.cid);
    await conn.pc.setRemoteDescription(data);
    for (const t of conn.pc.getTransceivers()) {
      const kind = t.receiver.track && t.receiver.track.kind;
      if (kind === 'audio' && !conn.audio) conn.audio = t;
      else if (kind === 'video' && !conn.video) conn.video = t;
      else continue;
      t.direction = 'sendrecv';
    }
    attachLocal(c, conn);
    await conn.pc.setLocalDescription(await conn.pc.createAnswer());
    send(c, s.from, s.cid, 'answer', conn.pc.localDescription.toJSON());
    for (const ice of c.early.get(s.cid) || []) await conn.pc.addIceCandidate(ice).catch(() => {});
    c.early.delete(s.cid);
    return;
  }
  const conn = c.conns.get(s.from);
  if (s.kind === 'answer') {
    if (!conn || conn.cid !== s.cid || conn.pc.signalingState !== 'have-local-offer') return;
    await conn.pc.setRemoteDescription(data);
    for (const ice of conn.pending) await conn.pc.addIceCandidate(ice).catch(() => {});
    conn.pending = [];
    return;
  }
  if (s.kind === 'ice') {
    if (!conn || conn.cid !== s.cid) {
      // Its offer has not been read yet (or never will be; the list is dropped when the call ends).
      if (!c.early.has(s.cid) && c.early.size < 20) c.early.set(s.cid, []);
      const held = c.early.get(s.cid);
      if (held && held.length < 60) held.push(data);
    } else if (conn.pc.remoteDescription) await conn.pc.addIceCandidate(data).catch(() => {});
    else conn.pending.push(data);
  }
}

/* ------------------------------------------------------------------ who is speaking */

function watchLevel(c, peerId, track) {
  const old = c.meters.get(peerId);
  if (old) old.source.disconnect();
  c.meters.delete(peerId);
  if (!track) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!c.audioContext) c.audioContext = new Ctx();
    if (c.audioContext.state === 'suspended') c.audioContext.resume().catch(() => {});
    const source = c.audioContext.createMediaStreamSource(new MediaStream([track]));
    const analyser = c.audioContext.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    c.meters.set(peerId, { source, analyser, buf: new Float32Array(analyser.fftSize), quietSince: 0 });
  } catch {
    // No level meter on this browser; the call itself is unaffected.
  }
}

function measure() {
  const c = state.call;
  if (!c) return;
  let changed = false;
  const t = now();
  for (const [id, m] of c.meters) {
    m.analyser.getFloatTimeDomainData(m.buf);
    let sum = 0;
    for (let i = 0; i < m.buf.length; i++) sum += m.buf[i] * m.buf[i];
    const loud = Math.sqrt(sum / m.buf.length) > 0.02 && (id !== c.peerId || c.mic);
    if (loud) m.quietSince = 0;
    else if (!m.quietSince) m.quietSince = t;
    const speaking = loud || (m.quietSince && t - m.quietSince < 500 && c.speaking.has(id));
    if (speaking !== c.speaking.has(id)) {
      if (speaking) c.speaking.add(id);
      else c.speaking.delete(id);
      changed = true;
    }
  }
  if (changed) emit();
}

/* ------------------------------------------------------------------ what the screen draws */

// One entry per person in my room, me first: what to show and play for each.
export function tiles() {
  const c = state.call;
  if (!c) return [];
  return peersIn(c.roomId)
    .map((p) => {
      const mine = p.id === c.peerId;
      const conn = c.conns.get(p.id);
      return {
        id: p.id,
        email: p.email,
        name: memberName(p.email),
        mine,
        mic: mine ? c.mic : Boolean(p.mic),
        cam: mine ? c.cam : Boolean(p.cam),
        share: mine ? c.share : Boolean(p.share),
        speaking: c.speaking.has(p.id),
        // Video to draw (muted): my own preview, or what the other person is sending.
        video: mine ? c.preview : conn && (p.cam || p.share) ? conn.stream : null,
        // Sound to play; never my own.
        audio: mine || !conn ? null : conn.stream,
        state: mine ? 'connected' : conn ? conn.state : 'connecting',
      };
    })
    .sort((a, b) => Number(b.mine) - Number(a.mine));
}
export const speakerDevice = () => (state.call ? state.call.devices.speaker : savedDevices().speaker) || '';
export const chosenDevices = () => (state.call ? state.call.devices : savedDevices());

/* ------------------------------------------------------------------ transcript */

// The first person in the room, and the CTO, CEO and admins, may turn the transcriber on and off.
export function canTranscribe() {
  const c = state.call;
  if (!c) return false;
  const first = peersIn(c.roomId)[0];
  return canManage() || Boolean(first && first.id === c.peerId);
}
export const transcriptOf = (roomId) => (roomById(roomId) || {}).transcript || null;

export function startTranscript() {
  const c = state.call;
  if (!c || !canTranscribe() || transcriptOf(c.roomId)) return;
  store.set('meetings', c.roomId, { transcript: { id: uid(), by: myEmail(), startedAt: now() } }, true).catch(() => {});
}

// Switches the listener off. What was said stays in the meeting's notes, and a summary is written
// from it. Resolves with the notes' id, or null when nothing was written down.
export async function stopTranscript() {
  const c = state.call;
  if (!c || !canTranscribe() || !transcriptOf(c.roomId)) return null;
  const session = c.inNote ? c.session : null;
  await store.set('meetings', c.roomId, { transcript: null }, true);
  if (!session) return null;
  // Everyone's last few words are still being written down.
  setTimeout(async () => {
    const lines = await store.list(`meetingNotes/${session}/lines`).catch(() => []);
    if (!lines.length) return;
    markTranscribed(session).catch(() => {});
    summarizeNote(session).catch(() => {});
  }, 5000);
  return state.lines.length ? session : null;
}

// The id of the notes for the meeting I am in, once I am on its record.
export const currentNoteId = () => (state.call && state.call.inNote ? state.call.session : null);

let stopLinesWatch = null;
let watchedSession = null;
let watchedTranscript = null;
function stopLines() {
  if (stopLinesWatch) stopLinesWatch();
  stopLinesWatch = null;
  watchedSession = null;
}

// Shows what has been written down in the meeting I am in, as it arrives.
function followLines() {
  const c = state.call;
  const id = c && c.inNote ? c.session : null;
  if (id === watchedSession) return;
  stopLines();
  state.lines = [];
  if (!id) return;
  watchedSession = id;
  stopLinesWatch = watchLines(id, (lines) => {
    state.lines = lines;
    emit();
  });
}

// Follows the room's listener switch: while it is on, everyone in the room writes down their own
// microphone, so each line is known to be theirs.
function onRoomChange() {
  const c = state.call;
  const running = c ? transcriptOf(c.roomId) : null;
  const id = running ? running.id : null;
  if (id === watchedTranscript) return;
  if (c) stopTranscriber(c);
  watchedTranscript = id;
  if (id && c) startTranscriber(c, id);
}

function startTranscriber(c, tid) {
  if (!c.micTrack) {
    c.transcribing = { status: 'no-mic', progress: 0 };
    return;
  }
  c.transcribing = { status: 'loading', progress: 0 };
  c.transcriber = createTranscriber({
    track: c.micTrack,
    onText: (text, at) => {
      if (c.inNote) addLine(c.session, text, at).catch(() => {});
    },
    onStatus: (status, progress = 0) => {
      c.transcribing = { status, progress };
      emit();
    },
  });
  c.transcriber.tid = tid;
}
function stopTranscriber(c) {
  if (c.transcriber) c.transcriber.stop();
  c.transcriber = null;
  c.transcribing = { status: 'off', progress: 0 };
}
function restartTranscriber(c) {
  const tid = c.transcriber && c.transcriber.tid;
  stopTranscriber(c);
  if (tid) startTranscriber(c, tid);
}
