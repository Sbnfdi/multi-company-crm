// Phase 2 (slow/late UI): pure helpers that keep every money surface in
// sync the moment a mutation lands, and hydrate document VAT from
// settings/bootstrap/cache instead of flashing 0% while detail loads.
// No React, no fetch — unit-tested in scripts/phase2-ui-sync-test.mjs.

const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);

// Company VAT rate from settings (bootstrap/shell cache hydrate this
// before any list paints). ZATCA rate wins when ZATCA is on.
export function settingsVatRateBps(settings) {
  if (!settings) return 1500;
  return settings.zatcaEnabled !== false
    ? num(settings.zatcaRateBps ?? 1500)
    : num(settings.taxRateBps || 0);
}

// Rate to display on a document. A stored rate (including a genuine 0)
// always wins; only a MISSING rate (list rows from older caches, POS
// unpaid rows, optimistic rows) falls back to the company rate, so the
// preview never shows VAT (0%) for a taxed invoice while detail loads.
export function docVatRateBps(doc, settings) {
  if (doc && doc.tax_rate_bps !== undefined && doc.tax_rate_bps !== null) return num(doc.tax_rate_bps);
  if (doc && doc.taxRateBps !== undefined && doc.taxRateBps !== null) return num(doc.taxRateBps);
  return settingsVatRateBps(settings);
}

// Fill missing VAT fields on a preview doc from settings + total.
// Present fields (including tax: 0) are never overwritten, so a genuine
// zero-rated invoice stays zero-rated. Provisional tax is extracted
// from the gross total (total = net + VAT in both price bases) and is
// replaced by the server detail the moment it lands.
export function hydrateDocVat(doc, settings) {
  if (!doc) return doc;
  const rateBps = docVatRateBps(doc, settings);
  const out = { ...doc, tax_rate_bps: rateBps };
  if ((doc.tax === undefined || doc.tax === null) && num(doc.total) > 0 && rateBps > 0) {
    out.tax = Math.round(num(doc.total) * rateBps / (10000 + rateBps));
    out._vatProvisional = true;
  }
  if (out.tax === undefined || out.tax === null) out.tax = 0;
  return out;
}

// Payment summary mirroring the server's paymentSummaryFrom shape.
export function paymentSummaryFor({ total = 0, paid = 0, credited = 0, status } = {}) {
  const t = num(total), p = num(paid), c = num(credited);
  const pending = status === 'void' ? 0 : Math.max(0, t - p - c);
  const pct = v => (t > 0 ? Math.min(100, Math.round(v / t * 100)) : 0);
  return {
    total: t, paidSoFar: p, credited: c, pending,
    percentPaid: pct(p), percentSettled: pct(p + c),
    statusLabel: status === 'void' ? 'void' : pending === 0 ? 'paid' : p + c > 0 ? 'partial' : 'unpaid',
  };
}

// Apply a payment/credit/void outcome to one invoice row: paid,
// credited, pending, status AND the nested paymentSummary all move
// together (the list row renders Paid from paymentSummary.paidSoFar,
// so updating only `paid` left the label stale).
export function applyInvoiceMoney(row, { paid, credited, status, pending } = {}) {
  if (!row) return row;
  const nextPaid = paid !== undefined ? num(paid) : num(row.paymentSummary?.paidSoFar ?? row.paid);
  const nextCredited = credited !== undefined ? num(credited) : num(row.paymentSummary?.credited ?? row.credited);
  const summary = paymentSummaryFor({ total: row.total, paid: nextPaid, credited: nextCredited, status: status || row.status });
  const nextStatus = status || (row.status === 'void' ? 'void' : summary.statusLabel);
  const finalSummary = paymentSummaryFor({ total: row.total, paid: nextPaid, credited: nextCredited, status: nextStatus });
  if (pending !== undefined) finalSummary.pending = num(pending);
  return {
    ...row, paid: nextPaid, credited: nextCredited,
    pending: finalSummary.pending, balance: finalSummary.pending,
    status: nextStatus, paymentSummary: finalSummary,
  };
}

export const applyInvoiceMoneyToList = (list, id, patch) =>
  (Array.isArray(list) ? list : []).map(row => (row.id === id ? applyInvoiceMoney(row, patch) : row));

// Overview totals move with the mutation, not on the next revalidation:
// pending-to-collect, paid, collections today and the unpaid count.
export function adjustOverviewMoney(overview, { paidDelta = 0, pendingDelta = 0, invoicedDelta = 0, creditedDelta = 0, unpaidDelta = 0, collectionsDelta = 0 } = {}) {
  if (!overview) return overview;
  const totals = overview.invoiceTotals || {};
  return {
    ...overview,
    unpaidInvoices: Math.max(0, num(overview.unpaidInvoices) + unpaidDelta),
    invoiceTotals: {
      ...totals,
      invoiced: Math.max(0, num(totals.invoiced) + invoicedDelta),
      paid: Math.max(0, num(totals.paid) + paidDelta),
      credited: Math.max(0, num(totals.credited) + creditedDelta),
      pending: Math.max(0, num(totals.pending) + pendingDelta),
      collectionsToday: Math.max(0, num(totals.collectionsToday) + collectionsDelta),
    },
  };
}

// Normalize a create-response document (camelCase) into the list-row
// shape (snake_case + paymentSummary) so the reconciled row paints
// correct VAT/paid/pending immediately instead of waiting for reload.
export function normalizeDocRow(entity, prevRow = {}) {
  if (!entity) return prevRow;
  const row = {
    ...prevRow, ...entity,
    subtotal: entity.subtotal ?? prevRow.subtotal,
    discount: entity.discount ?? prevRow.discount,
    delivery_charges: entity.deliveryCharges ?? entity.delivery_charges ?? prevRow.delivery_charges,
    tax: entity.tax ?? prevRow.tax,
    tax_rate_bps: entity.taxRateBps ?? entity.tax_rate_bps ?? prevRow.tax_rate_bps,
    total: entity.total ?? prevRow.total,
    contact_name: entity.contactName ?? entity.contact_name ?? prevRow.contact_name,
    created_at: entity.createdAt ?? entity.created_at ?? prevRow.created_at,
    due_date: entity.dueDate ?? entity.due_date ?? prevRow.due_date,
  };
  const paid = entity.paid ?? prevRow.paid ?? 0;
  return applyInvoiceMoney(row, { paid, credited: entity.credited ?? prevRow.credited ?? 0, status: entity.status || prevRow.status });
}
