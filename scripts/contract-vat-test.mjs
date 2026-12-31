// Phase 2 (retest): contract / recurring billing VAT.
// Contract SAR 100 with company VAT enabled must bill 100 + 15% = 115
// (journal: Dr AR 115, Cr revenue 100, Cr VAT payable 2100 15), while
// VAT-off companies bill 100 flat and prices-include-VAT companies
// extract VAT from the entered amount instead of adding it.
// Spawns the API against an isolated temp SQLite DB. No real data.
// Usage: node scripts/contract-vat-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 5300 + Math.floor(Math.random() * 400);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-vat-'));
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
    JWT_SECRET: 'contract-vat-throwaway-secret-0123456789',
    TURSO_DATABASE_URL: `file:${join(dir, 'test.db')}`,
    TURSO_AUTH_TOKEN: '', APP_ORIGIN: 'http://localhost:5173', NODE_ENV: 'test',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'contract-vat-throwaway-key-0123456789',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

async function signup(label) {
  const r = await req('/api/auth/signup', { method: 'POST', body: { email: `vat-${label}-${stamp}@example.test`, password: 'vat-password-1', name: `Owner ${label}`, companyName: `VAT ${label} Co` } });
  return r.data.token;
}
async function contact(token, name) {
  const r = await req('/api/contacts', { method: 'POST', token, body: { name, stage: 'customer' } });
  return r.data.contact.id;
}
async function billContract(token, contactId, extra = {}) {
  const c = await req('/api/contracts', { method: 'POST', token, body: { contactId, title: 'Monthly retainer', cycle: 'monthly', amount: 100, startDate: '2026-12-01', nextBillingDate: '2026-12-01', ...extra } });
  const run = await req('/api/contracts/run-billing', { method: 'POST', token, body: { asOf: '2026-12-01' } });
  const billed = (run.data.billed || []).find(b => b.contractId === c.data.contract?.id);
  const inv = billed ? await req(`/api/invoices/${billed.invoiceId}`, { token }) : null;
  return { contract: c, run, invoice: inv?.data.invoice };
}
async function account(token, code) {
  const r = await req('/api/accounting/accounts', { token });
  const a = (r.data.accounts || []).find(x => x.code === code);
  return a ? { debit: Number(a.debit), credit: Number(a.credit), net: Number(a.debit) - Number(a.credit) } : null;
}

try {
  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }

  // --- A: VAT on (default), prices exclusive: 100 -> 115 ---
  const A = await signup('a');
  const aContact = await contact(A, 'A Customer');
  const aSettings = await req('/api/company-settings', { token: A });
  check('A setup: VAT enabled 15% exclusive by default',
    aSettings.data.settings.zatcaEnabled === true && aSettings.data.settings.zatcaRateBps === 1500
    && aSettings.data.settings.pricesIncludeVat === false, JSON.stringify(aSettings.data.settings));
  const a = await billContract(A, aContact);
  check('A: contract 100 bills subtotal 100 + VAT 15 = total 115',
    a.invoice && Number(a.invoice.subtotal) === 10000 && Number(a.invoice.tax) === 1500 && Number(a.invoice.total) === 11500,
    JSON.stringify(a.invoice && { subtotal: a.invoice.subtotal, tax: a.invoice.tax, total: a.invoice.total }));
  const aVat = await account(A, '2100'), aAr = await account(A, '1100'), aRev = await account(A, '4000');
  check('A: journal Dr AR 115 / Cr revenue 100 / Cr VAT payable 15',
    aAr?.net === 11500 && aRev?.net === -10000 && aVat?.net === -1500,
    JSON.stringify({ aAr, aRev, aVat }));

  // Recurring schedule, same company/settings.
  const rec = await req('/api/recurring-invoices', { method: 'POST', token: A, body: {
    title: 'Monthly service', contactId: aContact, frequency: 'monthly', interval: 1,
    startDate: '2026-12-01', lines: [{ description: 'Service', quantity: 1, unitPrice: 100 }] } });
  const recGen = rec.data.sweep?.generated?.[0];
  check('A: recurring schedule 100 bills VAT 15 / total 115',
    recGen && recGen.tax === 1500 && recGen.total === 11500, JSON.stringify(rec.data).slice(0, 300));

  // Make-recurring from a VAT invoice.
  const srcInv = await req('/api/invoices', { method: 'POST', token: A, body: { contactId: aContact, lines: [{ description: 'Service', quantity: 1, unitPrice: 100 }] } });
  const mk = await req(`/api/invoices/${srcInv.data.invoice.id}/make-recurring`, { method: 'POST', token: A, body: { frequency: 'monthly', startDate: '2026-12-01' } });
  const mkGen = mk.data.sweep?.generated?.[0];
  check('A: make-recurring from 115 invoice bills VAT 15 / total 115',
    mkGen && mkGen.tax === 1500 && mkGen.total === 11500, JSON.stringify(mk.data).slice(0, 300));

  // --- B: prices include VAT: entered amount is gross ---
  const B = await signup('b');
  await req('/api/company-settings', { method: 'PUT', token: B, body: { pricesIncludeVat: true } });
  const bContact = await contact(B, 'B Customer');
  const b = await billContract(B, bContact); // amount 100 gross
  check('B inclusive: contract 100 gross -> net 86.96 + VAT 13.04 = total 100',
    b.invoice && Number(b.invoice.subtotal) === 8696 && Number(b.invoice.tax) === 1304 && Number(b.invoice.total) === 10000,
    JSON.stringify(b.invoice && { subtotal: b.invoice.subtotal, tax: b.invoice.tax, total: b.invoice.total }));
  const bVat = await account(B, '2100');
  check('B inclusive: VAT payable journal = extracted 13.04', bVat?.net === -1304, JSON.stringify(bVat));

  // --- C: VAT off company: no VAT anywhere ---
  const C = await signup('c');
  await req('/api/company-settings', { method: 'PUT', token: C, body: { zatcaEnabled: false, taxRateBps: 0 } });
  const cContact = await contact(C, 'C Customer');
  const c = await billContract(C, cContact);
  check('C VAT-off: contract 100 bills total 100, tax 0',
    c.invoice && Number(c.invoice.tax) === 0 && Number(c.invoice.total) === 10000,
    JSON.stringify(c.invoice && { tax: c.invoice.tax, total: c.invoice.total }));
  const cRec = await req('/api/recurring-invoices', { method: 'POST', token: C, body: {
    title: 'Monthly service', contactId: cContact, frequency: 'monthly', interval: 1,
    startDate: '2026-12-01', lines: [{ description: 'Service', quantity: 1, unitPrice: 100 }] } });
  const cGen = cRec.data.sweep?.generated?.[0];
  check('C VAT-off: recurring 100 bills total 100, tax 0',
    cGen && cGen.tax === 0 && cGen.total === 10000, JSON.stringify(cRec.data).slice(0, 300));
  const cVat = await account(C, '2100');
  check('C VAT-off: VAT payable stays zero', cVat?.net === 0, JSON.stringify(cVat));

  // --- D: explicit contract rates ---
  const D = await signup('d');
  const dContact = await contact(D, 'D Customer');
  const dExplicit = await billContract(D, dContact, { title: 'Explicit 15', taxRateBps: 1500 });
  check('D: explicit contract VAT 15% bills 115',
    dExplicit.invoice && Number(dExplicit.invoice.tax) === 1500 && Number(dExplicit.invoice.total) === 11500,
    JSON.stringify(dExplicit.invoice && { tax: dExplicit.invoice.tax, total: dExplicit.invoice.total }));

  // Contract created while VAT off, billed after VAT switched on:
  // blank contract rate must follow company VAT at billing time.
  const E = await signup('e');
  await req('/api/company-settings', { method: 'PUT', token: E, body: { zatcaEnabled: false, taxRateBps: 0 } });
  const eContact = await contact(E, 'E Customer');
  const eContract = await req('/api/contracts', { method: 'POST', token: E, body: { contactId: eContact, title: 'Retainer', cycle: 'monthly', amount: 100, startDate: '2026-12-01', nextBillingDate: '2026-12-01' } });
  await req('/api/company-settings', { method: 'PUT', token: E, body: { zatcaEnabled: true, zatcaRateBps: 1500, pricesIncludeVat: false } });
  const eRun = await req('/api/contracts/run-billing', { method: 'POST', token: E, body: { asOf: '2026-12-01' } });
  const eBilled = (eRun.data.billed || []).find(x => x.contractId === eContract.data.contract?.id);
  const eInv = eBilled ? (await req(`/api/invoices/${eBilled.invoiceId}`, { token: E })).data.invoice : null;
  check('E: contract created VAT-off, billed VAT-on -> 115',
    eInv && Number(eInv.tax) === 1500 && Number(eInv.total) === 11500,
    JSON.stringify(eInv && { tax: eInv.tax, total: eInv.total }));

  // --- F: VAT enabled but rate saved as 0 must not silently zero VAT ---
  const F = await signup('f');
  const fSave = await req('/api/company-settings', { method: 'PUT', token: F, body: { zatcaEnabled: true, zatcaRateBps: 0 } });
  const fContact = await contact(F, 'F Customer');
  const f = await billContract(F, fContact);
  check('F: VAT enabled with rate 0 rejected or defaulted (contract bills 115)',
    f.invoice && Number(f.invoice.total) === 11500 && Number(f.invoice.tax) === 1500,
    JSON.stringify({ save: fSave.status, settings: fSave.data.settings && { zatcaEnabled: fSave.data.settings.zatcaEnabled, zatcaRateBps: fSave.data.settings.zatcaRateBps }, invoice: f.invoice && { tax: f.invoice.tax, total: f.invoice.total } }));

  // --- G: multi-line contract via API lines ---
  const G = await signup('g');
  const gContact = await contact(G, 'G Customer');
  const g = await billContract(G, gContact, { amount: 100, lines: [
    { description: 'Part one', quantity: 1, unitPrice: 60 },
    { description: 'Part two', quantity: 2, unitPrice: 20 }] });
  check('G: multi-line contract 60+2x20=100 bills VAT 15 / total 115',
    g.invoice && Number(g.invoice.subtotal) === 10000 && Number(g.invoice.tax) === 1500 && Number(g.invoice.total) === 11500,
    JSON.stringify(g.invoice && { subtotal: g.invoice.subtotal, tax: g.invoice.tax, total: g.invoice.total }));
  // --- H: explicit zero-rated contract stays zero (deliberate term) ---
  const h = await billContract(D, dContact, { title: 'Zero rated', taxRateBps: 0 });
  check('H: explicit 0% contract (zero-rated term) bills 100 flat',
    h.invoice && Number(h.invoice.tax) === 0 && Number(h.invoice.total) === 10000,
    JSON.stringify(h.invoice && { tax: h.invoice.tax, total: h.invoice.total }));

  // --- I: recurring line with taxRateBps null follows company VAT ---
  const iRec = await req('/api/recurring-invoices', { method: 'POST', token: A, body: {
    title: 'Null rate service', contactId: aContact, frequency: 'monthly', interval: 1,
    startDate: '2026-12-01', lines: [{ description: 'Service', quantity: 1, unitPrice: 100, taxRateBps: null }] } });
  const iGen = iRec.data.sweep?.generated?.[0];
  check('I: recurring line taxRateBps=null bills VAT 15 / total 115',
    iGen && iGen.tax === 1500 && iGen.total === 11500, JSON.stringify(iRec.data).slice(0, 300));
  check('F2: saving VAT-on rate 0 returns normalized 15% rate',
    fSave.data.settings?.zatcaRateBps === 1500, JSON.stringify(fSave.data.settings));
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
