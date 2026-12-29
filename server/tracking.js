// Phase Q2: serial + batch/expiry stock tracking.
//
// A product carries tracking_mode 'none' | 'serial' | 'batch' (default
// 'none', so every existing product and flow is unchanged). Tracked stock
// is a sub-ledger under the existing append-only stock_movements ledger:
//   stock_serials     one row per serial number, unique per company,
//                     status in_stock -> sold -> in_stock (return) / removed
//   stock_batches     one row per (product, warehouse, batch code, expiry),
//                     quantity_received / quantity_remaining
//   stock_allocations every consumption/restock of a serial or batch,
//                     linked to its invoice/source, so returns restock the
//                     exact serial/batch that was sold.
// Sales of serial products must name the exact serials; batch sales consume
// FEFO (earliest expiry first) unless the caller overrides with explicit
// batch allocations. Expired batches are blocked from sale by default
// (company setting expiredStockBlocked, default on); write-off adjustments
// and transfers may still move expired stock so it can be disposed of.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from './db.js';

export const TRACKING_MODES = ['none', 'serial', 'batch'];
export const trackingModeOf = product => TRACKING_MODES.includes(product?.tracking_mode) ? product.tracking_mode : 'none';
const err = (status, message) => Object.assign(new Error(message), { status });
export const todayStr = () => new Date().toISOString().slice(0, 10);
export function daysUntil(dateStr, asOf = todayStr()) {
  return Math.round((new Date(`${dateStr}T00:00:00Z`) - new Date(`${asOf}T00:00:00Z`)) / 86400000);
}
const EPS = 1e-9;
const isIntQty = q => Math.abs(Number(q) - Math.round(Number(q))) < EPS;

// Accept an array, or a pasted string (one per line / comma / space separated,
// as scanners and spreadsheets produce). Returns trimmed display values.
export function normalizeSerials(input) {
  if (input === undefined || input === null || input === '') return [];
  const raw = Array.isArray(input) ? input : String(input).split(/[\n\r,;]+/);
  const out = [], seen = new Set();
  for (const part of raw) {
    const value = String(part ?? '').trim();
    if (!value) continue;
    if (value.length > 120) throw err(400, `Serial number "${value.slice(0, 40)}…" is too long (max 120 characters).`);
    const key = value.toUpperCase();
    if (seen.has(key)) throw err(400, `Serial number ${value} is listed twice. Each serial can only be used once.`);
    seen.add(key); out.push(value);
  }
  if (out.length > 1000) throw err(400, 'Too many serial numbers in one entry (max 1000). Split it into smaller receipts.');
  return out;
}
export const serialKey = s => String(s).trim().toUpperCase();

export const serialNumbersSchema = z.union([
  z.array(z.string().trim().min(1).max(120)).max(1000),
  z.string().max(60000),
]).optional();
export const batchAllocationsSchema = z.array(z.object({
  batchId: z.string().uuid().optional(),
  batchCode: z.string().trim().min(1).max(80).optional(),
  quantity: z.number().positive().max(100000000),
}).refine(d => d.batchId || d.batchCode, { message: 'Choose a batch.' })).max(100).optional();
// Tracking fields a receive-style request may carry.
export const receiveTrackingFields = {
  serialNumbers: serialNumbersSchema,
  batchCode: z.string().trim().min(1).max(80).optional(),
  expiryDate: z.string().date().optional(),
};

// ---------- receiving (opening stock / PO receipt / adjust restock) ----------
// Validates tracking input for `quantity` incoming units of `product` and
// returns a plan; receiveTrackingOps turns the plan into batch ops that run
// in the same DB batch as the stock movement, so they land atomically.
export async function planReceiveTracking(companyId, product, quantity, input = {}) {
  const mode = trackingModeOf(product);
  const serials = normalizeSerials(input.serialNumbers);
  const batchCode = String(input.batchCode || '').trim();
  const expiryDate = input.expiryDate || null;
  if (mode === 'none') {
    if (serials.length || batchCode || expiryDate)
      throw err(400, `${product.name} is not serial/batch tracked, so serial numbers and batch details cannot be recorded for it. Set its tracking mode first (Inventory → product → Tracking).`);
    return { mode, serials: [], batch: null, existingRemoved: new Map() };
  }
  if (mode === 'serial') {
    if (batchCode || expiryDate) throw err(400, `${product.name} is serial-tracked; record serial numbers, not a batch.`);
    if (!isIntQty(quantity)) throw err(400, `${product.name} is serial-tracked, so the quantity must be a whole number of units.`);
    if (serials.length !== Math.round(quantity))
      throw err(400, `${product.name} is serial-tracked: enter exactly ${Math.round(quantity)} serial number(s) for this receipt (got ${serials.length}). One serial per unit.`);
    const existingRemoved = new Map();
    if (serials.length) {
      const rows = (await db.execute({
        sql: `SELECT s.id,s.serial_number,s.serial_key,s.status,s.product_id,p.name AS product_name
              FROM stock_serials s JOIN products p ON p.id=s.product_id
              WHERE s.company_id=? AND s.serial_key IN (${serials.map(() => '?').join(',')})`,
        args: [companyId, ...serials.map(serialKey)],
      })).rows;
      for (const row of rows) {
        if (row.status !== 'removed')
          throw err(409, `Serial number ${row.serial_number} already exists in this workspace (${row.product_name}, ${row.status === 'sold' ? 'sold' : 'in stock'}). Serial numbers must be unique per company.`);
        if (row.product_id !== product.id)
          throw err(409, `Serial number ${row.serial_number} was previously used for ${row.product_name} and cannot be reused for ${product.name}.`);
        existingRemoved.set(row.serial_key, row);
      }
    }
    return { mode, serials, batch: null, existingRemoved };
  }
  // batch mode
  if (serials.length) throw err(400, `${product.name} is batch-tracked; record a batch/lot code and expiry date, not serial numbers.`);
  if (!batchCode) throw err(400, `${product.name} is batch-tracked: enter the batch/lot code for this receipt.`);
  if (!expiryDate) throw err(400, `${product.name} is batch-tracked: enter the expiry date for batch ${batchCode}.`);
  return { mode, serials: [], batch: { batchCode, expiryDate }, existingRemoved: new Map() };
}

export function receiveTrackingOps(identity, product, warehouse, quantity, plan) {
  if (!plan || plan.mode === 'none' || !(quantity > 0)) return [];
  if (plan.mode === 'batch') {
    return [{ sql: `INSERT INTO stock_batches(id,company_id,product_id,warehouse_id,branch_id,batch_code,expiry_date,quantity_received,quantity_remaining,created_by)
        VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(company_id,product_id,warehouse_id,batch_code,expiry_date)
        DO UPDATE SET quantity_received=quantity_received+excluded.quantity_received,
                      quantity_remaining=quantity_remaining+excluded.quantity_remaining,
                      branch_id=excluded.branch_id, updated_at=CURRENT_TIMESTAMP`,
      args: [randomUUID(), identity.companyId, product.id, warehouse.id, warehouse.branch_id ?? null,
        plan.batch.batchCode, plan.batch.expiryDate, quantity, quantity, identity.sub] }];
  }
  return plan.serials.map(serial => {
    const removed = plan.existingRemoved?.get(serialKey(serial));
    if (removed) return { sql: `UPDATE stock_serials SET status='in_stock',warehouse_id=?,branch_id=?,invoice_id=NULL,contact_id=NULL,sold_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='removed'`,
      args: [warehouse.id, warehouse.branch_id ?? null, removed.id, identity.companyId] };
    return { sql: `INSERT INTO stock_serials(id,company_id,product_id,warehouse_id,branch_id,serial_number,serial_key,status,created_by) VALUES(?,?,?,?,?,?,?,'in_stock',?)`,
      args: [randomUUID(), identity.companyId, product.id, warehouse.id, warehouse.branch_id ?? null, serial, serialKey(serial), identity.sub] };
  });
}

export function receiveSummary(plan, quantity) {
  if (!plan || plan.mode === 'none') return null;
  return plan.mode === 'serial'
    ? { mode: 'serial', serialNumbers: plan.serials }
    : { mode: 'batch', batchCode: plan.batch.batchCode, expiryDate: plan.batch.expiryDate, quantity };
}

// ---------- consumption (sale / adjustment out / transfer / etc.) ----------
// purpose: 'sale' (serials must be named, expired blocked when configured),
// 'adjustment'/'transfer' (expired may move for write-off/relocation,
// serials auto-picked oldest-first when not named and reported back),
// 'other' (reservation fulfil, exchange, manufacturing: sale-like rules but
// serials may be auto-picked because those screens have no picker).
export async function planConsumption(companyId, warehouse, product, quantity, input = {}, { purpose = 'sale', expiredBlocked = true, asOf = todayStr() } = {}) {
  const mode = trackingModeOf(product);
  const serials = normalizeSerials(input.serialNumbers);
  const allocations = input.batchAllocations || [];
  if (mode === 'none') {
    if (serials.length || allocations.length)
      throw err(400, `${product.name} is not serial/batch tracked, so serial numbers and batch choices cannot be recorded for it.`);
    return { mode, serialRows: [], batchTakes: [] };
  }
  if (mode === 'serial') {
    if (allocations.length) throw err(400, `${product.name} is serial-tracked; choose serial numbers, not batches.`);
    if (!isIntQty(quantity)) throw err(400, `${product.name} is serial-tracked, so the quantity must be a whole number of units.`);
    const qty = Math.round(quantity);
    if (purpose === 'sale' && serials.length !== qty)
      throw err(400, `${product.name} is serial-tracked: choose exactly ${qty} serial number(s) to sell (got ${serials.length}). Scan or pick them from the serial list.`);
    if (serials.length && serials.length !== qty)
      throw err(400, `Choose exactly ${qty} serial number(s) for ${product.name} (got ${serials.length}).`);
    let rows;
    if (serials.length) {
      rows = (await db.execute({
        sql: `SELECT s.*,p.name AS product_name,w.name AS warehouse_name FROM stock_serials s
              JOIN products p ON p.id=s.product_id LEFT JOIN warehouses w ON w.id=s.warehouse_id
              WHERE s.company_id=? AND s.serial_key IN (${serials.map(() => '?').join(',')})`,
        args: [companyId, ...serials.map(serialKey)],
      })).rows;
      const byKey = new Map(rows.map(r => [r.serial_key, r]));
      for (const serial of serials) {
        const row = byKey.get(serialKey(serial));
        if (!row) throw err(400, `Serial number ${serial} was not found in this workspace. Check the number or receive it into stock first.`);
        if (row.product_id !== product.id) throw err(400, `Serial number ${serial} belongs to ${row.product_name}, not ${product.name}.`);
        if (row.status === 'sold') throw err(409, `Serial number ${serial} has already been sold and cannot be sold again.`);
        if (row.status !== 'in_stock') throw err(409, `Serial number ${serial} is not in stock (status: ${row.status}).`);
        if (row.warehouse_id !== warehouse.id)
          throw err(409, `Serial number ${serial} is in ${row.warehouse_name || 'another warehouse'}, not ${warehouse.name}. Transfer it first or sell from that warehouse.`);
      }
      rows = serials.map(s => byKey.get(serialKey(s)));
    } else {
      rows = (await db.execute({
        sql: `SELECT * FROM stock_serials WHERE company_id=? AND product_id=? AND warehouse_id=? AND status='in_stock' ORDER BY created_at,rowid LIMIT ?`,
        args: [companyId, product.id, warehouse.id, qty],
      })).rows;
      if (rows.length < qty)
        throw err(409, `Not enough serial-tracked units of ${product.name} in ${warehouse.name}: ${rows.length} serial(s) in stock, ${qty} requested.`);
    }
    return { mode, serialRows: rows, batchTakes: [] };
  }
  // batch mode
  if (serials.length) throw err(400, `${product.name} is batch-tracked; choose batches, not serial numbers.`);
  const blockExpired = expiredBlocked && purpose !== 'adjustment' && purpose !== 'transfer';
  const batches = (await db.execute({
    sql: `SELECT * FROM stock_batches WHERE company_id=? AND product_id=? AND warehouse_id=? AND quantity_remaining>0
          ORDER BY expiry_date,created_at,rowid`,
    args: [companyId, product.id, warehouse.id],
  })).rows;
  const expired = b => b.expiry_date < asOf;
  let takes = [];
  if (allocations.length) {
    const wanted = new Map();
    for (const a of allocations) {
      const batch = a.batchId
        ? batches.find(b => b.id === a.batchId)
        : batches.find(b => b.batch_code === a.batchCode);
      if (!batch) throw err(400, `Batch ${a.batchCode || a.batchId} of ${product.name} was not found with stock in ${warehouse.name}.`);
      wanted.set(batch.id, (wanted.get(batch.id) || 0) + Number(a.quantity));
    }
    const total = [...wanted.values()].reduce((n, q) => n + q, 0);
    if (Math.abs(total - quantity) > 1e-6)
      throw err(400, `Batch quantities for ${product.name} add up to ${total}, but ${quantity} is being sold. Make them match.`);
    for (const [batchId, qty] of wanted) {
      const batch = batches.find(b => b.id === batchId);
      if (qty > Number(batch.quantity_remaining) + EPS)
        throw err(409, `Batch ${batch.batch_code} of ${product.name} has only ${Number(batch.quantity_remaining)} left in ${warehouse.name}; ${qty} requested from it.`);
      if (blockExpired && expired(batch))
        throw err(409, `Batch ${batch.batch_code} of ${product.name} expired on ${batch.expiry_date} and cannot be sold. Choose another batch, or turn off "Block expired stock" in Settings.`);
      takes.push({ batch, quantity: qty });
    }
    takes.sort((x, y) => x.batch.expiry_date.localeCompare(y.batch.expiry_date));
  } else {
    // FEFO: earliest expiry first.
    let remaining = quantity;
    for (const batch of batches) {
      if (remaining <= EPS) break;
      if (blockExpired && expired(batch)) continue;
      const take = Math.min(remaining, Number(batch.quantity_remaining));
      if (take > EPS) { takes.push({ batch, quantity: take }); remaining -= take; }
    }
    if (remaining > EPS) {
      const totalOnHand = batches.reduce((n, b) => n + Number(b.quantity_remaining), 0);
      const expiredQty = batches.filter(expired).reduce((n, b) => n + Number(b.quantity_remaining), 0);
      if (blockExpired && expiredQty > EPS && totalOnHand + EPS >= quantity)
        throw err(409, `${product.name}: only ${quantity - remaining} unit(s) are sellable in ${warehouse.name}; ${expiredQty} unit(s) are in expired batch(es) (${batches.filter(expired).map(b => `${b.batch_code} expired ${b.expiry_date}`).join(', ')}) and expired stock is blocked from sale. Adjust the expired stock out, or turn off "Block expired stock" in Settings.`);
      throw err(409, `Not enough batch-tracked stock of ${product.name} in ${warehouse.name}: ${totalOnHand} unit(s) across ${batches.length} batch(es), ${quantity} requested.`);
    }
  }
  return { mode, serialRows: [], batchTakes: takes };
}

// Ops that apply a consumption plan. kind: 'sale' | 'adjustment_out' |
// 'transfer_out' | 'reservation' | 'exchange' | 'manufacturing'.
export function consumptionOps(identity, product, warehouse, plan, { kind = 'sale', sourceType = null, sourceId = null, invoiceId = null, contactId = null } = {}) {
  if (!plan || plan.mode === 'none') return [];
  const ops = [];
  if (plan.mode === 'serial') {
    const nextStatus = kind === 'sale' || kind === 'exchange' || kind === 'reservation' ? 'sold' : 'removed';
    for (const row of plan.serialRows) {
      ops.push({ sql: `UPDATE stock_serials SET status=?,invoice_id=?,contact_id=?,sold_at=CASE WHEN ?='sold' THEN CURRENT_TIMESTAMP ELSE sold_at END,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='in_stock'`,
        args: [nextStatus, nextStatus === 'sold' ? invoiceId : null, nextStatus === 'sold' ? contactId : null, nextStatus, row.id, identity.companyId] });
      ops.push({ sql: `INSERT INTO stock_allocations(id,company_id,product_id,warehouse_id,branch_id,serial_id,quantity,kind,source_type,source_id,invoice_id,created_by) VALUES(?,?,?,?,?,?,1,?,?,?,?,?)`,
        args: [randomUUID(), identity.companyId, product.id, warehouse.id, warehouse.branch_id ?? null, row.id, kind, sourceType, sourceId, invoiceId, identity.sub] });
    }
  } else {
    for (const { batch, quantity } of plan.batchTakes) {
      ops.push({ sql: `UPDATE stock_batches SET quantity_remaining=quantity_remaining-?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND quantity_remaining+0.000000001>=?`,
        args: [quantity, batch.id, identity.companyId, quantity] });
      ops.push({ sql: `INSERT INTO stock_allocations(id,company_id,product_id,warehouse_id,branch_id,batch_id,quantity,kind,source_type,source_id,invoice_id,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [randomUUID(), identity.companyId, product.id, warehouse.id, warehouse.branch_id ?? null, batch.id, quantity, kind, sourceType, sourceId, invoiceId, identity.sub] });
    }
  }
  return ops;
}

export function consumptionSummary(plan) {
  if (!plan || plan.mode === 'none') return null;
  return plan.mode === 'serial'
    ? { mode: 'serial', serialNumbers: plan.serialRows.map(r => r.serial_number) }
    : { mode: 'batch', batches: plan.batchTakes.map(({ batch, quantity }) => ({ batchId: batch.id, batchCode: batch.batch_code, expiryDate: batch.expiry_date, quantity })) };
}

// Transfer: move the consumed serials/batches into the destination warehouse.
export function transferTrackingOps(identity, product, fromWarehouse, toWarehouse, plan, reference) {
  if (!plan || plan.mode === 'none') return [];
  const ops = consumptionOps(identity, product, fromWarehouse, plan, { kind: 'transfer_out', sourceType: 'transfer', sourceId: reference });
  // consumptionOps marks serials 'removed'; a transfer keeps them in stock
  // at the destination instead, so replace those status updates.
  if (plan.mode === 'serial') {
    const fixed = [];
    let i = 0;
    for (const op of ops) {
      if (op.sql.startsWith('UPDATE stock_serials')) {
        const row = plan.serialRows[i++];
        fixed.push({ sql: `UPDATE stock_serials SET warehouse_id=?,branch_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='in_stock'`,
          args: [toWarehouse.id, toWarehouse.branch_id ?? null, row.id, identity.companyId] });
      } else fixed.push(op);
    }
    return fixed;
  }
  for (const { batch, quantity } of plan.batchTakes) {
    ops.push({ sql: `INSERT INTO stock_batches(id,company_id,product_id,warehouse_id,branch_id,batch_code,expiry_date,quantity_received,quantity_remaining,created_by)
        VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(company_id,product_id,warehouse_id,batch_code,expiry_date)
        DO UPDATE SET quantity_received=quantity_received+excluded.quantity_received,
                      quantity_remaining=quantity_remaining+excluded.quantity_remaining,
                      branch_id=excluded.branch_id, updated_at=CURRENT_TIMESTAMP`,
      args: [randomUUID(), identity.companyId, product.id, toWarehouse.id, toWarehouse.branch_id ?? null,
        batch.batch_code, batch.expiry_date, quantity, quantity, identity.sub] });
    ops.push({ sql: `INSERT INTO stock_allocations(id,company_id,product_id,warehouse_id,branch_id,batch_id,quantity,kind,source_type,source_id,created_by)
        SELECT ?,company_id,product_id,?,?,id,?,'transfer_in','transfer',?,? FROM stock_batches
        WHERE company_id=? AND product_id=? AND warehouse_id=? AND batch_code=? AND expiry_date=?`,
      args: [randomUUID(), toWarehouse.id, toWarehouse.branch_id ?? null, quantity, reference, identity.sub,
        identity.companyId, product.id, toWarehouse.id, batch.batch_code, batch.expiry_date] });
  }
  return ops;
}

// ---------- returns / credit restock ----------
// Restock `quantity` of a tracked product that was sold on `invoiceId`,
// reversing the exact sale allocations (specific serials when named).
export async function planRestockFromInvoice(companyId, invoiceId, product, quantity, input = {}) {
  const mode = trackingModeOf(product);
  const serials = normalizeSerials(input.serialNumbers);
  if (mode === 'none') {
    if (serials.length || (input.batchAllocations || []).length)
      throw err(400, `${product.name} is not serial/batch tracked, so serial numbers and batch choices cannot be recorded for it.`);
    return { mode, serialTakes: [], batchTakes: [] };
  }
  const allocs = (await db.execute({
    sql: `SELECT a.*,s.serial_number,s.serial_key,s.status AS serial_status,
                 b.batch_code,b.expiry_date,b.warehouse_id AS batch_warehouse_id
          FROM stock_allocations a
          LEFT JOIN stock_serials s ON s.id=a.serial_id
          LEFT JOIN stock_batches b ON b.id=a.batch_id
          WHERE a.company_id=? AND a.invoice_id=? AND a.product_id=? AND a.kind IN ('sale','exchange','reservation')
            AND a.quantity-a.returned_quantity>0.000000001
          ORDER BY a.created_at,a.rowid`,
    args: [companyId, invoiceId, product.id],
  })).rows;
  if (mode === 'serial') {
    if (!isIntQty(quantity)) throw err(400, `${product.name} is serial-tracked, so the return quantity must be a whole number of units.`);
    const qty = Math.round(quantity);
    let chosen;
    if (serials.length) {
      if (serials.length !== qty)
        throw err(400, `Choose exactly ${qty} serial number(s) being returned for ${product.name} (got ${serials.length}).`);
      const byKey = new Map(allocs.filter(a => a.serial_key).map(a => [a.serial_key, a]));
      chosen = serials.map(serial => {
        const alloc = byKey.get(serialKey(serial));
        if (!alloc) throw err(400, `Serial number ${serial} was not sold on this invoice (or was already returned), so it cannot be restocked against it.`);
        return alloc;
      });
    } else {
      chosen = allocs.filter(a => a.serial_id).slice(0, qty);
      if (chosen.length < qty)
        throw err(409, `Only ${chosen.length} serial-tracked unit(s) of ${product.name} from this invoice can still be returned; ${qty} requested.`);
    }
    return { mode, serialTakes: chosen.map(a => ({ allocation: a, serialId: a.serial_id, serialNumber: a.serial_number })), batchTakes: [] };
  }
  // batch: return into the original batches, earliest allocation first
  // (explicit batchAllocations override which batches come back).
  const wanted = input.batchAllocations || [];
  const takes = [];
  if (wanted.length) {
    let total = 0;
    for (const w of wanted) {
      let remaining = Number(w.quantity); total += remaining;
      const matching = allocs.filter(a => a.batch_id && (w.batchId ? a.batch_id === w.batchId : a.batch_code === w.batchCode));
      for (const alloc of matching) {
        if (remaining <= EPS) break;
        const take = Math.min(remaining, Number(alloc.quantity) - Number(alloc.returned_quantity));
        if (take > EPS) { takes.push({ allocation: alloc, batchId: alloc.batch_id, batchCode: alloc.batch_code, expiryDate: alloc.expiry_date, quantity: take }); remaining -= take; }
      }
      if (remaining > EPS)
        throw err(409, `Batch ${w.batchCode || w.batchId} of ${product.name} does not have ${w.quantity} returnable unit(s) on this invoice.`);
    }
    if (Math.abs(total - quantity) > 1e-6)
      throw err(400, `Batch return quantities for ${product.name} add up to ${total}, but ${quantity} is being returned.`);
  } else {
    let remaining = quantity;
    for (const alloc of allocs) {
      if (remaining <= EPS) break;
      if (!alloc.batch_id) continue;
      const take = Math.min(remaining, Number(alloc.quantity) - Number(alloc.returned_quantity));
      if (take > EPS) { takes.push({ allocation: alloc, batchId: alloc.batch_id, batchCode: alloc.batch_code, expiryDate: alloc.expiry_date, quantity: take }); remaining -= take; }
    }
    if (remaining > EPS)
      throw err(409, `Only ${quantity - remaining} batch-tracked unit(s) of ${product.name} from this invoice can still be returned; ${quantity} requested.`);
  }
  return { mode, serialTakes: [], batchTakes: takes };
}

export function restockOps(identity, product, warehouse, plan, { sourceType, sourceId, invoiceId = null } = {}) {
  if (!plan || plan.mode === 'none') return [];
  const ops = [];
  for (const take of plan.serialTakes || []) {
    ops.push({ sql: `UPDATE stock_serials SET status='in_stock',warehouse_id=?,branch_id=?,invoice_id=NULL,contact_id=NULL,sold_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='sold'`,
      args: [warehouse.id, warehouse.branch_id ?? null, take.serialId, identity.companyId] });
    if (take.allocation) ops.push({ sql: `UPDATE stock_allocations SET returned_quantity=returned_quantity+1 WHERE id=? AND company_id=?`, args: [take.allocation.id, identity.companyId] });
    ops.push({ sql: `INSERT INTO stock_allocations(id,company_id,product_id,warehouse_id,branch_id,serial_id,quantity,kind,source_type,source_id,invoice_id,created_by) VALUES(?,?,?,?,?,?,1,'restock',?,?,?,?)`,
      args: [randomUUID(), identity.companyId, product.id, warehouse.id, warehouse.branch_id ?? null, take.serialId, sourceType, sourceId, invoiceId, identity.sub] });
  }
  for (const take of plan.batchTakes || []) {
    if (take.batchId) {
      ops.push({ sql: `UPDATE stock_batches SET quantity_remaining=quantity_remaining+?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`,
        args: [take.quantity, take.batchId, identity.companyId] });
    } else {
      // Standalone return into a (possibly new) batch code + expiry.
      ops.push({ sql: `INSERT INTO stock_batches(id,company_id,product_id,warehouse_id,branch_id,batch_code,expiry_date,quantity_received,quantity_remaining,created_by)
          VALUES(?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(company_id,product_id,warehouse_id,batch_code,expiry_date)
          DO UPDATE SET quantity_received=quantity_received+excluded.quantity_received,
                        quantity_remaining=quantity_remaining+excluded.quantity_remaining,
                        branch_id=excluded.branch_id, updated_at=CURRENT_TIMESTAMP`,
        args: [randomUUID(), identity.companyId, product.id, warehouse.id, warehouse.branch_id ?? null,
          take.batchCode, take.expiryDate, take.quantity, take.quantity, identity.sub] });
    }
    if (take.allocation) ops.push({ sql: `UPDATE stock_allocations SET returned_quantity=returned_quantity+? WHERE id=? AND company_id=?`, args: [take.quantity, take.allocation.id, identity.companyId] });
    if (take.batchId) ops.push({ sql: `INSERT INTO stock_allocations(id,company_id,product_id,warehouse_id,branch_id,batch_id,quantity,kind,source_type,source_id,invoice_id,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [randomUUID(), identity.companyId, product.id, warehouse.id, warehouse.branch_id ?? null, take.batchId, take.quantity, 'restock', sourceType, sourceId, invoiceId, identity.sub] });
  }
  return ops;
}

export function restockSummary(plan) {
  if (!plan || plan.mode === 'none') return null;
  return plan.mode === 'serial'
    ? { mode: 'serial', serialNumbers: (plan.serialTakes || []).map(t => t.serialNumber) }
    : { mode: 'batch', batches: (plan.batchTakes || []).map(t => ({ batchId: t.batchId || null, batchCode: t.batchCode, expiryDate: t.expiryDate, quantity: t.quantity })) };
}

// Standalone customer return (no invoice): serials must currently be sold;
// batch returns name the batch code + expiry (or an existing batch id).
export async function planStandaloneReturn(companyId, warehouse, product, quantity, input = {}) {
  const mode = trackingModeOf(product);
  const serials = normalizeSerials(input.serialNumbers);
  if (mode === 'none') {
    if (serials.length || input.batchCode || input.expiryDate || input.batchId)
      throw err(400, `${product.name} is not serial/batch tracked, so serial numbers and batch details cannot be recorded for it.`);
    return { mode, serialTakes: [], batchTakes: [] };
  }
  if (mode === 'serial') {
    if (!isIntQty(quantity)) throw err(400, `${product.name} is serial-tracked, so the return quantity must be a whole number of units.`);
    if (serials.length !== Math.round(quantity))
      throw err(400, `${product.name} is serial-tracked: enter exactly ${Math.round(quantity)} serial number(s) being returned (got ${serials.length}).`);
    const rows = (await db.execute({
      sql: `SELECT s.*,p.name AS product_name FROM stock_serials s JOIN products p ON p.id=s.product_id
            WHERE s.company_id=? AND s.serial_key IN (${serials.map(() => '?').join(',')})`,
      args: [companyId, ...serials.map(serialKey)],
    })).rows;
    const byKey = new Map(rows.map(r => [r.serial_key, r]));
    const takes = [];
    for (const serial of serials) {
      const row = byKey.get(serialKey(serial));
      if (!row) throw err(400, `Serial number ${serial} was not found in this workspace.`);
      if (row.product_id !== product.id) throw err(400, `Serial number ${serial} belongs to ${row.product_name}, not ${product.name}.`);
      if (row.status !== 'sold') throw err(409, `Serial number ${serial} is ${row.status === 'in_stock' ? 'already in stock' : 'not sold'} and cannot be returned.`);
      const alloc = (await db.execute({
        sql: `SELECT * FROM stock_allocations WHERE company_id=? AND serial_id=? AND kind IN ('sale','exchange','reservation')
              AND quantity-returned_quantity>0.000000001 ORDER BY created_at DESC,rowid DESC LIMIT 1`,
        args: [companyId, row.id],
      })).rows[0] || null;
      takes.push({ allocation: alloc, serialId: row.id, serialNumber: row.serial_number, invoiceId: row.invoice_id });
    }
    return { mode, serialTakes: takes, batchTakes: [] };
  }
  if (serials.length) throw err(400, `${product.name} is batch-tracked; record the batch/lot code and expiry date being returned, not serial numbers.`);
  if (input.batchId) {
    const batch = (await db.execute({
      sql: `SELECT * FROM stock_batches WHERE id=? AND company_id=? AND product_id=? AND warehouse_id=?`,
      args: [input.batchId, companyId, product.id, warehouse.id],
    })).rows[0];
    if (!batch) throw err(400, `That batch of ${product.name} was not found in ${warehouse.name}.`);
    return { mode, serialTakes: [], batchTakes: [{ allocation: null, batchId: batch.id, batchCode: batch.batch_code, expiryDate: batch.expiry_date, quantity }] };
  }
  const batchCode = String(input.batchCode || '').trim();
  if (!batchCode || !input.expiryDate)
    throw err(400, `${product.name} is batch-tracked: enter the batch/lot code and expiry date being returned.`);
  const existing = (await db.execute({
    sql: `SELECT * FROM stock_batches WHERE company_id=? AND product_id=? AND warehouse_id=? AND batch_code=? AND expiry_date=?`,
    args: [companyId, product.id, warehouse.id, batchCode, input.expiryDate],
  })).rows[0];
  return { mode, serialTakes: [], batchTakes: [{ allocation: null, batchId: existing?.id || null, batchCode, expiryDate: input.expiryDate, quantity }] };
}

// ---------- expiry alerts ----------
export async function expiryAlerts(companyId, { asOf = todayStr(), branchScope = null } = {}) {
  const scope = branchScope || { sql: '', args: [] };
  const rows = (await db.execute({
    sql: `SELECT b.id,b.product_id,b.warehouse_id,b.branch_id,b.batch_code,b.expiry_date,
                 b.quantity_received,b.quantity_remaining,p.name AS product_name,p.unit,w.name AS warehouse_name
          FROM stock_batches b
          JOIN products p ON p.id=b.product_id AND p.company_id=b.company_id
          JOIN warehouses w ON w.id=b.warehouse_id AND w.company_id=b.company_id
          WHERE b.company_id=? AND b.quantity_remaining>0 AND b.expiry_date<=date(?,'+30 days')${scope.sql}
          ORDER BY b.expiry_date,b.created_at`,
    args: [companyId, asOf, ...scope.args],
  })).rows;
  const alerts = rows.map(r => {
    const daysLeft = daysUntil(r.expiry_date, asOf);
    return { ...r, quantity_remaining: Number(r.quantity_remaining), quantity_received: Number(r.quantity_received),
      daysLeft, bucket: daysLeft < 0 ? 'expired' : daysLeft <= 7 ? 'within7' : 'within30' };
  });
  const sum = bucket => alerts.filter(a => a.bucket === bucket)
    .reduce((acc, a) => ({ batches: acc.batches + 1, quantity: acc.quantity + a.quantity_remaining }), { batches: 0, quantity: 0 });
  return { asOf, alerts, summary: { expired: sum('expired'), within7: sum('within7'), within30: sum('within30') } };
}

const sweepThrottle = new Map();
// Notify inventory roles once per batch per threshold (30d, 7d, expired).
// Dedupe keys make lazy sweeps + cron + manual runs idempotent.
export async function sweepExpiryAlerts(companyId, { asOf = todayStr(), force = false } = {}) {
  const last = sweepThrottle.get(companyId) || 0;
  if (!force && Date.now() - last < 10 * 60 * 1000) return { companyId, asOf, notified: 0, throttled: true };
  sweepThrottle.set(companyId, Date.now());
  const { alerts, summary } = await expiryAlerts(companyId, { asOf });
  const members = (await db.execute({
    sql: `SELECT user_id FROM memberships WHERE company_id=? AND is_active=1 AND role IN ('owner','admin','manager','accountant')`,
    args: [companyId],
  })).rows.map(r => r.user_id);
  let notified = 0;
  for (const alert of alerts) {
    const title = alert.bucket === 'expired'
      ? `Expired stock: ${alert.product_name} batch ${alert.batch_code} (${alert.quantity_remaining} ${alert.unit || 'each'} left)`
      : `Expiring ${alert.bucket === 'within7' ? 'within 7 days' : 'within 30 days'}: ${alert.product_name} batch ${alert.batch_code} expires ${alert.expiry_date} (${alert.quantity_remaining} ${alert.unit || 'each'} left)`;
    for (const userId of members) {
      const r = await db.execute({
        sql: `INSERT OR IGNORE INTO notifications(id,company_id,branch_id,user_id,kind,title,body,link_view,dedupe_key) VALUES(?,?,?,?,?,?,?,?,?)`,
        args: [randomUUID(), companyId, alert.branch_id, userId, 'stock_expiry', title,
          `${alert.warehouse_name} · batch ${alert.batch_code} · expiry ${alert.expiry_date}`, 'Inventory',
          `expiry:${alert.id}:${alert.bucket}:${alert.expiry_date}`],
      });
      notified += Number(r.rowsAffected || 0);
    }
  }
  return { companyId, asOf, alerts: alerts.length, summary, notified };
}

// ---------- routes: batches view, serial picker/lookup, expiry, mode ----------
export function registerTracking(app, H) {
  const { auth, permit, branchClause } = H;
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { console.error('tracking failed', req.path, e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' }); } };

  // Stock-by-batch view (FEFO order), optionally one product / expiring soon.
  app.get('/api/inventory/batches', auth, wrap(async (req, res) => {
    const scope = branchClause(req.identity, 'b.');
    const q = String(req.query.q || '').trim().slice(0, 80);
    const productId = String(req.query.productId || '').trim();
    const within = req.query.expiringWithinDays !== undefined ? Math.max(0, Math.min(3650, Number(req.query.expiringWithinDays) || 0)) : null;
    const includeEmpty = req.query.includeEmpty === '1';
    const args = [req.identity.companyId, ...scope.args];
    let filter = '';
    if (productId) { filter += ' AND b.product_id=?'; args.push(productId); }
    if (q) { filter += ` AND (b.batch_code LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\')`; const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`; args.push(like, like); }
    if (within !== null) { filter += ` AND b.expiry_date<=date('now',?)`; args.push(`+${within} days`); }
    if (!includeEmpty) filter += ' AND b.quantity_remaining>0';
    const r = await db.execute({
      sql: `SELECT b.id,b.product_id,b.warehouse_id,b.branch_id,b.batch_code,b.expiry_date,
                   b.quantity_received,b.quantity_remaining,b.created_at,b.updated_at,
                   p.name AS product_name,p.sku,p.unit,w.name AS warehouse_name
            FROM stock_batches b
            JOIN products p ON p.id=b.product_id AND p.company_id=b.company_id
            JOIN warehouses w ON w.id=b.warehouse_id AND w.company_id=b.company_id
            WHERE b.company_id=?${scope.sql}${filter}
            ORDER BY b.expiry_date,b.created_at LIMIT 500`,
      args,
    });
    const asOf = todayStr();
    res.json({ batches: r.rows.map(b => {
      const daysLeft = daysUntil(b.expiry_date, asOf);
      return { ...b, quantity_received: Number(b.quantity_received), quantity_remaining: Number(b.quantity_remaining),
        daysLeft, expiryStatus: daysLeft < 0 ? 'expired' : daysLeft <= 7 ? 'within7' : daysLeft <= 30 ? 'within30' : 'ok' };
    }) });
  }));

  // Serial picker / search.
  app.get('/api/inventory/serials', auth, wrap(async (req, res) => {
    const scope = branchClause(req.identity, 's.');
    const q = String(req.query.q || '').trim().slice(0, 80);
    const productId = String(req.query.productId || '').trim();
    const status = ['in_stock', 'sold', 'removed', 'all'].includes(req.query.status) ? req.query.status : 'in_stock';
    const args = [req.identity.companyId, ...scope.args];
    let filter = '';
    if (status !== 'all') { filter += ' AND s.status=?'; args.push(status); }
    if (productId) { filter += ' AND s.product_id=?'; args.push(productId); }
    if (q) { filter += ` AND s.serial_number LIKE ? ESCAPE '\\'`; args.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`); }
    const r = await db.execute({
      sql: `SELECT s.id,s.product_id,s.warehouse_id,s.branch_id,s.serial_number,s.status,s.invoice_id,s.contact_id,
                   s.sold_at,s.created_at,s.updated_at,p.name AS product_name,p.sku,w.name AS warehouse_name,
                   i.number AS invoice_number,c.name AS customer_name
            FROM stock_serials s
            JOIN products p ON p.id=s.product_id AND p.company_id=s.company_id
            LEFT JOIN warehouses w ON w.id=s.warehouse_id AND w.company_id=s.company_id
            LEFT JOIN invoices i ON i.id=s.invoice_id AND i.company_id=s.company_id
            LEFT JOIN contacts c ON c.id=s.contact_id AND c.company_id=s.company_id
            WHERE s.company_id=?${scope.sql}${filter}
            ORDER BY s.created_at,s.rowid LIMIT 500`,
      args,
    });
    res.json({ serials: r.rows });
  }));

  // Serial lookup: status, product, warehouse, invoice + customer when sold.
  app.get('/api/inventory/serials/lookup/:serial', auth, wrap(async (req, res) => {
    const scope = branchClause(req.identity, 's.');
    const row = (await db.execute({
      sql: `SELECT s.id,s.product_id,s.warehouse_id,s.branch_id,s.serial_number,s.status,s.invoice_id,s.contact_id,
                   s.sold_at,s.created_at,s.updated_at,p.name AS product_name,p.sku,p.unit,w.name AS warehouse_name,
                   i.number AS invoice_number,i.source AS invoice_source,i.created_at AS invoice_created_at,
                   c.name AS customer_name,c.phone AS customer_phone
            FROM stock_serials s
            JOIN products p ON p.id=s.product_id AND p.company_id=s.company_id
            LEFT JOIN warehouses w ON w.id=s.warehouse_id AND w.company_id=s.company_id
            LEFT JOIN invoices i ON i.id=s.invoice_id AND i.company_id=s.company_id
            LEFT JOIN contacts c ON c.id=s.contact_id AND c.company_id=s.company_id
            WHERE s.company_id=? AND s.serial_key=?${scope.sql}`,
      args: [req.identity.companyId, serialKey(decodeURIComponent(req.params.serial)), ...scope.args],
    })).rows[0];
    if (!row) return res.status(404).json({ error: 'No serial number like that in this workspace.' });
    const history = (await db.execute({
      sql: `SELECT a.kind,a.quantity,a.source_type,a.created_at,i.number AS invoice_number
            FROM stock_allocations a LEFT JOIN invoices i ON i.id=a.invoice_id AND i.company_id=a.company_id
            WHERE a.company_id=? AND a.serial_id=? ORDER BY a.created_at,a.rowid`,
      args: [req.identity.companyId, row.id],
    })).rows;
    res.json({ serial: { ...row,
      invoice: row.invoice_id ? { id: row.invoice_id, number: row.invoice_number, source: row.invoice_source, createdAt: row.invoice_created_at } : null,
      customer: row.contact_id ? { id: row.contact_id, name: row.customer_name, phone: row.customer_phone } : null,
      history } });
  }));

  app.get('/api/inventory/expiry-alerts', auth, wrap(async (req, res) => {
    await sweepExpiryAlerts(req.identity.companyId).catch(e => console.error('expiry sweep failed', e));
    const scope = branchClause(req.identity, 'b.');
    res.json(await expiryAlerts(req.identity.companyId, { branchScope: scope }));
  }));
  app.post('/api/inventory/expiry-alerts/run', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const p = z.object({ asOf: z.string().date().optional() }).safeParse(req.body || {});
    if (!p.success) return res.status(400).json({ error: 'Enter a valid date.' });
    const result = await sweepExpiryAlerts(req.identity.companyId, { asOf: p.data.asOf || todayStr(), force: true });
    const scope = branchClause(req.identity, 'b.');
    res.json({ ok: true, ...result, ...(await expiryAlerts(req.identity.companyId, { asOf: p.data.asOf || todayStr(), branchScope: scope })) });
  }));

  // Change a product's tracking mode. Blocked while stock is on hand, so
  // existing untracked units can never be stranded without serials/batches
  // (and tracked units can never silently become untracked).
  app.patch('/api/inventory/products/:id/tracking', auth, permit('owner', 'admin', 'manager', 'accountant'), wrap(async (req, res) => {
    const p = z.object({ trackingMode: z.enum(TRACKING_MODES) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: 'Choose a tracking mode: none, serial or batch.' });
    const product = (await db.execute({
      sql: `SELECT id,name,tracking_mode,(SELECT COALESCE(SUM(quantity),0) FROM stock_movements WHERE company_id=? AND product_id=products.id) AS on_hand
            FROM products WHERE id=? AND company_id=? AND is_active=1`,
      args: [req.identity.companyId, req.params.id, req.identity.companyId],
    })).rows[0];
    if (!product) return res.status(404).json({ error: 'Product not found in this workspace.' });
    const current = trackingModeOf(product);
    if (current === p.data.trackingMode) return res.json({ ok: true, product: { id: product.id, name: product.name, tracking_mode: current }, unchanged: true });
    if (Math.abs(Number(product.on_hand)) > EPS)
      return res.status(409).json({ error: `${product.name} still has ${Number(product.on_hand)} unit(s) on hand. Adjust its stock to zero first, then change the tracking mode — otherwise the units already in stock would have no ${p.data.trackingMode === 'serial' ? 'serial numbers' : p.data.trackingMode === 'batch' ? 'batch/expiry records' : 'tracking records'}.` });
    const active = (await db.execute({
      sql: `SELECT (SELECT COUNT(*) FROM stock_serials WHERE company_id=? AND product_id=? AND status='in_stock')
                 + (SELECT COUNT(*) FROM stock_batches WHERE company_id=? AND product_id=? AND quantity_remaining>0) AS n`,
      args: [req.identity.companyId, product.id, req.identity.companyId, product.id],
    })).rows[0];
    if (Number(active.n) > 0)
      return res.status(409).json({ error: `${product.name} still has tracked units in stock. Sell or adjust them out before changing the tracking mode.` });
    await db.execute({ sql: 'UPDATE products SET tracking_mode=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?',
      args: [p.data.trackingMode, product.id, req.identity.companyId] });
    res.json({ ok: true, product: { id: product.id, name: product.name, tracking_mode: p.data.trackingMode } });
  }));
}
