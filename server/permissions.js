// Phase I: role-based clean interface — one source of truth for which
// modules each role may view/edit. Effective permission =
//   company module toggle (company_modules)
//   AND role matrix (role_permissions overrides, else ROLE_DEFAULTS below)
//   AND hard limits (integrations + settings/team are owner/admin only).
// Owner/admin always have full access and cannot be locked out.
import { db } from './db.js';

export const MODULES = [
  ['crm', 'Contacts & leads'], ['quotes', 'Quotes'], ['invoices', 'Invoices'],
  ['pos', 'Point of sale'], ['inbox', 'Inbox'], ['inventory', 'Inventory'],
  ['purchasing', 'Purchasing & supplier bills'], ['expenses', 'Expenses'],
  ['accounting', 'Accounting & reports'], ['manufacturing', 'Manufacturing'],
  ['quality', 'Quality & maintenance'], ['operations', 'Operations'],
  ['contracts', 'Recurring contracts'], ['rentals', 'Rentals & bookings'],
  ['campaigns', 'Email/SMS campaigns'], ['automation', 'Follow-up automation'],
  ['projects', 'Projects & tasks'], ['helpdesk', 'Helpdesk'],
  ['hr', 'Employees, attendance & leave'], ['payroll', 'Payroll, hiring & reviews'],
  ['documents', 'Documents, e-sign & wiki'], ['storefront', 'Storefront & customer portal'],
  ['approvals', 'Approvals & permissions'], ['commissions', 'Commissions & sales targets'], ['integrations', 'Integrations (WhatsApp/email/SMS)'],
];
export const MODULE_KEYS = MODULES.map(([k]) => k);
export const ROLES = ['owner', 'admin', 'manager', 'hr', 'sales', 'cashier', 'accountant', 'viewer', 'member'];
// Modules a non-admin role can never be granted, whatever the matrix says.
export const HARD_ADMIN_MODULES = ['integrations'];

// [view, edit] per module; anything not listed = no access.
// Expenses edit = submit own reimbursement (decision/payment stay role-gated
// inside the expense routes).
const E = [true, true], V = [true, false];
export const ROLE_DEFAULTS = {
  manager: {
    crm: E, quotes: E, invoices: E, pos: V, inbox: E, inventory: E, purchasing: E,
    expenses: E, accounting: V, manufacturing: E, quality: E, operations: E,
    contracts: E, rentals: E, campaigns: E, automation: E, projects: E,
    helpdesk: E, hr: V, payroll: V, documents: E, storefront: E, approvals: E, commissions: E,
  },
  sales: {
    crm: E, quotes: E, invoices: V, inbox: E, inventory: V, expenses: E,
    contracts: V, rentals: V, campaigns: V, automation: V, projects: V,
    helpdesk: V, documents: V, storefront: V, approvals: V, commissions: V,
  },
  cashier: {
    crm: V, invoices: E, pos: E, inventory: V, expenses: E, documents: V, commissions: V,
  },
  accountant: {
    crm: V, quotes: V, invoices: E, inventory: V, purchasing: E, expenses: E,
    accounting: E, operations: V, contracts: V, rentals: V, hr: V, payroll: V,
    documents: V, storefront: V, approvals: V, commissions: V,
  },
  hr: {
    inbox: V, expenses: E, projects: V, helpdesk: V, hr: E, payroll: E,
    documents: E, approvals: V, commissions: V,
  },
  viewer: {
    crm: V, quotes: V, invoices: V, inventory: V, contracts: V, projects: V,
    documents: V,
  },
  member: {
    crm: V, inbox: E, expenses: E, projects: E, helpdesk: E, documents: V,
  },
};

export async function moduleEnabled(companyId, key) {
  const r = await db.execute({ sql: 'SELECT enabled FROM company_modules WHERE company_id=? AND module_key=?', args: [companyId, key] });
  return !r.rows.length || Number(r.rows[0].enabled) === 1; // no row = enabled
}

export async function permissionFor(companyId, role, moduleKey) {
  if (role === 'owner' || role === 'admin') return { view: true, edit: true };
  if (HARD_ADMIN_MODULES.includes(moduleKey)) return { view: false, edit: false };
  const r = await db.execute({ sql: 'SELECT can_view,can_edit FROM role_permissions WHERE company_id=? AND role=? AND module_key=?', args: [companyId, role, moduleKey] });
  if (r.rows.length) {
    const view = Number(r.rows[0].can_view) === 1;
    return { view, edit: view && Number(r.rows[0].can_edit) === 1 };
  }
  const d = ROLE_DEFAULTS[role]?.[moduleKey];
  return d ? { view: d[0], edit: d[0] && d[1] } : { view: false, edit: false };
}

// Phase J: brief in-memory cache (15s) — the API guard runs on every request.
// Matrix/toggle writes call invalidatePermissions() so changes apply at once;
// TTL bounds staleness across serverless instances.
const permCache = new Map();
export function invalidatePermissions(companyId) {
  for (const k of permCache.keys()) if (!companyId || k.startsWith(companyId + ':')) permCache.delete(k);
}

// Full effective list for one user: company toggle AND role permission.
export async function effectiveModules(companyId, role) {
  const cacheKey = companyId + ':' + role, hit = permCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return hit.value;
  const value = await computeEffectiveModules(companyId, role);
  permCache.set(cacheKey, { value, exp: Date.now() + 15000 });
  return value;
}

async function computeEffectiveModules(companyId, role) {
  const [toggles, saved] = await Promise.all([
    db.execute({ sql: 'SELECT module_key,enabled FROM company_modules WHERE company_id=?', args: [companyId] }),
    db.execute({ sql: 'SELECT module_key,can_view,can_edit FROM role_permissions WHERE company_id=? AND role=?', args: [companyId, role] }),
  ]);
  const toggleMap = Object.fromEntries(toggles.rows.map(r => [r.module_key, Number(r.enabled) === 1]));
  const savedMap = Object.fromEntries(saved.rows.map(r => [r.module_key, r]));
  const isAdmin = role === 'owner' || role === 'admin';
  return MODULES.map(([key, label]) => {
    const enabled = toggleMap[key] !== false;
    let view, edit;
    if (isAdmin) { view = true; edit = true; }
    else if (HARD_ADMIN_MODULES.includes(key)) { view = false; edit = false; }
    else if (savedMap[key]) {
      view = Number(savedMap[key].can_view) === 1;
      edit = view && Number(savedMap[key].can_edit) === 1;
    } else {
      const d = ROLE_DEFAULTS[role]?.[key];
      view = !!d?.[0]; edit = !!(d?.[0] && d?.[1]);
    }
    return { key, label, enabled, view: enabled && view, edit: enabled && edit };
  });
}

export const LANDING_VIEW = {
  owner: 'Overview', admin: 'Overview', manager: 'Overview',
  cashier: 'Point of sale', hr: 'Employees', accountant: 'Accounting',
  sales: 'Opportunities', viewer: 'Overview', member: 'Overview',
};
