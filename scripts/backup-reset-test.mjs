// Phase 1B backup/reset/restore test (temp DB only, no real data).
//
// Scenario: owner owns Company 1 + Company 2 (seeded across modules), a
// second user owns Company 3 (NOT owned by the first owner) and is admin in
// Company 1. Verifies: preview classification completeness, fresh-backup
// guard, wrong-phrase blocks, export counts/content/secret redaction and
// exclusion of the unowned company, non-owner 403s, reset preserved vs
// zeroed (incl. logins, settings, encrypted secrets, ZATCA ICV, audit
// survival), login after reset, restore round-trip (counts back, tokens
// revoked, auth tokens skipped), restore idempotence, and unclassified
// future-table safety (exported scoped, never deleted).
// Usage: node scripts/backup-reset-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';

const port = 5300 + Math.floor(Math.random() * 400);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-backup-'));
const dbPath = join(dir, 'backup.db');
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
    JWT_SECRET: 'backup-throwaway-secret-0123456789abcdef',
    TURSO_DATABASE_URL: `file:${dbPath}`, TURSO_AUTH_TOKEN: '',
    APP_ORIGIN: 'http://localhost:5173', NODE_ENV: 'test',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'backup-throwaway-encryption-key-012345',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });
const direct = createClient({ url: `file:${dbPath}` });
const sql = async (s, args = []) => (await direct.execute({ sql: s, args })).rows;

async function seedCompany(token, M, full) {
  const ids = {};
  const post = async (key, path, body, pick) => {
    const r = await req(path, { method: 'POST', token, body });
    const id = r.data && pick(r.data);
    if ((r.status === 200 || r.status === 201) && id) ids[key] = id;
    else console.log(`  seed warn ${M} ${key}: ${r.status} ${JSON.stringify(r.data).slice(0, 140)}`);
    return r;
  };
  await post('branch', '/api/branches', { name: `${M} Branch` }, d => d.branch?.id);
  await post('contact', '/api/contacts', { name: `${M} Customer`, email: `${M.toLowerCase()}@example.test`, phone: '+966500000002', stage: 'customer' }, d => d.contact?.id);
  await post('opportunity', '/api/opportunities', { title: `${M} Deal`, contactId: ids.contact, amount: 4000, stage: 'lead' }, d => d.opportunity?.id);
  await post('followUp', '/api/follow-ups', { contactId: ids.contact, title: `${M} Call`, dueOn: '2027-01-05' }, d => d.followUp?.id);
  await post('product', '/api/inventory/products', { name: `${M} Widget`, sku: `${M}-SKU`, costPrice: 10, salePrice: 25, openingQuantity: 10 }, d => d.product?.id);
  await post('supplier', '/api/suppliers', { name: `${M} Supplies` }, d => d.supplier?.id);
  await post('purchaseOrder', '/api/purchase-orders', { supplierId: ids.supplier, lines: [{ productId: ids.product, quantity: 5, unitCost: 9 }] }, d => d.purchaseOrder?.id);
  await post('expense', '/api/expenses', { category: 'Travel', memo: `${M} fuel`, amount: 30, occurredOn: '2026-12-20' }, d => d.expense?.id);
  await post('quote', '/api/quotes', { contactId: ids.contact, lines: [{ description: `${M} Consulting`, quantity: 1, unitPrice: 100 }] }, d => d.quote?.id);
  const inv = await post('invoice', '/api/invoices', { contactId: ids.contact, lines: [{ description: `${M} Job`, quantity: 1, unitPrice: 1000 }] }, d => d.invoice?.id);
  await req(`/api/invoices/${ids.invoice}/payments`, { method: 'POST', token, body: { amount: (inv.data.invoice?.total || 100000) / 100, method: 'bank' } });
  await post('employee', '/api/hr/employees', { name: `${M} Employee`, department: 'Sales', monthlySalary: 3100 }, d => d.employee?.id);
  await post('contract', '/api/contracts', { contactId: ids.contact, title: `${M} Retainer`, cycle: 'monthly', amount: 200, startDate: '2026-01-01', nextBillingDate: '2027-06-01' }, d => d.contract?.id);
  await post('campaign', '/api/campaigns', { name: `${M} Launch`, channel: 'email', subject: 'Hi', body: 'Hello' }, d => d.campaign?.id);
  await post('project', '/api/projects', { name: `${M} Rebuild`, contactId: ids.contact, budget: 5000, hourlyRate: 50 }, d => d.project?.id);
  await post('ticket', '/api/helpdesk/tickets', { contactId: ids.contact, subject: `${M} Help`, description: 'x', priority: 'normal', category: 'general' }, d => d.ticket?.id);
  await post('folder', '/api/documents/folders', { name: `${M} Folder` }, d => d.folder?.id);
  const docData = 'data:text/plain;base64,' + Buffer.from(`${M} document body`).toString('base64');
  await post('document', '/api/documents', { name: `${M} agreement.txt`, folderId: ids.folder, dataUrl: docData }, d => d.document?.id);
  await post('warehouse', '/api/inventory/warehouses', { name: `${M} Warehouse` }, d => d.warehouse?.id);
  await post('shift', '/api/hr/shifts', { name: `${M} Morning`, startsAt: '09:00', endsAt: '17:00' }, d => d.shift?.id);
  if (full) {
    await post('recurring', '/api/recurring-invoices', { title: `${M} Monthly`, contactId: ids.contact, frequency: 'monthly', interval: 1, startDate: '2027-03-01', lines: [{ description: `${M} Widget`, quantity: 1, unitPrice: 100 }] }, d => d.schedule?.id);
    await post('invitation', '/api/workspaces/invitations', { email: `invite-${stamp}@example.test`, role: 'sales' }, d => d.invitation?.id);
    await post('portalLink', '/api/portal/links', { contactId: ids.contact }, d => d.link?.id || d.portalLink?.id);
    await post('storefront', '/api/storefronts', { name: `${M} Store`, slug: `bkp-store-${stamp}`, products: [{ productId: ids.product, featured: true, sortOrder: 0 }] }, d => d.storefront?.id);
    const accounts = await req('/api/accounting/accounts', { token });
    const cash = (accounts.data.accounts || []).find(x => x.code === '1000');
    const equity = (accounts.data.accounts || []).find(x => x.code === '3000');
    if (cash && equity) await post('journal', '/api/accounting/journals', { date: '2026-12-21', description: `${M} capital`, lines: [{ accountId: cash.id, debit: 1000, credit: 0 }, { accountId: equity.id, debit: 0, credit: 1000 }] }, d => d.journal?.id);
  }
  return ids;
}

try {
  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }

  // ---- Setup: owner with 2 companies, other user with company 3 + admin in 1 ----
  const ownerEmail = `bkp-owner-${stamp}@example.test`;
  const s1 = await req('/api/auth/signup', { method: 'POST', body: { email: ownerEmail, password: 'bkp-password-1', name: 'Bkp Owner', companyName: 'BKP One' } });
  check('setup: signup company 1', s1.status === 201 && s1.data.token, JSON.stringify(s1.data).slice(0, 200));
  const T1 = s1.data.token, company1 = s1.data.user.companyId, ownerId = s1.data.user.id;
  await req('/api/company-settings', { method: 'PUT', token: T1, body: { currencyCode: 'USD', currencySymbol: '$', zatcaEnabled: false } });
  const ids1 = await seedCompany(T1, 'BKPA', true);

  const s2 = await req('/api/workspaces', { method: 'POST', token: T1, body: { companyName: 'BKP Two' } });
  check('setup: create company 2', s2.status === 201 && s2.data.token, JSON.stringify(s2.data).slice(0, 200));
  const T2 = s2.data.token, company2 = s2.data.user.companyId;
  const ids2 = await seedCompany(T2, 'BKPB', false);

  const s3 = await req('/api/auth/signup', { method: 'POST', body: { email: `bkp-other-${stamp}@example.test`, password: 'bkp-password-1', name: 'Bkp Other', companyName: 'BKP Three' } });
  const T3 = s3.data.token, company3 = s3.data.user.companyId, otherId = s3.data.user.id;
  await seedCompany(T3, 'BKPC', false);
  // Other user becomes admin (non-owner) in company 1.
  await sql('INSERT INTO memberships(company_id,user_id,role,is_active) VALUES(?,?,?,1)', [company1, otherId, 'admin']);
  const adminSwitch = await req('/api/workspaces/switch', { method: 'POST', token: T3, body: { companyId: company1 } });
  const TAdmin = adminSwitch.data.token;
  check('setup: admin (non-owner) session in company 1', adminSwitch.status === 200 && adminSwitch.data.user?.role === 'admin', JSON.stringify(adminSwitch.data).slice(0, 200));

  // Secret-bearing preserved rows + ephemeral token, planted directly.
  await sql(`INSERT INTO integration_settings(company_id,whatsapp_access_token_enc,whatsapp_access_token_hint) VALUES(?,?,?)
    ON CONFLICT(company_id) DO UPDATE SET whatsapp_access_token_enc=excluded.whatsapp_access_token_enc, whatsapp_access_token_hint=excluded.whatsapp_access_token_hint`,
    [company1, 'ENCSECRET-whatsapp-token', 'oken']);
  await sql(`INSERT INTO payment_gateway_settings(company_id,stripe_secret_key_enc,stripe_secret_key_hint) VALUES(?,?,?)
    ON CONFLICT(company_id) DO UPDATE SET stripe_secret_key_enc=excluded.stripe_secret_key_enc`,
    [company1, 'ENCSECRET-stripe-key', 'key1']);
  await sql(`INSERT INTO zatca_phase2_settings(company_id,private_key_enc,last_icv,last_hash) VALUES(?,?,7,'hashchain')
    ON CONFLICT(company_id) DO UPDATE SET private_key_enc=excluded.private_key_enc,last_icv=7,last_hash='hashchain'`,
    [company1, 'ENCSECRET-zatca-private']);
  await sql('INSERT INTO biometric_api_keys(id,company_id,name,key_hash,key_hint) VALUES(?,?,?,?,?)',
    ['bkp-bio-1', company1, 'Door', 'KEYHASHSECRET-bio', 'bio1']);
  await sql('INSERT INTO auth_tokens(id,user_id,kind,token_hash,expires_at) VALUES(?,?,?,?,?)',
    ['bkp-auth-1', ownerId, 'password_reset', 'TOKENHASHSECRET-reset', '2027-01-01T00:00:00Z']);
  await sql('UPDATE storefronts SET visit_count=42 WHERE company_id=?', [company1]);

  // ---- Preview + classification completeness ----
  const preview = await req('/api/backup/preview', { token: T1 });
  check('preview: 200, 2 owned companies, 1 excluded',
    preview.status === 200 && preview.data.companies.length === 2 && preview.data.excludedCompanyCount === 1,
    JSON.stringify(preview.data).slice(0, 250));
  const allTables = Object.keys(preview.data.counts || {});
  const classified = [...preview.data.preservedTables, ...preview.data.zeroedTables, ...preview.data.unclassifiedTables];
  check('preview: every table classified, none unclassified/unscopable',
    classified.length === allTables.length && preview.data.unclassifiedTables.length === 0 && preview.data.unscopableTables.length === 0,
    `tables=${allTables.length} classified=${classified.length} unclassified=${preview.data.unclassifiedTables} unscopable=${preview.data.unscopableTables}`);
  check('preview: seeded counts visible (contacts/products/invoices across 2 companies)',
    preview.data.counts.contacts === 2 && preview.data.counts.products === 2 && preview.data.counts.invoices >= 2 && preview.data.totalRowsToZero > 40,
    JSON.stringify({ c: preview.data.counts.contacts, p: preview.data.counts.products, i: preview.data.counts.invoices, total: preview.data.totalRowsToZero }));
  check('preview: no fresh backup yet', preview.data.backupFresh === false && preview.data.lastBackupExportAt === null);

  // ---- Guards before any backup ----
  const resetNoBackup = await req('/api/backup/reset', { method: 'POST', token: T1, body: { confirmPhrase: 'RESET ALL DATA' } });
  check('guard: reset without fresh backup blocked 409', resetNoBackup.status === 409 && resetNoBackup.data.code === 'BACKUP_REQUIRED', JSON.stringify(resetNoBackup.data));
  const resetWrong = await req('/api/backup/reset', { method: 'POST', token: T1, body: { confirmPhrase: 'reset all data', overrideNoBackup: true } });
  check('guard: wrong-case phrase blocked 400', resetWrong.status === 400, JSON.stringify(resetWrong.data));
  const unauth = await req('/api/backup/preview');
  check('guard: unauthenticated 401', unauth.status === 401, `status=${unauth.status}`);
  for (const [label, path, method, body] of [
    ['preview', '/api/backup/preview', 'GET'], ['export', '/api/backup/export', 'POST', {}],
    ['reset', '/api/backup/reset', 'POST', { confirmPhrase: 'RESET ALL DATA', overrideNoBackup: true }],
    ['restore', '/api/backup/restore', 'POST', { confirmPhrase: 'RESTORE BACKUP DATA', backup: {} }],
  ]) {
    const r = await req(path, { method, token: TAdmin, body });
    check(`guard: non-owner admin ${label} 403`, r.status === 403, `status=${r.status} ${r.text.slice(0, 140)}`);
  }

  // ---- Export ----
  const exp = await req('/api/backup/export', { method: 'POST', token: T1, body: {} });
  check('export: 200 with manifest', exp.status === 200 && exp.data.manifest?.format === 'fieldnote-backup', exp.text.slice(0, 200));
  const manifest = exp.data.manifest, tables = exp.data.tables;
  check('export: manifest companies/schema/counts',
    manifest.companies.length === 2 && manifest.excludedCompanyCount === 1 && !!manifest.schemaVersion
    && manifest.totalRows === Object.values(tables).reduce((a, rows) => a + rows.length, 0)
    && Object.entries(manifest.tableCounts).every(([t, n]) => tables[t].length === n),
    JSON.stringify({ companies: manifest.companies.length, total: manifest.totalRows }));
  check('export: counts match preview per table',
    allTables.every(t => manifest.tableCounts[t] === preview.data.counts[t]),
    JSON.stringify(allTables.filter(t => manifest.tableCounts[t] !== preview.data.counts[t])));
  check('export: both owned companies present, unowned company absent',
    exp.text.includes('BKPA Customer') && exp.text.includes('BKPB Customer') && !exp.text.includes('BKPC'),
    'marker check failed');
  check('export: secrets redacted (enc/hash values absent, fields null, hints kept)',
    !exp.text.includes('ENCSECRET') && !exp.text.includes('KEYHASHSECRET') && !exp.text.includes('TOKENHASHSECRET')
    && tables.users.every(u => u.password_hash === null)
    && tables.integration_settings.every(r => r.whatsapp_access_token_enc === null)
    && tables.integration_settings.some(r => r.whatsapp_access_token_hint === 'oken')
    && manifest.redactedColumns.users?.includes('password_hash'),
    JSON.stringify(manifest.redactedColumns).slice(0, 250));
  check('export: document contents included', exp.text.includes(Buffer.from('BKPA document body').toString('base64')));
  const preview2 = await req('/api/backup/preview', { token: T1 });
  check('export: fresh-backup evidence recorded', preview2.data.backupFresh === true && !!preview2.data.lastBackupExportAt);

  // ---- Reset ----
  const resetWrong2 = await req('/api/backup/reset', { method: 'POST', token: T1, body: { confirmPhrase: 'RESET' } });
  const contactsAfterWrong = await req('/api/contacts', { token: T1 });
  check('reset: wrong phrase blocked, data intact',
    resetWrong2.status === 400 && contactsAfterWrong.data.contacts?.length === 1,
    `status=${resetWrong2.status} contacts=${contactsAfterWrong.data.contacts?.length}`);
  const preservedBefore = Object.fromEntries(preview.data.preservedTables.map(t => [t, preview.data.counts[t]]));
  const reset = await req('/api/backup/reset', { method: 'POST', token: T1, body: { confirmPhrase: 'RESET ALL DATA' } });
  check('reset: succeeds with fresh backup + exact phrase',
    reset.status === 200 && reset.data.ok && reset.data.totalDeleted > 40 && reset.data.overrideUsed === false,
    JSON.stringify(reset.data).slice(0, 250));
  const after = await req('/api/backup/preview', { token: T1 });
  const nonzeroZeroed = after.data.zeroedTables.filter(t => t !== 'audit_log' && after.data.counts[t] !== 0);
  check('reset: every zeroed table = 0 (except audit evidence)',
    nonzeroZeroed.length === 0, `nonzero: ${nonzeroZeroed.map(t => `${t}=${after.data.counts[t]}`).join(',')}`);
  check('reset: audit keeps backup_export + data_reset per company (4 rows)',
    after.data.counts.audit_log === 4, `audit=${after.data.counts.audit_log}`);
  const preservedDiff = after.data.preservedTables.filter(t => after.data.counts[t] !== preservedBefore[t]);
  check('reset: preserved table counts unchanged', preservedDiff.length === 0,
    preservedDiff.map(t => `${t}:${preservedBefore[t]}->${after.data.counts[t]}`).join(','));
  for (const [label, token] of [['company1', T1], ['company2', T2]]) {
    const c = await req('/api/contacts', { token });
    const p = await req('/api/inventory/products', { token });
    const i = await req('/api/invoices', { token });
    check(`reset: ${label} lists empty`, c.data.contacts?.length === 0 && p.data.products?.length === 0 && i.data.invoices?.length === 0,
      JSON.stringify({ c: c.data.contacts?.length, p: p.data.products?.length, i: i.data.invoices?.length }));
  }
  const c3 = await req('/api/contacts', { token: T3 });
  check('reset: unowned company 3 data untouched', c3.data.contacts?.length === 1 && c3.text.includes('BKPC Customer'), c3.text.slice(0, 160));
  const login = await req('/api/auth/login', { method: 'POST', body: { email: ownerEmail, password: 'bkp-password-1' } });
  check('reset: owner login still works', login.status === 200 && !!login.data.token, JSON.stringify(login.data).slice(0, 160));
  const settings = await req('/api/company-settings', { token: T1 });
  check('reset: company settings preserved (USD)', settings.data.settings?.currencyCode === 'USD', JSON.stringify(settings.data.settings).slice(0, 160));
  const [integ] = await sql('SELECT whatsapp_access_token_enc FROM integration_settings WHERE company_id=?', [company1]);
  const [zatca] = await sql('SELECT private_key_enc,last_icv FROM zatca_phase2_settings WHERE company_id=?', [company1]);
  const [bio] = await sql('SELECT key_hash FROM biometric_api_keys WHERE company_id=?', [company1]);
  const [store] = await sql('SELECT visit_count FROM storefronts WHERE company_id=?', [company1]);
  check('reset: encrypted secrets + ZATCA ICV + biometric key preserved, visit_count zeroed',
    integ?.whatsapp_access_token_enc === 'ENCSECRET-whatsapp-token' && zatca?.private_key_enc === 'ENCSECRET-zatca-private'
    && Number(zatca?.last_icv) === 7 && bio?.key_hash === 'KEYHASHSECRET-bio' && Number(store?.visit_count) === 0,
    JSON.stringify({ integ, zatca, bio, store }));

  // ---- Restore ----
  const restoreWrong = await req('/api/backup/restore', { method: 'POST', token: T1, body: { confirmPhrase: 'RESTORE', backup: exp.data } });
  check('restore: wrong phrase blocked 400', restoreWrong.status === 400, JSON.stringify(restoreWrong.data));
  const restoreBad = await req('/api/backup/restore', { method: 'POST', token: T1, body: { confirmPhrase: 'RESTORE BACKUP DATA', backup: { manifest: { format: 'nope' }, tables: {} } } });
  check('restore: non-backup file blocked 400', restoreBad.status === 400, JSON.stringify(restoreBad.data));
  const restore = await req('/api/backup/restore', { method: 'POST', token: T1, body: { confirmPhrase: 'RESTORE BACKUP DATA', backup: exp.data } });
  check('restore: succeeds', restore.status === 200 && restore.data.ok && restore.data.totalInserted > 40,
    JSON.stringify(restore.data).slice(0, 300));
  const afterRestore = await req('/api/backup/preview', { token: T1 });
  const countDiffs = afterRestore.data.zeroedTables.filter(t =>
    t !== 'audit_log' && t !== 'auth_tokens' && afterRestore.data.counts[t] !== manifest.tableCounts[t]);
  check('restore: zeroed counts back to exported counts (except audit/auth_tokens)',
    countDiffs.length === 0, countDiffs.map(t => `${t}:${manifest.tableCounts[t]}->${afterRestore.data.counts[t]}`).join(','));
  check('restore: auth_tokens skipped, audit history + restore entry present',
    afterRestore.data.counts.auth_tokens === 0 && afterRestore.data.counts.audit_log >= manifest.tableCounts.audit_log,
    JSON.stringify({ auth: afterRestore.data.counts.auth_tokens, audit: afterRestore.data.counts.audit_log, was: manifest.tableCounts.audit_log }));
  const [invite] = await sql('SELECT revoked_at,token_hash FROM workspace_invitations WHERE company_id=?', [company1]);
  const [portal] = await sql('SELECT revoked_at FROM portal_tokens WHERE company_id=?', [company1]);
  check('restore: invitation/portal rows back but revoked with fresh hash',
    !!invite?.revoked_at && !!portal?.revoked_at && invite.token_hash !== 'TOKENHASHSECRET-reset',
    JSON.stringify({ invite, portal }));
  const contactsBack = await req('/api/contacts', { token: T1 });
  const invoicesBack = await req('/api/invoices', { token: T1 });
  const login2 = await req('/api/auth/login', { method: 'POST', body: { email: ownerEmail, password: 'bkp-password-1' } });
  check('restore: business data visible again, login works',
    contactsBack.text.includes('BKPA Customer') && invoicesBack.data.invoices?.length >= 1 && login2.status === 200,
    JSON.stringify({ c: contactsBack.data.contacts?.length, i: invoicesBack.data.invoices?.length, login: login2.status }));
  const restore2 = await req('/api/backup/restore', { method: 'POST', token: T1, body: { confirmPhrase: 'RESTORE BACKUP DATA', backup: exp.data } });
  const afterRestore2 = await req('/api/backup/preview', { token: T1 });
  check('restore: second restore replaces cleanly (idempotent counts)',
    restore2.status === 200 && afterRestore2.data.counts.contacts === manifest.tableCounts.contacts
    && afterRestore2.data.counts.invoices === manifest.tableCounts.invoices,
    JSON.stringify({ status: restore2.status, contacts: afterRestore2.data.counts.contacts }));

  // ---- Unclassified future table safety ----
  await sql('CREATE TABLE zz_future_data (id TEXT PRIMARY KEY, company_id TEXT, note TEXT)');
  await sql('INSERT INTO zz_future_data(id,company_id,note) VALUES(?,?,?),(?,?,?)',
    ['zz1', company1, 'owned-row', 'zz3', company3, 'unowned-row']);
  const previewZ = await req('/api/backup/preview', { token: T1 });
  check('unclassified: preview names the future table',
    previewZ.data.unclassifiedTables.includes('zz_future_data'), JSON.stringify(previewZ.data.unclassifiedTables));
  const expZ = await req('/api/backup/export', { method: 'POST', token: T1, body: {} });
  check('unclassified: exported scoped to owned companies only',
    expZ.data.tables.zz_future_data?.length === 1 && expZ.data.tables.zz_future_data[0].note === 'owned-row',
    JSON.stringify(expZ.data.tables.zz_future_data));
  const resetZ = await req('/api/backup/reset', { method: 'POST', token: T1, body: { confirmPhrase: 'RESET ALL DATA' } });
  const zzRows = await sql('SELECT id FROM zz_future_data ORDER BY id');
  const finalPreview = await req('/api/backup/preview', { token: T1 });
  check('unclassified: reset leaves it untouched while zeroing classified data',
    resetZ.status === 200 && resetZ.data.unclassifiedTables.includes('zz_future_data')
    && zzRows.length === 2 && finalPreview.data.counts.contacts === 0,
    JSON.stringify({ status: resetZ.status, zz: zzRows.length, contacts: finalPreview.data.counts.contacts }));
  await sql('DROP TABLE zz_future_data');
  const login3 = await req('/api/auth/login', { method: 'POST', body: { email: ownerEmail, password: 'bkp-password-1' } });
  check('final: owner login still works after second reset', login3.status === 200 && !!login3.data.token);
} catch (e) {
  check('backup-reset suite completed without crash', false, `${e.stack || e}\n${serverLog.slice(-800)}`);
} finally {
  server.kill();
  direct.close();
  rmSync(dir, { recursive: true, force: true });
}
const passed = results.filter(r => r.ok).length;
console.log(`\n${passed}/${results.length} backup-reset checks passed`);
process.exit(passed === results.length ? 0 : 1);
