// Phase 1B: owner-only full backup export + fresh-start reset + restore.
//
// Scope rule (tenant safety): every operation covers exactly the companies
// where the caller holds an ACTIVE 'owner' membership. A company the caller
// does not own is never exported, zeroed or restored — it is only counted
// (excludedCompanyCount) so the owner can see something was left out. The
// route guard additionally requires the caller to be owner of the company
// they are currently signed into, so admins/staff get 403 everywhere here.
//
// Classification (see docs/backup-reset.md for the human-readable list):
//   PRESERVED — identity, logins, memberships/roles, branches, settings and
//     structure/config (company settings, module toggles, role permissions,
//     approval rules, integration/payment/ZATCA/HR settings incl. encrypted
//     secrets, chart of accounts, warehouses, storefronts, shifts, leave
//     types, automation + commission rules, rentable resources, equipment,
//     document folders, wiki pages, biometric API keys, schema_migrations).
//   ZEROED — every transactional/business table (contacts, products/stock,
//     quotes/invoices/POS/payments, accounting journals/periods/budgets,
//     purchasing, expenses, contracts/recurring/installments/commissions
//     events, campaigns, projects, helpdesk, HR employees/attendance/
//     payroll, documents/signatures/portal+payment links, notifications,
//     delivery queue, invitations, auth tokens, ZATCA documents, ...).
//     audit_log is zeroed EXCEPT backup_export / data_reset /
//     backup_restore entries, so the evidence of these operations survives.
//   UNCLASSIFIED — a table added by a future phase that is in neither list:
//     exported if it can be company-scoped, but NEVER deleted or restored
//     until someone classifies it. Preview/reset responses name it loudly.
//
// Secrets: password_hash, *_token_hash / key_hash and every *_enc column
// (integration, payment-gateway and ZATCA encrypted secrets) are exported
// as null and listed in manifest.redactedColumns. Restore therefore keeps
// the CURRENT logins and encrypted secrets untouched (it only replaces
// zeroed business tables), and token-bearing rows come back revoked/expired
// with a fresh random hash — old invitation/portal/payment/signature links
// stay dead. auth_tokens are not restored at all (ephemeral).
//
// Reset guard: exact typed phrase (server-validated) AND a backup export by
// the same owner within the last 60 minutes, unless the caller explicitly
// sends overrideNoBackup:true. Restore guard: exact typed phrase; restore
// is one atomic batch (zero + re-insert), so a failure changes nothing.
import { randomUUID, randomBytes } from 'node:crypto';
import { db, SCHEMA_VERSION } from './db.js';

export const RESET_PHRASE = 'RESET ALL DATA';
export const RESTORE_PHRASE = 'RESTORE BACKUP DATA';
const BACKUP_FRESH_MS = 60 * 60 * 1000;
const AUDIT_KEEP_ACTIONS = ['backup_export', 'data_reset', 'backup_restore'];
const SECRET_COLUMN = /(password_hash|token_hash|key_hash|_enc)$/;

export const PRESERVED_TABLES = new Set([
  'companies', 'users', 'memberships', 'branches', 'branch_memberships',
  'company_settings', 'company_modules', 'role_permissions', 'approval_rules',
  'integration_settings', 'payment_gateway_settings', 'zatca_phase2_settings',
  'hr_payroll_settings', 'accounts', 'warehouses', 'storefronts',
  'storefront_slug_redirects', 'shifts', 'leave_types', 'automation_rules',
  'commission_rules', 'rentable_resources', 'equipment', 'document_folders',
  'wiki_pages', 'biometric_api_keys', 'schema_migrations',
  // Duplicate-company name guards: identity structure, like memberships —
  // a reset must never drop them or duplicates could be recreated.
  'company_name_guards',
  // Cron run history: operational record, not company business data.
  'cron_runs',
]);

export const ZEROED_TABLES = new Set([
  'accounting_periods', 'activities', 'applicants', 'approval_requests',
  'attendance', 'attendance_punches', 'audit_log', 'auth_tokens',
  'automation_runs', 'barcode_sequences', 'bills_of_materials',
  'bom_components', 'bookings', 'budgets', 'campaigns', 'commission_events',
  'commission_payouts', 'contacts', 'contract_billing_runs', 'contracts',
  'cost_layers', 'credit_notes', 'delivery_queue', 'documents', 'employees',
  'expenses', 'follow_ups', 'helpdesk_tickets', 'inbox_messages',
  'inbox_threads', 'installment_allocations', 'installment_plans',
  'installments', 'invoice_lines', 'invoice_payment_links',
  'invoice_payment_reminders', 'invoices', 'job_openings', 'journal_entries',
  'journal_lines', 'leave_requests', 'maintenance_history',
  'maintenance_orders', 'notifications', 'opportunities', 'payment_attempts',
  'payments', 'payroll_runs', 'payslips', 'performance_reviews',
  'portal_tokens', 'pos_drawer_sessions', 'pos_refunds',
  'pos_stock_exceptions', 'products', 'project_tasks', 'projects',
  'purchase_order_lines', 'purchase_orders', 'quality_actions',
  'quality_checks', 'quote_lines', 'quotes', 'recurring_invoice_runs',
  'recurring_invoice_schedules', 'sales_targets', 'signature_requests',
  'stock_allocations', 'stock_batches', 'stock_movements',
  'stock_reservations', 'stock_serials', 'storefront_orders',
  'storefront_products', 'supplier_bill_lines', 'supplier_bill_payments',
  'supplier_bills', 'suppliers', 'ticket_replies', 'time_entries',
  'whatsapp_message_dedupe', 'work_orders', 'workspace_invitations',
  'zatca_documents',
]);

// Child tables without company_id: scope through this parent FK. (Generic FK
// fallback below covers future child tables; this map pins the known ones.)
const PARENT_SCOPE = {
  auth_tokens: ['user_id', 'users'],
  bom_components: ['bom_id', 'bills_of_materials'],
  branch_memberships: ['branch_id', 'branches'],
  inbox_messages: ['thread_id', 'inbox_threads'],
  invoice_lines: ['invoice_id', 'invoices'],
  journal_lines: ['journal_entry_id', 'journal_entries'],
  purchase_order_lines: ['purchase_order_id', 'purchase_orders'],
  quote_lines: ['quote_id', 'quotes'],
  supplier_bill_lines: ['supplier_bill_id', 'supplier_bills'],
};
// Tables whose rows are never re-inserted by restore.
const RESTORE_SKIP = {
  auth_tokens: 'ephemeral password-reset/verify tokens are not restored',
};

const placeholders = n => Array.from({ length: n }, () => '?').join(',');
const jsonValue = v => (typeof v === 'bigint' ? (v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(v) : String(v)) : v);
const plainRow = row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, jsonValue(v)]));

async function chunked(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  return out;
}

// Live schema: every table, its columns (name/notnull/default/pk) and FKs.
async function tableMeta() {
  const [tables, cols, fks] = await Promise.all([
    db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"),
    db.execute(`SELECT m.name AS tbl, p.name AS col, p."notnull" AS nn, p.dflt_value AS dflt, p.pk AS pk
      FROM sqlite_master m JOIN pragma_table_info(m.name) p
      WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%' ORDER BY m.name, p.cid`),
    db.execute(`SELECT m.name AS tbl, f."from" AS col, f."table" AS ref
      FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
      WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%'`),
  ]);
  const meta = new Map();
  for (const r of tables.rows) meta.set(r.name, { name: r.name, columns: [], columnSet: new Set(), fks: [] });
  for (const r of cols.rows) {
    const t = meta.get(r.tbl); if (!t) continue;
    t.columns.push({ name: r.col, notNull: Number(r.nn) === 1, hasDefault: r.dflt !== null, pk: Number(r.pk) > 0 });
    t.columnSet.add(r.col);
  }
  for (const r of fks.rows) { const t = meta.get(r.tbl); if (t) t.fks.push({ col: r.col, ref: r.ref }); }
  return meta;
}

function classify(meta) {
  const preserved = [], zeroed = [], unclassified = [];
  for (const name of meta.keys()) {
    if (PRESERVED_TABLES.has(name)) preserved.push(name);
    else if (ZEROED_TABLES.has(name)) zeroed.push(name);
    else unclassified.push(name);
  }
  return { preserved, zeroed, unclassified };
}

// SQL condition restricting `table` to the owned companies, or null when the
// table cannot be scoped safely (then it is excluded, never guessed).
function scopeSql(table, meta, ownedIds, seen = new Set()) {
  if (!ownedIds.length || seen.has(table)) return null;
  const t = meta.get(table);
  if (!t) return null;
  const marks = placeholders(ownedIds.length);
  if (table === 'companies') return { sql: `id IN (${marks})`, args: [...ownedIds] };
  if (table === 'schema_migrations') return { sql: '1=1', args: [] };
  // Cron history is global operational data (its summaries span every
  // company): preserved across reset, never exported to a tenant.
  if (table === 'cron_runs') return { sql: '1=0', args: [] };
  if (table === 'users') return { sql: `id IN (SELECT user_id FROM memberships WHERE company_id IN (${marks}))`, args: [...ownedIds] };
  if (t.columnSet.has('company_id')) return { sql: `company_id IN (${marks})`, args: [...ownedIds] };
  const candidates = [];
  if (PARENT_SCOPE[table]) candidates.push(PARENT_SCOPE[table]);
  for (const fk of t.fks) if (!candidates.some(([c]) => c === fk.col)) candidates.push([fk.col, fk.ref]);
  for (const [col, ref] of candidates) {
    const parent = meta.get(ref);
    if (!parent || !parent.columnSet.has('id')) continue;
    const inner = scopeSql(ref, meta, ownedIds, new Set([...seen, table]));
    if (inner) return { sql: `${col} IN (SELECT id FROM ${ref} WHERE ${inner.sql})`, args: inner.args };
  }
  return null;
}

// Children-before-parents order over `tables` (FK edges inside the set).
// Restore inserts in the reverse order. Extra precedence: journal entries
// must exist before a closed accounting_periods row for their month
// (closed-period trigger), although there is no FK between them.
function deleteOrder(tables, meta) {
  const set = new Set(tables);
  const before = new Map(tables.map(t => [t, new Set()])); // t -> tables that must come after t
  const indegree = new Map(tables.map(t => [t, 0]));
  const edge = (child, parent) => {
    if (child === parent || !set.has(child) || !set.has(parent) || before.get(child).has(parent)) return;
    before.get(child).add(parent);
    indegree.set(parent, indegree.get(parent) + 1);
  };
  for (const t of tables) for (const fk of meta.get(t)?.fks || []) edge(t, fk.ref);
  edge('accounting_periods', 'journal_entries'); // delete periods first; restore inserts journals first
  const ready = tables.filter(t => indegree.get(t) === 0).sort();
  const order = [];
  while (ready.length) {
    const t = ready.shift();
    order.push(t);
    for (const parent of [...before.get(t)].sort()) {
      indegree.set(parent, indegree.get(parent) - 1);
      if (indegree.get(parent) === 0) { ready.push(parent); ready.sort(); }
    }
  }
  const cycle = tables.filter(t => !order.includes(t)).sort();
  return { order: [...order, ...cycle], cycle };
}

// Archived companies are hidden from backup/reset/restore by default:
// they are preserved in the database and the owner can unarchive them
// (Companies & branches) before backing them up. includeArchived is an
// explicit opt-in for export only.
async function ownedCompanies(userId, { includeArchived = false } = {}) {
  const [owned, archived, total] = await Promise.all([
    db.execute({
      sql: `SELECT c.id, c.name, c.slug FROM memberships m JOIN companies c ON c.id = m.company_id
        WHERE m.user_id = ? AND m.role = 'owner' AND m.is_active = 1
          ${includeArchived ? '' : 'AND c.archived_at IS NULL'} ORDER BY c.name`,
      args: [userId],
    }),
    db.execute({
      sql: `SELECT c.id, c.name, c.archived_at FROM memberships m JOIN companies c ON c.id = m.company_id
        WHERE m.user_id = ? AND m.role = 'owner' AND m.is_active = 1
          AND c.archived_at IS NOT NULL ORDER BY c.name`,
      args: [userId],
    }),
    db.execute('SELECT COUNT(*) AS n FROM companies'),
  ]);
  return {
    companies: owned.rows.map(plainRow),
    archivedCompanies: archived.rows.map(plainRow),
    archivedCompanyCount: archived.rows.length,
    excludedCompanyCount: Math.max(0, Number(total.rows[0].n) - owned.rows.length - (includeArchived ? 0 : archived.rows.length)),
  };
}

async function scopedCounts(meta, ownedIds) {
  const entries = await chunked([...meta.keys()], 25, async table => {
    const scope = scopeSql(table, meta, ownedIds);
    if (!scope) return [table, null];
    const r = await db.execute({ sql: `SELECT COUNT(*) AS n FROM ${table} WHERE ${scope.sql}`, args: scope.args });
    return [table, Number(r.rows[0].n)];
  });
  return Object.fromEntries(entries);
}

async function lastBackupAt(userId, ownedIds) {
  if (!ownedIds.length) return null;
  const r = await db.execute({
    sql: `SELECT MAX(created_at) AS at FROM audit_log
      WHERE action = 'backup_export' AND user_id = ? AND company_id IN (${placeholders(ownedIds.length)})`,
    args: [userId, ...ownedIds],
  });
  const at = r.rows[0]?.at;
  if (!at) return null;
  // audit_log.created_at is SQLite CURRENT_TIMESTAMP (UTC, 'YYYY-MM-DD HH:MM:SS').
  const ms = Date.parse(String(at).replace(' ', 'T') + 'Z');
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function auditStatements(action, identity, companies, details) {
  return companies.map(c => ({
    sql: 'INSERT INTO audit_log(id,company_id,branch_id,user_id,action,entity_type,entity_id,details) VALUES(?,?,NULL,?,?,?,NULL,?)',
    args: [randomUUID(), c.id, identity.sub, action, 'backup', details],
  }));
}

function countsDetail(label, companies, counts) {
  const nonzero = Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
  const total = Object.values(counts).reduce((a, n) => a + n, 0);
  const full = JSON.stringify({ label, companies: companies.map(c => c.name), totalRows: total, counts: nonzero });
  return full.length <= 1800 ? full : JSON.stringify({ label, companies: companies.map(c => c.name), totalRows: total, note: 'per-table counts in API response / backup manifest' });
}

// DELETE statements zeroing every zeroed table for the owned companies.
// Shared by reset and restore (restore re-inserts right after, same batch).
function zeroStatements(meta, zeroed, ownedIds) {
  const { order, cycle } = deleteOrder(zeroed, meta);
  const statements = [], tables = [];
  for (const table of order) {
    const scope = scopeSql(table, meta, ownedIds);
    if (!scope) continue; // cannot scope safely -> never delete (named in preview)
    const keep = table === 'audit_log'
      ? ` AND action NOT IN (${AUDIT_KEEP_ACTIONS.map(() => '?').join(',')})` : '';
    statements.push({
      sql: `DELETE FROM ${table} WHERE ${scope.sql}${keep}`,
      args: [...scope.args, ...(keep ? AUDIT_KEEP_ACTIONS : [])],
    });
    tables.push(table);
  }
  // Transactional counter on a preserved table.
  statements.push({
    sql: `UPDATE storefronts SET visit_count = 0 WHERE company_id IN (${placeholders(ownedIds.length)})`,
    args: [...ownedIds],
  });
  return { statements, tables, cycle };
}

export function registerBackup(app, { auth, permit }) {
  const ownerOnly = [auth, permit('owner')];

  app.get('/api/backup/preview', ...ownerOnly, async (req, res) => {
    try {
      const [{ companies, excludedCompanyCount, archivedCompanies, archivedCompanyCount }, meta] = await Promise.all([ownedCompanies(req.identity.sub), tableMeta()]);
      const ownedIds = companies.map(c => c.id);
      const { preserved, zeroed, unclassified } = classify(meta);
      const counts = await scopedCounts(meta, ownedIds);
      const last = await lastBackupAt(req.identity.sub, ownedIds);
      res.json({
        companies, excludedCompanyCount, archivedCompanies, archivedCompanyCount, counts,
        preservedTables: preserved, zeroedTables: zeroed, unclassifiedTables: unclassified,
        unscopableTables: Object.entries(counts).filter(([, n]) => n === null).map(([t]) => t),
        totalRowsToZero: zeroed.reduce((a, t) => a + (counts[t] || 0), 0),
        lastBackupExportAt: last,
        backupFresh: !!last && Date.now() - Date.parse(last) <= BACKUP_FRESH_MS,
        resetPhrase: RESET_PHRASE, restorePhrase: RESTORE_PHRASE,
      });
    } catch (e) { console.error('backup preview failed', e); res.status(500).json({ error: 'Could not load the backup preview.' }); }
  });

  app.post('/api/backup/export', ...ownerOnly, async (req, res) => {
    try {
      const includeArchived = req.body?.includeArchived === true;
      const [{ companies, excludedCompanyCount, archivedCompanyCount }, meta, me] = await Promise.all([
        ownedCompanies(req.identity.sub, { includeArchived }), tableMeta(),
        db.execute({ sql: 'SELECT id,email,username,name FROM users WHERE id = ?', args: [req.identity.sub] }),
      ]);
      const ownedIds = companies.map(c => c.id);
      const { preserved, zeroed, unclassified } = classify(meta);
      const tables = {}, tableCounts = {}, redactedColumns = {}, excludedTables = [];
      await chunked([...meta.keys()], 15, async table => {
        const scope = scopeSql(table, meta, ownedIds);
        if (!scope) { excludedTables.push({ table, reason: 'cannot be scoped to your companies safely' }); return; }
        const r = await db.execute({ sql: `SELECT * FROM ${table} WHERE ${scope.sql} ORDER BY rowid`, args: scope.args });
        const secretCols = meta.get(table).columns.map(c => c.name).filter(n => SECRET_COLUMN.test(n));
        if (secretCols.length) redactedColumns[table] = secretCols;
        tables[table] = r.rows.map(row => {
          const out = plainRow(row);
          for (const col of secretCols) out[col] = null;
          return out;
        });
        tableCounts[table] = tables[table].length;
      });
      const exportedAt = new Date().toISOString();
      const manifest = {
        format: 'fieldnote-backup', version: 1, exportedAt,
        exportedBy: me.rows[0] ? plainRow(me.rows[0]) : { id: req.identity.sub },
        schemaVersion: SCHEMA_VERSION,
        companies, excludedCompanyCount, archivedCompanyCount, includeArchived,
        tableCounts, totalRows: Object.values(tableCounts).reduce((a, n) => a + n, 0),
        preservedTables: preserved, zeroedTables: zeroed, unclassifiedTables: unclassified,
        excludedTables, redactedColumns,
        notes: [
          'Password hashes, token/key hashes and encrypted (*_enc) integration, payment-gateway and ZATCA secrets are redacted to null.',
          'Restore keeps current logins and encrypted secrets and replaces only zeroed business tables; token links come back revoked/expired, auth tokens are not restored.',
          'Keep this file private: it contains all business data (including document contents) for the listed companies.',
          'Export is read table-by-table, not a point-in-time snapshot: export while the system is quiet.',
        ],
      };
      // Audit after a successful build, one entry per owned company; these
      // entries survive reset and are the fresh-backup guard's evidence.
      await db.batch(auditStatements('backup_export', req.identity, companies,
        countsDetail('backup_export', companies, tableCounts)), 'write');
      res.set('Content-Disposition', `attachment; filename="fieldnote-backup-${exportedAt.slice(0, 10)}.json"`);
      res.json({ manifest, tables });
    } catch (e) { console.error('backup export failed', e); res.status(500).json({ error: 'Could not export the backup.' }); }
  });

  app.post('/api/backup/reset', ...ownerOnly, async (req, res) => {
    try {
      if (String(req.body?.confirmPhrase || '').trim() !== RESET_PHRASE) {
        return res.status(400).json({ error: `Type the exact phrase "${RESET_PHRASE}" to confirm the reset.` });
      }
      const [{ companies, excludedCompanyCount }, meta] = await Promise.all([ownedCompanies(req.identity.sub), tableMeta()]);
      if (!companies.length) return res.status(403).json({ error: 'You do not own any company to reset.' });
      const ownedIds = companies.map(c => c.id);
      const last = await lastBackupAt(req.identity.sub, ownedIds);
      const fresh = !!last && Date.now() - Date.parse(last) <= BACKUP_FRESH_MS;
      if (!fresh && req.body?.overrideNoBackup !== true) {
        return res.status(409).json({
          error: 'Download a fresh backup first (within the last 60 minutes), or explicitly override.',
          code: 'BACKUP_REQUIRED', lastBackupExportAt: last,
        });
      }
      const { zeroed, unclassified } = classify(meta);
      const before = await scopedCounts(meta, ownedIds);
      const { statements, tables, cycle } = zeroStatements(meta, zeroed, ownedIds);
      const deletedCounts = Object.fromEntries(zeroed.map(t => [t, before[t] || 0]));
      // audit_log keeps backup/reset/restore entries: report what was removed.
      if (meta.has('audit_log')) {
        const scope = scopeSql('audit_log', meta, ownedIds);
        const r = await db.execute({
          sql: `SELECT COUNT(*) AS n FROM audit_log WHERE ${scope.sql} AND action NOT IN (${AUDIT_KEEP_ACTIONS.map(() => '?').join(',')})`,
          args: [...scope.args, ...AUDIT_KEEP_ACTIONS],
        });
        deletedCounts.audit_log = Number(r.rows[0].n);
      }
      const detail = countsDetail('data_reset', companies, deletedCounts);
      const results = await db.batch([
        ...statements,
        ...auditStatements('data_reset', req.identity, companies, detail),
      ], 'write');
      const actual = {};
      tables.forEach((t, i) => { actual[t] = Number(results[i]?.rowsAffected || 0); });
      res.json({
        ok: true, companies, excludedCompanyCount,
        deletedCounts: actual,
        totalDeleted: Object.values(actual).reduce((a, n) => a + n, 0),
        unclassifiedTables: unclassified, cycleTables: cycle,
        lastBackupExportAt: last, overrideUsed: !fresh,
      });
    } catch (e) { console.error('data reset failed', e); res.status(500).json({ error: 'Reset failed; nothing was changed. Please try again.' }); }
  });

  app.post('/api/backup/restore', ...ownerOnly, async (req, res) => {
    try {
      if (String(req.body?.confirmPhrase || '').trim() !== RESTORE_PHRASE) {
        return res.status(400).json({ error: `Type the exact phrase "${RESTORE_PHRASE}" to confirm the restore.` });
      }
      const backup = req.body?.backup;
      if (!backup || backup.manifest?.format !== 'fieldnote-backup' || backup.manifest?.version !== 1
        || !backup.tables || typeof backup.tables !== 'object') {
        return res.status(400).json({ error: 'That file is not a Fieldnote backup (manifest format/version not recognised).' });
      }
      const [{ companies, excludedCompanyCount }, meta] = await Promise.all([ownedCompanies(req.identity.sub), tableMeta()]);
      if (!companies.length) return res.status(403).json({ error: 'You do not own any company to restore into.' });
      const ownedIds = companies.map(c => c.id);
      const ownedSet = new Set(ownedIds);
      const backupCompanies = Array.isArray(backup.manifest.companies) ? backup.manifest.companies : [];
      const skippedCompanies = backupCompanies.filter(c => !ownedSet.has(c.id)).map(c => ({ id: c.id, name: c.name || '' }));
      const { zeroed, unclassified } = classify(meta);
      const zeroedSet = new Set(zeroed);

      const skippedTables = [];
      for (const table of Object.keys(backup.tables)) {
        if (!meta.has(table)) skippedTables.push({ table, reason: 'table no longer exists' });
        else if (RESTORE_SKIP[table]) skippedTables.push({ table, reason: RESTORE_SKIP[table] });
        else if (!zeroedSet.has(table)) skippedTables.push({ table, reason: 'preserved/unclassified table: current settings, logins and structure are kept' });
      }

      // IDs that will exist after restore for FK validation: current rows of
      // every non-zeroed referenced table, plus rows we are about to insert.
      const referenced = new Set();
      for (const t of zeroed) for (const fk of meta.get(t)?.fks || []) if (!zeroedSet.has(fk.ref)) referenced.add(fk.ref);
      const existingIds = new Map();
      await chunked([...referenced], 15, async table => {
        const t = meta.get(table);
        if (!t?.columnSet.has('id')) { existingIds.set(table, new Set()); return; }
        const scope = scopeSql(table, meta, ownedIds);
        if (!scope) { existingIds.set(table, new Set()); return; }
        const r = await db.execute({ sql: `SELECT id FROM ${table} WHERE ${scope.sql}`, args: scope.args });
        existingIds.set(table, new Set(r.rows.map(row => String(row.id))));
      });

      // Parents first = reverse of delete order.
      const { order: deleteOrd, cycle } = deleteOrder(zeroed, meta);
      const insertOrder = [...deleteOrd].reverse();
      const includedIds = new Map(); // zeroed table -> Set of ids being inserted
      const insertStatements = [], insertedCounts = {}, skippedRows = {};
      const nowIso = new Date().toISOString();
      for (const table of insertOrder) {
        if (RESTORE_SKIP[table] || !Array.isArray(backup.tables[table])) { includedIds.set(table, new Set()); continue; }
        const t = meta.get(table);
        let rows = backup.tables[table].filter(r => r && typeof r === 'object');
        const total = rows.length;
        if (t.columnSet.has('company_id')) rows = rows.filter(r => ownedSet.has(r.company_id));
        rows = rows.filter(row => t.fks.every(fk => {
          const v = row[fk.col];
          if (v === null || v === undefined || v === '') return true;
          const ids = zeroedSet.has(fk.ref) ? includedIds.get(fk.ref) : existingIds.get(fk.ref);
          return !!ids && ids.has(String(v));
        }));
        // Stock ledger trigger rejects a negative running balance: insert
        // receipts before sales (final balance per product/warehouse is >= 0).
        if (table === 'stock_movements') rows = [...rows].sort((a, b) => Number(b.quantity || 0) - Number(a.quantity || 0));
        const required = t.columns.filter(c => c.notNull && !c.hasDefault && !c.pk).map(c => c.name);
        const kept = [];
        for (const row of rows) {
          const values = {};
          for (const col of t.columns) {
            if (SECRET_COLUMN.test(col.name)) {
              // Redacted in the file: NOT NULL token hashes get a fresh
              // random hash so the record survives but the link stays dead.
              values[col.name] = col.notNull ? randomBytes(32).toString('hex') : null;
            } else if (row[col.name] !== undefined) values[col.name] = row[col.name];
          }
          if (['workspace_invitations', 'portal_tokens', 'invoice_payment_links'].includes(table)
            && t.columnSet.has('revoked_at')) values.revoked_at = nowIso;
          if (table === 'signature_requests' && values.status === 'pending') values.status = 'expired';
          if (required.some(col => values[col] === undefined || values[col] === null)) continue;
          if (t.columnSet.has('id') && (values.id === undefined || values.id === null)) continue;
          if (Object.values(values).some(v => v !== null && typeof v === 'object')) continue;
          kept.push(values);
        }
        includedIds.set(table, new Set(kept.map(r => r.id).filter(v => v !== undefined && v !== null).map(String)));
        insertedCounts[table] = kept.length;
        if (total - kept.length > 0) skippedRows[table] = total - kept.length;
        for (const values of kept) {
          const cols = Object.keys(values);
          insertStatements.push({
            sql: `INSERT ${table === 'audit_log' ? 'OR IGNORE ' : ''}INTO ${table}(${cols.join(',')}) VALUES(${placeholders(cols.length)})`,
            args: cols.map(c => values[c]),
          });
        }
      }

      const { statements: zeroStmts } = zeroStatements(meta, zeroed, ownedIds);
      const detail = countsDetail('backup_restore', companies, insertedCounts);
      await db.batch([
        ...zeroStmts,
        ...insertStatements,
        ...auditStatements('backup_restore', req.identity, companies, detail),
      ], 'write');
      res.json({
        ok: true, companies, excludedCompanyCount, skippedCompanies,
        insertedCounts, totalInserted: Object.values(insertedCounts).reduce((a, n) => a + n, 0),
        skippedRows, skippedTables, unclassifiedTables: unclassified, cycleTables: cycle,
        backupExportedAt: backup.manifest.exportedAt || null,
      });
    } catch (e) {
      console.error('backup restore failed', e);
      res.status(500).json({ error: 'Restore failed; nothing was changed. The backup may not match the current schema or companies.' });
    }
  });
}
