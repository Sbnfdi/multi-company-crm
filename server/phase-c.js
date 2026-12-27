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
import { moduleEnabled } from './phase-b.js';
import { encryptSecret, decryptSecret, secretHint, safeEqual, encryptionKeySource } from './integration-crypto.js';
import { zatcaQrDataUrl } from './zatca.js';

const cents = n => Math.round(Number(n) * 100);
const today = () => new Date().toISOString().slice(0, 10);
const sha256 = s => createHash('sha256').update(String(s)).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000) + 1;

// ---------- granular permissions (Module 26) ----------
export const PHASE_C_MODULES = ['hr', 'payroll', 'documents', 'storefront', 'approvals', 'integrations'];
const DEFAULT_PERMS = {
  owner: { view: true, edit: true }, admin: { view: true, edit: true },
  manager: { view: true, edit: true }, accountant: { view: true, edit: true },
  hr: { view: true, edit: false },
  sales: { view: true, edit: false }, cashier: { view: true, edit: false },
  member: { view: true, edit: false }, viewer: { view: true, edit: false },
};
const MODULE_DEFAULT_OVERRIDES = {
  // module -> role -> [view, edit] when it differs from DEFAULT_PERMS
  hr: { accountant: [true, false], hr: [true, true] },
  payroll: { sales: [false, false], cashier: [false, false], member: [false, false], viewer: [false, false], hr: [true, true] },
  documents: { hr: [true, true] },
  integrations: { manager: [true, false], accountant: [true, false], sales: [false, false], cashier: [false, false], member: [false, false], viewer: [false, false], hr: [false, false] },
  approvals: { sales: [true, false], cashier: [false, false], member: [false, false], hr: [true, false] },
};
export async function permissionFor(companyId, role, moduleKey) {
  if (role === 'owner' || role === 'admin') return { view: true, edit: true };
  const r = await db.execute({ sql: 'SELECT can_view,can_edit FROM role_permissions WHERE company_id=? AND role=? AND module_key=?', args: [companyId, role, moduleKey] });
  if (r.rows.length) return { view: Number(r.rows[0].can_view) === 1, edit: Number(r.rows[0].can_edit) === 1 };
  const o = MODULE_DEFAULT_OVERRIDES[moduleKey]?.[role];
  if (o) return { view: o[0], edit: o[1] };
  return DEFAULT_PERMS[role] || { view: false, edit: false };
}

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
    } catch { next(); }
  };
  const perm = (moduleKey, action) => async (req, res, next) => {
    try {
      const p = await permissionFor(req.identity.companyId, req.identity.role, moduleKey);
      if (p[action]) return next();
      return res.status(403).json({ error: `Your role does not have ${action} permission for this module.` });
    } catch { next(); }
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

  // ================= Module 22: employees, attendance, leave =================
  app.get('/api/hr/employees', auth, guard('hr'), perm('hr', 'view'), wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'e.');
    const r = await db.execute({ sql: `SELECT e.*,s.name AS shift_name,b.name AS branch_name,u.username AS login_username,m.is_active AS login_active FROM employees e
      LEFT JOIN shifts s ON s.id=e.shift_id LEFT JOIN branches b ON b.id=e.branch_id
      LEFT JOIN users u ON u.id=e.user_id LEFT JOIN memberships m ON m.company_id=e.company_id AND m.user_id=e.user_id
      WHERE e.company_id=?${scope.sql} ORDER BY e.name LIMIT 500`, args: [req.identity.companyId, ...scope.args] });
    res.json({ employees: r.rows.map(x => ({ ...x, documents: JSON.parse(x.documents_json || '[]'), loginUsername: x.login_username || '', loginStatus: !x.user_id ? 'none' : (Number(x.login_active) === 1 ? 'active' : 'deactivated') })) });
  }));
  app.post('/api/hr/employees', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ name: z.string().trim().min(2).max(140), email: z.string().trim().max(254).optional(),
      phone: z.string().trim().max(40).optional(), department: z.string().trim().max(100).optional(),
      designation: z.string().trim().max(100).optional(), userId: z.string().uuid().nullable().optional(),
      shiftId: z.string().uuid().nullable().optional(), monthlySalary: z.number().nonnegative().max(1e9).default(0),
      joinedOn: z.string().date().nullable().optional(),
      documents: z.array(z.object({ name: z.string().trim().min(1).max(160), url: z.string().trim().max(500).optional() })).max(30).optional() }), req.body, res);
    if (!d) return;
    if (!await memberOk(req.identity.companyId, d.userId)) return res.status(400).json({ error: 'Linked user is not a member of this workspace.' });
    if (d.shiftId) { const s = await db.execute({ sql: 'SELECT id FROM shifts WHERE id=? AND company_id=?', args: [d.shiftId, req.identity.companyId] }); if (!s.rows.length) return res.status(400).json({ error: 'Shift not found.' }); }
    const id = randomUUID();
    await db.execute({ sql: `INSERT INTO employees(id,company_id,branch_id,user_id,name,email,phone,department,designation,shift_id,monthly_salary,joined_on,documents_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [id, req.identity.companyId, req.identity.branchId || null, d.userId || null, d.name, d.email || '', d.phone || '',
        d.department || '', d.designation || '', d.shiftId || null, cents(d.monthlySalary), d.joinedOn || null, JSON.stringify(d.documents || [])] });
    await audit(req.identity, 'employee_created', 'employee', id, d.name);
    res.status(201).json({ employee: { id, name: d.name } });
  }));
  app.patch('/api/hr/employees/:id', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ department: z.string().trim().max(100).optional(), designation: z.string().trim().max(100).optional(),
      monthlySalary: z.number().nonnegative().max(1e9).optional(), status: z.enum(['active', 'on_leave', 'left']).optional(),
      shiftId: z.string().uuid().nullable().optional(), userId: z.string().uuid().nullable().optional() }), req.body, res);
    if (!d) return;
    const scope = branchClause(req.identity);
    const cur = (await db.execute({ sql: `SELECT * FROM employees WHERE id=? AND company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!cur) return res.status(404).json({ error: 'Employee not found.' });
    if (d.userId && !await memberOk(req.identity.companyId, d.userId)) return res.status(400).json({ error: 'Linked user is not a member of this workspace.' });
    await db.execute({ sql: `UPDATE employees SET department=?,designation=?,monthly_salary=?,status=?,shift_id=?,user_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`,
      args: [d.department ?? cur.department, d.designation ?? cur.designation,
        d.monthlySalary !== undefined ? cents(d.monthlySalary) : cur.monthly_salary, d.status ?? cur.status,
        d.shiftId !== undefined ? d.shiftId : cur.shift_id, d.userId !== undefined ? d.userId : cur.user_id, cur.id, req.identity.companyId] });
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
    res.json({ ok: true, loginDeactivated });
  }));
  app.get('/api/hr/shifts', auth, guard('hr'), perm('hr', 'view'), wrap(async (req, res) => {
    const r = await db.execute({ sql: 'SELECT * FROM shifts WHERE company_id=? ORDER BY name', args: [req.identity.companyId] });
    res.json({ shifts: r.rows });
  }));
  app.post('/api/hr/shifts', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ name: z.string().trim().min(2).max(80), startsAt: z.string().regex(/^\d{2}:\d{2}$/).default('09:00'), endsAt: z.string().regex(/^\d{2}:\d{2}$/).default('17:00') }), req.body, res);
    if (!d) return;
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
  app.post('/api/hr/attendance/check-in', auth, guard('hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ employeeId: z.string().uuid(), date: z.string().date().optional() }), req.body, res);
    if (!d) return;
    const emp = await employeeScoped(req, d.employeeId);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });
    const date = d.date || today(), now = new Date().toISOString();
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
    if (d.leaveTypeId) { const t = await db.execute({ sql: 'SELECT id FROM leave_types WHERE id=? AND company_id=?', args: [d.leaveTypeId, req.identity.companyId] }); if (!t.rows.length) return res.status(400).json({ error: 'Leave type not found.' }); }
    const id = randomUUID(), days = daysBetween(d.startsOn, d.endsOn);
    await db.execute({ sql: `INSERT INTO leave_requests(id,company_id,branch_id,employee_id,leave_type_id,starts_on,ends_on,days,reason) VALUES(?,?,?,?,?,?,?,?,?)`,
      args: [id, req.identity.companyId, emp.branch_id, emp.id, d.leaveTypeId || null, d.startsOn, d.endsOn, days, d.reason || ''] });
    await notifyRoles(req.identity.companyId, ['owner', 'admin', 'manager'],
      { kind: 'leave', title: `Leave request: ${emp.name}`, body: `${d.startsOn} to ${d.endsOn} (${days} day${days === 1 ? '' : 's'})`, linkView: 'Employees', dedupeKey: `leave:${id}` });
    res.status(201).json({ leaveRequest: { id, days, status: 'pending' } });
  }));
  app.post('/api/hr/leave-requests/:id/decision', auth, guard('hr'), permit('owner', 'admin', 'manager', 'hr'), perm('hr', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ decision: z.enum(['approved', 'rejected']) }), req.body, res);
    if (!d) return;
    const scope = branchClause(req.identity);
    const lr = (await db.execute({ sql: `SELECT * FROM leave_requests WHERE id=? AND company_id=? AND status='pending'${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!lr) return res.status(404).json({ error: 'Pending leave request not found.' });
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
      email: z.string().trim().max(254).optional(), phone: z.string().trim().max(40).optional(), notes: z.string().trim().max(2000).optional() }), req.body, res);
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
  // Payroll math: gross = monthly salary; deduction = salary x unpaid days /
  // calendar days in month (absent + half-day/2 + approved unpaid leave days
  // not already marked absent); reimbursements = approved-but-unpaid expenses
  // submitted by the employee's linked user account in that month.
  app.post('/api/payroll/runs', auth, guard('payroll'), perm('payroll', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) }), req.body, res);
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
    let totalGross = 0, totalDed = 0, totalNet = 0; const slipOps = [];
    for (const emp of emps.rows) {
      const att = await db.execute({ sql: `SELECT status,COUNT(*) AS n FROM attendance WHERE company_id=? AND employee_id=? AND substr(work_date,1,7)=? GROUP BY status`,
        args: [req.identity.companyId, emp.id, d.month] });
      const by = Object.fromEntries(att.rows.map(x => [x.status, Number(x.n)]));
      const unpaidLeave = await db.execute({ sql: `SELECT l.starts_on,l.ends_on FROM leave_requests l LEFT JOIN leave_types t ON t.id=l.leave_type_id
        WHERE l.company_id=? AND l.employee_id=? AND l.status='approved' AND COALESCE(t.paid,1)=0 AND l.starts_on<=? AND l.ends_on>=?`,
        args: [req.identity.companyId, emp.id, monthEnd, monthStart] });
      let unpaidDays = 0;
      for (const l of unpaidLeave.rows) {
        const from = l.starts_on < monthStart ? monthStart : l.starts_on;
        const to = l.ends_on > monthEnd ? monthEnd : l.ends_on;
        unpaidDays += Math.max(0, daysBetween(from, to));
      }
      // Attendance 'leave' rows for unpaid leave would double count; the
      // leave-request overlap above is authoritative, so only absent/half
      // attendance counts here.
      const absentDays = (by.absent || 0) + (by.half_day || 0) / 2;
      const deductionDays = Math.min(daysInMonth, absentDays + unpaidDays);
      const gross = Number(emp.monthly_salary);
      const deductions = Math.round(gross * deductionDays / daysInMonth);
      let reimbursements = 0, expenseIds = [];
      if (emp.user_id) {
        const ex = await db.execute({ sql: `SELECT id,amount FROM expenses WHERE company_id=? AND submitted_by=? AND status='approved' AND substr(occurred_on,1,7)=?`,
          args: [req.identity.companyId, emp.user_id, d.month] });
        expenseIds = ex.rows.map(x => x.id);
        reimbursements = ex.rows.reduce((n, x) => n + Number(x.amount), 0);
      }
      const net = gross - deductions + reimbursements;
      totalGross += gross; totalDed += deductions; totalNet += net;
      slipOps.push({ sql: `INSERT INTO payslips(id,company_id,payroll_run_id,employee_id,gross,deductions,reimbursements,net,details_json) VALUES(?,?,?,?,?,?,?,?,?)`,
        args: [randomUUID(), req.identity.companyId, runId, emp.id, gross, deductions, reimbursements, net,
          JSON.stringify({ month: d.month, daysInMonth, present: by.present || 0, absentDays, unpaidLeaveDays: unpaidDays, deductionDays, expenseIds })] });
    }
    await db.batch([{ sql: `INSERT INTO payroll_runs(id,company_id,branch_id,month,total_gross,total_deductions,total_net,created_by) VALUES(?,?,?,?,?,?,?,?)`,
      args: [runId, req.identity.companyId, req.identity.branchId || null, d.month, totalGross, totalDed, totalNet, req.identity.sub] }, ...slipOps], 'write');
    await audit(req.identity, 'payroll_run_created', 'payroll_run', runId, `${d.month} net=${totalNet}`);
    res.status(201).json({ run: { id: runId, month: d.month, status: 'draft', totalGross, totalDeductions: totalDed, totalNet, employees: emps.rows.length } });
  }));
  app.post('/api/payroll/runs/:id/post', auth, guard('payroll'), permit('owner', 'admin', 'manager', 'accountant', 'hr'), perm('payroll', 'edit'), wrap(async (req, res) => {
    const run = (await db.execute({ sql: 'SELECT * FROM payroll_runs WHERE id=? AND company_id=?', args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!run) return res.status(404).json({ error: 'Payroll run not found.' });
    if (run.status !== 'draft') return res.status(409).json({ error: `Payroll run is already ${run.status}.` });
    const gate = await approvalGate(req.identity, { entity: 'payroll', referenceId: run.id, amount: Number(run.total_net) });
    if (gate.blocked) return res.status(409).json({ error: `Payroll total is above the approval threshold (${gate.threshold}). Approval requested from ${gate.approverRole}.`, approvalRequestId: gate.requestId });
    const slips = await db.execute({ sql: 'SELECT * FROM payslips WHERE payroll_run_id=? AND company_id=?', args: [run.id, req.identity.companyId] });
    const reimb = slips.rows.reduce((n, x) => n + Number(x.reimbursements), 0);
    const expenseAmount = Number(run.total_gross) - Number(run.total_deductions) + reimb; // = total net
    let journalId = null;
    if (expenseAmount > 0) journalId = await postJournal(req.identity, {
      date: `${run.month}-01`, description: `Payroll ${run.month}`, sourceType: 'payroll', sourceId: run.id,
      lines: [{ code: '6100', debit: expenseAmount }, { code: '2200', credit: Number(run.total_net) }] });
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
    let journalId = null;
    if (Number(run.total_net) > 0) journalId = await postJournal(req.identity, {
      description: `Payroll payment ${run.month}`, sourceType: 'payroll_payment', sourceId: run.id,
      lines: [{ code: '2200', debit: Number(run.total_net) }, { code: '1000', credit: Number(run.total_net) }] });
    await db.execute({ sql: "UPDATE payroll_runs SET status='paid' WHERE id=? AND company_id=? AND status='posted'", args: [run.id, req.identity.companyId] });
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
        { description: `Monthly salary (${slip.month})`, quantity: 1, unit_price: Number(slip.gross), line_total: Number(slip.gross) },
        ...(Number(slip.reimbursements) ? [{ description: 'Expense reimbursements', quantity: 1, unit_price: Number(slip.reimbursements), line_total: Number(slip.reimbursements) }] : []),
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
    res.json({ documents: r.rows });
  }));
  app.post('/api/documents', auth, guard('documents'), perm('documents', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ name: z.string().trim().min(2).max(200), folderId: z.string().uuid().nullable().optional(),
      dataUrl: z.string().max(760000).optional(), url: z.string().trim().url().max(1000).optional() }), req.body, res);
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
    if (doc.kind === 'link') return res.json({ url: doc.url });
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

  // ================= Module 25: storefront & customer portal =================
  async function storefrontCompany(slug) {
    const r = await db.execute({ sql: `SELECT c.id,c.name,c.slug AS company_slug,s.storefront_slug,s.storefront_enabled,s.portal_enabled
      FROM companies c LEFT JOIN company_settings s ON s.company_id=c.id
      WHERE s.storefront_slug=? OR (s.storefront_slug IS NULL AND c.slug=?)`, args: [slug, slug] });
    return r.rows[0] || null;
  }
  app.get('/api/storefront/settings', auth, guard('storefront'), perm('storefront', 'view'), wrap(async (req, res) => {
    const c = (await db.execute({ sql: `SELECT c.slug AS company_slug,s.storefront_slug,s.storefront_enabled,s.portal_enabled
      FROM companies c LEFT JOIN company_settings s ON s.company_id=c.id WHERE c.id=?`, args: [req.identity.companyId] })).rows[0];
    res.json({ slug: c.storefront_slug || c.company_slug, enabled: Number(c.storefront_enabled) === 1,
      portalEnabled: c.portal_enabled === null || Number(c.portal_enabled) === 1, url: `/?store=${c.storefront_slug || c.company_slug}` });
  }));
  app.put('/api/storefront/settings', auth, guard('storefront'), perm('storefront', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ slug: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,60}$/).optional(),
      enabled: z.boolean().optional(), portalEnabled: z.boolean().optional() }), req.body, res);
    if (!d) return;
    if (d.slug) {
      const taken = await db.execute({ sql: `SELECT company_id FROM company_settings WHERE storefront_slug=? AND company_id!=?
        UNION SELECT id FROM companies WHERE slug=? AND id!=?`, args: [d.slug, req.identity.companyId, d.slug, req.identity.companyId] });
      if (taken.rows.length) return res.status(409).json({ error: 'That storefront address is already taken.' });
    }
    const cur = (await db.execute({ sql: 'SELECT * FROM company_settings WHERE company_id=?', args: [req.identity.companyId] })).rows[0] || {};
    await db.execute({ sql: `INSERT INTO company_settings(company_id,storefront_slug,storefront_enabled,portal_enabled,updated_by,updated_at)
      VALUES(?,?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(company_id) DO UPDATE SET storefront_slug=excluded.storefront_slug,
      storefront_enabled=excluded.storefront_enabled,portal_enabled=excluded.portal_enabled,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`,
      args: [req.identity.companyId, d.slug ?? cur.storefront_slug ?? null,
        d.enabled !== undefined ? (d.enabled ? 1 : 0) : Number(cur.storefront_enabled || 0),
        d.portalEnabled !== undefined ? (d.portalEnabled ? 1 : 0) : (cur.portal_enabled === null || cur.portal_enabled === undefined ? 1 : Number(cur.portal_enabled)),
        req.identity.sub] });
    await audit(req.identity, 'storefront_settings', 'company_settings', req.identity.companyId, JSON.stringify(d));
    res.json({ ok: true });
  }));
  app.get('/api/store/:slug', wrap(async (req, res) => {
    const company = await storefrontCompany(req.params.slug);
    if (!company || Number(company.storefront_enabled) !== 1) return res.status(404).json({ error: 'Store not found.' });
    if (!await moduleEnabled(company.id, 'storefront')) return res.status(404).json({ error: 'Store not found.' });
    const settings = await getCompanySettings(company.id);
    const products = await db.execute({ sql: `SELECT p.id,p.name,p.category,p.unit,p.sale_price,p.sku,
      COALESCE((SELECT SUM(sm.quantity) FROM stock_movements sm WHERE sm.company_id=p.company_id AND sm.product_id=p.id),0) AS stock
      FROM products p WHERE p.company_id=? AND p.is_active=1 ORDER BY p.name LIMIT 300`, args: [company.id] });
    res.json({ store: { name: settings.displayName, logoDataUrl: settings.logoDataUrl, primaryColor: settings.primaryColor,
      accentColor: settings.accentColor, currencyCode: settings.currencyCode, currencySymbol: settings.currencySymbol,
      phone: settings.phone, email: settings.email, address: settings.address },
      products: products.rows.map(p => ({ ...p, inStock: Number(p.stock) > 0 })) });
  }));
  app.post('/api/store/:slug/order', wrap(async (req, res) => {
    const d = parse(z.object({ name: z.string().trim().min(2).max(140), email: z.string().trim().max(254).optional(),
      phone: z.string().trim().max(40).optional(), note: z.string().trim().max(1000).optional(),
      items: z.array(z.object({ productId: z.string().uuid(), quantity: z.number().positive().max(10000) })).min(1).max(50) }), req.body, res);
    if (!d) return;
    const company = await storefrontCompany(req.params.slug);
    if (!company || Number(company.storefront_enabled) !== 1 || !await moduleEnabled(company.id, 'storefront'))
      return res.status(404).json({ error: 'Store not found.' });
    const lines = []; let total = 0;
    for (const item of d.items) {
      const p = (await db.execute({ sql: 'SELECT id,name,sale_price FROM products WHERE id=? AND company_id=? AND is_active=1', args: [item.productId, company.id] })).rows[0];
      if (!p) return res.status(400).json({ error: 'One of the selected products is no longer available.' });
      const lineTotal = Math.round(Number(p.sale_price) * item.quantity);
      total += lineTotal;
      lines.push({ productId: p.id, name: p.name, quantity: item.quantity, unitPrice: Number(p.sale_price), lineTotal });
    }
    let contact = null;
    if (d.email) contact = (await db.execute({ sql: 'SELECT * FROM contacts WHERE company_id=? AND lower(email)=lower(?) LIMIT 1', args: [company.id, d.email] })).rows[0];
    if (!contact && d.phone) contact = (await db.execute({ sql: 'SELECT * FROM contacts WHERE company_id=? AND phone=? LIMIT 1', args: [company.id, d.phone] })).rows[0];
    if (!contact) {
      const cid = randomUUID();
      await db.execute({ sql: `INSERT INTO contacts(id,company_id,name,email,phone,stage,notes) VALUES(?,?,?,?,?,'lead',?)`,
        args: [cid, company.id, d.name, d.email || null, d.phone || null, 'Created from the online storefront.'] });
      contact = { id: cid };
    }
    const oppId = randomUUID(), orderId = randomUUID();
    await db.batch([
      { sql: `INSERT INTO opportunities(id,company_id,contact_id,title,amount,stage) VALUES(?,?,?,?,?,'lead')`,
        args: [oppId, company.id, contact.id, `Storefront order request${d.note ? `: ${d.note.slice(0, 80)}` : ''}`, total] },
      { sql: `INSERT INTO storefront_orders(id,company_id,contact_id,opportunity_id,customer_name,email,phone,items_json,total) VALUES(?,?,?,?,?,?,?,?,?)`,
        args: [orderId, company.id, contact.id, oppId, d.name, d.email || '', d.phone || '', JSON.stringify(lines), total] },
    ], 'write');
    await notifyRoles(company.id, ['owner', 'admin', 'manager', 'sales'],
      { kind: 'storefront', title: `New storefront order: ${d.name}`, body: `${lines.length} item(s). Confirm availability and payment with the customer.`, linkView: 'Opportunities', dedupeKey: `store-order:${orderId}` });
    res.status(201).json({ ok: true, orderId, total, message: 'Order request received. The team will confirm availability and payment details with you.' });
  }));
  app.get('/api/storefront/orders', auth, guard('storefront'), perm('storefront', 'view'), wrap(async (req, res) => {
    const r = await db.execute({ sql: 'SELECT * FROM storefront_orders WHERE company_id=? ORDER BY created_at DESC LIMIT 200', args: [req.identity.companyId] });
    res.json({ orders: r.rows.map(x => ({ ...x, items: JSON.parse(x.items_json || '[]') })) });
  }));
  app.patch('/api/storefront/orders/:id', auth, guard('storefront'), perm('storefront', 'edit'), wrap(async (req, res) => {
    const d = parse(z.object({ status: z.enum(['new', 'confirmed', 'cancelled']) }), req.body, res);
    if (!d) return;
    const r = await db.execute({ sql: 'UPDATE storefront_orders SET status=? WHERE id=? AND company_id=?', args: [d.status, req.params.id, req.identity.companyId] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Order request not found.' });
    res.json({ ok: true });
  }));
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
      db.execute({ sql: `SELECT id,number,status,currency,subtotal,discount,tax,tax_rate_bps,total,paid,credited,due_date,created_at,seller_name,seller_vat_number,buyer_vat_number,zatca_qr FROM invoices
        WHERE company_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 100`, args: [p.company_id, p.contact_id] }),
      db.execute({ sql: `SELECT id,number,status,currency,subtotal,discount,tax,total,valid_until,created_at FROM quotes
        WHERE company_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 100`, args: [p.company_id, p.contact_id] }),
      db.execute({ sql: `SELECT b.id,b.start_at,b.end_at,b.status,b.deposit_amount,b.total,r.name AS resource_name FROM bookings b
        JOIN rentable_resources r ON r.id=b.resource_id WHERE b.company_id=? AND b.contact_id=? ORDER BY b.start_at DESC LIMIT 50`, args: [p.company_id, p.contact_id] }),
      db.execute({ sql: `SELECT id,number,subject,priority,status,created_at FROM helpdesk_tickets
        WHERE company_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 50`, args: [p.company_id, p.contact_id] }),
    ]);
    const portalInvoices = [];
    for (const inv of invoices.rows)
      portalInvoices.push({ ...inv, zatca_qr_image: inv.zatca_qr ? await zatcaQrDataUrl(inv.zatca_qr) : null });
    res.json({ portal: { companyName: settings.sellerLegalName || settings.displayName, logoDataUrl: settings.logoDataUrl, primaryColor: settings.primaryColor,
      accentColor: settings.accentColor, currencyCode: settings.currencyCode, customerName: p.contact_name,
      zatcaEnabled: settings.zatcaEnabled, vatNumber: settings.vatNumber },
      invoices: portalInvoices, quotes: quotes.rows, bookings: bookings.rows, tickets: tickets.rows });
  }));
  app.get('/api/portal/:token/invoices/:id/pdf', wrap(async (req, res) => {
    const p = await portalIdentity(req.params.token);
    if (!p) return res.status(404).json({ error: 'Portal link not found or expired.' });
    const doc = (await db.execute({ sql: `SELECT i.*,c.name AS contact_name FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id
      WHERE i.id=? AND i.company_id=? AND i.contact_id=?`, args: [req.params.id, p.company_id, p.contact_id] })).rows[0];
    if (!doc) return res.status(404).json({ error: 'Invoice not found.' });
    const lines = await db.execute({ sql: 'SELECT description,quantity,unit_price,line_total,tax_rate_bps,tax_amount FROM invoice_lines WHERE invoice_id=?', args: [doc.id] });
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
    const matrix = [];
    for (const role of roles) for (const moduleKey of PHASE_C_MODULES) {
      const p = savedMap[`${role}:${moduleKey}`] || await permissionFor(req.identity.companyId, role, moduleKey);
      matrix.push({ role, moduleKey, view: p.view, edit: p.edit, custom: !!savedMap[`${role}:${moduleKey}`] });
    }
    res.json({ roles, modules: PHASE_C_MODULES, matrix });
  }));
  app.put('/api/permissions', auth, permit('owner', 'admin'), wrap(async (req, res) => {
    const d = parse(z.object({ matrix: z.array(z.object({
      role: z.enum(['manager', 'hr', 'sales', 'cashier', 'accountant', 'viewer', 'member']),
      moduleKey: z.enum(PHASE_C_MODULES), view: z.boolean(), edit: z.boolean() })).max(100) }), req.body, res);
    if (!d) return;
    const ops = d.matrix.map(m => ({ sql: `INSERT INTO role_permissions(company_id,role,module_key,can_view,can_edit,updated_at)
      VALUES(?,?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(company_id,role,module_key) DO UPDATE SET
      can_view=excluded.can_view,can_edit=excluded.can_edit,updated_at=CURRENT_TIMESTAMP`,
      args: [req.identity.companyId, m.role, m.moduleKey, m.view ? 1 : 0, m.edit && m.view ? 1 : 0] }));
    if (ops.length) await db.batch(ops, 'write');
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
    whatsapp: { connected: !!process.env.WHATSAPP_ACCESS_TOKEN, verifyTokenSet: !!process.env.WHATSAPP_VERIFY_TOKEN, appSecretSet: !!process.env.WHATSAPP_APP_SECRET },
    email: { connected: !!(process.env.EMAIL_API_KEY && process.env.EMAIL_API_URL) },
    sms: { connected: !!(process.env.SMS_API_KEY && process.env.SMS_API_URL) },
    cron: { configured: !!process.env.CRON_SECRET },
    encryptionKeySource: encryptionKeySource(),
  });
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
  app.get('/api/integrations', auth, guard('integrations'), perm('integrations', 'view'), wrap(async (req, res) => {
    const row = await integrationRow(req.identity.companyId);
    const counts = await db.execute({ sql: `SELECT channel,status,COUNT(*) AS n FROM delivery_queue WHERE company_id=? GROUP BY channel,status`, args: [req.identity.companyId] });
    // Masked credential status is owner/admin only; other roles that may view
    // the module see config + provider connection state, never hints.
    res.json({ ...publicIntegrations({ company_id: req.identity.companyId, ...row },
      { includeCredentials: ['owner', 'admin'].includes(req.identity.role) }), queue: counts.rows });
  }));
  const providerUrl = z.string().trim().max(500).refine(v => {
    if (!v) return true;
    try { const u = new URL(v); return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname)); }
    catch { return false; }
  }, 'Provider API URL must be an https:// URL.');
  app.put('/api/integrations', auth, guard('integrations'), permit('owner', 'admin'), credRateLimit(30), wrap(async (req, res) => {
    const d = parse(z.object({ whatsappNumber: z.string().trim().max(40).optional(),
      whatsappPhoneNumberId: z.string().trim().max(80).optional(),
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
  function resolveChannel(row, channel) {
    const decryptOr = col => decryptSecret(row.company_id, col, row[`${col}_enc`]);
    const reentry = { pending: true, reason: 'Saved credentials could not be decrypted (encryption key changed?). Re-enter them in Settings → Integrations.' };
    if (channel === 'whatsapp') {
      if (row.whatsapp_access_token_enc) {
        const token = decryptOr('whatsapp_access_token');
        if (!token) return reentry;
        if (!row.whatsapp_phone_number_id) return { pending: true, reason: 'WhatsApp access token saved, but the phone number ID is missing in Settings → Integrations.' };
        return { source: 'company', token, phoneNumberId: row.whatsapp_phone_number_id };
      }
      if (process.env.WHATSAPP_ACCESS_TOKEN && row.whatsapp_phone_number_id)
        return { source: 'env', token: process.env.WHATSAPP_ACCESS_TOKEN, phoneNumberId: row.whatsapp_phone_number_id };
      return { pending: true, reason: 'WhatsApp not connected. Add your company WhatsApp number, phone number ID and access token in Settings → Integrations.' };
    }
    const isEmail = channel === 'email';
    const keyCol = isEmail ? 'email_api_key' : 'sms_api_key';
    const url = isEmail ? row.email_api_url : row.sms_api_url;
    const label = isEmail ? 'Email' : 'SMS';
    if (row[`${keyCol}_enc`]) {
      const apiKey = decryptOr(keyCol);
      if (!apiKey) return reentry;
      if (!url) return { pending: true, reason: `${label} API key saved, but the provider API URL is missing in Settings → Integrations.` };
      return { source: 'company', apiKey, apiUrl: url };
    }
    const envKey = isEmail ? process.env.EMAIL_API_KEY : process.env.SMS_API_KEY;
    const envUrl = isEmail ? process.env.EMAIL_API_URL : process.env.SMS_API_URL;
    if (envKey && envUrl) return { source: 'env', apiKey: envKey, apiUrl: envUrl };
    return { pending: true, reason: `${label} not connected. Add your company ${label.toLowerCase()} provider API URL and key in Settings → Integrations.` };
  }
  const scrub = (text, secret) => String(text || '').split(secret || '\0').join('[redacted]').slice(0, 500);
  async function sendViaProvider(companyId, row) {
    const cfg = { company_id: companyId, ...(await integrationRow(companyId)) };
    const cred = resolveChannel(cfg, row.channel);
    if (cred.pending) return cred;
    if (row.channel === 'whatsapp') {
      const base = (process.env.WHATSAPP_GRAPH_BASE_URL || 'https://graph.facebook.com').replace(/\/$/, '');
      const r = await fetch(`${base}/v21.0/${encodeURIComponent(cred.phoneNumberId)}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.token}` },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: String(row.recipient).replace(/[^0-9]/g, ''), type: 'text', text: { body: row.body } }) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return { failed: true, error: scrub(data?.error?.message || `WhatsApp API ${r.status}`, cred.token) };
      return { sent: true, providerMessageId: data?.messages?.[0]?.id || '' };
    }
    if (row.channel === 'email') {
      const r = await fetch(cred.apiUrl, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.apiKey}` },
        body: JSON.stringify({ from: cfg.email_from || undefined, fromName: cfg.email_from_name || undefined, to: row.recipient, subject: row.subject, text: row.body }) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return { failed: true, error: scrub(data?.message || data?.error || `Email API ${r.status}`, cred.apiKey) };
      return { sent: true, providerMessageId: data?.id || data?.messageId || '' };
    }
    if (row.channel === 'sms') {
      const r = await fetch(cred.apiUrl, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.apiKey}` },
        body: JSON.stringify({ from: cfg.sms_sender || undefined, to: row.recipient, text: row.body }) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return { failed: true, error: scrub(data?.message || data?.error || `SMS API ${r.status}`, cred.apiKey) };
      return { sent: true, providerMessageId: data?.id || data?.messageId || '' };
    }
    return { failed: true, error: `Unknown channel ${row.channel}` };
  }
  async function processQueue(companyId = null, limit = 100, onlyId = null) {
    const rows = await db.execute({ sql: `SELECT * FROM delivery_queue WHERE status='pending_provider'${companyId ? ' AND company_id=?' : ''}${onlyId ? ' AND id=?' : ''} ORDER BY created_at LIMIT ?`,
      args: [...(companyId ? [companyId] : []), ...(onlyId ? [onlyId] : []), limit] });
    const result = { examined: rows.rows.length, sent: 0, failed: 0, pending: 0, reasons: {}, outcomes: {} };
    for (const row of rows.rows) {
      if (!row.recipient) {
        await db.execute({ sql: "UPDATE delivery_queue SET status='failed',attempts=attempts+1,last_error='No recipient' WHERE id=?", args: [row.id] });
        result.failed++; result.outcomes[row.id] = { status: 'failed', error: 'No recipient' }; continue;
      }
      let outcome;
      try { outcome = await sendViaProvider(row.company_id, row); }
      catch (e) { outcome = { failed: true, error: String(e.message || e).slice(0, 300) }; }
      if (outcome.sent) {
        await db.execute({ sql: "UPDATE delivery_queue SET status='sent',attempts=attempts+1,sent_at=CURRENT_TIMESTAMP,provider_message_id=?,last_error='' WHERE id=?",
          args: [outcome.providerMessageId || '', row.id] });
        result.sent++; result.outcomes[row.id] = { status: 'sent', providerMessageId: outcome.providerMessageId || '' };
      } else if (outcome.pending) {
        await db.execute({ sql: 'UPDATE delivery_queue SET last_error=? WHERE id=?', args: [String(outcome.reason || '').slice(0, 500), row.id] });
        result.pending++; result.reasons[row.channel] = outcome.reason;
        result.outcomes[row.id] = { status: 'pending_provider', error: outcome.reason };
      } else {
        await db.execute({ sql: "UPDATE delivery_queue SET status='failed',attempts=attempts+1,last_error=? WHERE id=?",
          args: [String(outcome.error || 'Send failed').slice(0, 500), row.id] });
        result.failed++; result.outcomes[row.id] = { status: 'failed', error: outcome.error || 'Send failed' };
      }
    }
    return result;
  }
  app.post('/api/integrations/process-queue', auth, guard('integrations'), permit('owner', 'admin', 'manager'), wrap(async (req, res) => {
    const { outcomes, ...result } = await processQueue(req.identity.companyId);
    await audit(req.identity, 'delivery_queue_processed', 'delivery_queue', req.identity.companyId, JSON.stringify(result));
    res.json({ ok: true, ...result, providers: envStatus() });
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
      checks.push({ name: 'Phone number ID', ok: !!cfg.whatsapp_phone_number_id, detail: cfg.whatsapp_phone_number_id || 'not set' });
    } else if (channel === 'email') {
      checks.push({ name: 'From address', ok: !!cfg.email_from, detail: cfg.email_from || 'not set' });
      checks.push({ name: 'Provider API URL', ok: !!(cred.apiUrl || cfg.email_api_url), detail: cred.apiUrl || cfg.email_api_url || 'not set' });
    } else {
      checks.push({ name: 'SMS sender', ok: !!cfg.sms_sender, detail: cfg.sms_sender || 'not set' });
      checks.push({ name: 'Provider API URL', ok: !!(cred.apiUrl || cfg.sms_api_url), detail: cred.apiUrl || cfg.sms_api_url || 'not set' });
    }
    if (cred.pending) return res.json({ ok: false, channel, source: 'none', checks, message: cred.reason });
    checks.push({ name: 'Credentials', ok: true, detail: cred.source === 'company' ? 'your company credentials' : 'shared server (env) credentials' });
    let message = `${channel === 'whatsapp' ? 'WhatsApp' : channel === 'email' ? 'Email' : 'SMS'} configuration looks complete (${cred.source} credentials).`;
    if (channel === 'whatsapp' && !d.recipient) {
      try {
        const base = (process.env.WHATSAPP_GRAPH_BASE_URL || 'https://graph.facebook.com').replace(/\/$/, '');
        const r = await fetch(`${base}/v21.0/${encodeURIComponent(cred.phoneNumberId)}?fields=display_phone_number,verified_name`,
          { headers: { Authorization: `Bearer ${cred.token}` } });
        const data = await r.json().catch(() => ({}));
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
    if (!process.env.CRON_SECRET) return res.status(503).json({ error: 'Set CRON_SECRET in the server environment to enable scheduled jobs.' });
    const provided = String(req.headers['x-cron-secret'] || req.headers.authorization?.replace(/^Bearer\s+/i, '') || '');
    const a = Buffer.from(provided), b = Buffer.from(process.env.CRON_SECRET);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return res.status(403).json({ error: 'Invalid cron secret.' });
    const origin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers.host}`;
    const companies = await db.execute({ sql: `SELECT c.id,(SELECT m.user_id FROM memberships m WHERE m.company_id=c.id AND m.role='owner' LIMIT 1) AS owner_id FROM companies c` });
    const summary = { companies: 0, billing: [], automation: [], queue: null, slaNotified: 0, renewalsNotified: 0 };
    for (const company of companies.rows) {
      if (!company.owner_id) continue;
      summary.companies++;
      const token = tokenFor(company.owner_id, company.id, 'owner');
      for (const [path, key] of [['/api/contracts/run-billing', 'billing'], ['/api/automation/run', 'automation']]) {
        try {
          const r = await fetch(origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: '{}' });
          summary[key].push({ companyId: company.id, status: r.status });
        } catch (e) { summary[key].push({ companyId: company.id, error: String(e.message || e).slice(0, 200) }); }
      }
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
    summary.queue = await processQueue(null);
    res.json({ ok: true, ...summary });
  }));
}
