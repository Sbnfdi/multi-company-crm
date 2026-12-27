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

Then redeploy. The API now returns a clear JSON deployment message in the sign-in screen if Vercel serves an HTML error page in place of the API response.

## Current implementation

- Email/password account creation and sign-in; account creation also creates a private company workspace.
- Workspace membership roles, workspace switching, branch creation, branch membership assignment and branch-scoped access for staff records.
- Tenant-scoped contacts, sales opportunities, quotes, invoices, partial/full payment recording and a counter sale flow.
- Internal shared inbox record foundation. There is no live WhatsApp provider connection yet; connect an approved WhatsApp Business number, configure secrets and implement its verified webhook before sending or receiving WhatsApp messages.
- Owner dashboard and a responsive Stage 1 workspace shell with a custom Three.js scene on authentication.
- Currency values are stored as integer cents. Dashboard and lists are connected to database records.
- Stage 2 inventory foundation: tenant-scoped products, barcode/SKU fields, branch-aware warehouse balances, opening stock and append-only stock count adjustments with history and low-stock indicators.

## Rollout still to build

The proposal covers 26 modules. Stage 1 and the first inventory foundation in Stage 2 are implemented. Product-linked POS stock deduction, scanner workflows, purchase orders, supplier bills, expenses, full double-entry accounting, reporting, manufacturing, quality, maintenance, contracts, rentals, campaigns, project work, helpdesk, HR, payroll, document signing, customer portal and configurable approval rules remain future work. See [the rollout map](docs/ROADMAP.md).

Before production deployment, add automated tests, email verification and recovery, invitation delivery, rate limiting, a hardened session/cookie strategy, immutable financial audit events, invoice numbering/period controls, backups and restore drills, observability, provider webhook verification, and an external security review. Do not use the current foundation as a production accounting ledger.
