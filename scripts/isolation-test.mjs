// Tenant-isolation test (Phase 1 company-data-leak fix).
//
// Scenario that leaked in retest: ONE user owns Company A (with products,
// paid invoices -> commissions leaderboard, USD currency), then creates
// Company B. Company B must see NONE of A's data in any module list,
// detail, report or leaderboard, must not read/mutate A records by ID,
// and must default to SAR. A second, unrelated user (Company C) is
// spot-checked too. Static checks pin the client-side half of the leak:
// the workspace must remount per company scope (no stale state paint),
// a missing bootstrap must never keep the previous company's bootstrap,
// and no currency fallback may default to USD.
//
// Spawns the API against an isolated temp SQLite DB. No real data.
// Usage: node scripts/isolation-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 4900 + Math.floor(Math.random() * 400);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-iso-'));
const stamp = Date.now().toString(36);
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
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
  return { status: r.status, data, text };
}

const server = spawn('node', ['server/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env, PORT: String(port),
    JWT_SECRET: 'isolation-throwaway-secret-0123456789abcdef',
    TURSO_DATABASE_URL: `file:${join(dir, 'iso.db')}`, TURSO_AUTH_TOKEN: '',
    APP_ORIGIN: 'http://localhost:5173', NODE_ENV: 'test',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'isolation-throwaway-encryption-key-0123',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

const M = 'ISOA'; // marker in every Company A record name
const ids = {};   // seeded Company A record ids by module
let seedFailures = [];
async function seed(key, path, body, pick, token) {
  const r = await req(path, { method: 'POST', token, body });
  const id = r.data && pick(r.data);
  if ((r.status === 200 || r.status === 201) && id) { ids[key] = id; return r; }
  seedFailures.push(`${key}:${r.status}:${JSON.stringify(r.data).slice(0, 160)}`);
  return r;
}

try {
  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }

  // ---- Company A: signup, USD currency, seed every module ----
  const a = await req('/api/auth/signup', { method: 'POST', body: { email: `iso-a-${stamp}@example.test`, password: 'iso-password-1', name: 'Iso Owner', companyName: `${M} Company` } });
  check('setup: signup company A', a.status === 201 && a.data.token, JSON.stringify(a.data).slice(0, 200));
  const A = a.data.token, companyA = a.data.user.companyId, userA = a.data.user.id;
  check('currency: signup company defaults to SAR', a.data.bootstrap?.settings?.currencyCode === 'SAR', JSON.stringify(a.data.bootstrap?.settings));
  await req('/api/company-settings', { method: 'PUT', token: A, body: { currencyCode: 'USD', currencySymbol: '$', zatcaEnabled: false } });

  await seed('branch', '/api/branches', { name: `${M} Branch` }, d => d.branch?.id, A);
  await seed('contact', '/api/contacts', { name: `${M} Customer`, email: 'isoa@example.test', phone: '+966500000001', stage: 'customer' }, d => d.contact?.id, A);
  await seed('opportunity', '/api/opportunities', { title: `${M} Deal`, contactId: ids.contact, amount: 5000, stage: 'lead' }, d => d.opportunity?.id, A);
  await seed('followUp', '/api/follow-ups', { contactId: ids.contact, title: `${M} Call`, dueOn: '2027-01-05' }, d => d.followUp?.id, A);
  await seed('thread', '/api/inbox/threads', { contactId: ids.contact, subject: `${M} Hello`, body: 'note' }, d => d.thread?.id, A);
  await seed('product', '/api/inventory/products', { name: `${M} Widget`, sku: `${M}-SKU`, barcode: `${M}-BC`, costPrice: 10, salePrice: 25, reorderPoint: 2, openingQuantity: 10 }, d => d.product?.id, A);
  await seed('product2', '/api/inventory/products', { name: `${M} Gadget`, sku: `${M}-SKU2`, costPrice: 6, salePrice: 40, openingQuantity: 0 }, d => d.product?.id, A);
  await seed('supplier', '/api/suppliers', { name: `${M} Supplies`, email: 'isoa-sup@example.test' }, d => d.supplier?.id, A);
  await seed('purchaseOrder', '/api/purchase-orders', { supplierId: ids.supplier, lines: [{ productId: ids.product, quantity: 10, unitCost: 9 }] }, d => d.purchaseOrder?.id, A);
  await seed('supplierBill', '/api/supplier-bills', { supplierId: ids.supplier, vendorReference: `${M}-V1`, dueDate: '2027-02-01', lines: [{ productId: ids.product, description: `${M} Widget`, quantity: 10, unitCost: 9 }] }, d => d.bill?.id, A);
  await seed('expense', '/api/expenses', { category: 'Travel', memo: `${M} fuel`, amount: 30, occurredOn: '2026-12-20' }, d => d.expense?.id, A);
  await seed('quote', '/api/quotes', { contactId: ids.contact, lines: [{ description: `${M} Consulting`, quantity: 2, unitPrice: 100, productId: ids.product }] }, d => d.quote?.id, A);
  const inv = await seed('invoice', '/api/invoices', { contactId: ids.contact, lines: [{ description: `${M} Job`, quantity: 1, unitPrice: 1000 }] }, d => d.invoice?.id, A);
  // Pay it in full so the commissions leaderboard has collected money.
  const pay = await req(`/api/invoices/${ids.invoice}/payments`, { method: 'POST', token: A, body: { amount: (inv.data.invoice?.total || 100000) / 100, method: 'bank' } });
  check('setup: A invoice paid (leaderboard source)', pay.status === 200 || pay.status === 201, JSON.stringify(pay.data).slice(0, 200));
  await seed('posSale', '/api/pos/sales', { contactId: ids.contact, method: 'cash', lines: [{ description: `${M} Widget`, quantity: 1, unitPrice: 25, productId: ids.product }] }, d => d.sale?.id || d.invoice?.id, A);
  await seed('warehouse', '/api/inventory/warehouses', { name: `${M} Warehouse` }, d => d.warehouse?.id, A);
  await seed('contract', '/api/contracts', { contactId: ids.contact, title: `${M} Retainer`, cycle: 'monthly', amount: 200, startDate: '2026-01-01', nextBillingDate: '2027-06-01' }, d => d.contract?.id, A);
  await seed('resource', '/api/rentals/resources', { name: `${M} Projector`, kind: 'equipment', ratePerDay: 50, depositAmount: 100 }, d => d.resource?.id, A);
  await seed('booking', '/api/rentals/bookings', { resourceId: ids.resource, contactId: ids.contact, startAt: '2027-01-10T09:00:00Z', endAt: '2027-01-12T09:00:00Z' }, d => d.booking?.id, A);
  await seed('campaign', '/api/campaigns', { name: `${M} Launch`, channel: 'email', subject: 'Hi', body: 'Hello', audienceTag: 'vip' }, d => d.campaign?.id, A);
  await seed('automation', '/api/automation/rules', { name: `${M} Idle`, trigger: 'lead_idle', days: 0, channel: 'email', template: 'Hello' }, d => d.rule?.id, A);
  await seed('project', '/api/projects', { name: `${M} Rebuild`, contactId: ids.contact, budget: 5000, hourlyRate: 50 }, d => d.project?.id, A);
  await seed('task', `/api/projects/${ids.project}/tasks`, { title: `${M} Task` }, d => d.task?.id, A);
  await seed('ticket', '/api/helpdesk/tickets', { contactId: ids.contact, subject: `${M} Login problem`, description: 'Cannot sign in', priority: 'urgent', category: 'account' }, d => d.ticket?.id, A);
  await seed('shift', '/api/hr/shifts', { name: `${M} Morning`, startsAt: '09:00', endsAt: '17:00' }, d => d.shift?.id, A);
  await seed('employee', '/api/hr/employees', { name: `${M} Employee`, department: 'Sales', designation: 'Executive', monthlySalary: 3100 }, d => d.employee?.id, A);
  await seed('opening', '/api/payroll/openings', { title: `${M} Sales Exec`, department: 'Sales' }, d => d.opening?.id, A);
  await seed('payrollRun', '/api/payroll/runs', { month: '2026-12' }, d => d.run?.id || d.payrollRun?.id, A);
  await seed('folder', '/api/documents/folders', { name: `${M} Folder` }, d => d.folder?.id, A);
  const docData = 'data:text/plain;base64,' + Buffer.from(`${M} secret document`).toString('base64');
  await seed('document', '/api/documents', { name: `${M} agreement.txt`, folderId: ids.folder, dataUrl: docData }, d => d.document?.id, A);
  await seed('wiki', '/api/wiki', { title: `${M} SOP`, body: '# SOP' }, d => d.page?.id || d.wiki?.id || d.page?.slug, A);
  await seed('signature', '/api/signatures', { title: `${M} Agreement`, documentId: ids.document, signerName: `${M} Customer`, signerEmail: 'isoa@example.test' }, d => d.signature?.id || d.request?.id, A);
  await seed('storefront', '/api/storefronts', { name: `${M} Store`, slug: `isoa-store-${stamp}`, products: [{ productId: ids.product, featured: true, sortOrder: 0 }] }, d => d.storefront?.id, A);
  await seed('bom', '/api/manufacturing/boms', { productId: ids.product2, components: [{ productId: ids.product, quantity: 2 }] }, d => d.bom?.id, A);
  await seed('workOrder', '/api/manufacturing/orders', { bomId: ids.bom, quantity: 1 }, d => d.order?.id || d.workOrder?.id, A);
  await seed('qualityCheck', '/api/quality/checks', { subjectType: 'product', subjectId: ids.product, result: 'pass', details: `${M} ok` }, d => d.check?.id, A);
  await seed('equipment', '/api/maintenance/equipment', { name: `${M} Machine`, serialNumber: `${M}-SN1`, location: 'North' }, d => d.equipment?.id, A);
  await seed('maintenance', '/api/maintenance', { equipmentId: ids.equipment, title: `${M} Service`, scheduledFor: '2027-01-15' }, d => d.order?.id || d.maintenance?.id, A);
  const accounts = await req('/api/accounting/accounts', { token: A });
  const cash = (accounts.data.accounts || []).find(x => x.code === '1000') || accounts.data.accounts?.[0];
  const equity = (accounts.data.accounts || []).find(x => x.code === '3000') || accounts.data.accounts?.[1];
  if (cash && equity) await seed('journal', '/api/accounting/journals', { date: '2026-12-21', description: `${M} capital`, lines: [{ accountId: cash.id, debit: 1000, credit: 0 }, { accountId: equity.id, debit: 0, credit: 1000 }] }, d => d.journal?.id, A);
  const expAcct = (accounts.data.accounts || []).find(x => x.code === '6000');
  if (expAcct) await seed('budget', '/api/budgets', { accountId: expAcct.id, month: '2026-12', amount: 500 }, d => d.budget?.id || (d.ok ? 'seeded-budget' : null), A);
  await seed('recurring', '/api/recurring-invoices', { title: `${M} Monthly`, contactId: ids.contact, frequency: 'monthly', interval: 1, startDate: '2027-03-01', lines: [{ description: `${M} Widget`, quantity: 1, unitPrice: 100 }] }, d => d.schedule?.id, A);
  await seed('commissionRule', '/api/commissions/rules', { userId: userA, kind: 'flat', flatRatePct: 10, activeFrom: '2026-01-01' }, d => d.rule?.id, A);
  const month = new Date().toISOString().slice(0, 7);
  await req('/api/commissions/targets', { method: 'PUT', token: A, body: { month, targets: [{ userId: userA, target: 5000 }] } });
  await req('/api/approvals/rules', { method: 'PUT', token: A, body: { rules: [{ entity: 'expense', threshold: 1, approverRole: 'manager', enabled: true }] } });
  await seed('invitation', '/api/workspaces/invitations', { email: `iso-invite-${stamp}@example.test`, role: 'sales' }, d => d.invitation?.id, A);
  await seed('portalLink', '/api/portal/links', { contactId: ids.contact }, d => d.link?.id || d.portalLink?.id, A);
  check('setup: seeded company A modules', seedFailures.length === 0, seedFailures.join(' | '));

  // Sanity: A really has the data B must not see.
  const aProducts = await req('/api/inventory/products', { token: A });
  const aReport = await req(`/api/commissions/report?month=${month}`, { token: A });
  check('setup: A sees own products + leaderboard', aProducts.data.products?.length >= 2 && (aReport.data.leaderboard?.length || 0) >= 1,
    JSON.stringify({ p: aProducts.data.products?.length, lb: aReport.data.leaderboard }).slice(0, 200));

  // ---- Company B: same user creates second workspace (retest flow) ----
  const bCreate = await req('/api/workspaces', { method: 'POST', token: A, body: { companyName: 'Beta Iso' } });
  check('setup: same user creates company B', bCreate.status === 201 && bCreate.data.token, JSON.stringify(bCreate.data).slice(0, 200));
  const B = bCreate.data.token, companyB = bCreate.data.user.companyId;
  check('currency: new company B defaults to SAR (not A USD)', bCreate.data.bootstrap?.settings?.currencyCode === 'SAR' && bCreate.data.bootstrap?.settings?.currencySymbol === 'ر.س',
    JSON.stringify(bCreate.data.bootstrap?.settings));
  check('bootstrap: B overview empty at creation', bCreate.data.bootstrap?.overview?.contacts?.length === 0 && bCreate.data.bootstrap?.overview?.invoices === 0,
    JSON.stringify(bCreate.data.bootstrap?.overview).slice(0, 200));
  const bSettings = await req('/api/company-settings', { token: B });
  check('currency: B settings SAR / own name', bSettings.data.settings?.currencyCode === 'SAR' && bSettings.data.settings?.displayName === 'Beta Iso', JSON.stringify(bSettings.data.settings).slice(0, 200));

  // ---- Every list/report endpoint: no A marker, no A record id ----
  const aIds = Object.values(ids).filter(Boolean);
  const listPaths = [
    '/api/contacts', '/api/opportunities', '/api/follow-ups', '/api/quotes', '/api/invoices',
    '/api/inbox', '/api/payment-reminders', '/api/invoices/reminders/list',
    '/api/inventory/products', '/api/inventory/movements', '/api/inventory/warehouses',
    '/api/inventory/batches', '/api/inventory/serials', '/api/inventory/low-stock',
    '/api/inventory/expiry-alerts', '/api/inventory/reservations', '/api/inventory/cost-layers',
    '/api/suppliers', '/api/purchase-orders', '/api/supplier-bills', '/api/expenses',
    '/api/accounting/journals', '/api/budgets', '/api/accounting/periods',
    '/api/reports/financial', '/api/reports/cash-flow', '/api/reports/ar-aging',
    '/api/reports/ap-aging', `/api/reports/statements?from=2026-01-01&to=2027-12-31`,
    '/api/reports/vat-summary', '/api/reports/inventory-reconcile', '/api/reports/export/invoices',
    '/api/manufacturing/boms', '/api/manufacturing/orders', '/api/quality/checks',
    '/api/quality/actions', '/api/maintenance', '/api/maintenance/equipment', '/api/maintenance/history',
    '/api/contracts', '/api/contracts/renewals', '/api/rentals/resources', '/api/rentals/bookings',
    '/api/campaigns', '/api/automation/rules', '/api/projects', '/api/helpdesk/tickets',
    '/api/hr/employees', '/api/hr/attendance', '/api/hr/leave-requests', '/api/hr/leave-types',
    '/api/hr/shifts', '/api/hr/expiry-alerts', '/api/hr/settings',
    '/api/payroll/runs', '/api/payroll/openings', '/api/payroll/applicants', '/api/payroll/reviews',
    '/api/documents', '/api/documents/folders', '/api/wiki', '/api/signatures',
    '/api/storefronts', '/api/storefront/orders', '/api/storefront/settings',
    '/api/approvals', '/api/approvals/rules',
    `/api/commissions/report?month=${month}`, '/api/commissions/rules',
    `/api/commissions/payouts?month=${month}`, `/api/commissions/targets?month=${month}`,
    '/api/integrations', '/api/payment-gateways', '/api/payment-gateways/attempts',
    '/api/payment-gateways/status', '/api/zatca/documents', '/api/zatca/settings',
    '/api/branches', '/api/team', '/api/members', '/api/notifications', '/api/audit-log',
    '/api/delivery-queue', '/api/credit-notes', '/api/recurring-invoices',
    '/api/installment-plans', '/api/portal/links', '/api/pos/catalog',
    '/api/pos/unpaid-invoices', '/api/pos/drawer/current', '/api/pos/offline-exceptions',
    '/api/crm/overview', '/api/crm/overview/graphs', '/api/workspaces/invitations',
    '/api/company-settings', '/api/modules', '/api/permissions',
  ];
  for (const path of listPaths) {
    const r = await req(path, { token: B });
    const leak = r.text.includes(M) || aIds.some(id => r.text.includes(id));
    check(`isolation list: B ${path} has no A data`, r.status < 500 && !leak, `status=${r.status} ${r.text.slice(0, 220)}`);
  }
  const bReport = await req(`/api/commissions/report?month=${month}`, { token: B });
  check('isolation: B leaderboard empty', (bReport.data.leaderboard?.length || 0) === 0 && (bReport.data.rows?.length || 0) === 0, JSON.stringify(bReport.data).slice(0, 200));
  const bOverview = await req('/api/crm/overview', { token: B });
  check('isolation: B overview zero', bOverview.data.contacts?.length === 0 && bOverview.data.invoices === 0 && Number(bOverview.data.invoiceTotals?.invoiced || 0) === 0, JSON.stringify(bOverview.data).slice(0, 220));

  // ---- Detail + mutation by A record ID from B: 404/403/400, never 2xx ----
  const byId = [
    ['GET', `/api/contacts/${ids.contact}`], ['PATCH', `/api/contacts/${ids.contact}`, { name: 'Hijack' }],
    ['DELETE', `/api/contacts/${ids.contact}`],
    ['GET', `/api/quotes/${ids.quote}`], ['PATCH', `/api/quotes/${ids.quote}/status`, { status: 'accepted' }],
    ['POST', `/api/quotes/${ids.quote}/convert`, {}],
    ['GET', `/api/invoices/${ids.invoice}`], ['POST', `/api/invoices/${ids.invoice}/payments`, { amount: 1, method: 'cash' }],
    ['POST', `/api/invoices/${ids.invoice}/void`, {}], ['POST', `/api/invoices/${ids.invoice}/credit-notes`, { amount: 1, reason: 'x' }],
    ['GET', `/api/invoices/${ids.invoice}/zatca`], ['GET', `/api/invoices/${ids.invoice}/payment-links`],
    ['GET', `/api/invoices/${ids.invoice}/installment-plan`],
    ['PATCH', `/api/inventory/products/${ids.product}`, { name: 'Hijack' }],
    ['POST', `/api/inventory/products/${ids.product}/deactivate`, {}],
    ['DELETE', `/api/inventory/products/${ids.product}`],
    ['PATCH', `/api/inventory/products/${ids.product}/tracking`, { trackingMode: 'serial' }],
    ['GET', `/api/inventory/scan/${M}-BC`],
    ['PATCH', `/api/opportunities/${ids.opportunity}`, { stage: 'won' }],
    ['PATCH', `/api/follow-ups/${ids.followUp}`, { status: 'done' }],
    ['POST', `/api/expenses/${ids.expense}/decision`, { decision: 'approved' }],
    ['POST', `/api/expenses/${ids.expense}/payments`, {}],
    ['POST', `/api/contracts/${ids.contract}/renew`, {}],
    ['POST', `/api/rentals/bookings/${ids.booking}/deposit`, { amount: 1 }],
    ['POST', `/api/rentals/bookings/${ids.booking}/invoice`, {}],
    ['POST', `/api/campaigns/${ids.campaign}/send`, {}], ['POST', `/api/campaigns/${ids.campaign}/cancel`, {}],
    ['PATCH', `/api/automation/rules/${ids.automation}`, { name: 'Hijack' }],
    ['DELETE', `/api/automation/rules/${ids.automation}`],
    ['GET', `/api/projects/${ids.project}/tasks`], ['POST', `/api/projects/${ids.project}/tasks`, { title: 'Hijack' }],
    ['PATCH', `/api/projects/tasks/${ids.task}`, { status: 'done' }],
    ['GET', `/api/helpdesk/tickets/${ids.ticket}`], ['PATCH', `/api/helpdesk/tickets/${ids.ticket}`, { status: 'closed' }],
    ['POST', `/api/helpdesk/tickets/${ids.ticket}/replies`, { body: 'Hijack' }],
    ['GET', `/api/hr/employees/${ids.employee}`], ['PATCH', `/api/hr/employees/${ids.employee}`, { name: 'Hijack' }],
    ['GET', `/api/documents/${ids.document}/download`], ['DELETE', `/api/documents/${ids.document}`],
    ['PUT', `/api/storefronts/${ids.storefront}`, { name: 'Hijack' }],
    ['DELETE', `/api/storefronts/${ids.storefront}`], ['POST', `/api/storefronts/${ids.storefront}/primary`, {}],
    ['GET', `/api/storefronts/${ids.storefront}/qr`],
    ['PATCH', `/api/commissions/rules/${ids.commissionRule}`, { activeTo: '2026-12-31' }],
    ['DELETE', `/api/commissions/rules/${ids.commissionRule}`],
    ['GET', `/api/recurring-invoices/${ids.recurring}`], ['PATCH', `/api/recurring-invoices/${ids.recurring}`, { title: 'Hijack' }],
    ['POST', `/api/recurring-invoices/${ids.recurring}/pause`, {}], ['DELETE', `/api/recurring-invoices/${ids.recurring}`],
    ['GET', `/api/payroll/runs/${ids.payrollRun}`], ['POST', `/api/payroll/runs/${ids.payrollRun}/pay`, {}],
    ['POST', `/api/payroll/runs/${ids.payrollRun}/post`, {}],
    ['GET', `/api/suppliers/${ids.supplier}/reconciliation`],
    ['POST', `/api/accounting/journals/${ids.journal}/reverse`, { reason: 'Hijack attempt' }],
    ['GET', `/api/signatures/${ids.signature}/record`],
    ['POST', `/api/portal/links/${ids.portalLink}/revoke`, {}],
    ['DELETE', `/api/workspaces/invitations/${ids.invitation}`],
    ['POST', '/api/branches/switch', { branchId: ids.branch }],
    ['PUT', `/api/branches/${ids.branch}/members`, { userId: userA, allowed: true }],
    ['POST', '/api/workspaces/switch', { companyId: companyA }], // same user IS a member: must succeed back to A
  ];
  for (const [method, path, body] of byId) {
    const r = await req(path, { method, token: B, body });
    if (path === '/api/workspaces/switch') {
      check('isolation: member switch back to A still works', r.status === 200 && r.data.user?.companyId === companyA, `status=${r.status}`);
    } else {
      check(`isolation by-id: B ${method} ${path.split('/').slice(0, 4).join('/')} blocked`, [400, 403, 404, 409].includes(r.status) && !r.text.includes(M), `status=${r.status} ${r.text.slice(0, 180)}`);
    }
  }
  // A records untouched by B attempts.
  const aContactAfter = await req(`/api/contacts/${ids.contact}`, { token: A });
  const aProductsAfter = await req('/api/inventory/products', { token: A });
  check('isolation: A data intact after B attempts', aContactAfter.data.contact?.name === `${M} Customer` && aProductsAfter.data.products?.length >= 2,
    JSON.stringify({ c: aContactAfter.data.contact?.name, p: aProductsAfter.data.products?.length }));

  // Cross-company references on create must be rejected, not linked.
  const crossRefs = [
    ['POST', '/api/invoices', { contactId: ids.contact, lines: [{ description: 'x', quantity: 1, unitPrice: 1 }] }],
    ['POST', '/api/quotes', { contactId: ids.contact, lines: [{ description: 'x', quantity: 1, unitPrice: 1 }] }],
    ['POST', '/api/opportunities', { title: 'x', contactId: ids.contact, amount: 1 }],
    ['POST', '/api/purchase-orders', { supplierId: ids.supplier, lines: [{ productId: ids.product, quantity: 1, unitCost: 1 }] }],
    ['POST', '/api/contracts', { contactId: ids.contact, title: 'x', cycle: 'monthly', amount: 1, startDate: '2026-01-01' }],
    ['POST', '/api/helpdesk/tickets', { contactId: ids.contact, subject: 'x', description: 'y' }],
    ['POST', '/api/storefronts', { name: 'B Store', slug: `iso-b-${stamp}`, products: [{ productId: ids.product }] }],
  ];
  for (const [method, path, body] of crossRefs) {
    const r = await req(path, { method, token: B, body });
    check(`isolation cross-ref: B ${path} with A id rejected`, r.status >= 400, `status=${r.status} ${r.text.slice(0, 160)}`);
  }

  // ---- Unrelated user / Company C spot checks ----
  const c = await req('/api/auth/signup', { method: 'POST', body: { email: `iso-c-${stamp}@example.test`, password: 'iso-password-1', name: 'Iso C', companyName: 'Gamma Iso' } });
  const C = c.data.token;
  check('currency: signup company C defaults to SAR', c.data.bootstrap?.settings?.currencyCode === 'SAR', JSON.stringify(c.data.bootstrap?.settings));
  for (const path of ['/api/inventory/products', `/api/commissions/report?month=${month}`, '/api/contacts', '/api/invoices', '/api/crm/overview']) {
    const r = await req(path, { token: C });
    check(`isolation: unrelated C ${path} has no A data`, !r.text.includes(M) && !aIds.some(id => r.text.includes(id)), r.text.slice(0, 180));
  }
  const cSwitch = await req('/api/workspaces/switch', { method: 'POST', token: C, body: { companyId: companyA } });
  check('isolation: non-member cannot switch into A', cSwitch.status === 403, `status=${cSwitch.status}`);

  // Invitation accept must return the NEW company's bootstrap (client
  // previously kept the old company's bootstrap/settings/overview).
  const invite2 = await req('/api/workspaces/invitations', { method: 'POST', token: A, body: { email: `iso-c-${stamp}@example.test`, role: 'sales' } });
  // Existing-account invite is rejected by design; use member-add path check instead:
  check('setup: invite existing account handled', [201, 409].includes(invite2.status), `status=${invite2.status}`);

  // ---- Static client checks: the stale-state half of the leak ----
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  const workspace = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const indexJs = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
  const phaseL = readFileSync(new URL('../server/phase-l.js', import.meta.url), 'utf8');
  const dbJs = readFileSync(new URL('../server/db.js', import.meta.url), 'utf8');
  check('client: workspace remounts per user+company+branch scope',
    /<CRMWorkspace key=\{`[^`]*companyId/.test(app), 'App.jsx CRMWorkspace has no scope key');
  check('client: acceptSession drops previous bootstrap on company change',
    !/shellSave\(\{user:nextUser,bootstrap:nextBootstrap\|\|bootstrap\}\)/.test(app), 'acceptSession still falls back to old bootstrap');
  check('client: create-workspace applies new settings/modules/branches',
    workspace.slice(workspace.indexOf("modalKind==='workspace'"), workspace.indexOf("modalKind==='workspace'") + 700).includes('setSettings'), 'workspace create does not setSettings');
  check('currency: no USD fallback in server settings paths',
    !indexJs.includes("currencyCode:r.currency_code||'USD'") && !phaseL.includes("currency_code || 'USD'"),
    'server still falls back to USD when settings row missing');
  check('currency: no USD column default in schema',
    !/currency TEXT NOT NULL DEFAULT 'USD'/.test(dbJs), "db.js still defaults currency columns to USD");
} catch (e) {
  check('isolation suite completed without crash', false, `${e.stack || e}\n${serverLog.slice(-800)}`);
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
const passed = results.filter(r => r.ok).length;
console.log(`\n${passed}/${results.length} isolation checks passed`);
process.exit(passed === results.length ? 0 : 1);
