// Phase Q4: salesperson commissions + monthly sales targets.
//
// Attribution: invoices/quotes carry salesperson_id (default = creator;
// a manager/admin/owner may assign someone else at creation or reassign
// later — POS sales included, quote conversion inherits the quote's
// salesperson, recurring/contract invoices default to their creator).
//
// Earning: commission is earned on PAID money only. A lazily-synced event
// ledger (commission_events) mirrors every payment (+), POS refund (−)
// and applied credit note (−, capped at money actually collected on that
// invoice) against the invoice's CURRENT salesperson, so a partial
// payment earns proportionally, a refund/credit reverses, and a manager
// reassignment moves the whole history. Sync is idempotent
// (UNIQUE company+kind+source) and runs before every report/payout/
// payroll read, so every payment path (invoice, POS, installment qist)
// is covered without hooking each endpoint.
//
// Math: per salesperson per month, earned = rule(month's net collected).
// Flat = rate% of collected. Tiered = MARGINAL brackets on the month's
// paid sales (like tax slabs): each tier's rate applies only to the
// slice of collected sales inside that tier. A negative month (refunds
// exceed collections) reverses at the first tier's / flat rate.
// Rules are per salesperson with active_from/active_to dates; the rule
// covering the month applies (latest start wins on overlap — overlaps
// are rejected at save time).
//
// Payouts: pending -> approved (queued for payroll) -> in_payroll (a
// payroll run picked it up as an earning line) -> paid (payroll paid),
// or pending/approved -> paid directly via mark-paid. Pending can go
// negative after a reversal: that is a clawback owed back, shown as-is.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from './db.js';
import { audit } from './phase-a.js';

const cents = n => Math.round(Number((Number(n) * 100).toFixed(6))); // 2dp money, float-safe
const MANAGER_ROLES = ['owner', 'admin', 'manager'];
const SELF_ROLES = ['sales', 'cashier'];
export const isCommissionManager = role => MANAGER_ROLES.includes(role);

// ---- pure math (exported for clarity; smoke proves it via the API) ----
export function normalizeTiers(tiers) {
  const clean = (Array.isArray(tiers) ? tiers : [])
    .map(t => ({ threshold: Math.max(0, Math.round(Number(t.threshold) || 0)), rateBps: Math.round(Number(t.rateBps) || 0) }))
    .filter(t => t.rateBps >= 0 && t.rateBps <= 10000)
    .sort((a, b) => a.threshold - b.threshold);
  // First bracket always starts at 0; later duplicate thresholds collapse.
  const out = [];
  for (const t of clean) {
    if (out.length && out[out.length - 1].threshold === t.threshold) out[out.length - 1] = t;
    else out.push(t);
  }
  if (!out.length || out[0].threshold !== 0) out.unshift({ threshold: 0, rateBps: out[0]?.rateBps || 0 });
  return out;
}

export function commissionFor(rule, collectedCents) {
  if (!rule) return 0;
  const collected = Math.round(Number(collectedCents) || 0);
  if (rule.kind !== 'tiered') return Math.round(collected * Number(rule.flat_rate_bps || 0) / 10000);
  const tiers = normalizeTiers(safeJson(rule.tiers_json, []));
  if (collected <= 0) return Math.round(collected * (tiers[0]?.rateBps || 0) / 10000);
  let earned = 0;
  for (let i = 0; i < tiers.length; i++) {
    const from = tiers[i].threshold;
    const to = i + 1 < tiers.length ? tiers[i + 1].threshold : Infinity;
    const slice = Math.min(collected, to) - from;
    if (slice > 0) earned += slice * tiers[i].rateBps / 10000;
  }
  return Math.round(earned);
}

function safeJson(s, fallback) { try { return JSON.parse(s || ''); } catch { return fallback; } }

export function publicRule(r) {
  return {
    id: r.id, userId: r.user_id, userName: r.user_name || '', role: r.role || '',
    kind: r.kind, flatRateBps: Number(r.flat_rate_bps || 0),
    tiers: normalizeTiers(safeJson(r.tiers_json, [])),
    activeFrom: r.active_from, activeTo: r.active_to || null,
    createdAt: r.created_at,
  };
}

// ---- event ledger sync ----
// Rebuilds the mirror for one company from payments/refunds/credits.
// Amounts for credit events are recomputed (cap depends on chronology);
// salesperson follows the invoice's current attribution.
export async function syncCommissionEvents(companyId) {
  const [payments, refunds, credits] = await Promise.all([
    db.execute({ sql: `SELECT p.id,p.invoice_id,p.amount,COALESCE(p.payment_date,date(p.created_at,'+3 hours')) AS event_date,
        p.created_at,COALESCE(i.salesperson_id,i.created_by,(SELECT m.user_id FROM memberships m WHERE m.company_id=i.company_id AND m.role='owner' AND m.is_active=1 LIMIT 1)) AS salesperson_id
      FROM payments p JOIN invoices i ON i.id=p.invoice_id AND i.company_id=p.company_id
      WHERE p.company_id=? AND i.status!='void'`, args: [companyId] }),
    db.execute({ sql: `SELECT r.id,r.invoice_id,r.amount,date(r.created_at,'+3 hours') AS event_date,r.created_at,
        COALESCE(i.salesperson_id,i.created_by,(SELECT m.user_id FROM memberships m WHERE m.company_id=i.company_id AND m.role='owner' AND m.is_active=1 LIMIT 1)) AS salesperson_id
      FROM pos_refunds r JOIN invoices i ON i.id=r.invoice_id AND i.company_id=r.company_id
      WHERE r.company_id=? AND i.status!='void'`, args: [companyId] }),
    db.execute({ sql: `SELECT c.id,c.invoice_id,c.amount,date(COALESCE(c.applied_at,c.created_at),'+3 hours') AS event_date,
        c.created_at,COALESCE(i.salesperson_id,i.created_by,(SELECT m.user_id FROM memberships m WHERE m.company_id=i.company_id AND m.role='owner' AND m.is_active=1 LIMIT 1)) AS salesperson_id
      FROM credit_notes c JOIN invoices i ON i.id=c.invoice_id AND i.company_id=c.company_id
      WHERE c.company_id=? AND c.status='applied' AND i.status!='void'`, args: [companyId] }),
  ]);
  // Credit reversal cap, chronological per invoice: a credit only
  // reverses commission on money actually collected before it (net of
  // earlier refunds and earlier credit reversals).
  const timeline = [
    ...payments.rows.map(r => ({ ...r, kind: 'payment', delta: Number(r.amount) })),
    ...refunds.rows.map(r => ({ ...r, kind: 'refund', delta: -Number(r.amount) })),
    ...credits.rows.map(r => ({ ...r, kind: 'credit', delta: 0, creditAmount: Number(r.amount) })),
  // created_at has second resolution: within the same second, order
  // payments -> refunds -> credits (collect, then reverse) instead of by
  // random UUID, which made the credit cap nondeterministic for a payment
  // and credit note created in the same second.
  ].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))
    || ({ payment: 0, refund: 1, credit: 2 }[a.kind] - { payment: 0, refund: 1, credit: 2 }[b.kind])
    || String(a.id).localeCompare(String(b.id)));
  const netByInvoice = new Map(), reversedByInvoice = new Map();
  for (const e of timeline) {
    const net = netByInvoice.get(e.invoice_id) || 0;
    if (e.kind === 'credit') {
      const already = reversedByInvoice.get(e.invoice_id) || 0;
      const reversal = Math.min(e.creditAmount, Math.max(0, net - already));
      e.delta = -reversal;
      reversedByInvoice.set(e.invoice_id, already + reversal);
    } else {
      netByInvoice.set(e.invoice_id, net + e.delta);
    }
  }
  const ops = timeline.filter(e => e.salesperson_id).map(e => ({
    sql: `INSERT INTO commission_events(id,company_id,salesperson_id,invoice_id,kind,source_id,collected_delta,event_date,month)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(company_id,kind,source_id) DO UPDATE SET salesperson_id=excluded.salesperson_id,
        collected_delta=excluded.collected_delta,event_date=excluded.event_date,month=excluded.month`,
    args: [randomUUID(), companyId, e.salesperson_id, e.invoice_id, e.kind, e.id, e.delta, e.event_date, String(e.event_date).slice(0, 7)],
  }));
  // Chunked batches keep one sync from becoming a giant write.
  for (let i = 0; i < ops.length; i += 200) await db.batch(ops.slice(i, i + 200), 'write');
  // Delete stale mirror rows whose source left the timeline (invoice
  // voided/deleted after payment): upsert-only sync kept the collected
  // amount in the report forever after a void.
  const live = new Set(timeline.map(e => `${e.kind}:${e.id}`));
  const existing = await db.execute({ sql: 'SELECT id,kind,source_id FROM commission_events WHERE company_id=?', args: [companyId] });
  const stale = existing.rows.filter(r => !live.has(`${r.kind}:${r.source_id}`)).map(r => r.id);
  for (let i = 0; i < stale.length; i += 200) {
    const chunk = stale.slice(i, i + 200);
    await db.execute({ sql: `DELETE FROM commission_events WHERE company_id=? AND id IN (${chunk.map(() => '?').join(',')})`,
      args: [companyId, ...chunk] });
  }
  return { events: ops.length, staleRemoved: stale.length };
}

// ---- report computation ----
async function ruleForMonth(companyId, userId, month) {
  const r = await db.execute({
    sql: `SELECT * FROM commission_rules WHERE company_id=? AND user_id=?
      AND active_from<=? AND (active_to IS NULL OR active_to>=?)
      ORDER BY active_from DESC,created_at DESC LIMIT 1`,
    args: [companyId, userId, `${month}-31`, `${month}-01`],
  });
  return r.rows[0] || null;
}

// One row per salesperson for a month. scopeUserId limits to self.
export async function commissionReport(companyId, month, scopeUserId = null) {
  await syncCommissionEvents(companyId);
  const [members, collected, sales, targets, payouts] = await Promise.all([
    // All memberships, not only active: a salesperson deactivated
    // mid-month still collected that month's sales, and filtering to
    // active members made their December sales vanish from the report
    // and leaderboard entirely. Activity filter below hides inactive
    // members with nothing in the month.
    db.execute({ sql: `SELECT m.user_id,u.name,m.role,m.is_active FROM memberships m JOIN users u ON u.id=m.user_id
      WHERE m.company_id=? ORDER BY u.name`, args: [companyId] }),
    db.execute({ sql: `SELECT salesperson_id,COALESCE(SUM(collected_delta),0) AS collected,COUNT(*) AS events
      FROM commission_events WHERE company_id=? AND month=? GROUP BY salesperson_id`, args: [companyId, month] }),
    // Invoiced sales attributed in the month (by invoice date), for context.
    db.execute({ sql: `SELECT COALESCE(salesperson_id,created_by) AS salesperson_id,
        COALESCE(SUM(total),0) AS invoiced,COUNT(*) AS invoices
      FROM invoices WHERE company_id=? AND status!='void' AND substr(date(created_at,'+3 hours'),1,7)=?
      GROUP BY COALESCE(salesperson_id,created_by)`, args: [companyId, month] }),
    db.execute({ sql: 'SELECT user_id,target_cents FROM sales_targets WHERE company_id=? AND month=?', args: [companyId, month] }),
    db.execute({ sql: `SELECT user_id,status,COALESCE(SUM(amount),0) AS total FROM commission_payouts
      WHERE company_id=? AND month=? GROUP BY user_id,status`, args: [companyId, month] }),
  ]);
  const collectedBy = Object.fromEntries(collected.rows.map(r => [r.salesperson_id, r]));
  const salesBy = Object.fromEntries(sales.rows.map(r => [r.salesperson_id, r]));
  const targetBy = Object.fromEntries(targets.rows.map(r => [r.user_id, Number(r.target_cents)]));
  const payoutBy = {};
  for (const p of payouts.rows) (payoutBy[p.user_id] ||= {})[p.status] = Number(p.total);
  // Activity attributed to someone no longer a member at all (removed
  // from the company) still belongs in the month: synthesize a row.
  const memberIds = new Set(members.rows.map(m => m.user_id));
  const extraIds = [...new Set([...Object.keys(collectedBy), ...Object.keys(salesBy),
    ...Object.keys(targetBy), ...Object.keys(payoutBy)])]
    .filter(id => id && id !== 'null' && !memberIds.has(id));
  const people = [...members.rows];
  for (const id of extraIds) {
    const u = (await db.execute({ sql: 'SELECT name FROM users WHERE id=?', args: [id] })).rows[0];
    people.push({ user_id: id, name: u?.name || 'Former salesperson', role: 'sales', is_active: 0 });
  }
  const rows = [];
  for (const m of people) {
    if (scopeUserId && m.user_id !== scopeUserId) continue;
    const rule = await ruleForMonth(companyId, m.user_id, month);
    const collectedCents = Number(collectedBy[m.user_id]?.collected || 0);
    const hasActivity = collectedBy[m.user_id] || salesBy[m.user_id] || targetBy[m.user_id] || payoutBy[m.user_id] || rule;
    if (!hasActivity && !scopeUserId) continue;
    const earned = commissionFor(rule, collectedCents);
    const pay = payoutBy[m.user_id] || {};
    const paid = pay.paid || 0, approved = pay.approved || 0, inPayroll = pay.in_payroll || 0;
    const target = targetBy[m.user_id] || 0;
    rows.push({
      userId: m.user_id, name: m.name, role: m.role, month, active: Number(m.is_active ?? 1) === 1,
      invoicedSales: Number(salesBy[m.user_id]?.invoiced || 0),
      invoiceCount: Number(salesBy[m.user_id]?.invoices || 0),
      collected: collectedCents,
      rule: rule ? publicRule({ ...rule, user_name: m.name, role: m.role }) : null,
      commissionEarned: earned,
      commissionPaid: paid,
      commissionApproved: approved,
      commissionInPayroll: inPayroll,
      commissionPending: earned - paid - approved - inPayroll,
      target,
      targetProgressPct: target > 0 ? Math.round(collectedCents / target * 1000) / 10 : null,
    });
  }
  rows.sort((a, b) => b.collected - a.collected || b.commissionEarned - a.commissionEarned);
  return rows;
}

// Approved commission for a payroll month, keyed by user — consumed by
// the payroll run builder (phase-c) as an earning line.
export async function approvedCommissionForPayroll(companyId, month) {
  await syncCommissionEvents(companyId);
  const r = await db.execute({
    sql: `SELECT id,user_id,amount FROM commission_payouts
      WHERE company_id=? AND month=? AND status='approved' ORDER BY created_at`,
    args: [companyId, month],
  });
  const byUser = {};
  for (const row of r.rows) (byUser[row.user_id] ||= { total: 0, payoutIds: [] }).total += Number(row.amount),
    byUser[row.user_id].payoutIds.push(row.id);
  return byUser;
}

export async function markCommissionInPayroll(companyId, payoutIds, payrollRunId) {
  if (!payoutIds?.length) return;
  await db.batch(payoutIds.map(id => ({
    sql: `UPDATE commission_payouts SET status='in_payroll',payroll_run_id=?,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND company_id=? AND status='approved'`,
    args: [payrollRunId, id, companyId],
  })), 'write');
}

export async function markPayrollCommissionPaid(companyId, payrollRunId) {
  await db.execute({
    sql: `UPDATE commission_payouts SET status='paid',paid_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
      WHERE company_id=? AND payroll_run_id=? AND status='in_payroll'`,
    args: [companyId, payrollRunId],
  });
}

// Validate a requested salesperson for a new document. Returns the user
// id to store, or throws {status}. Non-managers may only attribute to
// themselves; default is always the creator.
export async function resolveSalesperson(identity, requestedId) {
  if (!requestedId || requestedId === identity.sub) {
    if (identity.sub) return identity.sub;
    // System-generated invoices (storefront online orders, schedules
    // whose creator left) have no creator: attribute to the company
    // owner instead of NULL, or their paid sales never reach the
    // commission report/leaderboard.
    const owner = (await db.execute({
      sql: "SELECT user_id FROM memberships WHERE company_id=? AND role='owner' AND is_active=1 LIMIT 1",
      args: [identity.companyId],
    })).rows[0];
    return owner?.user_id || null;
  }
  if (!isCommissionManager(identity.role)) {
    throw Object.assign(new Error('Only a manager can assign a sale to another salesperson.'), { status: 403 });
  }
  const r = await db.execute({
    sql: 'SELECT user_id FROM memberships WHERE company_id=? AND user_id=? AND is_active=1',
    args: [identity.companyId, requestedId],
  });
  if (!r.rows.length) throw Object.assign(new Error('Choose a salesperson from this workspace.'), { status: 400 });
  return requestedId;
}

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Choose a month (YYYY-MM).');
const ruleSchema = z.object({
  userId: z.string().uuid(),
  kind: z.enum(['flat', 'tiered']).default('flat'),
  flatRatePct: z.number().min(0).max(100).optional(),
  tiers: z.array(z.object({
    threshold: z.number().min(0).max(1e9),
    ratePct: z.number().min(0).max(100),
  })).max(10).optional(),
  activeFrom: z.string().date(),
  activeTo: z.string().date().nullable().optional(),
}).refine(d => !d.activeTo || d.activeTo >= d.activeFrom, { message: 'Active-to must be on or after active-from.' })
  .refine(d => d.kind !== 'tiered' || (d.tiers && d.tiers.length >= 1), { message: 'Add at least one tier.' });

export function registerCommissions(app, H) {
  const { auth, permit, branchClause } = H;
  const wrap = fn => async (req, res) => {
    try { await fn(req, res); } catch (e) {
      console.error('commissions failed', req.path, e);
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' });
    }
  };
  const managers = permit(...MANAGER_ROLES);
  // Sales/cashier see only their own row; manager/admin/owner see all.
  // Accountant/HR get the full report read-only (payroll context).
  const scopeFor = identity =>
    SELF_ROLES.includes(identity.role) ? identity.sub : null;
  const canRead = permit(...MANAGER_ROLES, ...SELF_ROLES, 'accountant', 'hr');
  const monthOf = req => {
    const m = String(req.query.month || new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Riyadh',year:'numeric',month:'2-digit'}).format(new Date()).slice(0,7));
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(m) ? m : null;
  };

  app.get('/api/commissions/salespeople', auth, canRead, wrap(async (req, res) => {
    const scope = scopeFor(req.identity);
    const r = await db.execute({
      sql: `SELECT m.user_id AS id,u.name,m.role FROM memberships m JOIN users u ON u.id=m.user_id
        WHERE m.company_id=? AND m.is_active=1 ${scope ? 'AND m.user_id=?' : ''} ORDER BY u.name`,
      args: scope ? [req.identity.companyId, scope] : [req.identity.companyId],
    });
    res.json({ salespeople: r.rows });
  }));

  app.get('/api/commissions/report', auth, canRead, wrap(async (req, res) => {
    const month = monthOf(req);
    if (!month) return res.status(400).json({ error: 'Choose a month (YYYY-MM).' });
    const rows = await commissionReport(req.identity.companyId, month, scopeFor(req.identity));
    res.json({ month, rows, leaderboard: rows.slice(0, 5) });
  }));

  app.get('/api/commissions/rules', auth, canRead, wrap(async (req, res) => {
    const scope = scopeFor(req.identity);
    const r = await db.execute({
      sql: `SELECT r.*,u.name AS user_name,m.role FROM commission_rules r
        JOIN users u ON u.id=r.user_id
        LEFT JOIN memberships m ON m.company_id=r.company_id AND m.user_id=r.user_id
        WHERE r.company_id=? ${scope ? 'AND r.user_id=?' : ''} ORDER BY u.name,r.active_from DESC`,
      args: scope ? [req.identity.companyId, scope] : [req.identity.companyId],
    });
    res.json({ rules: r.rows.map(publicRule) });
  }));

  app.post('/api/commissions/rules', auth, managers, wrap(async (req, res) => {
    const p = ruleSchema.safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the commission rule.' });
    const d = p.data;
    const member = await db.execute({
      sql: 'SELECT user_id FROM memberships WHERE company_id=? AND user_id=? AND is_active=1',
      args: [req.identity.companyId, d.userId],
    });
    if (!member.rows.length) return res.status(400).json({ error: 'Choose a salesperson from this workspace.' });
    const overlap = await db.execute({
      sql: `SELECT id,active_from,active_to FROM commission_rules WHERE company_id=? AND user_id=?
        AND active_from<=COALESCE(?, '9999-12-31') AND COALESCE(active_to,'9999-12-31')>=? LIMIT 1`,
      args: [req.identity.companyId, d.userId, d.activeTo || null, d.activeFrom],
    });
    if (overlap.rows.length) {
      return res.status(409).json({
        error: `This salesperson already has a rule covering that period (${overlap.rows[0].active_from} to ${overlap.rows[0].active_to || 'open-ended'}). End that rule first or pick non-overlapping dates.`,
      });
    }
    const tiers = d.kind === 'tiered'
      ? normalizeTiers(d.tiers.map(t => ({ threshold: cents(t.threshold), rateBps: Math.round(t.ratePct * 100) })))
      : [];
    const id = randomUUID();
    await db.execute({
      sql: `INSERT INTO commission_rules(id,company_id,user_id,kind,flat_rate_bps,tiers_json,active_from,active_to,created_by)
        VALUES(?,?,?,?,?,?,?,?,?)`,
      args: [id, req.identity.companyId, d.userId, d.kind,
        Math.round((d.flatRatePct || 0) * 100), JSON.stringify(tiers),
        d.activeFrom, d.activeTo || null, req.identity.sub],
    });
    await audit(req.identity, 'commission_rule_created', 'commission_rules', id,
      `user=${d.userId} kind=${d.kind} from=${d.activeFrom} to=${d.activeTo || 'open'}`);
    const row = (await db.execute({
      sql: `SELECT r.*,u.name AS user_name,m.role FROM commission_rules r JOIN users u ON u.id=r.user_id
        LEFT JOIN memberships m ON m.company_id=r.company_id AND m.user_id=r.user_id WHERE r.id=?`,
      args: [id],
    })).rows[0];
    res.status(201).json({ rule: publicRule(row) });
  }));

  app.patch('/api/commissions/rules/:id', auth, managers, wrap(async (req, res) => {
    const p = z.object({ activeTo: z.string().date().nullable() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Choose an end date.' });
    const cur = (await db.execute({
      sql: 'SELECT * FROM commission_rules WHERE id=? AND company_id=?',
      args: [req.params.id, req.identity.companyId],
    })).rows[0];
    if (!cur) return res.status(404).json({ error: 'Commission rule not found.' });
    if (p.data.activeTo && p.data.activeTo < cur.active_from) {
      return res.status(400).json({ error: 'End date cannot be before the rule starts.' });
    }
    await db.execute({
      sql: 'UPDATE commission_rules SET active_to=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?',
      args: [p.data.activeTo, req.params.id, req.identity.companyId],
    });
    await audit(req.identity, 'commission_rule_ended', 'commission_rules', req.params.id, `activeTo=${p.data.activeTo || 'open'}`);
    res.json({ ok: true });
  }));

  app.delete('/api/commissions/rules/:id', auth, managers, wrap(async (req, res) => {
    const r = await db.execute({
      sql: 'DELETE FROM commission_rules WHERE id=? AND company_id=?',
      args: [req.params.id, req.identity.companyId],
    });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Commission rule not found.' });
    await audit(req.identity, 'commission_rule_deleted', 'commission_rules', req.params.id, '');
    res.json({ ok: true });
  }));

  app.get('/api/commissions/targets', auth, canRead, wrap(async (req, res) => {
    const month = monthOf(req);
    if (!month) return res.status(400).json({ error: 'Choose a month (YYYY-MM).' });
    const scope = scopeFor(req.identity);
    const r = await db.execute({
      sql: `SELECT t.user_id,t.month,t.target_cents,u.name FROM sales_targets t JOIN users u ON u.id=t.user_id
        WHERE t.company_id=? AND t.month=? ${scope ? 'AND t.user_id=?' : ''} ORDER BY u.name`,
      args: scope ? [req.identity.companyId, month, scope] : [req.identity.companyId, month],
    });
    res.json({ month, targets: r.rows.map(x => ({ userId: x.user_id, name: x.name, month: x.month, target: Number(x.target_cents) })) });
  }));

  app.put('/api/commissions/targets', auth, managers, wrap(async (req, res) => {
    const p = z.object({
      userId: z.string().uuid(), month: monthSchema,
      target: z.number().min(0).max(1e9),
    }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the target.' });
    const member = await db.execute({
      sql: 'SELECT user_id FROM memberships WHERE company_id=? AND user_id=? AND is_active=1',
      args: [req.identity.companyId, p.data.userId],
    });
    if (!member.rows.length) return res.status(400).json({ error: 'Choose a salesperson from this workspace.' });
    await db.execute({
      sql: `INSERT INTO sales_targets(id,company_id,user_id,month,target_cents,created_by) VALUES(?,?,?,?,?,?)
        ON CONFLICT(company_id,user_id,month) DO UPDATE SET target_cents=excluded.target_cents,updated_at=CURRENT_TIMESTAMP`,
      args: [randomUUID(), req.identity.companyId, p.data.userId, p.data.month, cents(p.data.target), req.identity.sub],
    });
    await audit(req.identity, 'sales_target_set', 'sales_targets', p.data.userId,
      `month=${p.data.month} target=${cents(p.data.target)}`);
    res.json({ ok: true, target: { userId: p.data.userId, month: p.data.month, target: cents(p.data.target) } });
  }));

  // Approve pending commission so the next payroll run for that month
  // carries it as an earning line. Amount defaults to full pending.
  app.post('/api/commissions/approve', auth, managers, wrap(async (req, res) => {
    const p = z.object({
      userId: z.string().uuid(), month: monthSchema,
      amount: z.number().positive().max(1e9).optional(),
    }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the approval.' });
    const rows = await commissionReport(req.identity.companyId, p.data.month, p.data.userId);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Salesperson not found in this workspace.' });
    const amount = p.data.amount !== undefined ? cents(p.data.amount) : row.commissionPending;
    if (amount <= 0) return res.status(400).json({ error: 'No pending commission to approve for that month.' });
    if (amount > row.commissionPending) {
      return res.status(400).json({ error: `Amount is more than the pending commission (${(row.commissionPending / 100).toFixed(2)} pending).` });
    }
    const id = randomUUID();
    await db.execute({
      sql: `INSERT INTO commission_payouts(id,company_id,user_id,month,amount,status,approved_by)
        VALUES(?,?,?,?,?,'approved',?)`,
      args: [id, req.identity.companyId, p.data.userId, p.data.month, amount, req.identity.sub],
    });
    await audit(req.identity, 'commission_approved', 'commission_payouts', id,
      `user=${p.data.userId} month=${p.data.month} amount=${amount}`);
    res.status(201).json({ payout: { id, userId: p.data.userId, month: p.data.month, amount, status: 'approved' } });
  }));

  // Mark commission paid outside payroll (cash/bank). With payoutId it
  // settles an approved payout directly; otherwise it pays from pending.
  app.post('/api/commissions/mark-paid', auth, managers, wrap(async (req, res) => {
    const p = z.object({
      userId: z.string().uuid().optional(), month: monthSchema.optional(),
      amount: z.number().positive().max(1e9).optional(),
      payoutId: z.string().uuid().optional(),
      method: z.enum(['cash', 'bank', 'other']).default('bank'),
      note: z.string().trim().max(400).optional(),
    }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the payment.' });
    if (p.data.payoutId) {
      const cur = (await db.execute({
        sql: 'SELECT * FROM commission_payouts WHERE id=? AND company_id=?',
        args: [p.data.payoutId, req.identity.companyId],
      })).rows[0];
      if (!cur) return res.status(404).json({ error: 'Commission payout not found.' });
      if (cur.status === 'paid') return res.status(409).json({ error: 'That commission is already paid.' });
      if (cur.status === 'in_payroll') return res.status(409).json({ error: 'That commission is already in a payroll run; pay it through payroll.' });
      await db.execute({
        sql: `UPDATE commission_payouts SET status='paid',method=?,note=?,paid_at=CURRENT_TIMESTAMP,
          approved_by=COALESCE(approved_by,?),updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`,
        args: [p.data.method, p.data.note || '', req.identity.sub, p.data.payoutId, req.identity.companyId],
      });
      await audit(req.identity, 'commission_paid', 'commission_payouts', p.data.payoutId,
        `user=${cur.user_id} month=${cur.month} amount=${cur.amount} method=${p.data.method}`);
      return res.json({ payout: { id: cur.id, userId: cur.user_id, month: cur.month, amount: Number(cur.amount), status: 'paid', method: p.data.method } });
    }
    if (!p.data.userId || !p.data.month) return res.status(400).json({ error: 'Choose a salesperson and month.' });
    const rows = await commissionReport(req.identity.companyId, p.data.month, p.data.userId);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Salesperson not found in this workspace.' });
    const amount = p.data.amount !== undefined ? cents(p.data.amount) : row.commissionPending;
    if (amount <= 0) return res.status(400).json({ error: 'No pending commission to pay for that month.' });
    if (amount > row.commissionPending) {
      return res.status(400).json({ error: `Amount is more than the pending commission (${(row.commissionPending / 100).toFixed(2)} pending). Approve it first if it should go through payroll.` });
    }
    const id = randomUUID();
    await db.execute({
      sql: `INSERT INTO commission_payouts(id,company_id,user_id,month,amount,status,method,note,approved_by,paid_at)
        VALUES(?,?,?,?,?,'paid',?,?,?,CURRENT_TIMESTAMP)`,
      args: [id, req.identity.companyId, p.data.userId, p.data.month, amount, p.data.method, p.data.note || '', req.identity.sub],
    });
    await audit(req.identity, 'commission_paid', 'commission_payouts', id,
      `user=${p.data.userId} month=${p.data.month} amount=${amount} method=${p.data.method}`);
    res.status(201).json({ payout: { id, userId: p.data.userId, month: p.data.month, amount, status: 'paid', method: p.data.method } });
  }));

  app.get('/api/commissions/payouts', auth, canRead, wrap(async (req, res) => {
    const month = monthOf(req);
    if (!month) return res.status(400).json({ error: 'Choose a month (YYYY-MM).' });
    const scope = scopeFor(req.identity);
    const r = await db.execute({
      sql: `SELECT p.*,u.name AS user_name FROM commission_payouts p JOIN users u ON u.id=p.user_id
        WHERE p.company_id=? AND p.month=? ${scope ? 'AND p.user_id=?' : ''} ORDER BY p.created_at DESC`,
      args: scope ? [req.identity.companyId, month, scope] : [req.identity.companyId, month],
    });
    res.json({
      month,
      payouts: r.rows.map(x => ({
        id: x.id, userId: x.user_id, name: x.user_name, month: x.month,
        amount: Number(x.amount), status: x.status, method: x.method || '',
        note: x.note || '', payrollRunId: x.payroll_run_id || null,
        paidAt: x.paid_at, createdAt: x.created_at,
      })),
    });
  }));

  // Manager reassignment of attribution (invoice incl. POS, or quote).
  for (const [route, table, label] of [['invoices', 'invoices', 'Invoice'], ['quotes', 'quotes', 'Quote']]) {
    app.patch(`/api/${route}/:id/salesperson`, auth, managers, wrap(async (req, res) => {
      const p = z.object({ salespersonId: z.string().uuid() }).safeParse(req.body);
      if (!p.success) return res.status(400).json({ error: 'Choose a salesperson.' });
      const scope = branchClause(req.identity);
      const found = await db.execute({
        sql: `SELECT id FROM ${table} WHERE id=? AND company_id=?${scope.sql}`,
        args: [req.params.id, req.identity.companyId, ...scope.args],
      });
      if (!found.rows.length) return res.status(404).json({ error: `${label} not found in this workspace.` });
      const salespersonId = await resolveSalesperson(req.identity, p.data.salespersonId);
      const r = await db.execute({
        sql: `UPDATE ${table} SET salesperson_id=? WHERE id=? AND company_id=?${scope.sql}`,
        args: [salespersonId, req.params.id, req.identity.companyId, ...scope.args],
      });
      if (!r.rowsAffected) return res.status(404).json({ error: `${label} not found in this workspace.` });
      await syncCommissionEvents(req.identity.companyId);
      await audit(req.identity, 'salesperson_reassigned', table, req.params.id, `salesperson=${salespersonId}`);
      res.json({ ok: true, salespersonId });
    }));
  }
}
