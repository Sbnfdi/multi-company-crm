import { useCallback, useEffect, useState } from 'react';
import { confirmDialog, promptDialog } from './ConfirmDialog.jsx';

// Phase Q3: installment plans (qiston). The panel lives on the invoice
// detail (and POS unpaid list); the report is an Invoices tab. Paying a
// qist records a normal invoice payment allocated to the earliest due
// installment; overdue qists alert the inbox + WhatsApp automatically.

const sanitizeMoneyInput = v => { let x = String(v ?? '').replace(/[^0-9.]/g, ''); const i = x.indexOf('.'); if (i >= 0) x = x.slice(0, i + 1) + x.slice(i + 1).replaceAll('.', '').slice(0, 2); return x; };
const round2 = v => Math.round(Number(v || 0) * 100) / 100;
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const plusDays = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const statusChip = s => ({ paid: 'green', overdue: 'red', partial: 'amber', pending: 'neutral', cancelled: 'neutral' }[s] || 'neutral');
const statusLabel = s => ({ paid: 'Paid', overdue: 'Overdue', partial: 'Partially paid', pending: 'Pending', cancelled: 'Cancelled' }[s] || s);

function splitPreview(financedCents, count) {
  const n = Math.max(1, Math.floor(Number(count) || 1));
  const base = Math.floor(financedCents / n);
  return { each: base, last: financedCents - base * (n - 1) };
}

export function ScheduleTable({ plan, money, date }) {
  return (
    <div className="installment-table" role="table" aria-label={`Installment schedule ${plan.number}`}>
      <div className="installment-head" role="row">
        <span>#</span><span>Due date</span><span>Amount</span><span>Paid</span><span>Remaining</span><span>Status</span>
      </div>
      {plan.installments.map(inst => (
        <div className={`installment-row ${inst.overdue ? 'is-overdue' : ''}`} role="row" key={inst.id}>
          <span>{inst.seq}</span>
          <span>{date(inst.dueDate)}{inst.overdue ? <small> · {inst.daysOverdue}d overdue</small> : null}</span>
          <span data-label="Amount">{money(inst.amount, plan.currency)}</span>
          <span data-label="Paid">{money(inst.paidAmount, plan.currency)}</span>
          <span data-label="Remaining"><b>{money(inst.remaining, plan.currency)}</b></span>
          <span>
            <span className={`countdown-chip ${statusChip(inst.status)}`}>{statusLabel(inst.status)}</span>
            {inst.reminderAt && inst.remaining > 0 && (
              <small className="installment-reminder"> reminder {String(inst.reminderWhatsappStatus || 'sent').replaceAll('_', ' ')}</small>
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

export function InstallmentPlanPanel({ req, money, date, invoice, canEdit, canManage, onChanged }) {
  const [data, setData] = useState(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [showReschedule, setShowReschedule] = useState(false);
  const [statement, setStatement] = useState(null);
  const [form, setForm] = useState({
    installments: '4', frequency: 'monthly', firstDueDate: plusDays(30),
    downPayment: '', downPaymentMethod: 'cash', customerPhone: '', note: '',
  });
  const [payForm, setPayForm] = useState({ amount: '', method: 'cash', paymentDate: today(), reference: '' });
  const [resched, setResched] = useState({ installments: '', frequency: 'monthly', firstDueDate: '' });
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const load = useCallback(async () => {
    try {
      const d = await req(`/api/invoices/${invoice.id}/installment-plan`, { fresh: true });
      setData(d);
      if (!form.customerPhone && d.invoice?.customerPhone) set('customerPhone', d.invoice.customerPhone);
      const next = d.plan?.nextDue;
      if (next) setPayForm(f => ({ ...f, amount: (next.remaining / 100).toFixed(2) }));
    } catch (e) { setMsg(e.message || 'Could not load the installment plan.'); }
  }, [req, invoice.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!statement) return undefined;
    document.body.classList.add('statement-open');
    return () => document.body.classList.remove('statement-open');
  }, [statement]);

  async function act(label, fn) {
    setBusy(true); setMsg('');
    try {
      const r = await fn();
      setMsg(typeof r === 'string' ? r : `${label}: done`);
      await load(); onChanged?.();
    } catch (e) { setMsg(e.message || `${label} failed.`); }
    finally { setBusy(false); }
  }

  if (!data) return <section className="payment-summary installment-panel"><p className="ops-msg" role="status" aria-live="polite">Loading installments…</p></section>;
  const plan = data.plan;
  const pending = data.invoice?.pending ?? 0;
  const downCents = Math.round(Number(form.downPayment || 0) * 100);
  const financed = Math.max(0, pending - downCents);
  const preview = splitPreview(financed, Number(form.installments || 1));

  return (
    <section className="payment-summary installment-panel" aria-label="Installment plan">
      <div className="payment-summary-head">
        <div>
          <div className="section-overline">INSTALLMENTS · QISTON</div>
          <h3>{plan ? `Plan ${plan.number} · ${plan.status}` : 'No installment plan yet'}</h3>
          {plan && (
            <p>{plan.installmentCount} {plan.frequency} qist{plan.installmentCount === 1 ? '' : 's'}
              {plan.downPayment > 0 ? ` · down payment ${money(plan.downPayment, plan.currency)}` : ''}
              {' · '}{plan.paidCount}/{plan.installments.filter(i => i.status !== 'cancelled').length} paid
              {plan.overdueCount > 0 ? ` · ⚠ ${plan.overdueCount} overdue (${money(plan.overdueAmount, plan.currency)})` : ''}
              {plan.nextDue ? ` · next ${money(plan.nextDue.remaining, plan.currency)} due ${date(plan.nextDue.dueDate)}` : ''}
            </p>
          )}
        </div>
        {plan && <span className={`countdown-chip ${plan.status === 'active' ? (plan.overdueCount ? 'red' : 'amber') : plan.status === 'completed' ? 'green' : 'neutral'}`}>
          {plan.status === 'active' ? `${money(plan.scheduleRemaining, plan.currency)} remaining` : plan.status}
        </span>}
      </div>
      {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}

      {!plan && pending > 0 && canEdit && !showCreate && (
        <button type="button" className="primary-action" onClick={() => setShowCreate(true)}>
          Create installment plan (qiston)
        </button>
      )}
      {!plan && pending <= 0 && <p className="payment-history-empty">This invoice is paid in full — no balance to split.</p>}
      {plan && plan.status !== 'active' && pending > 0 && canEdit && !showCreate && (
        <button type="button" className="primary-action" onClick={() => setShowCreate(true)}>
          Create a new installment plan
        </button>
      )}

      {showCreate && (
        <form className="payment-record-form" onSubmit={e => {
          e.preventDefault();
          act('Installment plan', async () => {
            const r = await req(`/api/invoices/${invoice.id}/installment-plan`, {
              method: 'POST',
              body: JSON.stringify({
                installments: Number(form.installments), frequency: form.frequency,
                firstDueDate: form.firstDueDate, downPayment: round2(form.downPayment || 0),
                downPaymentMethod: form.downPaymentMethod,
                customerPhone: form.customerPhone || undefined, note: form.note || undefined,
              }),
            });
            setShowCreate(false);
            return `Plan ${r.plan.number} created — ${r.plan.installmentCount} qists, first due ${date(r.plan.firstDueDate)}.`;
          });
        }}>
          <h4>Split pending {money(pending, data.invoice?.currency)} into qists</h4>
          <div className="payment-record-grid">
            <label>Number of installments
              <input required type="number" min="2" max="60" step="1" value={form.installments}
                onChange={e => set('installments', e.target.value)} />
            </label>
            <label>Frequency
              <select value={form.frequency} onChange={e => set('frequency', e.target.value)}>
                <option value="monthly">Monthly</option>
                <option value="weekly">Weekly</option>
              </select>
            </label>
            <label>First qist due date
              <input required type="date" value={form.firstDueDate} onChange={e => set('firstDueDate', e.target.value)} />
            </label>
            <label>Down payment already paid (optional)
              <input type="number" min="0" step="0.01" value={form.downPayment}
                onChange={e => set('downPayment', sanitizeMoneyInput(e.target.value))} placeholder="0.00" />
            </label>
            <label>Down payment method
              <select value={form.downPaymentMethod} onChange={e => set('downPaymentMethod', e.target.value)}>
                <option value="cash">Cash</option><option value="card">Card</option>
                <option value="bank">Bank transfer</option><option value="other">Other</option>
              </select>
            </label>
            <label>Customer WhatsApp (for overdue qist reminders)
              <input value={form.customerPhone} onChange={e => set('customerPhone', e.target.value)}
                placeholder="+966 5x xxx xxxx" inputMode="tel" />
            </label>
          </div>
          <p className="modal-note">
            {Number(form.installments) || 0} qists of {money(preview.each, data.invoice?.currency)}
            {preview.last !== preview.each ? ` (last qist ${money(preview.last, data.invoice?.currency)} — rounding adjusts there)` : ''}
            {downCents > 0 ? ` after ${money(downCents, data.invoice?.currency)} down payment` : ''}.
            Overdue qists alert the inbox and WhatsApp the customer automatically.
          </p>
          <div className="installment-actions">
            <button type="button" className="quiet-action" onClick={() => setShowCreate(false)}>Cancel</button>
            <button className="primary-action" disabled={busy}>{busy ? 'Creating…' : 'Create plan'}</button>
          </div>
        </form>
      )}

      {plan && <ScheduleTable plan={plan} money={money} date={date} />}

      {plan && plan.status === 'active' && canEdit && (
        <form className="payment-record-form" onSubmit={e => {
          e.preventDefault();
          act('Installment payment', async () => {
            const r = await req(`/api/installment-plans/${plan.id}/pay`, {
              method: 'POST',
              body: JSON.stringify({
                amount: round2(payForm.amount), method: payForm.method,
                paymentDate: payForm.paymentDate || undefined,
                reference: payForm.reference || undefined,
                idempotencyKey: 'qist-' + (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2)),
              }),
            });
            onChanged?.({ invoiceId: invoice.id, amountCents: Math.round(round2(payForm.amount) * 100), pending: r.pending, status: r.pending > 0 ? 'partial' : 'paid' });
            return `Payment recorded — allocated to qist ${r.allocations.map(a => `#${a.seq}`).join(', ') || 'plan'}; invoice pending ${money(r.pending, plan.currency)}.`;
          });
        }}>
          <h4>Pay installment</h4>
          <div className="payment-record-grid">
            <label>Amount received
              <input required type="number" min="0.01" step="0.01" max={(plan.scheduleRemaining / 100).toFixed(2)}
                value={payForm.amount} onChange={e => setPayForm({ ...payForm, amount: sanitizeMoneyInput(e.target.value) })} onBlur={e => setPayForm(f => ({ ...f, amount: e.target.value === '' ? '' : round2(e.target.value).toFixed(2) }))} />
            </label>
            <label>Method
              <select value={payForm.method} onChange={e => setPayForm({ ...payForm, method: e.target.value })}>
                <option value="cash">Cash</option><option value="card">Card</option>
                <option value="bank">Bank transfer</option><option value="other">Other</option>
              </select>
            </label>
            <label>Date received
              <input type="date" value={payForm.paymentDate} onChange={e => setPayForm({ ...payForm, paymentDate: e.target.value })} />
            </label>
            <label>Reference
              <input value={payForm.reference} onChange={e => setPayForm({ ...payForm, reference: e.target.value })} placeholder="Optional" />
            </label>
          </div>
          <div className="installment-actions">
            {plan.nextDue && <button type="button" className="quiet-action"
              onClick={() => setPayForm(f => ({ ...f, amount: (plan.nextDue.remaining / 100).toFixed(2) }))}>
              Next qist {money(plan.nextDue.remaining, plan.currency)}
            </button>}
            <button type="button" className="quiet-action"
              onClick={() => setPayForm(f => ({ ...f, amount: (plan.scheduleRemaining / 100).toFixed(2) }))}>
              Pay all remaining
            </button>
            <button className="primary-action" disabled={busy}>{busy ? 'Recording…' : 'Record qist payment'}</button>
          </div>
          <p className="modal-note">Partial payments are fine — money fills the earliest due qist first.</p>
        </form>
      )}

      {plan && (
        <div className="installment-actions">
          <button type="button" className="quiet-action" disabled={busy} onClick={() => act('Statement', async () => {
            const d = await req(`/api/installment-plans/${plan.id}/statement`, { fresh: true });
            setStatement(d.statement);
            return 'Customer statement ready below — use Print statement.';
          })}>Customer statement</button>
          {plan.status === 'active' && canEdit && (
            <button type="button" className="quiet-action" onClick={() => {
              setResched({
                installments: String(plan.installments.filter(i => i.remaining > 0).length),
                frequency: plan.frequency, firstDueDate: plan.nextDue?.dueDate || today(),
              });
              setShowReschedule(v => !v);
            }}>Reschedule remaining</button>
          )}
          {plan.status === 'active' && canManage && (
            <button type="button" className="quiet-action" disabled={busy} onClick={async () => {
              if (!(await confirmDialog({ title: `Cancel installment plan ${plan.number}?`, message: 'Paid qists and payments stay; the invoice balance remains pending.', confirmLabel: 'Cancel plan', danger: true }))) return;
              const reason = (await promptDialog({ title: 'Reason (optional)', message: 'Why is this plan being cancelled?', confirmLabel: 'Cancel plan' })) || '';
              act('Cancel plan', async () => {
                await req(`/api/installment-plans/${plan.id}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) });
                return `Plan ${plan.number} cancelled.`;
              });
            }}>Cancel plan</button>
          )}
        </div>
      )}

      {plan && showReschedule && plan.status === 'active' && (
        <form className="payment-record-form" onSubmit={e => {
          e.preventDefault();
          act('Reschedule', async () => {
            const r = await req(`/api/installment-plans/${plan.id}/reschedule`, {
              method: 'PATCH',
              body: JSON.stringify({
                installments: Number(resched.installments), frequency: resched.frequency,
                firstDueDate: resched.firstDueDate,
              }),
            });
            setShowReschedule(false);
            return `Remaining qists rescheduled — next due ${date(r.plan.nextDue?.dueDate)}.`;
          });
        }}>
          <h4>Reschedule remaining {money(plan.scheduleRemaining, plan.currency)}</h4>
          <div className="payment-record-grid">
            <label>Remaining installments
              <input required type="number" min="1" max="60" step="1" value={resched.installments}
                onChange={e => setResched({ ...resched, installments: e.target.value })} />
            </label>
            <label>Frequency
              <select value={resched.frequency} onChange={e => setResched({ ...resched, frequency: e.target.value })}>
                <option value="monthly">Monthly</option>
                <option value="weekly">Weekly</option>
              </select>
            </label>
            <label>Next qist due date
              <input required type="date" value={resched.firstDueDate}
                onChange={e => setResched({ ...resched, firstDueDate: e.target.value })} />
            </label>
          </div>
          <div className="installment-actions">
            <button type="button" className="quiet-action" onClick={() => setShowReschedule(false)}>Cancel</button>
            <button className="primary-action" disabled={busy}>{busy ? 'Saving…' : 'Save reschedule'}</button>
          </div>
        </form>
      )}

      {statement && (
        <div className="statement-wrap">
          <div className="installment-actions">
            <button type="button" className="primary-action" onClick={() => window.print()}>Print statement</button>
            <button type="button" className="quiet-action" onClick={() => setStatement(null)}>Close statement</button>
          </div>
          <div className="print-area statement-print">
            <div className="statement-sheet">
              <h3>{statement.company.name || 'Customer statement'}</h3>
              {statement.company.address && <p>{statement.company.address}</p>}
              <p>{[statement.company.phone, statement.company.email].filter(Boolean).join(' · ')}</p>
              <h4>Installment statement · {statement.plan.number}</h4>
              <p>Customer: <b>{statement.customer.name}</b>
                {statement.customer.phone ? ` · WhatsApp +${String(statement.customer.phone).replace(/[^0-9]/g, '')}` : ''}
                {' · '}Invoice <b>{statement.invoice.number}</b>
                {' · '}Generated {date(statement.generatedAt.slice(0, 10))}</p>
              <div className="payment-summary-grid">
                <span><small>Invoice total</small><b>{money(statement.invoice.total, statement.invoice.currency)}</b></span>
                <span className="paid"><small>Paid so far</small><b>{money(statement.invoice.paid, statement.invoice.currency)}</b></span>
                {statement.plan.downPayment > 0 && <span><small>Down payment</small><b>{money(statement.plan.downPayment, statement.invoice.currency)}</b></span>}
                <span className="pending"><small>Pending balance</small><b>{money(statement.invoice.pending, statement.invoice.currency)}</b></span>
              </div>
              <h4>Installment schedule ({statement.plan.frequency})</h4>
              <ScheduleTable plan={statement.plan} money={money} date={date} />
              <h4>Payments received</h4>
              {statement.payments.length ? (
                <div className="payment-history">
                  {statement.payments.map(pay => (
                    <div className="payment-history-row" key={pay.id}>
                      <span>
                        <b>{pay.isDownPayment ? 'Down payment' : pay.allocations.length ? `Qist ${pay.allocations.map(a => `#${a.seq}`).join(', ')}` : 'Payment'} · {money(pay.amount, statement.invoice.currency)}</b>
                        <small>{date(pay.date)} · {pay.method}{pay.receivedBy ? ` · received by ${pay.receivedBy}` : ''}{pay.reference ? ` · ref ${pay.reference}` : ''}</small>
                      </span>
                    </div>
                  ))}
                </div>
              ) : <p>No payment received yet.</p>}
              <p className="statement-foot">Pending balance: <b>{money(statement.invoice.pending, statement.invoice.currency)}</b>
                {statement.plan.nextDue ? ` · Next qist ${money(statement.plan.nextDue.remaining, statement.invoice.currency)} due ${date(statement.plan.nextDue.dueDate)}` : ' · Plan complete. Thank you!'}</p>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export default function InstallmentsReport({ req, money, date, onView }) {
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState('all');
  const [msg, setMsg] = useState('');
  const load = useCallback(async f => {
    try {
      const d = await req(`/api/installment-plans${f && f !== 'all' ? `?filter=${f}` : ''}`, { fresh: true });
      setData(d);
    } catch (e) { setMsg(e.message || 'Could not load installment plans.'); }
  }, [req]);
  useEffect(() => { load(filter); }, [load, filter]);
  const summary = data?.summary;
  return (
    <div className="installment-report">
      {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
      <div className="stats-grid installment-stats">
        <section className="panel stat-card"><small>ACTIVE PLANS</small><b>{summary ? summary.activePlans : '…'}</b>
          <p>{summary ? `${money(summary.outstanding)} outstanding on qists` : ''}</p></section>
        <section className="panel stat-card"><small>DUE THIS WEEK</small><b>{summary ? summary.dueThisWeekCount : '…'}</b>
          <p>{summary ? money(summary.dueThisWeekAmount) : ''}</p></section>
        <section className="panel stat-card"><small>OVERDUE QISTS</small><b>{summary ? summary.overdueCount : '…'}</b>
          <p>{summary ? `${money(summary.overdueAmount)} overdue` : ''}</p></section>
      </div>
      <div className="pos-tabs">
        {[['all', 'All plans'], ['due-week', 'Due this week'], ['overdue', 'Overdue']].map(([v, label]) => (
          <button type="button" key={v} className={filter === v ? 'selected' : ''} onClick={() => setFilter(v)}>{label}</button>
        ))}
        <button type="button" onClick={() => load(filter)}>Refresh</button>
      </div>
      <section className="panel list-panel">
        <div className="panel-heading"><div>
          <div className="section-overline">QISTON</div>
          <h2>Installment plans</h2>
          <p>Open an invoice to pay a qist, reschedule, cancel or print the customer statement.</p>
        </div></div>
        {!data ? <div className="list-loading">Loading installment plans…</div>
          : !data.plans.length ? <p className="payment-history-empty">No installment plans{filter !== 'all' ? ' in this view' : ' yet — create one from an unpaid invoice'}.</p>
          : data.plans.map(plan => (
            <div className="record-row" key={plan.id}>
              <span className="record-main">
                <b>{plan.number} · {plan.invoiceNumber} · {plan.customerName}</b>
                <small>{plan.frequency} · {plan.paidCount}/{plan.installments.filter(i => i.status !== 'cancelled').length} qists paid
                  {plan.nextDue ? ` · next ${money(plan.nextDue.remaining, plan.currency)} due ${date(plan.nextDue.dueDate)}` : ''}
                  {plan.overdueCount ? ` · ⚠ ${plan.overdueCount} overdue (${money(plan.overdueAmount, plan.currency)})` : ''}
                </small>
              </span>
              <span className="invoice-balance">
                <b>{money(plan.scheduleRemaining, plan.currency)}</b>
                <small>remaining · invoice pending {money(plan.invoicePending, plan.currency)}</small>
              </span>
              <span className={`status-pill ${plan.status === 'completed' ? 'won' : plan.status === 'cancelled' ? 'inactive' : plan.overdueCount ? 'lost' : 'negotiation'}`}>
                {plan.status}
              </span>
              {onView && <button type="button" className="row-action"
                onClick={() => onView({ id: plan.invoiceId, number: plan.invoiceNumber })}>Open invoice</button>}
            </div>
          ))}
      </section>
    </div>
  );
}
