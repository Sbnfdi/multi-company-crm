import { createClient } from '@libsql/client';
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';

const url = process.env.TURSO_DATABASE_URL || 'file:./data/crm.db';
if (process.env.VERCEL && url.startsWith('file:')) throw new Error('Vercel requires TURSO_DATABASE_URL and TURSO_AUTH_TOKEN for persistent data.');
if (process.env.VERCEL && !process.env.TURSO_AUTH_TOKEN) throw new Error('TURSO_AUTH_TOKEN is required on Vercel.');
if (url.startsWith('file:')) fs.mkdirSync(path.dirname(path.resolve(url.slice(5))), { recursive: true });
export const db = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });

export async function initializeDatabase() {
  await db.execute('PRAGMA foreign_keys = ON');
  await db.batch([
    `CREATE TABLE IF NOT EXISTS companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS memberships (company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'owner' CHECK(role IN ('owner','admin','manager','sales','cashier','accountant','viewer','member')), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(company_id,user_id))`,
    `CREATE TABLE IF NOT EXISTS contacts (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, name TEXT NOT NULL, email TEXT, phone TEXT, organization TEXT, stage TEXT NOT NULL DEFAULT 'lead', notes TEXT, owner_id TEXT REFERENCES users(id), branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_contacts_company ON contacts(company_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS opportunities (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, title TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0, stage TEXT NOT NULL DEFAULT 'lead', expected_close TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE INDEX IF NOT EXISTS idx_opportunities_company ON opportunities(company_id, stage)`,
    `CREATE TABLE IF NOT EXISTS branches (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, name TEXT NOT NULL, address TEXT, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,name))`,
    `CREATE TABLE IF NOT EXISTS branch_memberships (branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY(branch_id,user_id))`,
    `CREATE TABLE IF NOT EXISTS company_modules (company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, module_key TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(company_id,module_key))`,
    `CREATE TABLE IF NOT EXISTS quotes (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, contact_id TEXT, number TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','sent','accepted','declined','converted')), currency TEXT NOT NULL DEFAULT 'USD', subtotal INTEGER NOT NULL DEFAULT 0, discount INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, valid_until TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number), FOREIGN KEY(contact_id) REFERENCES contacts(id) ON DELETE SET NULL)`,
    `CREATE TABLE IF NOT EXISTS quote_lines (id TEXT PRIMARY KEY, quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE, description TEXT NOT NULL, quantity REAL NOT NULL CHECK(quantity>0), unit_price INTEGER NOT NULL CHECK(unit_price>=0), line_total INTEGER NOT NULL CHECK(line_total>=0))`,
    `CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, contact_id TEXT, quote_id TEXT REFERENCES quotes(id) ON DELETE SET NULL, number TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'invoice' CHECK(source IN ('invoice','pos')), status TEXT NOT NULL DEFAULT 'unpaid' CHECK(status IN ('unpaid','partial','paid','void')), currency TEXT NOT NULL DEFAULT 'USD', subtotal INTEGER NOT NULL DEFAULT 0, discount INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, due_date TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,number), FOREIGN KEY(contact_id) REFERENCES contacts(id) ON DELETE SET NULL)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_quote_unique ON invoices(quote_id) WHERE quote_id IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS invoice_lines (id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, description TEXT NOT NULL, quantity REAL NOT NULL CHECK(quantity>0), unit_price INTEGER NOT NULL CHECK(unit_price>=0), line_total INTEGER NOT NULL CHECK(line_total>=0))`,
    `CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE, amount INTEGER NOT NULL CHECK(amount>0), method TEXT NOT NULL CHECK(method IN ('cash','card','bank','other')), reference TEXT, received_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS inbox_threads (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, contact_id TEXT, channel TEXT NOT NULL DEFAULT 'manual' CHECK(channel IN ('manual','whatsapp','email','web')), subject TEXT, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','pending','closed')), assigned_to TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY(contact_id) REFERENCES contacts(id) ON DELETE SET NULL)`,
    `CREATE TABLE IF NOT EXISTS inbox_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES inbox_threads(id) ON DELETE CASCADE, sender_type TEXT NOT NULL CHECK(sender_type IN ('customer','staff','system')), sender_id TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS activities (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, user_id TEXT REFERENCES users(id) ON DELETE SET NULL, contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL, kind TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, sku TEXT, barcode TEXT, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT 'each', cost_price INTEGER NOT NULL DEFAULT 0 CHECK(cost_price>=0), sale_price INTEGER NOT NULL DEFAULT 0 CHECK(sale_price>=0), reorder_point REAL NOT NULL DEFAULT 0 CHECK(reorder_point>=0), is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,sku), UNIQUE(company_id,barcode))`,
    `CREATE INDEX IF NOT EXISTS idx_products_company ON products(company_id,name)`,
    `CREATE TABLE IF NOT EXISTS warehouses (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, name TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(company_id,name))`,
    `CREATE TABLE IF NOT EXISTS stock_movements (id TEXT PRIMARY KEY, company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, product_id TEXT NOT NULL REFERENCES products(id), warehouse_id TEXT NOT NULL REFERENCES warehouses(id), branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL, quantity REAL NOT NULL CHECK(quantity<>0), kind TEXT NOT NULL CHECK(kind IN ('opening','adjustment','receipt','sale','transfer_in','transfer_out')), note TEXT NOT NULL DEFAULT '', reference TEXT, created_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)` ,
    `CREATE INDEX IF NOT EXISTS idx_stock_company_product ON stock_movements(company_id,product_id,created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_warehouse ON stock_movements(company_id,warehouse_id,created_at DESC)`
  ], 'write');
  const membershipSql = await db.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='memberships'");
  if (membershipSql.rows[0]?.sql && !membershipSql.rows[0].sql.includes("'manager'")) {
    await db.batch([
      `CREATE TABLE memberships_new (company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'owner' CHECK(role IN ('owner','admin','manager','sales','cashier','accountant','viewer','member')), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(company_id,user_id))`,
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
}
