# Fieldnote · Multi-company business platform

React and Vite client, Express API and SQLite/Turso storage using `@libsql/client`.

## Local setup

1. Install Node.js 20+ and npm.
2. Copy `.env.example` to `.env` and set `JWT_SECRET` to a random value at least 32 characters long.
3. Run `npm install`, then `npm run dev`.
4. Open `http://localhost:5173`. Local SQLite is created at `data/crm.db`.

For Turso, set `TURSO_DATABASE_URL` to your `libsql://` database URL and `TURSO_AUTH_TOKEN` to its token. Keep credentials in the server environment.

## Vercel deployment

The Vercel rewrite forwards `/api/*` requests to the Node function in `api/index.js`, which restores the original path for the existing Express API; Vite builds the client to `dist`. In the Vercel project, use the repository root as the Root Directory and set these environment variables for the deployment environment:

- `TURSO_DATABASE_URL` — the persistent Turso database URL (not `file:`)
- `TURSO_AUTH_TOKEN` — the matching database token
- `JWT_SECRET` — a random value of at least 32 characters
- `APP_ORIGIN` — the deployed application origin used to build teammate invitation links (for example `https://your-app.vercel.app`)

Then redeploy. The API now returns a clear JSON deployment message in the sign-in screen if Vercel serves an HTML error page in place of the API response.

## Current implementation

- Email/password account creation and sign-in; account creation also creates a private company workspace.
- Workspace membership roles, workspace switching, branch creation, branch membership assignment and branch-scoped access for staff records.
- Tenant-scoped contacts, sales opportunities, quotes, invoices, partial/full payment recording and a counter sale flow.
- Lead-stage board, scheduled follow-ups and expiring, email-bound workspace invitation links that admins can share with teammates.
- Internal shared inbox record foundation. There is no live WhatsApp provider connection yet; connect an approved WhatsApp Business number, configure secrets and implement its verified webhook before sending or receiving WhatsApp messages.
- Owner dashboard and a responsive Stage 1 workspace shell with a custom Three.js scene on authentication.
- Per-company Settings (owner/admin only): display name, logo upload (PNG/JPEG/WebP up to 512 KB, stored in the database so it survives redeploys), primary/accent brand colours, language (English/Urdu/Arabic with RTL for Urdu/Arabic across navigation, Settings and document labels), currency code/symbol, date format, and invoice identity (address, phone, email, website, tax label, footer). Branding appears in the app shell and on printable quote/invoice views; new quotes/invoices use the company currency.
- Currency values are stored as integer cents. Dashboard and lists are connected to database records.
- Stage 2 operating modules: tenant-scoped products, barcode/SKU lookup, branch-aware warehouse balances and transfers, POS stock deduction and COGS posting, purchasing with partial receipts and weighted-average cost updates, supplier bills with received-quantity matching, payments, expense decisions, balanced journal entries, reversals, period close controls, budgets, trial balance, period P&L and balance-sheet summaries, cash-flow summaries, BOM work orders, quality checks and maintenance schedules.

## Phase A: Stage 1 + 2 controls (complete)

Assignment + in-app notifications (bell, mark read), per-company default tax
rate with per-line overrides on quotes/invoices/POS and a tax-payable ledger
account, credit notes, invoice reminder queue, downloadable branded
quote/invoice PDFs with a verification QR code, POS split tender / refunds /
receipts / cash-drawer reconciliation, stock reservations, customer
returns/exchanges, FIFO cost layers (legacy stock falls back to
weighted-average cost), low-stock alerts, purchase-order approval threshold,
vendor reconciliation, expense receipt photos + category policy limits, CSV
report exports, immutable audit log, period-close checklist, production
costing, quality corrective actions, preventive-maintenance history, camera
barcode scanning (BarcodeDetector with manual fallback), auth/API rate
limiting, security headers, and password-reset + email-verification token
flows. Email/WhatsApp *delivery* is queued as `pending_provider` until a
provider is connected; the records, endpoints and UI are complete.

## Phase B: Stage 3 modules 3/5/8/9/20/21 (complete)

Recurring contracts with idempotent billing runs (catch-up periods bill once,
invoices carry tax, renewal reminders queue + notify), rentals & bookings
(resources, overlap prevention, deposits refund/forfeit, check-out/return,
booking-to-invoice), email/SMS/WhatsApp campaigns (audience by stage/tag,
merge fields, per-channel contact opt-outs respected, per-recipient queue
with dedupe, scheduled campaigns processed by the automation run),
follow-up automation rules (quote unanswered, invoice overdue, sale
completed, lead idle — idempotent actions creating follow-ups,
notifications and queued messages), projects/tasks/timesheets (assignees,
status board, time entries, hours + labour-cost summary), and helpdesk
(tickets with priority SLA deadlines, public/internal replies, overdue-SLA
notifications, inbox-thread linking). Per-company module activation in
Settings: disabled modules hide from navigation and their API returns 403;
Settings itself always stays available. All sending remains
`pending_provider` in the delivery queue until a provider is connected.

## Rollout still to build

The proposal covers 26 modules. Stage 1, Stage 2 and Stage 3 modules
3/5/8/9/20/21 are complete. Remaining: HR/attendance, payroll/hiring,
documents/e-signatures/wiki, storefront/customer portal and configurable
approval rules. WhatsApp and email delivery need provider credentials and
verified domain setup. See [the rollout map](docs/ROADMAP.md).

Run the API smoke suite with `npm run test:smoke` (isolated temp SQLite,
throwaway accounts). Before treating the ledger as production accounting, add
backups/restore drills, observability, provider webhook verification and an
external security review.
