// Phase L: invoice payment countdown + overdue reminders.
// Settings live on company_settings; each invoice freezes payment_deadline
// (and customer_phone snapshot) at issue time. Expiry sweep is idempotent
// per reminder cycle: inbox thread + team notifications exactly once, plus
// an auto-WhatsApp queue entry when the company WhatsApp is connected and
// the invoice carries a customer number. Manual send from the inbox works
// with an entered number, with a wa.me fallback when WhatsApp is not
// connected through the API.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from './db.js';
import { paidDerivedSql, creditedDerivedSql, pendingDerivedSql, withPaymentSummary, paymentSummaryFrom } from './payment-summary.js';
import { notifyRoles, audit } from './phase-a.js';

export const DEFAULT_REMINDER_TEMPLATE =
  'Assalamualaikum {customer}, this is a payment reminder from {company}. Invoice {invoice}: paid {paid} {currency}, pending {pending} {currency} is still unpaid (due {due_date}, {days_overdue} day(s) overdue). Please clear the payment at your earliest convenience. Thank you.';

export function normalizePhone(raw) {
  let digits = String(raw || '').replace(/[^0-9]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  // Saudi local formats: 05xxxxxxxx / 5xxxxxxxx are saved with the +966
  // country code so WhatsApp/reminders always have a full number.
  if (/^05\d{8}$/.test(digits)) digits = '966' + digits.slice(1);
  else if (/^5\d{8}$/.test(digits)) digits = '966' + digits;
  return digits;
}
export const validPhone = raw => { const d = normalizePhone(raw); return d.length >= 7 && d.length <= 15; };

export function countdownSettings(row = {}) {
  return {
    paymentCountdownEnabled: row.payment_countdown_enabled === undefined || row.payment_countdown_enabled === null
      ? true : Number(row.payment_countdown_enabled) === 1,
    paymentCountdownValue: Math.max(1, Number(row.payment_countdown_value || 7)),
    paymentCountdownUnit: row.payment_countdown_unit === 'hours' ? 'hours' : 'days',
    paymentAutoWhatsapp: row.payment_auto_whatsapp === undefined || row.payment_auto_whatsapp === null
      ? true : Number(row.payment_auto_whatsapp) === 1,
    paymentReminderTemplate: row.payment_reminder_template || DEFAULT_REMINDER_TEMPLATE,
    paymentRepeatDays: Math.max(0, Number(row.payment_repeat_days || 0)),
    paymentRepeatMax: Math.max(0, Number(row.payment_repeat_max || 0)),
  };
}

export function paymentDeadlineFor(settings, issuedAtIso, dueDate) {
  if (!settings.paymentCountdownEnabled) return null;
  const ms = settings.paymentCountdownValue * (settings.paymentCountdownUnit === 'hours' ? 3600000 : 86400000);
  let deadline = new Date(new Date(issuedAtIso).getTime() + ms);
  if (dueDate) {
    const due = new Date(`${String(dueDate).slice(0, 10)}T23:59:59.000Z`);
    if (!Number.isNaN(due.getTime()) && due > deadline) deadline = due;
  }
  return deadline.toISOString();
}

const moneyText = cents => (Number(cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function renderReminder(template, { customer, invoice, amountCents, paidCents = 0, totalCents = 0, currency, company, deadline, dueDate = null, now = new Date() }) {
  // Customer-facing dates are the PAYMENT DUE date. The reminder
  // countdown deadline only decides when this message fires; using it
  // for {due_date}/days_overdue told a customer due in 14 days that
  // they were due (and barely overdue) at the 30-day reminder.
  const dueInstant = dueDate ? new Date(`${String(dueDate).slice(0, 10)}T23:59:59.000Z`) : new Date(deadline);
  const daysOverdue = Math.max(0, Math.ceil((now.getTime() - dueInstant.getTime()) / 86400000));
  return String(template || DEFAULT_REMINDER_TEMPLATE)
    .replaceAll('{customer}', customer || 'customer')
    .replaceAll('{invoice}', invoice || '')
    .replaceAll('{amount}', moneyText(amountCents))
    .replaceAll('{pending}', moneyText(amountCents))
    .replaceAll('{paid}', moneyText(paidCents))
    .replaceAll('{total}', moneyText(totalCents))
    .replaceAll('{currency}', currency || '')
    .replaceAll('{company}', company || '')
    .replaceAll('{days_overdue}', String(daysOverdue))
    .replaceAll('{due_date}', String(dueDate || deadline || '').slice(0, 10));
}

async function companyRow(companyId) {
  const [company, settings, integration] = await Promise.all([
    db.execute({ sql: 'SELECT name FROM companies WHERE id=?', args: [companyId] }),
    db.execute({ sql: 'SELECT * FROM company_settings WHERE company_id=?', args: [companyId] }),
    db.execute({ sql: 'SELECT * FROM integration_settings WHERE company_id=?', args: [companyId] }).catch(() => ({ rows: [] })),
  ]);
  const s = settings.rows[0] || {};
  return {
    name: s.display_name || company.rows[0]?.name || '',
    currencyCode: s.currency_code || 'SAR',
    settings: countdownSettings(s),
    integration: integration.rows[0] || {},
  };
}

export function whatsappConnected(integration = {}) {
  if (integration.whatsapp_access_token_enc && integration.whatsapp_phone_number_id) return true;
  return !!(process.env.WHATSAPP_ACCESS_TOKEN && integration.whatsapp_phone_number_id);
}

const balanceOf = inv => paymentSummaryFrom(inv).pending; // derived from payments/refunds/credits, never denormalized columns

// Backfill a deadline for invoices issued before Phase L (or while the
// countdown was off at issue but the invoice has none): computed from the
// original issue time so an old unpaid invoice can already be overdue.
async function ensureDeadline(inv, settings) {
  if (inv.payment_deadline || !settings.paymentCountdownEnabled) return inv.payment_deadline || null;
  const issued = inv.created_at ? new Date(String(inv.created_at).replace(' ', 'T') + (String(inv.created_at).includes('T') ? '' : 'Z')).toISOString() : new Date().toISOString();
  const deadline = paymentDeadlineFor(settings, issued, inv.due_date);
  if (deadline) await db.execute({ sql: 'UPDATE invoices SET payment_deadline=? WHERE id=? AND company_id=? AND payment_deadline IS NULL', args: [deadline, inv.id, inv.company_id] });
  return deadline;
}

// Phase O: the sweep used to run on EVERY invoices/inbox list load and did
// one sequential query per unpaid invoice (prior-reminder lookup), so a
// company with 100 unpaid invoices paid 100+ sequential Turso round trips
// before the list could render — the main "data updates feel slow" cause.
// Now: candidates are filtered to overdue-only in SQL, prior counts come
// from one aggregate join, deadline backfills are batched, and repeat
// sweeps for the same company are throttled (cron/manual sweep bypass).
const sweepThrottle = new Map();
export async function sweepInvoiceReminders(companyId, now = new Date(), { force = false } = {}) {
  const last = sweepThrottle.get(companyId) || 0;
  if (!force && now.getTime() - last < 5 * 60 * 1000) {
    return { examined: 0, created: 0, whatsappQueued: 0, skipped: 0, throttled: true };
  }
  sweepThrottle.set(companyId, now.getTime());
  const { name: companyName, settings, integration } = await companyRow(companyId);
  const result = { examined: 0, created: 0, whatsappQueued: 0, skipped: 0 };
  if (!settings.paymentCountdownEnabled) return result;
  const connected = whatsappConnected(integration);
  const nowIso = now.toISOString();
  const rows = (await db.execute({
    sql: `SELECT i.*, ${paidDerivedSql('i')} AS paid_derived, ${creditedDerivedSql('i')} AS credited_derived,
        c.name AS contact_name, c.phone AS contact_phone, c.whatsapp_opt_out,
        COALESCE(rem.n,0) AS prior_count, rem.last_at AS prior_last_at
      FROM invoices i
      LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id
      LEFT JOIN (SELECT invoice_id, COUNT(*) AS n, MAX(created_at) AS last_at
                 FROM invoice_payment_reminders WHERE company_id=? GROUP BY invoice_id) rem
        ON rem.invoice_id=i.id
      WHERE i.company_id=? AND i.status != 'void' AND ${pendingDerivedSql('i')} > 0
        AND NOT EXISTS (SELECT 1 FROM installment_plans ip WHERE ip.invoice_id=i.id AND ip.company_id=i.company_id AND ip.status='active')
        AND (i.payment_reminder_snoozed_until IS NULL OR i.payment_reminder_snoozed_until <= ?)
        AND ((i.payment_deadline IS NOT NULL AND i.payment_deadline <= ?)
          OR (i.payment_deadline IS NULL AND i.due_date IS NOT NULL AND i.due_date < date(?))
          OR i.payment_deadline IS NULL)
      ORDER BY i.created_at LIMIT 500`,
    args: [companyId, companyId, nowIso, nowIso, nowIso],
  })).rows;
  // Backfill missing deadlines in one batch, keep only actually-overdue.
  const backfill = [];
  const overdue = [];
  for (const inv of rows) {
    result.examined++;
    let deadline = inv.payment_deadline;
    if (!deadline) {
      const issued = inv.created_at ? new Date(String(inv.created_at).replace(' ', 'T') + (String(inv.created_at).includes('T') ? '' : 'Z')).toISOString() : nowIso;
      deadline = paymentDeadlineFor(settings, issued, inv.due_date);
      if (deadline) backfill.push({ sql: 'UPDATE invoices SET payment_deadline=? WHERE id=? AND company_id=? AND payment_deadline IS NULL', args: [deadline, inv.id, companyId] });
    }
    if (!deadline || new Date(deadline) > now) { result.skipped++; continue; }
    overdue.push({ inv, deadline });
  }
  if (backfill.length) await db.batch(backfill, 'write').catch(() => {});
  for (const { inv, deadline } of overdue) {
    const count = Number(inv.prior_count || 0);
    if (count > 0) {
      if (!settings.paymentRepeatDays) { result.skipped++; continue; }
      if (settings.paymentRepeatMax > 0 && count >= settings.paymentRepeatMax) { result.skipped++; continue; }
      const lastAt = inv.prior_last_at ? new Date(String(inv.prior_last_at).replace(' ', 'T') + 'Z') : null;
      if (lastAt && lastAt.getTime() + settings.paymentRepeatDays * 86400000 > now.getTime()) { result.skipped++; continue; }
    }
    const cycle = count + 1;
    const balance = balanceOf(inv);
    const customer = inv.contact_name || 'Walk-in customer';
    const phone = normalizePhone(inv.customer_phone || inv.contact_phone || '');
    const message = renderReminder(settings.paymentReminderTemplate, {
      customer: inv.contact_name || 'customer', invoice: inv.number, amountCents: balance, paidCents: paymentSummaryFrom(inv).paidSoFar, totalCents: Number(inv.total||0), currency: inv.currency, company: companyName, deadline, dueDate: inv.due_date || null, now,
    });
    const reminderId = randomUUID();
    const inserted = await db.execute({
      sql: `INSERT OR IGNORE INTO invoice_payment_reminders
        (id,company_id,branch_id,invoice_id,contact_id,cycle,status,whatsapp_status,phone,message,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'open','not_sent',?,?,?,?)`,
      args: [reminderId, companyId, inv.branch_id || null, inv.id, inv.contact_id || null, cycle, phone, message, now.toISOString(), now.toISOString()],
    });
    if (!inserted.rowsAffected) { result.skipped++; continue; } // another sweep won this cycle
    result.created++;

    // Inbox: a system thread the team can open, plus bell notifications.
    const threadId = randomUUID();
    const alert = `⚠ ${customer} hasn't cleared payment for invoice ${inv.number} — Paid ${inv.currency} ${moneyText(paymentSummaryFrom(inv).paidSoFar)} of ${inv.currency} ${moneyText(Number(inv.total||0))}, Pending ${inv.currency} ${moneyText(balance)}${inv.due_date ? `, payment due ${String(inv.due_date).slice(0, 10)}` : ''} — reminder countdown ended ${String(deadline).slice(0, 10)}.`;
    await db.batch([
      { sql: `INSERT INTO inbox_threads(id,company_id,branch_id,contact_id,channel,subject,status) VALUES(?,?,?,?,'manual',?,'open')`,
        args: [threadId, companyId, inv.branch_id || null, inv.contact_id || null, `Payment overdue · ${inv.number}`] },
      { sql: `INSERT INTO inbox_messages(id,thread_id,sender_type,sender_id,body) VALUES(?,?,'system',NULL,?)`,
        args: [randomUUID(), threadId, `${alert}\n\n${phone ? `Customer WhatsApp: +${phone}` : 'No WhatsApp number on this invoice — add the customer number to send the reminder.'}\n\nSuggested message:\n${message}`] },
      { sql: 'UPDATE invoice_payment_reminders SET inbox_thread_id=? WHERE id=?', args: [threadId, reminderId] },
      { sql: 'UPDATE invoices SET payment_reminder_count=?, payment_last_reminded_at=? WHERE id=? AND company_id=?',
        args: [cycle, now.toISOString(), inv.id, companyId] },
    ], 'write');
    await notifyRoles(companyId, ['owner', 'admin', 'manager', 'sales', 'accountant'], {
      kind: 'invoice_overdue', title: `Payment overdue: ${inv.number}`, body: alert,
      linkView: 'Inbox', dedupeKey: `invoice-overdue:${reminderId}`, branchId: inv.branch_id || null,
    });

    // Auto-WhatsApp to the number snapshotted on the invoice.
    let waStatus = 'not_sent';
    if (!settings.paymentAutoWhatsapp) waStatus = 'auto_off';
    else if (Number(inv.whatsapp_opt_out || 0) === 1) waStatus = 'opted_out';
    else if (!validPhone(phone)) waStatus = 'no_number';
    else if (!connected) waStatus = 'not_connected';
    else {
      const queueId = randomUUID();
      const q = await db.execute({
        sql: `INSERT OR IGNORE INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,reference_id,contact_id,dedupe_key,status)
          VALUES(?,?,'whatsapp',?,?,?,'invoice_payment_reminder',?,?,?,'pending_provider')`,
        args: [queueId, companyId, phone, `Payment reminder: ${inv.number}`, message, inv.id, inv.contact_id || null, `invoice-overdue:${reminderId}`],
      });
      if (q.rowsAffected) {
        waStatus = 'queued'; result.whatsappQueued++;
        await db.execute({ sql: 'UPDATE invoice_payment_reminders SET delivery_queue_id=? WHERE id=?', args: [queueId, reminderId] });
      } else waStatus = 'queued';
    }
    await db.execute({ sql: 'UPDATE invoice_payment_reminders SET whatsapp_status=?, updated_at=? WHERE id=?', args: [waStatus, now.toISOString(), reminderId] });
    try {
      await db.execute({ sql: 'INSERT INTO audit_log(id,company_id,branch_id,user_id,action,entity_type,entity_id,details) VALUES(?,?,?,NULL,?,?,?,?)',
        args: [randomUUID(), companyId, inv.branch_id || null, 'invoice_payment_reminder_created', 'invoices', inv.id,
          `${inv.number} cycle=${cycle} balance=${balance} whatsapp=${waStatus}`] });
    } catch {}
  }
  return result;
}

const SEND_ROLES = ['owner', 'admin', 'manager', 'sales', 'accountant', 'cashier']; // cashier: POS unpaid list + reminder send (Phase M)

export function registerPhaseL(app, H) {
  const { auth, permit, branchClause } = H;
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { console.error('phase-l failed', req.path, e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' }); } };

  const reminderRow = async (req, id) => {
    const scope = branchClause(req.identity, 'r.');
    return (await db.execute({
      sql: `SELECT r.*, i.number AS invoice_number, i.currency, i.total, ${paidDerivedSql('i')} AS paid, ${creditedDerivedSql('i')} AS credited, i.payment_deadline, i.due_date, i.customer_phone,
          c.name AS contact_name, c.phone AS contact_phone, c.whatsapp_opt_out
        FROM invoice_payment_reminders r
        JOIN invoices i ON i.id=r.invoice_id AND i.company_id=r.company_id
        LEFT JOIN contacts c ON c.id=r.contact_id AND c.company_id=r.company_id
        WHERE r.id=? AND r.company_id=?${scope.sql}`,
      args: [id, req.identity.companyId, ...scope.args],
    })).rows[0] || null;
  };
  const publicReminder = (r, connected) => ({
    id: r.id, invoiceId: r.invoice_id, invoiceNumber: r.invoice_number, contactId: r.contact_id,
    customerName: r.contact_name || 'Walk-in customer', currency: r.currency,
    total: Number(r.total), paid: Number(r.paid || 0), credited: Number(r.credited || 0),
    pending: Math.max(0, Number(r.total) - Number(r.paid || 0) - Number(r.credited || 0)),
    balance: Math.max(0, Number(r.total) - Number(r.paid || 0) - Number(r.credited || 0)),
    paymentSummary: paymentSummaryFrom(r),
    paymentDeadline: r.payment_deadline, dueDate: r.due_date || null, cycle: Number(r.cycle), status: r.status,
    whatsappStatus: r.whatsapp_status, phone: r.phone || normalizePhone(r.customer_phone || r.contact_phone || ''),
    hasNumber: validPhone(r.phone || r.customer_phone || r.contact_phone || ''),
    message: r.message, inboxThreadId: r.inbox_thread_id, deliveryQueueId: r.delivery_queue_id,
    snoozedUntil: r.snoozed_until, sentAt: r.sent_at, createdAt: r.created_at,
    whatsappConnected: connected, optedOut: Number(r.whatsapp_opt_out || 0) === 1,
  });

  // Phase M: POS "Unpaid invoices" view — every unpaid/partial invoice
  // (counter + manual) for this company/branch, with countdown state.
  app.get('/api/pos/unpaid-invoices', auth, permit('owner', 'admin', 'manager', 'cashier', 'accountant', 'sales'), wrap(async (req, res) => {
    await sweepInvoiceReminders(req.identity.companyId).catch(e => console.error('reminder sweep failed', e));
    const scope = branchClause(req.identity, 'i.');
    const q = String(req.query.q || '').trim();
    const overdueOnly = req.query.overdue === '1' || req.query.overdue === 'true';
    const search = q ? ` AND (i.number LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR i.customer_phone LIKE ?)` : '';
    const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    const rows = (await db.execute({
      sql: `SELECT i.id,i.number,i.source,i.status,i.currency,i.subtotal,i.discount,i.tax,i.tax_rate_bps,i.delivery_charges,i.prices_include_vat,i.total,${paidDerivedSql('i')} AS paid,${creditedDerivedSql('i')} AS credited,i.due_date,i.created_at,i.contact_id,
          i.payment_deadline,i.customer_phone,i.payment_reminder_count,
          (SELECT r.id FROM invoice_payment_reminders r WHERE r.invoice_id=i.id AND r.status IN ('open','snoozed') ORDER BY r.cycle DESC LIMIT 1) AS reminder_id,
          (SELECT r.whatsapp_status FROM invoice_payment_reminders r WHERE r.invoice_id=i.id ORDER BY r.cycle DESC LIMIT 1) AS reminder_whatsapp_status,
          (SELECT ip.number FROM installment_plans ip WHERE ip.invoice_id=i.id AND ip.company_id=i.company_id AND ip.status='active' LIMIT 1) AS installment_plan_number,
          c.name AS contact_name, c.phone AS contact_phone
        FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id
        WHERE i.company_id=? AND i.status != 'void'
          AND ${pendingDerivedSql('i')} > 0${scope.sql}${search}
        ORDER BY (i.payment_deadline IS NULL), i.payment_deadline, i.created_at DESC LIMIT 500`,
      args: [req.identity.companyId, ...scope.args, ...(q ? [like, like, like] : [])],
    })).rows;
    const now = Date.now();
    let invoices = rows.map(i => {
      const row = withPaymentSummary(i);
      const balance = row.pending;
      const phone = normalizePhone(i.customer_phone || i.contact_phone || '');
      return { ...row, balance, phone, hasNumber: validPhone(phone),
        overdue: !!i.payment_deadline && new Date(i.payment_deadline).getTime() < now };
    });
    const totalCount = invoices.length;
    const totalOutstanding = invoices.reduce((n, i) => n + i.balance, 0);
    const overdueCount = invoices.filter(i => i.overdue).length;
    if (overdueOnly) invoices = invoices.filter(i => i.overdue);
    const { integration, settings } = await companyRow(req.identity.companyId);
    res.json({ invoices, count: totalCount, overdueCount, totalOutstanding,
      whatsappConnected: whatsappConnected(integration), countdownEnabled: settings.paymentCountdownEnabled });
  }));

  // Lazy sweep + open reminders for the inbox panel / invoice badges.
  app.get('/api/payment-reminders', auth, permit(...SEND_ROLES), wrap(async (req, res) => {
    await sweepInvoiceReminders(req.identity.companyId, new Date(), { force: true }) // reminders panel always sweeps fresh; list loads are throttled.catch(e => console.error('reminder sweep failed', e));
    const scope = branchClause(req.identity, 'r.');
    const rows = (await db.execute({
      sql: `SELECT r.*, i.number AS invoice_number, i.currency, i.total, ${paidDerivedSql('i')} AS paid, ${creditedDerivedSql('i')} AS credited, i.payment_deadline, i.due_date, i.customer_phone,
          c.name AS contact_name, c.phone AS contact_phone, c.whatsapp_opt_out
        FROM invoice_payment_reminders r
        JOIN invoices i ON i.id=r.invoice_id AND i.company_id=r.company_id
        LEFT JOIN contacts c ON c.id=r.contact_id AND c.company_id=r.company_id
        WHERE r.company_id=? AND r.status IN ('open','snoozed')
          AND i.status != 'void' AND ${pendingDerivedSql('i')} > 0${scope.sql}
        ORDER BY r.created_at DESC LIMIT 200`,
      args: [req.identity.companyId, ...scope.args],
    })).rows;
    const { integration, settings } = await companyRow(req.identity.companyId);
    res.json({ reminders: rows.map(r => publicReminder(r, whatsappConnected(integration))),
      whatsappConnected: whatsappConnected(integration), autoWhatsapp: settings.paymentAutoWhatsapp });
  }));

  // Manual send from the inbox composer: entered number wins; queues through
  // the company WhatsApp when connected, else returns a wa.me fallback.
  app.post('/api/payment-reminders/:id/send-whatsapp', auth, permit(...SEND_ROLES), wrap(async (req, res) => {
    const p = z.object({ phone: z.string().trim().max(40), message: z.string().trim().min(1).max(4000) }).safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: 'Enter the customer WhatsApp number and message.' });
    const phone = normalizePhone(p.data.phone);
    if (!validPhone(phone)) return res.status(400).json({ error: 'Enter a valid WhatsApp number with country code (e.g. +966 5x xxx xxxx).' });
    const r = await reminderRow(req, req.params.id);
    if (!r) return res.status(404).json({ error: 'Payment reminder not found.' });
    if (Number(r.whatsapp_opt_out || 0) === 1) return res.status(409).json({ error: 'This customer has opted out of WhatsApp messages.' });
    const { integration } = await companyRow(req.identity.companyId);
    const connected = whatsappConnected(integration);
    const waMeUrl = `https://wa.me/${phone}?text=${encodeURIComponent(p.data.message)}`;
    // Remember the number on the invoice snapshot (+ fill contact if empty)
    // so the next automatic reminder reaches the same number.
    await db.execute({ sql: 'UPDATE invoices SET customer_phone=? WHERE id=? AND company_id=?', args: [phone, r.invoice_id, req.identity.companyId] });
    if (r.contact_id) await db.execute({ sql: "UPDATE contacts SET phone=? WHERE id=? AND company_id=? AND (phone IS NULL OR phone='')", args: [phone, r.contact_id, req.identity.companyId] });
    if (!connected) {
      await db.execute({ sql: "UPDATE invoice_payment_reminders SET phone=?, message=?, whatsapp_status='not_connected', updated_at=CURRENT_TIMESTAMP WHERE id=?",
        args: [phone, p.data.message, r.id] });
      return res.json({ ok: true, connected: false, status: 'not_connected', phone, waMeUrl,
        message: 'WhatsApp is not connected for this company. Open WhatsApp with the prefilled message, or copy it.' });
    }
    const queueId = randomUUID();
    await db.execute({
      sql: `INSERT INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,reference_id,contact_id,dedupe_key,status,created_by)
        VALUES(?,?,'whatsapp',?,?,?,'invoice_payment_reminder',?,?,?,'pending_provider',?)`,
      args: [queueId, req.identity.companyId, phone, `Payment reminder: ${r.invoice_number}`, p.data.message,
        r.invoice_id, r.contact_id || null, `invoice-overdue-manual:${r.id}:${queueId}`, req.identity.sub],
    });
    await db.execute({ sql: "UPDATE invoice_payment_reminders SET phone=?, message=?, status='sent', whatsapp_status='queued', delivery_queue_id=?, sent_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?",
      args: [phone, p.data.message, queueId, r.id] });
    await audit(req.identity, 'invoice_payment_reminder_sent', 'invoices', r.invoice_id, `${r.invoice_number} whatsapp queued to ${phone}`);
    res.status(201).json({ ok: true, connected: true, status: 'queued', phone, deliveryQueueId: queueId, waMeUrl });
  }));

  app.post('/api/payment-reminders/:id/mark-sent', auth, permit(...SEND_ROLES), wrap(async (req, res) => {
    const r = await reminderRow(req, req.params.id);
    if (!r) return res.status(404).json({ error: 'Payment reminder not found.' });
    await db.execute({ sql: "UPDATE invoice_payment_reminders SET status='sent', whatsapp_status='sent_wa_me', sent_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?", args: [r.id] });
    await audit(req.identity, 'invoice_payment_reminder_sent', 'invoices', r.invoice_id, `${r.invoice_number} sent via wa.me`);
    res.json({ ok: true, status: 'sent' });
  }));
  app.post('/api/payment-reminders/:id/dismiss', auth, permit(...SEND_ROLES), wrap(async (req, res) => {
    const r = await reminderRow(req, req.params.id);
    if (!r) return res.status(404).json({ error: 'Payment reminder not found.' });
    await db.execute({ sql: "UPDATE invoice_payment_reminders SET status='dismissed', dismissed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=?", args: [r.id] });
    res.json({ ok: true, status: 'dismissed' });
  }));
  app.post('/api/payment-reminders/:id/snooze', auth, permit(...SEND_ROLES), wrap(async (req, res) => {
    const p = z.object({ days: z.number().int().min(1).max(90).default(3) }).safeParse(req.body || {});
    const r = await reminderRow(req, req.params.id);
    if (!r) return res.status(404).json({ error: 'Payment reminder not found.' });
    const until = new Date(Date.now() + (p.success ? p.data.days : 3) * 86400000).toISOString();
    await db.batch([
      { sql: "UPDATE invoice_payment_reminders SET status='snoozed', snoozed_until=?, updated_at=CURRENT_TIMESTAMP WHERE id=?", args: [until, r.id] },
      { sql: 'UPDATE invoices SET payment_reminder_snoozed_until=? WHERE id=? AND company_id=?', args: [until, r.invoice_id, req.identity.companyId] },
    ], 'write');
    res.json({ ok: true, status: 'snoozed', snoozedUntil: until });
  }));

  // Phase M: manual WhatsApp reminder for any unpaid invoice (POS unpaid
  // list), even before the countdown expires. Creates a reminder record,
  // queues through company WhatsApp when connected, else wa.me fallback.
  app.post('/api/invoices/:id/whatsapp-reminder', auth, permit(...SEND_ROLES), wrap(async (req, res) => {
    const p = z.object({ phone: z.string().trim().max(40).optional(), message: z.string().trim().max(4000).optional() }).safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: 'Check the reminder details.' });
    const scope = branchClause(req.identity, 'i.');
    const inv = (await db.execute({
      sql: `SELECT i.*, ${paidDerivedSql('i')} AS paid_derived, ${creditedDerivedSql('i')} AS credited_derived,
          c.name AS contact_name, c.phone AS contact_phone, c.whatsapp_opt_out
        FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id
        WHERE i.id=? AND i.company_id=?${scope.sql}`,
      args: [req.params.id, req.identity.companyId, ...scope.args],
    })).rows[0];
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    const balance = balanceOf(inv);
    if (balance <= 0 || inv.status === 'void') return res.status(400).json({ error: 'This invoice has no unpaid balance.' });
    if (Number(inv.whatsapp_opt_out || 0) === 1) return res.status(409).json({ error: 'This customer has opted out of WhatsApp messages.' });
    const phone = normalizePhone(p.data.phone || inv.customer_phone || inv.contact_phone || '');
    if (!validPhone(phone)) return res.status(400).json({ error: 'Add the customer WhatsApp number (with country code) first.', code: 'no_number' });
    const { name: companyName, settings, integration } = await companyRow(req.identity.companyId);
    const message = p.data.message || renderReminder(settings.paymentReminderTemplate, {
      customer: inv.contact_name || 'customer', invoice: inv.number, amountCents: balance, paidCents: paymentSummaryFrom(inv).paidSoFar, totalCents: Number(inv.total||0),
      currency: inv.currency, company: companyName, deadline: inv.payment_deadline || new Date().toISOString(), dueDate: inv.due_date || null,
    });
    const connected = whatsappConnected(integration);
    const waMeUrl = `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
    await db.execute({ sql: 'UPDATE invoices SET customer_phone=? WHERE id=? AND company_id=?', args: [phone, inv.id, req.identity.companyId] });
    const cycle = Number((await db.execute({ sql: 'SELECT COALESCE(MAX(cycle),0) AS n FROM invoice_payment_reminders WHERE company_id=? AND invoice_id=?', args: [req.identity.companyId, inv.id] })).rows[0].n) + 1;
    const reminderId = randomUUID();
    await db.execute({
      sql: `INSERT INTO invoice_payment_reminders (id,company_id,branch_id,invoice_id,contact_id,cycle,status,whatsapp_status,phone,message)
        VALUES(?,?,?,?,?,?,'sent',?,?,?)`,
      args: [reminderId, req.identity.companyId, inv.branch_id || null, inv.id, inv.contact_id || null, cycle,
        connected ? 'queued' : 'not_connected', phone, message],
    });
    let queueId = null;
    if (connected) {
      queueId = randomUUID();
      await db.execute({
        sql: `INSERT INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,reference_id,contact_id,dedupe_key,status,created_by)
          VALUES(?,?,'whatsapp',?,?,?,'invoice_payment_reminder',?,?,?,'pending_provider',?)`,
        args: [queueId, req.identity.companyId, phone, `Payment reminder: ${inv.number}`, message,
          inv.id, inv.contact_id || null, `invoice-manual:${reminderId}`, req.identity.sub],
      });
      await db.execute({ sql: 'UPDATE invoice_payment_reminders SET delivery_queue_id=?, sent_at=CURRENT_TIMESTAMP WHERE id=?', args: [queueId, reminderId] });
    }
    await audit(req.identity, 'invoice_payment_reminder_sent', 'invoices', inv.id, `${inv.number} manual whatsapp ${connected ? 'queued' : 'wa.me'} to ${phone}`);
    res.status(201).json({ ok: true, connected, status: connected ? 'queued' : 'not_connected', phone, message, waMeUrl, deliveryQueueId: queueId, reminderId, paid: paymentSummaryFrom(inv).paidSoFar, pending: balance, paymentSummary: paymentSummaryFrom(inv) });
  }));

  // Quick Add-number from invoice list/detail + reminder panel.
  app.post('/api/invoices/:id/customer-phone', auth, permit(...SEND_ROLES, 'cashier'), wrap(async (req, res) => {
    const p = z.object({ phone: z.string().trim().max(40), updateContact: z.boolean().optional() }).safeParse(req.body || {});
    if (!p.success || !validPhone(p.data.phone)) return res.status(400).json({ error: 'Enter a valid WhatsApp number with country code.' });
    const phone = normalizePhone(p.data.phone);
    const scope = branchClause(req.identity);
    const inv = (await db.execute({ sql: `SELECT id,contact_id FROM invoices WHERE id=? AND company_id=?${scope.sql}`,
      args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    await db.execute({ sql: 'UPDATE invoices SET customer_phone=? WHERE id=? AND company_id=?', args: [phone, inv.id, req.identity.companyId] });
    if (inv.contact_id) {
      if (p.data.updateContact) await db.execute({ sql: 'UPDATE contacts SET phone=? WHERE id=? AND company_id=?', args: [phone, inv.contact_id, req.identity.companyId] });
      else await db.execute({ sql: "UPDATE contacts SET phone=? WHERE id=? AND company_id=? AND (phone IS NULL OR phone='')", args: [phone, inv.contact_id, req.identity.companyId] });
    }
    await db.execute({ sql: "UPDATE invoice_payment_reminders SET phone=? WHERE invoice_id=? AND company_id=? AND status IN ('open','snoozed')", args: [phone, inv.id, req.identity.companyId] });
    await audit(req.identity, 'invoice_customer_phone_saved', 'invoices', inv.id, `phone=${phone}`);
    res.json({ ok: true, customerPhone: phone });
  }));

  // Owner/admin: re-apply current countdown settings to unpaid invoices.
  app.post('/api/payment-reminders/recalc', auth, permit('owner', 'admin'), wrap(async (req, res) => {
    const { settings } = await companyRow(req.identity.companyId);
    const rows = (await db.execute({
      sql: `SELECT i.id,i.created_at,i.due_date FROM invoices i WHERE i.company_id=? AND i.status != 'void'
        AND ${pendingDerivedSql('i')} > 0 LIMIT 1000`,
      args: [req.identity.companyId],
    })).rows;
    let updated = 0;
    for (const inv of rows) {
      const issued = inv.created_at ? new Date(String(inv.created_at).replace(' ', 'T') + (String(inv.created_at).includes('T') ? '' : 'Z')).toISOString() : new Date().toISOString();
      const deadline = paymentDeadlineFor(settings, issued, inv.due_date);
      await db.execute({ sql: 'UPDATE invoices SET payment_deadline=? WHERE id=? AND company_id=?', args: [deadline, inv.id, req.identity.companyId] });
      updated++;
    }
    const sweep = await sweepInvoiceReminders(req.identity.companyId, new Date(), { force: true }).catch(() => null);
    res.json({ ok: true, updated, sweep });
  }));
}
