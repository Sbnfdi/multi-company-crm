// Phase 5: seller identity validation (VAT/CR/IBAN/address) + ZATCA
// Phase 2 code-prep readiness — CSR gating, profile-change reset guard,
// OTP format, compliance-check pass criteria, transient-vs-rejected
// retry semantics, cron retry sweep, print/PDF QR honesty.
// Mock ZATCA only (local HTTP), isolated temp SQLite, no real calls,
// no real seller data (throwaway fixture certificate reused from smoke).
// Usage: node scripts/phase5-zatca-test.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -- ${String(detail).slice(0, 500)}`}`);
}

// Throwaway self-signed fixture certificate (public part only) from smoke.
const smokeSrc = readFileSync(new URL('./smoke-test.mjs', import.meta.url), 'utf8');
const FIXTURE_TOKEN = smokeSrc.match(/FIXTURE_TOKEN\s*=\s*'([^']+)'/)?.[1];
if (!FIXTURE_TOKEN) throw new Error('fixture token not found in smoke-test.mjs');

const transientSeen = new Set();
const mock = createServer((req, res) => {
  let raw = ''; req.on('data', d => { raw += d; }); req.on('end', () => {
    let body = {}; try { body = JSON.parse(raw || '{}'); } catch {}
    const path = req.url.split('?')[0];
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const xml = body.invoice ? Buffer.from(body.invoice, 'base64').toString('utf8') : '';
    const reject = xml.includes('MockReject');
    const validationResults = reject
      ? { errorMessages: [{ code: 'BR-KSA-TEST', message: 'Mock rejection' }], warningMessages: [] }
      : { errorMessages: [], warningMessages: [] };
    if (path === '/zatca/compliance') {
      if (req.headers.otp !== '123456') return json(400, { validationResults: { errorMessages: [{ code: 'OTP', message: 'Invalid OTP' }] } });
      return json(201, { requestID: 'mock-req-5', binarySecurityToken: FIXTURE_TOKEN, secret: 'mock-compliance-secret' });
    }
    if (path === '/zatca/compliance/invoices') {
      // HTTP 200 but NOT_REPORTED/NOT_CLEARED must NOT count as a pass.
      if (xml.includes('MockNotReported'))
        return json(200, { validationResults: { errorMessages: [], warningMessages: [] },
          reportingStatus: 'NOT_REPORTED', clearanceStatus: 'NOT_CLEARED' });
      return json(200, { validationResults, reportingStatus: 'REPORTED', clearanceStatus: 'CLEARED' });
    }
    if (path === '/zatca/production/csids') {
      if (body.compliance_request_id !== 'mock-req-5') return json(400, { validationResults: { errorMessages: [{ code: 'REQ', message: 'Bad compliance request id' }] } });
      return json(201, { requestID: 'mock-prod-5', binarySecurityToken: FIXTURE_TOKEN, secret: 'mock-production-secret' });
    }
    if (path === '/zatca/invoices/clearance/single') {
      if (reject) return json(400, { clearanceStatus: 'NOT_CLEARED', validationResults });
      return json(200, { clearanceStatus: 'CLEARED', clearedInvoice: Buffer.from(xml, 'utf8').toString('base64'), validationResults });
    }
    if (path === '/zatca/invoices/reporting/single') {
      if (reject) return json(400, { reportingStatus: 'NOT_REPORTED', validationResults });
      if (xml.includes('TransientSale') && !transientSeen.has(body.uuid)) {
        transientSeen.add(body.uuid);
        return json(500, { validationResults: { errorMessages: [], warningMessages: [] } });
      }
      return json(200, { reportingStatus: 'REPORTED', validationResults });
    }
    return json(404, { error: 'mock zatca: unknown path' });
  });
});
await new Promise(r => mock.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mock.address().port}`;

const dir = mkdtempSync(join(tmpdir(), 'fieldnote-p5z-'));
const port = 7300 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const stamp = Date.now().toString(36);
const server = spawn('node', ['server/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT: String(port),
    JWT_SECRET: 'phase5-throwaway-secret-0123456789abcdef',
    INTEGRATION_ENCRYPTION_KEY: 'phase5-throwaway-encryption-key-0123456789',
    CRON_SECRET: 'phase5-cron-secret-123456',
    TURSO_DATABASE_URL: `file:${join(dir, 'p5.db')}`, TURSO_AUTH_TOKEN: '',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    ZATCA_API_BASE_URL: `${mockBase}/zatca`, ZATCA_RETRY_BASE_MS: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

async function req(path, { method = 'GET', token, body, headers = {} } = {}) {
  const r = await fetch(base + path, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: r.status, data };
}
async function raw(path, token) {
  const r = await fetch(base + path, { headers: { Authorization: `Bearer ${token}` } });
  return { status: r.status, buf: Buffer.from(await r.arrayBuffer()).toString('latin1') };
}

try {
  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
    if (i === 99) throw new Error('API did not start: ' + serverLog.slice(-500));
  }

  // ---------- unit: shared validators + QR TLV ----------
  const zatca = await import(new URL('../server/zatca.js', import.meta.url).href);
  const ubl = await import(new URL('../server/zatca-ubl.js', import.meta.url).href);
  let tlvThrew = false;
  try { zatca.zatcaQrPayload({ sellerName: 'ش'.repeat(140), vatNumber: '300000000000003', timestamp: '2027-01-02T00:00:00Z', totalCents: 11500, vatCents: 1500 }); }
  catch { tlvThrew = true; }
  const b2cXml = ubl.buildUblDocument({ documentType: 'invoice', subtype: 'simplified', number: 'INV-1',
    uuid: '123e4567-e89b-42d3-a456-426614174000', issueDate: '2027-01-02', issueTime: '10:00:00',
    icv: 1, pih: ubl.INITIAL_PIH,
    seller: { name: 'Seller Co', vatNumber: '300000000000003', crNumber: '1010123456',
      address: { street: 'S', buildingNumber: '1234', district: 'D', city: 'Riyadh', postalCode: '12212' } },
    buyer: { name: '', vatNumber: '', address: null },
    lines: [{ description: 'Item', quantity: 1, lineTotalCents: 10000, taxRateBps: 1500, taxAmountCents: 1500 }],
    subtotalCents: 10000, taxCents: 1500, totalCents: 11500 });
  check('unit: VAT 3…3 / CR 10-digit / IBAN mod-97 validators',
    zatca.isSaudiVatNumber('300000000000003') && !zatca.isSaudiVatNumber('100000000000001')
    && !zatca.isSaudiVatNumber('30000000000003')
    && zatca.isSaudiCrNumber('1010123456') && !zatca.isSaudiCrNumber('1010AB3456')
    && zatca.isSaudiIban('SA03 8000 0000 6080 1016 7519')
    && !zatca.isSaudiIban('SA0380000000608010167518'));
  check('unit: QR TLV refuses >255-byte seller name instead of wrapping length',
    tlvThrew && zatca.decodeZatcaQr(zatca.zatcaQrPayload({ sellerName: 'Seller Co',
      vatNumber: '300000000000003', timestamp: '2027-01-02T00:00:00Z', totalCents: 11500, vatCents: 1500 }))[2] === '300000000000003');
  check('unit: simplified UBL omits empty buyer RegistrationName, seller CRN present',
    !b2cXml.includes('<cbc:RegistrationName></cbc:RegistrationName>')
    && b2cXml.includes('schemeID="CRN">1010123456<'));

  // ---------- seller settings validation ----------
  const su = await req('/api/auth/signup', { method: 'POST',
    body: { email: `p5-${stamp}@example.test`, password: 'p5-password-1', name: 'Owner', companyName: 'P5 Co' } });
  const token = su.data.token;
  check('signup', su.status === 201 && !!token, JSON.stringify(su.data).slice(0, 200));

  const invBare = await req('/api/invoices', { method: 'POST', token, body: { lines: [{ description: 'Item', quantity: 1, unitPrice: 100 }] } });
  const barePdf = await raw(`/api/invoices/${invBare.data.invoice.id}/pdf`, token);
  check('seller: bare invoice warns all mandatory fields; PDF QR labelled INCOMPLETE, not scan-to-verify',
    ['vatNumber', 'sellerLegalName', 'crNumber', 'address', 'iban']
      .every(k => (invBare.data.invoice.sellerDetailsMissing || []).includes(k))
    && barePdf.buf.includes('ZATCA QR INCOMPLETE') && !barePdf.buf.includes('scan to verify'),
    JSON.stringify(invBare.data.invoice.sellerDetailsMissing));

  const badVat = await req('/api/company-settings', { method: 'PUT', token, body: { vatNumber: '100000000000001' } });
  const badCr = await req('/api/company-settings', { method: 'PUT', token, body: { crNumber: '1010AB3456' } });
  const badIban = await req('/api/company-settings', { method: 'PUT', token, body: { iban: 'SA0380000000608010167518' } });
  const longName = await req('/api/company-settings', { method: 'PUT', token, body: { sellerLegalName: 'ش'.repeat(140) } });
  const badBuyerVat = await req('/api/contacts', { method: 'POST', token,
    body: { name: 'Bad Buyer', vatNumber: '100000000000001', stage: 'customer' } });
  check('seller: VAT pattern / CR digits / IBAN checksum / QR byte cap / buyer VAT rejected at save',
    badVat.status === 400 && badCr.status === 400 && badIban.status === 400
    && longName.status === 400 && badBuyerVat.status === 400,
    JSON.stringify([badVat.status, badCr.status, badIban.status, longName.status, badBuyerVat.status]));

  await req('/api/company-settings', { method: 'PUT', token, body: {
    vatNumber: '300000000000003', sellerLegalName: 'MockNotReported Co', crNumber: '1010123456',
    iban: 'SA0380000000608010167519', address: 'King Fahd Road, Riyadh' } });

  // ---------- CSR gating + profile guards ----------
  const csrEarly = await req('/api/zatca/onboarding/csr', { method: 'POST', token, body: {} });
  const badBuilding = await req('/api/zatca/settings', { method: 'PUT', token, body: { buildingNumber: '12' } });
  const badPostal = await req('/api/zatca/settings', { method: 'PUT', token, body: { postalCode: '123' } });
  check('onboarding: CSR refused before structured address; building/postal formats enforced',
    csrEarly.status === 422 && (csrEarly.data.missing || []).some(m => m.includes('building number (4 digits)'))
    && badBuilding.status === 400 && badPostal.status === 400,
    JSON.stringify(csrEarly.data).slice(0, 300));

  await req('/api/zatca/settings', { method: 'PUT', token, body: {
    environment: 'sandbox', invoiceTypes: '1100', organizationUnit: 'Riyadh Branch', industry: 'Retail',
    street: 'King Fahd Road', buildingNumber: '1234', district: 'Al Olaya', city: 'Riyadh',
    postalCode: '12212', countrySubentity: 'Riyadh' } });
  const csr = await req('/api/zatca/onboarding/csr', { method: 'POST', token, body: {} });
  const profileChange = await req('/api/zatca/settings', { method: 'PUT', token, body: { street: 'Tahlia Street' } });
  const identityChange = await req('/api/company-settings', { method: 'PUT', token, body: { sellerLegalName: 'Renamed Co' } });
  check('onboarding: CSR generated; profile/identity change after CSR needs reset (409)',
    csr.status === 201 && profileChange.status === 409 && profileChange.data.code === 'ZATCA_CONFIRM_RESET'
    && identityChange.status === 409 && identityChange.data.code === 'ZATCA_IDENTITY_LOCKED',
    JSON.stringify([csr.status, profileChange.data, identityChange.data]).slice(0, 300));

  const otpShort = await req('/api/zatca/onboarding/compliance-csid', { method: 'POST', token, body: { otp: '12345' } });
  const otpWrong = await req('/api/zatca/onboarding/compliance-csid', { method: 'POST', token, body: { otp: '000000' } });
  const compliance = await req('/api/zatca/onboarding/compliance-csid', { method: 'POST', token, body: { otp: '123456' } });
  const checksFail = await req('/api/zatca/onboarding/compliance-checks', { method: 'POST', token, body: {} });
  const prodEarly = await req('/api/zatca/onboarding/production-csid', { method: 'POST', token, body: {} });
  check('onboarding: OTP 6-digit enforced; HTTP 200 NOT_REPORTED compliance does NOT pass; production refused',
    otpShort.status === 400 && otpWrong.status === 502 && compliance.status === 201
    && checksFail.data.results.length === 6 && checksFail.data.results.every(r => r.status === 'fail')
    && checksFail.data.zatca.csidStatus === 'compliance' && prodEarly.status === 409,
    JSON.stringify(checksFail.data.results).slice(0, 300));

  // Reset, fix identity, onboard cleanly.
  await req('/api/zatca/onboarding/reset', { method: 'POST', token, body: { confirm: true } });
  await req('/api/company-settings', { method: 'PUT', token, body: { sellerLegalName: 'Phase Five Trading Co' } });
  await req('/api/zatca/onboarding/csr', { method: 'POST', token, body: {} });
  await req('/api/zatca/onboarding/compliance-csid', { method: 'POST', token, body: { otp: '123456' } });
  const checks = await req('/api/zatca/onboarding/compliance-checks', { method: 'POST', token, body: {} });
  const prod = await req('/api/zatca/onboarding/production-csid', { method: 'POST', token, body: {} });
  const zSettings = await req('/api/zatca/settings', { token });
  check('onboarding: reset + corrected identity -> checks pass -> production CSID active, override flagged',
    checks.data.results.every(r => r.status === 'pass') && prod.status === 201
    && prod.data.zatca.phase === 'phase2' && prod.data.zatca.csidStatus === 'active'
    && zSettings.data.zatca.baseUrlOverridden === true
    && zSettings.data.zatca.baseUrl.startsWith(mockBase)
    && !JSON.stringify(prod.data).includes('mock-production-secret'),
    JSON.stringify(prod.data.zatca).slice(0, 300));

  // ---------- reporting / clearance / retry semantics ----------
  const b2c = await req('/api/invoices', { method: 'POST', token, body: { lines: [{ description: 'Retail sale', quantity: 1, unitPrice: 100 }] } });
  const b2cSubmit = await req(`/api/invoices/${b2c.data.invoice.id}/zatca/submit`, { method: 'POST', token, body: {} });
  const b2cXmlRes = await raw(`/api/invoices/${b2c.data.invoice.id}/zatca/xml`, token);
  check('reporting: B2C reported; XML seller CRN + no empty buyer legal entity',
    b2cSubmit.data.document.status === 'reported'
    && b2cXmlRes.buf.includes('schemeID="CRN">1010123456<')
    && !b2cXmlRes.buf.includes('<cbc:RegistrationName></cbc:RegistrationName>'),
    JSON.stringify(b2cSubmit.data.document).slice(0, 250));

  const transient = await req('/api/invoices', { method: 'POST', token, body: { lines: [{ description: 'TransientSale item', quantity: 1, unitPrice: 10 }] } });
  const transientSubmit = await req(`/api/invoices/${transient.data.invoice.id}/zatca/submit`, { method: 'POST', token, body: {} });
  check('retry: ZATCA HTTP 500 stays pending (not rejected) with a retry time',
    transientSubmit.data.document.status === 'pending' && transientSubmit.data.document.attempts === 1
    && !!transientSubmit.data.document.nextRetryAt,
    JSON.stringify(transientSubmit.data.document).slice(0, 250));

  const cron = await req('/api/jobs/run', { method: 'POST', body: {}, headers: { 'x-cron-secret': 'phase5-cron-secret-123456' } });
  const transientAfter = await req(`/api/invoices/${transient.data.invoice.id}/zatca`, { token });
  check('retry: cron sweep resubmits due pending document -> reported, attempts climb, same ICV',
    cron.status === 200 && (cron.data.zatcaQueue || []).some(q => q.processed >= 1 && q.reported >= 1)
    && transientAfter.data.zatca.status === 'reported'
    && transientAfter.data.zatca.document.attempts === 2
    && transientAfter.data.zatca.document.icv === transientSubmit.data.document.icv,
    JSON.stringify({ cron: cron.data.zatcaQueue, after: transientAfter.data.zatca }).slice(0, 400));

  const rejectInv = await req('/api/invoices', { method: 'POST', token, body: { lines: [{ description: 'MockReject item', quantity: 1, unitPrice: 10 }] } });
  const rejectSubmit = await req(`/api/invoices/${rejectInv.data.invoice.id}/zatca/submit`, { method: 'POST', token, body: {} });
  const queueAuto = await req('/api/zatca/queue/process', { method: 'POST', token, body: {} });
  const rejectRetry = await req(`/api/zatca/documents/${rejectSubmit.data.document.id}/retry`, { method: 'POST', token, body: {} });
  check('retry: validation rejection has no auto-retry scheduled; queue skips it; manual retry still works',
    rejectSubmit.data.document.status === 'rejected' && rejectSubmit.data.document.nextRetryAt === null
    && queueAuto.data.processed === 0
    && rejectRetry.data.document.status === 'rejected' && rejectRetry.data.document.attempts === 2,
    JSON.stringify({ doc: rejectSubmit.data.document, queue: queueAuto.data }).slice(0, 300));

  const buyer = await req('/api/contacts', { method: 'POST', token,
    body: { name: 'Buyer Co', organization: 'Buyer Co', vatNumber: '310000000000003', stage: 'customer' } });
  const b2b = await req('/api/invoices', { method: 'POST', token,
    body: { contactId: buyer.data.contact.id, lines: [{ description: 'Wholesale', quantity: 1, unitPrice: 1000 }] } });
  const b2bBadAddr = await req(`/api/invoices/${b2b.data.invoice.id}/zatca/submit`, { method: 'POST', token,
    body: { buyerAddress: { street: 'Tahlia', buildingNumber: '12', district: 'Al Malaz', city: 'Riyadh', postalCode: '12641' } } });
  const b2bOk = await req(`/api/invoices/${b2b.data.invoice.id}/zatca/submit`, { method: 'POST', token,
    body: { buyerAddress: { street: 'Tahlia', buildingNumber: '5678', district: 'Al Malaz', city: 'Riyadh', postalCode: '12641' } } });
  check('clearance: buyer building format enforced; valid B2B cleared',
    b2bBadAddr.status === 400 && b2bOk.data.document.status === 'cleared',
    JSON.stringify([b2bBadAddr.data, b2bOk.data.document]).slice(0, 300));

  // Stored QR prints even after VAT toggle off (issued invoice unchanged).
  await req('/api/company-settings', { method: 'PUT', token, body: { zatcaEnabled: false } });
  const pdfOff = await raw(`/api/invoices/${b2c.data.invoice.id}/pdf`, token);
  await req('/api/company-settings', { method: 'PUT', token, body: { zatcaEnabled: true } });
  check('print/PDF: stored ZATCA QR + seller VAT/CR/IBAN survive VAT toggle-off',
    pdfOff.buf.includes('ZATCA QR - scan to verify') && pdfOff.buf.includes('300000000000003')
    && pdfOff.buf.includes('1010123456') && pdfOff.buf.includes('SA0380000000608010167519'),
    `${pdfOff.status} ${pdfOff.buf.length}`);

  // ---------- UI static ----------
  const settingsUi = readFileSync(new URL('../src/CompanySettings.jsx', import.meta.url), 'utf8');
  const zatcaUi = readFileSync(new URL('../src/ZatcaPhase2.jsx', import.meta.url), 'utf8');
  const workspaceUi = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  check('UI: incomplete-QR label, CSID expiry, format-aware seller warnings wired',
    settingsUi.includes('ZATCA QR INCOMPLETE') && zatcaUi.includes('CSID expires')
    && zatcaUi.includes('building number (4 digits)')
    && workspaceUi.includes('starts/ends 3'));
} finally {
  server.kill('SIGTERM');
  mock.close();
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) { console.log('FAILURES:', failed.map(f => f.name).join('; ')); process.exit(1); }
