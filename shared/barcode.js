// Barcode helpers shared by the API (generation/validation) and the web
// app (label rendering). No dependencies: EAN-13 + CODE128-B encoders are
// implemented here so labels render locally as crisp SVG at print size.
//
// Generated codes are internal-use EAN-13: prefix 200 (GS1 restricted-
// circulation range, safe for in-store use) + 9-digit company sequence +
// EAN-13 check digit. They scan on any retail scanner and never clash
// with manufacturer barcodes.

export const INTERNAL_BARCODE_PREFIX = '200';
export const MAX_BARCODE_SEQUENCE = 999999999;

export function ean13CheckDigit(first12) {
  const digits = String(first12);
  if (!/^\d{12}$/.test(digits)) throw new Error('EAN-13 check digit needs exactly 12 digits.');
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(digits[i]) * (i % 2 === 0 ? 1 : 3);
  return String((10 - (sum % 10)) % 10);
}

export function isValidEan13(code) {
  const value = String(code || '');
  return /^\d{13}$/.test(value) && ean13CheckDigit(value.slice(0, 12)) === value[12];
}

export function internalBarcode(sequence) {
  const seq = Number(sequence);
  if (!Number.isInteger(seq) || seq < 1 || seq > MAX_BARCODE_SEQUENCE) {
    throw new Error('Barcode sequence is out of range.');
  }
  const first12 = INTERNAL_BARCODE_PREFIX + String(seq).padStart(9, '0');
  return first12 + ean13CheckDigit(first12);
}

// Sequence embedded in a generated code, or null for foreign barcodes.
export function internalBarcodeSequence(code) {
  const value = String(code || '');
  if (!isValidEan13(value) || !value.startsWith(INTERNAL_BARCODE_PREFIX)) return null;
  return Number(value.slice(3, 12));
}

const EAN_L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const EAN_G = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
const EAN_R = ['1110010', '1100110', '1101100', '1000010', '1011100', '1001110', '1010000', '1000100', '1001000', '1110100'];
const EAN_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];

// 95-module EAN-13 bit string ('1' = bar). UPC-A (12 digits) is accepted
// as EAN-13 with a leading zero, which is how scanners read it anyway.
export function encodeEan13(code) {
  let value = String(code || '').trim();
  if (/^\d{12}$/.test(value)) value = '0' + value;
  if (!isValidEan13(value)) return null;
  const parity = EAN_PARITY[Number(value[0])];
  let bits = '101';
  for (let i = 1; i <= 6; i++) bits += (parity[i - 1] === 'L' ? EAN_L : EAN_G)[Number(value[i])];
  bits += '01010';
  for (let i = 7; i <= 12; i++) bits += EAN_R[Number(value[i])];
  return bits + '101';
}

// CODE128 element widths per symbol value (bar,space,bar,space,bar,space;
// each symbol is 11 modules, stop is 13). Index = symbol value 0..106.
const CODE128_WIDTHS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];
export const CODE128_START_B = 104;
export const CODE128_STOP = 106;

export function code128Checksum(text) {
  const value = String(text || '');
  let sum = CODE128_START_B;
  for (let i = 0; i < value.length; i++) sum += (value.charCodeAt(i) - 32) * (i + 1);
  return sum % 103;
}

// CODE128-B bit string for printable ASCII (space..~). Returns null for
// empty/oversized/non-ASCII input so callers can fall back gracefully.
export function encodeCode128(text) {
  const value = String(text || '');
  if (!value || value.length > 48) return null;
  const values = [CODE128_START_B];
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code > 126) return null;
    values.push(code - 32);
  }
  values.push(code128Checksum(value), CODE128_STOP);
  let bits = '';
  for (const v of values) {
    const widths = CODE128_WIDTHS[v];
    for (let i = 0; i < widths.length; i++) bits += (i % 2 === 0 ? '1' : '0').repeat(Number(widths[i]));
  }
  return bits;
}

// Best encoding for a stored barcode/SKU: EAN-13 when it is one (retail
// scanners + human-readable digits), CODE128 otherwise.
export function encodeBarcode(code) {
  const value = String(code || '').trim();
  if (!value) return null;
  const ean = encodeEan13(value);
  if (ean) return { format: 'EAN-13', bits: ean, text: /^\d{12}$/.test(value) ? '0' + value : value };
  const c128 = encodeCode128(value);
  if (c128) return { format: 'CODE128', bits: c128, text: value };
  return null;
}
