// Phase B: Stage 3 modules 3 (contracts), 5 (rentals/bookings),
// 8 (campaigns), 9 (follow-up automation), 20 (projects/tasks/timesheets),
// 21 (helpdesk) + per-company module activation toggles.
// All routes tenant-scoped; branch-scoped where the record carries a branch.
// Sending is enqueue-only (delivery_queue pending_provider) until a provider
// is connected — nothing here sends real email/SMS/WhatsApp.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from './db.js';
import { notify, notifyRoles, audit } from './phase-a.js';
import { MODULES, moduleEnabled, effectiveModules, LANDING_VIEW, invalidatePermissions } from './permissions.js';
export { MODULES, moduleEnabled };

const cents = n => Math.round(Number((Number(n) * 100).toFixed(6))); // 2dp money, float-safe
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (dateStr, days) => { const d = new Date(`${dateStr}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
function addCycle(dateStr, cycle, anchorDay = null) {
  // Month-end anchor clamp: 31 Jan monthly -> 28/29 Feb -> 31 Mar (the
  // anchor day is preserved, clamped to each month's length), never
  // overflowing into the next month (31 Jan + 1 month != 3 Mar).
  const months = cycle === 'monthly' ? 1 : cycle === 'quarterly' ? 3 : 12;
  const [y, m] = dateStr.split('-').map(Number);
  const anchor = anchorDay || Number(dateStr.slice(8, 10));
  const total = (y * 12 + (m - 1)) + months;
  const ny = Math.floor(total / 12), nm = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const day = Math.min(anchor, lastDay);
  return `${ny}-${String(nm).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
const merge = (tpl, vars) => String(tpl || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => vars[k] ?? '');


export function registerPhaseB(app, H) {
  const { auth, permit, branchClause, createDocument, numberFor } = H;
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { console.error('phase-b failed', req.path, e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' }); } };
  const err = (status, message) => Object.assign(new Error(message), { status });
  const guard = key => async (req, res, next) => {
    try { if (await moduleEnabled(req.identity.companyId, key)) return next();
      return res.status(403).json({ error: 'This module is turned off for your company. An admin can enable it in Settings.' });
    } catch (e) { console.error('module guard failed', e); return res.status(503).json({ error: 'Access check failed. Please try again in a moment.' }); }
  };
  const writers = permit('owner', 'admin', 'manager', 'sales', 'member');
  const managers = permit('owner', 'admin', 'manager');
  async function contactOk(identity, id) {
    if (!id) return true;
    const scope = branchClause(identity);
    const r = await db.execute({ sql: `SELECT id FROM contacts WHERE id=? AND company_id=?${scope.sql}`, args: [id, identity.companyId, ...scope.args] });
    return !!r.rows.length;
  }
  async function memberOk(companyId, id) {
    if (!id) return true;
    const r = await db.execute({ sql: 'SELECT user_id FROM memberships WHERE company_id=? AND user_id=?', args: [companyId, id] });
    return !!r.rows.length;
  }
  async function queueDelivery(identity, { channel, recipient, subject = '', body, kind, referenceId = null, campaignId = null, contactId = null, dedupeKey = null }) {
    const r = await db.execute({ sql: `INSERT OR IGNORE INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,reference_id,campaign_id,contact_id,dedupe_key,status,created_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending_provider',?)`,
      args: [randomUUID(), identity.companyId, channel, recipient || '', subject, body, kind, referenceId, campaignId, contactId, dedupeKey, identity.sub] });
    return r.rowsAffected > 0;
  }

  // ---------- module activation ----------
  // Effective modules for THIS user: company toggle AND role permission.
  app.get('/api/modules', auth, wrap(async (req, res) => {
    res.json({ role: req.identity.role, landingView: LANDING_VIEW[req.identity.role] || 'Overview',
      modules: await effectiveModules(req.identity.companyId, req.identity.role) });
  }));
  app.put('/api/modules', auth, permit('owner', 'admin'), wrap(async (req, res) => {
    const p = z.object({ modules: z.array(z.object({ key: z.string().max(40), enabled: z.boolean() })).max(40) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Send the module list to save.' });
    const known = new Set(MODULES.map(([k]) => k));
    const ops = p.data.modules.filter(m => known.has(m.key)).map(m => ({
      sql: `INSERT INTO company_modules(company_id,module_key,enabled,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP)
            ON CONFLICT(company_id,module_key) DO UPDATE SET enabled=excluded.enabled,updated_at=CURRENT_TIMESTAMP`,
      args: [req.identity.companyId, m.key, m.enabled ? 1 : 0] }));
    if (ops.length) await db.batch(ops, 'write');
    invalidatePermissions(req.identity.companyId);
    await audit(req.identity, 'modules_updated', 'company_modules', req.identity.companyId,
      p.data.modules.filter(m => known.has(m.key)).map(m => `${m.key}=${m.enabled ? 'on' : 'off'}`).join(' '));
    // Return the EFFECTIVE list (enabled + view + edit) so the client's
    // navigation updates immediately and correctly after a toggle.
    res.json({ modules: await effectiveModules(req.identity.companyId, req.identity.role) });
  }));

  // ---------- Module 3: recurring contracts & renewals ----------
  const contractRow = r => ({ ...r, amount: Number(r.amount), tax_rate_bps: Number(r.tax_rate_bps), lines: JSON.parse(r.lines_json || '[]') });
  app.get('/api/contracts', auth, guard('contracts'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'c.');
    const r = await db.execute({ sql: `SELECT c.*,ct.name AS contact_name FROM contracts c LEFT JOIN contacts ct ON ct.id=c.contact_id AND ct.company_id=c.company_id
      WHERE c.company_id=?${scope.sql} ORDER BY c.next_billing_date LIMIT 300`, args: [req.identity.companyId, ...scope.args] });
    res.json({ contracts: r.rows.map(contractRow) });
  }));
  app.get('/api/contracts/renewals', auth, guard('contracts'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'c.');
    const r = await db.execute({ sql: `SELECT c.*,ct.name AS contact_name FROM contracts c LEFT JOIN contacts ct ON ct.id=c.contact_id AND ct.company_id=c.company_id
      WHERE c.company_id=? AND c.status='active' AND c.renewal_date IS NOT NULL AND c.renewal_date<=date('now','+30 days')${scope.sql}
      ORDER BY c.renewal_date LIMIT 100`, args: [req.identity.companyId, ...scope.args] });
    res.json({ renewals: r.rows.map(contractRow) });
  }));
  app.post('/api/contracts', auth, guard('contracts'), writers, wrap(async (req, res) => {
    const p = z.object({ contactId: z.string().uuid().nullable().optional(), title: z.string().trim().min(2).max(180),
      cycle: z.enum(['monthly', 'quarterly', 'yearly']).default('monthly'), amount: z.number().nonnegative().max(1e8),
      taxRateBps: z.number().int().min(0).max(10000).optional(), startDate: z.string().date(),
      nextBillingDate: z.string().date().optional(), renewalDate: z.string().date().nullable().optional(),
      lines: z.array(z.object({ description: z.string().trim().min(1).max(200), quantity: z.number().positive().max(100000), productId: z.string().uuid().nullable().optional(),
        unitPrice: z.number().nonnegative().max(1e8) })).max(50).optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the contract details.' });
    if (!await contactOk(req.identity, p.data.contactId)) return res.status(400).json({ error: 'Choose a customer from this workspace.' });
    const d = p.data, id = randomUUID(), number = await numberFor(req.identity.companyId, 'contracts', 'CON');
    const lines = d.lines?.length ? d.lines : [{ description: d.title, quantity: 1, unitPrice: d.amount }];
    await db.execute({ sql: `INSERT INTO contracts(id,company_id,branch_id,contact_id,number,title,cycle,amount,tax_rate_bps,tax_rate_explicit,lines_json,status,start_date,next_billing_date,renewal_date,created_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?)`,
      args: [id, req.identity.companyId, req.identity.branchId || null, d.contactId || null, number, d.title, d.cycle,
        cents(d.amount), d.taxRateBps ?? 0, d.taxRateBps !== undefined ? 1 : 0, JSON.stringify(lines), d.startDate, d.nextBillingDate || d.startDate,
        d.renewalDate || addCycle(d.startDate, 'yearly'), req.identity.sub] });
    await audit(req.identity, 'contract_created', 'contracts', id, `${number} ${d.cycle} amount=${cents(d.amount)}`);
    const r = await db.execute({ sql: 'SELECT * FROM contracts WHERE id=?', args: [id] });
    res.status(201).json({ contract: contractRow(r.rows[0]) });
  }));
  for (const [action, status] of [['pause', 'paused'], ['resume', 'active'], ['cancel', 'cancelled']]) {
    app.post(`/api/contracts/:id/${action}`, auth, guard('contracts'), managers, wrap(async (req, res) => {
      const scope = branchClause(req.identity);
      const r = await db.execute({ sql: `UPDATE contracts SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?${scope.sql}`,
        args: [status, req.params.id, req.identity.companyId, ...scope.args] });
      if (!r.rowsAffected) return res.status(404).json({ error: 'Contract not found.' });
      await audit(req.identity, `contract_${action}`, 'contracts', req.params.id, '');
      const row = await db.execute({ sql: 'SELECT * FROM contracts WHERE id=?', args: [req.params.id] });
      res.json({ contract: contractRow(row.rows[0]) });
    }));
  }
  app.post('/api/contracts/:id/renew', auth, guard('contracts'), managers, wrap(async (req, res) => {
    const p = z.object({ renewalDate: z.string().date().optional() }).safeParse(req.body || {});
    const scope = branchClause(req.identity);
    const cur = await db.execute({ sql: `SELECT * FROM contracts WHERE id=? AND company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] });
    if (!cur.rows.length) return res.status(404).json({ error: 'Contract not found.' });
    const next = p.data?.renewalDate || addCycle(cur.rows[0].renewal_date || today(), 'yearly');
    await db.execute({ sql: `UPDATE contracts SET status='active',renewal_date=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`,
      args: [next, req.params.id, req.identity.companyId] });
    await audit(req.identity, 'contract_renewed', 'contracts', req.params.id, `renewal=${next}`);
    const row = await db.execute({ sql: 'SELECT * FROM contracts WHERE id=?', args: [req.params.id] });
    res.json({ contract: contractRow(row.rows[0]) });
  }));
  app.post('/api/contracts/run-billing', auth, guard('contracts'), permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const p = z.object({ asOf: z.string().date().optional() }).safeParse(req.body || {});
    const asOf = p.data?.asOf || today();
    const scope = branchClause(req.identity, 'c.');
    const due = await db.execute({ sql: `SELECT c.*,ct.name AS contact_name,ct.email AS contact_email,ct.email_opt_out AS contact_email_opt_out FROM contracts c
      LEFT JOIN contacts ct ON ct.id=c.contact_id AND ct.company_id=c.company_id
      WHERE c.company_id=? AND c.status='active' AND c.next_billing_date<=?${scope.sql} ORDER BY c.next_billing_date LIMIT 200`,
      args: [req.identity.companyId, asOf, ...scope.args] });
    const billed = []; let skipped = 0;
    for (const c of due.rows) {
      // Catch up every elapsed period, but each period bills at most once:
      // contract_billing_runs has UNIQUE(company,contract,period).
      let periodStart = c.next_billing_date, guardCount = 0;
      const anchorDay = Number(String(c.next_billing_date).slice(8, 10)) || null;
      while (periodStart <= asOf && guardCount++ < 60) {
        const period = `${periodStart}:${c.cycle}`;
        const claim = await db.execute({ sql: 'INSERT OR IGNORE INTO contract_billing_runs(id,company_id,contract_id,period) VALUES(?,?,?,?)',
          args: [randomUUID(), req.identity.companyId, c.id, period] });
        if (!claim.rowsAffected) { skipped++; }
        else {
          // Contract tax rate 0 = use the company default (ZATCA 15% when
          // enabled); an explicit contract rate overrides it per line.
          const lines = JSON.parse(c.lines_json || '[]').map(l => ({ description: l.description, quantity: l.quantity, productId: l.productId || null,
            unitPrice: l.unitPrice, ...(Number(c.tax_rate_explicit) === 1 || Number(c.tax_rate_bps) > 0 ? { taxRateBps: Number(c.tax_rate_bps) } : {}) }));
          const invoice = await createDocument('invoice', { ...req.identity, branchId: c.branch_id || req.identity.branchId || null },
            { contactId: c.contact_id, discount: 0, dueDate: addDays(periodStart, 14), lines });
          await db.execute({ sql: 'UPDATE contract_billing_runs SET invoice_id=? WHERE company_id=? AND contract_id=? AND period=?',
            args: [invoice.id, req.identity.companyId, c.id, period] });
          billed.push({ contractId: c.id, contractNumber: c.number, invoiceId: invoice.id, invoiceNumber: invoice.number, period });
          await audit(req.identity, 'contract_billed', 'contracts', c.id, `${c.number} period=${period} invoice=${invoice.number}`);
          // Opt-out honoured at enqueue (and again at send time in the
          // delivery worker): the invoice still bills, no email queues.
          if (c.contact_email && Number(c.contact_email_opt_out || 0) !== 1) await queueDelivery(req.identity, { channel: 'email', recipient: c.contact_email,
            subject: `Invoice ${invoice.number} for ${c.title}`,
            body: `Hello ${c.contact_name || 'customer'}, invoice ${invoice.number} for your ${c.cycle} contract "${c.title}" is ready.`,
            kind: 'contract_invoice', referenceId: invoice.id, contactId: c.contact_id, dedupeKey: `contract:${c.id}:${period}` });
        }
        periodStart = addCycle(periodStart, c.cycle, anchorDay);
      }
      await db.execute({ sql: 'UPDATE contracts SET next_billing_date=?,last_billed_period=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?',
        args: [periodStart, c.next_billing_date, c.id, req.identity.companyId] });
    }
    // Renewal reminders (next 30 days) into notifications + queue, deduped.
    const renewals = await db.execute({ sql: `SELECT c.*,ct.name AS contact_name,ct.email AS contact_email,ct.email_opt_out AS contact_email_opt_out FROM contracts c
      LEFT JOIN contacts ct ON ct.id=c.contact_id AND ct.company_id=c.company_id
      WHERE c.company_id=? AND c.status='active' AND c.renewal_date IS NOT NULL AND c.renewal_date<=date(?,'+30 days')${scope.sql}`,
      args: [req.identity.companyId, asOf, ...scope.args] });
    for (const c of renewals.rows) {
      await notifyRoles(req.identity.companyId, ['owner', 'admin', 'manager'], { kind: 'contract_renewal',
        title: `Contract ${c.number} renews ${c.renewal_date}`, body: c.title, linkView: 'Contracts',
        dedupeKey: `renewal:${c.id}:${c.renewal_date}`, branchId: c.branch_id });
      if (c.contact_email && Number(c.contact_email_opt_out || 0) !== 1) await queueDelivery(req.identity, { channel: 'email', recipient: c.contact_email,
        subject: `Your contract renews on ${c.renewal_date}`,
        body: `Hello ${c.contact_name || 'customer'}, your contract "${c.title}" renews on ${c.renewal_date}.`,
        kind: 'contract_renewal', referenceId: c.id, contactId: c.contact_id, dedupeKey: `renewal:${c.id}:${c.renewal_date}` });
    }
    res.json({ billed, skipped, renewalsDue: renewals.rows.length });
  }));

  // ---------- Module 5: rentals & bookings ----------
  app.get('/api/rentals/resources', auth, guard('rentals'), wrap(async (req, res) => {
    const scope = branchClause(req.identity);
    const r = await db.execute({ sql: `SELECT * FROM rentable_resources WHERE company_id=?${scope.sql} ORDER BY name LIMIT 300`,
      args: [req.identity.companyId, ...scope.args] });
    res.json({ resources: r.rows });
  }));
  app.post('/api/rentals/resources', auth, guard('rentals'), managers, wrap(async (req, res) => {
    const p = z.object({ name: z.string().trim().min(2).max(160), kind: z.enum(['equipment', 'space', 'service']).default('equipment'),
      ratePerDay: z.number().nonnegative().max(1e8).default(0), depositAmount: z.number().nonnegative().max(1e8).default(0) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Check the resource details.' });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO rentable_resources(id,company_id,branch_id,name,kind,rate_per_day,deposit_amount,created_by) VALUES(?,?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, req.identity.branchId || null, p.data.name, p.data.kind, cents(p.data.ratePerDay), cents(p.data.depositAmount), req.identity.sub] });
    const r = await db.execute({ sql: 'SELECT * FROM rentable_resources WHERE id=?', args: [id] });
    res.status(201).json({ resource: r.rows[0] });
  }));
  app.get('/api/rentals/bookings', auth, guard('rentals'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'b.');
    const r = await db.execute({ sql: `SELECT b.*,r.name AS resource_name,ct.name AS contact_name FROM bookings b
      JOIN rentable_resources r ON r.id=b.resource_id AND r.company_id=b.company_id
      LEFT JOIN contacts ct ON ct.id=b.contact_id AND ct.company_id=b.company_id
      WHERE b.company_id=?${scope.sql} ORDER BY b.start_at LIMIT 300`, args: [req.identity.companyId, ...scope.args] });
    res.json({ bookings: r.rows });
  }));
  app.post('/api/rentals/bookings', auth, guard('rentals'), writers, wrap(async (req, res) => {
    const p = z.object({ resourceId: z.string().uuid(), contactId: z.string().uuid().nullable().optional(),
      startAt: z.string().min(10).max(40), endAt: z.string().min(10).max(40),
      depositAmount: z.number().nonnegative().max(1e8).optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Check the booking details.' });
    const start = new Date(p.data.startAt), end = new Date(p.data.endAt);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start)
      return res.status(400).json({ error: 'Booking end must be after its start.' });
    const scope = branchClause(req.identity);
    const resRow = await db.execute({ sql: `SELECT * FROM rentable_resources WHERE id=? AND company_id=?${scope.sql}`,
      args: [p.data.resourceId, req.identity.companyId, ...scope.args] });
    const resource = resRow.rows[0];
    if (!resource) return res.status(404).json({ error: 'Resource not found in this workspace.' });
    if (resource.status !== 'available') return res.status(409).json({ error: 'This resource is not available for booking.' });
    if (!await contactOk(req.identity, p.data.contactId)) return res.status(400).json({ error: 'Choose a customer from this workspace.' });
    const overlap = await db.execute({ sql: `SELECT id,number FROM bookings WHERE company_id=? AND resource_id=? AND status IN ('booked','checked_out')
      AND start_at<? AND end_at>? LIMIT 1`, args: [req.identity.companyId, resource.id, end.toISOString(), start.toISOString()] });
    if (overlap.rows.length) return res.status(409).json({ error: `Already booked in that window (${overlap.rows[0].number}). Choose another time.` });
    const days = Math.max(1, Math.ceil((end - start) / 86400000));
    const total = days * Number(resource.rate_per_day);
    const deposit = p.data.depositAmount !== undefined ? cents(p.data.depositAmount) : Number(resource.deposit_amount);
    const id = randomUUID(), number = await numberFor(req.identity.companyId, 'bookings', 'BKG');
    await db.execute({ sql: `INSERT INTO bookings(id,company_id,branch_id,resource_id,contact_id,number,start_at,end_at,status,deposit_amount,deposit_status,total,created_by)
      VALUES(?,?,?,?,?,?,?,?,'booked',?,?,?,?)`,
      args: [id, req.identity.companyId, resource.branch_id || req.identity.branchId || null, resource.id, p.data.contactId || null,
        number, start.toISOString(), end.toISOString(), deposit, deposit > 0 ? 'held' : 'none', total, req.identity.sub] });
    await audit(req.identity, 'booking_created', 'bookings', id, `${number} ${resource.name} total=${total} deposit=${deposit}`);
    const r = await db.execute({ sql: 'SELECT * FROM bookings WHERE id=?', args: [id] });
    res.status(201).json({ booking: { ...r.rows[0], days } });
  }));
  async function loadBooking(req) {
    const scope = branchClause(req.identity, 'b.');
    const r = await db.execute({ sql: `SELECT b.*,r.name AS resource_name,r.rate_per_day FROM bookings b
      JOIN rentable_resources r ON r.id=b.resource_id AND r.company_id=b.company_id
      WHERE b.id=? AND b.company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] });
    return r.rows[0] || null;
  }
  for (const [action, from, to, stamp] of [['check-out', ['booked'], 'checked_out', 'checked_out_at'],
    ['return', ['checked_out', 'booked'], 'returned', 'returned_at'], ['cancel', ['booked'], 'cancelled', null]]) {
    app.post(`/api/rentals/bookings/:id/${action}`, auth, guard('rentals'), writers, wrap(async (req, res) => {
      const b = await loadBooking(req);
      if (!b) return res.status(404).json({ error: 'Booking not found.' });
      if (!from.includes(b.status)) return res.status(409).json({ error: `A ${b.status} booking cannot be ${action === 'check-out' ? 'checked out' : action + 'ed'}.` });
      await db.execute({ sql: `UPDATE bookings SET status=?${stamp ? `,${stamp}=CURRENT_TIMESTAMP` : ''} WHERE id=? AND company_id=?`,
        args: [to, b.id, req.identity.companyId] });
      await audit(req.identity, `booking_${action.replace('-', '_')}`, 'bookings', b.id, b.number);
      res.json({ booking: await loadBooking(req) });
    }));
  }
  app.post('/api/rentals/bookings/:id/deposit', auth, guard('rentals'), permit('owner', 'admin', 'manager', 'cashier', 'accountant'), wrap(async (req, res) => {
    const p = z.object({ action: z.enum(['refund', 'forfeit']), amount: z.number().positive().max(1e8).optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Choose refund or forfeit.' });
    const b = await loadBooking(req);
    if (!b) return res.status(404).json({ error: 'Booking not found.' });
    const held = Number(b.deposit_amount) - Number(b.deposit_settled);
    if (held <= 0) return res.status(409).json({ error: 'No deposit is being held for this booking.' });
    const amount = p.data.amount !== undefined ? cents(p.data.amount) : held;
    if (amount > held) return res.status(400).json({ error: 'Amount is more than the deposit held.' });
    const settled = Number(b.deposit_settled) + amount;
    const status = settled >= Number(b.deposit_amount)
      ? (p.data.action === 'refund' ? 'refunded' : 'forfeited') : 'partial';
    await db.execute({ sql: 'UPDATE bookings SET deposit_settled=?,deposit_status=? WHERE id=? AND company_id=?',
      args: [settled, status, b.id, req.identity.companyId] });
    await audit(req.identity, `deposit_${p.data.action}`, 'bookings', b.id, `${b.number} amount=${amount}`);
    res.json({ booking: await loadBooking(req) });
  }));
  app.post('/api/rentals/bookings/:id/invoice', auth, guard('rentals'), writers, wrap(async (req, res) => {
    const b = await loadBooking(req);
    if (!b) return res.status(404).json({ error: 'Booking not found.' });
    if (b.invoice_id) return res.status(409).json({ error: 'This booking already has an invoice.' });
    if (b.status === 'cancelled') return res.status(409).json({ error: 'A cancelled booking cannot be invoiced.' });
    const days = Math.max(1, Math.ceil((new Date(b.end_at) - new Date(b.start_at)) / 86400000));
    const invoice = await createDocument('invoice', { ...req.identity, branchId: b.branch_id || req.identity.branchId || null },
      { contactId: b.contact_id, discount: 0, dueDate: addDays(today(), 7),
        lines: [{ description: `${b.resource_name} rental ${b.number} (${days} day${days > 1 ? 's' : ''})`,
          quantity: days, unitPrice: Number(b.rate_per_day) / 100 }] });
    await db.execute({ sql: 'UPDATE bookings SET invoice_id=? WHERE id=? AND company_id=?', args: [invoice.id, b.id, req.identity.companyId] });
    await audit(req.identity, 'booking_invoiced', 'bookings', b.id, `${b.number} -> ${invoice.number}`);
    res.status(201).json({ invoice, booking: await loadBooking(req) });
  }));

  // ---------- Module 8: campaigns + opt-outs ----------
  app.patch('/api/contacts/:id/opt-out', auth, guard('campaigns'), writers, wrap(async (req, res) => {
    const p = z.object({ channel: z.enum(['email', 'sms', 'whatsapp']), optedOut: z.boolean() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Choose a channel and opt-out state.' });
    const col = { email: 'email_opt_out', sms: 'sms_opt_out', whatsapp: 'whatsapp_opt_out' }[p.data.channel];
    const scope = branchClause(req.identity);
    const r = await db.execute({ sql: `UPDATE contacts SET ${col}=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?${scope.sql}`,
      args: [p.data.optedOut ? 1 : 0, req.params.id, req.identity.companyId, ...scope.args] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Contact not found.' });
    await audit(req.identity, 'contact_opt_out', 'contacts', req.params.id, `${p.data.channel}=${p.data.optedOut}`);
    res.json({ ok: true });
  }));
  async function campaignStats(companyId, campaignId) {
    const r = await db.execute({ sql: 'SELECT status,COUNT(*) AS n FROM delivery_queue WHERE company_id=? AND campaign_id=? GROUP BY status',
      args: [companyId, campaignId] });
    const stats = { queued: 0, pending_provider: 0, sent: 0, failed: 0, opted_out: 0 };
    for (const row of r.rows) { stats[row.status] = Number(row.n); stats.queued += Number(row.n); }
    return stats;
  }
  app.get('/api/campaigns', auth, guard('campaigns'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'c.');
    const r = await db.execute({ sql: `SELECT * FROM campaigns c WHERE c.company_id=?${scope.sql} ORDER BY c.created_at DESC LIMIT 200`,
      args: [req.identity.companyId, ...scope.args] });
    const campaigns = [];
    for (const c of r.rows) campaigns.push({ ...c, stats: await campaignStats(req.identity.companyId, c.id) });
    res.json({ campaigns });
  }));
  app.post('/api/campaigns', auth, guard('campaigns'), permit('owner', 'admin', 'manager', 'sales'), wrap(async (req, res) => {
    const p = z.object({ name: z.string().trim().min(2).max(180), channel: z.enum(['email', 'sms', 'whatsapp']),
      subject: z.string().trim().max(200).optional(), body: z.string().trim().min(2).max(4000),
      audienceStage: z.string().trim().max(40).optional(), audienceTag: z.string().trim().max(60).optional(),
      scheduledAt: z.string().max(40).nullable().optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the campaign details.' });
    const id = randomUUID();
    await db.execute({ sql: `INSERT INTO campaigns(id,company_id,branch_id,name,channel,subject,body,audience_stage,audience_tag,scheduled_at,created_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      args: [id, req.identity.companyId, req.identity.branchId || null, p.data.name, p.data.channel, p.data.subject || '',
        p.data.body, p.data.audienceStage || '', p.data.audienceTag || '', p.data.scheduledAt || null, req.identity.sub] });
    const r = await db.execute({ sql: 'SELECT * FROM campaigns WHERE id=?', args: [id] });
    res.status(201).json({ campaign: { ...r.rows[0], stats: await campaignStats(req.identity.companyId, id) } });
  }));
  async function sendCampaign(req, campaign) {
    const optCol = { email: 'email_opt_out', sms: 'sms_opt_out', whatsapp: 'whatsapp_opt_out' }[campaign.channel];
    const contactScope = branchClause(req.identity, 'ct.');
    let sql = `SELECT ct.id,ct.name,ct.email,ct.phone,ct.organization,ct.${optCol} AS opted_out FROM contacts ct WHERE ct.company_id=?${contactScope.sql}`;
    const args = [req.identity.companyId, ...contactScope.args];
    if (campaign.audience_stage) { sql += ' AND ct.stage=?'; args.push(campaign.audience_stage); }
    if (campaign.audience_tag) { sql += ` AND (',' || REPLACE(ct.tags,' ','') || ',') LIKE ?`; args.push(`%,${campaign.audience_tag.replaceAll(' ', '')},%`); }
    const audience = await db.execute({ sql: sql + ' LIMIT 2000', args });
    let queued = 0, optedOut = 0, skipped = 0;
    for (const contact of audience.rows) {
      if (Number(contact.opted_out) === 1) { optedOut++; continue; }
      const recipient = campaign.channel === 'email' ? contact.email : contact.phone;
      if (!recipient) { skipped++; continue; }
      const vars = { name: contact.name, organization: contact.organization || '' };
      const added = await queueDelivery(req.identity, { channel: campaign.channel, recipient,
        subject: merge(campaign.subject, vars), body: merge(campaign.body, vars) +
          (campaign.channel === 'email' ? '\n\nReply STOP to unsubscribe.' : ''),
        kind: 'campaign', referenceId: campaign.id, campaignId: campaign.id, contactId: contact.id,
        dedupeKey: `campaign:${campaign.id}:${contact.id}` });
      if (added) queued++; else skipped++; // already queued by an earlier send
    }
    await db.execute({ sql: `UPDATE campaigns SET status='queued',sent_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`,
      args: [campaign.id, req.identity.companyId] });
    await audit(req.identity, 'campaign_queued', 'campaigns', campaign.id, `queued=${queued} optedOut=${optedOut} skipped=${skipped}`);
    return { queued, optedOut, skipped };
  }
  app.post('/api/campaigns/:id/send', auth, guard('campaigns'), permit('owner', 'admin', 'manager', 'sales'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'c.');
    const cur = await db.execute({ sql: `SELECT * FROM campaigns c WHERE c.id=? AND c.company_id=?${scope.sql}`,
      args: [req.params.id, req.identity.companyId, ...scope.args] });
    const campaign = cur.rows[0];
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    if (campaign.status === 'cancelled') return res.status(409).json({ error: 'A cancelled campaign cannot be sent.' });
    const result = await sendCampaign(req, campaign);
    res.json({ ...result, stats: { ...(await campaignStats(req.identity.companyId, campaign.id)), opted_out: result.optedOut },
      note: 'Messages are queued as pending_provider until an email/SMS/WhatsApp provider is connected.' });
  }));
  app.post('/api/campaigns/:id/cancel', auth, guard('campaigns'), managers, wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'c.');
    const cur = (await db.execute({ sql: `SELECT * FROM campaigns c WHERE c.id=? AND c.company_id=?${scope.sql}`,
      args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!cur) return res.status(404).json({ error: 'Campaign not found.' });
    if (cur.status === 'cancelled') return res.json({ ok: true, status: 'cancelled' });
    // Once queued/sent it cannot be un-sent by cancelling the record.
    const sent = Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM delivery_queue WHERE company_id=? AND campaign_id=? AND status='sent'",
      args: [req.identity.companyId, cur.id] })).rows[0].n);
    if (cur.status === 'queued' || cur.sent_at || sent > 0)
      return res.status(409).json({ error: 'This campaign has already been queued/sent and cannot be cancelled.' });
    await db.execute({ sql: `UPDATE campaigns SET status='cancelled' WHERE id=? AND company_id=? AND status='draft'`,
      args: [cur.id, req.identity.companyId] });
    await audit(req.identity, 'campaign_cancelled', 'campaigns', cur.id, '');
    res.json({ ok: true, status: 'cancelled' });
  }));

  // ---------- Module 9: follow-up automation ----------
  app.get('/api/automation/rules', auth, guard('automation'), wrap(async (req, res) => {
    const scope = branchClause(req.identity);
    const r = await db.execute({ sql: `SELECT * FROM automation_rules WHERE company_id=?${scope.sql} ORDER BY created_at DESC LIMIT 200`,
      args: [req.identity.companyId, ...scope.args] });
    res.json({ rules: r.rows.map(x => ({ ...x, enabled: Number(x.enabled) === 1 })) });
  }));
  app.post('/api/automation/rules', auth, guard('automation'), managers, wrap(async (req, res) => {
    const p = z.object({ name: z.string().trim().min(2).max(180),
      trigger: z.enum(['quote_unanswered', 'invoice_overdue', 'sale_completed', 'lead_idle']),
      days: z.number().int().min(0).max(365).default(3),
      channel: z.enum(['email', 'sms', 'whatsapp', 'none']).default('email'),
      template: z.string().trim().max(2000).optional() })
      .refine(d => d.channel === 'none' || !!d.template,
        { message: 'Add a message template, or choose "No message (task only)".' })
      .safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the automation rule.' });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO automation_rules(id,company_id,branch_id,name,trigger,days,channel,template,created_by) VALUES(?,?,?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, req.identity.branchId || null, p.data.name, p.data.trigger, p.data.days,
        p.data.channel, p.data.template || '', req.identity.sub] });
    const r = await db.execute({ sql: 'SELECT * FROM automation_rules WHERE id=?', args: [id] });
    res.status(201).json({ rule: { ...r.rows[0], enabled: true } });
  }));
  app.patch('/api/automation/rules/:id', auth, guard('automation'), managers, wrap(async (req, res) => {
    const p = z.object({ enabled: z.boolean() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Send enabled true or false.' });
    const scope = branchClause(req.identity);
    const r = await db.execute({ sql: `UPDATE automation_rules SET enabled=? WHERE id=? AND company_id=?${scope.sql}`,
      args: [p.data.enabled ? 1 : 0, req.params.id, req.identity.companyId, ...scope.args] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Rule not found.' });
    res.json({ ok: true, enabled: p.data.enabled });
  }));
  app.delete('/api/automation/rules/:id', auth, guard('automation'), managers, wrap(async (req, res) => {
    const scope = branchClause(req.identity);
    const r = await db.execute({ sql: `DELETE FROM automation_rules WHERE id=? AND company_id=?${scope.sql}`,
      args: [req.params.id, req.identity.companyId, ...scope.args] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Rule not found.' });
    res.status(204).end();
  }));
  app.post('/api/automation/run', auth, guard('automation'), managers, wrap(async (req, res) => {
    const scope = branchClause(req.identity);
    const rules = await db.execute({ sql: `SELECT * FROM automation_rules WHERE company_id=? AND enabled=1${scope.sql}`,
      args: [req.identity.companyId, ...scope.args] });
    const actions = [];
    for (const rule of rules.rows) {
      const days = Number(rule.days);
      let candidates = [];
      if (rule.trigger === 'quote_unanswered') {
        const r = await db.execute({ sql: `SELECT q.id,q.number,q.contact_id,q.branch_id,ct.name AS contact_name,ct.email,ct.phone,ct.email_opt_out,ct.sms_opt_out,ct.whatsapp_opt_out
          FROM quotes q LEFT JOIN contacts ct ON ct.id=q.contact_id AND ct.company_id=q.company_id
          WHERE q.company_id=? AND q.status='sent' AND q.updated_at<=datetime('now',?)`,
          args: [req.identity.companyId, `-${days} days`] });
        candidates = r.rows.map(x => ({ key: `quote:${x.id}`, contactId: x.contact_id, branchId: x.branch_id,
          title: `Follow up quote ${x.number}`, recipient: rule.channel === 'email' ? x.email : x.phone,
          optedOut: Number(x[{ email: 'email_opt_out', sms: 'sms_opt_out', whatsapp: 'whatsapp_opt_out' }[rule.channel]] || 0) === 1, vars: { name: x.contact_name || 'customer', number: x.number } }));
      } else if (rule.trigger === 'invoice_overdue') {
        const r = await db.execute({ sql: `SELECT i.id,i.number,i.contact_id,i.branch_id,ct.name AS contact_name,ct.email,ct.phone,ct.email_opt_out,ct.sms_opt_out,ct.whatsapp_opt_out
          FROM invoices i LEFT JOIN contacts ct ON ct.id=i.contact_id AND ct.company_id=i.company_id
          WHERE i.company_id=? AND i.status IN ('unpaid','partial') AND i.due_date IS NOT NULL AND i.due_date<=date('now',?)`,
          args: [req.identity.companyId, `-${days} days`] });
        candidates = r.rows.map(x => ({ key: `invoice:${x.id}`, contactId: x.contact_id, branchId: x.branch_id,
          title: `Chase overdue invoice ${x.number}`, recipient: rule.channel === 'email' ? x.email : x.phone,
          optedOut: Number(x[{ email: 'email_opt_out', sms: 'sms_opt_out', whatsapp: 'whatsapp_opt_out' }[rule.channel]] || 0) === 1, vars: { name: x.contact_name || 'customer', number: x.number } }));
      } else if (rule.trigger === 'sale_completed') {
        const r = await db.execute({ sql: `SELECT i.id,i.number,i.contact_id,i.branch_id,ct.name AS contact_name,ct.email,ct.phone,ct.email_opt_out,ct.sms_opt_out,ct.whatsapp_opt_out
          FROM invoices i LEFT JOIN contacts ct ON ct.id=i.contact_id AND ct.company_id=i.company_id
          WHERE i.company_id=? AND i.source='pos' AND i.status='paid' AND i.created_at>=datetime('now',?)`,
          args: [req.identity.companyId, `-${Math.max(days, 1)} days`] });
        candidates = r.rows.map(x => ({ key: `sale:${x.id}`, contactId: x.contact_id, branchId: x.branch_id,
          title: `Thank customer for sale ${x.number}`, recipient: rule.channel === 'email' ? x.email : x.phone,
          optedOut: Number(x[{ email: 'email_opt_out', sms: 'sms_opt_out', whatsapp: 'whatsapp_opt_out' }[rule.channel]] || 0) === 1, vars: { name: x.contact_name || 'customer', number: x.number } }));
      } else { // lead_idle
        const r = await db.execute({ sql: `SELECT id,name,email,phone,branch_id,email_opt_out,sms_opt_out,whatsapp_opt_out FROM contacts
          WHERE company_id=? AND stage='lead' AND updated_at<=datetime('now',?)`,
          args: [req.identity.companyId, `-${days} days`] });
        candidates = r.rows.map(x => ({ key: `lead:${x.id}`, contactId: x.id, branchId: x.branch_id,
          title: `Re-engage idle lead ${x.name}`, recipient: rule.channel === 'email' ? x.email : x.phone,
          optedOut: Number(x[{ email: 'email_opt_out', sms: 'sms_opt_out', whatsapp: 'whatsapp_opt_out' }[rule.channel]] || 0) === 1, vars: { name: x.name, number: '' } }));
      }
      for (const c of candidates) {
        // Idempotent: one action per (rule, trigger instance), ever.
        const claim = await db.execute({ sql: 'INSERT OR IGNORE INTO automation_runs(id,company_id,rule_id,trigger_key,action) VALUES(?,?,?,?,?)',
          args: [randomUUID(), req.identity.companyId, rule.id, c.key, c.title] });
        if (!claim.rowsAffected) continue;
        await db.execute({ sql: `INSERT INTO follow_ups(id,company_id,branch_id,contact_id,title,notes,due_on,created_by)
          VALUES(?,?,?,?,?,?,date('now'),?)`,
          args: [randomUUID(), req.identity.companyId, c.branchId || null, c.contactId || null, c.title,
            `Created by automation rule "${rule.name}"`, req.identity.sub] });
        await notifyRoles(req.identity.companyId, ['owner', 'admin', 'manager', 'sales'], { kind: 'automation',
          title: c.title, body: `Automation: ${rule.name}`, linkView: 'Follow-ups',
          dedupeKey: `automation:${rule.id}:${c.key}`, branchId: c.branchId || null });
        // Opt-out: task + bell still happen, the message never queues
        // (send-time guard in the worker covers queued-before-opt-out).
        if (rule.channel !== 'none' && c.recipient && !c.optedOut) {
          await queueDelivery(req.identity, { channel: rule.channel, recipient: c.recipient,
            subject: c.title, body: merge(rule.template || `Hello {{name}}, ${c.title}.`, c.vars),
            kind: 'automation', referenceId: rule.id, contactId: c.contactId,
            dedupeKey: `automation:${rule.id}:${c.key}` });
        }
        actions.push({ ruleId: rule.id, triggerKey: c.key, kind: rule.trigger, title: c.title,
          messageQueued: rule.channel !== 'none' && !!c.recipient && !c.optedOut, optedOut: !!c.optedOut });
      }
    }
    const dueCampaigns = await db.execute({ sql: `SELECT * FROM campaigns WHERE company_id=? AND status='draft' AND scheduled_at IS NOT NULL AND scheduled_at<=datetime('now') LIMIT 50`, args: [req.identity.companyId] });
    let campaignsSent = 0;
    for (const campaign of dueCampaigns.rows) { await sendCampaign(req, campaign); campaignsSent++; }
    await audit(req.identity, 'automation_run', 'automation_rules', null, `actions=${actions.length} campaigns=${campaignsSent}`);
    res.json({ actions, created: actions.length, campaignsSent });
  }));

  // ---------- Module 20: projects, tasks & timesheets ----------
  app.get('/api/projects', auth, guard('projects'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'p.');
    const r = await db.execute({ sql: `SELECT p.*,ct.name AS contact_name,
      COALESCE((SELECT SUM(minutes) FROM time_entries t WHERE t.project_id=p.id),0) AS minutes,
      (SELECT COUNT(*) FROM project_tasks t WHERE t.project_id=p.id AND t.status='todo') AS todo,
      (SELECT COUNT(*) FROM project_tasks t WHERE t.project_id=p.id AND t.status='in_progress') AS in_progress,
      (SELECT COUNT(*) FROM project_tasks t WHERE t.project_id=p.id AND t.status='done') AS done
      FROM projects p LEFT JOIN contacts ct ON ct.id=p.contact_id AND ct.company_id=p.company_id
      WHERE p.company_id=?${scope.sql} ORDER BY p.created_at DESC LIMIT 200`, args: [req.identity.companyId, ...scope.args] });
    res.json({ projects: r.rows.map(p => ({ ...p, hours: Math.round(Number(p.minutes) / 6) / 10,
      labour_cost: Math.round(Number(p.minutes) / 60 * Number(p.hourly_rate)),
      task_counts: { todo: Number(p.todo), in_progress: Number(p.in_progress), done: Number(p.done) } })) });
  }));
  app.post('/api/projects', auth, guard('projects'), writers, wrap(async (req, res) => {
    const p = z.object({ name: z.string().trim().min(2).max(180), contactId: z.string().uuid().nullable().optional(),
      budget: z.number().nonnegative().max(1e8).default(0), hourlyRate: z.number().nonnegative().max(1e6).default(0) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Check the project details.' });
    if (!await contactOk(req.identity, p.data.contactId)) return res.status(400).json({ error: 'Choose a customer from this workspace.' });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO projects(id,company_id,branch_id,contact_id,name,budget,hourly_rate,created_by) VALUES(?,?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, req.identity.branchId || null, p.data.contactId || null, p.data.name,
        cents(p.data.budget), cents(p.data.hourlyRate), req.identity.sub] });
    const r = await db.execute({ sql: 'SELECT * FROM projects WHERE id=?', args: [id] });
    res.status(201).json({ project: r.rows[0] });
  }));
  async function loadProject(req, id) {
    const scope = branchClause(req.identity, 'p.');
    const r = await db.execute({ sql: `SELECT p.* FROM projects p WHERE p.id=? AND p.company_id=?${scope.sql}`,
      args: [id, req.identity.companyId, ...scope.args] });
    return r.rows[0] || null;
  }
  app.get('/api/projects/:id/tasks', auth, guard('projects'), wrap(async (req, res) => {
    if (!await loadProject(req, req.params.id)) return res.status(404).json({ error: 'Project not found.' });
    const r = await db.execute({ sql: `SELECT t.*,u.name AS assignee_name,
      COALESCE((SELECT SUM(minutes) FROM time_entries e WHERE e.task_id=t.id),0) AS minutes
      FROM project_tasks t LEFT JOIN users u ON u.id=t.assignee_id
      WHERE t.company_id=? AND t.project_id=? ORDER BY t.created_at LIMIT 500`,
      args: [req.identity.companyId, req.params.id] });
    res.json({ tasks: r.rows });
  }));
  app.post('/api/projects/:id/tasks', auth, guard('projects'), writers, wrap(async (req, res) => {
    const project = await loadProject(req, req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    const p = z.object({ title: z.string().trim().min(2).max(240), assigneeId: z.string().uuid().nullable().optional(),
      dueOn: z.string().date().nullable().optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Give the task a title.' });
    if (!await memberOk(req.identity.companyId, p.data.assigneeId)) return res.status(400).json({ error: 'Choose a member of this workspace.' });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO project_tasks(id,company_id,branch_id,project_id,title,assignee_id,due_on,created_by) VALUES(?,?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, project.branch_id || req.identity.branchId || null, project.id, p.data.title,
        p.data.assigneeId || null, p.data.dueOn || null, req.identity.sub] });
    if (p.data.assigneeId && p.data.assigneeId !== req.identity.sub)
      await notify(req.identity.companyId, [p.data.assigneeId], { kind: 'task_assigned',
        title: `Task assigned: ${p.data.title}`, body: project.name, linkView: 'Projects', branchId: project.branch_id });
    const r = await db.execute({ sql: 'SELECT * FROM project_tasks WHERE id=?', args: [id] });
    res.status(201).json({ task: r.rows[0] });
  }));
  app.patch('/api/projects/tasks/:id', auth, guard('projects'), writers, wrap(async (req, res) => {
    const p = z.object({ status: z.enum(['todo', 'in_progress', 'done']).optional(),
      assigneeId: z.string().uuid().nullable().optional(), dueOn: z.string().date().nullable().optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Check the task update.' });
    if (!await memberOk(req.identity.companyId, p.data.assigneeId)) return res.status(400).json({ error: 'Choose a member of this workspace.' });
    const scope = branchClause(req.identity);
    const sets = [], args = [];
    if (p.data.status) { sets.push('status=?', p.data.status === 'done' ? 'completed_at=CURRENT_TIMESTAMP' : 'completed_at=NULL'); args.push(p.data.status); }
    if (p.data.assigneeId !== undefined) { sets.push('assignee_id=?'); args.push(p.data.assigneeId); }
    if (p.data.dueOn !== undefined) { sets.push('due_on=?'); args.push(p.data.dueOn); }
    if (!sets.length) return res.json({ ok: true });
    const r = await db.execute({ sql: `UPDATE project_tasks SET ${sets.join(',')} WHERE id=? AND company_id=?${scope.sql}`,
      args: [...args, req.params.id, req.identity.companyId, ...scope.args] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Task not found.' });
    res.json({ ok: true });
  }));
  app.post('/api/projects/tasks/:id/time', auth, guard('projects'), writers, wrap(async (req, res) => {
    const p = z.object({ minutes: z.number().int().positive().max(60 * 24), note: z.string().trim().max(500).optional(),
      workedOn: z.string().date().optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Enter minutes worked (1 to 1440).' });
    const scope = branchClause(req.identity, 't.');
    const task = await db.execute({ sql: `SELECT t.* FROM project_tasks t WHERE t.id=? AND t.company_id=?${scope.sql}`,
      args: [req.params.id, req.identity.companyId, ...scope.args] });
    if (!task.rows.length) return res.status(404).json({ error: 'Task not found.' });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO time_entries(id,company_id,project_id,task_id,user_id,minutes,note,worked_on) VALUES(?,?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, task.rows[0].project_id, task.rows[0].id, req.identity.sub,
        p.data.minutes, p.data.note || '', p.data.workedOn || today()] });
    res.status(201).json({ timeEntry: { id, minutes: p.data.minutes, workedOn: p.data.workedOn || today() } });
  }));

  // ---------- Module 21: helpdesk ----------
  const SLA_HOURS = { urgent: 4, high: 8, normal: 24, low: 72 };
  const ticketRow = r => ({ ...r, overdue: !['resolved', 'closed'].includes(r.status) && r.sla_due_at &&
    new Date(r.sla_due_at) < new Date() });
  app.get('/api/helpdesk/tickets', auth, guard('helpdesk'), wrap(async (req, res) => {
    // SLA breach notifications, deduped per ticket+deadline.
    const breached = await db.execute({ sql: `SELECT id,number,subject,sla_due_at,assignee_id,branch_id FROM helpdesk_tickets
      WHERE company_id=? AND status IN ('open','in_progress','waiting') AND sla_due_at IS NOT NULL AND sla_due_at<datetime('now') LIMIT 100`,
      args: [req.identity.companyId] });
    for (const t of breached.rows) {
      const payload = { kind: 'sla_breach', title: `SLA breached: ${t.number} ${t.subject}`,
        linkView: 'Helpdesk', dedupeKey: `sla:${t.id}:${t.sla_due_at}`, branchId: t.branch_id };
      if (t.assignee_id) await notify(req.identity.companyId, [t.assignee_id], payload);
      await notifyRoles(req.identity.companyId, ['owner', 'admin', 'manager'], payload);
    }
    const scope = branchClause(req.identity, 't.');
    const r = await db.execute({ sql: `SELECT t.*,ct.name AS contact_name,u.name AS assignee_name FROM helpdesk_tickets t
      LEFT JOIN contacts ct ON ct.id=t.contact_id AND ct.company_id=t.company_id
      LEFT JOIN users u ON u.id=t.assignee_id
      WHERE t.company_id=?${scope.sql} ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, t.created_at LIMIT 300`,
      args: [req.identity.companyId, ...scope.args] });
    res.json({ tickets: r.rows.map(ticketRow) });
  }));
  app.post('/api/helpdesk/tickets', auth, guard('helpdesk'), writers, wrap(async (req, res) => {
    const p = z.object({ contactId: z.string().uuid().nullable().optional(), inboxThreadId: z.string().uuid().nullable().optional(),
      subject: z.string().trim().min(2).max(240), description: z.string().trim().max(4000).optional(),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
      category: z.string().trim().max(60).default('general'), assigneeId: z.string().uuid().nullable().optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Check the ticket details.' });
    if (!await contactOk(req.identity, p.data.contactId)) return res.status(400).json({ error: 'Choose a customer from this workspace.' });
    if (!await memberOk(req.identity.companyId, p.data.assigneeId)) return res.status(400).json({ error: 'Choose a member of this workspace.' });
    let threadId = null, contactId = p.data.contactId || null;
    if (p.data.inboxThreadId) {
      const scope = branchClause(req.identity);
      const t = await db.execute({ sql: `SELECT id,contact_id FROM inbox_threads WHERE id=? AND company_id=?${scope.sql}`,
        args: [p.data.inboxThreadId, req.identity.companyId, ...scope.args] });
      if (!t.rows.length) return res.status(404).json({ error: 'Inbox thread not found.' });
      threadId = t.rows[0].id; contactId = contactId || t.rows[0].contact_id;
    }
    const id = randomUUID(), number = await numberFor(req.identity.companyId, 'helpdesk_tickets', 'TKT');
    const slaDue = new Date(Date.now() + SLA_HOURS[p.data.priority] * 3600000).toISOString();
    await db.execute({ sql: `INSERT INTO helpdesk_tickets(id,company_id,branch_id,contact_id,inbox_thread_id,number,subject,description,priority,category,assignee_id,sla_due_at,created_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [id, req.identity.companyId, req.identity.branchId || null, contactId, threadId, number, p.data.subject,
        p.data.description || '', p.data.priority, p.data.category, p.data.assigneeId || null, slaDue, req.identity.sub] });
    if (p.data.assigneeId && p.data.assigneeId !== req.identity.sub)
      await notify(req.identity.companyId, [p.data.assigneeId], { kind: 'ticket_assigned',
        title: `Ticket ${number}: ${p.data.subject}`, linkView: 'Helpdesk', branchId: req.identity.branchId || null });
    const r = await db.execute({ sql: 'SELECT * FROM helpdesk_tickets WHERE id=?', args: [id] });
    res.status(201).json({ ticket: ticketRow(r.rows[0]) });
  }));
  async function loadTicket(req) {
    const scope = branchClause(req.identity, 't.');
    const r = await db.execute({ sql: `SELECT t.*,ct.name AS contact_name,u.name AS assignee_name FROM helpdesk_tickets t
      LEFT JOIN contacts ct ON ct.id=t.contact_id AND ct.company_id=t.company_id
      LEFT JOIN users u ON u.id=t.assignee_id
      WHERE t.id=? AND t.company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] });
    return r.rows[0] || null;
  }
  app.get('/api/helpdesk/tickets/:id', auth, guard('helpdesk'), wrap(async (req, res) => {
    const ticket = await loadTicket(req);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const replies = await db.execute({ sql: `SELECT r.*,u.name AS author_name FROM ticket_replies r
      LEFT JOIN users u ON u.id=r.author_id WHERE r.company_id=? AND r.ticket_id=? ORDER BY r.created_at LIMIT 300`,
      args: [req.identity.companyId, ticket.id] });
    res.json({ ticket: { ...ticketRow(ticket), replies: replies.rows } });
  }));
  app.post('/api/helpdesk/tickets/:id/replies', auth, guard('helpdesk'), writers, wrap(async (req, res) => {
    const ticket = await loadTicket(req);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const p = z.object({ body: z.string().trim().min(1).max(4000),
      visibility: z.enum(['public', 'internal']).default('public') }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Write a reply first.' });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO ticket_replies(id,company_id,ticket_id,author_id,visibility,body) VALUES(?,?,?,?,?,?)',
      args: [id, req.identity.companyId, ticket.id, req.identity.sub, p.data.visibility, p.data.body] });
    // A reply on a resolved/closed ticket reopens it — otherwise the
    // conversation continues on a ticket nobody is watching.
    const reopened = ['resolved', 'closed'].includes(ticket.status);
    await db.execute({ sql: `UPDATE helpdesk_tickets SET updated_at=CURRENT_TIMESTAMP${reopened ? ",status='open',resolved_at=NULL" : ''} WHERE id=? AND company_id=?`,
      args: [ticket.id, req.identity.companyId] });
    if (reopened) await audit(req.identity, 'ticket_reopened', 'helpdesk_tickets', ticket.id, `reply on ${ticket.status} ticket`);
    let emailQueued = false, emailOptedOut = false;
    if (p.data.visibility === 'public' && ticket.contact_id) {
      const c = await db.execute({ sql: 'SELECT email,email_opt_out FROM contacts WHERE id=? AND company_id=?', args: [ticket.contact_id, req.identity.companyId] });
      emailOptedOut = Number(c.rows[0]?.email_opt_out || 0) === 1;
      if (c.rows[0]?.email && !emailOptedOut) {
        emailQueued = await queueDelivery(req.identity, { channel: 'email', recipient: c.rows[0].email,
          subject: `Re: ${ticket.subject} (${ticket.number})`, body: p.data.body, kind: 'ticket_reply',
          referenceId: ticket.id, contactId: ticket.contact_id, dedupeKey: `ticket-reply:${id}` });
      }
    }
    res.status(201).json({ reply: { id, body: p.data.body, visibility: p.data.visibility }, ticketStatus: reopened ? 'open' : ticket.status, reopened,
      emailQueued, emailOptedOut,
      ...(emailOptedOut ? { note: 'Reply saved, but no email was queued: this customer has opted out of email.' } : {}) });
  }));
  app.patch('/api/helpdesk/tickets/:id', auth, guard('helpdesk'), writers, wrap(async (req, res) => {
    const ticket = await loadTicket(req);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const p = z.object({ status: z.enum(['open', 'in_progress', 'waiting', 'resolved', 'closed']).optional(),
      assigneeId: z.string().uuid().nullable().optional(),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Check the ticket update.' });
    if (!await memberOk(req.identity.companyId, p.data.assigneeId)) return res.status(400).json({ error: 'Choose a member of this workspace.' });
    const sets = ['updated_at=CURRENT_TIMESTAMP'], args = [];
    if (p.data.status) { sets.push('status=?'); args.push(p.data.status);
      sets.push(p.data.status === 'resolved' || p.data.status === 'closed' ? 'resolved_at=CURRENT_TIMESTAMP' : 'resolved_at=NULL'); }
    if (p.data.assigneeId !== undefined) { sets.push('assignee_id=?'); args.push(p.data.assigneeId); }
    if (p.data.priority) { sets.push('priority=?'); args.push(p.data.priority); }
    await db.execute({ sql: `UPDATE helpdesk_tickets SET ${sets.join(',')} WHERE id=? AND company_id=?`,
      args: [...args, ticket.id, req.identity.companyId] });
    if (p.data.assigneeId && p.data.assigneeId !== req.identity.sub)
      await notify(req.identity.companyId, [p.data.assigneeId], { kind: 'ticket_assigned',
        title: `Ticket ${ticket.number}: ${ticket.subject}`, linkView: 'Helpdesk', branchId: ticket.branch_id });
    await audit(req.identity, 'ticket_updated', 'helpdesk_tickets', ticket.id,
      [p.data.status, p.data.priority].filter(Boolean).join(' '));
    res.json({ ticket: ticketRow(await loadTicket(req)) });
  }));
}
