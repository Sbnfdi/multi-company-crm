// Never-blank watchdog + preloader dismissal. External file (not inline)
// so the Content-Security-Policy can keep script-src 'self' with no
// unsafe-inline / hash to maintain. Loaded before the app bundle.
//
// Boot recovery (2026-12-31 stuck-watchdog fix): the old version only
// auto-reloaded ONCE per tab session on an asset error, and its Reset
// button cleared localStorage but left the service worker + Cache
// Storage untouched — so a stale shell survived every reload/reset and
// the user sat on this screen forever. Now:
// - Attempts are timestamped: up to 2 automatic recoveries per incident
//   (10-minute window), then the buttons show. A successful boot clears
//   the counter (main.jsx), so the next deploy gets fresh attempts.
// - Recovery 1: cache-busting reload (fresh index, bypasses HTTP cache).
// - Recovery 2 (and Reset button): full purge — unregister service
//   workers, delete fieldnote-* caches, clear boot flags — then a
//   cache-busting reload. Login token is kept on auto-recovery; Reset
//   also clears fieldnote localStorage (offline queue keys preserved).
// - The 12s timeout itself triggers recovery: if the fallback is still
//   in the DOM, React never mounted (bundle failed/hung), which no slow
//   API can cause — App renders its shell before any fetch resolves.
// - Offline: never purge (the cached shell is the offline POS) and
//   never auto-reload; just show the buttons.
// - Unstyled boot (2026-12-31 screenshot): a stale shell can point at a
//   deleted hashed CSS file while its JS still loads (cached), so React
//   mounts with NO styles and no error reaches this script — the head
//   stylesheet's error event fires before this end-of-body script runs,
//   and __fnBooted suppresses the timeout path. So poll a sentinel:
//   styles.css sets --fn-styles-loaded on :root; if a production
//   /assets/*.css link exists but the sentinel (or its sheet rules) is
//   missing, auto-recover the same way. main.jsx only clears the
//   attempt counters when styles actually loaded, so this cannot loop.
(function () {
  window.__fnPreStart = Date.now();
  var KEY = 'fieldnote-boot-retry';
  var WINDOW_MS = 10 * 60 * 1000;
  var MAX_AUTO = 2;
  var recovering = false;

  function readAttempts() {
    try {
      var raw = sessionStorage.getItem(KEY);
      if (!raw) return { n: 0, t: 0 };
      if (raw === '1') return { n: 1, t: Date.now() }; // legacy flag
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.n !== 'number') return { n: 0, t: 0 };
      if (Date.now() - (parsed.t || 0) > WINDOW_MS) return { n: 0, t: 0 };
      return parsed;
    } catch (e) { return { n: 0, t: 0 }; }
  }
  function writeAttempts(n) {
    try { sessionStorage.setItem(KEY, JSON.stringify({ n: n, t: Date.now() })); } catch (e) {}
  }
  function bustUrl() {
    try {
      var url = new URL(location.href);
      url.searchParams.set('fnv', String(Date.now()));
      return url.pathname + url.search + url.hash;
    } catch (e) { return location.pathname + '?fnv=' + Date.now(); }
  }
  function withTimeout(promise, ms) {
    return Promise.race([
      Promise.resolve(promise).catch(function () {}),
      new Promise(function (resolve) { setTimeout(resolve, ms); })
    ]);
  }
  function purge() {
    var jobs = [];
    try {
      if ('serviceWorker' in navigator && navigator.serviceWorker.getRegistrations) {
        jobs.push(navigator.serviceWorker.getRegistrations().then(function (regs) {
          return Promise.all(regs.map(function (r) { return r.unregister().catch(function () {}); }));
        }));
      }
    } catch (e) {}
    try {
      if (window.caches && caches.keys) {
        jobs.push(caches.keys().then(function (keys) {
          return Promise.all(keys.filter(function (k) { return k.indexOf('fieldnote-') === 0; })
            .map(function (k) { return caches.delete(k).catch(function () {}); }));
        }));
      }
    } catch (e) {}
    return withTimeout(Promise.all(jobs), 3000);
  }
  function recover(fullPurge) {
    if (recovering) return;
    recovering = true;
    if (fullPurge) {
      purge().then(function () { location.replace(bustUrl()); });
    } else {
      location.replace(bustUrl());
    }
  }
  function autoRecover() {
    if (recovering || !navigator.onLine) return false;
    var attempts = readAttempts();
    if (attempts.n >= MAX_AUTO) return false;
    writeAttempts(attempts.n + 1);
    // First try a plain cache-bust; if that already failed once, the
    // service worker / cache storage itself is the problem — purge it.
    recover(attempts.n >= 1);
    return true;
  }
  function showButtons() {
    var f = document.getElementById('boot-fallback');
    if (!f) return;
    var m = document.getElementById('boot-msg');
    var a = document.getElementById('boot-actions');
    if (m) m.textContent = 'This is taking longer than usual. Your data is safe — reload to continue.';
    if (a) a.style.display = 'block';
  }

  var rb = document.getElementById('boot-reload');
  if (rb) rb.addEventListener('click', function () { recover(false); });
  var xb = document.getElementById('boot-reset');
  if (xb) xb.addEventListener('click', function () {
    try {
      Object.keys(localStorage)
        .filter(function (k) { return k.indexOf('fieldnote') === 0 && k.indexOf('fieldnote-offline') !== 0; })
        .forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) {}
    try { sessionStorage.removeItem(KEY); sessionStorage.removeItem('fieldnote-chunk-retry'); } catch (e) {}
    recover(true);
  });

  // Preloader force-remove: never blocks the app even if bundle is slow.
  setTimeout(function () {
    var p = document.getElementById('fn-pre');
    if (p) { p.classList.add('fn-done'); setTimeout(function () { p.remove(); }, 400); }
  },1200);

  // Asset load failure (stale index -> deleted chunk after a deploy).
  // Only our own build/boot assets count: a Google Fonts stylesheet
  // failing must never trigger a recovery reload.
  window.addEventListener('error', function (ev) {
    var t = ev && ev.target;
    if (!t) return;
    var url = t.src || t.href || '';
    var ours = url.indexOf(location.origin + '/assets/') === 0
      || url === location.origin + '/boot.css'
      || url === location.origin + '/boot-watchdog.js';
    if (ours && (t.tagName === 'SCRIPT' || t.tagName === 'LINK')) {
      if (!autoRecover()) showButtons();
    }
  }, true);

  // Unstyled-boot sentinel poll (see header). A pending head stylesheet
  // blocks this script's execution, so by the time we run it has either
  // applied or failed; the 1s grace covers lazy-injected sheets.
  function stylesLoaded() {
    try {
      var links = document.querySelectorAll('link[rel="stylesheet"][href*="/assets/"]');
      if (!links.length) return true; // dev mode: Vite injects styles via JS
      var sentinel = getComputedStyle(document.documentElement)
        .getPropertyValue('--fn-styles-loaded').trim();
      if (sentinel !== '1') return false;
      for (var i = 0; i < links.length; i++) {
        var sheet = links[i].sheet;
        if (!sheet) return false;
        try { if (!sheet.cssRules || !sheet.cssRules.length) return false; }
        catch (e) { /* cross-origin sheet: sentinel already proved ours */ }
      }
      return true;
    } catch (e) { return true; } // never recover on a check error
  }
  function showStyleBanner() {
    if (document.getElementById('fn-style-banner')) return;
    var bar = document.createElement('div');
    bar.id = 'fn-style-banner';
    bar.setAttribute('style', 'position:fixed;inset:auto 12px 12px 12px;z-index:99999;'
      + 'background:#101812;color:#f6f4ee;padding:14px 16px;border-radius:12px;'
      + 'font:600 14px system-ui,sans-serif;display:flex;gap:12px;align-items:center;'
      + 'justify-content:space-between;box-shadow:0 12px 32px rgba(0,0,0,.35)');
    var msg = document.createElement('span');
    msg.textContent = 'Fieldnote updated and this tab has old files. Reload to fix the display.';
    var btn = document.createElement('button');
    btn.textContent = 'Reload';
    btn.setAttribute('style', 'background:#c5dda9;color:#101812;border:0;border-radius:8px;'
      + 'padding:10px 18px;font:700 14px system-ui,sans-serif;cursor:pointer;flex:none');
    btn.addEventListener('click', function () {
      try { sessionStorage.removeItem(KEY); } catch (e) {}
      recover(true);
    });
    bar.appendChild(msg); bar.appendChild(btn);
    document.body.appendChild(bar);
  }
  var styleChecks = 0;
  var styleTimer = setInterval(function () {
    styleChecks++;
    if (stylesLoaded()) { clearInterval(styleTimer); return; }
    if (styleChecks < 2) return; // ~1s grace for a slow sheet
    clearInterval(styleTimer);
    if (!autoRecover()) showStyleBanner();
  }, 500);
  // Bundle executed but threw before mounting, or a dynamic import died.
  function onEarlyError() {
    if (document.getElementById('boot-fallback') && !window.__fnBooted) {
      setTimeout(function () {
        if (document.getElementById('boot-fallback') && !autoRecover()) showButtons();
      }, 1500);
    }
  }
  window.addEventListener('error', onEarlyError);
  window.addEventListener('unhandledrejection', onEarlyError);

  // Hung bundle (no error event at all): if React still has not mounted
  // after 12s, recover automatically instead of waiting for a tap.
  setTimeout(function () {
    if (!document.getElementById('boot-fallback') || window.__fnBooted) return;
    if (!autoRecover()) showButtons();
  }, 12000);
})();
