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
typed name + drawn signature + timestamp), storefront websites + customer
portal (every company adds its own storefront — more than one per company —
each with a separate public link at `/store/<slug>`: editable hero/reach/
why-us/offers/order-steps/partners/about sections, catalogue with categories,
pack sizes and specifications, quantity order requests without an account
becoming leads/opportunities tagged with the storefront, QR/share links and
visit/order stats; legacy `/?store=<slug>` links still work; customer magic
links at `/?portal=<token>` scoped to one customer with invoice PDFs and
ticket raising), and configurable approvals +
granular permissions (threshold rules for quote discount %, purchase orders,
expenses and payroll enforced in those flows, approval inbox with
no-self-approval, per-role view/edit matrix for all 24 modules in
Settings → Role permissions and the Approvals screen). Module activation
toggles cover 24 modules.

### Per-company WhatsApp / email / SMS credentials (Settings → Integrations)

Every company connects its **own** sending identity — its own WhatsApp
number, email address and SMS sender — in Settings → Integrations
(owner/admin only). Secret keys/tokens are encrypted at rest with
AES-256-GCM and are never returned by the API (only `••••last4` hints);
a blank key field on save keeps the saved value, and each channel has an
explicit "Remove saved keys" action plus a "Test connection" action
(WhatsApp does a read-only Meta phone-number lookup; a test message is
sent only to a recipient the admin types in, through the same delivery
queue). The delivery worker uses the sending company's credentials first
and falls back to the global Vercel env credentials below only when the
company saved none for that channel; a half-configured company channel
reports what is missing instead of mixing with env values. One webhook
URL (`https://<your-domain>/api/webhooks/whatsapp`) serves all companies:
incoming messages route by `phone_number_id` to that company's inbox,
verification accepts any company's verify token, and the HMAC signature
is checked with that company's app secret when set (else the env secret).

What each company needs:

- **WhatsApp:** its own Meta WhatsApp Business account + business number,
  the number's Phone number ID and a permanent access token; a verify
  token it chooses (entered identically in Meta and in Settings); app
  secret optional but recommended.
- **Email:** its own provider account (e.g. Resend/SendGrid/Mailgun), its
  domain verified with the provider (SPF/DKIM DNS records — the company's
  job), then the provider API URL + key and its from address/name.
  Generic HTTP API: Bearer key, JSON `{from, fromName, to, subject, text}`.
- **SMS:** its own SMS provider account with an approved sender ID/number,
  then the provider API URL + key and sender. Generic HTTP API: Bearer
  key, JSON `{from, to, text}`.

Server environment variables (Vercel only, names only — never commit values):

- `INTEGRATION_ENCRYPTION_KEY` — **recommended; set this in Vercel before
  companies save secrets.** A long random value (32+ characters) used to
  derive the credential-encryption key. Without it, a key derived from
  `JWT_SECRET` is used. Rotating `INTEGRATION_ENCRYPTION_KEY` (or
  `JWT_SECRET` when it is the fallback) makes saved company secrets
  undecryptable until each company re-enters them — the UI flags this as
  "re-enter credentials" instead of failing.
- `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` —
  optional global fallback WhatsApp credentials.
- `EMAIL_API_KEY` + `EMAIL_API_URL`, `SMS_API_KEY` + `SMS_API_URL` —
  optional global fallback email/SMS provider.
- `CRON_SECRET` — protects `POST /api/jobs/run`; Vercel Cron (daily 06:00
  UTC, see `vercel.json`) sends it automatically as a Bearer token. The job
  runs contract billing, follow-up automation, scheduled campaigns, SLA and
  renewal notifications, and the delivery-queue worker, idempotently across
  all companies. Without `CRON_SECRET` the endpoint returns 503.

## Rollout status

All 26 proposal modules are implemented (see [the rollout map](docs/ROADMAP.md)
for the per-module table). Honest limits: real WhatsApp/email/SMS delivery
needs each company's provider accounts/credentials above (code is complete
and mock-tested but untested against live providers; WhatsApp marketing
messages outside the 24-hour window need Meta-approved templates, and
email domain verification is each company's job); storefronts take order
requests without a payment gateway and use `/store/<slug>` links (a custom
domain per company still needs DNS/Vercel domain setup); e-signatures record name + drawn
signature + timestamp and are not a qualified/legal e-signature service;
deeper form/table text remains English (navigation, Settings, document
labels and Phase B/C headings are translated to Urdu/Arabic with RTL).

Run the API smoke suite with `npm run test:smoke` (isolated temp SQLite,
throwaway accounts). Before treating the ledger as production accounting, add
backups/restore drills, observability, provider webhook verification and an
external security review.

## Design (Phase E)

Fraunces display serif + Manrope UI (Noto Nastaliq/Naskh for Urdu/Arabic),
warm-neutral palette with a deep-ink sidebar, and each company's primary/
accent colours driving accents, active states, documents and the animated
Three.js orbital scene (auth hero + dashboard ambient, lazy-loaded,
reduced-motion and offscreen aware). Grouped, collapsible navigation,
animated KPI counters and view transitions keep the interface smooth;
layouts are responsive with a bottom nav on phones and full RTL mirroring.


## Staff login accounts (Phase F)

Owners/admins create staff logins in **Settings → Team & staff logins** (or
**Employees → Create login**): the system generates a unique username
(`firstname.lastname`, numbered on clash) and a one-time temporary password
shown on a printable credential slip. Staff sign in with username or email
and must set their own password on first sign-in. Roles include **HR**
(employees/attendance/leave/payroll/documents edit by default; settings,
integrations and team management stay owner/admin-only), suggested from the
employee's designation. Admins can change roles/branch access, reset
passwords (new temporary password, sessions invalidated), deactivate/reactivate
logins, and remove members; marking an employee as *left* deactivates their
login automatically. Email invitations still work as before.

## Role-based clean interface (Phase I)

Each employee sees **only the modules their role needs**: the sidebar,
mobile nav, dashboard cards/quick actions and search are filtered to the
role's allowed modules, and the API enforces the same view/edit permissions
server-side (403 for disallowed modules). Landing views: cashier → Point of
sale, HR → Employees, accountant → Accounting, sales → Opportunities,
owner/admin/manager/viewer/member → Overview. Defaults live in
`server/permissions.js`; admins adjust them per company in
**Settings → Role permissions** (pick a role, see "what this role sees",
tick view/edit — applies on the employee's next refresh). Settings, team
management and integrations are owner/admin-only and cannot be granted to
other roles; owners/admins always keep full access.

## ZATCA VAT (Phase G)

ZATCA VAT is **on by default at 15%** for every company: every new invoice
(manual, POS, contract billing, rental, quote conversion) automatically adds
VAT and prints a **ZATCA Phase 1 QR code** (TLV-encoded seller name, VAT
registration number, timestamp, total incl. VAT, VAT amount) on the print
view, PDF, POS receipt and customer portal. Quotes carry the same VAT.
Configure in **Settings → Tax / ZATCA VAT**: 15-digit VAT registration
number, seller legal name, rate, and whether prices already include VAT
(exclusive = VAT added on top; inclusive = VAT extracted). Zero-rated lines
(per-line tax rate 0) are supported; discounts reduce the taxable amount.
VAT collected posts to ledger account **2100 Tax payable (ZATCA VAT)** and
the **ZATCA VAT summary** (Operations) shows output VAT less credit-note
VAT = amount payable. VAT is **not** sent to ZATCA automatically — the
company files and pays through the ZATCA portal. This is Phase 1
(generation) only; Phase 2 Fatoora clearance/reporting is not included.
Companies that are not Saudi VAT-registered can turn ZATCA VAT off in
Settings and fall back to the legacy default tax rate.
