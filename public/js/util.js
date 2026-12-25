// Small pure helpers shared by every view. No DOM state, no data-layer imports.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function uid(length = 20) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

export const now = () => Date.now();
export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

export function cx(...parts) {
  const out = [];
  for (const p of parts) {
    if (!p) continue;
    if (typeof p === 'string') out.push(p);
    else if (Array.isArray(p)) out.push(cx(...p));
    else for (const k in p) if (p[k]) out.push(k);
  }
  return out.join(' ');
}

export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

export function plural(n, word, pluralWord) {
  return `${n} ${n === 1 ? word : pluralWord || word + 's'}`;
}

export function debounce(fn, ms) {
  let timer = null;
  let lastArgs = null;
  const wrapped = (...args) => {
    lastArgs = args;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const a = lastArgs;
      lastArgs = null;
      fn(...a);
    }, ms);
  };
  wrapped.flush = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    const a = lastArgs;
    lastArgs = null;
    fn(...a);
  };
  wrapped.cancel = () => {
    clearTimeout(timer);
    timer = null;
    lastArgs = null;
  };
  wrapped.pending = () => timer !== null;
  return wrapped;
}

/* ---------- Dates. Day values are 'YYYY-MM-DD' strings in local time. ---------- */

const pad = (n) => String(n).padStart(2, '0');

export function toDateStr(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function parseDate(str) {
  const [y, m, d] = str.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export const todayStr = () => toDateStr(new Date());

export function addDays(dateStr, n) {
  const d = parseDate(dateStr);
  d.setDate(d.getDate() + n);
  return toDateStr(d);
}

export function diffDays(a, b) {
  return Math.round((parseDate(a) - parseDate(b)) / 86400000);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export { MONTHS, MONTHS_LONG, DAYS, DAYS_LONG };

// 'Dec 24', with the year only when it is not the current one.
export function formatDate(dateStr, { weekday = false, long = false } = {}) {
  if (!dateStr) return '';
  const d = parseDate(dateStr);
  const month = long ? MONTHS_LONG[d.getMonth()] : MONTHS[d.getMonth()];
  let out = `${month} ${d.getDate()}`;
  if (d.getFullYear() !== new Date().getFullYear()) out += `, ${d.getFullYear()}`;
  if (weekday) out = `${long ? DAYS_LONG[d.getDay()] : DAYS[d.getDay()]}, ${out}`;
  return out;
}

// Due dates read relative when close: Today, Tomorrow, Yesterday, a weekday within the week, else a date.
// tone: 'overdue' | 'today' | 'soon' | 'later'
export function formatDue(dateStr) {
  if (!dateStr || typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return { label: '', tone: 'later' };
  const delta = diffDays(dateStr, todayStr());
  let label;
  if (delta === 0) label = 'Today';
  else if (delta === 1) label = 'Tomorrow';
  else if (delta === -1) label = 'Yesterday';
  else if (delta > 1 && delta < 7) label = DAYS_LONG[parseDate(dateStr).getDay()];
  else label = formatDate(dateStr);
  const tone = delta < 0 ? 'overdue' : delta === 0 ? 'today' : delta < 7 ? 'soon' : 'later';
  return { label, tone };
}

// '3:42 PM' from a timestamp.
export function formatTime(ts) {
  const d = new Date(ts);
  const h = d.getHours();
  return `${h % 12 || 12}:${pad(d.getMinutes())} ${h < 12 ? 'AM' : 'PM'}`;
}

// '3:30 PM' from 'HH:MM'.
export function formatClock(hhmm) {
  if (!hhmm) return '';
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`;
}

// Compact relative time for meta text: 'now', '5m', '2h', 'Yesterday', 'Dec 12'.
export function timeAgo(ts) {
  if (!ts) return '';
  const secs = Math.max(0, (Date.now() - ts) / 1000);
  if (secs < 45) return 'now';
  if (secs < 3600) return `${Math.max(1, Math.round(secs / 60))}m`;
  const dayStr = toDateStr(new Date(ts));
  const delta = diffDays(todayStr(), dayStr);
  if (delta === 0) return `${Math.round(secs / 3600)}h`;
  if (delta === 1) return 'Yesterday';
  if (delta < 7) return DAYS[new Date(ts).getDay()];
  return formatDate(dayStr);
}

// Day divider in chat and feeds: 'Today', 'Yesterday', 'Thursday, December 24'.
export function formatDayHeading(ts) {
  const dayStr = toDateStr(new Date(ts));
  const delta = diffDays(todayStr(), dayStr);
  if (delta === 0) return 'Today';
  if (delta === 1) return 'Yesterday';
  return formatDate(dayStr, { weekday: true, long: true });
}

export function isSameDay(a, b) {
  return toDateStr(new Date(a)) === toDateStr(new Date(b));
}

/* ---------- Names ---------- */

export function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const first = parts[0][0] || '';
  const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
  return (first + last).toUpperCase();
}

export function firstName(name) {
  return String(name || '').trim().split(/\s+/)[0] || '';
}

export function nameFromEmail(email) {
  const local = String(email || '').split('@')[0];
  return local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join(' ');
}

export function isValidEmail(email) {
  // No slashes: addresses are used as document ids, which are path segments.
  return /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(String(email || '').trim());
}

/* ---------- Search ---------- */

// Higher is better, 0 means no match. Prefix and word-start matches rank above mid-word ones.
export function matchScore(query, text) {
  const q = String(query || '').trim().toLowerCase();
  const t = String(text || '').toLowerCase();
  if (!q) return 1;
  if (!t) return 0;
  const idx = t.indexOf(q);
  if (idx === 0) return 100;
  if (idx > 0) return /\s|[-_/#@.]/.test(t[idx - 1]) ? 80 : 60;
  // All words of the query appear somewhere.
  const words = q.split(/\s+/);
  if (words.length > 1 && words.every((w) => t.includes(w))) return 40;
  return 0;
}

/* ---------- HTML ---------- */

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const ALLOWED_TAGS = new Set([
  'P', 'BR', 'DIV', 'SPAN', 'H1', 'H2', 'H3', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE',
  'STRONG', 'B', 'EM', 'I', 'U', 'S', 'STRIKE', 'DEL', 'A', 'HR', 'MARK',
]);
const DROP_WITH_CONTENT = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'FRAME', 'FRAMESET', 'OBJECT', 'EMBED', 'APPLET', 'TEMPLATE', 'NOSCRIPT', 'SVG', 'MATH', 'HEAD', 'META', 'LINK', 'TITLE', 'BASE', 'AUDIO', 'VIDEO', 'SOURCE', 'IMG', 'PICTURE', 'CANVAS', 'PORTAL', 'DIALOG']);
const ALLOWED_ATTRS = { A: ['href'], UL: ['data-type'], LI: ['data-checked'] };

function safeHref(href) {
  const v = String(href || '').trim();
  if (/^(https?:|mailto:)/i.test(v)) return v;
  if (v.startsWith('#/')) return v; // in-app link
  return null;
}

// Allowlist sanitizer for doc content. Everything a member writes is rendered to other members,
// so content is cleaned both when it is pasted and when it is loaded.
//
// Two things keep this honest against hostile markup:
//  - It parses into a <template>, whose content is inert (no scripts run, no images load).
//  - Form controls can shadow DOM properties by name (<input name="childNodes"> makes
//    form.childNodes return the input). Forms and controls are removed up front with selector
//    queries, and every property the walk depends on is read through the prototype getter, so a
//    named element can never stand in for the real thing.
const proto = (obj, key) => Object.getOwnPropertyDescriptor(obj.prototype, key).get;
const kidsOf = proto(Node, 'childNodes');
const typeOf = proto(Node, 'nodeType');
const firstOf = proto(Node, 'firstChild');
const tagOf = proto(Element, 'tagName');
const attrsOf = proto(Element, 'attributes');
const removeNode = (n) => Element.prototype.remove.call(n);
const FORM_CONTROLS = 'input,button,select,textarea,object,embed,datalist';

export function sanitizeHtml(dirty) {
  const tpl = document.createElement('template');
  tpl.innerHTML = String(dirty || '');
  const root = tpl.content;
  for (const el of root.querySelectorAll(FORM_CONTROLS)) removeNode(el);
  // Keep what a form wrapped (its text), drop the form itself. Repeat in case of nesting.
  for (let forms = root.querySelectorAll('form'); forms.length; forms = root.querySelectorAll('form')) {
    for (const f of forms) Element.prototype.replaceWith.call(f, ...Array.from(kidsOf.call(f)));
  }

  const clean = (node) => {
    for (const child of Array.from(kidsOf.call(node))) {
      const type = typeOf.call(child);
      if (type === 3) continue; // text
      if (type !== 1) {
        node.removeChild(child); // comments, processing instructions
        continue;
      }
      const tag = String(tagOf.call(child)).toUpperCase(); // svg/math report lowercase names
      if (DROP_WITH_CONTENT.has(tag)) {
        node.removeChild(child);
        continue;
      }
      clean(child);
      if (!ALLOWED_TAGS.has(tag)) {
        // Unwrap unknown elements but keep their (already cleaned) content.
        for (let first = firstOf.call(child); first; first = firstOf.call(child)) node.insertBefore(first, child);
        node.removeChild(child);
        continue;
      }
      const keep = ALLOWED_ATTRS[tag] || [];
      for (const attr of Array.from(attrsOf.call(child))) {
        if (!keep.includes(attr.name)) Element.prototype.removeAttribute.call(child, attr.name);
      }
      if (tag === 'A') {
        const href = safeHref(Element.prototype.getAttribute.call(child, 'href'));
        if (!href) Element.prototype.removeAttribute.call(child, 'href');
        else {
          child.setAttribute('href', href);
          if (!href.startsWith('#/')) {
            child.setAttribute('target', '_blank');
            child.setAttribute('rel', 'noopener noreferrer');
          }
        }
      }
    }
  };
  clean(root);
  // Belt and braces: nothing outside the allowlist may survive, whatever path it took.
  for (const el of root.querySelectorAll('*')) {
    if (!ALLOWED_TAGS.has(String(tagOf.call(el)).toUpperCase())) removeNode(el);
  }
  return tpl.innerHTML;
}

export function htmlToText(htmlString) {
  const doc = new DOMParser().parseFromString(`<body>${htmlString || ''}</body>`, 'text/html');
  doc.body.querySelectorAll('p,div,li,h1,h2,h3,blockquote,pre,br,hr').forEach((el) => el.append(' '));
  return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
}

/* ---------- Misc ---------- */

// Resolves true when the text reached the clipboard, false when the browser refused.
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function groupBy(list, keyFn) {
  const map = new Map();
  for (const item of list) {
    const key = keyFn(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}
