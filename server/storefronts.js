// Phase K: storefronts — every company can add its own storefront website
// with its own separate public link (/store/<slug>), and more than one per
// company (main + branch/campaign links). Public page is a full company
// website (hero, reach, why-us, offers, order steps, partners, catalogue)
// with editable sections; order requests land in the owning company only.
// The legacy single-slug settings endpoint syncs to the primary storefront.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import QRCode from 'qrcode';
import { db } from './db.js';
import { notifyRoles, audit, validImage } from './phase-a.js';
import { moduleEnabled, permissionFor } from './permissions.js';
import { gatewayPublicState, createCheckout, invoiceForPayment } from './online-payments.js';
import { validPhone } from './phase-l.js';

export const RESERVED_SLUGS = new Set(['api', 'admin', 'login', 'logout', 'signup', 'register', 'store', 'stores',
  'portal', 'sign', 'settings', 'dashboard', 'app', 'www', 'fieldnote', 'support', 'help', 'about', 'pricing',
  'assets', 'static', 'public', 'health', 'jobs', 'webhooks', 'auth', 'account', 'billing', 'new', 'edit']);

export const slugify = value => String(value || '').toLowerCase().normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '');

const slugSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/,
  'Link can use lowercase letters, numbers and hyphens (2–60 characters).');
const colorSchema = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex colour like #405c3d.');
const pointSchema = z.object({ title: z.string().trim().max(120).default(''), text: z.string().trim().max(500).default('') });
const sectionsSchema = z.object({
  reachTitle: z.string().trim().max(160).optional(), reachText: z.string().trim().max(1000).optional(),
  whyTitle: z.string().trim().max(160).optional(), whyPoints: z.array(pointSchema).max(4).optional(),
  offersTitle: z.string().trim().max(160).optional(), offersText: z.string().trim().max(1000).optional(),
  stepsTitle: z.string().trim().max(160).optional(), steps: z.array(pointSchema).max(6).optional(),
  partners: z.array(z.string().trim().min(1).max(120)).max(24).optional(),
  aboutTitle: z.string().trim().max(160).optional(), aboutText: z.string().trim().max(3000).optional(),
  trustPoints: z.array(z.string().trim().min(1).max(120)).max(6).optional(),
}).strict();
const storefrontSchema = z.object({
  name: z.string().trim().min(2).max(140).optional(),
  slug: slugSchema.optional(),
  branchId: z.string().uuid().nullable().optional(),
  enabled: z.boolean().optional(), isPrimary: z.boolean().optional(),
  sectorLabel: z.string().trim().max(140).optional(),
  headline: z.string().trim().max(200).optional(), subcopy: z.string().trim().max(1000).optional(),
  audience: z.string().trim().max(300).optional(),
  logoDataUrl: z.string().max(900000).nullable().optional(),
  primaryColor: colorSchema.nullable().optional(), accentColor: colorSchema.nullable().optional(),
  contactWhatsapp: z.string().trim().max(40).optional(), contactEmail: z.string().trim().max(254).optional(),
  contactPhone: z.string().trim().max(40).optional(), contactAddress: z.string().trim().max(500).optional(),
  language: z.enum(['en', 'ur', 'ar']).nullable().optional(),
  productMode: z.enum(['all', 'selected']).optional(),
  showPrices: z.boolean().optional(), showStock: z.boolean().optional(),
  sections: sectionsSchema.optional(),
  products: z.array(z.object({ productId: z.string().uuid(), featured: z.boolean().default(false),
    sortOrder: z.number().int().min(0).max(100000).default(0) })).max(500).optional(),
}).strict();

// Original generic defaults (never copied from any reference site); the
// company edits every line in the storefront manager.
export function defaultSections(companyName) {
  return {
    reachTitle: 'Serving customers wherever you are',
    reachText: `Order from ${companyName} and our team will coordinate quantities and delivery details with you directly.`,
    whyTitle: `Why ${companyName}?`,
    whyPoints: [
      { title: 'Clear product details', text: 'Browse categories, pack sizes and specifications before you choose quantities.' },
      { title: 'Direct contact with sales', text: 'Confirm pricing, availability and delivery with our team before approving your order.' },
      { title: 'Order without an account', text: 'Send a request in minutes — no sign-up needed.' },
      { title: 'Reliable supply', text: 'We support businesses with consistent quality and coordinated delivery.' },
    ],
    offersTitle: 'Featured offers', offersText: 'Selected products and quantities for our customers.',
    stepsTitle: 'Prepare your order request',
    steps: [
      { title: 'Choose your products', text: 'Explore the range, categories and pack sizes.' },
      { title: 'Set your quantities', text: 'Add the quantities your business needs.' },
      { title: 'Send your request', text: 'Share your contact details — no account needed.' },
      { title: 'We confirm with you', text: 'Our sales team confirms availability, pricing and delivery.' },
    ],
    partners: [], aboutTitle: `About ${companyName}`,
    aboutText: `${companyName} supplies quality products with direct, personal service. Talk to our team for pricing and availability.`,
    trustPoints: ['Direct contact with sales', 'Order without an account', 'Delivery coordinated with you'],
  };
}
function effectiveSections(row, companyName) {
  let saved = {};
  try { saved = JSON.parse(row.sections_json || '{}') || {}; } catch { saved = {}; }
  const d = defaultSections(companyName);
  const out = { ...d, ...saved };
  if (!Array.isArray(out.whyPoints) || !out.whyPoints.length) out.whyPoints = d.whyPoints;
  if (!Array.isArray(out.steps) || !out.steps.length) out.steps = d.steps;
  if (!Array.isArray(out.partners)) out.partners = [];
  if (!Array.isArray(out.trustPoints) || !out.trustPoints.length) out.trustPoints = d.trustPoints;
  return out;
}

export function registerStorefronts(app, H) {
  const { auth, getCompanySettings, createDocument } = H;
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) {
    console.error('storefronts failed', req.path, e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' }); } };
  const parse = (schema, body, res) => { const p = schema.safeParse(body);
    if (!p.success) { res.status(400).json({ error: p.error.issues[0]?.message || 'Check the details.' }); return null; } return p.data; };
  const guard = async (req, res, next) => {
    try { if (await moduleEnabled(req.identity.companyId, 'storefront')) return next();
      return res.status(403).json({ error: 'This module is turned off for your company. An admin can enable it in Settings.' });
    } catch (e) { console.error('access guard failed', e); return res.status(503).json({ error: 'Access check failed. Please try again in a moment.' }); } };
  const perm = action => async (req, res, next) => {
    try { const p = await permissionFor(req.identity.companyId, req.identity.role, 'storefront');
      if (p[action]) return next();
      return res.status(403).json({ error: `Your role does not have ${action} permission for this module.` });
    } catch (e) { console.error('access guard failed', e); return res.status(503).json({ error: 'Access check failed. Please try again in a moment.' }); } };
  // Adding/editing/deleting a storefront website is an owner/admin action;
  // other roles see it only as far as the permission matrix allows.
  const adminOnly = (req, res, next) => ['owner', 'admin'].includes(req.identity.role)
    ? next() : res.status(403).json({ error: 'Only the company owner or an admin can manage storefronts.' });

  async function slugStatus(slug, companyId, excludeId = null) {
    if (!slug || slug.length < 2) return { available: false, reason: 'Link must be at least 2 characters.' };
    if (RESERVED_SLUGS.has(slug)) return { available: false, reason: 'That link is reserved. Choose another.' };
    const [sf, redir, legacy, company] = await Promise.all([
      db.execute({ sql: 'SELECT id,company_id FROM storefronts WHERE slug=? COLLATE NOCASE', args: [slug] }),
      db.execute({ sql: 'SELECT storefront_id,company_id FROM storefront_slug_redirects WHERE slug=? COLLATE NOCASE', args: [slug] }),
      db.execute({ sql: 'SELECT company_id FROM company_settings WHERE storefront_slug=? COLLATE NOCASE', args: [slug] }),
      db.execute({ sql: 'SELECT id FROM companies WHERE slug=? COLLATE NOCASE', args: [slug] }),
    ]);
    const taken = sf.rows[0];
    if (taken && taken.id !== excludeId) return { available: false, reason: 'That storefront link is already taken.' };
    const r = redir.rows[0];
    if (r && r.storefront_id !== excludeId) return { available: false, reason: 'That link redirects to an existing storefront. Choose another.' };
    if (legacy.rows.length && legacy.rows[0].company_id !== companyId)
      return { available: false, reason: 'That storefront link is already taken.' };
    if (company.rows.length && company.rows[0].id !== companyId)
      return { available: false, reason: 'That storefront link is already taken.' };
    return { available: true };
  }
  async function suggestSlug(base, companyId) {
    const root = slugify(base) || 'store';
    for (let i = 0; i < 50; i++) {
      const candidate = i === 0 ? root : `${root}-${i + 1}`;
      if ((await slugStatus(candidate, companyId)).available) return candidate;
    }
    return `${root}-${randomUUID().slice(0, 6)}`;
  }
  async function selectionFor(storefrontId) {
    const r = await db.execute({ sql: 'SELECT product_id,featured,sort_order FROM storefront_products WHERE storefront_id=? ORDER BY sort_order,product_id', args: [storefrontId] });
    return r.rows;
  }
  async function serialize(row, companyName, settings) {
    const [selection, orders] = await Promise.all([selectionFor(row.id),
      db.execute({ sql: 'SELECT COUNT(*) AS n FROM storefront_orders WHERE storefront_id=?', args: [row.id] })]);
    return {
      id: row.id, companyId: row.company_id, branchId: row.branch_id || null, branchName: row.branch_name || '',
      name: row.name, slug: row.slug, url: `/store/${row.slug}`,
      isPrimary: Number(row.is_primary) === 1, enabled: Number(row.enabled) === 1,
      sectorLabel: row.sector_label || `${companyName} · Storefront`,
      headline: row.headline || `Quality supply from ${companyName}`,
      subcopy: row.subcopy || 'Browse our range, choose quantities and send an order request — our sales team will confirm pricing, availability and delivery with you.',
      audience: row.audience || '',
      logoDataUrl: row.logo_data_url || settings.logoDataUrl || null,
      primaryColor: row.primary_color || settings.primaryColor, accentColor: row.accent_color || settings.accentColor,
      contactWhatsapp: row.contact_whatsapp || '', contactEmail: row.contact_email || settings.email || '',
      contactPhone: row.contact_phone || settings.phone || '', contactAddress: row.contact_address || settings.address || '',
      language: row.language || settings.language || 'en',
      productMode: row.product_mode || 'all', showPrices: Number(row.show_prices) !== 0,
      showStock: Number(row.show_stock) !== 0,
      sections: effectiveSections(row, companyName),
      products: selection.map(x => ({ productId: x.product_id, featured: Number(x.featured) === 1, sortOrder: Number(x.sort_order) })),
      stats: { visits: Number(row.visit_count || 0), orders: Number(orders.rows[0].n || 0) },
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
  async function rowFor(companyId, id) {
    const r = await db.execute({ sql: `SELECT s.*,b.name AS branch_name FROM storefronts s
      LEFT JOIN branches b ON b.id=s.branch_id WHERE s.id=? AND s.company_id=?`, args: [id, companyId] });
    return r.rows[0] || null;
  }
  async function syncLegacyPrimary(companyId, userId) {
    const primary = (await db.execute({ sql: 'SELECT slug,enabled FROM storefronts WHERE company_id=? ORDER BY is_primary DESC,created_at LIMIT 1', args: [companyId] })).rows[0];
    if (!primary) return;
    await db.execute({ sql: `INSERT INTO company_settings(company_id,storefront_slug,storefront_enabled,updated_by,updated_at)
      VALUES(?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(company_id) DO UPDATE SET storefront_slug=excluded.storefront_slug,
      storefront_enabled=excluded.storefront_enabled,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`,
      args: [companyId, primary.slug, Number(primary.enabled) ? 1 : 0, userId || null] });
  }
  async function saveSelection(companyId, storefrontId, products) {
    if (products === undefined) return null;
    const ids = [...new Set(products.map(p => p.productId))];
    if (ids.length) {
      const found = await db.execute({ sql: `SELECT id FROM products WHERE company_id=? AND id IN (${ids.map(() => '?').join(',')})`, args: [companyId, ...ids] });
      if (found.rows.length !== ids.length) return 'One of the selected products does not belong to this company.';
    }
    const ops = [{ sql: 'DELETE FROM storefront_products WHERE storefront_id=?', args: [storefrontId] }];
    for (const p of products) ops.push({ sql: `INSERT OR REPLACE INTO storefront_products(storefront_id,company_id,product_id,featured,sort_order)
      VALUES(?,?,?,?,?)`, args: [storefrontId, companyId, p.productId, p.featured ? 1 : 0, p.sortOrder || 0] });
    await db.batch(ops, 'write');
    return null;
  }
  async function validBranch(companyId, branchId) {
    if (!branchId) return true;
    const r = await db.execute({ sql: 'SELECT id FROM branches WHERE id=? AND company_id=?', args: [branchId, companyId] });
    return !!r.rows.length;
  }

  // ---------- manager ----------
  app.get('/api/storefronts', auth, guard, perm('view'), wrap(async (req, res) => {
    const settings = await getCompanySettings(req.identity.companyId);
    const rows = (await db.execute({ sql: `SELECT s.*,b.name AS branch_name FROM storefronts s
      LEFT JOIN branches b ON b.id=s.branch_id WHERE s.company_id=? ORDER BY s.is_primary DESC,s.created_at`,
      args: [req.identity.companyId] })).rows;
    const portal = (await db.execute({ sql: 'SELECT portal_enabled FROM company_settings WHERE company_id=?', args: [req.identity.companyId] })).rows[0];
    res.json({ storefronts: await Promise.all(rows.map(r => serialize(r, settings.displayName, settings))),
      portalEnabled: !portal || portal.portal_enabled === null || Number(portal.portal_enabled) === 1,
      canManage: ['owner', 'admin'].includes(req.identity.role),
      suggestedSlug: await suggestSlug(settings.displayName, req.identity.companyId) });
  }));
  app.get('/api/storefronts/slug-check', auth, guard, perm('view'), wrap(async (req, res) => {
    const slug = slugify(req.query.slug || '');
    const status = await slugStatus(slug, req.identity.companyId, req.query.excludeId || null);
    res.json({ slug, ...status, suggestion: status.available ? slug : await suggestSlug(slug || 'store', req.identity.companyId) });
  }));
  app.post('/api/storefronts', auth, guard, adminOnly, wrap(async (req, res) => {
    const d = parse(storefrontSchema.required({ name: true }), req.body, res); if (!d) return;
    if (d.logoDataUrl && !validImage(d.logoDataUrl)) return res.status(400).json({ error: 'Logo must be a PNG, JPEG or WebP image up to 512 KB.' });
    if (!await validBranch(req.identity.companyId, d.branchId)) return res.status(400).json({ error: 'Choose a branch from this company.' });
    const settings = await getCompanySettings(req.identity.companyId);
    const slug = d.slug || await suggestSlug(d.name, req.identity.companyId);
    const status = await slugStatus(slug, req.identity.companyId);
    if (!status.available) return res.status(409).json({ error: status.reason, suggestion: await suggestSlug(slug, req.identity.companyId) });
    const existing = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM storefronts WHERE company_id=?', args: [req.identity.companyId] });
    const isPrimary = d.isPrimary === true || Number(existing.rows[0].n) === 0;
    const id = randomUUID();
    const ops = [];
    if (isPrimary) ops.push({ sql: 'UPDATE storefronts SET is_primary=0 WHERE company_id=?', args: [req.identity.companyId] });
    ops.push({ sql: `INSERT INTO storefronts(id,company_id,branch_id,name,slug,is_primary,enabled,sector_label,headline,subcopy,audience,
        logo_data_url,primary_color,accent_color,contact_whatsapp,contact_email,contact_phone,contact_address,language,
        product_mode,show_prices,show_stock,sections_json,created_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [id, req.identity.companyId, d.branchId || null, d.name, slug, isPrimary ? 1 : 0, d.enabled === false ? 0 : 1,
        d.sectorLabel || '', d.headline || '', d.subcopy || '', d.audience || '', d.logoDataUrl || null,
        d.primaryColor || null, d.accentColor || null, d.contactWhatsapp || '', d.contactEmail || '',
        d.contactPhone || '', d.contactAddress || '', d.language || null, d.productMode || 'all',
        d.showPrices === false ? 0 : 1, d.showStock === false ? 0 : 1,
        JSON.stringify(d.sections || defaultSections(settings.displayName)), req.identity.sub] });
    await db.batch(ops, 'write');
    const selErr = await saveSelection(req.identity.companyId, id, d.products);
    if (selErr) { await db.execute({ sql: 'DELETE FROM storefronts WHERE id=?', args: [id] }); return res.status(400).json({ error: selErr }); }
    await syncLegacyPrimary(req.identity.companyId, req.identity.sub);
    await audit(req.identity, 'storefront_created', 'storefront', id, `${d.name} /store/${slug}`);
    res.status(201).json({ storefront: await serialize(await rowFor(req.identity.companyId, id), settings.displayName, settings) });
  }));
  app.put('/api/storefronts/:id', auth, guard, adminOnly, wrap(async (req, res) => {
    const d = parse(storefrontSchema, req.body, res); if (!d) return;
    const cur = await rowFor(req.identity.companyId, req.params.id);
    if (!cur) return res.status(404).json({ error: 'Storefront not found.' });
    if (d.logoDataUrl && !validImage(d.logoDataUrl)) return res.status(400).json({ error: 'Logo must be a PNG, JPEG or WebP image up to 512 KB.' });
    if (d.branchId !== undefined && !await validBranch(req.identity.companyId, d.branchId))
      return res.status(400).json({ error: 'Choose a branch from this company.' });
    if (d.slug && d.slug !== cur.slug) {
      const status = await slugStatus(d.slug, req.identity.companyId, cur.id);
      if (!status.available) return res.status(409).json({ error: status.reason, suggestion: await suggestSlug(d.slug, req.identity.companyId) });
    }
    const settings = await getCompanySettings(req.identity.companyId);
    const sections = d.sections ? { ...effectiveSections(cur, settings.displayName), ...d.sections } : null;
    const pick = (v, old) => v === undefined ? old : v;
    const ops = [];
    if (d.isPrimary === true) ops.push({ sql: 'UPDATE storefronts SET is_primary=0 WHERE company_id=? AND id!=?', args: [req.identity.companyId, cur.id] });
    if (d.slug && d.slug !== cur.slug) {
      // Old link keeps working as a redirect; renaming back reclaims it.
      ops.push({ sql: 'DELETE FROM storefront_slug_redirects WHERE slug=? COLLATE NOCASE AND storefront_id=?', args: [d.slug, cur.id] });
      ops.push({ sql: `INSERT OR REPLACE INTO storefront_slug_redirects(slug,storefront_id,company_id) VALUES(?,?,?)`,
        args: [cur.slug, cur.id, req.identity.companyId] });
    }
    ops.push({ sql: `UPDATE storefronts SET branch_id=?,name=?,slug=?,is_primary=?,enabled=?,sector_label=?,headline=?,subcopy=?,
        audience=?,logo_data_url=?,primary_color=?,accent_color=?,contact_whatsapp=?,contact_email=?,contact_phone=?,
        contact_address=?,language=?,product_mode=?,show_prices=?,show_stock=?,sections_json=?,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND company_id=?`,
      args: [pick(d.branchId, cur.branch_id), pick(d.name, cur.name), pick(d.slug, cur.slug),
        d.isPrimary === undefined ? Number(cur.is_primary) : (d.isPrimary ? 1 : 0),
        d.enabled === undefined ? Number(cur.enabled) : (d.enabled ? 1 : 0),
        pick(d.sectorLabel, cur.sector_label), pick(d.headline, cur.headline), pick(d.subcopy, cur.subcopy),
        pick(d.audience, cur.audience), pick(d.logoDataUrl, cur.logo_data_url),
        pick(d.primaryColor, cur.primary_color), pick(d.accentColor, cur.accent_color),
        pick(d.contactWhatsapp, cur.contact_whatsapp), pick(d.contactEmail, cur.contact_email),
        pick(d.contactPhone, cur.contact_phone), pick(d.contactAddress, cur.contact_address),
        pick(d.language, cur.language), pick(d.productMode, cur.product_mode),
        d.showPrices === undefined ? Number(cur.show_prices) : (d.showPrices ? 1 : 0),
        d.showStock === undefined ? Number(cur.show_stock) : (d.showStock ? 1 : 0),
        sections ? JSON.stringify(sections) : cur.sections_json, cur.id, req.identity.companyId] });
    await db.batch(ops, 'write');
    const selErr = await saveSelection(req.identity.companyId, cur.id, d.products);
    if (selErr) return res.status(400).json({ error: selErr });
    await syncLegacyPrimary(req.identity.companyId, req.identity.sub);
    await audit(req.identity, 'storefront_updated', 'storefront', cur.id,
      `${pick(d.name, cur.name)} /store/${pick(d.slug, cur.slug)}${d.slug && d.slug !== cur.slug ? ` (renamed from ${cur.slug})` : ''}`);
    res.json({ storefront: await serialize(await rowFor(req.identity.companyId, cur.id), settings.displayName, settings) });
  }));
  app.post('/api/storefronts/:id/primary', auth, guard, adminOnly, wrap(async (req, res) => {
    const cur = await rowFor(req.identity.companyId, req.params.id);
    if (!cur) return res.status(404).json({ error: 'Storefront not found.' });
    await db.batch([
      { sql: 'UPDATE storefronts SET is_primary=0 WHERE company_id=?', args: [req.identity.companyId] },
      { sql: 'UPDATE storefronts SET is_primary=1,updated_at=CURRENT_TIMESTAMP WHERE id=?', args: [cur.id] },
    ], 'write');
    await syncLegacyPrimary(req.identity.companyId, req.identity.sub);
    await audit(req.identity, 'storefront_primary', 'storefront', cur.id, `/store/${cur.slug}`);
    res.json({ ok: true });
  }));
  app.delete('/api/storefronts/:id', auth, guard, adminOnly, wrap(async (req, res) => {
    const cur = await rowFor(req.identity.companyId, req.params.id);
    if (!cur) return res.status(404).json({ error: 'Storefront not found.' });
    await db.execute({ sql: 'DELETE FROM storefronts WHERE id=? AND company_id=?', args: [cur.id, req.identity.companyId] });
    if (Number(cur.is_primary) === 1) {
      const next = (await db.execute({ sql: 'SELECT id FROM storefronts WHERE company_id=? ORDER BY created_at LIMIT 1', args: [req.identity.companyId] })).rows[0];
      if (next) await db.execute({ sql: 'UPDATE storefronts SET is_primary=1 WHERE id=?', args: [next.id] });
    }
    await syncLegacyPrimary(req.identity.companyId, req.identity.sub);
    await audit(req.identity, 'storefront_deleted', 'storefront', cur.id, `${cur.name} /store/${cur.slug}`);
    res.json({ ok: true });
  }));
  app.get('/api/storefronts/:id/qr', auth, guard, perm('view'), wrap(async (req, res) => {
    const cur = await rowFor(req.identity.companyId, req.params.id);
    if (!cur) return res.status(404).json({ error: 'Storefront not found.' });
    const origin = `${req.get('x-forwarded-proto') || req.protocol}://${req.get('host')}`;
    const url = `${origin}/store/${cur.slug}`;
    res.json({ url, qrDataUrl: await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 480 }) });
  }));

  // ---------- legacy single-storefront settings (syncs to primary) ----------
  app.get('/api/storefront/settings', auth, guard, perm('view'), wrap(async (req, res) => {
    const primary = (await db.execute({ sql: `SELECT slug,enabled FROM storefronts WHERE company_id=?
      ORDER BY is_primary DESC,created_at LIMIT 1`, args: [req.identity.companyId] })).rows[0];
    const c = (await db.execute({ sql: `SELECT c.slug AS company_slug,s.storefront_slug,s.storefront_enabled,s.portal_enabled
      FROM companies c LEFT JOIN company_settings s ON s.company_id=c.id WHERE c.id=?`, args: [req.identity.companyId] })).rows[0];
    const slug = primary?.slug || c.storefront_slug || c.company_slug;
    res.json({ slug, enabled: primary ? Number(primary.enabled) === 1 : Number(c.storefront_enabled) === 1,
      portalEnabled: c.portal_enabled === null || Number(c.portal_enabled) === 1, url: `/store/${slug}` });
  }));
  app.put('/api/storefront/settings', auth, guard, adminOnly, wrap(async (req, res) => {
    const d = parse(z.object({ slug: slugSchema.optional(), enabled: z.boolean().optional(),
      portalEnabled: z.boolean().optional() }), req.body, res);
    if (!d) return;
    const settings = await getCompanySettings(req.identity.companyId);
    let primary = (await db.execute({ sql: `SELECT * FROM storefronts WHERE company_id=?
      ORDER BY is_primary DESC,created_at LIMIT 1`, args: [req.identity.companyId] })).rows[0];
    if (d.slug && d.slug !== primary?.slug) {
      const status = await slugStatus(d.slug, req.identity.companyId, primary?.id || null);
      if (!status.available) return res.status(409).json({ error: status.reason });
    }
    if (!primary) {
      const id = randomUUID();
      const slug = d.slug || await suggestSlug(settings.displayName, req.identity.companyId);
      await db.execute({ sql: `INSERT INTO storefronts(id,company_id,name,slug,is_primary,enabled,sections_json,created_by)
        VALUES(?,?,?,?,1,?,?,?)`, args: [id, req.identity.companyId, settings.displayName, slug,
        d.enabled ? 1 : 0, JSON.stringify(defaultSections(settings.displayName)), req.identity.sub] });
      primary = await rowFor(req.identity.companyId, id);
    } else if (d.slug || d.enabled !== undefined) {
      const ops = [];
      if (d.slug && d.slug !== primary.slug) {
        ops.push({ sql: 'DELETE FROM storefront_slug_redirects WHERE slug=? COLLATE NOCASE AND storefront_id=?', args: [d.slug, primary.id] });
        ops.push({ sql: 'INSERT OR REPLACE INTO storefront_slug_redirects(slug,storefront_id,company_id) VALUES(?,?,?)',
          args: [primary.slug, primary.id, req.identity.companyId] });
      }
      ops.push({ sql: 'UPDATE storefronts SET slug=?,enabled=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
        args: [d.slug || primary.slug, d.enabled === undefined ? Number(primary.enabled) : (d.enabled ? 1 : 0), primary.id] });
      await db.batch(ops, 'write');
    }
    const cur = (await db.execute({ sql: 'SELECT portal_enabled FROM company_settings WHERE company_id=?', args: [req.identity.companyId] })).rows[0] || {};
    await db.execute({ sql: `INSERT INTO company_settings(company_id,portal_enabled,updated_by,updated_at)
      VALUES(?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(company_id) DO UPDATE SET portal_enabled=excluded.portal_enabled,
      updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`,
      args: [req.identity.companyId,
        d.portalEnabled !== undefined ? (d.portalEnabled ? 1 : 0)
          : (cur.portal_enabled === null || cur.portal_enabled === undefined ? 1 : Number(cur.portal_enabled)),
        req.identity.sub] });
    await syncLegacyPrimary(req.identity.companyId, req.identity.sub);
    await audit(req.identity, 'storefront_settings', 'storefront', primary.id, JSON.stringify(d));
    res.json({ ok: true });
  }));

  // ---------- order requests (manager) ----------
  app.get('/api/storefront/orders', auth, guard, perm('view'), wrap(async (req, res) => {
    const r = await db.execute({ sql: 'SELECT * FROM storefront_orders WHERE company_id=? ORDER BY created_at DESC LIMIT 200', args: [req.identity.companyId] });
    res.json({ orders: r.rows.map(x => ({ ...x, items: JSON.parse(x.items_json || '[]') })) });
  }));
  app.patch('/api/storefront/orders/:id', auth, guard, perm('edit'), wrap(async (req, res) => {
    const d = parse(z.object({ status: z.enum(['new', 'confirmed', 'cancelled']) }), req.body, res);
    if (!d) return;
    const r = await db.execute({ sql: 'UPDATE storefront_orders SET status=? WHERE id=? AND company_id=?', args: [d.status, req.params.id, req.identity.companyId] });
    if (!r.rowsAffected) return res.status(404).json({ error: 'Order request not found.' });
    res.json({ ok: true });
  }));

  // ---------- public storefront website ----------
  async function resolveSlug(slug) {
    const direct = (await db.execute({ sql: `SELECT s.*,b.name AS branch_name,c.name AS company_name FROM storefronts s
      JOIN companies c ON c.id=s.company_id AND c.archived_at IS NULL LEFT JOIN branches b ON b.id=s.branch_id
      WHERE s.slug=? COLLATE NOCASE`, args: [slug] })).rows[0];
    if (direct) return { row: direct, redirectedFrom: null };
    const redir = (await db.execute({ sql: `SELECT s.*,b.name AS branch_name,c.name AS company_name
      FROM storefront_slug_redirects r JOIN storefronts s ON s.id=r.storefront_id
      JOIN companies c ON c.id=s.company_id AND c.archived_at IS NULL LEFT JOIN branches b ON b.id=s.branch_id
      WHERE r.slug=? COLLATE NOCASE`, args: [slug] })).rows[0];
    return redir ? { row: redir, redirectedFrom: slug } : { row: null, redirectedFrom: null };
  }
  async function publicProducts(row) {
    const branchStock = row.branch_id
      ? `COALESCE((SELECT SUM(sm.quantity) FROM stock_movements sm JOIN warehouses w ON w.id=sm.warehouse_id
          WHERE sm.company_id=p.company_id AND sm.product_id=p.id AND w.branch_id=?),0)`
      : `COALESCE((SELECT SUM(sm.quantity) FROM stock_movements sm WHERE sm.company_id=p.company_id AND sm.product_id=p.id),0)`;
    const args = row.branch_id ? [row.branch_id] : [];
    let sql = `SELECT p.id,p.name,p.category,p.unit,p.sale_price,p.sku,p.pack_size,p.specification,
      ${branchStock} AS stock, COALESCE(sp.featured,0) AS featured, COALESCE(sp.sort_order,0) AS sort_order
      FROM products p LEFT JOIN storefront_products sp ON sp.storefront_id=? AND sp.product_id=p.id
      WHERE p.company_id=? AND p.is_active=1`;
    args.push(row.id, row.company_id);
    if (row.product_mode === 'selected') sql += ' AND sp.product_id IS NOT NULL';
    sql += ' ORDER BY featured DESC,sort_order,p.name LIMIT 500';
    const r = await db.execute({ sql, args });
    const showPrices = Number(row.show_prices) !== 0, showStock = Number(row.show_stock) !== 0;
    return r.rows.map(p => ({ id: p.id, name: p.name, category: p.category, unit: p.unit, sku: p.sku,
      packSize: p.pack_size || '', specification: p.specification || '',
      sale_price: showPrices ? Number(p.sale_price) : null,
      stock: showStock ? Number(p.stock) : null, inStock: showStock ? Number(p.stock) > 0 : null,
      featured: Number(p.featured) === 1, sortOrder: Number(p.sort_order) }));
  }
  app.get('/api/store/:slug', wrap(async (req, res) => {
    const { row, redirectedFrom } = await resolveSlug(String(req.params.slug || '').toLowerCase());
    if (!row || Number(row.enabled) !== 1 || !await moduleEnabled(row.company_id, 'storefront'))
      return res.status(404).json({ error: 'Store not found.' });
    if (req.query.preview !== '1')
      await db.execute({ sql: 'UPDATE storefronts SET visit_count=visit_count+1 WHERE id=?', args: [row.id] });
    const settings = await getCompanySettings(row.company_id);
    const store = await serialize(row, settings.displayName, settings);
    const products = await publicProducts(row);
    res.json({ store: { ...store, companyName: settings.displayName, canonicalSlug: row.slug, redirectedFrom,
        currencyCode: settings.currencyCode, currencySymbol: settings.currencySymbol,
        dir: ['ar', 'ur'].includes(store.language) ? 'rtl' : 'ltr',
        vat: { enabled: settings.zatcaEnabled, rateBps: settings.zatcaRateBps, pricesIncludeVat: settings.pricesIncludeVat,
          note: settings.zatcaEnabled
            ? (settings.pricesIncludeVat ? `Prices include VAT (${settings.zatcaRateBps / 100}%).` : `VAT (${settings.zatcaRateBps / 100}%) applies on invoice.`)
            : '' },
        categories: [...new Set(products.map(p => p.category).filter(Boolean))].sort(),
        // Phase Q6: pay-online availability (clear setup state when the
        // company has no gateway keys — order request stays the fallback).
        onlinePayments: await gatewayPublicState(row.company_id) },
      products });
  }));

  // Public order requests: tighter per-IP+store limit + honeypot.
  const orderHits = new Map();
  app.post('/api/store/:slug/order', wrap(async (req, res) => {
    const d = parse(z.object({ name: z.string().trim().min(2).max(140),
      email: z.union([z.string().trim().email('Enter a valid email address.').max(254), z.literal('')]).optional(), phone: z.string().trim().max(40).optional(),
      whatsapp: z.string().trim().max(40).optional(), city: z.string().trim().max(120).optional(),
      address: z.string().trim().max(500).optional(), note: z.string().trim().max(1000).optional(),
      website: z.string().max(200).optional(), // honeypot: humans never fill this
      // Phase Q6: 'online' = pay now through the company's gateway (order +
      // invoice + checkout); falls back to a plain order request when the
      // company has no gateway set up. Default stays order request.
      paymentMethod: z.enum(['request', 'online']).default('request'),
      gateway: z.enum(['moyasar', 'stripe']).optional(),
      items: z.array(z.object({ productId: z.string().uuid(), quantity: z.number().positive().max(1000, 'Quantity per item cannot exceed 1000. Contact the store for bulk orders.') })).min(1).max(50) }),
      req.body, res);
    if (!d) return;
    if (d.website) return res.status(201).json({ ok: true, orderId: null, total: null,
      message: 'Order request received. The team will confirm availability and pricing with you.' });
    const key = `${req.ip || 'local'}:${req.params.slug}`, now = Date.now();
    if (orderHits.size > 5000) for (const [k, v] of orderHits) {
      const live = v.filter(t => now - t < 60000);
      if (live.length) orderHits.set(k, live); else orderHits.delete(k);
    }
    const hits = (orderHits.get(key) || []).filter(t => now - t < 60000);
    res.set('RateLimit-Limit', '10');
    res.set('RateLimit-Remaining', String(Math.max(0, 10 - hits.length - 1)));
    if (hits.length >= 10) { res.set('Retry-After', '60'); return res.status(429).json({ error: 'Too many order requests. Please wait a minute and try again.' }); }
    hits.push(now); orderHits.set(key, hits);
    const { row } = await resolveSlug(String(req.params.slug || '').toLowerCase());
    if (!row || Number(row.enabled) !== 1 || !await moduleEnabled(row.company_id, 'storefront'))
      return res.status(404).json({ error: 'Store not found.' });
    const phone = d.whatsapp || d.phone || '';
    // The store must be able to reach the buyer: a valid phone/WhatsApp
    // number or a valid email is required (email format checked above).
    if (!validPhone(phone) && !d.email)
      return res.status(400).json({ error: 'Add a valid phone/WhatsApp number or a valid email so the store can contact you about this order.' });
    if (phone && !validPhone(phone) && !d.email)
      return res.status(400).json({ error: 'That phone/WhatsApp number does not look valid. Check it, or add a valid email.' });
    // Aggregate duplicate items before the stock cap.
    const aggregated = new Map();
    for (const item of d.items) aggregated.set(item.productId, (aggregated.get(item.productId) || 0) + item.quantity);
    const items = [...aggregated].map(([productId, quantity]) => ({ productId, quantity }));
    if (items.some(i => i.quantity > 1000))
      return res.status(400).json({ error: 'Quantity per item cannot exceed 1000. Contact the store for bulk orders.' });
    const lines = []; let total = 0;
    for (const item of items) {
      const stockSql = row.branch_id
        ? `COALESCE((SELECT SUM(sm.quantity) FROM stock_movements sm JOIN warehouses w ON w.id=sm.warehouse_id
            WHERE sm.company_id=p.company_id AND sm.product_id=p.id AND w.branch_id=?),0)`
        : `COALESCE((SELECT SUM(sm.quantity) FROM stock_movements sm WHERE sm.company_id=p.company_id AND sm.product_id=p.id),0)`;
      const p = (await db.execute({ sql: `SELECT p.id,p.name,p.sale_price,p.pack_size,${stockSql} AS stock FROM products p
        ${row.product_mode === 'selected' ? 'JOIN storefront_products sp ON sp.storefront_id=? AND sp.product_id=p.id' : ''}
        WHERE p.id=? AND p.company_id=? AND p.is_active=1`,
        args: [...(row.branch_id ? [row.branch_id] : []),
          ...(row.product_mode === 'selected' ? [row.id, item.productId, row.company_id] : [item.productId, row.company_id])] })).rows[0];
      if (!p) return res.status(400).json({ error: 'One of the selected products is no longer available.' });
      const available = Math.max(0, Number(p.stock || 0));
      if (item.quantity > available)
        return res.status(409).json({ error: available > 0
          ? `Only ${available} of ${p.name} available. Reduce the quantity and try again.`
          : `${p.name} is out of stock right now.` });
      const lineTotal = Math.round(Number(p.sale_price) * item.quantity);
      total += lineTotal;
      lines.push({ productId: p.id, name: p.name, packSize: p.pack_size || '', quantity: item.quantity,
        unitPrice: Number(p.sale_price), lineTotal });
    }
    let contact = null;
    if (d.email) contact = (await db.execute({ sql: 'SELECT * FROM contacts WHERE company_id=? AND lower(email)=lower(?) LIMIT 1', args: [row.company_id, d.email] })).rows[0];
    if (!contact && phone) contact = (await db.execute({ sql: 'SELECT * FROM contacts WHERE company_id=? AND phone=? LIMIT 1', args: [row.company_id, phone] })).rows[0];
    if (!contact) {
      const cid = randomUUID();
      await db.execute({ sql: `INSERT INTO contacts(id,company_id,branch_id,name,email,phone,stage,notes) VALUES(?,?,?,?,?,?,'lead',?)`,
        args: [cid, row.company_id, row.branch_id || null, d.name, d.email || null, phone || null,
          `Created from the ${row.name} storefront (/store/${row.slug}).`] });
      contact = { id: cid };
    }
    const oppId = randomUUID(), orderId = randomUUID();
    await db.batch([
      { sql: `INSERT INTO opportunities(id,company_id,branch_id,contact_id,title,amount,stage) VALUES(?,?,?,?,?,?,'lead')`,
        args: [oppId, row.company_id, row.branch_id || null, contact.id,
          `Storefront order request (${row.name})${d.note ? `: ${d.note.slice(0, 80)}` : ''}`, total] },
      { sql: `INSERT INTO storefront_orders(id,company_id,storefront_id,storefront_name,contact_id,opportunity_id,
          customer_name,email,phone,city,address,note,items_json,total) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [orderId, row.company_id, row.id, row.name, contact.id, oppId, d.name, d.email || '', phone,
          d.city || '', d.address || '', d.note || '', JSON.stringify(lines), total] },
    ], 'write');
    await notifyRoles(row.company_id, ['owner', 'admin', 'manager', 'sales'],
      { kind: 'storefront', title: `New order request via ${row.name}: ${d.name}`,
        body: `${lines.length} item(s)${d.city ? ` from ${d.city}` : ''}. Confirm availability and pricing with the customer.`,
        linkView: 'Storefront', dedupeKey: `store-order:${orderId}` });
    await audit({ companyId: row.company_id, sub: null, branchId: row.branch_id }, 'storefront_order', 'storefront', row.id,
      `order=${orderId} items=${lines.length}`);
    // Phase Q6 pay-online: order + invoice + hosted checkout. No gateway =
    // clear fallback to the order request above (never a fake success); a
    // checkout failure keeps the order/invoice and says so plainly.
    let payment = null;
    if (d.paymentMethod === 'online') {
      const state = await gatewayPublicState(row.company_id);
      if (!state.available) {
        payment = { method: 'online', status: 'unavailable', fallback: 'order_request',
          message: 'Online payment is not set up for this store yet, so your order was sent as a request. The team will confirm availability, pricing and how to pay.' };
      } else {
        try {
          const invoice = await createDocument('invoice',
            { companyId: row.company_id, sub: null, role: 'owner', branchId: row.branch_id || null },
            { contactId: contact.id, customerPhone: phone, branchId: row.branch_id || null, discount: 0, dueDate: null,
              lines: lines.map(l => ({ description: l.name, quantity: l.quantity, unitPrice: l.unitPrice / 100, productId: l.productId })) });
          await db.execute({
            sql: `UPDATE storefront_orders SET invoice_id=?,payment_status='pending' WHERE id=? AND company_id=?`,
            args: [invoice.id, orderId, row.company_id],
          });
          const invRow = await invoiceForPayment(row.company_id, invoice.id);
          const checkout = await createCheckout(req, { companyId: row.company_id, invoice: invRow,
            gateway: d.gateway, source: 'storefront', storefrontOrderId: orderId });
          await db.execute({
            sql: 'UPDATE storefront_orders SET payment_attempt_id=? WHERE id=? AND company_id=?',
            args: [checkout.attemptId, orderId, row.company_id],
          });
          payment = { method: 'online', status: 'redirect', gateway: checkout.gateway,
            gatewayLabel: checkout.gatewayLabel, mode: checkout.mode, amount: checkout.amount,
            currency: checkout.currency, checkoutUrl: checkout.checkoutUrl,
            invoiceId: invoice.id, invoiceNumber: invoice.number,
            message: `Order placed. Redirecting to ${checkout.gatewayLabel} to pay invoice ${invoice.number} securely.` };
        } catch (e) {
          console.error('storefront pay-online failed', e);
          payment = { method: 'online', status: 'failed', fallback: 'order_request',
            message: `Your order request was received, but online payment could not start (${e.message}). The team will contact you to complete payment — no money was taken.` };
        }
      }
    }
    res.status(201).json({ ok: true, orderId, total: Number(row.show_prices) !== 0 ? total : null,
      ...(payment ? { payment } : {}),
      message: payment ? payment.message
        : 'Order request received. The team will confirm availability and pricing with you.' });
  }));
}
