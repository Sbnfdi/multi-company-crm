import { useCallback, useEffect, useState } from 'react';
import { Copy, KeyRound, Printer, UserPlus, X } from 'lucide-react';
import { confirmDialog } from './ConfirmDialog.jsx';

// Phase F: Settings -> Team. Owner/admin creates staff logins with a
// generated username + one-time temporary password (credential slip),
// manages roles/branches, resets passwords and deactivates logins.
export const STAFF_ROLES = ['admin', 'manager', 'hr', 'sales', 'cashier', 'accountant', 'viewer', 'member'];
export const roleLabel = r => (r === 'hr' ? 'HR' : String(r || '').replaceAll('_', ' ').replace(/\b\w/g, x => x.toUpperCase()));
export function suggestedRole(designation) {
  const d = String(designation || '').toLowerCase();
  if (/\b(hr|human resources|people)\b/.test(d)) return 'hr';
  if (/(account|finance|bookkeep)/.test(d)) return 'accountant';
  if (/(cashier|pos|till)/.test(d)) return 'cashier';
  if (/(sales|business development)/.test(d)) return 'sales';
  if (/(manager|supervisor|team lead|head)/.test(d)) return 'manager';
  if (/(admin|administrator|office)/.test(d)) return 'admin';
  return 'member';
}

export function CredentialSlip({ slip, onClose }) {
  const [copied, setCopied] = useState('');
  if (!slip) return null;
  const copy = async (label, value) => {
    try { await navigator.clipboard.writeText(value); setCopied(label); } catch { setCopied(''); }
  };
  return (
    <div className="modal-scrim credential-scrim" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="doc-modal credential-modal" role="dialog" aria-modal="true" aria-label="Staff login credentials" onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
        <div className="doc-modal-actions credential-actions">
          <button className="primary-action" onClick={() => window.print()}><Printer size={15} />Print slip</button>
          <button className="quiet-action" onClick={onClose}><X size={15} />Close</button>
        </div>
        <div className="print-area">
          <article className="credential-slip">
            <h3>Fieldnote staff login</h3>
            <p>Give this slip to <b>{slip.name}</b> ({roleLabel(slip.role)}). The temporary password is shown only once.</p>
            <dl>
              <dt>Username</dt>
              <dd><code>{slip.username}</code>
                <button type="button" className="small-link" onClick={() => copy('username', slip.username)}>
                  <Copy size={13} />{copied === 'username' ? 'Copied' : 'Copy'}</button></dd>
              <dt>Temporary password</dt>
              <dd><code>{slip.temporaryPassword}</code>
                <button type="button" className="small-link" onClick={() => copy('password', slip.temporaryPassword)}>
                  <Copy size={13} />{copied === 'password' ? 'Copied' : 'Copy'}</button></dd>
            </dl>
            <p className="form-sub">Sign in with this username and temporary password. You will be asked to set your own password on first sign-in. Keep this slip private.</p>
          </article>
        </div>
      </div>
    </div>
  );
}

export default function TeamManagement({ req, user, t = x => x }) {
  const canEdit = ['owner', 'admin'].includes(user.role);
  const [members, setMembers] = useState([]);
  const [branches, setBranches] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [msg, setMsg] = useState('');
  const [slip, setSlip] = useState(null);
  const [form, setForm] = useState({ name: '', username: '', email: '', designation: '', role: 'member', branchIds: [], employeeId: '', password: '' });
  const [branchEdit, setBranchEdit] = useState({});
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const load = useCallback(async () => {
    if (!canEdit) return;
    const [team, br, emp] = await Promise.all([
      req('/api/team').catch(e => ({ _error: e.message })),
      req('/api/branches').catch(() => ({})),
      req('/api/hr/employees').catch(() => ({})),
    ]);
    if (team._error) setMsg(`Could not load team members: ${team._error} Reopen Settings to retry.`);
    else if (team.members) setMembers(team.members); setBranches(br.branches || []); setEmployees(emp.employees || []);
  }, [req, canEdit]);
  useEffect(() => { load(); }, [load]);

  async function suggest() {
    if (form.name.trim().length < 2) return;
    try {
      const d = await req(`/api/team/username-suggestion?name=${encodeURIComponent(form.name)}&designation=${encodeURIComponent(form.designation)}`);
      setForm(f => ({ ...f, username: d.username, role: f.designation ? d.suggestedRole : f.role }));
    } catch (e) { setMsg(e.message); }
  }
  function pickEmployee(id) {
    const e = employees.find(x => x.id === id);
    setForm(f => ({ ...f, employeeId: id, name: e?.name || f.name, email: e?.email || f.email,
      designation: e?.designation || f.designation, role: e ? suggestedRole(e.designation) : f.role, username: '' }));
  }
  async function create() {
    try {
      const d = await req('/api/team/staff', { method: 'POST', body: JSON.stringify({
        name: form.name, username: form.username || undefined, email: form.email || '',
        role: form.role, designation: form.designation, branchIds: form.branchIds,
        employeeId: form.employeeId || null, password: form.password || undefined,
      }) });
      setSlip(d.credentialSlip);
      setMsg(`Login created for ${d.member.name}: username ${d.member.username}.`);
      setForm({ name: '', username: '', email: '', designation: '', role: 'member', branchIds: [], employeeId: '', password: '' });
      await load();
    } catch (e) { setMsg(e.message); }
  }
  async function act(label, fn) {
    try { const r = await fn(); if (typeof r === 'string') setMsg(r); await load(); }
    catch (e) { setMsg(`${label}: ${e.message}`); }
  }
  const toggleBranch = (list, id) => (list.includes(id) ? list.filter(x => x !== id) : [...list, id]);

  if (!canEdit) return null;
  const unlinked = employees.filter(e => !e.user_id && e.status !== 'left');
  return (
    <section className="panel ops-panel">
      <div className="panel-heading"><div>
        <h2>{t('Team & staff logins')}</h2>
        <p>Create a username + temporary password for each staff member. They sign in with only their role&apos;s access and must set their own password on first sign-in. Email is optional.</p>
      </div></div>
      {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
      <div className="ops-form">
        <select value={form.employeeId} onChange={e => pickEmployee(e.target.value)} aria-label="Link employee">
          <option value="">New person (no employee record)</option>
          {unlinked.map(e => <option key={e.id} value={e.id}>{e.name}{e.designation ? ` — ${e.designation}` : ''}</option>)}
        </select>
        <input placeholder="Full name" value={form.name} onChange={e => set('name', e.target.value)} onBlur={suggest} />
        <input placeholder="Designation (e.g. HR Manager)" value={form.designation}
          onChange={e => { set('designation', e.target.value); set('role', suggestedRole(e.target.value)); }} />
        <input placeholder="Username (auto-generated)" value={form.username} onChange={e => set('username', e.target.value.toLowerCase())} />
        <button type="button" className="row-action" onClick={suggest}>Suggest username</button>
        <input type="email" placeholder="Email (optional)" value={form.email} onChange={e => set('email', e.target.value)} />
        <select value={form.role} onChange={e => set('role', e.target.value)} aria-label="Role">
          {STAFF_ROLES.map(r => <option key={r} value={r}>{roleLabel(r)}</option>)}
        </select>
        <input type="text" placeholder="Temporary password (blank = generate)" value={form.password} onChange={e => set('password', e.target.value)} />
        {branches.map(b => (
          <label key={b.id} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={form.branchIds.includes(b.id)}
              onChange={() => set('branchIds', toggleBranch(form.branchIds, b.id))} />{b.name}
          </label>
        ))}
        <button className="primary-action" onClick={create}><UserPlus size={15} />Create staff login</button>
      </div>

      {members.map(m => (
        <div className="record-row" key={m.id}>
          <span className="record-main">
            <b>{m.name}</b>
            <small>
              {m.username ? `@${m.username}` : (m.email || 'no username')}
              {m.email && m.username ? ` · ${m.email}` : ''}
              {` · ${roleLabel(m.role)} · ${m.active ? 'active' : 'deactivated'}`}
              {m.mustChangePassword ? ' · password change pending' : ''}
              {m.branches.length ? ` · ${m.branches.map(b => b.name).join(', ')}` : ''}
              {m.employee ? ` · employee: ${m.employee.designation || m.employee.name}` : ''}
              {m.lastLoginAt ? ` · last sign-in ${String(m.lastLoginAt).slice(0, 16)}` : ' · never signed in'}
            </small>
          </span>
          {m.id !== user.id && (
            <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <select value={m.role} aria-label={`Role for ${m.name}`}
                onChange={e => act('Change role', () => req(`/api/team/${m.id}`, { method: 'PATCH', body: JSON.stringify({ role: e.target.value }) }).then(() => `${m.name} is now ${roleLabel(e.target.value)}.`))}>
                {[...(user.role === 'owner' ? ['owner'] : []), ...STAFF_ROLES].map(r => <option key={r} value={r}>{roleLabel(r)}</option>)}
              </select>
              <button className="row-action" onClick={() => act('Reset password', () => req(`/api/team/${m.id}/reset-password`, { method: 'POST', body: '{}' })
                .then(d => { setSlip({ name: m.name, username: d.username || m.username, temporaryPassword: d.temporaryPassword, role: m.role }); return `New temporary password for ${m.name} — shown once.`; }))}>
                <KeyRound size={13} />Reset password</button>
              {m.active
                ? <button className="row-action" onClick={() => act('Deactivate', () => req(`/api/team/${m.id}/deactivate`, { method: 'POST', body: '{}' }).then(() => `${m.name}'s login deactivated.`))}>Deactivate</button>
                : <button className="row-action" onClick={() => act('Reactivate', () => req(`/api/team/${m.id}/reactivate`, { method: 'POST', body: '{}' }).then(() => `${m.name}'s login reactivated.`))}>Reactivate</button>}
              <button className="row-action" onClick={async () => { if (await confirmDialog({ title: `Remove ${m.name}?`, message: `${m.name} will lose access to this company. Their records stay.`, confirmLabel: 'Remove', danger: true })) act('Remove', () => req(`/api/team/${m.id}`, { method: 'DELETE' }).then(() => `${m.name} removed from this company.`)); }}>Remove</button>
              {branches.length > 0 && (
                <span style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  {branches.map(b => {
                    const current = branchEdit[m.id] ?? m.branches.map(x => x.id);
                    return (
                      <label key={b.id} style={{ display: 'flex', gap: 4, alignItems: 'center', fontSize: 14 }}>
                        <input type="checkbox" checked={current.includes(b.id)}
                          onChange={() => setBranchEdit(prev => ({ ...prev, [m.id]: toggleBranch(current, b.id) }))} />{b.name}
                      </label>);
                  })}
                  <button className="row-action" onClick={() => act('Save branches', () => req(`/api/team/${m.id}`, {
                    method: 'PATCH', body: JSON.stringify({ branchIds: branchEdit[m.id] ?? m.branches.map(x => x.id) }),
                  }).then(() => `${m.name}'s branch access saved.`))}>Save branches</button>
                </span>
              )}
            </span>
          )}
        </div>
      ))}
      {!members.length && !msg && <div className="list-skeleton" aria-label="Loading team members"><i /><i /><i /></div>}
      <CredentialSlip slip={slip} onClose={() => setSlip(null)} />
    </section>
  );
}
