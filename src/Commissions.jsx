import { useCallback, useEffect, useState } from 'react';

// Phase Q4: salesperson commissions + monthly sales targets.
// Commission is earned on PAID money only (partial payments earn
// proportionally; refunds/credit notes reverse). Managers approve
// pending commission into payroll or mark it paid directly; sales and
// cashier logins only ever see their own row (enforced server-side).

const thisMonth = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit' }).format(new Date()).slice(0, 7);
const today = () => new Date().toISOString().slice(0, 10);
const MANAGERS = ['owner', 'admin', 'manager'];

function ruleText(rule, money) {
  if (!rule) return 'No commission rule for this month';
  if (rule.kind === 'flat') return `${(rule.flatRateBps / 100).toFixed(2).replace(/\.?0+$/, '')}% flat on paid sales`;
  return 'Tiered: ' + rule.tiers.map((t, i) =>
    `${(t.rateBps / 100)}%${i === 0 ? '' : ` above ${money(t.threshold)}`}`).join(' · ');
}

function TargetBar({ row, money }) {
  if (!row.target) return <small>No target set</small>;
  const pct = row.targetProgressPct ?? 0;
  return (
    <span className="commission-target" aria-label={`Target progress ${pct}%`}>
      <span className="commission-target-track">
        <i style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
      </span>
      <small>{money(row.collected)} of {money(row.target)} · {pct}%</small>
    </span>
  );
}

export function CommissionSettings({ req, money, user }) {
  const canManage = MANAGERS.includes(user?.role);
  const [people, setPeople] = useState([]);
  const [rules, setRules] = useState(null);
  const [msg, setMsg] = useState('');
  const [form, setForm] = useState({
    userId: '', kind: 'flat', flatRatePct: '5',
    tiersText: '0:2, 100000:5', activeFrom: today(), activeTo: '',
    targetUserId: '', targetMonth: thisMonth(), target: '',
  });
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const load = useCallback(async () => {
    const [p, r] = await Promise.all([
      req('/api/commissions/salespeople').catch(() => ({})),
      req('/api/commissions/rules').catch(() => ({})),
    ]);
    setPeople(p.salespeople || []);
    setRules(r.rules || []);
  }, [req]);
  useEffect(() => { load(); }, [load]);

  async function act(label, fn) {
    try { const m = await fn(); setMsg(m || `${label}: done`); await load(); }
    catch (e) { setMsg(`${label}: ${e?.message || 'failed'}`); }
  }

  const peopleSelect = (key, placeholder) => (
    <select value={form[key]} onChange={e => set(key, e.target.value)} aria-label={placeholder}>
      <option value="">{placeholder}</option>
      {people.map(p => <option key={p.id} value={p.id}>{p.name} ({p.role})</option>)}
    </select>
  );

  return (
    <section className="panel ops-panel">
      <div className="panel-heading"><div>
        <h2>Commissions &amp; sales targets</h2>
        <p>Per-salesperson commission on paid sales only — flat % or marginal tiers by monthly paid-sales thresholds (each tier rate applies to the slice above its threshold). Rules carry active dates and cannot overlap for one person.</p>
      </div></div>
      {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
      {canManage && <>
        <div className="ops-form">
          {peopleSelect('userId', 'Salesperson…')}
          <select value={form.kind} onChange={e => set('kind', e.target.value)} aria-label="Rule kind">
            <option value="flat">Flat %</option>
            <option value="tiered">Tiered by monthly paid sales</option>
          </select>
          {form.kind === 'flat'
            ? <input type="number" min="0" max="100" step="0.1" value={form.flatRatePct}
                onChange={e => set('flatRatePct', e.target.value)} placeholder="Rate %" aria-label="Flat rate percent" />
            : <input value={form.tiersText} onChange={e => set('tiersText', e.target.value)}
                placeholder="Tiers threshold:rate%, e.g. 0:2, 100000:5" aria-label="Tiers threshold colon rate percent" style={{ minWidth: 'min(240px,100%)' }} />}
          <label>From <input type="date" value={form.activeFrom} onChange={e => set('activeFrom', e.target.value)} /></label>
          <label>To (optional) <input type="date" value={form.activeTo} onChange={e => set('activeTo', e.target.value)} /></label>
          <button className="primary-action" onClick={() => act('Add rule', async () => {
            const tiers = form.tiersText.split(',').map(s => s.trim()).filter(Boolean).map(s => {
              const [threshold, ratePct] = s.split(':').map(x => Number(x.trim()));
              return { threshold, ratePct };
            });
            await req('/api/commissions/rules', { method: 'POST', body: JSON.stringify({
              userId: form.userId, kind: form.kind,
              flatRatePct: Number(form.flatRatePct || 0), tiers,
              activeFrom: form.activeFrom, activeTo: form.activeTo || null,
            }) });
            return 'Commission rule saved.';
          })}>Add commission rule</button>
        </div>
        <div className="ops-form">
          {peopleSelect('targetUserId', 'Target for…')}
          <input type="month" value={form.targetMonth} onChange={e => set('targetMonth', e.target.value)} aria-label="Target month" />
          <input type="number" min="0" step="0.01" value={form.target}
            onChange={e => set('target', e.target.value)} placeholder="Monthly paid-sales target" aria-label="Monthly target amount" />
          <button className="row-action" onClick={() => act('Set target', async () => {
            await req('/api/commissions/targets', { method: 'PUT', body: JSON.stringify({
              userId: form.targetUserId, month: form.targetMonth, target: Number(form.target || 0),
            }) });
            return 'Sales target saved.';
          })}>Set monthly target</button>
        </div>
      </>}
      {!rules ? <div className="list-skeleton" aria-label="Loading commission rules"><i /><i /></div> : rules.length ? rules.map(r => (
        <div className="record-row" key={r.id}>
          <span className="record-main">
            <b>{r.userName} — {ruleText(r, money)}</b>
            <small>{r.activeFrom} to {r.activeTo || 'open-ended'}</small>
          </span>
          {canManage && !r.activeTo && (
            <button className="row-action" onClick={() => act('End rule', async () => {
              await req(`/api/commissions/rules/${r.id}`, { method: 'PATCH', body: JSON.stringify({ activeTo: today() }) });
              return 'Rule ended today; add a new rule for the next period.';
            })}>End today</button>
          )}
          {canManage && (
            <button className="row-action" onClick={() => act('Delete rule', async () => {
              await req(`/api/commissions/rules/${r.id}`, { method: 'DELETE' });
              return 'Rule deleted.';
            })}>Delete</button>
          )}
        </div>
      )) : <p className="ops-msg" role="status" aria-live="polite">No commission rules yet. Add one above — until then paid sales earn no commission.</p>}
    </section>
  );
}

export default function Commissions({ req, money, user, t = x => x }) {
  const canManage = MANAGERS.includes(user?.role);
  const [month, setMonth] = useState(thisMonth());
  const [rows, setRows] = useState(null);
  const [payouts, setPayouts] = useState([]);
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    const [r, p] = await Promise.all([
      req(`/api/commissions/report?month=${month}`).catch(e => ({ _error: e.message })),
      req(`/api/commissions/payouts?month=${month}`).catch(() => ({})),
    ]);
    if (r._error) setMsg(r._error);
    setRows(r.rows || []);
    setPayouts(p.payouts || []);
  }, [req, month]);
  useEffect(() => { load(); }, [load]);

  async function act(label, fn) {
    try { const m = await fn(); setMsg(m || `${label}: done`); await load(); }
    catch (e) { setMsg(`${label}: ${e?.message || 'failed'}`); }
  }

  return (
    <div className="ops-grid">
      {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
      <section className="panel ops-panel">
        <div className="panel-heading"><div>
          <h2>{t('Commissions & sales targets')}</h2>
          <p>Leaderboard by collected (paid) sales. Commission is earned on paid money only — partial payments earn proportionally, refunds and credit notes reverse it. {canManage ? 'Approve pending commission to send it into that month’s payroll run, or mark it paid directly.' : 'You see only your own commission and target.'}</p>
        </div></div>
        <div className="ops-form">
          <label>Month <input type="month" value={month} onChange={e => setMonth(e.target.value || thisMonth())} /></label>
          <button className="row-action" onClick={load}>Refresh</button>
        </div>
        {!rows ? <div className="list-skeleton" aria-label="Loading commissions"><i /><i /><i /></div> : rows.length ? rows.map((r, i) => (
          <div className="record-row commission-row" key={r.userId}>
            <span className="pipeline-symbol">{i + 1}</span>
            <span className="record-main">
              <b>{r.name} <small>({r.role})</small></b>
              <small>
                Sales invoiced {money(r.invoicedSales)} ({r.invoiceCount}) · Collected {money(r.collected)} · {ruleText(r.rule, money)}
              </small>
              <small>
                Commission earned {money(r.commissionEarned)} · Paid {money(r.commissionPaid)}
                {r.commissionApproved ? ` · Approved for payroll ${money(r.commissionApproved)}` : ''}
                {r.commissionInPayroll ? ` · In payroll ${money(r.commissionInPayroll)}` : ''}
                {' '}· Pending <b>{money(r.commissionPending)}</b>
                {r.commissionPending < 0 ? ' (clawback — reversals exceeded earnings)' : ''}
              </small>
              <TargetBar row={r} money={money} />
            </span>
            {canManage && r.commissionPending > 0 && <>
              <button className="row-action" onClick={() => act('Approve commission', async () => {
                await req('/api/commissions/approve', { method: 'POST', body: JSON.stringify({ userId: r.userId, month }) });
                return `Approved ${money(r.commissionPending)} for ${r.name} — it will flow into the ${month} payroll run as an earning.`;
              })}>Approve for payroll</button>
              <button className="row-action" onClick={() => act('Mark paid', async () => {
                await req('/api/commissions/mark-paid', { method: 'POST', body: JSON.stringify({ userId: r.userId, month, method: 'bank' }) });
                return `Marked ${money(r.commissionPending)} commission paid to ${r.name}.`;
              })}>Mark paid</button>
            </>}
          </div>
        )) : <p className="ops-msg" role="status" aria-live="polite">No sales activity, targets or commission rules for {month} yet.</p>}
      </section>

      {payouts.length > 0 && (
        <section className="panel ops-panel">
          <div className="panel-heading"><div>
            <h2>Commission payouts — {month}</h2>
            <p>Approved payouts flow into payroll; in-payroll payouts are paid when that payroll run is paid.</p>
          </div></div>
          {payouts.map(p => (
            <div className="record-row" key={p.id}>
              <span className="record-main">
                <b>{p.name} — {money(p.amount)}</b>
                <small>{p.status.replaceAll('_', ' ')}{p.method ? ` · ${p.method}` : ''}{p.note ? ` · ${p.note}` : ''}</small>
              </span>
              {canManage && p.status === 'approved' && (
                <button className="row-action" onClick={() => act('Mark paid', async () => {
                  await req('/api/commissions/mark-paid', { method: 'POST', body: JSON.stringify({ payoutId: p.id, method: 'bank' }) });
                  return `Marked ${money(p.amount)} commission paid to ${p.name} (outside payroll).`;
                })}>Mark paid instead</button>
              )}
            </div>
          ))}
        </section>
      )}

      <CommissionSettings req={req} money={money} user={user} />
    </div>
  );
}

// Overview leaderboard widget (top collectors this month).
export function CommissionLeaderboard({ req, money, onOpen }) {
  const [rows, setRows] = useState(null);
  useEffect(() => {
    setRows(null); // never paint the previous company/branch leaderboard while refetching
    req(`/api/commissions/report?month=${thisMonth()}`)
      .then(d => setRows(d.leaderboard || []))
      .catch(() => setRows([]));
  }, [req]);
  if (!rows || !rows.length) return null;
  return (
    <section className="panel sf-dashboard-link commission-widget">
      <div>
        <div className="section-overline">SALES LEADERBOARD · {thisMonth()}</div>
        <h2>{rows[0].name} leads with {money(rows[0].collected)} collected</h2>
        <p>{rows.map(r => `${r.name}: ${money(r.collected)}${r.target ? ` (${r.targetProgressPct}% of target)` : ''} · commission ${money(r.commissionEarned)}`).join('  ·  ')}</p>
      </div>
      <span><button className="small-link" onClick={() => onOpen?.('Commissions')}>Commissions &amp; targets</button></span>
    </section>
  );
}
