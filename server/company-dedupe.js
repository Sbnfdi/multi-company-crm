// Phase 1 (duplicate Company2): one owner must never end up with two
// active companies whose names are the same once normalised, and legacy
// duplicates get a safe, owner-only way out.
//
// Normalisation is deliberately aggressive about presentation and strict
// about identity: case, spacing, punctuation, Latin accents and common
// Arabic letter variants do not make a new company ("Company2",
// "Company 2", "company-2" and "COMPANY  2" are one name), while the
// letters/digits themselves must match exactly.
//
// Prevention is two-layered:
//   1. an application check against the owner's active companies, and
//   2. company_name_guards(owner_id, name_key) inserted in the SAME batch
//      as the company + owner membership, so two concurrent creates
//      cannot both win — the loser's batch rolls back on the guard PK.
// Existing duplicates (created before the guard, or via a rename) hold a
// guard only on the oldest copy; the dedupe tool below reports every
// copy and resolves them without deleting anything:
//   - archive: only an EMPTY duplicate (no business rows in any
//     company-scoped table, no other members). Archiving hides it from
//     switchers/login and kills its tokens/invitations/storefront, but
//     every row stays in the database and in owner backups.
//   - rename: a non-empty duplicate keeps all of its data under a new,
//     non-colliding name. Automatic merge is refused: document numbers,
//     settings and ZATCA identity would collide, so merging two live
//     companies is a manual, reported decision — never a silent one.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export function normalizeCompanyName(name) {
  return String(name ?? '')
    .normalize('NFKC')
    .toLowerCase()
    // Arabic presentation variants: tatweel + vowel marks carry no identity.
    .replace(/[\u0640\u064B-\u065F\u0670]/g, '')
    .replace(/[\u0625\u0623\u0622\u0671]/g, '\u0627') // alef variants -> alef
    .replace(/\u0649/g, '\u064A') // alef maksura -> yeh
    .replace(/\u0624/g, '\u0648') // waw hamza -> waw
    .replace(/\u0626/g, '\u064A') // yeh hamza -> yeh
    .replace(/\u0629/g, '\u0647') // teh marbuta -> heh
    // Latin accents: Cafe with an accent == Cafe without.
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]/g, '')
    // Spacing/punctuation/symbols are presentation, not identity.
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

export const isConstraintError = e => /unique|constraint/i.test(String(e?.message || e || ''));

// Tables whose rows are setup/history, not business data. A duplicate
// holding only these is empty: archiving it loses no records (and the
// rows themselves are preserved either way — archive never deletes).
const SETUP_TABLES = new Set([
  'memberships', 'company_settings', 'company_modules', 'integration_settings',
  'role_permissions', 'approval_rules', 'barcode_sequences', 'accounting_periods',
  'hr_payroll_settings', 'payment_gateway_settings', 'zatca_phase2_settings',
  'accounts', 'branches', 'warehouses', 'company_name_guards',
]);
const HISTORY_TABLES = new Set([
  'activities', 'audit_log', 'notifications', 'workspace_invitations',
  'whatsapp_message_dedupe',
]);

let companyScopedTablesCache = null;
async function companyScopedTables(db) {
  if (companyScopedTablesCache) return companyScopedTablesCache;
  const tables = await db.execute(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const scoped = [];
  for (const { name } of tables.rows) {
    if (!/^[a-z0-9_]+$/i.test(name)) continue;
    const cols = await db.execute(`PRAGMA table_info(${name})`);
    if (cols.rows.some(c => c.name === 'company_id')) scoped.push(name);
  }
  companyScopedTablesCache = scoped;
  return scoped;
}

export async function ownedCompanies(db, userId, { archived = false } = {}) {
  const r = await db.execute({
    sql: `SELECT c.id, c.name, c.created_at, c.archived_at FROM memberships m
      JOIN companies c ON c.id = m.company_id
      WHERE m.user_id = ? AND m.role = 'owner' AND m.is_active = 1
        AND c.archived_at IS ${archived ? 'NOT NULL' : 'NULL'}
      ORDER BY c.created_at, c.id`,
    args: [userId],
  });
  return r.rows;
}

// The owner's other active company with the same normalised name, if any.
export async function findOwnedDuplicate(db, userId, name, excludeCompanyId = null) {
  const key = normalizeCompanyName(name);
  if (!key) return null;
  const owned = await ownedCompanies(db, userId);
  return owned.find(c => c.id !== excludeCompanyId && normalizeCompanyName(c.name) === key) || null;
}

export async function companyOwners(db, companyId) {
  const r = await db.execute({
    sql: `SELECT user_id FROM memberships
      WHERE company_id = ? AND role = 'owner' AND is_active = 1 ORDER BY created_at, user_id`,
    args: [companyId],
  });
  return r.rows.map(row => row.user_id);
}

// Full data report for one company: every company-scoped table is counted
// (discovered from the schema, so new modules are covered automatically),
// split into business rows that block archiving vs setup/history rows.
export async function companyDataReport(db, companyId, { currentCompanyId = null, ownerId = null } = {}) {
  const scoped = (await companyScopedTables(db)).filter(t => t !== 'memberships' && t !== 'company_name_guards');
  const countsSql = scoped
    .map(t => `SELECT '${t}' AS tbl, COUNT(*) AS n FROM ${t} WHERE company_id = ?`)
    .join(' UNION ALL ');
  const [counts, members, invitations] = await Promise.all([
    scoped.length ? db.execute({ sql: countsSql, args: scoped.map(() => companyId) }) : { rows: [] },
    db.execute({
      sql: `SELECT COUNT(*) AS total,
              SUM(CASE WHEN user_id = ? THEN 0 ELSE 1 END) AS others
            FROM memberships WHERE company_id = ? AND is_active = 1`,
      args: [ownerId, companyId],
    }),
    db.execute({
      sql: `SELECT COUNT(*) AS n FROM workspace_invitations
            WHERE company_id = ? AND accepted_at IS NULL AND revoked_at IS NULL
              AND expires_at > CURRENT_TIMESTAMP`,
      args: [companyId],
    }),
  ]);
  const business = {}, setup = {};
  let businessTotal = 0;
  for (const row of counts.rows) {
    const n = Number(row.n || 0);
    if (!n) continue;
    if (SETUP_TABLES.has(row.tbl) || HISTORY_TABLES.has(row.tbl)) setup[row.tbl] = n;
    else { business[row.tbl] = n; businessTotal += n; }
  }
  const otherMembers = Number(members.rows[0]?.others || 0);
  const pendingInvitations = Number(invitations.rows[0]?.n || 0);
  const isCurrent = companyId === currentCompanyId;
  const blockers = [];
  if (businessTotal > 0) blockers.push(`${businessTotal} business record(s) would be hidden — rename this copy instead, or move its records first.`);
  if (otherMembers > 0) blockers.push(`${otherMembers} other member(s) still use this workspace.`);
  if (isCurrent) blockers.push('This is your current workspace — switch to the copy you are keeping first.');
  return {
    companyId, isCurrent,
    memberCount: Number(members.rows[0]?.total || 0),
    otherMembers, pendingInvitations,
    businessTotal, counts: business, setupCounts: setup,
    empty: businessTotal === 0 && otherMembers === 0,
    canArchive: businessTotal === 0 && otherMembers === 0 && !isCurrent,
    blockers,
  };
}

export async function duplicateReport(db, userId, currentCompanyId) {
  const [owned, archived] = await Promise.all([
    ownedCompanies(db, userId),
    ownedCompanies(db, userId, { archived: true }),
  ]);
  const byKey = new Map();
  for (const c of owned) {
    const key = normalizeCompanyName(c.name);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(c);
  }
  const groups = [];
  for (const [nameKey, companies] of byKey) {
    if (companies.length < 2) continue;
    const reports = [];
    for (const c of companies) {
      reports.push({
        id: c.id, name: c.name, createdAt: c.created_at,
        ...(await companyDataReport(db, c.id, { currentCompanyId, ownerId: userId })),
      });
    }
    groups.push({ nameKey, name: companies[0].name, companies: reports });
  }
  return {
    groups,
    archived: archived.map(c => ({ id: c.id, name: c.name, createdAt: c.created_at, archivedAt: c.archived_at })),
  };
}

const resolveSchema = z.object({
  keepCompanyId: z.string().uuid(),
  duplicateCompanyId: z.string().uuid(),
  action: z.enum(['archive', 'rename']),
  newName: z.string().trim().min(2).max(120).optional(),
});

export function registerCompanyDedupe(app, { auth, db, recordActivity, settingsCache }) {
  // Owner-only: only companies the caller owns are ever listed or touched.
  app.get('/api/workspaces/duplicates', auth, async (req, res) => {
    try {
      res.json(await duplicateReport(db, req.identity.sub, req.identity.companyId));
    } catch (e) {
      console.error('duplicate company report failed', e);
      res.status(500).json({ error: 'Could not check for duplicate companies.' });
    }
  });

  // Owner-only unarchive: brings an archived company back into the
  // switcher/Companies/backup. Refused if an active company with the
  // same normalised name now exists (rename that one first).
  app.post('/api/workspaces/duplicates/unarchive', auth, async (req, res) => {
    const p = z.object({ companyId: z.string().uuid() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Choose the archived company to restore.' });
    try {
      const archived = await ownedCompanies(db, req.identity.sub, { archived: true });
      const company = archived.find(c => c.id === p.data.companyId);
      if (!company)
        return res.status(403).json({ error: 'Only the owner can unarchive a company, and it must be one of your archived companies.' });
      const owners = await companyOwners(db, company.id);
      for (const ownerId of owners) {
        const clash = await findOwnedDuplicate(db, ownerId, company.name, company.id);
        if (clash) return res.status(409).json({
          error: `You already have an active company named "${clash.name}". Rename it first, then unarchive this copy.`,
          code: 'DUPLICATE_COMPANY',
        });
      }
      try {
        await db.batch([
          { sql: 'UPDATE companies SET archived_at = NULL, archived_by = NULL WHERE id = ? AND archived_at IS NOT NULL', args: [company.id] },
          ...owners.map(ownerId => ({
            sql: 'INSERT INTO company_name_guards(owner_id, name_key, company_id) VALUES(?,?,?)',
            args: [ownerId, normalizeCompanyName(company.name), company.id],
          })),
          { sql: 'INSERT INTO audit_log(id, company_id, user_id, action, entity_type, entity_id, details) VALUES(?,?,?,?,?,?,?)',
            args: [randomUUID(), req.identity.companyId, req.identity.sub, 'company_unarchived', 'company', company.id,
              `Unarchived company "${company.name}" (${company.id}) by its owner.`] },
        ], 'write');
      } catch (e) {
        if (isConstraintError(e)) return res.status(409).json({
          error: `You already have an active company named "${company.name}". Rename it first, then unarchive this copy.`,
          code: 'DUPLICATE_COMPANY',
        });
        throw e;
      }
      settingsCache?.delete(company.id);
      return res.json({ ok: true, company: { id: company.id, name: company.name, archived: false } });
    } catch (e) {
      console.error('company unarchive failed', e);
      res.status(500).json({ error: 'Could not unarchive this company. Nothing was changed.' });
    }
  });

  app.post('/api/workspaces/duplicates/resolve', auth, async (req, res) => {
    const p = resolveSchema.safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Choose the copy to keep, the duplicate, and archive or rename.' });
    const { keepCompanyId, duplicateCompanyId, action } = p.data;
    if (keepCompanyId === duplicateCompanyId)
      return res.status(400).json({ error: 'The copy to keep and the duplicate must be different workspaces.' });
    try {
      const owned = await ownedCompanies(db, req.identity.sub);
      const keep = owned.find(c => c.id === keepCompanyId);
      const duplicate = owned.find(c => c.id === duplicateCompanyId);
      if (!keep || !duplicate)
        return res.status(403).json({ error: 'Only the owner can resolve duplicate companies, and both copies must be yours.' });
      if (normalizeCompanyName(keep.name) !== normalizeCompanyName(duplicate.name))
        return res.status(400).json({ error: 'Those workspaces do not have the same name, so they are not duplicates.' });

      if (action === 'rename') {
        const newName = p.data.newName;
        if (!newName) return res.status(400).json({ error: 'Enter the new name for the duplicate copy.' });
        const newKey = normalizeCompanyName(newName);
        if (!newKey) return res.status(400).json({ error: 'Enter a company name with letters or numbers.' });
        if (newKey === normalizeCompanyName(duplicate.name))
          return res.status(400).json({ error: 'That is still the same name as the copy you are keeping. Choose a different name.' });
        // Every owner of the duplicate must be free of the new name.
        const owners = await companyOwners(db, duplicateCompanyId);
        for (const ownerId of owners) {
          const clash = await findOwnedDuplicate(db, ownerId, newName, duplicateCompanyId);
          if (clash) return res.status(409).json({
            error: `An owner of this workspace already has a company named "${clash.name}". Choose another name.`,
            code: 'DUPLICATE_COMPANY',
          });
        }
        try {
          await db.batch([
            { sql: 'UPDATE companies SET name = ?, name_key = ? WHERE id = ? AND archived_at IS NULL', args: [newName, newKey, duplicateCompanyId] },
            { sql: 'UPDATE company_settings SET display_name = ? WHERE company_id = ?', args: [newName, duplicateCompanyId] },
            { sql: 'DELETE FROM company_name_guards WHERE company_id = ?', args: [duplicateCompanyId] },
            ...owners.map(ownerId => ({
              sql: 'INSERT INTO company_name_guards(owner_id, name_key, company_id) VALUES(?,?,?)',
              args: [ownerId, newKey, duplicateCompanyId],
            })),
            { sql: 'INSERT INTO audit_log(id, company_id, user_id, action, entity_type, entity_id, details) VALUES(?,?,?,?,?,?,?)',
              args: [randomUUID(), keepCompanyId, req.identity.sub, 'duplicate_company_renamed', 'company', duplicateCompanyId,
                `Renamed duplicate "${duplicate.name}" to "${newName}"; kept "${keep.name}" (${keepCompanyId}). All records preserved.`] },
          ], 'write');
        } catch (e) {
          if (isConstraintError(e)) return res.status(409).json({
            error: `You already have a company workspace named "${newName}". Choose another name.`,
            code: 'DUPLICATE_COMPANY',
          });
          throw e;
        }
        settingsCache?.delete(duplicateCompanyId);
        return res.json({ ok: true, action, duplicate: { id: duplicateCompanyId, name: newName }, keep: { id: keep.id, name: keep.name } });
      }

      // action === 'archive': empty duplicates only, re-checked atomically
      // in the UPDATE itself so a record added after the report (another
      // session) makes the archive fail instead of hiding live data.
      if (duplicateCompanyId === req.identity.companyId)
        return res.status(409).json({
          error: `Switch to "${keep.name}" first, then archive the duplicate copy.`,
          code: 'DUPLICATE_IS_CURRENT',
          report: await companyDataReport(db, duplicateCompanyId, { currentCompanyId: req.identity.companyId, ownerId: req.identity.sub }),
        });
      const report = await companyDataReport(db, duplicateCompanyId, { currentCompanyId: req.identity.companyId, ownerId: req.identity.sub });
      if (!report.empty)
        return res.status(409).json({
          error: `"${duplicate.name}" is not empty, so it cannot be archived. Rename it to keep its records, or move them into "${keep.name}" first. Nothing was changed.`,
          code: 'DUPLICATE_NOT_EMPTY', report,
        });
      const scoped = await companyScopedTables(db);
      const businessTables = scoped.filter(t => !SETUP_TABLES.has(t) && !HISTORY_TABLES.has(t));
      const notExists = businessTables
        .map(t => `AND NOT EXISTS (SELECT 1 FROM ${t} WHERE company_id = companies.id)`)
        .join(' ');
      const archived = await db.execute({
        sql: `UPDATE companies SET archived_at = CURRENT_TIMESTAMP, archived_by = ?
              WHERE id = ? AND archived_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM memberships
                                WHERE company_id = companies.id AND is_active = 1 AND user_id <> ?)
                ${notExists}`,
        args: [req.identity.sub, duplicateCompanyId, req.identity.sub],
      });
      if (!archived.rowsAffected)
        return res.status(409).json({
          error: `"${duplicate.name}" changed while archiving (new records or members), so nothing was archived. Review the fresh report.`,
          code: 'DUPLICATE_NOT_EMPTY',
          report: await companyDataReport(db, duplicateCompanyId, { currentCompanyId: req.identity.companyId, ownerId: req.identity.sub }),
        });
      // Cleanup after the archive lands: pending invitations die with the
      // workspace, its name guard is released, and the kept copy claims
      // the guard if the archived copy was the one holding it.
      await db.batch([
        { sql: `UPDATE workspace_invitations SET revoked_at = CURRENT_TIMESTAMP
                WHERE company_id = ? AND accepted_at IS NULL AND revoked_at IS NULL`, args: [duplicateCompanyId] },
        { sql: 'DELETE FROM company_name_guards WHERE company_id = ?', args: [duplicateCompanyId] },
        { sql: 'INSERT OR IGNORE INTO company_name_guards(owner_id, name_key, company_id) VALUES(?,?,?)',
          args: [req.identity.sub, normalizeCompanyName(keep.name), keepCompanyId] },
        { sql: 'INSERT INTO audit_log(id, company_id, user_id, action, entity_type, entity_id, details) VALUES(?,?,?,?,?,?,?)',
          args: [randomUUID(), keepCompanyId, req.identity.sub, 'duplicate_company_archived', 'company', duplicateCompanyId,
            `Archived empty duplicate "${duplicate.name}" (${duplicateCompanyId}); kept "${keep.name}". No records deleted.`] },
      ], 'write');
      await recordActivity(
        { ...req.identity, companyId: keepCompanyId, branchId: null },
        'duplicate_company_archived',
        `Archived empty duplicate workspace "${duplicate.name}"`);
      return res.json({
        ok: true, action,
        duplicate: { id: duplicateCompanyId, name: duplicate.name, archived: true },
        keep: { id: keep.id, name: keep.name },
        report,
      });
    } catch (e) {
      console.error('duplicate company resolve failed', e);
      res.status(500).json({ error: 'Could not resolve this duplicate company. Nothing was changed.' });
    }
  });
}
