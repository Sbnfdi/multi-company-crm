import { useCallback, useEffect, useState } from 'react';

// Phase Q6 online payments UI: Settings -> Online payments (per-company
// Moyasar/Stripe keys, masked, test/live mode label, webhook URLs, attempts
// log), invoice payment-link panel, portal/storefront Pay now box, and the
// public payment-link + return pages. No keys = clear setup state, never a
// fake success.

const sanitizeMoneyInput = v => { let x = String(v ?? '').replace(/[^0-9.]/g, ''); const i = x.indexOf('.'); if (i >= 0) x = x.slice(0, i + 1) + x.slice(i + 1).replaceAll('.', '').slice(0, 2); return x; };
const round2 = v => Math.round(Number(v || 0) * 100) / 100;
const moneyFmt = (centsValue, code) => {
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: code || 'SAR' }).format((Number(centsValue) || 0) / 100); }
  catch { return `${code || ''} ${((Number(centsValue) || 0) / 100).toFixed(2)}`; }
};
const publicFetch = async (path, options = {}) => {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Something went wrong.');
  return d;
};
export const modeBadge = mode => mode === 'live' ? 'LIVE mode' : mode === 'test' ? 'TEST mode' : 'mode unknown';

const GATEWAY_UI = [
  { gateway: 'moyasar', label: 'Moyasar', hint: 'Saudi gateway (mada, Visa, Mastercard, Apple Pay). Keys from your Moyasar dashboard → Settings → API Keys; create a webhook there with the URL below and paste its secret token.',
    fields: [['publishableKey', 'Publishable key (pk_test_… / pk_live_…)'], ['secretKey', 'Secret key (sk_test_… / sk_live_…)'], ['webhookSecret', 'Webhook secret token']] },
  { gateway: 'stripe', label: 'Stripe', hint: 'Keys from Stripe Dashboard → Developers → API keys; add a webhook endpoint (Developers → Webhooks) with the URL below, events checkout.session.completed + checkout.session.expired, and paste its signing secret.',
    fields: [['publishableKey', 'Publishable key (pk_test_… / pk_live_…)'], ['secretKey', 'Secret key (sk_test_… / sk_live_…)'], ['webhookSecret', 'Webhook signing secret (whsec_…)']] },
];

export function PaymentGatewaySettings({ req, user }) {
  const canEdit = ['owner', 'admin'].includes(user?.role);
  const [data, setData] = useState(null), [attempts, setAttempts] = useState([]),
    [form, setForm] = useState({}), [msg, setMsg] = useState('');
  const load = useCallback(async () => {
    try {
      const [d, a] = await Promise.all([
        req('/api/payment-gateways'),
        req('/api/payment-gateways/attempts').catch(() => ({ attempts: [] })),
      ]);
      setData(d); setAttempts(a.attempts || []);
      setForm(Object.fromEntries(Object.entries(d.gateways).map(([g, s]) => [g, { enabled: s.enabled }])));
    } catch { setData(null); }
  }, [req]);
  useEffect(() => { if (canEdit) load(); }, [load, canEdit]);
  if (!canEdit || !data) return null;
  const set = (gateway, field, value) => setForm(f => ({ ...f, [gateway]: { ...f[gateway], [field]: value } }));
  async function act(label, fn) {
    try { const r = await fn(); setMsg(typeof r === 'string' ? r : `${label}: done`); await load(); }
    catch (e) { setMsg(`${label}: ${e?.message || 'failed'}`); }
  }
  return <section className="panel ops-panel">
    <div className="panel-heading"><div><h2>Online payments (Moyasar / Stripe)</h2>
      <p>Your company&rsquo;s own gateway keys — payments land in your Moyasar/Stripe account, never a shared one.
        Keys are encrypted, shown masked, and editable by owner/admin only. Customers then pay from the
        customer portal, a shareable invoice payment link, or the storefront checkout.
        {data.available ? '' : ' Until a gateway is ready, customers see a clear “online payment is not set up yet” state.'}</p></div></div>
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    {GATEWAY_UI.map(({ gateway, label, hint, fields }) => {
      const s = data.gateways[gateway];
      return <div key={gateway} style={{ marginTop: 16 }}>
        <h3>{label} — {s.ready ? `ready · ${modeBadge(s.mode)}` : s.configured && !s.enabled ? `keys saved, not enabled · ${modeBadge(s.mode)}`
          : `not set up${s.missing.length ? ` (missing: ${s.missing.join(', ')})` : ''}`}</h3>
        <p className="ops-empty">{hint}</p>
        {s.modeMismatch && <p className="ops-msg" role="status" aria-live="polite">Publishable and secret keys are from different modes (test vs live) — checkout is blocked until they match.</p>}
        {s.needsReentry && <p className="ops-msg" role="status" aria-live="polite">Saved keys could not be decrypted (encryption key changed?). Re-enter them below.</p>}
        <p className="ops-empty">Webhook URL for {label}: <code>{s.webhookUrl}</code>{' '}
          <button className="row-action" onClick={() => navigator.clipboard?.writeText(s.webhookUrl)}>Copy webhook URL</button></p>
        <div className="ops-form">
          {fields.map(([field, labelText]) => <label className="work-field" key={field}><span>{labelText}
            {s.keys[field].set ? ` — saved ${s.keys[field].hint} (leave blank to keep)` : ' — not saved'}</span>
            <input type="password" autoComplete="off" placeholder={s.keys[field].set ? s.keys[field].hint : labelText}
              value={form[gateway]?.[field] || ''} onChange={e => set(gateway, field, e.target.value)} /></label>)}
          <label className="work-field"><span>Enable {label} checkout</span>
            <input type="checkbox" checked={!!form[gateway]?.enabled}
              onChange={e => set(gateway, 'enabled', e.target.checked)} /></label>
        </div>
        <div className="ops-form">
          <button className="primary-action" onClick={() => act(`Save ${label}`, async () => {
            await req('/api/payment-gateways', { method: 'PUT', body: JSON.stringify({ [gateway]: form[gateway] }) });
            return `${label} settings saved.`;
          })}>Save {label} keys</button>
          {(s.keys.publishableKey.set || s.keys.secretKey.set) && <button className="row-action"
            onClick={() => act(`Clear ${label}`, async () => {
              await req(`/api/payment-gateways/${gateway}/credentials`, { method: 'DELETE' });
              return `${label} keys cleared and checkout disabled.`;
            })}>Clear {label} keys</button>}
        </div>
      </div>;
    })}
    <h3 style={{ marginTop: 16 }}>Payment attempts</h3>
    {attempts.slice(0, 20).map(a => <div className="record-row" key={a.id}>
      <span className="record-main"><b>{a.invoiceNumber} · {moneyFmt(a.amount, a.currency)} · {a.status}</b>
        <small>{a.gatewayLabel} ({modeBadge(a.mode)}) · via {a.source.replace('_', ' ')} · {String(a.createdAt).slice(0, 16)}
          {a.customerName ? ` · ${a.customerName}` : ''}{a.error ? ` · ${a.error}` : ''}</small></span>
    </div>)}
    {!attempts.length && <p className="ops-empty">No online payment attempts yet. They appear here when a customer starts checkout.</p>}
  </section>;
}

// Shared Pay now box (portal + payment-link page). Full or partial amount.
export function PayNowBox({ onlinePayments, pending, currency, onPay }) {
  const [amount, setAmount] = useState(''), [gateway, setGateway] = useState(''),
    [busy, setBusy] = useState(false), [error, setError] = useState('');
  if (!onlinePayments?.available)
    return <p className="ops-empty">Online payment is not set up yet — please contact the company to arrange payment.
      (The company adds its Moyasar or Stripe keys in Settings → Online payments.)</p>;
  if (pending <= 0) return null;
  async function pay() {
    setBusy(true); setError('');
    try {
      const checkout = await onPay({
        amount: amount === '' ? undefined : round2(amount),
        gateway: gateway || undefined,
      });
      if (checkout?.checkoutUrl) window.location.href = checkout.checkoutUrl;
      else setError('The gateway did not return a checkout link. No payment was taken — please try again.');
    } catch (e) { setError(e.message || 'Could not start checkout. No payment was taken.'); }
    finally { setBusy(false); }
  }
  const gateways = onlinePayments.gateways || [];
  return <div className="ops-form" style={{ alignItems: 'end' }}>
    <label className="work-field"><span>Pay now — amount ({currency}, blank = full {moneyFmt(pending, currency)})</span>
      <input type="number" min="0.01" step="0.01" max={(pending / 100).toFixed(2)} value={amount}
        placeholder={(pending / 100).toFixed(2)} onChange={e => setAmount(sanitizeMoneyInput(e.target.value))} /></label>
    {gateways.length > 1 && <label className="work-field"><span>Pay via</span>
      <select value={gateway} onChange={e => setGateway(e.target.value)}>
        {gateways.map(g => <option key={g.gateway} value={g.gateway}>{g.label} ({modeBadge(g.mode)})</option>)}
      </select></label>}
    <button className="primary-action" disabled={busy} onClick={pay}>
      {busy ? 'Opening secure checkout…' : `Pay now via ${gateways.find(g => g.gateway === (gateway || gateways[0]?.gateway))?.label || 'gateway'}`}
    </button>
    {gateways.some(g => g.mode === 'test') && <small>Test mode — use the gateway&rsquo;s test card; no real money moves.</small>}
    {error && <p className="ops-msg" role="status" aria-live="polite">{error}</p>}
  </div>;
}

// Invoice screen: create/share a payment link + WhatsApp send + link list.
export function InvoicePaymentLinkPanel({ doc, req, money }) {
  const [links, setLinks] = useState([]), [result, setResult] = useState(null),
    [amount, setAmount] = useState(''), [msg, setMsg] = useState(''), [busy, setBusy] = useState(false);
  const pending = doc.paymentSummary?.pending ?? Math.max(0, Number(doc.total || 0) - Number(doc.paid || 0) - Number(doc.credited || 0));
  const load = useCallback(async () => {
    try { const d = await req(`/api/invoices/${doc.id}/payment-links`); setLinks(d.links || []); } catch { setLinks([]); }
  }, [req, doc.id]);
  useEffect(() => { load(); }, [load]);
  if (pending <= 0 || doc.status === 'void') return null;
  async function create(sendWhatsapp) {
    setBusy(true); setMsg('');
    try {
      const d = await req(`/api/invoices/${doc.id}/payment-link`, { method: 'POST',
        body: JSON.stringify({ amount: amount === '' ? undefined : round2(amount), sendWhatsapp }) });
      setResult(d);
      setMsg(sendWhatsapp
        ? (d.whatsapp.queued ? 'Payment link created and queued for WhatsApp delivery.'
          : `Payment link created. WhatsApp not queued: ${d.whatsapp.reason || ''}`)
        : 'Payment link created — share it with the customer.');
      if (!d.onlinePayments?.available)
        setMsg(m => `${m} Note: online payment is not set up yet (Settings → Online payments) — the link page will say so until keys are added.`);
      await load();
    } catch (e) { setMsg(e.message || 'Could not create the payment link.'); }
    finally { setBusy(false); }
  }
  return <div style={{ marginTop: 16 }}>
    <h4>Online payment link</h4>
    <p className="ops-empty">Shareable link for this invoice (pending {money(pending, doc.currency)}).
      The customer can pay in full or part through your Moyasar/Stripe checkout.</p>
    <div className="ops-form">
      <label className="work-field"><span>Link amount (blank = full pending)</span>
        <input type="number" min="0.01" step="0.01" max={(pending / 100).toFixed(2)} value={amount}
          placeholder={(pending / 100).toFixed(2)} onChange={e => setAmount(sanitizeMoneyInput(e.target.value))} /></label>
      <button className="row-action" disabled={busy} onClick={() => create(false)}>Create payment link</button>
      <button className="primary-action" disabled={busy} onClick={() => create(true)}>Create + send on WhatsApp</button>
    </div>
    {result && <p className="ops-msg" role="status" aria-live="polite">Payment link: <code>{result.payUrl}</code>{' '}
      <button className="row-action" onClick={() => navigator.clipboard?.writeText(result.payUrl)}>Copy link</button>
      {result.whatsapp?.waMeUrl && <> <a className="row-action" href={result.whatsapp.waMeUrl} target="_blank" rel="noreferrer">Open in WhatsApp</a></>}
    </p>}
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    {links.map(l => <div className="record-row" key={l.id}>
      <span className="record-main"><b>Link · {l.status}</b>
        <small>{l.amount === null ? 'full pending' : money(l.amount, doc.currency)} · expires {String(l.expiresAt).slice(0, 10)}
          {l.lastUsedAt ? ` · last opened ${String(l.lastUsedAt).slice(0, 16)}` : ''}</small></span>
      {l.status === 'active' && <button className="row-action" onClick={async () => {
        try { await req(`/api/invoices/${doc.id}/payment-links/${l.id}/revoke`, { method: 'POST', body: '{}' }); await load(); }
        catch (e) { setMsg(e.message); }
      }}>Revoke</button>}
    </div>)}
  </div>;
}

// Public shareable payment-link page (/?pay=<token>).
export function PayLinkPublic({ token }) {
  const [data, setData] = useState(null), [error, setError] = useState('');
  const load = useCallback(() => publicFetch(`/api/pay/${encodeURIComponent(token)}`)
    .then(setData).catch(e => setError(e.message)), [token]);
  useEffect(() => { load(); }, [load]);
  if (error) return <main className="public-shell"><h1>Payment link unavailable</h1><p>{error}</p></main>;
  if (!data) return <main className="public-shell"><p>Loading payment page…</p></main>;
  const { company, invoice, link } = data;
  return <main className="public-shell" style={{ '--brand': company.primaryColor }}>
    <header className="public-head">
      {company.logoDataUrl && <img src={company.logoDataUrl} alt="" className="public-logo" />}
      <div><h1>{company.name}</h1><p>Pay invoice {invoice.number}{data.customerName ? ` · ${data.customerName}` : ''}</p></div>
    </header>
    <section className="panel ops-panel">
      <h2>Invoice {invoice.number}</h2>
      <p>Total {moneyFmt(invoice.total, invoice.currency)} · Paid {moneyFmt(invoice.paid, invoice.currency)}
        {invoice.credited > 0 ? ` · Credit applied ${moneyFmt(invoice.credited, invoice.currency)}` : ''}
        {' '}· <b>{invoice.pending > 0 ? `Pending ${moneyFmt(invoice.pending, invoice.currency)}` : 'Paid in full'}</b>
        {invoice.dueDate ? ` · payment due ${invoice.dueDate}` : ''} · link expires {String(link.expiresAt).slice(0, 10)}</p>
      {invoice.pending > 0
        ? <PayNowBox onlinePayments={data.onlinePayments} pending={invoice.pending} currency={invoice.currency}
            onPay={async body => (await publicFetch(`/api/pay/${encodeURIComponent(token)}/checkout`,
              { method: 'POST', body: JSON.stringify(body) })).checkout} />
        : <p className="ops-msg" role="status" aria-live="polite">This invoice is paid in full. Thank you!</p>}
    </section>
  </main>;
}

// Gateway success/cancel return page (/?payReturn=<attemptId>&result=…).
export function PayReturnPublic({ attemptId, result }) {
  const [data, setData] = useState(null), [error, setError] = useState('');
  useEffect(() => {
    publicFetch(`/api/pay/return/${encodeURIComponent(attemptId)}?result=${encodeURIComponent(result || '')}`)
      .then(setData).catch(e => setError(e.message));
  }, [attemptId, result]);
  if (error) return <main className="public-shell"><h1>Payment status unavailable</h1><p>{error}</p></main>;
  if (!data) return <main className="public-shell"><p>Confirming your payment with the gateway…</p></main>;
  const paid = data.attempt.status === 'paid';
  return <main className="public-shell" style={{ '--brand': data.company.primaryColor }}>
    <header className="public-head">
      {data.company.logoDataUrl && <img src={data.company.logoDataUrl} alt="" className="public-logo" />}
      <div><h1>{data.company.name}</h1><p>Online payment {paid ? 'received' : data.attempt.status}</p></div>
    </header>
    <section className="panel ops-panel">
      <h2>{paid ? 'Payment received — thank you!' : data.attempt.status === 'cancelled' ? 'Payment cancelled' : 'Payment being confirmed'}</h2>
      <p>{data.message}</p>
      <p>{moneyFmt(data.attempt.amount, data.attempt.currency)} via {data.attempt.gatewayLabel} ({modeBadge(data.attempt.mode)})
        {data.invoice ? ` · Invoice ${data.invoice.number} · Paid ${moneyFmt(data.invoice.paid, data.invoice.currency)} · Pending ${moneyFmt(data.invoice.pending, data.invoice.currency)}` : ''}</p>
    </section>
  </main>;
}
