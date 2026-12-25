// Meetings: the list of rooms, the notes of past meetings, and the stage for the room you are in.
// The call itself lives in call.js and carries on when this screen is closed; the shell plays the
// sound, so nothing here may make any (every <video> is muted).

import { html, useState, useEffect, useLayoutEffect, useRef } from '../lib.js';
import {
  MAIN_ROOM,
  useCall,
  callState,
  rooms,
  roomById,
  peersIn,
  createRoom,
  renameRoom,
  deleteRoom,
  joinRoom,
  leaveRoom,
  toggleMic,
  toggleCam,
  toggleShare,
  canShareScreen,
  tiles,
  listDevices,
  chosenDevices,
  setDevice,
  transcriptOf,
  canTranscribe,
  startTranscript,
  stopTranscript,
  currentNoteId,
} from '../call.js';
import {
  useNotes,
  notes,
  noteById,
  noteTitle,
  canSeeAllNotes,
  renameNote,
  canDeleteNote,
  deleteNote,
  watchLines,
  blocksOf,
  canSummarize,
  summarizeNote,
  summaryStatus,
} from '../notes.js';
import { useDb, canManage, memberName, myEmail } from '../data.js';
import { nav, useRoute } from '../router.js';
import { Page, Button, IconButton, Avatar, AvatarStack, Icon, Spinner, Empty, InlineEdit, Select, openMenu, openPopover, promptDialog, confirmDialog, showOverlay, toast } from '../ui.js';
import { cx, firstName, formatDate, formatDue, formatTime, toDateStr, copyText } from '../util.js';

export function MeetingsPage() {
  const { call } = useCall();
  const [, section, id] = useRoute().parts;
  useDb('members', 'me'); // names, photos and what my role allows
  if (section === 'notes' && id) return html`<${NoteView} key=${id} id=${id} />`;
  return call ? html`<${Stage} key=${call.roomId} call=${call} />` : html`<${RoomList} />`;
}

/* ---------------------------------------------------------------- Rooms */

function RoomList() {
  const manager = canManage();
  const list = rooms();
  return html`<${Page} narrow title="Meetings" actions=${manager && html`<${Button} icon="plus" onClick=${newRoom}>New room<//>`}>
    <div>
      <p class="meet-intro">Rooms are always open. Join one to talk, turn on your camera or share your screen.</p>
      <ul class="card meet-rooms">
        ${list.map((room) => html`<${RoomRow} key=${room.id} room=${room} only=${list.length === 1} manager=${manager} />`)}
      </ul>
      <${NoteList} />
    </div>
  <//>`;
}

function RoomRow({ room, only, manager }) {
  const emails = [...new Set(peersIn(room.id).map((p) => p.email))];
  return html`<li class="meet-room">
    <div class="meet-room-text">
      <div class="meet-room-line">
        <span class="meet-room-name truncate" title=${room.name}>${room.name}</span>
        ${room.transcript && emails.length > 0 && html`<${ListenerMark} />`}
      </div>
      <div class="meet-room-people">
        ${emails.length > 0
          ? html`<${AvatarStack} emails=${emails} /><span class="truncate">${emails.map((e) => firstName(memberName(e))).join(', ')}</span>`
          : 'Nobody here'}
      </div>
    </div>
    ${manager && html`<${IconButton} icon="ellipsis" label=${`Manage ${room.name}`} aria-haspopup="menu" onClick=${(e) => manageRoom(e.currentTarget, room)} />`}
    <${Button} variant=${only || emails.length > 0 ? 'primary' : 'secondary'} aria-label=${`Join ${room.name}`} onClick=${() => joinRoom(room.id)}>Join<//>
  </li>`;
}

const ListenerMark = () => html`<span class="meet-recording"><span class="meet-recording-dot" />Listener on</span>`;

async function newRoom() {
  const name = await promptDialog({ title: 'New room', label: 'Name', confirmLabel: 'Create' });
  if (name) createRoom(name);
}

function manageRoom(anchor, room) {
  const busy = peersIn(room.id).length > 0;
  openMenu(
    anchor,
    [
      {
        label: 'Rename',
        icon: 'pencil',
        onSelect: async () => {
          const name = await promptDialog({ title: 'Rename room', label: 'Name', value: room.name });
          if (name && name !== room.name) renameRoom(room.id, name).catch(() => {});
        },
      },
      room.id !== MAIN_ROOM && { label: 'Delete', icon: 'trash-2', danger: !busy, disabled: busy, hint: busy ? 'In use' : '', onSelect: () => removeRoom(room) },
    ],
    { align: 'end' },
  );
}

async function removeRoom(room) {
  const ok = await confirmDialog({ title: `Delete ${room.name}`, text: 'The room is removed for everyone. The notes of its meetings are kept.' });
  if (!ok) return;
  if (peersIn(room.id).length) return toast('Someone just joined, so the room was not deleted');
  deleteRoom(room.id).catch(() => {});
}

/* ---------------------------------------------------------------- Meeting notes */

const noteHref = (id) => `#/meetings/notes/${encodeURIComponent(id)}`;
const dayOf = (ts) => toDateStr(new Date(ts));

function lengthOf(note) {
  if (!note.startedAt || !note.endedAt) return '';
  const minutes = Math.round((note.endedAt - note.startedAt) / 60000);
  if (minutes < 1) return 'Under a minute';
  const hours = Math.floor(minutes / 60);
  return [hours && `${hours} h`, minutes % 60 && `${minutes % 60} min`].filter(Boolean).join(' ');
}

// A call with one person in it and nothing written is usually gone again when they leave.
const worthListing = (note) => !note.live || (note.attendees || []).length > 1 || note.summary || note.id === currentNoteId();

function NoteList() {
  const { ready } = useNotes();
  const list = notes().filter(worthListing);
  return html`<section class="meet-notes" aria-labelledby="meet-notes-title">
    <h2 id="meet-notes-title" class="section-title">Meeting notes</h2>
    <p class="meet-notes-caption">${canSeeAllNotes() ? 'You can see the notes of every meeting. Others only see the calls they were in.' : 'Only people who were in a call can see its notes.'}</p>
    ${list.length > 0
      ? html`<ul class="card meet-notes-list">
          ${list.map((note) => html`<${NoteRow} key=${note.id} note=${note} />`)}
        </ul>`
      : ready && html`<p class="card meet-notes-empty">Calls you are in are logged here. Turn on the listener in a call to get a transcript and a summary.</p>`}
  </section>`;
}

function NoteRow({ note }) {
  const length = lengthOf(note);
  return html`<li>
    <a class="meet-note" href=${noteHref(note.id)}>
      <span class="meet-note-text">
        <span class="meet-note-title truncate">${noteTitle(note)}</span>
        <span class="meet-note-meta">
          <span>${formatDue(dayOf(note.startedAt)).label}, ${formatTime(note.startedAt)}</span>
          ${length && html`<span>${length}</span>`}
          ${note.live ? html`<span class="meet-note-live"><span class="meet-note-dot" />In progress</span>` : note.summary && html`<span>Summary</span>`}
        </span>
      </span>
      <${AvatarStack} emails=${note.attendees || []} />
    </a>
  </li>`;
}

const SUMMARY_LISTS = [
  { key: 'points', title: 'Main points' },
  { key: 'takeaways', title: 'Takeaways' },
  { key: 'actions', title: 'Next steps' },
];

function NoteView({ id }) {
  const { ready } = useNotes();
  const note = noteById(id);
  const found = Boolean(note);
  const [lines, setLines] = useState(null); // null until they have arrived
  const [deleting, setDeleting] = useState(false);
  const [open, setOpen] = useState(null); // whether the transcript is open, once the person has chosen
  const [cleared, setCleared] = useState(0); // redraws the title when it is emptied, back to the default one
  useEffect(() => (found ? watchLines(id, setLines) : undefined), [id, found]);

  const back = html`<a class="note-back" href="#/meetings"><${Icon} name="arrow-left" /><span>Meetings</span></a>`;
  if (!note || deleting) {
    return html`<${Page} title=${back}>
      ${ready && !deleting ? html`<${Empty} title="These notes are not available" text="They can only be seen by people who were in the call, or they were deleted." />` : html`<div class="note-wait"><${Spinner} /></div>`}
    <//>`;
  }

  const { summary } = note;
  const said = lines || [];
  const start = formatTime(note.startedAt);
  const end = note.endedAt ? formatTime(note.endedAt) : '';
  const length = lengthOf(note);

  const rename = (title) => {
    renameNote(id, title).catch(() => {});
    if (!title) setCleared((n) => n + 1);
  };
  const remove = async () => {
    const ok = await confirmDialog({ title: 'Delete these notes', text: 'The summary and the transcript are deleted for everyone who was in the call. This cannot be undone.' });
    if (!ok) return;
    setDeleting(true);
    try {
      await deleteNote(id);
      nav('/meetings', { replace: true });
    } catch {
      setDeleting(false);
      toast('The notes could not be deleted');
    }
  };
  const copy = async () => toast((await copyText(asPlainText(note, said))) ? 'Notes copied' : 'The browser did not allow copying');
  const busy = ['loading', 'writing'].includes(summaryStatus(id).status);
  const items = [
    summary && said.length > 0 && { label: 'Summarize again', icon: 'repeat', disabled: busy, onSelect: () => summarizeNote(id) },
    (summary || said.length > 0) && { label: 'Copy notes', icon: 'copy', onSelect: copy },
    canDeleteNote(note) && { label: 'Delete notes', icon: 'trash-2', danger: !note.live, disabled: note.live, hint: note.live ? 'In progress' : '', onSelect: remove },
  ].filter(Boolean);

  return html`<${Page} title=${back} actions=${items.length > 0 && html`<${IconButton} icon="ellipsis" label="More" aria-haspopup="menu" onClick=${(e) => openMenu(e.currentTarget, items, { align: 'end' })} />`}>
    <article class="note">
      <${InlineEdit} key=${cleared} class="note-title" value=${noteTitle(note)} onCommit=${rename} label="Title" maxLength=${120} />
      <p class="note-meta">
        <span>${formatDate(dayOf(note.startedAt), { weekday: true })}</span>
        <span>${end && end !== start ? `${start} to ${end}` : start}</span>
        ${length && html`<span>${length}</span>`}
        ${note.live && html`<span class="meet-note-live"><span class="meet-note-dot" />In progress</span>`}
        <span>${(note.attendees || []).map(memberName).join(', ')}</span>
      </p>
      ${summary && html`<${Summary} summary=${summary} />`}
      ${said.length > 0 && html`<${SummaryProgress} id=${id} summary=${summary} />`}
      ${lines && html`<${NoteTranscript} note=${note} lines=${lines} open=${open === null ? !summary : open} onToggle=${setOpen} />`}
    </article>
  <//>`;
}

function Summary({ summary }) {
  const where = !summary.by || summary.by === myEmail() ? 'this computer' : `${firstName(memberName(summary.by))}’s computer`;
  return html`<div class="note-summary">
    ${summary.overview && html`<section><h2 class="note-heading">Summary</h2><p>${summary.overview}</p></section>`}
    ${SUMMARY_LISTS.map(
      ({ key, title }) =>
        summary[key] &&
        summary[key].length > 0 &&
        html`<section key=${key}>
          <h2 class="note-heading">${title}</h2>
          <ul>${summary[key].map((item, i) => html`<li key=${i}>${item}</li>`)}</ul>
        </section>`,
    )}
    <p class="note-foot">Written on ${where} by an open-source model. It may contain mistakes.</p>
  </div>`;
}

// The button that asks for a summary, or how the one being written is getting on.
function SummaryProgress({ id, summary }) {
  const { status, progress, step, steps } = summaryStatus(id);
  const line = (text, working) => html`<div class="note-status" role="status">${working && html`<${Spinner} />`}<span>${text}</span></div>`;
  if (status === 'loading') return line(`Getting the summarizer ready${progress > 0 ? `, ${Math.round(progress * 100)}%` : ''}. It is downloaded once, on first use`, true);
  if (status === 'writing') return line(`Writing the summary${steps > 1 ? `, step ${step} of ${steps}` : ''}`, true);
  if (status === 'short') return line('Not enough was said to summarize');
  if (status === 'unsupported' || (!summary && !canSummarize())) return line('This computer cannot run the summarizer. Open these notes in a recent Chrome, Edge or Safari on a newer computer.');
  if (status === 'failed') {
    return html`<div class="note-status" role="status">
      <span>The summary could not be written</span>
      <${Button} size="sm" onClick=${() => summarizeNote(id)}>Try again<//>
    </div>`;
  }
  return summary ? null : html`<div class="note-status"><${Button} onClick=${() => summarizeNote(id)}>Summarize<//></div>`;
}

function NoteTranscript({ note, lines, open, onToggle }) {
  if (!lines.length) return html`<p class="note-nothing">${note.live ? 'Nothing has been written down yet.' : 'The listener was not on, so nothing was written down.'}</p>`;
  return html`<section class="note-transcript">
    <h2>
      <button type="button" class="note-toggle" aria-expanded=${open ? 'true' : 'false'} onClick=${() => onToggle(!open)}>
        <${Icon} name="chevron-right" /><span>Transcript</span>
      </button>
    </h2>
    ${open &&
    blocksOf(lines).map(
      (b, i) => html`<div class="note-block" key=${i}>
        <p class="note-speaker"><span>${memberName(b.email)}</span><time>${formatTime(b.at)}</time></p>
        <p>${b.text}</p>
      </div>`,
    )}
  </section>`;
}

function asPlainText(note, lines) {
  const { summary } = note;
  const parts = [`${noteTitle(note)}\n${formatDate(dayOf(note.startedAt), { weekday: true })}, ${formatTime(note.startedAt)}\n${(note.attendees || []).map(memberName).join(', ')}`];
  if (summary) {
    if (summary.overview) parts.push(`Summary\n${summary.overview}`);
    for (const { key, title } of SUMMARY_LISTS) if (summary[key] && summary[key].length) parts.push(`${title}\n${summary[key].map((x) => `- ${x}`).join('\n')}`);
  }
  if (lines.length) parts.push(`Transcript\n${blocksOf(lines).map((b) => `${memberName(b.email)}, ${formatTime(b.at)}\n${b.text}`).join('\n\n')}`);
  return parts.join('\n\n');
}

/* ---------------------------------------------------------------- Stage */

const typing = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

function Stage({ call }) {
  const room = roomById(call.roomId);
  const transcript = transcriptOf(call.roomId);
  const [saving, setSaving] = useState(false);

  useEffect(announcePeople, []);

  useEffect(() => {
    const onKey = (e) => {
      if (e.repeat || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
      if (document.querySelector('.overlay-host > *')) return; // a menu or dialog has the keyboard
      const key = e.key.toLowerCase();
      if (key === 'm') toggleMic();
      else if (key === 'v') toggleCam();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const switchTranscript = async () => {
    if (!transcript) {
      const ok = await confirmDialog({
        title: 'Turn on the listener',
        text: 'Everyone in the call sees that it is on. What is said is saved in this meeting’s notes, and a summary is added when it stops. Only the people in this call and the CTO and CEO can see them. Speech is written down on each person’s own computer, which downloads the listener the first time (about 130 MB).',
        confirmLabel: 'Turn on',
        danger: false,
      });
      if (ok) startTranscript();
      return;
    }
    setSaving(true);
    try {
      const id = await stopTranscript();
      if (id) notesToast(id);
      else toast('Nothing was said, so nothing was written down');
    } catch {
      toast('The listener could not be turned off');
    }
    setSaving(false);
  };

  const status = saving ? 'Turning off the listener' : call.notice;
  return html`<${Page} flush title=${room ? room.name : 'Meeting'} meta=${transcript && html`<${ListenerMark} />`} class="meet-page">
    <div class=${cx('meet', transcript && 'has-transcript')}>
      <${Tiles} />
      ${transcript && html`<${Transcript} key=${transcript.id} call=${call} />`}
      <footer class="meet-foot">
        <p class="meet-status" role="status">${status || ''}</p>
        <${Controls} call=${call} transcript=${transcript} saving=${saving} onTranscribe=${switchTranscript} />
      </footer>
    </div>
  <//>`;
}

function notesToast(id) {
  toast(canSummarize() ? 'Notes for this meeting are being written' : 'What was said is in this meeting’s notes', { action: { label: 'Open', onClick: () => nav(noteHref(id)) } });
}

function leave() {
  const { call, lines } = callState();
  const id = currentNoteId();
  // The last one out switches the listener off, which is when the notes are written.
  if (call && id && lines.length && transcriptOf(call.roomId) && peersIn(call.roomId).length < 2) notesToast(id);
  leaveRoom();
}

// Says who comes and goes, so nobody is in a call unnoticed. It has to keep working when the call
// carries on behind another screen, so it lives in the overlay layer (drawing nothing) and goes
// when the call ends.
let announcing = false;
function announcePeople() {
  if (announcing) return;
  announcing = true;
  showOverlay((close) => html`<${PeopleWatch} close=${close} />`);
}

function PeopleWatch({ close }) {
  const { call } = useCall();
  const known = useRef(null); // { call: my peer id, people: Map of peer id -> email }
  useEffect(() => () => (announcing = false), []);
  useEffect(() => {
    if (!call) return close();
    const people = new Map(peersIn(call.roomId).filter((p) => p.id !== call.peerId).map((p) => [p.id, p.email]));
    const before = known.current;
    known.current = { call: call.peerId, people };
    if (!before || before.call !== call.peerId) return; // who was here when I came in
    const name = (email) => (email === myEmail() ? 'Your account on another tab' : firstName(memberName(email)));
    for (const [id, email] of people) if (!before.people.has(id)) toast(`${name(email)} joined`);
    for (const [id, email] of before.people) if (!people.has(id)) toast(`${name(email)} left`);
  });
  return null;
}

/* ---------------------------------------------------------------- Tiles */

const GAP = 12;
const RATIO = 16 / 9;
const SMALL = 160; // width of the other tiles while someone's screen has the stage
const LEAST = 240; // below this a tile stops being useful, so the stage scrolls instead

// A wide 16:9 tile that lets everyone fit the space, and the width of the block they form.
function arrange(count, width, height, featured) {
  if (featured) {
    const strip = count > 1 ? SMALL / RATIO + GAP : 0;
    const big = Math.floor(Math.max(Math.min(width, (height - strip) * RATIO), Math.min(width, LEAST)));
    return { tile: Math.min(SMALL, Math.floor((big - GAP) / 2)), big, block: big };
  }
  const widths = Array.from({ length: count }, (_, i) => {
    const c = i + 1;
    const rows = Math.ceil(count / c);
    return Math.min((width - GAP * i) / c, ((height - GAP * (rows - 1)) / rows) * RATIO);
  });
  // People side by side read better than stacked, so more columns win when the size is close.
  const widest = Math.max(...widths);
  let cols = count;
  while (cols > 1 && widths[cols - 1] < widest * 0.84) cols--;
  let best = widths[cols - 1];
  if (best < LEAST) {
    best = Math.min(width, LEAST);
    cols = Math.max(1, Math.floor((width + GAP) / (best + GAP)));
  }
  best = Math.floor(best);
  return { tile: best, big: best, block: best * cols + GAP * (cols - 1) };
}

function Tiles() {
  useCall();
  const box = useRef(null);
  const [size, setSize] = useState(null);
  useLayoutEffect(() => {
    const el = box.current;
    const measure = () => {
      const s = getComputedStyle(el);
      const width = el.offsetWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
      const height = el.offsetHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom);
      setSize((old) => (old && old.width === width && old.height === height ? old : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const list = tiles();
  // Someone else's shared screen needs room to be read, so it takes the stage.
  const shown = list.find((t) => t.share && !t.mine && t.video);
  const fit = size && list.length ? arrange(list.length, size.width, size.height, Boolean(shown)) : null;
  return html`<div class="meet-stage" ref=${box}>
    ${!list.length && html`<div class="meet-joining"><${Spinner} /><span>Joining. Allow the microphone if the browser asks</span></div>`}
    ${fit &&
    html`<ul class="meet-tiles" style=${`width:${fit.block}px;gap:${GAP}px`}>
      ${list.map((t) => html`<${Tile} key=${t.id} t=${t} width=${t === shown ? fit.big : fit.tile} first=${t === shown} />`)}
    </ul>`}
  </div>`;
}

function Tile({ t, width, first }) {
  const connected = t.state === 'connected';
  const avatar = Math.round(Math.max(32, Math.min(96, width * 0.18)));
  const label = `${t.name}${t.mine ? ' (you)' : ''}`;
  return html`<li class=${cx('meet-tile', t.speaking && 'is-speaking', first && 'is-first', width < 200 && 'is-small')} style=${`width:${width}px`}>
    ${connected && t.video
      ? html`<${Video} stream=${t.video} class=${cx(t.share ? 'is-screen' : t.mine && 'is-mirrored')} />`
      : html`<div class=${cx('meet-tile-person', !connected && 'is-waiting')}>
          <${Avatar} email=${t.email} size=${avatar} />
          ${!connected && html`<span class="meet-tile-state">${t.state === 'disconnected' || t.state === 'failed' ? 'Reconnecting' : 'Connecting'}</span>`}
        </div>`}
    <span class="meet-tile-name" title=${label}>
      ${!t.mic && html`<${Icon} name="mic-off" size=${14} /><span class="sr-only">Muted</span>`}
      ${t.share && html`<${Icon} name="monitor-up" size=${14} /><span class="sr-only">Sharing a screen</span>`}
      <span class="truncate">${label}</span>
    </span>
  </li>`;
}

function Video({ stream, class: cls }) {
  const el = useRef(null);
  useEffect(() => {
    const video = el.current;
    video.muted = true; // the attribute alone is not enough when an element is made by script
    if (video.srcObject !== stream) video.srcObject = stream;
    const play = () => video.play().catch(() => {});
    play();
    stream.addEventListener('addtrack', play);
    return () => stream.removeEventListener('addtrack', play);
  }, [stream]);
  return html`<video ref=${el} class=${cls} muted autoplay playsinline />`;
}

/* ---------------------------------------------------------------- Controls */

function Control({ icon, label, off, on, class: cls, ...rest }) {
  return html`<button type="button" class=${cx('meet-control', off && 'is-off', on && 'is-on', cls)} aria-label=${label} title=${label} ...${rest}><${Icon} name=${icon} size=${18} /></button>`;
}

function Controls({ call, transcript, saving, onTranscribe }) {
  return html`<div class="meet-controls" role="toolbar" aria-label="Meeting controls">
    <${Control} icon=${call.mic ? 'mic' : 'mic-off'} label=${call.mic ? 'Mute (M)' : 'Unmute (M)'} off=${!call.mic} onClick=${toggleMic} />
    <${Control} icon=${call.cam ? 'video' : 'video-off'} label=${call.cam ? 'Turn camera off (V)' : 'Turn camera on (V)'} off=${!call.cam} onClick=${toggleCam} />
    ${canShareScreen() && html`<${Control} icon="monitor-up" label=${call.share ? 'Stop sharing' : 'Share screen'} on=${call.share} onClick=${toggleShare} />`}
    ${canTranscribe() && html`<${Control} icon="captions" label=${transcript ? 'Turn off the listener' : 'Turn on the listener'} on=${Boolean(transcript)} disabled=${saving} onClick=${onTranscribe} />`}
    <${SettingsControl} />
    <${Button} variant="danger" icon="phone-off" class="meet-leave" aria-label="Leave" title="Leave" onClick=${leave}>Leave<//>
  </div>`;
}

function SettingsControl() {
  const button = useRef(null);
  const closeRef = useRef(null);
  const [open, setOpen] = useState(false);
  useEffect(() => () => closeRef.current && closeRef.current(), []); // leaving the call closes it too
  const toggle = () => {
    if (closeRef.current) return closeRef.current();
    // The device menus open above the popover, in their own layer. Counting them as part of the
    // anchor keeps the popover open while one is chosen.
    const anchor = {
      getBoundingClientRect: () => button.current.getBoundingClientRect(),
      contains: (el) => Boolean((button.current && button.current.contains(el)) || (el.closest && el.closest('.menu'))),
    };
    const onGone = () => {
      closeRef.current = null;
      setOpen(false);
    };
    closeRef.current = openPopover(anchor, () => html`<${DeviceSettings} onGone=${onGone} />`, { side: 'top', align: 'center', offset: 8 });
    setOpen(true);
  };
  return html`<button type="button" ref=${button} class=${cx('meet-control', open && 'is-open')} aria-label="Settings" title="Settings" aria-haspopup="dialog" aria-expanded=${open ? 'true' : 'false'} onClick=${toggle}>
    <${Icon} name="settings" size=${18} />
  </button>`;
}

const DEVICE_ROWS = [
  { kind: 'mic', list: 'mics', label: 'Microphone' },
  { kind: 'cam', list: 'cams', label: 'Camera' },
  { kind: 'speaker', list: 'speakers', label: 'Speaker' },
].filter((r) => r.kind !== 'speaker' || 'setSinkId' in HTMLMediaElement.prototype);

function DeviceSettings({ onGone }) {
  useCall();
  const [devices, setDevices] = useState({ mics: [], cams: [], speakers: [] });
  const root = useRef(null);
  useEffect(() => {
    root.current.focus({ preventScroll: true });
    const load = () => listDevices().then(setDevices, () => {});
    load();
    const media = navigator.mediaDevices;
    if (media && media.addEventListener) media.addEventListener('devicechange', load);
    return () => {
      if (media && media.removeEventListener) media.removeEventListener('devicechange', load);
      onGone();
    };
  }, []);
  const chosen = chosenDevices();
  return html`<div ref=${root} class="menu meet-settings" role="dialog" aria-label="Meeting settings" tabindex="-1">
    ${DEVICE_ROWS.map(({ kind, list, label }) => {
      // Chrome also lists the system's choice as a device of its own; that is what '' stands for here.
      const options = [{ value: '', label: 'System default' }, ...devices[list].filter((d) => d.id !== 'default' && d.id !== 'communications').map((d) => ({ value: d.id, label: d.label }))];
      return html`<div class="field" key=${kind}>
        <span class="field-label">${label}</span>
        <${Select} label=${label} value=${options.some((o) => o.value === chosen[kind]) ? chosen[kind] : ''} options=${options} onChange=${(id) => setDevice(kind, id)} />
      </div>`;
    })}
  </div>`;
}

/* ---------------------------------------------------------------- Transcript */

function myStatus(call) {
  const { status, progress } = call.transcribing;
  if (status === 'error') return 'The listener could not start on this device. Others are still being written down';
  if (status === 'no-mic' || !call.mic) return 'Your microphone is off, so your words are not written down';
  if (status === 'loading') return `Getting the listener ready, ${Math.round((progress || 0) * 100)}%`;
  return '';
}

function Transcript({ call }) {
  const { lines } = useCall();
  const scroller = useRef(null);
  const atBottom = useRef(true);
  useLayoutEffect(() => {
    if (atBottom.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [lines]);
  const onScroll = () => {
    const el = scroller.current;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };
  const status = myStatus(call);
  return html`<aside class="meet-transcript" aria-label="Transcript">
    <h2 class="section-title meet-transcript-title">Transcript</h2>
    ${status && html`<p class="meet-transcript-status">${status}</p>`}
    <div class="meet-lines" ref=${scroller} onScroll=${onScroll} role="log" tabindex="0" aria-label="What has been said">
      ${lines.length
        ? lines.map(
            (l, i) => html`<div key=${l.id} class="meet-line">
              ${(!i || lines[i - 1].email !== l.email) && html`<span class="meet-line-name">${firstName(memberName(l.email))}</span>`}
              <p>${l.text}</p>
            </div>`,
          )
        : html`<p class="meet-lines-empty">Words appear here a few seconds after they are said</p>`}
    </div>
  </aside>`;
}
