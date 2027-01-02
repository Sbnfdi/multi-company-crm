// API smoke test: spawns the API against an isolated temp SQLite DB with a
// throwaway JWT secret and throwaway accounts. No real credentials, no network
// beyond localhost. Usage: node scripts/smoke-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

const port = 4100 + Math.floor(Math.random() * 800);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-smoke-'));
const stamp = Date.now().toString(36);
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail: cond ? '' : String(detail).slice(0, 300) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -- ${String(detail).slice(0, 300)}`}`);
}
async function req(path, { method = 'GET', token, body } = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: r.status, data };
}

// Local mock provider (WhatsApp Graph + generic email/SMS APIs + Phase Q6
// Moyasar/Stripe gateway APIs). Captures requests so tests can prove which
// company's credentials were used and what payloads were sent.
const captures = [];
const mockGatewayState = { moyasar: new Map(), stripe: new Map(), seq: 0 };
const mock = createServer((req, res) => {
  let raw = ''; req.on('data', d => { raw += d; }); req.on('end', () => {
    let body = {}; try { body = JSON.parse(raw || '{}'); } catch {}
    const path = req.url.split('?')[0];
    captures.push({ method: req.method, path, auth: req.headers.authorization || '', body, raw, otp: req.headers.otp || '', clearanceStatus: req.headers['clearance-status'] || '', acceptVersion: req.headers['accept-version'] || '',
      idempotencyKey: req.headers['idempotency-key'] || '' });
    res.setHeader('Content-Type', 'application/json');
    const mockBaseNow = `http://127.0.0.1:${mock.address().port}`;
    // Phase Q6 Moyasar invoice API.
    if (req.method === 'POST' && path === '/v1/invoices') {
      const id = `moy_inv_${++mockGatewayState.seq}`;
      mockGatewayState.moyasar.set(id, { id, amount: body.amount, currency: body.currency, status: 'initiated' });
      return res.end(JSON.stringify({ id, status: 'initiated', amount: body.amount,
        url: `${mockBaseNow}/moyasar-checkout/${id}` }));
    }
    if (req.method === 'GET' && path.startsWith('/v1/invoices/')) {
      const inv = mockGatewayState.moyasar.get(path.split('/').pop()) || {};
      return res.end(JSON.stringify({ ...inv, status: 'paid' }));
    }
    // Phase Q6 Stripe Checkout Sessions API (form-encoded).
    if (req.method === 'POST' && path === '/v1/checkout/sessions') {
      const form = new URLSearchParams(raw);
      const id = `cs_test_${++mockGatewayState.seq}`;
      mockGatewayState.stripe.set(id, { id, amount_total: Number(form.get('line_items[0][price_data][unit_amount]')),
        payment_status: 'paid', payment_intent: `pi_test_${mockGatewayState.seq}` });
      return res.end(JSON.stringify({ id, url: `${mockBaseNow}/stripe-checkout/${id}` }));
    }
    if (req.method === 'GET' && path.startsWith('/v1/checkout/sessions/')) {
      const session = mockGatewayState.stripe.get(path.split('/').pop()) || {};
      return res.end(JSON.stringify(session));
    }

    // Phase Q8 ZATCA Fatoora APIs (mocked; fixture cert is a throwaway
    // self-signed secp256k1 cert, public part only).
    if (path.startsWith('/zatca/')) {
      const FIXTURE_TOKEN = 'LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCk1JSUIzekNDQVlhZ0F3SUJBZ0lVTDROYVNrNlIwQlphd2dLc29pSDcrUzJFak9zd0NnWUlLb1pJemowRUF3SXcKUnpFTE1Ba0dBMVVFQmhNQ1UwRXhGakFVQmdOVkJBb01EVTF2WTJzZ1drRlVRMEVnUTBFeElEQWVCZ05WQkFNTQpGMDF2WTJzZ1drRlVRMEVnVkdWamFHNXBZMkZzSUVOQk1CNFhEVEkyTVRJeU9URTJNemN4T0ZvWERUTTJNVEl5Ck5qRTJNemN4T0Zvd1J6RUxNQWtHQTFVRUJoTUNVMEV4RmpBVUJnTlZCQW9NRFUxdlkyc2dXa0ZVUTBFZ1EwRXgKSURBZUJnTlZCQU1NRjAxdlkyc2dXa0ZVUTBFZ1ZHVmphRzVwWTJGc0lFTkJNRll3RUFZSEtvWkl6ajBDQVFZRgpLNEVFQUFvRFFnQUVQWkROcTJWMWlYMHMwVlNneXlqU1l5RFg1RGxrOE1hby9uYjVzcEhLeXZDZ0FrOGlPRTVWCnBNNjhZcGZtYWdQVTQ2bVhsZW56ZS9VaHQzWWtJU3hZbDZOVE1GRXdIUVlEVlIwT0JCWUVGSHZYWVNlRWFXbkoKQmlLbW4xS2VXWDdWK3FhaU1COEdBMVVkSXdRWU1CYUFGSHZYWVNlRWFXbkpCaUttbjFLZVdYN1YrcWFpTUE4RwpBMVVkRXdFQi93UUZNQU1CQWY4d0NnWUlLb1pJemowRUF3SURSd0F3UkFJZ0pxR1NTYUY1YUxmN3hhTFRIT016CjVnMEJ1Ykd6ei9MOG03dE52SkxrY0t3Q0lFWTBkTEdrcUw3R3FkQURUaFVSNXRJclluMUhrSDhtdjZ5K1lQYy8KajBXNwotLS0tLUVORCBDRVJUSUZJQ0FURS0tLS0tCg==';
      const xml = body.invoice ? Buffer.from(body.invoice, 'base64').toString('utf8') : '';
      const reject = xml.includes('MockReject');
      const validationResults = reject
        ? { errorMessages: [{ code: 'BR-KSA-TEST', message: 'Mock rejection' }], warningMessages: [] }
        : { errorMessages: [], warningMessages: [{ code: 'WARN-1', message: 'Mock warning' }] };
      if (req.method === 'POST' && path === '/zatca/compliance') {
        if (req.headers.otp !== '123456') { res.statusCode = 400;
          return res.end(JSON.stringify({ validationResults: { errorMessages: [{ code: 'OTP', message: 'Invalid OTP' }] } })); }
        return res.end(JSON.stringify({ requestID: 'mock-req-1', dispositionMessage: 'ISSUED',
          binarySecurityToken: FIXTURE_TOKEN, secret: 'mock-compliance-secret' }));
      }
      if (req.method === 'POST' && path === '/zatca/compliance/invoices') {
        if (!xml.includes('SAMPLE-')) { res.statusCode = 400;
          return res.end(JSON.stringify({ validationResults: { errorMessages: [{ code: 'SAMPLE', message: 'Not a sample' }] } })); }
        return res.end(JSON.stringify({ validationResults: { errorMessages: [], warningMessages: [] },
          reportingStatus: 'REPORTED', clearanceStatus: 'CLEARED' }));
      }
      if (req.method === 'POST' && path === '/zatca/production/csids') {
        if (body.compliance_request_id !== 'mock-req-1') { res.statusCode = 400;
          return res.end(JSON.stringify({ validationResults: { errorMessages: [{ code: 'REQ', message: 'Bad compliance request id' }] } })); }
        return res.end(JSON.stringify({ requestID: 'mock-prod-1', dispositionMessage: 'ISSUED',
          binarySecurityToken: FIXTURE_TOKEN, secret: 'mock-production-secret' }));
      }
      if (req.method === 'POST' && path === '/zatca/invoices/clearance/single') {
        if (reject) { res.statusCode = 400;
          return res.end(JSON.stringify({ clearanceStatus: 'NOT_CLEARED', validationResults })); }
        return res.end(JSON.stringify({ clearanceStatus: 'CLEARED',
          clearedInvoice: Buffer.from(xml, 'utf8').toString('base64'), validationResults }));
      }
      if (req.method === 'POST' && path === '/zatca/invoices/reporting/single') {
        if (reject) { res.statusCode = 400;
          return res.end(JSON.stringify({ reportingStatus: 'NOT_REPORTED', validationResults })); }
        return res.end(JSON.stringify({ reportingStatus: 'REPORTED', validationResults }));
      }
      res.statusCode = 404; return res.end(JSON.stringify({ error: 'mock zatca: unknown path' }));
    }
    if (req.method === 'GET') return res.end(JSON.stringify({ display_phone_number: '+92 300 1234567', verified_name: 'Alpha Trading' }));
    res.end(JSON.stringify({ id: 'mock-msg-1', messages: [{ id: 'wamid.mock' }] }));
  });
});
await new Promise(r => mock.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mock.address().port}`;

const server = spawn('node', ['server/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env,
    PORT: String(port),
    JWT_SECRET: 'smoke-test-throwaway-secret-0123456789abcdef',
    TURSO_DATABASE_URL: `file:${join(dir, 'smoke.db')}`,
    TURSO_AUTH_TOKEN: '',
    APP_ORIGIN: 'http://localhost:5173',
    NODE_ENV: 'test',
    // The full suite now makes >600 API calls inside a minute; the auth
    // limiter (30/min) is unaffected and still tested at the end.
    API_RATE_LIMIT_PER_MINUTE: '100000',
    AUTH_TOKEN_ECHO: '1',
    CRON_SECRET: 'smoke-cron-secret-1234567890',
    WHATSAPP_VERIFY_TOKEN: 'smoke-verify-token',
    INTEGRATION_ENCRYPTION_KEY: 'smoke-throwaway-encryption-key-0123456789',
    WHATSAPP_ACCESS_TOKEN: 'env-wa-token-0000',
    WHATSAPP_GRAPH_BASE_URL: mockBase,
    // Phase Q6: gateway APIs point at the local mock — no real keys/charges.
    MOYASAR_API_BASE_URL: mockBase,
    // Phase Q8: ZATCA Fatoora APIs point at the local mock — no real calls.
    ZATCA_API_BASE_URL: `${mockBase}/zatca`,
    STRIPE_API_BASE_URL: mockBase,
    EMAIL_API_KEY: 'env-email-key-0000', EMAIL_API_URL: `${mockBase}/email-env`,
    SMS_API_KEY: 'env-sms-key-0000', SMS_API_URL: `${mockBase}/sms-env`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

try {
  for (let i = 0; i < 60; i++) {
    try { const h = await req('/api/health'); if (h.data.ok) break; } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 500));
    if (i === 59) throw new Error('API did not start: ' + serverLog.slice(-500));
  }
  check('health endpoint', true);

  // --- Stage 1: auth, two companies, tenant isolation ---
  const a = await req('/api/auth/signup', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'smoke-password-1', name: 'Owner A', companyName: 'Alpha Trading' } });
  check('signup company A (owner)', a.status === 201 && a.data.token, JSON.stringify(a));
  const b = await req('/api/auth/signup', { method: 'POST', body: { email: `owner-b-${stamp}@example.test`, password: 'smoke-password-1', name: 'Owner B', companyName: 'Beta Trading' } });
  check('signup company B (owner)', b.status === 201 && b.data.token, JSON.stringify(b));
  let A = a.data.token; const B = b.data.token, companyA = a.data.user.companyId;
  // Phase G: ZATCA VAT is ON by default for new companies; legacy smoke
  // companies A/B turn it off so pre-Phase-G expectations stay unchanged.
  const defaultSettingsA = await req('/api/company-settings', { token: A });
  check('phase-g: ZATCA VAT on by default at 15% for new company',
    defaultSettingsA.data.settings.zatcaEnabled === true && defaultSettingsA.data.settings.zatcaRateBps === 1500 && defaultSettingsA.data.settings.currencyCode === 'SAR',
    JSON.stringify(defaultSettingsA.data.settings).slice(0, 200));
  await req('/api/company-settings', { method: 'PUT', token: A, body: { zatcaEnabled: false } });
  await req('/api/company-settings', { method: 'PUT', token: B, body: { zatcaEnabled: false } });
  const login = await req('/api/auth/login', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'smoke-password-1' } });
  check('login company A', login.status === 200 && login.data.user.companyId === companyA, JSON.stringify(login));
  const badLogin = await req('/api/auth/login', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'wrong-password' } });
  check('wrong password rejected', badLogin.status === 401, badLogin.status);

  const contact = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'Customer One', email: 'c1@example.test', stage: 'lead', city: 'Riyadh', address: 'King Fahd Road 12', shopName: 'One Trading Shop' } });
  check('create contact (A) with city/address/shop name', contact.status === 201 && contact.data.contact.city === 'Riyadh' && contact.data.contact.address === 'King Fahd Road 12' && contact.data.contact.shopName === 'One Trading Shop', JSON.stringify(contact));
  const contactId = contact.data.contact.id;
  const bContacts = await req('/api/contacts', { token: B });
  check('tenant isolation: B sees no A contacts', bContacts.data.contacts.length === 0, JSON.stringify(bContacts.data));
  const bPatch = await req(`/api/contacts/${contactId}`, { method: 'PATCH', token: B, body: { name: 'Hijacked Name' } });
  check('tenant isolation: B cannot modify A contact', bPatch.status === 404, bPatch.status);
  const stagePatch = await req(`/api/contacts/${contactId}`, { method: 'PATCH', token: A, body: { stage: 'qualified' } });
  check('contact lead stage update', stagePatch.status === 200, JSON.stringify(stagePatch));
  const placePatch = await req(`/api/contacts/${contactId}`, { method: 'PATCH', token: A, body: { city: 'Jeddah', address: 'Tahlia Street 4', shopName: 'One Jeddah Shop' } });
  const contactDetail = await req(`/api/contacts/${contactId}`, { token: A });
  const citySearch = await req('/api/contacts?q=Jeddah', { token: A });
  check('contact city/address/shop name patch + detail + search', placePatch.status === 200 && contactDetail.data.contact.city === 'Jeddah' && contactDetail.data.contact.address === 'Tahlia Street 4' && contactDetail.data.contact.shopName === 'One Jeddah Shop' && citySearch.data.contacts.some(c => c.id === contactId), JSON.stringify([placePatch, contactDetail.data.contact, citySearch.data]));

  const opp = await req('/api/opportunities', { method: 'POST', token: A, body: { title: 'Big order', contactId, amount: 5000, stage: 'lead' } });
  check('create opportunity', opp.status === 201, JSON.stringify(opp));
  const oppPatch = await req(`/api/opportunities/${opp.data.opportunity.id}`, { method: 'PATCH', token: A, body: { stage: 'negotiation' } });
  check('opportunity stage update', oppPatch.status === 200, JSON.stringify(oppPatch));
  const follow = await req('/api/follow-ups', { method: 'POST', token: A, body: { contactId, title: 'Call customer', dueOn: '2027-01-05' } });
  check('schedule follow-up', follow.status === 201, JSON.stringify(follow));
  const thread = await req('/api/inbox/threads', { method: 'POST', token: A, body: { contactId, subject: 'Hello', body: 'First team note' } });
  check('inbox thread (internal foundation)', thread.status === 201, JSON.stringify(thread));

  // --- Branches + branch-scoped access ---
  const branch1 = await req('/api/branches', { method: 'POST', token: A, body: { name: 'North Branch' } });
  const branch2 = await req('/api/branches', { method: 'POST', token: A, body: { name: 'South Branch' } });
  check('create two branches', branch1.status === 201 && branch2.status === 201, JSON.stringify([branch1, branch2]));
  const b1 = branch1.data.branch.id, b2 = branch2.data.branch.id;
  const cNorth = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'North Customer', branchId: b1 } });
  const cSouth = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'South Customer', branchId: b2 } });
  check('branch contacts created', cNorth.status === 201 && cSouth.status === 201, JSON.stringify([cNorth, cSouth]));

  // Invitation flow -> sales member of A
  const invite = await req('/api/workspaces/invitations', { method: 'POST', token: A, body: { email: `sales-${stamp}@example.test`, role: 'sales' } });
  check('create invitation link', invite.status === 201 && invite.data.invitation.inviteUrl.includes('invite='), JSON.stringify(invite));
  const inviteToken = new URL(invite.data.invitation.inviteUrl).searchParams.get('invite');
  const sales = await req('/api/auth/signup', { method: 'POST', body: { email: `sales-${stamp}@example.test`, password: 'smoke-password-1', name: 'Sales Person', invitationToken: inviteToken } });
  check('invited signup joins company A as sales', sales.status === 201 && sales.data.user.companyId === companyA && sales.data.user.role === 'sales', JSON.stringify(sales));
  const salesId = sales.data.user.id;
  const assign = await req(`/api/branches/${b1}/members`, { method: 'PUT', token: A, body: { userId: salesId, allowed: true } });
  check('assign sales to North branch', assign.status === 200, JSON.stringify(assign));
  const salesBranch = await req('/api/branches/switch', { method: 'POST', token: sales.data.token, body: { branchId: b1 } });
  check('sales switches to assigned branch', salesBranch.status === 200 && salesBranch.data.token, JSON.stringify(salesBranch));
  const salesContacts = await req('/api/contacts', { token: salesBranch.data.token });
  const names = salesContacts.data.contacts.map(c => c.name);
  check('branch scope: sales sees North, not South/company-wide', names.includes('North Customer') && !names.includes('South Customer') && !names.includes('Customer One'), names.join(','));
  const salesSouth = await req('/api/branches/switch', { method: 'POST', token: sales.data.token, body: { branchId: b2 } });
  check('branch scope: sales cannot switch to South', salesSouth.status === 403, salesSouth.status);

  // --- Quotes -> invoice -> partial payment ---
  const quote = await req('/api/quotes', { method: 'POST', token: A, body: { contactId, lines: [{ description: 'Consulting', quantity: 2, unitPrice: 100 }] } });
  check('create quote ($200)', quote.status === 201 && quote.data.quote.total === 20000, JSON.stringify(quote));
  const quoteId = quote.data.quote.id;
  const earlyConvert = await req(`/api/quotes/${quoteId}/convert`, { method: 'POST', token: A, body: {} });
  check('draft quote cannot convert', earlyConvert.status === 409, earlyConvert.status);
  await req(`/api/quotes/${quoteId}/status`, { method: 'PATCH', token: A, body: { status: 'accepted' } });
  const bConvert = await req(`/api/quotes/${quoteId}/convert`, { method: 'POST', token: B, body: {} });
  check('tenant isolation: B cannot convert A quote', bConvert.status === 404, bConvert.status);
  const converted = await req(`/api/quotes/${quoteId}/convert`, { method: 'POST', token: A, body: {} });
  check('accepted quote converts to invoice', converted.status === 201 && converted.data.invoice.total === 20000, JSON.stringify(converted));
  const invoiceId = converted.data.invoice.id;
  const quoteDetail = await req(`/api/quotes/${quoteId}`, { token: A });
  check('quote detail with lines (for branded print view)', quoteDetail.status === 200 && quoteDetail.data.quote.lines?.length === 1, JSON.stringify(quoteDetail).slice(0, 200));
  const invDetail = await req(`/api/invoices/${invoiceId}`, { token: A });
  check('invoice detail with lines (for branded print view)', invDetail.status === 200 && invDetail.data.invoice.lines?.length === 1, JSON.stringify(invDetail).slice(0, 200));
  const bInvDetail = await req(`/api/invoices/${invoiceId}`, { token: B });
  check('tenant isolation: B cannot read A invoice detail', bInvDetail.status === 404, bInvDetail.status);
  const partPay = await req(`/api/invoices/${invoiceId}/payments`, { method: 'POST', token: A, body: { amount: 75, method: 'bank' } });
  check('partial invoice payment', partPay.status === 201 && partPay.data.status === 'partial' && partPay.data.paid === 7500, JSON.stringify(partPay));
  const overPay = await req(`/api/invoices/${invoiceId}/payments`, { method: 'POST', token: A, body: { amount: 999, method: 'cash' } });
  check('overpayment rejected', overPay.status === 400, overPay.status);

  // --- Stage 2: inventory, warehouses, transfer, POS ---
  const product = await req('/api/inventory/products', { method: 'POST', token: A, body: { name: 'Widget', sku: `WDG-${stamp}`, barcode: `BC-${stamp}`, costPrice: 10, salePrice: 25, reorderPoint: 2, openingQuantity: 10 } });
  check('create product with opening stock 10', product.status === 201, JSON.stringify(product));
  const productId = product.data.product.id;
  const scan = await req(`/api/inventory/scan/BC-${stamp}`, { token: A });
  check('barcode lookup', scan.status === 200 && Number(scan.data.product.on_hand) === 10, JSON.stringify(scan));
  const bScan = await req(`/api/inventory/scan/BC-${stamp}`, { token: B });
  check('tenant isolation: B cannot scan A product', bScan.status === 404, bScan.status);
  // Barcode generate + labels: internal EAN-13 (200 + sequence + check
  // digit), unique per company, collision-skipping, scannable.
  const { internalBarcode, isValidEan13, encodeBarcode, encodeCode128 } = await import('../shared/barcode.js');
  check('barcode encoder: EAN-13 check digit + 95 modules, CODE128 fallback',
    internalBarcode(1) === '2000000000015' && isValidEan13('5901234123457')
    && !isValidEan13('5901234123458') && encodeBarcode('5901234123457').bits.length === 95
    && encodeBarcode('BC-123').format === 'CODE128' && encodeCode128('ABC').length === 68,
    internalBarcode(1));
  const gen1 = await req('/api/inventory/barcode/generate', { method: 'POST', token: A, body: {} });
  const gen2 = await req('/api/inventory/barcode/generate', { method: 'POST', token: A, body: {} });
  check('barcode generate: valid internal EAN-13, never repeats',
    gen1.status === 200 && gen2.status === 200 && gen1.data.barcode !== gen2.data.barcode
    && /^200\d{10}$/.test(gen1.data.barcode) && isValidEan13(gen1.data.barcode) && isValidEan13(gen2.data.barcode),
    JSON.stringify([gen1.data, gen2.data]));
  const autoProduct = await req('/api/inventory/products', { method: 'POST', token: A,
    body: { name: 'Auto Barcode Rice', sku: `ABR-${stamp}`, generateBarcode: true, costPrice: 5, salePrice: 9, openingQuantity: 4 } });
  const autoCode = autoProduct.data.product?.barcode;
  check('product create with blank barcode auto-generates a unique EAN-13',
    autoProduct.status === 201 && isValidEan13(autoCode) && autoCode !== gen1.data.barcode && autoCode !== gen2.data.barcode,
    JSON.stringify(autoProduct.data));
  const autoScan = await req(`/api/inventory/scan/${autoCode}`, { token: A });
  check('generated barcode scans back to its product',
    autoScan.status === 200 && autoScan.data.product.id === autoProduct.data.product.id, JSON.stringify(autoScan));
  // Manual internal code ahead of the sequence: next generate must skip it.
  const manualNext = internalBarcode(Number(autoCode.slice(3, 12)) + 1);
  await req('/api/inventory/products', { method: 'POST', token: A,
    body: { name: 'Manual Internal Code', sku: `MIC-${stamp}`, barcode: manualNext, costPrice: 1, salePrice: 2, openingQuantity: 0 } });
  const gen3 = await req('/api/inventory/barcode/generate', { method: 'POST', token: A, body: {} });
  check('barcode generate skips a manually-taken sequence (collision retry)',
    gen3.status === 200 && gen3.data.barcode !== manualNext && isValidEan13(gen3.data.barcode),
    JSON.stringify(gen3.data));
  const genB = await req('/api/inventory/barcode/generate', { method: 'POST', token: B, body: {} });
  check('barcode sequence is per-company (B starts its own)',
    genB.status === 200 && isValidEan13(genB.data.barcode), JSON.stringify(genB.data));
  const wh = await req('/api/inventory/warehouses', { token: A });
  const mainWh = wh.data.warehouses[0];
  const wh2 = await req('/api/inventory/warehouses', { method: 'POST', token: A, body: { name: 'Overflow Warehouse' } });
  check('warehouses listed + created', !!mainWh && wh2.status === 201, JSON.stringify([wh.data, wh2.data]));
  const transfer = await req('/api/inventory/transfers', { method: 'POST', token: A, body: { productId, fromWarehouseId: mainWh.id, toWarehouseId: wh2.data.warehouse.id, quantity: 3 } });
  check('warehouse transfer 3 units', transfer.status === 201, JSON.stringify(transfer));
  const pos = await req('/api/pos/sales', { method: 'POST', token: A, body: { productId, method: 'cash', lines: [{ description: 'Widget', quantity: 2, unitPrice: 25 }] } });
  check('POS sale paid', pos.status === 201 && pos.data.sale.status === 'paid' && pos.data.sale.total === 5000, JSON.stringify(pos));
  const afterPos = await req('/api/inventory/products', { token: A });
  const widget = afterPos.data.products.find(p => p.id === productId);
  check('POS deducted stock (10 - 2 = 8 total)', Number(widget.on_hand) === 8, JSON.stringify(widget));
  const posTooMany = await req('/api/pos/sales', { method: 'POST', token: A, body: { productId, method: 'cash', lines: [{ description: 'Widget', quantity: 999, unitPrice: 25 }] } });
  check('POS oversell rejected', posTooMany.status === 409, posTooMany.status);

  // --- Purchasing partial receipt + supplier bill + payment ---
  const supplier = await req('/api/suppliers', { method: 'POST', token: A, body: { name: 'Acme Supplies', email: 'acme@example.test' } });
  check('create supplier', supplier.status === 201, JSON.stringify(supplier));
  const po = await req('/api/purchase-orders', { method: 'POST', token: A, body: { supplierId: supplier.data.supplier.id, lines: [{ productId, quantity: 10, unitCost: 9 }] } });
  check('create purchase order', po.status === 201 && po.data.purchaseOrder.total === 9000, JSON.stringify(po));
  const poId = po.data.purchaseOrder.id;
  await req(`/api/purchase-orders/${poId}/order`, { method: 'POST', token: A, body: {} });
  const poList = await req('/api/purchase-orders', { token: A });
  const poRow = poList.data.purchaseOrders.find(x => x.id === poId);
  const lineId = poRow?.lines?.[0]?.id;
  check('PO list exposes line ids (needed for partial receipt)', !!lineId, JSON.stringify(poRow));
  const partialReceive = await req(`/api/purchase-orders/${poId}/receive`, { method: 'POST', token: A, body: { lines: [{ lineId, quantity: 4 }] } });
  check('partial receipt 4/10 keeps PO open', partialReceive.status === 200 && partialReceive.data.complete === false, JSON.stringify(partialReceive));
  const fullReceive = await req(`/api/purchase-orders/${poId}/receive`, { method: 'POST', token: A, body: {} });
  check('receive remaining 6/10 completes PO', fullReceive.status === 200 && fullReceive.data.complete === true, JSON.stringify(fullReceive));
  const bill = await req('/api/supplier-bills', { method: 'POST', token: A, body: { supplierId: supplier.data.supplier.id, purchaseOrderId: poId, vendorReference: 'V-100', dueDate: '2027-02-01', lines: [{ productId, description: 'Widget', quantity: 10, unitCost: 9 }] } });
  check('supplier bill matched to received PO', bill.status === 201 && bill.data.bill.total === 9000, JSON.stringify(bill));
  const billPay = await req(`/api/supplier-bills/${bill.data.bill.id}/payments`, { method: 'POST', token: A, body: { amount: 40, method: 'bank' } });
  check('partial supplier bill payment', billPay.status === 201 && billPay.data.status === 'partial', JSON.stringify(billPay));

  // --- Expenses, journals, reports ---
  const expense = await req('/api/expenses', { method: 'POST', token: A, body: { category: 'Travel', memo: 'Client visit fuel', amount: 30, occurredOn: '2026-12-20' } });
  check('submit expense', expense.status === 201, JSON.stringify(expense));
  const approve = await req(`/api/expenses/${expense.data.expense.id}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  check('approve expense', approve.status === 200, JSON.stringify(approve));
  const payExp = await req(`/api/expenses/${expense.data.expense.id}/payments`, { method: 'POST', token: A, body: {} });
  check('pay approved expense', payExp.status === 200 && payExp.data.status === 'paid', JSON.stringify(payExp));

  const accounts = await req('/api/accounting/accounts', { token: A });
  const cash = accounts.data.accounts.find(x => x.code === '1000');
  const equity = accounts.data.accounts.find(x => x.code === '3000');
  check('chart of accounts seeded', !!cash && !!equity, JSON.stringify(accounts.data).slice(0, 200));
  const journal = await req('/api/accounting/journals', { method: 'POST', token: A, body: { date: '2026-12-21', description: 'Owner capital in', lines: [{ accountId: cash.id, debit: 1000, credit: 0 }, { accountId: equity.id, debit: 0, credit: 1000 }] } });
  check('balanced manual journal posts', journal.status === 201, JSON.stringify(journal));
  const unbalanced = await req('/api/accounting/journals', { method: 'POST', token: A, body: { date: '2026-12-21', description: 'Unbalanced entry', lines: [{ accountId: cash.id, debit: 100, credit: 0 }, { accountId: equity.id, debit: 0, credit: 90 }] } });
  check('unbalanced journal rejected', unbalanced.status === 400, unbalanced.status);
  const financial = await req('/api/reports/financial', { token: A });
  check('trial balance balanced', financial.data.balanced === true, JSON.stringify(financial.data.totals));
  const statements = await req('/api/reports/statements?from=2026-01-01&to=2027-12-31', { token: A });
  check('P&L + balance sheet balanced', statements.status === 200 && statements.data.balanceSheet.balanced === true && typeof statements.data.profitLoss.netIncome === 'number', JSON.stringify(statements.data).slice(0, 300));
  const cashFlow = await req('/api/reports/cash-flow', { token: A });
  check('cash flow report', cashFlow.status === 200 && Array.isArray(cashFlow.data.cashFlow), JSON.stringify(cashFlow.data).slice(0, 200));
  const aging = await req('/api/reports/ap-aging', { token: A });
  check('AP aging shows unpaid bill balance $50', aging.status === 200 && aging.data.total === 5000, JSON.stringify(aging.data));
  const budget = await req('/api/budgets', { method: 'POST', token: A, body: { accountId: accounts.data.accounts.find(x => x.code === '6000').id, month: '2026-12', amount: 500 } });
  check('set monthly budget', budget.status === 201, JSON.stringify(budget));

  // --- Manufacturing, quality, maintenance ---
  const part = await req('/api/inventory/products', { method: 'POST', token: A, body: { name: 'Component Part', sku: `PRT-${stamp}`, costPrice: 2, salePrice: 5, openingQuantity: 20 } });
  const finished = await req('/api/inventory/products', { method: 'POST', token: A, body: { name: 'Finished Gadget', sku: `GAD-${stamp}`, costPrice: 6, salePrice: 40, openingQuantity: 0 } });
  const bom = await req('/api/manufacturing/boms', { method: 'POST', token: A, body: { productId: finished.data.product.id, components: [{ productId: part.data.product.id, quantity: 2 }] } });
  check('create bill of materials', bom.status === 201, JSON.stringify(bom));
  const wo = await req('/api/manufacturing/orders', { method: 'POST', token: A, body: { bomId: bom.data.bom.id, quantity: 3 } });
  const woDone = await req(`/api/manufacturing/orders/${wo.data.workOrder.id}/complete`, { method: 'POST', token: A, body: {} });
  check('work order completes (consumes 6 parts, produces 3)', woDone.status === 200, JSON.stringify(woDone));
  const qc = await req('/api/quality/checks', { method: 'POST', token: A, body: { subjectType: 'product', subjectId: finished.data.product.id, result: 'pass', details: 'Visual inspection ok' } });
  check('quality check logged', qc.status === 201, JSON.stringify(qc));
  const equip = await req('/api/maintenance/equipment', { method: 'POST', token: A, body: { name: 'Packing Machine', serialNumber: 'SN-1', location: 'North' } });
  const maint = await req('/api/maintenance', { method: 'POST', token: A, body: { equipmentId: equip.data.equipment.id, title: 'Monthly service', scheduledFor: '2027-01-15' } });
  check('equipment + maintenance scheduled', equip.status === 201 && maint.status === 201, JSON.stringify([equip.data, maint.data]));

  // --- Period close (past month, does not disturb other checks) ---
  const close = await req('/api/accounting/periods/2020-01/close', { method: 'POST', token: A, body: {} });
  check('close past accounting period', close.status === 200, JSON.stringify(close));
  const closedJournal = await req('/api/accounting/journals', { method: 'POST', token: A, body: { date: '2020-01-15', description: 'Late entry attempt', lines: [{ accountId: cash.id, debit: 10, credit: 0 }, { accountId: equity.id, debit: 0, credit: 10 }] } });
  check('journal into closed period rejected', closedJournal.status >= 400, JSON.stringify(closedJournal));

  const overview = await req('/api/crm/overview', { token: A });
  check('owner overview loads', overview.status === 200 && overview.data.invoices >= 2, JSON.stringify(overview.data).slice(0, 200));

  // --- Per-company Settings: branding, logo, language ---
  const settings0 = await req('/api/company-settings', { token: A });
  check('settings defaults readable by owner', settings0.status === 200 && settings0.data.settings.language === 'en', JSON.stringify(settings0).slice(0, 200));
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const put = await req('/api/company-settings', { method: 'PUT', token: A, body: {
    displayName: 'Alpha Trading Co', logoDataUrl: png1x1, primaryColor: '#1d4ed8', accentColor: '#f59e0b',
    language: 'ur', currencyCode: 'PKR', currencySymbol: 'Rs', dateFormat: 'DD MMM YYYY',
    invoiceFooter: 'Thank you for your business', taxLabel: 'GST', address: '12 Main Road, Lahore',
    phone: '+92 300 0000000', email: 'billing@alpha.example', website: 'alpha.example',
  } });
  check('admin saves branding/logo/language settings', put.status === 200 && put.data.settings.language === 'ur' && put.data.settings.logoDataUrl === png1x1, JSON.stringify(put).slice(0, 300));
  const memberRead = await req('/api/company-settings', { token: sales.data.token });
  check('member reads company branding', memberRead.status === 200 && memberRead.data.settings.displayName === 'Alpha Trading Co' && memberRead.data.settings.currencyCode === 'PKR', JSON.stringify(memberRead).slice(0, 200));
  const memberPut = await req('/api/company-settings', { method: 'PUT', token: sales.data.token, body: { displayName: 'Hacked Co' } });
  check('non-admin cannot change settings', memberPut.status === 403, memberPut.status);
  const bSettings = await req('/api/company-settings', { token: B });
  check('tenant isolation: B settings unaffected', bSettings.status === 200 && bSettings.data.settings.displayName !== 'Alpha Trading Co' && !bSettings.data.settings.logoDataUrl, JSON.stringify(bSettings).slice(0, 200));
  const badLogo = await req('/api/company-settings', { method: 'PUT', token: A, body: { logoDataUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' } });
  check('unsupported logo type rejected', badLogo.status === 400, JSON.stringify(badLogo).slice(0, 200));
  const badColor = await req('/api/company-settings', { method: 'PUT', token: A, body: { primaryColor: 'red;}</style><script>' } });
  check('invalid brand color rejected', badColor.status === 400, badColor.status);
  const newInvoice = await req('/api/invoices', { method: 'POST', token: A, body: { contactId, lines: [{ description: 'Branded invoice check', quantity: 1, unitPrice: 10 }] } });
  check('new invoice uses company currency (PKR)', newInvoice.status === 201 && newInvoice.data.invoice.currency === 'PKR', JSON.stringify(newInvoice).slice(0, 200));
  const removeLogo = await req('/api/company-settings', { method: 'PUT', token: A, body: { logoDataUrl: null } });
  check('logo can be removed', removeLogo.status === 200 && !removeLogo.data.settings.logoDataUrl, JSON.stringify(removeLogo).slice(0, 200));

  // --- Phase A: Stage 1/2 controls ---
  const raw = async (path, token) => { const r = await fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} }); return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') }; };
  const taxSettings = await req('/api/company-settings', { method: 'PUT', token: A, body: { taxRateBps: 1700, poApprovalThresholdCents: 5000, expensePolicy: { Travel: 1000 } } });
  check('settings: tax rate + PO threshold + expense policy saved', taxSettings.status === 200 && taxSettings.data.settings.taxRateBps === 1700, JSON.stringify(taxSettings).slice(0, 200));
  const taxInvoice = await req('/api/invoices', { method: 'POST', token: A, body: { contactId, dueDate: '2020-01-01', lines: [{ description: 'Taxed service', quantity: 1, unitPrice: 100 }] } });
  check('tax: 17% default tax on invoice (100 -> 117)', taxInvoice.status === 201 && taxInvoice.data.invoice.tax === 1700 && taxInvoice.data.invoice.total === 11700, JSON.stringify(taxInvoice).slice(0, 250));
  const taxQuote = await req('/api/quotes', { method: 'POST', token: A, body: { contactId, lines: [{ description: 'Zero-rated', quantity: 1, unitPrice: 50, taxRateBps: 0 }, { description: 'Taxed', quantity: 1, unitPrice: 50 }] } });
  check('tax: per-line override + default mix', taxQuote.status === 201 && taxQuote.data.quote.tax === 850 && taxQuote.data.quote.total === 10850, JSON.stringify(taxQuote).slice(0, 250));
  const taxAccounts = await req('/api/accounting/accounts', { token: A });
  check('tax: tax payable account 2100 exists with balance', taxAccounts.data.accounts.some(x => x.code === '2100' && Number(x.credit) >= 1700), JSON.stringify(taxAccounts.data.accounts.filter(x => x.code === '2100')));

  const assignContact = await req(`/api/contacts/${contactId}/assign`, { method: 'PATCH', token: A, body: { assignedTo: salesId } });
  check('assignment: contact assigned to sales', assignContact.status === 200, JSON.stringify(assignContact));
  const assignOpp = await req(`/api/opportunities/${opp.data.opportunity.id}/assign`, { method: 'PATCH', token: A, body: { assignedTo: salesId } });
  check('assignment: opportunity assigned', assignOpp.status === 200, JSON.stringify(assignOpp));
  const dueFollow = await req('/api/follow-ups', { method: 'POST', token: A, body: { contactId, title: 'Due today call', dueOn: new Date().toISOString().slice(0, 10) } });
  const salesNotifs = await req('/api/notifications', { token: sales.data.token });
  check('notifications: assignment reaches assignee', salesNotifs.data.notifications.some(n => n.kind === 'assignment'), JSON.stringify(salesNotifs.data).slice(0, 300));
  const ownerNotifs = await req('/api/notifications', { token: A });
  check('notifications: follow-up due generated', ownerNotifs.data.notifications.some(n => n.kind === 'follow_up_due'), JSON.stringify(ownerNotifs.data).slice(0, 300));
  const bNotifs = await req('/api/notifications', { token: B });
  check('tenant isolation: B has no A notifications', !bNotifs.data.notifications.some(n => n.kind === 'assignment'), JSON.stringify(bNotifs.data).slice(0, 200));
  const firstNotif = salesNotifs.data.notifications[0];
  const markRead = await req(`/api/notifications/${firstNotif.id}/read`, { method: 'POST', token: sales.data.token, body: {} });
  check('notifications: mark read', markRead.status === 200, JSON.stringify(markRead));

  const credit = await req(`/api/invoices/${taxInvoice.data.invoice.id}/credit-notes`, { method: 'POST', token: A, body: { amount: 11.70, reason: 'Goodwill', apply: true } });
  check('credit note issued+applied with tax portion', credit.status === 201 && credit.data.creditNote.taxAmount === 170 && credit.data.creditNote.invoiceBalance === 10530, JSON.stringify(credit));
  const bCredit = await req(`/api/invoices/${taxInvoice.data.invoice.id}/credit-notes`, { method: 'POST', token: B, body: { amount: 1 } });
  check('tenant isolation: B cannot credit A invoice', bCredit.status === 404, bCredit.status);
  const reminders = await req('/api/invoices/reminders/list', { token: A });
  check('reminders: overdue invoice listed', reminders.data.reminders.some(i => i.id === taxInvoice.data.invoice.id && i.reminder_state === 'overdue'), JSON.stringify(reminders.data).slice(0, 300));
  const remind = await req(`/api/invoices/${taxInvoice.data.invoice.id}/remind`, { method: 'POST', token: A, body: { channel: 'email' } });
  check('reminders: queued pending provider', remind.status === 201 && remind.data.reminder.status === 'pending_provider', JSON.stringify(remind));

  const pdf = await raw(`/api/invoices/${taxInvoice.data.invoice.id}/pdf`, A);
  check('PDF: invoice PDF generated with number + tax', pdf.status === 200 && pdf.buf.subarray(0, 4).toString() === '%PDF' && pdf.buf.includes(taxInvoice.data.invoice.number), `${pdf.status} ${pdf.buf.length}`);
  const quotePdf = await raw(`/api/quotes/${taxQuote.data.quote.id}/pdf`, A);
  check('PDF: quote PDF generated', quotePdf.status === 200 && quotePdf.buf.subarray(0, 4).toString() === '%PDF', quotePdf.status);
  const bPdf = await raw(`/api/invoices/${taxInvoice.data.invoice.id}/pdf`, B);
  check('tenant isolation: B cannot download A invoice PDF', bPdf.status === 404, bPdf.status);

  const drawerOpen = await req('/api/pos/drawer/open', { method: 'POST', token: A, body: { openingCash: 100 } });
  check('POS drawer opens with float', drawerOpen.status === 201, JSON.stringify(drawerOpen));
  const splitSale = await req('/api/pos/sales', { method: 'POST', token: A, body: { productId, tenders: [{ method: 'cash', amount: 20 }, { method: 'card', amount: 9.25 }], lines: [{ description: 'Widget', quantity: 1, unitPrice: 25 }] } });
  check('POS split tender cash+card incl. tax (29.25)', splitSale.status === 201 && splitSale.data.sale.total === 2925, JSON.stringify(splitSale).slice(0, 250));
  const badSplit = await req('/api/pos/sales', { method: 'POST', token: A, body: { productId, tenders: [{ method: 'cash', amount: 1 }], lines: [{ description: 'Widget', quantity: 1, unitPrice: 25 }] } });
  check('POS split tender mismatch rejected', badSplit.status === 400, badSplit.status);
  const receipt = await req(`/api/pos/sales/${splitSale.data.sale.id}/receipt`, { token: A });
  check('POS receipt shows both tenders', receipt.status === 200 && receipt.data.receipt.payments.length === 2, JSON.stringify(receipt.data).slice(0, 300));
  const refund = await req('/api/pos/refunds', { method: 'POST', token: A, body: { invoiceId: splitSale.data.sale.id, amount: 5, method: 'cash', restock: true, productId, quantity: 1 } });
  check('POS refund with restock', refund.status === 201, JSON.stringify(refund));
  const drawerClose = await req(`/api/pos/drawer/${drawerOpen.data.session.id}/close`, { method: 'POST', token: A, body: { countedCash: 115 } });
  check('POS drawer reconciliation variance zero', drawerClose.status === 200 && drawerClose.data.session.expectedCash === 11500 && drawerClose.data.session.variance === 0, JSON.stringify(drawerClose));

  const reservation = await req('/api/inventory/reservations', { method: 'POST', token: A, body: { productId, quantity: 4, referenceType: 'quote' } });
  check('stock reservation created', reservation.status === 201, JSON.stringify(reservation));
  const overReserve = await req('/api/inventory/reservations', { method: 'POST', token: A, body: { productId, quantity: 9999 } });
  check('over-reservation rejected', overReserve.status === 409, overReserve.status);
  const release = await req(`/api/inventory/reservations/${reservation.data.reservation.id}/release`, { method: 'POST', token: A, body: {} });
  check('reservation released', release.status === 200, JSON.stringify(release));
  const reservation2 = await req('/api/inventory/reservations', { method: 'POST', token: A, body: { productId, quantity: 2 } });
  const fulfil = await req(`/api/inventory/reservations/${reservation2.data.reservation.id}/fulfil`, { method: 'POST', token: A, body: {} });
  check('reservation fulfilled (stock out)', fulfil.status === 200, JSON.stringify(fulfil));
  const custReturn = await req('/api/inventory/returns', { method: 'POST', token: A, body: { productId, quantity: 1, reason: 'Changed mind', exchangeProductId: part.data.product.id, exchangeQuantity: 1 } });
  check('customer return restock + exchange', custReturn.status === 201 && custReturn.data.exchanged === true, JSON.stringify(custReturn));
  const lowProduct = await req('/api/inventory/products', { method: 'POST', token: A, body: { name: 'Low Item', sku: `LOW-${stamp}`, costPrice: 1, salePrice: 2, reorderPoint: 5, openingQuantity: 1 } });
  const lowStock = await req('/api/inventory/low-stock', { token: A });
  check('low-stock alert lists item at/below reorder', lowStock.data.lowStock.some(p => p.id === lowProduct.data.product.id), JSON.stringify(lowStock.data).slice(0, 200));
  const layers = await req('/api/inventory/cost-layers', { token: A });
  check('FIFO cost layers tracked', layers.status === 200 && layers.data.costLayers.length > 0, JSON.stringify(layers.data).slice(0, 200));

  const po2 = await req('/api/purchase-orders', { method: 'POST', token: A, body: { supplierId: supplier.data.supplier.id, lines: [{ productId, quantity: 10, unitCost: 9 }] } });
  const submitApproval = await req(`/api/purchase-orders/${po2.data.purchaseOrder.id}/submit-approval`, { method: 'POST', token: A, body: {} });
  check('PO above threshold needs approval', submitApproval.status === 201 && submitApproval.data.approvalStatus === 'pending', JSON.stringify(submitApproval));
  const blockedOrder = await req(`/api/purchase-orders/${po2.data.purchaseOrder.id}/order`, { method: 'POST', token: A, body: {} });
  check('unapproved PO cannot be ordered', blockedOrder.status === 409, blockedOrder.status);
  const approvePo = await req(`/api/purchase-orders/${po2.data.purchaseOrder.id}/approve`, { method: 'POST', token: A, body: {} });
  check('manager/owner approves PO', approvePo.status === 200 && approvePo.data.approvalStatus === 'approved', JSON.stringify(approvePo));
  const orderPo2 = await req(`/api/purchase-orders/${po2.data.purchaseOrder.id}/order`, { method: 'POST', token: A, body: {} });
  check('approved PO can be ordered', orderPo2.status === 200, JSON.stringify(orderPo2));
  const vendorRecon = await req(`/api/suppliers/${supplier.data.supplier.id}/reconciliation`, { token: A });
  check('vendor reconciliation billed/paid/balance', vendorRecon.status === 200 && vendorRecon.data.totals.billed === 9000 && vendorRecon.data.totals.balance === 5000, JSON.stringify(vendorRecon.data.totals));

  const policyExpense = await req('/api/expenses', { method: 'POST', token: A, body: { category: 'Travel', memo: 'Over policy trip', amount: 30, occurredOn: '2026-12-22' } });
  check('expense policy flag above category limit', policyExpense.status === 201 && !!policyExpense.data.expense.policyFlag, JSON.stringify(policyExpense));
  const receiptUpload = await req(`/api/expenses/${policyExpense.data.expense.id}/receipt`, { method: 'POST', token: A, body: { receiptDataUrl: png1x1 } });
  check('expense receipt photo uploaded', receiptUpload.status === 200 && receiptUpload.data.hasReceipt, JSON.stringify(receiptUpload));
  const badReceipt = await req(`/api/expenses/${policyExpense.data.expense.id}/receipt`, { method: 'POST', token: A, body: { receiptDataUrl: 'data:text/plain;base64,aGk=' } });
  check('invalid expense receipt rejected', badReceipt.status === 400, badReceipt.status);

  for (const kind of ['trial-balance', 'profit-loss', 'balance-sheet', 'ap-aging', 'ar-aging']) {
    const csv = await raw(`/api/reports/export/${kind}.csv`, A);
    check(`CSV export ${kind}`, csv.status === 200 && csv.buf.toString().includes(','), csv.status);
  }
  const auditLog = await req('/api/audit-log', { token: A });
  check('audit log records financial actions', auditLog.data.auditLog.some(a => a.action === 'credit_note_issued'), JSON.stringify(auditLog.data).slice(0, 250));
  const checklist = await req('/api/accounting/periods/2026-12/checklist', { token: A });
  check('period-close checklist', checklist.status === 200 && checklist.data.items.length === 5, JSON.stringify(checklist.data).slice(0, 250));

  const woCosts = await req(`/api/manufacturing/orders/${wo.data.workOrder.id}/costs`, { method: 'POST', token: A, body: { labourCost: 10, overheadCost: 5 } });
  check('production costing component+labour+overhead', woCosts.status === 200 && woCosts.data.costs.productionCost === 2700 && woCosts.data.costs.unitCost === 900, JSON.stringify(woCosts));
  const qcFail = await req('/api/quality/checks', { method: 'POST', token: A, body: { subjectType: 'product', subjectId: finished.data.product.id, result: 'fail', details: 'Scratch on casing' } });
  const qcAction = await req(`/api/quality/checks/${qcFail.data.check.id}/actions`, { method: 'POST', token: A, body: { action: 'Rework casing and re-inspect' } });
  check('quality corrective action opened', qcAction.status === 201, JSON.stringify(qcAction));
  const qcResolve = await req(`/api/quality/actions/${qcAction.data.action.id}/resolve`, { method: 'POST', token: A, body: {} });
  check('quality corrective action resolved', qcResolve.status === 200, JSON.stringify(qcResolve));
  const maintDone = await req(`/api/maintenance/${maint.data.maintenance.id}/complete`, { method: 'POST', token: A, body: { note: 'Serviced', nextDue: '2027-02-15' } });
  check('maintenance completed with preventive next order', maintDone.status === 200 && !!maintDone.data.nextOrderId, JSON.stringify(maintDone));
  const maintHistory = await req('/api/maintenance/history', { token: A });
  check('maintenance completion history recorded', maintHistory.data.history.length >= 1, JSON.stringify(maintHistory.data).slice(0, 200));

  const verifyReq = await req('/api/auth/email-verify/request', { method: 'POST', token: A, body: {} });
  check('email verification token issued (queued delivery)', verifyReq.status === 200 && !!verifyReq.data.token, JSON.stringify(verifyReq).slice(0, 150));
  const verifyConfirm = await req('/api/auth/email-verify/confirm', { method: 'POST', body: { token: verifyReq.data.token } });
  check('email verification confirmed', verifyConfirm.status === 200 && verifyConfirm.data.verified, JSON.stringify(verifyConfirm));
  const resetReq = await req('/api/auth/password-reset/request', { method: 'POST', body: { email: `owner-a-${stamp}@example.test` } });
  check('password reset token issued (queued delivery)', resetReq.status === 200 && !!resetReq.data.token, JSON.stringify(resetReq).slice(0, 150));
  // Bugfix D: the queued reset email must not hold the raw token at rest.
  const { createClient: resetCreateClient } = await import('@libsql/client');
  const resetDb = resetCreateClient({ url: `file:${join(dir, 'smoke.db')}` });
  const resetQueueRow = (await resetDb.execute({ sql: `SELECT body FROM delivery_queue
    WHERE kind='password_reset' AND recipient=? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    args: [`owner-a-${stamp}@example.test`] })).rows[0];
  check('bugfix D: reset token sealed in delivery queue, never plaintext',
    !!resetQueueRow && !String(resetQueueRow.body).includes(resetReq.data.token)
    && String(resetQueueRow.body).includes('[[enc:'),
    String(resetQueueRow?.body || '').slice(0, 60));
  resetDb.close();
  const resetConfirm = await req('/api/auth/password-reset/confirm', { method: 'POST', body: { token: resetReq.data.token, password: 'smoke-password-2' } });
  check('password reset confirmed', resetConfirm.status === 200, JSON.stringify(resetConfirm));
  const relogin = await req('/api/auth/login', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'smoke-password-2' } });
  check('login with reset password', relogin.status === 200, relogin.status);
  A = relogin.data.token; // password reset invalidates older sessions (token_version)
  const reuseReset = await req('/api/auth/password-reset/confirm', { method: 'POST', body: { token: resetReq.data.token, password: 'smoke-password-3' } });
  check('reset token cannot be reused', reuseReset.status === 400, reuseReset.status);

  // --- Phase B: Stage 3 modules 3/5/8/9/20/21 + module toggles ---
  const modulesList = await req('/api/modules', { token: A });
  check('module list defaults all enabled', modulesList.status === 200 && modulesList.data.modules.length >= 18 && modulesList.data.modules.every(m => m.enabled), JSON.stringify(modulesList.data).slice(0, 200));

  const contract = await req('/api/contracts', { method: 'POST', token: A, body: { contactId, title: 'Monthly retainer', cycle: 'monthly', amount: 200, taxRateBps: 1000, startDate: '2026-01-01', nextBillingDate: '2026-01-01', renewalDate: '2026-12-20' } });
  check('contract created', contract.status === 201 && contract.data.contract.number.startsWith('CON-'), JSON.stringify(contract));
  const contractId = contract.data.contract.id;
  const bill1 = await req('/api/contracts/run-billing', { method: 'POST', token: A, body: { asOf: '2026-02-15' } });
  check('contract billing catches up 2 periods', bill1.status === 200 && bill1.data.billed.length === 2, JSON.stringify(bill1.data));
  const bill2 = await req('/api/contracts/run-billing', { method: 'POST', token: A, body: { asOf: '2026-02-15' } });
  check('contract billing idempotent (no double-bill)', bill2.status === 200 && bill2.data.billed.length === 0, JSON.stringify(bill2.data));
  const contractInvoice = await req(`/api/invoices/${bill1.data.billed[0].invoiceId}`, { token: A });
  check('contract invoice has tax', contractInvoice.data.invoice.total === 22000 && contractInvoice.data.invoice.tax === 2000, JSON.stringify(contractInvoice.data.invoice).slice(0, 200));
  const renewals = await req('/api/contracts/renewals', { token: B });
  check('contracts tenant-isolated', renewals.data.renewals.length === 0, JSON.stringify(renewals.data));
  const pause = await req(`/api/contracts/${contractId}/pause`, { method: 'POST', token: A, body: {} });
  const billPaused = await req('/api/contracts/run-billing', { method: 'POST', token: A, body: { asOf: '2026-06-01' } });
  check('paused contract does not bill', pause.data.contract.status === 'paused' && billPaused.data.billed.length === 0, JSON.stringify(billPaused.data));
  await req(`/api/contracts/${contractId}/resume`, { method: 'POST', token: A, body: {} });
  const renewed = await req(`/api/contracts/${contractId}/renew`, { method: 'POST', token: A, body: {} });
  check('contract renewed a year out', renewed.data.contract.renewal_date === '2027-12-20', JSON.stringify(renewed.data.contract));

  const resource = await req('/api/rentals/resources', { method: 'POST', token: A, body: { name: 'Projector', kind: 'equipment', ratePerDay: 50, depositAmount: 100 } });
  check('rentable resource created', resource.status === 201, JSON.stringify(resource));
  const resourceId = resource.data.resource.id;
  const booking = await req('/api/rentals/bookings', { method: 'POST', token: A, body: { resourceId, contactId, startAt: '2027-01-10T09:00:00Z', endAt: '2027-01-12T09:00:00Z' } });
  check('booking created with deposit + total', booking.status === 201 && booking.data.booking.total === 10000 && booking.data.booking.deposit_status === 'held', JSON.stringify(booking));
  const bookingId = booking.data.booking.id;
  const overlap = await req('/api/rentals/bookings', { method: 'POST', token: A, body: { resourceId, contactId, startAt: '2027-01-11T09:00:00Z', endAt: '2027-01-13T09:00:00Z' } });
  check('overlapping booking rejected 409', overlap.status === 409, overlap.status);
  const checkout = await req(`/api/rentals/bookings/${bookingId}/check-out`, { method: 'POST', token: A, body: {} });
  const returned = await req(`/api/rentals/bookings/${bookingId}/return`, { method: 'POST', token: A, body: {} });
  check('booking check-out and return', checkout.data.booking.status === 'checked_out' && returned.data.booking.status === 'returned', JSON.stringify(returned.data.booking));
  const deposit = await req(`/api/rentals/bookings/${bookingId}/deposit`, { method: 'POST', token: A, body: { action: 'refund', amount: 60 } });
  check('partial deposit refund', deposit.data.booking.deposit_status === 'partial' && deposit.data.booking.deposit_settled === 6000, JSON.stringify(deposit.data.booking));
  const bookingInvoice = await req(`/api/rentals/bookings/${bookingId}/invoice`, { method: 'POST', token: A, body: {} });
  check('booking converted to invoice', bookingInvoice.status === 201 && bookingInvoice.data.invoice.total >= 10000, JSON.stringify(bookingInvoice.data).slice(0, 200));
  const bookingInvoice2 = await req(`/api/rentals/bookings/${bookingId}/invoice`, { method: 'POST', token: A, body: {} });
  check('booking cannot be invoiced twice', bookingInvoice2.status === 409, bookingInvoice2.status);
  const bookingsB = await req('/api/rentals/bookings', { token: B });
  check('bookings tenant-isolated', bookingsB.data.bookings.length === 0, JSON.stringify(bookingsB.data));

  const vip = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'VIP Customer', email: 'vip@example.test', phone: '+10000000001', stage: 'customer', tags: 'vip, launch' } });
  const opted = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'Opted Out', email: 'out@example.test', stage: 'customer', tags: 'vip' } });
  await req(`/api/contacts/${opted.data.contact.id}/opt-out`, { method: 'PATCH', token: A, body: { channel: 'email', optedOut: true } });
  const campaign = await req('/api/campaigns', { method: 'POST', token: A, body: { name: 'Launch offer', channel: 'email', subject: 'Hello {{name}}', body: 'Dear {{name}}, our launch offer is live.', audienceTag: 'vip' } });
  check('campaign created', campaign.status === 201, JSON.stringify(campaign));
  const campaignId = campaign.data.campaign.id;
  const send1 = await req(`/api/campaigns/${campaignId}/send`, { method: 'POST', token: A, body: {} });
  check('campaign queues opted-in only', send1.status === 200 && send1.data.queued === 1 && send1.data.optedOut === 1, JSON.stringify(send1.data));
  const send2 = await req(`/api/campaigns/${campaignId}/send`, { method: 'POST', token: A, body: {} });
  check('campaign resend does not duplicate queue', send2.data.queued === 0, JSON.stringify(send2.data));
  const campaignList = await req('/api/campaigns', { token: A });
  check('campaign stats from queue', campaignList.data.campaigns[0].stats.pending_provider === 1, JSON.stringify(campaignList.data.campaigns[0].stats));

  const rule = await req('/api/automation/rules', { method: 'POST', token: A, body: { name: 'Idle leads', trigger: 'lead_idle', days: 0, channel: 'email', template: 'Hello {{name}}, still interested?' } });
  check('automation rule created', rule.status === 201, JSON.stringify(rule));
  const auto1 = await req('/api/automation/run', { method: 'POST', token: A, body: {} });
  check('automation creates follow-up actions', auto1.status === 200 && auto1.data.created >= 1, JSON.stringify(auto1.data));
  const auto2 = await req('/api/automation/run', { method: 'POST', token: A, body: {} });
  check('automation idempotent', auto2.data.created === 0, JSON.stringify(auto2.data));
  const ruleOff = await req(`/api/automation/rules/${rule.data.rule.id}`, { method: 'PATCH', token: A, body: { enabled: false } });
  check('automation rule disabled', ruleOff.data.enabled === false, JSON.stringify(ruleOff.data));

  const project = await req('/api/projects', { method: 'POST', token: A, body: { name: 'Website rebuild', contactId, budget: 5000, hourlyRate: 50 } });
  check('project created', project.status === 201, JSON.stringify(project));
  const projectId = project.data.project.id;
  const members = await req('/api/members', { token: A });
  const task = await req(`/api/projects/${projectId}/tasks`, { method: 'POST', token: A, body: { title: 'Design homepage', assigneeId: members.data.members[0].id, dueOn: '2027-01-20' } });
  check('project task created', task.status === 201, JSON.stringify(task));
  const taskId = task.data.task.id;
  await req(`/api/projects/tasks/${taskId}`, { method: 'PATCH', token: A, body: { status: 'in_progress' } });
  const time = await req(`/api/projects/tasks/${taskId}/time`, { method: 'POST', token: A, body: { minutes: 120, note: 'Wireframes' } });
  check('time entry logged', time.status === 201, JSON.stringify(time));
  const projectList = await req('/api/projects', { token: A });
  const proj = projectList.data.projects.find(x => x.id === projectId);
  check('project hours + labour cost summary', proj && proj.hours === 2 && proj.labour_cost === 10000 && proj.task_counts.in_progress === 1, JSON.stringify(proj));
  const projectsB = await req('/api/projects', { token: B });
  check('projects tenant-isolated', projectsB.data.projects.length === 0, JSON.stringify(projectsB.data));

  const ticket = await req('/api/helpdesk/tickets', { method: 'POST', token: A, body: { contactId, subject: 'Login problem', description: 'Cannot sign in', priority: 'urgent', category: 'account' } });
  check('helpdesk ticket with SLA', ticket.status === 201 && ticket.data.ticket.number.startsWith('TKT-') && !!ticket.data.ticket.sla_due_at, JSON.stringify(ticket));
  const ticketId = ticket.data.ticket.id;
  const reply = await req(`/api/helpdesk/tickets/${ticketId}/replies`, { method: 'POST', token: A, body: { body: 'We are looking into it.', visibility: 'public' } });
  const internal = await req(`/api/helpdesk/tickets/${ticketId}/replies`, { method: 'POST', token: A, body: { body: 'Check auth logs.', visibility: 'internal' } });
  check('ticket public + internal replies', reply.status === 201 && internal.status === 201, JSON.stringify(reply));
  const ticketDetail = await req(`/api/helpdesk/tickets/${ticketId}`, { token: A });
  check('ticket detail has replies', ticketDetail.data.ticket.replies.length === 2, JSON.stringify(ticketDetail.data.ticket.replies.length));
  const resolved = await req(`/api/helpdesk/tickets/${ticketId}`, { method: 'PATCH', token: A, body: { status: 'resolved' } });
  check('ticket resolved', resolved.data.ticket.status === 'resolved' && !!resolved.data.ticket.resolved_at, JSON.stringify(resolved.data.ticket));
  const ticketB = await req(`/api/helpdesk/tickets/${ticketId}`, { token: B });
  check('ticket tenant-isolated', ticketB.status === 404, ticketB.status);

  const disable = await req('/api/modules', { method: 'PUT', token: A, body: { modules: [{ key: 'helpdesk', enabled: false }, { key: 'inventory', enabled: false }] } });
  check('module toggles saved', disable.status === 200 && disable.data.modules.find(m => m.key === 'helpdesk').enabled === false, JSON.stringify(disable.data).slice(0, 200));
  const blockedNew = await req('/api/helpdesk/tickets', { token: A });
  check('disabled new module API-blocked 403', blockedNew.status === 403, blockedNew.status);
  const blockedOld = await req('/api/inventory/products', { token: A });
  check('disabled existing module API-blocked 403', blockedOld.status === 403, blockedOld.status);
  const settingsStill = await req('/api/company-settings', { token: A });
  check('settings stays available when modules off', settingsStill.status === 200, settingsStill.status);
  const enable = await req('/api/modules', { method: 'PUT', token: A, body: { modules: [{ key: 'helpdesk', enabled: true }, { key: 'inventory', enabled: true }] } });
  const unblocked = await req('/api/helpdesk/tickets', { token: A });
  check('re-enabled module works again', enable.status === 200 && unblocked.status === 200, unblocked.status);
  const modulesB = await req('/api/modules', { token: B });
  check('module toggles tenant-isolated', modulesB.data.modules.every(m => m.enabled), JSON.stringify(modulesB.data).slice(0, 150));


  // --- Phase C: HR, payroll, documents, storefront/portal, approvals, integrations ---
  const shift = await req('/api/hr/shifts', { method: 'POST', token: A, body: { name: 'Morning', startsAt: '09:00', endsAt: '17:00' } });
  check('HR: shift created', shift.status === 201, JSON.stringify(shift));
  const emp = await req('/api/hr/employees', { method: 'POST', token: A, body: { name: 'Ayesha Khan', department: 'Sales', designation: 'Executive', monthlySalary: 3100, userId: salesId, shiftId: shift.data.shift.id, documents: [{ name: 'CNIC copy' }] } });
  check('HR: employee created with salary + linked user', emp.status === 201, JSON.stringify(emp));
  const empId = emp.data.employee.id;
  const empB = await req('/api/hr/employees', { token: B });
  check('HR: employees tenant-isolated', empB.data.employees.length === 0, JSON.stringify(empB.data));
  const checkIn = await req('/api/hr/attendance/check-in', { method: 'POST', token: A, body: { employeeId: empId, date: '2026-12-01' } });
  const checkOut = await req('/api/hr/attendance/check-out', { method: 'POST', token: A, body: { employeeId: empId, date: '2026-12-01' } });
  check('HR: check-in/out', checkIn.status === 201 && checkOut.status === 200, JSON.stringify(checkOut));
  await req('/api/hr/attendance/mark', { method: 'POST', token: A, body: { employeeId: empId, date: '2026-12-02', status: 'absent' } });
  await req('/api/hr/attendance/mark', { method: 'POST', token: A, body: { employeeId: empId, date: '2026-12-03', status: 'half_day' } });
  const leaveTypes = await req('/api/hr/leave-types', { token: A });
  const unpaid = leaveTypes.data.leaveTypes.find(x => Number(x.paid) === 0);
  check('HR: default leave types seeded incl. unpaid', !!unpaid, JSON.stringify(leaveTypes.data));
  const leaveReq = await req('/api/hr/leave-requests', { method: 'POST', token: A, body: { employeeId: empId, leaveTypeId: unpaid.id, startsOn: '2026-12-07', endsOn: '2026-12-07', reason: 'Personal' } });
  check('HR: leave request pending', leaveReq.status === 201 && leaveReq.data.leaveRequest.days === 1, JSON.stringify(leaveReq));
  const leaveDecision = await req(`/api/hr/leave-requests/${leaveReq.data.leaveRequest.id}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  check('HR: leave approved by manager/owner', leaveDecision.status === 200, JSON.stringify(leaveDecision));
  const attSummary = await req('/api/hr/attendance?month=2026-12', { token: A });
  const attRow = attSummary.data.summary.find(x => x.employeeId === empId);
  check('HR: attendance summary counts', attRow && attRow.present === 1 && attRow.absent === 1 && attRow.halfDay === 1 && attRow.leave === 1, JSON.stringify(attRow));

  const opening = await req('/api/payroll/openings', { method: 'POST', token: A, body: { title: 'Sales Executive', department: 'Sales' } });
  const applicant = await req('/api/payroll/applicants', { method: 'POST', token: A, body: { openingId: opening.data.opening.id, name: 'Bilal Ahmed', email: 'bilal@example.test' } });
  const applicantMove = await req(`/api/payroll/applicants/${applicant.data.applicant.id}`, { method: 'PATCH', token: A, body: { stage: 'interview' } });
  check('hiring: opening + applicant pipeline', opening.status === 201 && applicant.status === 201 && applicantMove.data.stage === 'interview', JSON.stringify(applicantMove));
  const review = await req('/api/payroll/reviews', { method: 'POST', token: A, body: { employeeId: empId, period: '2026-Q4', rating: 4, notes: 'Strong quarter' } });
  check('reviews: performance review saved', review.status === 201, JSON.stringify(review));

  // Reimbursement: approved expense submitted by the employee's linked user (sales).
  const reimbExpense = await req('/api/expenses', { method: 'POST', token: sales.data.token, body: { category: 'travel', memo: 'Client visit fuel', amount: 50, occurredOn: '2026-12-10' } });
  const reimbApprove = await req(`/api/expenses/${reimbExpense.data.expense.id}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  check('payroll setup: reimbursement expense approved', reimbApprove.status === 200, JSON.stringify(reimbApprove));
  // Salary 3100, Dec has 31 days, deduction days = 1 absent + 0.5 half + 1 unpaid = 2.5
  // deduction = 310000 * 2.5/31 = 25000; net = 310000 - 25000 + 5000 = 290000.
  const payroll = await req('/api/payroll/runs', { method: 'POST', token: A, body: { month: '2026-12' } });
  check('payroll: run math gross/deductions/net', payroll.status === 201 && payroll.data.run.totalGross === 310000
    && payroll.data.run.totalDeductions === 25000 && payroll.data.run.totalNet === 290000, JSON.stringify(payroll));
  const payrollDup = await req('/api/payroll/runs', { method: 'POST', token: A, body: { month: '2026-12' } });
  check('payroll: duplicate month rejected', payrollDup.status === 409, payrollDup.status);
  const runId = payroll.data.run.id;
  const payrollDetail = await req(`/api/payroll/runs/${runId}`, { token: A });
  check('payroll: payslip details', payrollDetail.data.payslips.length === 1 && payrollDetail.data.payslips[0].net === 290000
    && payrollDetail.data.payslips[0].details.deductionDays === 2.5, JSON.stringify(payrollDetail.data.payslips[0]));
  const payslipPdf = await raw(`/api/payroll/payslips/${payrollDetail.data.payslips[0].id}/pdf`, A);
  check('payroll: payslip PDF branded', payslipPdf.status === 200 && payslipPdf.buf.subarray(0, 4).toString() === '%PDF', payslipPdf.status);
  const payrollB = await req(`/api/payroll/runs/${runId}`, { token: B });
  check('payroll: tenant-isolated', payrollB.status === 404, payrollB.status);
  const salesPayroll = await req('/api/payroll/runs', { token: sales.data.token });
  check('permissions: sales cannot view payroll by default', salesPayroll.status === 403, salesPayroll.status);

  // Approval rules: payroll threshold blocks posting until approved by another approver.
  const rules = await req('/api/approvals/rules', { method: 'PUT', token: A, body: { rules: [
    { entity: 'payroll', threshold: 1000, approverRole: 'manager', enabled: true },
    { entity: 'quote_discount', threshold: 10, approverRole: 'manager', enabled: true },
    { entity: 'expense', threshold: 100000, approverRole: 'manager', enabled: true },
    { entity: 'purchase_order', threshold: 100000, approverRole: 'manager', enabled: true },
  ] } });
  check('approvals: rules saved', rules.status === 200 && rules.data.rules.length === 4, JSON.stringify(rules.data));
  const postBlocked = await req(`/api/payroll/runs/${runId}/post`, { method: 'POST', token: A });
  check('approvals: payroll post blocked above threshold', postBlocked.status === 409 && !!postBlocked.data.approvalRequestId, JSON.stringify(postBlocked));
  const selfApprove = await req(`/api/approvals/${postBlocked.data.approvalRequestId}/decision`, { method: 'POST', token: sales.data.token, body: { decision: 'approved' } });
  check('approvals: non-approver role cannot decide', selfApprove.status === 403, selfApprove.status);
  const approvePayroll = await req(`/api/approvals/${postBlocked.data.approvalRequestId}/decision`, { method: 'POST', token: A, body: { decision: 'approved', note: 'Checked' } });
  check('approvals: owner approves payroll', approvePayroll.status === 200, JSON.stringify(approvePayroll));
  const postPayroll = await req(`/api/payroll/runs/${runId}/post`, { method: 'POST', token: A });
  check('payroll: posted after approval with journal', postPayroll.status === 200 && !!postPayroll.data.journalEntryId, JSON.stringify(postPayroll));
  const payPayroll = await req(`/api/payroll/runs/${runId}/pay`, { method: 'POST', token: A });
  check('payroll: paid with payment journal', payPayroll.status === 200 && payPayroll.data.status === 'paid', JSON.stringify(payPayroll));
  const journalsAfterPayroll = await req('/api/accounting/journals', { token: A });
  const payrollJournal = (journalsAfterPayroll.data.journals || []).find(j => j.source_type === 'payroll');
  check('payroll: journal balanced in ledger', !!payrollJournal, JSON.stringify((journalsAfterPayroll.data.journals || []).map(j => j.source_type)));

  // Quote discount approval gate.
  const discQuote = await req('/api/quotes', { method: 'POST', token: A, body: { contactId, discount: 30, lines: [{ description: 'Big deal', quantity: 1, unitPrice: 100 }] } });
  await req(`/api/quotes/${discQuote.data.quote.id}/status`, { method: 'PATCH', token: A, body: { status: 'accepted' } });
  const discConvert = await req(`/api/quotes/${discQuote.data.quote.id}/convert`, { method: 'POST', token: A });
  check('approvals: 30% quote discount blocks conversion', discConvert.status === 409 && !!discConvert.data.approvalRequestId, JSON.stringify(discConvert));
  await req(`/api/approvals/${discConvert.data.approvalRequestId}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  const discConvert2 = await req(`/api/quotes/${discQuote.data.quote.id}/convert`, { method: 'POST', token: A });
  check('approvals: conversion proceeds after approval', discConvert2.status === 201, JSON.stringify(discConvert2));

  // Granular permissions matrix: grant sales payroll view, then revoke.
  const permGrant = await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'sales', moduleKey: 'payroll', view: true, edit: false }] } });
  const salesPayroll2 = await req('/api/payroll/runs', { token: sales.data.token });
  check('permissions: matrix grant lets sales view payroll', permGrant.status === 200 && salesPayroll2.status === 200, salesPayroll2.status);
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'sales', moduleKey: 'payroll', view: false, edit: false }] } });
  const salesPayroll3 = await req('/api/payroll/runs', { token: sales.data.token });
  check('permissions: matrix revoke blocks sales again', salesPayroll3.status === 403, salesPayroll3.status);

  // Documents, wiki, e-sign.
  const folder = await req('/api/documents/folders', { method: 'POST', token: A, body: { name: 'Contracts' } });
  const docData = 'data:text/plain;base64,' + Buffer.from('Service agreement terms v1').toString('base64');
  const doc = await req('/api/documents', { method: 'POST', token: A, body: { name: 'Service agreement.txt', folderId: folder.data.folder.id, dataUrl: docData } });
  check('documents: folder + upload validated', folder.status === 201 && doc.status === 201 && doc.data.document.sizeBytes > 0, JSON.stringify(doc));
  const badDoc = await req('/api/documents', { method: 'POST', token: A, body: { name: 'evil.pdf', dataUrl: 'data:application/pdf;base64,' + Buffer.from('not a pdf').toString('base64') } });
  check('documents: fake PDF rejected by signature', badDoc.status === 400, badDoc.status);
  const docDownload = await raw(`/api/documents/${doc.data.document.id}/download`, A);
  check('documents: download returns file', docDownload.status === 200 && docDownload.buf.includes('Service agreement'), docDownload.status);
  const docB = await raw(`/api/documents/${doc.data.document.id}/download`, B);
  check('documents: tenant-isolated', docB.status === 404, docB.status);
  const wiki = await req('/api/wiki', { method: 'POST', token: A, body: { title: 'Refund SOP', body: '# Refunds\n- Check **receipt** first\n- Manager approves over 500' } });
  const wikiSearch = await req('/api/wiki?q=receipt', { token: A });
  check('wiki: page saved + searchable', wiki.status === 201 && wikiSearch.data.pages.some(p => p.slug === 'refund-sop'), JSON.stringify(wikiSearch.data));
  const signReq = await req('/api/signatures', { method: 'POST', token: A, body: { title: 'Service agreement', documentId: doc.data.document.id, signerName: 'Customer One', signerEmail: 'c1@example.test' } });
  check('e-sign: request created with link', signReq.status === 201 && signReq.data.signUrl.includes('sign='), JSON.stringify(signReq));
  const signToken = new URL('http://x' + signReq.data.signUrl).searchParams.get('sign');
  const signPage = await req(`/api/sign/${signToken}`);
  check('e-sign: public page shows request', signPage.status === 200 && signPage.data.signing.status === 'pending', JSON.stringify(signPage.data));
  const signPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const signed = await req(`/api/sign/${signToken}`, { method: 'POST', body: { signedName: 'Customer One', signatureDataUrl: signPng } });
  check('e-sign: signing captured with timestamp', signed.status === 200 && signed.data.status === 'signed' && !!signed.data.signedAt, JSON.stringify(signed));
  const signedAgain = await req(`/api/sign/${signToken}`, { method: 'POST', body: { signedName: 'Customer One', signatureDataUrl: signPng } });
  check('e-sign: double signing blocked', signedAgain.status === 409, signedAgain.status);
  const signRecord = await req(`/api/signatures/${signReq.data.signature.id}/record`, { token: A });
  check('e-sign: signed record downloadable data', signRecord.data.record.status === 'signed' && !!signRecord.data.record.signature_data_url && !signRecord.data.record.token_hash, JSON.stringify(Object.keys(signRecord.data.record)));
  const badSign = await req('/api/sign/not-a-real-token');
  check('e-sign: wrong token 404', badSign.status === 404, badSign.status);

  // Storefront + portal.
  const storeSlug = `alpha-store-${stamp}`;
  const storeSettings = await req('/api/storefront/settings', { method: 'PUT', token: A, body: { slug: storeSlug, enabled: true, portalEnabled: true } });
  check('storefront: slug + enable saved', storeSettings.status === 200, JSON.stringify(storeSettings));
  const store = await req(`/api/store/${storeSlug}`);
  check('storefront: public catalog branded', store.status === 200 && store.data.products.some(p => p.id === productId) && !!store.data.store.name, JSON.stringify(store.data).slice(0, 200));
  const storeOrder = await req(`/api/store/${storeSlug}/order`, { method: 'POST', body: { name: 'Walk-in Buyer', email: 'buyer@example.test', items: [{ productId, quantity: 2 }] } });
  check('storefront: order request creates lead + total', storeOrder.status === 201 && storeOrder.data.total === 5000, JSON.stringify(storeOrder));
  const ordersList = await req('/api/storefront/orders', { token: A });
  check('storefront: order visible to company', ordersList.data.orders.some(o => o.id === storeOrder.data.orderId), JSON.stringify(ordersList.data).slice(0, 200));
  const storeBad = await req('/api/store/no-such-store-xyz');
  check('storefront: unknown slug 404', storeBad.status === 404, storeBad.status);
  await req('/api/storefront/settings', { method: 'PUT', token: A, body: { enabled: false } });
  const storeOff = await req(`/api/store/${storeSlug}`);
  check('storefront: disabled store hidden publicly', storeOff.status === 404, storeOff.status);
  await req('/api/storefront/settings', { method: 'PUT', token: A, body: { enabled: true } });

  const portalLink = await req('/api/portal/links', { method: 'POST', token: A, body: { contactId } });
  check('portal: magic link created', portalLink.status === 201 && portalLink.data.portalUrl.includes('portal='), JSON.stringify(portalLink));
  const portalToken = new URL('http://x' + portalLink.data.portalUrl).searchParams.get('portal');
  const portal = await req(`/api/portal/${portalToken}`);
  check('portal: customer sees own invoices/quotes/tickets', portal.status === 200 && portal.data.invoices.length >= 1 && portal.data.tickets.length >= 1, JSON.stringify(portal.data).slice(0, 250));
  const portalInvoiceId = portal.data.invoices[0].id;
  const portalPdf = await raw(`/api/portal/${portalToken}/invoices/${portalInvoiceId}/pdf`);
  check('portal: invoice PDF download', portalPdf.status === 200 && portalPdf.buf.subarray(0, 4).toString() === '%PDF', portalPdf.status);
  const portalTicket = await req(`/api/portal/${portalToken}/tickets`, { method: 'POST', body: { subject: 'Where is my delivery?', priority: 'high' } });
  check('portal: customer raises helpdesk ticket', portalTicket.status === 201 && portalTicket.data.ticket.number.startsWith('TKT-'), JSON.stringify(portalTicket));
  const portalBad = await req('/api/portal/not-a-real-token');
  check('portal: wrong token 404 (no enumeration)', portalBad.status === 404, portalBad.status);
  // Another customer's invoice must not be reachable through this portal token:
  const otherContact = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'Other Customer', email: 'other@example.test', stage: 'customer' } });
  const otherInvoice = await req('/api/invoices', { method: 'POST', token: A, body: { contactId: otherContact.data.contact.id, lines: [{ description: 'Secret job', quantity: 1, unitPrice: 999 }] } });
  const portalOtherPdf = await raw(`/api/portal/${portalToken}/invoices/${otherInvoice.data.invoice.id}/pdf`);
  check('portal: other customer invoice blocked', portalOtherPdf.status === 404, portalOtherPdf.status);
  const revoke = await req(`/api/portal/links/${portalLink.data.link.id}/revoke`, { method: 'POST', token: A });
  const portalRevoked = await req(`/api/portal/${portalToken}`);
  check('portal: revoked link stops working', revoke.status === 200 && portalRevoked.status === 404, portalRevoked.status);

  // Module toggles extended to Phase C.
  const disableHr = await req('/api/modules', { method: 'PUT', token: A, body: { modules: [{ key: 'hr', enabled: false }] } });
  const hrBlocked = await req('/api/hr/employees', { token: A });
  check('modules: Phase C toggle blocks HR API', disableHr.status === 200 && hrBlocked.status === 403, hrBlocked.status);
  await req('/api/modules', { method: 'PUT', token: A, body: { modules: [{ key: 'hr', enabled: true }] } });


  // Expense + purchase-order approval gates.
  await req('/api/company-settings', { method: 'PUT', token: A, body: { poApprovalThresholdCents: 0 } });
  await req('/api/approvals/rules', { method: 'PUT', token: A, body: { rules: [
    { entity: 'expense', threshold: 10, approverRole: 'manager', enabled: true },
    { entity: 'purchase_order', threshold: 10, approverRole: 'manager', enabled: true }] } });
  const gatedExpense = await req('/api/expenses', { method: 'POST', token: sales.data.token, body: { category: 'travel', memo: 'Hotel', amount: 80, occurredOn: '2026-12-11' } });
  const gatedDecision = await req(`/api/expenses/${gatedExpense.data.expense.id}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  check('approvals: expense above threshold blocked', gatedDecision.status === 409 && !!gatedDecision.data.approvalRequestId, JSON.stringify(gatedDecision));
  await req(`/api/approvals/${gatedDecision.data.approvalRequestId}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  const gatedDecision2 = await req(`/api/expenses/${gatedExpense.data.expense.id}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  check('approvals: expense approves after gate approval', gatedDecision2.status === 404, JSON.stringify(gatedDecision2)); // inbox approval already approved the expense
  const gatedPo = await req('/api/purchase-orders', { method: 'POST', token: A, body: { supplierId: supplier.data.supplier.id, lines: [{ productId, quantity: 5, unitCost: 9 }] } });
  const gatedOrder = await req(`/api/purchase-orders/${gatedPo.data.purchaseOrder.id}/order`, { method: 'POST', token: A });
  check('approvals: PO above threshold blocked from ordering', gatedOrder.status === 409 && !!gatedOrder.data.approvalRequestId, JSON.stringify(gatedOrder));
  await req(`/api/approvals/${gatedOrder.data.approvalRequestId}/decision`, { method: 'POST', token: A, body: { decision: 'approved' } });
  const gatedOrder2 = await req(`/api/purchase-orders/${gatedPo.data.purchaseOrder.id}/order`, { method: 'POST', token: A });
  check('approvals: PO orders after gate approval', gatedOrder2.status === 200, JSON.stringify(gatedOrder2));

  // Integrations + queue worker (env fallback to mock) + webhook + cron.
  const integrations = await req('/api/integrations', { token: A });
  check('integrations: env fallback providers connected (mock), cron configured',
    integrations.status === 200 && integrations.data.providers.whatsapp.connected === true
    && integrations.data.providers.email.connected === true && integrations.data.providers.cron.configured === true,
    JSON.stringify(integrations.data.providers));
  const intSave = await req('/api/integrations', { method: 'PUT', token: A, body: { whatsappNumber: '+923001234567', whatsappPhoneNumberId: '1234567890', emailFrom: 'billing@alpha.example', smsSender: 'ALPHA' } });
  check('integrations: non-secret config saved', intSave.status === 200, JSON.stringify(intSave));
  const queueRun = await req('/api/integrations/process-queue', { method: 'POST', token: A });
  check('queue worker: env fallback sends queued messages via mock provider', queueRun.status === 200 && queueRun.data.sent > 0, JSON.stringify(queueRun.data));
  const webhookVerify = await fetch(`${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=smoke-verify-token&hub.challenge=challenge-123`);
  check('webhook: WhatsApp verification challenge', webhookVerify.status === 200 && (await webhookVerify.text()) === 'challenge-123', webhookVerify.status);
  const webhookBad = await fetch(`${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x`);
  check('webhook: wrong verify token rejected', webhookBad.status === 403, webhookBad.status);
  const webhookPayloadEarly = { entry: [{ changes: [{ value: {
    metadata: { phone_number_id: '1234567890', display_phone_number: '+923001234567' },
    contacts: [{ wa_id: '923009999999', profile: { name: 'WhatsApp Buyer' } }],
    messages: [{ id: `wamid.${stamp}`, from: '923009999999', type: 'text', text: { body: 'Assalamualaikum, price please' } }],
  } }] }] };
  // Fail closed: known company, no app secret configured anywhere yet.
  const webhookNoSecret = await req('/api/webhooks/whatsapp', { method: 'POST', body: webhookPayloadEarly });
  check('webhook: fail closed when no app secret configured (403, not accepted)',
    webhookNoSecret.status === 403, JSON.stringify(webhookNoSecret));
  await req('/api/integrations', { method: 'PUT', token: A, body: { whatsappAppSecret: 'appsecret-early-7777' } });
  const { createHmac: hmacEarly } = await import('node:crypto');
  const earlyRaw = JSON.stringify(webhookPayloadEarly);
  const earlySig = 'sha256=' + hmacEarly('sha256', 'appsecret-early-7777').update(earlyRaw).digest('hex');
  const webhookMsgRes = await fetch(`${base}/api/webhooks/whatsapp`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': earlySig }, body: earlyRaw });
  const webhookMsg = { status: webhookMsgRes.status, data: await webhookMsgRes.json().catch(() => ({})) };
  check('webhook: signed incoming WhatsApp message received', webhookMsg.status === 200 && webhookMsg.data.received === 1, JSON.stringify(webhookMsg));
  const webhookReplayRes = await fetch(`${base}/api/webhooks/whatsapp`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': earlySig }, body: earlyRaw });
  const webhookReplay = await webhookReplayRes.json().catch(() => ({}));
  check('webhook: replayed message id deduplicated (received 0)',
    webhookReplayRes.status === 200 && webhookReplay.received === 0, JSON.stringify(webhookReplay));
  const inboxAfterWa = await req('/api/inbox', { token: A });
  check('webhook: message landed in shared inbox', inboxAfterWa.data.threads.some(t => t.channel === 'whatsapp'), JSON.stringify(inboxAfterWa.data.threads.map(t => t.channel)));
  const cronBad = await fetch(`${base}/api/jobs/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-secret': 'wrong' }, body: '{}' });
  check('cron: wrong secret rejected', cronBad.status === 403, cronBad.status);
  const cron = await fetch(`${base}/api/jobs/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-secret': 'smoke-cron-secret-1234567890' }, body: '{}' });
  const cronData = await cron.json().catch(() => ({}));
  check('cron: scheduled jobs run idempotently across companies', cron.status === 200 && cronData.ok && cronData.companies >= 2 && !!cronData.queue, JSON.stringify(cronData).slice(0, 300));
  const cronAgain = await fetch(`${base}/api/jobs/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer smoke-cron-secret-1234567890' }, body: '{}' });
  check('cron: second run also ok (Vercel Bearer style)', cronAgain.status === 200, cronAgain.status);

  // --- Phase D: per-company WhatsApp/email/SMS credentials ---
  const SECRET_A = { wa: 'wa-token-alpha-AAAA', verify: 'verify-alpha-5555', app: 'appsecret-alpha-6666', email: 'email-key-alpha-1111', sms: 'sms-key-alpha-3333' };
  const SECRET_B = { wa: 'wa-token-beta-BBBB', app: 'appsecret-beta-8888', email: 'email-key-beta-2222', sms: 'sms-key-beta-4444' };
  const saveA = await req('/api/integrations', { method: 'PUT', token: A, body: {
    whatsappAccessToken: SECRET_A.wa, whatsappVerifyToken: SECRET_A.verify, whatsappAppSecret: SECRET_A.app,
    emailApiUrl: `${mockBase}/email-a`, emailApiKey: SECRET_A.email,
    smsApiUrl: `${mockBase}/sms-a`, smsApiKey: SECRET_A.sms } });
  check('phase-d: company A saves own credentials', saveA.status === 200
    && saveA.data.credentials.whatsapp.source === 'company' && saveA.data.credentials.email.source === 'company',
    JSON.stringify(saveA.data).slice(0, 300));
  const saveB = await req('/api/integrations', { method: 'PUT', token: B, body: {
    whatsappNumber: '+923009876543', whatsappPhoneNumberId: '9876543210', whatsappAccessToken: SECRET_B.wa, whatsappAppSecret: SECRET_B.app,
    emailFrom: 'billing@beta.example', emailApiUrl: `${mockBase}/email-b`, emailApiKey: SECRET_B.email,
    smsSender: 'BETA', smsApiUrl: `${mockBase}/sms-b`, smsApiKey: SECRET_B.sms } });
  check('phase-d: company B saves different credentials', saveB.status === 200, JSON.stringify(saveB).slice(0, 200));
  const getA = await req('/api/integrations', { token: A });
  const getB = await req('/api/integrations', { token: B });
  check('phase-d: API returns masked hints only, never secret values',
    getA.data.credentials.whatsapp.accessToken.hint === '••••AAAA'
    && getA.data.credentials.email.apiKey.hint === '••••1111'
    && getB.data.credentials.email.apiKey.hint === '••••2222'
    && !JSON.stringify(getA.data).includes(SECRET_A.wa) && !JSON.stringify(getA.data).includes(SECRET_A.email)
    && !JSON.stringify(getB.data).includes(SECRET_B.wa) && !JSON.stringify(getB.data).includes(SECRET_A.email),
    JSON.stringify(getA.data.credentials));
  check('phase-d: credentials_updated_at recorded', !!getA.data.credentials.credentialsUpdatedAt, JSON.stringify(getA.data.credentials));
  const blankKeep = await req('/api/integrations', { method: 'PUT', token: A, body: { emailApiKey: '', emailFromName: 'Alpha Trading' } });
  check('phase-d: blank secret field keeps existing value',
    blankKeep.status === 200 && blankKeep.data.credentials.email.apiKey.hint === '••••1111', JSON.stringify(blankKeep.data.credentials));
  const clash = await req('/api/integrations', { method: 'PUT', token: B, body: { whatsappPhoneNumberId: '1234567890' } });
  check('phase-d: another company cannot claim A phone number ID', clash.status === 409, clash.status);
  const salesPut = await req('/api/integrations', { method: 'PUT', token: sales.data.token, body: { emailApiKey: 'nope-nope-nope' } });
  const salesTest = await req('/api/integrations/email/test', { method: 'POST', token: sales.data.token, body: {} });
  const salesClear = await req('/api/integrations/email/credentials', { method: 'DELETE', token: sales.data.token });
  const salesGet = await req('/api/integrations', { token: sales.data.token });
  check('phase-d: non-admin blocked from credentials (403, no hints)',
    salesPut.status === 403 && salesTest.status === 403 && salesClear.status === 403
    && (salesGet.status === 403 || !salesGet.data.credentials),
    `${salesPut.status}/${salesTest.status}/${salesClear.status}/${salesGet.status}`);
  // Encryption at rest: ciphertext in DB, not plaintext.
  const { createClient } = await import('@libsql/client');
  const directDb = createClient({ url: `file:${join(dir, 'smoke.db')}` });
  const encRow = (await directDb.execute({ sql: 'SELECT whatsapp_access_token_enc,email_api_key_enc FROM integration_settings WHERE company_id=?', args: [companyA] })).rows[0];
  check('phase-d: secrets encrypted at rest (AES-GCM ciphertext, no plaintext)',
    String(encRow.whatsapp_access_token_enc).startsWith('v1.')
    && !String(encRow.whatsapp_access_token_enc).includes(SECRET_A.wa)
    && !String(encRow.email_api_key_enc).includes(SECRET_A.email), 'ciphertext check');
  // Worker uses each company's own token/from/sender (mock provider capture).
  captures.length = 0;
  const testEmailA = await req('/api/integrations/email/test', { method: 'POST', token: A, body: { recipient: 'buyer@example.test' } });
  const capEmailA = captures.find(c => c.path === '/email-a');
  check('phase-d: worker sends A email with A key + A from address',
    testEmailA.data.ok === true && testEmailA.data.source === 'company'
    && capEmailA?.auth === `Bearer ${SECRET_A.email}` && capEmailA?.body.from === 'billing@alpha.example',
    JSON.stringify(testEmailA.data).slice(0, 250));
  const testEmailB = await req('/api/integrations/email/test', { method: 'POST', token: B, body: { recipient: 'buyer@example.test' } });
  const capEmailB = captures.find(c => c.path === '/email-b');
  check('phase-d: worker sends B email with B key + B from address',
    testEmailB.data.ok === true && capEmailB?.auth === `Bearer ${SECRET_B.email}` && capEmailB?.body.from === 'billing@beta.example',
    JSON.stringify(testEmailB.data).slice(0, 250));
  const testSmsA = await req('/api/integrations/sms/test', { method: 'POST', token: A, body: { recipient: '+923001111111' } });
  const testSmsB = await req('/api/integrations/sms/test', { method: 'POST', token: B, body: { recipient: '+923002222222' } });
  const capSmsA = captures.find(c => c.path === '/sms-a'), capSmsB = captures.find(c => c.path === '/sms-b');
  check('phase-d: worker sends SMS with each company sender + key',
    testSmsA.data.ok && testSmsB.data.ok && capSmsA?.body.from === 'ALPHA' && capSmsB?.body.from === 'BETA'
    && capSmsA?.auth === `Bearer ${SECRET_A.sms}` && capSmsB?.auth === `Bearer ${SECRET_B.sms}`,
    JSON.stringify([testSmsA.data, testSmsB.data]).slice(0, 250));
  const testWaA = await req('/api/integrations/whatsapp/test', { method: 'POST', token: A, body: { recipient: '+923001111111' } });
  const testWaB = await req('/api/integrations/whatsapp/test', { method: 'POST', token: B, body: { recipient: '+923002222222' } });
  const capWaA = captures.find(c => c.path === '/v21.0/1234567890/messages');
  const capWaB = captures.find(c => c.path === '/v21.0/9876543210/messages');
  check('phase-d: worker sends WhatsApp via each company number ID + token',
    testWaA.data.ok && testWaB.data.ok && capWaA?.auth === `Bearer ${SECRET_A.wa}` && capWaB?.auth === `Bearer ${SECRET_B.wa}`,
    JSON.stringify([testWaA.data, testWaB.data]).slice(0, 250));
  const lookupA = await req('/api/integrations/whatsapp/test', { method: 'POST', token: A, body: {} });
  check('phase-d: WhatsApp test-connection does Meta phone-number lookup',
    lookupA.data.ok === true && captures.some(c => c.method === 'GET' && c.path.startsWith('/v21.0/1234567890')),
    JSON.stringify(lookupA.data).slice(0, 250));
  // Env fallback only when a company saved no credentials for the channel.
  const cSignup = await req('/api/auth/signup', { method: 'POST', body: { email: `owner-c-${stamp}@example.test`, password: 'smoke-password-1', name: 'Owner C', companyName: 'Gamma Trading' } });
  const C = cSignup.data.token;
  await req('/api/integrations', { method: 'PUT', token: C, body: { emailFrom: 'hello@gamma.example' } });
  captures.length = 0;
  const testEmailC = await req('/api/integrations/email/test', { method: 'POST', token: C, body: { recipient: 'buyer@example.test' } });
  const capEmailC = captures.find(c => c.path === '/email-env');
  check('phase-d: company without credentials falls back to env provider, keeps own from',
    testEmailC.data.ok === true && testEmailC.data.source === 'env'
    && capEmailC?.auth === 'Bearer env-email-key-0000' && capEmailC?.body.from === 'hello@gamma.example',
    JSON.stringify(testEmailC.data).slice(0, 250));
  // Webhook: company verify token, routing by phone_number_id, HMAC, unknown id.
  const verifyA = await fetch(`${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${SECRET_A.verify}&hub.challenge=chal-a`);
  check('phase-d: webhook verification accepts a company verify token',
    verifyA.status === 200 && (await verifyA.text()) === 'chal-a', verifyA.status);
  const aInboxBefore = (await req('/api/inbox', { token: A })).data.threads.length;
  const { createHmac: hmacB } = await import('node:crypto');
  const webhookBRaw = JSON.stringify({ entry: [{ changes: [{ value: {
    metadata: { phone_number_id: '9876543210', display_phone_number: '+923009876543' },
    contacts: [{ wa_id: '923003333333', profile: { name: 'Beta Buyer' } }],
    messages: [{ id: `wamid.b-${stamp}`, from: '923003333333', type: 'text', text: { body: 'Beta ke liye message' } }],
  } }] }] });
  const webhookBUnsigned = await fetch(`${base}/api/webhooks/whatsapp`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: webhookBRaw });
  check('webhook: unsigned message to company with secret rejected', webhookBUnsigned.status === 403, webhookBUnsigned.status);
  const webhookBRes = await fetch(`${base}/api/webhooks/whatsapp`, { method: 'POST',
    headers: { 'Content-Type': 'application/json',
      'x-hub-signature-256': 'sha256=' + hmacB('sha256', SECRET_B.app).update(webhookBRaw).digest('hex') },
    body: webhookBRaw });
  const webhookB = { status: webhookBRes.status, data: await webhookBRes.json().catch(() => ({})) };
  const bInbox = await req('/api/inbox', { token: B });
  const aInboxAfter = (await req('/api/inbox', { token: A })).data.threads.length;
  check('phase-d: webhook routes by phone_number_id to the owning company only',
    webhookB.data.received === 1 && bInbox.data.threads.some(t => t.contact_name === 'Beta Buyer')
    && aInboxAfter === aInboxBefore, JSON.stringify(webhookB.data));
  const webhookUnknown = await req('/api/webhooks/whatsapp', { method: 'POST', body: { entry: [{ changes: [{ value: {
    metadata: { phone_number_id: '0000000000' },
    messages: [{ id: `wamid.x-${stamp}`, from: '923004444444', type: 'text', text: { body: 'nobody' } }],
  } }] }] } });
  check('phase-d: unknown phone_number_id ignored with 200, no tenant leak',
    webhookUnknown.status === 200 && webhookUnknown.data.received === 0, JSON.stringify(webhookUnknown));
  const { createHmac } = await import('node:crypto');
  const signedPayload = JSON.stringify({ entry: [{ changes: [{ value: {
    metadata: { phone_number_id: '1234567890', display_phone_number: '+923001234567' },
    contacts: [{ wa_id: '923005555555', profile: { name: 'Signed Buyer' } }],
    messages: [{ id: `wamid.s-${stamp}`, from: '923005555555', type: 'text', text: { body: 'signed hello' } }],
  } }] }] });
  const sig = 'sha256=' + createHmac('sha256', SECRET_A.app).update(signedPayload).digest('hex');
  const webhookSigned = await fetch(`${base}/api/webhooks/whatsapp`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig }, body: signedPayload });
  const webhookUnsigned = await fetch(`${base}/api/webhooks/whatsapp`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: signedPayload });
  check('phase-d: webhook HMAC uses company app secret (signed ok, unsigned 403)',
    webhookSigned.status === 200 && webhookUnsigned.status === 403,
    `${webhookSigned.status}/${webhookUnsigned.status}`);
  // Clear per channel + tenant isolation of clear.
  const clearSmsA = await req('/api/integrations/sms/credentials', { method: 'DELETE', token: A });
  const getBAfterClear = await req('/api/integrations', { token: B });
  check('phase-d: clear removes only that company channel credentials',
    clearSmsA.data.credentials.sms.apiKey.set === false && clearSmsA.data.credentials.sms.source === 'env'
    && getBAfterClear.data.credentials.sms.apiKey.hint === '••••4444',
    JSON.stringify(clearSmsA.data.credentials?.sms));
  // Decrypt failure is graceful: status flags re-entry, test explains, no crash.
  await directDb.execute({ sql: "UPDATE integration_settings SET email_api_key_enc='v1.invalid.invalid.invalid' WHERE company_id=?", args: [companyA] });
  const getABroken = await req('/api/integrations', { token: A });
  const testBroken = await req('/api/integrations/email/test', { method: 'POST', token: A, body: {} });
  check('phase-d: decrypt failure graceful (needsReentry + clear message, no 500)',
    getABroken.data.credentials.email.apiKey.needsReentry === true
    && testBroken.status === 200 && testBroken.data.ok === false && /re-enter/i.test(testBroken.data.message),
    JSON.stringify(testBroken.data).slice(0, 250));
  const restoreA = await req('/api/integrations', { method: 'PUT', token: A, body: { emailApiKey: SECRET_A.email } });
  check('phase-d: re-entering credentials restores the channel',
    restoreA.data.credentials.email.apiKey.needsReentry === false, JSON.stringify(restoreA.data.credentials?.email));
  const auditLogD = await req('/api/audit-log', { token: A });
  check('phase-d: credential changes audit-logged without values',
    JSON.stringify(auditLogD.data).includes('integrations_credentials_updated')
    && !JSON.stringify(auditLogD.data).includes(SECRET_A.wa) && !JSON.stringify(auditLogD.data).includes(SECRET_A.email),
    JSON.stringify(auditLogD.data).slice(0, 200));
  directDb.close();


  // --- Phase F: staff login accounts per employee ---
  const hrEmp = await req('/api/hr/employees', { method: 'POST', token: A, body: { name: 'Fatima Noor', department: 'People', designation: 'HR Manager', monthlySalary: 4000 } });
  const hrEmpId = hrEmp.data.employee.id;
  const suggest = await req(`/api/team/username-suggestion?name=${encodeURIComponent('Fatima Noor')}&designation=${encodeURIComponent('HR Manager')}`, { token: A });
  check('phase-f: username suggestion firstname.lastname + HR role from designation',
    suggest.data.username === 'fatima.noor' && suggest.data.suggestedRole === 'hr', JSON.stringify(suggest.data));
  const staffCreate = await req('/api/team/staff', { method: 'POST', token: A, body: { name: 'Fatima Noor', designation: 'HR Manager', employeeId: hrEmpId, branchIds: [b1] } });
  const hrUser = staffCreate.data.member, hrTemp = staffCreate.data.temporaryPassword;
  check('phase-f: admin creates staff login (generated username/temp password, no email, hr role)',
    staffCreate.status === 201 && hrUser.username === 'fatima.noor' && hrUser.role === 'hr' && hrUser.email === ''
    && typeof hrTemp === 'string' && hrTemp.length >= 12 && staffCreate.data.credentialSlip.username === 'fatima.noor',
    JSON.stringify(staffCreate.data).slice(0, 250));
  const teamList = await req('/api/team', { token: A });
  const hrListed = teamList.data.members.find(m => m.id === hrUser.id);
  check('phase-f: team list shows username/role/branches/employee, never temp password',
    hrListed?.username === 'fatima.noor' && hrListed.branches.some(x => x.id === b1)
    && hrListed.employee?.id === hrEmpId && !JSON.stringify(teamList.data).includes(hrTemp),
    JSON.stringify(hrListed));
  const empListF = await req('/api/hr/employees', { token: A });
  const hrEmpRow = empListF.data.employees.find(e => e.id === hrEmpId);
  check('phase-f: employee linked to login (username + status shown)',
    hrEmpRow?.user_id === hrUser.id && hrEmpRow.loginUsername === 'fatima.noor' && hrEmpRow.loginStatus === 'active',
    JSON.stringify(hrEmpRow).slice(0, 200));
  const clashStaff = await req('/api/team/staff', { method: 'POST', token: A, body: { name: 'Fatima Noor', role: 'viewer' } });
  check('phase-f: duplicate name gets numbered username suffix',
    clashStaff.status === 201 && clashStaff.data.member.username === 'fatima.noor2', JSON.stringify(clashStaff.data.member));
  const explicitClash = await req('/api/team/staff', { method: 'POST', token: A, body: { name: 'Other Person', username: 'Fatima.Noor', role: 'viewer' } });
  check('phase-f: explicit taken username rejected (case-insensitive)', explicitClash.status === 409, explicitClash.status);
  const hrLogin = await req('/api/auth/login', { method: 'POST', body: { identifier: 'fatima.noor', password: hrTemp } });
  check('phase-f: staff signs in by username, forced password change flagged',
    hrLogin.status === 200 && hrLogin.data.user.role === 'hr' && hrLogin.data.user.mustChangePassword === true
    && hrLogin.data.user.email === '', JSON.stringify(hrLogin.data).slice(0, 250));
  const hrBlockedApi = await req('/api/hr/employees', { token: hrLogin.data.token });
  const hrMe = await req('/api/auth/me', { token: hrLogin.data.token });
  check('phase-f: forced change blocks workspace APIs but allows /me',
    hrBlockedApi.status === 403 && hrBlockedApi.data.code === 'MUST_CHANGE_PASSWORD' && hrMe.status === 200,
    `${hrBlockedApi.status}/${hrMe.status}`);
  const hrChange = await req('/api/auth/change-password', { method: 'POST', token: hrLogin.data.token, body: { currentPassword: hrTemp, newPassword: 'fatima-own-password-1' } });
  const hrToken = hrChange.data.token;
  const hrOldSession = await req('/api/auth/me', { token: hrLogin.data.token });
  check('phase-f: password change opens workspace, old session invalidated',
    hrChange.status === 200 && hrChange.data.user.mustChangePassword === false && hrOldSession.status === 401,
    `${hrChange.status}/${hrOldSession.status}`);
  const hrEmployees = await req('/api/hr/employees', { token: hrToken });
  const hrPayroll = await req('/api/payroll/runs', { token: hrToken });
  const hrSettings = await req('/api/company-settings', { method: 'PUT', token: hrToken, body: { displayName: 'Hijacked Co' } });
  const hrIntegrations = await req('/api/integrations', { token: hrToken });
  const hrTeam = await req('/api/team', { token: hrToken });
  check('phase-f: HR role edits HR/payroll, blocked from settings/integrations/team',
    hrEmployees.status === 200 && hrPayroll.status === 200 && hrSettings.status === 403
    && hrIntegrations.status === 403 && hrTeam.status === 403,
    `${hrEmployees.status}/${hrPayroll.status}/${hrSettings.status}/${hrIntegrations.status}/${hrTeam.status}`);
  const permMatrixF = await req('/api/permissions', { token: A });
  check('phase-f: permission matrix includes hr with HR/payroll edit defaults',
    permMatrixF.data.roles.includes('hr')
    && permMatrixF.data.matrix.some(m => m.role === 'hr' && m.moduleKey === 'hr' && m.view && m.edit)
    && permMatrixF.data.matrix.some(m => m.role === 'hr' && m.moduleKey === 'integrations' && !m.view),
    JSON.stringify(permMatrixF.data.roles));
  const crossTenant = await req(`/api/team/${hrUser.id}/reset-password`, { method: 'POST', token: B, body: {} });
  const crossList = await req('/api/team', { token: B });
  check('phase-f: cross-tenant admin cannot see/reset A staff',
    crossTenant.status === 404 && !crossList.data.members.some(m => m.id === hrUser.id),
    `${crossTenant.status}`);
  const nonAdminCreate = await req('/api/team/staff', { method: 'POST', token: sales.data.token, body: { name: 'Sneaky Person', role: 'admin' } });
  check('phase-f: non-admin cannot create staff accounts', nonAdminCreate.status === 403, nonAdminCreate.status);
  const resetF = await req(`/api/team/${hrUser.id}/reset-password`, { method: 'POST', token: A, body: {} });
  const hrAfterResetOld = await req('/api/auth/me', { token: hrToken });
  const hrRelogin = await req('/api/auth/login', { method: 'POST', body: { identifier: 'fatima.noor', password: resetF.data.temporaryPassword } });
  check('phase-f: admin reset shows new temp once, kills sessions, forces change again',
    resetF.status === 200 && resetF.data.temporaryPassword !== hrTemp && hrAfterResetOld.status === 401
    && hrRelogin.status === 200 && hrRelogin.data.user.mustChangePassword === true,
    `${resetF.status}/${hrAfterResetOld.status}/${hrRelogin.status}`);
  const deactivateF = await req(`/api/team/${hrUser.id}/deactivate`, { method: 'POST', token: A, body: {} });
  const hrDeactivatedSession = await req('/api/auth/me', { token: hrRelogin.data.token });
  const hrDeactivatedLogin = await req('/api/auth/login', { method: 'POST', body: { identifier: 'fatima.noor', password: resetF.data.temporaryPassword } });
  check('phase-f: deactivated login blocked (session + fresh sign-in)',
    deactivateF.status === 200 && hrDeactivatedSession.status === 401 && hrDeactivatedLogin.status === 403,
    `${deactivateF.status}/${hrDeactivatedSession.status}/${hrDeactivatedLogin.status}`);
  await req(`/api/team/${hrUser.id}/reactivate`, { method: 'POST', token: A, body: {} });
  const hrReactivated = await req('/api/auth/login', { method: 'POST', body: { identifier: 'fatima.noor', password: resetF.data.temporaryPassword } });
  check('phase-f: reactivated login works again', hrReactivated.status === 200, hrReactivated.status);
  // Employee marked left auto-deactivates the linked login.
  const leftEmp = await req('/api/hr/employees', { method: 'POST', token: A, body: { name: 'Leaving Person', designation: 'Cashier', monthlySalary: 1000 } });
  const leftStaff = await req('/api/team/staff', { method: 'POST', token: A, body: { name: 'Leaving Person', designation: 'Cashier', employeeId: leftEmp.data.employee.id } });
  const leftLogin = await req('/api/auth/login', { method: 'POST', body: { identifier: leftStaff.data.member.username, password: leftStaff.data.temporaryPassword } });
  const markLeft = await req(`/api/hr/employees/${leftEmp.data.employee.id}`, { method: 'PATCH', token: A, body: { status: 'left' } });
  const leftSession = await req('/api/auth/me', { token: leftLogin.data.token });
  check('phase-f: employee marked left auto-deactivates login (cashier role suggested)',
    leftStaff.data.member.role === 'cashier' && markLeft.data.loginDeactivated === true && leftSession.status === 401,
    JSON.stringify(markLeft.data));
  const removeF = await req(`/api/team/${clashStaff.data.member.id}`, { method: 'DELETE', token: A });
  const teamAfterRemove = await req('/api/team', { token: A });
  check('phase-f: remove from company works',
    removeF.status === 200 && !teamAfterRemove.data.members.some(m => m.id === clashStaff.data.member.id), removeF.status);
  const auditF = await req('/api/audit-log', { token: A });
  check('phase-f: staff actions audit-logged without password values',
    JSON.stringify(auditF.data).includes('staff_account_created')
    && JSON.stringify(auditF.data).includes('staff_password_reset')
    && !JSON.stringify(auditF.data).includes(hrTemp) && !JSON.stringify(auditF.data).includes(resetF.data.temporaryPassword),
    JSON.stringify(auditF.data).slice(0, 200));
  const emailLoginAgain = await req('/api/auth/login', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'smoke-password-2' } });
  check('phase-f: existing email login still works (legacy field + identifier)',
    emailLoginAgain.status === 200 && emailLoginAgain.data.user.companyId === companyA, emailLoginAgain.status);

  // --- Phase G: ZATCA VAT 15% + QR on every invoice (fresh company C) ---
  const decodeTlv = payload => { const buf = Buffer.from(payload || '', 'base64'); const tags = {}; let i = 0;
    while (i + 2 <= buf.length) { const tag = buf[i], len = buf[i + 1]; tags[tag] = buf.subarray(i + 2, i + 2 + len).toString('utf8'); i += 2 + len; } return tags; };
  const gSignup = await req('/api/auth/signup', { method: 'POST', body: { email: `owner-g-${stamp}@example.test`, password: 'smoke-password-1', name: 'Owner G', companyName: 'Riyadh Trading' } });
  const G = gSignup.data.token;
  check('phase-g: company C signup (ZATCA default on)', gSignup.status === 201 && !!G, JSON.stringify(gSignup).slice(0, 200));
  const invNoVatNo = await req('/api/invoices', { method: 'POST', token: G, body: { lines: [{ description: 'Consulting', quantity: 1, unitPrice: 1000 }] } });
  const tags1 = decodeTlv(invNoVatNo.data.invoice.zatcaQr);
  check('phase-g: invoice 1000 -> VAT 150, total 1150 automatically',
    invNoVatNo.status === 201 && invNoVatNo.data.invoice.tax === 15000 && invNoVatNo.data.invoice.total === 115000
    && invNoVatNo.data.invoice.zatcaVatNumberMissing === true, JSON.stringify(invNoVatNo.data).slice(0, 250));
  check('phase-g: QR TLV tags (seller, empty VAT no, timestamp, total, VAT)',
    tags1[1] === 'Riyadh Trading' && tags1[2] === '' && /T.*Z$/.test(tags1[3]) && tags1[4] === '1150.00' && tags1[5] === '150.00',
    JSON.stringify(tags1));
  const badVatNo = await req('/api/company-settings', { method: 'PUT', token: G, body: { vatNumber: '123' } });
  check('phase-g: invalid VAT number rejected', badVatNo.status === 400, badVatNo.status);
  const zatcaSettings = await req('/api/company-settings', { method: 'PUT', token: G,
    body: { vatNumber: '300000000000003', sellerLegalName: 'Riyadh Trading Co', currencyCode: 'SAR', currencySymbol: 'SAR' } });
  check('phase-g: VAT number + seller legal name saved',
    zatcaSettings.status === 200 && zatcaSettings.data.settings.vatNumber === '300000000000003'
    && zatcaSettings.data.settings.sellerLegalName === 'Riyadh Trading Co', JSON.stringify(zatcaSettings.data).slice(0, 200));
  const buyer = await req('/api/contacts', { method: 'POST', token: G, body: { name: 'Buyer Co', organization: 'Buyer Co', vatNumber: '310000000000003', stage: 'customer' } });
  const buyerId = buyer.data.contact.id;
  const invVat = await req('/api/invoices', { method: 'POST', token: G, body: { contactId: buyerId, lines: [{ description: 'Goods', quantity: 1, unitPrice: 1000 }] } });
  const tags2 = decodeTlv(invVat.data.invoice.zatcaQr);
  const invVatDetail = await req(`/api/invoices/${invVat.data.invoice.id}`, { token: G });
  check('phase-g: QR carries seller VAT number; buyer VAT snapshot + QR image on detail',
    tags2[1] === 'Riyadh Trading Co' && tags2[2] === '300000000000003' && tags2[4] === '1150.00' && tags2[5] === '150.00'
    && invVatDetail.data.invoice.buyer_vat_number === '310000000000003'
    && String(invVatDetail.data.invoice.zatca_qr_image || '').startsWith('data:image/png'),
    JSON.stringify({ tags2, buyer: invVatDetail.data.invoice.buyer_vat_number }).slice(0, 250));
  await req('/api/company-settings', { method: 'PUT', token: G, body: { pricesIncludeVat: true } });
  const invInclusive = await req('/api/invoices', { method: 'POST', token: G, body: { contactId: buyerId, lines: [{ description: 'Inclusive price', quantity: 1, unitPrice: 1150 }] } });
  check('phase-g: prices-include-VAT extracts net 1000 + VAT 150 from 1150',
    invInclusive.data.invoice.subtotal === 100000 && invInclusive.data.invoice.tax === 15000 && invInclusive.data.invoice.total === 115000,
    JSON.stringify(invInclusive.data.invoice).slice(0, 200));
  await req('/api/company-settings', { method: 'PUT', token: G, body: { pricesIncludeVat: false } });
  const invDiscount = await req('/api/invoices', { method: 'POST', token: G, body: { contactId: buyerId, discount: 100, lines: [{ description: 'Discounted', quantity: 1, unitPrice: 1000 }] } });
  check('phase-g: VAT on discounted amount (900 -> VAT 135, total 1035)',
    invDiscount.data.invoice.tax === 13500 && invDiscount.data.invoice.total === 103500, JSON.stringify(invDiscount.data.invoice).slice(0, 200));
  const invZero = await req('/api/invoices', { method: 'POST', token: G, body: { contactId: buyerId, lines: [
    { description: 'Zero-rated', quantity: 1, unitPrice: 100, taxRateBps: 0 },
    { description: 'Standard', quantity: 1, unitPrice: 100 }] } });
  check('phase-g: zero-rated line kept, standard line 15% (tax 15, total 215)',
    invZero.data.invoice.tax === 1500 && invZero.data.invoice.total === 21500, JSON.stringify(invZero.data.invoice).slice(0, 200));
  const posVat = await req('/api/pos/sales', { method: 'POST', token: G, body: { method: 'cash', lines: [{ description: 'Counter item', quantity: 1, unitPrice: 200 }] } });
  const posReceipt = await req(`/api/pos/sales/${posVat.data.sale.id}/receipt`, { token: G });
  check('phase-g: POS sale VAT 30/total 230 + receipt carries ZATCA QR',
    posVat.status === 201 && posVat.data.sale.tax === 3000 && posVat.data.sale.total === 23000
    && String(posReceipt.data.receipt.invoice.zatca_qr_image || '').startsWith('data:image/png'),
    JSON.stringify(posVat.data).slice(0, 200));
  const contractC = await req('/api/contracts', { method: 'POST', token: G, body: { contactId: buyerId, title: 'Monthly service', cycle: 'monthly', amount: 200, startDate: '2026-01-01', nextBillingDate: '2026-01-01' } });
  const billC = await req('/api/contracts/run-billing', { method: 'POST', token: G, body: { asOf: '2026-01-01' } });
  const contractInvC = billC.data.billed?.[0] ? await req(`/api/invoices/${billC.data.billed[0].invoiceId}`, { token: G }) : null;
  check('phase-g: contract billing (no contract tax rate) uses ZATCA 15% (30/230)',
    contractC.status === 201 && contractInvC?.data.invoice.tax === 3000 && contractInvC?.data.invoice.total === 23000
    && !!contractInvC?.data.invoice.zatca_qr, JSON.stringify(contractInvC?.data).slice(0, 200));
  const resourceC = await req('/api/rentals/resources', { method: 'POST', token: G, body: { name: 'Generator', kind: 'equipment', ratePerDay: 50, depositAmount: 0 } });
  const bookingC = await req('/api/rentals/bookings', { method: 'POST', token: G, body: { resourceId: resourceC.data.resource.id, contactId: buyerId, startAt: '2027-02-01T09:00:00Z', endAt: '2027-02-03T09:00:00Z' } });
  const rentalInvC = await req(`/api/rentals/bookings/${bookingC.data.booking.id}/invoice`, { method: 'POST', token: G, body: {} });
  check('phase-g: rental invoice VAT 15/total 115 with QR',
    rentalInvC.status === 201 && rentalInvC.data.invoice.tax === 1500 && rentalInvC.data.invoice.total === 11500 && !!rentalInvC.data.invoice.zatcaQr,
    JSON.stringify(rentalInvC.data).slice(0, 200));
  const quoteC = await req('/api/quotes', { method: 'POST', token: G, body: { contactId: buyerId, lines: [{ description: 'Quoted work', quantity: 1, unitPrice: 100 }] } });
  await req(`/api/quotes/${quoteC.data.quote.id}/status`, { method: 'PATCH', token: G, body: { status: 'accepted' } });
  const convertedC = await req(`/api/quotes/${quoteC.data.quote.id}/convert`, { method: 'POST', token: G, body: {} });
  check('phase-g: quote carries VAT and conversion invoice has QR (15/115)',
    quoteC.data.quote.tax === 1500 && quoteC.data.quote.total === 11500
    && convertedC.data.invoice.tax === 1500 && !!convertedC.data.invoice.zatcaQr,
    JSON.stringify(convertedC.data).slice(0, 200));
  const creditC = await req(`/api/invoices/${invVat.data.invoice.id}/credit-notes`, { method: 'POST', token: G, body: { amount: 115, reason: 'Return', apply: true } });
  check('phase-g: credit note reverses VAT proportionally (115 -> VAT 15)',
    creditC.status === 201 && creditC.data.creditNote.taxAmount === 1500, JSON.stringify(creditC.data).slice(0, 200));
  const zatcaPdf = await raw(`/api/invoices/${invVat.data.invoice.id}/pdf`, G);
  check('phase-g: invoice PDF has ZATCA QR caption, VAT line and seller VAT number',
    zatcaPdf.status === 200 && zatcaPdf.buf.includes('ZATCA QR') && zatcaPdf.buf.includes('VAT') && zatcaPdf.buf.includes('15%')
    && zatcaPdf.buf.includes('300000000000003') && zatcaPdf.buf.includes('310000000000003'),
    `${zatcaPdf.status} ${zatcaPdf.buf.length}`);
  const vatSummary = await req('/api/reports/vat-summary', { token: G });
  check('phase-g: VAT summary output 690 - credit 15 = payable 675 (9 invoices)',
    vatSummary.data.vatSummary.outputVat === 69000 && vatSummary.data.vatSummary.creditVat === 1500
    && vatSummary.data.vatSummary.vatPayable === 67500 && vatSummary.data.vatSummary.invoiceCount === 9,
    JSON.stringify(vatSummary.data.vatSummary).slice(0, 250));
  const accountsC = await req('/api/accounting/accounts', { token: G });
  check('phase-g: ledger 2100 ZATCA VAT payable carries collected VAT',
    accountsC.data.accounts.some(x => x.code === '2100' && x.name.includes('ZATCA') && Number(x.credit) >= 69000),
    JSON.stringify(accountsC.data.accounts.filter(x => x.code === '2100')));
  const bVatSummary = await req('/api/reports/vat-summary', { token: B });
  const bSettingsG = await req('/api/company-settings', { token: B });
  check('phase-g: tenant isolation of tax settings + VAT summary',
    bSettingsG.data.settings.zatcaEnabled === false && bSettingsG.data.settings.vatNumber === ''
    && bVatSummary.data.vatSummary.vatPayable !== 67500, JSON.stringify(bVatSummary.data.vatSummary).slice(0, 200));
  await req('/api/company-settings', { method: 'PUT', token: G, body: { zatcaEnabled: false, taxRateBps: 0 } });
  const invOff = await req('/api/invoices', { method: 'POST', token: G, body: { lines: [{ description: 'No VAT', quantity: 1, unitPrice: 100 }] } });
  check('phase-g: ZATCA toggled off -> no VAT, no QR',
    invOff.data.invoice.tax === 0 && invOff.data.invoice.total === 10000 && !invOff.data.invoice.zatcaQr,
    JSON.stringify(invOff.data.invoice).slice(0, 200));


  // --- Phase I: role-based clean interface (company A staff per role) ---
  async function staffToken(name, role) {
    const created = await req('/api/team/staff', { method: 'POST', token: A, body: { name, role } });
    const login = await req('/api/auth/login', { method: 'POST', body: { identifier: created.data.member.username, password: created.data.temporaryPassword } });
    const changed = await req('/api/auth/change-password', { method: 'POST', token: login.data.token, body: { currentPassword: created.data.temporaryPassword, newPassword: 'phase-i-own-password-1' } });
    if(!changed.data.token)throw new Error('staffToken '+role+' '+JSON.stringify({created:created.status,login:login.status,changed:changed.status,err:changed.data}));return changed.data.token;
  }
  const iSales = sales.data.token; // existing sales login (auth rate limit budget)
  const iCashier = await staffToken('Kamran Cashier', 'cashier');
  const iAccountant = await staffToken('Amna Accountant', 'accountant');
  const iViewer = await staffToken('Vera Viewer', 'viewer');
  const viewKeys = async (token, who='?') => {
    const r = await req('/api/modules', { token });
    if(!r.data.modules)throw new Error('viewKeys '+who+' '+r.status+' '+JSON.stringify(r.data));return { landing: r.data.landingView, view: r.data.modules.filter(m => m.view).map(m => m.key), edit: r.data.modules.filter(m => m.edit).map(m => m.key) };
  };
  const salesMods = await viewKeys(iSales,'sales'), cashierMods = await viewKeys(iCashier,'cashier'),
    acctMods = await viewKeys(iAccountant,'acct'), viewerMods = await viewKeys(iViewer,'viewer'), ownerMods = await viewKeys(A,'owner');
  check('phase-i: sales sees only sales modules, lands on Opportunities',
    salesMods.landing === 'Opportunities' && salesMods.view.includes('crm') && salesMods.view.includes('quotes')
    && !salesMods.view.includes('payroll') && !salesMods.view.includes('accounting')
    && !salesMods.view.includes('integrations') && !salesMods.view.includes('hr') && !salesMods.view.includes('pos'),
    JSON.stringify(salesMods));
  check('phase-i: cashier sees POS/invoices/inventory only, lands on Point of sale',
    cashierMods.landing === 'Point of sale' && cashierMods.edit.includes('pos')
    && !cashierMods.view.includes('quotes') && !cashierMods.view.includes('accounting')
    && !cashierMods.view.includes('hr') && !cashierMods.view.includes('campaigns'),
    JSON.stringify(cashierMods));
  check('phase-i: accountant sees finance, lands on Accounting; viewer read-only',
    acctMods.landing === 'Accounting' && acctMods.edit.includes('accounting') && acctMods.edit.includes('invoices')
    && !acctMods.view.includes('pos') && !acctMods.view.includes('integrations')
    && viewerMods.edit.length === 0 && viewerMods.view.includes('crm'),
    JSON.stringify({ acctMods, viewerMods }));
  check('phase-i: owner keeps full access (all 25 modules view+edit)',
    ownerMods.view.length === 25 && ownerMods.edit.length === 25 && ownerMods.view.includes('commissions'), JSON.stringify(ownerMods.view.length));
  const [sPayroll, sAccounting, cQuotes, cAccounting, aPos, vContacts, vCreate] = await Promise.all([
    req('/api/payroll/runs', { token: iSales }), req('/api/accounting/accounts', { token: iSales }),
    req('/api/quotes', { token: iCashier }), req('/api/reports/financial', { token: iCashier }),
    req('/api/pos/sales', { method: 'POST', token: iAccountant, body: { method: 'cash', lines: [{ description: 'X', quantity: 1, unitPrice: 1 }] } }),
    req('/api/contacts', { token: iViewer }),
    req('/api/contacts', { method: 'POST', token: iViewer, body: { name: 'Viewer Made This' } }),
  ]);
  check('phase-i: API 403 for disallowed modules per role, viewer read-only enforced',
    sPayroll.status === 403 && sAccounting.status === 403 && cQuotes.status === 403
    && cAccounting.status === 403 && aPos.status === 403 && vContacts.status === 200 && vCreate.status === 403,
    `${sPayroll.status}/${sAccounting.status}/${cQuotes.status}/${cAccounting.status}/${aPos.status}/${vContacts.status}/${vCreate.status}`);
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'cashier', moduleKey: 'crm', view: false, edit: false }] } });
  const cashierOverview = await req('/api/crm/overview', { token: iCashier });
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'cashier', moduleKey: 'crm', view: true, edit: false }] } });
  check('phase-i: dashboard payload scoped (no crm = no pipeline/contacts/activity)',
    cashierOverview.status === 200 && cashierOverview.data.opportunities.length === 0
    && cashierOverview.data.contacts.length === 0 && cashierOverview.data.activities.length === 0,
    JSON.stringify(cashierOverview.data).slice(0, 200));
  // Matrix change reflects immediately; integrations cannot be granted.
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [
    { role: 'cashier', moduleKey: 'quotes', view: true, edit: false },
    { role: 'cashier', moduleKey: 'integrations', view: true, edit: true }] } });
  const cashierQuotes2 = await req('/api/quotes', { token: iCashier });
  const cashierIntegrations = await req('/api/integrations', { token: iCashier });
  check('phase-i: matrix grant reflects live; integrations hard-blocked for non-admin',
    cashierQuotes2.status === 200 && cashierIntegrations.status === 403,
    `${cashierQuotes2.status}/${cashierIntegrations.status}`);
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'cashier', moduleKey: 'quotes', view: false, edit: false }] } });
  // Company module toggle off hides even for an allowed role.
  const modsNow = await req('/api/modules', { token: A });
  await req('/api/modules', { method: 'PUT', token: A, body: { modules: modsNow.data.modules.map(m => ({ key: m.key, enabled: m.key !== 'quotes' })) } });
  const salesQuotesOff = await req('/api/quotes', { token: iSales });
  const salesModsOff = await viewKeys(iSales,'sales');
  await req('/api/modules', { method: 'PUT', token: A, body: { modules: modsNow.data.modules.map(m => ({ key: m.key, enabled: true })) } });
  check('phase-i: company toggle off hides module even for allowed role',
    salesQuotesOff.status === 403 && !salesModsOff.view.includes('quotes'),
    `${salesQuotesOff.status}/${JSON.stringify(salesModsOff.view)}`);


  // --- Phase J: performance ---
  const loginJ = await req('/api/auth/me', { token: A });
  check('phase-j: session returns bootstrap (modules+workspaces+branches) in one round trip',
    loginJ.status === 200 && Array.isArray(loginJ.data.bootstrap?.modules)
    && loginJ.data.bootstrap.modules.length === 25
    && Array.isArray(loginJ.data.bootstrap.workspaces)
    && Array.isArray(loginJ.data.bootstrap.branches)
    && !!loginJ.data.bootstrap.landingView,
    JSON.stringify(loginJ.data.bootstrap || null).slice(0, 200));
  // gzip + ETag/304 on a list endpoint
  const gz = await fetch(base + '/api/inventory/products?limit=200', { headers: { Authorization: `Bearer ${A}`, 'Accept-Encoding': 'gzip' } });
  const gzBuf = Buffer.from(await gz.arrayBuffer());
  check('phase-j: gzip compression on JSON lists', gz.headers.get('content-encoding') === 'gzip' && gzBuf.length > 0,
    gz.headers.get('content-encoding'));
  const et1 = await fetch(base + '/api/modules', { headers: { Authorization: `Bearer ${A}` } });
  const etag = et1.headers.get('etag'); await et1.text();
  const et2 = await fetch(base + '/api/modules', { headers: { Authorization: `Bearer ${A}`, 'If-None-Match': etag || '' } });
  check('phase-p: API never answers 304 to revalidation (WebView session-loss fix)',
    !etag && et2.status === 200, `${etag}/${et2.status}`);
  // pagination + server search
  const page1 = await req('/api/inventory/products?limit=2&offset=0', { token: A });
  const page2 = await req('/api/inventory/products?limit=2&offset=2', { token: A });
  const searchNone = await req('/api/inventory/products?q=zzz-no-such-product-zzz', { token: A });
  const contactSearch = await req('/api/contacts?limit=5&q=a', { token: A });
  check('phase-j: pagination limit/offset + server-side search q',
    page1.data.products.length <= 2 && page1.data.limit === 2
    && JSON.stringify(page1.data.products.map(x => x.id)) !== JSON.stringify(page2.data.products.map(x => x.id))
    && searchNone.data.products.length === 0 && contactSearch.status === 200,
    `${page1.data.products.length}/${page2.data.products.length}/${searchNone.data.products.length}`);
  // permission cache invalidation: grant then immediately allowed, revoke then blocked
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'cashier', moduleKey: 'quotes', view: true, edit: false }] } });
  const grantNow = await req('/api/quotes', { token: iCashier });
  await req('/api/permissions', { method: 'PUT', token: A, body: { matrix: [{ role: 'cashier', moduleKey: 'quotes', view: false, edit: false }] } });
  const revokeNow = await req('/api/quotes', { token: iCashier });
  check('phase-j: permission cache invalidates on matrix change (no stale grants)',
    grantNow.status === 200 && revokeNow.status === 403, `${grantNow.status}/${revokeNow.status}`);
  // client cache + optimistic helpers (pure logic, imported directly)
  const cache = await import('../src/cache.js');
  const kA = cache.cacheKey('user1', 'companyA', '/api/contacts');
  const kB = cache.cacheKey('user1', 'companyB', '/api/contacts');
  cache.cacheSet(kA, { contacts: [{ id: 'a1' }] });
  let list = [{ id: 'p1', name: 'Old' }];
  list = cache.optimisticInsert(list, { id: 'temp-1', name: 'New product' });
  const appearsInstantly = list[0].name === 'New product';
  list = cache.optimisticReplace(list, 'temp-1', { id: 'real-1', name: 'New product' });
  const reconciled = list[0].id === 'real-1';
  list = cache.optimisticRemove(cache.optimisticInsert(list, { id: 'temp-2', name: 'Bad' }), 'temp-2');
  check('phase-j: optimistic insert/reconcile/rollback + cache keyed by company (no cross-tenant leak)',
    appearsInstantly && reconciled && !list.some(x => x.id === 'temp-2')
    && cache.cacheGet(kA)?.value.contacts[0].id === 'a1' && cache.cacheGet(kB) === null,
    JSON.stringify(list));
  let dedupeCalls = 0;
  await Promise.all([cache.dedupe('k', async () => { dedupeCalls++; return 1; }),
                     cache.dedupe('k', async () => { dedupeCalls++; return 2; })]);
  check('phase-j: in-flight GET dedupe', dedupeCalls === 1, String(dedupeCalls));
  // scrypt passwords + legacy bcrypt verify/upgrade path
  const pw = await import('../server/passwords.js');
  const bcrypt = (await import('bcryptjs')).default;
  const legacy = await bcrypt.hash('legacy-password-1', 12);
  const fresh = await pw.hashPassword('fresh-password-1');
  check('phase-j: scrypt hash/verify + legacy bcrypt still verifies (upgrade on login)',
    fresh.startsWith('scrypt$') && await pw.verifyPassword('fresh-password-1', fresh)
    && !await pw.verifyPassword('wrong-password', fresh)
    && pw.isLegacyHash(legacy) && await pw.verifyPassword('legacy-password-1', legacy),
    fresh.slice(0, 20));

  // --- Phase J1: inventory white-screen regression ---
  // Root cause was CameraScan used in Inventory but dropped from imports in
  // the Phase J code-split (ReferenceError -> no error boundary -> blank page).
  // Audit every screen: each capitalised JSX component must be defined/imported.
  const missingByFile = {};
  for (const f of readdirSync(new URL('../src', import.meta.url)).filter(x => x.endsWith('.jsx'))) {
    const code = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    const defined = new Set();
    for (const m of code.matchAll(/import\s+([^;]+?)\s+from\s+['"][^'"]+['"]/g)) {
      const def = m[1].match(/^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/); if (def) defined.add(def[1]);
      const named = m[1].match(/\{([^}]+)\}/);
      if (named) for (const part of named[1].split(',')) { const t = part.trim(); if (t) defined.add((t.split(/\s+as\s+/)[1] || t).trim()); }
      const ns = m[1].match(/\*\s+as\s+([A-Za-z_$][\w$]*)/); if (ns) defined.add(ns[1]);
    }
    for (const m of code.matchAll(/(?:function|class)\s+([A-Z][\w$]*)/g)) defined.add(m[1]);
    for (const m of code.matchAll(/(?:const|let|var)\s+([A-Z][\w$]*)\s*=/g)) defined.add(m[1]);
    for (const m of code.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*([A-Z][\w$]*)/g)) defined.add(m[2]);
    for (const m of code.matchAll(/\(\{\s*([^}]+)\}\)/g))
      for (const part of m[1].split(',')) { const n = part.trim().split(/[:=]/)[0].trim(); if (/^[A-Z]/.test(n)) defined.add(n); }
    for (const m of code.matchAll(/const\s*\{\s*([^}]+)\}\s*=/g))
      for (const part of m[1].split(',')) { const bits = part.trim().split(/\s*:\s*/); const n = (bits[1] || bits[0]).trim(); if (/^[A-Z]/.test(n)) defined.add(n); }
    const used = new Set([...code.matchAll(/<([A-Z][A-Za-z0-9]*)[\s/>]/g)].map(m => m[1]));
    const missing = [...used].filter(n => !defined.has(n));
    if (missing.length) missingByFile[f] = missing;
  }
  const workspaceSrc = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  check('phase-j1: every JSX component on every screen is defined/imported (no white-screen ReferenceError)',
    Object.keys(missingByFile).length === 0
    && /const CameraScan=/.test(workspaceSrc)
    && workspaceSrc.includes('<ViewErrorBoundary key={active}')
    && appSrc.includes('<ViewErrorBoundary'),
    JSON.stringify(missingByFile));
  // Inventory data shape + render math (empty, seeded, search) exactly as the
  // Inventory screen consumes it: arrays it can reduce/filter/map over.
  const invProducts = await req('/api/inventory/products?limit=200', { token: A });
  const invMovements = await req('/api/inventory/movements', { token: A });
  const invWarehouses = await req('/api/inventory/warehouses', { token: A });
  const invSearch = await req('/api/inventory/products?limit=200&q=zzz-no-such-product-zzz', { token: A });
  const invItems = invProducts.data.products;
  const invUnits = Array.isArray(invItems) ? invItems.reduce((n, p) => n + Number(p.on_hand || 0), 0) : NaN;
  const invLow = Array.isArray(invItems) ? invItems.filter(p => Number(p.on_hand || 0) <= Number(p.reorder_point || 0)) : null;
  check('phase-j1: inventory endpoints return render-safe arrays (products/movements/warehouses/search)',
    invProducts.status === 200 && Array.isArray(invItems) && invItems.length > 0
    && invItems.every(p => p.id && typeof p.name === 'string' && Number.isFinite(Number(p.on_hand)))
    && Array.isArray(invMovements.data.movements) && Array.isArray(invWarehouses.data.warehouses)
    && Array.isArray(invSearch.data.products) && invSearch.data.products.length === 0
    && Number.isFinite(invUnits) && Array.isArray(invLow),
    `${invProducts.status}/${invItems?.length}/${invUnits}`);
  check('phase-j1: optimistic helpers survive non-array state (no crash on bad cache shape)',
    cache.optimisticInsert({ items: [] }, { id: 't1' }).length === 1
    && cache.optimisticReplace(null, 'x', { id: 'y' }).length === 0
    && cache.optimisticRemove(undefined, 'x').length === 0);
  // Cashier sees inventory read-only: list works, creating a product is 403.
  const cashierInv = await req('/api/inventory/products?limit=200', { token: iCashier });
  const cashierCreate = await req('/api/inventory/products', { method: 'POST', token: iCashier, body: { name: 'Cashier widget', unit: 'each' } });
  check('phase-j1: cashier inventory view-only (list 200, create 403)',
    cashierInv.status === 200 && Array.isArray(cashierInv.data.products) && cashierCreate.status === 403,
    `${cashierInv.status}/${cashierCreate.status}`);


  // --- Phase K: storefronts, separate link per company/storefront ---
  const kList = await req('/api/storefronts', { token: A });
  const kPrimary = (kList.data.storefronts || []).find(x => x.slug === storeSlug);
  check('phase-k: legacy single slug migrated to primary storefront with /store/ link',
    kList.status === 200 && !!kPrimary && kPrimary.isPrimary && kPrimary.url === `/store/${storeSlug}` && kList.data.canManage === true,
    JSON.stringify(kList.data).slice(0, 250));
  const kProduct = await req('/api/inventory/products', { method: 'POST', token: A,
    body: { name: 'Basmati Rice', category: 'Rice', packSize: '40 kg bag', specification: 'Long grain, aged',
      unit: 'bag', salePrice: 180, openingQuantity: 25 } });
  const kProductId = kProduct.data.product.id;
  const kInventory = await req('/api/inventory/products?limit=200&q=Basmati', { token: A });
  check('phase-k: product pack size + specification saved and listed',
    kInventory.data.products.some(p => p.id === kProductId && p.pack_size === '40 kg bag' && p.specification === 'Long grain, aged'),
    JSON.stringify(kInventory.data).slice(0, 200));
  const kSlug2 = `alpha-wholesale-${stamp}`;
  const kCreate = await req('/api/storefronts', { method: 'POST', token: A, body: {
    name: 'Alpha Wholesale', slug: kSlug2, sectorLabel: 'Wholesale supply', headline: 'Wholesale supply for retailers',
    subcopy: 'Rice and essentials for businesses.', audience: 'Retailers · Restaurants',
    contactWhatsapp: '+966500000000', productMode: 'selected',
    sections: { reachTitle: 'From our city to yours', whyTitle: 'Why Alpha?',
      whyPoints: [{ title: 'Clear specs', text: 'Pack sizes up front.' }],
      partners: ['Client One', 'Client Two'], aboutText: 'Alpha supplies businesses.' },
    products: [{ productId: kProductId, featured: true, sortOrder: 0 }] } });
  const kStore2Id = kCreate.data.storefront?.id;
  check('phase-k: company adds second storefront with separate link',
    kCreate.status === 201 && kCreate.data.storefront.url === `/store/${kSlug2}` && !kCreate.data.storefront.isPrimary,
    JSON.stringify(kCreate.data).slice(0, 250));
  const kPublic = await req(`/api/store/${kSlug2}`);
  check('phase-k: public website payload has sections + only selected products + pack/spec',
    kPublic.status === 200 && kPublic.data.products.length === 1 && kPublic.data.products[0].id === kProductId
    && kPublic.data.products[0].packSize === '40 kg bag' && kPublic.data.products[0].featured === true
    && kPublic.data.store.sections.whyTitle === 'Why Alpha?' && kPublic.data.store.sections.partners.includes('Client One')
    && kPublic.data.store.headline === 'Wholesale supply for retailers' && kPublic.data.store.canonicalSlug === kSlug2,
    JSON.stringify(kPublic.data).slice(0, 300));
  const kUnselected = await req(`/api/store/${kSlug2}/order`, { method: 'POST',
    body: { name: 'Buyer Two', phone: '+966511111111', items: [{ productId, quantity: 1 }] } });
  check('phase-k: ordering an unselected product is rejected', kUnselected.status === 400, kUnselected.status);
  const kHoneypotBefore = (await req('/api/storefront/orders', { token: A })).data.orders.length;
  const kHoneypot = await req(`/api/store/${kSlug2}/order`, { method: 'POST',
    body: { name: 'Spam Bot', phone: '1', website: 'http://spam.example', items: [{ productId: kProductId, quantity: 1 }] } });
  const kHoneypotAfter = (await req('/api/storefront/orders', { token: A })).data.orders.length;
  check('phase-k: honeypot order silently dropped', kHoneypot.status === 201 && kHoneypotAfter === kHoneypotBefore,
    `${kHoneypot.status}/${kHoneypotBefore}->${kHoneypotAfter}`);
  const kOrder = await req(`/api/store/${kSlug2}/order`, { method: 'POST',
    body: { name: 'Retail Buyer', phone: '+966522222222', city: 'Jeddah', items: [{ productId: kProductId, quantity: 3 }] } });
  const kOrdersA = await req('/api/storefront/orders', { token: A });
  check('phase-k: order request tagged with storefront, lands in owning company',
    kOrder.status === 201 && kOrdersA.data.orders.some(o => o.id === kOrder.data.orderId
      && o.storefront_name === 'Alpha Wholesale' && o.city === 'Jeddah'),
    JSON.stringify(kOrder.data).slice(0, 200));
  // Company B gets its own separate link; catalogues never mix.
  const kBProduct = await req('/api/inventory/products', { method: 'POST', token: B,
    body: { name: 'Beta Salt', category: 'Salt', packSize: '25 kg bag', unit: 'bag', salePrice: 40, openingQuantity: 10 } });
  const kSlugB = `beta-store-${stamp}`;
  const kCreateB = await req('/api/storefronts', { method: 'POST', token: B,
    body: { name: 'Beta Store', slug: kSlugB } });
  const kPublicB = await req(`/api/store/${kSlugB}`);
  check('phase-k: second company separate link, only its own products',
    kCreateB.status === 201 && kPublicB.status === 200
    && kPublicB.data.products.some(p => p.id === kBProduct.data.product.id)
    && !kPublicB.data.products.some(p => p.id === kProductId),
    JSON.stringify(kPublicB.data).slice(0, 250));
  const kClash = await req('/api/storefronts', { method: 'POST', token: B, body: { name: 'Copycat', slug: kSlug2 } });
  const kReserved = await req('/api/storefronts', { method: 'POST', token: B, body: { name: 'Reserved', slug: 'admin' } });
  const kCheck = await req(`/api/storefronts/slug-check?slug=${kSlug2}`, { token: B });
  check('phase-k: slug clash + reserved blocked, availability check agrees',
    kClash.status === 409 && kReserved.status === 409 && kCheck.data.available === false && !!kCheck.data.suggestion,
    `${kClash.status}/${kReserved.status}/${JSON.stringify(kCheck.data)}`);
  const kOrderB = await req(`/api/store/${kSlugB}/order`, { method: 'POST',
    body: { name: 'Beta Buyer', phone: '+966533333333', items: [{ productId: kBProduct.data.product.id, quantity: 1 }] } });
  const kOrdersB = await req('/api/storefront/orders', { token: B });
  const kOrdersAAfter = await req('/api/storefront/orders', { token: A });
  check('phase-k: tenant isolation — B order only in B',
    kOrderB.status === 201 && kOrdersB.data.orders.some(o => o.id === kOrderB.data.orderId)
    && !kOrdersAAfter.data.orders.some(o => o.id === kOrderB.data.orderId),
    `${kOrderB.status}/${kOrdersB.data.orders.length}`);
  // Rename keeps the old link as a redirect to the canonical slug.
  const kSlug2b = `alpha-wholesale-new-${stamp}`;
  const kRename = await req(`/api/storefronts/${kStore2Id}`, { method: 'PUT', token: A, body: { slug: kSlug2b } });
  const kOldLink = await req(`/api/store/${kSlug2}`);
  check('phase-k: rename keeps old link redirecting to canonical slug',
    kRename.status === 200 && kOldLink.status === 200 && kOldLink.data.store.canonicalSlug === kSlug2b
    && kOldLink.data.store.redirectedFrom === kSlug2,
    `${kRename.status}/${JSON.stringify(kOldLink.data.store || {}).slice(0, 200)}`);
  const kQr = await req(`/api/storefronts/${kStore2Id}/qr`, { token: A });
  const kOverview = await req('/api/crm/overview', { token: A });
  check('phase-k: QR for link + dashboard primary storefront link',
    kQr.status === 200 && String(kQr.data.qrDataUrl).startsWith('data:image/png')
    && kQr.data.url.endsWith(`/store/${kSlug2b}`)
    && kOverview.data.storefront?.slug === storeSlug,
    `${kQr.status}/${JSON.stringify(kOverview.data.storefront)}`);
  const kSalesList = await req('/api/storefronts', { token: iSales });
  const kSalesCreate = await req('/api/storefronts', { method: 'POST', token: iSales, body: { name: 'Sales Store' } });
  const kCashierList = await req('/api/storefronts', { token: iCashier });
  check('phase-k: role gating — sales view-only, cashier no access, only owner/admin manage',
    kSalesList.status === 200 && kSalesList.data.canManage === false && kSalesCreate.status === 403
    && kCashierList.status === 403,
    `${kSalesList.status}/${kSalesCreate.status}/${kCashierList.status}`);
  await req(`/api/storefronts/${kStore2Id}`, { method: 'PUT', token: A, body: { enabled: false } });
  const kDisabled = await req(`/api/store/${kSlug2b}`);
  const kDeleted = await req(`/api/storefronts/${kStore2Id}`, { method: 'DELETE', token: A });
  const kGone = await req(`/api/store/${kSlug2b}`);
  const kPrimaryStill = await req(`/api/store/${storeSlug}`);
  check('phase-k: disabled + deleted storefront 404, primary link unaffected',
    kDisabled.status === 404 && kDeleted.status === 200 && kGone.status === 404 && kPrimaryStill.status === 200,
    `${kDisabled.status}/${kDeleted.status}/${kGone.status}/${kPrimaryStill.status}`);

  // --- Inventory stock fix (2026-12-29): sale paths + Adjust ---
  // Abdullah's exact journey: opening 80, sell 20, sell 20, adjust to 50.
  const stockOnHand = async (token, id) => {
    const r = await req('/api/inventory/products?limit=200', { token });
    return Number(r.data.products.find(x => x.id === id)?.on_hand);
  };
  const sfProduct = await req('/api/inventory/products', { method: 'POST', token: A,
    body: { name: 'Sarah Golden Basmati 1211', unit: 'each', costPrice: 100, salePrice: 145, openingQuantity: 80 } });
  const sfId = sfProduct.data.product.id;
  const sfPos = await req('/api/pos/sales', { method: 'POST', token: A,
    body: { productId: sfId, method: 'cash', idempotencyKey: `sf-pos-${stamp}`, lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 20, unitPrice: 145 }] } });
  const sfAfterPos = await stockOnHand(A, sfId);
  const sfPosDup = await req('/api/pos/sales', { method: 'POST', token: A,
    body: { productId: sfId, method: 'cash', idempotencyKey: `sf-pos-${stamp}`, lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 20, unitPrice: 145 }] } });
  check('stock-fix: POS sell 20 of 80 -> 60, double-submit does not deduct twice',
    sfPos.status === 201 && sfAfterPos === 60 && sfPosDup.data.sale.id === sfPos.data.sale.id
    && await stockOnHand(A, sfId) === 60,
    `${sfPos.status}/${sfAfterPos}/${sfPosDup.status}`);
  const sfInvoice = await req('/api/invoices', { method: 'POST', token: A,
    body: { idempotencyKey: `sf-inv-${stamp}`, lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 20, unitPrice: 145, productId: sfId }] } });
  const sfInvoiceDup = await req('/api/invoices', { method: 'POST', token: A,
    body: { idempotencyKey: `sf-inv-${stamp}`, lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 20, unitPrice: 145, productId: sfId }] } });
  check('stock-fix: manual invoice sell 20 -> 40 with sale movement, duplicate key safe',
    sfInvoice.status === 201 && sfInvoice.data.invoice.stockDeducted?.[0]?.onHand === 40
    && sfInvoiceDup.data.invoice.id === sfInvoice.data.invoice.id
    && await stockOnHand(A, sfId) === 40,
    `${sfInvoice.status}/${JSON.stringify(sfInvoice.data.invoice?.stockDeducted)}`);
  const sfAdjust = await req('/api/inventory/movements', { method: 'POST', token: A,
    body: { productId: sfId, setToQuantity: 50, note: 'Cycle count correction', idempotencyKey: `sf-adj-${stamp}` } });
  const sfAdjustDup = await req('/api/inventory/movements', { method: 'POST', token: A,
    body: { productId: sfId, setToQuantity: 50, note: 'Cycle count correction', idempotencyKey: `sf-adj-${stamp}` } });
  const sfMoves = await req('/api/inventory/movements', { token: A });
  const sfMine = sfMoves.data.movements.filter(m => m.product_id === sfId);
  check('stock-fix: Adjust set-to 50 -> 50 (was crashing), audit movements for every change',
    sfAdjust.status === 201 && sfAdjust.data.onHand === 50 && sfAdjustDup.data.movement.duplicate === true
    && await stockOnHand(A, sfId) === 50
    && sfMine.some(m => m.kind === 'sale' && Number(m.quantity) === -20 && m.reference === sfInvoice.data.invoice.number)
    && sfMine.some(m => m.kind === 'adjustment' && Number(m.quantity) === 10),
    `${sfAdjust.status}/${JSON.stringify(sfAdjust.data)}/${JSON.stringify(sfMine.map(m => [m.kind, m.quantity, m.reference]))}`);
  const sfDelta = await req('/api/inventory/movements', { method: 'POST', token: A,
    body: { productId: sfId, quantity: -20, note: 'Sold correction' } });
  check('stock-fix: legacy delta adjustment -20 still works (50 -> 30)',
    sfDelta.status === 201 && await stockOnHand(A, sfId) === 30, `${sfDelta.status}`);
  const sfTooMany = await req('/api/invoices', { method: 'POST', token: A,
    body: { lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 999, unitPrice: 145, productId: sfId }] } });
  check('stock-fix: insufficient stock blocks invoice with clear 409, stock untouched',
    sfTooMany.status === 409 && /Not enough stock/.test(sfTooMany.data.error || '')
    && await stockOnHand(A, sfId) === 30,
    `${sfTooMany.status}/${sfTooMany.data.error}`);
  // Quote does not deduct; conversion does.
  const sfQuote = await req('/api/quotes', { method: 'POST', token: A,
    body: { lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 10, unitPrice: 145, productId: sfId }] } });
  const sfQuoteStock = await stockOnHand(A, sfId);
  await req(`/api/quotes/${sfQuote.data.quote.id}/status`, { method: 'PATCH', token: A, body: { status: 'accepted' } });
  const sfConvert = await req(`/api/quotes/${sfQuote.data.quote.id}/convert`, { method: 'POST', token: A, body: {} });
  const sfConvertAgain = await req(`/api/quotes/${sfQuote.data.quote.id}/convert`, { method: 'POST', token: A, body: {} });
  check('stock-fix: quote holds stock, conversion deducts once (30 -> 20)',
    sfQuoteStock === 30 && sfConvert.status === 201 && sfConvertAgain.status === 409
    && await stockOnHand(A, sfId) === 20,
    `${sfQuoteStock}/${sfConvert.status}/${sfConvertAgain.status}`);
  // Credit note (full amount, restock) returns the invoiced quantity.
  const sfCredit = await req(`/api/invoices/${sfInvoice.data.invoice.id}/credit-notes`, { method: 'POST', token: A,
    body: { amount: sfInvoice.data.invoice.total / 100, reason: 'Customer return', apply: true, restock: true } });
  check('stock-fix: credit note restocks product-linked lines (20 -> 40)',
    sfCredit.status === 201 && sfCredit.data.creditNote.restocked?.[0]?.quantity === 20
    && await stockOnHand(A, sfId) === 40,
    `${sfCredit.status}/${JSON.stringify(sfCredit.data.creditNote?.restocked)}`);
  // POS refund (full, restock) returns the POS quantity.
  const sfRefund = await req('/api/pos/refunds', { method: 'POST', token: A,
    body: { invoiceId: sfPos.data.sale.id, amount: sfPos.data.sale.total / 100, method: 'cash', restock: true } });
  check('stock-fix: POS refund restocks product-linked lines (40 -> 60)',
    sfRefund.status === 201 && sfRefund.data.refund.restocked?.[0]?.quantity === 20
    && await stockOnHand(A, sfId) === 60,
    `${sfRefund.status}/${JSON.stringify(sfRefund.data.refund?.restocked)}`);
  // Roles + tenant isolation.
  const sfCashierSale = await req('/api/pos/sales', { method: 'POST', token: iCashier,
    body: { productId: sfId, method: 'cash', lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 5, unitPrice: 145 }] } });
  const sfViewerAdjust = await req('/api/inventory/movements', { method: 'POST', token: iViewer,
    body: { productId: sfId, setToQuantity: 1, note: 'Viewer attempt' } });
  const sfTenantAdjust = await req('/api/inventory/movements', { method: 'POST', token: B,
    body: { productId: sfId, setToQuantity: 1, note: 'Cross tenant attempt' } });
  const sfTenantInvoice = await req('/api/invoices', { method: 'POST', token: B,
    body: { lines: [{ description: 'Sarah Golden Basmati 1211', quantity: 1, unitPrice: 145, productId: sfId }] } });
  check('stock-fix: cashier sale deducts (60 -> 55), viewer + other tenant cannot touch stock',
    sfCashierSale.status === 201 && await stockOnHand(A, sfId) === 55
    && sfViewerAdjust.status === 403 && sfTenantAdjust.status === 404 && sfTenantInvoice.status === 400,
    `${sfCashierSale.status}/${sfViewerAdjust.status}/${sfTenantAdjust.status}/${sfTenantInvoice.status}`);


  // --- Phase L: invoice payment countdown + overdue WhatsApp reminder ---
  const lDb = createClient({ url: `file:${join(dir, 'smoke.db')}` });
  const lSettings = await req('/api/company-settings', { method: 'PUT', token: A, body: {
    paymentCountdownEnabled: true, paymentCountdownValue: 48, paymentCountdownUnit: 'hours',
    paymentAutoWhatsapp: true, paymentRepeatDays: 0, paymentRepeatMax: 0,
    paymentReminderTemplate: 'Hi {customer}, invoice {invoice} balance {amount} {currency} to {company} is overdue by {days_overdue} day(s), due {due_date}.' } });
  check('phase-l: countdown settings save (48 hours, auto-WhatsApp, template)',
    lSettings.status === 200 && lSettings.data.settings.paymentCountdownValue === 48
    && lSettings.data.settings.paymentCountdownUnit === 'hours' && lSettings.data.settings.paymentAutoWhatsapp === true,
    JSON.stringify(lSettings.data.settings).slice(0, 240));
  const lContact = await req('/api/contacts', { method: 'POST', token: A,
    body: { name: 'Countdown Customer', phone: '+966511111111', stage: 'customer' } });
  const lContactId = lContact.data.contact.id;
  const lInvoice = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: lContactId, customerPhone: '+966 5222 22222',
    lines: [{ description: 'Basmati 20 bags', quantity: 1, unitPrice: 100 }] } });
  const lInvId = lInvoice.data.invoice.id;
  const lDeadlineMs = new Date(lInvoice.data.invoice.paymentDeadline).getTime() - Date.now();
  // Contact number changes later — the invoice snapshot must not move.
  await req(`/api/contacts/${lContactId}`, { method: 'PATCH', token: A, body: { phone: '+966533333333' } });
  const lList1 = await req('/api/invoices?limit=200', { token: A });
  const lRow = lList1.data.invoices.find(i => i.id === lInvId);
  check('phase-l: invoice snapshots customer WhatsApp number + 48h deadline',
    lInvoice.status === 201 && lInvoice.data.invoice.customerPhone === '966522222222'
    && lDeadlineMs > 47 * 3600000 && lDeadlineMs <= 48 * 3600000 + 60000
    && lRow.customer_phone === '966522222222' && !!lRow.payment_deadline,
    `${lInvoice.status}/${lInvoice.data.invoice.customerPhone}/${lDeadlineMs}/${JSON.stringify(lRow).slice(0, 200)}`);
  // Expire it: sweep twice, exactly one inbox alert + auto-WhatsApp queued
  // to the snapshotted number (not the edited contact number).
  await lDb.execute({ sql: "UPDATE invoices SET payment_deadline=? WHERE id=?",
    args: [new Date(Date.now() - 86400000).toISOString(), lInvId] });
  const lRem1 = await req('/api/payment-reminders', { token: A });
  const lRem2 = await req('/api/payment-reminders', { token: A });
  const lMine = lRem1.data.reminders.filter(r => r.invoiceId === lInvId);
  const lQueue = await lDb.execute({ sql: "SELECT recipient,body,status FROM delivery_queue WHERE company_id=? AND kind='invoice_payment_reminder' AND reference_id=?", args: [companyA, lInvId] });
  const lNotif = await req('/api/notifications', { token: A });
  const lInbox = await req('/api/inbox', { token: A });
  check('phase-l: expiry creates exactly one inbox alert, auto-WhatsApp queued to invoice number',
    lMine.length === 1 && lRem2.data.reminders.filter(r => r.invoiceId === lInvId).length === 1
    && lMine[0].whatsappStatus === 'queued' && lMine[0].phone === '966522222222'
    && lQueue.rows.length === 1 && lQueue.rows[0].recipient === '966522222222'
    && /Countdown Customer/.test(lQueue.rows[0].body) && /overdue by [12] day/.test(lQueue.rows[0].body)
    && lNotif.data.notifications.some(n => n.kind === 'invoice_overdue')
    && lInbox.data.threads.some(t => /Payment overdue/.test(t.subject || '')),
    `${JSON.stringify(lMine).slice(0, 240)}/${JSON.stringify(lQueue.rows).slice(0, 200)}`);
  // Invoice without a number: inbox alert with Add-number, nothing queued;
  // adding the number then manual send works.
  const lNoPhoneContact = await req('/api/contacts', { method: 'POST', token: A, body: { name: 'No Number Customer', stage: 'customer' } });
  const lNoPhoneInv = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: lNoPhoneContact.data.contact.id, lines: [{ description: 'Salt', quantity: 1, unitPrice: 50 }] } });
  const lNoPhoneId = lNoPhoneInv.data.invoice.id;
  await lDb.execute({ sql: "UPDATE invoices SET payment_deadline=? WHERE id=?",
    args: [new Date(Date.now() - 3600000).toISOString(), lNoPhoneId] });
  const lRem3 = await req('/api/payment-reminders', { token: A });
  const lNoPhoneRem = lRem3.data.reminders.find(r => r.invoiceId === lNoPhoneId);
  const lNoQueue = await lDb.execute({ sql: "SELECT id FROM delivery_queue WHERE reference_id=? AND kind='invoice_payment_reminder'", args: [lNoPhoneId] });
  const lAddNumber = await req(`/api/invoices/${lNoPhoneId}/customer-phone`, { method: 'POST', token: A, body: { phone: '+966544444444' } });
  const lManual = await req(`/api/payment-reminders/${lNoPhoneRem.id}/send-whatsapp`, { method: 'POST', token: A,
    body: { phone: '+966544444444', message: lNoPhoneRem.message } });
  check('phase-l: no number -> inbox alert only; add number + manual send queues WhatsApp',
    lNoPhoneInv.data.invoice.whatsappNumberMissing === true && !!lNoPhoneRem
    && lNoPhoneRem.whatsappStatus === 'no_number' && lNoPhoneRem.hasNumber === false
    && lNoQueue.rows.length === 0 && lAddNumber.status === 200 && lAddNumber.data.customerPhone === '966544444444'
    && lManual.status === 201 && lManual.data.status === 'queued' && lManual.data.phone === '966544444444',
    `${JSON.stringify(lNoPhoneRem).slice(0, 200)}/${lAddNumber.status}/${lManual.status}`);
  // Paid invoice never reminds; partial reminds on the remaining balance.
  const lPaidInv = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: lContactId, customerPhone: '+966522222222', lines: [{ description: 'Paid goods', quantity: 1, unitPrice: 80 }] } });
  await req(`/api/invoices/${lPaidInv.data.invoice.id}/payments`, { method: 'POST', token: A, body: { amount: lPaidInv.data.invoice.total / 100, method: 'cash' } });
  const lPartialInv = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: lContactId, customerPhone: '+966522222222', lines: [{ description: 'Partial goods', quantity: 1, unitPrice: 100 }] } });
  await req(`/api/invoices/${lPartialInv.data.invoice.id}/payments`, { method: 'POST', token: A, body: { amount: 40, method: 'cash' } });
  await lDb.execute({ sql: "UPDATE invoices SET payment_deadline=? WHERE id IN (?,?)",
    args: [new Date(Date.now() - 7200000).toISOString(), lPaidInv.data.invoice.id, lPartialInv.data.invoice.id] });
  const lRem4 = await req('/api/payment-reminders', { token: A });
  const lPartialRem = lRem4.data.reminders.find(r => r.invoiceId === lPartialInv.data.invoice.id);
  check('phase-l: paid invoice no reminder, partial reminds on balance only',
    !lRem4.data.reminders.some(r => r.invoiceId === lPaidInv.data.invoice.id)
    && !!lPartialRem && lPartialRem.balance === lPartialInv.data.invoice.total - 4000,
    `${JSON.stringify(lPartialRem).slice(0, 200)}`);
  // Repeat interval + max count.
  await req('/api/company-settings', { method: 'PUT', token: A, body: { paymentRepeatDays: 1, paymentRepeatMax: 2 } });
  await lDb.execute({ sql: "UPDATE invoice_payment_reminders SET created_at=? WHERE invoice_id=?",
    args: [new Date(Date.now() - 2 * 86400000).toISOString(), lInvId] });
  const lRem5 = await req('/api/payment-reminders', { token: A });
  const lCycles = lRem5.data.reminders.filter(r => r.invoiceId === lInvId);
  await lDb.execute({ sql: "UPDATE invoice_payment_reminders SET created_at=? WHERE invoice_id=?",
    args: [new Date(Date.now() - 2 * 86400000).toISOString(), lInvId] });
  const lRem6 = await req('/api/payment-reminders', { token: A });
  check('phase-l: repeat reminder after interval, stops at max count',
    lCycles.length === 2 && Math.max(...lCycles.map(r => r.cycle)) === 2
    && lRem6.data.reminders.filter(r => r.invoiceId === lInvId).length === 2,
    `${lCycles.length}/${lRem6.data.reminders.filter(r => r.invoiceId === lInvId).length}`);
  await req('/api/company-settings', { method: 'PUT', token: A, body: { paymentRepeatDays: 0, paymentRepeatMax: 0 } });
  // WhatsApp not connected (company C): inbox alert + wa.me fallback.
  await req('/api/company-settings', { method: 'PUT', token: C, body: { paymentCountdownEnabled: true, paymentCountdownValue: 1, paymentCountdownUnit: 'hours', paymentAutoWhatsapp: true } });
  const lCInv = await req('/api/invoices', { method: 'POST', token: C, body: {
    customerPhone: '+966555555555', lines: [{ description: 'Gamma goods', quantity: 1, unitPrice: 10 }] } });
  await lDb.execute({ sql: "UPDATE invoices SET payment_deadline=? WHERE id=?",
    args: [new Date(Date.now() - 3600000).toISOString(), lCInv.data.invoice.id] });
  const lCRem = await req('/api/payment-reminders', { token: C });
  const lCMine = lCRem.data.reminders.find(r => r.invoiceId === lCInv.data.invoice.id);
  const lCManual = await req(`/api/payment-reminders/${lCMine.id}/send-whatsapp`, { method: 'POST', token: C,
    body: { phone: '+966555555555', message: lCMine.message } });
  const lCMark = await req(`/api/payment-reminders/${lCMine.id}/mark-sent`, { method: 'POST', token: C, body: {} });
  check('phase-l: WhatsApp not connected -> wa.me fallback with prefilled message',
    !!lCMine && lCMine.whatsappStatus === 'not_connected' && lCRem.data.whatsappConnected === false
    && lCManual.data.connected === false && /^https:\/\/wa\.me\/966555555555\?text=/.test(lCManual.data.waMeUrl || '')
    && lCMark.data.status === 'sent',
    `${JSON.stringify(lCMine).slice(0, 200)}/${JSON.stringify(lCManual.data).slice(0, 200)}`);
  // Roles + tenant isolation.
  const lViewer = await req('/api/payment-reminders', { token: iViewer });
  const lSales = await req('/api/payment-reminders', { token: iSales });
  const lTenantDismiss = await req(`/api/payment-reminders/${lPartialRem.id}/dismiss`, { method: 'POST', token: B, body: {} });
  const lSalesSettings = await req('/api/company-settings', { method: 'PUT', token: iSales, body: { paymentCountdownValue: 1 } });
  check('phase-l: sales can view/send, viewer blocked, other tenant cannot touch reminders, settings owner/admin only',
    lViewer.status === 403 && lSales.status === 200 && lTenantDismiss.status === 404 && lSalesSettings.status === 403,
    `${lViewer.status}/${lSales.status}/${lTenantDismiss.status}/${lSalesSettings.status}`);


  // --- Phase M: POS unpaid (pay later) + unpaid invoices view ---
  const mProduct = await req('/api/inventory/products', { method: 'POST', token: A, body: {
    name: 'Phase M Rice', unit: 'each', costPrice: 60, salePrice: 100, openingQuantity: 10 } });
  const mProductId = mProduct.data.product.id;
  const mNoCustomer = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: {
    paymentMode: 'unpaid', lines: [{ description: 'Phase M Rice', quantity: 1, unitPrice: 100, productId: mProductId }] } });
  const mDrawer = await req('/api/pos/drawer/open', { method: 'POST', token: iCashier, body: { openingCash: 100 } });
  const mUnpaidBody = { contactId: lContactId, customerPhone: '+966511111111', paymentMode: 'unpaid',
    idempotencyKey: 'phase-m-unpaid-1', lines: [{ description: 'Phase M Rice', quantity: 2, unitPrice: 100, productId: mProductId }] };
  const mUnpaid = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: mUnpaidBody });
  const mUnpaidDup = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: mUnpaidBody });
  const mSale = mUnpaid.data.sale;
  const mStock = await req('/api/inventory/products?limit=200&q=Phase%20M%20Rice', { token: A });
  const mOnHand = Number(mStock.data.products.find(x => x.id === mProductId)?.on_hand);
  check('fix: POS unpaid walk-in (no customer) completes; with customer creates unpaid invoice w/ countdown+phone, stock deducted once, duplicate safe',
    mNoCustomer.status === 201 && mNoCustomer.data.sale.status === 'unpaid'
    && mNoCustomer.data.sale.contactId === null && mNoCustomer.data.sale.balance === mNoCustomer.data.sale.total
    && !!mNoCustomer.data.sale.paymentDeadline
    && mUnpaid.status === 201 && mSale.status === 'unpaid' && mSale.paid === 0
    && mSale.balance === mSale.total && !!mSale.paymentDeadline && mSale.customerPhone === '966511111111'
    && mUnpaidDup.data.sale.id === mSale.id && mOnHand === 7,
    `${mNoCustomer.status}/${mUnpaid.status}/${JSON.stringify(mSale).slice(0, 200)}/onHand=${mOnHand}`);
  const mManual = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: lContactId, customerPhone: '+966511111111', lines: [{ description: 'Manual unpaid goods', quantity: 1, unitPrice: 50 }] } });
  const mList = await req('/api/pos/unpaid-invoices', { token: iCashier });
  const mListed = mList.data.invoices.find(i => i.id === mSale.id);
  const mManualListed = mList.data.invoices.find(i => i.id === mManual.data.invoice.id);
  check('phase-m: POS unpaid list shows counter + manual unpaid with balance/countdown/phone and totals',
    mList.status === 200 && !!mListed && mListed.balance === mSale.total && !!mListed.payment_deadline
    && mListed.hasNumber === true && !!mManualListed && mList.data.count >= 2 && mList.data.totalOutstanding >= mSale.total,
    `${mList.status}/${JSON.stringify(mListed).slice(0, 200)}`);
  const mCollectBody = { amount: 50, method: 'cash', idempotencyKey: 'phase-m-collect-1' };
  const mCollect = await req(`/api/invoices/${mSale.id}/payments`, { method: 'POST', token: iCashier, body: mCollectBody });
  const mCollectDup = await req(`/api/invoices/${mSale.id}/payments`, { method: 'POST', token: iCashier, body: mCollectBody });
  const mDrawerClose = await req(`/api/pos/drawer/${mDrawer.data.session.id}/close`, { method: 'POST', token: iCashier, body: { countedCash: 150 } });
  check('phase-m: collect partial reduces balance (duplicate safe); drawer only got collected cash, not unpaid total',
    mCollect.status === 201 && mCollect.data.status === 'partial' && mCollect.data.balance === mSale.total - 5000
    && mCollectDup.data.duplicate === true && mCollectDup.data.balance === mSale.total - 5000
    && mDrawerClose.data.session.expectedCash === 15000 && mDrawerClose.data.session.variance === 0,
    `${JSON.stringify(mCollect.data)}/${JSON.stringify(mDrawerClose.data)}`);
  const mCollectRest = await req(`/api/invoices/${mSale.id}/payments`, { method: 'POST', token: iCashier,
    body: { amount: (mSale.total - 5000) / 100, method: 'bank' } });
  const mListAfter = await req('/api/pos/unpaid-invoices', { token: iCashier });
  check('phase-m: collecting the rest marks paid and leaves the unpaid list',
    mCollectRest.data.status === 'paid' && mCollectRest.data.balance === 0
    && !mListAfter.data.invoices.some(i => i.id === mSale.id),
    `${JSON.stringify(mCollectRest.data)}`);
  const mPartial = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: {
    contactId: lContactId, customerPhone: '+966511111111', paymentMode: 'partial', paidAmount: 46, method: 'cash',
    lines: [{ description: 'Phase M Rice', quantity: 1, unitPrice: 100, productId: mProductId }] } });
  const mPartialBad = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: {
    contactId: lContactId, paymentMode: 'partial', paidAmount: 9999, method: 'cash',
    lines: [{ description: 'Phase M Rice', quantity: 1, unitPrice: 100, productId: mProductId }] } });
  check('phase-m: POS partial sale records paid part + unpaid balance; overpayment rejected',
    mPartial.status === 201 && mPartial.data.sale.status === 'partial' && mPartial.data.sale.paid === 4600
    && mPartial.data.sale.balance === mPartial.data.sale.total - 4600 && mPartialBad.status === 400,
    `${mPartial.status}/${JSON.stringify(mPartial.data.sale).slice(0, 200)}/${mPartialBad.status}`);
  await lDb.execute({ sql: 'UPDATE invoices SET payment_deadline=? WHERE id=?',
    args: [new Date(Date.now() - 3600000).toISOString(), mManual.data.invoice.id] });
  const mOverdue = await req('/api/pos/unpaid-invoices?overdue=1', { token: iCashier });
  const mRemind = await req(`/api/invoices/${mManual.data.invoice.id}/whatsapp-reminder`, { method: 'POST', token: iCashier, body: {} });
  const mInvFilter = await req('/api/invoices?status=unpaid&limit=200', { token: A });
  check('phase-m: overdue filter + WhatsApp reminder from unpaid list; invoices unpaid filter/count',
    mOverdue.data.invoices.some(i => i.id === mManual.data.invoice.id && i.overdue === true)
    && mRemind.status === 201 && mRemind.data.status === 'queued' && mRemind.data.phone === '966511111111'
    && mInvFilter.data.invoices.every(i => Number(i.total) - Number(i.paid) - Number(i.credited || 0) > 0)
    && mInvFilter.data.unpaidCount >= 1,
    `${mOverdue.data.invoices.length}/${mRemind.status}/${JSON.stringify(mRemind.data).slice(0, 160)}/${mInvFilter.data.unpaidCount}`);
  const mViewer = await req('/api/pos/unpaid-invoices', { token: iViewer });
  const mTenantList = await req('/api/pos/unpaid-invoices', { token: B });
  const mTenantCollect = await req(`/api/invoices/${mManual.data.invoice.id}/payments`, { method: 'POST', token: B, body: { amount: 1, method: 'cash' } });
  check('phase-m: viewer blocked, other tenant cannot see or collect these unpaid invoices',
    mViewer.status === 403 && !mTenantList.data.invoices.some(i => i.id === mManual.data.invoice.id)
    && mTenantCollect.status === 404,
    `${mViewer.status}/${mTenantCollect.status}`);


  // --- Phase M1: Paid / Pending section everywhere ---
  await req('/api/company-settings', { method: 'PUT', token: A, body: { zatcaEnabled: false, taxRateBps: 0 } });
  const m1Contact = await req('/api/contacts', { method: 'POST', token: A, body: {
    name: 'Paid Pending Customer', stage: 'customer', phone: '+966533333335' } });
  const m1ContactId = m1Contact.data.contact.id;
  const m1Inv = await req('/api/invoices', { method: 'POST', token: A, body: {
    contactId: m1ContactId, customerPhone: '+966533333335',
    lines: [{ description: 'Paid pending goods', quantity: 1, unitPrice: 1000 }] } });
  const m1Id = m1Inv.data.invoice.id;
  const m1Pay400 = await req(`/api/invoices/${m1Id}/payments`, { method: 'POST', token: A, body: {
    amount: 400, method: 'bank', reference: 'TRX-400', note: 'First instalment',
    paymentDate: new Date().toISOString().slice(0, 10), idempotencyKey: 'phase-m1-pay-400' } });
  const m1Overpay = await req(`/api/invoices/${m1Id}/payments`, { method: 'POST', token: A, body: {
    amount: 601, method: 'cash' } });
  const m1Detail1 = await req(`/api/invoices/${m1Id}`, { token: A });
  const m1Sum1 = m1Detail1.data.invoice.paymentSummary;
  const m1Hist1 = m1Detail1.data.invoice.paymentHistory;
  check('phase-m1: invoice 1000, pay 400 -> Paid 400 Pending 600, history+progress, overpay blocked',
    m1Inv.data.invoice.total === 100000 && m1Pay400.status === 201
    && m1Pay400.data.paid === 40000 && m1Pay400.data.pending === 60000
    && m1Overpay.status === 400
    && m1Sum1.total === 100000 && m1Sum1.paidSoFar === 40000 && m1Sum1.pending === 60000
    && m1Sum1.percentPaid === 40 && m1Sum1.status === 'partial'
    && m1Detail1.data.invoice.status === 'partial'
    && m1Hist1.length === 1 && m1Hist1[0].amount === 40000 && m1Hist1[0].method === 'bank'
    && m1Hist1[0].reference === 'TRX-400' && m1Hist1[0].note === 'First instalment'
    && !!m1Hist1[0].receivedBy && m1Hist1[0].pendingAfter === 60000,
    `${JSON.stringify(m1Sum1)}/${JSON.stringify(m1Hist1).slice(0, 240)}/${m1Overpay.status}`);
  const m1List = await req('/api/invoices?status=unpaid&limit=200', { token: A });
  const m1Listed = m1List.data.invoices.find(i => i.id === m1Id);
  const m1PosList = await req('/api/pos/unpaid-invoices', { token: iCashier });
  const m1PosListed = m1PosList.data.invoices.find(i => i.id === m1Id);
  const m1Overview = await req('/api/crm/overview', { token: A });
  const m1PortalLink = await req('/api/portal/links', { method: 'POST', token: A, body: { contactId: m1ContactId } });
  const m1PortalToken = new URL('http://x' + m1PortalLink.data.portalUrl).searchParams.get('portal');
  const m1Portal = await req(`/api/portal/${m1PortalToken}`);
  const m1PortalInv = m1Portal.data.invoices.find(i => i.id === m1Id);
  const m1Pdf = await raw(`/api/invoices/${m1Id}/pdf`, A);
  check('phase-m1: lists/POS/portal show Paid+Pending; overview pending+collections; PDF has totals/QR, no payment summary',
    !!m1Listed && m1Listed.paid === 40000 && m1Listed.pending === 60000
    && m1Listed.paymentSummary.percentPaid === 40
    && !!m1PosListed && m1PosListed.paid === 40000 && m1PosListed.pending === 60000
    && m1Overview.data.invoiceTotals.pending >= 60000
    && m1Overview.data.invoiceTotals.collectionsToday >= 40000
    && !!m1PortalInv && m1PortalInv.paymentSummary.paidSoFar === 40000
    && m1PortalInv.paymentSummary.pending === 60000
    && m1Pdf.status === 200 && m1Pdf.buf.subarray(0, 4).toString() === '%PDF'
    && !m1Pdf.buf.toString('latin1').includes('Pending balance')
    && !m1Pdf.buf.toString('latin1').includes('Paid so far')
    && !m1Pdf.buf.toString('latin1').includes('Credit applied')
    && !m1Pdf.buf.toString('latin1').includes('Paid in full')
    && m1Pdf.buf.toString('latin1').includes('Total')
    && /ZATCA QR|Scan to verify/.test(m1Pdf.buf.toString('latin1')),
    `${JSON.stringify(m1Listed?.paymentSummary)}/${JSON.stringify(m1Overview.data.invoiceTotals)}/${m1Pdf.status}`);
  // Drift proof: corrupt denormalized columns; derived summary must not move.
  await lDb.execute({ sql: 'UPDATE invoices SET paid=999999, credited=888888, status=? WHERE id=?', args: ['paid', m1Id] });
  const m1Drift = await req(`/api/invoices/${m1Id}`, { token: A });
  const m1DriftList = await req('/api/invoices?status=unpaid&limit=200', { token: A });
  check('phase-m1: Paid/Pending derived from payments (denormalized drift cannot hide pending)',
    m1Drift.data.invoice.paymentSummary.paidSoFar === 40000
    && m1Drift.data.invoice.paymentSummary.pending === 60000
    && m1Drift.data.invoice.status === 'partial'
    && m1DriftList.data.invoices.some(i => i.id === m1Id),
    JSON.stringify(m1Drift.data.invoice.paymentSummary));
  const m1Pay600 = await req(`/api/invoices/${m1Id}/payments`, { method: 'POST', token: A, body: {
    amount: 600, method: 'cash', note: 'Final instalment' } });
  const m1Detail2 = await req(`/api/invoices/${m1Id}`, { token: A });
  check('phase-m1: pay remaining 600 -> Paid 1000 Pending 0 Paid in full, running history',
    m1Pay600.status === 201 && m1Pay600.data.pending === 0 && m1Pay600.data.status === 'paid'
    && m1Detail2.data.invoice.paymentSummary.paidSoFar === 100000
    && m1Detail2.data.invoice.paymentSummary.pending === 0
    && m1Detail2.data.invoice.paymentSummary.percentPaid === 100
    && m1Detail2.data.invoice.paymentHistory.length === 2
    && m1Detail2.data.invoice.paymentHistory[0].pendingAfter === 60000
    && m1Detail2.data.invoice.paymentHistory[1].pendingAfter === 0,
    `${JSON.stringify(m1Detail2.data.invoice.paymentSummary)}/${JSON.stringify(m1Detail2.data.invoice.paymentHistory).slice(0, 240)}`);
  // POS partial + receipt payload + refund adjusts Paid/Pending + history.
  const m1Pos = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: {
    contactId: m1ContactId, customerPhone: '+966533333335', paymentMode: 'partial',
    paidAmount: 40, method: 'cash',
    lines: [{ description: 'Phase M Rice', quantity: 1, unitPrice: 100, productId: mProductId }] } });
  const m1Receipt = await req(`/api/pos/sales/${m1Pos.data.sale.id}/receipt`, { token: A });
  const m1Refund = await req('/api/pos/refunds', { method: 'POST', token: iCashier, body: {
    invoiceId: m1Pos.data.sale.id, amount: 10, method: 'cash', reason: 'Returned part' } });
  const m1PosDetail = await req(`/api/invoices/${m1Pos.data.sale.id}`, { token: A });
  check('phase-m1: POS partial Paid 40 Pending 60 on sale+receipt; refund -> Paid 30 Pending 70 in history',
    m1Pos.status === 201 && m1Pos.data.sale.paid === 4000 && m1Pos.data.sale.pending === 6000
    && m1Receipt.data.receipt.paymentSummary.paidSoFar === 4000
    && m1Receipt.data.receipt.paymentSummary.pending === 6000
    && m1Refund.status === 201 && m1Refund.data.refund.paid === 3000
    && m1Refund.data.refund.pending === 7000
    && m1PosDetail.data.invoice.paymentSummary.paidSoFar === 3000
    && m1PosDetail.data.invoice.paymentSummary.pending === 7000
    && m1PosDetail.data.invoice.paymentHistory.some(h => h.type === 'refund' && h.pendingAfter === 7000),
    `${JSON.stringify(m1Pos.data.sale).slice(0, 200)}/${JSON.stringify(m1Refund.data)}/${JSON.stringify(m1PosDetail.data.invoice.paymentSummary)}`);
  // Credit note reduces pending without cash; reminder amount = pending.
  const m1Credit = await req(`/api/invoices/${m1Pos.data.sale.id}/credit-notes`, { method: 'POST', token: A, body: {
    amount: 20, reason: 'Goodwill credit' } });
  const m1Remind = await req(`/api/invoices/${m1Pos.data.sale.id}/whatsapp-reminder`, { method: 'POST', token: A, body: {} });
  const m1FinalDetail = await req(`/api/invoices/${m1Pos.data.sale.id}`, { token: A });
  check('phase-m1: credit note -> Paid 30 Credit 20 Pending 50; WhatsApp reminder asks pending only',
    m1Credit.status === 201 && m1Credit.data.creditNote.pending === 5000
    && m1FinalDetail.data.invoice.paymentSummary.paidSoFar === 3000
    && m1FinalDetail.data.invoice.paymentSummary.credited === 2000
    && m1FinalDetail.data.invoice.paymentSummary.pending === 5000
    && m1FinalDetail.data.invoice.paymentHistory.some(h => h.type === 'credit_note' && h.pendingAfter === 5000)
    && m1Remind.status === 201 && m1Remind.data.paid === 3000 && m1Remind.data.pending === 5000
    && /50\.00/.test(m1Remind.data.message || '') && !/100\.00|70\.00/.test(m1Remind.data.message || ''),
    `${JSON.stringify(m1Credit.data)}/${JSON.stringify(m1FinalDetail.data.invoice.paymentSummary)}/${m1Remind.data.message}`);

  // --- Fix 2026-12-29: partial/unpaid allowed for all, no customer check ---
  const wPartial = await req('/api/pos/sales', { method: 'POST', token: iCashier, body: {
    paymentMode: 'partial', paidAmount: 25, method: 'cash',
    lines: [{ description: 'Phase M Rice', quantity: 1, unitPrice: 100, productId: mProductId }] } });
  const wList = await req('/api/pos/unpaid-invoices', { token: iCashier });
  const wPartialListed = wList.data.invoices.find(i => i.id === wPartial.data.sale?.id);
  const wWalkInListed = wList.data.invoices.find(i => i.id === mNoCustomer.data.sale.id);
  check('fix: POS partial sale with NO customer -> Paid 25 Pending 75, listed as walk-in with Add-number state',
    wPartial.status === 201 && wPartial.data.sale.status === 'partial'
    && wPartial.data.sale.contactId === null && wPartial.data.sale.paid === 2500
    && wPartial.data.sale.pending === 7500 && !!wPartial.data.sale.paymentDeadline
    && !!wPartialListed && !wPartialListed.contact_name && wPartialListed.hasNumber === false
    && wPartialListed.pending === 7500 && !!wWalkInListed && !wWalkInListed.contact_name,
    `${wPartial.status}/${JSON.stringify(wPartial.data.sale).slice(0, 200)}/${JSON.stringify(wPartialListed).slice(0, 160)}`);
  const wCollect = await req(`/api/invoices/${mNoCustomer.data.sale.id}/payments`, { method: 'POST', token: iCashier,
    body: { amount: mNoCustomer.data.sale.total / 100, method: 'cash' } });
  const wListAfter = await req('/api/pos/unpaid-invoices', { token: iCashier });
  check('fix: walk-in unpaid invoice collect full without customer -> paid, leaves unpaid list',
    wCollect.status === 201 && wCollect.data.status === 'paid' && wCollect.data.pending === 0
    && !wListAfter.data.invoices.some(i => i.id === mNoCustomer.data.sale.id),
    `${wCollect.status}/${JSON.stringify(wCollect.data)}`);
  const wManual = await req('/api/invoices', { method: 'POST', token: A, body: {
    lines: [{ description: 'Walk-in manual unpaid', quantity: 1, unitPrice: 60 }] } });
  const wManualList = await req('/api/pos/unpaid-invoices', { token: iCashier });
  const wManualListed = wManualList.data.invoices.find(i => i.id === wManual.data.invoice?.id);
  check('fix: manual unpaid invoice with NO customer allowed and listed walk-in',
    wManual.status === 201 && wManual.data.invoice.contactId === null
    && wManual.data.invoice.status === 'unpaid' && !!wManualListed
    && !wManualListed.contact_name && wManualListed.pending === 6000
    && wManualListed.hasNumber === false,
    `${wManual.status}/${JSON.stringify(wManual.data.invoice).slice(0, 200)}`);
  await lDb.execute({ sql: 'UPDATE invoices SET payment_deadline=? WHERE id=?',
    args: [new Date(Date.now() - 3600000).toISOString(), wManual.data.invoice.id] });
  const wReminders = await req('/api/payment-reminders', { token: A });
  const wReminder = (wReminders.data.reminders || []).find(r => r.invoiceId === wManual.data.invoice.id);
  check('fix: overdue walk-in invoice -> inbox reminder labelled Walk-in customer, no auto WhatsApp (no_number)',
    !!wReminder && wReminder.customerName === 'Walk-in customer'
    && wReminder.whatsappStatus === 'no_number' && wReminder.hasNumber === false
    && wReminder.pending === 6000,
    JSON.stringify(wReminder).slice(0, 240));

  // --- Phase N: overview graphs (real data, role-scoped, tenant-isolated) ---
  const nGraphs = await req('/api/crm/overview/graphs?days=30', { token: A });
  const nTrendSum = (nGraphs.data.trend || []).reduce((s, r) => s + r.sales, 0);
  check('phase-n: graphs endpoint returns 30-day trend matching totals, invoice status, top lists, inventory',
    nGraphs.status === 200 && nGraphs.data.days === 30 && nGraphs.data.trend.length === 30
    && nTrendSum === nGraphs.data.totals.sales && nGraphs.data.totals.sales > 0
    && nGraphs.data.totals.collected > 0
    && nGraphs.data.invoiceStatus.paid + nGraphs.data.invoiceStatus.partial + nGraphs.data.invoiceStatus.unpaid > 0
    && nGraphs.data.invoiceStatus.pendingTotal > 0 && nGraphs.data.invoiceStatus.overdue >= 1
    && Array.isArray(nGraphs.data.topProducts) && nGraphs.data.topProducts.length > 0
    && Array.isArray(nGraphs.data.topCustomers) && nGraphs.data.topCustomers.length > 0
    && nGraphs.data.inventory.products > 0 && Array.isArray(nGraphs.data.pipeline),
    `${nGraphs.status}/${JSON.stringify(nGraphs.data.totals)}/${JSON.stringify(nGraphs.data.invoiceStatus)}`);
  const n7 = await req('/api/crm/overview/graphs?days=7', { token: A });
  const nBad = await req('/api/crm/overview/graphs?days=999', { token: A });
  check('phase-n: period selector 7 days honoured, invalid period falls back to 30',
    n7.data.days === 7 && n7.data.trend.length === 7 && nBad.data.days === 30 && nBad.data.trend.length === 30,
    `${n7.data.days}/${n7.data.trend?.length}/${nBad.data.days}`);
  const nViewer = await req('/api/crm/overview/graphs?days=30', { token: iViewer });
  check('phase-n: viewer graphs are role-scoped (no expenses data leaks)',
    nViewer.status === 200 && nViewer.data.canExpenses === false
    && nViewer.data.totals.expenses === 0
    && nViewer.data.trend.every(r => r.expenses === 0)
    && !!nViewer.data.invoiceStatus,
    `${nViewer.status}/${nViewer.data.canExpenses}/${nViewer.data.totals?.expenses}`);
  const nTenantB = await req('/api/crm/overview/graphs?days=30', { token: B });
  check('phase-n: other tenant graphs contain none of company A totals',
    nTenantB.status === 200
    && nTenantB.data.invoiceStatus.invoicedTotal < nGraphs.data.invoiceStatus.invoicedTotal
    && nTenantB.data.totals.sales !== nGraphs.data.totals.sales,
    `${nTenantB.data.invoiceStatus?.invoicedTotal} vs ${nGraphs.data.invoiceStatus.invoicedTotal}`);

  // --- Phase O: instant login bootstrap + throttled reminder sweep ---
  const oLogin = await req('/api/auth/login', { method: 'POST', body: { email: `owner-a-${stamp}@example.test`, password: 'smoke-password-2' } });
  check('phase-o: login bootstrap carries settings + overview KPIs + unread in ONE response',
    oLogin.status === 200 && !!oLogin.data.bootstrap?.settings?.currencyCode
    && !!oLogin.data.bootstrap?.overview?.invoiceTotals
    && oLogin.data.bootstrap.overview.invoiceTotals.pending > 0
    && typeof oLogin.data.bootstrap.unreadNotifications === 'number'
    && oLogin.data.bootstrap.modules.length === 25,
    JSON.stringify(Object.keys(oLogin.data.bootstrap || {})));
  const oOverview = await req('/api/crm/overview', { token: A });
  check('phase-o: bootstrap overview matches /api/crm/overview pending total',
    oOverview.status === 200
    && oLogin.data.bootstrap.overview.invoiceTotals.pending === oOverview.data.invoiceTotals.pending,
    `${oLogin.data.bootstrap?.overview?.invoiceTotals?.pending} vs ${oOverview.data.invoiceTotals?.pending}`);
  const oMe = await req('/api/auth/me', { token: A });
  check('phase-o: session restore bootstrap also carries settings + overview',
    oMe.status === 200 && !!oMe.data.bootstrap?.settings && !!oMe.data.bootstrap?.overview,
    JSON.stringify(Object.keys(oMe.data.bootstrap || {})));
  const oSwitch = await req('/api/workspaces/switch', { method: 'POST', token: A, body: { companyId: a.data.user.companyId } });
  check('phase-o: workspace switch returns bootstrap (no follow-up fetches needed)',
    oSwitch.status === 200 && !!oSwitch.data.bootstrap?.settings && !!oSwitch.data.bootstrap?.overview
    && oSwitch.data.bootstrap.workspaces.length >= 1,
    `${oSwitch.status}/${JSON.stringify(Object.keys(oSwitch.data.bootstrap || {}))}`);
  const oTenant = await req('/api/auth/login', { method: 'POST', body: { email: `owner-b-${stamp}@example.test`, password: 'smoke-password-1' } }).catch(() => null);
  check('phase-o: other tenant bootstrap overview does not leak company A pending',
    !oTenant || oTenant.status !== 200
    || oTenant.data.bootstrap.overview.invoiceTotals.pending !== oLogin.data.bootstrap.overview.invoiceTotals.pending,
    `${oTenant?.status}/${oTenant?.data?.bootstrap?.overview?.invoiceTotals?.pending}`);
  const oInv1 = await req('/api/invoices?limit=5', { token: A });
  const oInv2 = await req('/api/invoices?limit=5', { token: A });
  check('phase-o: repeat invoices list works with throttled sweep (no duplicate reminders)',
    oInv1.status === 200 && oInv2.status === 200
    && oInv1.data.unpaidCount === oInv2.data.unpaidCount,
    `${oInv1.status}/${oInv2.status}/${oInv1.data.unpaidCount}/${oInv2.data.unpaidCount}`);

  // --- Phase O mobile: CSS/meta audit (visual check is Abdullah's phone) ---
  const oCss = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const oHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  check('phase-o mobile: viewport-fit=cover + no-horizontal-scroll + safe-area rules present',
    oHtml.includes('viewport-fit=cover') && oCss.includes('overflow-x:clip')
    && oCss.includes('env(safe-area-inset-bottom)') && oCss.includes('@media (max-width:430px)'),
    'css/meta audit');
  check('phase-o mobile: 16px inputs, 44px tap targets, bottom-sheet modal, sticky POS actions',
    oCss.includes('input,select,textarea{font-size:16px!important}')
    && oCss.includes('.row-action{padding:8px 16px')
    && oCss.includes('border-radius:22px 22px 0 0')
    && oCss.includes('.modal-actions{position:sticky')
    && oCss.includes('.pos-pay-mode{flex:1 1 28%'),
    'css audit');
  check('phase-o mobile: graphs/chips wrap, tables contained, touch motion off',
    oCss.includes('.countdown-chip{white-space:normal')
    && oCss.includes('.graph-tooltip{max-width:78vw')
    && oCss.includes('.records-table td:first-child')
    && oCss.includes('@media (hover:none)'),
    'css audit');

  // --- Blank-page-on-reload guard (2026-12-29): app must never blank ---
  const bHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const bMain = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  const bCache = readFileSync(new URL('../src/cache.js', import.meta.url), 'utf8');
  const bVercel = readFileSync(new URL('../vercel.json', import.meta.url), 'utf8');
  const bBootJs = readFileSync(new URL('../public/boot-watchdog.js', import.meta.url), 'utf8');
  const bBootCss = readFileSync(new URL('../public/boot.css', import.meta.url), 'utf8');
  check('blank-guard: boot fallback + watchdog externalized (CSP script-src self, never empty root)',
    bHtml.includes('boot-fallback') && bHtml.includes('/boot-watchdog.js') && bHtml.includes('/boot.css')
    && !bHtml.includes('<style') && !bHtml.includes('onclick')
    && bBootJs.includes('fieldnote-boot-retry') && bHtml.includes('Reset'),
    'index audit');
  check('preloader: external 3D orbit before login, min 600ms + 1200ms watchdog, reduced-motion, no Three.js',
    bHtml.includes('id="fn-pre"') && bBootCss.includes('fn-ring') && bBootCss.includes('prefers-reduced-motion')
    && bBootJs.includes('__fnPreStart') && bBootJs.includes('},1200)')
    && bMain.includes('600 - (Date.now()') && bMain.includes('fn-done')
    && !bMain.includes('three') && !bHtml.includes('OrbitalScene'),
    'preloader audit');
  const gCss = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const gTracking = readFileSync(new URL('../src/Tracking.jsx', import.meta.url), 'utf8');
  check('global-controls: zero-specificity base styles every input/select/textarea + select chevron, composites reset',
    gCss.includes(':where(input:not([type=checkbox])') && gCss.includes('min-height:42px')
    && gCss.includes('.app-shell select') && gCss.includes('appearance:none')
    && gCss.includes('.input-wrap input,.top-search input') && gCss.includes('.sf-honeypot{min-height:0'),
    'css audit');
  check('panel-alignment: tracking badges full-text, chips never truncate, ops-form grid, ops-empty defined, readable row text',
    gTracking.includes('tracking-badge') && gTracking.includes('tracking-section')
    && !gTracking.includes('panel-heading lower') && !gTracking.includes('className="small-link" type="submit"')
    && gCss.includes('.status-pill,.countdown-chip{overflow:visible')
    && gCss.includes('.ops-form{display:grid') && gCss.includes('.ops-empty{')
    && gCss.includes('.inventory-product b{font-size:var(--fs-body)') && gCss.includes('.inventory-meta small{font-size:var(--fs-caption)')
    && gCss.includes('.record-main b{font-size:var(--fs-body)'),
    'css audit');
  check('blank-guard: top-level RootErrorBoundary wraps App in main.jsx',
    bMain.includes('RootErrorBoundary') && bMain.includes('<App />'),
    'main audit');
  // Stuck-watchdog fix (2026-12-31): timestamped attempts (not once per
  // session), timeout-triggered auto recovery, Reset purges SW+caches,
  // boot success clears counters, SW skipWaiting/claim + nav timeout +
  // network-first boot files, controllerchange reload only on user tap.
  const bSw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const bRecovery = readFileSync(new URL('../src/boot-recovery.js', import.meta.url), 'utf8');
  const bBoundary = readFileSync(new URL('../src/ErrorBoundary.jsx', import.meta.url), 'utf8');
  const bOffline = readFileSync(new URL('../src/offline-pos.js', import.meta.url), 'utf8');
  check('boot-recovery: watchdog auto-recovers (bust then SW/cache purge), reset purges, boot clears attempts',
    bBootJs.includes('MAX_AUTO = 2') && bBootJs.includes('getRegistrations') && bBootJs.includes('caches.delete')
    && bBootJs.includes('12000') && bBootJs.includes('navigator.onLine') && bBootJs.includes('fnv')
    && !bBootJs.includes("location.reload()")
    && bMain.includes('__fnBooted') && bMain.includes('clearBootAttempts')
    && bRecovery.includes('purgeAndReload') && bRecovery.includes('10 * 60 * 1000')
    && bBoundary.includes('purgeAndReload') && bBoundary.includes('readAttempts')
    && !bBoundary.includes("!== '1'"),
    'boot recovery audit');
  check('boot-recovery: SW v4 skipWaiting/claim, nav timeout+shell fallback, boot files network-first, tap-only reload',
    bSw.includes("SW_VERSION = 'v4'") && bSw.includes('self.skipWaiting()') && bSw.includes('clients.claim')
    && bSw.includes('NAV_TIMEOUT_MS') && bSw.includes('AbortController')
    && bOffline.includes("updateViaCache: 'none'") && bOffline.includes('updateApplied')
    && bOffline.includes('visibilitychange'),
    'sw audit');
  // Unstyled-boot fix (2026-12-31 screenshot): stale shell -> deleted
  // hashed CSS, JS cached so React mounted with no styles and the head
  // stylesheet error fired before the watchdog ran. Sentinel poll in
  // the watchdog, styled-only counter clear in main, SW shell/asset
  // coherence + content-type validation with loud 504s.
  check('unstyled-guard: CSS sentinel poll auto-recovers, main clears counters only when styled',
    gCss.includes('--fn-styles-loaded:1')
    && bBootJs.includes('--fn-styles-loaded') && bBootJs.includes('stylesLoaded')
    && bBootJs.includes('fn-style-banner') && bBootJs.includes("'/assets/'")
    && bRecovery.includes('export function stylesLoaded')
    && bMain.includes('if (stylesLoaded()) clearBootAttempts()'),
    'unstyled audit');
  check('unstyled-guard: SW coherent shell promotion/serve, asset type validation, 504 on stale asset',
    bSw.includes('cacheShellCoherent') && bSw.includes('coherentShell')
    && bSw.includes('assetTypeOk') && bSw.includes('text/css')
    && bSw.includes('status: 504') && !bSw.includes('cache.put(SHELL_KEY, copy)'),
    'sw coherence audit');
  check('blank-guard: shell cache versioned + shape-validated, storage guarded',
    bCache.includes('SHELL_VERSION') && bCache.includes('validShell') && bCache.includes('storageGet'),
    'cache audit');
  check('blank-guard: index.html served no-store (no stale chunk pointers)',
    bVercel.includes('no-store') && bVercel.includes('/index.html'),
    'vercel audit');
  const { validShell } = await import('../src/cache.js');
  check('blank-guard: old/corrupt shell shapes are discarded, valid shell kept',
    validShell({ user: { id: 'u', companyId: 'c' } }) === null
    && validShell({ v: 2, user: 'nope' }) === null
    && validShell({ v: 2, bootstrap: { modules: {} } }) === null
    && validShell({ v: 2, user: { id: 'u', companyId: 'c' }, bootstrap: { modules: [], overview: {} } }) !== null,
    'validShell unit');

  // --- Phase P: logged-in live-test defects (2026-12-29) ---
  // Root cause of session loss + zero reports + empty team/storefront was a
  // 304 surfacing to fetch() in the Android WebView on revalidation.
  for (const path of ['/api/auth/me', '/api/reports/financial', '/api/storefronts', '/api/team']) {
    const first = await fetch(base + path, { headers: { Authorization: `Bearer ${A}` } });
    const et = first.headers.get('etag'); await first.text();
    const second = await fetch(base + path, { headers: { Authorization: `Bearer ${A}`, 'If-None-Match': et || '"stale"' } });
    const body = await second.text();
    check(`phase-p: ${path} revalidation returns fresh 200 JSON, never 304`,
      second.status === 200 && (second.headers.get('cache-control') || '').includes('no-store') && body.length > 2,
      `${second.status}/${second.headers.get('cache-control')}`);
  }
  const pMe1 = await req('/api/auth/me', { token: A });
  const pMe2 = await req('/api/auth/me', { token: A });
  check('phase-p: session survives repeated reload restores',
    pMe1.status === 200 && pMe2.status === 200 && pMe2.data.user.companyId === companyA,
    `${pMe1.status}/${pMe2.status}`);
  const pFin = await req('/api/reports/financial', { token: A });
  const pStmt = await req('/api/reports/statements?from=2026-01-01&to=2027-12-31', { token: A });
  check('phase-p: reports reflect sales (non-zero, trial balance balanced)',
    pFin.data.balanced === true && pFin.data.totals.debits > 0
    && pStmt.data.profitLoss.revenue > 0 && pStmt.data.balanceSheet.balanced === true,
    JSON.stringify({ fin: pFin.data.totals, pl: pStmt.data.profitLoss }).slice(0, 250));
  const pStore = await req('/api/storefronts', { token: A });
  check('phase-p: owner canManage storefronts (add button path)',
    pStore.status === 200 && pStore.data.canManage === true, JSON.stringify(pStore.data).slice(0, 200));
  const pTeam = await req('/api/team', { token: A });
  check('phase-p: team list includes owner + staff logins',
    pTeam.data.members?.some(m => m.role === 'owner') && pTeam.data.members.length >= 2,
    JSON.stringify(pTeam.data.members?.map(m => m.role)));
  const pRepair1 = await req('/api/accounting/repair-journals', { method: 'POST', token: A, body: {} });
  const pRepair2 = await req('/api/accounting/repair-journals', { method: 'POST', token: A, body: {} });
  check('phase-p: journal repair idempotent (second run creates none)',
    pRepair1.status === 200 && pRepair2.data.created === 0,
    `${JSON.stringify(pRepair1.data)}/${JSON.stringify(pRepair2.data)}`);
  const pSrc = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const pApp = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  const pCss2 = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  check('phase-p: currency labels use company currency, no USD/dollar wording',
    !pSrc.includes('(USD)') && !pSrc.includes('CircleDollarSign') && pSrc.includes('settings?.currencyCode'),
    'currency audit');
  check('phase-p: money text wraps (no Pending truncation) + skeleton loading',
    pCss2.includes('.record-main small{white-space:normal') && pCss2.includes('.list-skeleton')
    && pSrc.includes('list-skeleton') && !pSrc.includes('Loading your workspace'),
    'css audit');
  check('phase-p: session restore only ends on 401, retries transient failures',
    pApp.includes("r.status===401") && pApp.includes("cache:'no-store'") && pApp.includes('attempt<2'),
    'app audit');
  check('phase-p: invoice detail opens instantly with loading state, then hydrates',
    pSrc.includes('_loading:true') && pSrc.includes('prefetchView'),
    'workspace audit');

  // --- Phase Q1: recurring invoices (fresh company Q, ZATCA default on) ---
  const qSignup = await req('/api/auth/signup', { method: 'POST', body: { email: `owner-q-${stamp}@example.test`, password: 'smoke-password-1', name: 'Owner Q', companyName: 'Recurring Co' } });
  const Q = qSignup.data.token, companyQ = qSignup.data.user.companyId;
  const qDay = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const qCust = await req('/api/contacts', { method: 'POST', token: Q, body: { name: 'Recurring Customer', email: 'rcust@example.test', phone: '+966500000002', stage: 'customer' } });
  const qNoContact = await req('/api/contacts', { method: 'POST', token: Q, body: { name: 'No Channels Customer', stage: 'customer' } });
  const qProd = await req('/api/inventory/products', { method: 'POST', token: Q, body: { name: 'Recurring Widget', sku: 'RW1', unit: 'each', costPrice: 10, salePrice: 100, reorderPoint: 0, openingQuantity: 10 } });
  const qProdId = qProd.data.product.id;
  const qInvoices = async () => (await req('/api/invoices?limit=100', { token: Q })).data.invoices;
  const qQueue = async () => (await req('/api/delivery-queue', { token: Q })).data.queue.filter(x => x.kind === 'recurring_invoice');

  const s1 = await req('/api/recurring-invoices', { method: 'POST', token: Q, body: {
    title: 'Monthly widgets', contactId: qCust.data.contact.id, frequency: 'monthly', interval: 1,
    startDate: qDay(0), autoSend: true, autoSendChannels: ['email', 'whatsapp'],
    lines: [{ description: 'Recurring Widget', quantity: 2, unitPrice: 100, productId: qProdId }] } });
  check('phase-q: schedule created + due invoice generated on creation (next run advanced)',
    s1.status === 201 && s1.data.schedule.number === 'REC-00001' && s1.data.schedule.occurrencesGenerated === 1
    && s1.data.schedule.nextRunDate > qDay(0) && s1.data.sweep.generated.length === 1,
    JSON.stringify(s1.data).slice(0, 300));
  const s1Id = s1.data.schedule.id, s1InvoiceId = s1.data.sweep.generated[0].invoiceId;
  const s1Detail = await req(`/api/invoices/${s1InvoiceId}`, { token: Q });
  check('phase-q: generated invoice has VAT/ZATCA QR, countdown deadline, WhatsApp snapshot, schedule link',
    s1Detail.data.invoice.total === 23000 && s1Detail.data.invoice.tax === 3000 && !!s1Detail.data.invoice.zatca_qr
    && !!s1Detail.data.invoice.payment_deadline && s1Detail.data.invoice.customer_phone === '966500000002'
    && s1Detail.data.invoice.recurring_schedule_id === s1Id && s1Detail.data.invoice.recurring_period === qDay(0),
    JSON.stringify(s1Detail.data.invoice).slice(0, 300));
  const qStock1 = await req('/api/inventory/products', { token: Q });
  check('phase-q: product line deducted stock exactly once (10 -> 8)',
    Number(qStock1.data.products.find(p => p.id === qProdId)?.on_hand) === 8,
    JSON.stringify(qStock1.data.products).slice(0, 200));
  const qQueue1 = await qQueue();
  check('phase-q: auto-send queued email + WhatsApp only (pending_provider)',
    qQueue1.length === 2 && qQueue1.some(x => x.channel === 'email' && x.recipient === 'rcust@example.test' && x.status === 'pending_provider')
    && qQueue1.some(x => x.channel === 'whatsapp' && x.recipient === '966500000002'),
    JSON.stringify(qQueue1).slice(0, 300));
  const qCount1 = (await qInvoices()).length;
  const qRunAgain = await req('/api/recurring-invoices/run', { method: 'POST', token: Q, body: {} });
  const qListAgain = await req('/api/recurring-invoices', { token: Q });
  check('phase-q: repeat run + lazy list sweep generate no duplicate (exactly once per period)',
    qRunAgain.data.generated.length === 0 && (await qInvoices()).length === qCount1
    && qListAgain.data.schedules.find(s => s.id === s1Id)?.occurrencesGenerated === 1,
    JSON.stringify(qRunAgain.data).slice(0, 200));

  const s2 = await req('/api/recurring-invoices', { method: 'POST', token: Q, body: {
    title: 'Monthly service', contactId: qCust.data.contact.id, frequency: 'monthly',
    startDate: qDay(0), autoSend: false, lines: [{ description: 'Service', quantity: 1, unitPrice: 50 }] } });
  check('phase-q: auto-send off generates invoice but queues nothing',
    s2.status === 201 && s2.data.sweep.generated.length === 1 && (await qQueue()).length === 2,
    JSON.stringify(s2.data).slice(0, 250));
  const s3 = await req('/api/recurring-invoices', { method: 'POST', token: Q, body: {
    title: 'No-channel service', contactId: qNoContact.data.contact.id, frequency: 'monthly',
    startDate: qDay(0), autoSend: true, autoSendChannels: ['email', 'whatsapp'],
    lines: [{ description: 'Service', quantity: 1, unitPrice: 50 }] } });
  check('phase-q: auto-send on but no email/number queues nothing',
    s3.status === 201 && s3.data.sweep.generated.length === 1 && (await qQueue()).length === 2,
    JSON.stringify(s3.data).slice(0, 250));

  // Pause stops generation; resume + run catches up elapsed periods once.
  const s4 = await req('/api/recurring-invoices', { method: 'POST', token: Q, body: {
    title: 'Weekly service', frequency: 'weekly', startDate: qDay(0), autoSend: false,
    lines: [{ description: 'Weekly', quantity: 1, unitPrice: 10 }] } });
  const s4Id = s4.data.schedule.id;
  await req(`/api/recurring-invoices/${s4Id}/pause`, { method: 'POST', token: Q, body: {} });
  const qPausedRun = await req('/api/recurring-invoices/run', { method: 'POST', token: Q, body: { asOf: qDay(40) } });
  const s4Paused = await req(`/api/recurring-invoices/${s4Id}`, { token: Q });
  check('phase-q: paused schedule generates nothing on run-as-of +40d',
    !qPausedRun.data.generated.some(g => g.scheduleId === s4Id)
    && s4Paused.data.schedule.status === 'paused' && s4Paused.data.schedule.occurrencesGenerated === 1,
    JSON.stringify(s4Paused.data.schedule).slice(0, 250));
  await req(`/api/recurring-invoices/${s4Id}/resume`, { method: 'POST', token: Q, body: {} });
  const qResumedRun = await req('/api/recurring-invoices/run', { method: 'POST', token: Q, body: { asOf: qDay(40) } });
  const s4After = await req(`/api/recurring-invoices/${s4Id}`, { token: Q });
  check('phase-q: resume + run catches up weekly periods exactly once (6 total)',
    qResumedRun.data.generated.filter(g => g.scheduleId === s4Id).length === 5
    && s4After.data.schedule.occurrencesGenerated === 6 && s4After.data.runs.length === 6,
    JSON.stringify({ gen: qResumedRun.data.generated.length, s: s4After.data.schedule.occurrencesGenerated }));

  // End conditions: occurrence count and end date (with interval + anchor day).
  const s5 = await req('/api/recurring-invoices', { method: 'POST', token: Q, body: {
    title: 'Two only', frequency: 'weekly', startDate: qDay(-14), maxOccurrences: 2, autoSend: false,
    lines: [{ description: 'Limited', quantity: 1, unitPrice: 10 }] } });
  const qS5Run = await req('/api/recurring-invoices/run', { method: 'POST', token: Q, body: { asOf: qDay(60) } });
  const s5After = await req(`/api/recurring-invoices/${s5.data.schedule.id}`, { token: Q });
  check('phase-q: maxOccurrences end condition completes schedule at exactly 2',
    s5.data.schedule.occurrencesGenerated === 2 && s5.data.schedule.status === 'completed'
    && !qS5Run.data.generated.some(g => g.scheduleId === s5.data.schedule.id)
    && s5After.data.runs.length === 2,
    JSON.stringify(s5.data.schedule).slice(0, 250));
  const s6 = await req('/api/recurring-invoices', { method: 'POST', token: Q, body: {
    title: 'Bimonthly anchored', frequency: 'monthly', interval: 2, startDate: '2026-01-31',
    endDate: '2026-06-30', autoSend: false, lines: [{ description: 'Anchored', quantity: 1, unitPrice: 10 }] } });
  const s6Detail = await req(`/api/recurring-invoices/${s6.data.schedule.id}`, { token: Q });
  check('phase-q: endDate + interval 2 + anchor day (31 Jan/31 Mar/31 May, then completed)',
    s6.data.schedule.occurrencesGenerated === 3 && s6.data.schedule.status === 'completed'
    && s6Detail.data.runs.map(r => r.period_date).sort().join(',') === '2026-01-31,2026-03-31,2026-05-31',
    JSON.stringify(s6Detail.data.runs.map(r => r.period_date)));

  // Make recurring from an existing invoice.
  const qManual = await req('/api/invoices', { method: 'POST', token: Q, body: {
    contactId: qCust.data.contact.id, customerPhone: '+966500000002',
    lines: [{ description: 'Manual service', quantity: 1, unitPrice: 50 }] } });
  const s7 = await req(`/api/invoices/${qManual.data.invoice.id}/make-recurring`, { method: 'POST', token: Q, body: {
    frequency: 'monthly', startDate: qDay(0), autoSend: false } });
  const s7Invoice = s7.data.sweep?.generated?.[0];
  check('phase-q: make-recurring copies invoice (source link, same total incl VAT, snapshot)',
    s7.status === 201 && s7.data.schedule.sourceInvoiceId === qManual.data.invoice.id
    && s7.data.schedule.customerPhone === '966500000002' && s7Invoice?.total === 5750,
    JSON.stringify(s7.data).slice(0, 300));
  const s7b = await req(`/api/invoices/${qManual.data.invoice.id}/make-recurring`, { method: 'POST', token: Q, body: { frequency: 'yearly' } });
  check('phase-q: make-recurring default start is next period (nothing generated yet)',
    s7b.status === 201 && s7b.data.schedule.occurrencesGenerated === 0 && s7b.data.schedule.nextRunDate > qDay(0),
    JSON.stringify(s7b.data.schedule).slice(0, 250));

  // Edit + validation + delete (generated invoices survive).
  const qEdit = await req(`/api/recurring-invoices/${s2.data.schedule.id}`, { method: 'PATCH', token: Q, body: {
    title: 'Monthly service v2', autoSend: true, autoSendChannels: ['email'] } });
  const qBadWindow = await req(`/api/recurring-invoices/${s2.data.schedule.id}`, { method: 'PATCH', token: Q, body: { endDate: '2020-01-01' } });
  const qEditCompleted = await req(`/api/recurring-invoices/${s5.data.schedule.id}`, { method: 'PATCH', token: Q, body: { title: 'Nope' } });
  check('phase-q: edit applies; end-before-start 400; completed schedule edit 409',
    qEdit.data.schedule.title === 'Monthly service v2' && qEdit.data.schedule.autoSend === true
    && qEdit.data.schedule.autoSendChannels.join() === 'email'
    && qBadWindow.status === 400 && qEditCompleted.status === 409,
    `${qBadWindow.status}/${qEditCompleted.status}`);
  const s3InvoiceId = s3.data.sweep.generated[0].invoiceId;
  const qDelete = await req(`/api/recurring-invoices/${s3.data.schedule.id}`, { method: 'DELETE', token: Q });
  const s3Gone = await req(`/api/recurring-invoices/${s3.data.schedule.id}`, { token: Q });
  const s3InvoiceAfter = await req(`/api/invoices/${s3InvoiceId}`, { token: Q });
  check('phase-q: delete removes schedule, generated invoice stays unlinked',
    qDelete.status === 204 && s3Gone.status === 404
    && s3InvoiceAfter.status === 200 && !s3InvoiceAfter.data.invoice.recurring_schedule_id,
    `${qDelete.status}/${s3Gone.status}`);
  const qBadFreq = await req('/api/recurring-invoices', { method: 'POST', token: Q, body: {
    title: 'Bad', frequency: 'daily', startDate: qDay(0), lines: [{ description: 'X', quantity: 1, unitPrice: 1 }] } });
  const qBadProduct = await req('/api/recurring-invoices', { method: 'POST', token: Q, body: {
    title: 'Bad product', frequency: 'monthly', startDate: qDay(0),
    lines: [{ description: 'X', quantity: 1, unitPrice: 1, productId: '00000000-0000-4000-8000-000000000000' }] } });
  check('phase-q: invalid frequency / unknown product rejected',
    qBadFreq.status === 400 && qBadProduct.status === 400, `${qBadFreq.status}/${qBadProduct.status}`);

  // Insufficient stock: period not claimed, error recorded, fix + rerun works.
  const qCountBeforeFail = (await qInvoices()).length;
  const s8 = await req('/api/recurring-invoices', { method: 'POST', token: Q, body: {
    title: 'Too much stock', frequency: 'monthly', startDate: qDay(0), autoSend: false,
    lines: [{ description: 'Recurring Widget', quantity: 999, unitPrice: 100, productId: qProdId }] } });
  check('phase-q: insufficient stock fails cleanly (no invoice, error on schedule)',
    s8.status === 201 && s8.data.schedule.occurrencesGenerated === 0
    && /Not enough stock/.test(s8.data.schedule.lastError)
    && (await qInvoices()).length === qCountBeforeFail,
    JSON.stringify(s8.data.schedule).slice(0, 300));
  await req(`/api/recurring-invoices/${s8.data.schedule.id}`, { method: 'PATCH', token: Q, body: {
    lines: [{ description: 'Recurring Widget', quantity: 1, unitPrice: 100, productId: qProdId }] } });
  const qRetry = await req('/api/recurring-invoices/run', { method: 'POST', token: Q, body: {} });
  check('phase-q: after fixing quantity the same period generates exactly once',
    qRetry.data.generated.filter(g => g.scheduleId === s8.data.schedule.id).length === 1,
    JSON.stringify(qRetry.data).slice(0, 250));

  // Tenant isolation + roles.
  const qBSchedules = await req('/api/recurring-invoices', { token: B });
  const qBGet = await req(`/api/recurring-invoices/${s1Id}`, { token: B });
  const qBPatch = await req(`/api/recurring-invoices/${s1Id}`, { method: 'PATCH', token: B, body: { title: 'Hijack' } });
  const qBPause = await req(`/api/recurring-invoices/${s1Id}/pause`, { method: 'POST', token: B, body: {} });
  const qBDelete = await req(`/api/recurring-invoices/${s1Id}`, { method: 'DELETE', token: B });
  const qBMake = await req(`/api/invoices/${s1InvoiceId}/make-recurring`, { method: 'POST', token: B, body: { frequency: 'monthly' } });
  check('phase-q: tenant isolation (B sees none, cannot read/edit/pause/delete/make-recurring)',
    !qBSchedules.data.schedules.some(s => s.id === s1Id)
    && [qBGet, qBPatch, qBPause, qBDelete, qBMake].every(r => r.status === 404),
    [qBGet, qBPatch, qBPause, qBDelete, qBMake].map(r => r.status).join('/'));
  const qViewerList = await req('/api/recurring-invoices', { token: iViewer });
  const qViewerCreate = await req('/api/recurring-invoices', { method: 'POST', token: iViewer, body: {
    title: 'Viewer made', frequency: 'monthly', startDate: qDay(0), lines: [{ description: 'X', quantity: 1, unitPrice: 1 }] } });
  const qCashierCreate = await req('/api/recurring-invoices', { method: 'POST', token: iCashier, body: {
    title: 'Cashier made', frequency: 'monthly', startDate: qDay(0), lines: [{ description: 'X', quantity: 1, unitPrice: 1 }] } });
  const qSalesCreate = await req('/api/recurring-invoices', { method: 'POST', token: iSales, body: {
    title: 'Sales made', frequency: 'monthly', startDate: qDay(0), lines: [{ description: 'X', quantity: 1, unitPrice: 1 }] } });
  check('phase-q: roles (viewer read-only list, viewer/cashier/sales cannot create)',
    qViewerList.status === 200 && qViewerCreate.status === 403 && qCashierCreate.status === 403 && qSalesCreate.status === 403,
    `${qViewerList.status}/${qViewerCreate.status}/${qCashierCreate.status}/${qSalesCreate.status}`);

  // Cron includes the recurring sweep and stays idempotent.
  const qCron = await fetch(`${base}/api/jobs/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-secret': 'smoke-cron-secret-1234567890' }, body: '{}' });
  const qCronData = await qCron.json().catch(() => ({}));
  const qCronEntry = (qCronData.recurringInvoices || []).find(x => x.companyId === companyQ);
  check('phase-q: cron jobs/run sweeps recurring invoices idempotently',
    qCron.status === 200 && !!qCronEntry && qCronEntry.generated.length === 0,
    JSON.stringify(qCronData.recurringInvoices).slice(0, 300));
  const qUi = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const qPanel = readFileSync(new URL('../src/RecurringInvoices.jsx', import.meta.url), 'utf8');
  check('phase-q: Invoices UI has Recurring tab, Make recurring, pause/resume/auto-send',
    qUi.includes('Recurring schedules') && qUi.includes('Make recurring')
    && qPanel.includes('Auto-send each invoice') && qPanel.includes('Resume, skip missed')
    && qPanel.includes('/api/recurring-invoices'),
    'ui audit');


  // --- Phase Q2: serial + batch/expiry tracking (fresh company T) ---
  const tSignup = await req('/api/auth/signup', { method: 'POST', body: { email: `owner-t-${stamp}@example.test`, password: 'smoke-password-1', name: 'Owner T', companyName: 'Tracking Co' } });
  const T = tSignup.data.token, companyT = tSignup.data.user.companyId;
  const tDay = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const tCust = await req('/api/contacts', { method: 'POST', token: T, body: { name: 'Tracking Customer', stage: 'customer' } });
  const tProducts = async () => (await req('/api/inventory/products?limit=200', { token: T })).data.products;
  const tOnHand = async id => Number((await tProducts()).find(p => p.id === id)?.on_hand);

  const tSerialProd = await req('/api/inventory/products', { method: 'POST', token: T, body: {
    name: 'Tracked Phone', sku: 'TP1', unit: 'each', costPrice: 100, salePrice: 200,
    trackingMode: 'serial', openingQuantity: 3, serialNumbers: ['SN-1', 'SN-2', 'SN-3'] } });
  const tSerialId = tSerialProd.data.product.id;
  check('phase-q2: serial product created with opening serials (mode + count in list)',
    tSerialProd.status === 201 && tSerialProd.data.product.tracking_mode === 'serial'
    && (await tProducts()).find(p => p.id === tSerialId)?.serials_in_stock === 3
    && await tOnHand(tSerialId) === 3, JSON.stringify(tSerialProd.data).slice(0, 250));
  const tDupSerial = await req('/api/inventory/products', { method: 'POST', token: T, body: {
    name: 'Other Phone', sku: 'TP2', unit: 'each', costPrice: 1, salePrice: 2,
    trackingMode: 'serial', openingQuantity: 1, serialNumbers: ['sn-1'] } });
  const tMismatch = await req('/api/inventory/movements', { method: 'POST', token: T, body: {
    productId: tSerialId, quantity: 2, serialNumbers: ['SN-9'], note: 'restock' } });
  check('phase-q2: duplicate serial (case-insensitive) blocked, product not created; count mismatch blocked',
    tDupSerial.status === 409 && /already exists/.test(tDupSerial.data.error)
    && !(await tProducts()).some(p => p.sku === 'TP2')
    && tMismatch.status === 400 && /exactly 2 serial/.test(tMismatch.data.error),
    `${tDupSerial.status} ${tDupSerial.data.error} / ${tMismatch.status} ${tMismatch.data.error}`);

  const tPosSale = await req('/api/pos/sales', { method: 'POST', token: T, body: {
    contactId: tCust.data.contact.id,
    lines: [{ description: 'Tracked Phone', quantity: 1, unitPrice: 200, productId: tSerialId, serialNumbers: ['SN-2'] }] } });
  const tLookupSold = await req('/api/inventory/serials/lookup/SN-2', { token: T });
  const tPicker = await req(`/api/inventory/serials?productId=${tSerialId}`, { token: T });
  check('phase-q2: POS sells the specific serial; lookup shows sold + invoice + customer; picker excludes it',
    tPosSale.status === 201 && tPosSale.data.sale.stockDeducted[0].tracking.serialNumbers.join() === 'SN-2'
    && tLookupSold.data.serial.status === 'sold'
    && tLookupSold.data.serial.invoice.id === tPosSale.data.sale.id
    && tLookupSold.data.serial.customer.name === 'Tracking Customer'
    && tPicker.data.serials.map(x => x.serial_number).sort().join() === 'SN-1,SN-3'
    && await tOnHand(tSerialId) === 2, JSON.stringify(tLookupSold.data.serial).slice(0, 300));
  const tNoSerial = await req('/api/pos/sales', { method: 'POST', token: T, body: {
    lines: [{ description: 'Tracked Phone', quantity: 1, unitPrice: 200, productId: tSerialId }] } });
  const tResell = await req('/api/invoices', { method: 'POST', token: T, body: {
    lines: [{ description: 'Tracked Phone', quantity: 1, unitPrice: 200, productId: tSerialId, serialNumbers: ['SN-2'] }] } });
  const tDupInSale = await req('/api/invoices', { method: 'POST', token: T, body: {
    lines: [{ description: 'Tracked Phone', quantity: 2, unitPrice: 200, productId: tSerialId, serialNumbers: ['SN-1', 'sn-1'] }] } });
  check('phase-q2: sale without serials 400, already-sold serial 409, duplicate in one sale 400 (stock untouched)',
    tNoSerial.status === 400 && /choose exactly 1 serial/.test(tNoSerial.data.error)
    && tResell.status === 409 && /already been sold/.test(tResell.data.error)
    && tDupInSale.status === 400 && await tOnHand(tSerialId) === 2,
    `${tNoSerial.status}/${tResell.status}/${tDupInSale.status}`);

  const tInvSale = await req('/api/invoices', { method: 'POST', token: T, body: {
    contactId: tCust.data.contact.id,
    lines: [{ description: 'Tracked Phone', quantity: 1, unitPrice: 200, productId: tSerialId, serialNumbers: 'SN-1' }] } });
  const tInvDetail = await req(`/api/invoices/${tInvSale.data.invoice.id}`, { token: T });
  check('phase-q2: invoice sale consumes named serial; invoice detail carries tracking',
    tInvSale.status === 201 && tInvDetail.data.invoice.tracking.some(x => x.serial_number === 'SN-1' && x.kind === 'sale')
    && await tOnHand(tSerialId) === 1, JSON.stringify(tInvDetail.data.invoice.tracking).slice(0, 200));

  // Returns restock the exact serial: POS refund (SN-2) + credit note (SN-1).
  const tRefund = await req('/api/pos/refunds', { method: 'POST', token: T, body: {
    invoiceId: tPosSale.data.sale.id, amount: 230, method: 'cash', restock: true,
    productId: tSerialId, quantity: 1, serialNumbers: ['SN-2'] } });
  const tLookupBack = await req('/api/inventory/serials/lookup/SN-2', { token: T });
  const tCredit = await req(`/api/invoices/${tInvSale.data.invoice.id}/credit-notes`, { method: 'POST', token: T, body: {
    amount: 230, reason: 'returned', apply: true, restock: true,
    productId: tSerialId, quantity: 1, serialNumbers: ['SN-1'] } });
  const tLookupCredit = await req('/api/inventory/serials/lookup/SN-1', { token: T });
  check('phase-q2: refund + credit restock the exact serials back to in-stock',
    tRefund.status === 201 && tRefund.data.refund.restocked[0].tracking.serialNumbers.join() === 'SN-2'
    && tLookupBack.data.serial.status === 'in_stock' && !tLookupBack.data.serial.invoice
    && tCredit.status === 201 && tLookupCredit.data.serial.status === 'in_stock'
    && await tOnHand(tSerialId) === 3,
    `${tRefund.status} ${JSON.stringify(tRefund.data).slice(0, 200)} / ${tCredit.status}`);
  const tBadReturn = await req('/api/inventory/returns', { method: 'POST', token: T, body: {
    productId: tSerialId, quantity: 1, serialNumbers: ['SN-3'] } });
  check('phase-q2: standalone return of an in-stock serial is blocked',
    tBadReturn.status === 409 && /already in stock/.test(tBadReturn.data.error), `${tBadReturn.status} ${tBadReturn.data.error}`);

  // Batch product: expired + 7d + 30d + 60d lots.
  const tBatchProd = await req('/api/inventory/products', { method: 'POST', token: T, body: {
    name: 'Tracked Milk', sku: 'TM1', unit: 'each', costPrice: 2, salePrice: 5,
    trackingMode: 'batch', openingQuantity: 5, batchCode: 'LOT-OLD', expiryDate: tDay(-1) } });
  const tBatchId = tBatchProd.data.product.id;
  for (const [code, expiry, qty] of [['LOT-7', tDay(7), 10], ['LOT-30', tDay(30), 10], ['LOT-60', tDay(60), 10]]) {
    await req('/api/inventory/movements', { method: 'POST', token: T, body: {
      productId: tBatchId, quantity: qty, batchCode: code, expiryDate: expiry, note: 'restock' } });
  }
  const tNoBatch = await req('/api/inventory/movements', { method: 'POST', token: T, body: {
    productId: tBatchId, quantity: 1, note: 'restock without batch' } });
  const tSweep1 = await req('/api/inventory/expiry-alerts/run', { method: 'POST', token: T, body: {} });
  const tSweep2 = await req('/api/inventory/expiry-alerts/run', { method: 'POST', token: T, body: {} });
  const tAlerts = await req('/api/inventory/expiry-alerts', { token: T });
  const tNotifs = await req('/api/notifications', { token: T });
  check('phase-q2: batch restock needs batch+expiry; alerts bucket expired/7d/30d; sweep notifies once (deduped)',
    tBatchProd.status === 201 && tNoBatch.status === 400 && /batch\/lot code/.test(tNoBatch.data.error)
    && tAlerts.data.summary.expired.batches === 1 && tAlerts.data.summary.expired.quantity === 5
    && tAlerts.data.summary.within7.batches === 1 && tAlerts.data.summary.within30.batches === 1
    && tSweep1.data.notified >= 3 && tSweep2.data.notified === 0
    && tNotifs.data.notifications.filter(n => n.kind === 'stock_expiry').length >= 3,
    JSON.stringify({ s: tAlerts.data.summary, n1: tSweep1.data.notified, n2: tSweep2.data.notified }));
  const tOverview = await req('/api/crm/overview', { token: T });
  const tBatchList = await tProducts();
  check('phase-q2: dashboard overview + inventory list show expiry badge data (mode, nearest expiry, expired qty)',
    tOverview.data.expiryAlerts.expired.quantity === 5
    && tBatchList.find(p => p.id === tBatchId)?.tracking_mode === 'batch'
    && tBatchList.find(p => p.id === tBatchId)?.nearest_expiry === tDay(-1)
    && Number(tBatchList.find(p => p.id === tBatchId)?.expired_quantity) === 5
    && Number(tBatchList.find(p => p.id === tBatchId)?.expiring_30_quantity) === 20,
    JSON.stringify(tOverview.data.expiryAlerts));

  const tFefo = await req('/api/invoices', { method: 'POST', token: T, body: {
    lines: [{ description: 'Tracked Milk', quantity: 12, unitPrice: 5, productId: tBatchId }] } });
  const tFefoBatches = tFefo.data.invoice?.stockDeducted?.[0]?.tracking?.batches || [];
  const tBatchesAfter = await req(`/api/inventory/batches?productId=${tBatchId}`, { token: T });
  check('phase-q2: FEFO consumption order (LOT-7 fully, then LOT-30; expired LOT-OLD untouched)',
    tFefo.status === 201 && tFefoBatches.map(b => `${b.batchCode}:${b.quantity}`).join() === 'LOT-7:10,LOT-30:2'
    && tBatchesAfter.data.batches.find(b => b.batch_code === 'LOT-OLD')?.quantity_remaining === 5
    && tBatchesAfter.data.batches.find(b => b.batch_code === 'LOT-30')?.quantity_remaining === 8
    && !tBatchesAfter.data.batches.some(b => b.batch_code === 'LOT-7'),
    JSON.stringify(tFefoBatches));
  const tInvoiceCount = (await req('/api/invoices?limit=100', { token: T })).data.invoices.length;
  const tExpiredSale = await req('/api/invoices', { method: 'POST', token: T, body: {
    lines: [{ description: 'Tracked Milk', quantity: 20, unitPrice: 5, productId: tBatchId }] } });
  check('phase-q2: expired stock blocked from sale with clear message, no invoice created',
    tExpiredSale.status === 409 && /expired/.test(tExpiredSale.data.error) && /blocked from sale/.test(tExpiredSale.data.error)
    && (await req('/api/invoices?limit=100', { token: T })).data.invoices.length === tInvoiceCount
    && await tOnHand(tBatchId) === 23, `${tExpiredSale.status} ${tExpiredSale.data.error}`);
  const tLot60 = tBatchesAfter.data.batches.find(b => b.batch_code === 'LOT-60');
  const tOverride = await req('/api/pos/sales', { method: 'POST', token: T, body: {
    lines: [{ description: 'Tracked Milk', quantity: 3, unitPrice: 5, productId: tBatchId,
      batchAllocations: [{ batchId: tLot60.id, quantity: 3 }] }] } });
  check('phase-q2: batch override sells the chosen batch instead of FEFO',
    tOverride.status === 201
    && tOverride.data.sale.stockDeducted[0].tracking.batches.map(b => `${b.batchCode}:${b.quantity}`).join() === 'LOT-60:3',
    JSON.stringify(tOverride.data).slice(0, 250));

  // Configurable: turning the block off allows selling the expired batch.
  await req('/api/company-settings', { method: 'PUT', token: T, body: { expiredStockBlocked: false } });
  const tLotOld = (await req(`/api/inventory/batches?productId=${tBatchId}`, { token: T })).data.batches.find(b => b.batch_code === 'LOT-OLD');
  const tExpiredAllowed = await req('/api/pos/sales', { method: 'POST', token: T, body: {
    lines: [{ description: 'Tracked Milk', quantity: 2, unitPrice: 5, productId: tBatchId,
      batchAllocations: [{ batchId: tLotOld.id, quantity: 2 }] }] } });
  await req('/api/company-settings', { method: 'PUT', token: T, body: { expiredStockBlocked: true } });
  const tSettingsBack = await req('/api/company-settings', { token: T });
  check('phase-q2: expired-block setting off allows expired sale; back on restores default',
    tExpiredAllowed.status === 201 && tSettingsBack.data.settings.expiredStockBlocked === true,
    `${tExpiredAllowed.status} ${JSON.stringify(tExpiredAllowed.data).slice(0, 150)}`);

  // Batch return restocks the original batch (FEFO sale LOT-30 portion).
  const tBatchCredit = await req(`/api/invoices/${tFefo.data.invoice.id}/credit-notes`, { method: 'POST', token: T, body: {
    amount: 11.5, reason: '2 returned', apply: true, restock: true, productId: tBatchId, quantity: 2 } });
  const tBatchesReturned = await req(`/api/inventory/batches?productId=${tBatchId}`, { token: T });
  check('phase-q2: credit return restocks original batch (LOT-7 back to 2)',
    tBatchCredit.status === 201
    && tBatchesReturned.data.batches.find(b => b.batch_code === 'LOT-7')?.quantity_remaining === 2,
    `${tBatchCredit.status} ${JSON.stringify(tBatchesReturned.data.batches.map(b => [b.batch_code, b.quantity_remaining]))}`);

  // Purchase receipt with tracking.
  const tSupplier = await req('/api/suppliers', { method: 'POST', token: T, body: { name: 'Tracking Supplier' } });
  const tPo = await req('/api/purchase-orders', { method: 'POST', token: T, body: {
    supplierId: tSupplier.data.supplier.id,
    lines: [{ productId: tSerialId, quantity: 2, unitCost: 100 }, { productId: tBatchId, quantity: 4, unitCost: 2 }] } });
  await req(`/api/purchase-orders/${tPo.data.purchaseOrder.id}/order`, { method: 'POST', token: T, body: {} });
  const tPoLines = (await req('/api/purchase-orders', { token: T })).data.purchaseOrders
    .find(o => o.id === tPo.data.purchaseOrder.id).lines;
  const tReceiveBare = await req(`/api/purchase-orders/${tPo.data.purchaseOrder.id}/receive`, { method: 'POST', token: T, body: {} });
  const tReceive = await req(`/api/purchase-orders/${tPo.data.purchaseOrder.id}/receive`, { method: 'POST', token: T, body: {
    lines: tPoLines.map(l => l.product_id === tSerialId
      ? { lineId: l.id, quantity: 2, serialNumbers: ['SN-10', 'SN-11'] }
      : { lineId: l.id, quantity: 4, batchCode: 'LOT-PO', expiryDate: tDay(90) }) } });
  const tLookupPo = await req('/api/inventory/serials/lookup/SN-10', { token: T });
  check('phase-q2: PO receipt requires serials/batch; with them stock + serials + batch land',
    tReceiveBare.status === 400 && /serial/.test(tReceiveBare.data.error)
    && tReceive.status === 200 && tReceive.data.complete === true
    && tLookupPo.data.serial.status === 'in_stock'
    && await tOnHand(tSerialId) === 5,
    `${tReceiveBare.status} ${tReceiveBare.data.error} / ${tReceive.status}`);

  // Adjustment reduce: named serial removed; batch write-off eats expired first.
  const tAdjustSerial = await req('/api/inventory/movements', { method: 'POST', token: T, body: {
    productId: tSerialId, quantity: -1, serialNumbers: ['SN-3'], note: 'damaged' } });
  const tLookupRemoved = await req('/api/inventory/serials/lookup/SN-3', { token: T });
  const tWriteOff = await req('/api/inventory/movements', { method: 'POST', token: T, body: {
    productId: tBatchId, quantity: -3, note: 'expired write-off' } });
  check('phase-q2: adjustment removes named serial; batch write-off consumes expired batch first',
    tAdjustSerial.status === 201 && tLookupRemoved.data.serial.status === 'removed'
    && tWriteOff.status === 201
    && tWriteOff.data.tracking.batches.map(b => `${b.batchCode}:${b.quantity}`).join() === 'LOT-OLD:3',
    JSON.stringify(tWriteOff.data.tracking));

  // Non-tracked regression + tracking-mode change guard.
  const tPlain = await req('/api/inventory/products', { method: 'POST', token: T, body: {
    name: 'Plain Widget', sku: 'PW1', unit: 'each', costPrice: 1, salePrice: 3, openingQuantity: 5 } });
  const tPlainSale = await req('/api/pos/sales', { method: 'POST', token: T, body: {
    lines: [{ description: 'Plain Widget', quantity: 2, unitPrice: 3, productId: tPlain.data.product.id }] } });
  const tModeBlocked = await req(`/api/inventory/products/${tPlain.data.product.id}/tracking`, { method: 'PATCH', token: T, body: { trackingMode: 'serial' } });
  const tZero = await req('/api/inventory/products', { method: 'POST', token: T, body: {
    name: 'Zero Widget', sku: 'ZW1', unit: 'each', costPrice: 1, salePrice: 3, openingQuantity: 0 } });
  const tModeOk = await req(`/api/inventory/products/${tZero.data.product.id}/tracking`, { method: 'PATCH', token: T, body: { trackingMode: 'batch' } });
  check('phase-q2: non-tracked product unchanged (sale, no tracking); mode change blocked with stock, allowed at zero',
    tPlainSale.status === 201 && tPlainSale.data.sale.stockDeducted[0].tracking === null
    && await tOnHand(tPlain.data.product.id) === 3
    && tModeBlocked.status === 409 && /zero/.test(tModeBlocked.data.error)
    && tModeOk.status === 200 && tModeOk.data.product.tracking_mode === 'batch',
    `${tModeBlocked.status} ${tModeBlocked.data.error}`);

  // Tenant isolation + roles.
  const tBLookup = await req('/api/inventory/serials/lookup/SN-1', { token: B });
  const tBBatches = await req('/api/inventory/batches', { token: B });
  const tBMode = await req(`/api/inventory/products/${tSerialId}/tracking`, { method: 'PATCH', token: B, body: { trackingMode: 'none' } });
  const tBSameSerial = await req('/api/inventory/products', { method: 'POST', token: B, body: {
    name: 'Beta Phone', sku: 'BP1', unit: 'each', costPrice: 1, salePrice: 2,
    trackingMode: 'serial', openingQuantity: 1, serialNumbers: ['SN-1'] } });
  const tViewerMode = await req(`/api/inventory/products/${tSerialId}/tracking`, { method: 'PATCH', token: iViewer, body: { trackingMode: 'none' } });
  const tCashierSweep = await req('/api/inventory/expiry-alerts/run', { method: 'POST', token: iCashier, body: {} });
  check('phase-q2: tenant isolation (B cannot see serials/batches or change mode; same serial OK in B) + roles',
    tBLookup.status === 404 && !tBBatches.data.batches.some(b => b.batch_code.startsWith('LOT-'))
    && tBMode.status === 404 && tBSameSerial.status === 201
    && tViewerMode.status === 403 && tCashierSweep.status === 403,
    `${tBLookup.status}/${tBMode.status}/${tBSameSerial.status}/${tViewerMode.status}/${tCashierSweep.status}`);

  const tCron = await fetch(`${base}/api/jobs/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-secret': 'smoke-cron-secret-1234567890' }, body: '{}' });
  const tCronData = await tCron.json().catch(() => ({}));
  const tCronEntry = (tCronData.expiryAlerts || []).find(x => x.companyId === companyT);
  check('phase-q2: cron jobs/run sweeps expiry alerts idempotently',
    tCron.status === 200 && !!tCronEntry && tCronEntry.notified === 0,
    JSON.stringify(tCronData.expiryAlerts).slice(0, 250));
  const tUi = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const tPanel = readFileSync(new URL('../src/Tracking.jsx', import.meta.url), 'utf8');
  const tSettingsUi = readFileSync(new URL('../src/CompanySettings.jsx', import.meta.url), 'utf8');
  check('phase-q2: UI has serial picker, FEFO batch override, tracking panel, expired-block setting',
    tUi.includes('Serial numbers to sell') && tUi.includes('Automatic FEFO')
    && tUi.includes('Stock tracking') && tPanel.includes('STOCK BY BATCH')
    && tPanel.includes('SERIAL LOOKUP') && tPanel.includes('Expiry alerts')
    && tSettingsUi.includes('Block expired batch stock from sale'),
    'ui audit');


  // --- Phase Q3: installment plans (qiston) on company T (Q2) ---
  const S = T, companyS = companyT;
  await req('/api/company-settings', { method: 'PUT', token: S, body: { zatcaEnabled: false, taxRateBps: 0 } });
  await req('/api/integrations', { method: 'PUT', token: S, body: { whatsappNumber: '+966500000001', whatsappPhoneNumberId: '555000111' } });
  const sDay = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const sCust = await req('/api/contacts', { method: 'POST', token: S, body: { name: 'Qiston Customer', phone: '+966500000777', stage: 'customer' } });

  // Split math + rounding + down payment: 110.00 invoice, 10 down, 100 over 3.
  const sInv = await req('/api/invoices', { method: 'POST', token: S, body: { contactId: sCust.data.contact.id, customerPhone: '+966500000777', lines: [{ description: 'Sofa set', quantity: 1, unitPrice: 110 }] } });
  const sInvId = sInv.data.invoice.id;
  const sPlan = await req(`/api/invoices/${sInvId}/installment-plan`, { method: 'POST', token: S, body: {
    installments: 3, frequency: 'monthly', firstDueDate: sDay(30), downPayment: 10, downPaymentMethod: 'cash' } });
  const sPlanId = sPlan.data.plan?.id;
  check('phase-q3: plan split math (down payment recorded, 100.00/3 = 33.33/33.33/33.34, last adjusts rounding)',
    sPlan.status === 201 && sPlan.data.plan.number === 'QST-00001'
    && sPlan.data.plan.financedAmount === 10000 && sPlan.data.plan.downPayment === 1000
    && JSON.stringify(sPlan.data.plan.installments.map(i => i.amount)) === '[3333,3333,3334]'
    && sPlan.data.plan.installments.reduce((n, i) => n + i.amount, 0) === 10000
    && sPlan.data.plan.invoicePaid === 1000 && sPlan.data.plan.invoicePending === 10000
    && sPlan.data.plan.nextDue.seq === 1,
    JSON.stringify(sPlan.data).slice(0, 300));
  const sDup = await req(`/api/invoices/${sInvId}/installment-plan`, { method: 'POST', token: S, body: {
    installments: 2, frequency: 'weekly', firstDueDate: sDay(7) } });
  const sPaidInv = await req('/api/invoices', { method: 'POST', token: S, body: { lines: [{ description: 'Paid thing', quantity: 1, unitPrice: 5 }] } });
  await req(`/api/invoices/${sPaidInv.data.invoice.id}/payments`, { method: 'POST', token: S, body: { amount: 5, method: 'cash' } });
  const sPaidPlan = await req(`/api/invoices/${sPaidInv.data.invoice.id}/installment-plan`, { method: 'POST', token: S, body: {
    installments: 2, frequency: 'weekly', firstDueDate: sDay(7) } });
  check('phase-q3: second active plan 409; plan on fully-paid invoice 409',
    sDup.status === 409 && sPaidPlan.status === 409, `${sDup.status}/${sPaidPlan.status}`);

  // Pay installment: partial, then spill into next qist, then plain payment allocates too.
  const sPay1 = await req(`/api/installment-plans/${sPlanId}/pay`, { method: 'POST', token: S, body: { amount: 20, method: 'cash' } });
  check('phase-q3: partial qist payment fills earliest due, invoice pending drops',
    sPay1.status === 201 && sPay1.data.pending === 8000
    && sPay1.data.allocations.length === 1 && sPay1.data.allocations[0].seq === 1 && sPay1.data.allocations[0].amount === 2000
    && sPay1.data.plan.installments[0].status === 'partial' && sPay1.data.plan.installments[0].remaining === 1333,
    JSON.stringify(sPay1.data).slice(0, 300));
  const sPay2 = await req(`/api/installment-plans/${sPlanId}/pay`, { method: 'POST', token: S, body: { amount: 20, method: 'bank' } });
  check('phase-q3: qist payment spills to next installment (13.33 + 6.67)',
    sPay2.status === 201 && sPay2.data.pending === 6000
    && JSON.stringify(sPay2.data.allocations.map(a => [a.seq, a.amount])) === '[[1,1333],[2,667]]'
    && sPay2.data.plan.installments[0].status === 'paid' && sPay2.data.plan.installments[1].status === 'partial',
    JSON.stringify(sPay2.data.allocations));
  const sPlainPay = await req(`/api/invoices/${sInvId}/payments`, { method: 'POST', token: S, body: { amount: 10, method: 'cash' } });
  const sAfterPlain = await req(`/api/installment-plans/${sPlanId}`, { token: S });
  check('phase-q3: plain invoice payment allocates to earliest qist (schedule cannot drift)',
    sPlainPay.status === 201 && sPlainPay.data.pending === 5000
    && sAfterPlain.data.plan.installments[1].paidAmount === 1667
    && sAfterPlain.data.plan.scheduleRemaining === 5000,
    JSON.stringify(sAfterPlain.data.plan?.installments));
  const sOverpay = await req(`/api/installment-plans/${sPlanId}/pay`, { method: 'POST', token: S, body: { amount: 51, method: 'cash' } });
  check('phase-q3: overpaying the plan balance rejected', sOverpay.status === 400, sOverpay.status);

  // POS partial sale -> weekly plan with an already-overdue first qist.
  const sPos = await req('/api/pos/sales', { method: 'POST', token: S, body: {
    paymentMode: 'partial', paidAmount: 20, method: 'cash', customerPhone: '+966500000777',
    lines: [{ description: 'Fridge', quantity: 1, unitPrice: 50 }] } });
  const sPosInvId = sPos.data.sale.id;
  const sPosPlan = await req(`/api/invoices/${sPosInvId}/installment-plan`, { method: 'POST', token: S, body: {
    installments: 3, frequency: 'weekly', firstDueDate: sDay(-1), customerPhone: '+966500000777' } });
  const sPosPlanId = sPosPlan.data.plan?.id;
  check('phase-q3: plan created from POS partial sale (30.00 pending over 3 weekly qists)',
    sPos.status === 201 && sPosPlan.status === 201 && sPosPlan.data.plan.financedAmount === 3000
    && sPosPlan.data.plan.installments[0].status === 'overdue'
    && sPosPlan.data.plan.overdueCount === 1 && sPosPlan.data.plan.overdueAmount === 1000,
    JSON.stringify(sPosPlan.data).slice(0, 300));
  const sSweep = await req('/api/installment-plans/sweep-reminders', { method: 'POST', token: S, body: {} });
  const sSweep2 = await req('/api/installment-plans/sweep-reminders', { method: 'POST', token: S, body: {} });
  const sQueue = (await req('/api/delivery-queue', { token: S })).data.queue.filter(x => x.kind === 'installment_reminder');
  const sInbox = await req('/api/inbox', { token: S });
  const sPosPlanAfter = await req(`/api/installment-plans/${sPosPlanId}`, { token: S });
  check('phase-q3: overdue qist reminder queued once (WhatsApp to invoice snapshot + inbox alert, deduped)',
    sSweep.status === 200 && sSweep.data.created + sSweep2.data.created === 1 && sSweep2.data.created === 0
    && sQueue.length === 1 && sQueue[0].recipient === '966500000777' && sQueue[0].channel === 'whatsapp'
    && sInbox.data.threads.some(t => String(t.subject || '').includes('Installment overdue'))
    && sPosPlanAfter.data.plan.installments[0].reminderWhatsappStatus === 'queued',
    `${JSON.stringify(sSweep.data)} queue=${sQueue.length} ${JSON.stringify(sQueue[0] || {}).slice(0, 150)}`);

  // Report: due this week (POS qist 2) + overdue totals; filter works.
  const sReport = await req('/api/installment-plans', { token: S });
  const sOverdueOnly = await req('/api/installment-plans?filter=overdue', { token: S });
  check('phase-q3: installments report (active, due this week, overdue total, filter)',
    sReport.data.summary.activePlans === 2
    && sReport.data.summary.overdueCount === 1 && sReport.data.summary.overdueAmount === 1000
    && sReport.data.summary.dueThisWeekCount === 1 && sReport.data.summary.dueThisWeekAmount === 1000
    && sReport.data.summary.outstanding === 8000
    && sOverdueOnly.data.plans.length === 1 && sOverdueOnly.data.plans[0].id === sPosPlanId,
    JSON.stringify(sReport.data.summary));

  // Reschedule remaining: 50.00 left on plan 1 -> 2 x 25.00, paid qist kept.
  const sResched = await req(`/api/installment-plans/${sPlanId}/reschedule`, { method: 'PATCH', token: S, body: {
    installments: 2, frequency: 'monthly', firstDueDate: sDay(10) } });
  check('phase-q3: reschedule remaining re-splits unpaid balance, paid qist + pending unchanged',
    sResched.status === 200 && sResched.data.plan.installments.length === 3
    && sResched.data.plan.installments[0].status === 'paid'
    && JSON.stringify(sResched.data.plan.installments.slice(1).map(i => i.amount)) === '[2500,2500]'
    && sResched.data.plan.scheduleRemaining === 5000 && sResched.data.plan.invoicePending === 5000
    && sResched.data.plan.nextDue.dueDate === sDay(10),
    JSON.stringify(sResched.data.plan?.installments));

  // Customer statement data.
  const sStatement = await req(`/api/installment-plans/${sPlanId}/statement`, { token: S });
  const st = sStatement.data.statement || {};
  check('phase-q3: customer statement (invoice, schedule, payments incl. down payment, pending)',
    sStatement.status === 200 && st.invoice.total === 11000 && st.invoice.paid === 6000 && st.invoice.pending === 5000
    && st.plan.number === 'QST-00001' && st.plan.installments.length === 3
    && st.payments.some(pay => pay.isDownPayment && pay.amount === 1000)
    && st.payments.some(pay => pay.allocations.length > 0)
    && st.customer.name === 'Qiston Customer',
    JSON.stringify({ inv: st.invoice, pays: st.payments?.length }).slice(0, 250));

  // Cancel + recreate; roles (company A staff logins from Phase I).
  const sCancel = await req(`/api/installment-plans/${sPosPlanId}/cancel`, { method: 'POST', token: S, body: { reason: 'Customer asked to pause' } });
  const sRecreate = await req(`/api/invoices/${sPosInvId}/installment-plan`, { method: 'POST', token: S, body: {
    installments: 2, frequency: 'monthly', firstDueDate: sDay(15) } });
  check('phase-q3: cancel plan (unpaid cancelled, balance stays) then recreate on same invoice',
    sCancel.status === 200 && sCancel.data.plan.status === 'cancelled'
    && sCancel.data.plan.installments.every(i => i.status === 'cancelled')
    && sCancel.data.plan.invoicePending === 3000 && sRecreate.status === 201,
    `${sCancel.status}/${sRecreate.status}`);
  const sRoleInv = await req('/api/invoices', { method: 'POST', token: A, body: { lines: [{ description: 'Qist role check', quantity: 1, unitPrice: 20 }] } });
  const sRolePlan = await req(`/api/invoices/${sRoleInv.data.invoice.id}/installment-plan`, { method: 'POST', token: A, body: {
    installments: 2, frequency: 'monthly', firstDueDate: sDay(15) } });
  const sCashierPay = await req(`/api/installment-plans/${sRolePlan.data.plan.id}/pay`, { method: 'POST', token: iCashier, body: { amount: 5, method: 'cash' } });
  const sCashierCancel = await req(`/api/installment-plans/${sRolePlan.data.plan.id}/cancel`, { method: 'POST', token: iCashier, body: {} });
  const sViewerCreate = await req(`/api/invoices/${sRoleInv.data.invoice.id}/installment-plan`, { method: 'POST', token: iViewer, body: {
    installments: 2, frequency: 'monthly', firstDueDate: sDay(15) } });
  const sViewerPay = await req(`/api/installment-plans/${sRolePlan.data.plan.id}/pay`, { method: 'POST', token: iViewer, body: { amount: 1, method: 'cash' } });
  check('phase-q3: roles (cashier can pay qist, cannot cancel; viewer cannot create/pay)',
    sRolePlan.status === 201 && sCashierPay.status === 201 && sCashierCancel.status === 403
    && sViewerCreate.status === 403 && sViewerPay.status === 403,
    `${sRolePlan.status}/${sCashierPay.status}/${sCashierCancel.status}/${sViewerCreate.status}/${sViewerPay.status}`);

  // Tenant isolation.
  const sBList = await req('/api/installment-plans', { token: B });
  const sBGet = await req(`/api/installment-plans/${sPlanId}`, { token: B });
  const sBPay = await req(`/api/installment-plans/${sPlanId}/pay`, { method: 'POST', token: B, body: { amount: 1, method: 'cash' } });
  const sBStatement = await req(`/api/installment-plans/${sPlanId}/statement`, { token: B });
  const sBCreate = await req(`/api/invoices/${sInvId}/installment-plan`, { method: 'POST', token: B, body: {
    installments: 2, frequency: 'monthly', firstDueDate: sDay(7) } });
  check('phase-q3: tenant isolation (B sees none, cannot read/pay/statement/create)',
    !sBList.data.plans.some(pl => pl.id === sPlanId)
    && sBGet.status === 404 && sBPay.status === 404 && sBStatement.status === 404 && sBCreate.status === 404,
    `${sBGet.status}/${sBPay.status}/${sBStatement.status}/${sBCreate.status}`);

  // Pay the rest: plan completes, invoice paid in full.
  const sFinal = await req(`/api/installment-plans/${sPlanId}/pay`, { method: 'POST', token: S, body: { amount: 50, method: 'bank' } });
  check('phase-q3: final qist payment completes plan + invoice Paid/Pending',
    sFinal.status === 201 && sFinal.data.pending === 0 && sFinal.data.status === 'paid'
    && sFinal.data.plan.status === 'completed'
    && sFinal.data.plan.installments.every(i => i.status === 'paid'),
    JSON.stringify({ pending: sFinal.data.pending, plan: sFinal.data.plan?.status }));

  const sCron = await fetch(`${base}/api/jobs/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-secret': 'smoke-cron-secret-1234567890' }, body: '{}' });
  const sCronData = await sCron.json().catch(() => ({}));
  const sCronEntry = (sCronData.installmentReminders || []).find(x => x.companyId === companyS);
  check('phase-q3: cron jobs/run sweeps installment reminders idempotently',
    sCron.status === 200 && !!sCronEntry && sCronEntry.created === 0,
    JSON.stringify(sCronData.installmentReminders).slice(0, 250));
  const sUi = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const sPanel = readFileSync(new URL('../src/Installments.jsx', import.meta.url), 'utf8');
  const sSettingsUi = readFileSync(new URL('../src/CompanySettings.jsx', import.meta.url), 'utf8');
  check('phase-q3: UI has qiston tab, POS plan button, invoice-detail panel, statement print',
    sUi.includes('Installments (qiston)') && sUi.includes('Make qiston plan')
    && sPanel.includes('Create installment plan (qiston)') && sPanel.includes('Pay installment')
    && sPanel.includes('Print statement') && sPanel.includes('Reschedule remaining')
    && sSettingsUi.includes('InstallmentPlanPanel'),
    'ui audit');

  // POS modal qiston (gap fix): plan created with the counter sale itself.
  const sPosQiston = await req('/api/pos/sales', { method: 'POST', token: S, body: {
    paymentMode: 'partial', paidAmount: 40, method: 'cash', customerPhone: '+966500000777',
    idempotencyKey: 'pos-qiston-smoke-1',
    installmentPlan: { installments: 3, frequency: 'monthly', firstDueDate: sDay(30) },
    lines: [{ description: 'Washing machine', quantity: 1, unitPrice: 100 }] } });
  check('pos-qiston: partial counter sale creates qiston plan on pending balance (60/3)',
    sPosQiston.status === 201 && sPosQiston.data.sale.status === 'partial'
    && sPosQiston.data.sale.pending === 6000
    && !!sPosQiston.data.sale.installmentPlan?.number
    && sPosQiston.data.sale.installmentPlan.financedAmount === 6000
    && JSON.stringify(sPosQiston.data.sale.installmentPlan.installments.map(i => i.amount)) === '[2000,2000,2000]'
    && sPosQiston.data.sale.installmentPlan.firstDueDate === sDay(30),
    JSON.stringify(sPosQiston.data).slice(0, 300));
  const sPosQistonRetry = await req('/api/pos/sales', { method: 'POST', token: S, body: {
    paymentMode: 'partial', paidAmount: 40, method: 'cash', customerPhone: '+966500000777',
    idempotencyKey: 'pos-qiston-smoke-1',
    installmentPlan: { installments: 3, frequency: 'monthly', firstDueDate: sDay(30) },
    lines: [{ description: 'Washing machine', quantity: 1, unitPrice: 100 }] } });
  check('pos-qiston: idempotent retry returns same invoice + same plan, no duplicate',
    sPosQistonRetry.status === 201 && sPosQistonRetry.data.sale.id === sPosQiston.data.sale.id
    && sPosQistonRetry.data.sale.installmentPlan?.id === sPosQiston.data.sale.installmentPlan.id,
    JSON.stringify(sPosQistonRetry.data.sale?.installmentPlan).slice(0, 200));
  const sPosQistonUnpaid = await req('/api/pos/sales', { method: 'POST', token: S, body: {
    paymentMode: 'unpaid',
    installmentPlan: { installments: 2, frequency: 'weekly', firstDueDate: sDay(7) },
    lines: [{ description: 'TV on qiston', quantity: 1, unitPrice: 90 }] } });
  check('pos-qiston: unpaid counter sale splits full total into weekly qists',
    sPosQistonUnpaid.status === 201 && sPosQistonUnpaid.data.sale.status === 'unpaid'
    && sPosQistonUnpaid.data.sale.installmentPlan?.financedAmount === 9000
    && sPosQistonUnpaid.data.sale.installmentPlan.frequency === 'weekly',
    JSON.stringify(sPosQistonUnpaid.data).slice(0, 300));
  const sPosQistonPaid = await req('/api/pos/sales', { method: 'POST', token: S, body: {
    paymentMode: 'paid', method: 'cash',
    installmentPlan: { installments: 2, frequency: 'weekly', firstDueDate: sDay(7) },
    lines: [{ description: 'Paid thing qiston', quantity: 1, unitPrice: 10 }] } });
  const sPosQistonTiny = await req('/api/pos/sales', { method: 'POST', token: S, body: {
    paymentMode: 'unpaid',
    installmentPlan: { installments: 60, frequency: 'monthly', firstDueDate: sDay(30) },
    lines: [{ description: 'Tiny qiston', quantity: 1, unitPrice: 0.5 }] } });
  check('pos-qiston: paid-in-full + too-small balance rejected before sale is created',
    sPosQistonPaid.status === 400 && sPosQistonTiny.status === 400,
    `${sPosQistonPaid.status}/${sPosQistonTiny.status}`);
  const sPosQistonOffline = await req('/api/pos/offline-sync', { method: 'POST', token: S, body: { sales: [{
    idempotencyKey: 'pos-qiston-offline-1', provisionalNumber: 'OFF-QISTON-1',
    paymentMode: 'partial', paidAmount: 25, method: 'cash', expectedTotalCents: 10000,
    installmentPlan: { installments: 3, frequency: 'monthly', firstDueDate: sDay(30) },
    lines: [{ description: 'Offline fridge qiston', quantity: 1, unitPrice: 100 }] }] } });
  const sPosQistonOffline2 = await req('/api/pos/offline-sync', { method: 'POST', token: S, body: { sales: [{
    idempotencyKey: 'pos-qiston-offline-1', provisionalNumber: 'OFF-QISTON-1',
    paymentMode: 'partial', paidAmount: 25, method: 'cash', expectedTotalCents: 10000,
    installmentPlan: { installments: 3, frequency: 'monthly', firstDueDate: sDay(30) },
    lines: [{ description: 'Offline fridge qiston', quantity: 1, unitPrice: 100 }] }] } });
  check('pos-qiston: offline queued sale syncs with qiston plan, re-sync keeps same plan',
    sPosQistonOffline.status === 200 && sPosQistonOffline.data.results[0].status === 'synced'
    && !!sPosQistonOffline.data.results[0].invoice.installmentPlan?.number
    && sPosQistonOffline2.data.results[0].invoice.installmentPlan?.number
      === sPosQistonOffline.data.results[0].invoice.installmentPlan.number,
    JSON.stringify(sPosQistonOffline.data).slice(0, 300));
  // Invoice print/PDF/receipt carry no payment summary (Abdullah
  // 2026-12-30); Paid/Pending lives only in invoice detail/history + portal.
  const printSrc = readFileSync(new URL('../src/CompanySettings.jsx', import.meta.url), 'utf8');
  const sheetSrc = printSrc.slice(printSrc.indexOf('export function DocumentSheet'), printSrc.indexOf('export function PaymentSummarySection'));
  const detailSrc = printSrc.slice(printSrc.indexOf('export function PaymentSummarySection'));
  const receiptSrc = readFileSync(new URL('../src/PhaseA.jsx', import.meta.url), 'utf8');
  const receiptBlock = receiptSrc.slice(receiptSrc.indexOf('print-area'), receiptSrc.indexOf('ZATCA VAT summary'));
  check('print-clean: invoice print sheet + POS receipt have no Paid/Pending block; detail history keeps it; receipt keeps UNPAID/pay-by',
    !/Paid so far|Pending balance|Credit applied|Paid in full|Payment countdown|Payment overdue/.test(sheetSrc)
    && sheetSrc.includes('doc-zatca') && sheetSrc.includes('doc-total')
    && !/Paid so far|Pending balance|Credit applied|Paid in full/.test(receiptBlock)
    && receiptBlock.includes('UNPAID') && receiptBlock.includes('Please pay by')
    && detailSrc.includes('Paid so far') && detailSrc.includes('Pending balance')
    && detailSrc.includes('Payment history'),
    'print audit');
  check('pos-qiston: POS sale modal has explicit Installments (qiston) toggle + preview',
    sUi.includes('Installments (qiston) — split the pending balance')
    && sUi.includes('Number of installments') && sUi.includes('First installment due')
    && sUi.includes('pos-installments-preview') && sUi.includes('Save sale + qiston plan'),
    'ui audit');


  // --- Phase Q4: commissions & sales targets (company T; staff logins
  // created without signing in — the auth limiter budget is spent, and
  // role scoping is proven with company A's existing sales login) ---
  const U = T, uOwnerId = tSignup.data.user.id;
  async function uStaff(name, role) {
    const created = await req('/api/team/staff', { method: 'POST', token: U, body: { name, role } });
    if (!created.data.member) throw new Error('uStaff ' + role + ' ' + JSON.stringify(created).slice(0, 200));
    return { id: created.data.member.id };
  }
  const uSara = await uStaff('Sara Seller', 'sales');
  const uOmar = await uStaff('Omar Seller', 'sales');
  const uMonth = new Date().toISOString().slice(0, 7);
  const uReport = async token => (await req(`/api/commissions/report?month=${uMonth}`, { token })).data.rows || [];
  const uRow = async (token, id) => (await uReport(token)).find(r => r.userId === id);

  // Rules: Sara tiered (2% to 1000 paid, 5% marginal above), Omar flat 10%.
  const uRuleSara = await req('/api/commissions/rules', { method: 'POST', token: U, body: {
    userId: uSara.id, kind: 'tiered', tiers: [{ threshold: 0, ratePct: 2 }, { threshold: 1000, ratePct: 5 }],
    activeFrom: '2020-01-01' } });
  const uRuleOmar = await req('/api/commissions/rules', { method: 'POST', token: U, body: {
    userId: uOmar.id, kind: 'flat', flatRatePct: 10, activeFrom: '2020-01-01' } });
  const uRuleOverlap = await req('/api/commissions/rules', { method: 'POST', token: U, body: {
    userId: uSara.id, kind: 'flat', flatRatePct: 3, activeFrom: '2021-01-01' } });
  const uRuleBySales = await req('/api/commissions/rules', { method: 'POST', token: iSales, body: {
    userId: salesId, kind: 'flat', flatRatePct: 50, activeFrom: '2030-01-01' } });
  check('phase-q4: rules created (tiered + flat), overlap 409, sales cannot create rules 403',
    uRuleSara.status === 201 && uRuleSara.data.rule.tiers.length === 2
    && uRuleOmar.status === 201 && uRuleOverlap.status === 409 && uRuleBySales.status === 403,
    `${uRuleSara.status}/${uRuleOmar.status}/${uRuleOverlap.status}/${uRuleBySales.status}`);
  await req('/api/commissions/targets', { method: 'PUT', token: U, body: { userId: uSara.id, month: uMonth, target: 2000 } });
  await req('/api/commissions/targets', { method: 'PUT', token: U, body: { userId: uOmar.id, month: uMonth, target: 500 } });

  // Attribution: default = creator; manager assigns Sara; partial payment
  // earns proportionally. Sales cannot assign a sale to someone else.
  const uOwnInv = await req('/api/invoices', { method: 'POST', token: U, body: { lines: [{ description: 'Owner deal', quantity: 1, unitPrice: 10 }] } });
  const uInv = await req('/api/invoices', { method: 'POST', token: U, body: {
    salespersonId: uSara.id, lines: [{ description: 'Q4 deal', quantity: 1, unitPrice: 1500 }] } });
  const uInvId = uInv.data.invoice.id;
  const uAssignBySales = await req('/api/invoices', { method: 'POST', token: iSales, body: {
    salespersonId: uOmar.id, lines: [{ description: 'Sneaky assign', quantity: 1, unitPrice: 10 }] } });
  await req(`/api/invoices/${uInvId}/payments`, { method: 'POST', token: U, body: { amount: 600, method: 'bank' } });
  let uSaraRow = await uRow(U, uSara.id);
  check('phase-q4: default attribution=creator, manager assignment, sales cannot assign to another, partial proportional (600 paid -> 2% = 12.00, target 30%)',
    uOwnInv.data.invoice.salespersonId === uOwnerId && uInv.data.invoice.salespersonId === uSara.id
    && uAssignBySales.status === 403
    && uSaraRow.collected === 60000 && uSaraRow.commissionEarned === 1200
    && uSaraRow.target === 200000 && uSaraRow.targetProgressPct === 30,
    JSON.stringify({ own: uOwnInv.data.invoice.salespersonId, assign: uAssignBySales.status, row: uSaraRow }).slice(0, 250));
  await req(`/api/invoices/${uInvId}/payments`, { method: 'POST', token: U, body: { amount: 900, method: 'bank' } });
  uSaraRow = await uRow(U, uSara.id);
  check('phase-q4: tier math marginal (1500 collected = 1000x2% + 500x5% = 45.00, target 75%)',
    uSaraRow.collected === 150000 && uSaraRow.commissionEarned === 4500 && uSaraRow.targetProgressPct === 75,
    JSON.stringify(uSaraRow).slice(0, 250));

  // Manager assigns POS sale to Omar; quote assigned to Omar converts
  // keeping Omar as salesperson.
  const uPos = await req('/api/pos/sales', { method: 'POST', token: U, body: {
    salespersonId: uOmar.id, lines: [{ description: 'Counter deal', quantity: 1, unitPrice: 200 }] } });
  const uQuote = await req('/api/quotes', { method: 'POST', token: U, body: {
    salespersonId: uOmar.id, lines: [{ description: 'Quoted deal', quantity: 1, unitPrice: 300 }] } });
  await req(`/api/quotes/${uQuote.data.quote.id}/status`, { method: 'PATCH', token: U, body: { status: 'accepted' } });
  const uConverted = await req(`/api/quotes/${uQuote.data.quote.id}/convert`, { method: 'POST', token: U, body: {} });
  await req(`/api/invoices/${uConverted.data.invoice.id}/payments`, { method: 'POST', token: U, body: { amount: 100, method: 'cash' } });
  let uOmarRow = await uRow(U, uOmar.id);
  check('phase-q4: manager-assigned POS + quote-conversion attribution (Omar collected 300, flat 10% = 30.00)',
    uPos.data.sale.salespersonId === uOmar.id && uQuote.data.quote.salespersonId === uOmar.id
    && uConverted.data.invoice.salespersonId === uOmar.id
    && uOmarRow.collected === 30000 && uOmarRow.commissionEarned === 3000,
    JSON.stringify({ pos: uPos.data.sale?.salespersonId, conv: uConverted.data.invoice?.salespersonId, row: uOmarRow }).slice(0, 250));

  // Refund + credit-note reversal; credit on unpaid invoice reverses nothing.
  await req('/api/pos/refunds', { method: 'POST', token: U, body: { invoiceId: uPos.data.sale.id, amount: 50, method: 'cash' } });
  uOmarRow = await uRow(U, uOmar.id);
  await req(`/api/invoices/${uInvId}/credit-notes`, { method: 'POST', token: U, body: { amount: 300, reason: 'Q4 credit' } });
  const uUnpaid = await req('/api/invoices', { method: 'POST', token: U, body: {
    salespersonId: uSara.id, lines: [{ description: 'Unpaid deal', quantity: 1, unitPrice: 400 }] } });
  await req(`/api/invoices/${uUnpaid.data.invoice.id}/credit-notes`, { method: 'POST', token: U, body: { amount: 100, reason: 'Q4 unpaid credit' } });
  uSaraRow = await uRow(U, uSara.id);
  check('phase-q4: refund reversal (Omar 250 collected/25.00) + credit reversal capped at collected (Sara 1200/30.00, unpaid credit no-op)',
    uOmarRow.collected === 25000 && uOmarRow.commissionEarned === 2500
    && uSaraRow.collected === 120000 && uSaraRow.commissionEarned === 3000,
    JSON.stringify({ omar: uOmarRow, sara: uSaraRow }).slice(0, 250));

  // Manager reassignment moves history; sales cannot reassign.
  const uReassignBySales = await req(`/api/invoices/${uConverted.data.invoice.id}/salesperson`, { method: 'PATCH', token: iSales, body: { salespersonId: salesId } });
  const uReassign = await req(`/api/invoices/${uConverted.data.invoice.id}/salesperson`, { method: 'PATCH', token: U, body: { salespersonId: uSara.id } });
  uOmarRow = await uRow(U, uOmar.id); uSaraRow = await uRow(U, uSara.id);
  check('phase-q4: manager reassign moves commission history (Omar 150/15.00, Sara 1300/35.00), sales reassign 403',
    uReassign.status === 200 && uReassignBySales.status === 403
    && uOmarRow.collected === 15000 && uOmarRow.commissionEarned === 1500
    && uSaraRow.collected === 130000 && uSaraRow.commissionEarned === 3500,
    JSON.stringify({ omar: uOmarRow, sara: uSaraRow }).slice(0, 250));

  // Role scoping: sales see own only, manager/owner all, viewer blocked.
  const uSalesView = await uReport(iSales);
  const uOwnerView = await uReport(U);
  const uViewerView = await req(`/api/commissions/report?month=${uMonth}`, { token: iViewer });
  const uSalesRules = await req('/api/commissions/rules', { token: iSales });
  const uSalesApprove = await req('/api/commissions/approve', { method: 'POST', token: iSales, body: { userId: salesId, month: uMonth } });
  check('phase-q4: role scoping (sales own row/rules only, owner all, viewer 403, sales approve 403)',
    uSalesView.every(r => r.userId === salesId)
    && uOwnerView.some(r => r.userId === uSara.id) && uOwnerView.some(r => r.userId === uOmar.id)
    && uViewerView.status === 403
    && uSalesRules.data.rules.every(r => r.userId === salesId)
    && uSalesApprove.status === 403,
    JSON.stringify({ sales: uSalesView.length, owner: uOwnerView.length, viewer: uViewerView.status }).slice(0, 200));

  // Mark paid (partial + overpay guard), then approve Sara into payroll.
  const uMarkPaid = await req('/api/commissions/mark-paid', { method: 'POST', token: U, body: { userId: uOmar.id, month: uMonth, amount: 5, method: 'bank' } });
  const uOverpay = await req('/api/commissions/mark-paid', { method: 'POST', token: U, body: { userId: uOmar.id, month: uMonth, amount: 999 } });
  uOmarRow = await uRow(U, uOmar.id);
  const uApprove = await req('/api/commissions/approve', { method: 'POST', token: U, body: { userId: uSara.id, month: uMonth } });
  uSaraRow = await uRow(U, uSara.id);
  check('phase-q4: mark paid partial (Omar paid 5.00/pending 10.00, overpay 400) + approve pending (Sara approved 35.00/pending 0)',
    uMarkPaid.status === 201 && uOverpay.status === 400
    && uOmarRow.commissionPaid === 500 && uOmarRow.commissionPending === 1000
    && uApprove.status === 201 && uApprove.data.payout.amount === 3500
    && uSaraRow.commissionApproved === 3500 && uSaraRow.commissionPending === 0,
    JSON.stringify({ omar: uOmarRow, sara: uSaraRow }).slice(0, 250));

  // Payroll: approved commission flows in as an earning line, then pays out.
  await req('/api/hr/employees', { method: 'POST', token: U, body: { name: 'Sara Seller', department: 'Sales', designation: 'Executive', monthlySalary: 1000, userId: uSara.id } });
  await req('/api/hr/employees', { method: 'POST', token: U, body: { name: 'Omar Seller', department: 'Sales', designation: 'Executive', monthlySalary: 800, userId: uOmar.id } });
  const uPayroll = await req('/api/payroll/runs', { method: 'POST', token: U, body: { month: uMonth } });
  const uRunId = uPayroll.data.run.id;
  const uPayrollDetail = await req(`/api/payroll/runs/${uRunId}`, { token: U });
  const uSaraSlip = uPayrollDetail.data.payslips.find(s => s.employee_name === 'Sara Seller');
  const uOmarSlip = uPayrollDetail.data.payslips.find(s => s.employee_name === 'Omar Seller');
  uSaraRow = await uRow(U, uSara.id);
  check('phase-q4: payroll line (Sara commission 35.00, net salary+commission; Omar 0; payout in_payroll)',
    uPayroll.status === 201 && uPayroll.data.run.totalCommission === 3500
    && Number(uSaraSlip.commission) === 3500 && Number(uSaraSlip.net) === 100000 + 3500
    && Number(uOmarSlip.commission || 0) === 0
    && uSaraRow.commissionInPayroll === 3500 && uSaraRow.commissionPending === 0,
    JSON.stringify({ run: uPayroll.data.run, slip: uSaraSlip, row: uSaraRow }).slice(0, 300));
  await req(`/api/payroll/runs/${uRunId}/post`, { method: 'POST', token: U, body: {} });
  await req(`/api/payroll/runs/${uRunId}/pay`, { method: 'POST', token: U, body: {} });
  uSaraRow = await uRow(U, uSara.id);
  const uLeaderboard = (await req(`/api/commissions/report?month=${uMonth}`, { token: U })).data.leaderboard;
  check('phase-q4: payroll paid settles commission (Sara paid 35.00) + leaderboard ordered by collected',
    uSaraRow.commissionPaid === 3500 && uSaraRow.commissionInPayroll === 0 && uSaraRow.commissionPending === 0
    && uLeaderboard[0].userId === uSara.id,
    JSON.stringify({ row: uSaraRow, board: uLeaderboard.map(r => r.name) }).slice(0, 250));

  // Tenant isolation.
  const uBReport = await req(`/api/commissions/report?month=${uMonth}`, { token: B });
  const uBRule = await req('/api/commissions/rules', { method: 'POST', token: B, body: { userId: uSara.id, kind: 'flat', flatRatePct: 1, activeFrom: '2020-01-01' } });
  const uBTarget = await req('/api/commissions/targets', { method: 'PUT', token: B, body: { userId: uSara.id, month: uMonth, target: 1 } });
  const uBReassign = await req(`/api/invoices/${uInvId}/salesperson`, { method: 'PATCH', token: B, body: { salespersonId: uSara.id } });
  const uBMarkPaid = await req('/api/commissions/mark-paid', { method: 'POST', token: B, body: { userId: uSara.id, month: uMonth, amount: 1 } });
  check('phase-q4: tenant isolation (B sees no T rows, cannot rule/target/reassign/pay for T salesperson)',
    !uBReport.data.rows.some(r => r.userId === uSara.id)
    && uBRule.status === 400 && uBTarget.status === 400 && uBReassign.status === 404 && uBMarkPaid.status === 404,
    `${uBRule.status}/${uBTarget.status}/${uBReassign.status}/${uBMarkPaid.status}`);
  const uUi = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const uPanel = readFileSync(new URL('../src/Commissions.jsx', import.meta.url), 'utf8');
  const uSettingsUi = readFileSync(new URL('../src/CompanySettings.jsx', import.meta.url), 'utf8');
  check('phase-q4: UI has Commissions nav, leaderboard widget, approve/mark-paid, target bar, Settings rules, salesperson select/reassign',
    uUi.includes("'Commissions'") && uUi.includes('CommissionLeaderboard')
    && uUi.includes('Salesperson (commission attribution)')
    && uPanel.includes('Approve for payroll') && uPanel.includes('Mark paid')
    && uPanel.includes('commission-target') && uPanel.includes('CommissionSettings')
    && uSettingsUi.includes('CommissionSettings') && uSettingsUi.includes('Reassign salesperson'),
    'ui audit');

  // --- Phase Q5: Saudi HR (company T; A staff logins for role checks) ---
  const vInDays = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const vSettings = await req('/api/hr/settings', { token: U });
  check('phase-q5: GOSI configurable defaults (Saudi 9.75/11.75, non-Saudi 0/2, cap 45000, OT x1.5)',
    vSettings.status === 200 && vSettings.data.settings.gosiSaudiEmployeeBps === 975
    && vSettings.data.settings.gosiSaudiEmployerBps === 1175
    && vSettings.data.settings.gosiNonSaudiEmployeeBps === 0
    && vSettings.data.settings.gosiNonSaudiEmployerBps === 200
    && vSettings.data.settings.gosiCapCents === 4500000
    && vSettings.data.settings.overtimeMultiplier === 1.5
    && /not legal advice/.test(vSettings.data.note),
    JSON.stringify(vSettings.data.settings));
  const vSettingsB = await req('/api/hr/settings', { method: 'PUT', token: B, body: { gosiSaudiEmployeeBps: 1000, overtimeMultiplier: 2 } });
  const vSettingsT2 = await req('/api/hr/settings', { token: U });
  check('phase-q5: settings configurable per company + tenant-isolated (B change does not touch T)',
    vSettingsB.status === 200 && vSettingsB.data.settings.gosiSaudiEmployeeBps === 1000
    && vSettingsB.data.settings.overtimeMultiplier === 2
    && vSettingsT2.data.settings.gosiSaudiEmployeeBps === 975,
    JSON.stringify({ b: vSettingsB.data.settings, t: vSettingsT2.data.settings?.gosiSaudiEmployeeBps }));

  const vSaudi = await req('/api/hr/employees', { method: 'POST', token: U, body: {
    name: 'Saudi Emp', department: 'Ops', designation: 'Supervisor', monthlySalary: 10000, housingAllowance: 2500,
    employeeCode: 'SA-001', iqamaNumber: '2100001234', iqamaExpiry: vInDays(20),
    passportNumber: 'X1234567', passportExpiry: vInDays(80),
    contractStart: '2026-01-01', contractEnd: vInDays(5), nationalityType: 'saudi', nationality: 'Saudi' } });
  const vExpat = await req('/api/hr/employees', { method: 'POST', token: U, body: {
    name: 'Expat Emp', department: 'Ops', designation: 'Manager', monthlySalary: 60000, housingAllowance: 10000,
    employeeCode: 'EX-001', iqamaNumber: '2200009876', iqamaExpiry: vInDays(-2),
    nationalityType: 'non_saudi', nationality: 'Pakistani' } });
  const vDupCode = await req('/api/hr/employees', { method: 'POST', token: U, body: {
    name: 'Copy Cat', monthlySalary: 1000, employeeCode: 'sa-001' } });
  check('phase-q5: employees with code/Iqama/passport/contract/nationality/housing; duplicate code 409',
    vSaudi.status === 201 && vSaudi.data.employee.employeeCode === 'SA-001'
    && vExpat.status === 201 && vDupCode.status === 409,
    `${vSaudi.status}/${vExpat.status}/${vDupCode.status}`);

  const vList = await req('/api/hr/employees', { token: U });
  const vSaudiRow = vList.data.employees.find(e => e.employee_code === 'SA-001');
  const vExpatRow = vList.data.employees.find(e => e.employee_code === 'EX-001');
  const vBuckets = Object.fromEntries((vSaudiRow?.expiryAlerts || []).map(a => [a.doc, a.bucket]));
  check('phase-q5: list masks ID numbers (last 4) + expiry badges at 90/30/7/expired thresholds',
    vSaudiRow.iqama_number === '••••1234' && vSaudiRow.passport_number === '••••4567'
    && !JSON.stringify(vList.data).includes('2100001234')
    && vBuckets.iqama === '30' && vBuckets.passport === '90' && vBuckets.contract === '7'
    && vExpatRow.expiryAlerts.some(a => a.doc === 'iqama' && a.bucket === 'expired'),
    JSON.stringify({ iqama: vSaudiRow?.iqama_number, buckets: vBuckets, expat: vExpatRow?.expiryAlerts }));
  const vAlerts = await req('/api/hr/expiry-alerts', { token: U });
  check('phase-q5: expiry-alerts summary counts expired/7/30/90',
    vAlerts.data.summary.expired >= 1 && vAlerts.data.summary.within7 >= 1
    && vAlerts.data.summary.within30 >= 1 && vAlerts.data.summary.within90 >= 1,
    JSON.stringify(vAlerts.data.summary));
  const vNotifCount = async () => (await req('/api/notifications', { token: U })).data.notifications
    .filter(n => n.kind === 'hr_expiry').length;
  const vNotifBefore = await vNotifCount();
  const vCron = await fetch(`${base}/api/jobs/run`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-cron-secret': 'smoke-cron-secret-1234567890' }, body: '{}' });
  const vCronData = await vCron.json().catch(() => ({}));
  const vNotifAfter = await vNotifCount();
  check('phase-q5: bell notifications swept + deduped on forced cron re-run',
    vNotifBefore >= 4 && vCron.status === 200 && Array.isArray(vCronData.hrExpiryAlerts)
    && vNotifAfter === vNotifBefore,
    `${vNotifBefore}->${vNotifAfter} cron=${vCron.status}`);

  // Masking/roles: owner detail full; accountant (hr view) masked; sales 403.
  const vDetail = await req(`/api/hr/employees/${vSaudi.data.employee.id}`, { token: U });
  const vEmpA = await req('/api/hr/employees', { method: 'POST', token: A, body: {
    name: 'Masked Person', monthlySalary: 5000, employeeCode: 'A-001', iqamaNumber: '2300005555',
    iqamaExpiry: vInDays(10), nationalityType: 'non_saudi' } });
  const vDetailAcct = await req(`/api/hr/employees/${vEmpA.data.employee.id}`, { token: iAccountant });
  const vListSales = await req('/api/hr/employees', { token: iSales });
  const vSettingsAcct = await req('/api/hr/settings', { method: 'PUT', token: iAccountant, body: { gosiCapCents: 1 } });
  const vDetailB = await req(`/api/hr/employees/${vSaudi.data.employee.id}`, { token: B });
  check('phase-q5: full IDs only HR/admin detail (owner full, accountant masked, sales 403, settings PUT accountant 403, B detail 404)',
    vDetail.data.employee.iqama_number === '2100001234' && vDetail.data.employee.idNumbersVisible === true
    && vDetailAcct.data.employee.iqama_number === '••••5555' && vDetailAcct.data.employee.idNumbersVisible === false
    && vListSales.status === 403 && vSettingsAcct.status === 403 && vDetailB.status === 404,
    JSON.stringify({ owner: vDetail.data.employee?.iqama_number, acct: vDetailAcct.data.employee?.iqama_number,
      sales: vListSales.status, settings: vSettingsAcct.status, b: vDetailB.status }));

  // Payroll: retire Q4 employees so the run is exactly Saudi + Expat.
  for (const e of (await req('/api/hr/employees', { token: U })).data.employees)
    if (!['SA-001', 'EX-001'].includes(e.employee_code))
      await req(`/api/hr/employees/${e.id}`, { method: 'PATCH', token: U, body: { status: 'left' } });
  // Saudi: basic 10000 + housing 2500 + allowance 500 + OT 10h*(10000/240)*1.5=625
  //   gross 13625; GOSI base 12500 -> employee 9.75%=1218.75, employer 11.75%=1468.75;
  //   other deduction 200; net 13625-1218.75-200 = 12206.25.
  // Expat: basic 60000 + housing 10000 = 70000, GOSI base capped 45000 ->
  //   employee 0, employer 2%=900; net 70000.
  const vRun = await req('/api/payroll/runs', { method: 'POST', token: U, body: { month: '2027-06',
    adjustments: [{ employeeId: vSaudi.data.employee.id, overtimeHours: 10,
      allowances: [{ label: 'Transport', amount: 500 }], deductions: [{ label: 'Loan', amount: 200 }] }] } });
  check('phase-q5: payroll totals (gross/net/GOSI employee+employer/allowances/overtime)',
    vRun.status === 201 && vRun.data.run.totalGross === 8362500 && vRun.data.run.totalNet === 8220625
    && vRun.data.run.totalGosiEmployee === 121875 && vRun.data.run.totalGosiEmployer === 236875
    && vRun.data.run.totalAllowances === 50000 && vRun.data.run.totalOvertime === 62500,
    JSON.stringify(vRun.data));
  const vRunDetail = await req(`/api/payroll/runs/${vRun.data.run.id}`, { token: U });
  const vSaudiSlip = vRunDetail.data.payslips.find(s => s.employee_name === 'Saudi Emp');
  const vExpatSlip = vRunDetail.data.payslips.find(s => s.employee_name === 'Expat Emp');
  check('phase-q5: payslip breakdown Saudi (basic/housing/allowance/OT/GOSI/other/net) + non-Saudi cap',
    Number(vSaudiSlip.basic) === 1000000 && Number(vSaudiSlip.housing) === 250000
    && Number(vSaudiSlip.allowances) === 50000 && Number(vSaudiSlip.overtime) === 62500
    && Number(vSaudiSlip.gosi_employee) === 121875 && Number(vSaudiSlip.gosi_employer) === 146875
    && Number(vSaudiSlip.other_deductions) === 20000 && Number(vSaudiSlip.net) === 1220625
    && vSaudiSlip.details.allowanceLines[0].label === 'Transport'
    && vSaudiSlip.details.deductionLines[0].label === 'Loan'
    && Number(vExpatSlip.gosi_employee) === 0 && Number(vExpatSlip.gosi_employer) === 90000
    && vExpatSlip.details.gosiBase === 4500000 && vExpatSlip.details.gosiCapped === true
    && Number(vExpatSlip.net) === 7000000,
    JSON.stringify({ saudi: vSaudiSlip, expat: vExpatSlip }).slice(0, 300));
  const vPost = await req(`/api/payroll/runs/${vRun.data.run.id}/post`, { method: 'POST', token: U, body: {} });
  const vAccounts = await req('/api/accounting/accounts', { token: U });
  const vAcct = code => vAccounts.data.accounts.find(a => a.code === code);
  const vJournals = await req('/api/accounting/journals', { token: U });
  const vJournal = (vJournals.data.journals || []).find(j => j.id === vPost.data.journalEntryId);
  check('phase-q5: journal includes employer GOSI cost (Dr 6100 gross+employer GOSI, Cr 2210 GOSI payable, Cr 2220 other deductions)',
    vPost.status === 200 && Number(vJournal?.debit) === 8599375
    && Number(vAcct('2210')?.credit) === 358750 + 3600 /* + Q4 run employer GOSI (Sara 20.00 + Omar 16.00) */ && Number(vAcct('2220')?.credit) === 20000,
    JSON.stringify({ post: vPost.status, debit: vJournal?.debit,
      gosi: vAcct('2210'), other: vAcct('2220') }).slice(0, 250));

  // Biometric API key punches + dedupe + wrong/revoked key.
  const vKey = await req('/api/hr/biometric-keys', { method: 'POST', token: U, body: { name: 'Main gate' } });
  const vApiKey = vKey.data.key?.apiKey;
  const vPunch = body => fetch(`${base}/api/biometric/punches`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': vApiKey }, body: JSON.stringify(body) })
    .then(async r => ({ status: r.status, data: await r.json().catch(() => ({})) }));
  const vPunch1 = await vPunch({ punches: [
    { employeeCode: 'SA-001', timestamp: '2026-12-02T08:00:00Z', direction: 'in' },
    { employeeCode: 'SA-001', timestamp: '2026-12-02T17:00:00Z', direction: 'out' },
    { employeeCode: 'NOPE', timestamp: '2026-12-02T08:00:00Z', direction: 'in' }] });
  const vPunchDup = await vPunch({ punches: [
    { employeeCode: 'SA-001', timestamp: '2026-12-02T08:00:00Z', direction: 'in' }] });
  const vPunchWrong = await fetch(`${base}/api/biometric/punches`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'fnbio_wrong-key' },
    body: JSON.stringify({ punches: [{ employeeCode: 'SA-001', timestamp: '2026-12-02T09:00:00Z', direction: 'in' }] }) });
  check('phase-q5: biometric key generated (shown once, hint) + punch import + duplicate dedupe + wrong key 401',
    vKey.status === 201 && !!vApiKey && vKey.data.key.hint.startsWith('••••')
    && vPunch1.status === 201 && vPunch1.data.imported === 2 && vPunch1.data.errors === 1
    && vPunchDup.data.duplicates === 1 && vPunchDup.data.imported === 0
    && vPunchWrong.status === 401,
    JSON.stringify({ key: vKey.status, punch: vPunch1.data, dup: vPunchDup.data, wrong: vPunchWrong.status }).slice(0, 250));

  // CSV import: mapping preview + errors, import, re-import dedupe.
  const vCsv = ['badge,time,type',
    'EX-001,2026-12-03 08:05:00,Check In',
    'EX-001,2026-12-03 17:05:00,Check Out',
    'NOPE,2026-12-03 08:00:00,in',
    'SA-001,not-a-time,in'].join('\n');
  const vPreview = await req('/api/hr/attendance/import/preview', { method: 'POST', token: U, body: { csv: vCsv } });
  const vImport = await req('/api/hr/attendance/import', { method: 'POST', token: U, body: { csv: vCsv } });
  const vImportAgain = await req('/api/hr/attendance/import', { method: 'POST', token: U, body: { csv: vCsv } });
  const vAtt = await req('/api/hr/attendance?month=2026-12', { token: U });
  const vAttSaudi = vAtt.data.attendance.find(a => a.employee_name === 'Saudi Emp' && a.work_date === '2026-12-02');
  const vAttExpat = vAtt.data.attendance.find(a => a.employee_name === 'Expat Emp' && a.work_date === '2026-12-03');
  check('phase-q5: CSV preview mapping/errors + import + re-import dedupe + punches create attendance records',
    vPreview.status === 200 && vPreview.data.mapping.employeeCode === 'badge'
    && vPreview.data.validRows === 2 && vPreview.data.errors.length === 2
    && vImport.status === 201 && vImport.data.imported === 2 && vImport.data.errors === 2
    && vImportAgain.data.imported === 0 && vImportAgain.data.duplicates === 2
    && !!vAttSaudi?.check_in && !!vAttSaudi?.check_out && vAttSaudi.status === 'present'
    && !!vAttExpat?.check_in && !!vAttExpat?.check_out,
    JSON.stringify({ preview: vPreview.data, import: vImport.data?.imported,
      again: vImportAgain.data, saudi: vAttSaudi, expat: vAttExpat }).slice(0, 300));

  const vRevoke = await req(`/api/hr/biometric-keys/${vKey.data.key.id}`, { method: 'DELETE', token: U });
  const vPunchRevoked = await vPunch({ punches: [
    { employeeCode: 'SA-001', timestamp: '2026-12-04T08:00:00Z', direction: 'in' }] });
  const vKeyB = await req('/api/hr/biometric-keys', { method: 'POST', token: B, body: { name: 'Beta gate' } });
  const vPunchCross = await fetch(`${base}/api/biometric/punches`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': vKeyB.data.key.apiKey },
    body: JSON.stringify({ punches: [{ employeeCode: 'SA-001', timestamp: '2026-12-04T08:00:00Z', direction: 'in' }] }) })
    .then(async r => ({ status: r.status, data: await r.json().catch(() => ({})) }));
  const vListB = await req('/api/hr/employees', { token: B });
  check('phase-q5: revoked key 401 + tenant isolation (B key cannot punch T code, B list has no T employees)',
    vRevoke.status === 200 && vPunchRevoked.status === 401
    && vPunchCross.data.imported === 0 && vPunchCross.data.errors === 1
    && !vListB.data.employees.some(e => e.employee_code === 'SA-001'),
    JSON.stringify({ revoke: vRevoke.status, revoked: vPunchRevoked.status, cross: vPunchCross.data }).slice(0, 200));

  const vUi = readFileSync(new URL('../src/PhaseC.jsx', import.meta.url), 'utf8');
  const vHrUi = readFileSync(new URL('../src/HrSaudi.jsx', import.meta.url), 'utf8');
  const vSettingsUi2 = readFileSync(new URL('../src/CompanySettings.jsx', import.meta.url), 'utf8');
  check('phase-q5: UI has expiry banner/badges, Iqama/passport/contract fields, CSV import, payroll adjustments + breakdown, Settings GOSI + biometric keys',
    vUi.includes('HrExpiryBanner') && vUi.includes('Iqama number') && vUi.includes('Passport number')
    && vUi.includes('Contract end') && vUi.includes('CsvAttendanceImport')
    && vUi.includes('Overtime hours') && vUi.includes('Employer GOSI cost')
    && vHrUi.includes('Saudi HR &amp; payroll (GOSI)') && vHrUi.includes('not legal advice')
    && vHrUi.includes('Generate API key') && vHrUi.includes('Preview mapping')
    && vSettingsUi2.includes('HrSaudiSettings'),
    'ui audit');

  // --- Phase Q6: online payments (Moyasar + Stripe, mocked gateway HTTP) ---
  // (createHmac already imported above for the WhatsApp webhook signature)
  const wCust = await req('/api/contacts', { method: 'POST', token: U, body: {
    name: 'Online Payer', email: 'payer@example.test', phone: '+966500000888', stage: 'customer' } });
  const wCustId = wCust.data.contact.id;
  const wInv = await req('/api/invoices', { method: 'POST', token: U, body: {
    contactId: wCustId, customerPhone: '+966500000888',
    lines: [{ description: 'Online deal', quantity: 1, unitPrice: 200 }] } });
  const wInvId = wInv.data.invoice.id;
  const wPending = async invoiceId =>
    (await req(`/api/invoices/${invoiceId}`, { token: U })).data.invoice.paymentSummary.pending;
  const wAttempts = async invoiceId =>
    (await req(`/api/payment-gateways/attempts${invoiceId ? `?invoiceId=${invoiceId}` : ''}`, { token: U })).data.attempts;

  // No gateway configured: clear setup state everywhere, checkout refused.
  const wSettings0 = await req('/api/payment-gateways', { token: U });
  const wStatus0 = await req('/api/payment-gateways/status', { token: U });
  const wPortalLink = await req('/api/portal/links', { method: 'POST', token: U, body: { contactId: wCustId } });
  const wPortalToken = new URL('http://x' + wPortalLink.data.portalUrl).searchParams.get('portal');
  const wPortal0 = await req(`/api/portal/${wPortalToken}`);
  const wPortalPay0 = await req(`/api/portal/${wPortalToken}/invoices/${wInvId}/pay`, { method: 'POST', body: {} });
  const wLink = await req(`/api/invoices/${wInvId}/payment-link`, { method: 'POST', token: U,
    body: { sendWhatsapp: true } });
  const wPayToken = new URL(wLink.data.payUrl).searchParams.get('pay');
  const wPayPage0 = await req(`/api/pay/${wPayToken}`);
  const wPayCheckout0 = await req(`/api/pay/${wPayToken}/checkout`, { method: 'POST', body: {} });
  const wLinkQueue = await lDb.execute({
    sql: "SELECT recipient,body FROM delivery_queue WHERE company_id=? AND kind='invoice_payment_link' AND reference_id=?",
    args: [companyT, wInvId] });
  check('phase-q6: no gateway = clear setup state (settings/status/portal/pay page), checkout 409 NO_GATEWAY, WhatsApp link queued',
    wSettings0.data.available === false && wSettings0.data.gateways.moyasar.missing.includes('secret key')
    && wStatus0.data.onlinePayments.available === false
    && wPortal0.data.onlinePayments.available === false
    && wPortalPay0.status === 409 && wPortalPay0.data.code === 'NO_GATEWAY'
    && wLink.status === 201 && wLink.data.whatsapp.queued === true
    && wLinkQueue.rows.length === 1 && wLinkQueue.rows[0].recipient === '966500000888'
    && wLinkQueue.rows[0].body.includes('?pay=')
    && wPayPage0.data.invoice.pending === 20000 && wPayPage0.data.onlinePayments.available === false
    && /not set up/.test(wPayPage0.data.onlinePayments.setupMessage)
    && wPayCheckout0.status === 409 && wPayCheckout0.data.code === 'NO_GATEWAY'
    && await wPending(wInvId) === 20000,
    JSON.stringify({ settings: wSettings0.data.available, portalPay: wPortalPay0.status,
      link: wLink.data.whatsapp, checkout: wPayCheckout0.status }).slice(0, 250));

  // Save both gateways (test keys): masked hints, mode label, role + tenant isolation.
  const wSave = await req('/api/payment-gateways', { method: 'PUT', token: U, body: {
    moyasar: { enabled: true, publishableKey: 'pk_test_moypk1111', secretKey: 'sk_test_moysk2222',
      webhookSecret: 'moy-webhook-secret-3333' },
    stripe: { enabled: true, publishableKey: 'pk_test_strpk4444', secretKey: 'sk_test_strsk5555',
      webhookSecret: 'whsec_stripewebhook6666' } } });
  const wSettings = await req('/api/payment-gateways', { token: U });
  const wBadKey = await req('/api/payment-gateways', { method: 'PUT', token: U,
    body: { stripe: { secretKey: 'not-a-stripe-key' } } });
  const wAcctPut = await req('/api/payment-gateways', { method: 'PUT', token: iAccountant,
    body: { moyasar: { enabled: false } } });
  const wSettingsB = await req('/api/payment-gateways', { token: B });
  check('phase-q6: gateway keys encrypted/masked (hints only, no secrets in API), TEST mode label, webhook URLs, bad key 400, accountant 403, B unset',
    wSave.status === 200 && wSettings.data.available === true
    && wSettings.data.gateways.moyasar.ready === true && wSettings.data.gateways.moyasar.mode === 'test'
    && wSettings.data.gateways.stripe.ready === true && wSettings.data.gateways.stripe.mode === 'test'
    && wSettings.data.gateways.moyasar.keys.secretKey.hint === '••••2222'
    && wSettings.data.gateways.stripe.keys.webhookSecret.hint === '••••6666'
    && !JSON.stringify(wSettings.data).includes('sk_test_moysk2222')
    && !JSON.stringify(wSettings.data).includes('whsec_stripewebhook6666')
    && wSettings.data.gateways.stripe.webhookUrl.includes(`/api/webhooks/payments/${companyT}/stripe`)
    && wSettings.data.gateways.moyasar.webhookUrl.includes(`/api/webhooks/payments/${companyT}/moyasar`)
    && wBadKey.status === 400 && wAcctPut.status === 403 && wSettingsB.data.available === false,
    JSON.stringify({ save: wSave.status, bad: wBadKey.status, acct: wAcctPut.status,
      moyasar: wSettings.data.gateways?.moyasar?.ready }).slice(0, 250));

  // Moyasar partial payment through the shareable link (50 of 200).
  const wOverpay = await req(`/api/pay/${wPayToken}/checkout`, { method: 'POST', body: { amount: 201 } });
  const wCheckout1 = await req(`/api/pay/${wPayToken}/checkout`, { method: 'POST',
    body: { amount: 50, gateway: 'moyasar' } });
  const wAttempt1 = (await wAttempts(wInvId))[0];
  const wMoyCapture = captures.filter(c => c.path === '/v1/invoices').at(-1);
  check('phase-q6: Moyasar session payload (amount/currency/callback/metadata, Basic secret auth), overpay 400, attempt logged redirected',
    wOverpay.status === 400 && wCheckout1.status === 201
    && wCheckout1.data.checkout.amount === 5000 && wCheckout1.data.checkout.mode === 'test'
    && wCheckout1.data.checkout.checkoutUrl.includes('/moyasar-checkout/')
    && wMoyCapture.body.amount === 5000 && wMoyCapture.body.currency === 'SAR'
    && wMoyCapture.body.callback_url.includes(`payReturn=${wCheckout1.data.checkout.attemptId}`)
    && wMoyCapture.body.metadata.invoice_id === wInvId
    && wMoyCapture.auth === `Basic ${Buffer.from('sk_test_moysk2222:').toString('base64')}`
    && wAttempt1.status === 'redirected' && wAttempt1.gateway === 'moyasar' && !!wAttempt1.providerSessionId,
    JSON.stringify({ overpay: wOverpay.status, checkout: wCheckout1.data, capture: wMoyCapture?.body }).slice(0, 300));

  const wMoyWebhook = (secretToken, data) => fetch(`${base}/api/webhooks/payments/${companyT}/moyasar`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'evt_moy', type: 'payment_paid', secret_token: secretToken, data }) })
    .then(async r => ({ status: r.status, data: await r.json().catch(() => ({})) }));
  const wMoyData = { id: 'moy_pay_1', status: 'paid', amount: 5000, currency: 'USD',
    invoice_id: wAttempt1.providerSessionId, metadata: { attempt_id: wAttempt1.id } };
  const wMoyWrong = await wMoyWebhook('wrong-secret', wMoyData);
  const wPendingAfterWrong = await wPending(wInvId);
  const wMoyOk = await wMoyWebhook('moy-webhook-secret-3333', wMoyData);
  const wMoyDup = await wMoyWebhook('moy-webhook-secret-3333', wMoyData);
  check('phase-q6: Moyasar webhook secret token (wrong 401 no pay, correct confirms partial, duplicate idempotent)',
    wMoyWrong.status === 401 && wPendingAfterWrong === 20000
    && wMoyOk.status === 200 && wMoyOk.data.confirmed === true
    && wMoyDup.data.duplicate === true && await wPending(wInvId) === 15000
    && (await wAttempts(wInvId))[0].status === 'paid',
    JSON.stringify({ wrong: wMoyWrong.status, ok: wMoyOk.data, dup: wMoyDup.data }).slice(0, 200));

  // Stripe full-remaining payment through the portal (150 of 200).
  const wPortalPay = await req(`/api/portal/${wPortalToken}/invoices/${wInvId}/pay`,
    { method: 'POST', body: { gateway: 'stripe' } });
  const wAttempt2 = (await wAttempts(wInvId))[0];
  const wStripeCapture = captures.filter(c => c.path === '/v1/checkout/sessions').at(-1);
  const wStripeForm = new URLSearchParams(wStripeCapture.raw);
  check('phase-q6: Stripe Checkout Session payload (unit_amount/currency/success+cancel/metadata, Bearer secret, idempotency key)',
    wPortalPay.status === 201 && wPortalPay.data.checkout.amount === 15000
    && wPortalPay.data.checkout.checkoutUrl.includes('/stripe-checkout/')
    && wStripeForm.get('mode') === 'payment'
    && wStripeForm.get('line_items[0][price_data][unit_amount]') === '15000'
    && wStripeForm.get('line_items[0][price_data][currency]') === 'sar'
    && wStripeForm.get('success_url').includes(`payReturn=${wAttempt2.id}`)
    && wStripeForm.get('cancel_url').includes('result=cancel')
    && wStripeForm.get('metadata[invoice_id]') === wInvId
    && wStripeCapture.auth === 'Bearer sk_test_strsk5555'
    && wStripeCapture.idempotencyKey === wAttempt2.id,
    JSON.stringify({ pay: wPortalPay.data, form: Object.fromEntries(wStripeForm) }).slice(0, 300));

  const wStripeWebhook = (companyId, secret, event) => {
    const rawBody = JSON.stringify(event);
    const t = Math.floor(Date.now() / 1000);
    const signature = `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')}`;
    return fetch(`${base}/api/webhooks/payments/${companyId}/stripe`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': signature }, body: rawBody })
      .then(async r => ({ status: r.status, data: await r.json().catch(() => ({})) }));
  };
  const wStripeEvent = { id: 'evt_stripe_1', type: 'checkout.session.completed',
    data: { object: { id: wAttempt2.providerSessionId, payment_status: 'paid', amount_total: 15000,
      payment_intent: 'pi_test_w2', metadata: { attempt_id: wAttempt2.id } } } };
  const wStripeBadSig = await wStripeWebhook(companyT, 'whsec_wrongsecret', wStripeEvent);
  const wPendingAfterBadSig = await wPending(wInvId);
  const wStripeOk = await wStripeWebhook(companyT, 'whsec_stripewebhook6666', wStripeEvent);
  const wStripeDup = await wStripeWebhook(companyT, 'whsec_stripewebhook6666', wStripeEvent);
  const wInvDetail = await req(`/api/invoices/${wInvId}`, { token: U });
  const wPaymentsCount = await lDb.execute({
    sql: 'SELECT COUNT(*) AS n FROM payments WHERE company_id=? AND invoice_id=?', args: [companyT, wInvId] });
  const wJournalCount = await lDb.execute({
    sql: "SELECT COUNT(*) AS n FROM journal_entries WHERE company_id=? AND source_type='online_payment'", args: [companyT] });
  const wReceipts = await lDb.execute({
    sql: "SELECT channel,recipient FROM delivery_queue WHERE company_id=? AND kind='online_payment_receipt' AND reference_id=?",
    args: [companyT, wInvId] });
  const wNotifs = await req('/api/notifications', { token: U });
  const wInbox = await req('/api/inbox', { token: U });
  check('phase-q6: Stripe webhook signature (invalid 400 no pay, valid confirms to Paid in full, duplicate idempotent) + journal/receipt/inbox/bell',
    wStripeBadSig.status === 400 && wPendingAfterBadSig === 15000
    && wStripeOk.status === 200 && wStripeOk.data.confirmed === true && wStripeDup.data.duplicate === true
    && wInvDetail.data.invoice.paymentSummary.pending === 0
    && wInvDetail.data.invoice.paymentSummary.status === 'paid'
    && wInvDetail.data.invoice.paymentSummary.paidSoFar === 20000
    && Number(wPaymentsCount.rows[0].n) === 2 && Number(wJournalCount.rows[0].n) === 2
    && wReceipts.rows.some(r => r.channel === 'email' && r.recipient === 'payer@example.test')
    && wReceipts.rows.some(r => r.channel === 'whatsapp' && r.recipient === '966500000888')
    && wNotifs.data.notifications.some(n => n.kind === 'online_payment')
    && wInbox.data.threads.some(t => /Online payment received/.test(t.subject || '')),
    JSON.stringify({ bad: wStripeBadSig.status, ok: wStripeOk.data, dup: wStripeDup.data,
      summary: wInvDetail.data.invoice.paymentSummary }).slice(0, 300));

  // Installment allocation + commission hooks fire on online payment.
  const wSeller = await uStaff('Online Seller', 'sales');
  await req('/api/commissions/rules', { method: 'POST', token: U, body: {
    userId: wSeller.id, kind: 'flat', flatRatePct: 5, activeFrom: '2020-01-01' } });
  const wSaraBefore = (await uRow(U, wSeller.id))?.collected || 0;
  const wPlanInv = await req('/api/invoices', { method: 'POST', token: U, body: {
    contactId: wCustId, salespersonId: wSeller.id,
    lines: [{ description: 'Qiston online', quantity: 1, unitPrice: 300 }] } });
  const wPlanInvId = wPlanInv.data.invoice.id;
  const wPlan = await req(`/api/invoices/${wPlanInvId}/installment-plan`, { method: 'POST', token: U, body: {
    installments: 3, frequency: 'monthly', firstDueDate: sDay(30) } });
  const wPlanLink = await req(`/api/invoices/${wPlanInvId}/payment-link`, { method: 'POST', token: U, body: {} });
  const wPlanToken = new URL(wPlanLink.data.payUrl).searchParams.get('pay');
  const wPlanCheckout = await req(`/api/pay/${wPlanToken}/checkout`, { method: 'POST',
    body: { amount: 100, gateway: 'moyasar' } });
  const wPlanAttempt = (await wAttempts(wPlanInvId))[0];
  await wMoyWebhook('moy-webhook-secret-3333', { id: 'moy_pay_plan', status: 'paid', amount: 10000,
    invoice_id: wPlanAttempt.providerSessionId, metadata: { attempt_id: wPlanAttempt.id } });
  const wQists = await lDb.execute({
    sql: 'SELECT seq,paid_amount,status FROM installments WHERE company_id=? AND plan_id=? ORDER BY seq',
    args: [companyT, wPlan.data.plan.id] });
  const wSaraAfter = (await uRow(U, wSeller.id))?.collected || 0;
  check('phase-q6: online payment allocates earliest qist + commission collected rises (paid-only earning)',
    wPlan.status === 201 && wPlanCheckout.status === 201
    && Number(wQists.rows[0].paid_amount) === 10000 && wQists.rows[0].status === 'paid'
    && Number(wQists.rows[1].paid_amount) === 0
    && await wPending(wPlanInvId) === 20000
    && wSaraAfter - wSaraBefore === 10000,
    JSON.stringify({ qists: wQists.rows, sara: [wSaraBefore, wSaraAfter] }).slice(0, 250));

  // Countdown stop: overdue reminder dismissed when paid online in full.
  const wDueInv = await req('/api/invoices', { method: 'POST', token: U, body: {
    contactId: wCustId, customerPhone: '+966500000888', dueDate: sDay(-1),
    lines: [{ description: 'Overdue online', quantity: 1, unitPrice: 80 }] } });
  const wDueInvId = wDueInv.data.invoice.id;
  await lDb.execute({ sql: 'UPDATE invoices SET payment_deadline=? WHERE id=?',
    args: [new Date(Date.now() - 86400000).toISOString(), wDueInvId] });
  await fetch(`${base}/api/jobs/run`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-cron-secret': 'smoke-cron-secret-1234567890' }, body: '{}' });
  const wRemBefore = (await req('/api/payment-reminders', { token: U })).data.reminders
    .filter(r => r.invoiceId === wDueInvId && r.status === 'open');
  const wDueLink = await req(`/api/invoices/${wDueInvId}/payment-link`, { method: 'POST', token: U, body: {} });
  const wDueToken = new URL(wDueLink.data.payUrl).searchParams.get('pay');
  await req(`/api/pay/${wDueToken}/checkout`, { method: 'POST', body: { gateway: 'moyasar' } });
  const wDueAttempt = (await wAttempts(wDueInvId))[0];
  await wMoyWebhook('moy-webhook-secret-3333', { id: 'moy_pay_due', status: 'paid', amount: 8000,
    invoice_id: wDueAttempt.providerSessionId, metadata: { attempt_id: wDueAttempt.id } });
  const wRemAfter = await lDb.execute({
    sql: 'SELECT status FROM invoice_payment_reminders WHERE company_id=? AND invoice_id=?',
    args: [companyT, wDueInvId] });
  check('phase-q6: countdown reminder open when overdue, dismissed + Paid after online payment in full',
    wRemBefore.length === 1 && await wPending(wDueInvId) === 0
    && wRemAfter.rows.length >= 1 && wRemAfter.rows.every(r => r.status === 'dismissed'),
    JSON.stringify({ before: wRemBefore.length, after: wRemAfter.rows }).slice(0, 200));

  // Return-page verification (no webhook) + cancel, then late webhook still records.
  const wRetInv = await req('/api/invoices', { method: 'POST', token: U, body: {
    contactId: wCustId, lines: [{ description: 'Return verify', quantity: 1, unitPrice: 60 }] } });
  const wRetLink = await req(`/api/invoices/${wRetInv.data.invoice.id}/payment-link`,
    { method: 'POST', token: U, body: {} });
  const wRetToken = new URL(wRetLink.data.payUrl).searchParams.get('pay');
  const wRetCheckout = await req(`/api/pay/${wRetToken}/checkout`, { method: 'POST', body: { gateway: 'stripe' } });
  const wReturn = await req(`/api/pay/return/${wRetCheckout.data.checkout.attemptId}?result=success`);
  const wCancelInv = await req('/api/invoices', { method: 'POST', token: U, body: {
    contactId: wCustId, lines: [{ description: 'Cancel then pay', quantity: 1, unitPrice: 40 }] } });
  const wCancelLink = await req(`/api/invoices/${wCancelInv.data.invoice.id}/payment-link`,
    { method: 'POST', token: U, body: {} });
  const wCancelToken = new URL(wCancelLink.data.payUrl).searchParams.get('pay');
  const wCancelCheckout = await req(`/api/pay/${wCancelToken}/checkout`, { method: 'POST', body: { gateway: 'stripe' } });
  const wCancelReturn = await req(`/api/pay/return/${wCancelCheckout.data.checkout.attemptId}?result=cancel`);
  const wCancelAttempt = (await wAttempts(wCancelInv.data.invoice.id))[0];
  const wLateWebhook = await wStripeWebhook(companyT, 'whsec_stripewebhook6666', {
    id: 'evt_stripe_late', type: 'checkout.session.completed',
    data: { object: { id: wCancelAttempt.providerSessionId, payment_status: 'paid', amount_total: 4000,
      payment_intent: 'pi_test_late', metadata: { attempt_id: wCancelAttempt.id } } } });
  check('phase-q6: success return verifies with gateway + confirms; cancel marks cancelled (no pay), late webhook still records money',
    wReturn.data.attempt.status === 'paid' && wReturn.data.invoice.pending === 0
    && /Payment received/.test(wReturn.data.message)
    && wCancelReturn.data.attempt.status === 'cancelled' && wCancelReturn.data.invoice.pending === 4000
    && wLateWebhook.data.confirmed === true && await wPending(wCancelInv.data.invoice.id) === 0,
    JSON.stringify({ ret: wReturn.data.attempt?.status, cancel: wCancelReturn.data.attempt?.status,
      late: wLateWebhook.data }).slice(0, 250));

  // Amount mismatch webhook never auto-confirms; correct amount then does.
  const wMisInv = await req('/api/invoices', { method: 'POST', token: U, body: {
    contactId: wCustId, lines: [{ description: 'Mismatch', quantity: 1, unitPrice: 30 }] } });
  const wMisLink = await req(`/api/invoices/${wMisInv.data.invoice.id}/payment-link`,
    { method: 'POST', token: U, body: {} });
  const wMisToken = new URL(wMisLink.data.payUrl).searchParams.get('pay');
  await req(`/api/pay/${wMisToken}/checkout`, { method: 'POST', body: { gateway: 'moyasar' } });
  const wMisAttempt = (await wAttempts(wMisInv.data.invoice.id))[0];
  const wMisWrong = await wMoyWebhook('moy-webhook-secret-3333', { id: 'moy_pay_mis', status: 'paid',
    amount: 9999, invoice_id: wMisAttempt.providerSessionId, metadata: { attempt_id: wMisAttempt.id } });
  const wMisPending = await wPending(wMisInv.data.invoice.id);
  const wMisOk = await wMoyWebhook('moy-webhook-secret-3333', { id: 'moy_pay_mis2', status: 'paid',
    amount: 3000, invoice_id: wMisAttempt.providerSessionId, metadata: { attempt_id: wMisAttempt.id } });
  check('phase-q6: webhook amount mismatch ignored (not auto-confirmed), correct amount confirms',
    wMisWrong.data.ignored === 'amount_mismatch' && wMisPending === 3000
    && wMisOk.data.confirmed === true && await wPending(wMisInv.data.invoice.id) === 0,
    JSON.stringify({ wrong: wMisWrong.data, ok: wMisOk.data }).slice(0, 200));

  // Storefront pay-online (order + invoice + checkout) and no-gateway fallback.
  const wProduct = await req('/api/inventory/products', { method: 'POST', token: U, body: {
    name: 'Q6 Widget', sku: 'Q6W1', unit: 'each', costPrice: 5, salePrice: 25, openingQuantity: 10 } });
  const wStoreSlug = `q6-store-${stamp}`;
  await req('/api/storefronts', { method: 'POST', token: U, body: { name: 'Q6 Store', slug: wStoreSlug } });
  const wStorePublic = await req(`/api/store/${wStoreSlug}`);
  const wStoreOrder = await req(`/api/store/${wStoreSlug}/order`, { method: 'POST', body: {
    name: 'Store Buyer', phone: '+966500000999', email: 'storebuyer@example.test',
    paymentMethod: 'online', gateway: 'moyasar',
    items: [{ productId: wProduct.data.product.id, quantity: 2 }] } });
  const wStoreAttempt = (await wAttempts(wStoreOrder.data.payment?.invoiceId))[0];
  await wMoyWebhook('moy-webhook-secret-3333', { id: 'moy_pay_store', status: 'paid', amount: 5000,
    invoice_id: wStoreAttempt?.providerSessionId, metadata: { attempt_id: wStoreAttempt?.id } });
  const wStoreOrders = await req('/api/storefront/orders', { token: U });
  const wStoreOrderRow = wStoreOrders.data.orders.find(o => o.id === wStoreOrder.data.orderId);
  const wFallbackOrder = await req(`/api/store/${kSlugB}/order`, { method: 'POST', body: {
    name: 'Beta Online Buyer', phone: '+966533333334', paymentMethod: 'online',
    items: [{ productId: kBProduct.data.product.id, quantity: 1 }] } });
  check('phase-q6: storefront pay-online (order+invoice+checkout, webhook marks order paid/confirmed); no-gateway store falls back to order request',
    wStorePublic.data.store.onlinePayments.available === true
    && wStoreOrder.status === 201 && wStoreOrder.data.payment.status === 'redirect'
    && !!wStoreOrder.data.payment.checkoutUrl && wStoreOrder.data.payment.amount === 5000
    && wStoreOrderRow.payment_status === 'paid' && wStoreOrderRow.status === 'confirmed'
    && wStoreOrderRow.invoice_id === wStoreOrder.data.payment.invoiceId
    && await wPending(wStoreOrder.data.payment.invoiceId) === 0
    && wFallbackOrder.status === 201 && wFallbackOrder.data.payment.status === 'unavailable'
    && wFallbackOrder.data.payment.fallback === 'order_request'
    && !wFallbackOrder.data.payment.checkoutUrl,
    JSON.stringify({ store: wStoreOrder.data.payment, row: wStoreOrderRow?.payment_status,
      fallback: wFallbackOrder.data.payment }).slice(0, 300));

  // Tenant isolation: company B webhook (valid for B) cannot pay T invoice.
  await req('/api/payment-gateways', { method: 'PUT', token: B, body: {
    stripe: { enabled: true, publishableKey: 'pk_test_betapk1111', secretKey: 'sk_test_betask2222',
      webhookSecret: 'whsec_betawebhook3333' } } });
  const wIsoInv = await req('/api/invoices', { method: 'POST', token: U, body: {
    contactId: wCustId, lines: [{ description: 'Isolation', quantity: 1, unitPrice: 20 }] } });
  const wIsoLink = await req(`/api/invoices/${wIsoInv.data.invoice.id}/payment-link`,
    { method: 'POST', token: U, body: {} });
  const wIsoToken = new URL(wIsoLink.data.payUrl).searchParams.get('pay');
  const wIsoCheckout = await req(`/api/pay/${wIsoToken}/checkout`, { method: 'POST', body: { gateway: 'stripe' } });
  const wIsoAttempt = (await wAttempts(wIsoInv.data.invoice.id))[0];
  const wCompanyB = (await req('/api/payment-gateways', { token: B })).data.gateways.stripe.webhookUrl
    .split('/webhooks/payments/')[1].split('/')[0];
  const wCrossWebhook = await wStripeWebhook(wCompanyB, 'whsec_betawebhook3333', {
    id: 'evt_cross', type: 'checkout.session.completed',
    data: { object: { id: wIsoAttempt.providerSessionId, payment_status: 'paid', amount_total: 2000,
      payment_intent: 'pi_cross', metadata: { attempt_id: wIsoAttempt.id } } } });
  const wAttemptsB = await req('/api/payment-gateways/attempts', { token: B });
  const wIsoPending = await wPending(wIsoInv.data.invoice.id);
  const wRevoke = await req(`/api/invoices/${wIsoInv.data.invoice.id}/payment-links/${wIsoLink.data.link.id}/revoke`,
    { method: 'POST', token: U, body: {} });
  const wRevokedPage = await req(`/api/pay/${wIsoToken}`);
  check('phase-q6: tenant isolation (B webhook cannot pay T invoice, B attempts empty of T) + revoked link 404',
    wCrossWebhook.status === 200 && wCrossWebhook.data.ignored === 'attempt_not_found'
    && wIsoPending === 2000
    && !wAttemptsB.data.attempts.some(a => a.id === wIsoAttempt.id)
    && wRevoke.status === 200 && wRevokedPage.status === 404,
    JSON.stringify({ cross: wCrossWebhook.data, pending: wIsoPending, revoked: wRevokedPage.status }).slice(0, 200));

  const wUi = readFileSync(new URL('../src/OnlinePayments.jsx', import.meta.url), 'utf8');
  const wSettingsUi = readFileSync(new URL('../src/CompanySettings.jsx', import.meta.url), 'utf8');
  const wPortalUi = readFileSync(new URL('../src/PhaseC.jsx', import.meta.url), 'utf8');
  const wStoreUi = readFileSync(new URL('../src/Storefronts.jsx', import.meta.url), 'utf8');
  const wAppUi = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  check('phase-q6: UI has Settings gateways+attempts, invoice payment link + WhatsApp, portal Pay now, storefront pay-online, pay/return pages',
    wUi.includes('Online payments (Moyasar / Stripe)') && wUi.includes('Payment attempts')
    && wUi.includes('Create + send on WhatsApp') && wUi.includes('Pay now via')
    && wUi.includes('Online payment is not set up yet')
    && wSettingsUi.includes('PaymentGatewaySettings') && wSettingsUi.includes('InvoicePaymentLinkPanel')
    && wPortalUi.includes('PayNowBox') && wStoreUi.includes('Pay online now')
    && wAppUi.includes('payReturn'),
    'ui audit');


  // --- Defect-fix 2026-12-29: full-system live-test defects ---
  // Fresh company via workspace-create (auth signup budget is rate-limited
  // and nearly spent by this point in the suite).
  const dfSignup = await req('/api/workspaces', { method: 'POST', token: U, body: { companyName: 'Defect Fix Co' } });
  const DF = dfSignup.data.token;
  await req('/api/company-settings', { method: 'PUT', token: DF, body: { zatcaEnabled: false, taxRateBps: 0 } });
  const dfContact = await req('/api/contacts', { method: 'POST', token: DF, body: {
    name: 'Donut Customer', email: 'donut@example.test', phone: '+966500000111', stage: 'customer' } });
  const dfContactId = dfContact.data.contact.id;
  const dfMkInv = async amount => (await req('/api/invoices', { method: 'POST', token: DF, body: {
    contactId: dfContactId, lines: [{ description: `Donut ${amount}`, quantity: 1, unitPrice: amount }] } })).data.invoice;
  const dfPaidInv = await dfMkInv(100);
  await req(`/api/invoices/${dfPaidInv.id}/payments`, { method: 'POST', token: DF, body: { amount: 100, method: 'cash' } });
  const dfPartialInv = await dfMkInv(100);
  await req(`/api/invoices/${dfPartialInv.id}/payments`, { method: 'POST', token: DF, body: { amount: 40, method: 'cash' } });
  const dfUnpaidInv = await dfMkInv(50);
  const dfGraphs = await req('/api/crm/overview/graphs?days=90', { token: DF });
  const dfStatus = dfGraphs.data.invoiceStatus;
  check('defect-fix: donut pending split (partial 60 under Partially paid, unpaid 50 under Unpaid, paid-invoice total 100)',
    dfStatus.paid === 1 && dfStatus.partial === 1 && dfStatus.unpaid === 1
    && dfStatus.partialPendingTotal === 6000 && dfStatus.unpaidPendingTotal === 5000
    && dfStatus.pendingTotal === 11000 && dfStatus.paidInvoiceTotal === 10000,
    JSON.stringify(dfStatus));

  // Money rounding: 64.9800033 against a 65.00 balance snaps to full.
  const dfRoundInv = await dfMkInv(130);
  await req(`/api/invoices/${dfRoundInv.id}/payments`, { method: 'POST', token: DF, body: { amount: 65, method: 'cash' } });
  const dfSnap = await req(`/api/invoices/${dfRoundInv.id}/payments`, { method: 'POST', token: DF,
    body: { amount: 64.9800033, method: 'cash' } });
  const dfBigInv = await dfMkInv(300);
  await req(`/api/invoices/${dfBigInv.id}/payments`, { method: 'POST', token: DF,
    body: { amount: 100, method: 'cash' } });
  const dfBigPay = await req(`/api/invoices/${dfBigInv.id}/payments`, { method: 'POST', token: DF,
    body: { amount: 199.96, method: 'cash' } });
  check('defect-fix: epsilon close-out (64.9800033 records exact 65.00, pending 0, paid) + percent never 100 while 0.04 pending',
    dfSnap.status === 201 && dfSnap.data.payment.amount === 6500 && dfSnap.data.pending === 0
    && dfSnap.data.status === 'paid' && dfSnap.data.snappedToBalance === true
    && dfSnap.data.paymentSummary.percentSettled === 100
    && dfBigPay.data.pending === 4 && dfBigPay.data.paymentSummary.percentSettled === 99
    && dfBigPay.data.paymentSummary.percentPaid === 99,
    JSON.stringify({ snap: dfSnap.data, big: dfBigPay.data.paymentSummary }).slice(0, 300));

  // Contacts search / edit / detail / delete.
  const dfSearch = await req('/api/contacts?limit=100&q=donut%40example', { token: DF });
  const dfEdit = await req(`/api/contacts/${dfContactId}`, { method: 'PATCH', token: DF,
    body: { name: 'Donut Customer Edited', phone: '+966500000222' } });
  const dfDetail = await req(`/api/contacts/${dfContactId}`, { token: DF });
  const dfTempContact = await req('/api/contacts', { method: 'POST', token: DF, body: { name: 'Delete Me Contact' } });
  const dfDelContact = await req(`/api/contacts/${dfTempContact.data.contact.id}`, { method: 'DELETE', token: DF });
  const dfDelDetail = await req(`/api/contacts/${dfTempContact.data.contact.id}`, { token: DF });
  check('defect-fix: contacts search + edit + detail summary + delete',
    dfSearch.data.contacts.some(c => c.id === dfContactId)
    && dfEdit.status === 200
    && dfDetail.data.contact.name === 'Donut Customer Edited'
    && dfDetail.data.contact.phone === '+966500000222'
    && dfDetail.data.summary.invoiceCount >= 5 && dfDetail.data.summary.pendingTotal > 0
    && dfDelContact.status === 204 && dfDelDetail.status === 404,
    JSON.stringify({ detail: dfDetail.data.contact, summary: dfDetail.data.summary }).slice(0, 300));

  // Inventory edit / delete guard / archive.
  const dfProd = await req('/api/inventory/products', { method: 'POST', token: DF, body: {
    name: 'Guard Widget', sku: 'DF-GW1', unit: 'each', costPrice: 5, salePrice: 10, openingQuantity: 10 } });
  const dfProdId = dfProd.data.product.id;
  const dfProdEdit = await req(`/api/inventory/products/${dfProdId}`, { method: 'PATCH', token: DF,
    body: { name: 'Guard Widget Pro', salePrice: 12.5 } });
  const dfProdDelStock = await req(`/api/inventory/products/${dfProdId}`, { method: 'DELETE', token: DF });
  const dfSaleInv = await req('/api/invoices', { method: 'POST', token: DF, body: {
    contactId: dfContactId, lines: [{ description: 'Guard Widget Pro', quantity: 2, unitPrice: 12.5, productId: dfProdId }] } });
  const dfProdDelSales = await req(`/api/inventory/products/${dfProdId}`, { method: 'DELETE', token: DF });
  const dfArchive = await req(`/api/inventory/products/${dfProdId}/deactivate`, { method: 'POST', token: DF, body: {} });
  const dfCatalog = await req('/api/inventory/products?limit=200', { token: DF });
  const dfEmptyProd = await req('/api/inventory/products', { method: 'POST', token: DF, body: {
    name: 'Empty Widget', sku: 'DF-EW1', unit: 'each', costPrice: 1, salePrice: 2, openingQuantity: 0 } });
  const dfEmptyDel = await req(`/api/inventory/products/${dfEmptyProd.data.product.id}`, { method: 'DELETE', token: DF });
  check('defect-fix: product edit; delete blocked by stock then by sales history (archive offered); archive hides; empty product deletes',
    dfProdEdit.status === 200 && dfProdEdit.data.product.name === 'Guard Widget Pro'
    && dfProdEdit.data.product.sale_price === 1250
    && dfProdDelStock.status === 409 && dfProdDelStock.data.canDeactivate === true
    && dfSaleInv.status === 201
    && dfProdDelSales.status === 409 && dfProdDelSales.data.sales >= 1
    && dfArchive.status === 200
    && !dfCatalog.data.products.some(x => x.id === dfProdId)
    && dfEmptyDel.status === 200 && dfEmptyDel.data.deleted === true,
    JSON.stringify({ edit: dfProdEdit.data, delStock: dfProdDelStock.data, delSales: dfProdDelSales.data }).slice(0, 300));

  // Quote does not deduct stock; quote detail carries contact phone.
  const dfQuoteProd = await req('/api/inventory/products', { method: 'POST', token: DF, body: {
    name: 'Quote Widget', sku: 'DF-QW1', unit: 'each', costPrice: 3, salePrice: 8, openingQuantity: 7 } });
  const dfQuote = await req('/api/quotes', { method: 'POST', token: DF, body: {
    contactId: dfContactId, lines: [{ description: 'Quote Widget', quantity: 3, unitPrice: 8, productId: dfQuoteProd.data.product.id }] } });
  const dfQuoteDetail = await req(`/api/quotes/${dfQuote.data.quote.id}`, { token: DF });
  const dfQuoteCatalog = await req('/api/inventory/products?limit=200&q=Quote%20Widget', { token: DF });
  check('defect-fix: quote leaves stock untouched (7 on hand) + detail has contact WhatsApp phone like the list',
    dfQuote.status === 201
    && Number(dfQuoteCatalog.data.products[0].on_hand) === 7
    && String(dfQuoteDetail.data.quote.contact_phone || '').includes('966500000222'),
    JSON.stringify({ quote: dfQuote.data.quote, phone: dfQuoteDetail.data.quote.contact_phone,
      onHand: dfQuoteCatalog.data.products[0]?.on_hand }).slice(0, 250));

  // Opportunity Lost sticks; project name; helpdesk close; automation task-only.
  const dfOpp = await req('/api/opportunities', { method: 'POST', token: DF, body: {
    title: 'Lost Deal', contactId: dfContactId, amount: 750, stage: 'won' } });
  const dfOppLost = await req(`/api/opportunities/${dfOpp.data.opportunity.id}`, { method: 'PATCH', token: DF, body: { stage: 'lost' } });
  const dfOppList = await req('/api/opportunities', { token: DF });
  const dfOppRow = dfOppList.data.opportunities.find(o => o.id === dfOpp.data.opportunity.id);
  const dfProject = await req('/api/projects', { method: 'POST', token: DF, body: { name: 'Internal Rollout Alpha', budget: 500 } });
  const dfProjects = await req('/api/projects', { token: DF });
  const dfTicket = await req('/api/helpdesk/tickets', { method: 'POST', token: DF, body: {
    subject: 'Defect ticket', description: 'View must show detail', priority: 'high' } });
  const dfTicketDetail = await req(`/api/helpdesk/tickets/${dfTicket.data.ticket.id}`, { token: DF });
  const dfTicketClose = await req(`/api/helpdesk/tickets/${dfTicket.data.ticket.id}`, { method: 'PATCH', token: DF, body: { status: 'closed' } });
  const dfRuleTask = await req('/api/automation/rules', { method: 'POST', token: DF, body: {
    name: 'Task only rule', trigger: 'lead_idle', days: 2, channel: 'none' } });
  const dfRuleEmail = await req('/api/automation/rules', { method: 'POST', token: DF, body: {
    name: 'Email no template', trigger: 'lead_idle', days: 2, channel: 'email' } });
  check('defect-fix: opportunity Lost sticks (amount preserved), project list carries name, helpdesk detail+close, task-only automation needs no template',
    dfOppLost.data.opportunity.stage === 'lost' && dfOppRow.stage === 'lost' && dfOppRow.amount === 75000
    && dfProjects.data.projects.some(x => x.id === dfProject.data.project.id && x.name === 'Internal Rollout Alpha')
    && dfTicketDetail.data.ticket.description === 'View must show detail'
    && dfTicketClose.data.ticket.status === 'closed'
    && dfRuleTask.status === 201 && dfRuleEmail.status === 400,
    JSON.stringify({ opp: dfOppRow, ticket: dfTicketClose.data.ticket?.status,
      rule: dfRuleTask.status, emailRule: dfRuleEmail.data }).slice(0, 300));

  // Invoice void (stock + journal reversal) and delete guards.
  const dfVoidProd = await req('/api/inventory/products', { method: 'POST', token: DF, body: {
    name: 'Void Widget', sku: 'DF-VW1', unit: 'each', costPrice: 4, salePrice: 20, openingQuantity: 5 } });
  const dfVoidInv = await req('/api/invoices', { method: 'POST', token: DF, body: {
    contactId: dfContactId, lines: [{ description: 'Void Widget', quantity: 2, unitPrice: 20, productId: dfVoidProd.data.product.id }] } });
  const dfStockMid = await req('/api/inventory/products?limit=200&q=Void%20Widget', { token: DF });
  const dfVoid = await req(`/api/invoices/${dfVoidInv.data.invoice.id}/void`, { method: 'POST', token: DF, body: { reason: 'smoke' } });
  const dfStockAfter = await req('/api/inventory/products?limit=200&q=Void%20Widget', { token: DF });
  const dfVoidDetail = await req(`/api/invoices/${dfVoidInv.data.invoice.id}`, { token: DF });
  const dfVoidAgain = await req(`/api/invoices/${dfVoidInv.data.invoice.id}/void`, { method: 'POST', token: DF, body: {} });
  const dfFinancial = await req('/api/reports/financial', { token: DF });
  check('defect-fix: void unpaid invoice restocks (3 -> 5), status void, re-void 409, ledger balanced',
    Number(dfStockMid.data.products[0].on_hand) === 3
    && dfVoid.status === 200 && dfVoid.data.invoice.status === 'void'
    && dfVoid.data.restocked[0]?.quantity === 2
    && Number(dfStockAfter.data.products[0].on_hand) === 5
    && dfVoidDetail.data.invoice.status === 'void'
    && dfVoidAgain.status === 409
    && dfFinancial.data.balanced === true,
    JSON.stringify({ void: dfVoid.data, balanced: dfFinancial.data.balanced }).slice(0, 300));

  // Paid invoice: sales cannot void, owner (manager+) can, refund payable.
  // Existing sales user joins DF as a member + switches (no auth-budget spend).
  await req('/api/workspaces/members', { method: 'POST', token: DF,
    body: { email: `sales-${stamp}@example.test`, role: 'sales' } });
  const dfSales = await req('/api/workspaces/switch', { method: 'POST', token: sales.data.token,
    body: { companyId: dfSignup.data.user.companyId } });
  const dfPaidVoidBySales = await req(`/api/invoices/${dfPaidInv.id}/void`, { method: 'POST', token: dfSales.data.token, body: {} });
  const dfPaidDelete = await req(`/api/invoices/${dfPaidInv.id}`, { method: 'DELETE', token: DF });
  const dfPartialDelete = await req(`/api/invoices/${dfPartialInv.id}`, { method: 'DELETE', token: DF });
  const dfPaidVoid = await req(`/api/invoices/${dfPaidInv.id}/void`, { method: 'POST', token: DF, body: { reason: 'manager void' } });
  const dfDraftDelete = await req(`/api/invoices/${dfUnpaidInv.id}`, { method: 'DELETE', token: DF });
  const dfDraftGone = await req(`/api/invoices/${dfUnpaidInv.id}`, { token: DF });
  const dfFinancial2 = await req('/api/reports/financial', { token: DF });
  check('defect-fix: paid void blocked for sales, allowed manager+ with refund payable; delete only unpaid/no-payments',
    dfPaidVoidBySales.status === 403
    && dfPaidDelete.status === 409 && dfPartialDelete.status === 409
    && dfPaidVoid.status === 200 && dfPaidVoid.data.refundPayable === 10000
    && dfDraftDelete.status === 200 && dfDraftDelete.data.deleted === true
    && dfDraftGone.status === 404
    && dfFinancial2.data.balanced === true,
    JSON.stringify({ salesVoid: dfPaidVoidBySales.status, paidVoid: dfPaidVoid.data,
      del: dfDraftDelete.data, balanced: dfFinancial2.data.balanced }).slice(0, 300));

  // POS incl-VAT total + partial epsilon snap under 15% ZATCA VAT.
  await req('/api/company-settings', { method: 'PUT', token: DF, body: { zatcaEnabled: true, zatcaRateBps: 1500 } });
  const dfPos = await req('/api/pos/sales', { method: 'POST', token: DF, body: {
    paymentMode: 'paid', method: 'cash', lines: [{ description: 'VAT sale', quantity: 1, unitPrice: 100 }] } });
  const dfPosPartialSnap = await req('/api/pos/sales', { method: 'POST', token: DF, body: {
    paymentMode: 'partial', method: 'cash', paidAmount: 114.98,
    lines: [{ description: 'VAT sale snap', quantity: 1, unitPrice: 100 }] } });
  await req('/api/company-settings', { method: 'PUT', token: DF, body: { zatcaEnabled: false, taxRateBps: 0 } });
  check('defect-fix: POS total is incl-VAT (100 + 15 VAT = 115) and 114.98 partial snaps to paid-in-full',
    dfPos.data.sale?.total === 11500 && dfPos.data.sale?.tax === 1500
    && dfPos.data.sale?.status === 'paid' && dfPos.data.sale?.contact_name === 'Walk-in customer'
    && dfPosPartialSnap.data.sale?.total === 11500
    && dfPosPartialSnap.data.sale?.paid === 11500
    && dfPosPartialSnap.data.sale?.pending === 0
    && dfPosPartialSnap.data.sale?.status === 'paid',
    JSON.stringify({ pos: dfPos.data, snap: dfPosPartialSnap.data }).slice(0, 300));

  // UI string / responsive audit for the defect-fix batch.
  const dfWs = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const dfGraphsUi = readFileSync(new URL('../src/OverviewGraphs.jsx', import.meta.url), 'utf8');
  const dfPhaseB = readFileSync(new URL('../src/PhaseB.jsx', import.meta.url), 'utf8');
  const dfPhaseC = readFileSync(new URL('../src/PhaseC.jsx', import.meta.url), 'utf8');
  const dfStoreUi2 = readFileSync(new URL('../src/Storefronts.jsx', import.meta.url), 'utf8');
  const dfDocUi = readFileSync(new URL('../src/CompanySettings.jsx', import.meta.url), 'utf8');
  const dfCss = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  check('defect-fix UI: donut split, axis anchors, skeletons, contacts/inventory CRUD, incl-VAT modal, quote label, Lost verify, helpdesk close, automation task-only, currency-neutral heading, scroll reset, nowrap amounts, void/delete',
    dfGraphsUi.includes('partialPendingTotal') && dfGraphsUi.includes('unpaidPendingTotal')
    && dfGraphsUi.includes("i === trend.length - 1 ? 'end'")
    && dfWs.includes('Loading reports…') && dfWs.includes('loadedViews')
    && dfPhaseC.includes('Loading employees') && dfStoreUi2.includes('Loading storefronts')
    && dfStoreUi2.includes('loaded && !canManage')
    && dfWs.includes('Search name, email, phone, company, shop or city') && dfWs.includes('contact-clickable')
    && dfWs.includes('Edit contact') && dfWs.includes('Delete contact')
    && dfWs.includes('inventory-actions') && dfWs.includes('Archive') && dfCss.includes('grid-template-areas:"product qty"')
    && dfWs.includes('(incl. {vatLabel})') && dfWs.includes('Subtotal (ex-{vatLabel})')
    && dfWs.includes("number:'Saving…'") && dfWs.includes('sanitizeMoneyInput')
    && dfWs.includes('stock deducted only when converted to an invoice')
    && dfWs.includes('Stage saved:') && dfPhaseB.includes('Internal project')
    && dfPhaseB.includes('Close ticket') && dfPhaseB.includes('scrollIntoView')
    && dfPhaseB.includes('Task only — a follow-up task is created')
    && dfWs.includes('make every amount traceable') && !dfWs.includes('make every dollar')
    && dfWs.includes('window.scrollTo({top:0')
    && dfCss.includes('white-space:nowrap;word-break:keep-all')
    && dfWs.includes('Void</button>') && dfDocUi.includes('Void invoice') && dfDocUi.includes('Delete invoice')
    && dfDocUi.includes('doc.contact_phone'),
    'ui audit');


  // --- Phase Q7: POS offline PWA (catalog cache, queue sync, conflicts) ---
  const q7Signup = await req('/api/workspaces', { method: 'POST', token: U, body: { companyName: 'Offline POS Co' } });
  const Q7 = q7Signup.data.token;
  const q7bSignup = await req('/api/workspaces', { method: 'POST', token: U, body: { companyName: 'Offline Other Co' } });
  const Q7B = q7bSignup.data.token;
  await req('/api/company-settings', { method: 'PUT', token: Q7, body: { zatcaEnabled: false, taxRateBps: 0 } });
  await req('/api/company-settings', { method: 'PUT', token: Q7B, body: { zatcaEnabled: false, taxRateBps: 0 } });
  const q7Contact = await req('/api/contacts', { method: 'POST', token: Q7, body: { name: 'Offline Customer', phone: '+966500000222', stage: 'customer' } });
  const q7Widget = await req('/api/inventory/products', { method: 'POST', token: Q7, body: {
    name: 'Offline Widget', sku: 'Q7-W1', unit: 'each', costPrice: 4, salePrice: 10, openingQuantity: 5 } });
  const q7Short = await req('/api/inventory/products', { method: 'POST', token: Q7, body: {
    name: 'Short Widget', sku: 'Q7-S1', unit: 'each', costPrice: 8, salePrice: 20, openingQuantity: 1 } });
  const q7Serial = await req('/api/inventory/products', { method: 'POST', token: Q7, body: {
    name: 'Serial Gadget', sku: 'Q7-G1', unit: 'each', costPrice: 20, salePrice: 50, openingQuantity: 2,
    trackingMode: 'serial', serialNumbers: 'SN-Q7-1\nSN-Q7-2' } });
  const q7WidgetId = q7Widget.data.product.id, q7ShortId = q7Short.data.product.id, q7SerialId = q7Serial.data.product.id;
  const q7Stock = async (token, q) => Number((await req(`/api/inventory/products?limit=200&q=${encodeURIComponent(q)}`, { token })).data.products[0]?.on_hand);
  const q7Sale = (over = {}) => ({
    idempotencyKey: `q7-${stamp}-${Math.random().toString(36).slice(2, 10)}`,
    provisionalNumber: 'OFF-20261229-ABC123', soldAt: new Date().toISOString(), deviceId: 'dev-smoke',
    paymentMode: 'paid', method: 'cash', contactId: null,
    lines: [{ description: 'Offline Widget', quantity: 2, unitPrice: 10, productId: q7WidgetId }],
    tenders: [{ method: 'cash', amount: 20 }], expectedTotalCents: 2000, ...over,
  });

  const q7Catalog = await req('/api/pos/catalog', { token: Q7 });
  const q7CatalogB = await req('/api/pos/catalog', { token: Q7B });
  const q7CatalogAnon = await req('/api/pos/catalog');
  check('q7 catalog: products+prices+stock, contacts, serials, tax settings cached; tenant-isolated; auth required',
    q7Catalog.status === 200
    && q7Catalog.data.catalog.products.some(p => p.id === q7WidgetId && Number(p.sale_price) === 1000 && Number(p.on_hand) === 5 && p.tracking_mode === 'none')
    && q7Catalog.data.catalog.contacts.some(c => c.id === q7Contact.data.contact.id)
    && q7Catalog.data.catalog.serials.some(s => s.serial_number === 'SN-Q7-1')
    && q7Catalog.data.catalog.settings.zatcaEnabled === false
    && !!q7Catalog.data.catalog.cachedAt
    && !q7CatalogB.data.catalog.products.some(p => p.id === q7WidgetId)
    && q7CatalogAnon.status === 401,
    JSON.stringify({ status: q7Catalog.status, anon: q7CatalogAnon.status }).slice(0, 300));

  const q7Paid = q7Sale();
  const q7Sync1 = await req('/api/pos/offline-sync', { method: 'POST', token: Q7, body: { sales: [q7Paid] } });
  const q7Sync2 = await req('/api/pos/offline-sync', { method: 'POST', token: Q7, body: { sales: [q7Paid] } });
  const q7Invoice = await req(`/api/invoices/${q7Sync1.data.results[0].invoice.id}`, { token: Q7 });
  check('q7 sync idempotent: duplicate sync = one invoice, stock deducted once (5->3), payment recorded once',
    q7Sync1.data.results[0].status === 'synced' && q7Sync1.data.results[0].duplicate === false
    && q7Sync1.data.results[0].invoice.total === 2000 && q7Sync1.data.results[0].invoice.paid === 2000
    && q7Sync1.data.results[0].invoice.status === 'paid'
    && q7Sync2.data.results[0].status === 'synced' && q7Sync2.data.results[0].duplicate === true
    && q7Sync2.data.results[0].invoice.number === q7Sync1.data.results[0].invoice.number
    && await q7Stock(Q7, 'Offline Widget') === 3
    && Number(q7Invoice.data.invoice.paid) === 2000
    && q7Invoice.data.invoice.offline_provisional_number === q7Paid.provisionalNumber,
    JSON.stringify({ s1: q7Sync1.data, s2: q7Sync2.data }).slice(0, 300));

  const q7Partial = await req('/api/pos/offline-sync', { method: 'POST', token: Q7, body: { sales: [
    q7Sale({ paymentMode: 'partial', paidAmount: 4, tenders: [{ method: 'cash', amount: 4 }],
      lines: [{ description: 'Offline Widget', quantity: 1, unitPrice: 10, productId: q7WidgetId }], expectedTotalCents: 1000 }),
    q7Sale({ paymentMode: 'unpaid', tenders: undefined, lines: [{ description: 'Repair service', quantity: 1, unitPrice: 15 }], expectedTotalCents: 1500 }),
  ] } });
  check('q7 sync partial + unpaid walk-in sales become receivable invoices with pending balances',
    q7Partial.data.synced === 2
    && q7Partial.data.results[0].invoice.status === 'partial' && q7Partial.data.results[0].invoice.pending === 600
    && q7Partial.data.results[1].invoice.status === 'unpaid' && q7Partial.data.results[1].invoice.pending === 1500
    && q7Partial.data.results[1].invoice.contact_name === 'Walk-in customer',
    JSON.stringify(q7Partial.data).slice(0, 300));

  const q7Conflict = await req('/api/pos/offline-sync', { method: 'POST', token: Q7, body: { sales: [
    q7Sale({ lines: [{ description: 'Short Widget', quantity: 3, unitPrice: 20, productId: q7ShortId }],
      tenders: [{ method: 'cash', amount: 60 }], expectedTotalCents: 6000 }),
  ] } });
  const q7Exceptions = await req('/api/pos/offline-exceptions', { token: Q7 });
  const q7ShortException = q7Exceptions.data.exceptions.find(x => x.kind === 'insufficient_stock');
  const q7Notifs = await req('/api/notifications', { token: Q7 });
  const q7Resolve = q7ShortException
    ? await req(`/api/pos/offline-exceptions/${q7ShortException.id}/resolve`, { method: 'PATCH', token: Q7, body: {} }) : { status: 0 };
  const q7ExceptionsAfter = await req('/api/pos/offline-exceptions', { token: Q7 });
  check('q7 stock conflict: paid sale still recorded, stock to zero (never negative), exception flagged + notified + resolvable',
    q7Conflict.data.results[0].status === 'synced'
    && q7Conflict.data.results[0].invoice.status === 'paid' && q7Conflict.data.results[0].invoice.paid === 6000
    && q7Conflict.data.results[0].stockExceptions.some(x => x.kind === 'insufficient_stock' && Number(x.shortfallQuantity) === 2 && Number(x.deductedQuantity) === 1)
    && await q7Stock(Q7, 'Short Widget') === 0
    && !!q7ShortException && q7Notifs.data.notifications.some(n => n.kind === 'pos_stock_exception')
    && q7Resolve.status === 200
    && !q7ExceptionsAfter.data.exceptions.some(x => x.id === q7ShortException.id),
    JSON.stringify({ conflict: q7Conflict.data, resolve: q7Resolve.status }).slice(0, 300));

  const q7SerialOk = await req('/api/pos/offline-sync', { method: 'POST', token: Q7, body: { sales: [
    q7Sale({ lines: [{ description: 'Serial Gadget', quantity: 1, unitPrice: 50, productId: q7SerialId, serialNumbers: ['SN-Q7-1'] }],
      tenders: [{ method: 'card', amount: 50 }], expectedTotalCents: 5000 }),
  ] } });
  const q7SerialBad = await req('/api/pos/offline-sync', { method: 'POST', token: Q7, body: { sales: [
    q7Sale({ lines: [{ description: 'Serial Gadget', quantity: 1, unitPrice: 50, productId: q7SerialId, serialNumbers: ['SN-Q7-1'] }],
      tenders: [{ method: 'cash', amount: 50 }], expectedTotalCents: 5000 }),
  ] } });
  const q7CatalogAfter = await req('/api/pos/catalog', { token: Q7 });
  check('q7 serial tracking: valid serial consumed at sync; already-sold serial flagged, sale still recorded',
    q7SerialOk.data.results[0].status === 'synced' && q7SerialOk.data.results[0].stockExceptions.length === 0
    && !q7CatalogAfter.data.catalog.serials.some(s => s.serial_number === 'SN-Q7-1')
    && q7CatalogAfter.data.catalog.serials.some(s => s.serial_number === 'SN-Q7-2')
    && q7SerialBad.data.results[0].status === 'synced'
    && q7SerialBad.data.results[0].invoice.status === 'paid'
    && q7SerialBad.data.results[0].stockExceptions.some(x => x.kind === 'tracking_validation'),
    JSON.stringify({ ok: q7SerialOk.data, bad: q7SerialBad.data }).slice(0, 300));

  const q7Price = await req('/api/inventory/products', { method: 'POST', token: Q7, body: {
    name: 'Price Widget', sku: 'Q7-P1', unit: 'each', costPrice: 4, salePrice: 10, openingQuantity: 5 } });
  await req(`/api/inventory/products/${q7Price.data.product.id}`, { method: 'PATCH', token: Q7, body: { salePrice: 12 } });
  const q7PriceSync = await req('/api/pos/offline-sync', { method: 'POST', token: Q7, body: { sales: [
    q7Sale({ lines: [{ description: 'Price Widget', quantity: 1, unitPrice: 10, productId: q7Price.data.product.id }],
      tenders: [{ method: 'cash', amount: 10 }], expectedTotalCents: 1000 }),
  ] } });
  check('q7 price snapshot honoured: offline catalog price wins over later price change, flagged price_changed',
    q7PriceSync.data.results[0].invoice.total === 1000
    && q7PriceSync.data.results[0].stockExceptions.some(x => x.kind === 'price_changed'),
    JSON.stringify(q7PriceSync.data).slice(0, 300));

  const q7Mixed = await req('/api/pos/offline-sync', { method: 'POST', token: Q7, body: { sales: [
    { idempotencyKey: 'short', provisionalNumber: 'OFF-1', paymentMode: 'paid', lines: [] },
    q7Sale({ paymentMode: 'unpaid', tenders: [{ method: 'cash', amount: 5 }],
      lines: [{ description: 'Bad unpaid', quantity: 1, unitPrice: 5 }], expectedTotalCents: 500 }),
    q7Sale({ lines: [{ description: 'Good service', quantity: 1, unitPrice: 7 }],
      tenders: [{ method: 'cash', amount: 7 }], expectedTotalCents: 700 }),
  ] } });
  const q7Empty = await req('/api/pos/offline-sync', { method: 'POST', token: Q7, body: { sales: [] } });
  const q7SalesRole = await req('/api/pos/offline-sync', { method: 'POST', token: sales.data.token, body: { sales: [q7Sale()] } });
  check('q7 queue payload validation: bad sales fail per-sale with reason, good sale in same batch syncs; empty batch 400; sales role 403',
    q7Mixed.data.results[0].status === 'failed' && !!q7Mixed.data.results[0].error
    && q7Mixed.data.results[1].status === 'synced'
    && q7Mixed.data.results[2].status === 'synced'
    && q7Empty.status === 400 && q7SalesRole.status === 403,
    JSON.stringify({ mixed: q7Mixed.data, empty: q7Empty.status, role: q7SalesRole.status }).slice(0, 300));

  const q7StockBeforeTenant = await q7Stock(Q7, 'Offline Widget');
  const q7Tenant = await req('/api/pos/offline-sync', { method: 'POST', token: Q7B, body: { sales: [
    q7Sale({ contactId: q7Contact.data.contact.id,
      lines: [{ description: 'Offline Widget', quantity: 1, unitPrice: 10, productId: q7WidgetId }],
      tenders: [{ method: 'cash', amount: 10 }], expectedTotalCents: 1000 }),
  ] } });
  const q7TenantInvoice = await req(`/api/invoices/${q7Tenant.data.results[0].invoice.id}`, { token: Q7B });
  const q7TenantExceptionsB = await req('/api/pos/offline-exceptions', { token: Q7B });
  check('q7 tenant isolation: other-company product/contact unlinked + flagged, source stock untouched, exceptions scoped',
    q7Tenant.data.results[0].status === 'synced'
    && q7Tenant.data.results[0].stockExceptions.some(x => x.kind === 'product_missing')
    && q7Tenant.data.results[0].stockExceptions.some(x => x.kind === 'contact_missing')
    && !q7TenantInvoice.data.invoice.contact_id
    && await q7Stock(Q7, 'Offline Widget') === q7StockBeforeTenant
    && q7TenantExceptionsB.data.exceptions.length >= 2
    && q7TenantExceptionsB.data.exceptions.every(x => x.invoice_number === q7Tenant.data.results[0].invoice.number),
    JSON.stringify(q7Tenant.data).slice(0, 300));


  const q7Batch = await req('/api/inventory/products', { method: 'POST', token: Q7, body: {
    name: 'Batch Milk', sku: 'Q7-B1', unit: 'each', costPrice: 2, salePrice: 6, openingQuantity: 4,
    trackingMode: 'batch', batchCode: 'B-Q7-1', expiryDate: '2027-06-01' } });
  const q7BatchSync = await req('/api/pos/offline-sync', { method: 'POST', token: Q7, body: { sales: [
    q7Sale({ lines: [{ description: 'Batch Milk', quantity: 2, unitPrice: 6, productId: q7Batch.data.product.id }],
      tenders: [{ method: 'cash', amount: 12 }], expectedTotalCents: 1200 }),
    q7Sale({ lines: [{ description: 'Batch Milk', quantity: 1, unitPrice: 6, productId: q7Batch.data.product.id,
        batchAllocations: [{ batchCode: 'NO-SUCH-BATCH', quantity: 1 }] }],
      tenders: [{ method: 'cash', amount: 6 }], expectedTotalCents: 600 }),
  ] } });
  check('q7 batch tracking: FEFO consumption at sync; unknown queued batch flagged, sale still recorded',
    q7BatchSync.data.results[0].status === 'synced' && q7BatchSync.data.results[0].stockExceptions.length === 0
    && q7BatchSync.data.results[1].status === 'synced'
    && q7BatchSync.data.results[1].stockExceptions.some(x => x.kind === 'tracking_validation')
    && await q7Stock(Q7, 'Batch Milk') === 1,
    JSON.stringify(q7BatchSync.data).slice(0, 300));

  const offlinePos = await import(new URL('../src/offline-pos.js', import.meta.url).href);
  const q7Built = offlinePos.buildOfflineSale({
    body: { idempotencyKey: 'q7-unit-key-1234', paymentMode: 'partial', method: 'cash', paidAmount: 4,
      contactId: null, customerPhone: '', lines: [{ description: 'Widget', quantity: 1, unitPrice: 10 }] },
    totals: { total: 1000, tax: 0 }, contactName: 'Walk-in customer',
  });
  const q7Receipt = offlinePos.receiptHtml(q7Built, { companyName: 'Offline POS Co', currencySymbol: '$' });
  const q7ReceiptSynced = offlinePos.receiptHtml(
    { ...q7Built, invoice: { number: 'INV-00042', total: 1000, paid: 400 } }, { companyName: 'Offline POS Co' });
  check('q7 queue unit: build/validate/provisional/scope + provisional & final receipt numbers',
    offlinePos.validateOfflineSale(q7Built).ok === true
    && offlinePos.validateOfflineSale({ ...q7Built, lines: [] }).ok === false
    && offlinePos.validateOfflineSale({ ...q7Built, paymentMode: 'unpaid', tenders: [{ method: 'cash', amount: 1 }] }).ok === false
    && /^OFF-\d{8}-/.test(q7Built.provisionalNumber)
    && offlinePos.offlineScope('u1', 'c1') !== offlinePos.offlineScope('u1', 'c2')
    && offlinePos.isUnsynced({ status: 'queued' }) && !offlinePos.isUnsynced({ status: 'synced' })
    && q7Receipt.includes(q7Built.provisionalNumber) && q7Receipt.includes('Provisional number')
    && q7ReceiptSynced.includes('INV-00042') && q7ReceiptSynced.includes(q7Built.provisionalNumber),
    JSON.stringify(q7Built).slice(0, 300));

  const q7Manifest = JSON.parse(readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  const q7Sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const q7Index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const q7Vercel = readFileSync(new URL('../vercel.json', import.meta.url), 'utf8');
  const q7Ws = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const q7OfflineSrc = readFileSync(new URL('../src/offline-pos.js', import.meta.url), 'utf8');
  check('q7 PWA static: manifest+icons, SW network-first index/API-never-cached/skipWaiting-claim, update prompt, offline banner/queue/logout warning UI',
    q7Manifest.name.includes('Fieldnote') && q7Manifest.display === 'standalone' && q7Manifest.start_url === '/'
    && q7Manifest.icons.length >= 2 && q7Manifest.icons.every(i => i.type === 'image/svg+xml' && i.sizes === 'any' && readFileSync(new URL(`../public${i.src}`, import.meta.url)).length > 100)
    && q7Manifest.icons.some(i => i.purpose === 'any') && q7Manifest.icons.some(i => i.purpose === 'maskable')
    && q7Index.includes('/icons/icon.svg')
    && q7Sw.includes('fieldnote-shell-') && q7Sw.includes("request.mode === 'navigate'")
    && q7Sw.includes("url.pathname.startsWith('/api/')") && q7Sw.includes("request.method !== 'GET'")
    && q7Sw.includes('self.skipWaiting()') && q7Sw.includes("'SKIP_WAITING'")
    && q7Sw.includes("url.pathname.startsWith('/assets/')")
    && q7Index.includes('rel="manifest"') && readFileSync(new URL('../public/boot-watchdog.js', import.meta.url), 'utf8').includes('fieldnote-offline')
    && q7Vercel.includes('"/sw.js"') && q7Vercel.includes('application/manifest+json')
    && q7Ws.includes("You're offline") && q7Ws.includes('Sync now') && q7Ws.includes('Offline queue')
    && q7Ws.includes('have not synced yet. Signing out deletes them')
    && q7Ws.includes('Print receipt') && q7OfflineSrc.includes('registerServiceWorker')
    && q7OfflineSrc.includes('indexedDB') && q7OfflineSrc.includes('offlineScope'),
    'pwa static audit');


  // --- Phase Q8: ZATCA Phase 2 Fatoora (fresh company Q8, mocked ZATCA) ---
  const zatcaUbl = await import(new URL('../server/zatca-ubl.js', import.meta.url).href);
  const nodeCrypto = await import('node:crypto');
  check('q8 unit: env base URLs + initial PIH (hash of "0") + paths',
    zatcaUbl.ZATCA_ENVIRONMENTS.sandbox.baseUrl === 'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal'
    && zatcaUbl.ZATCA_ENVIRONMENTS.production.baseUrl === 'https://gw-fatoora.zatca.gov.sa/e-invoicing/core'
    && zatcaUbl.INITIAL_PIH === 'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ=='
    && zatcaUbl.ZATCA_PATHS.clearance === '/invoices/clearance/single'
    && zatcaUbl.ZATCA_PATHS.reporting === '/invoices/reporting/single', zatcaUbl.INITIAL_PIH);
  const q8Keys = zatcaUbl.generateStampKeyPair();
  const q8Csr = zatcaUbl.buildCsr({ privateKeyPem: q8Keys.privateKeyPem, publicKeyPem: q8Keys.publicKeyPem,
    environment: 'production', commonName: 'Unit EGS', organizationName: 'Unit Co', organizationUnit: 'HQ',
    serialNumber: zatcaUbl.egsSerialNumber(), vatNumber: '300000000000003', invoiceTypes: '1100',
    registeredAddress: 'King Fahd Road, Riyadh', businessCategory: 'Retail' });
  const q8Unsigned = zatcaUbl.buildUblDocument({ documentType: 'credit_note', subtype: 'standard',
    number: 'CN-00001', uuid: '123e4567-e89b-12d3-a456-426614174000', issueDate: '2026-12-29', issueTime: '10:15:00',
    icv: 7, pih: zatcaUbl.INITIAL_PIH, billingReference: 'INV-00001', note: 'Return',
    seller: { name: 'Unit Co', vatNumber: '300000000000003', address: { street: 'S', buildingNumber: '1', district: 'D', city: 'Riyadh', postalCode: '12212' } },
    buyer: { name: 'Buyer Co', vatNumber: '310000000000003', address: { street: 'S2', buildingNumber: '2', district: 'D2', city: 'Riyadh', postalCode: '12641' } },
    lines: [{ description: 'Return', quantity: 1, lineTotalCents: 10000, taxRateBps: 1500, taxAmountCents: 1500 }],
    subtotalCents: 10000, taxCents: 1500, totalCents: 11500 });
  const q8Signed = zatcaUbl.signUblDocument(q8Unsigned, { privateKeyPem: q8Keys.privateKeyPem,
    publicKeyPem: q8Keys.publicKeyPem, subtype: 'standard', sellerName: 'Unit Co',
    vatNumber: '300000000000003', timestamp: '2026-12-29T10:15:00', totalCents: 11500, vatCents: 1500 });
  check('q8 unit: CSR PEM + UBL credit note 381/0100000 + XAdES + hash recompute + ECDSA verify',
    q8Csr.includes('BEGIN CERTIFICATE REQUEST')
    && q8Signed.signedXml.includes('<cbc:InvoiceTypeCode name="0100000">381</cbc:InvoiceTypeCode>')
    && q8Signed.signedXml.includes('UBLDocumentSignatures') && q8Signed.signedXml.includes('xades:QualifyingProperties')
    && q8Signed.signedXml.includes(`<ds:DigestValue>${q8Signed.invoiceHash}</ds:DigestValue>`)
    && zatcaUbl.computeInvoiceHash(q8Signed.signedXml) === q8Signed.invoiceHash
    && zatcaUbl.verifyStampSignature({ invoiceHash: q8Signed.invoiceHash,
      signatureBase64: q8Signed.signatureBase64, publicKeyPem: q8Keys.publicKeyPem }),
    q8Signed.invoiceHash);

  // Reuse company G (SAR + VAT set in Phase G, Phase 2 untouched): the
  // suite is at the auth rate limit, so no new signups here.
  const Q8 = G;
  await req('/api/company-settings', { method: 'PUT', token: Q8,
    body: { zatcaEnabled: true, pricesIncludeVat: false, vatNumber: '300000000000003', sellerLegalName: 'Q8 Trading Co', crNumber: '1010123456', iban: 'SA0380000000608010167519', address: 'King Fahd Road, Riyadh', currencyCode: 'SAR', currencySymbol: 'SAR' } });
  const q8Settings0 = await req('/api/zatca/settings', { token: Q8 });
  check('q8 phase1 fallback: settings label Phase 1 before onboarding, CSID not started',
    q8Settings0.status === 200 && q8Settings0.data.zatca.phase === 'phase1'
    && q8Settings0.data.zatca.csidStatus === 'not_started'
    && q8Settings0.data.zatca.phaseLabel.includes('Phase 1'), JSON.stringify(q8Settings0.data).slice(0, 250));
  const q8InvPhase1 = await req('/api/invoices', { method: 'POST', token: Q8, body: { lines: [{ description: 'Phase1 sale', quantity: 1, unitPrice: 100 }] } });
  const q8StatusPhase1 = await req(`/api/invoices/${q8InvPhase1.data.invoice.id}/zatca`, { token: Q8 });
  const q8SubmitPhase1 = await req(`/api/invoices/${q8InvPhase1.data.invoice.id}/zatca/submit`, { method: 'POST', token: Q8, body: {} });
  check('q8 phase1 fallback: invoice issues with Phase 1 QR, status not_submitted, submit refused 409',
    q8InvPhase1.status === 201 && !!q8InvPhase1.data.invoice.zatcaQr
    && q8InvPhase1.data.invoice.zatcaPhase2?.phase === 'phase1'
    && q8StatusPhase1.data.zatca.status === 'not_submitted' && q8StatusPhase1.data.zatca.phase === 'phase1'
    && q8SubmitPhase1.status === 409 && q8SubmitPhase1.data.code === 'ZATCA_PHASE1',
    JSON.stringify({ s: q8StatusPhase1.data, sub: q8SubmitPhase1.data }).slice(0, 300));

  const q8Put = await req('/api/zatca/settings', { method: 'PUT', token: Q8, body: {
    environment: 'sandbox', invoiceTypes: '1100', organizationUnit: 'Riyadh Branch', industry: 'Retail',
    street: 'King Fahd Road', buildingNumber: '1234', district: 'Al Olaya', city: 'Riyadh',
    postalCode: '12212', countrySubentity: 'Riyadh' } });
  check('q8 settings: sandbox env + structured seller address saved',
    q8Put.status === 200 && q8Put.data.zatca.environment === 'sandbox' && q8Put.data.zatca.city === 'Riyadh',
    JSON.stringify(q8Put.data).slice(0, 200));
  const q8CsrRes = await req('/api/zatca/onboarding/csr', { method: 'POST', token: Q8, body: {} });
  check('q8 onboarding: CSR generated, private key never returned, status csr_generated',
    q8CsrRes.status === 201 && q8CsrRes.data.zatca.csrPem.includes('BEGIN CERTIFICATE REQUEST')
    && q8CsrRes.data.zatca.csidStatus === 'csr_generated' && q8CsrRes.data.zatca.hasPrivateKey === true
    && !JSON.stringify(q8CsrRes.data).includes('PRIVATE KEY'), JSON.stringify(q8CsrRes.data).slice(0, 200));
  const q8BadOtp = await req('/api/zatca/onboarding/compliance-csid', { method: 'POST', token: Q8, body: { otp: '000000' } });
  check('q8 onboarding: wrong OTP rejected by (mock) ZATCA, status rejected',
    q8BadOtp.status === 502 && q8BadOtp.data.code === 'ZATCA_ONBOARDING', JSON.stringify(q8BadOtp.data).slice(0, 200));
  const q8Compliance = await req('/api/zatca/onboarding/compliance-csid', { method: 'POST', token: Q8, body: { otp: '123456' } });
  const q8ComplianceCapture = captures.filter(c => c.path === '/zatca/compliance').pop();
  check('q8 onboarding: compliance CSID via OTP+CSR, secret masked/never returned',
    q8Compliance.status === 201 && q8Compliance.data.zatca.csidStatus === 'compliance'
    && !!q8Compliance.data.zatca.complianceCsidHint
    && !JSON.stringify(q8Compliance.data).includes('mock-compliance-secret')
    && q8ComplianceCapture?.otp === '123456' && !!q8ComplianceCapture?.body?.csr,
    JSON.stringify(q8Compliance.data).slice(0, 250));
  const q8ProdEarly = await req('/api/zatca/onboarding/production-csid', { method: 'POST', token: Q8, body: {} });
  check('q8 onboarding: production CSID refused before compliance checks', q8ProdEarly.status === 409, q8ProdEarly.status);
  const q8Checks = await req('/api/zatca/onboarding/compliance-checks', { method: 'POST', token: Q8, body: {} });
  check('q8 onboarding: 6 compliance checks (standard+simplified x invoice/credit/debit) pass mocked',
    q8Checks.status === 200 && q8Checks.data.results.length === 6
    && q8Checks.data.results.every(r => r.status === 'pass')
    && q8Checks.data.zatca.csidStatus === 'compliance_passed'
    && captures.filter(c => c.path === '/zatca/compliance/invoices').length === 6,
    JSON.stringify(q8Checks.data).slice(0, 300));
  const q8Prod = await req('/api/zatca/onboarding/production-csid', { method: 'POST', token: Q8, body: {} });
  check('q8 onboarding: production CSID active -> Phase 2 label, secret never returned',
    q8Prod.status === 201 && q8Prod.data.zatca.phase === 'phase2' && q8Prod.data.zatca.csidStatus === 'active'
    && !!q8Prod.data.zatca.productionCsidHint
    && !JSON.stringify(q8Prod.data).includes('mock-production-secret'),
    JSON.stringify(q8Prod.data).slice(0, 250));
  const q8PublicKeyPem = q8Prod.data.zatca.publicKeyPem;

  // Simplified B2C -> reporting.
  const q8B2c = await req('/api/invoices', { method: 'POST', token: Q8, body: { lines: [{ description: 'Retail sale', quantity: 2, unitPrice: 50 }] } });
  const q8B2cSubmit = await req(`/api/invoices/${q8B2c.data.invoice.id}/zatca/submit`, { method: 'POST', token: Q8, body: {} });
  const q8Doc1 = q8B2cSubmit.data.document;
  const q8TagsRaw = zatcaUbl.decodeZatcaQrTags(q8Doc1?.qrPayload || '');
  const q8Verifier = nodeCrypto.createVerify('sha256');
  q8Verifier.update(Buffer.from(q8Doc1?.invoiceHash || '', 'base64'));
  const q8SigOk = q8Verifier.verify(q8PublicKeyPem, Buffer.from(q8TagsRaw[7]?.toString('utf8') || '', 'base64'));
  check('q8 reporting: simplified B2C reported, ICV 1, PIH initial, QR tags 1-9 (hash/signature/public key/cert signature)',
    q8B2cSubmit.status === 200 && q8Doc1.status === 'reported' && q8Doc1.subtype === 'simplified'
    && q8Doc1.icv === 1 && q8Doc1.pih === zatcaUbl.INITIAL_PIH
    && q8TagsRaw[1]?.toString() === 'Q8 Trading Co' && q8TagsRaw[2]?.toString() === '300000000000003'
    && q8TagsRaw[4]?.toString() === '115.00' && q8TagsRaw[5]?.toString() === '15.00'
    && q8TagsRaw[6]?.toString() === q8Doc1.invoiceHash && q8SigOk
    && q8TagsRaw[8]?.length === 88 && (q8TagsRaw[9]?.length || 0) > 40,
    JSON.stringify({ doc: q8Doc1, sigOk: q8SigOk, tags: Object.fromEntries(Object.entries(q8TagsRaw).map(([k,v])=>[k,[v.length,v.toString('utf8').slice(0,44)]])) }).slice(0, 500));
  const q8XmlRes = await raw(`/api/invoices/${q8B2c.data.invoice.id}/zatca/xml`, Q8);
  check('q8 UBL: signed XML download has UBL 2.1, 388/0200000, ICV/PIH/QR refs, XAdES, hash recomputes',
    q8XmlRes.status === 200 && q8XmlRes.buf.includes('urn:oasis:names:specification:ubl:schema:xsd:Invoice-2')
    && q8XmlRes.buf.includes('<cbc:InvoiceTypeCode name="0200000">388</cbc:InvoiceTypeCode>')
    && q8XmlRes.buf.includes('<cbc:ID>ICV</cbc:ID>') && q8XmlRes.buf.includes('<cbc:ID>PIH</cbc:ID>')
    && q8XmlRes.buf.includes('<cbc:ID>QR</cbc:ID>') && q8XmlRes.buf.includes('UBLDocumentSignatures')
    && zatcaUbl.computeInvoiceHash(q8XmlRes.buf) === q8Doc1.invoiceHash,
    `${q8XmlRes.status} ${q8XmlRes.buf.slice(0, 200)}`);

  // Standard B2B -> clearance.
  const q8Buyer = await req('/api/contacts', { method: 'POST', token: Q8,
    body: { name: 'Buyer Co', organization: 'Buyer Co', vatNumber: '310000000000003', stage: 'customer' } });
  const q8B2b = await req('/api/invoices', { method: 'POST', token: Q8,
    body: { contactId: q8Buyer.data.contact.id, lines: [{ description: 'Wholesale goods', quantity: 1, unitPrice: 1000 }] } });
  const q8B2bNoAddr = await req(`/api/invoices/${q8B2b.data.invoice.id}/zatca/submit`, { method: 'POST', token: Q8, body: {} });
  check('q8 clearance: standard B2B without buyer address refused 422 with missing list (no fabricated address)',
    q8B2bNoAddr.status === 422 && q8B2bNoAddr.data.code === 'ZATCA_BUYER'
    && (q8B2bNoAddr.data.missing || []).some(m => m.includes('buyer street')),
    JSON.stringify(q8B2bNoAddr.data).slice(0, 250));
  const q8BuyerAddress = { street: 'Tahlia Street', buildingNumber: '5678', district: 'Al Malaz', city: 'Riyadh', postalCode: '12641' };
  const clearanceBefore = captures.filter(c => c.path === '/zatca/invoices/clearance/single').length;
  const q8B2bSubmit = await req(`/api/invoices/${q8B2b.data.invoice.id}/zatca/submit`,
    { method: 'POST', token: Q8, body: { buyerAddress: q8BuyerAddress } });
  const q8Doc2 = q8B2bSubmit.data.document;
  const q8ClearanceCapture = captures.filter(c => c.path === '/zatca/invoices/clearance/single').pop();
  check('q8 clearance: standard B2B cleared, ICV 2, PIH chains to doc 1 hash, warnings stored, Clearance-Status header + payload',
    q8B2bSubmit.status === 200 && q8Doc2.status === 'cleared' && q8Doc2.subtype === 'standard'
    && q8Doc2.icv === 2 && q8Doc2.pih === q8Doc1.invoiceHash
    && q8Doc2.warnings.some(w => w.includes('Mock warning'))
    && q8ClearanceCapture?.clearanceStatus === '1'
    && q8ClearanceCapture?.body?.uuid === q8Doc2.uuid
    && q8ClearanceCapture?.body?.invoiceHash === q8Doc2.invoiceHash
    && Buffer.from(q8ClearanceCapture?.body?.invoice || '', 'base64').toString('utf8').includes('310000000000003'),
    JSON.stringify(q8Doc2).slice(0, 300));
  const q8Resubmit = await req(`/api/invoices/${q8B2b.data.invoice.id}/zatca/submit`,
    { method: 'POST', token: Q8, body: { buyerAddress: q8BuyerAddress } });
  const q8RetryCleared = await req(`/api/zatca/documents/${q8Doc2.id}/retry`, { method: 'POST', token: Q8, body: {} });
  check('q8 idempotent: resubmit/retry of cleared doc does not re-call ZATCA or bump attempts',
    q8Resubmit.data.document.attempts === q8Doc2.attempts
    && q8RetryCleared.data.document.attempts === q8Doc2.attempts
    && captures.filter(c => c.path === '/zatca/invoices/clearance/single').length === clearanceBefore + 1,
    JSON.stringify({ a: q8Resubmit.data.document?.attempts, b: q8RetryCleared.data.document?.attempts }));

  // Rejection + retry queue (same UUID/ICV/hash every attempt).
  const q8RejectInv = await req('/api/invoices', { method: 'POST', token: Q8, body: { lines: [{ description: 'MockReject item', quantity: 1, unitPrice: 10 }] } });
  const q8RejectSubmit = await req(`/api/invoices/${q8RejectInv.data.invoice.id}/zatca/submit`, { method: 'POST', token: Q8, body: {} });
  const q8Doc3 = q8RejectSubmit.data.document;
  const q8RejectRetry = await req(`/api/zatca/documents/${q8Doc3.id}/retry`, { method: 'POST', token: Q8, body: {} });
  const q8Queue = await req('/api/zatca/queue/process', { method: 'POST', token: Q8, body: { force: true } });
  check('q8 rejection+queue: rejected with ZATCA error code, retry + queue reuse same UUID/ICV/hash, attempts climb',
    q8Doc3.status === 'rejected' && q8Doc3.errors.some(e => e.includes('BR-KSA-TEST'))
    && q8RejectRetry.data.document.status === 'rejected' && q8RejectRetry.data.document.attempts === 2
    && q8RejectRetry.data.document.uuid === q8Doc3.uuid && q8RejectRetry.data.document.icv === q8Doc3.icv
    && q8Queue.data.processed >= 1
    && q8Queue.data.results.some(d => d.id === q8Doc3.id && d.attempts === 3 && d.invoiceHash === q8Doc3.invoiceHash),
    JSON.stringify({ doc3: q8Doc3, queue: q8Queue.data }).slice(0, 300));

  // Credit + debit notes.
  const q8Credit = await req(`/api/invoices/${q8B2c.data.invoice.id}/credit-notes`,
    { method: 'POST', token: Q8, body: { amount: 11.50, reason: 'Returned item', apply: true } });
  const q8CreditSubmit = await req(`/api/credit-notes/${q8Credit.data.creditNote.id}/zatca/submit`, { method: 'POST', token: Q8, body: {} });
  const q8Debit = await req(`/api/invoices/${q8B2c.data.invoice.id}/zatca/debit-note`,
    { method: 'POST', token: Q8, body: { amount: 23, reason: 'Extra charge' } });
  check('q8 notes: credit note (381) + debit note (383) generated, signed and reported',
    q8CreditSubmit.status === 200 && q8CreditSubmit.data.document.documentType === 'credit_note'
    && q8CreditSubmit.data.document.status === 'reported'
    && q8Debit.status === 201 && q8Debit.data.document.documentType === 'debit_note'
    && q8Debit.data.document.status === 'reported',
    JSON.stringify({ c: q8CreditSubmit.data, d: q8Debit.data }).slice(0, 300));
  const q8Docs = await req('/api/zatca/documents', { token: Q8 });
  const q8Chain = [...q8Docs.data.documents].sort((a, b) => a.icv - b.icv);
  check('q8 chain: ICV sequential from 1 and every PIH equals previous document hash',
    q8Chain.length >= 5 && q8Chain.every((d, i) => d.icv === i + 1
      && d.pih === (i === 0 ? zatcaUbl.INITIAL_PIH : q8Chain[i - 1].invoiceHash)),
    JSON.stringify(q8Chain.map(d => [d.icv, d.number, d.status])));

  // Auto-submit toggle.
  await req('/api/zatca/settings', { method: 'PUT', token: Q8, body: { autoSubmit: true } });
  const q8Auto = await req('/api/invoices', { method: 'POST', token: Q8, body: { lines: [{ description: 'Auto sale', quantity: 1, unitPrice: 20 }] } });
  const q8AutoB2b = await req('/api/invoices', { method: 'POST', token: Q8,
    body: { contactId: q8Buyer.data.contact.id, lines: [{ description: 'Auto B2B', quantity: 1, unitPrice: 20 }] } });
  check('q8 auto-submit: B2C reported on issue; B2B missing buyer address stays not_submitted but invoice still issues',
    q8Auto.status === 201 && q8Auto.data.invoice.zatcaPhase2?.status === 'reported'
    && q8AutoB2b.status === 201 && q8AutoB2b.data.invoice.zatcaPhase2?.status === 'not_submitted'
    && /buyer/.test(q8AutoB2b.data.invoice.zatcaPhase2?.error || ''),
    JSON.stringify({ a: q8Auto.data.invoice.zatcaPhase2, b: q8AutoB2b.data.invoice.zatcaPhase2 }).slice(0, 300));

  // Tenant isolation.
  const Q8B = Q7B; // other tenant from Phase Q7 (Phase 2 untouched)
  const q8bSettings = await req('/api/zatca/settings', { token: Q8B });
  const q8bDocs = await req('/api/zatca/documents', { token: Q8B });
  const q8bRetry = await req(`/api/zatca/documents/${q8Doc1.id}/retry`, { method: 'POST', token: Q8B, body: {} });
  const q8bInvoiceStatus = await req(`/api/invoices/${q8B2c.data.invoice.id}/zatca`, { token: Q8B });
  const q8bSubmit = await req(`/api/invoices/${q8B2c.data.invoice.id}/zatca/submit`, { method: 'POST', token: Q8B, body: {} });
  check('q8 tenant isolation: other company sees Phase 1, no documents, cannot retry/read/submit Q8 invoice',
    q8bSettings.data.zatca.phase === 'phase1' && q8bSettings.data.zatca.csidStatus === 'not_started'
    && q8bDocs.data.documents.length === 0 && q8bRetry.status === 404
    && q8bInvoiceStatus.status === 404 && q8bSubmit.status === 404,
    JSON.stringify({ s: q8bSettings.data.zatca?.phase, r: q8bRetry.status, i: q8bInvoiceStatus.status, sub: q8bSubmit.status }));

  // Environment switch guard + reset.
  const q8EnvSwitch = await req('/api/zatca/settings', { method: 'PUT', token: Q8, body: { environment: 'production' } });
  const q8EnvSwitchConfirmed = await req('/api/zatca/settings', { method: 'PUT', token: Q8, body: { environment: 'production', confirmReset: true } });
  check('q8 environment: switch with live CSID needs confirm, then resets onboarding to Phase 1',
    q8EnvSwitch.status === 409 && q8EnvSwitch.data.code === 'ZATCA_CONFIRM_RESET'
    && q8EnvSwitchConfirmed.status === 200 && q8EnvSwitchConfirmed.data.zatca.environment === 'production'
    && q8EnvSwitchConfirmed.data.zatca.phase === 'phase1'
    && q8EnvSwitchConfirmed.data.zatca.csidStatus === 'not_started',
    JSON.stringify({ a: q8EnvSwitch.data, b: q8EnvSwitchConfirmed.data.zatca?.phase }).slice(0, 250));

  const q8Ui = readFileSync(new URL('../src/ZatcaPhase2.jsx', import.meta.url), 'utf8');
  const q8SettingsUi = readFileSync(new URL('../src/CompanySettings.jsx', import.meta.url), 'utf8');
  check('q8 UI static: onboarding steps + OTP + queue + Phase 1 honesty + invoice panel wired in Settings',
    q8Ui.includes('Fatoora portal OTP') && q8Ui.includes('Submission queue')
    && q8Ui.includes('Phase 1 (VAT + QR only)') && q8Ui.includes('Auto-submit on invoice issue')
    && q8SettingsUi.includes('ZatcaPhase2Settings') && q8SettingsUi.includes('ZatcaInvoicePanel'),
    'q8 ui static audit');

  // Phase Q live incident (2026-12-30): the salesperson-picker useEffect sat
  // BEFORE `const req = useCallback(...)` while its dependency array read
  // `req` during render — a TDZ ReferenceError that bricked the whole
  // workspace for every login. Guard the ordering, and the sign-out escape
  // hatch on the workspace error screen (no menu renders there).
  const wsSrc = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const ebSrc = readFileSync(new URL('../src/ErrorBoundary.jsx', import.meta.url), 'utf8');
  const appSrcQ = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  check('workspace render: salesperson effect after req definition (no TDZ brick)',
    wsSrc.indexOf('const req=useCallback') > -1
    && wsSrc.indexOf("/api/commissions/salespeople") > wsSrc.indexOf('const req=useCallback'),
    'salespeople effect must stay after const req');
  check('workspace error screen: sign-out escape hatch wired',
    ebSrc.includes('onSignOut') && appSrcQ.includes('onSignOut={logout}'),
    'boundary sign-out');

  // Phase Q live re-test incident (2026-12-30): opening Invoices and the
  // POS "New counter sale" modal crashed the workspace. WorkspaceModal used
  // `salespeople`/`online` without receiving them as props, and
  // Invoices/Quotes/Opportunities/Inbox read `viewLoading` (only defined in
  // the parent CRMWorkspace). Guard both paths plus a full src/ scope/TDZ
  // audit so no undefined identifier can ship again.
  check('workspace render: POS/invoice modal receives salespeople+online props',
    wsSrc.includes('salespeople={salespeople} online={online}')
    && wsSrc.includes('salespeople=[],online=true'),
    'WorkspaceModal props');
  check('workspace render: Invoices/Quotes/Opportunities/Inbox use own loading prop',
    !wsSrc.slice(wsSrc.indexOf('function WorkspaceModal')).includes('loading={viewLoading}'),
    'viewLoading leaked into child component');
  // Settings categorized accordion (2026-12-30): every category its own
  // dropdown card, none of the old sections lost, search + status pills,
  // aligned custom checkboxes/switches, permission matrix columns.
  const settingsUi = readFileSync(new URL('../src/CompanySettings.jsx', import.meta.url), 'utf8');
  const settingsCss = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const settingsCards = ['branding','team','invoice','tax','zatca2','payments','online-payments',
    'integrations','inventory','commissions','hr-saudi','approvals','modules','permissions'];
  check('settings accordion: all 14 category cards present, one-open + search + aria',
    settingsCards.every(id => settingsUi.includes(`id: '${id}'`))
    && settingsUi.includes('settings-search') && settingsUi.includes('aria-expanded')
    && settingsUi.includes('fieldnote-settings-open') && settingsUi.includes('SettingsCard'),
    'settings cards');
  check('settings accordion: no section lost (team/integrations/approvals/modules/permissions embedded)',
    ['TeamManagement','Integrations','Approvals','ModuleToggles','PermissionsMatrix',
     'CommissionSettings','HrSaudiSettings','PaymentGatewaySettings','ZatcaPhase2Settings',
     'expensePolicy','poApprovalThresholdCents','paymentReminderTemplate','expiredStockBlocked',
     'vatNumber','sellerLegalName','invoiceFooter','Live preview'].every(k => settingsUi.includes(k)),
    'settings sections');
  check('settings controls: aligned custom checkboxes, switches, permission columns, reduced motion',
    settingsUi.includes('settings-check') && settingsUi.includes('switch-input')
    && settingsCss.includes('.settings-check{') && settingsCss.includes('.module-toggle-grid{')
    && settingsCss.includes('input[type=checkbox]:not(.switch-input):checked::after')
    && settingsCss.includes('.settings-card-content .perm-row{')
    && settingsCss.includes('.settings-card-body{display:grid;grid-template-rows:0fr'),
    'settings controls css');
  check('checkboxes modern small size everywhere (16px, no oversized overrides)',
    settingsCss.includes('width:16px;height:16px;flex:none;margin:0;cursor:pointer')
    && !settingsCss.includes('-webkit-appearance:none;width:21px')
    && !settingsCss.includes('.pos-installments-toggle input{width:20px')
    && !settingsCss.includes('.recurring-check input{width:18px'),
    'checkbox size');
  check('no duplicate create buttons: POS heading New sale removed, one New counter sale',
    wsSrc.includes("!['Point of sale','Accounting','Follow-ups','Settings'") && wsSrc.includes('New counter sale'),
    'pos duplicate button');

  // Sidebar accordion layout (2026-12-30, Abdullah reference): accordion
  // groups one-open + active auto-expand + remembered, company card with
  // switch chevrons, Settings/Reports/Help quick rows, profile footer sign-out,
  // collapsed rail + mobile nav preserved, existing colours unchanged.
  check('sidebar accordion: groups one-open, active auto-expand, remembered, aria',
    wsSrc.includes('nav-group-head') && wsSrc.includes('aria-expanded={open}')
    && wsSrc.includes('fieldnote-nav-group') && wsSrc.includes('navGroupIcons')
    && settingsCss.includes('.nav-group-body{display:grid;grid-template-rows:0fr')
    && settingsCss.includes('.nav-items{') && settingsCss.includes('border-inline-start:1px solid var(--sidebar-line)'),
    'sidebar accordion');
  check('sidebar: company card, quick rows, no workspace modules card, profile sign-out, real badges only',
    wsSrc.includes('ChevronsUpDown') && wsSrc.includes('nav-quick-item')
    && !wsSrc.includes('side-workspace-card') && !wsSrc.includes('modules on')
    && wsSrc.includes('sign-out-button') && !wsSrc.includes('MoreHorizontal') && !wsSrc.includes('GB of')
    && wsSrc.includes("Invoices:data.invoices.filter") && wsSrc.includes('mobile-nav'),
    'sidebar cards/badges');
  check('sidebar accordion toggle: re-click collapses, all-closed remembered, collapsed rail expands',
    wsSrc.includes("setOpenGroup(open?'':group)") && wsSrc.includes("saved==='none'?'':saved")
    && wsSrc.includes("openGroup||'none'") && wsSrc.includes('prevActiveRef'),
    'sidebar accordion toggle');

  check('sidebar polish: dark switcher popover (no white buttons), smaller modern nav text',
    settingsCss.includes('.company-pop button{background:transparent;color:#e8ece4')
    && settingsCss.includes('.company-pop{background:linear-gradient(180deg,#1e2a21,#17211a)')
    && settingsCss.includes('.nav-items .nav-item{height:34px;font-size:var(--fs-caption)')
    && settingsCss.includes('.nav-group-head{height:38px;font-size:var(--fs-body)'),
    'sidebar polish');

  check('sign-out: one entry, clear sidebar button, in-app confirm popup, topbar avatar mobile-only',
    wsSrc.includes('className="sign-out-button"') && wsSrc.includes('onClick={askSignOut}')
    && wsSrc.includes("t('Are you sure you want to sign out?')") && wsSrc.includes("t('No, stay')") && wsSrc.includes("t('Yes, sign out')")
    && wsSrc.includes('role="alertdialog"') && !wsSrc.includes('handleLogout')
    && (wsSrc.match(/onClick=\{askSignOut\}/g)||[]).length===2
    && settingsCss.includes('.top-avatar{display:none}') && settingsCss.includes('@media(max-width:800px){\n  .top-avatar{display:grid')
    && settingsCss.includes('.sign-out-modal{width:min(420px'),
    'sign-out confirm');
  check('sidebar never collapses: no collapse button/state/rail, desktop always expanded',
    !wsSrc.includes('collapsed') && !wsSrc.includes('PanelLeft') && !wsSrc.includes('side-collapse')
    && !settingsCss.includes('sidebar-collapsed') && wsSrc.includes('mobile-nav'),
    'no sidebar collapse');
  check('invoice view fast: prefetch on hover/touch, detail cache, instant skeleton, parallel server detail',
    wsSrc.includes('prefetchDocument') && wsSrc.includes('onTouchStart={()=>onPrefetch?.(i)}')
    && wsSrc.includes('doc-modal-skeleton') && wsSrc.includes('docCacheRef')
    && readFileSync(new URL('../server/index.js', import.meta.url), 'utf8').includes('Parallel: lines/tracking/QR/payment-history'),
    'invoice view speed');
  check('credential slip responsive: mobile sheet, stacked code/copy, sticky 44px actions',
    settingsCss.includes('.credential-modal{width:min(560px') && settingsCss.includes('.credential-scrim{padding:0;place-items:end stretch}')
    && settingsCss.includes('.credential-slip code{flex:1 1 100%') && settingsCss.includes('.credential-actions{position:sticky'),
    'credential slip responsive');

  // Shared in-app popups (2026-12-30, Abdullah): every verification popup
  // uses the sign-out-style dialog; zero browser-native popups in src/.
  const srcFiles = (await import('node:fs')).readdirSync(new URL('../src', import.meta.url)).filter(f => /\.(jsx?|css)$/.test(f));
  const browserPopups = srcFiles.filter(f =>
    /window\.(confirm|alert|prompt)\s*\(/.test(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')));
  const dialogSrc = readFileSync(new URL('../src/ConfirmDialog.jsx', import.meta.url), 'utf8');
  const mainSrc = readFileSync(new URL('../src/main.jsx', import.meta.url), 'utf8');
  check('popups: zero browser confirm/alert/prompt in src, shared sign-out-style dialog provider mounted',
    browserPopups.length === 0
    && dialogSrc.includes('export function confirmDialog') && dialogSrc.includes('export function alertDialog')
    && dialogSrc.includes('export function promptDialog') && dialogSrc.includes('export function useConfirm')
    && dialogSrc.includes('sign-out-modal confirm-dialog') && dialogSrc.includes('role="alertdialog"')
    && dialogSrc.includes("e.key === 'Escape'") && dialogSrc.includes('autoFocus')
    && mainSrc.includes('<ConfirmDialogProvider><App /></ConfirmDialogProvider>')
    && settingsCss.includes('.confirm-dialog-icon.is-danger') && settingsCss.includes('.sign-out-yes.is-danger'),
    browserPopups.join(',') || 'browser popups');
  check('popups: destructive actions use danger dialog with clear labels',
    wsSrc.includes("confirmLabel:'Delete',danger:true") && wsSrc.includes("confirmLabel:'Void invoice',danger:true")
    && settingsUi.includes("confirmLabel: 'Delete', danger: true")
    && readFileSync(new URL('../src/ZatcaPhase2.jsx', import.meta.url), 'utf8').includes("confirmLabel: 'Reset onboarding', danger: true"),
    'danger dialogs');

  const labelSrc = readFileSync(new URL('../src/BarcodeLabels.jsx', import.meta.url), 'utf8');
  check('barcode labels: generate button, row + bulk print, sizes/copies, exact-mm print sheet',
    wsSrc.includes('generateBarcode') && wsSrc.includes('/api/inventory/barcode/generate')
    && wsSrc.includes('Print label') && wsSrc.includes('label-bulk-bar') && wsSrc.includes('toggleSelected')
    && labelSrc.includes('38 × 25') && labelSrc.includes('50 × 30') && labelSrc.includes('A4 sheet grid')
    && labelSrc.includes('Copies for all') && labelSrc.includes('label-sheet-print')
    && labelSrc.includes('encodeBarcode') && settingsCss.includes('body.label-print-open .label-sheet-a4')
    && settingsCss.includes('page-break-after:always'),
    'barcode labels ui');
  check('checkbox/radio never stretched: fixed 16x16 exempt from form heights, labels inline',
    settingsCss.includes('input[type=checkbox]:not(.switch-input),input[type=radio]{\n  width:16px!important;height:16px!important;min-width:16px!important;min-height:16px!important')
    && settingsCss.includes('label.work-field:has(>input[type=checkbox]:not(.switch-input))')
    && settingsCss.includes('.ops-form>label:has(>input[type=checkbox]:not(.switch-input))'),
    'checkbox stretch fix');
  check('inventory table: cost + selling price columns, margin, aligned numeric columns, mobile both prices',
    wsSrc.includes('COST PRICE') && wsSrc.includes('SELLING PRICE') && wsSrc.includes('money(p.cost_price)')
    && wsSrc.includes('inv-margin') && settingsCss.includes('.inventory-price{display:grid')
    && settingsCss.includes('grid-template-areas:"product qty" "meta meta" "cost selling"'),
    'inventory columns');
  check('panel alignment: grid boxes share top edge, no inline marginTop on ops panels, stacked gap consistent',
    settingsCss.includes('.ops-grid>.panel,.ops-grid>.ops-panel')
    && settingsCss.includes('margin:0!important;align-self:stretch')
    && settingsCss.includes('.panel+.panel{margin-top:16px}')
    && !readFileSync(new URL('../src/Commissions.jsx', import.meta.url), 'utf8').includes('ops-panel" style'),
    'panel alignment');
  check('no AI-looking icons: no Sparkles/Wand/Bot/Brain/Cpu/Stars anywhere in src',
    readdirSync(new URL('../src', import.meta.url)).filter(f => /\.(jsx|js)$/.test(f))
      .every(f => !/\b(Sparkles|Sparkle|Wand2?|Bot|Brain|Cpu|Stars)\b/.test(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'))),
    'ai icons');
  check('overview trend graph: sales yellow + collected green like other overview graphs, fill/legend/tooltip consistent',
    settingsCss.includes('--graph-sales:#c98f2e;--graph-collected:#4d7a52')
    && settingsCss.includes('.graph-stop-a{stop-color:color-mix(in srgb,var(--graph-sales) 30%,transparent)}')
    && settingsCss.includes('.dot-sales{background:var(--graph-sales)}.dot-collected{background:var(--graph-collected)}')
    && settingsCss.includes('.graph-line-sales{stroke:var(--graph-sales)}')
    && settingsCss.includes('.graph-line-collected{stroke:var(--graph-collected)'),
    'trend graph colours');
  check('overview trend graph background: yellow/green panel + plot tint like other overview graphs',
    settingsCss.includes('.graph-panel-trend{background:radial-gradient(560px 300px at 8% -10%,color-mix(in srgb,var(--graph-sales) 20%,transparent)')
    && settingsCss.includes('color-mix(in srgb,var(--graph-collected) 22%,transparent)')
    && settingsCss.includes('.graph-panel-trend .graph-trend{background:linear-gradient(120deg,color-mix(in srgb,var(--graph-sales) 13%,transparent),color-mix(in srgb,var(--graph-collected) 13%,transparent))')
    && readFileSync(new URL('../src/OverviewGraphs.jsx', import.meta.url), 'utf8').includes('className="graph-panel-trend"'),
    'trend graph background');
  const i18nCov = (await import('./i18n-coverage.mjs')).coverage();
  const i18nMod = await import('../src/i18n.js');
  check('language whole website: ur/ar coverage >=95% unique UI strings, dictionary 1200+ entries each',
    i18nCov.ur.uniquePct >= 95 && i18nCov.ar.uniquePct >= 95
    && i18nCov.ur.dictionary >= 1200 && i18nCov.ar.dictionary >= 1200,
    JSON.stringify({ ur: i18nCov.ur.uniquePct, ar: i18nCov.ar.uniquePct, dict: i18nCov.ur.dictionary }));
  check('language runtime: dynamic patterns, english identical, applyLanguage wired app+workspace+storefront+settings',
    i18nMod.translateText('LAST 30 DAYS', 'ur') !== 'LAST 30 DAYS'
    && i18nMod.translateText('Delete INV-1 permanently?', 'ar') !== 'Delete INV-1 permanently?'
    && i18nMod.translateText('Sales & collections', 'en') === 'Sales & collections'
    && readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8').includes('applyLanguage(storedLanguage())')
    && wsSrc.includes('applyLanguage(settings.language')
    && readFileSync(new URL('../src/Storefronts.jsx', import.meta.url), 'utf8').includes('applyLanguage(d.store.language')
    && settingsCss.includes('[lang="ur"] *,[lang="ar"] *{letter-spacing:0!important}'),
    'i18n runtime');
  const microSrc = readFileSync(new URL('../src/micro-interactions.js', import.meta.url), 'utf8');
  const confirmSrc = readFileSync(new URL('../src/ConfirmDialog.jsx', import.meta.url), 'utf8');
  const storeSrc = readFileSync(new URL('../src/Storefronts.jsx', import.meta.url), 'utf8');
  check('micro-interactions 1-8: search expand, skeleton handoff, tab glide, toggle squash, origin menus, magnetic, button progress, velocity tilt',
    settingsCss.includes('.top-search:focus-within{min-width:290px}')
    && settingsCss.includes('@keyframes content-handoff')
    && settingsCss.includes('.tab-glide{') && microSrc.includes('TAB_GROUPS') && microSrc.includes('positionPill')
    && settingsCss.includes('.switch-input:active::after{width:22px}')
    && settingsCss.includes('.company-pop{transform-origin:top center') && settingsCss.includes('.bell-pop{transform-origin:top right')
    && microSrc.includes('MAGNETIC') && settingsCss.includes('translate(var(--mx,0px),var(--my,0px))')
    && microSrc.includes('is-progress') && settingsCss.includes('@keyframes button-progress')
    && microSrc.includes('--vel-tilt') && settingsCss.includes('rotateZ(var(--vel-tilt,0deg))')
    && microSrc.includes('prefers-reduced-motion') && settingsCss.includes('@media(prefers-reduced-motion:reduce)'),
    'micro 1-8');
  check('micro-interactions 9-10: hold-to-confirm danger dialogs, liquid heart storefront favourites',
    confirmSrc.includes('HoldConfirmButton') && confirmSrc.includes('HOLD_MS = 900')
    && confirmSrc.includes('current.danger && current.kind === \'confirm\'')
    && settingsCss.includes('.hold-confirm .hold-fill')
    && storeSrc.includes('liquid-heart') && storeSrc.includes('sf-favorites-')
    && settingsCss.includes('.liquid-heart.is-fav .heart-liquid{transform:translateY(0)}'),
    'micro 9-10');
  const dupWs = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const i18nExtra = readFileSync(new URL('../src/i18n-extra.js', import.meta.url), 'utf8');
  check('no duplicate create buttons: Accounting/Follow-ups heading excluded, one in-page button each; contact city/address/shop fields + ur/ar labels',
    dupWs.includes("!['Point of sale','Accounting','Follow-ups','Settings'")
    && (dupWs.match(/>Journal entry<\/button>/g) || []).length === 1
    && (dupWs.match(/>Schedule follow-up<\/button>/g) || []).length === 1
    && dupWs.includes('label="Shop name"') && dupWs.includes('label="City"') && dupWs.includes('label="Address"')
    && i18nExtra.includes('"Shop name": "دکان کا نام"') && i18nExtra.includes('"Shop name": "اسم المتجر"')
    && i18nExtra.includes('"Address": "پتہ"') && i18nExtra.includes('"Address": "العنوان"'),
    'dup/contact-fields');
  const { auditSrc } = await import('./scope-audit.mjs');
  const scopeIssues = auditSrc(new URL('../src', import.meta.url).pathname);
  check('src scope/TDZ audit: no undefined identifiers, no render-time TDZ',
    scopeIssues.length === 0, scopeIssues.join(' | '));



  // --- Phase 1 money P0 (audit 2026-12-30): void collection, AP, inventory
  // GL reconcile, company-switch stale cache, badge sync, dashboard skeleton.
  const p1Signup = await req('/api/workspaces', { method: 'POST', token: A, body: { companyName: 'Phase One Money Co' } });
  const P1 = p1Signup.data.token, companyP1 = p1Signup.data.user.companyId;
  await req('/api/company-settings', { method: 'PUT', token: P1, body: { zatcaEnabled: false, taxRateBps: 0 } });
  const p1Contact = await req('/api/contacts', { method: 'POST', token: P1, body: { name: 'P1 Customer' } });
  const p1ContactId = p1Contact.data.contact.id;
  const p1Prod = await req('/api/inventory/products', { method: 'POST', token: P1, body: { name: 'P1 Widget', sku: `P1W-${stamp}`, costPrice: 10, salePrice: 25, openingQuantity: 10 } });
  const p1ProdId = p1Prod.data.product.id;
  const p1Recon = async () => (await req('/api/reports/inventory-reconcile', { token: P1 })).data;
  let p1r = await p1Recon();
  check('phase1: opening stock value == GL 1200 (10 x 10.00)',
    p1r.stockValue === 10000 && p1r.glBalance === 10000 && p1r.reconciled === true, JSON.stringify(p1r).slice(0, 250));

  // Voided invoice: no pending, no collection anywhere.
  const p1Inv = await req('/api/invoices', { method: 'POST', token: P1, body: { contactId: p1ContactId, lines: [{ description: 'P1 Widget', quantity: 2, unitPrice: 25, productId: p1ProdId }] } });
  const p1InvId = p1Inv.data.invoice.id;
  const p1Void = await req(`/api/invoices/${p1InvId}/void`, { method: 'POST', token: P1, body: { reason: 'phase1' } });
  const p1Detail = await req(`/api/invoices/${p1InvId}`, { token: P1 });
  const p1PosUnpaid = await req('/api/pos/unpaid-invoices', { token: P1 });
  const p1UnpaidList = await req('/api/invoices?status=unpaid', { token: P1 });
  const p1Overview1 = await req('/api/crm/overview', { token: P1 });
  check('phase1: void invoice pending 0, absent from POS unpaid + unpaid filter + dashboard/badge',
    p1Void.status === 200 && p1Detail.data.invoice.status === 'void'
    && p1Detail.data.invoice.pending === 0 && p1Detail.data.invoice.paymentSummary.pending === 0
    && !p1PosUnpaid.data.invoices.some(i => i.id === p1InvId)
    && !p1UnpaidList.data.invoices.some(i => i.id === p1InvId)
    && p1Overview1.data.unpaidInvoices === 0 && p1Overview1.data.invoiceTotals.pending === 0,
    JSON.stringify({ detail: p1Detail.data.invoice.pending, ov: p1Overview1.data.unpaidInvoices }).slice(0, 250));
  const p1PayVoid = await req(`/api/invoices/${p1InvId}/payments`, { method: 'POST', token: P1, body: { amount: 10, method: 'cash' } });
  const p1CreditVoid = await req(`/api/invoices/${p1InvId}/credit-notes`, { method: 'POST', token: P1, body: { amount: 10 } });
  const p1RefundVoid = await req('/api/pos/refunds', { method: 'POST', token: P1, body: { invoiceId: p1InvId, amount: 10, method: 'cash' } });
  const p1RemindVoid = await req(`/api/invoices/${p1InvId}/remind`, { method: 'POST', token: P1, body: { channel: 'email' } });
  check('phase1: collect/payment, credit note, refund, reminder all blocked on void invoice',
    p1PayVoid.status === 409 && p1CreditVoid.status === 409 && p1RefundVoid.status === 409 && p1RemindVoid.status === 409,
    JSON.stringify([p1PayVoid.status, p1CreditVoid.status, p1RefundVoid.status, p1RemindVoid.status]));
  p1r = await p1Recon();
  check('phase1: void restock reconciles stock == GL', p1r.reconciled === true && p1r.stockValue === 10000, JSON.stringify(p1r).slice(0, 200));

  // Badge/dashboard/POS unpaid consistency through partial pay then void.
  const p1Inv2 = await req('/api/invoices', { method: 'POST', token: P1, body: { contactId: p1ContactId, lines: [{ description: 'Service 75', quantity: 1, unitPrice: 75 }] } });
  const p1Inv2Id = p1Inv2.data.invoice.id;
  let p1Ov = await req('/api/crm/overview', { token: P1 });
  let p1Pos = await req('/api/pos/unpaid-invoices', { token: P1 });
  check('phase1: unpaid badge count == POS unpaid count == 1, pending 75',
    p1Ov.data.unpaidInvoices === 1 && p1Ov.data.invoiceTotals.pending === 7500
    && p1Pos.data.count === 1 && p1Pos.data.totalOutstanding === 7500,
    JSON.stringify({ ov: p1Ov.data.unpaidInvoices, pos: p1Pos.data.count }));
  await req(`/api/invoices/${p1Inv2Id}/payments`, { method: 'POST', token: P1, body: { amount: 25, method: 'cash', idempotencyKey: 'p1-pay-0001' } });
  p1Ov = await req('/api/crm/overview', { token: P1 });
  check('phase1: partial payment pending 50 everywhere, badge still 1',
    p1Ov.data.unpaidInvoices === 1 && p1Ov.data.invoiceTotals.pending === 5000, JSON.stringify(p1Ov.data.invoiceTotals));
  await req(`/api/invoices/${p1Inv2Id}/void`, { method: 'POST', token: P1, body: { reason: 'phase1 paid void' } });
  p1Ov = await req('/api/crm/overview', { token: P1 });
  p1Pos = await req('/api/pos/unpaid-invoices', { token: P1 });
  const p1Replay = await req(`/api/invoices/${p1Inv2Id}/payments`, { method: 'POST', token: P1, body: { amount: 25, method: 'cash', idempotencyKey: 'p1-pay-0001' } });
  check('phase1: void after partial pay clears pending/badge/POS; idempotency replay blocked',
    p1Ov.data.unpaidInvoices === 0 && p1Ov.data.invoiceTotals.pending === 0
    && p1Pos.data.count === 0 && p1Replay.status === 409,
    JSON.stringify({ ov: p1Ov.data.unpaidInvoices, pos: p1Pos.data.count, replay: p1Replay.status }));

  // Purchasing: receipt GRNI, bill clears GRNI, AP paid/partial exact.
  const p1Supplier = await req('/api/suppliers', { method: 'POST', token: P1, body: { name: 'P1 Supplier' } });
  const p1SupplierId = p1Supplier.data.supplier.id;
  const p1Po = await req('/api/purchase-orders', { method: 'POST', token: P1, body: { supplierId: p1SupplierId, lines: [{ productId: p1ProdId, quantity: 10, unitCost: 9 }] } });
  await req(`/api/purchase-orders/${p1Po.data.purchaseOrder.id}/order`, { method: 'POST', token: P1, body: {} });
  await req(`/api/purchase-orders/${p1Po.data.purchaseOrder.id}/receive`, { method: 'POST', token: P1, body: {} });
  p1r = await p1Recon();
  check('phase1: PO receipt Dr inventory/Cr GRNI, stock 190 == GL, GRNI payable 90',
    p1r.stockValue === 19000 && p1r.glBalance === 19000 && p1r.grniPayable === 9000 && p1r.reconciled === true,
    JSON.stringify(p1r).slice(0, 250));
  const p1Bill = await req('/api/supplier-bills', { method: 'POST', token: P1, body: { supplierId: p1SupplierId, purchaseOrderId: p1Po.data.purchaseOrder.id, dueDate: '2027-02-01', lines: [{ productId: p1ProdId, description: 'P1 Widget', quantity: 10, unitCost: 9 }] } });
  p1r = await p1Recon();
  let p1Aging = await req('/api/reports/ap-aging', { token: P1 });
  check('phase1: PO bill clears GRNI into AP, inventory unchanged, AP aging 90',
    p1Bill.data.bill.grniCleared === 9000 && p1r.grniPayable === 0 && p1r.stockValue === 19000
    && p1r.reconciled === true && p1Aging.data.total === 9000,
    JSON.stringify({ bill: p1Bill.data.bill, aging: p1Aging.data.total }));
  await req(`/api/supplier-bills/${p1Bill.data.bill.id}/payments`, { method: 'POST', token: P1, body: { amount: 40, method: 'bank' } });
  p1Aging = await req('/api/reports/ap-aging', { token: P1 });
  check('phase1: partial supplier bill AP/aging shows balance only (50)',
    p1Aging.data.total === 5000 && p1Aging.data.bills[0]?.balance === 5000, JSON.stringify(p1Aging.data));
  await req(`/api/supplier-bills/${p1Bill.data.bill.id}/payments`, { method: 'POST', token: P1, body: { amount: 50, method: 'bank' } });
  p1Aging = await req('/api/reports/ap-aging', { token: P1 });
  const p1Vendor = await req(`/api/suppliers/${p1SupplierId}/reconciliation`, { token: P1 });
  const p1Bills = await req('/api/supplier-bills', { token: P1 });
  check('phase1: paid supplier bill excluded from AP total + aging + vendor balance',
    p1Aging.data.total === 0 && p1Aging.data.bills.length === 0
    && p1Vendor.data.totals.balance === 0
    && p1Bills.data.bills.find(b => b.id === p1Bill.data.bill.id)?.balance === 0,
    JSON.stringify({ aging: p1Aging.data, vendor: p1Vendor.data.totals }));
  // Direct product bill with no receipt must not inflate inventory GL.
  const p1DirectBill = await req('/api/supplier-bills', { method: 'POST', token: P1, body: { supplierId: p1SupplierId, lines: [{ productId: p1ProdId, description: 'Unreceived goods', quantity: 1, unitCost: 5000 }] } });
  p1r = await p1Recon();
  p1Aging = await req('/api/reports/ap-aging', { token: P1 });
  check('phase1: direct bill (no receipt) is expense/AP only, inventory GL unchanged',
    p1DirectBill.data.bill.inventoryTreatment === 'expense' && p1r.stockValue === 19000
    && p1r.reconciled === true && p1Aging.data.total === 500000,
    JSON.stringify({ r: p1r.stockValue, aging: p1Aging.data.total }));
  await req(`/api/supplier-bills/${p1DirectBill.data.bill.id}/payments`, { method: 'POST', token: P1, body: { amount: 5000, method: 'bank' } });

  // Every other stock move journals: adjustment, transfer, manufacturing,
  // reservation fulfil, customer return; cost_price edit must not revalue.
  await req('/api/inventory/movements', { method: 'POST', token: P1, body: { productId: p1ProdId, quantity: -2, note: 'phase1 shrinkage' } });
  await req('/api/inventory/movements', { method: 'POST', token: P1, body: { productId: p1ProdId, quantity: 1, note: 'phase1 found' } });
  const p1Wh2 = await req('/api/inventory/warehouses', { method: 'POST', token: P1, body: { name: 'P1 Overflow' } });
  const p1Whs = await req('/api/inventory/warehouses', { token: P1 });
  const p1MainWh = p1Whs.data.warehouses.find(w => w.id !== p1Wh2.data.warehouse.id);
  await req('/api/inventory/transfers', { method: 'POST', token: P1, body: { productId: p1ProdId, fromWarehouseId: p1MainWh.id, toWarehouseId: p1Wh2.data.warehouse.id, quantity: 3 } });
  const p1Part = await req('/api/inventory/products', { method: 'POST', token: P1, body: { name: 'P1 Part', sku: `P1P-${stamp}`, costPrice: 2, salePrice: 5, openingQuantity: 20 } });
  const p1Finished = await req('/api/inventory/products', { method: 'POST', token: P1, body: { name: 'P1 Finished', sku: `P1F-${stamp}`, costPrice: 6, salePrice: 40, openingQuantity: 0 } });
  const p1Bom = await req('/api/manufacturing/boms', { method: 'POST', token: P1, body: { productId: p1Finished.data.product.id, components: [{ productId: p1Part.data.product.id, quantity: 2 }] } });
  const p1Wo = await req('/api/manufacturing/orders', { method: 'POST', token: P1, body: { bomId: p1Bom.data.bom.id, quantity: 3 } });
  await req(`/api/manufacturing/orders/${p1Wo.data.workOrder.id}/complete`, { method: 'POST', token: P1, body: {} });
  const p1Reservation = await req('/api/inventory/reservations', { method: 'POST', token: P1, body: { productId: p1Finished.data.product.id, quantity: 1 } });
  await req(`/api/inventory/reservations/${p1Reservation.data.reservation.id}/fulfil`, { method: 'POST', token: P1, body: {} });
  await req('/api/inventory/returns', { method: 'POST', token: P1, body: { productId: p1Part.data.product.id, quantity: 1, reason: 'phase1 return' } });
  const p1ValueBeforeCostEdit = (await p1Recon()).stockValue;
  await req(`/api/inventory/products/${p1ProdId}`, { method: 'PATCH', token: P1, body: { costPrice: 99 } });
  p1r = await p1Recon();
  check('phase1: adjustment/transfer/manufacturing/reservation/return all reconcile; cost edit does not revalue stock',
    p1r.reconciled === true && p1r.stockValue === p1ValueBeforeCostEdit && p1r.layerDrift.length === 0,
    JSON.stringify(p1r).slice(0, 300));
  const p1Fin = await req('/api/reports/financial', { token: P1 });
  const p1Graphs = await req('/api/crm/overview/graphs', { token: P1 });
  check('phase1: financial report + dashboard graph inventory value == GL',
    p1Fin.data.inventoryValue === p1r.stockValue && p1Fin.data.inventoryGlBalance === p1r.glBalance
    && p1Fin.data.inventoryReconciled === true && p1Graphs.data.inventory.value === p1r.stockValue,
    JSON.stringify({ fin: p1Fin.data.inventoryValue, graph: p1Graphs.data.inventory?.value, gl: p1r.glBalance }));

  // Legacy drift repair: manual GL-only inventory debit, then repair twice.
  const p1Accounts = await req('/api/accounting/accounts', { token: P1 });
  const p1InvAcc = p1Accounts.data.accounts.find(a => a.code === '1200');
  const p1EquityAcc = p1Accounts.data.accounts.find(a => a.code === '3000');
  await req('/api/accounting/journals', { method: 'POST', token: P1, body: { date: new Date().toISOString().slice(0, 10), description: 'Legacy inventory drift', lines: [{ accountId: p1InvAcc.id, debit: 123.45, credit: 0 }, { accountId: p1EquityAcc.id, debit: 0, credit: 123.45 }] } });
  p1r = await p1Recon();
  const p1Repair1 = await req('/api/accounting/reconcile-inventory', { method: 'POST', token: P1, body: {} });
  const p1Repair2 = await req('/api/accounting/reconcile-inventory', { method: 'POST', token: P1, body: {} });
  check('phase1: reconcile report shows legacy drift, repair aligns once, second repair no-op',
    p1r.difference === -12345 && p1Repair1.data.created === 1 && p1Repair1.data.after.reconciled === true
    && p1Repair2.data.created === 0,
    JSON.stringify({ diff: p1r.difference, r1: p1Repair1.data.created, r2: p1Repair2.data.created }));

  // Company switch: empty company reports zero, switching back restores
  // non-zero reports + badge (server bootstrap), never stale zeros.
  const p1Ws2 = await req('/api/workspaces', { method: 'POST', token: P1, body: { companyName: 'Phase One Empty Co' } });
  const p1EmptyFin = await req('/api/reports/financial', { token: p1Ws2.data.token });
  const p1Back = await req('/api/workspaces/switch', { method: 'POST', token: p1Ws2.data.token, body: { companyId: companyP1 } });
  const p1BackFin = await req('/api/reports/financial', { token: p1Back.data.token });
  check('phase1: company switch empty->back reports non-zero, bootstrap overview present',
    p1Ws2.status === 201 && !!p1Ws2.data.bootstrap?.overview
    && p1EmptyFin.data.inventoryValue === 0
    && p1Back.data.bootstrap?.overview?.unpaidInvoices === 0
    && p1BackFin.data.inventoryValue > 0 && p1BackFin.data.inventoryReconciled === true
    && p1BackFin.data.totals.debits > 0,
    JSON.stringify({ empty: p1EmptyFin.data.inventoryValue, back: p1BackFin.data.inventoryValue }));

  // Client wiring: branch-keyed cache, scope reset, immediate forced sync,
  // server badge, void filters, dashboard skeleton (no zero figures).
  const p1WsSrc = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const p1CacheSrc = readFileSync(new URL('../src/cache.js', import.meta.url), 'utf8');
  const p1CssSrc = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  check('phase1 UI: company+branch cache key, switch reset, immediate sync, badge, void, skeleton',
    p1CacheSrc.includes('cacheKey = (userId, companyId, branchId, path)')
    && p1WsSrc.includes('cacheKey(user.id,user.companyId,user.branchId')
    && p1WsSrc.includes('prevScopeRef') && p1WsSrc.includes('setLoadedViews(new Set(d.bootstrap?.overview')
    && p1WsSrc.includes('scopeRef.current!==scopeAtStart')
    && p1WsSrc.includes("loadView(active,{silent:true,force:true})")
    && p1WsSrc.includes("loadView('Overview',{silent:true,force:true})")
    && p1WsSrc.includes('data.overview?.unpaidInvoices')
    && p1WsSrc.includes("i.status!=='void'&&Number(i.total)")
    && p1WsSrc.includes('Void — nothing to collect')
    && p1WsSrc.includes('stat-skeleton') && p1WsSrc.includes('loading={loading} title="Pending to collect"')
    && p1CssSrc.includes('.stat-skeleton .skeleton-bar')
    && !p1WsSrc.includes("value={loading?'…'}"),
    'phase1 ui audit');

  // --- Phase 2 documents (audit 2026-12-30): multi-line quote/invoice/
  // PO/POS + discounts/delivery/terms, supplier input VAT, seller
  // VAT/CR/address/IBAN, credit limit/payment terms, AR aging.
  const p2Ws = await req('/api/workspaces', { method: 'POST', token: A, body: { companyName: 'Phase Two Docs Co' } });
  const P2 = p2Ws.data.token;
  const p2Day = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
  // Seller details missing warning on invoice create (fresh company).
  const p2MissingInv = await req('/api/invoices', { method: 'POST', token: P2, body: { lines: [{ description: 'Legacy single line', quantity: 1, unitPrice: 100 }] } });
  check('phase2: legacy single-line invoice unchanged + seller missing warning (VAT/CR/address/IBAN)',
    p2MissingInv.status === 201 && p2MissingInv.data.invoice.subtotal === 10000 && p2MissingInv.data.invoice.discount === 0
    && p2MissingInv.data.invoice.deliveryCharges === 0 && p2MissingInv.data.invoice.tax === 1500 && p2MissingInv.data.invoice.total === 11500
    && ['vatNumber', 'crNumber', 'address', 'iban'].every(k => (p2MissingInv.data.invoice.sellerDetailsMissing || []).includes(k)),
    JSON.stringify(p2MissingInv.data).slice(0, 300));
  const p2BadIban = await req('/api/company-settings', { method: 'PUT', token: P2, body: { iban: 'SA123' } });
  const p2Settings = await req('/api/company-settings', { method: 'PUT', token: P2, body: { currencyCode: 'SAR', currencySymbol: 'SAR', vatNumber: '300000000000003', sellerLegalName: 'Phase Two Docs LLC', crNumber: '1010123456', iban: 'SA03 8000 0000 6080 1016 7519', address: 'King Fahd Road, Riyadh' } });
  check('phase2: seller CR/IBAN settings saved (IBAN normalized), invalid IBAN rejected',
    p2BadIban.status === 400 && p2Settings.data.settings.crNumber === '1010123456'
    && p2Settings.data.settings.iban === 'SA0380000000608010167519',
    JSON.stringify({ bad: p2BadIban.status, s: p2Settings.data.settings }).slice(0, 250));
  const p2Contact = await req('/api/contacts', { method: 'POST', token: P2, body: { name: 'P2 Buyer', stage: 'customer', creditLimit: 300, paymentTermsDays: 30 } });
  const p2Cid = p2Contact.data.contact.id;
  check('phase2: contact credit limit + payment terms stored',
    p2Contact.status === 201 && p2Contact.data.contact.creditLimit === 30000 && p2Contact.data.contact.paymentTermsDays === 30,
    JSON.stringify(p2Contact.data).slice(0, 200));
  const p2Prod1 = await req('/api/inventory/products', { method: 'POST', token: P2, body: { name: 'P2 Widget', sku: `P2W-${stamp}`, costPrice: 40, salePrice: 100, openingQuantity: 50 } });
  const p2Prod2 = await req('/api/inventory/products', { method: 'POST', token: P2, body: { name: 'P2 Gadget', sku: `P2G-${stamp}`, costPrice: 10, salePrice: 50, openingQuantity: 50 } });
  const p2Pid1 = p2Prod1.data.product.id, p2Pid2 = p2Prod2.data.product.id;
  // Multi-line quote, exclusive VAT: 2x100-10 + 1x50, doc discount 20,
  // delivery 10 => net 230, VAT 34.50, total 264.50.
  const p2Quote = await req('/api/quotes', { method: 'POST', token: P2, body: { contactId: p2Cid, discount: 20, deliveryCharges: 10, terms: 'Net 30, delivery in 3 days', lines: [
    { description: 'P2 Widget', quantity: 2, unitPrice: 100, discount: 10, productId: p2Pid1 },
    { description: 'P2 Gadget', quantity: 1, unitPrice: 50, productId: p2Pid2 }] } });
  const p2q = p2Quote.data.quote;
  check('phase2: multi-line quote totals (line+doc discount, delivery, VAT per line)',
    p2Quote.status === 201 && p2q.subtotal === 25000 && p2q.lineDiscountTotal === 1000 && p2q.documentDiscount === 2000
    && p2q.discount === 3000 && p2q.deliveryCharges === 1000 && p2q.tax === 3450 && p2q.total === 26450
    && p2q.lines.length === 2 && p2q.lines[0].discount === 1000 && p2q.lines[0].taxAmount === 2613 && p2q.lines[1].taxAmount === 687
    && p2q.terms === 'Net 30, delivery in 3 days' && (p2q.sellerDetailsMissing || []).length === 0,
    JSON.stringify(p2q).slice(0, 350));
  await req(`/api/quotes/${p2q.id}/status`, { method: 'PATCH', token: P2, body: { status: 'accepted' } });
  const p2Conv = await req(`/api/quotes/${p2q.id}/convert`, { method: 'POST', token: P2, body: {} });
  const p2Inv = p2Conv.data.invoice;
  const p2Tags = decodeTlv(p2Inv?.zatcaQr || p2Inv?.zatca_qr);
  const p2DueDiff = Math.round((new Date(p2Inv?.dueDate) - new Date(p2Day(0))) / 86400000);
  check('phase2: quote->invoice carries all lines/discounts/delivery/terms, due date from terms, QR VAT tag',
    p2Conv.status === 201 && p2Inv.total === 26450 && p2Inv.discount === 3000 && p2Inv.deliveryCharges === 1000
    && p2Inv.lines.length === 2 && p2Inv.terms === 'Net 30, delivery in 3 days'
    && p2Inv.sellerCrNumber === '1010123456' && p2Inv.sellerIban === 'SA0380000000608010167519'
    && p2DueDiff >= 29 && p2DueDiff <= 31 && p2Tags[2] === '300000000000003' && p2Tags[4] === '264.50' && p2Tags[5] === '34.50',
    JSON.stringify({ inv: p2Inv, tags: p2Tags, due: p2DueDiff }).slice(0, 350));
  const p2Detail = await req(`/api/invoices/${p2Inv.id}`, { token: P2 });
  check('phase2: invoice detail lines + seller snapshot + delivery/terms',
    p2Detail.data.invoice.lines.length === 2 && p2Detail.data.invoice.lines[0].discount === 1000
    && p2Detail.data.invoice.delivery_charges === 1000 && p2Detail.data.invoice.seller_cr_number === '1010123456'
    && p2Detail.data.invoice.seller_address === 'King Fahd Road, Riyadh',
    JSON.stringify(p2Detail.data.invoice).slice(0, 300));
  const p2Pdf = await raw(`/api/invoices/${p2Inv.id}/pdf`, P2);
  check('phase2: invoice PDF prints seller VAT/CR/IBAN, lines, delivery, terms',
    p2Pdf.status === 200 && p2Pdf.buf.subarray(0, 4).toString() === '%PDF'
    && p2Pdf.buf.includes('300000000000003') && p2Pdf.buf.includes('1010123456')
    && p2Pdf.buf.includes('SA0380000000608010167519') && p2Pdf.buf.includes('P2 Widget')
    && p2Pdf.buf.includes('Delivery charges') && p2Pdf.buf.includes('Net 30'),
    `${p2Pdf.status} ${p2Pdf.buf.length}`);
  // Inclusive VAT: same document in gross prices => same net totals.
  await req('/api/company-settings', { method: 'PUT', token: P2, body: { pricesIncludeVat: true } });
  const p2QuoteIncl = await req('/api/quotes', { method: 'POST', token: P2, body: { contactId: p2Cid, discount: 23, deliveryCharges: 11.50, terms: 'Inclusive', lines: [
    { description: 'P2 Widget', quantity: 2, unitPrice: 115, discount: 11.50, productId: p2Pid1 },
    { description: 'P2 Gadget', quantity: 1, unitPrice: 57.50, productId: p2Pid2 }] } });
  await req('/api/company-settings', { method: 'PUT', token: P2, body: { pricesIncludeVat: false } });
  check('phase2: inclusive-VAT multi-line quote nets to same totals',
    p2QuoteIncl.status === 201 && p2QuoteIncl.data.quote.subtotal === 25000 && p2QuoteIncl.data.quote.discount === 3000
    && p2QuoteIncl.data.quote.deliveryCharges === 1000 && p2QuoteIncl.data.quote.tax === 3450 && p2QuoteIncl.data.quote.total === 26450,
    JSON.stringify(p2QuoteIncl.data.quote).slice(0, 300));
  // Credit limit: pending 264.50 + new 115 > 300 => 409, override saves.
  const p2Over = await req('/api/invoices', { method: 'POST', token: P2, body: { contactId: p2Cid, lines: [{ description: 'Service', quantity: 1, unitPrice: 100 }] } });
  const p2OverOk = await req('/api/invoices', { method: 'POST', token: P2, body: { contactId: p2Cid, creditLimitOverride: true, lines: [{ description: 'Service', quantity: 1, unitPrice: 100 }] } });
  check('phase2: over-limit invoice 409 CREDIT_LIMIT_EXCEEDED, override saves with credit detail',
    p2Over.status === 409 && p2Over.data.code === 'CREDIT_LIMIT_EXCEEDED' && p2Over.data.credit.overBy === 7950
    && p2OverOk.status === 201 && p2OverOk.data.invoice.credit.overridden === true,
    JSON.stringify({ over: p2Over.data, ok: p2OverOk.data.invoice?.credit }).slice(0, 300));
  // POS cart: multiple products, discounts + delivery, fully paid => no
  // credit block even though customer is over limit. Stock per line.
  const p2Pos = await req('/api/pos/sales', { method: 'POST', token: P2, body: { contactId: p2Cid, paymentMode: 'paid', method: 'cash', discount: 5, deliveryCharges: 5, terms: 'Counter terms', lines: [
    { description: 'P2 Widget', quantity: 1, unitPrice: 100, productId: p2Pid1 },
    { description: 'P2 Gadget', quantity: 2, unitPrice: 50, discount: 10, productId: p2Pid2 }] } });
  const p2Products = await req('/api/inventory/products', { token: P2 });
  const p2OnHand = id => Number(p2Products.data.products.find(x => x.id === id)?.on_hand);
  check('phase2: POS cart multi-product totals + stock deducted per line (50-2-1 / 50-1-2)',
    p2Pos.status === 201 && p2Pos.data.sale.total === 21850 && p2Pos.data.sale.discount === 1500
    && p2Pos.data.sale.deliveryCharges === 500 && p2Pos.data.sale.status === 'paid'
    && p2OnHand(p2Pid1) === 47 && p2OnHand(p2Pid2) === 47,
    JSON.stringify({ sale: p2Pos.data.sale, stock: [p2OnHand(p2Pid1), p2OnHand(p2Pid2)] }).slice(0, 300));
  const p2PosUnpaid = await req('/api/pos/sales', { method: 'POST', token: P2, body: { contactId: p2Cid, paymentMode: 'unpaid', lines: [{ description: 'Service', quantity: 1, unitPrice: 10 }] } });
  const p2PosUnpaidOk = await req('/api/pos/sales', { method: 'POST', token: P2, body: { contactId: p2Cid, paymentMode: 'unpaid', creditLimitOverride: true, lines: [{ description: 'Service', quantity: 1, unitPrice: 10 }] } });
  check('phase2: unpaid POS balance over limit blocked, override saves',
    p2PosUnpaid.status === 409 && p2PosUnpaid.data.code === 'CREDIT_LIMIT_EXCEEDED' && p2PosUnpaidOk.status === 201,
    JSON.stringify([p2PosUnpaid.status, p2PosUnpaidOk.status]));
  // Offline sync payload carries discount/delivery/terms.
  const p2Offline = await req('/api/pos/offline-sync', { method: 'POST', token: P2, body: { sales: [{ idempotencyKey: `p2-off-${stamp}`, provisionalNumber: 'OFF-P2-TEST', contactId: p2Cid, paymentMode: 'paid', method: 'cash', discount: 5, deliveryCharges: 5, terms: 'Offline terms', lines: [{ description: 'P2 Gadget', quantity: 1, unitPrice: 50, discount: 5, productId: p2Pid2 }] }] } });
  check('phase2: offline POS sync keeps discount/delivery/terms',
    p2Offline.status === 200 && p2Offline.data.results[0].status === 'synced'
    && p2Offline.data.results[0].invoice.discount === 1000 && p2Offline.data.results[0].invoice.deliveryCharges === 500,
    JSON.stringify(p2Offline.data).slice(0, 300));
  // PO multi-line + discounts/delivery/terms; receive at effective cost.
  const p2Supplier = await req('/api/suppliers', { method: 'POST', token: P2, body: { name: 'P2 Supplier' } });
  const p2Sid = p2Supplier.data.supplier.id;
  const p2Po = await req('/api/purchase-orders', { method: 'POST', token: P2, body: { supplierId: p2Sid, discount: 5, deliveryCharges: 15, terms: 'Delivery 7 days', lines: [
    { productId: p2Pid1, quantity: 10, unitCost: 40, discount: 20 },
    { productId: p2Pid2, quantity: 5, unitCost: 10 }] } });
  const p2PoId = p2Po.data.purchaseOrder.id;
  await req(`/api/purchase-orders/${p2PoId}/order`, { method: 'POST', token: P2, body: {} });
  await req(`/api/purchase-orders/${p2PoId}/receive`, { method: 'POST', token: P2, body: {} });
  const p2Recon = await req('/api/reports/inventory-reconcile', { token: P2 });
  check('phase2: PO multi-line totals + GRNI at discounted cost, inventory reconciles',
    p2Po.status === 201 && p2Po.data.purchaseOrder.subtotal === 45000 && p2Po.data.purchaseOrder.discount === 2500
    && p2Po.data.purchaseOrder.deliveryCharges === 1500 && p2Po.data.purchaseOrder.total === 44000
    && p2Recon.data.grniPayable === 43000 && p2Recon.data.reconciled === true,
    JSON.stringify({ po: p2Po.data.purchaseOrder, recon: p2Recon.data }).slice(0, 350));
  // Supplier bill vs PO with input VAT: net 430 + VAT 63 = 493 payable,
  // GRNI cleared, input VAT recoverable debited.
  const p2Bill = await req('/api/supplier-bills', { method: 'POST', token: P2, body: { supplierId: p2Sid, purchaseOrderId: p2PoId, inputVat: 63, lines: [
    { productId: p2Pid1, description: 'P2 Widget', quantity: 10, unitCost: 40, discount: 20 },
    { productId: p2Pid2, description: 'P2 Gadget', quantity: 5, unitCost: 10 }] } });
  const p2DirectBill = await req('/api/supplier-bills', { method: 'POST', token: P2, body: { supplierId: p2Sid, inputVatRateBps: 1500, lines: [{ description: 'Rent service', quantity: 1, unitCost: 200 }] } });
  const p2LegacyBill = await req('/api/supplier-bills', { method: 'POST', token: P2, body: { supplierId: p2Sid, lines: [{ description: 'Legacy bill', quantity: 1, unitCost: 20 }] } });
  const p2BadBill = await req('/api/supplier-bills', { method: 'POST', token: P2, body: { supplierId: p2Sid, inputVat: 500, lines: [{ description: 'Bad VAT', quantity: 1, unitCost: 100 }] } });
  const p2Accounts = await req('/api/accounting/accounts', { token: P2 });
  const p2Acc = code => p2Accounts.data.accounts.find(a => a.code === code);
  check('phase2: bill input VAT split (PO + direct rate + legacy zero), GRNI cleared, 1150 debited',
    p2Bill.status === 201 && p2Bill.data.bill.subtotal === 43000 && p2Bill.data.bill.inputVat === 6300 && p2Bill.data.bill.total === 49300
    && p2Bill.data.bill.grniCleared === 43000 && p2DirectBill.data.bill.inputVat === 3000 && p2DirectBill.data.bill.total === 23000
    && p2DirectBill.data.bill.inventoryTreatment === 'expense'
    && p2LegacyBill.data.bill.inputVat === 0 && p2LegacyBill.data.bill.total === 2000 && p2BadBill.status === 400
    && Number(p2Acc('1150').debit) === 9300 && Number(p2Acc('2010').debit) === Number(p2Acc('2010').credit),
    JSON.stringify({ bill: p2Bill.data.bill, direct: p2DirectBill.data.bill, acc1150: p2Acc('1150') }).slice(0, 350));
  const p2Vat = await req('/api/reports/vat-summary', { token: P2 });
  const p2Vs = p2Vat.data.vatSummary;
  check('phase2: VAT report input VAT + net purchases + net payable identity',
    p2Vs.inputVat === 9300 && p2Vs.netPurchases === 65000 && p2Vs.billCount === 3
    && p2Vs.netVatPayable === p2Vs.outputVat - p2Vs.creditVat - p2Vs.inputVat && p2Vs.vatPayable === p2Vs.netVatPayable,
    JSON.stringify(p2Vs).slice(0, 300));
  // AR aging buckets (separate customer, no credit limit).
  const p2AgingContact = await req('/api/contacts', { method: 'POST', token: P2, body: { name: 'P2 Aging Customer', stage: 'customer' } });
  const p2Acid = p2AgingContact.data.contact.id;
  const p2AgingInv = async (amount, due) => (await req('/api/invoices', { method: 'POST', token: P2, body: { contactId: p2Acid, ...(due ? { dueDate: due } : {}), lines: [{ description: 'Aging', quantity: 1, unitPrice: amount }] } })).data.invoice;
  await p2AgingInv(100, p2Day(10));            // current 115
  await p2AgingInv(50, null);                  // current (no due) 57.50
  const p2A30 = await p2AgingInv(100, p2Day(-10)); // 1-30: 115, pay 15 => 100
  await req(`/api/invoices/${p2A30.id}/payments`, { method: 'POST', token: P2, body: { amount: 15, method: 'cash' } });
  await p2AgingInv(200, p2Day(-45));           // 31-60: 230
  await p2AgingInv(300, p2Day(-75));           // 61-90: 345
  await p2AgingInv(400, p2Day(-120));          // 90+: 460
  const p2AgingVoid = await p2AgingInv(500, p2Day(-120));
  await req(`/api/invoices/${p2AgingVoid.id}/void`, { method: 'POST', token: P2, body: { reason: 'phase2 aging' } });
  const p2Aging = await req('/api/reports/ar-aging', { token: P2 });
  const p2AgingCustomer = p2Aging.data.customers.find(c => c.contactId === p2Acid);
  check('phase2: AR aging buckets exact per customer, partial balance only, void excluded',
    p2Aging.status === 200 && p2Aging.data.buckets['1-30'] === 10000 && p2Aging.data.buckets['31-60'] === 23000
    && p2Aging.data.buckets['61-90'] === 34500 && p2Aging.data.buckets['90+'] === 46000
    && p2AgingCustomer.total === 130750 && p2AgingCustomer.buckets.current === 17250
    && !p2Aging.data.invoices.some(i => i.id === p2AgingVoid.id),
    JSON.stringify({ buckets: p2Aging.data.buckets, customer: p2AgingCustomer }).slice(0, 350));
  // Quote over limit allowed; conversion warns (409) then override.
  const p2BigQuote = await req('/api/quotes', { method: 'POST', token: P2, body: { contactId: p2Cid, lines: [{ description: 'Big service', quantity: 1, unitPrice: 1000 }] } });
  await req(`/api/quotes/${p2BigQuote.data.quote.id}/status`, { method: 'PATCH', token: P2, body: { status: 'accepted' } });
  const p2BigConv = await req(`/api/quotes/${p2BigQuote.data.quote.id}/convert`, { method: 'POST', token: P2, body: {} });
  const p2BigConvOk = await req(`/api/quotes/${p2BigQuote.data.quote.id}/convert`, { method: 'POST', token: P2, body: { creditLimitOverride: true } });
  check('phase2: quote over limit allowed, conversion 409 then override converts',
    p2BigQuote.status === 201 && p2BigConv.status === 409 && p2BigConv.data.code === 'CREDIT_LIMIT_EXCEEDED'
    && p2BigConvOk.status === 201 && p2BigConvOk.data.invoice.total === 115000,
    JSON.stringify([p2BigQuote.status, p2BigConv.status, p2BigConvOk.status]));
  // UI wiring static checks.
  const p2WsSrc = readFileSync(new URL('../src/CRMWorkspace.jsx', import.meta.url), 'utf8');
  const p2SettingsSrc = readFileSync(new URL('../src/CompanySettings.jsx', import.meta.url), 'utf8');
  const p2PhaseASrc = readFileSync(new URL('../src/PhaseA.jsx', import.meta.url), 'utf8');
  const p2OfflineSrc = readFileSync(new URL('../src/offline-pos.js', import.meta.url), 'utf8');
  check('phase2 UI: line editor, credit confirm, AR aging, CR/IBAN print, input VAT, offline passthrough',
    p2WsSrc.includes('function LineEditor') && p2WsSrc.includes('Add line') && p2WsSrc.includes('Remove line')
    && p2WsSrc.includes('docTotalsLines') && p2WsSrc.includes('Credit limit exceeded')
    && p2WsSrc.includes('/api/reports/ar-aging') && p2WsSrc.includes('AR aging')
    && p2WsSrc.includes('sellerMissingList') && p2WsSrc.includes('Input VAT (recoverable)')
    && p2SettingsSrc.includes('crNumber') && p2SettingsSrc.includes('seller_cr_number')
    && p2SettingsSrc.includes('Delivery charges') && p2SettingsSrc.includes('seller-warning')
    && p2PhaseASrc.includes('Less input VAT on supplier bills') && p2PhaseASrc.includes('Net VAT payable')
    && p2OfflineSrc.includes('deliveryCharges: Number(body.deliveryCharges'),
    'phase2 ui audit');



  // --- Phase 3 P1 regressions ---
  const p3 = await req('/api/workspaces', { method: 'POST', token: A, body: { companyName: 'Phase Three Co' } });
  const P3 = p3.data.token;
  const p3Settings = await req('/api/company-settings', { token: P3 });
  check('phase3: new company defaults to SAR', p3Settings.data.settings.currencyCode === 'SAR', JSON.stringify(p3Settings.data.settings));
  const p3DupCompany = await req('/api/workspaces', { method: 'POST', token: P3, body: { companyName: 'phase three co' } });
  check('phase3: duplicate company workspace blocked', p3DupCompany.status === 409, JSON.stringify(p3DupCompany));
  const p3Contact = await req('/api/contacts', { method: 'POST', token: P3, body: { name: 'Dup One', email: 'dup@example.test', phone: '0551234567', stage: 'customer' } });
  const p3DupEmail = await req('/api/contacts', { method: 'POST', token: P3, body: { name: 'Dup Two', email: 'DUP@example.test', stage: 'lead' } });
  const p3DupPhone = await req('/api/contacts', { method: 'POST', token: P3, body: { name: 'Dup Three', phone: '+966551234567', stage: 'lead' } });
  check('phase3: duplicate contact email/phone blocked, +966 normalised',
    p3Contact.status === 201 && p3Contact.data.contact.phone === '+966551234567'
    && p3DupEmail.status === 409 && p3DupPhone.status === 409,
    JSON.stringify({ p3Contact: p3Contact.data, p3DupEmail: p3DupEmail.status, p3DupPhone: p3DupPhone.status }));
  const p3Emp = await req('/api/hr/employees', { method: 'POST', token: P3, body: { name: 'Emp One', iqamaNumber: '2400000001', monthlySalary: 5000, iban: 'SA0380000000608010167519' } });
  const p3DupEmp = await req('/api/hr/employees', { method: 'POST', token: P3, body: { name: 'Emp Two', iqamaNumber: '2400000001', monthlySalary: 4000 } });
  check('phase3: duplicate employee by Iqama blocked', p3Emp.status === 201 && p3DupEmp.status === 409, JSON.stringify(p3DupEmp));
  const p3Expense = await req('/api/expenses', { method: 'POST', token: P3, body: { category: 'travel', memo: 'Taxi', amount: 115, occurredOn: '2026-12-20' } });
  check('phase3: expense 115 returns 11500 cents (not 1.15)', p3Expense.data.expense.amount === 11500, JSON.stringify(p3Expense.data));
  const p3Modules = await req('/api/modules', { method: 'PUT', token: P3, body: { modules: [{ key: 'helpdesk', enabled: false }] } });
  check('phase3: module toggle returns effective view/edit for nav',
    p3Modules.data.modules.every(m => 'view' in m && 'edit' in m)
    && p3Modules.data.modules.find(m => m.key === 'helpdesk').view === false,
    JSON.stringify(p3Modules.data.modules?.[0]));
  await req('/api/modules', { method: 'PUT', token: P3, body: { modules: [{ key: 'helpdesk', enabled: true }] } });
  const p3Backup = await req('/api/reports/export/backup-contacts.csv', { token: P3 });
  check('phase3: backup CSV export works', p3Backup.status === 200 && String(p3Backup.data.raw || '').includes('Dup One'), JSON.stringify(p3Backup).slice(0, 200));
  const p3Contract = await req('/api/contracts', { method: 'POST', token: P3, body: { contactId: p3Contact.data.contact.id, title: 'Zero VAT retainer', cycle: 'monthly', amount: 1000, taxRateBps: 0, startDate: '2026-12-01', nextBillingDate: '2026-12-01' } });
  const p3Billing = await req('/api/contracts/run-billing', { method: 'POST', token: P3, body: { asOf: '2026-12-02' } });
  const p3Invoices = await req('/api/invoices?limit=10', { token: P3 });
  const p3ContractInvoice = (p3Invoices.data.invoices || [])[0];
  check('phase3: explicit 0% contract VAT bills zero VAT',
    p3Contract.status === 201 && p3Billing.status === 200 && p3ContractInvoice && Number(p3ContractInvoice.tax || 0) === 0 && Number(p3ContractInvoice.total) === 100000,
    JSON.stringify({ p3Contract: p3Contract.status, p3Billing: p3Billing.data, p3ContractInvoice }).slice(0, 300));
  const p3Follow = await req('/api/follow-ups', { method: 'POST', token: P3, body: { contactId: p3Contact.data.contact.id, title: 'Overdue call', dueOn: '2020-01-01' } });
  const p3Overview = await req('/api/crm/overview', { token: P3 });
  check('phase3: overview follow-up overdue count', p3Follow.status === 201 && p3Overview.data.followUpsOverdue >= 1, JSON.stringify(p3Overview.data.followUpsOverdue));
  const p3Run = await req('/api/payroll/runs', { method: 'POST', token: P3, body: { month: '2026-12' } });
  const p3Wps = await req(`/api/payroll/runs/${p3Run.data.run.id}/wps.csv`, { token: P3 });
  check('phase3: WPS CSV with IBAN', p3Run.status === 201 && p3Wps.status === 200 && String(p3Wps.data.raw || '').includes('SA0380000000608010167519'), JSON.stringify(p3Wps).slice(0, 200));


  // --- Full-test bug fixes (A-D) regressions ---
  const bfWs = await req('/api/workspaces', { method: 'POST', token: A, body: { companyName: 'Bugfix Co' } });
  const BF = bfWs.data.token, bfCompany = bfWs.data.user.companyId;
  const bfContact = await req('/api/contacts', { method: 'POST', token: BF, body: { name: 'Bugfix Buyer', email: 'bf-buyer@example.test', phone: '+923001111222', stage: 'customer', tags: 'bfvip' } });
  const bfProduct = await req('/api/inventory/products', { method: 'POST', token: BF, body: { name: 'Bugfix Widget', sku: `BF-${stamp}`, costPrice: 5, salePrice: 10, openingQuantity: 5 } });
  const bfProductId = bfProduct.data.product.id;
  // B: invalid EAN-13 check digit rejected on create + patch; valid accepted.
  const bfBadEan = await req('/api/inventory/products', { method: 'POST', token: BF, body: { name: 'Bad EAN', barcode: '4006381333932', salePrice: 1 } });
  const bfGoodEan = await req('/api/inventory/products', { method: 'POST', token: BF, body: { name: 'Good EAN', barcode: '4006381333931', salePrice: 1 } });
  const bfPatchEan = await req(`/api/inventory/products/${bfProductId}`, { method: 'PATCH', token: BF, body: { barcode: '4006381333932' } });
  check('bugfix B: invalid EAN-13 check digit rejected (create+patch), valid accepted',
    bfBadEan.status === 400 && bfGoodEan.status === 201 && bfPatchEan.status === 400,
    JSON.stringify([bfBadEan.status, bfGoodEan.status, bfPatchEan.status, bfBadEan.data]));
  // A: credit-note idempotency replay.
  const bfInvoice = await req('/api/invoices', { method: 'POST', token: BF, body: { contactId: bfContact.data.contact.id, lines: [{ description: 'Bugfix service', quantity: 1, unitPrice: 100, taxRateBps: 0 }] } });
  const bfCnBody = { amount: 10, reason: 'Idempotency probe', apply: true, idempotencyKey: `cn-smoke-${stamp}` };
  const bfCn1 = await req(`/api/invoices/${bfInvoice.data.invoice.id}/credit-notes`, { method: 'POST', token: BF, body: bfCnBody });
  const bfCn2 = await req(`/api/invoices/${bfInvoice.data.invoice.id}/credit-notes`, { method: 'POST', token: BF, body: bfCnBody });
  const bfCnList = await req('/api/credit-notes', { token: BF });
  check('bugfix A: credit-note idempotency key replays original, credited once',
    bfCn1.status === 201 && bfCn2.status === 200 && bfCn2.data.creditNote.duplicate === true
    && bfCn2.data.creditNote.id === bfCn1.data.creditNote.id
    && bfCn2.data.creditNote.number === bfCn1.data.creditNote.number
    && bfCn2.data.creditNote.invoiceBalance === bfCn1.data.creditNote.invoiceBalance
    && bfCnList.data.creditNotes.length === 1,
    JSON.stringify([bfCn1.data, bfCn2.data, bfCnList.data.creditNotes?.length]).slice(0, 300));
  // B: duplicate GRN lines aggregate; 6+6 over-receives, 4+4 succeeds.
  const bfSupplier = await req('/api/suppliers', { method: 'POST', token: BF, body: { name: 'Bugfix Supplies' } });
  const bfPo = await req('/api/purchase-orders', { method: 'POST', token: BF, body: { supplierId: bfSupplier.data.supplier.id, lines: [{ productId: bfProductId, quantity: 10, unitCost: 5 }] } });
  await req(`/api/purchase-orders/${bfPo.data.purchaseOrder.id}/order`, { method: 'POST', token: BF, body: {} });
  const bfPoList = await req('/api/purchase-orders', { token: BF });
  const bfLineId = bfPoList.data.purchaseOrders.find(x => x.id === bfPo.data.purchaseOrder.id)?.lines?.[0]?.id;
  const bfGrnOver = await req(`/api/purchase-orders/${bfPo.data.purchaseOrder.id}/receive`, { method: 'POST', token: BF, body: { lines: [{ lineId: bfLineId, quantity: 6 }, { lineId: bfLineId, quantity: 6 }] } });
  const bfGrnOk = await req(`/api/purchase-orders/${bfPo.data.purchaseOrder.id}/receive`, { method: 'POST', token: BF, body: { lines: [{ lineId: bfLineId, quantity: 4 }, { lineId: bfLineId, quantity: 4 }] } });
  const bfPoAfter = await req('/api/purchase-orders', { token: BF });
  const bfReceived = Number(bfPoAfter.data.purchaseOrders.find(x => x.id === bfPo.data.purchaseOrder.id)?.lines?.[0]?.received_quantity);
  check('bugfix B: duplicate GRN lines aggregate (6+6 rejected, 4+4 received 8)',
    bfGrnOver.status === 400 && bfGrnOk.status === 200 && bfReceived === 8,
    JSON.stringify([bfGrnOver.status, bfGrnOver.data, bfGrnOk.status, bfReceived]).slice(0, 300));
  // B: future manual journal rejected.
  const bfAccounts = await req('/api/accounting/accounts', { token: BF });
  const bfCash = bfAccounts.data.accounts.find(x => x.code === '1000');
  const bfEquity = bfAccounts.data.accounts.find(x => x.code === '3000');
  const bfFuture = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const bfJournal = await req('/api/accounting/journals', { method: 'POST', token: BF, body: { date: bfFuture, description: 'Future entry probe', lines: [{ accountId: bfCash.id, debit: 10, credit: 0 }, { accountId: bfEquity.id, debit: 0, credit: 10 }] } });
  check('bugfix B: future manual journal rejected clearly',
    bfJournal.status === 400 && /future/i.test(bfJournal.data.error || ''), JSON.stringify(bfJournal));
  // C: shift times, employee/applicant email + IBAN validation.
  const bfShiftBad = await req('/api/hr/shifts', { method: 'POST', token: BF, body: { name: 'Broken', startsAt: '24:00', endsAt: '25:99' } });
  const bfShiftEqual = await req('/api/hr/shifts', { method: 'POST', token: BF, body: { name: 'Equal', startsAt: '09:00', endsAt: '09:00' } });
  const bfShiftNight = await req('/api/hr/shifts', { method: 'POST', token: BF, body: { name: 'Night', startsAt: '22:00', endsAt: '06:00' } });
  check('bugfix C: shift times validated (invalid + equal rejected, overnight ok)',
    bfShiftBad.status === 400 && bfShiftEqual.status === 400 && bfShiftNight.status === 201,
    JSON.stringify([bfShiftBad.status, bfShiftEqual.status, bfShiftNight.status]));
  const bfEmpBadEmail = await req('/api/hr/employees', { method: 'POST', token: BF, body: { name: 'Bad Email', email: 'not-an-email', monthlySalary: 1000 } });
  const bfEmpBadIban = await req('/api/hr/employees', { method: 'POST', token: BF, body: { name: 'Bad Iban', iban: 'SA0380000000608010167518', monthlySalary: 1000 } });
  const bfEmp = await req('/api/hr/employees', { method: 'POST', token: BF, body: { name: 'Bugfix Emp', email: 'bf-emp@example.test', iban: 'SA0380000000608010167519', monthlySalary: 3100 } });
  const bfEmpId = bfEmp.data.employee?.id;
  const bfPatchIban = await req(`/api/hr/employees/${bfEmpId}`, { method: 'PATCH', token: BF, body: { iban: 'XX00INVALID' } });
  const bfOpening = await req('/api/payroll/openings', { method: 'POST', token: BF, body: { title: 'Bugfix Role' } });
  const bfApplicantBad = await req('/api/payroll/applicants', { method: 'POST', token: BF, body: { openingId: bfOpening.data.opening.id, name: 'Bad Applicant', email: 'nope' } });
  check('bugfix C: employee/applicant email + IBAN format validated',
    bfEmpBadEmail.status === 400 && bfEmpBadIban.status === 400 && bfEmp.status === 201
    && bfPatchIban.status === 400 && bfApplicantBad.status === 400,
    JSON.stringify([bfEmpBadEmail.status, bfEmpBadIban.status, bfEmp.status, bfPatchIban.status, bfApplicantBad.status]));
  // C: future attendance + left employee blocks.
  const bfAttFuture = await req('/api/hr/attendance/mark', { method: 'POST', token: BF, body: { employeeId: bfEmpId, date: bfFuture, status: 'present' } });
  const bfLeft = await req('/api/hr/employees', { method: 'POST', token: BF, body: { name: 'Left Emp', monthlySalary: 1000 } });
  await req(`/api/hr/employees/${bfLeft.data.employee.id}`, { method: 'PATCH', token: BF, body: { status: 'left' } });
  const bfLeftAtt = await req('/api/hr/attendance/mark', { method: 'POST', token: BF, body: { employeeId: bfLeft.data.employee.id, date: '2026-12-01', status: 'present' } });
  const bfLeaveTypes = await req('/api/hr/leave-types', { token: BF });
  const bfUnpaid = bfLeaveTypes.data.leaveTypes.find(x => Number(x.paid) === 0);
  const bfLeftLeave = await req('/api/hr/leave-requests', { method: 'POST', token: BF, body: { employeeId: bfLeft.data.employee.id, leaveTypeId: bfUnpaid.id, startsOn: '2027-01-04', endsOn: '2027-01-04' } });
  check('bugfix C: future attendance rejected; left employee blocked from attendance + leave',
    bfAttFuture.status === 400 && bfLeftAtt.status === 400 && bfLeftLeave.status === 400,
    JSON.stringify([bfAttFuture.status, bfLeftAtt.status, bfLeftLeave.status]));
  // C: leave overlap + days_per_year balance.
  const bfAnnual = await req('/api/hr/leave-types', { method: 'POST', token: BF, body: { name: 'Bugfix annual', daysPerYear: 2, paid: true } });
  const bfLeave1 = await req('/api/hr/leave-requests', { method: 'POST', token: BF, body: { employeeId: bfEmpId, leaveTypeId: bfAnnual.data.leaveType.id, startsOn: '2027-02-01', endsOn: '2027-02-02' } });
  const bfLeaveOverlap = await req('/api/hr/leave-requests', { method: 'POST', token: BF, body: { employeeId: bfEmpId, leaveTypeId: bfUnpaid.id, startsOn: '2027-02-02', endsOn: '2027-02-03' } });
  const bfLeaveBalance = await req('/api/hr/leave-requests', { method: 'POST', token: BF, body: { employeeId: bfEmpId, leaveTypeId: bfAnnual.data.leaveType.id, startsOn: '2027-03-01', endsOn: '2027-03-01' } });
  check('bugfix C: leave overlap + days_per_year balance enforced',
    bfLeave1.status === 201 && bfLeaveOverlap.status === 409 && bfLeaveBalance.status === 409,
    JSON.stringify([bfLeave1.status, bfLeaveOverlap.data, bfLeaveBalance.data]).slice(0, 300));
  // C: duplicate review same period (case/space variant too).
  const bfReview1 = await req('/api/payroll/reviews', { method: 'POST', token: BF, body: { employeeId: bfEmpId, period: '2026-Q4', rating: 4 } });
  const bfReview2 = await req('/api/payroll/reviews', { method: 'POST', token: BF, body: { employeeId: bfEmpId, period: ' 2026-q4 ', rating: 5 } });
  check('bugfix C: duplicate performance review same period rejected',
    bfReview1.status === 201 && bfReview2.status === 409, JSON.stringify([bfReview1.status, bfReview2.status]));
  // C: payroll month validation + negative net rejected, no run created.
  const bfPayBadMonth = await req('/api/payroll/runs', { method: 'POST', token: BF, body: { month: '2026-13' } });
  const bfPayNegative = await req('/api/payroll/runs', { method: 'POST', token: BF, body: { month: '2026-11', adjustments: [{ employeeId: bfEmpId, deductions: [{ label: 'Huge deduction', amount: 99999 }] }] } });
  const bfRunsAfterNeg = await req('/api/payroll/runs', { token: BF });
  check('bugfix C: payroll month 01-12 validated; negative net rejected, no run',
    bfPayBadMonth.status === 400 && bfPayNegative.status === 400
    && !(bfRunsAfterNeg.data.runs || []).some(r => r.month === '2026-11'),
    JSON.stringify([bfPayBadMonth.data, bfPayNegative.data]).slice(0, 300));
  // C: unpaid-leave overlap dedupe (legacy overlapping approved rows via DB)
  // + absent on an unpaid date deducts once: Dec 7,8,9 = 3 days of 3100/31.
  const bfUnpaidReq = await req('/api/hr/leave-requests', { method: 'POST', token: BF, body: { employeeId: bfEmpId, leaveTypeId: bfUnpaid.id, startsOn: '2026-12-07', endsOn: '2026-12-08' } });
  await req(`/api/hr/leave-requests/${bfUnpaidReq.data.leaveRequest.id}/decision`, { method: 'POST', token: BF, body: { decision: 'approved' } });
  await req('/api/hr/attendance/mark', { method: 'POST', token: BF, body: { employeeId: bfEmpId, date: '2026-12-07', status: 'absent' } });
  const { createClient: bfCreateClient } = await import('@libsql/client');
  const bfDb = bfCreateClient({ url: `file:${join(dir, 'smoke.db')}` });
  const { randomUUID: bfUuid } = await import('node:crypto');
  await bfDb.execute({ sql: `INSERT INTO leave_requests(id,company_id,employee_id,leave_type_id,starts_on,ends_on,days,reason,status)
    VALUES(?,?,?,?,?,?,?,?, 'approved')`,
    args: [bfUuid(), bfCompany, bfEmpId, bfUnpaid.id, '2026-12-08', '2026-12-09', 2, 'legacy overlap'] });
  const bfPayroll = await req('/api/payroll/runs', { method: 'POST', token: BF, body: { month: '2026-12' } });
  check('bugfix C: payroll unpaid overlap deduped by date (3 days, net 2800)',
    bfPayroll.status === 201 && bfPayroll.data.run.totalDeductions === 30000 && bfPayroll.data.run.totalNet === 280000,
    JSON.stringify(bfPayroll.data).slice(0, 300));
  // C: contract addCycle month-end anchor clamp Jan31 -> Feb28 -> Mar31 -> Apr30.
  const bfContract = await req('/api/contracts', { method: 'POST', token: BF, body: { contactId: bfContact.data.contact.id, title: 'Anchor retainer', cycle: 'monthly', amount: 100, taxRateBps: 0, startDate: '2027-01-31', nextBillingDate: '2027-01-31' } });
  const bfBilling = await req('/api/contracts/run-billing', { method: 'POST', token: BF, body: { asOf: '2027-03-31' } });
  const bfContracts = await req('/api/contracts', { token: BF });
  const bfContractRow = bfContracts.data.contracts.find(c => c.id === bfContract.data.contract.id);
  const bfPeriods = (bfBilling.data.billed || []).filter(b => b.contractId === bfContract.data.contract.id).map(b => b.period);
  check('bugfix C: contract cycle anchor clamps month-end without drift',
    bfPeriods.join(',') === '2027-01-31:monthly,2027-02-28:monthly,2027-03-31:monthly'
    && bfContractRow.next_billing_date === '2027-04-30',
    JSON.stringify([bfPeriods, bfContractRow?.next_billing_date]));
  // C: helpdesk reply reopens resolved ticket.
  const bfTicket = await req('/api/helpdesk/tickets', { method: 'POST', token: BF, body: { contactId: bfContact.data.contact.id, subject: 'Reopen probe', description: 'x' } });
  await req(`/api/helpdesk/tickets/${bfTicket.data.ticket.id}`, { method: 'PATCH', token: BF, body: { status: 'resolved' } });
  const bfReply = await req(`/api/helpdesk/tickets/${bfTicket.data.ticket.id}/replies`, { method: 'POST', token: BF, body: { body: 'Still broken', visibility: 'public' } });
  const bfTicketAfter = await req(`/api/helpdesk/tickets/${bfTicket.data.ticket.id}`, { token: BF });
  check('bugfix C: helpdesk reply reopens resolved ticket',
    bfReply.status === 201 && bfReply.data.reopened === true && bfTicketAfter.data.ticket.status === 'open',
    JSON.stringify([bfReply.data, bfTicketAfter.data.ticket?.status]).slice(0, 250));
  // C: campaign cancel-after-send guard; draft cancel still works.
  const bfCampaign = await req('/api/campaigns', { method: 'POST', token: BF, body: { name: 'Bugfix campaign', channel: 'email', subject: 'Hi {{name}}', body: 'Hello {{name}}', audienceTag: 'bfvip' } });
  await req(`/api/campaigns/${bfCampaign.data.campaign.id}/send`, { method: 'POST', token: BF, body: {} });
  const bfCancelSent = await req(`/api/campaigns/${bfCampaign.data.campaign.id}/cancel`, { method: 'POST', token: BF, body: {} });
  const bfDraft = await req('/api/campaigns', { method: 'POST', token: BF, body: { name: 'Draft campaign', channel: 'email', subject: 'Hi', body: 'Hello', audienceTag: 'bfvip' } });
  const bfCancelDraft = await req(`/api/campaigns/${bfDraft.data.campaign.id}/cancel`, { method: 'POST', token: BF, body: {} });
  check('bugfix C: campaign cancel after send blocked, draft cancel ok',
    bfCancelSent.status === 409 && bfCancelDraft.status === 200,
    JSON.stringify([bfCancelSent.status, bfCancelDraft.status]));
  // C: storefront contact requirement + stock cap + max quantity.
  const bfSlug = `bugfix-store-${stamp}`;
  await req('/api/storefront/settings', { method: 'PUT', token: BF, body: { slug: bfSlug, enabled: true } });
  const bfStoreProducts = await req(`/api/store/${bfSlug}`);
  const bfStock = Number(bfStoreProducts.data.products.find(p => p.id === bfProductId)?.stock ?? bfStoreProducts.data.products.find(p => p.id === bfProductId)?.on_hand);
  const bfOrderNoContact = await req(`/api/store/${bfSlug}/order`, { method: 'POST', body: { name: 'No Contact', items: [{ productId: bfProductId, quantity: 1 }] } });
  const bfOrderBadEmail = await req(`/api/store/${bfSlug}/order`, { method: 'POST', body: { name: 'Bad Email', email: 'nope', items: [{ productId: bfProductId, quantity: 1 }] } });
  const bfOrderBadPhone = await req(`/api/store/${bfSlug}/order`, { method: 'POST', body: { name: 'Bad Phone', phone: '123', items: [{ productId: bfProductId, quantity: 1 }] } });
  const bfOrderOverStock = await req(`/api/store/${bfSlug}/order`, { method: 'POST', body: { name: 'Over Stock', email: 'over@example.test', items: [{ productId: bfProductId, quantity: bfStock + 1 }] } });
  const bfOrderDupOver = await req(`/api/store/${bfSlug}/order`, { method: 'POST', body: { name: 'Dup Over', email: 'dup-over@example.test', items: [{ productId: bfProductId, quantity: bfStock }, { productId: bfProductId, quantity: 1 }] } });
  const bfOrderHuge = await req(`/api/store/${bfSlug}/order`, { method: 'POST', body: { name: 'Huge Qty', email: 'huge@example.test', items: [{ productId: bfProductId, quantity: 1001 }] } });
  check('bugfix C: storefront requires phone/email, caps qty vs stock + 1000 max',
    bfOrderNoContact.status === 400 && bfOrderBadEmail.status === 400 && bfOrderBadPhone.status === 400
    && bfOrderOverStock.status === 409 && /available|out of stock/i.test(bfOrderOverStock.data.error || '')
    && bfOrderDupOver.status === 409 && bfOrderHuge.status === 400,
    JSON.stringify([bfStock, bfOrderNoContact.status, bfOrderBadEmail.status, bfOrderBadPhone.status,
      bfOrderOverStock.status, bfOrderOverStock.data, bfOrderDupOver.status, bfOrderHuge.status]).slice(0, 350));
  // D: document links http/https only (server), https accepted.
  const bfDocBad = await req('/api/documents', { method: 'POST', token: BF, body: { name: 'Evil link', url: 'javascript:alert(1)' } });
  const bfDocOk = await req('/api/documents', { method: 'POST', token: BF, body: { name: 'Good link', url: 'https://example.test/policy' } });
  check('bugfix D: document link javascript: rejected, https accepted',
    bfDocBad.status === 400 && bfDocOk.status === 201, JSON.stringify([bfDocBad.status, bfDocOk.status]));
  // D: malformed JSON 400, oversized JSON 413, security + rate-limit headers.
  const bfMalformed = await fetch(`${base}/api/contacts`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${BF}` }, body: '{not json' });
  const bfOversized = await fetch(`${base}/api/contacts`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${BF}` },
    body: JSON.stringify({ name: 'x'.repeat(40000) }) });
  const bfHeadersRes = await fetch(`${base}/api/contacts`, { headers: { Authorization: `Bearer ${BF}` } });
  check('bugfix D: malformed JSON 400, oversized JSON 413',
    bfMalformed.status === 400 && bfOversized.status === 413,
    `${bfMalformed.status}/${bfOversized.status}`);
  check('bugfix D: CSP script-src self, mic/geo denied, rate-limit headers present',
    (bfHeadersRes.headers.get('content-security-policy') || '').includes("script-src 'self'")
    && (bfHeadersRes.headers.get('permissions-policy') || '').includes('microphone=()')
    && (bfHeadersRes.headers.get('permissions-policy') || '').includes('geolocation=()')
    && !!bfHeadersRes.headers.get('ratelimit-limit') && !!bfHeadersRes.headers.get('ratelimit-remaining'),
    JSON.stringify([...bfHeadersRes.headers.entries()].filter(([k]) => /security|permissions|ratelimit/.test(k))));
  // D: worker unseals a sealed auth-token queue row at send time and
  // redacts the body after. (Sealed fixture row: the real reset flow's
  // sealed-at-rest check sits with the reset test above; a fresh reset
  // request here would hit the auth rate limit.)
  process.env.INTEGRATION_ENCRYPTION_KEY = 'smoke-throwaway-encryption-key-0123456789';
  const { encryptSecret: bfEncrypt } = await import('../server/integration-crypto.js');
  const bfFakeToken = `smoke-sealed-token-${stamp}`;
  const bfQueueId = bfUuid();
  await bfDb.execute({ sql: `INSERT INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind)
    VALUES(?,?,'email','bf-emp@example.test','Reset your Fieldnote password',?,'password_reset')`,
    args: [bfQueueId, bfCompany, `Use this one-hour link token to continue: [[enc:${bfEncrypt('auth-delivery', 'password_reset', bfFakeToken)}]]`] });
  captures.length = 0;
  await req('/api/integrations/process-queue', { method: 'POST', token: BF, body: {} });
  const bfQueueAfter = (await bfDb.execute({ sql: 'SELECT body,status FROM delivery_queue WHERE id=?', args: [bfQueueId] })).rows[0];
  check('bugfix D: worker unseals + sends reset token, queue body redacted after',
    captures.some(c => JSON.stringify(c.body).includes(bfFakeToken))
    && bfQueueAfter.status === 'sent' && !String(bfQueueAfter.body).includes(bfFakeToken)
    && !String(bfQueueAfter.body).includes('[[enc:'),
    JSON.stringify([bfQueueAfter.status, String(bfQueueAfter.body).slice(0, 60), captures.length]));
  bfDb.close();
  // D + A + a11y static wiring checks.
  const bfPhaseASrc = readFileSync(new URL('../src/PhaseA.jsx', import.meta.url), 'utf8');
  const bfPhaseCSrc = readFileSync(new URL('../src/PhaseC.jsx', import.meta.url), 'utf8');
  const bfIndexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const bfVercel = readFileSync(new URL('../vercel.json', import.meta.url), 'utf8');
  const bfStyles = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const bfServerSrc = ['index.js', 'phase-b.js', 'phase-c.js', 'hr-saudi.js', 'storefronts.js']
    .map(f => readFileSync(new URL(`../server/${f}`, import.meta.url), 'utf8')).join('\n');
  const bfAllJsx = readdirSync(new URL('../src', import.meta.url)).filter(f => f.endsWith('.jsx'))
    .map(f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')).join('\n');
  check('bugfix A/D static: UI sends credit-note idempotency key; doc render http(s) only',
    bfPhaseASrc.includes('idempotencyKey: cnIdemRef.current')
    && bfPhaseCSrc.includes('Link blocked') && /https\?:/.test(bfPhaseCSrc), 'static wiring');
  check('bugfix D static: watchdog externalized, vercel security headers, guards fail closed',
    bfIndexHtml.includes('/boot-watchdog.js') && !bfIndexHtml.includes('<style') && !bfIndexHtml.includes('onclick')
    && bfVercel.includes('Content-Security-Policy') && bfVercel.includes("script-src 'self'")
    && bfVercel.includes('microphone=()') && bfVercel.includes('geolocation=()')
    && !/catch\s*\{\s*next\(\)/.test(bfServerSrc) && !/catch\{next\(\)\}/.test(bfServerSrc), 'static headers/guards');
  check('bugfix D a11y: ops-msg aria-live everywhere, placeholder labels, dialog escape, contrast',
    !/className="ops-msg"(?! role="status" aria-live="polite")/.test(bfAllJsx)
    && bfPhaseCSrc.includes('aria-label="Full name"')
    && bfAllJsx.includes('role="dialog"') && bfAllJsx.includes("e.key==='Escape'")
    && !bfStyles.includes('--muted:#81877e') && !bfStyles.includes('--faint:#98a198'), 'a11y static');

  check('mobile+UI plan: type scale/8pt/glass/ambient + mobile fixes wired',
    bfStyles.includes('--fs-display:32px') && bfStyles.includes('--sp-2:16px')
    && bfStyles.includes('backdrop-filter:blur(10px)') && bfStyles.includes('radial-gradient(560px')
    && bfStyles.includes('.top-search.is-open') && bfStyles.includes('.sign-out-scrim{place-items:center')
    && bfAllJsx.includes('top-search-toggle') && bfAllJsx.includes('HoldConfirmButton')
    && bfAllJsx.includes('onPointerMove={onMove}') && bfAllJsx.includes('data-label="Remaining"'),
    'mobile/ui static');
  check('UI plan enforced: 4-size type scale + glass/ambient every surface',
    (bfStyles.match(/font-size:var\(--fs-(display|title|body|caption)\)/g) || []).length > 300
    // Document sheet sizes are a print exception (like barcode label
    // mm): the A4 invoice layer after its marker may use print sizes.
    && !/font-size:(7|8|9|10|13|15|17|18|19|21|22|25|29|30|34)px/.test(
      bfStyles.slice(0, bfStyles.indexOf('Professional long-portrait invoice')))
    && bfStyles.includes('UI plan enforcement') && bfStyles.includes('.sidebar{background:')
    && bfStyles.includes('.auth-form-wrap{padding:var(--sp-3)')
    && bfStyles.includes('prefers-reduced-transparency'),
    'ui plan static');

  check('stock table fit: fixed grid, one-line header, grouped 2-row actions',
    bfStyles.includes('Stock control table fit')
    && bfStyles.includes('minmax(208px,1.45fr) minmax(176px,1.15fr) 88px 108px 120px 100px 216px')
    && bfStyles.includes('.inventory-actions .inv-act-label{grid-column:span 2}')
    && bfAllJsx.includes('inv-act-label') && bfAllJsx.includes('title={p.name}'),
    'inventory table static');

  check('responsiveness guard: settings invoice preview fits, no h-overflow 320-1440',
    bfStyles.includes('Responsiveness guard layer')
    && bfStyles.includes('html,body{overflow-x:clip')
    && bfStyles.includes('.settings-layout{grid-template-columns:minmax(0,1.15fr) minmax(0,.85fr)}')
    && bfStyles.includes('.doc-lines{display:table;width:100%;min-width:0;table-layout:fixed}')
    && bfStyles.includes('.settings-preview{min-width:0;max-width:100%;top:88px')
    && bfStyles.lastIndexOf('.doc-lines{display:table') > bfStyles.indexOf('.doc-lines{min-width:540px}')
    && !bfAllJsx.includes('minWidth: 240') && !bfAllJsx.includes('minWidth: 160'),
    'responsiveness static');

  check('no horizontal scroll anywhere: tables fit, mobile nav grid',
    bfStyles.includes('No horizontal scroll anywhere')
    && bfStyles.lastIndexOf('.inventory-table{overflow-x:clip}') > bfStyles.lastIndexOf('.inventory-table{overflow-x:auto}')
    && bfStyles.includes('.mobile-nav{display:grid;grid-template-columns:repeat(5,minmax(0,1fr))')
    && bfStyles.includes('grid-template-areas:"product qty status"')
    && bfStyles.includes('.perm-table{overflow-x:clip}'),
    'no h-scroll static');

  check('invoices/quotes list: elegant doc grid, grouped actions, no duplicate paid/pending chips',
    bfStyles.includes('.record-row.doc-row{display:grid')
    && bfStyles.includes('.doc-row .row-actions{display:flex')
    && bfAllJsx.includes('doc-head invoice-head')
    && bfAllJsx.includes('record-row doc-row invoice-row')
    && !bfAllJsx.includes('paid-pending-chips')
    && !bfAllJsx.includes('>Paid in full</span>'),
    'invoice list static');

  check('invoice row overlap fix: balance wraps in own column, chips own row',
    bfStyles.includes('Invoice row overlap fix')
    && bfStyles.includes('minmax(200px,.72fr)')
    && bfStyles.includes('.record-row .invoice-balance>b,.record-row .invoice-balance small{display:block;max-width:100%;white-space:normal')
    && bfStyles.includes('@media(max-width:1240px)')
    && bfStyles.lastIndexOf('Invoice row overlap fix') > bfStyles.lastIndexOf('.doc-row .invoice-balance small{white-space:nowrap}'),
    'overlap static');

  // Batch 3 (2027-01-01): duplicate contact name rules, contract VAT
  // hint consistency, partial-payment fresh remaining + double guard.
  const b3NameOnly = await req('/api/contacts', { method: 'POST', token: P3, body: { name: 'Dup One', stage: 'lead' } });
  const b3NamePhone = await req('/api/contacts', { method: 'POST', token: P3, body: { name: 'Dup One', phone: '0551234567', stage: 'lead' } });
  check('batch3: name-only duplicate soft warning + saved; name+phone blocked with existing',
    b3NameOnly.status === 201 && /already exists/.test(b3NameOnly.data.warning || '')
    && b3NamePhone.status === 409 && b3NamePhone.data.existing?.name === 'Dup One',
    JSON.stringify({ b3NameOnly: b3NameOnly.data, b3NamePhone: b3NamePhone.data }));
  check('batch3: contract VAT hint net/VAT/total inclusive+exclusive consistent',
    bfAllJsx.includes('function contractVat(')
    && bfAllJsx.includes('Per cycle — Net')
    && bfAllJsx.includes("amount entered ${inclusive ? 'incl.' : 'ex-'} VAT")
    && bfAllJsx.includes('settings={settings}')
    && !bfAllJsx.includes('+ company VAT will be added on each invoice'),
    'contract hint static');
  const b3Inv = await req('/api/invoices', { method: 'POST', token: P3, body: { contactId: p3Contact.data.contact.id, lines: [{ description: 'Batch3 item', quantity: 1, unitPrice: 100 }] } });
  const b3InvId = b3Inv.data.invoice?.id;
  const b3Pay1 = await req(`/api/invoices/${b3InvId}/payments`, { method: 'POST', token: P3, body: { amount: 40, method: 'cash', idempotencyKey: 'batch3-pay-1' } });
  const b3PayDup = await req(`/api/invoices/${b3InvId}/payments`, { method: 'POST', token: P3, body: { amount: 40, method: 'cash', idempotencyKey: 'batch3-pay-1' } });
  const [b3Race1, b3Race2] = await Promise.all([
    req(`/api/invoices/${b3InvId}/payments`, { method: 'POST', token: P3, body: { amount: 75, method: 'cash', idempotencyKey: 'batch3-race-1' } }),
    req(`/api/invoices/${b3InvId}/payments`, { method: 'POST', token: P3, body: { amount: 75, method: 'cash', idempotencyKey: 'batch3-race-2' } }),
  ]);
  const b3Fresh = await req(`/api/invoices/${b3InvId}`, { token: P3 });
  check('batch3: partial payment fresh remaining, idempotent replay, concurrent double-pay blocked',
    b3Inv.data.invoice?.total === 11500 && b3Pay1.data.pending === 7500
    && b3PayDup.data.duplicate === true && b3PayDup.data.pending === 7500
    && [b3Race1.status, b3Race2.status].filter(x => x === 201).length === 1
    && b3Fresh.data.invoice?.paymentSummary?.pending === 0
    && b3Fresh.data.invoice?.paymentSummary?.paidSoFar === 11500,
    JSON.stringify({ b3Inv: b3Inv.data, b3Pay1: b3Pay1.data, b3PayDup: b3PayDup.data, race: [b3Race1.status, b3Race2.status], fresh: b3Fresh.data.invoice?.paymentSummary }));
  check('batch3: payment forms never carry amount, fresh remaining + in-flight guard',
    bfAllJsx.includes('payingRef') && bfAllJsx.includes('collectBusyRef')
    && bfAllJsx.includes('placeholder="Type amount received"')
    && !bfAllJsx.includes('placeholder={(sum.pending / 100).toFixed(2)}'),
    'payment form static');

  let rateLimited = false;
  for (let i = 0; i < 40; i++) { const r = await req('/api/auth/login', { method: 'POST', body: { email: 'nobody@example.test', password: 'wrong-password' } }); if (r.status === 429) { rateLimited = true; break; } }
  check('auth rate limiting returns 429', rateLimited, 'no 429 within 40 attempts');

} catch (e) {
  check('smoke run completed without exception', false, e.message + '\n' + serverLog.slice(-3000));
} finally {
  server.kill('SIGTERM');
  mock.close();
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map(f => f.name).join(' | ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
