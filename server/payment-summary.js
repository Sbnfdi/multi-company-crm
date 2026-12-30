// Phase M1: Paid / Pending is always derived from the money records
// (payments - POS refunds, applied credit notes), never trusted from the
// denormalized invoices.paid / invoices.credited columns, so the section
// cannot drift from what was actually received.
import { db } from './db.js';

export const paidDerivedSql = (alias = 'i') =>
  `((SELECT COALESCE(SUM(amount),0) FROM payments WHERE invoice_id=${alias}.id AND company_id=${alias}.company_id)
    - (SELECT COALESCE(SUM(amount),0) FROM pos_refunds WHERE invoice_id=${alias}.id AND company_id=${alias}.company_id))`;

export const creditedDerivedSql = (alias = 'i') =>
  `(SELECT COALESCE(SUM(amount),0) FROM credit_notes WHERE invoice_id=${alias}.id AND company_id=${alias}.company_id AND status='applied')`;

export const pendingDerivedSql = (alias = 'i') =>
  `(${alias}.total - ${paidDerivedSql(alias)} - ${creditedDerivedSql(alias)})`;

// Row must carry total + paid + credited (derived via the SQL above).
export function paymentSummaryFrom(row) {
  // Money is integer cents; round every input to whole cents so a legacy
  // float amount (e.g. 6498.00033) can never surface as 64.9800033 or
  // leave a phantom fraction-of-a-cent pending balance.
  const total = Math.round(Number(row?.total || 0));
  const paidSoFar = Math.round(Number(row?.paid_derived ?? row?.paid ?? 0));
  const credited = Math.round(Number(row?.credited_derived ?? row?.credited ?? 0));
  // Phase 1 money P0: a void invoice has NO collectable balance, ever.
  // Pending was total-paid-credited even for void rows, so POS/invoice
  // screens showed "Pending 75 · Collect" on voided invoices (audit P0-T1).
  const pending = row?.status === 'void' ? 0 : Math.max(0, total - paidSoFar - credited);
  const status = row?.status === 'void' ? 'void'
    : pending <= 0 ? 'paid' : paidSoFar > 0 ? 'partial' : 'unpaid';
  return {
    total, paidSoFar, credited, pending, balance: pending,
    // Never show 100% while money is still pending (0.02 pending read as
    // "100% settled" in the 2026-12-29 live test).
    percentPaid: total > 0 ? Math.min(pending > 0 ? 99 : 100, Math.max(0, Math.round(paidSoFar / total * 100))) : 100,
    percentSettled: total > 0 ? Math.min(pending > 0 ? 99 : 100, Math.max(0, Math.round((paidSoFar + credited) / total * 100))) : 100,
    status,
    statusLabel: status === 'paid' ? 'Paid in full' : status === 'partial' ? 'Partially paid' : status === 'void' ? 'Void' : 'Unpaid',
  };
}

// Normalize a list/detail row: derived paid/credited, pending + summary,
// and a status that matches the money (void is preserved).
export function withPaymentSummary(row) {
  if (!row) return row;
  const summary = paymentSummaryFrom(row);
  return {
    ...row,
    paid: summary.paidSoFar,
    credited: summary.credited,
    pending: summary.pending,
    balance: summary.pending,
    paymentSummary: summary,
    status: summary.status,
  };
}

export const withPaymentSummaries = rows => (rows || []).map(withPaymentSummary);

// Full money history for one invoice, oldest first, with the pending
// balance after each entry. Payments reduce pending, refunds increase it
// (money handed back), applied credit notes reduce it without cash.
export async function invoicePaymentHistory(companyId, invoice) {
  const total = Number(invoice.total || 0);
  const [payments, refunds, credits] = await Promise.all([
    db.execute({
      sql: `SELECT p.id,p.amount,p.method,p.reference,p.note,p.payment_date,p.created_at,u.name AS received_by_name
        FROM payments p LEFT JOIN users u ON u.id=p.received_by
        WHERE p.company_id=? AND p.invoice_id=? ORDER BY COALESCE(p.payment_date,substr(p.created_at,1,10)),p.created_at,p.rowid`,
      args: [companyId, invoice.id],
    }),
    db.execute({
      sql: `SELECT r.id,r.amount,r.method,r.reason,r.created_at,u.name AS received_by_name
        FROM pos_refunds r LEFT JOIN users u ON u.id=r.created_by
        WHERE r.company_id=? AND r.invoice_id=? ORDER BY r.created_at,r.rowid`,
      args: [companyId, invoice.id],
    }),
    db.execute({
      sql: `SELECT c.id,c.number,c.amount,c.reason,c.applied_at,c.created_at,u.name AS received_by_name
        FROM credit_notes c LEFT JOIN users u ON u.id=c.created_by
        WHERE c.company_id=? AND c.invoice_id=? AND c.status='applied'
        ORDER BY COALESCE(c.applied_at,c.created_at),c.rowid`,
      args: [companyId, invoice.id],
    }),
  ]);
  const cleanRef = ref => (ref && !String(ref).startsWith('idem:') ? ref : '');
  const entries = [
    ...payments.rows.map(p => ({
      id: p.id, type: 'payment', label: 'Payment received',
      amount: Number(p.amount), signedAmount: Number(p.amount),
      method: p.method, reference: cleanRef(p.reference), note: p.note || '',
      receivedBy: p.received_by_name || '', date: p.payment_date || String(p.created_at || '').slice(0, 10),
      createdAt: p.created_at,
    })),
    ...refunds.rows.map(r => ({
      id: r.id, type: 'refund', label: 'Refund given back',
      amount: Number(r.amount), signedAmount: -Number(r.amount),
      method: r.method, reference: '', note: r.reason || '',
      receivedBy: r.received_by_name || '', date: String(r.created_at || '').slice(0, 10),
      createdAt: r.created_at,
    })),
    ...credits.rows.map(c => ({
      id: c.id, type: 'credit_note', label: `Credit note ${c.number}`,
      amount: Number(c.amount), signedAmount: Number(c.amount),
      method: 'credit', reference: c.number, note: c.reason || '',
      receivedBy: c.received_by_name || '',
      date: String(c.applied_at || c.created_at || '').slice(0, 10),
      createdAt: c.applied_at || c.created_at,
    })),
  ].sort((a, b) => String(a.createdAt || a.date).localeCompare(String(b.createdAt || b.date)));
  let pending = total;
  for (const e of entries) {
    pending = Math.max(0, pending - e.signedAmount);
    e.pendingAfter = pending;
  }
  return entries;
}

export async function invoiceSummaryAndHistory(companyId, invoiceRow) {
  const row = withPaymentSummary(invoiceRow);
  const paymentHistory = await invoicePaymentHistory(companyId, row);
  return { ...row, paymentHistory };
}
