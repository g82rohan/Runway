// Shared components. Every view builds from these so the app reads as one system.
// Styles live in css/base.css under the same class names.

import { html, useState, useEffect, useLayoutEffect, useRef, useReducer } from './lib.js';
import { ICONS } from './icons.js';
import { cx, initials, formatDue, formatDate, firstName, matchScore } from './util.js';
import { db, member, isOnline, mentionHandles, myEmail } from './data.js';

/* ---------------------------------------------------------------- Icon */

// One icon set (Lucide), one stroke. Sizes: 16 default, 14 inside dense meta, 18 for empty states.
export function Icon({ name, size = 16, class: cls }) {
  return html`<svg
    class=${cx('icon', cls)}
    width=${size}
    height=${size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    dangerouslySetInnerHTML=${{ __html: ICONS[name] || '' }}
  />`;
}

// The product mark: a runway seen from the threshold, centerline dashes running away.
export function Logo({ size = 20 }) {
  return html`<svg class="logo-mark" width=${size} height=${size} viewBox="0 0 20 20" aria-hidden="true">
    <path d="M7.2 2h5.6a1 1 0 0 1 .97.76l3.5 14A1 1 0 0 1 16.3 18H3.7a1 1 0 0 1-.97-1.24l3.5-14A1 1 0 0 1 7.2 2Z" fill="var(--accent)" />
    <path d="M10 4.5v2M10 8.75v2.5M10 13.5v2.5" stroke="var(--on-accent)" stroke-width="1.5" stroke-linecap="round" />
  </svg>`;
}

/* ---------------------------------------------------------------- Avatar */

export function Avatar({ email, size = 24, presence = false, class: cls }) {
  const m = member(email);
  const [failed, setFailed] = useState(false);
  const showPhoto = m.photo && !failed;
  return html`<span class=${cx('avatar', cls)} style=${`--size:${size}px`} title=${m.name}>
    ${showPhoto
      ? html`<img src=${m.photo} alt="" referrerpolicy="no-referrer" loading="lazy" onError=${() => setFailed(true)} />`
      : html`<span class="avatar-initials">${initials(m.name)}</span>`}
    ${presence && html`<span class=${cx('avatar-presence', isOnline(m) && 'is-online')} />`}
  </span>`;
}

// Overlapping avatars for "who is here" and attendee lists.
export function AvatarStack({ emails, size = 20, max = 4 }) {
  const shown = emails.slice(0, max);
  const extra = emails.length - shown.length;
  return html`<span class="avatar-stack">
    ${shown.map((e) => html`<${Avatar} key=${e} email=${e} size=${size} />`)}
    ${extra > 0 && html`<span class="avatar-more mono">+${extra}</span>`}
  </span>`;
}

/* ---------------------------------------------------------------- Buttons */

// variant: 'primary' | 'secondary' | 'ghost' | 'danger'.  size: 'md' (32) | 'sm' (28)
export function Button({ variant = 'secondary', size = 'md', icon, children, class: cls, type = 'button', ...rest }) {
  return html`<button type=${type} class=${cx('btn', `btn-${variant}`, size === 'sm' && 'btn-sm', cls)} ...${rest}>
    ${icon && html`<${Icon} name=${icon} />`}
    ${children && html`<span>${children}</span>`}
  </button>`;
}

export function IconButton({ icon, label, size = 'md', active = false, class: cls, iconSize = 16, ...rest }) {
  return html`<button type="button" class=${cx('icon-btn', size === 'sm' && 'icon-btn-sm', active && 'is-active', cls)} aria-label=${label} title=${label} ...${rest}>
    <${Icon} name=${icon} size=${iconSize} />
  </button>`;
}

/* ---------------------------------------------------------------- Escape stack */

// Escape closes the top-most layer only (menu before modal before drawer).
const escStack = [];
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !escStack.length || e.defaultPrevented) return;
  e.preventDefault();
  escStack[escStack.length - 1]();
});

export function useEscape(handler) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const entry = () => ref.current();
    escStack.push(entry);
    return () => {
      const i = escStack.indexOf(entry);
      if (i >= 0) escStack.splice(i, 1);
    };
  }, []);
}

/* ---------------------------------------------------------------- Overlay host */

let overlays = [];
let overlaySeq = 0;
let bumpOverlays = null;

// Mount something above the app (modal, menu, dialog). `render(close)` returns a vnode.
// Returns the close function.
export function showOverlay(render) {
  const id = ++overlaySeq;
  const close = () => {
    if (!overlays.some((o) => o.id === id)) return;
    overlays = overlays.filter((o) => o.id !== id);
    if (bumpOverlays) bumpOverlays();
  };
  overlays = [...overlays, { id, render, close }];
  if (bumpOverlays) bumpOverlays();
  return close;
}

export function closeAllOverlays() {
  overlays = [];
  if (bumpOverlays) bumpOverlays();
}

function OverlayItem({ overlay }) {
  return overlay.render(overlay.close);
}

export function OverlayHost() {
  const [, force] = useReducer((x) => x + 1, 0);
  useEffect(() => {
    bumpOverlays = force;
    return () => (bumpOverlays = null);
  }, []);
  return html`<div class="overlay-host">${overlays.map((o) => html`<${OverlayItem} key=${o.id} overlay=${o} />`)}</div>`;
}

/* ---------------------------------------------------------------- Modal and drawer */

function focusFirst(root) {
  if (!root) return;
  const target = root.querySelector('[data-autofocus]') || root.querySelector('input:not([type=hidden]):not([tabindex="-1"]), textarea, select');
  if (target) target.focus({ preventScroll: true });
  else root.focus({ preventScroll: true });
}

// <Modal title close footer=${buttons}>body</Modal>. Mark the field to focus with data-autofocus.
export function Modal({ title, close, children, footer, width = 480, class: cls, onSubmit }) {
  const ref = useRef(null);
  useEscape(close);
  useEffect(() => focusFirst(ref.current), []);
  const Tag = onSubmit ? 'form' : 'div';
  const submit = onSubmit
    ? (e) => {
        e.preventDefault();
        onSubmit(e);
      }
    : undefined;
  return html`<div class="modal-backdrop" onMouseDown=${(e) => e.target === e.currentTarget && close()}>
    <${Tag} ref=${ref} class=${cx('modal', cls)} role="dialog" aria-modal="true" aria-label=${title} tabindex="-1" style=${`--modal-width:${width}px`} onSubmit=${submit}>
      ${title &&
      html`<header class="modal-header">
        <h2 class="modal-title">${title}</h2>
        <${IconButton} icon="x" label="Close" size="sm" onClick=${close} />
      </header>`}
      <div class="modal-body">${children}</div>
      ${footer && html`<footer class="modal-footer">${footer}</footer>`}
    <//>
  </div>`;
}

// Right-hand panel that slides over the page. Used for task details.
export function Drawer({ close, children, width = 600, label, class: cls }) {
  useEscape(close);
  return html`<div class="drawer-backdrop" onMouseDown=${(e) => e.target === e.currentTarget && close()}>
    <aside class=${cx('drawer', cls)} role="dialog" aria-label=${label} style=${`--drawer-width:${width}px`}>${children}</aside>
  </div>`;
}

/* ---------------------------------------------------------------- Popover and menus */

function Popover({ anchor, close, align = 'start', side = 'bottom', offset = 4, children, class: cls }) {
  const ref = useRef(null);
  const [style, setStyle] = useState('visibility:hidden');

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const a = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : anchor; // element or { left, top, right, bottom }
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = align === 'end' ? a.right - w : align === 'center' ? (a.left + a.right) / 2 - w / 2 : a.left;
    let top = side === 'top' ? a.top - h - offset : a.bottom + offset;
    if (side === 'bottom' && top + h > vh - 8 && a.top - h - offset > 8) top = a.top - h - offset;
    if (side === 'top' && top < 8) top = a.bottom + offset;
    left = Math.max(8, Math.min(left, vw - w - 8));
    top = Math.max(8, Math.min(top, vh - h - 8));
    setStyle(`left:${Math.round(left)}px;top:${Math.round(top)}px`);
  }, []);

  useEffect(() => {
    const onDown = (e) => {
      if (ref.current && ref.current.contains(e.target)) return;
      if (anchor.contains && anchor.contains(e.target)) return; // the trigger toggles itself
      close();
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('resize', close);
    window.addEventListener('hashchange', close);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('hashchange', close);
    };
  }, []);

  useEscape(close);
  return html`<div ref=${ref} class=${cx('popover', cls)} style=${style}>${children}</div>`;
}

// Open any content anchored to an element. Calling it again on the same anchor closes it.
// render(close) returns a vnode. Returns close.
export function openPopover(anchor, render, opts = {}) {
  if (anchor && anchor.__closePopover) {
    anchor.__closePopover();
    return () => {};
  }
  const isElement = anchor && anchor.nodeType === 1;
  let closeOverlay = () => {};
  // Every way of closing (choosing an item, Escape, clicking away) goes through here, so the
  // anchor's "I am open" marker is always cleared and the next click opens it again.
  const close = () => {
    if (isElement && anchor.__closePopover === close) delete anchor.__closePopover;
    closeOverlay();
  };
  closeOverlay = showOverlay(() => html`<${Popover} anchor=${anchor} close=${close} ...${opts}>${render(close)}<//>`);
  if (isElement) anchor.__closePopover = close;
  return close;
}

function Menu({ items, close, searchable = false, placeholder = 'Search', width, emptyText = 'No matches' }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(-1);
  const ref = useRef(null);
  const visible = searchable && query ? items.filter((it) => !it.divider && !it.heading && matchScore(query, it.label) > 0) : items;
  const selectable = visible.map((it, i) => (!it.divider && !it.heading && !it.disabled ? i : -1)).filter((i) => i >= 0);

  useEffect(() => {
    const root = ref.current;
    const input = root.querySelector('input');
    (input || root).focus({ preventScroll: true });
    const checked = items.findIndex((it) => it.checked);
    setActive(checked >= 0 && !searchable ? checked : -1);
  }, []);

  useEffect(() => {
    const el = ref.current?.querySelector('.menu-item.is-active');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const choose = (it) => {
    if (!it || it.disabled) return;
    if (!it.keepOpen) close();
    if (it.onSelect) it.onSelect();
  };

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!selectable.length) return;
      const pos = selectable.indexOf(active);
      const next = e.key === 'ArrowDown' ? (pos + 1) % selectable.length : (pos - 1 + selectable.length) % selectable.length;
      setActive(selectable[next]);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(visible[active >= 0 ? active : selectable[0]]);
    } else if (e.key === 'Tab') {
      close();
    }
  };

  return html`<div ref=${ref} class="menu" role="menu" tabindex="-1" style=${width ? `width:${width}px` : ''} onKeyDown=${onKeyDown}>
    ${searchable &&
    html`<div class="menu-search">
      <input class="menu-search-input" placeholder=${placeholder} value=${query} onInput=${(e) => (setQuery(e.target.value), setActive(-1))} />
    </div>`}
    <div class="menu-list">
      ${visible.map((it, i) => {
        if (it.divider) return html`<div class="menu-divider" key=${`d${i}`} />`;
        if (it.heading) return html`<div class="menu-heading" key=${`h${i}`}>${it.heading}</div>`;
        return html`<button
          type="button"
          role="menuitem"
          key=${it.key || it.label}
          class=${cx('menu-item', i === active && 'is-active', it.danger && 'is-danger', it.disabled && 'is-disabled')}
          disabled=${it.disabled}
          onMouseEnter=${() => setActive(i)}
          onClick=${() => choose(it)}
        >
          ${it.avatar !== undefined
            ? it.avatar
              ? html`<${Avatar} email=${it.avatar} size=${20} />`
              : html`<span class="menu-icon"><${Icon} name="user" /></span>`
            : it.dot
              ? html`<span class="menu-icon"><span class="dot" style=${`background:${it.dot}`} /></span>`
              : it.icon
                ? html`<span class=${cx('menu-icon', it.iconClass)}><${Icon} name=${it.icon} /></span>`
                : null}
          <span class="menu-label truncate">${it.label}</span>
          ${it.hint && html`<span class="menu-hint mono">${it.hint}</span>`}
          ${it.checked && html`<${Icon} name="check" class="menu-check" />`}
        </button>`;
      })}
      ${!visible.length && html`<div class="menu-empty">${emptyText}</div>`}
    </div>
  </div>`;
}

// items: [{ label, icon, dot, avatar, hint, checked, danger, disabled, onSelect, keepOpen } | { divider: true } | { heading: 'Text' }]
// opts: { align: 'start'|'end', side: 'bottom'|'top', searchable, placeholder, width }
export function openMenu(anchor, items, opts = {}) {
  const { searchable, placeholder, width, emptyText, ...popoverOpts } = opts;
  const returnFocus = anchor && anchor.focus ? anchor : null;
  return openPopover(
    anchor,
    (close) => {
      const done = () => {
        close();
        if (returnFocus && document.body.contains(returnFocus)) returnFocus.focus({ preventScroll: true });
      };
      return html`<${Menu} items=${items.filter(Boolean)} close=${done} searchable=${searchable} placeholder=${placeholder} width=${width} emptyText=${emptyText} />`;
    },
    popoverOpts,
  );
}

// Context menu at the pointer: onContextMenu=${(e) => openContextMenu(e, items)}
export function openContextMenu(event, items) {
  event.preventDefault();
  const point = { left: event.clientX, right: event.clientX, top: event.clientY, bottom: event.clientY };
  return openMenu(point, items, { offset: 2 });
}

/* ---------------------------------------------------------------- Select, member and date pickers */

// options: [{ value, label, icon, iconClass, dot, avatar, hint }]
// variant: 'field' (looks like an input) | 'ghost' (borderless, for inline property editing) | 'chip' (small bordered)
export function Select({ value, options, onChange, placeholder = 'Select', variant = 'field', searchable = false, align = 'start', disabled = false, class: cls, label, iconOnly = false }) {
  const current = options.find((o) => o.value === value);
  const open = (e) => {
    openMenu(
      e.currentTarget,
      options.map((o) => ({ ...o, key: String(o.value), checked: o.value === value, onSelect: () => o.value !== value && onChange(o.value) })),
      { align, searchable, width: variant === 'field' ? e.currentTarget.offsetWidth : undefined },
    );
  };
  return html`<button type="button" class=${cx('select', `select-${variant}`, !current && 'is-empty', cls)} disabled=${disabled} onClick=${open} aria-label=${label} title=${label} aria-haspopup="menu">
    ${current && current.avatar !== undefined
      ? current.avatar
        ? html`<${Avatar} email=${current.avatar} size=${20} />`
        : html`<${Icon} name="user" />`
      : current && current.dot
        ? html`<span class="dot" style=${`background:${current.dot}`} />`
        : current && current.icon
          ? html`<${Icon} name=${current.icon} class=${current.iconClass} />`
          : null}
    ${!iconOnly && html`<span class="select-label truncate">${current ? current.label : placeholder}</span>`}
    ${variant === 'field' && html`<${Icon} name="chevron-down" class="select-chevron" size=${14} />`}
  </button>`;
}

export function MemberSelect({ value, onChange, allowNone = true, noneLabel = 'Unassigned', variant = 'field', placeholder = 'Unassigned', label = 'Assignee', class: cls, iconOnly }) {
  const options = [
    ...(allowNone ? [{ value: null, label: noneLabel, avatar: '' }] : []),
    ...db.members.map((m) => ({ value: m.id, label: m.id === myEmail() ? `${m.name} (you)` : m.name, avatar: m.id })),
  ];
  return html`<${Select} value=${value ?? null} options=${options} onChange=${onChange} variant=${variant} placeholder=${placeholder} label=${label} searchable=${db.members.length > 6} class=${cls} iconOnly=${iconOnly} />`;
}

// A date property: shows 'Today', 'Tomorrow', 'Dec 24' and opens the native date picker.
// value is 'YYYY-MM-DD' or null. Set relative=false to always show the plain date.
export function DateField({ value, onChange, placeholder = 'No date', variant = 'field', clearable = true, relative = true, showTone = false, label = 'Date', class: cls }) {
  const input = useRef(null);
  const due = value ? formatDue(value) : null;
  const open = () => {
    const el = input.current;
    try {
      el.showPicker();
    } catch {
      el.focus();
      el.click();
    }
  };
  return html`<span class=${cx('datefield', cls)}>
    <button type="button" class=${cx('select', `select-${variant}`, !value && 'is-empty', showTone && due && `tone-${due.tone}`)} onClick=${open} aria-label=${label} title=${label}>
      <${Icon} name="calendar" />
      <span class="select-label truncate">${value ? (relative ? due.label : formatDate(value, { weekday: true })) : placeholder}</span>
    </button>
    <input ref=${input} class="datefield-native" type="date" value=${value || ''} tabindex="-1" aria-hidden="true" onChange=${(e) => onChange(e.target.value || null)} />
    ${value && clearable && html`<button type="button" class="datefield-clear" aria-label="Clear date" title="Clear date" onClick=${() => onChange(null)}><${Icon} name="x" size=${12} /></button>`}
  </span>`;
}

/* ---------------------------------------------------------------- Form bits */

export function Field({ label, hint, children, class: cls }) {
  return html`<label class=${cx('field', cls)}>
    ${label && html`<span class="field-label">${label}</span>`}
    ${children}
    ${hint && html`<span class="field-hint">${hint}</span>`}
  </label>`;
}

// Textarea that grows with its content.
export function AutoTextarea({ value, class: cls, minRows = 1, maxHeight = 480, inputRef, ...rest }) {
  const own = useRef(null);
  const ref = inputRef || own;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }, [value]);
  return html`<textarea ref=${ref} class=${cx('textarea', cls)} rows=${minRows} value=${value} ...${rest} />`;
}

// Text that edits in place and commits on blur or Enter. Stays in step with `value` while not focused.
// multiline: Enter inserts a newline and only blur commits.
export function InlineEdit({ value, onCommit, placeholder = '', class: cls, multiline = false, autoFocus = false, label, maxLength }) {
  const [draft, setDraft] = useState(value || '');
  const focused = useRef(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!focused.current) setDraft(value || '');
  }, [value]);
  useEffect(() => {
    if (autoFocus && ref.current) ref.current.focus();
  }, []);
  const commit = () => {
    const next = multiline ? draft.replace(/\s+$/, '') : draft.trim();
    if (next !== (value || '')) onCommit(next);
    else setDraft(value || '');
  };
  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !multiline && !e.isComposing) {
      e.preventDefault();
      e.currentTarget.blur();
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      setDraft(value || '');
      focused.current = false;
      e.currentTarget.blur();
    }
  };
  return html`<${AutoTextarea}
    inputRef=${ref}
    class=${cx('inline-edit', cls)}
    value=${draft}
    placeholder=${placeholder}
    aria-label=${label || placeholder}
    maxlength=${maxLength}
    onFocus=${() => (focused.current = true)}
    onBlur=${() => {
      if (!focused.current) return;
      focused.current = false;
      commit();
    }}
    onInput=${(e) => setDraft(multiline ? e.target.value : e.target.value.replace(/\n/g, ' '))}
    onKeyDown=${onKeyDown}
  />`;
}

// Round checkbox used for tasks and checklist items.
export function Check({ checked, onChange, label = 'Done', size = 16, disabled = false }) {
  return html`<button
    type="button"
    role="checkbox"
    aria-checked=${checked ? 'true' : 'false'}
    aria-label=${label}
    title=${label}
    class=${cx('check', checked && 'is-checked')}
    style=${`--size:${size}px`}
    disabled=${disabled}
    onClick=${(e) => {
      e.stopPropagation();
      onChange(!checked);
    }}
  >
    <${Icon} name="check" size=${Math.round(size * 0.7)} />
  </button>`;
}

// Segmented control. tabs: [{ id, label, icon }]
export function Tabs({ tabs, value, onChange, class: cls }) {
  return html`<div class=${cx('tabs', cls)} role="tablist">
    ${tabs.map(
      (t) => html`<button type="button" role="tab" key=${t.id} aria-selected=${t.id === value ? 'true' : 'false'} class=${cx('tab', t.id === value && 'is-active')} onClick=${() => onChange(t.id)}>
        ${t.icon && html`<${Icon} name=${t.icon} />`}
        <span>${t.label}</span>
      </button>`,
    )}
  </div>`;
}

export const Kbd = ({ children }) => html`<kbd class="kbd">${children}</kbd>`;
export const Spinner = ({ size = 16 }) => html`<span class="spinner" role="status" aria-label="Loading"><${Icon} name="loader-circle" size=${size} /></span>`;

// Shown where a list has nothing yet. Keep the title to a few plain words and offer the next action.
export function Empty({ icon, title, text, action, class: cls }) {
  return html`<div class=${cx('empty', cls)}>
    ${icon && html`<span class="empty-icon"><${Icon} name=${icon} size=${18} /></span>`}
    <p class="empty-title">${title}</p>
    ${text && html`<p class="empty-text">${text}</p>`}
    ${action && html`<div class="empty-action">${action}</div>`}
  </div>`;
}

/* ---------------------------------------------------------------- Page frame */

export function toggleSidebar(force) {
  document.documentElement.classList.toggle('sidebar-open', force);
}

// Every screen sits in a Page: a 56px header (title on the left, actions on the right) over a scrolling body.
//   title    string or vnode        lead     vnode before the title (icon, color dot)
//   meta     quiet text after the title       tabs/actions   vnodes on the right
//   flush    body without padding (boards, chat)         narrow   body capped for reading
export function Page({ title, lead, meta, tabs, actions, children, flush = false, narrow = false, class: cls, bodyRef }) {
  return html`<section class=${cx('page', cls)}>
    <header class="page-header">
      <${IconButton} icon="menu" label="Menu" class="page-menu" onClick=${() => toggleSidebar()} />
      <div class="page-heading">
        ${lead}
        ${typeof title === 'string' ? html`<h1 class="page-title truncate">${title}</h1>` : title}
        ${meta && html`<span class="page-meta truncate">${meta}</span>`}
      </div>
      ${tabs}
      ${actions && html`<div class="page-actions">${actions}</div>`}
    </header>
    <div ref=${bodyRef} class=${cx('page-body', flush && 'is-flush', narrow && 'is-narrow')}>${children}</div>
  </section>`;
}

/* ---------------------------------------------------------------- Toasts */

let toasts = [];
let toastSeq = 0;
let bumpToasts = null;

// toast('Task deleted', { action: { label: 'Undo', onClick } })
export function toast(message, { action, duration = 4500, tone } = {}) {
  const id = ++toastSeq;
  const dismiss = () => {
    toasts = toasts.filter((t) => t.id !== id);
    if (bumpToasts) bumpToasts();
  };
  toasts = [...toasts.slice(-2), { id, message, action, tone, dismiss }];
  if (bumpToasts) bumpToasts();
  setTimeout(dismiss, action ? Math.max(duration, 6000) : duration);
  return dismiss;
}

export function ToastHost() {
  const [, force] = useReducer((x) => x + 1, 0);
  useEffect(() => {
    bumpToasts = force;
    return () => (bumpToasts = null);
  }, []);
  return html`<div class="toast-host" aria-live="polite">
    ${toasts.map(
      (t) => html`<div class=${cx('toast', t.tone && `toast-${t.tone}`)} key=${t.id}>
        <span class="toast-message">${t.message}</span>
        ${t.action &&
        html`<button
          type="button"
          class="toast-action"
          onClick=${() => {
            t.dismiss();
            t.action.onClick();
          }}
        >
          ${t.action.label}
        </button>`}
      </div>`,
    )}
  </div>`;
}

/* ---------------------------------------------------------------- Dialogs */

// const ok = await confirmDialog({ title: 'Delete this task', text: '...', confirmLabel: 'Delete' })
export function confirmDialog({ title, text, confirmLabel = 'Delete', cancelLabel = 'Cancel', danger = true }) {
  return new Promise((resolve) => {
    showOverlay((close) => {
      const done = (value) => {
        close();
        resolve(value);
      };
      return html`<${Modal}
        title=${title}
        close=${() => done(false)}
        width=${400}
        onSubmit=${() => done(true)}
        footer=${html`<${Button} variant="ghost" onClick=${() => done(false)}>${cancelLabel}<//>
          <${Button} variant=${danger ? 'danger' : 'primary'} type="submit" data-autofocus>${confirmLabel}<//>`}
      >
        ${text && html`<p class="dialog-text">${text}</p>`}
      <//>`;
    });
  });
}

// const name = await promptDialog({ title: 'Rename project', label: 'Name', value: project.name })  -> string | null
// Pass allowEmpty to let the person clear the value (resolves '').
export function promptDialog({ title, label, value = '', placeholder = '', confirmLabel = 'Save', hint, allowEmpty = false }) {
  return new Promise((resolve) => {
    showOverlay((close) => {
      const done = (v) => {
        close();
        resolve(v);
      };
      return html`<${PromptBody} title=${title} label=${label} value=${value} placeholder=${placeholder} confirmLabel=${confirmLabel} hint=${hint} allowEmpty=${allowEmpty} done=${done} />`;
    });
  });
}

function PromptBody({ title, label, value, placeholder, confirmLabel, hint, allowEmpty, done }) {
  const [text, setText] = useState(value);
  const input = useRef(null);
  useEffect(() => input.current && input.current.select(), []);
  return html`<${Modal}
    title=${title}
    close=${() => done(null)}
    width=${400}
    onSubmit=${() => (text.trim() || allowEmpty) && done(text.trim())}
    footer=${html`<${Button} variant="ghost" onClick=${() => done(null)}>Cancel<//>
      <${Button} variant="primary" type="submit" disabled=${!text.trim() && !allowEmpty}>${confirmLabel}<//>`}
  >
    <${Field} label=${label} hint=${hint}>
      <input ref=${input} class="input" data-autofocus value=${text} placeholder=${placeholder} onInput=${(e) => setText(e.target.value)} />
    <//>
  <//>`;
}

/* ---------------------------------------------------------------- Rich text for messages and comments */

let handleCache = { members: null, map: new Map() };
function handles() {
  if (handleCache.members !== db.members) handleCache = { members: db.members, map: mentionHandles() };
  return handleCache.map;
}

const TOKEN = /(`[^`\n]+`)|(\*[^*\s][^*\n]*\*)|(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])|((?<=^|[\s(])@[a-z0-9._-]+)/gi;

// Plain text with links, *bold*, `code` and @mentions. Safe: output is vnodes, never raw HTML.
export function RichText({ text, class: cls }) {
  const source = String(text || '');
  const out = [];
  let last = 0;
  for (const m of source.matchAll(TOKEN)) {
    if (m.index > last) out.push(source.slice(last, m.index));
    const token = m[0];
    if (m[1]) out.push(html`<code class="rich-code">${token.slice(1, -1)}</code>`);
    else if (m[2]) out.push(html`<strong>${token.slice(1, -1)}</strong>`);
    else if (m[3]) out.push(html`<a href=${token} target="_blank" rel="noopener noreferrer">${token.replace(/^https?:\/\//, '')}</a>`);
    else {
      const handle = token.slice(1).toLowerCase().replace(/[._-]+$/, '');
      const email = handles().get(handle);
      if (email || handle === 'everyone') {
        const rest = token.slice(1 + handle.length);
        out.push(html`<span class=${cx('mention', (email === myEmail() || handle === 'everyone') && 'is-me')}>@${email ? firstName(member(email).name) : 'everyone'}</span>`);
        if (rest) out.push(rest);
      } else out.push(token);
    }
    last = m.index + token.length;
  }
  if (last < source.length) out.push(source.slice(last));
  return html`<span class=${cx('rich', cls)}>${out}</span>`;
}

/* ---------------------------------------------------------------- Composer */

const drafts = new Map();

// Message box shared by chat and task comments. Enter sends, Shift+Enter adds a line, @ suggests people.
//   onSubmit(text)     draftKey keeps unsent text per place (e.g. the channel id)
//   onCancel           shows Cancel and handles Escape (used when editing a message)
// Files, all optional (the parent picks, uploads and keeps them):
//   onAttach()         shows a paperclip     attachments  vnode above the text
//   allowEmpty         may be sent without text           busy   may not be sent yet
export function Composer({ onSubmit, placeholder = 'Write a message', autoFocus = false, initialValue = '', draftKey, onCancel, submitLabel = 'Send', class: cls, onAttach, attachments, allowEmpty = false, busy = false }) {
  const [text, setText] = useState(() => (draftKey && drafts.get(draftKey)) || initialValue);
  const [suggest, setSuggest] = useState(null); // { start, query, index }
  const input = useRef(null);

  useEffect(() => {
    setText((draftKey && drafts.get(draftKey)) || initialValue);
    setSuggest(null);
    if (autoFocus && input.current) {
      const el = input.current;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [draftKey]);

  const update = (value) => {
    setText(value);
    if (draftKey) value ? drafts.set(draftKey, value) : drafts.delete(draftKey);
  };

  const people = () => {
    if (!suggest) return [];
    const map = handles();
    const rows = [];
    for (const [handle, email] of map) {
      const m = member(email);
      const score = Math.max(matchScore(suggest.query, handle), matchScore(suggest.query, m.name));
      if (score > 0) rows.push({ handle, email, name: m.name, score });
    }
    rows.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    if (matchScore(suggest.query, 'everyone') > 0) rows.push({ handle: 'everyone', email: null, name: 'Everyone in the workspace' });
    return rows.slice(0, 6);
  };
  const matches = people();

  const detect = (el) => {
    const before = el.value.slice(0, el.selectionStart);
    const m = before.match(/(^|[\s(])@([a-z0-9._-]*)$/i);
    setSuggest(m ? { start: before.length - m[2].length - 1, query: m[2], index: 0 } : null);
  };

  const pick = (row) => {
    const el = input.current;
    const end = el.selectionStart;
    const next = `${text.slice(0, suggest.start)}@${row.handle} ${text.slice(end)}`;
    update(next);
    setSuggest(null);
    const caret = suggest.start + row.handle.length + 2;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };

  const blocked = busy || (!text.trim() && !allowEmpty);
  const submit = () => {
    if (blocked) return;
    onSubmit(text.trim());
    update('');
    setSuggest(null);
  };

  const onKeyDown = (e) => {
    if (suggest && matches.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        setSuggest({ ...suggest, index: (suggest.index + delta + matches.length) % matches.length });
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pick(matches[suggest.index] || matches[0]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setSuggest(null);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape' && onCancel) {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };

  return html`<div class=${cx('composer', attachments && 'has-files', cls)}>
    ${suggest &&
    matches.length > 0 &&
    html`<div class="composer-suggest menu" role="listbox">
      ${matches.map(
        (row, i) => html`<button type="button" key=${row.handle} class=${cx('menu-item', i === suggest.index && 'is-active')} onMouseDown=${(e) => (e.preventDefault(), pick(row))}>
          ${row.email ? html`<${Avatar} email=${row.email} size=${20} />` : html`<span class="menu-icon"><${Icon} name="users" /></span>`}
          <span class="menu-label truncate">${row.name}</span>
          <span class="menu-hint mono">@${row.handle}</span>
        </button>`,
      )}
    </div>`}
    ${attachments && html`<div class="composer-files">${attachments}</div>`}
    <${AutoTextarea}
      inputRef=${input}
      class="composer-input"
      value=${text}
      placeholder=${placeholder}
      maxHeight=${240}
      aria-label=${placeholder}
      onInput=${(e) => (update(e.target.value), detect(e.target))}
      onKeyDown=${onKeyDown}
      onClick=${(e) => detect(e.target)}
      onBlur=${() => setSuggest(null)}
    />
    <div class="composer-actions">
      ${onCancel && html`<${Button} variant="ghost" size="sm" onClick=${onCancel}>Cancel<//>`}
      ${onAttach && html`<${IconButton} icon="paperclip" label="Attach files" class="composer-attach" onClick=${onAttach} />`}
      <button type="button" class="composer-send" disabled=${blocked} onClick=${submit} aria-label=${submitLabel} title=${submitLabel}>
        <${Icon} name=${onCancel ? 'check' : 'arrow-up'} />
      </button>
    </div>
  </div>`;
}
