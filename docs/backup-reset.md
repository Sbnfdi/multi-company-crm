# Backup, fresh-start reset & restore (Phase 1B)

Owner-only tooling in **Settings → Backup, fresh-start reset & restore**
(visible only when your role in the current company is `owner`).

## Scope

Every operation covers exactly the companies where you hold an active
**owner** membership. Companies you do not own are never exported, zeroed or
restored; the preview/export manifest only report how many were excluded
(`excludedCompanyCount`). Admins and staff get `403` on every endpoint.

Endpoints (all `owner` role in the current company required):

| Endpoint | Purpose |
|---|---|
| `GET /api/backup/preview` | Owned companies, per-table row counts, preserved/zeroed/unclassified lists, last backup time |
| `POST /api/backup/export` | Downloadable JSON: `{ manifest, tables }` for **all** your companies |
| `POST /api/backup/reset` | Zero business data (guards below) |
| `POST /api/backup/restore` | Replace business data from a backup file (atomic) |

## Backup export

- Every table is discovered live from the schema, so new modules are included
  automatically. Rows are scoped to your companies (child tables without
  `company_id` scope through their parent).
- `manifest` carries: format/version, `exportedAt`, `exportedBy`,
  `schemaVersion`, company list, `excludedCompanyCount`, per-table row
  counts, total rows, preserved/zeroed/unclassified lists, excluded tables,
  redacted columns and notes.
- **Secrets are redacted to `null`:** `users.password_hash`, every
  `token_hash` / `key_hash`, and every `*_enc` column (WhatsApp/email/SMS
  integration secrets, Moyasar/Stripe keys, ZATCA private key + CSID
  tokens/secrets). Display hints (last 4 chars) remain.
- The file still contains **all business data**, including document file
  contents — keep it private.
- Export reads table-by-table, not as a point-in-time snapshot: export while
  the system is quiet. An audit entry (`backup_export`) is written per company.

## Fresh-start reset

Guards, all server-validated:

1. Caller is `owner` of the current company (else 403).
2. Body `confirmPhrase` must exactly equal `RESET ALL DATA` (case-sensitive;
   surrounding whitespace trimmed).
3. A backup export by the same owner within the last **60 minutes** must
   exist (audit-log evidence), unless `overrideNoBackup: true` is sent
   explicitly (the UI shows that checkbox only when no fresh backup exists).

The delete runs as **one atomic batch** in FK-safe order (children first);
a failure changes nothing. Response reports deleted counts per table.
An audit entry (`data_reset`, with counts) is written per company and
survives the reset.

### Preserved (never deleted)

`companies`, `users` (logins/passwords), `memberships` (roles),
`branches`, `branch_memberships`, `company_settings`, `company_modules`,
`role_permissions`, `approval_rules`, `integration_settings`,
`payment_gateway_settings`, `zatca_phase2_settings` (including the ICV/hash
chain head, so ZATCA numbering continues legally), `hr_payroll_settings`,
`accounts` (chart of accounts; balances derive from journals),
`warehouses`, `storefronts`, `storefront_slug_redirects`, `shifts`,
`leave_types`, `automation_rules`, `commission_rules`, `rentable_resources`,
`equipment`, `document_folders`, `wiki_pages`, `biometric_api_keys`,
`schema_migrations`, `company_name_guards` (duplicate-company name
protection). Storefront `visit_count` is reset to 0.

### Zeroed (deleted for your companies)

`contacts`, `opportunities`, `follow_ups`, `inbox_threads`,
`inbox_messages`, `activities`, `quotes`, `quote_lines`, `invoices`,
`invoice_lines`, `payments`, `credit_notes`, `pos_drawer_sessions`,
`pos_refunds`, `pos_stock_exceptions`, `products`, `stock_movements`,
`stock_batches`, `stock_serials`, `stock_allocations`,
`stock_reservations`, `cost_layers`, `barcode_sequences`, `suppliers`,
`purchase_orders`, `purchase_order_lines`, `supplier_bills`,
`supplier_bill_lines`, `supplier_bill_payments`, `expenses`,
`journal_entries`, `journal_lines`, `accounting_periods`, `budgets`,
`bills_of_materials`, `bom_components`, `work_orders`, `quality_checks`,
`quality_actions`, `maintenance_orders`, `maintenance_history`,
`contracts`, `contract_billing_runs`, `recurring_invoice_schedules`,
`recurring_invoice_runs`, `installment_plans`, `installments`,
`installment_allocations`, `commission_events`, `commission_payouts`,
`sales_targets`, `bookings`, `campaigns`, `automation_runs`, `projects`,
`project_tasks`, `time_entries`, `helpdesk_tickets`, `ticket_replies`,
`employees`, `attendance`, `attendance_punches`, `leave_requests`,
`job_openings`, `applicants`, `payroll_runs`, `payslips`,
`performance_reviews`, `documents`, `signature_requests`, `portal_tokens`,
`storefront_orders`, `storefront_products`, `approval_requests`,
`notifications`, `delivery_queue`, `invoice_payment_links`,
`invoice_payment_reminders`, `payment_attempts`, `zatca_documents`,
`whatsapp_message_dedupe`, `workspace_invitations`, `auth_tokens`, and
`audit_log` **except** `backup_export` / `data_reset` / `backup_restore`
entries.

Consequences to know: employees are deleted (logins are not — recreate
employee records; biometric keys survive, punches do not), pending
invitations and all portal/payment/signature links die, document files are
deleted (folders and wiki stay), document numbering restarts (next invoice
is `INV-00001` again — ZATCA ICV still continues from the preserved chain).

### Unclassified tables

A future table in neither list is exported if it can be company-scoped but
is **never deleted or restored** until classified in `server/backup.js`.
Preview/reset/restore responses name unclassified tables as a warning.

## Restore

- Guard: owner + exact phrase `RESTORE BACKUP DATA`.
- Replaces **only zeroed business tables** for companies that are both in
  the backup and owned by you (others are reported as skipped). Current
  logins, settings, structure and encrypted secrets are kept — that is why
  the backup needs no password hashes or secret keys. Implication: a backup
  cannot recreate a deleted company/user or recover a lost password/secret;
  it is a business-data rollback for companies that still exist.
- One atomic batch (zero + re-insert parents-first): any failure rolls back
  and changes nothing. Rows referencing missing companies/parents are
  skipped and counted in the response.
- Token-bearing rows (invitations, portal/payment links, signature
  requests) come back with a fresh random hash and revoked/expired status —
  old links stay dead. `auth_tokens` are not restored.
- Upload size: the API accepts up to 50 MB, but the hosting platform
  (Vercel) caps request bodies around 4.5 MB, so very large backups
  (many document files) may not restore through the UI.
- An audit entry (`backup_restore`, with counts) is written per company.

## Tests

`npm run test:backup-reset` — temp-DB end-to-end: two owned companies plus
an unowned third, seeded across modules; export counts/content/redaction,
non-owner 403s, wrong-phrase and no-fresh-backup blocks, reset
preserved/zeroed verification, login after reset, restore round-trip, and
the unclassified-table safety behaviour.
