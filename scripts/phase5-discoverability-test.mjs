// Phase 5 (retest): credit note discoverable from invoice list/detail,
// CSV export on invoices/contacts/inventory/reports, backup/export UI
// linked, POS drawer open/close with float, counted variance + Z report.
// Spawns the API against an isolated temp SQLite DB. No real data.
// Usage: node scripts/phase5-discoverability-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 6400 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-p5-'));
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
  return { status: r.status, data, text, type: r.headers.get('content-type') || '' };
}
const server = spawn('node', ['server/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env, PORT: String(port),
    JWT_SECRET: 'phase5-throwaway-secret-0123456789abcdef',
    TURSO_DATABASE_URL: `file:${join(dir, 'test.db')}`, TURSO_AUTH_TOKEN: '',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'phase5-throwaway-key-0123456789',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

async function signup(label) {
  const r = await req('/api/auth/signup', { method: 'POST', body: { email: `p5-${label}-${stamp}@example.test`, password: 'p5-password-1', name: `Owner ${label}`, companyName: `P5 ${label} Co` } });
  return { token: r.data.token, userId: r.data.user.id };
}
async function invite(ownerToken, label, role) {
  const inv = await req('/api/workspaces/invitations', { method: 'POST', token: ownerToken, body: { email: `p5-${label}-${stamp}@example.test`, role } });
  const inviteToken = new URL(inv.data.invitation.inviteUrl).searchParams.get('invite');
  const r = await req('/api/auth/signup', { method: 'POST', body: { email: `p5-${label}-${stamp}@example.test`, password: 'p5-password-1', name: label, invitationToken: inviteToken } });
  return { token: r.data.token, userId: r.data.user?.id, role: r.data.user?.role };
}
const src = f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

try {
  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }
  const A = await signup('a');
  const B = await signup('b');
  const contact = (await req('/api/contacts', { method: 'POST', token: A.token, body: { name: 'Csv Buyer', stage: 'customer', email: 'buyer@example.test' } })).data.contact.id;
  const product = await req('/api/inventory/products', { method: 'POST', token: A.token, body: { name: 'Drawer Widget', sku: `DW-${stamp}`, costPrice: 10, salePrice: 25, openingQuantity: 20 } });
  const productId = product.data.product.id;

  // ---------- POS drawer: open float, split tender, refund, close, Z ----------
  const open = await req('/api/pos/drawer/open', { method: 'POST', token: A.token, body: { openingCash: 200 } });
  check('DRAWER: opens with 200 float', open.status === 201 && open.data.session.openingCash === 20000, JSON.stringify(open.data));
  const sessionId = open.data.session.id;
  const dupOpen = await req('/api/pos/drawer/open', { method: 'POST', token: A.token, body: { openingCash: 50 } });
  check('DRAWER: second open while one is open -> 409', dupOpen.status === 409, dupOpen.status);
  const sale = await req('/api/pos/sales', { method: 'POST', token: A.token, body: { productId, tenders: [{ method: 'cash', amount: 30 }, { method: 'card', amount: 27.5 }], lines: [{ description: 'Drawer Widget', quantity: 2, unitPrice: 25 }] } });
  check('DRAWER: split-tender sale recorded (57.50)', sale.status === 201 && sale.data.sale.total === 5750, JSON.stringify(sale.data));
  const inv2 = await req('/api/invoices', { method: 'POST', token: A.token, body: { contactId: contact, lines: [{ description: 'Bank order', quantity: 1, unitPrice: 100 }] } });
  await req(`/api/invoices/${inv2.data.invoice.id}/payments`, { method: 'POST', token: A.token, body: { amount: 115, method: 'bank' } });
  const refund = await req('/api/pos/refunds', { method: 'POST', token: A.token, body: { invoiceId: sale.data.sale.id, amount: 10, method: 'cash', reason: 'Goodwill' } });
  check('DRAWER: cash refund 10 recorded', refund.status === 201, JSON.stringify(refund.data));
  const zOpen = await req(`/api/pos/drawer/${sessionId}/z-report`, { token: A.token });
  const z = zOpen.data.zReport;
  check('Z (open): cash 30, card 27.50, bank 115 all linked to shift',
    z && z.tenders.find(t => t.method === 'cash')?.collected === 3000
    && z.tenders.find(t => t.method === 'card')?.collected === 2750
    && z.tenders.find(t => t.method === 'bank')?.collected === 11500, JSON.stringify(z));
  check('Z (open): expected cash = float 200 + cash 30 - refund 10 = 220',
    z?.expectedCash === 22000 && z?.cashIn === 3000 && z?.cashOut === 1000, JSON.stringify(z));
  check('Z (open): net collected = 172.50 - 10 refund = 162.50, sales 2',
    z?.grossCollected === 17250 && z?.refundsTotal === 1000 && z?.netCollected === 16250 && z?.salesCount === 2, JSON.stringify(z));
  const close = await req(`/api/pos/drawer/${sessionId}/close`, { method: 'POST', token: A.token, body: { countedCash: 215 } });
  check('DRAWER: close counted 215 -> variance -5 (short)',
    close.status === 200 && close.data.session.expectedCash === 22000
    && close.data.session.countedCash === 21500 && close.data.session.variance === -500, JSON.stringify(close.data));
  check('DRAWER: close response carries the Z report with variance',
    close.data.zReport?.variance === -500 && close.data.zReport?.status === 'closed', JSON.stringify(close.data.zReport));
  const sessions = await req('/api/pos/drawer/sessions', { token: A.token });
  check('DRAWER: recent sessions list shows closed shift + variance',
    sessions.data.sessions?.[0]?.id === sessionId && Number(sessions.data.sessions[0].variance) === -500, JSON.stringify(sessions.data));
  const zForeign = await req(`/api/pos/drawer/${sessionId}/z-report`, { token: B.token });
  check('ISOLATION: other company cannot read the Z report (404)', zForeign.status === 404, zForeign.status);
  const sessionsB = await req('/api/pos/drawer/sessions', { token: B.token });
  check('ISOLATION: other company sessions list is empty', (sessionsB.data.sessions || []).length === 0, JSON.stringify(sessionsB.data));

  // ---------- Credit note from the invoice (list/detail button endpoint) ----------
  const cn = await req(`/api/invoices/${inv2.data.invoice.id}/credit-notes`, { method: 'POST', token: A.token, body: { amount: 15, reason: 'Billing correction', apply: true, restock: true, idempotencyKey: `p5-cn-${stamp}` } });
  check('CREDIT: issued + applied against invoice, pending stays 0 on paid invoice',
    cn.status === 201 && cn.data.creditNote.amount === 1500 && cn.data.creditNote.pending === 0, JSON.stringify(cn.data));
  const cnReplay = await req(`/api/invoices/${inv2.data.invoice.id}/credit-notes`, { method: 'POST', token: A.token, body: { amount: 15, reason: 'Billing correction', apply: true, restock: true, idempotencyKey: `p5-cn-${stamp}` } });
  check('CREDIT: same idempotency key replays, never double-credits',
    cnReplay.status === 200 && cnReplay.data.creditNote.duplicate === true && cnReplay.data.creditNote.id === cn.data.creditNote.id, JSON.stringify(cnReplay.data));

  // ---------- CSV exports ----------
  for (const [kind, needle] of [['invoices', inv2.data.invoice.number], ['contacts', 'Csv Buyer'],
    ['inventory', 'Drawer Widget'], ['credit-notes', cn.data.creditNote.number],
    ['trial-balance', 'Code'], ['ar-aging', 'Invoice']]) {
    const r = await req(`/api/reports/export/${kind}.csv`, { token: A.token });
    check(`CSV: ${kind}.csv downloads with expected content`,
      r.status === 200 && r.type.includes('text/csv') && r.text.includes(needle), `${r.status} ${r.type} ${r.text.slice(0, 120)}`);
  }
  const csvB = await req('/api/reports/export/invoices.csv', { token: B.token });
  check('ISOLATION: other company invoice CSV has none of A\'s rows',
    csvB.status === 200 && !csvB.text.includes(inv2.data.invoice.number), csvB.text.slice(0, 200));
  const manager = await invite(A.token, 'manager', 'manager');
  const mgrList = await req('/api/reports/export/contacts.csv', { token: manager.token });
  const mgrFinance = await req('/api/reports/export/trial-balance.csv', { token: manager.token });
  check('CSV ROLES: manager can export lists but not finance reports',
    manager.role === 'manager' && mgrList.status === 200 && mgrFinance.status === 403,
    `${manager.role} list=${mgrList.status} finance=${mgrFinance.status}`);
  const cashier = await invite(A.token, 'cashier', 'cashier');
  const cashierCsv = await req('/api/reports/export/invoices.csv', { token: cashier.token });
  check('CSV ROLES: cashier cannot export (403)', cashierCsv.status === 403, cashierCsv.status);
  const cashierSessions = await req('/api/pos/drawer/sessions', { token: cashier.token });
  check('DRAWER ROLES: cashier sees only own sessions (none yet)',
    cashierSessions.status === 200 && (cashierSessions.data.sessions || []).length === 0, JSON.stringify(cashierSessions.data));

  // ---------- UI discoverability (source-level, same style as smoke) ----------
  const workspace = src('CRMWorkspace.jsx'), settings = src('CompanySettings.jsx'),
    phaseA = src('PhaseA.jsx'), money = src('MoneyActions.jsx');
  check('UI: invoice list row has a Credit note button', workspace.includes('<CreditNoteButton invoice={i}'));
  check('UI: invoice detail has a Credit note button', settings.includes('<CreditNoteButton invoice={current}'));
  check('UI: credit amount is never prefilled (typed + confirmed)',
    money.includes('placeholder: \'Credit amount') && !money.includes('defaultValue:') && money.includes('Issue credit note of'));
  check('UI: CSV buttons on invoices/contacts/inventory/reports',
    ['kind="invoices"', 'kind="contacts"', 'kind="inventory"', 'kind="trial-balance"', 'kind="credit-notes"']
      .every(k => workspace.includes(k)));
  check('UI: POS screen mounts the drawer panel (float/count/variance/Z)',
    workspace.includes('<DrawerPanel req={req}') && money.includes('Close &amp; reconcile') && money.includes('Z report'));
  check('UI: backup linked from Reports + Operations to Settings backup card',
    workspace.includes('Full backup &amp; restore (Settings)')
    && phaseA.includes('Open backup &amp; restore')
    && settings.includes("id: 'backup'"));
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
