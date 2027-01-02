// Phase G: ZATCA (Saudi Zakat, Tax and Customs Authority) VAT.
//
// Scope: ZATCA Phase 1 (generation) — 15% VAT calculation on every invoice
// plus the Phase 1 QR code (TLV-encoded, base64) printed on the invoice.
// Phase 2 integration (Fatoora clearance/reporting, CSID onboarding, UBL
// XML, cryptographic stamp) lives in zatca-phase2.js / zatca-ubl.js and
// replaces this QR with the 9-tag Phase 2 QR once a production CSID is
// active. VAT collected is
// tracked as a payable (ledger account 2100); the company still files and
// pays through the ZATCA portal — nothing is auto-transferred.
import QRCode from 'qrcode';

export const VAT_LABEL = 'VAT / ضريبة القيمة المضافة';
export const DEFAULT_VAT_RATE_BPS = 1500; // 15%

// --- Seller identity formats (shared by Settings, print/PDF warnings and
// Phase 2 onboarding so every surface judges the same value the same way).
// Saudi VAT registration number: 15 digits, first and last digit 3.
// Saudi CR (commercial registration / unified national number): 10 digits.
// Saudi IBAN: SA + 22 digits AND a valid ISO 13616 mod-97 check digit —
// shape alone let a mistyped digit print on invoices customers pay to.
export const isSaudiVatNumber = v => /^3\d{13}3$/.test(String(v || ''));
export const isSaudiCrNumber = v => /^\d{10}$/.test(String(v || ''));
export function isSaudiIban(raw) {
  const v = String(raw || '').replace(/\s+/g, '').toUpperCase();
  if (!/^SA\d{22}$/.test(v)) return false;
  const rearranged = v.slice(4) + v.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const digits = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}
// Mandatory seller fields, as field keys ([] = complete). A present but
// malformed VAT/CR/IBAN counts as missing: it must warn exactly like an
// empty one instead of printing as if it were valid. VAT only counts
// when ZATCA VAT is on; legal name/CR/address/IBAN are always expected
// on a Saudi tax invoice.
export function sellerDetailsMissing(settings = {}) {
  const missing = [];
  const zatcaOn = settings.zatcaEnabled !== false && settings.zatcaEnabled !== 0;
  if (zatcaOn && !isSaudiVatNumber(settings.vatNumber)) missing.push('vatNumber');
  if (!String(settings.sellerLegalName || '').trim()) missing.push('sellerLegalName');
  if (!isSaudiCrNumber(settings.crNumber)) missing.push('crNumber');
  if (!String(settings.address || '').trim()) missing.push('address');
  if (!isSaudiIban(settings.iban)) missing.push('iban');
  return missing;
}

// --- ZATCA Phase 1 QR payload: TLV (tag, length, value) -> base64 ---
// Tag 1 seller name, 2 VAT registration number, 3 timestamp (ISO 8601),
// 4 invoice total incl. VAT, 5 VAT amount. Amounts are decimal strings
// with two places, e.g. "1150.00".
function tlv(tag, value) {
  const bytes = Buffer.from(String(value ?? ''), 'utf8');
  // The length is ONE byte. A seller legal name over 255 UTF-8 bytes
  // (e.g. a long Arabic name) used to wrap modulo 256 and silently
  // corrupt every following tag — refuse instead of printing a QR
  // that decodes to garbage. Settings caps the name at save time.
  if (bytes.length > 255) throw new RangeError(`ZATCA QR tag ${tag} exceeds 255 bytes; shorten the seller legal name.`);
  return Buffer.concat([Buffer.from([tag, bytes.length]), bytes]);
}
const money2 = cents => (Number(cents || 0) / 100).toFixed(2);

export function zatcaQrPayload({ sellerName, vatNumber, timestamp, totalCents, vatCents }) {
  const ts = timestamp instanceof Date ? timestamp.toISOString() : String(timestamp || new Date().toISOString());
  return Buffer.concat([
    tlv(1, sellerName || ''),
    tlv(2, vatNumber || ''),
    tlv(3, ts),
    tlv(4, money2(totalCents)),
    tlv(5, money2(vatCents)),
  ]).toString('base64');
}

// Decode a ZATCA QR payload back to its tags (used by tests / verification).
export function decodeZatcaQr(payload) {
  const buf = Buffer.from(String(payload || ''), 'base64');
  const tags = {};
  let i = 0;
  while (i + 2 <= buf.length) {
    const tag = buf[i], len = buf[i + 1];
    if (i + 2 + len > buf.length) break; // truncated tag: never invent bytes
    tags[tag] = buf.subarray(i + 2, i + 2 + len).toString('utf8');
    i += 2 + len;
  }
  return tags;
}

export async function zatcaQrDataUrl(payload) {
  if (!payload) return null;
  try { return await QRCode.toDataURL(payload, { errorCorrectionLevel: 'M', margin: 1, width: 240 }); }
  catch { return null; }
}

// Normalise a stored created_at ("YYYY-MM-DD HH:MM:SS" UTC, or ISO) to an
// ISO 8601 timestamp for the QR code.
export function isoTimestamp(value) {
  if (!value) return new Date().toISOString();
  const s = String(value);
  if (s.includes('T')) return s;
  return `${s.replace(' ', 'T')}Z`;
}

// --- VAT / tax computation for quotes and invoices ---
// Money is integer cents (halalas) throughout. Rounding is per line to the
// nearest halala (Math.round); the invoice VAT is the sum of line VATs
// plus the delivery-charge VAT.
//
// Phase 2 documents: every line may carry its own discount
// (line.discountCents) and the document may carry a total discount
// (discountCents) plus delivery charges (deliveryCents). All three are
// entered in the same basis as the unit prices: gross when prices include
// VAT, net when they exclude it. Stored/returned discount and delivery
// figures are NET (ex-VAT) equivalents, so the identity
//   subtotal - discount + deliveryCharges + tax = total
// always holds on the document, where `discount` is ALL discounts
// (per-line + document-level; the split is returned as lineDiscountTotal
// and documentDiscount). Delivery is a taxable supply at the document
// default rate. Discounts reduce the taxable amount before VAT (ZATCA
// mode); the document discount is allocated across lines pro-rata to
// their after-line-discount amounts, remainder on the last line.
//
// Modes:
//  - ZATCA on, prices exclusive (default): line amount is net, VAT added.
//  - ZATCA on, prices include VAT: line amount is gross; VAT extracted
//    (net = gross / (1 + rate)) after discounts; delivery likewise.
//  - ZATCA off: legacy behaviour (company default tax rate, tax on the
//    pre-discount subtotal; delivery taxed at the same rate) so
//    non-Saudi companies are unchanged for single-line documents.
//
// A line may carry an explicit taxRateBps (e.g. 0 for a zero-rated line);
// otherwise the company default applies (ZATCA rate when enabled).
export function computeDocumentTax({ lines, discountCents = 0, deliveryCents = 0, settings = {} }) {
  const zatca = settings.zatcaEnabled !== false && settings.zatcaEnabled !== 0;
  const inclusive = zatca && !!settings.pricesIncludeVat;
  const defaultRateBps = zatca
    // Enabled VAT at a stored 0% rate is a settings accident (cleared
    // rate field), not a zero-rating: fall back to the 15% default so
    // contract/recurring invoices never silently drop VAT.
    ? (Number(settings.zatcaRateBps) > 0 ? Number(settings.zatcaRateBps) : DEFAULT_VAT_RATE_BPS)
    : Number(settings.taxRateBps || 0);
  const entered = lines.map(l => {
    const enteredTotal = Math.round(Number(l.unitPriceCents) * Number(l.quantity));
    return {
      ...l,
      enteredTotal,
      // Per-line discount, capped at the line amount (entered basis).
      enteredLineDiscount: Math.max(0, Math.min(Math.round(Number(l.discountCents || 0)), enteredTotal)),
      taxRateBps: l.taxRateBps !== undefined && l.taxRateBps !== null ? Number(l.taxRateBps) : defaultRateBps,
    };
  });
  const afterLineDiscount = entered.map(l => l.enteredTotal - l.enteredLineDiscount);
  const afterLineSubtotal = afterLineDiscount.reduce((s, v) => s + v, 0);
  const docDiscount = Math.max(0, Math.min(Math.round(discountCents || 0), afterLineSubtotal));
  const deliveryEntered = Math.max(0, Math.round(deliveryCents || 0));

  // Allocate the document discount across lines pro-rata to their
  // after-line-discount amounts; last line takes the remainder.
  let allocated = 0;
  const shares = entered.map((l, i) => {
    if (!docDiscount || !afterLineSubtotal) return 0;
    if (i === entered.length - 1) return docDiscount - allocated;
    const share = Math.round(docDiscount * afterLineDiscount[i] / afterLineSubtotal);
    allocated += share;
    return share;
  });

  let subtotal = 0, tax = 0, lineDiscountTotal = 0, documentDiscount = 0;
  const computed = entered.map((l, i) => {
    const share = zatca ? shares[i] : 0;
    let lineTotal, taxAmount, lineDiscountNet, docShareNet;
    if (inclusive) {
      const netOf = gross => l.taxRateBps > 0
        ? Math.round(gross * 10000 / (10000 + l.taxRateBps)) : gross;
      lineTotal = netOf(l.enteredTotal);
      const netAfterLine = netOf(l.enteredTotal - l.enteredLineDiscount);
      const netAfter = netOf(l.enteredTotal - l.enteredLineDiscount - share);
      taxAmount = (l.enteredTotal - l.enteredLineDiscount - share) - netAfter;
      lineDiscountNet = lineTotal - netAfterLine;
      docShareNet = netAfterLine - netAfter;
    } else {
      lineTotal = l.enteredTotal;
      taxAmount = zatca
        ? Math.round((lineTotal - l.enteredLineDiscount - share) * l.taxRateBps / 10000)
        : Math.round(lineTotal * l.taxRateBps / 10000); // legacy: pre-discount
      lineDiscountNet = l.enteredLineDiscount;
      docShareNet = share;
    }
    subtotal += lineTotal;
    tax += taxAmount;
    lineDiscountTotal += lineDiscountNet;
    documentDiscount += docShareNet;
    return {
      ...l, lineTotal, taxAmount,
      discount: lineDiscountNet, // stored per-line discount (net)
      discountShare: share, // document-discount share (entered basis)
    };
  });
  if (!zatca) documentDiscount = docDiscount;

  // Delivery charges: taxable at the default rate, entered in the price
  // basis; stored net so the totals identity above holds.
  let deliveryCharges = deliveryEntered, deliveryVat = 0;
  if (deliveryEntered > 0) {
    if (inclusive && defaultRateBps > 0) {
      deliveryCharges = Math.round(deliveryEntered * 10000 / (10000 + defaultRateBps));
      deliveryVat = deliveryEntered - deliveryCharges;
    } else {
      deliveryVat = Math.round(deliveryEntered * defaultRateBps / 10000);
    }
    tax += deliveryVat;
  }

  const discount = lineDiscountTotal + documentDiscount;
  const total = Math.max(0, subtotal - discount + deliveryCharges + tax);
  return {
    lines: computed, subtotal, discount, lineDiscountTotal, documentDiscount,
    deliveryCharges, deliveryVat, tax, total, defaultRateBps, zatca, inclusive,
  };
}
