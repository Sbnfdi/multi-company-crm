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
- Shared team inbox with a WhatsApp Cloud API webhook (verification challenge, optional app-secret signature check, incoming messages matched to contacts/threads) and a delivery-queue worker. Real sending activates when the provider environment variables below are set in Vercel; until then messages stay `pending_provider`.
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

## Phase C: complete suite — modules 22–26 (complete)

Employees/attendance/leave (directory with linked user accounts, shifts,
check-in/out, monthly summary, leave types/requests with manager approval),
payroll/hiring/reviews (job openings, applicant pipeline, monthly payroll run
from salary minus absent/half-day/unpaid-leave deductions plus approved
expense reimbursements, branded payslip PDFs, payroll + payment journals,
performance reviews), documents/e-sign/wiki (folders, validated uploads up to
512 KB or links, searchable markdown-lite wiki, token signing links capturing
typed name + drawn signature + timestamp), online storefront + customer
portal (public branded catalog at `/?store=<slug>`, order requests become
leads/opportunities, customer magic links at `/?portal=<token>` scoped to one
customer with invoice PDFs and ticket raising), and configurable approvals +
granular permissions (threshold rules for quote discount %, purchase orders,
expenses and payroll enforced in those flows, approval inbox with
no-self-approval, per-role view/edit matrix for the Phase C modules in
Settings → Role permissions and the Approvals screen). Module activation
toggles now cover 24 modules. The sidebar rollout card reads
"All 26 modules · Complete".

### Provider environment variables (Vercel only — never in the database)

Non-secret provider config (WhatsApp number + phone number ID, email from
address/name, SMS sender) is per company in Settings → Integrations. Secret
tokens are read only from server environment variables; the Integrations
screen shows connected/not-connected without exposing values:

- `WHATSAPP_ACCESS_TOKEN` — Meta WhatsApp Cloud API access token (sending)
- `WHATSAPP_VERIFY_TOKEN` — webhook verification token you choose in Meta
- `WHATSAPP_APP_SECRET` — optional; enables webhook signature verification
- `EMAIL_API_KEY` + `EMAIL_API_URL` — generic email HTTP API (Bearer auth,
  JSON `{from, fromName, to, subject, text}`)
- `SMS_API_KEY` + `SMS_API_URL` — generic SMS HTTP API (Bearer auth,
  JSON `{from, to, text}`)
- `CRON_SECRET` — protects `POST /api/jobs/run`; Vercel Cron (daily 06:00
  UTC, see `vercel.json`) sends it automatically as a Bearer token. The job
  runs contract billing, follow-up automation, scheduled campaigns, SLA and
  renewal notifications, and the delivery-queue worker, idempotently across
  all companies. Without `CRON_SECRET` the endpoint returns 503.

WhatsApp webhook URL to register in Meta:
`https://<your-domain>/api/webhooks/whatsapp`.

## Rollout status

All 26 proposal modules are implemented (see [the rollout map](docs/ROADMAP.md)
for the per-module table). Honest limits: real WhatsApp/email/SMS delivery
needs the provider accounts and environment variables above (code is
complete but untested against live providers); the storefront takes order
requests without a payment gateway; e-signatures record name + drawn
signature + timestamp and are not a qualified/legal e-signature service;
deeper form/table text remains English (navigation, Settings, document
labels and Phase B/C headings are translated to Urdu/Arabic with RTL).

Run the API smoke suite with `npm run test:smoke` (isolated temp SQLite,
throwaway accounts). Before treating the ledger as production accounting, add
backups/restore drills, observability, provider webhook verification and an
external security review.
