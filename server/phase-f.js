// Phase F: staff login accounts per employee.
// An owner/admin creates a login for a staff member (optionally from their
// employee record): the system suggests a globally-unique username
// (firstname.lastname, numbered on clash) and a strong temporary password
// that is shown to the admin exactly once. Only the bcrypt hash is stored.
// The staff member signs in with username OR email and must change the
// temporary password before any workspace API opens (enforced in auth
// middleware, server/index.js). Email invitations keep working unchanged.
import { randomBytes, randomUUID } from 'node:crypto';
import { hashPassword } from './passwords.js';
import { z } from 'zod';
import { db } from './db.js';
import { audit } from './phase-a.js';

export const STAFF_ROLES = ['admin', 'manager', 'hr', 'sales', 'cashier', 'accountant', 'viewer', 'member'];
export const PLACEHOLDER_DOMAIN = '@staff.fieldnote.invalid';
export const isPlaceholderEmail = email => String(email || '').toLowerCase().endsWith(PLACEHOLDER_DOMAIN);
export const publicEmail = email => (isPlaceholderEmail(email) ? '' : (email || ''));

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,39}$/;
export const normalizeUsername = v => String(v || '').trim().toLowerCase();

// firstname.lastname from the person's name (first + last word), ASCII-folded.
export function usernameBase(name) {
  const parts = String(name || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (!parts.length) return 'staff';
  const base = parts.length === 1 ? parts[0] : `${parts[0]}.${parts[parts.length - 1]}`;
  return base.slice(0, 36).replace(/\.+$/, '') || 'staff';
}

// Designation -> suggested role. The admin can always override in the UI.
export function suggestedRole(designation) {
  const d = String(designation || '').toLowerCase();
  if (/\b(hr|human resources|people)\b/.test(d)) return 'hr';
  if (/(account|finance|bookkeep)/.test(d)) return 'accountant';
  if (/(cashier|pos|till)/.test(d)) return 'cashier';
  if (/(sales|business development|bd\b)/.test(d)) return 'sales';
  if (/(manager|supervisor|team lead|head)/.test(d)) return 'manager';
  if (/(admin|administrator|office)/.test(d)) return 'admin';
  return 'member';
}

// Strong, readable temporary password, e.g. "Kite-4821-River#7".
// Shown once to the admin; never stored or logged in plain text.
export function generateTempPassword() {
  const words = ['Kite', 'River', 'Falcon', 'Meadow', 'Harbor', 'Cedar', 'Orbit', 'Summit',
    'Willow', 'Ember', 'Quartz', 'Saffron', 'Voyage', 'Lantern', 'Meadow', 'Compass'];
  const pick = arr => arr[randomBytes(1)[0] % arr.length];
  const digits = String(1000 + (randomBytes(2).readUInt16BE(0) % 9000));
  const symbol = pick(['#', '@', '!', '$', '%', '&']);
  return `${pick(words)}-${digits}-${pick(words)}${symbol}${randomBytes(1)[0] % 10}`;
}

async function usernameTaken(username) {
  const r = await db.execute({ sql: 'SELECT id FROM users WHERE username=? COLLATE NOCASE', args: [username] });
  return r.rows.length > 0;
}
export async function availableUsername(name) {
  const base = usernameBase(name);
  if (!await usernameTaken(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}${n}`;
    if (!await usernameTaken(candidate)) return candidate;
  }
  return `${base}${randomBytes(2).toString('hex')}`;
}

export function registerPhaseF(app, H) {
  const { auth, permit } = H;
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { console.error('phase-f failed', req.path, e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' }); } };
  const err = (status, message) => Object.assign(new Error(message), { status });
  const admins = permit('owner', 'admin');
  const parse = (schema, body, res) => { const p = schema.safeParse(body); if (!p.success) { res.status(400).json({ error: p.error.issues[0]?.message || 'Check the details.' }); return null; } return p.data; };

  async function memberRow(companyId, userId) {
    const r = await db.execute({
      sql: `SELECT u.id,u.name,u.email,u.username,u.must_change_password,u.last_login_at,m.role,m.is_active,m.created_at
        FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.company_id=? AND m.user_id=?`,
      args: [companyId, userId] });
    return r.rows[0] || null;
  }
  async function ownerCount(companyId) {
    const r = await db.execute({ sql: "SELECT COUNT(*) AS n FROM memberships WHERE company_id=? AND role='owner' AND is_active=1", args: [companyId] });
    return Number(r.rows[0].n);
  }
  // Who may manage whom: owners manage everyone; admins manage everyone
  // except owners and other admins (no escalation beyond their own level),
  // and nobody manages their own account through Team (use change-password).
  function canManage(actor, target) {
    if (actor.sub === target.id) return 'You cannot change your own account here.';
    if (actor.role === 'owner') return null;
    if (target.role === 'owner' || target.role === 'admin') return 'Only the owner can manage owner/admin accounts.';
    return null;
  }
  async function validBranches(companyId, branchIds) {
    if (!branchIds.length) return true;
    const marks = branchIds.map(() => '?').join(',');
    const r = await db.execute({ sql: `SELECT COUNT(*) AS n FROM branches WHERE company_id=? AND id IN (${marks})`, args: [companyId, ...branchIds] });
    return Number(r.rows[0].n) === branchIds.length;
  }
  const branchOps = (userId, branchIds) => branchIds.map(branchId => ({
    sql: 'INSERT OR IGNORE INTO branch_memberships(branch_id,user_id) VALUES(?,?)', args: [branchId, userId] }));

  // Username + role suggestion for the create form.
  app.get('/api/team/username-suggestion', auth, admins, wrap(async (req, res) => {
    const name = String(req.query.name || '').slice(0, 140);
    if (name.trim().length < 2) return res.status(400).json({ error: 'Enter the staff member name first.' });
    res.json({ username: await availableUsername(name), suggestedRole: suggestedRole(req.query.designation) });
  }));

  // Team list for Settings.
  app.get('/api/team', auth, admins, wrap(async (req, res) => {
    const cid = req.identity.companyId;
    const [members, branches, links] = await Promise.all([
      db.execute({ sql: `SELECT u.id,u.name,u.email,u.username,u.must_change_password,u.last_login_at,m.role,m.is_active,m.created_at
        FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.company_id=? ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.name`, args: [cid] }),
      db.execute({ sql: `SELECT bm.user_id,b.id,b.name FROM branch_memberships bm JOIN branches b ON b.id=bm.branch_id
        WHERE b.company_id=? ORDER BY b.name`, args: [cid] }),
      db.execute({ sql: 'SELECT id,user_id,name,designation,status FROM employees WHERE company_id=? AND user_id IS NOT NULL', args: [cid] }),
    ]);
    const branchMap = {}, empMap = {};
    for (const b of branches.rows) (branchMap[b.user_id] ||= []).push({ id: b.id, name: b.name });
    for (const e of links.rows) empMap[e.user_id] = { id: e.id, name: e.name, designation: e.designation, status: e.status };
    res.json({ members: members.rows.map(m => ({
      id: m.id, name: m.name, email: publicEmail(m.email), username: m.username || '',
      role: m.role, active: Number(m.is_active) === 1, mustChangePassword: Number(m.must_change_password) === 1,
      lastLoginAt: m.last_login_at || null, joinedAt: m.created_at,
      branches: branchMap[m.id] || [], employee: empMap[m.id] || null,
    })) });
  }));

  // Create a staff login. Returns the temporary password exactly once.
  app.post('/api/team/staff', auth, admins, wrap(async (req, res) => {
    const d = parse(z.object({
      name: z.string().trim().min(2).max(140),
      username: z.string().trim().max(40).optional(),
      email: z.union([z.string().trim().email().max(254), z.literal('')]).optional(),
      role: z.enum(STAFF_ROLES).optional(),
      designation: z.string().trim().max(100).optional(),
      branchIds: z.array(z.string().uuid()).max(50).default([]),
      employeeId: z.string().uuid().nullable().optional(),
      password: z.string().min(10).max(128).optional(),
    }), req.body, res);
    if (!d) return;
    const cid = req.identity.companyId;
    const role = d.role || suggestedRole(d.designation);
    if (role === 'admin' && req.identity.role !== 'owner' && req.identity.role !== 'admin') throw err(403, 'You cannot create an admin account.');

    let employee = null;
    if (d.employeeId) {
      employee = (await db.execute({ sql: 'SELECT * FROM employees WHERE id=? AND company_id=?', args: [d.employeeId, cid] })).rows[0] || null;
      if (!employee) throw err(404, 'Employee not found in this company.');
      if (employee.user_id) throw err(409, 'This employee already has a login account.');
    }
    const branchIds = [...new Set(d.branchIds)];
    if (employee?.branch_id && !branchIds.length) branchIds.push(employee.branch_id);
    if (!await validBranches(cid, branchIds)) throw err(400, 'Choose branches from this company.');

    let username;
    if (d.username) {
      username = normalizeUsername(d.username);
      if (!USERNAME_RE.test(username)) throw err(400, 'Username must be 3-40 characters: letters, numbers, dot, dash or underscore.');
      if (await usernameTaken(username)) throw err(409, `Username "${username}" is already taken. Try another.`);
    } else {
      username = await availableUsername(d.name);
    }
    const email = (d.email || employee?.email || '').trim().toLowerCase();
    if (email) {
      const clash = await db.execute({ sql: 'SELECT id FROM users WHERE email=? COLLATE NOCASE', args: [email] });
      if (clash.rows.length) throw err(409, 'An account with this email already exists. Add them as an existing member instead.');
    }
    const temporaryPassword = d.password || generateTempPassword();
    const userId = randomUUID();
    const ops = [
      { sql: 'INSERT INTO users(id,email,username,password_hash,name,must_change_password) VALUES(?,?,?,?,?,1)',
        args: [userId, email || `${username}${PLACEHOLDER_DOMAIN}`, username, await hashPassword(temporaryPassword), d.name] },
      { sql: 'INSERT INTO memberships(company_id,user_id,role) VALUES(?,?,?)', args: [cid, userId, role] },
      ...branchOps(userId, branchIds),
    ];
    if (employee) ops.push({ sql: 'UPDATE employees SET user_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?', args: [userId, employee.id, cid] });
    await db.batch(ops, 'write');
    await audit(req.identity, 'staff_account_created', 'users', userId, `username=${username} role=${role}${employee ? ` employee=${employee.id}` : ''}`);
    res.status(201).json({
      member: { id: userId, name: d.name, username, email, role, active: true, mustChangePassword: true,
        branches: branchIds, employeeId: employee?.id || null },
      temporaryPassword,
      credentialSlip: { companyId: cid, name: d.name, username, temporaryPassword, role,
        note: 'Sign in with this username and temporary password. You will be asked to set your own password on first sign-in.' },
    });
  }));

  // Change role (owner protections + no self/escalation).
  app.patch('/api/team/:userId', auth, admins, wrap(async (req, res) => {
    const d = parse(z.object({ role: z.enum([...STAFF_ROLES, 'owner']).optional(),
      branchIds: z.array(z.string().uuid()).max(50).optional() }), req.body, res);
    if (!d) return;
    const cid = req.identity.companyId;
    const target = await memberRow(cid, req.params.userId);
    if (!target) throw err(404, 'Team member not found in this company.');
    const blocked = canManage(req.identity, target);
    if (blocked) throw err(403, blocked);
    if (d.role && d.role !== target.role) {
      if (d.role === 'owner' && req.identity.role !== 'owner') throw err(403, 'Only the owner can make another owner.');
      if (target.role === 'owner' && await ownerCount(cid) <= 1) throw err(409, 'The last owner cannot be demoted. Make another owner first.');
      await db.execute({ sql: 'UPDATE memberships SET role=? WHERE company_id=? AND user_id=?', args: [d.role, cid, target.id] });
      await audit(req.identity, 'staff_role_changed', 'users', target.id, `${target.role} -> ${d.role}`);
    }
    if (d.branchIds) {
      const branchIds = [...new Set(d.branchIds)];
      if (!await validBranches(cid, branchIds)) throw err(400, 'Choose branches from this company.');
      await db.batch([
        { sql: 'DELETE FROM branch_memberships WHERE user_id=? AND branch_id IN (SELECT id FROM branches WHERE company_id=?)', args: [target.id, cid] },
        ...branchOps(target.id, branchIds),
      ], 'write');
      await audit(req.identity, 'staff_branches_changed', 'users', target.id, `branches=${branchIds.length}`);
    }
    res.json({ ok: true, member: await memberRow(cid, target.id).then(m => ({ id: m.id, role: m.role, active: Number(m.is_active) === 1 })) });
  }));

  // Admin password reset: new temporary password, shown once, forces change,
  // and invalidates the staff member's existing sessions (token_version).
  app.post('/api/team/:userId/reset-password', auth, admins, wrap(async (req, res) => {
    const d = parse(z.object({ password: z.string().min(10).max(128).optional() }), req.body || {}, res);
    if (!d) return;
    const target = await memberRow(req.identity.companyId, req.params.userId);
    if (!target) throw err(404, 'Team member not found in this company.');
    const blocked = canManage(req.identity, target);
    if (blocked) throw err(403, blocked);
    const temporaryPassword = d.password || generateTempPassword();
    await db.execute({ sql: 'UPDATE users SET password_hash=?,must_change_password=1,token_version=token_version+1 WHERE id=?',
      args: [await hashPassword(temporaryPassword), target.id] });
    await audit(req.identity, 'staff_password_reset', 'users', target.id, `username=${target.username || ''}`);
    res.json({ ok: true, username: target.username || '', email: publicEmail(target.email), temporaryPassword });
  }));

  // Deactivate / reactivate the login for THIS company. Existing sessions
  // stop working immediately (auth checks membership is_active).
  for (const [action, active] of [['deactivate', 0], ['reactivate', 1]]) {
    app.post(`/api/team/:userId/${action}`, auth, admins, wrap(async (req, res) => {
      const cid = req.identity.companyId;
      const target = await memberRow(cid, req.params.userId);
      if (!target) throw err(404, 'Team member not found in this company.');
      const blocked = canManage(req.identity, target);
      if (blocked) throw err(403, blocked);
      if (!active && target.role === 'owner' && await ownerCount(cid) <= 1)
        throw err(409, 'The last owner cannot be deactivated.');
      await db.execute({ sql: 'UPDATE memberships SET is_active=? WHERE company_id=? AND user_id=?', args: [active, cid, target.id] });
      await audit(req.identity, active ? 'staff_reactivated' : 'staff_deactivated', 'users', target.id, `username=${target.username || ''}`);
      res.json({ ok: true, active: !!active });
    }));
  }

  // Remove from this company (login itself is kept; employee record unlinked).
  app.delete('/api/team/:userId', auth, admins, wrap(async (req, res) => {
    const cid = req.identity.companyId;
    const target = await memberRow(cid, req.params.userId);
    if (!target) throw err(404, 'Team member not found in this company.');
    const blocked = canManage(req.identity, target);
    if (blocked) throw err(403, blocked);
    if (target.role === 'owner' && await ownerCount(cid) <= 1)
      throw err(409, 'The last owner cannot be removed.');
    await db.batch([
      { sql: 'DELETE FROM branch_memberships WHERE user_id=? AND branch_id IN (SELECT id FROM branches WHERE company_id=?)', args: [target.id, cid] },
      { sql: 'UPDATE employees SET user_id=NULL,updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND user_id=?', args: [cid, target.id] },
      { sql: 'DELETE FROM memberships WHERE company_id=? AND user_id=?', args: [cid, target.id] },
    ], 'write');
    await audit(req.identity, 'staff_removed', 'users', target.id, `username=${target.username || ''} role=${target.role}`);
    res.json({ ok: true });
  }));
}
