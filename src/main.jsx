import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { RootErrorBoundary } from './ErrorBoundary.jsx';
import { ConfirmDialogProvider } from './ConfirmDialog.jsx';
import { installMicroInteractions } from './micro-interactions.js';
import { clearBootAttempts, stylesLoaded } from './boot-recovery.js';
import './styles.css';

// Micro-interactions (search expand, tab glide, magnetic buttons, …):
// guarded — polish must never break startup.
try { installMicroInteractions(); } catch { /* noop */ }

// Phase O: activate the async font stylesheet after first paint. Guarded —
// font activation must never be able to break app startup.
try {
  requestAnimationFrame(() => {
    try { document.querySelector('link[data-fonts]')?.setAttribute('media', 'all'); } catch { /* noop */ }
  });
} catch { /* noop */ }

// Preloader dismissal: keep the cute orbit at least ~600ms so it does not
// flash, fade it out once React has painted. The inline watchdog in
// index.html force-removes it at 1200ms if this bundle is slow, so the
// preloader can never block the login/workspace.
try {
  const started = window.__fnPreStart || Date.now();
  const wait = Math.max(0, 600 - (Date.now() - started));
  setTimeout(() => {
    try {
      const pre = document.getElementById('fn-pre');
      if (pre) { pre.classList.add('fn-done'); setTimeout(() => pre.remove(), 400); }
    } catch { /* noop */ }
  }, wait);
} catch { /* noop */ }

// Never-blank: top-level boundary outside all cache/session-dependent code.
createRoot(document.getElementById('root')).render(
  <React.StrictMode><RootErrorBoundary><ConfirmDialogProvider><App /></ConfirmDialogProvider></RootErrorBoundary></React.StrictMode>
);

// Boot succeeded: tell the watchdog, reset its recovery counters so the
// next deploy gets fresh attempts, and strip the cache-bust param the
// recovery reload added. App renders its shell before any API call
// resolves, so a slow API can never re-trigger the watchdog.
try {
  window.__fnBooted = true;
  // Only a STYLED boot is a success: if the hashed CSS was deleted under
  // a stale shell, leave the counters so the watchdog's sentinel poll
  // recovers (bust, then purge) instead of looping unstyled forever.
  if (stylesLoaded()) clearBootAttempts();
  const url = new URL(window.location.href);
  if (url.searchParams.has('fnv') || url.searchParams.has('v')) {
    url.searchParams.delete('fnv');
    url.searchParams.delete('v');
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);
  }
} catch { /* noop */ }
