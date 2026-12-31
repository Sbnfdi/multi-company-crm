// Phase Q6: online payments — per-company Moyasar + Stripe Checkout.
//
// Every company configures its OWN gateway keys in Settings -> Online
// payments (owner/admin only). Keys are AES-256-GCM encrypted at rest
// (server/integration-crypto.js, same as Phase D integrations) and never
// returned by the API — only masked hints + a test/live mode label derived
// from the key prefix. There is NO global/env gateway fallback: money must
// land in the company's own Moyasar/Stripe account, so a company with no
// keys gets a clear "not set up" state in the portal, storefront and
// settings, and checkout is refused — never a fake success.
//
// Flow: portal Pay now / shareable invoice payment link / storefront
// pay-online create a payment_attempts row, then a hosted checkout session
// (Moyasar invoice API / Stripe Checkout Session). Confirmation comes from
// the per-company webhook (Stripe signature verified against the raw body,
// Moyasar secret_token compared in constant time) or from server-side
// verification on the success return page. Confirmation is idempotent:
// the attempt is claimed once and the payments row carries
// idempotency_key 'online:<attemptId>', so duplicate webhooks record the
// money exactly once. Recording fires the same hooks as a manual payment:
// journal (Dr 1000 / Cr 1100), installment allocation (earliest qist
// first), commission event sync, Paid/Pending derivation, countdown
// reminder dismissal when settled, inbox thread + bell notification and a
// queued receipt (email/WhatsApp via delivery_queue — queued is not
// delivered until the company's provider sends it).
//
// Amounts are integer minor units (cents/halalas) everywhere, matching the
// rest of the app. Zero-decimal currencies (JPY etc.) are not special-cased.
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from './db.js';
import { notifyRoles, audit } from './phase-a.js';
import { moduleEnabled, permissionFor } from './permissions.js';
import { encryptSecret, decryptSecret, secretHint, safeEqual, encryptionKeySource } from './integration-crypto.js';
import { paidDerivedSql, creditedDerivedSql, paymentSummaryFrom } from './payment-summary.js';
import { allocatePaymentToActivePlan } from './installments.js';
import { syncCommissionEvents } from './commissions.js';
import { riyadhDate } from './business-date.js';
import { normalizePhone, validPhone, whatsappConnected } from './phase-l.js';

const sha256 = s => createHash('sha256').update(String(s)).digest('hex');
const moneyText = cents => (Number(cents || 0) / 100).toLocaleString('en-US',
  { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const scrub = (text, secret) => String(text || '').split(secret || '\0').join('[redacted]').slice(0, 500);
const err = (status, message, code) => Object.assign(new Error(message), { status, code });

export const GATEWAYS = {
  moyasar: {
    label: 'Moyasar',
    fields: { publishableKey: 'moyasar_publishable_key', secretKey: 'moyasar_secret_key', webhookSecret: 'moyasar_webhook_secret' },
    prefixes: { publishableKey: ['pk_'], secretKey: ['sk_'], webhookSecret: [] },
    baseUrl: () => (process.env.MOYASAR_API_BASE_URL || 'https://api.moyasar.com').replace(/\/$/, ''),
  },
  stripe: {
    label: 'Stripe',
    fields: { publishableKey: 'stripe_publishable_key', secretKey: 'stripe_secret_key', webhookSecret: 'stripe_webhook_secret' },
    prefixes: { publishableKey: ['pk_'], secretKey: ['sk_', 'rk_'], webhookSecret: ['whsec_'] },
    baseUrl: () => (process.env.STRIPE_API_BASE_URL || 'https://api.stripe.com').replace(/\/$/, ''),
  },
};

// Test/live label from the key prefix (pk_test_/sk_test_ vs pk_live_/sk_live_).
export function keyMode(key) {
  const k = String(key || '');
  if (/^(pk|sk|rk)_test_/.test(k)) return 'test';
  if (/^(pk|sk|rk)_live_/.test(k)) return 'live';
  return 'unknown';
}

async function settingsRow(companyId) {
  return (await db.execute({ sql: 'SELECT * FROM payment_gateway_settings WHERE company_id=?', args: [companyId] })).rows[0]
    || { company_id: companyId };
}
function decryptedKeys(row, gateway) {
  const out = {};
  for (const [field, col] of Object.entries(GATEWAYS[gateway].fields))
    out[field] = row[`${col}_enc`] ? decryptSecret(row.company_id, col, row[`${col}_enc`]) : null;
  return out;
}
// Readiness for one gateway: enabled + secret key present and decryptable.
// Publishable key is required for setup completeness (mode label + future
// embedded flows); the webhook secret is required before go-live so
// confirmations can be verified — checkout refuses without it rather than
// taking money it cannot confirm.
export function gatewayState(row, gateway) {
  const keys = decryptedKeys(row, gateway);
  const enabled = Number(row[`${gateway}_enabled`] || 0) === 1;
  const missing = [];
  if (!row[`${GATEWAYS[gateway].fields.publishableKey}_enc`]) missing.push('publishable key');
  if (!row[`${GATEWAYS[gateway].fields.secretKey}_enc`]) missing.push('secret key');
  if (!row[`${GATEWAYS[gateway].fields.webhookSecret}_enc`]) missing.push('webhook secret');
  const needsReentry = Object.entries(GATEWAYS[gateway].fields)
    .some(([, col]) => row[`${col}_enc`] && decryptSecret(row.company_id, col, row[`${col}_enc`]) === null);
  const mode = keyMode(keys.secretKey || keys.publishableKey);
  const modeMismatch = !!(keys.publishableKey && keys.secretKey
    && keyMode(keys.publishableKey) !== 'unknown' && keyMode(keys.secretKey) !== 'unknown'
    && keyMode(keys.publishableKey) !== keyMode(keys.secretKey));
  return {
    gateway, label: GATEWAYS[gateway].label, enabled, mode, modeMismatch, missing, needsReentry,
    configured: missing.length === 0 && !needsReentry,
    ready: enabled && missing.length === 0 && !needsReentry && !modeMismatch,
  };
}
export async function gatewayStates(companyId) {
  const row = await settingsRow(companyId);
  return { row, states: Object.keys(GATEWAYS).map(g => gatewayState(row, g)) };
}
// Public (customer-facing) state: no hints, no key material — just whether
// online payment is available, through which gateway(s), and the mode.
export async function gatewayPublicState(companyId) {
  const { states } = await gatewayStates(companyId);
  const ready = states.filter(s => s.ready);
  return {
    available: ready.length > 0,
    gateways: ready.map(s => ({ gateway: s.gateway, label: s.label, mode: s.mode })),
    defaultGateway: ready[0]?.gateway || null,
    setupMessage: ready.length ? ''
      : 'Online payment is not set up yet. The company needs to add its Moyasar or Stripe keys in Settings → Online payments before you can pay here.',
  };
}
function pickGateway(states, requested) {
  if (requested) {
    const s = states.find(x => x.gateway === requested);
    if (!s?.ready) throw err(409,
      `${GATEWAYS[requested]?.label || requested} online payment is not set up for this company yet. Add the gateway keys in Settings → Online payments first.`,
      'NO_GATEWAY');
    return s;
  }
  const ready = states.filter(s => s.ready);
  if (!ready.length) throw err(409,
    'Online payment is not set up yet. The company needs to add its Moyasar or Stripe keys in Settings → Online payments before payment can be taken here.',
    'NO_GATEWAY');
  return ready[0]; // Moyasar first (Saudi-first), then Stripe
}

export function appBaseUrl(req) {
  const env = (process.env.APP_BASE_URL || '').replace(/\/$/, '');
  if (env) return env;
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '');
  const proto = String(req?.headers?.['x-forwarded-proto'] || 'https').split(',')[0].trim();
  if (/^[a-z0-9.-]+(:\d+)?$/i.test(host) && ['http', 'https'].includes(proto)) return `${proto}://${host}`;
  return 'http://localhost:5173';
}

// ---- checkout session adapters (mocked over HTTP in smoke) ----------------
async function gatewayFetch(url, options, secret) {
  let r;
  try {
    r = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw err(502, `Could not reach the payment gateway (${scrub(e.message, secret)}). No payment was taken — please try again.`);
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = data?.error?.message || data?.message || data?.errors?.[0]?.message || `gateway returned ${r.status}`;
    throw err(502, `Payment gateway refused the checkout: ${scrub(msg, secret)}. No payment was taken.`);
  }
  return data;
}
export function moyasarInvoicePayload({ amount, currency, description, callbackUrl, metadata }) {
  return { amount, currency: String(currency || 'SAR').toUpperCase(), description, callback_url: callbackUrl, metadata };
}
export function stripeSessionForm({ amount, currency, description, successUrl, cancelUrl, customerEmail, metadata }) {
  const form = new URLSearchParams({
    mode: 'payment',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': String(currency || 'usd').toLowerCase(),
    'line_items[0][price_data][unit_amount]': String(amount),
    'line_items[0][price_data][product_data][name]': description,
    success_url: successUrl, cancel_url: cancelUrl,
    client_reference_id: metadata.attempt_id,
  });
  for (const [k, v] of Object.entries(metadata)) {
    form.set(`metadata[${k}]`, String(v));
    form.set(`payment_intent_data[metadata][${k}]`, String(v));
  }
  if (customerEmail) form.set('customer_email', customerEmail);
  return form;
}
async function createProviderSession({ gateway, secretKey, amount, currency, description, successUrl, cancelUrl, customerEmail, metadata }) {
  if (gateway === 'moyasar') {
    const data = await gatewayFetch(`${GATEWAYS.moyasar.baseUrl()}/v1/invoices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
        Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}` },
      body: JSON.stringify(moyasarInvoicePayload({ amount, currency, description, callbackUrl: successUrl, metadata })),
    }, secretKey);
    if (!data.id || !data.url) throw err(502, 'Moyasar did not return a checkout link. No payment was taken — please try again.');
    return { sessionId: data.id, checkoutUrl: data.url };
  }
  const data = await gatewayFetch(`${GATEWAYS.stripe.baseUrl()}/v1/checkout/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Bearer ${secretKey}`, 'Idempotency-Key': metadata.attempt_id },
    body: stripeSessionForm({ amount, currency, description, successUrl, cancelUrl, customerEmail, metadata }).toString(),
  }, secretKey);
  if (!data.id || !data.url) throw err(502, 'Stripe did not return a checkout link. No payment was taken — please try again.');
  return { sessionId: data.id, checkoutUrl: data.url };
}

// ---- invoice + checkout creation ------------------------------------------
async function invoiceForPayment(companyId, invoiceId, contactId = null) {
  const inv = (await db.execute({
    sql: `SELECT i.*, ${paidDerivedSql('i')} AS paid_derived, ${creditedDerivedSql('i')} AS credited_derived,
        c.name AS contact_name, c.email AS contact_email, c.phone AS contact_phone, c.whatsapp_opt_out
      FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id
      WHERE i.id=? AND i.company_id=?${contactId ? ' AND i.contact_id=?' : ''}`,
    args: contactId ? [invoiceId, companyId, contactId] : [invoiceId, companyId],
  })).rows[0];
  if (!inv) return null;
  return { ...inv, summary: paymentSummaryFrom(inv) };
}

// Create an attempt + hosted checkout session. Amount defaults to the full
// pending balance; partial amounts are allowed but never above pending.
async function createCheckout(req, { companyId, invoice, amountCents, gateway: requested, source, storefrontOrderId = null }) {
  if (invoice.status === 'void') throw err(409, 'This invoice is void and cannot be paid.');
  const pending = invoice.summary.pending;
  if (pending <= 0) throw err(409, 'This invoice is already paid in full. Nothing is pending.');
  const amount = amountCents === undefined || amountCents === null ? pending : Math.round(amountCents);
  if (!Number.isFinite(amount) || amount <= 0)
    throw err(400, 'Enter an amount greater than zero.');
  if (amount > pending)
    throw err(400, `Amount is more than the pending balance (${invoice.currency} ${moneyText(pending)}).`);
  const { row, states } = await gatewayStates(companyId);
  const state = pickGateway(states, requested); // throws NO_GATEWAY when unset
  const keys = decryptedKeys(row, state.gateway);
  const attemptId = randomUUID();
  await db.execute({
    sql: `INSERT INTO payment_attempts(id,company_id,branch_id,invoice_id,contact_id,storefront_order_id,gateway,mode,source,amount,currency,status)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending')`,
    args: [attemptId, companyId, invoice.branch_id || null, invoice.id, invoice.contact_id || null,
      storefrontOrderId, state.gateway, state.mode, source, amount, invoice.currency],
  });
  const base = appBaseUrl(req);
  const metadata = { attempt_id: attemptId, company_id: companyId, invoice_id: invoice.id, invoice_number: invoice.number };
  try {
    const session = await createProviderSession({
      gateway: state.gateway, secretKey: keys.secretKey, amount, currency: invoice.currency,
      description: `Invoice ${invoice.number}`,
      successUrl: `${base}/?payReturn=${attemptId}&result=success`,
      cancelUrl: `${base}/?payReturn=${attemptId}&result=cancel`,
      customerEmail: invoice.contact_email || '', metadata,
    });
    await db.execute({
      sql: `UPDATE payment_attempts SET status='redirected',provider_session_id=?,checkout_url=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`,
      args: [session.sessionId, session.checkoutUrl, attemptId],
    });
    return { attemptId, gateway: state.gateway, gatewayLabel: state.label, mode: state.mode,
      amount, currency: invoice.currency, checkoutUrl: session.checkoutUrl, status: 'redirected' };
  } catch (e) {
    await db.execute({
      sql: `UPDATE payment_attempts SET status='failed',error=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`,
      args: [scrub(e.message, keys.secretKey), attemptId],
    });
    e.attemptId = attemptId;
    throw e;
  }
}

// ---- idempotent confirmation ----------------------------------------------
// Records the money exactly once however many times the webhook/return
// verification fires. Hooks mirror a manual payment: journal, installment
// allocation, commission sync, reminder dismissal, inbox + bell + receipt.
async function confirmAttempt(attempt, providerPaymentId, H) {
  const companyId = attempt.company_id;
  // Claim: only an unpaid attempt can transition. Cancelled/expired are
  // claimable too — a customer can still complete a session they backed
  // out of, and money that moved must be recorded.
  const claim = await db.execute({
    sql: `UPDATE payment_attempts SET status='paid',provider_payment_id=?,paid_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND company_id=? AND status IN ('pending','redirected','cancelled','expired')`,
    args: [providerPaymentId || attempt.provider_payment_id || '', attempt.id, companyId],
  });
  const idemKey = `online:${attempt.id}`;
  const existing = (await db.execute({
    sql: 'SELECT id FROM payments WHERE company_id=? AND invoice_id=? AND idempotency_key=?',
    args: [companyId, attempt.invoice_id, idemKey],
  })).rows[0];
  if (existing) {
    if (!attempt.payment_id)
      await db.execute({ sql: 'UPDATE payment_attempts SET payment_id=? WHERE id=?', args: [existing.id, attempt.id] });
    return { duplicate: true, paymentId: existing.id };
  }
  if (!claim.rowsAffected && attempt.status !== 'paid')
    return { duplicate: true, paymentId: attempt.payment_id || null };

  const invoice = await invoiceForPayment(companyId, attempt.invoice_id);
  if (!invoice) return { duplicate: false, paymentId: null, error: 'invoice_missing' };
  const paymentId = randomUUID();
  const gatewayLabel = GATEWAYS[attempt.gateway].label;
  const ins = await db.execute({
    sql: `INSERT OR IGNORE INTO payments(id,company_id,invoice_id,amount,method,reference,note,payment_date,received_by,idempotency_key)
      VALUES(?,?,?,?,'card',?,?,?,NULL,?)`,
    args: [paymentId, companyId, attempt.invoice_id, Number(attempt.amount),
      `${attempt.gateway}:${providerPaymentId || attempt.provider_session_id}`,
      `Online payment via ${gatewayLabel} (${attempt.mode} mode, ${attempt.source.replace('_', ' ')})`,
      riyadhDate(), idemKey],
  });
  if (!ins.rowsAffected) { // a concurrent confirmation won the insert
    const winner = (await db.execute({
      sql: 'SELECT id FROM payments WHERE company_id=? AND invoice_id=? AND idempotency_key=?',
      args: [companyId, attempt.invoice_id, idemKey],
    })).rows[0];
    return { duplicate: true, paymentId: winner?.id || null };
  }
  await db.execute({ sql: 'UPDATE payment_attempts SET payment_id=? WHERE id=?', args: [paymentId, attempt.id] });

  // Paid/Pending + denormalized status from derived money.
  const after = await invoiceForPayment(companyId, attempt.invoice_id);
  await db.execute({
    sql: 'UPDATE invoices SET paid=?,status=? WHERE id=? AND company_id=?',
    args: [after.summary.paidSoFar, after.summary.status, attempt.invoice_id, companyId],
  });
  // Journal exactly once (guarded by source id).
  const journalExists = (await db.execute({
    sql: "SELECT id FROM journal_entries WHERE company_id=? AND source_type='online_payment' AND source_id=?",
    args: [companyId, paymentId],
  })).rows[0];
  if (!journalExists) {
    await H.postJournal({ companyId, sub: null, branchId: attempt.branch_id || null }, {
      description: `Online payment (${gatewayLabel}) for invoice ${invoice.number}`,
      sourceType: 'online_payment', sourceId: paymentId,
      lines: [{ code: '1000', debit: Number(attempt.amount) }, { code: '1100', credit: Number(attempt.amount) }],
    }).catch(e => console.error('online payment journal failed', e));
  }
  // Installment allocation (earliest qist first) + commission mirror.
  await allocatePaymentToActivePlan(companyId, attempt.invoice_id, paymentId, Number(attempt.amount))
    .catch(e => console.error('online payment installment allocation failed', e));
  await syncCommissionEvents(companyId).catch(e => console.error('online payment commission sync failed', e));
  // Countdown stop: settled invoices leave the reminder sweep (pending>0
  // filter); also dismiss any open reminder so the inbox clears.
  if (after.summary.pending <= 0) {
    await db.execute({
      sql: `UPDATE invoice_payment_reminders SET status='dismissed',dismissed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
        WHERE company_id=? AND invoice_id=? AND status IN ('open','snoozed')`,
      args: [companyId, attempt.invoice_id],
    }).catch(() => {});
  }
  if (attempt.storefront_order_id) {
    await db.execute({
      sql: `UPDATE storefront_orders SET payment_status='paid',status=CASE WHEN status='new' THEN 'confirmed' ELSE status END
        WHERE id=? AND company_id=?`,
      args: [attempt.storefront_order_id, companyId],
    }).catch(() => {});
  }
  // Inbox thread + bell notification + queued customer receipt.
  const amountLabel = `${attempt.currency} ${moneyText(attempt.amount)}`;
  const pendingLabel = after.summary.pending > 0
    ? `Pending balance is now ${attempt.currency} ${moneyText(after.summary.pending)}.`
    : 'Invoice is now paid in full.';
  const threadId = randomUUID();
  await db.batch([
    { sql: `INSERT INTO inbox_threads(id,company_id,branch_id,contact_id,channel,subject,status) VALUES(?,?,?,?,'manual',?,'open')`,
      args: [threadId, companyId, attempt.branch_id || null, attempt.contact_id || null, `Online payment received · ${invoice.number}`] },
    { sql: `INSERT INTO inbox_messages(id,thread_id,sender_type,sender_id,body) VALUES(?,?,'system',NULL,?)`,
      args: [randomUUID(), threadId,
        `💳 ${invoice.contact_name || 'Customer'} paid ${amountLabel} online via ${gatewayLabel} (${attempt.mode} mode) for invoice ${invoice.number}. ${pendingLabel}`] },
  ], 'write').catch(e => console.error('online payment inbox failed', e));
  await notifyRoles(companyId, ['owner', 'admin', 'manager', 'sales', 'accountant'], {
    kind: 'online_payment', title: `Online payment received: ${invoice.number}`,
    body: `${amountLabel} via ${gatewayLabel}. ${pendingLabel}`,
    linkView: 'Inbox', dedupeKey: `online-payment:${attempt.id}`, branchId: attempt.branch_id || null,
  }).catch(() => {});
  const receipt = `Thank you! We received your online payment of ${amountLabel} for invoice ${invoice.number} via ${gatewayLabel}. ${pendingLabel}`;
  const queueReceipt = async (channel, recipient) => {
    if (!recipient) return;
    await db.execute({
      sql: `INSERT OR IGNORE INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,reference_id,contact_id,dedupe_key,status)
        VALUES(?,?,?,?,?,?, 'online_payment_receipt',?,?,?,'pending_provider')`,
      args: [randomUUID(), companyId, channel, recipient, `Payment receipt: ${invoice.number}`, receipt,
        attempt.invoice_id, attempt.contact_id || null, `online-receipt:${attempt.id}:${channel}`],
    }).catch(() => {});
  };
  if (invoice.contact_email) await queueReceipt('email', invoice.contact_email);
  const phone = normalizePhone(invoice.customer_phone || invoice.contact_phone || '');
  if (validPhone(phone) && Number(invoice.whatsapp_opt_out || 0) !== 1) await queueReceipt('whatsapp', phone);
  await audit({ companyId, sub: null, branchId: attempt.branch_id || null },
    'online_payment_confirmed', 'payment_attempts', attempt.id,
    `invoice=${invoice.number} amount=${attempt.amount} gateway=${attempt.gateway} pending=${after.summary.pending}`);
  return { duplicate: false, paymentId, pending: after.summary.pending, status: after.summary.status };
}

async function attemptRow(companyId, attemptId) {
  return (await db.execute({ sql: 'SELECT * FROM payment_attempts WHERE id=? AND company_id=?', args: [attemptId, companyId] })).rows[0] || null;
}
async function attemptBySession(companyId, gateway, sessionId) {
  if (!sessionId) return null;
  return (await db.execute({
    sql: 'SELECT * FROM payment_attempts WHERE company_id=? AND gateway=? AND provider_session_id=?',
    args: [companyId, gateway, sessionId],
  })).rows[0] || null;
}

// Stripe webhook signature: t=...,v1=HMAC_SHA256(secret, `${t}.${rawBody}`).
export function verifyStripeSignature(rawBody, header, secret, toleranceSec = 300) {
  if (!rawBody || !header || !secret) return false;
  const parts = Object.fromEntries(String(header).split(',').map(p => {
    const i = p.indexOf('='); return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
  }));
  const t = Number(parts.t);
  if (!t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
  return safeEqual(expected, parts.v1);
}

export { createCheckout, invoiceForPayment };

const publicAttempt = a => ({
  id: a.id, invoiceId: a.invoice_id, invoiceNumber: a.invoice_number || '', contactId: a.contact_id,
  customerName: a.contact_name || '', gateway: a.gateway, gatewayLabel: GATEWAYS[a.gateway]?.label || a.gateway,
  mode: a.mode, source: a.source, amount: Number(a.amount), currency: a.currency, status: a.status,
  providerSessionId: a.provider_session_id || '', providerPaymentId: a.provider_payment_id || '',
  checkoutUrl: a.checkout_url || '', error: a.error || '', paidAt: a.paid_at || null,
  createdAt: a.created_at, updatedAt: a.updated_at,
});

export function registerOnlinePayments(app, H) {
  const { auth, permit, branchClause, getCompanySettings } = H;
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) {
    // Expected 4xx (no gateway, bad signature…) are not server failures;
    // never log req.path here — portal/pay paths carry secret tokens.
    if (!e.status || e.status >= 500) console.error('online-payments failed', e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.',
      ...(e.code ? { code: e.code } : {}), ...(e.attemptId ? { attemptId: e.attemptId } : {}) }); } };
  const parse = (schema, body, res) => { const p = schema.safeParse(body);
    if (!p.success) { res.status(400).json({ error: p.error.issues[0]?.message || 'Check the details.' }); return null; } return p.data; };
  const adminOnly = permit('owner', 'admin');
  // Credential-save limiter (per company+user), same pattern as Phase D.
  const credHits = new Map();
  const credRateLimit = max => (req, res, next) => {
    const k = `${req.identity.companyId}:${req.identity.sub}:${req.path}`, now = Date.now();
    const arr = (credHits.get(k) || []).filter(t => now - t < 60000);
    arr.push(now); credHits.set(k, arr);
    if (arr.length > max) return res.status(429).json({ error: 'Too many credential changes. Please wait a minute and try again.' });
    next();
  };
  // Public checkout limiter per IP + link/portal/store key.
  const publicHits = new Map();
  const publicRateLimit = keyOf => (req, res, next) => {
    const k = `${req.ip || 'local'}:${keyOf(req)}`, now = Date.now();
    const arr = (publicHits.get(k) || []).filter(t => now - t < 60000);
    if (arr.length >= 20) return res.status(429).json({ error: 'Too many payment attempts. Please wait a minute and try again.' });
    arr.push(now); publicHits.set(k, arr); next();
  };

  function publicSettings(req, row) {
    const base = appBaseUrl(req);
    const out = { encryptionKeySource: encryptionKeySource(), gateways: {} };
    for (const gateway of Object.keys(GATEWAYS)) {
      const state = gatewayState(row, gateway);
      const keys = {};
      for (const [field, col] of Object.entries(GATEWAYS[gateway].fields)) {
        const set = !!row[`${col}_enc`];
        keys[field] = { set, hint: set ? (row[`${col}_hint`] || '••••') : null,
          needsReentry: set && decryptSecret(row.company_id, col, row[`${col}_enc`]) === null };
      }
      out.gateways[gateway] = { ...state, keys,
        webhookUrl: `${base}/api/webhooks/payments/${row.company_id}/${gateway}`,
        setupHint: state.ready
          ? `${state.label} is ready (${state.mode} mode). Customers can pay from the portal, payment links and the storefront.`
          : `Add the ${state.label} publishable key, secret key and webhook secret, point the ${state.label} webhook at the URL below, then enable it.` };
    }
    out.available = Object.values(out.gateways).some(g => g.ready);
    out.updatedAt = row.updated_at || null;
    out.credentialsUpdatedAt = row.credentials_updated_at || null;
    return out;
  }

  // ---- Settings -> Online payments (owner/admin) ----
  app.get('/api/payment-gateways', auth, adminOnly, wrap(async (req, res) => {
    const row = await settingsRow(req.identity.companyId);
    res.json(publicSettings(req, { company_id: req.identity.companyId, ...row }));
  }));
  const gatewayInput = z.object({
    enabled: z.boolean().optional(),
    publishableKey: z.string().trim().max(500).optional(),
    secretKey: z.string().trim().max(500).optional(),
    webhookSecret: z.string().trim().max(500).optional(),
  }).strict();
  app.put('/api/payment-gateways', auth, adminOnly, credRateLimit(30), wrap(async (req, res) => {
    const d = parse(z.object({ moyasar: gatewayInput.optional(), stripe: gatewayInput.optional() }).strict(), req.body, res);
    if (!d) return;
    const companyId = req.identity.companyId;
    const cur = await settingsRow(companyId);
    const values = {}; const changedSecrets = [];
    for (const gateway of Object.keys(GATEWAYS)) {
      const input = d[gateway] || {};
      values[`${gateway}_enabled`] = input.enabled === undefined
        ? Number(cur[`${gateway}_enabled`] || 0) : (input.enabled ? 1 : 0);
      for (const [field, col] of Object.entries(GATEWAYS[gateway].fields)) {
        const value = input[field];
        if (value) {
          const prefixes = GATEWAYS[gateway].prefixes[field];
          if (prefixes.length && !prefixes.some(p => value.startsWith(p)))
            return res.status(400).json({ error: `${GATEWAYS[gateway].label} ${field} should start with ${prefixes.join(' or ')} — check you pasted the right key.` });
          values[`${col}_enc`] = encryptSecret(companyId, col, value);
          values[`${col}_hint`] = secretHint(value);
          changedSecrets.push(col);
        } else { // blank/omitted = keep saved value
          values[`${col}_enc`] = cur[`${col}_enc`] || '';
          values[`${col}_hint`] = cur[`${col}_hint`] || '';
        }
      }
    }
    const cols = Object.keys(values);
    await db.execute({ sql: `INSERT INTO payment_gateway_settings(company_id,${cols.join(',')},credentials_updated_at,updated_by,updated_at)
      VALUES(${['?', ...cols.map(() => '?')].join(',')},${changedSecrets.length ? 'CURRENT_TIMESTAMP' : '?'},?,CURRENT_TIMESTAMP)
      ON CONFLICT(company_id) DO UPDATE SET ${cols.map(c => `${c}=excluded.${c}`).join(',')},
      credentials_updated_at=${changedSecrets.length ? 'CURRENT_TIMESTAMP' : 'payment_gateway_settings.credentials_updated_at'},
      updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`,
      args: [companyId, ...cols.map(c => values[c]),
        ...(changedSecrets.length ? [] : [cur.credentials_updated_at || null]), req.identity.sub] });
    await audit(req.identity, changedSecrets.length ? 'payment_gateway_credentials_updated' : 'payment_gateway_updated',
      'payment_gateway_settings', companyId, changedSecrets.length ? `fields=${changedSecrets.join(',')}` : '');
    const row = await settingsRow(companyId);
    res.json({ ok: true, ...publicSettings(req, row) });
  }));
  app.delete('/api/payment-gateways/:gateway/credentials', auth, adminOnly, credRateLimit(30), wrap(async (req, res) => {
    const gateway = req.params.gateway;
    if (!GATEWAYS[gateway]) return res.status(404).json({ error: 'Unknown gateway.' });
    const companyId = req.identity.companyId;
    const sets = Object.values(GATEWAYS[gateway].fields).flatMap(col => [`${col}_enc=''`, `${col}_hint=''`]);
    await db.execute({ sql: 'INSERT INTO payment_gateway_settings(company_id) VALUES(?) ON CONFLICT(company_id) DO NOTHING', args: [companyId] });
    await db.execute({ sql: `UPDATE payment_gateway_settings SET ${sets.join(',')},${gateway}_enabled=0,
      credentials_updated_at=CURRENT_TIMESTAMP,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE company_id=?`,
      args: [req.identity.sub, companyId] });
    await audit(req.identity, 'payment_gateway_credentials_cleared', 'payment_gateway_settings', companyId, `gateway=${gateway}`);
    const row = await settingsRow(companyId);
    res.json({ ok: true, ...publicSettings(req, row) });
  }));
  // Availability for any signed-in role (invoice screen button state).
  app.get('/api/payment-gateways/status', auth, wrap(async (req, res) => {
    res.json({ onlinePayments: await gatewayPublicState(req.identity.companyId) });
  }));
  // Payment attempts log/status.
  app.get('/api/payment-gateways/attempts', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'a.');
    const invoiceId = String(req.query.invoiceId || '');
    const r = await db.execute({
      sql: `SELECT a.*,i.number AS invoice_number,c.name AS contact_name FROM payment_attempts a
        JOIN invoices i ON i.id=a.invoice_id AND i.company_id=a.company_id
        LEFT JOIN contacts c ON c.id=a.contact_id AND c.company_id=a.company_id
        WHERE a.company_id=?${scope.sql}${invoiceId ? ' AND a.invoice_id=?' : ''}
        ORDER BY a.created_at DESC,a.rowid DESC LIMIT 200`,
      args: [req.identity.companyId, ...scope.args, ...(invoiceId ? [invoiceId] : [])],
    });
    res.json({ attempts: r.rows.map(publicAttempt) });
  }));

  // ---- shareable invoice payment links (staff) ----
  const LINK_ROLES = permit('owner', 'admin', 'manager', 'sales', 'accountant', 'cashier');
  app.post('/api/invoices/:id/payment-link', auth, LINK_ROLES, wrap(async (req, res) => {
    const d = parse(z.object({
      amount: z.number().positive().max(1e9).optional(), // major units; omit = full pending at pay time
      expiresInDays: z.number().int().min(1).max(365).default(30),
      sendWhatsapp: z.boolean().default(false),
      phone: z.string().trim().max(40).optional(),
    }), req.body || {}, res);
    if (!d) return;
    const scope = branchClause(req.identity, 'i.');
    const scoped = (await db.execute({
      sql: `SELECT i.id FROM invoices i WHERE i.id=? AND i.company_id=?${scope.sql}`,
      args: [req.params.id, req.identity.companyId, ...scope.args],
    })).rows[0];
    if (!scoped) return res.status(404).json({ error: 'Invoice not found.' });
    const invoice = await invoiceForPayment(req.identity.companyId, req.params.id);
    if (invoice.status === 'void') return res.status(409).json({ error: 'This invoice is void — a payment link cannot be created.' });
    if (invoice.summary.pending <= 0) return res.status(409).json({ error: 'This invoice is already paid in full — no payment link needed.' });
    const amountCents = d.amount === undefined ? null : Math.round(d.amount * 100);
    if (amountCents !== null && amountCents > invoice.summary.pending)
      return res.status(400).json({ error: `Link amount is more than the pending balance (${invoice.currency} ${moneyText(invoice.summary.pending)}).` });
    const token = randomBytes(24).toString('base64url');
    const id = randomUUID();
    const expires = new Date(Date.now() + d.expiresInDays * 86400000).toISOString();
    await db.execute({
      sql: `INSERT INTO invoice_payment_links(id,company_id,branch_id,invoice_id,contact_id,token_hash,amount,expires_at,created_by)
        VALUES(?,?,?,?,?,?,?,?,?)`,
      args: [id, req.identity.companyId, invoice.branch_id || null, invoice.id, invoice.contact_id || null,
        sha256(token), amountCents, expires, req.identity.sub],
    });
    const payUrl = `${appBaseUrl(req)}/?pay=${token}`;
    const settings = await getCompanySettings(req.identity.companyId);
    const amountLabel = `${invoice.currency} ${moneyText(amountCents ?? invoice.summary.pending)}`;
    const message = `Assalamualaikum${invoice.contact_name ? ` ${invoice.contact_name}` : ''}, this is ${settings.displayName}. `
      + `Please pay ${amountLabel} for invoice ${invoice.number} online here: ${payUrl} (link expires ${expires.slice(0, 10)}). Thank you.`;
    let whatsapp = { requested: !!d.sendWhatsapp, queued: false };
    if (d.sendWhatsapp) {
      const phone = normalizePhone(d.phone || invoice.customer_phone || invoice.contact_phone || '');
      const integration = (await db.execute({
        sql: 'SELECT * FROM integration_settings WHERE company_id=?', args: [req.identity.companyId],
      }).catch(() => ({ rows: [] }))).rows[0] || {};
      if (!validPhone(phone)) whatsapp = { requested: true, queued: false, reason: 'No valid customer WhatsApp number on this invoice.' };
      else if (Number(invoice.whatsapp_opt_out || 0) === 1) whatsapp = { requested: true, queued: false, reason: 'Customer has opted out of WhatsApp messages.' };
      else if (!whatsappConnected(integration)) whatsapp = { requested: true, queued: false, reason: 'WhatsApp is not connected in Settings → Integrations. Use the wa.me link to send it yourself.' };
      else {
        await db.execute({
          sql: `INSERT INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,reference_id,contact_id,status,created_by)
            VALUES(?,?,'whatsapp',?,?,?,'invoice_payment_link',?,?,'pending_provider',?)`,
          args: [randomUUID(), req.identity.companyId, phone, `Payment link: ${invoice.number}`, message,
            invoice.id, invoice.contact_id || null, req.identity.sub],
        });
        whatsapp = { requested: true, queued: true, phone,
          note: 'Queued for WhatsApp delivery through your connected number (Settings → Integrations processes the queue).' };
      }
      whatsapp.waMeUrl = validPhone(phone) ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}` : null;
    }
    await audit(req.identity, 'invoice_payment_link_created', 'invoices', invoice.id,
      `${invoice.number} amount=${amountCents ?? 'pending'} whatsapp=${whatsapp.queued ? 'queued' : 'not_sent'}`);
    res.status(201).json({
      link: { id, invoiceId: invoice.id, invoiceNumber: invoice.number, amount: amountCents,
        currency: invoice.currency, pending: invoice.summary.pending, expiresAt: expires },
      payUrl, message, whatsapp,
      onlinePayments: await gatewayPublicState(req.identity.companyId),
    });
  }));
  app.get('/api/invoices/:id/payment-links', auth, LINK_ROLES, wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'i.');
    const invoice = (await db.execute({
      sql: `SELECT i.id,i.status,${paidDerivedSql('i')} AS paid_derived,${creditedDerivedSql('i')} AS credited_derived,i.total
        FROM invoices i WHERE i.id=? AND i.company_id=?${scope.sql}`,
      args: [req.params.id, req.identity.companyId, ...scope.args],
    })).rows[0];
    if (!invoice) return res.status(404).json({ error: 'Invoice not found.' });
    const pending = paymentSummaryFrom(invoice).pending;
    const r = await db.execute({
      sql: `SELECT id,amount,expires_at,revoked_at,last_used_at,created_at FROM invoice_payment_links
        WHERE company_id=? AND invoice_id=? ORDER BY created_at DESC,rowid DESC LIMIT 50`,
      args: [req.identity.companyId, req.params.id],
    });
    const now = new Date().toISOString();
    res.json({ links: r.rows.map(l => ({ id: l.id, amount: l.amount === null ? null : Number(l.amount),
      expiresAt: l.expires_at, revokedAt: l.revoked_at, lastUsedAt: l.last_used_at, createdAt: l.created_at,
      status: l.revoked_at ? 'revoked' : l.expires_at < now ? 'expired' : pending <= 0 ? 'paid' : 'active' })) });
  }));
  app.post('/api/invoices/:id/payment-links/:linkId/revoke', auth, LINK_ROLES, wrap(async (req, res) => {
    const r = await db.execute({
      sql: `UPDATE invoice_payment_links SET revoked_at=CURRENT_TIMESTAMP
        WHERE id=? AND invoice_id=? AND company_id=? AND revoked_at IS NULL`,
      args: [req.params.linkId, req.params.id, req.identity.companyId],
    });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Payment link not found or already revoked.' });
    await audit(req.identity, 'invoice_payment_link_revoked', 'invoices', req.params.id, `link=${req.params.linkId}`);
    res.json({ ok: true });
  }));

  // ---- public payment-link page ----
  async function paymentLinkIdentity(token) {
    const r = (await db.execute({
      sql: 'SELECT * FROM invoice_payment_links WHERE token_hash=?', args: [sha256(token)],
    })).rows[0];
    if (!r || r.revoked_at) return { error: 404, message: 'Payment link not found. Please ask the company for a new link.' };
    if (r.expires_at < new Date().toISOString())
      return { error: 410, message: 'This payment link has expired. Please ask the company for a new link.' };
    await db.execute({ sql: 'UPDATE invoice_payment_links SET last_used_at=CURRENT_TIMESTAMP WHERE id=?', args: [r.id] });
    return { link: r };
  }
  app.get('/api/pay/:token', wrap(async (req, res) => {
    const { link, error, message } = await paymentLinkIdentity(req.params.token);
    if (error) return res.status(error).json({ error: message });
    const invoice = await invoiceForPayment(link.company_id, link.invoice_id);
    if (!invoice) return res.status(404).json({ error: 'Invoice not found.' });
    const settings = await getCompanySettings(link.company_id);
    res.json({
      company: { name: settings.displayName, logoDataUrl: settings.logoDataUrl,
        primaryColor: settings.primaryColor, accentColor: settings.accentColor },
      customerName: invoice.contact_name || '',
      invoice: { id: invoice.id, number: invoice.number, currency: invoice.currency,
        total: Number(invoice.total), paid: invoice.summary.paidSoFar, credited: invoice.summary.credited,
        pending: invoice.summary.pending, status: invoice.summary.status, dueDate: invoice.due_date || null },
      link: { amount: link.amount === null ? null : Number(link.amount), expiresAt: link.expires_at },
      onlinePayments: await gatewayPublicState(link.company_id),
    });
  }));
  const checkoutBody = z.object({
    amount: z.number().positive().max(1e9).optional(), // major units; omit = full pending
    gateway: z.enum(['moyasar', 'stripe']).optional(),
  });
  app.post('/api/pay/:token/checkout', publicRateLimit(r => `pay:${r.params.token.slice(0, 12)}`), wrap(async (req, res) => {
    const d = parse(checkoutBody, req.body || {}, res);
    if (!d) return;
    const { link, error, message } = await paymentLinkIdentity(req.params.token);
    if (error) return res.status(error).json({ error: message });
    const invoice = await invoiceForPayment(link.company_id, link.invoice_id);
    if (!invoice) return res.status(404).json({ error: 'Invoice not found.' });
    // A link created for a fixed amount pays that amount (capped at pending);
    // otherwise the customer chooses full or partial.
    const amountCents = link.amount !== null && d.amount === undefined
      ? Math.min(Number(link.amount), invoice.summary.pending)
      : d.amount === undefined ? undefined : Math.round(d.amount * 100);
    const checkout = await createCheckout(req, { companyId: link.company_id, invoice,
      amountCents, gateway: d.gateway, source: 'payment_link' });
    res.status(201).json({ checkout });
  }));

  // ---- customer portal Pay now ----
  // Same token rules as the portal in phase-c.js (hashed, expiring,
  // revocable, single customer, portal + storefront module enabled).
  async function portalIdentity(token) {
    const r = (await db.execute({
      sql: `SELECT p.*,c.name AS contact_name,s.portal_enabled FROM portal_tokens p
        JOIN contacts c ON c.id=p.contact_id AND c.company_id=p.company_id
        LEFT JOIN company_settings s ON s.company_id=p.company_id WHERE p.token_hash=?`,
      args: [sha256(token)],
    })).rows[0];
    if (!r || r.revoked_at || r.expires_at < new Date().toISOString()) return null;
    if (r.portal_enabled !== null && Number(r.portal_enabled) !== 1) return null;
    if (!await moduleEnabled(r.company_id, 'storefront')) return null;
    return r;
  }
  app.post('/api/portal/:token/invoices/:id/pay',
    publicRateLimit(r => `portal:${r.params.token.slice(0, 12)}`), wrap(async (req, res) => {
    const d = parse(checkoutBody, req.body || {}, res);
    if (!d) return;
    const p = await portalIdentity(req.params.token);
    if (!p) return res.status(404).json({ error: 'Portal link not found or expired.' });
    const invoice = await invoiceForPayment(p.company_id, req.params.id, p.contact_id);
    if (!invoice) return res.status(404).json({ error: 'Invoice not found.' });
    const checkout = await createCheckout(req, { companyId: p.company_id, invoice,
      amountCents: d.amount === undefined ? undefined : Math.round(d.amount * 100),
      gateway: d.gateway, source: 'portal' });
    res.status(201).json({ checkout });
  }));

  // ---- success / cancel return page ----
  // Success never trusts the browser: the session is re-fetched from the
  // gateway with the company's secret key and only a provider-confirmed
  // paid status records money (the webhook usually beats this anyway).
  app.get('/api/pay/return/:attemptId', wrap(async (req, res) => {
    const attempt = (await db.execute({ sql: 'SELECT * FROM payment_attempts WHERE id=?', args: [req.params.attemptId] })).rows[0];
    if (!attempt) return res.status(404).json({ error: 'Payment attempt not found.' });
    const result = String(req.query.result || '');
    let message = '';
    if (result === 'cancel' && ['pending', 'redirected'].includes(attempt.status)) {
      await db.execute({
        sql: `UPDATE payment_attempts SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status IN ('pending','redirected')`,
        args: [attempt.id],
      });
      attempt.status = 'cancelled';
      message = 'Payment was cancelled — no money was taken. You can try again from your payment link or portal.';
    } else if (result === 'success' && attempt.status !== 'paid' && attempt.provider_session_id) {
      const row = await settingsRow(attempt.company_id);
      const keys = decryptedKeys(row, attempt.gateway);
      try {
        if (attempt.gateway === 'stripe') {
          const session = await gatewayFetch(
            `${GATEWAYS.stripe.baseUrl()}/v1/checkout/sessions/${encodeURIComponent(attempt.provider_session_id)}`,
            { headers: { Authorization: `Bearer ${keys.secretKey}` } }, keys.secretKey);
          if (session.payment_status === 'paid') {
            if (Number(session.amount_total) !== Number(attempt.amount))
              message = 'The gateway amount does not match this invoice payment. The company has been notified to check it manually.';
            else await confirmAttempt(attempt, session.payment_intent || session.id, H);
          }
        } else {
          const inv = await gatewayFetch(
            `${GATEWAYS.moyasar.baseUrl()}/v1/invoices/${encodeURIComponent(attempt.provider_session_id)}`,
            { headers: { Authorization: `Basic ${Buffer.from(`${keys.secretKey}:`).toString('base64')}` } }, keys.secretKey);
          if (inv.status === 'paid') {
            if (Number(inv.amount) !== Number(attempt.amount))
              message = 'The gateway amount does not match this invoice payment. The company has been notified to check it manually.';
            else await confirmAttempt(attempt, inv.id, H);
          }
        }
      } catch (e) {
        console.error('pay return verification failed', e.message);
      }
    }
    const fresh = await attemptRow(attempt.company_id, attempt.id);
    const invoice = await invoiceForPayment(attempt.company_id, attempt.invoice_id);
    const settings = await getCompanySettings(attempt.company_id);
    if (!message) {
      message = fresh.status === 'paid'
        ? `Payment received — thank you! ${invoice && invoice.summary.pending > 0
            ? `Pending balance is now ${attempt.currency} ${moneyText(invoice.summary.pending)}.`
            : 'Invoice is paid in full.'}`
        : fresh.status === 'cancelled' ? 'Payment was cancelled — no money was taken.'
        : 'Your payment is being confirmed with the gateway. This page and your invoice will update once confirmation arrives — please do not pay again.';
    }
    res.json({
      company: { name: settings.displayName, logoDataUrl: settings.logoDataUrl, primaryColor: settings.primaryColor },
      attempt: publicAttempt({ ...fresh, invoice_number: invoice?.number || '' }),
      invoice: invoice ? { number: invoice.number, currency: invoice.currency, total: Number(invoice.total),
        paid: invoice.summary.paidSoFar, pending: invoice.summary.pending, status: invoice.summary.status } : null,
      message,
    });
  }));

  // ---- per-company webhooks ----
  // The company id in the URL selects whose keys verify the event and whose
  // attempts can be confirmed — a valid event for company B can never pay
  // company A's invoice (attempt lookup is company-scoped).
  async function confirmFromWebhook(res, attempt, providerPaymentId, providerAmount) {
    if (!attempt) return res.json({ received: true, ignored: 'attempt_not_found' });
    if (providerAmount !== undefined && providerAmount !== null && Number(providerAmount) !== Number(attempt.amount)) {
      await db.execute({
        sql: `UPDATE payment_attempts SET error=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status!='paid'`,
        args: [`Webhook amount ${providerAmount} does not match attempt amount ${attempt.amount}; not auto-confirmed.`, attempt.id],
      });
      await audit({ companyId: attempt.company_id, sub: null, branchId: attempt.branch_id || null },
        'online_payment_amount_mismatch', 'payment_attempts', attempt.id,
        `webhook=${providerAmount} attempt=${attempt.amount}`);
      return res.json({ received: true, ignored: 'amount_mismatch' });
    }
    const out = await confirmAttempt(attempt, providerPaymentId, H);
    return res.json({ received: true, confirmed: !out.duplicate, duplicate: !!out.duplicate });
  }
  app.post('/api/webhooks/payments/:companyId/stripe', wrap(async (req, res) => {
    const row = await settingsRow(req.params.companyId);
    const keys = decryptedKeys(row, 'stripe');
    if (!keys.webhookSecret)
      return res.status(400).json({ error: 'Stripe webhook secret is not configured for this company.' });
    if (!verifyStripeSignature(req.rawBody, req.headers['stripe-signature'], keys.webhookSecret))
      return res.status(400).json({ error: 'Invalid Stripe webhook signature.' });
    const event = req.body || {};
    const object = event.data?.object || {};
    if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) {
      if (object.payment_status !== 'paid') return res.json({ received: true, ignored: 'not_paid' });
      const attempt = await attemptBySession(req.params.companyId, 'stripe', object.id)
        || (object.metadata?.attempt_id ? await attemptRow(req.params.companyId, object.metadata.attempt_id) : null);
      if (attempt && attempt.gateway !== 'stripe') return res.json({ received: true, ignored: 'gateway_mismatch' });
      return confirmFromWebhook(res, attempt, object.payment_intent || object.id, object.amount_total);
    }
    if (event.type === 'checkout.session.expired') {
      const attempt = await attemptBySession(req.params.companyId, 'stripe', object.id);
      if (attempt) await db.execute({
        sql: `UPDATE payment_attempts SET status='expired',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status IN ('pending','redirected')`,
        args: [attempt.id],
      });
      return res.json({ received: true, expired: !!attempt });
    }
    return res.json({ received: true, ignored: event.type || 'unknown_event' });
  }));
  app.post('/api/webhooks/payments/:companyId/moyasar', wrap(async (req, res) => {
    const row = await settingsRow(req.params.companyId);
    const keys = decryptedKeys(row, 'moyasar');
    if (!keys.webhookSecret)
      return res.status(400).json({ error: 'Moyasar webhook secret is not configured for this company.' });
    const body = req.body || {};
    const provided = body.secret_token || req.headers['x-secret-token'] || '';
    if (!safeEqual(provided, keys.webhookSecret))
      return res.status(401).json({ error: 'Invalid Moyasar webhook secret token.' });
    const data = body.data || body;
    if (data.status !== 'paid') return res.json({ received: true, ignored: data.status || body.type || 'not_paid' });
    const attempt = (data.metadata?.attempt_id ? await attemptRow(req.params.companyId, data.metadata.attempt_id) : null)
      || await attemptBySession(req.params.companyId, 'moyasar', data.invoice_id || data.id);
    if (attempt && attempt.gateway !== 'moyasar') return res.json({ received: true, ignored: 'gateway_mismatch' });
    return confirmFromWebhook(res, attempt, data.id, data.amount);
  }));
}
