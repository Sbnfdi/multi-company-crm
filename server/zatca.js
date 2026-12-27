// Phase G: ZATCA (Saudi Zakat, Tax and Customs Authority) VAT.
//
// Scope: ZATCA Phase 1 (generation) — 15% VAT calculation on every invoice
// plus the Phase 1 QR code (TLV-encoded, base64) printed on the invoice.
// Phase 2 integration (Fatoora clearance/reporting, CSID onboarding, UBL
// XML, cryptographic stamp) is NOT implemented here. VAT collected is
// tracked as a payable (ledger account 2100); the company still files and
// pays through the ZATCA portal — nothing is auto-transferred.
import QRCode from 'qrcode';

export const VAT_LABEL = 'VAT / ضريبة القيمة المضافة';
export const DEFAULT_VAT_RATE_BPS = 1500; // 15%

// --- ZATCA Phase 1 QR payload: TLV (tag, length, value) -> base64 ---
// Tag 1 seller name, 2 VAT registration number, 3 timestamp (ISO 8601),
// 4 invoice total incl. VAT, 5 VAT amount. Amounts are decimal strings
// with two places, e.g. "1150.00".
function tlv(tag, value) {
  const bytes = Buffer.from(String(value ?? ''), 'utf8');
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
// nearest halala (Math.round); the invoice VAT is the sum of line VATs.
//
// Modes:
//  - ZATCA on, prices exclusive (default): line amount is net, VAT added
//    on top. Discount reduces the taxable amount (allocated across lines
//    pro-rata, remainder on the last line) before VAT is calculated.
//  - ZATCA on, prices include VAT: line amount is gross; VAT is extracted
//    (net = gross / (1 + rate)). The entered discount is a gross discount;
//    the stored/displayed discount is its net equivalent so that
//    subtotal - discount + VAT = total always holds on the document.
//  - ZATCA off: legacy behaviour (company default tax rate, tax on the
//    pre-discount subtotal) so non-Saudi companies are unchanged.
//
// A line may carry an explicit taxRateBps (e.g. 0 for a zero-rated line);
// otherwise the company default applies (ZATCA rate when enabled).
export function computeDocumentTax({ lines, discountCents = 0, settings = {} }) {
  const zatca = settings.zatcaEnabled !== false && settings.zatcaEnabled !== 0;
  const inclusive = zatca && !!settings.pricesIncludeVat;
  const defaultRateBps = zatca
    ? Number(settings.zatcaRateBps ?? DEFAULT_VAT_RATE_BPS)
    : Number(settings.taxRateBps || 0);
  const entered = lines.map(l => ({
    ...l,
    enteredTotal: Math.round(Number(l.unitPriceCents) * Number(l.quantity)),
    taxRateBps: l.taxRateBps !== undefined && l.taxRateBps !== null ? Number(l.taxRateBps) : defaultRateBps,
  }));
  const enteredSubtotal = entered.reduce((s, l) => s + l.enteredTotal, 0);
  const discount = Math.max(0, Math.min(Math.round(discountCents || 0), enteredSubtotal));

  // Allocate the discount across lines pro-rata; last line takes remainder.
  let allocated = 0;
  const shares = entered.map((l, i) => {
    if (!discount || !enteredSubtotal) return 0;
    if (i === entered.length - 1) return discount - allocated;
    const share = Math.round(discount * l.enteredTotal / enteredSubtotal);
    allocated += share;
    return share;
  });

  let subtotal = 0, tax = 0, netDiscount = discount;
  const computed = entered.map((l, i) => {
    const share = zatca ? shares[i] : 0;
    let lineTotal, taxAmount;
    if (inclusive) {
      const grossAfter = l.enteredTotal - share;
      const netAfter = l.taxRateBps > 0
        ? Math.round(grossAfter * 10000 / (10000 + l.taxRateBps))
        : grossAfter;
      taxAmount = grossAfter - netAfter;
      lineTotal = l.taxRateBps > 0
        ? Math.round(l.enteredTotal * 10000 / (10000 + l.taxRateBps))
        : l.enteredTotal;
      netDiscount -= (share - (lineTotal - netAfter)); // gross share -> net share
    } else {
      lineTotal = l.enteredTotal;
      taxAmount = Math.round((lineTotal - share) * l.taxRateBps / 10000);
    }
    subtotal += lineTotal;
    tax += taxAmount;
    return { ...l, lineTotal, taxAmount, discountShare: share };
  });
  if (!zatca) netDiscount = discount;
  const total = Math.max(0, subtotal - netDiscount + tax);
  return { lines: computed, subtotal, discount: netDiscount, tax, total, defaultRateBps, zatca, inclusive };
}
