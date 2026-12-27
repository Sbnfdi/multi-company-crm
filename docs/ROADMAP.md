# Proposal scope and rollout map

The pasted proposal is the product brief. Module status here describes the repository implementation, not an instruction to expose a feature before its workflow is built.

## Stage 1 · Core workspace

| # | Proposal module | State in this build |
|---:|---|---|
| 1 | Customer & lead management | Initial contact records, a lead-stage board, company separation, search, stage tracking and scheduled follow-ups are implemented. Follow-up notifications and assignment remain. |
| 2 | Sales & quotations | Quote creation, status changes, accepted-quote invoice conversion and a branded printable quote view (company logo/colours/details from Settings) are implemented. PDF generation, tax policy controls, email delivery and customer acceptance links remain. |
| 3 | Recurring contracts & renewals | Stage 3 |
| 4 | Point of sale | Product-linked counter sale, paid invoice and stock deduction are implemented. Split tender, refunds, receipt printing and cash drawer reconciliation remain. |
| 5 | Rentals & bookings | Stage 3 |
| 6 | WhatsApp Business hub | Inbox data foundation only. Official WhatsApp connection, templates, verified webhook and sending are not implemented. |
| 7 | Live chat & shared team inbox | Internal conversation records are implemented. Website live chat and connected external channels remain. |
| 8 | Email & SMS campaigns | Stage 3 |
| 9 | Social media & follow-up automation | Stage 3 |
| 10 | Invoicing & client billing | Invoices, partial/full payment recording and a branded printable invoice view (company logo/colours/details from Settings) are implemented. Tax rules, credit notes, PDF/QR and reminders remain. |
| 11 | Full double-entry accounting | Core chart, balanced manual journals, invoice/bill/expense/POS COGS postings, reversals and enforceable period close are implemented. Tax accounts, atomic subledger reconciliation, close checklists and audit export remain. |
| 12 | Supplier bills & accounts payable | Supplier directory, bills, partial/full bill payments, received-quantity PO matching and AP journal entries are implemented. Credit notes, payment reconciliation and aging views remain. |
| 13 | Employee expenses & reimbursements | Expense claims, approval/rejection and paid-state journal entries are implemented. Receipt attachments, policy rules and multi-step approvals remain. |
| 14 | Financial reports, budgets & cash flow | Trial balance, posted revenue/expense totals, year-to-date P&L and balance-sheet summaries, cash movement by month, inventory-at-cost estimate and monthly expense budgets are implemented. Forecasts, formal close, statement exports and budget variance controls remain. |
| 15 | Inventory & multi-warehouse tracking | Company products, branch-aware warehouse balances, transfers, opening quantities, append-only adjustments, reorder indicators, weighted-average receipt costing and product-linked POS deduction/COGS are implemented. Cost layers, reservations, returns and complete GL reconciliation remain. |
| 16 | Barcode & quick scan operations | Barcode/SKU lookup and keyboard scanner entry are implemented. Camera scanning, label generation and scan-based receiving remain. |
| 17 | Purchasing & supplier orders | Suppliers, purchase orders, order status, partial/full receipts, weighted-average cost updates and received-quantity bill matching are implemented. Purchase approvals and vendor statement reconciliation remain. |
| 18 | Manufacturing & assembly tracking | One-version bills of materials, work orders and component/output stock movements are implemented. Routings, capacity planning, production costing and work-in-progress reconciliation remain. |
| 19 | Quality checks & equipment maintenance | Inspection results, equipment records and scheduled maintenance tasks are implemented. Sampling plans, corrective actions, service history and preventive schedules remain. |
| 20 | Projects, tasks & timesheets | Stage 3 |
| 21 | Customer support & helpdesk | Stage 3 |
| 22 | Employees, attendance & leave | Stage 3 |
| 23 | Payroll, hiring & performance reviews | Stage 3 |
| 24 | Documents, e-signatures & company wiki | Stage 3 |
| 25 | Online storefront & customer portal | Stage 3 |
| 26 | Approvals, dashboards & permissions | Basic roles, branch boundaries and per-company branding/language/currency Settings are implemented. Configurable per-action approval rules and granular permission policies remain. |

## Tenant boundaries

Companies are separate tenants. A signed session carries the selected company and role. Queries scope records by company. Staff can be assigned to branches; non-admin records are filtered to their assigned branch, while company owners and admins can view company-wide records. Keep every new record query scoped by both the authenticated company and, where applicable, branch before adding a module.

## Sequence

1. Finish Stage 1: follow-up notifications and assignment, tax policy and printable invoice presentation, email delivery, and official WhatsApp integration after provider configuration is available. Workspace invitations create expiring email-bound links that an admin shares manually.
2. Stage 2 has operational slices across inventory, purchasing, AP, expenses, ledger, reports, manufacturing and maintenance. Remaining controls include full stock-cost layers, returns, AP aging/reconciliation, split tender/refunds, formal close checklists and production accounting. Treat stock and money movements as append-only, auditable operations.
3. Build Stage 3 modules on the same customer, company, branch, user and audit foundations.
