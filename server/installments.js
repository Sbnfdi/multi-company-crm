// Phase Q3: installment plans (qiston) on an invoice.
//
// A plan splits an invoice's PENDING balance (after an optional down
// payment recorded at creation) into equal weekly/monthly installments;
// the last installment absorbs the rounding remainder so the schedule sums
// to the financed amount to the cent. Paying a qist records a normal
// invoice payment (drawer + journal + Paid/Pending derivation all behave
// as usual) and allocates it to the earliest due unpaid installments.
// A plain invoice payment recorded outside the plan allocates the same
// way (allocatePaymentToActivePlan, called from the payments endpoint),
// so the schedule can never drift from the money received.
//
// Overdue qists feed the Phase L reminder engine: one inbox alert thread
// + team notifications + an auto-WhatsApp queue entry to the number
// snapshotted on the invoice, claimed exactly once per installment
// (reminder_at). While a plan is active the invoice-level countdown
// reminder is suppressed (phase-l sweep) so the customer is not chased
// twice; cancelling the plan re-arms it.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from './db.js';
import { audit, notifyRoles } from './phase-a.js';
import { normalizePhone, validPhone, countdownSettings, whatsappConnected } from './phase-l.js';
import { addPeriod, addDays } from './phase-q.js';
import { paidDerivedSql, creditedDerivedSql, paymentSummaryFrom } from './payment-summary.js';
import { riyadhDate } from './business-date.js';

export const INSTALLMENT_FREQUENCIES = ['weekly', 'monthly'];
const today = () => riyadhDate();
const cents = n => Math.round(Number((Number(n) * 100).toFixed(6))); // 2dp money, float-safe
const moneyText = c => (Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Equal split of the financed amount; last installment takes the rounding
// remainder (e.g. 100.00 over 3 -> 33.33 / 33.33 / 33.34).
export function splitInstallments(financedCents, count) {
  const n = Math.max(1, Math.floor(Number(count) || 1));
  const base = Math.floor(Number(financedCents) / n);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? Number(financedCents) - base * (n - 1) : base));
}

export function scheduleDates(firstDueDate, frequency, count) {
  const anchorDay = Number(String(firstDueDate).slice(8, 10)) || null;
  const dates = [firstDueDate];
  for (let i = 1; i < count; i++) dates.push(addPeriod(dates[i - 1], frequency, 1, anchorDay));
  return dates;
}

let deps = null;

// Set by registerInstallments so the POS endpoint (server/index.js) can
// create a qiston plan on the invoice a counter sale just issued, using
// exactly the Q3 logic below. Signature:
//   createInstallmentPlan(identity, invoiceId, data, { allowExisting })
//   -> { plan, downPayment, sweep, existing } ; throws { status, message }
export let createInstallmentPlan = null;

const planSelect = `SELECT p.*, i.number AS invoice_number, i.status AS invoice_status, i.total AS invoice_total,
    i.currency AS invoice_currency, i.customer_phone, i.contact_id AS invoice_contact_id,
    ${paidDerivedSql('i')} AS invoice_paid, ${creditedDerivedSql('i')} AS invoice_credited,
    c.name AS contact_name, c.phone AS contact_phone, c.whatsapp_opt_out
  FROM installment_plans p
  JOIN invoices i ON i.id=p.invoice_id AND i.company_id=p.company_id
  LEFT JOIN contacts c ON c.id=p.contact_id AND c.company_id=p.company_id`;

export function publicInstallment(row, asOf = today()) {
  const amount = Number(row.amount), paid = Number(row.paid_amount || 0);
  const remaining = Math.max(0, amount - paid);
  const status = row.status === 'cancelled' ? 'cancelled'
    : remaining <= 0 ? 'paid'
    : row.due_date < asOf ? 'overdue'
    : paid > 0 ? 'partial' : 'pending';
  return {
    id: row.id, seq: Number(row.seq), dueDate: row.due_date, amount, paidAmount: paid,
    remaining, status, overdue: status === 'overdue',
    daysOverdue: status === 'overdue'
      ? Math.max(0, Math.round((new Date(`${asOf}T00:00:00Z`) - new Date(`${row.due_date}T00:00:00Z`)) / 86400000)) : 0,
    reminderAt: row.reminder_at || null,
    reminderWhatsappStatus: row.reminder_whatsapp_status || '',
  };
}

export function publicPlan(row, installments = null) {
  if (!row) return null;
  const summary = paymentSummaryFrom({
    total: row.invoice_total, paid: row.invoice_paid, credited: row.invoice_credited, status: row.invoice_status,
  });
  const list = installments ? installments.map(r => publicInstallment(r)) : null;
  const active = list ? list.filter(x => x.status !== 'cancelled') : null;
  return {
    id: row.id, number: row.number, status: row.status,
    invoiceId: row.invoice_id, invoiceNumber: row.invoice_number, invoiceStatus: summary.status,
    contactId: row.contact_id, customerName: row.contact_name || 'Walk-in customer',
    customerPhone: row.customer_phone || row.contact_phone || '',
    branchId: row.branch_id, frequency: row.frequency,
    installmentCount: Number(row.installment_count), firstDueDate: row.first_due_date,
    financedAmount: Number(row.financed_amount), downPayment: Number(row.down_payment || 0),
    currency: row.currency || row.invoice_currency, note: row.note || '',
    cancelReason: row.cancel_reason || '',
    invoiceTotal: summary.total, invoicePaid: summary.paidSoFar, invoiceCredited: summary.credited,
    invoicePending: summary.pending, paymentSummary: summary,
    ...(list ? {
      installments: list,
      scheduleTotal: active.reduce((n, x) => n + x.amount, 0),
      schedulePaid: active.reduce((n, x) => n + x.paidAmount, 0),
      scheduleRemaining: active.reduce((n, x) => n + x.remaining, 0),
      paidCount: active.filter(x => x.status === 'paid').length,
      overdueCount: active.filter(x => x.overdue).length,
      overdueAmount: active.filter(x => x.overdue).reduce((n, x) => n + x.remaining, 0),
      nextDue: active.filter(x => x.remaining > 0).sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.seq - b.seq)[0] || null,
    } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at,
    completedAt: row.completed_at, cancelledAt: row.cancelled_at,
  };
}

async function installmentsOf(companyId, planId) {
  return (await db.execute({
    sql: 'SELECT * FROM installments WHERE company_id=? AND plan_id=? ORDER BY seq',
    args: [companyId, planId],
  })).rows;
}

// Keep plan status honest against the invoice money: a plan whose invoice
// is fully settled (paid or credited) completes; a void invoice cancels it.
async function reconcilePlan(row) {
  if (!row || row.status !== 'active') return row;
  const summary = paymentSummaryFrom({
    total: row.invoice_total, paid: row.invoice_paid, credited: row.invoice_credited, status: row.invoice_status,
  });
  if (row.invoice_status === 'void') {
    await db.batch([
      { sql: "UPDATE installments SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND plan_id=? AND status IN ('pending','partial')", args: [row.company_id, row.id] },
      { sql: "UPDATE installment_plans SET status='cancelled',cancel_reason='Invoice voided',cancelled_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='active'", args: [row.id, row.company_id] },
    ], 'write');
    return { ...row, status: 'cancelled', cancel_reason: 'Invoice voided' };
  }
  if (summary.pending <= 0) {
    await db.batch([
      { sql: "UPDATE installments SET paid_amount=amount,status='paid',updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND plan_id=? AND status IN ('pending','partial')", args: [row.company_id, row.id] },
      { sql: "UPDATE installment_plans SET status='completed',completed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='active'", args: [row.id, row.company_id] },
    ], 'write');
    return { ...row, status: 'completed' };
  }
  return row;
}

async function planById(identity, id, branchClause) {
  const scope = branchClause(identity, 'p.');
  const row = (await db.execute({
    sql: `${planSelect} WHERE p.id=? AND p.company_id=?${scope.sql}`,
    args: [id, identity.companyId, ...scope.args],
  })).rows[0] || null;
  return row ? reconcilePlan(row) : null;
}

async function planForInvoice(identity, invoiceId, branchClause, { activeOnly = false } = {}) {
  const scope = branchClause(identity, 'p.');
  const row = (await db.execute({
    sql: `${planSelect} WHERE p.invoice_id=? AND p.company_id=?${activeOnly ? " AND p.status='active'" : ''}${scope.sql}
      ORDER BY CASE p.status WHEN 'active' THEN 0 ELSE 1 END, p.created_at DESC LIMIT 1`,
    args: [invoiceId, identity.companyId, ...scope.args],
  })).rows[0] || null;
  return row ? reconcilePlan(row) : null;
}

// Allocate money to the earliest due unpaid qists of a plan. Returns the
// allocation rows created. Completes the plan when the schedule is full.
async function allocateToPlan(companyId, planId, paymentId, amountCents) {
  let left = Number(amountCents);
  const allocations = [];
  if (left <= 0) return allocations;
  const rows = (await db.execute({
    sql: `SELECT * FROM installments WHERE company_id=? AND plan_id=? AND status IN ('pending','partial')
      ORDER BY due_date, seq`,
    args: [companyId, planId],
  })).rows;
  const ops = [];
  for (const inst of rows) {
    if (left <= 0) break;
    const remaining = Number(inst.amount) - Number(inst.paid_amount || 0);
    if (remaining <= 0) continue;
    const take = Math.min(left, remaining);
    const paidAmount = Number(inst.paid_amount || 0) + take;
    const allocationId = randomUUID();
    ops.push(
      { sql: 'UPDATE installments SET paid_amount=?,status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?',
        args: [paidAmount, paidAmount >= Number(inst.amount) ? 'paid' : 'partial', inst.id, companyId] },
      { sql: 'INSERT INTO installment_allocations(id,company_id,plan_id,installment_id,payment_id,amount) VALUES(?,?,?,?,?,?)',
        args: [allocationId, companyId, planId, inst.id, paymentId || null, take] },
    );
    allocations.push({ id: allocationId, installmentId: inst.id, seq: Number(inst.seq), amount: take });
    left -= take;
  }
  if (ops.length) await db.batch(ops, 'write');
  const open = (await db.execute({
    sql: "SELECT COUNT(*) AS n FROM installments WHERE company_id=? AND plan_id=? AND status IN ('pending','partial')",
    args: [companyId, planId],
  })).rows[0];
  if (Number(open.n) === 0) {
    await db.execute({
      sql: "UPDATE installment_plans SET status='completed',completed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='active'",
      args: [planId, companyId],
    });
  }
  return allocations;
}

// Called from the plain invoice-payments endpoint so a payment recorded
// outside the plan still fills the earliest qists.
export async function allocatePaymentToActivePlan(companyId, invoiceId, paymentId, amountCents) {
  const plan = (await db.execute({
    sql: "SELECT id FROM installment_plans WHERE company_id=? AND invoice_id=? AND status='active' LIMIT 1",
    args: [companyId, invoiceId],
  })).rows[0];
  if (!plan) return [];
  return allocateToPlan(companyId, plan.id, paymentId, amountCents);
}

async function companyReminderContext(companyId) {
  const [company, settings, integration] = await Promise.all([
    db.execute({ sql: 'SELECT name FROM companies WHERE id=?', args: [companyId] }),
    db.execute({ sql: 'SELECT * FROM company_settings WHERE company_id=?', args: [companyId] }),
    db.execute({ sql: 'SELECT * FROM integration_settings WHERE company_id=?', args: [companyId] }).catch(() => ({ rows: [] })),
  ]);
  const s = settings.rows[0] || {};
  return {
    name: s.display_name || company.rows[0]?.name || '',
    settings: countdownSettings(s),
    integration: integration.rows[0] || {},
  };
}

// Overdue-qist sweep: inbox alert + team notifications + auto-WhatsApp to
// the invoice snapshot number, exactly once per installment. Throttled
// like the Phase L sweep on lazy calls; cron/manual force.
const sweepThrottle = new Map();
export async function sweepInstallmentReminders(companyId, { force = false, now = new Date() } = {}) {
  const result = { examined: 0, created: 0, whatsappQueued: 0, skipped: 0, throttled: false };
  const last = sweepThrottle.get(companyId) || 0;
  if (!force && now.getTime() - last < 5 * 60 * 1000) return { ...result, throttled: true };
  sweepThrottle.set(companyId, now.getTime());
  const { name: companyName, settings, integration } = await companyReminderContext(companyId);
  if (!settings.paymentCountdownEnabled) return result;
  const connected = whatsappConnected(integration);
  const asOf = now.toISOString().slice(0, 10);
  const rows = (await db.execute({
    sql: `SELECT inst.*, p.number AS plan_number, p.installment_count, p.branch_id, p.contact_id,
        i.number AS invoice_number, i.currency, i.total AS invoice_total, i.status AS invoice_status,
        i.customer_phone, ${paidDerivedSql('i')} AS invoice_paid, ${creditedDerivedSql('i')} AS invoice_credited,
        c.name AS contact_name, c.phone AS contact_phone, c.whatsapp_opt_out
      FROM installments inst
      JOIN installment_plans p ON p.id=inst.plan_id AND p.company_id=inst.company_id AND p.status='active'
      JOIN invoices i ON i.id=inst.invoice_id AND i.company_id=inst.company_id AND i.status!='void'
      LEFT JOIN contacts c ON c.id=p.contact_id AND c.company_id=inst.company_id
      WHERE inst.company_id=? AND inst.status IN ('pending','partial')
        AND inst.due_date<? AND inst.reminder_at IS NULL AND inst.paid_amount<inst.amount
      ORDER BY inst.due_date, inst.seq LIMIT 200`,
    args: [companyId, asOf],
  })).rows;
  for (const inst of rows) {
    result.examined++;
    const summary = paymentSummaryFrom({
      total: inst.invoice_total, paid: inst.invoice_paid, credited: inst.invoice_credited, status: inst.invoice_status,
    });
    if (summary.pending <= 0) { result.skipped++; continue; }
    // Claim this installment's one reminder.
    const claim = await db.execute({
      sql: 'UPDATE installments SET reminder_at=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND reminder_at IS NULL',
      args: [now.toISOString(), inst.id, companyId],
    });
    if (!claim.rowsAffected) { result.skipped++; continue; }
    result.created++;
    const remaining = Number(inst.amount) - Number(inst.paid_amount || 0);
    const customer = inst.contact_name || 'Walk-in customer';
    const phone = normalizePhone(inst.customer_phone || inst.contact_phone || '');
    const message = `Assalamualaikum ${inst.contact_name || 'customer'}, this is a payment reminder from ${companyName}. `
      + `Installment ${inst.seq} of ${inst.installment_count} (${inst.plan_number}) for invoice ${inst.invoice_number}: `
      + `${inst.currency} ${moneyText(remaining)} was due on ${inst.due_date} and is still unpaid. `
      + `Invoice pending total: ${inst.currency} ${moneyText(summary.pending)}. Please clear this installment at your earliest convenience. Thank you.`;
    const alert = `⚠ ${customer} missed installment ${inst.seq} of ${inst.installment_count} (${inst.plan_number}) on invoice ${inst.invoice_number} — `
      + `${inst.currency} ${moneyText(remaining)} due ${inst.due_date}, invoice pending ${inst.currency} ${moneyText(summary.pending)}.`;
    const threadId = randomUUID();
    await db.batch([
      { sql: `INSERT INTO inbox_threads(id,company_id,branch_id,contact_id,channel,subject,status) VALUES(?,?,?,?,'manual',?,'open')`,
        args: [threadId, companyId, inst.branch_id || null, inst.contact_id || null, `Installment overdue · ${inst.invoice_number} · ${inst.plan_number} #${inst.seq}`] },
      { sql: `INSERT INTO inbox_messages(id,thread_id,sender_type,sender_id,body) VALUES(?,?,'system',NULL,?)`,
        args: [randomUUID(), threadId, `${alert}\n\n${phone ? `Customer WhatsApp: +${phone}` : 'No WhatsApp number on this invoice — add the customer number to send the reminder.'}\n\nSuggested message:\n${message}`] },
      { sql: 'UPDATE installments SET inbox_thread_id=? WHERE id=? AND company_id=?', args: [threadId, inst.id, companyId] },
    ], 'write');
    await notifyRoles(companyId, ['owner', 'admin', 'manager', 'sales', 'accountant', 'cashier'], {
      kind: 'installment_overdue', title: `Installment overdue: ${inst.invoice_number} #${inst.seq}`,
      body: alert, linkView: 'Inbox', dedupeKey: `installment-overdue:${inst.id}`, branchId: inst.branch_id || null,
    }).catch(() => {});
    let waStatus = 'not_sent';
    if (!settings.paymentAutoWhatsapp) waStatus = 'auto_off';
    else if (Number(inst.whatsapp_opt_out || 0) === 1) waStatus = 'opted_out';
    else if (!validPhone(phone)) waStatus = 'no_number';
    else if (!connected) waStatus = 'not_connected';
    else {
      const queueId = randomUUID();
      const q = await db.execute({
        sql: `INSERT OR IGNORE INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,reference_id,contact_id,dedupe_key,status)
          VALUES(?,?,'whatsapp',?,?,?,'installment_reminder',?,?,?,'pending_provider')`,
        args: [queueId, companyId, phone, `Installment reminder: ${inst.invoice_number}`, message,
          inst.invoice_id, inst.contact_id || null, `installment-overdue:${inst.id}`],
      });
      waStatus = 'queued';
      if (q.rowsAffected) {
        result.whatsappQueued++;
        await db.execute({ sql: 'UPDATE installments SET delivery_queue_id=? WHERE id=? AND company_id=?', args: [queueId, inst.id, companyId] });
      }
    }
    await db.execute({
      sql: 'UPDATE installments SET reminder_whatsapp_status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?',
      args: [waStatus, inst.id, companyId],
    });
    try {
      await db.execute({
        sql: 'INSERT INTO audit_log(id,company_id,branch_id,user_id,action,entity_type,entity_id,details) VALUES(?,?,?,NULL,?,?,?,?)',
        args: [randomUUID(), companyId, inst.branch_id || null, 'installment_reminder_created', 'installment_plans', inst.plan_id,
          `${inst.plan_number} seq=${inst.seq} invoice=${inst.invoice_number} remaining=${remaining} whatsapp=${waStatus}`],
      });
    } catch {}
  }
  return result;
}

const createSchema = z.object({
  installments: z.number().int().min(2).max(60),
  frequency: z.enum(INSTALLMENT_FREQUENCIES).default('monthly'),
  firstDueDate: z.string().date(),
  downPayment: z.number().finite().nonnegative().max(100000000).default(0),
  downPaymentMethod: z.enum(['cash', 'card', 'bank', 'other']).default('cash'),
  customerPhone: z.string().trim().max(40).optional(),
  note: z.string().trim().max(400).optional(),
});
const paySchema = z.object({
  amount: z.number().positive().max(100000000),
  method: z.enum(['cash', 'card', 'bank', 'other']).default('cash'),
  reference: z.string().trim().max(120).optional(),
  note: z.string().trim().max(400).optional(),
  paymentDate: z.string().date().optional(),
  idempotencyKey: z.string().trim().min(8).max(120).optional(),
});
const rescheduleSchema = z.object({
  frequency: z.enum(INSTALLMENT_FREQUENCIES).optional(),
  firstDueDate: z.string().date().optional(),
  installments: z.number().int().min(1).max(60).optional(),
});

export function registerInstallments(app, H) {
  deps = H;
  const { auth, permit, branchClause } = H;
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { console.error('installments failed', req.path, e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' }); } };
  const writers = permit('owner', 'admin', 'manager', 'cashier', 'accountant');
  const managers = permit('owner', 'admin', 'manager', 'accountant');

  async function invoiceRow(identity, invoiceId) {
    const scope = branchClause(identity, 'i.');
    return (await db.execute({
      sql: `SELECT i.*, ${paidDerivedSql('i')} AS paid_derived, ${creditedDerivedSql('i')} AS credited_derived,
          c.name AS contact_name, c.phone AS contact_phone
        FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id
        WHERE i.id=? AND i.company_id=?${scope.sql}`,
      args: [invoiceId, identity.companyId, ...scope.args],
    })).rows[0] || null;
  }

  // Record money against the invoice exactly like the payments endpoint
  // (drawer for cash, journal, denormalized paid/status kept in step).
  // invoiceMoney: { invoiceId, total, paid, credited, status } (cents).
  async function recordPayment(identity, invoiceMoney, plan, { amountCents, method, reference, note, paymentDate, idempotencyKey }) {
    const paymentId = randomUUID();
    const summaryBefore = paymentSummaryFrom(invoiceMoney);
    const paid = summaryBefore.paidSoFar + amountCents;
    const pending = Math.max(0, summaryBefore.pending - amountCents);
    const status = pending === 0 ? 'paid' : 'partial';
    const drawer = (await db.execute({ sql: "SELECT id FROM pos_drawer_sessions WHERE company_id=? AND opened_by=? AND status='open' LIMIT 1", args: [identity.companyId, identity.sub] })).rows[0]; // Phase 5: all tenders, Z report
    await db.batch([
      { sql: `INSERT INTO payments(id,company_id,invoice_id,amount,method,reference,note,payment_date,received_by,drawer_session_id,idempotency_key,installment_plan_id)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [paymentId, identity.companyId, invoiceMoney.invoiceId, amountCents, method,
          reference || null, note || '', paymentDate || today(), identity.sub, drawer?.id || null,
          idempotencyKey || null, plan.id] },
      { sql: 'UPDATE invoices SET paid=?,status=? WHERE id=? AND company_id=?',
        args: [paid, status, invoiceMoney.invoiceId, identity.companyId] },
    ], 'write');
    if (deps?.postJournal) {
      await deps.postJournal(identity, {
        description: `Installment payment received (${plan.number})`, sourceType: 'invoice_payment', sourceId: paymentId,
        lines: [{ code: '1000', debit: amountCents }, { code: '1100', credit: amountCents }],
      });
    }
    return { paymentId, paid, pending, status };
  }

  async function planPayload(identity, row) {
    const fresh = await planById(identity, row.id, branchClause);
    return publicPlan(fresh || row, await installmentsOf(identity.companyId, row.id));
  }

  // Create a plan from invoice detail / POS unpaid-partial invoice.
  // Shared by the invoice endpoint and POS sale creation (allowExisting
  // makes a POS idempotent retry return the plan it already created).
  async function createPlan(identity, invoiceId, raw, { allowExisting = false } = {}) {
    const fail = (status, message, extra = {}) => { throw Object.assign(new Error(message), { status, ...extra }); };
    const p = createSchema.safeParse(raw || {});
    if (!p.success) fail(400, p.error.issues[0]?.message || 'Check the installment plan details.');
    const invoice = await invoiceRow(identity, invoiceId);
    if (!invoice) fail(404, 'Invoice not found.');
    if (invoice.status === 'void') fail(409, 'A void invoice cannot have an installment plan.');
    const summary = paymentSummaryFrom({ total: invoice.total, paid: invoice.paid_derived, credited: invoice.credited_derived, status: invoice.status });
    if (summary.pending <= 0) fail(409, 'This invoice is already fully paid — no balance to split into installments.');
    const existing = await planForInvoice(identity, invoice.id, branchClause, { activeOnly: true });
    if (existing && existing.status === 'active') {
      if (allowExisting) return { plan: publicPlan(existing, await installmentsOf(identity.companyId, existing.id)), downPayment: null, sweep: null, existing: true };
      fail(409, `Invoice ${invoice.number} already has active installment plan ${existing.number}. Cancel or reschedule it first.`, { planId: existing.id });
    }
    const down = cents(p.data.downPayment || 0);
    if (down >= summary.pending) {
      fail(400, 'Down payment must be less than the pending balance. Record a normal payment to settle the invoice in full.');
    }
    const financed = summary.pending - down;
    if (financed < p.data.installments) {
      fail(400, 'The pending balance is too small to split into that many installments (each qist must be at least 0.01).');
    }
    if (p.data.customerPhone && !validPhone(p.data.customerPhone)) {
      fail(400, 'Enter a valid WhatsApp number with country code, or leave it blank.');
    }
    const maxRow = (await db.execute({
      sql: `SELECT COALESCE(MAX(CAST(substr(number,5) AS INTEGER)),0) AS n
        FROM installment_plans WHERE company_id=? AND number LIKE 'QST-%'`,
      args: [identity.companyId],
    })).rows[0];
    const number = `QST-${String(Number(maxRow.n || 0) + 1).padStart(5, '0')}`;
    const planId = randomUUID();
    const amounts = splitInstallments(financed, p.data.installments);
    const dates = scheduleDates(p.data.firstDueDate, p.data.frequency, p.data.installments);
    try {
      await db.batch([
        { sql: `INSERT INTO installment_plans(id,company_id,branch_id,invoice_id,contact_id,number,status,frequency,
              installment_count,first_due_date,financed_amount,down_payment,currency,note,created_by)
            VALUES(?,?,?,?,?,?,'active',?,?,?,?,?,?,?,?)`,
          args: [planId, identity.companyId, invoice.branch_id || null, invoice.id, invoice.contact_id || null,
            number, p.data.frequency, p.data.installments, p.data.firstDueDate, financed, down,
            invoice.currency, p.data.note || '', identity.sub] },
        ...amounts.map((amount, i) => ({
          sql: `INSERT INTO installments(id,company_id,plan_id,invoice_id,seq,due_date,amount)
            VALUES(?,?,?,?,?,?,?)`,
          args: [randomUUID(), identity.companyId, planId, invoice.id, i + 1, dates[i], amount],
        })),
        ...(p.data.customerPhone
          ? [{ sql: 'UPDATE invoices SET customer_phone=? WHERE id=? AND company_id=?',
              args: [normalizePhone(p.data.customerPhone), invoice.id, identity.companyId] }]
          : []),
      ], 'write');
    } catch (e) {
      if (String(e.message || '').includes('UNIQUE')) {
        const raced = allowExisting ? await planForInvoice(identity, invoice.id, branchClause, { activeOnly: true }) : null;
        if (raced) return { plan: publicPlan(raced, await installmentsOf(identity.companyId, raced.id)), downPayment: null, sweep: null, existing: true };
        fail(409, `Invoice ${invoice.number} already has an active installment plan.`);
      }
      throw e;
    }
    let downPayment = null;
    if (down > 0) {
      downPayment = await recordPayment(identity,
        { invoiceId: invoice.id, total: invoice.total, paid: invoice.paid_derived, credited: invoice.credited_derived, status: invoice.status },
        { id: planId, number }, {
        amountCents: down, method: p.data.downPaymentMethod,
        note: `Down payment · installment plan ${number}`,
      });
    }
    await audit(identity, 'installment_plan_created', 'installment_plans', planId,
      `${number} invoice=${invoice.number} financed=${financed} down=${down} count=${p.data.installments} ${p.data.frequency} first=${p.data.firstDueDate}`);
    const sweep = await sweepInstallmentReminders(identity.companyId).catch(() => null);
    const row = await planById(identity, planId, branchClause);
    return { plan: publicPlan(row, await installmentsOf(identity.companyId, planId)), downPayment, sweep, existing: false };
  }
  createInstallmentPlan = createPlan;

  app.post('/api/invoices/:id/installment-plan', auth, writers, wrap(async (req, res) => {
    try {
      const { plan, downPayment, sweep } = await createPlan(req.identity, req.params.id, req.body || {});
      res.status(201).json({ plan, downPayment, sweep });
    } catch (e) {
      if (e.status) return res.status(e.status).json({ error: e.message, ...(e.planId ? { planId: e.planId } : {}) });
      throw e;
    }
  }));

  // Plan (active, else latest) for one invoice — invoice detail panel.
  app.get('/api/invoices/:id/installment-plan', auth, wrap(async (req, res) => {
    const invoice = await invoiceRow(req.identity, req.params.id);
    if (!invoice) return res.status(404).json({ error: 'Invoice not found.' });
    await sweepInstallmentReminders(req.identity.companyId).catch(() => {});
    const row = await planForInvoice(req.identity, invoice.id, branchClause);
    res.json({
      plan: row ? publicPlan(row, await installmentsOf(req.identity.companyId, row.id)) : null,
      invoice: {
        id: invoice.id, number: invoice.number, currency: invoice.currency,
        ...paymentSummaryFrom({ total: invoice.total, paid: invoice.paid_derived, credited: invoice.credited_derived, status: invoice.status }),
        customerPhone: invoice.customer_phone || invoice.contact_phone || '',
        customerName: invoice.contact_name || 'Walk-in customer',
      },
    });
  }));

  // Installments list / report: due this week + overdue totals.
  app.get('/api/installment-plans', auth, wrap(async (req, res) => {
    await sweepInstallmentReminders(req.identity.companyId).catch(() => {});
    const scope = branchClause(req.identity, 'p.');
    const status = ['active', 'completed', 'cancelled'].includes(req.query.status) ? req.query.status : null;
    const rows = (await db.execute({
      sql: `${planSelect} WHERE p.company_id=?${scope.sql}${status ? ' AND p.status=?' : ''}
        ORDER BY CASE p.status WHEN 'active' THEN 0 WHEN 'completed' THEN 1 ELSE 2 END, p.created_at DESC LIMIT 300`,
      args: [req.identity.companyId, ...scope.args, ...(status ? [status] : [])],
    })).rows;
    const plans = [];
    for (const row of rows) {
      const fresh = await reconcilePlan(row);
      plans.push(publicPlan(fresh, await installmentsOf(req.identity.companyId, row.id)));
    }
    const asOf = today(), weekEnd = addDays(asOf, 7);
    let dueThisWeekCount = 0, dueThisWeekAmount = 0, overdueCount = 0, overdueAmount = 0, outstanding = 0;
    for (const plan of plans) {
      if (plan.status !== 'active') continue;
      outstanding += plan.scheduleRemaining;
      for (const inst of plan.installments) {
        if (inst.remaining <= 0 || inst.status === 'cancelled') continue;
        if (inst.dueDate < asOf) { overdueCount++; overdueAmount += inst.remaining; }
        else if (inst.dueDate < weekEnd) { dueThisWeekCount++; dueThisWeekAmount += inst.remaining; }
      }
    }
    const filter = req.query.filter;
    const shown = filter === 'overdue' ? plans.filter(x => x.overdueCount > 0)
      : filter === 'due-week' ? plans.filter(x => x.status === 'active' && x.installments.some(i => i.remaining > 0 && i.dueDate >= asOf && i.dueDate < weekEnd))
      : plans;
    res.json({
      plans: shown,
      summary: {
        activePlans: plans.filter(x => x.status === 'active').length,
        dueThisWeekCount, dueThisWeekAmount, overdueCount, overdueAmount, outstanding,
        asOf, weekEnd,
      },
    });
  }));

  app.get('/api/installment-plans/:id', auth, wrap(async (req, res) => {
    const row = await planById(req.identity, req.params.id, branchClause);
    if (!row) return res.status(404).json({ error: 'Installment plan not found.' });
    const allocations = (await db.execute({
      sql: `SELECT a.id,a.amount,a.created_at,a.payment_id,inst.seq AS installment_seq
        FROM installment_allocations a LEFT JOIN installments inst ON inst.id=a.installment_id
        WHERE a.company_id=? AND a.plan_id=? ORDER BY a.created_at, a.rowid`,
      args: [req.identity.companyId, row.id],
    })).rows;
    res.json({ plan: publicPlan(row, await installmentsOf(req.identity.companyId, row.id)), allocations });
  }));

  // Pay a qist (full or partial): allocates to the earliest due first.
  app.post('/api/installment-plans/:id/pay', auth, writers, wrap(async (req, res) => {
    const p = paySchema.safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: 'Enter a valid installment payment amount and method.' });
    const row = await planById(req.identity, req.params.id, branchClause);
    if (!row) return res.status(404).json({ error: 'Installment plan not found.' });
    if (row.status !== 'active') return res.status(409).json({ error: `This installment plan is ${row.status} and cannot take payments.` });
    if (row.invoice_status === 'void') return res.status(409).json({ error: 'This invoice is void and cannot take payments.' });
    let amount = cents(p.data.amount);
    if (p.data.idempotencyKey) {
      const prior = (await db.execute({
        sql: 'SELECT id,amount,method FROM payments WHERE company_id=? AND invoice_id=? AND idempotency_key=?',
        args: [req.identity.companyId, row.invoice_id, p.data.idempotencyKey],
      })).rows[0];
      if (prior) {
        return res.status(201).json({
          payment: { id: prior.id, amount: Number(prior.amount), method: prior.method },
          duplicate: true, plan: await planPayload(req.identity, row),
        });
      }
    }
    const installments = await installmentsOf(req.identity.companyId, row.id);
    const scheduleRemaining = installments
      .filter(x => x.status !== 'cancelled')
      .reduce((n, x) => n + Math.max(0, Number(x.amount) - Number(x.paid_amount || 0)), 0);
    const summary = paymentSummaryFrom({ total: row.invoice_total, paid: row.invoice_paid, credited: row.invoice_credited, status: row.invoice_status });
    const cap = Math.min(scheduleRemaining, summary.pending);
    if (cap <= 0) return res.status(409).json({ error: 'Nothing is pending on this installment plan.' });
    // Epsilon close-out: within 2 cents of the pending cap records the
    // exact cap and closes the plan (no 0.02 pending at "100%").
    if (Math.abs(cap - amount) <= 2) amount = cap;
    if (amount > cap) {
      return res.status(400).json({ error: `Payment is greater than the pending installment balance (${(cap / 100).toFixed(2)} pending on plan ${row.number}).` });
    }
    const recorded = await recordPayment(req.identity,
      { invoiceId: row.invoice_id, total: row.invoice_total, paid: row.invoice_paid, credited: row.invoice_credited, status: row.invoice_status },
      row, {
      amountCents: amount, method: p.data.method, reference: p.data.reference,
      note: p.data.note || `Installment payment · ${row.number}`,
      paymentDate: p.data.paymentDate, idempotencyKey: p.data.idempotencyKey,
    });
    const allocations = await allocateToPlan(req.identity.companyId, row.id, recorded.paymentId, amount);
    await audit(req.identity, 'installment_paid', 'installment_plans', row.id,
      `${row.number} invoice=${row.invoice_number} amount=${amount} method=${p.data.method} allocations=${allocations.map(a => `#${a.seq}:${a.amount}`).join(',')} pending=${recorded.pending}`);
    res.status(201).json({
      payment: { id: recorded.paymentId, amount, method: p.data.method, paymentDate: p.data.paymentDate || today() },
      allocations, paid: recorded.paid, pending: recorded.pending, status: recorded.status,
      plan: await planPayload(req.identity, row),
    });
  }));

  // Edit / reschedule the remaining qists: re-split the unpaid remainder
  // over a new count/frequency from a new first due date. Paid qists and
  // payment history stay exactly as they were.
  app.patch('/api/installment-plans/:id/reschedule', auth, writers, wrap(async (req, res) => {
    const p = rescheduleSchema.safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the reschedule details.' });
    if (!p.data.frequency && !p.data.firstDueDate && !p.data.installments) {
      return res.status(400).json({ error: 'Change the frequency, first due date or number of remaining installments.' });
    }
    const row = await planById(req.identity, req.params.id, branchClause);
    if (!row) return res.status(404).json({ error: 'Installment plan not found.' });
    if (row.status !== 'active') return res.status(409).json({ error: `A ${row.status} installment plan cannot be rescheduled.` });
    const installments = await installmentsOf(req.identity.companyId, row.id);
    const unpaid = installments.filter(x => ['pending', 'partial'].includes(x.status));
    const paidCount = installments.filter(x => x.status === 'paid').length;
    const remaining = unpaid.reduce((n, x) => n + Math.max(0, Number(x.amount) - Number(x.paid_amount || 0)), 0);
    if (remaining <= 0 || !unpaid.length) return res.status(409).json({ error: 'No unpaid installments remain to reschedule.' });
    const count = p.data.installments || unpaid.length;
    if (remaining < count) {
      return res.status(400).json({ error: 'The remaining balance is too small to split into that many installments (each qist must be at least 0.01).' });
    }
    const frequency = p.data.frequency || row.frequency;
    const firstDueDate = p.data.firstDueDate || unpaid[0].due_date;
    const amounts = splitInstallments(remaining, count);
    const dates = scheduleDates(firstDueDate, frequency, count);
    const startSeq = paidCount + 1;
    await db.batch([
      { sql: "DELETE FROM installments WHERE company_id=? AND plan_id=? AND status IN ('pending','partial')",
        args: [req.identity.companyId, row.id] },
      ...amounts.map((amount, i) => ({
        sql: 'INSERT INTO installments(id,company_id,plan_id,invoice_id,seq,due_date,amount) VALUES(?,?,?,?,?,?,?)',
        args: [randomUUID(), req.identity.companyId, row.id, row.invoice_id, startSeq + i, dates[i], amount],
      })),
      { sql: `UPDATE installment_plans SET frequency=?,first_due_date=?,installment_count=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=?`,
        args: [frequency, firstDueDate, paidCount + count, row.id, req.identity.companyId] },
    ], 'write');
    await audit(req.identity, 'installment_plan_rescheduled', 'installment_plans', row.id,
      `${row.number} remaining=${remaining} count=${count} ${frequency} first=${firstDueDate}`);
    const sweep = await sweepInstallmentReminders(req.identity.companyId).catch(() => null);
    res.json({ plan: await planPayload(req.identity, row), sweep });
  }));

  app.post('/api/installment-plans/:id/cancel', auth, managers, wrap(async (req, res) => {
    const p = z.object({ reason: z.string().trim().max(400).optional() }).safeParse(req.body || {});
    const row = await planById(req.identity, req.params.id, branchClause);
    if (!row) return res.status(404).json({ error: 'Installment plan not found.' });
    if (row.status !== 'active') return res.status(409).json({ error: `This installment plan is already ${row.status}.` });
    await db.batch([
      { sql: "UPDATE installments SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND plan_id=? AND status IN ('pending','partial')",
        args: [req.identity.companyId, row.id] },
      { sql: `UPDATE installment_plans SET status='cancelled',cancel_reason=?,cancelled_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND status='active'`,
        args: [p.data?.reason || '', row.id, req.identity.companyId] },
    ], 'write');
    await audit(req.identity, 'installment_plan_cancelled', 'installment_plans', row.id,
      `${row.number} invoice=${row.invoice_number}${p.data?.reason ? ` reason=${p.data.reason}` : ''}`);
    res.json({ plan: await planPayload(req.identity, row) });
  }));

  // Customer statement data: invoice, plan schedule, payments, pending.
  app.get('/api/installment-plans/:id/statement', auth, wrap(async (req, res) => {
    const row = await planById(req.identity, req.params.id, branchClause);
    if (!row) return res.status(404).json({ error: 'Installment plan not found.' });
    const [lines, payments, allocations, settings] = await Promise.all([
      db.execute({
        sql: 'SELECT description,quantity,unit_price,line_total,tax_amount FROM invoice_lines WHERE invoice_id=? ORDER BY rowid',
        args: [row.invoice_id],
      }),
      db.execute({
        sql: `SELECT pay.id,pay.amount,pay.method,pay.reference,pay.note,pay.payment_date,pay.created_at,
            pay.installment_plan_id,u.name AS received_by
          FROM payments pay LEFT JOIN users u ON u.id=pay.received_by
          WHERE pay.company_id=? AND pay.invoice_id=? ORDER BY COALESCE(pay.payment_date,substr(pay.created_at,1,10)),pay.created_at,pay.rowid`,
        args: [req.identity.companyId, row.invoice_id],
      }),
      db.execute({
        sql: `SELECT a.payment_id,a.amount,inst.seq AS installment_seq FROM installment_allocations a
          LEFT JOIN installments inst ON inst.id=a.installment_id
          WHERE a.company_id=? AND a.plan_id=? ORDER BY a.created_at,a.rowid`,
        args: [req.identity.companyId, row.id],
      }),
      deps?.getCompanySettings ? deps.getCompanySettings(req.identity.companyId).catch(() => null) : Promise.resolve(null),
    ]);
    const plan = publicPlan(row, await installmentsOf(req.identity.companyId, row.id));
    const allocByPayment = new Map();
    for (const a of allocations.rows) {
      if (!a.payment_id) continue;
      if (!allocByPayment.has(a.payment_id)) allocByPayment.set(a.payment_id, []);
      allocByPayment.get(a.payment_id).push({ seq: a.installment_seq, amount: Number(a.amount) });
    }
    res.json({
      statement: {
        generatedAt: new Date().toISOString(),
        company: {
          name: settings?.displayName || settings?.sellerLegalName || '',
          address: settings?.address || '', phone: settings?.phone || '', email: settings?.email || '',
          vatNumber: settings?.vatNumber || '', currencyCode: settings?.currencyCode || plan.currency,
        },
        customer: { name: plan.customerName, phone: plan.customerPhone, contactId: plan.contactId },
        invoice: {
          id: row.invoice_id, number: row.invoice_number, status: plan.invoiceStatus,
          total: plan.invoiceTotal, paid: plan.invoicePaid, credited: plan.invoiceCredited,
          pending: plan.invoicePending, currency: plan.currency, lines: lines.rows,
        },
        plan,
        payments: payments.rows.map(pay => ({
          id: pay.id, amount: Number(pay.amount), method: pay.method, reference: pay.reference || '',
          note: pay.note || '', date: pay.payment_date || String(pay.created_at || '').slice(0, 10),
          receivedBy: pay.received_by || '',
          isDownPayment: pay.installment_plan_id === row.id && /down payment/i.test(pay.note || ''),
          allocations: allocByPayment.get(pay.id) || [],
        })),
      },
    });
  }));

  // Manual overdue sweep (cron uses sweepInstallmentReminders directly).
  app.post('/api/installment-plans/sweep-reminders', auth, managers, wrap(async (req, res) => {
    const sweep = await sweepInstallmentReminders(req.identity.companyId, { force: true });
    res.json({ ok: true, ...sweep });
  }));
}
