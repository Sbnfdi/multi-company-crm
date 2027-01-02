// Phase 3: (1) payment due vs reminder countdown are explicitly
// labelled everywhere (14d due + 30d countdown must not read as one
// date), customer-facing dates are the payment due date; (2) POS
// receipt/list times are Asia/Riyadh, never device-local or UTC-sliced;
// (3) headings never break vertically (word-break/overflow + flex basis).
// Temp DB only. Usage: node scripts/phase3-due-pos-headings-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { formatRiyadhDateTime, riyadhDateKey, POS_TIME_ZONE } from '../src/riyadh-time.js';
import { receiptHtml, provisionalNumberFor } from '../src/offline-pos.js';

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -- ${String(detail).slice(0, 400)}`}`);
}
const src = f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const day = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

// ---------- Riyadh time helpers ----------
check('POS-TIME: zone is Asia/Riyadh', POS_TIME_ZONE === 'Asia/Riyadh');
check('POS-TIME: 21:30 UTC = 00:30 next day Riyadh (sqlite UTC string)',
  formatRiyadhDateTime('2027-01-01 21:30:00') === '02 Jan 2027, 00:30 (Riyadh)',
  formatRiyadhDateTime('2027-01-01 21:30:00'));
check('POS-TIME: ISO instant formats in Riyadh with label',
  formatRiyadhDateTime('2027-01-02T15:42:00.000Z') === '02 Jan 2027, 18:42 (Riyadh)',
  formatRiyadhDateTime('2027-01-02T15:42:00.000Z'));
check('POS-TIME: empty/invalid -> blank, never "Invalid Date"',
  formatRiyadhDateTime('') === '' && formatRiyadhDateTime('nope') === '' && formatRiyadhDateTime(null) === '');
check('POS-TIME: Riyadh date key rolls over at Riyadh midnight',
  riyadhDateKey('2027-01-01T21:30:00Z') === '2027-01-02' && riyadhDateKey('2027-01-01T20:30:00Z') === '2027-01-01');
check('POS-TIME: provisional receipt number uses the Riyadh date',
  provisionalNumberFor('key-123456', '2027-01-01T21:30:00Z').startsWith('OFF-20270102-'),
  provisionalNumberFor('key-123456', '2027-01-01T21:30:00Z'));
const offlineReceipt = receiptHtml({
  provisionalNumber: 'OFF-20270102-ABC123', soldAt: '2027-01-01T21:30:00Z',
  contactName: 'Walk-in customer', paymentMode: 'unpaid', dueDate: '2027-01-16',
  lines: [{ description: 'Rice', quantity: 1, unitPrice: 100 }], expectedTotalCents: 11500,
}, { companyName: 'P3 Co', currencySymbol: 'SAR ' });
check('POS-TIME: offline receipt shows Riyadh time + Please pay by (payment due)',
  offlineReceipt.includes('02 Jan 2027, 00:30 (Riyadh)')
  && offlineReceipt.includes('Please pay by (payment due)') && offlineReceipt.includes('2027-01-16'),
  offlineReceipt.slice(0, 400));

// ---------- Source guards: labels ----------
const workspace = src('CRMWorkspace.jsx'), settings = src('CompanySettings.jsx');
const phaseA = src('PhaseA.jsx'), offline = src('offline-pos.js'), css = src('styles.css');
const moneyActions = src('MoneyActions.jsx');
check('LABELS: countdown chip says Reminder countdown, never bare Overdue by',
  workspace.includes('Reminder countdown: ${span} left')
  && workspace.includes('Reminder countdown ended ${span} ago')
  && !workspace.includes('Overdue by ${span}'));
check('LABELS: invoice/POS rows show Payment due beside the reminder chip',
  workspace.includes('Payment due ${date(i.due_date)}') && workspace.includes('No payment due date'));
check('LABELS: forms say Payment due date; reminder never ends before it',
  workspace.includes('Payment due date (optional — reminder countdown never ends before it)')
  && workspace.includes('Payment due date (optional)'));
check('LABELS: settings explains 14d due vs 30d reminder with the example',
  settings.includes('Payments & reminder countdown')
  && settings.includes('Reminder countdown time')
  && settings.includes('payment due in 14 days with a 30-day reminder countdown'));
check('LABELS: settings preview sample due follows countdown setting, not fixed 14d',
  !settings.includes('Date.now() + 14 * 864e5).toISOString()')
  && settings.includes('paymentCountdownValue ?? 7'));
check('LABELS: invoice detail shows both dates labelled',
  settings.includes('Payment due:') && settings.includes('Reminder countdown ends')
  && settings.includes('Reminder countdown ended'));
check('LABELS: print sheet keeps only Payment due (no countdown on print)',
  settings.includes("t('Payment due')")
  && !/Payment countdown|Reminder countdown/.test(
    settings.slice(settings.indexOf('export function DocumentSheet'), settings.indexOf('export function PaymentSummarySection'))));
check('LABELS: POS receipt Please pay by = payment due, fallback reminder date',
  phaseA.includes('Please pay by (payment due)')
  && phaseA.includes('receipt.invoice.due_date || riyadhDateKey(receipt.invoice.payment_deadline)'));
check('POS-TIME: every POS surface formats via the Riyadh helper',
  (workspace.match(/formatRiyadhDateTime\(/g) || []).length >= 6
  && phaseA.includes('formatRiyadhDateTime(receipt.invoice.created_at)')
  && offline.includes('formatRiyadhDateTime(sale.soldAt)')
  && !offline.includes('toLocaleString()'));
check('POS-TIME: drawer/Z-report/history times are Riyadh, not UTC slices',
  (moneyActions.match(/formatRiyadhDateTime\(/g) || []).length >= 4
  && !moneyActions.includes("slice(0, 16).replace('T', ' ')"));
check('POS-TIME: POS lists no longer UTC-slice created_at for the sale time',
  !workspace.includes("Counter sale · {date(i.created_at?.slice(0,10))}")
  && workspace.includes('Counter sale · ${formatRiyadhDateTime(i.created_at)}'));

// ---------- Source guards: headings ----------
const headingBlock = css.slice(css.indexOf('Phase 3: headings must never break vertically'));
check('HEADINGS: h1-h4 + heading classes wrap at words, never anywhere',
  headingBlock.includes('h1,h2,h3,h4') && headingBlock.includes('word-break:normal;overflow-wrap:break-word'));
check('HEADINGS: heading copy keeps readable flex basis (action wraps, not squeeze)',
  headingBlock.includes('flex:1 1 min(240px,100%)') && headingBlock.includes('min-width:min(240px,100%)'));
check('HEADINGS: column/table headings break-word, not anywhere/letter-stack',
  headingBlock.includes('.doc-lines th') && headingBlock.includes('overflow-wrap:break-word;hyphens:none'));

// ---------- API: 14d due vs 30d countdown (temp DB) ----------
const port = 7100 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-p3-'));
const stamp = Date.now().toString(36);
async function req(path, { method = 'GET', token, body } = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: r.status, data };
}
const server = spawn('node', ['server/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env, PORT: String(port),
    JWT_SECRET: 'phase3-throwaway-secret-0123456789abcdef',
    TURSO_DATABASE_URL: `file:${join(dir, 'test.db')}`, TURSO_AUTH_TOKEN: '',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'phase3-throwaway-key-0123456789',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

try {
  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }
  const su = await req('/api/auth/signup', { method: 'POST', body: { email: `p3-${stamp}@example.test`, password: 'p3-password-1', name: 'Owner', companyName: 'P3 Co' } });
  const token = su.data.token;
  check('API: signup on temp DB', !!token, JSON.stringify(su.data).slice(0, 200));

  const set = await req('/api/company-settings', { method: 'PUT', token, body: {
    paymentCountdownEnabled: true, paymentCountdownValue: 30, paymentCountdownUnit: 'days', paymentAutoWhatsapp: true } });
  check('API: reminder countdown setting saves (30 days)',
    set.status === 200 && set.data.settings.paymentCountdownValue === 30, JSON.stringify(set.data).slice(0, 200));

  // Payment due in 14 days, reminder countdown 30 days: two dates.
  const inv = await req('/api/invoices', { method: 'POST', token, body: {
    customerPhone: '+966511111111', dueDate: day(14),
    lines: [{ description: 'Item', quantity: 1, unitPrice: 100 }] } });
  const invId = inv.data.invoice?.id;
  const deadlineDays = (new Date(inv.data.invoice?.paymentDeadline).getTime() - Date.now()) / 86400000;
  check('API: due +14d kept, reminder deadline +30d (separate dates)',
    inv.status === 201 && deadlineDays > 29 && deadlineDays <= 30.1,
    `${inv.status}/${deadlineDays}/${JSON.stringify(inv.data.invoice).slice(0, 200)}`);
  const list = await req('/api/invoices?limit=100', { token });
  const row = list.data.invoices?.find(i => i.id === invId);
  check('API: invoice list row carries both due_date and payment_deadline',
    row?.due_date === day(14) && !!row?.payment_deadline, JSON.stringify(row).slice(0, 300));

  // POS unpaid sale with a payment due date.
  const sale = await req('/api/pos/sales', { method: 'POST', token, body: {
    paymentMode: 'unpaid', customerPhone: '+966511111111', dueDate: day(14),
    idempotencyKey: `p3-sale-${stamp}`,
    lines: [{ description: 'Counter item', quantity: 1, unitPrice: 50 }] } });
  const saleId = sale.data.sale?.id || sale.data.invoice?.id;
  check('API: POS unpaid sale created', sale.status === 201 && !!saleId, JSON.stringify(sale.data).slice(0, 300));
  const unpaid = await req('/api/pos/unpaid-invoices', { token });
  const unpaidRow = unpaid.data.invoices?.find(i => i.id === saleId);
  check('API: POS unpaid row carries due_date + payment_deadline + created_at',
    unpaidRow?.due_date === day(14) && !!unpaidRow?.payment_deadline && !!unpaidRow?.created_at,
    JSON.stringify(unpaidRow).slice(0, 300));
  const receipt = await req(`/api/pos/sales/${saleId}/receipt`, { token });
  check('API: POS receipt carries due_date (pay-by) + created_at (Riyadh display)',
    receipt.status === 200 && receipt.data.receipt?.invoice?.due_date === day(14)
    && !!receipt.data.receipt?.invoice?.created_at,
    JSON.stringify(receipt.data).slice(0, 300));

  // Reminder message: {due_date}/days_overdue from payment due, not the
  // 30-day reminder deadline. Invoice due yesterday, countdown 30d;
  // force the reminder deadline past and sweep.
  const overdueInv = await req('/api/invoices', { method: 'POST', token, body: {
    customerPhone: '+966522222222', dueDate: day(-1),
    lines: [{ description: 'Late item', quantity: 1, unitPrice: 80 }] } });
  const db = createClient({ url: `file:${join(dir, 'test.db')}` });
  await db.execute({ sql: 'UPDATE invoices SET payment_deadline=? WHERE id=?',
    args: [new Date(Date.now() - 3600000).toISOString(), overdueInv.data.invoice.id] });
  const reminders = await req('/api/payment-reminders', { token });
  const mine = reminders.data.reminders?.find(r => r.invoiceId === overdueInv.data.invoice.id);
  check('API: reminder exposes dueDate separately from paymentDeadline',
    mine?.dueDate === day(-1) && !!mine?.paymentDeadline, JSON.stringify(mine).slice(0, 300));
  check('API: reminder message due date + days overdue count from payment due',
    !!mine && mine.message.includes(day(-1)) && /[12] day\(s\) overdue/.test(mine.message),
    mine?.message);
  check('API: not-yet-expired 14/30 invoice has no reminder yet',
    !reminders.data.reminders?.some(r => r.invoiceId === invId));
} catch (e) {
  check('harness completed without exception', false, e.stack || e.message);
  console.log(serverLog.slice(-2000));
} finally {
  server.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
