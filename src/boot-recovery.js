// Shared boot/chunk recovery for in-app code (public/boot-watchdog.js is
// the pre-bundle twin of this logic — keep the two in step).
//
// 2026-12-31 stuck-watchdog fix: recovery attempts are timestamped with
// a 10-minute window instead of a once-per-tab-session flag, so a tab
// left open across several deploys can recover from each one. A
// successful boot clears the counters. Full purge unregisters service
// workers and deletes fieldnote-* caches — the old Reset only cleared
// localStorage, so a stale shell survived it forever.

const WINDOW_MS = 10 * 60 * 1000;

export function readAttempts(key) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return { n: 0, t: 0 };
    if (raw === '1') return { n: 1, t: Date.now() }; // legacy flag
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.n !== 'number') return { n: 0, t: 0 };
    if (Date.now() - (parsed.t || 0) > WINDOW_MS) return { n: 0, t: 0 };
    return parsed;
  } catch { return { n: 0, t: 0 }; }
}

export function writeAttempts(key, n) {
  try { sessionStorage.setItem(key, JSON.stringify({ n, t: Date.now() })); } catch { /* noop */ }
}

// Unstyled-boot sentinel (2026-12-31): styles.css sets
// --fn-styles-loaded on :root. If a production /assets/*.css link is
// present but the sentinel is missing, the shell pointed at a deleted
// CSS file and React mounted unstyled — boot must NOT count as success
// (clearing the counters would let the watchdog recovery loop forever).
export function stylesLoaded() {
  try {
    const links = document.querySelectorAll('link[rel="stylesheet"][href*="/assets/"]');
    if (!links.length) return true; // dev: Vite injects styles via JS
    return getComputedStyle(document.documentElement)
      .getPropertyValue('--fn-styles-loaded').trim() === '1';
  } catch { return true; }
}

export function clearBootAttempts() {
  try {
    sessionStorage.removeItem('fieldnote-boot-retry');
    sessionStorage.removeItem('fieldnote-chunk-retry');
  } catch { /* noop */ }
}

export function bustUrl() {
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('fnv', String(Date.now()));
    url.searchParams.delete('v');
    return url.pathname + url.search + url.hash;
  } catch { return `${window.location.pathname}?fnv=${Date.now()}`; }
}

function withTimeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise(resolve => setTimeout(resolve, ms)),
  ]);
}

// Unregister SWs + drop fieldnote caches. Never call while offline
// sales may rely on the cached shell unless the user explicitly reset.
export async function purgeServiceWorkersAndCaches() {
  const jobs = [];
  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker.getRegistrations) {
      jobs.push(navigator.serviceWorker.getRegistrations().then(regs =>
        Promise.all(regs.map(r => r.unregister().catch(() => {})))));
    }
  } catch { /* noop */ }
  try {
    if (window.caches?.keys) {
      jobs.push(caches.keys().then(keys =>
        Promise.all(keys.filter(k => k.startsWith('fieldnote-'))
          .map(k => caches.delete(k).catch(() => {})))));
    }
  } catch { /* noop */ }
  await withTimeout(Promise.all(jobs), 3000);
}

export async function purgeAndReload() {
  await purgeServiceWorkersAndCaches();
  window.location.replace(bustUrl());
}
