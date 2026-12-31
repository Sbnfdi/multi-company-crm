/* Fieldnote service worker (Phase Q7 offline POS PWA).
 *
 * Safety rules (blank-page lesson 2026-12-29, stuck-watchdog 2026-12-31):
 * - Versioned cache; bump SW_VERSION on every release that changes the
 *   shell so old caches are dropped on activate.
 * - skipWaiting + clients.claim: a new SW takes over immediately. This
 *   does NOT reload open pages (the page only reloads on controllerchange
 *   when the user tapped the update prompt — see offline-pos.js), so a
 *   counter sale is never interrupted; the next navigation simply gets
 *   the fresh shell. The old wait-for-tap policy stranded users on a
 *   stale shell whose chunks a deploy had deleted.
 * - Navigations are NETWORK-FIRST with a 5s timeout: online users always
 *   get the fresh index.html (never a stale shell pointing at deleted
 *   chunks); on network failure/timeout/5xx the last good index is the
 *   offline fallback shell. A hung navigation fetch must never hang boot.
 * - /api/ is NEVER cached and non-GET requests are never intercepted:
 *   no stale data, no replayed writes. Offline sales queue in
 *   IndexedDB (app code), not in the service worker.
 * - Only hashed build assets (/assets/*, immutable by name) are
 *   cache-first. Boot files (boot-watchdog.js, boot.css) and the
 *   manifest/icons are NETWORK-FIRST with cache fallback — cache-first
 *   boot files meant watchdog fixes never reached stuck users.
 * - Shell/asset coherence (2026-12-31 unstyled screenshot): the cached
 *   fallback shell is only updated once every hashed asset it points
 *   at is cached with the right content type, and it is only SERVED
 *   when those assets are still in cache. Before this, navigation
 *   cached a new shell without its CSS; a later deploy deleted that
 *   CSS, the timeout fallback served the shell, JS loaded from cache
 *   but CSS 404'd — React mounted completely unstyled and the head
 *   stylesheet's error fired before the watchdog script even ran.
 *   Asset responses with a wrong content type (SPA HTML for a .css)
 *   are never cached and surface as 504 so recovery can trigger.
 */
const SW_VERSION = 'v4';
const SHELL_CACHE = `fieldnote-shell-${SW_VERSION}`;
const ASSET_CACHE = `fieldnote-assets-${SW_VERSION}`;
const SHELL_KEY = '/__fieldnote_shell__';
const PRECACHE = ['/manifest.webmanifest', '/icons/icon.svg', '/boot.css', '/boot-watchdog.js'];
const NAV_TIMEOUT_MS = 5000;

function fetchWithTimeout(request, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(request, { signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

// A .css/.js asset answered with HTML (SPA fallback / deploy window)
// must never be cached or handed to the page as if it loaded — the
// browser silently drops it and the app boots unstyled.
function assetTypeOk(pathname, response) {
  if (!response || !response.ok) return false;
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (pathname.endsWith('.css')) return type.includes('text/css');
  if (pathname.endsWith('.js')) return type.includes('javascript') || type.includes('ecmascript');
  return !type.includes('text/html');
}

function shellAssetUrls(html) {
  return [...new Set([...html.matchAll(/\/assets\/[A-Za-z0-9._-]+/g)].map(m => m[0]))];
}

async function cacheAsset(url) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(url);
  if (cached && assetTypeOk(url, cached)) return true;
  if (cached) await cache.delete(url); // poisoned entry (HTML as CSS)
  try {
    const fresh = await fetchWithTimeout(new Request(url, { cache: 'no-store' }), NAV_TIMEOUT_MS);
    if (!assetTypeOk(url, fresh)) return false;
    await cache.put(url, fresh);
    return true;
  } catch { return false; }
}

// Only promote an index to the fallback shell once every asset it
// references is cached coherently — shell and assets move as a version.
async function cacheShellCoherent(indexResponse) {
  try {
    const html = await indexResponse.clone().text();
    const urls = shellAssetUrls(html);
    const results = await Promise.all(urls.map(cacheAsset));
    if (results.some(ok => !ok)) return false;
    const shell = await caches.open(SHELL_CACHE);
    await shell.put(SHELL_KEY, indexResponse);
    return true;
  } catch { return false; }
}

// Serve the fallback shell only if its assets are still cached;
// otherwise it would boot unstyled/broken — caller falls through to
// the network error or the offline page instead.
async function coherentShell() {
  const shell = await caches.match(SHELL_KEY);
  if (!shell) return null;
  try {
    const html = await shell.clone().text();
    for (const url of shellAssetUrls(html)) {
      const cached = await caches.match(url);
      if (!cached || !assetTypeOk(url, cached)) return null;
    }
    return shell;
  } catch { return null; }
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    // Take over immediately; open pages are not force-reloaded.
    await self.skipWaiting();
    try {
      const assets = await caches.open(ASSET_CACHE);
      await assets.addAll(PRECACHE).catch(() => {});
      // Precache the app shell + the hashed assets this index points at,
      // so the very first offline reload already works. Online
      // navigations stay network-first; this copy is fallback-only.
      const index = await fetchWithTimeout(new Request('/', { cache: 'no-store' }), NAV_TIMEOUT_MS);
      if (index.ok) await cacheShellCoherent(index);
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
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data && event.data.type === 'CACHE_ASSETS' && Array.isArray(event.data.urls)) {
    // The page reports the hashed chunks it actually loaded (incl. lazy
    // workspace chunk) so an offline reload can rebuild the same shell.
    const urls = event.data.urls.filter(u => typeof u === 'string' && u.startsWith('/assets/'));
    event.waitUntil(Promise.all(urls.map(u => cacheAsset(u).catch(() => {}))));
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
    // Network-first index (5s cap); cache a copy as offline fallback.
    // Deploy-window 5xx / hung fetch falls back to the last good shell
    // instead of an error page or an endless boot.
    event.respondWith((async () => {
      try {
        const fresh = await fetchWithTimeout(request, NAV_TIMEOUT_MS);
        if (fresh.ok) {
          // Promote to fallback shell only with its assets cached too
          // (background; never delays this navigation).
          event.waitUntil(cacheShellCoherent(fresh.clone()).catch(() => {}));
          return fresh;
        }
        const shell = await coherentShell();
        return shell || fresh;
      } catch {
        const shell = await coherentShell();
        if (shell) return shell;
        return new Response(OFFLINE_HTML, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    })());
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    // Hashed, immutable build assets: cache-first, but only entries
    // with the right content type. A deleted asset (stale shell) or an
    // HTML answer for a .css/.js becomes a loud 504 after one no-store
    // retry, so the watchdog recovery fires instead of a silent
    // unstyled boot.
    event.respondWith((async () => {
      const cached = await caches.match(request);
      if (cached && assetTypeOk(url.pathname, cached)) return cached;
      if (cached) {
        const cache = await caches.open(ASSET_CACHE);
        await cache.delete(request).catch(() => {});
      }
      let fresh = await fetch(request).catch(() => null);
      if (!assetTypeOk(url.pathname, fresh)) {
        fresh = await fetch(new Request(request, { cache: 'no-store' })).catch(() => null);
      }
      if (assetTypeOk(url.pathname, fresh)) {
        const copy = fresh.clone();
        caches.open(ASSET_CACHE).then(cache => cache.put(request, copy)).catch(() => {});
        return fresh;
      }
      return new Response('Asset unavailable (stale shell)', {
        status: 504, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    })());
    return;
  }

  if (PRECACHE.includes(url.pathname)) {
    // Boot files / manifest / icons: network-first so fixes land
    // immediately, cache only as offline fallback.
    event.respondWith((async () => {
      try {
        const fresh = await fetchWithTimeout(request, NAV_TIMEOUT_MS);
        if (fresh.ok) {
          const copy = fresh.clone();
          caches.open(ASSET_CACHE).then(cache => cache.put(request, copy)).catch(() => {});
          return fresh;
        }
        throw new Error('boot file ' + fresh.status);
      } catch {
        const cached = await caches.match(request);
        if (cached) return cached;
        return fetch(request);
      }
    })());
  }
  // Everything else: default network behaviour.
});
