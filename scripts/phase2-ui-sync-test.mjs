// Phase 2 (slow/late UI): lists skeleton not empty, invoice preview VAT
// hydrates immediately (never 0% transient), payment numbers sync
// optimistically across row/paymentSummary/overview. Unit-tests the
// pure helpers, proves list endpoints carry VAT fields against an
// isolated temp SQLite DB, and source-guards the skeleton wiring.
// Usage: node scripts/phase2-ui-sync-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hydrateDocVat, docVatRateBps, applyInvoiceMoney, applyInvoiceMoneyToList,
  adjustOverviewMoney, normalizeDocRow, paymentSummaryFor,
} from '../src/ui-sync.js';

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -- ${String(detail).slice(0, 400)}`}`);
}
const src = f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const settings = { zatcaEnabled: true, zatcaRateBps: 1500, taxRateBps: 0 };

// ---------- VAT hydration ----------
check('VAT: list row without tax fields hydrates 15% + provisional tax from total',
  (() => { const d = hydrateDocVat({ total: 11500 }, settings); return d.tax_rate_bps === 1500 && d.tax === 1500; })());
check('VAT: stored rate wins over settings (5% invoice stays 5%)',
  docVatRateBps({ tax_rate_bps: 500, tax: 500 }, settings) === 500);
check('VAT: genuine zero-rated invoice stays 0% / tax 0',
  (() => { const d = hydrateDocVat({ total: 10000, tax: 0, tax_rate_bps: 0 }, settings); return d.tax_rate_bps === 0 && d.tax === 0; })());
check('VAT: quote row with tax but no rate gets company rate, tax untouched',
  (() => { const d = hydrateDocVat({ total: 11500, tax: 1500 }, settings); return d.tax_rate_bps === 1500 && d.tax === 1500 && !d._vatProvisional; })());
check('VAT: non-ZATCA company uses taxRateBps',
  docVatRateBps({}, { zatcaEnabled: false, zatcaRateBps: 1500, taxRateBps: 500 }) === 500);

// ---------- Payment sync helpers ----------
const row = { id: 'i1', total: 9200, paid: 0, credited: 0, status: 'unpaid', paymentSummary: paymentSummaryFor({ total: 9200 }) };
const partial = applyInvoiceMoney(row, { paid: 4200 });
check('PAY: partial moves paid, pending, status and paymentSummary together',
  partial.paid === 4200 && partial.pending === 5000 && partial.status === 'partial'
  && partial.paymentSummary.paidSoFar === 4200 && partial.paymentSummary.pending === 5000
  && partial.paymentSummary.percentPaid === 46, JSON.stringify(partial));
const settled = applyInvoiceMoney(partial, { paid: 9200 });
check('PAY: settling zeroes pending and marks paid everywhere',
  settled.pending === 0 && settled.status === 'paid' && settled.paymentSummary.percentSettled === 100);
const credited = applyInvoiceMoney(row, { credited: 9200, pending: 0 });
check('PAY: full credit settles without touching paid',
  credited.paid === 0 && credited.credited === 9200 && credited.pending === 0 && credited.status === 'paid');
check('PAY: list apply touches only the target row',
  applyInvoiceMoneyToList([row, { ...row, id: 'i2' }], 'i2', { paid: 100 })[0].paid === 0);
const overview = { unpaidInvoices: 3, invoiceTotals: { invoiced: 27600, paid: 0, credited: 0, pending: 27600, collectionsToday: 0 } };
const afterPay = adjustOverviewMoney(overview, { paidDelta: 4200, pendingDelta: -4200, collectionsDelta: 4200 });
check('PAY: overview paid/pending/collections move in the same tick',
  afterPay.invoiceTotals.paid === 4200 && afterPay.invoiceTotals.pending === 23400
  && afterPay.invoiceTotals.collectionsToday === 4200 && afterPay.unpaidInvoices === 3);
const afterSettle = adjustOverviewMoney(afterPay, { paidDelta: 5000, pendingDelta: -5000, unpaidDelta: -1, collectionsDelta: 5000 });
check('PAY: overview unpaid count drops on settle, never below zero',
  afterSettle.unpaidInvoices === 2
  && adjustOverviewMoney(afterSettle, { unpaidDelta: -99 }).unpaidInvoices === 0);
const normalized = normalizeDocRow(
  { id: 'i9', number: 'INV-9', total: 11500, subtotal: 10000, tax: 1500, taxRateBps: 1500, deliveryCharges: 0, status: 'unpaid', createdAt: '2027-01-02' },
  { contact_name: 'Customer' });
check('PAY: create response normalizes to list shape with VAT + summary',
  normalized.tax_rate_bps === 1500 && normalized.tax === 1500 && normalized.pending === 11500
  && normalized.paymentSummary.pending === 11500 && normalized.contact_name === 'Customer',
  JSON.stringify(normalized));

// ---------- Source guards: skeleton, not empty ----------
const workspace = src('CRMWorkspace.jsx'), phaseB = src('PhaseB.jsx'), phaseC = src('PhaseC.jsx');
const commissions = src('Commissions.jsx'), companySettings = src('CompanySettings.jsx'), phaseA = src('PhaseA.jsx');
check('UI: loading stays until every view endpoint settles (secondary lists skeleton)',
  workspace.includes('loading stays on until every endpoint settles')
  && !workspace.includes("if(idx===0){setLoading(false)"));
check('UI: overview stats skeleton only on first load, never over cached figures',
  workspace.includes('rawLoading&&!('));
check('UI: invoices unpaid tab count skeletons instead of 0-flash',
  workspace.includes("loading&&!items.length?'…'"));
check('UI: Contracts/Rentals/Campaigns skeleton before empty copy',
  ['Loading contracts', 'Loading resources', 'Loading bookings', 'Loading campaigns']
    .every(s => phaseB.includes(s)));
check('UI: Payroll/Documents/Approvals skeleton before empty copy',
  ['Loading payroll', 'Loading documents', 'Loading approval requests'].every(s => phaseC.includes(s)));
check('UI: Commissions rows/rules skeleton before empty copy',
  commissions.includes('Loading commissions') && commissions.includes('Loading commission rules'));
check('UI: Operations paints each section as its endpoint lands',
  phaseA.includes('Paint each section as its endpoint lands') && phaseA.includes('Loading notifications'));
check('UI: preview VAT hydrates from settings in DocumentSheet + openDocument',
  companySettings.includes('hydrateDocVat(rawDoc, settings)') && workspace.includes('hydrateDocVat({...item'));
check('UI: settings hydrate from bootstrap, API cache, then shell',
  workspace.includes("'/api/company-settings'") && workspace.includes('bootstrap?.settings'));
check('UI: one sync point for payment/credit/void/delete outcomes',
  workspace.includes('syncInvoiceMoney') && workspace.includes('onChanged={syncInvoiceMoney}'));
check('UI: payment summary in preview is optimistic with rollback',
  companySettings.includes('optimistic: true') && companySettings.includes('rollback: true'));

// ---------- API: list rows carry VAT fields (temp DB) ----------
const port = 6800 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-p2-'));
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
    JWT_SECRET: 'phase2-throwaway-secret-0123456789abcdef',
    TURSO_DATABASE_URL: `file:${join(dir, 'test.db')}`, TURSO_AUTH_TOKEN: '',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'phase2-throwaway-key-0123456789',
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
  const su = await req('/api/auth/signup', { method: 'POST', body: { email: `p2-${stamp}@example.test`, password: 'p2-password-1', name: 'Owner', companyName: 'P2 Co' } });
  const token = su.data.token;
  check('API: signup on temp DB', !!token, JSON.stringify(su.data).slice(0, 200));

  const inv = await req('/api/invoices', { method: 'POST', token, body: { lines: [{ description: 'Item', quantity: 2, unitPrice: 40 }] } });
  check('API: invoice 92.00 incl. 15% VAT created', inv.data.invoice?.total === 9200, JSON.stringify(inv.data).slice(0, 300));

  const list = await req('/api/invoices?limit=100', { token });
  const listRow = list.data.invoices?.find(i => i.id === inv.data.invoice.id);
  check('API: invoice LIST row carries subtotal/tax/rate (preview never 0%)',
    listRow?.subtotal === 8000 && listRow?.tax === 1200 && listRow?.tax_rate_bps === 1500,
    JSON.stringify(listRow));

  const quote = await req('/api/quotes', { method: 'POST', token, body: { lines: [{ description: 'Item', quantity: 1, unitPrice: 100 }] } });
  const quotes = await req('/api/quotes', { token });
  const quoteRow = quotes.data.quotes?.find(q => q.id === quote.data.quote.id);
  check('API: quote LIST row carries tax rate', quoteRow?.tax_rate_bps === 1500 && quoteRow?.tax === 1500,
    JSON.stringify(quoteRow));

  const unpaid = await req('/api/pos/unpaid-invoices', { token });
  const unpaidRow = unpaid.data.invoices?.find(i => i.id === inv.data.invoice.id);
  check('API: POS unpaid row carries VAT fields + exact outstanding total',
    unpaidRow?.tax === 1200 && unpaidRow?.tax_rate_bps === 1500 && unpaid.data.totalOutstanding === 9200,
    JSON.stringify(unpaidRow));

  // Payment numbers: server truth the optimistic UI must match.
  const pay = await req(`/api/invoices/${inv.data.invoice.id}/payments`, { method: 'POST', token, body: { amount: 42, method: 'cash', idempotencyKey: `p2-pay-${stamp}` } });
  check('API: partial payment returns paid/pending/status for instant sync',
    pay.status === 201 && pay.data.paid === 4200 && pay.data.pending === 5000 && pay.data.status === 'partial',
    JSON.stringify(pay.data));
  const after = await req('/api/invoices?limit=100', { token });
  const afterRow = after.data.invoices?.find(i => i.id === inv.data.invoice.id);
  check('API: list row after payment matches optimistic figures exactly',
    afterRow?.paid === 4200 && afterRow?.paymentSummary?.paidSoFar === 4200
    && afterRow?.paymentSummary?.pending === 5000 && afterRow?.status === 'partial',
    JSON.stringify(afterRow));
  const overviewRes = await req('/api/crm/overview', { token });
  check('API: overview pending/paid match the payment immediately',
    overviewRes.data.invoiceTotals?.pending === 5000 && overviewRes.data.invoiceTotals?.paid === 4200
    && overviewRes.data.unpaidInvoices === 1, JSON.stringify(overviewRes.data.invoiceTotals));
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
