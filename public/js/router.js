// Hash router. Routes look like  #/projects/abc?task=xyz
//   route.path   '/projects/abc'
//   route.parts  ['projects', 'abc']
//   route.query  { task: 'xyz' }
import { useEffect, useState } from './lib.js';

// A malformed escape (#/docs/%) must not take the whole app down.
function safeDecode(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

export function parseHash(hash = location.hash) {
  const raw = hash.replace(/^#/, '') || '/home';
  const [pathPart, queryPart = ''] = raw.split('?');
  const path = pathPart.startsWith('/') ? pathPart : `/${pathPart}`;
  const query = {};
  for (const [k, v] of new URLSearchParams(queryPart)) query[k] = v;
  return { path, parts: path.split('/').filter(Boolean).map(safeDecode), query };
}

function buildHash(path, query) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) if (v !== null && v !== undefined && v !== '') qs.set(k, v);
  const q = qs.toString();
  return `#${path}${q ? `?${q}` : ''}`;
}

// nav('/docs/abc') or nav('#/docs/abc'). Pass { replace: true } to avoid a history entry.
export function nav(to, { replace = false } = {}) {
  const hash = to.startsWith('#') ? to : `#${to}`;
  if (hash === location.hash) return;
  if (replace) history.replaceState(null, '', hash), window.dispatchEvent(new HashChangeEvent('hashchange'));
  else location.hash = hash;
}

// Merge into the current query string. A null value removes the key.
export function setQuery(patch, { replace = false } = {}) {
  const { path, query } = parseHash();
  nav(buildHash(path, { ...query, ...patch }), { replace });
}

export function useRoute() {
  const [route, setRoute] = useState(parseHash);
  useEffect(() => {
    const onChange = () => setRoute(parseHash());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

// The task drawer is global: any screen can open a task on top of itself.
export const openTask = (id) => setQuery({ task: id });
export const closeTask = () => setQuery({ task: null }, { replace: true });
