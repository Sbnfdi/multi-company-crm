import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CircleHelp, Info } from 'lucide-react';
import { translator } from './i18n.js';

// In-app confirmation / notice popups (2026-12-30, Abdullah): every
// verification popup in the system uses the same fantastic popup as the
// sign-out confirm — never a browser-native popup.
//
// Usage (promise-based, callable from any handler):
//   if (!(await confirmDialog({ title, message, confirmLabel, danger }))) return;
//   await alertDialog({ title, message });
// or via the hook inside a component: const { confirm, alert } = useConfirm();
//
// Escape / backdrop click = No (safe choice). The safe button is
// auto-focused so Enter never confirms a destructive action by accident.
// Dialogs queue: a second request waits until the first is answered.

const ConfirmContext = createContext(null);

// Imperative bridge: the provider registers its enqueue function here so
// confirmDialog()/alertDialog() work from any handler without hook plumbing
// through the big workspace file. Before the provider mounts (or in SSR)
// confirm resolves false — the safe answer.
let enqueueDialog = null;

export function confirmDialog(options = {}) {
  const opts = typeof options === 'string' ? { message: options } : options;
  if (!enqueueDialog) return Promise.resolve(false);
  return enqueueDialog({ kind: 'confirm', ...opts });
}

export function alertDialog(options = {}) {
  const opts = typeof options === 'string' ? { message: options } : options;
  if (!enqueueDialog) return Promise.resolve(true);
  return enqueueDialog({ kind: 'alert', ...opts });
}

export function promptDialog(options = {}) {
  const opts = typeof options === 'string' ? { message: options } : options;
  if (!enqueueDialog) return Promise.resolve(null);
  return enqueueDialog({ kind: 'prompt', ...opts });
}

export function useConfirm() {
  const ctx = useContext(ConfirmContext);
  if (ctx) return ctx;
  return { confirm: confirmDialog, alert: alertDialog, prompt: promptDialog };
}

// Hold to Confirm (2026-12-30, Abdullah's micro-interactions list):
// destructive (danger) confirms need a deliberate press-and-hold — the
// button fills while held and only fires at 100%. Releasing early cancels.
// Keyboard: hold Enter/Space the same way. A plain click never deletes.
export function HoldConfirmButton({ label, onConfirm }) {
  const [hold, setHold] = useState(0);
  const rafRef = useRef(0);
  const startRef = useRef(0); const pointerRef = useRef(null);
  const HOLD_MS = 900;
  const stop = () => { cancelAnimationFrame(rafRef.current); rafRef.current = 0; pointerRef.current = null; setHold(0); };
  const start = () => {
    if (rafRef.current) return;
    startRef.current = performance.now();
    const tick = now => {
      const progress = Math.min(1, (now - startRef.current) / HOLD_MS);
      setHold(progress);
      if (progress >= 1) { rafRef.current = 0; onConfirm(); return; }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  };
  useEffect(() => () => cancelAnimationFrame(rafRef.current), []);
  return (
    <button
      type="button"
      className="sign-out-yes is-danger hold-confirm"
      style={{ '--hold': hold }}
      aria-label={`${label} — press and hold to confirm`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(hold*100)}
      onPointerDown={e => { e.preventDefault(); if(pointerRef.current!==null)return; pointerRef.current=e.pointerId; start(); }}
      onPointerUp={e=>{if(e.pointerId===pointerRef.current)stop()}}
      onPointerMove={e=>{if(e.pointerId!==pointerRef.current)return; const r=e.currentTarget.getBoundingClientRect(); if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)stop()}}
      onPointerCancel={e=>{if(e.pointerId===pointerRef.current)stop()}}
      onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); start(); } }}
      onKeyUp={e => { if (e.key === 'Enter' || e.key === ' ') stop(); }}
      onClick={e => e.preventDefault()}
      onContextMenu={e => e.preventDefault()}
    >
      <span className="hold-fill" aria-hidden="true" />
      <span className="hold-label">{hold > 0 ? 'Keep holding…' : label}</span>
    </button>
  );
}

export function ConfirmDialogProvider({ children }) {
  const [queue, setQueue] = useState([]);
  const idRef = useRef(0);
  const current = queue[0] || null;

  const enqueue = useCallback(options => new Promise(resolve => {
    idRef.current += 1;
    setQueue(q => [...q, { ...options, id: idRef.current, resolve }]);
  }), []);

  useEffect(() => {
    enqueueDialog = enqueue;
    return () => { if (enqueueDialog === enqueue) enqueueDialog = null; };
  }, [enqueue]);

  const settle = useCallback(value => {
    setQueue(q => {
      const [head, ...rest] = q;
      head?.resolve(value);
      return rest;
    });
  }, []);

  const api = useRef({
    confirm: options => confirmDialog(options),
    alert: options => alertDialog(options),
    prompt: options => promptDialog(options),
  }).current;

  // Language follows the workspace setting, which CRMWorkspace mirrors onto
  // <html lang>; read it when the dialog shows so Urdu/Arabic apply.
  const t = translator(typeof document !== 'undefined' ? document.documentElement.lang : 'en');

  return (
    <ConfirmContext.Provider value={api}>
      {children}
      {current && (
        <div
          className="modal-scrim sign-out-scrim confirm-dialog-scrim"
          onMouseDown={e => { if (e.target === e.currentTarget) settle(current.kind === 'alert' ? true : current.kind === 'prompt' ? null : false); }}
        >
          <div
            className="sign-out-modal confirm-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-dialog-title"
            aria-describedby="confirm-dialog-desc"
            onKeyDown={e => { if (e.key === 'Escape') settle(current.kind === 'alert' ? true : current.kind === 'prompt' ? null : false); }}
          >
            <span className={`sign-out-icon confirm-dialog-icon${current.danger ? ' is-danger' : ''}`}>
              {current.danger ? <AlertTriangle size={20} /> : current.kind === 'alert' ? <Info size={20} /> : <CircleHelp size={20} />}
            </span>
            <h2 id="confirm-dialog-title">
              {current.title || (current.kind === 'alert' ? t('Notice') : t('Are you sure?'))}
            </h2>
            {current.message ? <p id="confirm-dialog-desc">{current.message}</p> : null}
            {current.kind === 'prompt' && (
              <input
                key={current.id}
                className="confirm-dialog-input"
                autoFocus
                defaultValue={current.defaultValue || ''}
                placeholder={current.placeholder || ''}
                aria-label={current.title || current.message || 'Input'}
                onKeyDown={e => { if (e.key === 'Enter') settle(e.currentTarget.value); }}
              />
            )}
            <div className="sign-out-actions">
              {current.kind !== 'alert' && (
                <button type="button" autoFocus={current.kind === 'confirm'} className="sign-out-no" onClick={() => settle(current.kind === 'prompt' ? null : false)}>
                  {current.cancelLabel || t('No, cancel')}
                </button>
              )}
              {current.danger && current.kind === 'confirm' ? (
                <HoldConfirmButton
                  key={current.id}
                  label={current.confirmLabel || t('Yes, continue')}
                  onConfirm={() => settle(true)}
                />
              ) : (
                <button
                  type="button"
                  autoFocus={current.kind === 'alert'}
                  className="sign-out-yes"
                  onClick={() => settle(current.kind === 'prompt'
                    ? (document.querySelector('.confirm-dialog-input')?.value ?? '')
                    : true)}
                >
                  {current.confirmLabel || (current.kind === 'alert' ? t('OK') : t('Yes, continue'))}
                </button>
              )}
            </div>
            {current.danger && current.kind === 'confirm' && (
              <span className="hold-hint">{t('Press and hold the button to confirm')}</span>
            )}
          </div>
        </div>
      )}
    </ConfirmContext.Provider>
  );
}
