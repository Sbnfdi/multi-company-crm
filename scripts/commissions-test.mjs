// Phase 4 (retest): commissions December sales missing despite paid
// >56,000. Paid December sales must appear in the December report and
// leaderboard: explicit December payment dates, POS payments (no
// payment_date), month-boundary business dates (Asia/Riyadh, not UTC),
// inactive salespeople with collected sales, and no stale collected
// after an invoice is voided.
// Spawns the API against an isolated temp SQLite DB. No real data.
// Usage: node scripts/commissions-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { riyadhDate, riyadhMonth } from '../server/business-date.js';

const port = 6000 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-com-'));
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
    JWT_SECRET: 'commissions-throwaway-secret-0123456789',
    TURSO_DATABASE_URL: `file:${join(dir, 'test.db')}`,
    TURSO_AUTH_TOKEN: '', APP_ORIGIN: 'http://localhost:5173', NODE_ENV: 'test',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'commissions-throwaway-key-0123456789',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

async function signup(label) {
  const r = await req('/api/auth/signup', { method: 'POST', body: { email: `com-${label}-${stamp}@example.test`, password: 'com-password-1', name: `Owner ${label}`, companyName: `Com ${label} Co` } });
  return { token: r.data.token, userId: r.data.user.id };
}
async function report(token, month) {
  return (await req(`/api/commissions/report?month=${month}`, { token })).data;
}

try {
  // Month-boundary business dates: Riyadh is UTC+3.
  check('DATE: 2026-11-30T21:30Z is 2026-12-01 in Riyadh (December, not November)',
    riyadhDate(new Date('2026-11-30T21:30:00Z')) === '2026-12-01'
    && riyadhMonth(new Date('2026-11-30T21:30:00Z')) === '2026-12',
    riyadhDate(new Date('2026-11-30T21:30:00Z')));
  check('DATE: 2026-12-31T21:30Z is 2027-01-01 in Riyadh (January, not December)',
    riyadhDate(new Date('2026-12-31T21:30:00Z')) === '2027-01-01',
    riyadhDate(new Date('2026-12-31T21:30:00Z')));
  check('DATE: midday UTC stays same Riyadh date',
    riyadhDate(new Date('2026-12-15T12:00:00Z')) === '2026-12-15');

  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }

  // ---------- December paid >56,000 ----------
  const A = await signup('a');
  const contact = (await req('/api/contacts', { method: 'POST', token: A.token, body: { name: 'Big Buyer', stage: 'customer' } })).data.contact.id;
  await req('/api/commissions/rules', { method: 'POST', token: A.token, body: { userId: A.userId, kind: 'flat', flatRatePct: 5, activeFrom: '2026-12-01' } });
  await req('/api/commissions/targets', { method: 'PUT', token: A.token, body: { userId: A.userId, month: '2026-12', target: 50000 } });
  const inv = await req('/api/invoices', { method: 'POST', token: A.token, body: { contactId: contact, lines: [{ description: 'Big order', quantity: 1, unitPrice: 50000 }] } });
  check('setup: invoice 50,000 + VAT = 57,500', inv.data.invoice.total === 5750000, JSON.stringify(inv.data.invoice));
  await req(`/api/invoices/${inv.data.invoice.id}/payments`, { method: 'POST', token: A.token, body: { amount: 57500, method: 'bank', paymentDate: '2026-12-15' } });
  let rep = await report(A.token, '2026-12');
  let row = (rep.rows || []).find(r => r.userId === A.userId);
  check('DEC: paid 57,500 in December -> collected 57,500, earned 5% = 2,875',
    row && row.collected === 5750000 && row.commissionEarned === 287500 && row.commissionPending === 287500,
    JSON.stringify(rep.rows));
  check('DEC: leaderboard leader is the December collector',
    rep.leaderboard?.[0]?.userId === A.userId && rep.leaderboard[0].collected === 5750000,
    JSON.stringify(rep.leaderboard));
  const nov = await report(A.token, '2026-11');
  check('DEC: November report does not contain the December payment',
    !(nov.rows || []).some(r => r.collected > 0), JSON.stringify(nov.rows));

  // POS paid sale in current month (payment has no explicit date).
  const B = await signup('b');
  const bContact = (await req('/api/contacts', { method: 'POST', token: B.token, body: { name: 'Counter Buyer', stage: 'customer' } })).data.contact.id;
  await req('/api/commissions/rules', { method: 'POST', token: B.token, body: { userId: B.userId, kind: 'flat', flatRatePct: 10, activeFrom: '2026-01-01' } });
  const pos = await req('/api/pos/sales', { method: 'POST', token: B.token, body: { contactId: bContact, method: 'cash', lines: [{ description: 'Counter order', quantity: 1, unitPrice: 1000 }] } });
  const thisMonth = riyadhMonth();
  rep = await report(B.token, thisMonth);
  row = (rep.rows || []).find(r => r.userId === B.userId);
  check('POS: paid POS sale 1,150 counts in current (Riyadh) month collected',
    pos.status === 201 && row && row.collected === 115000 && row.commissionEarned === 11500,
    JSON.stringify({ pos: pos.data.sale && pos.data.sale.total, rows: rep.rows, thisMonth }));

  // ---------- Inactive salesperson still shows collected sales ----------
  const C = await signup('c');
  const staff = await req('/api/team/staff', { method: 'POST', token: C.token, body: { name: 'Sara Sales', role: 'sales' } });
  const saraId = staff.data.member?.id;
  const cContact = (await req('/api/contacts', { method: 'POST', token: C.token, body: { name: 'C Buyer', stage: 'customer' } })).data.contact.id;
  await req('/api/commissions/rules', { method: 'POST', token: C.token, body: { userId: saraId, kind: 'flat', flatRatePct: 5, activeFrom: '2026-12-01' } });
  const cInv = await req('/api/invoices', { method: 'POST', token: C.token, body: { contactId: cContact, salespersonId: saraId, lines: [{ description: 'Sara order', quantity: 1, unitPrice: 20000 }] } });
  await req(`/api/invoices/${cInv.data.invoice.id}/payments`, { method: 'POST', token: C.token, body: { amount: 23000, method: 'bank', paymentDate: '2026-12-10' } });
  rep = await report(C.token, '2026-12');
  row = (rep.rows || []).find(r => r.userId === saraId);
  check('ATTR: sale attributed to Sara counts for Sara (23,000 collected)',
    !!saraId && row && row.collected === 2300000, JSON.stringify({ saraId, staff: staff.data, rows: rep.rows }));
  const deact = await req(`/api/team/${saraId}/deactivate`, { method: 'POST', token: C.token, body: {} });
  rep = await report(C.token, '2026-12');
  row = (rep.rows || []).find(r => r.userId === saraId);
  check('ATTR: deactivated salesperson December sales still in report + leaderboard',
    deact.status === 200 && row && row.collected === 2300000 && rep.leaderboard?.[0]?.userId === saraId,
    JSON.stringify({ deact: deact.status, rows: rep.rows, leaderboard: rep.leaderboard }));

  // ---------- Void removes collected (no stale events) ----------
  const D = await signup('d');
  const dContact = (await req('/api/contacts', { method: 'POST', token: D.token, body: { name: 'D Buyer', stage: 'customer' } })).data.contact.id;
  await req('/api/commissions/rules', { method: 'POST', token: D.token, body: { userId: D.userId, kind: 'flat', flatRatePct: 5, activeFrom: '2026-12-01' } });
  const dInv = await req('/api/invoices', { method: 'POST', token: D.token, body: { contactId: dContact, lines: [{ description: 'Void me', quantity: 1, unitPrice: 10000 }] } });
  await req(`/api/invoices/${dInv.data.invoice.id}/payments`, { method: 'POST', token: D.token, body: { amount: 11500, method: 'bank', paymentDate: '2026-12-05' } });
  rep = await report(D.token, '2026-12');
  row = (rep.rows || []).find(r => r.userId === D.userId);
  check('VOID setup: collected 11,500 before void', row && row.collected === 1150000, JSON.stringify(rep.rows));
  await req(`/api/invoices/${dInv.data.invoice.id}/void`, { method: 'POST', token: D.token, body: { reason: 'Cancelled' } });
  rep = await report(D.token, '2026-12');
  row = (rep.rows || []).find(r => r.userId === D.userId);
  check('VOID: collected drops to 0 after void (no stale commission event)',
    row && row.collected === 0 && row.commissionEarned === 0, JSON.stringify(rep.rows));

  // ---------- Partial payments across month boundary ----------
  const E = await signup('e');
  const eContact = (await req('/api/contacts', { method: 'POST', token: E.token, body: { name: 'E Buyer', stage: 'customer' } })).data.contact.id;
  await req('/api/commissions/rules', { method: 'POST', token: E.token, body: { userId: E.userId, kind: 'flat', flatRatePct: 5, activeFrom: '2026-11-01' } });
  const eInv = await req('/api/invoices', { method: 'POST', token: E.token, body: { contactId: eContact, lines: [{ description: 'Split order', quantity: 1, unitPrice: 10000 }] } });
  await req(`/api/invoices/${eInv.data.invoice.id}/payments`, { method: 'POST', token: E.token, body: { amount: 5750, method: 'bank', paymentDate: '2026-11-30' } });
  await req(`/api/invoices/${eInv.data.invoice.id}/payments`, { method: 'POST', token: E.token, body: { amount: 5750, method: 'bank', paymentDate: '2026-12-01' } });
  const eNov = await report(E.token, '2026-11');
  const eDec = await report(E.token, '2026-12');
  check('BOUNDARY: 30 Nov payment in November, 1 Dec payment in December (5,750 each)',
    eNov.rows?.find(r => r.userId === E.userId)?.collected === 575000
    && eDec.rows?.find(r => r.userId === E.userId)?.collected === 575000,
    JSON.stringify({ nov: eNov.rows, dec: eDec.rows }));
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
