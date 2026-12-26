// Google Calendar mirror: copies the Runway calendar (events and task due dates) into a calendar
// named after the team (ORG_NAME then APP_NAME) in each person's own Google Calendar, and keeps it
// in step. Off until GOOGLE_CALENDAR is set in config.js.
//
// One way only: Runway is the source. Changes made in Google Calendar to mirrored entries are
// overwritten; entries the person adds to that calendar themselves are left alone.
// There is no server. Each person's browser updates their own calendar while Runway is open, with
// a Google token that lasts about an hour. When it has run out and something changed, the next
// click in Runway asks Google for a new one (a window that closes by itself).
// Nobody is invited to anything: entries carry no guests, so Google sends no email.

import { APP_NAME, ORG_NAME, GOOGLE_CALENDAR } from './config.js';
import { store, MODE } from './store.js';
import { db, subscribe, myEmail, memberName } from './data.js';
import { confirmDialog, toast } from './ui.js';
import { addDays, parseDate, toDateStr } from './util.js';

const API = 'https://www.googleapis.com/calendar/v3';
export const CALENDAR_NAME = `${ORG_NAME} ${APP_NAME}`;
const RETRY_MS = 30 * 60 * 1000;
const SETTLE_MS = 1500;

const enabled = () => GOOGLE_CALENDAR && MODE === 'firebase';
const state = () => db.userState.gcal || {};
const saveState = (patch) => store.set('userState', myEmail(), { gcal: patch }, true).catch(() => {});
const syncedKey = (calendarId) => `runway.gcal.synced.${calendarId}`;
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && toDateStr(parseDate(s)) === s;
const isClock = (s) => /^\d{2}:\d{2}$/.test(s || '');
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York';

/* ---------------------------------------------------------------- What should be in Google */

// Google only accepts ids made of a-v and 0-9, so a Runway id is spelled out in hex.
const googleId = (kind, id) => `r${kind}${Array.from(String(id), (c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}`;

function eventTimes(event) {
  if (!isClock(event.time)) return { start: { date: event.date }, end: { date: addDays(event.date, 1) } };
  const timeZone = zone();
  const start = { dateTime: `${event.date}T${event.time}:00`, timeZone };
  if (isClock(event.endTime) && event.endTime > event.time) return { start, end: { dateTime: `${event.date}T${event.endTime}:00`, timeZone } };
  // No usable end: one hour, rolling into the next day when it has to.
  const minutes = Number(event.time.slice(0, 2)) * 60 + Number(event.time.slice(3)) + 60;
  const day = minutes >= 1440 ? addDays(event.date, 1) : event.date;
  const clock = `${String(Math.floor((minutes % 1440) / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  return { start, end: { dateTime: `${day}T${clock}:00`, timeZone } };
}

const link = (hash) => `${location.origin}/${hash}`;

function wanted() {
  const items = [];
  for (const event of db.events) {
    if (!isDay(event.date)) continue;
    const people = (event.attendees || []).map((email) => memberName(email) || email);
    const description = [String(event.notes || '').trim(), people.length ? `With: ${people.join(', ')}` : '', `Open in ${APP_NAME}: ${link(`#/calendar?event=${event.id}`)}`].filter(Boolean).join('\n\n');
    items.push({ id: googleId('e', event.id), summary: String(event.title || '').trim() || 'Untitled event', description, transparency: 'opaque', ...eventTimes(event) });
  }
  for (const task of db.tasks) {
    if (!isDay(task.due)) continue;
    const project = db.maps.projects.get(task.projectId);
    if (project?.archived) continue;
    const title = String(task.title || '').trim() || 'Untitled task';
    const who = task.assignee ? memberName(task.assignee) || task.assignee : '';
    const description = [`Task${project ? ` in ${project.name}` : ''}${who ? `, assigned to ${who}` : ''}`, `Open in ${APP_NAME}: ${link(`#/projects/${task.projectId}?task=${task.id}`)}`].join('\n\n');
    items.push({
      id: googleId('t', task.id),
      summary: `${task.status === 'done' ? 'Done' : 'Task'}: ${title}`,
      description,
      transparency: 'transparent', // a due date does not make the day busy
      start: { date: task.due },
      end: { date: addDays(task.due, 1) },
    });
  }
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

function digest(items) {
  const text = JSON.stringify(items);
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return `${items.length}.${text.length}.${h}`;
}

const when = (t) => (t ? t.date || String(t.dateTime || '').slice(0, 19) : '');
const same = (have, want) =>
  have.summary === want.summary &&
  (have.description || '') === want.description &&
  (have.transparency || 'opaque') === want.transparency &&
  when(have.start) === when(want.start) &&
  when(have.end) === when(want.end);

/* ---------------------------------------------------------------- Google Calendar API */

async function call(token, method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const err = new Error(`Google Calendar ${method} ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

const gone = (err) => err && (err.status === 404 || err.status === 410);

// The calendar this app made for the person, made now if there is none (or it was deleted).
async function ensureCalendar(token) {
  const known = state().calendarId;
  if (known) {
    try {
      await call(token, 'GET', `/calendars/${encodeURIComponent(known)}`);
      return known;
    } catch (err) {
      if (!gone(err)) throw err;
    }
  }
  const made = await call(token, 'POST', '/calendars', {
    summary: CALENDAR_NAME,
    description: `Events and task due dates from ${APP_NAME}. Kept up to date by ${APP_NAME}; change things there, not here.`,
    timeZone: zone(),
  });
  db.userState = { ...db.userState, gcal: { ...state(), calendarId: made.id } };
  saveState({ calendarId: made.id, connectedAt: Date.now() });
  return made.id;
}

async function mirrored(token, calendarId) {
  const rows = [];
  let pageToken = '';
  do {
    const query = `maxResults=2500&showDeleted=false&privateExtendedProperty=${encodeURIComponent('runway=1')}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const page = await call(token, 'GET', `/calendars/${encodeURIComponent(calendarId)}/events?${query}`);
    rows.push(...(page.items || []));
    pageToken = page.nextPageToken || '';
  } while (pageToken);
  return rows;
}

let busy = false;
let again = false;

async function push(token) {
  if (busy) {
    again = true;
    return false;
  }
  busy = true;
  try {
    const firstTime = !state().calendarId;
    const calendarId = await ensureCalendar(token);
    const events = `/calendars/${encodeURIComponent(calendarId)}/events`;
    const want = wanted();
    const have = new Map((await mirrored(token, calendarId)).map((row) => [row.id, row]));
    for (const item of want) {
      const { id, ...fields } = item;
      const body = { ...fields, status: 'confirmed', extendedProperties: { private: { runway: '1' } } };
      const row = have.get(id);
      have.delete(id);
      if (row) {
        if (!same(row, item)) await call(token, 'PATCH', `${events}/${id}`, body);
        continue;
      }
      try {
        await call(token, 'POST', events, { id, ...body });
      } catch (err) {
        // The id is taken by an entry that was deleted in Google Calendar: bring it back.
        if (err.status !== 409) throw err;
        await call(token, 'PATCH', `${events}/${id}`, body);
      }
    }
    for (const id of have.keys()) {
      await call(token, 'DELETE', `${events}/${id}`).catch((err) => {
        if (!gone(err)) throw err;
      });
    }
    try {
      localStorage.setItem(syncedKey(calendarId), digest(want));
    } catch {}
    if (firstTime) toast(`“${CALENDAR_NAME}” was added to your Google Calendar`);
    return true;
  } catch (err) {
    console.warn('[gcal] sync did not finish', err);
    // 401: the token ran out. 403: calendar access was not ticked, or the API is not switched on.
    if (err && (err.status === 401 || err.status === 403)) store.dropGoogleToken();
    return false;
  } finally {
    busy = false;
    if (again) {
      again = false;
      schedule();
    }
  }
}

/* ---------------------------------------------------------------- When to sync */

let timer = null;
let offered = false;
let armed = false;
let lastAsk = 0;

function upToDate() {
  const { calendarId } = state();
  if (!calendarId) return false;
  try {
    return localStorage.getItem(syncedKey(calendarId)) === digest(wanted());
  } catch {
    return false;
  }
}

// A new token needs a window, and browsers only allow one from a click. Wait for the next one.
function armClick() {
  if (armed) return;
  armed = true;
  const onClick = () => {
    document.removeEventListener('click', onClick, true);
    armed = false;
    if (state().off || upToDate() || Date.now() - lastAsk < RETRY_MS) return;
    lastAsk = Date.now();
    store.askGoogleToken().then((token) => token && push(token));
  };
  document.addEventListener('click', onClick, true);
}

// People who were already signed in before this existed: ask once, then it looks after itself.
async function offer() {
  if (offered) return;
  offered = true;
  const yes = await confirmDialog({
    title: `Add ${APP_NAME} to your Google Calendar`,
    text: `${APP_NAME} will make a calendar called “${CALENDAR_NAME}” in your Google Calendar and keep its events and task due dates up to date there. Google will ask you to allow it once.`,
    confirmLabel: 'Add calendar',
    cancelLabel: 'Not now',
    danger: false,
  });
  if (!yes) {
    saveState({ off: true });
    toast('You can add it later in Settings');
    return;
  }
  if (!(await connect())) toast('Google Calendar was not connected. Try again in Settings');
}

async function connect() {
  lastAsk = Date.now();
  const token = store.googleToken() || (await store.askGoogleToken());
  return token ? push(token) : false;
}

function run() {
  if (!enabled() || db.status !== 'ready' || state().off) return;
  const token = store.googleToken();
  if (!state().calendarId) {
    // Signing in just now already asked Google, so the calendar is made without another question.
    if (token) push(token);
    else offer();
    return;
  }
  if (upToDate()) return;
  if (token) push(token);
  else armClick();
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(run, SETTLE_MS);
}

export function startCalendarSync() {
  if (!enabled()) return () => {};
  const stop = subscribe(['status', 'events', 'tasks', 'projects', 'members', 'userState'], schedule);
  schedule();
  return () => {
    stop();
    clearTimeout(timer);
  };
}

/* ---------------------------------------------------------------- Settings */

export const calendarSyncSupported = enabled;
export const calendarSyncOn = () => Boolean(state().calendarId) && !state().off;

// Turning it off stops the updates and leaves the calendar in Google as it is.
export async function setCalendarSync(on) {
  if (!on) {
    await saveState({ off: true });
    return false;
  }
  db.userState = { ...db.userState, gcal: { ...state(), off: false } };
  await saveState({ off: false });
  offered = true;
  return connect();
}
