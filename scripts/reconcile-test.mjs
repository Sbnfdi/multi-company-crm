// Phase 3 (retest): inventory stock value vs GL + AR subledger vs GL.
// Stock (FIFO layers) must equal GL 1200 and AR aging (subledger) must
// equal GL 1100 exactly after sales, payments, credits, refunds and
// voids — including the 57.50-on-a-115-invoice shapes from retest.
// Reconcile/repair endpoints align legacy drift once; second run no-op.
// Spawns the API against an isolated temp SQLite DB. No real data.
// Usage: node scripts/reconcile-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 5700 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-rec-'));
const stamp = Date.now().toString(36);
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -- ${String(detail).slice(0, 400)}`}`);
}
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
    JWT_SECRET: 'reconcile-throwaway-secret-0123456789',
    TURSO_DATABASE_URL: `file:${join(dir, 'test.db')}`,
    TURSO_AUTH_TOKEN: '', APP_ORIGIN: 'http://localhost:5173', NODE_ENV: 'test',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'reconcile-throwaway-key-0123456789',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

async function signup(label) {
  const r = await req('/api/auth/signup', { method: 'POST', body: { email: `rec-${label}-${stamp}@example.test`, password: 'rec-password-1', name: `Owner ${label}`, companyName: `Rec ${label} Co` } });
  return r.data.token;
}
async function gl(token, code) {
  const r = await req('/api/accounting/accounts', { token });
  const a = (r.data.accounts || []).find(x => x.code === code);
  return a ? Number(a.debit) - Number(a.credit) : null;
}
async function invRecon(token) { return (await req('/api/reports/inventory-reconcile', { token })).data; }
async function arAging(token) { return (await req('/api/reports/ar-aging', { token })).data; }
async function arRecon(token) { return (await req('/api/reports/ar-reconcile', { token })).data; }
async function contact(token, name) {
  return (await req('/api/contacts', { method: 'POST', token, body: { name, stage: 'customer' } })).data.contact.id;
}
async function invoice115(token, contactId) {
  const r = await req('/api/invoices', { method: 'POST', token, body: { contactId, lines: [{ description: 'Service', quantity: 1, unitPrice: 100 }] } });
  return r.data.invoice;
}
async function checkAr(name, token, expected) {
  const [aging, recon, glAr] = await Promise.all([arAging(token), arRecon(token), gl(token, '1100')]);
  check(name, aging.total === expected && glAr === expected
    && recon.subledger === expected && recon.glBalance === expected && recon.reconciled === true,
    JSON.stringify({ agingTotal: aging.total, glAr, recon }));
}

try {
  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }

  // ---------- Inventory FIFO exact ----------
  const A = await signup('a');
  const aContact = await contact(A, 'A Customer');
  const prod = await req('/api/inventory/products', { method: 'POST', token: A, body: { name: 'Widget', sku: `W-${stamp}`, costPrice: 10, salePrice: 25, openingQuantity: 10 } });
  const pid = prod.data.product.id;
  const supplier = await req('/api/suppliers', { method: 'POST', token: A, body: { name: 'Supplier A' } });
  const po = await req('/api/purchase-orders', { method: 'POST', token: A, body: { supplierId: supplier.data.supplier.id, lines: [{ productId: pid, quantity: 10, unitCost: 12 }] } });
  await req(`/api/purchase-orders/${po.data.purchaseOrder.id}/order`, { method: 'POST', token: A, body: {} });
  await req(`/api/purchase-orders/${po.data.purchaseOrder.id}/receive`, { method: 'POST', token: A, body: {} });
  let rec = await invRecon(A);
  check('INV: opening 10@10 + receipt 10@12 -> stock 220 = GL 220',
    rec.stockValue === 22000 && rec.glBalance === 22000 && rec.reconciled, JSON.stringify(rec));
  const sale = await req('/api/invoices', { method: 'POST', token: A, body: { contactId: aContact, lines: [{ description: 'Widget', quantity: 15, unitPrice: 25, productId: pid }] } });
  rec = await invRecon(A);
  check('INV: sell 15 FIFO (COGS 160) -> stock 5@12=60 = GL 60',
    sale.status === 201 && rec.stockValue === 6000 && rec.glBalance === 6000 && rec.reconciled, JSON.stringify(rec));
  // Cost-price edit must not revalue layered stock.
  await req(`/api/inventory/products/${pid}`, { method: 'PATCH', token: A, body: { costPrice: 99 } });
  rec = await invRecon(A);
  check('INV: cost-price edit does not revalue stock (still 60 = GL)',
    rec.stockValue === 6000 && rec.glBalance === 6000 && rec.reconciled, JSON.stringify(rec));

  // ---------- Manufacturing fractional unit cost ----------
  const B = await signup('b');
  const comp = await req('/api/inventory/products', { method: 'POST', token: B, body: { name: 'Component', sku: `C-${stamp}`, costPrice: 1, salePrice: 2, openingQuantity: 1 } });
  const finished = await req('/api/inventory/products', { method: 'POST', token: B, body: { name: 'Finished', sku: `F-${stamp}`, costPrice: 0, salePrice: 5, openingQuantity: 0 } });
  const bom = await req('/api/manufacturing/boms', { method: 'POST', token: B, body: { productId: finished.data.product.id, components: [{ productId: comp.data.product.id, quantity: 1 / 3 }] } });
  const wo = await req('/api/manufacturing/orders', { method: 'POST', token: B, body: { bomId: bom.data.bom.id, quantity: 3 } });
  const woDone = await req(`/api/manufacturing/orders/${wo.data.workOrder.id}/complete`, { method: 'POST', token: B, body: {} });
  rec = await invRecon(B);
  check('INV: manufacturing 3 units from 100c component -> stock 100 = GL 100 (no rounding loss)',
    woDone.status === 200 && rec.stockValue === 100 && rec.glBalance === 100 && rec.reconciled,
    JSON.stringify({ woDone: woDone.data, rec }));

  // ---------- Warehouse transfer fractional value ----------
  const C = await signup('c');
  const cProd = await req('/api/inventory/products', { method: 'POST', token: C, body: { name: 'Transferable', sku: `T-${stamp}`, costPrice: 0.33, salePrice: 1, openingQuantity: 2 } });
  const cPid = cProd.data.product.id;
  await req(`/api/inventory/products/${cPid}`, { method: 'PATCH', token: C, body: { costPrice: 0.34 } });
  const warehouses = await req('/api/inventory/warehouses', { token: C });
  const wh1 = (warehouses.data.warehouses || [])[0];
  const wh2 = await req('/api/inventory/warehouses', { method: 'POST', token: C, body: { name: 'Second warehouse' } });
  const adj = await req('/api/inventory/movements', { method: 'POST', token: C, body: { productId: cPid, warehouseId: wh1.id, quantity: 1, note: 'top up' } });
  rec = await invRecon(C);
  check('INV: layers 2@33 + 1@34 -> stock 100 = GL 100',
    adj.status === 201 && rec.stockValue === 100 && rec.glBalance === 100 && rec.reconciled, JSON.stringify({ adj: adj.data, rec }));
  const transfer = await req('/api/inventory/transfers', { method: 'POST', token: C, body: { productId: cPid, fromWarehouseId: wh1.id, toWarehouseId: wh2.data.warehouse.id, quantity: 3 } });
  rec = await invRecon(C);
  check('INV: transfer 3 units worth 100 -> stock 100 = GL 100 (no rounding loss)',
    transfer.status === 201 && rec.stockValue === 100 && rec.glBalance === 100 && rec.reconciled,
    JSON.stringify({ transfer: transfer.data, rec }));

  // ---------- Inventory legacy drift repair idempotent ----------
  const accountsC = await req('/api/accounting/accounts', { token: C });
  const invAcc = accountsC.data.accounts.find(x => x.code === '1200');
  const revAcc = accountsC.data.accounts.find(x => x.code === '4100');
  await req('/api/accounting/journals', { method: 'POST', token: C, body: { date: '2026-12-01', description: 'Legacy drift probe', lines: [
    { accountId: invAcc.id, debit: 123.45, credit: 0 }, { accountId: revAcc.id, debit: 0, credit: 123.45 }] } });
  rec = await invRecon(C);
  const repair1 = await req('/api/accounting/reconcile-inventory', { method: 'POST', token: C, body: {} });
  const repair2 = await req('/api/accounting/reconcile-inventory', { method: 'POST', token: C, body: {} });
  check('INV repair: drift -123.45 shown, repair aligns once, second repair no-op',
    rec.difference === -12345 && repair1.data.created === 1 && repair1.data.after.reconciled === true
    && repair2.data.created === 0 && repair2.data.after.reconciled === true,
    JSON.stringify({ rec: rec.difference, repair1: repair1.data, repair2: repair2.data }));

  // ---------- AR: sale / payment / applied credit ----------
  const D = await signup('d');
  const dContact = await contact(D, 'D Customer');
  const dInv = await invoice115(D, dContact);
  await checkAr('AR: invoice 115 -> subledger 115 = GL 115', D, 11500);
  await req(`/api/invoices/${dInv.id}/payments`, { method: 'POST', token: D, body: { amount: 57.50, method: 'bank' } });
  await checkAr('AR: pay 57.50 -> subledger 57.50 = GL 57.50', D, 5750);
  await req(`/api/invoices/${dInv.id}/credit-notes`, { method: 'POST', token: D, body: { amount: 57.50, reason: 'Goodwill', apply: true } });
  await checkAr('AR: applied credit 57.50 -> subledger 0 = GL 0', D, 0);

  // ---------- AR: credit on fully paid invoice (excess -> payable) ----------
  const E = await signup('e');
  const eContact = await contact(E, 'E Customer');
  const eInv = await invoice115(E, eContact);
  await req(`/api/invoices/${eInv.id}/payments`, { method: 'POST', token: E, body: { amount: 115, method: 'bank' } });
  await req(`/api/invoices/${eInv.id}/credit-notes`, { method: 'POST', token: E, body: { amount: 57.50, reason: 'Return after payment', apply: true } });
  await checkAr('AR: credit 57.50 on paid invoice -> subledger 0 = GL 0 (excess is refund payable)', E, 0);
  const ePayable = await gl(E, '2000');
  check('AR: excess credit sits in refund payable 2000 (-57.50)', ePayable === -5750, String(ePayable));

  // ---------- AR: issued-not-applied credit ----------
  const F = await signup('f');
  const fContact = await contact(F, 'F Customer');
  const fInv = await invoice115(F, fContact);
  await req(`/api/invoices/${fInv.id}/credit-notes`, { method: 'POST', token: F, body: { amount: 57.50, reason: 'Issued only', apply: false } });
  await checkAr('AR: issued-not-applied credit 57.50 -> subledger 115 = GL 115', F, 11500);

  // ---------- AR: POS refund reopens pending; GL must follow ----------
  const G = await signup('g');
  const gContact = await contact(G, 'G Customer');
  const gSale = await req('/api/pos/sales', { method: 'POST', token: G, body: { contactId: gContact, method: 'cash', lines: [{ description: 'Service', quantity: 1, unitPrice: 100 }] } });
  await checkAr('AR: POS paid 115 -> subledger 0 = GL 0', G, 0);
  await req('/api/pos/refunds', { method: 'POST', token: G, body: { invoiceId: gSale.data.sale.id, amount: 57.50, method: 'cash', reason: 'Money back' } });
  await checkAr('AR: refund 57.50 reopens pending -> subledger 57.50 = GL 57.50', G, 5750);

  // ---------- AR: void after payment + credit ----------
  const H = await signup('h');
  const hContact = await contact(H, 'H Customer');
  const hInv = await invoice115(H, hContact);
  await req(`/api/invoices/${hInv.id}/payments`, { method: 'POST', token: H, body: { amount: 115, method: 'bank' } });
  await req(`/api/invoices/${hInv.id}/credit-notes`, { method: 'POST', token: H, body: { amount: 57.50, reason: 'Return', apply: true } });
  const hVoid = await req(`/api/invoices/${hInv.id}/void`, { method: 'POST', token: H, body: { reason: 'Cancelled' } });
  await checkAr('AR: void after pay+credit -> subledger 0 = GL 0', H, 0);
  check('AR: void after pay+credit succeeds (balanced reversal)', hVoid.status === 200, JSON.stringify(hVoid.data));

  const I = await signup('i');
  const iContact = await contact(I, 'I Customer');
  const iInv = await invoice115(I, iContact);
  await req(`/api/invoices/${iInv.id}/payments`, { method: 'POST', token: I, body: { amount: 57.50, method: 'bank' } });
  const iVoid = await req(`/api/invoices/${iInv.id}/void`, { method: 'POST', token: I, body: { reason: 'Cancelled' } });
  await checkAr('AR: void after part-payment -> subledger 0 = GL 0', I, 0);
  check('AR: void after part-payment succeeds', iVoid.status === 200, JSON.stringify(iVoid.data));

  // ---------- AR legacy drift repair idempotent ----------
  const accountsI = await req('/api/accounting/accounts', { token: I });
  const arAcc = accountsI.data.accounts.find(x => x.code === '1100');
  const incAcc = accountsI.data.accounts.find(x => x.code === '4100');
  await req('/api/accounting/journals', { method: 'POST', token: I, body: { date: '2026-12-01', description: 'Legacy AR drift probe', lines: [
    { accountId: arAcc.id, debit: 57.50, credit: 0 }, { accountId: incAcc.id, debit: 0, credit: 57.50 }] } });
  const iRecon = await arRecon(I);
  const arRepair1 = await req('/api/accounting/reconcile-ar', { method: 'POST', token: I, body: {} });
  const arRepair2 = await req('/api/accounting/reconcile-ar', { method: 'POST', token: I, body: {} });
  check('AR repair: drift -57.50 shown, repair aligns once, second repair no-op',
    iRecon.difference === -5750 && arRepair1.data.created === 1 && arRepair1.data.after.reconciled === true
    && arRepair2.data.created === 0 && arRepair2.data.after.reconciled === true,
    JSON.stringify({ iRecon, arRepair1: arRepair1.data, arRepair2: arRepair2.data }));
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
