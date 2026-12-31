/* Fieldnote service worker (Phase Q7 offline POS PWA).
 *
 * Safety rules (blank-page lesson, 2026-12-29):
 * - Versioned cache; bump SW_VERSION on every release that changes the
 *   shell so old caches are dropped on activate.
 * - Navigations are NETWORK-FIRST: online users always get the fresh
 *   index.html (never a stale shell pointing at deleted chunks). The
 *   last good index is kept only as an offline fallback shell.
 * - /api/ is NEVER cached and non-GET requests are never intercepted:
 *   no stale data, no replayed writes. Offline sales queue in
 *   IndexedDB (app code), not in the service worker.
 * - Only hashed build assets (/assets/*, immutable by name) are
 *   cache-first, plus the manifest/icons. That pair (shell + its hashed
 *   assets) is always self-consistent.
 * - No skipWaiting on install: a new version waits until the user taps
 *   "Refresh" in the update prompt, so a counter sale is never
 *   interrupted mid-entry by a reload.
 */
const SW_VERSION = 'v2';
const SHELL_CACHE = `fieldnote-shell-${SW_VERSION}`;
const ASSET_CACHE = `fieldnote-assets-${SW_VERSION}`;
const SHELL_KEY = '/__fieldnote_shell__';
const PRECACHE = ['/manifest.webmanifest', '/icons/icon.svg', '/boot.css', '/boot-watchdog.js'];

self.addEventListener('install', event => {
  // Deliberately NO self.skipWaiting() here — see header.
  event.waitUntil((async () => {
    try {
      const assets = await caches.open(ASSET_CACHE);
      await assets.addAll(PRECACHE).catch(() => {});
      // Precache the app shell + the hashed assets this index points at,
      // so the very first offline reload already works. Online
      // navigations stay network-first; this copy is fallback-only.
      const index = await fetch('/', { cache: 'no-store' });
      if (index.ok) {
        const html = await index.clone().text();
        const shell = await caches.open(SHELL_CACHE);
        await shell.put(SHELL_KEY, index);
        const urls = [...new Set([...html.matchAll(/\/assets\/[A-Za-z0-9._-]+/g)].map(m => m[0]))];
        await Promise.all(urls.map(u => assets.add(u).catch(() => {})));
      }
    } catch { /* install must never fail the app; runtime caching still applies */ }
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL_CACHE, ASSET_CACHE]);
    for (const key of await caches.keys()) {
      if (key.startsWith('fieldnote-') && !keep.has(key)) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  // Only the in-app update prompt (user tap) may activate a waiting SW.
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data && event.data.type === 'CACHE_ASSETS' && Array.isArray(event.data.urls)) {
    // The page reports the hashed chunks it actually loaded (incl. lazy
    // workspace chunk) so an offline reload can rebuild the same shell.
    const urls = event.data.urls.filter(u => typeof u === 'string' && u.startsWith('/assets/'));
    event.waitUntil(caches.open(ASSET_CACHE).then(cache =>
      Promise.all(urls.map(u => cache.add(u).catch(() => {})))));
  }
});

const OFFLINE_HTML = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Fieldnote</title></head>' +
  '<body style="min-height:100vh;display:grid;place-items:center;background:#f6f4ee;color:#202920;font-family:system-ui,sans-serif;text-align:center;padding:24px">' +
  '<div><div style="font-size:22px;font-weight:700">fieldnote.</div>' +
  '<p style="color:#4c554a">You are offline and this device has not loaded Fieldnote yet. ' +
  'Connect to the internet once, sign in, and open Point of sale — after that, counter sales work offline.</p>' +
  '<p><a href="/" style="display:inline-block;padding:12px 20px;border-radius:10px;background:#405c3d;color:#fff;font-weight:700;text-decoration:none">Try again</a></p>' +
  '</div></body></html>';

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return; // writes: network only, never cached/replayed
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // fonts etc: network, browser cache
  if (url.pathname.startsWith('/api/')) return; // API: network only, never cached

  if (request.mode === 'navigate') {
    // Network-first index; cache a copy as the offline shell fallback.
    event.respondWith((async () => {
      try {
        const fresh = await fetch(request);
        if (fresh.ok) {
          const copy = fresh.clone();
          caches.open(SHELL_CACHE).then(cache => cache.put(SHELL_KEY, copy)).catch(() => {});
        }
        return fresh;
      } catch {
        const shell = await caches.match(SHELL_KEY);
        if (shell) return shell;
        return new Response(OFFLINE_HTML, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    })());
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    // Hashed, immutable build assets: cache-first.
    event.respondWith((async () => {
      const cached = await caches.match(request);
      if (cached) return cached;
      const fresh = await fetch(request);
      if (fresh.ok) {
        const copy = fresh.clone();
        caches.open(ASSET_CACHE).then(cache => cache.put(request, copy)).catch(() => {});
      }
      return fresh;
    })());
    return;
  }

  if (PRECACHE.includes(url.pathname)) {
    event.respondWith((async () => {
      const cached = await caches.match(request);
      if (cached) return cached;
      const fresh = await fetch(request);
      if (fresh.ok) {
        const copy = fresh.clone();
        caches.open(ASSET_CACHE).then(cache => cache.put(request, copy)).catch(() => {});
      }
      return fresh;
    })());
  }
  // Everything else: default network behaviour.
});
