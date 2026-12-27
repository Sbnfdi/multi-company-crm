import { Component, lazy } from 'react';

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
        <button type="button" className={chunkFailed ? 'primary-action' : 'small-link'} onClick={() => window.location.reload()}>Reload page</button>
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
    throw lastError;
  });
}
