// Phase C: modules 22 (employees/attendance/leave), 23 (payroll/hiring/
// reviews), 24 (documents/e-sign/wiki), 25 (storefront/customer portal),
// 26 (configurable approvals + granular permissions), provider integration
// readiness (WhatsApp/email/SMS) and a cron-callable scheduled-jobs endpoint.
// Phase D: per-company provider credentials live in integration_settings,
// secrets AES-256-GCM encrypted (integration-crypto.js), env credentials are
// only a fallback for companies that saved none.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { db } from './db.js';
import { notify, notifyRoles, audit, validImage, buildDocumentPdf } from './phase-a.js';
import { paidDerivedSql, creditedDerivedSql, withPaymentSummary } from './payment-summary.js';
import { moduleEnabled, permissionFor, MODULE_KEYS, effectiveModules, invalidatePermissions } from './permissions.js';
export { permissionFor };
import { encryptSecret, decryptSecret, secretHint, safeEqual, encryptionKeySource } from './integration-crypto.js';
import { zatcaQrDataUrl } from './zatca.js';
import { sweepInvoiceReminders, normalizePhone } from './phase-l.js';
import { sweepRecurringInvoices } from './phase-q.js';
import { sweepExpiryAlerts } from './tracking.js';
import { sweepInstallmentReminders } from './installments.js';
import { approvedCommissionForPayroll, markCommissionInPayroll, markPayrollCommissionPaid } from './commissions.js';
import { getHrSettings, computeGosi, computeOvertime, maskId, employeeExpiryAlerts, sweepHrExpiryAlerts, HR_ADMIN_ROLES } from './hr-saudi.js';
import { gatewayPublicState } from './online-payments.js';
import { sweepZatcaQueue } from './zatca-phase2.js';

const cents = n => Math.round(Number((Number(n) * 100).toFixed(6))); // 2dp money, float-safe
const today = () => new Date().toISOString().slice(0, 10);
const sha256 = s => createHash('sha256').update(String(s)).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000) + 1;
// IBAN format + mod-97 check digit (any country; spaces/case normalized).
export function validIban(raw) {
  const v = String(raw || '').replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(v) || v.length < 15 || v.length > 34) return false;
  const rearranged = v.slice(4) + v.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const digits = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}
const emailOrEmpty = z.union([z.string().trim().email('Enter a valid email address.').max(254), z.literal('')]).optional();
const ibanOrEmpty = z.string().trim().max(40).refine(v => !v || validIban(v), 'Enter a valid IBAN (check the country code and digits).').optional();
const httpUrl = z.string().trim().max(1000).refine(v => {
  try { const u = new URL(v); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
}, 'Link must start with http:// or https://.');
export const isHttpUrl = v => { try { const u = new URL(String(v || '')); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; } };

// ---------- granular permissions (Module 26) ----------
export const PHASE_C_MODULES = ['hr', 'payroll', 'documents', 'storefront', 'approvals', 'integrations'];

// ---------- configurable approval gate (Module 26) ----------
// Returns { blocked:false } when no rule applies / threshold not exceeded /
// an approved request already exists. Otherwise creates (or reuses) a
// pending approval request, notifies approvers, and returns blocked:true.
export async function approvalGate(identity, { entity, referenceId, amount = 0, value }) {
  const rule = (await db.execute({ sql: 'SELECT * FROM approval_rules WHERE company_id=? AND entity=? AND enabled=1', args: [identity.companyId, entity] })).rows[0];
  if (!rule) return { blocked: false };
  const measured = value !== undefined ? Number(value) : Number(amount) / 100;
  if (!(measured > Number(rule.threshold))) return { blocked: false };
  const approved = await db.execute({ sql: "SELECT id FROM approval_requests WHERE company_id=? AND kind=? AND reference_id=? AND status='approved'", args: [identity.companyId, entity, referenceId] });
  if (approved.rows.length) return { blocked: false, requestId: approved.rows[0].id };
  let pending = (await db.execute({ sql: "SELECT id FROM approval_requests WHERE company_id=? AND kind=? AND reference_id=? AND status='pending'", args: [identity.companyId, entity, referenceId] })).rows[0];
  if (!pending) {
    const id = randomUUID();
    await db.execute({ sql: `INSERT INTO approval_requests(id,company_id,branch_id,kind,reference_id,amount,status,requested_by,rule_id,entity)
      VALUES(?,?,?,?,?,?,'pending',?,?,?)`,
      args: [id, identity.companyId, identity.branchId || null, entity, referenceId, Math.round(Number(amount) || 0), identity.sub, rule.id, entity] });
    pending = { id };
    await notifyRoles(identity.companyId, [...new Set([rule.approver_role, 'owner', 'admin'])],
      { kind: 'approval', title: `Approval needed: ${entity.replaceAll('_', ' ')}`, body: `Value ${measured} is above the ${rule.threshold} threshold.`, linkView: 'Approvals', dedupeKey: `approval:${id}` });
    await audit(identity, 'approval_requested', entity, referenceId, `request=${id} value=${measured} threshold=${rule.threshold}`);
  }
  return { blocked: true, requestId: pending.id, approverRole: rule.approver_role, threshold: Number(rule.threshold) };
}

export function registerPhaseC(app, H) {
  const { auth, permit, branchClause, postJournal, getCompanySettings, numberFor, tokenFor } = H;
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { console.error('phase-c failed', req.path, e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' }); } };
  const err = (status, message) => Object.assign(new Error(message), { status });
  const guard = key => async (req, res, next) => {
    try { if (await moduleEnabled(req.identity.companyId, key)) return next();
      return res.status(403).json({ error: 'This module is turned off for your company. An admin can enable it in Settings.' });
    } catch (e) { console.error('module guard failed', e); return res.status(503).json({ error: 'Access check failed. Please try again in a moment.' }); }
  };
  const perm = (moduleKey, action) => async (req, res, next) => {
    try {
      const p = await permissionFor(req.identity.companyId, req.identity.role, moduleKey);
      if (p[action]) return next();
      return res.status(403).json({ error: `Your role does not have ${action} permission for this module.` });
    } catch (e) { console.error('permission guard failed', e); return res.status(503).json({ error: 'Access check failed. Please try again in a moment.' }); }
  };
  const managers = permit('owner', 'admin', 'manager');
  const parse = (schema, body, res) => { const p = schema.safeParse(body); if (!p.success) { res.status(400).json({ error: p.error.issues[0]?.message || 'Check the details.' }); return null; } return p.data; };
  async function memberOk(companyId, id) {
    if (!id) return true;
    const r = await db.execute({ sql: 'SELECT user_id FROM memberships WHERE company_id=? AND user_id=?', args: [companyId, id] });
    return !!r.rows.length;
  }
  async function contactRow(companyId, id) {
    if (!id) return null;
    const r = await db.execute({ sql: 'SELECT * FROM contacts WHERE id=? AND company_id=?', args: [id, companyId] });
    return r.rows[0] || null;
  }
  const queueDelivery = async (companyId, { channel, recipient, subject = '', body, kind, referenceId = null, contactId = null, dedupeKey = null, createdBy = null }) => {
    const r = await db.execute({ sql: `INSERT OR IGNORE INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,reference_id,contact_id,dedupe_key,status,created_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,'pending_provider',?)`,
      args: [randomUUID(), companyId, channel, recipient || '', subject, body, kind, referenceId, contactId, dedupeKey, createdBy] });
    return r.rowsAffected > 0;
  };

  // Leave overlap + balance: no two pending/approved requests may overlap
  // for one employee, and a leave type with days_per_year > 0 caps the
  // approved+pending days falling in each calendar year (0 = no cap, e.g.
  // unpaid leave). Checked on create and again on approval.
  const overlapDaysInYear = (startsOn, endsOn, year) => {
    const from = startsOn > `${year}-01-01` ? startsOn : `${year}-01-01`;
    const to = endsOn < `${year}-12-31` ? endsOn : `${year}-12-31`;
    return to < from ? 0 : daysBetween(from, to);
  };
  async function leaveConflict(companyId, employeeId, startsOn, endsOn, { excludeId = null, statuses = ['pending', 'approved'] } = {}) {
    const r = await db.execute({ sql: `SELECT id,starts_on,ends_on,status FROM leave_requests
      WHERE company_id=? AND employee_id=? AND status IN (${statuses.map(() => '?').join(',')})
        AND starts_on<=? AND ends_on>=?${excludeId ? ' AND id!=?' : ''} LIMIT 1`,
      args: [companyId, employeeId, ...statuses, endsOn, startsOn, ...(excludeId ? [excludeId] : [])] });
    return r.rows[0] || null;
  }
  async function leaveBalanceError(companyId, employeeId, leaveType, startsOn, endsOn, { excludeId = null } = {}) {
    if (!leaveType || !(Number(leaveType.days_per_year) > 0)) return null;
    const cap = Number(leaveType.days_per_year);
    const existing = await db.execute({ sql: `SELECT starts_on,ends_on FROM leave_requests
      WHERE company_id=? AND employee_id=? AND leave_type_id=? AND status IN ('pending','approved')${excludeId ? ' AND id!=?' : ''}`,
      args: [companyId, employeeId, leaveType.id, ...(excludeId ? [excludeId] : [])] });
    for (let year = Number(startsOn.slice(0, 4)); year <= Number(endsOn.slice(0, 4)); year++) {
      const requested = overlapDaysInYear(startsOn, endsOn, year);
      if (!requested) continue;
      const used = existing.rows.reduce((n, r) => n + overlapDaysInYear(r.starts_on, r.ends_on, year), 0);
      if (used + requested > cap)
        return `Not enough ${leaveType.name} balance in ${year}: ${cap} day(s) per year, ${used} already requested/approved, this adds ${requested}.`;
    }
    return null;
  }

  // ================= Module 22: employees, attendance, leave =================
  // Phase 3: duplicate-employee prevention by identity fields.
  async function duplicateEmployee(companyId, d, excludeId = null) {
    const r = await db.execute({ sql: 'SELECT id,name,email,phone,iqama_number,passport_number,user_id FROM employees WHERE company_id=?', args: [companyId] });
    const norm = v => String(v || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
    for (const e of r.rows) {
      if (excludeId && e.id === excludeId) continue;
      if (d.iqamaNumber && norm(e.iqama_number) === norm(d.iqamaNumber)) return { ...e, matched: 'Iqama number' };
      if (d.passportNumber && norm(e.passport_number) === norm(d.passportNumber)) return { ...e, matched: 'passport number' };
      if (d.userId && e.user_id === d.userId) return { ...e, matched: 'linked login user' };
      if (d.email && String(e.email || '').trim().toLowerCase() === d.email.trim().toLowerCase()) return { ...e, matched: 'email' };
      if (d.phone && normalizePhone(d.phone).length >= 7 && normalizePhone(e.phone) === normalizePhone(d.phone)) return { ...e, matched: 'phone' };
    }
    return null;
  }
  app.get('/api/hr/employees', auth, guard('hr'), perm('hr', 'view'), wrap(async (req, res) => {
    await sweepHrExpiryAlerts(req.identity.companyId).catch(e => console.error('hr expiry sweep failed', e));
    const scope = branchClause(req.identity, 'e.');
    const r = await db.execute({ sql: `SELECT e.*,s.name AS shift_name,b.name AS branch_name,u.username AS login_username,m.is_active AS login_active FROM employees e
      LEFT JOIN shifts s ON s.id=e.shift_id LEFT JOIN branches b ON b.id=e.branch_id
      LEFT JOIN users u ON u.id=e.user_id LEFT JOIN memberships m ON m.company_id=e.company_id AND m.user_id=e.user_id
      WHERE e.company_id=?${scope.sql} ORDER BY e.name LIMIT 500`, args: [req.identity.companyId, ...scope.args] });
    // Phase Q5: ID numbers are masked in lists for every role (last 4);
    // full numbers only on the HR/admin employee detail endpoint.
    res.json({ employees: r.rows.map(x => ({ ...x,
      iqama_number: maskId(x.iqama_number), passport_number: maskId(x.passport_number),
      iqamaNumberMasked: maskId(x.iqama_number), passportNumberMasked: maskId(x.passport_number),
      expiryAlerts: employeeExpiryAlerts(x),
      documents: JSON.parse(x.documents_json || '[]'), loginUsername: x.login_username || '', loginStatus: !x.user_id ? 'none' : (Number(x.login_active) === 1 ? 'active' : 'deactivated') })) });
  }));
  app.post('/api/hr/employees', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ name: z.string().trim().min(2).max(140), email: emailOrEmpty,
      phone: z.string().trim().max(40).optional(), department: z.string().trim().max(100).optional(),
      designation: z.string().trim().max(100).optional(), userId: z.string().uuid().nullable().optional(),
      shiftId: z.string().uuid().nullable().optional(), monthlySalary: z.number().nonnegative().max(1e9).default(0),
      housingAllowance: z.number().nonnegative().max(1e9).default(0),
      employeeCode: z.string().trim().max(60).optional(),
      iqamaNumber: z.string().trim().max(40).optional(), iqamaExpiry: z.string().date().nullable().optional(),
      passportNumber: z.string().trim().max(40).optional(), passportExpiry: z.string().date().nullable().optional(),
      contractStart: z.string().date().nullable().optional(), contractEnd: z.string().date().nullable().optional(),
      nationalityType: z.enum(['saudi', 'non_saudi']).default('non_saudi'),
      nationality: z.string().trim().max(80).optional(), iban: ibanOrEmpty,
      joinedOn: z.string().date().nullable().optional(),
      documents: z.array(z.object({ name: z.string().trim().min(1).max(160), url: httpUrl.optional() })).max(30).optional() }), req.body, res);
    if (!d) return;
    if (!await memberOk(req.identity.companyId, d.userId)) return res.status(400).json({ error: 'Linked user is not a member of this workspace.' });
    if (d.shiftId) { const s = await db.execute({ sql: 'SELECT id FROM shifts WHERE id=? AND company_id=?', args: [d.shiftId, req.identity.companyId] }); if (!s.rows.length) return res.status(400).json({ error: 'Shift not found.' }); }
    if (d.contractStart && d.contractEnd && d.contractEnd < d.contractStart)
      return res.status(400).json({ error: 'Contract end must be on or after contract start.' });
    const dupEmp = await duplicateEmployee(req.identity.companyId, d);
    if (dupEmp) return res.status(409).json({ error: `An employee with this ${dupEmp.matched} already exists: ${dupEmp.name}. Open that employee instead of creating a duplicate.`, code: 'DUPLICATE_EMPLOYEE' });
    const id = randomUUID();
    // Employee code: caller-supplied (biometric devices punch by code) or
    // auto EMP-####; unique per company either way.
    let employeeCode = (d.employeeCode || '').trim();
    if (employeeCode) {
      const clash = await db.execute({ sql: 'SELECT id FROM employees WHERE company_id=? AND employee_code=? COLLATE NOCASE', args: [req.identity.companyId, employeeCode] });
      if (clash.rows.length) return res.status(409).json({ error: `Employee code ${employeeCode} is already used in this company.` });
    } else {
      const n = Number((await db.execute({ sql: 'SELECT COUNT(*) AS n FROM employees WHERE company_id=?', args: [req.identity.companyId] })).rows[0].n);
      for (let i = n + 1; ; i++) {
        employeeCode = `EMP-${String(i).padStart(4, '0')}`;
        const clash = await db.execute({ sql: 'SELECT id FROM employees WHERE company_id=? AND employee_code=? COLLATE NOCASE', args: [req.identity.companyId, employeeCode] });
        if (!clash.rows.length) break;
      }
    }
    await db.execute({ sql: `INSERT INTO employees(id,company_id,branch_id,user_id,name,email,phone,department,designation,shift_id,monthly_salary,housing_allowance,employee_code,iqama_number,iqama_expiry,passport_number,passport_expiry,contract_start,contract_end,nationality_type,nationality,joined_on,documents_json,iban)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [id, req.identity.companyId, req.identity.branchId || null, d.userId || null, d.name, d.email || '', d.phone ? normalizePhone(d.phone) : '',
        d.department || '', d.designation || '', d.shiftId || null, cents(d.monthlySalary), cents(d.housingAllowance), employeeCode,
        d.iqamaNumber || '', d.iqamaExpiry || null, d.passportNumber || '', d.passportExpiry || null,
        d.contractStart || null, d.contractEnd || null, d.nationalityType, d.nationality || '',
        d.joinedOn || null, JSON.stringify(d.documents || []), String(d.iban || '').replace(/\s+/g, '').toUpperCase()] });
    await audit(req.identity, 'employee_created', 'employee', id, d.name);
    await sweepHrExpiryAlerts(req.identity.companyId, { force: true }).catch(e => console.error('hr expiry sweep failed', e));
    res.status(201).json({ employee: { id, name: d.name, employeeCode } });
  }));
  app.patch('/api/hr/employees/:id', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ department: z.string().trim().max(100).optional(), designation: z.string().trim().max(100).optional(),
      monthlySalary: z.number().nonnegative().max(1e9).optional(), housingAllowance: z.number().nonnegative().max(1e9).optional(),
      status: z.enum(['active', 'on_leave', 'left']).optional(),
      employeeCode: z.string().trim().max(60).optional(),
      iqamaNumber: z.string().trim().max(40).optional(), iqamaExpiry: z.string().date().nullable().optional(),
      passportNumber: z.string().trim().max(40).optional(), passportExpiry: z.string().date().nullable().optional(),
      contractStart: z.string().date().nullable().optional(), contractEnd: z.string().date().nullable().optional(),
      nationalityType: z.enum(['saudi', 'non_saudi']).optional(), nationality: z.string().trim().max(80).optional(),
      iban: ibanOrEmpty,
      shiftId: z.string().uuid().nullable().optional(), userId: z.string().uuid().nullable().optional() }), req.body, res);
    if (!d) return;
    const scope = branchClause(req.identity);
    const cur = (await db.execute({ sql: `SELECT * FROM employees WHERE id=? AND company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!cur) return res.status(404).json({ error: 'Employee not found.' });
    if (d.userId && !await memberOk(req.identity.companyId, d.userId)) return res.status(400).json({ error: 'Linked user is not a member of this workspace.' });
    const dupEmp2 = await duplicateEmployee(req.identity.companyId, { iqamaNumber: d.iqamaNumber, passportNumber: d.passportNumber, userId: d.userId }, cur.id);
    if (dupEmp2) return res.status(409).json({ error: `An employee with this ${dupEmp2.matched} already exists: ${dupEmp2.name}.`, code: 'DUPLICATE_EMPLOYEE' });
    const sensitive = ['iqamaNumber', 'passportNumber', 'iqamaExpiry', 'passportExpiry', 'contractStart', 'contractEnd', 'nationalityType', 'employeeCode'];
    if (sensitive.some(k => d[k] !== undefined) && !HR_ADMIN_ROLES.includes(req.identity.role))
      return res.status(403).json({ error: 'Only HR/admin can change Iqama, passport, contract or nationality details.' });
    const contractStart = d.contractStart !== undefined ? d.contractStart : cur.contract_start;
    const contractEnd = d.contractEnd !== undefined ? d.contractEnd : cur.contract_end;
    if (contractStart && contractEnd && contractEnd < contractStart)
      return res.status(400).json({ error: 'Contract end must be on or after contract start.' });
    let employeeCode = cur.employee_code;
    if (d.employeeCode !== undefined && d.employeeCode.trim() && d.employeeCode.trim().toLowerCase() !== String(cur.employee_code || '').toLowerCase()) {
      const clash = await db.execute({ sql: 'SELECT id FROM employees WHERE company_id=? AND employee_code=? COLLATE NOCASE AND id!=?', args: [req.identity.companyId, d.employeeCode.trim(), cur.id] });
      if (clash.rows.length) return res.status(409).json({ error: `Employee code ${d.employeeCode.trim()} is already used in this company.` });
      employeeCode = d.employeeCode.trim();
    }
    await db.execute({ sql: `UPDATE employees SET department=?,designation=?,monthly_salary=?,housing_allowance=?,status=?,shift_id=?,user_id=?,
        employee_code=?,iqama_number=?,iqama_expiry=?,passport_number=?,passport_expiry=?,contract_start=?,contract_end=?,
        nationality_type=?,nationality=?,iban=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`,
      args: [d.department ?? cur.department, d.designation ?? cur.designation,
        d.monthlySalary !== undefined ? cents(d.monthlySalary) : cur.monthly_salary,
        d.housingAllowance !== undefined ? cents(d.housingAllowance) : Number(cur.housing_allowance || 0),
        d.status ?? cur.status,
        d.shiftId !== undefined ? d.shiftId : cur.shift_id, d.userId !== undefined ? d.userId : cur.user_id,
        employeeCode,
        d.iqamaNumber ?? cur.iqama_number ?? '', d.iqamaExpiry !== undefined ? d.iqamaExpiry : cur.iqama_expiry,
        d.passportNumber ?? cur.passport_number ?? '', d.passportExpiry !== undefined ? d.passportExpiry : cur.passport_expiry,
        contractStart, contractEnd,
        d.nationalityType ?? cur.nationality_type ?? 'non_saudi', d.nationality ?? cur.nationality ?? '',
        d.iban !== undefined ? String(d.iban).replace(/\s+/g, '').toUpperCase() : (cur.iban || ''),
        cur.id, req.identity.companyId] });
    // Phase F: marking an employee as left automatically deactivates their
    // login for this company (sessions stop immediately). Reactivation is a
    // deliberate admin action in Settings -> Team.
    let loginDeactivated = false;
    const linkedUser = d.userId !== undefined ? d.userId : cur.user_id;
    if ((d.status ?? cur.status) === 'left' && cur.status !== 'left' && linkedUser) {
      const r = await db.execute({ sql: 'UPDATE memberships SET is_active=0 WHERE company_id=? AND user_id=? AND is_active=1', args: [req.identity.companyId, linkedUser] });
      loginDeactivated = r.rowsAffected > 0;
      if (loginDeactivated) await audit(req.identity, 'staff_deactivated', 'users', linkedUser, `employee=${cur.id} marked left`);
    }
    await sweepHrExpiryAlerts(req.identity.companyId, { force: true }).catch(e => console.error('hr expiry sweep failed', e));
    res.json({ ok: true, loginDeactivated });
  }));
  app.get('/api/hr/shifts', auth, guard('hr'), perm('hr', 'view'), wrap(async (req, res) => {
    const r = await db.execute({ sql: 'SELECT * FROM shifts WHERE company_id=? ORDER BY name', args: [req.identity.companyId] });
    res.json({ shifts: r.rows });
  }));
  app.post('/api/hr/shifts', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a valid 24-hour time (HH:MM).');
    const d = parse(z.object({ name: z.string().trim().min(2).max(80), startsAt: timeOfDay.default('09:00'), endsAt: timeOfDay.default('17:00') }), req.body, res);
    if (!d) return;
    if (d.startsAt === d.endsAt) return res.status(400).json({ error: 'Shift start and end cannot be the same time.' });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO shifts(id,company_id,branch_id,name,starts_at,ends_at) VALUES(?,?,?,?,?,?)',
      args: [id, req.identity.companyId, req.identity.branchId || null, d.name, d.startsAt, d.endsAt] });
    res.status(201).json({ shift: { id, ...d } });
  }));
  async function employeeScoped(req, id) {
    const scope = branchClause(req.identity);
    const r = await db.execute({ sql: `SELECT * FROM employees WHERE id=? AND company_id=?${scope.sql}`, args: [id, req.identity.companyId, ...scope.args] });
    return r.rows[0] || null;
  }
  const attendanceBlock = (emp, date) => emp.status === 'left'
    ? 'This employee has left — attendance cannot be recorded for them.'
    : date > today() ? 'Attendance cannot be recorded for a future date.' : null;
  app.post('/api/hr/attendance/check-in', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ employeeId: z.string().uuid(), date: z.string().date().optional() }), req.body, res);
    if (!d) return;
    const emp = await employeeScoped(req, d.employeeId);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });
    const date = d.date || today(), now = new Date().toISOString();
    const blocked = attendanceBlock(emp, date);
    if (blocked) return res.status(400).json({ error: blocked });
    await db.execute({ sql: `INSERT INTO attendance(id,company_id,branch_id,employee_id,work_date,check_in,status) VALUES(?,?,?,?,?,?,'present')
      ON CONFLICT(company_id,employee_id,work_date) DO UPDATE SET check_in=COALESCE(attendance.check_in,excluded.check_in),status='present'`,
      args: [randomUUID(), req.identity.companyId, emp.branch_id, emp.id, date, now] });
    res.status(201).json({ ok: true, date, checkIn: now });
  }));
  app.post('/api/hr/attendance/check-out', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ employeeId: z.string().uuid(), date: z.string().date().optional() }), req.body, res);
    if (!d) return;
    const emp = await employeeScoped(req, d.employeeId);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });
    const date = d.date || today(), now = new Date().toISOString();
    const blocked = attendanceBlock(emp, date);
    if (blocked) return res.status(400).json({ error: blocked });
    const r = await db.execute({ sql: 'UPDATE attendance SET check_out=? WHERE company_id=? AND employee_id=? AND work_date=? AND check_in IS NOT NULL',
      args: [now, req.identity.companyId, emp.id, date] });
    if (!r.rowsAffected) return res.status(409).json({ error: 'No check-in found for that day.' });
    res.json({ ok: true, date, checkOut: now });
  }));
  app.post('/api/hr/attendance/mark', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ employeeId: z.string().uuid(), date: z.string().date(), status: z.enum(['present', 'absent', 'half_day', 'leave']), note: z.string().trim().max(300).optional() }), req.body, res);
    if (!d) return;
    const emp = await employeeScoped(req, d.employeeId);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });
    const blocked = attendanceBlock(emp, d.date);
    if (blocked) return res.status(400).json({ error: blocked });
    await db.execute({ sql: `INSERT INTO attendance(id,company_id,branch_id,employee_id,work_date,status,note) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(company_id,employee_id,work_date) DO UPDATE SET status=excluded.status,note=excluded.note`,
      args: [randomUUID(), req.identity.companyId, emp.branch_id, emp.id, d.date, d.status, d.note || ''] });
    res.status(201).json({ ok: true });
  }));
  app.get('/api/hr/attendance', auth, guard('hr'), perm('hr', 'view'), wrap(async (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : today().slice(0, 7);
    const scope = branchClause(req.identity, 'a.');
    const rows = await db.execute({ sql: `SELECT a.*,e.name AS employee_name FROM attendance a JOIN employees e ON e.id=a.employee_id
      WHERE a.company_id=? AND substr(a.work_date,1,7)=?${scope.sql} ORDER BY a.work_date DESC LIMIT 1000`,
      args: [req.identity.companyId, month, ...scope.args] });
    const summary = {};
    for (const r of rows.rows) {
      const s = summary[r.employee_id] ||= { employeeId: r.employee_id, employeeName: r.employee_name, present: 0, absent: 0, halfDay: 0, leave: 0 };
      if (r.status === 'present') s.present++; else if (r.status === 'absent') s.absent++;
      else if (r.status === 'half_day') s.halfDay++; else if (r.status === 'leave') s.leave++;
    }
    res.json({ month, attendance: rows.rows, summary: Object.values(summary) });
  }));
  app.get('/api/hr/leave-types', auth, guard('hr'), perm('hr', 'view'), wrap(async (req, res) => {
    let r = await db.execute({ sql: 'SELECT * FROM leave_types WHERE company_id=? ORDER BY name', args: [req.identity.companyId] });
    if (!r.rows.length) { // seed sensible defaults once per company
      for (const [name, days, paid] of [['Annual leave', 14, 1], ['Sick leave', 10, 1], ['Unpaid leave', 0, 0]])
        await db.execute({ sql: 'INSERT INTO leave_types(id,company_id,name,days_per_year,paid) VALUES(?,?,?,?,?)', args: [randomUUID(), req.identity.companyId, name, days, paid] });
      r = await db.execute({ sql: 'SELECT * FROM leave_types WHERE company_id=? ORDER BY name', args: [req.identity.companyId] });
    }
    res.json({ leaveTypes: r.rows });
  }));
  app.post('/api/hr/leave-types', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ name: z.string().trim().min(2).max(80), daysPerYear: z.number().int().min(0).max(365).default(0), paid: z.boolean().default(true) }), req.body, res);
    if (!d) return;
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO leave_types(id,company_id,name,days_per_year,paid) VALUES(?,?,?,?,?)', args: [id, req.identity.companyId, d.name, d.daysPerYear, d.paid ? 1 : 0] });
    res.status(201).json({ leaveType: { id, ...d } });
  }));
  app.get('/api/hr/leave-requests', auth, guard('hr'), perm('hr', 'view'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'l.');
    const r = await db.execute({ sql: `SELECT l.*,e.name AS employee_name,t.name AS leave_type_name,t.paid FROM leave_requests l
      JOIN employees e ON e.id=l.employee_id LEFT JOIN leave_types t ON t.id=l.leave_type_id
      WHERE l.company_id=?${scope.sql} ORDER BY l.created_at DESC LIMIT 300`, args: [req.identity.companyId, ...scope.args] });
    res.json({ leaveRequests: r.rows });
  }));
  app.post('/api/hr/leave-requests', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ employeeId: z.string().uuid(), leaveTypeId: z.string().uuid().nullable().optional(),
      startsOn: z.string().date(), endsOn: z.string().date(), reason: z.string().trim().max(500).optional() }), req.body, res);
    if (!d) return;
    if (d.endsOn < d.startsOn) return res.status(400).json({ error: 'End date must be on or after the start date.' });
    const emp = await employeeScoped(req, d.employeeId);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });
    if (emp.status === 'left') return res.status(400).json({ error: 'This employee has left — leave cannot be requested for them.' });
    let leaveType = null;
    if (d.leaveTypeId) { leaveType = (await db.execute({ sql: 'SELECT * FROM leave_types WHERE id=? AND company_id=?', args: [d.leaveTypeId, req.identity.companyId] })).rows[0]; if (!leaveType) return res.status(400).json({ error: 'Leave type not found.' }); }
    const clash = await leaveConflict(req.identity.companyId, emp.id, d.startsOn, d.endsOn);
    if (clash) return res.status(409).json({ error: `This overlaps an existing ${clash.status} leave request (${clash.starts_on} to ${clash.ends_on}).` });
    const balanceError = await leaveBalanceError(req.identity.companyId, emp.id, leaveType, d.startsOn, d.endsOn);
    if (balanceError) return res.status(409).json({ error: balanceError });
    const id = randomUUID(), days = daysBetween(d.startsOn, d.endsOn);
    await db.execute({ sql: `INSERT INTO leave_requests(id,company_id,branch_id,employee_id,leave_type_id,starts_on,ends_on,days,reason) VALUES(?,?,?,?,?,?,?,?,?)`,
      args: [id, req.identity.companyId, emp.branch_id, emp.id, d.leaveTypeId || null, d.startsOn, d.endsOn, days, d.reason || ''] });
    await notifyRoles(req.identity.companyId, ['owner', 'admin', 'manager'],
      { kind: 'leave', title: `Leave request: ${emp.name}`, body: `${d.startsOn} to ${d.endsOn} (${days} day${days === 1 ? '' : 's'})`, linkView: 'Employees', dedupeKey: `leave:${id}` });
    res.status(201).json({ leaveRequest: { id, days, status: 'pending' } });
  }));
  app.post('/api/hr/leave-requests/:id/decision', auth, guard('hr'), permit('owner', 'admin', 'manager', 'hr'), wrap(async (req, res) => {
    const d = parse(z.object({ decision: z.enum(['approved', 'rejected']) }), req.body, res);
    if (!d) return;
    const scope = branchClause(req.identity);
    const lr = (await db.execute({ sql: `SELECT * FROM leave_requests WHERE id=? AND company_id=? AND status='pending'${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!lr) return res.status(404).json({ error: 'Pending leave request not found.' });
    if (d.decision === 'approved') {
      const empRow = await employeeScoped(req, lr.employee_id);
      if (empRow?.status === 'left') return res.status(400).json({ error: 'This employee has left — their leave cannot be approved.' });
      const clash = await leaveConflict(req.identity.companyId, lr.employee_id, lr.starts_on, lr.ends_on,
        { excludeId: lr.id, statuses: ['approved'] });
      if (clash) return res.status(409).json({ error: `This overlaps approved leave (${clash.starts_on} to ${clash.ends_on}).` });
      const leaveType = lr.leave_type_id
        ? (await db.execute({ sql: 'SELECT * FROM leave_types WHERE id=? AND company_id=?', args: [lr.leave_type_id, req.identity.companyId] })).rows[0] : null;
      const balanceError = await leaveBalanceError(req.identity.companyId, lr.employee_id, leaveType,
        lr.starts_on, lr.ends_on, { excludeId: lr.id });
      if (balanceError) return res.status(409).json({ error: balanceError });
    }
    await db.execute({ sql: 'UPDATE leave_requests SET status=?,decided_by=?,decided_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status=\'pending\'',
      args: [d.decision, req.identity.sub, lr.id, req.identity.companyId] });
    if (d.decision === 'approved') { // mark attendance as leave for each day (bounded)
      const start = new Date(`${lr.starts_on}T00:00:00Z`);
      for (let i = 0; i < Math.min(Number(lr.days), 62); i++) {
        const day = new Date(start); day.setUTCDate(day.getUTCDate() + i);
        await db.execute({ sql: `INSERT OR IGNORE INTO attendance(id,company_id,branch_id,employee_id,work_date,status) VALUES(?,?,?,?,?,'leave')`,
          args: [randomUUID(), req.identity.companyId, lr.branch_id, lr.employee_id, day.toISOString().slice(0, 10)] });
      }
    }
    const emp = await employeeScoped(req, lr.employee_id);
    if (emp?.user_id) await notify(req.identity.companyId, [emp.user_id],
      { kind: 'leave', title: `Leave ${d.decision}`, body: `${lr.starts_on} to ${lr.ends_on}`, linkView: 'Employees', dedupeKey: `leave-decision:${lr.id}` });
    await audit(req.identity, `leave_${d.decision}`, 'leave_request', lr.id, '');
    res.json({ ok: true, status: d.decision });
  }));

  // ================= Module 23: payroll, hiring, reviews =================
  app.get('/api/payroll/openings', auth, guard('payroll'), perm('payroll', 'view'), wrap(async (req, res) => {
    const scope = branchClause(req.identity);
    const r = await db.execute({ sql: `SELECT o.*,(SELECT COUNT(*) FROM applicants a WHERE a.opening_id=o.id) AS applicant_count
      FROM job_openings o WHERE o.company_id=?${scope.sql.replaceAll('branch_id', 'o.branch_id')} ORDER BY o.created_at DESC LIMIT 200`,
      args: [req.identity.companyId, ...scope.args] });
    res.json({ openings: r.rows });
  }));
  app.post('/api/payroll/openings', auth, guard('payroll'), perm('payroll', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ title: z.string().trim().min(2).max(160), department: z.string().trim().max(100).optional(), description: z.string().trim().max(4000).optional() }), req.body, res);
    if (!d) return;
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO job_openings(id,company_id,branch_id,title,department,description,created_by) VALUES(?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, req.identity.branchId || null, d.title, d.department || '', d.description || '', req.identity.sub] });
    res.status(201).json({ opening: { id, ...d, status: 'open' } });
  }));
  app.patch('/api/payroll/openings/:id', auth, guard('payroll'), perm('payroll', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ status: z.enum(['open', 'closed', 'filled']) }), req.body, res);
    if (!d) return;
    const scope = branchClause(req.identity);
    const r = await db.execute({ sql: `UPDATE job_openings SET status=? WHERE id=? AND company_id=?${scope.sql}`, args: [d.status, req.params.id, req.identity.companyId, ...scope.args] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Job opening not found.' });
    res.json({ ok: true });
  }));
  app.get('/api/payroll/applicants', auth, guard('payroll'), perm('payroll', 'view'), wrap(async (req, res) => {
    const r = await db.execute({ sql: `SELECT a.*,o.title AS opening_title FROM applicants a JOIN job_openings o ON o.id=a.opening_id
      WHERE a.company_id=? ORDER BY a.created_at DESC LIMIT 500`, args: [req.identity.companyId] });
    res.json({ applicants: r.rows });
  }));
  app.post('/api/payroll/applicants', auth, guard('payroll'), perm('payroll', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ openingId: z.string().uuid(), name: z.string().trim().min(2).max(140),
      email: emailOrEmpty, phone: z.string().trim().max(40).optional(), notes: z.string().trim().max(2000).optional() }), req.body, res);
    if (!d) return;
    const o = await db.execute({ sql: 'SELECT id,branch_id FROM job_openings WHERE id=? AND company_id=?', args: [d.openingId, req.identity.companyId] });
    if (!o.rows.length) return res.status(404).json({ error: 'Job opening not found.' });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO applicants(id,company_id,opening_id,name,email,phone,notes) VALUES(?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, d.openingId, d.name, d.email || '', d.phone || '', d.notes || ''] });
    res.status(201).json({ applicant: { id, stage: 'applied' } });
  }));
  app.patch('/api/payroll/applicants/:id', auth, guard('payroll'), perm('payroll', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ stage: z.enum(['applied', 'screening', 'interview', 'offer', 'hired', 'rejected']), notes: z.string().trim().max(2000).optional() }), req.body, res);
    if (!d) return;
    const r = await db.execute({ sql: 'UPDATE applicants SET stage=?,notes=COALESCE(?,notes),updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?',
      args: [d.stage, d.notes ?? null, req.params.id, req.identity.companyId] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Applicant not found.' });
    res.json({ ok: true, stage: d.stage });
  }));
  app.get('/api/payroll/reviews', auth, guard('payroll'), perm('payroll', 'view'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'r.');
    const r = await db.execute({ sql: `SELECT r.*,e.name AS employee_name,u.name AS reviewer_name FROM performance_reviews r
      JOIN employees e ON e.id=r.employee_id LEFT JOIN users u ON u.id=r.reviewer_id
      WHERE r.company_id=?${scope.sql} ORDER BY r.created_at DESC LIMIT 300`, args: [req.identity.companyId, ...scope.args] });
    res.json({ reviews: r.rows });
  }));
  app.post('/api/payroll/reviews', auth, guard('payroll'), managers, perm('payroll', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ employeeId: z.string().uuid(), period: z.string().trim().min(2).max(40),
      rating: z.number().int().min(1).max(5), notes: z.string().trim().max(4000).optional() }), req.body, res);
    if (!d) return;
    const emp = await employeeScoped(req, d.employeeId);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });
    const dupReview = await db.execute({ sql: 'SELECT id FROM performance_reviews WHERE company_id=? AND employee_id=? AND lower(trim(period))=lower(trim(?)) LIMIT 1',
      args: [req.identity.companyId, emp.id, d.period] });
    if (dupReview.rows.length) return res.status(409).json({ error: `A review for ${emp.name} in period ${d.period} already exists.` });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO performance_reviews(id,company_id,branch_id,employee_id,period,rating,notes,reviewer_id) VALUES(?,?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, emp.branch_id, emp.id, d.period, d.rating, d.notes || '', req.identity.sub] });
    res.status(201).json({ review: { id, ...d } });
  }));
  app.get('/api/payroll/runs', auth, guard('payroll'), perm('payroll', 'view'), wrap(async (req, res) => {
    const r = await db.execute({ sql: 'SELECT * FROM payroll_runs WHERE company_id=? ORDER BY month DESC LIMIT 60', args: [req.identity.companyId] });
    res.json({ runs: r.rows });
  }));
  app.get('/api/payroll/runs/:id', auth, guard('payroll'), perm('payroll', 'view'), wrap(async (req, res) => {
    const run = (await db.execute({ sql: 'SELECT * FROM payroll_runs WHERE id=? AND company_id=?', args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!run) return res.status(404).json({ error: 'Payroll run not found.' });
    const slips = await db.execute({ sql: `SELECT p.*,e.name AS employee_name,e.department,e.designation FROM payslips p
      JOIN employees e ON e.id=p.employee_id WHERE p.payroll_run_id=? AND p.company_id=? ORDER BY e.name`, args: [run.id, req.identity.companyId] });
    res.json({ run, payslips: slips.rows.map(x => ({ ...x, details: JSON.parse(x.details_json || '{}') })) });
  }));
  // Payroll math (Phase Q5 breakdown): basic = monthly salary, plus housing
  // allowance, per-run allowance lines, overtime (hours x basic/standard
  // hours x configurable multiplier) and approved sales commission (Q4) =
  // gross. Attendance deduction = (basic+housing) x unpaid days / calendar
  // days (absent + half-day/2 + approved unpaid leave not already marked
  // absent). GOSI employee share (configurable rates on basic+housing,
  // capped; hr-saudi.js) and per-run deduction lines come off; approved
  // reimbursements add back. Employer GOSI is a company cost shown
  // separately and journalled, never deducted from the employee.
  // net = gross - attendance deduction - other deductions - GOSI employee
  //       + reimbursements.
  // Phase 3: WPS (Wage Protection System) salary file for a payroll run.
  app.get('/api/payroll/runs/:id/wps.csv', auth, guard('payroll'), perm('payroll', 'view'), wrap(async (req, res) => {
    const scope = branchClause(req.identity);
    const run = (await db.execute({ sql: `SELECT * FROM payroll_runs WHERE id=? AND company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!run) return res.status(404).json({ error: 'Payroll run not found.' });
    const slips = await db.execute({ sql: `SELECT p.*,e.name AS employee_name,e.employee_code,e.iqama_number,e.iban FROM payslips p LEFT JOIN employees e ON e.id=p.employee_id WHERE p.company_id=? AND p.payroll_run_id=? ORDER BY e.name`, args: [req.identity.companyId, run.id] });
    const esc = v => { let t = String(v ?? ''); if (/^[=+\-@]/.test(t)) t = "'" + t; return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
    const amt = c => (Number(c || 0) / 100).toFixed(2);
    const rows = [['Employee code','Employee name','Iqama number','IBAN','Basic','Housing','Allowances','Overtime','Commission','Deductions','Net salary','Month']];
    for (const p of slips.rows) rows.push([p.employee_code || '', p.employee_name || '', p.iqama_number || '', p.iban || '',
      amt(p.basic), amt(p.housing), amt(p.allowances), amt(p.overtime), amt(p.commission),
      amt(Number(p.deductions || 0) + Number(p.gosi_employee || 0) + Number(p.other_deductions || 0)), amt(p.net), run.month]);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="wps-${run.month}.csv"`);
    res.send(rows.map(r => r.map(esc).join(',')).join('\n'));
  }));
  app.post('/api/payroll/runs', auth, guard('payroll'), perm('payroll', 'edit'), wrap(async (req, res) => {
    const lineInput = z.object({ label: z.string().trim().min(1).max(120), amount: z.number().nonnegative().max(1e9) });
    const d = parse(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Payroll month must be YYYY-MM with month 01-12.'),
      adjustments: z.array(z.object({ employeeId: z.string().uuid(),
        overtimeHours: z.number().min(0).max(744).default(0),
        allowances: z.array(lineInput).max(30).default([]),
        deductions: z.array(lineInput).max(30).default([]) })).max(500).optional() }), req.body, res);
    if (!d) return;
    const existing = await db.execute({ sql: 'SELECT id,status FROM payroll_runs WHERE company_id=? AND month=?', args: [req.identity.companyId, d.month] });
    if (existing.rows.length) return res.status(409).json({ error: `Payroll for ${d.month} already exists (${existing.rows[0].status}).` });
    const [y, m] = d.month.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const monthStart = `${d.month}-01`, monthEnd = `${d.month}-${String(daysInMonth).padStart(2, '0')}`;
    const scope = branchClause(req.identity, 'e.');
    const emps = await db.execute({ sql: `SELECT e.* FROM employees e WHERE e.company_id=? AND e.status!='left'${scope.sql} ORDER BY e.name`,
      args: [req.identity.companyId, ...scope.args] });
    if (!emps.rows.length) return res.status(409).json({ error: 'Add at least one active employee before running payroll.' });
    const runId = randomUUID();
    const approvedCommission = await approvedCommissionForPayroll(req.identity.companyId, d.month);
    const hrSettings = await getHrSettings(req.identity.companyId);
    const adjByEmployee = new Map((d.adjustments || []).map(a => [a.employeeId, a]));
    let totalGross = 0, totalDed = 0, totalNet = 0, totalCommission = 0;
    let totalGosiEmployee = 0, totalGosiEmployer = 0, totalAllowances = 0, totalOvertime = 0;
    const slipOps = [], commissionPayoutIds = [];
    for (const emp of emps.rows) {
      const att = await db.execute({ sql: `SELECT work_date,status FROM attendance WHERE company_id=? AND employee_id=? AND substr(work_date,1,7)=?`,
        args: [req.identity.companyId, emp.id, d.month] });
      const by = {};
      for (const x of att.rows) by[x.status] = (by[x.status] || 0) + 1;
      const unpaidLeave = await db.execute({ sql: `SELECT l.starts_on,l.ends_on FROM leave_requests l LEFT JOIN leave_types t ON t.id=l.leave_type_id
        WHERE l.company_id=? AND l.employee_id=? AND l.status='approved' AND COALESCE(t.paid,1)=0 AND l.starts_on<=? AND l.ends_on>=?`,
        args: [req.identity.companyId, emp.id, monthEnd, monthStart] });
      // Dedupe by calendar date: overlapping unpaid-leave requests, and a
      // day marked absent that is also unpaid leave, deduct ONCE.
      const unpaidDates = new Set();
      for (const l of unpaidLeave.rows) {
        const from = l.starts_on < monthStart ? monthStart : l.starts_on;
        const to = l.ends_on > monthEnd ? monthEnd : l.ends_on;
        for (let day = from; day <= to;) {
          unpaidDates.add(day);
          const next = new Date(`${day}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
          day = next.toISOString().slice(0, 10);
        }
      }
      const unpaidDays = unpaidDates.size;
      let absentDays = 0;
      for (const x of att.rows) {
        if (unpaidDates.has(x.work_date)) continue; // already deducted as unpaid leave
        if (x.status === 'absent') absentDays += 1;
        else if (x.status === 'half_day') absentDays += 0.5;
      }
      const deductionDays = Math.min(daysInMonth, absentDays + unpaidDays);
      const basic = Number(emp.monthly_salary), housing = Number(emp.housing_allowance || 0);
      const adj = adjByEmployee.get(emp.id) || { overtimeHours: 0, allowances: [], deductions: [] };
      const allowanceLines = (adj.allowances || []).map(l => ({ label: l.label, amount: cents(l.amount) }));
      const deductionLines = (adj.deductions || []).map(l => ({ label: l.label, amount: cents(l.amount) }));
      const allowances = allowanceLines.reduce((n, l) => n + l.amount, 0);
      const otherDeductions = deductionLines.reduce((n, l) => n + l.amount, 0);
      const overtime = computeOvertime({ basic, hours: adj.overtimeHours || 0, settings: hrSettings });
      const gosi = computeGosi({ basic, housing, nationalityType: emp.nationality_type || 'non_saudi', settings: hrSettings });
      const deductions = Math.round((basic + housing) * deductionDays / daysInMonth);
      let reimbursements = 0, expenseIds = [];
      if (emp.user_id) {
        const ex = await db.execute({ sql: `SELECT id,amount FROM expenses WHERE company_id=? AND submitted_by=? AND status='approved' AND substr(occurred_on,1,7)=?`,
          args: [req.identity.companyId, emp.user_id, d.month] });
        expenseIds = ex.rows.map(x => x.id);
        reimbursements = ex.rows.reduce((n, x) => n + Number(x.amount), 0);
      }
      const commissionEntry = emp.user_id ? approvedCommission[emp.user_id] : null;
      const commission = commissionEntry ? commissionEntry.total : 0;
      if (commissionEntry) commissionPayoutIds.push(...commissionEntry.payoutIds);
      const gross = basic + housing + allowances + overtime.amount + commission;
      const net = gross - deductions - otherDeductions - gosi.employee + reimbursements;
      if (net < 0) return res.status(400).json({ error: `Payroll for ${emp.name} would be negative (${(net / 100).toFixed(2)}): deductions exceed pay. Reduce the deduction lines for this employee and run again.` });
      totalGross += gross; totalDed += deductions; totalNet += net; totalCommission += commission;
      totalGosiEmployee += gosi.employee; totalGosiEmployer += gosi.employer;
      totalAllowances += allowances; totalOvertime += overtime.amount;
      slipOps.push({ sql: `INSERT INTO payslips(id,company_id,payroll_run_id,employee_id,gross,deductions,reimbursements,commission,basic,housing,allowances,overtime,overtime_hours,gosi_employee,gosi_employer,other_deductions,net,details_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [randomUUID(), req.identity.companyId, runId, emp.id, gross, deductions, reimbursements, commission,
          basic, housing, allowances, overtime.amount, overtime.hours, gosi.employee, gosi.employer, otherDeductions, net,
          JSON.stringify({ month: d.month, daysInMonth, present: by.present || 0, absentDays, unpaidLeaveDays: unpaidDays, deductionDays, expenseIds,
            commission, commissionPayoutIds: commissionEntry ? commissionEntry.payoutIds : [],
            basic, housing, allowances, allowanceLines, overtime: overtime.amount, overtimeHours: overtime.hours,
            overtimeMultiplier: overtime.multiplier, overtimeHourlyRate: overtime.hourlyRate,
            otherDeductions, deductionLines, gosiEmployee: gosi.employee, gosiEmployer: gosi.employer,
            gosiBase: gosi.base, gosiCapped: gosi.capped, nationalityType: gosi.nationalityType,
            employeeCode: emp.employee_code || '' })] });
    }
    await db.batch([{ sql: `INSERT INTO payroll_runs(id,company_id,branch_id,month,total_gross,total_deductions,total_net,total_gosi_employee,total_gosi_employer,total_allowances,total_overtime,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [runId, req.identity.companyId, req.identity.branchId || null, d.month, totalGross, totalDed, totalNet,
        totalGosiEmployee, totalGosiEmployer, totalAllowances, totalOvertime, req.identity.sub] }, ...slipOps], 'write');
    if (commissionPayoutIds.length) await markCommissionInPayroll(req.identity.companyId, commissionPayoutIds, runId);
    await audit(req.identity, 'payroll_run_created', 'payroll_run', runId, `${d.month} net=${totalNet} commission=${totalCommission} gosiEmployee=${totalGosiEmployee} gosiEmployer=${totalGosiEmployer}`);
    res.status(201).json({ run: { id: runId, month: d.month, status: 'draft', totalGross, totalDeductions: totalDed, totalCommission,
      totalGosiEmployee, totalGosiEmployer, totalAllowances, totalOvertime, totalNet, employees: emps.rows.length } });
  }));
  app.post('/api/payroll/runs/:id/post', auth, guard('payroll'), permit('owner', 'admin', 'manager', 'accountant', 'hr'), perm('payroll', 'edit'), wrap(async (req, res) => {
    const run = (await db.execute({ sql: 'SELECT * FROM payroll_runs WHERE id=? AND company_id=?', args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!run) return res.status(404).json({ error: 'Payroll run not found.' });
    if (run.status !== 'draft') return res.status(409).json({ error: `Payroll run is already ${run.status}.` });
    const negSlip = (await db.execute({ sql: 'SELECT COUNT(*) AS n FROM payslips WHERE payroll_run_id=? AND company_id=? AND net<0', args: [run.id, req.identity.companyId] })).rows[0];
    if (Number(run.total_net) < 0 || Number(negSlip.n) > 0)
      return res.status(409).json({ error: 'This payroll run has a negative net pay and cannot be posted. Fix the deductions first.' });
    const gate = await approvalGate(req.identity, { entity: 'payroll', referenceId: run.id, amount: Number(run.total_net) });
    if (gate.blocked) return res.status(409).json({ error: `Payroll total is above the approval threshold (${gate.threshold}). Approval requested from ${gate.approverRole}.`, approvalRequestId: gate.requestId });
    const slips = await db.execute({ sql: 'SELECT * FROM payslips WHERE payroll_run_id=? AND company_id=?', args: [run.id, req.identity.companyId] });
    const sum = f => slips.rows.reduce((n, x) => n + Number(x[f] || 0), 0);
    const reimb = sum('reimbursements'), gosiEmployee = sum('gosi_employee'),
      gosiEmployer = sum('gosi_employer'), otherDeductions = sum('other_deductions');
    // Dr payroll expense = gross - attendance deduction + reimbursements
    // + employer GOSI cost. Cr payroll payable (net), GOSI payable
    // (employee + employer shares), other-deductions payable. Balanced:
    // net + gosiEmp + gosiEr + other = gross - attDed + reimb + gosiEr.
    // (Pre-Q5 slips have zero GOSI/other columns and gross excluded
    // commission; their details carry commission, added back here.)
    const legacyCommission = slips.rows.reduce((n, x) => { let det = {}; try { det = JSON.parse(x.details_json || '{}'); } catch {} return n + (det.basic === undefined ? Number(x.commission || 0) : 0); }, 0);
    const expenseAmount = Number(run.total_gross) - Number(run.total_deductions) + reimb + legacyCommission + gosiEmployer;
    let journalId = null;
    if (expenseAmount > 0) journalId = await postJournal(req.identity, {
      date: `${run.month}-01`, description: `Payroll ${run.month}`, sourceType: 'payroll', sourceId: run.id,
      lines: [{ code: '6100', debit: expenseAmount, memo: 'Payroll expense incl. employer GOSI' },
        { code: '2200', credit: Number(run.total_net), memo: 'Net pay payable' },
        ...(gosiEmployee + gosiEmployer > 0 ? [{ code: '2210', credit: gosiEmployee + gosiEmployer, memo: 'GOSI payable (employee + employer)' }] : []),
        ...(otherDeductions > 0 ? [{ code: '2220', credit: otherDeductions, memo: 'Other payroll deductions payable' }] : [])]
        .filter(l => (l.debit || l.credit) > 0) });
    const expenseIds = slips.rows.flatMap(x => JSON.parse(x.details_json || '{}').expenseIds || []);
    const ops = [{ sql: "UPDATE payroll_runs SET status='posted',journal_entry_id=?,posted_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='draft'",
      args: [journalId, run.id, req.identity.companyId] }];
    for (const eid of expenseIds) ops.push({ sql: "UPDATE expenses SET status='paid',updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='approved'", args: [eid, req.identity.companyId] });
    await db.batch(ops, 'write');
    await audit(req.identity, 'payroll_posted', 'payroll_run', run.id, `net=${run.total_net}`);
    res.json({ ok: true, status: 'posted', journalEntryId: journalId });
  }));
  app.post('/api/payroll/runs/:id/pay', auth, guard('payroll'), permit('owner', 'admin', 'manager', 'accountant', 'hr'), perm('payroll', 'edit'), wrap(async (req, res) => {
    const run = (await db.execute({ sql: 'SELECT * FROM payroll_runs WHERE id=? AND company_id=?', args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!run) return res.status(404).json({ error: 'Payroll run not found.' });
    if (run.status !== 'posted') return res.status(409).json({ error: 'Post the payroll run before paying it.' });
    if (Number(run.total_net) < 0) return res.status(409).json({ error: 'This payroll run has a negative net pay and cannot be paid.' });
    let journalId = null;
    if (Number(run.total_net) > 0) journalId = await postJournal(req.identity, {
      description: `Payroll payment ${run.month}`, sourceType: 'payroll_payment', sourceId: run.id,
      lines: [{ code: '2200', debit: Number(run.total_net) }, { code: '1000', credit: Number(run.total_net) }] });
    await db.execute({ sql: "UPDATE payroll_runs SET status='paid' WHERE id=? AND company_id=? AND status='posted'", args: [run.id, req.identity.companyId] });
    await markPayrollCommissionPaid(req.identity.companyId, run.id);
    await audit(req.identity, 'payroll_paid', 'payroll_run', run.id, `net=${run.total_net}`);
    res.json({ ok: true, status: 'paid', journalEntryId: journalId });
  }));
  app.get('/api/payroll/payslips/:id/pdf', auth, guard('payroll'), perm('payroll', 'view'), wrap(async (req, res) => {
    const slip = (await db.execute({ sql: `SELECT p.*,e.name AS employee_name,r.month FROM payslips p
      JOIN employees e ON e.id=p.employee_id JOIN payroll_runs r ON r.id=p.payroll_run_id
      WHERE p.id=? AND p.company_id=?`, args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!slip) return res.status(404).json({ error: 'Payslip not found.' });
    const settings = await getCompanySettings(req.identity.companyId);
    const det = JSON.parse(slip.details_json || '{}');
    const pdf = await buildDocumentPdf({ settings,
      doc: { kindLabel: 'Payslip', number: `${slip.month}-${slip.id.slice(0, 6).toUpperCase()}`, currency: settings.currencyCode,
        subtotal: Number(slip.gross), discount: Number(slip.deductions), tax: 0, tax_rate_bps: 0,
        total: Number(slip.net), paid: 0, credited: 0, status: 'issued', created_at: slip.created_at },
      lines: [
        { description: `Basic salary (${slip.month})`, quantity: 1, unit_price: Number(slip.basic || slip.gross), line_total: Number(slip.basic || slip.gross) },
        ...(Number(slip.housing || 0) > 0 ? [{ description: 'Housing allowance', quantity: 1, unit_price: Number(slip.housing), line_total: Number(slip.housing) }] : []),
        ...((det.allowanceLines || []).map(l => ({ description: `Allowance: ${l.label}`, quantity: 1, unit_price: Number(l.amount), line_total: Number(l.amount) }))),
        ...(Number(slip.overtime || 0) > 0 ? [{ description: `Overtime ${det.overtimeHours ?? slip.overtime_hours}h x ${det.overtimeMultiplier ?? ''}`, quantity: 1, unit_price: Number(slip.overtime), line_total: Number(slip.overtime) }] : []),
        ...(Number(slip.commission || 0) > 0 ? [{ description: `Sales commission (${slip.month})`, quantity: 1, unit_price: Number(slip.commission), line_total: Number(slip.commission) }] : []),
        ...(Number(slip.reimbursements) ? [{ description: 'Expense reimbursements', quantity: 1, unit_price: Number(slip.reimbursements), line_total: Number(slip.reimbursements) }] : []),
        ...(Number(slip.deductions || 0) > 0 ? [{ description: 'Attendance / unpaid-leave deduction', quantity: 1, unit_price: -Number(slip.deductions), line_total: -Number(slip.deductions) }] : []),
        ...(Number(slip.gosi_employee || 0) > 0 ? [{ description: 'GOSI (employee share)', quantity: 1, unit_price: -Number(slip.gosi_employee), line_total: -Number(slip.gosi_employee) }] : []),
        ...((det.deductionLines || []).map(l => ({ description: `Deduction: ${l.label}`, quantity: 1, unit_price: -Number(l.amount), line_total: -Number(l.amount) }))),
        ...(Number(slip.gosi_employer || 0) > 0 ? [{ description: `Employer GOSI cost (company cost, not deducted): ${(Number(slip.gosi_employer) / 100).toFixed(2)}`, quantity: 1, unit_price: 0, line_total: 0 }] : []),
        { description: `Attendance: present ${det.present ?? 0}, absent ${det.absentDays ?? 0}, unpaid leave ${det.unpaidLeaveDays ?? 0}`, quantity: 1, unit_price: 0, line_total: 0 },
      ], contactName: slip.employee_name });
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="payslip-${slip.month}.pdf"` }).send(pdf);
  }));

  // ================= Module 24: documents, e-sign, wiki =================
  const DOC_MAX = 512 * 1024;
  function validDocument(dataUrl) {
    const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl || '');
    if (!m) return null;
    const allowed = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'text/plain', 'text/csv'];
    if (!allowed.includes(m[1].toLowerCase())) return null;
    let buf; try { buf = Buffer.from(m[2], 'base64'); } catch { return null; }
    if (!buf.length || buf.length > DOC_MAX) return null;
    if (m[1] === 'application/pdf' && buf.subarray(0, 4).toString() !== '%PDF') return null;
    if (m[1].startsWith('image/') && !validImage(dataUrl, DOC_MAX)) return null;
    return { mime: m[1].toLowerCase(), size: buf.length };
  }
  app.get('/api/documents/folders', auth, guard('documents'), perm('documents', 'view'), wrap(async (req, res) => {
    const r = await db.execute({ sql: 'SELECT * FROM document_folders WHERE company_id=? ORDER BY name', args: [req.identity.companyId] });
    res.json({ folders: r.rows });
  }));
  app.post('/api/documents/folders', auth, guard('documents'), perm('documents', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ name: z.string().trim().min(2).max(120) }), req.body, res);
    if (!d) return;
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO document_folders(id,company_id,branch_id,name) VALUES(?,?,?,?)', args: [id, req.identity.companyId, req.identity.branchId || null, d.name] });
    res.status(201).json({ folder: { id, name: d.name } });
  }));
  app.get('/api/documents', auth, guard('documents'), perm('documents', 'view'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'd.');
    const q = String(req.query.q || '').trim();
    const r = await db.execute({ sql: `SELECT d.id,d.folder_id,d.name,d.kind,d.mime_type,d.size_bytes,d.url,d.created_at,f.name AS folder_name
      FROM documents d LEFT JOIN document_folders f ON f.id=d.folder_id
      WHERE d.company_id=?${scope.sql}${q ? ' AND d.name LIKE ?' : ''} ORDER BY d.created_at DESC LIMIT 300`,
      args: [req.identity.companyId, ...scope.args, ...(q ? [`%${q}%`] : [])] });
    res.json({ documents: r.rows.map(d => ({ ...d, url: d.kind === 'link' && !isHttpUrl(d.url) ? '' : d.url })) });
  }));
  app.post('/api/documents', auth, guard('documents'), perm('documents', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ name: z.string().trim().min(2).max(200), folderId: z.string().uuid().nullable().optional(),
      dataUrl: z.string().max(760000).optional(), url: httpUrl.optional() }), req.body, res);
    if (!d) return;
    if (!d.dataUrl && !d.url) return res.status(400).json({ error: 'Upload a file (PDF/image/text up to 512 KB) or add a link.' });
    if (d.folderId) { const f = await db.execute({ sql: 'SELECT id FROM document_folders WHERE id=? AND company_id=?', args: [d.folderId, req.identity.companyId] }); if (!f.rows.length) return res.status(400).json({ error: 'Folder not found.' }); }
    let mime = '', size = 0;
    if (d.dataUrl) { const v = validDocument(d.dataUrl); if (!v) return res.status(400).json({ error: 'File must be PDF, PNG, JPEG, WebP, text or CSV, up to 512 KB.' }); mime = v.mime; size = v.size; }
    const id = randomUUID();
    await db.execute({ sql: `INSERT INTO documents(id,company_id,branch_id,folder_id,name,kind,mime_type,size_bytes,data_url,url,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      args: [id, req.identity.companyId, req.identity.branchId || null, d.folderId || null, d.name, d.dataUrl ? 'file' : 'link', mime, size, d.dataUrl || null, d.url || '', req.identity.sub] });
    await audit(req.identity, 'document_added', 'document', id, d.name);
    res.status(201).json({ document: { id, name: d.name, kind: d.dataUrl ? 'file' : 'link', sizeBytes: size } });
  }));
  app.get('/api/documents/:id/download', auth, guard('documents'), perm('documents', 'view'), wrap(async (req, res) => {
    const scope = branchClause(req.identity);
    const doc = (await db.execute({ sql: `SELECT * FROM documents WHERE id=? AND company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!doc) return res.status(404).json({ error: 'Document not found.' });
    if (doc.kind === 'link') {
      if (!isHttpUrl(doc.url)) return res.status(400).json({ error: 'This document link is not an http(s) link and cannot be opened.' });
      return res.json({ url: doc.url });
    }
    const buf = Buffer.from(String(doc.data_url).split(',')[1] || '', 'base64');
    res.set({ 'Content-Type': doc.mime_type || 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${doc.name.replaceAll('"', '')}"` }).send(buf);
  }));
  app.delete('/api/documents/:id', auth, guard('documents'), perm('documents', 'edit'), wrap(async (req, res) => {
    const scope = branchClause(req.identity);
    const r = await db.execute({ sql: `DELETE FROM documents WHERE id=? AND company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Document not found.' });
    await audit(req.identity, 'document_deleted', 'document', req.params.id, '');
    res.json({ ok: true });
  }));
  const slugify = s => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'page';
  app.get('/api/wiki', auth, guard('documents'), perm('documents', 'view'), wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const r = await db.execute({ sql: `SELECT id,title,slug,substr(body,1,240) AS excerpt,updated_at FROM wiki_pages
      WHERE company_id=?${q ? ' AND (title LIKE ? OR body LIKE ?)' : ''} ORDER BY updated_at DESC LIMIT 200`,
      args: [req.identity.companyId, ...(q ? [`%${q}%`, `%${q}%`] : [])] });
    res.json({ pages: r.rows });
  }));
  app.get('/api/wiki/:slug', auth, guard('documents'), perm('documents', 'view'), wrap(async (req, res) => {
    const r = await db.execute({ sql: 'SELECT * FROM wiki_pages WHERE company_id=? AND slug=?', args: [req.identity.companyId, req.params.slug] });
    if (!r.rows.length) return res.status(404).json({ error: 'Wiki page not found.' });
    res.json({ page: r.rows[0] });
  }));
  app.post('/api/wiki', auth, guard('documents'), perm('documents', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ title: z.string().trim().min(2).max(200), body: z.string().max(50000).default('') }), req.body, res);
    if (!d) return;
    const slug = slugify(d.title), id = randomUUID();
    await db.execute({ sql: `INSERT INTO wiki_pages(id,company_id,branch_id,title,slug,body,updated_by) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(company_id,slug) DO UPDATE SET title=excluded.title,body=excluded.body,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`,
      args: [id, req.identity.companyId, req.identity.branchId || null, d.title, slug, d.body, req.identity.sub] });
    res.status(201).json({ page: { slug, title: d.title } });
  }));
  app.get('/api/signatures', auth, guard('documents'), perm('documents', 'view'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 's.');
    const r = await db.execute({ sql: `SELECT s.id,s.title,s.signer_name,s.signer_email,s.status,s.expires_at,s.signed_name,s.signed_at,s.created_at,d.name AS document_name
      FROM signature_requests s LEFT JOIN documents d ON d.id=s.document_id
      WHERE s.company_id=?${scope.sql} ORDER BY s.created_at DESC LIMIT 200`, args: [req.identity.companyId, ...scope.args] });
    res.json({ signatures: r.rows });
  }));
  app.post('/api/signatures', auth, guard('documents'), perm('documents', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ title: z.string().trim().min(2).max(200), documentId: z.string().uuid().nullable().optional(),
      signerName: z.string().trim().max(140).optional(), signerEmail: z.string().trim().max(254).optional(),
      expiresInDays: z.number().int().min(1).max(90).default(14) }), req.body, res);
    if (!d) return;
    if (d.documentId) { const doc = await db.execute({ sql: 'SELECT id FROM documents WHERE id=? AND company_id=?', args: [d.documentId, req.identity.companyId] }); if (!doc.rows.length) return res.status(400).json({ error: 'Document not found.' }); }
    const token = newToken(), id = randomUUID();
    const expires = new Date(Date.now() + d.expiresInDays * 86400000).toISOString();
    await db.execute({ sql: `INSERT INTO signature_requests(id,company_id,branch_id,document_id,title,signer_name,signer_email,token_hash,expires_at,created_by)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
      args: [id, req.identity.companyId, req.identity.branchId || null, d.documentId || null, d.title, d.signerName || '', d.signerEmail || '', sha256(token), expires, req.identity.sub] });
    if (d.signerEmail) await queueDelivery(req.identity.companyId, { channel: 'email', recipient: d.signerEmail,
      subject: `Please sign: ${d.title}`, body: `You have been asked to sign "${d.title}". Open your signing link from the sender. It expires ${expires.slice(0, 10)}.`,
      kind: 'signature_request', referenceId: id, dedupeKey: `sign:${id}`, createdBy: req.identity.sub });
    await audit(req.identity, 'signature_requested', 'signature_request', id, d.title);
    res.status(201).json({ signature: { id, title: d.title, status: 'pending', expiresAt: expires }, signUrl: `/?sign=${token}` });
  }));
  app.get('/api/signatures/:id/record', auth, guard('documents'), perm('documents', 'view'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 's.');
    const r = (await db.execute({ sql: `SELECT s.*,d.name AS document_name FROM signature_requests s LEFT JOIN documents d ON d.id=s.document_id
      WHERE s.id=? AND s.company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!r) return res.status(404).json({ error: 'Signature request not found.' });
    const { token_hash, ...safe } = r;
    res.json({ record: safe });
  }));
  // Public signing page API (token is the credential; hashed at rest).
  app.get('/api/sign/:token', wrap(async (req, res) => {
    const r = (await db.execute({ sql: `SELECT s.title,s.signer_name,s.status,s.expires_at,s.signed_name,s.signed_at,d.name AS document_name,c.name AS company_name
      FROM signature_requests s JOIN companies c ON c.id=s.company_id LEFT JOIN documents d ON d.id=s.document_id WHERE s.token_hash=?`,
      args: [sha256(req.params.token)] })).rows[0];
    if (!r) return res.status(404).json({ error: 'Signing link not found.' });
    if (r.status === 'pending' && r.expires_at < new Date().toISOString()) r.status = 'expired';
    res.json({ signing: r });
  }));
  app.post('/api/sign/:token', wrap(async (req, res) => {
    const d = parse(z.object({ signedName: z.string().trim().min(2).max(140),
      signatureDataUrl: z.string().max(400000) }), req.body, res);
    if (!d) return;
    if (!validImage(d.signatureDataUrl, 300 * 1024)) return res.status(400).json({ error: 'Draw your signature in the box.' });
    const r = (await db.execute({ sql: 'SELECT * FROM signature_requests WHERE token_hash=?', args: [sha256(req.params.token)] })).rows[0];
    if (!r) return res.status(404).json({ error: 'Signing link not found.' });
    if (r.status !== 'pending') return res.status(409).json({ error: `This request is already ${r.status}.` });
    if (r.expires_at < new Date().toISOString()) return res.status(410).json({ error: 'This signing link has expired.' });
    const now = new Date().toISOString();
    await db.execute({ sql: `UPDATE signature_requests SET status='signed',signed_name=?,signature_data_url=?,signed_at=? WHERE id=? AND status='pending'`,
      args: [d.signedName, d.signatureDataUrl, now, r.id] });
    await notifyRoles(r.company_id, ['owner', 'admin', 'manager'],
      { kind: 'signature', title: `Signed: ${r.title}`, body: `Signed by ${d.signedName}`, linkView: 'Documents', dedupeKey: `signed:${r.id}` });
    await audit({ companyId: r.company_id, sub: null, branchId: r.branch_id }, 'document_signed', 'signature_request', r.id, `by=${d.signedName} at=${now}`);
    res.json({ ok: true, status: 'signed', signedAt: now });
  }));

  // ================= Module 25: customer portal =================
  // Storefronts (multiple per company, separate links) live in
  // server/storefronts.js (Phase K); the portal stays here.
  // Customer portal magic links (hashed, expiring, revocable, single customer).
  app.post('/api/portal/links', auth, guard('storefront'), perm('storefront', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ contactId: z.string().uuid(), expiresInDays: z.number().int().min(1).max(365).default(90) }), req.body, res);
    if (!d) return;
    const contact = await contactRow(req.identity.companyId, d.contactId);
    if (!contact) return res.status(404).json({ error: 'Customer not found.' });
    const token = newToken(), id = randomUUID();
    const expires = new Date(Date.now() + d.expiresInDays * 86400000).toISOString();
    await db.execute({ sql: 'INSERT INTO portal_tokens(id,company_id,contact_id,token_hash,expires_at,created_by) VALUES(?,?,?,?,?,?)',
      args: [id, req.identity.companyId, contact.id, sha256(token), expires, req.identity.sub] });
    if (contact.email) await queueDelivery(req.identity.companyId, { channel: 'email', recipient: contact.email,
      subject: 'Your customer portal link', body: 'Your secure customer portal link was created. Ask the sender to share it with you if you did not receive it.',
      kind: 'portal_link', referenceId: id, contactId: contact.id, dedupeKey: `portal:${id}`, createdBy: req.identity.sub });
    await audit(req.identity, 'portal_link_created', 'contact', contact.id, `expires=${expires.slice(0, 10)}`);
    res.status(201).json({ link: { id, expiresAt: expires }, portalUrl: `/?portal=${token}` });
  }));
  app.get('/api/portal/links', auth, guard('storefront'), perm('storefront', 'view'), wrap(async (req, res) => {
    const r = await db.execute({ sql: `SELECT p.id,p.contact_id,p.expires_at,p.revoked_at,p.last_used_at,p.created_at,c.name AS contact_name
      FROM portal_tokens p JOIN contacts c ON c.id=p.contact_id WHERE p.company_id=? ORDER BY p.created_at DESC LIMIT 200`, args: [req.identity.companyId] });
    res.json({ links: r.rows });
  }));
  app.post('/api/portal/links/:id/revoke', auth, guard('storefront'), perm('storefront', 'edit'), wrap(async (req, res) => {
    const r = await db.execute({ sql: 'UPDATE portal_tokens SET revoked_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND revoked_at IS NULL', args: [req.params.id, req.identity.companyId] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Portal link not found or already revoked.' });
    res.json({ ok: true });
  }));
  async function portalIdentity(token) {
    const r = (await db.execute({ sql: `SELECT p.*,c.name AS contact_name,c.email AS contact_email,s.portal_enabled
      FROM portal_tokens p JOIN contacts c ON c.id=p.contact_id AND c.company_id=p.company_id
      LEFT JOIN company_settings s ON s.company_id=p.company_id WHERE p.token_hash=?`, args: [sha256(token)] })).rows[0];
    if (!r || r.revoked_at || r.expires_at < new Date().toISOString()) return null;
    if (r.portal_enabled !== null && Number(r.portal_enabled) !== 1) return null;
    if (!await moduleEnabled(r.company_id, 'storefront')) return null;
    await db.execute({ sql: 'UPDATE portal_tokens SET last_used_at=CURRENT_TIMESTAMP WHERE id=?', args: [r.id] });
    return r;
  }
  app.get('/api/portal/:token', wrap(async (req, res) => {
    const p = await portalIdentity(req.params.token);
    if (!p) return res.status(404).json({ error: 'Portal link not found or expired.' });
    const settings = await getCompanySettings(p.company_id);
    const [invoices, quotes, bookings, tickets] = await Promise.all([
      db.execute({ sql: `SELECT i.id,i.number,i.status,i.currency,i.subtotal,i.discount,i.tax,i.tax_rate_bps,i.total,
          ${paidDerivedSql('i')} AS paid, ${creditedDerivedSql('i')} AS credited,
          i.due_date,i.payment_deadline,i.created_at,i.seller_name,i.seller_vat_number,i.seller_cr_number,i.seller_address,i.seller_iban,i.delivery_charges,i.terms,i.buyer_vat_number,i.zatca_qr
        FROM invoices i WHERE i.company_id=? AND i.contact_id=? ORDER BY i.created_at DESC LIMIT 100`, args: [p.company_id, p.contact_id] }),
      db.execute({ sql: `SELECT id,number,status,currency,subtotal,discount,delivery_charges,terms,tax,total,valid_until,created_at,seller_name,seller_vat_number,seller_cr_number,seller_address,seller_iban FROM quotes
        WHERE company_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 100`, args: [p.company_id, p.contact_id] }),
      db.execute({ sql: `SELECT b.id,b.start_at,b.end_at,b.status,b.deposit_amount,b.total,r.name AS resource_name FROM bookings b
        JOIN rentable_resources r ON r.id=b.resource_id WHERE b.company_id=? AND b.contact_id=? ORDER BY b.start_at DESC LIMIT 50`, args: [p.company_id, p.contact_id] }),
      db.execute({ sql: `SELECT id,number,subject,priority,status,created_at FROM helpdesk_tickets
        WHERE company_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 50`, args: [p.company_id, p.contact_id] }),
    ]);
    const portalInvoices = [];
    for (const inv of invoices.rows)
      portalInvoices.push({ ...withPaymentSummary(inv), zatca_qr_image: inv.zatca_qr ? await zatcaQrDataUrl(inv.zatca_qr) : null });
    res.json({ portal: { companyName: settings.sellerLegalName || settings.displayName, logoDataUrl: settings.logoDataUrl, primaryColor: settings.primaryColor,
      accentColor: settings.accentColor, currencyCode: settings.currencyCode, customerName: p.contact_name,
      zatcaEnabled: settings.zatcaEnabled, vatNumber: settings.vatNumber },
      invoices: portalInvoices, quotes: quotes.rows, bookings: bookings.rows, tickets: tickets.rows,
      // Phase Q6: Pay now availability (clear setup state when no gateway).
      onlinePayments: await gatewayPublicState(p.company_id) });
  }));
  app.get('/api/portal/:token/invoices/:id/pdf', wrap(async (req, res) => {
    const p = await portalIdentity(req.params.token);
    if (!p) return res.status(404).json({ error: 'Portal link not found or expired.' });
    const doc = (await db.execute({ sql: `SELECT i.*, ${paidDerivedSql('i')} AS paid_derived, ${creditedDerivedSql('i')} AS credited_derived, c.name AS contact_name
      FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id
      WHERE i.id=? AND i.company_id=? AND i.contact_id=?`, args: [req.params.id, p.company_id, p.contact_id] })).rows[0];
    if (!doc) return res.status(404).json({ error: 'Invoice not found.' });
    const lines = await db.execute({ sql: 'SELECT description,quantity,unit_price,line_total,tax_rate_bps,tax_amount,discount FROM invoice_lines WHERE invoice_id=?', args: [doc.id] });
    const settings = await getCompanySettings(p.company_id);
    const pdf = await buildDocumentPdf({ settings, doc: { ...doc, kindLabel: 'Invoice' }, lines: lines.rows, contactName: doc.contact_name });
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${doc.number}.pdf"` }).send(pdf);
  }));
  app.post('/api/portal/:token/tickets', wrap(async (req, res) => {
    const d = parse(z.object({ subject: z.string().trim().min(3).max(200), description: z.string().trim().max(4000).optional(),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal') }), req.body, res);
    if (!d) return;
    const p = await portalIdentity(req.params.token);
    if (!p) return res.status(404).json({ error: 'Portal link not found or expired.' });
    if (!await moduleEnabled(p.company_id, 'helpdesk')) return res.status(403).json({ error: 'Support tickets are not enabled for this company.' });
    const slaHours = { urgent: 4, high: 8, normal: 24, low: 72 }[d.priority];
    const id = randomUUID(), number = await numberFor(p.company_id, 'helpdesk_tickets', 'TKT');
    await db.execute({ sql: `INSERT INTO helpdesk_tickets(id,company_id,contact_id,number,subject,description,priority,category,status,sla_due_at)
      VALUES(?,?,?,?,?,?,?,'portal','open',?)`,
      args: [id, p.company_id, p.contact_id, number, d.subject, d.description || '', d.priority,
        new Date(Date.now() + slaHours * 3600000).toISOString()] });
    await notifyRoles(p.company_id, ['owner', 'admin', 'manager'],
      { kind: 'helpdesk', title: `Portal ticket ${number}: ${d.subject}`, body: `From ${p.contact_name}`, linkView: 'Helpdesk', dedupeKey: `ticket:${id}` });
    res.status(201).json({ ticket: { id, number, status: 'open' } });
  }));

  // ================= Module 26: approval rules, inbox, permissions =================
  app.get('/api/approvals/rules', auth, guard('approvals'), perm('approvals', 'view'), wrap(async (req, res) => {
    const r = await db.execute({ sql: 'SELECT * FROM approval_rules WHERE company_id=? ORDER BY entity', args: [req.identity.companyId] });
    res.json({ rules: r.rows });
  }));
  app.put('/api/approvals/rules', auth, guard('approvals'), permit('owner', 'admin'), wrap(async (req, res) => {
    const d = parse(z.object({ rules: z.array(z.object({
      entity: z.enum(['quote_discount', 'purchase_order', 'expense', 'payroll']),
      threshold: z.number().min(0).max(1e12), approverRole: z.enum(['owner', 'admin', 'manager', 'accountant']).default('manager'),
      enabled: z.boolean().default(true) })).max(10) }), req.body, res);
    if (!d) return;
    const ops = d.rules.map(r => ({ sql: `INSERT INTO approval_rules(id,company_id,entity,threshold,approver_role,enabled) VALUES(?,?,?,?,?,?)
      ON CONFLICT(company_id,entity) DO UPDATE SET threshold=excluded.threshold,approver_role=excluded.approver_role,enabled=excluded.enabled`,
      args: [randomUUID(), req.identity.companyId, r.entity, r.threshold, r.approverRole, r.enabled ? 1 : 0] }));
    if (ops.length) await db.batch(ops, 'write');
    await audit(req.identity, 'approval_rules_updated', 'approval_rules', req.identity.companyId, d.rules.map(r => `${r.entity}>${r.threshold}`).join(' '));
    const r = await db.execute({ sql: 'SELECT * FROM approval_rules WHERE company_id=? ORDER BY entity', args: [req.identity.companyId] });
    res.json({ rules: r.rows });
  }));
  app.get('/api/approvals', auth, guard('approvals'), perm('approvals', 'view'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'a.');
    const r = await db.execute({ sql: `SELECT a.*,u.name AS requested_by_name FROM approval_requests a
      LEFT JOIN users u ON u.id=a.requested_by WHERE a.company_id=?${scope.sql} ORDER BY a.created_at DESC LIMIT 200`,
      args: [req.identity.companyId, ...scope.args] });
    res.json({ approvals: r.rows });
  }));
  app.post('/api/approvals/:id/decision', auth, guard('approvals'), wrap(async (req, res) => {
    const d = parse(z.object({ decision: z.enum(['approved', 'rejected']), note: z.string().trim().max(500).optional() }), req.body, res);
    if (!d) return;
    const scope = branchClause(req.identity);
    const reqRow = (await db.execute({ sql: `SELECT * FROM approval_requests WHERE id=? AND company_id=? AND status='pending'${scope.sql}`,
      args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!reqRow) return res.status(404).json({ error: 'Pending approval not found.' });
    const rule = reqRow.rule_id ? (await db.execute({ sql: 'SELECT approver_role FROM approval_rules WHERE id=?', args: [reqRow.rule_id] })).rows[0] : null;
    const allowed = ['owner', 'admin', rule?.approver_role].filter(Boolean);
    if (!allowed.includes(req.identity.role)) return res.status(403).json({ error: `Only ${allowed.join('/')} can decide this approval.` });
    if (reqRow.requested_by === req.identity.sub && req.identity.role !== 'owner')
      return res.status(403).json({ error: 'You cannot approve your own request. Another approver must decide.' });
    await db.execute({ sql: `UPDATE approval_requests SET status=?,decided_by=?,decision_note=?,decided_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='pending'`,
      args: [d.decision, req.identity.sub, d.note || '', reqRow.id, req.identity.companyId] });
    // Keep legacy PO approval flag in sync when the entity is a purchase order.
    // Phase 3: approving an expense request approves the expense itself
    // (status flip guarded on pending + one journal, never doubled).
    if (reqRow.kind === 'expense') {
      const exp = (await db.execute({ sql: 'SELECT amount,category,branch_id FROM expenses WHERE id=? AND company_id=? AND status=\'pending\'', args: [reqRow.reference_id, req.identity.companyId] })).rows[0];
      if (exp) {
        const upd = await db.execute({ sql: 'UPDATE expenses SET status=?,approved_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status=\'pending\'', args: [d.decision, req.identity.sub, reqRow.reference_id, req.identity.companyId] });
        if (d.decision === 'approved' && upd.rowsAffected) {
          await db.batch([['6000','Operating expenses','expense'],['2000','Accounts payable','liability']].map(([code,name,type]) =>
            ({ sql: 'INSERT OR IGNORE INTO accounts(id,company_id,code,name,type,is_system) VALUES(?,?,?,?,?,1)', args: [randomUUID(), req.identity.companyId, code, name, type] })), 'write');
          const acc = await db.execute({ sql: "SELECT id,code FROM accounts WHERE company_id=? AND code IN ('6000','2000')", args: [req.identity.companyId] });
          const byCode = Object.fromEntries(acc.rows.map(a => [a.code, a.id]));
          const jid = randomUUID();
          await db.batch([
            { sql: "INSERT INTO journal_entries(id,company_id,branch_id,entry_date,description,source_type,source_id,status,created_by,posted_at) VALUES(?,?,?,?,?,\'expense\',?,\'posted\',?,CURRENT_TIMESTAMP)", args: [jid, req.identity.companyId, exp.branch_id || null, new Date().toISOString().slice(0,10), `Expense: ${exp.category}`, reqRow.reference_id, req.identity.sub] },
            { sql: 'INSERT INTO journal_lines(id,journal_entry_id,account_id,debit,credit,memo) VALUES(?,?,?,?,0,\'\')', args: [randomUUID(), jid, byCode['6000'], Number(exp.amount)] },
            { sql: 'INSERT INTO journal_lines(id,journal_entry_id,account_id,debit,credit,memo) VALUES(?,?,?,0,?,\'\')', args: [randomUUID(), jid, byCode['2000'], Number(exp.amount)] },
          ], 'write');
        }
      }
    }
    if (reqRow.kind === 'purchase_order' && d.decision === 'approved')
      await db.execute({ sql: "UPDATE purchase_orders SET approval_status='approved',approved_by=?,approved_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?",
        args: [req.identity.sub, reqRow.reference_id, req.identity.companyId] });
    if (reqRow.requested_by) await notify(req.identity.companyId, [reqRow.requested_by],
      { kind: 'approval', title: `Approval ${d.decision}: ${String(reqRow.kind).replaceAll('_', ' ')}`, body: d.note || '', linkView: 'Approvals', dedupeKey: `approval-decision:${reqRow.id}` });
    await audit(req.identity, `approval_${d.decision}`, reqRow.kind, reqRow.reference_id, `request=${reqRow.id}`);
    res.json({ ok: true, status: d.decision });
  }));
  app.get('/api/permissions', auth, permit('owner', 'admin'), wrap(async (req, res) => {
    const roles = ['manager', 'hr', 'sales', 'cashier', 'accountant', 'viewer', 'member'];
    const saved = await db.execute({ sql: 'SELECT * FROM role_permissions WHERE company_id=?', args: [req.identity.companyId] });
    const savedMap = Object.fromEntries(saved.rows.map(r => [`${r.role}:${r.module_key}`, { view: Number(r.can_view) === 1, edit: Number(r.can_edit) === 1 }]));
    // Phase J: 7 parallel effective-module reads instead of 168 sequential
    // permissionFor queries. Matrix shows role permission (toggle-independent):
    // recompute view/edit from saved/default via effectiveModules with enabled
    // forced on is wrong, so derive from savedMap + defaults through
    // permissionFor only for unsaved entries in parallel batches.
    const matrix = [];
    await Promise.all(roles.map(async role => {
      const eff = await effectiveModules(req.identity.companyId, role);
      for (const m of eff) {
        const savedEntry = savedMap[`${role}:${m.key}`];
        matrix.push({ role, moduleKey: m.key,
          view: savedEntry ? savedEntry.view : (m.enabled ? m.view : await permissionFor(req.identity.companyId, role, m.key).then(p => p.view)),
          edit: savedEntry ? savedEntry.edit : (m.enabled ? m.edit : await permissionFor(req.identity.companyId, role, m.key).then(p => p.edit)),
          custom: !!savedEntry });
      }
    }));
    matrix.sort((a, b) => roles.indexOf(a.role) - roles.indexOf(b.role) || MODULE_KEYS.indexOf(a.moduleKey) - MODULE_KEYS.indexOf(b.moduleKey));
    res.json({ roles, modules: MODULE_KEYS, matrix });
  }));
  app.put('/api/permissions', auth, permit('owner', 'admin'), wrap(async (req, res) => {
    const d = parse(z.object({ matrix: z.array(z.object({
      role: z.enum(['manager', 'hr', 'sales', 'cashier', 'accountant', 'viewer', 'member']),
      moduleKey: z.enum(MODULE_KEYS), view: z.boolean(), edit: z.boolean() })).max(200) }), req.body, res);
    if (!d) return;
    const ops = d.matrix.filter(m => m.moduleKey !== 'integrations').map(m => ({ sql: `INSERT INTO role_permissions(company_id,role,module_key,can_view,can_edit,updated_at)
      VALUES(?,?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(company_id,role,module_key) DO UPDATE SET
      can_view=excluded.can_view,can_edit=excluded.can_edit,updated_at=CURRENT_TIMESTAMP`,
      args: [req.identity.companyId, m.role, m.moduleKey, m.view ? 1 : 0, m.edit && m.view ? 1 : 0] }));
    if (ops.length) await db.batch(ops, 'write');
    invalidatePermissions(req.identity.companyId);
    await audit(req.identity, 'permissions_updated', 'role_permissions', req.identity.companyId, `${ops.length} entries`);
    res.json({ ok: true, updated: ops.length });
  }));

  // ================= Provider integrations (WhatsApp / email / SMS) =================
  // Phase D: every company configures its OWN sending identity + credentials
  // in Settings → Integrations (owner/admin only). Secrets are encrypted at
  // rest (AES-256-GCM, server/integration-crypto.js) and never returned by
  // the API — only masked hints. The delivery worker uses the sending
  // company's credentials first and falls back to the global Vercel env
  // credentials (WHATSAPP_ACCESS_TOKEN / EMAIL_API_KEY+EMAIL_API_URL /
  // SMS_API_KEY+SMS_API_URL) only when the company has saved none for that
  // channel. A partially-configured company channel does NOT silently mix
  // with env values; it reports what is missing.
  const envStatus = () => ({
    whatsapp: { connected: !!process.env.WHATSAPP_ACCESS_TOKEN, verifyTokenSet: !!process.env.WHATSAPP_VERIFY_TOKEN, appSecretSet: !!process.env.WHATSAPP_APP_SECRET, phoneNumberIdSet: !!process.env.WHATSAPP_PHONE_NUMBER_ID },
    email: { connected: !!(process.env.EMAIL_API_KEY && process.env.EMAIL_API_URL), apiKeySet: !!process.env.EMAIL_API_KEY, apiUrlSet: !!process.env.EMAIL_API_URL, fromSet: !!process.env.EMAIL_FROM },
    sms: { connected: !!(process.env.SMS_API_KEY && process.env.SMS_API_URL), apiKeySet: !!process.env.SMS_API_KEY, apiUrlSet: !!process.env.SMS_API_URL, senderSet: !!process.env.SMS_SENDER },
    cron: { configured: !!process.env.CRON_SECRET },
    encryptionKeySource: encryptionKeySource(),
  });
  // Phase 4: bounded provider calls. A hung provider must never hang the
  // queue worker / cron past the function budget: every provider fetch
  // times out (PROVIDER_TIMEOUT_MS, default 10s) and one processQueue run
  // stops claiming new rows after DELIVERY_PROCESS_BUDGET_MS (default
  // 45s), reporting budgetExhausted instead of silently overrunning.
  const clampMs = (v, dflt, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt; };
  const providerTimeoutMs = () => clampMs(process.env.PROVIDER_TIMEOUT_MS, 10000, 100, 30000);
  const deliveryBudgetMs = () => clampMs(process.env.DELIVERY_PROCESS_BUDGET_MS, 45000, 100, 240000);
  const deliveryMaxAttempts = () => clampMs(process.env.DELIVERY_MAX_ATTEMPTS, 5, 1, 10);
  const deliveryRetryBaseMs = () => clampMs(process.env.DELIVERY_RETRY_BASE_MS, 60000, 10, 3600000);
  const deliveryLeaseMs = () => clampMs(process.env.DELIVERY_LEASE_MS, 120000, 1000, 900000);
  async function fetchWithTimeout(url, options = {}, timeoutMs = providerTimeoutMs()) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try { return await fetch(url, { ...options, signal: ctl.signal }); }
    catch (e) {
      if (e?.name === 'AbortError') throw Object.assign(new Error(`Provider timed out after ${timeoutMs}ms`), { code: 'PROVIDER_TIMEOUT', retryable: true });
      throw Object.assign(e, { retryable: true });
    } finally { clearTimeout(timer); }
  }
  // Retryable = timeout/network/429/5xx (try again with backoff).
  // Permanent = other 4xx (bad recipient, rejected template, auth) —
  // retrying cannot fix it, so it dead-letters immediately for a human.
  const isRetryableStatus = status => status === 429 || status >= 500;
  const SECRET_FIELDS = {
    whatsappAccessToken: 'whatsapp_access_token', whatsappVerifyToken: 'whatsapp_verify_token',
    whatsappAppSecret: 'whatsapp_app_secret', emailApiKey: 'email_api_key', smsApiKey: 'sms_api_key',
  };
  const CHANNEL_SECRETS = {
    whatsapp: ['whatsapp_access_token', 'whatsapp_verify_token', 'whatsapp_app_secret'],
    email: ['email_api_key'], sms: ['sms_api_key'],
  };
  // Small in-memory limiter for credential saves / test sends (per company+user).
  const credHits = new Map();
  const credRateLimit = max => (req, res, next) => {
    const k = `${req.identity.companyId}:${req.identity.sub}:${req.path}`;
    const now = Date.now();
    if (credHits.size > 5000) for (const [key, v] of credHits) {
      const live = v.filter(t => now - t < 60000);
      if (live.length) credHits.set(key, live); else credHits.delete(key);
    }
    const arr = (credHits.get(k) || []).filter(t => now - t < 60000);
    arr.push(now); credHits.set(k, arr);
    if (arr.length > max) return res.status(429).json({ error: 'Too many credential changes. Please wait a minute and try again.' });
    next();
  };
  const integrationRow = async companyId =>
    (await db.execute({ sql: 'SELECT * FROM integration_settings WHERE company_id=?', args: [companyId] })).rows[0] || {};
  // Public view: config + masked credential status. Never secret values.
  function publicIntegrations(row, { includeCredentials }) {
    const secretStatus = col => {
      const set = !!row[`${col}_enc`];
      return { set, hint: set ? (row[`${col}_hint`] || '••••') : null,
        needsReentry: set && decryptSecret(row.company_id, col, row[`${col}_enc`]) === null };
    };
    const out = {
      config: { whatsappNumber: row.whatsapp_number || '', whatsappPhoneNumberId: row.whatsapp_phone_number_id || '',
        whatsappTemplateName: row.whatsapp_template_name || '', whatsappTemplateLanguage: row.whatsapp_template_language || '',
        emailFrom: row.email_from || '', emailFromName: row.email_from_name || '', emailApiUrl: row.email_api_url || '',
        smsSender: row.sms_sender || '', smsApiUrl: row.sms_api_url || '' },
      providers: envStatus(),
      updatedAt: row.updated_at || null,
    };
    if (includeCredentials) out.credentials = {
      whatsapp: { accessToken: secretStatus('whatsapp_access_token'), verifyToken: secretStatus('whatsapp_verify_token'),
        appSecret: secretStatus('whatsapp_app_secret'),
        source: row.whatsapp_access_token_enc ? 'company' : (process.env.WHATSAPP_ACCESS_TOKEN ? 'env' : 'none') },
      email: { apiKey: secretStatus('email_api_key'),
        source: row.email_api_key_enc ? 'company' : (process.env.EMAIL_API_KEY && process.env.EMAIL_API_URL ? 'env' : 'none') },
      sms: { apiKey: secretStatus('sms_api_key'),
        source: row.sms_api_key_enc ? 'company' : (process.env.SMS_API_KEY && process.env.SMS_API_URL ? 'env' : 'none') },
      credentialsUpdatedAt: row.credentials_updated_at || null,
    };
    return out;
  }
  // Phase 4: ONE source of truth for "can this channel send, and if not
  // exactly what is missing". channelGaps() is used by BOTH the readiness
  // UI and resolveChannel() (the actual send path), so the two can never
  // disagree again. blockers = the send path will refuse/pend;
  // warnings = it can send, but something the company should fix
  // (identity fields, no approved WhatsApp template, webhook gaps).
  // missing = blockers + warnings (back-compatible field for the UI).
  function providerContract(channel, apiUrl) {
    let host = '';
    try { host = new URL(apiUrl || '').hostname.toLowerCase(); } catch { /* generic */ }
    if (channel === 'email') {
      if (host === 'api.resend.com') return { name: 'Resend', detail: 'Resend adapter: POST {from, to[], subject, text}, Bearer API key.' };
      if (host === 'api.sendgrid.com') return { name: 'SendGrid', detail: 'SendGrid adapter: POST /v3/mail/send personalizations/from/content, Bearer API key.' };
      if (host.endsWith('api.mailgun.net')) return { name: 'Mailgun', detail: 'Mailgun adapter: form-encoded from/to/subject/text, Basic api:<key>.' };
      return { name: 'generic', detail: 'Generic email contract: POST JSON {from, fromName, to, subject, text} with Authorization: Bearer <API key>; reply 2xx JSON {id} (or {messageId}). Other providers (e.g. a raw Resend/SendGrid/Mailgun URL) are auto-detected by host; anything else must implement this contract or sit behind a small relay that does.' };
    }
    if (channel === 'sms') {
      if (host === 'api.twilio.com') return { name: 'Twilio', detail: 'Twilio adapter: form-encoded From/To/Body; save the API key as <AccountSID>:<AuthToken>.' };
      return { name: 'generic', detail: 'Generic SMS contract: POST JSON {from, to, text} with Authorization: Bearer <API key>; reply 2xx JSON {id} (or {messageId}). A Twilio Messages URL is auto-detected; anything else must implement this contract or sit behind a small relay that does.' };
    }
    return { name: 'Meta WhatsApp Cloud API', detail: 'Meta Graph API text message, or the approved template below when one is configured.' };
  }
  function channelGaps(row, channel) {
    const blockers = [], warnings = [];
    const decryptOr = col => decryptSecret(row.company_id, col, row[`${col}_enc`]);
    if (channel === 'whatsapp') {
      if (!row.whatsapp_number) warnings.push('your WhatsApp business number (+966…) — customers see it and replies route by phone number ID');
      if (!row.whatsapp_template_name)
        warnings.push('no approved WhatsApp template configured — free-form text only delivers inside Meta\'s 24-hour customer-service window; outside it Meta may reject the message. Add an approved template name below to send template messages instead');
      else if (!row.whatsapp_template_language)
        warnings.push('WhatsApp template language not set — defaulting to en_US; set it to the template\'s approved language code');
      const phoneNumberId = row.whatsapp_phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID || '';
      if (row.whatsapp_access_token_enc) {
        const token = decryptOr('whatsapp_access_token');
        if (!token) blockers.push('saved WhatsApp access token could not be decrypted (encryption key changed?) — re-enter it in Settings → Integrations');
        if (!phoneNumberId) blockers.push('WhatsApp phone number ID (Meta)');
        if (!blockers.length) return { blockers, warnings, cred: { source: 'company', token, phoneNumberId } };
      } else if (process.env.WHATSAPP_ACCESS_TOKEN) {
        if (!phoneNumberId) blockers.push('WhatsApp phone number ID (Meta, or WHATSAPP_PHONE_NUMBER_ID env) — the shared WHATSAPP_ACCESS_TOKEN alone cannot send');
        if (!blockers.length) return { blockers, warnings, cred: { source: 'env', token: process.env.WHATSAPP_ACCESS_TOKEN, phoneNumberId } };
      } else {
        blockers.push('WhatsApp access token (company key below, or WHATSAPP_ACCESS_TOKEN env)');
        if (!phoneNumberId) blockers.push('WhatsApp phone number ID (Meta)');
      }
      return { blockers, warnings, cred: null };
    }
    const isEmail = channel === 'email';
    const keyCol = isEmail ? 'email_api_key' : 'sms_api_key';
    const url = (isEmail ? row.email_api_url : row.sms_api_url) || '';
    const label = isEmail ? 'Email' : 'SMS';
    const envKey = isEmail ? process.env.EMAIL_API_KEY : process.env.SMS_API_KEY;
    const envUrl = isEmail ? process.env.EMAIL_API_URL : process.env.SMS_API_URL;
    const envKeyName = isEmail ? 'EMAIL_API_KEY' : 'SMS_API_KEY';
    const envUrlName = isEmail ? 'EMAIL_API_URL' : 'SMS_API_URL';
    if (isEmail && !row.email_from && !process.env.EMAIL_FROM)
      warnings.push('email from address (verified domain, or EMAIL_FROM env) — many providers reject or spam-folder mail without it');
    if (!isEmail && !row.sms_sender && !process.env.SMS_SENDER)
      warnings.push('approved SMS sender ID / number (or SMS_SENDER env) — many providers reject messages without it');
    if (row[`${keyCol}_enc`]) {
      const apiKey = decryptOr(keyCol);
      if (!apiKey) blockers.push(`saved ${label} API key could not be decrypted (encryption key changed?) — re-enter it in Settings → Integrations`);
      if (!url) blockers.push(`${label.toLowerCase()} provider API URL`);
      if (!blockers.length) return { blockers, warnings, cred: { source: 'company', apiKey, apiUrl: url } };
    } else if (envKey && envUrl) {
      return { blockers, warnings, cred: { source: 'env', apiKey: envKey, apiUrl: envUrl } };
    } else if (envKey || envUrl) {
      // Partial env fallback: name the exact missing variable.
      if (!envKey) blockers.push(`${envKeyName} env (the shared ${label} fallback has ${envUrlName} set but no key) — or save a company ${label} API key + URL below`);
      if (!envUrl) blockers.push(`${envUrlName} env (the shared ${label} fallback has ${envKeyName} set but no URL) — or save a company ${label} API key + URL below`);
    } else {
      blockers.push(`${label.toLowerCase()} provider API key (company key below, or ${envKeyName} + ${envUrlName} env)`);
      if (!url) blockers.push(`${label.toLowerCase()} provider API URL`);
    }
    return { blockers, warnings, cred: null };
  }
  // Inbound WhatsApp webhook readiness (separate from outbound sending):
  // verification needs a verify token, signature checks need the app
  // secret; decrypt failures are named, never silently treated as unset.
  function webhookGaps(row) {
    const blockers = [], warnings = [];
    if (row.whatsapp_verify_token_enc) {
      if (!decryptSecret(row.company_id, 'whatsapp_verify_token', row.whatsapp_verify_token_enc))
        blockers.push('saved WhatsApp webhook verify token could not be decrypted (encryption key changed?) — re-enter it');
    } else if (!process.env.WHATSAPP_VERIFY_TOKEN)
      blockers.push('WhatsApp webhook verify token (choose one below and enter the same in Meta, or WHATSAPP_VERIFY_TOKEN env) — Meta cannot verify the webhook without it');
    if (row.whatsapp_app_secret_enc) {
      if (!decryptSecret(row.company_id, 'whatsapp_app_secret', row.whatsapp_app_secret_enc))
        blockers.push('saved WhatsApp app secret could not be decrypted (encryption key changed?) — re-enter it; incoming messages are rejected until then');
    } else if (!process.env.WHATSAPP_APP_SECRET)
      warnings.push('WhatsApp app secret (Meta app settings, or WHATSAPP_APP_SECRET env) — without it incoming messages for your number are rejected (fail-closed), so replies will not reach the Inbox');
    return { ready: blockers.length === 0 && warnings.length === 0, blockers, warnings, missing: [...blockers, ...warnings] };
  }
  async function lastCronRun() {
    try {
      const r = await db.execute({ sql: 'SELECT id,status,started_at,finished_at,error FROM cron_runs ORDER BY started_at DESC LIMIT 1' });
      return r.rows[0] || null;
    } catch { return null; } // pre-migration DB: treat as never run
  }
  function cronReadiness(last) {
    const configured = !!process.env.CRON_SECRET;
    if (!configured) return { ready: false, configured, stale: false, lastRun: last,
      blockers: ['CRON_SECRET env on the server (Vercel project settings) — daily billing, reminders, renewals and queue delivery stay manual until set'],
      warnings: [], missing: ['CRON_SECRET env on the server (Vercel project settings) — daily billing, reminders, renewals and queue delivery stay manual until set'] };
    const warnings = [], blockers = [];
    let stale = false;
    if (!last) {
      stale = true;
      blockers.push('no automatic daily-task (cron) run has been recorded yet — CRON_SECRET is set, but the scheduler (Vercel Cron / external cron calling POST /api/jobs/run) has not called in, or has not succeeded');
    } else {
      const startedMs = Date.parse(String(last.started_at).replace(' ', 'T') + (String(last.started_at).endsWith('Z') ? '' : 'Z'));
      const ageMs = Date.now() - startedMs;
      if (last.status === 'running' && ageMs > 15 * 60000) { stale = true; blockers.push(`last cron run started ${last.started_at} and never finished (stuck/killed) — check the scheduler and server logs`); }
      else if (ageMs > 36 * 3600000) { stale = true; blockers.push(`last cron run was ${last.started_at} (over 36 hours ago; it should run daily) — the scheduler may be stopped or failing`); }
      if (last.status === 'failed') blockers.push(`last cron run failed${last.error ? `: ${String(last.error).slice(0, 200)}` : ''}`);
      else if (last.status === 'partial') warnings.push('last cron run finished with some jobs failing or messages still pending — see its recorded outcome; manual Process delivery queue / run-billing can catch up');
    }
    return { ready: blockers.length === 0, configured, stale, lastRun: last, blockers, warnings, missing: [...blockers, ...warnings] };
  }
  // Phase 8 readiness, now mirroring resolveChannel exactly (Phase 4).
  function channelReadiness(row, cronLast = null) {
    const out = {};
    for (const channel of ['whatsapp', 'email', 'sms']) {
      const g = channelGaps(row, channel);
      const apiUrl = g.cred?.apiUrl || (channel === 'email' ? row.email_api_url : channel === 'sms' ? row.sms_api_url : '');
      out[channel] = { ready: g.blockers.length === 0, blockers: g.blockers, warnings: g.warnings,
        missing: [...g.blockers, ...g.warnings], source: g.cred?.source || 'none',
        providerContract: providerContract(channel, apiUrl) };
    }
    out.whatsappWebhook = webhookGaps(row);
    out.cron = cronReadiness(cronLast);
    out.encryption = { ready: encryptionKeySource() === 'INTEGRATION_ENCRYPTION_KEY',
      blockers: [], warnings: encryptionKeySource() === 'INTEGRATION_ENCRYPTION_KEY' ? []
        : ['INTEGRATION_ENCRYPTION_KEY env (16+ chars) — saved keys currently encrypt with the JWT_SECRET fallback; set it before rotating JWT_SECRET or saved keys become unreadable'],
      missing: encryptionKeySource() === 'INTEGRATION_ENCRYPTION_KEY' ? []
        : ['INTEGRATION_ENCRYPTION_KEY env (16+ chars) — saved keys currently encrypt with the JWT_SECRET fallback; set it before rotating JWT_SECRET or saved keys become unreadable'] };
    return out;
  }
  app.get('/api/integrations', auth, guard('integrations'), perm('integrations', 'view'), wrap(async (req, res) => {
    const row = await integrationRow(req.identity.companyId);
    const counts = await db.execute({ sql: `SELECT channel,status,COUNT(*) AS n FROM delivery_queue WHERE company_id=? GROUP BY channel,status`, args: [req.identity.companyId] });
    // Masked credential status is owner/admin only; other roles that may view
    // the module see config + provider connection state, never hints.
    res.json({ ...publicIntegrations({ company_id: req.identity.companyId, ...row },
      { includeCredentials: ['owner', 'admin'].includes(req.identity.role) }),
      queue: counts.rows, readiness: channelReadiness({ company_id: req.identity.companyId, ...row }, await lastCronRun()) });
  }));
  const providerUrl = z.string().trim().max(500).refine(v => {
    if (!v) return true;
    try { const u = new URL(v); return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname)); }
    catch { return false; }
  }, 'Provider API URL must be an https:// URL.');
  app.put('/api/integrations', auth, guard('integrations'), permit('owner', 'admin'), credRateLimit(30), wrap(async (req, res) => {
    const d = parse(z.object({ whatsappNumber: z.string().trim().max(40).optional(),
      whatsappPhoneNumberId: z.string().trim().max(80).optional(),
      whatsappTemplateName: z.string().trim().max(120).regex(/^[a-z0-9_]*$/, 'Template name is the Meta-approved name: lowercase letters, numbers and underscores.').optional(),
      whatsappTemplateLanguage: z.string().trim().max(20).optional(),
      emailFrom: z.union([z.string().trim().email().max(254), z.literal('')]).optional(),
      emailFromName: z.string().trim().max(120).optional(), emailApiUrl: providerUrl.optional(),
      smsSender: z.string().trim().max(40).optional(), smsApiUrl: providerUrl.optional(),
      whatsappAccessToken: z.string().trim().max(2000).optional(),
      whatsappVerifyToken: z.string().trim().max(500).optional(),
      whatsappAppSecret: z.string().trim().max(500).optional(),
      emailApiKey: z.string().trim().max(2000).optional(),
      smsApiKey: z.string().trim().max(2000).optional() }), req.body, res);
    if (!d) return;
    const companyId = req.identity.companyId;
    const cur = await integrationRow(companyId);
    const nextPhoneId = d.whatsappPhoneNumberId ?? cur.whatsapp_phone_number_id ?? '';
    if (nextPhoneId) {
      const clash = await db.execute({ sql: 'SELECT company_id FROM integration_settings WHERE whatsapp_phone_number_id=? AND company_id!=? LIMIT 1',
        args: [nextPhoneId, companyId] });
      if (clash.rows.length) return res.status(409).json({ error: 'That WhatsApp phone number ID is already connected to another company.' });
    }
    const values = {
      whatsapp_number: d.whatsappNumber ?? cur.whatsapp_number ?? '',
      whatsapp_phone_number_id: nextPhoneId,
      whatsapp_template_name: d.whatsappTemplateName ?? cur.whatsapp_template_name ?? '',
      whatsapp_template_language: d.whatsappTemplateLanguage ?? cur.whatsapp_template_language ?? '',
      email_from: d.emailFrom ?? cur.email_from ?? '',
      email_from_name: d.emailFromName ?? cur.email_from_name ?? '',
      email_api_url: d.emailApiUrl ?? cur.email_api_url ?? '',
      sms_sender: d.smsSender ?? cur.sms_sender ?? '',
      sms_api_url: d.smsApiUrl ?? cur.sms_api_url ?? '',
    };
    const changedSecrets = [];
    for (const [field, col] of Object.entries(SECRET_FIELDS)) {
      // Blank/omitted secret field = keep the existing saved value.
      if (d[field]) {
        values[`${col}_enc`] = encryptSecret(companyId, col, d[field]);
        values[`${col}_hint`] = secretHint(d[field]);
        changedSecrets.push(col);
      } else {
        values[`${col}_enc`] = cur[`${col}_enc`] || '';
        values[`${col}_hint`] = cur[`${col}_hint`] || '';
      }
    }
    const cols = Object.keys(values);
    await db.execute({ sql: `INSERT INTO integration_settings(company_id,${cols.join(',')},credentials_updated_at,updated_by,updated_at)
      VALUES(${['?', ...cols.map(() => '?')].join(',')},${changedSecrets.length ? 'CURRENT_TIMESTAMP' : '?'},?,CURRENT_TIMESTAMP)
      ON CONFLICT(company_id) DO UPDATE SET ${cols.map(c => `${c}=excluded.${c}`).join(',')},
      credentials_updated_at=${changedSecrets.length ? 'CURRENT_TIMESTAMP' : 'integration_settings.credentials_updated_at'},
      updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`,
      args: [companyId, ...cols.map(c => values[c]),
        ...(changedSecrets.length ? [] : [cur.credentials_updated_at || null]), req.identity.sub] });
    // Audit names the fields changed, never their values.
    await audit(req.identity, changedSecrets.length ? 'integrations_credentials_updated' : 'integrations_updated',
      'integration_settings', companyId, changedSecrets.length ? `fields=${changedSecrets.join(',')}` : '');
    const row = await integrationRow(companyId);
    res.json({ ok: true, ...publicIntegrations(row, { includeCredentials: true }) });
  }));
  app.delete('/api/integrations/:channel/credentials', auth, guard('integrations'), permit('owner', 'admin'), credRateLimit(30), wrap(async (req, res) => {
    const channel = req.params.channel;
    if (!CHANNEL_SECRETS[channel]) return res.status(404).json({ error: 'Unknown channel.' });
    const companyId = req.identity.companyId;
    const sets = CHANNEL_SECRETS[channel].flatMap(col => [`${col}_enc=''`, `${col}_hint=''`]);
    if (channel === 'email') sets.push("email_api_url=''");
    if (channel === 'sms') sets.push("sms_api_url=''");
    await db.execute({ sql: `INSERT INTO integration_settings(company_id) VALUES(?) ON CONFLICT(company_id) DO NOTHING`, args: [companyId] });
    await db.execute({ sql: `UPDATE integration_settings SET ${sets.join(',')},credentials_updated_at=CURRENT_TIMESTAMP,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE company_id=?`,
      args: [req.identity.sub, companyId] });
    await audit(req.identity, 'integrations_credentials_cleared', 'integration_settings', companyId, `channel=${channel}`);
    const row = await integrationRow(companyId);
    res.json({ ok: true, ...publicIntegrations(row, { includeCredentials: true }) });
  }));
  // Resolve the credentials a send for this company+channel should use.
  // Company credentials first; env only when the company saved none.
  // Phase 4: this is channelGaps() verbatim — readiness and sending share
  // the exact same missing-input list, including decrypt failures.
  function resolveChannel(row, channel) {
    const g = channelGaps(row, channel);
    if (g.cred) return g.cred;
    const label = channel === 'whatsapp' ? 'WhatsApp' : channel === 'email' ? 'Email' : 'SMS';
    return { pending: true, blockers: g.blockers, warnings: g.warnings,
      reason: `${label} not ready — still needed: ${g.blockers.join('; ')}. Add it in Settings → Integrations.` };
  }
  const scrub = (text, secret) => String(text || '').split(secret || '\0').join('[redacted]').slice(0, 500);
  async function providerJson(r) {
    const text = await r.text().catch(() => '');
    try { return JSON.parse(text); } catch { return text ? { message: text.slice(0, 300) } : {}; }
  }
  async function sendViaProvider(companyId, row) {
    // Auth tokens are sealed in the queue body (phase-a issueToken); decrypt
    // in memory only, for this send. A body that cannot be unsealed fails
    // closed instead of emailing ciphertext.
    if (typeof row.body === 'string' && row.body.includes('[[enc:')) {
      let unsealed = row.body, failed = false;
      unsealed = unsealed.replace(/\[\[enc:([^\]]+)\]\]/g, (_, sealed) => {
        const plain = decryptSecret('auth-delivery', row.kind, sealed);
        if (!plain) { failed = true; return ''; }
        return plain;
      });
      if (failed) return { failed: true, retryable: false, error: 'Sealed message could not be decrypted (encryption key changed?). Ask the user to request a new link.' };
      row = { ...row, body: unsealed };
    }
    const cfg = { company_id: companyId, ...(companyId ? await integrationRow(companyId) : {}) };
    const cred = resolveChannel(cfg, row.channel);
    if (cred.pending) return cred;
    const fail = (status, data, secret, label) => ({ failed: true, retryable: isRetryableStatus(status),
      error: scrub(data?.error?.message || data?.message || (typeof data?.error === 'string' ? data.error : '') || `${label} API ${status}`, secret) });
    if (row.channel === 'whatsapp') {
      const base = (process.env.WHATSAPP_GRAPH_BASE_URL || 'https://graph.facebook.com').replace(/\/$/, '');
      const to = String(row.recipient).replace(/[^0-9]/g, '');
      // Approved template when configured (delivers outside the 24-hour
      // window; the message text rides as the single body parameter —
      // the template must be approved with one {{1}} body variable).
      // Otherwise free-form text (24-hour window only; readiness warns).
      const payload = cfg.whatsapp_template_name
        ? { messaging_product: 'whatsapp', to, type: 'template',
            template: { name: cfg.whatsapp_template_name,
              language: { code: cfg.whatsapp_template_language || 'en_US' },
              components: [{ type: 'body', parameters: [{ type: 'text',
                text: String(row.body || row.subject || 'Notification').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').slice(0, 1024) }] }] } }
        : { messaging_product: 'whatsapp', to, type: 'text', text: { body: row.body } };
      const r = await fetchWithTimeout(`${base}/v21.0/${encodeURIComponent(cred.phoneNumberId)}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.token}` },
        body: JSON.stringify(payload) });
      const data = await providerJson(r);
      if (!r.ok) return fail(r.status, data, cred.token, 'WhatsApp');
      return { sent: true, providerMessageId: data?.messages?.[0]?.id || '' };
    }
    if (row.channel === 'email') {
      const from = cfg.email_from || process.env.EMAIL_FROM || undefined;
      const fromName = cfg.email_from_name || undefined;
      const contract = providerContract('email', cred.apiUrl).name;
      let req;
      if (contract === 'Resend') req = { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.apiKey}`, 'Idempotency-Key': row.id },
        body: JSON.stringify({ from: fromName && from ? `${fromName} <${from}>` : from, to: [row.recipient], subject: row.subject, text: row.body }) };
      else if (contract === 'SendGrid') req = { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.apiKey}` },
        body: JSON.stringify({ personalizations: [{ to: [{ email: row.recipient }] }], from: { email: from, name: fromName },
          subject: row.subject, content: [{ type: 'text/plain', value: row.body }] }) };
      else if (contract === 'Mailgun') req = { headers: { 'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(`api:${cred.apiKey}`).toString('base64')}` },
        body: new URLSearchParams({ from: fromName && from ? `${fromName} <${from}>` : (from || ''), to: row.recipient, subject: row.subject || '', text: row.body }).toString() };
      else req = { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.apiKey}`, 'X-Idempotency-Key': row.id },
        body: JSON.stringify({ from, fromName, to: row.recipient, subject: row.subject, text: row.body }) };
      const r = await fetchWithTimeout(cred.apiUrl, { method: 'POST', ...req });
      const data = await providerJson(r);
      if (!r.ok) return fail(r.status, data, cred.apiKey, 'Email');
      return { sent: true, providerMessageId: data?.id || data?.messageId || r.headers.get('x-message-id') || '' };
    }
    if (row.channel === 'sms') {
      const from = cfg.sms_sender || process.env.SMS_SENDER || undefined;
      const contract = providerContract('sms', cred.apiUrl).name;
      let req;
      if (contract === 'Twilio') {
        const sep = cred.apiKey.indexOf(':');
        const basic = sep > 0 ? cred.apiKey : `:${cred.apiKey}`;
        req = { headers: { 'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${Buffer.from(basic).toString('base64')}` },
          body: new URLSearchParams({ From: from || '', To: row.recipient, Body: row.body }).toString() };
      } else req = { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.apiKey}`, 'X-Idempotency-Key': row.id },
        body: JSON.stringify({ from, to: row.recipient, text: row.body }) };
      const r = await fetchWithTimeout(cred.apiUrl, { method: 'POST', ...req });
      const data = await providerJson(r);
      if (!r.ok) return fail(r.status, data, cred.apiKey, 'SMS');
      return { sent: true, providerMessageId: data?.id || data?.messageId || data?.sid || '' };
    }
    return { failed: true, retryable: false, error: `Unknown channel ${row.channel}` };
  }
  // Kinds that must still deliver to an opted-out contact: account-access
  // and explicitly requested links/test sends. Everything else (campaigns,
  // automation, contract invoices/renewals, helpdesk replies, reminders)
  // honours the contact's per-channel opt-out at SEND time too, so a
  // message queued before the opt-out still never goes out.
  const OPT_OUT_EXEMPT_KINDS = new Set(['password_reset', 'email_verify', 'integration_test', 'portal_link', 'signature_request']);
  async function processQueue(companyId = null, limit = 100, onlyId = null, { force = false } = {}) {
    const nowIso = new Date().toISOString();
    const dueClause = (force || onlyId) ? '' : ` AND (next_attempt_at IS NULL OR next_attempt_at<=?)`;
    const rows = await db.execute({ sql: `SELECT * FROM delivery_queue WHERE status='pending_provider'${companyId ? ' AND company_id=?' : ''}${onlyId ? ' AND id=?' : ''}${dueClause}
        AND (claim_token IS NULL OR claimed_at IS NULL OR claimed_at<=?) ORDER BY created_at LIMIT ?`,
      args: [...(companyId ? [companyId] : []), ...(onlyId ? [onlyId] : []),
        ...((force || onlyId) ? [] : [nowIso]),
        new Date(Date.now() - deliveryLeaseMs()).toISOString(), Math.max(1, Math.min(500, limit))] });
    const result = { examined: rows.rows.length, sent: 0, failed: 0, pending: 0, retried: 0,
      deadLetter: 0, optedOut: 0, skippedClaimed: 0, budgetExhausted: false, reasons: {}, outcomes: {} };
    const deadline = Date.now() + deliveryBudgetMs();
    const redactBody = `body=CASE WHEN kind IN ('password_reset','email_verify') THEN '[auth token delivery ended — body redacted]' ELSE body END`;
    for (const row of rows.rows) {
      if (Date.now() >= deadline) { result.budgetExhausted = true; break; }
      // Atomic claim/lease: exactly one worker wins this row, even when
      // cron + manual process + test-send race. Losers skip it — the
      // same message can never be sent twice by concurrent workers.
      const claimToken = randomUUID();
      const claim = await db.execute({ sql: `UPDATE delivery_queue SET claim_token=?,claimed_at=?
          WHERE id=? AND status='pending_provider'
            AND (claim_token IS NULL OR claimed_at IS NULL OR claimed_at<=?)`,
        args: [claimToken, new Date().toISOString(), row.id,
          new Date(Date.now() - deliveryLeaseMs()).toISOString()] });
      if (!claim.rowsAffected) { result.skippedClaimed++; result.outcomes[row.id] = { status: 'claimed_elsewhere' }; continue; }
      const finish = async (sql, args) => db.execute({ sql: `${sql} WHERE id=? AND claim_token=?`, args: [...args, row.id, claimToken] });
      if (!row.recipient) {
        await finish(`UPDATE delivery_queue SET status='failed',attempts=attempts+1,last_error='No recipient',dead_letter_at=CURRENT_TIMESTAMP,claim_token=NULL,claimed_at=NULL,next_attempt_at=NULL`, []);
        result.failed++; result.deadLetter++; result.outcomes[row.id] = { status: 'dead_letter', error: 'No recipient' }; continue;
      }
      if (row.contact_id && row.company_id && !OPT_OUT_EXEMPT_KINDS.has(row.kind)) {
        const optCol = { email: 'email_opt_out', sms: 'sms_opt_out', whatsapp: 'whatsapp_opt_out' }[row.channel];
        const contact = optCol ? (await db.execute({ sql: `SELECT ${optCol} AS opted FROM contacts WHERE id=? AND company_id=?`,
          args: [row.contact_id, row.company_id] })).rows[0] : null;
        if (contact && Number(contact.opted) === 1) {
          await finish(`UPDATE delivery_queue SET status='failed',last_error=?,claim_token=NULL,claimed_at=NULL,next_attempt_at=NULL`, [`Recipient has opted out of ${row.channel} messages — not sent.`]);
          result.optedOut++; result.outcomes[row.id] = { status: 'opted_out', error: `Recipient has opted out of ${row.channel} messages — not sent.` }; continue;
        }
      }
      let outcome;
      try { outcome = await sendViaProvider(row.company_id, row); }
      catch (e) { outcome = { failed: true, retryable: e.retryable !== false, error: String(e.message || e).slice(0, 300) }; }
      if (outcome.sent) {
        await finish(`UPDATE delivery_queue SET status='sent',attempts=attempts+1,sent_at=CURRENT_TIMESTAMP,provider_message_id=?,last_error='',claim_token=NULL,claimed_at=NULL,next_attempt_at=NULL,dead_letter_at=NULL,${redactBody}`,
          [outcome.providerMessageId || '']);
        result.sent++; result.outcomes[row.id] = { status: 'sent', providerMessageId: outcome.providerMessageId || '' };
      } else if (outcome.pending) {
        // Not configured yet: no attempt burned, brief backoff so cron
        // does not hammer; a manual Process (force) retries immediately
        // after the admin fixes the setup.
        const next = new Date(Date.now() + 5 * 60000).toISOString();
        await finish(`UPDATE delivery_queue SET last_error=?,claim_token=NULL,claimed_at=NULL,next_attempt_at=?`,
          [String(outcome.reason || '').slice(0, 500), next]);
        result.pending++; result.reasons[row.channel] = outcome.reason;
        result.outcomes[row.id] = { status: 'pending_provider', error: outcome.reason, nextAttemptAt: next };
      } else {
        const attempts = Number(row.attempts || 0) + 1;
        const error = String(outcome.error || 'Send failed').slice(0, 500);
        if (outcome.retryable && attempts < deliveryMaxAttempts()) {
          const backoff = Math.min(3600000, deliveryRetryBaseMs() * 2 ** (attempts - 1));
          const next = new Date(Date.now() + backoff + Math.floor(Math.random() * backoff * 0.1)).toISOString();
          await finish(`UPDATE delivery_queue SET attempts=?,last_error=?,claim_token=NULL,claimed_at=NULL,next_attempt_at=?`,
            [attempts, error, next]);
          result.retried++; result.pending++;
          result.outcomes[row.id] = { status: 'retry_scheduled', error, attempts, nextAttemptAt: next };
        } else {
          await finish(`UPDATE delivery_queue SET status='failed',attempts=?,last_error=?,dead_letter_at=CURRENT_TIMESTAMP,claim_token=NULL,claimed_at=NULL,next_attempt_at=NULL,${redactBody}`,
            [attempts, error]);
          result.failed++; result.deadLetter++;
          result.outcomes[row.id] = { status: 'dead_letter', error, attempts };
        }
      }
    }
    return result;
  }
  app.post('/api/integrations/process-queue', auth, guard('integrations'), permit('owner', 'admin', 'manager'), wrap(async (req, res) => {
    // Manual processing is an explicit admin action: it retries rows
    // that are waiting out a backoff/pending pause (force), unless the
    // caller opts out. Cron never forces — it respects next_attempt_at.
    const force = req.body?.force !== false;
    const { outcomes, ...result } = await processQueue(req.identity.companyId, 100, null, { force });
    await audit(req.identity, 'delivery_queue_processed', 'delivery_queue', req.identity.companyId, JSON.stringify(result));
    res.json({ ok: result.failed === 0, ...result, providers: envStatus() });
  }));
  // Dead-letter requeue: a failed row (retries exhausted / permanent
  // provider error / no recipient) goes back to pending with a fresh
  // attempt budget once a human has fixed the cause. Opted-out rows are
  // refused — requeueing must never override a contact's opt-out (the
  // send-time guard would block it again anyway).
  const requeueSql = `UPDATE delivery_queue SET status='pending_provider',attempts=0,last_error='',claim_token=NULL,claimed_at=NULL,next_attempt_at=NULL,dead_letter_at=NULL`;
  app.post('/api/integrations/queue/:id/requeue', auth, guard('integrations'), permit('owner', 'admin', 'manager'), wrap(async (req, res) => {
    const row = (await db.execute({ sql: 'SELECT id,status,last_error FROM delivery_queue WHERE id=? AND company_id=?',
      args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!row) return res.status(404).json({ error: 'Queued message not found.' });
    if (row.status !== 'failed') return res.status(409).json({ error: `Only a failed (dead-letter) message can be requeued; this one is ${row.status}.` });
    if (/opted out/i.test(row.last_error || '')) return res.status(409).json({ error: 'This recipient opted out — the message cannot be requeued unless they opt back in and a new message is created.' });
    const r = await db.execute({ sql: `${requeueSql} WHERE id=? AND company_id=? AND status='failed'`, args: [row.id, req.identity.companyId] });
    await audit(req.identity, 'delivery_requeued', 'delivery_queue', row.id, '');
    res.json({ ok: true, requeued: r.rowsAffected });
  }));
  app.post('/api/integrations/queue/requeue-failed', auth, guard('integrations'), permit('owner', 'admin', 'manager'), wrap(async (req, res) => {
    const r = await db.execute({ sql: `${requeueSql} WHERE company_id=? AND status='failed' AND last_error NOT LIKE '%opted out%'`,
      args: [req.identity.companyId] });
    await audit(req.identity, 'delivery_requeued', 'delivery_queue', req.identity.companyId, `bulk=${r.rowsAffected}`);
    res.json({ ok: true, requeued: r.rowsAffected });
  }));
  // Test connection per channel (owner/admin). WhatsApp does a read-only
  // phone-number lookup; email/SMS validate completeness. A test message is
  // sent only when the admin explicitly enters a recipient, queued through
  // the same delivery worker as real messages.
  app.post('/api/integrations/:channel/test', auth, guard('integrations'), permit('owner', 'admin'), credRateLimit(20), wrap(async (req, res) => {
    const channel = req.params.channel;
    if (!CHANNEL_SECRETS[channel]) return res.status(404).json({ error: 'Unknown channel.' });
    const d = parse(z.object({ recipient: z.string().trim().max(254).optional() }), req.body || {}, res);
    if (!d) return;
    const companyId = req.identity.companyId;
    const cfg = { company_id: companyId, ...(await integrationRow(companyId)) };
    const cred = resolveChannel(cfg, channel);
    const checks = [];
    if (channel === 'whatsapp') {
      checks.push({ name: 'WhatsApp number', ok: !!cfg.whatsapp_number, detail: cfg.whatsapp_number || 'not set' });
      checks.push({ name: 'Phone number ID', ok: !!(cfg.whatsapp_phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID), detail: cfg.whatsapp_phone_number_id || (process.env.WHATSAPP_PHONE_NUMBER_ID ? 'from server env' : 'not set') });
      checks.push({ name: 'Approved template (outside 24-hour window)', ok: !!cfg.whatsapp_template_name,
        detail: cfg.whatsapp_template_name ? `${cfg.whatsapp_template_name} (${cfg.whatsapp_template_language || 'en_US'})` : 'not set — free-form text only inside Meta 24-hour window' });
      const wh = webhookGaps(cfg);
      checks.push({ name: 'Webhook (incoming replies)', ok: wh.ready, detail: wh.ready ? 'verify token + app secret set' : wh.missing.join('; ') });
    } else if (channel === 'email') {
      checks.push({ name: 'From address', ok: !!(cfg.email_from || process.env.EMAIL_FROM), detail: cfg.email_from || (process.env.EMAIL_FROM ? 'from server env' : 'not set') });
      checks.push({ name: 'Provider API URL', ok: !!(cred.apiUrl || cfg.email_api_url), detail: cred.apiUrl || cfg.email_api_url || 'not set' });
    } else {
      checks.push({ name: 'SMS sender', ok: !!(cfg.sms_sender || process.env.SMS_SENDER), detail: cfg.sms_sender || (process.env.SMS_SENDER ? 'from server env' : 'not set') });
      checks.push({ name: 'Provider API URL', ok: !!(cred.apiUrl || cfg.sms_api_url), detail: cred.apiUrl || cfg.sms_api_url || 'not set' });
    }
    const contract = providerContract(channel, cred.apiUrl || cfg.email_api_url || cfg.sms_api_url || '');
    checks.push({ name: 'Provider contract', ok: true, detail: contract.detail });
    if (cred.pending) return res.json({ ok: false, channel, source: 'none', checks, message: cred.reason, blockers: cred.blockers, warnings: cred.warnings });
    checks.push({ name: 'Credentials', ok: true, detail: cred.source === 'company' ? 'your company credentials' : 'shared server (env) credentials' });
    let message = `${channel === 'whatsapp' ? 'WhatsApp' : channel === 'email' ? 'Email' : 'SMS'} configuration looks complete (${cred.source} credentials).`;
    if (channel === 'whatsapp' && !d.recipient) {
      try {
        const base = (process.env.WHATSAPP_GRAPH_BASE_URL || 'https://graph.facebook.com').replace(/\/$/, '');
        const r = await fetchWithTimeout(`${base}/v21.0/${encodeURIComponent(cred.phoneNumberId)}?fields=display_phone_number,verified_name`,
          { headers: { Authorization: `Bearer ${cred.token}` } });
        const data = await providerJson(r);
        if (r.ok) { checks.push({ name: 'Meta phone-number lookup', ok: true, detail: data.display_phone_number || data.verified_name || 'verified' });
          message = `WhatsApp connected: Meta verified ${data.display_phone_number || 'your number'}${data.verified_name ? ` (${data.verified_name})` : ''}.`; }
        else { checks.push({ name: 'Meta phone-number lookup', ok: false, detail: scrub(data?.error?.message || `WhatsApp API ${r.status}`, cred.token) });
          return res.json({ ok: false, channel, source: cred.source, checks, message: 'Meta rejected the saved WhatsApp token / phone number ID. Check both and try again.' }); }
      } catch (e) {
        checks.push({ name: 'Meta phone-number lookup', ok: false, detail: 'could not reach Meta' });
        return res.json({ ok: false, channel, source: cred.source, checks, message: 'Could not reach Meta to verify. Try again in a moment.' });
      }
    }
    let delivery = null;
    if (d.recipient) {
      const id = randomUUID();
      await db.execute({ sql: `INSERT INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,status,created_by)
        VALUES(?,?,?,?,?,?,?,'pending_provider',?)`,
        args: [id, companyId, channel, d.recipient, 'Fieldnote test message',
          'This is a test message from your Fieldnote workspace. Your sending setup works.', 'integration_test', req.identity.sub] });
      const result = await processQueue(companyId, 1, id);
      delivery = result.outcomes[id] || { status: 'pending_provider' };
      message = delivery.status === 'sent' ? `Test ${channel} message sent to ${d.recipient}.`
        : `Test message queued but not sent: ${delivery.error || delivery.status}`;
      await audit(req.identity, 'integrations_test_send', 'integration_settings', companyId, `channel=${channel} status=${delivery.status}`);
    }
    res.json({ ok: !delivery || delivery.status === 'sent', channel, source: cred.source, checks, message, delivery });
  }));
  // WhatsApp Cloud API webhook. One URL serves every company: incoming
  // messages route by metadata.phone_number_id to that company's inbox.
  // Unknown phone_number_id is ignored with 200 (no cross-tenant leak).
  app.get('/api/webhooks/whatsapp', wrap(async (req, res) => {
    const mode = req.query['hub.mode'], token = String(req.query['hub.verify_token'] || ''), challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token) {
      if (process.env.WHATSAPP_VERIFY_TOKEN && safeEqual(token, process.env.WHATSAPP_VERIFY_TOKEN))
        return res.status(200).send(String(challenge || ''));
      const rows = await db.execute({ sql: `SELECT company_id,whatsapp_verify_token_enc FROM integration_settings WHERE whatsapp_verify_token_enc!=''` });
      for (const row of rows.rows) {
        const companyToken = decryptSecret(row.company_id, 'whatsapp_verify_token', row.whatsapp_verify_token_enc);
        if (companyToken && safeEqual(token, companyToken)) return res.status(200).send(String(challenge || ''));
      }
    }
    return res.status(403).json({ error: 'Webhook verification failed.' });
  }));
  app.post('/api/webhooks/whatsapp', wrap(async (req, res) => {
    const changes = [];
    for (const entry of req.body?.entry || []) for (const change of entry.changes || [])
      changes.push(change.value || {});
    // Resolve owning companies first so HMAC can use that company's app
    // secret (falling back to the global env secret).
    const owners = new Map();
    for (const value of changes) {
      const phoneNumberId = value.metadata?.phone_number_id || '';
      if (!phoneNumberId || owners.has(phoneNumberId)) continue;
      const row = (await db.execute({ sql: `SELECT * FROM integration_settings WHERE whatsapp_phone_number_id=? LIMIT 1`,
        args: [phoneNumberId] })).rows[0];
      owners.set(phoneNumberId, row || null);
    }
    const secrets = [];
    for (const row of owners.values()) {
      if (row?.whatsapp_app_secret_enc) {
        const s = decryptSecret(row.company_id, 'whatsapp_app_secret', row.whatsapp_app_secret_enc);
        if (s) secrets.push(s);
      }
    }
    if (process.env.WHATSAPP_APP_SECRET) secrets.push(process.env.WHATSAPP_APP_SECRET);
    // Fail closed: a message for a KNOWN company number is only accepted
    // with a verifiable signature. No app secret configured (company or
    // env) means reject, never accept unsigned. Unknown numbers keep the
    // 200-ignore behaviour (nothing is stored, no tenant is guessed).
    const knownOwners = [...owners.values()].filter(Boolean);
    if (knownOwners.length && !secrets.length)
      return res.status(403).json({ error: 'WhatsApp webhook is not configured with an app secret for this company.' });
    if (secrets.length) {
      const sig = String(req.headers['x-hub-signature-256'] || '');
      const raw = req.rawBody?.length ? req.rawBody : Buffer.from(JSON.stringify(req.body || {}));
      const valid = secrets.some(secret =>
        safeEqual(sig, 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex')));
      if (!valid) return res.status(403).json({ error: 'Invalid webhook signature.' });
    }
    let received = 0;
    for (const value of changes) {
      const owner = owners.get(value.metadata?.phone_number_id || '');
      if (!owner) continue; // unknown number: ignore, never guess a tenant
      const companyId = owner.company_id;
      for (const msg of value.messages || []) {
        // Dedupe by WhatsApp message id: Meta retries deliveries, and a
        // replay must not duplicate the inbox message/contact/thread.
        if (msg.id) {
          const claim = await db.execute({ sql: 'INSERT OR IGNORE INTO whatsapp_message_dedupe(company_id,message_id) VALUES(?,?)',
            args: [companyId, String(msg.id)] });
          if (!claim.rowsAffected) continue;
        }
        const from = String(msg.from || '');
        const body = msg.text?.body || `[${msg.type || 'message'}]`;
        let contact = (await db.execute({ sql: `SELECT id FROM contacts WHERE company_id=? AND replace(replace(replace(phone,' ',''),'-',''),'+','') LIKE ? LIMIT 1`,
          args: [companyId, `%${from.slice(-10)}`] })).rows[0];
        if (!contact) {
          const cid = randomUUID();
          const profileName = value.contacts?.find(c => c.wa_id === from)?.profile?.name || `WhatsApp ${from}`;
          await db.execute({ sql: `INSERT INTO contacts(id,company_id,name,phone,stage,notes) VALUES(?,?,?,?, 'lead','Created from WhatsApp.')`,
            args: [cid, companyId, profileName, from] });
          contact = { id: cid };
        }
        let thread = (await db.execute({ sql: `SELECT id FROM inbox_threads WHERE company_id=? AND contact_id=? AND channel='whatsapp' AND status!='closed' ORDER BY updated_at DESC LIMIT 1`,
          args: [companyId, contact.id] })).rows[0];
        if (!thread) {
          const tid = randomUUID();
          await db.execute({ sql: `INSERT INTO inbox_threads(id,company_id,contact_id,channel,subject,status) VALUES(?,?,?,'whatsapp','WhatsApp conversation','open')`,
            args: [tid, companyId, contact.id] });
          thread = { id: tid };
        }
        await db.batch([
          { sql: `INSERT INTO inbox_messages(id,thread_id,sender_type,sender_id,body) VALUES(?,?,'customer',?,?)`, args: [randomUUID(), thread.id, from, body] },
          { sql: 'UPDATE inbox_threads SET updated_at=CURRENT_TIMESTAMP WHERE id=?', args: [thread.id] },
        ], 'write');
        await notifyRoles(companyId, ['owner', 'admin', 'manager', 'sales'],
          { kind: 'whatsapp', title: 'New WhatsApp message', body: body.slice(0, 140), linkView: 'Inbox', dedupeKey: `wa:${msg.id || randomUUID()}` });
        received++;
      }
    }
    res.json({ ok: true, received });
  }));

  // ================= Scheduled jobs (Vercel Cron / external cron) =================
  // POST /api/jobs/run with header x-cron-secret: $CRON_SECRET (Vercel Cron
  // sends Authorization: Bearer $CRON_SECRET automatically when configured).
  app.all('/api/jobs/run', wrap(async (req, res) => {
    if (!process.env.CRON_SECRET) return res.status(503).json({ error: 'Automatic daily tasks are not switched on yet.' });
    const provided = String(req.headers['x-cron-secret'] || req.headers.authorization?.replace(/^Bearer\s+/i, '') || '');
    const a = Buffer.from(provided), b = Buffer.from(process.env.CRON_SECRET);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return res.status(403).json({ error: 'Invalid cron secret.' });
    // Phase 4: every run is persisted (cron_runs) and overlapping runs
    // are refused — a second scheduler/manual trigger while one is
    // running gets an honest 409 instead of double-running jobs. A
    // 'running' row older than 15 minutes is treated as killed/stale
    // and no longer blocks (readiness flags it until the next run).
    const runId = randomUUID();
    const claimed = await db.execute({ sql: `INSERT INTO cron_runs(id,status,started_at)
        SELECT ?, 'running', CURRENT_TIMESTAMP
        WHERE NOT EXISTS (SELECT 1 FROM cron_runs WHERE status='running' AND started_at > datetime('now','-15 minutes'))`,
      args: [runId] }).catch(() => ({ rowsAffected: 1 })); // pre-migration DB: run unrecorded rather than not at all
    if (!claimed.rowsAffected)
      return res.status(409).json({ ok: false, status: 'already_running', error: 'A scheduled-jobs run is already in progress. Wait for it to finish instead of starting another.' });
    try {
    const origin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers.host}`;
    const companies = await db.execute({ sql: `SELECT c.id,m.user_id AS owner_id,u.token_version AS owner_token_version
        FROM companies c
        LEFT JOIN memberships m ON m.company_id=c.id AND m.role='owner' AND m.is_active=1
        LEFT JOIN users u ON u.id=m.user_id
        WHERE c.archived_at IS NULL` });
    const summary = { companies: 0, billing: [], automation: [], queue: null, slaNotified: 0, renewalsNotified: 0, paymentReminders: [], recurringInvoices: [], expiryAlerts: [], installmentReminders: [], hrExpiryAlerts: [], zatcaQueue: [] };
    for (const company of companies.rows) {
      if (!company.owner_id) continue;
      summary.companies++;
      // Carry the owner's current token_version: a cron token minted
      // with tv=0 401s for every owner who ever changed password, which
      // silently killed their billing/automation (masked by ok:true).
      const token = tokenFor(company.owner_id, company.id, 'owner', null, company.owner_token_version);
      for (const [path, key] of [['/api/contracts/run-billing', 'billing'], ['/api/automation/run', 'automation']]) {
        try {
          const r = await fetchWithTimeout(origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: '{}' },
            clampMs(process.env.CRON_SUBJOB_TIMEOUT_MS, 30000, 1000, 120000));
          summary[key].push({ companyId: company.id, status: r.status });
        } catch (e) { summary[key].push({ companyId: company.id, error: String(e.message || e).slice(0, 200) }); }
      }
      // Phase Q1: due recurring invoices generate before the reminder
      // sweep + queue processing, so auto-send entries can deliver in
      // this same cron run. Idempotent per schedule+period.
      try { summary.recurringInvoices.push({ companyId: company.id, ...(await sweepRecurringInvoices(company.id, { force: true })) }); }
      catch (e) { summary.recurringInvoices.push({ companyId: company.id, error: String(e.message || e).slice(0, 200) }); }
      try { summary.paymentReminders.push({ companyId: company.id, ...(await sweepInvoiceReminders(company.id, new Date(), { force: true })) }); }
      catch (e) { summary.paymentReminders.push({ companyId: company.id, error: String(e.message || e).slice(0, 200) }); }
      // Phase Q2: batch expiry alerts (30d / 7d / expired, deduped per batch).
      // Phase Q3: overdue installment (qist) reminders, deduped per qist.
      try { summary.installmentReminders.push({ companyId: company.id, ...(await sweepInstallmentReminders(company.id, { force: true })) }); }
      catch (e) { summary.installmentReminders.push({ companyId: company.id, error: String(e.message || e).slice(0, 200) }); }
      try { summary.expiryAlerts.push({ companyId: company.id, ...(await sweepExpiryAlerts(company.id, { force: true })) }); }
      catch (e) { summary.expiryAlerts.push({ companyId: company.id, error: String(e.message || e).slice(0, 200) }); }
      // Phase Q5: Iqama/passport/contract expiry bell alerts (90/30/7/expired, deduped).
      try { summary.hrExpiryAlerts.push({ companyId: company.id, ...(await sweepHrExpiryAlerts(company.id, { force: true })) }); }
      catch (e) { summary.hrExpiryAlerts.push({ companyId: company.id, error: String(e.message || e).slice(0, 200) }); }
      // Phase 5: ZATCA Phase 2 retry queue — due pending clearance/
      // reporting documents resubmit automatically (simplified invoices
      // have a 24-hour reporting window); rejected ones wait for a human.
      try { summary.zatcaQueue.push({ companyId: company.id, ...(await sweepZatcaQueue(company.id, company.owner_id)) }); }
      catch (e) { summary.zatcaQueue.push({ companyId: company.id, error: String(e.message || e).slice(0, 200) }); }
      const overdue = await db.execute({ sql: `SELECT id,number,subject FROM helpdesk_tickets
        WHERE company_id=? AND status IN ('open','in_progress','waiting') AND sla_due_at IS NOT NULL AND sla_due_at<CURRENT_TIMESTAMP`, args: [company.id] });
      for (const t of overdue.rows) {
        await notifyRoles(company.id, ['owner', 'admin', 'manager'],
          { kind: 'helpdesk_sla', title: `SLA overdue: ${t.number}`, body: t.subject, linkView: 'Helpdesk', dedupeKey: `sla:${t.id}:${today()}` });
        summary.slaNotified++;
      }
      const renewals = await db.execute({ sql: `SELECT id,number,title,renewal_date FROM contracts
        WHERE company_id=? AND status='active' AND renewal_date IS NOT NULL AND renewal_date<=date('now','+30 days')`, args: [company.id] });
      for (const c of renewals.rows) {
        await notifyRoles(company.id, ['owner', 'admin', 'manager'],
          { kind: 'renewal', title: `Renewal soon: ${c.title}`, body: `${c.number} renews ${c.renewal_date}`, linkView: 'Contracts', dedupeKey: `renewal:${c.id}:${today()}` });
        summary.renewalsNotified++;
      }
    }
    const queueResult = await processQueue(null);
    const { outcomes: _queueOutcomes, ...queueSummary } = queueResult;
    summary.queue = queueSummary;
    // Honest outcome: ok only when every sub-job succeeded and nothing
    // is left pending/failed. A billing/automation 4xx-5xx, a sweep
    // error, dead-lettered mail or a still-pending queue all make the
    // run 'partial' with the reasons named — never a blanket ok:true.
    const errors = [];
    for (const key of ['billing', 'automation'])
      for (const e of summary[key]) if (e.error || e.status >= 400) errors.push(`${key} company=${e.companyId} ${e.error || `HTTP ${e.status}`}`);
    for (const key of ['recurringInvoices', 'paymentReminders', 'installmentReminders', 'expiryAlerts', 'hrExpiryAlerts', 'zatcaQueue'])
      for (const e of summary[key]) if (e.error) errors.push(`${key} company=${e.companyId} ${e.error}`);
    for (const e of summary.zatcaQueue) {
      if (e.waitingPending > 0) errors.push(`zatca queue company=${e.companyId}: ${e.waitingPending} document(s) still pending ZATCA clearance/reporting`);
      if (e.waitingRejected > 0) errors.push(`zatca queue company=${e.companyId}: ${e.waitingRejected} document(s) rejected by ZATCA and waiting for correction`);
    }
    if (queueSummary.failed > 0) errors.push(`delivery queue: ${queueSummary.failed} message(s) dead-lettered`);
    if (queueSummary.pending > 0) errors.push(`delivery queue: ${queueSummary.pending} message(s) still pending (provider not ready or retry scheduled)`);
    if (queueSummary.budgetExhausted) errors.push('delivery queue: time budget exhausted, remaining messages wait for the next run');
    const status = errors.length ? 'partial' : 'ok';
    summary.errors = errors;
    await db.execute({ sql: `UPDATE cron_runs SET status=?,finished_at=CURRENT_TIMESTAMP,summary_json=?,error=? WHERE id=?`,
      args: [status, JSON.stringify(summary).slice(0, 20000), errors.join('; ').slice(0, 1000), runId] }).catch(() => {});
    res.json({ ok: status === 'ok', status, runId, ...summary });
    } catch (e) {
      await db.execute({ sql: `UPDATE cron_runs SET status='failed',finished_at=CURRENT_TIMESTAMP,error=? WHERE id=?`,
        args: [String(e.message || e).slice(0, 1000), runId] }).catch(() => {});
      console.error('cron run failed', e);
      res.status(500).json({ ok: false, status: 'failed', runId, error: 'Scheduled jobs failed. The failure was recorded; check Settings → Integrations readiness and server logs.' });
    }
  }));
}
