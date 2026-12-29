import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { RootErrorBoundary } from './ErrorBoundary.jsx';
import './styles.css';

// Phase O: activate the async font stylesheet after first paint. Guarded —
// font activation must never be able to break app startup.
try {
  requestAnimationFrame(() => {
    try { document.querySelector('link[data-fonts]')?.setAttribute('media', 'all'); } catch { /* noop */ }
  });
} catch { /* noop */ }

// Never-blank: top-level boundary outside all cache/session-dependent code.
createRoot(document.getElementById('root')).render(
  <React.StrictMode><RootErrorBoundary><App /></RootErrorBoundary></React.StrictMode>
);
