# Proposal scope and rollout map

The pasted proposal is the product brief. Module status here describes the repository implementation, not an instruction to expose a feature before its workflow is built.

## Stage 1 · Core workspace

| # | Proposal module | State in this build |
|---:|---|---|
| 1 | Customer & lead management | Contacts, lead board, assignment, follow-ups and in-app notifications (assignment, due/overdue, approvals) are implemented. |
| 2 | Sales & quotations | Quotes with per-line/default tax, branded print view and downloadable PDF with QR are implemented. Email delivery and customer acceptance links remain (provider phase). |
| 3 | Recurring contracts & renewals | Implemented (Phase B): cycles, idempotent billing runs with catch-up, tax invoices, pause/resume/cancel/renew, renewal reminders. |
| 4 | Point of sale | Counter sale with split tender, refunds/restock, receipt view and cash-drawer open/close reconciliation are implemented. |
| 5 | Rentals & bookings | Implemented (Phase B): resources, availability/overlap prevention, deposits, check-out/return, booking-to-invoice. |
| 6 | WhatsApp Business hub | Inbox data foundation only. Official WhatsApp connection, templates, verified webhook and sending are not implemented. |
| 7 | Live chat & shared team inbox | Internal conversation records are implemented. Website live chat and connected external channels remain. |
| 8 | Email & SMS campaigns | Implemented (Phase B): audience stage/tag, merge fields, opt-outs, scheduled sends via automation run, queue stats. Delivery pending provider. |
| 9 | Social media & follow-up automation | Follow-up automation implemented (Phase B): 4 triggers, idempotent actions. Social scheduling remains. |
| 10 | Invoicing & client billing | Invoices with tax, partial payments, credit notes, reminder queue and branded PDF/QR are implemented. Reminder delivery awaits a provider. |
| 11 | Full double-entry accounting | Double-entry core with tax-payable account, reversals, period close + checklist, audit log and CSV exports are implemented. |
| 12 | Supplier bills & accounts payable | Supplier bills, partial payments, PO matching, AP aging and vendor reconciliation are implemented. |
| 13 | Employee expenses & reimbursements | Expense claims with receipt photos, category policy limits, approval/rejection and payment journals are implemented. |
| 14 | Financial reports, budgets & cash flow | Trial balance, P&L, balance sheet, cash flow, budgets, AP/AR aging and CSV exports are implemented. Forecasts remain. |
| 15 | Inventory & multi-warehouse tracking | Products, warehouses, transfers, reservations, returns/exchanges, FIFO cost layers and low-stock alerts are implemented. |
| 16 | Barcode & quick scan operations | Barcode/SKU lookup, keyboard scanner and camera scanning (BarcodeDetector, manual fallback) are implemented. Label generation remains. |
| 17 | Purchasing & supplier orders | Suppliers, purchase orders with approval threshold flow, partial receipts, FIFO layers and vendor reconciliation are implemented. |
| 18 | Manufacturing & assembly tracking | BOMs, work orders and production costing (components + labour + overhead) are implemented. Routings/capacity remain. |
| 19 | Quality checks & equipment maintenance | Inspections with corrective actions, equipment, preventive maintenance with completion history are implemented. |
| 20 | Projects, tasks & timesheets | Implemented (Phase B): projects, task board, assignees, time entries, hours/labour summary. |
| 21 | Customer support & helpdesk | Implemented (Phase B): tickets, priority SLA, replies, overdue notifications, inbox linking. |
| 22 | Employees, attendance & leave | Stage 3 |
| 23 | Payroll, hiring & performance reviews | Stage 3 |
| 24 | Documents, e-signatures & company wiki | Stage 3 |
| 25 | Online storefront & customer portal | Stage 3 |
| 26 | Approvals, dashboards & permissions | Roles, branch boundaries, Settings, PO/expense approvals, notifications and audit log are implemented. Configurable per-action rules remain Stage 3. |

## Tenant boundaries

Companies are separate tenants. A signed session carries the selected company and role. Queries scope records by company. Staff can be assigned to branches; non-admin records are filtered to their assigned branch, while company owners and admins can view company-wide records. Keep every new record query scoped by both the authenticated company and, where applicable, branch before adding a module.

## Sequence

1. Stage 1 complete (Phase A). Email/WhatsApp delivery and official WhatsApp integration follow after provider configuration is available.
2. Stage 2 complete (Phase A): FIFO layers, returns, AP/AR aging + reconciliation, split tender/refunds/drawer, close checklist, production costing. Stock and money movements stay append-only and auditable.
3. Stage 3 modules 3/5/8/9/20/21 complete (Phase B) with per-company module activation. Remaining: HR/attendance, payroll/hiring, documents/e-signatures/wiki, storefront/portal, configurable approval rules.
