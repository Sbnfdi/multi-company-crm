// Phase Q5: Saudi HR — employee Iqama/passport/contract expiry alerts,
// GOSI + overtime payroll settings, biometric attendance import (per-company
// API key punch endpoint + CSV upload with mapping preview).
//
// GOSI defaults below are CONFIGURABLE DEFAULTS, not legal advice: Saudi
// employee 9.75% / employer 11.75%, non-Saudi employee 0% / employer 2%
// (occupational hazards), on basic + housing, capped. Every rate, the cap,
// the overtime multiplier and standard monthly hours can be changed per
// company in Settings -> Saudi HR & payroll (PUT /api/hr/settings).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from './db.js';
import { notifyRoles, audit } from './phase-a.js';
import { moduleEnabled, permissionFor } from './permissions.js';

export const HR_ADMIN_ROLES = ['owner', 'admin', 'hr'];
export const GOSI_DEFAULTS = {
  gosiSaudiEmployeeBps: 975, gosiSaudiEmployerBps: 1175,
  gosiNonSaudiEmployeeBps: 0, gosiNonSaudiEmployerBps: 200,
  gosiCapCents: 4500000, // 45,000.00 contributory wage cap (configurable)
  overtimeMultiplier: 1.5, standardMonthlyHours: 240,
};
const sha256 = s => createHash('sha256').update(String(s)).digest('hex');
export const maskId = v => {
  const s = String(v || '');
  if (!s) return '';
  return s.length <= 4 ? '••••' : `••••${s.slice(-4)}`;
};
const todayUtc = () => new Date().toISOString().slice(0, 10);
export const daysUntil = (dateStr, fromStr = todayUtc()) =>
  Math.round((new Date(`${dateStr}T00:00:00Z`) - new Date(`${fromStr}T00:00:00Z`)) / 86400000);
// Alert bucket for a document expiry: expired / within 7 / 30 / 90 days.
export function expiryBucket(daysLeft) {
  if (daysLeft === null || daysLeft === undefined || Number.isNaN(daysLeft)) return null;
  if (daysLeft < 0) return 'expired';
  if (daysLeft <= 7) return '7';
  if (daysLeft <= 30) return '30';
  if (daysLeft <= 90) return '90';
  return null;
}
const DOC_FIELDS = [
  ['iqama', 'Iqama', 'iqama_expiry'],
  ['passport', 'Passport', 'passport_expiry'],
  ['contract', 'Contract', 'contract_end'],
];
export function employeeExpiryAlerts(emp, fromStr = todayUtc()) {
  if (!emp || emp.status === 'left') return [];
  const out = [];
  for (const [doc, label, field] of DOC_FIELDS) {
    const expiry = emp[field];
    if (!expiry) continue;
    const daysLeft = daysUntil(expiry, fromStr);
    const bucket = expiryBucket(daysLeft);
    if (bucket) out.push({ employeeId: emp.id, employeeName: emp.name, employeeCode: emp.employee_code || '',
      doc, docLabel: label, expiry, daysLeft, bucket });
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft);
}

export async function getHrSettings(companyId) {
  const r = (await db.execute({ sql: 'SELECT * FROM hr_payroll_settings WHERE company_id=?', args: [companyId] })).rows[0];
  if (!r) return { ...GOSI_DEFAULTS };
  return {
    gosiSaudiEmployeeBps: Number(r.gosi_saudi_employee_bps),
    gosiSaudiEmployerBps: Number(r.gosi_saudi_employer_bps),
    gosiNonSaudiEmployeeBps: Number(r.gosi_non_saudi_employee_bps),
    gosiNonSaudiEmployerBps: Number(r.gosi_non_saudi_employer_bps),
    gosiCapCents: Number(r.gosi_cap_cents),
    overtimeMultiplier: Number(r.overtime_multiplier_x100) / 100,
    standardMonthlyHours: Number(r.standard_monthly_hours),
  };
}
// GOSI on (basic + housing), capped at gosiCapCents (0 cap = uncapped).
export function computeGosi({ basic = 0, housing = 0, nationalityType = 'non_saudi', settings = GOSI_DEFAULTS }) {
  const wage = Math.max(0, Number(basic) || 0) + Math.max(0, Number(housing) || 0);
  const cap = Number(settings.gosiCapCents) || 0;
  const base = cap > 0 ? Math.min(wage, cap) : wage;
  const saudi = nationalityType === 'saudi';
  const employeeBps = saudi ? settings.gosiSaudiEmployeeBps : settings.gosiNonSaudiEmployeeBps;
  const employerBps = saudi ? settings.gosiSaudiEmployerBps : settings.gosiNonSaudiEmployerBps;
  return {
    base, capped: cap > 0 && wage > cap, nationalityType: saudi ? 'saudi' : 'non_saudi',
    employeeBps, employerBps,
    employee: Math.round(base * employeeBps / 10000),
    employer: Math.round(base * employerBps / 10000),
  };
}
// Overtime pay = hours x (basic / standardMonthlyHours) x multiplier.
export function computeOvertime({ basic = 0, hours = 0, settings = GOSI_DEFAULTS }) {
  const h = Math.max(0, Number(hours) || 0);
  const std = Number(settings.standardMonthlyHours) > 0 ? Number(settings.standardMonthlyHours) : 240;
  const hourlyRate = (Number(basic) || 0) / std;
  return { hours: h, hourlyRate: Math.round(hourlyRate), multiplier: settings.overtimeMultiplier,
    amount: Math.round(h * hourlyRate * Number(settings.overtimeMultiplier || 1.5)) };
}

// Bell-notification sweep: one deduped notification per employee+document+
// expiry+bucket to owner/admin/HR. Re-running is a no-op (notifications
// unique key); crossing into a tighter bucket (90 -> 30 -> 7 -> expired)
// notifies again. Throttled in-memory for the lazy path; cron forces.
const sweepAt = new Map();
export async function sweepHrExpiryAlerts(companyId, { force = false } = {}) {
  const now = Date.now();
  if (!force && now - (sweepAt.get(companyId) || 0) < 3600000) return { skipped: true, alerts: 0, notified: 0 };
  sweepAt.set(companyId, now);
  const emps = await db.execute({ sql: `SELECT id,name,employee_code,status,iqama_expiry,passport_expiry,contract_end
    FROM employees WHERE company_id=? AND status!='left'`, args: [companyId] });
  const alerts = emps.rows.flatMap(e => employeeExpiryAlerts(e));
  for (const a of alerts) {
    const when = a.bucket === 'expired' ? `expired ${-a.daysLeft} day(s) ago (${a.expiry})`
      : `expires in ${a.daysLeft} day(s) (${a.expiry})`;
    await notifyRoles(companyId, HR_ADMIN_ROLES, {
      kind: 'hr_expiry', title: `${a.docLabel} expiry: ${a.employeeName}`,
      body: `${a.employeeName}${a.employeeCode ? ` (${a.employeeCode})` : ''} — ${a.docLabel} ${when}.`,
      linkView: 'Employees',
      dedupeKey: `hr-expiry:${a.employeeId}:${a.doc}:${a.expiry}:${a.bucket}`,
    });
  }
  return { alerts: alerts.length, notified: alerts.length };
}

// ---- biometric punches -------------------------------------------------
// A punch lands in attendance_punches (unique dedupe key per company) and
// folds into the day's attendance row: earliest 'in' = check_in, latest
// 'out' = check_out, status present. Replays/duplicates change nothing.
const normalizeDirection = v => {
  const s = String(v || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['in', 'check_in', 'checkin', '1', 'entry'].includes(s)) return 'in';
  if (['out', 'check_out', 'checkout', '0', 'exit'].includes(s)) return 'out';
  return s;
};
const punchSchema = z.object({
  employeeCode: z.string().trim().min(1).max(60),
  timestamp: z.string().trim().min(10).max(40),
  direction: z.enum(['in', 'out', 'check_in', 'check_out', 'IN', 'OUT']).transform(v =>
    ['in', 'check_in', 'IN'].includes(v) ? 'in' : 'out'),
});
function normalizeTimestamp(ts) {
  // Accept ISO, or "YYYY-MM-DD HH:MM(:SS)" as many devices/CSV exports emit.
  const s = String(ts).trim().replace(' ', 'T');
  const d = new Date(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s) ? `${s}${s.length === 16 ? ':00' : ''}Z` : s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
async function applyPunch(companyId, emp, punchedAt, direction, source) {
  const dedupeKey = `${emp.id}:${punchedAt}:${direction}`;
  const ins = await db.execute({ sql: `INSERT OR IGNORE INTO attendance_punches(id,company_id,branch_id,employee_id,employee_code,punched_at,direction,source,dedupe_key)
    VALUES(?,?,?,?,?,?,?,?,?)`,
    args: [randomUUID(), companyId, emp.branch_id || null, emp.id, emp.employee_code || '', punchedAt, direction, source, dedupeKey] });
  if (!ins.rowsAffected) return 'duplicate';
  const workDate = punchedAt.slice(0, 10);
  if (direction === 'in') {
    await db.execute({ sql: `INSERT INTO attendance(id,company_id,branch_id,employee_id,work_date,check_in,status) VALUES(?,?,?,?,?,?,'present')
      ON CONFLICT(company_id,employee_id,work_date) DO UPDATE SET
        check_in=CASE WHEN attendance.check_in IS NULL OR excluded.check_in<attendance.check_in THEN excluded.check_in ELSE attendance.check_in END,
        status='present'`,
      args: [randomUUID(), companyId, emp.branch_id || null, emp.id, workDate, punchedAt] });
  } else {
    await db.execute({ sql: `INSERT INTO attendance(id,company_id,branch_id,employee_id,work_date,check_out,status) VALUES(?,?,?,?,?,?,'present')
      ON CONFLICT(company_id,employee_id,work_date) DO UPDATE SET
        check_out=CASE WHEN attendance.check_out IS NULL OR excluded.check_out>attendance.check_out THEN excluded.check_out ELSE attendance.check_out END,
        status='present'`,
      args: [randomUUID(), companyId, emp.branch_id || null, emp.id, workDate, punchedAt] });
  }
  return 'imported';
}
async function importPunches(companyId, rows, source) {
  const emps = await db.execute({ sql: `SELECT id,name,branch_id,employee_code,status FROM employees
    WHERE company_id=? AND employee_code IS NOT NULL AND employee_code!=''`, args: [companyId] });
  const byCode = new Map(emps.rows.map(e => [String(e.employee_code).toLowerCase(), e]));
  const results = [];
  for (const [i, row] of rows.entries()) {
    const parsed = punchSchema.safeParse({ ...row, direction: normalizeDirection(row?.direction) });
    if (!parsed.success) { results.push({ row: i + 1, status: 'error', error: parsed.error.issues[0]?.message || 'Invalid punch.' }); continue; }
    const emp = byCode.get(parsed.data.employeeCode.toLowerCase());
    if (!emp) { results.push({ row: i + 1, status: 'error', employeeCode: parsed.data.employeeCode, error: 'Unknown employee code.' }); continue; }
    const ts = normalizeTimestamp(parsed.data.timestamp);
    if (!ts) { results.push({ row: i + 1, status: 'error', employeeCode: parsed.data.employeeCode, error: 'Invalid timestamp.' }); continue; }
    if (emp.status === 'left') { results.push({ row: i + 1, status: 'error', employeeCode: parsed.data.employeeCode, error: 'Employee has left; attendance cannot be recorded.' }); continue; }
    // Future punches (beyond a small device clock-skew allowance) reject.
    if (new Date(ts).getTime() > Date.now() + 5 * 60000) { results.push({ row: i + 1, status: 'error', employeeCode: parsed.data.employeeCode, error: 'Punch timestamp is in the future.' }); continue; }
    const status = await applyPunch(companyId, emp, ts, parsed.data.direction, source);
    results.push({ row: i + 1, status, employeeCode: parsed.data.employeeCode, employeeId: emp.id, timestamp: ts, direction: parsed.data.direction });
  }
  const count = s => results.filter(r => r.status === s).length;
  return { imported: count('imported'), duplicates: count('duplicate'), errors: count('error'), results };
}

// Minimal CSV parser (quoted fields, commas, CRLF) — device exports are
// simple; no dependency needed.
export function parseCsv(text) {
  const rows = []; let row = [], field = '', quoted = false;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(v => v.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(v => v.trim() !== '')) rows.push(row);
  return rows;
}
const HEADER_ALIASES = {
  employeeCode: ['employee_code', 'employeecode', 'employee code', 'code', 'emp_code', 'emp code', 'badge', 'badge_id', 'user_id', 'userid'],
  timestamp: ['timestamp', 'time', 'datetime', 'date_time', 'punch_time', 'punchtime', 'date'],
  direction: ['direction', 'type', 'punch_type', 'in_out', 'in/out', 'status'],
};
function mapCsv(text, mapping) {
  const rows = parseCsv(text);
  if (!rows.length) return { error: 'CSV is empty.' };
  const headers = rows[0].map(h => h.trim());
  const lower = headers.map(h => h.toLowerCase());
  const idx = {};
  for (const field of Object.keys(HEADER_ALIASES)) {
    const wanted = mapping?.[field];
    idx[field] = wanted ? headers.indexOf(wanted) : lower.findIndex(h => HEADER_ALIASES[field].includes(h));
    if (idx[field] < 0) return { error: `Could not find a column for ${field}. Headers found: ${headers.join(', ')}. Map the columns and try again.`, headers };
  }
  const punches = rows.slice(1).map(r => ({
    employeeCode: (r[idx.employeeCode] || '').trim(),
    timestamp: (r[idx.timestamp] || '').trim(),
    direction: (r[idx.direction] || '').trim().toLowerCase(),
  }));
  return { headers, mapping: Object.fromEntries(Object.entries(idx).map(([k, v]) => [k, headers[v]])), punches };
}

export function registerHrSaudi(app, H) {
  const { auth, permit, branchClause } = H;
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { console.error('hr-saudi failed', req.path, e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' }); } };
  const parse = (schema, body, res) => { const p = schema.safeParse(body); if (!p.success) { res.status(400).json({ error: p.error.issues[0]?.message || 'Check the details.' }); return null; } return p.data; };
  const guard = key => async (req, res, next) => {
    try { if (await moduleEnabled(req.identity.companyId, key)) return next();
      return res.status(403).json({ error: 'This module is turned off for your company. An admin can enable it in Settings.' });
    } catch (e) { console.error('access guard failed', e); return res.status(503).json({ error: 'Access check failed. Please try again in a moment.' }); }
  };
  const perm = (moduleKey, action) => async (req, res, next) => {
    try { const p = await permissionFor(req.identity.companyId, req.identity.role, moduleKey);
      if (p[action]) return next();
      return res.status(403).json({ error: `Your role does not have ${action} permission for this module.` });
    } catch (e) { console.error('access guard failed', e); return res.status(503).json({ error: 'Access check failed. Please try again in a moment.' }); }
  };
  const hrAdmin = permit(...HR_ADMIN_ROLES);

  // ---- expiry alerts (HR dashboard banner + badges) ----
  app.get('/api/hr/expiry-alerts', auth, guard('hr'), perm('hr', 'view'), wrap(async (req, res) => {
    await sweepHrExpiryAlerts(req.identity.companyId).catch(e => console.error('hr expiry sweep failed', e));
    const scope = branchClause(req.identity);
    const emps = await db.execute({ sql: `SELECT id,name,employee_code,status,iqama_expiry,passport_expiry,contract_end
      FROM employees WHERE company_id=? AND status!='left'${scope.sql}`, args: [req.identity.companyId, ...scope.args] });
    const alerts = emps.rows.flatMap(e => employeeExpiryAlerts(e)).sort((a, b) => a.daysLeft - b.daysLeft);
    const summary = { expired: 0, within7: 0, within30: 0, within90: 0, total: alerts.length };
    for (const a of alerts) summary[a.bucket === 'expired' ? 'expired' : `within${a.bucket}`]++;
    res.json({ alerts, summary });
  }));

  // ---- employee detail: full ID numbers only for HR/admin/owner ----
  app.get('/api/hr/employees/:id', auth, guard('hr'), perm('hr', 'view'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'e.');
    const emp = (await db.execute({ sql: `SELECT e.*,s.name AS shift_name,b.name AS branch_name FROM employees e
      LEFT JOIN shifts s ON s.id=e.shift_id LEFT JOIN branches b ON b.id=e.branch_id
      WHERE e.id=? AND e.company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });
    const full = HR_ADMIN_ROLES.includes(req.identity.role);
    const { documents_json, ...rest } = emp;
    res.json({ employee: { ...rest,
      iqama_number: full ? emp.iqama_number : maskId(emp.iqama_number),
      passport_number: full ? emp.passport_number : maskId(emp.passport_number),
      iqamaNumberMasked: maskId(emp.iqama_number), passportNumberMasked: maskId(emp.passport_number),
      idNumbersVisible: full, documents: JSON.parse(documents_json || '[]'),
      expiryAlerts: employeeExpiryAlerts(emp) } });
  }));

  // ---- GOSI / overtime settings (Settings page) ----
  app.get('/api/hr/settings', auth, guard('hr'), perm('hr', 'view'), wrap(async (req, res) => {
    const keys = await db.execute({ sql: `SELECT id,name,key_hint,last_used_at,revoked_at,created_at
      FROM biometric_api_keys WHERE company_id=? ORDER BY created_at DESC LIMIT 20`, args: [req.identity.companyId] });
    res.json({ settings: await getHrSettings(req.identity.companyId), defaults: GOSI_DEFAULTS,
      note: 'Configurable defaults, not legal advice. Confirm current GOSI rates/cap for your company before running payroll.',
      biometricKeys: keys.rows.map(k => ({ id: k.id, name: k.name, hint: k.key_hint,
        lastUsedAt: k.last_used_at, revokedAt: k.revoked_at, createdAt: k.created_at })) });
  }));
  app.put('/api/hr/settings', auth, guard('hr'), hrAdmin, perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({
      gosiSaudiEmployeeBps: z.number().int().min(0).max(10000).optional(),
      gosiSaudiEmployerBps: z.number().int().min(0).max(10000).optional(),
      gosiNonSaudiEmployeeBps: z.number().int().min(0).max(10000).optional(),
      gosiNonSaudiEmployerBps: z.number().int().min(0).max(10000).optional(),
      gosiCapCents: z.number().int().min(0).max(10000000000).optional(),
      overtimeMultiplier: z.number().min(0).max(10).optional(),
      standardMonthlyHours: z.number().min(1).max(744).optional(),
    }), req.body, res);
    if (!d) return;
    const next = { ...await getHrSettings(req.identity.companyId), ...d };
    await db.execute({ sql: `INSERT INTO hr_payroll_settings(company_id,gosi_saudi_employee_bps,gosi_saudi_employer_bps,
        gosi_non_saudi_employee_bps,gosi_non_saudi_employer_bps,gosi_cap_cents,overtime_multiplier_x100,standard_monthly_hours,updated_by,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(company_id) DO UPDATE SET gosi_saudi_employee_bps=excluded.gosi_saudi_employee_bps,
        gosi_saudi_employer_bps=excluded.gosi_saudi_employer_bps,gosi_non_saudi_employee_bps=excluded.gosi_non_saudi_employee_bps,
        gosi_non_saudi_employer_bps=excluded.gosi_non_saudi_employer_bps,gosi_cap_cents=excluded.gosi_cap_cents,
        overtime_multiplier_x100=excluded.overtime_multiplier_x100,standard_monthly_hours=excluded.standard_monthly_hours,
        updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`,
      args: [req.identity.companyId, next.gosiSaudiEmployeeBps, next.gosiSaudiEmployerBps,
        next.gosiNonSaudiEmployeeBps, next.gosiNonSaudiEmployerBps, next.gosiCapCents,
        Math.round(next.overtimeMultiplier * 100), next.standardMonthlyHours, req.identity.sub] });
    await audit(req.identity, 'hr_settings_updated', 'hr_payroll_settings', req.identity.companyId, JSON.stringify(next));
    res.json({ settings: await getHrSettings(req.identity.companyId) });
  }));

  // ---- biometric API keys (generate shown once / revoke; hashed at rest) ----
  app.post('/api/hr/biometric-keys', auth, guard('hr'), hrAdmin, perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ name: z.string().trim().min(2).max(80).default('Biometric device') }), req.body || {}, res);
    if (!d) return;
    const key = `fnbio_${randomBytes(24).toString('base64url')}`;
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO biometric_api_keys(id,company_id,name,key_hash,key_hint,created_by) VALUES(?,?,?,?,?,?)',
      args: [id, req.identity.companyId, d.name, sha256(key), `••••${key.slice(-4)}`, req.identity.sub] });
    await audit(req.identity, 'biometric_key_created', 'biometric_api_keys', id, d.name);
    res.status(201).json({ key: { id, name: d.name, apiKey: key, hint: `••••${key.slice(-4)}` },
      note: 'Copy this key now — it is shown once and stored hashed. Send it as the x-api-key header.' });
  }));
  app.delete('/api/hr/biometric-keys/:id', auth, guard('hr'), hrAdmin, perm('hr', 'edit'), wrap(async (req, res) => {
    const r = await db.execute({ sql: `UPDATE biometric_api_keys SET revoked_at=CURRENT_TIMESTAMP
      WHERE id=? AND company_id=? AND revoked_at IS NULL`, args: [req.params.id, req.identity.companyId] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Active biometric key not found.' });
    await audit(req.identity, 'biometric_key_revoked', 'biometric_api_keys', req.params.id, '');
    res.json({ ok: true });
  }));

  // ---- device punch import: POST /api/biometric/punches (x-api-key) ----
  // Body: { punches: [{ employeeCode, timestamp, direction: "in"|"out" }] }
  // or a single punch object. Wrong/revoked key -> 401.
  app.post('/api/biometric/punches', wrap(async (req, res) => {
    const provided = String(req.headers['x-api-key'] || '');
    if (!provided) return res.status(401).json({ error: 'Missing x-api-key header.' });
    const keyRow = (await db.execute({ sql: `SELECT id,company_id FROM biometric_api_keys
      WHERE key_hash=? AND revoked_at IS NULL`, args: [sha256(provided)] })).rows[0];
    if (!keyRow) return res.status(401).json({ error: 'Invalid or revoked API key.' });
    const body = req.body || {};
    const rows = Array.isArray(body.punches) ? body.punches : [body];
    if (!rows.length || rows.length > 1000) return res.status(400).json({ error: 'Send 1-1000 punches per request.' });
    const out = await importPunches(keyRow.company_id, rows, 'api');
    await db.execute({ sql: 'UPDATE biometric_api_keys SET last_used_at=CURRENT_TIMESTAMP WHERE id=?', args: [keyRow.id] });
    res.status(201).json(out);
  }));

  // ---- CSV attendance import: preview (mapping + errors) then import ----
  const csvSchema = z.object({ csv: z.string().min(1).max(800000),
    mapping: z.object({ employeeCode: z.string().max(120).optional(),
      timestamp: z.string().max(120).optional(), direction: z.string().max(120).optional() }).optional() });
  app.post('/api/hr/attendance/import/preview', auth, guard('hr'), hrAdmin, perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(csvSchema, req.body, res);
    if (!d) return;
    const mapped = mapCsv(d.csv, d.mapping);
    if (mapped.error) return res.status(400).json({ error: mapped.error, headers: mapped.headers || [] });
    const emps = await db.execute({ sql: `SELECT employee_code FROM employees WHERE company_id=?
      AND employee_code IS NOT NULL AND employee_code!=''`, args: [req.identity.companyId] });
    const codes = new Set(emps.rows.map(e => String(e.employee_code).toLowerCase()));
    const errors = [];
    mapped.punches.forEach((p, i) => {
      const parsed = punchSchema.safeParse({ ...p, direction: normalizeDirection(p.direction) });
      if (!parsed.success) errors.push({ row: i + 2, error: parsed.error.issues[0]?.message || 'Invalid row.' });
      else if (!codes.has(p.employeeCode.toLowerCase())) errors.push({ row: i + 2, error: `Unknown employee code ${p.employeeCode}.` });
      else if (!normalizeTimestamp(p.timestamp)) errors.push({ row: i + 2, error: 'Invalid timestamp.' });
    });
    res.json({ headers: mapped.headers, mapping: mapped.mapping, totalRows: mapped.punches.length,
      validRows: mapped.punches.length - errors.length, errors: errors.slice(0, 50),
      preview: mapped.punches.slice(0, 10) });
  }));
  app.post('/api/hr/attendance/import', auth, guard('hr'), hrAdmin, perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(csvSchema, req.body, res);
    if (!d) return;
    const mapped = mapCsv(d.csv, d.mapping);
    if (mapped.error) return res.status(400).json({ error: mapped.error, headers: mapped.headers || [] });
    if (mapped.punches.length > 5000) return res.status(400).json({ error: 'Import at most 5000 punches per file.' });
    const out = await importPunches(req.identity.companyId, mapped.punches, 'csv');
    await audit(req.identity, 'attendance_csv_imported', 'attendance', null,
      `imported=${out.imported} duplicates=${out.duplicates} errors=${out.errors}`);
    res.status(201).json({ ...out, mapping: mapped.mapping });
  }));
}
