import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Printer } from 'lucide-react';
import { alertDialog, confirmDialog, promptDialog } from './ConfirmDialog.jsx';
import { downloadAuthed } from './PhaseA.jsx';

// Phase 5 (discoverability): the credit-note, CSV-export and POS-drawer
// actions used to live only inside Operations/Reports. These shared
// controls put them on the screens where people look for them — the
// invoice list row, the invoice detail, each list header and the POS
// screen — all calling the same endpoints as before.

// Credit note against one invoice. The amount is NEVER prefilled: the
// pending balance is shown in the prompt text and the person types the
// amount, then confirms a summary (Phase 6 double-payment guard).
export function CreditNoteButton({ invoice, req, money, onChanged, className = 'row-action' }) {
  const [busy, setBusy] = useState(false);
  const idemRef = useRef('');
  if (!invoice || invoice.status === 'void') return null;
  const total = Number(invoice.total || 0);
  const paid = Number(invoice.paymentSummary?.paidSoFar ?? invoice.paid ?? 0);
  const credited = Number(invoice.paymentSummary?.credited ?? invoice.credited ?? 0);
  const pending = Math.max(0, total - paid - credited);
  const maxCredit = Math.max(0, total - credited);
  if (maxCredit <= 0) return null;
  async function issue() {
    if (busy) return;
    const amountText = await promptDialog({
      title: `Credit note for ${invoice.number}`,
      message: `Invoice total ${money(total)} · paid ${money(paid)} · pending ${money(pending)}${credited ? ` · already credited ${money(credited)}` : ''}. Type the credit amount (maximum ${money(maxCredit)}). It is applied immediately and stock returns to inventory.`,
      placeholder: 'Credit amount, e.g. 25.00',
      confirmLabel: 'Continue',
    });
    if (amountText === null) return;
    const amount = Number(String(amountText).replace(/[^0-9.]/g, ''));
    if (!(amount > 0) || Math.round(amount * 100) > maxCredit) {
      await alertDialog({ title: 'Check the amount', message: `Enter an amount above zero and no more than ${money(maxCredit)}.` });
      return;
    }
    const reason = await promptDialog({
      title: 'Reason for the credit note',
      message: 'Shown on the credit note and in the audit log (optional).',
      placeholder: 'e.g. Returned item / billing correction',
      confirmLabel: 'Continue',
    });
    if (reason === null) return;
    const ok = await confirmDialog({
      title: `Issue credit note of ${money(Math.round(amount * 100))}?`,
      message: `Against ${invoice.number}. Pending becomes ${money(Math.max(0, pending - Math.round(amount * 100)))}${Math.round(amount * 100) > pending ? '; the part above the pending balance becomes money owed back to the customer (refund payable)' : ''}.`,
      confirmLabel: 'Issue credit note',
    });
    if (!ok) return;
    if (!idemRef.current) idemRef.current = 'cn-' + (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2));
    setBusy(true);
    try {
      const d = await req(`/api/invoices/${invoice.id}/credit-notes`, {
        method: 'POST',
        body: JSON.stringify({ amount, reason: reason.trim(), apply: true, restock: true, idempotencyKey: idemRef.current }),
      });
      idemRef.current = '';
      await alertDialog({
        title: 'Credit note issued',
        message: `${d.creditNote.number} for ${money(d.creditNote.amount)} applied to ${invoice.number}. Pending now ${money(d.creditNote.pending ?? 0)}.`,
      });
      onChanged?.(d.creditNote);
    } catch (e) {
      await alertDialog({ title: 'Could not issue credit note', message: e.message || 'Could not issue the credit note.' });
    } finally { setBusy(false); }
  }
  return <button type="button" className={className} disabled={busy} title="Issue a credit note against this invoice" onClick={issue}>
    {busy ? 'Issuing…' : 'Credit note'}
  </button>;
}

// One-click CSV download for a list/report kind (see
// GET /api/reports/export/:kind). Rendered only for roles the endpoint
// accepts, so nobody clicks into a 403.
export const CSV_EXPORT_ROLES = ['owner', 'admin', 'manager', 'accountant'];
export const FINANCE_CSV_ROLES = ['owner', 'admin', 'accountant'];
export function ExportCsvButton({ token, kind, label = 'Export CSV', role, finance = false, className = 'row-action' }) {
  const [busy, setBusy] = useState(false);
  if (!token || !(finance ? FINANCE_CSV_ROLES : CSV_EXPORT_ROLES).includes(role)) return null;
  async function download() {
    if (busy) return;
    setBusy(true);
    try { await downloadAuthed(token, `/api/reports/export/${kind}.csv`, `${kind}.csv`); }
    catch (e) { await alertDialog({ title: 'Export failed', message: e.message || 'Could not download the CSV.' }); }
    finally { setBusy(false); }
  }
  return <button type="button" className={className} disabled={busy} title={`Download ${label} as CSV`} onClick={download}>
    <Download size={13} /> {busy ? 'Preparing…' : label}
  </button>;
}

// POS cash drawer: open with a float, close with a counted amount, see
// the variance and the Z report (tender breakdown) for the shift, plus
// recent sessions with their Z reports.
export function DrawerPanel({ req, money, onChanged }) {
  const [session, setSession] = useState(undefined); // undefined = loading
  const [sessions, setSessions] = useState([]);
  const [zReport, setZReport] = useState(null);
  const [floatAmt, setFloatAmt] = useState('');
  const [counted, setCounted] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const load = useCallback(async () => {
    try {
      const [cur, list] = await Promise.all([
        req('/api/pos/drawer/current', { fresh: true }).catch(() => ({ session: null })),
        req('/api/pos/drawer/sessions', { fresh: true }).catch(() => ({ sessions: [] })),
      ]);
      setSession(cur.session || null);
      setSessions(list.sessions || []);
    } catch { setSession(null); }
  }, [req]);
  useEffect(() => { load(); }, [load]);
  async function openDrawer() {
    if (busy) return;
    setBusy(true); setMsg('');
    try {
      await req('/api/pos/drawer/open', { method: 'POST', body: JSON.stringify({ openingCash: Number(floatAmt || 0) }) });
      setFloatAmt(''); setZReport(null);
      setMsg('Drawer opened. Cash, card and bank collections now record against this shift.');
      await load(); onChanged?.();
    } catch (e) { setMsg(e.message || 'Could not open the drawer.'); }
    finally { setBusy(false); }
  }
  async function closeDrawer() {
    if (busy || !session) return;
    if (counted === '' || !(Number(counted) >= 0)) { setMsg('Count the cash in the drawer and type the counted amount first.'); return; }
    const ok = await confirmDialog({
      title: 'Close the drawer?',
      message: `Counted cash ${money(Math.round(Number(counted) * 100))}. The Z report will show expected cash and any variance for this shift.`,
      confirmLabel: 'Close & show Z report',
    });
    if (!ok) return;
    setBusy(true); setMsg('');
    try {
      const d = await req(`/api/pos/drawer/${session.id}/close`, { method: 'POST', body: JSON.stringify({ countedCash: Number(counted) }) });
      setCounted('');
      setZReport(d.zReport || null);
      setMsg(`Drawer closed · expected ${money(d.session.expectedCash)} · counted ${money(d.session.countedCash)} · variance ${money(d.session.variance)}.`);
      await load(); onChanged?.();
    } catch (e) { setMsg(e.message || 'Could not close the drawer.'); }
    finally { setBusy(false); }
  }
  async function showZ(id) {
    try { const d = await req(`/api/pos/drawer/${id}/z-report`, { fresh: true }); setZReport(d.zReport); }
    catch (e) { setMsg(e.message || 'Could not load the Z report.'); }
  }
  return <section className="panel ops-panel drawer-panel" aria-label="Cash drawer">
    <div className="panel-heading"><div>
      <div className="section-overline">CASH DRAWER</div>
      <h2>Drawer &amp; Z report</h2>
      <p>Open the shift with a float, collect sales, then close with a cash count — variance and the Z report are calculated for you.</p>
    </div></div>
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    {session === undefined
      ? <div className="list-skeleton" aria-label="Loading drawer"><i /><i /></div>
      : session
        ? <div className="ops-form">
            <span>Drawer open · float {money(session.opening_cash)} · since {String(session.opened_at || '').slice(0, 16).replace('T', ' ')}</span>
            <input type="number" min="0" step="0.01" placeholder="Counted cash" aria-label="Counted cash"
              value={counted} onChange={e => setCounted(e.target.value)} />
            <button type="button" className="primary-action" disabled={busy} onClick={closeDrawer}>Close &amp; reconcile</button>
            <button type="button" className="row-action" disabled={busy} onClick={() => showZ(session.id)}>Z report so far</button>
          </div>
        : <div className="ops-form">
            <input type="number" min="0" step="0.01" placeholder="Opening float" aria-label="Opening float"
              value={floatAmt} onChange={e => setFloatAmt(e.target.value)} />
            <button type="button" className="primary-action" disabled={busy} onClick={openDrawer}>Open drawer</button>
          </div>}
    {zReport && <div className="z-report print-area">
      <div className="z-report-head">
        <b>Z report — {zReport.status === 'open' ? 'shift so far' : 'closed shift'}</b>
        <button type="button" className="row-action" onClick={() => window.print()}><Printer size={13} /> Print</button>
      </div>
      <small>
        Opened {String(zReport.openedAt || '').slice(0, 16).replace('T', ' ')}{zReport.openedBy ? ` by ${zReport.openedBy}` : ''}
        {zReport.closedAt ? ` · closed ${String(zReport.closedAt).slice(0, 16).replace('T', ' ')}${zReport.closedBy ? ` by ${zReport.closedBy}` : ''}` : ''}
      </small>
      <div className="z-report-rows">
        <span><small>Opening float</small><b>{money(zReport.openingCash)}</b></span>
        {zReport.tenders.map(t => <span key={t.method}>
          <small>{t.method} · {t.payments} payment(s){t.refunds ? ` · ${t.refunds} refund(s)` : ''}</small>
          <b>{money(t.net)}{t.refunded ? ` (collected ${money(t.collected)} − refunds ${money(t.refunded)})` : ''}</b>
        </span>)}
        <span><small>Sales paid in shift</small><b>{zReport.salesCount}</b></span>
        <span><small>Net collected (all tenders)</small><b>{money(zReport.netCollected)}</b></span>
        <span><small>Expected cash (float + cash in − cash refunds)</small><b>{money(zReport.expectedCash)}</b></span>
        {zReport.countedCash != null && <span><small>Counted cash</small><b>{money(zReport.countedCash)}</b></span>}
        {zReport.variance != null && <span className={zReport.variance === 0 ? '' : 'z-variance'}>
          <small>Variance</small><b>{zReport.variance === 0 ? 'Balanced ✓' : money(zReport.variance)}</b></span>}
      </div>
    </div>}
    {sessions.length > 0 && <div className="drawer-history">
      <h3>Recent shifts</h3>
      {sessions.slice(0, 5).map(s => <div className="record-row" key={s.id}>
        <span className="record-main">
          <b>{String(s.opened_at || '').slice(0, 16).replace('T', ' ')} · {s.status}</b>
          <small>{s.opened_by_name || ''} · float {money(s.opening_cash)}
            {s.status === 'closed' ? ` · expected ${money(s.expected_cash || 0)} · counted ${money(s.counted_cash || 0)} · variance ${money(s.variance || 0)}` : ''}</small>
        </span>
        <button type="button" className="row-action" onClick={() => showZ(s.id)}>Z report</button>
      </div>)}
    </div>}
  </section>;
}
