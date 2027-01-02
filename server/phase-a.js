// Phase A: Stage 1/2 controls. All routes tenant-scoped; branch-scoped where
// the record carries a branch. Migrations live in db.js (idempotent).
import express from 'express';
import { hashPassword } from './passwords.js';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { z } from 'zod';
import QRCode from 'qrcode';
import { PNG } from 'pngjs';
import zlib from 'node:zlib';
import { db } from './db.js';
import { zatcaQrPayload, zatcaQrDataUrl, isoTimestamp, isSaudiVatNumber, isSaudiCrNumber, isSaudiIban } from './zatca.js';
import { paidDerivedSql, creditedDerivedSql, pendingDerivedSql, withPaymentSummary, paymentSummaryFrom, invoicePaymentHistory } from './payment-summary.js';
import { encryptSecret } from './integration-crypto.js';
import { planRestockFromInvoice, planStandaloneReturn, restockOps, restockSummary, planConsumption, consumptionOps, consumptionSummary, sweepExpiryAlerts, serialNumbersSchema, batchAllocationsSchema, trackingModeOf } from './tracking.js';

const cents = n => Math.round(Number((Number(n) * 100).toFixed(6))); // 2dp money, float-safe
const today = () => new Date().toISOString().slice(0, 10);

export function rateLimit({ windowMs = 60000, max = 300 } = {}) {
  // NOTE: in-memory per instance (serverless instances do not share this
  // store, so the effective limit is per-instance until a shared store such
  // as Redis/Upstash is provisioned). Expired keys are evicted so the map
  // cannot grow without bound under IP churn.
  const hits = new Map();
  let lastSweep = 0;
  return (req, res, next) => {
    const isAuth = (req.originalUrl || req.path).includes('/api/auth') && !(req.originalUrl || req.path).startsWith('/api/auth/me'); // session check is not a credential attempt
    const key = `${req.ip || 'local'}:${isAuth ? 'auth' : 'api'}`;
    const limit = isAuth ? Math.min(max, 30) : max;
    const now = Date.now();
    if (now - lastSweep >= windowMs || hits.size > 10000) {
      lastSweep = now;
      for (const [k, v] of hits) {
        const live = v.filter(t => now - t < windowMs);
        if (live.length) hits.set(k, live); else hits.delete(k);
      }
    }
    const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
    arr.push(now); hits.set(key, arr);
    const resetSec = Math.max(1, Math.ceil((arr[0] + windowMs - now) / 1000));
    res.set('RateLimit-Limit', String(limit));
    res.set('RateLimit-Remaining', String(Math.max(0, limit - arr.length)));
    res.set('RateLimit-Reset', String(resetSec));
    if (arr.length > limit) {
      res.set('Retry-After', String(resetSec));
      return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
    }
    next();
  };
}

export async function notify(companyId, userIds, { kind, title, body = '', linkView = '', dedupeKey = null, branchId = null }) {
  for (const userId of [...new Set(userIds.filter(Boolean))]) {
    await db.execute({ sql: `INSERT OR IGNORE INTO notifications(id,company_id,branch_id,user_id,kind,title,body,link_view,dedupe_key) VALUES(?,?,?,?,?,?,?,?,?)`,
      args: [randomUUID(), companyId, branchId, userId, kind, title, body, linkView, dedupeKey] });
  }
}
export async function notifyRoles(companyId, roles, payload) {
  const r = await db.execute({ sql: `SELECT user_id FROM memberships WHERE company_id=? AND role IN (${roles.map(() => '?').join(',')})`, args: [companyId, ...roles] });
  await notify(companyId, r.rows.map(x => x.user_id), payload);
}
export async function audit(identity, action, entityType, entityId, details = '') {
  try { await db.execute({ sql: 'INSERT INTO audit_log(id,company_id,branch_id,user_id,action,entity_type,entity_id,details) VALUES(?,?,?,?,?,?,?,?)',
    args: [randomUUID(), identity.companyId, identity.branchId || null, identity.sub, action, entityType, entityId || null, String(details).slice(0, 500)] }); } catch {}
}
export async function addCostLayer(companyId, productId, warehouseId, quantity, unitCost, source = '') {
  if (quantity > 0) await db.execute({ sql: 'INSERT INTO cost_layers(id,company_id,product_id,warehouse_id,quantity_remaining,unit_cost,source) VALUES(?,?,?,?,?,?,?)',
    args: [randomUUID(), companyId, productId, warehouseId, quantity, Math.round(unitCost), source] });
}
// Add layers whose TOTAL value is exactly totalValue cents. A single
// layer at round(totalValue/quantity) loses cents whenever the value
// does not divide by the quantity (manufacturing 3 units from 100c of
// components landed at 3x33=99 vs GL 100; same for warehouse transfers),
// so integer quantities split into base/remainder layers and fractional
// quantities carry a fractional-cent unit cost.
export async function addCostLayerValue(companyId, productId, warehouseId, quantity, totalValue, source = '') {
  const qty = Number(quantity), value = Math.round(Number(totalValue) || 0);
  if (!(qty > 0)) return;
  if (Number.isInteger(qty) && qty <= 1000000) {
    const base = Math.floor(value / qty), remainder = value - base * qty;
    const ops = [];
    if (qty - remainder > 0) ops.push({ sql: 'INSERT INTO cost_layers(id,company_id,product_id,warehouse_id,quantity_remaining,unit_cost,source) VALUES(?,?,?,?,?,?,?)',
      args: [randomUUID(), companyId, productId, warehouseId, qty - remainder, base, source] });
    if (remainder > 0) ops.push({ sql: 'INSERT INTO cost_layers(id,company_id,product_id,warehouse_id,quantity_remaining,unit_cost,source) VALUES(?,?,?,?,?,?,?)',
      args: [randomUUID(), companyId, productId, warehouseId, remainder, base + 1, source] });
    if (ops.length) await db.batch(ops, 'write');
    return;
  }
  await db.execute({ sql: 'INSERT INTO cost_layers(id,company_id,product_id,warehouse_id,quantity_remaining,unit_cost,source) VALUES(?,?,?,?,?,?,?)',
    args: [randomUUID(), companyId, productId, warehouseId, qty, value / qty, source] });
}
// FIFO consumption; if layers are short (legacy stock), remaining quantity is
// costed at the product weighted-average cost_price (documented fallback).
export async function fifoConsume(companyId, productId, warehouseId, quantity, fallbackUnitCost = 0) {
  let remaining = Number(quantity), cost = 0;
  const layers = await db.execute({ sql: 'SELECT id,quantity_remaining,unit_cost FROM cost_layers WHERE company_id=? AND product_id=? AND warehouse_id=? AND quantity_remaining>0 ORDER BY created_at,rowid', args: [companyId, productId, warehouseId] });
  for (const layer of layers.rows) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, Number(layer.quantity_remaining));
    cost += take * Number(layer.unit_cost); remaining -= take;
    await db.execute({ sql: 'UPDATE cost_layers SET quantity_remaining=? WHERE id=?', args: [Number(layer.quantity_remaining) - take, layer.id] });
  }
  if (remaining > 0) cost += remaining * Number(fallbackUnitCost || 0);
  return Math.round(cost);
}
export function validImage(dataUrl, maxBytes = 512 * 1024) {
  if (dataUrl === null || dataUrl === '') return true;
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) return false;
  let buf; try { buf = Buffer.from(m[2], 'base64'); } catch { return false; }
  if (!buf.length || buf.length > maxBytes) return false;
  if (m[1] === 'png') return buf[0] === 0x89 && buf[1] === 0x50;
  if (m[1] === 'jpeg') return buf[0] === 0xff && buf[1] === 0xd8;
  return buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
}
const csvCell = v => { let t = String(v ?? ''); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return `"${t.replaceAll('"', '""')}"`; };
function sendCsv(res, name, rows) {
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.send(rows.map(r => r.map(csvCell).join(',')).join('\n'));
}

// --- Minimal PDF writer (text + brand colour + QR vector + logo image) ---
function pdfEscape(s) { return String(s ?? '').replace(/[^\x20-\x7E]/g, '?').replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'); }
function hexRgb(hex) { const m = /^#([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return [0.25, 0.36, 0.24]; const n = parseInt(m[1], 16); return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; }
export async function buildDocumentPdf({ settings, doc, lines, contactName }) {
  const objects = []; const add = body => { objects.push(body); return objects.length; };
  const isInvoice = (doc.kindLabel || 'Invoice') === 'Invoice';
  // A snapshot that is only the workspace display name (old fallback
  // frozen at issue) never overrides the saved legal name, so seller
  // details saved after issue still print (Nomika retest 2027-01-02).
  const snapSellerName = doc.seller_name || '';
  const sellerLegalName = (snapSellerName && snapSellerName !== settings.displayName
    ? snapSellerName : '') || settings.sellerLegalName || '';
  const sellerName = sellerLegalName || snapSellerName || settings.displayName || '';
  const sellerVat = doc.seller_vat_number || settings.vatNumber || '';
  const sellerCr = doc.seller_cr_number || settings.crNumber || '';
  const sellerAddress = doc.seller_address || settings.address || '';
  const sellerIban = doc.seller_iban || settings.iban || '';
  // Snapshot-first: the identity printed is the one from issue time.
  // Malformed VAT/CR/IBAN warns exactly like a missing one.
  const sellerMissing = [
    ...(settings.zatcaEnabled !== false && !isSaudiVatNumber(sellerVat) ? ['VAT number'] : []),
    ...(!sellerLegalName ? ['seller legal name'] : []),
    ...(!isSaudiCrNumber(sellerCr) ? ['CR number'] : []), ...(!sellerAddress ? ['address'] : []),
    ...(!isSaudiIban(sellerIban) ? ['IBAN'] : []),
  ];
  // A stored QR (Phase 1 or Phase 2) prints even if VAT was later
  // toggled off — it was part of the issued invoice. Only the fallback
  // generation for legacy rows depends on the current toggle.
  const zatcaQr = isInvoice
    ? (doc.zatca_qr || (settings.zatcaEnabled !== false
      ? zatcaQrPayload({ sellerName, vatNumber: sellerVat, timestamp: isoTimestamp(doc.created_at), totalCents: Number(doc.total), vatCents: Number(doc.tax || 0) })
      : null))
    : null;
  const qrComplete = isSaudiVatNumber(sellerVat) && !!sellerName;
  const qrText = zatcaQr || `${settings.displayName}|${doc.number}|${doc.currency} ${(Number(doc.total) / 100).toFixed(2)}|${doc.created_at?.slice(0, 10) || today()}`;
  const qr = QRCode.create(qrText, { errorCorrectionLevel: 'M' });
  const [r, g, b] = hexRgb(settings.primaryColor);
  let logoRef = null, logoW = 0, logoH = 0;
  const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(settings.logoDataUrl || '');
  if (m) {
    try {
      const buf = Buffer.from(m[2], 'base64');
      if (m[1] === 'jpeg') {
        // parse SOF for dimensions
        let i = 2; while (i < buf.length - 9) { if (buf[i] !== 0xff) { i++; continue; } const marker = buf[i + 1]; const len = buf.readUInt16BE(i + 2);
          if (marker >= 0xc0 && marker <= 0xc3) { logoH = buf.readUInt16BE(i + 5); logoW = buf.readUInt16BE(i + 7); break; } i += 2 + len; }
        if (logoW) logoRef = { dict: `<< /Type /XObject /Subtype /Image /Width ${logoW} /Height ${logoH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${buf.length} >>`, stream: buf };
      } else {
        const png = PNG.sync.read(buf); logoW = png.width; logoH = png.height;
        const raw = Buffer.alloc(logoH * (1 + logoW * 3));
        for (let y = 0; y < logoH; y++) { raw[y * (1 + logoW * 3)] = 0; for (let x = 0; x < logoW; x++) { const si = (y * logoW + x) * 4, di = y * (1 + logoW * 3) + 1 + x * 3; const a = png.data[si + 3] / 255;
          raw[di] = Math.round(png.data[si] * a + 255 * (1 - a)); raw[di + 1] = Math.round(png.data[si + 1] * a + 255 * (1 - a)); raw[di + 2] = Math.round(png.data[si + 2] * a + 255 * (1 - a)); } }
        const comp = zlib.deflateSync(raw);
        logoRef = { dict: `<< /Type /XObject /Subtype /Image /Width ${logoW} /Height ${logoH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${comp.length} >>`, stream: comp };
      }
    } catch { logoRef = null; }
  }
  // Professional long-portrait A4 invoice (Abdullah 2027-01-02):
  // same layout as the preview/print sheet — seller block, billed-to
  // and details cards, tinted table header with zebra rows, totals
  // with a brand total band, IBAN box + ZATCA QR, footer with page
  // numbers. Long invoices paginate instead of truncating lines.
  const pages = [];
  let content = '';
  const INK = '0.13 0.16 0.12', GREY = '0.36 0.40 0.36', LINE = '0.85 0.88 0.83';
  const text = (x, y, size, str, bold = false, color = INK) => { content += `${color} rg BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x} ${y} Td (${pdfEscape(str)}) Tj ET\n`; };
  const textW = (str, size) => String(str).length * size * 0.52;
  const rightText = (xRight, y, size, str, bold = false, color = INK) => text(Math.max(40, xRight - textW(str, size)), y, size, str, bold, color);
  const rect = (x, y, w, h, color) => { content += `${color} rg ${x} ${y} ${w} ${h} re f\n`; };
  const strokeRect = (x, y, w, h, color) => { content += `${color} RG 0.7 w ${x} ${y} ${w} ${h} re S\n`; };
  const fitLine = (str, size, width) => {
    const max = Math.max(8, Math.floor(width / (size * 0.52)));
    const t = String(str || '');
    return t.length <= max ? t : `${t.slice(0, max - 3).trimEnd()}...`;
  };
  const wrapLines = (str, size, width, maxLines) => {
    const max = Math.max(8, Math.floor(width / (size * 0.52)));
    const words = String(str || '').split(/\s+/).filter(Boolean);
    const out = []; let line = '';
    for (const w of words) {
      if (line && `${line} ${w}`.length > max) { out.push(line); line = w; }
      else line = line ? `${line} ${w}` : w;
      if (out.length === maxLines) break;
    }
    if (line && out.length < maxLines) out.push(line);
    return out.map(l => fitLine(l, size, width));
  };
  const money = n => `${doc.currency} ${(Number(n) / 100).toFixed(2)}`;
  const amount = n => (Number(n) / 100).toFixed(2);

  // Header: brand bar, seller left, document title right.
  rect(0, 836, 595, 6, `${r} ${g} ${b}`);
  const sellerX = logoRef ? 124 : 40, sellerW = 348 - sellerX;
  text(sellerX, 806, 8, 'SELLER', true, `${r} ${g} ${b}`);
  const nameSize = sellerName.length * 17 * 0.52 <= sellerW ? 17
    : sellerName.length * 14 * 0.52 <= sellerW ? 14 : 11.5;
  wrapLines(sellerName, nameSize, sellerW, 2).forEach((line, i) =>
    text(sellerX, 788 - i * (nameSize + 3), nameSize, line, true));
  let sy = 788 - (wrapLines(sellerName, nameSize, sellerW, 2).length - 1) * (nameSize + 3) - 16;
  wrapLines(sellerAddress, 9.5, sellerW, 2).forEach(line => { text(sellerX, sy, 9.5, line, false, GREY); sy -= 12; });
  const contactLine = [settings.phone, settings.email, settings.website].filter(Boolean).join('  -  ');
  wrapLines(contactLine, 9.5, sellerW, 2).forEach(line => { text(sellerX, sy, 9.5, line, false, GREY); sy -= 12; });
  const idLine = [sellerVat ? `VAT No.: ${sellerVat}` : '', sellerCr ? `CR No.: ${sellerCr}` : '']
    .filter(Boolean).join('   ');
  if (idLine) { text(sellerX, Math.min(sy, 736), 9.5, idLine, true); sy = Math.min(sy, 736) - 12; }
  rightText(555, 792, 25, isInvoice ? 'TAX INVOICE' : String(doc.kindLabel || 'Quote').toUpperCase(), true, `${r} ${g} ${b}`);
  rightText(555, 770, 13, doc.number, true);
  rightText(555, 754, 10, `Date: ${isoTimestamp(doc.created_at).replace('T', ' ').slice(0, 16)} (Asia/Riyadh)`, false, GREY);
  if (doc.due_date) rightText(555, 740, 10, `Payment due: ${String(doc.due_date).slice(0, 10)}`, false, GREY);
  if (doc.valid_until) rightText(555, 740, 10, `Valid until: ${String(doc.valid_until).slice(0, 10)}`, false, GREY);
  if (doc.status === 'void') rightText(555, 726, 11, 'VOID - nothing to collect', true, '0.61 0.24 0.15');
  let y = Math.min(sy, 712);
  content += `${LINE} RG 0.8 w 40 ${y} m 555 ${y} l S\n`; y -= 18;

  // Billed-to and details cards.
  const cardH = 74;
  rect(40, y - cardH, 300, cardH, '0.969 0.973 0.953'); strokeRect(40, y - cardH, 300, cardH, LINE);
  text(54, y - 18, 8, isInvoice ? 'Billed to' : 'Prepared for', true, GREY);
  text(54, y - 36, 13, fitLine(contactName || 'Customer', 13, 272), true);
  let by = y - 52;
  if (doc.contact_organization) { text(54, by, 9.5, fitLine(doc.contact_organization, 9.5, 272), false, GREY); by -= 12; }
  if (doc.buyer_vat_number) text(54, by, 9.5, `Buyer VAT No.: ${doc.buyer_vat_number}`, false, GREY);
  rect(355, y - cardH, 200, cardH, '0.969 0.973 0.953'); strokeRect(355, y - cardH, 200, cardH, LINE);
  text(369, y - 18, 8, 'DETAILS', true, GREY);
  text(369, y - 36, 11, doc.number, true);
  text(369, y - 52, 9.5, `Currency: ${doc.currency}${Number(doc.prices_include_vat) ? ' - prices include VAT' : ''}`, false, GREY);
  text(369, y - 65, 9.5, `Status: ${doc.status || ''}`, false, GREY);
  y -= cardH + 22;

  // Line table with pagination.
  const cols = { desc: 52, qty: 335, unit: 410, vat: 470, amt: 543 };
  const tableHead = () => {
    rect(40, y - 6, 515, 24, `${0.55 + r * 0.35} ${0.62 + g * 0.3} ${0.5 + b * 0.35}`);
    text(cols.desc, y + 2, 9, 'DESCRIPTION', true, '0.2 0.25 0.18');
    rightText(cols.qty, y + 2, 9, 'QTY', true, '0.2 0.25 0.18');
    rightText(cols.unit, y + 2, 9, 'UNIT PRICE', true, '0.2 0.25 0.18');
    rightText(cols.vat, y + 2, 9, 'VAT', true, '0.2 0.25 0.18');
    rightText(cols.amt, y + 2, 9, 'AMOUNT (NET)', true, '0.2 0.25 0.18');
    y -= 24;
  };
  const newPage = () => {
    pages.push(content); content = '';
    rect(0, 836, 595, 6, `${r} ${g} ${b}`);
    text(40, 806, 11, fitLine(sellerName, 11, 320), true);
    rightText(555, 806, 11, `${doc.kindLabel} ${doc.number} (continued)`, true, GREY);
    y = 778; tableHead();
  };
  tableHead();
  lines.forEach((l, idx) => {
    const descLines = wrapLines(l.description, 10, 250, 2);
    const rowH = Math.max(22, descLines.length * 12 + 10)
      + (Number(l.discount) > 0 ? 11 : 0);
    if (y - rowH < 190) newPage();
    if (idx % 2 === 1) rect(40, y - rowH + 8, 515, rowH, '0.98 0.985 0.969');
    descLines.forEach((line, i) => text(cols.desc, y - 6 - i * 12, 10, line, i === 0));
    if (Number(l.discount) > 0)
      text(cols.desc, y - 6 - descLines.length * 12, 8.5, `Line discount -${amount(l.discount)}`, false, GREY);
    rightText(cols.qty, y - 6, 10, String(Number(l.quantity)));
    rightText(cols.unit, y - 6, 10, amount(l.unit_price));
    rightText(cols.vat, y - 6, 10, amount(l.tax_amount || 0));
    rightText(cols.amt, y - 6, 10, amount(l.line_total), true);
    y -= rowH;
    content += `0.93 0.945 0.925 RG 0.6 w 40 ${y + 8} m 555 ${y + 8} l S\n`;
  });

  // Totals (right) with brand total band; IBAN + QR (left).
  const totalRows = [['Subtotal', money(doc.subtotal)]];
  // Subtotal is net of line discounts; only the extra document-level
  // discount gets its own row (same split as the preview sheet).
  const lineDisc = lines.reduce((n, l) => n + Number(l.discount || 0), 0);
  const docDisc = Math.max(0, Number(doc.discount || 0) - lineDisc);
  if (docDisc) totalRows.push(['Total discount', '-' + money(docDisc)]);
  if (Number(doc.delivery_charges)) totalRows.push(['Delivery charges', money(doc.delivery_charges)]);
  if (Number(doc.tax) || zatcaQr) {
    const ratePct = (Number(doc.tax_rate_bps || 0) / 100).toFixed(2).replace(/\.00$/, '');
    totalRows.push([zatcaQr ? `VAT (${ratePct}%) - ZATCA` : `${settings.taxLabel || 'Tax'} (${ratePct}%)`, money(doc.tax)]);
  }
  const bottomH = totalRows.length * 18 + 44;
  if (y - bottomH < 150) { pages.push(content); content = '';
    rect(0, 836, 595, 6, `${r} ${g} ${b}`);
    text(40, 806, 11, fitLine(sellerName, 11, 320), true);
    rightText(555, 806, 11, `${doc.kindLabel} ${doc.number} (continued)`, true, GREY);
    y = 778; }
  y -= 14;
  let ty = y;
  for (const [label, value] of totalRows) {
    text(370, ty, 10.5, label, false, GREY);
    rightText(543, ty, 10.5, value);
    content += `0.93 0.945 0.925 RG 0.6 w 360 ${ty - 6} m 555 ${ty - 6} l S\n`;
    ty -= 18;
  }
  rect(360, ty - 30, 195, 38, `${r} ${g} ${b}`);
  text(374, ty - 17, 11, `Total (${doc.currency})`, true, '1 1 1');
  rightText(543, ty - 18, 14, money(doc.total), true, '1 1 1');
  // IBAN payment box + QR in the left column, aligned with totals.
  let ly = y + 6;
  if (sellerIban) {
    strokeRect(40, ly - 46, 290, 52, LINE);
    rect(40, ly - 46, 4, 52, `${r} ${g} ${b}`);
    text(56, ly - 12, 8, 'PAY TO IBAN', true, GREY);
    text(56, ly - 28, 11.5, sellerIban, true);
    if (sellerName) text(56, ly - 41, 9, fitLine(sellerName, 9, 260), false, GREY);
    ly -= 64;
  }
  const modules = qr.modules, size = modules.size, cell = 92 / size, qx = 40, qy = Math.max(64, ly - 100);
  content += `1 1 1 rg ${qx - 4} ${qy - 4} 100 100 re f 0 0 0 rg\n`;
  for (let row = 0; row < size; row++) for (let col = 0; col < size; col++)
    if (modules.get(row, col)) content += `${(qx + col * cell).toFixed(2)} ${(qy + (size - 1 - row) * cell).toFixed(2)} ${cell.toFixed(2)} ${cell.toFixed(2)} re f\n`;
  text(qx + 106, qy + 72, 9.5, zatcaQr ? (qrComplete ? 'ZATCA QR code' : 'ZATCA QR INCOMPLETE') : 'Scan to verify', true);
  wrapLines(zatcaQr
    ? (qrComplete ? 'Scan to verify seller, VAT number, total and VAT amount.'
      : 'Add the seller VAT number in Settings to complete the QR.')
    : 'Scan to verify this document.', 9, 180, 3)
    .forEach((line, i) => text(qx + 106, qy + 58 - i * 11, 9, line, false, GREY));
  if (zatcaQr) text(qx + 106, qy + 18, 8.5, `VAT payable to ZATCA: ${money(doc.tax)}`, false, GREY);
  let fy = Math.min(qy - 22, ty - 52);
  if (doc.terms) { wrapLines(`Terms: ${doc.terms}`, 9.5, 515, 2).forEach(line => { text(40, fy, 9.5, line, false, GREY); fy -= 12; }); }
  if (settings.invoiceFooter) { text(40, fy, 9.5, fitLine(settings.invoiceFooter, 9.5, 515), false, GREY); fy -= 12; }
  if (sellerMissing.length) text(40, fy, 9, `Warning: seller ${sellerMissing.join(', ')} not set in Settings - add before issuing.`, true, '0.61 0.24 0.15');
  pages.push(content);

  // Footer on every page + assemble page objects.
  const pageContents = pages.map((c, i) => c
    + `${LINE} RG 0.7 w 40 44 m 555 44 l S\n`
    + `${GREY} rg BT /F1 8 Tf 40 32 Td (${pdfEscape(fitLine([sellerName, contactLine].filter(Boolean).join('  -  '), 8, 400))}) Tj ET\n`
    + `${GREY} rg BT /F1 8 Tf ${555 - textW(`Page ${i + 1} of ${pages.length}`, 8)} 32 Td (Page ${i + 1} of ${pages.length}) Tj ET\n`);
  const font1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const font2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  let imageObj = null;
  if (logoRef) { imageObj = add(logoRef); const scale = Math.min(68 / logoW, 68 / logoH);
    pageContents[0] = `q ${(logoW * scale).toFixed(1)} 0 0 ${(logoH * scale).toFixed(1)} 40 ${806 - logoH * scale} cm /Im1 Do Q\n` + pageContents[0]; }
  const resources = `<< /Font << /F1 ${font1} 0 R /F2 ${font2} 0 R >>${imageObj ? ` /XObject << /Im1 ${imageObj} 0 R >>` : ''} >>`;
  const pageObjs = pageContents.map(c => {
    const contentObj = add({ dict: `<< /Length ${Buffer.byteLength(c)} >>`, stream: Buffer.from(c) });
    return add(`<< /Type /Page /Parent PAGES 0 R /MediaBox [0 0 595 842] /Contents ${contentObj} 0 R /Resources ${resources} >>`);
  });
  const pagesObj = add(`<< /Type /Pages /Kids [${pageObjs.map(n => `${n} 0 R`).join(' ')}] /Count ${pageObjs.length} >>`);
  for (const n of pageObjs) objects[n - 1] = objects[n - 1].replace('PAGES', String(pagesObj));
  const catalogObj = add(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`);
  let pdf = Buffer.from('%PDF-1.4\n'); const offsets = [];
  objects.forEach((body, i) => { offsets.push(pdf.length);
    if (typeof body === 'string') pdf = Buffer.concat([pdf, Buffer.from(`${i + 1} 0 obj\n${body}\nendobj\n`)]);
    else pdf = Buffer.concat([pdf, Buffer.from(`${i + 1} 0 obj\n${body.dict}\nstream\n`), body.stream, Buffer.from('\nendstream\nendobj\n')]); });
  const xref = pdf.length;
  pdf = Buffer.concat([pdf, Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogObj} 0 R >>\nstartxref\n${xref}\n%%EOF`)]);
  return pdf;
}

export function registerPhaseA(app, H) {
  const { auth, permit, branchClause, postJournal, ensureWarehouse, getCompanySettings, numberFor } = H;
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { console.error('phase-a failed', req.path, e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' }); } };
  const err = (status, message) => Object.assign(new Error(message), { status });

  // ---------- members + assignment + notifications ----------
  app.get('/api/members', auth, wrap(async (req, res) => {
    const r = await db.execute({ sql: 'SELECT u.id,u.name,u.email,u.username,m.role,m.is_active FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.company_id=? ORDER BY u.name', args: [req.identity.companyId] });
    res.json({ members: r.rows.map(m => ({ ...m, email: String(m.email || '').endsWith('@staff.fieldnote.invalid') ? '' : m.email, username: m.username || '', active: Number(m.is_active) === 1 })) });
  }));
  const assignable = { contacts: 'Contact', opportunities: 'Opportunity', 'follow-ups': 'Follow-up' };
  for (const [route, table] of [['contacts', 'contacts'], ['opportunities', 'opportunities'], ['follow-ups', 'follow_ups']]) {
    app.patch(`/api/${route}/:id/assign`, auth, permit('owner', 'admin', 'manager', 'sales', 'member'), wrap(async (req, res) => {
      const p = z.object({ assignedTo: z.string().uuid().nullable() }).safeParse(req.body);
      if (!p.success) return res.status(400).json({ error: 'Choose a team member.' });
      if (p.data.assignedTo) {
        const m = await db.execute({ sql: 'SELECT user_id FROM memberships WHERE company_id=? AND user_id=?', args: [req.identity.companyId, p.data.assignedTo] });
        if (!m.rows.length) return res.status(400).json({ error: 'Choose a member of this workspace.' });
      }
      const scope = branchClause(req.identity);
      const r = await db.execute({ sql: `UPDATE ${table} SET assigned_to=? WHERE id=? AND company_id=?${scope.sql}`, args: [p.data.assignedTo, req.params.id, req.identity.companyId, ...scope.args] });
      if (!r.rowsAffected) return res.status(404).json({ error: `${assignable[route]} not found.` });
      if (p.data.assignedTo && p.data.assignedTo !== req.identity.sub)
        await notify(req.identity.companyId, [p.data.assignedTo], { kind: 'assignment', title: `${assignable[route]} assigned to you`, linkView: route === 'follow-ups' ? 'Follow-ups' : route === 'contacts' ? 'Contacts' : 'Opportunities', branchId: req.identity.branchId || null });
      await audit(req.identity, 'assign', table, req.params.id, `assigned_to=${p.data.assignedTo || 'none'}`);
      res.json({ ok: true, assignedTo: p.data.assignedTo });
    }));
  }
  async function generateFollowUpNotifications(identity) {
    const scope = branchClause(identity, 'f.');
    const due = await db.execute({ sql: `SELECT f.id,f.title,f.due_on,f.assigned_to,f.created_by,f.branch_id FROM follow_ups f WHERE f.company_id=? AND f.status='open' AND f.due_on<=date('now','+3 days')${scope.sql}`, args: [identity.companyId, ...scope.args] });
    for (const f of due.rows) {
      const overdue = f.due_on < today();
      await notify(identity.companyId, [f.assigned_to || f.created_by], { kind: 'follow_up_due',
        title: overdue ? `Follow-up overdue: ${f.title}` : `Follow-up due ${f.due_on}: ${f.title}`,
        linkView: 'Follow-ups', dedupeKey: `followup:${f.id}:${f.due_on}`, branchId: f.branch_id });
    }
  }
  app.get('/api/notifications', auth, wrap(async (req, res) => {
    await generateFollowUpNotifications(req.identity);
    await sweepExpiryAlerts(req.identity.companyId).catch(e => console.error('expiry sweep failed', e));
    const r = await db.execute({ sql: 'SELECT id,kind,title,body,link_view,read_at,created_at FROM notifications WHERE company_id=? AND user_id=? ORDER BY created_at DESC,rowid DESC LIMIT 100', args: [req.identity.companyId, req.identity.sub] });
    res.json({ notifications: r.rows, unread: r.rows.filter(n => !n.read_at).length });
  }));
  app.post('/api/notifications/:id/read', auth, wrap(async (req, res) => {
    const r = await db.execute({ sql: 'UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND user_id=?', args: [req.params.id, req.identity.companyId, req.identity.sub] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Notification not found.' });
    res.json({ ok: true });
  }));
  app.post('/api/notifications/read-all', auth, wrap(async (req, res) => {
    await db.execute({ sql: 'UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE company_id=? AND user_id=? AND read_at IS NULL', args: [req.identity.companyId, req.identity.sub] });
    res.json({ ok: true });
  }));

  // Restock product-linked invoice lines for a credit note / POS refund.
  // Explicit productId+quantity wins; otherwise quantities are derived
  // from the invoice lines in proportion to the credited/refunded amount,
  // capped at what was sold less what earlier credits/refunds restocked,
  // so stock can never be inflated beyond the original sale.
  async function planRestockItems(req, inv, { fraction, productId, quantity, serialNumbers, batchAllocations }) {
    const wh = await ensureWarehouse(req.identity.companyId, inv.branch_id || null);
    let items = [];
    if (productId && quantity) {
      const prod = (await db.execute({ sql: 'SELECT id,name,cost_price,tracking_mode FROM products WHERE id=? AND company_id=?', args: [productId, req.identity.companyId] })).rows[0];
      if (!prod) throw Object.assign(new Error('Restock product not found in this workspace.'), { status: 400 });
      items = [{ prod, qty: Number(quantity) }];
    } else {
      const lines = (await db.execute({ sql: `SELECT il.product_id,SUM(il.quantity) AS qty,p.name,p.cost_price,p.tracking_mode FROM invoice_lines il JOIN products p ON p.id=il.product_id AND p.company_id=? WHERE il.invoice_id=? AND il.product_id IS NOT NULL GROUP BY il.product_id`, args: [req.identity.companyId, inv.id] })).rows;
      for (const line of lines) {
        const prior = Number((await db.execute({ sql: `SELECT COALESCE(SUM(quantity),0) AS q FROM stock_movements WHERE company_id=? AND product_id=? AND source_type IN ('credit_restock','refund_restock') AND source_id LIKE ?`, args: [req.identity.companyId, line.product_id, `${inv.id}:%`] })).rows[0].q);
        const remaining = Math.max(0, Number(line.qty) - prior);
        const qty = Math.min(remaining, Math.round(Number(line.qty) * Math.min(1, Math.max(0, fraction)) * 1000) / 1000);
        if (qty > 0) items.push({ prod: { id: line.product_id, name: line.name, cost_price: line.cost_price, tracking_mode: line.tracking_mode }, qty });
      }
    }
    // Phase Q2: plan every tracked restock first (exact serials / original
    // batches), so a bad serial never leaves a half-restocked return.
    for (const item of items) {
      item.trackingPlan = await planRestockFromInvoice(req.identity.companyId, inv.id, item.prod, item.qty,
        { serialNumbers: productId && item.prod.id === productId ? serialNumbers : undefined,
          batchAllocations: productId && item.prod.id === productId ? batchAllocations : undefined });
    }
    return { wh, items };
  }
  async function applyRestockItems(req, inv, planned, { sourceType, sourceId, note, reference }) {
    const { wh, items } = planned;
    let cogsBack = 0;
    for (const { prod, qty, trackingPlan } of items) {
      await db.batch([
        { sql: `INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,reference,created_by,source_type,source_id) VALUES(?,?,?,?,?,?,'adjustment',?,?,?,?,?)`,
          args: [randomUUID(), req.identity.companyId, prod.id, wh.id, wh.branch_id, qty, note, reference, req.identity.sub, sourceType, `${inv.id}:${sourceId}`] },
        ...restockOps(req.identity, prod, wh, trackingPlan, { sourceType, sourceId, invoiceId: inv.id }),
      ], 'write');
      await addCostLayer(req.identity.companyId, prod.id, wh.id, qty, prod.cost_price, reference);
      cogsBack += Math.round(Number(prod.cost_price) * qty);
    }
    if (cogsBack > 0) await postJournal(req.identity, { description: `COGS reversal ${reference}`, sourceType: `${sourceType}_cogs`, sourceId, lines: [{ code: '1200', debit: cogsBack }, { code: '5000', credit: cogsBack }] });
    return items.map(({ prod, qty, trackingPlan }) => ({ productId: prod.id, name: prod.name, quantity: qty, trackingMode: trackingModeOf(prod), tracking: restockSummary(trackingPlan) }));
  }

  // ---------- credit notes + reminders ----------
  app.get('/api/credit-notes', auth, wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'c.');
    const r = await db.execute({ sql: `SELECT c.*,i.number AS invoice_number FROM credit_notes c JOIN invoices i ON i.id=c.invoice_id WHERE c.company_id=?${scope.sql} ORDER BY c.created_at DESC LIMIT 200`, args: [req.identity.companyId, ...scope.args] });
    res.json({ creditNotes: r.rows });
  }));
  app.post('/api/invoices/:id/credit-notes', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const p = z.object({ amount: z.number().positive().max(100000000), reason: z.string().trim().max(400).optional(),
      idempotencyKey: z.string().trim().min(8).max(120).optional(),
      apply: z.boolean().default(true), restock: z.boolean().default(false),
      productId: z.string().uuid().optional(), quantity: z.number().positive().optional(),
      serialNumbers: serialNumbersSchema, batchAllocations: batchAllocationsSchema }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Enter a positive credit amount.' });
    const scope = branchClause(req.identity);
    let inv = (await db.execute({ sql: `SELECT i.*, ${paidDerivedSql('i')} AS paid_derived, ${creditedDerivedSql('i')} AS credited_derived FROM invoices i WHERE i.id=? AND i.company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (inv) inv = withPaymentSummary(inv);
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    // Idempotent replay: same key on the same invoice returns the original
    // credit note instead of issuing (and restocking/journaling) a second.
    if (p.data.idempotencyKey) {
      const prior = (await db.execute({ sql: 'SELECT * FROM credit_notes WHERE company_id=? AND invoice_id=? AND idempotency_key=?',
        args: [req.identity.companyId, inv.id, p.data.idempotencyKey] })).rows[0];
      if (prior) {
        const bal = Math.max(0, Number(inv.total) - Number(inv.paid) - Number(inv.credited || 0));
        return res.status(200).json({ creditNote: { id: prior.id, number: prior.number, amount: Number(prior.amount),
          taxAmount: Number(prior.tax_amount || 0), status: prior.status, invoiceBalance: bal,
          paid: Number(inv.paid), pending: bal, duplicate: true,
          paymentSummary: paymentSummaryFrom(inv), restocked: [] } });
      }
    }
    if (inv.status === 'void') return res.status(409).json({ error: 'This invoice is void — a credit note cannot be issued against it.' });
    const amount = cents(p.data.amount), balance = Number(inv.total) - Number(inv.paid) - Number(inv.credited || 0);
    if (amount > Number(inv.total) - Number(inv.credited || 0)) return res.status(400).json({ error: 'Credit cannot exceed the invoice total less earlier credits.' });
    const taxAmount = Number(inv.tax) > 0 ? Math.round(amount * Number(inv.tax) / Number(inv.total)) : 0;
    // Validate tracked restock (serials/batches) before issuing the credit.
    const plannedRestock = p.data.restock ? await planRestockItems(req, inv, { fraction: Number(inv.total) > 0 ? amount / Number(inv.total) : 0,
      productId: p.data.productId, quantity: p.data.quantity, serialNumbers: p.data.serialNumbers, batchAllocations: p.data.batchAllocations }) : null;
    const id = randomUUID(), number = await numberFor(req.identity.companyId, 'credit_notes', 'CN');
    try {
      await db.execute({ sql: 'INSERT INTO credit_notes(id,company_id,branch_id,invoice_id,number,amount,tax_amount,reason,status,restock,created_by,applied_at,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        args: [id, req.identity.companyId, inv.branch_id, inv.id, number, amount, taxAmount, p.data.reason || '', p.data.apply ? 'applied' : 'issued', p.data.restock ? 1 : 0, req.identity.sub, p.data.apply ? new Date().toISOString() : null, p.data.idempotencyKey || null] });
    } catch (e) {
      // Concurrent double-submit raced past the replay check: the unique
      // index fired. Return the winner instead of a 500 / second credit.
      if (p.data.idempotencyKey && /unique|constraint/i.test(String(e.message || ''))) {
        const prior = (await db.execute({ sql: 'SELECT * FROM credit_notes WHERE company_id=? AND invoice_id=? AND idempotency_key=?',
          args: [req.identity.companyId, inv.id, p.data.idempotencyKey] })).rows[0];
        if (prior) return res.status(200).json({ creditNote: { id: prior.id, number: prior.number,
          amount: Number(prior.amount), taxAmount: Number(prior.tax_amount || 0), status: prior.status,
          duplicate: true, restocked: [] } });
      }
      throw e;
    }
    if (p.data.apply) {
      const credited = Number(inv.credited || 0) + amount;
      const status = Number(inv.total) - Number(inv.paid) - credited <= 0 ? 'paid' : Number(inv.paid) > 0 ? 'partial' : 'unpaid';
      await db.execute({ sql: 'UPDATE invoices SET credited=?,status=? WHERE id=? AND company_id=?', args: [credited, status, inv.id, req.identity.companyId] });
    }
    // AR subledger vs GL: only the applied part up to the pending
    // balance may credit receivables. Crediting 1100 for the full
    // amount drove GL AR negative on a paid invoice (credit 57.50 on a
    // paid 115 invoice: GL -57.50 vs subledger 0) and for issued-not-
    // applied credits (GL 57.50 vs subledger 115). The excess / issued
    // part is money owed back to the customer: refund payable 2000.
    const pendingBefore = Math.max(0, Number(inv.total) - Number(inv.paid) - Number(inv.credited || 0));
    const arPart = p.data.apply ? Math.min(amount, pendingBefore) : 0;
    const payablePart = amount - arPart;
    const lines = [{ code: '4000', debit: amount - taxAmount }];
    if (taxAmount) lines.push({ code: '2100', debit: taxAmount });
    if (arPart > 0) lines.push({ code: '1100', credit: arPart });
    if (payablePart > 0) lines.push({ code: '2000', credit: payablePart });
    await postJournal(req.identity, { description: `Credit note ${number} for ${inv.number}`, sourceType: 'credit_note', sourceId: id, lines: lines.filter(l => (l.debit || l.credit) > 0) });
    let restocked = [];
    if (plannedRestock) restocked = await applyRestockItems(req, inv, plannedRestock, {
      sourceType: 'credit_restock', sourceId: id, note: `Credit note ${number} return`, reference: number });
    await audit(req.identity, 'credit_note_issued', 'invoices', inv.id, `${number} amount=${amount}`);
    const creditedAfter = Number(inv.credited || 0) + (p.data.apply ? amount : 0);
    // Phase Q8: ZATCA Phase 2 auto-submit for the credit note when the
    // company onboarded + enabled it (dynamic import avoids a cycle).
    const zatcaPhase2 = await import('./zatca-phase2.js')
      .then(m => m.maybeAutoSubmitZatca(req.identity, { creditNoteId: id, invoiceId: inv.id }))
      .catch(() => null);
    res.status(201).json({ creditNote: { zatcaPhase2, id, number, amount, taxAmount, status: p.data.apply ? 'applied' : 'issued', invoiceBalance: Math.max(0, balance - (p.data.apply ? amount : 0)), paid: Number(inv.paid), pending: Math.max(0, balance - (p.data.apply ? amount : 0)), paymentSummary: paymentSummaryFrom({ total: inv.total, paid: inv.paid, credited: creditedAfter, status: inv.status }), restocked } });
  }));
  app.get('/api/invoices/reminders/list', auth, wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'i.');
    const r = await db.execute({ sql: `SELECT i.id,i.number,i.total,${paidDerivedSql('i')} AS paid,${creditedDerivedSql('i')} AS credited,i.due_date,i.currency,c.name AS contact_name,c.email AS contact_email,
      CASE WHEN i.due_date<date('now') THEN 'overdue' ELSE 'due_soon' END AS reminder_state
      FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id WHERE i.company_id=? AND i.status != 'void' AND ${pendingDerivedSql('i')} > 0 AND i.due_date IS NOT NULL AND i.due_date<=date('now','+7 days')${scope.sql} ORDER BY i.due_date`, args: [req.identity.companyId, ...scope.args] });
    res.json({ reminders: r.rows.map(x => withPaymentSummary(x)) });
  }));
  app.post('/api/invoices/:id/remind', auth, permit('owner', 'admin', 'manager', 'sales', 'accountant'), wrap(async (req, res) => {
    const p = z.object({ channel: z.enum(['email', 'whatsapp']).default('email') }).safeParse(req.body || {});
    const scope = branchClause(req.identity, 'i.');
    let inv = (await db.execute({ sql: `SELECT i.*, ${paidDerivedSql('i')} AS paid_derived, ${creditedDerivedSql('i')} AS credited_derived, c.name AS contact_name,c.email AS contact_email,c.phone AS contact_phone,c.email_opt_out AS contact_email_opt_out,c.whatsapp_opt_out AS contact_whatsapp_opt_out FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id WHERE i.id=? AND i.company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (inv) inv = withPaymentSummary(inv);
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (inv.status === 'void') return res.status(409).json({ error: 'This invoice is void and has no unpaid balance to remind about.' });
    if (Number(p.data.channel === 'email' ? inv.contact_email_opt_out : inv.contact_whatsapp_opt_out) === 1)
      return res.status(409).json({ error: `This customer has opted out of ${p.data.channel} messages — no reminder was queued.` });
    const settings = await getCompanySettings(req.identity.companyId);
    const balance = Number(inv.total) - Number(inv.paid) - Number(inv.credited || 0);
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,reference_id,contact_id,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, p.data.channel, p.data.channel === 'email' ? (inv.contact_email || '') : (inv.contact_phone || ''),
        `Payment reminder: ${inv.number}`, `Hello ${inv.contact_name || 'customer'}, invoice ${inv.number} from ${settings.displayName}: paid ${inv.currency} ${(Number(inv.paid||0)/100).toFixed(2)}, pending ${inv.currency} ${(balance / 100).toFixed(2)} due ${inv.due_date || ''}. Thank you.`,
        'invoice_reminder', inv.id, inv.contact_id || null, req.identity.sub] });
    await audit(req.identity, 'invoice_reminder_queued', 'invoices', inv.id, p.data.channel);
    res.status(201).json({ reminder: { id, channel: p.data.channel, status: 'pending_provider', balance, pending: balance, paid: Number(inv.paid||0), paymentSummary: paymentSummaryFrom(inv) } });
  }));
  app.get('/api/delivery-queue', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const r = await db.execute({ sql: `SELECT id,channel,recipient,subject,kind,status,attempts,last_error,next_attempt_at,dead_letter_at,sent_at,provider_message_id,created_at,
        CASE WHEN status='failed' AND dead_letter_at IS NOT NULL THEN 'dead_letter' ELSE status END AS status_label
        FROM delivery_queue WHERE company_id=? ORDER BY created_at DESC LIMIT 100`, args: [req.identity.companyId] });
    res.json({ queue: r.rows });
  }));

  // ---------- PDF documents ----------
  for (const [route, table, lineTable, label] of [['invoices', 'invoices', 'invoice_lines', 'Invoice'], ['quotes', 'quotes', 'quote_lines', 'Quote']]) {
    app.get(`/api/${route}/:id/pdf`, auth, wrap(async (req, res) => {
      const scope = branchClause(req.identity, 'd.');
      const doc = (await db.execute({ sql: `SELECT d.*, ${route === 'invoices' ? `${paidDerivedSql('d')} AS paid_derived, ${creditedDerivedSql('d')} AS credited_derived,` : ''} c.name AS contact_name FROM ${table} d LEFT JOIN contacts c ON c.id=d.contact_id AND c.company_id=d.company_id WHERE d.id=? AND d.company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
      if (!doc) return res.status(404).json({ error: `${label} not found.` });
      const lines = (await db.execute({ sql: `SELECT * FROM ${lineTable} WHERE ${route === 'invoices' ? 'invoice' : 'quote'}_id=?`, args: [doc.id] })).rows;
      const settings = await getCompanySettings(req.identity.companyId);
      const pdf = await buildDocumentPdf({ settings, doc: { ...doc, kindLabel: label }, lines, contactName: doc.contact_name });
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', `attachment; filename="${doc.number}.pdf"`);
      res.send(pdf);
    }));
  }

  // ---------- POS drawer, refunds, receipt ----------
  app.post('/api/pos/drawer/open', auth, permit('owner', 'admin', 'manager', 'cashier'), wrap(async (req, res) => {
    const p = z.object({ openingCash: z.number().nonnegative().max(100000000).default(0) }).safeParse(req.body || {});
    const open = await db.execute({ sql: "SELECT id FROM pos_drawer_sessions WHERE company_id=? AND opened_by=? AND status='open'", args: [req.identity.companyId, req.identity.sub] });
    if (open.rows.length) return res.status(409).json({ error: 'You already have an open drawer session.', sessionId: open.rows[0].id });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO pos_drawer_sessions(id,company_id,branch_id,opened_by,opening_cash) VALUES(?,?,?,?,?)', args: [id, req.identity.companyId, req.identity.branchId || null, req.identity.sub, cents(p.data.openingCash)] });
    await audit(req.identity, 'drawer_opened', 'pos_drawer_sessions', id, `opening=${cents(p.data.openingCash)}`);
    res.status(201).json({ session: { id, status: 'open', openingCash: cents(p.data.openingCash) } });
  }));
  app.get('/api/pos/drawer/current', auth, wrap(async (req, res) => {
    const r = await db.execute({ sql: "SELECT * FROM pos_drawer_sessions WHERE company_id=? AND opened_by=? AND status='open' ORDER BY opened_at DESC LIMIT 1", args: [req.identity.companyId, req.identity.sub] });
    res.json({ session: r.rows[0] || null });
  }));
  // Phase 5: Z report — the end-of-shift summary for one drawer session.
  // Tender breakdown comes from payments/refunds linked to the session
  // (every tender links since Phase 5; older card/bank rows may be
  // unlinked and simply absent, never estimated). Expected cash is
  // float + cash in − cash refunds; variance = counted − expected.
  async function drawerZReport(companyId, sessionId) {
    const s = (await db.execute({ sql: `SELECT s.*, ou.name AS opened_by_name, cu.name AS closed_by_name
      FROM pos_drawer_sessions s LEFT JOIN users ou ON ou.id=s.opened_by LEFT JOIN users cu ON cu.id=s.closed_by
      WHERE s.id=? AND s.company_id=?`, args: [sessionId, companyId] })).rows[0];
    if (!s) return null;
    const [pays, refs, salesRow] = await Promise.all([
      db.execute({ sql: `SELECT method, COUNT(*) AS n, COALESCE(SUM(amount),0) AS total, COUNT(DISTINCT invoice_id) AS invoices
        FROM payments WHERE company_id=? AND drawer_session_id=? GROUP BY method`, args: [companyId, s.id] }),
      db.execute({ sql: `SELECT method, COUNT(*) AS n, COALESCE(SUM(amount),0) AS total
        FROM pos_refunds WHERE company_id=? AND drawer_session_id=? GROUP BY method`, args: [companyId, s.id] }),
      // Distinct invoices across tenders (a split-tender sale is one sale).
      db.execute({ sql: 'SELECT COUNT(DISTINCT invoice_id) AS n FROM payments WHERE company_id=? AND drawer_session_id=?',
        args: [companyId, s.id] }),
    ]);
    const methods = ['cash', 'card', 'bank', 'other'];
    const tenders = methods.map(method => {
      const p = pays.rows.find(r => r.method === method), r = refs.rows.find(x => x.method === method);
      const collected = Number(p?.total || 0), refunded = Number(r?.total || 0);
      return { method, payments: Number(p?.n || 0), invoices: Number(p?.invoices || 0),
        collected, refunds: Number(r?.n || 0), refunded, net: collected - refunded };
    }).filter(t => t.payments || t.refunds);
    const cash = tenders.find(t => t.method === 'cash') || { collected: 0, refunded: 0 };
    const openingCash = Number(s.opening_cash || 0);
    const expectedCash = s.status === 'closed' && s.expected_cash != null
      ? Number(s.expected_cash) : openingCash + cash.collected - cash.refunded;
    const countedCash = s.counted_cash == null ? null : Number(s.counted_cash);
    return {
      sessionId: s.id, status: s.status, openedAt: s.opened_at, closedAt: s.closed_at,
      openedBy: s.opened_by_name || null, closedBy: s.closed_by_name || null,
      openingCash, tenders,
      salesCount: Number(salesRow.rows[0]?.n || 0),
      paymentsCount: tenders.reduce((n, t) => n + t.payments, 0),
      grossCollected: tenders.reduce((n, t) => n + t.collected, 0),
      refundsTotal: tenders.reduce((n, t) => n + t.refunded, 0),
      netCollected: tenders.reduce((n, t) => n + t.net, 0),
      cashIn: cash.collected, cashOut: cash.refunded,
      expectedCash, countedCash,
      variance: countedCash == null ? null : countedCash - expectedCash,
      note: s.note || '',
    };
  }
  const drawerVisible = (req, s) => s && (req.identity.role !== 'cashier' || s.opened_by === req.identity.sub);
  app.get('/api/pos/drawer/sessions', auth, permit('owner', 'admin', 'manager', 'cashier', 'accountant'), wrap(async (req, res) => {
    const own = req.identity.role === 'cashier' ? ' AND opened_by=?' : '';
    const r = await db.execute({ sql: `SELECT s.id,s.status,s.opening_cash,s.expected_cash,s.counted_cash,s.variance,s.opened_at,s.closed_at,u.name AS opened_by_name
      FROM pos_drawer_sessions s LEFT JOIN users u ON u.id=s.opened_by
      WHERE s.company_id=?${own} ORDER BY s.opened_at DESC LIMIT 20`,
      args: own ? [req.identity.companyId, req.identity.sub] : [req.identity.companyId] });
    res.json({ sessions: r.rows });
  }));
  app.get('/api/pos/drawer/:id/z-report', auth, permit('owner', 'admin', 'manager', 'cashier', 'accountant'), wrap(async (req, res) => {
    const s = (await db.execute({ sql: 'SELECT id,opened_by FROM pos_drawer_sessions WHERE id=? AND company_id=?',
      args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!drawerVisible(req, s)) return res.status(404).json({ error: 'Drawer session not found.' });
    res.json({ zReport: await drawerZReport(req.identity.companyId, s.id) });
  }));
  app.post('/api/pos/drawer/:id/close', auth, permit('owner', 'admin', 'manager', 'cashier'), wrap(async (req, res) => {
    const p = z.object({ countedCash: z.number().nonnegative().max(100000000), note: z.string().trim().max(400).optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Enter the counted cash.' });
    const s = (await db.execute({ sql: "SELECT * FROM pos_drawer_sessions WHERE id=? AND company_id=? AND status='open'", args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!s) return res.status(404).json({ error: 'Open drawer session not found.' });
    const cashIn = Number((await db.execute({ sql: "SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE company_id=? AND drawer_session_id=? AND method='cash'", args: [req.identity.companyId, s.id] })).rows[0].t);
    const cashOut = Number((await db.execute({ sql: "SELECT COALESCE(SUM(amount),0) AS t FROM pos_refunds WHERE company_id=? AND drawer_session_id=? AND method='cash'", args: [req.identity.companyId, s.id] })).rows[0].t);
    const expected = Number(s.opening_cash) + cashIn - cashOut, counted = cents(p.data.countedCash), variance = counted - expected;
    await db.execute({ sql: "UPDATE pos_drawer_sessions SET status='closed',expected_cash=?,counted_cash=?,variance=?,closed_at=CURRENT_TIMESTAMP,closed_by=?,note=? WHERE id=? AND company_id=?",
      args: [expected, counted, variance, req.identity.sub, p.data.note || '', s.id, req.identity.companyId] });
    await audit(req.identity, 'drawer_closed', 'pos_drawer_sessions', s.id, `expected=${expected} counted=${counted} variance=${variance}`);
    if (variance !== 0) await notifyRoles(req.identity.companyId, ['owner', 'admin', 'manager'], { kind: 'drawer_variance', title: `Cash drawer variance: ${(variance / 100).toFixed(2)}`, linkView: 'Point of sale' });
    res.json({ session: { id: s.id, status: 'closed', expectedCash: expected, countedCash: counted, variance },
      zReport: await drawerZReport(req.identity.companyId, s.id) });
  }));
  app.post('/api/pos/refunds', auth, permit('owner', 'admin', 'manager', 'cashier'), wrap(async (req, res) => {
    const p = z.object({ invoiceId: z.string().uuid(), amount: z.number().positive().max(100000000), method: z.enum(['cash', 'card', 'bank', 'other']).default('cash'),
      reason: z.string().trim().max(400).optional(), restock: z.boolean().default(false), productId: z.string().uuid().optional(), quantity: z.number().positive().optional(),
      serialNumbers: serialNumbersSchema, batchAllocations: batchAllocationsSchema }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Choose a sale and a positive refund amount.' });
    const scope = branchClause(req.identity);
    let inv = (await db.execute({ sql: `SELECT i.*, ${paidDerivedSql('i')} AS paid_derived, ${creditedDerivedSql('i')} AS credited_derived FROM invoices i WHERE i.id=? AND i.company_id=?${scope.sql}`, args: [p.data.invoiceId, req.identity.companyId, ...scope.args] })).rows[0];
    if (inv) inv = withPaymentSummary(inv);
    if (!inv) return res.status(404).json({ error: 'Sale invoice not found.' });
    if (inv.status === 'void') return res.status(409).json({ error: 'This invoice is void — collected money is already a refund payable, so a POS refund cannot be recorded against it.' });
    const amount = cents(p.data.amount);
    // inv.paid is derived net (payments - earlier refunds), so it is the cap.
    if (amount > Number(inv.paid)) return res.status(400).json({ error: 'Refund cannot exceed the amount paid less earlier refunds.' });
    const plannedRestock = p.data.restock ? await planRestockItems(req, inv, { fraction: Number(inv.total) > 0 ? amount / Number(inv.total) : 0,
      productId: p.data.productId, quantity: p.data.quantity, serialNumbers: p.data.serialNumbers, batchAllocations: p.data.batchAllocations }) : null;
    const drawer = (await db.execute({ sql: "SELECT id FROM pos_drawer_sessions WHERE company_id=? AND opened_by=? AND status='open' LIMIT 1", args: [req.identity.companyId, req.identity.sub] })).rows[0];
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO pos_refunds(id,company_id,branch_id,invoice_id,amount,method,reason,restocked,drawer_session_id,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, inv.branch_id, inv.id, amount, p.data.method, p.data.reason || '', p.data.restock ? 1 : 0, drawer?.id || null, req.identity.sub] });
    const paid = Number(inv.paid) - amount;
    const status = Number(inv.total) - paid - Number(inv.credited || 0) <= 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid';
    await db.execute({ sql: 'UPDATE invoices SET paid=?,status=? WHERE id=? AND company_id=?', args: [paid, status, inv.id, req.identity.companyId] });
    // A POS refund reopens the customer's pending balance (Paid drops,
    // Pending rises — payment summary, history, aging and commission
    // collected all treat it as money handed back against a sale that
    // still stands). The journal must reopen the receivable to match:
    // Dr 1100 / Cr 1000. Reversing revenue+VAT instead left GL AR at 0
    // while the subledger showed 57.50 pending, and cut VAT payable
    // GL while the VAT summary (credit notes only) did not move.
    // A genuine sales return that cancels revenue is a credit note.
    await postJournal(req.identity, { description: `POS refund ${inv.number}`, sourceType: 'pos_refund', sourceId: id,
      lines: [{ code: '1100', debit: amount }, { code: '1000', credit: amount }] });
    let restocked = [];
    if (plannedRestock) restocked = await applyRestockItems(req, inv, plannedRestock, {
      sourceType: 'refund_restock', sourceId: id, note: 'POS refund restock', reference: inv.number });
    await audit(req.identity, 'pos_refund', 'invoices', inv.id, `amount=${amount}`);
    res.status(201).json({ refund: { id, amount, method: p.data.method, invoiceStatus: status, paid, pending: Math.max(0, Number(inv.total) - paid - Number(inv.credited || 0)), paymentSummary: paymentSummaryFrom({ total: inv.total, paid, credited: inv.credited, status }), restocked } });
  }));
  app.get('/api/pos/sales/:id/receipt', auth, wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'i.');
    let inv = (await db.execute({ sql: `SELECT i.*, ${paidDerivedSql('i')} AS paid_derived, ${creditedDerivedSql('i')} AS credited_derived, c.name AS contact_name FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id WHERE i.id=? AND i.company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (inv) inv = withPaymentSummary(inv);
    if (!inv) return res.status(404).json({ error: 'Sale not found.' });
    const [lines, payments, refunds, settings] = await Promise.all([
      db.execute({ sql: 'SELECT description,quantity,unit_price,line_total,tax_rate_bps,tax_amount,discount,product_id FROM invoice_lines WHERE invoice_id=?', args: [inv.id] }),
      db.execute({ sql: 'SELECT id,amount,method,reference,note,payment_date,created_at FROM payments WHERE invoice_id=? AND company_id=? ORDER BY created_at', args: [inv.id, req.identity.companyId] }),
      db.execute({ sql: 'SELECT amount,method,created_at FROM pos_refunds WHERE invoice_id=? AND company_id=?', args: [inv.id, req.identity.companyId] }),
      getCompanySettings(req.identity.companyId)]);
    const tracking = (await db.execute({ sql: `SELECT a.product_id,p.name AS product_name,a.kind,a.quantity,a.returned_quantity,s.serial_number,b.batch_code,b.expiry_date FROM stock_allocations a JOIN products p ON p.id=a.product_id LEFT JOIN stock_serials s ON s.id=a.serial_id LEFT JOIN stock_batches b ON b.id=a.batch_id WHERE a.company_id=? AND a.invoice_id=? ORDER BY a.created_at,a.rowid`, args: [req.identity.companyId, inv.id] })).rows;
    const zatcaQrImage = inv.zatca_qr ? await zatcaQrDataUrl(inv.zatca_qr) : null;
    const full = withPaymentSummary(inv);
    res.json({ receipt: { invoice: { ...full, zatca_qr_image: zatcaQrImage }, paymentSummary: full.paymentSummary, paymentHistory: await invoicePaymentHistory(req.identity.companyId, full), lines: lines.rows, payments: payments.rows, refunds: refunds.rows, tracking, settings } });
  }));

  // ---------- inventory: reservations, returns, low stock, cost layers ----------
  app.get('/api/inventory/low-stock', auth, wrap(async (req, res) => {
    const r = await db.execute({ sql: `SELECT p.id,p.name,p.sku,p.reorder_point,p.tracking_mode,(SELECT MIN(b.expiry_date) FROM stock_batches b WHERE b.company_id=p.company_id AND b.product_id=p.id AND b.quantity_remaining>0) AS nearest_expiry,COALESCE(SUM(sm.quantity),0) AS on_hand,
      COALESCE((SELECT SUM(quantity) FROM stock_reservations WHERE company_id=p.company_id AND product_id=p.id AND status='active'),0) AS reserved
      FROM products p LEFT JOIN stock_movements sm ON sm.product_id=p.id AND sm.company_id=p.company_id
      WHERE p.company_id=? AND p.is_active=1 GROUP BY p.id HAVING on_hand<=p.reorder_point ORDER BY on_hand`, args: [req.identity.companyId] });
    res.json({ lowStock: r.rows });
  }));
  app.get('/api/inventory/reservations', auth, wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'r.');
    const r = await db.execute({ sql: `SELECT r.*,p.name AS product_name,w.name AS warehouse_name FROM stock_reservations r JOIN products p ON p.id=r.product_id JOIN warehouses w ON w.id=r.warehouse_id WHERE r.company_id=?${scope.sql} ORDER BY r.created_at DESC LIMIT 200`, args: [req.identity.companyId, ...scope.args] });
    res.json({ reservations: r.rows });
  }));
  app.post('/api/inventory/reservations', auth, permit('owner', 'admin', 'manager', 'sales', 'cashier', 'accountant'), wrap(async (req, res) => {
    const p = z.object({ productId: z.string().uuid(), warehouseId: z.string().uuid().optional(), quantity: z.number().positive().max(1000000),
      referenceType: z.enum(['quote', 'order', 'manual']).default('manual'), referenceId: z.string().max(100).optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Choose a product and quantity to reserve.' });
    const prod = (await db.execute({ sql: 'SELECT id,name FROM products WHERE id=? AND company_id=? AND is_active=1', args: [p.data.productId, req.identity.companyId] })).rows[0];
    if (!prod) return res.status(404).json({ error: 'Product not found in this workspace.' });
    const wh = p.data.warehouseId
      ? (await db.execute({ sql: 'SELECT id,branch_id FROM warehouses WHERE id=? AND company_id=? AND is_active=1', args: [p.data.warehouseId, req.identity.companyId] })).rows[0]
      : await ensureWarehouse(req.identity.companyId, req.identity.branchId || null);
    if (!wh) return res.status(400).json({ error: 'Choose a warehouse in this workspace.' });
    const onHand = Number((await db.execute({ sql: 'SELECT COALESCE(SUM(quantity),0) AS q FROM stock_movements WHERE company_id=? AND product_id=? AND warehouse_id=?', args: [req.identity.companyId, prod.id, wh.id] })).rows[0].q);
    const reserved = Number((await db.execute({ sql: "SELECT COALESCE(SUM(quantity),0) AS q FROM stock_reservations WHERE company_id=? AND product_id=? AND warehouse_id=? AND status='active'", args: [req.identity.companyId, prod.id, wh.id] })).rows[0].q);
    if (p.data.quantity > onHand - reserved) return res.status(409).json({ error: `Only ${onHand - reserved} available to reserve.` });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO stock_reservations(id,company_id,branch_id,product_id,warehouse_id,quantity,reference_type,reference_id,created_by) VALUES(?,?,?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, wh.branch_id, prod.id, wh.id, p.data.quantity, p.data.referenceType, p.data.referenceId || null, req.identity.sub] });
    res.status(201).json({ reservation: { id, status: 'active', quantity: p.data.quantity, availableAfter: onHand - reserved - p.data.quantity } });
  }));
  for (const action of ['release', 'fulfil']) {
    app.post(`/api/inventory/reservations/:id/${action}`, auth, permit('owner', 'admin', 'manager', 'sales', 'cashier', 'accountant'), wrap(async (req, res) => {
      const scope = branchClause(req.identity);
      const r0 = (await db.execute({ sql: `SELECT * FROM stock_reservations WHERE id=? AND company_id=? AND status='active'${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
      if (!r0) return res.status(404).json({ error: 'Active reservation not found.' });
      let tracking = null;
      if (action === 'fulfil') {
        const prod = (await db.execute({ sql: 'SELECT id,name,cost_price,tracking_mode FROM products WHERE id=? AND company_id=?', args: [r0.product_id, req.identity.companyId] })).rows[0];
        const wh = (await db.execute({ sql: 'SELECT id,name,branch_id FROM warehouses WHERE id=? AND company_id=?', args: [r0.warehouse_id, req.identity.companyId] })).rows[0]
          || { id: r0.warehouse_id, name: 'Warehouse', branch_id: r0.branch_id };
        const settings = await getCompanySettings(req.identity.companyId);
        const plan = await planConsumption(req.identity.companyId, wh, prod, Number(r0.quantity), {},
          { purpose: 'other', expiredBlocked: settings.expiredStockBlocked !== false });
        tracking = consumptionSummary(plan);
        await db.batch([
          { sql: `INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,reference,created_by) VALUES(?,?,?,?,?,?,'sale',?,?,?)`,
            args: [randomUUID(), req.identity.companyId, r0.product_id, r0.warehouse_id, r0.branch_id, -Number(r0.quantity), 'Reservation fulfilled', r0.reference_id || r0.id, req.identity.sub] },
          ...consumptionOps(req.identity, prod, wh, plan, { kind: 'reservation', sourceType: 'reservation', sourceId: r0.id }),
        ], 'write');
        const fulfilCost = await fifoConsume(req.identity.companyId, r0.product_id, r0.warehouse_id, Number(r0.quantity), prod?.cost_price || 0);
        if (fulfilCost > 0) await postJournal(req.identity, { description: `Reservation fulfilled: ${prod?.name || 'stock'}`, sourceType: 'reservation_fulfil_cogs', sourceId: r0.id, lines: [{ code: '5000', debit: fulfilCost }, { code: '1200', credit: fulfilCost }] });
      }
      await db.execute({ sql: 'UPDATE stock_reservations SET status=?,resolved_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?', args: [action === 'release' ? 'released' : 'fulfilled', r0.id, req.identity.companyId] });
      res.json({ ok: true, status: action === 'release' ? 'released' : 'fulfilled', tracking });
    }));
  }
  app.post('/api/inventory/returns', auth, permit('owner', 'admin', 'manager', 'cashier', 'accountant'), wrap(async (req, res) => {
    const p = z.object({ productId: z.string().uuid(), quantity: z.number().positive().max(1000000), warehouseId: z.string().uuid().optional(),
      reason: z.string().trim().max(400).optional(), exchangeProductId: z.string().uuid().optional(), exchangeQuantity: z.number().positive().optional(),
      serialNumbers: serialNumbersSchema, batchCode: z.string().trim().min(1).max(80).optional(),
      expiryDate: z.string().date().optional(), batchId: z.string().uuid().optional(),
      exchangeSerialNumbers: serialNumbersSchema, exchangeBatchAllocations: batchAllocationsSchema }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message || 'Choose the returned product and quantity.' });
    const prod = (await db.execute({ sql: 'SELECT id,name,cost_price,tracking_mode FROM products WHERE id=? AND company_id=?', args: [p.data.productId, req.identity.companyId] })).rows[0];
    if (!prod) return res.status(404).json({ error: 'Product not found in this workspace.' });
    const wh = p.data.warehouseId
      ? (await db.execute({ sql: 'SELECT id,name,branch_id FROM warehouses WHERE id=? AND company_id=?', args: [p.data.warehouseId, req.identity.companyId] })).rows[0]
      : await ensureWarehouse(req.identity.companyId, req.identity.branchId || null);
    if (!wh) return res.status(400).json({ error: 'Choose a warehouse in this workspace.' });
    // Plan return + exchange before writing anything.
    const returnPlan = await planStandaloneReturn(req.identity.companyId, wh, prod, p.data.quantity, p.data);
    let exchange = null;
    if (p.data.exchangeProductId && p.data.exchangeQuantity) {
      const ex = (await db.execute({ sql: 'SELECT id,name,cost_price,tracking_mode FROM products WHERE id=? AND company_id=?', args: [p.data.exchangeProductId, req.identity.companyId] })).rows[0];
      if (!ex) return res.status(404).json({ error: 'Exchange product not found.' });
      const settings = await getCompanySettings(req.identity.companyId);
      const plan = await planConsumption(req.identity.companyId, wh, ex, p.data.exchangeQuantity,
        { serialNumbers: p.data.exchangeSerialNumbers, batchAllocations: p.data.exchangeBatchAllocations },
        { purpose: 'sale', expiredBlocked: settings.expiredStockBlocked !== false });
      exchange = { ex, plan };
    }
    await db.batch([
      { sql: `INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,created_by) VALUES(?,?,?,?,?,?,'adjustment',?,?)`,
        args: [randomUUID(), req.identity.companyId, prod.id, wh.id, wh.branch_id, p.data.quantity, `Customer return${p.data.reason ? ': ' + p.data.reason : ''}`, req.identity.sub] },
      ...restockOps(req.identity, prod, wh, returnPlan, { sourceType: 'customer_return', sourceId: null }),
    ], 'write');
    await addCostLayer(req.identity.companyId, prod.id, wh.id, p.data.quantity, prod.cost_price, 'customer-return');
    const returnValue = Math.round(Number(p.data.quantity) * Number(prod.cost_price || 0));
    if (returnValue > 0) await postJournal(req.identity, { description: `Customer return: ${prod.name}`, sourceType: 'customer_return', sourceId: prod.id, lines: [{ code: '1200', debit: returnValue }, { code: '5000', credit: returnValue }] });
    if (exchange) {
      await db.batch([
        { sql: `INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,created_by) VALUES(?,?,?,?,?,?,'sale',?,?)`,
          args: [randomUUID(), req.identity.companyId, exchange.ex.id, wh.id, wh.branch_id, -p.data.exchangeQuantity, 'Customer exchange out', req.identity.sub] },
        ...consumptionOps(req.identity, exchange.ex, wh, exchange.plan, { kind: 'exchange', sourceType: 'customer_exchange', sourceId: null }),
      ], 'write');
      const exchangeCost = await fifoConsume(req.identity.companyId, exchange.ex.id, wh.id, p.data.exchangeQuantity, exchange.ex.cost_price);
      if (exchangeCost > 0) await postJournal(req.identity, { description: `Customer exchange out: ${exchange.ex.name}`, sourceType: 'customer_exchange_cogs', sourceId: exchange.ex.id, lines: [{ code: '5000', debit: exchangeCost }, { code: '1200', credit: exchangeCost }] });
    }
    await audit(req.identity, 'customer_return', 'products', prod.id, `qty=${p.data.quantity} exchange=${!!exchange}`);
    res.status(201).json({ ok: true, restocked: p.data.quantity, exchanged: !!exchange,
      trackingMode: trackingModeOf(prod), tracking: restockSummary(returnPlan),
      exchangeTracking: exchange ? consumptionSummary(exchange.plan) : null });
  }));
  app.get('/api/inventory/cost-layers', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const r = await db.execute({ sql: `SELECT cl.*,p.name AS product_name,w.name AS warehouse_name FROM cost_layers cl JOIN products p ON p.id=cl.product_id JOIN warehouses w ON w.id=cl.warehouse_id WHERE cl.company_id=? AND cl.quantity_remaining>0 ORDER BY cl.created_at LIMIT 300`, args: [req.identity.companyId] });
    res.json({ costLayers: r.rows, model: 'FIFO layers; legacy stock without layers falls back to product weighted-average cost.' });
  }));

  // ---------- purchasing approvals + vendor reconciliation ----------
  app.post('/api/purchase-orders/:id/submit-approval', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const scope = branchClause(req.identity);
    const po = (await db.execute({ sql: `SELECT * FROM purchase_orders WHERE id=? AND company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!po) return res.status(404).json({ error: 'Purchase order not found.' });
    const settings = await getCompanySettings(req.identity.companyId);
    const threshold = Number(settings.poApprovalThresholdCents || 0);
    if (!threshold || Number(po.total) <= threshold) {
      await db.execute({ sql: "UPDATE purchase_orders SET approval_status='approved',approved_by=?,approved_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?", args: [req.identity.sub, po.id, req.identity.companyId] });
      return res.json({ approvalStatus: 'approved', autoApproved: true, threshold });
    }
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO approval_requests(id,company_id,branch_id,kind,reference_id,amount,requested_by) VALUES(?,?,?,?,?,?,?)',
      args: [id, req.identity.companyId, po.branch_id, 'purchase_order', po.id, po.total, req.identity.sub] });
    await db.execute({ sql: "UPDATE purchase_orders SET approval_status='pending' WHERE id=? AND company_id=?", args: [po.id, req.identity.companyId] });
    await notifyRoles(req.identity.companyId, ['owner', 'admin', 'manager'], { kind: 'approval_request', title: `Purchase order ${po.number} needs approval`, body: `Total ${(Number(po.total) / 100).toFixed(2)} is above the approval threshold.`, linkView: 'Purchasing', branchId: po.branch_id });
    res.status(201).json({ approvalStatus: 'pending', approvalRequestId: id, threshold });
  }));
  for (const decision of ['approve', 'reject']) {
    app.post(`/api/purchase-orders/:id/${decision}`, auth, permit('owner', 'admin', 'manager'), wrap(async (req, res) => {
      const p = z.object({ note: z.string().trim().max(400).optional() }).safeParse(req.body || {});
      const scope = branchClause(req.identity);
      const po = (await db.execute({ sql: `SELECT * FROM purchase_orders WHERE id=? AND company_id=? AND approval_status='pending'${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
      if (!po) return res.status(404).json({ error: 'Purchase order awaiting approval not found.' });
      const status = decision === 'approve' ? 'approved' : 'rejected';
      await db.execute({ sql: 'UPDATE purchase_orders SET approval_status=?,approved_by=?,approved_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?', args: [status, req.identity.sub, po.id, req.identity.companyId] });
      await db.execute({ sql: "UPDATE approval_requests SET status=?,decided_by=?,decision_note=?,decided_at=CURRENT_TIMESTAMP WHERE company_id=? AND kind='purchase_order' AND reference_id=? AND status='pending'",
        args: [status, req.identity.sub, p.data.note || '', req.identity.companyId, po.id] });
      if (po.created_by && po.created_by !== req.identity.sub)
        await notify(req.identity.companyId, [po.created_by], { kind: 'approval_decision', title: `Purchase order ${po.number} ${status}`, linkView: 'Purchasing', branchId: po.branch_id });
      await audit(req.identity, `po_${status}`, 'purchase_orders', po.id, p.data.note || '');
      res.json({ ok: true, approvalStatus: status });
    }));
  }
  app.get('/api/suppliers/:id/reconciliation', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const supplier = (await db.execute({ sql: 'SELECT id,name FROM suppliers WHERE id=? AND company_id=?', args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!supplier) return res.status(404).json({ error: 'Supplier not found.' });
    const bills = (await db.execute({ sql: 'SELECT id,number,total,paid,status,due_date,created_at FROM supplier_bills WHERE company_id=? AND supplier_id=? ORDER BY created_at', args: [req.identity.companyId, supplier.id] })).rows;
    // Phase 1 money P0: a paid bill contributes 0 and a void bill nothing
    // at all; only the unpaid remainder of open/partial bills is payable.
    for (const b of bills) b.balance = ['open', 'partial'].includes(b.status) ? Math.max(0, Number(b.total) - Number(b.paid)) : 0;
    const payments = (await db.execute({ sql: `SELECT p.id,p.amount,p.method,p.reference,p.created_at,b.number AS bill_number FROM supplier_bill_payments p JOIN supplier_bills b ON b.id=p.supplier_bill_id WHERE p.company_id=? AND b.supplier_id=? ORDER BY p.created_at`, args: [req.identity.companyId, supplier.id] })).rows;
    const billed = bills.filter(b => b.status !== 'void').reduce((n, b) => n + Number(b.total), 0);
    const paid = bills.filter(b => b.status !== 'void').reduce((n, b) => n + Number(b.paid), 0);
    const balance = bills.reduce((n, b) => n + b.balance, 0);
    res.json({ supplier, bills, payments, totals: { billed, paid, balance } });
  }));

  // ---------- expenses receipt ----------
  app.post('/api/expenses/:id/receipt', auth, express.json({ limit: '900kb' }), wrap(async (req, res) => {
    const p = z.object({ receiptDataUrl: z.string().max(760000).nullable() }).safeParse(req.body);
    if (!p.success || !validImage(p.data.receiptDataUrl)) return res.status(400).json({ error: 'Receipt must be a PNG, JPEG or WebP image up to 512 KB.' });
    const scope = branchClause(req.identity);
    const r = await db.execute({ sql: `UPDATE expenses SET receipt_data_url=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?${scope.sql}`, args: [p.data.receiptDataUrl, req.params.id, req.identity.companyId, ...scope.args] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Expense not found.' });
    res.json({ ok: true, hasReceipt: !!p.data.receiptDataUrl });
  }));

  // ---------- reports CSV, audit, period checklist ----------
  // Phase 5: plain list exports (invoices/contacts/inventory/…) sit next
  // to the finance reports so each list screen can offer its own CSV
  // button. List exports: owner/admin/manager/accountant. Finance
  // reports (trial balance, P&L, balance sheet, aging) stay
  // owner/admin/accountant.
  app.get('/api/reports/export/:kind', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const aliases = { invoices: 'backup-invoices', contacts: 'backup-contacts',
      inventory: 'backup-products', products: 'backup-products', expenses: 'backup-expenses',
      suppliers: 'backup-suppliers', employees: 'backup-employees' };
    const rawKind = req.params.kind.replace(/\.csv$/, '');
    const kind = aliases[rawKind] || rawKind;
    const financeOnly = ['trial-balance', 'profit-loss', 'balance-sheet', 'ap-aging', 'ar-aging'];
    if (financeOnly.includes(kind) && !['owner', 'admin', 'accountant'].includes(req.identity.role))
      return res.status(403).json({ error: 'Financial report exports need an owner, administrator or accountant.' });
    const scope = branchClause(req.identity, 'j.');
    if (['trial-balance', 'profit-loss', 'balance-sheet'].includes(kind)) {
      const r = await db.execute({ sql: `SELECT a.code,a.name,a.type,COALESCE(SUM(CASE WHEN j.status='posted' THEN l.debit ELSE 0 END),0) AS debit,COALESCE(SUM(CASE WHEN j.status='posted' THEN l.credit ELSE 0 END),0) AS credit
        FROM accounts a LEFT JOIN journal_lines l ON l.account_id=a.id LEFT JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=a.company_id${scope.sql}
        WHERE a.company_id=? GROUP BY a.id ORDER BY a.code`, args: [...scope.args, req.identity.companyId] });
      let rows = r.rows;
      if (kind === 'profit-loss') rows = rows.filter(a => ['revenue', 'expense'].includes(a.type));
      if (kind === 'balance-sheet') rows = rows.filter(a => ['asset', 'liability', 'equity'].includes(a.type));
      return sendCsv(res, `${kind}.csv`, [['Code', 'Account', 'Type', 'Debit', 'Credit', 'Balance'],
        ...rows.map(a => [a.code, a.name, a.type, (Number(a.debit) / 100).toFixed(2), (Number(a.credit) / 100).toFixed(2),
          ((['asset', 'expense'].includes(a.type) ? Number(a.debit) - Number(a.credit) : Number(a.credit) - Number(a.debit)) / 100).toFixed(2)])]);
    }
    if (kind === 'ap-aging') {
      const r = await db.execute({ sql: `SELECT b.number,s.name AS supplier,b.due_date,b.total,b.paid,(b.total-b.paid) AS balance FROM supplier_bills b JOIN suppliers s ON s.id=b.supplier_id AND s.company_id=b.company_id WHERE b.company_id=? AND b.status IN ('open','partial') AND b.total>b.paid ORDER BY b.due_date`, args: [req.identity.companyId] });
      return sendCsv(res, 'ap-aging.csv', [['Bill', 'Supplier', 'Due date', 'Total', 'Paid', 'Balance'], ...r.rows.map(b => [b.number, b.supplier, b.due_date || '', (b.total / 100).toFixed(2), (b.paid / 100).toFixed(2), (b.balance / 100).toFixed(2)])]);
    }
    if (kind === 'ar-aging') {
      const r = await db.execute({ sql: `SELECT i.number,c.name AS customer,i.due_date,i.total,${paidDerivedSql('i')} AS paid,${creditedDerivedSql('i')} AS credited,${pendingDerivedSql('i')} AS balance FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id WHERE i.company_id=? AND i.status!='void' AND ${pendingDerivedSql('i')}>0 ORDER BY i.due_date`, args: [req.identity.companyId] });
      return sendCsv(res, 'ar-aging.csv', [['Invoice', 'Customer', 'Due date', 'Total', 'Paid', 'Credited', 'Balance'], ...r.rows.map(b => [b.number, b.customer || '', b.due_date || '', (b.total / 100).toFixed(2), (b.paid / 100).toFixed(2), (Number(b.credited || 0) / 100).toFixed(2), (b.balance / 100).toFixed(2)])]);
    }
    // Phase 3: backup CSV exports of core records (company-scoped;
    // employee ID numbers deliberately excluded).
    const backup = {
      'backup-contacts': ['SELECT name,email,phone,organization,city,stage,vat_number,created_at FROM contacts WHERE company_id=? ORDER BY name',
        ['Name','Email','Phone','Organization','City','Stage','VAT number','Created']],
      'backup-products': ['SELECT sku,name,category,sale_price,cost_price,COALESCE((SELECT SUM(quantity) FROM stock_movements WHERE company_id=products.company_id AND product_id=products.id),0) AS stock,created_at FROM products WHERE company_id=? ORDER BY name',
        ['SKU','Name','Category','Price','Cost','Stock','Created']],
      'backup-invoices': ['SELECT i.number,c.name AS customer,i.status,i.subtotal,i.discount,i.tax,i.total,i.due_date,i.created_at FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id WHERE i.company_id=? ORDER BY i.created_at',
        ['Invoice','Customer','Status','Subtotal','Discount','VAT','Total','Due date','Created']],
      'backup-expenses': ['SELECT category,memo,amount,status,occurred_on,created_at FROM expenses WHERE company_id=? ORDER BY occurred_on',
        ['Category','Memo','Amount','Status','Date','Created']],
      'backup-suppliers': ['SELECT name,email,phone,payment_terms,created_at FROM suppliers WHERE company_id=? ORDER BY name',
        ['Name','Email','Phone','Payment terms','Created']],
      'backup-employees': ['SELECT employee_code,name,email,phone,department,designation,monthly_salary,status,joined_on FROM employees WHERE company_id=? ORDER BY name',
        ['Employee code','Name','Email','Phone','Department','Designation','Monthly salary','Status','Joined']],
    }[kind];
    if (kind === 'credit-notes') {
      const r = await db.execute({ sql: `SELECT c.number,i.number AS invoice,c.status,c.amount,c.tax_amount,c.reason,c.created_at
        FROM credit_notes c JOIN invoices i ON i.id=c.invoice_id AND i.company_id=c.company_id
        WHERE c.company_id=? ORDER BY c.created_at`, args: [req.identity.companyId] });
      return sendCsv(res, 'credit-notes.csv', [['Credit note', 'Invoice', 'Status', 'Amount', 'VAT', 'Reason', 'Created'],
        ...r.rows.map(c => [c.number, c.invoice, c.status, (Number(c.amount) / 100).toFixed(2),
          (Number(c.tax_amount || 0) / 100).toFixed(2), c.reason || '', c.created_at])]);
    }
    if (backup) {
      const r = await db.execute({ sql: backup[0], args: [req.identity.companyId] });
      const moneyCols = new Set(['Price','Cost','Subtotal','Discount','VAT','Total','Amount','Monthly salary']);
      return sendCsv(res, `${rawKind}.csv`, [backup[1], ...r.rows.map(row => Object.values(row).map((v, i) =>
        moneyCols.has(backup[1][i]) ? (Number(v || 0) / 100).toFixed(2) : (v ?? '')))]);
    }
    return res.status(404).json({ error: 'Unknown export.' });
  }));
  app.get('/api/audit-log', auth, permit('owner', 'admin', 'accountant'), wrap(async (req, res) => {
    const r = await db.execute({ sql: 'SELECT a.id,a.action,a.entity_type,a.entity_id,a.details,a.created_at,u.name AS user_name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id WHERE a.company_id=? ORDER BY a.created_at DESC LIMIT 200', args: [req.identity.companyId] });
    res.json({ auditLog: r.rows });
  }));
  app.get('/api/accounting/periods/:month/checklist', auth, permit('owner', 'admin', 'accountant'), wrap(async (req, res) => {
    const month = req.params.month;
    if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'Use YYYY-MM.' });
    const q = async (sql, args = []) => Number((await db.execute({ sql, args: [req.identity.companyId, ...args] })).rows[0].n);
    const [pendingExpenses, openBills, unpaidInvoices, journals, period] = await Promise.all([
      q("SELECT COUNT(*) AS n FROM expenses WHERE company_id=? AND status='pending' AND substr(occurred_on,1,7)=?", [month]),
      q("SELECT COUNT(*) AS n FROM supplier_bills WHERE company_id=? AND status IN ('open','partial')"),
      q("SELECT COUNT(*) AS n FROM invoices WHERE company_id=? AND status IN ('unpaid','partial')"),
      q("SELECT COUNT(*) AS n FROM journal_entries WHERE company_id=? AND status='posted' AND substr(entry_date,1,7)=?", [month]),
      db.execute({ sql: 'SELECT status FROM accounting_periods WHERE company_id=? AND month=?', args: [req.identity.companyId, month] })]);
    const items = [
      { key: 'expenses_decided', label: 'All expenses for the month decided', done: pendingExpenses === 0, count: pendingExpenses },
      { key: 'supplier_bills_reviewed', label: 'Open supplier bills reviewed', done: openBills === 0, count: openBills },
      { key: 'receivables_reviewed', label: 'Unpaid invoices reviewed / reminders sent', done: unpaidInvoices === 0, count: unpaidInvoices },
      { key: 'journals_posted', label: 'Journal entries posted for the month', done: journals > 0, count: journals },
      { key: 'period_closed', label: 'Period closed', done: period.rows[0]?.status === 'closed', count: period.rows[0]?.status === 'closed' ? 1 : 0 }];
    res.json({ month, status: period.rows[0]?.status || 'open', items, readyToClose: items.slice(0, 4).every(i => i.done) });
  }));

  // ---------- manufacturing costing, quality actions, maintenance history ----------
  app.post('/api/manufacturing/orders/:id/costs', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const p = z.object({ labourCost: z.number().nonnegative().max(100000000).default(0), overheadCost: z.number().nonnegative().max(100000000).default(0) }).safeParse(req.body || {});
    const scope = branchClause(req.identity);
    const wo = (await db.execute({ sql: `SELECT * FROM work_orders WHERE id=? AND company_id=?${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!wo) return res.status(404).json({ error: 'Work order not found.' });
    const comps = (await db.execute({ sql: `SELECT bc.quantity,p.cost_price FROM bom_components bc JOIN products p ON p.id=bc.product_id WHERE bc.bom_id=?`, args: [wo.bom_id] })).rows;
    const componentCost = Math.round(comps.reduce((n, c) => n + Number(c.quantity) * Number(wo.quantity) * Number(c.cost_price), 0));
    const labour = cents(p.data.labourCost), overhead = cents(p.data.overheadCost), total = componentCost + labour + overhead;
    await db.execute({ sql: 'UPDATE work_orders SET component_cost=?,labour_cost=?,overhead_cost=?,production_cost=? WHERE id=? AND company_id=?', args: [componentCost, labour, overhead, total, wo.id, req.identity.companyId] });
    res.json({ costs: { componentCost, labourCost: labour, overheadCost: overhead, productionCost: total, unitCost: Math.round(total / Number(wo.quantity)) } });
  }));
  app.post('/api/quality/checks/:id/actions', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const p = z.object({ action: z.string().trim().min(3).max(1000) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Describe the corrective action.' });
    const check = (await db.execute({ sql: 'SELECT id,branch_id,result FROM quality_checks WHERE id=? AND company_id=?', args: [req.params.id, req.identity.companyId] })).rows[0];
    if (!check) return res.status(404).json({ error: 'Quality check not found.' });
    const id = randomUUID();
    await db.execute({ sql: 'INSERT INTO quality_actions(id,company_id,branch_id,quality_check_id,action,created_by) VALUES(?,?,?,?,?,?)', args: [id, req.identity.companyId, check.branch_id, check.id, p.data.action, req.identity.sub] });
    await notifyRoles(req.identity.companyId, ['owner', 'admin', 'manager'], { kind: 'quality_action', title: 'Corrective action opened', body: p.data.action, linkView: 'Quality & maintenance' });
    res.status(201).json({ action: { id, status: 'open', action: p.data.action } });
  }));
  app.get('/api/quality/actions', auth, wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'a.');
    const r = await db.execute({ sql: `SELECT a.* FROM quality_actions a WHERE a.company_id=?${scope.sql} ORDER BY a.created_at DESC LIMIT 200`, args: [req.identity.companyId, ...scope.args] });
    res.json({ actions: r.rows });
  }));
  app.post('/api/quality/actions/:id/resolve', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const scope = branchClause(req.identity);
    const r = await db.execute({ sql: `UPDATE quality_actions SET status='resolved',resolved_by=?,resolved_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='open'${scope.sql}`, args: [req.identity.sub, req.params.id, req.identity.companyId, ...scope.args] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Open corrective action not found.' });
    res.json({ ok: true, status: 'resolved' });
  }));
  app.post('/api/maintenance/:id/complete', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const p = z.object({ note: z.string().trim().max(1000).optional(), nextDue: z.string().date().nullable().optional() }).safeParse(req.body || {});
    const scope = branchClause(req.identity);
    const order = (await db.execute({ sql: `SELECT * FROM maintenance_orders WHERE id=? AND company_id=? AND status IN ('scheduled','in_progress')${scope.sql}`, args: [req.params.id, req.identity.companyId, ...scope.args] })).rows[0];
    if (!order) return res.status(404).json({ error: 'Open maintenance order not found.' });
    const historyId = randomUUID();
    await db.batch([
      { sql: "UPDATE maintenance_orders SET status='completed',completed_at=CURRENT_TIMESTAMP,completion_note=? WHERE id=? AND company_id=?", args: [p.data.note || '', order.id, req.identity.companyId] },
      { sql: 'INSERT INTO maintenance_history(id,company_id,maintenance_order_id,equipment_id,completed_by,note,next_due) VALUES(?,?,?,?,?,?,?)', args: [historyId, req.identity.companyId, order.id, order.equipment_id, req.identity.sub, p.data.note || '', p.data.nextDue || null] }], 'write');
    let nextOrderId = null;
    if (p.data.nextDue) {
      nextOrderId = randomUUID();
      await db.execute({ sql: 'INSERT INTO maintenance_orders(id,company_id,branch_id,equipment_id,title,note,scheduled_for,created_by) VALUES(?,?,?,?,?,?,?,?)',
        args: [nextOrderId, req.identity.companyId, order.branch_id, order.equipment_id, order.title, 'Preventive follow-up', p.data.nextDue, req.identity.sub] });
    }
    res.json({ ok: true, status: 'completed', historyId, nextOrderId });
  }));
  app.get('/api/maintenance/history', auth, wrap(async (req, res) => {
    const r = await db.execute({ sql: `SELECT h.*,e.name AS equipment_name,u.name AS completed_by_name FROM maintenance_history h JOIN equipment e ON e.id=h.equipment_id LEFT JOIN users u ON u.id=h.completed_by WHERE h.company_id=? ORDER BY h.completed_at DESC LIMIT 200`, args: [req.identity.companyId] });
    res.json({ history: r.rows });
  }));

  // ---------- auth: password reset + email verification ----------
  async function issueToken(user, kind) {
    const raw = randomBytes(32).toString('hex');
    const hash = createHash('sha256').update(raw).digest('hex');
    await db.execute({ sql: 'INSERT INTO auth_tokens(id,user_id,kind,token_hash,expires_at) VALUES(?,?,?,?,datetime(\'now\',\'+1 hour\'))', args: [randomUUID(), user.id, kind, hash] });
    // auth_tokens stores only the SHA-256 hash. The delivery queue must be
    // able to send the raw token later, so it stores it AES-256-GCM
    // encrypted (integration-crypto key) behind a marker the queue worker
    // decrypts in memory at send time — never plaintext at rest.
    const sealed = encryptSecret('auth-delivery', kind, raw);
    await db.execute({ sql: 'INSERT INTO delivery_queue(id,company_id,channel,recipient,subject,body,kind,reference_id) VALUES(?,NULL,?,?,?,?,?,?)',
      args: [randomUUID(), 'email', user.email, kind === 'password_reset' ? 'Reset your Fieldnote password' : 'Verify your Fieldnote email',
        `Use this one-hour link token to continue: [[enc:${sealed}]]`, kind, user.id] });
    return raw;
  }
  app.post('/api/auth/password-reset/request', wrap(async (req, res) => {
    const p = z.object({ email: z.string().trim().email().max(254) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Enter a valid email.' });
    const user = (await db.execute({ sql: 'SELECT id,email FROM users WHERE email=? COLLATE NOCASE', args: [p.data.email] })).rows[0];
    let token;
    if (user) token = await issueToken(user, 'password_reset');
    // Delivery is queued pending an email provider. AUTH_TOKEN_ECHO=1 is a
    // local/test-only switch so the flow can be exercised end to end.
    res.json({ ok: true, delivery: 'pending_provider', ...(process.env.AUTH_TOKEN_ECHO === '1' && token ? { token } : {}) });
  }));
  app.post('/api/auth/password-reset/confirm', wrap(async (req, res) => {
    const p = z.object({ token: z.string().min(20).max(200), password: z.string().min(10).max(128) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Use the reset token and a password of at least 10 characters.' });
    const hash = createHash('sha256').update(p.data.token).digest('hex');
    const row = (await db.execute({ sql: "SELECT id,user_id FROM auth_tokens WHERE token_hash=? AND kind='password_reset' AND used_at IS NULL AND expires_at>datetime('now')", args: [hash] })).rows[0];
    if (!row) return res.status(400).json({ error: 'This reset link is invalid or has expired.' });
    await db.batch([
      { sql: 'UPDATE users SET password_hash=?,must_change_password=0,token_version=token_version+1 WHERE id=?', args: [await hashPassword(p.data.password), row.user_id] },
      { sql: 'UPDATE auth_tokens SET used_at=CURRENT_TIMESTAMP WHERE id=?', args: [row.id] }], 'write');
    res.json({ ok: true });
  }));
  app.post('/api/auth/email-verify/request', auth, wrap(async (req, res) => {
    const user = (await db.execute({ sql: 'SELECT id,email,email_verified_at FROM users WHERE id=?', args: [req.identity.sub] })).rows[0];
    if (!user) return res.status(404).json({ error: 'User not found.' });
    if (!user.email || user.email.endsWith('@staff.fieldnote.invalid')) return res.status(400).json({ error: 'This username account has no email address. Ask your admin to reset your password.' });
    if (user.email_verified_at) return res.json({ ok: true, alreadyVerified: true });
    const token = await issueToken(user, 'email_verify');
    res.json({ ok: true, delivery: 'pending_provider', ...(process.env.AUTH_TOKEN_ECHO === '1' ? { token } : {}) });
  }));
  app.post('/api/auth/email-verify/confirm', wrap(async (req, res) => {
    const p = z.object({ token: z.string().min(20).max(200) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Use the verification token.' });
    const hash = createHash('sha256').update(p.data.token).digest('hex');
    const row = (await db.execute({ sql: "SELECT id,user_id FROM auth_tokens WHERE token_hash=? AND kind='email_verify' AND used_at IS NULL AND expires_at>datetime('now')", args: [hash] })).rows[0];
    if (!row) return res.status(400).json({ error: 'This verification link is invalid or has expired.' });
    await db.batch([
      { sql: 'UPDATE users SET email_verified_at=CURRENT_TIMESTAMP WHERE id=?', args: [row.user_id] },
      { sql: 'UPDATE auth_tokens SET used_at=CURRENT_TIMESTAMP WHERE id=?', args: [row.id] }], 'write');
    res.json({ ok: true, verified: true });
  }));
}
