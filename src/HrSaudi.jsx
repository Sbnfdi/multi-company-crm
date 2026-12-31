import { useCallback, useEffect, useState } from 'react';

// Phase Q5 Saudi HR UI: GOSI/overtime settings + biometric API keys
// (Settings page), expiry banner/badges and CSV attendance import
// (Employees page). GOSI rates are configurable defaults, not legal advice.

export const expiryBadge = a => {
  if (!a) return '';
  const when = a.bucket === 'expired' ? `expired ${-a.daysLeft}d ago` : `${a.daysLeft}d left`;
  return `${a.docLabel} ${when}`;
};
export const expiryTone = bucket =>
  bucket === 'expired' || bucket === '7' ? '#b3261e' : bucket === '30' ? '#b26a00' : '#5f6368';

export function HrExpiryBanner({ alerts }) {
  if (!alerts?.length) return null;
  const urgent = alerts.filter(a => a.bucket === 'expired' || a.bucket === '7').length;
  return <div role="alert" style={{ border: `1px solid ${urgent ? '#b3261e' : '#b26a00'}`,
    borderRadius: 10, padding: '10px 14px', marginBottom: 14, background: urgent ? '#fdecea' : '#fff8e1' }}>
    <b>Document expiry alerts ({alerts.length})</b>
    <div style={{ fontSize: 13, marginTop: 4 }}>
      {alerts.slice(0, 8).map((a, i) => <span key={i} style={{ marginRight: 14, color: expiryTone(a.bucket) }}>
        {a.employeeName}{a.employeeCode ? ` (${a.employeeCode})` : ''}: {expiryBadge(a)} · {a.expiry}
      </span>)}
      {alerts.length > 8 && <span>and {alerts.length - 8} more…</span>}
    </div>
  </div>;
}

export function CsvAttendanceImport({ req, onDone }) {
  const [csv, setCsv] = useState(''), [preview, setPreview] = useState(null), [msg, setMsg] = useState('');
  const post = (path, body) => req(path, { method: 'POST', body: JSON.stringify(body) });
  async function act(label, fn) {
    try { const r = await fn(); setMsg(typeof r === 'string' ? r : `${label}: done`); }
    catch (e) { setMsg(`${label}: ${e?.message || 'failed'}`); }
  }
  return <div>
    <p className="ops-empty">Biometric CSV import — columns for employee code, timestamp and in/out
      (common device headers like badge/time/type are mapped automatically; preview shows the mapping and row errors first).</p>
    <textarea rows="5" style={{ width: '100%' }} placeholder={'employee_code,timestamp,direction\nEMP-0001,2026-12-01 08:00:00,in'}
      value={csv} onChange={e => { setCsv(e.target.value); setPreview(null); }} />
    <div className="ops-form">
      <input type="file" accept=".csv,text/csv" onChange={e => {
        const f = e.target.files?.[0]; if (!f) return;
        f.text().then(t => { setCsv(t); setPreview(null); });
      }} />
      <button className="row-action" disabled={!csv.trim()} onClick={() => act('CSV preview', async () => {
        const d = await post('/api/hr/attendance/import/preview', { csv }); setPreview(d);
        return `Mapping: code=${d.mapping.employeeCode}, time=${d.mapping.timestamp}, direction=${d.mapping.direction} · ${d.validRows}/${d.totalRows} rows valid.`;
      })}>Preview mapping</button>
      <button className="primary-action" disabled={!csv.trim()} onClick={() => act('CSV import', async () => {
        const d = await post('/api/hr/attendance/import', { csv });
        await onDone?.();
        return `Imported ${d.imported} punch(es), ${d.duplicates} duplicate(s) skipped, ${d.errors} error(s).`;
      })}>Import punches</button>
    </div>
    {preview?.errors?.length > 0 && <p className="ops-msg" role="status" aria-live="polite">
      Row errors: {preview.errors.slice(0, 8).map(e => `row ${e.row}: ${e.error}`).join(' · ')}</p>}
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
  </div>;
}

export function HrSaudiSettings({ req, user }) {
  const canEdit = ['owner', 'admin', 'hr'].includes(user?.role);
  const [form, setForm] = useState(null), [keys, setKeys] = useState([]),
    [msg, setMsg] = useState(''), [newKey, setNewKey] = useState(''), [keyName, setKeyName] = useState('');
  const load = useCallback(async () => {
    try {
      const d = await req('/api/hr/settings');
      setForm(d.settings); setKeys(d.biometricKeys || []);
    } catch { setForm(null); }
  }, [req]);
  useEffect(() => { load(); }, [load]);
  if (!form) return null;
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const pct = bps => (Number(bps || 0) / 100);
  const setPct = (k, v) => set(k, Math.round(Number(v || 0) * 100));
  async function act(label, fn) {
    try { const r = await fn(); setMsg(typeof r === 'string' ? r : `${label}: done`); await load(); }
    catch (e) { setMsg(`${label}: ${e?.message || 'failed'}`); }
  }
  const num = (label, value, onChange, step = '0.01') => <label className="work-field"><span>{label}</span>
    <input type="number" min="0" step={step} value={value} disabled={!canEdit}
      onChange={e => onChange(e.target.value)} /></label>;
  return <section className="panel ops-panel">
    <div className="panel-heading"><div><h2>Saudi HR &amp; payroll (GOSI)</h2>
      <p>Configurable defaults, not legal advice — confirm the current GOSI rates and wage cap for
        your company before running payroll. GOSI applies to basic + housing, capped.</p></div></div>
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <div className="ops-form">
      {num('GOSI Saudi — employee %', pct(form.gosiSaudiEmployeeBps), v => setPct('gosiSaudiEmployeeBps', v))}
      {num('GOSI Saudi — employer %', pct(form.gosiSaudiEmployerBps), v => setPct('gosiSaudiEmployerBps', v))}
      {num('GOSI non-Saudi — employee %', pct(form.gosiNonSaudiEmployeeBps), v => setPct('gosiNonSaudiEmployeeBps', v))}
      {num('GOSI non-Saudi — employer % (occupational hazards)', pct(form.gosiNonSaudiEmployerBps), v => setPct('gosiNonSaudiEmployerBps', v))}
      {num('GOSI wage cap (basic+housing, 0 = no cap)', Number(form.gosiCapCents || 0) / 100, v => set('gosiCapCents', Math.round(Number(v || 0) * 100)), '1')}
      {num('Overtime multiplier (x hourly rate)', form.overtimeMultiplier, v => set('overtimeMultiplier', Number(v || 0)), '0.05')}
      {num('Standard monthly hours (overtime hourly rate = basic / hours)', form.standardMonthlyHours, v => set('standardMonthlyHours', Number(v || 0)), '1')}
      {canEdit && <button className="primary-action" onClick={() => act('Saudi HR settings', async () => {
        await req('/api/hr/settings', { method: 'PUT', body: JSON.stringify(form) });
        return 'Saudi HR & payroll settings saved.';
      })}>Save GOSI settings</button>}
    </div>
    <h3 style={{ marginTop: 16 }}>Biometric attendance API keys</h3>
    <p className="ops-empty">Devices POST punches to <code>/api/biometric/punches</code> with header
      <code> x-api-key</code> and body <code>{'{"punches":[{"employeeCode":"EMP-0001","timestamp":"2026-12-01T08:00:00Z","direction":"in"}]}'}</code>.
      Keys are stored hashed and shown once.</p>
    {newKey && <p className="ops-msg" role="status" aria-live="polite">New key (copy now, shown once): <code>{newKey}</code></p>}
    {canEdit && <div className="ops-form">
      <input placeholder="Device name (e.g. Main gate)" value={keyName} onChange={e => setKeyName(e.target.value)} />
      <button className="row-action" onClick={() => act('Generate key', async () => {
        const d = await req('/api/hr/biometric-keys', { method: 'POST', body: JSON.stringify({ name: keyName || 'Biometric device' }) });
        setNewKey(d.key.apiKey); setKeyName('');
        return 'Biometric API key generated.';
      })}>Generate API key</button>
    </div>}
    {keys.map(k => <div className="record-row" key={k.id}>
      <span className="record-main"><b>{k.name}</b>
        <small>{k.hint} · {k.revokedAt ? `revoked ${String(k.revokedAt).slice(0, 10)}` : 'active'}
          {k.lastUsedAt ? ` · last used ${String(k.lastUsedAt).slice(0, 16)}` : ' · never used'}</small></span>
      {canEdit && !k.revokedAt && <button className="row-action" onClick={() => act('Revoke key', async () => {
        await req(`/api/hr/biometric-keys/${k.id}`, { method: 'DELETE' });
        return 'Biometric API key revoked.';
      })}>Revoke</button>}
    </div>)}
    {!keys.length && <p className="ops-empty">No biometric keys yet.</p>}
  </section>;
}
