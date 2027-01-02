import { useCallback, useEffect, useState } from 'react';
import { confirmDialog } from './ConfirmDialog.jsx';

// Phase Q1: recurring invoice schedules inside the Invoices area.
// Schedules generate normal invoices (VAT/ZATCA, stock, countdown) on the
// daily cron and lazily when invoices/schedules are opened; auto-send only
// queues email/WhatsApp through the existing delivery queue.

const today = () => new Date().toISOString().slice(0, 10);
const freqLabel = s => `Every ${s.interval > 1 ? `${s.interval} ` : ''}${{ weekly: s.interval > 1 ? 'weeks' : 'week', monthly: s.interval > 1 ? 'months' : 'month', quarterly: s.interval > 1 ? 'quarters' : 'quarter', yearly: s.interval > 1 ? 'years' : 'year' }[s.frequency] || s.frequency}`;
const blank = () => ({
  title: '', contactId: '', frequency: 'monthly', interval: '1', startDate: today(),
  endDate: '', maxOccurrences: '', dueDays: '14', discount: '0',
  customerPhone: '', customerEmail: '', autoSend: false,
  channels: { email: true, whatsapp: true },
  productId: '', description: '', quantity: '1', unitPrice: '',
});

export default function RecurringInvoices({ req, contacts, products, money, date, canEdit, sourceInvoice, clearSource, onChanged }) {
  const [schedules, setSchedules] = useState([]), [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState(''), [busy, setBusy] = useState(false);
  const [form, setForm] = useState(blank), [editing, setEditing] = useState(null);
  const [history, setHistory] = useState(null);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const load = useCallback(async () => {
    try { const d = await req('/api/recurring-invoices', { fresh: true }); setSchedules(d.schedules || []); }
    catch (e) { setMsg(e.message || 'Could not load recurring schedules.'); }
    finally { setLoading(false); }
  }, [req]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (sourceInvoice) {
      setEditing(null);
      setForm(f => ({ ...blank(), title: `Recurring ${sourceInvoice.number}`, frequency: f.frequency || 'monthly' }));
    }
  }, [sourceInvoice?.id]);

  async function act(label, fn) {
    setBusy(true);
    try { const r = await fn(); setMsg(typeof r === 'string' ? r : `${label}: done`); await load(); onChanged?.(); }
    catch (e) { setMsg(`${label}: ${e?.message || 'failed'}`); }
    finally { setBusy(false); }
  }
  const channels = () => Object.entries(form.channels).filter(([, v]) => v).map(([k]) => k);
  const common = () => ({
    frequency: form.frequency, interval: Number(form.interval || 1),
    startDate: form.startDate || today(),
    endDate: form.endDate || null,
    maxOccurrences: form.maxOccurrences ? Number(form.maxOccurrences) : null,
    dueDays: Number(form.dueDays || 14),
    customerPhone: form.customerPhone || '', customerEmail: form.customerEmail || '',
    autoSend: !!form.autoSend, autoSendChannels: channels(),
  });

  function submit() {
    if (sourceInvoice) {
      return act('Make recurring', async () => {
        const r = await req(`/api/invoices/${sourceInvoice.id}/make-recurring`, {
          method: 'POST', body: JSON.stringify({ title: form.title || undefined, ...common() }),
        });
        clearSource?.(); setForm(blank());
        return `Schedule ${r.schedule.number} created from ${sourceInvoice.number} — next invoice ${date(r.schedule.nextRunDate)}.`;
      });
    }
    if (!form.title.trim() || !form.description.trim() || form.unitPrice === '') {
      setMsg('New schedule: add a title, item description and unit price first.'); return;
    }
    const body = {
      title: form.title.trim(), contactId: form.contactId || null, ...common(),
      discount: Number(form.discount || 0),
      lines: [{
        description: form.description.trim(), quantity: Number(form.quantity || 1),
        unitPrice: Number(form.unitPrice || 0), productId: form.productId || null,
        // Editing must not drop an explicit line VAT rate (e.g. a
        // zero-rated line frozen by make-recurring); without a rate the
        // line follows company VAT at generation time.
        ...(editing?.lines?.[0]?.taxRateBps !== undefined && editing?.lines?.[0]?.taxRateBps !== null
          ? { taxRateBps: Number(editing.lines[0].taxRateBps) } : {}),
      }],
    };
    if (editing) {
      // Multi-line schedules keep their lines untouched from this form.
      if ((editing.lines || []).length > 1) delete body.lines;
      return act('Save schedule', async () => {
        await req(`/api/recurring-invoices/${editing.id}`, { method: 'PATCH', body: JSON.stringify(body) });
        setEditing(null); setForm(blank());
        return `Schedule ${editing.number} updated.`;
      });
    }
    return act('New schedule', async () => {
      const r = await req('/api/recurring-invoices', { method: 'POST', body: JSON.stringify(body) });
      setForm(blank());
      const made = r.sweep?.generated?.length;
      return `Schedule ${r.schedule.number} created — next invoice ${date(r.schedule.nextRunDate)}${made ? ` (${made} generated now)` : ''}.`;
    });
  }

  function edit(s) {
    setEditing(s); clearSource?.();
    const line = (s.lines || [])[0] || {};
    setForm({
      title: s.title, contactId: s.contactId || '', frequency: s.frequency,
      interval: String(s.interval), startDate: s.startDate, endDate: s.endDate || '',
      maxOccurrences: s.maxOccurrences ? String(s.maxOccurrences) : '',
      dueDays: String(s.dueDays), discount: String((s.discountCents || 0) / 100),
      customerPhone: s.customerPhone || '', customerEmail: s.customerEmail || '',
      autoSend: !!s.autoSend,
      channels: { email: s.autoSendChannels.includes('email'), whatsapp: s.autoSendChannels.includes('whatsapp') },
      productId: line.productId || '', description: line.description || '',
      quantity: String(line.quantity ?? 1), unitPrice: String(line.unitPrice ?? ''),
    });
  }

  async function showHistory(s) {
    if (history?.id === s.id) { setHistory(null); return; }
    try { const d = await req(`/api/recurring-invoices/${s.id}`, { fresh: true }); setHistory({ id: s.id, runs: d.runs || [] }); }
    catch (e) { setMsg(e.message || 'Could not load history.'); }
  }

  const lineTotal = Math.round(Number(form.quantity || 0) * Number(form.unitPrice || 0) * 100);
  return <div className="ops-grid recurring-panel">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    {canEdit && <section className="panel ops-panel">
      <div className="panel-heading"><div>
        <h2>{sourceInvoice ? `Make ${sourceInvoice.number} recurring` : editing ? `Edit ${editing.number}` : 'New recurring schedule'}</h2>
        <p>{sourceInvoice
          ? 'Copies the customer, line items, discount and WhatsApp number from this invoice.'
          : 'Invoices generate automatically (daily job + when Invoices opens). VAT/ZATCA, stock and the reminder countdown apply like a normal invoice. Payment due after (days) sets each invoice payment due date; the reminder countdown is set in Settings.'}</p>
      </div></div>
      <div className="ops-form">
        <input placeholder="Title (e.g. Monthly rent)" value={form.title} onChange={e => set('title', e.target.value)} />
        {!sourceInvoice && <>
          <select value={form.contactId} onChange={e => {
            const c = (contacts || []).find(x => x.id === e.target.value);
            setForm(f => ({ ...f, contactId: e.target.value, customerPhone: c?.phone || f.customerPhone, customerEmail: c?.email || f.customerEmail }));
          }}>
            <option value="">Walk-in / no customer linked</option>
            {(contacts || []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select value={form.productId} onChange={e => {
            const p = (products || []).find(x => x.id === e.target.value);
            setForm(f => ({ ...f, productId: e.target.value, description: p?.name || f.description, unitPrice: p ? String(Number(p.sale_price) / 100) : f.unitPrice }));
          }}>
            <option value="">No product — service (no stock change)</option>
            {(products || []).map(p => <option key={p.id} value={p.id}>{p.name} · {Number(p.on_hand || 0)} {p.unit} on hand</option>)}
          </select>
          <input placeholder="Item or service" value={form.description} onChange={e => set('description', e.target.value)} />
          <input type="number" min="0.001" step="any" placeholder="Quantity" value={form.quantity} onChange={e => set('quantity', e.target.value)} />
          <input type="number" min="0" step="0.01" placeholder="Unit price" value={form.unitPrice} onChange={e => set('unitPrice', e.target.value)} />
          <input type="number" min="0" step="0.01" placeholder="Discount" value={form.discount} onChange={e => set('discount', e.target.value)} />
          {editing && (editing.lines || []).length > 1 && <p className="modal-note">This schedule has {editing.lines.length} lines — they stay unchanged when saving from here.</p>}
        </>}
        <select value={form.frequency} onChange={e => set('frequency', e.target.value)}>
          <option value="weekly">Weekly</option><option value="monthly">Monthly</option>
          <option value="quarterly">Quarterly</option><option value="yearly">Yearly</option>
        </select>
        <label>Every <input type="number" min="1" max="52" value={form.interval} onChange={e => set('interval', e.target.value)} /></label>
        <label>First invoice <input type="date" value={form.startDate} onChange={e => set('startDate', e.target.value)} /></label>
        <label>End date (optional) <input type="date" value={form.endDate} onChange={e => set('endDate', e.target.value)} /></label>
        <input type="number" min="1" placeholder="Stop after N invoices (optional)" value={form.maxOccurrences} onChange={e => set('maxOccurrences', e.target.value)} />
        <label>Payment due after (days) <input type="number" min="0" max="365" value={form.dueDays} onChange={e => set('dueDays', e.target.value)} /></label>
        <input placeholder="Customer WhatsApp (snapshot)" value={form.customerPhone} onChange={e => set('customerPhone', e.target.value)} inputMode="tel" />
        <input placeholder="Customer email (snapshot)" value={form.customerEmail} onChange={e => set('customerEmail', e.target.value)} inputMode="email" />
        <label className="recurring-check"><input type="checkbox" checked={form.autoSend} onChange={e => set('autoSend', e.target.checked)} /> Auto-send each invoice</label>
        {form.autoSend && <>
          <label className="recurring-check"><input type="checkbox" checked={form.channels.email} onChange={e => set('channels', { ...form.channels, email: e.target.checked })} /> Email</label>
          <label className="recurring-check"><input type="checkbox" checked={form.channels.whatsapp} onChange={e => set('channels', { ...form.channels, whatsapp: e.target.checked })} /> WhatsApp</label>
          <p className="modal-note">Queued through your company email/WhatsApp connection when the invoice generates. Needs a customer email/number above.</p>
        </>}
        {!sourceInvoice && lineTotal > 0 && <span className="countdown-chip neutral">Per invoice {money(lineTotal)} + VAT</span>}
        <button className="primary-action" disabled={busy} onClick={submit}>
          {sourceInvoice ? 'Create schedule' : editing ? 'Save changes' : 'Create schedule'}
        </button>
        {(editing || sourceInvoice) && <button className="row-action" disabled={busy}
          onClick={() => { setEditing(null); clearSource?.(); setForm(blank()); }}>Cancel</button>}
        <button className="row-action" disabled={busy} onClick={() => act('Run now', async () => {
          const r = await req('/api/recurring-invoices/run', { method: 'POST', body: '{}' });
          return r.generated?.length
            ? `Generated ${r.generated.map(g => g.invoiceNumber).join(', ')}.`
            : 'Nothing due right now.';
        })}>Run due now</button>
      </div>
    </section>}
    <section className="panel ops-panel">
      <div className="panel-heading"><div>
        <h2>Recurring schedules</h2>
        <p>Pause, resume, edit or delete. Generated invoices stay in the invoice list, linked to their schedule.</p>
      </div></div>
      {loading ? <div className="list-skeleton" aria-label="Loading schedules"><i /><i /></div>
        : schedules.length ? schedules.map(s => <div key={s.id}>
          <div className="record-row">
            <span className="record-main">
              <b>{s.number} · {s.title}</b>
              <small>{s.contactName || 'Walk-in customer'} · {freqLabel(s)} · {s.status}
                {s.status !== 'completed' && <> · next {date(s.nextRunDate)}</>}
                {' '}· generated {s.generatedCount ?? s.occurrencesGenerated}
                {s.maxOccurrences ? ` of ${s.maxOccurrences}` : ''}
                {s.endDate ? ` · ends ${date(s.endDate)}` : ''}
                {s.lastInvoiceNumber ? ` · last ${s.lastInvoiceNumber}` : ''}
                {s.autoSend ? ` · auto-send ${s.autoSendChannels.join('+') || 'on'}` : ''}
                {s.sourceInvoiceNumber ? ` · from ${s.sourceInvoiceNumber}` : ''}
              </small>
              {s.lastError && <span className="countdown-chip red">Last run failed: {s.lastError}</span>}
            </span>
            <span className={`status-pill ${s.status === 'active' ? 'won' : s.status === 'paused' ? 'negotiation' : 'draft'}`}>{s.status}</span>
            <button className="row-action" onClick={() => showHistory(s)}>History</button>
            {canEdit && s.status !== 'completed' && <button className="row-action" disabled={busy} onClick={() => edit(s)}>Edit</button>}
            {canEdit && s.status === 'active' && <button className="row-action" disabled={busy}
              onClick={() => act('Pause', () => req(`/api/recurring-invoices/${s.id}/pause`, { method: 'POST', body: '{}' }))}>Pause</button>}
            {canEdit && s.status === 'paused' && <>
              <button className="row-action" disabled={busy}
                onClick={() => act('Resume', () => req(`/api/recurring-invoices/${s.id}/resume`, { method: 'POST', body: '{}' }))}>Resume</button>
              <button className="row-action" disabled={busy}
                onClick={() => act('Resume', () => req(`/api/recurring-invoices/${s.id}/resume`, { method: 'POST', body: JSON.stringify({ skipMissed: true }) }))}>Resume, skip missed</button>
            </>}
            {canEdit && <button className="row-action danger" disabled={busy} onClick={async () => {
              if (await confirmDialog({ title: `Delete schedule ${s.number}?`, message: 'Generated invoices will stay.', confirmLabel: 'Delete', danger: true })) {
                act('Delete', () => req(`/api/recurring-invoices/${s.id}`, { method: 'DELETE' }));
              }
            }}>Delete</button>}
          </div>
          {history?.id === s.id && <div className="recurring-history">
            {history.runs.length ? history.runs.map(r => <div className="record-row" key={r.id}>
              <span className="record-main"><b>{r.invoice_number || '—'} · period {date(r.period_date)}</b>
                <small>{r.invoice_status || r.status}</small></span>
              {r.total !== null && r.total !== undefined && <b className="record-value">{money(r.total)}</b>}
            </div>) : <p className="bell-empty">No invoices generated yet.</p>}
          </div>}
        </div>) : <p className="bell-empty">No recurring schedules yet. Create one above, or use “Make recurring” on an invoice.</p>}
    </section>
  </div>;
}
