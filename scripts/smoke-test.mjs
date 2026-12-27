// API smoke test: spawns the API against an isolated temp SQLite DB with a
// throwaway JWT secret and throwaway accounts. No real credentials, no network
// beyond localhost. Usage: node scripts/smoke-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 4100 + Math.floor(Math.random() * 800);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-smoke-'));
const stamp = Date.now().toString(36);
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail: cond ? '' : String(detail).slice(0, 300) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -- ${String(detail).slice(0, 300)}`}`);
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
    ...process.env,
    PORT: String(port),
    JWT_SECRET: 'smoke-test-throwaway-secret-0123456789abcdef',
    TURSO_DATABASE_URL: `file:${join(dir, 'smoke.db')}`,
    TURSO_AUTH_TOKEN: '',
    APP_ORIGIN: 'http://localhost:5173',
    NODE_ENV: 'test',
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
  check('health endpoint', true);

  // --- Stage 1: auth, two companies, tenant isolation ---
  const a = await req('/api/auth/signup', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'smoke-password-1', name: 'Owner A', companyName: 'Alpha Trading' } });
  check('signup company A (owner)', a.status === 201 && a.data.token, JSON.stringify(a));
  const b = await req('/api/auth/signup', { method: 'POST', body: { email: `owner-b-${stamp}@example.test`, password: 'smoke-password-1', name: 'Owner B', companyName: 'Beta Trading' } });
  check('signup company B (owner)', b.status === 201 && b.data.token, JSON.stringify(b));
  const A = a.data.token, B = b.data.token, companyA = a.data.user.companyId;
  const login = await req('/api/auth/login', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'smoke-password-1' } });
  check('login company A', login.status === 200 && login.data.user.companyId === companyA, JSON.stringify(login));
  const badLogin = await req('/api/auth/login', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'wrong-password' } });
  check('wrong password rejected', badLogin.status === 401, badLogin.status);

  const contact = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'Customer One', email: 'c1@example.test', stage: 'lead' } });
  check('create contact (A)', contact.status === 201, JSON.stringify(contact));
  const contactId = contact.data.contact.id;
  const bContacts = await req('/api/contacts', { token: B });
  check('tenant isolation: B sees no A contacts', bContacts.data.contacts.length === 0, JSON.stringify(bContacts.data));
  const bPatch = await req(`/api/contacts/${contactId}`, { method: 'PATCH', token: B, body: { name: 'Hijacked Name' } });
  check('tenant isolation: B cannot modify A contact', bPatch.status === 404, bPatch.status);
  const stagePatch = await req(`/api/contacts/${contactId}`, { method: 'PATCH', token: A, body: { stage: 'qualified' } });
  check('contact lead stage update', stagePatch.status === 200, JSON.stringify(stagePatch));

  const opp = await req('/api/opportunities', { method: 'POST', token: A, body: { title: 'Big order', contactId, amount: 5000, stage: 'lead' } });
  check('create opportunity', opp.status === 201, JSON.stringify(opp));
  const oppPatch = await req(`/api/opportunities/${opp.data.opportunity.id}`, { method: 'PATCH', token: A, body: { stage: 'negotiation' } });
  check('opportunity stage update', oppPatch.status === 200, JSON.stringify(oppPatch));
  const follow = await req('/api/follow-ups', { method: 'POST', token: A, body: { contactId, title: 'Call customer', dueOn: '2027-01-05' } });
  check('schedule follow-up', follow.status === 201, JSON.stringify(follow));
  const thread = await req('/api/inbox/threads', { method: 'POST', token: A, body: { contactId, subject: 'Hello', body: 'First team note' } });
  check('inbox thread (internal foundation)', thread.status === 201, JSON.stringify(thread));

  // --- Branches + branch-scoped access ---
  const branch1 = await req('/api/branches', { method: 'POST', token: A, body: { name: 'North Branch' } });
  const branch2 = await req('/api/branches', { method: 'POST', token: A, body: { name: 'South Branch' } });
  check('create two branches', branch1.status === 201 && branch2.status === 201, JSON.stringify([branch1, branch2]));
  const b1 = branch1.data.branch.id, b2 = branch2.data.branch.id;
  const cNorth = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'North Customer', branchId: b1 } });
  const cSouth = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'South Customer', branchId: b2 } });
  check('branch contacts created', cNorth.status === 201 && cSouth.status === 201, JSON.stringify([cNorth, cSouth]));

  // Invitation flow -> sales member of A
  const invite = await req('/api/workspaces/invitations', { method: 'POST', token: A, body: { email: `sales-${stamp}@example.test`, role: 'sales' } });
  check('create invitation link', invite.status === 201 && invite.data.invitation.inviteUrl.includes('invite='), JSON.stringify(invite));
  const inviteToken = new URL(invite.data.invitation.inviteUrl).searchParams.get('invite');
  const sales = await req('/api/auth/signup', { method: 'POST', body: { email: `sales-${stamp}@example.test`, password: 'smoke-password-1', name: 'Sales Person', invitationToken: inviteToken } });
  check('invited signup joins company A as sales', sales.status === 201 && sales.data.user.companyId === companyA && sales.data.user.role === 'sales', JSON.stringify(sales));
  const salesId = sales.data.user.id;
  const assign = await req(`/api/branches/${b1}/members`, { method: 'PUT', token: A, body: { userId: salesId, allowed: true } });
  check('assign sales to North branch', assign.status === 200, JSON.stringify(assign));
  const salesBranch = await req('/api/branches/switch', { method: 'POST', token: sales.data.token, body: { branchId: b1 } });
  check('sales switches to assigned branch', salesBranch.status === 200 && salesBranch.data.token, JSON.stringify(salesBranch));
  const salesContacts = await req('/api/contacts', { token: salesBranch.data.token });
  const names = salesContacts.data.contacts.map(c => c.name);
  check('branch scope: sales sees North, not South/company-wide', names.includes('North Customer') && !names.includes('South Customer') && !names.includes('Customer One'), names.join(','));
  const salesSouth = await req('/api/branches/switch', { method: 'POST', token: sales.data.token, body: { branchId: b2 } });
  check('branch scope: sales cannot switch to South', salesSouth.status === 403, salesSouth.status);

  // --- Quotes -> invoice -> partial payment ---
  const quote = await req('/api/quotes', { method: 'POST', token: A, body: { contactId, lines: [{ description: 'Consulting', quantity: 2, unitPrice: 100 }] } });
  check('create quote ($200)', quote.status === 201 && quote.data.quote.total === 20000, JSON.stringify(quote));
  const quoteId = quote.data.quote.id;
  const earlyConvert = await req(`/api/quotes/${quoteId}/convert`, { method: 'POST', token: A, body: {} });
  check('draft quote cannot convert', earlyConvert.status === 409, earlyConvert.status);
  await req(`/api/quotes/${quoteId}/status`, { method: 'PATCH', token: A, body: { status: 'accepted' } });
  const bConvert = await req(`/api/quotes/${quoteId}/convert`, { method: 'POST', token: B, body: {} });
  check('tenant isolation: B cannot convert A quote', bConvert.status === 404, bConvert.status);
  const converted = await req(`/api/quotes/${quoteId}/convert`, { method: 'POST', token: A, body: {} });
  check('accepted quote converts to invoice', converted.status === 201 && converted.data.invoice.total === 20000, JSON.stringify(converted));
  const invoiceId = converted.data.invoice.id;
  const quoteDetail = await req(`/api/quotes/${quoteId}`, { token: A });
  check('quote detail with lines (for branded print view)', quoteDetail.status === 200 && quoteDetail.data.quote.lines?.length === 1, JSON.stringify(quoteDetail).slice(0, 200));
  const invDetail = await req(`/api/invoices/${invoiceId}`, { token: A });
  check('invoice detail with lines (for branded print view)', invDetail.status === 200 && invDetail.data.invoice.lines?.length === 1, JSON.stringify(invDetail).slice(0, 200));
  const bInvDetail = await req(`/api/invoices/${invoiceId}`, { token: B });
  check('tenant isolation: B cannot read A invoice detail', bInvDetail.status === 404, bInvDetail.status);
  const partPay = await req(`/api/invoices/${invoiceId}/payments`, { method: 'POST', token: A, body: { amount: 75, method: 'bank' } });
  check('partial invoice payment', partPay.status === 201 && partPay.data.status === 'partial' && partPay.data.paid === 7500, JSON.stringify(partPay));
  const overPay = await req(`/api/invoices/${invoiceId}/payments`, { method: 'POST', token: A, body: { amount: 999, method: 'cash' } });
  check('overpayment rejected', overPay.status === 400, overPay.status);

  // --- Stage 2: inventory, warehouses, transfer, POS ---
  const product = await req('/api/inventory/products', { method: 'POST', token: A, body: { name: 'Widget', sku: `WDG-${stamp}`, barcode: `BC-${stamp}`, costPrice: 10, salePrice: 25, reorderPoint: 2, openingQuantity: 10 } });
  check('create product with opening stock 10', product.status === 201, JSON.stringify(product));
  const productId = product.data.product.id;
  const scan = await req(`/api/inventory/scan/BC-${stamp}`, { token: A });
  check('barcode lookup', scan.status === 200 && Number(scan.data.product.on_hand) === 10, JSON.stringify(scan));
  const bScan = await req(`/api/inventory/scan/BC-${stamp}`, { token: B });
  check('tenant isolation: B cannot scan A product', bScan.status === 404, bScan.status);
  const wh = await req('/api/inventory/warehouses', { token: A });
  const mainWh = wh.data.warehouses[0];
  const wh2 = await req('/api/inventory/warehouses', { method: 'POST', token: A, body: { name: 'Overflow Warehouse' } });
  check('warehouses listed + created', !!mainWh && wh2.status === 201, JSON.stringify([wh.data, wh2.data]));
  const transfer = await req('/api/inventory/transfers', { method: 'POST', token: A, body: { productId, fromWarehouseId: mainWh.id, toWarehouseId: wh2.data.warehouse.id, quantity: 3 } });
  check('warehouse transfer 3 units', transfer.status === 201, JSON.stringify(transfer));
  const pos = await req('/api/pos/sales', { method: 'POST', token: A, body: { productId, method: 'cash', lines: [{ description: 'Widget', quantity: 2, unitPrice: 25 }] } });
  check('POS sale paid', pos.status === 201 && pos.data.sale.status === 'paid' && pos.data.sale.total === 5000, JSON.stringify(pos));
  const afterPos = await req('/api/inventory/products', { token: A });
  const widget = afterPos.data.products.find(p => p.id === productId);
  check('POS deducted stock (10 - 2 = 8 total)', Number(widget.on_hand) === 8, JSON.stringify(widget));
  const posTooMany = await req('/api/pos/sales', { method: 'POST', token: A, body: { productId, method: 'cash', lines: [{ description: 'Widget', quantity: 999, unitPrice: 25 }] } });
  check('POS oversell rejected', posTooMany.status === 409, posTooMany.status);

  // --- Purchasing partial receipt + supplier bill + payment ---
  const supplier = await req('/api/suppliers', { method: 'POST', token: A, body: { name: 'Acme Supplies', email: 'acme@example.test' } });
  check('create supplier', supplier.status === 201, JSON.stringify(supplier));
  const po = await req('/api/purchase-orders', { method: 'POST', token: A, body: { supplierId: supplier.data.supplier.id, lines: [{ productId, quantity: 10, unitCost: 9 }] } });
  check('create purchase order', po.status === 201 && po.data.purchaseOrder.total === 9000, JSON.stringify(po));
  const poId = po.data.purchaseOrder.id;
  await req(`/api/purchase-orders/${poId}/order`, { method: 'POST', token: A, body: {} });
  const poList = await req('/api/purchase-orders', { token: A });
  const poRow = poList.data.purchaseOrders.find(x => x.id === poId);
  const lineId = poRow?.lines?.[0]?.id;
  check('PO list exposes line ids (needed for partial receipt)', !!lineId, JSON.stringify(poRow));
  const partialReceive = await req(`/api/purchase-orders/${poId}/receive`, { method: 'POST', token: A, body: { lines: [{ lineId, quantity: 4 }] } });
  check('partial receipt 4/10 keeps PO open', partialReceive.status === 200 && partialReceive.data.complete === false, JSON.stringify(partialReceive));
  const fullReceive = await req(`/api/purchase-orders/${poId}/receive`, { method: 'POST', token: A, body: {} });
  check('receive remaining 6/10 completes PO', fullReceive.status === 200 && fullReceive.data.complete === true, JSON.stringify(fullReceive));
  const bill = await req('/api/supplier-bills', { method: 'POST', token: A, body: { supplierId: supplier.data.supplier.id, purchaseOrderId: poId, vendorReference: 'V-100', dueDate: '2027-02-01', lines: [{ productId, description: 'Widget', quantity: 10, unitCost: 9 }] } });
  check('supplier bill matched to received PO', bill.status === 201 && bill.data.bill.total === 9000, JSON.stringify(bill));
  const billPay = await req(`/api/supplier-bills/${bill.data.bill.id}/payments`, { method: 'POST', token: A, body: { amount: 40, method: 'bank' } });
  check('partial supplier bill payment', billPay.status === 201 && billPay.data.status === 'partial', JSON.stringify(billPay));

  // --- Expenses, journals, reports ---
  const expense = await req('/api/expenses', { method: 'POST', token: A, body: { category: 'Travel', memo: 'Client visit fuel', amount: 30, occurredOn: '2026-12-20' } });
  check('submit expense', expense.status === 201, JSON.stringify(expense));
  const approve = await req(`/api/expenses/${expense.data.expense.id}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  check('approve expense', approve.status === 200, JSON.stringify(approve));
  const payExp = await req(`/api/expenses/${expense.data.expense.id}/payments`, { method: 'POST', token: A, body: {} });
  check('pay approved expense', payExp.status === 200 && payExp.data.status === 'paid', JSON.stringify(payExp));

  const accounts = await req('/api/accounting/accounts', { token: A });
  const cash = accounts.data.accounts.find(x => x.code === '1000');
  const equity = accounts.data.accounts.find(x => x.code === '3000');
  check('chart of accounts seeded', !!cash && !!equity, JSON.stringify(accounts.data).slice(0, 200));
  const journal = await req('/api/accounting/journals', { method: 'POST', token: A, body: { date: '2026-12-21', description: 'Owner capital in', lines: [{ accountId: cash.id, debit: 1000, credit: 0 }, { accountId: equity.id, debit: 0, credit: 1000 }] } });
  check('balanced manual journal posts', journal.status === 201, JSON.stringify(journal));
  const unbalanced = await req('/api/accounting/journals', { method: 'POST', token: A, body: { date: '2026-12-21', description: 'Unbalanced entry', lines: [{ accountId: cash.id, debit: 100, credit: 0 }, { accountId: equity.id, debit: 0, credit: 90 }] } });
  check('unbalanced journal rejected', unbalanced.status === 400, unbalanced.status);
  const financial = await req('/api/reports/financial', { token: A });
  check('trial balance balanced', financial.data.balanced === true, JSON.stringify(financial.data.totals));
  const statements = await req('/api/reports/statements?from=2026-01-01&to=2026-12-31', { token: A });
  check('P&L + balance sheet balanced', statements.status === 200 && statements.data.balanceSheet.balanced === true && typeof statements.data.profitLoss.netIncome === 'number', JSON.stringify(statements.data).slice(0, 300));
  const cashFlow = await req('/api/reports/cash-flow', { token: A });
  check('cash flow report', cashFlow.status === 200 && Array.isArray(cashFlow.data.cashFlow), JSON.stringify(cashFlow.data).slice(0, 200));
  const aging = await req('/api/reports/ap-aging', { token: A });
  check('AP aging shows unpaid bill balance $50', aging.status === 200 && aging.data.total === 5000, JSON.stringify(aging.data));
  const budget = await req('/api/budgets', { method: 'POST', token: A, body: { accountId: accounts.data.accounts.find(x => x.code === '6000').id, month: '2026-12', amount: 500 } });
  check('set monthly budget', budget.status === 201, JSON.stringify(budget));

  // --- Manufacturing, quality, maintenance ---
  const part = await req('/api/inventory/products', { method: 'POST', token: A, body: { name: 'Component Part', sku: `PRT-${stamp}`, costPrice: 2, salePrice: 5, openingQuantity: 20 } });
  const finished = await req('/api/inventory/products', { method: 'POST', token: A, body: { name: 'Finished Gadget', sku: `GAD-${stamp}`, costPrice: 6, salePrice: 40, openingQuantity: 0 } });
  const bom = await req('/api/manufacturing/boms', { method: 'POST', token: A, body: { productId: finished.data.product.id, components: [{ productId: part.data.product.id, quantity: 2 }] } });
  check('create bill of materials', bom.status === 201, JSON.stringify(bom));
  const wo = await req('/api/manufacturing/orders', { method: 'POST', token: A, body: { bomId: bom.data.bom.id, quantity: 3 } });
  const woDone = await req(`/api/manufacturing/orders/${wo.data.workOrder.id}/complete`, { method: 'POST', token: A, body: {} });
  check('work order completes (consumes 6 parts, produces 3)', woDone.status === 200, JSON.stringify(woDone));
  const qc = await req('/api/quality/checks', { method: 'POST', token: A, body: { subjectType: 'product', subjectId: finished.data.product.id, result: 'pass', details: 'Visual inspection ok' } });
  check('quality check logged', qc.status === 201, JSON.stringify(qc));
  const equip = await req('/api/maintenance/equipment', { method: 'POST', token: A, body: { name: 'Packing Machine', serialNumber: 'SN-1', location: 'North' } });
  const maint = await req('/api/maintenance', { method: 'POST', token: A, body: { equipmentId: equip.data.equipment.id, title: 'Monthly service', scheduledFor: '2027-01-15' } });
  check('equipment + maintenance scheduled', equip.status === 201 && maint.status === 201, JSON.stringify([equip.data, maint.data]));

  // --- Period close (past month, does not disturb other checks) ---
  const close = await req('/api/accounting/periods/2020-01/close', { method: 'POST', token: A, body: {} });
  check('close past accounting period', close.status === 200, JSON.stringify(close));
  const closedJournal = await req('/api/accounting/journals', { method: 'POST', token: A, body: { date: '2020-01-15', description: 'Late entry attempt', lines: [{ accountId: cash.id, debit: 10, credit: 0 }, { accountId: equity.id, debit: 0, credit: 10 }] } });
  check('journal into closed period rejected', closedJournal.status >= 400, JSON.stringify(closedJournal));

  const overview = await req('/api/crm/overview', { token: A });
  check('owner overview loads', overview.status === 200 && overview.data.invoices >= 2, JSON.stringify(overview.data).slice(0, 200));

  // --- Per-company Settings: branding, logo, language ---
  const settings0 = await req('/api/company-settings', { token: A });
  check('settings defaults readable by owner', settings0.status === 200 && settings0.data.settings.language === 'en', JSON.stringify(settings0).slice(0, 200));
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const put = await req('/api/company-settings', { method: 'PUT', token: A, body: {
    displayName: 'Alpha Trading Co', logoDataUrl: png1x1, primaryColor: '#1d4ed8', accentColor: '#f59e0b',
    language: 'ur', currencyCode: 'PKR', currencySymbol: 'Rs', dateFormat: 'DD MMM YYYY',
    invoiceFooter: 'Thank you for your business', taxLabel: 'GST', address: '12 Main Road, Lahore',
    phone: '+92 300 0000000', email: 'billing@alpha.example', website: 'alpha.example',
  } });
  check('admin saves branding/logo/language settings', put.status === 200 && put.data.settings.language === 'ur' && put.data.settings.logoDataUrl === png1x1, JSON.stringify(put).slice(0, 300));
  const memberRead = await req('/api/company-settings', { token: sales.data.token });
  check('member reads company branding', memberRead.status === 200 && memberRead.data.settings.displayName === 'Alpha Trading Co' && memberRead.data.settings.currencyCode === 'PKR', JSON.stringify(memberRead).slice(0, 200));
  const memberPut = await req('/api/company-settings', { method: 'PUT', token: sales.data.token, body: { displayName: 'Hacked Co' } });
  check('non-admin cannot change settings', memberPut.status === 403, memberPut.status);
  const bSettings = await req('/api/company-settings', { token: B });
  check('tenant isolation: B settings unaffected', bSettings.status === 200 && bSettings.data.settings.displayName !== 'Alpha Trading Co' && !bSettings.data.settings.logoDataUrl, JSON.stringify(bSettings).slice(0, 200));
  const badLogo = await req('/api/company-settings', { method: 'PUT', token: A, body: { logoDataUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' } });
  check('unsupported logo type rejected', badLogo.status === 400, JSON.stringify(badLogo).slice(0, 200));
  const badColor = await req('/api/company-settings', { method: 'PUT', token: A, body: { primaryColor: 'red;}</style><script>' } });
  check('invalid brand color rejected', badColor.status === 400, badColor.status);
  const newInvoice = await req('/api/invoices', { method: 'POST', token: A, body: { contactId, lines: [{ description: 'Branded invoice check', quantity: 1, unitPrice: 10 }] } });
  check('new invoice uses company currency (PKR)', newInvoice.status === 201 && newInvoice.data.invoice.currency === 'PKR', JSON.stringify(newInvoice).slice(0, 200));
  const removeLogo = await req('/api/company-settings', { method: 'PUT', token: A, body: { logoDataUrl: null } });
  check('logo can be removed', removeLogo.status === 200 && !removeLogo.data.settings.logoDataUrl, JSON.stringify(removeLogo).slice(0, 200));
} catch (e) {
  check('smoke run completed without exception', false, e.message + '\n' + serverLog.slice(-3000));
} finally {
  server.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map(f => f.name).join(' | ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
