import { createClient } from '@libsql/client';
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeCompanyName } from './company-dedupe.js';

const url = process.env.TURSO_DATABASE_URL || 'file:./data/crm.db';
if (process.env.VERCEL && url.startsWith('file:')) throw new Error('Vercel requires TURSO_DATABASE_URL and TURSO_AUTH_TOKEN for persistent data.');
if (process.env.VERCEL && !process.env.TURSO_AUTH_TOKEN) throw new Error('TURSO_AUTH_TOKEN is required on Vercel.');
if (url.startsWith('file:')) fs.mkdirSync(path.dirname(path.resolve(url.slice(5))), { recursive: true });
export const db = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });

// Bump this whenever the migration suite below changes. Once a database is
// stamped with the current version, cold starts skip the whole suite: it is
// ~100 sequential round trips to Turso, which made serverless cold starts
// take several seconds and intermittently blow the function time limit
// (Vercel then returns an HTML error page, and the app shows "Failed to
// fetch" / "returned a web page instead of API JSON").
export const SCHEMA_VERSION = 'schema_init_v20';

export async function initializeDatabase() {
  try {
    const stamped = await db.execute({
      sql: 'SELECT key FROM schema_migrations WHERE key = ?',
      args: [SCHEMA_VERSION]
    });
    if (stamped.rows.length) return;
  } catch {
    // schema_migrations does not exist yet (fresh database): run everything.
  }
  await runSchemaMigrations();
  await db.execute({
    sql: 'INSERT OR IGNORE INTO schema_migrations(key) VALUES(?)',
    args: [SCHEMA_VERSION]
  });
}

async function runSchemaMigrations() {
  await db.execute('PRAGMA foreign_keys = ON');
  await db.batch([
    `CREATE TABLE IF NOT EXISTS companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, username TEXT COLLATE NOCASE, password_hash TEXT NOT NULL, name TEXT NOT NULL, must_change_password INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, token_version INTEGER NOT NULL DEFAULT 0, last_login_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS memberships (company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'owner' CHECK(role IN ('owner','admin','manager','hr','sales','cashier','accountant','viewer','member')), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(company_id,user_id))`,
    `CREATE TABLE IF NOT EXISTS workspace_invitations (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, email TEXT NOT NULL COLLATE NOCASE, role TEXT NOT NULL CHECK(role IN ('admin','manager','hr','sales','cashier','accountant','viewer','member')), token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, accepted_at TEXT, revoked_at TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_invites_company_email ON workspace_invitations(company_id,email,created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS contacts (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, name TEXT NOT NULL, email TEXT, phone TEXT, organization TEXT, stage TEXT NOT NULL DEFAULT 'lead', notes TEXT, owner_id TEXT REFERENCES users(id), branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_contacts_company ON contacts(company_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS opportunities (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, title TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0, stage TEXT NOT NULL DEFAULT 'lead', expected_close TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_opportunities_company ON opportunities(company_id, stage)`,
    `CREATE TABLE IF NOT EXISTS branches (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, name TEXT NOT NULL, address TEXT, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,name))`,
    `CREATE TABLE IF NOT EXISTS branch_memberships (branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY(branch_id,user_id))`,
    `CREATE TABLE IF NOT EXISTS company_modules (company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, module_key TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(company_id,module_key))`,
    // Per-company branding/settings. CREATE TABLE IF NOT EXISTS keeps this
    // idempotent against the existing production Turso database: first run
    // after deploy adds the empty table, later runs are no-ops, and companies
    // without a row simply get defaults from the API.
    `CREATE TABLE IF NOT EXISTS company_settings (company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE, display_name TEXT, logo_data_url TEXT, primary_color TEXT NOT NULL DEFAULT '#405c3d', accent_color TEXT NOT NULL DEFAULT '#c5dda9', language TEXT NOT NULL DEFAULT 'en' CHECK(language IN ('en','ur','ar')), currency_code TEXT NOT NULL DEFAULT 'SAR', currency_symbol TEXT NOT NULL DEFAULT 'ر.س', date_format TEXT NOT NULL DEFAULT 'DD MMM YYYY', invoice_footer TEXT NOT NULL DEFAULT '', tax_label TEXT NOT NULL DEFAULT 'Tax', address TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', website TEXT NOT NULL DEFAULT '', updated_by TEXT REFERENCES users(id), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS quotes (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, contact_id TEXT, number TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','sent','accepted','declined','converted')), currency TEXT NOT NULL DEFAULT 'SAR', subtotal INTEGER NOT NULL DEFAULT 0, discount INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, valid_until TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number), FOREIGN KEY(contact_id) REFERENCES contacts(id) ON DELETE SET NULL)`,
    `CREATE TABLE IF NOT EXISTS quote_lines (id TEXT PRIMARY KEY, quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE, description TEXT NOT NULL, quantity REAL NOT NULL CHECK(quantity>0), unit_price INTEGER NOT NULL CHECK(unit_price>=0), line_total INTEGER NOT NULL CHECK(line_total>=0))`,
    `CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, contact_id TEXT, quote_id TEXT REFERENCES quotes(id) ON DELETE SET NULL, number TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'invoice' CHECK(source IN ('invoice','pos')), status TEXT NOT NULL DEFAULT 'unpaid' CHECK(status IN ('unpaid','partial','paid','void')), currency TEXT NOT NULL DEFAULT 'SAR', subtotal INTEGER NOT NULL DEFAULT 0, discount INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, due_date TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number), FOREIGN KEY(contact_id) REFERENCES contacts(id) ON DELETE SET NULL)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_quote_unique ON invoices(quote_id) WHERE quote_id IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS invoice_lines (id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, description TEXT NOT NULL, quantity REAL NOT NULL CHECK(quantity>0), unit_price INTEGER NOT NULL CHECK(unit_price>=0), line_total INTEGER NOT NULL CHECK(line_total>=0))`,
    `CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, amount INTEGER NOT NULL CHECK(amount>0), method TEXT NOT NULL CHECK(method IN ('cash','card','bank','other')), reference TEXT, received_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS inbox_threads (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, contact_id TEXT, channel TEXT NOT NULL DEFAULT 'manual' CHECK(channel IN ('manual','whatsapp','email','web')), subject TEXT, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','pending','closed')), assigned_to TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY(contact_id) REFERENCES contacts(id) ON DELETE SET NULL)`,
    `CREATE TABLE IF NOT EXISTS inbox_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES inbox_threads(id) ON DELETE CASCADE, sender_type TEXT NOT NULL CHECK(sender_type IN ('customer','staff','system')), sender_id TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS activities (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, user_id TEXT REFERENCES users(id) ON DELETE SET NULL, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, kind TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS follow_ups (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', due_on TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','completed','cancelled')), created_by TEXT REFERENCES users(id), completed_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_followups_due ON follow_ups(company_id,status,due_on)`,
    `CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, sku TEXT, barcode TEXT, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT 'each', cost_price INTEGER NOT NULL DEFAULT 0 CHECK(cost_price>=0), sale_price INTEGER NOT NULL DEFAULT 0 CHECK(sale_price>=0), reorder_point REAL NOT NULL DEFAULT 0 CHECK(reorder_point>=0), is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,sku), UNIQUE(company_id,barcode))`,
    `CREATE INDEX IF NOT EXISTS idx_products_company ON products(company_id,name)`,
    `CREATE TABLE IF NOT EXISTS barcode_sequences (company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE, last_sequence INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS warehouses (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, name TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,name))`,
    `CREATE TABLE IF NOT EXISTS stock_movements (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, product_id TEXT NOT NULL REFERENCES products(id), warehouse_id TEXT NOT NULL REFERENCES warehouses(id), branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, quantity REAL NOT NULL CHECK(quantity<>0), kind TEXT NOT NULL CHECK(kind IN ('opening','adjustment','receipt','sale','transfer_in','transfer_out')), note TEXT NOT NULL DEFAULT '', reference TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)` ,
    `CREATE INDEX IF NOT EXISTS idx_stock_company_product ON stock_movements(company_id,product_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_warehouse ON stock_movements(company_id,warehouse_id,created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS suppliers (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, name TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', payment_terms TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,name))`,
    `CREATE TABLE IF NOT EXISTS purchase_orders (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, supplier_id TEXT NOT NULL REFERENCES suppliers(id), number TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','ordered','received','cancelled')), note TEXT NOT NULL DEFAULT '', total INTEGER NOT NULL DEFAULT 0, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number))`,
    `CREATE TABLE IF NOT EXISTS purchase_order_lines (id TEXT PRIMARY KEY, purchase_order_id TEXT NOT NULL REFERENCES purchase_orders(id), product_id TEXT NOT NULL REFERENCES products(id), quantity REAL NOT NULL CHECK(quantity>0), received_quantity REAL NOT NULL DEFAULT 0 CHECK(received_quantity>=0), unit_cost INTEGER NOT NULL CHECK(unit_cost>=0), line_total INTEGER NOT NULL CHECK(line_total>=0))`,
    `CREATE TABLE IF NOT EXISTS supplier_bills (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, supplier_id TEXT NOT NULL REFERENCES suppliers(id), purchase_order_id TEXT REFERENCES purchase_orders(id), number TEXT NOT NULL, vendor_reference TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','partial','paid','void')), due_date TEXT, total INTEGER NOT NULL CHECK(total>=0), paid INTEGER NOT NULL DEFAULT 0 CHECK(paid>=0), created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number))`,
    `CREATE TABLE IF NOT EXISTS supplier_bill_lines (id TEXT PRIMARY KEY, supplier_bill_id TEXT NOT NULL REFERENCES supplier_bills(id), product_id TEXT REFERENCES products(id), description TEXT NOT NULL, quantity REAL NOT NULL CHECK(quantity>0), unit_cost INTEGER NOT NULL CHECK(unit_cost>=0), line_total INTEGER NOT NULL CHECK(line_total>=0))`,
    `CREATE TABLE IF NOT EXISTS supplier_bill_payments (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, supplier_bill_id TEXT NOT NULL REFERENCES supplier_bills(id), amount INTEGER NOT NULL CHECK(amount>0), method TEXT NOT NULL DEFAULT 'bank', reference TEXT NOT NULL DEFAULT '', paid_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS expenses (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, category TEXT NOT NULL, memo TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount>0), occurred_on TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','paid')), submitted_by TEXT REFERENCES users(id), approved_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, code TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('asset','liability','equity','revenue','expense')), is_system INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, UNIQUE(company_id,code))`,
    `CREATE TABLE IF NOT EXISTS journal_entries (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, entry_date TEXT NOT NULL, description TEXT NOT NULL, source_type TEXT NOT NULL DEFAULT 'manual', source_id TEXT, status TEXT NOT NULL DEFAULT 'posted' CHECK(status IN ('draft','posted')), created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, posted_at TEXT, UNIQUE(company_id,source_type,source_id))`,
    `CREATE TABLE IF NOT EXISTS journal_lines (id TEXT PRIMARY KEY, journal_entry_id TEXT NOT NULL REFERENCES journal_entries(id), account_id TEXT NOT NULL REFERENCES accounts(id), debit INTEGER NOT NULL DEFAULT 0 CHECK(debit>=0), credit INTEGER NOT NULL DEFAULT 0 CHECK(credit>=0), memo TEXT NOT NULL DEFAULT '', CHECK((debit>0 AND credit=0) OR (credit>0 AND debit=0)))`,
    `CREATE INDEX IF NOT EXISTS idx_journals_company_date ON journal_entries(company_id,entry_date DESC)`,
    `CREATE TABLE IF NOT EXISTS accounting_periods (company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, month TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')), closed_at TEXT, closed_by TEXT REFERENCES users(id), reopened_at TEXT, reopened_by TEXT REFERENCES users(id), PRIMARY KEY(company_id,month))`,
    `CREATE TABLE IF NOT EXISTS budgets (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, account_id TEXT NOT NULL REFERENCES accounts(id), month TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount>=0), created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,account_id,month))`,
    `CREATE TABLE IF NOT EXISTS bills_of_materials (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, product_id TEXT NOT NULL REFERENCES products(id), version TEXT NOT NULL DEFAULT '1', is_active INTEGER NOT NULL DEFAULT 1, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,product_id,version))`,
    `CREATE TABLE IF NOT EXISTS bom_components (id TEXT PRIMARY KEY, bom_id TEXT NOT NULL REFERENCES bills_of_materials(id), product_id TEXT NOT NULL REFERENCES products(id), quantity REAL NOT NULL CHECK(quantity>0), UNIQUE(bom_id,product_id))`,
    `CREATE TABLE IF NOT EXISTS work_orders (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, bom_id TEXT NOT NULL REFERENCES bills_of_materials(id), product_id TEXT NOT NULL REFERENCES products(id), warehouse_id TEXT NOT NULL REFERENCES warehouses(id), number TEXT NOT NULL, quantity REAL NOT NULL CHECK(quantity>0), status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','in_progress','completed','cancelled')), created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, completed_at TEXT, UNIQUE(company_id,number))`,
    `CREATE TABLE IF NOT EXISTS quality_checks (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, subject_type TEXT NOT NULL CHECK(subject_type IN ('product','work_order','purchase_order')), subject_id TEXT NOT NULL, result TEXT NOT NULL CHECK(result IN ('pass','fail','conditional')), details TEXT NOT NULL, inspected_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS equipment (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, name TEXT NOT NULL, serial_number TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS maintenance_orders (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, equipment_id TEXT NOT NULL REFERENCES equipment(id), title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled','in_progress','completed','cancelled')), scheduled_for TEXT NOT NULL, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, completed_at TEXT)`

    ,`CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', link_view TEXT NOT NULL DEFAULT '', dedupe_key TEXT, read_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,user_id,dedupe_key))`
    ,`CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(company_id,user_id,read_at,created_at DESC)`
    ,`CREATE TABLE IF NOT EXISTS credit_notes (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, invoice_id TEXT NOT NULL REFERENCES invoices(id), number TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount>0), tax_amount INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'issued' CHECK(status IN ('issued','applied','void')), restock INTEGER NOT NULL DEFAULT 0, created_by TEXT REFERENCES users(id), applied_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number))`
    ,`CREATE TABLE IF NOT EXISTS delivery_queue (id TEXT PRIMARY KEY, company_id TEXT REFERENCES companies(id) ON DELETE CASCADE, channel TEXT NOT NULL CHECK(channel IN ('email','whatsapp','sms')), recipient TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT '', reference_id TEXT, status TEXT NOT NULL DEFAULT 'pending_provider' CHECK(status IN ('pending_provider','sent','failed')), created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS pos_drawer_sessions (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, opened_by TEXT REFERENCES users(id), opening_cash INTEGER NOT NULL DEFAULT 0, expected_cash INTEGER, counted_cash INTEGER, variance INTEGER, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')), opened_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, closed_at TEXT, closed_by TEXT REFERENCES users(id), note TEXT NOT NULL DEFAULT '')`
    ,`CREATE TABLE IF NOT EXISTS pos_refunds (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, invoice_id TEXT NOT NULL REFERENCES invoices(id), amount INTEGER NOT NULL CHECK(amount>0), method TEXT NOT NULL DEFAULT 'cash', reason TEXT NOT NULL DEFAULT '', restocked INTEGER NOT NULL DEFAULT 0, drawer_session_id TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS stock_reservations (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, product_id TEXT NOT NULL REFERENCES products(id), warehouse_id TEXT NOT NULL REFERENCES warehouses(id), quantity REAL NOT NULL CHECK(quantity>0), reference_type TEXT NOT NULL DEFAULT 'manual', reference_id TEXT, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','released','fulfilled')), created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, resolved_at TEXT)`
    ,`CREATE TABLE IF NOT EXISTS cost_layers (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, product_id TEXT NOT NULL REFERENCES products(id), warehouse_id TEXT NOT NULL REFERENCES warehouses(id), quantity_remaining REAL NOT NULL, unit_cost INTEGER NOT NULL CHECK(unit_cost>=0), source TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE INDEX IF NOT EXISTS idx_cost_layers_fifo ON cost_layers(company_id,product_id,warehouse_id,created_at)`
    ,`CREATE TABLE IF NOT EXISTS approval_requests (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, kind TEXT NOT NULL, reference_id TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')), requested_by TEXT REFERENCES users(id), decided_by TEXT REFERENCES users(id), decision_note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, decided_at TEXT)`
    ,`CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, user_id TEXT REFERENCES users(id), action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT, details TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE INDEX IF NOT EXISTS idx_audit_company ON audit_log(company_id,created_at DESC)`
    ,`CREATE TABLE IF NOT EXISTS auth_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK(kind IN ('password_reset','email_verify')), token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS maintenance_history (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, maintenance_order_id TEXT NOT NULL REFERENCES maintenance_orders(id), equipment_id TEXT NOT NULL REFERENCES equipment(id), completed_by TEXT REFERENCES users(id), note TEXT NOT NULL DEFAULT '', completed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, next_due TEXT)`
    ,`CREATE TABLE IF NOT EXISTS quality_actions (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, quality_check_id TEXT NOT NULL REFERENCES quality_checks(id), action TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')), created_by TEXT REFERENCES users(id), resolved_by TEXT REFERENCES users(id), resolved_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`


    // Phase B: Stage 3 modules 3/5/8/9/20/21. Idempotent CREATE TABLE IF NOT
    // EXISTS, safe against the existing production Turso database.
    ,`CREATE TABLE IF NOT EXISTS contracts (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, number TEXT NOT NULL, title TEXT NOT NULL, cycle TEXT NOT NULL DEFAULT 'monthly' CHECK(cycle IN ('monthly','quarterly','yearly')), amount INTEGER NOT NULL CHECK(amount>=0), tax_rate_bps INTEGER NOT NULL DEFAULT 0, lines_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','cancelled')), start_date TEXT NOT NULL, next_billing_date TEXT NOT NULL, renewal_date TEXT, last_billed_period TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number))`
    ,`CREATE INDEX IF NOT EXISTS idx_contracts_due ON contracts(company_id,status,next_billing_date)`
    ,`CREATE TABLE IF NOT EXISTS contract_billing_runs (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE CASCADE, period TEXT NOT NULL, invoice_id TEXT REFERENCES invoices(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,contract_id,period))`
    ,`CREATE TABLE IF NOT EXISTS rentable_resources (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'equipment' CHECK(kind IN ('equipment','space','service')), rate_per_day INTEGER NOT NULL DEFAULT 0 CHECK(rate_per_day>=0), deposit_amount INTEGER NOT NULL DEFAULT 0 CHECK(deposit_amount>=0), status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available','maintenance','retired')), created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS bookings (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, resource_id TEXT NOT NULL REFERENCES rentable_resources(id), contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, number TEXT NOT NULL, start_at TEXT NOT NULL, end_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'booked' CHECK(status IN ('booked','checked_out','returned','cancelled')), deposit_amount INTEGER NOT NULL DEFAULT 0, deposit_status TEXT NOT NULL DEFAULT 'held' CHECK(deposit_status IN ('none','held','refunded','forfeited','partial')), deposit_settled INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, invoice_id TEXT REFERENCES invoices(id), checked_out_at TEXT, returned_at TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number))`
    ,`CREATE INDEX IF NOT EXISTS idx_bookings_resource ON bookings(company_id,resource_id,start_at,end_at)`
    ,`CREATE TABLE IF NOT EXISTS campaigns (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, name TEXT NOT NULL, channel TEXT NOT NULL CHECK(channel IN ('email','sms','whatsapp')), subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, audience_stage TEXT NOT NULL DEFAULT '', audience_tag TEXT NOT NULL DEFAULT '', scheduled_at TEXT, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','queued','cancelled')), created_by TEXT REFERENCES users(id), sent_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS automation_rules (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, name TEXT NOT NULL, trigger TEXT NOT NULL CHECK(trigger IN ('quote_unanswered','invoice_overdue','sale_completed','lead_idle')), days INTEGER NOT NULL DEFAULT 3 CHECK(days>=0), channel TEXT NOT NULL DEFAULT 'email' CHECK(channel IN ('email','sms','whatsapp','none')), template TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS automation_runs (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, rule_id TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE, trigger_key TEXT NOT NULL, action TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,rule_id,trigger_key))`
    ,`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','on_hold','completed','cancelled')), budget INTEGER NOT NULL DEFAULT 0, hourly_rate INTEGER NOT NULL DEFAULT 0, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS project_tasks (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('todo','in_progress','done')), assignee_id TEXT REFERENCES users(id), due_on TEXT, created_by TEXT REFERENCES users(id), completed_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS time_entries (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, task_id TEXT REFERENCES project_tasks(id) ON DELETE SET NULL, user_id TEXT NOT NULL REFERENCES users(id), minutes INTEGER NOT NULL CHECK(minutes>0), note TEXT NOT NULL DEFAULT '', worked_on TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS helpdesk_tickets (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, inbox_thread_id TEXT REFERENCES inbox_threads(id) ON DELETE SET NULL, number TEXT NOT NULL, subject TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')), category TEXT NOT NULL DEFAULT 'general', status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','waiting','resolved','closed')), assignee_id TEXT REFERENCES users(id), sla_due_at TEXT, resolved_at TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number))`
    ,`CREATE TABLE IF NOT EXISTS ticket_replies (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, ticket_id TEXT NOT NULL REFERENCES helpdesk_tickets(id) ON DELETE CASCADE, author_id TEXT REFERENCES users(id), visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','internal')), body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`

    // Phase C: modules 22-26 + integrations. CREATE TABLE IF NOT EXISTS keeps
    // this idempotent against the existing production Turso database.
    ,`CREATE TABLE IF NOT EXISTS employees (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, user_id TEXT REFERENCES users(id) ON DELETE SET NULL, name TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', department TEXT NOT NULL DEFAULT '', designation TEXT NOT NULL DEFAULT '', shift_id TEXT, monthly_salary INTEGER NOT NULL DEFAULT 0 CHECK(monthly_salary>=0), joined_on TEXT, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','on_leave','left')), documents_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS shifts (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, name TEXT NOT NULL, starts_at TEXT NOT NULL DEFAULT '09:00', ends_at TEXT NOT NULL DEFAULT '17:00', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS attendance (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE, work_date TEXT NOT NULL, check_in TEXT, check_out TEXT, status TEXT NOT NULL DEFAULT 'present' CHECK(status IN ('present','absent','half_day','leave')), note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,employee_id,work_date))`
    ,`CREATE TABLE IF NOT EXISTS leave_types (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, name TEXT NOT NULL, days_per_year INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS leave_requests (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE, leave_type_id TEXT REFERENCES leave_types(id) ON DELETE SET NULL, starts_on TEXT NOT NULL, ends_on TEXT NOT NULL, days REAL NOT NULL DEFAULT 1, reason TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','cancelled')), decided_by TEXT REFERENCES users(id), decided_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS job_openings (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, title TEXT NOT NULL, department TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed','filled')), created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS applicants (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, opening_id TEXT NOT NULL REFERENCES job_openings(id) ON DELETE CASCADE, name TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', stage TEXT NOT NULL DEFAULT 'applied' CHECK(stage IN ('applied','screening','interview','offer','hired','rejected')), notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS payroll_runs (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, month TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','posted','paid')), total_gross INTEGER NOT NULL DEFAULT 0, total_deductions INTEGER NOT NULL DEFAULT 0, total_net INTEGER NOT NULL DEFAULT 0, journal_entry_id TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, posted_at TEXT, UNIQUE(company_id,month))`
    ,`CREATE TABLE IF NOT EXISTS payslips (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, payroll_run_id TEXT NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE, employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE, gross INTEGER NOT NULL DEFAULT 0, deductions INTEGER NOT NULL DEFAULT 0, reimbursements INTEGER NOT NULL DEFAULT 0, net INTEGER NOT NULL DEFAULT 0, details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(payroll_run_id,employee_id))`
    ,`CREATE TABLE IF NOT EXISTS performance_reviews (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE, period TEXT NOT NULL, rating INTEGER NOT NULL DEFAULT 3 CHECK(rating BETWEEN 1 AND 5), notes TEXT NOT NULL DEFAULT '', reviewer_id TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS document_folders (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, folder_id TEXT REFERENCES document_folders(id) ON DELETE SET NULL, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'file' CHECK(kind IN ('file','link')), mime_type TEXT NOT NULL DEFAULT '', size_bytes INTEGER NOT NULL DEFAULT 0, data_url TEXT, url TEXT NOT NULL DEFAULT '', created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS wiki_pages (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, title TEXT NOT NULL, slug TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', updated_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,slug))`
    ,`CREATE TABLE IF NOT EXISTS signature_requests (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, document_id TEXT REFERENCES documents(id) ON DELETE SET NULL, title TEXT NOT NULL, signer_name TEXT NOT NULL DEFAULT '', signer_email TEXT NOT NULL DEFAULT '', token_hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','signed','expired','revoked')), expires_at TEXT NOT NULL, signed_name TEXT, signature_data_url TEXT, signed_at TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS portal_tokens (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, revoked_at TEXT, last_used_at TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS storefront_orders (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, opportunity_id TEXT, customer_name TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', items_json TEXT NOT NULL DEFAULT '[]', total INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','confirmed','cancelled')), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
    ,`CREATE TABLE IF NOT EXISTS approval_rules (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, entity TEXT NOT NULL CHECK(entity IN ('quote_discount','purchase_order','expense','payroll')), threshold REAL NOT NULL DEFAULT 0, approver_role TEXT NOT NULL DEFAULT 'manager', enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,entity))`
    ,`CREATE TABLE IF NOT EXISTS role_permissions (company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, role TEXT NOT NULL, module_key TEXT NOT NULL, can_view INTEGER NOT NULL DEFAULT 1, can_edit INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(company_id,role,module_key))`
    ,`CREATE TABLE IF NOT EXISTS integration_settings (company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE, whatsapp_number TEXT NOT NULL DEFAULT '', whatsapp_phone_number_id TEXT NOT NULL DEFAULT '', email_from TEXT NOT NULL DEFAULT '', email_from_name TEXT NOT NULL DEFAULT '', sms_sender TEXT NOT NULL DEFAULT '', updated_by TEXT REFERENCES users(id), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`

  ], 'write');
  await db.execute(`CREATE TRIGGER IF NOT EXISTS stock_movements_prevent_negative BEFORE INSERT ON stock_movements WHEN NEW.quantity<0 AND COALESCE((SELECT SUM(quantity) FROM stock_movements WHERE company_id=NEW.company_id AND product_id=NEW.product_id AND warehouse_id=NEW.warehouse_id),0)+NEW.quantity < -0.0000001 BEGIN SELECT RAISE(ABORT,'Insufficient stock for this movement.'); END`);
  await db.execute(`CREATE TRIGGER IF NOT EXISTS journal_entries_prevent_closed_period BEFORE INSERT ON journal_entries WHEN EXISTS(SELECT 1 FROM accounting_periods WHERE company_id=NEW.company_id AND month=substr(NEW.entry_date,1,7) AND status='closed') BEGIN SELECT RAISE(ABORT,'Accounting period is closed.'); END`);
  const membershipSql = await db.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='memberships'");
  if (membershipSql.rows[0]?.sql && !membershipSql.rows[0].sql.includes("'hr'")) {
    await db.batch([
      `CREATE TABLE memberships_new (company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'owner' CHECK(role IN ('owner','admin','manager','hr','sales','cashier','accountant','viewer','member')), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(company_id,user_id))`,
      `INSERT INTO memberships_new(company_id,user_id,role,created_at) SELECT company_id,user_id,role,created_at FROM memberships`,
      `DROP TABLE memberships`,
      `ALTER TABLE memberships_new RENAME TO memberships`
    ], 'write');
  }
  const columns = await db.execute('PRAGMA table_info(contacts)');
  const existing = new Set(columns.rows.map(row => row.name));
  for (const [name, type, table] of [['phone','TEXT','contacts'],['notes','TEXT','contacts'],['branch_id','TEXT REFERENCES branches(id) ON DELETE SET NULL','contacts'],['branch_id','TEXT REFERENCES branches(id) ON DELETE SET NULL','opportunities'],['branch_id','TEXT REFERENCES branches(id) ON DELETE SET NULL','quotes'],['branch_id','TEXT REFERENCES branches(id) ON DELETE SET NULL','invoices'],['branch_id','TEXT REFERENCES branches(id) ON DELETE SET NULL','inbox_threads'],['branch_id','TEXT REFERENCES branches(id) ON DELETE SET NULL','activities']]) {
    const info = table === 'contacts' ? existing : new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(row => row.name));
    if (!info.has(name)) await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }

  // Phase A columns (idempotent ADD COLUMN-if-missing; safe on production Turso).
  const phaseAColumns=[['company_settings','tax_rate_bps','INTEGER NOT NULL DEFAULT 0'],['company_settings','po_approval_threshold','INTEGER NOT NULL DEFAULT 0'],['company_settings','expense_policy_json',"TEXT NOT NULL DEFAULT '{}'"],['contacts','assigned_to','TEXT'],['opportunities','assigned_to','TEXT'],['follow_ups','assigned_to','TEXT'],['quotes','tax','INTEGER NOT NULL DEFAULT 0'],['quotes','tax_rate_bps','INTEGER NOT NULL DEFAULT 0'],['quote_lines','tax_rate_bps','INTEGER NOT NULL DEFAULT 0'],['quote_lines','tax_amount','INTEGER NOT NULL DEFAULT 0'],['quote_lines','product_id','TEXT'],['invoices','tax','INTEGER NOT NULL DEFAULT 0'],['invoices','tax_rate_bps','INTEGER NOT NULL DEFAULT 0'],['invoices','credited','INTEGER NOT NULL DEFAULT 0'],['invoice_lines','tax_rate_bps','INTEGER NOT NULL DEFAULT 0'],['invoice_lines','tax_amount','INTEGER NOT NULL DEFAULT 0'],['invoice_lines','product_id','TEXT'],['payments','drawer_session_id','TEXT'],['purchase_orders','approval_status',"TEXT NOT NULL DEFAULT 'not_required'"],['purchase_orders','approved_by','TEXT'],['purchase_orders','approved_at','TEXT'],['expenses','receipt_data_url','TEXT'],['expenses','policy_flag',"TEXT NOT NULL DEFAULT ''"],['work_orders','labour_cost','INTEGER NOT NULL DEFAULT 0'],['work_orders','overhead_cost','INTEGER NOT NULL DEFAULT 0'],['work_orders','component_cost','INTEGER NOT NULL DEFAULT 0'],['work_orders','production_cost','INTEGER NOT NULL DEFAULT 0'],['users','email_verified_at','TEXT'],['maintenance_orders','completion_note',"TEXT NOT NULL DEFAULT ''"]];
  for (const [table,name,type] of phaseAColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}

  // Phase B columns (idempotent ADD COLUMN-if-missing).
  const phaseBColumns=[['contacts','tags',"TEXT NOT NULL DEFAULT ''"],['contacts','email_opt_out','INTEGER NOT NULL DEFAULT 0'],['contacts','sms_opt_out','INTEGER NOT NULL DEFAULT 0'],['contacts','whatsapp_opt_out','INTEGER NOT NULL DEFAULT 0'],['delivery_queue','campaign_id','TEXT'],['delivery_queue','contact_id','TEXT'],['delivery_queue','dedupe_key','TEXT']];
  for (const [table,name,type] of phaseBColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}

  // Phase C columns (idempotent ADD COLUMN-if-missing).
  const phaseCColumns=[['company_settings','storefront_slug','TEXT'],['company_settings','storefront_enabled','INTEGER NOT NULL DEFAULT 0'],['company_settings','portal_enabled','INTEGER NOT NULL DEFAULT 1'],['delivery_queue','attempts','INTEGER NOT NULL DEFAULT 0'],['delivery_queue','last_error',"TEXT NOT NULL DEFAULT ''"],['delivery_queue','sent_at','TEXT'],['delivery_queue','provider_message_id',"TEXT NOT NULL DEFAULT ''"],['approval_requests','rule_id','TEXT'],['approval_requests','entity',"TEXT NOT NULL DEFAULT ''"]];
  for (const [table,name,type] of phaseCColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_storefront_slug ON company_settings(storefront_slug) WHERE storefront_slug IS NOT NULL`);
  await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_dedupe ON delivery_queue(company_id,dedupe_key) WHERE dedupe_key IS NOT NULL`);

  // Phase D: per-company provider credentials. Secret values are stored only
  // as AES-256-GCM ciphertext (*_enc, see integration-crypto.js); *_hint is
  // the last 4 characters for display. Idempotent ADD COLUMN-if-missing.
  const phaseDColumns=[['integration_settings','email_api_url',"TEXT NOT NULL DEFAULT ''"],['integration_settings','sms_api_url',"TEXT NOT NULL DEFAULT ''"],
    ['integration_settings','whatsapp_access_token_enc',"TEXT NOT NULL DEFAULT ''"],['integration_settings','whatsapp_access_token_hint',"TEXT NOT NULL DEFAULT ''"],
    ['integration_settings','whatsapp_verify_token_enc',"TEXT NOT NULL DEFAULT ''"],['integration_settings','whatsapp_verify_token_hint',"TEXT NOT NULL DEFAULT ''"],
    ['integration_settings','whatsapp_app_secret_enc',"TEXT NOT NULL DEFAULT ''"],['integration_settings','whatsapp_app_secret_hint',"TEXT NOT NULL DEFAULT ''"],
    ['integration_settings','email_api_key_enc',"TEXT NOT NULL DEFAULT ''"],['integration_settings','email_api_key_hint',"TEXT NOT NULL DEFAULT ''"],
    ['integration_settings','sms_api_key_enc',"TEXT NOT NULL DEFAULT ''"],['integration_settings','sms_api_key_hint',"TEXT NOT NULL DEFAULT ''"],
    ['integration_settings','credentials_updated_at','TEXT']];
  for (const [table,name,type] of phaseDColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  // One WhatsApp phone_number_id routes to exactly one company. Guarded: if
  // legacy rows already duplicate an id, index creation is skipped (the API
  // still rejects new duplicates) instead of crashing startup.
  try { await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_wa_phone_id ON integration_settings(whatsapp_phone_number_id) WHERE whatsapp_phone_number_id!=''`); }
  catch { console.error('integration_settings: duplicate whatsapp_phone_number_id rows exist; unique index skipped'); }

  // Phase G: ZATCA VAT. Enabled by default at 15% on every invoice
  // (Abdullah's direction); a company that is not Saudi/VAT-registered can
  // turn it off in Settings. Invoice snapshot columns freeze the seller /
  // buyer VAT details and QR payload as issued, so later settings changes
  // never rewrite a historical invoice. Idempotent ADD COLUMN-if-missing.
  const phaseGColumns=[['company_settings','zatca_enabled','INTEGER NOT NULL DEFAULT 1'],
    ['company_settings','vat_number',"TEXT NOT NULL DEFAULT ''"],
    ['company_settings','seller_legal_name',"TEXT NOT NULL DEFAULT ''"],
    ['company_settings','zatca_rate_bps','INTEGER NOT NULL DEFAULT 1500'],
    ['company_settings','prices_include_vat','INTEGER NOT NULL DEFAULT 0'],
    ['contacts','vat_number',"TEXT NOT NULL DEFAULT ''"],
    ['invoices','seller_name',"TEXT NOT NULL DEFAULT ''"],
    ['invoices','seller_vat_number',"TEXT NOT NULL DEFAULT ''"],
    ['invoices','buyer_vat_number',"TEXT NOT NULL DEFAULT ''"],
    ['invoices','prices_include_vat','INTEGER NOT NULL DEFAULT 0'],
    ['invoices','zatca_qr','TEXT']];
  for (const [table,name,type] of phaseGColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  // Ledger account 2100 now carries ZATCA VAT payable.
  try { await db.execute(`UPDATE accounts SET name='Tax payable (ZATCA VAT)' WHERE code='2100' AND name='Tax payable'`); } catch {}

  // Phase F: staff login accounts. Username is globally unique
  // (case-insensitive); email stays NOT NULL in the schema, so username-only
  // staff get an internal non-deliverable placeholder address
  // (<username>@staff.fieldnote.invalid) that the API never exposes as a
  // real email. This avoids rebuilding the heavily-referenced users table
  // on production Turso. Idempotent ADD COLUMN-if-missing.
  const phaseFColumns=[['users','username','TEXT COLLATE NOCASE'],['users','must_change_password','INTEGER NOT NULL DEFAULT 0'],
    ['users','is_active','INTEGER NOT NULL DEFAULT 1'],['users','token_version','INTEGER NOT NULL DEFAULT 0'],
    ['users','last_login_at','TEXT'],['memberships','is_active','INTEGER NOT NULL DEFAULT 1']];
  for (const [table,name,type] of phaseFColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  // Phase J: hot-path indexes for list screens (company + recency/status).
  await db.batch([
    `CREATE INDEX IF NOT EXISTS idx_invoices_company_created ON invoices(company_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_invoices_company_status ON invoices(company_id,status)`,
    `CREATE INDEX IF NOT EXISTS idx_quotes_company_created ON quotes(company_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_expenses_company_created ON expenses(company_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_threads_company_created ON inbox_threads(company_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_messages_thread ON inbox_messages(thread_id,created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_activities_company_created ON activities(company_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_po_company_created ON purchase_orders(company_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_bills_company_created ON supplier_bills(company_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_employees_company ON employees(company_id,status,name)`,
    `CREATE INDEX IF NOT EXISTS idx_tickets_company_created ON helpdesk_tickets(company_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_tasks_project ON project_tasks(company_id,project_id,status)`,
    `CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments(invoice_id)`,
    `CREATE INDEX IF NOT EXISTS idx_journal_lines_entry ON journal_lines(journal_entry_id)`,
    `CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id,is_active)`,
    `CREATE INDEX IF NOT EXISTS idx_delivery_company_status ON delivery_queue(company_id,status,created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_documents_company_created ON documents(company_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_workorders_company_created ON work_orders(company_id,created_at DESC)`,
  ]);
  await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username COLLATE NOCASE) WHERE username IS NOT NULL`);
  // Invitations gain the hr/member roles: rebuild (no inbound FKs reference
  // this table), preserving every existing row.
  // Phase K: multiple storefronts per company, each with its own separate
  // public link (/store/<slug>). CREATE TABLE IF NOT EXISTS + ADD COLUMN-if-
  // missing keep this idempotent on production Turso. The legacy single
  // storefront (company_settings.storefront_slug) is migrated once into a
  // primary storefront row (guarded by schema_migrations so a deleted
  // storefront is never resurrected on restart); the legacy settings
  // endpoint keeps syncing to that primary row for backwards compatibility.
  await db.batch([
    `CREATE TABLE IF NOT EXISTS schema_migrations (key TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS storefronts (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, name TEXT NOT NULL, slug TEXT NOT NULL COLLATE NOCASE, is_primary INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, sector_label TEXT NOT NULL DEFAULT '', headline TEXT NOT NULL DEFAULT '', subcopy TEXT NOT NULL DEFAULT '', audience TEXT NOT NULL DEFAULT '', logo_data_url TEXT, primary_color TEXT, accent_color TEXT, contact_whatsapp TEXT NOT NULL DEFAULT '', contact_email TEXT NOT NULL DEFAULT '', contact_phone TEXT NOT NULL DEFAULT '', contact_address TEXT NOT NULL DEFAULT '', language TEXT CHECK(language IN ('en','ur','ar')), product_mode TEXT NOT NULL DEFAULT 'all' CHECK(product_mode IN ('all','selected')), show_prices INTEGER NOT NULL DEFAULT 1, show_stock INTEGER NOT NULL DEFAULT 1, sections_json TEXT NOT NULL DEFAULT '{}', visit_count INTEGER NOT NULL DEFAULT 0, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_storefronts_slug ON storefronts(slug COLLATE NOCASE)`,
    `CREATE INDEX IF NOT EXISTS idx_storefronts_company ON storefronts(company_id,is_primary DESC,created_at)`,
    `CREATE TABLE IF NOT EXISTS storefront_products (storefront_id TEXT NOT NULL REFERENCES storefronts(id) ON DELETE CASCADE, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE, featured INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(storefront_id,product_id))`,
    `CREATE TABLE IF NOT EXISTS storefront_slug_redirects (slug TEXT PRIMARY KEY COLLATE NOCASE, storefront_id TEXT NOT NULL REFERENCES storefronts(id) ON DELETE CASCADE, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  ], 'write');
  const phaseKColumns=[['products','pack_size',"TEXT NOT NULL DEFAULT ''"],['products','specification',"TEXT NOT NULL DEFAULT ''"],
    ['storefront_orders','storefront_id','TEXT'],['storefront_orders','storefront_name',"TEXT NOT NULL DEFAULT ''"],
    ['storefront_orders','city',"TEXT NOT NULL DEFAULT ''"],['storefront_orders','address',"TEXT NOT NULL DEFAULT ''"],
    ['storefront_orders','note',"TEXT NOT NULL DEFAULT ''"]];
  for (const [table,name,type] of phaseKColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  const phaseKDone = await db.execute(`SELECT key FROM schema_migrations WHERE key='phase_k_storefronts'`);
  if (!phaseKDone.rows.length) {
    // One-time legacy migration: every company that had a storefront slug
    // (or an enabled storefront falling back to the company slug) gets a
    // primary storefront row so its existing public link keeps working.
    // INSERT OR IGNORE: if two legacy links somehow collide, the first wins
    // (the old lookup was equally ambiguous).
    await db.execute(`INSERT OR IGNORE INTO storefronts(id,company_id,name,slug,is_primary,enabled,created_at,updated_at)
      SELECT lower(substr(hex(randomblob(16)),1,8)||'-'||substr(hex(randomblob(16)),1,4)||'-4'||substr(hex(randomblob(16)),1,3)||'-a'||substr(hex(randomblob(16)),1,3)||'-'||substr(hex(randomblob(16)),1,12)), c.id, COALESCE(NULLIF(s.display_name,''),c.name),
        COALESCE(s.storefront_slug,c.slug), 1, COALESCE(s.storefront_enabled,0), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      FROM companies c LEFT JOIN company_settings s ON s.company_id=c.id
      WHERE s.storefront_slug IS NOT NULL OR COALESCE(s.storefront_enabled,0)=1`);
    await db.execute(`INSERT OR IGNORE INTO schema_migrations(key) VALUES('phase_k_storefronts')`);
  }
  // Inventory stock fix: idempotency keys so a double-submit can never
  // decrement (or adjust) stock twice, and source tracking on movements
  // so every sale/restock is traceable to its invoice/credit/refund.
  const stockFixColumns=[['invoices','idempotency_key','TEXT'],['stock_movements','source_type','TEXT'],['stock_movements','source_id','TEXT']];
  for (const [table,name,type] of stockFixColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_idempotency ON invoices(company_id,idempotency_key) WHERE idempotency_key IS NOT NULL`);
  await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_source ON stock_movements(company_id,source_type,source_id,product_id) WHERE source_type IS NOT NULL AND source_id IS NOT NULL`);
  // Phase L: invoice payment countdown + overdue reminders. Settings on
  // company_settings; deadline + customer WhatsApp number snapshotted on
  // the invoice at issue; one reminder row per expiry cycle (unique), so
  // repeated cron/lazy sweeps can never duplicate the inbox alert.
  const phaseLColumns=[['company_settings','payment_countdown_enabled','INTEGER NOT NULL DEFAULT 1'],
    ['company_settings','payment_countdown_value','INTEGER NOT NULL DEFAULT 7'],
    ['company_settings','payment_countdown_unit',"TEXT NOT NULL DEFAULT 'days'"],
    ['company_settings','payment_auto_whatsapp','INTEGER NOT NULL DEFAULT 1'],
    ['company_settings','payment_reminder_template',"TEXT NOT NULL DEFAULT ''"],
    ['company_settings','payment_repeat_days','INTEGER NOT NULL DEFAULT 0'],
    ['company_settings','payment_repeat_max','INTEGER NOT NULL DEFAULT 0'],
    ['invoices','payment_deadline','TEXT'],
    ['invoices','customer_phone',"TEXT NOT NULL DEFAULT ''"],
    ['invoices','payment_reminder_count','INTEGER NOT NULL DEFAULT 0'],
    ['invoices','payment_last_reminded_at','TEXT'],
    ['invoices','payment_reminder_snoozed_until','TEXT']];
  for (const [table,name,type] of phaseLColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.batch([
    `CREATE TABLE IF NOT EXISTS invoice_payment_reminders (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, contact_id TEXT, cycle INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','sent','dismissed','snoozed')), whatsapp_status TEXT NOT NULL DEFAULT 'not_sent', phone TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '', inbox_thread_id TEXT, delivery_queue_id TEXT, snoozed_until TEXT, sent_at TEXT, dismissed_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,invoice_id,cycle))`,
    `CREATE INDEX IF NOT EXISTS idx_payment_reminders_company ON invoice_payment_reminders(company_id,status,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_invoices_payment_deadline ON invoices(company_id,status,payment_deadline)`,
  ], 'write');
  // Phase M1: payment history details (note + the date money was received,
  // which may differ from when it was typed in) for the Paid/Pending section.
  const phaseM1Columns=[['payments','note',"TEXT NOT NULL DEFAULT ''"],['payments','payment_date','TEXT'],['payments','idempotency_key','TEXT']];
  for (const [table,name,type] of phaseM1Columns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_idempotency ON payments(company_id,invoice_id,idempotency_key) WHERE idempotency_key IS NOT NULL');
  // Phase O hot-path indexes: collections-by-day (overview/graphs),
  // contacts recency order, invoice lines by invoice, opportunities stage.
  await db.batch([
    `CREATE INDEX IF NOT EXISTS idx_payments_company_date ON payments(company_id,payment_date,created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_contacts_company_updated ON contacts(company_id,updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_invoice_lines_invoice ON invoice_lines(invoice_id)`,
    `CREATE INDEX IF NOT EXISTS idx_opportunities_company_stage ON opportunities(company_id,stage)`,
    `CREATE INDEX IF NOT EXISTS idx_expenses_company_occurred ON expenses(company_id,occurred_on)`,
  ], 'write');
  const inviteSql = await db.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='workspace_invitations'");
  if (inviteSql.rows[0]?.sql && !inviteSql.rows[0].sql.includes("'hr'")) {
    await db.batch([
      `CREATE TABLE workspace_invitations_new (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, email TEXT NOT NULL COLLATE NOCASE, role TEXT NOT NULL CHECK(role IN ('admin','manager','hr','sales','cashier','accountant','viewer','member')), token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, accepted_at TEXT, revoked_at TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
      `INSERT INTO workspace_invitations_new(id,company_id,email,role,token_hash,expires_at,accepted_at,revoked_at,created_by,created_at) SELECT id,company_id,email,role,token_hash,expires_at,accepted_at,revoked_at,created_by,created_at FROM workspace_invitations`,
      `DROP TABLE workspace_invitations`,
      `ALTER TABLE workspace_invitations_new RENAME TO workspace_invitations`,
      `CREATE INDEX IF NOT EXISTS idx_invites_company_email ON workspace_invitations(company_id,email,created_at DESC)`
    ], 'write');
  }
  // Phase Q1: recurring invoice schedules. One run row per
  // (company,schedule,period_date) is the generation claim, so cron +
  // lazy sweep + manual run can never duplicate a period's invoice.
  // Generated invoices link back via invoices.recurring_schedule_id /
  // recurring_period. Idempotent CREATE/ADD COLUMN, safe on production.
  const phaseQColumns=[['invoices','recurring_schedule_id','TEXT'],['invoices','recurring_period','TEXT']];
  for (const [table,name,type] of phaseQColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.batch([
    `CREATE TABLE IF NOT EXISTS recurring_invoice_schedules (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, number TEXT NOT NULL, title TEXT NOT NULL, frequency TEXT NOT NULL DEFAULT 'monthly' CHECK(frequency IN ('weekly','monthly','quarterly','yearly')), interval_count INTEGER NOT NULL DEFAULT 1 CHECK(interval_count BETWEEN 1 AND 52), start_date TEXT NOT NULL, next_run_date TEXT NOT NULL, end_date TEXT, max_occurrences INTEGER CHECK(max_occurrences IS NULL OR max_occurrences>=1), occurrences_generated INTEGER NOT NULL DEFAULT 0, lines_json TEXT NOT NULL DEFAULT '[]', discount_cents INTEGER NOT NULL DEFAULT 0 CHECK(discount_cents>=0), customer_phone TEXT NOT NULL DEFAULT '', customer_email TEXT NOT NULL DEFAULT '', auto_send INTEGER NOT NULL DEFAULT 0, auto_send_channels TEXT NOT NULL DEFAULT 'email,whatsapp', due_days INTEGER NOT NULL DEFAULT 14 CHECK(due_days BETWEEN 0 AND 365), status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','completed')), source_invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL, last_generated_at TEXT, last_error TEXT NOT NULL DEFAULT '', last_error_at TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number))`,
    `CREATE INDEX IF NOT EXISTS idx_recurring_due ON recurring_invoice_schedules(company_id,status,next_run_date)`,
    `CREATE TABLE IF NOT EXISTS recurring_invoice_runs (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, schedule_id TEXT NOT NULL REFERENCES recurring_invoice_schedules(id) ON DELETE CASCADE, period_date TEXT NOT NULL, invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL, status TEXT NOT NULL DEFAULT 'claimed' CHECK(status IN ('claimed','generated')), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,schedule_id,period_date))`,
    `CREATE INDEX IF NOT EXISTS idx_recurring_runs_schedule ON recurring_invoice_runs(company_id,schedule_id,period_date DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_invoices_recurring ON invoices(company_id,recurring_schedule_id) WHERE recurring_schedule_id IS NOT NULL`,
  ], 'write');

  // Phase Q2: serial + batch/expiry tracking. products.tracking_mode is
  // 'none' (default, unchanged behaviour) | 'serial' | 'batch'. Tracked
  // units live in stock_serials / stock_batches under the movement ledger;
  // stock_allocations records each consumption/restock against its invoice
  // or source so returns restock the exact serial/batch. Serial numbers are
  // unique per company (serial_key is the upper-cased lookup key). Expired
  // batches are blocked from sale unless the company turns the setting off.
  const phaseQ2Columns=[['products','tracking_mode',"TEXT NOT NULL DEFAULT 'none'"],
    ['company_settings','expired_stock_blocked','INTEGER NOT NULL DEFAULT 1']];
  for (const [table,name,type] of phaseQ2Columns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.batch([
    `CREATE TABLE IF NOT EXISTS stock_batches (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, product_id TEXT NOT NULL REFERENCES products(id), warehouse_id TEXT NOT NULL REFERENCES warehouses(id), branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, batch_code TEXT NOT NULL, expiry_date TEXT NOT NULL, quantity_received REAL NOT NULL DEFAULT 0 CHECK(quantity_received>=0), quantity_remaining REAL NOT NULL DEFAULT 0 CHECK(quantity_remaining>=-0.000000001), created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,product_id,warehouse_id,batch_code,expiry_date))`,
    `CREATE INDEX IF NOT EXISTS idx_stock_batches_fefo ON stock_batches(company_id,product_id,warehouse_id,expiry_date)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_batches_expiry ON stock_batches(company_id,expiry_date,quantity_remaining)`,
    `CREATE TABLE IF NOT EXISTS stock_serials (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, product_id TEXT NOT NULL REFERENCES products(id), warehouse_id TEXT REFERENCES warehouses(id), branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, serial_number TEXT NOT NULL, serial_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'in_stock' CHECK(status IN ('in_stock','sold','removed')), invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, sold_at TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,serial_key))`,
    `CREATE INDEX IF NOT EXISTS idx_stock_serials_product ON stock_serials(company_id,product_id,warehouse_id,status)`,
    `CREATE TABLE IF NOT EXISTS stock_allocations (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, product_id TEXT NOT NULL REFERENCES products(id), warehouse_id TEXT REFERENCES warehouses(id), branch_id TEXT, batch_id TEXT REFERENCES stock_batches(id), serial_id TEXT REFERENCES stock_serials(id), quantity REAL NOT NULL CHECK(quantity>0), returned_quantity REAL NOT NULL DEFAULT 0 CHECK(returned_quantity>=0), kind TEXT NOT NULL, source_type TEXT, source_id TEXT, invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_allocations_invoice ON stock_allocations(company_id,invoice_id,product_id)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_allocations_serial ON stock_allocations(company_id,serial_id)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_allocations_batch ON stock_allocations(company_id,batch_id)`,
  ], 'write');

  // Phase Q3: installment plans (qiston) on an invoice. One ACTIVE plan per
  // invoice (partial unique index); installments carry their own paid_amount
  // + reminder claim so an overdue qist alerts exactly once. Payments made
  // through a plan link back via payments.installment_plan_id and
  // installment_allocations (which qist each payment filled, earliest first).
  const phaseQ3Columns=[['payments','installment_plan_id','TEXT']];
  for (const [table,name,type] of phaseQ3Columns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.batch([
    `CREATE TABLE IF NOT EXISTS installment_plans (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, number TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','cancelled')), frequency TEXT NOT NULL DEFAULT 'monthly' CHECK(frequency IN ('weekly','monthly')), installment_count INTEGER NOT NULL CHECK(installment_count BETWEEN 1 AND 60), first_due_date TEXT NOT NULL, financed_amount INTEGER NOT NULL CHECK(financed_amount>0), down_payment INTEGER NOT NULL DEFAULT 0 CHECK(down_payment>=0), currency TEXT NOT NULL DEFAULT 'SAR', note TEXT NOT NULL DEFAULT '', cancel_reason TEXT NOT NULL DEFAULT '', created_by TEXT REFERENCES users(id), completed_at TEXT, cancelled_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_installment_plan_active_invoice ON installment_plans(company_id,invoice_id) WHERE status='active'`,
    `CREATE INDEX IF NOT EXISTS idx_installment_plans_company ON installment_plans(company_id,status,created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS installments (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, plan_id TEXT NOT NULL REFERENCES installment_plans(id) ON DELETE CASCADE, invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, seq INTEGER NOT NULL, due_date TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount>0), paid_amount INTEGER NOT NULL DEFAULT 0 CHECK(paid_amount>=0), status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','partial','paid','cancelled')), reminder_at TEXT, reminder_whatsapp_status TEXT NOT NULL DEFAULT '', inbox_thread_id TEXT, delivery_queue_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(plan_id,seq))`,
    `CREATE INDEX IF NOT EXISTS idx_installments_due ON installments(company_id,status,due_date)`,
    `CREATE INDEX IF NOT EXISTS idx_installments_plan ON installments(company_id,plan_id,seq)`,
    `CREATE TABLE IF NOT EXISTS installment_allocations (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, plan_id TEXT NOT NULL REFERENCES installment_plans(id) ON DELETE CASCADE, installment_id TEXT REFERENCES installments(id) ON DELETE SET NULL, payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL, amount INTEGER NOT NULL CHECK(amount>0), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_installment_allocations_plan ON installment_allocations(company_id,plan_id,created_at)`,
  ], 'write');

  // Phase Q4: salesperson commissions + monthly sales targets.
  // invoices/quotes.salesperson_id = attribution (default creator,
  // backfilled below); commission_events mirrors payments (+), POS
  // refunds (-) and applied credit notes (-) per salesperson/month;
  // commission_rules are flat or marginal-tiered with active dates;
  // commission_payouts flow pending -> approved -> in_payroll -> paid
  // (or straight to paid); payslips.commission is the payroll earning
  // line. Idempotent CREATE/ADD COLUMN, safe on production.
  const phaseQ4Columns=[['invoices','salesperson_id','TEXT'],['quotes','salesperson_id','TEXT'],
    ['payslips','commission','INTEGER NOT NULL DEFAULT 0']];
  for (const [table,name,type] of phaseQ4Columns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.batch([
    `UPDATE invoices SET salesperson_id=created_by WHERE salesperson_id IS NULL AND created_by IS NOT NULL`,
    `UPDATE quotes SET salesperson_id=created_by WHERE salesperson_id IS NULL AND created_by IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_invoices_salesperson ON invoices(company_id,salesperson_id,created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS commission_rules (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL DEFAULT 'flat' CHECK(kind IN ('flat','tiered')), flat_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK(flat_rate_bps BETWEEN 0 AND 10000), tiers_json TEXT NOT NULL DEFAULT '[]', active_from TEXT NOT NULL, active_to TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_commission_rules_user ON commission_rules(company_id,user_id,active_from DESC)`,
    `CREATE TABLE IF NOT EXISTS commission_events (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, salesperson_id TEXT NOT NULL REFERENCES users(id), invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK(kind IN ('payment','refund','credit')), source_id TEXT NOT NULL, collected_delta INTEGER NOT NULL DEFAULT 0, event_date TEXT NOT NULL, month TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,kind,source_id))`,
    `CREATE INDEX IF NOT EXISTS idx_commission_events_month ON commission_events(company_id,month,salesperson_id)`,
    `CREATE TABLE IF NOT EXISTS sales_targets (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, month TEXT NOT NULL, target_cents INTEGER NOT NULL DEFAULT 0 CHECK(target_cents>=0), created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,user_id,month))`,
    `CREATE TABLE IF NOT EXISTS commission_payouts (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, month TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount>0), status TEXT NOT NULL DEFAULT 'approved' CHECK(status IN ('approved','in_payroll','paid')), method TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', payroll_run_id TEXT REFERENCES payroll_runs(id) ON DELETE SET NULL, approved_by TEXT REFERENCES users(id), paid_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_commission_payouts_month ON commission_payouts(company_id,month,user_id,status)`,
  ], 'write');

  // Phase Q5: Saudi HR. Employee identity/contract fields (Iqama, passport,
  // contract dates, nationality type, employee code, housing allowance),
  // per-company GOSI/overtime settings (configurable defaults, not legal
  // advice), biometric API keys (SHA-256 hashed, shown once) and an
  // attendance punch ledger whose unique dedupe key makes device retries
  // and CSV re-imports no-ops. Payslip/run columns carry the full
  // breakdown (basic/housing/allowances/overtime/GOSI employee+employer).
  // Idempotent CREATE/ADD COLUMN, safe on production.
  const phaseQ5Columns=[['employees','employee_code','TEXT'],['employees','iqama_number',"TEXT NOT NULL DEFAULT ''"],
    ['employees','iqama_expiry','TEXT'],['employees','passport_number',"TEXT NOT NULL DEFAULT ''"],
    ['employees','passport_expiry','TEXT'],['employees','contract_start','TEXT'],['employees','contract_end','TEXT'],
    ['employees','nationality_type',"TEXT NOT NULL DEFAULT 'non_saudi'"],['employees','nationality',"TEXT NOT NULL DEFAULT ''"],
    ['employees','housing_allowance','INTEGER NOT NULL DEFAULT 0'],['employees','iban',"TEXT NOT NULL DEFAULT ''"],['contracts','tax_rate_explicit','INTEGER NOT NULL DEFAULT 0'],
    ['payslips','basic','INTEGER NOT NULL DEFAULT 0'],['payslips','housing','INTEGER NOT NULL DEFAULT 0'],
    ['payslips','allowances','INTEGER NOT NULL DEFAULT 0'],['payslips','overtime','INTEGER NOT NULL DEFAULT 0'],
    ['payslips','overtime_hours','REAL NOT NULL DEFAULT 0'],['payslips','gosi_employee','INTEGER NOT NULL DEFAULT 0'],
    ['payslips','gosi_employer','INTEGER NOT NULL DEFAULT 0'],['payslips','other_deductions','INTEGER NOT NULL DEFAULT 0'],
    ['payroll_runs','total_gosi_employee','INTEGER NOT NULL DEFAULT 0'],
    ['payroll_runs','total_gosi_employer','INTEGER NOT NULL DEFAULT 0'],
    ['payroll_runs','total_allowances','INTEGER NOT NULL DEFAULT 0'],
    ['payroll_runs','total_overtime','INTEGER NOT NULL DEFAULT 0']];
  for (const [table,name,type] of phaseQ5Columns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.batch([
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_code ON employees(company_id,employee_code COLLATE NOCASE) WHERE employee_code IS NOT NULL AND employee_code!=''`,
    `CREATE TABLE IF NOT EXISTS hr_payroll_settings (company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE, gosi_saudi_employee_bps INTEGER NOT NULL DEFAULT 975, gosi_saudi_employer_bps INTEGER NOT NULL DEFAULT 1175, gosi_non_saudi_employee_bps INTEGER NOT NULL DEFAULT 0, gosi_non_saudi_employer_bps INTEGER NOT NULL DEFAULT 200, gosi_cap_cents INTEGER NOT NULL DEFAULT 4500000, overtime_multiplier_x100 INTEGER NOT NULL DEFAULT 150, standard_monthly_hours REAL NOT NULL DEFAULT 240, updated_by TEXT REFERENCES users(id), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS biometric_api_keys (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, name TEXT NOT NULL DEFAULT 'Biometric device', key_hash TEXT NOT NULL UNIQUE, key_hint TEXT NOT NULL DEFAULT '', created_by TEXT REFERENCES users(id), last_used_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_biometric_keys_company ON biometric_api_keys(company_id,revoked_at)`,
    `CREATE TABLE IF NOT EXISTS attendance_punches (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT, employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE, employee_code TEXT NOT NULL DEFAULT '', punched_at TEXT NOT NULL, direction TEXT NOT NULL CHECK(direction IN ('in','out')), source TEXT NOT NULL DEFAULT 'api' CHECK(source IN ('api','csv')), dedupe_key TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,dedupe_key))`,
    `CREATE INDEX IF NOT EXISTS idx_punches_employee ON attendance_punches(company_id,employee_id,punched_at)`,
  ], 'write');

  // Phase Q6: online payments (Moyasar + Stripe Checkout), per company.
  // Gateway keys live in payment_gateway_settings, AES-256-GCM encrypted
  // like Phase D integration secrets (publishable keys too — masked in the
  // API, never returned). invoice_payment_links are shareable token links
  // (SHA-256 hashed, expiring, revocable) for one invoice.
  // payment_attempts is the checkout-session log: one row per session,
  // claimed exactly once by webhook/return verification, and the recorded
  // payment carries idempotency_key 'online:<attemptId>' so a duplicate
  // webhook can never record the money twice. Storefront orders link to
  // the invoice + attempt they created for pay-online checkout.
  // Idempotent CREATE/ADD COLUMN, safe on production.
  const phaseQ6Columns=[['storefront_orders','invoice_id','TEXT'],
    ['storefront_orders','payment_status',"TEXT NOT NULL DEFAULT ''"],
    ['storefront_orders','payment_attempt_id','TEXT']];
  for (const [table,name,type] of phaseQ6Columns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.batch([
    `CREATE TABLE IF NOT EXISTS payment_gateway_settings (company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      moyasar_enabled INTEGER NOT NULL DEFAULT 0, moyasar_publishable_key_enc TEXT NOT NULL DEFAULT '', moyasar_publishable_key_hint TEXT NOT NULL DEFAULT '',
      moyasar_secret_key_enc TEXT NOT NULL DEFAULT '', moyasar_secret_key_hint TEXT NOT NULL DEFAULT '',
      moyasar_webhook_secret_enc TEXT NOT NULL DEFAULT '', moyasar_webhook_secret_hint TEXT NOT NULL DEFAULT '',
      stripe_enabled INTEGER NOT NULL DEFAULT 0, stripe_publishable_key_enc TEXT NOT NULL DEFAULT '', stripe_publishable_key_hint TEXT NOT NULL DEFAULT '',
      stripe_secret_key_enc TEXT NOT NULL DEFAULT '', stripe_secret_key_hint TEXT NOT NULL DEFAULT '',
      stripe_webhook_secret_enc TEXT NOT NULL DEFAULT '', stripe_webhook_secret_hint TEXT NOT NULL DEFAULT '',
      credentials_updated_at TEXT, updated_by TEXT REFERENCES users(id), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS invoice_payment_links (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      branch_id TEXT, invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
      token_hash TEXT NOT NULL UNIQUE, amount INTEGER CHECK(amount IS NULL OR amount>0), expires_at TEXT NOT NULL, revoked_at TEXT,
      last_used_at TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_payment_links_invoice ON invoice_payment_links(company_id,invoice_id,created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS payment_attempts (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      branch_id TEXT, invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
      storefront_order_id TEXT, gateway TEXT NOT NULL CHECK(gateway IN ('moyasar','stripe')), mode TEXT NOT NULL DEFAULT 'unknown',
      source TEXT NOT NULL DEFAULT 'payment_link' CHECK(source IN ('portal','payment_link','storefront')),
      amount INTEGER NOT NULL CHECK(amount>0), currency TEXT NOT NULL DEFAULT 'SAR',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','redirected','paid','failed','cancelled','expired')),
      provider_session_id TEXT NOT NULL DEFAULT '', provider_payment_id TEXT NOT NULL DEFAULT '', checkout_url TEXT NOT NULL DEFAULT '',
      payment_id TEXT, error TEXT NOT NULL DEFAULT '', paid_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_payment_attempts_company ON payment_attempts(company_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_payment_attempts_session ON payment_attempts(company_id,gateway,provider_session_id) WHERE provider_session_id!=''`,
    `CREATE INDEX IF NOT EXISTS idx_payment_attempts_invoice ON payment_attempts(company_id,invoice_id,created_at DESC)`,
  ], 'write');

  // Phase Q7: POS offline PWA sync. Offline sales sync into normal POS
  // invoices (idempotency_key already unique per company); the invoice
  // keeps its provisional offline number + device sale time for audit.
  // A paid offline sale is never lost at sync: when stock/tracking no
  // longer matches (sold elsewhere meanwhile, serial already sold...),
  // the invoice is still recorded, stock deducts only what is on hand
  // (never negative), and a pos_stock_exceptions row flags the gap for
  // a manager to resolve. Idempotent CREATE/ADD COLUMN, safe on prod.
  const phaseQ7Columns=[['invoices','offline_provisional_number',"TEXT NOT NULL DEFAULT ''"],
    ['invoices','offline_sold_at','TEXT'],
    ['invoices','offline_device_id',"TEXT NOT NULL DEFAULT ''"]];
  for (const [table,name,type] of phaseQ7Columns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.batch([
    `CREATE TABLE IF NOT EXISTS pos_stock_exceptions (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      branch_id TEXT, invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      product_id TEXT REFERENCES products(id) ON DELETE SET NULL, product_name TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL CHECK(kind IN ('insufficient_stock','tracking_validation','product_missing','contact_missing','price_changed','total_changed','overpayment')),
      requested_quantity REAL NOT NULL DEFAULT 0, available_quantity REAL NOT NULL DEFAULT 0,
      deducted_quantity REAL NOT NULL DEFAULT 0, shortfall_quantity REAL NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT '', provisional_number TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')),
      created_by TEXT REFERENCES users(id), resolved_by TEXT REFERENCES users(id), resolved_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_pos_exceptions_company ON pos_stock_exceptions(company_id,status,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_pos_exceptions_invoice ON pos_stock_exceptions(company_id,invoice_id)`,
  ], 'write');

  // Phase Q8: ZATCA Phase 2 (Fatoora). One EGS unit per company:
  // zatca_phase2_settings holds the environment, CSR profile, the stamp
  // private key + compliance/production CSID tokens and secrets (all
  // AES-256-GCM encrypted via integration-crypto, masked in the API) and
  // the ICV/PIH chain head. zatca_documents is the per-document submission
  // record + retry queue: signed UBL XML, hash chain values, status
  // (not_submitted/pending/cleared/reported/rejected), ZATCA errors and
  // warnings, attempts. Idempotent CREATE, safe on production.
  await db.batch([
    `CREATE TABLE IF NOT EXISTS zatca_phase2_settings (company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      environment TEXT NOT NULL DEFAULT 'sandbox' CHECK(environment IN ('sandbox','production')),
      enabled INTEGER NOT NULL DEFAULT 0, auto_submit INTEGER NOT NULL DEFAULT 0,
      invoice_types TEXT NOT NULL DEFAULT '1100' CHECK(invoice_types IN ('1000','0100','1100')),
      organization_unit TEXT NOT NULL DEFAULT '', common_name TEXT NOT NULL DEFAULT '',
      street TEXT NOT NULL DEFAULT '', building_number TEXT NOT NULL DEFAULT '',
      district TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT '',
      postal_code TEXT NOT NULL DEFAULT '', country_subentity TEXT NOT NULL DEFAULT '',
      industry TEXT NOT NULL DEFAULT '',
      serial_number TEXT NOT NULL DEFAULT '', csr_pem TEXT NOT NULL DEFAULT '',
      private_key_enc TEXT NOT NULL DEFAULT '', public_key_pem TEXT NOT NULL DEFAULT '',
      compliance_csid_enc TEXT NOT NULL DEFAULT '', compliance_csid_hint TEXT NOT NULL DEFAULT '',
      compliance_secret_enc TEXT NOT NULL DEFAULT '', compliance_request_id TEXT NOT NULL DEFAULT '',
      production_csid_enc TEXT NOT NULL DEFAULT '', production_csid_hint TEXT NOT NULL DEFAULT '',
      production_secret_enc TEXT NOT NULL DEFAULT '', production_request_id TEXT NOT NULL DEFAULT '',
      csid_status TEXT NOT NULL DEFAULT 'not_started'
        CHECK(csid_status IN ('not_started','csr_generated','compliance','compliance_passed','active','rejected')),
      compliance_results_json TEXT NOT NULL DEFAULT '[]',
      last_icv INTEGER NOT NULL DEFAULT 0, last_hash TEXT NOT NULL DEFAULT '',
      updated_by TEXT REFERENCES users(id), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS zatca_documents (id TEXT PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      branch_id TEXT, invoice_id TEXT REFERENCES invoices(id) ON DELETE CASCADE,
      credit_note_id TEXT REFERENCES credit_notes(id) ON DELETE CASCADE,
      document_type TEXT NOT NULL CHECK(document_type IN ('invoice','credit_note','debit_note')),
      subtype TEXT NOT NULL CHECK(subtype IN ('standard','simplified')),
      number TEXT NOT NULL DEFAULT '', uuid TEXT NOT NULL, icv INTEGER NOT NULL,
      pih TEXT NOT NULL DEFAULT '', invoice_hash TEXT NOT NULL DEFAULT '',
      signed_xml TEXT NOT NULL DEFAULT '', cleared_xml TEXT NOT NULL DEFAULT '',
      qr_payload TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'not_submitted'
        CHECK(status IN ('not_submitted','pending','cleared','reported','rejected')),
      environment TEXT NOT NULL DEFAULT 'sandbox',
      errors_json TEXT NOT NULL DEFAULT '[]', warnings_json TEXT NOT NULL DEFAULT '[]',
      attempts INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT, last_attempt_at TEXT,
      submitted_at TEXT, input_json TEXT NOT NULL DEFAULT '{}',
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(company_id, uuid), UNIQUE(company_id, icv))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_zatca_doc_invoice ON zatca_documents(company_id,invoice_id,document_type) WHERE invoice_id IS NOT NULL AND document_type='invoice'`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_zatca_doc_credit ON zatca_documents(company_id,credit_note_id) WHERE credit_note_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_zatca_doc_company ON zatca_documents(company_id,status,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_zatca_doc_queue ON zatca_documents(company_id,status,next_retry_at)`,
  ], 'write');
  // Phase 5: CSID certificate expiry (readiness warnings). Additive.
  for (const name of ['compliance_csid_expires_at','production_csid_expires_at']) {
    const info = new Set((await db.execute('PRAGMA table_info(zatca_phase2_settings)')).rows.map(r => r.name));
    if (!info.has(name)) await db.execute(`ALTER TABLE zatca_phase2_settings ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`);
  }

  // Contact relationship fields: city, address and shop name on leads/
  // customers. Idempotent ADD COLUMN-if-missing, safe on production.
  const contactFieldColumns=[['contacts','city',"TEXT NOT NULL DEFAULT ''"],
    ['contacts','address',"TEXT NOT NULL DEFAULT ''"],
    ['contacts','shop_name',"TEXT NOT NULL DEFAULT ''"]];
  for (const [table,name,type] of contactFieldColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}

  // Phase 2 documents (audit P0.1/P0.2/P0.4/P0.5): multi-line discounts,
  // delivery charges + terms on quote/invoice/PO, supplier-bill input VAT,
  // seller CR/IBAN (+ snapshots on documents), contact credit limit and
  // payment terms. All additive with defaults: existing single-line rows
  // read as discount=0/delivery=0/input_vat=0, totals unchanged.
  // Money columns are integer cents; stored discounts/delivery are NET
  // (ex-VAT) equivalents so subtotal - discount + delivery + tax = total.
  const phase2Columns=[
    ['company_settings','cr_number',"TEXT NOT NULL DEFAULT ''"],
    ['company_settings','iban',"TEXT NOT NULL DEFAULT ''"],
    ['contacts','credit_limit','INTEGER NOT NULL DEFAULT 0'],
    ['contacts','payment_terms_days','INTEGER NOT NULL DEFAULT 0'],
    ['quotes','delivery_charges','INTEGER NOT NULL DEFAULT 0'],
    ['quotes','terms',"TEXT NOT NULL DEFAULT ''"],
    ['quotes','seller_name',"TEXT NOT NULL DEFAULT ''"],
    ['quotes','seller_vat_number',"TEXT NOT NULL DEFAULT ''"],
    ['quotes','seller_cr_number',"TEXT NOT NULL DEFAULT ''"],
    ['quotes','seller_address',"TEXT NOT NULL DEFAULT ''"],
    ['quotes','seller_iban',"TEXT NOT NULL DEFAULT ''"],
    ['quote_lines','discount','INTEGER NOT NULL DEFAULT 0'],
    ['invoices','delivery_charges','INTEGER NOT NULL DEFAULT 0'],
    ['invoices','terms',"TEXT NOT NULL DEFAULT ''"],
    ['invoices','seller_cr_number',"TEXT NOT NULL DEFAULT ''"],
    ['invoices','seller_address',"TEXT NOT NULL DEFAULT ''"],
    ['invoices','seller_iban',"TEXT NOT NULL DEFAULT ''"],
    ['invoice_lines','discount','INTEGER NOT NULL DEFAULT 0'],
    ['purchase_orders','subtotal','INTEGER NOT NULL DEFAULT 0'],
    ['purchase_orders','discount','INTEGER NOT NULL DEFAULT 0'],
    ['purchase_orders','delivery_charges','INTEGER NOT NULL DEFAULT 0'],
    ['purchase_orders','terms',"TEXT NOT NULL DEFAULT ''"],
    ['purchase_order_lines','discount','INTEGER NOT NULL DEFAULT 0'],
    ['supplier_bills','subtotal','INTEGER NOT NULL DEFAULT 0'],
    ['supplier_bills','input_vat','INTEGER NOT NULL DEFAULT 0'],
    ['supplier_bill_lines','discount','INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [table,name,type] of phase2Columns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  // Backfill PO/bill subtotal for pre-Phase-2 rows (total was the only
  // figure; with no discount/delivery/input VAT it is also the subtotal).
  await db.execute('UPDATE purchase_orders SET subtotal=total WHERE subtotal=0 AND total>0');
  await db.execute('UPDATE supplier_bills SET subtotal=total WHERE subtotal=0 AND total>0');
  // Phase 6 hot-path indexes (after every table exists): derived
  // paid/credited, drawer and tracking subqueries on list rows.
  await db.batch([
    `CREATE INDEX IF NOT EXISTS idx_payments_company_invoice ON payments(company_id,invoice_id)`,
    `CREATE INDEX IF NOT EXISTS idx_payments_drawer ON payments(company_id,drawer_session_id,method)`,
    `CREATE INDEX IF NOT EXISTS idx_credit_notes_invoice ON credit_notes(company_id,invoice_id,status)`,
    `CREATE INDEX IF NOT EXISTS idx_pos_refunds_invoice ON pos_refunds(company_id,invoice_id)`,
    `CREATE INDEX IF NOT EXISTS idx_pos_refunds_drawer ON pos_refunds(company_id,drawer_session_id,method)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_batches_product ON stock_batches(company_id,product_id,quantity_remaining)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_serials_product ON stock_serials(company_id,product_id,status)`,
    `CREATE INDEX IF NOT EXISTS idx_installments_invoice ON installments(company_id,invoice_id,status)`,
    `CREATE INDEX IF NOT EXISTS idx_payment_reminders_invoice ON invoice_payment_reminders(invoice_id,cycle DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_recurring_due ON recurring_invoice_schedules(company_id,status,next_run_date)`,
  ], 'write');

  // Full-test bug fixes: credit-note idempotency (unique per company+invoice
  // when a key is supplied), WhatsApp message dedupe ledger, and one
  // performance review per employee+period. Additive/idempotent; the review
  // index is guarded so legacy duplicates cannot crash startup (the API
  // still rejects new duplicates).
  const bugfixColumns=[['credit_notes','idempotency_key','TEXT']];
  for (const [table,name,type] of bugfixColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.batch([
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_notes_idempotency ON credit_notes(company_id,invoice_id,idempotency_key) WHERE idempotency_key IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS whatsapp_message_dedupe (company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, message_id TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(company_id,message_id))`,
  ], 'write');
  try { await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_employee_period ON performance_reviews(company_id,employee_id,lower(trim(period)))`); }
  catch { console.error('performance_reviews: duplicate employee+period rows exist; unique index skipped'); }

  // Phase 1 duplicate companies: companies gain a normalised name_key and
  // archive stamps; company_name_guards(owner_id, name_key) is the race
  // backstop inserted in the same batch as company creation, so one owner
  // can never create two active companies with the same normalised name.
  // Backfill: name_key for every company; a guard for each active owner
  // membership, oldest company first — legacy duplicates keep a guard on
  // the oldest copy only and are resolved via /api/workspaces/duplicates.
  const companyColumns=[['companies','name_key',"TEXT NOT NULL DEFAULT ''"],['companies','archived_at','TEXT'],['companies','archived_by','TEXT']];
  for (const [table,name,type] of companyColumns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.execute(`CREATE TABLE IF NOT EXISTS company_name_guards (owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name_key TEXT NOT NULL, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(owner_id,name_key))`);
  const allCompanies=await db.execute('SELECT id,name,name_key,archived_at FROM companies ORDER BY created_at,id');
  for (const c of allCompanies.rows){
    // Legacy manual archive: a duplicate copy renamed
    // "... (duplicate — archived)" before the dedupe tool existed is
    // archived for real now, so it leaves switcher/Companies/backup
    // and can no longer be switched into. Nothing is deleted; the
    // owner can unarchive it from Companies & branches.
    if(!c.archived_at&&/\(duplicate\s*[\u2014-]\s*archived\)\s*$/i.test(c.name)){
      await db.execute({sql:'UPDATE companies SET archived_at=CURRENT_TIMESTAMP WHERE id=? AND archived_at IS NULL',args:[c.id]});
      await db.execute({sql:'DELETE FROM company_name_guards WHERE company_id=?',args:[c.id]});
      c.archived_at='migrated';
    }
    const key=normalizeCompanyName(c.name);
    if(c.name_key!==key)await db.execute({sql:'UPDATE companies SET name_key=? WHERE id=?',args:[key,c.id]});
    if(c.archived_at||!key)continue;
    const owners=await db.execute({sql:"SELECT user_id FROM memberships WHERE company_id=? AND role='owner' AND is_active=1",args:[c.id]});
    for (const o of owners.rows)
      await db.execute({sql:'INSERT OR IGNORE INTO company_name_guards(owner_id,name_key,company_id) VALUES(?,?,?)',args:[o.user_id,key,c.id]});
  }

  // Phase 4 delivery reliability: claim/lease columns on delivery_queue
  // (status stays pending_provider/sent/failed for compatibility; a live
  // claim_token+claimed_at lease is what stops two workers sending the
  // same row, next_attempt_at carries retry backoff, dead_letter_at marks
  // a failed row that exhausted retries / hit a permanent error and can
  // be manually requeued), an optional approved WhatsApp template per
  // company, and cron_runs so every scheduled run persists its outcome
  // (stale/missing runs are visible in Settings instead of silent).
  const phase4Columns=[['delivery_queue','claim_token','TEXT'],['delivery_queue','claimed_at','TEXT'],
    ['delivery_queue','next_attempt_at','TEXT'],['delivery_queue','dead_letter_at','TEXT'],
    ['integration_settings','whatsapp_template_name',"TEXT NOT NULL DEFAULT ''"],
    ['integration_settings','whatsapp_template_language',"TEXT NOT NULL DEFAULT ''"]];
  for (const [table,name,type] of phase4Columns){const info=new Set((await db.execute(`PRAGMA table_info(${table})`)).rows.map(r=>r.name));if(!info.has(name))await db.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);}
  await db.batch([
    `CREATE INDEX IF NOT EXISTS idx_delivery_due ON delivery_queue(status,next_attempt_at,created_at)`,
    `CREATE TABLE IF NOT EXISTS cron_runs (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','ok','partial','failed')), started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, finished_at TEXT, summary_json TEXT NOT NULL DEFAULT '{}', error TEXT NOT NULL DEFAULT '')`,
    `CREATE INDEX IF NOT EXISTS idx_cron_runs_started ON cron_runs(started_at DESC)`,
  ], 'write');
}
