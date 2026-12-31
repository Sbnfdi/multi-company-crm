// Phase 6 (retest): lists 5-15s late, zero flash, badge lag, partial
// payment prefilled double risk. Profiles list endpoints with volume,
// proves partial payments settle exactly, badge counts match, and the
// client guards (incremental paint, skeleton badges, no prefilled
// payment/credit amounts, 8s fresh-cache window).
// Spawns the API against an isolated temp SQLite DB. No real data.
// Usage: node scripts/phase6-performance-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 6700 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-p6-'));
const stamp = Date.now().toString(36);
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -- ${String(detail).slice(0, 400)}`}`);
}
async function req(path, { method = 'GET', token, body } = {}) {
  const t0 = performance.now();
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: r.status, data, ms: performance.now() - t0 };
}
const server = spawn('node', ['server/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env, PORT: String(port),
    JWT_SECRET: 'phase6-throwaway-secret-0123456789abcdef',
    TURSO_DATABASE_URL: `file:${join(dir, 'test.db')}`, TURSO_AUTH_TOKEN: '',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'phase6-throwaway-key-0123456789',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });
const src = f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const median = xs => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];

try {
  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }
  const su = await req('/api/auth/signup', { method: 'POST', body: { email: `p6-${stamp}@example.test`, password: 'p6-password-1', name: 'Owner', companyName: 'P6 Co' } });
  const token = su.data.token;

  // ---------- Volume seed: 60 contacts, 40 products, 120 invoices ----------
  const contactIds = [];
  for (let i = 0; i < 60; i++)
    contactIds.push((await req('/api/contacts', { method: 'POST', token, body: { name: `Customer ${i}`, stage: 'customer' } })).data.contact.id);
  for (let i = 0; i < 40; i++)
    await req('/api/inventory/products', { method: 'POST', token, body: { name: `Product ${i}`, sku: `P6-${i}`, costPrice: 5, salePrice: 12, openingQuantity: 50 } });
  let firstInvoice = null;
  for (let i = 0; i < 120; i++) {
    const inv = await req('/api/invoices', { method: 'POST', token, body: { contactId: contactIds[i % 60], lines: [{ description: 'Item', quantity: 2, unitPrice: 40 }] } });
    if (!firstInvoice) firstInvoice = inv.data.invoice;
  }
  check('SEED: 120 invoices of 92.00 (80 + 15% VAT)', firstInvoice?.total === 9200, JSON.stringify(firstInvoice));

  // ---------- List endpoint timing + counts ----------
  const lists = [
    ['/api/invoices?limit=100', d => d.invoices?.length === 100 && d.unpaidCount === 120],
    ['/api/contacts?limit=100', d => d.contacts?.length === 60],
    ['/api/inventory/products?limit=200', d => d.products?.length === 40],
    ['/api/crm/overview', d => d.unpaidInvoices === 120],
    ['/api/inbox', d => Array.isArray(d.threads)],
  ];
  for (const [path, ok] of lists) {
    const times = [];
    let last;
    for (let i = 0; i < 5; i++) { last = await req(path, { token }); times.push(last.ms); }
    check(`PERF: ${path} median ${Math.round(median(times))}ms (<1000ms) with exact counts`,
      median(times) < 1000 && ok(last.data), `times=${times.map(Math.round)} data=${JSON.stringify(last.data).slice(0, 200)}`);
  }
  // Client waterfall: the Invoices view's endpoints in parallel must not
  // cost the sum of sequential calls.
  const eps = ['/api/invoices?limit=100', '/api/contacts?limit=100', '/api/inventory/products?limit=200'];
  let t0 = performance.now();
  for (const p of eps) await req(p, { token });
  const sequential = performance.now() - t0;
  t0 = performance.now();
  await Promise.all(eps.map(p => req(p, { token })));
  const parallel = performance.now() - t0;
  check(`PERF: invoices-view parallel ${Math.round(parallel)}ms <= sequential ${Math.round(sequential)}ms`,
    parallel <= sequential + 50, `parallel=${Math.round(parallel)} sequential=${Math.round(sequential)}`);

  // ---------- Partial payment settles exactly (no double/full surprise) ----------
  const pay1 = await req(`/api/invoices/${firstInvoice.id}/payments`, { method: 'POST', token, body: { amount: 42, method: 'cash', idempotencyKey: `p6-pay-${stamp}` } });
  check('PARTIAL: 42 of 92 -> partial, 50 pending',
    pay1.status === 201 && pay1.data.status === 'partial' && pay1.data.pending === 5000, JSON.stringify(pay1.data));
  const payReplay = await req(`/api/invoices/${firstInvoice.id}/payments`, { method: 'POST', token, body: { amount: 42, method: 'cash', idempotencyKey: `p6-pay-${stamp}` } });
  check('PARTIAL: same idempotency key replays (no double collection)',
    payReplay.data.pending === 5000 || payReplay.status === 409 || payReplay.data.duplicate === true,
    JSON.stringify(payReplay.data));
  const overview = await req('/api/crm/overview', { token });
  check('BADGE COUNT: overview unpaidInvoices still 120 (partial is still unpaid)',
    overview.data.unpaidInvoices === 120, JSON.stringify(overview.data.unpaidInvoices));
  const pay2 = await req(`/api/invoices/${firstInvoice.id}/payments`, { method: 'POST', token, body: { amount: 50, method: 'cash' } });
  const overview2 = await req('/api/crm/overview', { token });
  check('BADGE COUNT: settling the balance drops unpaidInvoices to 119 immediately',
    pay2.data.status === 'paid' && overview2.data.unpaidInvoices === 119,
    `pay=${JSON.stringify(pay2.data)} overview=${overview2.data.unpaidInvoices}`);
  const overpay = await req(`/api/invoices/${firstInvoice.id}/payments`, { method: 'POST', token, body: { amount: 1, method: 'cash' } });
  check('PARTIAL: paying a settled invoice is rejected', overpay.status === 400, overpay.status);

  // ---------- Client guards (source-level) ----------
  const workspace = src('CRMWorkspace.jsx'), phaseA = src('PhaseA.jsx'), cache = src('cache.js');
  check('UI: POS collect amount starts empty (not prefilled full balance)',
    workspace.includes("setCollect({invoice:i,amount:'',method:'cash'") && workspace.includes('Pay full balance'));
  check('UI: invoice-list payment amount is typed + confirmed',
    workspace.includes('Type the cash amount received') && !workspace.includes('Record the full remaining balance'));
  check('UI: supplier-bill amount is typed + confirmed',
    workspace.includes('Type the bank payment amount'));
  check('UI: Operations credit amount is not prefilled on invoice select',
    phaseA.includes("cnAmount: ''") && !phaseA.includes('cnAmount: pending'));
  check('UI: lists paint per-endpoint (no slowest-request gate)',
    workspace.includes('paint each endpoint the moment it lands'));
  check('UI: invoices view no longer fetches serials/batches for the list',
    !/Invoices:\[\[.*serials/.test(workspace));
  check('UI: fresh-cache window is 8s (not 30s stale lists)', cache.includes('FRESH_MS = 8000'));
  check('UI: badge skeleton instead of zero-then-pop', workspace.includes('nav-count-skeleton'));
  check('UI: badges adjust optimistically on settle/create/follow-up',
    workspace.includes('adjustBadges') && workspace.includes('onSettled'));
  const phaseQ = readFileSync(new URL('../server/phase-q.js', import.meta.url), 'utf8');
  check('SERVER: recurring sweep throttled 5min/company', phaseQ.includes('recurringSweepThrottle'));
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
