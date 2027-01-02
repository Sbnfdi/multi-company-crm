// Seller identity on invoice preview / print / PDF (Nomika retest
// 2027-01-02: seller name/VAT/CR/address saved in Settings, QR complete,
// but the invoice preview started at "Billed to" — no seller block).
// Temp DB only. Usage: node scripts/seller-print-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { receiptHtml } from '../src/offline-pos.js';

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -- ${String(detail).slice(0, 400)}`}`);
}
const src = f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const settings = src('CompanySettings.jsx'), css = src('styles.css');
const phaseA = src('PhaseA.jsx'), workspace = src('CRMWorkspace.jsx');
const sheet = settings.slice(settings.indexOf('export function DocumentSheet'),
  settings.indexOf('export function PaymentSummarySection'));

// ---------- Preview sheet: seller block first, labelled, with fallbacks ----------
check('PREVIEW: seller block renders before Billed to',
  sheet.indexOf('doc-sheet-head') > -1
  && sheet.indexOf('doc-sheet-head') < sheet.indexOf("t('Billed to')"));
check('PREVIEW: seller block is labelled Seller (not confused with buyer)',
  sheet.includes('Seller / البائع'));
check('PREVIEW: name/VAT/CR/address/IBAN from snapshot OR current settings',
  ['seller_name', 'seller_vat_number', 'seller_cr_number', 'seller_address', 'seller_iban',
   'sellerLegalName', 'vatNumber', 'crNumber', 'iban'].every(k => sheet.includes(k))
  && sheet.includes('settings.address'));
check('PREVIEW: camelCase create-response seller fields also honoured',
  ['sellerName', 'sellerVatNumber', 'sellerCrNumber', 'sellerAddress', 'sellerIban']
    .every(k => sheet.includes(k)));
check('PREVIEW: sheet header class is doc-sheet-head, never list doc-head',
  sheet.includes('className="doc-sheet-head"') && !sheet.includes('className="doc-head"'));

// ---------- CSS: header can never be hidden by list-header rules / print ----------
check('CSS: no max-width rule hides .doc-sheet-head',
  !/\.doc-sheet-head[^{]*\{[^}]*display:\s*none/.test(css));
check('CSS: print explicitly keeps seller header visible',
  /@media print\{[^}]*\.doc-sheet-head\{[^}]*display:\s*flex!important/.test(css.replace(/\n/g, '')));

// ---------- POS receipt + offline receipt seller identity ----------
check('RECEIPT: POS receipt prints address/CR/IBAN with settings fallback',
  phaseA.includes('receipt.invoice.seller_address || receipt.settings.address')
  && phaseA.includes('receipt.invoice.seller_cr_number || receipt.settings.crNumber')
  && phaseA.includes('receipt.invoice.seller_iban || receipt.settings.iban')
  && phaseA.includes('receipt.invoice.seller_vat_number || receipt.settings.vatNumber'));
const offline = receiptHtml({
  provisionalNumber: 'OFF-20270102-XYZ', soldAt: '2027-01-02T10:00:00Z',
  contactName: 'Walk-in customer', paymentMode: 'paid',
  lines: [{ description: 'Rice', quantity: 1, unitPrice: 100 }], expectedTotalCents: 11500,
}, { companyName: 'Seller Co', currencySymbol: 'SAR ',
  seller: { name: 'Seller Legal Co', vatNumber: '300000000000003', crNumber: '1010123456',
    address: 'King Fahd Road, Riyadh', iban: 'SA0380000000608010167519' } });
check('RECEIPT: offline receipt prints seller name/VAT/CR/address/IBAN',
  ['Seller Legal Co', '300000000000003', '1010123456', 'King Fahd Road, Riyadh',
   'SA0380000000608010167519'].every(s => offline.includes(s)), offline.slice(0, 500));
check('RECEIPT: offline print call passes seller settings through',
  workspace.includes('seller:{name:settings?.sellerLegalName||companyName'));

// ---------- API + PDF (temp DB) ----------
const port = 7400 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-seller-'));
const stamp = Date.now().toString(36);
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
async function raw(path, token) {
  const r = await fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
}
const server = spawn('node', ['server/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env, PORT: String(port),
    JWT_SECRET: 'seller-print-throwaway-secret-0123456789',
    TURSO_DATABASE_URL: `file:${join(dir, 'test.db')}`, TURSO_AUTH_TOKEN: '',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    INTEGRATION_ENCRYPTION_KEY: 'seller-print-throwaway-key-012345',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

const SELLER = {
  sellerLegalName: 'Nomika Seller Trading Company',
  vatNumber: '300000000000003', crNumber: '1010123456',
  address: 'King Fahd Road, Al Olaya, Riyadh 12212',
  iban: 'SA0380000000608010167519',
};
try {
  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }
  const su = await req('/api/auth/signup', { method: 'POST', body: {
    email: `seller-${stamp}@example.test`, password: 'seller-password-1',
    name: 'Owner', companyName: 'TEST' } });
  const token = su.data.token;
  check('API: signup on temp DB', !!token, JSON.stringify(su.data).slice(0, 200));

  // Invoice issued BEFORE seller details are saved (empty snapshot):
  // preview/PDF must fall back to the settings saved afterwards.
  const early = await req('/api/invoices', { method: 'POST', token, body: {
    lines: [{ description: 'Early item', quantity: 1, unitPrice: 100 }] } });
  const earlyId = early.data.invoice?.id;
  check('API: early invoice created before seller save', early.status === 201 && !!earlyId,
    JSON.stringify(early.data).slice(0, 200));

  const saved = await req('/api/company-settings', { method: 'PUT', token, body: {
    currencyCode: 'SAR', currencySymbol: 'SAR', ...SELLER } });
  check('API: seller details save (name/VAT/CR/address/IBAN)',
    saved.status === 200 && saved.data.settings.sellerLegalName === SELLER.sellerLegalName
    && saved.data.settings.vatNumber === SELLER.vatNumber
    && saved.data.settings.crNumber === SELLER.crNumber
    && saved.data.settings.address === SELLER.address
    && saved.data.settings.iban === SELLER.iban,
    JSON.stringify(saved.data).slice(0, 300));

  const earlyPdf = await raw(`/api/invoices/${earlyId}/pdf`, token);
  const earlyText = earlyPdf.buf.toString('latin1');
  check('PDF: pre-save invoice falls back to saved seller name/VAT/CR/address/IBAN',
    earlyPdf.status === 200
    && [SELLER.sellerLegalName, SELLER.vatNumber, SELLER.crNumber, SELLER.address, SELLER.iban]
      .every(s => earlyText.includes(s)),
    `${earlyPdf.status} ${earlyPdf.buf.length}`);
  check('PDF: seller block prints before Billed to',
    earlyText.indexOf(SELLER.sellerLegalName) > -1
    && earlyText.indexOf(SELLER.sellerLegalName) < earlyText.indexOf('Billed to'));

  // Invoice issued AFTER save: snapshot carries the seller identity.
  const inv = await req('/api/invoices', { method: 'POST', token, body: {
    lines: [{ description: 'Seller item', quantity: 1, unitPrice: 100 }] } });
  const invId = inv.data.invoice?.id;
  const detail = await req(`/api/invoices/${invId}`, { token });
  const d = detail.data.invoice || {};
  check('API: invoice detail carries seller snapshot for the preview',
    d.seller_name === SELLER.sellerLegalName && d.seller_vat_number === SELLER.vatNumber
    && d.seller_cr_number === SELLER.crNumber && d.seller_address === SELLER.address
    && d.seller_iban === SELLER.iban, JSON.stringify(d).slice(0, 300));
  const pdf = await raw(`/api/invoices/${invId}/pdf`, token);
  const pdfText = pdf.buf.toString('latin1');
  check('PDF: seller name/VAT/CR/address/IBAN all print',
    pdf.status === 200
    && [SELLER.sellerLegalName, SELLER.vatNumber, SELLER.crNumber, SELLER.address, SELLER.iban]
      .every(s => pdfText.includes(s)), `${pdf.status} ${pdf.buf.length}`);

  // Long seller name/address: IDs must still print in full and no
  // seller line may run off the 595pt page (approx Helvetica widths).
  const longName = 'Al Nomika International Trading and Contracting Company Limited';
  const longAddress = 'Building 1234, King Fahd Road, Al Olaya District, Riyadh 12212, Kingdom of Saudi Arabia';
  await req('/api/company-settings', { method: 'PUT', token, body: {
    sellerLegalName: longName, address: longAddress } });
  const longPdf = await raw(`/api/invoices/${earlyId}/pdf`, token);
  const longText = longPdf.buf.toString('latin1');
  check('PDF: long seller name/address still print VAT/CR/IBAN in full',
    [SELLER.vatNumber, SELLER.crNumber, SELLER.iban].every(s => longText.includes(s)));
  const textOps = [...longText.matchAll(/BT \/F[12] ([\d.]+) Tf ([\d.]+) ([\d.]+) Td \(((?:\\.|[^()\\])*)\) Tj ET/g)]
    .map(m => ({ size: Number(m[1]), x: Number(m[2]), y: Number(m[3]), s: m[4] }));
  const sellerOps = textOps.filter(o => /Nomika|King Fahd|VAT No|CR No|IBAN/.test(o.s));
  check('PDF: seller lines fit inside the page width',
    sellerOps.length > 0 && sellerOps.every(o => o.x + o.s.length * o.size * 0.55 <= 600),
    JSON.stringify(sellerOps));
  check('PDF: seller ID lines are dark-on-white below the brand band (visible)',
    sellerOps.filter(o => /VAT No|CR No|IBAN/.test(o.s)).every(o => o.y < 752),
    JSON.stringify(sellerOps));

  // POS receipt payload carries everything the receipt print needs.
  const sale = await req('/api/pos/sales', { method: 'POST', token, body: {
    paymentMode: 'paid', method: 'cash', idempotencyKey: `seller-sale-${stamp}`,
    lines: [{ description: 'Counter item', quantity: 1, unitPrice: 50 }] } });
  const saleId = sale.data.sale?.id || sale.data.invoice?.id;
  const receipt = await req(`/api/pos/sales/${saleId}/receipt`, { token });
  const r = receipt.data.receipt || {};
  check('API: POS receipt carries seller snapshot + settings',
    receipt.status === 200
    && (r.invoice?.seller_name === longName || r.settings?.sellerLegalName === longName)
    && r.invoice?.seller_vat_number === SELLER.vatNumber
    && r.invoice?.seller_cr_number === SELLER.crNumber
    && r.invoice?.seller_address === longAddress
    && r.invoice?.seller_iban === SELLER.iban,
    JSON.stringify(r.invoice).slice(0, 300));
} catch (e) {
  check('harness completed without exception', false, e.stack || e.message);
  console.log(serverLog.slice(-2000));
} finally {
  server.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
