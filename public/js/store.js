// Storage backend. Two implementations behind one interface:
//   - firebase: Google sign-in + Firestore, used in production.
//   - local:    localStorage, used on localhost while no Firebase config exists (demo mode).
// Everything above this file (data.js, views) is backend-agnostic.
//
// Interface
//   init()                                   -> Promise
//   onAuth(cb(user|null))                    user = { email, name, photo, uid }
//   signIn(), signOut()                      -> Promise   (signing out also clears the offline cache)
//   clearCache()                             -> Promise   (firebase: needs a reload afterwards)
//   googleToken(), askGoogleToken(), dropGoogleToken()   firebase only: access to the person's own Google Calendar (js/gcal.js)
//   watch(path, opts, onData, onError)       -> unsubscribe.  opts = { where:[[field,op,value]], orderBy:[field,'asc'|'desc'], limit, limitToLast }
//   watchDoc(path, id, onData, onError)      -> unsubscribe
//   get(path, id)                            -> Promise<doc|null>   (asks the server; throws when offline and not cached)
//   getCached(path, id)                      -> Promise<doc|null>   (local cache only, never the network)
//   list(path, opts)                         -> Promise<doc[]>      (one-off read, complete result)
//   set(path, id, data, merge=false)         -> Promise
//   update(path, id, patch)                  -> Promise   (dotted keys address nested fields)
//   remove(path, id)                         -> Promise
//   batch([{ op:'set'|'update'|'remove', path, id, data, merge }]) -> Promise
//   arrayUnion(v), arrayRemove(v), increment(n)   field values for update(): safe when two people write at once
//   serverTime()                             field value: the server's clock at the moment of writing
//                                            (reads back as a Firestore Timestamp; use millis() on it)
//   millis(v)                                a number of milliseconds from a number or a Timestamp
//   putBlob(path, id, blob, onProgress)      -> Promise<chunkCount>   file bytes, stored under `path`
//   getBlob(path, id, chunks, type)          -> Promise<Blob>
//   removeBlob(path, id, chunks)             -> Promise
// Documents are plain objects with an `id` field added on read. Timestamps are millisecond numbers.

import { firebaseConfig, GOOGLE_CALENDAR } from './config.js';

const FIREBASE_VERSION = '11.6.0';
const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) || location.hostname.endsWith('.localhost');
const hasConfig = Boolean(firebaseConfig && firebaseConfig.apiKey);
// The narrowest calendar permission Google offers: calendars this app made, and nothing else.
const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.app.created';

// 'firebase' | 'local' | 'unconfigured'
// On localhost the app runs on the demo data, so development never touches the real workspace.
// To work against Firebase locally, run  localStorage.setItem('runway.live', '1')  in the console.
const wantsLive = (() => {
  try {
    return localStorage.getItem('runway.live') === '1';
  } catch {
    return false;
  }
})();
export const MODE = isLocalhost && !(hasConfig && wantsLive) ? 'local' : hasConfig ? 'firebase' : 'unconfigured';

// Files are stored in pieces small enough for one Firestore document (1 MiB limit).
const CHUNK_BYTES = 700 * 1024;

const errorListeners = new Set();
export function onStoreError(cb) {
  errorListeners.add(cb);
  return () => errorListeners.delete(cb);
}
function reportError(err, context) {
  console.error(`[store] ${context}`, err);
  for (const cb of errorListeners) cb(err, context);
}
// Writes resolve optimistically in the UI; a failure is surfaced once through onStoreError.
function guard(promise, context) {
  const guarded = promise.catch((err) => {
    reportError(err, context);
    throw err;
  });
  // Most writes are fire-and-forget. Callers may still await or catch; if they do not, stay quiet.
  guarded.catch(() => {});
  return guarded;
}

/* ====================================================================== Firebase */

function createFirebaseStore() {
  let fs = null;
  let authApi = null;
  let auth = null;
  let fdb = null;
  let googleToken = null; // { value, until }

  // Signing in with Google also returns a token for Google's own services (the calendar mirror).
  const keepGoogleToken = (result) => {
    const cred = result && authApi.GoogleAuthProvider.credentialFromResult(result);
    if (cred && cred.accessToken) googleToken = { value: cred.accessToken, until: Date.now() + 50 * 60 * 1000 };
  };

  const col = (path) => fs.collection(fdb, ...path.split('/'));
  const ref = (path, id) => fs.doc(fdb, ...path.split('/'), id);
  const read = (snap) => ({ ...snap.data(), id: snap.id });

  function buildQuery(path, opts = {}) {
    const parts = [];
    for (const [field, op, value] of opts.where || []) parts.push(fs.where(field, op, value));
    if (opts.orderBy) parts.push(fs.orderBy(opts.orderBy[0], opts.orderBy[1] || 'asc'));
    if (opts.limit) parts.push(fs.limit(opts.limit));
    if (opts.limitToLast) parts.push(fs.limitToLast(opts.limitToLast));
    return parts.length ? fs.query(col(path), ...parts) : col(path);
  }

  return {
    async init() {
      const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
      const [appMod, authMod, fsMod] = await Promise.all([
        import(`${base}/firebase-app.js`),
        import(`${base}/firebase-auth.js`),
        import(`${base}/firebase-firestore.js`),
      ]);
      fs = fsMod;
      authApi = authMod;
      const app = appMod.initializeApp(firebaseConfig);
      auth = authMod.getAuth(app);
      // Sign-in that fell back to a full-page redirect comes back here.
      authMod.getRedirectResult(auth).then(keepGoogleToken, () => {});
      try {
        // Persistent cache: the app paints from disk on reload and works through short offline gaps.
        fdb = fsMod.initializeFirestore(app, {
          ignoreUndefinedProperties: true,
          localCache: fsMod.persistentLocalCache({ tabManager: fsMod.persistentMultipleTabManager() }),
        });
      } catch (err) {
        console.warn('[store] persistent cache unavailable, using memory cache', err);
        fdb = fsMod.initializeFirestore(app, { ignoreUndefinedProperties: true });
      }
    },

    onAuth(cb) {
      return authApi.onAuthStateChanged(auth, (u) => {
        if (!u || !u.email) return cb(null);
        cb({ email: u.email.toLowerCase(), name: u.displayName || '', photo: u.photoURL || '', uid: u.uid });
      });
    },

    async signIn() {
      const provider = new authApi.GoogleAuthProvider();
      if (GOOGLE_CALENDAR) provider.addScope(CALENDAR_SCOPE);
      provider.setCustomParameters({ prompt: 'select_account' });
      try {
        keepGoogleToken(await authApi.signInWithPopup(auth, provider));
      } catch (err) {
        if (err && (err.code === 'auth/popup-blocked' || err.code === 'auth/operation-not-supported-in-this-environment')) {
          await authApi.signInWithRedirect(auth, provider);
          return;
        }
        if (err && (err.code === 'auth/popup-closed-by-user' || err.code === 'auth/cancelled-popup-request')) return;
        throw err;
      }
    },

    // A Google access token for the person's own calendar, or null. Kept in memory only; Google
    // issues them for about an hour.
    googleToken() {
      return googleToken && googleToken.until > Date.now() ? googleToken.value : null;
    },
    dropGoogleToken() {
      googleToken = null;
    },
    // Asks Google for a fresh token for the signed-in account. Opens a window, so call it from a
    // click. It closes by itself when access was already given. Resolves to the token or null.
    async askGoogleToken() {
      const u = auth.currentUser;
      if (!u) return null;
      const provider = new authApi.GoogleAuthProvider();
      if (GOOGLE_CALENDAR) provider.addScope(CALENDAR_SCOPE);
      provider.setCustomParameters({ login_hint: u.email || '' });
      try {
        keepGoogleToken(await authApi.reauthenticateWithPopup(u, provider));
      } catch (err) {
        console.warn('[store] Google Calendar access was not given', err && err.code);
        return null;
      }
      return this.googleToken();
    },

    async signOut() {
      await authApi.signOut(auth);
      // Leave nothing readable on this device, then start clean.
      await this.clearCache();
      location.reload();
    },

    // Drops the offline copy of the workspace. Firestore cannot be used again until the page reloads.
    async clearCache() {
      try {
        await fs.terminate(fdb);
        await fs.clearIndexedDbPersistence(fdb);
      } catch (err) {
        // Another open tab still holds the cache; it is cleared when that tab signs out too.
        console.warn('[store] offline cache not cleared', err);
      }
    },

    watch(path, opts, onData, onError) {
      return fs.onSnapshot(
        buildQuery(path, opts),
        (snap) => onData(snap.docs.map(read)),
        (err) => {
          reportError(err, `watch ${path}`);
          if (onError) onError(err);
        },
      );
    },

    watchDoc(path, id, onData, onError) {
      return fs.onSnapshot(
        ref(path, id),
        (snap) => onData(snap.exists() ? read(snap) : null),
        (err) => {
          reportError(err, `watch ${path}/${id}`);
          if (onError) onError(err);
        },
      );
    },

    async get(path, id) {
      const snap = await fs.getDoc(ref(path, id));
      return snap.exists() ? read(snap) : null;
    },

    async getCached(path, id) {
      try {
        const snap = await fs.getDocFromCache(ref(path, id));
        return snap.exists() ? read(snap) : null;
      } catch {
        return null; // not in the cache
      }
    },

    async list(path, opts) {
      const snap = await fs.getDocs(buildQuery(path, opts));
      return snap.docs.map(read);
    },

    arrayUnion: (...values) => fs.arrayUnion(...values),
    arrayRemove: (...values) => fs.arrayRemove(...values),
    increment: (n) => fs.increment(n),
    serverTime: () => fs.serverTimestamp(),

    // File bytes live in documents `${id}_0`, `${id}_1`, … under `path`. Each piece is written
    // and confirmed in turn, so progress is real and a failure leaves nothing half-referenced
    // (the caller only records the file once this resolves).
    async putBlob(path, id, blob, onProgress) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const count = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
      for (let i = 0; i < count; i++) {
        const piece = bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
        // A write only resolves once the server has it. Without a limit, a dropped connection
        // would leave the upload (and whatever is waiting on it) hanging indefinitely.
        const write = fs.setDoc(ref(path, `${id}_${i}`), { i, data: fs.Bytes.fromUint8Array(piece) });
        const limit = new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('offline'), { code: 'offline' })), 60000));
        await guard(Promise.race([write, limit]), `upload ${path}`);
        if (onProgress) onProgress((i + 1) / count);
      }
      return count;
    },

    async getBlob(path, id, chunks, type) {
      const snaps = await Promise.all(Array.from({ length: chunks }, (_, i) => fs.getDoc(ref(path, `${id}_${i}`))));
      if (snaps.some((s) => !s.exists())) throw new Error('file-missing');
      return new Blob(snaps.map((s) => s.data().data.toUint8Array()), { type: type || 'application/octet-stream' });
    },

    removeBlob(path, id, chunks) {
      const batch = fs.writeBatch(fdb);
      for (let i = 0; i < chunks; i++) batch.delete(ref(path, `${id}_${i}`));
      return guard(batch.commit(), `remove file ${path}`);
    },

    set(path, id, data, merge = false) {
      return guard(fs.setDoc(ref(path, id), data, merge ? { merge: true } : undefined), `set ${path}/${id}`);
    },

    update(path, id, patch) {
      return guard(fs.updateDoc(ref(path, id), patch), `update ${path}/${id}`);
    },

    remove(path, id) {
      return guard(fs.deleteDoc(ref(path, id)), `remove ${path}/${id}`);
    },

    batch(ops) {
      const b = fs.writeBatch(fdb);
      for (const o of ops) {
        const r = ref(o.path, o.id);
        if (o.op === 'set') b.set(r, o.data, o.merge ? { merge: true } : undefined);
        else if (o.op === 'update') b.update(r, o.data);
        else if (o.op === 'remove') b.delete(r);
      }
      return guard(b.commit(), 'batch');
    },
  };
}

/* ====================================================================== Local (demo) */

const LOCAL_KEY = 'runway.demo.data.v1';
const LOCAL_USER_KEY = 'runway.demo.user.v1';
const LOCAL_FILES_DB = 'runway-demo-files';

// One-shot IndexedDB helper for the demo file store.
function idb(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(LOCAL_FILES_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('blobs');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('blobs', mode);
      const req = run(tx.objectStore('blobs'));
      tx.oncomplete = () => (open.result.close(), resolve(req.result));
      tx.onerror = () => (open.result.close(), reject(tx.error));
    };
  });
}

function createLocalStore() {
  let data = {}; // { [collectionPath]: { [id]: doc } }
  const watchers = new Set(); // { path, id?, opts, onData }
  const authListeners = new Set();
  let user = null;
  let channel = null;
  let flushQueued = false;
  const dirtyPaths = new Set();

  const load = () => {
    try {
      data = JSON.parse(localStorage.getItem(LOCAL_KEY) || '{}') || {};
    } catch {
      data = {};
    }
  };
  const persist = () => {
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify(data));
    } catch (err) {
      reportError(err, 'persist');
    }
  };

  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  function deepMerge(target, source) {
    for (const key of Object.keys(source)) {
      const v = source[key];
      if (v && typeof v === 'object' && !Array.isArray(v) && target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])) {
        deepMerge(target[key], v);
      } else if (v !== undefined) {
        target[key] = clone(v);
      }
    }
    return target;
  }

  function setPath(obj, dotted, value) {
    const keys = dotted.split('.');
    let cur = obj;
    for (let i = 0; i < keys.length - 1; i++) {
      if (!cur[keys[i]] || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
      cur = cur[keys[i]];
    }
    cur[keys[keys.length - 1]] = clone(value);
  }

  const getField = (doc, field) => field.split('.').reduce((v, k) => (v == null ? v : v[k]), doc);

  // Local stand-ins for Firestore's arrayUnion / arrayRemove / increment.
  const fieldOp = (op, values) => ({ __op: op, values });
  function resolve(current, value) {
    if (!value || typeof value !== 'object' || !value.__op) return value;
    // Like Firestore, elements are compared by value, so objects work too.
    const key = (v) => JSON.stringify(v);
    const list = Array.isArray(current) ? current : [];
    if (value.__op === 'union') return [...list, ...value.values.filter((v) => !list.some((c) => key(c) === key(v)))];
    if (value.__op === 'remove') return list.filter((c) => !value.values.some((v) => key(c) === key(v)));
    if (value.__op === 'increment') return (typeof current === 'number' ? current : 0) + value.values[0];
    return value;
  }

  function runQuery(path, opts = {}) {
    let rows = Object.entries(data[path] || {}).map(([id, d]) => ({ ...clone(d), id }));
    for (const [field, op, value] of opts.where || []) {
      rows = rows.filter((row) => {
        const v = getField(row, field);
        if (op === '==') return v === value;
        if (op === '!=') return v !== value;
        if (op === 'array-contains') return Array.isArray(v) && v.includes(value);
        if (op === 'in') return value.includes(v);
        if (op === '>') return v > value;
        if (op === '>=') return v >= value;
        if (op === '<') return v < value;
        if (op === '<=') return v <= value;
        return true;
      });
    }
    if (opts.orderBy) {
      const [field, dir] = opts.orderBy;
      const sign = dir === 'desc' ? -1 : 1;
      rows.sort((a, b) => {
        const x = getField(a, field);
        const y = getField(b, field);
        return x === y ? 0 : x > y ? sign : -sign;
      });
    }
    if (opts.limit) rows = rows.slice(0, opts.limit);
    if (opts.limitToLast) rows = rows.slice(-opts.limitToLast);
    return rows;
  }

  function fire(w) {
    if (w.id !== undefined) {
      const d = (data[w.path] || {})[w.id];
      w.onData(d ? { ...clone(d), id: w.id } : null);
    } else {
      w.onData(runQuery(w.path, w.opts));
    }
  }

  function notify(paths) {
    for (const p of paths) dirtyPaths.add(p);
    if (flushQueued) return;
    flushQueued = true;
    queueMicrotask(() => {
      flushQueued = false;
      const changed = new Set(dirtyPaths);
      dirtyPaths.clear();
      for (const w of Array.from(watchers)) if (changed.has(w.path) && watchers.has(w)) fire(w);
    });
  }

  function apply(ops) {
    const touched = new Set();
    for (const o of ops) {
      const bucket = (data[o.path] ||= {});
      if (o.op === 'set') {
        if (o.merge && bucket[o.id]) deepMerge(bucket[o.id], o.data);
        else bucket[o.id] = clone(o.data);
      } else if (o.op === 'update') {
        if (!bucket[o.id]) throw new Error(`No document to update: ${o.path}/${o.id}`);
        for (const [k, v] of Object.entries(o.data)) {
          if (v === undefined) continue;
          const next = resolve(getField(bucket[o.id], k), v);
          if (k.includes('.')) setPath(bucket[o.id], k, next);
          else bucket[o.id][k] = clone(next);
        }
      } else if (o.op === 'remove') {
        delete bucket[o.id];
      }
      touched.add(o.path);
    }
    persist();
    notify(touched);
    if (channel) channel.postMessage({ paths: Array.from(touched) });
  }

  const commit = (ops, context) => {
    try {
      apply(ops);
      return Promise.resolve();
    } catch (err) {
      reportError(err, context);
      const rejected = Promise.reject(err);
      rejected.catch(() => {});
      return rejected;
    }
  };

  return {
    async init() {
      load();
      try {
        user = JSON.parse(localStorage.getItem(LOCAL_USER_KEY) || 'null');
      } catch {
        user = null;
      }
      if ('BroadcastChannel' in window) {
        channel = new BroadcastChannel('runway-demo');
        channel.onmessage = (e) => {
          load();
          notify(e.data.paths || []);
        };
      }
    },

    onAuth(cb) {
      authListeners.add(cb);
      queueMicrotask(() => cb(user));
      return () => authListeners.delete(cb);
    },

    async signIn() {
      user = { email: 'alex@northwind.example', name: 'Alex Rivera', photo: '', uid: 'demo-alex' };
      localStorage.setItem(LOCAL_USER_KEY, JSON.stringify(user));
      for (const cb of authListeners) cb(user);
    },

    async signOut() {
      user = null;
      localStorage.removeItem(LOCAL_USER_KEY);
      for (const cb of authListeners) cb(null);
    },

    async clearCache() {},

    watch(path, opts, onData) {
      const w = { path, opts: opts || {}, onData };
      watchers.add(w);
      queueMicrotask(() => watchers.has(w) && fire(w));
      return () => watchers.delete(w);
    },

    watchDoc(path, id, onData) {
      const w = { path, id, onData };
      watchers.add(w);
      queueMicrotask(() => watchers.has(w) && fire(w));
      return () => watchers.delete(w);
    },

    async get(path, id) {
      const d = (data[path] || {})[id];
      return d ? { ...clone(d), id } : null;
    },

    async getCached(path, id) {
      const d = (data[path] || {})[id];
      return d ? { ...clone(d), id } : null;
    },

    async list(path, opts) {
      return runQuery(path, opts);
    },

    arrayUnion: (...values) => fieldOp('union', values),
    arrayRemove: (...values) => fieldOp('remove', values),
    increment: (n) => fieldOp('increment', [n]),
    serverTime: () => Date.now(),

    set: (path, id, d, merge = false) => commit([{ op: 'set', path, id, data: d, merge }], `set ${path}/${id}`),
    update: (path, id, patch) => commit([{ op: 'update', path, id, data: patch }], `update ${path}/${id}`),
    remove: (path, id) => commit([{ op: 'remove', path, id }], `remove ${path}/${id}`),
    batch: (ops) => commit(ops, 'batch'),

    // Demo files go to IndexedDB (localStorage is far too small for them).
    async putBlob(path, id, blob, onProgress) {
      await idb('readwrite', (s) => s.put(blob, `${path}/${id}`));
      if (onProgress) onProgress(1);
      return Math.max(1, Math.ceil(blob.size / CHUNK_BYTES));
    },

    async getBlob(path, id, chunks, type) {
      const blob = await idb('readonly', (s) => s.get(`${path}/${id}`));
      if (!blob) throw new Error('file-missing');
      return type && blob.type !== type ? new Blob([blob], { type }) : blob;
    },

    removeBlob(path, id) {
      return idb('readwrite', (s) => s.delete(`${path}/${id}`)).catch(() => {});
    },

    // Demo only: wipe everything and start over.
    reset() {
      localStorage.removeItem(LOCAL_KEY);
      localStorage.removeItem(LOCAL_USER_KEY);
      try {
        indexedDB.deleteDatabase(LOCAL_FILES_DB);
      } catch {}
      location.reload();
    },
  };
}

export const store = MODE === 'firebase' ? createFirebaseStore() : createLocalStore();

// A stored time as milliseconds, whether it was written as a number or by the server's clock.
// A server time that has not come back yet reads as "now".
export const millis = (v) => (typeof v === 'number' ? v : v && typeof v.toMillis === 'function' ? v.toMillis() : Date.now());
