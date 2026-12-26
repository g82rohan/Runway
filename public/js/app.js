// Boot, access gate, app shell (sidebar, routing, command palette).
// Feature screens live in views/*.js and plug in through the route table below.

import { html, render, Component, useState, useEffect, useRef, useMemo } from './lib.js';
import { APP_NAME, ORG_NAME } from './config.js';
import { store, MODE, onStoreError } from './store.js';
import {
  db, useDb, resolveAccess, hasCachedAccess, claimWorkspace, startSession, stopSession, signOut, setPresence,
  activeProjects, publicChannels, isUnread, inboxUnreadCount, myOpenTasks, myEmail, colorVar,
  openDm, dmIdFor, createDoc, channelTitle, taskHref, docHref, channelHref, eventHref, STATUS_BY_ID, onTaskRepeated, updateTask, onNotice,
} from './data.js';
import { useRoute, nav, parseHash } from './router.js';
import { getThemePref, setThemePref } from './theme.js';
import {
  Icon, Logo, Avatar, Button, IconButton, Kbd, Spinner, OverlayHost, ToastHost, toast, showOverlay,
  openMenu, toggleSidebar, useEscape, closeAllOverlays, Page, Empty,
} from './ui.js';
import { cx, isMac, matchScore, formatDate } from './util.js';
import { ensureDemoData } from './demo.js';
import { startNotifier } from './notify.js';
import { startCalendarSync } from './gcal.js';
import { useCall, startMeetings, peopleInCalls, roomById, tiles, speakerDevice, toggleMic, leaveRoom } from './call.js';

import { openNewTask, openNewProject, openNewChannel, openEventEditor } from './actions.js';

// Screens load on demand (index.html preloads them, so this costs nothing) and each sits behind
// an error boundary: a problem in one screen never takes the rest of the app down.
const MODULES = {
  home: () => import('./views/home.js'),
  tasks: () => import('./views/tasks.js'),
  docs: () => import('./views/docs.js'),
  chat: () => import('./views/chat.js'),
  calendar: () => import('./views/calendar.js'),
  people: () => import('./views/people.js'),
  meetings: () => import('./views/meetings.js'),
};
const SCREENS = {
  home: ['home', 'HomePage'],
  inbox: ['home', 'InboxPage'],
  'tasks': ['tasks', 'MyTasksPage'],
  projects: ['tasks', 'ProjectPage'],
  docs: ['docs', 'DocsPage'],
  chat: ['chat', 'ChatPage'],
  calendar: ['calendar', 'CalendarPage'],
  meetings: ['meetings', 'MeetingsPage'],
  people: ['people', 'PeoplePage'],
  settings: ['people', 'SettingsPage'],
};
const loaded = new Map();

function useModule(name) {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!name || loaded.has(name)) return;
    let alive = true;
    MODULES[name]()
      .then((m) => loaded.set(name, m))
      .catch((err) => (console.error(err), loaded.set(name, { failed: true })))
      .then(() => alive && bump((n) => n + 1));
    return () => (alive = false);
  }, [name]);
  return name ? loaded.get(name) : null;
}

class Boundary extends Component {
  constructor() {
    super();
    this.state = { failed: false };
  }
  componentDidCatch(err) {
    console.error(err);
    this.setState({ failed: true });
  }
  render({ children, quiet }) {
    if (!this.state.failed) return children;
    if (quiet) return null;
    return html`<${ScreenProblem} />`;
  }
}

function ScreenProblem() {
  return html`<${Page} title="Something went wrong">
    <${Empty} icon="circle-alert" title="This screen hit a problem" text="Your data is safe. Reloading usually fixes it" action=${html`<${Button} onClick=${() => location.reload()}>Reload<//>`} />
  <//>`;
}

/* ---------------------------------------------------------------- Gate screens */

// The runway at night, drawn in code: edge lights and a centerline running to the horizon.
function RunwayScene() {
  const W = 600;
  const H = 800;
  const horizon = 300;
  const mid = 300;
  const rows = [];
  for (let i = 0; i < 18; i++) {
    const f = 1 / (1 + i * 0.4); // 1 at the threshold, toward 0 at the horizon
    rows.push({ f, y: horizon + (H + 60 - horizon) * f, dx: 230 * f });
  }
  return html`<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <rect width=${W} height=${H} fill="#0c0d10" />
    <rect y=${horizon} width=${W} height=${H - horizon} fill="#0e0f13" />
    <line x1="0" x2=${W} y1=${horizon} y2=${horizon} stroke="#ffffff" stroke-opacity="0.06" />
    <polygon points="${mid - 230},${H + 60} ${mid + 230},${H + 60} ${mid + 3},${horizon} ${mid - 3},${horizon}" fill="#15161b" />
    ${rows.slice(0, -1).map((r, i) => {
      const next = rows[i + 1];
      const y2 = r.y - (r.y - next.y) * 0.55;
      return html`<line x1=${mid} x2=${mid} y1=${r.y} y2=${y2} stroke="#e9e6dc" stroke-opacity=${0.2 + r.f * 0.5} stroke-width=${Math.max(0.6, 7 * r.f)} />`;
    })}
    ${rows.map(
      (r) => html`<g>
        <circle cx=${mid - r.dx} cy=${r.y} r=${Math.max(2, 16 * r.f)} fill="#f6e7c1" fill-opacity="0.07" />
        <circle cx=${mid + r.dx} cy=${r.y} r=${Math.max(2, 16 * r.f)} fill="#f6e7c1" fill-opacity="0.07" />
        <circle cx=${mid - r.dx} cy=${r.y} r=${Math.max(0.9, 4 * r.f)} fill="#fbf3dc" />
        <circle cx=${mid + r.dx} cy=${r.y} r=${Math.max(0.9, 4 * r.f)} fill="#fbf3dc" />
      </g>`,
    )}
    ${[0, 1, 2, 3, 4, 5].map((i) => {
      const f = 1 / (1 + (i + 1.5) * 0.9);
      return html`<circle cx=${mid - 230 * f - 150 * f - i * 6} cy=${horizon + (H + 60 - horizon) * f} r=${Math.max(1, 3.5 * f)} fill="#4a7bff" />`;
    })}
  </svg>`;
}

function GoogleMark() {
  return html`<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
    <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62Z" />
    <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18Z" />
    <path fill="#FBBC05" d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33Z" />
    <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.59A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z" />
  </svg>`;
}

function Gate({ children, foot }) {
  return html`<div class="gate">
    <div class="gate-panel">
      <div class="brand">
        <${Logo} size=${22} />
        <span class="brand-name">${APP_NAME}</span>
        <span class="brand-org">${ORG_NAME}</span>
      </div>
      <div class="gate-body">${children}</div>
      <p class="gate-foot">${foot || 'Only people added to the workspace can get in'}</p>
    </div>
    <div class="gate-scene"><${RunwayScene} /></div>
  </div>`;
}

function SignIn({ error }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(error || '');
  const go = async () => {
    setBusy(true);
    setProblem('');
    try {
      await store.signIn();
    } catch (err) {
      setProblem(err && err.code === 'auth/unauthorized-domain' ? 'This address is not an authorized sign-in domain for the project' : 'Sign-in did not complete. Try again');
    }
    setBusy(false);
  };
  return html`<${Gate}>
    <h1 class="gate-title">${ORG_NAME}’s tasks, docs and conversations in one place</h1>
    <p class="gate-text">A private workspace for the team. Sign in with the Google account you were added with.</p>
    <div class="gate-actions">
      ${MODE === 'local'
        ? html`<${Button} variant="primary" class="btn-google" onClick=${go} disabled=${busy}>Open the demo workspace<//>
            <span class="gate-note">Demo mode: nothing leaves this browser</span>`
        : html`<${Button} variant="secondary" class="btn-google" onClick=${go} disabled=${busy}><${GoogleMark} /> Continue with Google<//>`}
    </div>
    ${problem && html`<p class="gate-error" role="alert">${problem}</p>`}
  <//>`;
}

function Denied({ user }) {
  return html`<${Gate} foot="Access is managed by the workspace admins">
    <h1 class="gate-title">This account is not on the list</h1>
    <p class="gate-text">Ask a workspace admin to add this exact address under People, then sign in again.</p>
    <div class="gate-account"><${Icon} name="lock" size=${14} /> ${user.email}</div>
    <div class="gate-actions">
      <${Button} variant="secondary" onClick=${() => store.signOut()}>Use another account<//>
    </div>
  <//>`;
}

function Offline() {
  return html`<${Gate} foot="Nothing was lost. Changes made offline sync when the connection returns">
    <h1 class="gate-title">Could not reach the server</h1>
    <p class="gate-text">Check the connection and try again.</p>
    <div class="gate-actions">
      <${Button} variant="primary" onClick=${() => location.reload()}>Try again<//>
      <${Button} variant="ghost" onClick=${() => store.signOut()}>Sign out<//>
    </div>
  <//>`;
}

function Claim({ user, onDone }) {
  const [name, setName] = useState(ORG_NAME);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await claimWorkspace(user, name.trim() || ORG_NAME);
      onDone();
    } catch (err) {
      setProblem('The workspace could not be created. If someone else just set it up, sign in again');
      setBusy(false);
    }
  };
  return html`<${Gate} foot="You can add teammates right after this">
    <h1 class="gate-title">Set up the workspace</h1>
    <p class="gate-text">You are the first to sign in, so the workspace is yours to run. You decide who else gets in.</p>
    <form class="gate-actions" onSubmit=${submit}>
      <label class="field" style="width: 280px">
        <span class="field-label">Workspace name</span>
        <input class="input" value=${name} onInput=${(e) => setName(e.target.value)} maxlength="40" />
      </label>
      <div class="gate-account"><${Icon} name="shield" size=${14} /> ${user.email}</div>
      <${Button} variant="primary" type="submit" disabled=${busy}>Create workspace<//>
    </form>
    ${problem && html`<p class="gate-error" role="alert">${problem}</p>`}
  <//>`;
}

function Unconfigured() {
  return html`<${Gate} foot="See README.md in the repository">
    <h1 class="gate-title">${APP_NAME} is not connected yet</h1>
    <p class="gate-text">Add the Firebase web config to public/js/config.js and deploy again.</p>
  <//>`;
}

function Boot() {
  return html`<div class="boot"><${Spinner} size=${20} /></div>`;
}

/* ---------------------------------------------------------------- Sidebar */

function NavItem({ href, icon, lead, label, count, badge, unread, active }) {
  return html`<a class=${cx('nav-item', active && 'is-active', unread && 'is-unread')} href=${href} aria-current=${active ? 'page' : undefined}>
    <span class="nav-icon">${lead || html`<${Icon} name=${icon} />`}</span>
    <span class="nav-text truncate">${label}</span>
    ${badge ? html`<span class="nav-badge">${badge > 99 ? '99+' : badge}</span>` : null}
    ${!badge && unread ? html`<span class="dot" style="background: var(--accent); width: 6px; height: 6px" />` : null}
    ${!badge && !unread && count ? html`<span class="nav-count">${count}</span>` : null}
  </a>`;
}

function Sidebar({ route }) {
  const d = useDb('me', 'members', 'projects', 'channels', 'userState', 'tasks', 'activity', 'workspace');
  const section = route.parts[0] || 'home';
  useCall(); // the Meetings count follows who is in a room
  const id = route.parts[1];
  const me = myEmail();
  const inbox = inboxUnreadCount();
  const mine = myOpenTasks().length;
  const openCounts = useMemo(() => {
    const counts = new Map();
    for (const t of d.tasks) if (t.status !== 'done') counts.set(t.projectId, (counts.get(t.projectId) || 0) + 1);
    return counts;
  }, [d.tasks]);
  const others = d.members.filter((m) => m.id !== me);

  const userMenu = (e) => {
    const pref = getThemePref();
    openMenu(
      e.currentTarget,
      [
        { heading: me },
        { label: 'Settings', icon: 'settings', onSelect: () => nav('/settings') },
        { label: 'People', icon: 'users', onSelect: () => nav('/people') },
        { divider: true },
        { label: 'Light', icon: 'sun', checked: pref === 'light', onSelect: () => setThemePref('light') },
        { label: 'Dark', icon: 'moon', checked: pref === 'dark', onSelect: () => setThemePref('dark') },
        { label: 'Match system', icon: 'monitor', checked: pref === 'system', onSelect: () => setThemePref('system') },
        { divider: true },
        d.demo && { label: 'Reset demo data', icon: 'undo-2', onSelect: () => store.reset() },
        { label: 'Sign out', icon: 'log-out', onSelect: () => signOut() },
      ],
      { side: 'top', width: 232 },
    );
  };

  return html`<nav class="sidebar" aria-label="Workspace">
    <div class="sidebar-top">
      <a class="brand" href="#/home" style="color: inherit; text-decoration: none">
        <${Logo} />
        <span class="brand-name">${APP_NAME}</span>
        <span class="brand-org truncate">${d.workspace?.name || ORG_NAME}</span>
      </a>
      <${IconButton} icon="square-pen" label="New task (C)" onClick=${() => openNewTask()} />
    </div>
    <button type="button" class="sidebar-search" onClick=${openPalette}>
      <${Icon} name="search" />
      <span>Search</span>
      <${Kbd}>${isMac ? '⌘K' : 'Ctrl K'}<//>
    </button>
    <div class="sidebar-scroll">
      <div class="nav-group">
        <div class="nav-list">
          <${NavItem} href="#/home" icon="house" label="Home" active=${section === 'home'} />
          <${NavItem} href="#/inbox" icon="inbox" label="Inbox" badge=${inbox} active=${section === 'inbox'} />
          <${NavItem} href="#/tasks" icon="circle-check" label="Tasks" count=${mine} active=${section === 'tasks'} />
          <${NavItem} href="#/calendar" icon="calendar" label="Calendar" active=${section === 'calendar'} />
          <${NavItem} href="#/meetings" icon="video" label="Meetings" count=${peopleInCalls()} active=${section === 'meetings'} />
          <${NavItem} href="#/docs" icon="file-text" label="Docs" active=${section === 'docs'} />
        </div>
      </div>

      <div class="nav-group">
        <div class="nav-label">
          <span>Projects</span>
          <${IconButton} icon="plus" label="New project" size="sm" iconSize=${14} onClick=${() => openNewProject()} />
        </div>
        <div class="nav-list">
          ${activeProjects().map(
            (p) => html`<${NavItem}
              key=${p.id}
              href=${`#/projects/${p.id}`}
              lead=${html`<span class="dot" style=${`background:${colorVar(p.color)}`} />`}
              label=${p.name}
              count=${openCounts.get(p.id)}
              active=${section === 'projects' && id === p.id}
            />`,
          )}
          ${!activeProjects().length && html`<p class="nav-empty">No projects yet</p>`}
        </div>
      </div>

      <div class="nav-group">
        <div class="nav-label">
          <span>Channels</span>
          <${IconButton} icon="plus" label="New channel" size="sm" iconSize=${14} onClick=${() => openNewChannel()} />
        </div>
        <div class="nav-list">
          ${publicChannels().map(
            (c) => html`<${NavItem} key=${c.id} href=${`#/chat/${c.id}`} icon="hash" label=${c.name} unread=${isUnread(c) && !(section === 'chat' && id === c.id)} active=${section === 'chat' && id === c.id} />`,
          )}
        </div>
      </div>

      <div class="nav-group">
        <div class="nav-label">
          <span>Direct messages</span>
          <${IconButton} icon="plus" label="Add people" size="sm" iconSize=${14} onClick=${() => nav('/people')} />
        </div>
        <div class="nav-list">
          ${others.map((m) => {
            const dmId = dmIdFor(m.id);
            return html`<${NavItem}
              key=${m.id}
              href=${channelHref(dmId)}
              lead=${html`<${Avatar} email=${m.id} size=${16} presence />`}
              label=${m.name}
              unread=${isUnread(d.maps.channels.get(dmId)) && !(section === 'chat' && id === dmId)}
              active=${section === 'chat' && id === dmId}
            />`;
          })}
          ${!others.length && html`<a class="nav-item" href="#/people"><span class="nav-icon"><${Icon} name="user-plus" /></span><span class="nav-text">Add your cofounder</span></a>`}
        </div>
      </div>
    </div>
    <div class="sidebar-foot">
      <${CallDock} />
      <button type="button" class="user-row" onClick=${userMenu} aria-haspopup="menu">
        <${Avatar} email=${me} size=${24} />
        <span class="user-name truncate">${d.me?.name || me}</span>
        <${Icon} name="ellipsis" />
      </button>
    </div>
  </nav>`;
}

/* ---------------------------------------------------------------- Meetings: the parts that outlive the screen */

// A call carries on while you move around the app. This keeps it in reach from anywhere.
function CallDock() {
  const { call } = useCall();
  if (!call) return null;
  const room = roomById(call.roomId);
  return html`<div class="call-dock">
    <a class="call-dock-room" href="#/meetings" title="Back to the meeting">
      <span class="call-dock-live" />
      <span class="truncate">${room ? room.name : 'Meeting'}</span>
    </a>
    <${IconButton} icon=${call.mic ? 'mic' : 'mic-off'} label=${call.mic ? 'Mute' : 'Unmute'} class=${cx(!call.mic && 'is-off')} onClick=${toggleMic} />
    <${IconButton} icon="phone-off" label="Leave meeting" class="call-dock-leave" onClick=${leaveRoom} />
  </div>`;
}

// Plays everyone else's sound. It lives outside the Meetings screen so leaving the screen does not cut the call.
function CallAudio() {
  useCall();
  const sink = speakerDevice();
  return html`<div hidden>
    ${tiles()
      .filter((t) => t.audio)
      .map((t) => html`<${PeerAudio} key=${t.id} stream=${t.audio} sink=${sink} />`)}
  </div>`;
}

function PeerAudio({ stream, sink }) {
  const el = useRef(null);
  useEffect(() => {
    const audio = el.current;
    if (audio.srcObject !== stream) audio.srcObject = stream;
    const play = () => audio.play().catch(() => {});
    play();
    // Sound starts once the other side's microphone line arrives.
    stream.addEventListener('addtrack', play);
    return () => stream.removeEventListener('addtrack', play);
  }, [stream]);
  useEffect(() => {
    if (el.current.setSinkId) el.current.setSinkId(sink || '').catch(() => {});
  }, [sink]);
  return html`<audio ref=${el} autoplay playsinline />`;
}

/* ---------------------------------------------------------------- Command palette */

let paletteOpen = false;
function openPalette() {
  if (paletteOpen) return;
  paletteOpen = true;
  showOverlay((close) => html`<${Palette} close=${() => ((paletteOpen = false), close())} />`);
}

function Palette({ close }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef(null);
  const input = useRef(null);
  useEscape(close);
  useEffect(() => {
    if (input.current) input.current.focus();
    // However the palette goes away (including a session ending under it), allow it to open again.
    return () => {
      paletteOpen = false;
    };
  }, []);

  const groups = useMemo(() => {
    const q = query.trim();
    const run = (fn) => () => fn();
    const actions = [
      { label: 'New task', icon: 'square-check', run: run(() => openNewTask()) },
      { label: 'New doc', icon: 'file-plus', run: run(() => nav(docHref(createDoc({ title: '' })))) },
      { label: 'New event', icon: 'calendar', run: run(() => openEventEditor()) },
      { label: 'New channel', icon: 'hash', run: run(() => openNewChannel()) },
      { label: 'New project', icon: 'folder', run: run(() => openNewProject()) },
    ];
    const places = [
      { label: 'Home', icon: 'house', href: '#/home' },
      { label: 'Inbox', icon: 'inbox', href: '#/inbox' },
      { label: 'Tasks', icon: 'circle-check', href: '#/tasks' },
      { label: 'Calendar', icon: 'calendar', href: '#/calendar' },
      { label: 'Meetings', icon: 'video', href: '#/meetings' },
      { label: 'Docs', icon: 'file-text', href: '#/docs' },
      { label: 'People', icon: 'users', href: '#/people' },
      { label: 'Settings', icon: 'settings', href: '#/settings' },
    ];
    const rank = (rows, text, limit) =>
      rows
        .map((r) => ({ r, s: matchScore(q, text(r)) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, limit)
        .map((x) => x.r);

    if (!q) return [{ title: 'Create', items: actions }, { title: 'Go to', items: places }];

    const out = [];
    const projects = rank(db.projects, (p) => p.name, 4).map((p) => ({ label: p.name, dot: colorVar(p.color), href: `#/projects/${p.id}`, sub: p.archived ? 'Archived project' : 'Project' }));
    const channels = rank(db.channels.filter((c) => c.type === 'channel'), (c) => c.name, 4).map((c) => ({ label: c.name, icon: c.archived ? 'archive' : 'hash', href: channelHref(c.id), sub: c.archived ? 'Archived channel' : 'Channel' }));
    const people = rank(db.members.filter((m) => m.id !== myEmail()), (m) => `${m.name} ${m.email}`, 4).map((m) => ({ label: m.name, avatar: m.id, run: () => nav(channelHref(openDm(m.id))), sub: 'Message' }));
    const tasks = rank(db.tasks, (t) => t.title, 7).map((t) => ({ label: t.title, icon: STATUS_BY_ID[t.status]?.icon || 'circle', href: taskHref(t.id), sub: db.maps.projects.get(t.projectId)?.name || '' }));
    const docs = db.docs
      .map((doc) => ({ doc, s: Math.max(matchScore(q, doc.title), matchScore(q, doc.text) > 0 ? 30 : 0) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 6)
      .map(({ doc }) => ({ label: doc.title || 'Untitled', icon: 'file-text', href: docHref(doc.id), sub: 'Doc' }));
    const events = rank(db.events, (ev) => ev.title, 4).map((ev) => ({ label: ev.title, icon: 'calendar', href: eventHref(ev.id), sub: formatDate(ev.date) }));
    const go = rank([...actions, ...places], (r) => r.label, 4);
    if (go.length) out.push({ title: 'Actions', items: go });
    if (tasks.length) out.push({ title: 'Tasks', items: tasks });
    if (docs.length) out.push({ title: 'Docs', items: docs });
    if (events.length) out.push({ title: 'Events', items: events });
    const places2 = [...projects, ...channels, ...people];
    if (places2.length) out.push({ title: 'Projects, channels and people', items: places2 });
    return out;
  }, [query]);

  const flat = groups.flatMap((g) => g.items);
  const choose = (item) => {
    if (!item) return;
    close();
    if (item.run) item.run();
    else if (item.href) nav(item.href);
  };
  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!flat.length) return;
      setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : -1) + flat.length) % flat.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(flat[active]);
    }
  };
  useEffect(() => {
    const el = list.current?.querySelector('.is-active');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [active]);

  let index = -1;
  return html`<div class="modal-backdrop palette-backdrop" onMouseDown=${(e) => e.target === e.currentTarget && close()}>
    <div class="palette" role="dialog" aria-label="Search">
      <div class="palette-input-row">
        <${Icon} name="search" size=${18} />
        <input
          class="palette-input"
          placeholder="Search or jump to"
          value=${query}
          ref=${input}
          onInput=${(e) => (setQuery(e.target.value), setActive(0))}
          onKeyDown=${onKeyDown}
        />
      </div>
      <div class="palette-list" ref=${list}>
        ${groups.map(
          (g) => html`<div key=${g.title}>
            <div class="palette-heading">${g.title}</div>
            ${g.items.map((item) => {
              index++;
              const i = index;
              return html`<button type="button" key=${`${g.title}-${i}`} class=${cx('palette-item', i === active && 'is-active')} onMouseMove=${() => i !== active && setActive(i)} onClick=${() => choose(item)}>
                <span class="nav-icon">
                  ${item.avatar ? html`<${Avatar} email=${item.avatar} size=${16} />` : item.dot ? html`<span class="dot" style=${`background:${item.dot}`} />` : html`<${Icon} name=${item.icon} />`}
                </span>
                <span class="truncate grow">${item.label}</span>
                ${item.sub && html`<span class="palette-sub truncate">${item.sub}</span>`}
              </button>`;
            })}
          </div>`,
        )}
        ${!flat.length && html`<p class="palette-empty">Nothing matches “${query.trim()}”</p>`}
      </div>
      <div class="palette-foot">
        <span><${Kbd}>↑<//><${Kbd}>↓<//> Move</span>
        <span><${Kbd}>↵<//> Open</span>
        <span><${Kbd}>Esc<//> Close</span>
      </div>
    </div>
  </div>`;
}

/* ---------------------------------------------------------------- Shell */

const TITLES = { home: 'Home', inbox: 'Inbox', tasks: 'Tasks', calendar: 'Calendar', meetings: 'Meetings', docs: 'Docs', people: 'People', settings: 'Settings' };

function Screen({ route }) {
  const [section, id] = route.parts;
  const entry = SCREENS[section];
  const mod = useModule(entry && entry[0]);
  if (!entry) return null;
  if (!mod) return html`<${Boot} />`;
  if (mod.failed) return html`<${ScreenProblem} />`;
  const View = mod[entry[1]];
  let props = {};
  if (section === 'projects') props = { key: id, projectId: id };
  else if (section === 'docs') props = { docId: id || null };
  else if (section === 'chat') props = { key: id, channelId: id };
  else if (section === 'calendar') props = { eventId: route.query.event || null, date: route.query.date || null };
  // Docs keeps its tree state while moving between pages; other screens reset per route.
  return html`<${Boundary} key=${section === 'docs' ? 'docs' : route.path}><${View} ...${props} /><//>`;
}

function TaskDrawerHost({ taskId }) {
  const mod = useModule('tasks');
  if (!mod || mod.failed) return null;
  return html`<${Boundary} quiet key=${taskId}><${mod.TaskDrawer} key=${taskId} taskId=${taskId} /><//>`;
}

function Shell() {
  const d = useDb('status', 'me', 'userState', 'channels', 'activity', 'docs', 'projects');
  const route = useRoute();
  const [section, id] = route.parts;

  // Redirect routes that do not point at a real screen.
  useEffect(() => {
    if (d.status !== 'ready') return;
    if (section === 'my-tasks') nav('/tasks', { replace: true }); // the old address of the Tasks screen
    else if (!TITLES[section] && !['projects', 'chat'].includes(section)) nav('/home', { replace: true });
    else if (section === 'chat' && !id) {
      const first = publicChannels()[0];
      nav(first ? `/chat/${first.id}` : '/home', { replace: true });
    } else if (section === 'chat' && id && id.startsWith('dm_') && !db.maps.channels.has(id)) {
      // A DM link for someone we have not written to yet: create the conversation on first open.
      const other = db.members.find((m) => dmIdFor(m.id) === id);
      if (other) openDm(other.id);
      else nav('/home', { replace: true });
    } else if (section === 'projects' && !id) {
      const first = activeProjects()[0];
      nav(first ? `/projects/${first.id}` : '/tasks', { replace: true });
    }
  }, [d.status, section, id]);

  useEffect(() => {
    toggleSidebar(false);
    if (d.status === 'ready') setPresence(section === 'docs' && id ? `doc:${id}` : section || 'home'); // never which conversation: presence is visible to everyone
  }, [route.path, d.status]);

  // A file dropped outside a drop target would make the browser open it, replacing the app and
  // losing any drafts. Swallow those; real drop targets handle their own events first.
  useEffect(() => {
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    const block = (e) => {
      if (hasFiles(e)) e.preventDefault();
    };
    window.addEventListener('dragover', block);
    window.addEventListener('drop', block);
    return () => {
      window.removeEventListener('dragover', block);
      window.removeEventListener('drop', block);
    };
  }, []);

  // Background behaviour that needs a loaded workspace: notifications, and a word when completing
  // a repeating task lines up the next one.
  useEffect(() => {
    if (d.status !== 'ready') return undefined;
    const stopNotifier = startNotifier();
    const stopMeetings = startMeetings();
    const stopCalendarSync = startCalendarSync();
    const stopNotice = onNotice((text) => toast(text));
    const stopRepeat = onTaskRepeated(({ task, due }) => {
      // Undo reopens the task, which also takes the new occurrence back out.
      toast(`Done. Next one is due ${formatDate(due, { weekday: true })}`, {
        action: { label: 'Undo', onClick: () => updateTask(task.id, { status: task.previousStatus || 'todo' }) },
      });
    });
    return () => {
      stopNotifier();
      stopMeetings();
      stopCalendarSync();
      stopRepeat();
      stopNotice();
    };
  }, [d.status]);

  // Tab title carries the unread count so it is visible from another tab.
  useEffect(() => {
    if (d.status !== 'ready') return;
    const unread = inboxUnreadCount() + db.channels.filter(isUnread).length;
    let name = TITLES[section] || APP_NAME;
    if (section === 'projects') name = db.maps.projects.get(id)?.name || 'Project';
    if (section === 'chat') name = channelTitle(db.maps.channels.get(id)) || 'Chat';
    if (section === 'docs' && db.maps.docs.has(id)) name = db.maps.docs.get(id).title || 'Untitled';
    document.title = `${unread ? `(${unread}) ` : ''}${name} · ${APP_NAME}`;
  });

  useEffect(() => {
    const onKey = (e) => {
      const mod = isMac ? e.metaKey : e.ctrlKey;
      const el0 = document.activeElement;
      // Inside a doc, Cmd/Ctrl+K belongs to the editor (insert link). Never stack search on a dialog.
      if (mod && e.key.toLowerCase() === 'k' && !(el0 && el0.isContentEditable)) {
        e.preventDefault();
        if (!document.querySelector('.modal-backdrop')) openPalette();
        return;
      }
      const el = document.activeElement;
      const typing = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
      if (typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.modal-backdrop')) return;
      if (e.key === 'c') {
        e.preventDefault();
        const here = parseHash();
        // Start from where the person is: the open project, or their own list.
        openNewTask(here.parts[0] === 'projects' && here.parts[1] ? { projectId: here.parts[1] } : here.parts[0] === 'tasks' ? { assignee: myEmail() } : undefined);
      } else if (e.key === '/') {
        e.preventDefault();
        openPalette();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  if (d.status !== 'ready' || !d.me) return html`<${Boot} />`;

  return html`<div class="shell">
    <${Sidebar} route=${route} />
    <div class="sidebar-scrim" onClick=${() => toggleSidebar(false)} />
    <main class="main"><${Screen} route=${route} /></main>
    ${route.query.task && html`<${TaskDrawerHost} taskId=${route.query.task} />`}
  </div>`;
}

/* ---------------------------------------------------------------- App */

function App() {
  const [phase, setPhase] = useState(MODE === 'unconfigured' ? 'unconfigured' : 'boot'); // boot | signedOut | checking | unclaimed | denied | ready | unconfigured
  const [user, setUser] = useState(null);
  const [error, setError] = useState('');
  const current = useRef(null);

  const enter = async (u) => {
    try {
      if (MODE === 'local') await ensureDemoData(u);
      else if (await hasCachedAccess(u)) {
        // Known member on this device: paint from the local copy now, the server catches up.
        if (current.current !== u.email) return;
        startSession(u);
        setPhase('ready');
        return;
      }
      const access = await resolveAccess(u);
      if (current.current !== u.email) return;
      if (access === 'member') {
        startSession(u);
        setPhase('ready');
      } else setPhase(access);
    } catch (err) {
      console.error(err);
      if (current.current !== u.email) return;
      // A rules denial means the account cannot even read its own membership. Anything else
      // (offline, quota, outage) is not a verdict on the account, so do not call it one.
      setPhase(err && err.code === 'permission-denied' ? 'denied' : 'offline');
    }
  };

  useEffect(() => {
    if (MODE === 'unconfigured') return;
    let unsub = null;
    store
      .init()
      .then(() => {
        unsub = store.onAuth((u) => {
          if (!u) {
            current.current = null;
            stopSession();
            closeAllOverlays();
            setUser(null);
            setPhase('signedOut');
            return;
          }
          if (current.current === u.email) return;
          current.current = u.email;
          setUser(u);
          setPhase('checking');
          enter(u);
        });
      })
      .catch((err) => {
        console.error(err);
        setError('Could not reach the server. Check your connection and reload');
        setPhase('signedOut');
      });
    const offError = onStoreError((err, context) => {
      if (err && err.code === 'permission-denied' && context.startsWith('watch members')) {
        // Removed from the workspace while signed in: drop everything, including the offline copy.
        stopSession();
        closeAllOverlays();
        setPhase('denied');
        if (MODE === 'firebase') store.clearCache().finally(() => location.reload());
      } else if (!context.startsWith('watch')) {
        toast(navigator.onLine ? 'That change could not be saved' : 'You are offline. Changes will sync when you reconnect');
      }
    });
    return () => {
      if (unsub) unsub();
      offError();
    };
  }, []);

  let body;
  if (phase === 'unconfigured') body = html`<${Unconfigured} />`;
  else if (phase === 'boot' || phase === 'checking') body = html`<${Boot} />`;
  else if (phase === 'signedOut') body = html`<${SignIn} error=${error} />`;
  else if (phase === 'denied') body = html`<${Denied} user=${user} />`;
  else if (phase === 'offline') body = html`<${Offline} />`;
  else if (phase === 'unclaimed') body = html`<${Claim} user=${user} onDone=${() => (setPhase('checking'), enter(user))} />`;
  else body = html`<${Shell} />`;

  return html`${body}<${CallAudio} /><${OverlayHost} /><${ToastHost} />`;
}

render(html`<${App} />`, document.getElementById('app'));
