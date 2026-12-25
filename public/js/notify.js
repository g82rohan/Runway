// Notifications. Works entirely in the browser (there is no server to send email or push):
//   - Runway in the background or another window: a desktop notification, if switched on in Settings.
//   - Runway in front but on another screen: a quiet toast with an Open action.
//   - Already looking at the thing: nothing.
// Covers what lands in the inbox (mentions, assignments, comments on your tasks, joins) and new
// direct messages. Channel chatter without a mention stays silent; the sidebar dot covers it.

import { db, subscribe, inboxItems, describeActivity, isUnread, dmChannels, dmOther, memberName, channelHref, myEmail } from './data.js';
import { nav, parseHash } from './router.js';
import { toast } from './ui.js';
import { now, firstName } from './util.js';

const KEY = 'runway.notify';
const GRACE = 120000; // tolerate two minutes of clock difference between people's computers

export const notifySupported = () => typeof window !== 'undefined' && 'Notification' in window;
export const notifyPermission = () => (notifySupported() ? Notification.permission : 'denied');
const wanted = () => {
  try {
    return localStorage.getItem(KEY) === 'on';
  } catch {
    return false;
  }
};
export const notifyEnabled = () => notifySupported() && wanted() && Notification.permission === 'granted';

// Resolves with whether desktop notifications are now on. Turning them on asks the browser for
// permission the first time, which is why this must be called from a click.
export async function setNotify(on) {
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off');
  } catch {}
  if (on && notifySupported() && Notification.permission === 'default') {
    try {
      await Notification.requestPermission();
    } catch {}
  }
  window.dispatchEvent(new Event('runway:notify'));
  return notifyEnabled();
}

function lookingAt(href) {
  if (!href) return false;
  const here = parseHash();
  const there = parseHash(href);
  if (there.query.task) return here.query.task === there.query.task;
  return here.path === there.path;
}

function announce({ title, body = '', href, key, toastText }) {
  const inFront = document.visibilityState === 'visible' && document.hasFocus();
  if (inFront) {
    if (lookingAt(href)) return;
    toast(toastText || title, href ? { action: { label: 'Open', onClick: () => nav(href) } } : {});
    return;
  }
  if (!notifyEnabled()) return;
  try {
    const note = new Notification(title, { body: String(body).slice(0, 180), tag: key, icon: '/icons/icon-192.png' });
    note.onclick = () => {
      window.focus();
      if (href) nav(href);
      note.close();
    };
  } catch {
    // Some browsers only allow notifications from a service worker. Nothing to fall back to.
  }
}

// Start watching for things worth announcing. Call once the workspace has loaded; returns stop().
export function startNotifier() {
  const startedAt = now() - GRACE;
  const seen = new Set(inboxItems().map((a) => a.id));
  const lastMessage = new Map(db.channels.map((c) => [c.id, c.lastMessageAt || 0]));

  const check = () => {
    if (db.status !== 'ready') return;
    for (const a of inboxItems()) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      if (a.createdAt < startedAt) continue; // older item arriving late from the server, not news
      const d = describeActivity(a);
      announce({ title: `${firstName(memberName(a.actor))} ${d.text}`, body: a.snippet, href: d.href, key: `a:${a.id}` });
    }
    const me = myEmail();
    for (const c of dmChannels()) {
      const before = lastMessage.get(c.id) ?? 0;
      const at = c.lastMessageAt || 0;
      lastMessage.set(c.id, at);
      if (at <= before || at < startedAt || c.lastMessageBy === me || !isUnread(c)) continue;
      const who = memberName(dmOther(c));
      const text = String(c.lastMessageText || '');
      announce({ title: who, body: text, href: channelHref(c.id), key: `c:${c.id}`, toastText: `${firstName(who)}: ${text.length > 60 ? `${text.slice(0, 60)}…` : text}` });
    }
  };

  return subscribe(['activity', 'channels'], check);
}
