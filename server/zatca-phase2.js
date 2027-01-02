// Phase Q8: ZATCA Phase 2 (Fatoora) integration.
//
// Per company (one EGS unit): Settings onboarding (generate secp256k1 key
// pair + CSR, enter the OTP from the Fatoora portal, compliance CSID,
// compliance checks, production CSID), UBL 2.1 signed documents (standard
// B2B clearance / simplified B2C reporting, credit + debit notes), ICV/PIH
// hash chain, per-document status and a retry queue. Stamp private key and
// CSID tokens/secrets are AES-256-GCM encrypted at rest
// (integration-crypto.js) and only masked hints leave the API. The OTP is
// used once for the compliance CSID request and never stored.
//
// Honest labelling: live clearance/reporting needs the company's own ZATCA
// portal onboarding (VAT registration + OTP) and an active production
// CSID. Until then invoices stay Phase 1 (VAT + 5-tag QR) and every status
// payload says so. ZATCA_API_BASE_URL overrides the environment base URL
// (used by the smoke suite's local mock; no real ZATCA calls in tests).
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from './db.js';
import { encryptSecret, decryptSecret, secretHint } from './integration-crypto.js';
import { zatcaQrDataUrl, isSaudiVatNumber, isSaudiCrNumber, isSaudiIban } from './zatca.js';
import {
  ZATCA_ENVIRONMENTS, ZATCA_PATHS, INITIAL_PIH, generateStampKeyPair, buildCsr,
  egsSerialNumber, buildUblDocument, signUblDocument, certificateInfo,
} from './zatca-ubl.js';

let helpers = {};
const err = (status, message, code) => Object.assign(new Error(message), { status, code });
const wrap = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message, code: e.code || undefined, missing: e.missing || undefined });
    console.error('zatca phase2 failed', e);
    res.status(500).json({ error: 'ZATCA Phase 2 request failed. Please try again.' });
  }
};
// Serialize document generation per company so ICV/PIH chain assignment is
// strictly sequential (single-process mutex; UNIQUE(company_id, icv) in the
// DB is the backstop).
const locks = new Map();
function withCompanyLock(companyId, fn) {
  const prior = locks.get(companyId) || Promise.resolve();
  const run = prior.then(fn, fn);
  locks.set(companyId, run.catch(() => {}));
  return run;
}

async function settingsRow(companyId) {
  return (await db.execute({ sql: 'SELECT * FROM zatca_phase2_settings WHERE company_id=?', args: [companyId] })).rows[0]
    || { company_id: companyId, environment: 'sandbox', enabled: 0, auto_submit: 0, invoice_types: '1100',
      csid_status: 'not_started', compliance_results_json: '[]', last_icv: 0, last_hash: '' };
}
async function saveSettings(companyId, fields, userId) {
  const cols = Object.keys(fields);
  const existing = (await db.execute({ sql: 'SELECT company_id FROM zatca_phase2_settings WHERE company_id=?', args: [companyId] })).rows[0];
  if (!existing) {
    await db.execute({ sql: `INSERT INTO zatca_phase2_settings(company_id,${cols.join(',')},updated_by) VALUES(?,${cols.map(() => '?').join(',')},?)`,
      args: [companyId, ...cols.map(c => fields[c]), userId || null] });
  } else if (cols.length) {
    await db.execute({ sql: `UPDATE zatca_phase2_settings SET ${cols.map(c => `${c}=?`).join(',')},updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE company_id=?`,
      args: [...cols.map(c => fields[c]), userId || null, companyId] });
  }
  return settingsRow(companyId);
}
const isActive = row => Number(row.enabled) === 1 && row.csid_status === 'active' && !!row.production_csid_enc;
// Saudi national-address formats ZATCA validates in the UBL address:
// building number is 4 digits, postal code is 5 digits. Presence alone
// used to pass here and then fail clearance/reporting at ZATCA.
function structuredAddressMissing(row) {
  const missing = [];
  if (!row.street) missing.push('seller street');
  if (!/^\d{4}$/.test(row.building_number || '')) missing.push('seller building number (4 digits)');
  if (!row.district) missing.push('seller district');
  if (!row.city) missing.push('seller city');
  if (!/^\d{5}$/.test(row.postal_code || '')) missing.push('seller postal code (5 digits)');
  return missing;
}
export function phase2State(row, companySettings = {}) {
  const active = isActive(row);
  const missing = [];
  if (!isSaudiVatNumber(companySettings.vatNumber)) missing.push('VAT registration number — 15 digits starting and ending with 3 (Settings → Tax / ZATCA VAT)');
  if (!(companySettings.sellerLegalName || companySettings.displayName)) missing.push('seller legal name (Settings → Tax / ZATCA VAT)');
  if (!isSaudiCrNumber(companySettings.crNumber)) missing.push('CR number — exactly 10 digits (Settings → Tax / ZATCA VAT)');
  if (!companySettings.address) missing.push('seller address printed on invoices (Settings → Invoice details)');
  if (!isSaudiIban(companySettings.iban)) missing.push('valid Saudi IBAN for invoice payments — SA + 22 digits with check digit (Settings → Tax / ZATCA VAT)');
  if (structuredAddressMissing(row).length)
    missing.push('structured seller address (street, 4-digit building number, district, city, 5-digit postal code)');
  if (row.csid_status !== 'active') missing.push('production CSID (complete Fatoora onboarding with a portal OTP)');
  const productionExpiresAt = row.production_csid_expires_at || '';
  const csidExpired = !!(productionExpiresAt && new Date(productionExpiresAt) <= new Date());
  const csidExpiringSoon = !csidExpired && !!(productionExpiresAt
    && new Date(productionExpiresAt) - Date.now() < 30 * 864e5);
  if (csidExpired) missing.push(`production CSID expired ${productionExpiresAt.slice(0, 10)} — reset onboarding and re-onboard with a new portal OTP`);
  else if (csidExpiringSoon) missing.push(`production CSID expires ${productionExpiresAt.slice(0, 10)} — plan renewal/re-onboarding before then`);
  const env = row.environment || 'sandbox';
  return {
    phase: active ? 'phase2' : 'phase1',
    phaseLabel: active
      ? `ZATCA Phase 2 active (${env}) — standard invoices are cleared, simplified invoices reported to Fatoora.`
        + (env === 'sandbox' ? ' Sandbox only: submissions have no legal effect; onboard again in production for live invoices.' : '')
        + (csidExpired ? ' WARNING: the production CSID certificate has expired — submissions will be rejected until re-onboarding.' : '')
      : 'ZATCA Phase 1 only — VAT + QR generation. Phase 2 clearance/reporting starts after Fatoora onboarding (VAT registration + portal OTP + production CSID); invoices are not sent to ZATCA yet.',
    environment: env,
    // Effective base URL, including the test/mock override — never show
    // the official URL while calls actually go somewhere else.
    baseUrl: baseUrlFor(row),
    baseUrlOverridden: !!process.env.ZATCA_API_BASE_URL,
    enabled: Number(row.enabled) === 1,
    autoSubmit: Number(row.auto_submit) === 1,
    invoiceTypes: row.invoice_types || '1100',
    organizationUnit: row.organization_unit || '', commonName: row.common_name || '',
    street: row.street || '', buildingNumber: row.building_number || '',
    district: row.district || '', city: row.city || '', postalCode: row.postal_code || '',
    countrySubentity: row.country_subentity || '', industry: row.industry || '',
    csidStatus: row.csid_status || 'not_started',
    serialNumber: row.serial_number || '',
    csrPem: row.csr_pem || '', publicKeyPem: row.public_key_pem || '',
    hasPrivateKey: !!row.private_key_enc,
    complianceCsidHint: row.compliance_csid_hint || null,
    productionCsidHint: row.production_csid_hint || null,
    complianceCsidExpiresAt: row.compliance_csid_expires_at || '',
    productionCsidExpiresAt: productionExpiresAt,
    csidExpired, csidExpiringSoon,
    complianceRequestId: row.compliance_request_id || '',
    complianceResults: safeJson(row.compliance_results_json, []),
    lastIcv: Number(row.last_icv || 0),
    sellerVatNumber: companySettings.vatNumber || '',
    sellerLegalName: companySettings.sellerLegalName || companySettings.displayName || '',
    sellerCrNumber: companySettings.crNumber || '',
    sellerIban: companySettings.iban || '',
    missingSetup: missing,
    onboardingSteps: [
      { key: 'details', label: 'Seller VAT number, legal name, CR, address, IBAN and structured address', done: !missing.some(m => !m.startsWith('production')) },
      { key: 'csr', label: 'Generate EGS key pair + CSR', done: !!row.csr_pem },
      { key: 'compliance_csid', label: 'Enter Fatoora portal OTP → compliance CSID', done: !!row.compliance_csid_enc },
      { key: 'compliance_checks', label: 'Pass ZATCA compliance checks (sample documents)', done: ['compliance_passed', 'active'].includes(row.csid_status) },
      { key: 'production_csid', label: 'Request production CSID', done: row.csid_status === 'active' && !csidExpired },
    ],
  };
}
const safeJson = (s, fallback) => { try { return JSON.parse(s || ''); } catch { return fallback; } };
const publicDocument = r => r ? ({
  id: r.id, invoiceId: r.invoice_id, creditNoteId: r.credit_note_id,
  documentType: r.document_type, subtype: r.subtype, number: r.number,
  uuid: r.uuid, icv: Number(r.icv), pih: r.pih, invoiceHash: r.invoice_hash,
  status: r.status, environment: r.environment,
  errors: safeJson(r.errors_json, []), warnings: safeJson(r.warnings_json, []),
  attempts: Number(r.attempts || 0), nextRetryAt: r.next_retry_at,
  lastAttemptAt: r.last_attempt_at, submittedAt: r.submitted_at,
  qrPayload: r.qr_payload, hasClearedXml: !!r.cleared_xml,
  createdAt: r.created_at, updatedAt: r.updated_at,
}) : null;

// ------------------------------------------------------------ Fatoora HTTP
function baseUrlFor(row) {
  return (process.env.ZATCA_API_BASE_URL || ZATCA_ENVIRONMENTS[row.environment || 'sandbox'].baseUrl).replace(/\/$/, '');
}
async function zatcaFetch(row, path, { body, token, secret, otp, clearance = false } = {}) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'Accept-Version': 'V2' };
  if (otp) headers.OTP = otp;
  if (token) headers.Authorization = `Basic ${Buffer.from(`${token}:${secret || ''}`).toString('base64')}`;
  if (clearance) headers['Clearance-Status'] = '1';
  let response;
  try {
    response = await fetch(baseUrlFor(row) + path, {
      method: 'POST', headers, body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw err(502, `Could not reach ZATCA Fatoora (${e.name === 'TimeoutError' ? 'timeout' : 'network error'}). The document stays queued for retry.`, 'ZATCA_NETWORK');
  }
  const text = await response.text();
  let data = {};
  try { data = JSON.parse(text || '{}'); } catch { data = { raw: text.slice(0, 500) }; }
  return { status: response.status, data };
}
function validationMessages(data, key) {
  const list = data?.validationResults?.[key] || data?.[key] || [];
  return (Array.isArray(list) ? list : [list]).map(m =>
    typeof m === 'string' ? m : [m.code, m.message].filter(Boolean).join(': ') || JSON.stringify(m)).filter(Boolean);
}
// CSID certificate expiry (ISO) for readiness warnings; '' when the
// token is not a parseable certificate (mock/opaque) — never guessed.
const certExpiryIso = token => {
  try {
    const info = certificateInfo(token);
    const d = info?.validTo ? new Date(info.validTo) : null;
    return d && !Number.isNaN(d.getTime()) ? d.toISOString() : '';
  } catch { return ''; }
};
const scrubSecrets = (messages, secrets) => messages.map(m => {
  let out = String(m);
  for (const s of secrets) if (s && s.length > 8) out = out.split(s).join('[redacted]');
  return out.slice(0, 500);
});

// ------------------------------------------------------------- generation
function sellerFrom(row, companySettings, snapshot = {}) {
  return {
    name: snapshot.name || companySettings.sellerLegalName || companySettings.displayName || '',
    vatNumber: snapshot.vatNumber || companySettings.vatNumber || '',
    crNumber: snapshot.crNumber || companySettings.crNumber || '',
    address: { street: row.street, buildingNumber: row.building_number, district: row.district,
      city: row.city, postalCode: row.postal_code, countrySubentity: row.country_subentity, country: 'SA' },
  };
}
function missingSellerFields(row, companySettings, snapshot = {}) {
  // Snapshot = identity printed on the invoice at issue; it wins over
  // current settings so the signed XML/QR match the paper document.
  const vatNumber = snapshot.vatNumber || companySettings.vatNumber;
  const legalName = snapshot.name || companySettings.sellerLegalName || companySettings.displayName;
  const crNumber = snapshot.crNumber || companySettings.crNumber;
  const missing = [];
  if (!isSaudiVatNumber(vatNumber)) missing.push('seller VAT registration number (15 digits starting and ending with 3)');
  if (!legalName) missing.push('seller legal name');
  if (!isSaudiCrNumber(crNumber)) missing.push('seller CR number (exactly 10 digits, Settings → Tax / ZATCA VAT)');
  missing.push(...structuredAddressMissing(row));
  return missing;
}
function missingBuyerFields(buyer) {
  const missing = [];
  if (!buyer.name) missing.push('buyer name');
  if (!isSaudiVatNumber(buyer.vatNumber)) missing.push('buyer VAT registration number (15 digits starting and ending with 3) for a standard B2B invoice');
  const a = buyer.address || {};
  if (!a.street) missing.push('buyer street');
  if (!/^\d{4}$/.test(a.buildingNumber || '')) missing.push('buyer building number (4 digits)');
  if (!a.district) missing.push('buyer district');
  if (!a.city) missing.push('buyer city');
  if (!/^\d{5}$/.test(a.postalCode || '')) missing.push('buyer postal code (5 digits)');
  return missing;
}
const issueParts = value => {
  const d = value ? new Date(String(value).includes('T') ? value : `${String(value).replace(' ', 'T')}Z`) : new Date();
  const iso = (Number.isNaN(d.getTime()) ? new Date() : d).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 19), timestamp: iso.slice(0, 19) };
};

async function loadInvoice(companyId, invoiceId, identity) {
  const scope = identity && helpers.branchClause ? helpers.branchClause(identity, 'i.') : { sql: '', args: [] };
  const inv = (await db.execute({ sql: `SELECT i.*, c.name AS contact_name, c.organization AS contact_organization
    FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id
    WHERE i.id=? AND i.company_id=?${scope.sql}`, args: [invoiceId, companyId, ...scope.args] })).rows[0];
  if (!inv) return null;
  const lines = (await db.execute({ sql: 'SELECT * FROM invoice_lines WHERE invoice_id=? ORDER BY rowid', args: [invoiceId] })).rows;
  return { inv, lines };
}

// Generate (once) + persist the signed document. Retries reuse the exact
// same UUID/ICV/PIH/XML, so resubmission is idempotent.
async function generateDocument(identity, { kind, invoiceId, creditNoteId = null, input = {} }) {
  return withCompanyLock(identity.companyId, async () => {
    const row = await settingsRow(identity.companyId);
    const companySettings = await helpers.getCompanySettings(identity.companyId);
    if (!isActive(row))
      throw err(409, 'ZATCA Phase 2 is not active for this company yet (no production CSID). This invoice stays Phase 1 — complete Fatoora onboarding in Settings first.', 'ZATCA_PHASE1');
    const privateKeyPem = decryptSecret(identity.companyId, 'zatca_private_key', row.private_key_enc);
    const productionToken = decryptSecret(identity.companyId, 'zatca_production_csid', row.production_csid_enc);
    if (!privateKeyPem || !productionToken)
      throw err(409, 'Saved ZATCA credentials could not be decrypted (encryption key changed?). Re-run onboarding in Settings.', 'ZATCA_CREDENTIALS');

    // Idempotent generation for invoices / credit notes.
    if (kind === 'invoice') {
      const existing = (await db.execute({ sql: "SELECT * FROM zatca_documents WHERE company_id=? AND invoice_id=? AND document_type='invoice'", args: [identity.companyId, invoiceId] })).rows[0];
      if (existing) return existing;
    }
    if (kind === 'credit_note') {
      const existing = (await db.execute({ sql: 'SELECT * FROM zatca_documents WHERE company_id=? AND credit_note_id=?', args: [identity.companyId, creditNoteId] })).rows[0];
      if (existing) return existing;
    }

    const snapshotOf = inv => ({ name: inv.seller_name || '', vatNumber: inv.seller_vat_number || '',
      crNumber: inv.seller_cr_number || '' });
    const assertSeller = inv => {
      const missingSeller = missingSellerFields(row, companySettings, snapshotOf(inv));
      if (missingSeller.length)
        throw Object.assign(err(422, `Complete the ZATCA seller details first: ${missingSeller.join(', ')}.`, 'ZATCA_SETUP'), { missing: missingSeller });
    };
    let docInput;
    if (kind === 'invoice') {
      const loaded = await loadInvoice(identity.companyId, invoiceId, identity);
      if (!loaded) throw err(404, 'Invoice not found.');
      const { inv, lines } = loaded;
      if (inv.status === 'void') throw err(409, 'A void invoice cannot be submitted to ZATCA.');
      assertSeller(inv);
      if ((inv.currency || 'SAR') !== 'SAR')
        throw err(422, `ZATCA documents must be in SAR; this invoice is ${inv.currency}.`, 'ZATCA_CURRENCY');
      const buyerVat = inv.buyer_vat_number || '';
      const subtype = input.subtype || (buyerVat ? 'standard' : 'simplified');
      const buyer = { name: input.buyerName || inv.contact_organization || inv.contact_name || '',
        vatNumber: buyerVat, address: input.buyerAddress || null };
      if (subtype === 'standard') {
        const missing = missingBuyerFields(buyer);
        if (missing.length) throw Object.assign(err(422,
          `A standard (B2B) ZATCA invoice needs: ${missing.join(', ')}. Add the buyer address and submit again.`, 'ZATCA_BUYER'), { missing });
      }
      docInput = { documentType: 'invoice', subtype, number: inv.number, branchId: inv.branch_id,
        issuedAt: inv.created_at, currency: 'SAR', seller: sellerFrom(row, companySettings, snapshotOf(inv)), buyer,
        lines: lines.map(l => ({ description: l.description, quantity: Number(l.quantity),
          lineTotalCents: Number(l.line_total), taxRateBps: Number(l.tax_rate_bps || 0),
          taxAmountCents: Number(l.tax_amount || 0) })),
        discountCents: Number(inv.discount || 0), deliveryCents: Number(inv.delivery_charges || 0), subtotalCents: Number(inv.subtotal),
        taxCents: Number(inv.tax || 0), totalCents: Number(inv.total) };
    } else {
      // Credit / debit note against an invoice.
      let noteNumber, amountCents, taxCents, reason, issuedAt, inv;
      if (kind === 'credit_note') {
        const cn = (await db.execute({ sql: 'SELECT * FROM credit_notes WHERE id=? AND company_id=?', args: [creditNoteId, identity.companyId] })).rows[0];
        if (!cn) throw err(404, 'Credit note not found.');
        const loaded = await loadInvoice(identity.companyId, cn.invoice_id, identity);
        if (!loaded) throw err(404, 'Invoice not found.');
        inv = loaded.inv; noteNumber = cn.number; amountCents = Number(cn.amount);
        taxCents = Number(cn.tax_amount || 0); reason = cn.reason || 'Credit note'; issuedAt = cn.created_at;
        invoiceId = cn.invoice_id;
      } else {
        const loaded = await loadInvoice(identity.companyId, invoiceId, identity);
        if (!loaded) throw err(404, 'Invoice not found.');
        inv = loaded.inv;
        amountCents = Math.round(Number(input.amount) * 100);
        if (!(amountCents > 0)) throw err(400, 'Enter a positive debit note amount.');
        const rate = Number(inv.tax_rate_bps || 0);
        taxCents = Number(inv.tax) > 0 && rate > 0 ? Math.round(amountCents * rate / (10000 + rate)) : 0;
        reason = input.reason || 'Debit note'; issuedAt = new Date().toISOString();
        const count = (await db.execute({ sql: "SELECT COUNT(*) AS n FROM zatca_documents WHERE company_id=? AND invoice_id=? AND document_type='debit_note'", args: [identity.companyId, invoiceId] })).rows[0].n;
        noteNumber = `${inv.number}-DN${Number(count) + 1}`;
      }
      if ((inv.currency || 'SAR') !== 'SAR')
        throw err(422, `ZATCA documents must be in SAR; this invoice is ${inv.currency}.`, 'ZATCA_CURRENCY');
      assertSeller(inv);
      const buyerVat = inv.buyer_vat_number || '';
      const subtype = input.subtype || (buyerVat ? 'standard' : 'simplified');
      const buyer = { name: input.buyerName || inv.contact_organization || inv.contact_name || '',
        vatNumber: buyerVat, address: input.buyerAddress || null };
      if (subtype === 'standard') {
        const missing = missingBuyerFields(buyer);
        if (missing.length) throw Object.assign(err(422,
          `A standard (B2B) ZATCA note needs: ${missing.join(', ')}.`, 'ZATCA_BUYER'), { missing });
      }
      docInput = { documentType: kind, subtype, number: noteNumber, branchId: inv.branch_id,
        issuedAt, currency: 'SAR', note: reason, billingReference: inv.number,
        seller: sellerFrom(row, companySettings, snapshotOf(inv)), buyer,
        lines: [{ description: reason, quantity: 1, lineTotalCents: amountCents - taxCents,
          taxRateBps: Number(inv.tax_rate_bps || 0), taxAmountCents: taxCents }],
        discountCents: 0, subtotalCents: amountCents - taxCents, taxCents, totalCents: amountCents };
    }

    const icv = Number(row.last_icv || 0) + 1;
    const pih = row.last_hash || INITIAL_PIH;
    const uuid = randomUUID();
    const { date, time, timestamp } = issueParts(docInput.issuedAt);
    const unsignedXml = buildUblDocument({ ...docInput, uuid, icv, pih, issueDate: date, issueTime: time });
    const signed = signUblDocument(unsignedXml, {
      privateKeyPem, publicKeyPem: row.public_key_pem, certificateToken: productionToken,
      subtype: docInput.subtype, sellerName: docInput.seller.name, vatNumber: docInput.seller.vatNumber,
      timestamp, totalCents: docInput.totalCents, vatCents: docInput.taxCents,
    });
    const id = randomUUID();
    await db.batch([
      { sql: `INSERT INTO zatca_documents(id,company_id,branch_id,invoice_id,credit_note_id,document_type,subtype,number,uuid,icv,pih,invoice_hash,signed_xml,qr_payload,status,environment,input_json,created_by)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?)`,
        args: [id, identity.companyId, docInput.branchId || null, invoiceId || null, creditNoteId,
          docInput.documentType, docInput.subtype, docInput.number, uuid, icv, pih,
          signed.invoiceHash, signed.signedXml, signed.qrPayload, row.environment,
          JSON.stringify({ subtype: docInput.subtype, buyerAddress: input.buyerAddress || null, buyerName: input.buyerName || '' }),
          identity.sub || null] },
      { sql: 'UPDATE zatca_phase2_settings SET last_icv=?,last_hash=?,updated_at=CURRENT_TIMESTAMP WHERE company_id=?',
        args: [icv, signed.invoiceHash, identity.companyId] },
      ...(docInput.documentType === 'invoice'
        ? [{ sql: 'UPDATE invoices SET zatca_qr=? WHERE id=? AND company_id=?', args: [signed.qrPayload, invoiceId, identity.companyId] }]
        : []),
    ], 'write');
    return (await db.execute({ sql: 'SELECT * FROM zatca_documents WHERE id=?', args: [id] })).rows[0];
  });
}

async function submitDocument(identity, doc) {
  if (['cleared', 'reported'].includes(doc.status)) return doc; // idempotent
  const row = await settingsRow(identity.companyId);
  const token = decryptSecret(identity.companyId, 'zatca_production_csid', row.production_csid_enc);
  const secret = decryptSecret(identity.companyId, 'zatca_production_secret', row.production_secret_enc);
  if (!token) throw err(409, 'Production CSID is missing or undecryptable. Re-run onboarding in Settings.', 'ZATCA_CREDENTIALS');
  const payload = { invoiceHash: doc.invoice_hash, uuid: doc.uuid,
    invoice: Buffer.from(doc.signed_xml, 'utf8').toString('base64') };
  const attempts = Number(doc.attempts || 0) + 1;
  let status, errors = [], warnings = [], clearedXml = doc.cleared_xml || '';
  try {
    let result = doc.subtype === 'standard'
      ? await zatcaFetch(row, ZATCA_PATHS.clearance, { body: payload, token, secret, clearance: true })
      : await zatcaFetch(row, ZATCA_PATHS.reporting, { body: payload, token, secret });
    // ZATCA clearance-off fallback: HTTP 303 -> report the same document.
    if (doc.subtype === 'standard' && result.status === 303) {
      warnings.push('ZATCA clearance is temporarily off (HTTP 303); document sent to the reporting API instead.');
      result = await zatcaFetch(row, ZATCA_PATHS.reporting, { body: payload, token, secret });
    }
    errors = scrubSecrets(validationMessages(result.data, 'errorMessages'), [token, secret]);
    warnings = [...warnings, ...scrubSecrets(validationMessages(result.data, 'warningMessages'), [token, secret])];
    const clearanceStatus = result.data.clearanceStatus || '';
    const reportingStatus = result.data.reportingStatus || '';
    if (result.data.clearedInvoice) {
      try { clearedXml = Buffer.from(result.data.clearedInvoice, 'base64').toString('utf8'); } catch {}
    }
    if (result.status >= 200 && result.status < 300 && clearanceStatus === 'CLEARED' && !errors.length) status = 'cleared';
    else if (result.status >= 200 && result.status < 300 && reportingStatus === 'REPORTED' && !errors.length) status = 'reported';
    else if (result.status >= 200 && result.status < 300 && !errors.length && !clearanceStatus && !reportingStatus)
      status = doc.subtype === 'standard' ? 'cleared' : 'reported';
    else if (result.status === 408 || result.status === 429 || result.status >= 500) {
      // Transient ZATCA-side failure: the signed document may still be
      // accepted unchanged, so it stays pending for automatic retry —
      // it is NOT a validation rejection.
      status = 'pending';
      if (!errors.length) errors = [`ZATCA is temporarily unavailable (HTTP ${result.status}); the document stays queued for retry.`];
    } else {
      status = 'rejected';
      if (!errors.length) errors = [`ZATCA rejected the document (HTTP ${result.status}${clearanceStatus || reportingStatus ? `, ${clearanceStatus || reportingStatus}` : ''}).`];
    }
    // Adopt ZATCA's stamped QR from the cleared invoice when present.
    if (status === 'cleared' && clearedXml) {
      const qr = clearedXml.match(/<cac:AdditionalDocumentReference><cbc:ID>QR<\/cbc:ID>[\s\S]*?<cbc:EmbeddedDocumentBinaryObject[^>]*>([^<]+)<\/cbc:EmbeddedDocumentBinaryObject>/);
      if (qr && doc.document_type === 'invoice')
        await db.execute({ sql: 'UPDATE invoices SET zatca_qr=? WHERE id=? AND company_id=?', args: [qr[1].trim(), doc.invoice_id, identity.companyId] });
    }
  } catch (e) {
    if (e.code !== 'ZATCA_NETWORK') throw e;
    status = 'pending';
    errors = [e.message];
  }
  // Pending (network/transient): exponential backoff 5m, 10m, 20m … capped
  // at 6h. ZATCA_RETRY_BASE_MS overrides the base (tests use 0).
  // Rejected (validation): the signed XML is immutable and resending it
  // unchanged cannot pass, so no automatic retry is scheduled — manual
  // retry stays available, and the fix is a corrected document/credit
  // note, not a queue loop.
  const retryBaseMs = Number(process.env.ZATCA_RETRY_BASE_MS ?? 5 * 60000);
  const nextRetry = status === 'pending'
    ? new Date(Date.now() + Math.min(retryBaseMs * 2 ** (attempts - 1), 6 * 3600000)).toISOString() : null;
  await db.execute({ sql: `UPDATE zatca_documents SET status=?,errors_json=?,warnings_json=?,cleared_xml=?,
    attempts=?,last_attempt_at=CURRENT_TIMESTAMP,submitted_at=CASE WHEN ? IN ('cleared','reported') THEN CURRENT_TIMESTAMP ELSE submitted_at END,
    next_retry_at=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`,
    args: [status, JSON.stringify(errors), JSON.stringify(warnings), clearedXml, attempts, status, nextRetry, doc.id, identity.companyId] });
  const updated = (await db.execute({ sql: 'SELECT * FROM zatca_documents WHERE id=?', args: [doc.id] })).rows[0];
  if (helpers.audit) await helpers.audit(identity, `zatca_${status}`, 'zatca_documents', doc.id,
    `${doc.number} ${doc.document_type}/${doc.subtype} icv=${doc.icv}`).catch(() => {});
  if (status === 'rejected' && helpers.notifyRoles)
    await helpers.notifyRoles(identity.companyId, ['owner', 'admin', 'accountant'], {
      kind: 'zatca_rejected', title: `ZATCA rejected ${doc.number}`,
      body: errors[0] || 'Open Settings → ZATCA Phase 2 to review and retry.', linkView: 'Settings',
    }).catch(() => {});
  return updated;
}

async function generateAndSubmit(identity, args) {
  const doc = await generateDocument(identity, args);
  return submitDocument(identity, doc);
}

// Automatic retry sweep (cron): due pending documents only, and only
// while Phase 2 is active for the company. Rejected documents are never
// auto-retried (see submitDocument). Before this existed the queue only
// moved when someone pressed Retry — simplified invoices could miss
// ZATCA's 24-hour reporting window unnoticed.
export async function sweepZatcaQueue(companyId, ownerId = null, { limit = 20 } = {}) {
  const row = await settingsRow(companyId);
  if (!isActive(row)) return { processed: 0, cleared: 0, reported: 0, pending: 0, rejected: 0, skipped: 'phase1' };
  const rows = (await db.execute({ sql: `SELECT * FROM zatca_documents WHERE company_id=?
    AND status='pending' AND (next_retry_at IS NULL OR datetime(next_retry_at)<=datetime('now'))
    ORDER BY icv ASC LIMIT ?`, args: [companyId, Math.min(50, Math.max(1, limit))] })).rows;
  const counts = { processed: 0, cleared: 0, reported: 0, pending: 0, rejected: 0 };
  for (const doc of rows) {
    const updated = await submitDocument({ companyId, sub: ownerId }, doc);
    counts.processed++;
    if (counts[updated.status] !== undefined) counts[updated.status]++;
  }
  // Documents still waiting after the sweep (not yet due, or rejected
  // and needing a human) are reported so cron can stay honest.
  const waiting = (await db.execute({ sql: `SELECT status,COUNT(*) AS n FROM zatca_documents
    WHERE company_id=? AND status IN ('pending','rejected') GROUP BY status`, args: [companyId] })).rows;
  counts.waitingPending = Number(waiting.find(w => w.status === 'pending')?.n || 0);
  counts.waitingRejected = Number(waiting.find(w => w.status === 'rejected')?.n || 0);
  return counts;
}

// Auto-submit hook for invoice issue (createDocument / quote conversion /
// credit note). Never blocks or fails the underlying document: Phase 1
// fallback and setup gaps are reported in the return value + notification.
export async function maybeAutoSubmitZatca(identity, { invoiceId = null, creditNoteId = null } = {}) {
  try {
    const row = await settingsRow(identity.companyId);
    if (!isActive(row) || Number(row.auto_submit) !== 1)
      return { phase: isActive(row) ? 'phase2' : 'phase1', status: 'not_submitted',
        autoSubmit: Number(row.auto_submit) === 1 };
    const doc = await generateAndSubmit(identity, creditNoteId
      ? { kind: 'credit_note', creditNoteId, invoiceId }
      : { kind: 'invoice', invoiceId });
    return { phase: 'phase2', status: doc.status, document: publicDocument(doc) };
  } catch (e) {
    if (helpers.notifyRoles)
      await helpers.notifyRoles(identity.companyId, ['owner', 'admin', 'accountant'], {
        kind: 'zatca_auto_submit_failed', title: 'ZATCA auto-submit needs attention',
        body: e.message, linkView: 'Settings',
      }).catch(() => {});
    return { phase: 'phase2', status: 'not_submitted', error: e.message, code: e.code || null };
  }
}

// -------------------------------------------------------------- compliance
function sampleDocument(row, companySettings, subtype, documentType, icv, pih) {
  const seller = sellerFrom(row, companySettings);
  const buyer = subtype === 'standard'
    ? { name: 'Sample Buyer Company', vatNumber: '310000000000003',
        address: { street: 'Sample Street', buildingNumber: '1234', district: 'Sample District',
          city: 'Riyadh', postalCode: '12345', countrySubentity: 'Riyadh', country: 'SA' } }
    : { name: '', vatNumber: '', address: null };
  const { date, time, timestamp } = issueParts(new Date().toISOString());
  const uuid = randomUUID();
  const unsignedXml = buildUblDocument({
    documentType, subtype, number: `SAMPLE-${subtype.toUpperCase()}-${documentType.toUpperCase()}`,
    uuid, icv, pih, issueDate: date, issueTime: time, currency: 'SAR',
    note: documentType === 'invoice' ? '' : 'Compliance sample note',
    billingReference: documentType === 'invoice' ? '' : 'SAMPLE-INVOICE',
    seller, buyer,
    lines: [{ description: 'Compliance sample item', quantity: 1, lineTotalCents: 10000, taxRateBps: 1500, taxAmountCents: 1500 }],
    discountCents: 0, subtotalCents: 10000, taxCents: 1500, totalCents: 11500,
  });
  return { unsignedXml, uuid, timestamp };
}

// ------------------------------------------------------------------- routes
const addressSchema = z.object({
  street: z.string().trim().max(160).optional(),
  buildingNumber: z.string().trim().regex(/^(\d{4})?$/, 'Building number must be exactly 4 digits.').optional(),
  district: z.string().trim().max(120).optional(), city: z.string().trim().max(120).optional(),
  postalCode: z.string().trim().regex(/^(\d{5})?$/, 'Postal code must be exactly 5 digits.').optional(),
  countrySubentity: z.string().trim().max(120).optional(),
}).optional();
const submitSchema = z.object({
  subtype: z.enum(['standard', 'simplified']).optional(),
  buyerName: z.string().trim().max(200).optional(), buyerAddress: addressSchema,
}).default({});

export function registerZatcaPhase2(app, H) {
  helpers = H;
  const { auth, permit } = H;
  const adminOnly = permit('owner', 'admin');
  const finance = permit('owner', 'admin', 'manager', 'accountant');

  app.get('/api/zatca/settings', auth, adminOnly, wrap(async (req, res) => {
    const [row, companySettings] = await Promise.all([
      settingsRow(req.identity.companyId), H.getCompanySettings(req.identity.companyId)]);
    const counts = (await db.execute({ sql: `SELECT status,COUNT(*) AS n FROM zatca_documents
      WHERE company_id=? GROUP BY status`, args: [req.identity.companyId] })).rows;
    res.json({ zatca: { ...phase2State(row, companySettings),
      documentCounts: Object.fromEntries(counts.map(c => [c.status, Number(c.n)])) } });
  }));

  app.put('/api/zatca/settings', auth, adminOnly, wrap(async (req, res) => {
    const p = z.object({
      environment: z.enum(['sandbox', 'production']).optional(),
      enabled: z.boolean().optional(), autoSubmit: z.boolean().optional(),
      invoiceTypes: z.enum(['1000', '0100', '1100']).optional(),
      organizationUnit: z.string().trim().max(160).optional(),
      commonName: z.string().trim().max(160).optional(),
      street: z.string().trim().max(160).optional(),
      buildingNumber: z.string().trim().regex(/^(\d{4})?$/, 'Seller building number must be exactly 4 digits.').optional(),
      district: z.string().trim().max(120).optional(), city: z.string().trim().max(120).optional(),
      postalCode: z.string().trim().regex(/^(\d{5})?$/, 'Seller postal code must be exactly 5 digits.').optional(),
      countrySubentity: z.string().trim().max(120).optional(),
      industry: z.string().trim().max(120).optional(),
      confirmReset: z.boolean().optional(),
    }).safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Check the ZATCA settings.' });
    const row = await settingsRow(req.identity.companyId);
    const d = p.data;
    const fields = {};
    let warning = '';
    const onboardingReset = {
      csr_pem: '', compliance_csid_enc: '', compliance_csid_hint: '', compliance_secret_enc: '',
      compliance_request_id: '', compliance_csid_expires_at: '',
      production_csid_enc: '', production_csid_hint: '',
      production_secret_enc: '', production_request_id: '', production_csid_expires_at: '',
      csid_status: 'not_started',
      compliance_results_json: '[]', last_icv: 0, last_hash: '',
    };
    if (d.environment && d.environment !== row.environment) {
      if (row.compliance_csid_enc || row.production_csid_enc) {
        if (!d.confirmReset)
          return res.status(409).json({ error: 'Switching environment invalidates the current CSID onboarding (each environment has its own CSID). Confirm the reset to continue.', code: 'ZATCA_CONFIRM_RESET' });
        Object.assign(fields, onboardingReset);
        warning = 'Environment changed: previous CSID onboarding was reset. Generate a new CSR and onboard again in the new environment.';
      }
      fields.environment = d.environment;
    }
    if (d.invoiceTypes && d.invoiceTypes !== row.invoice_types && row.csr_pem) {
      if (!d.confirmReset)
        return res.status(409).json({ error: 'Invoice types are baked into the CSR/CSID. Changing them resets onboarding — confirm to continue.', code: 'ZATCA_CONFIRM_RESET' });
      Object.assign(fields, onboardingReset);
      warning = 'Invoice types changed: CSR/CSID onboarding was reset.';
    }
    // CSR-profile fields (organisation unit, common name, industry and
    // the structured address registered in the CSR) are baked into the
    // CSR/CSID. Editing them after a CSR exists used to leave the
    // certificate describing the old profile while documents carried
    // the new address. Same confirm-reset contract as invoice types.
    const profileCols = [['organizationUnit', 'organization_unit'], ['commonName', 'common_name'],
      ['street', 'street'], ['buildingNumber', 'building_number'], ['district', 'district'],
      ['city', 'city'], ['postalCode', 'postal_code'], ['countrySubentity', 'country_subentity'],
      ['industry', 'industry']];
    const profileChanged = profileCols.some(([key, col]) => d[key] !== undefined && d[key] !== (row[col] || ''));
    if (profileChanged && row.csr_pem) {
      if (!d.confirmReset)
        return res.status(409).json({ error: 'These seller/EGS details are baked into the CSR/CSID. Changing them resets onboarding (new CSR + portal OTP) — confirm to continue.', code: 'ZATCA_CONFIRM_RESET' });
      Object.assign(fields, onboardingReset);
      warning = 'Seller/EGS profile changed: CSR/CSID onboarding was reset. Generate a new CSR and onboard again.';
    }
    if (d.enabled !== undefined) fields.enabled = d.enabled ? 1 : 0;
    if (d.autoSubmit !== undefined) fields.auto_submit = d.autoSubmit ? 1 : 0;
    if (d.invoiceTypes) fields.invoice_types = d.invoiceTypes;
    for (const [key, col] of [['organizationUnit', 'organization_unit'], ['commonName', 'common_name'],
      ['street', 'street'], ['buildingNumber', 'building_number'], ['district', 'district'],
      ['city', 'city'], ['postalCode', 'postal_code'], ['countrySubentity', 'country_subentity'],
      ['industry', 'industry']])
      if (d[key] !== undefined) fields[col] = d[key];
    const saved = await saveSettings(req.identity.companyId, fields, req.identity.sub);
    const companySettings = await H.getCompanySettings(req.identity.companyId);
    res.json({ zatca: phase2State(saved, companySettings), warning: warning || undefined });
  }));

  app.post('/api/zatca/onboarding/csr', auth, adminOnly, wrap(async (req, res) => {
    const regenerate = req.body?.regenerate === true;
    const row = await settingsRow(req.identity.companyId);
    const companySettings = await H.getCompanySettings(req.identity.companyId);
    const legalName = companySettings.sellerLegalName || companySettings.displayName;
    // Everything the CSR certifies must be final BEFORE it is generated:
    // VAT number (UID), legal name (organisation) and the structured
    // registered address. Generating first and fixing the address later
    // left the CSID describing a different seller.
    const csrMissing = [
      ...(!isSaudiVatNumber(companySettings.vatNumber)
        ? ['VAT registration number (15 digits starting and ending with 3, Settings → Tax / ZATCA VAT)'] : []),
      ...(!legalName ? ['seller legal name (Settings → Tax / ZATCA VAT)'] : []),
      ...structuredAddressMissing(row),
    ];
    if (csrMissing.length)
      throw Object.assign(err(422, `Complete these before generating the CSR: ${csrMissing.join(', ')}.`, 'ZATCA_SETUP'), { missing: csrMissing });
    let privateKeyPem = !regenerate && row.private_key_enc
      ? decryptSecret(req.identity.companyId, 'zatca_private_key', row.private_key_enc) : null;
    let publicKeyPem = row.public_key_pem;
    const fields = {};
    if (!privateKeyPem) {
      const keys = generateStampKeyPair();
      privateKeyPem = keys.privateKeyPem; publicKeyPem = keys.publicKeyPem;
      fields.private_key_enc = encryptSecret(req.identity.companyId, 'zatca_private_key', privateKeyPem);
      fields.public_key_pem = publicKeyPem;
      fields.serial_number = egsSerialNumber();
      // A new key is a new EGS unit: prior CSIDs and chain no longer apply.
      Object.assign(fields, { compliance_csid_enc: '', compliance_csid_hint: '', compliance_secret_enc: '',
        compliance_request_id: '', compliance_csid_expires_at: '',
        production_csid_enc: '', production_csid_hint: '',
        production_secret_enc: '', production_request_id: '', production_csid_expires_at: '',
        compliance_results_json: '[]', last_icv: 0, last_hash: '' });
    }
    const serialNumber = fields.serial_number || row.serial_number || egsSerialNumber();
    fields.serial_number = serialNumber;
    fields.csr_pem = buildCsr({
      privateKeyPem, publicKeyPem, environment: row.environment,
      commonName: row.common_name || `${legalName} EGS`,
      organizationName: legalName,
      organizationUnit: row.organization_unit || legalName,
      serialNumber, vatNumber: companySettings.vatNumber,
      invoiceTypes: row.invoice_types || '1100',
      registeredAddress: [row.street, row.building_number, row.district, row.city, row.postal_code].filter(Boolean).join(', '),
      businessCategory: row.industry || 'Other',
    });
    fields.csid_status = 'csr_generated';
    const saved = await saveSettings(req.identity.companyId, fields, req.identity.sub);
    if (H.audit) await H.audit(req.identity, 'zatca_csr_generated', 'zatca', req.identity.companyId, saved.environment).catch(() => {});
    res.status(201).json({ zatca: phase2State(saved, companySettings) });
  }));

  app.post('/api/zatca/onboarding/compliance-csid', auth, adminOnly, wrap(async (req, res) => {
    const p = z.object({ otp: z.string().trim().regex(/^\d{6}$/, 'OTP must be 6 digits.') }).safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: 'Enter the 6-digit OTP generated in the Fatoora portal (Onboard new solution unit).' });
    const row = await settingsRow(req.identity.companyId);
    if (!row.csr_pem) throw err(409, 'Generate the CSR first, then enter the portal OTP.', 'ZATCA_SETUP');
    const result = await zatcaFetch(row, ZATCA_PATHS.complianceCsid, {
      body: { csr: Buffer.from(row.csr_pem, 'utf8').toString('base64') }, otp: p.data.otp,
    });
    const token = result.data.binarySecurityToken;
    if (result.status >= 300 || !token || !result.data.secret) {
      await saveSettings(req.identity.companyId, { csid_status: 'rejected' }, req.identity.sub);
      const messages = scrubSecrets(validationMessages(result.data, 'errorMessages'), [p.data.otp]);
      throw err(502, `ZATCA did not issue a compliance CSID (HTTP ${result.status})${messages.length ? `: ${messages.join('; ')}` : ''}. Check the OTP (valid 1 hour) and CSR details, then try again.`, 'ZATCA_ONBOARDING');
    }
    const saved = await saveSettings(req.identity.companyId, {
      compliance_csid_enc: encryptSecret(req.identity.companyId, 'zatca_compliance_csid', token),
      compliance_csid_hint: secretHint(token),
      compliance_secret_enc: encryptSecret(req.identity.companyId, 'zatca_compliance_secret', result.data.secret),
      compliance_request_id: String(result.data.requestID || result.data.requestId || ''),
      compliance_csid_expires_at: certExpiryIso(token),
      csid_status: 'compliance', compliance_results_json: '[]',
    }, req.identity.sub);
    if (H.audit) await H.audit(req.identity, 'zatca_compliance_csid', 'zatca', req.identity.companyId, saved.environment).catch(() => {});
    res.status(201).json({ zatca: phase2State(saved, await H.getCompanySettings(req.identity.companyId)) });
  }));

  app.post('/api/zatca/onboarding/compliance-checks', auth, adminOnly, wrap(async (req, res) => {
    const row = await settingsRow(req.identity.companyId);
    const companySettings = await H.getCompanySettings(req.identity.companyId);
    const token = decryptSecret(req.identity.companyId, 'zatca_compliance_csid', row.compliance_csid_enc);
    const secret = decryptSecret(req.identity.companyId, 'zatca_compliance_secret', row.compliance_secret_enc);
    const privateKeyPem = decryptSecret(req.identity.companyId, 'zatca_private_key', row.private_key_enc);
    if (!token || !privateKeyPem)
      throw err(409, 'Compliance CSID missing. Generate the CSR and enter the portal OTP first.', 'ZATCA_SETUP');
    const missing = missingSellerFields(row, companySettings);
    if (missing.length)
      throw Object.assign(err(422, `Complete the ZATCA seller details first: ${missing.join(', ')}.`, 'ZATCA_SETUP'), { missing });
    const subtypes = row.invoice_types === '1000' ? ['standard']
      : row.invoice_types === '0100' ? ['simplified'] : ['standard', 'simplified'];
    const results = [];
    let icv = 0, pih = INITIAL_PIH;
    for (const subtype of subtypes) {
      for (const documentType of ['invoice', 'credit_note', 'debit_note']) {
        icv += 1;
        const sample = sampleDocument(row, companySettings, subtype, documentType, icv, pih);
        const signed = signUblDocument(sample.unsignedXml, {
          privateKeyPem, publicKeyPem: row.public_key_pem, certificateToken: token,
          subtype, sellerName: companySettings.sellerLegalName || companySettings.displayName,
          vatNumber: companySettings.vatNumber, timestamp: sample.timestamp,
          totalCents: 11500, vatCents: 1500,
        });
        pih = signed.invoiceHash;
        try {
          const result = await zatcaFetch(row, ZATCA_PATHS.complianceInvoices, {
            body: { invoiceHash: signed.invoiceHash, uuid: sample.uuid,
              invoice: Buffer.from(signed.signedXml, 'utf8').toString('base64') },
            token, secret,
          });
          const errors = scrubSecrets(validationMessages(result.data, 'errorMessages'), [token, secret]);
          // HTTP 200 alone is not a pass: ZATCA can return 200 with
          // NOT_CLEARED / NOT_REPORTED. Only an explicit CLEARED or
          // REPORTED (or a bare 2xx with no status fields) passes.
          const clearanceStatus = result.data.clearanceStatus || '';
          const reportingStatus = result.data.reportingStatus || '';
          const statusOk = clearanceStatus === 'CLEARED' || reportingStatus === 'REPORTED'
            || (!clearanceStatus && !reportingStatus);
          const pass = result.status >= 200 && result.status < 300 && !errors.length && statusOk;
          results.push({ subtype, documentType, status: pass ? 'pass' : 'fail', httpStatus: result.status,
            errors: pass ? [] : (errors.length ? errors
              : [`HTTP ${result.status}${clearanceStatus || reportingStatus ? `, ${clearanceStatus || reportingStatus}` : ''}`]),
            warnings: scrubSecrets(validationMessages(result.data, 'warningMessages'), [token, secret]) });
        } catch (e) {
          results.push({ subtype, documentType, status: 'fail', httpStatus: 0, errors: [e.message], warnings: [] });
        }
      }
    }
    const allPass = results.every(r => r.status === 'pass');
    const saved = await saveSettings(req.identity.companyId, {
      compliance_results_json: JSON.stringify(results),
      csid_status: allPass ? 'compliance_passed' : 'compliance',
    }, req.identity.sub);
    if (H.audit) await H.audit(req.identity, 'zatca_compliance_checks', 'zatca', req.identity.companyId,
      `${results.filter(r => r.status === 'pass').length}/${results.length} passed`).catch(() => {});
    res.json({ results, zatca: phase2State(saved, companySettings) });
  }));

  app.post('/api/zatca/onboarding/production-csid', auth, adminOnly, wrap(async (req, res) => {
    const row = await settingsRow(req.identity.companyId);
    if (row.csid_status === 'active')
      throw err(409, 'A production CSID is already active for this company. Renewal before expiry is a separate ZATCA flow — reset onboarding only if this EGS unit is being replaced.', 'ZATCA_ACTIVE');
    if (row.csid_status !== 'compliance_passed')
      throw err(409, 'Pass the ZATCA compliance checks before requesting the production CSID.', 'ZATCA_SETUP');
    const token = decryptSecret(req.identity.companyId, 'zatca_compliance_csid', row.compliance_csid_enc);
    const secret = decryptSecret(req.identity.companyId, 'zatca_compliance_secret', row.compliance_secret_enc);
    if (!token) throw err(409, 'Compliance CSID missing or undecryptable. Re-run onboarding.', 'ZATCA_CREDENTIALS');
    if (!row.compliance_request_id)
      throw err(409, 'No compliance request ID was stored for this onboarding. Re-run onboarding from the portal OTP step.', 'ZATCA_SETUP');
    const result = await zatcaFetch(row, ZATCA_PATHS.productionCsid, {
      body: { compliance_request_id: row.compliance_request_id || '' }, token, secret,
    });
    const prodToken = result.data.binarySecurityToken;
    if (result.status >= 300 || !prodToken || !result.data.secret) {
      const messages = scrubSecrets(validationMessages(result.data, 'errorMessages'), [token, secret]);
      throw err(502, `ZATCA did not issue a production CSID (HTTP ${result.status})${messages.length ? `: ${messages.join('; ')}` : ''}.`, 'ZATCA_ONBOARDING');
    }
    const saved = await saveSettings(req.identity.companyId, {
      production_csid_enc: encryptSecret(req.identity.companyId, 'zatca_production_csid', prodToken),
      production_csid_hint: secretHint(prodToken),
      production_secret_enc: encryptSecret(req.identity.companyId, 'zatca_production_secret', result.data.secret),
      production_request_id: String(result.data.requestID || result.data.requestId || ''),
      production_csid_expires_at: certExpiryIso(prodToken),
      csid_status: 'active', enabled: 1, last_icv: 0, last_hash: '',
    }, req.identity.sub);
    if (H.audit) await H.audit(req.identity, 'zatca_production_csid', 'zatca', req.identity.companyId, saved.environment).catch(() => {});
    res.status(201).json({ zatca: phase2State(saved, await H.getCompanySettings(req.identity.companyId)) });
  }));

  app.post('/api/zatca/onboarding/reset', auth, adminOnly, wrap(async (req, res) => {
    if (req.body?.confirm !== true)
      return res.status(400).json({ error: 'Confirm the reset — the key pair, CSIDs and hash chain for this EGS unit will be cleared. Submitted document history is kept.' });
    const saved = await saveSettings(req.identity.companyId, {
      enabled: 0, auto_submit: 0, serial_number: '', csr_pem: '', private_key_enc: '', public_key_pem: '',
      compliance_csid_enc: '', compliance_csid_hint: '', compliance_secret_enc: '', compliance_request_id: '',
      compliance_csid_expires_at: '',
      production_csid_enc: '', production_csid_hint: '', production_secret_enc: '', production_request_id: '',
      production_csid_expires_at: '',
      csid_status: 'not_started', compliance_results_json: '[]', last_icv: 0, last_hash: '',
    }, req.identity.sub);
    res.json({ zatca: phase2State(saved, await H.getCompanySettings(req.identity.companyId)) });
  }));

  // ------------------------------------------------------------ documents
  app.get('/api/zatca/documents', auth, finance, wrap(async (req, res) => {
    const status = ['not_submitted', 'pending', 'cleared', 'reported', 'rejected'].includes(req.query.status)
      ? req.query.status : null;
    const rows = (await db.execute({ sql: `SELECT * FROM zatca_documents WHERE company_id=?
      ${status ? 'AND status=?' : ''} ORDER BY icv DESC LIMIT 200`,
      args: status ? [req.identity.companyId, status] : [req.identity.companyId] })).rows;
    const row = await settingsRow(req.identity.companyId);
    res.json({ documents: rows.map(publicDocument),
      phase: isActive(row) ? 'phase2' : 'phase1',
      phaseLabel: phase2State(row, await H.getCompanySettings(req.identity.companyId)).phaseLabel });
  }));

  app.post('/api/zatca/queue/process', auth, finance, wrap(async (req, res) => {
    const force = req.body?.force === true;
    const limit = Math.min(50, Math.max(1, Number(req.body?.limit) || 20));
    // Automatic processing retries due PENDING documents only; rejected
    // documents join only on an explicit force (manual) run.
    const rows = (await db.execute({ sql: `SELECT * FROM zatca_documents WHERE company_id=?
      AND status IN (${force ? "'pending','rejected'" : "'pending'"}) ${force ? '' : "AND (next_retry_at IS NULL OR datetime(next_retry_at)<=datetime('now'))"}
      ORDER BY icv ASC LIMIT ?`, args: [req.identity.companyId, limit] })).rows;
    const results = [];
    for (const doc of rows) {
      const updated = await submitDocument(req.identity, doc);
      results.push(publicDocument(updated));
    }
    res.json({ processed: results.length, results });
  }));

  app.post('/api/zatca/documents/:id/retry', auth, finance, wrap(async (req, res) => {
    const doc = (await db.execute({ sql: 'SELECT * FROM zatca_documents WHERE id=? AND company_id=?',
      args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!doc) return res.status(404).json({ error: 'ZATCA document not found in this workspace.' });
    const updated = await submitDocument(req.identity, doc);
    res.json({ document: publicDocument(updated) });
  }));

  app.get('/api/invoices/:id/zatca', auth, finance, wrap(async (req, res) => {
    const loaded = await loadInvoice(req.identity.companyId, req.params.id, req.identity);
    if (!loaded) return res.status(404).json({ error: 'Invoice not found.' });
    const [row, doc] = await Promise.all([settingsRow(req.identity.companyId),
      db.execute({ sql: "SELECT * FROM zatca_documents WHERE company_id=? AND invoice_id=? AND document_type='invoice'",
        args: [req.identity.companyId, req.params.id] }).then(r => r.rows[0])]);
    const state = phase2State(row, await H.getCompanySettings(req.identity.companyId));
    res.json({ zatca: { phase: state.phase, phaseLabel: state.phaseLabel,
      status: doc?.status || 'not_submitted', document: publicDocument(doc),
      qrImage: doc?.qr_payload ? await zatcaQrDataUrl(doc.qr_payload) : null } });
  }));

  app.post('/api/invoices/:id/zatca/submit', auth, finance, wrap(async (req, res) => {
    if (!await loadInvoice(req.identity.companyId, req.params.id, req.identity))
      return res.status(404).json({ error: 'Invoice not found.' });
    const p = submitSchema.safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: 'Check the buyer details for ZATCA submission.' });
    const doc = await generateAndSubmit(req.identity, { kind: 'invoice', invoiceId: req.params.id, input: p.data });
    res.json({ document: publicDocument(doc) });
  }));

  app.post('/api/invoices/:id/zatca/debit-note', auth, finance, wrap(async (req, res) => {
    if (!await loadInvoice(req.identity.companyId, req.params.id, req.identity))
      return res.status(404).json({ error: 'Invoice not found.' });
    const p = z.object({ amount: z.number().positive().max(100000000),
      reason: z.string().trim().max(400).optional(), submit: z.boolean().default(true),
      subtype: z.enum(['standard', 'simplified']).optional(),
      buyerName: z.string().trim().max(200).optional(), buyerAddress: addressSchema }).safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: 'Enter a positive debit note amount.' });
    const doc = p.data.submit
      ? await generateAndSubmit(req.identity, { kind: 'debit_note', invoiceId: req.params.id, input: p.data })
      : await generateDocument(req.identity, { kind: 'debit_note', invoiceId: req.params.id, input: p.data });
    res.status(201).json({ document: publicDocument(doc) });
  }));

  app.get('/api/invoices/:id/zatca/xml', auth, finance, wrap(async (req, res) => {
    const doc = (await db.execute({ sql: `SELECT * FROM zatca_documents WHERE company_id=? AND invoice_id=?
      AND document_type='invoice'`, args: [req.identity.companyId, req.params.id] })).rows[0];
    if (!doc) return res.status(404).json({ error: 'No ZATCA XML for this invoice yet (Phase 1 until Phase 2 onboarding completes).' });
    res.set('Content-Type', 'application/xml');
    res.set('Content-Disposition', `attachment; filename="${doc.number}-zatca.xml"`);
    res.send(doc.cleared_xml || doc.signed_xml);
  }));

  app.get('/api/credit-notes/:id/zatca', auth, finance, wrap(async (req, res) => {
    const cn = (await db.execute({ sql: 'SELECT id FROM credit_notes WHERE id=? AND company_id=?',
      args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!cn) return res.status(404).json({ error: 'Credit note not found.' });
    const [row, doc] = await Promise.all([settingsRow(req.identity.companyId),
      db.execute({ sql: 'SELECT * FROM zatca_documents WHERE company_id=? AND credit_note_id=?',
        args: [req.identity.companyId, req.params.id] }).then(r => r.rows[0])]);
    const state = phase2State(row, await H.getCompanySettings(req.identity.companyId));
    res.json({ zatca: { phase: state.phase, phaseLabel: state.phaseLabel,
      status: doc?.status || 'not_submitted', document: publicDocument(doc) } });
  }));

  app.post('/api/credit-notes/:id/zatca/submit', auth, finance, wrap(async (req, res) => {
    const p = submitSchema.safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: 'Check the buyer details for ZATCA submission.' });
    const cn = (await db.execute({ sql: 'SELECT invoice_id FROM credit_notes WHERE id=? AND company_id=?',
      args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!cn) return res.status(404).json({ error: 'Credit note not found.' });
    const doc = await generateAndSubmit(req.identity,
      { kind: 'credit_note', creditNoteId: req.params.id, invoiceId: cn.invoice_id, input: p.data });
    res.json({ document: publicDocument(doc) });
  }));
}
