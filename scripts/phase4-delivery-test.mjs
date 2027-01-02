// Phase 4: delivery reliability — claim/lease (no concurrent duplicate),
// retry backoff + dead-letter + requeue, readiness mirroring the send
// path (incl. decrypt failure, webhook, template, partial env), provider
// timeout, opt-outs (automation/contract/helpdesk + send-time), generic
// email/SMS contract + named adapters, WhatsApp template sends, and
// persisted/honest/stale cron outcomes.
// Mock providers only (local HTTP), isolated temp SQLite, no real sends.
// Usage: node scripts/phase4-delivery-test.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createClient } from '@libsql/client';

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -- ${String(detail).slice(0, 500)}`}`);
}

// ---- mock provider ----
const captures = [];
let flakyHits = 0;
const mock = createServer((req, res) => {
  let raw = '';
  req.on('data', d => { raw += d; });
  req.on('end', () => {
    let body = {}; try { body = JSON.parse(raw); } catch { body = { raw }; }
    captures.push({ method: req.method, path: req.url, auth: req.headers.authorization || '',
      idempotency: req.headers['x-idempotency-key'] || req.headers['idempotency-key'] || '', body });
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/email-delay') return setTimeout(() => json(200, { id: 'delay-1' }), 150);
    if (req.url === '/email-slow') return setTimeout(() => json(200, { id: 'slow-1' }), 900);
    if (req.url === '/email-flaky') { flakyHits++; return flakyHits === 1 ? json(500, { message: 'provider boom' }) : json(200, { id: 'flaky-ok' }); }
    if (req.url === '/email-500') return json(500, { message: 'always down' });
    if (req.url === '/email-bad') return json(400, { message: 'invalid recipient' });
    if (req.method === 'GET') return json(200, { display_phone_number: '+966500000001', verified_name: 'P4 Co' });
    return json(200, { id: `mock-${captures.length}`, messages: [{ id: 'wamid.mock' }] });
  });
});
await new Promise(r => mock.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mock.address().port}`;

const dir = mkdtempSync(join(tmpdir(), 'fieldnote-p4-'));
const stamp = Date.now().toString(36);
function startServer(port, dbFile, extraEnv = {}) {
  const env = { ...process.env, PORT: String(port),
    JWT_SECRET: 'phase4-throwaway-secret-0123456789abcdef',
    INTEGRATION_ENCRYPTION_KEY: 'phase4-throwaway-encryption-key-0123456789',
    TURSO_DATABASE_URL: `file:${join(dir, dbFile)}`, TURSO_AUTH_TOKEN: '',
    API_RATE_LIMIT_PER_MINUTE: '100000',
    WHATSAPP_GRAPH_BASE_URL: mockBase,
    PROVIDER_TIMEOUT_MS: '250', DELIVERY_RETRY_BASE_MS: '60000', DELIVERY_MAX_ATTEMPTS: '2',
    ...extraEnv };
  for (const k of ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET',
    'WHATSAPP_PHONE_NUMBER_ID', 'EMAIL_API_KEY', 'EMAIL_API_URL', 'EMAIL_FROM',
    'SMS_API_KEY', 'SMS_API_URL', 'SMS_SENDER']) if (!(k in extraEnv)) delete env[k];
  const server = spawn('node', ['server/index.js'], {
    cwd: new URL('..', import.meta.url).pathname, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });
  return { server, base: `http://127.0.0.1:${port}`, log: () => log };
}
async function req(base, path, { method = 'GET', token, body, headers = {} } = {}) {
  const r = await fetch(base + path, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: r.status, data };
}
async function waitUp(base) {
  for (let i = 0; i < 100; i++) {
    try { const h = await req(base, '/api/health'); if (h.status === 200) return true; } catch { /* boot */ }
    await new Promise(r => setTimeout(r, 200));
  }
  return false;
}

const port = 7200 + Math.floor(Math.random() * 300);
const { server, base, log } = startServer(port, 'test.db', { CRON_SECRET: 'phase4-cron-secret-123456' });
const db = createClient({ url: `file:${join(dir, 'test.db')}` });
let server2 = null;

try {
  check('server boots', await waitUp(base), log().slice(-500));
  const su = await req(base, '/api/auth/signup', { method: 'POST',
    body: { email: `p4-${stamp}@example.test`, password: 'p4-password-1', name: 'Owner', companyName: 'P4 Co' } });
  const token = su.data.token, companyId = su.data.user.companyId;
  const queueRow = async (channel, recipient, kind = 'automation', contactId = null, body = 'Hello from P4') => {
    const id = randomUUID();
    await db.execute({ sql: `INSERT INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,contact_id,status)
      VALUES(?,?,?,?,?,?,?,?,'pending_provider')`, args: [id, companyId, channel, recipient, 'P4 subject', body, kind, contactId] });
    return id;
  };
  const rowState = async id => (await db.execute({ sql: 'SELECT * FROM delivery_queue WHERE id=?', args: [id] })).rows[0];
  const process = (body = { force: true }) => req(base, '/api/integrations/process-queue', { method: 'POST', token, body });
  const configure = body => req(base, '/api/integrations', { method: 'PUT', token, body });

  // ---- readiness before setup: exact blockers + webhook + template + cron stale ----
  let info = await req(base, '/api/integrations', { token });
  let r = info.data.readiness;
  check('READINESS: whatsapp blockers name token + phone number ID, template warned',
    r.whatsapp.ready === false
    && r.whatsapp.blockers.some(m => /access token/.test(m))
    && r.whatsapp.blockers.some(m => /phone number ID/.test(m))
    && r.whatsapp.warnings.some(m => /24-hour/.test(m)), JSON.stringify(r.whatsapp));
  check('READINESS: webhook blockers name verify token, app-secret warning',
    r.whatsappWebhook.ready === false
    && r.whatsappWebhook.blockers.some(m => /verify token/.test(m))
    && r.whatsappWebhook.warnings.some(m => /app secret/.test(m)), JSON.stringify(r.whatsappWebhook));
  check('READINESS: email/sms blockers name key + URL, identity warnings present',
    r.email.blockers.some(m => /API key/.test(m)) && r.email.blockers.some(m => /API URL/.test(m))
    && r.email.warnings.some(m => /from address/.test(m))
    && r.sms.blockers.some(m => /API key/.test(m)) && r.sms.warnings.some(m => /sender/.test(m)),
    JSON.stringify([r.email, r.sms]));
  check('READINESS: generic contract documented for email + SMS',
    /Generic email contract/.test(r.email.providerContract.detail)
    && /Generic SMS contract/.test(r.sms.providerContract.detail), JSON.stringify(r.email.providerContract));
  check('CRON: configured but never run -> stale warning, not ready',
    r.cron.configured === true && r.cron.stale === true && r.cron.ready === false
    && r.cron.blockers.some(m => /no automatic/.test(m)), JSON.stringify(r.cron));

  // ---- configure company providers (mock) ----
  await configure({ whatsappNumber: '+966500000001', whatsappPhoneNumberId: '111222333',
    whatsappAccessToken: 'wa-token-p4', whatsappVerifyToken: 'verify-p4', whatsappAppSecret: 'appsecret-p4',
    emailFrom: 'billing@p4.example', emailApiUrl: `${mockBase}/email-delay`, emailApiKey: 'email-key-p4',
    smsSender: 'P4CO', smsApiUrl: `${mockBase}/sms-ok`, smsApiKey: 'sms-key-p4' });
  info = await req(base, '/api/integrations', { token }); r = info.data.readiness;
  check('READINESS: configured channels ready, webhook ready, template still warned',
    r.whatsapp.ready && r.email.ready && r.sms.ready && r.whatsappWebhook.ready
    && r.whatsapp.warnings.some(m => /template/.test(m)), JSON.stringify(r));

  // ---- concurrent duplicate: two workers, one row, one send ----
  captures.length = 0;
  const dupId = await queueRow('email', 'dup@example.test');
  const [p1, p2] = await Promise.all([process(), process()]);
  const dupSends = captures.filter(c => c.path === '/email-delay' && c.body.to === 'dup@example.test');
  check('CLAIM: concurrent process-queue sends exactly once',
    dupSends.length === 1 && (p1.data.sent + p2.data.sent) === 1
    && (await rowState(dupId)).status === 'sent',
    `sends=${dupSends.length} sent=${p1.data.sent}+${p2.data.sent}`);
  check('GENERIC: email payload shape + idempotency key header',
    dupSends[0]?.body.from === 'billing@p4.example' && dupSends[0]?.body.subject === 'P4 subject'
    && !!dupSends[0]?.idempotency, JSON.stringify(dupSends[0]));

  // ---- retry backoff, then success ----
  await configure({ emailApiUrl: `${mockBase}/email-flaky` });
  const flakyId = await queueRow('email', 'flaky@example.test');
  let res = await process();
  let st = await rowState(flakyId);
  check('RETRY: 500 schedules retry with future next_attempt_at, attempt counted',
    res.data.retried === 1 && st.status === 'pending_provider' && Number(st.attempts) === 1
    && st.next_attempt_at > new Date().toISOString(), JSON.stringify([res.data, st.next_attempt_at]));
  res = await process({ force: false });
  check('RETRY: backoff respected without force (row not examined)', res.data.examined === 0, JSON.stringify(res.data));
  res = await process();
  st = await rowState(flakyId);
  check('RETRY: forced retry succeeds after provider recovers',
    res.data.sent === 1 && st.status === 'sent' && Number(st.attempts) === 2, JSON.stringify(res.data));

  // ---- permanent failure dead-letters; requeue revives ----
  await configure({ emailApiUrl: `${mockBase}/email-bad` });
  const badId = await queueRow('email', 'bad@example.test');
  res = await process(); st = await rowState(badId);
  check('DEAD-LETTER: permanent 400 dead-letters immediately',
    res.data.deadLetter === 1 && st.status === 'failed' && !!st.dead_letter_at, JSON.stringify([res.data, st.status]));
  const rq = await req(base, `/api/integrations/queue/${badId}/requeue`, { method: 'POST', token, body: {} });
  st = await rowState(badId);
  check('REQUEUE: dead-letter back to pending with fresh attempts',
    rq.status === 200 && st.status === 'pending_provider' && Number(st.attempts) === 0 && !st.dead_letter_at,
    JSON.stringify(rq));
  await configure({ emailApiUrl: `${mockBase}/email-ok` });
  res = await process();
  check('REQUEUE: requeued message then sends', res.data.sent === 1 && (await rowState(badId)).status === 'sent', JSON.stringify(res.data));

  // ---- exhausted retries dead-letter ----
  await configure({ emailApiUrl: `${mockBase}/email-500` });
  const deadId = await queueRow('email', 'dead@example.test');
  await process(); res = await process(); st = await rowState(deadId);
  check('DEAD-LETTER: retryable failure dead-letters at max attempts',
    res.data.deadLetter === 1 && st.status === 'failed' && Number(st.attempts) === 2, JSON.stringify([res.data, st.attempts]));

  // ---- provider timeout is retryable and bounded ----
  await configure({ emailApiUrl: `${mockBase}/email-slow` });
  const slowId = await queueRow('email', 'slow@example.test');
  const t0 = Date.now(); res = await process(); const elapsed = Date.now() - t0;
  st = await rowState(slowId);
  check('TIMEOUT: hung provider times out, retry scheduled, worker not hung',
    res.data.retried === 1 && /timed out/.test(st.last_error) && elapsed < 800,
    `elapsed=${elapsed} err=${st.last_error}`);
  await db.execute({ sql: "DELETE FROM delivery_queue WHERE id=?", args: [slowId] });

  // ---- opt-out at send time + requeue refusal ----
  await configure({ emailApiUrl: `${mockBase}/email-ok` });
  const contact = await req(base, '/api/contacts', { method: 'POST', token,
    body: { name: 'Opted Out', email: 'opted@example.test', phone: '+966500000099', stage: 'lead' } });
  const contactId = contact.data.contact.id;
  await req(base, `/api/contacts/${contactId}/opt-out`, { method: 'PATCH', token, body: { channel: 'email', optedOut: true } });
  captures.length = 0;
  const optId = await queueRow('email', 'opted@example.test', 'automation', contactId);
  res = await process(); st = await rowState(optId);
  check('OPT-OUT: send-time guard blocks queued-before-opt-out message',
    res.data.optedOut === 1 && st.status === 'failed' && captures.length === 0, JSON.stringify(res.data));
  const rqOpt = await req(base, `/api/integrations/queue/${optId}/requeue`, { method: 'POST', token, body: {} });
  check('OPT-OUT: opted-out row cannot be requeued', rqOpt.status === 409, JSON.stringify(rqOpt));

  // ---- automation opt-out at enqueue ----
  await req(base, '/api/automation/rules', { method: 'POST', token,
    body: { name: 'P4 idle lead', trigger: 'lead_idle', days: 0, channel: 'email', template: 'Hello {{name}}' } });
  const auto = await req(base, '/api/automation/run', { method: 'POST', token, body: {} });
  const autoQueue = await db.execute({ sql: "SELECT id FROM delivery_queue WHERE company_id=? AND kind='automation' AND contact_id=? AND id!=?", args: [companyId, contactId, optId] });
  check('OPT-OUT: automation queues nothing for opted-out lead (task still created)',
    auto.data.actions?.some(a => a.optedOut === true && a.messageQueued === false) && autoQueue.rows.length === 0,
    JSON.stringify(auto.data.actions));

  // ---- contract billing opt-out ----
  const today = new Date().toISOString().slice(0, 10);
  await req(base, '/api/contracts', { method: 'POST', token,
    body: { contactId, title: 'P4 contract', cycle: 'monthly', amount: 100, startDate: today, nextBillingDate: today } });
  const billing = await req(base, '/api/contracts/run-billing', { method: 'POST', token, body: {} });
  const contractQueue = await db.execute({ sql: "SELECT id FROM delivery_queue WHERE company_id=? AND kind IN ('contract_invoice','contract_renewal') AND contact_id=?", args: [companyId, contactId] });
  check('OPT-OUT: contract bills but queues no email for opted-out contact',
    billing.data.billed?.length === 1 && contractQueue.rows.length === 0, JSON.stringify(billing.data));

  // ---- helpdesk reply opt-out ----
  const ticket = await req(base, '/api/helpdesk/tickets', { method: 'POST', token,
    body: { contactId, subject: 'P4 help', description: 'help' } });
  const reply = await req(base, `/api/helpdesk/tickets/${ticket.data.ticket.id}/replies`,
    { method: 'POST', token, body: { body: 'We fixed it', visibility: 'public' } });
  const ticketQueue = await db.execute({ sql: "SELECT id FROM delivery_queue WHERE company_id=? AND kind='ticket_reply'", args: [companyId] });
  check('OPT-OUT: helpdesk public reply queues no email for opted-out contact',
    reply.data.emailOptedOut === true && reply.data.emailQueued === false && ticketQueue.rows.length === 0,
    JSON.stringify(reply.data));

  // ---- WhatsApp template send, then free-form ----
  await configure({ whatsappTemplateName: 'invoice_reminder', whatsappTemplateLanguage: 'en_US' });
  info = await req(base, '/api/integrations', { token });
  check('TEMPLATE: readiness warning clears once template configured',
    !info.data.readiness.whatsapp.warnings.some(m => /template/.test(m)), JSON.stringify(info.data.readiness.whatsapp));
  captures.length = 0;
  await queueRow('whatsapp', '+966500000077', 'invoice_reminder', null, 'Invoice INV-1\nis due   tomorrow');
  res = await process();
  const tpl = captures.find(c => c.path.includes('/messages'));
  check('TEMPLATE: send uses approved template with sanitised body parameter',
    res.data.sent === 1 && tpl?.body.type === 'template' && tpl?.body.template?.name === 'invoice_reminder'
    && tpl?.body.template?.language?.code === 'en_US'
    && tpl?.body.template?.components?.[0]?.parameters?.[0]?.text === 'Invoice INV-1 is due tomorrow',
    JSON.stringify(tpl?.body));
  await configure({ whatsappTemplateName: '', whatsappTemplateLanguage: '' });
  captures.length = 0;
  await queueRow('whatsapp', '+966500000077', 'invoice_reminder', null, 'Free form hello');
  await process();
  check('TEMPLATE: without template, free-form text is used (24h window)',
    captures.find(c => c.path.includes('/messages'))?.body.type === 'text', JSON.stringify(captures[0]?.body));

  // ---- named adapters detected by provider URL ----
  for (const [url, name] of [['https://api.resend.com/emails', 'Resend'],
      ['https://api.sendgrid.com/v3/mail/send', 'SendGrid'],
      ['https://api.mailgun.net/v3/example.com/messages', 'Mailgun']]) {
    await configure({ emailApiUrl: url });
    info = await req(base, '/api/integrations', { token });
    check(`ADAPTER: ${name} URL detected`, info.data.readiness.email.providerContract.name === name,
      JSON.stringify(info.data.readiness.email.providerContract));
  }
  await configure({ smsApiUrl: 'https://api.twilio.com/2010-04-01/Accounts/ACx/Messages.json' });
  info = await req(base, '/api/integrations', { token });
  check('ADAPTER: Twilio SMS URL detected', info.data.readiness.sms.providerContract.name === 'Twilio',
    JSON.stringify(info.data.readiness.sms.providerContract));
  await configure({ emailApiUrl: `${mockBase}/email-ok`, smsApiUrl: `${mockBase}/sms-ok` });

  // ---- decrypt failure mirrors in readiness + test ----
  await db.execute({ sql: "UPDATE integration_settings SET email_api_key_enc='v1.invalid.invalid.invalid' WHERE company_id=?", args: [companyId] });
  info = await req(base, '/api/integrations', { token });
  const testBroken = await req(base, '/api/integrations/email/test', { method: 'POST', token, body: {} });
  check('DECRYPT: readiness + test name the undecryptable saved key',
    info.data.readiness.email.ready === false
    && info.data.readiness.email.blockers.some(m => /could not be decrypted/.test(m))
    && testBroken.data.ok === false && /decrypted/.test(testBroken.data.message),
    JSON.stringify([info.data.readiness.email, testBroken.data.message]));
  await configure({ emailApiKey: 'email-key-p4' });

  // ---- cron: overlap refused, outcome persisted, honest partial, stale ----
  await db.execute({ sql: "INSERT INTO cron_runs(id,status,started_at) VALUES(?,'running',CURRENT_TIMESTAMP)", args: [randomUUID()] });
  let cron = await req(base, '/api/jobs/run', { method: 'POST', body: {}, headers: { 'x-cron-secret': 'phase4-cron-secret-123456' } });
  check('CRON: overlapping run refused with 409', cron.status === 409 && cron.data.ok === false, JSON.stringify(cron));
  await db.execute({ sql: "DELETE FROM cron_runs WHERE status='running'" });
  // Pending queue (provider removed) must make the run partial, not ok.
  await req(base, '/api/integrations/email/credentials', { method: 'DELETE', token });
  const pendingId = await queueRow('email', 'pending@example.test');
  cron = await req(base, '/api/jobs/run', { method: 'POST', body: {}, headers: { 'x-cron-secret': 'phase4-cron-secret-123456' } });
  check('CRON: pending queue -> ok:false status:partial with named reason',
    cron.status === 200 && cron.data.ok === false && cron.data.status === 'partial'
    && cron.data.errors?.some(e => /still pending/.test(e)), JSON.stringify([cron.data.ok, cron.data.status, cron.data.errors]));
  const cronRow = (await db.execute({ sql: 'SELECT * FROM cron_runs ORDER BY started_at DESC LIMIT 1' })).rows[0];
  check('CRON: outcome persisted in cron_runs',
    cronRow?.status === 'partial' && !!cronRow.finished_at && /still pending/.test(cronRow.error || ''),
    JSON.stringify(cronRow));
  info = await req(base, '/api/integrations', { token });
  check('CRON: readiness shows last run, no longer stale',
    info.data.readiness.cron.stale === false && info.data.readiness.cron.lastRun?.status === 'partial',
    JSON.stringify(info.data.readiness.cron));
  await db.execute({ sql: "UPDATE cron_runs SET started_at=datetime('now','-2 days')" });
  info = await req(base, '/api/integrations', { token });
  check('CRON: run older than 36h flagged stale by name',
    info.data.readiness.cron.stale === true
    && info.data.readiness.cron.blockers.some(m => /36 hours/.test(m)), JSON.stringify(info.data.readiness.cron));
  // Owner password change bumps token_version; cron's internal token
  // must carry it or billing/automation 401 (previously masked).
  const pw = await req(base, '/api/auth/change-password', { method: 'POST', token,
    body: { currentPassword: 'p4-password-1', newPassword: 'p4-password-2' } });
  check('CRON: owner password change succeeds (token_version bumped)', pw.status === 200, JSON.stringify(pw));
  // Restore provider, drain pending, clean cron run is honestly ok.
  await configure({ emailApiUrl: `${mockBase}/email-ok`, emailApiKey: 'email-key-p4' });
  await process();
  cron = await req(base, '/api/jobs/run', { method: 'POST', body: {}, headers: { 'x-cron-secret': 'phase4-cron-secret-123456' } });
  check('CRON: clean run reports ok:true status:ok (incl. after password change)',
    cron.data.ok === true && cron.data.status === 'ok'
    && cron.data.billing.every(b => b.status === 200) && cron.data.automation.every(b => b.status === 200),
    JSON.stringify([cron.data.ok, cron.data.status, cron.data.errors, cron.data.billing]));

  // ---- partial env fallback names the exact missing variable ----
  const s2 = startServer(port + 1, 'test2.db', { EMAIL_API_KEY: 'env-only-key', SMS_API_URL: `${mockBase}/sms-ok`,
    WHATSAPP_ACCESS_TOKEN: 'env-wa-token' });
  server2 = s2.server;
  check('second server boots (partial env)', await waitUp(s2.base), s2.log().slice(-300));
  const su2 = await req(s2.base, '/api/auth/signup', { method: 'POST',
    body: { email: `p4b-${stamp}@example.test`, password: 'p4-password-1', name: 'Owner', companyName: 'P4 Env Co' } });
  const info2 = await req(s2.base, '/api/integrations', { token: su2.data.token });
  const r2 = info2.data.readiness;
  check('ENV: half-set fallbacks name EMAIL_API_URL / SMS_API_KEY / phone number ID',
    r2.email.blockers.some(m => /EMAIL_API_URL/.test(m))
    && r2.sms.blockers.some(m => /SMS_API_KEY/.test(m))
    && r2.whatsapp.blockers.some(m => /phone number ID/.test(m)),
    JSON.stringify([r2.email.blockers, r2.sms.blockers, r2.whatsapp.blockers]));
} catch (e) {
  check('harness completed without exception', false, e.stack || e.message);
  console.log(log().slice(-2000));
} finally {
  server.kill('SIGTERM'); server2?.kill('SIGTERM');
  mock.close(); db.close();
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
