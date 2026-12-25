// Docs: a page tree on the left, one page at a time on the right.
// The editor is a plain contenteditable driven by createEditor() below. Preact never renders inside it.
//
// Editor content model. Every top-level child of the body is one of
//   p, h1-h3, blockquote, pre    a "leaf" holding inline content only
//   ul, ol                       holding li leaves; an li is inline content, then optional nested lists
//   hr
// normalize() turns anything (old content, pasted markup) into that shape, so the commands can rely on it.

import { html, useState, useEffect, useLayoutEffect, useRef, useMemo, useReducer } from '../lib.js';
import { useDb, db, createDoc, updateDoc, deleteDoc, restoreDocs, docHref, othersAt, member, myEmail, orderBetween } from '../data.js';
import { Page, Empty, Icon, IconButton, Button, AvatarStack, openMenu, openContextMenu, promptDialog, toast, useEscape } from '../ui.js';
import { nav } from '../router.js';
import { cx, sanitizeHtml, htmlToText, timeAgo, firstName, copyText, matchScore, isMac, formatDate, todayStr, now, plural } from '../util.js';

const SAVE_DELAY = 700;
const modKey = (e) => (isMac ? e.metaKey : e.ctrlKey);
const combo = (key) => (isMac ? `⌘${key}` : `Ctrl+${key}`);

/* ================================================================ Editor: DOM helpers */

const LEAF = 'p,h1,h2,h3,blockquote,pre,li';
const BLOCK = 'p,h1,h2,h3,blockquote,pre,li,ul,ol,hr,div';
const ZW = /\u200b/g;

const make = (tag) => document.createElement(tag);
const isList = (n) => Boolean(n) && (n.nodeName === 'UL' || n.nodeName === 'OL');
const isText = (n) => n.nodeType === Node.TEXT_NODE;
const kindOf = (list) => (list.nodeName === 'OL' ? 'ol' : list.getAttribute('data-type') === 'todo' ? 'todo' : 'ul');
const visibleText = (n) => (n.textContent || '').replace(ZW, '');

function makeList(kind) {
  const list = make(kind === 'ol' ? 'ol' : 'ul');
  if (kind === 'todo') list.setAttribute('data-type', 'todo');
  return list;
}

function emptyBlock(tag = 'p') {
  const el = make(tag);
  el.append(make('br'));
  return el;
}

// An li's own text comes before its nested lists.
function inlineNodes(leaf) {
  const out = [];
  for (const n of leaf.childNodes) {
    if (isList(n)) break;
    out.push(n);
  }
  return out;
}
const inlineCount = (leaf) => inlineNodes(leaf).length;
const nestedLists = (li) => Array.from(li.children).filter(isList);
const leafText = (leaf) => inlineNodes(leaf).map(visibleText).join('');

// An empty block needs a <br> to have a line for the caret.
function fill(leaf) {
  const nodes = inlineNodes(leaf);
  if (nodes.some((n) => n.textContent || n.nodeName === 'BR' || (n.querySelector && n.querySelector('br')))) return;
  nodes.forEach((n) => n.remove());
  leaf.prepend(make('br'));
}
function dropTrailingBreak(leaf) {
  leaf.normalize(); // splitting text can leave an empty node behind the break
  const last = inlineNodes(leaf).pop();
  if (last && last.nodeName === 'BR') last.remove();
}

const unwrap = (el) => el.replaceWith(...el.childNodes);

function syncItem(li) {
  if (kindOf(li.parentElement) === 'todo') {
    if (li.getAttribute('data-checked') !== 'true') li.setAttribute('data-checked', 'false');
  } else li.removeAttribute('data-checked');
}

function joinLists(a, b) {
  if (!isList(a) || !isList(b) || a === b || kindOf(a) !== kindOf(b)) return;
  a.append(...b.children);
  b.remove();
}

function pruneList(list) {
  while (isList(list) && !list.children.length) {
    const up = list.parentElement;
    list.remove();
    list = up;
  }
}

/* ---------------------------------------------------------------- Normalizing */

function normalizeList(list) {
  if (list.nodeName === 'UL' && list.hasAttribute('data-type') && list.getAttribute('data-type') !== 'todo') list.removeAttribute('data-type');
  let last = null;
  for (const n of Array.from(list.childNodes)) {
    if (n.nodeName === 'LI') last = n;
    else if (isText(n) && !n.data.trim()) n.remove();
    else {
      // Browsers and Google Docs put a nested list next to its item instead of inside it.
      if (!last) {
        last = make('li');
        n.before(last);
      }
      last.append(n);
    }
  }
  for (const li of Array.from(list.children)) {
    const inline = [];
    const lists = [];
    const walk = (node) => {
      for (const n of Array.from(node.childNodes)) {
        if (isList(n)) lists.push(n);
        else if (n.nodeType === 1 && (n.matches(BLOCK) || n.querySelector(BLOCK))) {
          if (inline.length && inline[inline.length - 1].nodeName !== 'BR') inline.push(make('br'));
          walk(n);
        } else if (inline.length || !isText(n) || n.data.trim()) inline.push(n);
      }
    };
    walk(li);
    li.replaceChildren(...inline, ...lists);
    if (inline.length > 1) dropTrailingBreak(li);
    syncItem(li);
    fill(li);
    lists.forEach(normalizeList);
  }
  if (!list.children.length) list.remove();
}

function flattenPre(pre) {
  const out = [];
  const walk = (node) => {
    for (const n of node.childNodes) {
      if (isText(n)) {
        n.data.split(/\r?\n/).forEach((line, i) => {
          if (i) out.push(make('br'));
          if (line) out.push(document.createTextNode(line));
        });
      } else if (n.nodeName === 'BR') out.push(make('br'));
      else {
        if (n.nodeType === 1 && n.matches(BLOCK) && out.length && out[out.length - 1].nodeName !== 'BR') out.push(make('br'));
        walk(n);
      }
    }
  };
  walk(pre);
  while (out.length > 1 && out[out.length - 1].nodeName === 'BR' && out[out.length - 2].nodeName !== 'BR') out.pop();
  pre.replaceChildren(...out);
}

function normalize(root) {
  root.querySelectorAll('span').forEach(unwrap);
  // The body is white-space: pre-wrap, so source formatting in the markup has to go.
  const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let t = texts.nextNode(); t; t = texts.nextNode()) {
    if (/[\t\r\n]/.test(t.data) && !t.parentElement.closest('pre')) t.data = t.data.replace(/[ \t\r\n]*[\t\r\n][ \t\r\n]*/g, ' ');
  }
  const out = [];
  let para = null;
  const flush = () => {
    if (para) out.push(para);
    para = null;
  };
  const walk = (node) => {
    for (const n of Array.from(node.childNodes)) {
      if (isText(n)) {
        if (!para && !n.data.replace(ZW, '').trim()) continue;
        (para ||= make('p')).append(n);
      } else if (n.nodeType !== 1) continue;
      else if (n.nodeName === 'BR') {
        if (para) flush();
        else out.push(emptyBlock());
      } else if (n.nodeName === 'HR') {
        flush();
        out.push(n);
      } else if (isList(n)) {
        flush();
        const holder = make('div');
        holder.append(n);
        normalizeList(n);
        out.push(...holder.children);
      } else if (n.nodeName === 'LI') {
        flush();
        const list = makeList(n.hasAttribute('data-checked') ? 'todo' : 'ul');
        n.replaceWith(list);
        list.append(n);
        normalizeList(list);
        out.push(list);
      } else if (n.nodeName === 'PRE') {
        flush();
        flattenPre(n);
        out.push(n);
      } else if (n.nodeName === 'BLOCKQUOTE') {
        flush();
        if (n.querySelector(BLOCK)) {
          const inner = make('div');
          inner.append(...n.childNodes);
          normalize(inner);
          const quote = make('blockquote');
          inner.querySelectorAll(LEAF).forEach((leaf) => {
            if (!leafText(leaf)) return;
            if (quote.childNodes.length) quote.append(make('br'));
            quote.append(...inlineNodes(leaf));
          });
          out.push(quote);
        } else out.push(n);
      } else if (n.matches('p,h1,h2,h3') && !n.querySelector(BLOCK)) {
        flush();
        out.push(n);
      } else if (n.matches(BLOCK) || n.querySelector(BLOCK)) {
        flush();
        walk(n);
        flush();
      } else (para ||= make('p')).append(n);
    }
  };
  walk(root);
  flush();
  if (!out.length) out.push(emptyBlock());
  root.replaceChildren(...out);
  for (const el of root.children) if (el.matches(LEAF)) fill(el);
}

// Never leave the page ending on something you cannot type after.
function ensureTail(root) {
  const last = root.lastElementChild;
  if (!last || last.matches('hr,pre')) root.append(emptyBlock());
}

// Pasted markup: carry over what the formatting meant (Google Docs says it all with styles), then sanitize.
function cleanPaste(raw) {
  const doc = new DOMParser().parseFromString(raw, 'text/html');
  const swap = (el, tag) => {
    const next = doc.createElement(tag);
    next.append(...el.childNodes);
    el.replaceWith(next);
    return next;
  };
  doc.querySelectorAll('br.Apple-interchange-newline').forEach((n) => n.remove());
  doc.querySelectorAll('h4,h5,h6').forEach((n) => swap(n, 'h3'));
  doc.querySelectorAll('li').forEach((li) => {
    const box = li.querySelector(':scope > input[type="checkbox"], :scope > p > input[type="checkbox"], :scope > label > input[type="checkbox"]');
    if (!box && li.getAttribute('role') !== 'checkbox') return;
    li.setAttribute('data-checked', String(box ? box.hasAttribute('checked') : li.getAttribute('aria-checked') === 'true'));
    if (li.parentElement && li.parentElement.nodeName === 'UL') li.parentElement.setAttribute('data-type', 'todo');
  });
  doc.querySelectorAll('tr').forEach((tr) => {
    const row = doc.createElement('p');
    Array.from(tr.cells || []).forEach((cell, i) => {
      if (i) row.append(' | ');
      row.append(cell.textContent.trim());
    });
    tr.replaceWith(row);
  });
  doc.querySelectorAll('b,strong').forEach((n) => {
    const w = n.style.fontWeight;
    if (w === 'normal' || (w && Number(w) < 600)) unwrap(n);
  });
  doc.querySelectorAll('span[style]').forEach((n) => {
    const wrap = (tag) => {
      const el = doc.createElement(tag);
      el.append(...n.childNodes);
      n.append(el);
    };
    const { fontWeight, fontStyle, textDecorationLine, textDecoration } = n.style;
    const line = `${textDecorationLine} ${textDecoration}`;
    if (!n.closest('h1,h2,h3') && (fontWeight === 'bold' || Number(fontWeight) >= 600)) wrap('strong');
    if (fontStyle === 'italic') wrap('em');
    if (line.includes('line-through')) wrap('s');
    if (line.includes('underline') && !n.closest('a') && !n.querySelector('a')) wrap('u');
  });
  const box = make('div');
  box.innerHTML = sanitizeHtml(doc.body.innerHTML.replace(/\u00a0|&nbsp;/g, ' '));
  normalize(box);
  return box;
}

/* ---------------------------------------------------------------- Links */

const URL_ONLY = /^(https?:\/\/|mailto:)\S+$/i;

// What someone typed or pasted, as a safe address. Null when it is not one.
function toHref(input) {
  let v = String(input || '').trim();
  const here = `${location.origin}${location.pathname}`;
  if (v.startsWith(`${here}#/`)) v = v.slice(here.length);
  if (/^#\/\S+$/.test(v) || URL_ONLY.test(v)) return v;
  if (/^[^\s@/:]+@[^\s@/]+\.[^\s@/]+$/.test(v)) return `mailto:${v}`;
  if (/^[^\s:/]+\.[^\s:/]{2,}(:\d+)?([/?#]\S*)?$/.test(v)) return `https://${v}`;
  return null;
}

// Links to a page read as its title.
function linkLabel(href, typed) {
  const m = href.match(/^#\/docs\/([^/?#]+)/);
  const doc = m && db.maps.docs.get(m[1]);
  return doc ? doc.title || 'Untitled' : typed;
}

function followLink(href) {
  if (href.startsWith('#/')) nav(href);
  else window.open(href, '_blank', 'noopener,noreferrer');
}

/* ---------------------------------------------------------------- Blocks and templates */

const BLOCKS = [
  { id: 'p', label: 'Text', icon: 'text', keywords: 'paragraph plain' },
  { id: 'h1', label: 'Heading 1', icon: 'heading-1', hint: '#', keywords: 'h1 title' },
  { id: 'h2', label: 'Heading 2', icon: 'heading-2', hint: '##', keywords: 'h2' },
  { id: 'h3', label: 'Heading 3', icon: 'heading-3', hint: '###', keywords: 'h3' },
  { id: 'ul', label: 'Bulleted list', icon: 'list', hint: '-', keywords: 'bullets unordered' },
  { id: 'ol', label: 'Numbered list', icon: 'list-ordered', hint: '1.', keywords: 'ordered' },
  { id: 'todo', label: 'Checklist', icon: 'list-checks', hint: '[]', keywords: 'todo task checkbox' },
  { id: 'blockquote', label: 'Quote', icon: 'quote', hint: '>', keywords: 'blockquote' },
  { id: 'pre', label: 'Code block', icon: 'code', hint: '```', keywords: 'pre snippet' },
  { id: 'hr', label: 'Divider', icon: 'minus', hint: '---', keywords: 'rule line hr' },
];
const BLOCK_BY_ID = Object.fromEntries(BLOCKS.map((b) => [b.id, b]));

function slashMatches(query) {
  const q = query.trim();
  if (!q) return BLOCKS;
  return BLOCKS.map((b) => ({ b, s: Math.max(matchScore(q, b.label), matchScore(q, b.keywords) * 0.5) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.b);
}

const todoHtml = (...items) => `<ul data-type="todo">${items.map((t) => `<li data-checked="false">${t}</li>`).join('')}</ul>`;
const listHtml = (...items) => `<ul>${items.map((t) => `<li>${t}</li>`).join('')}</ul>`;

const TEMPLATES = [
  {
    label: 'Meeting notes',
    build: () => `<p>${formatDate(todayStr(), { weekday: true, long: true })}</p><h2>Attendees</h2>${listHtml('')}<h2>Agenda</h2><ol><li></li></ol><h2>Notes</h2>${listHtml('')}<h2>Decisions</h2>${listHtml('')}<h2>Next steps</h2>${todoHtml('Owner: action, by when')}`,
  },
  {
    label: 'Weekly update',
    build: () => `<p>Week of ${formatDate(todayStr(), { long: true })}</p><h2>Shipped</h2>${listHtml('')}<h2>In progress</h2>${listHtml('')}<h2>Blocked</h2>${listHtml('')}<h2>Numbers</h2>${listHtml('Waitlist: ', 'Cash runway: ')}<h2>Next week</h2>${todoHtml('')}`,
  },
  {
    label: 'Decision record',
    build: () => `<p>Decided on ${formatDate(todayStr(), { long: true })} by </p><h2>Decision</h2><p></p><h2>Why now</h2><p></p><h2>Options considered</h2><ol><li></li><li></li></ol><h2>What we give up</h2>${listHtml('')}<h2>Follow-up</h2>${todoHtml('Tell everyone affected', 'Revisit date: ')}`,
  },
  {
    label: 'Project brief',
    build: () => `<h2>Goal</h2><p></p><h2>Who it is for</h2><p></p><h2>In scope</h2>${listHtml('')}<h2>Out of scope</h2>${listHtml('')}<h2>How we measure it</h2>${listHtml('')}<h2>Milestones</h2>${todoHtml('First version', 'Pilot', 'Launch')}<h2>Open questions</h2>${listHtml('')}`,
  },
];

/* ================================================================ Editor */

// Open editors by page id, so deleting or duplicating a page can use text that is not saved yet.
const live = new Map();

function createEditor({ id, content, updatedBy }) {
  let root = null;
  let scroller = null;

  /* ---- observable state for the toolbar, menus and save label ---- */
  const state = { block: 'p', bold: false, italic: false, underline: false, strike: false, code: false, canUndo: false, canRedo: false, empty: true, status: 'saved', slash: null, link: null };
  const listeners = new Set();
  const set = (patch) => {
    let changed = false;
    for (const k in patch) if (state[k] !== patch[k]) (state[k] = patch[k]), (changed = true);
    if (changed) for (const fn of Array.from(listeners)) fn();
  };

  /* ---- selection ---- */
  const leafOf = (node) => {
    const el = node.nodeType === 1 ? node : node.parentElement;
    const leaf = el && el.closest(LEAF);
    return leaf && leaf !== root && root.contains(leaf) ? leaf : null;
  };
  const leaves = () => Array.from(root.querySelectorAll(LEAF));

  function endPos(leaf) {
    let node = leaf;
    let kids = inlineNodes(leaf);
    for (;;) {
      const last = kids[kids.length - 1];
      if (!last) return [node, 0];
      if (last.nodeName === 'BR') return [node, kids.length - 1];
      if (isText(last)) return [last, last.data.length];
      node = last;
      kids = Array.from(last.childNodes);
    }
  }
  function startPos(leaf) {
    const nodes = inlineNodes(leaf);
    let n = nodes[0];
    while (n && n.nodeType === 1 && n.nodeName !== 'BR' && n.firstChild) n = n.firstChild;
    return n && isText(n) ? [n, 0] : [leaf, 0];
  }
  // A selection edge can sit on the body or a list itself. Move it into the nearest block.
  function pin(node, offset) {
    if (leafOf(node)) return [node, offset];
    const all = leaves();
    if (!all.length) return null;
    const probe = document.createRange();
    probe.setStart(node, offset);
    const next = all.find((l) => probe.comparePoint(l, 0) >= 0);
    return next ? startPos(next) : endPos(all[all.length - 1]);
  }
  function getRange() {
    const sel = document.getSelection();
    if (!root || !sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    if (!root.contains(r.startContainer) || !root.contains(r.endContainer)) return null;
    const a = pin(r.startContainer, r.startOffset);
    const b = r.collapsed ? a : pin(r.endContainer, r.endOffset);
    if (!a || !b) return null;
    const out = document.createRange();
    out.setStart(...a);
    out.setEnd(...b);
    return out;
  }
  function select(a, b = a) {
    document.getSelection().setBaseAndExtent(a[0], a[1], b[0], b[1]);
  }
  const caretStart = (leaf) => select(startPos(leaf));
  const caretEnd = (leaf) => select(endPos(leaf));

  // Selection as a path that survives setting innerHTML (adjacent text nodes merge when parsed).
  function indexOf(node) {
    let i = -1;
    let inText = false;
    for (let c = node.parentNode.firstChild; c; c = c.nextSibling) {
      if (isText(c)) {
        if (c.data && !inText) i++, (inText = true);
      } else i++, (inText = false);
      if (c === node) return Math.max(i, 0);
    }
    return 0;
  }
  function toPath(node, offset) {
    const path = [];
    if (isText(node)) {
      for (let p = node.previousSibling; p && isText(p); p = p.previousSibling) offset += p.data.length;
    } else {
      const child = node.childNodes[offset];
      offset = child ? indexOf(child) : 1e9;
    }
    for (let n = node; n !== root; n = n.parentNode) path.unshift(indexOf(n));
    return { path, offset };
  }
  function fromPath({ path, offset }) {
    let node = root;
    for (const i of path) {
      if (!node.childNodes.length) break;
      node = node.childNodes[Math.min(i, node.childNodes.length - 1)];
    }
    return [node, Math.min(offset, isText(node) ? node.data.length : node.childNodes.length)];
  }
  function saveSel() {
    const r = getRange();
    return r && { a: toPath(r.startContainer, r.startOffset), b: toPath(r.endContainer, r.endOffset) };
  }
  const restoreSel = (s) => s && select(fromPath(s.a), fromPath(s.b));

  let lastSel = null; // where the caret was when the body lost focus
  function focus() {
    if (document.activeElement === root && getRange()) return;
    const keep = lastSel;
    root.focus({ preventScroll: true });
    if (keep) restoreSel(keep);
    else caretEnd(leaves().pop());
  }

  const headRange = (leaf, r) => {
    const h = document.createRange();
    h.setStart(leaf, 0);
    h.setEnd(r.startContainer, r.startOffset);
    return h;
  };
  const tailRange = (leaf, r) => {
    const t = document.createRange();
    t.setStart(r.endContainer, r.endOffset);
    t.setEnd(leaf, inlineCount(leaf));
    return t;
  };
  const textBefore = (leaf, r) => headRange(leaf, r).toString().replace(ZW, '');
  const atStart = (leaf, r) => !textBefore(leaf, r) && !headRange(leaf, r).cloneContents().querySelector('br');
  const atEnd = (leaf, r) => {
    const t = tailRange(leaf, r);
    return !t.toString().replace(ZW, '') && t.cloneContents().querySelectorAll('br').length <= 1;
  };

  function selectedLeaves(r) {
    const all = leaves();
    const from = all.indexOf(leafOf(r.startContainer));
    const to = all.indexOf(leafOf(r.endContainer));
    const picked = all.slice(from, to + 1);
    // Selecting a whole line often reaches the very start of the next one.
    if (picked.length > 1 && atStart(picked[picked.length - 1], { startContainer: r.endContainer, startOffset: r.endOffset })) picked.pop();
    return picked;
  }

  function caretRect() {
    const r = getRange();
    if (!r) return null;
    const c = r.cloneRange();
    c.collapse(false);
    const rects = c.getClientRects();
    if (rects.length) return rects[rects.length - 1];
    const at = c.endContainer.nodeType === 1 ? c.endContainer.childNodes[c.endOffset] : null;
    const box = (at && at.nodeName === 'BR' ? at : leafOf(c.endContainer)).getBoundingClientRect();
    return { left: box.left, right: box.left, top: box.top, bottom: box.top + (box.height && box.height < 40 ? box.height : 26) };
  }
  function reveal() {
    const rect = caretRect();
    if (!rect || !scroller) return;
    const box = scroller.getBoundingClientRect();
    if (rect.bottom > box.bottom - 48) scroller.scrollTop += rect.bottom - box.bottom + 48;
    else if (rect.top < box.top + 56) scroller.scrollTop -= box.top + 56 - rect.top;
  }

  /* ---- undo history. Owned here because structural edits bypass the browser's own stack. ---- */
  let undoStack = [];
  let redoStack = [];
  let group = { kind: '', at: 0, since: 0 };
  const snap = () => ({ html: root.innerHTML, sel: saveSel() });

  // Call before a change. Runs of typing collapse into one step.
  function record(kind = 'command') {
    const t = now();
    if (kind !== 'command' && kind === group.kind && t - group.at < 900 && t - group.since < 5000) {
      group.at = t;
      return;
    }
    group = { kind, at: t, since: t };
    undoStack.push(snap());
    if (undoStack.length > 120) undoStack.shift();
    redoStack = [];
  }
  function travel(from, to) {
    const current = snap();
    let target = from.pop();
    while (target && target.html === current.html) target = from.pop();
    if (target) {
      to.push(current);
      root.innerHTML = target.html;
      restoreSel(target.sel);
      reveal();
    }
    group = { kind: '', at: 0, since: 0 };
    changed();
  }
  const undo = () => travel(undoStack, redoStack);
  const redo = () => travel(redoStack, undoStack);

  /* ---- loading and saving ---- */
  let saved = ''; // what the editor looked like, serialized, when it last matched the store
  let lastRaw = null; // last stored content seen
  let stale = false; // the store moved on while there were local edits
  let dirty = false;
  let timer = null;
  let saveSeq = 0;
  const sent = []; // our own recent writes, so their echo is not mistaken for a remote edit

  const isEmpty = () => root.childElementCount === 1 && root.firstElementChild.nodeName === 'P' && !visibleText(root);

  function serialize() {
    if (isEmpty()) return '';
    const copy = root.cloneNode(true);
    copy.querySelectorAll('span,font').forEach(unwrap);
    const texts = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
    for (let t = texts.nextNode(); t; t = texts.nextNode()) if (t.data.includes('\u200b')) t.data = t.data.replace(ZW, '');
    copy.querySelectorAll('b,strong,i,em,u,s,strike,code,a').forEach((n) => !n.textContent && !n.querySelector('br') && n.remove());
    return sanitizeHtml(copy.innerHTML);
  }

  function load(raw) {
    const box = make('div');
    box.innerHTML = sanitizeHtml(raw);
    normalize(box);
    ensureTail(box);
    root.replaceChildren(...box.childNodes);
    saved = serialize();
    lastRaw = raw;
    stale = false;
    undoStack = [];
    redoStack = [];
    set({ empty: isEmpty(), slash: null, link: null, canUndo: false, canRedo: false });
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!root || !dirty) return;
    // Deleted meanwhile: there is nothing to write to.
    if (!db.maps.docs.has(id)) return;
    const next = serialize();
    if (next === saved) {
      dirty = false;
      set({ status: 'saved' });
      if (stale) applyRemote(lastRaw, true);
      return;
    }
    dirty = false;
    stale = false;
    saved = next;
    sent.push(next);
    if (sent.length > 30) sent.shift();
    const seq = ++saveSeq;
    updateDoc(id, { content: next }).then(
      () => seq === saveSeq && !dirty && set({ status: 'saved' }),
      () => {
        // Keep the text and try again shortly, or sooner on the next edit, blur or page switch.
        if (seq !== saveSeq) return;
        saved = null;
        dirty = true;
        clearTimeout(timer);
        if (root) timer = setTimeout(flush, 5000);
        set({ status: 'failed' });
      },
    );
  }

  function applyRemote(raw, force) {
    const scroll = scroller ? scroller.scrollTop : 0;
    const focused = document.activeElement === root;
    const sel = focused ? saveSel() : lastSel;
    if (!force && raw === lastRaw) return;
    load(raw);
    if (focused) restoreSel(sel);
    if (scroller) scroller.scrollTop = scroll;
  }

  // Called whenever the stored page changes, including after our own writes.
  function receive(raw, by) {
    if (!root || raw === lastRaw) return;
    if (by === myEmail() && sent.includes(raw)) {
      lastRaw = raw;
      return;
    }
    if (dirty) {
      lastRaw = raw;
      stale = true;
      return;
    }
    applyRemote(raw);
  }

  // Call after every change to the body.
  function changed() {
    ensureTail(root);
    dirty = true;
    clearTimeout(timer);
    timer = setTimeout(flush, SAVE_DELAY);
    set({ empty: isEmpty(), status: 'saving' });
    refresh();
  }

  /* ---- toolbar state ---- */
  function refresh() {
    const r = getRange();
    if (!r) return;
    let node = r.startContainer;
    if (!r.collapsed && isText(node) && r.startOffset === node.data.length) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      walker.currentNode = node;
      node = walker.nextNode() || node;
    }
    const el = node.nodeType === 1 ? node : node.parentElement;
    const has = (sel) => {
      const hit = el.closest(sel);
      return Boolean(hit && root.contains(hit));
    };
    const leaf = leafOf(node);
    const a = r.collapsed && el.closest('a[href]');
    const block = !leaf ? 'p' : leaf.nodeName === 'LI' ? kindOf(leaf.parentElement) : leaf.nodeName.toLowerCase();
    set({
      block,
      bold: has('b,strong'),
      italic: has('i,em'),
      underline: has('u'),
      strike: has('s,strike,del'),
      code: has('code'),
      link: a && root.contains(a) && document.activeElement === root ? a : null,
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
    });
  }

  /* ---- structural edits. None of these record or save; the commands below do. ---- */

  // Keeps the selection on the same text while blocks are rebuilt around it. `moved` maps old blocks to new.
  function keepingSelection(fn) {
    const r = getRange();
    const moved = new Map();
    const edges = r && [[r.startContainer, r.startOffset], [r.endContainer, r.endOffset]];
    fn(moved);
    if (!edges) return;
    const [a, b] = edges.map(([node, offset]) => {
      while (moved.has(node)) node = moved.get(node);
      if (!root.contains(node)) return null;
      return [node, Math.min(offset, isText(node) ? node.data.length : node.childNodes.length)];
    });
    if (a || b) select(a || b, b || a);
  }

  function rename(el, tag, moved) {
    const next = make(tag);
    next.append(...el.childNodes);
    el.replaceWith(next);
    moved.set(el, next);
    return next;
  }

  function outdent(li) {
    const list = li.parentElement;
    const parentItem = list.parentElement;
    if (parentItem.nodeName !== 'LI') return false;
    const rest = [];
    for (let n = li.nextElementSibling; n; n = n.nextElementSibling) rest.push(n);
    if (rest.length) {
      let own = nestedLists(li).pop();
      if (!own || kindOf(own) !== kindOf(list)) li.append((own = makeList(kindOf(list))));
      own.append(...rest);
    }
    parentItem.after(li);
    syncItem(li);
    pruneList(list);
    return true;
  }

  function indent(li) {
    const prev = li.previousElementSibling;
    if (!prev) return false;
    const kind = kindOf(li.parentElement);
    let list = nestedLists(prev).pop();
    if (!list || kindOf(list) !== kind) prev.append((list = makeList(kind)));
    list.append(li);
    return true;
  }

  // Take an item out of its list altogether, as a paragraph.
  function lift(li, moved) {
    while (outdent(li));
    const list = li.parentElement;
    const p = make('p');
    const nested = nestedLists(li);
    p.append(...inlineNodes(li));
    const after = makeList(kindOf(list));
    while (li.nextElementSibling) after.append(li.nextElementSibling);
    list.after(p, ...nested);
    if (after.children.length) {
      const last = nested[nested.length - 1] || p;
      last.after(after);
      joinLists(last, after);
    }
    li.remove();
    pruneList(list);
    fill(p);
    moved.set(li, p);
    return p;
  }

  function convertList(list, kind) {
    if (kindOf(list) === kind) return list;
    const next = makeList(kind);
    next.append(...list.children);
    list.replaceWith(next);
    Array.from(next.children).forEach(syncItem);
    return next;
  }

  function applyBlock(targets, type, moved) {
    if (['ul', 'ol', 'todo'].includes(type)) {
      const lists = new Set();
      for (const leaf of targets) {
        if (leaf.nodeName === 'LI') lists.add(leaf.parentElement);
        else {
          const li = rename(leaf, 'li', moved);
          const list = makeList(type);
          li.replaceWith(list);
          list.append(li);
          syncItem(li);
          joinLists(list.previousElementSibling, list);
        }
      }
      lists.forEach((l) => l.isConnected && convertList(l, type));
      for (const el of Array.from(root.children)) if (isList(el) && kindOf(el) === type && el.isConnected) joinLists(el, el.nextElementSibling);
      return;
    }
    const blocks = targets.map((leaf) => {
      const p = leaf.nodeName === 'LI' ? lift(leaf, moved) : leaf;
      return p.nodeName.toLowerCase() === type ? p : rename(p, type, moved);
    });
    if (type !== 'pre') return;
    // Several lines become one code block, without inline formatting.
    const pre = blocks[0];
    for (const b of blocks.slice(1)) {
      pre.append(make('br'), ...b.childNodes);
      moved.set(b, pre);
      b.remove();
    }
    pre.querySelectorAll('b,strong,i,em,u,s,strike,del,code,a,mark').forEach(unwrap);
    fill(pre);
  }

  // Append `from`'s text to `into` and remove `from`. Leaves the caret at the seam.
  function merge(into, from) {
    if (leafText(from)) {
      dropTrailingBreak(into);
      if (leafText(into) === '') inlineNodes(into).forEach((n) => n.remove());
      const seam = endPos(into);
      dropTrailingBreak(from);
      const nodes = inlineNodes(from);
      const before = into.childNodes[inlineCount(into)] || null;
      nodes.forEach((n) => into.insertBefore(n, before));
      removeLeaf(from);
      fill(into);
      select(seam);
    } else {
      removeLeaf(from);
      fill(into);
      caretEnd(into);
    }
  }

  // Remove a block but keep the lists nested under it.
  function removeLeaf(leaf) {
    const list = leaf.parentElement;
    if (leaf.nodeName === 'LI') {
      const kids = nestedLists(leaf).flatMap((l) => Array.from(l.children));
      leaf.replaceWith(...kids);
      kids.forEach(syncItem);
      pruneList(list);
    } else {
      const { previousElementSibling: a, nextElementSibling: b } = leaf;
      leaf.remove();
      if (isList(a) && isList(b)) joinLists(a, b);
    }
  }

  function coversAll(r) {
    if (r.collapsed) return false;
    const all = leaves();
    const first = leafOf(r.startContainer);
    const last = leafOf(r.endContainer);
    return first === all[0] && last === all[all.length - 1] && atStart(first, r) && atEnd(last, r);
  }

  function deleteSelection() {
    const r = getRange();
    if (!r || r.collapsed) return;
    const all = leaves();
    const first = leafOf(r.startContainer);
    let last = leafOf(r.endContainer);
    if (coversAll(r)) {
      root.replaceChildren(emptyBlock());
      caretStart(root.firstElementChild);
      return;
    }
    if (first === last) {
      r.deleteContents();
      fill(first);
      select([r.startContainer, r.startOffset]);
      if (!leafText(first)) caretStart(first);
      return;
    }
    const from = all.indexOf(first);
    const to = all.indexOf(last);
    if (atStart(first, r) && atStart(last, { startContainer: r.endContainer, startOffset: r.endOffset })) {
      last = all[to - 1];
      r.setEnd(...endPos(last));
    }
    const between = all.slice(from + 1, all.indexOf(last));
    r.deleteContents();
    for (const leaf of between) if (root.contains(leaf)) removeLeaf(leaf);
    if (last !== first && root.contains(last)) merge(first, last);
    else {
      fill(first);
      caretEnd(first);
    }
    // Anything the range emptied out entirely.
    root.querySelectorAll('ul:empty,ol:empty').forEach((l) => l.remove());
  }

  function insertNodes(...nodes) {
    const r = getRange();
    const leaf = leafOf(r.startContainer);
    if (!leafText(leaf)) {
      // Drop the placeholder line break so the text does not sit above an extra line.
      const only = inlineNodes(leaf);
      if (only.length === 1 && only[0].nodeName === 'BR') {
        only[0].remove();
        r.setStart(leaf, 0);
        r.collapse(true);
      }
    }
    const frag = document.createDocumentFragment();
    frag.append(...nodes);
    const last = nodes[nodes.length - 1];
    r.insertNode(frag);
    if (isText(last)) select([last, last.data.length]);
    else select([last.parentNode, Array.prototype.indexOf.call(last.parentNode.childNodes, last) + 1]);
  }

  function insertBreak() {
    const r = getRange();
    const leaf = leafOf(r.startContainer);
    const tail = tailRange(leaf, r);
    const needsLine = !tail.toString() && !tail.cloneContents().querySelector('br');
    const br = make('br');
    r.insertNode(br);
    if (needsLine) br.after(make('br'));
    select([br.parentNode, Array.prototype.indexOf.call(br.parentNode.childNodes, br) + 1]);
  }

  // The empty paragraph right after a block, made if it is not there yet.
  function paragraphAfter(block) {
    const next = block.nextElementSibling;
    if (next && next.nodeName === 'P' && !visibleText(next)) return next;
    const p = emptyBlock();
    block.after(p);
    return p;
  }

  function splitBlock() {
    const r = getRange();
    const leaf = leafOf(r.startContainer);
    const tag = leaf.nodeName;
    const isItem = tag === 'LI';

    if (tag === 'PRE') {
      // Enter on an empty last line leaves the code block.
      const brs = tailRange(leaf, r).cloneContents().querySelectorAll('br').length;
      const head = headRange(leaf, r).cloneContents();
      while (head.lastChild && isText(head.lastChild) && !head.lastChild.data) head.lastChild.remove();
      if (atEnd(leaf, r) && brs && head.lastChild && head.lastChild.nodeName === 'BR') {
        leaf.normalize();
        while (leaf.lastChild && leaf.lastChild.nodeName === 'BR') leaf.lastChild.remove();
        fill(leaf);
        caretStart(paragraphAfter(leaf));
      } else insertBreak();
      return;
    }

    if (!leafText(leaf) && !leaf.querySelector(':scope > br + br')) {
      if (isItem) {
        if (leaf.parentElement.parentElement.nodeName === 'LI') keepingSelection(() => outdent(leaf));
        else caretStart(lift(leaf, new Map()));
        return;
      }
      if (tag !== 'P') {
        caretStart(rename(leaf, 'p', new Map()));
        return;
      }
    }

    const sibling = (t) => {
      const el = emptyBlock(t);
      if (isItem && kindOf(leaf.parentElement) === 'todo') el.setAttribute('data-checked', 'false');
      return el;
    };
    if (leafText(leaf) && atStart(leaf, r)) {
      leaf.before(sibling(isItem ? 'li' : 'p'));
      caretStart(leaf);
      return;
    }
    if (atEnd(leaf, r)) {
      const next = sibling(isItem ? 'li' : 'p');
      tailRange(leaf, r).deleteContents();
      const nested = isItem && nestedLists(leaf)[0];
      if (nested) {
        nested.prepend(next);
        syncItem(next);
      } else leaf.after(next);
      fill(leaf);
      caretStart(next);
      return;
    }
    const next = make(tag);
    next.append(tailRange(leaf, r).extractContents());
    if (isItem) next.append(...nestedLists(leaf));
    leaf.after(next);
    if (isItem) syncItem(next);
    fill(leaf);
    fill(next);
    caretStart(next);
  }

  function neighbour(leaf, step) {
    const all = leaves();
    return all[all.indexOf(leaf) + step] || null;
  }

  // Backspace at the start of a block. Returns false when there is nothing to do.
  function joinBackward(leaf) {
    if (leaf.nodeName === 'LI') {
      if (leaf.parentElement.parentElement.nodeName === 'LI') keepingSelection(() => outdent(leaf));
      else keepingSelection((moved) => lift(leaf, moved));
      return;
    }
    if (leaf.nodeName !== 'P') {
      keepingSelection((moved) => rename(leaf, 'p', moved));
      return;
    }
    const above = leaf.previousElementSibling;
    if (!above) return;
    if (above.nodeName === 'HR') above.remove();
    else merge(neighbour(leaf, -1), leaf);
  }
  function joinForward(leaf) {
    const below = leaf.nodeName !== 'LI' && leaf.nextElementSibling;
    const next = neighbour(leaf, 1);
    if (below && below.nodeName === 'HR') below.remove();
    else if (next) {
      const after = leaf.nodeName === 'LI' && !leaf.contains(next) && leaf.closest('.doc-body > *').nextElementSibling;
      if (after && after.nodeName === 'HR' && !leaf.closest('.doc-body > *').contains(next)) after.remove();
      else merge(leaf, next);
    }
  }

  function insertDivider(leaf) {
    const block = leaf.nodeName === 'LI' ? lift(leaf, new Map()) : leaf;
    const hr = make('hr');
    if (leafText(block)) block.after(hr);
    else block.replaceWith(hr);
    caretStart(paragraphAfter(hr));
  }

  /* ---- commands ---- */
  function command(fn) {
    if (!root) return;
    focus();
    record();
    fn();
    changed();
    reveal();
  }

  const setBlock = (type, { toggle = false } = {}) =>
    command(() => {
      const r = getRange();
      if (type === 'hr') return insertDivider(leafOf(r.endContainer));
      const targets = selectedLeaves(r);
      const same = targets.every((l) => (l.nodeName === 'LI' ? kindOf(l.parentElement) : l.nodeName.toLowerCase()) === type);
      if (same && !toggle) return;
      keepingSelection((moved) => applyBlock(targets, same ? 'p' : type, moved));
    });

  let busy = false; // execCommand fires its own input events
  function exec(name, value) {
    busy = true;
    // Bold text is drawn at weight 500, which execCommand does not recognise as bold. This class
    // makes it 700 for the duration of the call so toggling works both ways.
    root.classList.add('is-formatting');
    document.execCommand('styleWithCSS', false, false);
    document.execCommand(name, false, value);
    const on = ['bold', 'italic', 'underline', 'strikeThrough'].map((n) => document.queryCommandState(n));
    root.classList.remove('is-formatting');
    busy = false;
    root.querySelectorAll('[style]').forEach((n) => n.removeAttribute('style'));
    return on;
  }

  function format(name) {
    if (!root) return;
    focus();
    if (leafOf(getRange().startContainer).nodeName === 'PRE') return;
    const collapsed = getRange().collapsed;
    record();
    const [bold, italic, underline, strike] = exec(name);
    // With no selection the browser remembers the style for the next character; show that.
    if (collapsed) set({ bold, italic, underline, strike });
    else changed();
  }

  // Put the caret just outside an inline element so typing continues unstyled.
  function stepOut(el) {
    const gap = document.createTextNode('\u200b');
    el.after(gap);
    select([gap, 1]);
  }

  const toggleCode = () =>
    command(() => {
      const r = getRange();
      const leaf = leafOf(r.startContainer);
      if (leaf.nodeName === 'PRE') return;
      const el = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
      const code = el.closest('code');
      if (code) {
        if (r.collapsed && visibleText(code)) stepOut(code);
        else keepingSelection(() => unwrap(code));
        return;
      }
      if (r.collapsed) {
        const next = make('code');
        const text = document.createTextNode('\u200b');
        next.append(text);
        insertNodes(next);
        select([text, 1]);
        return;
      }
      const made = selectedLeaves(r).map((l) => {
        const part = document.createRange();
        const first = l === leaf;
        const last = l === leafOf(r.endContainer);
        part.setStart(first ? r.startContainer : l, first ? r.startOffset : 0);
        part.setEnd(last ? r.endContainer : l, last ? r.endOffset : inlineCount(l));
        const wrap = make('code');
        wrap.append(part.extractContents());
        wrap.querySelectorAll('code').forEach(unwrap);
        if (wrap.textContent) part.insertNode(wrap);
        return wrap;
      }).filter((n) => n.isConnected);
      if (made.length) select([made[0], 0], [made[made.length - 1], made[made.length - 1].childNodes.length]);
    });

  async function editLink() {
    if (!root) return;
    focus();
    const r = getRange();
    if (leafOf(r.startContainer).nodeName === 'PRE') return;
    const el = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
    const existing = el.closest('a');
    const keep = saveSel();
    set({ link: null });
    const typed = await promptDialog({
      title: existing ? 'Edit link' : 'Add link',
      label: 'Address',
      value: existing ? existing.getAttribute('href') || '' : '',
      placeholder: 'https://',
      confirmLabel: existing ? 'Save' : 'Add',
    });
    if (!root) return;
    lastSel = keep;
    focus();
    restoreSel(keep);
    if (typed === null) return;
    const href = toHref(typed);
    if (!href) {
      toast('Use a web address or an email address');
      return;
    }
    command(() => {
      const range = getRange();
      if (existing && root.contains(existing)) existing.setAttribute('href', href);
      else if (range.collapsed) insertLink(href, typed);
      else exec('createLink', href);
    });
  }
  function insertLink(href, typed) {
    const a = make('a');
    a.setAttribute('href', href);
    a.textContent = linkLabel(href, typed);
    insertNodes(a);
    stepOut(a);
  }
  const removeLink = () => {
    const a = state.link;
    if (a && root.contains(a)) command(() => keepingSelection(() => unwrap(a)));
  };

  const toggleItem = (li) => {
    record();
    li.setAttribute('data-checked', String(li.getAttribute('data-checked') !== 'true'));
    changed();
  };

  function insertPlain(text) {
    const nodes = [];
    text.split(/\r?\n/).forEach((line, i) => {
      if (i) nodes.push(make('br'));
      if (line) nodes.push(document.createTextNode(line));
    });
    if (!nodes.length) return;
    insertNodes(...nodes);
    if (nodes[nodes.length - 1].nodeName === 'BR') {
      const r = getRange();
      const tail = tailRange(leafOf(r.startContainer), r);
      if (!tail.toString() && !tail.cloneContents().querySelector('br')) nodes[nodes.length - 1].after(make('br'));
    }
  }

  function insertBlocks(blocks) {
    const r = getRange();
    const leaf = leafOf(r.startContainer);
    const tail = tailRange(leaf, r).extractContents();
    const hasTail = Boolean(tail.textContent.replace(ZW, ''));
    let last = leaf;

    if (leaf.nodeName === 'LI') {
      // Inside a list everything pasted becomes items.
      const holder = make('div');
      holder.append(...blocks);
      const items = Array.from(holder.querySelectorAll(LEAF)).filter((l) => leafText(l));
      items.forEach((item, i) => {
        if (i === 0) {
          dropTrailingBreak(leaf);
          const before = leaf.childNodes[inlineCount(leaf)] || null;
          inlineNodes(item).forEach((n) => leaf.insertBefore(n, before));
          return;
        }
        const li = make('li');
        li.append(...inlineNodes(item));
        if (item.getAttribute('data-checked') === 'true') li.setAttribute('data-checked', 'true');
        if (i === 1) li.append(...nestedLists(leaf));
        last.after(li);
        syncItem(li);
        last = li;
      });
    } else {
      const wasEmpty = !leafText(leaf);
      const rest = [...blocks];
      if (!wasEmpty && rest[0].nodeName === 'P') {
        dropTrailingBreak(leaf);
        leaf.append(...rest.shift().childNodes);
      }
      leaf.after(...rest);
      const lastBlock = rest[rest.length - 1];
      if (lastBlock) last = lastBlock.matches(LEAF) ? lastBlock : Array.from(lastBlock.querySelectorAll(LEAF)).pop();
      if (!last || (hasTail && last.nodeName === 'PRE')) {
        last = emptyBlock();
        lastBlock.after(last);
      }
      if (wasEmpty) leaf.remove();
      else fill(leaf);
    }
    if (hasTail) dropTrailingBreak(last);
    const seam = endPos(last);
    if (hasTail) last.insertBefore(tail, last.childNodes[inlineCount(last)] || null);
    fill(last);
    select(seam[0] === last && !leafText(last) ? [last, 0] : seam);
  }

  function insertTransfer(data) {
    const text = data.getData('text/plain').replace(/\r\n?/g, '\n');
    const markup = data.getData('text/html');
    if (!text && !markup) return;
    command(() => {
      const before = getRange();
      const url = URL_ONLY.test(text.trim()) && toHref(text);
      const leaf = leafOf(before.startContainer);
      if (leaf.nodeName !== 'PRE' && url && !before.collapsed && leaf === leafOf(before.endContainer)) return void exec('createLink', url);
      deleteSelection();
      const at = leafOf(getRange().startContainer);
      if (at.nodeName === 'PRE') return insertPlain(text);
      if (url) return insertLink(url, text.trim());
      let blocks;
      if (markup) blocks = Array.from(cleanPaste(markup).children).filter((b) => b.nodeName === 'HR' || visibleText(b));
      else {
        blocks = text.replace(/\n+$/, '').split('\n').map((line) => {
          const p = make('p');
          p.textContent = line;
          fill(p);
          return p;
        });
        // A single blank line between paragraphs is spacing the page already has.
        blocks = blocks.filter((p, i) => leafText(p) || (i && !leafText(blocks[i - 1])));
      }
      if (!blocks.length) return text.trim() ? insertPlain(text) : undefined;
      if (blocks.length === 1 && blocks[0].nodeName === 'P') insertNodes(...blocks[0].childNodes);
      else insertBlocks(blocks);
    });
  }

  function applyTemplate(markup) {
    command(() => {
      const box = make('div');
      box.innerHTML = sanitizeHtml(markup);
      normalize(box);
      box.querySelectorAll(LEAF).forEach(fill);
      root.replaceChildren(...box.childNodes);
      const all = leaves();
      caretEnd(all.find((l) => !leafText(l)) || all[0]);
    });
  }

  /* ---- typing shortcuts ---- */
  const MARKDOWN = [
    [/^# $/, 'h1'],
    [/^## $/, 'h2'],
    [/^### $/, 'h3'],
    [/^[-*] $/, 'ul'],
    [/^1[.)] $/, 'ol'],
    [/^\[ ?\] $/, 'todo'],
    [/^> $/, 'blockquote'],
    [/^(---|—-)$/, 'hr'],
    [/^```$/, 'pre'],
  ];

  function shortcuts(typed) {
    const r = getRange();
    if (!r || !r.collapsed) return;
    const leaf = leafOf(r.startContainer);
    if (!leaf || leaf.nodeName === 'PRE') return;
    const before = textBefore(leaf, r);
    const end = typed[typed.length - 1];

    if (' -`'.includes(end) && before.length <= 4) {
      const hit = MARKDOWN.find(([re]) => re.test(before));
      const allowed = hit && (leaf.nodeName === 'P' || (hit[1] === 'todo' && leaf.nodeName === 'LI' && kindOf(leaf.parentElement) === 'ul'));
      if (allowed && !((hit[1] === 'hr' || hit[1] === 'pre') && !atEnd(leaf, r))) {
        record();
        headRange(leaf, r).deleteContents();
        fill(leaf);
        caretStart(leaf);
        if (hit[1] === 'hr') insertDivider(leaf);
        else keepingSelection((moved) => applyBlock([leaf], hit[1], moved));
        return;
      }
    }

    const node = r.startContainer;
    if (!isText(node)) return;
    const own = node.data.slice(0, r.startOffset);
    if (end === '`') {
      const m = own.match(/`([^`]+)`$/);
      if (m && !node.parentElement.closest('code')) {
        record();
        const part = document.createRange();
        part.setStart(node, r.startOffset - m[0].length);
        part.setEnd(node, r.startOffset);
        part.deleteContents();
        const code = make('code');
        code.textContent = m[1];
        part.insertNode(code);
        stepOut(code);
      }
    } else if (end === ' ') {
      const m = own.match(/(^|\s)(https?:\/\/[^\s]+[^\s.,;:!?)])[.,;:!?)]? $/i);
      if (m && !node.parentElement.closest('a,code')) {
        record();
        const start = m.index + m[1].length;
        const after = node.splitText(start + m[2].length);
        const urlNode = node.splitText(start);
        const a = make('a');
        a.setAttribute('href', m[2]);
        urlNode.replaceWith(a);
        a.append(urlNode);
        select([after, own.length - start - m[2].length]);
      }
    }
  }

  /* ---- slash menu ---- */
  function trackSlash(typed) {
    const r = getRange();
    const leaf = r && r.collapsed && leafOf(r.startContainer);
    const open = state.slash;
    if (!leaf || leaf.nodeName === 'PRE' || (!open && !(typed && typed.endsWith('/')))) {
      if (open) set({ slash: null });
      return;
    }
    const m = textBefore(leaf, r).match(open ? /(?:^|\s)\/((?:[^\s/][^/]{0,20})?)$/ : /(?:^|\s)\/()$/);
    const items = m ? slashMatches(m[1]) : [];
    if (!items.length) {
      if (open) set({ slash: null });
      return;
    }
    if (open && open.query === m[1]) return;
    set({ slash: { query: m[1], items, index: 0, rect: open ? open.rect : caretRect() } });
  }
  const moveSlash = (index) => set({ slash: { ...state.slash, index } });
  function pickSlash(item) {
    const { query } = state.slash;
    set({ slash: null });
    command(() => {
      const r = getRange();
      const n = query.length + 1;
      if (isText(r.startContainer) && r.startOffset >= n) {
        r.setStart(r.startContainer, r.startOffset - n);
        const leaf = leafOf(r.startContainer);
        r.deleteContents();
        fill(leaf);
        select(leafText(leaf) ? [r.startContainer, r.startOffset] : [leaf, 0]);
      } else {
        const sel = document.getSelection();
        for (let i = 0; i < n; i++) sel.modify('extend', 'backward', 'character');
        deleteSelection();
      }
      const leaf = leafOf(getRange().startContainer);
      if (item.id === 'hr') insertDivider(leaf);
      else keepingSelection((moved) => applyBlock([leaf], item.id, moved));
    });
  }

  /* ---- events ---- */
  function onBeforeInput(e) {
    const type = e.inputType;
    if (busy) return;
    if (type === 'historyUndo' || type === 'historyRedo') {
      e.preventDefault();
      if (type === 'historyUndo') undo();
      else redo();
      return;
    }
    if (type.startsWith('format')) {
      e.preventDefault();
      const name = { formatBold: 'bold', formatItalic: 'italic', formatUnderline: 'underline', formatStrikeThrough: 'strikeThrough' }[type];
      if (name) format(name);
      return;
    }
    if (type === 'insertFromPaste' || type === 'insertFromDrop' || type === 'deleteByDrag') {
      e.preventDefault();
      return;
    }
    if (e.isComposing) {
      record('type');
      return;
    }
    const r = getRange();
    if (!r) return;
    const leaf = leafOf(r.startContainer);
    const multi = leaf !== leafOf(r.endContainer);
    const run = (fn) => {
      e.preventDefault();
      command(fn);
    };
    if (type === 'insertParagraph') run(() => (deleteSelection(), splitBlock()));
    else if (type === 'insertLineBreak') run(() => (deleteSelection(), leafOf(getRange().startContainer).nodeName === 'PRE' ? splitBlock() : insertBreak()));
    else if (type.startsWith('delete')) {
      if (multi || coversAll(r)) run(deleteSelection);
      else if (r.collapsed && type.endsWith('Backward') && atStart(leaf, r)) {
        const nothing = leaf.nodeName === 'P' && !leaf.previousElementSibling;
        if (nothing) e.preventDefault();
        else run(() => joinBackward(leaf));
      } else if (r.collapsed && type.endsWith('Forward') && atEnd(leaf, r)) run(() => joinForward(leaf));
      else record('delete');
    } else if (multi && e.data) {
      run(() => {
        deleteSelection();
        insertNodes(document.createTextNode(e.data));
      });
    } else record('type');
  }

  function onInput(e) {
    if (busy) return;
    root.querySelectorAll('[style]').forEach((n) => n.removeAttribute('style'));
    // The browser occasionally leaves loose text or a stray element in the body.
    if (!root.childElementCount || Array.from(root.childNodes).some((n) => n.nodeType !== 1 || !n.matches('p,h1,h2,h3,blockquote,pre,ul,ol,hr'))) {
      const sel = document.getSelection();
      const at = [sel.anchorNode, sel.anchorOffset];
      normalize(root);
      if (at[0] && at[0] !== root && root.contains(at[0])) select(at);
      else caretEnd(leaves().pop());
    }
    if (!e.isComposing && e.inputType === 'insertText' && e.data) shortcuts(e.data);
    changed();
    trackSlash(e.inputType && e.inputType.startsWith('insert') ? e.data : '');
  }

  function onKeyDown(e) {
    if (e.isComposing) return;
    const { slash } = state;
    if (slash) {
      const n = slash.items.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        moveSlash((slash.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pickSlash(slash.items[slash.index]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        set({ slash: null });
        return;
      }
    }
    if (e.key === 'Tab') {
      const r = getRange();
      const leaf = r && leafOf(r.startContainer);
      if (!leaf) return;
      if (leaf.nodeName === 'PRE') {
        if (e.shiftKey) return;
        e.preventDefault();
        command(() => (deleteSelection(), insertNodes(document.createTextNode('  '))));
      } else if (leaf.nodeName === 'LI') {
        e.preventDefault();
        const items = selectedLeaves(r).filter((l) => l.nodeName === 'LI');
        const outer = items.filter((li) => !items.some((o) => o !== li && o.contains(li)));
        command(() => keepingSelection(() => outer.forEach(e.shiftKey ? outdent : indent)));
      }
      return;
    }
    if (!modKey(e) || e.altKey) return;
    const key = e.key.toLowerCase();
    const run = (fn) => {
      e.preventDefault();
      e.stopPropagation(); // Cmd+K also opens the command palette elsewhere
      fn();
    };
    if (key === 'z') run(e.shiftKey ? redo : undo);
    else if (key === 'y' && !isMac) run(redo);
    else if (key === 'b' && !e.shiftKey) run(() => format('bold'));
    else if (key === 'i' && !e.shiftKey) run(() => format('italic'));
    else if (key === 'u' && !e.shiftKey) run(() => format('underline'));
    else if (key === 'x' && e.shiftKey) run(() => format('strikeThrough'));
    else if (key === 'e' && !e.shiftKey) run(toggleCode);
    else if (key === 'k' && !e.shiftKey) run(editLink);
    else if (key === 's' && !e.shiftKey) run(flush);
    else if (key === 'enter') {
      const r = getRange();
      const leaf = r && leafOf(r.startContainer);
      if (leaf && leaf.hasAttribute('data-checked')) run(() => toggleItem(leaf));
      else if (leaf && leaf.nodeName === 'PRE') {
        run(() => command(() => caretStart(paragraphAfter(leaf))));
      }
    }
  }

  // The drawn checkbox is in the item's left padding, so it is found by position.
  function checkboxAt(e) {
    const li = e.target.closest && e.target.closest('ul[data-type="todo"] > li');
    if (!li || !root.contains(li)) return null;
    const box = li.getBoundingClientRect();
    return e.clientX >= box.left - 4 && e.clientX < box.left + 26 && e.clientY < box.top + 30 ? li : null;
  }
  function onMouseDown(e) {
    if (e.button !== 0) return;
    const li = checkboxAt(e);
    if (!li) return;
    e.preventDefault();
    toggleItem(li);
  }
  function onClick(e) {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault();
    if (e.metaKey || e.ctrlKey) followLink(a.getAttribute('href'));
  }
  function onPaste(e) {
    e.preventDefault();
    insertTransfer(e.clipboardData);
  }
  function onDrop(e) {
    e.preventDefault();
    const point = document.caretRangeFromPoint
      ? document.caretRangeFromPoint(e.clientX, e.clientY)
      : document.caretPositionFromPoint && document.caretPositionFromPoint(e.clientX, e.clientY);
    root.focus({ preventScroll: true });
    if (point) select(point.startContainer ? [point.startContainer, point.startOffset] : [point.offsetNode, point.offset]);
    insertTransfer(e.dataTransfer);
  }
  function onBlur() {
    lastSel = saveSel() || lastSel;
    set({ slash: null, link: null });
    flush();
  }
  function onSelection() {
    if (!root || document.activeElement !== root) return;
    refresh();
    if (state.slash) trackSlash('');
  }
  const onHide = () => document.visibilityState === 'hidden' && flush();
  const onScroll = () => {
    if (state.slash) set({ slash: { ...state.slash, rect: caretRect() } });
    else if (state.link) for (const fn of Array.from(listeners)) fn('scroll');
  };
  const stop = (e) => e.preventDefault();

  const bodyEvents = { beforeinput: onBeforeInput, input: onInput, keydown: onKeyDown, mousedown: onMouseDown, click: onClick, paste: onPaste, drop: onDrop, dragstart: stop, blur: onBlur, focus: refresh };

  function mount(el, scrollEl) {
    root = el;
    scroller = scrollEl;
    document.execCommand('defaultParagraphSeparator', false, 'p');
    load(content || '');
    for (const [name, fn] of Object.entries(bodyEvents)) root.addEventListener(name, fn);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('selectionchange', onSelection);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    live.set(id, api);
    return () => {
      flush();
      live.delete(id);
      document.removeEventListener('selectionchange', onSelection);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      scroller.removeEventListener('scroll', onScroll);
      for (const [name, fn] of Object.entries(bodyEvents)) root.removeEventListener(name, fn);
      root = null;
    };
  }

  const api = {
    id,
    state,
    subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    mount,
    receive,
    flush,
    current: () => (root ? serialize() : null),
    setBlock,
    format,
    toggleCode,
    editLink,
    removeLink,
    undo: () => (focus(), undo()),
    redo: () => (focus(), redo()),
    moveSlash,
    pickSlash,
    applyTemplate,
    rememberSelection: () => (lastSel = saveSel() || lastSel),
    focusStart: () => {
      root.focus({ preventScroll: true });
      caretStart(leaves()[0]);
    },
    focusEnd: () => {
      const last = root.lastElementChild;
      root.focus({ preventScroll: true });
      // Clicking below a list or quote starts a fresh paragraph after it.
      if (last.nodeName !== 'P') root.append(emptyBlock());
      caretEnd(leaves().pop());
    },
  };
  return api;
}

// Re-render only when the picked value changes.
function useEditor(ed, pick) {
  const [, force] = useReducer((x) => x + 1, 0);
  const value = pick(ed.state);
  const seen = useRef(value);
  seen.current = value;
  useEffect(() => {
    const check = (why) => (why === 'scroll' || pick(ed.state) !== seen.current) && force();
    check();
    return ed.subscribe(check);
  }, [ed]);
  return value;
}

/* ================================================================ Page actions */

const titleOf = (doc) => doc.title || 'Untitled';

function newPage(parentId = null) {
  const id = createDoc({ title: '', parentId });
  nav(docHref(id));
}

function copyLink(id) {
  copyText(`${location.origin}${location.pathname}${docHref(id)}`);
  toast('Link copied');
}

function siblingsOf(parentId) {
  return db.docs.filter((d) => (d.parentId || null) === (parentId || null));
}

function duplicatePage(doc) {
  const content = live.get(doc.id)?.current() ?? doc.content;
  const siblings = siblingsOf(doc.parentId);
  const next = siblings[siblings.findIndex((d) => d.id === doc.id) + 1];
  const id = createDoc({ title: `${titleOf(doc)} copy`, parentId: doc.parentId || null, content });
  if (next) updateDoc(id, { order: orderBetween(doc, next) });
  nav(docHref(id));
}

async function removePage(doc) {
  const open = location.hash.split('?')[0];
  const editor = live.get(doc.id);
  const latest = editor && editor.current();
  const removed = (await deleteDoc(doc.id)).map((d) => (d.id === doc.id && latest !== null && latest !== undefined ? { ...d, content: latest, text: htmlToText(latest).slice(0, 20000) } : d));
  if (!removed.length) return;
  const wasOpen = removed.some((d) => docHref(d.id) === open);
  if (wasOpen) nav('/docs', { replace: true });
  const nested = removed.length - 1;
  toast(nested ? `Page and ${plural(nested, 'subpage')} deleted` : 'Page deleted', {
    action: {
      label: 'Undo',
      onClick: () => {
        restoreDocs(removed);
        if (wasOpen) nav(open);
      },
    },
  });
}

function pageMenu(doc, { header = false } = {}) {
  return [
    !header && { label: doc.pinned ? 'Unpin' : 'Pin', icon: 'pin', onSelect: () => updateDoc(doc.id, { pinned: !doc.pinned }) },
    header && { label: 'Add subpage', icon: 'plus', onSelect: () => newPage(doc.id) },
    { label: 'Duplicate', icon: 'copy', onSelect: () => duplicatePage(doc) },
    !header && { label: 'Copy link', icon: 'link', onSelect: () => copyLink(doc.id) },
    doc.parentId && { label: 'Move to top level', icon: 'corner-down-left', onSelect: () => updateDoc(doc.id, { parentId: null, order: now() }) },
    { divider: true },
    { label: 'Delete', icon: 'trash-2', danger: true, onSelect: () => removePage(doc) },
  ];
}

/* ================================================================ Page tree */

// Children by parent. A page whose parent is gone, or that ended up inside itself, shows at the top level.
function buildTree(docs) {
  const byId = new Map(docs.map((d) => [d.id, d]));
  const parentOf = new Map();
  for (const d of docs) {
    const seen = new Set([d.id]);
    let up = d.parentId;
    while (up && byId.has(up) && !seen.has(up)) {
      seen.add(up);
      up = byId.get(up).parentId;
    }
    parentOf.set(d.id, d.parentId && byId.has(d.parentId) && !seen.has(up) ? d.parentId : null);
  }
  const children = new Map([[null, []]]);
  for (const d of docs) {
    const key = parentOf.get(d.id);
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(d);
  }
  const ancestors = (id) => {
    const out = [];
    for (let up = parentOf.get(id); up; up = parentOf.get(up)) out.unshift(byId.get(up));
    return out;
  };
  return { children, parentOf, ancestors };
}

const COLLAPSED_KEY = 'runway.docs.collapsed';
function readCollapsed() {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]'));
  } catch {
    return new Set();
  }
}

function TreeRow({ doc, depth = 0, active, hasChildren, open, onToggle, drop, drag, pinned }) {
  const zone = drop && drop.id === doc.id ? drop.zone : null;
  return html`<div
    class=${cx('doc-row', active && 'is-active', zone && `is-drop-${zone}`, zone === 'after' && open && 'is-drop-child', drag && drag.id === doc.id && 'is-dragging')}
    style=${`--depth:${Math.min(depth, 8)}`}
    onContextMenu=${(e) => openContextMenu(e, pageMenu(doc))}
    ...${drag ? drag.handlers(doc) : {}}
  >
    ${hasChildren
      ? html`<button type="button" class=${cx('doc-row-toggle', open && 'is-open')} aria-label=${open ? `Collapse ${titleOf(doc)}` : `Expand ${titleOf(doc)}`} aria-expanded=${open ? 'true' : 'false'} onClick=${() => onToggle(doc.id)}>
          <${Icon} name="chevron-right" size=${14} />
        </button>`
      : html`<span class="doc-row-toggle" />`}
    <a class="doc-row-link" href=${docHref(doc.id)} draggable="false" data-id=${doc.id} aria-current=${active ? 'page' : undefined} title=${titleOf(doc)}>
      <span class="doc-row-icon"><${Icon} name=${pinned ? 'pin' : 'file-text'} /></span>
      <span class=${cx('truncate', !doc.title && 'muted')}>${titleOf(doc)}</span>
    </a>
    <span class="doc-row-actions">
      <${IconButton} icon="ellipsis" label="Page actions" size="sm" iconSize=${14} aria-haspopup="menu" onClick=${(e) => openMenu(e.currentTarget, pageMenu(doc), { align: 'end' })} />
      <${IconButton} icon="plus" label="Add subpage" size="sm" iconSize=${14} onClick=${() => newPage(doc.id)} />
    </span>
  </div>`;
}

function PageTree({ docs, tree, docId, collapsed, setCollapsed }) {
  const pinned = useMemo(() => docs.filter((d) => d.pinned), [docs]);
  const [dragId, setDragId] = useState(null);
  const [drop, setDrop] = useState(null); // { id, zone: 'before' | 'inside' | 'after' }
  const hover = useRef({ id: null, timer: null });

  const toggle = (id, force) => {
    const next = new Set(collapsed);
    const close = force === undefined ? !next.has(id) : force;
    if (close) next.add(id);
    else next.delete(id);
    setCollapsed(next);
  };

  const endDrag = () => {
    clearTimeout(hover.current.timer);
    hover.current = { id: null, timer: null };
    setDragId(null);
    setDrop(null);
  };
  const expanded = (id) => Boolean(tree.children.get(id)) && !collapsed.has(id);

  const zoneFor = (e, doc) => {
    if (!dragId || doc.id === dragId || tree.ancestors(doc.id).some((a) => a.id === dragId)) return null;
    const box = e.currentTarget.getBoundingClientRect();
    const y = (e.clientY - box.top) / box.height;
    return y < 0.28 ? 'before' : y > 0.72 ? 'after' : 'inside';
  };
  const commitDrop = (doc, zone) => {
    // The line under an open parent is the first spot inside it.
    const into = zone === 'inside' || (zone === 'after' && expanded(doc.id));
    const parentId = into ? doc.id : tree.parentOf.get(doc.id);
    const rows = (tree.children.get(parentId) || []).filter((d) => d.id !== dragId);
    const at = zone === 'inside' ? rows.length : into ? 0 : rows.findIndex((d) => d.id === doc.id) + (zone === 'after' ? 1 : 0);
    updateDoc(dragId, { parentId: parentId || null, order: orderBetween(rows[at - 1], rows[at]) });
    if (zone === 'inside') toggle(doc.id, false);
  };

  const drag = {
    id: dragId,
    handlers: (doc) => ({
      draggable: true,
      onDragStart: (e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', titleOf(doc));
        setTimeout(() => setDragId(doc.id)); // changing the row during dragstart cancels the drag in Chrome
      },
      onDragEnd: endDrag,
      onDragOver: (e) => {
        const zone = zoneFor(e, doc);
        if (!zone) {
          if (drop) setDrop(null);
          return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (!drop || drop.id !== doc.id || drop.zone !== zone) setDrop({ id: doc.id, zone });
        if (hover.current.id !== doc.id) {
          clearTimeout(hover.current.timer);
          hover.current = { id: doc.id, timer: collapsed.has(doc.id) ? setTimeout(() => toggle(doc.id, false), 700) : null };
        }
      },
      onDrop: (e) => {
        const zone = zoneFor(e, doc);
        if (!zone) return;
        e.preventDefault();
        commitDrop(doc, zone);
        endDrag();
      },
    }),
  };

  const onKeyDown = (e) => {
    const link = e.target.closest('.doc-row-link');
    if (!link) return;
    const links = Array.from(e.currentTarget.querySelectorAll('.doc-row-link'));
    const i = links.indexOf(link);
    const id = link.dataset.id;
    if (e.key === 'ArrowDown' && links[i + 1]) links[i + 1].focus();
    else if (e.key === 'ArrowUp' && links[i - 1]) links[i - 1].focus();
    else if (e.key === 'ArrowRight' && tree.children.get(id) && collapsed.has(id)) toggle(id, false);
    else if (e.key === 'ArrowLeft' && expanded(id)) toggle(id, true);
    else if (!e.key.startsWith('Arrow')) return;
    e.preventDefault();
  };

  const rows = [];
  const walk = (parentId, depth) => {
    for (const doc of tree.children.get(parentId) || []) {
      const hasChildren = Boolean(tree.children.get(doc.id));
      const open = hasChildren && !collapsed.has(doc.id);
      rows.push(html`<${TreeRow} key=${doc.id} doc=${doc} depth=${depth} active=${doc.id === docId} hasChildren=${hasChildren} open=${open} onToggle=${toggle} drop=${drop} drag=${drag} />`);
      if (open) walk(doc.id, depth + 1);
    }
  };
  walk(null, 0);

  return html`<div class="doc-tree-scroll" onKeyDown=${onKeyDown}>
    ${pinned.length > 0 &&
    html`<div class="doc-tree-group">
      <div class="doc-tree-label">Pinned</div>
      ${pinned.map((d) => html`<${TreeRow} key=${d.id} doc=${d} active=${d.id === docId} pinned />`)}
    </div>`}
    <div class="doc-tree-group">
      ${pinned.length > 0 && html`<div class="doc-tree-label">Pages</div>`}
      ${rows}
      ${!rows.length && html`<p class="doc-tree-empty">No pages yet</p>`}
    </div>
  </div>`;
}

/* ================================================================ Toolbar and editor menus */

const keepFocus = (e) => e.preventDefault();

function Tool({ icon, label, active, ...rest }) {
  return html`<${IconButton} icon=${icon} label=${label} active=${active} class="doc-tool" aria-pressed=${active === undefined ? undefined : active ? 'true' : 'false'} onMouseDown=${keepFocus} ...${rest} />`;
}

function Toolbar({ ed }) {
  useEditor(ed, (s) => [s.block, s.bold, s.italic, s.underline, s.strike, s.code, s.canUndo, s.canRedo, Boolean(s.link)].join());
  const s = ed.state;
  const styles = ['p', 'h1', 'h2', 'h3'];
  const openStyles = (e) => {
    ed.rememberSelection();
    openMenu(
      e.currentTarget,
      styles.map((id) => ({ label: BLOCK_BY_ID[id].label, icon: BLOCK_BY_ID[id].icon, checked: s.block === id, onSelect: () => ed.setBlock(id) })),
      { width: 188 },
    );
  };
  const block = (id) => () => ed.setBlock(id, { toggle: true });
  return html`<div class="doc-toolbar" role="toolbar" aria-label="Formatting">
    <div class="doc-toolbar-inner">
      <button type="button" class="doc-tool-style" aria-haspopup="menu" aria-label="Block style" onMouseDown=${keepFocus} onClick=${openStyles}>
        <span class="truncate">${(BLOCK_BY_ID[s.block] || BLOCK_BY_ID.p).label}</span>
        <${Icon} name="chevron-down" size=${14} />
      </button>
      <span class="doc-tool-gap" />
      <${Tool} icon="bold" label=${`Bold (${combo('B')})`} active=${s.bold} onClick=${() => ed.format('bold')} />
      <${Tool} icon="italic" label=${`Italic (${combo('I')})`} active=${s.italic} onClick=${() => ed.format('italic')} />
      <${Tool} icon="underline" label=${`Underline (${combo('U')})`} active=${s.underline} onClick=${() => ed.format('underline')} />
      <${Tool} icon="strikethrough" label="Strikethrough" active=${s.strike} onClick=${() => ed.format('strikeThrough')} />
      <${Tool} icon="code" label=${`Inline code (${combo('E')})`} active=${s.code} onClick=${ed.toggleCode} />
      <${Tool} icon="link" label=${`Link (${combo('K')})`} active=${Boolean(s.link)} onClick=${ed.editLink} />
      <span class="doc-tool-gap" />
      <${Tool} icon="list" label="Bulleted list" active=${s.block === 'ul'} onClick=${block('ul')} />
      <${Tool} icon="list-ordered" label="Numbered list" active=${s.block === 'ol'} onClick=${block('ol')} />
      <${Tool} icon="list-checks" label="Checklist" active=${s.block === 'todo'} onClick=${block('todo')} />
      <${Tool} icon="quote" label="Quote" active=${s.block === 'blockquote'} onClick=${block('blockquote')} />
      <${Tool} icon="minus" label="Divider" onClick=${() => ed.setBlock('hr')} />
      <span class="doc-tool-gap" />
      <${Tool} icon="undo-2" label=${`Undo (${combo('Z')})`} disabled=${!s.canUndo} onClick=${ed.undo} />
      <${Tool} icon="redo-2" label="Redo" disabled=${!s.canRedo} onClick=${ed.redo} />
    </div>
  </div>`;
}

// Place a floating element next to a caret or link, flipping above when there is no room below.
function useFloating(ref, rect, deps) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !rect) return;
    const { offsetWidth: w, offsetHeight: h } = el;
    const below = rect.bottom + 6;
    const top = below + h > window.innerHeight - 8 && rect.top - h - 6 > 8 ? rect.top - h - 6 : below;
    el.style.left = `${Math.round(Math.max(8, Math.min(rect.left, window.innerWidth - w - 8)))}px`;
    el.style.top = `${Math.round(top)}px`;
  }, deps);
}

function SlashMenu({ ed }) {
  const slash = useEditor(ed, (s) => s.slash);
  const ref = useRef(null);
  useFloating(ref, slash && slash.rect, [slash]);
  useEffect(() => {
    const el = ref.current && ref.current.querySelector('.is-active');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [slash && slash.index]);
  if (!slash) return null;
  return html`<div ref=${ref} class="menu doc-slash" role="listbox" aria-label="Blocks" onMouseDown=${keepFocus}>
    <div class="menu-list">
      ${slash.items.map(
        (b, i) => html`<button type="button" role="option" tabindex="-1" key=${b.id} aria-selected=${i === slash.index ? 'true' : 'false'} class=${cx('menu-item', i === slash.index && 'is-active')} onMouseMove=${() => i !== ed.state.slash?.index && ed.moveSlash(i)} onClick=${() => ed.pickSlash(b)}>
          <span class="menu-icon"><${Icon} name=${b.icon} /></span>
          <span class="menu-label truncate">${b.label}</span>
          ${b.hint && html`<span class="menu-hint mono">${b.hint}</span>`}
        </button>`,
      )}
    </div>
  </div>`;
}

function LinkCard({ ed }) {
  const a = useEditor(ed, (s) => (s.slash ? null : s.link));
  const ref = useRef(null);
  const rect = a && a.isConnected ? a.getClientRects()[0] : null;
  useFloating(ref, rect, [a, rect && rect.top, rect && rect.left]);
  if (!rect) return null;
  const href = a.getAttribute('href');
  return html`<div ref=${ref} class="doc-link-card" onMouseDown=${keepFocus}>
    <button type="button" class="doc-link-open" title=${href} onClick=${() => followLink(href)}>
      <${Icon} name=${href.startsWith('#/') ? 'file-text' : 'external-link'} size=${14} />
      <span class="truncate">${href.startsWith('#/') ? linkLabel(href, 'Open in Runway') : href.replace(/^(https?:\/\/|mailto:)/, '')}</span>
    </button>
    <${IconButton} icon="pencil" label="Edit link" size="sm" iconSize=${14} onClick=${ed.editLink} />
    <${IconButton} icon="x" label="Remove link" size="sm" iconSize=${14} onClick=${ed.removeLink} />
  </div>`;
}

/* ================================================================ One page */

function editedLabel(doc) {
  const ago = timeAgo(doc.updatedAt);
  const when = ago === 'now' ? 'just now' : /^\d+[mh]$/.test(ago) ? `${ago} ago` : ago === 'Yesterday' ? 'yesterday' : ago ? `on ${ago}` : '';
  const by = doc.updatedBy === myEmail() ? 'you' : firstName(member(doc.updatedBy).name);
  return `Edited ${when} by ${by}`.replace(/\s+/g, ' ');
}

const SAVE_LABEL = { saved: 'Saved', saving: 'Saving', failed: 'Not saved yet' };

function MetaLine({ doc, ed, titleDirty }) {
  const status = useEditor(ed, (s) => s.status);
  const [, tick] = useReducer((x) => x + 1, 0);
  useEffect(() => {
    const t = setInterval(tick, 30000);
    return () => clearInterval(t);
  }, []);
  const here = othersAt(`doc:${doc.id}`).map((m) => m.id);
  return html`<div class="doc-meta">
    <span class="truncate">${editedLabel(doc)}</span>
    <span class="doc-meta-status" role="status">${SAVE_LABEL[status === 'saved' && titleDirty ? 'saving' : status]}</span>
    ${here.length > 0 && html`<span class="doc-meta-here"><${AvatarStack} emails=${here} size=${20} /> also here</span>`}
  </div>`;
}

function TitleField({ doc, onEnter, setPending }) {
  const [draft, setDraft] = useState(doc.title || '');
  const ref = useRef(null);
  const work = useRef({ value: doc.title || '', saved: doc.title || '', timer: null });

  const flush = () => {
    const w = work.current;
    clearTimeout(w.timer);
    w.timer = null;
    const next = w.value.trim();
    if (next !== w.saved && db.maps.docs.has(doc.id)) {
      const before = w.saved;
      w.saved = next;
      updateDoc(doc.id, { title: next }).catch(() => {
        if (w.saved === next) w.saved = before;
      });
    }
    setPending(false);
  };

  const fit = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  };
  useLayoutEffect(fit, [draft]);

  useEffect(() => {
    // A page made a moment ago is waiting for its name.
    if (!doc.title && !doc.content && doc.createdBy === myEmail() && now() - doc.createdAt < 8000) ref.current.focus({ preventScroll: true });
    let width = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width !== width) {
        width = entry.contentRect.width;
        fit();
      }
    });
    observer.observe(ref.current);
    if (document.fonts) document.fonts.ready.then(fit);
    const onHide = () => document.visibilityState === 'hidden' && flush();
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      flush();
      observer.disconnect();
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
    };
  }, []);

  // Someone else renamed the page, and nothing is being typed here.
  useEffect(() => {
    const w = work.current;
    const incoming = doc.title || '';
    if (w.timer || incoming === w.saved) return;
    w.saved = incoming;
    w.value = incoming;
    setDraft(incoming);
  }, [doc.title]);

  const onInput = (e) => {
    const value = e.target.value.replace(/\s*\n\s*/g, ' ');
    if (value !== e.target.value) e.target.value = value;
    work.current.value = value;
    setDraft(value);
    setPending(true);
    clearTimeout(work.current.timer);
    work.current.timer = setTimeout(flush, SAVE_DELAY);
  };
  return html`<textarea
    ref=${ref}
    class="doc-title"
    rows="1"
    placeholder="Untitled"
    aria-label="Page title"
    value=${draft}
    maxlength="300"
    onInput=${onInput}
    onBlur=${flush}
    onKeyDown=${(e) => {
      if (e.isComposing) return;
      const atEnd = e.target.selectionStart === e.target.value.length;
      if (e.key === 'Enter' || (e.key === 'ArrowDown' && atEnd)) {
        e.preventDefault();
        onEnter();
      }
    }}
  />`;
}

function Starters({ ed }) {
  const empty = useEditor(ed, (s) => s.empty);
  if (!empty) return null;
  return html`<div class="doc-starters">
    <span class="muted">Start from</span>
    ${TEMPLATES.map((t) => html`<button type="button" class="doc-starter" key=${t.label} onClick=${() => ed.applyTemplate(t.build())}>${t.label}</button>`)}
  </div>`;
}

function DocView({ doc }) {
  const ed = useMemo(() => createEditor(doc), [doc.id]);
  const body = useRef(null);
  const scroll = useRef(null);
  const [titlePending, setTitlePending] = useState(false);

  useLayoutEffect(() => ed.mount(body.current, scroll.current), [ed]);
  useEffect(() => ed.receive(doc.content || '', doc.updatedBy), [doc.content, doc.updatedBy]);

  return html`<div class="doc-scroll" ref=${scroll}>
    <${Toolbar} ed=${ed} />
    <article class="doc-column">
      <${TitleField} doc=${doc} onEnter=${ed.focusStart} setPending=${setTitlePending} />
      <${MetaLine} doc=${doc} ed=${ed} titleDirty=${titlePending} />
      <${EditorBody} ed=${ed} bodyRef=${body} />
      <${Starters} ed=${ed} />
      <div class="doc-tail" onMouseDown=${(e) => (e.preventDefault(), ed.focusEnd())} />
    </article>
    <${SlashMenu} ed=${ed} />
    <${LinkCard} ed=${ed} />
  </div>`;
}

// The element is rendered once and its children belong to the editor.
function EditorBody({ ed, bodyRef }) {
  const empty = useEditor(ed, (s) => s.empty);
  return html`<div
    ref=${bodyRef}
    class="doc-body"
    contenteditable="true"
    role="textbox"
    aria-multiline="true"
    aria-label="Page content"
    spellcheck
    data-empty=${empty ? 'true' : 'false'}
    data-placeholder="Write something, or press / for blocks"
  />`;
}

/* ================================================================ All pages, missing page */

function AllPages({ docs, tree }) {
  const [, tick] = useReducer((x) => x + 1, 0);
  useEffect(() => {
    const t = setInterval(tick, 60000);
    return () => clearInterval(t);
  }, []);
  const rows = useMemo(() => docs.slice().sort((a, b) => b.updatedAt - a.updatedAt), [docs]);
  if (!rows.length) {
    return html`<div class="doc-scroll"><${Empty} class="doc-empty" icon="file-text" title="No pages yet" text="Notes, plans and decisions live here, where both of you can edit them" action=${html`<${Button} variant="primary" icon="plus" onClick=${() => newPage()}>New page<//>`} /></div>`;
  }
  return html`<div class="doc-scroll">
    <div class="doc-index">
      <header class="doc-index-head">
        <h2 class="doc-index-title">All pages</h2>
        <span class="count">${rows.length}</span>
        <${Button} variant="primary" icon="plus" class="doc-index-new" onClick=${() => newPage()}>New page<//>
      </header>
      <ul class="doc-index-list">
        ${rows.map((d) => {
          const path = tree.ancestors(d.id).map(titleOf).join(' / ');
          return html`<li key=${d.id}>
            <a class="doc-index-row" href=${docHref(d.id)} onContextMenu=${(e) => openContextMenu(e, pageMenu(d))}>
              <${Icon} name="file-text" />
              <span class=${cx('doc-index-name truncate', !d.title && 'muted')}>${titleOf(d)}</span>
              ${path && html`<span class="doc-index-path truncate">${path}</span>`}
              <span class="doc-index-when">${editedLabel(d)}</span>
            </a>
          </li>`;
        })}
      </ul>
    </div>
  </div>`;
}

// A page created a moment ago can take a beat to arrive, so wait before calling it missing.
function MissingPage() {
  const [sure, setSure] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSure(true), 500);
    return () => clearTimeout(t);
  }, []);
  return html`<div class="doc-scroll">
    ${sure && html`<${Empty} class="doc-empty" icon="file-text" title="This page no longer exists" text="It may have been deleted, or the link is incomplete" action=${html`<${Button} onClick=${() => nav('/docs')}>All pages<//>`} />`}
  </div>`;
}

/* ================================================================ Screen */

function TreeScrim({ close }) {
  useEscape(close);
  return html`<div class="doc-tree-scrim" onClick=${close} />`;
}

function Crumbs({ doc, ancestors }) {
  return html`<nav class="doc-crumbs" aria-label="Breadcrumb">
    <a class="doc-crumb is-root" href="#/docs">Docs</a>
    ${ancestors.map((a) => html`<span class="doc-crumb-sep is-parent" key=${`s${a.id}`}>/</span><a class="doc-crumb is-parent truncate" key=${a.id} href=${docHref(a.id)}>${titleOf(a)}</a>`)}
    <span class="doc-crumb-sep">/</span>
    <span class=${cx('doc-crumb is-current truncate', !doc.title && 'is-untitled')} aria-current="page">${titleOf(doc)}</span>
  </nav>`;
}

export function DocsPage({ docId }) {
  const d = useDb('docs', 'members');
  const doc = docId ? d.maps.docs.get(docId) : null;
  const tree = useMemo(() => buildTree(d.docs), [d.docs]);
  const [collapsed, setCollapsedState] = useState(readCollapsed);
  const [panel, setPanel] = useState(false); // the tree as a panel on narrow screens

  const setCollapsed = (next) => {
    setCollapsedState(next);
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify(Array.from(next)));
    } catch {
      // Private browsing: the tree still works for this visit.
    }
  };

  // Opening a page reveals it in the tree. After that the tree is the reader's to fold.
  const known = Boolean(doc);
  useEffect(() => {
    setPanel(false);
    if (!known) return;
    const hidden = tree.ancestors(docId).filter((a) => collapsed.has(a.id));
    if (hidden.length) setCollapsed(new Set(Array.from(collapsed).filter((id) => !hidden.some((h) => h.id === id))));
  }, [docId, known]);

  const actions =
    doc &&
    html`<${IconButton} icon="pin" label=${doc.pinned ? 'Unpin page' : 'Pin page'} active=${doc.pinned} aria-pressed=${doc.pinned ? 'true' : 'false'} class="doc-pin" onClick=${() => updateDoc(doc.id, { pinned: !doc.pinned })} />
      <${IconButton} icon="link" label="Copy link" onClick=${() => copyLink(doc.id)} />
      <${IconButton} icon="ellipsis" label="Page actions" aria-haspopup="menu" onClick=${(e) => openMenu(e.currentTarget, pageMenu(doc, { header: true }), { align: 'end' })} />`;

  return html`<${Page}
    class="doc-page"
    flush
    lead=${html`<${IconButton} icon="panel-left" label="Pages" class="doc-tree-open" active=${panel} aria-expanded=${panel ? 'true' : 'false'} onClick=${() => setPanel(!panel)} />`}
    title=${doc ? html`<${Crumbs} doc=${doc} ancestors=${tree.ancestors(doc.id)} />` : 'Docs'}
    actions=${actions}
  >
    <div class="doc-layout">
      ${panel && html`<${TreeScrim} close=${() => setPanel(false)} />`}
      <aside class=${cx('doc-tree', panel && 'is-open')} aria-label="Pages">
        <div class="doc-tree-top">
          <button type="button" class="doc-new" onClick=${() => newPage()}><${Icon} name="plus" /><span>New page</span></button>
        </div>
        <${PageTree} docs=${d.docs} tree=${tree} docId=${docId} collapsed=${collapsed} setCollapsed=${setCollapsed} />
      </aside>
      ${doc ? html`<${DocView} key=${doc.id} doc=${doc} />` : docId ? html`<${MissingPage} key=${docId} />` : html`<${AllPages} key="all" docs=${d.docs} tree=${tree} />`}
    </div>
  <//>`;
}
