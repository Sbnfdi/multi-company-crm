// Phase Q1: recurring invoices (Daftra-style schedules).
//
// A schedule repeats an invoice template weekly / monthly / quarterly /
// yearly, every N intervals, from a start date until an end date or an
// occurrence count. Generation reuses createDocument() from index.js, so a
// generated invoice is a normal invoice: VAT/ZATCA + QR from the company
// settings at generation time, stock deduction + FIFO COGS for product
// lines, ledger journal, payment-countdown deadline and the customer
// WhatsApp snapshot all behave exactly like a hand-made invoice.
//
// Idempotency: one recurring_invoice_runs row per (company, schedule,
// period_date) is claimed before generation (UNIQUE), and the invoice
// itself carries idempotency_key `recurring:<schedule>:<period>`, so cron,
// the lazy sweep on invoice/schedule lists and a manual run can race or
// repeat without ever creating a duplicate invoice, stock movement or
// auto-send queue entry (delivery_queue dedupe_key is per period+channel).
//
// Auto-send only enqueues into the existing delivery queue (email and/or
// WhatsApp) when the schedule toggle is on AND a usable recipient exists
// (snapshot on the schedule, else the contact's current email/phone;
// opt-outs honoured). Real delivery still needs the company's provider
// setup, exactly like every other queued message.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from './db.js';
import { audit, notifyRoles } from './phase-a.js';
import { normalizePhone, validPhone } from './phase-l.js';

export const FREQUENCIES = ['weekly', 'monthly', 'quarterly', 'yearly'];
const today = () => new Date().toISOString().slice(0, 10);
const moneyText = cents => (Number(cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Advance one period. Month-based frequencies keep the anchor day of the
// start date (31 Jan -> 28 Feb -> 31 Mar), clamped to the month length.
export function addPeriod(dateStr, frequency, interval = 1, anchorDay = null) {
  const n = Math.max(1, Number(interval) || 1);
  if (frequency === 'weekly') return addDays(dateStr, 7 * n);
  const months = (frequency === 'monthly' ? 1 : frequency === 'quarterly' ? 3 : 12) * n;
  const [y, m] = dateStr.split('-').map(Number);
  const anchor = anchorDay || Number(dateStr.slice(8, 10));
  const total = (y * 12 + (m - 1)) + months;
  const ny = Math.floor(total / 12), nm = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const day = Math.min(anchor, lastDay);
  return `${ny}-${String(nm).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// First period date >= target, walking from `from` (used by resume-skip).
function advanceUntil(from, frequency, interval, anchorDay, target) {
  let d = from, guard = 0;
  while (d < target && guard++ < 1000) d = addPeriod(d, frequency, interval, anchorDay);
  return d;
}

// createDocument/getCompanySettings/numberFor live in index.js (they close
// over settings cache, stock planning and journals); registerPhaseQ wires
// them in before the server accepts requests, cron included.
let deps = null;

const parseLines = row => { try { const l = JSON.parse(row.lines_json || '[]'); return Array.isArray(l) ? l : []; } catch { return []; } };

export function publicSchedule(row) {
  if (!row) return null;
  const lines = parseLines(row);
  return {
    id: row.id, number: row.number, title: row.title, status: row.status,
    contactId: row.contact_id, contactName: row.contact_name || null,
    branchId: row.branch_id, frequency: row.frequency, interval: Number(row.interval_count),
    startDate: row.start_date, nextRunDate: row.next_run_date, endDate: row.end_date,
    maxOccurrences: row.max_occurrences === null || row.max_occurrences === undefined ? null : Number(row.max_occurrences),
    occurrencesGenerated: Number(row.occurrences_generated || 0),
    lines, discountCents: Number(row.discount_cents || 0),
    customerPhone: row.customer_phone || '', customerEmail: row.customer_email || '',
    autoSend: Number(row.auto_send) === 1,
    autoSendChannels: String(row.auto_send_channels || 'email,whatsapp').split(',').filter(Boolean),
    dueDays: Number(row.due_days ?? 14),
    sourceInvoiceId: row.source_invoice_id, sourceInvoiceNumber: row.source_invoice_number || null,
    lastGeneratedAt: row.last_generated_at, lastError: row.last_error || '',
    generatedCount: row.generated_count === undefined ? undefined : Number(row.generated_count || 0),
    lastInvoiceId: row.last_invoice_id || null, lastInvoiceNumber: row.last_invoice_number || null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

async function queueAutoSend(schedule, invoice, period) {
  const queued = [];
  if (Number(schedule.auto_send) !== 1) return queued;
  const channels = String(schedule.auto_send_channels || '').split(',').filter(c => ['email', 'whatsapp'].includes(c));
  if (!channels.length) return queued;
  let contact = null;
  if (schedule.contact_id) {
    contact = (await db.execute({
      sql: 'SELECT name,email,phone,email_opt_out,whatsapp_opt_out FROM contacts WHERE id=? AND company_id=?',
      args: [schedule.contact_id, schedule.company_id],
    })).rows[0] || null;
  }
  const settings = deps?.getCompanySettings ? await deps.getCompanySettings(schedule.company_id).catch(() => null) : null;
  const company = settings?.displayName || '';
  const due = invoice.dueDate || addDays(period, Number(schedule.due_days ?? 14));
  const body = `Hello ${contact?.name || 'customer'}, invoice ${invoice.number} from ${company} for "${schedule.title}" (${period}) is ready. Total ${invoice.currency} ${moneyText(invoice.total)} (incl. VAT ${invoice.currency} ${moneyText(invoice.tax)}), due ${due}. Thank you.`;
  for (const channel of channels) {
    let recipient = '';
    if (channel === 'email') {
      if (Number(contact?.email_opt_out || 0) === 1) continue;
      recipient = String(schedule.customer_email || contact?.email || '').trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recipient)) continue;
    } else {
      if (Number(contact?.whatsapp_opt_out || 0) === 1) continue;
      recipient = normalizePhone(schedule.customer_phone || contact?.phone || '');
      if (!validPhone(recipient)) continue;
    }
    const r = await db.execute({
      sql: `INSERT OR IGNORE INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,reference_id,contact_id,dedupe_key,status,created_by)
        VALUES(?,?,?,?,?,?,'recurring_invoice',?,?,?,'pending_provider',?)`,
      args: [randomUUID(), schedule.company_id, channel, recipient,
        `Invoice ${invoice.number} — ${schedule.title}`, body,
        invoice.id, schedule.contact_id || null,
        `recurring-invoice:${schedule.id}:${period}:${channel}`, schedule.created_by || null],
    });
    if (r.rowsAffected) queued.push(channel);
  }
  return queued;
}

// Generate every due period for one company. Safe to call repeatedly and
// concurrently: period claims + invoice idempotency keys dedupe.
// opts: { asOf, force (ignore recent-error backoff), identity (branch scope
// for manual runs), scheduleId (limit to one schedule) }
const recurringSweepThrottle = new Map(); // companyId -> last sweep ms
export async function sweepRecurringInvoices(companyId, { asOf = today(), force = false, identity = null, scheduleId = null } = {}) {
  const result = { examined: 0, generated: [], skipped: 0, failed: [], autoSent: 0, throttled: false };
  if (!deps?.createDocument) return result;
  // Phase 6: list screens call this on every load. Like the reminder
  // sweeps, run at most once per 5 minutes per company unless forced
  // (manual run / cron / single schedule) — due invoices still generate
  // within minutes, and the list no longer pays a sweep query (or a
  // burst of generations) on every open.
  if (!force && !scheduleId) {
    const last = recurringSweepThrottle.get(companyId) || 0;
    if (Date.now() - last < 5 * 60 * 1000) return { ...result, throttled: true };
    recurringSweepThrottle.set(companyId, Date.now());
  }
  const scope = identity && deps.branchClause ? deps.branchClause(identity, 's.') : { sql: '', args: [] };
  const due = (await db.execute({
    sql: `SELECT s.* FROM recurring_invoice_schedules s
      WHERE s.company_id=? AND s.status='active' AND s.next_run_date<=?${scope.sql}${scheduleId ? ' AND s.id=?' : ''}
      ORDER BY s.next_run_date LIMIT 200`,
    args: [companyId, asOf, ...scope.args, ...(scheduleId ? [scheduleId] : [])],
  })).rows;
  for (const schedule of due) {
    result.examined++;
    if (!force && schedule.last_error_at) {
      const lastTry = new Date(String(schedule.last_error_at).replace(' ', 'T') + (String(schedule.last_error_at).includes('T') ? '' : 'Z')).getTime();
      if (Date.now() - lastTry < 60 * 60 * 1000) { result.skipped++; continue; } // backoff; manual run/cron force
    }
    const anchorDay = Number(String(schedule.start_date).slice(8, 10)) || null;
    let next = schedule.next_run_date;
    let generatedCount = Number(schedule.occurrences_generated || 0);
    let guard = 0;
    while (next <= asOf && guard++ < 120) {
      if (schedule.end_date && next > schedule.end_date) break;
      if (schedule.max_occurrences !== null && schedule.max_occurrences !== undefined
        && generatedCount >= Number(schedule.max_occurrences)) break;
      const period = next;
      // Claim the period exactly once.
      let runId = randomUUID();
      const claim = await db.execute({
        sql: `INSERT OR IGNORE INTO recurring_invoice_runs(id,company_id,schedule_id,period_date,status)
          VALUES(?,?,?,?,'claimed')`,
        args: [runId, companyId, schedule.id, period],
      });
      if (!claim.rowsAffected) {
        const existing = (await db.execute({
          sql: 'SELECT id,invoice_id,created_at FROM recurring_invoice_runs WHERE company_id=? AND schedule_id=? AND period_date=?',
          args: [companyId, schedule.id, period],
        })).rows[0];
        if (existing?.invoice_id) { // already generated: just advance
          result.skipped++;
          next = addPeriod(period, schedule.frequency, schedule.interval_count, anchorDay);
          continue;
        }
        // Unfulfilled claim: another sweep is mid-generation, or a crash
        // left it behind. Reclaim only when clearly stale (>1h).
        const claimedAt = existing ? new Date(String(existing.created_at).replace(' ', 'T') + 'Z').getTime() : 0;
        if (existing && Date.now() - claimedAt > 60 * 60 * 1000) {
          await db.execute({ sql: 'DELETE FROM recurring_invoice_runs WHERE id=? AND invoice_id IS NULL', args: [existing.id] });
          runId = randomUUID();
          const retry = await db.execute({
            sql: `INSERT OR IGNORE INTO recurring_invoice_runs(id,company_id,schedule_id,period_date,status)
              VALUES(?,?,?,?,'claimed')`,
            args: [runId, companyId, schedule.id, period],
          });
          if (!retry.rowsAffected) { result.skipped++; break; }
        } else { result.skipped++; break; }
      }
      try {
        const lines = parseLines(schedule).map(l => ({
          description: l.description, quantity: Number(l.quantity),
          unitPrice: Number(l.unitPrice), productId: l.productId || null,
          ...(l.taxRateBps !== undefined && l.taxRateBps !== null ? { taxRateBps: Number(l.taxRateBps) } : {}),
        }));
        if (!lines.length) throw Object.assign(new Error('This schedule has no line items.'), { status: 400 });
        const genIdentity = {
          companyId, branchId: schedule.branch_id || null,
          sub: schedule.created_by || identity?.sub || null, role: 'owner',
        };
        const invoice = await deps.createDocument('invoice', genIdentity, {
          contactId: schedule.contact_id || null,
          customerPhone: schedule.customer_phone || '',
          dueDate: addDays(period, Number(schedule.due_days ?? 14)),
          discount: Number(schedule.discount_cents || 0) / 100,
          idempotencyKey: `recurring:${schedule.id}:${period}`,
          branchId: schedule.branch_id || null, systemGenerated: true,
          lines,
        });
        invoice.dueDate = addDays(period, Number(schedule.due_days ?? 14));
        await db.batch([
          { sql: `UPDATE recurring_invoice_runs SET invoice_id=?,status='generated' WHERE id=?`, args: [invoice.id, runId] },
          { sql: 'UPDATE invoices SET recurring_schedule_id=?,recurring_period=? WHERE id=? AND company_id=?',
            args: [schedule.id, period, invoice.id, companyId] },
        ], 'write');
        generatedCount++;
        next = addPeriod(period, schedule.frequency, schedule.interval_count, anchorDay);
        const finished = (schedule.end_date && next > schedule.end_date)
          || (schedule.max_occurrences !== null && schedule.max_occurrences !== undefined
            && generatedCount >= Number(schedule.max_occurrences));
        await db.execute({
          sql: `UPDATE recurring_invoice_schedules SET next_run_date=?,occurrences_generated=?,
              status=?,last_generated_at=CURRENT_TIMESTAMP,last_error='',last_error_at=NULL,updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND company_id=?`,
          args: [next, generatedCount, finished ? 'completed' : 'active', schedule.id, companyId],
        });
        const queued = await queueAutoSend(schedule, invoice, period).catch(e => { console.error('recurring auto-send failed', e); return []; });
        result.autoSent += queued.length;
        result.generated.push({
          scheduleId: schedule.id, scheduleNumber: schedule.number, period,
          invoiceId: invoice.id, invoiceNumber: invoice.number, total: invoice.total, tax: invoice.tax,
          autoSent: queued,
        });
        await audit(genIdentity, 'recurring_invoice_generated', 'recurring_invoice_schedules', schedule.id,
          `${schedule.number} period=${period} invoice=${invoice.number} total=${invoice.total}${queued.length ? ` auto-send=${queued.join(',')}` : ''}`);
        await notifyRoles(companyId, ['owner', 'admin', 'manager', 'accountant'], {
          kind: 'recurring_invoice', title: `Recurring invoice ${invoice.number} generated`,
          body: `${schedule.title} · ${period} · ${invoice.currency} ${moneyText(invoice.total)}`,
          linkView: 'Invoices', dedupeKey: `recurring:${schedule.id}:${period}`, branchId: schedule.branch_id || null,
        }).catch(() => {});
        if (finished) break;
      } catch (e) {
        // Release the claim so a later sweep can retry this period; the
        // schedule keeps its next_run_date and records the error.
        await db.execute({ sql: 'DELETE FROM recurring_invoice_runs WHERE id=? AND invoice_id IS NULL', args: [runId] }).catch(() => {});
        const message = String(e.message || 'Generation failed.').slice(0, 400);
        await db.execute({
          sql: `UPDATE recurring_invoice_schedules SET last_error=?,last_error_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND company_id=?`,
          args: [message, schedule.id, companyId],
        }).catch(() => {});
        result.failed.push({ scheduleId: schedule.id, scheduleNumber: schedule.number, period, error: message });
        await notifyRoles(companyId, ['owner', 'admin', 'manager', 'accountant'], {
          kind: 'recurring_invoice_failed', title: `Recurring invoice failed: ${schedule.number}`,
          body: `${schedule.title} · ${period}: ${message}`,
          linkView: 'Invoices', dedupeKey: `recurring-failed:${schedule.id}:${period}:${today()}`,
          branchId: schedule.branch_id || null,
        }).catch(() => {});
        break;
      }
    }
    // End condition reached without generating (e.g. edited end date).
    if (next <= asOf && ((schedule.end_date && next > schedule.end_date)
      || (schedule.max_occurrences !== null && schedule.max_occurrences !== undefined
        && generatedCount >= Number(schedule.max_occurrences)))) {
      await db.execute({
        sql: `UPDATE recurring_invoice_schedules SET status='completed',next_run_date=?,occurrences_generated=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=? AND status='active'`,
        args: [next, generatedCount, schedule.id, companyId],
      }).catch(() => {});
    } else if (next !== schedule.next_run_date) {
      await db.execute({
        sql: `UPDATE recurring_invoice_schedules SET next_run_date=?,occurrences_generated=?,updated_at=CURRENT_TIMESTAMP
          WHERE id=? AND company_id=?`,
        args: [next, generatedCount, schedule.id, companyId],
      }).catch(() => {});
    }
  }
  return result;
}

const lineSchema = z.object({
  description: z.string().trim().min(1).max(200),
  quantity: z.number().positive().max(100000),
  unitPrice: z.number().finite().nonnegative().max(100000000),
  taxRateBps: z.number().int().min(0).max(10000).nullable().optional(),
  productId: z.string().uuid().nullable().optional(),
});
const scheduleFields = {
  title: z.string().trim().min(2).max(180),
  contactId: z.string().uuid().nullable().optional(),
  frequency: z.enum(FREQUENCIES).default('monthly'),
  interval: z.number().int().min(1).max(52).default(1),
  startDate: z.string().date(),
  endDate: z.string().date().nullable().optional(),
  maxOccurrences: z.number().int().min(1).max(1000).nullable().optional(),
  dueDays: z.number().int().min(0).max(365).default(14),
  discount: z.number().finite().nonnegative().max(100000000).default(0),
  customerPhone: z.string().trim().max(40).optional(),
  customerEmail: z.union([z.string().trim().email().max(254), z.literal('')]).optional(),
  autoSend: z.boolean().default(false),
  autoSendChannels: z.array(z.enum(['email', 'whatsapp'])).max(2).default(['email', 'whatsapp']),
  lines: z.array(lineSchema).min(1).max(100),
};
const createSchema = z.object(scheduleFields);
const patchSchema = z.object({
  ...Object.fromEntries(Object.entries(scheduleFields).map(([k, v]) => [k, v.optional()])),
  nextRunDate: z.string().date().optional(),
});
const makeRecurringSchema = z.object({
  title: scheduleFields.title.optional(),
  frequency: scheduleFields.frequency,
  interval: scheduleFields.interval,
  startDate: z.string().date().optional(),
  endDate: scheduleFields.endDate,
  maxOccurrences: scheduleFields.maxOccurrences,
  dueDays: scheduleFields.dueDays,
  customerPhone: scheduleFields.customerPhone,
  customerEmail: scheduleFields.customerEmail,
  autoSend: scheduleFields.autoSend,
  autoSendChannels: scheduleFields.autoSendChannels,
});

export function registerPhaseQ(app, H) {
  deps = H;
  const { auth, permit, branchClause } = H;
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { console.error('phase-q failed', req.path, e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' }); } };
  const writers = permit('owner', 'admin', 'manager', 'accountant', 'sales');
  const managers = permit('owner', 'admin', 'manager', 'accountant');

  async function contactRow(identity, contactId) {
    if (!contactId) return null;
    const scope = branchClause(identity, 'c.');
    return (await db.execute({
      sql: `SELECT c.id,c.name,c.email,c.phone,c.branch_id FROM contacts c WHERE c.id=? AND c.company_id=?${scope.sql}`,
      args: [contactId, identity.companyId, ...scope.args],
    })).rows[0] || null;
  }
  async function validateProducts(companyId, lines) {
    for (const l of lines) {
      if (!l.productId) continue;
      const r = await db.execute({ sql: 'SELECT id FROM products WHERE id=? AND company_id=? AND is_active=1', args: [l.productId, companyId] });
      if (!r.rows.length) return 'A product on this schedule was not found in this workspace. Choose the product again.';
    }
    return null;
  }
  function validateWindow(d, existing = null) {
    const start = d.startDate || existing?.start_date;
    const end = d.endDate !== undefined ? d.endDate : existing?.end_date;
    if (end && start && end < start) return 'End date cannot be before the start date.';
    const max = d.maxOccurrences !== undefined ? d.maxOccurrences : existing?.max_occurrences;
    if (max !== null && max !== undefined && existing && Number(max) < Number(existing.occurrences_generated || 0)) {
      return `Occurrence limit cannot be below the ${existing.occurrences_generated} invoice(s) already generated.`;
    }
    return null;
  }
  const scheduleSelect = `SELECT s.*,c.name AS contact_name,src.number AS source_invoice_number,
      (SELECT COUNT(*) FROM recurring_invoice_runs r WHERE r.schedule_id=s.id AND r.invoice_id IS NOT NULL) AS generated_count,
      (SELECT r.invoice_id FROM recurring_invoice_runs r WHERE r.schedule_id=s.id AND r.invoice_id IS NOT NULL ORDER BY r.period_date DESC LIMIT 1) AS last_invoice_id,
      (SELECT i.number FROM recurring_invoice_runs r JOIN invoices i ON i.id=r.invoice_id WHERE r.schedule_id=s.id ORDER BY r.period_date DESC LIMIT 1) AS last_invoice_number
    FROM recurring_invoice_schedules s
    LEFT JOIN contacts c ON c.id=s.contact_id AND c.company_id=s.company_id
    LEFT JOIN invoices src ON src.id=s.source_invoice_id AND src.company_id=s.company_id`;
  async function scheduleById(identity, id) {
    const scope = branchClause(identity, 's.');
    return (await db.execute({
      sql: `${scheduleSelect} WHERE s.id=? AND s.company_id=?${scope.sql}`,
      args: [id, identity.companyId, ...scope.args],
    })).rows[0] || null;
  }
  async function insertSchedule(identity, d, { branchId, sourceInvoiceId = null }) {
    const id = randomUUID();
    // Max-suffix numbering (not count): schedules can be deleted, and a
    // count-based number would then collide with a surviving schedule.
    const maxRow = (await db.execute({
      sql: `SELECT COALESCE(MAX(CAST(substr(number,5) AS INTEGER)),0) AS n
        FROM recurring_invoice_schedules WHERE company_id=? AND number LIKE 'REC-%'`,
      args: [identity.companyId],
    })).rows[0];
    const number = `REC-${String(Number(maxRow.n || 0) + 1).padStart(5, '0')}`;
    const contact = d.contactId ? await contactRow(identity, d.contactId) : null;
    if (d.contactId && !contact) throw Object.assign(new Error('Choose a customer from this workspace.'), { status: 400 });
    const phone = normalizePhone(d.customerPhone || contact?.phone || '');
    const email = String(d.customerEmail || contact?.email || '').trim();
    await db.execute({
      sql: `INSERT INTO recurring_invoice_schedules(id,company_id,branch_id,contact_id,number,title,frequency,interval_count,
          start_date,next_run_date,end_date,max_occurrences,lines_json,discount_cents,customer_phone,customer_email,
          auto_send,auto_send_channels,due_days,source_invoice_id,created_by)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [id, identity.companyId, branchId || null, d.contactId || null, number, d.title, d.frequency,
        d.interval, d.startDate, d.startDate, d.endDate || null, d.maxOccurrences ?? null,
        JSON.stringify(d.lines), Math.round(Number(d.discount || 0) * 100), phone, email,
        d.autoSend ? 1 : 0, [...new Set(d.autoSendChannels || [])].join(','), d.dueDays,
        sourceInvoiceId, identity.sub],
    });
    await audit(identity, 'recurring_schedule_created', 'recurring_invoice_schedules', id,
      `${number} ${d.frequency}x${d.interval} from ${d.startDate}${sourceInvoiceId ? ` source=${sourceInvoiceId}` : ''}`);
    return scheduleById(identity, id);
  }

  // List (lazy sweep first so due invoices appear without waiting for cron).
  app.get('/api/recurring-invoices', auth, wrap(async (req, res) => {
    await sweepRecurringInvoices(req.identity.companyId).catch(e => console.error('recurring sweep failed', e));
    const scope = branchClause(req.identity, 's.');
    const status = ['active', 'paused', 'completed'].includes(req.query.status) ? req.query.status : null;
    const rows = (await db.execute({
      sql: `${scheduleSelect} WHERE s.company_id=?${scope.sql}${status ? ' AND s.status=?' : ''}
        ORDER BY CASE s.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, s.next_run_date LIMIT 300`,
      args: [req.identity.companyId, ...scope.args, ...(status ? [status] : [])],
    })).rows;
    res.json({ schedules: rows.map(publicSchedule) });
  }));

  app.post('/api/recurring-invoices', auth, writers, wrap(async (req, res) => {
    const p = createSchema.safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the schedule details.' });
    const windowError = validateWindow(p.data);
    if (windowError) return res.status(400).json({ error: windowError });
    const productError = await validateProducts(req.identity.companyId, p.data.lines);
    if (productError) return res.status(400).json({ error: productError });
    const row = await insertSchedule(req.identity, p.data, { branchId: req.identity.branchId || null });
    // A schedule starting today/in the past generates on creation.
    const sweep = await sweepRecurringInvoices(req.identity.companyId, { scheduleId: row.id }).catch(() => null);
    res.status(201).json({ schedule: publicSchedule(await scheduleById(req.identity, row.id)), sweep });
  }));

  // Manual run (also the shape cron uses per company). asOf lets an
  // accountant catch up / preview a future date, like contract billing.
  app.post('/api/recurring-invoices/run', auth, managers, wrap(async (req, res) => {
    const p = z.object({ asOf: z.string().date().optional() }).safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: 'Enter a valid run date.' });
    const sweep = await sweepRecurringInvoices(req.identity.companyId,
      { asOf: p.data.asOf || today(), force: true, identity: req.identity });
    res.json({ ok: true, ...sweep });
  }));

  app.get('/api/recurring-invoices/:id', auth, wrap(async (req, res) => {
    const row = await scheduleById(req.identity, req.params.id);
    if (!row) return res.status(404).json({ error: 'Recurring schedule not found.' });
    const runs = (await db.execute({
      sql: `SELECT r.id,r.period_date,r.invoice_id,r.status,r.created_at,i.number AS invoice_number,i.total,i.currency,i.status AS invoice_status
        FROM recurring_invoice_runs r LEFT JOIN invoices i ON i.id=r.invoice_id AND i.company_id=r.company_id
        WHERE r.company_id=? AND r.schedule_id=? ORDER BY r.period_date DESC LIMIT 200`,
      args: [req.identity.companyId, row.id],
    })).rows;
    res.json({ schedule: publicSchedule(row), runs });
  }));

  app.patch('/api/recurring-invoices/:id', auth, writers, wrap(async (req, res) => {
    const p = patchSchema.safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the schedule details.' });
    const existing = await scheduleById(req.identity, req.params.id);
    if (!existing) return res.status(404).json({ error: 'Recurring schedule not found.' });
    if (existing.status === 'completed') return res.status(409).json({ error: 'This schedule is completed. Create a new schedule to continue billing.' });
    const d = p.data;
    const windowError = validateWindow(d, existing);
    if (windowError) return res.status(400).json({ error: windowError });
    if (d.lines) {
      const productError = await validateProducts(req.identity.companyId, d.lines);
      if (productError) return res.status(400).json({ error: productError });
    }
    let contact = null;
    if (d.contactId) {
      contact = await contactRow(req.identity, d.contactId);
      if (!contact) return res.status(400).json({ error: 'Choose a customer from this workspace.' });
    }
    const sets = [], args = [];
    const put = (col, val) => { sets.push(`${col}=?`); args.push(val); };
    if (d.title !== undefined) put('title', d.title);
    if (d.contactId !== undefined) put('contact_id', d.contactId || null);
    if (d.frequency !== undefined) put('frequency', d.frequency);
    if (d.interval !== undefined) put('interval_count', d.interval);
    if (d.startDate !== undefined) put('start_date', d.startDate);
    if (d.endDate !== undefined) put('end_date', d.endDate || null);
    if (d.maxOccurrences !== undefined) put('max_occurrences', d.maxOccurrences ?? null);
    if (d.dueDays !== undefined) put('due_days', d.dueDays);
    if (d.discount !== undefined) put('discount_cents', Math.round(d.discount * 100));
    if (d.customerPhone !== undefined) put('customer_phone', normalizePhone(d.customerPhone || contact?.phone || ''));
    else if (contact && !existing.customer_phone) put('customer_phone', normalizePhone(contact.phone || ''));
    if (d.customerEmail !== undefined) put('customer_email', String(d.customerEmail || contact?.email || '').trim());
    else if (contact && !existing.customer_email) put('customer_email', String(contact.email || '').trim());
    if (d.autoSend !== undefined) put('auto_send', d.autoSend ? 1 : 0);
    if (d.autoSendChannels !== undefined) put('auto_send_channels', [...new Set(d.autoSendChannels)].join(','));
    if (d.lines !== undefined) put('lines_json', JSON.stringify(d.lines));
    if (d.nextRunDate !== undefined) put('next_run_date', d.nextRunDate);
    if (!sets.length) return res.json({ schedule: publicSchedule(existing) });
    await db.execute({
      sql: `UPDATE recurring_invoice_schedules SET ${sets.join(',')},last_error='',last_error_at=NULL,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=?`,
      args: [...args, existing.id, req.identity.companyId],
    });
    await audit(req.identity, 'recurring_schedule_updated', 'recurring_invoice_schedules', existing.id, sets.map(s => s.split('=')[0]).join(','));
    res.json({ schedule: publicSchedule(await scheduleById(req.identity, existing.id)) });
  }));

  app.post('/api/recurring-invoices/:id/pause', auth, writers, wrap(async (req, res) => {
    const scope = branchClause(req.identity);
    const r = await db.execute({
      sql: `UPDATE recurring_invoice_schedules SET status='paused',updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND status='active'${scope.sql}`,
      args: [req.params.id, req.identity.companyId, ...scope.args],
    });
    if (!r.rowsAffected) {
      const row = await scheduleById(req.identity, req.params.id);
      if (!row) return res.status(404).json({ error: 'Recurring schedule not found.' });
      return res.status(409).json({ error: `This schedule is ${row.status} and cannot be paused.` });
    }
    await audit(req.identity, 'recurring_schedule_paused', 'recurring_invoice_schedules', req.params.id, '');
    res.json({ schedule: publicSchedule(await scheduleById(req.identity, req.params.id)) });
  }));

  app.post('/api/recurring-invoices/:id/resume', auth, writers, wrap(async (req, res) => {
    const p = z.object({ skipMissed: z.boolean().optional() }).safeParse(req.body || {});
    const row = await scheduleById(req.identity, req.params.id);
    if (!row) return res.status(404).json({ error: 'Recurring schedule not found.' });
    if (row.status !== 'paused') return res.status(409).json({ error: `This schedule is ${row.status} and cannot be resumed.` });
    let next = row.next_run_date;
    if (p.data?.skipMissed && next < today()) {
      next = advanceUntil(next, row.frequency, row.interval_count,
        Number(String(row.start_date).slice(8, 10)) || null, today());
    }
    await db.execute({
      sql: `UPDATE recurring_invoice_schedules SET status='active',next_run_date=?,last_error='',last_error_at=NULL,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND status='paused'`,
      args: [next, row.id, req.identity.companyId],
    });
    await audit(req.identity, 'recurring_schedule_resumed', 'recurring_invoice_schedules', row.id,
      p.data?.skipMissed ? `skipMissed next=${next}` : 'catch-up');
    const sweep = await sweepRecurringInvoices(req.identity.companyId, { scheduleId: row.id }).catch(() => null);
    res.json({ schedule: publicSchedule(await scheduleById(req.identity, row.id)), sweep });
  }));

  app.delete('/api/recurring-invoices/:id', auth, managers, wrap(async (req, res) => {
    const row = await scheduleById(req.identity, req.params.id);
    if (!row) return res.status(404).json({ error: 'Recurring schedule not found.' });
    // Generated invoices stay; only the schedule + its run links go.
    await db.batch([
      { sql: 'UPDATE invoices SET recurring_schedule_id=NULL WHERE company_id=? AND recurring_schedule_id=?',
        args: [req.identity.companyId, row.id] },
      { sql: 'DELETE FROM recurring_invoice_schedules WHERE id=? AND company_id=?', args: [row.id, req.identity.companyId] },
    ], 'write');
    await audit(req.identity, 'recurring_schedule_deleted', 'recurring_invoice_schedules', row.id, row.number);
    res.status(204).end();
  }));

  // "Make recurring" from an existing invoice: copies customer, lines
  // (with product links + tax rates), discount and WhatsApp snapshot.
  app.post('/api/invoices/:id/make-recurring', auth, writers, wrap(async (req, res) => {
    const p = makeRecurringSchema.safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the schedule details.' });
    const scope = branchClause(req.identity, 'i.');
    const inv = (await db.execute({
      sql: `SELECT i.*,c.email AS contact_email,c.phone AS contact_phone FROM invoices i
        LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id
        WHERE i.id=? AND i.company_id=?${scope.sql}`,
      args: [req.params.id, req.identity.companyId, ...scope.args],
    })).rows[0];
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (inv.status === 'void') return res.status(409).json({ error: 'A void invoice cannot be made recurring.' });
    const lineRows = (await db.execute({
      sql: 'SELECT description,quantity,unit_price,tax_rate_bps,product_id FROM invoice_lines WHERE invoice_id=? ORDER BY rowid',
      args: [inv.id],
    })).rows;
    if (!lineRows.length) return res.status(409).json({ error: 'This invoice has no line items to repeat.' });
    const d = p.data;
    const startDate = d.startDate || addPeriod(today(), d.frequency, d.interval);
    const data = {
      title: d.title || `Recurring ${inv.number}`,
      contactId: inv.contact_id || null,
      frequency: d.frequency, interval: d.interval, startDate,
      endDate: d.endDate || null, maxOccurrences: d.maxOccurrences ?? null,
      dueDays: d.dueDays, discount: Number(inv.discount || 0) / 100,
      customerPhone: d.customerPhone || inv.customer_phone || inv.contact_phone || '',
      customerEmail: d.customerEmail || inv.contact_email || '',
      autoSend: d.autoSend, autoSendChannels: d.autoSendChannels,
      // A line at the invoice's default rate follows future company VAT
      // settings; only a differing (explicit) line rate is frozen.
      lines: lineRows.map(l => ({
        description: l.description, quantity: Number(l.quantity),
        unitPrice: Number(l.unit_price) / 100, productId: l.product_id || null,
        ...(Number(l.tax_rate_bps || 0) !== Number(inv.tax_rate_bps || 0)
          ? { taxRateBps: Number(l.tax_rate_bps || 0) } : {}),
      })),
    };
    const windowError = validateWindow(data);
    if (windowError) return res.status(400).json({ error: windowError });
    const row = await insertSchedule(
      { ...req.identity, branchId: null, role: 'owner' },
      data, { branchId: inv.branch_id || null, sourceInvoiceId: inv.id });
    const sweep = await sweepRecurringInvoices(req.identity.companyId, { scheduleId: row.id }).catch(() => null);
    res.status(201).json({ schedule: publicSchedule(await scheduleById(req.identity, row.id)), sweep });
  }));
}
