// Phase J client cache: stale-while-revalidate + in-flight dedupe, keyed by
// user+company so data never leaks across accounts. In-memory for API data;
// localStorage only for the shell (user/settings/modules) for instant paint.
const store = new Map();      // key -> {value, at}
const inflight = new Map();   // key -> Promise
export const FRESH_MS = 30000;

export const cacheKey = (userId, companyId, path) => `${userId || ''}:${companyId || ''}:${path}`;

export function cacheGet(key) {
  const hit = store.get(key);
  return hit ? { value: hit.value, fresh: Date.now() - hit.at < FRESH_MS } : null;
}
export function cacheSet(key, value) { store.set(key, { value, at: Date.now() }); }
export function cacheInvalidate(prefix) {
  for (const k of store.keys()) if (k.includes(prefix)) store.delete(k);
}
export function cacheClear() { store.clear(); inflight.clear(); }

// Dedupe concurrent identical GETs; returns the shared promise.
export function dedupe(key, factory) {
  if (inflight.has(key)) return inflight.get(key);
  const p = Promise.resolve().then(factory).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

// Optimistic list helpers (pure, unit-tested in smoke via import).
export const optimisticInsert = (list, item) => [item, ...(Array.isArray(list) ? list : [])];
export const optimisticReplace = (list, tempId, item) =>
  (Array.isArray(list) ? list : []).map(x => (x.id === tempId ? { ...x, ...item, id: item.id || tempId } : x));
export const optimisticRemove = (list, tempId) => (Array.isArray(list) ? list : []).filter(x => x.id !== tempId);

// Shell cache (instant paint on reload; revalidated in background).
// Versioned + shape-validated: a shell saved by an older deploy (different
// bootstrap shape) or a corrupt entry must never reach render — it is
// discarded and the app falls back to a fresh session check / sign-in.
// (Blank-page-on-reload guard, 2026-12-29.)
const SHELL_KEY = 'fieldnote-shell';
export const SHELL_VERSION = 2;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
export function validShell(sh) {
  if (!isObj(sh) || sh.v !== SHELL_VERSION) return null;
  if (sh.user != null && (!isObj(sh.user) || typeof sh.user.id !== 'string' || typeof sh.user.companyId !== 'string')) return null;
  if (sh.bootstrap != null) {
    const b = sh.bootstrap;
    if (!isObj(b)) return null;
    if (b.modules != null && !Array.isArray(b.modules)) return null;
    if (b.workspaces != null && !Array.isArray(b.workspaces)) return null;
    if (b.branches != null && !Array.isArray(b.branches)) return null;
    if (b.overview != null && !isObj(b.overview)) return null;
    if (b.settings != null && !isObj(b.settings)) return null;
  }
  if (sh.settings != null && !isObj(sh.settings)) return null;
  return sh;
}
export function shellSave(shell) {
  try { localStorage.setItem(SHELL_KEY, JSON.stringify({ ...shell, v: SHELL_VERSION })); } catch { /* quota */ }
}
export function shellLoad() {
  try {
    const sh = validShell(JSON.parse(localStorage.getItem(SHELL_KEY) || 'null'));
    if (!sh) { try { localStorage.removeItem(SHELL_KEY); } catch { /* noop */ } }
    return sh;
  } catch { return null; }
}
// Storage can throw in some Android WebViews (blocked cookies / private
// mode); every token read/write goes through these guards.
export const storageGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
export const storageSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* noop */ } };
export const storageRemove = k => { try { localStorage.removeItem(k); } catch { /* noop */ } };
export function shellClear() {
  try { localStorage.removeItem(SHELL_KEY); } catch { /* noop */ }
  cacheClear();
}
