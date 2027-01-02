import { useCallback, useEffect, useRef, useState } from 'react';
import { downloadAuthed } from './PhaseA.jsx';
import { CredentialSlip, suggestedRole } from './StaffAccounts.jsx';
import { HrExpiryBanner, CsvAttendanceImport, expiryBadge, expiryTone } from './HrSaudi.jsx';
import { PayNowBox } from './OnlinePayments.jsx';

// Phase C screens: Employees (22), Payroll (23), Documents (24),
// Storefront (25), Approvals (26), Integrations + public store/portal/sign pages.
function Section({ title, sub, children }) {
  return <section className="panel ops-panel"><div className="panel-heading"><div><h2>{title}</h2><p>{sub}</p></div></div>{children}</section>;
}
const Row = ({ main, sub, value, actions }) => <div className="record-row"><span className="record-main"><b>{main}</b><small>{sub}</small></span>
  {value !== undefined && <b className="record-value">{value}</b>}{actions}</div>;
const today = () => new Date().toISOString().slice(0, 10);
const Skeleton = ({ label: aria }) => <div className="list-skeleton" aria-label={aria}><i /><i /><i /></div>;
const label = v => String(v || '').replaceAll('_', ' ');

function useOps(req, refresh) {
  const [msg, setMsg] = useState(''), [form, setForm] = useState({});
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const post = (path, body = {}) => req(path, { method: 'POST', body: JSON.stringify(body) });
  const patch = (path, body = {}) => req(path, { method: 'PATCH', body: JSON.stringify(body) });
  const put = (path, body = {}) => req(path, { method: 'PUT', body: JSON.stringify(body) });
  async function act(labelText, fn, reload, clearFields) {
    try { const r = await fn(); setMsg(typeof r === 'string' ? r : `${labelText}: done`);
      if (clearFields?.length) setForm(f => { const n = { ...f }; for (const k of clearFields) n[k] = ''; return n; });
      await reload?.(); refresh?.(); return r; }
    catch (e) { setMsg(`${labelText}: ${e?.message || 'failed'}`); }
  }
  return { msg, setMsg, form, set, setForm, post, patch, put, act };
}
function useMembers(req) {
  const [members, setMembers] = useState([]);
  useEffect(() => { req('/api/members').then(d => setMembers(d.members || [])).catch(() => setMembers([])); }, [req]);
  return members;
}
const MemberSelect = ({ members, value, onChange, placeholder = 'No linked account' }) =>
  <select value={value || ''} onChange={e => onChange(e.target.value)} aria-label={placeholder}>
    <option value="">{placeholder}</option>
    {(members || []).map(m => <option key={m.id} value={m.id}>{m.name} ({m.role})</option>)}
  </select>;

/* ---------------- Employees, attendance & leave (22) ---------------- */
export function Employees({ req, money, refresh, t = x => x, user = {} }) {
  const [slip, setSlip] = useState(null);
  const { msg, form, set, post, act } = useOps(req, refresh);
  const members = useMembers(req);
  const [employees, setEmployees] = useState([]), [shifts, setShifts] = useState([]),
    [leaveTypes, setLeaveTypes] = useState([]), [leave, setLeave] = useState([]), [summary, setSummary] = useState([]),
    [expiryAlerts, setExpiryAlerts] = useState([]), [detail, setDetail] = useState(null), [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    const [e, s, lt, lr, att, ex] = await Promise.all([
      req('/api/hr/employees').catch(() => ({})), req('/api/hr/shifts').catch(() => ({})),
      req('/api/hr/leave-types').catch(() => ({})), req('/api/hr/leave-requests').catch(() => ({})),
      req(`/api/hr/attendance?month=${today().slice(0, 7)}`).catch(() => ({})),
      req('/api/hr/expiry-alerts').catch(() => ({}))]);
    setEmployees(e.employees || []); setShifts(s.shifts || []); setLeaveTypes(lt.leaveTypes || []);
    setLeave(lr.leaveRequests || []); setSummary(att.summary || []); setExpiryAlerts(ex.alerts || []); setLoaded(true);
  }, [req]);
  useEffect(() => { load(); }, [load]);
  const empSelect = (key = 'employeeId') => <select value={form[key] || ''} onChange={e => set(key, e.target.value)} aria-label="Choose employee">
    <option value="">Choose employee…</option>{employees.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select>;
  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <HrExpiryBanner alerts={expiryAlerts} />
    <Section title={t('Employees')} sub="Directory with Saudi HR details: employee code, Iqama/passport/contract expiry (90/30/7-day alerts), nationality and housing allowance. ID numbers are masked in this list; HR/admin see full numbers in Details.">
      <div className="ops-form">
        <input placeholder="Full name" aria-label="Full name" value={form.name || ''} onChange={e => set('name', e.target.value)} />
        <input placeholder="Email" aria-label="Email" value={form.email || ''} onChange={e => set('email', e.target.value)} />
        <input placeholder="Phone (+966 5x xxx xxxx)" aria-label="Phone (+966 5x xxx xxxx)" value={form.phone || ''} onChange={e => set('phone', e.target.value)} />
        <input placeholder="IBAN (for WPS salary file)" aria-label="IBAN (for WPS salary file)" value={form.iban || ''} onChange={e => set('iban', e.target.value)} />
        <input placeholder="Department" aria-label="Department" value={form.department || ''} onChange={e => set('department', e.target.value)} />
        <input placeholder="Designation" aria-label="Designation" value={form.designation || ''} onChange={e => set('designation', e.target.value)} />
        <input type="number" placeholder="Basic salary" aria-label="Basic salary" value={form.salary || ''} onChange={e => set('salary', e.target.value)} />
        <input type="number" placeholder="Housing allowance" aria-label="Housing allowance" value={form.housing || ''} onChange={e => set('housing', e.target.value)} />
        <input placeholder="Employee code (blank = auto)" aria-label="Employee code (blank = auto)" value={form.employeeCode || ''} onChange={e => set('employeeCode', e.target.value)} />
        <select value={form.nationalityType || 'non_saudi'} onChange={e => set('nationalityType', e.target.value)}>
          <option value="non_saudi">Non-Saudi (GOSI employer 2% default)</option>
          <option value="saudi">Saudi (GOSI 9.75%/11.75% default)</option></select>
        <input placeholder="Nationality" aria-label="Nationality" value={form.nationality || ''} onChange={e => set('nationality', e.target.value)} />
        <MemberSelect members={members} value={form.userId} onChange={v => set('userId', v)} />
        <select value={form.shiftId || ''} onChange={e => set('shiftId', e.target.value)} aria-label="No shift">
          <option value="">No shift</option>{shifts.map(s => <option key={s.id} value={s.id}>{s.name} {s.starts_at}–{s.ends_at}</option>)}</select>
      </div>
      <div className="ops-form">
        <input placeholder="Iqama number" aria-label="Iqama number" value={form.iqamaNumber || ''} onChange={e => set('iqamaNumber', e.target.value)} />
        <label>Iqama expiry <input type="date" value={form.iqamaExpiry || ''} onChange={e => set('iqamaExpiry', e.target.value)} /></label>
        <input placeholder="Passport number" aria-label="Passport number" value={form.passportNumber || ''} onChange={e => set('passportNumber', e.target.value)} />
        <label>Passport expiry <input type="date" value={form.passportExpiry || ''} onChange={e => set('passportExpiry', e.target.value)} /></label>
        <label>Contract start <input type="date" value={form.contractStart || ''} onChange={e => set('contractStart', e.target.value)} /></label>
        <label>Contract end <input type="date" value={form.contractEnd || ''} onChange={e => set('contractEnd', e.target.value)} /></label>
        <button className="primary-action" onClick={() => act('Add employee', () => post('/api/hr/employees', {
          name: form.name, email: form.email || undefined, phone: form.phone || undefined, iban: form.iban || undefined,
          department: form.department, designation: form.designation,
          monthlySalary: Number(form.salary || 0), housingAllowance: Number(form.housing || 0),
          employeeCode: form.employeeCode || undefined, nationalityType: form.nationalityType || 'non_saudi',
          nationality: form.nationality || undefined,
          iqamaNumber: form.iqamaNumber || undefined, iqamaExpiry: form.iqamaExpiry || null,
          passportNumber: form.passportNumber || undefined, passportExpiry: form.passportExpiry || null,
          contractStart: form.contractStart || null, contractEnd: form.contractEnd || null,
          userId: form.userId || null, shiftId: form.shiftId || null,
        }).then(r => `Employee added (${r.employee.employeeCode}).`), load, ['name','email','phone','iban','department','designation','salary','housing','employeeCode','nationality','iqamaNumber','passportNumber'])}>{t('Add employee')}</button>
      </div>
      <div className="ops-form">
        <input placeholder="Shift name (e.g. Morning)" aria-label="Shift name (e.g. Morning)" value={form.shiftName || ''} onChange={e => set('shiftName', e.target.value)} />
        <input type="time" value={form.shiftStart || '09:00'} onChange={e => set('shiftStart', e.target.value)} />
        <input type="time" value={form.shiftEnd || '17:00'} onChange={e => set('shiftEnd', e.target.value)} />
        <button className="row-action" onClick={() => act('Add shift', () => post('/api/hr/shifts',
          { name: form.shiftName, startsAt: form.shiftStart || '09:00', endsAt: form.shiftEnd || '17:00' }).then(() => 'Shift added.'), load)}>Add shift</button>
      </div>
      {employees.map(e => <Row key={e.id} main={`${e.name}${e.employee_code ? ` · ${e.employee_code}` : ''}`}
        sub={`${e.designation || '—'} · ${e.department || '—'} · ${e.nationality_type === 'saudi' ? 'Saudi' : 'Non-Saudi'}${e.nationality ? ` (${e.nationality})` : ''} · Iqama ${e.iqamaNumberMasked || '—'}${e.iqama_expiry ? ` exp ${e.iqama_expiry}` : ''} · Passport ${e.passportNumberMasked || '—'}${e.passport_expiry ? ` exp ${e.passport_expiry}` : ''}${e.contract_end ? ` · contract to ${e.contract_end}` : ''} · ${label(e.status)}${(e.expiryAlerts || []).map(a => ` · ⚠ ${expiryBadge(a)}`).join('')}${e.loginUsername ? ` · login @${e.loginUsername} (${e.loginStatus})` : ' · no login'}`}
        value={money(Number(e.monthly_salary || 0) + Number(e.housing_allowance || 0))}
        actions={<span>
          <button className="row-action" onClick={() => act('Employee details', async () => {
            const d = await req(`/api/hr/employees/${e.id}`); setDetail(d.employee);
            return d.employee.idNumbersVisible ? 'Full ID numbers shown (HR/admin).' : 'ID numbers masked for your role.';
          })}>Details</button>
          {!e.user_id && ['owner', 'admin'].includes(user.role) && e.status !== 'left' && (
          <button className="row-action" onClick={() => act('Create login', () => req('/api/team/staff', {
            method: 'POST', body: JSON.stringify({ name: e.name, email: e.email || '', designation: e.designation,
              role: suggestedRole(e.designation), employeeId: e.id, branchIds: e.branch_id ? [e.branch_id] : [] }),
          }).then(d => { setSlip(d.credentialSlip); return `Login created: @${d.member.username} (${d.member.role}). Temporary password shown once.`; }), load)}>
            Create login</button>)}</span>} />)}
      {detail && <div className="ops-msg" role="status" aria-live="polite">
        <b>{detail.name}</b> · {detail.employee_code || 'no code'} · {detail.nationality_type === 'saudi' ? 'Saudi' : 'Non-Saudi'}
        {' '}· Iqama {detail.iqama_number || '—'}{detail.iqama_expiry ? ` (exp ${detail.iqama_expiry})` : ''}
        {' '}· Passport {detail.passport_number || '—'}{detail.passport_expiry ? ` (exp ${detail.passport_expiry})` : ''}
        {' '}· Contract {detail.contract_start || '—'} → {detail.contract_end || '—'}
        {' '}· Basic {money(detail.monthly_salary)} + housing {money(detail.housing_allowance || 0)}
        {(detail.expiryAlerts || []).map((a, i) => <span key={i} style={{ color: expiryTone(a.bucket) }}> · ⚠ {expiryBadge(a)}</span>)}
        {' '}<button className="row-action" onClick={() => setDetail(null)}>Close</button>
      </div>}
      <CredentialSlip slip={slip} onClose={() => setSlip(null)} />
      {!loaded ? <div className="list-skeleton" aria-label="Loading employees"><i /><i /><i /></div>
        : !employees.length && <p className="ops-empty">No employees yet.</p>}
    </Section>
    <Section title={t('Attendance')} sub="Daily check-in/out and this month's summary.">
      <div className="ops-form">{empSelect()}
        <input type="date" value={form.attDate || today()} onChange={e => set('attDate', e.target.value)} />
        <button className="primary-action" onClick={() => act('Check in', () => post('/api/hr/attendance/check-in', { employeeId: form.employeeId, date: form.attDate || today() }).then(() => 'Checked in.'), load)}>Check in</button>
        <button className="row-action" onClick={() => act('Check out', () => post('/api/hr/attendance/check-out', { employeeId: form.employeeId, date: form.attDate || today() }).then(() => 'Checked out.'), load)}>Check out</button>
        <select value={form.attStatus || 'absent'} onChange={e => set('attStatus', e.target.value)}>
          <option value="absent">Absent</option><option value="half_day">Half day</option><option value="present">Present</option><option value="leave">Leave</option></select>
        <button className="row-action" onClick={() => act('Mark attendance', () => post('/api/hr/attendance/mark',
          { employeeId: form.employeeId, date: form.attDate || today(), status: form.attStatus || 'absent' }).then(() => 'Attendance marked.'), load)}>Mark</button>
      </div>
      {summary.map(s => <Row key={s.employeeId} main={s.employeeName}
        sub={`Present ${s.present} · Absent ${s.absent} · Half day ${s.halfDay} · Leave ${s.leave}`} />)}
      <CsvAttendanceImport req={req} onDone={load} />
    </Section>
    <Section title={t('Leave requests')} sub="Requests with manager approval; approved leave marks attendance.">
      <div className="ops-form">{empSelect('leaveEmployeeId')}
        <select value={form.leaveTypeId || ''} onChange={e => set('leaveTypeId', e.target.value)} aria-label="Leave type">
          <option value="">Leave type…</option>{leaveTypes.map(x => <option key={x.id} value={x.id}>{x.name}{Number(x.paid) ? '' : ' (unpaid)'}</option>)}</select>
        <input type="date" value={form.leaveFrom || today()} onChange={e => set('leaveFrom', e.target.value)} />
        <input type="date" value={form.leaveTo || today()} onChange={e => set('leaveTo', e.target.value)} />
        <input placeholder="Reason" aria-label="Reason" value={form.leaveReason || ''} onChange={e => set('leaveReason', e.target.value)} />
        <button className="primary-action" onClick={() => act('Request leave', () => post('/api/hr/leave-requests', {
          employeeId: form.leaveEmployeeId, leaveTypeId: form.leaveTypeId || null,
          startsOn: form.leaveFrom || today(), endsOn: form.leaveTo || today(), reason: form.leaveReason,
        }).then(() => 'Leave requested.'), load)}>Request leave</button>
      </div>
      {leave.map(l => <Row key={l.id} main={`${l.employee_name} · ${l.leave_type_name || 'Leave'}`}
        sub={`${l.starts_on} → ${l.ends_on} · ${l.days} day(s) · ${label(l.status)}${l.reason ? ` · ${l.reason}` : ''}`}
        actions={l.status === 'pending' && <span>
          <button className="row-action" onClick={() => act('Approve leave', () => post(`/api/hr/leave-requests/${l.id}/decision`, { decision: 'approved' }).then(() => 'Leave approved.'), load)}>Approve</button>
          <button className="row-action" onClick={() => act('Reject leave', () => post(`/api/hr/leave-requests/${l.id}/decision`, { decision: 'rejected' }).then(() => 'Leave rejected.'), load)}>Reject</button>
        </span>} />)}
    </Section>
  </div>;
}

/* ---------------- Payroll, hiring & reviews (23) ---------------- */
export function Payroll({ req, money, token, refresh, t = x => x }) {
  const { msg, form, set, post, patch, act } = useOps(req, refresh);
  const [runs, setRuns] = useState([]), [openings, setOpenings] = useState([]),
    [applicants, setApplicants] = useState([]), [reviews, setReviews] = useState([]),
    [employees, setEmployees] = useState([]), [detail, setDetail] = useState(null), [adj, setAdj] = useState({}), [loaded, setLoaded] = useState(false);
  const setAdjField = (id, k, v) => setAdj(a => ({ ...a, [id]: { ...(a[id] || {}), [k]: v } }));
  const load = useCallback(async () => {
    const [r, o, a, rv, e] = await Promise.all([
      req('/api/payroll/runs').catch(() => ({})), req('/api/payroll/openings').catch(() => ({})),
      req('/api/payroll/applicants').catch(() => ({})), req('/api/payroll/reviews').catch(() => ({})),
      req('/api/hr/employees').catch(() => ({}))]);
    setRuns(r.runs || []); setOpenings(o.openings || []); setApplicants(a.applicants || []);
    setReviews(rv.reviews || []); setEmployees(e.employees || []); setLoaded(true);
    if ((r.runs || []).length) { const d = await req(`/api/payroll/runs/${r.runs[0].id}`).catch(() => null); if (d) setDetail(d); }
  }, [req]);
  useEffect(() => { load(); }, [load]);
  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title={t('Payroll')} sub="Monthly run: basic + housing + allowances + overtime + approved commission, less attendance deduction, GOSI employee share and other deductions. Employer GOSI is a separate company cost. Rates in Settings → Saudi HR & payroll (configurable defaults, not legal advice). Post, then pay.">
      <div className="ops-form">
        <input type="month" value={form.month || today().slice(0, 7)} onChange={e => set('month', e.target.value)} />
        <button className="primary-action" onClick={() => act('Run payroll', () => post('/api/payroll/runs', {
          month: form.month || today().slice(0, 7),
          adjustments: employees.filter(e => e.status !== 'left').map(e => { const a = adj[e.id] || {}; return {
            employeeId: e.id, overtimeHours: Number(a.overtimeHours || 0),
            allowances: Number(a.allowanceAmount || 0) > 0 ? [{ label: a.allowanceLabel || 'Allowance', amount: Number(a.allowanceAmount) }] : [],
            deductions: Number(a.deductionAmount || 0) > 0 ? [{ label: a.deductionLabel || 'Deduction', amount: Number(a.deductionAmount) }] : [],
          }; }).filter(a => a.overtimeHours > 0 || a.allowances.length || a.deductions.length),
        }).then(r => `Payroll ${r.run.month}: ${r.run.employees} employee(s), net ${money(r.run.totalNet)}, employer GOSI ${money(r.run.totalGosiEmployer || 0)}.`), load)}>{t('Run payroll')}</button>
      </div>
      {employees.filter(e => e.status !== 'left').map(e => <div className="ops-form" key={e.id}>
        <span style={{ minWidth: 'min(160px,100%)' }}><b>{e.name}</b> <small>{e.employee_code || ''} · {e.nationality_type === 'saudi' ? 'Saudi' : 'Non-Saudi'}</small></span>
        <input type="number" min="0" placeholder="Overtime hours" aria-label="Overtime hours" value={adj[e.id]?.overtimeHours || ''}
          onChange={ev => setAdjField(e.id, 'overtimeHours', ev.target.value)} />
        <input placeholder="Allowance label" aria-label="Allowance label" value={adj[e.id]?.allowanceLabel || ''}
          onChange={ev => setAdjField(e.id, 'allowanceLabel', ev.target.value)} />
        <input type="number" min="0" placeholder="Allowance amount" aria-label="Allowance amount" value={adj[e.id]?.allowanceAmount || ''}
          onChange={ev => setAdjField(e.id, 'allowanceAmount', ev.target.value)} />
        <input placeholder="Deduction label" aria-label="Deduction label" value={adj[e.id]?.deductionLabel || ''}
          onChange={ev => setAdjField(e.id, 'deductionLabel', ev.target.value)} />
        <input type="number" min="0" placeholder="Deduction amount" aria-label="Deduction amount" value={adj[e.id]?.deductionAmount || ''}
          onChange={ev => setAdjField(e.id, 'deductionAmount', ev.target.value)} />
      </div>)}
      {!loaded && <Skeleton label="Loading payroll" />}
      {runs.map(r => <Row key={r.id} main={`Payroll ${r.month}`}
        sub={`Gross ${money(r.total_gross)} · Attendance deductions ${money(r.total_deductions)} · GOSI employee ${money(r.total_gosi_employee || 0)} · Employer GOSI cost ${money(r.total_gosi_employer || 0)} · ${label(r.status)}`}
        value={money(r.total_net)}
        actions={<span>
          <button className="row-action" onClick={() => act('Payslips', async () => { const d = await req(`/api/payroll/runs/${r.id}`); setDetail(d); return `${d.payslips.length} payslip(s) for ${r.month} shown below.`; })}>Payslips</button>
          <button className="row-action" onClick={() => act('WPS file', async () => {
            const missing = employees.filter(e => e.status !== 'left' && !e.iban).length;
            await downloadAuthed(token, `/api/payroll/runs/${r.id}/wps.csv`, `wps-${r.month}.csv`);
            return missing ? `WPS salary file downloaded. Warning: ${missing} employee(s) have no IBAN saved — add IBANs in Employees before sending to the bank.` : 'WPS salary file downloaded.';
          })}>WPS salary file (CSV)</button>
          {r.status === 'draft' && <button className="row-action" onClick={() => act('Post payroll', () => post(`/api/payroll/runs/${r.id}/post`).then(() => 'Payroll posted to the ledger.'), load)}>Post</button>}
          {r.status === 'posted' && <button className="row-action" onClick={() => act('Pay payroll', () => post(`/api/payroll/runs/${r.id}/pay`).then(() => 'Payroll paid.'), load)}>Pay</button>}
        </span>} />)}
      {detail?.payslips?.length > 0 && <p className="ops-msg" role="status" aria-live="polite">Payslips for {detail.run.month} — net pay on the right, PDF per employee.</p>}
      {detail?.payslips?.map(p => <Row key={p.id} main={p.employee_name}
        sub={`Basic ${money(p.basic || 0)} · Housing ${money(p.housing || 0)} · Allowances ${money(p.allowances || 0)} · Overtime ${money(p.overtime || 0)} (${p.overtime_hours || 0}h) · Commission ${money(p.commission || 0)} · Gross ${money(p.gross)} · Attendance deduction −${money(p.deductions)} · GOSI employee −${money(p.gosi_employee || 0)} · Other deductions −${money(p.other_deductions || 0)} · Reimbursements ${money(p.reimbursements)} · Employer GOSI cost ${money(p.gosi_employer || 0)} (not deducted)`}
        value={money(p.net)}
        actions={<button className="row-action" onClick={() => downloadAuthed(token, `/api/payroll/payslips/${p.id}/pdf`, `payslip-${detail.run.month}.pdf`)}>PDF</button>} />)}
    </Section>
    <Section title={t('Hiring')} sub="Job openings and applicant pipeline.">
      <div className="ops-form">
        <input placeholder="Job title" aria-label="Job title" value={form.jobTitle || ''} onChange={e => set('jobTitle', e.target.value)} />
        <input placeholder="Department" aria-label="Department" value={form.jobDept || ''} onChange={e => set('jobDept', e.target.value)} />
        <button className="primary-action" onClick={() => act('Add opening', () => post('/api/payroll/openings',
          { title: form.jobTitle, department: form.jobDept }).then(() => 'Opening added.'), load)}>Add opening</button>
      </div>
      <div className="ops-form">
        <select value={form.openingId || ''} onChange={e => set('openingId', e.target.value)} aria-label="Choose opening">
          <option value="">Choose opening…</option>{openings.map(o => <option key={o.id} value={o.id}>{o.title}</option>)}</select>
        <input placeholder="Applicant name" aria-label="Applicant name" value={form.applicantName || ''} onChange={e => set('applicantName', e.target.value)} />
        <input placeholder="Email" aria-label="Email" value={form.applicantEmail || ''} onChange={e => set('applicantEmail', e.target.value)} />
        <button className="row-action" onClick={() => act('Add applicant', () => post('/api/payroll/applicants',
          { openingId: form.openingId, name: form.applicantName, email: form.applicantEmail }).then(() => 'Applicant added.'), load)}>Add applicant</button>
      </div>
      {openings.map(o => <Row key={o.id} main={o.title} sub={`${o.department || '—'} · ${label(o.status)} · ${o.applicant_count} applicant(s)`} />)}
      {applicants.map(a => <Row key={a.id} main={a.name} sub={`${a.opening_title} · ${a.email || ''}`}
        actions={<select value={a.stage} onChange={e => act('Move applicant', () => patch(`/api/payroll/applicants/${a.id}`, { stage: e.target.value }).then(() => 'Applicant moved.'), load)}>
          {['applied', 'screening', 'interview', 'offer', 'hired', 'rejected'].map(s => <option key={s} value={s}>{label(s)}</option>)}</select>} />)}
    </Section>
    <Section title={t('Performance reviews')} sub="Periodic rating and notes per employee.">
      <div className="ops-form">
        <select value={form.reviewEmployeeId || ''} onChange={e => set('reviewEmployeeId', e.target.value)} aria-label="Choose employee">
          <option value="">Choose employee…</option>{employees.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select>
        <input placeholder="Period (e.g. 2026-Q4)" aria-label="Period (e.g. 2026-Q4)" value={form.period || ''} onChange={e => set('period', e.target.value)} />
        <select value={form.rating || '3'} onChange={e => set('rating', e.target.value)}>
          {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n} / 5</option>)}</select>
        <input placeholder="Notes" aria-label="Notes" value={form.reviewNotes || ''} onChange={e => set('reviewNotes', e.target.value)} />
        <button className="primary-action" onClick={() => act('Add review', () => post('/api/payroll/reviews', {
          employeeId: form.reviewEmployeeId, period: form.period, rating: Number(form.rating || 3), notes: form.reviewNotes,
        }).then(() => 'Review saved.'), load)}>Add review</button>
      </div>
      {reviews.map(r => <Row key={r.id} main={`${r.employee_name} · ${r.period}`}
        sub={`${r.rating}/5 by ${r.reviewer_name || '—'}${r.notes ? ` · ${r.notes}` : ''}`} />)}
    </Section>
  </div>;
}

/* ---------------- Documents, e-sign & wiki (24) ---------------- */
export function Documents({ req, token, refresh, t = x => x }) {
  const { msg, setMsg, form, set, post, act } = useOps(req, refresh);
  const [folders, setFolders] = useState([]), [docs, setDocs] = useState([]),
    [pages, setPages] = useState([]), [page, setPage] = useState(null), [sigs, setSigs] = useState([]), [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    const [f, d, w, s] = await Promise.all([
      req('/api/documents/folders').catch(() => ({})), req('/api/documents').catch(() => ({})),
      req('/api/wiki').catch(() => ({})), req('/api/signatures').catch(() => ({}))]);
    setFolders(f.folders || []); setDocs(d.documents || []); setPages(w.pages || []); setSigs(s.signatures || []); setLoaded(true);
  }, [req]);
  useEffect(() => { load(); }, [load]);
  function pickFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 512 * 1024) { setMsg('File is larger than 512 KB.'); return; }
    const reader = new FileReader();
    reader.onload = () => { set('dataUrl', reader.result); set('docName', form.docName || file.name); setMsg(`Ready to upload ${file.name}.`); };
    reader.readAsDataURL(file);
  }
  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title={t('Documents')} sub="Company folders and files (PDF/image/text up to 512 KB) or links.">
      <div className="ops-form">
        <input placeholder="New folder name" aria-label="New folder name" value={form.folderName || ''} onChange={e => set('folderName', e.target.value)} />
        <button className="row-action" onClick={() => act('Add folder', () => post('/api/documents/folders', { name: form.folderName }).then(() => 'Folder added.'), load)}>Add folder</button>
      </div>
      <div className="ops-form">
        <input placeholder="Document name" aria-label="Document name" value={form.docName || ''} onChange={e => set('docName', e.target.value)} />
        <select value={form.folderId || ''} onChange={e => set('folderId', e.target.value)} aria-label="No folder">
          <option value="">No folder</option>{folders.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select>
        <input type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,.txt,.csv" onChange={pickFile} aria-label="Choose a file to upload" />
        <input placeholder="…or paste a link" aria-label="or paste a link" value={form.docUrl || ''} onChange={e => set('docUrl', e.target.value)} />
        <button className="primary-action" onClick={() => act('Add document', () => post('/api/documents', {
          name: form.docName, folderId: form.folderId || null,
          ...(form.dataUrl ? { dataUrl: form.dataUrl } : { url: form.docUrl }),
        }).then(() => { set('dataUrl', ''); return 'Document added.'; }), load)}>{t('Add document')}</button>
      </div>
      {!loaded && <Skeleton label="Loading documents" />}
      {docs.map(d => <Row key={d.id} main={d.name}
        sub={`${d.folder_name || 'No folder'} · ${d.kind}${d.size_bytes ? ` · ${Math.round(d.size_bytes / 1024)} KB` : ''}`}
        actions={<span>
          {d.kind === 'file'
            ? <button className="row-action" onClick={() => downloadAuthed(token, `/api/documents/${d.id}/download`, d.name)}>Download</button>
            : /^https?:\/\//i.test(d.url || '')
              ? <a className="row-action" href={d.url} target="_blank" rel="noreferrer">Open</a>
              : <span className="row-action" aria-disabled="true" title="Link blocked: only http(s) links can be opened">Link blocked</span>}
          <button className="row-action" onClick={() => act('Delete document', () => req(`/api/documents/${d.id}`, { method: 'DELETE' }).then(() => 'Document deleted.'), load)}>Delete</button>
        </span>} />)}
    </Section>
    <Section title={t('E-signatures')} sub="Send a document for signing with a secure expiring link.">
      <div className="ops-form">
        <input placeholder="Title (e.g. Service agreement)" aria-label="Title (e.g. Service agreement)" value={form.signTitle || ''} onChange={e => set('signTitle', e.target.value)} />
        <select value={form.signDocId || ''} onChange={e => set('signDocId', e.target.value)} aria-label="No document attached">
          <option value="">No document attached</option>{docs.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select>
        <input placeholder="Signer name" aria-label="Signer name" value={form.signerName || ''} onChange={e => set('signerName', e.target.value)} />
        <input placeholder="Signer email" aria-label="Signer email" value={form.signerEmail || ''} onChange={e => set('signerEmail', e.target.value)} />
        <button className="primary-action" onClick={() => act('Request signature', async () => {
          const r = await post('/api/signatures', { title: form.signTitle, documentId: form.signDocId || null, signerName: form.signerName, signerEmail: form.signerEmail });
          const url = window.location.origin + r.signUrl;
          try { await navigator.clipboard.writeText(url); return 'Signing link copied — share it with the signer.'; }
          catch { return `Signing link: ${url}`; }
        }, load)}>Request signature</button>
      </div>
      {sigs.map(s => <Row key={s.id} main={s.title}
        sub={`${s.document_name || 'No document'} · ${label(s.status)}${s.signed_name ? ` · signed by ${s.signed_name}` : ''} · expires ${String(s.expires_at).slice(0, 10)}`} />)}
    </Section>
    <Section title={t('Company wiki')} sub="Searchable SOPs and guides. Markdown-lite: # headings, - lists, **bold**.">
      <div className="ops-form">
        <input placeholder="Search wiki…" aria-label="Search wiki" value={form.wikiQ || ''} onChange={e => set('wikiQ', e.target.value)} />
        <button className="row-action" onClick={() => act('Search', async () => {
          const d = await req(`/api/wiki?q=${encodeURIComponent(form.wikiQ || '')}`); setPages(d.pages || []); return `${(d.pages || []).length} page(s).`;
        })}>Search</button>
      </div>
      <div className="ops-form">
        <input placeholder="Page title" aria-label="Page title" value={form.wikiTitle || ''} onChange={e => set('wikiTitle', e.target.value)} />
        <textarea placeholder="Page content…" aria-label="Page content" rows={4} value={form.wikiBody || ''} onChange={e => set('wikiBody', e.target.value)} />
        <button className="primary-action" onClick={() => act('Save page', () => post('/api/wiki', { title: form.wikiTitle, body: form.wikiBody }).then(() => 'Wiki page saved.'), load)}>Save page</button>
      </div>
      {pages.map(p => <Row key={p.id} main={p.title} sub={p.excerpt}
        actions={<button className="row-action" onClick={() => act('Open page', async () => {
          const d = await req(`/api/wiki/${p.slug}`); setPage(d.page); set('wikiTitle', d.page.title); set('wikiBody', d.page.body); return d.page.title;
        })}>Open</button>} />)}
      {page && <div className="wiki-body">{renderMarkdownLite(page.body)}</div>}
    </Section>
  </div>;
}
function renderMarkdownLite(body) {
  return String(body || '').split('\n').map((line, i) => {
    const bold = s => s.split(/\*\*(.+?)\*\*/g).map((part, j) => j % 2 ? <b key={j}>{part}</b> : part);
    if (line.startsWith('## ')) return <h4 key={i}>{bold(line.slice(3))}</h4>;
    if (line.startsWith('# ')) return <h3 key={i}>{bold(line.slice(2))}</h3>;
    if (line.startsWith('- ')) return <li key={i}>{bold(line.slice(2))}</li>;
    return line.trim() ? <p key={i}>{bold(line)}</p> : null;
  });
}

/* Storefront manager lives in Storefronts.jsx (Phase K). */

/* ---------------- Approvals & permissions (26) ---------------- */
const RULE_ENTITIES = [
  ['quote_discount', 'Quote discount % above'], ['purchase_order', 'Purchase order amount above'],
  ['expense', 'Expense amount above'], ['payroll', 'Payroll run total above'],
];
export function Approvals({ req, money, user, refresh, t = x => x, hidePermissions = false }) {
  const { msg, form, set, post, put, act } = useOps(req, refresh);
  const [rules, setRules] = useState([]), [inbox, setInbox] = useState([]), [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    const [r, a] = await Promise.all([req('/api/approvals/rules').catch(() => ({})), req('/api/approvals').catch(() => ({}))]);
    setRules(r.rules || []); setInbox(a.approvals || []); setLoaded(true);
    for (const rule of r.rules || []) { set(`thr-${rule.entity}`, rule.threshold); set(`role-${rule.entity}`, rule.approver_role); set(`on-${rule.entity}`, Number(rule.enabled) === 1); }
  }, [req]);
  useEffect(() => { load(); }, [load]);
  const canEditRules = ['owner', 'admin'].includes(user.role);
  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title={t('Approval rules')} sub="Above the threshold, the action pauses until an approver decides. Amounts are in your currency; discount is a percent.">
      {RULE_ENTITIES.map(([entity, text]) => <div className="ops-form" key={entity}>
        <label><input type="checkbox" disabled={!canEditRules} checked={!!form[`on-${entity}`]}
          onChange={e => set(`on-${entity}`, e.target.checked)} /> {text}</label>
        <input type="number" disabled={!canEditRules} placeholder="Threshold" aria-label="Threshold" value={form[`thr-${entity}`] ?? ''}
          onChange={e => { set(`thr-${entity}`, e.target.value); if (e.target.value !== '' && Number(e.target.value) >= 0) set(`on-${entity}`, true); }} />
        {rules.some(r => r.entity === entity && Number(r.enabled) === 1) && <span>Saved and active</span>}
        <select disabled={!canEditRules} value={form[`role-${entity}`] || 'manager'} onChange={e => set(`role-${entity}`, e.target.value)}>
          {['manager', 'accountant', 'admin', 'owner'].map(r => <option key={r} value={r}>{r}</option>)}</select>
      </div>)}
      {canEditRules && <button className="primary-action" onClick={() => act('Save rules', () => put('/api/approvals/rules', {
        rules: RULE_ENTITIES.map(([entity]) => ({ entity, threshold: Number(form[`thr-${entity}`] || 0),
          approverRole: form[`role-${entity}`] || 'manager', enabled: !!form[`on-${entity}`] })),
      }).then(r => `Approval rules saved: ${(r.rules || []).filter(x => Number(x.enabled) === 1).length} active rule(s). They apply from now on.`), load)}>Save rules</button>}
    </Section>
    <Section title={t('Approval inbox')} sub="Pending requests. You cannot approve your own request (owner excepted).">
      {inbox.map(a => <Row key={a.id} main={`${label(a.kind)} · ${label(a.status)}`}
        sub={`Requested by ${a.requested_by_name || '—'} · ${String(a.created_at).slice(0, 10)}${a.decision_note ? ` · ${a.decision_note}` : ''}`}
        value={a.amount ? money(a.amount) : undefined}
        actions={a.status === 'pending' && <span>
          <button className="row-action" onClick={() => act('Approve', () => post(`/api/approvals/${a.id}/decision`, { decision: 'approved' }).then(() => 'Approved. The requester can retry the action.'), load)}>Approve</button>
          <button className="row-action" onClick={() => act('Reject', () => post(`/api/approvals/${a.id}/decision`, { decision: 'rejected' }).then(() => 'Rejected.'), load)}>Reject</button>
        </span>} />)}
      {!loaded ? <Skeleton label="Loading approval requests" /> : !inbox.length && <p className="ops-empty">No approval requests yet.</p>}
    </Section>
    {!hidePermissions && <PermissionsMatrix req={req} canEdit={canEditRules} t={t} />}
  </div>;
}
export function PermissionsMatrix({ req, canEdit, t = x => x }) {
  const [matrix, setMatrix] = useState([]), [msg, setMsg] = useState(''), [role, setRole] = useState('sales');
  useEffect(() => { if (canEdit) req('/api/permissions').then(d => setMatrix(d.matrix || [])).catch(() => {}); }, [req, canEdit]);
  if (!canEdit || !matrix.length) return null;
  const roles = [...new Set(matrix.map(m => m.role))];
  const rows = matrix.filter(m => m.role === role);
  const flip = (moduleKey, field) => setMatrix(matrix.map(m =>
    m.role === role && m.moduleKey === moduleKey ? { ...m, [field]: !m[field], ...(field === 'view' && m.view ? { edit: false } : {}), ...(field === 'edit' && !m.edit ? { view: true } : {}) } : m));
  const sees = rows.filter(m => m.view).map(m => label(m.moduleKey));
  return <Section title={t('Role permissions')} sub="Each employee sees only the modules their role needs. Pick a role, tick View/Edit per module — changes apply on their next refresh. Owners/admins always see everything; Settings, team and integrations stay owner/admin-only.">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <div className="ops-form">
      <label>Role <select value={role} onChange={e => setRole(e.target.value)}>
        {roles.map(r => <option key={r} value={r}>{label(r)}</option>)}</select></label>
    </div>
    <p className="ops-empty"><b>What {label(role)} sees:</b> {sees.length ? sees.join(' · ') : 'nothing yet — tick View below.'}</p>
    <div className="perm-table">
      {rows.map(m => <div className="perm-row" key={m.moduleKey}><span>{label(m.moduleKey)}{m.moduleKey === 'integrations' ? ' (owner/admin only)' : ''}</span>
        <span className="perm-cell">
          <label><input type="checkbox" disabled={m.moduleKey === 'integrations'} checked={!!m.view} onChange={() => flip(m.moduleKey, 'view')} /> view</label>
          <label><input type="checkbox" disabled={m.moduleKey === 'integrations' || !m.view} checked={!!m.edit} onChange={() => flip(m.moduleKey, 'edit')} /> edit</label>
        </span></div>)}
    </div>
    <button className="primary-action" onClick={async () => {
      try { await req('/api/permissions', { method: 'PUT', body: JSON.stringify({ matrix }) }); setMsg('Permissions saved. Staff see the change on next refresh.'); }
      catch (e) { setMsg(e.message); }
    }}>Save permissions</button>
  </Section>;
}

/* ---------------- Integrations ---------------- */
// Phase D: each company connects its OWN WhatsApp number, email address and
// SMS sender with its own provider credentials. Secrets are write-only here:
// the API returns masked hints, blank fields keep the saved value.
export function Integrations({ req, refresh, t = x => x }) {
  const { msg, setMsg, form, set, post, put, act } = useOps(req, refresh);
  const [info, setInfo] = useState(null);
  const load = useCallback(async () => {
    const d = await req('/api/integrations').catch(() => null);
    setInfo(d);
    if (d) for (const [k, v] of Object.entries(d.config)) set(k, v);
  }, [req]);
  useEffect(() => { load(); }, [load]);
  const cred = info?.credentials || null;
  const secretField = (key, status, placeholder) => (
    <input type="password" autoComplete="new-password" value={form[key] || ''}
      placeholder={status?.set ? `${placeholder} — saved ${status.hint}, leave blank to keep` : placeholder}
      onChange={e => set(key, e.target.value)} />);
  const sourceLabel = s => s === 'company' ? 'Using your company credentials'
    : s === 'env' ? 'Using shared server credentials (add your own to send as your company)'
    : 'Not connected yet';
  const statusLine = (labelText, status) => status?.needsReentry
    ? `${labelText}: saved value can no longer be decrypted — please re-enter it.`
    : `${labelText}: ${status?.set ? `saved (${status.hint})` : 'not set'}`;
  const save = () => act('Save integrations', () => put('/api/integrations', {
    whatsappNumber: form.whatsappNumber, whatsappPhoneNumberId: form.whatsappPhoneNumberId,
    whatsappTemplateName: form.whatsappTemplateName, whatsappTemplateLanguage: form.whatsappTemplateLanguage,
    whatsappAccessToken: form.whatsappAccessToken || undefined,
    whatsappVerifyToken: form.whatsappVerifyToken || undefined,
    whatsappAppSecret: form.whatsappAppSecret || undefined,
    emailFrom: form.emailFrom, emailFromName: form.emailFromName, emailApiUrl: form.emailApiUrl,
    emailApiKey: form.emailApiKey || undefined,
    smsSender: form.smsSender, smsApiUrl: form.smsApiUrl,
    smsApiKey: form.smsApiKey || undefined,
  }).then(() => {
    for (const k of ['whatsappAccessToken', 'whatsappVerifyToken', 'whatsappAppSecret', 'emailApiKey', 'smsApiKey']) set(k, '');
    return 'Integration settings saved. Secret keys are encrypted and never shown again.';
  }), load);
  const test = channel => act(`Test ${channel}`, () => post(`/api/integrations/${channel}/test`,
    { recipient: form[`test_${channel}`] || undefined }).then(r => r.message), load);
  const clear = channel => act(`Remove ${channel} credentials`, () =>
    req(`/api/integrations/${channel}/credentials`, { method: 'DELETE' })
      .then(() => `${channel} credentials removed. Your number/from/sender stay saved.`), load);
  const channelActions = channel => <>
    <input placeholder={channel === 'email' ? 'Test recipient email (optional)' : 'Test recipient number (optional)'}
      value={form[`test_${channel}`] || ''} onChange={e => set(`test_${channel}`, e.target.value)} />
    <button className="row-action" onClick={() => test(channel)}>{t('Test connection')}</button>
    <button className="row-action" onClick={() => clear(channel)}>{t('Remove saved keys')}</button>
  </>;
  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title={t('Integrations')}
      sub="Connect your own WhatsApp number, email address and SMS sender. Only owners/admins can change these. Keys are encrypted, shown only as ••••last4, and a blank key field keeps the saved value.">
      <Row main={t('Your WhatsApp number')} sub={cred ? sourceLabel(cred.whatsapp.source) : ''} />
      <p className="modal-note">You need your own Meta WhatsApp Business account: create an app at developers.facebook.com,
        add your business number, then paste its Phone number ID and a permanent access token here. Choose any verify
        token and enter the same one in Meta when registering the webhook
        {' '}<code>{`${typeof window !== 'undefined' ? window.location.origin : ''}/api/webhooks/whatsapp`}</code>. The app secret lets us verify
        incoming messages really came from Meta — without it, incoming replies are rejected (fail-closed) and never reach your Inbox.
        Free-form text only delivers inside Meta's 24-hour customer-service window; to message customers outside it, create a
        Meta-approved template with one body variable {'{{1}}'} and enter its name + language below — sends then use that template.</p>
      <div className="ops-form">
        <input placeholder="WhatsApp number (+966…)" aria-label="WhatsApp number (+966)" value={form.whatsappNumber || ''} onChange={e => set('whatsappNumber', e.target.value)} />
        <input placeholder="WhatsApp phone number ID (Meta)" aria-label="WhatsApp phone number ID (Meta)" value={form.whatsappPhoneNumberId || ''} onChange={e => set('whatsappPhoneNumberId', e.target.value)} />
        <input placeholder="Approved template name (optional, e.g. invoice_reminder)" aria-label="Approved WhatsApp template name" value={form.whatsappTemplateName || ''} onChange={e => set('whatsappTemplateName', e.target.value)} />
        <input placeholder="Template language (e.g. en_US, ar, ur)" aria-label="WhatsApp template language" value={form.whatsappTemplateLanguage || ''} onChange={e => set('whatsappTemplateLanguage', e.target.value)} />
        {secretField('whatsappAccessToken', cred?.whatsapp.accessToken, 'WhatsApp access token')}
        {secretField('whatsappVerifyToken', cred?.whatsapp.verifyToken, 'Webhook verify token (you choose it)')}
        {secretField('whatsappAppSecret', cred?.whatsapp.appSecret, 'App secret (needed for incoming replies)')}
        {channelActions('whatsapp')}
      </div>
      {cred && <p className="modal-note">{statusLine('Access token', cred.whatsapp.accessToken)} · {statusLine('Verify token', cred.whatsapp.verifyToken)} · {statusLine('App secret', cred.whatsapp.appSecret)}</p>}
      <Row main={t('Your email address')} sub={cred ? sourceLabel(cred.email.source) : ''} />
      <p className="modal-note">Use your own email provider (for example Resend, SendGrid or Mailgun): verify your
        company domain with them first (SPF/DKIM records in your DNS — the provider shows you exactly what to add),
        then paste the provider API URL and API key here. Resend, SendGrid and Mailgun URLs are auto-detected and use each
        provider's own format; any other URL must accept the generic contract: POST JSON {'{from, fromName, to, subject, text}'}
        with Authorization: Bearer API key, replying 2xx JSON {'{id}'}. Invoices and reminders then send from your own address.</p>
      <div className="ops-form">
        <input placeholder="Email from address (billing@yourcompany.com)" aria-label="Email from address (billing@yourcompany.com)" value={form.emailFrom || ''} onChange={e => set('emailFrom', e.target.value)} />
        <input placeholder="Email from name (your company)" aria-label="Email from name (your company)" value={form.emailFromName || ''} onChange={e => set('emailFromName', e.target.value)} />
        <input placeholder="Provider API URL (https://…)" aria-label="Provider API URL (https://)" value={form.emailApiUrl || ''} onChange={e => set('emailApiUrl', e.target.value)} />
        {secretField('emailApiKey', cred?.email.apiKey, 'Email provider API key')}
        {channelActions('email')}
      </div>
      {cred && <p className="modal-note">{statusLine('API key', cred.email.apiKey)}</p>}
      <Row main={t('Your SMS sender')} sub={cred ? sourceLabel(cred.sms.source) : ''} />
      <p className="modal-note">Use your own SMS provider account: get your sender ID / number approved by the
        provider (and your telecom regulator where required), then paste the provider API URL, API key and the
        approved sender ID here. A Twilio Messages URL is auto-detected (save the key as AccountSID:AuthToken); any other URL
        must accept the generic contract: POST JSON {'{from, to, text}'} with Authorization: Bearer API key, replying 2xx JSON {'{id}'}.
        Messages then show your company name/number, billed to your provider account.</p>
      <div className="ops-form">
        <input placeholder="SMS sender ID / number" aria-label="SMS sender ID / number" value={form.smsSender || ''} onChange={e => set('smsSender', e.target.value)} />
        <input placeholder="Provider API URL (https://…)" aria-label="Provider API URL (https://)" value={form.smsApiUrl || ''} onChange={e => set('smsApiUrl', e.target.value)} />
        {secretField('smsApiKey', cred?.sms.apiKey, 'SMS provider API key')}
        {channelActions('sms')}
      </div>
      {cred && <p className="modal-note">{statusLine('API key', cred.sms.apiKey)}
        {cred.credentialsUpdatedAt ? ` · Credentials last updated ${cred.credentialsUpdatedAt}` : ''}</p>}
      <div className="ops-form">
        <button className="primary-action" onClick={save}>Save</button>
        <button className="row-action" onClick={() => act('Process queue', () => post('/api/integrations/process-queue', { force: true })
          .then(r => `Queue: ${r.sent} sent, ${r.retried || 0} retry scheduled, ${r.deadLetter || 0} dead-lettered, ${r.optedOut || 0} opted out (not sent), ${r.pending} still pending.`), load)}>Process delivery queue</button>
        <button className="row-action" onClick={() => act('Requeue failed', () => post('/api/integrations/queue/requeue-failed')
          .then(r => r.requeued ? `${r.requeued} failed message(s) requeued — process the queue to send them.` : 'No failed messages to requeue.'), load)}>Requeue failed messages</button>
      </div>
      {info?.readiness && <>
        <Row main="Setup readiness" sub="What is still needed before each channel can really send. Queued messages are not sent until their channel is ready." />
        {[['whatsapp', 'WhatsApp (sending)'], ['whatsappWebhook', 'WhatsApp webhook (incoming replies)'], ['email', 'Email'], ['sms', 'SMS'], ['cron', 'Automatic daily tasks (cron)'], ['encryption', 'Credential encryption']].map(([key, name]) => {
          const r = info.readiness[key];
          if (!r) return null;
          const warn = (r.warnings || []).length ? ` Warning: ${r.warnings.join('; ')}.` : '';
          const last = key === 'cron' && r.lastRun ? ` Last run ${r.lastRun.started_at} (${r.lastRun.status}).` : '';
          return <Row key={key} main={`${r.ready ? '✓' : '⚠'} ${name}`}
            sub={r.ready ? `Ready.${warn}${last}` : `Still needed: ${(r.blockers?.length ? r.blockers : r.missing).join('; ')}.${warn}${last}`} />;
        })}
      </>}
      <Row main="Automatic daily tasks" sub={!info?.providers?.cron?.configured
        ? 'Warning: automatic daily tasks are not switched on (CRON_SECRET is not set on the server). Billing, reminders and renewals may not run automatically — use Process delivery queue / manual runs meanwhile.'
        : info?.readiness?.cron?.stale
          ? 'Warning: CRON_SECRET is set but no recent daily run is recorded — the scheduler may not be calling in. Billing, reminders and delivery may be stale; use Process delivery queue / manual runs meanwhile.'
          : 'Switched on and running: daily billing, reminders, renewals and message delivery run automatically. Failed sends retry with backoff, then dead-letter for requeue above.'} />
      {(info?.queue || []).map((q, i) => <Row key={i}
        main={`${q.channel} · ${q.status === 'pending_provider' ? 'queued — not sent yet (waiting for provider)' : q.status === 'sent' ? 'sent to provider (delivery receipt not tracked)' : label(q.status)}`}
        value={String(q.n)} />)}
    </Section>
  </div>;
}

/* ---------------- Public pages: store, portal, signing ---------------- */
const publicFetch = async (path, options = {}) => {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Something went wrong.');
  return d;
};
const moneyFmt = (centsValue, code) => { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: code || 'SAR' }).format((Number(centsValue) || 0) / 100); } catch { return `${code || ''} ${((Number(centsValue) || 0) / 100).toFixed(2)}`; } };

export function PortalPublic({ token }) {
  const [data, setData] = useState(null), [error, setError] = useState(''), [msg, setMsg] = useState(''), [form, setForm] = useState({});
  const load = useCallback(() => publicFetch(`/api/portal/${encodeURIComponent(token)}`)
    .then(setData).catch(e => setError(e.message)), [token]);
  useEffect(() => { load(); }, [load]);
  if (error) return <main className="public-shell"><h1>Portal link unavailable</h1><p>{error}</p></main>;
  if (!data) return <main className="public-shell"><p>Loading your portal…</p></main>;
  const { portal } = data;
  return <main className="public-shell" style={{ '--brand': portal.primaryColor }}>
    <header className="public-head">
      {portal.logoDataUrl && <img src={portal.logoDataUrl} alt="" className="public-logo" />}
      <div><h1>{portal.companyName}</h1><p>Customer portal · {portal.customerName}</p></div>
    </header>
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title="Your invoices" sub="Pay online (full or part) or download a PDF copy of any invoice.">
      {data.invoices.map(i => <div key={i.id}>
        <Row main={`${i.number} · ${label(i.status)}`}
          sub={`Total ${moneyFmt(i.total, i.currency)} · Paid ${moneyFmt(i.paymentSummary?.paidSoFar ?? i.paid, i.currency)} · ${Number(i.paymentSummary?.pending ?? Math.max(0, i.total - i.paid - (i.credited || 0))) > 0 ? `Pending ${moneyFmt(i.paymentSummary?.pending ?? Math.max(0, i.total - i.paid - (i.credited || 0)), i.currency)}` : 'Paid in full'} · VAT (${(Number(i.tax_rate_bps || 0) / 100).toFixed(2).replace(/\.00$/, '')}%) / ضريبة القيمة المضافة ${moneyFmt(i.tax, i.currency)}${i.due_date ? ` · due ${i.due_date}` : ''}${i.seller_vat_number ? ` · Seller VAT No. ${i.seller_vat_number}` : ''}`}
          value={moneyFmt(i.total, i.currency)}
          actions={<a className="row-action" href={`/api/portal/${encodeURIComponent(token)}/invoices/${i.id}/pdf`}>PDF</a>} />
        {i.zatca_qr_image && <div style={{ display: 'flex', gap: 16, alignItems: 'center', padding: '8px 0 8px' }}>
          <img src={i.zatca_qr_image} alt="ZATCA QR code" width="96" height="96" />
          <small>ZATCA QR code / رمز الاستجابة السريعة — scan to verify seller, VAT number, total and VAT amount.</small>
        </div>}
        {Number(i.paymentSummary?.pending ?? 0) > 0 && <PayNowBox onlinePayments={data.onlinePayments}
          pending={Number(i.paymentSummary.pending)} currency={i.currency}
          onPay={async body => (await publicFetch(`/api/portal/${encodeURIComponent(token)}/invoices/${i.id}/pay`,
            { method: 'POST', body: JSON.stringify(body) })).checkout} />}
      </div>)}
      {!data.invoices.length && <p className="ops-empty">No invoices yet.</p>}
    </Section>
    <Section title="Quotes, bookings & tickets" sub="Your recent records with this company.">
      {data.quotes.map(q => <Row key={q.id} main={`Quote ${q.number}`} sub={label(q.status)} value={moneyFmt(q.total, q.currency)} />)}
      {data.bookings.map(b => <Row key={b.id} main={b.resource_name} sub={`${String(b.start_at).slice(0, 10)} → ${String(b.end_at).slice(0, 10)} · ${label(b.status)}`} />)}
      {data.tickets.map(tk => <Row key={tk.id} main={`${tk.number} · ${tk.subject}`} sub={`${label(tk.priority)} · ${label(tk.status)}`} />)}
      <div className="ops-form">
        <input placeholder="New support ticket subject" aria-label="New support ticket subject" value={form.subject || ''} onChange={e => setForm({ ...form, subject: e.target.value })} />
        <input placeholder="Details" aria-label="Details" value={form.description || ''} onChange={e => setForm({ ...form, description: e.target.value })} />
        <button className="primary-action" onClick={async () => {
          try { const r = await publicFetch(`/api/portal/${encodeURIComponent(token)}/tickets`,
            { method: 'POST', body: JSON.stringify(form) }); setMsg(`Ticket ${r.ticket.number} created.`); load(); }
          catch (e) { setMsg(e.message); }
        }}>Raise ticket</button>
      </div>
    </Section>
  </main>;
}

export function SignPublic({ token }) {
  const [info, setInfo] = useState(null), [error, setError] = useState(''), [msg, setMsg] = useState(''), [name, setName] = useState('');
  const canvasRef = useRef(null), drawing = useRef(false);
  useEffect(() => { publicFetch(`/api/sign/${encodeURIComponent(token)}`)
    .then(d => { setInfo(d.signing); setName(d.signing.signer_name || ''); }).catch(e => setError(e.message)); }, [token]);
  function pos(e) { const r = canvasRef.current.getBoundingClientRect();
    const x = (e.touches?.[0]?.clientX ?? e.clientX) - r.left, y = (e.touches?.[0]?.clientY ?? e.clientY) - r.top;
    return [x * (canvasRef.current.width / r.width), y * (canvasRef.current.height / r.height)]; }
  function draw(e) { if (!drawing.current) return; const ctx = canvasRef.current.getContext('2d');
    const [x, y] = pos(e); ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.strokeStyle = '#243020'; ctx.lineTo(x, y); ctx.stroke(); }
  async function submit() {
    try {
      const r = await publicFetch(`/api/sign/${encodeURIComponent(token)}`, { method: 'POST', body: JSON.stringify({
        signedName: name, signatureDataUrl: canvasRef.current.toDataURL('image/png') }) });
      setMsg(`Signed. Thank you — recorded at ${new Date(r.signedAt).toLocaleString()}.`);
      setInfo({ ...info, status: 'signed', signed_name: name });
    } catch (e) { setMsg(e.message); }
  }
  if (error) return <main className="public-shell"><h1>Signing link unavailable</h1><p>{error}</p></main>;
  if (!info) return <main className="public-shell"><p>Loading…</p></main>;
  return <main className="public-shell">
    <header className="public-head"><div><h1>{info.title}</h1>
      <p>{info.company_name}{info.document_name ? ` · ${info.document_name}` : ''} · expires {String(info.expires_at).slice(0, 10)}</p></div></header>
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    {info.status === 'signed'
      ? <p>This document was signed by <b>{info.signed_name}</b>{info.signed_at ? ` at ${new Date(info.signed_at).toLocaleString()}` : ''}.</p>
      : info.status !== 'pending'
        ? <p>This signing request is {label(info.status)}.</p>
        : <section className="panel ops-panel">
            <h2>Sign here</h2>
            <p>Type your full name and draw your signature. This records your name, signature image and timestamp.</p>
            <div className="ops-form">
              <input placeholder="Your full name" aria-label="Your full name" value={name} onChange={e => setName(e.target.value)} />
            </div>
            <canvas ref={canvasRef} width={640} height={200} className="sign-canvas"
              onMouseDown={e => { drawing.current = true; const ctx = canvasRef.current.getContext('2d'); const [x, y] = pos(e); ctx.beginPath(); ctx.moveTo(x, y); }}
              onMouseMove={draw} onMouseUp={() => { drawing.current = false; }} onMouseLeave={() => { drawing.current = false; }}
              onTouchStart={e => { drawing.current = true; const ctx = canvasRef.current.getContext('2d'); const [x, y] = pos(e); ctx.beginPath(); ctx.moveTo(x, y); }}
              onTouchMove={e => { e.preventDefault(); draw(e); }} onTouchEnd={() => { drawing.current = false; }} />
            <div className="ops-form">
              <button className="row-action" onClick={() => canvasRef.current.getContext('2d').clearRect(0, 0, 640, 200)}>Clear</button>
              <button className="primary-action" disabled={!name.trim()} onClick={submit}>Sign document</button>
            </div>
          </section>}
  </main>;
}

// Phase J: single lazy entry for public pages (portal/e-sign).
// Public storefronts live in Storefronts.jsx (Phase K).
export function PublicPages({ portal, sign }) {
  if (portal) return <PortalPublic token={portal} />;
  if (sign) return <SignPublic token={sign} />;
  return null;
}
