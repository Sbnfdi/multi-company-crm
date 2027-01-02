import { useCallback, useEffect, useState } from 'react';
import { confirmDialog } from './ConfirmDialog.jsx';

// Phase Q8: ZATCA Phase 2 (Fatoora) Settings panel — per-company EGS
// onboarding (CSR -> portal OTP -> compliance CSID -> compliance checks ->
// production CSID), environment, auto-submit toggle, structured seller
// address, and the submission queue with manual retry. Until a production
// CSID is active the panel says plainly that invoices stay Phase 1.
const STATUS_LABEL = {
  not_started: 'Not started', csr_generated: 'CSR generated — enter the portal OTP',
  compliance: 'Compliance CSID issued — run compliance checks',
  compliance_passed: 'Compliance checks passed — request production CSID',
  active: 'Production CSID active', rejected: 'Last onboarding attempt rejected by ZATCA',
};
const DOC_STATUS = {
  not_submitted: 'Not submitted', pending: 'Pending (queued for retry)',
  cleared: 'Cleared by ZATCA', reported: 'Reported to ZATCA', rejected: 'Rejected by ZATCA',
};

export function ZatcaPhase2Settings({ req, user }) {
  const canEdit = ['owner', 'admin'].includes(user?.role);
  const [z, setZ] = useState(null), [docs, setDocs] = useState([]),
    [form, setForm] = useState({}), [otp, setOtp] = useState(''), [msg, setMsg] = useState(''), [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const [d, list] = await Promise.all([
        req('/api/zatca/settings'),
        req('/api/zatca/documents').catch(() => ({ documents: [] })),
      ]);
      setZ(d.zatca); setDocs(list.documents || []);
      setForm({
        environment: d.zatca.environment, enabled: d.zatca.enabled, autoSubmit: d.zatca.autoSubmit,
        invoiceTypes: d.zatca.invoiceTypes, organizationUnit: d.zatca.organizationUnit,
        commonName: d.zatca.commonName, street: d.zatca.street, buildingNumber: d.zatca.buildingNumber,
        district: d.zatca.district, city: d.zatca.city, postalCode: d.zatca.postalCode,
        countrySubentity: d.zatca.countrySubentity, industry: d.zatca.industry,
      });
    } catch { setZ(null); }
  }, [req]);
  useEffect(() => { if (canEdit) load(); }, [load, canEdit]);
  if (!canEdit || !z) return null;
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  async function act(label, fn) {
    setBusy(true);
    try {
      const r = await fn();
      setMsg(typeof r === 'string' ? r : `${label}: done`);
      await load();
    } catch (e) {
      if (e?.code === 'ZATCA_CONFIRM_RESET' || /Confirm the reset|invalidates|resets onboarding/.test(e?.message || '')) {
        if (await confirmDialog({ title: 'Reset ZATCA onboarding?', message: e.message, confirmLabel: 'Continue and reset', danger: true })) {
          try { await req('/api/zatca/settings', { method: 'PUT', body: JSON.stringify({ ...form, confirmReset: true }) }); setMsg(`${label}: done (onboarding reset)`); await load(); }
          catch (e2) { setMsg(`${label}: ${e2?.message || 'failed'}`); }
        } else setMsg(`${label}: cancelled — onboarding kept.`);
      } else setMsg(`${label}: ${e?.message || 'failed'}`);
    } finally { setBusy(false); }
  }
  const field = (key, label, placeholder) => (
    <label className="work-field"><span>{label}</span>
      <input value={form[key] || ''} onChange={e => set(key, e.target.value)} placeholder={placeholder || ''} />
    </label>
  );
  return <section className="panel ops-panel">
    <div className="panel-heading"><div><h2>ZATCA Phase 2 — Fatoora clearance &amp; reporting</h2>
      <p>{z.phaseLabel}</p>
      <p>Standard (B2B) invoices are <b>cleared</b> by ZATCA before they reach the buyer; simplified (B2C)
        invoices are <b>reported</b> within 24 hours. Each company onboards its own EGS unit: generate the CSR
        here, get a one-time password (OTP) from the Fatoora portal (fatoora.zatca.gov.sa → Onboard new
        solution unit — your VAT registration must be active), then compliance CSID → compliance checks →
        production CSID. Keys and CSID secrets are encrypted and shown masked only.</p></div></div>
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <p className="ops-empty">Status: <b>{STATUS_LABEL[z.csidStatus] || z.csidStatus}</b>
      {' · '}Environment: <b>{z.environment}</b> ({z.baseUrl})
      {z.productionCsidHint ? ` · Production CSID ${z.productionCsidHint}` : ''}
      {z.productionCsidExpiresAt ? ` · CSID expires ${z.productionCsidExpiresAt.slice(0, 10)}${z.csidExpired ? ' (EXPIRED — re-onboard)' : z.csidExpiringSoon ? ' (renew soon)' : ''}` : ''}
      {z.complianceCsidHint ? ` · Compliance CSID ${z.complianceCsidHint}` : ''}
      {z.baseUrlOverridden ? ' · API base URL overridden by server configuration (test/mock)' : ''}
      {` · Documents in chain (ICV): ${z.lastIcv}`}</p>
    {z.missingSetup.length > 0 && <p className="ops-msg" role="status" aria-live="polite">Still needed for live Phase 2: {z.missingSetup.join('; ')}.</p>}
    <ol className="ops-empty" style={{ paddingLeft: 16 }}>
      {z.onboardingSteps.map(s => <li key={s.key}>{s.done ? '✓' : '○'} {s.label}</li>)}
    </ol>

    <div className="ops-form">
      <label className="work-field"><span>Environment</span>
        <select value={form.environment} onChange={e => set('environment', e.target.value)}>
          <option value="sandbox">Sandbox (developer portal — testing, no legal effect)</option>
          <option value="production">Production (Fatoora core — live invoices)</option>
        </select></label>
      <label className="work-field"><span>Invoice types this unit issues</span>
        <select value={form.invoiceTypes} onChange={e => set('invoiceTypes', e.target.value)}>
          <option value="1100">Standard + simplified (1100)</option>
          <option value="1000">Standard B2B only (1000)</option>
          <option value="0100">Simplified B2C only (0100)</option>
        </select></label>
      <label className="work-field" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input type="checkbox" checked={!!form.enabled} onChange={e => set('enabled', e.target.checked)} />
        <span>Enable Phase 2 for this company (takes effect once the production CSID is active)</span></label>
      <label className="work-field" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input type="checkbox" checked={!!form.autoSubmit} onChange={e => set('autoSubmit', e.target.checked)} />
        <span>Auto-submit on invoice issue (otherwise submit manually from the queue below)</span></label>
      {field('organizationUnit', 'Branch / organisation unit (CSR)', 'e.g. Riyadh Branch')}
      {field('commonName', 'EGS common name (CSR)', 'e.g. Company EGS')}
      {field('industry', 'Industry / business category (CSR)', 'e.g. Retail')}
      {field('street', 'Seller street *', 'King Fahd Road')}
      {field('buildingNumber', 'Seller building number (4 digits) *', '1234')}
      {field('district', 'Seller district *', 'Al Olaya')}
      {field('city', 'Seller city *', 'Riyadh')}
      {field('postalCode', 'Seller postal code (5 digits) *', '12212')}
      {field('countrySubentity', 'Region (optional)', 'Riyadh')}
    </div>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
      <button className="row-action" disabled={busy} onClick={() => act('Save ZATCA settings', async () => {
        const d = await req('/api/zatca/settings', { method: 'PUT', body: JSON.stringify(form) });
        return d.warning || 'ZATCA settings saved.';
      })}>Save ZATCA settings</button>
      <button className="row-action" disabled={busy} onClick={() => act('Generate CSR', async () => {
        await req('/api/zatca/onboarding/csr', { method: 'POST', body: '{}' });
        return 'Key pair + CSR generated. Now get an OTP from the Fatoora portal and enter it below.';
      })}>1. Generate key pair + CSR</button>
      <button className="row-action" disabled={busy} onClick={async () => {
        if (await confirmDialog({ title: 'Generate a NEW key pair?', message: 'This replaces the EGS identity and clears existing CSIDs and the hash chain.', confirmLabel: 'Generate new key pair', danger: true }))
          act('Regenerate key pair', () => req('/api/zatca/onboarding/csr', { method: 'POST', body: JSON.stringify({ regenerate: true }) }));
      }}>Regenerate key pair</button>
    </div>
    {z.csrPem && <details style={{ marginTop: 8 }}><summary>CSR (public — safe to share with ZATCA/support)</summary>
      <textarea readOnly rows={6} value={z.csrPem} style={{ width: '100%' }} /></details>}
    <div className="ops-form" style={{ marginTop: 8 }}>
      <label className="work-field"><span>2. Fatoora portal OTP (valid 1 hour, never stored)</span>
        <input value={otp} onChange={e => setOtp(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))} placeholder="6-digit OTP from fatoora.zatca.gov.sa" autoComplete="one-time-code" inputMode="numeric" /></label>
    </div>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
      <button className="row-action" disabled={busy || !otp} onClick={() => act('Compliance CSID', async () => {
        await req('/api/zatca/onboarding/compliance-csid', { method: 'POST', body: JSON.stringify({ otp }) });
        setOtp(''); return 'Compliance CSID issued. Run the compliance checks next.';
      })}>Request compliance CSID</button>
      <button className="row-action" disabled={busy} onClick={() => act('Compliance checks', async () => {
        const d = await req('/api/zatca/onboarding/compliance-checks', { method: 'POST', body: '{}' });
        const passed = d.results.filter(r => r.status === 'pass').length;
        return `Compliance checks: ${passed}/${d.results.length} passed${passed === d.results.length ? ' — request the production CSID.' : ' — fix the errors below and re-run.'}`;
      })}>3. Run compliance checks</button>
      <button className="row-action" disabled={busy} onClick={() => act('Production CSID', async () => {
        await req('/api/zatca/onboarding/production-csid', { method: 'POST', body: '{}' });
        return 'Production CSID active — Phase 2 is live for this company.';
      })}>4. Request production CSID</button>
      <button className="row-action" disabled={busy} onClick={async () => {
        if (await confirmDialog({ title: 'Reset ZATCA onboarding?', message: 'Key pair, CSIDs and hash chain are cleared; submitted document history is kept.', confirmLabel: 'Reset onboarding', danger: true }))
          act('Reset onboarding', () => req('/api/zatca/onboarding/reset', { method: 'POST', body: JSON.stringify({ confirm: true }) }));
      }}>Reset onboarding</button>
    </div>
    {z.complianceResults.length > 0 && <div style={{ marginTop: 8 }}>
      <h3>Compliance check results</h3>
      {z.complianceResults.map((r, i) => <p className="ops-empty" key={i}>
        {r.status === 'pass' ? '✓' : '✗'} {r.subtype} {r.documentType.replace('_', ' ')}
        {r.errors?.length ? ` — ${r.errors.join('; ')}` : ''}
        {r.warnings?.length ? ` (warnings: ${r.warnings.join('; ')})` : ''}</p>)}
    </div>}

    <h3 style={{ marginTop: 16 }}>Submission queue</h3>
    <p className="ops-empty">Counts: {Object.entries(z.documentCounts || {}).map(([k, v]) => `${DOC_STATUS[k] || k}: ${v}`).join(' · ') || 'no documents yet'}
      {' '}<button className="row-action" disabled={busy} onClick={() => act('Process retry queue', async () => {
        const d = await req('/api/zatca/queue/process', { method: 'POST', body: JSON.stringify({ force: true }) });
        return `Retry queue processed ${d.processed} document(s).`;
      })}>Retry pending/rejected now</button></p>
    {docs.length === 0
      ? <p className="ops-empty">No ZATCA documents yet. {z.phase === 'phase1' ? 'Invoices stay Phase 1 until onboarding completes.' : 'New invoices will appear here when submitted.'}</p>
      : docs.slice(0, 30).map(d => <p className="ops-empty" key={d.id}>
          <b>{d.number}</b> · {d.documentType.replace('_', ' ')} ({d.subtype}) · ICV {d.icv} · {DOC_STATUS[d.status] || d.status}
          {d.attempts ? ` · attempts ${d.attempts}` : ''}
          {d.errors?.length ? ` — ${d.errors.join('; ')}` : ''}
          {d.warnings?.length ? ` (warnings: ${d.warnings.join('; ')})` : ''}
          {['pending', 'rejected'].includes(d.status) && <>
            {' '}<button className="row-action" disabled={busy} onClick={() => act(`Retry ${d.number}`, async () => {
              const r = await req(`/api/zatca/documents/${d.id}/retry`, { method: 'POST', body: '{}' });
              return `${d.number}: ${DOC_STATUS[r.document.status] || r.document.status}`;
            })}>Retry</button></>}
        </p>)}
  </section>;
}

// Per-invoice ZATCA status line for the document sheet.
export function ZatcaInvoiceStatus({ req, invoiceId }) {
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!req || !invoiceId) return;
    req(`/api/invoices/${invoiceId}/zatca`).then(d => setState(d.zatca)).catch(() => setState(null));
  }, [req, invoiceId]);
  if (!state) return null;
  return <small style={{ display: 'block' }}>
    ZATCA: {state.phase === 'phase2'
      ? (DOC_STATUS[state.status] || state.status)
        + (state.document ? ` · ICV ${state.document.icv}` : '')
        + (state.document?.errors?.length ? ` — ${state.document.errors.join('; ')}` : '')
      : 'Phase 1 (QR only) — Phase 2 clearance/reporting not active for this company yet'}
  </small>;
}

// Invoice-preview panel: Phase 1/2 label, submission status, manual
// submit/retry (with buyer-address fields when a standard B2B invoice
// needs them), and XML download.
export function ZatcaInvoicePanel({ req, invoice, token }) {
  const [state, setState] = useState(null), [msg, setMsg] = useState(''), [busy, setBusy] = useState(false);
  const [buyer, setBuyer] = useState({ street: '', buildingNumber: '', district: '', city: '', postalCode: '' });
  const [needsBuyer, setNeedsBuyer] = useState(false);
  const load = useCallback(() => {
    if (!req || !invoice?.id) return;
    req(`/api/invoices/${invoice.id}/zatca`).then(d => setState(d.zatca)).catch(() => setState(null));
  }, [req, invoice?.id]);
  useEffect(load, [load]);
  if (!state) return null;
  async function submit() {
    setBusy(true); setMsg('');
    try {
      const body = needsBuyer ? { buyerAddress: buyer } : {};
      const d = await req(`/api/invoices/${invoice.id}/zatca/submit`, { method: 'POST', body: JSON.stringify(body) });
      setMsg(`${invoice.number}: ${DOC_STATUS[d.document.status] || d.document.status}`
        + (d.document.errors?.length ? ` — ${d.document.errors.join('; ')}` : ''));
      load();
    } catch (e) {
      if (e?.code === 'ZATCA_BUYER' || /buyer (street|address|VAT)/.test(e?.message || '')) setNeedsBuyer(true);
      setMsg(e?.message || 'ZATCA submission failed.');
    } finally { setBusy(false); }
  }
  const doc = state.document;
  return <div className="ops-form" aria-label="ZATCA Phase 2 status" style={{ marginTop: 16 }}>
    <span><b>ZATCA:</b> {state.phase === 'phase2'
      ? `${DOC_STATUS[state.status] || state.status}${doc ? ` · ${doc.subtype} · ICV ${doc.icv} · attempts ${doc.attempts}` : ''}`
      : 'Phase 1 (VAT + QR only) — Phase 2 clearance/reporting starts after Fatoora onboarding in Settings.'}</span>
    {doc?.errors?.length > 0 && <small>{doc.errors.join('; ')}</small>}
    {doc?.warnings?.length > 0 && <small>Warnings: {doc.warnings.join('; ')}</small>}
    {msg && <small>{msg}</small>}
    {needsBuyer && <div className="ops-form">
      {Object.keys(buyer).map(k => <label className="work-field" key={k}><span>Buyer {k}</span>
        <input value={buyer[k]} onChange={e => setBuyer(b => ({ ...b, [k]: e.target.value }))} /></label>)}
    </div>}
    {state.phase === 'phase2' && !['cleared', 'reported'].includes(state.status) && (
      <button className="row-action" disabled={busy} onClick={submit}>
        {doc ? 'Retry ZATCA submission' : 'Submit to ZATCA'}</button>)}
    {doc && token && <button className="row-action" disabled={busy} onClick={async () => {
      const r = await fetch(`/api/invoices/${invoice.id}/zatca/xml`, { headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) { setMsg('Could not download the ZATCA XML.'); return; }
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement('a'); a.href = url; a.download = `${invoice.number}-zatca.xml`; a.click();
      URL.revokeObjectURL(url);
    }}>Download ZATCA XML</button>}
  </div>;
}
