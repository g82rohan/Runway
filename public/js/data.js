// App state and every write the UI can make. Views read `db` through useDb() and call the
// functions below; they never talk to store.js directly. Keeping writes here keeps the
// activity feed, notifications and timestamps consistent across the app.

import { store, MODE } from './store.js';
import { useEffect, useReducer, useRef } from './lib.js';
import { uid, now, htmlToText, nameFromEmail, firstName, formatDate, todayStr, addDays, parseDate, toDateStr } from './util.js';

/* ---------------------------------------------------------------- Constants */

export const STATUSES = [
  { id: 'todo', label: 'To do', icon: 'circle-dashed' },
  { id: 'doing', label: 'In progress', icon: 'circle-dot' },
  { id: 'review', label: 'In review', icon: 'eye' },
  { id: 'done', label: 'Done', icon: 'circle-check' },
];
export const STATUS_BY_ID = Object.fromEntries(STATUSES.map((s) => [s.id, s]));

export const PRIORITIES = [
  { id: 'urgent', label: 'Urgent', icon: 'circle-alert', rank: 0 },
  { id: 'high', label: 'High', icon: 'signal-high', rank: 1 },
  { id: 'medium', label: 'Medium', icon: 'signal-medium', rank: 2 },
  { id: 'low', label: 'Low', icon: 'signal-low', rank: 3 },
  { id: 'none', label: 'No priority', icon: 'minus', rank: 4 },
];
export const PRIORITY_BY_ID = Object.fromEntries(PRIORITIES.map((p) => [p.id, p]));

// Project colors are CSS variables (--c-blue ...) so they adapt to the theme. Use colorVar(id).
export const PROJECT_COLORS = ['blue', 'teal', 'green', 'amber', 'coral', 'rose', 'violet', 'slate'];
export const colorVar = (id) => `var(--c-${PROJECT_COLORS.includes(id) ? id : 'slate'})`;

export const REACTIONS = ['👍', '✅', '🎉', '❤️', '😂', '👀'];

// How a task can repeat. Completing a repeating task creates the next one (see updateTask).
export const REPEATS = [
  { id: '', label: 'Does not repeat' },
  { id: 'daily', label: 'Every day' },
  { id: 'weekdays', label: 'Every weekday' },
  { id: 'weekly', label: 'Every week' },
  { id: 'biweekly', label: 'Every 2 weeks' },
  { id: 'monthly', label: 'Every month' },
  { id: 'yearly', label: 'Every year' },
];
export const REPEAT_BY_ID = Object.fromEntries(REPEATS.map((r) => [r.id, r]));

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // per attachment

const ONLINE_WINDOW = 420000; // a member is "online" if their last heartbeat is newer than this
const HEARTBEAT = 180000;

/* ---------------------------------------------------------------- State */

export const db = {
  status: 'idle', // 'idle' | 'loading' | 'ready'
  demo: MODE === 'local',
  user: null, // { email, name, photo, uid } from sign-in
  me: null, // my member document
  workspace: null, // { name, createdAt }
  userState: { reads: {}, inboxReadAt: 0 },
  members: [],
  projects: [],
  tasks: [],
  docs: [],
  channels: [], // public channels and my DMs
  events: [],
  activity: [], // newest first
  maps: { members: new Map(), projects: new Map(), tasks: new Map(), docs: new Map(), channels: new Map(), events: new Map() },
};

let version = 0;
const subscribers = new Set(); // { keys: Set|null, fn }
let pendingKeys = new Set();
let flushQueued = false;

function emit(...keys) {
  for (const k of keys) pendingKeys.add(k);
  if (flushQueued) return;
  flushQueued = true;
  queueMicrotask(() => {
    flushQueued = false;
    const keysNow = pendingKeys;
    pendingKeys = new Set();
    version++;
    for (const sub of Array.from(subscribers)) {
      if (!sub.keys) sub.fn();
      else for (const k of keysNow) if (sub.keys.has(k)) { sub.fn(); break; }
    }
  });
}

// Re-render the calling component when any of the named slices change.
// Slices: 'status' 'me' 'workspace' 'userState' 'members' 'projects' 'tasks' 'docs' 'channels' 'events' 'activity'
// With no arguments the component re-renders on every change; prefer naming what you read.
export function useDb(...keys) {
  const [, force] = useReducer((x) => (x + 1) | 0, 0);
  const seen = useRef(version);
  seen.current = version;
  const keyStr = keys.join(',');
  useEffect(() => {
    const sub = { keys: keys.length ? new Set(keys) : null, fn: force };
    subscribers.add(sub);
    if (seen.current !== version) force(); // something changed between render and subscribe
    return () => subscribers.delete(sub);
  }, [keyStr]);
  return db;
}

// For code outside components (notifications): call fn when any of the named slices change.
export function subscribe(keys, fn) {
  const sub = { keys: keys && keys.length ? new Set(keys) : null, fn };
  subscribers.add(sub);
  return () => subscribers.delete(sub);
}

function setCollection(key, rows, sort) {
  if (sort) rows.sort(sort);
  db[key] = rows;
  if (db.maps[key]) db.maps[key] = new Map(rows.map((r) => [r.id, r]));
  emit(key);
}

const byName = (a, b) => String(a.name || a.email || '').localeCompare(String(b.name || b.email || ''));
const byOrder = (a, b) => (a.order ?? a.createdAt ?? 0) - (b.order ?? b.createdAt ?? 0);
const byEventTime = (a, b) => `${a.date} ${a.time || ''}`.localeCompare(`${b.date} ${b.time || ''}`);

/* ---------------------------------------------------------------- Session */

let unsubs = [];
let heartbeatTimer = null;

// Decide what a signed-in Google account may do: 'member' | 'unclaimed' | 'denied'.
// A member record already in the local cache lets a returning member in without waiting for the
// network. That is safe: if access was revoked, the first live read is refused and the app drops
// to the "not on the list" screen (see onStoreError in app.js).
export const hasCachedAccess = async (user) => Boolean(await store.getCached('members', user.email));

export async function resolveAccess(user) {
  const mine = await store.get('members', user.email);
  if (mine) return 'member';
  const workspace = await store.get('meta', 'workspace');
  return workspace ? 'denied' : 'unclaimed';
}

// First sign-in on a fresh project: the caller becomes the owner. Security rules allow this
// exactly once, while meta/workspace does not exist yet.
export async function claimWorkspace(user, workspaceName) {
  const t = now();
  await store.batch([
    { op: 'set', path: 'meta', id: 'workspace', data: { name: workspaceName || 'Workspace', createdAt: t } },
    {
      op: 'set',
      path: 'members',
      id: user.email,
      data: { email: user.email, name: user.name || nameFromEmail(user.email), photo: user.photo || '', uid: user.uid, role: 'owner', title: '', invitedBy: user.email, invitedAt: t, joinedAt: t, lastActiveAt: t, where: '' },
    },
  ]);
  // A place to talk and a place to track work, so the first screen is not empty.
  const channelId = uid();
  const projectId = uid();
  await store.batch([
    { op: 'set', path: 'channels', id: channelId, data: { type: 'channel', name: 'general', description: 'Company-wide updates and day-to-day talk', members: [], archived: false, createdBy: user.email, createdAt: t, lastMessageAt: 0, lastMessageBy: '', lastMessageText: '' } },
    { op: 'set', path: 'projects', id: projectId, data: { name: 'Company', color: 'blue', description: '', archived: false, createdBy: user.email, createdAt: t, order: t } },
  ]);
}

export function startSession(user) {
  stopSession();
  db.user = user;
  db.status = 'loading';
  emit('status');
  const me = user.email;

  const waiting = new Set(['members', 'projects', 'tasks', 'docs', 'channels', 'dms', 'events', 'activity', 'userState', 'workspace']);
  const got = (key) => {
    if (db.user !== user) return; // the session ended (signed out or removed) while this was in flight
    waiting.delete(key);
    if (!waiting.size && db.status !== 'ready') {
      db.status = 'ready';
      emit('status');
      syncProfile(user);
      startPresence();
    }
  };
  const failed = (key) => () => got(key);

  let publicChannels = [];
  let dms = [];
  const mergeChannels = () => {
    const rows = [...publicChannels, ...dms.filter((d) => !publicChannels.some((c) => c.id === d.id))];
    setCollection('channels', rows);
  };

  // Presence lives in its own collection so a heartbeat never touches a member record: security
  // rules read those on almost every request, and each change to one re-checks open listeners.
  let rawMembers = [];
  let presence = new Map();
  const publishMembers = () => {
    const rows = rawMembers.map((m) => {
      const p = presence.get(m.id);
      return p ? { ...m, lastActiveAt: Math.max(p.lastActiveAt || 0, m.lastActiveAt || 0), where: p.where || '' } : m;
    });
    setCollection('members', rows, byName);
    db.me = db.maps.members.get(me) || db.me;
    emit('me');
  };

  unsubs = [
    store.watch('members', {}, (rows) => {
      rawMembers = rows;
      publishMembers();
      got('members');
    }, failed('members')),
    store.watch('presence', {}, (rows) => {
      presence = new Map(rows.map((r) => [r.id, r]));
      if (rawMembers.length) publishMembers();
    }, () => {}),
    store.watch('projects', {}, (rows) => (setCollection('projects', rows, byOrder), got('projects')), failed('projects')),
    store.watch('tasks', {}, (rows) => (setCollection('tasks', rows, byOrder), got('tasks')), failed('tasks')),
    store.watch('docs', {}, (rows) => (setCollection('docs', rows, byOrder), got('docs')), failed('docs')),
    store.watch('channels', { where: [['type', '==', 'channel']] }, (rows) => {
      publicChannels = rows.sort(byName);
      mergeChannels();
      got('channels');
    }, failed('channels')),
    store.watch('channels', { where: [['members', 'array-contains', me]] }, (rows) => {
      dms = rows;
      mergeChannels();
      got('dms');
    }, failed('dms')),
    store.watch('events', {}, (rows) => (setCollection('events', rows, byEventTime), got('events')), failed('events')),
    store.watch('activity', { orderBy: ['createdAt', 'desc'], limit: 150 }, (rows) => (setCollection('activity', rows), got('activity')), failed('activity')),
    store.watchDoc('userState', me, (doc) => {
      db.userState = { reads: {}, inboxReadAt: 0, ...(doc || {}) };
      emit('userState');
      got('userState');
    }, failed('userState')),
    store.watchDoc('meta', 'workspace', (doc) => {
      db.workspace = doc || { name: 'Workspace' };
      emit('workspace');
      got('workspace');
    }, failed('workspace')),
  ];
}

export function stopSession() {
  for (const u of unsubs) u();
  unsubs = [];
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  document.removeEventListener('visibilitychange', onVisibility);
  lastBeat = 0;
  lastWhere = '';
  creating.clear();
  Object.assign(db, { status: 'idle', user: null, me: null, workspace: null, userState: { reads: {}, inboxReadAt: 0 }, members: [], projects: [], tasks: [], docs: [], channels: [], events: [], activity: [] });
  for (const key of Object.keys(db.maps)) db.maps[key] = new Map();
  emit('status', 'me');
}

// Keep my member document in step with my Google profile, and mark an invite as accepted.
function syncProfile(user) {
  const m = db.me;
  if (!m) return;
  const patch = {};
  if (!m.joinedAt) patch.joinedAt = now();
  if (user.uid && m.uid !== user.uid) patch.uid = user.uid;
  if (user.photo && m.photo !== user.photo) patch.photo = user.photo;
  // An invite only knows the address, so the name was guessed from it. Take the real one on first sign-in.
  if (user.name && (!m.name || !m.joinedAt) && m.name !== user.name) patch.name = user.name;
  if (Object.keys(patch).length) {
    store.update('members', m.id, patch).catch(() => {});
    if (patch.joinedAt && m.invitedBy && m.invitedBy !== m.email) {
      log({ verb: 'joined', kind: 'member', refId: m.email, title: patch.name || m.name || m.email, to: [m.invitedBy] });
    }
  }
}

/* ---------------------------------------------------------------- Presence */

let lastBeat = 0;
let lastWhere = '';

function beat(where = lastWhere) {
  if (!db.me || document.visibilityState !== 'visible') return;
  const t = now();
  if (where === lastWhere && t - lastBeat < HEARTBEAT - 5000) return;
  lastBeat = t;
  lastWhere = where;
  store.set('presence', db.me.id, { lastActiveAt: t, where }, true).catch(() => {});
}
function onVisibility() {
  if (document.visibilityState === 'visible') beat();
}
function startPresence() {
  beat(lastWhere);
  clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => beat(), HEARTBEAT);
  document.addEventListener('visibilitychange', onVisibility);
}

// Tell teammates what I am looking at, e.g. 'doc:abc' or 'chat:xyz'. Shown as "also here" hints.
// Only docs show who else is there, so only moves in or out of a doc are written straight away.
// Other moves ride along with the next heartbeat.
export function setPresence(where) {
  if (where === lastWhere) return;
  if (where.startsWith('doc:') || lastWhere.startsWith('doc:')) beat(where);
  else lastWhere = where;
}

export function isOnline(memberOrEmail) {
  const m = typeof memberOrEmail === 'string' ? db.maps.members.get(memberOrEmail) : memberOrEmail;
  return Boolean(m && m.lastActiveAt && now() - m.lastActiveAt < ONLINE_WINDOW);
}

// Other members currently at the same place (see setPresence).
export function othersAt(where) {
  return db.members.filter((m) => m.id !== db.me?.id && m.where === where && isOnline(m));
}

/* ---------------------------------------------------------------- Lookups */

export const myEmail = () => db.me?.id || db.user?.email || '';
// Roles. 'owner' is the one person who set the workspace up; it is shown as CTO and cannot be
// handed out, changed or removed. Admin and CEO have the same permissions as each other.
export const ROLES = [
  { id: 'member', label: 'Member' },
  { id: 'admin', label: 'Admin' },
  { id: 'ceo', label: 'CEO' },
  { id: 'owner', label: 'CTO' },
];
export const ASSIGNABLE_ROLES = ROLES.filter((r) => r.id !== 'owner');
export const roleLabel = (role) => (ROLES.find((r) => r.id === role) || ROLES[0]).label;
const MANAGERS = ['owner', 'ceo', 'admin'];
export const isManagerRole = (role) => MANAGERS.includes(role);
export const isOwner = () => db.me?.role === 'owner';
// May add and remove people, change roles and rename the workspace.
export const canManage = () => isManagerRole(db.me?.role);
// Tasks: CTO, CEO and admins manage everyone's. A member manages their own: the ones assigned to
// them, and the ones they added that nobody is assigned to. Everyone can read and comment on all.
const ownTask = (t) => t.assignee === myEmail() || (!t.assignee && t.createdBy === myEmail());
export const canEditTask = (task) => canManage() || !task || ownTask(task);
// Things the app declined to do, said once in a toast by the shell.
const noticeListeners = new Set();
export const onNotice = (fn) => (noticeListeners.add(fn), () => noticeListeners.delete(fn));
const notice = (text) => noticeListeners.forEach((fn) => fn(text));
const NOT_YOUR_TASK = 'Only the assignee or an admin can change this task';
const NOT_YOURS_TO_ASSIGN = 'Only admins can give tasks to other people';
// The CTO's access is fixed, and nobody changes their own.
// (A second CTO left over from before these roles existed can be changed by a CTO.)
export const canManageMember = (m) => canManage() && m.id !== myEmail() && (m.role !== 'owner' || isOwner());

// Always returns something renderable, even for someone who has since been removed.
export function member(email) {
  return db.maps.members.get(email) || { id: email, email, name: nameFromEmail(email) || 'Former member', photo: '', role: 'member', removed: true };
}
export const memberName = (email) => (email ? member(email).name || nameFromEmail(email) : '');

export const dmOther = (channel) => (channel.members || []).find((e) => e !== myEmail()) || myEmail();
export function channelTitle(channel) {
  if (!channel) return '';
  return channel.type === 'dm' ? memberName(dmOther(channel)) : channel.name;
}

export function isUnread(channel) {
  if (!channel || !channel.lastMessageAt || channel.lastMessageBy === myEmail()) return false;
  return channel.lastMessageAt > (db.userState.reads?.[channel.id] || 0);
}

export const publicChannels = () => db.channels.filter((c) => c.type === 'channel' && !c.archived);
export const dmChannels = () => db.channels.filter((c) => c.type === 'dm');
export const activeProjects = () => db.projects.filter((p) => !p.archived);

// The id of a direct message is its two addresses in order. Security rules require exactly this
// shape, so nobody can set up a conversation under an id that belongs to two other people, and two
// different people can never share an id.
export function dmIdFor(email) {
  return `dm_${[myEmail(), email].sort().join('__')}`;
}

// Notifications addressed to me, newest first.
export function inboxItems() {
  const me = myEmail();
  return db.activity.filter((a) => a.actor !== me && Array.isArray(a.to) && a.to.includes(me));
}
export function inboxUnreadCount() {
  const since = db.userState.inboxReadAt || 0;
  return inboxItems().filter((a) => a.createdAt > since).length;
}

export function myOpenTasks() {
  const me = myEmail();
  return db.tasks.filter((t) => t.assignee === me && t.status !== 'done');
}

export const taskHref = (id) => {
  const t = db.maps.tasks.get(id);
  return t ? `#/projects/${t.projectId}?task=${id}` : null;
};
export const docHref = (id) => `#/docs/${id}`;
const liveDocHref = (id) => (db.maps.docs.has(id) ? docHref(id) : null);
const liveEventHref = (id) => (db.maps.events.has(id) ? eventHref(id) : null);
export const channelHref = (id) => `#/chat/${encodeURIComponent(id)}`;
export const eventHref = (id) => `#/calendar?event=${id}`;

/* ---------------------------------------------------------------- Mentions */

// '@sam' style handles. First name when unique, otherwise first name plus last initial, otherwise the email's local part.
export function mentionHandles() {
  const out = new Map(); // handle -> email
  const taken = new Map();
  for (const m of db.members) {
    const base = firstName(m.name || nameFromEmail(m.email)).toLowerCase().replace(/[^a-z0-9]/g, '');
    taken.set(base, (taken.get(base) || 0) + 1);
  }
  for (const m of db.members) {
    const full = (m.name || nameFromEmail(m.email)).trim().split(/\s+/);
    const base = (full[0] || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    let handle = base;
    if (!base || taken.get(base) > 1) {
      const withInitial = base + (full.length > 1 ? full[full.length - 1][0].toLowerCase() : '');
      handle = withInitial && !out.has(withInitial) && withInitial !== base ? withInitial : m.email.split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '');
    }
    if (handle && !out.has(handle)) out.set(handle, m.id);
  }
  return out;
}

export function handleFor(email) {
  for (const [handle, e] of mentionHandles()) if (e === email) return handle;
  return '';
}

// Emails mentioned in a piece of text. '@everyone' addresses all members.
export function extractMentions(text) {
  const handles = mentionHandles();
  const found = new Set();
  for (const m of String(text || '').matchAll(/(^|[\s(])@([a-z0-9._-]+)/gi)) {
    const h = m[2].toLowerCase().replace(/[.,;:!?]+$/, '');
    if (h === 'everyone') db.members.forEach((mem) => found.add(mem.id));
    else if (handles.has(h)) found.add(handles.get(h));
  }
  return Array.from(found);
}

/* ---------------------------------------------------------------- Activity */

const uniq = (list) => Array.from(new Set(list.filter(Boolean)));

// Record something for the activity feed. `to` lists who should see it in their inbox.
function log({ verb, kind, refId, title = '', snippet = '', to = [], subject = '', channelId = '' }) {
  const me = myEmail();
  const entry = { actor: me, verb, kind, refId, title: String(title).slice(0, 200), snippet: String(snippet).slice(0, 240), to: uniq(to).filter((e) => e !== me), subject, channelId, createdAt: now() };
  return store.set('activity', uid(), entry).catch(() => {});
}

// "you", "Sam" or "Sam and Priya" for the people an entry was addressed to.
function mentioned(a) {
  const to = Array.isArray(a.to) ? a.to : [];
  if (to.includes(myEmail())) return 'you';
  const names = to.map((e) => firstName(memberName(e))).filter(Boolean);
  if (!names.length) return 'someone';
  if (names.length > 2) return 'the team';
  return names.join(' and ');
}

// Human text and destination for an activity entry. `text` reads after the actor's name.
export function describeActivity(a) {
  const me = myEmail();
  const title = a.title ? `“${a.title}”` : '';
  switch (`${a.kind}:${a.verb}`) {
    case 'task:created':
      return { text: `created ${title}`, href: taskHref(a.refId), icon: 'square-check' };
    case 'task:completed':
      return { text: `completed ${title}`, href: taskHref(a.refId), icon: 'circle-check' };
    case 'task:assigned': {
      const text = a.subject === a.actor ? `picked up ${title}` : a.subject === me ? `assigned you ${title}` : `assigned ${title} to ${firstName(memberName(a.subject))}`;
      return { text, href: taskHref(a.refId), icon: 'user' };
    }
    case 'task:commented':
      return { text: `commented on ${title}`, href: taskHref(a.refId), icon: 'message-square' };
    case 'task:mentioned':
      return { text: `mentioned ${mentioned(a)} on ${title}`, href: taskHref(a.refId), icon: 'at-sign' };
    case 'message:mentioned': {
      const ch = db.maps.channels.get(a.channelId);
      const where = ch ? (ch.type === 'dm' ? 'a direct message' : `#${ch.name}`) : 'chat';
      return { text: `mentioned ${mentioned(a)} in ${where}`, href: ch ? channelHref(a.channelId) : null, icon: 'at-sign' };
    }
    case 'doc:created': {
      const current = db.maps.docs.get(a.refId)?.title;
      return { text: `created the doc ${current ? `“${current}”` : title}`, href: liveDocHref(a.refId), icon: 'file-text' };
    }
    case 'event:scheduled':
      return { text: `scheduled ${title}${a.snippet ? ` for ${a.snippet}` : ''}`, href: liveEventHref(a.refId), icon: 'calendar' };
    case 'project:created':
      return { text: `started the project ${title}`, href: db.maps.projects.has(a.refId) ? `#/projects/${a.refId}` : null, icon: 'folder' };
    case 'channel:created':
      return { text: `created #${a.title}`, href: db.maps.channels.has(a.refId) ? channelHref(a.refId) : null, icon: 'hash' };
    case 'member:invited':
      return { text: `added ${a.title} to the workspace`, href: '#/people', icon: 'user-plus' };
    case 'member:joined':
      return { text: 'joined the workspace', href: '#/people', icon: 'user-plus' };
    default:
      return { text: `${a.verb} ${title}`.trim(), href: null, icon: 'info' };
  }
}

export function markInboxRead() {
  return store.set('userState', myEmail(), { inboxReadAt: now() }, true).catch(() => {});
}

/* ---------------------------------------------------------------- Workspace and members */

export const updateWorkspace = (patch) => store.update('meta', 'workspace', patch);

export function inviteMember(email, role = 'member') {
  const id = String(email).trim().toLowerCase();
  if (db.maps.members.has(id)) return Promise.resolve(false);
  const t = now();
  const name = nameFromEmail(id);
  const p = store.set('members', id, { email: id, name, photo: '', uid: '', role, title: '', invitedBy: myEmail(), invitedAt: t, joinedAt: null, lastActiveAt: 0, where: '' });
  log({ verb: 'invited', kind: 'member', refId: id, title: name });
  return p.then(() => true);
}

export const removeMember = (email) => store.remove('members', email);
export const updateMember = (email, patch) => store.update('members', email, patch);
export const updateProfile = (patch) => store.update('members', myEmail(), patch);

/* ---------------------------------------------------------------- Projects */

export function createProject({ name, color = 'blue', description = '' }) {
  const id = uid();
  const t = now();
  store.set('projects', id, { name: name.trim(), color, description, archived: false, createdBy: myEmail(), createdAt: t, order: t });
  log({ verb: 'created', kind: 'project', refId: id, title: name.trim() });
  return id;
}
export const updateProject = (id, patch) => store.update('projects', id, patch);

/* ---------------------------------------------------------------- Tasks */

// Returns the new id immediately; the task appears in db.tasks on the next tick.
export function createTask(fields) {
  const id = uid();
  const t = now();
  const task = {
    title: '',
    description: '',
    projectId: activeProjects()[0]?.id || '',
    status: 'todo',
    priority: 'none',
    assignee: null,
    due: null,
    labels: [],
    checklist: [],
    order: t,
    commentCount: 0,
    ...fields,
    createdBy: myEmail(),
    createdAt: t,
    updatedAt: t,
    completedAt: fields.status === 'done' ? t : null,
  };
  task.title = String(task.title).trim();
  if (!canManage() && task.assignee && task.assignee !== myEmail()) {
    task.assignee = myEmail();
    notice(`${NOT_YOURS_TO_ASSIGN}. This one is yours`);
  }
  store.set('tasks', id, task);
  log({ verb: 'created', kind: 'task', refId: id, title: task.title });
  if (task.assignee && task.assignee !== myEmail()) log({ verb: 'assigned', kind: 'task', refId: id, title: task.title, to: [task.assignee], subject: task.assignee });
  return id;
}

export function updateTask(id, patch) {
  const task = db.maps.tasks.get(id);
  if (!task) return Promise.resolve();
  if (!canEditTask(task)) return notice(NOT_YOUR_TASK), Promise.resolve();
  if (!canManage() && !ownTask({ ...task, ...patch })) return notice(NOT_YOURS_TO_ASSIGN), Promise.resolve();
  const next = { ...patch, updatedAt: now() };
  const title = patch.title ?? task.title;
  if ('status' in patch && patch.status !== task.status) {
    next.completedAt = patch.status === 'done' ? now() : null;
    if (patch.status === 'done') log({ verb: 'completed', kind: 'task', refId: id, title, to: [task.createdBy, task.assignee] });
  }
  if ('assignee' in patch && patch.assignee && patch.assignee !== task.assignee) {
    log({ verb: 'assigned', kind: 'task', refId: id, title, to: [patch.assignee], subject: patch.assignee });
  }
  // Completing a repeating task queues up the next one. `repeatNextId` remembers that it has been
  // done, so reopening and completing the same task again does not create a second copy.
  const merged = { ...task, ...patch };
  if (patch.status === 'done' && task.status !== 'done' && merged.repeat && !task.repeatNextId) {
    // Remember the day of the month the schedule started on, so Jan 31 -> Feb 28 -> Mar 31.
    const anchor = merged.repeatDay || (merged.due ? parseDate(merged.due).getDate() : 0);
    const due = nextDue(merged.due, merged.repeat, anchor);
    const nextId = spawnNext({ ...merged, repeatDay: anchor || null }, due);
    next.repeatNextId = nextId;
    for (const fn of repeatListeners) fn({ task: { ...merged, previousStatus: task.status }, nextId, due });
  }
  // Reopening it (Undo) takes the next occurrence back out, as long as nobody has touched it yet.
  if (task.status === 'done' && patch.status && patch.status !== 'done' && task.repeatNextId) {
    const spawned = db.maps.tasks.get(task.repeatNextId);
    const untouched = spawned && spawned.status === 'todo' && spawned.updatedAt === spawned.createdAt && !spawned.commentCount && !spawned.attachments?.length;
    if (untouched) store.remove('tasks', spawned.id).catch(() => {});
    if (untouched || !spawned) next.repeatNextId = null;
  }
  return store.update('tasks', id, next);
}

/* ---------- Repeating tasks ---------- */

const repeatListeners = new Set();
// Called with { task, nextId, due } when completing a task created its next occurrence.
export function onTaskRepeated(fn) {
  repeatListeners.add(fn);
  return () => repeatListeners.delete(fn);
}

function stepDate(dateStr, repeat, anchorDay) {
  if (repeat === 'daily') return addDays(dateStr, 1);
  if (repeat === 'weekly') return addDays(dateStr, 7);
  if (repeat === 'biweekly') return addDays(dateStr, 14);
  if (repeat === 'weekdays') {
    let d = addDays(dateStr, 1);
    while ([0, 6].includes(parseDate(d).getDay())) d = addDays(d, 1);
    return d;
  }
  // Month and year steps keep the day of the month, clamped to the month's length (Jan 31 -> Feb 28).
  const from = parseDate(dateStr);
  const months = repeat === 'yearly' ? 12 : 1;
  const target = new Date(from.getFullYear(), from.getMonth() + months, 1);
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(anchorDay || from.getDate(), last));
  return toDateStr(target);
}

// The next due date after `due` on this schedule, never in the past (a task finished late skips
// the occurrences it missed). A task with no due date starts counting from today.
export function nextDue(due, repeat, anchorDay) {
  const today = todayStr();
  let d = stepDate(due || today, repeat, anchorDay);
  for (let i = 0; d < today && i < 1000; i++) d = stepDate(d, repeat, anchorDay);
  return d;
}

function spawnNext(task, due) {
  const id = uid();
  const t = now();
  store.set('tasks', id, {
    title: task.title,
    description: task.description || '',
    projectId: task.projectId,
    status: 'todo',
    priority: task.priority || 'none',
    assignee: task.assignee || null,
    due,
    labels: task.labels || [],
    checklist: (task.checklist || []).map((item) => ({ ...item, done: false })),
    repeat: task.repeat,
    repeatDay: task.repeatDay || null,
    order: t,
    commentCount: 0,
    createdBy: task.createdBy || myEmail(),
    createdAt: t,
    updatedAt: t,
    completedAt: null,
  });
  return id;
}

/* ---------- Quick add ---------- */

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
// A date word that follows one of these is part of the sentence, not a due date:
// "Prep for monday", "Move launch to friday", "Plan the next week".
const LEAVE_ALONE = new Set(['for', 'before', 'after', 'until', 'till', 'since', 'from', 'about', 'of', 'the', 'a', 'an', 'last', 'every', 'each', 'to', 'in', 'at', 'with', 'and', 'or', 'than', 'through', 'thru', 'this', 'next', 'not', 'no']);
const PRIORITY_WORDS = { urgent: 'urgent', high: 'high', medium: 'medium', med: 'medium', low: 'low', p0: 'urgent', p1: 'high', p2: 'medium', p3: 'low' };

function parseWhen(words) {
  const today = todayStr();
  const s = words.join(' ').toLowerCase();
  if (s === 'today') return today;
  if (s === 'tomorrow' || s === 'tmrw') return addDays(today, 1);
  if (s === 'next week') return addDays(today, 7);
  // "friday", "this friday" (the coming one) and "next friday" (the one in the following week)
  const dayMatch = s.match(/^(?:(this|next) )?([a-z]+)$/);
  const name = dayMatch ? dayMatch[2] : '';
  const day = WEEKDAYS.findIndex((w) => name === w || (name.length >= 3 && name.length <= 4 && w.startsWith(name)));
  if (day >= 0) {
    const ahead = (day - parseDate(today).getDay() + 7) % 7 || 7; // the coming one, never today
    return addDays(today, ahead + (dayMatch[1] === 'next' ? 7 : 0));
  }
  if (dayMatch && dayMatch[1]) return null;
  let month = -1;
  let dayOfMonth = 0;
  let m = s.match(/^([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?$/);
  if (m) {
    month = MONTH_NAMES.findIndex((n) => n.startsWith(m[1]));
    dayOfMonth = Number(m[2]);
  } else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})$/))) {
    month = Number(m[1]) - 1;
    dayOfMonth = Number(m[2]);
  }
  if (month < 0 || month > 11 || dayOfMonth < 1 || dayOfMonth > 31) return null;
  const year = parseDate(today).getFullYear();
  let date = new Date(year, month, dayOfMonth);
  if (date.getMonth() !== month) return null; // Feb 31
  if (toDateStr(date) < today) date = new Date(year + 1, month, dayOfMonth);
  return toDateStr(date);
}

// Reads the shorthand people type at the end of a quick task: "Send deck friday @sam !high".
//   !urgent !high !medium !low (or !p0..!p3)   priority
//   @handle                                     assignee
//   today, tomorrow, fri, friday, next week, dec 30, 12/30   due date
// Only tokens at the very end are read, and a date is left alone when the word before it is a
// preposition other than by/on/due ("Prep for Monday" stays as written). Returns the cleaned
// title plus whichever of { due, assignee, priority } were found.
export function parseQuickTask(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  const out = {};
  const handles = mentionHandles();
  for (let guard = 0; guard < 6 && words.length > 1; guard++) {
    const last = words[words.length - 1];
    const pr = last.match(/^!([a-z0-9]+)$/i);
    if (pr && PRIORITY_WORDS[pr[1].toLowerCase()] && !out.priority) {
      out.priority = PRIORITY_WORDS[pr[1].toLowerCase()];
      words.pop();
      continue;
    }
    const at = last.match(/^@([a-z0-9._-]+)$/i);
    if (at && handles.has(at[1].toLowerCase()) && !out.assignee) {
      out.assignee = handles.get(at[1].toLowerCase());
      words.pop();
      continue;
    }
    if (!out.due) {
      let found = false;
      for (const n of [2, 1]) {
        if (words.length <= n) continue;
        const when = parseWhen(words.slice(-n));
        if (!when) continue;
        const before = (words[words.length - n - 1] || '').toLowerCase();
        if (LEAVE_ALONE.has(before)) break;
        words.splice(-n, n);
        if (['by', 'on', 'due'].includes(before) && words.length > 1) words.pop();
        out.due = when;
        found = true;
        break;
      }
      if (found) continue;
    }
    break;
  }
  return { title: words.join(' '), ...out };
}

/* ---------- Attachments ---------- */

// A stored file is described by { id, name, size, type, chunks, thumb, by, at }. The bytes live
// under `${scope}/blobs` where scope is 'tasks/<id>' or 'channels/<id>', so they inherit that
// task's or conversation's access rules.
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const isImageFile = (meta) => IMAGE_TYPES.includes(meta?.type);

// A small preview kept with the file's description, so lists never have to fetch the file itself.
async function makeThumb(file) {
  if (!IMAGE_TYPES.includes(file.type)) return '';
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 320 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/jpeg', 0.7);
    return url.length < 60000 ? url : canvas.toDataURL('image/jpeg', 0.4);
  } catch {
    return '';
  }
}

// Stores a file's bytes and resolves with its description. Rejects with err.code 'file-too-large'
// or 'offline' for the two cases worth explaining to the person.
export async function uploadFile(scope, file, onProgress) {
  if (file.size > MAX_FILE_BYTES) throw Object.assign(new Error('file-too-large'), { code: 'file-too-large' });
  if (!navigator.onLine && MODE === 'firebase') throw Object.assign(new Error('offline'), { code: 'offline' });
  // A conversation created a moment ago must reach the server before files can be stored under it.
  const [kind, parentId] = scope.split('/');
  if (kind === 'channels' && creating.has(parentId)) await creating.get(parentId);
  const id = uid();
  const [chunks, thumb] = await Promise.all([store.putBlob(`${scope}/blobs`, id, file, onProgress), makeThumb(file)]);
  return { id, name: String(file.name || 'file').slice(0, 200), size: file.size, type: file.type || 'application/octet-stream', chunks, thumb, by: myEmail(), at: now() };
}

export const fetchFile = (scope, meta) => store.getBlob(`${scope}/blobs`, meta.id, meta.chunks, meta.type);
const dropFile = (scope, meta) => store.removeBlob(`${scope}/blobs`, meta.id, meta.chunks).catch(() => {});

export async function attachToTask(taskId, file, onProgress) {
  if (!canEditTask(db.maps.tasks.get(taskId))) return notice(NOT_YOUR_TASK), null;
  const meta = await uploadFile(`tasks/${taskId}`, file, onProgress);
  await store.update('tasks', taskId, { attachments: store.arrayUnion(meta), updatedAt: now() });
  return meta;
}

export function removeTaskAttachment(taskId, meta) {
  if (!canEditTask(db.maps.tasks.get(taskId))) return notice(NOT_YOUR_TASK), Promise.resolve();
  dropFile(`tasks/${taskId}`, meta);
  return store.update('tasks', taskId, { attachments: store.arrayRemove(meta), updatedAt: now() });
}

// A message's files are uploaded before it is sent. If the message is abandoned, drop them.
export const discardUpload = (scope, meta) => dropFile(scope, meta);

export const toggleTaskDone = (task) => updateTask(task.id, { status: task.status === 'done' ? 'todo' : 'done' });

// Position for a task dropped between two neighbours (either may be missing).
export function orderBetween(before, after) {
  if (before && after) return (before.order + after.order) / 2;
  if (before) return before.order + 1000;
  if (after) return after.order - 1000;
  return now();
}

// Deletes the task and its comments. Resolves with what was removed so the caller can offer undo.
export async function deleteTask(id) {
  const task = db.maps.tasks.get(id);
  if (!task) return null;
  if (!canEditTask(task)) return notice(NOT_YOUR_TASK), null;
  const comments = await store.list(`tasks/${id}/comments`).catch(() => []);
  // Not awaited: the write applies locally at once and syncs when online, so Undo is offered immediately.
  store.batch([{ op: 'remove', path: 'tasks', id }, ...comments.map((c) => ({ op: 'remove', path: `tasks/${id}/comments`, id: c.id }))]).catch(() => {});
  // Attached files are removed a little later, so Undo can still bring the task back whole.
  if (task.attachments?.length) {
    const files = task.attachments;
    pendingPurge.set(id, setTimeout(() => {
      pendingPurge.delete(id);
      for (const meta of files) dropFile(`tasks/${id}`, meta);
    }, 30000));
  }
  return { task, comments };
}
const pendingPurge = new Map(); // taskId -> timer

export function restoreTask({ task, comments = [] }) {
  const { id, ...data } = task;
  clearTimeout(pendingPurge.get(id));
  pendingPurge.delete(id);
  return store.batch([
    { op: 'set', path: 'tasks', id, data },
    // Other people's comments come back under their own names; `restoredBy` records who put them
    // back, which is what the security rules check for comments not written by the caller.
    ...comments.map(({ id: cid, ...c }) => ({ op: 'set', path: `tasks/${id}/comments`, id: cid, data: c.author === myEmail() ? c : { ...c, restoredBy: myEmail() } })),
  ]);
}

export function watchComments(taskId, cb) {
  return store.watch(`tasks/${taskId}/comments`, { orderBy: ['createdAt', 'asc'] }, cb);
}

export function addComment(taskId, text) {
  const task = db.maps.tasks.get(taskId);
  const body = String(text).trim();
  if (!task || !body) return;
  const mentions = extractMentions(body);
  store.batch([
    { op: 'set', path: `tasks/${taskId}/comments`, id: uid(), data: { text: body, author: myEmail(), createdAt: now() } },
    { op: 'update', path: 'tasks', id: taskId, data: { commentCount: store.increment(1), updatedAt: now() } },
  ]);
  const watchers = uniq([task.assignee, task.createdBy]).filter((e) => !mentions.includes(e));
  if (mentions.length) log({ verb: 'mentioned', kind: 'task', refId: taskId, title: task.title, snippet: body, to: mentions });
  log({ verb: 'commented', kind: 'task', refId: taskId, title: task.title, snippet: body, to: watchers });
}

export function deleteComment(taskId, commentId) {
  const task = db.maps.tasks.get(taskId);
  return store.batch([
    { op: 'remove', path: `tasks/${taskId}/comments`, id: commentId },
    ...(task ? [{ op: 'update', path: 'tasks', id: taskId, data: { commentCount: store.increment(-1) } }] : []),
  ]);
}

/* ---------------------------------------------------------------- Docs */

export function createDoc({ title = '', parentId = null, content = '' } = {}) {
  const id = uid();
  const t = now();
  // `announced` records whether the activity feed has been told about this page. Pages usually start
  // untitled, so the announcement waits until the page first gets a title (see updateDoc).
  store.set('docs', id, { title, content, text: htmlToText(content).slice(0, 20000), parentId, pinned: false, order: t, announced: Boolean(title), createdBy: myEmail(), createdAt: t, updatedBy: myEmail(), updatedAt: t });
  if (title) log({ verb: 'created', kind: 'doc', refId: id, title });
  return id;
}

// Pass `content` (sanitized HTML) and the searchable plain text is derived here.
export function updateDoc(id, patch) {
  const next = { ...patch };
  if ('content' in patch) next.text = htmlToText(patch.content).slice(0, 20000);
  if ('content' in patch || 'title' in patch) {
    next.updatedAt = now();
    next.updatedBy = myEmail();
  }
  const doc = db.maps.docs.get(id);
  if (doc && doc.announced === false && patch.title && doc.createdBy === myEmail()) {
    next.announced = true;
    log({ verb: 'created', kind: 'doc', refId: id, title: patch.title });
  }
  return store.update('docs', id, next);
}

export const docChildren = (parentId) => db.docs.filter((d) => (d.parentId || null) === (parentId || null));

export function docDescendants(id) {
  const out = [];
  const walk = (pid) => {
    for (const d of db.docs) if (d.parentId === pid) { out.push(d); walk(d.id); }
  };
  walk(id);
  return out;
}

// Deletes the page and everything nested under it. Resolves with the removed docs for undo.
export async function deleteDoc(id) {
  const doc = db.maps.docs.get(id);
  if (!doc) return [];
  const all = [doc, ...docDescendants(id)];
  store.batch(all.map((d) => ({ op: 'remove', path: 'docs', id: d.id }))).catch(() => {});
  return all;
}

export function restoreDocs(docs) {
  return store.batch(docs.map(({ id, ...data }) => ({ op: 'set', path: 'docs', id, data })));
}

/* ---------------------------------------------------------------- Chat */

// Conversations whose create has not been confirmed by the server yet: id -> promise.
const creating = new Map();
function trackCreate(id, write) {
  const settled = Promise.resolve(write).catch(() => {}).then(() => creating.delete(id));
  creating.set(id, settled);
}

export function createChannel({ name, description = '' }) {
  const id = uid();
  const clean = name.trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-').replace(/[^a-z0-9-_]/g, '').slice(0, 40);
  trackCreate(id, store.set('channels', id, { type: 'channel', name: clean, description, members: [], archived: false, createdBy: myEmail(), createdAt: now(), lastMessageAt: 0, lastMessageBy: '', lastMessageText: '' }));
  log({ verb: 'created', kind: 'channel', refId: id, title: clean });
  return id;
}

export const updateChannel = (id, patch) => store.update('channels', id, patch);

// Returns the id of the DM with this member, creating it on first use.
export function openDm(email) {
  const id = dmIdFor(email);
  if (email !== myEmail() && !db.maps.channels.has(id)) {
    // Merge only the fixed fields: if the other person created this conversation a moment ago,
    // this must not reset its last-message state.
    trackCreate(id, store.set('channels', id, { type: 'dm', name: '', description: '', members: [myEmail(), email].sort(), archived: false }, true));
  }
  return id;
}

// Live messages for one channel, oldest first. Raise `limit` to page back through history.
// A conversation that was created a moment ago may not have reached the server yet. Its messages
// cannot be read until it has (the rules look the conversation up), so wait for the create, and
// retry a refused listen a few times: a listener that errors is dead and would spin forever.
export function watchMessages(channelId, limit, cb) {
  let stopped = false;
  let unsub = null;
  let timer = null;
  let tries = 0;
  const start = () => {
    if (stopped) return;
    unsub = store.watch(`channels/${channelId}/messages`, { orderBy: ['createdAt', 'asc'], limitToLast: limit }, cb, () => {
      if (stopped) return;
      if (tries < 6) timer = setTimeout(start, 400 * 2 ** tries++);
      else cb([]);
    });
  };
  const pending = creating.get(channelId);
  if (pending) {
    cb([]); // brand new, so there is nothing to show yet
    pending.then(start);
  } else start();
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (unsub) unsub();
  };
}

// `files` are descriptions from uploadFile(`channels/${channelId}`, file), already stored.
export function sendMessage(channelId, text, files = []) {
  const body = String(text).trim();
  const channel = db.maps.channels.get(channelId);
  if ((!body && !files.length) || !channel) return;
  const t = now();
  const id = uid();
  const preview = body || (files.length === 1 ? files[0].name : `${files.length} files`);
  store.batch([
    { op: 'set', path: `channels/${channelId}/messages`, id, data: { text: body, author: myEmail(), createdAt: t, editedAt: null, reactions: {}, ...(files.length ? { files } : {}) } },
    { op: 'update', path: 'channels', id: channelId, data: { lastMessageAt: t, lastMessageBy: myEmail(), lastMessageText: preview.slice(0, 140) } },
  ]);
  // Mentions in public channels go to the mentioned people's inbox. Direct messages never touch the
  // shared activity feed (every member can read it); the unread marker on the conversation covers them.
  if (channel.type !== 'dm') {
    const mentions = extractMentions(body);
    if (mentions.length) log({ verb: 'mentioned', kind: 'message', refId: id, snippet: body, to: mentions, channelId });
  }
  markRead(channelId, true);
  return id;
}

// The conversation keeps a preview of its newest message (shown in the inbox). Keep it honest
// when that message is edited or deleted.
function previewPatch(channelId, message, text) {
  const channel = db.maps.channels.get(channelId);
  if (!channel || !message || message.createdAt !== channel.lastMessageAt) return [];
  return [{ op: 'update', path: 'channels', id: channelId, data: { lastMessageText: text.slice(0, 140) } }];
}

export function editMessage(channelId, message, text) {
  const body = String(text).trim();
  return store.batch([
    { op: 'update', path: `channels/${channelId}/messages`, id: message.id, data: { text: body, editedAt: now() } },
    ...previewPatch(channelId, message, body || (message.files?.length === 1 ? message.files[0].name : message.files?.length ? `${message.files.length} files` : '')),
  ]);
}

export function deleteMessage(channelId, message) {
  for (const meta of message.files || []) dropFile(`channels/${channelId}`, meta);
  return store.batch([
    { op: 'remove', path: `channels/${channelId}/messages`, id: message.id },
    ...previewPatch(channelId, message, 'Message deleted'),
  ]);
}

// One field per emoji, changed with union/remove so two people reacting at once both count.
export function toggleReaction(channelId, message, emoji) {
  const me = myEmail();
  const mine = (message.reactions?.[emoji] || []).includes(me);
  return store.update(`channels/${channelId}/messages`, message.id, { [`reactions.${emoji}`]: mine ? store.arrayRemove(me) : store.arrayUnion(me) });
}

let lastReadWrite = {};
export function markRead(channelId, force = false) {
  const channel = db.maps.channels.get(channelId);
  if (!channel) return;
  const t = now();
  if (!force && !isUnread(channel)) return;
  if (!force && t - (lastReadWrite[channelId] || 0) < 2000) return;
  lastReadWrite[channelId] = t;
  store.set('userState', myEmail(), { reads: { [channelId]: t } }, true).catch(() => {});
}

/* ---------------------------------------------------------------- Events */

export function createEvent(fields) {
  const id = uid();
  const event = { title: '', date: '', time: null, endTime: null, notes: '', attendees: [], ...fields, createdBy: myEmail(), createdAt: now() };
  event.title = String(event.title).trim();
  store.set('events', id, event);
  const when = `${formatDate(event.date, { weekday: true })}`;
  log({ verb: 'scheduled', kind: 'event', refId: id, title: event.title, snippet: when, to: event.attendees });
  return id;
}
export const updateEvent = (id, patch) => store.update('events', id, patch);
export const deleteEvent = (id) => store.remove('events', id);

/* ---------------------------------------------------------------- Helpers */

export async function signOut() {
  stopSession();
  await store.signOut();
}
