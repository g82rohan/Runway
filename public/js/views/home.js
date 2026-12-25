// Home (the morning overview) and Inbox (notifications addressed to me).
import { html, useState, useEffect, useRef, useMemo } from '../lib.js';
import {
  db, useDb, myEmail, memberName, myOpenTasks, toggleTaskDone, updateTask, PRIORITY_BY_ID, colorVar,
  describeActivity, inboxItems, markInboxRead, markRead, isUnread, channelTitle, dmOther, channelHref, docHref, createDoc,
} from '../data.js';
import { Page, Icon, Avatar, AvatarStack, Button, Check, Tabs, Empty, openMenu, toast } from '../ui.js';
import {
  cx, plural, todayStr, addDays, diffDays, parseDate, toDateStr, formatDate, formatDue, formatClock, formatTime,
  formatDayHeading, timeAgo, groupBy, firstName, DAYS,
} from '../util.js';
import { nav, openTask } from '../router.js';
import { openNewTask, openNewProject, openNewChannel, openEventEditor } from '../actions.js';

const RUNWAY_DAYS = 14;
const FOCUS_LIMIT = 10;
const UNDATED_LIMIT = 3;
const SCOPE_KEY = 'runway.home.scope';

const rank = (t) => PRIORITY_BY_ID[t.priority]?.rank ?? 4;
const isOpen = (t) => t.status !== 'done';
const newDoc = () => nav(docHref(createDoc()));

// Re-render once a minute so relative times stay true and the page rolls over at midnight.
function useMinute() {
  const [, tick] = useState(0);
  useEffect(() => {
    const bump = () => document.visibilityState === 'visible' && tick((n) => n + 1);
    const timer = setInterval(bump, 60000);
    document.addEventListener('visibilitychange', bump);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', bump);
    };
  }, []);
}

/* ---------------------------------------------------------------- Runway strip */

function readScope() {
  try {
    return localStorage.getItem(SCOPE_KEY) === 'all' ? 'all' : 'mine';
  } catch {
    return 'mine';
  }
}

// One entry per day, today first: { date, tasks, events }.
function planDays(today, tasks, events) {
  const days = Array.from({ length: RUNWAY_DAYS }, (_, i) => ({ date: addDays(today, i), tasks: [], events: [] }));
  const byDate = new Map(days.map((d) => [d.date, d]));
  for (const t of tasks) if (t.due) byDate.get(t.due)?.tasks.push(t);
  for (const e of events) byDate.get(e.date)?.events.push(e);
  for (const d of days) d.tasks.sort((a, b) => isOpen(b) - isOpen(a) || rank(a) - rank(b));
  return days;
}

// Show everything up to `max`; past that, keep a place for the "+3".
const cap = (list, max) => (list.length > max ? list.slice(0, max - 1) : list);

// focusin/focusout are written in lower case: this Preact only maps events that exist as DOM properties.
function RunwayDay({ day, index, onPoint }) {
  const d = parseDate(day.date);
  const tasks = cap(day.tasks, 6);
  const events = cap(day.events, 3);
  const parts = [
    formatDate(day.date, { weekday: true, long: true }),
    day.tasks.length ? plural(day.tasks.length, 'task') : '',
    day.events.length ? plural(day.events.length, 'event') : '',
  ];
  const point = (e) => onPoint(index, e.currentTarget, e.target.closest?.('[data-item]')?.dataset.item || null);
  const open = (fn) => () => (onPoint(-1), fn());
  return html`<div class=${cx('home-day', index === 0 && 'is-today', d.getDay() === 1 && index > 0 && 'is-monday')} onMouseOver=${point} onfocusin=${point}>
    <a class="home-day-link" href=${`#/calendar?date=${day.date}`} aria-label=${parts.filter(Boolean).join(', ')} />
    <span class="home-day-label mono" aria-hidden="true">
      <span class="home-day-initial">${DAYS[d.getDay()][0]}</span>
      <span>${d.getDate() === 1 ? formatDate(day.date).split(',')[0] : d.getDate()}</span>
    </span>
    <div class="home-lane">
      <div class="home-lane-tasks">
        ${tasks.map(
          (t) => html`<button
            type="button"
            key=${t.id}
            data-item=${t.id}
            class=${cx('home-mark', !isOpen(t) && 'is-done')}
            style=${`--mark:${colorVar(db.maps.projects.get(t.projectId)?.color)}`}
            aria-label=${`${t.title}${isOpen(t) ? '' : ', done'}`}
            onClick=${open(() => openTask(t.id))}
          />`,
        )}
        ${day.tasks.length > tasks.length && html`<span class="home-more mono">+${day.tasks.length - tasks.length}</span>`}
      </div>
      <span class="home-dash" />
      <div class="home-lane-events">
        ${events.map((e) => html`<button type="button" key=${e.id} data-item=${e.id} class="home-mark is-event" aria-label=${e.title} onClick=${open(() => openEventEditor(e))} />`)}
        ${day.events.length > events.length && html`<span class="home-more mono">+${day.events.length - events.length}</span>`}
      </div>
    </div>
  </div>`;
}

const TIP_WIDTH = 280;
const TIP_ROWS = 8;

function RunwayTip({ day, tip, everyone }) {
  const rows = [...day.events, ...day.tasks];
  const shown = rows.slice(0, TIP_ROWS);
  return html`<div class="home-tip" role="tooltip" style=${`left:${tip.left}px;top:${tip.top}px;width:${TIP_WIDTH}px`}>
    <p class="home-tip-date">${formatDate(day.date, { weekday: true, long: true })}</p>
    ${!rows.length && html`<p class="muted">Nothing scheduled</p>`}
    ${shown.map((r) => {
      const task = 'status' in r;
      return html`<div key=${r.id} class=${cx('home-tip-row', r.id === tip.item && 'is-on', task && !isOpen(r) && 'is-done')}>
        <span class="home-tip-mark">
          <span class=${cx('home-glyph', !task && 'is-event', task && !isOpen(r) && 'is-done')} style=${task ? `--mark:${colorVar(db.maps.projects.get(r.projectId)?.color)}` : ''} />
        </span>
        <span class="grow truncate">${r.title || 'Untitled'}</span>
        ${!task && html`<span class="home-tip-time mono">${r.time ? formatClock(r.time) : 'All day'}</span>`}
        ${task && everyone && r.assignee && html`<${Avatar} email=${r.assignee} size=${16} />`}
      </div>`;
    })}
    ${rows.length > shown.length && html`<p class="muted">${rows.length - shown.length} more</p>`}
  </div>`;
}

function RunwayStrip({ today }) {
  const d = useDb('tasks', 'events', 'projects', 'members');
  const me = myEmail();
  const [scope, setScope] = useState(readScope);
  const [tip, setTip] = useState(null); // { index, item, left, top }
  const frame = useRef(null);

  const { days, overdue } = useMemo(() => {
    const everyone = scope === 'all';
    const tasks = everyone ? d.tasks : d.tasks.filter((t) => t.assignee === me);
    const events = everyone ? d.events : d.events.filter((e) => (e.attendees || []).includes(me));
    return {
      days: planDays(today, tasks, events),
      overdue: tasks.filter((t) => isOpen(t) && t.due && t.due < today).sort((a, b) => a.due.localeCompare(b.due)),
    };
  }, [d.tasks, d.events, scope, today, me]);

  const changeScope = (next) => {
    setScope(next);
    try {
      localStorage.setItem(SCOPE_KEY, next);
    } catch {
      // Private browsing: the choice lasts for this visit only.
    }
  };

  const point = (index, el, item) => {
    if (index < 0) return setTip(null);
    if (tip && tip.index === index && tip.item === item) return;
    const box = frame.current.getBoundingClientRect();
    const col = el.getBoundingClientRect();
    const left = Math.max(8, Math.min(col.left - box.left + col.width / 2 - TIP_WIDTH / 2, box.width - TIP_WIDTH - 8));
    setTip({ index, item, left: Math.round(left), top: Math.round(col.bottom - box.top + 4) });
  };

  // My overdue work has a screen of its own; the team's does not, so list it right here.
  const overdueLabel = `${overdue.length} overdue`;
  const overdueBody = html`<span class="home-overdue-figure mono">${overdue.length}</span><span>overdue</span>`;
  const listOverdue = (e) =>
    openMenu(e.currentTarget, overdue.slice(0, 20).map((t) => ({ key: t.id, label: t.title, avatar: t.assignee || '', hint: formatDate(t.due), onSelect: () => openTask(t.id) })), { width: 320 });

  return html`<section class="card home-runway" aria-label="Next 14 days" ref=${frame} onKeyDown=${(e) => e.key === 'Escape' && setTip(null)}>
    <header class="home-head">
      <h2 class="section-title">Next 14 days</h2>
      <span class="home-legend" aria-hidden="true">
        <span><i class="home-glyph" />Task due</span>
        <span><i class="home-glyph is-done" />Done</span>
        <span><i class="home-glyph is-event" />Event</span>
      </span>
      <${Tabs} tabs=${[{ id: 'mine', label: 'Mine' }, { id: 'all', label: 'Everyone' }]} value=${scope} onChange=${changeScope} />
    </header>
    <div class="home-strip">
      ${!overdue.length
        ? html`<span class="home-overdue">${overdueBody}</span>`
        : scope === 'mine'
          ? html`<a class="home-overdue is-late" href="#/tasks" aria-label=${overdueLabel}>${overdueBody}</a>`
          : html`<button type="button" class="home-overdue is-late" aria-label=${overdueLabel} aria-haspopup="menu" onClick=${listOverdue}>${overdueBody}</button>`}
      <div class="home-strip-scroll" onScroll=${() => tip && setTip(null)}>
        <div class="home-strip-days" onMouseLeave=${() => setTip(null)} onfocusout=${(e) => !e.currentTarget.contains(e.relatedTarget) && setTip(null)}>
          <div class="home-threshold" aria-hidden="true" onMouseEnter=${() => setTip(null)}>${[0, 1, 2, 3, 4, 5, 6, 7].map((i) => html`<span key=${i} />`)}</div>
          ${days.map((day, i) => html`<${RunwayDay} key=${day.date} day=${day} index=${i} onPoint=${point} />`)}
        </div>
      </div>
    </div>
    ${tip && html`<${RunwayTip} day=${days[tip.index]} tip=${tip} everyone=${scope === 'all'} />`}
  </section>`;
}

/* ---------------------------------------------------------------- Stats */

// Weeks run Monday to Sunday.
function weekStart(today) {
  return addDays(today, -((parseDate(today).getDay() + 6) % 7));
}

function Stat({ label, value, note, tone }) {
  return html`<div class="card home-stat">
    <p class="home-stat-label">${label}</p>
    <p class=${cx('home-stat-figure mono', tone && `is-${tone}`)}>${value}</p>
    <p class="home-stat-note truncate">${note}</p>
  </div>`;
}

function Stats({ today }) {
  const d = useDb('tasks');
  const me = myEmail();
  const s = useMemo(() => {
    const mine = myOpenTasks();
    const dated = mine.filter((t) => t.due);
    const late = dated.filter((t) => t.due < today);
    const soon = dated.filter((t) => t.due >= today && diffDays(t.due, today) < 7);
    const monday = weekStart(today);
    const thisWeek = parseDate(monday).getTime();
    const lastWeek = parseDate(addDays(monday, -7)).getTime();
    let done = 0;
    let doneBefore = 0;
    for (const t of d.tasks) {
      if (isOpen(t) || !t.completedAt) continue;
      if (t.completedAt >= thisWeek) done++;
      else if (t.completedAt >= lastWeek) doneBefore++;
    }
    const oldest = late.reduce((min, t) => (t.due < min ? t.due : min), today);
    return { open: mine.length, projects: new Set(mine.map((t) => t.projectId)).size, soon: soon.length, dueToday: soon.filter((t) => t.due === today).length, late: late.length, lateBy: diffDays(today, oldest), done, delta: done - doneBefore };
  }, [d.tasks, today, me]);

  return html`<section class="home-stats" aria-label="Numbers">
    <${Stat} label="My open tasks" value=${s.open} note=${s.open ? `Across ${plural(s.projects, 'project')}` : 'Nothing assigned to you'} />
    <${Stat} label="Due this week" value=${s.soon} note=${s.dueToday ? `${s.dueToday} due today` : 'None due today'} />
    <${Stat} label="Overdue" value=${s.late} tone=${s.late > 0 && 'late'} note=${s.late ? s.late > 1 ? `Oldest is ${plural(s.lateBy, 'day')} late` : `Late by ${plural(s.lateBy, 'day')}` : 'Nothing is late'} />
    <${Stat} label="Completed this week" value=${s.done} note=${s.delta === 0 ? 'Same as last week' : `${Math.abs(s.delta)} ${s.delta > 0 ? 'more' : 'fewer'} than last week`} />
  </section>`;
}

/* ---------------------------------------------------------------- My focus */

function Section({ title, action, children, class: cls }) {
  return html`<section class=${cx('card home-section', cls)}>
    <header class="home-head">
      <h2 class="section-title">${title}</h2>
      ${action}
    </header>
    ${children}
  </section>`;
}

function FocusRow({ task, project, onToggle }) {
  const due = formatDue(task.due);
  const done = !isOpen(task);
  const priority = PRIORITY_BY_ID[task.priority];
  return html`<li class=${cx('home-row home-task', done && 'is-done')}>
    <${Check} checked=${done} onChange=${() => onToggle(task)} label=${done ? 'Mark as not done' : 'Mark as done'} />
    <button type="button" class="home-row-main truncate" onClick=${() => openTask(task.id)}>${task.title || 'Untitled'}</button>
    <span class="home-task-project">
      ${project && html`<span class="dot" style=${`background:${colorVar(project.color)}`} /><span class="truncate">${project.name}</span>`}
    </span>
    <span class="home-task-priority" title=${priority && priority.id !== 'none' ? `${priority.label} priority` : undefined}>
      ${priority && priority.id !== 'none' && html`<${Icon} name=${priority.icon} /><span class="sr-only">${priority.label} priority</span>`}
    </span>
    <span class=${cx('home-task-due mono', due.label && !done && `tone-${due.tone}`)}>${due.label}</span>
  </li>`;
}

function Focus({ today }) {
  const d = useDb('tasks', 'projects');
  const me = myEmail();
  // Tasks ticked off here stay in place for a moment so the row does not vanish under the pointer.
  const [settling, setSettling] = useState(() => new Map()); // id -> status before
  const timers = useRef([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const list = useMemo(() => {
    const mine = d.tasks.filter((t) => t.assignee === me && (isOpen(t) || settling.has(t.id)));
    const dated = mine.filter((t) => t.due && diffDays(t.due, today) < 7).sort((a, b) => a.due.localeCompare(b.due) || rank(a) - rank(b));
    const undated = mine.filter((t) => !t.due && rank(t) <= 1).sort((a, b) => rank(a) - rank(b)).slice(0, UNDATED_LIMIT);
    return [...dated, ...undated];
  }, [d.tasks, settling, today, me]);

  const settle = (id) =>
    setSettling((prev) => {
      const next = new Map(prev);
      next.delete(id);
      return next;
    });

  const toggle = (task) => {
    if (!isOpen(task)) {
      updateTask(task.id, { status: settling.get(task.id) || 'todo' });
      settle(task.id);
      return;
    }
    const before = task.status;
    setSettling((prev) => new Map(prev).set(task.id, before));
    toggleTaskDone(task);
    timers.current.push(setTimeout(() => settle(task.id), 1200));
    toast('Task completed', { action: { label: 'Undo', onClick: () => updateTask(task.id, { status: before }) } });
  };

  const rest = list.length - FOCUS_LIMIT;
  return html`<${Section} title="My focus" action=${html`<a class="home-link" href="#/tasks">View all</a>`}>
    ${list.length > 0
      ? html`<ul class="home-list">
          ${list.slice(0, FOCUS_LIMIT).map((t) => html`<${FocusRow} key=${t.id} task=${t} project=${d.maps.projects.get(t.projectId)} onToggle=${toggle} />`)}
          ${rest > 0 && html`<li class="home-row"><a class="home-row-main home-rest" href="#/tasks">${rest} more in Tasks</a></li>`}
        </ul>`
      : html`<${Empty} class="home-empty" title="Nothing due this week" action=${html`<${Button} size="sm" icon="plus" onClick=${() => openNewTask({ assignee: me })}>New task<//>`} />`}
  <//>`;
}

/* ---------------------------------------------------------------- Activity */

// What an entry says and where it leads, with links to things that no longer exist removed.
function readActivity(a) {
  let { text, href } = describeActivity(a);
  const { maps } = db;
  const target = { doc: maps.docs, event: maps.events, project: maps.projects, channel: maps.channels }[a.kind];
  if (target && !target.has(a.refId)) href = null;
  if (a.kind === 'message' && !maps.channels.has(a.channelId)) href = null;
  if (a.verb === 'mentioned' && !(a.to || []).includes(myEmail())) {
    text = text.replace('mentioned you', `mentioned ${(a.to || []).map((e) => firstName(memberName(e))).join(', ') || 'someone'}`);
  }
  if (a.verb === 'assigned' && a.subject === a.actor) text = `took on “${a.title}”`;
  return { text, href, snippet: a.kind === 'event' ? '' : a.snippet };
}

// The team feed: skips messages in conversations I am not part of, and folds the pairs one action
// can write (a comment that also mentions someone, a new task that is also assigned) into one line.
function teamFeed(activity, limit) {
  const out = [];
  for (const a of activity) {
    if (a.kind === 'message' && !db.maps.channels.has(a.channelId)) continue;
    // Completed, then reopened (or undone): no longer news.
    if (a.verb === 'completed' && db.maps.tasks.has(a.refId) && isOpen(db.maps.tasks.get(a.refId))) continue;
    if (a.verb === 'completed' && a.refId && out.some((b) => b.verb === 'completed' && b.refId === a.refId)) continue;
    const twin = out.findIndex((b) => b.refId && b.refId === a.refId && b.actor === a.actor && b.kind === a.kind && b.createdAt - a.createdAt < 1500);
    if (twin >= 0) {
      const pair = [out[twin].verb, a.verb].sort().join();
      if (pair === 'commented,mentioned' || pair === 'assigned,created') {
        if (a.verb === 'mentioned' || a.verb === 'assigned') out[twin] = a;
        continue;
      }
    }
    if (out.length === limit) break;
    out.push(a);
  }
  return out;
}

function ActivityFeed() {
  const d = useDb('activity', 'members', 'channels', 'tasks', 'docs', 'events', 'projects');
  useMinute();
  const me = myEmail();
  const items = useMemo(() => teamFeed(d.activity, 12), [d.activity, d.channels, d.tasks]);
  return html`<${Section} title="Recent activity">
    ${items.length > 0
      ? html`<ul class="home-list">
          ${items.map((a) => {
            const { text, href, snippet } = readActivity(a);
            const line = html`<span class="home-act-text truncate"><strong>${a.actor === me ? 'You' : firstName(memberName(a.actor))}</strong> ${text}</span>`;
            return html`<li key=${a.id} class=${cx('home-row home-act', !href && 'is-plain')}>
              <${Avatar} email=${a.actor} size=${20} />
              ${href ? html`<a class="home-row-main home-act-line" href=${href}>${line}${snippet && html`<span class="home-act-snippet truncate">${snippet}</span>`}</a>` : html`<span class="home-act-line">${line}${snippet && html`<span class="home-act-snippet truncate">${snippet}</span>`}</span>`}
              <time class="home-time mono">${timeAgo(a.createdAt)}</time>
            </li>`;
          })}
        </ul>`
      : html`<${Empty} class="home-empty" title="No activity yet" text="New tasks, comments and docs show up here" />`}
  <//>`;
}

/* ---------------------------------------------------------------- Up next and pinned docs */

function clockNow() {
  const n = new Date();
  return `${String(n.getHours()).padStart(2, '0')}:${String(n.getMinutes()).padStart(2, '0')}`;
}

// Over once its end (or its start, when no end is set) has passed today.
function isOver(event, today, clock) {
  if (event.date !== today || !event.time) return false;
  const end = event.endTime && event.endTime >= event.time ? event.endTime : event.endTime ? '24:00' : event.time;
  return end <= clock;
}

function UpNext({ today }) {
  const d = useDb('events', 'members');
  useMinute();
  const clock = clockNow();
  const events = useMemo(() => d.events.filter((e) => e.date >= today && !isOver(e, today, clock)).slice(0, 5), [d.events, today, clock]);
  const add = html`<${Button} variant="ghost" size="sm" icon="plus" class="home-head-btn" onClick=${() => openEventEditor()}>Add event<//>`;
  return html`<${Section} title="Up next" action=${add}>
    ${events.length > 0
      ? html`<ul class="home-list">
          ${events.map((e) => {
            const due = formatDue(e.date);
            return html`<li key=${e.id} class="home-row home-event">
              <button type="button" class="home-row-main" onClick=${() => openEventEditor(e)}>
                <span class="home-event-title truncate">${e.title || 'Untitled'}</span>
                <span class="home-event-when mono">
                  <span class=${`tone-${due.tone}`}>${due.label}</span>
                  <span>${e.time ? formatClock(e.time) : 'All day'}</span>
                </span>
              </button>
              <${AvatarStack} emails=${e.attendees || []} size=${20} max=${3} />
            </li>`;
          })}
        </ul>`
      : html`<${Empty} class="home-empty" title="Nothing coming up" />`}
  <//>`;
}

function PinnedDocs() {
  const d = useDb('docs');
  useMinute();
  const docs = useMemo(() => d.docs.filter((x) => x.pinned), [d.docs]);
  return html`<${Section} title="Pinned docs">
    ${docs.length > 0
      ? html`<ul class="home-list">
          ${docs.map(
            (doc) => html`<li key=${doc.id} class="home-row">
              <${Icon} name="file-text" class="home-row-icon" />
              <a class="home-row-main truncate" href=${docHref(doc.id)}>${doc.title || 'Untitled'}</a>
              <span class="home-doc-edited">Edited ${timeAgo(doc.updatedAt).replace('Yesterday', 'yesterday').replace('now', 'just now')}</span>
            </li>`,
          )}
        </ul>`
      : html`<${Empty} class="home-empty" title="Pin a page to keep it here" action=${html`<${Button} size="sm" icon="file-plus" onClick=${newDoc}>New doc<//>`} />`}
  <//>`;
}

/* ---------------------------------------------------------------- First run */

function Setup() {
  const d = useDb('members', 'projects', 'tasks', 'docs', 'channels');
  if (d.members.length >= 2 && d.tasks.length && d.docs.length) return null;
  const general = d.channels.find((c) => c.type === 'channel' && !c.archived && c.name === 'general') || d.channels.find((c) => c.type === 'channel' && !c.archived);
  const steps = [
    { label: 'Add your cofounder', done: d.members.length > 1, run: () => nav('/people') },
    { label: 'Create your first project', done: d.projects.length > 0, run: openNewProject },
    { label: 'Add a task', done: d.tasks.length > 0, run: () => openNewTask() },
    { label: 'Write a doc', done: d.docs.length > 0, run: newDoc },
    { label: `Say something in #${general?.name || 'general'}`, done: Boolean(general?.lastMessageAt), run: () => (general ? nav(channelHref(general.id)) : openNewChannel()) },
  ];
  return html`<${Section} title="Get set up" action=${html`<span class="count">${steps.filter((s) => s.done).length} of ${steps.length}</span>`}>
    <ol class="home-list home-setup">
      ${steps.map(
        (s) => html`<li key=${s.label} class=${cx('home-row', s.done && 'is-done is-plain')}>
          <span class=${cx('home-step', s.done && 'is-done')}>${s.done && html`<${Icon} name="check" size=${12} />`}</span>
          ${s.done ? html`<span class="truncate">${s.label}<span class="sr-only">, done</span></span>` : html`<button type="button" class="home-row-main truncate" onClick=${() => s.run()}>${s.label}</button><${Icon} name="chevron-right" class="home-row-icon" />`}
        </li>`,
      )}
    </ol>
  <//>`;
}

/* ---------------------------------------------------------------- Home */

export function HomePage() {
  useMinute();
  const today = todayStr();
  return html`<${Page}
    class="home-page"
    title=${formatDate(today, { weekday: true, long: true })}
    actions=${html`
      <${Button} variant="ghost" icon="calendar" class="home-action" title="New event" aria-label="New event" onClick=${() => openEventEditor()}>New event<//>
      <${Button} variant="ghost" icon="file-plus" class="home-action" title="New doc" aria-label="New doc" onClick=${newDoc}>New doc<//>
      <${Button} variant="primary" icon="plus" class="home-action" title="New task" aria-label="New task" onClick=${() => openNewTask()}>New task<//>
    `}
  >
    <div class="home">
      <${Setup} />
      <${RunwayStrip} today=${today} />
      <${Stats} today=${today} />
      <div class="home-columns">
        <div class="home-column">
          <${Focus} today=${today} />
          <${ActivityFeed} />
        </div>
        <div class="home-column">
          <${UpNext} today=${today} />
          <${PinnedDocs} />
        </div>
      </div>
    </div>
  <//>`;
}

/* ---------------------------------------------------------------- Inbox */

function Conversations({ channels }) {
  return html`<section class="inbox-group">
    <h2 class="section-title inbox-day">Unread conversations</h2>
    <ul class="card inbox-list">
      ${channels.map(
        (c) => html`<li key=${c.id}>
          <a class="inbox-row" href=${channelHref(c.id)}>
            <span class="inbox-dot is-unread" />
            ${c.type === 'dm' ? html`<${Avatar} email=${dmOther(c)} size=${24} />` : html`<span class="inbox-hash"><${Icon} name="hash" /></span>`}
            <span class="inbox-body">
              <span class="inbox-line truncate"><strong>${channelTitle(c)}</strong></span>
              <span class="inbox-snippet truncate">${c.type !== 'dm' && c.lastMessageBy ? `${firstName(memberName(c.lastMessageBy))}: ` : ''}${c.lastMessageText}</span>
            </span>
            <time class="home-time mono">${timeAgo(c.lastMessageAt)}</time>
          </a>
        </li>`,
      )}
    </ul>
  </section>`;
}

function Notification({ item, unread }) {
  const { text, href, snippet } = readActivity(item);
  const inner = html`
    <span class=${cx('inbox-dot', unread && 'is-unread')}>${unread && html`<span class="sr-only">Unread</span>`}</span>
    <${Avatar} email=${item.actor} size=${24} />
    <span class="inbox-body">
      <span class="inbox-line"><strong>${firstName(memberName(item.actor))}</strong> ${text}</span>
      ${snippet && html`<span class="inbox-snippet">${snippet}</span>`}
    </span>
    <time class="home-time mono">${formatTime(item.createdAt)}</time>
  `;
  return html`<li>${href ? html`<a class="inbox-row" href=${href}>${inner}</a>` : html`<div class="inbox-row is-plain">${inner}</div>`}</li>`;
}

export function InboxPage() {
  const d = useDb('activity', 'userState', 'channels', 'members', 'tasks', 'docs', 'events', 'projects');
  useMinute();
  const [tab, setTab] = useState('all');
  // Where I had read up to when I arrived. Rows newer than this stay marked until I come back.
  const [seenAt, setSeenAt] = useState(() => d.userState.inboxReadAt || 0);

  const items = useMemo(() => inboxItems(), [d.activity]);
  const unread = items.filter((a) => a.createdAt > seenAt);
  const conversations = d.channels.filter((c) => !c.archived && isUnread(c)).sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  const newest = items[0]?.createdAt || 0;

  // Being on this screen counts as reading, once it has been visible for a moment.
  useEffect(() => {
    let timer = null;
    const schedule = () => {
      clearTimeout(timer);
      if (document.visibilityState !== 'visible' || newest <= (db.userState.inboxReadAt || 0)) return;
      timer = setTimeout(markInboxRead, 800);
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [newest]);

  const markAll = () => {
    setSeenAt(Date.now());
    markInboxRead();
    for (const c of conversations) markRead(c.id, true);
  };

  const shown = tab === 'unread' ? unread : items;
  const groups = Array.from(groupBy(shown, (a) => toDateStr(new Date(a.createdAt))));
  const nothing = !unread.length && !conversations.length;

  return html`<${Page}
    class="inbox-page"
    title="Inbox"
    meta=${unread.length > 0 && html`<span class="mono">${unread.length}</span> unread`}
    narrow
    tabs=${html`<${Tabs} tabs=${[{ id: 'all', label: 'All' }, { id: 'unread', label: 'Unread' }]} value=${tab} onChange=${setTab} />`}
    actions=${html`<${Button} variant="ghost" icon="check-check" class="home-action" title="Mark all read" aria-label="Mark all read" disabled=${nothing} onClick=${markAll}>Mark all read<//>`}
  >
    <div class="inbox">
      ${conversations.length > 0 && html`<${Conversations} channels=${conversations} />`}
      ${groups.map(
        ([day, rows]) => html`<section key=${day} class="inbox-group">
          <h2 class="section-title inbox-day">${formatDayHeading(rows[0].createdAt)}</h2>
          <ul class="card inbox-list">
            ${rows.map((a) => html`<${Notification} key=${a.id} item=${a} unread=${a.createdAt > seenAt} />`)}
          </ul>
        </section>`,
      )}
      ${!shown.length &&
      (tab === 'all' || !conversations.length) &&
      html`<${Empty} icon="inbox" title=${tab === 'unread' ? 'Nothing unread' : 'Nothing new'} text="Mentions, assignments and comments arrive here" />`}
    </div>
  <//>`;
}
