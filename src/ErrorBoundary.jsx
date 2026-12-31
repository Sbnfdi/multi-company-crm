import { Component, lazy } from 'react';
import { readAttempts, writeAttempts, bustUrl, purgeAndReload, clearBootAttempts } from './boot-recovery.js';

// Phase J1: a render error or a failed lazy chunk must never white-screen the
// whole app (the Inventory blank-screen bug). Each view is wrapped in this
// boundary: the shell/sidebar stay alive and the user gets a friendly retry.
export class ViewErrorBoundary extends Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error) { console.error('[fieldnote] view error:', error); }
  reset = () => { this.setState({ error: null }); this.props.onRetry?.(); };
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    const chunkFailed = /dynamically imported|Loading chunk|Importing a module script failed|Failed to fetch/i.test(String(error?.message || error));
    return <section className="panel view-error" role="alert">
      <div className="section-overline">SOMETHING WENT WRONG</div>
      <h2>{this.props.label || 'This screen'} could not be displayed</h2>
      <p>{chunkFailed
        ? 'Part of the app could not be loaded — this can happen right after an update. Reloading the page fixes it; your data is safe.'
        : 'The rest of your workspace is fine and your data is safe. Try again, or pick another module from the menu.'}</p>
      <div className="view-error-actions">
        {!chunkFailed && <button type="button" className="primary-action" onClick={this.reset}>Try again</button>}
        <button type="button" className={chunkFailed ? 'primary-action' : 'small-link'} onClick={() => window.location.replace(bustUrl())}>Reload page</button>
        {this.props.onSignOut && <button type="button" className="small-link" onClick={this.props.onSignOut}>Sign out</button>}
      </div>
    </section>;
  }
}

// Lazy chunk loading with retry: a transient network blip or a deploy landing
// mid-session should not permanently break a screen. Retries twice with a
// short backoff; a final failure surfaces to ViewErrorBoundary (reload fixes
// stale-chunk-after-deploy cases).
export function lazyWithRetry(loader) {
  return lazy(async () => {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await loader(); }
      catch (e) { lastError = e; if (attempt < 2) await new Promise(r => setTimeout(r, 350 * (attempt + 1))); }
    }
    // Stale chunk after a deploy: up to 2 automatic recoveries per
    // 10-minute incident window (timestamped, cleared on boot — a tab
    // open across several deploys recovers from each; the old
    // once-per-session flag stranded users on the watchdog screen).
    // First a cache-busting reload; if that already failed, purge the
    // service worker + caches, which is where the stale shell lives.
    try {
      if (navigator.onLine) {
        const attempts = readAttempts('fieldnote-chunk-retry');
        if (attempts.n < 2) {
          writeAttempts('fieldnote-chunk-retry', attempts.n + 1);
          if (attempts.n >= 1) { purgeAndReload(); }
          else window.location.replace(bustUrl());
          return new Promise(() => {});
        }
      }
    } catch { /* storage unavailable: fall through to boundary */ }
    throw lastError;
  });
}

// Top-level boundary (main.jsx): even if App itself throws during render
// (corrupt cached shell, unexpected bootstrap shape), the user gets a
// recovery screen with reload/reset — never a blank page. Inline styles
// only, so it renders even if the stylesheet failed to load.
export class RootErrorBoundary extends Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error) { console.error('[fieldnote] root error:', error); }
  resetApp = () => {
    // Full reset: localStorage (offline queue preserved) + SW/cache
    // purge. Clearing storage alone left the stale shell in place.
    try {
      Object.keys(localStorage)
        .filter(k => k.startsWith('fieldnote') && !k.startsWith('fieldnote-offline'))
        .forEach(k => localStorage.removeItem(k));
    } catch { /* noop */ }
    clearBootAttempts();
    purgeAndReload();
  };
  render() {
    if (!this.state.error) return this.props.children;
    return <main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: '#f6f4ee', color: '#202920', fontFamily: 'system-ui,sans-serif', textAlign: 'center', padding: 24 }}>
      <div>
        <div style={{ fontSize: 20, fontWeight: 700 }}>fieldnote.</div>
        <h1 style={{ fontSize: 20 }}>Something went wrong opening the app</h1>
        <p style={{ color: '#6b7268' }}>Your data is safe. Reload to continue; if it keeps happening, reset the app data on this device and sign in again.</p>
        <p>
          <button type="button" onClick={() => window.location.replace(bustUrl())} style={{ padding: '16px 24px', border: 0, borderRadius: 10, background: '#405c3d', color: '#fff', fontWeight: 700, marginRight: 8 }}>Reload page</button>
          <button type="button" onClick={this.resetApp} style={{ padding: '16px 24px', border: '1px solid #c9cec2', borderRadius: 10, background: '#fff', fontWeight: 700 }}>Reset &amp; reload</button>
        </p>
      </div>
    </main>;
  }
}
