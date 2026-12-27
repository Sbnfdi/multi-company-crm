import { useEffect, useRef, useState } from 'react';
import { Download, ImagePlus, LockKeyhole, Printer, Save, Trash2, X } from 'lucide-react';
import { downloadAuthed } from './PhaseA.jsx';
import { LANGUAGES } from './i18n.js';
import { PermissionsMatrix } from './PhaseC.jsx';
import TeamManagement from './StaffAccounts.jsx';

const LOGO_MAX_BYTES = 512 * 1024;
const CURRENCIES = [
  ['USD', '$'], ['PKR', 'Rs'], ['AED', 'د.إ'], ['SAR', 'ر.س'], ['EUR', '€'],
  ['GBP', '£'], ['INR', '₹'], ['QAR', 'ر.ق'], ['KWD', 'د.ك'], ['BDT', '৳'],
];
const DATE_FORMATS = ['DD MMM YYYY', 'DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD'];


function ModuleToggles({ req, canEdit, onModules }) {
  const [modules, setModules] = useState([]);
  const [msg, setMsg] = useState('');
  useEffect(() => { if (req) req('/api/modules').then(d => setModules(d.modules || [])).catch(() => {}); }, [req]);
  async function flip(m) {
    if (!canEdit) return;
    const next = modules.map(x => x.key === m.key ? { ...x, enabled: !x.enabled } : x);
    setModules(next);
    try {
      const d = await req('/api/modules', { method: 'PUT', body: JSON.stringify({ modules: next.map(x => ({ key: x.key, enabled: x.enabled })) }) });
      setModules(d.modules || next); onModules?.(d.modules || next);
      setMsg(`${m.label} ${m.enabled ? 'turned off — hidden from navigation and blocked in the API.' : 'turned on.'}`);
    } catch (e) { setMsg(e.message); setModules(modules); }
  }
  if (!modules.length) return null;
  return <section className="panel ops-panel" style={{ marginTop: 18 }}>
    <div className="panel-heading"><div><h2>Modules</h2>
    <p>Turn on only what your company uses. Disabled modules disappear from navigation and their API is blocked. Settings always stays available.</p></div></div>
    {msg && <p className="ops-msg">{msg}</p>}
    <div className="ops-form">
      {modules.map(m => <label key={m.key} style={{ display: 'flex', gap: 8, alignItems: 'center', minWidth: 220 }}>
        <input type="checkbox" checked={m.enabled} disabled={!canEdit} onChange={() => flip(m)} /> {m.label}
      </label>)}
    </div>
  </section>;
}

export default function CompanySettings({ settings, user, t, money, date, onSave, req, onModules }) {
  const canEdit = ['owner', 'admin'].includes(user.role);
  const [form, setForm] = useState(settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const fileRef = useRef(null);

  useEffect(() => { setForm(settings); }, [settings]);
  const set = (key, value) => { setForm(f => ({ ...f, [key]: value })); setSaved(false); };

  function pickLogo(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setError('Logo must be a PNG, JPEG or WebP image up to 512 KB.'); return;
    }
    if (file.size > LOGO_MAX_BYTES) {
      setError('Logo must be a PNG, JPEG or WebP image up to 512 KB.'); return;
    }
    const reader = new FileReader();
    reader.onload = () => { setError(''); set('logoDataUrl', String(reader.result)); };
    reader.onerror = () => setError('Could not read that image file.');
    reader.readAsDataURL(file);
  }

  async function submit(event) {
    event.preventDefault();
    if (!canEdit) return;
    setBusy(true); setError('');
    try {
      await onSave(form);
      setSaved(true);
    } catch (e) {
      setError(e.message || 'Could not save company settings.');
    } finally { setBusy(false); }
  }

  const previewDoc = {
    number: 'INV-00001', status: 'unpaid', currency: form.currencyCode,
    contact_name: 'Sample Customer', created_at: new Date().toISOString(),
    due_date: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10),
    subtotal: 25000, discount: 0, tax: Math.round(25000 * Number(form.taxRateBps || 0) / 10000), tax_rate_bps: Number(form.taxRateBps || 0), total: 25000 + Math.round(25000 * Number(form.taxRateBps || 0) / 10000), paid: 0,
    lines: [{ description: 'Sample service', quantity: 1, unit_price: 25000, line_total: 25000 }],
  };

  return (
    <div className="settings-layout">
      <form className="panel settings-panel" onSubmit={submit}>
        <div className="panel-heading">
          <div>
            <div className="section-overline">{t('Branding')}</div>
            <h2>{t('Company settings')}</h2>
            <p>{t('Make this workspace look and read like your company.')}</p>
          </div>
        </div>
        {!canEdit && <div className="settings-locked"><LockKeyhole size={15} />{t('Only owners and administrators can change these settings.')}</div>}
        <fieldset disabled={!canEdit || busy} className="settings-fields">
          <label className="work-field"><span>{t('Company name')} *</span>
            <input required value={form.displayName || ''} onChange={e => set('displayName', e.target.value)} placeholder="Your company name" />
          </label>

          <div className="work-field"><span>{t('Company logo')}</span>
            <div className="logo-row">
              <span className="logo-preview">
                {form.logoDataUrl
                  ? <img src={form.logoDataUrl} alt={form.displayName || 'Company logo'} />
                  : <b>{(form.displayName || '?').slice(0, 1).toUpperCase()}</b>}
              </span>
              <div className="logo-actions">
                <button type="button" className="small-link" onClick={() => fileRef.current?.click()}>
                  <ImagePlus size={14} />{t('Upload logo')}
                </button>
                {form.logoDataUrl && (
                  <button type="button" className="small-link danger" onClick={() => set('logoDataUrl', null)}>
                    <Trash2 size={14} />{t('Remove logo')}
                  </button>
                )}
                <small>{t('PNG, JPEG or WebP, up to 512 KB.')}</small>
              </div>
              <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={pickLogo} />
            </div>
          </div>

          <div className="form-two">
            <label className="work-field"><span>{t('Primary colour')}</span>
              <span className="color-row">
                <input type="color" value={form.primaryColor} onChange={e => set('primaryColor', e.target.value)} />
                <input value={form.primaryColor} onChange={e => set('primaryColor', e.target.value)} pattern="#[0-9a-fA-F]{6}" aria-label={t('Primary colour')} />
              </span>
            </label>
            <label className="work-field"><span>{t('Accent colour')}</span>
              <span className="color-row">
                <input type="color" value={form.accentColor} onChange={e => set('accentColor', e.target.value)} />
                <input value={form.accentColor} onChange={e => set('accentColor', e.target.value)} pattern="#[0-9a-fA-F]{6}" aria-label={t('Accent colour')} />
              </span>
            </label>
          </div>

          <div className="form-two">
            <label className="work-field"><span>{t('Language')}</span>
              <select value={form.language} onChange={e => set('language', e.target.value)}>
                {LANGUAGES.map(l => <option key={l.code} value={l.code}>{l.label}</option>)}
              </select>
            </label>
            <label className="work-field"><span>{t('Date format')}</span>
              <select value={form.dateFormat} onChange={e => set('dateFormat', e.target.value)}>
                {DATE_FORMATS.map(f => <option key={f} value={f}>{f}</option>)}
              </select>
            </label>
          </div>

          <div className="form-two">
            <label className="work-field"><span>{t('Currency')}</span>
              <select value={CURRENCIES.some(([c]) => c === form.currencyCode) ? form.currencyCode : ''}
                onChange={e => { const found = CURRENCIES.find(([c]) => c === e.target.value); if (found) { set('currencyCode', found[0]); set('currencySymbol', found[1]); } }}>
                <option value="">Custom…</option>
                {CURRENCIES.map(([code, symbol]) => <option key={code} value={code}>{code} ({symbol})</option>)}
              </select>
            </label>
            <div className="form-two">
              <label className="work-field"><span>{t('Currency code')}</span>
                <input value={form.currencyCode} maxLength={3} onChange={e => set('currencyCode', e.target.value.toUpperCase())} pattern="[A-Za-z]{3}" />
              </label>
              <label className="work-field"><span>{t('Currency symbol')}</span>
                <input value={form.currencySymbol} maxLength={8} onChange={e => set('currencySymbol', e.target.value)} />
              </label>
            </div>
          </div>

          <div className="settings-subhead">{t('Invoice details')}</div>
          <label className="work-field"><span>{t('Address')}</span>
            <input value={form.address || ''} onChange={e => set('address', e.target.value)} placeholder="Street, city, country" />
          </label>
          <div className="form-two">
            <label className="work-field"><span>{t('Phone')}</span>
              <input value={form.phone || ''} onChange={e => set('phone', e.target.value)} placeholder="+92 300 0000000" />
            </label>
            <label className="work-field"><span>{t('Email')}</span>
              <input type="email" value={form.email || ''} onChange={e => set('email', e.target.value)} placeholder="billing@company.com" />
            </label>
          </div>
          <div className="form-two">
            <label className="work-field"><span>{t('Website')}</span>
              <input value={form.website || ''} onChange={e => set('website', e.target.value)} placeholder="company.com" />
            </label>
            <label className="work-field"><span>{t('Tax label')}</span>
              <input value={form.taxLabel || ''} onChange={e => set('taxLabel', e.target.value)} placeholder="GST / VAT / Tax" />
            </label>
          </div>
          <div className="form-two">
            <label className="work-field"><span>Default tax rate %</span>
              <input type="number" min="0" max="100" step="0.01" value={Number(form.taxRateBps || 0) / 100}
                onChange={e => set('taxRateBps', Math.round(Number(e.target.value || 0) * 100))} placeholder="e.g. 17" />
            </label>
            <label className="work-field"><span>Purchase approval threshold</span>
              <input type="number" min="0" step="0.01" value={Number(form.poApprovalThresholdCents || 0) / 100}
                onChange={e => set('poApprovalThresholdCents', Math.round(Number(e.target.value || 0) * 100))} placeholder="0 = no approval needed" />
            </label>
          </div>
          <label className="work-field"><span>Expense policy limits (JSON, category: amount in cents)</span>
            <textarea rows="2" value={typeof form.expensePolicy === 'string' ? form.expensePolicy : JSON.stringify(form.expensePolicy || {})}
              onChange={e => { try { set('expensePolicy', JSON.parse(e.target.value || '{}')); } catch { set('expensePolicy', e.target.value); } }}
              placeholder='{"Travel": 5000000}' />
          </label>
          <label className="work-field"><span>{t('Invoice footer')}</span>
            <textarea rows="2" value={form.invoiceFooter || ''} onChange={e => set('invoiceFooter', e.target.value)} placeholder="Thank you for your business. Payment terms: net 14 days." />
          </label>
        </fieldset>

        {error && <div className="form-error">{error}</div>}
        {canEdit && (
          <div className="settings-actions">
            {saved && <span className="settings-saved">{t('Settings saved.')}</span>}
            <button className="primary-action" disabled={busy}>
              <Save size={15} />{busy ? t('Saving…') : t('Save settings')}
            </button>
          </div>
        )}
      </form>

      <TeamManagement req={req} user={user} t={t} />
      <ModuleToggles req={req} canEdit={canEdit} onModules={onModules} />
      <PermissionsMatrix req={req} canEdit={canEdit} t={t} />
      <aside className="settings-preview">
        <div className="section-overline">{t('Live preview')}</div>
        <DocumentSheet kind="invoice" doc={previewDoc} settings={form} t={t} money={money} date={date} />
      </aside>
    </div>
  );
}

export function DocumentSheet({ kind, doc, settings, t, money, date }) {
  const fmtDate = date || (s => (s ? String(s).slice(0, 10) : '—'));
  const contact = doc.contact_name || t('Walk-in customer');
  return (
    <article className="doc-sheet" style={{ '--brand-primary': settings.primaryColor, '--brand-accent': settings.accentColor }}>
      <header className="doc-head">
        <div className="doc-brand">
          {settings.logoDataUrl
            ? <img className="doc-logo" src={settings.logoDataUrl} alt={settings.displayName} />
            : <span className="doc-logo-fallback">{(settings.displayName || '?').slice(0, 1).toUpperCase()}</span>}
          <div>
            <b>{settings.displayName}</b>
            {settings.address && <small>{settings.address}</small>}
            <small>{[settings.phone, settings.email, settings.website].filter(Boolean).join(' · ')}</small>
          </div>
        </div>
        <div className="doc-title">
          <span>{kind === 'quote' ? t('Quote') : t('Invoice')}</span>
          <b>{doc.number}</b>
          <small>{t('Status')}: {doc.status}</small>
        </div>
      </header>
      <div className="doc-meta">
        <span><small>{kind === 'quote' ? t('Prepared for') : t('Billed to')}</small><b>{contact}</b>
          {doc.contact_organization && <small>{doc.contact_organization}</small>}</span>
        <span><small>{t('Date')}</small><b>{fmtDate(doc.created_at?.slice(0, 10))}</b></span>
        {kind === 'quote'
          ? doc.valid_until && <span><small>{t('Valid until')}</small><b>{fmtDate(doc.valid_until)}</b></span>
          : doc.due_date && <span><small>{t('Due date')}</small><b>{fmtDate(doc.due_date)}</b></span>}
      </div>
      <table className="doc-lines">
        <thead><tr>
          <th>{t('Description')}</th><th>{t('Quantity')}</th><th>{t('Unit price')}</th><th>{t('Amount')}</th>
        </tr></thead>
        <tbody>
          {(doc.lines || []).map((line, i) => (
            <tr key={i}>
              <td>{line.description}</td>
              <td>{Number(line.quantity)}</td>
              <td>{money(line.unit_price, doc.currency)}</td>
              <td>{money(line.line_total, doc.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="doc-totals">
        <span><small>{t('Subtotal')}</small><b>{money(doc.subtotal, doc.currency)}</b></span>
        {Number(doc.discount) > 0 && <span><small>{t('Discount')}</small><b>−{money(doc.discount, doc.currency)}</b></span>}
        {Number(doc.tax) > 0 && <span><small>{settings.taxLabel || 'Tax'} ({(Number(doc.tax_rate_bps || 0) / 100).toFixed(2)}%)</small><b>{money(doc.tax, doc.currency)}</b></span>}
        <span className="doc-total"><small>{t('Total')} ({doc.currency})</small><b>{money(doc.total, doc.currency)}</b></span>
        {kind === 'invoice' && Number(doc.paid) > 0 && <>
          <span><small>{t('Paid')}</small><b>{money(doc.paid, doc.currency)}</b></span>
          <span><small>{t('Balance due')}</small><b>{money(Math.max(0, Number(doc.total) - Number(doc.paid) - Number(doc.credited || 0)), doc.currency)}</b></span>
        </>}
      </div>
      {(settings.taxLabel || settings.invoiceFooter) && (
        <footer className="doc-foot">
          {settings.taxLabel && <span>{settings.taxLabel}</span>}
          {settings.invoiceFooter && <p>{settings.invoiceFooter}</p>}
        </footer>
      )}
    </article>
  );
}

export function DocumentPreview({ kind, doc, settings, t, money, date, onClose, token }) {
  if (!doc) return null;
  return (
    <div className="modal-scrim doc-scrim" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="doc-modal">
        <div className="doc-modal-actions">
          <button className="primary-action" onClick={() => window.print()}><Printer size={15} />{t('Print')}</button>
          {token && doc.id && <button className="quiet-action" onClick={() => downloadAuthed(token, `/api/${kind === 'quote' ? 'quotes' : 'invoices'}/${doc.id}/pdf`, `${doc.number}.pdf`)}><Download size={15} />PDF</button>}
          <button className="quiet-action" onClick={onClose}><X size={15} />{t('Close')}</button>
        </div>
        <div className="print-area">
          <DocumentSheet kind={kind} doc={doc} settings={settings} t={t} money={money} date={date} />
        </div>
      </div>
    </div>
  );
}
