import { useEffect, useRef, useState } from 'react';
import { Download, ImagePlus, LockKeyhole, Printer, Save, Trash2, X } from 'lucide-react';
import { downloadAuthed } from './PhaseA.jsx';
import { LANGUAGES } from './i18n.js';
import { PermissionsMatrix } from './PhaseC.jsx';
import TeamManagement from './StaffAccounts.jsx';
import { InstallmentPlanPanel } from './Installments.jsx';
import { CommissionSettings } from './Commissions.jsx';
import { HrSaudiSettings } from './HrSaudi.jsx';
import { PaymentGatewaySettings, InvoicePaymentLinkPanel } from './OnlinePayments.jsx';
import { ZatcaPhase2Settings, ZatcaInvoicePanel } from './ZatcaPhase2.jsx';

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

  const previewRateBps = form.zatcaEnabled !== false ? Number(form.zatcaRateBps ?? 1500) : Number(form.taxRateBps || 0);
  const previewNet = form.zatcaEnabled !== false && form.pricesIncludeVat
    ? Math.round(25000 * 10000 / (10000 + previewRateBps)) : 25000;
  const previewTax = form.zatcaEnabled !== false && form.pricesIncludeVat
    ? 25000 - previewNet : Math.round(previewNet * previewRateBps / 10000);
  const previewDoc = {
    number: 'INV-00001', status: 'unpaid', currency: form.currencyCode,
    contact_name: 'Sample Customer', created_at: new Date().toISOString(),
    due_date: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10),
    subtotal: previewNet, discount: 0, tax: previewTax, tax_rate_bps: previewRateBps,
    total: previewNet + previewTax, paid: 0,
    seller_name: form.sellerLegalName || form.displayName, seller_vat_number: form.vatNumber || '',
    prices_include_vat: form.pricesIncludeVat ? 1 : 0,
    lines: [{ description: 'Sample service', quantity: 1, unit_price: 25000, line_total: previewNet, tax_rate_bps: previewRateBps, tax_amount: previewTax }],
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
          <div className="settings-subhead">Tax / ZATCA VAT (Saudi Arabia)</div>
          <label className="work-field" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={form.zatcaEnabled !== false}
              onChange={e => set('zatcaEnabled', e.target.checked)} />
            <span>ZATCA VAT on every invoice (15% default) with ZATCA QR code</span>
          </label>
          {form.zatcaEnabled !== false && <>
            <div className="form-two">
              <label className="work-field"><span>VAT registration number (15 digits) *</span>
                <input value={form.vatNumber || ''} inputMode="numeric" maxLength={15}
                  onChange={e => set('vatNumber', e.target.value.replace(/[^0-9]/g, ''))}
                  placeholder="300000000000003" />
              </label>
              <label className="work-field"><span>Seller legal name (on invoice &amp; QR)</span>
                <input value={form.sellerLegalName || ''} onChange={e => set('sellerLegalName', e.target.value)}
                  placeholder={form.displayName || 'Registered company name'} />
              </label>
            </div>
            {(!form.vatNumber || form.vatNumber.length !== 15) && (
              <div className="form-error">Add your 15-digit VAT registration number — ZATCA requires it on every tax invoice and inside the QR code. Invoices will still be created, but the QR will be incomplete until it is added.</div>
            )}
            <div className="form-two">
              <label className="work-field"><span>VAT rate %</span>
                <input type="number" min="0" max="100" step="0.01" value={Number(form.zatcaRateBps ?? 1500) / 100}
                  onChange={e => set('zatcaRateBps', Math.round(Number(e.target.value || 0) * 100))} placeholder="15" />
              </label>
              <label className="work-field" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={!!form.pricesIncludeVat}
                  onChange={e => set('pricesIncludeVat', e.target.checked)} />
                <span>Prices already include VAT (extract VAT from totals)</span>
              </label>
            </div>
            <p className="ops-msg">Every new invoice (manual, POS, contract, rental, quote conversion) automatically adds VAT and prints the ZATCA QR code. VAT collected is tracked as payable in the ledger (account 2100) and in the VAT summary — it is not sent to ZATCA automatically; your company files and pays it through the ZATCA portal. Until Phase 2 onboarding below is complete this is ZATCA Phase 1 (QR generation) and invoices are not sent to ZATCA; after the production CSID is active, Phase 2 Fatoora clearance (B2B) / reporting (B2C) applies. Turn this off only if the company is not Saudi VAT-registered.</p>
          </>}
          <div className="settings-subhead">Inventory / Serial &amp; batch tracking</div>
          <label className="work-field" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={form.expiredStockBlocked !== false}
              onChange={e => set('expiredStockBlocked', e.target.checked)} />
            <span>Block expired batch stock from sale (recommended)</span>
          </label>
          <p className="ops-msg">Products can be tracked by serial number (one unique serial per unit, chosen at sale) or by batch/lot with an expiry date (sold FEFO — earliest expiry first). Expiry alerts appear on the dashboard and in Inventory at 30 days, 7 days and when expired. With blocking on, expired batches cannot be sold on invoices or POS; turn it off only if you deliberately sell short-dated/expired goods. Expired stock can still be adjusted out (write-off) either way.</p>
          <div className="settings-subhead">Payments / Invoice countdown</div>
          <label className="work-field" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={form.paymentCountdownEnabled !== false}
              onChange={e => set('paymentCountdownEnabled', e.target.checked)} />
            <span>Show a payment countdown on unpaid invoices and alert the inbox when it expires</span>
          </label>
          {form.paymentCountdownEnabled !== false && <>
            <div className="form-two">
              <label className="work-field"><span>Countdown time</span>
                <input type="number" min="1" max="3650" value={form.paymentCountdownValue ?? 7}
                  onChange={e => set('paymentCountdownValue', Math.max(1, Number(e.target.value || 1)))} />
              </label>
              <label className="work-field"><span>Unit</span>
                <select value={form.paymentCountdownUnit || 'days'} onChange={e => set('paymentCountdownUnit', e.target.value)}>
                  <option value="days">Days</option>
                  <option value="hours">Hours</option>
                </select>
              </label>
            </div>
            <label className="work-field" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={form.paymentAutoWhatsapp !== false}
                onChange={e => set('paymentAutoWhatsapp', e.target.checked)} />
              <span>Automatically send a WhatsApp reminder to the customer number saved on the invoice (when WhatsApp is connected)</span>
            </label>
            <label className="work-field"><span>Reminder message — placeholders {'{customer} {invoice} {amount} {currency} {company} {days_overdue} {due_date}'}</span>
              <textarea rows="3" value={form.paymentReminderTemplate || ''}
                onChange={e => set('paymentReminderTemplate', e.target.value)}
                placeholder="Assalamualaikum {customer}, invoice {invoice} of {amount} {currency} from {company} is still unpaid…" />
            </label>
            <div className="form-two">
              <label className="work-field"><span>Repeat reminder every (days, 0 = only once)</span>
                <input type="number" min="0" max="365" value={form.paymentRepeatDays ?? 0}
                  onChange={e => set('paymentRepeatDays', Math.max(0, Number(e.target.value || 0)))} />
              </label>
              <label className="work-field"><span>Maximum reminders (0 = no limit)</span>
                <input type="number" min="0" max="100" value={form.paymentRepeatMax ?? 0}
                  onChange={e => set('paymentRepeatMax', Math.max(0, Number(e.target.value || 0)))} />
              </label>
            </div>
            <p className="ops-msg">The countdown starts when the invoice is issued (or on its due date if that is later). Each invoice saves the customer WhatsApp number entered on it, so the automatic reminder goes to that same number. When time runs out unpaid, the team gets an inbox alert; if WhatsApp is connected in Integrations and the invoice has a number, the customer is messaged automatically. Changing these settings affects new invoices — use the button below to re-apply to existing unpaid invoices.</p>
            {canEdit && <button type="button" className="row-action" onClick={async () => {
              try { const d = await req('/api/payment-reminders/recalc', { method: 'POST', body: '{}' }); setSaved(true); setError(''); window.alert(`Countdown re-applied to ${d.updated} unpaid invoice(s).`); }
              catch (e) { setError(e.message || 'Could not re-apply the countdown.'); }
            }}>Re-apply countdown to existing unpaid invoices</button>}
          </>}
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
      <CommissionSettings req={req} money={money} user={user} />
      <HrSaudiSettings req={req} user={user} />
      <PaymentGatewaySettings req={req} user={user} />
      <ZatcaPhase2Settings req={req} user={user} />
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
            <b>{doc.seller_name || settings.sellerLegalName || settings.displayName}</b>
            {settings.address && <small>{settings.address}</small>}
            <small>{[settings.phone, settings.email, settings.website].filter(Boolean).join(' · ')}</small>
            {(doc.seller_vat_number || settings.vatNumber) && kind === 'invoice' &&
              <small>VAT No. / الرقم الضريبي: {doc.seller_vat_number || settings.vatNumber}</small>}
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
          {doc.contact_organization && <small>{doc.contact_organization}</small>}
          {(doc.buyer_vat_number || doc.contact_vat_number) &&
            <small>Buyer VAT No. / الرقم الضريبي للمشتري: {doc.buyer_vat_number || doc.contact_vat_number}</small>}
          {(doc.customer_phone || doc.contact_phone) &&
            <small>WhatsApp +{String(doc.customer_phone || doc.contact_phone).replace(/[^0-9]/g, '')}</small>}</span>
        <span><small>{t('Date')}</small><b>{fmtDate(doc.created_at?.slice(0, 10))}</b>
          {doc.created_at && <small>{String(doc.created_at).replace('T', ' ').slice(11, 19)}</small>}</span>
        {kind === 'quote'
          ? doc.valid_until && <span><small>{t('Valid until')}</small><b>{fmtDate(doc.valid_until)}</b></span>
          : doc.due_date && <span><small>{t('Due date')}</small><b>{fmtDate(doc.due_date)}</b></span>}
      </div>
      <table className="doc-lines">
        <thead><tr>
          <th>{t('Description')}</th><th>{t('Quantity')}</th><th>{t('Unit price')}</th><th>VAT / الضريبة</th><th>{t('Amount')} (net)</th>
        </tr></thead>
        <tbody>
          {(doc.lines || []).map((line, i) => (
            <tr key={i}>
              <td>{line.description}</td>
              <td>{Number(line.quantity)}</td>
              <td>{money(line.unit_price, doc.currency)}</td>
              <td>{money(line.tax_amount || 0, doc.currency)}</td>
              <td>{money(line.line_total, doc.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="doc-totals">
        <span><small>{t('Subtotal')}</small><b>{money(doc.subtotal, doc.currency)}</b></span>
        {Number(doc.discount) > 0 && <span><small>{t('Discount')}</small><b>−{money(doc.discount, doc.currency)}</b></span>}
        {(Number(doc.tax) > 0 || (kind === 'invoice' && settings.zatcaEnabled !== false)) &&
          <span><small>{settings.zatcaEnabled !== false ? `VAT (${(Number(doc.tax_rate_bps || 0) / 100).toFixed(2).replace(/\.00$/, '')}%) / ضريبة القيمة المضافة` : `${settings.taxLabel || 'Tax'} (${(Number(doc.tax_rate_bps || 0) / 100).toFixed(2)}%)`}</small><b>{money(doc.tax, doc.currency)}</b></span>}
        <span className="doc-total"><small>{t('Total')} ({doc.currency})</small><b>{money(doc.total, doc.currency)}</b></span>
        {kind === 'invoice' && (() => {
          const paid = Number(doc.paymentSummary?.paidSoFar ?? doc.paid ?? 0);
          const credited = Number(doc.paymentSummary?.credited ?? doc.credited ?? 0);
          const pending = Number(doc.paymentSummary?.pending ?? Math.max(0, Number(doc.total) - paid - credited));
          return <>
            <span><small>Paid so far</small><b>{money(paid, doc.currency)}</b></span>
            {credited > 0 && <span><small>Credit applied</small><b>−{money(credited, doc.currency)}</b></span>}
            {pending > 0
              ? <span className="doc-pending"><small>Pending balance</small><b>{money(pending, doc.currency)}</b></span>
              : <span className="doc-paid-full"><small>Paid in full</small><b>{money(0, doc.currency)}</b></span>}
          </>;
        })()}
      </div>
      {(kind === 'invoice' && doc.payment_deadline && Number(doc.total) - Number(doc.paid || 0) - Number(doc.credited || 0) > 0) && (
        <p className="ops-msg">{new Date(doc.payment_deadline) < new Date()
          ? `⚠ Payment overdue since ${String(doc.payment_deadline).slice(0, 10)}`
          : `⏳ Payment countdown ends ${String(doc.payment_deadline).slice(0, 10)}`}
          {(doc.customer_phone || doc.contact_phone) ? ` · Customer WhatsApp +${String(doc.customer_phone || doc.contact_phone).replace(/[^0-9]/g, '')}` : ' · No WhatsApp number on this invoice'}</p>
      )}
      {kind === 'invoice' && settings.zatcaEnabled !== false && (
        <div className="doc-zatca" style={{ display: 'flex', gap: 14, alignItems: 'center', marginTop: 14 }}>
          {doc.zatca_qr_image
            ? <img src={doc.zatca_qr_image} alt="ZATCA QR code" width="110" height="110" />
            : <span style={{ width: 110, height: 110, border: '1px dashed #999', display: 'grid', placeItems: 'center', fontSize: 11, textAlign: 'center' }}>ZATCA QR</span>}
          <span>
            <b>ZATCA QR code / رمز الاستجابة السريعة</b>
            <small style={{ display: 'block' }}>Scan to verify seller, VAT number, total and VAT amount. / امسح للتحقق من البائع والرقم الضريبي والإجمالي وقيمة الضريبة.</small>
            <small style={{ display: 'block' }}>VAT payable to ZATCA: {money(doc.tax, doc.currency)} — filed and paid via the ZATCA portal.</small>
            {Number(doc.prices_include_vat) === 1 && <small style={{ display: 'block' }}>Prices include VAT. / الأسعار شاملة ضريبة القيمة المضافة.</small>}
          </span>
        </div>
      )}
      {(settings.taxLabel || settings.invoiceFooter) && (
        <footer className="doc-foot">
          {settings.invoiceFooter && <p>{settings.invoiceFooter}</p>}
        </footer>
      )}
    </article>
  );
}

const sanitizeMoneyInput = v => { let x = String(v ?? '').replace(/[^0-9.]/g, ''); const i = x.indexOf('.'); if (i >= 0) x = x.slice(0, i + 1) + x.slice(i + 1).replaceAll('.', '').slice(0, 2); return x; };
const round2 = v => Math.round(Number(v || 0) * 100) / 100;

export function PaymentSummarySection({ doc, money, req, canPay, onChanged, userRole }) {
  const [current, setCurrent] = useState(doc);
  const [form, setForm] = useState({ amount: '', method: 'cash', paymentDate: new Date().toISOString().slice(0, 10), reference: '', note: '' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  useEffect(() => { setCurrent(doc); }, [doc]);
  const sum = current.paymentSummary || {
    total: Number(current.total || 0), paidSoFar: Number(current.paid || 0),
    credited: Number(current.credited || 0),
    pending: Math.max(0, Number(current.total || 0) - Number(current.paid || 0) - Number(current.credited || 0)),
    percentPaid: 0, percentSettled: 0, statusLabel: current.status,
  };
  const history = current.paymentHistory || [];
  async function record(e) {
    e.preventDefault();
    if (!req || busy) return;
    setBusy(true); setMsg('');
    try {
      await req(`/api/invoices/${current.id}/payments`, {
        method: 'POST',
        body: JSON.stringify({
          amount: round2(form.amount), method: form.method,
          paymentDate: form.paymentDate || undefined,
          reference: form.reference || undefined, note: form.note || undefined,
          idempotencyKey: 'detail-' + (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2)),
        }),
      });
      const fresh = await req(`/api/invoices/${current.id}`, { fresh: true });
      setCurrent(fresh.invoice);
      setForm(f => ({ ...f, amount: '', reference: '', note: '' }));
      setMsg('Payment recorded — Paid / Pending updated.');
      onChanged?.();
    } catch (err) { setMsg(err.message || 'Could not record the payment.'); }
    finally { setBusy(false); }
  }
  return (
    <section className="payment-summary" aria-label="Payment summary">
      <div className="payment-summary-head">
        <div>
          <div className="section-overline">PAYMENT SUMMARY</div>
          <h3>{sum.pending > 0 ? (sum.paidSoFar > 0 ? 'Partially paid' : 'Unpaid') : 'Paid in full'}</h3>
          {sum.pending > 0 && current.payment_deadline &&
            <p>{new Date(current.payment_deadline) < new Date()
              ? `⚠ Payment overdue since ${String(current.payment_deadline).slice(0, 10)}`
              : `⏳ Payment countdown ends ${String(current.payment_deadline).slice(0, 10)}`}</p>}
        </div>
        <span className={`countdown-chip ${sum.pending > 0 ? (sum.paidSoFar > 0 ? 'amber' : 'red') : 'green'}`}>
          {sum.percentSettled}% settled
        </span>
      </div>
      <div className="payment-summary-grid">
        <span><small>Invoice total</small><b>{money(sum.total, current.currency)}</b></span>
        <span className="paid"><small>Paid so far</small><b>{money(sum.paidSoFar, current.currency)}</b></span>
        {sum.credited > 0 && <span><small>Credit applied</small><b>−{money(sum.credited, current.currency)}</b></span>}
        <span className="pending"><small>Pending balance</small><b>{money(sum.pending, current.currency)}</b></span>
      </div>
      <div className="payment-progress" role="progressbar" aria-valuenow={sum.percentSettled} aria-valuemin="0" aria-valuemax="100"
        aria-label={`${sum.percentSettled}% of invoice settled`}>
        <i style={{ width: `${sum.percentSettled}%` }} />
      </div>
      <p className="payment-progress-label">{sum.percentPaid}% paid{sum.credited > 0 ? ` · ${sum.percentSettled}% settled incl. credit` : ''}</p>
      <h4>Payment history</h4>
      {history.length ? (
        <div className="payment-history">
          {history.map(h => (
            <div className="payment-history-row" key={h.type + h.id}>
              <span>
                <b>{h.label} · {h.signedAmount < 0 ? '−' : ''}{money(h.amount, current.currency)}</b>
                <small>{h.date}{h.method ? ` · ${h.method}` : ''}{h.receivedBy ? ` · received by ${h.receivedBy}` : ''}
                  {h.reference ? ` · ref ${h.reference}` : ''}{h.note ? ` · ${h.note}` : ''}</small>
              </span>
              <span className="payment-history-pending"><small>Pending after</small><b>{money(h.pendingAfter, current.currency)}</b></span>
            </div>
          ))}
        </div>
      ) : <p className="payment-history-empty">No payment received yet — the full amount is pending.</p>}
      {canPay && req && sum.pending > 0 && (
        <form className="payment-record-form" onSubmit={record}>
          <h4>Record payment</h4>
          <div className="payment-record-grid">
            <label>Amount received
              <input required type="number" min="0.01" step="0.01" max={(sum.pending / 100).toFixed(2)}
                value={form.amount} onChange={e => setForm({ ...form, amount: sanitizeMoneyInput(e.target.value) })}
                onBlur={e => setForm(f => ({ ...f, amount: e.target.value === '' ? '' : round2(e.target.value).toFixed(2) }))}
                placeholder={(sum.pending / 100).toFixed(2)} />
            </label>
            <label>Method
              <select value={form.method} onChange={e => setForm({ ...form, method: e.target.value })}>
                <option value="cash">Cash</option><option value="card">Card</option>
                <option value="bank">Bank transfer</option><option value="other">Other</option>
              </select>
            </label>
            <label>Date received
              <input type="date" value={form.paymentDate} onChange={e => setForm({ ...form, paymentDate: e.target.value })} />
            </label>
            <label>Reference
              <input value={form.reference} onChange={e => setForm({ ...form, reference: e.target.value })} placeholder="Optional" />
            </label>
            <label className="payment-note-field">Note
              <input value={form.note} onChange={e => setForm({ ...form, note: e.target.value })} placeholder="Optional note" />
            </label>
          </div>
          {msg && <p className="ops-msg">{msg}</p>}
          <button className="primary-action" disabled={busy}>{busy ? 'Recording…' : 'Record payment'}</button>
        </form>
      )}
      {req && current.status !== 'void' && canPay && (
        <div className="modal-actions invoice-danger-actions">
          <button type="button" className="quiet-action danger" disabled={busy} onClick={async () => {
            const hasMoney = sum.paidSoFar > 0 || sum.credited > 0;
            if (hasMoney && !['owner', 'admin', 'manager'].includes(userRole)) { setMsg('This invoice already has payments or credits, so only a manager, admin or owner can void it.'); return; }
            const reason = window.prompt(`Void ${current.number}? Stock returns to inventory and the sale journal is reversed.${hasMoney ? ' Collected money becomes a refund payable.' : ''} Reason (optional):`, '');
            if (reason === null) return;
            setBusy(true);
            try {
              const d = await req(`/api/invoices/${current.id}/void`, { method: 'POST', body: JSON.stringify({ reason: reason.trim() }) });
              const fresh = await req(`/api/invoices/${current.id}`, { fresh: true });
              setCurrent(fresh.invoice);
              setMsg(`${d.invoice.number} voided.${d.refundPayable ? ` Refund payable: ${money(d.refundPayable, current.currency)}.` : ''}`);
              onChanged?.();
            } catch (err) { setMsg(err.message || 'Could not void this invoice.'); }
            finally { setBusy(false); }
          }}>Void invoice</button>
          {['owner', 'admin', 'manager'].includes(userRole) && sum.paidSoFar === 0 && sum.credited === 0 && current.status === 'unpaid' && (
            <button type="button" className="quiet-action danger" disabled={busy} onClick={async () => {
              if (!window.confirm(`Delete ${current.number} permanently? Stock and journal entries are reversed first.`)) return;
              setBusy(true);
              try {
                await req(`/api/invoices/${current.id}`, { method: 'DELETE' });
                setMsg(`${current.number} deleted. Close this view to return to the list.`);
                onChanged?.();
              } catch (err) { setMsg(err.message || 'Could not delete this invoice.'); }
              finally { setBusy(false); }
            }}>Delete invoice</button>)}
        </div>
      )}
      {current.status === 'void' && <p className="ops-msg">This invoice is void. Stock and journal entries were reversed; it no longer counts in totals.</p>}
      {msg && !(canPay && req && sum.pending > 0) && <p className="ops-msg">{msg}</p>}
      {req && <InvoicePaymentLinkPanel doc={current} req={req} money={money} />}
    </section>
  );
}

function SalespersonPanel({ kind, doc, req, userRole, onChanged }) {
  const [people, setPeople] = useState([]);
  const [msg, setMsg] = useState('');
  const canManage = ['owner', 'admin', 'manager'].includes(userRole);
  useEffect(() => {
    if (canManage) req('/api/commissions/salespeople').then(d => setPeople(d.salespeople || [])).catch(() => {});
  }, [req, canManage]);
  const currentId = doc.salesperson_id || doc.created_by || '';
  return (
    <div className="ops-form" aria-label="Salesperson attribution">
      <span><b>Salesperson:</b> {doc.salesperson_name || 'Creator (default)'}</span>
      {canManage && (
        <select value={currentId} aria-label="Reassign salesperson"
          onChange={async e => {
            try {
              await req(`/api/${kind === 'quote' ? 'quotes' : 'invoices'}/${doc.id}/salesperson`,
                { method: 'PATCH', body: JSON.stringify({ salespersonId: e.target.value }) });
              setMsg('Salesperson updated — commission history moved with it.');
              onChanged?.();
            } catch (err) { setMsg(err.message || 'Could not reassign.'); }
          }}>
          {people.map(p => <option key={p.id} value={p.id}>{p.name} ({p.role})</option>)}
        </select>
      )}
      {msg && <small>{msg}</small>}
    </div>
  );
}

export function DocumentPreview({ kind, doc, settings, t, money, date, onClose, token, req, canPay, onChanged, userRole }) {
  const [current, setCurrent] = useState(doc);
  useEffect(() => { setCurrent(doc); }, [doc]);
  if (!current) return null;
  return (
    <div className="modal-scrim doc-scrim" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="doc-modal">
        <div className="doc-modal-actions">
          <button className="primary-action" onClick={() => window.print()}><Printer size={15} />{t('Print')}</button>
          {token && current.id && <button className="quiet-action" onClick={() => downloadAuthed(token, `/api/${kind === 'quote' ? 'quotes' : 'invoices'}/${current.id}/pdf`, `${current.number}.pdf`)}><Download size={15} />PDF</button>}
          <button className="quiet-action" onClick={onClose}><X size={15} />{t('Close')}</button>
        </div>
        {current._loading && <p className="ops-msg" role="status">Loading full {kind} details…</p>}
        {current._error && <p className="form-error">Could not load full details: {current._error}</p>}
        <div className="print-area">
          <DocumentSheet kind={kind} doc={current} settings={settings} t={t} money={money} date={date} />
        </div>
        {req && current.id && !current._loading && (
          <SalespersonPanel kind={kind} doc={current} req={req} userRole={userRole}
            onChanged={async () => {
              try { const fresh = await req(`/api/${kind === 'quote' ? 'quotes' : 'invoices'}/${current.id}`, { fresh: true }); setCurrent(fresh[kind]); } catch {}
              onChanged?.();
            }} />
        )}
        {kind === 'invoice' && req && current.id && !current._loading && (
          <ZatcaInvoicePanel req={req} invoice={current} token={token} />
        )}
        {kind === 'invoice' && (<>
          <PaymentSummarySection doc={current} money={money} req={req} canPay={canPay} userRole={userRole}
            onChanged={async () => {
              if (req) { try { const fresh = await req(`/api/invoices/${current.id}`, { fresh: true }); setCurrent(fresh.invoice); } catch {} }
              onChanged?.();
            }} />
          {req && current.id && !current._loading && (
            <InstallmentPlanPanel req={req} money={money} date={date} invoice={current}
              canEdit={canPay} canManage={['owner', 'admin', 'manager', 'accountant'].includes(userRole)}
              onChanged={onChanged} />
          )}
        </>)}
      </div>
    </div>
  );
}
