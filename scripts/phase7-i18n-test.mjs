// Phase 7 (retest): Arabic mode mixed Urdu/English -> proper Arabic,
// RTL, +92 placeholders -> +966. Audits every extracted UI string:
// Arabic output must contain no Urdu-only script and no English words
// beyond proper nouns/acronyms (WhatsApp, ZATCA, CSV, SKU, POS...).
// Usage: node scripts/phase7-i18n-test.mjs
import { readFileSync, readdirSync } from 'node:fs';
import { registerExtraDictionaries, translateText, languageDir } from '../src/i18n.js';
import extra from '../src/i18n-extra.js';
import { coverage, extractUiStrings } from './i18n-coverage.mjs';

registerExtraDictionaries(extra);
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  -- ${String(detail).slice(0, 400)}`}`);
}

// Proper nouns / acronyms / format tokens that legitimately stay Latin.
const ALLOWED_LATIN = new Set(['WhatsApp', 'ZATCA', 'CSV', 'SKU', 'POS', 'FEFO', 'CRM', 'API',
  'JSON', 'XML', 'OTP', 'CSR', 'CSID', 'GOSI', 'WPS', 'SMS', 'IBAN', 'QR', 'VAT', 'GST', 'PNG',
  'JPEG', 'WebP', 'KB', 'Meta', 'Moyasar', 'Stripe', 'Fieldnote', 'Fatoora', 'Webhook', 'POST',
  'RTL', 'http', 'xxx', 'xxxx', 'billing', 'yourcompany', 'com', 'Sarah', 'Food', 'Acme',
  'fatoora', 'zatca', 'gov', 'Studio', 'Jordan', 'Lee', 'Systems', 'Sandbox', 'HR', 'PDF', 'name', 'company']);
const URDU_ONLY = /[ےھٹڈڑںچپگژ]/; // Urdu/Persian letters, never Arabic orthography

const counts = extractUiStrings();
const urduInAr = [], englishInAr = [];
for (const text of counts.keys()) {
  const ar = translateText(text, 'ar');
  if (ar === text) continue; // untranslated counted by coverage below
  if (URDU_ONLY.test(ar)) urduInAr.push(`${text} => ${ar}`);
  const bad = (ar.match(/[A-Za-z]{3,}/g) || []).filter(w => !ALLOWED_LATIN.has(w));
  if (bad.length) englishInAr.push(`${text} => ${ar} | ${bad.join(',')}`);
}
check('ARABIC: no Urdu-script leakage in any translated UI string', urduInAr.length === 0, urduInAr.slice(0, 5).join(' ; '));
check('ARABIC: no English words beyond proper nouns/acronyms', englishInAr.length === 0, englishInAr.slice(0, 5).join(' ; '));

// Pattern overreach regressions (mixed half-translated sentences).
for (const [text, lang] of [
  ['Open the shift with a float, collect sales, then close with a cash count — variance and the Z report are calculated for you.', 'ar'],
  ['Total · paid / pending', 'ar'],
  ['Due date (optional)', 'ar'],
  ['Due date (optional)', 'ur'],
]) {
  const out = translateText(text, lang);
  const bad = (out.match(/[A-Za-z]{3,}/g) || []).filter(w => !ALLOWED_LATIN.has(w));
  check(`MIXED FIX (${lang}): "${text.slice(0, 42)}…" fully translated`, out !== text && bad.length === 0, out);
}
// Patterns still work for their real shapes.
check('PATTERN: "SAR 1,234.00 pending" -> Arabic pending',
  translateText('SAR 1,234.00 pending', 'ar').includes('قيد الانتظار'), translateText('SAR 1,234.00 pending', 'ar'));
check('PATTERN: "Due 2026-12-31" -> Arabic due',
  translateText('Due 2026-12-31', 'ar').includes('يستحق'), translateText('Due 2026-12-31', 'ar'));
check('PATTERN: "31-60 days overdue" -> Arabic overdue',
  translateText('31-60 days overdue', 'ar').includes('متأخر'), translateText('31-60 days overdue', 'ar'));
check('PATTERN: "Open pipeline" still translates',
  translateText('Open pipeline', 'ar') !== 'Open pipeline', translateText('Open pipeline', 'ar'));

// Coverage floors (unique UI strings).
const c = coverage();
check(`COVERAGE: ur ${c.ur.uniquePct}% >= 95%`, c.ur.uniquePct >= 95, JSON.stringify(c.ur.uniquePct));
check(`COVERAGE: ar ${c.ar.uniquePct}% >= 95%`, c.ar.uniquePct >= 95, JSON.stringify(c.ar.uniquePct));
check('COVERAGE: dictionaries 1400+ entries each', c.ur.dictionary >= 1400 && c.ar.dictionary >= 1400,
  `${c.ur.dictionary}/${c.ar.dictionary}`);

// +966 everywhere, no +92 placeholder left in the client.
const srcFiles = readdirSync(new URL('../src', import.meta.url)).filter(f => /\.(jsx|js)$/.test(f));
const with92 = srcFiles.filter(f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').includes('+92'));
check('PLACEHOLDER: no +92 anywhere in src (Saudi +966)', with92.length === 0, with92.join(','));
check('PLACEHOLDER: WhatsApp number (+966…) translates in both languages',
  translateText('WhatsApp number (+966…)', 'ar').includes('+966')
  && translateText('WhatsApp number (+966…)', 'ur').includes('+966'));

// RTL wiring.
check('RTL: ar/ur are rtl, en is ltr',
  languageDir('ar') === 'rtl' && languageDir('ur') === 'rtl' && languageDir('en') === 'ltr');
const i18nSrc = readFileSync(new URL('../src/i18n.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
check('RTL: applyLanguage sets html lang/dir', i18nSrc.includes('document.documentElement.dir = languageDir(lang)'));
check('RTL: stylesheet carries [dir=rtl] rules', (css.match(/\[dir=.?rtl/g) || []).length >= 10,
  String((css.match(/\[dir=.?rtl/g) || []).length));

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
