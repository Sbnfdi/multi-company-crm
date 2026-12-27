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
    AUTH_TOKEN_ECHO: '1',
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

  // --- Phase A: Stage 1/2 controls ---
  const raw = async (path, token) => { const r = await fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} }); return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') }; };
  const taxSettings = await req('/api/company-settings', { method: 'PUT', token: A, body: { taxRateBps: 1700, poApprovalThresholdCents: 5000, expensePolicy: { Travel: 1000 } } });
  check('settings: tax rate + PO threshold + expense policy saved', taxSettings.status === 200 && taxSettings.data.settings.taxRateBps === 1700, JSON.stringify(taxSettings).slice(0, 200));
  const taxInvoice = await req('/api/invoices', { method: 'POST', token: A, body: { contactId, dueDate: '2020-01-01', lines: [{ description: 'Taxed service', quantity: 1, unitPrice: 100 }] } });
  check('tax: 17% default tax on invoice (100 -> 117)', taxInvoice.status === 201 && taxInvoice.data.invoice.tax === 1700 && taxInvoice.data.invoice.total === 11700, JSON.stringify(taxInvoice).slice(0, 250));
  const taxQuote = await req('/api/quotes', { method: 'POST', token: A, body: { contactId, lines: [{ description: 'Zero-rated', quantity: 1, unitPrice: 50, taxRateBps: 0 }, { description: 'Taxed', quantity: 1, unitPrice: 50 }] } });
  check('tax: per-line override + default mix', taxQuote.status === 201 && taxQuote.data.quote.tax === 850 && taxQuote.data.quote.total === 10850, JSON.stringify(taxQuote).slice(0, 250));
  const taxAccounts = await req('/api/accounting/accounts', { token: A });
  check('tax: tax payable account 2100 exists with balance', taxAccounts.data.accounts.some(x => x.code === '2100' && Number(x.credit) >= 1700), JSON.stringify(taxAccounts.data.accounts.filter(x => x.code === '2100')));

  const assignContact = await req(`/api/contacts/${contactId}/assign`, { method: 'PATCH', token: A, body: { assignedTo: salesId } });
  check('assignment: contact assigned to sales', assignContact.status === 200, JSON.stringify(assignContact));
  const assignOpp = await req(`/api/opportunities/${opp.data.opportunity.id}/assign`, { method: 'PATCH', token: A, body: { assignedTo: salesId } });
  check('assignment: opportunity assigned', assignOpp.status === 200, JSON.stringify(assignOpp));
  const dueFollow = await req('/api/follow-ups', { method: 'POST', token: A, body: { contactId, title: 'Due today call', dueOn: new Date().toISOString().slice(0, 10) } });
  const salesNotifs = await req('/api/notifications', { token: sales.data.token });
  check('notifications: assignment reaches assignee', salesNotifs.data.notifications.some(n => n.kind === 'assignment'), JSON.stringify(salesNotifs.data).slice(0, 300));
  const ownerNotifs = await req('/api/notifications', { token: A });
  check('notifications: follow-up due generated', ownerNotifs.data.notifications.some(n => n.kind === 'follow_up_due'), JSON.stringify(ownerNotifs.data).slice(0, 300));
  const bNotifs = await req('/api/notifications', { token: B });
  check('tenant isolation: B has no A notifications', !bNotifs.data.notifications.some(n => n.kind === 'assignment'), JSON.stringify(bNotifs.data).slice(0, 200));
  const firstNotif = salesNotifs.data.notifications[0];
  const markRead = await req(`/api/notifications/${firstNotif.id}/read`, { method: 'POST', token: sales.data.token, body: {} });
  check('notifications: mark read', markRead.status === 200, JSON.stringify(markRead));

  const credit = await req(`/api/invoices/${taxInvoice.data.invoice.id}/credit-notes`, { method: 'POST', token: A, body: { amount: 11.70, reason: 'Goodwill', apply: true } });
  check('credit note issued+applied with tax portion', credit.status === 201 && credit.data.creditNote.taxAmount === 170 && credit.data.creditNote.invoiceBalance === 10530, JSON.stringify(credit));
  const bCredit = await req(`/api/invoices/${taxInvoice.data.invoice.id}/credit-notes`, { method: 'POST', token: B, body: { amount: 1 } });
  check('tenant isolation: B cannot credit A invoice', bCredit.status === 404, bCredit.status);
  const reminders = await req('/api/invoices/reminders/list', { token: A });
  check('reminders: overdue invoice listed', reminders.data.reminders.some(i => i.id === taxInvoice.data.invoice.id && i.reminder_state === 'overdue'), JSON.stringify(reminders.data).slice(0, 300));
  const remind = await req(`/api/invoices/${taxInvoice.data.invoice.id}/remind`, { method: 'POST', token: A, body: { channel: 'email' } });
  check('reminders: queued pending provider', remind.status === 201 && remind.data.reminder.status === 'pending_provider', JSON.stringify(remind));

  const pdf = await raw(`/api/invoices/${taxInvoice.data.invoice.id}/pdf`, A);
  check('PDF: invoice PDF generated with number + tax', pdf.status === 200 && pdf.buf.subarray(0, 4).toString() === '%PDF' && pdf.buf.includes(taxInvoice.data.invoice.number), `${pdf.status} ${pdf.buf.length}`);
  const quotePdf = await raw(`/api/quotes/${taxQuote.data.quote.id}/pdf`, A);
  check('PDF: quote PDF generated', quotePdf.status === 200 && quotePdf.buf.subarray(0, 4).toString() === '%PDF', quotePdf.status);
  const bPdf = await raw(`/api/invoices/${taxInvoice.data.invoice.id}/pdf`, B);
  check('tenant isolation: B cannot download A invoice PDF', bPdf.status === 404, bPdf.status);

  const drawerOpen = await req('/api/pos/drawer/open', { method: 'POST', token: A, body: { openingCash: 100 } });
  check('POS drawer opens with float', drawerOpen.status === 201, JSON.stringify(drawerOpen));
  const splitSale = await req('/api/pos/sales', { method: 'POST', token: A, body: { productId, tenders: [{ method: 'cash', amount: 20 }, { method: 'card', amount: 9.25 }], lines: [{ description: 'Widget', quantity: 1, unitPrice: 25 }] } });
  check('POS split tender cash+card incl. tax (29.25)', splitSale.status === 201 && splitSale.data.sale.total === 2925, JSON.stringify(splitSale).slice(0, 250));
  const badSplit = await req('/api/pos/sales', { method: 'POST', token: A, body: { productId, tenders: [{ method: 'cash', amount: 1 }], lines: [{ description: 'Widget', quantity: 1, unitPrice: 25 }] } });
  check('POS split tender mismatch rejected', badSplit.status === 400, badSplit.status);
  const receipt = await req(`/api/pos/sales/${splitSale.data.sale.id}/receipt`, { token: A });
  check('POS receipt shows both tenders', receipt.status === 200 && receipt.data.receipt.payments.length === 2, JSON.stringify(receipt.data).slice(0, 300));
  const refund = await req('/api/pos/refunds', { method: 'POST', token: A, body: { invoiceId: splitSale.data.sale.id, amount: 5, method: 'cash', restock: true, productId, quantity: 1 } });
  check('POS refund with restock', refund.status === 201, JSON.stringify(refund));
  const drawerClose = await req(`/api/pos/drawer/${drawerOpen.data.session.id}/close`, { method: 'POST', token: A, body: { countedCash: 115 } });
  check('POS drawer reconciliation variance zero', drawerClose.status === 200 && drawerClose.data.session.expectedCash === 11500 && drawerClose.data.session.variance === 0, JSON.stringify(drawerClose));

  const reservation = await req('/api/inventory/reservations', { method: 'POST', token: A, body: { productId, quantity: 4, referenceType: 'quote' } });
  check('stock reservation created', reservation.status === 201, JSON.stringify(reservation));
  const overReserve = await req('/api/inventory/reservations', { method: 'POST', token: A, body: { productId, quantity: 9999 } });
  check('over-reservation rejected', overReserve.status === 409, overReserve.status);
  const release = await req(`/api/inventory/reservations/${reservation.data.reservation.id}/release`, { method: 'POST', token: A, body: {} });
  check('reservation released', release.status === 200, JSON.stringify(release));
  const reservation2 = await req('/api/inventory/reservations', { method: 'POST', token: A, body: { productId, quantity: 2 } });
  const fulfil = await req(`/api/inventory/reservations/${reservation2.data.reservation.id}/fulfil`, { method: 'POST', token: A, body: {} });
  check('reservation fulfilled (stock out)', fulfil.status === 200, JSON.stringify(fulfil));
  const custReturn = await req('/api/inventory/returns', { method: 'POST', token: A, body: { productId, quantity: 1, reason: 'Changed mind', exchangeProductId: part.data.product.id, exchangeQuantity: 1 } });
  check('customer return restock + exchange', custReturn.status === 201 && custReturn.data.exchanged === true, JSON.stringify(custReturn));
  const lowProduct = await req('/api/inventory/products', { method: 'POST', token: A, body: { name: 'Low Item', sku: `LOW-${stamp}`, costPrice: 1, salePrice: 2, reorderPoint: 5, openingQuantity: 1 } });
  const lowStock = await req('/api/inventory/low-stock', { token: A });
  check('low-stock alert lists item at/below reorder', lowStock.data.lowStock.some(p => p.id === lowProduct.data.product.id), JSON.stringify(lowStock.data).slice(0, 200));
  const layers = await req('/api/inventory/cost-layers', { token: A });
  check('FIFO cost layers tracked', layers.status === 200 && layers.data.costLayers.length > 0, JSON.stringify(layers.data).slice(0, 200));

  const po2 = await req('/api/purchase-orders', { method: 'POST', token: A, body: { supplierId: supplier.data.supplier.id, lines: [{ productId, quantity: 10, unitCost: 9 }] } });
  const submitApproval = await req(`/api/purchase-orders/${po2.data.purchaseOrder.id}/submit-approval`, { method: 'POST', token: A, body: {} });
  check('PO above threshold needs approval', submitApproval.status === 201 && submitApproval.data.approvalStatus === 'pending', JSON.stringify(submitApproval));
  const blockedOrder = await req(`/api/purchase-orders/${po2.data.purchaseOrder.id}/order`, { method: 'POST', token: A, body: {} });
  check('unapproved PO cannot be ordered', blockedOrder.status === 409, blockedOrder.status);
  const approvePo = await req(`/api/purchase-orders/${po2.data.purchaseOrder.id}/approve`, { method: 'POST', token: A, body: {} });
  check('manager/owner approves PO', approvePo.status === 200 && approvePo.data.approvalStatus === 'approved', JSON.stringify(approvePo));
  const orderPo2 = await req(`/api/purchase-orders/${po2.data.purchaseOrder.id}/order`, { method: 'POST', token: A, body: {} });
  check('approved PO can be ordered', orderPo2.status === 200, JSON.stringify(orderPo2));
  const vendorRecon = await req(`/api/suppliers/${supplier.data.supplier.id}/reconciliation`, { token: A });
  check('vendor reconciliation billed/paid/balance', vendorRecon.status === 200 && vendorRecon.data.totals.billed === 9000 && vendorRecon.data.totals.balance === 5000, JSON.stringify(vendorRecon.data.totals));

  const policyExpense = await req('/api/expenses', { method: 'POST', token: A, body: { category: 'Travel', memo: 'Over policy trip', amount: 30, occurredOn: '2026-12-22' } });
  check('expense policy flag above category limit', policyExpense.status === 201 && !!policyExpense.data.expense.policyFlag, JSON.stringify(policyExpense));
  const receiptUpload = await req(`/api/expenses/${policyExpense.data.expense.id}/receipt`, { method: 'POST', token: A, body: { receiptDataUrl: png1x1 } });
  check('expense receipt photo uploaded', receiptUpload.status === 200 && receiptUpload.data.hasReceipt, JSON.stringify(receiptUpload));
  const badReceipt = await req(`/api/expenses/${policyExpense.data.expense.id}/receipt`, { method: 'POST', token: A, body: { receiptDataUrl: 'data:text/plain;base64,aGk=' } });
  check('invalid expense receipt rejected', badReceipt.status === 400, badReceipt.status);

  for (const kind of ['trial-balance', 'profit-loss', 'balance-sheet', 'ap-aging', 'ar-aging']) {
    const csv = await raw(`/api/reports/export/${kind}.csv`, A);
    check(`CSV export ${kind}`, csv.status === 200 && csv.buf.toString().includes(','), csv.status);
  }
  const auditLog = await req('/api/audit-log', { token: A });
  check('audit log records financial actions', auditLog.data.auditLog.some(a => a.action === 'credit_note_issued'), JSON.stringify(auditLog.data).slice(0, 250));
  const checklist = await req('/api/accounting/periods/2026-12/checklist', { token: A });
  check('period-close checklist', checklist.status === 200 && checklist.data.items.length === 5, JSON.stringify(checklist.data).slice(0, 250));

  const woCosts = await req(`/api/manufacturing/orders/${wo.data.workOrder.id}/costs`, { method: 'POST', token: A, body: { labourCost: 10, overheadCost: 5 } });
  check('production costing component+labour+overhead', woCosts.status === 200 && woCosts.data.costs.productionCost === 2700 && woCosts.data.costs.unitCost === 900, JSON.stringify(woCosts));
  const qcFail = await req('/api/quality/checks', { method: 'POST', token: A, body: { subjectType: 'product', subjectId: finished.data.product.id, result: 'fail', details: 'Scratch on casing' } });
  const qcAction = await req(`/api/quality/checks/${qcFail.data.check.id}/actions`, { method: 'POST', token: A, body: { action: 'Rework casing and re-inspect' } });
  check('quality corrective action opened', qcAction.status === 201, JSON.stringify(qcAction));
  const qcResolve = await req(`/api/quality/actions/${qcAction.data.action.id}/resolve`, { method: 'POST', token: A, body: {} });
  check('quality corrective action resolved', qcResolve.status === 200, JSON.stringify(qcResolve));
  const maintDone = await req(`/api/maintenance/${maint.data.maintenance.id}/complete`, { method: 'POST', token: A, body: { note: 'Serviced', nextDue: '2027-02-15' } });
  check('maintenance completed with preventive next order', maintDone.status === 200 && !!maintDone.data.nextOrderId, JSON.stringify(maintDone));
  const maintHistory = await req('/api/maintenance/history', { token: A });
  check('maintenance completion history recorded', maintHistory.data.history.length >= 1, JSON.stringify(maintHistory.data).slice(0, 200));

  const verifyReq = await req('/api/auth/email-verify/request', { method: 'POST', token: A, body: {} });
  check('email verification token issued (queued delivery)', verifyReq.status === 200 && !!verifyReq.data.token, JSON.stringify(verifyReq).slice(0, 150));
  const verifyConfirm = await req('/api/auth/email-verify/confirm', { method: 'POST', body: { token: verifyReq.data.token } });
  check('email verification confirmed', verifyConfirm.status === 200 && verifyConfirm.data.verified, JSON.stringify(verifyConfirm));
  const resetReq = await req('/api/auth/password-reset/request', { method: 'POST', body: { email: `owner-a-${stamp}@example.test` } });
  check('password reset token issued (queued delivery)', resetReq.status === 200 && !!resetReq.data.token, JSON.stringify(resetReq).slice(0, 150));
  const resetConfirm = await req('/api/auth/password-reset/confirm', { method: 'POST', body: { token: resetReq.data.token, password: 'smoke-password-2' } });
  check('password reset confirmed', resetConfirm.status === 200, JSON.stringify(resetConfirm));
  const relogin = await req('/api/auth/login', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'smoke-password-2' } });
  check('login with reset password', relogin.status === 200, relogin.status);
  const reuseReset = await req('/api/auth/password-reset/confirm', { method: 'POST', body: { token: resetReq.data.token, password: 'smoke-password-3' } });
  check('reset token cannot be reused', reuseReset.status === 400, reuseReset.status);

  // --- Phase B: Stage 3 modules 3/5/8/9/20/21 + module toggles ---
  const modulesList = await req('/api/modules', { token: A });
  check('module list defaults all enabled', modulesList.status === 200 && modulesList.data.modules.length >= 18 && modulesList.data.modules.every(m => m.enabled), JSON.stringify(modulesList.data).slice(0, 200));

  const contract = await req('/api/contracts', { method: 'POST', token: A, body: { contactId, title: 'Monthly retainer', cycle: 'monthly', amount: 200, taxRateBps: 1000, startDate: '2026-01-01', nextBillingDate: '2026-01-01', renewalDate: '2026-12-20' } });
  check('contract created', contract.status === 201 && contract.data.contract.number.startsWith('CON-'), JSON.stringify(contract));
  const contractId = contract.data.contract.id;
  const bill1 = await req('/api/contracts/run-billing', { method: 'POST', token: A, body: { asOf: '2026-02-15' } });
  check('contract billing catches up 2 periods', bill1.status === 200 && bill1.data.billed.length === 2, JSON.stringify(bill1.data));
  const bill2 = await req('/api/contracts/run-billing', { method: 'POST', token: A, body: { asOf: '2026-02-15' } });
  check('contract billing idempotent (no double-bill)', bill2.status === 200 && bill2.data.billed.length === 0, JSON.stringify(bill2.data));
  const contractInvoice = await req(`/api/invoices/${bill1.data.billed[0].invoiceId}`, { token: A });
  check('contract invoice has tax', contractInvoice.data.invoice.total === 22000 && contractInvoice.data.invoice.tax === 2000, JSON.stringify(contractInvoice.data.invoice).slice(0, 200));
  const renewals = await req('/api/contracts/renewals', { token: B });
  check('contracts tenant-isolated', renewals.data.renewals.length === 0, JSON.stringify(renewals.data));
  const pause = await req(`/api/contracts/${contractId}/pause`, { method: 'POST', token: A, body: {} });
  const billPaused = await req('/api/contracts/run-billing', { method: 'POST', token: A, body: { asOf: '2026-06-01' } });
  check('paused contract does not bill', pause.data.contract.status === 'paused' && billPaused.data.billed.length === 0, JSON.stringify(billPaused.data));
  await req(`/api/contracts/${contractId}/resume`, { method: 'POST', token: A, body: {} });
  const renewed = await req(`/api/contracts/${contractId}/renew`, { method: 'POST', token: A, body: {} });
  check('contract renewed a year out', renewed.data.contract.renewal_date === '2027-12-20', JSON.stringify(renewed.data.contract));

  const resource = await req('/api/rentals/resources', { method: 'POST', token: A, body: { name: 'Projector', kind: 'equipment', ratePerDay: 50, depositAmount: 100 } });
  check('rentable resource created', resource.status === 201, JSON.stringify(resource));
  const resourceId = resource.data.resource.id;
  const booking = await req('/api/rentals/bookings', { method: 'POST', token: A, body: { resourceId, contactId, startAt: '2027-01-10T09:00:00Z', endAt: '2027-01-12T09:00:00Z' } });
  check('booking created with deposit + total', booking.status === 201 && booking.data.booking.total === 10000 && booking.data.booking.deposit_status === 'held', JSON.stringify(booking));
  const bookingId = booking.data.booking.id;
  const overlap = await req('/api/rentals/bookings', { method: 'POST', token: A, body: { resourceId, contactId, startAt: '2027-01-11T09:00:00Z', endAt: '2027-01-13T09:00:00Z' } });
  check('overlapping booking rejected 409', overlap.status === 409, overlap.status);
  const checkout = await req(`/api/rentals/bookings/${bookingId}/check-out`, { method: 'POST', token: A, body: {} });
  const returned = await req(`/api/rentals/bookings/${bookingId}/return`, { method: 'POST', token: A, body: {} });
  check('booking check-out and return', checkout.data.booking.status === 'checked_out' && returned.data.booking.status === 'returned', JSON.stringify(returned.data.booking));
  const deposit = await req(`/api/rentals/bookings/${bookingId}/deposit`, { method: 'POST', token: A, body: { action: 'refund', amount: 60 } });
  check('partial deposit refund', deposit.data.booking.deposit_status === 'partial' && deposit.data.booking.deposit_settled === 6000, JSON.stringify(deposit.data.booking));
  const bookingInvoice = await req(`/api/rentals/bookings/${bookingId}/invoice`, { method: 'POST', token: A, body: {} });
  check('booking converted to invoice', bookingInvoice.status === 201 && bookingInvoice.data.invoice.total >= 10000, JSON.stringify(bookingInvoice.data).slice(0, 200));
  const bookingInvoice2 = await req(`/api/rentals/bookings/${bookingId}/invoice`, { method: 'POST', token: A, body: {} });
  check('booking cannot be invoiced twice', bookingInvoice2.status === 409, bookingInvoice2.status);
  const bookingsB = await req('/api/rentals/bookings', { token: B });
  check('bookings tenant-isolated', bookingsB.data.bookings.length === 0, JSON.stringify(bookingsB.data));

  const vip = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'VIP Customer', email: 'vip@example.test', phone: '+10000000001', stage: 'customer', tags: 'vip, launch' } });
  const opted = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'Opted Out', email: 'out@example.test', stage: 'customer', tags: 'vip' } });
  await req(`/api/contacts/${opted.data.contact.id}/opt-out`, { method: 'PATCH', token: A, body: { channel: 'email', optedOut: true } });
  const campaign = await req('/api/campaigns', { method: 'POST', token: A, body: { name: 'Launch offer', channel: 'email', subject: 'Hello {{name}}', body: 'Dear {{name}}, our launch offer is live.', audienceTag: 'vip' } });
  check('campaign created', campaign.status === 201, JSON.stringify(campaign));
  const campaignId = campaign.data.campaign.id;
  const send1 = await req(`/api/campaigns/${campaignId}/send`, { method: 'POST', token: A, body: {} });
  check('campaign queues opted-in only', send1.status === 200 && send1.data.queued === 1 && send1.data.optedOut === 1, JSON.stringify(send1.data));
  const send2 = await req(`/api/campaigns/${campaignId}/send`, { method: 'POST', token: A, body: {} });
  check('campaign resend does not duplicate queue', send2.data.queued === 0, JSON.stringify(send2.data));
  const campaignList = await req('/api/campaigns', { token: A });
  check('campaign stats from queue', campaignList.data.campaigns[0].stats.pending_provider === 1, JSON.stringify(campaignList.data.campaigns[0].stats));

  const rule = await req('/api/automation/rules', { method: 'POST', token: A, body: { name: 'Idle leads', trigger: 'lead_idle', days: 0, channel: 'email', template: 'Hello {{name}}, still interested?' } });
  check('automation rule created', rule.status === 201, JSON.stringify(rule));
  const auto1 = await req('/api/automation/run', { method: 'POST', token: A, body: {} });
  check('automation creates follow-up actions', auto1.status === 200 && auto1.data.created >= 1, JSON.stringify(auto1.data));
  const auto2 = await req('/api/automation/run', { method: 'POST', token: A, body: {} });
  check('automation idempotent', auto2.data.created === 0, JSON.stringify(auto2.data));
  const ruleOff = await req(`/api/automation/rules/${rule.data.rule.id}`, { method: 'PATCH', token: A, body: { enabled: false } });
  check('automation rule disabled', ruleOff.data.enabled === false, JSON.stringify(ruleOff.data));

  const project = await req('/api/projects', { method: 'POST', token: A, body: { name: 'Website rebuild', contactId, budget: 5000, hourlyRate: 50 } });
  check('project created', project.status === 201, JSON.stringify(project));
  const projectId = project.data.project.id;
  const members = await req('/api/members', { token: A });
  const task = await req(`/api/projects/${projectId}/tasks`, { method: 'POST', token: A, body: { title: 'Design homepage', assigneeId: members.data.members[0].id, dueOn: '2027-01-20' } });
  check('project task created', task.status === 201, JSON.stringify(task));
  const taskId = task.data.task.id;
  await req(`/api/projects/tasks/${taskId}`, { method: 'PATCH', token: A, body: { status: 'in_progress' } });
  const time = await req(`/api/projects/tasks/${taskId}/time`, { method: 'POST', token: A, body: { minutes: 120, note: 'Wireframes' } });
  check('time entry logged', time.status === 201, JSON.stringify(time));
  const projectList = await req('/api/projects', { token: A });
  const proj = projectList.data.projects.find(x => x.id === projectId);
  check('project hours + labour cost summary', proj && proj.hours === 2 && proj.labour_cost === 10000 && proj.task_counts.in_progress === 1, JSON.stringify(proj));
  const projectsB = await req('/api/projects', { token: B });
  check('projects tenant-isolated', projectsB.data.projects.length === 0, JSON.stringify(projectsB.data));

  const ticket = await req('/api/helpdesk/tickets', { method: 'POST', token: A, body: { contactId, subject: 'Login problem', description: 'Cannot sign in', priority: 'urgent', category: 'account' } });
  check('helpdesk ticket with SLA', ticket.status === 201 && ticket.data.ticket.number.startsWith('TKT-') && !!ticket.data.ticket.sla_due_at, JSON.stringify(ticket));
  const ticketId = ticket.data.ticket.id;
  const reply = await req(`/api/helpdesk/tickets/${ticketId}/replies`, { method: 'POST', token: A, body: { body: 'We are looking into it.', visibility: 'public' } });
  const internal = await req(`/api/helpdesk/tickets/${ticketId}/replies`, { method: 'POST', token: A, body: { body: 'Check auth logs.', visibility: 'internal' } });
  check('ticket public + internal replies', reply.status === 201 && internal.status === 201, JSON.stringify(reply));
  const ticketDetail = await req(`/api/helpdesk/tickets/${ticketId}`, { token: A });
  check('ticket detail has replies', ticketDetail.data.ticket.replies.length === 2, JSON.stringify(ticketDetail.data.ticket.replies.length));
  const resolved = await req(`/api/helpdesk/tickets/${ticketId}`, { method: 'PATCH', token: A, body: { status: 'resolved' } });
  check('ticket resolved', resolved.data.ticket.status === 'resolved' && !!resolved.data.ticket.resolved_at, JSON.stringify(resolved.data.ticket));
  const ticketB = await req(`/api/helpdesk/tickets/${ticketId}`, { token: B });
  check('ticket tenant-isolated', ticketB.status === 404, ticketB.status);

  const disable = await req('/api/modules', { method: 'PUT', token: A, body: { modules: [{ key: 'helpdesk', enabled: false }, { key: 'inventory', enabled: false }] } });
  check('module toggles saved', disable.status === 200 && disable.data.modules.find(m => m.key === 'helpdesk').enabled === false, JSON.stringify(disable.data).slice(0, 200));
  const blockedNew = await req('/api/helpdesk/tickets', { token: A });
  check('disabled new module API-blocked 403', blockedNew.status === 403, blockedNew.status);
  const blockedOld = await req('/api/inventory/products', { token: A });
  check('disabled existing module API-blocked 403', blockedOld.status === 403, blockedOld.status);
  const settingsStill = await req('/api/company-settings', { token: A });
  check('settings stays available when modules off', settingsStill.status === 200, settingsStill.status);
  const enable = await req('/api/modules', { method: 'PUT', token: A, body: { modules: [{ key: 'helpdesk', enabled: true }, { key: 'inventory', enabled: true }] } });
  const unblocked = await req('/api/helpdesk/tickets', { token: A });
  check('re-enabled module works again', enable.status === 200 && unblocked.status === 200, unblocked.status);
  const modulesB = await req('/api/modules', { token: B });
  check('module toggles tenant-isolated', modulesB.data.modules.every(m => m.enabled), JSON.stringify(modulesB.data).slice(0, 150));

  let rateLimited = false;
  for (let i = 0; i < 40; i++) { const r = await req('/api/auth/login', { method: 'POST', body: { email: 'nobody@example.test', password: 'wrong-password' } }); if (r.status === 429) { rateLimited = true; break; } }
  check('auth rate limiting returns 429', rateLimited, 'no 429 within 40 attempts');

} catch (e) {
  check('smoke run completed without exception', false, e.message + '\n' + serverLog.slice(-3000));
} finally {
  server.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map(f => f.name).join(' | ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
