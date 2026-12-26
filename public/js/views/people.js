// People (who can open the workspace) and Settings (me, the look, the workspace).

import { html, useState, useEffect, useRef, useReducer } from '../lib.js';
import { db, useDb, myEmail, canManage, canManageMember, isManagerRole, roleLabel, ASSIGNABLE_ROLES, isOnline, memberName, channelHref, openDm, inviteMember, removeMember, updateMember, updateProfile, updateWorkspace, signOut } from '../data.js';
import { nav } from '../router.js';
import { getThemePref, setThemePref } from '../theme.js';
import { notifySupported, notifyPermission, notifyEnabled, setNotify } from '../notify.js';
import { CALENDAR_NAME, calendarSyncSupported, calendarSyncOn, setCalendarSync } from '../gcal.js';
import { Page, Button, IconButton, Avatar, Icon, Tabs, Kbd, Modal, Field, Select, openMenu, showOverlay, confirmDialog, toast } from '../ui.js';
import { EMAILJS } from '../config.js';
import { cx, isMac, isValidEmail, firstName, nameFromEmail, timeAgo, formatDate, toDateStr, copyText } from '../util.js';

const appLink = () => (location.origin + location.pathname).replace(/(index\.html)?$/, '').replace(/\/$/, '');

async function copyLink() {
  await copyText(appLink());
  toast('Link copied');
}

// The invitation, opened as a ready-to-send draft in the inviter's own mail app. Runway has no
// mail server, so the email comes from the person who added them, which is also the address the
// newcomer is most likely to trust.
function inviteEmail(address, role) {
  const org = (db.workspace && db.workspace.name) || 'our team';
  const me = memberName(myEmail());
  const subject = `You're invited to ${org} on Runway`;
  const body = [
    'Hi,',
    '',
    `I've added you to Runway, ${org}'s private workspace. It's where we keep our tasks, docs, conversations, calendar and meetings in one place.`,
    '',
    'To get in:',
    `1. Open ${appLink()}`,
    `2. Click "Continue with Google" and choose ${address}`,
    '',
    `Only that exact Google account will work. You're set up as ${roleLabel(role)}.`,
    '',
    'See you inside,',
    firstName(me) || me,
  ].join('\n');
  return `mailto:${encodeURIComponent(address)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

const autoInvites = () => Boolean(EMAILJS && EMAILJS.serviceId && EMAILJS.templateId && EMAILJS.publicKey);

// Sends the invitation through EmailJS. Rejects if it could not be sent.
async function sendInvite(address, role) {
  const res = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      service_id: EMAILJS.serviceId,
      template_id: EMAILJS.templateId,
      user_id: EMAILJS.publicKey,
      template_params: {
        to_email: address,
        org: (db.workspace && db.workspace.name) || 'our team',
        inviter_name: memberName(myEmail()),
        inviter_email: myEmail(),
        link: appLink(),
        role: roleLabel(role),
      },
    }),
  });
  if (!res.ok) throw new Error(`EmailJS ${res.status}`);
}

// Invites someone: sent automatically when an email service is set up, otherwise (or if sending
// fails) as a draft in the inviter's own mail app. Resolves with how it went.
async function invite(address, role) {
  if (autoInvites()) {
    try {
      await sendInvite(address, role);
      toast(`Invitation sent to ${address}`);
      return 'sent';
    } catch {
      toast('The invitation could not be sent automatically, so a draft has opened instead');
    }
  }
  openInvite(address, role);
  return 'draft';
}

function openInvite(address, role) {
  const a = document.createElement('a');
  a.href = inviteEmail(address, role);
  document.body.append(a);
  a.click();
  a.remove();
}

/* ---------------------------------------------------------------- People */

function useTick(ms) {
  const [, tick] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    const timer = setInterval(tick, ms);
    return () => clearInterval(timer);
  }, []);
}

const listNames = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

export function PeoplePage() {
  const { members } = useDb('members', 'me');
  useTick(30000);
  const manager = canManage();
  const managers = members.filter((m) => isManagerRole(m.role));
  // Me first, then people who have signed in, then open invites.
  const me = myEmail();
  const order = (m) => (m.id === me ? 0 : m.joinedAt ? 1 : 2);
  const rows = [...members].sort((a, b) => order(a) - order(b));

  return html`<${Page}
    narrow
    title="People"
    meta=${members.length > 0 && html`<span class="mono">${members.length}</span>`}
    actions=${manager && html`<${Button} variant="primary" icon="user-plus" onClick=${openAddPerson}>Add person<//>`}
  >
    <div class="people">
      <div class="people-intro">
        <${Icon} name="lock" />
        <div>
          <p>Only the people on this list can open the workspace, each by signing in with the exact Google address shown.</p>
          ${!manager &&
          managers.length > 0 &&
          html`<p class="people-owners">${listNames(managers.map((m) => m.name || m.email))} can add or remove people.</p>`}
        </div>
      </div>
      <ul class="card people-list">
        ${rows.map((m) => html`<${PersonRow} key=${m.id} m=${m} mine=${m.id === me} canManage=${canManageMember(m)} />`)}
      </ul>
    </div>
  <//>`;
}

function statusOf(m) {
  if (!m.joinedAt) return { text: 'Invited, has not signed in yet' };
  if (isOnline(m)) return { text: 'Active now', live: true };
  if (!m.lastActiveAt) return { text: 'Not active yet' };
  const ago = timeAgo(m.lastActiveAt);
  return { text: ago === 'now' ? 'Active just now' : `Last active ${ago === 'Yesterday' ? 'yesterday' : ago}` };
}

function PersonRow({ m, mine, canManage }) {
  const status = mine ? { text: 'Active now', live: true } : statusOf(m);
  const name = m.name || nameFromEmail(m.email);
  return html`<li class="people-row">
    <${Avatar} email=${m.id} size=${32} presence class="people-avatar" />
    <div class="people-who">
      <div class="people-line">
        <span class="people-name truncate">${name}</span>
        ${mine && html`<span class="people-you">(you)</span>`}
        ${m.title && html`<span class="people-title truncate">${m.title}</span>`}
      </div>
      <div class="people-email mono truncate" title=${m.email}>${m.email}</div>
    </div>
    <span class="people-role">${isManagerRole(m.role) ? roleLabel(m.role) : ''}</span>
    <span class=${cx('people-status', status.live && 'is-live')}>${status.text}</span>
    <div class="people-actions">
      ${!mine && html`<${Button} variant="ghost" size="sm" class="people-message" icon="message-square" aria-label=${`Message ${name}`} onClick=${() => nav(channelHref(openDm(m.id)))}>Message<//>`}
      ${canManage && html`<${IconButton} icon="ellipsis" label=${`Manage ${name}`} aria-haspopup="menu" onClick=${(e) => manage(e.currentTarget, m, name)} />`}
    </div>
  </li>`;
}

function manage(anchor, m, name) {
  const setRole = (role) => updateMember(m.id, { role }).catch(() => {});
  openMenu(
    anchor,
    [
      { heading: 'Role' },
      ...ASSIGNABLE_ROLES.map((r) => ({
        label: r.label,
        checked: (m.role || 'member') === r.id,
        onSelect: () => {
          if (m.role === r.id) return;
          setRole(r.id);
          toast(`${firstName(name)} is now ${r.id === 'ceo' ? 'CEO' : r.id === 'admin' ? 'an admin' : 'a member'}`, { action: { label: 'Undo', onClick: () => setRole(m.role) } });
        },
      })),
      { divider: true },
      !m.joinedAt && { label: 'Email the invitation', icon: 'mail', onSelect: () => invite(m.id, m.role) },
      !m.joinedAt && { label: 'Copy sign-in link', icon: 'link', onSelect: copyLink },
      { label: 'Remove from workspace', icon: 'x', danger: true, onSelect: () => confirmRemove(m, name) },
    ],
    { align: 'end', width: 224 },
  );
}

async function confirmRemove(m, name) {
  const ok = await confirmDialog({
    title: `Remove ${name}`,
    text: m.joinedAt
      ? `${m.email} loses access immediately. The tasks, docs and messages they worked on stay in the workspace.`
      : `${m.email} will no longer be able to sign in.`,
    confirmLabel: 'Remove',
  });
  if (ok) removeMember(m.id).then(() => toast(`${name} removed`), () => {});
}

const openAddPerson = () => showOverlay((close) => html`<${AddPerson} close=${close} />`);

const ROLES = [
  { value: 'member', label: 'Member', help: 'Everything except adding people or renaming the workspace' },
  { value: 'admin', label: 'Admin', help: 'Can also add and remove people, change roles and rename the workspace' },
  { value: 'ceo', label: 'CEO', help: 'Same permissions as Admin' },
];

function AddPerson({ close }) {
  const { members } = useDb('members');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('member');
  const [problem, setProblem] = useState('');
  const [added, setAdded] = useState(null);
  const [how, setHow] = useState('');
  const input = useRef(null);
  const copy = useRef(null);

  useEffect(() => {
    if (added) copy.current?.querySelector('button')?.focus();
    else input.current?.focus();
  }, [added]);

  const submit = () => {
    const address = email.trim().toLowerCase();
    const fail = (text) => {
      setProblem(text);
      input.current?.focus();
    };
    if (!address) return fail('Enter their Google email address');
    if (!isValidEmail(address)) return fail('That does not look like an email address');
    if (members.some((m) => m.id === address)) return fail(address === myEmail() ? 'That is your own address' : `${memberName(address)} is already on the list`);
    setProblem('');
    setAdded(address);
    inviteMember(address, role).then(
      () => invite(address, role).then(setHow),
      () => {
        setAdded(null);
        setProblem('They could not be added. Try again');
      },
    );
  };

  if (added) {
    return html`<${Modal}
      title="Send the invitation"
      close=${close}
      width=${440}
      footer=${html`<${Button} variant="ghost" onClick=${() => (setEmail(''), setRole('member'), setHow(''), setAdded(null))}>Add another<//><${Button} variant="primary" onClick=${close}>Done<//>`}
    >
      <div class="form">
        <p class="dialog-text"><span class="people-added mono">${added}</span> is on the list. ${how === 'sent' ? 'An invitation email is on its way to them.' : how === 'draft' ? 'An invitation email has opened in your mail app, ready to send.' : 'Sending the invitation…'}</p>
        ${how === 'draft' && html`<div><${Button} icon="mail" onClick=${() => openInvite(added, role)}>Open the email again<//></div>`}
        <div class="people-link" ref=${copy}>
          <input class="input mono" readonly aria-label="Sign-in link" value=${appLink()} onFocus=${(e) => e.target.select()} />
          <${Button} icon="copy" onClick=${copyLink}>Copy<//>
        </div>
        <p class="field-hint">Or share the link yourself. They sign in with that Google account; no other address will work.</p>
      </div>
    <//>`;
  }

  return html`<${Modal}
    title="Add person"
    close=${close}
    width=${440}
    onSubmit=${submit}
    footer=${html`<${Button} variant="ghost" onClick=${close}>Cancel<//><${Button} variant="primary" type="submit">Add person<//>`}
  >
    <div class="form">
      <label class="field">
        <span class="field-label">Google email address</span>
        <input
          ref=${input}
          class="input"
          type="text"
          inputmode="email"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          data-autofocus
          value=${email}
          placeholder="name@gmail.com"
          aria-invalid=${problem ? 'true' : undefined}
          onInput=${(e) => (setEmail(e.target.value), problem && setProblem(''))}
        />
        <span class=${cx('field-hint', problem && 'people-problem')} role=${problem ? 'alert' : undefined}>${problem || 'The account they will sign in with, spelled exactly'}</span>
      </label>
      <div class="field">
        <span class="field-label">Role</span>
        <${Select} value=${role} options=${ROLES} onChange=${setRole} label="Role" />
        <span class="field-hint">${ROLES.find((r) => r.value === role).help}</span>
      </div>
    </div>
  <//>`;
}

/* ---------------------------------------------------------------- Settings */

const MOD = isMac ? '⌘' : 'Ctrl';
const SHORTCUTS = [
  { label: 'Search and jump', keys: [[MOD, 'K'], ['/']] },
  { label: 'New task', keys: [['C']] },
  { label: 'Send message', keys: [['Enter']] },
  { label: 'New line', keys: [['Shift', 'Enter']] },
  { label: 'Mention someone', keys: [['@']] },
  { label: 'Close', keys: [['Esc']] },
  { label: 'Blocks menu, in docs', keys: [['/']] },
  { label: 'Bold, in docs', keys: [[MOD, 'B']] },
  { label: 'Link, in docs', keys: [[MOD, 'K']] },
];

const NOTIFY = [
  { id: 'on', label: 'On', icon: 'bell' },
  { id: 'off', label: 'Off' },
];

const CALENDAR_SYNC = [
  { id: 'on', label: 'On', icon: 'calendar' },
  { id: 'off', label: 'Off' },
];

const THEMES = [
  { id: 'light', label: 'Light', icon: 'sun' },
  { id: 'dark', label: 'Dark', icon: 'moon' },
  { id: 'system', label: 'Match system', icon: 'monitor' },
];

export function SettingsPage() {
  const { me, workspace, demo } = useDb('me', 'workspace', 'userState');
  const [theme, setTheme] = useState(getThemePref);
  const [notify, setNotifyState] = useState(notifyEnabled);
  useEffect(() => {
    const onTheme = () => setTheme(getThemePref());
    const onNotify = () => setNotifyState(notifyEnabled());
    window.addEventListener('runway:theme', onTheme);
    window.addEventListener('runway:notify', onNotify);
    return () => {
      window.removeEventListener('runway:theme', onTheme);
      window.removeEventListener('runway:notify', onNotify);
    };
  }, []);
  const changeNotify = async (id) => {
    const on = await setNotify(id === 'on');
    if (id === 'on' && !on) toast(notifyPermission() === 'denied' ? 'Notifications are blocked for this site in the browser settings' : 'Notifications were not turned on');
  };
  const changeCalendarSync = async (id) => {
    const on = await setCalendarSync(id === 'on');
    if (id === 'on' && !on) toast('Google Calendar was not connected');
  };
  if (!me) return null;
  const save = (write, done) => (value) => write(value).then(() => toast(done), () => {});

  return html`<${Page} narrow title="Settings">
    <div class="settings">
      ${demo && html`<p class="settings-demo"><${Icon} name="info" /><span>This is demo mode. Everything here lives only in this browser</span></p>`}

      <${Section} title="Profile" text="How you appear to the team">
        <div class="settings-profile">
          <${Avatar} email=${me.id} size=${48} />
          <div class="settings-fields">
            <${TextSetting} label="Name" value=${me.name} required maxLength=${60} onSave=${save((name) => updateProfile({ name }), 'Name updated')} />
            <${TextSetting} label="Job title" value=${me.title} maxLength=${60} onSave=${save((title) => updateProfile({ title }), 'Job title updated')} />
            <div class="field">
              <span class="field-label">Email</span>
              <span class="settings-email mono truncate">${me.email}</span>
              <span class="field-hint">Comes from your Google account and cannot be changed here</span>
            </div>
          </div>
        </div>
      <//>

      <${Section} title="Appearance" text="Saved on this device">
        <${Tabs} tabs=${THEMES} value=${theme} onChange=${setThemePref} class="settings-theme" />
      <//>

      ${notifySupported() &&
      html`<${Section} title="Notifications" text="Saved on this device">
        <${Tabs} tabs=${NOTIFY} value=${notify ? 'on' : 'off'} onChange=${changeNotify} class="settings-theme" />
        <p class="field-hint settings-hint">Desktop alerts for mentions, assignments and direct messages while Runway is open in a tab</p>
      <//>`}

      ${calendarSyncSupported() &&
      html`<${Section} title="Google Calendar" text="Saved to your account">
        <${Tabs} tabs=${CALENDAR_SYNC} value=${calendarSyncOn() ? 'on' : 'off'} onChange=${changeCalendarSync} class="settings-theme" />
        <p class="field-hint settings-hint">Keeps a calendar called “${CALENDAR_NAME}” in your Google Calendar up to date with events and task due dates while Runway is open</p>
      <//>`}

      <${Section} title="Workspace" text="Shown next to Runway in the sidebar">
        ${canManage()
          ? html`<${TextSetting} label="Workspace name" value=${workspace?.name} required maxLength=${40} onSave=${save((name) => updateWorkspace({ name }), 'Workspace renamed')} />`
          : html`<div class="field">
              <span class="field-label">Workspace name</span>
              <span class="settings-value">${workspace?.name}</span>
              <span class="field-hint">Admins, the CEO and the CTO can rename it</span>
            </div>`}
      <//>

      <${Section} title="Keyboard shortcuts">
        <dl class="settings-keys">
          ${SHORTCUTS.map(
            (s) => html`<div class="settings-key" key=${s.label}>
              <dt>${s.label}</dt>
              <dd>${s.keys.map((combo, i) => html`${i > 0 && html`<span class="settings-or">or</span>`}${combo.map((k) => html`<${Kbd}>${k}<//>`)}`)}</dd>
            </div>`,
          )}
        </dl>
      <//>

      <${Section} title="Account" text=${me.joinedAt ? `Joined ${formatDate(toDateStr(new Date(me.joinedAt)))}` : ''}>
        <${Button} icon="log-out" onClick=${() => signOut()}>Sign out<//>
      <//>

      <p class="settings-about">Runway, a private workspace for small teams</p>
    </div>
  <//>`;
}

function Section({ title, text, children }) {
  return html`<section class="settings-section">
    <div class="settings-label">
      <h2>${title}</h2>
      ${text && html`<p>${text}</p>`}
    </div>
    <div class="settings-body">${children}</div>
  </section>`;
}

// A plain input that saves on blur or Enter. Escape puts the saved value back.
function TextSetting({ label, value = '', required = false, maxLength, onSave }) {
  const [draft, setDraft] = useState(value || '');
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setDraft(value || '');
  }, [value]);
  const commit = (e) => {
    focused.current = false;
    const next = e.target.value.trim();
    if (next === (value || '') || (required && !next)) setDraft(value || '');
    else {
      setDraft(next);
      onSave(next);
    }
  };
  return html`<label class="field">
    <span class="field-label">${label}</span>
    <input
      class="input"
      value=${draft}
      maxlength=${maxLength}
      onFocus=${() => (focused.current = true)}
      onInput=${(e) => setDraft(e.target.value)}
      onBlur=${commit}
      onKeyDown=${(e) => {
        if (e.key === 'Enter' && !e.isComposing) e.target.blur();
        else if (e.key === 'Escape') {
          e.stopPropagation();
          e.target.value = value || '';
          e.target.blur();
        }
      }}
    />
  </label>`;
}
