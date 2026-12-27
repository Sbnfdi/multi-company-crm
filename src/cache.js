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
const SHELL_KEY = 'fieldnote-shell';
export function shellSave(shell) {
  try { localStorage.setItem(SHELL_KEY, JSON.stringify(shell)); } catch { /* quota */ }
}
export function shellLoad() {
  try { return JSON.parse(localStorage.getItem(SHELL_KEY) || 'null'); } catch { return null; }
}
export function shellClear() {
  try { localStorage.removeItem(SHELL_KEY); } catch { /* noop */ }
  cacheClear();
}
