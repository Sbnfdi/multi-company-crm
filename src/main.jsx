import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { RootErrorBoundary } from './ErrorBoundary.jsx';
import { ConfirmDialogProvider } from './ConfirmDialog.jsx';
import { installMicroInteractions } from './micro-interactions.js';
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
