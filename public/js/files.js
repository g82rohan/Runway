// Attachments: the shared pieces every screen uses to pick, show, open and download files.
// The bytes are stored by data.js (uploadFile / fetchFile); this module is only interface.
//
//   pickFiles({ multiple })            -> Promise<File[]>   opens the system file picker
//   filesFromEvent(e)                  -> File[]            files in a paste or drop event
//   explainUploadError(err, file)      -> string            a sentence for a toast
//   FileList({ scope, files, onRemove, pending })           chips for stored files (+ uploads in flight)
//   openFile(scope, meta)              opens images in a viewer, downloads anything else
//   formatBytes(n)                     '340 KB'
//
// `scope` is 'tasks/<id>' or 'channels/<id>': where the file's bytes live.

import { html, useState, useEffect } from './lib.js';
import { Icon, IconButton, Spinner, showOverlay, useEscape, toast } from './ui.js';
import { fetchFile, isImageFile, MAX_FILE_BYTES } from './data.js';
import { cx } from './util.js';

export function formatBytes(n) {
  if (!n) return '0 KB';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function pickFiles({ multiple = true } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple;
    input.onchange = () => resolve(Array.from(input.files || []));
    input.oncancel = () => resolve([]);
    input.click();
  });
}

// Files carried by a paste or drop. Text pastes return an empty list, so callers can fall through.
export function filesFromEvent(e) {
  const dt = e.clipboardData || e.dataTransfer;
  if (!dt) return [];
  if (dt.files && dt.files.length) return Array.from(dt.files);
  return Array.from(dt.items || [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter(Boolean);
}

export function explainUploadError(err, file) {
  const name = file?.name ? `“${file.name}”` : 'That file';
  if (err?.code === 'file-too-large') return `${name} is over the ${formatBytes(MAX_FILE_BYTES)} limit`;
  if (err?.code === 'offline') return 'Files cannot be added while offline';
  return `${name} could not be added`;
}

function save(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name || 'file'; // always a download, never a navigation: stored files are untrusted
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export async function downloadFile(scope, meta) {
  try {
    save(await fetchFile(scope, meta), meta.name);
  } catch {
    toast('That file could not be loaded');
  }
}

// Images open in a viewer (an <img> cannot run anything); every other type is downloaded.
export function openFile(scope, meta) {
  if (isImageFile(meta)) showOverlay((close) => html`<${Viewer} scope=${scope} meta=${meta} close=${close} />`);
  else downloadFile(scope, meta);
}

function Viewer({ scope, meta, close }) {
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  useEscape(close);
  useEffect(() => {
    let made = '';
    let gone = false;
    fetchFile(scope, meta)
      .then((blob) => {
        if (gone) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      })
      .catch(() => !gone && setFailed(true));
    return () => {
      gone = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [meta.id]);
  return html`<div class="modal-backdrop file-viewer" onMouseDown=${(e) => e.target === e.currentTarget && close()}>
    <div class="file-viewer-bar">
      <span class="truncate">${meta.name}</span>
      <span class="file-viewer-size">${formatBytes(meta.size)}</span>
      <${IconButton} icon="download" label="Download" onClick=${() => downloadFile(scope, meta)} />
      <${IconButton} icon="x" label="Close" onClick=${close} />
    </div>
    ${failed
      ? html`<p class="file-viewer-note">This image could not be loaded</p>`
      : url
        ? html`<img class="file-viewer-img" src=${url} alt=${meta.name} />`
        : html`<img class="file-viewer-img is-preview" src=${meta.thumb || ''} alt="" /><${Spinner} />`}
  </div>`;
}

function Chip({ scope, meta, onRemove }) {
  const image = isImageFile(meta);
  return html`<div class="file-chip">
    <button type="button" class="file-chip-open" onClick=${() => openFile(scope, meta)} title=${image ? 'Open' : 'Download'}>
      ${image && meta.thumb ? html`<img class="file-thumb" src=${meta.thumb} alt="" />` : html`<span class="file-thumb"><${Icon} name=${image ? 'image' : 'file'} /></span>`}
      <span class="file-chip-text">
        <span class="file-chip-name truncate">${meta.name}</span>
        <span class="file-chip-size">${formatBytes(meta.size)}</span>
      </span>
    </button>
    ${onRemove && html`<${IconButton} icon="x" size="sm" label=${`Remove ${meta.name}`} class="file-chip-remove" onClick=${() => onRemove(meta)} />`}
  </div>`;
}

// `pending` is a list of { key, name, progress (0..1) } for uploads still in flight.
export function FileList({ scope, files = [], pending = [], onRemove, class: cls }) {
  if (!files.length && !pending.length) return null;
  return html`<div class=${cx('file-list', cls)}>
    ${files.map((meta) => html`<${Chip} key=${meta.id} scope=${scope} meta=${meta} onRemove=${onRemove} />`)}
    ${pending.map(
      (p) => html`<div key=${p.key} class="file-chip is-pending" aria-busy="true">
        <span class="file-thumb"><${Spinner} /></span>
        <span class="file-chip-text">
          <span class="file-chip-name truncate">${p.name}</span>
          <span class="file-chip-size">${Math.round((p.progress || 0) * 100)}%</span>
        </span>
      </div>`,
    )}
  </div>`;
}
