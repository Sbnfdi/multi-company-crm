// Phase N: Overview graphs — one aggregated, role-scoped endpoint.
// Every section is gated by the same effective-module matrix as the rest of
// the app, so a role only ever graphs data it may already open. Amounts are
// integer cents, matching the rest of the API. Queries run in parallel and
// aggregate in SQL (no per-row follow-ups).
import { db } from './db.js';
import { effectiveModules } from './permissions.js';
import { paidDerivedSql, pendingDerivedSql } from './payment-summary.js';
import { inventoryStockValue } from './inventory-value.js';

const num = v => Number(v || 0);

export function registerPhaseN(app, { auth, branchClause }) {
  app.get('/api/crm/overview/graphs', auth, async (req, res) => {
    try {
      const cid = req.identity.companyId;
      const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
      const since = `date('now','-${days - 1} days')`;
      const eff = await effectiveModules(cid, req.identity.role);
      const can = k => !!eff.find(x => x.key === k)?.view;
      const is = branchClause(req.identity, 'i.');
      const os = branchClause(req.identity, 'o.');
      const es = branchClause(req.identity, 'e.');
      const ms = branchClause(req.identity, 'm.');

      const empty = Promise.resolve({ rows: [] });
      const [salesTrend, collectionsTrend, invoiceStatus, pipeline, topProducts, topCustomers, inventory, inventoryValue, expenseTrend, expenseTotal] = await Promise.all([
        can('invoices') ? db.execute({
          sql: `SELECT substr(i.created_at,1,10) AS day, COALESCE(SUM(i.total),0) AS sales, COUNT(*) AS invoices
                FROM invoices i WHERE i.company_id=?${is.sql} AND i.status!='void'
                  AND substr(i.created_at,1,10) >= ${since}
                GROUP BY day ORDER BY day`,
          args: [cid, ...is.args],
        }) : empty,
        can('invoices') ? db.execute({
          sql: `SELECT COALESCE(p.payment_date,substr(p.created_at,1,10)) AS day, COALESCE(SUM(p.amount),0) AS collected
                FROM payments p JOIN invoices i ON i.id=p.invoice_id AND i.company_id=p.company_id
                WHERE p.company_id=?${is.sql} AND COALESCE(p.payment_date,substr(p.created_at,1,10)) >= ${since}
                GROUP BY day ORDER BY day`,
          args: [cid, ...is.args],
        }) : empty,
        can('invoices') ? db.execute({
          sql: `SELECT
                  SUM(CASE WHEN ${pendingDerivedSql('i')}<=0 THEN 1 ELSE 0 END) AS paid_count,
                  SUM(CASE WHEN ${pendingDerivedSql('i')}>0 AND ${paidDerivedSql('i')}>0 THEN 1 ELSE 0 END) AS partial_count,
                  SUM(CASE WHEN ${pendingDerivedSql('i')}>0 AND ${paidDerivedSql('i')}<=0 THEN 1 ELSE 0 END) AS unpaid_count,
                  SUM(CASE WHEN ${pendingDerivedSql('i')}>0 AND ((i.payment_deadline IS NOT NULL AND i.payment_deadline < datetime('now')) OR (i.payment_deadline IS NULL AND i.due_date IS NOT NULL AND i.due_date < date('now'))) THEN 1 ELSE 0 END) AS overdue_count,
                  COALESCE(SUM(CASE WHEN ${pendingDerivedSql('i')}>0 THEN ${pendingDerivedSql('i')} ELSE 0 END),0) AS pending_total,
                  COALESCE(SUM(CASE WHEN ${pendingDerivedSql('i')}>0 AND ${paidDerivedSql('i')}>0 THEN ${pendingDerivedSql('i')} ELSE 0 END),0) AS partial_pending_total,
                  COALESCE(SUM(CASE WHEN ${pendingDerivedSql('i')}>0 AND ${paidDerivedSql('i')}<=0 THEN ${pendingDerivedSql('i')} ELSE 0 END),0) AS unpaid_pending_total,
                  COALESCE(SUM(CASE WHEN ${pendingDerivedSql('i')}<=0 THEN i.total ELSE 0 END),0) AS paid_invoice_total,
                  COALESCE(SUM(CASE WHEN ${pendingDerivedSql('i')}>0 AND ((i.payment_deadline IS NOT NULL AND i.payment_deadline < datetime('now')) OR (i.payment_deadline IS NULL AND i.due_date IS NOT NULL AND i.due_date < date('now'))) THEN ${pendingDerivedSql('i')} ELSE 0 END),0) AS overdue_total,
                  COALESCE(SUM(i.total),0) AS invoiced_total,
                  COALESCE(SUM(${paidDerivedSql('i')}),0) AS paid_total
                FROM invoices i WHERE i.company_id=?${is.sql} AND i.status!='void'`,
          args: [cid, ...is.args],
        }) : empty,
        can('crm') ? db.execute({
          sql: `SELECT o.stage, COALESCE(SUM(o.amount),0) AS total, COUNT(*) AS count
                FROM opportunities o WHERE o.company_id=?${os.sql} GROUP BY o.stage`,
          args: [cid, ...os.args],
        }) : empty,
        can('invoices') ? db.execute({
          sql: `SELECT COALESCE(pr.name,l.description) AS name, COALESCE(SUM(l.quantity),0) AS quantity,
                       COALESCE(SUM(l.line_total),0) AS revenue
                FROM invoice_lines l
                JOIN invoices i ON i.id=l.invoice_id AND i.company_id=?
                LEFT JOIN products pr ON pr.id=l.product_id AND pr.company_id=i.company_id
                WHERE i.status!='void'${is.sql} AND substr(i.created_at,1,10) >= ${since}
                GROUP BY COALESCE(pr.name,l.description) ORDER BY revenue DESC LIMIT 5`,
          args: [cid, ...is.args],
        }) : empty,
        can('invoices') ? db.execute({
          sql: `SELECT COALESCE(c.name,'Walk-in sales (no contact linked)') AS name, COUNT(*) AS invoices,
                       COALESCE(SUM(i.total),0) AS total,
                       COALESCE(SUM(CASE WHEN ${pendingDerivedSql('i')}>0 THEN ${pendingDerivedSql('i')} ELSE 0 END),0) AS pending
                FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id
                WHERE i.company_id=?${is.sql} AND i.status!='void' AND substr(i.created_at,1,10) >= ${since}
                GROUP BY COALESCE(c.name,'Walk-in sales (no contact linked)') ORDER BY total DESC LIMIT 5`,
          args: [cid, ...is.args],
        }) : empty,
        can('inventory') ? db.execute({
          sql: `SELECT COUNT(*) AS products,
                       COALESCE(SUM(CASE WHEN stock.on_hand>0 THEN stock.on_hand ELSE 0 END),0) AS units,
                       SUM(CASE WHEN p.reorder_point>0 AND COALESCE(stock.on_hand,0)<=p.reorder_point THEN 1 ELSE 0 END) AS low_stock
                FROM products p
                LEFT JOIN (SELECT m.product_id, SUM(m.quantity) AS on_hand FROM stock_movements m
                           WHERE m.company_id=?${ms.sql} GROUP BY m.product_id) stock ON stock.product_id=p.id
                WHERE p.company_id=? AND p.is_active=1`,
          args: [cid, ...ms.args, cid],
        }) : empty,
        // Phase 1 money P0: dashboard stock value uses the same FIFO
        // valuation as Reports/GL, not qty x current cost_price.
        can('inventory')
          ? inventoryStockValue(cid, req.identity.branchId || (['owner', 'admin'].includes(req.identity.role) ? null : '__null__'))
          : Promise.resolve({ value: 0 }),
        can('expenses') ? db.execute({
          sql: `SELECT e.occurred_on AS day, COALESCE(SUM(e.amount),0) AS expenses
                FROM expenses e WHERE e.company_id=?${es.sql} AND e.status IN ('approved','paid')
                  AND e.occurred_on >= ${since}
                GROUP BY day ORDER BY day`,
          args: [cid, ...es.args],
        }) : empty,
        can('expenses') ? db.execute({
          sql: `SELECT COALESCE(SUM(e.amount),0) AS total FROM expenses e
                WHERE e.company_id=?${es.sql} AND e.status IN ('approved','paid') AND e.occurred_on >= ${since}`,
          args: [cid, ...es.args],
        }) : empty,
      ]);

      // Merge the three daily series onto one continuous date axis so the
      // client can draw aligned lines/bars with honest gaps (zeros).
      const byDay = new Map();
      const put = (day, key, value) => {
        if (!day) return;
        const row = byDay.get(day) || { day, sales: 0, collected: 0, expenses: 0, invoices: 0 };
        row[key] = num(value);
        byDay.set(day, row);
      };
      salesTrend.rows.forEach(r => { put(r.day, 'sales', r.sales); put(r.day, 'invoices', r.invoices); });
      collectionsTrend.rows.forEach(r => put(r.day, 'collected', r.collected));
      expenseTrend.rows.forEach(r => put(r.day, 'expenses', r.expenses));
      const trend = [];
      const today = new Date();
      for (let i = days - 1; i >= 0; i -= 1) {
        const d = new Date(today.getTime() - i * 86400000).toISOString().slice(0, 10);
        trend.push(byDay.get(d) || { day: d, sales: 0, collected: 0, expenses: 0, invoices: 0 });
      }

      const st = invoiceStatus.rows[0] || {};
      const inv = inventory.rows[0] || {};
      res.json({
        days,
        trend: can('invoices') || can('expenses') ? trend : [],
        totals: {
          sales: trend.reduce((s, r) => s + r.sales, 0),
          collected: trend.reduce((s, r) => s + r.collected, 0),
          expenses: num(expenseTotal.rows[0]?.total),
        },
        invoiceStatus: can('invoices') ? {
          paid: num(st.paid_count), partial: num(st.partial_count),
          unpaid: num(st.unpaid_count), overdue: num(st.overdue_count),
          pendingTotal: num(st.pending_total), partialPendingTotal: num(st.partial_pending_total),
          unpaidPendingTotal: num(st.unpaid_pending_total), paidInvoiceTotal: num(st.paid_invoice_total),
          overdueTotal: num(st.overdue_total),
          invoicedTotal: num(st.invoiced_total), paidTotal: num(st.paid_total),
        } : null,
        pipeline: can('crm') ? pipeline.rows.map(r => ({ stage: r.stage, total: num(r.total), count: num(r.count) })) : null,
        topProducts: can('invoices') ? topProducts.rows.map(r => ({ name: r.name, quantity: num(r.quantity), revenue: num(r.revenue) })) : null,
        topCustomers: can('invoices') ? topCustomers.rows.map(r => ({ name: r.name, invoices: num(r.invoices), total: num(r.total), pending: num(r.pending) })) : null,
        inventory: can('inventory') ? {
          products: num(inv.products), units: num(inv.units),
          value: num(inventoryValue?.value), lowStock: num(inv.low_stock),
        } : null,
        canExpenses: can('expenses'),
      });
    } catch (e) {
      console.error('overview graphs failed', e);
      res.status(500).json({ error: 'Could not load overview graphs.' });
    }
  });
}
