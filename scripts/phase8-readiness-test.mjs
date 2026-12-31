// Phase 8 (retest): ZATCA Phase 2 / seller VAT code-side readiness and
// WhatsApp/email/SMS/cron setup warnings. No real external sends: the
// server runs with NO provider keys, NO CRON_SECRET and NO
// INTEGRATION_ENCRYPTION_KEY, so every warning must fire by name.
// Spawns the API against an isolated temp SQLite DB. No real data.
// Usage: node scripts/phase8-readiness-test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const port = 7000 + Math.floor(Math.random() * 300);
const base = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'fieldnote-p8-'));
const stamp = Date.now().toString(36);
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -- ${String(detail).slice(0, 400)}`}`);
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
const env = { ...process.env, PORT: String(port),
  JWT_SECRET: 'phase8-throwaway-secret-0123456789abcdef',
  TURSO_DATABASE_URL: `file:${join(dir, 'test.db')}`, TURSO_AUTH_TOKEN: '',
  API_RATE_LIMIT_PER_MINUTE: '100000' };
for (const k of ['CRON_SECRET', 'INTEGRATION_ENCRYPTION_KEY', 'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET', 'EMAIL_API_KEY', 'EMAIL_API_URL',
  'SMS_API_KEY', 'SMS_API_URL']) delete env[k];
const server = spawn('node', ['server/index.js'], {
  cwd: new URL('..', import.meta.url).pathname, env, stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });
const src = f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

try {
  for (let i = 0; i < 100; i++) {
    try { const h = await req('/api/health'); if (h.status === 200) break; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }
  const su = await req('/api/auth/signup', { method: 'POST', body: { email: `p8-${stamp}@example.test`, password: 'p8-password-1', name: 'Owner', companyName: 'P8 Co' } });
  const token = su.data.token;

  // ---------- Seller completeness warnings ----------
  const inv = await req('/api/invoices', { method: 'POST', token, body: { lines: [{ description: 'Item', quantity: 1, unitPrice: 100 }] } });
  const missing = inv.data.invoice?.sellerDetailsMissing || [];
  check('SELLER: new company invoice warns VAT + legal name + CR + address + IBAN missing',
    ['vatNumber', 'sellerLegalName', 'crNumber', 'address', 'iban'].every(k => missing.includes(k)),
    JSON.stringify(missing));
  await req('/api/company-settings', { method: 'PUT', token, body: {
    vatNumber: '300000000000003', sellerLegalName: 'P8 Trading Co', crNumber: '1010123456',
    address: 'King Fahd Road, Riyadh', iban: 'SA0380000000608010167519' } });
  const inv2 = await req('/api/invoices', { method: 'POST', token, body: { lines: [{ description: 'Item', quantity: 1, unitPrice: 100 }] } });
  check('SELLER: complete seller details -> no warning',
    (inv2.data.invoice?.sellerDetailsMissing || []).length === 0,
    JSON.stringify(inv2.data.invoice?.sellerDetailsMissing));

  // ---------- ZATCA Phase 2 onboarding readiness ----------
  const z = await req('/api/zatca/settings', { token });
  const zatca = z.data.zatca || {};
  check('ZATCA: Phase 1 label is honest (not sent to ZATCA yet)',
    zatca.phase === 'phase1' && /not sent to ZATCA yet/.test(zatca.phaseLabel || ''), zatca.phaseLabel);
  check('ZATCA: onboarding steps CSR -> OTP/CSID -> checks -> production CSID present',
    ['details', 'csr', 'compliance_csid', 'compliance_checks', 'production_csid']
      .every(k => (zatca.onboardingSteps || []).some(s => s.key === k)),
    JSON.stringify(zatca.onboardingSteps));
  check('ZATCA: missingSetup names structured address + production CSID/OTP',
    (zatca.missingSetup || []).some(m => /structured seller address/.test(m))
    && (zatca.missingSetup || []).some(m => /production CSID.*OTP/.test(m)),
    JSON.stringify(zatca.missingSetup));

  // ---------- Integrations readiness (nothing configured) ----------
  const info = await req('/api/integrations', { token });
  const r = info.data.readiness || {};
  check('WHATSAPP: not ready, missing names access token + number',
    r.whatsapp?.ready === false && r.whatsapp.missing.some(m => /access token/.test(m))
    && r.whatsapp.missing.some(m => /business number/.test(m)), JSON.stringify(r.whatsapp));
  check('EMAIL: not ready, missing names API key + from address',
    r.email?.ready === false && r.email.missing.some(m => /API key/.test(m))
    && r.email.missing.some(m => /from address/.test(m)), JSON.stringify(r.email));
  check('SMS: not ready, missing names API key + sender',
    r.sms?.ready === false && r.sms.missing.some(m => /API key/.test(m))
    && r.sms.missing.some(m => /sender/.test(m)), JSON.stringify(r.sms));
  check('CRON: not ready, missing names CRON_SECRET',
    r.cron?.ready === false && r.cron.missing.some(m => /CRON_SECRET/.test(m)), JSON.stringify(r.cron));
  check('ENCRYPTION: fallback warned, names INTEGRATION_ENCRYPTION_KEY',
    r.encryption?.ready === false && r.encryption.missing.some(m => /INTEGRATION_ENCRYPTION_KEY/.test(m)),
    JSON.stringify(r.encryption));

  // Cron endpoint refuses without the secret (no silent daily jobs).
  const cron = await req('/api/jobs/run', { method: 'POST', body: {} });
  check('CRON: /api/jobs/run without CRON_SECRET -> 503 not switched on',
    cron.status === 503, `${cron.status} ${JSON.stringify(cron.data)}`);

  // Queued is not sent: queue a reminder, it must stay pending_provider.
  const remind = await req(`/api/invoices/${inv2.data.invoice.id}/remind`, { method: 'POST', token, body: { channel: 'email' } });
  const queue = await req('/api/delivery-queue', { token });
  const rows = queue.data.queue || [];
  check('QUEUE: reminder with no provider stays queued (pending_provider), never "sent"',
    rows.length > 0 && rows.every(q => q.status !== 'sent')
    && rows.some(q => q.status === 'pending_provider'),
    `remind=${remind.status} queue=${JSON.stringify(rows.map(q => q.status))}`);

  // ---------- UI warnings (source-level) ----------
  const workspace = src('CRMWorkspace.jsx'), settings = src('CompanySettings.jsx'),
    phaseC = src('PhaseC.jsx'), phaseA = src('PhaseA.jsx'), zatcaUi = src('ZatcaPhase2.jsx');
  check('UI: Overview seller-incomplete banner links to Settings tax card',
    workspace.includes('SELLER DETAILS INCOMPLETE') && workspace.includes("localStorage.setItem('fieldnote-settings-open','tax')"));
  check('UI: Settings tax warning names legal name/CR/address/IBAN',
    settings.includes('seller legal name') && settings.includes('ZATCA tax invoices must show'));
  check('UI: Integrations readiness rows name missing inputs',
    phaseC.includes('Setup readiness') && phaseC.includes('Still needed:'));
  check('UI: queue labels honest (queued not sent / sent to provider)',
    phaseC.includes('queued — not sent yet') && phaseA.includes('queued — not sent yet')
    && phaseC.includes('delivery receipt not tracked'));
  check('UI: ZATCA onboarding steps CSR/OTP/CSID clear in Settings panel',
    zatcaUi.includes('1. Generate key pair + CSR') && zatcaUi.includes('Fatoora portal OTP')
    && zatcaUi.includes('4. Request production CSID'));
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
