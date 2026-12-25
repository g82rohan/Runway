// Calendar: events and task due dates on one grid, plus the event editor used across the app.

import { html, useState, useEffect, useLayoutEffect, useRef, useMemo } from '../lib.js';
import { db, useDb, colorVar, myEmail, member, createEvent, updateEvent, deleteEvent, updateTask } from '../data.js';
import { openTask, setQuery } from '../router.js';
import {
  Page, Button, IconButton, Tabs, Icon, Avatar, AvatarStack, Empty, Modal, DateField, AutoTextarea,
  openMenu, openPopover, showOverlay, confirmDialog, toast,
} from '../ui.js';
import { cx, plural, todayStr, addDays, diffDays, parseDate, toDateStr, formatDate, formatClock, MONTHS, MONTHS_LONG, DAYS, DAYS_LONG } from '../util.js';

/* ---------------------------------------------------------------- Date math */

const WEEKS = 6;
const AGENDA_DAYS = 30;

const monthStart = (day) => `${day.slice(0, 7)}-01`;
const shiftMonth = (day, n) => {
  const d = parseDate(monthStart(day));
  return toDateStr(new Date(d.getFullYear(), d.getMonth() + n, 1));
};
const monthEnd = (day) => addDays(shiftMonth(day, 1), -1);
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && toDateStr(parseDate(s)) === s;

// The six Sunday-to-Saturday weeks that cover a month.
function monthWeeks(day) {
  const first = monthStart(day);
  const start = addDays(first, -parseDate(first).getDay());
  return Array.from({ length: WEEKS }, (_, w) => Array.from({ length: 7 }, (_, d) => addDays(start, w * 7 + d)));
}

const monthTitle = (day) => {
  const d = parseDate(day);
  return `${MONTHS_LONG[d.getMonth()]} ${d.getFullYear()}`;
};

const longDay = (day) => formatDate(day, { weekday: true, long: true });

/* ---------------------------------------------------------------- What is on each day */

// All-day events, then timed events, then open tasks, then finished ones.
const rank = (it) => (it.kind === 'event' ? (it.event.time ? 1 : 0) : it.task.status === 'done' ? 3 : 2);
const byTime = (a, b) =>
  rank(a) - rank(b) ||
  (a.kind === 'event' ? (a.event.time || '').localeCompare(b.event.time || '') : (a.task.order || 0) - (b.task.order || 0)) ||
  a.title.localeCompare(b.title);

const NO_ITEMS = [];

function useDayItems(filters) {
  const { events, tasks, projects } = useDb('events', 'tasks', 'projects', 'members');
  return useMemo(() => {
    const me = myEmail();
    const days = new Map();
    const add = (day, item) => (days.has(day) ? days.get(day).push(item) : days.set(day, [item]));
    if (filters.events) {
      for (const event of events) {
        if (!event.date || (filters.mine && !(event.attendees || []).includes(me))) continue;
        add(event.date, { kind: 'event', id: event.id, title: event.title || 'Untitled event', event });
      }
    }
    if (filters.tasks) {
      for (const task of tasks) {
        if (!task.due || (filters.mine && task.assignee !== me)) continue;
        const project = db.maps.projects.get(task.projectId);
        if (project?.archived) continue;
        add(task.due, { kind: 'task', id: task.id, title: task.title || 'Untitled task', task, project });
      }
    }
    for (const list of days.values()) list.sort(byTime);
    return days;
  }, [events, tasks, projects, filters]);
}

const openItem = (item) => (item.kind === 'event' ? openEventEditor(item.event) : openTask(item.id));

function moveItem({ kind, id }, day) {
  const record = kind === 'event' ? db.maps.events.get(id) : db.maps.tasks.get(id);
  if (!record) return;
  const field = kind === 'event' ? 'date' : 'due';
  const from = record[field];
  if (from === day) return;
  const put = (value) => Promise.resolve(kind === 'event' ? updateEvent(id, { date: value }) : updateTask(id, { due: value })).catch(() => {});
  put(day);
  toast(`Moved to ${formatDate(day, { weekday: true })}`, { action: { label: 'Undo', onClick: () => put(from) } });
}

/* ---------------------------------------------------------------- Page */

const VIEW_KEY = 'runway.calendar.view';
const ALL = { events: true, tasks: true, mine: false };

function readView() {
  try {
    return localStorage.getItem(VIEW_KEY) === 'agenda' ? 'agenda' : 'month';
  } catch {
    return 'month';
  }
}

function useNarrow() {
  const [media] = useState(() => window.matchMedia('(max-width: 720px)'));
  const [narrow, setNarrow] = useState(media.matches);
  useEffect(() => {
    const onChange = () => setNarrow(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  return narrow;
}

export function CalendarPage({ eventId, date }) {
  const [view, setView] = useState(readView);
  const [filters, setFilters] = useState(ALL);
  const [cursor, setCursor] = useState(() => (isDay(date) ? date : todayStr()));
  const [flash, setFlash] = useState(null);
  const items = useDayItems(filters);
  const narrow = useNarrow();
  const today = todayStr();

  // A link to a day: show it and mark it briefly.
  useEffect(() => {
    if (!isDay(date)) return;
    setCursor(date);
    setFlash(date);
    const timer = setTimeout(() => setFlash(null), 1600);
    return () => clearTimeout(timer);
  }, [date]);

  // A link to an event: open it once, then drop it from the address so going back does not reopen it.
  useEffect(() => {
    if (!eventId) return;
    const event = db.maps.events.get(eventId);
    if (event) {
      if (isDay(event.date)) setCursor(event.date);
      openEventEditor(event);
    } else toast('That event no longer exists');
    setQuery({ event: null }, { replace: true });
  }, [eventId]);

  const go = (day) => {
    setCursor(day);
    if (date) setQuery({ date: null }, { replace: true });
  };
  const step = (n) => {
    const first = shiftMonth(cursor, n);
    go(first === monthStart(today) ? today : first);
  };
  const chooseView = (id) => {
    setView(id);
    try {
      localStorage.setItem(VIEW_KEY, id);
    } catch {}
  };

  const filtered = !filters.events || !filters.tasks || filters.mine;
  const filterMenu = (e) => {
    const flip = (key) => () => setFilters((f) => ({ ...f, [key]: !f[key] }));
    openMenu(
      e.currentTarget,
      [
        { heading: 'Show' },
        { label: 'Events', icon: 'calendar', checked: filters.events, onSelect: flip('events') },
        { label: 'Task due dates', icon: 'circle-check', checked: filters.tasks, onSelect: flip('tasks') },
        { divider: true },
        { label: 'Only mine', icon: 'user', checked: filters.mine, onSelect: flip('mine') },
        filtered && { divider: true },
        filtered && { label: 'Clear filters', icon: 'x', onSelect: () => setFilters(ALL) },
      ],
      { align: 'end', width: 208 },
    );
  };

  const newEvent = () => openEventEditor({ date: cursor });

  const tabs = html`<${Tabs} class="cal-tabs" value=${view} onChange=${chooseView} tabs=${[{ id: 'month', label: 'Month' }, { id: 'agenda', label: 'Agenda' }]} />`;
  const todayButton = html`<${Button} size="sm" onClick=${() => go(today)}>Today<//>`;
  const filterButton = html`<${IconButton} icon="filter" label=${filtered ? 'Filter (on)' : 'Filter'} active=${filtered} class=${cx(filtered && 'cal-filter-on')} aria-haspopup="menu" onClick=${filterMenu} />`;

  return html`<${Page}
    flush
    class="cal"
    title=${html`<h1 class="page-title truncate cal-title" aria-live="polite">${monthTitle(cursor)}</h1>
      <div class="cal-nav">
        <${IconButton} icon="chevron-left" label="Previous month" onClick=${() => step(-1)} />
        <${IconButton} icon="chevron-right" label="Next month" onClick=${() => step(1)} />
      </div>
      ${!narrow && todayButton}`}
    tabs=${!narrow && tabs}
    actions=${html`${!narrow && filterButton}<${Button} variant="primary" icon="plus" class="cal-new" aria-label="New event" title="New event" onClick=${newEvent}>New event<//>`}
  >
    ${narrow && html`<div class="cal-bar">${tabs}<span class="grow" />${todayButton}${filterButton}</div>`}
    ${view === 'agenda'
      ? html`<${Agenda} items=${items} from=${cursor} today=${today} flash=${flash} filtered=${filtered} onClear=${() => setFilters(ALL)} />`
      : narrow
        ? html`<${MiniMonth} items=${items} cursor=${cursor} today=${today} onPick=${go} />`
        : html`<${Month} items=${items} cursor=${cursor} today=${today} flash=${flash} onCursor=${go} />`}
  <//>`;
}

/* ---------------------------------------------------------------- Month */

const CELL_CHROME = 37; // hairline, padding and the day number row
const CHIP = 22; // chip height plus the gap under it

function Month({ items, cursor, today, flash, onCursor }) {
  const grid = useRef(null);
  const focusCursor = useRef(false);
  const hadPopover = useRef(false);
  const dragged = useRef(null);
  const [slots, setSlots] = useState(3);
  const [dragId, setDragId] = useState(null);
  const [over, setOver] = useState(null);
  const month = cursor.slice(0, 7);
  const weeks = useMemo(() => monthWeeks(month), [month]);

  // Show as many rows as the cell height allows.
  useLayoutEffect(() => {
    const el = grid.current;
    const measure = () => {
      const h = el.firstElementChild?.offsetHeight || 0;
      if (h) setSlots(Math.max(1, Math.floor((h - CELL_CHROME + 2) / CHIP)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (flash) grid.current.querySelector(`[data-day="${flash}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [flash]);

  useLayoutEffect(() => {
    if (!focusCursor.current) return;
    focusCursor.current = false;
    grid.current.querySelector(`[data-day="${cursor}"]`)?.focus();
  }, [cursor]);

  const dayOf = (e) => e.target.closest?.('[data-day]')?.dataset.day || null;
  const endDrag = () => {
    dragged.current = null;
    setDragId(null);
    setOver(null);
  };
  const startDrag = (e, item) => {
    dragged.current = { kind: item.kind, id: item.id };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', item.title);
    setDragId(item.id);
  };

  const onKeyDown = (e) => {
    const cell = e.target;
    if (!cell.dataset?.day || e.metaKey || e.ctrlKey || e.altKey) return;
    const day = cell.dataset.day;
    const moves = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    let next = null;
    if (moves[e.key]) next = addDays(day, moves[e.key]);
    else if (e.key === 'Home') next = addDays(day, -parseDate(day).getDay());
    else if (e.key === 'End') next = addDays(day, 6 - parseDate(day).getDay());
    else if (e.key === 'PageUp') next = shiftMonth(day, -1);
    else if (e.key === 'PageDown') next = shiftMonth(day, 1);
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openEventEditor({ date: day });
      return;
    }
    if (!next) return;
    e.preventDefault();
    if (next === cursor) return cell.parentNode.parentNode.querySelector(`[data-day="${next}"]`)?.focus();
    focusCursor.current = true;
    onCursor(next);
  };

  return html`<div class="cal-month" role="grid" aria-label=${monthTitle(cursor)}>
    <div class="cal-weekdays" role="row">
      ${DAYS.map((d, i) => html`<div key=${d} role="columnheader" aria-label=${DAYS_LONG[i]}>${d}</div>`)}
    </div>
    <div
      ref=${grid}
      class=${cx('cal-weeks', dragId && 'is-dragging')}
      role="rowgroup"
      onKeyDown=${onKeyDown}
      onMouseDown=${() => (hadPopover.current = Boolean(document.querySelector('.popover')))}
      onClick=${(e) => {
        if (e.target.closest('button') || hadPopover.current) return;
        const day = dayOf(e);
        if (day) openEventEditor({ date: day });
      }}
      onDragOver=${(e) => {
        const day = dragged.current && dayOf(e);
        if (!day) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (day !== over) setOver(day);
      }}
      onDragLeave=${(e) => !e.currentTarget.contains(e.relatedTarget) && setOver(null)}
      onDrop=${(e) => {
        const day = dayOf(e);
        const what = dragged.current;
        if (!what) return;
        e.preventDefault();
        endDrag();
        if (day) moveItem(what, day);
      }}
      onDragEnd=${endDrag}
    >
      ${weeks.map(
        (week) => html`<div class="cal-week" role="row" key=${week[0]}>
          ${week.map((day) => {
            const list = items.get(day) || NO_ITEMS;
            const shown = list.length > slots ? list.slice(0, Math.max(0, slots - 1)) : list;
            const rest = list.length - shown.length;
            const n = Number(day.slice(8));
            const outside = day.slice(0, 7) !== month;
            return html`<div
              key=${day}
              role="gridcell"
              data-day=${day}
              tabindex=${day === cursor ? 0 : -1}
              aria-label=${`${longDay(day)}, ${list.length ? plural(list.length, 'item') : 'nothing planned'}`}
              aria-current=${day === today ? 'date' : undefined}
              class=${cx('cal-cell', outside && 'is-outside', day === today && 'is-today', day === over && 'is-over', day === flash && 'is-flash')}
            >
              <div class="cal-cell-top">
                <span class="cal-num mono">${n === 1 && day !== today ? `${MONTHS[Number(day.slice(5, 7)) - 1]} 1` : n}</span>
                <${IconButton} icon="plus" iconSize=${14} size="sm" class="cal-add" label=${`New event on ${formatDate(day)}`} tabindex="-1" onClick=${() => openEventEditor({ date: day })} />
              </div>
              ${shown.map((item) => html`<${Chip} key=${item.kind + item.id} item=${item} today=${today} dragging=${dragId === item.id} onDragStart=${startDrag} />`)}
              ${rest > 0 &&
              html`<button type="button" class="cal-more" aria-label=${`${rest} more on ${longDay(day)}`} onClick=${(e) => openDay(e.currentTarget, day)}>
                +${rest} more
              </button>`}
            </div>`;
          })}
        </div>`,
      )}
    </div>
  </div>`;

  function openDay(anchor, day) {
    openPopover(anchor, (close) => html`<${DayPopover} anchor=${anchor} day=${day} items=${items.get(day) || NO_ITEMS} close=${close} />`, { class: 'cal-pop' });
  }
}

function TaskGlyph({ task, today }) {
  const done = task.status === 'done';
  return html`<span class=${cx('cal-glyph', done ? 'is-done' : task.due < today && 'is-late')}><${Icon} name=${done ? 'circle-check' : 'circle'} size=${12} /></span>`;
}

function itemTip(item, today) {
  if (item.kind === 'event') {
    const { time, endTime } = item.event;
    const when = time ? `${formatClock(time)}${endTime ? ` to ${formatClock(endTime)}` : ''}` : 'All day';
    return `${item.title}, ${when}`;
  }
  const state = item.task.status === 'done' ? 'done' : item.task.due < today ? 'overdue' : 'due';
  return `${item.title}, task ${state}${item.project ? `, ${item.project.name}` : ''}`;
}

function Chip({ item, today, dragging, onDragStart, onOpen = openItem }) {
  const { kind, title, event, task, project } = item;
  return html`<button
    type="button"
    class=${cx('cal-chip', `is-${kind}`, task?.status === 'done' && 'is-done', dragging && 'is-dragged')}
    title=${itemTip(item, today)}
    aria-label=${itemTip(item, today)}
    draggable=${onDragStart ? 'true' : undefined}
    onDragStart=${onDragStart && ((e) => onDragStart(e, item))}
    onClick=${() => onOpen(item)}
  >
    ${kind === 'task' && html`<${TaskGlyph} task=${task} today=${today} />`}
    ${event?.time && html`<span class="cal-chip-time mono">${formatClock(event.time)}</span>`}
    <span class="cal-chip-title truncate">${title}</span>
    ${kind === 'task' && html`<span class="dot" style=${`background:${colorVar(project?.color)}`} />`}
  </button>`;
}

// Everything on one day, from "+2 more".
function DayPopover({ anchor, day, items, close }) {
  const root = useRef(null);
  const today = todayStr();
  useEffect(() => {
    const el = root.current;
    el.querySelector('.cal-chip')?.focus({ preventScroll: true });
    return () => {
      delete anchor.__closePopover;
      if (anchor.isConnected && el.contains(document.activeElement)) anchor.focus({ preventScroll: true });
    };
  }, []);
  const then = (fn) => (arg) => {
    close();
    fn(arg);
  };
  return html`<div ref=${root} class="cal-day" role="dialog" aria-label=${longDay(day)}>
    <div class="cal-day-head">
      <span class="cal-day-title">${formatDate(day, { weekday: true })}</span>
      <${IconButton} icon="plus" iconSize=${14} size="sm" label="New event" onClick=${then(() => openEventEditor({ date: day }))} />
    </div>
    <div class="cal-day-list">${items.map((item) => html`<${Chip} key=${item.kind + item.id} item=${item} today=${today} onOpen=${then(openItem)} />`)}</div>
  </div>`;
}

/* ---------------------------------------------------------------- Month on a phone */

function MiniMonth({ items, cursor, today, onPick }) {
  const month = cursor.slice(0, 7);
  const weeks = useMemo(() => monthWeeks(month), [month]);
  const list = items.get(cursor) || NO_ITEMS;
  return html`<div class="cal-mini">
    <div class="cal-weekdays" aria-hidden="true">${DAYS.map((d) => html`<div key=${d}>${d}</div>`)}</div>
    <div class="cal-mini-grid">
      ${weeks.flat().map((day) => {
        const found = items.get(day) || NO_ITEMS;
        return html`<button
          type="button"
          key=${day}
          class=${cx('cal-mini-day', day.slice(0, 7) !== month && 'is-outside', day === today && 'is-today', day === cursor && 'is-picked')}
          aria-pressed=${day === cursor ? 'true' : 'false'}
          aria-label=${`${longDay(day)}, ${found.length ? plural(found.length, 'item') : 'nothing planned'}`}
          onClick=${() => onPick(day)}
        >
          <span class="cal-num mono">${Number(day.slice(8))}</span>
          <span class="cal-dots">
            ${found.length > 3
              ? html`<span class="cal-dots-count mono">${found.length}</span>`
              : found.map((it) => html`<span key=${it.kind + it.id} class=${cx('cal-dot', it.kind === 'event' && 'is-event')} style=${it.kind === 'task' ? `background:${colorVar(it.project?.color)}` : ''} />`)}
          </span>
        </button>`;
      })}
    </div>
    <section class="cal-mini-list" aria-label=${longDay(cursor)}>
      <h2 class="cal-mini-title"><${DayName} day=${cursor} today=${today} /></h2>
      ${list.map((item) => html`<${AgendaRow} key=${item.kind + item.id} item=${item} today=${today} />`)}
      ${!list.length && html`<p class="cal-mini-empty">Nothing planned</p>`}
    </section>
  </div>`;
}

/* ---------------------------------------------------------------- Agenda */

function DayName({ day, today }) {
  const delta = diffDays(day, today);
  const near = delta === 0 ? 'Today' : delta === 1 ? 'Tomorrow' : null;
  return html`<span class="cal-dayname">${near || DAYS_LONG[parseDate(day).getDay()]}</span>
    <span class="cal-daydate mono">${near ? formatDate(day, { weekday: true }) : formatDate(day)}</span>`;
}

function Agenda({ items, from, today, flash, filtered, onClear }) {
  // Thirty days, stretched to the end of a 31-day month so stepping by month never skips a day.
  const last = [addDays(from, AGENDA_DAYS - 1), monthEnd(from)].sort()[1];
  const days = useMemo(() => {
    const out = [];
    for (let day = from; day <= last; day = addDays(day, 1)) if (items.has(day)) out.push(day);
    return out;
  }, [items, from, last]);

  const range = `${formatDate(from)} to ${formatDate(last)}`;
  if (!days.length) {
    return html`<${Empty}
      icon="calendar"
      title=${`Nothing from ${range}`}
      text=${filtered ? 'Some items may be hidden by the filter' : 'Events and tasks with a due date show up here'}
      action=${filtered ? html`<${Button} onClick=${onClear}>Clear filters<//>` : html`<${Button} icon="plus" onClick=${() => openEventEditor({ date: from })}>New event<//>`}
    />`;
  }
  return html`<div class="cal-agenda">
    ${days.map(
      (day) => html`<section key=${day} class=${cx('cal-agenda-day', day === today && 'is-today', day === flash && 'is-flash')}>
        <h2 class="cal-agenda-date"><${DayName} day=${day} today=${today} /></h2>
        <div class="cal-agenda-rows">${items.get(day).map((item) => html`<${AgendaRow} key=${item.kind + item.id} item=${item} today=${today} />`)}</div>
      </section>`,
    )}
    <p class="cal-agenda-end">Showing ${range}</p>
  </div>`;
}

function AgendaRow({ item, today }) {
  const { kind, title, event, task, project } = item;
  const people = event ? event.attendees || [] : [];
  return html`<button type="button" class=${cx('cal-row', task?.status === 'done' && 'is-done')} aria-label=${itemTip(item, today)} onClick=${() => openItem(item)}>
    <span class="cal-row-time mono">${event ? (event.time ? formatClock(event.time) : 'All day') : 'Due'}</span>
    <span class="cal-row-glyph">${task ? html`<${TaskGlyph} task=${task} today=${today} />` : html`<${Icon} name="calendar" size=${12} />`}</span>
    <span class="cal-row-title truncate">${title}</span>
    ${event?.time && event.endTime && html`<span class="cal-row-meta mono">to ${formatClock(event.endTime)}</span>`}
    ${project && html`<span class="cal-row-project"><span class="dot" style=${`background:${colorVar(project.color)}`} /><span class="cal-row-project-name truncate">${project.name}</span></span>`}
    <span class="cal-row-people">
      ${event ? people.length > 0 && html`<${AvatarStack} emails=${people} size=${20} max=${3} />` : task.assignee && html`<${Avatar} email=${task.assignee} size=${20} />`}
    </span>
  </button>`;
}

/* ---------------------------------------------------------------- Event editor */

// Pass an existing event to edit it, or defaults such as { date } to create one.
export function openEventEditor(eventOrDefaults) {
  return showOverlay((close) => html`<${EventEditor} source=${eventOrDefaults || {}} close=${close} />`);
}

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const clock = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

function EventEditor({ source, close }) {
  const { members } = useDb('members');
  const editing = Boolean(source.id);
  const [initial] = useState(() => ({
    title: source.title || '',
    date: isDay(source.date) ? source.date : todayStr(),
    time: source.time || '',
    endTime: source.endTime || '',
    notes: source.notes || '',
    attendees: source.attendees || (editing ? [] : db.members.map((m) => m.id)),
  }));
  const [form, setForm] = useState(initial);
  const length = useRef(initial.time && initial.endTime ? minutes(initial.endTime) - minutes(initial.time) : 0);
  const saved = useRef(false);
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));

  const title = form.title.trim();
  const problem = form.endTime && !form.time ? 'Add a start time, or clear the end time' : form.endTime && form.endTime <= form.time ? 'The end has to be after the start' : '';
  const changed = Object.keys(form).filter((k) => String(form[k]) !== String(initial[k]));

  const setStart = (time) => {
    // Moving the start keeps the length of the event.
    const end = time && form.endTime && length.current > 0 ? clock(Math.min(minutes(time) + length.current, 1439)) : form.endTime;
    set({ time, endTime: end });
  };
  const setEnd = (endTime) => {
    length.current = endTime && form.time ? minutes(endTime) - minutes(form.time) : 0;
    set({ endTime });
  };

  const save = () => {
    if (!title || problem || saved.current) return;
    saved.current = true;
    const value = { ...form, title, time: form.time || null, endTime: form.endTime || null, notes: form.notes.trimEnd() };
    if (editing && db.maps.events.has(source.id)) {
      // Write only what changed, so an edit made elsewhere at the same time is kept.
      const patch = Object.fromEntries(changed.map((k) => [k, value[k]]));
      if (changed.length) updateEvent(source.id, patch).catch(() => {});
    } else {
      createEvent(value);
      toast('Event added');
    }
    close();
  };

  const dismiss = async () => {
    const typed = changed.includes('title') || changed.includes('notes');
    if (typed && !(await confirmDialog({ title: editing ? 'Discard changes' : 'Discard this event', text: 'What you typed has not been saved.', confirmLabel: 'Discard', cancelLabel: 'Keep editing' }))) return;
    close();
  };

  const remove = async () => {
    const ok = await confirmDialog({ title: 'Delete this event', text: `“${source.title || 'Untitled event'}” will be removed from the calendar for everyone.` });
    if (!ok) return;
    close();
    deleteEvent(source.id).then(() => toast('Event deleted'), () => {});
  };

  const people = [...members.map((m) => m.id), ...initial.attendees.filter((e) => !members.some((m) => m.id === e))];
  const toggle = (email) => set({ attendees: form.attendees.includes(email) ? form.attendees.filter((e) => e !== email) : [...form.attendees, email] });

  return html`<${Modal}
    title=${editing ? 'Edit event' : 'New event'}
    close=${dismiss}
    onSubmit=${save}
    footer=${html`${editing && html`<${Button} variant="ghost" class="cal-delete" onClick=${remove}>Delete<//>`}
      <${Button} variant="ghost" onClick=${dismiss}>Cancel<//>
      <${Button} variant="primary" type="submit" disabled=${!title || Boolean(problem)}>${editing ? 'Save' : 'Add event'}<//>`}
  >
    <div class="form" onKeyDown=${(e) => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && (e.preventDefault(), e.currentTarget.closest('form').requestSubmit())}>
      <label class="field">
        <span class="field-label">Title</span>
        <input class="input" data-autofocus required maxlength="160" value=${form.title} onInput=${(e) => set({ title: e.target.value })} />
      </label>
      <div class="cal-when">
        <div class="field cal-when-date">
          <span class="field-label">Date</span>
          <${DateField} value=${form.date} onChange=${(d) => d && set({ date: d })} clearable=${false} relative=${false} />
        </div>
        <label class="field">
          <span class="field-label">Start</span>
          <input class="input cal-time mono" type="time" value=${form.time} onInput=${(e) => setStart(e.target.value)} />
        </label>
        <label class="field">
          <span class="field-label">End</span>
          <input class="input cal-time mono" type="time" value=${form.endTime} aria-invalid=${problem ? 'true' : undefined} onInput=${(e) => setEnd(e.target.value)} />
        </label>
        <p class=${cx('cal-when-note', problem && 'is-problem')} role="status">${problem || `${longDay(form.date)}${form.time ? '' : ', all day'}`}</p>
      </div>
      <div class="field" role="group" aria-label="Attendees">
        <span class="field-label">Attendees</span>
        <div class="cal-people">
          ${people.map((email) => {
            const on = form.attendees.includes(email);
            return html`<button type="button" key=${email} class=${cx('cal-person', on && 'is-on')} aria-pressed=${on ? 'true' : 'false'} onClick=${() => toggle(email)}>
              <${Avatar} email=${email} size=${20} />
              <span class="truncate">${member(email).name}${email === myEmail() ? ' (you)' : ''}</span>
              <${Icon} name=${on ? 'check' : 'plus'} size=${14} />
            </button>`;
          })}
        </div>
      </div>
      <label class="field">
        <span class="field-label">Notes</span>
        <${AutoTextarea} minRows=${3} maxHeight=${240} value=${form.notes} onInput=${(e) => set({ notes: e.target.value })} />
      </label>
    </div>
  <//>`;
}
