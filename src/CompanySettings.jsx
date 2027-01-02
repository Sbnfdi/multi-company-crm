import { useEffect, useRef, useState } from 'react';
import {
  BadgePercent, Building2, ChevronDown, CreditCard, Download, IdCard, ImagePlus,
  Landmark, LayoutGrid, LockKeyhole, Percent, PlugZap, Printer, ReceiptText,
  Archive, Save, Search, ShieldCheck, Stamp, Timer, Trash2, Users, Warehouse, X,
} from 'lucide-react';
import { downloadAuthed } from './PhaseA.jsx';
import { LANGUAGES, applyLanguage } from './i18n.js';
import { alertDialog, confirmDialog, promptDialog } from './ConfirmDialog.jsx';
import { Approvals, Integrations, PermissionsMatrix } from './PhaseC.jsx';
import TeamManagement from './StaffAccounts.jsx';
import { InstallmentPlanPanel } from './Installments.jsx';
import { CommissionSettings } from './Commissions.jsx';
import { HrSaudiSettings } from './HrSaudi.jsx';
import { PaymentGatewaySettings, InvoicePaymentLinkPanel } from './OnlinePayments.jsx';
import { ZatcaPhase2Settings, ZatcaInvoicePanel } from './ZatcaPhase2.jsx';
import BackupResetPanel from './BackupReset.jsx';
import { CreditNoteButton } from './MoneyActions.jsx';
import { hydrateDocVat, applyInvoiceMoney } from './ui-sync.js';
import { formatRiyadhDateTime, riyadhDateKey } from './riyadh-time.js';

const LOGO_MAX_BYTES = 512 * 1024;
const CURRENCIES = [
  ['USD', '$'], ['PKR', 'Rs'], ['AED', 'د.إ'], ['SAR', 'ر.س'], ['EUR', '€'],
  ['GBP', '£'], ['INR', '₹'], ['QAR', 'ر.ق'], ['KWD', 'د.ك'], ['BDT', '৳'],
];
const DATE_FORMATS = ['DD MMM YYYY', 'DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD'];
const OPEN_KEY = 'fieldnote-settings-open';

function ModuleToggles({ req, canEdit, onModules }) {
  const [modules, setModules] = useState(null);
  const [msg, setMsg] = useState('');
  useEffect(() => { if (req) req('/api/modules').then(d => setModules(d.modules || [])).catch(() => setModules([])); else setModules([]); }, [req]);
  async function flip(m) {
    if (!canEdit) return;
    const next = modules.map(x => x.key === m.key ? { ...x, enabled: !x.enabled, view: !x.enabled && x.view !== false ? x.view : (!x.enabled ? true : false), edit: !x.enabled ? x.edit : false } : x);
    setModules(next); onModules?.(next); // navigation updates immediately
    try {
      const d = await req('/api/modules', { method: 'PUT', body: JSON.stringify({ modules: next.map(x => ({ key: x.key, enabled: x.enabled })) }) });
      setModules(d.modules || next); onModules?.(d.modules || next);
      setMsg(`${m.label} ${m.enabled ? 'turned off — hidden from navigation and blocked in the API.' : 'turned on.'}`);
    } catch (e) { setMsg(e.message); setModules(modules); onModules?.(modules); }
  }
  if (!modules) return <div className="list-skeleton" aria-label="Loading modules"><i /><i /><i /></div>;
  if (!modules.length) return <p className="ops-empty">No modules available for this workspace.</p>;
  const onCount = modules.filter(m => m.enabled).length;
  return <div>
    <p className="settings-card-note">Turn on only what your company uses ({onCount} of {modules.length} on). Disabled modules disappear from navigation and their API is blocked. Settings always stays available.</p>
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <div className="module-toggle-grid">
      {modules.map(m => <label key={m.key} className={`module-toggle${m.enabled ? ' is-on' : ''}`}>
        <span className="module-toggle-label">{m.label}</span>
        <input type="checkbox" className="switch-input" checked={m.enabled} disabled={!canEdit}
          onChange={() => flip(m)} aria-label={`${m.label} module`} />
      </label>)}
    </div>
  </div>;
}

/* One categorized Settings dropdown card: icon chip, title, description,
   status pill and chevron in the header; smooth expand/collapse body. */
function SettingsCard({ id, icon: Icon, title, desc, pill, pillTone, open, onToggle, content }) {
  return (
    <section className={`settings-card${open ? ' is-open' : ''}`} data-settings-card={id}>
      <button type="button" className="settings-card-head" aria-expanded={open}
        aria-controls={`settings-card-${id}`} onClick={() => onToggle(id)}>
        <span className="settings-card-icon" aria-hidden="true"><Icon size={19} strokeWidth={1.9} /></span>
        <span className="settings-card-copy">
          <b>{title}</b>
          <small>{desc}</small>
        </span>
        {pill && <span className={`settings-card-pill${pillTone ? ` ${pillTone}` : ''}`}>{pill}</span>}
        <ChevronDown size={18} className="settings-card-chevron" aria-hidden="true" />
      </button>
      <div className="settings-card-body" id={`settings-card-${id}`} role="region"
        aria-label={title} aria-hidden={!open}>
        <div className="settings-card-body-inner">
          <div className="settings-card-content">{content}</div>
        </div>
      </div>
    </section>
  );
}

export default function CompanySettings({ settings, user, t, money, date, onSave, req, onModules }) {
  const canEdit = ['owner', 'admin'].includes(user.role);
  const [form, setForm] = useState(settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [query, setQuery] = useState('');
  const [openId, setOpenId] = useState(() => {
    try { return localStorage.getItem(OPEN_KEY) || 'branding'; } catch { return 'branding'; }
  });
  const fileRef = useRef(null);

  const dirtyRef = useRef(false);
  // Background settings revalidation must never wipe unsaved edits.
  useEffect(() => { if (!dirtyRef.current) setForm(settings); }, [settings]);
  const set = (key, value) => { dirtyRef.current = true; setForm(f => ({ ...f, [key]: value })); setSaved(false); };
  const toggleCard = id => setOpenId(prev => {
    const next = prev === id ? '' : id;
    try { localStorage.setItem(OPEN_KEY, next); } catch { /* private mode */ }
    return next;
  });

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
      dirtyRef.current = false;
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
    // Sample payment due date follows the reminder-countdown setting
    // below (never a separate fixed 14 days), so the preview cannot
    // show two conflicting dates.
    due_date: riyadhDateKey(new Date(Date.now() + (form.paymentCountdownEnabled === false ? 14 * 864e5 : (form.paymentCountdownValue ?? 7) * (form.paymentCountdownUnit === 'hours' ? 360e4 : 864e5)))),
    subtotal: previewNet, discount: 0, tax: previewTax, tax_rate_bps: previewRateBps,
    total: previewNet + previewTax, paid: 0,
    seller_name: form.sellerLegalName || form.displayName, seller_vat_number: form.vatNumber || '',
    seller_cr_number: form.crNumber || '', seller_address: form.address || '', seller_iban: form.iban || '',
    delivery_charges: 0, terms: '',
    prices_include_vat: form.pricesIncludeVat ? 1 : 0,
    lines: [{ description: 'Sample service', quantity: 1, unit_price: 25000, line_total: previewNet, tax_rate_bps: previewRateBps, tax_amount: previewTax }],
  };

  const saveRow = (
    <div className="settings-card-actions">
      {error && <span className="form-error settings-card-error">{error}</span>}
      {saved && !error && <span className="settings-saved">{t('Settings saved.')}</span>}
      {canEdit && (
        <button className="primary-action" disabled={busy}>
          <Save size={15} />{busy ? t('Saving…') : t('Save settings')}
        </button>
      )}
    </div>
  );
  const formCard = fields => (
    <form onSubmit={submit}>
      <fieldset disabled={!canEdit || busy} className="settings-fields">{fields}</fieldset>
      {saveRow}
    </form>
  );
  const checkRow = (checked, onChange, labelText) => (
    <label className="settings-check">
      <input type="checkbox" checked={checked} onChange={onChange} />
      <span>{labelText}</span>
    </label>
  );

  const vatRate = Number(form.zatcaRateBps ?? 1500) / 100;
  const vatMissing = form.zatcaEnabled !== false && !/^3\d{13}3$/.test(form.vatNumber || '');

  const cards = [
    {
      id: 'branding', icon: Building2, title: t('Company & branding'),
      desc: t('Name, logo, colours, language and currency for this workspace.'),
      pill: form.currencyCode || undefined,
      keywords: 'company name logo colour color language currency date format branding workspace',
      content: formCard(<>
        <label className="work-field"><span>{t('Company name')} *</span>
          <input required={openId === 'branding'} value={form.displayName || ''} onChange={e => set('displayName', e.target.value)} placeholder="Your company name" />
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
            <select value={form.language} onChange={e => { set('language', e.target.value); applyLanguage(e.target.value); }}>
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
      </>),
    },
    {
      id: 'team', icon: Users, title: t('Team & staff logins'),
      desc: t('Add employees, generate usernames and temporary passwords, set roles.'),
      pill: 'Staff logins',
      keywords: 'team staff employee login username password role hr cashier member invite',
      content: <TeamManagement req={req} user={user} t={t} />,
    },
    {
      id: 'invoice', icon: ReceiptText, title: t('Invoice details'),
      desc: t('Address and contact details printed on every invoice and quote.'),
      pill: form.email || form.address ? 'Details set' : 'Add details',
      pillTone: form.email || form.address ? 'ok' : 'warn',
      keywords: 'invoice address phone email website footer tax label billing details print',
      content: formCard(<>
        <label className="work-field"><span>{t('Address')}</span>
          <input value={form.address || ''} onChange={e => set('address', e.target.value)} placeholder="Street, city, country" />
        </label>
        <div className="form-two">
          <label className="work-field"><span>{t('Phone')}</span>
            <input value={form.phone || ''} onChange={e => set('phone', e.target.value)} placeholder="+966 5x xxx xxxx" />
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
        <label className="work-field"><span>{t('Invoice footer')}</span>
          <textarea rows="2" value={form.invoiceFooter || ''} onChange={e => set('invoiceFooter', e.target.value)} placeholder="Thank you for your business. Payment terms: net 14 days." />
        </label>
      </>),
    },
    {
      id: 'tax', icon: Percent, title: 'Tax / ZATCA VAT',
      desc: 'VAT on every invoice with the ZATCA QR code (Saudi Arabia).',
      pill: form.zatcaEnabled === false ? 'VAT off' : vatMissing ? 'VAT number missing' : `VAT ${vatRate}%`,
      pillTone: form.zatcaEnabled === false ? '' : vatMissing ? 'warn' : 'ok',
      keywords: 'tax vat zatca qr saudi registration number seller legal rate',
      content: formCard(<>
        {checkRow(form.zatcaEnabled !== false, e => set('zatcaEnabled', e.target.checked),
          'ZATCA VAT on every invoice (15% default) with ZATCA QR code')}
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
          <div className="form-two">
            <label className="work-field"><span>CR number (commercial registration)</span>
              <input value={form.crNumber || ''} maxLength={20}
                onChange={e => set('crNumber', e.target.value.replace(/[^0-9A-Za-z-]/g, ''))}
                placeholder="1010123456" />
            </label>
            <label className="work-field"><span>IBAN (for invoice payments)</span>
              <input value={form.iban || ''} maxLength={34}
                onChange={e => set('iban', e.target.value.toUpperCase().replace(/[^0-9A-Z ]/g, ''))}
                placeholder="SA03 8000 0000 6080 1016 7519" />
            </label>
          </div>
          {(!form.sellerLegalName || !/^\d{10}$/.test(form.crNumber || '') || !form.address || !/^SA\d{22}$/.test(String(form.iban || '').replace(/\s+/g, ''))) && (
            <div className="form-error">Seller details missing or invalid: {[!form.sellerLegalName && 'seller legal name', !/^\d{10}$/.test(form.crNumber || '') && 'CR number (exactly 10 digits)', !form.address && 'address', !/^SA\d{22}$/.test(String(form.iban || '').replace(/\s+/g, '')) && 'IBAN (valid Saudi IBAN, check digit included)'].filter(Boolean).join(', ')}. ZATCA tax invoices must show the seller legal name, VAT number, CR and address, and customers pay to the IBAN — add them here (address is under Invoice details) before issuing invoices.</div>
          )}
          {vatMissing && (
            <div className="form-error">Add your VAT registration number (15 digits, starting and ending with 3) — ZATCA requires it on every tax invoice and inside the QR code. Invoices will still be created, but the QR will be incomplete until it is added.</div>
          )}
          <div className="form-two">
            <label className="work-field"><span>VAT rate %</span>
              <input type="number" min="0.01" max="100" step="0.01" required value={vatRate}
                onChange={e => set('zatcaRateBps', Math.round(Number(e.target.value || 0) * 100))} placeholder="15" />
            </label>
            {checkRow(!!form.pricesIncludeVat, e => set('pricesIncludeVat', e.target.checked),
              'Prices already include VAT (extract VAT from totals)')}
          </div>
          <p className="ops-msg" role="status" aria-live="polite">Every new invoice (manual, POS, contract, rental, quote conversion) automatically adds VAT and prints the ZATCA QR code. VAT collected is tracked as payable in the ledger (account 2100) and in the VAT summary — it is not sent to ZATCA automatically; your company files and pays it through the ZATCA portal. Until Phase 2 onboarding below is complete this is ZATCA Phase 1 (QR generation) and invoices are not sent to ZATCA; after the production CSID is active, Phase 2 Fatoora clearance (B2B) / reporting (B2C) applies. Turn this off only if the company is not Saudi VAT-registered.</p>
        </>}
        <label className="work-field"><span>Default tax rate % (when ZATCA VAT is off)</span>
          <input type="number" min="0" max="100" step="0.01" value={Number(form.taxRateBps || 0) / 100}
            onChange={e => set('taxRateBps', Math.round(Number(e.target.value || 0) * 100))} placeholder="e.g. 17" />
        </label>
      </>),
    },
    {
      id: 'zatca2', icon: Stamp, title: 'ZATCA Phase 2 (Fatoora)',
      desc: 'CSID onboarding, clearance and reporting with the ZATCA portal.',
      pill: 'Fatoora',
      keywords: 'zatca phase 2 fatoora csid clearance reporting onboarding otp xml',
      content: <ZatcaPhase2Settings req={req} user={user} />,
    },
    {
      id: 'payments', icon: Timer, title: 'Payments & reminder countdown',
      desc: 'Reminder countdown on unpaid invoices, inbox alerts and WhatsApp reminders. Separate from the payment due date.',
      pill: form.paymentCountdownEnabled === false ? 'Off'
        : `${form.paymentCountdownValue ?? 7} ${form.paymentCountdownUnit || 'days'}`,
      pillTone: form.paymentCountdownEnabled === false ? '' : 'ok',
      keywords: 'payment countdown reminder overdue whatsapp unpaid deadline template repeat',
      content: formCard(<>
        {checkRow(form.paymentCountdownEnabled !== false, e => set('paymentCountdownEnabled', e.target.checked),
          'Show a reminder countdown on unpaid invoices and alert the inbox when it expires')}
        {form.paymentCountdownEnabled !== false && <>
          <div className="form-two">
            <label className="work-field"><span>Reminder countdown time</span>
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
          {checkRow(form.paymentAutoWhatsapp !== false, e => set('paymentAutoWhatsapp', e.target.checked),
            'Automatically send a WhatsApp reminder to the customer number saved on the invoice (when WhatsApp is connected)')}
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
          <p className="ops-msg" role="status" aria-live="polite">Two different dates: <b>Payment due</b> is the date the customer must pay by (set on the invoice, from the customer payment terms, or the recurring schedule). <b>Reminder countdown</b> is only the internal alert timer set here — it starts when the invoice is issued and never ends before the payment due date. Example: payment due in 14 days with a 30-day reminder countdown means the customer must pay in 14 days and the team reminder fires at 30 days. Each invoice saves the customer WhatsApp number entered on it, so the automatic reminder goes to that same number. When the countdown ends unpaid, the team gets an inbox alert; if WhatsApp is connected in Integrations and the invoice has a number, the customer is messaged automatically. Changing these settings affects new invoices — use the button below to re-apply to existing unpaid invoices.</p>
          {canEdit && <button type="button" className="row-action settings-inline-action" onClick={async () => {
            try { const d = await req('/api/payment-reminders/recalc', { method: 'POST', body: '{}' }); setSaved(true); setError(''); await alertDialog({ title: 'Reminder countdown re-applied', message: `Reminder countdown re-applied to ${d.updated} unpaid invoice(s).` }); }
            catch (e) { setError(e.message || 'Could not re-apply the reminder countdown.'); }
          }}>Re-apply reminder countdown to existing unpaid invoices</button>}
        </>}
      </>),
    },
    {
      id: 'online-payments', icon: CreditCard, title: 'Online payments',
      desc: 'Accept card payments on invoice payment links and the customer portal.',
      pill: 'Moyasar · Stripe',
      keywords: 'online payment gateway moyasar stripe card payment link checkout keys webhook',
      content: <PaymentGatewaySettings req={req} user={user} />,
    },
    {
      id: 'integrations', icon: PlugZap, title: t('Integrations'),
      desc: 'Your own WhatsApp number, email address and SMS sender.',
      pill: 'WhatsApp · Email · SMS',
      keywords: 'integrations whatsapp email sms provider keys token webhook sender meta',
      content: <Integrations req={req} refresh={() => {}} t={t} />,
    },
    {
      id: 'inventory', icon: Warehouse, title: 'Inventory & tracking',
      desc: 'Serial numbers, batch expiry dates and expired-stock blocking.',
      pill: form.expiredStockBlocked === false ? 'Expiry block off' : 'Expiry block on',
      pillTone: form.expiredStockBlocked === false ? 'warn' : 'ok',
      keywords: 'inventory serial batch expiry tracking warehouse stock fefo expired',
      content: formCard(<>
        {checkRow(form.expiredStockBlocked !== false, e => set('expiredStockBlocked', e.target.checked),
          'Block expired batch stock from sale (recommended)')}
        <p className="ops-msg" role="status" aria-live="polite">Products can be tracked by serial number (one unique serial per unit, chosen at sale) or by batch/lot with an expiry date (sold FEFO — earliest expiry first). Expiry alerts appear on the dashboard and in Inventory at 30 days, 7 days and when expired. With blocking on, expired batches cannot be sold on invoices or POS; turn it off only if you deliberately sell short-dated/expired goods. Expired stock can still be adjusted out (write-off) either way.</p>
      </>),
    },
    {
      id: 'commissions', icon: BadgePercent, title: 'Commissions & sales targets',
      desc: 'Salesperson commission rules, tiers and monthly targets.',
      pill: 'Targets',
      keywords: 'commission salesperson target tier payout sales percent',
      content: <CommissionSettings req={req} money={money} user={user} />,
    },
    {
      id: 'hr-saudi', icon: IdCard, title: 'Saudi HR & payroll (GOSI)',
      desc: 'Iqama expiry, GOSI rates, overtime and biometric attendance keys.',
      pill: 'GOSI',
      keywords: 'hr saudi gosi iqama passport payroll overtime biometric attendance',
      content: <HrSaudiSettings req={req} user={user} />,
    },
    {
      id: 'approvals', icon: Landmark, title: 'Approvals & policies',
      desc: 'Approval thresholds and rules, expense policy limits.',
      pill: 'Rules',
      keywords: 'approvals rules threshold expense policy limit purchase discount approver',
      content: <>
        {formCard(<>
          <label className="work-field"><span>Purchase approval threshold</span>
            <input type="number" min="0" step="0.01" value={Number(form.poApprovalThresholdCents || 0) / 100}
              onChange={e => set('poApprovalThresholdCents', Math.round(Number(e.target.value || 0) * 100))} placeholder="0 = no approval needed" />
          </label>
          <label className="work-field"><span>Expense policy limits (JSON, category: amount in cents)</span>
            <textarea rows="2" value={typeof form.expensePolicy === 'string' ? form.expensePolicy : JSON.stringify(form.expensePolicy || {})}
              onChange={e => { try { set('expensePolicy', JSON.parse(e.target.value || '{}')); } catch { set('expensePolicy', e.target.value); } }}
              placeholder='{"Travel": 5000000}' />
          </label>
        </>)}
        <Approvals req={req} money={money} user={user} refresh={() => {}} t={t} hidePermissions />
      </>,
    },
    {
      id: 'modules', icon: LayoutGrid, title: t('Modules'),
      desc: 'Turn features on or off for this company.',
      pill: 'On / off',
      keywords: 'modules features enable disable toggle navigation',
      content: <ModuleToggles req={req} canEdit={canEdit} onModules={onModules} />,
    },
    ...(user.role === 'owner' ? [{
      id: 'backup', icon: Archive, title: 'Backup, fresh-start reset & restore',
      desc: 'Owner-only: full backup of all your companies, zero business data, restore.',
      pill: 'Owner',
      keywords: 'backup export download reset fresh start zero wipe delete all data restore import owner danger',
      content: <BackupResetPanel req={req} active={openId === 'backup'} />,
    }] : []),
    {
      id: 'permissions', icon: ShieldCheck, title: t('Permissions'),
      desc: 'What each role can view and edit, module by module.',
      pill: 'By role',
      keywords: 'permissions roles access view edit matrix staff hr cashier accountant',
      content: <PermissionsMatrix req={req} canEdit={canEdit} t={t} />,
    },
  ];

  const q = query.trim().toLowerCase();
  const visible = q
    ? cards.filter(c => `${c.title} ${c.desc} ${c.keywords}`.toLowerCase().includes(q))
    : cards;

  return (
    <div className="settings-layout">
      <div className="settings-accordion">
        <div className="settings-accordion-head">
          <div>
            <div className="section-overline">{t('Settings')}</div>
            <h2>{t('Company settings')}</h2>
            <p>{t('Every category in its own dropdown — open one, change it, save it.')}</p>
          </div>
        </div>
        {!canEdit && <div className="settings-locked"><LockKeyhole size={15} />{t('Only owners and administrators can change these settings.')}</div>}
        <label className="settings-search">
          <Search size={16} aria-hidden="true" />
          <input value={query} onChange={e => setQuery(e.target.value)}
            placeholder={t('Search settings — try “VAT”, “team”, “WhatsApp”…')}
            aria-label={t('Search settings')} />
          {query && (
            <button type="button" className="settings-search-clear" aria-label={t('Clear search')}
              onClick={() => setQuery('')}><X size={15} /></button>
          )}
        </label>
        {visible.map(card => (
          <SettingsCard key={card.id} {...card} open={openId === card.id} onToggle={toggleCard} />
        ))}
        {!visible.length && (
          <div className="settings-empty">
            <b>{t('No settings match')} “{query}”</b>
            <p>{t('Try a shorter word, like “tax”, “team” or “payment”.')}</p>
          </div>
        )}
      </div>
      <aside className="settings-preview">
        <div className="section-overline">{t('Live preview')}</div>
        <DocumentSheet kind="invoice" doc={previewDoc} settings={form} t={t} money={money} date={date} />
      </aside>
    </div>
  );
}

export function DocumentSheet({ kind, doc: rawDoc, settings = {}, t, money, date }) {
  // Phase 2: VAT hydrates from settings/bootstrap immediately — a list
  // row without tax fields must never flash VAT (0%) while detail loads.
  const doc = hydrateDocVat(rawDoc, settings);
  const fmtDate = date || (s => (s ? String(s).slice(0, 10) : '—'));
  const riyadh = formatRiyadhDateTime(doc.created_at);
  const subtotal = doc.subtotal !== undefined && doc.subtotal !== null ? Number(doc.subtotal)
    : Math.max(0, Number(doc.total || 0) - Number(doc.tax || 0) + Number(doc.discount || 0) - Number(doc.delivery_charges || 0));
  const contact = doc.contact_name || t('Walk-in customer');
  // Seller identity (Nomika retest 2027-01-02): snapshot first, then the
  // current Settings values — an invoice issued before the seller
  // details were saved must still print them once they exist. A
  // snapshot that is only the workspace display name (the old fallback
  // frozen at issue) never overrides the saved legal name.
  const snapSellerName = doc.seller_name || doc.sellerName || '';
  const sellerLegalName = (snapSellerName && snapSellerName !== settings.displayName
    ? snapSellerName : '') || settings.sellerLegalName || '';
  const sellerName = sellerLegalName || snapSellerName || settings.displayName || '';
  const sellerVat = doc.seller_vat_number || doc.sellerVatNumber || settings.vatNumber || '';
  const sellerCr = doc.seller_cr_number || doc.sellerCrNumber || settings.crNumber || '';
  const sellerAddress = doc.seller_address || doc.sellerAddress || settings.address || '';
  const sellerIban = doc.seller_iban || doc.sellerIban || settings.iban || '';
  return (
    <article className="doc-sheet" style={{ '--brand-primary': settings.primaryColor, '--brand-accent': settings.accentColor }}>
      <header className="doc-sheet-head">
        <div className="doc-brand">
          {settings.logoDataUrl
            ? <img className="doc-logo" src={settings.logoDataUrl} alt={settings.displayName} />
            : <span className="doc-logo-fallback">{(settings.displayName || '?').slice(0, 1).toUpperCase()}</span>}
          <div>
            <small className="doc-seller-label">Seller / البائع</small>
            <b>{sellerName}</b>
            {sellerAddress && <small>{sellerAddress}</small>}
            <small>{[settings.phone, settings.email, settings.website].filter(Boolean).join(' · ')}</small>
            {sellerVat && <small>VAT No. / الرقم الضريبي: {sellerVat}</small>}
            {sellerCr && <small>CR No. / السجل التجاري: {sellerCr}</small>}
            {sellerIban && <small>IBAN: {sellerIban}</small>}
          </div>
        </div>
        <div className="doc-title">
          <span>{kind === 'quote' ? t('Quote') : t('Tax Invoice')}</span>
          <b>{doc.number}</b>
          <small>{t('Date')}: {riyadh || fmtDate(doc.created_at?.slice(0, 10))}</small>
          {kind === 'invoice' && doc.due_date && <small>{t('Payment due')}: {fmtDate(doc.due_date)}</small>}
          {kind === 'quote' && doc.valid_until && <small>{t('Valid until')}: {fmtDate(doc.valid_until)}</small>}
          {kind === 'quote' && <small>{t('Status')}: {doc.status}</small>}
          {doc.status === 'void' && <small className="doc-void"><b>VOID — nothing to collect</b></small>}
        </div>
      </header>
      <div className="doc-meta">
        <span><small>{kind === 'quote' ? t('Prepared for') : t('Billed to')}</small><b>{contact}</b>
          {doc.contact_organization && <small>{doc.contact_organization}</small>}
          {(doc.buyer_vat_number || doc.contact_vat_number) &&
            <small>Buyer VAT No. / الرقم الضريبي للمشتري: {doc.buyer_vat_number || doc.contact_vat_number}</small>}
          {(doc.customer_phone || doc.contact_phone) &&
            <small>WhatsApp +{String(doc.customer_phone || doc.contact_phone).replace(/[^0-9]/g, '')}</small>}</span>
        <span className="doc-meta-details"><small>{t('Details')}</small>
          <b>{doc.number}</b>
          <small>{t('Currency')}: {doc.currency}{Number(doc.prices_include_vat) === 1 ? ` · ${t('Prices include VAT')}` : ''}</small>
          {doc.created_at && <small>Asia/Riyadh time</small>}</span>
      </div>
      <table className="doc-lines">
        <thead><tr>
          <th>{t('Description')}</th><th>{t('Quantity')}</th><th>{t('Unit price')}</th><th>{t('Discount')}</th><th>VAT / الضريبة</th><th>{t('Amount')} (net)</th>
        </tr></thead>
        <tbody>
          {doc._loading && !(doc.lines || []).length && <tr><td colSpan="6">Loading line items…</td></tr>}
          {(doc.lines || []).map((line, i) => (
            <tr key={i}>
              <td>{line.description}</td>
              <td>{Number(line.quantity)}</td>
              <td>{money(line.unit_price, doc.currency)}</td>
              <td>{Number(line.discount) > 0 ? `−${money(line.discount, doc.currency)}` : '—'}</td>
              <td>{money(line.tax_amount || 0, doc.currency)}</td>
              <td>{money(line.line_total, doc.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="doc-bottom">
      <div className="doc-pay">
        {sellerIban && <div className="doc-iban"><small>{t('Pay to IBAN')}</small><b>{sellerIban}</b>{sellerName && <small>{sellerName}</small>}</div>}
      </div>
      <div className="doc-totals">
        <span><small>{t('Subtotal')}</small><b>{money(subtotal, doc.currency)}</b></span>
        {(() => { const lineDisc = (doc.lines || []).reduce((n, l) => n + Number(l.discount || 0), 0); const docDisc = Math.max(0, Number(doc.discount || 0) - lineDisc); return <>
          {lineDisc > 0 && <span><small>{t('Line discounts')}</small><b>−{money(lineDisc, doc.currency)}</b></span>}
          {docDisc > 0 && <span><small>{t('Total discount')}</small><b>−{money(docDisc, doc.currency)}</b></span>}
        </>; })()}
        {Number(doc.delivery_charges) > 0 && <span><small>{t('Delivery charges')}</small><b>{money(doc.delivery_charges, doc.currency)}</b></span>}
        {(Number(doc.tax) > 0 || (kind === 'invoice' && settings.zatcaEnabled !== false)) &&
          <span><small>{settings.zatcaEnabled !== false ? `VAT (${(Number(doc.tax_rate_bps || 0) / 100).toFixed(2).replace(/\.00$/, '')}%) / ضريبة القيمة المضافة` : `${settings.taxLabel || 'Tax'} (${(Number(doc.tax_rate_bps || 0) / 100).toFixed(2)}%)`}</small><b>{money(doc.tax, doc.currency)}</b></span>}
        <span className="doc-total"><small>{t('Total')} ({doc.currency})</small><b>{money(doc.total, doc.currency)}</b></span>
      </div>
      {kind === 'invoice' && (settings.zatcaEnabled !== false || doc.zatca_qr_image) && (
        <div className="doc-zatca" style={{ display: 'flex', gap: 16, alignItems: 'center', marginTop: 16 }}>
          {doc.zatca_qr_image
            ? <img src={doc.zatca_qr_image} alt="ZATCA QR code" width="110" height="110" />
            : <span style={{ width: 110, height: 110, border: '1px dashed #999', display: 'grid', placeItems: 'center', fontSize: 12, textAlign: 'center' }}>ZATCA QR</span>}
          <span>
            <b>{/^3\d{13}3$/.test(sellerVat || '')
              ? 'ZATCA QR code / رمز الاستجابة السريعة'
              : 'ZATCA QR INCOMPLETE — add the seller VAT number in Settings'}</b>
            <small style={{ display: 'block' }}>Scan to verify seller, VAT number, total and VAT amount. / امسح للتحقق من البائع والرقم الضريبي والإجمالي وقيمة الضريبة.</small>
            <small style={{ display: 'block' }}>VAT payable to ZATCA: {money(doc.tax, doc.currency)} — filed and paid via the ZATCA portal.</small>
            {Number(doc.prices_include_vat) === 1 && <small style={{ display: 'block' }}>Prices include VAT. / الأسعار شاملة ضريبة القيمة المضافة.</small>}
          </span>
        </div>
      )}
      </div>
      {(() => { const missing = [
          ...(settings.zatcaEnabled !== false && !/^3\d{13}3$/.test(sellerVat || '') ? ['VAT number'] : []),
          ...(!sellerLegalName ? ['seller legal name'] : []),
          ...(!/^\d{10}$/.test(sellerCr || '') ? ['CR number'] : []),
          ...(!sellerAddress ? ['address'] : []),
          ...(!/^SA\d{22}$/.test(String(sellerIban || '').replace(/\s+/g, '')) ? ['IBAN'] : []),
        ]; return (doc.terms || settings.invoiceFooter || missing.length || sellerIban) ? (
        <footer className="doc-foot">
          {doc.terms && <p>{t('Terms')}: {doc.terms}</p>}
          {sellerIban && <p>Pay to IBAN: {sellerIban}</p>}
          {settings.invoiceFooter && <p>{settings.invoiceFooter}</p>}
          {missing.length > 0 && <p className="seller-warning">Warning: seller {missing.join(', ')} not set in Settings — add before issuing.</p>}
        </footer>) : null; })()}
    </article>
  );
}

const sanitizeMoneyInput = v => { let x = String(v ?? '').replace(/[^0-9.]/g, ''); const i = x.indexOf('.'); if (i >= 0) x = x.slice(0, i + 1) + x.slice(i + 1).replaceAll('.', '').slice(0, 2); return x; };
const round2 = v => Math.round(Number(v || 0) * 100) / 100;

export function PaymentSummarySection({ doc, money, req, canPay, onChanged, userRole }) {
  const [current, setCurrent] = useState(doc);
  const [form, setForm] = useState({ amount: '', method: 'cash', paymentDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()), reference: '', note: '' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const busyRef = useRef(false);
  const idemRef = useRef(null);
  useEffect(() => { setCurrent(doc); setForm(f => ({ ...f, amount: '' })); idemRef.current = null; }, [doc]);
  const sum = current.paymentSummary || {
    total: Number(current.total || 0), paidSoFar: Number(current.paid || 0),
    credited: Number(current.credited || 0),
    pending: current.status === 'void' ? 0 : Math.max(0, Number(current.total || 0) - Number(current.paid || 0) - Number(current.credited || 0)),
    percentPaid: 0, percentSettled: 0, statusLabel: current.status,
  };
  const history = current.paymentHistory || [];
  async function record(e) {
    e.preventDefault();
    if (!req || busy || busyRef.current) return;
    busyRef.current = true;
    setBusy(true); setMsg('');
    // Phase 2: totals move optimistically on submit (rolled back on
    // error), then the fresh server invoice replaces them exactly.
    const amountCents = Math.round(round2(form.amount) * 100);
    const before = current;
    const optimistic = applyInvoiceMoney(current, { paid: sum.paidSoFar + amountCents });
    setCurrent(optimistic);
    onChanged?.({ invoiceId: current.id, amountCents, paid: optimistic.paid, credited: optimistic.credited, pending: optimistic.pending, status: optimistic.status, optimistic: true });
    try {
      await req(`/api/invoices/${current.id}/payments`, {
        method: 'POST',
        body: JSON.stringify({
          amount: round2(form.amount), method: form.method,
          paymentDate: form.paymentDate || undefined,
          reference: form.reference || undefined, note: form.note || undefined,
          idempotencyKey: idemRef.current || (idemRef.current = 'detail-' + (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2))),
        }),
      });
      const fresh = await req(`/api/invoices/${current.id}`, { fresh: true });
      setCurrent(fresh.invoice);
      setForm(f => ({ ...f, amount: '', reference: '', note: '' })); idemRef.current = null;
      setMsg('Payment recorded — Paid / Pending updated.');
      onChanged?.({ invoiceId: current.id, amountCents, paid: fresh.invoice.paymentSummary?.paidSoFar ?? fresh.invoice.paid, credited: fresh.invoice.paymentSummary?.credited ?? fresh.invoice.credited, pending: fresh.invoice.paymentSummary?.pending, status: fresh.invoice.status });
    } catch (err) { setCurrent(before); onChanged?.({ invoiceId: before.id, amountCents: -amountCents, paid: before.paymentSummary?.paidSoFar ?? before.paid, credited: before.paymentSummary?.credited ?? before.credited, pending: before.paymentSummary?.pending, status: before.status, rollback: true }); setMsg(err.message || 'Could not record the payment.'); }
    finally { busyRef.current = false; setBusy(false); }
  }
  return (
    <section className="payment-summary" aria-label="Payment summary">
      <div className="payment-summary-head">
        <div>
          <div className="section-overline">PAYMENT SUMMARY</div>
          <h3>{current.status === 'void' ? 'Void — nothing to collect' : sum.pending > 0 ? (sum.paidSoFar > 0 ? 'Partially paid' : 'Unpaid') : 'Paid in full'}</h3>
          {sum.pending > 0 && <p>Payment due: {current.due_date ? String(current.due_date).slice(0, 10) : 'not set'}
            {current.payment_deadline && (new Date(current.payment_deadline) < new Date()
              ? ` · ⚠ Reminder countdown ended ${formatRiyadhDateTime(current.payment_deadline)}`
              : ` · ⏳ Reminder countdown ends ${formatRiyadhDateTime(current.payment_deadline)}`)}</p>}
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
      {canPay && req && current.status !== 'void' && sum.pending > 0 && (
        <form className="payment-record-form" onSubmit={record}>
          <h4>Record payment</h4>
          <div className="payment-record-grid">
            <label>Amount received
              <input required type="number" min="0.01" step="0.01" max={(sum.pending / 100).toFixed(2)}
                value={form.amount} onChange={e => { idemRef.current = null; setForm({ ...form, amount: sanitizeMoneyInput(e.target.value) }); }}
                onBlur={e => setForm(f => ({ ...f, amount: e.target.value === '' ? '' : round2(e.target.value).toFixed(2) }))}
                placeholder="Type amount received" />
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
          {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
          <button className="primary-action" disabled={busy}>{busy ? 'Recording…' : 'Record payment'}</button>
        </form>
      )}
      {req && current.status !== 'void' && canPay && (
        <div className="modal-actions invoice-danger-actions">
          <button type="button" className="quiet-action danger" disabled={busy} onClick={async () => {
            const hasMoney = sum.paidSoFar > 0 || sum.credited > 0;
            if (hasMoney && !['owner', 'admin', 'manager'].includes(userRole)) { setMsg('This invoice already has payments or credits, so only a manager, admin or owner can void it.'); return; }
            const reason = await promptDialog({ title: `Void ${current.number}?`, message: `Stock returns to inventory and the sale journal is reversed.${hasMoney ? ' Collected money becomes a refund payable.' : ''} Reason (optional):`, confirmLabel: 'Void invoice', danger: true });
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
              if (!(await confirmDialog({ title: `Delete ${current.number} permanently?`, message: 'Stock and journal entries are reversed first.', confirmLabel: 'Delete', danger: true }))) return;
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
      {current.status === 'void' && <p className="ops-msg" role="status" aria-live="polite">This invoice is void. Stock and journal entries were reversed; it no longer counts in totals.</p>}
      {msg && !(canPay && req && sum.pending > 0) && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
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
      <div className="doc-modal" role="dialog" aria-modal="true" aria-label="Document preview" onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
        <div className="doc-modal-actions">
          <button className="primary-action" onClick={() => window.print()}><Printer size={15} />{t('Print')}</button>
          {token && current.id && <button className="quiet-action" onClick={() => downloadAuthed(token, `/api/${kind === 'quote' ? 'quotes' : 'invoices'}/${current.id}/pdf`, `${current.number}.pdf`)}><Download size={15} />PDF</button>}
          {kind === 'invoice' && req && current.id && !current._loading && ['owner', 'admin', 'manager', 'accountant'].includes(userRole) && (
            <CreditNoteButton invoice={current} req={req} money={money} className="quiet-action"
              onChanged={async cn => {
                try { const fresh = await req(`/api/invoices/${current.id}`, { fresh: true }); setCurrent(fresh.invoice); } catch {}
                onChanged?.(cn && cn.amount !== undefined
                  ? { invoiceId: current.id, creditedDelta: Number(cn.amount || 0), pending: cn.pending }
                  : cn);
              }} />
          )}
          <button className="quiet-action" onClick={onClose}><X size={15} />{t('Close')}</button>
        </div>
        {current._loading && <p className="ops-msg" role="status" aria-live="polite">Loading full {kind} details…</p>}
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
            onChanged={async payload => {
              // Optimistic payloads sync the list behind the modal at
              // once; the fresh fetch then confirms the exact figures.
              if (payload?.optimistic || payload?.rollback) { onChanged?.(payload); return; }
              if (req) { try { const fresh = await req(`/api/invoices/${current.id}`, { fresh: true }); setCurrent(fresh.invoice); } catch {} }
              onChanged?.(payload);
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
