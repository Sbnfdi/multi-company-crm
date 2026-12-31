// Phase 1 money P0: one inventory valuation for stock report, dashboard
// graphs and the GL (account 1200). Stock value is the FIFO cost-layer
// value of what is physically on hand; quantity with no layer (legacy
// stock created before layers) falls back to the product cost_price.
// Every stock-changing route journals at this same value, so report and
// GL reconcile by construction instead of drifting apart.
import { db } from './db.js';
import { pendingDerivedSql } from './payment-summary.js';

const round = n => Math.round(Number(n || 0));

// Per product+warehouse valuation rows. branchId scopes to warehouses of
// that branch (null = whole company).
export async function inventoryValueRows(companyId, branchId = null) {
  const branchSql = branchId === '__null__' ? ' AND w.branch_id IS NULL' : branchId ? ' AND w.branch_id=?' : '';
  const args = branchId && branchId !== '__null__' ? [companyId, branchId, companyId, branchId] : [companyId, companyId];
  const r = await db.execute({
    sql: `SELECT p.id AS product_id, p.name, p.sku, p.cost_price, p.is_active,
        s.warehouse_id, w.name AS warehouse_name, w.branch_id,
        COALESCE(s.on_hand,0) AS on_hand,
        COALESCE(l.layer_qty,0) AS layer_qty,
        COALESCE(l.layer_value,0) AS layer_value
      FROM products p
      LEFT JOIN (SELECT sm.product_id, sm.warehouse_id, SUM(sm.quantity) AS on_hand
                 FROM stock_movements sm JOIN warehouses w ON w.id=sm.warehouse_id AND w.company_id=sm.company_id
                 WHERE sm.company_id=?${branchSql} GROUP BY sm.product_id, sm.warehouse_id) s
        ON s.product_id=p.id
      LEFT JOIN warehouses w ON w.id=s.warehouse_id
      LEFT JOIN (SELECT cl.product_id, cl.warehouse_id, SUM(cl.quantity_remaining) AS layer_qty,
                        SUM(cl.quantity_remaining*cl.unit_cost) AS layer_value
                 FROM cost_layers cl JOIN warehouses w ON w.id=cl.warehouse_id AND w.company_id=cl.company_id
                 WHERE cl.company_id=?${branchSql} AND cl.quantity_remaining>0
                 GROUP BY cl.product_id, cl.warehouse_id) l
        ON l.product_id=p.id AND l.warehouse_id=s.warehouse_id
      WHERE p.company_id=?`,
    args: [...args, companyId],
  });
  const seen = new Set(r.rows.map(row => `${row.product_id}:${row.warehouse_id || ''}`));
  const layerOnly = await db.execute({
    sql: `SELECT p.id AS product_id,p.name,p.sku,p.cost_price,p.is_active,cl.warehouse_id,
        w.name AS warehouse_name,w.branch_id,0 AS on_hand,
        SUM(cl.quantity_remaining) AS layer_qty,SUM(cl.quantity_remaining*cl.unit_cost) AS layer_value
      FROM cost_layers cl JOIN products p ON p.id=cl.product_id AND p.company_id=cl.company_id
      JOIN warehouses w ON w.id=cl.warehouse_id AND w.company_id=cl.company_id
      WHERE cl.company_id=?${branchId === '__null__' ? ' AND w.branch_id IS NULL' : branchId ? ' AND w.branch_id=?' : ''} AND cl.quantity_remaining>0
      GROUP BY cl.product_id,cl.warehouse_id`,
    args: branchId && branchId !== '__null__' ? [companyId, branchId] : [companyId],
  });
  for (const row of layerOnly.rows) {
    if (!seen.has(`${row.product_id}:${row.warehouse_id}`)) r.rows.push(row);
  }
  const rows = [];
  for (const row of r.rows) {
    const onHand = Number(row.on_hand || 0);
    const layerQty = Number(row.layer_qty || 0);
    const layerValue = Number(row.layer_value || 0);
    // Layers beyond physical stock (legacy drift) are scaled back to the
    // units actually present; uncovered units use cost_price fallback.
    const coveredQty = Math.min(onHand, layerQty);
    const coveredValue = layerQty > 0 ? layerValue * (coveredQty / layerQty) : 0;
    const uncoveredQty = Math.max(0, onHand - layerQty);
    const value = onHand > 0 ? round(coveredValue + uncoveredQty * Number(row.cost_price || 0)) : 0;
    rows.push({
      productId: row.product_id, name: row.name, sku: row.sku || '',
      warehouseId: row.warehouse_id || null, warehouseName: row.warehouse_name || '',
      branchId: row.branch_id || null, isActive: Number(row.is_active) === 1,
      onHand, layerQty, layerValue: round(layerValue), uncoveredQty,
      costPrice: Number(row.cost_price || 0), value,
      layerDrift: Math.round((layerQty - onHand) * 1000) / 1000,
    });
  }
  return rows;
}

export async function inventoryStockValue(companyId, branchId = null) {
  const rows = await inventoryValueRows(companyId, branchId);
  return { value: rows.reduce((n, r) => n + r.value, 0), rows };
}

// Posted GL balance (debit - credit) for one account code.
export async function glBalance(companyId, code, branchId = null) {
  const r = await db.execute({
    sql: `SELECT COALESCE(SUM(CASE WHEN j.id IS NOT NULL THEN l.debit-l.credit ELSE 0 END),0) AS balance
      FROM accounts a
      LEFT JOIN journal_lines l ON l.account_id=a.id
      LEFT JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=a.company_id AND j.status='posted'
        ${branchId === '__null__' ? 'AND j.branch_id IS NULL' : branchId ? 'AND j.branch_id=?' : ''}
      WHERE a.company_id=? AND a.code=?`,
    args: branchId && branchId !== '__null__' ? [branchId, companyId, code] : [companyId, code],
  });
  return round(r.rows[0]?.balance);
}

export async function inventoryReconcile(companyId, branchId = null) {
  const [{ value: stockValue, rows }, gl, grni] = await Promise.all([
    inventoryStockValue(companyId, branchId),
    glBalance(companyId, '1200', branchId),
    glBalance(companyId, '2010', branchId),
  ]);
  const products = rows
    .filter(r => r.onHand !== 0 || r.layerQty !== 0 || r.value !== 0)
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
  return {
    stockValue, glBalance: gl, difference: stockValue - gl,
    reconciled: stockValue === gl,
    // GRNI is a credit liability: report it as a positive payable amount.
    grniPayable: -grni,
    products,
    layerDrift: products.filter(r => r.layerDrift !== 0),
  };
}

// AR subledger (sum of positive pending balances on non-void invoices,
// the AR aging total) vs GL 1100. Generation paths journal every
// subledger move, so the two match by construction; legacy drift
// (pre-fix credit/refund journals, manual 1100 entries) shows here and
// the repair endpoint aligns GL to the subledger once.
export async function arReconcile(companyId, branchId = null) {
  const branchSql = branchId === '__null__' ? ' AND i.branch_id IS NULL' : branchId ? ' AND i.branch_id=?' : '';
  const args = branchId && branchId !== '__null__' ? [companyId, branchId] : [companyId];
  const [sub, gl] = await Promise.all([
    db.execute({
      sql: `SELECT COALESCE(SUM(CASE WHEN ${pendingDerivedSql('i')}>0 THEN ${pendingDerivedSql('i')} ELSE 0 END),0) AS subledger,
              SUM(CASE WHEN ${pendingDerivedSql('i')}>0 THEN 1 ELSE 0 END) AS open_invoices
            FROM invoices i WHERE i.company_id=? AND i.status!='void'${branchSql}`,
      args,
    }),
    glBalance(companyId, '1100', branchId),
  ]);
  const subledger = round(sub.rows[0]?.subledger);
  return {
    subledger, glBalance: gl, difference: subledger - gl,
    reconciled: subledger === gl,
    openInvoices: Number(sub.rows[0]?.open_invoices || 0),
  };
}
