// Light, dark or follow the system. The inline script in index.html applies the saved choice
// before first paint; this module keeps it in step afterwards.
const KEY = 'runway.theme';
const media = window.matchMedia('(prefers-color-scheme: dark)');

export function getThemePref() {
  const v = localStorage.getItem(KEY);
  return v === 'light' || v === 'dark' ? v : 'system';
}

export function resolvedTheme() {
  const pref = getThemePref();
  return pref === 'system' ? (media.matches ? 'dark' : 'light') : pref;
}

function apply() {
  document.documentElement.dataset.theme = resolvedTheme();
}

export function setThemePref(pref) {
  if (pref === 'system') localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, pref);
  apply();
  window.dispatchEvent(new Event('runway:theme'));
}

media.addEventListener('change', apply);
apply();
