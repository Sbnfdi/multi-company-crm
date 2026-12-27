# Proposal scope and rollout map

The pasted proposal is the product brief. Module status here describes the repository implementation, not an instruction to expose a feature before its workflow is built.

## Stage 1 · Core workspace

| # | Proposal module | State in this build |
|---:|---|---|
| 1 | Customer & lead management | Initial contact records, company separation, search and stage tracking are implemented. Lead board visual and follow-up timeline remain. |
| 2 | Sales & quotations | Quote creation and status changes are implemented. Branded PDF, discount rules, quote-to-order conversion and email/WhatsApp sending remain. |
| 3 | Recurring contracts & renewals | Stage 3 |
| 4 | Point of sale | A counter sale can create a paid receipt. Product catalog, split tender, printer support and stock deduction remain. |
| 5 | Rentals & bookings | Stage 3 |
| 6 | WhatsApp Business hub | Inbox data foundation only. Official WhatsApp connection, templates, verified webhook and sending are not implemented. |
| 7 | Live chat & shared team inbox | Internal conversation records are implemented. Website live chat and connected external channels remain. |
| 8 | Email & SMS campaigns | Stage 3 |
| 9 | Social media & follow-up automation | Stage 3 |
| 10 | Invoicing & client billing | Basic invoices and partial/full payment recording are implemented. Tax rules, credit notes, PDF/QR, branded layouts and reminders remain. |
| 11 | Full double-entry accounting | Core chart, balanced manual journals, invoice/bill/expense postings and immutable journal history are implemented. Period close, reversals, tax accounts, subledger reconciliation and complete inventory cost posting remain. |
| 12 | Supplier bills & accounts payable | Supplier directory, bills, partial/full bill payments and AP journal entries are implemented. Credit notes, bill matching and aging controls remain. |
| 13 | Employee expenses & reimbursements | Expense claims, approval/rejection and paid-state journal entries are implemented. Receipt attachments, policy rules and multi-step approvals remain. |
| 14 | Financial reports, budgets & cash flow | Trial balance, posted revenue/expense totals, cash movement by month, inventory-at-cost estimate and monthly expense budgets are implemented. Forecasts, full P&L/balance sheet and budget variance views remain. |
| 15 | Inventory & multi-warehouse tracking | Company products, branch-aware warehouse balances, transfers, opening quantities, append-only adjustments, reorder indicators and product-linked POS deduction are implemented. Cost layers, reservations, returns and complete GL integration remain. |
| 16 | Barcode & quick scan operations | Barcode/SKU lookup and keyboard scanner entry are implemented. Camera scanning, label generation and scan-based receiving remain. |
| 17 | Purchasing & supplier orders | Suppliers, purchase orders, order status and stock receipt into warehouses are implemented. Partial receipts, purchase approvals and PO-to-bill matching remain. |
| 18 | Manufacturing & assembly tracking | One-version bills of materials, work orders and component/output stock movements are implemented. Routings, capacity planning, production costing and work-in-progress reconciliation remain. |
| 19 | Quality checks & equipment maintenance | Inspection results, equipment records and scheduled maintenance tasks are implemented. Sampling plans, corrective actions, service history and preventive schedules remain. |
| 20 | Projects, tasks & timesheets | Stage 3 |
| 21 | Customer support & helpdesk | Stage 3 |
| 22 | Employees, attendance & leave | Stage 3 |
| 23 | Payroll, hiring & performance reviews | Stage 3 |
| 24 | Documents, e-signatures & company wiki | Stage 3 |
| 25 | Online storefront & customer portal | Stage 3 |
| 26 | Approvals, dashboards & permissions | Basic roles and branch boundaries are implemented. Configurable per-action approval rules and granular permission policies remain. |

## Tenant boundaries

Companies are separate tenants. A signed session carries the selected company and role. Queries scope records by company. Staff can be assigned to branches; non-admin records are filtered to their assigned branch, while company owners and admins can view company-wide records. Keep every new record query scoped by both the authenticated company and, where applicable, branch before adding a module.

## Sequence

1. Finish Stage 1: lead board and activity follow-ups, quote-to-order flow, invoice presentation, staff invitation UX, and official WhatsApp integration after provider configuration is available.
2. Stage 2 is implemented as a usable first operational slice across inventory, purchasing, AP, expenses, ledger, reports, manufacturing and maintenance. Remaining controls include period close, comprehensive inventory costing and reconciliations, supplier matching, approvals and production accounting. Treat stock and money movements as append-only, auditable operations.
3. Build Stage 3 modules on the same customer, company, branch, user and audit foundations.
