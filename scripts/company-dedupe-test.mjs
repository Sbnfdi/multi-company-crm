// Phase 1: duplicate company prevention + safe dedupe tool.
// Same owner + same normalised name ("Company2" == "Company 2" ==
// "company-2") must be refused on create and on rename, concurrent
// creates must not both win, and legacy duplicates (seeded directly,
// as they exist in production) must be reportable and resolvable:
// empty copy archives without deleting, non-empty copy blocks archive
// with a clear report and resolves by rename with data preserved.
// Spawns the API against an isolated temp SQLite DB. No real data.
// Usage: node scripts/company-dedupe-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createClient } from '@libsql/client';

const port = 5700 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-dedupe-'));
const dbPath = join(dir, 'crm.db');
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
    JWT_SECRET: 'company-dedupe-throwaway-secret-0123456789',
    TURSO_DATABASE_URL: `file:${dbPath}`,
    TURSO_AUTH_TOKEN: '',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'company-dedupe-throwaway-key-0123456789',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

async function signup(label, companyName) {
  return req('/api/auth/signup', {
    method: 'POST',
    body: { email: `dedupe-${label}-${stamp}@example.test`, password: 'dedupe-password-1', name: `Owner ${label}`, companyName },
  });
}
const workspaces = async token => (await req('/api/workspaces', { token })).data.workspaces || [];
const duplicates = async token => (await req('/api/workspaces/duplicates', { token })).data;
const resolve = (token, body) => req('/api/workspaces/duplicates/resolve', { method: 'POST', token, body });

try {
  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }

  // --- Prevention: normalised variants of an owned name are refused ---
  const owner = await signup('owner', 'Company2');
  check('signup creates Company2', owner.status === 201, JSON.stringify(owner.data).slice(0, 200));
  const O = owner.data.token, ownerId = owner.data.user.id, keepId = owner.data.user.companyId;
  for (const variant of ['company2', 'Company 2', 'company-2', '  COMPANY   2  ']) {
    const r = await req('/api/workspaces', { method: 'POST', token: O, body: { companyName: variant } });
    check(`create "${variant.trim()}" refused as duplicate`, r.status === 409 && r.data.code === 'DUPLICATE_COMPANY', JSON.stringify(r));
  }
  check('still exactly one Company2 workspace', (await workspaces(O)).filter(w => w.name === 'Company2').length === 1);

  // Concurrent creates of one new name: exactly one wins.
  const race = await Promise.all([
    req('/api/workspaces', { method: 'POST', token: O, body: { companyName: 'Race Co' } }),
    req('/api/workspaces', { method: 'POST', token: O, body: { companyName: 'race-co' } }),
  ]);
  check('concurrent duplicate creates: one 201, one 409',
    race.map(r => r.status).sort().join(',') === '201,409', JSON.stringify(race.map(r => r.status)));

  // Same name under a different owner is a different company.
  const other = await signup('other', 'Company2');
  check('different owner may own Company2', other.status === 201, JSON.stringify(other.data).slice(0, 200));

  // A non-owner admin of Company2 may still create their own Company2,
  // and sees none of the owner's duplicates.
  const admin = await signup('admin', 'Admin Own Co');
  const addAdmin = await req('/api/workspaces/members', {
    method: 'POST', token: O, body: { email: `dedupe-admin-${stamp}@example.test`, role: 'admin' },
  });
  check('admin added to Company2', addAdmin.status < 300, JSON.stringify(addAdmin));
  const adminInCompany2 = await req('/api/workspaces/switch', { method: 'POST', token: admin.data.token, body: { companyId: keepId } });
  const adminCreates = await req('/api/workspaces', { method: 'POST', token: adminInCompany2.data.token, body: { companyName: 'Company2' } });
  check('non-owner admin may create own Company2', adminCreates.status === 201, JSON.stringify(adminCreates).slice(0, 200));
  check('admin duplicate report is empty (owner-only)', (await duplicates(admin.data.token)).groups.length === 0);

  // Symbols-only names have no identity to guard.
  const symbols = await req('/api/workspaces', { method: 'POST', token: O, body: { companyName: '!!' } });
  check('symbols-only company name refused', symbols.status === 400, JSON.stringify(symbols));

  // --- Rename via Settings cannot create a duplicate ---
  const otherCo = await req('/api/workspaces', { method: 'POST', token: O, body: { companyName: 'Other Co' } });
  const otherToken = otherCo.data.token;
  const badRename = await req('/api/company-settings', { method: 'PUT', token: otherToken, body: { displayName: 'Company 2' } });
  check('settings rename into duplicate refused', badRename.status === 409 && badRename.data.code === 'DUPLICATE_COMPANY', JSON.stringify(badRename));
  const goodRename = await req('/api/company-settings', { method: 'PUT', token: otherToken, body: { displayName: 'Other Company' } });
  check('settings rename to free name works', goodRename.status === 200, JSON.stringify(goodRename).slice(0, 200));
  const afterRename = await req('/api/workspaces', { method: 'POST', token: O, body: { companyName: 'other-company' } });
  check('renamed name is guarded too', afterRename.status === 409, JSON.stringify(afterRename));

  // --- Legacy duplicates, seeded directly as production has them ---
  const raw = createClient({ url: `file:${dbPath}` });
  async function seedLegacyDuplicate(name, { withContact = false } = {}) {
    const id = randomUUID();
    await raw.batch([
      { sql: 'INSERT INTO companies(id,name,slug,name_key,created_at) VALUES(?,?,?,?,datetime(\'now\',\'+1 second\'))',
        args: [id, name, `legacy-${id.slice(0, 8)}`, 'company2'] },
      { sql: "INSERT INTO memberships(company_id,user_id,role) VALUES(?,?,'owner')", args: [id, ownerId] },
      { sql: "INSERT INTO company_settings(company_id,display_name,currency_code,currency_symbol) VALUES(?,?,'SAR','ر.س')", args: [id, name] },
      ...(withContact
        ? [{ sql: "INSERT INTO contacts(id,company_id,name,stage) VALUES(?,?,?,'customer')", args: [randomUUID(), id, 'Legacy Customer'] }]
        : []),
    ], 'write');
    return id;
  }
  const emptyDupId = await seedLegacyDuplicate('Company 2');
  const fullDupId = await seedLegacyDuplicate('company-2', { withContact: true });

  const report = await duplicates(O);
  const group = report.groups.find(g => g.nameKey === 'company2');
  check('report groups all three Company2 copies', group?.companies.length === 3, JSON.stringify(report).slice(0, 300));
  const emptyReport = group?.companies.find(c => c.id === emptyDupId);
  const fullReport = group?.companies.find(c => c.id === fullDupId);
  check('empty duplicate reported empty + archivable', emptyReport?.empty === true && emptyReport?.canArchive === true, JSON.stringify(emptyReport));
  check('non-empty duplicate reported with counts, not archivable',
    fullReport?.empty === false && fullReport?.canArchive === false && fullReport?.counts?.contacts === 1,
    JSON.stringify(fullReport));

  // Non-owner cannot resolve the owner's duplicates.
  const adminResolve = await resolve(admin.data.token, { keepCompanyId: keepId, duplicateCompanyId: emptyDupId, action: 'archive' });
  check('non-owner resolve refused', adminResolve.status === 403, JSON.stringify(adminResolve));

  // Archiving the non-empty copy blocks with a clear report, changes nothing.
  const archiveFull = await resolve(O, { keepCompanyId: keepId, duplicateCompanyId: fullDupId, action: 'archive' });
  check('archive non-empty blocked with report',
    archiveFull.status === 409 && archiveFull.data.code === 'DUPLICATE_NOT_EMPTY' && archiveFull.data.report?.counts?.contacts === 1,
    JSON.stringify(archiveFull).slice(0, 300));

  // Renaming it to a colliding name blocks; to a free name preserves data.
  const renameClash = await resolve(O, { keepCompanyId: keepId, duplicateCompanyId: fullDupId, action: 'rename', newName: 'Race Co' });
  check('rename duplicate into another owned name refused', renameClash.status === 409, JSON.stringify(renameClash));
  const renamed = await resolve(O, { keepCompanyId: keepId, duplicateCompanyId: fullDupId, action: 'rename', newName: 'Company2 Trading' });
  check('rename non-empty duplicate works', renamed.status === 200, JSON.stringify(renamed));
  const inRenamed = await req('/api/workspaces/switch', { method: 'POST', token: O, body: { companyId: fullDupId } });
  const contacts = await req('/api/contacts', { token: inRenamed.data.token });
  check('renamed duplicate keeps its records', (contacts.data.contacts || []).some(c => c.name === 'Legacy Customer'),
    JSON.stringify(contacts.data).slice(0, 200));

  // Archiving the empty copy: hidden everywhere, nothing deleted.
  const archived = await resolve(O, { keepCompanyId: keepId, duplicateCompanyId: emptyDupId, action: 'archive' });
  check('archive empty duplicate works', archived.status === 200 && archived.data.duplicate?.archived === true, JSON.stringify(archived));
  check('archived copy leaves the switcher', !(await workspaces(O)).some(w => w.id === emptyDupId));
  const switchArchived = await req('/api/workspaces/switch', { method: 'POST', token: O, body: { companyId: emptyDupId } });
  check('switching into archived copy refused', switchArchived.status === 403, JSON.stringify(switchArchived));
  const after = await duplicates(O);
  check('no duplicate groups remain; archived copy listed as preserved',
    after.groups.length === 0 && after.archived.some(c => c.id === emptyDupId), JSON.stringify(after).slice(0, 300));
  const recreate = await req('/api/workspaces', { method: 'POST', token: O, body: { companyName: 'Company2' } });
  check('keeper still blocks a fresh Company2', recreate.status === 409, JSON.stringify(recreate));
  const archivedRow = await raw.execute({ sql: 'SELECT archived_at FROM companies WHERE id = ?', args: [emptyDupId] });
  check('archived row preserved in database', !!archivedRow.rows[0]?.archived_at);

  // Current-workspace duplicate: settings still save, archive waits for switch.
  const currentDupId = await seedLegacyDuplicate('Company2');
  const inDup = await req('/api/workspaces/switch', { method: 'POST', token: O, body: { companyId: currentDupId } });
  const settingsInDup = await req('/api/company-settings', {
    method: 'PUT', token: inDup.data.token, body: { displayName: 'Company2', currencyCode: 'SAR' },
  });
  check('settings save inside legacy duplicate not blocked', settingsInDup.status === 200, JSON.stringify(settingsInDup).slice(0, 200));
  const archiveCurrent = await resolve(inDup.data.token, { keepCompanyId: keepId, duplicateCompanyId: currentDupId, action: 'archive' });
  check('archiving current workspace blocked with guidance',
    archiveCurrent.status === 409 && archiveCurrent.data.code === 'DUPLICATE_IS_CURRENT', JSON.stringify(archiveCurrent).slice(0, 200));
  const archiveAfterSwitch = await resolve(O, { keepCompanyId: keepId, duplicateCompanyId: currentDupId, action: 'archive' });
  check('archive works after switching to keeper', archiveAfterSwitch.status === 200, JSON.stringify(archiveAfterSwitch));
  const deadToken = await req('/api/workspaces', { token: inDup.data.token });
  check('archived workspace token no longer authenticates', deadToken.status === 401, JSON.stringify(deadToken).slice(0, 200));

  // Archived: hidden from backup by default, switch blocked with code,
  // unarchive owner-only (clash refused, unique name restores access).
  check('switch archived carries ARCHIVED_COMPANY code', switchArchived.data.code === 'ARCHIVED_COMPANY', JSON.stringify(switchArchived));
  const backupPreview = await req('/api/backup/preview', { token: O });
  check('backup preview excludes archived by default',
    backupPreview.status === 200 && !backupPreview.data.companies.some(c => c.id === emptyDupId)
      && backupPreview.data.archivedCompanyCount >= 2,
    JSON.stringify(backupPreview.data.companies));
  const unarchiveClash = await req('/api/workspaces/duplicates/unarchive', { method: 'POST', token: O, body: { companyId: emptyDupId } });
  check('unarchive into duplicate name refused', unarchiveClash.status === 409, JSON.stringify(unarchiveClash));
  const soloId = await seedLegacyDuplicate('Solo Archived Co');
  await raw.execute({ sql: 'UPDATE companies SET archived_at = CURRENT_TIMESTAMP WHERE id = ?', args: [soloId] });
  check('archived unique copy hidden from switcher', !(await workspaces(O)).some(w => w.id === soloId));
  const unarchiveByAdmin = await req('/api/workspaces/duplicates/unarchive', { method: 'POST', token: admin.data.token, body: { companyId: soloId } });
  check('non-owner unarchive refused', unarchiveByAdmin.status === 403, JSON.stringify(unarchiveByAdmin));
  const unarchived = await req('/api/workspaces/duplicates/unarchive', { method: 'POST', token: O, body: { companyId: soloId } });
  check('owner unarchive works', unarchived.status === 200 && unarchived.data.company?.archived === false, JSON.stringify(unarchived));
  check('unarchived copy back in switcher', (await workspaces(O)).some(w => w.id === soloId));
  const switchSolo = await req('/api/workspaces/switch', { method: 'POST', token: O, body: { companyId: soloId } });
  check('switch into unarchived copy works', switchSolo.status === 200, JSON.stringify(switchSolo).slice(0, 200));

  raw.close();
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
