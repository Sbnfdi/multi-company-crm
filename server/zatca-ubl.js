// Phase Q8: ZATCA Phase 2 (Fatoora) pure building blocks — UBL 2.1 XML,
// invoice hash, ECDSA secp256k1 cryptographic stamp (XAdES enveloped
// signature structure), Phase 2 QR TLV (tags 1-9), key pair + PKCS#10 CSR
// generation, and X.509 certificate helpers. No DB / network access here so
// the smoke suite can unit-test this module directly; routes, persistence
// and the Fatoora HTTP adapters live in zatca-phase2.js.
//
// Spec basis (see phase report for citations): ZATCA E-invoicing Detailed
// Technical Guidelines + Security Features Implementation Standards.
//  - Documents are UBL 2.1 XML; InvoiceTypeCode 388 (invoice), 381 (credit
//    note), 383 (debit note); subtype name 0100000 standard (B2B) /
//    0200000 simplified (B2C).
//  - Invoice hash: SHA-256 over the canonicalised XML after removing the
//    UBLExtensions block, the QR AdditionalDocumentReference and the
//    cac:Signature block. Our generator emits deterministic, whitespace-
//    free XML with a fixed attribute order, so stripping those three blocks
//    from our own output yields the canonical byte stream we hash. This is
//    NOT a general C14N 1.1 engine for arbitrary third-party XML — validate
//    against the ZATCA SDK / sandbox before live onboarding (report limit).
//  - PIH (previous invoice hash): base64 SHA-256 hash of the previous
//    document from the same EGS unit; the first document uses the hash of
//    "0" (hex string, base64-encoded) per the technical guideline.
//  - Stamp: ECDSA over secp256k1 with SHA-256, XAdES enveloped structure in
//    ext:UBLExtensions. QR tags 6-9: invoice hash (base64 text), ECDSA
//    signature (base64 text), public key (raw DER SPKI), and — simplified
//    documents only — the ZATCA CA signature over the stamp public key
//    (raw DER signature bytes from the CSID certificate).
import {
  createHash, generateKeyPairSync, createSign, createVerify, createPublicKey,
  X509Certificate, randomUUID,
} from 'node:crypto';

export const ZATCA_ENVIRONMENTS = {
  sandbox: {
    label: 'Sandbox (developer portal)',
    baseUrl: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal',
  },
  production: {
    label: 'Production (Fatoora core)',
    baseUrl: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/core',
  },
};
export const ZATCA_PATHS = {
  complianceCsid: '/compliance',
  complianceInvoices: '/compliance/invoices',
  productionCsid: '/production/csids',
  clearance: '/invoices/clearance/single',
  reporting: '/invoices/reporting/single',
};
// First-document PIH: base64 of the SHA-256 hex digest of "0".
export const INITIAL_PIH = Buffer.from(
  createHash('sha256').update('0').digest('hex'), 'utf8').toString('base64');

export const sha256Base64 = data => createHash('sha256').update(data).digest('base64');
const esc = v => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const money = cents => (Number(cents || 0) / 100).toFixed(2);
const qtyText = q => {
  const n = Number(q || 0);
  return Number.isInteger(n) ? n.toFixed(2) : String(Math.round(n * 1000000) / 1000000);
};

// ---------------------------------------------------------------- keys / CSR
export function generateStampKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    publicKeyDer: publicKey.export({ type: 'spki', format: 'der' }),
  };
}

// Minimal DER encoder for the PKCS#10 CSR (Node has no CSR generator).
function derLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
const derSeq = (...parts) => tlv(0x30, Buffer.concat(parts));
const derSet = (...parts) => tlv(0x31, Buffer.concat(parts));
const derInt = n => tlv(0x02, Buffer.from([n]));
const derUtf8 = s => tlv(0x0c, Buffer.from(String(s), 'utf8'));
const derPrintable = s => tlv(0x13, Buffer.from(String(s).replace(/[^A-Za-z0-9 '()+,./:=?-]/g, '-'), 'ascii'));
const derIa5 = s => tlv(0x16, Buffer.from(String(s), 'ascii'));
const derOctetString = buf => tlv(0x04, buf);
const derBitString = buf => tlv(0x03, Buffer.concat([Buffer.from([0]), buf]));
const derContext = (n, content, constructed = true) =>
  tlv(0xa0 + n, content); // constructed context-specific [n]
function derOid(oid) {
  const parts = oid.split('.').map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const stack = [part & 0x7f];
    let n = part >> 7;
    while (n > 0) { stack.unshift(0x80 | (n & 0x7f)); n >>= 7; }
    bytes.push(...stack);
  }
  return tlv(0x06, Buffer.from(bytes));
}
const rdn = (oid, value, printable = false) =>
  derSet(derSeq(derOid(oid), printable ? derPrintable(value) : derUtf8(value)));
const derName = rdns => derSeq(...rdns);

// ZATCA CSR profile: subject C/OU/O/CN; SAN directoryName carrying serial
// number (SN), VAT number (UID), invoice types (title: 1000 standard,
// 0100 simplified, 1100 both), registered address and business category;
// plus the Microsoft certificate-template extension ZATCA requires
// (TSTZATCA-Code-Signing in sandbox, ZATCA-Code-Signing in production).
export function buildCsr({ privateKeyPem, publicKeyPem, environment = 'sandbox',
  commonName, organizationName, organizationUnit, country = 'SA',
  serialNumber, vatNumber, invoiceTypes = '1100', registeredAddress, businessCategory }) {
  const subject = derName([
    rdn('2.5.4.6', country, true),                       // C
    rdn('2.5.4.11', organizationUnit || organizationName), // OU
    rdn('2.5.4.10', organizationName),                   // O
    rdn('2.5.4.3', commonName || organizationName),      // CN
  ]);
  const sanName = derName([
    rdn('2.5.4.5', serialNumber),                        // SN (EGS serial)
    derSet(derSeq(derOid('0.9.2342.19200300.100.1.1'), derUtf8(vatNumber))), // UID = VAT no.
    rdn('2.5.4.12', invoiceTypes),                       // title = invoice types
    rdn('2.5.4.26', registeredAddress || organizationName), // registeredAddress
    rdn('2.5.4.15', businessCategory || 'Other'),        // businessCategory
  ]);
  const templateName = environment === 'production' ? 'ZATCA-Code-Signing' : 'TSTZATCA-Code-Signing';
  const extensions = derSeq(
    derSeq(derOid('2.5.29.17'), derOctetString(derSeq(derContext(4, sanName)))),
    derSeq(derOid('1.3.6.1.4.1.311.20.2'), derOctetString(derPrintable(templateName))),
  );
  const attributes = derContext(0, derSeq(
    derOid('1.2.840.113549.1.9.14'),                    // extensionRequest
    derSet(extensions),
  ));
  const spki = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  const cri = derSeq(derInt(0), subject, spki, attributes);
  const signer = createSign('sha256');
  signer.update(cri);
  const signature = signer.sign(privateKeyPem); // DER ECDSA signature
  const algId = derSeq(derOid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const csrDer = derSeq(cri, algId, derBitString(signature));
  const b64 = csrDer.toString('base64').replace(/(.{64})/g, '$1\n');
  return `-----BEGIN CERTIFICATE REQUEST-----\n${b64}\n-----END CERTIFICATE REQUEST-----\n`;
}
export const egsSerialNumber = () =>
  `1-Fieldnote|2-FieldnoteCRM|3-${randomUUID()}`;

// ------------------------------------------------------------ certificates
// ZATCA returns binarySecurityToken as base64 of the certificate (PEM text
// or raw DER depending on environment); normalise both to PEM + DER.
export function decodeCsidCertificate(token) {
  if (!token) return null;
  let decoded;
  try { decoded = Buffer.from(String(token).trim(), 'base64'); } catch { return null; }
  const text = decoded.toString('utf8');
  if (text.includes('BEGIN CERTIFICATE')) {
    const pem = text.slice(text.indexOf('-----BEGIN CERTIFICATE-----'));
    try {
      const der = new X509Certificate(pem).raw;
      return { pem, der, cert: new X509Certificate(pem) };
    } catch { return null; }
  }
  // Raw DER bytes.
  try {
    const cert = new X509Certificate(decoded);
    return { pem: cert.toString(), der: decoded, cert };
  } catch { return null; }
}
// QR tag 9: the CA signature bytes from the CSID certificate (the final
// BIT STRING of the certificate SEQUENCE, minus the unused-bits byte).
export function certificateSignatureBytes(certDer) {
  try {
    const readLen = (buf, off) => {
      const first = buf[off];
      if (first < 0x80) return { len: first, next: off + 1 };
      const n = first & 0x7f;
      let len = 0;
      for (let i = 0; i < n; i++) len = len * 256 + buf[off + 1 + i];
      return { len, next: off + 1 + n };
    };
    const readTlv = (buf, off) => {
      const tag = buf[off];
      const { len, next } = readLen(buf, off + 1);
      return { tag, start: next, end: next + len, next: next + len };
    };
    const outer = readTlv(certDer, 0);
    const tbs = readTlv(certDer, outer.start);
    const alg = readTlv(certDer, tbs.next);
    const sig = readTlv(certDer, alg.next);
    if (sig.tag !== 0x03) return null;
    return certDer.subarray(sig.start + 1, sig.end);
  } catch { return null; }
}
export function certificateInfo(token) {
  const decoded = decodeCsidCertificate(token);
  if (!decoded) return null;
  const { cert, pem, der } = decoded;
  return {
    pem, der,
    base64: der.toString('base64'),
    subject: cert.subject, issuer: cert.issuer,
    serialNumber: cert.serialNumber,
    validFrom: cert.validFrom, validTo: cert.validTo,
    fingerprint256: cert.fingerprint256,
    signatureBytes: certificateSignatureBytes(der),
    publicKeyDer: cert.publicKey.export({ type: 'spki', format: 'der' }),
  };
}

// ------------------------------------------------------------------- QR TLV
function tlvTag(tag, valueBytes) {
  const bytes = Buffer.isBuffer(valueBytes) ? valueBytes : Buffer.from(String(valueBytes ?? ''), 'utf8');
  if (bytes.length > 255) throw new Error(`ZATCA QR tag ${tag} exceeds 255 bytes.`);
  return Buffer.concat([Buffer.from([tag, bytes.length]), bytes]);
}
// Phase 2 QR: tags 1-5 as Phase 1, 6 invoice hash (base64 text), 7 ECDSA
// signature (base64 text), 8 public key (raw DER SPKI), 9 CA signature of
// the stamp public key (raw bytes, simplified documents only).
export function zatcaPhase2QrPayload({ sellerName, vatNumber, timestamp, totalCents, vatCents,
  invoiceHash, signatureBase64, publicKeyDer, certificateSignature }) {
  const parts = [
    tlvTag(1, sellerName || ''),
    tlvTag(2, vatNumber || ''),
    tlvTag(3, timestamp || ''),
    tlvTag(4, money(totalCents)),
    tlvTag(5, money(vatCents)),
    tlvTag(6, invoiceHash || ''),
    tlvTag(7, signatureBase64 || ''),
    tlvTag(8, publicKeyDer || Buffer.alloc(0)),
  ];
  if (certificateSignature?.length) parts.push(tlvTag(9, certificateSignature));
  return Buffer.concat(parts).toString('base64');
}
export function decodeZatcaQrTags(payload) {
  const buf = Buffer.from(String(payload || ''), 'base64');
  const tags = {};
  let i = 0;
  while (i + 2 <= buf.length) {
    const tag = buf[i], len = buf[i + 1];
    tags[tag] = buf.subarray(i + 2, i + 2 + len);
    i += 2 + len;
  }
  return tags;
}

// ----------------------------------------------------------------- UBL XML
const TYPE_CODES = { invoice: '388', credit_note: '381', debit_note: '383' };
function postalAddress(addr = {}) {
  const line = (tag, value) => value ? `<cbc:${tag}>${esc(value)}</cbc:${tag}>` : '';
  return '<cac:PostalAddress>'
    + line('StreetName', addr.street)
    + line('BuildingNumber', addr.buildingNumber)
    + line('CitySubdivisionName', addr.district)
    + line('CityName', addr.city)
    + line('PostalZone', addr.postalCode)
    + line('CountrySubentity', addr.countrySubentity)
    + `<cac:Country><cbc:IdentificationCode>${esc(addr.country || 'SA')}</cbc:IdentificationCode></cac:Country>`
    + '</cac:PostalAddress>';
}
function party({ name, vatNumber, address, registrationName, crNumber }) {
  return '<cac:Party>'
    + (crNumber ? `<cac:PartyIdentification><cbc:ID schemeID="CRN">${esc(crNumber)}</cbc:ID></cac:PartyIdentification>` : '')
    + (address ? postalAddress(address) : '')
    + (vatNumber ? `<cac:PartyTaxScheme><cbc:CompanyID>${esc(vatNumber)}</cbc:CompanyID>`
      + '<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>' : '')
    // Simplified (B2C) buyer is optional: omit the legal entity entirely
    // instead of emitting an empty RegistrationName ZATCA rejects.
    + ((registrationName || name)
      ? `<cac:PartyLegalEntity><cbc:RegistrationName>${esc(registrationName || name)}</cbc:RegistrationName></cac:PartyLegalEntity>` : '')
    + '</cac:Party>';
}

// Build the unsigned UBL document (extensions / QR / signature are inserted
// by signUblDocument after hashing). All amounts are integer cents.
// lines: [{ description, quantity, lineTotalCents (net), taxRateBps, taxAmountCents }]
export function buildUblDocument(doc) {
  const {
    documentType = 'invoice', subtype = 'simplified', number, uuid,
    issueDate, issueTime, currency = 'SAR', note = '', billingReference = '',
    icv, pih, seller, buyer, lines = [], discountCents = 0, deliveryCents = 0,
    subtotalCents, taxCents, totalCents,
  } = doc;
  const subtypeCode = subtype === 'standard' ? '0100000' : '0200000';
  const lineExtension = lines.reduce((s, l) => s + Number(l.lineTotalCents || 0), 0);
  const taxExclusive = (subtotalCents !== undefined ? Number(subtotalCents) : lineExtension)
    - Number(discountCents || 0) + Number(deliveryCents || 0);
  // Tax subtotals grouped by rate.
  const byRate = new Map();
  for (const l of lines) {
    const rate = Number(l.taxRateBps || 0);
    const cur = byRate.get(rate) || { taxable: 0, tax: 0 };
    cur.taxable += Number(l.lineTotalCents || 0);
    cur.tax += Number(l.taxAmountCents || 0);
    byRate.set(rate, cur);
  }
  // Document-level discount reduces the taxable base of the (single) main
  // rate group so subtotals reconcile with TaxExclusiveAmount.
  if ((discountCents || deliveryCents) && byRate.size) {
    const main = [...byRate.entries()].sort((a, b) => b[1].taxable - a[1].taxable)[0][1];
    main.taxable += Number(deliveryCents || 0) - Number(discountCents || 0);
    // Line tax already reflects discounts; the residual vs the document
    // tax total is the delivery-charge VAT — keep subtotals summing to
    // the TaxTotal amount.
    const lineTax = [...byRate.values()].reduce((sum, v) => sum + v.tax, 0);
    main.tax += Number(taxCents || 0) - lineTax;
  }
  const taxCategory = rateBps => rateBps > 0
    ? `<cac:TaxCategory><cbc:ID>S</cbc:ID><cbc:Percent>${(rateBps / 100).toFixed(2)}</cbc:Percent>`
      + '<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:TaxCategory>'
    : '<cac:TaxCategory><cbc:ID>Z</cbc:ID><cbc:Percent>0.00</cbc:Percent>'
      + '<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:TaxCategory>';
  const taxSubtotals = [...byRate.entries()].map(([rate, v]) =>
    '<cac:TaxSubtotal>'
    + `<cbc:TaxableAmount currencyID="${esc(currency)}">${money(v.taxable)}</cbc:TaxableAmount>`
    + `<cbc:TaxAmount currencyID="${esc(currency)}">${money(v.tax)}</cbc:TaxAmount>`
    + taxCategory(rate)
    + '</cac:TaxSubtotal>').join('');
  const invoiceLines = lines.map((l, i) => {
    const qty = Number(l.quantity || 1);
    const unitNet = qty ? Number(l.lineTotalCents || 0) / qty : 0;
    return '<cac:InvoiceLine>'
      + `<cbc:ID>${i + 1}</cbc:ID>`
      + `<cbc:InvoicedQuantity unitCode="PCE">${qtyText(qty)}</cbc:InvoicedQuantity>`
      + `<cbc:LineExtensionAmount currencyID="${esc(currency)}">${money(l.lineTotalCents)}</cbc:LineExtensionAmount>`
      + '<cac:TaxTotal>'
      + `<cbc:TaxAmount currencyID="${esc(currency)}">${money(l.taxAmountCents)}</cbc:TaxAmount>`
      + `<cbc:RoundingAmount currencyID="${esc(currency)}">${money(Number(l.lineTotalCents || 0) + Number(l.taxAmountCents || 0))}</cbc:RoundingAmount>`
      + '</cac:TaxTotal>'
      + `<cac:Item><cbc:Name>${esc(l.description || 'Item')}</cbc:Name>${taxCategory(Number(l.taxRateBps || 0))}</cac:Item>`
      + `<cac:Price><cbc:PriceAmount currencyID="${esc(currency)}">${money(unitNet)}</cbc:PriceAmount></cac:Price>`
      + '</cac:InvoiceLine>';
  }).join('');
  const deliveryCharge = deliveryCents
    ? '<cac:AllowanceCharge><cbc:ChargeIndicator>true</cbc:ChargeIndicator>'
      + '<cbc:AllowanceChargeReason>Delivery charges</cbc:AllowanceChargeReason>'
      + `<cbc:Amount currencyID="${esc(currency)}">${money(deliveryCents)}</cbc:Amount>`
      + taxCategory(Number(lines[0]?.taxRateBps || 0))
      + '</cac:AllowanceCharge>'
    : '';
  const allowance = discountCents
    ? '<cac:AllowanceCharge><cbc:ChargeIndicator>false</cbc:ChargeIndicator>'
      + '<cbc:AllowanceChargeReason>Discount</cbc:AllowanceChargeReason>'
      + `<cbc:Amount currencyID="${esc(currency)}">${money(discountCents)}</cbc:Amount>`
      + taxCategory(Number(lines[0]?.taxRateBps || 0))
      + '</cac:AllowanceCharge>'
    : '';
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"'
    + ' xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"'
    + ' xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"'
    + ' xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">'
    + '<cbc:ProfileID>reporting:1.0</cbc:ProfileID>'
    + `<cbc:ID>${esc(number)}</cbc:ID>`
    + `<cbc:UUID>${esc(uuid)}</cbc:UUID>`
    + `<cbc:IssueDate>${esc(issueDate)}</cbc:IssueDate>`
    + `<cbc:IssueTime>${esc(issueTime)}</cbc:IssueTime>`
    + `<cbc:InvoiceTypeCode name="${subtypeCode}">${TYPE_CODES[documentType] || '388'}</cbc:InvoiceTypeCode>`
    + (note ? `<cbc:Note>${esc(note)}</cbc:Note>` : '')
    + `<cbc:DocumentCurrencyCode>${esc(currency)}</cbc:DocumentCurrencyCode>`
    + '<cbc:TaxCurrencyCode>SAR</cbc:TaxCurrencyCode>'
    + (billingReference
      ? `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${esc(billingReference)}</cbc:ID></cac:InvoiceDocumentReference></cac:BillingReference>`
      : '')
    + `<cac:AdditionalDocumentReference><cbc:ID>ICV</cbc:ID><cbc:UUID>${Number(icv)}</cbc:UUID></cac:AdditionalDocumentReference>`
    + '<cac:AdditionalDocumentReference><cbc:ID>PIH</cbc:ID><cac:Attachment>'
    + `<cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${esc(pih)}</cbc:EmbeddedDocumentBinaryObject>`
    + '</cac:Attachment></cac:AdditionalDocumentReference>'
    + `<!--ZATCA-QR-REFERENCE-->`
    + `<cac:AccountingSupplierParty>${party(seller)}</cac:AccountingSupplierParty>`
    + `<cac:AccountingCustomerParty>${party(buyer || {})}</cac:AccountingCustomerParty>`
    + allowance + deliveryCharge
    + '<cac:TaxTotal>'
    + `<cbc:TaxAmount currencyID="${esc(currency)}">${money(taxCents)}</cbc:TaxAmount>`
    + taxSubtotals
    + '</cac:TaxTotal>'
    + '<cac:LegalMonetaryTotal>'
    + `<cbc:LineExtensionAmount currencyID="${esc(currency)}">${money(lineExtension)}</cbc:LineExtensionAmount>`
    + `<cbc:TaxExclusiveAmount currencyID="${esc(currency)}">${money(taxExclusive)}</cbc:TaxExclusiveAmount>`
    + `<cbc:TaxInclusiveAmount currencyID="${esc(currency)}">${money(totalCents)}</cbc:TaxInclusiveAmount>`
    + (discountCents ? `<cbc:AllowanceTotalAmount currencyID="${esc(currency)}">${money(discountCents)}</cbc:AllowanceTotalAmount>` : '')
    + (deliveryCents ? `<cbc:ChargeTotalAmount currencyID="${esc(currency)}">${money(deliveryCents)}</cbc:ChargeTotalAmount>` : '')
    + `<cbc:PayableAmount currencyID="${esc(currency)}">${money(totalCents)}</cbc:PayableAmount>`
    + '</cac:LegalMonetaryTotal>'
    + invoiceLines
    + '</Invoice>';
}

// The hash input: our deterministic XML minus UBLExtensions, the QR
// reference and cac:Signature (none of which exist pre-signing except the
// QR placeholder comment, removed here).
export function invoiceHashInput(unsignedXml) {
  return String(unsignedXml)
    .replace('<!--ZATCA-QR-REFERENCE-->', '')
    .replace(/<ext:UBLExtensions>[\s\S]*?<\/ext:UBLExtensions>/, '')
    .replace(/<cac:AdditionalDocumentReference><cbc:ID>QR<\/cbc:ID>[\s\S]*?<\/cac:AdditionalDocumentReference>/, '')
    .replace(/<cac:Signature>[\s\S]*?<\/cac:Signature>/, '');
}
export const computeInvoiceHash = unsignedXml =>
  sha256Base64(Buffer.from(invoiceHashInput(unsignedXml), 'utf8'));

function xadesExtension({ invoiceHash, signatureBase64, certificateBase64, signingTime, certDigest, issuerName, serialNumber }) {
  return '<ext:UBLExtensions><ext:UBLExtension>'
    + '<ext:ExtensionURI>urn:oasis:names:specification:ubl:dsig:enveloped:xades</ext:ExtensionURI>'
    + '<ext:ExtensionContent>'
    + '<sig:UBLDocumentSignatures xmlns:sig="urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2"'
    + ' xmlns:sac="urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2"'
    + ' xmlns:sbc="urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2">'
    + '<sac:SignatureInformation>'
    + '<cbc:ID>urn:oasis:names:specification:ubl:signature:1</cbc:ID>'
    + '<sbc:ReferencedSignatureID>urn:oasis:names:specification:ubl:signature:Invoice</sbc:ReferencedSignatureID>'
    + '<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#" Id="signature">'
    + '<ds:SignedInfo>'
    + '<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2006/12/xml-c14n11"/>'
    + '<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"/>'
    + '<ds:Reference Id="invoiceSignedData" URI="">'
    + '<ds:Transforms>'
    + '<ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116"><ds:XPath>not(//ancestor-or-self::ext:UBLExtensions)</ds:XPath></ds:Transform>'
    + '<ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116"><ds:XPath>not(//ancestor-or-self::cac:Signature)</ds:XPath></ds:Transform>'
    + '<ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116"><ds:XPath>not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID=\'QR\'])</ds:XPath></ds:Transform>'
    + '<ds:Transform Algorithm="http://www.w3.org/2006/12/xml-c14n11"/>'
    + '</ds:Transforms>'
    + '<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>'
    + `<ds:DigestValue>${esc(invoiceHash)}</ds:DigestValue>`
    + '</ds:Reference>'
    + '<ds:Reference Type="http://www.w3.org/2000/09/xmldsig#SignatureProperties" URI="#xadesSignedProperties">'
    + '<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>'
    + `<ds:DigestValue>${esc(sha256Base64(Buffer.from(signingTime + invoiceHash, 'utf8')))}</ds:DigestValue>`
    + '</ds:Reference>'
    + '</ds:SignedInfo>'
    + `<ds:SignatureValue>${esc(signatureBase64)}</ds:SignatureValue>`
    + '<ds:KeyInfo><ds:X509Data>'
    + `<ds:X509Certificate>${esc(certificateBase64 || '')}</ds:X509Certificate>`
    + '</ds:X509Data></ds:KeyInfo>'
    + '<ds:Object>'
    + '<xades:QualifyingProperties xmlns:xades="http://uri.etsi.org/01903/v1.3.2#" Target="signature">'
    + '<xades:SignedProperties Id="xadesSignedProperties">'
    + '<xades:SignedSignatureProperties>'
    + `<xades:SigningTime>${esc(signingTime)}</xades:SigningTime>`
    + '<xades:SigningCertificate><xades:Cert>'
    + '<xades:CertDigest>'
    + '<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>'
    + `<ds:DigestValue>${esc(certDigest || '')}</ds:DigestValue>`
    + '</xades:CertDigest>'
    + '<xades:IssuerSerial>'
    + `<ds:X509IssuerName>${esc(issuerName || '')}</ds:X509IssuerName>`
    + `<ds:X509SerialNumber>${esc(serialNumber || '')}</ds:X509SerialNumber>`
    + '</xades:IssuerSerial>'
    + '</xades:Cert></xades:SigningCertificate>'
    + '</xades:SignedSignatureProperties>'
    + '</xades:SignedProperties>'
    + '</xades:QualifyingProperties>'
    + '</ds:Object>'
    + '</ds:Signature>'
    + '</sac:SignatureInformation>'
    + '</sig:UBLDocumentSignatures>'
    + '</ext:ExtensionContent>'
    + '</ext:UBLExtension></ext:UBLExtensions>';
}

// Hash, sign (ECDSA secp256k1 over the hash bytes), build the Phase 2 QR and
// assemble the final signed XML. certificateToken is the CSID
// binarySecurityToken (compliance or production) whose certificate rides in
// the XAdES block and supplies QR tag 9 for simplified documents.
export function signUblDocument(unsignedXml, { privateKeyPem, publicKeyPem, certificateToken,
  subtype = 'simplified', sellerName, vatNumber, timestamp, totalCents, vatCents, signingTime }) {
  const invoiceHash = computeInvoiceHash(unsignedXml);
  const signer = createSign('sha256');
  signer.update(Buffer.from(invoiceHash, 'base64'));
  const signature = signer.sign(privateKeyPem);
  const signatureBase64 = signature.toString('base64');
  const cert = certificateToken ? certificateInfo(certificateToken) : null;
  const publicKeyDer = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  const qrPayload = zatcaPhase2QrPayload({
    sellerName, vatNumber, timestamp, totalCents, vatCents,
    invoiceHash, signatureBase64, publicKeyDer,
    certificateSignature: subtype === 'simplified' ? cert?.signatureBytes : null,
  });
  const qrReference = '<cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment>'
    + `<cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${esc(qrPayload)}</cbc:EmbeddedDocumentBinaryObject>`
    + '</cac:Attachment></cac:AdditionalDocumentReference>';
  const cacSignature = '<cac:Signature>'
    + '<cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice</cbc:ID>'
    + '<cbc:SignatureMethod>urn:oasis:names:specification:ubl:dsig:enveloped:xades</cbc:SignatureMethod>'
    + '</cac:Signature>';
  const signedXml = unsignedXml
    .replace(/(<Invoice [^>]*>)/, `$1${xadesExtension({
      invoiceHash, signatureBase64,
      certificateBase64: cert?.base64 || '',
      signingTime: signingTime || timestamp,
      certDigest: cert ? sha256Base64(cert.der) : '',
      issuerName: cert?.issuer || '', serialNumber: cert?.serialNumber || '',
    })}`)
    .replace('<!--ZATCA-QR-REFERENCE-->', qrReference)
    // cac:Signature sits after the document references, before the supplier.
    .replace('<cac:AccountingSupplierParty>', `${cacSignature}<cac:AccountingSupplierParty>`);
  return { signedXml, invoiceHash, signatureBase64, qrPayload, certificate: cert };
}

export function verifyStampSignature({ invoiceHash, signatureBase64, publicKeyPem }) {
  try {
    const verifier = createVerify('sha256');
    verifier.update(Buffer.from(invoiceHash, 'base64'));
    return verifier.verify(publicKeyPem, Buffer.from(signatureBase64, 'base64'));
  } catch { return false; }
}
