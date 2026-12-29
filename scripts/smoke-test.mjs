// API smoke test: spawns the API against an isolated temp SQLite DB with a
// throwaway JWT secret and throwaway accounts. No real credentials, no network
// beyond localhost. Usage: node scripts/smoke-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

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

// Local mock provider (WhatsApp Graph + generic email/SMS APIs). Captures
// requests so tests can prove which company's credentials were used.
const captures = [];
const mock = createServer((req, res) => {
  let raw = ''; req.on('data', d => { raw += d; }); req.on('end', () => {
    let body = {}; try { body = JSON.parse(raw || '{}'); } catch {}
    captures.push({ method: req.method, path: req.url.split('?')[0], auth: req.headers.authorization || '', body });
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') return res.end(JSON.stringify({ display_phone_number: '+92 300 1234567', verified_name: 'Alpha Trading' }));
    res.end(JSON.stringify({ id: 'mock-msg-1', messages: [{ id: 'wamid.mock' }] }));
  });
});
await new Promise(r => mock.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mock.address().port}`;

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
    CRON_SECRET: 'smoke-cron-secret-1234567890',
    WHATSAPP_VERIFY_TOKEN: 'smoke-verify-token',
    INTEGRATION_ENCRYPTION_KEY: 'smoke-throwaway-encryption-key-0123456789',
    WHATSAPP_ACCESS_TOKEN: 'env-wa-token-0000',
    WHATSAPP_GRAPH_BASE_URL: mockBase,
    EMAIL_API_KEY: 'env-email-key-0000', EMAIL_API_URL: `${mockBase}/email-env`,
    SMS_API_KEY: 'env-sms-key-0000', SMS_API_URL: `${mockBase}/sms-env`,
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
  let A = a.data.token; const B = b.data.token, companyA = a.data.user.companyId;
  // Phase G: ZATCA VAT is ON by default for new companies; legacy smoke
  // companies A/B turn it off so pre-Phase-G expectations stay unchanged.
  const defaultSettingsA = await req('/api/company-settings', { token: A });
  check('phase-g: ZATCA VAT on by default at 15% for new company',
    defaultSettingsA.data.settings.zatcaEnabled === true && defaultSettingsA.data.settings.zatcaRateBps === 1500,
    JSON.stringify(defaultSettingsA.data.settings).slice(0, 200));
  await req('/api/company-settings', { method: 'PUT', token: A, body: { zatcaEnabled: false } });
  await req('/api/company-settings', { method: 'PUT', token: B, body: { zatcaEnabled: false } });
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
  A = relogin.data.token; // password reset invalidates older sessions (token_version)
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


  // --- Phase C: HR, payroll, documents, storefront/portal, approvals, integrations ---
  const shift = await req('/api/hr/shifts', { method: 'POST', token: A, body: { name: 'Morning', startsAt: '09:00', endsAt: '17:00' } });
  check('HR: shift created', shift.status === 201, JSON.stringify(shift));
  const emp = await req('/api/hr/employees', { method: 'POST', token: A, body: { name: 'Ayesha Khan', department: 'Sales', designation: 'Executive', monthlySalary: 3100, userId: salesId, shiftId: shift.data.shift.id, documents: [{ name: 'CNIC copy' }] } });
  check('HR: employee created with salary + linked user', emp.status === 201, JSON.stringify(emp));
  const empId = emp.data.employee.id;
  const empB = await req('/api/hr/employees', { token: B });
  check('HR: employees tenant-isolated', empB.data.employees.length === 0, JSON.stringify(empB.data));
  const checkIn = await req('/api/hr/attendance/check-in', { method: 'POST', token: A, body: { employeeId: empId, date: '2026-12-01' } });
  const checkOut = await req('/api/hr/attendance/check-out', { method: 'POST', token: A, body: { employeeId: empId, date: '2026-12-01' } });
  check('HR: check-in/out', checkIn.status === 201 && checkOut.status === 200, JSON.stringify(checkOut));
  await req('/api/hr/attendance/mark', { method: 'POST', token: A, body: { employeeId: empId, date: '2026-12-02', status: 'absent' } });
  await req('/api/hr/attendance/mark', { method: 'POST', token: A, body: { employeeId: empId, date: '2026-12-03', status: 'half_day' } });
  const leaveTypes = await req('/api/hr/leave-types', { token: A });
  const unpaid = leaveTypes.data.leaveTypes.find(x => Number(x.paid) === 0);
  check('HR: default leave types seeded incl. unpaid', !!unpaid, JSON.stringify(leaveTypes.data));
  const leaveReq = await req('/api/hr/leave-requests', { method: 'POST', token: A, body: { employeeId: empId, leaveTypeId: unpaid.id, startsOn: '2026-12-07', endsOn: '2026-12-07', reason: 'Personal' } });
  check('HR: leave request pending', leaveReq.status === 201 && leaveReq.data.leaveRequest.days === 1, JSON.stringify(leaveReq));
  const leaveDecision = await req(`/api/hr/leave-requests/${leaveReq.data.leaveRequest.id}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  check('HR: leave approved by manager/owner', leaveDecision.status === 200, JSON.stringify(leaveDecision));
  const attSummary = await req('/api/hr/attendance?month=2026-12', { token: A });
  const attRow = attSummary.data.summary.find(x => x.employeeId === empId);
  check('HR: attendance summary counts', attRow && attRow.present === 1 && attRow.absent === 1 && attRow.halfDay === 1 && attRow.leave === 1, JSON.stringify(attRow));

  const opening = await req('/api/payroll/openings', { method: 'POST', token: A, body: { title: 'Sales Executive', department: 'Sales' } });
  const applicant = await req('/api/payroll/applicants', { method: 'POST', token: A, body: { openingId: opening.data.opening.id, name: 'Bilal Ahmed', email: 'bilal@example.test' } });
  const applicantMove = await req(`/api/payroll/applicants/${applicant.data.applicant.id}`, { method: 'PATCH', token: A, body: { stage: 'interview' } });
  check('hiring: opening + applicant pipeline', opening.status === 201 && applicant.status === 201 && applicantMove.data.stage === 'interview', JSON.stringify(applicantMove));
  const review = await req('/api/payroll/reviews', { method: 'POST', token: A, body: { employeeId: empId, period: '2026-Q4', rating: 4, notes: 'Strong quarter' } });
  check('reviews: performance review saved', review.status === 201, JSON.stringify(review));

  // Reimbursement: approved expense submitted by the employee's linked user (sales).
  const reimbExpense = await req('/api/expenses', { method: 'POST', token: sales.data.token, body: { category: 'travel', memo: 'Client visit fuel', amount: 50, occurredOn: '2026-12-10' } });
  const reimbApprove = await req(`/api/expenses/${reimbExpense.data.expense.id}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  check('payroll setup: reimbursement expense approved', reimbApprove.status === 200, JSON.stringify(reimbApprove));
  // Salary 3100, Dec has 31 days, deduction days = 1 absent + 0.5 half + 1 unpaid = 2.5
  // deduction = 310000 * 2.5/31 = 25000; net = 310000 - 25000 + 5000 = 290000.
  const payroll = await req('/api/payroll/runs', { method: 'POST', token: A, body: { month: '2026-12' } });
  check('payroll: run math gross/deductions/net', payroll.status === 201 && payroll.data.run.totalGross === 310000
    && payroll.data.run.totalDeductions === 25000 && payroll.data.run.totalNet === 290000, JSON.stringify(payroll));
  const payrollDup = await req('/api/payroll/runs', { method: 'POST', token: A, body: { month: '2026-12' } });
  check('payroll: duplicate month rejected', payrollDup.status === 409, payrollDup.status);
  const runId = payroll.data.run.id;
  const payrollDetail = await req(`/api/payroll/runs/${runId}`, { token: A });
  check('payroll: payslip details', payrollDetail.data.payslips.length === 1 && payrollDetail.data.payslips[0].net === 290000
    && payrollDetail.data.payslips[0].details.deductionDays === 2.5, JSON.stringify(payrollDetail.data.payslips[0]));
  const payslipPdf = await raw(`/api/payroll/payslips/${payrollDetail.data.payslips[0].id}/pdf`, A);
  check('payroll: payslip PDF branded', payslipPdf.status === 200 && payslipPdf.buf.subarray(0, 4).toString() === '%PDF', payslipPdf.status);
  const payrollB = await req(`/api/payroll/runs/${runId}`, { token: B });
  check('payroll: tenant-isolated', payrollB.status === 404, payrollB.status);
  const salesPayroll = await req('/api/payroll/runs', { token: sales.data.token });
  check('permissions: sales cannot view payroll by default', salesPayroll.status === 403, salesPayroll.status);

  // Approval rules: payroll threshold blocks posting until approved by another approver.
  const rules = await req('/api/approvals/rules', { method: 'PUT', token: A, body: { rules: [
    { entity: 'payroll', threshold: 1000, approverRole: 'manager', enabled: true },
    { entity: 'quote_discount', threshold: 10, approverRole: 'manager', enabled: true },
    { entity: 'expense', threshold: 100000, approverRole: 'manager', enabled: true },
    { entity: 'purchase_order', threshold: 100000, approverRole: 'manager', enabled: true },
  ] } });
  check('approvals: rules saved', rules.status === 200 && rules.data.rules.length === 4, JSON.stringify(rules.data));
  const postBlocked = await req(`/api/payroll/runs/${runId}/post`, { method: 'POST', token: A });
  check('approvals: payroll post blocked above threshold', postBlocked.status === 409 && !!postBlocked.data.approvalRequestId, JSON.stringify(postBlocked));
  const selfApprove = await req(`/api/approvals/${postBlocked.data.approvalRequestId}/decision`, { method: 'POST', token: sales.data.token, body: { decision: 'approved' } });
  check('approvals: non-approver role cannot decide', selfApprove.status === 403, selfApprove.status);
  const approvePayroll = await req(`/api/approvals/${postBlocked.data.approvalRequestId}/decision`, { method: 'POST', token: A, body: { decision: 'approved', note: 'Checked' } });
  check('approvals: owner approves payroll', approvePayroll.status === 200, JSON.stringify(approvePayroll));
  const postPayroll = await req(`/api/payroll/runs/${runId}/post`, { method: 'POST', token: A });
  check('payroll: posted after approval with journal', postPayroll.status === 200 && !!postPayroll.data.journalEntryId, JSON.stringify(postPayroll));
  const payPayroll = await req(`/api/payroll/runs/${runId}/pay`, { method: 'POST', token: A });
  check('payroll: paid with payment journal', payPayroll.status === 200 && payPayroll.data.status === 'paid', JSON.stringify(payPayroll));
  const journalsAfterPayroll = await req('/api/accounting/journals', { token: A });
  const payrollJournal = (journalsAfterPayroll.data.journals || []).find(j => j.source_type === 'payroll');
  check('payroll: journal balanced in ledger', !!payrollJournal, JSON.stringify((journalsAfterPayroll.data.journals || []).map(j => j.source_type)));

  // Quote discount approval gate.
  const discQuote = await req('/api/quotes', { method: 'POST', token: A, body: { contactId, discount: 30, lines: [{ description: 'Big deal', quantity: 1, unitPrice: 100 }] } });
  await req(`/api/quotes/${discQuote.data.quote.id}/status`, { method: 'PATCH', token: A, body: { status: 'accepted' } });
  const discConvert = await req(`/api/quotes/${discQuote.data.quote.id}/convert`, { method: 'POST', token: A });
  check('approvals: 30% quote discount blocks conversion', discConvert.status === 409 && !!discConvert.data.approvalRequestId, JSON.stringify(discConvert));
  await req(`/api/approvals/${discConvert.data.approvalRequestId}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  const discConvert2 = await req(`/api/quotes/${discQuote.data.quote.id}/convert`, { method: 'POST', token: A });
  check('approvals: conversion proceeds after approval', discConvert2.status === 201, JSON.stringify(discConvert2));

  // Granular permissions matrix: grant sales payroll view, then revoke.
  const permGrant = await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'sales', moduleKey: 'payroll', view: true, edit: false }] } });
  const salesPayroll2 = await req('/api/payroll/runs', { token: sales.data.token });
  check('permissions: matrix grant lets sales view payroll', permGrant.status === 200 && salesPayroll2.status === 200, salesPayroll2.status);
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'sales', moduleKey: 'payroll', view: false, edit: false }] } });
  const salesPayroll3 = await req('/api/payroll/runs', { token: sales.data.token });
  check('permissions: matrix revoke blocks sales again', salesPayroll3.status === 403, salesPayroll3.status);

  // Documents, wiki, e-sign.
  const folder = await req('/api/documents/folders', { method: 'POST', token: A, body: { name: 'Contracts' } });
  const docData = 'data:text/plain;base64,' + Buffer.from('Service agreement terms v1').toString('base64');
  const doc = await req('/api/documents', { method: 'POST', token: A, body: { name: 'Service agreement.txt', folderId: folder.data.folder.id, dataUrl: docData } });
  check('documents: folder + upload validated', folder.status === 201 && doc.status === 201 && doc.data.document.sizeBytes > 0, JSON.stringify(doc));
  const badDoc = await req('/api/documents', { method: 'POST', token: A, body: { name: 'evil.pdf', dataUrl: 'data:application/pdf;base64,' + Buffer.from('not a pdf').toString('base64') } });
  check('documents: fake PDF rejected by signature', badDoc.status === 400, badDoc.status);
  const docDownload = await raw(`/api/documents/${doc.data.document.id}/download`, A);
  check('documents: download returns file', docDownload.status === 200 && docDownload.buf.includes('Service agreement'), docDownload.status);
  const docB = await raw(`/api/documents/${doc.data.document.id}/download`, B);
  check('documents: tenant-isolated', docB.status === 404, docB.status);
  const wiki = await req('/api/wiki', { method: 'POST', token: A, body: { title: 'Refund SOP', body: '# Refunds\n- Check **receipt** first\n- Manager approves over 500' } });
  const wikiSearch = await req('/api/wiki?q=receipt', { token: A });
  check('wiki: page saved + searchable', wiki.status === 201 && wikiSearch.data.pages.some(p => p.slug === 'refund-sop'), JSON.stringify(wikiSearch.data));
  const signReq = await req('/api/signatures', { method: 'POST', token: A, body: { title: 'Service agreement', documentId: doc.data.document.id, signerName: 'Customer One', signerEmail: 'c1@example.test' } });
  check('e-sign: request created with link', signReq.status === 201 && signReq.data.signUrl.includes('sign='), JSON.stringify(signReq));
  const signToken = new URL('http://x' + signReq.data.signUrl).searchParams.get('sign');
  const signPage = await req(`/api/sign/${signToken}`);
  check('e-sign: public page shows request', signPage.status === 200 && signPage.data.signing.status === 'pending', JSON.stringify(signPage.data));
  const signPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const signed = await req(`/api/sign/${signToken}`, { method: 'POST', body: { signedName: 'Customer One', signatureDataUrl: signPng } });
  check('e-sign: signing captured with timestamp', signed.status === 200 && signed.data.status === 'signed' && !!signed.data.signedAt, JSON.stringify(signed));
  const signedAgain = await req(`/api/sign/${signToken}`, { method: 'POST', body: { signedName: 'Customer One', signatureDataUrl: signPng } });
  check('e-sign: double signing blocked', signedAgain.status === 409, signedAgain.status);
  const signRecord = await req(`/api/signatures/${signReq.data.signature.id}/record`, { token: A });
  check('e-sign: signed record downloadable data', signRecord.data.record.status === 'signed' && !!signRecord.data.record.signature_data_url && !signRecord.data.record.token_hash, JSON.stringify(Object.keys(signRecord.data.record)));
  const badSign = await req('/api/sign/not-a-real-token');
  check('e-sign: wrong token 404', badSign.status === 404, badSign.status);

  // Storefront + portal.
  const storeSlug = `alpha-store-${stamp}`;
  const storeSettings = await req('/api/storefront/settings', { method: 'PUT', token: A, body: { slug: storeSlug, enabled: true, portalEnabled: true } });
  check('storefront: slug + enable saved', storeSettings.status === 200, JSON.stringify(storeSettings));
  const store = await req(`/api/store/${storeSlug}`);
  check('storefront: public catalog branded', store.status === 200 && store.data.products.some(p => p.id === productId) && !!store.data.store.name, JSON.stringify(store.data).slice(0, 200));
  const storeOrder = await req(`/api/store/${storeSlug}/order`, { method: 'POST', body: { name: 'Walk-in Buyer', email: 'buyer@example.test', items: [{ productId, quantity: 2 }] } });
  check('storefront: order request creates lead + total', storeOrder.status === 201 && storeOrder.data.total === 5000, JSON.stringify(storeOrder));
  const ordersList = await req('/api/storefront/orders', { token: A });
  check('storefront: order visible to company', ordersList.data.orders.some(o => o.id === storeOrder.data.orderId), JSON.stringify(ordersList.data).slice(0, 200));
  const storeBad = await req('/api/store/no-such-store-xyz');
  check('storefront: unknown slug 404', storeBad.status === 404, storeBad.status);
  await req('/api/storefront/settings', { method: 'PUT', token: A, body: { enabled: false } });
  const storeOff = await req(`/api/store/${storeSlug}`);
  check('storefront: disabled store hidden publicly', storeOff.status === 404, storeOff.status);
  await req('/api/storefront/settings', { method: 'PUT', token: A, body: { enabled: true } });

  const portalLink = await req('/api/portal/links', { method: 'POST', token: A, body: { contactId } });
  check('portal: magic link created', portalLink.status === 201 && portalLink.data.portalUrl.includes('portal='), JSON.stringify(portalLink));
  const portalToken = new URL('http://x' + portalLink.data.portalUrl).searchParams.get('portal');
  const portal = await req(`/api/portal/${portalToken}`);
  check('portal: customer sees own invoices/quotes/tickets', portal.status === 200 && portal.data.invoices.length >= 1 && portal.data.tickets.length >= 1, JSON.stringify(portal.data).slice(0, 250));
  const portalInvoiceId = portal.data.invoices[0].id;
  const portalPdf = await raw(`/api/portal/${portalToken}/invoices/${portalInvoiceId}/pdf`);
  check('portal: invoice PDF download', portalPdf.status === 200 && portalPdf.buf.subarray(0, 4).toString() === '%PDF', portalPdf.status);
  const portalTicket = await req(`/api/portal/${portalToken}/tickets`, { method: 'POST', body: { subject: 'Where is my delivery?', priority: 'high' } });
  check('portal: customer raises helpdesk ticket', portalTicket.status === 201 && portalTicket.data.ticket.number.startsWith('TKT-'), JSON.stringify(portalTicket));
  const portalBad = await req('/api/portal/not-a-real-token');
  check('portal: wrong token 404 (no enumeration)', portalBad.status === 404, portalBad.status);
  // Another customer's invoice must not be reachable through this portal token:
  const otherContact = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'Other Customer', email: 'other@example.test', stage: 'customer' } });
  const otherInvoice = await req('/api/invoices', { method: 'POST', token: A, body: { contactId: otherContact.data.contact.id, lines: [{ description: 'Secret job', quantity: 1, unitPrice: 999 }] } });
  const portalOtherPdf = await raw(`/api/portal/${portalToken}/invoices/${otherInvoice.data.invoice.id}/pdf`);
  check('portal: other customer invoice blocked', portalOtherPdf.status === 404, portalOtherPdf.status);
  const revoke = await req(`/api/portal/links/${portalLink.data.link.id}/revoke`, { method: 'POST', token: A });
  const portalRevoked = await req(`/api/portal/${portalToken}`);
  check('portal: revoked link stops working', revoke.status === 200 && portalRevoked.status === 404, portalRevoked.status);

  // Module toggles extended to Phase C.
  const disableHr = await req('/api/modules', { method: 'PUT', token: A, body: { modules: [{ key: 'hr', enabled: false }] } });
  const hrBlocked = await req('/api/hr/employees', { token: A });
  check('modules: Phase C toggle blocks HR API', disableHr.status === 200 && hrBlocked.status === 403, hrBlocked.status);
  await req('/api/modules', { method: 'PUT', token: A, body: { modules: [{ key: 'hr', enabled: true }] } });


  // Expense + purchase-order approval gates.
  await req('/api/company-settings', { method: 'PUT', token: A, body: { poApprovalThresholdCents: 0 } });
  await req('/api/approvals/rules', { method: 'PUT', token: A, body: { rules: [
    { entity: 'expense', threshold: 10, approverRole: 'manager', enabled: true },
    { entity: 'purchase_order', threshold: 10, approverRole: 'manager', enabled: true }] } });
  const gatedExpense = await req('/api/expenses', { method: 'POST', token: sales.data.token, body: { category: 'travel', memo: 'Hotel', amount: 80, occurredOn: '2026-12-11' } });
  const gatedDecision = await req(`/api/expenses/${gatedExpense.data.expense.id}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  check('approvals: expense above threshold blocked', gatedDecision.status === 409 && !!gatedDecision.data.approvalRequestId, JSON.stringify(gatedDecision));
  await req(`/api/approvals/${gatedDecision.data.approvalRequestId}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  const gatedDecision2 = await req(`/api/expenses/${gatedExpense.data.expense.id}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  check('approvals: expense approves after gate approval', gatedDecision2.status === 200, JSON.stringify(gatedDecision2));
  const gatedPo = await req('/api/purchase-orders', { method: 'POST', token: A, body: { supplierId: supplier.data.supplier.id, lines: [{ productId, quantity: 5, unitCost: 9 }] } });
  const gatedOrder = await req(`/api/purchase-orders/${gatedPo.data.purchaseOrder.id}/order`, { method: 'POST', token: A });
  check('approvals: PO above threshold blocked from ordering', gatedOrder.status === 409 && !!gatedOrder.data.approvalRequestId, JSON.stringify(gatedOrder));
  await req(`/api/approvals/${gatedOrder.data.approvalRequestId}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  const gatedOrder2 = await req(`/api/purchase-orders/${gatedPo.data.purchaseOrder.id}/order`, { method: 'POST', token: A });
  check('approvals: PO orders after gate approval', gatedOrder2.status === 200, JSON.stringify(gatedOrder2));

  // Integrations + queue worker (env fallback to mock) + webhook + cron.
  const integrations = await req('/api/integrations', { token: A });
  check('integrations: env fallback providers connected (mock), cron configured',
    integrations.status === 200 && integrations.data.providers.whatsapp.connected === true
    && integrations.data.providers.email.connected === true && integrations.data.providers.cron.configured === true,
    JSON.stringify(integrations.data.providers));
  const intSave = await req('/api/integrations', { method: 'PUT', token: A, body: { whatsappNumber: '+923001234567', whatsappPhoneNumberId: '1234567890', emailFrom: 'billing@alpha.example', smsSender: 'ALPHA' } });
  check('integrations: non-secret config saved', intSave.status === 200, JSON.stringify(intSave));
  const queueRun = await req('/api/integrations/process-queue', { method: 'POST', token: A });
  check('queue worker: env fallback sends queued messages via mock provider', queueRun.status === 200 && queueRun.data.sent > 0, JSON.stringify(queueRun.data));
  const webhookVerify = await fetch(`${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=smoke-verify-token&hub.challenge=challenge-123`);
  check('webhook: WhatsApp verification challenge', webhookVerify.status === 200 && (await webhookVerify.text()) === 'challenge-123', webhookVerify.status);
  const webhookBad = await fetch(`${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x`);
  check('webhook: wrong verify token rejected', webhookBad.status === 403, webhookBad.status);
  const webhookMsg = await req('/api/webhooks/whatsapp', { method: 'POST', body: { entry: [{ changes: [{ value: {
    metadata: { phone_number_id: '1234567890', display_phone_number: '+923001234567' },
    contacts: [{ wa_id: '923009999999', profile: { name: 'WhatsApp Buyer' } }],
    messages: [{ id: `wamid.${stamp}`, from: '923009999999', type: 'text', text: { body: 'Assalamualaikum, price please' } }],
  } }] }] } });
  check('webhook: incoming WhatsApp message received', webhookMsg.status === 200 && webhookMsg.data.received === 1, JSON.stringify(webhookMsg));
  const inboxAfterWa = await req('/api/inbox', { token: A });
  check('webhook: message landed in shared inbox', inboxAfterWa.data.threads.some(t => t.channel === 'whatsapp'), JSON.stringify(inboxAfterWa.data.threads.map(t => t.channel)));
  const cronBad = await fetch(`${base}/api/jobs/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-secret': 'wrong' }, body: '{}' });
  check('cron: wrong secret rejected', cronBad.status === 403, cronBad.status);
  const cron = await fetch(`${base}/api/jobs/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-secret': 'smoke-cron-secret-1234567890' }, body: '{}' });
  const cronData = await cron.json().catch(() => ({}));
  check('cron: scheduled jobs run idempotently across companies', cron.status === 200 && cronData.ok && cronData.companies >= 2 && !!cronData.queue, JSON.stringify(cronData).slice(0, 300));
  const cronAgain = await fetch(`${base}/api/jobs/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer smoke-cron-secret-1234567890' }, body: '{}' });
  check('cron: second run also ok (Vercel Bearer style)', cronAgain.status === 200, cronAgain.status);

  // --- Phase D: per-company WhatsApp/email/SMS credentials ---
  const SECRET_A = { wa: 'wa-token-alpha-AAAA', verify: 'verify-alpha-5555', app: 'appsecret-alpha-6666', email: 'email-key-alpha-1111', sms: 'sms-key-alpha-3333' };
  const SECRET_B = { wa: 'wa-token-beta-BBBB', email: 'email-key-beta-2222', sms: 'sms-key-beta-4444' };
  const saveA = await req('/api/integrations', { method: 'PUT', token: A, body: {
    whatsappAccessToken: SECRET_A.wa, whatsappVerifyToken: SECRET_A.verify, whatsappAppSecret: SECRET_A.app,
    emailApiUrl: `${mockBase}/email-a`, emailApiKey: SECRET_A.email,
    smsApiUrl: `${mockBase}/sms-a`, smsApiKey: SECRET_A.sms } });
  check('phase-d: company A saves own credentials', saveA.status === 200
    && saveA.data.credentials.whatsapp.source === 'company' && saveA.data.credentials.email.source === 'company',
    JSON.stringify(saveA.data).slice(0, 300));
  const saveB = await req('/api/integrations', { method: 'PUT', token: B, body: {
    whatsappNumber: '+923009876543', whatsappPhoneNumberId: '9876543210', whatsappAccessToken: SECRET_B.wa,
    emailFrom: 'billing@beta.example', emailApiUrl: `${mockBase}/email-b`, emailApiKey: SECRET_B.email,
    smsSender: 'BETA', smsApiUrl: `${mockBase}/sms-b`, smsApiKey: SECRET_B.sms } });
  check('phase-d: company B saves different credentials', saveB.status === 200, JSON.stringify(saveB).slice(0, 200));
  const getA = await req('/api/integrations', { token: A });
  const getB = await req('/api/integrations', { token: B });
  check('phase-d: API returns masked hints only, never secret values',
    getA.data.credentials.whatsapp.accessToken.hint === '••••AAAA'
    && getA.data.credentials.email.apiKey.hint === '••••1111'
    && getB.data.credentials.email.apiKey.hint === '••••2222'
    && !JSON.stringify(getA.data).includes(SECRET_A.wa) && !JSON.stringify(getA.data).includes(SECRET_A.email)
    && !JSON.stringify(getB.data).includes(SECRET_B.wa) && !JSON.stringify(getB.data).includes(SECRET_A.email),
    JSON.stringify(getA.data.credentials));
  check('phase-d: credentials_updated_at recorded', !!getA.data.credentials.credentialsUpdatedAt, JSON.stringify(getA.data.credentials));
  const blankKeep = await req('/api/integrations', { method: 'PUT', token: A, body: { emailApiKey: '', emailFromName: 'Alpha Trading' } });
  check('phase-d: blank secret field keeps existing value',
    blankKeep.status === 200 && blankKeep.data.credentials.email.apiKey.hint === '••••1111', JSON.stringify(blankKeep.data.credentials));
  const clash = await req('/api/integrations', { method: 'PUT', token: B, body: { whatsappPhoneNumberId: '1234567890' } });
  check('phase-d: another company cannot claim A phone number ID', clash.status === 409, clash.status);
  const salesPut = await req('/api/integrations', { method: 'PUT', token: sales.data.token, body: { emailApiKey: 'nope-nope-nope' } });
  const salesTest = await req('/api/integrations/email/test', { method: 'POST', token: sales.data.token, body: {} });
  const salesClear = await req('/api/integrations/email/credentials', { method: 'DELETE', token: sales.data.token });
  const salesGet = await req('/api/integrations', { token: sales.data.token });
  check('phase-d: non-admin blocked from credentials (403, no hints)',
    salesPut.status === 403 && salesTest.status === 403 && salesClear.status === 403
    && (salesGet.status === 403 || !salesGet.data.credentials),
    `${salesPut.status}/${salesTest.status}/${salesClear.status}/${salesGet.status}`);
  // Encryption at rest: ciphertext in DB, not plaintext.
  const { createClient } = await import('@libsql/client');
  const directDb = createClient({ url: `file:${join(dir, 'smoke.db')}` });
  const encRow = (await directDb.execute({ sql: 'SELECT whatsapp_access_token_enc,email_api_key_enc FROM integration_settings WHERE company_id=?', args: [companyA] })).rows[0];
  check('phase-d: secrets encrypted at rest (AES-GCM ciphertext, no plaintext)',
    String(encRow.whatsapp_access_token_enc).startsWith('v1.')
    && !String(encRow.whatsapp_access_token_enc).includes(SECRET_A.wa)
    && !String(encRow.email_api_key_enc).includes(SECRET_A.email), 'ciphertext check');
  // Worker uses each company's own token/from/sender (mock provider capture).
  captures.length = 0;
  const testEmailA = await req('/api/integrations/email/test', { method: 'POST', token: A, body: { recipient: 'buyer@example.test' } });
  const capEmailA = captures.find(c => c.path === '/email-a');
  check('phase-d: worker sends A email with A key + A from address',
    testEmailA.data.ok === true && testEmailA.data.source === 'company'
    && capEmailA?.auth === `Bearer ${SECRET_A.email}` && capEmailA?.body.from === 'billing@alpha.example',
    JSON.stringify(testEmailA.data).slice(0, 250));
  const testEmailB = await req('/api/integrations/email/test', { method: 'POST', token: B, body: { recipient: 'buyer@example.test' } });
  const capEmailB = captures.find(c => c.path === '/email-b');
  check('phase-d: worker sends B email with B key + B from address',
    testEmailB.data.ok === true && capEmailB?.auth === `Bearer ${SECRET_B.email}` && capEmailB?.body.from === 'billing@beta.example',
    JSON.stringify(testEmailB.data).slice(0, 250));
  const testSmsA = await req('/api/integrations/sms/test', { method: 'POST', token: A, body: { recipient: '+923001111111' } });
  const testSmsB = await req('/api/integrations/sms/test', { method: 'POST', token: B, body: { recipient: '+923002222222' } });
  const capSmsA = captures.find(c => c.path === '/sms-a'), capSmsB = captures.find(c => c.path === '/sms-b');
  check('phase-d: worker sends SMS with each company sender + key',
    testSmsA.data.ok && testSmsB.data.ok && capSmsA?.body.from === 'ALPHA' && capSmsB?.body.from === 'BETA'
    && capSmsA?.auth === `Bearer ${SECRET_A.sms}` && capSmsB?.auth === `Bearer ${SECRET_B.sms}`,
    JSON.stringify([testSmsA.data, testSmsB.data]).slice(0, 250));
  const testWaA = await req('/api/integrations/whatsapp/test', { method: 'POST', token: A, body: { recipient: '+923001111111' } });
  const testWaB = await req('/api/integrations/whatsapp/test', { method: 'POST', token: B, body: { recipient: '+923002222222' } });
  const capWaA = captures.find(c => c.path === '/v21.0/1234567890/messages');
  const capWaB = captures.find(c => c.path === '/v21.0/9876543210/messages');
  check('phase-d: worker sends WhatsApp via each company number ID + token',
    testWaA.data.ok && testWaB.data.ok && capWaA?.auth === `Bearer ${SECRET_A.wa}` && capWaB?.auth === `Bearer ${SECRET_B.wa}`,
    JSON.stringify([testWaA.data, testWaB.data]).slice(0, 250));
  const lookupA = await req('/api/integrations/whatsapp/test', { method: 'POST', token: A, body: {} });
  check('phase-d: WhatsApp test-connection does Meta phone-number lookup',
    lookupA.data.ok === true && captures.some(c => c.method === 'GET' && c.path.startsWith('/v21.0/1234567890')),
    JSON.stringify(lookupA.data).slice(0, 250));
  // Env fallback only when a company saved no credentials for the channel.
  const cSignup = await req('/api/auth/signup', { method: 'POST', body: { email: `owner-c-${stamp}@example.test`, password: 'smoke-password-1', name: 'Owner C', companyName: 'Gamma Trading' } });
  const C = cSignup.data.token;
  await req('/api/integrations', { method: 'PUT', token: C, body: { emailFrom: 'hello@gamma.example' } });
  captures.length = 0;
  const testEmailC = await req('/api/integrations/email/test', { method: 'POST', token: C, body: { recipient: 'buyer@example.test' } });
  const capEmailC = captures.find(c => c.path === '/email-env');
  check('phase-d: company without credentials falls back to env provider, keeps own from',
    testEmailC.data.ok === true && testEmailC.data.source === 'env'
    && capEmailC?.auth === 'Bearer env-email-key-0000' && capEmailC?.body.from === 'hello@gamma.example',
    JSON.stringify(testEmailC.data).slice(0, 250));
  // Webhook: company verify token, routing by phone_number_id, HMAC, unknown id.
  const verifyA = await fetch(`${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${SECRET_A.verify}&hub.challenge=chal-a`);
  check('phase-d: webhook verification accepts a company verify token',
    verifyA.status === 200 && (await verifyA.text()) === 'chal-a', verifyA.status);
  const aInboxBefore = (await req('/api/inbox', { token: A })).data.threads.length;
  const webhookB = await req('/api/webhooks/whatsapp', { method: 'POST', body: { entry: [{ changes: [{ value: {
    metadata: { phone_number_id: '9876543210', display_phone_number: '+923009876543' },
    contacts: [{ wa_id: '923003333333', profile: { name: 'Beta Buyer' } }],
    messages: [{ id: `wamid.b-${stamp}`, from: '923003333333', type: 'text', text: { body: 'Beta ke liye message' } }],
  } }] }] } });
  const bInbox = await req('/api/inbox', { token: B });
  const aInboxAfter = (await req('/api/inbox', { token: A })).data.threads.length;
  check('phase-d: webhook routes by phone_number_id to the owning company only',
    webhookB.data.received === 1 && bInbox.data.threads.some(t => t.contact_name === 'Beta Buyer')
    && aInboxAfter === aInboxBefore, JSON.stringify(webhookB.data));
  const webhookUnknown = await req('/api/webhooks/whatsapp', { method: 'POST', body: { entry: [{ changes: [{ value: {
    metadata: { phone_number_id: '0000000000' },
    messages: [{ id: `wamid.x-${stamp}`, from: '923004444444', type: 'text', text: { body: 'nobody' } }],
  } }] }] } });
  check('phase-d: unknown phone_number_id ignored with 200, no tenant leak',
    webhookUnknown.status === 200 && webhookUnknown.data.received === 0, JSON.stringify(webhookUnknown));
  const { createHmac } = await import('node:crypto');
  const signedPayload = JSON.stringify({ entry: [{ changes: [{ value: {
    metadata: { phone_number_id: '1234567890', display_phone_number: '+923001234567' },
    contacts: [{ wa_id: '923005555555', profile: { name: 'Signed Buyer' } }],
    messages: [{ id: `wamid.s-${stamp}`, from: '923005555555', type: 'text', text: { body: 'signed hello' } }],
  } }] }] });
  const sig = 'sha256=' + createHmac('sha256', SECRET_A.app).update(signedPayload).digest('hex');
  const webhookSigned = await fetch(`${base}/api/webhooks/whatsapp`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig }, body: signedPayload });
  const webhookUnsigned = await fetch(`${base}/api/webhooks/whatsapp`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: signedPayload });
  check('phase-d: webhook HMAC uses company app secret (signed ok, unsigned 403)',
    webhookSigned.status === 200 && webhookUnsigned.status === 403,
    `${webhookSigned.status}/${webhookUnsigned.status}`);
  // Clear per channel + tenant isolation of clear.
  const clearSmsA = await req('/api/integrations/sms/credentials', { method: 'DELETE', token: A });
  const getBAfterClear = await req('/api/integrations', { token: B });
  check('phase-d: clear removes only that company channel credentials',
    clearSmsA.data.credentials.sms.apiKey.set === false && clearSmsA.data.credentials.sms.source === 'env'
    && getBAfterClear.data.credentials.sms.apiKey.hint === '••••4444',
    JSON.stringify(clearSmsA.data.credentials?.sms));
  // Decrypt failure is graceful: status flags re-entry, test explains, no crash.
  await directDb.execute({ sql: "UPDATE integration_settings SET email_api_key_enc='v1.invalid.invalid.invalid' WHERE company_id=?", args: [companyA] });
  const getABroken = await req('/api/integrations', { token: A });
  const testBroken = await req('/api/integrations/email/test', { method: 'POST', token: A, body: {} });
  check('phase-d: decrypt failure graceful (needsReentry + clear message, no 500)',
    getABroken.data.credentials.email.apiKey.needsReentry === true
    && testBroken.status === 200 && testBroken.data.ok === false && /re-enter/i.test(testBroken.data.message),
    JSON.stringify(testBroken.data).slice(0, 250));
  const restoreA = await req('/api/integrations', { method: 'PUT', token: A, body: { emailApiKey: SECRET_A.email } });
  check('phase-d: re-entering credentials restores the channel',
    restoreA.data.credentials.email.apiKey.needsReentry === false, JSON.stringify(restoreA.data.credentials?.email));
  const auditLogD = await req('/api/audit-log', { token: A });
  check('phase-d: credential changes audit-logged without values',
    JSON.stringify(auditLogD.data).includes('integrations_credentials_updated')
    && !JSON.stringify(auditLogD.data).includes(SECRET_A.wa) && !JSON.stringify(auditLogD.data).includes(SECRET_A.email),
    JSON.stringify(auditLogD.data).slice(0, 200));
  directDb.close();


  // --- Phase F: staff login accounts per employee ---
  const hrEmp = await req('/api/hr/employees', { method: 'POST', token: A, body: { name: 'Fatima Noor', department: 'People', designation: 'HR Manager', monthlySalary: 4000 } });
  const hrEmpId = hrEmp.data.employee.id;
  const suggest = await req(`/api/team/username-suggestion?name=${encodeURIComponent('Fatima Noor')}&designation=${encodeURIComponent('HR Manager')}`, { token: A });
  check('phase-f: username suggestion firstname.lastname + HR role from designation',
    suggest.data.username === 'fatima.noor' && suggest.data.suggestedRole === 'hr', JSON.stringify(suggest.data));
  const staffCreate = await req('/api/team/staff', { method: 'POST', token: A, body: { name: 'Fatima Noor', designation: 'HR Manager', employeeId: hrEmpId, branchIds: [b1] } });
  const hrUser = staffCreate.data.member, hrTemp = staffCreate.data.temporaryPassword;
  check('phase-f: admin creates staff login (generated username/temp password, no email, hr role)',
    staffCreate.status === 201 && hrUser.username === 'fatima.noor' && hrUser.role === 'hr' && hrUser.email === ''
    && typeof hrTemp === 'string' && hrTemp.length >= 12 && staffCreate.data.credentialSlip.username === 'fatima.noor',
    JSON.stringify(staffCreate.data).slice(0, 250));
  const teamList = await req('/api/team', { token: A });
  const hrListed = teamList.data.members.find(m => m.id === hrUser.id);
  check('phase-f: team list shows username/role/branches/employee, never temp password',
    hrListed?.username === 'fatima.noor' && hrListed.branches.some(x => x.id === b1)
    && hrListed.employee?.id === hrEmpId && !JSON.stringify(teamList.data).includes(hrTemp),
    JSON.stringify(hrListed));
  const empListF = await req('/api/hr/employees', { token: A });
  const hrEmpRow = empListF.data.employees.find(e => e.id === hrEmpId);
  check('phase-f: employee linked to login (username + status shown)',
    hrEmpRow?.user_id === hrUser.id && hrEmpRow.loginUsername === 'fatima.noor' && hrEmpRow.loginStatus === 'active',
    JSON.stringify(hrEmpRow).slice(0, 200));
  const clashStaff = await req('/api/team/staff', { method: 'POST', token: A, body: { name: 'Fatima Noor', role: 'viewer' } });
  check('phase-f: duplicate name gets numbered username suffix',
    clashStaff.status === 201 && clashStaff.data.member.username === 'fatima.noor2', JSON.stringify(clashStaff.data.member));
  const explicitClash = await req('/api/team/staff', { method: 'POST', token: A, body: { name: 'Other Person', username: 'Fatima.Noor', role: 'viewer' } });
  check('phase-f: explicit taken username rejected (case-insensitive)', explicitClash.status === 409, explicitClash.status);
  const hrLogin = await req('/api/auth/login', { method: 'POST', body: { identifier: 'fatima.noor', password: hrTemp } });
  check('phase-f: staff signs in by username, forced password change flagged',
    hrLogin.status === 200 && hrLogin.data.user.role === 'hr' && hrLogin.data.user.mustChangePassword === true
    && hrLogin.data.user.email === '', JSON.stringify(hrLogin.data).slice(0, 250));
  const hrBlockedApi = await req('/api/hr/employees', { token: hrLogin.data.token });
  const hrMe = await req('/api/auth/me', { token: hrLogin.data.token });
  check('phase-f: forced change blocks workspace APIs but allows /me',
    hrBlockedApi.status === 403 && hrBlockedApi.data.code === 'MUST_CHANGE_PASSWORD' && hrMe.status === 200,
    `${hrBlockedApi.status}/${hrMe.status}`);
  const hrChange = await req('/api/auth/change-password', { method: 'POST', token: hrLogin.data.token, body: { currentPassword: hrTemp, newPassword: 'fatima-own-password-1' } });
  const hrToken = hrChange.data.token;
  const hrOldSession = await req('/api/auth/me', { token: hrLogin.data.token });
  check('phase-f: password change opens workspace, old session invalidated',
    hrChange.status === 200 && hrChange.data.user.mustChangePassword === false && hrOldSession.status === 401,
    `${hrChange.status}/${hrOldSession.status}`);
  const hrEmployees = await req('/api/hr/employees', { token: hrToken });
  const hrPayroll = await req('/api/payroll/runs', { token: hrToken });
  const hrSettings = await req('/api/company-settings', { method: 'PUT', token: hrToken, body: { displayName: 'Hijacked Co' } });
  const hrIntegrations = await req('/api/integrations', { token: hrToken });
  const hrTeam = await req('/api/team', { token: hrToken });
  check('phase-f: HR role edits HR/payroll, blocked from settings/integrations/team',
    hrEmployees.status === 200 && hrPayroll.status === 200 && hrSettings.status === 403
    && hrIntegrations.status === 403 && hrTeam.status === 403,
    `${hrEmployees.status}/${hrPayroll.status}/${hrSettings.status}/${hrIntegrations.status}/${hrTeam.status}`);
  const permMatrixF = await req('/api/permissions', { token: A });
  check('phase-f: permission matrix includes hr with HR/payroll edit defaults',
    permMatrixF.data.roles.includes('hr')
    && permMatrixF.data.matrix.some(m => m.role === 'hr' && m.moduleKey === 'hr' && m.view && m.edit)
    && permMatrixF.data.matrix.some(m => m.role === 'hr' && m.moduleKey === 'integrations' && !m.view),
    JSON.stringify(permMatrixF.data.roles));
  const crossTenant = await req(`/api/team/${hrUser.id}/reset-password`, { method: 'POST', token: B, body: {} });
  const crossList = await req('/api/team', { token: B });
  check('phase-f: cross-tenant admin cannot see/reset A staff',
    crossTenant.status === 404 && !crossList.data.members.some(m => m.id === hrUser.id),
    `${crossTenant.status}`);
  const nonAdminCreate = await req('/api/team/staff', { method: 'POST', token: sales.data.token, body: { name: 'Sneaky Person', role: 'admin' } });
  check('phase-f: non-admin cannot create staff accounts', nonAdminCreate.status === 403, nonAdminCreate.status);
  const resetF = await req(`/api/team/${hrUser.id}/reset-password`, { method: 'POST', token: A, body: {} });
  const hrAfterResetOld = await req('/api/auth/me', { token: hrToken });
  const hrRelogin = await req('/api/auth/login', { method: 'POST', body: { identifier: 'fatima.noor', password: resetF.data.temporaryPassword } });
  check('phase-f: admin reset shows new temp once, kills sessions, forces change again',
    resetF.status === 200 && resetF.data.temporaryPassword !== hrTemp && hrAfterResetOld.status === 401
    && hrRelogin.status === 200 && hrRelogin.data.user.mustChangePassword === true,
    `${resetF.status}/${hrAfterResetOld.status}/${hrRelogin.status}`);
  const deactivateF = await req(`/api/team/${hrUser.id}/deactivate`, { method: 'POST', token: A, body: {} });
  const hrDeactivatedSession = await req('/api/auth/me', { token: hrRelogin.data.token });
  const hrDeactivatedLogin = await req('/api/auth/login', { method: 'POST', body: { identifier: 'fatima.noor', password: resetF.data.temporaryPassword } });
  check('phase-f: deactivated login blocked (session + fresh sign-in)',
    deactivateF.status === 200 && hrDeactivatedSession.status === 401 && hrDeactivatedLogin.status === 403,
    `${deactivateF.status}/${hrDeactivatedSession.status}/${hrDeactivatedLogin.status}`);
  await req(`/api/team/${hrUser.id}/reactivate`, { method: 'POST', token: A, body: {} });
  const hrReactivated = await req('/api/auth/login', { method: 'POST', body: { identifier: 'fatima.noor', password: resetF.data.temporaryPassword } });
  check('phase-f: reactivated login works again', hrReactivated.status === 200, hrReactivated.status);
  // Employee marked left auto-deactivates the linked login.
  const leftEmp = await req('/api/hr/employees', { method: 'POST', token: A, body: { name: 'Leaving Person', designation: 'Cashier', monthlySalary: 1000 } });
  const leftStaff = await req('/api/team/staff', { method: 'POST', token: A, body: { name: 'Leaving Person', designation: 'Cashier', employeeId: leftEmp.data.employee.id } });
  const leftLogin = await req('/api/auth/login', { method: 'POST', body: { identifier: leftStaff.data.member.username, password: leftStaff.data.temporaryPassword } });
  const markLeft = await req(`/api/hr/employees/${leftEmp.data.employee.id}`, { method: 'PATCH', token: A, body: { status: 'left' } });
  const leftSession = await req('/api/auth/me', { token: leftLogin.data.token });
  check('phase-f: employee marked left auto-deactivates login (cashier role suggested)',
    leftStaff.data.member.role === 'cashier' && markLeft.data.loginDeactivated === true && leftSession.status === 401,
    JSON.stringify(markLeft.data));
  const removeF = await req(`/api/team/${clashStaff.data.member.id}`, { method: 'DELETE', token: A });
  const teamAfterRemove = await req('/api/team', { token: A });
  check('phase-f: remove from company works',
    removeF.status === 200 && !teamAfterRemove.data.members.some(m => m.id === clashStaff.data.member.id), removeF.status);
  const auditF = await req('/api/audit-log', { token: A });
  check('phase-f: staff actions audit-logged without password values',
    JSON.stringify(auditF.data).includes('staff_account_created')
    && JSON.stringify(auditF.data).includes('staff_password_reset')
    && !JSON.stringify(auditF.data).includes(hrTemp) && !JSON.stringify(auditF.data).includes(resetF.data.temporaryPassword),
    JSON.stringify(auditF.data).slice(0, 200));
  const emailLoginAgain = await req('/api/auth/login', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'smoke-password-2' } });
  check('phase-f: existing email login still works (legacy field + identifier)',
    emailLoginAgain.status === 200 && emailLoginAgain.data.user.companyId === companyA, emailLoginAgain.status);

  // --- Phase G: ZATCA VAT 15% + QR on every invoice (fresh company C) ---
  const decodeTlv = payload => { const buf = Buffer.from(payload || '', 'base64'); const tags = {}; let i = 0;
    while (i + 2 <= buf.length) { const tag = buf[i], len = buf[i + 1]; tags[tag] = buf.subarray(i + 2, i + 2 + len).toString('utf8'); i += 2 + len; } return tags; };
  const gSignup = await req('/api/auth/signup', { method: 'POST', body: { email: `owner-g-${stamp}@example.test`, password: 'smoke-password-1', name: 'Owner G', companyName: 'Riyadh Trading' } });
  const G = gSignup.data.token;
  check('phase-g: company C signup (ZATCA default on)', gSignup.status === 201 && !!G, JSON.stringify(gSignup).slice(0, 200));
  const invNoVatNo = await req('/api/invoices', { method: 'POST', token: G, body: { lines: [{ description: 'Consulting', quantity: 1, unitPrice: 1000 }] } });
  const tags1 = decodeTlv(invNoVatNo.data.invoice.zatcaQr);
  check('phase-g: invoice 1000 -> VAT 150, total 1150 automatically',
    invNoVatNo.status === 201 && invNoVatNo.data.invoice.tax === 15000 && invNoVatNo.data.invoice.total === 115000
    && invNoVatNo.data.invoice.zatcaVatNumberMissing === true, JSON.stringify(invNoVatNo.data).slice(0, 250));
  check('phase-g: QR TLV tags (seller, empty VAT no, timestamp, total, VAT)',
    tags1[1] === 'Riyadh Trading' && tags1[2] === '' && /T.*Z$/.test(tags1[3]) && tags1[4] === '1150.00' && tags1[5] === '150.00',
    JSON.stringify(tags1));
  const badVatNo = await req('/api/company-settings', { method: 'PUT', token: G, body: { vatNumber: '123' } });
  check('phase-g: invalid VAT number rejected', badVatNo.status === 400, badVatNo.status);
  const zatcaSettings = await req('/api/company-settings', { method: 'PUT', token: G,
    body: { vatNumber: '300000000000003', sellerLegalName: 'Riyadh Trading Co', currencyCode: 'SAR', currencySymbol: 'SAR' } });
  check('phase-g: VAT number + seller legal name saved',
    zatcaSettings.status === 200 && zatcaSettings.data.settings.vatNumber === '300000000000003'
    && zatcaSettings.data.settings.sellerLegalName === 'Riyadh Trading Co', JSON.stringify(zatcaSettings.data).slice(0, 200));
  const buyer = await req('/api/contacts', { method: 'POST', token: G, body: { name: 'Buyer Co', organization: 'Buyer Co', vatNumber: '310000000000003', stage: 'customer' } });
  const buyerId = buyer.data.contact.id;
  const invVat = await req('/api/invoices', { method: 'POST', token: G, body: { contactId: buyerId, lines: [{ description: 'Goods', quantity: 1, unitPrice: 1000 }] } });
  const tags2 = decodeTlv(invVat.data.invoice.zatcaQr);
  const invVatDetail = await req(`/api/invoices/${invVat.data.invoice.id}`, { token: G });
  check('phase-g: QR carries seller VAT number; buyer VAT snapshot + QR image on detail',
    tags2[1] === 'Riyadh Trading Co' && tags2[2] === '300000000000003' && tags2[4] === '1150.00' && tags2[5] === '150.00'
    && invVatDetail.data.invoice.buyer_vat_number === '310000000000003'
    && String(invVatDetail.data.invoice.zatca_qr_image || '').startsWith('data:image/png'),
    JSON.stringify({ tags2, buyer: invVatDetail.data.invoice.buyer_vat_number }).slice(0, 250));
  await req('/api/company-settings', { method: 'PUT', token: G, body: { pricesIncludeVat: true } });
  const invInclusive = await req('/api/invoices', { method: 'POST', token: G, body: { contactId: buyerId, lines: [{ description: 'Inclusive price', quantity: 1, unitPrice: 1150 }] } });
  check('phase-g: prices-include-VAT extracts net 1000 + VAT 150 from 1150',
    invInclusive.data.invoice.subtotal === 100000 && invInclusive.data.invoice.tax === 15000 && invInclusive.data.invoice.total === 115000,
    JSON.stringify(invInclusive.data.invoice).slice(0, 200));
  await req('/api/company-settings', { method: 'PUT', token: G, body: { pricesIncludeVat: false } });
  const invDiscount = await req('/api/invoices', { method: 'POST', token: G, body: { contactId: buyerId, discount: 100, lines: [{ description: 'Discounted', quantity: 1, unitPrice: 1000 }] } });
  check('phase-g: VAT on discounted amount (900 -> VAT 135, total 1035)',
    invDiscount.data.invoice.tax === 13500 && invDiscount.data.invoice.total === 103500, JSON.stringify(invDiscount.data.invoice).slice(0, 200));
  const invZero = await req('/api/invoices', { method: 'POST', token: G, body: { contactId: buyerId, lines: [
    { description: 'Zero-rated', quantity: 1, unitPrice: 100, taxRateBps: 0 },
    { description: 'Standard', quantity: 1, unitPrice: 100 }] } });
  check('phase-g: zero-rated line kept, standard line 15% (tax 15, total 215)',
    invZero.data.invoice.tax === 1500 && invZero.data.invoice.total === 21500, JSON.stringify(invZero.data.invoice).slice(0, 200));
  const posVat = await req('/api/pos/sales', { method: 'POST', token: G, body: { method: 'cash', lines: [{ description: 'Counter item', quantity: 1, unitPrice: 200 }] } });
  const posReceipt = await req(`/api/pos/sales/${posVat.data.sale.id}/receipt`, { token: G });
  check('phase-g: POS sale VAT 30/total 230 + receipt carries ZATCA QR',
    posVat.status === 201 && posVat.data.sale.tax === 3000 && posVat.data.sale.total === 23000
    && String(posReceipt.data.receipt.invoice.zatca_qr_image || '').startsWith('data:image/png'),
    JSON.stringify(posVat.data).slice(0, 200));
  const contractC = await req('/api/contracts', { method: 'POST', token: G, body: { contactId: buyerId, title: 'Monthly service', cycle: 'monthly', amount: 200, startDate: '2026-01-01', nextBillingDate: '2026-01-01' } });
  const billC = await req('/api/contracts/run-billing', { method: 'POST', token: G, body: { asOf: '2026-01-01' } });
  const contractInvC = billC.data.billed?.[0] ? await req(`/api/invoices/${billC.data.billed[0].invoiceId}`, { token: G }) : null;
  check('phase-g: contract billing (no contract tax rate) uses ZATCA 15% (30/230)',
    contractC.status === 201 && contractInvC?.data.invoice.tax === 3000 && contractInvC?.data.invoice.total === 23000
    && !!contractInvC?.data.invoice.zatca_qr, JSON.stringify(contractInvC?.data).slice(0, 200));
  const resourceC = await req('/api/rentals/resources', { method: 'POST', token: G, body: { name: 'Generator', kind: 'equipment', ratePerDay: 50, depositAmount: 0 } });
  const bookingC = await req('/api/rentals/bookings', { method: 'POST', token: G, body: { resourceId: resourceC.data.resource.id, contactId: buyerId, startAt: '2027-02-01T09:00:00Z', endAt: '2027-02-03T09:00:00Z' } });
  const rentalInvC = await req(`/api/rentals/bookings/${bookingC.data.booking.id}/invoice`, { method: 'POST', token: G, body: {} });
  check('phase-g: rental invoice VAT 15/total 115 with QR',
    rentalInvC.status === 201 && rentalInvC.data.invoice.tax === 1500 && rentalInvC.data.invoice.total === 11500 && !!rentalInvC.data.invoice.zatcaQr,
    JSON.stringify(rentalInvC.data).slice(0, 200));
  const quoteC = await req('/api/quotes', { method: 'POST', token: G, body: { contactId: buyerId, lines: [{ description: 'Quoted work', quantity: 1, unitPrice: 100 }] } });
  await req(`/api/quotes/${quoteC.data.quote.id}/status`, { method: 'PATCH', token: G, body: { status: 'accepted' } });
  const convertedC = await req(`/api/quotes/${quoteC.data.quote.id}/convert`, { method: 'POST', token: G, body: {} });
  check('phase-g: quote carries VAT and conversion invoice has QR (15/115)',
    quoteC.data.quote.tax === 1500 && quoteC.data.quote.total === 11500
    && convertedC.data.invoice.tax === 1500 && !!convertedC.data.invoice.zatcaQr,
    JSON.stringify(convertedC.data).slice(0, 200));
  const creditC = await req(`/api/invoices/${invVat.data.invoice.id}/credit-notes`, { method: 'POST', token: G, body: { amount: 115, reason: 'Return', apply: true } });
  check('phase-g: credit note reverses VAT proportionally (115 -> VAT 15)',
    creditC.status === 201 && creditC.data.creditNote.taxAmount === 1500, JSON.stringify(creditC.data).slice(0, 200));
  const zatcaPdf = await raw(`/api/invoices/${invVat.data.invoice.id}/pdf`, G);
  check('phase-g: invoice PDF has ZATCA QR caption, VAT line and seller VAT number',
    zatcaPdf.status === 200 && zatcaPdf.buf.includes('ZATCA QR') && zatcaPdf.buf.includes('VAT') && zatcaPdf.buf.includes('15%')
    && zatcaPdf.buf.includes('300000000000003') && zatcaPdf.buf.includes('310000000000003'),
    `${zatcaPdf.status} ${zatcaPdf.buf.length}`);
  const vatSummary = await req('/api/reports/vat-summary', { token: G });
  check('phase-g: VAT summary output 690 - credit 15 = payable 675 (9 invoices)',
    vatSummary.data.vatSummary.outputVat === 69000 && vatSummary.data.vatSummary.creditVat === 1500
    && vatSummary.data.vatSummary.vatPayable === 67500 && vatSummary.data.vatSummary.invoiceCount === 9,
    JSON.stringify(vatSummary.data.vatSummary).slice(0, 250));
  const accountsC = await req('/api/accounting/accounts', { token: G });
  check('phase-g: ledger 2100 ZATCA VAT payable carries collected VAT',
    accountsC.data.accounts.some(x => x.code === '2100' && x.name.includes('ZATCA') && Number(x.credit) >= 69000),
    JSON.stringify(accountsC.data.accounts.filter(x => x.code === '2100')));
  const bVatSummary = await req('/api/reports/vat-summary', { token: B });
  const bSettingsG = await req('/api/company-settings', { token: B });
  check('phase-g: tenant isolation of tax settings + VAT summary',
    bSettingsG.data.settings.zatcaEnabled === false && bSettingsG.data.settings.vatNumber === ''
    && bVatSummary.data.vatSummary.vatPayable !== 67500, JSON.stringify(bVatSummary.data.vatSummary).slice(0, 200));
  await req('/api/company-settings', { method: 'PUT', token: G, body: { zatcaEnabled: false, taxRateBps: 0 } });
  const invOff = await req('/api/invoices', { method: 'POST', token: G, body: { lines: [{ description: 'No VAT', quantity: 1, unitPrice: 100 }] } });
  check('phase-g: ZATCA toggled off -> no VAT, no QR',
    invOff.data.invoice.tax === 0 && invOff.data.invoice.total === 10000 && !invOff.data.invoice.zatcaQr,
    JSON.stringify(invOff.data.invoice).slice(0, 200));


  // --- Phase I: role-based clean interface (company A staff per role) ---
  async function staffToken(name, role) {
    const created = await req('/api/team/staff', { method: 'POST', token: A, body: { name, role } });
    const login = await req('/api/auth/login', { method: 'POST', body: { identifier: created.data.member.username, password: created.data.temporaryPassword } });
    const changed = await req('/api/auth/change-password', { method: 'POST', token: login.data.token, body: { currentPassword: created.data.temporaryPassword, newPassword: 'phase-i-own-password-1' } });
    if(!changed.data.token)throw new Error('staffToken '+role+' '+JSON.stringify({created:created.status,login:login.status,changed:changed.status,err:changed.data}));return changed.data.token;
  }
  const iSales = sales.data.token; // existing sales login (auth rate limit budget)
  const iCashier = await staffToken('Kamran Cashier', 'cashier');
  const iAccountant = await staffToken('Amna Accountant', 'accountant');
  const iViewer = await staffToken('Vera Viewer', 'viewer');
  const viewKeys = async (token, who='?') => {
    const r = await req('/api/modules', { token });
    if(!r.data.modules)throw new Error('viewKeys '+who+' '+r.status+' '+JSON.stringify(r.data));return { landing: r.data.landingView, view: r.data.modules.filter(m => m.view).map(m => m.key), edit: r.data.modules.filter(m => m.edit).map(m => m.key) };
  };
  const salesMods = await viewKeys(iSales,'sales'), cashierMods = await viewKeys(iCashier,'cashier'),
    acctMods = await viewKeys(iAccountant,'acct'), viewerMods = await viewKeys(iViewer,'viewer'), ownerMods = await viewKeys(A,'owner');
  check('phase-i: sales sees only sales modules, lands on Opportunities',
    salesMods.landing === 'Opportunities' && salesMods.view.includes('crm') && salesMods.view.includes('quotes')
    && !salesMods.view.includes('payroll') && !salesMods.view.includes('accounting')
    && !salesMods.view.includes('integrations') && !salesMods.view.includes('hr') && !salesMods.view.includes('pos'),
    JSON.stringify(salesMods));
  check('phase-i: cashier sees POS/invoices/inventory only, lands on Point of sale',
    cashierMods.landing === 'Point of sale' && cashierMods.edit.includes('pos')
    && !cashierMods.view.includes('quotes') && !cashierMods.view.includes('accounting')
    && !cashierMods.view.includes('hr') && !cashierMods.view.includes('campaigns'),
    JSON.stringify(cashierMods));
  check('phase-i: accountant sees finance, lands on Accounting; viewer read-only',
    acctMods.landing === 'Accounting' && acctMods.edit.includes('accounting') && acctMods.edit.includes('invoices')
    && !acctMods.view.includes('pos') && !acctMods.view.includes('integrations')
    && viewerMods.edit.length === 0 && viewerMods.view.includes('crm'),
    JSON.stringify({ acctMods, viewerMods }));
  check('phase-i: owner keeps full access (all 24 modules view+edit)',
    ownerMods.view.length === 24 && ownerMods.edit.length === 24, JSON.stringify(ownerMods.view.length));
  const [sPayroll, sAccounting, cQuotes, cAccounting, aPos, vContacts, vCreate] = await Promise.all([
    req('/api/payroll/runs', { token: iSales }), req('/api/accounting/accounts', { token: iSales }),
    req('/api/quotes', { token: iCashier }), req('/api/reports/financial', { token: iCashier }),
    req('/api/pos/sales', { method: 'POST', token: iAccountant, body: { method: 'cash', lines: [{ description: 'X', quantity: 1, unitPrice: 1 }] } }),
    req('/api/contacts', { token: iViewer }),
    req('/api/contacts', { method: 'POST', token: iViewer, body: { name: 'Viewer Made This' } }),
  ]);
  check('phase-i: API 403 for disallowed modules per role, viewer read-only enforced',
    sPayroll.status === 403 && sAccounting.status === 403 && cQuotes.status === 403
    && cAccounting.status === 403 && aPos.status === 403 && vContacts.status === 200 && vCreate.status === 403,
    `${sPayroll.status}/${sAccounting.status}/${cQuotes.status}/${cAccounting.status}/${aPos.status}/${vContacts.status}/${vCreate.status}`);
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'cashier', moduleKey: 'crm', view: false, edit: false }] } });
  const cashierOverview = await req('/api/crm/overview', { token: iCashier });
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'cashier', moduleKey: 'crm', view: true, edit: false }] } });
  check('phase-i: dashboard payload scoped (no crm = no pipeline/contacts/activity)',
    cashierOverview.status === 200 && cashierOverview.data.opportunities.length === 0
    && cashierOverview.data.contacts.length === 0 && cashierOverview.data.activities.length === 0,
    JSON.stringify(cashierOverview.data).slice(0, 200));
  // Matrix change reflects immediately; integrations cannot be granted.
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [
    { role: 'cashier', moduleKey: 'quotes', view: true, edit: false },
    { role: 'cashier', moduleKey: 'integrations', view: true, edit: true }] } });
  const cashierQuotes2 = await req('/api/quotes', { token: iCashier });
  const cashierIntegrations = await req('/api/integrations', { token: iCashier });
  check('phase-i: matrix grant reflects live; integrations hard-blocked for non-admin',
    cashierQuotes2.status === 200 && cashierIntegrations.status === 403,
    `${cashierQuotes2.status}/${cashierIntegrations.status}`);
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'cashier', moduleKey: 'quotes', view: false, edit: false }] } });
  // Company module toggle off hides even for an allowed role.
  const modsNow = await req('/api/modules', { token: A });
  await req('/api/modules', { method: 'PUT', token: A, body: { modules: modsNow.data.modules.map(m => ({ key: m.key, enabled: m.key !== 'quotes' })) } });
  const salesQuotesOff = await req('/api/quotes', { token: iSales });
  const salesModsOff = await viewKeys(iSales,'sales');
  await req('/api/modules', { method: 'PUT', token: A, body: { modules: modsNow.data.modules.map(m => ({ key: m.key, enabled: true })) } });
  check('phase-i: company toggle off hides module even for allowed role',
    salesQuotesOff.status === 403 && !salesModsOff.view.includes('quotes'),
    `${salesQuotesOff.status}/${JSON.stringify(salesModsOff.view)}`);


  // --- Phase J: performance ---
  const loginJ = await req('/api/auth/me', { token: A });
  check('phase-j: session returns bootstrap (modules+workspaces+branches) in one round trip',
    loginJ.status === 200 && Array.isArray(loginJ.data.bootstrap?.modules)
    && loginJ.data.bootstrap.modules.length === 24
    && Array.isArray(loginJ.data.bootstrap.workspaces)
    && Array.isArray(loginJ.data.bootstrap.branches)
    && !!loginJ.data.bootstrap.landingView,
    JSON.stringify(loginJ.data.bootstrap || null).slice(0, 200));
  // gzip + ETag/304 on a list endpoint
  const gz = await fetch(base + '/api/inventory/products?limit=200', { headers: { Authorization: `Bearer ${A}`, 'Accept-Encoding': 'gzip' } });
  const gzBuf = Buffer.from(await gz.arrayBuffer());
  check('phase-j: gzip compression on JSON lists', gz.headers.get('content-encoding') === 'gzip' && gzBuf.length > 0,
    gz.headers.get('content-encoding'));
  const et1 = await fetch(base + '/api/modules', { headers: { Authorization: `Bearer ${A}` } });
  const etag = et1.headers.get('etag'); await et1.text();
  const et2 = await fetch(base + '/api/modules', { headers: { Authorization: `Bearer ${A}`, 'If-None-Match': etag || '' } });
  check('phase-p: API never answers 304 to revalidation (WebView session-loss fix)',
    !etag && et2.status === 200, `${etag}/${et2.status}`);
  // pagination + server search
  const page1 = await req('/api/inventory/products?limit=2&offset=0', { token: A });
  const page2 = await req('/api/inventory/products?limit=2&offset=2', { token: A });
  const searchNone = await req('/api/inventory/products?q=zzz-no-such-product-zzz', { token: A });
  const contactSearch = await req('/api/contacts?limit=5&q=a', { token: A });
  check('phase-j: pagination limit/offset + server-side search q',
    page1.data.products.length <= 2 && page1.data.limit === 2
    && JSON.stringify(page1.data.products.map(x => x.id)) !== JSON.stringify(page2.data.products.map(x => x.id))
    && searchNone.data.products.length === 0 && contactSearch.status === 200,
    `${page1.data.products.length}/${page2.data.products.length}/${searchNone.data.products.length}`);
  // permission cache invalidation: grant then immediately allowed, revoke then blocked
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'cashier', moduleKey: 'quotes', view: true, edit: false }] } });
  const grantNow = await req('/api/quotes', { token: iCashier });
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'cashier', moduleKey: 'quotes', view: false, edit: false }] } });
  const revokeNow = await req('/api/quotes', { token: iCashier });
  check('phase-j: permission cache invalidates on matrix change (no stale grants)',
    grantNow.status === 200 && revokeNow.status === 403, `${grantNow.status}/${revokeNow.status}`);
  // client cache + optimistic helpers (pure logic, imported directly)
  const cache = await import('../src/cache.js');
  const kA = cache.cacheKey('user1', 'companyA', '/api/contacts');
  const kB = cache.cacheKey('user1', 'companyB', '/api/contacts');
  cache.cacheSet(kA, { contacts: [{ id: 'a1' }] });
  let list = [{ id: 'p1', name: 'Old' }];
  list = cache.optimisticInsert(list, { id: 'temp-1', name: 'New product' });
  const appearsInstantly = list[0].name === 'New product';
  list = cache.optimisticReplace(list, 'temp-1', { id: 'real-1', name: 'New product' });
  const reconciled = list[0].id === 'real-1';
  list = cache.optimisticRemove(cache.optimisticInsert(list, { id: 'temp-2', name: 'Bad' }), 'temp-2');
  check('phase-j: optimistic insert/reconcile/rollback + cache keyed by company (no cross-tenant leak)',
    appearsInstantly && reconciled && !list.some(x => x.id === 'temp-2')
    && cache.cacheGet(kA)?.value.contacts[0].id === 'a1' && cache.cacheGet(kB) === null,
    JSON.stringify(list));
  let dedupeCalls = 0;
  await Promise.all([cache.dedupe('k', async () => { dedupeCalls++; return 1; }),
                     cache.dedupe('k', async () => { dedupeCalls++; return 2; })]);
  check('phase-j: in-flight GET dedupe', dedupeCalls === 1, String(dedupeCalls));
  // scrypt passwords + legacy bcrypt verify/upgrade path
  const pw = await import('../server/passwords.js');
  const bcrypt = (await import('bcryptjs')).default;
  const legacy = await bcrypt.hash('legacy-password-1', 12);
  const fresh = await pw.hashPassword('fresh-password-1');
  check('phase-j: scrypt hash/verify + legacy bcrypt still verifies (upgrade on login)',
    fresh.startsWith('scrypt$') && await pw.verifyPassword('fresh-password-1', fresh)
    && !await pw.verifyPassword('wrong-password', fresh)
    && pw.isLegacyHash(legacy) && await pw.verifyPassword('legacy-password-1', legacy),
    fresh.slice(0, 20));

  // --- Phase J1: inventory white-screen regression ---
  // Root cause was CameraScan used in Inventory but dropped from imports in
  // the Phase J code-split (ReferenceError -> no error boundary -> blank page).
  // Audit every screen: each capitalised JSX component must be defined/imported.
  const missingByFile = {};
  for (const f of readdirSync(new URL('../src', import.meta.url)).filter(x => x.endsWith('.jsx'))) {
    const code = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    const defined = new Set();
    for (const m of code.matchAll(/import\s+([^;]+?)\s+from\s+['"][^'"]+['"]/g)) {
      const def = m[1].match(/^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/); if (def) defined.add(def[1]);
      const named = m[1].match(/\{([^}]+)\}/);
      if (named) for (const part of named[1].split(',')) { const t = part.trim(); if (t) defined.add((t.split(/\s+as\s+/)[1] || t).trim()); }
      const ns = m[1].match(/\*\s+as\s+([A-Za-z_$][\w$]*)/); if (ns) defined.add(ns[1]);
    }
    for (const m of code.matchAll(/(?:function|class)\s+([A-Z][\w$]*)/g)) defined.add(m[1]);
    for (const m of code.matchAll(/(?:const|let|var)\s+([A-Z][\w$]*)\s*=/g)) defined.add(m[1]);
    for (const m of code.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*([A-Z][\w$]*)/g)) defined.add(m[2]);
    for (const m of code.matchAll(/\(\{\s*([^}]+)\}\)/g))
      for (const part of m[1].split(',')) { const n = part.trim().split(/[:=]/)[0].trim(); if (/^[A-Z]/.test(n)) defined.add(n); }
    for (const m of code.matchAll(/const\s*\{\s*([^}]+)\}\s*=/g))
      for (const part of m[1].split(',')) { const bits = part.trim().split(/\s*:\s*/); const n = (bits[1] || bits[0]).trim(); if (/^[A-Z]/.test(n)) defined.add(n); }
    const used = new Set([...code.matchAll(/<([A-Z][A-Za-z0-9]*)[\s/>]/g)].map(m => m[1]));
    const missing = [...used].filter(n => !defined.has(n));
    if (missing.length) missingByFile[f] = missing;
  }
  const workspaceSrc = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  check('phase-j1: every JSX component on every screen is defined/imported (no white-screen ReferenceError)',
    Object.keys(missingByFile).length === 0
    && /const CameraScan=/.test(workspaceSrc)
    && workspaceSrc.includes('<ViewErrorBoundary key={active}')
    && appSrc.includes('<ViewErrorBoundary'),
    JSON.stringify(missingByFile));
  // Inventory data shape + render math (empty, seeded, search) exactly as the
  // Inventory screen consumes it: arrays it can reduce/filter/map over.
  const invProducts = await req('/api/inventory/products?limit=200', { token: A });
  const invMovements = await req('/api/inventory/movements', { token: A });
  const invWarehouses = await req('/api/inventory/warehouses', { token: A });
  const invSearch = await req('/api/inventory/products?limit=200&q=zzz-no-such-product-zzz', { token: A });
  const invItems = invProducts.data.products;
  const invUnits = Array.isArray(invItems) ? invItems.reduce((n, p) => n + Number(p.on_hand || 0), 0) : NaN;
  const invLow = Array.isArray(invItems) ? invItems.filter(p => Number(p.on_hand || 0) <= Number(p.reorder_point || 0)) : null;
  check('phase-j1: inventory endpoints return render-safe arrays (products/movements/warehouses/search)',
    invProducts.status === 200 && Array.isArray(invItems) && invItems.length > 0
    && invItems.every(p => p.id && typeof p.name === 'string' && Number.isFinite(Number(p.on_hand)))
    && Array.isArray(invMovements.data.movements) && Array.isArray(invWarehouses.data.warehouses)
    && Array.isArray(invSearch.data.products) && invSearch.data.products.length === 0
    && Number.isFinite(invUnits) && Array.isArray(invLow),
    `${invProducts.status}/${invItems?.length}/${invUnits}`);
  check('phase-j1: optimistic helpers survive non-array state (no crash on bad cache shape)',
    cache.optimisticInsert({ items: [] }, { id: 't1' }).length === 1
    && cache.optimisticReplace(null, 'x', { id: 'y' }).length === 0
    && cache.optimisticRemove(undefined, 'x').length === 0);
  // Cashier sees inventory read-only: list works, creating a product is 403.
  const cashierInv = await req('/api/inventory/products?limit=200', { token: iCashier });
  const cashierCreate = await req('/api/inventory/products', { method: 'POST', token: iCashier, body: { name: 'Cashier widget', unit: 'each' } });
  check('phase-j1: cashier inventory view-only (list 200, create 403)',
    cashierInv.status === 200 && Array.isArray(cashierInv.data.products) && cashierCreate.status === 403,
    `${cashierInv.status}/${cashierCreate.status}`);


  // --- Phase K: storefronts, separate link per company/storefront ---
  const kList = await req('/api/storefronts', { token: A });
  const kPrimary = (kList.data.storefronts || []).find(x => x.slug === storeSlug);
  check('phase-k: legacy single slug migrated to primary storefront with /store/ link',
    kList.status === 200 && !!kPrimary && kPrimary.isPrimary && kPrimary.url === `/store/${storeSlug}` && kList.data.canManage === true,
    JSON.stringify(kList.data).slice(0, 250));
  const kProduct = await req('/api/inventory/products', { method: 'POST', token: A,
    body: { name: 'Basmati Rice', category: 'Rice', packSize: '40 kg bag', specification: 'Long grain, aged',
      unit: 'bag', salePrice: 180, openingQuantity: 25 } });
  const kProductId = kProduct.data.product.id;
  const kInventory = await req('/api/inventory/products?limit=200&q=Basmati', { token: A });
  check('phase-k: product pack size + specification saved and listed',
    kInventory.data.products.some(p => p.id === kProductId && p.pack_size === '40 kg bag' && p.specification === 'Long grain, aged'),
    JSON.stringify(kInventory.data).slice(0, 200));
  const kSlug2 = `alpha-wholesale-${stamp}`;
  const kCreate = await req('/api/storefronts', { method: 'POST', token: A, body: {
    name: 'Alpha Wholesale', slug: kSlug2, sectorLabel: 'Wholesale supply', headline: 'Wholesale supply for retailers',
    subcopy: 'Rice and essentials for businesses.', audience: 'Retailers · Restaurants',
    contactWhatsapp: '+966500000000', productMode: 'selected',
    sections: { reachTitle: 'From our city to yours', whyTitle: 'Why Alpha?',
      whyPoints: [{ title: 'Clear specs', text: 'Pack sizes up front.' }],
      partners: ['Client One', 'Client Two'], aboutText: 'Alpha supplies businesses.' },
    products: [{ productId: kProductId, featured: true, sortOrder: 0 }] } });
  const kStore2Id = kCreate.data.storefront?.id;
  check('phase-k: company adds second storefront with separate link',
    kCreate.status === 201 && kCreate.data.storefront.url === `/store/${kSlug2}` && !kCreate.data.storefront.isPrimary,
    JSON.stringify(kCreate.data).slice(0, 250));
  const kPublic = await req(`/api/store/${kSlug2}`);
  check('phase-k: public website payload has sections + only selected products + pack/spec',
    kPublic.status === 200 && kPublic.data.products.length === 1 && kPublic.data.products[0].id === kProductId
    && kPublic.data.products[0].packSize === '40 kg bag' && kPublic.data.products[0].featured === true
    && kPublic.data.store.sections.whyTitle === 'Why Alpha?' && kPublic.data.store.sections.partners.includes('Client One')
    && kPublic.data.store.headline === 'Wholesale supply for retailers' && kPublic.data.store.canonicalSlug === kSlug2,
    JSON.stringify(kPublic.data).slice(0, 300));
  const kUnselected = await req(`/api/store/${kSlug2}/order`, { method: 'POST',
    body: { name: 'Buyer Two', phone: '+966511111111', items: [{ productId, quantity: 1 }] } });
  check('phase-k: ordering an unselected product is rejected', kUnselected.status === 400, kUnselected.status);
  const kHoneypotBefore = (await req('/api/storefront/orders', { token: A })).data.orders.length;
  const kHoneypot = await req(`/api/store/${kSlug2}/order`, { method: 'POST',
    body: { name: 'Spam Bot', phone: '1', website: 'http://spam.example', items: [{ productId: kProductId, quantity: 1 }] } });
  const kHoneypotAfter = (await req('/api/storefront/orders', { token: A })).data.orders.length;
  check('phase-k: honeypot order silently dropped', kHoneypot.status === 201 && kHoneypotAfter === kHoneypotBefore,
    `${kHoneypot.status}/${kHoneypotBefore}->${kHoneypotAfter}`);
  const kOrder = await req(`/api/store/${kSlug2}/order`, { method: 'POST',
    body: { name: 'Retail Buyer', phone: '+966522222222', city: 'Jeddah', items: [{ productId: kProductId, quantity: 3 }] } });
  const kOrdersA = await req('/api/storefront/orders', { token: A });
  check('phase-k: order request tagged with storefront, lands in owning company',
    kOrder.status === 201 && kOrdersA.data.orders.some(o => o.id === kOrder.data.orderId
      && o.storefront_name === 'Alpha Wholesale' && o.city === 'Jeddah'),
    JSON.stringify(kOrder.data).slice(0, 200));
  // Company B gets its own separate link; catalogues never mix.
  const kBProduct = await req('/api/inventory/products', { method: 'POST', token: B,
    body: { name: 'Beta Salt', category: 'Salt', packSize: '25 kg bag', unit: 'bag', salePrice: 40, openingQuantity: 10 } });
  const kSlugB = `beta-store-${stamp}`;
  const kCreateB = await req('/api/storefronts', { method: 'POST', token: B,
    body: { name: 'Beta Store', slug: kSlugB } });
  const kPublicB = await req(`/api/store/${kSlugB}`);
  check('phase-k: second company separate link, only its own products',
    kCreateB.status === 201 && kPublicB.status === 200
    && kPublicB.data.products.some(p => p.id === kBProduct.data.product.id)
    && !kPublicB.data.products.some(p => p.id === kProductId),
    JSON.stringify(kPublicB.data).slice(0, 250));
  const kClash = await req('/api/storefronts', { method: 'POST', token: B, body: { name: 'Copycat', slug: kSlug2 } });
  const kReserved = await req('/api/storefronts', { method: 'POST', token: B, body: { name: 'Reserved', slug: 'admin' } });
  const kCheck = await req(`/api/storefronts/slug-check?slug=${kSlug2}`, { token: B });
  check('phase-k: slug clash + reserved blocked, availability check agrees',
    kClash.status === 409 && kReserved.status === 409 && kCheck.data.available === false && !!kCheck.data.suggestion,
    `${kClash.status}/${kReserved.status}/${JSON.stringify(kCheck.data)}`);
  const kOrderB = await req(`/api/store/${kSlugB}/order`, { method: 'POST',
    body: { name: 'Beta Buyer', phone: '+966533333333', items: [{ productId: kBProduct.data.product.id, quantity: 1 }] } });
  const kOrdersB = await req('/api/storefront/orders', { token: B });
  const kOrdersAAfter = await req('/api/storefront/orders', { token: A });
  check('phase-k: tenant isolation — B order only in B',
    kOrderB.status === 201 && kOrdersB.data.orders.some(o => o.id === kOrderB.data.orderId)
    && !kOrdersAAfter.data.orders.some(o => o.id === kOrderB.data.orderId),
    `${kOrderB.status}/${kOrdersB.data.orders.length}`);
  // Rename keeps the old link as a redirect to the canonical slug.
  const kSlug2b = `alpha-wholesale-new-${stamp}`;
  const kRename = await req(`/api/storefronts/${kStore2Id}`, { method: 'PUT', token: A, body: { slug: kSlug2b } });
  const kOldLink = await req(`/api/store/${kSlug2}`);
  check('phase-k: rename keeps old link redirecting to canonical slug',
    kRename.status === 200 && kOldLink.status === 200 && kOldLink.data.store.canonicalSlug === kSlug2b
    && kOldLink.data.store.redirectedFrom === kSlug2,
    `${kRename.status}/${JSON.stringify(kOldLink.data.store || {}).slice(0, 200)}`);
  const kQr = await req(`/api/storefronts/${kStore2Id}/qr`, { token: A });
  const kOverview = await req('/api/crm/overview', { token: A });
  check('phase-k: QR for link + dashboard primary storefront link',
    kQr.status === 200 && String(kQr.data.qrDataUrl).startsWith('data:image/png')
    && kQr.data.url.endsWith(`/store/${kSlug2b}`)
    && kOverview.data.storefront?.slug === storeSlug,
    `${kQr.status}/${JSON.stringify(kOverview.data.storefront)}`);
  const kSalesList = await req('/api/storefronts', { token: iSales });
  const kSalesCreate = await req('/api/storefronts', { method: 'POST', token: iSales, body: { name: 'Sales Store' } });
  const kCashierList = await req('/api/storefronts', { token: iCashier });
  check('phase-k: role gating — sales view-only, cashier no access, only owner/admin manage',
    kSalesList.status === 200 && kSalesList.data.canManage === false && kSalesCreate.status === 403
    && kCashierList.status === 403,
    `${kSalesList.status}/${kSalesCreate.status}/${kCashierList.status}`);
  await req(`/api/storefronts/${kStore2Id}`, { method: 'PUT', token: A, body: { enabled: false } });
  const kDisabled = await req(`/api/store/${kSlug2b}`);
  const kDeleted = await req(`/api/storefronts/${kStore2Id}`, { method: 'DELETE', token: A });
  const kGone = await req(`/api/store/${kSlug2b}`);
  const kPrimaryStill = await req(`/api/store/${storeSlug}`);
  check('phase-k: disabled + deleted storefront 404, primary link unaffected',
    kDisabled.status === 404 && kDeleted.status === 200 && kGone.status === 404 && kPrimaryStill.status === 200,
    `${kDisabled.status}/${kDeleted.status}/${kGone.status}/${kPrimaryStill.status}`);

  // --- Inventory stock fix (2026-12-29): sale paths + Adjust ---
  // Abdullah's exact journey: opening 80, sell 20, sell 20, adjust to 50.
  const stockOnHand = async (token, id) => {
    const r = await req('/api/inventory/products?limit=200', { token });
    return Number(r.data.products.find(x => x.id === id)?.on_hand);
  };
  const sfProduct = await req('/api/inventory/products', { method: 'POST', token: A,
    body: { name: 'Sarah Golden Basmati 1211', unit: 'each', costPrice: 100, salePrice: 145, openingQuantity: 80 } });
  const sfId = sfProduct.data.product.id;
  const sfPos = await req('/api/pos/sales', { method: 'POST', token: A,
    body: { productId: sfId, method: 'cash', idempotencyKey: `sf-pos-${stamp}`, lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 20, unitPrice: 145 }] } });
  const sfAfterPos = await stockOnHand(A, sfId);
  const sfPosDup = await req('/api/pos/sales', { method: 'POST', token: A,
    body: { productId: sfId, method: 'cash', idempotencyKey: `sf-pos-${stamp}`, lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 20, unitPrice: 145 }] } });
  check('stock-fix: POS sell 20 of 80 -> 60, double-submit does not deduct twice',
    sfPos.status === 201 && sfAfterPos === 60 && sfPosDup.data.sale.id === sfPos.data.sale.id
    && await stockOnHand(A, sfId) === 60,
    `${sfPos.status}/${sfAfterPos}/${sfPosDup.status}`);
  const sfInvoice = await req('/api/invoices', { method: 'POST', token: A,
    body: { idempotencyKey: `sf-inv-${stamp}`, lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 20, unitPrice: 145, productId: sfId }] } });
  const sfInvoiceDup = await req('/api/invoices', { method: 'POST', token: A,
    body: { idempotencyKey: `sf-inv-${stamp}`, lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 20, unitPrice: 145, productId: sfId }] } });
  check('stock-fix: manual invoice sell 20 -> 40 with sale movement, duplicate key safe',
    sfInvoice.status === 201 && sfInvoice.data.invoice.stockDeducted?.[0]?.onHand === 40
    && sfInvoiceDup.data.invoice.id === sfInvoice.data.invoice.id
    && await stockOnHand(A, sfId) === 40,
    `${sfInvoice.status}/${JSON.stringify(sfInvoice.data.invoice?.stockDeducted)}`);
  const sfAdjust = await req('/api/inventory/movements', { method: 'POST', token: A,
    body: { productId: sfId, setToQuantity: 50, note: 'Cycle count correction', idempotencyKey: `sf-adj-${stamp}` } });
  const sfAdjustDup = await req('/api/inventory/movements', { method: 'POST', token: A,
    body: { productId: sfId, setToQuantity: 50, note: 'Cycle count correction', idempotencyKey: `sf-adj-${stamp}` } });
  const sfMoves = await req('/api/inventory/movements', { token: A });
  const sfMine = sfMoves.data.movements.filter(m => m.product_id === sfId);
  check('stock-fix: Adjust set-to 50 -> 50 (was crashing), audit movements for every change',
    sfAdjust.status === 201 && sfAdjust.data.onHand === 50 && sfAdjustDup.data.movement.duplicate === true
    && await stockOnHand(A, sfId) === 50
    && sfMine.some(m => m.kind === 'sale' && Number(m.quantity) === -20 && m.reference === sfInvoice.data.invoice.number)
    && sfMine.some(m => m.kind === 'adjustment' && Number(m.quantity) === 10),
    `${sfAdjust.status}/${JSON.stringify(sfAdjust.data)}/${JSON.stringify(sfMine.map(m => [m.kind, m.quantity, m.reference]))}`);
  const sfDelta = await req('/api/inventory/movements', { method: 'POST', token: A,
    body: { productId: sfId, quantity: -20, note: 'Sold correction' } });
  check('stock-fix: legacy delta adjustment -20 still works (50 -> 30)',
    sfDelta.status === 201 && await stockOnHand(A, sfId) === 30, `${sfDelta.status}`);
  const sfTooMany = await req('/api/invoices', { method: 'POST', token: A,
    body: { lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 999, unitPrice: 145, productId: sfId }] } });
  check('stock-fix: insufficient stock blocks invoice with clear 409, stock untouched',
    sfTooMany.status === 409 && /Not enough stock/.test(sfTooMany.data.error || '')
    && await stockOnHand(A, sfId) === 30,
    `${sfTooMany.status}/${sfTooMany.data.error}`);
  // Quote does not deduct; conversion does.
  const sfQuote = await req('/api/quotes', { method: 'POST', token: A,
    body: { lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 10, unitPrice: 145, productId: sfId }] } });
  const sfQuoteStock = await stockOnHand(A, sfId);
  await req(`/api/quotes/${sfQuote.data.quote.id}/status`, { method: 'PATCH', token: A, body: { status: 'accepted' } });
  const sfConvert = await req(`/api/quotes/${sfQuote.data.quote.id}/convert`, { method: 'POST', token: A, body: {} });
  const sfConvertAgain = await req(`/api/quotes/${sfQuote.data.quote.id}/convert`, { method: 'POST', token: A, body: {} });
  check('stock-fix: quote holds stock, conversion deducts once (30 -> 20)',
    sfQuoteStock === 30 && sfConvert.status === 201 && sfConvertAgain.status === 409
    && await stockOnHand(A, sfId) === 20,
    `${sfQuoteStock}/${sfConvert.status}/${sfConvertAgain.status}`);
  // Credit note (full amount, restock) returns the invoiced quantity.
  const sfCredit = await req(`/api/invoices/${sfInvoice.data.invoice.id}/credit-notes`, { method: 'POST', token: A,
    body: { amount: sfInvoice.data.invoice.total / 100, reason: 'Customer return', apply: true, restock: true } });
  check('stock-fix: credit note restocks product-linked lines (20 -> 40)',
    sfCredit.status === 201 && sfCredit.data.creditNote.restocked?.[0]?.quantity === 20
    && await stockOnHand(A, sfId) === 40,
    `${sfCredit.status}/${JSON.stringify(sfCredit.data.creditNote?.restocked)}`);
  // POS refund (full, restock) returns the POS quantity.
  const sfRefund = await req('/api/pos/refunds', { method: 'POST', token: A,
    body: { invoiceId: sfPos.data.sale.id, amount: sfPos.data.sale.total / 100, method: 'cash', restock: true } });
  check('stock-fix: POS refund restocks product-linked lines (40 -> 60)',
    sfRefund.status === 201 && sfRefund.data.refund.restocked?.[0]?.quantity === 20
    && await stockOnHand(A, sfId) === 60,
    `${sfRefund.status}/${JSON.stringify(sfRefund.data.refund?.restocked)}`);
  // Roles + tenant isolation.
  const sfCashierSale = await req('/api/pos/sales', { method: 'POST', token: iCashier,
    body: { productId: sfId, method: 'cash', lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 5, unitPrice: 145 }] } });
  const sfViewerAdjust = await req('/api/inventory/movements', { method: 'POST', token: iViewer,
    body: { productId: sfId, setToQuantity: 1, note: 'Viewer attempt' } });
  const sfTenantAdjust = await req('/api/inventory/movements', { method: 'POST', token: B,
    body: { productId: sfId, setToQuantity: 1, note: 'Cross tenant attempt' } });
  const sfTenantInvoice = await req('/api/invoices', { method: 'POST', token: B,
    body: { lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 1, unitPrice: 145, productId: sfId }] } });
  check('stock-fix: cashier sale deducts (60 -> 55), viewer + other tenant cannot touch stock',
    sfCashierSale.status === 201 && await stockOnHand(A, sfId) === 55
    && sfViewerAdjust.status === 403 && sfTenantAdjust.status === 404 && sfTenantInvoice.status === 400,
    `${sfCashierSale.status}/${sfViewerAdjust.status}/${sfTenantAdjust.status}/${sfTenantInvoice.status}`);


  // --- Phase L: invoice payment countdown + overdue WhatsApp reminder ---
  const lDb = createClient({ url: `file:${join(dir, 'smoke.db')}` });
  const lSettings = await req('/api/company-settings', { method: 'PUT', token: A, body: {
    paymentCountdownEnabled: true, paymentCountdownValue: 48, paymentCountdownUnit: 'hours',
    paymentAutoWhatsapp: true, paymentRepeatDays: 0, paymentRepeatMax: 0,
    paymentReminderTemplate: 'Hi {customer}, invoice {invoice} balance {amount} {currency} to {company} is overdue by {days_overdue} day(s), due {due_date}.' } });
  check('phase-l: countdown settings save (48 hours, auto-WhatsApp, template)',
    lSettings.status === 200 && lSettings.data.settings.paymentCountdownValue === 48
    && lSettings.data.settings.paymentCountdownUnit === 'hours' && lSettings.data.settings.paymentAutoWhatsapp === true,
    JSON.stringify(lSettings.data.settings).slice(0, 240));
  const lContact = await req('/api/contacts', { method: 'POST', token: A,
    body: { name: 'Countdown Customer', phone: '+966511111111', stage: 'customer' } });
  const lContactId = lContact.data.contact.id;
  const lInvoice = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: lContactId, customerPhone: '+966 5222 22222',
    lines: [{ description: 'Basmati 20 bags', quantity: 1, unitPrice: 100 }] } });
  const lInvId = lInvoice.data.invoice.id;
  const lDeadlineMs = new Date(lInvoice.data.invoice.paymentDeadline).getTime() - Date.now();
  // Contact number changes later — the invoice snapshot must not move.
  await req(`/api/contacts/${lContactId}`, { method: 'PATCH', token: A, body: { phone: '+966533333333' } });
  const lList1 = await req('/api/invoices?limit=200', { token: A });
  const lRow = lList1.data.invoices.find(i => i.id === lInvId);
  check('phase-l: invoice snapshots customer WhatsApp number + 48h deadline',
    lInvoice.status === 201 && lInvoice.data.invoice.customerPhone === '966522222222'
    && lDeadlineMs > 47 * 3600000 && lDeadlineMs <= 48 * 3600000 + 60000
    && lRow.customer_phone === '966522222222' && !!lRow.payment_deadline,
    `${lInvoice.status}/${lInvoice.data.invoice.customerPhone}/${lDeadlineMs}/${JSON.stringify(lRow).slice(0, 200)}`);
  // Expire it: sweep twice, exactly one inbox alert + auto-WhatsApp queued
  // to the snapshotted number (not the edited contact number).
  await lDb.execute({ sql: "UPDATE invoices SET payment_deadline=? WHERE id=?",
    args: [new Date(Date.now() - 86400000).toISOString(), lInvId] });
  const lRem1 = await req('/api/payment-reminders', { token: A });
  const lRem2 = await req('/api/payment-reminders', { token: A });
  const lMine = lRem1.data.reminders.filter(r => r.invoiceId === lInvId);
  const lQueue = await lDb.execute({ sql: "SELECT recipient,body,status FROM delivery_queue WHERE company_id=? AND kind='invoice_payment_reminder' AND reference_id=?", args: [companyA, lInvId] });
  const lNotif = await req('/api/notifications', { token: A });
  const lInbox = await req('/api/inbox', { token: A });
  check('phase-l: expiry creates exactly one inbox alert, auto-WhatsApp queued to invoice number',
    lMine.length === 1 && lRem2.data.reminders.filter(r => r.invoiceId === lInvId).length === 1
    && lMine[0].whatsappStatus === 'queued' && lMine[0].phone === '966522222222'
    && lQueue.rows.length === 1 && lQueue.rows[0].recipient === '966522222222'
    && /Countdown Customer/.test(lQueue.rows[0].body) && /overdue by [12] day/.test(lQueue.rows[0].body)
    && lNotif.data.notifications.some(n => n.kind === 'invoice_overdue')
    && lInbox.data.threads.some(t => /Payment overdue/.test(t.subject || '')),
    `${JSON.stringify(lMine).slice(0, 240)}/${JSON.stringify(lQueue.rows).slice(0, 200)}`);
  // Invoice without a number: inbox alert with Add-number, nothing queued;
  // adding the number then manual send works.
  const lNoPhoneContact = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'No Number Customer', stage: 'customer' } });
  const lNoPhoneInv = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: lNoPhoneContact.data.contact.id, lines: [{ description: 'Salt', quantity: 1, unitPrice: 50 }] } });
  const lNoPhoneId = lNoPhoneInv.data.invoice.id;
  await lDb.execute({ sql: "UPDATE invoices SET payment_deadline=? WHERE id=?",
    args: [new Date(Date.now() - 3600000).toISOString(), lNoPhoneId] });
  const lRem3 = await req('/api/payment-reminders', { token: A });
  const lNoPhoneRem = lRem3.data.reminders.find(r => r.invoiceId === lNoPhoneId);
  const lNoQueue = await lDb.execute({ sql: "SELECT id FROM delivery_queue WHERE reference_id=? AND kind='invoice_payment_reminder'", args: [lNoPhoneId] });
  const lAddNumber = await req(`/api/invoices/${lNoPhoneId}/customer-phone`, { method: 'POST', token: A, body: { phone: '+966544444444' } });
  const lManual = await req(`/api/payment-reminders/${lNoPhoneRem.id}/send-whatsapp`, { method: 'POST', token: A,
    body: { phone: '+966544444444', message: lNoPhoneRem.message } });
  check('phase-l: no number -> inbox alert only; add number + manual send queues WhatsApp',
    lNoPhoneInv.data.invoice.whatsappNumberMissing === true && !!lNoPhoneRem
    && lNoPhoneRem.whatsappStatus === 'no_number' && lNoPhoneRem.hasNumber === false
    && lNoQueue.rows.length === 0 && lAddNumber.status === 200 && lAddNumber.data.customerPhone === '966544444444'
    && lManual.status === 201 && lManual.data.status === 'queued' && lManual.data.phone === '966544444444',
    `${JSON.stringify(lNoPhoneRem).slice(0, 200)}/${lAddNumber.status}/${lManual.status}`);
  // Paid invoice never reminds; partial reminds on the remaining balance.
  const lPaidInv = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: lContactId, customerPhone: '+966522222222', lines: [{ description: 'Paid goods', quantity: 1, unitPrice: 80 }] } });
  await req(`/api/invoices/${lPaidInv.data.invoice.id}/payments`, { method: 'POST', token: A, body: { amount: lPaidInv.data.invoice.total / 100, method: 'cash' } });
  const lPartialInv = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: lContactId, customerPhone: '+966522222222', lines: [{ description: 'Partial goods', quantity: 1, unitPrice: 100 }] } });
  await req(`/api/invoices/${lPartialInv.data.invoice.id}/payments`, { method: 'POST', token: A, body: { amount: 40, method: 'cash' } });
  await lDb.execute({ sql: "UPDATE invoices SET payment_deadline=? WHERE id IN (?,?)",
    args: [new Date(Date.now() - 7200000).toISOString(), lPaidInv.data.invoice.id, lPartialInv.data.invoice.id] });
  const lRem4 = await req('/api/payment-reminders', { token: A });
  const lPartialRem = lRem4.data.reminders.find(r => r.invoiceId === lPartialInv.data.invoice.id);
  check('phase-l: paid invoice no reminder, partial reminds on balance only',
    !lRem4.data.reminders.some(r => r.invoiceId === lPaidInv.data.invoice.id)
    && !!lPartialRem && lPartialRem.balance === lPartialInv.data.invoice.total - 4000,
    `${JSON.stringify(lPartialRem).slice(0, 200)}`);
  // Repeat interval + max count.
  await req('/api/company-settings', { method: 'PUT', token: A, body: { paymentRepeatDays: 1, paymentRepeatMax: 2 } });
  await lDb.execute({ sql: "UPDATE invoice_payment_reminders SET created_at=? WHERE invoice_id=?",
    args: [new Date(Date.now() - 2 * 86400000).toISOString(), lInvId] });
  const lRem5 = await req('/api/payment-reminders', { token: A });
  const lCycles = lRem5.data.reminders.filter(r => r.invoiceId === lInvId);
  await lDb.execute({ sql: "UPDATE invoice_payment_reminders SET created_at=? WHERE invoice_id=?",
    args: [new Date(Date.now() - 2 * 86400000).toISOString(), lInvId] });
  const lRem6 = await req('/api/payment-reminders', { token: A });
  check('phase-l: repeat reminder after interval, stops at max count',
    lCycles.length === 2 && Math.max(...lCycles.map(r => r.cycle)) === 2
    && lRem6.data.reminders.filter(r => r.invoiceId === lInvId).length === 2,
    `${lCycles.length}/${lRem6.data.reminders.filter(r => r.invoiceId === lInvId).length}`);
  await req('/api/company-settings', { method: 'PUT', token: A, body: { paymentRepeatDays: 0, paymentRepeatMax: 0 } });
  // WhatsApp not connected (company C): inbox alert + wa.me fallback.
  await req('/api/company-settings', { method: 'PUT', token: C, body: { paymentCountdownEnabled: true, paymentCountdownValue: 1, paymentCountdownUnit: 'hours', paymentAutoWhatsapp: true } });
  const lCInv = await req('/api/invoices', { method: 'POST', token: C, body: {
    customerPhone: '+966555555555', lines: [{ description: 'Gamma goods', quantity: 1, unitPrice: 10 }] } });
  await lDb.execute({ sql: "UPDATE invoices SET payment_deadline=? WHERE id=?",
    args: [new Date(Date.now() - 3600000).toISOString(), lCInv.data.invoice.id] });
  const lCRem = await req('/api/payment-reminders', { token: C });
  const lCMine = lCRem.data.reminders.find(r => r.invoiceId === lCInv.data.invoice.id);
  const lCManual = await req(`/api/payment-reminders/${lCMine.id}/send-whatsapp`, { method: 'POST', token: C,
    body: { phone: '+966555555555', message: lCMine.message } });
  const lCMark = await req(`/api/payment-reminders/${lCMine.id}/mark-sent`, { method: 'POST', token: C, body: {} });
  check('phase-l: WhatsApp not connected -> wa.me fallback with prefilled message',
    !!lCMine && lCMine.whatsappStatus === 'not_connected' && lCRem.data.whatsappConnected === false
    && lCManual.data.connected === false && /^https:\/\/wa\.me\/966555555555\?text=/.test(lCManual.data.waMeUrl || '')
    && lCMark.data.status === 'sent',
    `${JSON.stringify(lCMine).slice(0, 200)}/${JSON.stringify(lCManual.data).slice(0, 200)}`);
  // Roles + tenant isolation.
  const lViewer = await req('/api/payment-reminders', { token: iViewer });
  const lSales = await req('/api/payment-reminders', { token: iSales });
  const lTenantDismiss = await req(`/api/payment-reminders/${lPartialRem.id}/dismiss`, { method: 'POST', token: B, body: {} });
  const lSalesSettings = await req('/api/company-settings', { method: 'PUT', token: iSales, body: { paymentCountdownValue: 1 } });
  check('phase-l: sales can view/send, viewer blocked, other tenant cannot touch reminders, settings owner/admin only',
    lViewer.status === 403 && lSales.status === 200 && lTenantDismiss.status === 404 && lSalesSettings.status === 403,
    `${lViewer.status}/${lSales.status}/${lTenantDismiss.status}/${lSalesSettings.status}`);


  // --- Phase M: POS unpaid (pay later) + unpaid invoices view ---
  const mProduct = await req('/api/inventory/products', { method: 'POST', token: A, body: {
    name: 'Phase M Rice', unit: 'each', costPrice: 60, salePrice: 100, openingQuantity: 10 } });
  const mProductId = mProduct.data.product.id;
  const mNoCustomer = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: {
    paymentMode: 'unpaid', lines: [{ description: 'Phase M Rice', quantity: 1, unitPrice: 100, productId: mProductId }] } });
  const mDrawer = await req('/api/pos/drawer/open', { method: 'POST', token: iCashier, body: { openingCash: 100 } });
  const mUnpaidBody = { contactId: lContactId, customerPhone: '+966511111111', paymentMode: 'unpaid',
    idempotencyKey: 'phase-m-unpaid-1', lines: [{ description: 'Phase M Rice', quantity: 2, unitPrice: 100, productId: mProductId }] };
  const mUnpaid = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: mUnpaidBody });
  const mUnpaidDup = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: mUnpaidBody });
  const mSale = mUnpaid.data.sale;
  const mStock = await req('/api/inventory/products?limit=200&q=Phase%20M%20Rice', { token: A });
  const mOnHand = Number(mStock.data.products.find(x => x.id === mProductId)?.on_hand);
  check('fix: POS unpaid walk-in (no customer) completes; with customer creates unpaid invoice w/ countdown+phone, stock deducted once, duplicate safe',
    mNoCustomer.status === 201 && mNoCustomer.data.sale.status === 'unpaid'
    && mNoCustomer.data.sale.contactId === null && mNoCustomer.data.sale.balance === mNoCustomer.data.sale.total
    && !!mNoCustomer.data.sale.paymentDeadline
    && mUnpaid.status === 201 && mSale.status === 'unpaid' && mSale.paid === 0
    && mSale.balance === mSale.total && !!mSale.paymentDeadline && mSale.customerPhone === '966511111111'
    && mUnpaidDup.data.sale.id === mSale.id && mOnHand === 7,
    `${mNoCustomer.status}/${mUnpaid.status}/${JSON.stringify(mSale).slice(0, 200)}/onHand=${mOnHand}`);
  const mManual = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: lContactId, customerPhone: '+966511111111', lines: [{ description: 'Manual unpaid goods', quantity: 1, unitPrice: 50 }] } });
  const mList = await req('/api/pos/unpaid-invoices', { token: iCashier });
  const mListed = mList.data.invoices.find(i => i.id === mSale.id);
  const mManualListed = mList.data.invoices.find(i => i.id === mManual.data.invoice.id);
  check('phase-m: POS unpaid list shows counter + manual unpaid with balance/countdown/phone and totals',
    mList.status === 200 && !!mListed && mListed.balance === mSale.total && !!mListed.payment_deadline
    && mListed.hasNumber === true && !!mManualListed && mList.data.count >= 2 && mList.data.totalOutstanding >= mSale.total,
    `${mList.status}/${JSON.stringify(mListed).slice(0, 200)}`);
  const mCollectBody = { amount: 50, method: 'cash', idempotencyKey: 'phase-m-collect-1' };
  const mCollect = await req(`/api/invoices/${mSale.id}/payments`, { method: 'POST', token: iCashier, body: mCollectBody });
  const mCollectDup = await req(`/api/invoices/${mSale.id}/payments`, { method: 'POST', token: iCashier, body: mCollectBody });
  const mDrawerClose = await req(`/api/pos/drawer/${mDrawer.data.session.id}/close`, { method: 'POST', token: iCashier, body: { countedCash: 150 } });
  check('phase-m: collect partial reduces balance (duplicate safe); drawer only got collected cash, not unpaid total',
    mCollect.status === 201 && mCollect.data.status === 'partial' && mCollect.data.balance === mSale.total - 5000
    && mCollectDup.data.duplicate === true && mCollectDup.data.balance === mSale.total - 5000
    && mDrawerClose.data.session.expectedCash === 15000 && mDrawerClose.data.session.variance === 0,
    `${JSON.stringify(mCollect.data)}/${JSON.stringify(mDrawerClose.data)}`);
  const mCollectRest = await req(`/api/invoices/${mSale.id}/payments`, { method: 'POST', token: iCashier,
    body: { amount: (mSale.total - 5000) / 100, method: 'bank' } });
  const mListAfter = await req('/api/pos/unpaid-invoices', { token: iCashier });
  check('phase-m: collecting the rest marks paid and leaves the unpaid list',
    mCollectRest.data.status === 'paid' && mCollectRest.data.balance === 0
    && !mListAfter.data.invoices.some(i => i.id === mSale.id),
    `${JSON.stringify(mCollectRest.data)}`);
  const mPartial = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: {
    contactId: lContactId, customerPhone: '+966511111111', paymentMode: 'partial', paidAmount: 46, method: 'cash',
    lines: [{ description: 'Phase M Rice', quantity: 1, unitPrice: 100, productId: mProductId }] } });
  const mPartialBad = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: {
    contactId: lContactId, paymentMode: 'partial', paidAmount: 9999, method: 'cash',
    lines: [{ description: 'Phase M Rice', quantity: 1, unitPrice: 100, productId: mProductId }] } });
  check('phase-m: POS partial sale records paid part + unpaid balance; overpayment rejected',
    mPartial.status === 201 && mPartial.data.sale.status === 'partial' && mPartial.data.sale.paid === 4600
    && mPartial.data.sale.balance === mPartial.data.sale.total - 4600 && mPartialBad.status === 400,
    `${mPartial.status}/${JSON.stringify(mPartial.data.sale).slice(0, 200)}/${mPartialBad.status}`);
  await lDb.execute({ sql: 'UPDATE invoices SET payment_deadline=? WHERE id=?',
    args: [new Date(Date.now() - 3600000).toISOString(), mManual.data.invoice.id] });
  const mOverdue = await req('/api/pos/unpaid-invoices?overdue=1', { token: iCashier });
  const mRemind = await req(`/api/invoices/${mManual.data.invoice.id}/whatsapp-reminder`, { method: 'POST', token: iCashier, body: {} });
  const mInvFilter = await req('/api/invoices?status=unpaid&limit=200', { token: A });
  check('phase-m: overdue filter + WhatsApp reminder from unpaid list; invoices unpaid filter/count',
    mOverdue.data.invoices.some(i => i.id === mManual.data.invoice.id && i.overdue === true)
    && mRemind.status === 201 && mRemind.data.status === 'queued' && mRemind.data.phone === '966511111111'
    && mInvFilter.data.invoices.every(i => Number(i.total) - Number(i.paid) - Number(i.credited || 0) > 0)
    && mInvFilter.data.unpaidCount >= 1,
    `${mOverdue.data.invoices.length}/${mRemind.status}/${JSON.stringify(mRemind.data).slice(0, 160)}/${mInvFilter.data.unpaidCount}`);
  const mViewer = await req('/api/pos/unpaid-invoices', { token: iViewer });
  const mTenantList = await req('/api/pos/unpaid-invoices', { token: B });
  const mTenantCollect = await req(`/api/invoices/${mManual.data.invoice.id}/payments`, { method: 'POST', token: B, body: { amount: 1, method: 'cash' } });
  check('phase-m: viewer blocked, other tenant cannot see or collect these unpaid invoices',
    mViewer.status === 403 && !mTenantList.data.invoices.some(i => i.id === mManual.data.invoice.id)
    && mTenantCollect.status === 404,
    `${mViewer.status}/${mTenantCollect.status}`);


  // --- Phase M1: Paid / Pending section everywhere ---
  await req('/api/company-settings', { method: 'PUT', token: A, body: { zatcaEnabled: false, taxRateBps: 0 } });
  const m1Contact = await req('/api/contacts', { method: 'POST', token: A, body: {
    name: 'Paid Pending Customer', stage: 'customer', phone: '+966533333333' } });
  const m1ContactId = m1Contact.data.contact.id;
  const m1Inv = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: m1ContactId, customerPhone: '+966533333333',
    lines: [{ description: 'Paid pending goods', quantity: 1, unitPrice: 1000 }] } });
  const m1Id = m1Inv.data.invoice.id;
  const m1Pay400 = await req(`/api/invoices/${m1Id}/payments`, { method: 'POST', token: A, body: {
    amount: 400, method: 'bank', reference: 'TRX-400', note: 'First instalment',
    paymentDate: new Date().toISOString().slice(0, 10), idempotencyKey: 'phase-m1-pay-400' } });
  const m1Overpay = await req(`/api/invoices/${m1Id}/payments`, { method: 'POST', token: A, body: {
    amount: 601, method: 'cash' } });
  const m1Detail1 = await req(`/api/invoices/${m1Id}`, { token: A });
  const m1Sum1 = m1Detail1.data.invoice.paymentSummary;
  const m1Hist1 = m1Detail1.data.invoice.paymentHistory;
  check('phase-m1: invoice 1000, pay 400 -> Paid 400 Pending 600, history+progress, overpay blocked',
    m1Inv.data.invoice.total === 100000 && m1Pay400.status === 201
    && m1Pay400.data.paid === 40000 && m1Pay400.data.pending === 60000
    && m1Overpay.status === 400
    && m1Sum1.total === 100000 && m1Sum1.paidSoFar === 40000 && m1Sum1.pending === 60000
    && m1Sum1.percentPaid === 40 && m1Sum1.status === 'partial'
    && m1Detail1.data.invoice.status === 'partial'
    && m1Hist1.length === 1 && m1Hist1[0].amount === 40000 && m1Hist1[0].method === 'bank'
    && m1Hist1[0].reference === 'TRX-400' && m1Hist1[0].note === 'First instalment'
    && !!m1Hist1[0].receivedBy && m1Hist1[0].pendingAfter === 60000,
    `${JSON.stringify(m1Sum1)}/${JSON.stringify(m1Hist1).slice(0, 240)}/${m1Overpay.status}`);
  const m1List = await req('/api/invoices?status=unpaid&limit=200', { token: A });
  const m1Listed = m1List.data.invoices.find(i => i.id === m1Id);
  const m1PosList = await req('/api/pos/unpaid-invoices', { token: iCashier });
  const m1PosListed = m1PosList.data.invoices.find(i => i.id === m1Id);
  const m1Overview = await req('/api/crm/overview', { token: A });
  const m1PortalLink = await req('/api/portal/links', { method: 'POST', token: A, body: { contactId: m1ContactId } });
  const m1PortalToken = new URL('http://x' + m1PortalLink.data.portalUrl).searchParams.get('portal');
  const m1Portal = await req(`/api/portal/${m1PortalToken}`);
  const m1PortalInv = m1Portal.data.invoices.find(i => i.id === m1Id);
  const m1Pdf = await raw(`/api/invoices/${m1Id}/pdf`, A);
  check('phase-m1: lists/POS/portal show Paid+Pending; overview pending+collections; PDF generated',
    !!m1Listed && m1Listed.paid === 40000 && m1Listed.pending === 60000
    && m1Listed.paymentSummary.percentPaid === 40
    && !!m1PosListed && m1PosListed.paid === 40000 && m1PosListed.pending === 60000
    && m1Overview.data.invoiceTotals.pending >= 60000
    && m1Overview.data.invoiceTotals.collectionsToday >= 40000
    && !!m1PortalInv && m1PortalInv.paymentSummary.paidSoFar === 40000
    && m1PortalInv.paymentSummary.pending === 60000
    && m1Pdf.status === 200 && m1Pdf.buf.subarray(0, 4).toString() === '%PDF'
    && m1Pdf.buf.toString('latin1').includes('Pending balance'),
    `${JSON.stringify(m1Listed?.paymentSummary)}/${JSON.stringify(m1Overview.data.invoiceTotals)}/${m1Pdf.status}`);
  // Drift proof: corrupt denormalized columns; derived summary must not move.
  await lDb.execute({ sql: 'UPDATE invoices SET paid=999999, credited=888888, status=? WHERE id=?', args: ['paid', m1Id] });
  const m1Drift = await req(`/api/invoices/${m1Id}`, { token: A });
  const m1DriftList = await req('/api/invoices?status=unpaid&limit=200', { token: A });
  check('phase-m1: Paid/Pending derived from payments (denormalized drift cannot hide pending)',
    m1Drift.data.invoice.paymentSummary.paidSoFar === 40000
    && m1Drift.data.invoice.paymentSummary.pending === 60000
    && m1Drift.data.invoice.status === 'partial'
    && m1DriftList.data.invoices.some(i => i.id === m1Id),
    JSON.stringify(m1Drift.data.invoice.paymentSummary));
  const m1Pay600 = await req(`/api/invoices/${m1Id}/payments`, { method: 'POST', token: A, body: {
    amount: 600, method: 'cash', note: 'Final instalment' } });
  const m1Detail2 = await req(`/api/invoices/${m1Id}`, { token: A });
  check('phase-m1: pay remaining 600 -> Paid 1000 Pending 0 Paid in full, running history',
    m1Pay600.status === 201 && m1Pay600.data.pending === 0 && m1Pay600.data.status === 'paid'
    && m1Detail2.data.invoice.paymentSummary.paidSoFar === 100000
    && m1Detail2.data.invoice.paymentSummary.pending === 0
    && m1Detail2.data.invoice.paymentSummary.percentPaid === 100
    && m1Detail2.data.invoice.paymentHistory.length === 2
    && m1Detail2.data.invoice.paymentHistory[0].pendingAfter === 60000
    && m1Detail2.data.invoice.paymentHistory[1].pendingAfter === 0,
    `${JSON.stringify(m1Detail2.data.invoice.paymentSummary)}/${JSON.stringify(m1Detail2.data.invoice.paymentHistory).slice(0, 240)}`);
  // POS partial + receipt payload + refund adjusts Paid/Pending + history.
  const m1Pos = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: {
    contactId: m1ContactId, customerPhone: '+966533333333', paymentMode: 'partial',
    paidAmount: 40, method: 'cash',
    lines: [{ description: 'Phase M Rice', quantity: 1, unitPrice: 100, productId: mProductId }] } });
  const m1Receipt = await req(`/api/pos/sales/${m1Pos.data.sale.id}/receipt`, { token: A });
  const m1Refund = await req('/api/pos/refunds', { method: 'POST', token: iCashier, body: {
    invoiceId: m1Pos.data.sale.id, amount: 10, method: 'cash', reason: 'Returned part' } });
  const m1PosDetail = await req(`/api/invoices/${m1Pos.data.sale.id}`, { token: A });
  check('phase-m1: POS partial Paid 40 Pending 60 on sale+receipt; refund -> Paid 30 Pending 70 in history',
    m1Pos.status === 201 && m1Pos.data.sale.paid === 4000 && m1Pos.data.sale.pending === 6000
    && m1Receipt.data.receipt.paymentSummary.paidSoFar === 4000
    && m1Receipt.data.receipt.paymentSummary.pending === 6000
    && m1Refund.status === 201 && m1Refund.data.refund.paid === 3000
    && m1Refund.data.refund.pending === 7000
    && m1PosDetail.data.invoice.paymentSummary.paidSoFar === 3000
    && m1PosDetail.data.invoice.paymentSummary.pending === 7000
    && m1PosDetail.data.invoice.paymentHistory.some(h => h.type === 'refund' && h.pendingAfter === 7000),
    `${JSON.stringify(m1Pos.data.sale).slice(0, 200)}/${JSON.stringify(m1Refund.data)}/${JSON.stringify(m1PosDetail.data.invoice.paymentSummary)}`);
  // Credit note reduces pending without cash; reminder amount = pending.
  const m1Credit = await req(`/api/invoices/${m1Pos.data.sale.id}/credit-notes`, { method: 'POST', token: A, body: {
    amount: 20, reason: 'Goodwill credit' } });
  const m1Remind = await req(`/api/invoices/${m1Pos.data.sale.id}/whatsapp-reminder`, { method: 'POST', token: A, body: {} });
  const m1FinalDetail = await req(`/api/invoices/${m1Pos.data.sale.id}`, { token: A });
  check('phase-m1: credit note -> Paid 30 Credit 20 Pending 50; WhatsApp reminder asks pending only',
    m1Credit.status === 201 && m1Credit.data.creditNote.pending === 5000
    && m1FinalDetail.data.invoice.paymentSummary.paidSoFar === 3000
    && m1FinalDetail.data.invoice.paymentSummary.credited === 2000
    && m1FinalDetail.data.invoice.paymentSummary.pending === 5000
    && m1FinalDetail.data.invoice.paymentHistory.some(h => h.type === 'credit_note' && h.pendingAfter === 5000)
    && m1Remind.status === 201 && m1Remind.data.paid === 3000 && m1Remind.data.pending === 5000
    && /50\.00/.test(m1Remind.data.message || '') && !/100\.00|70\.00/.test(m1Remind.data.message || ''),
    `${JSON.stringify(m1Credit.data)}/${JSON.stringify(m1FinalDetail.data.invoice.paymentSummary)}/${m1Remind.data.message}`);

  // --- Fix 2026-12-29: partial/unpaid allowed for all, no customer check ---
  const wPartial = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: {
    paymentMode: 'partial', paidAmount: 25, method: 'cash',
    lines: [{ description: 'Phase M Rice', quantity: 1, unitPrice: 100, productId: mProductId }] } });
  const wList = await req('/api/pos/unpaid-invoices', { token: iCashier });
  const wPartialListed = wList.data.invoices.find(i => i.id === wPartial.data.sale?.id);
  const wWalkInListed = wList.data.invoices.find(i => i.id === mNoCustomer.data.sale.id);
  check('fix: POS partial sale with NO customer -> Paid 25 Pending 75, listed as walk-in with Add-number state',
    wPartial.status === 201 && wPartial.data.sale.status === 'partial'
    && wPartial.data.sale.contactId === null && wPartial.data.sale.paid === 2500
    && wPartial.data.sale.pending === 7500 && !!wPartial.data.sale.paymentDeadline
    && !!wPartialListed && !wPartialListed.contact_name && wPartialListed.hasNumber === false
    && wPartialListed.pending === 7500 && !!wWalkInListed && !wWalkInListed.contact_name,
    `${wPartial.status}/${JSON.stringify(wPartial.data.sale).slice(0, 200)}/${JSON.stringify(wPartialListed).slice(0, 160)}`);
  const wCollect = await req(`/api/invoices/${mNoCustomer.data.sale.id}/payments`, { method: 'POST', token: iCashier,
    body: { amount: mNoCustomer.data.sale.total / 100, method: 'cash' } });
  const wListAfter = await req('/api/pos/unpaid-invoices', { token: iCashier });
  check('fix: walk-in unpaid invoice collect full without customer -> paid, leaves unpaid list',
    wCollect.status === 201 && wCollect.data.status === 'paid' && wCollect.data.pending === 0
    && !wListAfter.data.invoices.some(i => i.id === mNoCustomer.data.sale.id),
    `${wCollect.status}/${JSON.stringify(wCollect.data)}`);
  const wManual = await req('/api/invoices', { method: 'POST', token: A, body: {
    lines: [{ description: 'Walk-in manual unpaid', quantity: 1, unitPrice: 60 }] } });
  const wManualList = await req('/api/pos/unpaid-invoices', { token: iCashier });
  const wManualListed = wManualList.data.invoices.find(i => i.id === wManual.data.invoice?.id);
  check('fix: manual unpaid invoice with NO customer allowed and listed walk-in',
    wManual.status === 201 && wManual.data.invoice.contactId === null
    && wManual.data.invoice.status === 'unpaid' && !!wManualListed
    && !wManualListed.contact_name && wManualListed.pending === 6000
    && wManualListed.hasNumber === false,
    `${wManual.status}/${JSON.stringify(wManual.data.invoice).slice(0, 200)}`);
  await lDb.execute({ sql: 'UPDATE invoices SET payment_deadline=? WHERE id=?',
    args: [new Date(Date.now() - 3600000).toISOString(), wManual.data.invoice.id] });
  const wReminders = await req('/api/payment-reminders', { token: A });
  const wReminder = (wReminders.data.reminders || []).find(r => r.invoiceId === wManual.data.invoice.id);
  check('fix: overdue walk-in invoice -> inbox reminder labelled Walk-in customer, no auto WhatsApp (no_number)',
    !!wReminder && wReminder.customerName === 'Walk-in customer'
    && wReminder.whatsappStatus === 'no_number' && wReminder.hasNumber === false
    && wReminder.pending === 6000,
    JSON.stringify(wReminder).slice(0, 240));

  // --- Phase N: overview graphs (real data, role-scoped, tenant-isolated) ---
  const nGraphs = await req('/api/crm/overview/graphs?days=30', { token: A });
  const nTrendSum = (nGraphs.data.trend || []).reduce((s, r) => s + r.sales, 0);
  check('phase-n: graphs endpoint returns 30-day trend matching totals, invoice status, top lists, inventory',
    nGraphs.status === 200 && nGraphs.data.days === 30 && nGraphs.data.trend.length === 30
    && nTrendSum === nGraphs.data.totals.sales && nGraphs.data.totals.sales > 0
    && nGraphs.data.totals.collected > 0
    && nGraphs.data.invoiceStatus.paid + nGraphs.data.invoiceStatus.partial + nGraphs.data.invoiceStatus.unpaid > 0
    && nGraphs.data.invoiceStatus.pendingTotal > 0 && nGraphs.data.invoiceStatus.overdue >= 1
    && Array.isArray(nGraphs.data.topProducts) && nGraphs.data.topProducts.length > 0
    && Array.isArray(nGraphs.data.topCustomers) && nGraphs.data.topCustomers.length > 0
    && nGraphs.data.inventory.products > 0 && Array.isArray(nGraphs.data.pipeline),
    `${nGraphs.status}/${JSON.stringify(nGraphs.data.totals)}/${JSON.stringify(nGraphs.data.invoiceStatus)}`);
  const n7 = await req('/api/crm/overview/graphs?days=7', { token: A });
  const nBad = await req('/api/crm/overview/graphs?days=999', { token: A });
  check('phase-n: period selector 7 days honoured, invalid period falls back to 30',
    n7.data.days === 7 && n7.data.trend.length === 7 && nBad.data.days === 30 && nBad.data.trend.length === 30,
    `${n7.data.days}/${n7.data.trend?.length}/${nBad.data.days}`);
  const nViewer = await req('/api/crm/overview/graphs?days=30', { token: iViewer });
  check('phase-n: viewer graphs are role-scoped (no expenses data leaks)',
    nViewer.status === 200 && nViewer.data.canExpenses === false
    && nViewer.data.totals.expenses === 0
    && nViewer.data.trend.every(r => r.expenses === 0)
    && !!nViewer.data.invoiceStatus,
    `${nViewer.status}/${nViewer.data.canExpenses}/${nViewer.data.totals?.expenses}`);
  const nTenantB = await req('/api/crm/overview/graphs?days=30', { token: B });
  check('phase-n: other tenant graphs contain none of company A totals',
    nTenantB.status === 200
    && nTenantB.data.invoiceStatus.invoicedTotal < nGraphs.data.invoiceStatus.invoicedTotal
    && nTenantB.data.totals.sales !== nGraphs.data.totals.sales,
    `${nTenantB.data.invoiceStatus?.invoicedTotal} vs ${nGraphs.data.invoiceStatus.invoicedTotal}`);

  // --- Phase O: instant login bootstrap + throttled reminder sweep ---
  const oLogin = await req('/api/auth/login', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'smoke-password-2' } });
  check('phase-o: login bootstrap carries settings + overview KPIs + unread in ONE response',
    oLogin.status === 200 && !!oLogin.data.bootstrap?.settings?.currencyCode
    && !!oLogin.data.bootstrap?.overview?.invoiceTotals
    && oLogin.data.bootstrap.overview.invoiceTotals.pending > 0
    && typeof oLogin.data.bootstrap.unreadNotifications === 'number'
    && oLogin.data.bootstrap.modules.length === 24,
    JSON.stringify(Object.keys(oLogin.data.bootstrap || {})));
  const oOverview = await req('/api/crm/overview', { token: A });
  check('phase-o: bootstrap overview matches /api/crm/overview pending total',
    oOverview.status === 200
    && oLogin.data.bootstrap.overview.invoiceTotals.pending === oOverview.data.invoiceTotals.pending,
    `${oLogin.data.bootstrap?.overview?.invoiceTotals?.pending} vs ${oOverview.data.invoiceTotals?.pending}`);
  const oMe = await req('/api/auth/me', { token: A });
  check('phase-o: session restore bootstrap also carries settings + overview',
    oMe.status === 200 && !!oMe.data.bootstrap?.settings && !!oMe.data.bootstrap?.overview,
    JSON.stringify(Object.keys(oMe.data.bootstrap || {})));
  const oSwitch = await req('/api/workspaces/switch', { method: 'POST', token: A, body: { companyId: a.data.user.companyId } });
  check('phase-o: workspace switch returns bootstrap (no follow-up fetches needed)',
    oSwitch.status === 200 && !!oSwitch.data.bootstrap?.settings && !!oSwitch.data.bootstrap?.overview
    && oSwitch.data.bootstrap.workspaces.length >= 1,
    `${oSwitch.status}/${JSON.stringify(Object.keys(oSwitch.data.bootstrap || {}))}`);
  const oTenant = await req('/api/auth/login', { method: 'POST', body: { email: `owner-b-${stamp}@example.test`, password: 'smoke-password-1' } }).catch(() => null);
  check('phase-o: other tenant bootstrap overview does not leak company A pending',
    !oTenant || oTenant.status !== 200
    || oTenant.data.bootstrap.overview.invoiceTotals.pending !== oLogin.data.bootstrap.overview.invoiceTotals.pending,
    `${oTenant?.status}/${oTenant?.data?.bootstrap?.overview?.invoiceTotals?.pending}`);
  const oInv1 = await req('/api/invoices?limit=5', { token: A });
  const oInv2 = await req('/api/invoices?limit=5', { token: A });
  check('phase-o: repeat invoices list works with throttled sweep (no duplicate reminders)',
    oInv1.status === 200 && oInv2.status === 200
    && oInv1.data.unpaidCount === oInv2.data.unpaidCount,
    `${oInv1.status}/${oInv2.status}/${oInv1.data.unpaidCount}/${oInv2.data.unpaidCount}`);

  // --- Phase O mobile: CSS/meta audit (visual check is Abdullah's phone) ---
  const oCss = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const oHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  check('phase-o mobile: viewport-fit=cover + no-horizontal-scroll + safe-area rules present',
    oHtml.includes('viewport-fit=cover') && oCss.includes('overflow-x:clip')
    && oCss.includes('env(safe-area-inset-bottom)') && oCss.includes('@media (max-width:430px)'),
    'css/meta audit');
  check('phase-o mobile: 16px inputs, 44px tap targets, bottom-sheet modal, sticky POS actions',
    oCss.includes('input,select,textarea{font-size:16px!important}')
    && oCss.includes('.row-action{padding:10px 14px')
    && oCss.includes('border-radius:22px 22px 0 0')
    && oCss.includes('.modal-actions{position:sticky')
    && oCss.includes('.pos-pay-mode{flex:1 1 28%'),
    'css audit');
  check('phase-o mobile: graphs/chips wrap, tables contained, touch motion off',
    oCss.includes('.countdown-chip{white-space:normal')
    && oCss.includes('.graph-tooltip{max-width:78vw')
    && oCss.includes('.records-table td:first-child')
    && oCss.includes('@media (hover:none)'),
    'css audit');

  // --- Blank-page-on-reload guard (2026-12-29): app must never blank ---
  const bHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const bMain = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  const bCache = readFileSync(new URL('../src/cache.js', import.meta.url), 'utf8');
  const bVercel = readFileSync(new URL('../vercel.json', import.meta.url), 'utf8');
  check('blank-guard: boot fallback + watchdog in index.html (never empty root)',
    bHtml.includes('boot-fallback') && bHtml.includes('fieldnote-boot-retry') && bHtml.includes('Reset'),
    'index audit');
  check('blank-guard: top-level RootErrorBoundary wraps App in main.jsx',
    bMain.includes('RootErrorBoundary') && bMain.includes('<App />'),
    'main audit');
  check('blank-guard: shell cache versioned + shape-validated, storage guarded',
    bCache.includes('SHELL_VERSION') && bCache.includes('validShell') && bCache.includes('storageGet'),
    'cache audit');
  check('blank-guard: index.html served no-store (no stale chunk pointers)',
    bVercel.includes('no-store') && bVercel.includes('/index.html'),
    'vercel audit');
  const { validShell } = await import('../src/cache.js');
  check('blank-guard: old/corrupt shell shapes are discarded, valid shell kept',
    validShell({ user: { id: 'u', companyId: 'c' } }) === null
    && validShell({ v: 2, user: 'nope' }) === null
    && validShell({ v: 2, bootstrap: { modules: {} } }) === null
    && validShell({ v: 2, user: { id: 'u', companyId: 'c' }, bootstrap: { modules: [], overview: {} } }) !== null,
    'validShell unit');

  // --- Phase P: logged-in live-test defects (2026-12-29) ---
  // Root cause of session loss + zero reports + empty team/storefront was a
  // 304 surfacing to fetch() in the Android WebView on revalidation.
  for (const path of ['/api/auth/me', '/api/reports/financial', '/api/storefronts', '/api/team']) {
    const first = await fetch(base + path, { headers: { Authorization: `Bearer ${A}` } });
    const et = first.headers.get('etag'); await first.text();
    const second = await fetch(base + path, { headers: { Authorization: `Bearer ${A}`, 'If-None-Match': et || '"stale"' } });
    const body = await second.text();
    check(`phase-p: ${path} revalidation returns fresh 200 JSON, never 304`,
      second.status === 200 && (second.headers.get('cache-control') || '').includes('no-store') && body.length > 2,
      `${second.status}/${second.headers.get('cache-control')}`);
  }
  const pMe1 = await req('/api/auth/me', { token: A });
  const pMe2 = await req('/api/auth/me', { token: A });
  check('phase-p: session survives repeated reload restores',
    pMe1.status === 200 && pMe2.status === 200 && pMe2.data.user.companyId === companyA,
    `${pMe1.status}/${pMe2.status}`);
  const pFin = await req('/api/reports/financial', { token: A });
  const pStmt = await req('/api/reports/statements?from=2026-01-01&to=2026-12-31', { token: A });
  check('phase-p: reports reflect sales (non-zero, trial balance balanced)',
    pFin.data.balanced === true && pFin.data.totals.debits > 0
    && pStmt.data.profitLoss.revenue > 0 && pStmt.data.balanceSheet.balanced === true,
    JSON.stringify({ fin: pFin.data.totals, pl: pStmt.data.profitLoss }).slice(0, 250));
  const pStore = await req('/api/storefronts', { token: A });
  check('phase-p: owner canManage storefronts (add button path)',
    pStore.status === 200 && pStore.data.canManage === true, JSON.stringify(pStore.data).slice(0, 200));
  const pTeam = await req('/api/team', { token: A });
  check('phase-p: team list includes owner + staff logins',
    pTeam.data.members?.some(m => m.role === 'owner') && pTeam.data.members.length >= 2,
    JSON.stringify(pTeam.data.members?.map(m => m.role)));
  const pRepair1 = await req('/api/accounting/repair-journals', { method: 'POST', token: A, body: {} });
  const pRepair2 = await req('/api/accounting/repair-journals', { method: 'POST', token: A, body: {} });
  check('phase-p: journal repair idempotent (second run creates none)',
    pRepair1.status === 200 && pRepair2.data.created === 0,
    `${JSON.stringify(pRepair1.data)}/${JSON.stringify(pRepair2.data)}`);
  const pSrc = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const pApp = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  const pCss2 = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  check('phase-p: currency labels use company currency, no USD/dollar wording',
    !pSrc.includes('(USD)') && !pSrc.includes('CircleDollarSign') && pSrc.includes('settings?.currencyCode'),
    'currency audit');
  check('phase-p: money text wraps (no Pending truncation) + skeleton loading',
    pCss2.includes('.record-main small{white-space:normal') && pCss2.includes('.list-skeleton')
    && pSrc.includes('list-skeleton') && !pSrc.includes('Loading your workspace'),
    'css audit');
  check('phase-p: session restore only ends on 401, retries transient failures',
    pApp.includes("r.status===401") && pApp.includes("cache:'no-store'") && pApp.includes('attempt<2'),
    'app audit');
  check('phase-p: invoice detail opens instantly with loading state, then hydrates',
    pSrc.includes('_loading:true') && pSrc.includes('prefetchView'),
    'workspace audit');

  let rateLimited = false;
  for (let i = 0; i < 40; i++) { const r = await req('/api/auth/login', { method: 'POST', body: { email: 'nobody@example.test', password: 'wrong-password' } }); if (r.status === 429) { rateLimited = true; break; } }
  check('auth rate limiting returns 429', rateLimited, 'no 429 within 40 attempts');

} catch (e) {
  check('smoke run completed without exception', false, e.message + '\n' + serverLog.slice(-3000));
} finally {
  server.kill('SIGTERM');
  mock.close();
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map(f => f.name).join(' | ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
