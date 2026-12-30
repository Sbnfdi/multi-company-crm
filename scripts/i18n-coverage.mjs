// Audit: how much of the website's UI text has Urdu/Arabic translations.
// Extracts visible strings (JSX text, placeholder/title/aria-label/label
// props, toast/error/dialog messages) from src/*.jsx and checks each
// against the base + lazy dictionaries (exact match or dynamic pattern).
// Usage: node scripts/i18n-coverage.mjs
import { readFileSync, readdirSync } from 'node:fs';
import { registerExtraDictionaries, translateText, dictionarySize } from '../src/i18n.js';
import extra from '../src/i18n-extra.js';
registerExtraDictionaries(extra);

export function extractUiStrings() {
  const counts = new Map();
  const add = t => {
    t = String(t).replace(/\s+/g, ' ').trim();
    if (t.length < 2 || t.length > 220 || !/[A-Za-z]{2}/.test(t)) return;
    if (/[;={}<>]|https?:\/\/|\/api\/|className|=>|\$\{/.test(t)) return;
    if (/^[a-z0-9\-_./: ]+$/.test(t) && !t.includes(' ')) return;
    counts.set(t, (counts.get(t) || 0) + 1);
  };
  for (const f of readdirSync(new URL('../src', import.meta.url)).filter(f => f.endsWith('.jsx'))) {
    const s = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    for (const m of s.matchAll(/>([^<>{}]+)</g)) add(m[1]);
    for (const attr of ['placeholder', 'title', 'aria-label', 'label', 'overline', 'empty', 'text', 'desc', 'description', 'confirmLabel', 'message'])
      for (const m of s.matchAll(new RegExp(`${attr}=(?:"([^"]+)"|\\{'([^']+)'\\})`, 'g'))) add(m[1] || m[2]);
    for (const fn of ['setToast', 'setError', 'setMsg', 'setMessage', 'alertDialog', 'confirmDialog', 'promptDialog']) {
      for (const m of s.matchAll(new RegExp(`${fn}\\(\\s*'([^']{2,220})'`, 'g'))) add(m[1]);
      for (const m of s.matchAll(new RegExp(`${fn}\\(\\s*"([^"]{2,220})"`, 'g'))) add(m[1]);
    }
    for (const m of s.matchAll(/(?:label|title|name|heading|empty|note|hint):\s*'([^']{2,160})'/g)) add(m[1]);
  }
  return counts;
}

export function coverage() {
  const counts = extractUiStrings();
  const out = {};
  for (const lang of ['ur', 'ar']) {
    let hit = 0, occHit = 0, occ = 0;
    const missing = [];
    for (const [text, n] of counts) {
      occ += n;
      if (translateText(text, lang) !== text) { hit++; occHit += n; }
      else missing.push(text);
    }
    out[lang] = {
      unique: counts.size, translated: hit,
      uniquePct: +(hit / counts.size * 100).toFixed(1),
      occurrencePct: +(occHit / occ * 100).toFixed(1),
      dictionary: dictionarySize(lang), missing,
    };
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const c = coverage();
  for (const lang of ['ur', 'ar'])
    console.log(`${lang}: ${c[lang].translated}/${c[lang].unique} unique UI strings (${c[lang].uniquePct}%), ${c[lang].occurrencePct}% by occurrence, dictionary ${c[lang].dictionary} entries`);
  if (process.argv.includes('--missing')) console.log('\nMissing (ur):\n' + c.ur.missing.join('\n'));
}
