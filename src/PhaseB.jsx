import { useCallback, useEffect, useRef, useState } from 'react';

// Phase B (Stage 3) screens: Contracts, Rentals, Campaigns, Automation, Projects, Helpdesk.
// Same design language as PhaseA.jsx (ops-grid / ops-panel / ops-form / record-row).
// Request amounts are major units (e.g. 250.50); response amounts are cents -> money().

function Section({ title, sub, children }) {
  return <section className="panel ops-panel"><div className="panel-heading"><div><h2>{title}</h2><p>{sub}</p></div></div>{children}</section>;
}
const Row = ({ main, sub, value, actions }) => <div className="record-row"><span className="record-main"><b>{main}</b><small>{sub}</small></span>
  {value !== undefined && <b className="record-value">{value}</b>}{actions}</div>;

const today = () => new Date().toISOString().slice(0, 10);
const dOnly = v => (v ? String(v).slice(0, 10) : '—');
const dt = v => (v ? String(v).replace('T', ' ').slice(0, 16) : '—');
const iso = v => (v ? new Date(v).toISOString() : undefined);
const label = v => String(v || '').replaceAll('_', ' ');
const Skeleton = ({ label: aria }) => <div className="list-skeleton" aria-label={aria}><i /><i /><i /></div>;

function useOps(req, refresh) {
  const [msg, setMsg] = useState(''), [form, setForm] = useState({});
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const post = (path, body = {}) => req(path, { method: 'POST', body: JSON.stringify(body) });
  const patch = (path, body = {}) => req(path, { method: 'PATCH', body: JSON.stringify(body) });
  const del = path => req(path, { method: 'DELETE' });
  // fn may return a string to use as the message; otherwise "<label>: done".
  async function act(labelText, fn, reload, clearFields) {
    try { const r = await fn(); setMsg(typeof r === 'string' ? r : `${labelText}: done`);
      if (clearFields?.length) setForm(f => { const n = { ...f }; for (const k of clearFields) n[k] = ''; return n; });
      await reload?.(); refresh?.(); return r; }
    catch (e) { setMsg(`${labelText}: ${e?.message || 'failed'}`); }
  }
  return { msg, setMsg, form, set, setForm, post, patch, del, act };
}

function useMembers(req) {
  const [members, setMembers] = useState([]);
  useEffect(() => { req('/api/members').then(d => setMembers(d.members || [])).catch(() => setMembers([])); }, [req]);
  return members;
}

const ContactSelect = ({ contacts, value, onChange, optional }) =>
  <select value={value || ''} onChange={e => onChange(e.target.value)} aria-label={optional ? 'No contact' : 'Choose contact'}>
    <option value="">{optional ? 'No contact' : 'Choose contact…'}</option>
    {(contacts || []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
  </select>;

const MemberSelect = ({ members, value, onChange, placeholder = 'Unassigned' }) =>
  <select value={value || ''} onChange={e => onChange(e.target.value)} aria-label={placeholder}>
    <option value="">{placeholder}</option>
    {(members || []).map(m => <option key={m.id} value={m.id} disabled={m.active === false}>{m.name} ({m.role}){m.active === false ? ' — inactive' : ''}</option>)}
  </select>;

/* ---------------- Contracts (recurring billing) ---------------- */

// Contract VAT hint uses the SAME rule as billing (computeDocumentTax):
// company prices-include-VAT extracts VAT from the entered amount,
// otherwise VAT is added on top. Net / VAT / total always shown.
function contractVat(amountCents, rateBps, inclusive) {
  const entered = Math.round(Number(amountCents) || 0);
  const rate = Math.max(0, Number(rateBps) || 0);
  if (inclusive && rate > 0) {
    const net = Math.round(entered * 10000 / (10000 + rate));
    return { net, vat: entered - net, total: entered, rate };
  }
  const vat = Math.round(entered * rate / 10000);
  return { net: entered, vat, total: entered + vat, rate };
}
export function Contracts({ req, data, money, user, refresh, settings }) {
  const { msg, form, set, post, act } = useOps(req, refresh);
  const [contracts, setContracts] = useState([]), [renewals, setRenewals] = useState([]), [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    const [c, r] = await Promise.all([
      req('/api/contracts').catch(() => ({})),
      req('/api/contracts/renewals').catch(() => ({})),
    ]);
    setContracts(c.contracts || []); setRenewals(r.renewals || []); setLoaded(true);
  }, [req]);
  useEffect(() => { load(); }, [load]);

  function create() {
    if (!form.contactId || !form.title || !form.amount) return 'New contract: choose a contact, title and amount first.';
    return post('/api/contracts', {
      contactId: form.contactId, title: form.title, cycle: form.cycle || 'monthly',
      amount: Number(form.amount),
      ...(form.taxPct ? { taxRateBps: Math.round(Number(form.taxPct) * 100) } : {}),
      startDate: form.startDate || today(),
      ...(form.nextBillingDate ? { nextBillingDate: form.nextBillingDate } : {}),
      ...(form.renewalDate ? { renewalDate: form.renewalDate } : {}),
    }).then(r => `Contract ${r.contract?.number || ''} created.`);
  }
  async function runBilling() {
    const r = await post('/api/contracts/run-billing', form.asOf ? { asOf: form.asOf } : {});
    const billed = r.billed || [];
    return billed.length
      ? `Billing run: ${billed.length} invoice(s) — ${billed.map(b => `${b.invoiceNumber} (${b.period})`).join(', ')}${r.skipped ? ` · ${r.skipped} skipped` : ''}`
      : `Billing run: nothing due${r.skipped ? ` · ${r.skipped} skipped` : ''}.`;
  }
  const transition = (c, verb) => act(`Contract ${verb}`, () => post(`/api/contracts/${c.id}/${verb}`), load);

  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title="New contract" sub="Recurring billing agreement; invoices are generated per cycle.">
      <div className="ops-form">
        <ContactSelect contacts={data?.contacts} value={form.contactId} onChange={v => set('contactId', v)} />
        <input placeholder="Title (e.g. Monthly retainer)" aria-label="Title (e.g. Monthly retainer)" value={form.title || ''} onChange={e => set('title', e.target.value)} />
        <select value={form.cycle || 'monthly'} onChange={e => set('cycle', e.target.value)}>
          <option value="monthly">Monthly</option><option value="quarterly">Quarterly</option><option value="yearly">Yearly</option></select>
        <input type="number" min="0" step="0.01" placeholder={settings?.pricesIncludeVat && settings?.zatcaEnabled !== false ? 'Amount per cycle (incl. VAT)' : 'Amount per cycle (ex-VAT)'} aria-label="Amount per cycle" value={form.amount || ''} onChange={e => set('amount', e.target.value)} />
        <input type="number" min="0" step="0.01" placeholder="Tax % (blank = company VAT, 15% ZATCA)" aria-label="Tax % (blank = company VAT, 15% ZATCA)" value={form.taxPct || ''} onChange={e => set('taxPct', e.target.value)} />
        <label>Start <input type="date" value={form.startDate || today()} onChange={e => set('startDate', e.target.value)} /></label>
        <label>Next billing <input type="date" value={form.nextBillingDate || ''} onChange={e => set('nextBillingDate', e.target.value)} /></label>
        <label>Renewal <input type="date" value={form.renewalDate || ''} onChange={e => set('renewalDate', e.target.value)} /></label>
        <button className="primary-action" onClick={() => act('New contract', create, load, ['title','amount','taxPct','nextBillingDate','renewalDate'])}>Create contract</button>
        {Number(form.amount) > 0 && (() => {
          const inclusive = !!settings?.pricesIncludeVat && settings?.zatcaEnabled !== false;
          const rateBps = form.taxPct === '' || form.taxPct === undefined
            ? (settings?.zatcaEnabled !== false ? Number(settings?.zatcaRateBps ?? 1500) : Number(settings?.taxRateBps || 0))
            : Math.round(Number(form.taxPct) * 100);
          const v = contractVat(Math.round(Number(form.amount) * 100), rateBps, inclusive);
          return <span>{`Per cycle — Net ${money(v.net)} · VAT ${(v.rate / 100)}% ${money(v.vat)} · Total ${money(v.total)} (amount entered ${inclusive ? 'incl.' : 'ex-'} VAT)`}</span>;
        })()}
      </div>
      <div className="ops-form">
        <label>Run billing as of <input type="date" value={form.asOf || ''} onChange={e => set('asOf', e.target.value)} /></label>
        <button className="row-action" onClick={() => act('Billing run', runBilling, load)}>Run billing now</button>
      </div>
    </Section>
    <Section title="Contracts" sub="Pause, resume, renew or cancel recurring agreements.">
      {contracts.map(c => <Row key={c.id} main={`${c.number || ''} · ${c.title}`}
        sub={(() => { const inclusive = !!settings?.pricesIncludeVat && settings?.zatcaEnabled !== false;
          const rateBps = Number(c.tax_rate_explicit) === 1 || Number(c.tax_rate_bps) > 0 ? Number(c.tax_rate_bps)
            : (settings?.zatcaEnabled !== false ? Number(settings?.zatcaRateBps ?? 1500) : Number(settings?.taxRateBps || 0));
          const v = contractVat(c.amount, rateBps, inclusive);
          return `${c.contact_name || 'Customer'} · ${label(c.cycle)} · ${label(c.status)} · Net ${money(v.net)} · VAT ${(v.rate / 100)}% ${money(v.vat)} · Total ${money(v.total)} · next billing ${dOnly(c.next_billing_date)} · renewal ${dOnly(c.renewal_date)}${c.last_billed_period ? ` · last billed ${c.last_billed_period}` : ''}`; })()}
        value={money(c.amount)}
        actions={<>
          {c.status === 'active' && <button className="row-action" onClick={() => transition(c, 'pause')}>Pause</button>}
          {c.status === 'paused' && <button className="row-action" onClick={() => transition(c, 'resume')}>Resume</button>}
          {['active', 'paused', 'expired'].includes(c.status) && <button className="row-action" onClick={() => transition(c, 'renew')}>Renew</button>}
          {c.status !== 'cancelled' && <button className="row-action" onClick={() => transition(c, 'cancel')}>Cancel</button>}
        </>} />)}
      {!loaded ? <Skeleton label="Loading contracts" /> : !contracts.length && <p className="bell-empty">No contracts yet. Create the first recurring agreement above.</p>}
    </Section>
    <Section title="Renewals due soon" sub="Contracts approaching their renewal date.">
      {renewals.map(c => <Row key={c.id} main={`${c.number || ''} · ${c.title}`}
        sub={`${c.contact_name || 'Customer'} · ${label(c.status)} · renews ${dOnly(c.renewal_date)}`}
        value={money(c.amount)}
        actions={<button className="row-action" onClick={() => transition(c, 'renew')}>Renew</button>} />)}
      {!loaded ? <Skeleton label="Loading renewals" /> : !renewals.length && <p className="bell-empty">No renewals coming due.</p>}
    </Section>
  </div>;
}

/* ---------------- Rentals & bookings ---------------- */

export function Rentals({ req, data, money, user, refresh }) {
  const { msg, form, set, post, act } = useOps(req, refresh);
  const [resources, setResources] = useState([]), [bookings, setBookings] = useState([]), [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    const [r, b] = await Promise.all([
      req('/api/rentals/resources').catch(() => ({})),
      req('/api/rentals/bookings').catch(() => ({})),
    ]);
    setResources(r.resources || []); setBookings(b.bookings || []); setLoaded(true);
  }, [req]);
  useEffect(() => { load(); }, [load]);

  function createResource() {
    if (!form.resName || !form.ratePerDay) return 'New resource: name and rate per day are required.';
    return post('/api/rentals/resources', {
      name: form.resName, kind: form.resKind || 'equipment',
      ratePerDay: Number(form.ratePerDay), depositAmount: Number(form.resDeposit || 0),
    }).then(() => `Resource “${form.resName}” added.`);
  }
  function createBooking() {
    if (!form.resourceId || !form.contactId || !form.startAt || !form.endAt)
      return 'New booking: choose a resource, contact, start and end.';
    // Overlaps come back as a 409 error and are shown in the message line.
    return post('/api/rentals/bookings', {
      resourceId: form.resourceId, contactId: form.contactId,
      startAt: iso(form.startAt), endAt: iso(form.endAt),
      ...(form.depositAmount ? { depositAmount: Number(form.depositAmount) } : {}),
    }).then(r => `Booking ${r.booking?.number || ''} created.`);
  }
  const transition = (b, verb, body) => act(`Booking ${label(verb)}`, () => post(`/api/rentals/bookings/${b.id}/${verb}`, body), load);

  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title="Resources" sub="Equipment, spaces and services that can be booked out.">
      <div className="ops-form">
        <input placeholder="Resource name" aria-label="Resource name" value={form.resName || ''} onChange={e => set('resName', e.target.value)} />
        <select value={form.resKind || 'equipment'} onChange={e => set('resKind', e.target.value)}>
          <option value="equipment">Equipment</option><option value="space">Space</option><option value="service">Service</option></select>
        <input type="number" min="0" step="0.01" placeholder="Rate per day" aria-label="Rate per day" value={form.ratePerDay || ''} onChange={e => set('ratePerDay', e.target.value)} />
        <input type="number" min="0" step="0.01" placeholder="Deposit" aria-label="Deposit" value={form.resDeposit || ''} onChange={e => set('resDeposit', e.target.value)} />
        <button className="primary-action" onClick={() => act('New resource', createResource, load)}>Add resource</button>
      </div>
      {resources.map(r => <Row key={r.id} main={r.name}
        sub={`${label(r.kind)} · ${label(r.status)} · deposit ${money(r.deposit_amount)}`}
        value={`${money(r.rate_per_day)}/day`} />)}
      {!loaded ? <Skeleton label="Loading resources" /> : !resources.length && <p className="bell-empty">No resources yet. Add the first one above.</p>}
    </Section>
    <Section title="New booking" sub="Overlapping bookings for the same resource are rejected.">
      <div className="ops-form">
        <select value={form.resourceId || ''} onChange={e => set('resourceId', e.target.value)} aria-label="Choose resource"><option value="">Choose resource…</option>
          {resources.map(r => <option key={r.id} value={r.id}>{r.name} · {money(r.rate_per_day)}/day</option>)}</select>
        <ContactSelect contacts={data?.contacts} value={form.contactId} onChange={v => set('contactId', v)} />
        <label>From <input type="datetime-local" value={form.startAt || ''} onChange={e => set('startAt', e.target.value)} /></label>
        <label>To <input type="datetime-local" value={form.endAt || ''} onChange={e => set('endAt', e.target.value)} /></label>
        <input type="number" min="0" step="0.01" placeholder="Deposit (optional)" aria-label="Deposit (optional)" value={form.depositAmount || ''} onChange={e => set('depositAmount', e.target.value)} />
        <button className="primary-action" onClick={() => act('New booking', createBooking, load)}>Book</button>
      </div>
      <div className="ops-form">
        <input type="number" min="0" step="0.01" placeholder="Deposit refund/forfeit amount (blank = full)" aria-label="Deposit refund/forfeit amount (blank = full)" value={form.depActionAmount || ''} onChange={e => set('depActionAmount', e.target.value)} />
      </div>
    </Section>
    <Section title="Bookings" sub="Check out, return, invoice and settle deposits.">
      {bookings.map(b => <Row key={b.id} main={`${b.number || ''} · ${b.resource_name || 'Resource'}`}
        sub={`${b.contact_name || 'Customer'} · ${dt(b.start_at)} → ${dt(b.end_at)} · ${label(b.status)} · deposit ${money(b.deposit_amount)} (${label(b.deposit_status) || 'none'})${b.invoice_id ? ' · invoiced' : ''}`}
        value={money(b.total)}
        actions={<>
          {!['checked_out', 'returned', 'cancelled'].includes(b.status) &&
            <button className="row-action" onClick={() => transition(b, 'check-out')}>Check out</button>}
          {b.status === 'checked_out' &&
            <button className="row-action" onClick={() => transition(b, 'return')}>Return</button>}
          {!b.invoice_id && b.status !== 'cancelled' &&
            <button className="row-action" onClick={() => transition(b, 'invoice')}>Invoice</button>}
          {Number(b.deposit_amount) > 0 && !['refunded', 'forfeited', 'none'].includes(b.deposit_status) && <>
            <button className="row-action" onClick={() => transition(b, 'deposit', { action: 'refund', ...(form.depActionAmount ? { amount: Number(form.depActionAmount) } : {}) })}>Refund deposit</button>
            <button className="row-action" onClick={() => transition(b, 'deposit', { action: 'forfeit', ...(form.depActionAmount ? { amount: Number(form.depActionAmount) } : {}) })}>Forfeit</button>
          </>}
          {!['returned', 'cancelled'].includes(b.status) &&
            <button className="row-action" onClick={() => transition(b, 'cancel')}>Cancel</button>}
        </>} />)}
      {!loaded ? <Skeleton label="Loading bookings" /> : !bookings.length && <p className="bell-empty">No bookings yet.</p>}
    </Section>
  </div>;
}

/* ---------------- Campaigns ---------------- */

export function Campaigns({ req, data, money, user, refresh }) {
  const { msg, setMsg, form, set, post, patch, act } = useOps(req, refresh);
  const [campaigns, setCampaigns] = useState([]), [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    const d = await req('/api/campaigns').catch(() => ({}));
    setCampaigns(d.campaigns || []); setLoaded(true);
  }, [req]);
  useEffect(() => { load(); }, [load]);

  function create() {
    if (!form.name || !form.body) return 'New campaign: name and message body are required.';
    return post('/api/campaigns', {
      name: form.name, channel: form.channel || 'email',
      ...((form.channel || 'email') === 'email' && form.subject ? { subject: form.subject } : {}),
      body: form.body,
      ...(form.audienceStage ? { audienceStage: form.audienceStage } : {}),
      ...(form.audienceTag ? { audienceTag: form.audienceTag } : {}),
      ...(form.scheduledAt ? { scheduledAt: iso(form.scheduledAt) } : {}),
    }).then(() => `Campaign “${form.name}” created.`);
  }
  async function send(c) {
    const r = await post(`/api/campaigns/${c.id}/send`);
    return `Campaign “${c.name}”: ${r.queued ?? 0} queued · ${r.optedOut ?? 0} opted out · ${r.skipped ?? 0} skipped.`;
  }
  function optOut() {
    if (!form.optContactId) return 'Opt-out: choose a contact first.';
    const optedOut = (form.optState || 'out') === 'out';
    return patch(`/api/contacts/${form.optContactId}/opt-out`, { channel: form.optChannel || 'email', optedOut })
      .then(() => `Contact ${optedOut ? 'opted out of' : 'opted back into'} ${form.optChannel || 'email'}.`);
  }

  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title="New campaign" sub="Message a contact segment by stage and/or tag. Opted-out contacts are always skipped.">
      <div className="ops-form">
        <input placeholder="Campaign name" aria-label="Campaign name" value={form.name || ''} onChange={e => set('name', e.target.value)} />
        <select value={form.channel || 'email'} onChange={e => { set('channel', e.target.value); setMsg(''); }}>
          <option value="email">Email</option><option value="sms">SMS</option><option value="whatsapp">WhatsApp</option></select>
        {(form.channel || 'email') === 'email' &&
          <input placeholder="Subject" aria-label="Subject" value={form.subject || ''} onChange={e => set('subject', e.target.value)} />}
        <input placeholder="Audience stage (optional)" aria-label="Audience stage (optional)" value={form.audienceStage || ''} onChange={e => set('audienceStage', e.target.value)} />
        <input placeholder="Audience tag (optional)" aria-label="Audience tag (optional)" value={form.audienceTag || ''} onChange={e => set('audienceTag', e.target.value)} />
        <label>Schedule <input type="datetime-local" value={form.scheduledAt || ''} onChange={e => set('scheduledAt', e.target.value)} /></label>
      </div>
      <div className="ops-form">
        <textarea placeholder="Message body" aria-label="Message body" value={form.body || ''} onChange={e => set('body', e.target.value)} />
        <button className="primary-action" onClick={() => act('New campaign', create, load)}>Create campaign</button>
      </div>
    </Section>
    <Section title="Campaigns" sub="Send now, or cancel a draft/scheduled campaign.">
      {campaigns.map(c => { const s = c.stats || {}; return <Row key={c.id} main={c.name}
        sub={`${label(c.channel)} · ${label(c.status)}${c.audience_stage ? ` · stage ${c.audience_stage}` : ''}${c.audience_tag ? ` · tag ${c.audience_tag}` : ''}${c.scheduled_at ? ` · scheduled ${dt(c.scheduled_at)}` : ''} · queued ${s.queued ?? 0} · pending provider ${s.pending_provider ?? 0} · sent ${s.sent ?? 0} · failed ${s.failed ?? 0} · opted out ${s.opted_out ?? 0}`}
        actions={<>
          {!['sent', 'sending', 'cancelled'].includes(c.status) &&
            <button className="row-action" onClick={() => act('Send campaign', () => send(c), load)}>Send</button>}
          {!['sent', 'cancelled'].includes(c.status) &&
            <button className="row-action" onClick={() => act('Cancel campaign', () => post(`/api/campaigns/${c.id}/cancel`), load)}>Cancel</button>}
        </>} />; })}
      {!loaded ? <Skeleton label="Loading campaigns" /> : !campaigns.length && <p className="bell-empty">No campaigns yet. Create the first one above.</p>}
    </Section>
    <Section title="Contact opt-out" sub="Stop (or resume) marketing messages to a contact on one channel.">
      <div className="ops-form">
        <ContactSelect contacts={data?.contacts} value={form.optContactId} onChange={v => set('optContactId', v)} />
        <select value={form.optChannel || 'email'} onChange={e => set('optChannel', e.target.value)}>
          <option value="email">Email</option><option value="sms">SMS</option><option value="whatsapp">WhatsApp</option></select>
        <select value={form.optState || 'out'} onChange={e => set('optState', e.target.value)}>
          <option value="out">Opt out</option><option value="in">Opt back in</option></select>
        <button className="primary-action" onClick={() => act('Opt-out', optOut, load)}>Save</button>
      </div>
    </Section>
  </div>;
}

/* ---------------- Automation ---------------- */

const TRIGGERS = [
  ['quote_unanswered', 'Quote unanswered'], ['invoice_overdue', 'Invoice overdue'],
  ['sale_completed', 'Sale completed'], ['lead_idle', 'Lead idle'],
];

export function Automation({ req, data, money, user, refresh }) {
  const { msg, setMsg, form, set, post, patch, del, act } = useOps(req, refresh);
  const [rules, setRules] = useState([]), [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    const d = await req('/api/automation/rules').catch(() => ({}));
    setRules(d.rules || []); setLoaded(true);
  }, [req]);
  useEffect(() => { load(); }, [load]);

  function create() {
    const channel = form.channel || 'email';
    if (!form.name) return 'New rule: name is required.';
    // Task-only automation sends no message, so no template is required.
    if (channel !== 'none' && !form.template) return 'New rule: add a message template, or choose "No message (task only)".';
    return post('/api/automation/rules', {
      name: form.name, trigger: form.trigger || 'quote_unanswered',
      days: Number(form.days || 0), channel, template: channel === 'none' ? '' : form.template,
    }).then(() => `Rule “${form.name}” created.`);
  }
  async function run() {
    const r = await post('/api/automation/run');
    const actions = r.actions || [];
    return actions.length
      ? `Automation run: ${r.created ?? actions.length} action(s) — ${actions.map(a => label(a.kind)).join(', ')}.`
      : 'Automation run: nothing matched right now.';
  }

  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title="New rule" sub="When a trigger condition has held for the given days, queue the template message.">
      <div className="ops-form">
        <input placeholder="Rule name" aria-label="Rule name" value={form.name || ''} onChange={e => set('name', e.target.value)} />
        <select value={form.trigger || 'quote_unanswered'} onChange={e => set('trigger', e.target.value)}>
          {TRIGGERS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>
        <input type="number" min="0" step="1" placeholder="After days" aria-label="After days" value={form.days || ''} onChange={e => set('days', e.target.value)} />
        <select value={form.channel || 'email'} onChange={e => set('channel', e.target.value)}>
          <option value="email">Email</option><option value="sms">SMS</option>
          <option value="whatsapp">WhatsApp</option><option value="none">No message (task only)</option></select>
      </div>
      <div className="ops-form">
        {(form.channel || 'email') === 'none'
          ? <p className="ops-empty">Task only — a follow-up task is created, no message is sent, so no template is needed.</p>
          : <textarea placeholder="Message template" aria-label="Message template" value={form.template || ''} onChange={e => set('template', e.target.value)} />}
        <button className="primary-action" onClick={() => act('New rule', create, load)}>Create rule</button>
        <button className="row-action" onClick={() => act('Automation run', run, load)}>Run automation now</button>
      </div>
    </Section>
    <Section title="Rules" sub="Enable, disable or delete automation rules.">
      {rules.map(r => <Row key={r.id} main={r.name}
        sub={`${label(r.trigger)} · after ${r.days} day(s) · ${label(r.channel)} · ${r.enabled ? 'enabled' : 'disabled'}${r.template ? ` · “${String(r.template).slice(0, 60)}”` : ''}`}
        actions={<>
          <button className="row-action" onClick={() => act(r.enabled ? 'Disable rule' : 'Enable rule',
            () => patch(`/api/automation/rules/${r.id}`, { enabled: !r.enabled }), load)}>{r.enabled ? 'Disable' : 'Enable'}</button>
          <button className="row-action" onClick={() => act('Delete rule', () => del(`/api/automation/rules/${r.id}`), load)}>Delete</button>
        </>} />)}
      {!loaded ? <Skeleton label="Loading automation rules" />
        : !rules.length && <p className="bell-empty">No automation rules yet. Create the first one above.</p>}
    </Section>
  </div>;
}

/* ---------------- Projects ---------------- */

export function Projects({ req, data, money, user, refresh }) {
  const { msg, form, set, post, patch, act } = useOps(req, refresh);
  const members = useMembers(req);
  const [projects, setProjects] = useState([]), [selected, setSelected] = useState(null), [tasks, setTasks] = useState([]), [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    const d = await req('/api/projects').catch(() => ({}));
    setProjects(d.projects || []); setLoaded(true);
  }, [req]);
  const loadTasks = useCallback(async id => {
    const d = await req(`/api/projects/${id}/tasks`).catch(() => ({}));
    setTasks(d.tasks || []);
  }, [req]);
  useEffect(() => { load(); }, [load]);
  const reloadAll = async () => { await load(); if (selected) await loadTasks(selected.id); };

  function create() {
    if (!form.name) return 'New project: name is required.';
    return post('/api/projects', {
      name: form.name,
      ...(form.contactId ? { contactId: form.contactId } : {}),
      ...(form.budget ? { budget: Number(form.budget) } : {}),
      ...(form.hourlyRate ? { hourlyRate: Number(form.hourlyRate) } : {}),
    }).then(() => `Project “${form.name}” created.`);
  }
  function openProject(p) { setSelected(p); loadTasks(p.id); }
  function createTask() {
    if (!form.taskTitle) return 'New task: title is required.';
    return post(`/api/projects/${selected.id}/tasks`, {
      title: form.taskTitle,
      ...(form.assigneeId ? { assigneeId: form.assigneeId } : {}),
      ...(form.dueOn ? { dueOn: form.dueOn } : {}),
    }).then(() => `Task “${form.taskTitle}” added.`);
  }
  function logTime(t) {
    if (!form.timeMinutes) return 'Log time: enter minutes in the task form first.';
    return post(`/api/projects/tasks/${t.id}/time`, {
      minutes: Number(form.timeMinutes),
      ...(form.timeNote ? { note: form.timeNote } : {}),
      ...(form.workedOn ? { workedOn: form.workedOn } : {}),
    }).then(() => `Logged ${form.timeMinutes} min on “${t.title}”.`);
  }
  const nextStatus = s => (s === 'todo' ? 'in_progress' : s === 'in_progress' ? 'done' : 'todo');
  const nextLabel = s => (s === 'todo' ? 'Start' : s === 'in_progress' ? 'Done' : 'Reopen');

  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title="New project" sub="Track budget, tasks and labour cost per job.">
      <div className="ops-form">
        <input placeholder="Project name" aria-label="Project name" value={form.name || ''} onChange={e => set('name', e.target.value)} />
        <ContactSelect contacts={data?.contacts} value={form.contactId} onChange={v => set('contactId', v)} optional />
        <input type="number" min="0" step="0.01" placeholder="Budget" aria-label="Budget" value={form.budget || ''} onChange={e => set('budget', e.target.value)} />
        <input type="number" min="0" step="0.01" placeholder="Hourly rate" aria-label="Hourly rate" value={form.hourlyRate || ''} onChange={e => set('hourlyRate', e.target.value)} />
        <button className="primary-action" onClick={() => act('New project', create, load)}>Create project</button>
      </div>
    </Section>
    <Section title="Projects" sub="Open a project to manage its tasks and time.">
      {projects.map(p => { const t = p.task_counts || {}; return <Row key={p.id} main={p.name || 'Untitled project'}
        sub={`${p.contact_name || 'Internal project'} · ${label(p.status)} · tasks ${t.todo ?? 0} to do / ${t.in_progress ?? 0} in progress / ${t.done ?? 0} done · ${p.hours ?? 0}h logged · labour ${money(p.labour_cost)}`}
        value={money(p.budget)}
        actions={<button className="row-action" onClick={() => openProject(p)}>{selected?.id === p.id ? 'Open ✓' : 'Tasks'}</button>} />; })}
      {!loaded ? <Skeleton label="Loading projects" />
        : !projects.length && <p className="bell-empty">No projects yet. Create the first one above.</p>}
    </Section>
    {selected && <Section title={`Tasks · ${selected.name}`} sub="Add tasks, move them along, and log time (minutes/note/date apply to the row you log on).">
      <div className="ops-form">
        <input placeholder="Task title" aria-label="Task title" value={form.taskTitle || ''} onChange={e => set('taskTitle', e.target.value)} />
        <MemberSelect members={members} value={form.assigneeId} onChange={v => set('assigneeId', v)} />
        <label>Due <input type="date" value={form.dueOn || ''} onChange={e => set('dueOn', e.target.value)} /></label>
        <button className="primary-action" onClick={() => act('New task', createTask, reloadAll)}>Add task</button>
      </div>
      <div className="ops-form">
        <input type="number" min="1" step="1" placeholder="Minutes to log" aria-label="Minutes to log" value={form.timeMinutes || ''} onChange={e => set('timeMinutes', e.target.value)} />
        <input placeholder="Time note (optional)" aria-label="Time note (optional)" value={form.timeNote || ''} onChange={e => set('timeNote', e.target.value)} />
        <label>Worked on <input type="date" value={form.workedOn || ''} onChange={e => set('workedOn', e.target.value)} /></label>
      </div>
      {tasks.map(t => <Row key={t.id} main={t.title}
        sub={`${label(t.status)} · ${t.assignee_name || 'Unassigned'} · due ${dOnly(t.due_on)} · ${t.minutes ?? 0} min logged`}
        actions={<>
          <button className="row-action" onClick={() => act('Task status',
            () => patch(`/api/projects/tasks/${t.id}`, { status: nextStatus(t.status) }), reloadAll)}>{nextLabel(t.status)}</button>
          <button className="row-action" onClick={() => act('Log time', () => logTime(t), reloadAll)}>Log time</button>
        </>} />)}
      {!tasks.length && <p className="bell-empty">No tasks on this project yet.</p>}
    </Section>}
  </div>;
}

/* ---------------- Helpdesk ---------------- */

export function Helpdesk({ req, data, money, user, refresh }) {
  const { msg, setMsg, form, set, post, patch, act } = useOps(req, refresh);
  const members = useMembers(req);
  const [tickets, setTickets] = useState([]), [ticket, setTicket] = useState(null), [loaded, setLoaded] = useState(false), [detailLoading, setDetailLoading] = useState(false);
  const detailRef = useRef(null);
  const load = useCallback(async () => {
    const d = await req('/api/helpdesk/tickets').catch(() => ({}));
    setTickets(d.tickets || []); setLoaded(true);
  }, [req]);
  const loadTicket = useCallback(async id => {
    setDetailLoading(true);
    try {
      const d = await req(`/api/helpdesk/tickets/${id}`);
      setTicket(d.ticket || null);
      // Detail renders below the list — bring it into view so View
      // never looks like it did nothing.
      requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    } catch (e) {
      setTicket(null); setMsg(`Ticket details: ${e?.message || 'could not load'}`);
    } finally { setDetailLoading(false); }
  }, [req]);
  useEffect(() => { load(); }, [load]);
  const reloadAll = async () => { await load(); if (ticket) await loadTicket(ticket.id); };

  function create() {
    if (!form.subject) return 'New ticket: subject is required.';
    return post('/api/helpdesk/tickets', {
      ...(form.contactId ? { contactId: form.contactId } : {}),
      subject: form.subject,
      ...(form.description ? { description: form.description } : {}),
      priority: form.priority || 'normal',
      ...(form.category ? { category: form.category } : {}),
      ...(form.assigneeId ? { assigneeId: form.assigneeId } : {}),
    }).then(r => `Ticket ${r.ticket?.number || ''} created.`);
  }
  function reply() {
    if (!form.replyBody) return 'Reply: write a message first.';
    return post(`/api/helpdesk/tickets/${ticket.id}/replies`, {
      body: form.replyBody, visibility: form.visibility || 'public',
    }).then(() => { set('replyBody', ''); return 'Reply posted.'; });
  }
  function updateTicket() {
    const body = {};
    if (form.tStatus) body.status = form.tStatus;
    if (form.tPriority) body.priority = form.tPriority;
    if (form.tAssignee !== undefined) body.assigneeId = form.tAssignee || null;
    if (!Object.keys(body).length) return 'Update ticket: choose a status, priority or assignee first.';
    return patch(`/api/helpdesk/tickets/${ticket.id}`, body).then(() => 'Ticket updated.');
  }
  const setTicketStatus = (t, status) => act(status === 'closed' ? 'Close ticket' : 'Reopen ticket',
    () => patch(`/api/helpdesk/tickets/${t.id}`, { status }).then(() => `Ticket ${t.number || ''} ${status === 'closed' ? 'closed' : 'reopened'}.`),
    async () => { await load(); if (ticket?.id === t.id) await loadTicket(t.id); });

  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title="New ticket" sub="Log a support request with priority, category and owner.">
      <div className="ops-form">
        <ContactSelect contacts={data?.contacts} value={form.contactId} onChange={v => set('contactId', v)} optional />
        <input placeholder="Subject" aria-label="Subject" value={form.subject || ''} onChange={e => set('subject', e.target.value)} />
        <select value={form.priority || 'normal'} onChange={e => set('priority', e.target.value)}>
          <option value="low">Low</option><option value="normal">Normal</option>
          <option value="high">High</option><option value="urgent">Urgent</option></select>
        <input placeholder="Category (optional)" aria-label="Category (optional)" value={form.category || ''} onChange={e => set('category', e.target.value)} />
        <MemberSelect members={members} value={form.assigneeId} onChange={v => set('assigneeId', v)} />
      </div>
      <div className="ops-form">
        <textarea placeholder="Description (optional)" aria-label="Description (optional)" value={form.description || ''} onChange={e => set('description', e.target.value)} />
        <button className="primary-action" onClick={() => act('New ticket', create, load, ['subject','description','category'])}>Create ticket</button>
      </div>
    </Section>
    <Section title="Tickets" sub="SLA due times shown; overdue tickets are flagged.">
      {tickets.map(t => <Row key={t.id} main={`${t.number || ''} · ${t.subject}`}
        sub={`${t.contact_name || 'No contact'} · ${label(t.priority)} · ${t.category || 'general'} · ${label(t.status)} · ${t.assignee_name || 'Unassigned'} · SLA ${dt(t.sla_due_at)}${t.overdue ? ' · OVERDUE' : ''}`}
        actions={<>
          <button className="row-action" onClick={() => loadTicket(t.id)}>{detailLoading && ticket?.id !== t.id ? 'Loading…' : ticket?.id === t.id ? 'Open ✓' : 'View'}</button>
          {t.status !== 'closed'
            ? <button className="row-action" onClick={() => setTicketStatus(t, 'closed')}>Close ticket</button>
            : <button className="row-action" onClick={() => setTicketStatus(t, 'open')}>Reopen</button>}
        </>} />)}
      {!loaded ? <Skeleton label="Loading tickets" />
        : !tickets.length && <p className="bell-empty">No tickets yet. All quiet.</p>}
    </Section>
    {detailLoading && !ticket && <Section title="Ticket details" sub="Loading…"><Skeleton label="Loading ticket details" /></Section>}
    {ticket && <div ref={detailRef}><Section title={`${ticket.number || ''} · ${ticket.subject}`}
      sub={`${ticket.contact_name || 'No contact'} · ${label(ticket.priority)} · ${ticket.category || 'general'} · ${label(ticket.status)} · ${ticket.assignee_name || 'Unassigned'} · SLA ${dt(ticket.sla_due_at)}${ticket.overdue ? ' · OVERDUE' : ''}`}>
      {ticket.description && <p className="bell-empty">{ticket.description}</p>}
      {(ticket.replies || []).map(r => <Row key={r.id} main={r.body}
        sub={`${r.author_name || 'Team'} · ${label(r.visibility)} · ${dt(r.created_at)}`} />)}
      {!(ticket.replies || []).length && <p className="bell-empty">No replies yet.</p>}
      <div className="ops-form">
        <textarea placeholder="Write a reply…" aria-label="Write a reply" value={form.replyBody || ''} onChange={e => set('replyBody', e.target.value)} />
        <select value={form.visibility || 'public'} onChange={e => set('visibility', e.target.value)}>
          <option value="public">Public reply</option><option value="internal">Internal note</option></select>
        <button className="primary-action" onClick={() => act('Reply', reply, reloadAll)}>Post reply</button>
      </div>
      <div className="ops-form">
        <select value={form.tStatus || ''} onChange={e => set('tStatus', e.target.value)} aria-label="Status">
          <option value="">Status…</option><option value="open">Open</option><option value="in_progress">In progress</option><option value="waiting">Waiting</option>
          <option value="resolved">Resolved</option><option value="closed">Closed</option></select>
        <select value={form.tPriority || ''} onChange={e => set('tPriority', e.target.value)} aria-label="Priority">
          <option value="">Priority…</option><option value="low">Low</option><option value="normal">Normal</option>
          <option value="high">High</option><option value="urgent">Urgent</option></select>
        <span>Assigned to {ticket.assignee_name || 'nobody'}</span>
        <MemberSelect members={members} value={form.tAssignee !== undefined ? form.tAssignee : (ticket.assignee_id || '')} onChange={v => set('tAssignee', v)} placeholder="Unassigned" />
        <button className="row-action" onClick={() => act('Update ticket', updateTicket, reloadAll)}>Update ticket</button>
        {ticket.status !== 'closed'
          ? <button className="primary-action" onClick={() => setTicketStatus(ticket, 'closed')}>Close ticket</button>
          : <button className="primary-action" onClick={() => setTicketStatus(ticket, 'open')}>Reopen ticket</button>}
        <button className="quiet-action" onClick={() => setTicket(null)}>Hide details</button>
      </div>
    </Section></div>}
  </div>;
}
