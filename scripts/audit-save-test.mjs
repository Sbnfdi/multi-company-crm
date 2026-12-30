// Phase 4 A-to-Z save test (audit 2026-12-31).
//
// One clean, hand-computed scenario against a throwaway temp SQLite DB:
// multi-line quote -> convert to invoice -> stock deduct -> journal
// AR/Sales/VAT/COGS -> partial + full payment -> VAT report -> PO receipt
// (GRNI) -> supplier bill input VAT + direct bill -> POS sale -> void
// (no collection) -> AP aging (paid bill excluded) -> FIFO vs GL
// reconcile -> AR aging -> credit limit -> company isolation -> final
// trial balance. Every number below is asserted exactly, in cents.
//
// No production data, no network beyond localhost, throwaway accounts and
// JWT secret. The temp DB directory is deleted at the end.
// Usage: npm run test:audit-save   (or: node scripts/audit-save-test.mjs)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 4300 + Math.floor(Math.random() * 800);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-audit-save-'));
const stamp = Date.now().toString(36);

// --- PASS/FAIL table -------------------------------------------------------
const rows = [];
const fmt = v => (typeof v === 'string' ? v : JSON.stringify(v));
function expect(step, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  rows.push({ step, expected: fmt(expected), actual: fmt(actual), ok });
  if (!ok) console.log(`FAIL  ${step}\n      expected ${fmt(expected)}\n      actual   ${fmt(actual)}`);
  return ok;
}
function printTable() {
  const w = Math.max(...rows.map(r => r.step.length), 4);
  console.log(`\n${'STEP'.padEnd(w)}  RESULT  EXPECTED -> ACTUAL (cents unless noted)`);
  console.log('-'.repeat(w + 60));
  for (const r of rows) {
    console.log(`${r.step.padEnd(w)}  ${r.ok ? 'PASS  ' : 'FAIL  '}  ${r.expected}${r.ok ? '' : ` -> ${r.actual}`}`);
  }
  const failed = rows.filter(r => !r.ok);
  console.log(`\n${rows.length - failed.length}/${rows.length} checks passed${failed.length ? `; FAILED: ${failed.map(f => f.step).join(' | ')}` : ''}`);
  return failed.length;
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
const day = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

const server = spawn('node', ['server/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env,
    PORT: String(port),
    JWT_SECRET: 'audit-save-throwaway-jwt-secret-0123456789',
    TURSO_DATABASE_URL: `file:${join(dir, 'crm.db')}`,
    TURSO_AUTH_TOKEN: '',
    VERCEL: '',
    APP_ORIGIN: 'http://localhost:5173',
    NODE_ENV: 'test',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'audit-save-throwaway-encryption-key-0123456789',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

try {
  for (let i = 0; i < 60; i++) {
    try { const h = await req('/api/health'); if (h.data.ok) break; } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 500));
    if (i === 59) throw new Error('API did not start: ' + serverLog.slice(-500));
  }

  // --- Setup: company A (VAT 15% exclusive, SAR) + seller identity -------
  const signupA = await req('/api/auth/signup', { method: 'POST', body: { email: `audit-a-${stamp}@example.test`, password: 'audit-password-1', name: 'Audit Owner A', companyName: 'Audit Save Co A' } });
  const A = signupA.data.token;
  expect('setup: signup company A', signupA.status, 201);
  const settings0 = await req('/api/company-settings', { token: A });
  expect('setup: defaults SAR + VAT 15% on', [settings0.data.settings.currencyCode, settings0.data.settings.zatcaEnabled, settings0.data.settings.zatcaRateBps], ['SAR', true, 1500]);
  const settings = await req('/api/company-settings', { method: 'PUT', token: A, body: { currencyCode: 'SAR', currencySymbol: 'SAR', vatNumber: '300000000000003', sellerLegalName: 'Audit Save LLC', crNumber: '1010123456', iban: 'SA03 8000 0000 6080 1016 7519', address: 'King Fahd Road, Riyadh' } });
  expect('setup: seller VAT/CR/IBAN/address saved', [settings.status, settings.data.settings.iban], [200, 'SA0380000000608010167519']);

  const accounts = async token => {
    const r = await req('/api/accounting/accounts', { token });
    const net = {};
    for (const a of r.data.accounts) net[a.code] = Number(a.debit) - Number(a.credit);
    return net;
  };
  const onHand = async (token, id) => {
    const r = await req('/api/inventory/products', { token });
    return Number(r.data.products.find(p => p.id === id)?.on_hand);
  };
  const recon = async token => (await req('/api/reports/inventory-reconcile', { token })).data;
  const vat = async token => (await req('/api/reports/vat-summary', { token })).data.vatSummary;

  // Customer with a 300.00 credit limit, 30-day terms.
  const cust = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'Audit Buyer', stage: 'customer', creditLimit: 300, paymentTermsDays: 30 } });
  const custId = cust.data.contact.id;
  expect('setup: customer credit limit 300.00 / terms 30d', [cust.data.contact.creditLimit, cust.data.contact.paymentTermsDays], [30000, 30]);

  // Opening stock: Widget 20 @ cost 40 (800), Gadget 20 @ cost 10 (200).
  const widget = await req('/api/inventory/products', { method: 'POST', token: A, body: { name: 'Audit Widget', sku: `AW-${stamp}`, costPrice: 40, salePrice: 100, openingQuantity: 20 } });
  const gadget = await req('/api/inventory/products', { method: 'POST', token: A, body: { name: 'Audit Gadget', sku: `AG-${stamp}`, costPrice: 10, salePrice: 50, openingQuantity: 20 } });
  const wid = widget.data.product.id, gid = gadget.data.product.id;
  let r = await recon(A);
  expect('opening stock: FIFO value == GL 1200 == 1000.00, GRNI 0', [r.stockValue, r.glBalance, r.grniPayable, r.reconciled], [100000, 100000, 0, true]);

  // --- 1. Multi-line quote -------------------------------------------------
  // 2x100 -10 line discount + 1x50, doc discount 20, delivery 10
  // => subtotal 250, discount 30, delivery 10, net 230, VAT 34.50, total 264.50
  const quote = await req('/api/quotes', { method: 'POST', token: A, body: { contactId: custId, discount: 20, deliveryCharges: 10, terms: 'Net 30', lines: [
    { description: 'Audit Widget', quantity: 2, unitPrice: 100, discount: 10, productId: wid },
    { description: 'Audit Gadget', quantity: 1, unitPrice: 50, productId: gid }] } });
  const q = quote.data.quote;
  expect('quote multi-line totals', [quote.status, q.subtotal, q.lineDiscountTotal, q.documentDiscount, q.discount, q.deliveryCharges, q.tax, q.total],
    [201, 25000, 1000, 2000, 3000, 1000, 3450, 26450]);
  expect('quote per-line VAT', q.lines.map(l => l.taxAmount), [2613, 687]);
  expect('quote does not deduct stock', [await onHand(A, wid), await onHand(A, gid)], [20, 20]);

  // --- 2. Convert to invoice: stock deduct + journal ----------------------
  await req(`/api/quotes/${q.id}/status`, { method: 'PATCH', token: A, body: { status: 'accepted' } });
  const conv = await req(`/api/quotes/${q.id}/convert`, { method: 'POST', token: A, body: {} });
  const inv = conv.data.invoice;
  expect('convert: invoice carries lines/discount/delivery/terms/total', [conv.status, inv.subtotal, inv.discount, inv.deliveryCharges, inv.tax, inv.total, inv.terms],
    [201, 25000, 3000, 1000, 3450, 26450, 'Net 30']);
  expect('convert: stock deducted per line (20-2 / 20-1)', [await onHand(A, wid), await onHand(A, gid)], [18, 19]);
  // Journal: Dr 1100 AR 264.50 / Cr 4000 Sales 230 / Cr 2100 VAT 34.50;
  // COGS Dr 5000 90 (2x40 + 1x10) / Cr 1200. Opening: Dr 1200 1000 / Cr 3000.
  let net = await accounts(A);
  expect('journal after convert: AR/Sales/VAT/COGS/Inventory/Equity net',
    [net['1100'], net['4000'], net['2100'], net['5000'], net['1200'], net['3000']],
    [26450, -23000, -3450, 9000, 91000, -100000]);
  r = await recon(A);
  expect('stock value after sale == GL (18x40 + 19x10 = 910)', [r.stockValue, r.glBalance, r.reconciled], [91000, 91000, true]);

  // --- 3. Partial + full payment -------------------------------------------
  const part = await req(`/api/invoices/${inv.id}/payments`, { method: 'POST', token: A, body: { amount: 64.50, method: 'bank' } });
  expect('partial payment 64.50 -> paid 64.50 pending 200 status partial', [part.status, part.data.paid, part.data.pending, part.data.status], [201, 6450, 20000, 'partial']);
  net = await accounts(A);
  expect('journal after partial: Cash 64.50, AR 200', [net['1000'], net['1100']], [6450, 20000]);
  const full = await req(`/api/invoices/${inv.id}/payments`, { method: 'POST', token: A, body: { amount: 200, method: 'cash' } });
  expect('full payment 200 -> paid 264.50 pending 0 status paid', [full.status, full.data.paid, full.data.pending, full.data.status], [201, 26450, 0, 'paid']);
  net = await accounts(A);
  expect('journal after full: Cash 264.50, AR 0', [net['1000'], net['1100']], [26450, 0]);

  // --- 4. VAT report before purchases --------------------------------------
  let v = await vat(A);
  expect('VAT report: output 34.50, input 0, net payable 34.50',
    [v.invoiceCount, v.netSales, v.outputVat, v.grossTotal, v.creditVat, v.inputVat, v.netPurchases, v.billCount, v.netVatPayable],
    [1, 23000, 3450, 26450, 0, 0, 0, 0, 3450]);

  // --- 5. PO receipt (GRNI) + supplier bill input VAT + direct bill -------
  const supplier = await req('/api/suppliers', { method: 'POST', token: A, body: { name: 'Audit Supplier' } });
  const sid = supplier.data.supplier.id;
  const po = await req('/api/purchase-orders', { method: 'POST', token: A, body: { supplierId: sid, lines: [{ productId: wid, quantity: 10, unitCost: 44 }] } });
  const poId = po.data.purchaseOrder.id;
  expect('PO total 10 x 44 = 440', [po.status, po.data.purchaseOrder.total], [201, 44000]);
  await req(`/api/purchase-orders/${poId}/order`, { method: 'POST', token: A, body: {} });
  const recv = await req(`/api/purchase-orders/${poId}/receive`, { method: 'POST', token: A, body: {} });
  expect('PO received complete', [recv.status, recv.data.complete], [200, true]);
  expect('stock after receipt: Widget 28', await onHand(A, wid), 28);
  r = await recon(A);
  // Layers: Widget 18@40 + 10@44 = 1160; Gadget 19@10 = 190; total 1350.
  expect('receipt: Dr Inventory / Cr GRNI 440 (stock 1350 == GL, GRNI 440)',
    [r.stockValue, r.glBalance, r.grniPayable, r.reconciled], [135000, 135000, 44000, true]);

  const bill = await req('/api/supplier-bills', { method: 'POST', token: A, body: { supplierId: sid, purchaseOrderId: poId, dueDate: day(-10), inputVat: 66, lines: [
    { productId: wid, description: 'Audit Widget', quantity: 10, unitCost: 44 }] } });
  expect('PO bill: net 440 + input VAT 66 = 506 payable, GRNI cleared 440',
    [bill.status, bill.data.bill.subtotal, bill.data.bill.inputVat, bill.data.bill.total, bill.data.bill.grniCleared],
    [201, 44000, 6600, 50600, 44000]);
  const direct = await req('/api/supplier-bills', { method: 'POST', token: A, body: { supplierId: sid, dueDate: day(-10), inputVatRateBps: 1500, lines: [
    { description: 'Rent service', quantity: 1, unitCost: 200 }] } });
  expect('direct bill (no PO/receipt): net 200 + input VAT 30 = 230, expense treatment',
    [direct.status, direct.data.bill.subtotal, direct.data.bill.inputVat, direct.data.bill.total, direct.data.bill.inventoryTreatment],
    [201, 20000, 3000, 23000, 'expense']);
  net = await accounts(A);
  // Dr 2010 440 / Dr 1150 66 / Cr 2000 506 and Dr 6000 200 / Dr 1150 30 / Cr 2000 230.
  expect('journal after bills: GRNI 0, Input VAT 96 Dr, AP 736 Cr, Expense 200, Inventory unchanged 1350',
    [net['2010'], net['1150'], net['2000'], net['6000'], net['1200']], [0, 9600, -73600, 20000, 135000]);
  v = await vat(A);
  expect('VAT report: output 34.50 - input 96 = net -61.50, net purchases 640, 2 bills',
    [v.outputVat, v.inputVat, v.netPurchases, v.billCount, v.netVatPayable, v.vatPayable],
    [3450, 9600, 64000, 2, -6150, -6150]);

  // --- 6. POS sale (paid, multi-line) --------------------------------------
  // 3x100 + 2x50 = 400 net, VAT 60, total 460. FIFO COGS uses oldest
  // Widget layer @40 (not the new @44): 3x40 + 2x10 = 140.
  const pos = await req('/api/pos/sales', { method: 'POST', token: A, body: { contactId: custId, paymentMode: 'paid', method: 'cash', lines: [
    { description: 'Audit Widget', quantity: 3, unitPrice: 100, productId: wid },
    { description: 'Audit Gadget', quantity: 2, unitPrice: 50, productId: gid }] } });
  expect('POS sale total 460 paid, pending 0', [pos.status, pos.data.sale.subtotal, pos.data.sale.tax, pos.data.sale.total, pos.data.sale.status, pos.data.sale.pending],
    [201, 40000, 6000, 46000, 'paid', 0]);
  expect('POS stock deducted (28-3 / 19-2)', [await onHand(A, wid), await onHand(A, gid)], [25, 17]);
  net = await accounts(A);
  expect('journal after POS: Cash 724.50, AR 0, Sales 630 Cr, VAT 94.50 Cr, COGS 230 (90+140 FIFO)',
    [net['1000'], net['1100'], net['4000'], net['2100'], net['5000']], [72450, 0, -63000, -9450, 23000]);

  // --- 7. Void invoice: no collection anywhere ------------------------------
  const voidInv = await req('/api/invoices', { method: 'POST', token: A, body: { contactId: custId, lines: [{ description: 'Void service', quantity: 1, unitPrice: 100 }] } });
  const voidId = voidInv.data.invoice.id;
  expect('void candidate invoice total 115', voidInv.data.invoice.total, 11500);
  const voided = await req(`/api/invoices/${voidId}/void`, { method: 'POST', token: A, body: { reason: 'audit save test' } });
  const voidDetail = await req(`/api/invoices/${voidId}`, { token: A });
  expect('void: status void, pending 0', [voided.status, voidDetail.data.invoice.status, voidDetail.data.invoice.pending], [200, 'void', 0]);
  const payVoid = await req(`/api/invoices/${voidId}/payments`, { method: 'POST', token: A, body: { amount: 10, method: 'cash' } });
  const creditVoid = await req(`/api/invoices/${voidId}/credit-notes`, { method: 'POST', token: A, body: { amount: 10 } });
  const refundVoid = await req('/api/pos/refunds', { method: 'POST', token: A, body: { invoiceId: voidId, amount: 10, method: 'cash' } });
  const remindVoid = await req(`/api/invoices/${voidId}/remind`, { method: 'POST', token: A, body: { channel: 'email' } });
  expect('void: payment/credit/refund/reminder all blocked 409',
    [payVoid.status, creditVoid.status, refundVoid.status, remindVoid.status], [409, 409, 409, 409]);
  const posUnpaid = await req('/api/pos/unpaid-invoices', { token: A });
  const overview = await req('/api/crm/overview', { token: A });
  expect('void: absent from POS unpaid + dashboard pending/badge',
    [posUnpaid.data.invoices.some(i => i.id === voidId), overview.data.unpaidInvoices, overview.data.invoiceTotals.pending],
    [false, 0, 0]);
  net = await accounts(A);
  expect('void journal reversed: AR 0, Sales/VAT back to 630 / 94.50', [net['1100'], net['4000'], net['2100']], [0, -63000, -9450]);

  // --- 8. AP aging: paid bill excluded --------------------------------------
  const payBill = await req(`/api/supplier-bills/${bill.data.bill.id}/payments`, { method: 'POST', token: A, body: { amount: 506, method: 'bank' } });
  expect('pay PO bill in full 506 -> status paid', [payBill.status, payBill.data.paid, payBill.data.status], [201, 50600, 'paid']);
  const payDirect = await req(`/api/supplier-bills/${direct.data.bill.id}/payments`, { method: 'POST', token: A, body: { amount: 130, method: 'bank' } });
  expect('pay direct bill partial 130 -> balance 100', [payDirect.status, payDirect.data.paid, payDirect.data.status], [201, 13000, 'partial']);
  const ap = await req('/api/reports/ap-aging', { token: A });
  expect('AP aging: only direct balance 100 in 1-30, paid bill excluded',
    [ap.data.total, ap.data.buckets, ap.data.bills.map(b => b.id)], [10000, { current: 0, '1-30': 10000, '31-60': 0, '61+': 0 }, [direct.data.bill.id]]);
  const vendor = await req(`/api/suppliers/${sid}/reconciliation`, { token: A });
  expect('vendor reconciliation: billed 736, paid 636, balance 100',
    [vendor.data.totals.billed, vendor.data.totals.paid, vendor.data.totals.balance], [73600, 63600, 10000]);
  const billList = await req('/api/supplier-bills', { token: A });
  expect('bill list balances: PO bill 0, direct 100',
    [Number(billList.data.bills.find(b => b.id === bill.data.bill.id).balance),
     Number(billList.data.bills.find(b => b.id === direct.data.bill.id).balance)], [0, 10000]);

  // --- 9. FIFO vs GL reconcile ----------------------------------------------
  r = await recon(A);
  const wRow = r.products.find(p => p.productId === wid);
  const gRow = r.products.find(p => p.productId === gid);
  // Widget layers left: 15@40 + 10@44 = 1040 (POS took oldest @40 first).
  expect('FIFO layers: Widget 25 units value 1040, Gadget 17 value 170',
    [[wRow.onHand, wRow.layerQty, wRow.layerValue, wRow.value], [gRow.onHand, gRow.layerQty, gRow.layerValue, gRow.value]],
    [[25, 25, 104000, 104000], [17, 17, 17000, 17000]]);
  expect('FIFO stock 1210 == GL 1200, difference 0, GRNI 0, no layer drift',
    [r.stockValue, r.glBalance, r.difference, r.grniPayable, r.reconciled, r.layerDrift.length],
    [121000, 121000, 0, 0, true, 0]);

  // --- 10. AR aging ----------------------------------------------------------
  const agingCust = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'Audit Aging Customer', stage: 'customer' } });
  const acid = agingCust.data.contact.id;
  const agingInv = async (amount, due) => (await req('/api/invoices', { method: 'POST', token: A, body: { contactId: acid, dueDate: due, lines: [{ description: 'Aging service', quantity: 1, unitPrice: amount }] } })).data.invoice;
  await agingInv(100, day(10));                    // current 115
  const a30 = await agingInv(200, day(-10));       // 1-30: 230, pay 30 -> 200
  await req(`/api/invoices/${a30.id}/payments`, { method: 'POST', token: A, body: { amount: 30, method: 'cash' } });
  await agingInv(300, day(-45));                   // 31-60: 345
  await agingInv(400, day(-75));                   // 61-90: 460
  await agingInv(500, day(-120));                  // 90+: 575
  const ar = await req('/api/reports/ar-aging', { token: A });
  const arCust = ar.data.customers.find(c => c.contactId === acid);
  expect('AR aging buckets exact, void + paid excluded',
    [ar.data.buckets, ar.data.total, ar.data.invoices.some(i => i.id === voidId)],
    [{ current: 11500, '1-30': 20000, '31-60': 34500, '61-90': 46000, '90+': 57500 }, 169500, false]);
  expect('AR aging per customer: total 1695, 5 invoices', [arCust.total, arCust.invoiceCount], [169500, 5]);

  // Final VAT after aging invoices: output 94.50 + 225 = 319.50.
  v = await vat(A);
  expect('VAT final: output 319.50 - input 96 = net payable 223.50',
    [v.invoiceCount, v.netSales, v.outputVat, v.grossTotal, v.creditVat, v.inputVat, v.netPurchases, v.billCount, v.netVatPayable],
    [7, 213000, 31950, 244950, 0, 9600, 64000, 2, 22350]);

  // --- 11. Credit limit -------------------------------------------------------
  // Audit Buyer pending is 0, limit 300. New 300 net = 345 gross, over by 45.
  const over = await req('/api/invoices', { method: 'POST', token: A, body: { contactId: custId, lines: [{ description: 'Over limit service', quantity: 1, unitPrice: 300 }] } });
  expect('credit limit: 345 over 300 limit blocked 409, overBy 45',
    [over.status, over.data.code, over.data.credit.creditLimit, over.data.credit.pendingBefore, over.data.credit.projected, over.data.credit.overBy],
    [409, 'CREDIT_LIMIT_EXCEEDED', 30000, 0, 34500, 4500]);
  const overOk = await req('/api/invoices', { method: 'POST', token: A, body: { contactId: custId, creditLimitOverride: true, lines: [{ description: 'Over limit service', quantity: 1, unitPrice: 300 }] } });
  expect('credit limit: override saves, flagged overridden',
    [overOk.status, overOk.data.invoice.total, overOk.data.invoice.credit.overridden], [201, 34500, true]);
  await req(`/api/invoices/${overOk.data.invoice.id}/void`, { method: 'POST', token: A, body: { reason: 'audit save cleanup' } });
  const arAfter = await req('/api/reports/ar-aging', { token: A });
  v = await vat(A);
  expect('credit override voided: AR back to 1695, VAT output back to 319.50',
    [arAfter.data.total, v.outputVat, v.invoiceCount], [169500, 31950, 7]);

  // --- 12. Final trial balance -------------------------------------------------
  net = await accounts(A);
  expect('final GL net by account (Dr + / Cr -)',
    [net['1000'], net['1100'], net['1150'], net['1200'], net['2000'], net['2010'], net['2100'], net['3000'], net['4000'], net['5000'], net['6000']],
    [11850, 169500, 9600, 121000, -10000, 0, -31950, -100000, -213000, 23000, 20000]);
  const fin = await req('/api/reports/financial', { token: A });
  expect('financial report: balanced, inventory 1210 == GL, reconciled',
    [fin.data.balanced, fin.data.totals.debits === fin.data.totals.credits, fin.data.inventoryValue, fin.data.inventoryGlBalance, fin.data.inventoryReconciled],
    [true, true, 121000, 121000, true]);
  const journals = await req('/api/accounting/journals', { token: A });
  const bySource = {};
  for (const j of journals.data.journals) bySource[j.source_type] = (bySource[j.source_type] || 0) + 1;
  expect('journal sources present (invoice/cogs/payment/pos/po/bill)',
    ['invoice', 'invoice_cogs', 'invoice_payment', 'pos_payment', 'po_receipt'].map(s => (bySource[s] || 0) > 0),
    [true, true, true, true, true]);

  // --- 13. Company isolation ----------------------------------------------------
  const signupB = await req('/api/auth/signup', { method: 'POST', body: { email: `audit-b-${stamp}@example.test`, password: 'audit-password-1', name: 'Audit Owner B', companyName: 'Audit Save Co B' } });
  const B = signupB.data.token;
  expect('isolation: signup company B', signupB.status, 201);
  const bContacts = await req('/api/contacts', { token: B });
  const bInvoices = await req('/api/invoices', { token: B });
  const bProducts = await req('/api/inventory/products', { token: B });
  const bBills = await req('/api/supplier-bills', { token: B });
  expect('isolation: B lists empty (contacts/invoices/products/bills)',
    [bContacts.data.contacts.length, bInvoices.data.invoices.length, bProducts.data.products.length, bBills.data.bills.length], [0, 0, 0, 0]);
  const bReadInv = await req(`/api/invoices/${inv.id}`, { token: B });
  const bReadContact = await req(`/api/contacts/${custId}`, { token: B });
  const bPay = await req(`/api/invoices/${inv.id}/payments`, { method: 'POST', token: B, body: { amount: 1, method: 'cash' } });
  const bVoid = await req(`/api/invoices/${a30.id}/void`, { method: 'POST', token: B, body: { reason: 'isolation probe' } });
  const bConvert = await req(`/api/quotes/${q.id}/convert`, { method: 'POST', token: B, body: {} });
  expect('isolation: B cannot read/pay/void/convert A records (404)',
    [bReadInv.status, bReadContact.status, bPay.status, bVoid.status, bConvert.status], [404, 404, 404, 404, 404]);
  const bVat = await vat(B);
  const bAr = await req('/api/reports/ar-aging', { token: B });
  const bAp = await req('/api/reports/ap-aging', { token: B });
  const bRecon = await recon(B);
  expect('isolation: B reports all zero (VAT/AR/AP/inventory)',
    [bVat.outputVat, bVat.inputVat, bAr.data.total, bAp.data.total, bRecon.stockValue, bRecon.glBalance], [0, 0, 0, 0, 0, 0]);
  // Same SKU is allowed in B and does not touch A.
  const bWidget = await req('/api/inventory/products', { method: 'POST', token: B, body: { name: 'Audit Widget', sku: `AW-${stamp}`, costPrice: 5, salePrice: 9, openingQuantity: 1 } });
  const bRecon2 = await recon(B);
  expect('isolation: same SKU in B ok, B stock 5.00', [bWidget.status, bRecon2.stockValue, bRecon2.glBalance], [201, 500, 500]);
  r = await recon(A);
  v = await vat(A);
  const arFinal = await req('/api/reports/ar-aging', { token: A });
  const apFinal = await req('/api/reports/ap-aging', { token: A });
  expect('isolation: A numbers unchanged after B activity',
    [r.stockValue, r.glBalance, v.outputVat, v.inputVat, v.netVatPayable, arFinal.data.total, apFinal.data.total],
    [121000, 121000, 31950, 9600, 22350, 169500, 10000]);
} catch (e) {
  rows.push({ step: 'audit-save run completed without exception', expected: 'no exception', actual: `${e.message}\n${serverLog.slice(-2000)}`, ok: false });
  console.log(`FAIL  exception: ${e.message}\n${serverLog.slice(-2000)}`);
} finally {
  server.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}
process.exit(printTable() ? 1 : 0);
