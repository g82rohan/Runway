// Chat: one conversation (channel or direct message) with its header, message list and composer.
// The list is a class component because it has to measure the DOM right before an update and
// correct the scroll position right after it (getSnapshotBeforeUpdate / componentDidUpdate).

import { html, Component, useState, useEffect, useLayoutEffect, useRef, useCallback, useReducer } from '../lib.js';
import {
  db, useDb, member, memberName, myEmail, isOnline, isUnread, markRead, dmOther, channelTitle, publicChannels,
  watchMessages, sendMessage, editMessage, deleteMessage, toggleReaction, REACTIONS,
  createChannel, updateChannel, createTask, extractMentions, uploadFile, discardUpload,
} from '../data.js';
import {
  Page, Icon, IconButton, Button, Avatar, Kbd, Spinner, Empty, Modal, Field, Composer, RichText,
  openMenu, openPopover, showOverlay, promptDialog, confirmDialog, toast,
} from '../ui.js';
import { FileList, pickFiles, filesFromEvent, explainUploadError } from '../files.js';
import { cx, now, firstName, formatTime, formatDayHeading, isSameDay, timeAgo, copyText, toDateStr, formatDate } from '../util.js';
import { nav, openTask } from '../router.js';

const PAGE_SIZE = 60;
const GROUP_WINDOW = 5 * 60000;
const NEAR_BOTTOM = 80; // px from the end that still counts as "at the bottom"
const NEAR_TOP = 120; // px from the start where older messages begin to load
const READ_RETRY = 2100; // just over the throttle inside markRead

/* ---------------------------------------------------------------- Helpers */

function shallowDiffers(a, b) {
  for (const k in a) if (!(k in b)) return true;
  for (const k in b) if (a[k] !== b[k]) return true;
  return false;
}

// Skip re-rendering a function component while its props are unchanged.
function memo(Fn) {
  return class extends Component {
    shouldComponentUpdate(next) {
      return shallowDiffers(this.props, next);
    }
    render(props) {
      return html`<${Fn} ...${props} />`;
    }
  };
}

// Same rules as createChannel, so what the form previews is what gets saved.
const channelSlug = (name) =>
  String(name).trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-').replace(/[^a-z0-9-_]/g, '').slice(0, 40);
const channelNamed = (slug, exceptId) => db.channels.find((c) => c.type === 'channel' && c.name === slug && c.id !== exceptId);

const reactionsOf = (m) => {
  const map = m.reactions || {};
  const known = REACTIONS.filter((e) => map[e]?.length);
  const other = Object.keys(map).filter((e) => !REACTIONS.includes(e) && map[e]?.length).sort();
  return [...known, ...other].map((emoji) => ({ emoji, who: map[emoji] }));
};

const filesOf = (m) => m.files || [];
const fileScope = (channelId) => `channels/${channelId}`;
// A stored file never changes, so its id is enough to compare by.
const fileIds = (m) => filesOf(m).map((f) => f.id).join();

const sameMessage = (a, b) =>
  a.text === b.text && fileIds(a) === fileIds(b) && a.editedAt === b.editedAt && a.createdAt === b.createdAt && a.author === b.author &&
  JSON.stringify(a.reactions || {}) === JSON.stringify(b.reactions || {});

const placeName = (channel) => (channel.type === 'dm' ? 'a direct message' : `#${channel.name}`);

async function taskFromMessage(channelId, message) {
  const channel = db.maps.channels.get(channelId);
  const names = filesOf(message).map((f) => f.name).join(', ');
  if (channel && channel.type === 'dm') {
    // Tasks are shared with the whole workspace; a direct message is not.
    const ok = await confirmDialog({ title: 'Make a task from this message', text: `${!names ? 'The message text goes' : message.text ? 'The message text and file names go' : 'The file names go'} into the task, where everyone in the workspace can read ${names ? 'them' : 'it'}.`, confirmLabel: 'Create task' });
    if (!ok) return;
  }
  let title = message.text.split('\n').find((l) => l.trim()) || names;
  title = title.replace(/\*([^*\s][^*]*)\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim();
  if (title.length > 80) title = `${title.slice(0, 80).replace(/\s+\S*$/, '')}…`;
  const when = `${formatDate(toDateStr(new Date(message.createdAt)))} at ${formatTime(message.createdAt)}`;
  const id = createTask({
    title,
    description: [message.text, names && `Files in chat: ${names}`, `From ${memberName(message.author)} in ${channel ? placeName(channel) : 'chat'}, ${when}`].filter(Boolean).join('\n\n'),
  });
  toast('Task created', { action: { label: 'Open', onClick: () => openTask(id) } });
}

async function askDelete(channelId, message) {
  const ok = await confirmDialog({ title: 'Delete this message', text: 'It is removed for everyone and cannot be restored.', confirmLabel: 'Delete' });
  if (ok) deleteMessage(channelId, message).catch(() => {});
  return ok;
}

/* ---------------------------------------------------------------- Reactions */

function ReactionPicker({ onPick, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    ref.current.querySelector('button').focus({ preventScroll: true });
    return onClose;
  }, []);
  const onKeyDown = (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const all = Array.from(ref.current.children);
    all[(all.indexOf(document.activeElement) + step + all.length) % all.length].focus();
  };
  return html`<div ref=${ref} class="chat-picker" role="group" aria-label="Reactions" onKeyDown=${onKeyDown}>
    ${REACTIONS.map((emoji) => html`<button type="button" key=${emoji} class="chat-picker-item" aria-label=${`React with ${emoji}`} onClick=${() => onPick(emoji)}>${emoji}</button>`)}
  </div>`;
}

/* ---------------------------------------------------------------- One message */

const Message = memo(function Message({ channelId, message, head, readOnly, onDone }) {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [held, setHeld] = useState(false); // the reaction picker is open for this message
  const [editing, setEditing] = useState(false);
  const row = useRef(null);
  const me = myEmail();
  const mine = message.author === me;
  const files = filesOf(message);
  const reactions = reactionsOf(message);
  const mentionsMe = !mine && message.text.includes('@') && extractMentions(message.text).includes(me);
  const time = formatTime(message.createdAt);
  const author = memberName(message.author);

  useEffect(() => {
    if (editing) row.current?.scrollIntoView({ block: 'nearest' });
  }, [editing]);

  const pickReaction = (e) => {
    const anchor = e.currentTarget;
    setHeld(true);
    openPopover(
      anchor,
      (close) => html`<${ReactionPicker}
        onPick=${(emoji) => {
          close();
          toggleReaction(channelId, message, emoji).catch(() => {});
        }}
        onClose=${() => {
          if (anchor.isConnected && document.activeElement === document.body) anchor.focus({ preventScroll: true });
          setHeld(false);
        }}
      />`,
      { align: 'end', side: 'top', class: 'chat-popover' },
    );
  };

  const stopEditing = () => {
    setEditing(false);
    setHover(false);
    setFocus(false);
    onDone();
  };
  const remove = async () => {
    const gone = await askDelete(channelId, message);
    if (gone) onDone();
    return gone;
  };
  const save = (text) => {
    if (text !== message.text) editMessage(channelId, message, text).catch(() => {});
    stopEditing();
  };
  // The composer ignores Enter while empty; here that means "delete this message". A message with
  // files stays without its text.
  const onEditKey = async (e) => {
    if (files.length || e.key !== 'Enter' || e.shiftKey || e.isComposing || e.target.tagName !== 'TEXTAREA' || e.target.value.trim()) return;
    e.preventDefault();
    e.stopPropagation();
    const field = e.target;
    if (!(await remove()) && field.isConnected) field.focus();
  };

  const showTools = !editing && (hover || focus || held);

  return html`<div
    ref=${row}
    class=${cx('chat-msg', head && 'is-head', mentionsMe && 'is-mention', showTools && 'is-active', editing && 'is-editing')}
    data-mid=${message.id}
    role="article"
    aria-label=${`${author}, ${time}`}
    tabindex="-1"
    onMouseEnter=${() => setHover(true)}
    onMouseLeave=${() => setHover(false)}
    onfocusin=${(e) => setFocus(e.target.matches(':focus-visible'))}
    onfocusout=${(e) => !row.current?.contains(e.relatedTarget) && setFocus(false)}
  >
    <div class="chat-gutter">
      ${head ? html`<${Avatar} email=${message.author} size=${32} />` : html`<time class="chat-gutter-time mono" title=${time}>${time.replace(/ [AP]M$/, '')}</time>`}
    </div>
    <div class="chat-main">
      ${head &&
      html`<div class="chat-byline">
        <span class="chat-author truncate">${author}</span>
        <time class="chat-time mono">${time}</time>
      </div>`}
      ${editing
        ? html`<div class="chat-edit" onKeyDownCapture=${onEditKey}>
            <${Composer} initialValue=${message.text} placeholder="Edit message" submitLabel="Save" autoFocus allowEmpty=${files.length > 0} onSubmit=${save} onCancel=${stopEditing} />
          </div>`
        : message.text && html`<div class="chat-text"><${RichText} text=${message.text} />${message.editedAt ? html`${' '}<span class="chat-edited" title=${`Edited ${formatTime(message.editedAt)}`}>(edited)</span>` : null}</div>`}
      <${FileList} scope=${fileScope(channelId)} files=${files} class="chat-files" />
      ${reactions.length > 0 &&
      html`<div class="chat-reactions">
        ${reactions.map(({ emoji, who }) => {
          const names = who.map((e) => (e === me ? 'You' : firstName(memberName(e)))).join(', ');
          return html`<button
            type="button"
            key=${emoji}
            class=${cx('chat-reaction', who.includes(me) && 'is-mine')}
            title=${names}
            aria-label=${`${emoji} ${who.length}, ${names}`}
            aria-pressed=${who.includes(me) ? 'true' : 'false'}
            disabled=${readOnly}
            onClick=${() => toggleReaction(channelId, message, emoji).catch(() => {})}
          >
            <span class="chat-emoji">${emoji}</span><span class="mono">${who.length}</span>
          </button>`;
        })}
        ${!readOnly && html`<button type="button" class="chat-reaction chat-reaction-add" aria-label="Add reaction" title="Add reaction" onClick=${pickReaction}><${Icon} name="smile" size=${14} /></button>`}
      </div>`}
    </div>
    ${showTools &&
    html`<div class="chat-tools" role="toolbar" aria-label="Message actions">
      ${!readOnly && html`<${IconButton} icon="smile" label="React" size="sm" onClick=${pickReaction} />`}
      <${IconButton} icon="square-check" label="Create task" size="sm" onClick=${() => taskFromMessage(channelId, message)} />
      ${message.text && html`<${IconButton} icon="copy" label="Copy text" size="sm" onClick=${() => (copyText(message.text), toast('Message copied', { duration: 2000 }))} />`}
      ${mine && !readOnly && html`<${IconButton} icon="pencil" label="Edit" size="sm" onClick=${() => setEditing(true)} />`}
      ${mine && !readOnly && html`<${IconButton} icon="trash-2" label="Delete" size="sm" onClick=${remove} />`}
    </div>`}
  </div>`;
});

/* ---------------------------------------------------------------- Dividers and the start of a conversation */

function Rule({ day, fresh }) {
  return html`<div class=${cx('chat-rule', day && 'has-day', fresh && 'is-new')} role="separator" aria-label=${[day, fresh && 'New'].filter(Boolean).join(', ')}>
    ${day && html`<span class="chat-rule-day">${day}</span>`}
    ${fresh && html`<span class="chat-rule-new">New</span>`}
  </div>`;
}

function Start({ dmEmail, title, description }) {
  return html`<div class="chat-start">
    ${dmEmail ? html`<${Avatar} email=${dmEmail} size=${40} />` : html`<span class="chat-start-icon"><${Icon} name="hash" size=${18} /></span>`}
    <h2 class="chat-start-title">${dmEmail ? `This is the start of your conversation with ${firstName(title)}` : `This is the start of #${title}`}</h2>
    ${description && html`<p class="chat-start-text">${description}</p>`}
  </div>`;
}

/* ---------------------------------------------------------------- Message list */

class MessageList extends Component {
  constructor(props) {
    super(props);
    const channel = db.maps.channels.get(props.channelId);
    // What was unread when the conversation opened. Fixed for the life of the screen, so the
    // "New" divider stays put while the read state moves on.
    this.readAt = db.userState.reads?.[props.channelId] || 0;
    this.unreadUntil = isUnread(channel) ? channel.lastMessageAt : 0;
    this.openedAt = now();
    this.landed = false;
    this.pinned = true; // the view follows the newest message
    this.lastTop = 0;
    this.limit = 0;
    this.state = { rows: null, more: false, loadingOlder: false, pill: false };
    this.setScroller = (el) => (this.scroller = el);
    this.setContent = (el) => (this.content = el);
    this.onScroll = this.onScroll.bind(this);
    this.syncRead = this.syncRead.bind(this);
    this.loadEarlier = this.loadEarlier.bind(this);
    this.jumpToEnd = this.jumpToEnd.bind(this);
    this.onKeyDown = this.onKeyDown.bind(this);
  }

  componentDidMount() {
    this.subscribe(PAGE_SIZE);
    document.addEventListener('visibilitychange', this.syncRead);
    // Follows anything that changes heights without new data: the composer growing, a message
    // being edited, the window resizing, fonts arriving.
    this.resize = new ResizeObserver(() => this.pinned && this.landed && this.toEnd());
    this.resize.observe(this.scroller);
    this.resize.observe(this.content);
    // A growing textarea collapses for an instant while it measures itself, and the browser clamps
    // our scroll position meanwhile. Put it back right away, before that reads as scrolling up.
    this.typing = new MutationObserver(() => {
      if (!this.landed) return;
      if (this.pinned) this.toEnd();
      else if (this.scroller.scrollTop < this.lastTop) this.scroller.scrollTop = this.lastTop;
    });
    this.typing.observe(this.scroller.closest('.page-body'), { subtree: true, attributes: true, attributeFilter: ['style'] });
  }

  componentWillUnmount() {
    if (this.unsub) this.unsub();
    this.unsub = null;
    this.limit = -1;
    this.resize.disconnect();
    this.typing.disconnect();
    clearTimeout(this.readTimer);
    clearTimeout(this.settleTimer);
    document.removeEventListener('visibilitychange', this.syncRead);
  }

  shouldComponentUpdate(props, state) {
    return shallowDiffers(this.state, state) || shallowDiffers(this.props, props);
  }

  /* Data */

  subscribe(limit) {
    if (this.unsub) this.unsub();
    this.limit = limit;
    this.unsub = watchMessages(this.props.channelId, limit, (rows) => limit === this.limit && this.receive(rows, limit));
  }

  receive(incoming, limit) {
    const prev = this.state.rows;
    const known = new Map((prev || []).map((m) => [m.id, m]));
    // Keep object identity for unchanged messages so their rows skip rendering.
    let rows = incoming.map((m) => (known.has(m.id) && sameMessage(known.get(m.id), m) ? known.get(m.id) : m));

    // The query is a sliding window: a new message pushes the oldest one out. Invisible while
    // following the end, but not while reading history, so hold on to those and widen the window to
    // cover them (they have to stay live: they are what the reader is looking at).
    let widen = false;
    if (prev && !this.pinned && incoming.length >= limit) {
      const ids = new Set(incoming.map((m) => m.id));
      const slid = prev.filter((m) => !ids.has(m.id) && m.createdAt < incoming[0].createdAt);
      if (slid.length) {
        rows = [...slid, ...rows];
        widen = true;
      }
    }

    const last = prev && prev[prev.length - 1];
    const arrived = !!prev && rows.some((m) => m.createdAt > (last ? last.createdAt : 0) && m.author !== myEmail());
    const next = { rows };
    if (arrived && !this.pinned) next.pill = true;

    clearTimeout(this.settleTimer);
    const full = incoming.length >= limit;
    if (full || limit === PAGE_SIZE || db.demo) {
      next.more = full;
      next.loadingOlder = false;
    } else {
      // Firestore answers from its cache first, which may not hold the older page yet. Wait for
      // things to settle before deciding this is the beginning of the conversation.
      this.settleTimer = setTimeout(() => this.setState({ more: false, loadingOlder: false }), 600);
    }
    this.setState(next);
    if (widen) this.subscribe(rows.length);
  }

  loadEarlier() {
    if (!this.state.rows || !this.state.more || this.state.loadingOlder) return;
    this.setState({ loadingOlder: true });
    this.subscribe(Math.max(this.limit, this.state.rows.length) + PAGE_SIZE);
  }

  /* Scroll position */

  toEnd() {
    const el = this.scroller;
    el.scrollTop = el.scrollHeight;
    this.lastTop = el.scrollTop;
  }

  // Called for the pill and after sending.
  jumpToEnd() {
    this.pinned = true;
    this.landed = true;
    this.toEnd();
    if (this.state.pill) this.setState({ pill: false });
    this.syncRead();
  }

  // First paint: the end of the conversation, or the "New" divider if it would be out of sight.
  land() {
    this.toEnd();
    const mark = this.content.querySelector('.chat-rule.is-new');
    if (mark) {
      const offset = mark.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top;
      if (offset < 0) {
        this.scroller.scrollTop += offset - 16;
        this.lastTop = this.scroller.scrollTop;
      }
    }
    this.pinned = this.distance() < NEAR_BOTTOM;
    // With a cached first answer the unread messages can still be on their way: land again then.
    const rows = this.state.rows;
    const complete = !this.unreadUntil || rows.some((m) => m.createdAt >= this.unreadUntil);
    this.landed = complete || now() - this.openedAt > 3000;
  }

  distance() {
    const el = this.scroller;
    return el.scrollHeight - el.scrollTop - el.clientHeight;
  }

  onScroll() {
    if (!this.scroller) return; // a last scroll event can land after leaving the conversation
    const top = this.scroller.scrollTop;
    const movedUp = top < this.lastTop - 1;
    this.lastTop = top;
    const near = this.distance() < NEAR_BOTTOM;
    if (near && !this.pinned) {
      this.pinned = true;
      if (this.state.pill) this.setState({ pill: false });
    } else if (!near && movedUp) {
      this.pinned = false; // only the reader moving up lets go of the end, never content growing
    }
    if (this.pinned) this.syncRead();
    if (top < NEAR_TOP && !this.pinned) this.loadEarlier();
  }

  getSnapshotBeforeUpdate() {
    if (this.pinned || !this.scroller) return null;
    // Where the first few visible messages sit right now. Several, in case the first is deleted.
    const edge = this.scroller.getBoundingClientRect().top;
    const marks = [];
    for (const el of this.content.querySelectorAll('[data-mid]')) {
      const box = el.getBoundingClientRect();
      if (box.bottom <= edge) continue;
      marks.push({ id: el.dataset.mid, top: box.top });
      if (marks.length === 5) break;
    }
    // The oldest loaded message always shows its author, and can lose that line (and its day
    // divider) once older ones appear above it. Measure from the next message instead.
    if (marks.length > 1 && marks[0].id === this.oldestId) marks.push(marks.shift());
    return marks;
  }

  componentDidUpdate(_props, prev, marks) {
    const { rows } = this.state;
    if (!rows) return;
    this.oldestId = rows[0]?.id;
    if (!this.landed) this.land();
    else if (this.pinned) {
      if (prev.rows !== rows || prev.more !== this.state.more) this.toEnd();
    } else if (marks) {
      for (const mark of marks) {
        const el = this.content.querySelector(`[data-mid="${CSS.escape(mark.id)}"]`);
        if (!el) continue;
        const shift = el.getBoundingClientRect().top - mark.top;
        if (Math.abs(shift) >= 1) {
          this.scroller.scrollTop += shift;
          this.lastTop = this.scroller.scrollTop;
        }
        break;
      }
    }
    this.placeTabStop();
    this.syncRead();
  }

  /* Read state: visible tab, at the end, and something unread */

  syncRead() {
    clearTimeout(this.readTimer);
    const { channelId } = this.props;
    if (!this.state.rows || !this.landed || !this.pinned || document.visibilityState !== 'visible') return;
    const channel = db.maps.channels.get(channelId);
    if (!isUnread(channel)) return;
    markRead(channelId);
    // markRead is throttled, and a sender's clock can run ahead of ours: check once more shortly.
    const ahead = channel.lastMessageAt - now();
    this.readTimer = setTimeout(this.syncRead, Math.min(60000, Math.max(READ_RETRY, ahead + 50)));
  }

  /* Keyboard: the list is one tab stop, arrows move between messages, Tab enters the actions */

  placeTabStop(target) {
    const rows = this.content.querySelectorAll('[data-mid]');
    if (!rows.length) return;
    if (!target && this.content.contains(document.activeElement)) return;
    const next = target || rows[rows.length - 1];
    if (this.tabStop && this.tabStop !== next) this.tabStop.tabIndex = -1;
    next.tabIndex = 0;
    this.tabStop = next;
  }

  onKeyDown(e) {
    if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || !e.target.dataset?.mid) return;
    e.preventDefault();
    const rows = Array.from(this.content.querySelectorAll('[data-mid]'));
    const next = rows[rows.indexOf(e.target) + (e.key === 'ArrowUp' ? -1 : 1)];
    if (!next) return;
    this.placeTabStop(next);
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest' });
  }

  renderRows() {
    const { channelId, readOnly, people, onDone } = this.props;
    const { rows, more } = this.state;
    const me = myEmail();
    const out = [];
    let marked = !this.unreadUntil;
    rows.forEach((m, i) => {
      const before = rows[i - 1];
      let fresh = false;
      if (!marked && m.author !== me && m.createdAt > this.readAt && m.createdAt <= this.unreadUntil) {
        marked = true;
        fresh = i > 0; // nothing older on screen means there is nothing to divide
      }
      const day = !before || !isSameDay(before.createdAt, m.createdAt);
      const head = day || fresh || before.author !== m.author || m.createdAt - before.createdAt > GROUP_WINDOW;
      if (day || fresh) out.push(html`<${Rule} key=${`rule-${m.id}`} day=${day && formatDayHeading(m.createdAt)} fresh=${fresh} />`);
      out.push(html`<${Message} key=${m.id} channelId=${channelId} message=${m} head=${head} readOnly=${readOnly} people=${people} onDone=${onDone} />`);
    });
    return html`${more
        ? html`<div class="chat-earlier" key="earlier">
            ${this.state.loadingOlder ? html`<${Spinner} />` : html`<${Button} variant="ghost" size="sm" onClick=${this.loadEarlier}>Load earlier<//>`}
          </div>`
        : html`<${Start} key="start" dmEmail=${this.props.dmEmail} title=${this.props.title} description=${this.props.description} />`}
      ${out}`;
  }

  render(props, state) {
    return html`<div class="chat-stage">
      <div class="chat-scroll" ref=${this.setScroller} onScroll=${this.onScroll}>
        <div class="chat-column chat-list" ref=${this.setContent} role="log" aria-label="Messages" aria-busy=${state.rows ? 'false' : 'true'} onKeyDown=${this.onKeyDown}>
          ${state.rows ? this.renderRows() : html`<div class="chat-loading"><${Spinner} /></div>`}
        </div>
      </div>
      ${state.pill && html`<button type="button" class="chat-pill" onClick=${this.jumpToEnd}><${Icon} name="arrow-up" size=${14} class="chat-pill-icon" />New messages</button>`}
    </div>`;
  }
}

/* ---------------------------------------------------------------- Files waiting to be sent */

// Uploads belong to the conversation they were added to, not to the screen: they carry on, and stay
// attached there, while the person looks at something else.
const NONE = { files: [], pending: [] };
const outbox = new Map(); // channelId -> { files: [meta], pending: [{ key, name, progress }] }
const outboxWatchers = new Set();
let uploadSeq = 0;
let uploadLine = Promise.resolve(); // one upload at a time

const outboxOf = (channelId) => outbox.get(channelId) || NONE;

function changeOutbox(channelId, change) {
  const next = { ...outboxOf(channelId), ...change(outboxOf(channelId)) };
  if (next.files.length || next.pending.length) outbox.set(channelId, next);
  else outbox.delete(channelId);
  outboxWatchers.forEach((fn) => fn());
}

function useOutbox(channelId) {
  const [, bump] = useReducer((n) => n + 1, 0);
  useLayoutEffect(() => {
    outboxWatchers.add(bump);
    return () => outboxWatchers.delete(bump);
  }, []);
  return outboxOf(channelId);
}

function attach(channelId, files) {
  if (!files.length) return;
  const queue = files.map((file) => ({ key: ++uploadSeq, name: file.name, progress: 0, file }));
  changeOutbox(channelId, (o) => ({ pending: [...o.pending, ...queue.map(({ file, ...item }) => item)] }));
  for (const { key, file } of queue) {
    uploadLine = uploadLine.then(async () => {
      const without = (o) => o.pending.filter((p) => p.key !== key);
      try {
        const meta = await uploadFile(fileScope(channelId), file, (progress) =>
          changeOutbox(channelId, (o) => ({ pending: o.pending.map((p) => (p.key === key ? { ...p, progress } : p)) })));
        changeOutbox(channelId, (o) => ({ files: [...o.files, meta], pending: without(o) }));
      } catch (err) {
        changeOutbox(channelId, (o) => ({ pending: without(o) }));
        toast(explainUploadError(err, file));
      }
    });
  }
}

function detach(channelId, meta) {
  changeOutbox(channelId, (o) => ({ files: o.files.filter((f) => f.id !== meta.id) }));
  discardUpload(fileScope(channelId), meta);
}

// Office apps put a picture of the copied text next to the text itself. The text is what was meant.
const pastedFiles = (e) => {
  const types = Array.from(e.clipboardData?.types || []);
  return types.includes('text/plain') && types.includes('text/html') ? [] : filesFromEvent(e);
};

// Files can be dropped anywhere on the conversation. `ref` is the page body; its page is the target.
function useFileDrop(ref, enabled, onFiles) {
  useEffect(() => {
    const page = ref.current.closest('.page');
    let internal = false; // a thumbnail dragged out of a message also counts as a file
    const light = (on) => page.classList.toggle('is-dropping', on);
    const carriesFiles = (e) => !internal && Array.from(e.dataTransfer?.types || []).includes('Files');
    const on = {
      dragstart: () => (internal = true),
      dragend: () => (internal = false),
      dragover: (e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = enabled ? 'copy' : 'none';
        light(enabled);
      },
      dragleave: (e) => !page.contains(e.relatedTarget) && light(false),
      drop: (e) => {
        light(false);
        if (!carriesFiles(e)) return;
        e.preventDefault(); // otherwise the browser leaves the app to open the file
        if (enabled) onFiles(filesFromEvent(e));
      },
    };
    for (const type in on) page.addEventListener(type, on[type]);
    return () => {
      light(false);
      for (const type in on) page.removeEventListener(type, on[type]);
    };
  }, [enabled, onFiles]);
}

/* ---------------------------------------------------------------- Composer */

const canHover = () => !window.matchMedia('(pointer: coarse)').matches; // no surprise keyboard on phones

const ComposeBar = memo(function ComposeBar({ channelId, placeholder, onSend, onFiles, onDone }) {
  const { files, pending } = useOutbox(channelId);
  const remove = (meta) => {
    detach(channelId, meta);
    if (canHover()) onDone();
  };
  const onPaste = (e) => {
    const pasted = pastedFiles(e);
    if (!pasted.length) return;
    e.preventDefault();
    onFiles(pasted);
  };
  return html`<div class="chat-column chat-compose" onPaste=${onPaste}>
    <${Composer}
      draftKey=${channelId}
      placeholder=${placeholder}
      autoFocus=${canHover()}
      onSubmit=${onSend}
      onAttach=${() => pickFiles().then(onFiles)}
      attachments=${files.length + pending.length > 0 && html`<${FileList} scope=${fileScope(channelId)} files=${files} pending=${pending} onRemove=${remove} />`}
      allowEmpty=${files.length > 0}
      busy=${pending.length > 0}
    />
    <p class="chat-hint"><${Kbd}>Enter<//> to send <span class="chat-hint-gap" /><${Kbd}>Shift<//><${Kbd}>Enter<//> for a new line <span class="chat-hint-gap" /><${Kbd}>@<//> to mention</p>
  </div>`;
});

const setArchived = (channel, archived) => updateChannel(channel.id, { archived }).catch(() => {});

function ArchivedBar({ channel }) {
  return html`<div class="chat-column chat-compose">
    <div class="chat-archived">
      <${Icon} name="archive" />
      <span class="grow">This channel is archived and read-only</span>
      <${Button} size="sm" onClick=${() => setArchived(channel, false)}>Unarchive<//>
    </div>
  </div>`;
}

/* ---------------------------------------------------------------- Header */

async function editDescription(channel) {
  const text = await promptDialog({ title: `Describe #${channel.name}`, label: 'Description', value: channel.description || '', placeholder: 'What this channel is for' });
  if (text !== null && text !== channel.description) updateChannel(channel.id, { description: text }).catch(() => {});
}

async function renameChannel(channel) {
  const text = await promptDialog({ title: 'Rename channel', label: 'Name', value: channel.name, confirmLabel: 'Rename', hint: 'Lowercase letters, numbers and dashes' });
  if (text === null) return;
  const slug = channelSlug(text);
  if (slug === channel.name) return;
  if (!/[a-z0-9]/.test(slug)) toast('A channel name needs letters or numbers');
  else if (channelNamed(slug, channel.id)) toast(`#${slug} already exists`);
  else updateChannel(channel.id, { name: slug }).catch(() => {});
}

async function archiveChannel(channel) {
  const ok = await confirmDialog({
    title: `Archive #${channel.name}`,
    text: 'It leaves the sidebar and becomes read-only. Every message is kept, and you can unarchive it later.',
    confirmLabel: 'Archive',
    danger: false,
  });
  if (ok) setArchived(channel, true); // the bar that replaces the composer says so and can undo it
}

function copyLink(channelId) {
  copyText(`${location.origin}${location.pathname}#/chat/${encodeURIComponent(channelId)}`);
  toast('Link copied', { duration: 2000 });
}

function lastActive(m) {
  if (isOnline(m)) return 'Active now';
  if (!m.lastActiveAt) return m.removed ? 'No longer in the workspace' : 'Has not signed in yet';
  const ago = timeAgo(m.lastActiveAt);
  return `Last active ${ago === 'Yesterday' ? 'yesterday' : /^\d+[mh]$/.test(ago) ? `${ago} ago` : ago}`;
}

function openChannelMenu(e, channel) {
  const dm = channel.type === 'dm';
  const locked = channel.archived;
  openMenu(
    e.currentTarget,
    [
      !dm && !locked && { label: 'Edit description', icon: 'pencil', onSelect: () => editDescription(channel) },
      !dm && !locked && { label: 'Rename', icon: 'hash', onSelect: () => renameChannel(channel) },
      { label: 'Copy link', icon: 'link', onSelect: () => copyLink(channel.id) },
      !dm && { divider: true },
      !dm && (locked
        ? { label: 'Unarchive channel', icon: 'undo-2', onSelect: () => setArchived(channel, false) }
        : { label: 'Archive channel', icon: 'archive', onSelect: () => archiveChannel(channel) }),
    ],
    { align: 'end' },
  );
}

/* ---------------------------------------------------------------- Conversation */

function Conversation({ channel }) {
  useDb('members', 'userState');
  const [, tick] = useReducer((n) => n + 1, 0);
  const list = useRef(null);
  const root = useRef(null);
  const { id } = channel;
  const dm = channel.type === 'dm';
  const other = dm ? dmOther(channel) : null;
  const title = channelTitle(channel);
  const readAt = db.userState.reads?.[id] || 0;
  // Names and photos as one value: a heartbeat changes `members` every minute but not this.
  const people = db.members.map((m) => `${m.id}|${m.name}|${m.photo}`).join('\n');

  useEffect(() => {
    if (!dm) return;
    const timer = setInterval(tick, 30000); // presence ages without any data changing
    return () => clearInterval(timer);
  }, [dm]);

  useEffect(() => {
    list.current?.syncRead();
  }, [channel.lastMessageAt, readAt]);

  const onSend = useCallback((text) => {
    if (sendMessage(id, text, outboxOf(id).files)) changeOutbox(id, () => ({ files: [] }));
    list.current?.jumpToEnd();
  }, [id]);
  const focusComposer = useCallback(() => {
    root.current?.querySelector('.chat-compose textarea')?.focus({ preventScroll: true });
  }, []);
  const onFiles = useCallback((files) => {
    attach(id, files);
    if (canHover()) focusComposer();
  }, [id]);
  useFileDrop(root, !channel.archived, onFiles);

  const meta = dm
    ? lastActive(member(other))
    : channel.archived
      ? channel.description
      : html`<button type="button" class="chat-topic truncate" title="Edit description" onClick=${() => editDescription(channel)}>${channel.description || 'Add a description'}</button>`;

  return html`<${Page}
    class="chat-page"
    flush
    bodyRef=${root}
    lead=${dm ? html`<${Avatar} email=${other} size=${24} presence />` : html`<${Icon} name="hash" class="chat-hash" />`}
    title=${title}
    meta=${meta}
    actions=${html`<${IconButton} icon="ellipsis" label=${dm ? 'Conversation options' : 'Channel options'} aria-haspopup="menu" onClick=${(e) => openChannelMenu(e, channel)} />`}
  >
    <${MessageList}
      ref=${list}
      channelId=${id}
      title=${title}
      description=${channel.description || ''}
      dmEmail=${other}
      readOnly=${Boolean(channel.archived)}
      people=${people}
      onDone=${focusComposer}
    />
    ${channel.archived
      ? html`<${ArchivedBar} channel=${channel} />`
      : html`<${ComposeBar} channelId=${id} placeholder=${dm ? `Message ${firstName(title)}` : `Message #${title}`} onSend=${onSend} onFiles=${onFiles} onDone=${focusComposer} />`}
  <//>`;
}

// A link can arrive before its conversation does (a DM is created on first open).
function Pending() {
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setMissing(true), 1500);
    return () => clearTimeout(timer);
  }, []);
  if (!missing) return html`<${Page} title="Chat" flush class="chat-page"><div class="chat-loading"><${Spinner} /></div><//>`;
  const first = publicChannels()[0];
  return html`<${Page} title="Chat">
    <${Empty}
      icon="hash"
      title="Conversation not found"
      text="The link may be wrong, or it belongs to a conversation you are not part of"
      action=${html`<${Button} onClick=${() => nav(first ? `/chat/${first.id}` : '/home')}>${first ? `Go to #${first.name}` : 'Go to home'}<//>`}
    />
  <//>`;
}

export function ChatPage({ channelId }) {
  useDb('channels');
  const channel = db.maps.channels.get(channelId);
  return channel ? html`<${Conversation} key=${channelId} channel=${channel} />` : html`<${Pending} key=${`pending-${channelId}`} />`;
}

/* ---------------------------------------------------------------- New channel */

function NewChannel({ close }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const slug = channelSlug(name);
  const valid = /[a-z0-9]/.test(slug);
  const taken = valid && channelNamed(slug);

  const submit = () => {
    if (!valid || taken) return;
    const id = createChannel({ name: slug, description: description.trim() });
    close();
    nav(`/chat/${id}`);
  };
  const openExisting = () => {
    close();
    nav(`/chat/${taken.id}`);
  };

  let note = 'Lowercase letters, numbers and dashes';
  if (taken) note = html`#${slug} already exists${taken.archived ? ' and is archived' : ''}. <button type="button" class="chat-link" onClick=${openExisting}>Open it</button>`;
  else if (valid) note = html`Will be created as <span class="chat-slug mono">#${slug}</span>`;
  else if (name.trim()) note = 'Use at least one letter or number, a to z or 0 to 9';

  return html`<${Modal}
    title="New channel"
    close=${close}
    width=${440}
    onSubmit=${submit}
    footer=${html`<${Button} variant="ghost" onClick=${close}>Cancel<//>
      <${Button} variant="primary" type="submit" disabled=${!valid || Boolean(taken)}>Create channel<//>`}
  >
    <div class="form">
      <div class="field">
        <label class="field-label" for="chat-new-name">Name</label>
        <input id="chat-new-name" class="input" data-autofocus autocomplete="off" maxlength="60" placeholder="design-reviews" value=${name} aria-describedby="chat-new-note" aria-invalid=${taken ? 'true' : 'false'} onInput=${(e) => setName(e.target.value)} />
        <span id="chat-new-note" class=${cx('field-hint', taken && 'chat-note-error')} aria-live="polite">${note}</span>
      </div>
      <${Field} label="Description, optional">
        <input class="input" autocomplete="off" maxlength="160" placeholder="What this channel is for" value=${description} onInput=${(e) => setDescription(e.target.value)} />
      <//>
    </div>
  <//>`;
}

export const openNewChannel = () => {
  showOverlay((close) => html`<${NewChannel} close=${close} />`);
};
