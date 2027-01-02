import { useCallback, useEffect, useRef, useState } from 'react';
import { Archive, Download, RotateCcw, Trash2, Upload } from 'lucide-react';

/* Phase 1B: owner-only full backup + fresh-start reset + restore.
   Covers every company the signed-in user owns (server-enforced; companies
   they do not own are never touched and only counted as excluded).
   Preserved: companies, users/logins, memberships/roles, branches, company
   settings, module toggles, permissions, approval/automation/commission
   rules, integration/payment/ZATCA/HR settings + encrypted secrets, chart
   of accounts, warehouses, storefronts, shifts, leave types, rentable
   resources, equipment, document folders, wiki, biometric keys.
   Zeroed: all business/transactional data (contacts, products/stock,
   invoices/quotes/POS/payments, accounting, purchasing, expenses,
   contracts, campaigns, projects, helpdesk, employees/payroll, documents,
   notifications, invitations, tokens, ...). Audit log keeps only
   backup/reset/restore entries. See docs/backup-reset.md. */
export default function BackupResetPanel({ req, active }) {
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [resetPhrase, setResetPhrase] = useState('');
  const [override, setOverride] = useState(false);
  const [restorePhrase, setRestorePhrase] = useState('');
  const [restoreFile, setRestoreFile] = useState(null);
  const [done, setDone] = useState(false);
  const fileRef = useRef(null);
  const loadedRef = useRef(false);

  const load = useCallback(async () => {
    try { setPreview(await req('/api/backup/preview')); }
    catch (e) { setError(e.message || 'Could not load the backup preview.'); }
  }, [req]);

  useEffect(() => {
    if (active && !loadedRef.current) { loadedRef.current = true; load(); }
  }, [active, load]);

  async function run(kind, fn) {
    setBusy(kind); setError(''); setMsg('');
    try { await fn(); } catch (e) { setError(e.message || 'Something went wrong.'); }
    finally { setBusy(''); }
  }

  const downloadBackup = () => run('export', async () => {
    const data = await req('/api/backup/export', { method: 'POST', body: '{}' });
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `fieldnote-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setMsg(`Backup downloaded: ${data.manifest.totalRows} rows across ${data.manifest.companies.length} companies. Keep the file private — it holds all business data. Passwords and secret keys are not inside it.`);
    await load();
  });

  const doReset = () => run('reset', async () => {
    const d = await req('/api/backup/reset', {
      method: 'POST',
      body: JSON.stringify({ confirmPhrase: resetPhrase, overrideNoBackup: override }),
    });
    setResetPhrase(''); setOverride(false); setDone(true);
    setMsg(`Fresh start done: ${d.totalDeleted} business rows deleted across ${d.companies.length} companies. Companies, logins, roles, branches and settings are untouched. Reload the app to see the empty workspace.`);
    await load();
  });

  function pickRestoreFile(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (parsed?.manifest?.format !== 'fieldnote-backup') throw new Error('not a backup');
        setRestoreFile({ name: file.name, data: parsed });
        setError('');
      } catch { setError('That file is not a Fieldnote backup JSON.'); setRestoreFile(null); }
    };
    reader.onerror = () => setError('Could not read that file.');
    reader.readAsText(file);
  }

  const doRestore = () => run('restore', async () => {
    const d = await req('/api/backup/restore', {
      method: 'POST',
      body: JSON.stringify({ confirmPhrase: restorePhrase, backup: restoreFile.data }),
    });
    setRestorePhrase(''); setRestoreFile(null); setDone(true);
    const skipped = Object.values(d.skippedRows || {}).reduce((a, n) => a + n, 0);
    setMsg(`Restore done: ${d.totalInserted} business rows restored${skipped ? `, ${skipped} rows skipped (missing company/reference)` : ''}. Logins, settings and secret keys stayed as they are now; old invitation/portal/payment links stay revoked. Reload the app.`);
    await load();
  });

  if (!preview) return <p className="settings-card-note">{error || 'Loading backup preview…'}</p>;
  const resetReady = resetPhrase.trim() === preview.resetPhrase && (preview.backupFresh || override) && !busy;
  const restoreReady = restoreFile && restorePhrase.trim() === preview.restorePhrase && !busy;

  return <div>
    <p className="settings-card-note">
      Owner-only. Covers every company you own: <b>{preview.companies.map(c => c.name).join(', ') || 'none'}</b>.
      {preview.excludedCompanyCount > 0 && <> {preview.excludedCompanyCount} company(ies) you do not own will <b>not</b> be exported, reset or restored.</>}
      {preview.archivedCompanyCount > 0 && <> {preview.archivedCompanyCount} archived company(ies) ({preview.archivedCompanies.map(c => c.name).join(', ')}) are hidden here and excluded by default — unarchive from Companies &amp; branches to include them.</>}
    </p>
    <p className="settings-card-note">
      <b>Kept:</b> companies, users &amp; logins, memberships/roles, branches, company settings, module
      toggles, permissions, approval/automation/commission rules, WhatsApp/email/payment/ZATCA/HR settings
      (including saved secret keys), chart of accounts, warehouses, storefronts, shifts, leave types,
      rentable resources, equipment, document folders, wiki pages, biometric keys.
    </p>
    <p className="settings-card-note">
      <b>Zeroed by reset:</b> contacts, products &amp; stock, quotes, invoices, POS, payments, accounting
      journals/periods/budgets, purchasing &amp; supplier bills, expenses, contracts, recurring invoices,
      installments, commission events/payouts, campaigns, projects, helpdesk, employees, attendance,
      payroll, documents, signatures, portal/payment links, notifications, invitations and tokens
      ({preview.totalRowsToZero} rows right now). The audit log keeps only backup/reset/restore entries.
    </p>
    {preview.unclassifiedTables.length > 0 && (
      <p className="form-error">Warning: unclassified tables will NOT be reset or restored until classified: {preview.unclassifiedTables.join(', ')}</p>
    )}
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {done && <button type="button" className="quiet-action" onClick={() => window.location.reload()}><RotateCcw size={14} /> Reload app</button>}

    <h4 style={{ margin: '18px 0 6px' }}>1. Full backup (all your companies)</h4>
    <p className="settings-card-note">
      One JSON file with every table and a manifest (companies, row counts, export time, schema version).
      Password hashes, token hashes and encrypted secret keys are redacted — restore keeps your current
      logins and keys. {preview.lastBackupExportAt
        ? `Last backup: ${new Date(preview.lastBackupExportAt).toLocaleString()}${preview.backupFresh ? ' (fresh)' : ' (older than 60 minutes)'}.`
        : 'No backup exported yet.'}
    </p>
    <button type="button" className="primary-action" disabled={!!busy} onClick={downloadBackup}>
      <Download size={15} /> {busy === 'export' ? 'Preparing…' : 'Download full backup'}
    </button>

    <h4 style={{ margin: '22px 0 6px' }}>2. Fresh-start reset (zero all business data)</h4>
    <p className="settings-card-note">
      Requires a backup downloaded in the last 60 minutes, unless you override below.
      Type <code>{preview.resetPhrase}</code> exactly to enable the button. This cannot be undone except by restoring a backup.
    </p>
    <label className="work-field"><span>Confirm phrase</span>
      <input value={resetPhrase} onChange={e => setResetPhrase(e.target.value)} placeholder={preview.resetPhrase} autoComplete="off" />
    </label>
    {!preview.backupFresh && (
      <label className="settings-check">
        <input type="checkbox" checked={override} onChange={e => setOverride(e.target.checked)} />
        <span>I understand there is no fresh backup — reset anyway</span>
      </label>
    )}
    <button type="button" className="primary-action" style={{ background: '#9b3d2e' }}
      disabled={!resetReady} onClick={doReset}>
      <Trash2 size={15} /> {busy === 'reset' ? 'Resetting…' : 'Reset all business data'}
    </button>

    <h4 style={{ margin: '22px 0 6px' }}>3. Restore from backup</h4>
    <p className="settings-card-note">
      Replaces business data in your companies with the backup file (atomic: a failure changes nothing).
      Logins, settings, structure and secret keys stay as they are now. Large backups may exceed the
      hosting upload limit — if restore fails on size, keep the file safe and ask for help.
    </p>
    <button type="button" className="quiet-action" disabled={!!busy} onClick={() => fileRef.current?.click()}>
      <Upload size={14} /> Choose backup file
    </button>
    <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={pickRestoreFile} />
    {restoreFile && (
      <p className="settings-card-note">
        <Archive size={13} /> {restoreFile.name}: exported {restoreFile.data.manifest.exportedAt},
        {' '}{restoreFile.data.manifest.totalRows} rows, companies: {restoreFile.data.manifest.companies?.map(c => c.name).join(', ')}.
      </p>
    )}
    <label className="work-field"><span>Confirm phrase — type <code>{preview.restorePhrase}</code></span>
      <input value={restorePhrase} onChange={e => setRestorePhrase(e.target.value)} placeholder={preview.restorePhrase} autoComplete="off" />
    </label>
    <button type="button" className="primary-action" disabled={!restoreReady} onClick={doRestore}>
      <RotateCcw size={15} /> {busy === 'restore' ? 'Restoring…' : 'Restore backup'}
    </button>
  </div>;
}
