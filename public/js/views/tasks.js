// Tasks: project board and list, my tasks, the task drawer, and the create dialogs.

import { html, Component, useState, useEffect, useLayoutEffect, useMemo, useRef } from '../lib.js';
import {
  db, useDb, STATUSES, STATUS_BY_ID, PRIORITIES, PRIORITY_BY_ID, REPEATS, REPEAT_BY_ID, PROJECT_COLORS, colorVar, activeProjects, member, memberName, myEmail,
  createProject, updateProject, createTask, updateTask, canManage, canEditTask, parseQuickTask, attachToTask, removeTaskAttachment, orderBetween, deleteTask, restoreTask, watchComments, addComment, deleteComment,
} from '../data.js';
import {
  Icon, Avatar, Button, IconButton, Modal, Drawer, Select, MemberSelect, DateField, Field, AutoTextarea, InlineEdit, Check, Tabs, Empty, Page, Composer, RichText,
  showOverlay, openPopover, openMenu, toast, confirmDialog, promptDialog,
} from '../ui.js';
import { FileList, pickFiles, filesFromEvent, explainUploadError } from '../files.js';
import { nav, openTask, closeTask } from '../router.js';
import { cx, uid, copyText, firstName, formatDate, formatDue, timeAgo, toDateStr, todayStr, diffDays, plural, matchScore } from '../util.js';

const DONE_LIMIT = 20;
const COMPLETED_LIMIT = 30;
const TITLE_MAX = 500;
const DRAG_TYPE = 'application/x-runway-task';

/* ---------------------------------------------------------------- Helpers */

// Store failures already surface as a toast; this only keeps the rejection from going unhandled.
const save = (id, patch) => Promise.resolve(updateTask(id, patch)).catch(() => {});
const saveProject = (id, patch) => Promise.resolve(updateProject(id, patch)).catch(() => {});

const labelsOf = (t) => t.labels || [];
const checklistOf = (t) => t.checklist || [];
const filesOf = (t) => t.attachments || [];
const doneCount = (t) => checklistOf(t).filter((i) => i.done).length;
const orderOf = (t) => t.order ?? t.createdAt ?? 0;
const statusOf = (t) => (STATUS_BY_ID[t.status] ? t.status : 'todo');
const rankOf = (t) => (PRIORITY_BY_ID[t.priority] || PRIORITY_BY_ID.none).rank;
const byCompleted = (a, b) => (b.completedAt || 0) - (a.completedAt || 0);

const priorityOptions = PRIORITIES.map((p) => ({ value: p.id, label: p.label, icon: p.icon, iconClass: p.id === 'urgent' ? 'task-urgent' : '' }));
const statusOptions = STATUSES.map((s) => ({ value: s.id, label: s.label, icon: s.icon }));
const repeatOptions = REPEATS.map((r) => ({ value: r.id, label: r.label, icon: 'repeat', iconClass: 'task-repeat-choice' }));

// Fields for a task typed as one line. What the text says wins over the defaults of the place it was typed in.
function quickFields(text, defaults) {
  const { title, ...found } = parseQuickTask(text);
  return { ...defaults, ...found, title: title || text };
}

function projectOptions(currentId) {
  const rows = activeProjects();
  const current = db.maps.projects.get(currentId);
  return (current && current.archived ? [...rows, current] : rows).map((p) => ({ value: p.id, label: p.name, dot: colorVar(p.color) }));
}

// Tasks arrive as fresh objects on every change, so rows and cards compare what they actually draw.
function sameTask(a, b) {
  return (
    a === b ||
    (a.id === b.id &&
      a.title === b.title &&
      a.status === b.status &&
      a.priority === b.priority &&
      a.due === b.due &&
      a.repeat === b.repeat &&
      a.assignee === b.assignee &&
      a.commentCount === b.commentCount &&
      filesOf(a).length === filesOf(b).length &&
      checklistOf(a).length === checklistOf(b).length &&
      doneCount(a) === doneCount(b) &&
      labelsOf(a).join('\n') === labelsOf(b).join('\n'))
  );
}

function memoTask(view) {
  return class extends Component {
    shouldComponentUpdate(next) {
      const prev = this.props;
      if (!sameTask(prev.task, next.task)) return true;
      for (const k in next) if (k !== 'task' && k !== 'children' && next[k] !== prev[k]) return true;
      return false;
    }
    render(props) {
      return view(props);
    }
  };
}

// Changes when the assignee's name or photo does, so memoized avatars stay current.
const personKey = (email) => {
  if (!email) return '';
  const m = member(email);
  return `${m.name}|${m.photo || ''}`;
};

function readPref(key, fallback) {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}
function writePref(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode: the choice just does not persist */
  }
}

// A record created a moment ago can take a beat to arrive; wait before saying it is missing.
function Settled({ children }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setReady(true), 400);
    return () => clearTimeout(t);
  }, []);
  return ready ? children : null;
}

/* ---------------------------------------------------------------- Small pieces */

function PriorityIcon({ id }) {
  const p = PRIORITY_BY_ID[id];
  if (!p || p.id === 'none') return null;
  return html`<span class=${cx('task-priority', p.id === 'urgent' && 'task-urgent')} title=${`${p.label} priority`}>
    ${(p.id === 'medium' || p.id === 'low') && html`<${Icon} name="signal-high" class="task-priority-scale" />`}
    <${Icon} name=${p.icon} />
    <span class="sr-only">${p.label} priority</span>
  </span>`;
}

// A finished task has already handed its schedule to the next one, so only open tasks show it.
const repeats = (task) => Boolean(task.repeat && REPEAT_BY_ID[task.repeat] && task.status !== 'done');

function RepeatIcon({ task }) {
  if (!repeats(task)) return null;
  const label = `Repeats ${REPEAT_BY_ID[task.repeat].label.toLowerCase()}`;
  return html`<span class="task-repeat" role="img" aria-label=${label} title=${label}><${Icon} name="repeat" size=${14} /></span>`;
}

// A finished task is never late, so its date stays quiet.
function Due({ task, icon = false }) {
  if (!task.due) return html`<${RepeatIcon} task=${task} />`;
  const { label, tone } = formatDue(task.due);
  return html`<span class="task-due">
    <span class=${cx('task-due', task.status !== 'done' && `tone-${tone}`)} title=${`Due ${formatDate(task.due, { weekday: true })}`}>
      ${icon && html`<${Icon} name="calendar" size=${14} />`}
      <span>${label}</span>
    </span>
    <${RepeatIcon} task=${task} />
  </span>`;
}

function FileCount({ task }) {
  const n = filesOf(task).length;
  if (!n) return null;
  return html`<span class="board-card-stat" title=${plural(n, 'attachment')}><${Icon} name="paperclip" size=${14} /><span class="mono">${n}</span></span>`;
}

const drafts = new Map(); // quick-add text survives switching views and screens

// Closed it is an "Add task" button; open it is an input that stays open between entries.
function QuickAdd({ draftKey, onAdd, startOpen = false, openSignal = 0, class: cls }) {
  const [text, setText] = useState(() => drafts.get(draftKey) || '');
  const [opened, setOpened] = useState(Boolean(text));
  const input = useRef(null);
  const wantsFocus = useRef(false);
  const open = opened || startOpen;

  const update = (value) => {
    setText(value);
    if (value) drafts.set(draftKey, value);
    else drafts.delete(draftKey);
  };
  const start = () => {
    wantsFocus.current = true;
    setOpened(true);
    if (input.current) input.current.focus();
  };
  useEffect(() => {
    if (openSignal) start();
  }, [openSignal]);
  useLayoutEffect(() => {
    if (open && wantsFocus.current && input.current) {
      wantsFocus.current = false;
      input.current.focus();
    }
  });

  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      const title = text.trim();
      if (!title) return;
      setOpened(true);
      update('');
      onAdd(title);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      update('');
      setOpened(false);
      e.currentTarget.blur();
    }
  };

  if (!open) {
    return html`<button type="button" class=${cx('task-add', cls)} onClick=${start}>
      <${Icon} name="plus" />
      <span>Add task</span>
    </button>`;
  }
  return html`<div class=${cx('task-add', 'is-open', cls)}>
    <${Icon} name="plus" />
    <input
      ref=${input}
      class="task-add-input"
      placeholder="Task title"
      aria-label="Task title"
      maxlength=${TITLE_MAX}
      value=${text}
      onInput=${(e) => update(e.target.value)}
      onKeyDown=${onKeyDown}
      onBlur=${() => !text.trim() && setOpened(false)}
    />
  </div>`;
}

/* ---------------------------------------------------------------- Project page */

export function ProjectPage({ projectId }) {
  const d = useDb('tasks', 'projects', 'members');
  const project = d.maps.projects.get(projectId);
  const viewKey = `runway.project-view.${projectId}`;
  const [view, setView] = useState(() => (readPref(viewKey, 'board') === 'list' ? 'list' : 'board'));
  const [who, setWho] = useState('all');

  const tasks = useMemo(() => d.tasks.filter((t) => t.projectId === projectId), [d.tasks, projectId]);
  const groups = useMemo(() => {
    const out = Object.fromEntries(STATUSES.map((s) => [s.id, []]));
    for (const t of tasks) if (who === 'all' || t.assignee === who) out[statusOf(t)].push(t);
    out.done.sort(byCompleted);
    return out;
  }, [tasks, who]);

  if (!project) return html`<${Settled}><${MissingProject} /><//>`;
  if (project.archived) return html`<${ArchivedProject} project=${project} />`;

  const me = myEmail();
  const open = tasks.reduce((n, t) => n + (t.status !== 'done' ? 1 : 0), 0);
  const people = peopleFilter(d.members, me);
  const shown = STATUSES.reduce((n, s) => n + groups[s.id].length, 0);
  const note = !tasks.length ? 'empty' : !shown ? 'filtered' : null;

  // A task added while the list is filtered to one person belongs to that person, otherwise it would vanish.
  const add = (status, title) => {
    const last = groups[status][groups[status].length - 1];
    const fields = quickFields(title, { projectId, status, ...(who !== 'all' && { assignee: who }) });
    if (last && status !== 'done') fields.order = Math.max(Date.now(), orderOf(last) + 1);
    return createTask(fields);
  };

  const View = view === 'list' ? ProjectList : ProjectBoard;
  return html`<${Page}
    class="task-project"
    flush=${view === 'board'}
    lead=${html`<span class="dot" style=${`background:${colorVar(project.color)}`} />`}
    title=${html`<${ProjectName} key=${projectId} project=${project} />`}
    meta=${`${open} open${project.description ? ` · ${project.description}` : ''}`}
    tabs=${html`<${Tabs}
      class="task-views"
      value=${view}
      onChange=${(v) => (setView(v), writePref(viewKey, v))}
      tabs=${[{ id: 'board', label: 'Board', icon: 'columns-3' }, { id: 'list', label: 'List', icon: 'list' }]}
    />`}
    actions=${html`<${Select} value=${who} options=${people} onChange=${setWho} variant="ghost" align="end" label="Filter by assignee" class="task-filter" />
      <${Button} variant="primary" icon="plus" class="task-new" onClick=${() => openNewTask({ projectId, ...(who !== 'all' && { assignee: who }) })}>New task<//>
      <${IconButton} icon="ellipsis" label="Project options" aria-haspopup="menu" onClick=${(e) => projectMenu(e.currentTarget, project)} />`}
  >
    <${View} projectId=${projectId} groups=${groups} note=${note} who=${who} onAdd=${add} />
  <//>`;
}

// Reads as the page title until it is clicked, then edits in the same place.
function ProjectName({ project }) {
  const [editing, setEditing] = useState(false);
  const root = useRef(null);
  const refocus = useRef(false); // Enter and Escape hand focus back to the title; clicking away does not
  useLayoutEffect(() => {
    if (editing) root.current.querySelector('textarea').select();
    else if (refocus.current) root.current.querySelector('button').focus({ preventScroll: true });
    refocus.current = false;
  }, [editing]);

  if (!editing) {
    return html`<h1 class="page-title task-name" ref=${root}>
      <button type="button" class="task-name-open truncate" onClick=${() => setEditing(true)}>${project.name}</button>
    </h1>`;
  }
  // focusout follows blur, so the new name is saved before the field goes away. The button this replaces
  // reports one too as it leaves, hence the check.
  return html`<h1
    class="page-title task-name is-editing"
    ref=${root}
    onKeyDownCapture=${(e) => (refocus.current = (e.key === 'Enter' && !e.isComposing) || e.key === 'Escape')}
    onfocusout=${(e) => e.target.tagName === 'TEXTAREA' && setEditing(false)}
  >
    <${InlineEdit} value=${project.name} label="Project name" maxLength=${60} autoFocus onCommit=${(name) => name && saveProject(project.id, { name })} />
  </h1>`;
}

function projectMenu(anchor, project) {
  const { id } = project;
  openMenu(
    anchor,
    [
      {
        label: 'Rename',
        icon: 'pencil',
        onSelect: async () => {
          const name = await promptDialog({ title: 'Rename project', label: 'Name', value: project.name });
          if (name && name !== project.name) saveProject(id, { name });
        },
      },
      {
        label: 'Change color',
        dot: colorVar(project.color),
        onSelect: () =>
          openMenu(
            anchor.getBoundingClientRect(), // a plain position: the element itself still belongs to the menu that is closing
            PROJECT_COLORS.map((c) => ({ label: c[0].toUpperCase() + c.slice(1), dot: colorVar(c), checked: c === project.color, onSelect: () => saveProject(id, { color: c }) })),
            { align: 'end' },
          ),
      },
      {
        label: 'Edit description',
        icon: 'align-left',
        onSelect: () => showOverlay((close) => html`<${DescriptionDialog} project=${project} close=${close} />`),
      },
      { divider: true },
      {
        label: 'Archive project',
        icon: 'archive',
        onSelect: async () => {
          const ok = await confirmDialog({ title: `Archive ${project.name}`, text: 'It leaves the sidebar and its tasks are kept. You can restore it from this page.', confirmLabel: 'Archive', danger: false });
          if (!ok) return;
          saveProject(id, { archived: true });
          toast('Project archived', { action: { label: 'Undo', onClick: () => saveProject(id, { archived: false }) } });
        },
      },
    ],
    { align: 'end' },
  );
}

function DescriptionDialog({ project, close }) {
  const [text, setText] = useState(project.description || '');
  const submit = () => {
    const next = text.trim();
    if (next !== (project.description || '')) saveProject(project.id, { description: next });
    close();
  };
  return html`<${Modal}
    title="Project description"
    close=${close}
    onSubmit=${submit}
    footer=${html`<${Button} variant="ghost" onClick=${close}>Cancel<//><${Button} variant="primary" type="submit">Save<//>`}
  >
    <${AutoTextarea} value=${text} minRows=${3} data-autofocus aria-label="Description" onInput=${(e) => setText(e.target.value)} onKeyDown=${submitOnModEnter(submit)} />
  <//>`;
}

function MissingProject() {
  const first = activeProjects()[0];
  return html`<${Page} title="Project">
    <${Empty}
      icon="folder"
      title="This project does not exist"
      text="It may have been removed, or the link is incomplete"
      action=${first ? html`<${Button} onClick=${() => nav(`/projects/${first.id}`)}>Open ${first.name}<//>` : html`<${Button} onClick=${openNewProject}>New project<//>`}
    />
  <//>`;
}

function ArchivedProject({ project }) {
  return html`<${Page} lead=${html`<span class="dot" style=${`background:${colorVar(project.color)}`} />`} title=${project.name} meta="Archived">
    <${Empty}
      icon="archive"
      title="This project is archived"
      text="Its tasks are kept. Restore it to keep working on them"
      action=${html`<div class="row">
        <${Button} variant="primary" onClick=${() => saveProject(project.id, { archived: false })}>Restore project<//>
        <${Button} onClick=${() => nav('/tasks')}>Tasks<//>
      </div>`}
    />
  <//>`;
}

function GroupNote({ note, who }) {
  if (note === 'empty') {
    return html`<div class="task-note">
      <p class="task-note-title">No tasks yet</p>
      <p>Write the first one below. Enter adds it and keeps the line open for the next</p>
    </div>`;
  }
  return html`<p class="task-note">${who === myEmail() ? 'Nothing here is assigned to you' : `Nothing here is assigned to ${firstName(memberName(who))}`}</p>`;
}

/* ---------------------------------------------------------------- Board */

const BoardCard = memoTask(({ task }) => {
  const labels = labelsOf(task);
  const total = checklistOf(task).length;
  const hasPriority = task.priority && task.priority !== 'none';
  const hasFoot = hasPriority || task.due || repeats(task) || total > 0 || task.commentCount > 0 || filesOf(task).length > 0 || task.assignee;
  return html`<div class=${cx('board-card', task.status === 'done' && 'is-done')} data-task=${task.id} draggable="true" role="button" tabindex="0">
    <p class="board-card-title">${task.title || 'Untitled'}</p>
    ${labels.length > 0 && html`<div class="board-card-tags">${labels.map((l) => html`<span class="tag truncate" key=${l}>${l}</span>`)}</div>`}
    ${hasFoot &&
    html`<div class="board-card-foot">
      <${PriorityIcon} id=${task.priority} />
      <${Due} task=${task} icon />
      ${total > 0 &&
      html`<span class="board-card-stat" title="Checklist"><${Icon} name="list-checks" size=${14} /><span class="mono">${doneCount(task)}/${total}</span></span>`}
      ${task.commentCount > 0 &&
      html`<span class="board-card-stat" title=${plural(task.commentCount, 'comment')}><${Icon} name="message-square" size=${14} /><span class="mono">${task.commentCount}</span></span>`}
      <${FileCount} task=${task} />
      ${task.assignee && html`<${Avatar} email=${task.assignee} size=${20} class="board-card-who" />`}
    </div>`}
  </div>`;
});

function ProjectBoard({ projectId, groups, note, who, onAdd }) {
  const root = useRef(null);
  const drag = useRef(null); // id of the card being dragged
  const latest = useRef(groups);
  latest.current = groups;

  const clearMarks = () => root.current?.querySelectorAll('.is-over').forEach((el) => el.classList.remove('is-over'));
  const endDrag = () => {
    drag.current = null;
    clearMarks();
    root.current?.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
  };

  // Where a card would land: { column, status, index, line }. index counts cards other than the dragged one.
  // Returns move: false when letting go here would change nothing.
  const locate = (e) => {
    const column = e.target.closest?.('[data-column]');
    const task = db.maps.tasks.get(drag.current);
    if (!column || !task) return null;
    const status = column.dataset.column;
    const same = statusOf(task) === status;
    // Done is ordered by completion time, so a card dropped there always lands on top.
    if (status === 'done') return { column, status, index: 0, line: 1, move: !same };
    const list = column.querySelector('.board-list');
    const cards = Array.from(list.querySelectorAll('.board-card')).filter((el) => el.dataset.task !== task.id);
    const y = e.clientY - list.getBoundingClientRect().top + list.scrollTop;
    let lo = 0;
    let hi = cards.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (y < cards[mid].offsetTop + cards[mid].offsetHeight / 2) hi = mid;
      else lo = mid + 1;
    }
    const prev = cards[lo - 1];
    const line = prev ? prev.offsetTop + prev.offsetHeight + 3 : 1;
    const from = same ? latest.current[status].findIndex((t) => t.id === task.id) : -1;
    return { column, status, index: lo, line, move: from !== lo };
  };

  const onDragStart = (e) => {
    const card = e.target.closest?.('.board-card');
    if (!card) return;
    drag.current = card.dataset.task;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(DRAG_TYPE, card.dataset.task);
    // After this tick, so the picture under the pointer keeps full strength.
    setTimeout(() => drag.current && card.classList.add('is-dragging'), 0);
  };
  const onDragOver = (e) => {
    if (!drag.current || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const spot = locate(e);
    const column = spot && spot.move ? spot.column : null;
    root.current.querySelectorAll('.is-over').forEach((el) => el !== column && el.classList.remove('is-over'));
    if (!column) return;
    column.querySelector('.board-drop').style.transform = `translateY(${spot.line}px)`;
    column.classList.add('is-over');
  };
  const onDrop = (e) => {
    if (!drag.current) return;
    e.preventDefault();
    const id = drag.current;
    const spot = locate(e);
    endDrag();
    if (spot && spot.move) moveTask(id, projectId, spot.status, latest.current[spot.status].filter((t) => t.id !== id), spot.index);
  };
  const onDragLeave = (e) => {
    if (!e.relatedTarget || !root.current.contains(e.relatedTarget)) clearMarks();
  };

  const onClick = (e) => {
    const card = e.target.closest('.board-card');
    if (card) openTask(card.dataset.task);
  };
  const onKeyDown = (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('board-card')) {
      e.preventDefault();
      openTask(e.target.dataset.task);
    }
  };

  return html`<div
    ref=${root}
    class="board"
    onClick=${onClick}
    onKeyDown=${onKeyDown}
    onDragStart=${onDragStart}
    onDragOver=${onDragOver}
    onDragLeave=${onDragLeave}
    onDrop=${onDrop}
    onDragEnd=${endDrag}
  >
    ${STATUSES.map((s) => html`<${BoardColumn} key=${s.id} status=${s} tasks=${groups[s.id]} projectId=${projectId} note=${s.id === 'todo' ? note : null} who=${who} onAdd=${onAdd} />`)}
  </div>`;
}

// Write the new status and position. `list` is what the person sees in that column, without the moved task.
function moveTask(id, projectId, status, list, index) {
  if (status === 'done') return save(id, { status });
  const at = (t) => (t ? { order: orderOf(t) } : null);
  const before = at(list[index - 1]);
  const after = at(list[index]);
  let order = orderBetween(before, after);
  if (before && after && !(before.order < order && order < after.order)) {
    // No room left between the neighbours: step past the first one and nudge along whatever is in the way.
    order = before.order + 1;
    let last = order;
    const rest = db.tasks.filter((t) => t.projectId === projectId && statusOf(t) === status && t.id !== id);
    for (const t of rest.slice(rest.findIndex((t) => t.id === list[index].id))) {
      if (orderOf(t) > last) break;
      last += 1;
      save(t.id, { order: last });
    }
  }
  return save(id, { status, order });
}

function BoardColumn({ status, tasks, projectId, note, who, onAdd }) {
  const [all, setAll] = useState(false);
  const [signal, setSignal] = useState(0);
  const list = useRef(null);
  const added = useRef(null);
  const isDone = status.id === 'done';
  const rows = isDone && !all ? tasks.slice(0, DONE_LIMIT) : tasks;

  useLayoutEffect(() => {
    if (!added.current) return;
    const el = list.current.querySelector(`[data-task="${added.current}"]`);
    if (!el) return;
    added.current = null;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tasks]);

  return html`<section class="board-column" data-column=${status.id} aria-label=${status.label}>
    <header class="board-head">
      <${Icon} name=${status.icon} />
      <h2 class="board-head-title">${status.label}</h2>
      <span class="count">${tasks.length}</span>
      <${IconButton} icon="plus" label=${`Add task to ${status.label}`} size="sm" class="board-head-add" onClick=${() => setSignal((n) => n + 1)} />
    </header>
    <div class="board-list" ref=${list}>
      ${rows.map((t) => html`<${BoardCard} key=${t.id} task=${t} today=${todayStr()} person=${personKey(t.assignee)} />`)}
      ${note && html`<${GroupNote} note=${note} who=${who} />`}
      ${rows.length < tasks.length && html`<button type="button" class="task-more" onClick=${() => setAll(true)}>Show all <span class="mono">${tasks.length}</span></button>`}
      <div class="board-drop" />
    </div>
    <${QuickAdd} class="board-add" draftKey=${`${projectId}:${status.id}`} startOpen=${note === 'empty'} openSignal=${signal} onAdd=${(title) => (added.current = onAdd(status.id, title))} />
  </section>`;
}

// Options for narrowing a list of tasks to one person.
const peopleFilter = (members, me) => [
  { value: 'all', label: 'Everyone', icon: 'users' },
  { value: me, label: 'Me', avatar: me },
  ...members.filter((m) => m.id !== me).map((m) => ({ value: m.id, label: m.name, avatar: m.id })),
];

/* ---------------------------------------------------------------- Rows, shared by the project list and Tasks */

const TaskRow = memoTask(({ task, project, showWho, onToggle }) => {
  const done = task.status === 'done';
  const labels = labelsOf(task);
  return html`<li class=${cx('task-row', project !== undefined && 'has-project', showWho && 'has-who', done && 'is-done')} data-task=${task.id}>
    <${Check} checked=${done} label=${done ? 'Mark as not done' : 'Mark complete'} disabled=${!canEditTask(task)} onChange=${() => onToggle(task.id)} />
    <span class="task-row-main">
      <button type="button" class="task-row-title truncate" onClick=${() => openTask(task.id)}>${task.title || 'Untitled'}</button>
      <${FileCount} task=${task} />
    </span>
    ${project !== undefined
      ? html`<${ProjectCell} info=${project} />${showWho && html`<span class="task-row-who">${task.assignee && html`<${Avatar} email=${task.assignee} size=${20} />`}</span>`}`
      : html`<span class="task-row-tags">
            ${labels.slice(0, 2).map((l) => html`<span class="tag truncate" key=${l}>${l}</span>`)}
            ${labels.length > 2 && html`<span class="count" title=${labels.slice(2).join(', ')}>+${labels.length - 2}</span>`}
          </span>
          <span class="task-row-who">${task.assignee && html`<${Avatar} email=${task.assignee} size=${20} />`}</span>`}
    <span class="task-row-due"><${Due} task=${task} /></span>
    <span class="task-row-priority"><${PriorityIcon} id=${task.priority} /></span>
  </li>`;
});

// info is 'color|name', a string so the memoized row can compare it.
function ProjectCell({ info }) {
  const cut = info.indexOf('|');
  const name = info.slice(cut + 1);
  return html`<span class="task-row-project" title=${name}>
    ${name && html`<span class="dot" style=${`background:${colorVar(info.slice(0, cut))}`} />`}
    <span class="truncate">${name}</span>
  </span>`;
}

const toggleDone = (id) => {
  const task = db.maps.tasks.get(id);
  if (task) save(id, { status: task.status === 'done' ? 'todo' : 'done' });
};

/* ---------------------------------------------------------------- Project list */

function ProjectList({ projectId, groups, note, who, onAdd }) {
  return html`<div class="task-list">
    ${STATUSES.map((s) => html`<${ListGroup} key=${s.id} status=${s} tasks=${groups[s.id]} projectId=${projectId} note=${s.id === 'todo' ? note : null} who=${who} onAdd=${onAdd} />`)}
  </div>`;
}

function ListGroup({ status, tasks, projectId, note, who, onAdd }) {
  const [open, setOpen] = useState(true);
  const [all, setAll] = useState(false);
  const rows = status.id === 'done' && !all ? tasks.slice(0, DONE_LIMIT) : tasks;
  return html`<section class="task-group" aria-label=${status.label}>
    <button type="button" class="task-group-head" aria-expanded=${open ? 'true' : 'false'} onClick=${() => setOpen(!open)}>
      <${Icon} name="chevron-right" class=${cx('task-group-chevron', open && 'is-open')} />
      <${Icon} name=${status.icon} />
      <span>${status.label}</span>
      <span class="count">${tasks.length}</span>
    </button>
    ${open &&
    html`${note && html`<${GroupNote} note=${note} who=${who} />`}
      <ul>
        ${rows.map((t) => html`<${TaskRow} key=${t.id} task=${t} today=${todayStr()} person=${personKey(t.assignee)} onToggle=${toggleDone} />`)}
      </ul>
      ${rows.length < tasks.length && html`<button type="button" class="task-more" onClick=${() => setAll(true)}>Show all <span class="mono">${tasks.length}</span></button>`}
      <${QuickAdd} class="task-list-add" draftKey=${`${projectId}:${status.id}`} startOpen=${note === 'empty'} onAdd=${(title) => onAdd(status.id, title)} />`}
  </section>`;
}

/* ---------------------------------------------------------------- Tasks */

const MY_GROUPS = [
  { id: 'overdue', label: 'Overdue' },
  { id: 'today', label: 'Today' },
  { id: 'week', label: 'This week' },
  { id: 'later', label: 'Later' },
  { id: 'none', label: 'No date' },
];

function dueBucket(due, today) {
  if (!due) return 'none';
  const n = diffDays(due, today);
  return n < 0 ? 'overdue' : n === 0 ? 'today' : n <= 7 ? 'week' : 'later';
}

// Finishing a task here makes it leave the list, so offer the way back to the status it had.
function toggleMine(id) {
  const task = db.maps.tasks.get(id);
  if (!task) return;
  const { status } = task;
  if (status === 'done') return save(id, { status: 'todo' });
  save(id, { status: 'done' });
  // A repeating task gets its own word (with Undo) from the app shell when the next one is lined up.
  if (task.repeat && !task.repeatNextId) return;
  toast('Task completed', { action: { label: 'Undo', onClick: () => save(id, { status }) } });
}

const WHO_KEY = 'runway.tasks.who';
const readWho = () => {
  try {
    return localStorage.getItem(WHO_KEY) || 'all';
  } catch {
    return 'all';
  }
};

// Members see their own tasks. CTO, CEO and admins see everyone's and can narrow to one person.
export function MyTasksPage() {
  const d = useDb('tasks', 'projects', 'members', 'me');
  const [showDone, setShowDone] = useState(false);
  const [picked, setPicked] = useState(readWho);
  const me = myEmail();
  const today = todayStr();
  const manager = canManage();
  const who = !manager ? me : picked === 'all' || d.maps.members.has(picked) ? picked : 'all';
  const everyone = who === 'all';
  const setWho = (value) => {
    setPicked(value);
    try {
      localStorage.setItem(WHO_KEY, value);
    } catch {}
  };

  const { groups, open } = useMemo(() => {
    const buckets = Object.fromEntries(MY_GROUPS.map((g) => [g.id, []]));
    const done = [];
    let n = 0;
    for (const t of d.tasks) {
      if (!everyone && t.assignee !== who) continue;
      if (t.status === 'done') done.push(t);
      else {
        buckets[dueBucket(t.due, today)].push(t);
        n++;
      }
    }
    for (const g of MY_GROUPS) buckets[g.id].sort((a, b) => rankOf(a) - rankOf(b) || String(a.due || '').localeCompare(String(b.due || '')));
    const out = MY_GROUPS.map((g) => ({ ...g, tasks: buckets[g.id] })).filter((g) => g.tasks.length);
    if (showDone) out.push({ id: 'done', label: 'Completed', tasks: done.sort(byCompleted).slice(0, COMPLETED_LIMIT) });
    return { groups: out, open: n };
  }, [d.tasks, who, today, showDone]);

  const info = (t) => {
    const p = d.maps.projects.get(t.projectId);
    return p ? `${p.color}|${p.name}` : '|';
  };

  return html`<${Page}
    narrow
    title="Tasks"
    meta=${`${open} open`}
    actions=${html`${manager && html`<${Select} value=${who} options=${peopleFilter(d.members, me)} onChange=${setWho} variant="ghost" align="end" label="Filter by assignee" class="task-filter" />`}<${Button} variant="ghost" aria-pressed=${showDone ? 'true' : 'false'} onClick=${() => setShowDone(!showDone)}>${showDone ? 'Hide completed' : 'Show completed'}<//>`}
  >
    <div class="task-list">
      <${MyQuickAdd} who=${everyone ? me : who} manager=${manager} />
      ${!open &&
      (everyone
        ? html`<${Empty} icon="circle-check" title="No open tasks" text="Add one above. End it with @name to give it to someone" />`
        : who === me
          ? html`<${Empty} icon="circle-check" title="Nothing assigned to you" text="Tasks appear here when someone assigns them to you, or when you add one above" />`
          : html`<${Empty} icon="circle-check" title=${`Nothing assigned to ${firstName(memberName(who))}`} text="Add a task for them above" />`)}
      ${groups.map(
        (g) => html`<section class="task-group" key=${g.id} aria-label=${g.label}>
          <h2 class="task-group-head is-static"><span>${g.label}</span><span class="count">${g.tasks.length}</span></h2>
          <ul>
            ${g.tasks.map((t) => html`<${TaskRow} key=${t.id} task=${t} project=${info(t)} today=${today} showWho=${everyone} person=${everyone ? personKey(t.assignee) : undefined} onToggle=${toggleMine} />`)}
          </ul>
          ${!g.tasks.length && html`<p class="task-note">Nothing completed yet</p>`}
        </section>`,
      )}
    </div>
  <//>`;
}

function MyQuickAdd({ who, manager }) {
  const [text, setText] = useState(() => drafts.get('mine') || '');
  const [chosen, setChosen] = useState(null);
  const options = projectOptions();
  const projectId = options.some((o) => o.value === chosen) ? chosen : options[0]?.value;

  const update = (value) => {
    setText(value);
    if (value) drafts.set('mine', value);
    else drafts.delete('mine');
  };
  const submit = (e) => {
    e.preventDefault();
    const title = text.trim();
    if (!title) return;
    if (!projectId) return askForProject();
    const id = createTask(quickFields(title, { projectId, assignee: who }));
    update('');
    toast('Task added', { action: { label: 'Open', onClick: () => openTask(id) } });
  };
  const hint = who !== myEmail() ? `Add a task for ${firstName(memberName(who))}` : manager ? 'Add a task' : 'Add a task for yourself';
  return html`<form class="card task-mine-add" onSubmit=${submit}>
    <${Icon} name="plus" />
    <input class="task-add-input" placeholder=${hint} aria-label=${hint} maxlength=${TITLE_MAX} value=${text} onInput=${(e) => update(e.target.value)} />
    ${options.length > 0 && html`<${Select} value=${projectId} options=${options} onChange=${setChosen} variant="ghost" align="end" label="Project" />`}
  </form>`;
}

/* ---------------------------------------------------------------- Task drawer */

const close = () => closeTask();

export function TaskDrawer({ taskId }) {
  const d = useDb('tasks', 'projects', 'members');
  const task = d.maps.tasks.get(taskId);
  const root = useRef(null);
  const [dropping, setDropping] = useState(false);
  const ownDrag = useRef(false); // something in the drawer is being dragged: a thumbnail, a link, selected text
  const exists = Boolean(task);

  useEffect(() => {
    if (!exists) return;
    const onPaste = (e) => {
      if (e.defaultPrevented || document.querySelector('.modal-backdrop')) return;
      const files = filesFromEvent(e);
      if (!files.length) return;
      // Spreadsheets and word processors put a picture of the copied text beside the text itself: in a field, the text wins.
      const { types } = e.clipboardData;
      if (types.includes('text/html') && types.includes('text/plain') && e.target.closest?.('input, textarea')) return;
      e.preventDefault();
      attachFiles(taskId, files);
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [taskId, exists]);

  const carriesFiles = (e) => exists && !ownDrag.current && Boolean(e.dataTransfer?.types.includes('Files'));
  const onDragOver = (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setDropping(true);
  };
  const onDragLeave = (e) => {
    if (!e.relatedTarget || !root.current.contains(e.relatedTarget)) setDropping(false);
  };
  const onDrop = (e) => {
    setDropping(false);
    if (!carriesFiles(e)) return;
    e.preventDefault();
    attachFiles(taskId, filesFromEvent(e));
  };

  useLayoutEffect(() => {
    const cameFrom = document.activeElement;
    if (root.current) root.current.focus({ preventScroll: true });
    return () => {
      // Closing by any route (Escape, backdrop, browser back) commits the field being edited first.
      const el = document.activeElement;
      if (root.current && root.current.contains(el)) el.blur();
      if (cameFrom && cameFrom !== document.body && document.contains(cameFrom)) cameFrom.focus({ preventScroll: true });
    };
  }, []);

  return html`<${Drawer} close=${close} label=${task ? task.title : 'Task'} class="task-drawer">
    <div
      class=${cx('task-drawer-root', dropping && 'is-dropping')}
      ref=${root}
      tabindex="-1"
      onDragStart=${() => (ownDrag.current = true)}
      onDragEnd=${() => (ownDrag.current = false)}
      onDragEnter=${onDragOver}
      onDragOver=${onDragOver}
      onDragLeave=${onDragLeave}
      onDrop=${onDrop}
    >
      ${task ? html`<${TaskDetail} task=${task} />` : html`<${Settled}><${MissingTask} /><//>`}
    </div>
  <//>`;
}

function MissingTask() {
  return html`<${Empty} class="task-missing" icon="square-check" title="This task no longer exists" text="Someone may have deleted it" action=${html`<${Button} onClick=${close}>Close<//>`} />`;
}

async function removeTask(id) {
  const removing = deleteTask(id);
  closeTask();
  try {
    const removed = await removing;
    if (removed) toast('Task deleted', { action: { label: 'Undo', onClick: () => restoreTask(removed).catch(() => {}) } });
  } catch {
    /* the store reports it */
  }
}

// Escape leaves the field and keeps what was typed, rather than discarding it.
const keepOnEscape = (e) => {
  if (e.key !== 'Escape' || e.target.tagName !== 'TEXTAREA') return;
  e.preventDefault();
  e.stopPropagation();
  e.target.blur();
};

function TaskDetail({ task }) {
  const { id } = task;
  const done = task.status === 'done';
  const body = useRef(null);
  const set = (patch) => save(id, patch);
  const created = member(task.createdBy);
  // Members can read and comment on any task, and change their own.
  const editable = canEditTask(task);
  const locked = editable ? undefined : true;

  const copyLink = async () => {
    await copyText(location.href);
    toast('Link copied');
  };
  const menu = (e) =>
    openMenu(
      e.currentTarget,
      [
        { label: 'Attach file', icon: 'paperclip', onSelect: () => pickFiles().then((files) => attachFiles(id, files)) },
        { divider: true },
        { label: 'Delete task', icon: 'trash-2', danger: true, onSelect: () => removeTask(id) },
      ],
      { align: 'end' },
    );

  return html`
    <header class="task-bar">
      <div class="grow" inert=${locked}>
        <${Select} value=${task.projectId} options=${projectOptions(task.projectId)} onChange=${(projectId) => set({ projectId })} variant="ghost" placeholder="No project" label="Project" class="task-bar-project" />
      </div>
      ${editable &&
      html`<${Button} size="sm" icon=${done ? 'circle-check' : 'check'} class=${cx('task-complete', done && 'is-done')} aria-pressed=${done ? 'true' : 'false'} onClick=${() => toggleDone(id)}>
        ${done ? 'Completed' : 'Mark complete'}
      <//>`}
      <div class="task-bar-tools">
        <${IconButton} icon="link" label="Copy link" onClick=${copyLink} />
        ${editable && html`<${IconButton} icon="ellipsis" label="Task options" aria-haspopup="menu" onClick=${menu} />`}
        <${IconButton} icon="x" label="Close" onClick=${close} />
      </div>
    </header>
    <div class="task-body" ref=${body}>
      <div onKeyDownCapture=${keepOnEscape} inert=${locked}>
        <${InlineEdit} class="task-title" value=${task.title} label="Title" placeholder="Task title" maxLength=${TITLE_MAX} onCommit=${(title) => title && set({ title })} />
      </div>

      <div class="task-props" inert=${locked}>
        <span class="task-prop-label">Status</span>
        <div><${Select} variant="ghost" label="Status" value=${statusOf(task)} options=${statusOptions} onChange=${(status) => set({ status })} /></div>
        <span class="task-prop-label">Assignee</span>
        <div><${MemberSelect} variant="ghost" class=${!task.assignee && 'is-empty'} value=${task.assignee} onChange=${(assignee) => set({ assignee })} /></div>
        <span class="task-prop-label">Due date</span>
        <div><${DateField} variant="ghost" label="Due date" value=${task.due} showTone=${!done} onChange=${(due) => set({ due })} /></div>
        <span class="task-prop-label">Repeat</span>
        <div><${Select} variant="ghost" label="Repeat" value=${task.repeat || ''} options=${repeatOptions} onChange=${(repeat) => set({ repeat: repeat || null })} class=${!task.repeat && 'is-empty'} /></div>
        <span class="task-prop-label">Priority</span>
        <div><${Select} variant="ghost" label="Priority" value=${task.priority || 'none'} options=${priorityOptions} onChange=${(priority) => set({ priority })} class=${(!task.priority || task.priority === 'none') && 'is-empty'} /></div>
        <span class="task-prop-label">Labels</span>
        <${Labels} task=${task} />
      </div>

      <section class="task-section" onKeyDownCapture=${keepOnEscape} inert=${locked}>
        <h3 class="section-title">Description</h3>
        <${InlineEdit} class="task-description" multiline value=${task.description} placeholder="Add a description" label="Description" onCommit=${(description) => set({ description })} />
      </section>

      <div inert=${locked}><${Checklist} task=${task} /></div>
      <${Attachments} task=${task} editable=${editable} />
      <${Comments} taskId=${id} scroller=${body} />

      <p class="task-meta">
        Created by ${firstName(created.name) || 'a former member'} · ${formatDate(toDateStr(new Date(task.createdAt)))}${!editable && ' · Only the assignee or an admin can change it'}
        <span>${updatedText(task.updatedAt)}</span>
      </p>
    </div>
    <div class="task-composer">
      <${Composer} draftKey=${`task:${id}`} placeholder="Comment" onSubmit=${(text) => addComment(id, text)} />
    </div>`;
}

function updatedText(ts) {
  const ago = timeAgo(ts);
  if (!ago) return '';
  if (ago === 'now') return 'Updated just now';
  if (/^\d+[mh]$/.test(ago)) return `Updated ${ago} ago`;
  return `Updated ${ago === 'Yesterday' ? 'yesterday' : ago}`;
}

/* Labels */

const cleanLabel = (s) => String(s).trim().replace(/\s+/g, ' ').slice(0, 32);
const sameLabel = (a, b) => a.toLowerCase() === b.toLowerCase();

function toggleLabel(taskId, label) {
  const task = db.maps.tasks.get(taskId);
  if (!task) return;
  const labels = labelsOf(task);
  save(taskId, { labels: labels.some((l) => sameLabel(l, label)) ? labels.filter((l) => !sameLabel(l, label)) : [...labels, label] });
}

function Labels({ task }) {
  const labels = labelsOf(task);
  const pick = (e) => {
    const anchor = e.currentTarget;
    openPopover(anchor, (done) => html`<${LabelPicker} taskId=${task.id} close=${() => (done(), document.contains(anchor) && anchor.focus())} />`);
  };
  return html`<div class="task-labels">
    ${labels.map(
      (l) => html`<span class="tag task-label" key=${l}>
        <span class="truncate">${l}</span>
        <button type="button" class="task-label-remove" aria-label=${`Remove label ${l}`} title="Remove" onClick=${() => toggleLabel(task.id, l)}><${Icon} name="x" size=${12} /></button>
      </span>`,
    )}
    <button type="button" class="task-label-add" onClick=${pick} aria-haspopup="dialog"><${Icon} name="plus" size=${14} /><span>${labels.length ? 'Add' : 'Add label'}</span></button>
  </div>`;
}

function LabelPicker({ taskId, close: done }) {
  const d = useDb('tasks');
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const root = useRef(null);
  const on = labelsOf(d.maps.tasks.get(taskId) || {});

  // Every label in use, most used first.
  const known = useMemo(() => {
    const counts = new Map();
    for (const t of d.tasks) for (const l of labelsOf(t)) counts.set(l, (counts.get(l) || 0) + 1);
    return Array.from(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([l]) => l);
  }, [d.tasks]);

  const typed = cleanLabel(query);
  const rows = known.filter((l) => matchScore(query, l) > 0).map((label) => ({ label }));
  if (typed && !known.some((l) => sameLabel(l, typed))) rows.push({ label: typed, create: true });
  const index = Math.min(active, rows.length - 1);

  useEffect(() => root.current.querySelector('input').focus({ preventScroll: true }), []);
  useEffect(() => root.current.querySelector('.menu-item.is-active')?.scrollIntoView({ block: 'nearest' }), [index]);

  const choose = (row) => {
    if (!row) return;
    toggleLabel(taskId, row.label);
    setQuery('');
    setActive(0);
    root.current.querySelector('input').focus({ preventScroll: true });
  };
  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (rows.length) setActive((index + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length);
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      // An exact name wins over a longer label that merely contains it.
      if (typed && index === 0) choose(rows.find((r) => sameLabel(r.label, typed)) || rows[0]);
      else choose(rows[index]);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      done();
    }
  };

  return html`<div ref=${root} class="menu task-label-menu" onKeyDown=${onKeyDown}>
    <div class="menu-search">
      <input class="menu-search-input" placeholder="Find or create" aria-label="Find or create a label" value=${query} onInput=${(e) => (setQuery(e.target.value), setActive(0))} />
    </div>
    <div class="menu-list">
      ${rows.map(
        (row, i) => html`<button type="button" key=${row.label} class=${cx('menu-item', i === index && 'is-active')} onMouseMove=${() => i !== index && setActive(i)} onClick=${() => choose(row)}>
          <span class="menu-icon"><${Icon} name=${row.create ? 'plus' : 'tag'} /></span>
          <span class="menu-label truncate">${row.create ? `Create “${row.label}”` : row.label}</span>
          ${on.some((l) => sameLabel(l, row.label)) && html`<${Icon} name="check" class="menu-check" />`}
        </button>`,
      )}
      ${!rows.length && html`<div class="menu-empty">Type a name and press Enter</div>`}
    </div>
  </div>`;
}

/* Checklist */

function Checklist({ task }) {
  const items = checklistOf(task);
  const [text, setText] = useState('');
  // The newest list we know of, including a write whose echo has not arrived yet.
  const latest = useRef(items);
  useLayoutEffect(() => {
    latest.current = items;
  }, [JSON.stringify(items)]);

  const write = (next) => {
    latest.current = next;
    save(task.id, { checklist: next });
  };
  const patch = (id, fields) => write(latest.current.map((i) => (i.id === id ? { ...i, ...fields } : i)));
  const remove = (id) => write(latest.current.filter((i) => i.id !== id));
  const add = () => {
    const value = text.trim();
    if (!value) return;
    setText('');
    write([...latest.current, { id: uid(8), text: value, done: false }]);
  };
  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      add();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.blur();
    }
  };

  return html`<section class="task-section">
    <h3 class="section-title task-section-head">
      Checklist
      ${items.length > 0 && html`<span class="task-progress">${doneCount(task)} of ${items.length}</span>`}
    </h3>
    <ul class="task-checklist" onKeyDownCapture=${keepOnEscape}>
      ${items.map(
        (i) => html`<li class=${cx('task-check', i.done && 'is-done')} key=${i.id}>
          <${Check} checked=${i.done} onChange=${(done) => patch(i.id, { done })} />
          <div class="grow"><${InlineEdit} value=${i.text} label="Checklist item" onCommit=${(value) => (value ? patch(i.id, { text: value }) : remove(i.id))} /></div>
          <${IconButton} icon="x" label="Remove item" size="sm" iconSize=${14} class="task-reveal" onClick=${() => remove(i.id)} />
        </li>`,
      )}
    </ul>
    <div class="task-check task-check-add">
      <${Icon} name="plus" />
      <input class="task-add-input" placeholder="Add item" aria-label="Add checklist item" value=${text} onInput=${(e) => setText(e.target.value)} onKeyDown=${onKeyDown} onBlur=${add} />
    </div>
  </section>`;
}

/* Attachments */

const uploads = new Map(); // taskId -> files on their way up; kept here so closing the drawer does not lose sight of them
const uploadViews = new Set();
let uploadQueue = Promise.resolve();

function setUploads(taskId, change) {
  const next = change(uploads.get(taskId) || []);
  if (next.length) uploads.set(taskId, next);
  else uploads.delete(taskId);
  for (const redraw of uploadViews) redraw();
}

// Files go up one after another, in the order they were added.
function attachFiles(taskId, files) {
  if (!files.length) return;
  if (!canEditTask(db.maps.tasks.get(taskId))) return void toast('Only the assignee or an admin can change this task');
  const rows = files.map((file) => ({ key: uid(8), name: file.name || 'file', size: file.size, at: Date.now(), progress: 0 }));
  setUploads(taskId, (list) => [...list, ...rows]);
  files.forEach((file, i) => {
    const { key } = rows[i];
    uploadQueue = uploadQueue.then(async () => {
      try {
        if (db.maps.tasks.has(taskId)) await attachToTask(taskId, file, (progress) => setUploads(taskId, (list) => list.map((u) => (u.key === key ? { ...u, progress } : u))));
      } catch (err) {
        toast(explainUploadError(err, file));
      }
      setUploads(taskId, (list) => list.filter((u) => u.key !== key));
    });
  });
}

function Attachments({ task, editable = true }) {
  const [, redraw] = useState(0);
  const root = useRef(null);
  const files = filesOf(task);
  // The stored file can show up a moment before its upload settles; never draw both.
  const pending = (uploads.get(task.id) || []).filter((u) => u.progress < 1 || !files.some((f) => f.name === u.name && f.size === u.size && f.at >= u.at));
  const newest = pending.length ? pending[pending.length - 1].key : null;

  useEffect(() => {
    const fn = () => redraw((n) => n + 1);
    uploadViews.add(fn);
    return () => uploadViews.delete(fn);
  }, []);
  // A file can be added from anywhere in the drawer, so show where it went.
  useLayoutEffect(() => {
    if (newest) root.current.scrollIntoView({ block: 'nearest' });
  }, [newest]);

  const remove = async (meta) => {
    const ok = await confirmDialog({ title: 'Remove this file', text: 'It is deleted for everyone and cannot be restored.', confirmLabel: 'Remove' });
    if (ok) Promise.resolve(removeTaskAttachment(task.id, meta)).catch(() => {});
  };

  if (!files.length && !pending.length) return null;
  return html`<section class="task-section" ref=${root}>
    <h3 class="section-title task-section-head">Attachments ${files.length > 0 && html`<span class="count">${files.length}</span>`}</h3>
    <${FileList} class="task-files" scope=${`tasks/${task.id}`} files=${files} pending=${pending} onRemove=${editable ? remove : undefined} />
  </section>`;
}

/* Comments */

function Comments({ taskId, scroller }) {
  const [comments, setComments] = useState(null);
  const count = useRef(null);
  const me = myEmail();
  useEffect(() => watchComments(taskId, setComments), [taskId]);

  // Follow new comments: always my own, and other people's when I am already reading the end.
  useLayoutEffect(() => {
    if (!comments) return;
    const el = scroller.current;
    const before = count.current;
    count.current = comments.length;
    if (before === null || comments.length <= before || !el) return;
    const newest = comments[comments.length - 1];
    const nearEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 200;
    if (newest.author === me || nearEnd) el.scrollTop = el.scrollHeight;
  }, [comments]);

  const remove = async (c) => {
    if (await confirmDialog({ title: 'Delete this comment', text: 'This cannot be undone.' })) deleteComment(taskId, c.id).catch(() => {});
  };

  if (!comments || !comments.length) return null;
  return html`<section class="task-section">
    <h3 class="section-title task-section-head">Comments <span class="count">${comments.length}</span></h3>
    <ul class="task-comments">
      ${comments.map(
        (c) => html`<li class="task-comment" key=${c.id}>
          <${Avatar} email=${c.author} size=${24} />
          <div class="grow">
            <div class="task-comment-head">
              <span class="task-comment-name truncate">${memberName(c.author)}</span>
              <span class="task-comment-time" title=${new Date(c.createdAt).toLocaleString()}>${timeAgo(c.createdAt)}</span>
              ${c.author === me && html`<${IconButton} icon="trash-2" label="Delete comment" size="sm" iconSize=${14} class="task-reveal" onClick=${() => remove(c)} />`}
            </div>
            <${RichText} text=${c.text} />
          </div>
        </li>`,
      )}
    </ul>
  </section>`;
}

/* ---------------------------------------------------------------- Create dialogs */

const submitOnModEnter = (submit) => (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    submit();
  }
};

async function askForProject() {
  const ok = await confirmDialog({ title: 'Create a project first', text: 'Every task lives in a project. Make one, then add tasks to it.', confirmLabel: 'New project', danger: false });
  if (ok) openNewProject();
}

let unsent = null; // text from a dialog dismissed by accident; Cancel clears it

export function openNewTask(defaults) {
  if (!activeProjects().length) return void askForProject();
  showOverlay((closeModal) => html`<${NewTask} defaults=${defaults || {}} close=${closeModal} />`);
}

function NewTask({ defaults, close: closeModal }) {
  const [form, setForm] = useState(() => {
    const projects = activeProjects();
    const kept = !defaults.title && !defaults.description ? unsent : null;
    return {
      title: defaults.title || kept?.title || '',
      description: defaults.description || kept?.description || '',
      projectId: projects.some((p) => p.id === defaults.projectId) ? defaults.projectId : projects[0]?.id,
      status: STATUS_BY_ID[defaults.status] ? defaults.status : 'todo',
      assignee: defaults.assignee || null,
      due: defaults.due || null,
      priority: 'none',
    };
  });
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const chosen = useRef(new Set()); // fields picked by hand, which shorthand in the title never overrides
  const choose = (patch) => {
    for (const key in patch) chosen.current.add(key);
    set(patch);
  };

  const dismiss = () => {
    unsent = form.title.trim() || form.description.trim() ? { title: form.title, description: form.description } : null;
    closeModal();
  };
  const cancel = () => {
    unsent = null;
    closeModal();
  };
  const submit = () => {
    if (!form.title.trim()) return;
    unsent = null;
    const fields = { ...form, description: form.description.trim() };
    // A title that came with the dialog (say, from a message) is somebody's sentence, not shorthand.
    if (form.title !== defaults.title) {
      const { title, ...found } = parseQuickTask(form.title);
      let used = true;
      for (const key in found) {
        if (!chosen.current.has(key)) fields[key] = found[key];
        else if (fields[key] !== found[key]) used = false;
      }
      // Words that were not acted on stay in the title.
      if (used && title) fields.title = title;
    }
    const id = createTask(fields);
    closeModal();
    toast('Task created', { action: { label: 'Open', onClick: () => openTask(id) } });
  };

  return html`<${Modal}
    title="New task"
    close=${dismiss}
    width=${560}
    onSubmit=${submit}
    footer=${html`<${Button} variant="ghost" onClick=${cancel}>Cancel<//><${Button} variant="primary" type="submit" disabled=${!form.title.trim()}>Create task<//>`}
  >
    <div class="task-form" onKeyDown=${submitOnModEnter(submit)}>
      <input class="task-form-title" data-autofocus placeholder="Task title" aria-label="Task title" maxlength=${TITLE_MAX} value=${form.title} onInput=${(e) => set({ title: e.target.value })} />
      <${AutoTextarea} class="task-form-text" minRows=${3} maxHeight=${240} placeholder="Description" aria-label="Description" value=${form.description} onInput=${(e) => set({ description: e.target.value })} />
      <div class="task-form-row">
        <${Select} variant="chip" label="Project" value=${form.projectId} options=${projectOptions()} onChange=${(projectId) => set({ projectId })} />
        ${defaults.status && html`<${Select} variant="chip" label="Status" value=${form.status} options=${statusOptions} onChange=${(status) => set({ status })} />`}
        <${MemberSelect} variant="chip" value=${form.assignee} onChange=${(assignee) => choose({ assignee })} />
        <${DateField} variant="chip" label="Due date" value=${form.due} onChange=${(due) => choose({ due })} />
        <${Select} variant="chip" label="Priority" value=${form.priority} options=${priorityOptions} onChange=${(priority) => choose({ priority })} />
      </div>
    </div>
  <//>`;
}

export function openNewProject() {
  showOverlay((closeModal) => html`<${NewProject} close=${closeModal} />`);
}

function NewProject({ close: closeModal }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  // Start on a color no other project uses.
  const [color, setColor] = useState(() => {
    const used = new Set(activeProjects().map((p) => p.color));
    return PROJECT_COLORS.find((c) => !used.has(c)) || PROJECT_COLORS[0];
  });
  const submit = () => {
    if (!name.trim()) return;
    const id = createProject({ name, color, description: description.trim() });
    closeModal();
    nav(`/projects/${id}`);
  };
  const onArrows = (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = (PROJECT_COLORS.indexOf(color) + step + PROJECT_COLORS.length) % PROJECT_COLORS.length;
    setColor(PROJECT_COLORS[next]);
    e.currentTarget.children[next].focus();
  };
  return html`<${Modal}
    title="New project"
    close=${closeModal}
    onSubmit=${submit}
    footer=${html`<${Button} variant="ghost" onClick=${closeModal}>Cancel<//><${Button} variant="primary" type="submit" disabled=${!name.trim()}>Create project<//>`}
  >
    <div class="form" onKeyDown=${submitOnModEnter(submit)}>
      <${Field} label="Name">
        <input class="input" data-autofocus maxlength="60" value=${name} onInput=${(e) => setName(e.target.value)} />
      <//>
      <div class="field">
        <span class="field-label">Color</span>
        <div class="task-swatches" role="radiogroup" aria-label="Color" onKeyDown=${onArrows}>
          ${PROJECT_COLORS.map(
            (c) => html`<button type="button" key=${c} role="radio" aria-checked=${c === color ? 'true' : 'false'} aria-label=${c} title=${c[0].toUpperCase() + c.slice(1)} tabindex=${c === color ? 0 : -1} class=${cx('task-swatch', c === color && 'is-active')} onClick=${() => setColor(c)}>
              <span style=${`background:${colorVar(c)}`} />
            </button>`,
          )}
        </div>
      </div>
      <${Field} label="Description" hint="Optional">
        <${AutoTextarea} minRows=${2} maxHeight=${200} value=${description} onInput=${(e) => setDescription(e.target.value)} />
      <//>
    </div>
  <//>`;
}
