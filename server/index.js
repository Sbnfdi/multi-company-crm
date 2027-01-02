import express from 'express';
import cors from 'cors';
import { hashPassword, verifyPassword, isLegacyHash } from './passwords.js';
import jwt from 'jsonwebtoken';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { db, initializeDatabase } from './db.js';
import { registerPhaseA, rateLimit, notify, notifyRoles, audit, fifoConsume, addCostLayer, addCostLayerValue } from './phase-a.js';
import { registerPhaseB } from './phase-b.js';
import { effectiveModules, permissionFor, LANDING_VIEW } from './permissions.js';
import { registerPhaseC, approvalGate } from './phase-c.js';
import { registerPhaseF, publicEmail } from './phase-f.js';
import { registerStorefronts } from './storefronts.js';
import { registerPhaseN } from './phase-n.js';
import { registerPhaseL, sweepInvoiceReminders, countdownSettings, paymentDeadlineFor, normalizePhone, validPhone } from './phase-l.js';
import { registerPhaseQ, sweepRecurringInvoices } from './phase-q.js';
import { registerInstallments, sweepInstallmentReminders, allocatePaymentToActivePlan, createInstallmentPlan } from './installments.js';
import { registerCommissions, resolveSalesperson } from './commissions.js';
import { registerHrSaudi } from './hr-saudi.js';
import { registerOnlinePayments } from './online-payments.js';
import { registerTracking, planReceiveTracking, receiveTrackingOps, receiveSummary, planConsumption, consumptionOps, consumptionSummary, transferTrackingOps, expiryAlerts, serialNumbersSchema, batchAllocationsSchema, trackingModeOf, planRestockFromInvoice, restockOps, restockSummary } from './tracking.js';
import { paidDerivedSql, creditedDerivedSql, pendingDerivedSql, withPaymentSummary, withPaymentSummaries, invoiceSummaryAndHistory, paymentSummaryFrom } from './payment-summary.js';
import { computeDocumentTax, zatcaQrPayload, zatcaQrDataUrl, VAT_LABEL, DEFAULT_VAT_RATE_BPS, isSaudiIban, sellerDetailsMissing as sellerMissingKeys } from './zatca.js';
import { registerZatcaPhase2, maybeAutoSubmitZatca } from './zatca-phase2.js';
import { internalBarcode, internalBarcodeSequence, isValidEan13 } from '../shared/barcode.js';
import { inventoryStockValue, inventoryReconcile, arReconcile } from './inventory-value.js';
import { registerBackup } from './backup.js';
import { normalizeCompanyName, findOwnedDuplicate, companyOwners, isConstraintError, registerCompanyDedupe } from './company-dedupe.js';
import { riyadhDate } from './business-date.js';

const app=express(),port=Number(process.env.PORT||4100),jwtSecret=process.env.JWT_SECRET;
if(!jwtSecret||jwtSecret.length<32)throw new Error('Set JWT_SECRET to a random value at least 32 characters long.');
app.disable('x-powered-by');
// Behind Vercel's proxy req.ip must come from X-Forwarded-For (one hop) or
// every client shares one rate-limit bucket. Only trust it on Vercel / when
// explicitly opted in, so a directly-exposed local server cannot be spoofed.
app.set('trust proxy',(process.env.VERCEL||process.env.TRUST_PROXY==='1')?1:false);
app.use(cors({origin:process.env.APP_ORIGIN||'http://localhost:5173'}));const captureRaw=(req,res,buf)=>{req.rawBody=buf};app.use(['/api/backup/restore'],express.json({limit:'50mb',verify:captureRaw}));app.use(['/api/company-settings','/api/documents','/api/signatures','/api/sign','/api/storefronts','/api/hr/attendance/import','/api/biometric','/api/pos/offline-sync'],express.json({limit:'900kb',verify:captureRaw}));app.use(express.json({limit:'32kb',verify:captureRaw}));
// Malformed / oversized JSON is a client error with a clear JSON body,
// never Express's default HTML 400/413 page.
app.use((err,req,res,next)=>{if(err&&(err.type==='entity.too.large'||err.status===413))return res.status(413).json({error:'Request body is too large.'});if(err&&(err.type==='entity.parse.failed'||(err instanceof SyntaxError&&'body' in err)))return res.status(400).json({error:'Request body must be valid JSON.'});return next(err)});
app.use((req,res,next)=>{res.set('X-Content-Type-Options','nosniff');res.set('Referrer-Policy','same-origin');res.set('X-Frame-Options','DENY');res.set('Content-Security-Policy',"default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; worker-src 'self'; manifest-src 'self'");res.set('Permissions-Policy','camera=(self), microphone=(), geolocation=()');next()});
// Phase J/P: gzip JSON/text responses >1KB. API responses are no-store and
// never answer 304: some Android WebViews surface a 304 to fetch() instead
// of serving the cached body, which read as session loss on reload and
// empty/zero screens (team, storefront, reports) in the 2026-12-29 live test.
// The client SWR cache provides the speed; the HTTP cache must not.
import { gzipSync } from 'node:zlib';
app.set('etag',false);
app.use((req,res,next)=>{if(req.path.startsWith('/api/'))res.set('Cache-Control','no-store');const send=res.send.bind(res);res.send=body=>{try{const type=String(res.get('Content-Type')||'');if((type.includes('application/json')||type.startsWith('text/'))&&body!=null){let buf=Buffer.isBuffer(body)?body:Buffer.from(String(body));if(req.method!=='HEAD'&&/gzip/.test(req.get('accept-encoding')||'')&&!res.get('Content-Encoding')&&buf.length>1024){buf=gzipSync(buf,{level:6,mtime:0});res.set('Content-Encoding','gzip');res.set('Vary','Accept-Encoding')}res.removeHeader('Content-Length');return send(buf)}}catch{}return send(body)};next()});
app.use('/api',rateLimit({windowMs:60000,max:Number(process.env.API_RATE_LIMIT_PER_MINUTE||600)}));
const roles=['owner','admin','manager','hr','sales','cashier','accountant','viewer','member'];
const signupSchema=z.object({email:z.string().trim().email().max(254),password:z.string().min(10).max(128),name:z.string().trim().min(2).max(100),companyName:z.string().trim().min(2).max(120).optional(),invitationToken:z.string().min(40).max(200).optional()});
const loginSchema=z.object({identifier:z.string().trim().min(3).max(254).optional(),email:z.string().trim().max(254).optional(),password:z.string().min(1).max(128)}).refine(d=>d.identifier||d.email,{message:'Enter your email or username.'});
const contactSchema=z.object({name:z.string().trim().min(2).max(120),email:z.union([z.string().trim().email().max(254),z.literal('')]).optional(),phone:z.string().trim().max(40).optional(),organization:z.string().trim().max(120).optional(),city:z.string().trim().max(120).optional(),address:z.string().trim().max(400).optional(),shopName:z.string().trim().max(160).optional(),stage:z.enum(['lead','qualified','customer','inactive']).default('lead'),notes:z.string().trim().max(4000).optional(),tags:z.string().trim().max(300).optional(),vatNumber:z.string().trim().regex(/^(3\d{13}3)?$/,'Buyer VAT number must be 15 digits starting and ending with 3.').optional(),creditLimit:z.number().finite().nonnegative().max(100000000).optional(),paymentTermsDays:z.number().int().min(0).max(3650).optional(),branchId:z.string().uuid().nullable().optional()});
const opportunitySchema=z.object({title:z.string().trim().min(2).max(160),contactId:z.string().uuid().nullable().optional(),amount:z.number().finite().nonnegative().max(100000000).default(0),stage:z.enum(['lead','qualified','proposal','negotiation','won','lost']).default('lead'),expectedClose:z.string().date().nullable().optional()});
const lineSchema=z.object({description:z.string().trim().min(1).max(200),quantity:z.number().positive().max(100000),unitPrice:z.number().finite().nonnegative().max(100000000),discount:z.number().finite().nonnegative().max(100000000).optional(),taxRateBps:z.number().int().min(0).max(10000).optional(),productId:z.string().uuid().nullable().optional(),serialNumbers:serialNumbersSchema,batchAllocations:batchAllocationsSchema});
const quoteSchema=z.object({contactId:z.string().uuid().nullable().optional(),salespersonId:z.string().uuid().nullable().optional(),validUntil:z.string().date().nullable().optional(),discount:z.number().finite().nonnegative().default(0),deliveryCharges:z.number().finite().nonnegative().max(100000000).default(0),terms:z.string().trim().max(2000).optional(),lines:z.array(lineSchema).min(1).max(100)});
const invoiceSchema=z.object({contactId:z.string().uuid().nullable().optional(),salespersonId:z.string().uuid().nullable().optional(),customerPhone:z.string().trim().max(40).optional(),updateContactPhone:z.boolean().optional(),dueDate:z.string().date().nullable().optional(),discount:z.number().finite().nonnegative().default(0),deliveryCharges:z.number().finite().nonnegative().max(100000000).default(0),terms:z.string().trim().max(2000).optional(),creditLimitOverride:z.boolean().optional(),idempotencyKey:z.string().trim().min(8).max(120).optional(),lines:z.array(lineSchema).min(1).max(100)});
const slugify=s=>s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,48)||'workspace';
const cents=n=>Math.round(Number((Number(n)*100).toFixed(6))); // 2dp money, float-safe
const tokenFor=(userId,companyId,role,branchId=null,tokenVersion=0)=>jwt.sign({sub:userId,companyId,role,branchId,tv:Number(tokenVersion)||0},jwtSecret,{expiresIn:'8h',issuer:'fieldnote-api',audience:'fieldnote-web'});
async function auth(req,res,next){if(req.identity)return next();const token=req.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];if(!token)return res.status(401).json({error:'Sign in to continue.'});try{const identity=jwt.verify(token,jwtSecret,{issuer:'fieldnote-api',audience:'fieldnote-web'});const membership=await db.execute({sql:'SELECT m.role,m.is_active,u.is_active AS user_active,u.must_change_password,u.token_version FROM memberships m JOIN users u ON u.id=m.user_id JOIN companies c ON c.id=m.company_id AND c.archived_at IS NULL WHERE m.company_id=? AND m.user_id=?',args:[identity.companyId,identity.sub]});if(!membership.rows.length)return res.status(401).json({error:'Workspace access has changed. Sign in again.'});const m=membership.rows[0];if(Number(m.is_active)!==1||Number(m.user_active)!==1)return res.status(401).json({error:'This login has been deactivated. Contact your company admin.'});if(Number(m.token_version)!==(Number(identity.tv)||0))return res.status(401).json({error:'Your session has expired. Sign in again.'});identity.role=m.role;identity.mustChangePassword=Number(m.must_change_password)===1;const path=(req.originalUrl||req.url||'').split('?')[0];if(identity.mustChangePassword&&!['/api/auth/me','/api/auth/change-password'].includes(path))return res.status(403).json({error:'Set your own password to continue.',code:'MUST_CHANGE_PASSWORD'});if(identity.branchId&&!['owner','admin'].includes(identity.role)){const branch=await db.execute({sql:'SELECT 1 FROM branch_memberships WHERE branch_id=? AND user_id=?',args:[identity.branchId,identity.sub]});if(!branch.rows.length)return res.status(403).json({error:'Your branch access has changed. Choose an available branch.'})}req.identity=identity;next()}catch{return res.status(401).json({error:'Your session has expired. Sign in again.'})}}
function permit(...allowed){return(req,res,next)=>allowed.includes(req.identity.role)?next():res.status(403).json({error:'Your workspace role does not allow this action.'})}
// Phase I: role-based clean interface, enforced server-side on every API.
// Effective access = company module toggle AND role permission matrix
// (server/permissions.js); integrations/settings/team stay owner/admin-only
// via hard limits + route guards. GET = view, writes = edit.
const moduleForPath=path=>{const rules=[['/api/contacts','crm'],['/api/opportunities','crm'],['/api/follow-ups','crm'],['/api/quotes','quotes'],['/api/recurring-invoices','invoices'],['/api/installment-plans','invoices'],['/api/invoices','invoices'],['/api/pos','pos'],['/api/inbox','inbox'],['/api/inventory','inventory'],['/api/suppliers','purchasing'],['/api/purchase-orders','purchasing'],['/api/supplier-bills','purchasing'],['/api/expenses','expenses'],['/api/accounting','accounting'],['/api/reports','accounting'],['/api/budgets','accounting'],['/api/manufacturing','manufacturing'],['/api/quality','quality'],['/api/maintenance','quality'],['/api/credit-notes','invoices'],['/api/zatca','invoices'],['/api/delivery-queue','operations'],['/api/audit-log','operations'],['/api/contracts','contracts'],['/api/rentals','rentals'],['/api/campaigns','campaigns'],['/api/automation','automation'],['/api/projects','projects'],['/api/helpdesk','helpdesk'],['/api/hr','hr'],['/api/payroll','payroll'],['/api/documents','documents'],['/api/wiki','documents'],['/api/signatures','documents'],['/api/storefront','storefront'],['/api/portal/links','storefront'],['/api/approvals','approvals'],['/api/commissions','commissions'],['/api/integrations','integrations']];const hit=rules.find(([prefix])=>path===prefix||path.startsWith(prefix+'/'));return hit?hit[1]:null};
app.use('/api',async(req,res,next)=>{const path=(req.originalUrl||req.url).split('?')[0];const key=moduleForPath(path);const token=(req.get('authorization')||'').match(/^Bearer\s+(.+)$/i)?.[1];try{if(!token)return next();let identity;try{identity=jwt.verify(token,jwtSecret,{issuer:'fieldnote-api',audience:'fieldnote-web'})}catch{return next()}
// Phase O: resolve membership ONCE here and hand req.identity to auth(),
// instead of guard and auth each running their own membership query
// (two sequential Turso round trips before every handler).
const m=await db.execute({sql:'SELECT m.role,m.is_active,u.is_active AS user_active,u.must_change_password,u.token_version FROM memberships m JOIN users u ON u.id=m.user_id JOIN companies c ON c.id=m.company_id AND c.archived_at IS NULL WHERE m.company_id=? AND m.user_id=?',args:[identity.companyId,identity.sub]});
if(!m.rows.length||Number(m.rows[0].is_active)!==1||Number(m.rows[0].user_active)!==1||Number(m.rows[0].token_version)!==(Number(identity.tv)||0))return next(); // auth() will 401 with the precise reason
identity.role=m.rows[0].role;identity.mustChangePassword=Number(m.rows[0].must_change_password)===1;
if(identity.mustChangePassword&&!['/api/auth/me','/api/auth/change-password'].includes(path))return res.status(403).json({error:'Set your own password to continue.',code:'MUST_CHANGE_PASSWORD'});
if(identity.branchId&&!['owner','admin'].includes(identity.role)){const branch=await db.execute({sql:'SELECT 1 FROM branch_memberships WHERE branch_id=? AND user_id=?',args:[identity.branchId,identity.sub]});if(!branch.rows.length)return res.status(403).json({error:'Your branch access has changed. Choose an available branch.'})}
req.identity=identity;
if(!key)return next();
const eff=await effectiveModules(identity.companyId,identity.role);const mod=eff.find(x=>x.key===key);
if(mod&&!mod.enabled)return res.status(403).json({error:'This module is turned off for your company. An admin can enable it in Settings.'});
if(identity.role==='owner'||identity.role==='admin')return next();
const isRead=['GET','HEAD'].includes(req.method)||/^\/api\/hr\/leave-requests\/[^/]+\/decision$/.test(path);
if(isRead?mod?.view:mod?.edit)return next();
return res.status(403).json({error:`Your ${identity.role} role does not have access to this module. Ask your company admin if you need it.`})}catch(e){console.error('authz guard failed',path,e);if(key&&token)return res.status(503).json({error:'Access check failed. Please try again in a moment.'});return next()}});
const publicUser=(u,c,m)=>({id:u.id,email:publicEmail(u.email),username:u.username||'',name:u.name,mustChangePassword:Number(u.must_change_password)===1,companyId:c.id,companyName:c.name,role:m.role,branchId:m.branchId||null});
const branchClause=(i,alias='')=>i.branchId?{sql:` AND ${alias}branch_id=?`,args:[i.branchId]}:i.role==='owner'||i.role==='admin'?{sql:'',args:[]}:{sql:` AND ${alias}branch_id IS NULL`,args:[]};
async function recordActivity(identity,kind,body,contactId=null){await db.execute({sql:'INSERT INTO activities(id,company_id,branch_id,user_id,contact_id,kind,body) VALUES(?,?,?,?,?,?,?)',args:[randomUUID(),identity.companyId,identity.branchId||null,identity.sub,contactId,kind,body]})}
async function contactBelongs(companyId,id,identity=null){if(!id)return true;const scope=identity?branchClause(identity):{sql:'',args:[]};const r=await db.execute({sql:`SELECT id FROM contacts WHERE id=? AND company_id=?${scope.sql}`,args:[id,companyId,...scope.args]});return !!r.rows.length}
async function numberFor(companyId,table,prefix){// Max existing suffix + 1, not COUNT+1: deleting a draft invoice must never make the next number collide with (or reuse) an existing one.
const r=await db.execute({sql:`SELECT COALESCE(MAX(CAST(substr(number,${prefix.length+2}) AS INTEGER)),0) AS top FROM ${table} WHERE company_id=? AND number LIKE ?`,args:[companyId,`${prefix}-%`]});return `${prefix}-${String(Number(r.rows[0].top)+1).padStart(5,'0')}`}
async function loadUser(userId,companyId){const r=await db.execute({sql:'SELECT u.id,u.email,u.username,u.name,u.must_change_password,u.token_version,c.id AS company_id,c.name AS company_name,m.role FROM memberships m JOIN users u ON u.id=m.user_id JOIN companies c ON c.id=m.company_id WHERE u.id=? AND c.id=? AND m.is_active=1 AND c.archived_at IS NULL',args:[userId,companyId]});return r.rows[0]}
const toPublicRow=r=>({id:r.id,name:r.name,email:r.email||'',phone:r.phone||'',organization:r.organization||'',city:r.city||'',address:r.address||'',shopName:r.shop_name||'',stage:r.stage,notes:r.notes||'',tags:r.tags||'',vatNumber:r.vat_number||'',creditLimit:Number(r.credit_limit||0),paymentTermsDays:Number(r.payment_terms_days||0),pendingTotal:Number(r.pending_total||0),createdAt:r.created_at});

// Phase O: overview payload builder shared by /api/crm/overview and the
// login bootstrap, so the dashboard paints from the login response itself.
async function overviewFor(identity){const cid=identity.companyId,cs=branchClause(identity,'c.'),os=branchClause(identity,'o.'),as=branchClause(identity,'a.'),qs=branchClause(identity,'q.'),is=branchClause(identity,'i.');
const fs=branchClause(identity,'f.');const [contacts,opportunities,activity,quoteCount,invoiceCount,invoiceTotals,collectionsToday,eff,expirySummary,primaryStore,followUpOverdue]=await Promise.all([
db.execute({sql:`SELECT c.id,c.name,c.email,c.phone,c.organization,c.city,c.address,c.shop_name,c.stage,c.notes,c.assigned_to,c.vat_number,c.credit_limit,c.payment_terms_days,c.created_at FROM contacts c WHERE c.company_id=?${cs.sql} ORDER BY c.updated_at DESC LIMIT 8`,args:[cid,...cs.args]}),
db.execute({sql:`SELECT o.stage,COALESCE(SUM(o.amount),0) AS total,COUNT(*) AS count FROM opportunities o WHERE o.company_id=?${os.sql} GROUP BY o.stage`,args:[cid,...os.args]}),
db.execute({sql:`SELECT a.id,a.kind,a.body,a.created_at,u.name AS user_name,c.name AS contact_name FROM activities a LEFT JOIN users u ON u.id=a.user_id LEFT JOIN contacts c ON c.id=a.contact_id AND c.company_id=a.company_id WHERE a.company_id=?${as.sql} ORDER BY a.created_at DESC LIMIT 8`,args:[cid,...as.args]}),
db.execute({sql:`SELECT COUNT(*) AS count FROM quotes q WHERE q.company_id=?${qs.sql}`,args:[cid,...qs.args]}),
db.execute({sql:`SELECT COUNT(*) AS count,SUM(CASE WHEN i.status!='void' AND ${pendingDerivedSql('i')}>0 THEN 1 ELSE 0 END) AS unpaid_count FROM invoices i WHERE i.company_id=?${is.sql}`,args:[cid,...is.args]}),
db.execute({sql:`SELECT COALESCE(SUM(i.total),0) AS invoiced,COALESCE(SUM(${paidDerivedSql('i')}),0) AS paid,COALESCE(SUM(${creditedDerivedSql('i')}),0) AS credited,COALESCE(SUM(CASE WHEN ${pendingDerivedSql('i')}>0 THEN ${pendingDerivedSql('i')} ELSE 0 END),0) AS pending FROM invoices i WHERE i.company_id=?${is.sql} AND i.status!='void'`,args:[cid,...is.args]}),
db.execute({sql:`SELECT COALESCE(SUM(amount),0) AS collected FROM payments WHERE company_id=? AND COALESCE(payment_date,date(created_at,'+3 hours'))=date('now','+3 hours')`,args:[cid]}),
effectiveModules(cid,identity.role),
expiryAlerts(cid).then(x=>x.summary).catch(()=>null),
db.execute({sql:'SELECT name,slug,enabled,visit_count FROM storefronts WHERE company_id=? ORDER BY is_primary DESC,created_at LIMIT 1',args:[cid]}).then(r=>r.rows[0]).catch(()=>null),db.execute({sql:`SELECT COUNT(*) AS n FROM follow_ups f WHERE f.company_id=? AND f.status='open' AND f.due_on<date('now','+3 hours')${fs.sql}`,args:[cid,...fs.args]}).then(r=>Number(r.rows[0].n||0)).catch(()=>0)]);
const can=k=>eff.find(x=>x.key===k)?.view,store=can('storefront')?primaryStore:null,expiry=can('inventory')?expirySummary:null;
return{followUpsOverdue:can('crm')?followUpOverdue:0,contacts:can('crm')?contacts.rows.map(toPublicRow):[],opportunities:can('crm')?opportunities.rows:[],activities:can('crm')?activity.rows:[],quotes:can('quotes')?Number(quoteCount.rows[0].count):0,invoices:can('invoices')?Number(invoiceCount.rows[0].count):0,unpaidInvoices:can('invoices')?Number(invoiceCount.rows[0].unpaid_count||0):0,invoiceTotals:can('invoices')?{...invoiceTotals.rows[0],pending:Number(invoiceTotals.rows[0].pending||0),outstanding:Number(invoiceTotals.rows[0].pending||0),collectionsToday:Number(collectionsToday.rows[0].collected||0)}:{invoiced:0,paid:0,credited:0,pending:0,outstanding:0,collectionsToday:0},expiryAlerts:expiry,storefront:store?{name:store.name,slug:store.slug,url:`/store/${store.slug}`,enabled:Number(store.enabled)===1,visits:Number(store.visit_count||0)}:null}}

// One-round-trip shell bootstrap: modules + workspaces + branches + company
// settings + overview KPIs + unread count ride along with login/session
// responses. Before Phase O the client fired /api/auth/me, /api/modules,
// /api/company-settings, /api/crm/overview, graphs and /api/notifications
// after login — six extra function invocations, each a full network round
// trip. All queries below run in parallel (one wave).
async function bootstrapFor(userId,companyId,role,branchId=null){try{const identity={sub:userId,companyId,role,branchId};
const [modules,workspaces,branches,settings,overview,unread]=await Promise.all([effectiveModules(companyId,role),
db.execute({sql:'SELECT c.id,c.name,m.role FROM memberships m JOIN companies c ON c.id=m.company_id WHERE m.user_id=? AND m.is_active=1 AND c.archived_at IS NULL ORDER BY c.name',args:[userId]}),
db.execute(role==='owner'||role==='admin'?{sql:'SELECT id,name,address FROM branches WHERE company_id=? AND is_active=1 ORDER BY name',args:[companyId]}:{sql:'SELECT b.id,b.name,b.address FROM branches b JOIN branch_memberships bm ON bm.branch_id=b.id WHERE b.company_id=? AND b.is_active=1 AND bm.user_id=? ORDER BY b.name',args:[companyId,userId]}),
getCompanySettings(companyId).catch(()=>null),
overviewFor(identity).catch(()=>null),
db.execute({sql:'SELECT COUNT(*) AS n FROM notifications WHERE company_id=? AND user_id=? AND read_at IS NULL',args:[companyId,userId]}).then(r=>Number(r.rows[0].n||0)).catch(()=>0)]);
return{modules,landingView:LANDING_VIEW[role]||'Overview',workspaces:workspaces.rows,branches:branches.rows,settings,overview,unreadNotifications:unread}}catch{return null}}
// Phase J: bounded list pages + server-side search (q) for big lists.
const pageParams=req=>{const limit=Math.min(500,Math.max(1,Number(req.query.limit)||300)),offset=Math.max(0,Number(req.query.offset)||0),q=String(req.query.q||'').trim().slice(0,80);return{limit,offset,q,like:`%${q.replace(/[%_\\]/g,'\\$&')}%`}};
app.get('/api/health',(req,res)=>res.json({ok:true}));
app.post('/api/auth/signup',async(req,res)=>{try{
 const d=signupSchema.parse(req.body),email=d.email.toLowerCase(),existing=await db.execute({sql:'SELECT id FROM users WHERE email=?',args:[email]});if(existing.rows.length)return res.status(409).json({error:'An account with this email already exists.'});
 const user={id:randomUUID(),email,name:d.name},hash=await hashPassword(d.password);
 if(d.invitationToken){const tokenHash=createHash('sha256').update(d.invitationToken).digest('hex'),r=await db.execute({sql:'SELECT i.id,i.company_id,i.email,i.role,i.expires_at,c.name AS company_name FROM workspace_invitations i JOIN companies c ON c.id=i.company_id WHERE i.token_hash=? AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND c.archived_at IS NULL',args:[tokenHash]}),invite=r.rows[0];if(!invite||invite.email.toLowerCase()!==email||new Date(invite.expires_at)<=new Date())return res.status(400).json({error:'This invitation is invalid, expired, or belongs to a different email address.'});await db.batch([{sql:'INSERT INTO users(id,email,password_hash,name) VALUES(?,?,?,?)',args:[user.id,email,hash,user.name]},{sql:'INSERT INTO memberships(company_id,user_id,role) VALUES(?,?,?)',args:[invite.company_id,user.id,invite.role]},{sql:'UPDATE workspace_invitations SET accepted_at=CURRENT_TIMESTAMP WHERE id=? AND accepted_at IS NULL AND revoked_at IS NULL',args:[invite.id]}],'write');const company={id:invite.company_id,name:invite.company_name};res.status(201).json({token:tokenFor(user.id,company.id,invite.role),user:publicUser(user,company,{role:invite.role}),bootstrap:await bootstrapFor(user.id,company.id,invite.role)});return}
 if(!d.companyName||!normalizeCompanyName(d.companyName))return res.status(400).json({error:'Enter a company name with letters or numbers to create a new workspace.'});
 const company={id:randomUUID(),name:d.companyName},slug=`${slugify(d.companyName)}-${randomBytes(3).toString('hex')}`;
 await db.batch([{sql:'INSERT INTO users(id,email,password_hash,name) VALUES(?,?,?,?)',args:[user.id,email,hash,user.name]},{sql:'INSERT INTO companies(id,name,slug,name_key) VALUES(?,?,?,?)',args:[company.id,company.name,slug,normalizeCompanyName(company.name)]},{sql:'INSERT INTO memberships(company_id,user_id,role) VALUES(?,?,\'owner\')',args:[company.id,user.id]},{sql:'INSERT INTO company_name_guards(owner_id,name_key,company_id) VALUES(?,?,?)',args:[user.id,normalizeCompanyName(company.name),company.id]},{sql:"INSERT INTO company_settings(company_id,display_name,currency_code,currency_symbol) VALUES(?,?,'SAR','ر.س')",args:[company.id,company.name]}],'write');
 res.status(201).json({token:tokenFor(user.id,company.id,'owner'),user:publicUser(user,company,{role:'owner'}),bootstrap:await bootstrapFor(user.id,company.id,'owner')});
}catch(e){if(e instanceof z.ZodError)return res.status(400).json({error:e.issues[0]?.message||'Please check your details.'});console.error('signup failed',e);res.status(500).json({error:'We could not create your workspace. Please try again.'})}});app.post('/api/auth/login',async(req,res)=>{try{
 const d=loginSchema.parse(req.body),identifier=(d.identifier||d.email||'').trim().toLowerCase();
 // Phase O: user + first membership + branch in ONE query (was 3 sequential).
 const r=await db.execute({sql:`SELECT u.id,u.email,u.username,u.name,u.password_hash,u.must_change_password,u.is_active,u.token_version,
   mem.company_id,mem.role,c.name AS company_name,
   (SELECT bm.branch_id FROM branch_memberships bm JOIN branches br ON br.id=bm.branch_id WHERE bm.user_id=u.id AND br.company_id=mem.company_id ORDER BY bm.branch_id LIMIT 1) AS branch_id
   FROM users u
   LEFT JOIN memberships mem ON mem.user_id=u.id AND mem.is_active=1 AND EXISTS(SELECT 1 FROM companies ac WHERE ac.id=mem.company_id AND ac.archived_at IS NULL)
   LEFT JOIN companies c ON c.id=mem.company_id
   WHERE u.email=? COLLATE NOCASE OR u.username=? COLLATE NOCASE
   ORDER BY mem.created_at LIMIT 1`,args:[identifier,identifier]}),u=r.rows[0];
 if(!u||Number(u.is_active)!==1||!await verifyPassword(d.password,u.password_hash))return res.status(401).json({error:'Email/username or password is incorrect.'});
 if(!u.company_id)return res.status(403).json({error:'This login is deactivated or not connected to a workspace. Contact your company admin.'});
 const branchId=['owner','admin'].includes(u.role)?null:(u.branch_id||null);
 const upgrade=isLegacyHash(u.password_hash)?await hashPassword(d.password):null;
 const [,bootstrap]=await Promise.all([
   db.execute(upgrade?{sql:'UPDATE users SET last_login_at=CURRENT_TIMESTAMP,password_hash=? WHERE id=?',args:[upgrade,u.id]}:{sql:'UPDATE users SET last_login_at=CURRENT_TIMESTAMP WHERE id=?',args:[u.id]}),
   bootstrapFor(u.id,u.company_id,u.role,branchId)]);
 res.json({token:tokenFor(u.id,u.company_id,u.role,branchId,u.token_version),user:publicUser(u,{id:u.company_id,name:u.company_name},{role:u.role,branchId}),bootstrap});
}catch(e){if(e instanceof z.ZodError)return res.status(400).json({error:e.issues[0]?.message||'Please check your details.'});console.error('login failed',e);res.status(500).json({error:'We could not sign you in. Please try again.'})}});
app.post('/api/auth/change-password',auth,async(req,res)=>{const p=z.object({currentPassword:z.string().min(1).max(128),newPassword:z.string().min(10).max(128)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Use a new password of at least 10 characters.'});try{const u=(await db.execute({sql:'SELECT id,email,username,name,password_hash,token_version FROM users WHERE id=?',args:[req.identity.sub]})).rows[0];if(!u||!await verifyPassword(p.data.currentPassword,u.password_hash))return res.status(401).json({error:'Current password is incorrect.'});if(await verifyPassword(p.data.newPassword,u.password_hash))return res.status(400).json({error:'Choose a different password from the temporary one.'});await db.execute({sql:'UPDATE users SET password_hash=?,must_change_password=0,token_version=token_version+1 WHERE id=?',args:[await hashPassword(p.data.newPassword),u.id]});const r=await loadUser(u.id,req.identity.companyId);await audit(req.identity,'password_changed','users',u.id,'');res.json({token:tokenFor(u.id,req.identity.companyId,req.identity.role,req.identity.branchId||null,Number(u.token_version)+1),user:publicUser({...u,must_change_password:0},{id:r.company_id,name:r.company_name},{role:r.role,branchId:req.identity.branchId})})}catch(e){console.error('change password failed',e);res.status(500).json({error:'Could not change your password.'})}});
app.get('/api/auth/me',auth,async(req,res)=>{try{const r=await loadUser(req.identity.sub,req.identity.companyId);if(!r)return res.status(401).json({error:'Workspace membership was not found.'});res.json({user:publicUser(r,{id:r.company_id,name:r.company_name},{role:r.role,branchId:req.identity.branchId}),bootstrap:await bootstrapFor(r.id,r.company_id,r.role,req.identity.branchId||null)})}catch(e){console.error('session lookup failed',e);res.status(500).json({error:'We could not verify your session.'})}});
app.get('/api/workspaces',auth,async(req,res)=>{const r=await db.execute({sql:'SELECT c.id,c.name,m.role FROM memberships m JOIN companies c ON c.id=m.company_id WHERE m.user_id=? AND m.is_active=1 AND c.archived_at IS NULL ORDER BY c.name',args:[req.identity.sub]});res.json({workspaces:r.rows})});
// Duplicate-company prevention: same owner + same normalised name is a
// 409 (case/spacing/punctuation variants included), and the name guard
// row in the create batch makes concurrent creates race-proof.
app.post('/api/workspaces',auth,permit('owner','admin'),async(req,res)=>{
 const p=z.object({companyName:z.string().trim().min(2).max(120)}).safeParse(req.body);
 if(!p.success||!normalizeCompanyName(p.data?.companyName))return res.status(400).json({error:'Enter a company name with letters or numbers.'});
 const dupCompany=await findOwnedDuplicate(db,req.identity.sub,p.data.companyName);
 if(dupCompany)return res.status(409).json({error:`You already have a company workspace named "${dupCompany.name}". Switch to it instead of creating a duplicate.`,code:'DUPLICATE_COMPANY',existingCompanyId:dupCompany.id});
 const company={id:randomUUID(),name:p.data.companyName},slug=`${slugify(company.name)}-${randomBytes(3).toString('hex')}`;
 try{
  await db.batch([
   {sql:'INSERT INTO companies(id,name,slug,name_key) VALUES(?,?,?,?)',args:[company.id,company.name,slug,normalizeCompanyName(company.name)]},
   {sql:"INSERT INTO memberships(company_id,user_id,role) VALUES(?,?,'owner')",args:[company.id,req.identity.sub]},
   {sql:'INSERT INTO company_name_guards(owner_id,name_key,company_id) VALUES(?,?,?)',args:[req.identity.sub,normalizeCompanyName(company.name),company.id]},
   {sql:"INSERT INTO company_settings(company_id,display_name,currency_code,currency_symbol) VALUES(?,?,'SAR','ر.س')",args:[company.id,company.name]},
  ],'write');
  await recordActivity({...req.identity,companyId:company.id,role:'owner',branchId:null},'workspace_created',`Created ${company.name}`);
  const account=await db.execute({sql:'SELECT id,email,username,name,must_change_password,token_version FROM users WHERE id=?',args:[req.identity.sub]});
  res.status(201).json({token:tokenFor(req.identity.sub,company.id,'owner',null,account.rows[0].token_version),user:publicUser(account.rows[0],company,{role:'owner'}),bootstrap:await bootstrapFor(req.identity.sub,company.id,'owner')});
 }catch(e){
  if(isConstraintError(e))return res.status(409).json({error:`You already have a company workspace named "${company.name}". Switch to it instead of creating a duplicate.`,code:'DUPLICATE_COMPANY'});
  console.error('workspace create failed',e);res.status(500).json({error:'Could not create this workspace.'});
 }});
app.post('/api/workspaces/switch',auth,async(req,res)=>{const d=z.object({companyId:z.string().uuid()}).safeParse(req.body);if(!d.success)return res.status(400).json({error:'Choose a valid workspace.'});const r=await loadUser(req.identity.sub,d.data.companyId);if(!r){const arch=await db.execute({sql:'SELECT c.name FROM memberships m JOIN companies c ON c.id=m.company_id WHERE m.company_id=? AND m.user_id=? AND m.is_active=1 AND c.archived_at IS NOT NULL',args:[d.data.companyId,req.identity.sub]});if(arch.rows.length)return res.status(403).json({error:`"${arch.rows[0].name}" is archived. The owner can unarchive it from Companies & branches before switching into it.`,code:'ARCHIVED_COMPANY'});return res.status(403).json({error:'You are not a member of that workspace.'})}res.json({token:tokenFor(r.id,r.company_id,r.role,null,r.token_version),user:publicUser(r,{id:r.company_id,name:r.company_name},{role:r.role}),bootstrap:await bootstrapFor(r.id,r.company_id,r.role)} )});
app.post('/api/workspaces/members',auth,permit('owner','admin'),async(req,res)=>{const d=z.object({email:z.string().trim().email(),role:z.enum(['admin','manager','hr','sales','cashier','accountant','viewer','member'])}).safeParse(req.body);if(!d.success)return res.status(400).json({error:'Enter a valid email and role.'});try{const u=await db.execute({sql:'SELECT id,email,name FROM users WHERE email=?',args:[d.data.email.toLowerCase()]});if(!u.rows.length)return res.status(404).json({error:'That user needs to create an account before joining this workspace.'});const user=u.rows[0];const cur=await db.execute({sql:'SELECT role FROM memberships WHERE company_id=? AND user_id=?',args:[req.identity.companyId,user.id]});if(cur.rows[0]?.role==='owner'&&req.identity.role!=='owner')return res.status(403).json({error:'Only the owner can change an owner account.'});await db.execute({sql:'INSERT INTO memberships(company_id,user_id,role) VALUES(?,?,?) ON CONFLICT(company_id,user_id) DO UPDATE SET role=excluded.role,is_active=1',args:[req.identity.companyId,user.id,d.data.role]});await recordActivity(req.identity,'member_added',`${user.email} added as ${d.data.role}`);res.status(201).json({member:{id:user.id,email:publicEmail(user.email),name:user.name,role:d.data.role}})}catch(e){console.error('member update failed',e);res.status(500).json({error:'Could not add workspace member.'})}});
app.get('/api/workspaces/invitations',auth,permit('owner','admin'),async(req,res)=>{const r=await db.execute({sql:'SELECT id,email,role,expires_at,created_at FROM workspace_invitations WHERE company_id=? AND accepted_at IS NULL AND revoked_at IS NULL ORDER BY created_at DESC',args:[req.identity.companyId]});res.json({invitations:r.rows})});
app.post('/api/workspaces/invitations',auth,permit('owner','admin'),async(req,res)=>{const p=z.object({email:z.string().trim().email().max(254),role:z.enum(['admin','manager','hr','sales','cashier','accountant','viewer','member'])}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter a valid work email and role.'});const email=p.data.email.toLowerCase(),exists=await db.execute({sql:'SELECT id FROM users WHERE email=?',args:[email]});if(exists.rows.length)return res.status(409).json({error:'That email already has an account. Add them as an existing member instead.'});const token=randomBytes(32).toString('hex'),id=randomUUID(),expiresAt=new Date(Date.now()+7*24*60*60*1000).toISOString();try{await db.execute({sql:'INSERT INTO workspace_invitations(id,company_id,email,role,token_hash,expires_at,created_by) VALUES(?,?,?,?,?,?,?)',args:[id,req.identity.companyId,email,p.data.role,createHash('sha256').update(token).digest('hex'),expiresAt,req.identity.sub]});await recordActivity(req.identity,'member_invited',`Invited ${email} as ${p.data.role}`);const origin=process.env.APP_ORIGIN||(process.env.VERCEL_URL?`https://${process.env.VERCEL_URL}`:'http://localhost:5173'),base=origin.replace(/\/$/,'');res.status(201).json({invitation:{id,email,role:p.data.role,expiresAt,inviteUrl:`${base}/?invite=${token}&email=${encodeURIComponent(email)}`}})}catch(e){console.error('invitation create failed',e);res.status(500).json({error:'Could not create an invitation.'})}});
app.delete('/api/workspaces/invitations/:id',auth,permit('owner','admin'),async(req,res)=>{const r=await db.execute({sql:'UPDATE workspace_invitations SET revoked_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND accepted_at IS NULL AND revoked_at IS NULL',args:[req.params.id,req.identity.companyId]});if(!r.rowsAffected)return res.status(404).json({error:'Active invitation not found.'});res.status(204).end()});
app.post('/api/workspaces/invitations/accept',auth,async(req,res)=>{const p=z.object({invitationToken:z.string().min(40).max(200)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Open a valid workspace invitation.'});const tokenHash=createHash('sha256').update(p.data.invitationToken).digest('hex'),r=await db.execute({sql:'SELECT i.id,i.company_id,i.email,i.role,i.expires_at,c.name AS company_name FROM workspace_invitations i JOIN companies c ON c.id=i.company_id WHERE i.token_hash=? AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND c.archived_at IS NULL',args:[tokenHash]}),invite=r.rows[0];const current=await db.execute({sql:'SELECT id,email,username,name,must_change_password,token_version FROM users WHERE id=?',args:[req.identity.sub]});if(!invite||invite.email.toLowerCase()!==current.rows[0]?.email.toLowerCase()||new Date(invite.expires_at)<=new Date())return res.status(400).json({error:'This invitation is invalid, expired, or belongs to a different email address.'});try{await db.batch([{sql:'INSERT INTO memberships(company_id,user_id,role) VALUES(?,?,?) ON CONFLICT(company_id,user_id) DO NOTHING',args:[invite.company_id,req.identity.sub,invite.role]},{sql:'UPDATE workspace_invitations SET accepted_at=CURRENT_TIMESTAMP WHERE id=? AND accepted_at IS NULL AND revoked_at IS NULL',args:[invite.id]}],'write');res.json({token:tokenFor(req.identity.sub,invite.company_id,invite.role,null,current.rows[0].token_version),user:publicUser(current.rows[0],{id:invite.company_id,name:invite.company_name},{role:invite.role}),bootstrap:await bootstrapFor(req.identity.sub,invite.company_id,invite.role)})}catch(e){console.error('invitation acceptance failed',e);res.status(500).json({error:'Could not accept this workspace invitation.'})}});
app.get('/api/branches',auth,async(req,res)=>{const sql=req.identity.role==='owner'||req.identity.role==='admin'?'SELECT id,name,address FROM branches WHERE company_id=? AND is_active=1 ORDER BY name':'SELECT b.id,b.name,b.address FROM branches b JOIN branch_memberships bm ON bm.branch_id=b.id WHERE b.company_id=? AND b.is_active=1 AND bm.user_id=? ORDER BY b.name';const args=req.identity.role==='owner'||req.identity.role==='admin'?[req.identity.companyId]:[req.identity.companyId,req.identity.sub];const r=await db.execute({sql,args});res.json({branches:r.rows})});
app.post('/api/branches',auth,permit('owner','admin'),async(req,res)=>{const d=z.object({name:z.string().trim().min(2).max(120),address:z.string().trim().max(300).optional()}).safeParse(req.body);if(!d.success)return res.status(400).json({error:'Enter a branch name.'});const id=randomUUID();try{await db.execute({sql:'INSERT INTO branches(id,company_id,name,address) VALUES(?,?,?,?)',args:[id,req.identity.companyId,d.data.name,d.data.address||null]});await db.execute({sql:'INSERT INTO branch_memberships(branch_id,user_id) SELECT ?,user_id FROM memberships WHERE company_id=? AND role IN (\'owner\',\'admin\')',args:[id,req.identity.companyId]});res.status(201).json({branch:{id,name:d.data.name,address:d.data.address||''}})}catch(e){if(String(e.message).includes('UNIQUE'))return res.status(409).json({error:'A branch with this name already exists.'});console.error('branch creation failed',e);res.status(500).json({error:'Could not create branch.'})}});
app.put('/api/branches/:id/members',auth,permit('owner','admin'),async(req,res)=>{const p=z.object({userId:z.string().uuid(),allowed:z.boolean()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Choose a valid staff member.'});const b=await db.execute({sql:'SELECT id FROM branches WHERE id=? AND company_id=?',args:[req.params.id,req.identity.companyId]});const m=await db.execute({sql:'SELECT 1 FROM memberships WHERE company_id=? AND user_id=?',args:[req.identity.companyId,p.data.userId]});if(!b.rows.length||!m.rows.length)return res.status(404).json({error:'Branch or workspace member not found.'});if(p.data.allowed)await db.execute({sql:'INSERT OR IGNORE INTO branch_memberships(branch_id,user_id) VALUES(?,?)',args:[req.params.id,p.data.userId]});else await db.execute({sql:'DELETE FROM branch_memberships WHERE branch_id=? AND user_id=?',args:[req.params.id,p.data.userId]});res.json({ok:true})});
app.post('/api/branches/switch',auth,async(req,res)=>{const p=z.object({branchId:z.string().uuid().nullable()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Choose a valid branch.'});const isAdmin=['owner','admin'].includes(req.identity.role);if(p.data.branchId){const q=await db.execute({sql:'SELECT id FROM branches WHERE id=? AND company_id=? AND is_active=1',args:[p.data.branchId,req.identity.companyId]});if(!q.rows.length)return res.status(404).json({error:'Branch not found in this workspace.'});if(!isAdmin){const m=await db.execute({sql:'SELECT 1 FROM branch_memberships WHERE branch_id=? AND user_id=?',args:[p.data.branchId,req.identity.sub]});if(!m.rows.length)return res.status(403).json({error:'You do not have access to that branch.'})}}else if(!isAdmin)return res.status(403).json({error:'Only workspace administrators can view all branches.'});const tv=(await db.execute({sql:'SELECT token_version FROM users WHERE id=?',args:[req.identity.sub]})).rows[0]?.token_version||0;res.json({token:tokenFor(req.identity.sub,req.identity.companyId,req.identity.role,p.data.branchId,tv),bootstrap:await bootstrapFor(req.identity.sub,req.identity.companyId,req.identity.role,p.data.branchId)});});


// ---- Per-company settings (branding, logo, language, invoice identity) ----
const LOGO_MAX_BYTES=512*1024;
const settingsSchema=z.object({
 displayName:z.string().trim().min(2).max(120).optional(),
 logoDataUrl:z.string().max(760000).nullable().optional(),
 primaryColor:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
 accentColor:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
 language:z.enum(['en','ur','ar']).optional(),
 currencyCode:z.string().trim().regex(/^[A-Za-z]{3}$/).transform(v=>v.toUpperCase()).optional(),
 currencySymbol:z.string().trim().min(1).max(8).optional(),
 dateFormat:z.enum(['DD MMM YYYY','DD/MM/YYYY','MM/DD/YYYY','YYYY-MM-DD']).optional(),
 invoiceFooter:z.string().trim().max(300).optional(),
 taxLabel:z.string().trim().min(1).max(80).optional(),
 zatcaEnabled:z.boolean().optional(),
 vatNumber:z.string().trim().regex(/^(3\d{13}3)?$/,'VAT registration number must be 15 digits starting and ending with 3.').optional(),
 // 255 UTF-8 bytes max: the name rides in QR TLV tag 1 (one length byte).
 sellerLegalName:z.string().trim().max(160).refine(v=>Buffer.byteLength(v,'utf8')<=255,'Seller legal name is too long for the ZATCA QR code (255 bytes max).').optional(),
 crNumber:z.string().trim().regex(/^(\d{10})?$/,'CR number must be exactly 10 digits.').optional(),
 iban:z.string().trim().max(40).transform(v=>v.replace(/\s+/g,'').toUpperCase()).refine(v=>v===''||isSaudiIban(v),'IBAN must be a valid Saudi IBAN (SA + 22 digits, check digit included) — re-check the digits.').optional(),
 zatcaRateBps:z.number().int().min(0).max(10000).optional(),
 pricesIncludeVat:z.boolean().optional(),
 paymentCountdownEnabled:z.boolean().optional(),
 paymentCountdownValue:z.number().int().min(1).max(3650).optional(),
 paymentCountdownUnit:z.enum(['hours','days']).optional(),
 paymentAutoWhatsapp:z.boolean().optional(),
 paymentReminderTemplate:z.string().trim().max(2000).optional(),
 paymentRepeatDays:z.number().int().min(0).max(365).optional(),
 paymentRepeatMax:z.number().int().min(0).max(100).optional(),
 expiredStockBlocked:z.boolean().optional(),
  taxRateBps:z.number().int().min(0).max(10000).optional(),
  poApprovalThresholdCents:z.number().int().min(0).max(10000000000).optional(),
  expensePolicy:z.record(z.string().max(100),z.number().int().min(0).max(10000000000)).optional(),
 address:z.string().trim().max(300).optional(),
 phone:z.string().trim().max(40).optional(),
 email:z.union([z.string().trim().email().max(254),z.literal('')]).optional(),
 website:z.string().trim().max(200).regex(/^[^\s<>]*$/).optional()
});
function validLogo(dataUrl){
 if(dataUrl===null||dataUrl==='')return true;
 const m=/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl||'');
 if(!m)return false;
 let buf;try{buf=Buffer.from(m[2],'base64')}catch{return false}
 if(!buf.length||buf.length>LOGO_MAX_BYTES)return false;
 if(m[1]==='png')return buf[0]===0x89&&buf[1]===0x50&&buf[2]===0x4e&&buf[3]===0x47;
 if(m[1]==='jpeg')return buf[0]===0xff&&buf[1]===0xd8&&buf[2]===0xff;
 return buf.subarray(0,4).toString('ascii')==='RIFF'&&buf.subarray(8,12).toString('ascii')==='WEBP';
}
const settingsCache=new Map();
async function getCompanySettings(companyId){
 const hit=settingsCache.get(companyId);if(hit&&hit.exp>Date.now())return hit.value;
 const value=await loadCompanySettings(companyId);settingsCache.set(companyId,{value,exp:Date.now()+30000});return value;
}
// Seller identity completeness for invoice create/print warnings —
// shared validator (zatca.js): malformed VAT/CR/IBAN warns like missing.
const sellerDetailsMissing=sellerMissingKeys;
async function loadCompanySettings(companyId){
 const [company,row]=await Promise.all([
  db.execute({sql:'SELECT name FROM companies WHERE id=?',args:[companyId]}),
  db.execute({sql:'SELECT * FROM company_settings WHERE company_id=?',args:[companyId]})
 ]);
 const r=row.rows[0]||{};
 return {
  displayName:r.display_name||company.rows[0]?.name||'',
  logoDataUrl:r.logo_data_url||null,
  primaryColor:r.primary_color||'#405c3d',
  accentColor:r.accent_color||'#c5dda9',
  language:r.language||'en',
  currencyCode:r.currency_code||'SAR',
  currencySymbol:r.currency_symbol||'ر.س',
  dateFormat:r.date_format||'DD MMM YYYY',
  invoiceFooter:r.invoice_footer||'',
  taxLabel:(r.tax_label&&r.tax_label!=='Tax')?r.tax_label:((r.zatca_enabled===undefined||Number(r.zatca_enabled)===1)?VAT_LABEL:'Tax'),
  zatcaEnabled:r.zatca_enabled===undefined?true:Number(r.zatca_enabled)===1,
  vatNumber:r.vat_number||'',
  sellerLegalName:r.seller_legal_name||'',
  crNumber:r.cr_number||'',iban:r.iban||'',
  // VAT enabled with a stored rate of 0 (rate field cleared in Settings,
  // or a legacy row) must never silently bill zero VAT: the effective
  // rate falls back to the 15% ZATCA default. Zero-rated supplies are
  // expressed per contract/line, not by zeroing the company rate.
  zatcaRateBps:Number(r.zatca_rate_bps)>0?Number(r.zatca_rate_bps):DEFAULT_VAT_RATE_BPS,
  pricesIncludeVat:Number(r.prices_include_vat||0)===1,
  address:r.address||'',phone:r.phone||'',email:r.email||'',website:r.website||'',
  taxRateBps:Number(r.tax_rate_bps||0),poApprovalThresholdCents:Number(r.po_approval_threshold||0),
  expensePolicy:(()=>{try{return JSON.parse(r.expense_policy_json||'{}')}catch{return{}}})(),
  expiredStockBlocked:r.expired_stock_blocked===undefined||r.expired_stock_blocked===null?true:Number(r.expired_stock_blocked)===1,
  ...countdownSettings(r)
 };
}
app.get('/api/company-settings',auth,async(req,res)=>{try{res.json({settings:await getCompanySettings(req.identity.companyId)})}catch(e){console.error('settings load failed',e);res.status(500).json({error:'Could not load company settings.'})}});
app.put('/api/company-settings',auth,permit('owner','admin'),async(req,res)=>{
 const p=settingsSchema.safeParse(req.body);
 if(!p.success)return res.status(400).json({error:p.error.issues[0]?.message||'Check the settings values.'});
 if(p.data.logoDataUrl!==undefined&&!validLogo(p.data.logoDataUrl))return res.status(400).json({error:'Logo must be a PNG, JPEG or WebP image up to 512 KB.'});
 try{
  const currentSettings=await getCompanySettings(req.identity.companyId);
  const next={...currentSettings,...p.data};
  // The VAT number + seller legal name are baked into the Phase 2 CSR
  // (UID / organisation) and the CSID certificate. Changing either after
  // a CSR exists would sign documents whose seller identity no longer
  // matches the certificate — ZATCA rejects them. Reset onboarding in
  // Settings -> ZATCA Phase 2 first, then change the identity.
  if((p.data.vatNumber!==undefined&&p.data.vatNumber!==currentSettings.vatNumber)
    ||(p.data.sellerLegalName!==undefined&&p.data.sellerLegalName!==currentSettings.sellerLegalName)){
   const zrow=(await db.execute({sql:'SELECT csr_pem,csid_status FROM zatca_phase2_settings WHERE company_id=?',args:[req.identity.companyId]})).rows[0];
   if(zrow?.csr_pem)return res.status(409).json({error:'VAT number / seller legal name are locked into the ZATCA Phase 2 CSR and CSID certificate. Reset ZATCA onboarding (Settings -> ZATCA Phase 2) before changing them, then onboard again with a new portal OTP.',code:'ZATCA_IDENTITY_LOCKED'});
  }
  let renameOwners=null;
  if(p.data.displayName){
   const current=(await db.execute({sql:'SELECT name FROM companies WHERE id=?',args:[req.identity.companyId]})).rows[0];
   if(current&&normalizeCompanyName(p.data.displayName)!==normalizeCompanyName(current.name)){
    if(!normalizeCompanyName(p.data.displayName))return res.status(400).json({error:'Enter a company name with letters or numbers.'});
    renameOwners=await companyOwners(db,req.identity.companyId);
    for(const ownerId of renameOwners){
     const clash=await findOwnedDuplicate(db,ownerId,p.data.displayName,req.identity.companyId);
     if(clash)return res.status(409).json({error:`You already have a company workspace named "${clash.name}". Choose a different name for this company.`,code:'DUPLICATE_COMPANY',existingCompanyId:clash.id});
    }
   }
  }
  if(next.logoDataUrl==='')next.logoDataUrl=null;
  // Clearing the VAT rate field while VAT is on used to save rate 0, so
  // every contract/recurring/manual invoice billed with no VAT while
  // Settings still showed VAT enabled. Normalize to the 15% default.
  if(next.zatcaEnabled&&!(Number(next.zatcaRateBps)>0))next.zatcaRateBps=DEFAULT_VAT_RATE_BPS;
  const ops=[{sql:`INSERT INTO company_settings(company_id,display_name,logo_data_url,primary_color,accent_color,language,currency_code,currency_symbol,date_format,invoice_footer,tax_label,address,phone,email,website,tax_rate_bps,po_approval_threshold,expense_policy_json,zatca_enabled,vat_number,seller_legal_name,cr_number,iban,zatca_rate_bps,prices_include_vat,payment_countdown_enabled,payment_countdown_value,payment_countdown_unit,payment_auto_whatsapp,payment_reminder_template,payment_repeat_days,payment_repeat_max,expired_stock_blocked,updated_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(company_id) DO UPDATE SET display_name=excluded.display_name,logo_data_url=excluded.logo_data_url,primary_color=excluded.primary_color,accent_color=excluded.accent_color,language=excluded.language,currency_code=excluded.currency_code,currency_symbol=excluded.currency_symbol,date_format=excluded.date_format,invoice_footer=excluded.invoice_footer,tax_label=excluded.tax_label,address=excluded.address,phone=excluded.phone,email=excluded.email,website=excluded.website,tax_rate_bps=excluded.tax_rate_bps,po_approval_threshold=excluded.po_approval_threshold,expense_policy_json=excluded.expense_policy_json,zatca_enabled=excluded.zatca_enabled,vat_number=excluded.vat_number,seller_legal_name=excluded.seller_legal_name,cr_number=excluded.cr_number,iban=excluded.iban,zatca_rate_bps=excluded.zatca_rate_bps,prices_include_vat=excluded.prices_include_vat,payment_countdown_enabled=excluded.payment_countdown_enabled,payment_countdown_value=excluded.payment_countdown_value,payment_countdown_unit=excluded.payment_countdown_unit,payment_auto_whatsapp=excluded.payment_auto_whatsapp,payment_reminder_template=excluded.payment_reminder_template,payment_repeat_days=excluded.payment_repeat_days,payment_repeat_max=excluded.payment_repeat_max,expired_stock_blocked=excluded.expired_stock_blocked,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`,
   args:[req.identity.companyId,next.displayName,next.logoDataUrl,next.primaryColor,next.accentColor,next.language,next.currencyCode,next.currencySymbol,next.dateFormat,next.invoiceFooter,next.taxLabel,next.address,next.phone,next.email,next.website,next.taxRateBps||0,next.poApprovalThresholdCents||0,JSON.stringify(next.expensePolicy||{}),next.zatcaEnabled?1:0,next.vatNumber||'',next.sellerLegalName||'',next.crNumber||'',next.iban||'',next.zatcaRateBps??DEFAULT_VAT_RATE_BPS,next.pricesIncludeVat?1:0,next.paymentCountdownEnabled?1:0,next.paymentCountdownValue||7,next.paymentCountdownUnit||'days',next.paymentAutoWhatsapp?1:0,next.paymentReminderTemplate||'',next.paymentRepeatDays||0,next.paymentRepeatMax||0,next.expiredStockBlocked===false?0:1,req.identity.sub]}];
  if(p.data.displayName)ops.push({sql:'UPDATE companies SET name=?,name_key=? WHERE id=?',args:[p.data.displayName,normalizeCompanyName(p.data.displayName),req.identity.companyId]});
  if(renameOwners){
   ops.push({sql:'DELETE FROM company_name_guards WHERE company_id=?',args:[req.identity.companyId]});
   for(const ownerId of renameOwners)ops.push({sql:'INSERT INTO company_name_guards(owner_id,name_key,company_id) VALUES(?,?,?)',args:[ownerId,normalizeCompanyName(p.data.displayName),req.identity.companyId]});
  }
  await db.batch(ops,'write');settingsCache.delete(req.identity.companyId);
  await recordActivity(req.identity,'company_settings_updated','Updated company branding and settings');
  res.json({settings:await getCompanySettings(req.identity.companyId)});
 }catch(e){
  if(isConstraintError(e)&&p.data.displayName)return res.status(409).json({error:`You already have a company workspace named "${p.data.displayName}". Choose a different name for this company.`,code:'DUPLICATE_COMPANY'});
  console.error('settings save failed',e);res.status(500).json({error:'Could not save company settings.'})}
});

// Phase 3: duplicate-contact prevention. Same email (case-insensitive)
// or same phone (normalised, Saudi local = +966 form) in this company
// is refused with the existing contact's name, on create AND edit.
const normContactName=v=>String(v||'').trim().toLowerCase().replace(/\s+/g,' ');
// Hard block: same email or phone. Soft warning: same name only
// (different people can share a name) — save proceeds, caller is told.
async function duplicateContact(companyId,{name,email,phone},excludeId=null){
 const em=String(email||'').trim().toLowerCase(),ph=normalizePhone(phone||''),nm=normContactName(name);
 const r=await db.execute({sql:'SELECT id,name,email,phone FROM contacts WHERE company_id=?',args:[companyId]});
 let nameMatch=null;
 for(const c of r.rows){if(excludeId&&c.id===excludeId)continue;
  if(em&&String(c.email||'').trim().toLowerCase()===em)return{...c,matched:'email'};
  if(ph.length>=7&&normalizePhone(c.phone||'')===ph)return{...c,matched:'phone'};
  if(nm&&normContactName(c.name)===nm&&!nameMatch)nameMatch={...c,matched:'name'};}
 return nameMatch?{...nameMatch,soft:true}:null;
}
app.get('/api/contacts',auth,async(req,res)=>{const scope=branchClause(req.identity,'c.'),pg=pageParams(req),search=pg.q?` AND (c.name LIKE ? ESCAPE '\\' OR c.email LIKE ? ESCAPE '\\' OR c.organization LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\' OR c.shop_name LIKE ? ESCAPE '\\' OR c.city LIKE ? ESCAPE '\\')`:'';const r=await db.execute({sql:`SELECT c.id,c.name,c.email,c.phone,c.organization,c.city,c.address,c.shop_name,c.stage,c.notes,c.tags,c.email_opt_out,c.sms_opt_out,c.whatsapp_opt_out,c.assigned_to,c.vat_number,c.credit_limit,c.payment_terms_days,c.created_at,(SELECT COALESCE(SUM(CASE WHEN i.status!='void' AND ${pendingDerivedSql('i')}>0 THEN ${pendingDerivedSql('i')} ELSE 0 END),0) FROM invoices i WHERE i.company_id=c.company_id AND i.contact_id=c.id) AS pending_total FROM contacts c WHERE c.company_id=?${scope.sql}${search} ORDER BY c.updated_at DESC LIMIT ? OFFSET ?`,args:[req.identity.companyId,...scope.args,...(pg.q?[pg.like,pg.like,pg.like,pg.like,pg.like,pg.like]:[]),pg.limit,pg.offset]});res.json({contacts:r.rows.map(toPublicRow),limit:pg.limit,offset:pg.offset})});
app.post('/api/contacts',auth,permit('owner','admin','manager','sales','member'),async(req,res)=>{const p=contactSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:p.error.issues[0]?.message||'Check contact details.'});const d=p.data,id=randomUUID(),identity=req.identity,branchId=d.branchId||identity.branchId||null;if(!['owner','admin'].includes(identity.role)&&branchId!== (identity.branchId||null))return res.status(403).json({error:'You can only add records to your assigned branch.'});if(branchId){const branch=await db.execute({sql:'SELECT id FROM branches WHERE id=? AND company_id=? AND is_active=1',args:[branchId,identity.companyId]});if(!branch.rows.length)return res.status(400).json({error:'Choose a branch from this workspace.'})}const dup=await duplicateContact(identity.companyId,d);if(dup&&!dup.soft)return res.status(409).json({error:`A contact with this ${dup.matched} already exists: ${dup.name}. Open that contact instead of creating a duplicate.`,code:'DUPLICATE_CONTACT',existing:{id:dup.id,name:dup.name,matched:dup.matched}});try{await db.execute({sql:'INSERT INTO contacts(id,company_id,name,email,phone,organization,city,address,shop_name,stage,notes,tags,owner_id,branch_id,vat_number,credit_limit,payment_terms_days) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',args:[id,identity.companyId,d.name,d.email||null,d.phone?('+'+normalizePhone(d.phone)):null,d.organization||null,d.city||'',d.address||'',d.shopName||'',d.stage,d.notes||null,d.tags||'',identity.sub,branchId,d.vatNumber||'',cents(d.creditLimit||0),d.paymentTermsDays||0]});await recordActivity(identity,'contact_created',`Added ${d.name}`,id);res.status(201).json({...(dup?.soft?{warning:`A contact named "${dup.name}" already exists in this company. This new contact was saved anyway — check it is not the same person.`,existing:{id:dup.id,name:dup.name,matched:'name'}}:{}),contact:{id,...d,email:d.email||'',phone:d.phone?('+'+normalizePhone(d.phone)):'',organization:d.organization||'',city:d.city||'',address:d.address||'',shopName:d.shopName||'',notes:d.notes||'',creditLimit:cents(d.creditLimit||0),paymentTermsDays:d.paymentTermsDays||0,pendingTotal:0}})}catch(e){console.error('contact create failed',e);res.status(500).json({error:'Could not save this contact.'})}});
app.get('/api/contacts/:id',auth,async(req,res)=>{const scope=branchClause(req.identity,'c.');const r=await db.execute({sql:`SELECT c.id,c.name,c.email,c.phone,c.organization,c.city,c.address,c.shop_name,c.stage,c.notes,c.tags,c.vat_number,c.credit_limit,c.payment_terms_days,c.created_at,c.updated_at FROM contacts c WHERE c.id=? AND c.company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]});const contact=r.rows[0];if(!contact)return res.status(404).json({error:'Contact not found in this workspace.'});const cid=req.identity.companyId,[opps,quotes,invoices,followUps]=await Promise.all([db.execute({sql:`SELECT id,title,amount,stage,created_at FROM opportunities WHERE company_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 5`,args:[cid,contact.id]}),db.execute({sql:`SELECT id,number,status,total,created_at FROM quotes WHERE company_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 5`,args:[cid,contact.id]}),db.execute({sql:`SELECT i.id,i.number,i.status,i.total,${paidDerivedSql('i')} AS paid,${pendingDerivedSql('i')} AS pending,i.created_at FROM invoices i WHERE i.company_id=? AND i.contact_id=? AND i.status!='void' ORDER BY i.created_at DESC LIMIT 5`,args:[cid,contact.id]}),db.execute({sql:`SELECT id,title,due_on,status FROM follow_ups WHERE company_id=? AND contact_id=? ORDER BY due_on LIMIT 5`,args:[cid,contact.id]})]);const invTotals=await db.execute({sql:`SELECT COUNT(*) AS n,COALESCE(SUM(i.total),0) AS invoiced,COALESCE(SUM(CASE WHEN ${pendingDerivedSql('i')}>0 THEN ${pendingDerivedSql('i')} ELSE 0 END),0) AS pending FROM invoices i WHERE i.company_id=? AND i.contact_id=? AND i.status!='void'`,args:[cid,contact.id]});res.json({contact:toPublicRow(contact),summary:{opportunities:opps.rows,quotes:quotes.rows,invoices:invoices.rows.map(withPaymentSummary),followUps:followUps.rows,invoiceCount:Number(invTotals.rows[0].n||0),invoicedTotal:Number(invTotals.rows[0].invoiced||0),pendingTotal:Number(invTotals.rows[0].pending||0)}})});
app.patch('/api/contacts/:id',auth,permit('owner','admin','manager','sales','member'),async(req,res)=>{const p=contactSchema.partial().safeParse(req.body);if(!p.success)return res.status(400).json({error:'Check the contact details.'});const scope=branchClause(req.identity);const existing=await db.execute({sql:`SELECT id FROM contacts WHERE id=? AND company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]});if(!existing.rows.length)return res.status(404).json({error:'Contact not found in this workspace.'});const d=p.data;let dupWarning=null;if(d.email!==undefined||d.phone!==undefined||d.name!==undefined){const cur=(await db.execute({sql:'SELECT name,email,phone FROM contacts WHERE id=? AND company_id=?',args:[req.params.id,req.identity.companyId]})).rows[0];const dup=await duplicateContact(req.identity.companyId,{name:d.name!==undefined?d.name:cur?.name,email:d.email!==undefined?d.email:cur?.email,phone:d.phone!==undefined?d.phone:cur?.phone},req.params.id);if(dup&&!dup.soft)return res.status(409).json({error:`A contact with this ${dup.matched} already exists: ${dup.name}.`,code:'DUPLICATE_CONTACT',existing:{id:dup.id,name:dup.name,matched:dup.matched}});if(dup?.soft)dupWarning=`Another contact named "${dup.name}" already exists in this company.`}const fields={name:d.name,email:d.email||null,phone:d.phone?('+'+normalizePhone(d.phone)):null,organization:d.organization||null,city:d.city||'',address:d.address||'',shop_name:d.shopName||'',stage:d.stage,notes:d.notes||null,vat_number:d.vatNumber||'',credit_limit:cents(d.creditLimit||0),payment_terms_days:d.paymentTermsDays||0};const keyMap={vat_number:'vatNumber',shop_name:'shopName',credit_limit:'creditLimit',payment_terms_days:'paymentTermsDays'};const updates=Object.entries(fields).filter(([k])=>Object.hasOwn(d,keyMap[k]||k));if(updates.length){await db.execute({sql:`UPDATE contacts SET ${updates.map(([k])=>`${k}=?`).join(',')},updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`,args:[...updates.map(([,v])=>v),req.params.id,req.identity.companyId]});await recordActivity(req.identity,'contact_updated',`Updated ${d.name||'a contact'}`,req.params.id)}res.json({ok:true,...(dupWarning?{warning:dupWarning}:{})})});
app.delete('/api/contacts/:id',auth,permit('owner','admin','manager'),async(req,res)=>{const scope=branchClause(req.identity);const r=await db.execute({sql:`DELETE FROM contacts WHERE id=? AND company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]});if(!r.rowsAffected)return res.status(404).json({error:'Contact not found in this workspace.'});await recordActivity(req.identity,'contact_deleted','A contact was removed');res.status(204).end()});

app.get('/api/follow-ups',auth,async(req,res)=>{const scope=branchClause(req.identity,'f.'),r=await db.execute({sql:`SELECT f.id,f.contact_id,f.title,f.notes,f.due_on,f.status,f.created_at,c.name AS contact_name,u.name AS owner_name FROM follow_ups f LEFT JOIN contacts c ON c.id=f.contact_id AND c.company_id=f.company_id LEFT JOIN users u ON u.id=f.created_by WHERE f.company_id=?${scope.sql} ORDER BY CASE WHEN f.status='open' THEN 0 ELSE 1 END,f.due_on LIMIT 300`,args:[req.identity.companyId,...scope.args]});res.json({followUps:r.rows})});
app.post('/api/follow-ups',auth,permit('owner','admin','manager','sales','member'),async(req,res)=>{const p=z.object({contactId:z.string().uuid().nullable().optional(),title:z.string().trim().min(2).max(180),notes:z.string().trim().max(1000).optional(),dueOn:z.string().date()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Add a title and a valid follow-up date.'});if(p.data.contactId&&!await contactBelongs(req.identity.companyId,p.data.contactId,req.identity))return res.status(400).json({error:'Choose a contact available to your branch.'});let branchId=req.identity.branchId||null;if(p.data.contactId){const c=await db.execute({sql:'SELECT branch_id FROM contacts WHERE id=? AND company_id=?',args:[p.data.contactId,req.identity.companyId]});branchId=c.rows[0]?.branch_id??branchId}const id=randomUUID();await db.execute({sql:'INSERT INTO follow_ups(id,company_id,branch_id,contact_id,title,notes,due_on,created_by) VALUES(?,?,?,?,?,?,?,?)',args:[id,req.identity.companyId,branchId,p.data.contactId||null,p.data.title,p.data.notes||'',p.data.dueOn,req.identity.sub]});await recordActivity({...req.identity,branchId},'follow_up_scheduled',`Scheduled ${p.data.title}`,p.data.contactId||null);res.status(201).json({followUp:{id,...p.data,branchId,status:'open'}})});
app.patch('/api/follow-ups/:id',auth,permit('owner','admin','manager','sales','member'),async(req,res)=>{const p=z.object({status:z.enum(['completed','cancelled'])}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Choose a valid follow-up status.'});const scope=branchClause(req.identity),r=await db.execute({sql:`UPDATE follow_ups SET status=?,completed_at=CASE WHEN ?='completed' THEN CURRENT_TIMESTAMP ELSE completed_at END WHERE id=? AND company_id=? AND status='open'${scope.sql}`,args:[p.data.status,p.data.status,req.params.id,req.identity.companyId,...scope.args]});if(!r.rowsAffected)return res.status(404).json({error:'Open follow-up not found in this workspace or branch.'});await recordActivity(req.identity,'follow_up_'+p.data.status,`Follow-up marked ${p.data.status}`);res.json({ok:true,status:p.data.status})});

app.get('/api/opportunities',auth,async(req,res)=>{const scope=branchClause(req.identity,'o.');const r=await db.execute({sql:`SELECT o.id,o.title,o.contact_id,o.amount,o.stage,o.expected_close,o.created_at,c.name AS contact_name FROM opportunities o LEFT JOIN contacts c ON c.id=o.contact_id AND c.company_id=o.company_id WHERE o.company_id=?${scope.sql} ORDER BY o.created_at DESC LIMIT 300`,args:[req.identity.companyId,...scope.args]});res.json({opportunities:r.rows})});
app.post('/api/opportunities',auth,permit('owner','admin','manager','sales','member'),async(req,res)=>{const p=opportunitySchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:p.error.issues[0]?.message||'Check opportunity details.'});if(!await contactBelongs(req.identity.companyId,p.data.contactId,req.identity))return res.status(400).json({error:'Choose a customer from this workspace.'});const d=p.data,id=randomUUID();await db.execute({sql:'INSERT INTO opportunities(id,company_id,branch_id,contact_id,title,amount,stage,expected_close) VALUES(?,?,?,?,?,?,?,?)',args:[id,req.identity.companyId,req.identity.branchId||null,d.contactId||null,d.title,cents(d.amount),d.stage,d.expectedClose||null]});await recordActivity(req.identity,'opportunity_created',`Created ${d.title}`,d.contactId||null);res.status(201).json({opportunity:{id,...d,amount:cents(d.amount)}})});
app.patch('/api/opportunities/:id',auth,permit('owner','admin','manager','sales','member'),async(req,res)=>{const p=opportunitySchema.partial().safeParse(req.body);if(!p.success)return res.status(400).json({error:'Check opportunity details.'});const d=p.data;if(d.contactId&&!await contactBelongs(req.identity.companyId,d.contactId))return res.status(400).json({error:'Choose a customer from this workspace.'});const sets=[],args=[];for(const [k,v] of Object.entries(d)){const col={title:'title',contactId:'contact_id',amount:'amount',stage:'stage',expectedClose:'expected_close'}[k];if(!col)continue;sets.push(`${col}=?`);args.push(k==='amount'?cents(v):v)}if(!sets.length)return res.json({ok:true});const scope=branchClause(req.identity);args.push(req.params.id,req.identity.companyId,...scope.args);const r=await db.execute({sql:`UPDATE opportunities SET ${sets.join(',')} WHERE id=? AND company_id=?${scope.sql}`,args});if(!r.rowsAffected)return res.status(404).json({error:'Opportunity not found.'});await recordActivity(req.identity,'opportunity_updated','Opportunity updated',d.contactId||null);const saved=await db.execute({sql:`SELECT o.id,o.title,o.contact_id,o.amount,o.stage,o.expected_close,o.created_at,c.name AS contact_name FROM opportunities o LEFT JOIN contacts c ON c.id=o.contact_id AND c.company_id=o.company_id WHERE o.id=? AND o.company_id=?`,args:[req.params.id,req.identity.companyId]});res.json({ok:true,opportunity:saved.rows[0]||null})});

// --- Inventory stock on sale (fix 2026-12-29) ---
// Every invoice whose lines link a catalog product decrements stock exactly
// once, in the same DB batch as the invoice itself, with an auditable
// movement (kind=sale, reference=invoice number, source=invoice id).
// Quotes never touch stock; conversion to invoice does. Insufficient stock
// blocks the invoice with a clear 409 (existing policy: stock never goes
// negative; DB trigger enforces it too).
async function planStockSale(identity,branchId,lines,settings=null,options={}){
 const allowConflict=!!options.allowStockConflict; // Phase Q7 offline sync: never lose a paid sale
 const wanted=new Map();
 for(const l of lines||[]){if(!l.productId)continue;const cur=wanted.get(l.productId)||{quantity:0,serialNumbers:[],batchAllocations:[]};
  cur.quantity+=Number(l.quantity||0);
  if(l.serialNumbers)cur.serialNumbers.push(...(Array.isArray(l.serialNumbers)?l.serialNumbers:[l.serialNumbers]));
  if(l.batchAllocations)cur.batchAllocations.push(...l.batchAllocations);
  wanted.set(l.productId,cur)}
 if(!wanted.size)return{warehouse:null,items:[],exceptions:[]};
 const warehouse=await ensureWarehouse(identity.companyId,branchId||null),items=[],exceptions=[];
 const expiredBlocked=settings?settings.expiredStockBlocked!==false:true;
 for(const [productId,want] of wanted){
  const quantity=want.quantity;
  const r=await db.execute({sql:'SELECT id,name,unit,cost_price,tracking_mode FROM products WHERE id=? AND company_id=? AND is_active=1',args:[productId,identity.companyId]});
  const product=r.rows[0];
  if(!product){
   // Offline sync: product archived/deleted/other-tenant since the sale.
   // The invoice line keeps its description+price snapshot (product link
   // stripped by the sync layer when it is not this company's product);
   // flag it instead of losing the sale.
   if(!allowConflict)throw Object.assign(new Error('A product on this invoice was not found in this workspace. Choose the product again.'),{status:400});
   exceptions.push({productId:null,productName:'',kind:'product_missing',requestedQuantity:quantity,availableQuantity:0,deductedQuantity:0,shortfallQuantity:quantity,detail:'Product was not found (or is archived) in this workspace at sync time; no stock was deducted for this line.'});
   continue;
  }
  const stock=await db.execute({sql:'SELECT COALESCE(SUM(quantity),0) AS qty FROM stock_movements WHERE company_id=? AND product_id=? AND warehouse_id=?',args:[identity.companyId,productId,warehouse.id]});
  const onHand=Number(stock.rows[0].qty);
  if(!allowConflict&&onHand+1e-9<quantity)throw Object.assign(new Error(`Not enough stock for ${product.name}: ${onHand} ${product.unit||'each'} on hand in ${warehouse.name}, ${quantity} requested. Adjust stock or reduce the quantity.`),{status:409});
  // Phase Q2: serial products must name the exact serials; batch products
  // consume FEFO unless batchAllocations override. Non-tracked: no-op.
  // Phase Q7: at offline sync a tracking mismatch (serial already sold,
  // batch gone/expired, serials not captured) flags an exception and the
  // generic stock still deducts what is on hand — the sale is recorded.
  let tracking;
  try{
   tracking=await planConsumption(identity.companyId,warehouse,product,quantity,
    {serialNumbers:want.serialNumbers.length?want.serialNumbers:undefined,batchAllocations:want.batchAllocations.length?want.batchAllocations:undefined},
    {purpose:'sale',expiredBlocked});
  }catch(e){
   if(!allowConflict)throw e;
   exceptions.push({productId:product.id,productName:product.name,kind:'tracking_validation',requestedQuantity:quantity,availableQuantity:onHand,deductedQuantity:Math.max(0,Math.min(onHand,quantity)),shortfallQuantity:Math.max(0,quantity-onHand),detail:e.message});
   tracking={mode:trackingModeOf(product),serialRows:[],batchTakes:[]};
  }
  let deducted=quantity;
  if(onHand+1e-9<quantity){
   // Insufficient stock at sync: deduct only what is on hand (stock never
   // goes negative), flag the shortfall, keep the invoice + payment.
   deducted=Math.max(0,onHand);
   exceptions.push({productId:product.id,productName:product.name,kind:'insufficient_stock',requestedQuantity:quantity,availableQuantity:onHand,deductedQuantity:deducted,shortfallQuantity:quantity-deducted,detail:`Only ${onHand} ${product.unit||'each'} of ${product.name} on hand in ${warehouse.name} at sync; ${quantity} were sold offline. Stock deducted to zero; shortfall ${quantity-deducted} needs a stock correction.`});
   // Tracking allocations were planned for the full quantity; applying a
   // partial set would corrupt the serial/batch sub-ledger, so they are
   // held back and covered by the exception above for manual fixing.
   if(tracking.serialRows?.length||tracking.batchTakes?.length)tracking={mode:trackingModeOf(product),serialRows:[],batchTakes:[]};
  }
  items.push({product,quantity:deducted,requestedQuantity:quantity,onHand,tracking});
 }
 return{warehouse,items,exceptions};
}
function stockSaleOps(identity,plan,invoiceId,number,note='Sale',contactId=null){
 if(!plan.items.length)return[];
 return plan.items.flatMap(({product,quantity,tracking})=>quantity>0?[
  {sql:`INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,reference,created_by,source_type,source_id) VALUES(?,?,?,?,?,?,'sale',?,?,?,?,?)`,
   args:[randomUUID(),identity.companyId,product.id,plan.warehouse.id,plan.warehouse.branch_id,-quantity,note,number,identity.sub,'invoice_sale',invoiceId]},
  ...consumptionOps(identity,product,plan.warehouse,tracking,{kind:'sale',sourceType:'invoice_sale',sourceId:invoiceId,invoiceId,contactId})]:[]);
}
async function postSaleCogs(identity,plan,invoiceId,number){
 if(!plan.items.length)return;
 let cogs=0;
 for(const {product,quantity} of plan.items)cogs+=await fifoConsume(identity.companyId,product.id,plan.warehouse.id,quantity,Number(product.cost_price));
 if(cogs>0)await postJournal(identity,{description:`Cost of goods sold ${number}`,sourceType:'invoice_cogs',sourceId:invoiceId,lines:[{code:'5000',debit:cogs},{code:'1200',credit:cogs}]});
}
// Phase 2: customer credit check shared by invoice create, POS credit
// sales and quote conversion. Warn-with-confirm model: over-limit credit
// is refused with 409 CREDIT_LIMIT_EXCEEDED unless the caller resends
// with creditLimitOverride (the UI confirm dialog). credit_limit=0 means
// no limit set. Exposure = current pending (void excluded) + new credit.
async function checkCreditLimit(identity,contactId,newExposureCents,override){
 if(!contactId||!(newExposureCents>0))return null;
 const c=(await db.execute({sql:'SELECT name,credit_limit FROM contacts WHERE id=? AND company_id=?',args:[contactId,identity.companyId]})).rows[0];
 const limit=Number(c?.credit_limit||0);
 if(!c||limit<=0)return null;
 const pending=Number((await db.execute({sql:`SELECT COALESCE(SUM(CASE WHEN i.status!='void' AND ${pendingDerivedSql('i')}>0 THEN ${pendingDerivedSql('i')} ELSE 0 END),0) AS pending FROM invoices i WHERE i.company_id=? AND i.contact_id=?`,args:[identity.companyId,contactId]})).rows[0].pending||0);
 const projected=pending+newExposureCents;
 if(projected<=limit)return{creditLimit:limit,pendingBefore:pending,projected,overLimit:false};
 const detail={creditLimit:limit,pendingBefore:pending,projected,overBy:projected-limit};
 if(!override)throw Object.assign(new Error(`Credit limit exceeded for ${c.name}: pending ${(pending/100).toFixed(2)} + new credit ${(newExposureCents/100).toFixed(2)} is over the ${(limit/100).toFixed(2)} limit by ${((projected-limit)/100).toFixed(2)}. Confirm to override or collect payment first.`),{status:409,code:'CREDIT_LIMIT_EXCEEDED',credit:detail});
 return{...detail,overLimit:true,overridden:true};
}
async function createDocument(kind,identity,data){
 const isQuote=kind==='quote',table=isQuote?'quotes':'invoices',lineTable=isQuote?'quote_lines':'invoice_lines',prefix=isQuote?'QTE':'INV';
 if(!isQuote&&data.idempotencyKey){
  const prior=await db.execute({sql:'SELECT id,number,status,total,tax,subtotal,discount,delivery_charges,terms,currency,contact_id,source,paid,offline_provisional_number FROM invoices WHERE company_id=? AND idempotency_key=?',args:[identity.companyId,data.idempotencyKey]});
  if(prior.rows[0]){const inv=prior.rows[0];return{id:inv.id,number:inv.number,status:inv.status,subtotal:Number(inv.subtotal),discount:Number(inv.discount),deliveryCharges:Number(inv.delivery_charges||0),terms:inv.terms||'',tax:Number(inv.tax),total:Number(inv.total),currency:inv.currency,contactId:inv.contact_id,source:inv.source,paid:Number(inv.paid),duplicate:true,stockDeducted:[],stockExceptions:[],offlineProvisionalNumber:inv.offline_provisional_number||''}}
 }
 const number=await numberFor(identity.companyId,table,prefix),id=randomUUID(),settings=await getCompanySettings(identity.companyId);
 // Phase Q4: salesperson attribution (default creator; only a manager
 // may attribute to someone else — resolveSalesperson enforces it).
 const salespersonId=await resolveSalesperson(identity,data.salespersonId||null);
 // Phase Q: system-generated (recurring) invoices validate the customer
 // company-wide; the schedule's branch is applied separately below.
 if(!await contactBelongs(identity.companyId,data.contactId,data.systemGenerated?null:identity))throw Object.assign(new Error('Choose a customer from this workspace.'),{status:400});
 // ZATCA VAT (15% default) applies automatically to every invoice/quote
 // when enabled in Settings; see zatca.js for exclusive/inclusive modes,
 // per-line + document discounts and delivery charges (Phase 2).
 const calc=computeDocumentTax({lines:data.lines.map(l=>({...l,unitPriceCents:cents(l.unitPrice),discountCents:cents(l.discount||0)})),discountCents:cents(data.discount||0),deliveryCents:cents(data.deliveryCharges||0),settings});
 const {subtotal,discount,deliveryCharges,tax,total,defaultRateBps}=calc,computed=calc.lines;
 const branchId=data.branchId!==undefined?data.branchId:(identity.branchId||null),currency=settings.currencyCode,issuedAt=new Date().toISOString();
 const stockPlan=isQuote?{warehouse:null,items:[],exceptions:[]}:await planStockSale(identity,branchId,computed,settings,{allowStockConflict:!!data.allowStockConflict});
 const stockExceptions=[...(stockPlan.exceptions||[]),...(data.extraStockExceptions||[])];
 const sellerLegalName=settings.sellerLegalName||'',sellerName=sellerLegalName||settings.displayName||'';
 // Snapshot stores the legal name only (empty until saved) so a later
 // Settings save fills the seller block on preview/print/PDF instead
 // of the workspace display name frozen at issue overriding it.
 let buyerVatNumber='',customerPhone='',contactTermsDays=0,contactPhone='';
 if(data.contactId){const c=await db.execute({sql:'SELECT vat_number,phone,payment_terms_days FROM contacts WHERE id=? AND company_id=?',args:[data.contactId,identity.companyId]});buyerVatNumber=c.rows[0]?.vat_number||'';contactPhone=c.rows[0]?.phone||'';contactTermsDays=Number(c.rows[0]?.payment_terms_days||0)}
 if(!isQuote){
  // Snapshot the customer WhatsApp number on the invoice itself: the
  // automatic overdue reminder goes to this number even if the contact
  // record is edited later. Form value wins; contact fills the gap.
  // Walk-in invoices (no contact) keep the form number too.
  customerPhone=normalizePhone(data.customerPhone||contactPhone||'');
  if(data.contactId&&customerPhone){
   if(data.updateContactPhone)await db.execute({sql:'UPDATE contacts SET phone=? WHERE id=? AND company_id=?',args:[customerPhone,data.contactId,identity.companyId]});
   else if(!contactPhone)await db.execute({sql:'UPDATE contacts SET phone=? WHERE id=? AND company_id=?',args:[customerPhone,data.contactId,identity.companyId]});
  }
 }
 // Phase 2 credit limit: invoices (incl. POS credit balance via
 // data.creditExposureCents) warn-and-confirm when over the customer's
 // limit. Quotes are not receivables yet — checked at conversion.
 // System-generated/recurring invoices skip the interactive check.
 let credit=null;
 if(!isQuote&&!data.systemGenerated){
  const exposure=data.creditExposureCents!==undefined?Number(data.creditExposureCents):total;
  credit=await checkCreditLimit(identity,data.contactId||null,exposure,!!data.creditLimitOverride);
 }
 // Due date defaults from the customer's payment terms when not given.
 let dueDate=data.dueDate||null;
 if(!isQuote&&!dueDate&&contactTermsDays>0){const d=new Date();d.setDate(d.getDate()+contactTermsDays);dueDate=d.toISOString().slice(0,10)}
 const paymentDeadline=isQuote?null:paymentDeadlineFor(settings,issuedAt,dueDate);
 const zatcaQr=!isQuote&&calc.zatca?zatcaQrPayload({sellerName,vatNumber:settings.vatNumber||'',timestamp:issuedAt,totalCents:total,vatCents:tax}):null;
 const terms=String(data.terms||'').slice(0,2000);
 const args=isQuote?[id,identity.companyId,branchId,data.contactId||null,number,'draft',currency,subtotal,discount,total,tax,defaultRateBps,data.validUntil||null,identity.sub,salespersonId,deliveryCharges,terms,sellerLegalName,settings.vatNumber||'',settings.crNumber||'',settings.address||'',settings.iban||'']
  :[id,identity.companyId,branchId,data.contactId||null,number,data.source||'invoice','unpaid',currency,subtotal,discount,total,tax,defaultRateBps,0,dueDate,identity.sub,sellerLegalName,settings.vatNumber||'',buyerVatNumber,calc.inclusive?1:0,zatcaQr,data.idempotencyKey||null,paymentDeadline,customerPhone,salespersonId,data.offline?.provisionalNumber||'',data.offline?.soldAt||null,data.offline?.deviceId||'',deliveryCharges,terms,settings.crNumber||'',settings.address||'',settings.iban||''];
 const sql=isQuote?'INSERT INTO quotes(id,company_id,branch_id,contact_id,number,status,currency,subtotal,discount,total,tax,tax_rate_bps,valid_until,created_by,salesperson_id,delivery_charges,terms,seller_name,seller_vat_number,seller_cr_number,seller_address,seller_iban) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  :'INSERT INTO invoices(id,company_id,branch_id,contact_id,number,source,status,currency,subtotal,discount,total,tax,tax_rate_bps,paid,due_date,created_by,seller_name,seller_vat_number,buyer_vat_number,prices_include_vat,zatca_qr,idempotency_key,payment_deadline,customer_phone,salesperson_id,offline_provisional_number,offline_sold_at,offline_device_id,delivery_charges,terms,seller_cr_number,seller_address,seller_iban) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';
 const ops=[{sql,args},...computed.map(l=>({sql:`INSERT INTO ${lineTable}(id,${isQuote?'quote':'invoice'}_id,description,quantity,unit_price,line_total,tax_rate_bps,tax_amount,product_id,discount) VALUES(?,?,?,?,?,?,?,?,?,?)`,args:[randomUUID(),id,l.description,l.quantity,cents(l.unitPrice),l.lineTotal,l.taxRateBps,l.taxAmount,l.productId||null,l.discount||0]})),...stockSaleOps(identity,stockPlan,id,number,data.source==='pos'?'POS sale':'Invoice sale',data.contactId||null),...stockExceptions.map(x=>({sql:'INSERT INTO pos_stock_exceptions(id,company_id,branch_id,invoice_id,product_id,product_name,kind,requested_quantity,available_quantity,deducted_quantity,shortfall_quantity,detail,provisional_number,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',args:[randomUUID(),identity.companyId,branchId,x.invoiceId||id,x.productId||null,x.productName||'',x.kind,x.requestedQuantity||0,x.availableQuantity||0,x.deductedQuantity||0,x.shortfallQuantity||0,String(x.detail||'').slice(0,500),data.offline?.provisionalNumber||'',identity.sub]}))];
 await db.batch(ops,'write');
 if(!isQuote)await postSaleCogs(identity,stockPlan,id,number);
 // Revenue = net sales after all discounts + net delivery charges.
 if(!isQuote&&total>0){const jl=[{code:'1100',debit:total},{code:'4000',credit:Math.max(0,subtotal-discount+deliveryCharges)}];if(tax>0)jl.push({code:'2100',credit:tax});await postJournal(identity,{description:`Invoice ${number}`,sourceType:'invoice',sourceId:id,lines:jl.filter(x=>(x.debit||x.credit)>0)})}
 await recordActivity(identity,`${kind}_created`,`Created ${number}`,data.contactId||null);
 await audit(identity,`${kind}_created`,table,id,`${number} total=${total} tax=${tax}${credit?.overridden?' creditLimitOverride=1':''}`);
 // Phase Q8: ZATCA Phase 2 auto-submit on issue (only when the company
 // completed Fatoora onboarding + enabled the toggle; otherwise Phase 1).
 const zatcaPhase2=isQuote?null:await maybeAutoSubmitZatca(identity,{invoiceId:id});
 return{zatcaPhase2,id,number,status:isQuote?'draft':'unpaid',subtotal,discount,lineDiscountTotal:calc.lineDiscountTotal,documentDiscount:calc.documentDiscount,deliveryCharges,deliveryVat:calc.deliveryVat,terms,tax,taxRateBps:defaultRateBps,total,currency,contactId:data.contactId||null,salespersonId,lines:computed,dueDate,
  zatcaEnabled:calc.zatca,pricesIncludeVat:calc.inclusive,sellerName,sellerVatNumber:settings.vatNumber||'',sellerCrNumber:settings.crNumber||'',sellerAddress:settings.address||'',sellerIban:settings.iban||'',buyerVatNumber,zatcaQr,
  zatcaVatNumberMissing:calc.zatca&&!settings.vatNumber,sellerDetailsMissing:sellerDetailsMissing(settings),credit,createdAt:issuedAt,paymentDeadline,customerPhone,whatsappNumberMissing:!isQuote&&settings.paymentCountdownEnabled&&settings.paymentAutoWhatsapp&&!validPhone(customerPhone),
  stockDeducted:stockPlan.items.map(({product,quantity,onHand,tracking})=>({productId:product.id,name:product.name,quantity,onHand:onHand-quantity,trackingMode:trackingModeOf(product),tracking:consumptionSummary(tracking)})),stockExceptions,offlineProvisionalNumber:data.offline?.provisionalNumber||''};
}

app.get('/api/quotes',auth,async(req,res)=>{const scope=branchClause(req.identity,'q.');const r=await db.execute({sql:`SELECT q.id,q.number,q.status,q.currency,q.subtotal,q.discount,q.delivery_charges,q.terms,q.tax,q.tax_rate_bps,q.total,q.valid_until,q.created_at,q.contact_id,COALESCE(q.salesperson_id,q.created_by) AS salesperson_id,su.name AS salesperson_name,c.name AS contact_name FROM quotes q LEFT JOIN users su ON su.id=COALESCE(q.salesperson_id,q.created_by) LEFT JOIN contacts c ON c.id=q.contact_id AND c.company_id=q.company_id WHERE q.company_id=?${scope.sql} ORDER BY q.created_at DESC LIMIT 300`,args:[req.identity.companyId,...scope.args]});res.json({quotes:r.rows})});
app.post('/api/quotes',auth,permit('owner','admin','manager','sales','member'),async(req,res)=>{const p=quoteSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:p.error.issues[0]?.message||'Check quote details.'});try{res.status(201).json({quote:await createDocument('quote',req.identity,p.data)})}catch(e){console.error('quote creation failed',e);res.status(e.status||500).json({error:e.status?e.message:'Could not create the quote.',...(e.code?{code:e.code,credit:e.credit||null}:{})})}});
app.patch('/api/quotes/:id/status',auth,permit('owner','admin','manager','sales'),async(req,res)=>{const p=z.object({status:z.enum(['sent','accepted','declined'])}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Choose a valid quote status.'});const scope=branchClause(req.identity);const r=await db.execute({sql:`UPDATE quotes SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?${scope.sql} AND status IN ('draft','sent')`,args:[p.data.status,req.params.id,req.identity.companyId,...scope.args]});if(!r.rowsAffected)return res.status(404).json({error:'Quote not found or already finalized.'});await recordActivity(req.identity,'quote_status_changed',`Quote marked ${p.data.status}`);res.json({ok:true})});
app.post('/api/quotes/:id/convert',auth,permit('owner','admin','manager','sales'),async(req,res)=>{const scope=branchClause(req.identity);const q=await db.execute({sql:`SELECT * FROM quotes WHERE id=? AND company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]});const quote=q.rows[0];if(!quote)return res.status(404).json({error:'Quote not found in this workspace.'});if(quote.status!=='accepted')return res.status(409).json({error:'Mark the quote as accepted before creating its invoice.'});const discountPct=Number(quote.subtotal)>0?Number(quote.discount)/Number(quote.subtotal)*100:0;const qGate=await approvalGate(req.identity,{entity:'quote_discount',referenceId:quote.id,amount:Number(quote.discount),value:discountPct});if(qGate.blocked)return res.status(409).json({error:`Quote discount ${discountPct.toFixed(1)}% is above the approval threshold (${qGate.threshold}%). Approval requested from ${qGate.approverRole}.`,approvalRequestId:qGate.requestId});const lines=await db.execute({sql:'SELECT description,quantity,unit_price,line_total,tax_rate_bps,tax_amount,product_id,discount FROM quote_lines WHERE quote_id=?',args:[quote.id]});if(!lines.rows.length)return res.status(409).json({error:'This quote has no line items.'});try{
 // Phase 2: conversion carries ALL lines with per-line discounts, the
 // document discount, delivery charges and terms; credit limit is
 // warn-and-confirm here (the quote becomes a receivable now).
 const credit=await checkCreditLimit(req.identity,quote.contact_id||null,Number(quote.total),!!req.body?.creditLimitOverride);
 const id=randomUUID(),number=await numberFor(req.identity.companyId,'invoices','INV'),settings=await getCompanySettings(req.identity.companyId),sellerLegalName=settings.sellerLegalName||'',sellerName=sellerLegalName||settings.displayName||'';
 let buyerVatNumber='',dueDate=null;
 if(quote.contact_id){const c=await db.execute({sql:'SELECT vat_number,payment_terms_days FROM contacts WHERE id=? AND company_id=?',args:[quote.contact_id,req.identity.companyId]});buyerVatNumber=c.rows[0]?.vat_number||'';const days=Number(c.rows[0]?.payment_terms_days||0);if(days>0){const d=new Date();d.setDate(d.getDate()+days);dueDate=d.toISOString().slice(0,10)}}
 const issuedAt=new Date().toISOString();
 const zatcaQr=settings.zatcaEnabled?zatcaQrPayload({sellerName,vatNumber:settings.vatNumber||'',timestamp:issuedAt,totalCents:Number(quote.total),vatCents:Number(quote.tax||0)}):null;
 const trackingChoices=new Map((Array.isArray(req.body?.tracking)?req.body.tracking:[]).map(t=>[t.productId,t]));
 const stockPlan=await planStockSale(req.identity,quote.branch_id||null,lines.rows.map(l=>({productId:l.product_id,quantity:Number(l.quantity),serialNumbers:trackingChoices.get(l.product_id)?.serialNumbers,batchAllocations:trackingChoices.get(l.product_id)?.batchAllocations})),settings);
 const deliveryCharges=Number(quote.delivery_charges||0);
 const ops=[{sql:'INSERT INTO invoices(id,company_id,branch_id,contact_id,quote_id,number,source,status,currency,subtotal,discount,total,tax,tax_rate_bps,paid,due_date,created_by,seller_name,seller_vat_number,buyer_vat_number,prices_include_vat,zatca_qr,salesperson_id,delivery_charges,terms,seller_cr_number,seller_address,seller_iban,payment_deadline) VALUES(?,?,?,?,?,?,\'invoice\',\'unpaid\',?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',args:[id,req.identity.companyId,quote.branch_id,quote.contact_id,quote.id,number,quote.currency,quote.subtotal,quote.discount,quote.total,quote.tax||0,quote.tax_rate_bps||0,dueDate,req.identity.sub,sellerLegalName,settings.vatNumber||'',buyerVatNumber,settings.pricesIncludeVat?1:0,zatcaQr,quote.salesperson_id||quote.created_by||req.identity.sub,deliveryCharges,quote.terms||'',settings.crNumber||'',settings.address||'',settings.iban||'',paymentDeadlineFor(settings,issuedAt,dueDate)]},{sql:'UPDATE quotes SET status=\'converted\',updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status=\'accepted\'',args:[quote.id,req.identity.companyId]},...lines.rows.map(l=>({sql:'INSERT INTO invoice_lines(id,invoice_id,description,quantity,unit_price,line_total,tax_rate_bps,tax_amount,product_id,discount) VALUES(?,?,?,?,?,?,?,?,?,?)',args:[randomUUID(),id,l.description,l.quantity,l.unit_price,l.line_total,l.tax_rate_bps||0,l.tax_amount||0,l.product_id||null,l.discount||0]})),...stockSaleOps(req.identity,stockPlan,id,number,'Invoice sale (from quote)',quote.contact_id)];
 await db.batch(ops,'write');await postSaleCogs(req.identity,stockPlan,id,number);
 if(Number(quote.total)>0)await postJournal(req.identity,{description:`Invoice ${number} from quote ${quote.number}`,sourceType:'invoice',sourceId:id,lines:[{code:'1100',debit:Number(quote.total)},{code:'4000',credit:Math.max(0,Number(quote.subtotal)-Number(quote.discount)+deliveryCharges)},...(Number(quote.tax)>0?[{code:'2100',credit:Number(quote.tax)}]:[])].filter(x=>(x.debit||x.credit)>0)});
 await recordActivity(req.identity,'quote_converted',`${quote.number} converted to ${number}`,quote.contact_id);
 if(credit?.overridden)await audit(req.identity,'credit_limit_override','invoices',id,`${number} from ${quote.number} overBy=${credit.overBy}`);
 const zatcaPhase2=await maybeAutoSubmitZatca(req.identity,{invoiceId:id});
 res.status(201).json({invoice:{zatcaPhase2,id,number,status:'unpaid',subtotal:Number(quote.subtotal),discount:Number(quote.discount),deliveryCharges,terms:quote.terms||'',total:quote.total,tax:quote.tax||0,dueDate,quoteId:quote.id,salespersonId:quote.salesperson_id||quote.created_by||req.identity.sub,zatcaQr,zatcaVatNumberMissing:settings.zatcaEnabled&&!settings.vatNumber,sellerDetailsMissing:sellerDetailsMissing(settings),sellerName,sellerVatNumber:settings.vatNumber||'',sellerCrNumber:settings.crNumber||'',sellerAddress:settings.address||'',sellerIban:settings.iban||'',credit,lines:lines.rows,stockDeducted:stockPlan.items.map(({product,quantity,onHand,tracking})=>({productId:product.id,name:product.name,quantity,onHand:onHand-quantity,trackingMode:trackingModeOf(product),tracking:consumptionSummary(tracking)}))}})}catch(e){console.error('quote conversion failed',e);res.status(e.status||500).json({error:e.status?e.message:'Could not convert this quote.',...(e.code?{code:e.code,credit:e.credit||null}:{})})}});

app.get('/api/invoices',auth,async(req,res)=>{await Promise.all([sweepRecurringInvoices(req.identity.companyId).catch(e=>console.error('recurring sweep failed',e)),sweepInvoiceReminders(req.identity.companyId).catch(e=>console.error('reminder sweep failed',e)),sweepInstallmentReminders(req.identity.companyId).catch(e=>console.error('installment sweep failed',e))]);const scope=branchClause(req.identity,'i.'),pg=pageParams(req),search=pg.q?` AND (i.number LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')`:'',statusFilter=req.query.status==='unpaid'?` AND i.status!='void' AND ${pendingDerivedSql('i')}>0`:['partial','paid','void'].includes(req.query.status)?' AND i.status=?':'';const [r,ucRow]=await Promise.all([db.execute({sql:`SELECT i.id,i.number,i.source,i.status,i.currency,i.subtotal,i.discount,i.tax,i.tax_rate_bps,i.delivery_charges,i.prices_include_vat,i.terms,i.total,${paidDerivedSql('i')} AS paid,${creditedDerivedSql('i')} AS credited,i.due_date,i.created_at,i.contact_id,i.payment_deadline,i.customer_phone,i.payment_reminder_count,i.recurring_schedule_id,i.recurring_period,COALESCE(i.salesperson_id,i.created_by) AS salesperson_id,su.name AS salesperson_name,(SELECT rs.number FROM recurring_invoice_schedules rs WHERE rs.id=i.recurring_schedule_id AND rs.company_id=i.company_id) AS recurring_schedule_number,(SELECT r.whatsapp_status FROM invoice_payment_reminders r WHERE r.invoice_id=i.id ORDER BY r.cycle DESC LIMIT 1) AS reminder_whatsapp_status,(SELECT ip.number FROM installment_plans ip WHERE ip.invoice_id=i.id AND ip.company_id=i.company_id AND ip.status='active' LIMIT 1) AS installment_plan_number,(SELECT COUNT(*) FROM installments inst JOIN installment_plans ip2 ON ip2.id=inst.plan_id AND ip2.status='active' WHERE inst.invoice_id=i.id AND inst.company_id=i.company_id AND inst.status IN ('pending','partial') AND inst.due_date<date('now')) AS installment_overdue_count,c.name AS contact_name,c.phone AS contact_phone FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id LEFT JOIN users su ON su.id=COALESCE(i.salesperson_id,i.created_by) WHERE i.company_id=?${scope.sql}${search}${statusFilter} ORDER BY i.created_at DESC LIMIT ? OFFSET ?`,args:[req.identity.companyId,...scope.args,...(pg.q?[pg.like,pg.like]:[]),...(['partial','paid','void'].includes(req.query.status)?[req.query.status]:[]),pg.limit,pg.offset]}),db.execute({sql:`SELECT COUNT(*) AS n,COALESCE(SUM(${pendingDerivedSql('i')}),0) AS outstanding,COALESCE(SUM(${paidDerivedSql('i')}),0) AS paid_total FROM invoices i WHERE i.company_id=?${scope.sql} AND i.status!='void' AND ${pendingDerivedSql('i')}>0`,args:[req.identity.companyId,...scope.args]})]);const uc=ucRow.rows[0];res.json({invoices:withPaymentSummaries(r.rows),limit:pg.limit,offset:pg.offset,unpaidCount:Number(uc.n||0),unpaidOutstanding:Number(uc.outstanding||0),unpaidPaidSoFar:Number(uc.paid_total||0)})});
app.post('/api/invoices',auth,permit('owner','admin','manager','sales','cashier','accountant'),async(req,res)=>{const p=invoiceSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:p.error.issues[0]?.message||'Check invoice details.'});try{res.status(201).json({invoice:await createDocument('invoice',req.identity,p.data)})}catch(e){console.error('invoice creation failed',e);res.status(e.status||500).json({error:e.status?e.message:'Could not create the invoice.',...(e.code?{code:e.code,credit:e.credit||null}:{})})}});

async function documentDetail(kind,req,res){
 const isQuote=kind==='quote',table=isQuote?'quotes':'invoices',lineTable=isQuote?'quote_lines':'invoice_lines',scope=branchClause(req.identity,'d.');
 try{
  const r=await db.execute({sql:`SELECT d.*,${isQuote?'0':paidDerivedSql('d')} AS paid_derived,${isQuote?'0':creditedDerivedSql('d')} AS credited_derived,c.name AS contact_name,c.email AS contact_email,c.phone AS contact_phone,c.organization AS contact_organization,c.vat_number AS contact_vat_number,su.name AS salesperson_name FROM ${table} d LEFT JOIN contacts c ON c.id=d.contact_id AND c.company_id=d.company_id LEFT JOIN users su ON su.id=COALESCE(d.salesperson_id,d.created_by) WHERE d.id=? AND d.company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]});
  const doc=r.rows[0];
  if(!doc)return res.status(404).json({error:`${isQuote?'Quote':'Invoice'} not found in this workspace.`});
  // Parallel: lines/tracking/QR/payment-history were sequential round
  // trips to Turso and made View invoice feel slow (Abdullah 2026-12-30).
  const [lines,tracking,zatca_qr_image,full]=await Promise.all([
   db.execute({sql:`SELECT description,quantity,unit_price,line_total,tax_rate_bps,tax_amount,product_id,discount FROM ${lineTable} WHERE ${isQuote?'quote':'invoice'}_id=?`,args:[doc.id]}),
   isQuote?Promise.resolve([]):db.execute({sql:`SELECT a.product_id,p.name AS product_name,a.kind,a.quantity,a.returned_quantity,s.serial_number,b.batch_code,b.expiry_date FROM stock_allocations a JOIN products p ON p.id=a.product_id LEFT JOIN stock_serials s ON s.id=a.serial_id LEFT JOIN stock_batches b ON b.id=a.batch_id WHERE a.company_id=? AND a.invoice_id=? ORDER BY a.created_at,a.rowid`,args:[req.identity.companyId,doc.id]}).then(r=>r.rows),
   doc.zatca_qr?zatcaQrDataUrl(doc.zatca_qr):Promise.resolve(null),
   isQuote?Promise.resolve(doc):invoiceSummaryAndHistory(req.identity.companyId,doc),
  ]);
  res.json({[kind]:{...full,lines:lines.rows,tracking,zatca_qr_image}});
 }catch(e){console.error('document detail failed',e);res.status(500).json({error:'Could not load this document.'})}
}
app.get('/api/quotes/:id',auth,(req,res)=>documentDetail('quote',req,res));
app.get('/api/invoices/:id',auth,(req,res)=>documentDetail('invoice',req,res));
app.post('/api/invoices/:id/payments',auth,permit('owner','admin','manager','cashier','accountant'),async(req,res)=>{
 const p=z.object({amount:z.number().positive().max(100000000),method:z.enum(['cash','card','bank','other']),reference:z.string().trim().max(120).optional(),note:z.string().trim().max(400).optional(),paymentDate:z.string().date().optional(),idempotencyKey:z.string().trim().min(8).max(120).optional()}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:'Enter a valid payment amount and method.'});
 const amount=cents(p.data.amount),scope=branchClause(req.identity);
 try{
  const q=await db.execute({sql:`SELECT i.id,i.number,i.total,i.status,${paidDerivedSql('i')} AS paid,${creditedDerivedSql('i')} AS credited FROM invoices i WHERE i.id=? AND i.company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]}),invoice=q.rows[0];
  if(!invoice)return res.status(404).json({error:'Open invoice not found.'});
  // Phase 1 money P0: no collection on a void invoice, including an
  // idempotency replay of a payment recorded before the void.
  if(invoice.status==='void')return res.status(409).json({error:`${invoice.number} is void and cannot take payments.`,code:'INVOICE_VOID'});
  if(p.data.idempotencyKey){const prior=(await db.execute({sql:'SELECT id,amount,method FROM payments WHERE company_id=? AND invoice_id=? AND (idempotency_key=? OR reference=?)',args:[req.identity.companyId,req.params.id,p.data.idempotencyKey,'idem:'+p.data.idempotencyKey]})).rows[0];
   if(prior){const sum=paymentSummaryFrom(invoice);
    return res.status(201).json({payment:{id:prior.id,amount:Number(prior.amount),method:prior.method},paid:sum.paidSoFar,pending:sum.pending,status:sum.status,balance:sum.pending,paymentSummary:sum,duplicate:true})}}
  const balanceBefore=Math.round(Number(invoice.total)-Number(invoice.paid)-Number(invoice.credited||0));
  if(balanceBefore<=0)return res.status(400).json({error:'This invoice is already fully paid.'});
  // Epsilon close-out: a payment within 2 cents of the full balance (the
  // 64.98-for-65.00 rounding case) records the exact balance and closes
  // the invoice instead of leaving 0.02 pending at "100%".
  let recordedAmount=amount,snappedToBalance=false;
  if(Math.abs(balanceBefore-amount)<=2){recordedAmount=balanceBefore;snappedToBalance=amount!==balanceBefore}
  if(recordedAmount>balanceBefore)return res.status(400).json({error:`Payment is greater than the pending balance (${(balanceBefore/100).toFixed(2)} pending).`});
  const paymentId=randomUUID(),paid=Math.round(Number(invoice.paid))+recordedAmount,balance=balanceBefore-recordedAmount,status=balance===0?'paid':'partial';
  const drawer=(await db.execute({sql:"SELECT id FROM pos_drawer_sessions WHERE company_id=? AND opened_by=? AND status='open' LIMIT 1",args:[req.identity.companyId,req.identity.sub]})).rows[0]; // Phase 5: all tenders link to the drawer for the Z report
  // Double-submit / race guard: the insert only lands while the FRESH
  // derived pending (total - payments + refunds - applied credits)
  // still covers this amount, re-checked inside the same statement.
  const batchResults=await db.batch([{sql:`INSERT INTO payments(id,company_id,invoice_id,amount,method,reference,note,payment_date,received_by,drawer_session_id,idempotency_key) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM invoices i WHERE i.id=? AND i.company_id=? AND i.status!='void' AND ${pendingDerivedSql('i')}>=?)`,args:[paymentId,req.identity.companyId,req.params.id,recordedAmount,p.data.method,p.data.reference||null,p.data.note||'',p.data.paymentDate||riyadhDate(),req.identity.sub,drawer?.id||null,p.data.idempotencyKey||null,req.params.id,req.identity.companyId,recordedAmount]},{sql:'UPDATE invoices SET paid=?,status=? WHERE id=? AND company_id=? AND EXISTS(SELECT 1 FROM payments WHERE id=?)',args:[paid,status,req.params.id,req.identity.companyId,paymentId]}],'write');
  if(!batchResults[0]?.rowsAffected){
   if(p.data.idempotencyKey){const prior=(await db.execute({sql:'SELECT id,amount,method FROM payments WHERE company_id=? AND invoice_id=? AND (idempotency_key=? OR reference=?)',args:[req.identity.companyId,req.params.id,p.data.idempotencyKey,'idem:'+p.data.idempotencyKey]})).rows[0];
    if(prior){const fresh=(await db.execute({sql:`SELECT i.total,i.status,${paidDerivedSql('i')} AS paid,${creditedDerivedSql('i')} AS credited FROM invoices i WHERE i.id=? AND i.company_id=?`,args:[req.params.id,req.identity.companyId]})).rows[0];const sum=paymentSummaryFrom(fresh);
     return res.status(201).json({payment:{id:prior.id,amount:Number(prior.amount),method:prior.method},paid:sum.paidSoFar,pending:sum.pending,status:sum.status,balance:sum.pending,paymentSummary:sum,duplicate:true})}}
   const fresh=(await db.execute({sql:`SELECT ${pendingDerivedSql('i')} AS pending FROM invoices i WHERE i.id=? AND i.company_id=?`,args:[req.params.id,req.identity.companyId]})).rows[0];
   return res.status(409).json({error:`This payment was not recorded — the pending balance changed to ${((Number(fresh?.pending||0))/100).toFixed(2)}. Refresh and enter the amount again.`,code:'BALANCE_CHANGED',pending:Number(fresh?.pending||0)});}
  await postJournal(req.identity,{description:'Customer payment received',sourceType:'invoice_payment',sourceId:paymentId,lines:[{code:'1000',debit:recordedAmount},{code:'1100',credit:recordedAmount}]});await allocatePaymentToActivePlan(req.identity.companyId,req.params.id,paymentId,recordedAmount).catch(e=>console.error('installment allocation failed',e));
  await recordActivity(req.identity,'payment_received',`Payment received for invoice ${invoice.number}; ${p.data.method}`);
  await audit(req.identity,'invoice_payment_collected','invoices',req.params.id,`${invoice.number} amount=${recordedAmount} method=${p.data.method} balance=${balance} status=${status}${snappedToBalance?' snapped-to-balance':''}`);
  const sum=paymentSummaryFrom({total:invoice.total,paid,credited:invoice.credited,status});
  res.status(201).json({payment:{id:paymentId,amount:recordedAmount,method:p.data.method,reference:p.data.reference||'',note:p.data.note||'',paymentDate:p.data.paymentDate||riyadhDate()},paid,pending:balance,status,balance,snappedToBalance,paymentSummary:sum});
 }catch(e){console.error('payment failed',e);res.status(e.status||500).json({error:e.status?e.message:'Could not record the payment.'})}
});

// Defect-fix 2026-12-29: invoice void / delete.
// Void: an unpaid invoice with no payments can be voided by invoice
// editors; once money/credit exists only manager+ (owner/admin/manager)
// may void. Stock is restocked (serials/batches back to their original
// allocations), COGS and the sale journal are reversed, any collected
// money becomes a refund payable (2000), installment plans cancel and
// reminders dismiss. Delete: manager+ only, and only a draft-equivalent
// invoice (unpaid, zero payments/credits/refunds) — anything else must
// be voided so the audit trail survives.
async function loadInvoiceForVoid(req){
 const scope=branchClause(req.identity,'i.');
 const r=await db.execute({sql:`SELECT i.*,${paidDerivedSql('i')} AS paid_derived,${creditedDerivedSql('i')} AS credited_derived,
  (SELECT COALESCE(SUM(amount),0) FROM credit_notes WHERE company_id=i.company_id AND invoice_id=i.id) AS credited_all,
  (SELECT COUNT(*) FROM payments WHERE company_id=i.company_id AND invoice_id=i.id) AS payment_count,
  (SELECT COUNT(*) FROM pos_refunds WHERE company_id=i.company_id AND invoice_id=i.id) AS refund_count,
  (SELECT COUNT(*) FROM credit_notes WHERE company_id=i.company_id AND invoice_id=i.id) AS credit_count
  FROM invoices i WHERE i.id=? AND i.company_id=?${scope.sql}`,
  args:[req.params.id,req.identity.companyId,...scope.args]});
 return r.rows[0]||null;
}
async function reverseInvoice(identity,inv,verb){
 const cid=identity.companyId;
 const total=Math.round(Number(inv.total||0)),paidNet=Math.round(Number(inv.paid_derived||0)),
  credited=Math.round(Number(inv.credited_derived||0)),pending=Math.max(0,total-paidNet-credited);
 // Restock whatever is still out (earlier credit/refund restocks excluded).
 const wh=await ensureWarehouse(cid,inv.branch_id||null);
 const lines=(await db.execute({sql:`SELECT il.product_id,SUM(il.quantity) AS qty,p.name,p.cost_price,p.tracking_mode
   FROM invoice_lines il JOIN products p ON p.id=il.product_id AND p.company_id=?
   WHERE il.invoice_id=? AND il.product_id IS NOT NULL GROUP BY il.product_id`,args:[cid,inv.id]})).rows;
 const restocked=[];let cogsBack=0;
 for(const line of lines){
  const prior=Number((await db.execute({sql:`SELECT COALESCE(SUM(quantity),0) AS q FROM stock_movements
    WHERE company_id=? AND product_id=? AND source_type IN ('credit_restock','refund_restock','invoice_void_restock','invoice_delete_restock')
    AND source_id LIKE ?`,args:[cid,line.product_id,`${inv.id}:%`]})).rows[0].q);
  const qty=Math.max(0,Number(line.qty)-prior);
  if(qty<=0)continue;
  const prod={id:line.product_id,name:line.name,cost_price:line.cost_price,tracking_mode:line.tracking_mode};
  const trackingPlan=await planRestockFromInvoice(cid,inv.id,prod,qty,{});
  const sourceType=verb==='void'?'invoice_void_restock':'invoice_delete_restock';
  await db.batch([
   {sql:`INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,reference,created_by,source_type,source_id)
     VALUES(?,?,?,?,?,?,'adjustment',?,?,?,?,?)`,
    args:[randomUUID(),cid,prod.id,wh.id,wh.branch_id,qty,`Invoice ${inv.number} ${verb==='void'?'voided':'deleted'} — stock returned`,inv.number,identity.sub,sourceType,`${inv.id}:${verb}`]},
   ...restockOps(identity,prod,wh,trackingPlan,{sourceType,sourceId:verb,invoiceId:inv.id}),
  ],'write');
  await addCostLayer(cid,prod.id,wh.id,qty,prod.cost_price,inv.number);
  cogsBack+=Math.round(Number(prod.cost_price)*qty);
  restocked.push({productId:prod.id,name:prod.name,quantity:qty,tracking:restockSummary(trackingPlan)});
 }
 if(cogsBack>0)await postJournal(identity,{description:`COGS reversal ${inv.number} (${verb})`,
  sourceType:`invoice_${verb}_cogs`,sourceId:inv.id,lines:[{code:'1200',debit:cogsBack},{code:'5000',credit:cogsBack}]});
 // Sale journal reversal for the not-yet-credited part: revenue + VAT
 // back out, receivable cleared, collected money becomes a refund
 // payable until it is handed back. Every credit note (applied or
 // issued) already reversed its revenue/VAT share, so reversible uses
 // credited_all; the part of credits that landed in refund payable
 // (issued-not-applied, or applied excess over pending) is already
 // owed back, so the void only adds the rest of the collected money.
 // The old algebra (pending clamped at 0 + full paidNet payable)
 // unbalanced and threw "Journal entry must balance" when voiding a
 // paid invoice with a credit note, leaving GL AR at -57.50.
 const creditedAll=Math.round(Number(inv.credited_all??credited));
 const issuedCredit=Math.max(0,creditedAll-credited);
 const rawPending=total-paidNet-credited;
 const excessPayable=issuedCredit+Math.max(0,-rawPending);
 const reversible=total-creditedAll;
 if(reversible>0||pending>0){
  const taxPart=total>0?Math.round(Number(inv.tax||0)*Math.max(0,reversible)/total):0;
  const jl=[];
  if(reversible-taxPart>0)jl.push({code:'4000',debit:reversible-taxPart});
  if(taxPart>0)jl.push({code:'2100',debit:taxPart});
  if(pending>0)jl.push({code:'1100',credit:pending});
  const payableDelta=paidNet-excessPayable;
  if(payableDelta>0)jl.push({code:'2000',credit:payableDelta});
  else if(payableDelta<0)jl.push({code:'2000',debit:-payableDelta});
  // Balance guard: debits-credits must net to zero by construction;
  // any legacy residue (pre-fix credit journals) goes to 2000 so the
  // void can never fail on an unbalanced reversal again.
  const net=jl.reduce((n,x)=>n+(x.debit||0)-(x.credit||0),0);
  if(net>0)jl.push({code:'2000',credit:net});
  else if(net<0)jl.push({code:'2000',debit:-net});
  if(jl.some(x=>(x.debit||x.credit)>0))await postJournal(identity,{description:`Invoice ${inv.number} ${verb==='void'?'voided':'deleted'} — sale reversal`,
   sourceType:`invoice_${verb}`,sourceId:inv.id,lines:jl.filter(x=>(x.debit||x.credit)>0)});
 }
 return {restocked,pending,paidNet,credited,total};
}
app.post('/api/invoices/:id/void',auth,permit('owner','admin','manager','accountant','sales','cashier'),async(req,res)=>{
 const p=z.object({reason:z.string().trim().max(400).optional()}).safeParse(req.body||{});
 if(!p.success)return res.status(400).json({error:'Check the void reason.'});
 try{
  const inv=await loadInvoiceForVoid(req);
  if(!inv)return res.status(404).json({error:'Invoice not found in this workspace.'});
  if(inv.status==='void')return res.status(409).json({error:`${inv.number} is already void.`});
  const hasMoney=Number(inv.payment_count)>0||Number(inv.credit_count)>0||Number(inv.refund_count)>0
   ||Math.round(Number(inv.paid_derived||0))!==0||Math.round(Number(inv.credited_derived||0))!==0;
  if(hasMoney&&!['owner','admin','manager'].includes(req.identity.role))
   return res.status(403).json({error:`${inv.number} already has payments or credits, so only a manager, admin or owner can void it. Ask a manager, or record a credit note / refund instead.`});
  const reversed=await reverseInvoice(req.identity,inv,'void');
  await db.batch([
   {sql:`UPDATE invoices SET status='void',payment_deadline=NULL WHERE id=? AND company_id=?`,args:[inv.id,req.identity.companyId]},
   {sql:`UPDATE installment_plans SET status='cancelled',cancel_reason='Invoice voided',cancelled_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND invoice_id=? AND status='active'`,args:[req.identity.companyId,inv.id]},
   {sql:`UPDATE installments SET status='cancelled' WHERE company_id=? AND invoice_id=? AND status IN ('pending','partial')`,args:[req.identity.companyId,inv.id]},
   {sql:`UPDATE invoice_payment_reminders SET status='dismissed',updated_at=CURRENT_TIMESTAMP WHERE company_id=? AND invoice_id=? AND status IN ('open','snoozed')`,args:[req.identity.companyId,inv.id]},
   {sql:`UPDATE invoice_payment_links SET revoked_at=CURRENT_TIMESTAMP WHERE company_id=? AND invoice_id=? AND revoked_at IS NULL`,args:[req.identity.companyId,inv.id]},
  ],'write');
  await recordActivity(req.identity,'invoice_voided',`Voided invoice ${inv.number}${p.data.reason?`: ${p.data.reason}`:''}`,inv.contact_id||null);
  await audit(req.identity,'invoice_voided','invoices',inv.id,
   `${inv.number} total=${reversed.total} paid=${reversed.paidNet} credited=${reversed.credited} restocked=${reversed.restocked.length} reason=${p.data.reason||''}`);
  res.json({ok:true,invoice:{id:inv.id,number:inv.number,status:'void'},restocked:reversed.restocked,
   refundPayable:reversed.paidNet});
 }catch(e){console.error('invoice void failed',e);res.status(e.status||500).json({error:e.status?e.message:'Could not void this invoice.'})}
});
app.delete('/api/invoices/:id',auth,permit('owner','admin','manager'),async(req,res)=>{
 try{
  const inv=await loadInvoiceForVoid(req);
  if(!inv)return res.status(404).json({error:'Invoice not found in this workspace.'});
  const draftLike=inv.status==='unpaid'&&Number(inv.payment_count)===0&&Number(inv.credit_count)===0
   &&Number(inv.refund_count)===0&&Math.round(Number(inv.paid_derived||0))===0&&Math.round(Number(inv.credited_derived||0))===0;
  if(!draftLike)return res.status(409).json({error:`${inv.number} cannot be deleted — only an unpaid invoice with no payments or credits (draft-equivalent) can be deleted. Void it instead so the audit trail survives.`,
   code:'INVOICE_NOT_DELETABLE',canVoid:inv.status!=='void'});
  const reversed=await reverseInvoice(req.identity,inv,'delete');
  await db.batch([
   {sql:'DELETE FROM invoice_lines WHERE invoice_id=?',args:[inv.id]},
   {sql:'DELETE FROM invoices WHERE id=? AND company_id=?',args:[inv.id,req.identity.companyId]},
  ],'write');
  await recordActivity(req.identity,'invoice_deleted',`Deleted unpaid invoice ${inv.number}`,inv.contact_id||null);
  await audit(req.identity,'invoice_deleted','invoices',inv.id,
   `${inv.number} total=${reversed.total} restocked=${reversed.restocked.length}`);
  res.json({ok:true,deleted:true,number:inv.number,restocked:reversed.restocked});
 }catch(e){console.error('invoice delete failed',e);res.status(e.status||500).json({error:e.status?e.message:'Could not delete this invoice.'})}
});

// --- POS sale recording (shared by online POS + Phase Q7 offline sync) ---
// Online: strict tender/stock validation, exactly as before.
// Offline sync (options.offline set): the sale already happened at the
// counter, so it is never rejected for stock/tracking/total drift — the
// invoice + payment are recorded, stock deducts only what is on hand,
// and every mismatch lands in pos_stock_exceptions for a manager.
const posSaleSchema=z.object({contactId:z.string().uuid().nullable().optional(),salespersonId:z.string().uuid().nullable().optional(),customerPhone:z.string().trim().max(40).optional(),updateContactPhone:z.boolean().optional(),productId:z.string().uuid().optional(),method:z.enum(['cash','card','bank','other']).default('cash'),paymentMode:z.enum(['paid','partial','unpaid']).default('paid'),paidAmount:z.number().nonnegative().max(100000000).optional(),idempotencyKey:z.string().trim().min(8).max(120).optional(),tenders:z.array(z.object({method:z.enum(['cash','card','bank','other']),amount:z.number().positive().max(100000000)})).max(10).optional(),installmentPlan:z.object({installments:z.number().int().min(2).max(60),frequency:z.enum(['weekly','monthly']).default('monthly'),firstDueDate:z.string().date()}).optional(),discount:z.number().finite().nonnegative().max(100000000).default(0),deliveryCharges:z.number().finite().nonnegative().max(100000000).default(0),terms:z.string().trim().max(2000).optional(),dueDate:z.string().date().nullable().optional(),creditLimitOverride:z.boolean().optional(),lines:z.array(lineSchema).min(1).max(100)});
async function recordPosSale(identity,data,options={}){
 const offline=options.offline||null;
 const extraExceptions=[...(options.extraStockExceptions||[])];
 let lines=data.lines;
 if(data.productId){
  const r=await db.execute({sql:'SELECT id,name,sale_price FROM products WHERE id=? AND company_id=? AND is_active=1',args:[data.productId,identity.companyId]});
  const stockProduct=r.rows[0];
  if(!stockProduct)throw Object.assign(new Error('Active product not found in this workspace.'),{status:404});
  lines=[{description:stockProduct.name,quantity:data.lines[0].quantity,unitPrice:Number(stockProduct.sale_price)/100,discount:data.lines[0].discount||0,productId:stockProduct.id,serialNumbers:data.lines[0].serialNumbers,batchAllocations:data.lines[0].batchAllocations}];
 }
 // Validate tenders against the expected total BEFORE creating anything,
 // so a bad split never leaves an invoice (or stock deduction) behind.
 const settings=await getCompanySettings(identity.companyId);
 const expected=computeDocumentTax({lines:lines.map(l=>({...l,unitPriceCents:cents(l.unitPrice),discountCents:cents(l.discount||0)})),discountCents:cents(data.discount||0),deliveryCents:cents(data.deliveryCharges||0),settings}).total;
 if(offline&&Number.isInteger(data.expectedTotalCents)&&Math.abs(data.expectedTotalCents-expected)>2){
  extraExceptions.push({kind:'total_changed',detail:`Offline receipt total was ${(data.expectedTotalCents/100).toFixed(2)}; server total at sync is ${(expected/100).toFixed(2)} (tax/price settings changed since the catalog was cached). The payment taken at the counter was recorded as-is.`});
 }
 // Phase M: Paid now / Partial / Unpaid (pay later). Customer optional.
 const mode=data.paymentMode;
 let tenders=data.tenders&&data.tenders.length?data.tenders.map(t=>({...t})):null;
 if(!tenders){
  if(mode==='unpaid')tenders=[];
  else if(mode==='partial'){const paidAmt=cents(data.paidAmount||0);tenders=paidAmt>0?[{method:data.method,amount:paidAmt/100}]:[]}
  else tenders=[{method:data.method,amount:(offline&&Number.isInteger(data.expectedTotalCents)?data.expectedTotalCents:expected)/100}];
 }
 let tenderTotal=tenders.reduce((n,t)=>n+cents(t.amount),0);
 // Epsilon close-out (2 cents): a tender a rounding hair under/over the
 // incl-VAT total settles the sale in full instead of stranding 0.02.
 if(expected>0&&mode!=='unpaid'&&Math.abs(expected-tenderTotal)<=2&&tenderTotal>0){
  const diff=expected-tenderTotal;
  if(diff!==0&&tenders.length){const idx=tenders.reduce((best,t,i)=>cents(t.amount)>cents(tenders[best].amount)?i:best,0);tenders=tenders.map((t,i)=>i===idx?{...t,amount:Math.max(0,cents(t.amount)+diff)/100}:t);tenderTotal=tenders.reduce((n,t)=>n+cents(t.amount),0)}
 }
 if(!offline){
  if(mode==='paid'&&expected>0&&tenderTotal!==expected)throw Object.assign(new Error('Split tender amounts must add up to the sale total (including VAT).'),{status:400});
  if(mode==='unpaid'&&tenderTotal>0)throw Object.assign(new Error('An unpaid sale cannot include a payment. Choose Partial if some amount was paid.'),{status:400});
  if(mode==='partial'&&expected>0&&tenderTotal<=0)throw Object.assign(new Error('Partial payment must be more than zero and less than the sale total. Choose Paid now or Unpaid otherwise.'),{status:400});
  if(tenderTotal>expected)throw Object.assign(new Error('Payment cannot be more than the sale total.'),{status:400});
 }else if(tenderTotal>expected&&expected>=0){
  // Customer paid the offline receipt total; if the server total dropped
  // (tax change), record only up to the invoice total and flag the rest
  // as money owed back — never overpay an invoice silently.
  let excess=tenderTotal-expected;
  extraExceptions.push({kind:'overpayment',detail:`Customer paid ${(tenderTotal/100).toFixed(2)} offline but the invoice total at sync is ${(expected/100).toFixed(2)}; ${(excess/100).toFixed(2)} is owed back to the customer.`});
  for(let i=tenders.length-1;i>=0&&excess>0;i--){const cut=Math.min(cents(tenders[i].amount),excess);tenders[i]={...tenders[i],amount:(cents(tenders[i].amount)-cut)/100};excess-=cut}
  tenders=tenders.filter(t=>cents(t.amount)>0);
  tenderTotal=tenders.reduce((n,t)=>n+cents(t.amount),0);
 }
 // Qiston from the counter: validate against the expected pending
 // balance BEFORE creating anything, so a bad plan never leaves a
 // sale behind without its plan (or vice versa).
 if(data.installmentPlan){
  if(mode==='paid')throw Object.assign(new Error('Installments need a Partial or Unpaid sale — a paid-in-full sale has no balance to split.'),{status:400});
  const pendingExpected=expected-tenderTotal;
  if(pendingExpected<data.installmentPlan.installments)throw Object.assign(new Error('The pending balance is too small to split into that many installments (each qist must be at least 0.01).'),{status:400});
 }
 // createDocument deducts linked-product stock exactly once (also for a
 // zero-price sale) and honours the idempotency key on double-submit.
 const invoice=await createDocument('invoice',identity,{contactId:data.contactId,salespersonId:data.salespersonId,customerPhone:data.customerPhone,updateContactPhone:data.updateContactPhone,discount:data.discount||0,deliveryCharges:data.deliveryCharges||0,terms:data.terms||'',dueDate:data.dueDate||null,creditLimitOverride:!!offline||!!data.creditLimitOverride,creditExposureCents:Math.max(0,expected-tenderTotal),source:'pos',idempotencyKey:data.idempotencyKey,lines,
  allowStockConflict:!!offline,extraStockExceptions:extraExceptions,offline});
 const total=invoice.total;
 if(invoice.duplicate){
  const cur=(await db.execute({sql:`SELECT total,status,${paidDerivedSql('invoices')} AS paid,${creditedDerivedSql('invoices')} AS credited FROM invoices WHERE id=? AND company_id=?`,args:[invoice.id,identity.companyId]})).rows[0]||invoice;
  const sum=paymentSummaryFrom(cur);
  const priorExceptions=(await db.execute({sql:'SELECT id,kind,product_id,product_name,requested_quantity,available_quantity,deducted_quantity,shortfall_quantity,detail,status FROM pos_stock_exceptions WHERE company_id=? AND invoice_id=? ORDER BY created_at',args:[identity.companyId,invoice.id]})).rows;
  let dupPlan=null;
  if(data.installmentPlan&&sum.pending>0&&createInstallmentPlan){
   try{dupPlan=(await createInstallmentPlan(identity,invoice.id,data.installmentPlan,{allowExisting:true})).plan}catch{/* plan already settled/cancelled — sale stands */}}
  return{...invoice,paid:sum.paidSoFar,pending:sum.pending,balance:sum.pending,status:sum.status,paymentSummary:sum,source:'pos',duplicate:true,stockExceptions:priorExceptions,...(dupPlan?{installmentPlan:dupPlan}:{})};
 }
 const drawer=(await db.execute({sql:"SELECT id FROM pos_drawer_sessions WHERE company_id=? AND opened_by=? AND status='open' LIMIT 1",args:[identity.companyId,identity.sub]})).rows[0];
 const paidNow=tenderTotal,balance=total-paidNow,status=total===0||balance===0?'paid':paidNow>0?'partial':'unpaid';
 if(paidNow>0){
  await db.batch([...tenders.map(t=>({sql:'INSERT INTO payments(id,company_id,invoice_id,amount,method,payment_date,received_by,drawer_session_id) VALUES(?,?,?,?,?,?,?,?)',args:[randomUUID(),identity.companyId,invoice.id,cents(t.amount),t.method,riyadhDate(),identity.sub,drawer?.id||null]})),{sql:'UPDATE invoices SET paid=?,status=? WHERE id=? AND company_id=?',args:[paidNow,status,invoice.id,identity.companyId]}],'write');
  await postJournal(identity,{description:offline?`Point of sale receipt (offline ${offline.provisionalNumber})`:'Point of sale receipt',sourceType:'pos_payment',sourceId:invoice.id,lines:[{code:'1000',debit:paidNow},{code:'1100',credit:paidNow}]});
 }else if(total===0){
  await db.execute({sql:'UPDATE invoices SET paid=0,status=\'paid\' WHERE id=? AND company_id=?',args:[invoice.id,identity.companyId]});
 }
 await recordActivity(identity,'pos_sale',`Counter sale ${invoice.number}${offline?` (offline ${offline.provisionalNumber}, synced)`:''}${status==='paid'?'':` (${status}, balance ${(balance/100).toFixed(2)})`}`,data.contactId||null);
 if(status!=='paid')await audit(identity,'pos_unpaid_sale','invoices',invoice.id,`${invoice.number} mode=${mode} total=${total} paid=${paidNow} balance=${balance} deadline=${invoice.paymentDeadline||''}`);
 if(offline)await audit(identity,'pos_offline_sync','invoices',invoice.id,`${offline.provisionalNumber} -> ${invoice.number} soldAt=${offline.soldAt||''} exceptions=${(invoice.stockExceptions||[]).length}`);
 const saleContactName=data.contactId?((await db.execute({sql:'SELECT name FROM contacts WHERE id=? AND company_id=?',args:[data.contactId,identity.companyId]})).rows[0]?.name||'Walk-in customer'):'Walk-in customer';
 let installmentPlan=null;
 if(data.installmentPlan&&balance>0){
  if(!createInstallmentPlan)throw Object.assign(new Error('Installment plans are unavailable right now; the sale was recorded without a plan.'),{status:503});
  installmentPlan=(await createInstallmentPlan(identity,invoice.id,data.installmentPlan,{allowExisting:true})).plan;
 }
 return{...invoice,contact_name:saleContactName,paid:paidNow,pending:balance,balance,status,paymentSummary:paymentSummaryFrom({total,paid:paidNow,credited:0,status}),paymentMode:mode,source:'pos',...(installmentPlan?{installmentPlan}:{})};
}
app.post('/api/pos/sales',auth,permit('owner','admin','manager','cashier'),async(req,res)=>{
 const p=posSaleSchema.safeParse(req.body);
 if(!p.success)return res.status(400).json({error:p.error.issues[0]?.message||'Check sale details.'});
 try{res.status(201).json({sale:await recordPosSale(req.identity,p.data)})}
 catch(e){console.error('POS sale failed',e);res.status(e.status||500).json({error:e.status?e.message:'Could not complete this sale.',...(e.code?{code:e.code,credit:e.credit||null}:{})})}
});

// --- Phase Q7: offline POS catalog + sync + stock exceptions ---
// Catalog snapshot the PWA caches on the device (products+prices+stock,
// contacts, in-stock serials, batches, tax settings) so the counter can
// keep selling with no connection. Company+branch scoped like every
// other list; prices are the snapshot the offline receipt is priced at.
app.get('/api/pos/catalog',auth,permit('owner','admin','manager','cashier','sales','accountant'),async(req,res)=>{
 try{
  const scope=branchClause(req.identity,'w.'),cid=req.identity.companyId;
  const [products,contacts,serials,batches,settings]=await Promise.all([
   db.execute({sql:`SELECT p.id,p.sku,p.barcode,p.name,p.category,p.unit,p.sale_price,p.tracking_mode,COALESCE((SELECT SUM(sm.quantity) FROM stock_movements sm JOIN warehouses w ON w.id=sm.warehouse_id WHERE sm.company_id=p.company_id AND sm.product_id=p.id${scope.sql}),0) AS on_hand FROM products p WHERE p.company_id=? AND p.is_active=1 ORDER BY p.name LIMIT 1000`,args:[...scope.args,cid]}),
   db.execute({sql:`SELECT c.id,c.name,c.phone,c.organization FROM contacts c WHERE c.company_id=?${branchClause(req.identity,'c.').sql} ORDER BY c.name LIMIT 500`,args:[cid,...branchClause(req.identity,'c.').args]}),
   db.execute({sql:`SELECT s.id,s.product_id,s.serial_number,s.warehouse_id FROM stock_serials s JOIN warehouses w ON w.id=s.warehouse_id WHERE s.company_id=? AND s.status='in_stock'${scope.sql} ORDER BY s.created_at LIMIT 2000`,args:[cid,...scope.args]}),
   db.execute({sql:`SELECT b.id,b.product_id,b.batch_code,b.expiry_date,b.quantity_remaining,b.warehouse_id FROM stock_batches b JOIN warehouses w ON w.id=b.warehouse_id WHERE b.company_id=? AND b.quantity_remaining>0${scope.sql} ORDER BY b.expiry_date LIMIT 2000`,args:[cid,...scope.args]}),
   getCompanySettings(cid),
  ]);
  res.json({catalog:{cachedAt:new Date().toISOString(),products:products.rows,contacts:contacts.rows,serials:serials.rows,batches:batches.rows,
   settings:{displayName:settings.displayName,currencyCode:settings.currencyCode,currencySymbol:settings.currencySymbol,zatcaEnabled:settings.zatcaEnabled,zatcaRateBps:settings.zatcaRateBps,pricesIncludeVat:settings.pricesIncludeVat,taxRateBps:settings.taxRateBps,taxLabel:settings.taxLabel}}});
 }catch(e){console.error('POS catalog failed',e);res.status(500).json({error:'Could not load the POS catalog.'})}
});

const offlineSaleSchema=posSaleSchema.extend({
 idempotencyKey:z.string().trim().min(8).max(120),
 provisionalNumber:z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9-]{2,39}$/,'Provisional number looks invalid.'),
 soldAt:z.string().trim().max(40).optional(),
 deviceId:z.string().trim().max(80).optional(),
 expectedTotalCents:z.number().int().nonnegative().max(10000000000).optional(),
 catalogCachedAt:z.string().trim().max(40).optional(),
}).omit({productId:true});
async function syncOneOfflineSale(identity,raw){
 const p=offlineSaleSchema.safeParse(raw);
 if(!p.success)throw Object.assign(new Error(p.error.issues[0]?.message||'Offline sale payload is invalid.'),{status:400});
 const d=p.data,extraExceptions=[];
 // Tenant isolation at sync: anything that is not this company's record
 // (stale cache from another workspace, deleted contact/product) is
 // unlinked and flagged — never linked across companies, never lost.
 let contactId=d.contactId||null;
 if(contactId&&!await contactBelongs(identity.companyId,contactId,identity)){
  extraExceptions.push({kind:'contact_missing',detail:'The customer on this offline sale was not found in this workspace at sync; the sale was recorded as a walk-in.'});
  contactId=null;
 }
 let salespersonId=d.salespersonId||null;
 if(salespersonId&&salespersonId!==identity.sub){
  const member=(await db.execute({sql:'SELECT user_id FROM memberships WHERE company_id=? AND user_id=? AND is_active=1',args:[identity.companyId,salespersonId]})).rows[0];
  if(!member||!['owner','admin','manager'].includes(identity.role))salespersonId=null;
 }
 const lines=[];
 for(const l of d.lines){
  let productId=l.productId||null;
  if(productId){
   const prod=(await db.execute({sql:'SELECT id,name,sale_price,is_active FROM products WHERE id=? AND company_id=?',args:[productId,identity.companyId]})).rows[0];
   if(!prod){
    extraExceptions.push({kind:'product_missing',productName:l.description,requestedQuantity:l.quantity,shortfallQuantity:l.quantity,detail:`"${l.description}" was not found in this workspace at sync; the line was recorded at its offline price with no stock deduction.`});
    productId=null;
   }else if(Number(prod.sale_price)!==cents(l.unitPrice)){
    extraExceptions.push({kind:'price_changed',productId:prod.id,productName:prod.name,requestedQuantity:l.quantity,detail:`${prod.name} was sold offline at ${(cents(l.unitPrice)/100).toFixed(2)} (cached catalog price); the current catalog price is ${(Number(prod.sale_price)/100).toFixed(2)}. The offline price was honoured.`});
   }
  }
  lines.push({...l,productId});
 }
 const offline={provisionalNumber:d.provisionalNumber,soldAt:d.soldAt||null,deviceId:d.deviceId||''};
 const saleData={...d,contactId,salespersonId,lines};
 let sale;
 try{
  sale=await recordPosSale(identity,saleData,{offline,extraStockExceptions:extraExceptions});
 }catch(e){
  // Concurrent duplicate sync: the unique idempotency index fired.
  // Re-run once — the prior-invoice path returns the same invoice.
  if(/unique|constraint/i.test(e.message||''))sale=await recordPosSale(identity,saleData,{offline,extraStockExceptions:extraExceptions});
  else throw e;
 }
 const exceptions=sale.stockExceptions||[];
 if(exceptions.length&&!sale.duplicate){
  await notifyRoles(identity.companyId,['owner','admin','manager'],{kind:'pos_stock_exception',
   title:`Offline sale ${sale.number} needs a stock check`,
   body:`${exceptions.length} exception(s) from offline receipt ${d.provisionalNumber}: ${exceptions.map(x=>x.kind.replaceAll('_',' ')).join(', ')}. The sale and payment are recorded; stock was deducted only where available.`,
   linkView:'Point of sale',branchId:identity.branchId||null,dedupeKey:`offline-stock:${sale.id}`}).catch(()=>{});
 }
 return{idempotencyKey:d.idempotencyKey,provisionalNumber:d.provisionalNumber,status:'synced',duplicate:!!sale.duplicate,
  invoice:{id:sale.id,number:sale.number,total:sale.total,tax:sale.tax,discount:sale.discount||0,deliveryCharges:sale.deliveryCharges||0,terms:sale.terms||'',paid:sale.paid,pending:sale.pending,balance:sale.balance,status:sale.status,contact_name:sale.contact_name||'Walk-in customer',...(sale.installmentPlan?{installmentPlan:{id:sale.installmentPlan.id,number:sale.installmentPlan.number,installmentCount:sale.installmentPlan.installmentCount,frequency:sale.installmentPlan.frequency,firstDueDate:sale.installmentPlan.firstDueDate}}:{})},
  stockExceptions:exceptions.map(x=>({kind:x.kind,productName:x.productName||x.product_name||'',detail:x.detail,requestedQuantity:x.requestedQuantity??x.requested_quantity,availableQuantity:x.availableQuantity??x.available_quantity,deductedQuantity:x.deductedQuantity??x.deducted_quantity,shortfallQuantity:x.shortfallQuantity??x.shortfall_quantity}))};
}
app.post('/api/pos/offline-sync',auth,permit('owner','admin','manager','cashier'),async(req,res)=>{
 const p=z.object({sales:z.array(z.unknown()).min(1).max(50)}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:'Send { sales: [...] } with 1–50 queued offline sales.'});
 const results=[];
 for(const raw of p.data.sales){
  try{results.push(await syncOneOfflineSale(req.identity,raw))}
  catch(e){
   results.push({idempotencyKey:typeof raw?.idempotencyKey==='string'?raw.idempotencyKey:'',provisionalNumber:typeof raw?.provisionalNumber==='string'?raw.provisionalNumber:'',
    status:'failed',error:e.status?e.message:'Could not sync this sale. It stays queued on the device.'});
  }
 }
 res.json({results,synced:results.filter(r=>r.status==='synced').length,failed:results.filter(r=>r.status==='failed').length});
});
app.get('/api/pos/offline-exceptions',auth,permit('owner','admin','manager','cashier','accountant'),async(req,res)=>{
 const scope=branchClause(req.identity,'x.');
 const status=req.query.status==='resolved'?'resolved':'open';
 const r=await db.execute({sql:`SELECT x.*,i.number AS invoice_number FROM pos_stock_exceptions x JOIN invoices i ON i.id=x.invoice_id WHERE x.company_id=? AND x.status=?${scope.sql} ORDER BY x.created_at DESC LIMIT 200`,args:[req.identity.companyId,status,...scope.args]});
 res.json({exceptions:r.rows});
});
app.patch('/api/pos/offline-exceptions/:id/resolve',auth,permit('owner','admin','manager'),async(req,res)=>{
 const scope=branchClause(req.identity);
 const r=await db.execute({sql:`UPDATE pos_stock_exceptions SET status='resolved',resolved_by=?,resolved_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='open'${scope.sql}`,args:[req.identity.sub,req.params.id,req.identity.companyId,...scope.args]});
 if(!r.rowsAffected)return res.status(404).json({error:'Open stock exception not found in this workspace.'});
 await audit(req.identity,'pos_stock_exception_resolved','pos_stock_exceptions',req.params.id,'');
 res.json({ok:true});
});

async function ensureWarehouse(companyId,branchId=null){
 const found=await db.execute({sql:'SELECT id,name,branch_id FROM warehouses WHERE company_id=? AND branch_id IS ? AND is_active=1 ORDER BY created_at LIMIT 1',args:[companyId,branchId]});
 if(found.rows[0])return found.rows[0];
 const warehouse={id:randomUUID(),name:branchId?`Branch stock · ${branchId.slice(0,8)}`:'Main warehouse',branch_id:branchId};
 try{await db.execute({sql:'INSERT INTO warehouses(id,company_id,branch_id,name) VALUES(?,?,?,?)',args:[warehouse.id,companyId,branchId,warehouse.name]});return warehouse}catch(e){const raced=await db.execute({sql:'SELECT id,name,branch_id FROM warehouses WHERE company_id=? AND branch_id IS ? AND is_active=1 ORDER BY created_at LIMIT 1',args:[companyId,branchId]});if(raced.rows[0])return raced.rows[0];throw e}
}
async function inventoryWarehouse(identity,id){
 if(id){const scope=branchClause(identity);const r=await db.execute({sql:`SELECT id,name,branch_id FROM warehouses WHERE id=? AND company_id=? AND is_active=1${scope.sql}`,args:[id,identity.companyId,...scope.args]});return r.rows[0]||null}
 return ensureWarehouse(identity.companyId,identity.branchId||null);
}
const productSchema=z.object({name:z.string().trim().min(2).max(160),sku:z.string().trim().max(80).optional(),barcode:z.string().trim().max(120).refine(v=>!/^\d{13}$/.test(v)||isValidEan13(v),'That 13-digit barcode has an invalid EAN-13 check digit.').optional(),category:z.string().trim().max(100).optional(),packSize:z.string().trim().max(120).optional(),specification:z.string().trim().max(1000).optional(),unit:z.string().trim().min(1).max(24).default('each'),costPrice:z.number().finite().nonnegative().max(100000000).default(0),salePrice:z.number().finite().nonnegative().max(100000000).default(0),reorderPoint:z.number().finite().nonnegative().max(100000000).default(0),openingQuantity:z.number().finite().nonnegative().max(100000000).default(0),trackingMode:z.enum(['none','serial','batch']).default('none'),generateBarcode:z.boolean().optional(),serialNumbers:serialNumbersSchema,batchCode:z.string().trim().min(1).max(80).optional(),expiryDate:z.string().date().optional()});
app.get('/api/inventory/warehouses',auth,async(req,res)=>{try{await ensureWarehouse(req.identity.companyId,req.identity.branchId||null);const scope=branchClause(req.identity);const r=await db.execute({sql:`SELECT id,name,branch_id FROM warehouses WHERE company_id=? AND is_active=1${scope.sql} ORDER BY name`,args:[req.identity.companyId,...scope.args]});res.json({warehouses:r.rows})}catch(e){console.error('warehouse list failed',e);res.status(500).json({error:'Could not load warehouses.'})}});
app.post('/api/inventory/warehouses',auth,permit('owner','admin','manager'),async(req,res)=>{const p=z.object({name:z.string().trim().min(2).max(120),branchId:z.string().uuid().nullable().optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter a valid warehouse name.'});const branchId=p.data.branchId||null;if(!['owner','admin'].includes(req.identity.role)&&branchId!==(req.identity.branchId||null))return res.status(403).json({error:'You can only add a warehouse to your assigned branch.'});if(branchId){const b=await db.execute({sql:'SELECT id FROM branches WHERE id=? AND company_id=?',args:[branchId,req.identity.companyId]});if(!b.rows.length)return res.status(400).json({error:'Choose a branch in this workspace.'})}const warehouse={id:randomUUID(),name:p.data.name,branchId};try{await db.execute({sql:'INSERT INTO warehouses(id,company_id,branch_id,name) VALUES(?,?,?,?)',args:[warehouse.id,req.identity.companyId,branchId,warehouse.name]});res.status(201).json({warehouse})}catch(e){res.status(409).json({error:'A warehouse with this name already exists.'})}});

// Barcode generation: internal-use EAN-13 (prefix 200 + company sequence
// + check digit). The per-company sequence row is incremented atomically
// (upsert ... RETURNING) so concurrent Generate clicks never hand out the
// same code; candidates already present as a manual barcode are skipped
// (retry), and products.barcode UNIQUE(company_id,barcode) is the final
// guard. Sequences are never reused, even if a product is deleted.
async function allocateBarcode(companyId){
 for(let attempt=0;attempt<50;attempt++){
  const existing=await db.execute({sql:"SELECT barcode FROM products WHERE company_id=? AND barcode LIKE '200%'",args:[companyId]});
  const topExisting=existing.rows.reduce((top,r)=>Math.max(top,internalBarcodeSequence(r.barcode)||0),0);
  const r=await db.execute({sql:`INSERT INTO barcode_sequences(company_id,last_sequence) VALUES(?,?)
   ON CONFLICT(company_id) DO UPDATE SET last_sequence=MAX(last_sequence+1,excluded.last_sequence),updated_at=CURRENT_TIMESTAMP
   RETURNING last_sequence`,args:[companyId,topExisting+1]});
  const code=internalBarcode(Number(r.rows[0].last_sequence));
  const clash=await db.execute({sql:'SELECT id FROM products WHERE company_id=? AND barcode=? LIMIT 1',args:[companyId,code]});
  if(!clash.rows.length)return code;
 }
 throw Object.assign(new Error('Could not generate a unique barcode. Try again.'),{status:409});
}
app.post('/api/inventory/barcode/generate',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{
 try{res.json({barcode:await allocateBarcode(req.identity.companyId)})}
 catch(e){console.error('barcode generate failed',e);res.status(e.status||500).json({error:e.status?e.message:'Could not generate a barcode.'})}
});
app.get('/api/inventory/products',auth,async(req,res)=>{const scope=branchClause(req.identity,'w.'),pg=pageParams(req),search=pg.q?` AND (p.name LIKE ? ESCAPE '\\' OR p.sku LIKE ? ESCAPE '\\' OR p.barcode LIKE ? ESCAPE '\\' OR p.category LIKE ? ESCAPE '\\')`:'';const args=[...scope.args,...scope.args,...scope.args,...scope.args,...scope.args,req.identity.companyId,...(pg.q?[pg.like,pg.like,pg.like,pg.like]:[]),pg.limit,pg.offset];try{const r=await db.execute({sql:`SELECT p.id,p.sku,p.barcode,p.name,p.category,p.pack_size,p.specification,p.unit,p.cost_price,p.sale_price,p.reorder_point,p.is_active,p.created_at,p.tracking_mode,COALESCE((SELECT SUM(sm.quantity) FROM stock_movements sm JOIN warehouses w ON w.id=sm.warehouse_id WHERE sm.company_id=p.company_id AND sm.product_id=p.id${scope.sql}),0) AS on_hand,(SELECT MIN(b.expiry_date) FROM stock_batches b JOIN warehouses w ON w.id=b.warehouse_id WHERE b.company_id=p.company_id AND b.product_id=p.id AND b.quantity_remaining>0${scope.sql}) AS nearest_expiry,COALESCE((SELECT SUM(b.quantity_remaining) FROM stock_batches b JOIN warehouses w ON w.id=b.warehouse_id WHERE b.company_id=p.company_id AND b.product_id=p.id AND b.quantity_remaining>0 AND b.expiry_date<date('now')${scope.sql}),0) AS expired_quantity,COALESCE((SELECT SUM(b.quantity_remaining) FROM stock_batches b JOIN warehouses w ON w.id=b.warehouse_id WHERE b.company_id=p.company_id AND b.product_id=p.id AND b.quantity_remaining>0 AND b.expiry_date>=date('now') AND b.expiry_date<=date('now','+30 days')${scope.sql}),0) AS expiring_30_quantity,(SELECT COUNT(*) FROM stock_serials sn JOIN warehouses w ON w.id=sn.warehouse_id WHERE sn.company_id=p.company_id AND sn.product_id=p.id AND sn.status='in_stock'${scope.sql}) AS serials_in_stock FROM products p WHERE p.company_id=? AND p.is_active=1${search} ORDER BY p.name LIMIT ? OFFSET ?`,args});res.json({products:r.rows,limit:pg.limit,offset:pg.offset})}catch(e){console.error('inventory list failed',e);res.status(500).json({error:'Could not load the product catalog.'})}});
app.post('/api/inventory/products',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{const p=productSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:p.error.issues[0]?.message||'Check the product details.'});const d=p.data,id=randomUUID(),warehouse=await ensureWarehouse(req.identity.companyId,req.identity.branchId||null);try{if(!d.barcode&&d.generateBarcode)d.barcode=await allocateBarcode(req.identity.companyId);const productRow={id,name:d.name,tracking_mode:d.trackingMode};let openingPlan=null;if(d.openingQuantity>0)openingPlan=await planReceiveTracking(req.identity.companyId,productRow,d.openingQuantity,{serialNumbers:d.serialNumbers,batchCode:d.batchCode,expiryDate:d.expiryDate});else if(d.serialNumbers||d.batchCode||d.expiryDate)throw Object.assign(new Error('Enter an opening quantity to record serial numbers or a batch for it.'),{status:400});const ops=[{sql:'INSERT INTO products(id,company_id,sku,barcode,name,category,pack_size,specification,unit,cost_price,sale_price,reorder_point,tracking_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',args:[id,req.identity.companyId,d.sku||null,d.barcode||null,d.name,d.category||'',d.packSize||'',d.specification||'',d.unit, cents(d.costPrice),cents(d.salePrice),d.reorderPoint,d.trackingMode]}];if(d.openingQuantity>0){ops.push({sql:'INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,created_by) VALUES(?,?,?,?,?,?,\'opening\',?,?)',args:[randomUUID(),req.identity.companyId,id,warehouse.id,warehouse.branch_id,d.openingQuantity,'Opening stock',req.identity.sub]});ops.push(...receiveTrackingOps(req.identity,productRow,warehouse,d.openingQuantity,openingPlan))}await db.batch(ops,'write');if(d.openingQuantity>0){await addCostLayer(req.identity.companyId,id,warehouse.id,d.openingQuantity,cents(d.costPrice),'opening');const openingValue=Math.round(d.openingQuantity*cents(d.costPrice));if(openingValue>0)await postJournal(req.identity,{description:`Opening stock ${d.name}`,sourceType:'opening_stock',sourceId:id,lines:[{code:'1200',debit:openingValue},{code:'3000',credit:openingValue}]})}await recordActivity(req.identity,'product_created',`Added product ${d.name}`);res.status(201).json({product:{id,...d,tracking_mode:d.trackingMode,on_hand:d.openingQuantity,tracking:receiveSummary(openingPlan,d.openingQuantity)}})}catch(e){console.error('product creation failed',e);res.status(e.status||409).json({error:e.status?e.message:'Could not save this product. Check that its SKU and barcode are unique in this workspace.'})}});

// Defect-fix 2026-12-29: edit / delete / archive a catalog product.
// Delete is blocked while stock is on hand or any sales/purchase/BOM
// history references the product — archive (deactivate) instead, which
// hides it from catalog/POS/storefront but keeps every record.
app.patch('/api/inventory/products/:id',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{
 const p=productSchema.partial().omit({openingQuantity:true,serialNumbers:true,batchCode:true,expiryDate:true,trackingMode:true,generateBarcode:true}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:p.error.issues[0]?.message||'Check the product details.'});
 const existing=(await db.execute({sql:'SELECT id,name FROM products WHERE id=? AND company_id=?',args:[req.params.id,req.identity.companyId]})).rows[0];
 if(!existing)return res.status(404).json({error:'Product not found in this workspace.'});
 const d=p.data,fields={name:d.name,sku:d.sku||null,barcode:d.barcode||null,category:d.category,pack_size:d.packSize,specification:d.specification,unit:d.unit,
  cost_price:d.costPrice===undefined?undefined:cents(d.costPrice),sale_price:d.salePrice===undefined?undefined:cents(d.salePrice),reorder_point:d.reorderPoint};
 const keyOf={pack_size:'packSize',cost_price:'costPrice',sale_price:'salePrice',reorder_point:'reorderPoint'};
 const updates=Object.entries(fields).filter(([k,v])=>v!==undefined&&Object.hasOwn(d,keyOf[k]||k));
 if(!updates.length)return res.json({ok:true});
 try{
  await db.execute({sql:`UPDATE products SET ${updates.map(([k])=>`${k}=?`).join(',')},updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?`,
   args:[...updates.map(([,v])=>v),req.params.id,req.identity.companyId]});
 }catch(e){return res.status(409).json({error:'Could not save this product. Check that its SKU and barcode are unique in this workspace.'})}
 await recordActivity(req.identity,'product_updated',`Updated product ${d.name||existing.name}`);
 await audit(req.identity,'product_updated','products',req.params.id,updates.map(([k])=>k).join(','));
 const row=(await db.execute({sql:'SELECT id,sku,barcode,name,category,pack_size,specification,unit,cost_price,sale_price,reorder_point,is_active,tracking_mode FROM products WHERE id=?',args:[req.params.id]})).rows[0];
 res.json({ok:true,product:row});
});
async function productDeleteGuard(companyId,id){
 const q=async(sql,args=[companyId,id])=>Number((await db.execute({sql,args})).rows[0]?.n||0);
 const onHand=Number((await db.execute({sql:'SELECT COALESCE(SUM(quantity),0) AS n FROM stock_movements WHERE company_id=? AND product_id=?',args:[companyId,id]})).rows[0].n);
 const sales=await q(`SELECT COUNT(*) AS n FROM invoice_lines l JOIN invoices i ON i.id=l.invoice_id WHERE i.company_id=? AND l.product_id=?`);
 const history=await q(`SELECT (SELECT COUNT(*) FROM purchase_order_lines l JOIN purchase_orders o ON o.id=l.purchase_order_id WHERE o.company_id=? AND l.product_id=?)
  +(SELECT COUNT(*) FROM supplier_bill_lines l JOIN supplier_bills b ON b.id=l.supplier_bill_id WHERE b.company_id=? AND l.product_id=?)
  +(SELECT COUNT(*) FROM bills_of_materials WHERE company_id=? AND product_id=?)
  +(SELECT COUNT(*) FROM bom_components c JOIN bills_of_materials b ON b.id=c.bom_id WHERE b.company_id=? AND c.product_id=?)
  +(SELECT COUNT(*) FROM work_orders WHERE company_id=? AND product_id=?)
  +(SELECT COUNT(*) FROM stock_reservations WHERE company_id=? AND product_id=? AND status='active') AS n`,
  [companyId,id,companyId,id,companyId,id,companyId,id,companyId,id,companyId,id]);
 return {onHand,sales,history};
}
app.post('/api/inventory/products/:id/deactivate',auth,permit('owner','admin','manager'),async(req,res)=>{
 const r=await db.execute({sql:'UPDATE products SET is_active=0,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?',args:[req.params.id,req.identity.companyId]});
 if(!r.rowsAffected)return res.status(404).json({error:'Product not found in this workspace.'});
 await recordActivity(req.identity,'product_archived','A product was archived (deactivated)');
 await audit(req.identity,'product_deactivated','products',req.params.id,'archived');
 res.json({ok:true,deactivated:true});
});
app.delete('/api/inventory/products/:id',auth,permit('owner','admin','manager'),async(req,res)=>{
 const existing=(await db.execute({sql:'SELECT id,name FROM products WHERE id=? AND company_id=?',args:[req.params.id,req.identity.companyId]})).rows[0];
 if(!existing)return res.status(404).json({error:'Product not found in this workspace.'});
 const guard=await productDeleteGuard(req.identity.companyId,req.params.id);
 if(guard.onHand>0||guard.sales>0||guard.history>0){
  return res.status(409).json({error:`"${existing.name}" cannot be deleted: ${guard.onHand>0?`${guard.onHand} unit(s) still on hand. `:''}${guard.sales>0?`It has sales history (${guard.sales} invoice line(s)). `:''}${guard.history>0?'It is referenced by purchasing/manufacturing/reservation records. ':''}Archive it instead — it disappears from the catalog and POS but its history stays.`,
   code:'PRODUCT_HAS_HISTORY',canDeactivate:true,...guard});
 }
 const cid=req.identity.companyId,id=req.params.id;
 await db.batch([
  {sql:'DELETE FROM storefront_products WHERE company_id=? AND product_id=?',args:[cid,id]},
  {sql:'DELETE FROM stock_allocations WHERE company_id=? AND product_id=?',args:[cid,id]},
  {sql:'DELETE FROM stock_serials WHERE company_id=? AND product_id=?',args:[cid,id]},
  {sql:'DELETE FROM stock_batches WHERE company_id=? AND product_id=?',args:[cid,id]},
  {sql:'DELETE FROM cost_layers WHERE company_id=? AND product_id=?',args:[cid,id]},
  {sql:'DELETE FROM stock_movements WHERE company_id=? AND product_id=?',args:[cid,id]},
  {sql:'UPDATE quote_lines SET product_id=NULL WHERE product_id=?',args:[id]},
  {sql:'DELETE FROM products WHERE id=? AND company_id=?',args:[id,cid]},
 ],'write');
 await recordActivity(req.identity,'product_deleted',`Deleted product ${existing.name}`);
 await audit(req.identity,'product_deleted','products',id,existing.name);
 res.json({ok:true,deleted:true});
});

app.get('/api/inventory/movements',auth,async(req,res)=>{const scope=branchClause(req.identity,'w.');try{const r=await db.execute({sql:`SELECT sm.id,sm.product_id,sm.warehouse_id,sm.quantity,sm.kind,sm.note,sm.reference,sm.created_at,p.name AS product_name,p.sku,w.name AS warehouse_name,u.name AS user_name FROM stock_movements sm JOIN products p ON p.id=sm.product_id AND p.company_id=sm.company_id JOIN warehouses w ON w.id=sm.warehouse_id AND w.company_id=sm.company_id LEFT JOIN users u ON u.id=sm.created_by WHERE sm.company_id=?${scope.sql} ORDER BY sm.created_at DESC LIMIT 200`,args:[req.identity.companyId,...scope.args]});res.json({movements:r.rows})}catch(e){console.error('stock history failed',e);res.status(500).json({error:'Could not load stock history.'})}});
app.post('/api/inventory/movements',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{
 // Fix 2026-12-29: the old schema chained .refine() before .max(), which
 // throws in zod and crashed every adjustment request. Two modes now:
 // quantity = signed change (legacy), setToQuantity = new on-hand count
 // (what the Adjust dialog sends, so "60" means 60 left, not +60).
 const p=z.object({productId:z.string().uuid(),warehouseId:z.string().uuid().optional(),
  quantity:z.number().finite().min(-100000000).max(100000000).refine(x=>x!==0,'Quantity cannot be zero.').optional(),
  setToQuantity:z.number().finite().min(0).max(100000000).optional(),
  idempotencyKey:z.string().trim().min(8).max(120).optional(),
  serialNumbers:serialNumbersSchema,batchCode:z.string().trim().min(1).max(80).optional(),
  expiryDate:z.string().date().optional(),batchAllocations:batchAllocationsSchema,
  note:z.string().trim().min(2).max(400).optional()})
  .refine(d=>(d.quantity===undefined)!==(d.setToQuantity===undefined),'Enter either a quantity change or the new on-hand quantity.')
  .safeParse(req.body);
 if(!p.success)return res.status(400).json({error:p.error.issues[0]?.message||'Enter a stock adjustment.'});
 try{
  const warehouse=await inventoryWarehouse(req.identity,p.data.warehouseId);
  if(!warehouse)return res.status(400).json({error:'Choose a warehouse available to your branch.'});
  const prod=(await db.execute({sql:'SELECT id,name,unit,cost_price,tracking_mode FROM products WHERE id=? AND company_id=? AND is_active=1',args:[p.data.productId,req.identity.companyId]})).rows[0];
  if(!prod)return res.status(404).json({error:'Product not found in this workspace.'});
  if(p.data.idempotencyKey){
   const prior=await db.execute({sql:`SELECT id,quantity FROM stock_movements WHERE company_id=? AND source_type='adjustment' AND source_id=? AND product_id=?`,args:[req.identity.companyId,p.data.idempotencyKey,prod.id]});
   if(prior.rows[0]){
    const now=Number((await db.execute({sql:'SELECT COALESCE(SUM(quantity),0) AS q FROM stock_movements WHERE company_id=? AND product_id=? AND warehouse_id=?',args:[req.identity.companyId,prod.id,warehouse.id]})).rows[0].q);
    return res.status(201).json({movement:{id:prior.rows[0].id,productId:prod.id,warehouseId:warehouse.id,quantity:Number(prior.rows[0].quantity),kind:'adjustment',duplicate:true},onHand:now});
   }
  }
  const current=Number((await db.execute({sql:'SELECT COALESCE(SUM(quantity),0) AS q FROM stock_movements WHERE company_id=? AND product_id=? AND warehouse_id=?',args:[req.identity.companyId,prod.id,warehouse.id]})).rows[0].q);
  const delta=p.data.setToQuantity!==undefined?p.data.setToQuantity-current:p.data.quantity;
  if(delta===0)return res.status(200).json({movement:null,onHand:current,unchanged:true,message:`${prod.name} is already ${current} ${prod.unit||'each'} in ${warehouse.name}.`});
  if(current+delta<-1e-9)return res.status(400).json({error:`Adjustment would make stock negative: ${current} on hand in ${warehouse.name}.`});
  // Phase Q2: restocking a tracked product records its serials/batch;
  // reducing it consumes serials (named, or oldest first) / batches FEFO
  // (expired first, so write-offs clear expired stock).
  const trackingPlan=delta>0
   ? await planReceiveTracking(req.identity.companyId,prod,delta,{serialNumbers:p.data.serialNumbers,batchCode:p.data.batchCode,expiryDate:p.data.expiryDate})
   : await planConsumption(req.identity.companyId,warehouse,prod,-delta,{serialNumbers:p.data.serialNumbers,batchAllocations:p.data.batchAllocations},{purpose:'adjustment'});
  const id=randomUUID();
  const movementOp={sql:`INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,created_by,source_type,source_id) SELECT ?,p.company_id,p.id,?,?,?,'adjustment',?,?,?,? FROM products p WHERE p.id=? AND p.company_id=? AND (? > 0 OR COALESCE((SELECT SUM(sm.quantity) FROM stock_movements sm WHERE sm.company_id=p.company_id AND sm.product_id=p.id AND sm.warehouse_id=?),0)+? >= 0)`,
   args:[id,warehouse.id,warehouse.branch_id,delta,p.data.note||'Stock count adjustment',req.identity.sub,p.data.idempotencyKey?'adjustment':null,p.data.idempotencyKey||null,prod.id,req.identity.companyId,delta,warehouse.id,delta]};
  const trackingOps=delta>0?receiveTrackingOps(req.identity,prod,warehouse,delta,trackingPlan)
   :consumptionOps(req.identity,prod,warehouse,trackingPlan,{kind:'adjustment_out',sourceType:'adjustment',sourceId:p.data.idempotencyKey||id});
  const batchResults=await db.batch([movementOp,...trackingOps],'write');
  if(!batchResults[0].rowsAffected)return res.status(400).json({error:'Product not found or adjustment would make stock negative.'});
  // Phase 1 money P0: adjustments journal at the same value the stock
  // report uses (layer cost in, FIFO cost out) or GL and stock drift.
  if(delta>0){await addCostLayer(req.identity.companyId,prod.id,warehouse.id,delta,Number(prod.cost_price),'adjustment');
   const adjValue=Math.round(delta*Number(prod.cost_price));
   if(adjValue>0)await postJournal(req.identity,{description:`Stock adjustment in: ${prod.name}`,sourceType:'stock_adjustment',sourceId:id,lines:[{code:'1200',debit:adjValue},{code:'4100',credit:adjValue}]});}
  else{const adjValue=await fifoConsume(req.identity.companyId,prod.id,warehouse.id,-delta,Number(prod.cost_price));
   if(adjValue>0)await postJournal(req.identity,{description:`Stock adjustment out: ${prod.name}`,sourceType:'stock_adjustment',sourceId:id,lines:[{code:'5000',debit:adjValue},{code:'1200',credit:adjValue}]});}
  await recordActivity(req.identity,'stock_adjusted',`Adjusted ${prod.name} by ${delta} to ${current+delta} in ${warehouse.name}`);
  await audit(req.identity,'stock_adjusted','products',prod.id,`${prod.name} ${current} -> ${current+delta} (${delta>0?'+':''}${delta}) ${warehouse.name}`);
  res.status(201).json({movement:{id,productId:prod.id,warehouseId:warehouse.id,quantity:delta,kind:'adjustment'},onHand:current+delta,previousOnHand:current,trackingMode:trackingModeOf(prod),tracking:delta>0?receiveSummary(trackingPlan,delta):consumptionSummary(trackingPlan)});
 }catch(e){console.error('stock adjustment failed',e);res.status(e.status||500).json({error:e.status?e.message:'Could not record this stock adjustment.'})}
});

const baseAccounts=[['1000','Cash','asset'],['1100','Accounts receivable','asset'],['1150','Input VAT recoverable','asset'],['1200','Inventory','asset'],['2000','Accounts payable','liability'],['2010','Goods received not invoiced','liability'],['2100','Tax payable (ZATCA VAT)','liability'],['3000','Retained earnings','equity'],['4000','Sales revenue','revenue'],['4100','Other income','revenue'],['5000','Cost of goods sold','expense'],['6000','Operating expenses','expense'],['6100','Payroll expense','expense'],['2200','Payroll payable','liability'],['2210','GOSI payable','liability'],['2220','Payroll deductions payable','liability']];
async function ensureChart(companyId){await db.batch(baseAccounts.map(([code,name,type])=>({sql:'INSERT OR IGNORE INTO accounts(id,company_id,code,name,type,is_system) VALUES(?,?,?,?,?,1)',args:[randomUUID(),companyId,code,name,type]})),'write');const r=await db.execute({sql:'SELECT id,code,name,type FROM accounts WHERE company_id=? AND is_active=1 ORDER BY code',args:[companyId]});return r.rows}
async function postJournal(identity,{date,description,sourceType,sourceId,lines}){const totalDebit=lines.reduce((n,l)=>n+Number(l.debit||0),0),totalCredit=lines.reduce((n,l)=>n+Number(l.credit||0),0);if(totalDebit<=0||totalDebit!==totalCredit)throw Object.assign(new Error('Journal entry must balance.'),{status:400});const accounts=await ensureChart(identity.companyId),byCode=new Map(accounts.map(a=>[a.code,a]));if(lines.some(l=>!byCode.has(l.code)))throw Object.assign(new Error('A required ledger account is missing.'),{status:400});const id=randomUUID(),ops=[{sql:'INSERT INTO journal_entries(id,company_id,branch_id,entry_date,description,source_type,source_id,status,created_by,posted_at) VALUES(?,?,?,?,?,?,?,\'posted\',?,CURRENT_TIMESTAMP)',args:[id,identity.companyId,identity.branchId||null,date||riyadhDate(),description,sourceType,sourceId||null,identity.sub]},...lines.map(l=>({sql:'INSERT INTO journal_lines(id,journal_entry_id,account_id,debit,credit,memo) VALUES(?,?,?,?,?,?)',args:[randomUUID(),id,byCode.get(l.code).id,l.debit||0,l.credit||0,l.memo||'']}))];await db.batch(ops,'write');return id}
const supplierSchema=z.object({name:z.string().trim().min(2).max(160),email:z.string().trim().email().max(254).or(z.literal('')).optional(),phone:z.string().trim().max(40).optional(),paymentTerms:z.string().trim().max(120).optional()});
const buyLineSchema=z.object({productId:z.string().uuid(),quantity:z.number().positive().max(1000000),unitCost:z.number().finite().nonnegative().max(100000000),discount:z.number().finite().nonnegative().max(100000000).optional()});
app.get('/api/suppliers',auth,async(req,res)=>{const r=await db.execute({sql:'SELECT id,name,email,phone,payment_terms,is_active,created_at FROM suppliers WHERE company_id=? AND is_active=1 ORDER BY name',args:[req.identity.companyId]});res.json({suppliers:r.rows})});
app.post('/api/suppliers',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{const p=supplierSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter a supplier name and valid details.'});const s={id:randomUUID(),...p.data};try{await db.execute({sql:'INSERT INTO suppliers(id,company_id,name,email,phone,payment_terms) VALUES(?,?,?,?,?,?)',args:[s.id,req.identity.companyId,s.name,s.email||'',s.phone||'',s.paymentTerms||'']});res.status(201).json({supplier:s})}catch(e){res.status(409).json({error:'A supplier with this name already exists.'})}});
app.get('/api/purchase-orders',auth,async(req,res)=>{const scope=branchClause(req.identity,'p.');const r=await db.execute({sql:`SELECT p.id,p.number,p.status,p.approval_status,p.subtotal,p.discount,p.delivery_charges,p.terms,p.total,p.created_at,s.name AS supplier_name,(SELECT COUNT(*) FROM purchase_order_lines l WHERE l.purchase_order_id=p.id) AS line_count FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id AND s.company_id=p.company_id WHERE p.company_id=?${scope.sql} ORDER BY p.created_at DESC`,args:[req.identity.companyId,...scope.args]});const lines=await db.execute({sql:'SELECT l.id,l.purchase_order_id,l.product_id,l.quantity,l.received_quantity,l.unit_cost,l.discount,l.line_total,pr.name AS product_name FROM purchase_order_lines l JOIN purchase_orders p ON p.id=l.purchase_order_id JOIN products pr ON pr.id=l.product_id WHERE p.company_id=?',args:[req.identity.companyId]});const byOrder=new Map();for(const l of lines.rows){if(!byOrder.has(l.purchase_order_id))byOrder.set(l.purchase_order_id,[]);byOrder.get(l.purchase_order_id).push(l)}res.json({purchaseOrders:r.rows.map(o=>({...o,lines:byOrder.get(o.id)||[]}))})});
app.post('/api/purchase-orders',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{const p=z.object({supplierId:z.string().uuid(),note:z.string().trim().max(400).optional(),discount:z.number().finite().nonnegative().max(100000000).default(0),deliveryCharges:z.number().finite().nonnegative().max(100000000).default(0),terms:z.string().trim().max(2000).optional(),lines:z.array(buyLineSchema).min(1).max(100)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Add a supplier and at least one valid product line.'});const supplier=await db.execute({sql:'SELECT id FROM suppliers WHERE id=? AND company_id=? AND is_active=1',args:[p.data.supplierId,req.identity.companyId]});if(!supplier.rows.length)return res.status(400).json({error:'Choose a supplier from this workspace.'});for(const l of p.data.lines){const product=await db.execute({sql:'SELECT id FROM products WHERE id=? AND company_id=? AND is_active=1',args:[l.productId,req.identity.companyId]});if(!product.rows.length)return res.status(400).json({error:'Every purchase line must use an active product in this workspace.'})}
 // Phase 2: PO amounts are net (ex-VAT). line_total is after the
 // per-line discount; total = subtotal - all discounts + delivery.
 // Inventory/GRNI is valued at line net cost at receipt (document
 // discount/delivery are commercial terms, settled on the bill).
 const computed=p.data.lines.map(l=>{const gross=Math.round(cents(l.unitCost)*l.quantity),discount=Math.min(gross,cents(l.discount||0));return{...l,gross,discount,lineTotal:gross-discount}});
 const subtotal=computed.reduce((n,l)=>n+l.gross,0),lineDiscountTotal=computed.reduce((n,l)=>n+l.discount,0);
 const documentDiscount=Math.min(Math.max(0,subtotal-lineDiscountTotal),cents(p.data.discount||0)),deliveryCharges=cents(p.data.deliveryCharges||0);
 const discount=lineDiscountTotal+documentDiscount,total=Math.max(0,subtotal-discount+deliveryCharges);
 const id=randomUUID(),number=await numberFor(req.identity.companyId,'purchase_orders','PO'),ops=[{sql:'INSERT INTO purchase_orders(id,company_id,branch_id,supplier_id,number,status,note,subtotal,discount,delivery_charges,terms,total,created_by) VALUES(?,?,?,?,?,\'draft\',?,?,?,?,?,?,?)',args:[id,req.identity.companyId,req.identity.branchId||null,p.data.supplierId,number,p.data.note||'',subtotal,discount,deliveryCharges,p.data.terms||'',total,req.identity.sub]},...computed.map(l=>({sql:'INSERT INTO purchase_order_lines(id,purchase_order_id,product_id,quantity,unit_cost,discount,line_total) VALUES(?,?,?,?,?,?,?)',args:[randomUUID(),id,l.productId,l.quantity,cents(l.unitCost),l.discount,l.lineTotal]}))];await db.batch(ops,'write');res.status(201).json({purchaseOrder:{id,number,status:'draft',subtotal,discount,lineDiscountTotal,documentDiscount,deliveryCharges,terms:p.data.terms||'',total,lines:computed.map(l=>({productId:l.productId,quantity:l.quantity,unitCost:cents(l.unitCost),discount:l.discount,lineTotal:l.lineTotal}))}})});

app.post('/api/purchase-orders/:id/order',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{const scope=branchClause(req.identity);const poCheck=(await db.execute({sql:`SELECT total,approval_status FROM purchase_orders WHERE id=? AND company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]})).rows[0];if(!poCheck)return res.status(404).json({error:'Purchase order not found.'});const poSettings=await getCompanySettings(req.identity.companyId);if(Number(poSettings.poApprovalThresholdCents||0)>0&&Number(poCheck.total)>Number(poSettings.poApprovalThresholdCents)&&poCheck.approval_status!=='approved')return res.status(409).json({error:'This purchase order is above the approval threshold and must be approved before ordering.'});const poGate=await approvalGate(req.identity,{entity:'purchase_order',referenceId:req.params.id,amount:Number(poCheck.total)});if(poGate.blocked)return res.status(409).json({error:`Purchase order is above the approval threshold (${poGate.threshold}). Approval requested from ${poGate.approverRole}.`,approvalRequestId:poGate.requestId});const r=await db.execute({sql:`UPDATE purchase_orders SET status='ordered',updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='draft'${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]});if(!r.rowsAffected)return res.status(404).json({error:'Draft purchase order not found.'});res.json({ok:true})});
app.post('/api/purchase-orders/:id/receive',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{
 const p=z.object({lines:z.array(z.object({lineId:z.string().uuid(),quantity:z.number().positive().max(1000000),
  serialNumbers:serialNumbersSchema,batchCode:z.string().trim().min(1).max(80).optional(),expiryDate:z.string().date().optional()})).min(1).max(100).optional()}).safeParse(req.body||{});
 if(!p.success)return res.status(400).json({error:p.error.issues[0]?.message||'Enter valid receipt quantities.'});
 const scope=branchClause(req.identity),order=await db.execute({sql:`SELECT id,status,branch_id,number FROM purchase_orders WHERE id=? AND company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]}),po=order.rows[0];
 if(!po||!['ordered','received'].includes(po.status))return res.status(404).json({error:'Ordered purchase order not found.'});
 const warehouse=await ensureWarehouse(req.identity.companyId,po.branch_id||null),all=await db.execute({sql:'SELECT l.id,l.product_id,l.quantity,l.received_quantity,l.unit_cost,l.discount,l.line_total,pr.name AS product_name,pr.tracking_mode FROM purchase_order_lines l JOIN products pr ON pr.id=l.product_id WHERE l.purchase_order_id=?',args:[po.id]}),byId=new Map(all.rows.map(l=>[l.id,l]));
 const rawReceipt=p.data.lines||all.rows.filter(l=>Number(l.quantity)>Number(l.received_quantity)).map(l=>({lineId:l.id,quantity:Number(l.quantity)-Number(l.received_quantity)}));
 if(!rawReceipt.length)return res.status(409).json({error:'All purchase order quantities have already been received.'});
 // Duplicate lines for the same PO line aggregate BEFORE the remaining-
 // quantity check, so 6+6 against 10 remaining is rejected instead of each
 // half passing and the order over-receiving.
 const receiptByLine=new Map();
 for(const item of rawReceipt){const cur=receiptByLine.get(item.lineId);
  if(!cur){receiptByLine.set(item.lineId,{...item});continue}
  if((cur.batchCode||'')!==(item.batchCode||'')||(cur.expiryDate||'')!==(item.expiryDate||''))
   return res.status(400).json({error:'Duplicate receipt lines for one order line must use the same batch and expiry. Combine them into one line.'});
  cur.quantity+=item.quantity;
  const serialsOf=v=>Array.isArray(v)?v:String(v||'').split(/[\n,]/).map(x=>x.trim()).filter(Boolean);
  const merged=[...serialsOf(cur.serialNumbers),...serialsOf(item.serialNumbers)];
  if(merged.length)cur.serialNumbers=merged;}
 const receipt=[...receiptByLine.values()];
 for(const item of receipt){const line=byId.get(item.lineId);if(!line||item.quantity>Number(line.quantity)-Number(line.received_quantity)+0.0000001)return res.status(400).json({error:'A receipt quantity exceeds the remaining quantity on this order.'})}
 // Phase Q2: tracked lines must carry serials / batch+expiry on receipt.
 // Validate every line (incl. duplicate serials across lines) before writing.
 const trackingPlans=new Map(),seenSerials=new Set();
 try{
  for(const item of receipt){
   const line=byId.get(item.lineId),product={id:line.product_id,name:line.product_name,tracking_mode:line.tracking_mode};
   const plan=await planReceiveTracking(req.identity.companyId,product,item.quantity,item);
   for(const serial of plan.serials){const key=serial.toUpperCase();if(seenSerials.has(key))throw Object.assign(new Error(`Serial number ${serial} is listed on more than one receipt line.`),{status:400});seenSerials.add(key)}
   trackingPlans.set(item.lineId,plan);
  }
 }catch(e){return res.status(e.status||400).json({error:e.message})}
 const effUnitCost=line=>Number(line.quantity)>0?Math.round(Number(line.line_total)/Number(line.quantity)):Number(line.unit_cost);const ops=[],receivedByProduct=new Map();for(const item of receipt){const line=byId.get(item.lineId),sum=receivedByProduct.get(line.product_id)||{quantity:0,value:0};sum.quantity+=item.quantity;sum.value+=item.quantity*effUnitCost(line);receivedByProduct.set(line.product_id,sum);ops.push({sql:'UPDATE purchase_order_lines SET received_quantity=received_quantity+? WHERE id=? AND purchase_order_id=? AND received_quantity+?<=quantity',args:[item.quantity,item.lineId,po.id,item.quantity]},{sql:'INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,reference,created_by) VALUES(?,?,?,?,?,?,\'receipt\',?,?,?)',args:[randomUUID(),req.identity.companyId,line.product_id,warehouse.id,warehouse.branch_id,item.quantity,`Received ${po.number}`,po.number,req.identity.sub]},...receiveTrackingOps(req.identity,{id:line.product_id,name:line.product_name,tracking_mode:line.tracking_mode},warehouse,item.quantity,trackingPlans.get(item.lineId)))}
 for(const [productId,incoming] of receivedByProduct){const current=await db.execute({sql:'SELECT cost_price,(SELECT COALESCE(SUM(quantity),0) FROM stock_movements WHERE company_id=? AND product_id=products.id) AS on_hand FROM products WHERE id=? AND company_id=?',args:[req.identity.companyId,productId,req.identity.companyId]}),product=current.rows[0];if(product){const oldQty=Math.max(0,Number(product.on_hand)),nextQty=oldQty+incoming.quantity,nextCost=nextQty?Math.round((oldQty*Number(product.cost_price)+incoming.value)/nextQty):Number(product.cost_price);ops.push({sql:'UPDATE products SET cost_price=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?',args:[nextCost,productId,req.identity.companyId]})}}
 const pending=all.rows.some(line=>Number(line.quantity)-Number(line.received_quantity)-Number(receipt.find(x=>x.lineId===line.id)?.quantity||0)>0.0000001);ops.push({sql:'UPDATE purchase_orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=?',args:[pending?'ordered':'received',po.id,req.identity.companyId]});
 try{await db.batch(ops,'write');for(const item of receipt){const line=byId.get(item.lineId);await addCostLayer(req.identity.companyId,line.product_id,warehouse.id,item.quantity,effUnitCost(line),po.number)}
 // Phase 1 money P0: receiving stock is an accounting event. Dr 1200 /
 // Cr 2010 (GRNI) at PO cost; the supplier bill later clears GRNI into
 // AP instead of debiting inventory a second time (audit P0-T4 root).
 const receiptValue=receipt.reduce((n,item)=>n+Math.round(item.quantity*effUnitCost(byId.get(item.lineId))),0);
 if(receiptValue>0)await postJournal({...req.identity,branchId:po.branch_id||null},{description:`Goods received ${po.number}`,sourceType:'po_receipt',sourceId:`${po.id}:${randomUUID()}`,lines:[{code:'1200',debit:receiptValue},{code:'2010',credit:receiptValue}]});
 await audit(req.identity,'po_received','purchase_orders',po.id,`lines=${receipt.length}`);res.json({ok:true,receivedLines:receipt.length,complete:!pending,tracking:receipt.map(item=>({lineId:item.lineId,productId:byId.get(item.lineId).product_id,...(receiveSummary(trackingPlans.get(item.lineId),item.quantity)||{mode:'none'})}))})}catch(e){console.error('purchase receipt failed',e);res.status(409).json({error:'Could not apply this receipt; quantities may have changed. Refresh the order and retry.'})}
});
app.get('/api/supplier-bills',auth,async(req,res)=>{const scope=branchClause(req.identity,'b.');const r=await db.execute({sql:`SELECT b.id,b.number,b.vendor_reference,b.status,b.due_date,b.subtotal,b.input_vat,b.total,b.paid,CASE WHEN b.status IN ('open','partial') THEN MAX(b.total-b.paid,0) ELSE 0 END AS balance,b.created_at,s.name AS supplier_name FROM supplier_bills b JOIN suppliers s ON s.id=b.supplier_id AND s.company_id=b.company_id WHERE b.company_id=?${scope.sql} ORDER BY b.created_at DESC`,args:[req.identity.companyId,...scope.args]});res.json({bills:r.rows})});
app.post('/api/supplier-bills',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{
 const p=z.object({supplierId:z.string().uuid(),purchaseOrderId:z.string().uuid().nullable().optional(),vendorReference:z.string().trim().max(120).optional(),dueDate:z.string().date().nullable().optional(),inputVat:z.number().finite().nonnegative().max(100000000).optional(),inputVatRateBps:z.number().int().min(0).max(10000).optional(),lines:z.array(z.object({productId:z.string().uuid().nullable().optional(),description:z.string().trim().min(2).max(200),quantity:z.number().positive().max(1000000),unitCost:z.number().finite().nonnegative().max(100000000),discount:z.number().finite().nonnegative().max(100000000).optional()})).min(1).max(100)}).safeParse(req.body);
 if(!p.success)return res.status(400).json({error:'Check supplier bill details and line items.'});
 const supplier=await db.execute({sql:'SELECT id FROM suppliers WHERE id=? AND company_id=? AND is_active=1',args:[p.data.supplierId,req.identity.companyId]});if(!supplier.rows.length)return res.status(400).json({error:'Choose an active supplier in this workspace.'});
 let billBranchId=req.identity.branchId||null;
 if(p.data.purchaseOrderId){const scope=branchClause(req.identity),po=await db.execute({sql:`SELECT id,supplier_id,branch_id FROM purchase_orders WHERE id=? AND company_id=? AND status IN ('ordered','received')${scope.sql}`,args:[p.data.purchaseOrderId,req.identity.companyId,...scope.args]});if(!po.rows[0]||po.rows[0].supplier_id!==p.data.supplierId)return res.status(400).json({error:'Choose an open purchase order for this supplier in your workspace or branch.'});billBranchId=po.rows[0].branch_id||null;
  if(p.data.lines.some(l=>!l.productId))return res.status(400).json({error:'Purchase-order bills must identify a product on every line.'});
  const ordered=await db.execute({sql:'SELECT product_id,SUM(received_quantity) AS received FROM purchase_order_lines WHERE purchase_order_id=? GROUP BY product_id',args:[p.data.purchaseOrderId]}),billed=await db.execute({sql:'SELECT l.product_id,SUM(l.quantity) AS quantity FROM supplier_bill_lines l JOIN supplier_bills b ON b.id=l.supplier_bill_id WHERE b.purchase_order_id=? AND b.status!=\'void\' GROUP BY l.product_id',args:[p.data.purchaseOrderId]}),available=new Map(ordered.rows.map(r=>[r.product_id,Number(r.received)-Number(billed.rows.find(b=>b.product_id===r.product_id)?.quantity||0)])),requested=new Map();for(const l of p.data.lines)requested.set(l.productId,(requested.get(l.productId)||0)+l.quantity);for(const [productId,qty] of requested)if(qty>(available.get(productId)||0)+0.0000001)return res.status(409).json({error:'A bill quantity exceeds the received, not-yet-billed quantity on its purchase order.'})
 }
 for(const l of p.data.lines)if(l.productId){const pr=await db.execute({sql:'SELECT id FROM products WHERE id=? AND company_id=? AND is_active=1',args:[l.productId,req.identity.companyId]});if(!pr.rows.length)return res.status(400).json({error:'A bill line uses a product outside this workspace or an inactive product.'})}
 const id=randomUUID(),number=await numberFor(req.identity.companyId,'supplier_bills','BILL');
 // Phase 2 input VAT: bill lines are NET (ex-VAT, same basis as PO cost).
 // subtotal = net after per-line discounts; inputVat is the recoverable
 // VAT on the supplier invoice (entered amount wins, else rate x net);
 // total payable = net + input VAT. No inputVat = legacy behaviour.
 const lineDiscounts=p.data.lines.map(l=>Math.min(Math.round(cents(l.unitCost)*l.quantity),cents(l.discount||0)));
 const lineTotals=p.data.lines.map((l,i)=>Math.round(cents(l.unitCost)*l.quantity)-lineDiscounts[i]);
 const subtotal=lineTotals.reduce((n,v)=>n+v,0);
 const inputVat=p.data.inputVat!==undefined?cents(p.data.inputVat):p.data.inputVatRateBps!==undefined?Math.round(subtotal*p.data.inputVatRateBps/10000):0;
 if(inputVat>subtotal)return res.status(400).json({error:'Input VAT cannot be more than the net bill amount. Check the net/VAT split.'});
 const total=subtotal+inputVat,inventoryTotal=p.data.lines.reduce((n,l,i)=>n+(l.productId?lineTotals[i]:0),0);
 // Phase 1 money P0: a supplier bill never debits inventory directly —
 // stock enters GL at PO receipt (Dr 1200/Cr 2010 GRNI). A PO bill clears
 // GRNI at PO cost into AP, price difference to COGS variance. A direct
 // bill (no PO, nothing received) is an expense until stock is received.
 let grniTotal=0;
 if(p.data.purchaseOrderId){
  const poCosts=await db.execute({sql:'SELECT product_id,quantity,unit_cost,line_total FROM purchase_order_lines WHERE purchase_order_id=?',args:[p.data.purchaseOrderId]});
  const costByProduct=new Map();
  for(const l of poCosts.rows){const cur=costByProduct.get(l.product_id)||{qty:0,value:0};cur.qty+=Number(l.quantity);cur.value+=Number(l.quantity)*(Number(l.quantity)>0?Math.round(Number(l.line_total)/Number(l.quantity)):Number(l.unit_cost));costByProduct.set(l.product_id,cur)}
  grniTotal=p.data.lines.reduce((n,l)=>{if(!l.productId)return n;const c=costByProduct.get(l.productId);return n+(c&&c.qty>0?Math.round(l.quantity*c.value/c.qty):0)},0);
 }
 const variance=inventoryTotal-grniTotal,expenseTotal=p.data.purchaseOrderId?subtotal-inventoryTotal:subtotal;
 const lines=[...(grniTotal?[{code:'2010',debit:grniTotal}]:[]),...(expenseTotal?[{code:'6000',debit:expenseTotal}]:[]),...(inputVat?[{code:'1150',debit:inputVat}]:[]),...(p.data.purchaseOrderId&&variance>0?[{code:'5000',debit:variance}]:[]),...(p.data.purchaseOrderId&&variance<0?[{code:'5000',credit:-variance}]:[]),...(total?[{code:'2000',credit:total}]:[])];
 try{const ops=[{sql:'INSERT INTO supplier_bills(id,company_id,branch_id,supplier_id,purchase_order_id,number,vendor_reference,status,due_date,subtotal,input_vat,total,created_by) VALUES(?,?,?,?,?,?,?,\'open\',?,?,?,?,?)',args:[id,req.identity.companyId,billBranchId,p.data.supplierId,p.data.purchaseOrderId||null,number,p.data.vendorReference||'',p.data.dueDate||null,subtotal,inputVat,total,req.identity.sub]},...p.data.lines.map((l,i)=>({sql:'INSERT INTO supplier_bill_lines(id,supplier_bill_id,product_id,description,quantity,unit_cost,discount,line_total) VALUES(?,?,?,?,?,?,?,?)',args:[randomUUID(),id,l.productId||null,l.description,l.quantity,cents(l.unitCost),lineDiscounts[i],lineTotals[i]]}))];await db.batch(ops,'write');if(total>0)await postJournal({...req.identity,branchId:billBranchId},{description:`Supplier bill ${number}`,sourceType:'supplier_bill',sourceId:id,lines:lines.filter(l=>(l.debit||l.credit)>0)});res.status(201).json({bill:{id,number,status:'open',subtotal,inputVat,total,purchaseOrderId:p.data.purchaseOrderId||null,grniCleared:grniTotal,inventoryTreatment:p.data.purchaseOrderId?'grni':'expense',lines:p.data.lines.map((l,i)=>({productId:l.productId||null,description:l.description,quantity:l.quantity,unitCost:cents(l.unitCost),discount:lineDiscounts[i],lineTotal:lineTotals[i]}))}})}catch(e){console.error('supplier bill create failed',e);res.status(e.status||500).json({error:e.status?e.message:'Could not create the supplier bill.'})}
});app.post('/api/supplier-bills/:id/payments',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{const p=z.object({amount:z.number().positive().max(100000000),method:z.enum(['cash','card','bank','other']).default('bank'),reference:z.string().trim().max(120).optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter a valid supplier payment.'});const scope=branchClause(req.identity),q=await db.execute({sql:`SELECT total,paid,status FROM supplier_bills WHERE id=? AND company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]}),bill=q.rows[0],amount=cents(p.data.amount);if(!bill||bill.status==='void')return res.status(404).json({error:'Open supplier bill not found.'});if(amount>Number(bill.total)-Number(bill.paid))return res.status(400).json({error:'Payment exceeds the unpaid bill balance.'});const id=randomUUID(),paid=Number(bill.paid)+amount,status=paid===Number(bill.total)?'paid':'partial';try{await db.batch([{sql:'INSERT INTO supplier_bill_payments(id,company_id,supplier_bill_id,amount,method,reference,paid_by) VALUES(?,?,?,?,?,?,?)',args:[id,req.identity.companyId,req.params.id,amount,p.data.method,p.data.reference||'',req.identity.sub]},{sql:'UPDATE supplier_bills SET paid=?,status=? WHERE id=? AND company_id=?',args:[paid,status,req.params.id,req.identity.companyId]}],'write');await postJournal(req.identity,{description:`Payment for supplier bill`,sourceType:'supplier_bill_payment',sourceId:id,lines:[{code:'2000',debit:amount},{code:'1000',credit:amount}]});res.status(201).json({payment:{id,amount,method:p.data.method},paid,status})}catch(e){console.error('supplier bill payment failed',e);res.status(500).json({error:'Could not record the supplier payment.'})}});
app.get('/api/expenses',auth,async(req,res)=>{const scope=branchClause(req.identity,'e.');const r=await db.execute({sql:`SELECT e.*,u.name AS submitter_name FROM expenses e LEFT JOIN users u ON u.id=e.submitted_by WHERE e.company_id=?${scope.sql} ORDER BY e.occurred_on DESC,e.created_at DESC`,args:[req.identity.companyId,...scope.args]});res.json({expenses:r.rows})});
app.post('/api/expenses',auth,async(req,res)=>{const p=z.object({category:z.string().trim().min(2).max(100),memo:z.string().trim().min(2).max(400),amount:z.number().positive().max(100000000),occurredOn:z.string().date()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter a category, date, memo and positive amount.'});const id=randomUUID(),expSettings=await getCompanySettings(req.identity.companyId),policyLimit=Number((expSettings.expensePolicy||{})[p.data.category]||0),policyFlag=policyLimit&&cents(p.data.amount)>policyLimit?`Above ${p.data.category} policy limit`:'';await db.execute({sql:'INSERT INTO expenses(id,company_id,branch_id,category,memo,amount,occurred_on,submitted_by,policy_flag) VALUES(?,?,?,?,?,?,?,?,?)',args:[id,req.identity.companyId,req.identity.branchId||null,p.data.category,p.data.memo,cents(p.data.amount),p.data.occurredOn,req.identity.sub,policyFlag]});await notifyRoles(req.identity.companyId,['owner','admin','manager','accountant'],{kind:'approval_request',title:`Expense needs approval: ${p.data.category}`,body:policyFlag||p.data.memo,linkView:'Expenses'});const gate=await approvalGate(req.identity,{entity:'expense',referenceId:id,amount:cents(p.data.amount)}).catch(()=>({blocked:false}));await audit(req.identity,'expense_submitted','expenses',id,policyFlag);res.status(201).json({expense:{id,category:p.data.category,memo:p.data.memo,amount:cents(p.data.amount),occurred_on:p.data.occurredOn,status:'pending',policyFlag,approvalRequired:!!gate.blocked}})});
app.post('/api/expenses/:id/decision',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{const p=z.object({decision:z.enum(['approved','rejected'])}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Choose approve or reject.'});const scope=branchClause(req.identity),q=await db.execute({sql:`SELECT amount,category,status,branch_id FROM expenses WHERE id=? AND company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]}),expense=q.rows[0];if(!expense||expense.status!=='pending')return res.status(404).json({error:'Pending expense not found.'});if(p.data.decision==='approved'){const eGate=await approvalGate(req.identity,{entity:'expense',referenceId:req.params.id,amount:Number(expense.amount)});if(eGate.blocked)return res.status(409).json({error:`This expense is above the approval threshold (${eGate.threshold}). It is waiting in Approvals for ${eGate.approverRole} to decide — approving it there approves the expense.`,approvalRequestId:eGate.requestId,code:'APPROVAL_REQUIRED'})}await db.execute({sql:`UPDATE expenses SET status=?,approved_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='pending'${scope.sql}`,args:[p.data.decision,req.identity.sub,req.params.id,req.identity.companyId,...scope.args]});if(p.data.decision==='approved')await postJournal(req.identity,{description:`Expense: ${expense.category}`,sourceType:'expense',sourceId:req.params.id,lines:[{code:'6000',debit:Number(expense.amount)},{code:'2000',credit:Number(expense.amount)}]});res.json({ok:true,status:p.data.decision})});
app.post('/api/expenses/:id/payments',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{const scope=branchClause(req.identity),q=await db.execute({sql:`SELECT amount,status,branch_id FROM expenses WHERE id=? AND company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]}),expense=q.rows[0];if(!expense||expense.status!=='approved')return res.status(404).json({error:'Approved expense not found.'});await db.execute({sql:`UPDATE expenses SET status='paid',updated_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status='approved'${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]});await postJournal(req.identity,{description:'Expense reimbursement paid',sourceType:'expense_payment',sourceId:req.params.id,lines:[{code:'2000',debit:Number(expense.amount)},{code:'1000',credit:Number(expense.amount)}]});res.json({ok:true,status:'paid'})});
app.get('/api/accounting/accounts',auth,permit('owner','admin','accountant'),async(req,res)=>{try{const scope=branchClause(req.identity,'j.'),accounts=await ensureChart(req.identity.companyId);const r=await db.execute({sql:`SELECT a.id,a.code,a.name,a.type,COALESCE(SUM(CASE WHEN j.status='posted' THEN l.debit ELSE 0 END),0) AS debit,COALESCE(SUM(CASE WHEN j.status='posted' THEN l.credit ELSE 0 END),0) AS credit FROM accounts a LEFT JOIN journal_lines l ON l.account_id=a.id LEFT JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=a.company_id${scope.sql} WHERE a.company_id=? GROUP BY a.id ORDER BY a.code`,args:[...scope.args,req.identity.companyId]});res.json({accounts:r.rows})}catch(e){console.error('chart load failed',e);res.status(500).json({error:'Could not load the chart of accounts.'})}});
app.get('/api/accounting/journals',auth,permit('owner','admin','accountant'),async(req,res)=>{const scope=branchClause(req.identity,'j.');const r=await db.execute({sql:`SELECT j.id,j.entry_date,j.description,j.source_type,j.status,j.created_at,COALESCE(SUM(l.debit),0) AS debit FROM journal_entries j LEFT JOIN journal_lines l ON l.journal_entry_id=j.id WHERE j.company_id=?${scope.sql} GROUP BY j.id ORDER BY j.entry_date DESC,j.created_at DESC LIMIT 200`,args:[req.identity.companyId,...scope.args]});res.json({journals:r.rows})});
app.post('/api/accounting/journals',auth,permit('owner','admin','accountant'),async(req,res)=>{const p=z.object({date:z.string().date(),description:z.string().trim().min(3).max(240),lines:z.array(z.object({accountId:z.string().uuid(),debit:z.number().nonnegative().default(0),credit:z.number().nonnegative().default(0),memo:z.string().trim().max(160).optional()})).min(2).max(30)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter a dated, described journal with at least two lines.'});if(p.data.date>new Date().toISOString().slice(0,10))return res.status(400).json({error:'Manual journal date cannot be in the future. Date it today or earlier.'});const acc=await ensureChart(req.identity.companyId),byId=new Map(acc.map(a=>[a.id,a.code]));if(p.data.lines.some(l=>!byId.has(l.accountId)))return res.status(400).json({error:'Choose accounts from this workspace.'});const lines=p.data.lines.map(l=>({code:byId.get(l.accountId),debit:cents(l.debit),credit:cents(l.credit),memo:l.memo}));try{const id=await postJournal(req.identity,{date:p.data.date,description:p.data.description,sourceType:'manual',sourceId:randomUUID(),lines});res.status(201).json({journal:{id,status:'posted'}})}catch(e){res.status(e.status||400).json({error:e.message})}});
app.get('/api/accounting/periods',auth,permit('owner','admin','accountant'),async(req,res)=>{const r=await db.execute({sql:'SELECT month,status,closed_at,closed_by,reopened_at,reopened_by FROM accounting_periods WHERE company_id=? ORDER BY month DESC LIMIT 60',args:[req.identity.companyId]});res.json({periods:r.rows})});
app.post('/api/accounting/periods/:month/close',auth,permit('owner','admin','accountant'),async(req,res)=>{if(req.identity.branchId)return res.status(403).json({error:'Period close is a workspace-wide accounting control. Switch to all branches first.'});if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(req.params.month)||req.params.month>new Date().toISOString().slice(0,7))return res.status(400).json({error:'Choose a valid current or past accounting month.'});const trial=await db.execute({sql:`SELECT COALESCE(SUM(l.debit),0) AS debits,COALESCE(SUM(l.credit),0) AS credits FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id WHERE j.company_id=? AND j.status='posted' AND substr(j.entry_date,1,7)=?`,args:[req.identity.companyId,req.params.month]});if(Number(trial.rows[0].debits)!==Number(trial.rows[0].credits))return res.status(409).json({error:'This month does not balance. Review the ledger before closing.'});try{await db.execute({sql:'INSERT INTO accounting_periods(company_id,month,status,closed_at,closed_by) VALUES(?, ?,\'closed\',CURRENT_TIMESTAMP,?) ON CONFLICT(company_id,month) DO UPDATE SET status=\'closed\',closed_at=CURRENT_TIMESTAMP,closed_by=excluded.closed_by,reopened_at=NULL,reopened_by=NULL',args:[req.identity.companyId,req.params.month,req.identity.sub]});await recordActivity(req.identity,'accounting_period_closed',`Closed accounting period ${req.params.month}`);res.json({ok:true,month:req.params.month,status:'closed'})}catch(e){console.error('period close failed',e);res.status(500).json({error:'Could not close the accounting period.'})}});
app.post('/api/accounting/periods/:month/reopen',auth,permit('owner','admin'),async(req,res)=>{const p=z.object({reason:z.string().trim().min(8).max(400)}).safeParse(req.body);if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(req.params.month)||!p.success)return res.status(400).json({error:'Enter a valid month and a reason for reopening.'});const r=await db.execute({sql:'UPDATE accounting_periods SET status=\'open\',reopened_at=CURRENT_TIMESTAMP,reopened_by=? WHERE company_id=? AND month=? AND status=\'closed\'',args:[req.identity.sub,req.identity.companyId,req.params.month]});if(!r.rowsAffected)return res.status(404).json({error:'Closed accounting period not found.'});await recordActivity(req.identity,'accounting_period_reopened',`Reopened ${req.params.month}: ${p.data.reason}`);res.json({ok:true,status:'open'})});
app.post('/api/accounting/journals/:id/reverse',auth,permit('owner','admin','accountant'),async(req,res)=>{const p=z.object({reason:z.string().trim().min(3).max(400)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Add a reason for this reversal.'});const scope=branchClause(req.identity,'j.'),original=await db.execute({sql:`SELECT j.id,j.entry_date,j.description FROM journal_entries j WHERE j.id=? AND j.company_id=? AND j.status='posted'${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]});if(!original.rows[0])return res.status(404).json({error:'Posted journal entry not found in this workspace or branch.'});const exists=await db.execute({sql:'SELECT id FROM journal_entries WHERE company_id=? AND source_type=\'reversal\' AND source_id=?',args:[req.identity.companyId,req.params.id]});if(exists.rows.length)return res.status(409).json({error:'This journal already has a reversal.'});const lines=await db.execute({sql:'SELECT account_id,debit,credit,memo FROM journal_lines WHERE journal_entry_id=?',args:[req.params.id]});const accounts=await ensureChart(req.identity.companyId),byId=new Map(accounts.map(a=>[a.id,a.code]));try{const id=await postJournal(req.identity,{description:`Reversal of ${original.rows[0].description}: ${p.data.reason}`,sourceType:'reversal',sourceId:req.params.id,lines:lines.rows.map(l=>({code:byId.get(l.account_id),debit:Number(l.credit),credit:Number(l.debit),memo:`Reversal · ${l.memo||''}`}))});res.status(201).json({journal:{id,reverses:req.params.id,status:'posted'}})}catch(e){res.status(e.status||500).json({error:e.status?e.message:'Could not reverse this journal.'})}});
app.get('/api/reports/financial',auth,permit('owner','admin','accountant'),async(req,res)=>{try{const scope=branchClause(req.identity,'j.'),accounts=await ensureChart(req.identity.companyId),journals=await db.execute({sql:`SELECT a.code,a.name,a.type,COALESCE(SUM(CASE WHEN j.status='posted' AND j.company_id=a.company_id THEN l.debit ELSE 0 END),0) AS debit,COALESCE(SUM(CASE WHEN j.status='posted' AND j.company_id=a.company_id THEN l.credit ELSE 0 END),0) AS credit FROM accounts a LEFT JOIN journal_lines l ON l.account_id=a.id LEFT JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=a.company_id${scope.sql} WHERE a.company_id=? GROUP BY a.id ORDER BY a.code`,args:[...scope.args,req.identity.companyId]});
 // Phase 1 money P0: stock value is FIFO layer value (server/inventory-
 // value.js), the same basis every stock journal posts at — not
 // qty x current cost_price, which drifted from GL 1200 on every cost edit.
 const branchId=req.identity.branchId||(req.identity.role==='owner'||req.identity.role==='admin'?null:'__null__');
 const [reconcile,arRec]=await Promise.all([inventoryReconcile(req.identity.companyId,branchId),arReconcile(req.identity.companyId,branchId)]);
 const debits=journals.rows.reduce((n,a)=>n+Number(a.debit),0),credits=journals.rows.reduce((n,a)=>n+Number(a.credit),0);
 res.json({accounts:journals.rows,inventoryValue:reconcile.stockValue,inventoryGlBalance:reconcile.glBalance,inventoryDifference:reconcile.difference,inventoryReconciled:reconcile.reconciled,grniPayable:reconcile.grniPayable,arSubledger:arRec.subledger,arGlBalance:arRec.glBalance,arDifference:arRec.difference,arReconciled:arRec.reconciled,balanced:debits===credits,totals:{debits,credits}})}catch(e){console.error('financial report failed',e);res.status(500).json({error:'Could not build the financial report.'})}});
// Phase 1 money P0: inventory reconcile report + repair. Report compares
// FIFO stock value with GL 1200 and lists per-product layer drift; repair
// posts ONE alignment journal (Dr/Cr 1200 vs other income/COGS) so legacy
// drift (pre-GRNI bills, unjournalled adjustments) closes. Running repair
// again is a no-op once reconciled.
app.get('/api/reports/inventory-reconcile',auth,permit('owner','admin','accountant'),async(req,res)=>{try{
 await ensureChart(req.identity.companyId);
 const branchId=req.identity.branchId||null;
 res.json(await inventoryReconcile(req.identity.companyId,branchId));
}catch(e){console.error('inventory reconcile failed',e);res.status(500).json({error:'Could not build the inventory reconciliation.'})}});
app.post('/api/accounting/reconcile-inventory',auth,permit('owner','admin','accountant'),async(req,res)=>{try{
 if(req.identity.branchId)return res.status(403).json({error:'Inventory reconciliation is workspace-wide. Switch to all branches first.'});
 await ensureChart(req.identity.companyId);
 const before=await inventoryReconcile(req.identity.companyId,null);
 let created=0;
 if(before.difference!==0){
  const amount=Math.abs(before.difference);
  await postJournal(req.identity,{description:`Inventory reconciliation adjustment (stock ${before.stockValue} vs GL ${before.glBalance})`,sourceType:'inventory_reconcile',sourceId:randomUUID(),
   lines:before.difference>0?[{code:'1200',debit:amount},{code:'4100',credit:amount}]:[{code:'5000',debit:amount},{code:'1200',credit:amount}]});
  created=1;
  await audit(req.identity,'inventory_reconciled','accounts',null,`stock=${before.stockValue} gl=${before.glBalance} difference=${before.difference}`);
 }
 const after=await inventoryReconcile(req.identity.companyId,null);
 res.json({ok:true,created,before:{stockValue:before.stockValue,glBalance:before.glBalance,difference:before.difference},after:{stockValue:after.stockValue,glBalance:after.glBalance,difference:after.difference,reconciled:after.reconciled},
  message:created?'Inventory GL aligned to stock value.':'Inventory already reconciles — no adjustment posted.'});
}catch(e){console.error('inventory reconcile repair failed',e);res.status(500).json({error:'Could not reconcile inventory.'})}});
// Phase 3 retest: AR subledger vs GL 1100 report + repair, mirroring
// inventory. Legacy drift (pre-fix credit/refund journals, manual 1100
// entries) aligns with ONE journal; running repair again is a no-op.
app.get('/api/reports/ar-reconcile',auth,permit('owner','admin','accountant'),async(req,res)=>{try{
 await ensureChart(req.identity.companyId);
 res.json(await arReconcile(req.identity.companyId,req.identity.branchId||null));
}catch(e){console.error('ar reconcile failed',e);res.status(500).json({error:'Could not build the AR reconciliation.'})}});
app.post('/api/accounting/reconcile-ar',auth,permit('owner','admin','accountant'),async(req,res)=>{try{
 if(req.identity.branchId)return res.status(403).json({error:'AR reconciliation is workspace-wide. Switch to all branches first.'});
 await ensureChart(req.identity.companyId);
 const before=await arReconcile(req.identity.companyId,null);
 let created=0;
 if(before.difference!==0){
  const amount=Math.abs(before.difference);
  await postJournal(req.identity,{description:`AR reconciliation adjustment (subledger ${before.subledger} vs GL ${before.glBalance})`,sourceType:'ar_reconcile',sourceId:randomUUID(),
   lines:before.difference>0?[{code:'1100',debit:amount},{code:'4100',credit:amount}]:[{code:'5000',debit:amount},{code:'1100',credit:amount}]});
  created=1;
  await audit(req.identity,'ar_reconciled','accounts',null,`subledger=${before.subledger} gl=${before.glBalance} difference=${before.difference}`);
 }
 const after=await arReconcile(req.identity.companyId,null);
 res.json({ok:true,created,before:{subledger:before.subledger,glBalance:before.glBalance,difference:before.difference},after:{subledger:after.subledger,glBalance:after.glBalance,difference:after.difference,reconciled:after.reconciled},
  message:created?'AR GL aligned to the customer subledger.':'AR already reconciles — no adjustment posted.'});
}catch(e){console.error('ar reconcile repair failed',e);res.status(500).json({error:'Could not reconcile AR.'})}});
app.get('/api/budgets',auth,permit('owner','admin','accountant'),async(req,res)=>{const scope=branchClause(req.identity,'j.'),r=await db.execute({sql:`SELECT b.id,b.month,b.amount,a.code,a.name,COALESCE((SELECT SUM(l.debit-l.credit) FROM journal_lines l JOIN journal_entries j ON j.id=l.journal_entry_id WHERE l.account_id=b.account_id AND j.company_id=b.company_id AND j.status='posted' AND substr(j.entry_date,1,7)=b.month${scope.sql}),0) AS actual FROM budgets b JOIN accounts a ON a.id=b.account_id WHERE b.company_id=? ORDER BY b.month DESC,a.code`,args:[...scope.args,req.identity.companyId]});res.json({budgets:r.rows})});
app.get('/api/reports/cash-flow',auth,permit('owner','admin','accountant'),async(req,res)=>{const scope=branchClause(req.identity,'j.'),r=await db.execute({sql:`SELECT substr(j.entry_date,1,7) AS month,SUM(l.debit-l.credit) AS net_change FROM journal_entries j JOIN journal_lines l ON l.journal_entry_id=j.id JOIN accounts a ON a.id=l.account_id AND a.company_id=j.company_id WHERE j.company_id=? AND j.status='posted' AND a.code='1000'${scope.sql} GROUP BY substr(j.entry_date,1,7) ORDER BY month DESC LIMIT 24`,args:[req.identity.companyId,...scope.args]});res.json({cashFlow:r.rows})});
app.get('/api/reports/ap-aging',auth,permit('owner','admin','accountant'),async(req,res)=>{const scope=branchClause(req.identity,'b.'),r=await db.execute({sql:`SELECT b.id,b.number,b.due_date,b.total-b.paid AS balance,s.name AS supplier_name,CASE WHEN b.due_date IS NULL OR julianday(date('now'))-julianday(b.due_date)<=0 THEN 'current' WHEN julianday(date('now'))-julianday(b.due_date)<=30 THEN '1-30' WHEN julianday(date('now'))-julianday(b.due_date)<=60 THEN '31-60' ELSE '61+' END AS bucket FROM supplier_bills b JOIN suppliers s ON s.id=b.supplier_id AND s.company_id=b.company_id WHERE b.company_id=? AND b.status IN ('open','partial') AND b.total>b.paid${scope.sql} ORDER BY b.due_date`,args:[req.identity.companyId,...scope.args]});const buckets={current:0,'1-30':0,'31-60':0,'61+':0};for(const bill of r.rows)buckets[bill.bucket]+=Number(bill.balance);res.json({bills:r.rows,buckets,total:Object.values(buckets).reduce((n,x)=>n+x,0)})});
app.get('/api/reports/statements',auth,permit('owner','admin','accountant'),async(req,res)=>{
 const p=z.object({from:z.string().date(),to:z.string().date()}).safeParse(req.query);
 if(!p.success||p.data.from>p.data.to)return res.status(400).json({error:'Choose a valid reporting date range.'});
 try{
  const scope=branchClause(req.identity,'j.');
  const r=await db.execute({sql:`SELECT a.code,a.name,a.type,
   COALESCE(SUM(CASE WHEN j.status='posted' AND j.entry_date<=? THEN l.debit ELSE 0 END),0) AS debit_to_date,
   COALESCE(SUM(CASE WHEN j.status='posted' AND j.entry_date<=? THEN l.credit ELSE 0 END),0) AS credit_to_date,
   COALESCE(SUM(CASE WHEN j.status='posted' AND j.entry_date BETWEEN ? AND ? THEN l.debit ELSE 0 END),0) AS period_debit,
   COALESCE(SUM(CASE WHEN j.status='posted' AND j.entry_date BETWEEN ? AND ? THEN l.credit ELSE 0 END),0) AS period_credit
   FROM accounts a LEFT JOIN journal_lines l ON l.account_id=a.id LEFT JOIN journal_entries j ON j.id=l.journal_entry_id AND j.company_id=a.company_id${scope.sql}
   WHERE a.company_id=? AND a.is_active=1 GROUP BY a.id ORDER BY a.code`,args:[p.data.to,p.data.to,p.data.from,p.data.to,p.data.from,p.data.to,...scope.args,req.identity.companyId]});
  const rows=r.rows.map(a=>({...a,balance:Number(a.type==='asset'||a.type==='expense'?a.debit_to_date-a.credit_to_date:a.credit_to_date-a.debit_to_date),period_balance:Number(a.type==='expense'?a.period_debit-a.period_credit:a.period_credit-a.period_debit)}));
  const totals={revenue:0,expenses:0,allRevenue:0,allExpenses:0,assets:0,liabilities:0,equity:0};for(const a of rows){if(a.type==='revenue'){totals.revenue+=a.period_balance;totals.allRevenue+=Number(a.balance)}if(a.type==='expense'){totals.expenses+=a.period_balance;totals.allExpenses+=Number(a.balance)}if(a.type==='asset')totals.assets+=Number(a.balance);if(a.type==='liability')totals.liabilities+=Number(a.balance);if(a.type==='equity')totals.equity+=Number(a.balance)}
  const netIncome=totals.revenue-totals.expenses,retainedEarnings=totals.allRevenue-totals.allExpenses,equity=totals.equity+retainedEarnings;
  res.json({from:p.data.from,to:p.data.to,accounts:rows,profitLoss:{revenue:totals.revenue,expenses:totals.expenses,netIncome},balanceSheet:{assets:totals.assets,liabilities:totals.liabilities,equity,unclosedEarnings:retainedEarnings,balanced:Math.abs(totals.assets-totals.liabilities-equity)<1}})
 }catch(e){console.error('financial statements failed',e);res.status(500).json({error:'Could not build financial statements.'})}
});
// Phase P: idempotent journal repair. Live reports read zero because a 304
// reached the client, not because journals were missing — but companies with
// pre-journal invoices/opening stock can backfill safely here. Each entry is
// keyed by (source_type, source_id) and skipped if already posted, so
// running it twice never double-posts.
app.post('/api/accounting/repair-journals',auth,permit('owner','admin','accountant'),async(req,res)=>{try{
 const cid=req.identity.companyId;let created=0;
 const has=async(type,id)=>(await db.execute({sql:'SELECT id FROM journal_entries WHERE company_id=? AND source_type=? AND source_id=?',args:[cid,type,id]})).rows.length>0;
 const invoices=(await db.execute({sql:"SELECT id,number,total,subtotal,discount,delivery_charges,tax,created_at,branch_id FROM invoices WHERE company_id=? AND status!='void' AND total>0",args:[cid]})).rows;
 for(const inv of invoices){if(await has('invoice',inv.id))continue;
  const lines=[{code:'1100',debit:Number(inv.total)},{code:'4000',credit:Math.max(0,Number(inv.subtotal)-Number(inv.discount)+Number(inv.delivery_charges||0))}];
  if(Number(inv.tax)>0)lines.push({code:'2100',credit:Number(inv.tax)});
  await postJournal({...req.identity,branchId:inv.branch_id||null},{date:String(inv.created_at).slice(0,10),description:`Invoice ${inv.number} (repair)`,sourceType:'invoice',sourceId:inv.id,lines:lines.filter(x=>(x.debit||x.credit)>0)});created++}
 const payments=(await db.execute({sql:'SELECT id,invoice_id,amount,created_at,payment_date FROM payments WHERE company_id=? AND amount>0',args:[cid]})).rows;
 for(const pay of payments){if(await has('invoice_payment',pay.id)||await has('pos_payment',pay.invoice_id))continue;
  await postJournal(req.identity,{date:pay.payment_date||String(pay.created_at).slice(0,10),description:'Customer payment received (repair)',sourceType:'invoice_payment',sourceId:pay.id,lines:[{code:'1000',debit:Number(pay.amount)},{code:'1100',credit:Number(pay.amount)}]});created++}
 const openings=(await db.execute({sql:`SELECT p.id,p.name,p.cost_price,COALESCE(SUM(sm.quantity),0) AS qty FROM products p JOIN stock_movements sm ON sm.product_id=p.id AND sm.company_id=p.company_id AND sm.kind='opening' WHERE p.company_id=? GROUP BY p.id`,args:[cid]})).rows;
 for(const o of openings){const value=Math.round(Number(o.qty)*Number(o.cost_price));if(value<=0||await has('opening_stock',o.id))continue;
  await postJournal(req.identity,{description:`Opening stock ${o.name} (repair)`,sourceType:'opening_stock',sourceId:o.id,lines:[{code:'1200',debit:value},{code:'3000',credit:value}]});created++}
 // Phase 1 money P0: repair also aligns GL 1200 to FIFO stock value
 // (legacy pre-GRNI supplier bills / unjournalled stock moves). Whole-
 // company only; a branch-scoped repair must not align the full GL.
 let inventoryDifference=0;
 if(!req.identity.branchId){
  await ensureChart(cid);
  const rec=await inventoryReconcile(cid,null);
  inventoryDifference=rec.difference;
  if(rec.difference!==0){
   const amount=Math.abs(rec.difference);
   await postJournal(req.identity,{description:`Inventory reconciliation adjustment (repair, stock ${rec.stockValue} vs GL ${rec.glBalance})`,sourceType:'inventory_reconcile',sourceId:randomUUID(),
    lines:rec.difference>0?[{code:'1200',debit:amount},{code:'4100',credit:amount}]:[{code:'5000',debit:amount},{code:'1200',credit:amount}]});
   created++;
  }
 }
 // Phase 3 retest: same alignment for AR (GL 1100 vs subledger).
 let arDifference=0;
 if(!req.identity.branchId){
  const arRec=await arReconcile(cid,null);
  arDifference=arRec.difference;
  if(arRec.difference!==0){
   const amount=Math.abs(arRec.difference);
   await postJournal(req.identity,{description:`AR reconciliation adjustment (repair, subledger ${arRec.subledger} vs GL ${arRec.glBalance})`,sourceType:'ar_reconcile',sourceId:randomUUID(),
    lines:arRec.difference>0?[{code:'1100',debit:amount},{code:'4100',credit:amount}]:[{code:'5000',debit:amount},{code:'1100',credit:amount}]});
   created++;
  }
 }
 res.json({ok:true,created,inventoryDifference,arDifference,message:created?`${created} missing journal entr${created===1?'y':'ies'} posted.`:'No missing journals — ledger already complete.'});
}catch(e){console.error('journal repair failed',e);res.status(500).json({error:'Could not repair journals.'})}});
app.post('/api/budgets',auth,permit('owner','admin','accountant'),async(req,res)=>{const p=z.object({accountId:z.string().uuid(),month:z.string().regex(/^\d{4}-\d{2}$/),amount:z.number().nonnegative().max(100000000)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter a valid month, account and budget amount.'});const a=await db.execute({sql:'SELECT id FROM accounts WHERE id=? AND company_id=?',args:[p.data.accountId,req.identity.companyId]});if(!a.rows.length)return res.status(400).json({error:'Choose an account in this workspace.'});try{await db.execute({sql:'INSERT INTO budgets(id,company_id,account_id,month,amount,created_by) VALUES(?,?,?,?,?,?) ON CONFLICT(company_id,account_id,month) DO UPDATE SET amount=excluded.amount',args:[randomUUID(),req.identity.companyId,p.data.accountId,p.data.month,cents(p.data.amount),req.identity.sub]});res.status(201).json({ok:true})}catch(e){res.status(500).json({error:'Could not save the budget.'})}});
app.get('/api/manufacturing/boms',auth,async(req,res)=>{const r=await db.execute({sql:`SELECT b.id,b.version,p.id AS product_id,p.name AS product_name,COUNT(c.id) AS component_count FROM bills_of_materials b JOIN products p ON p.id=b.product_id LEFT JOIN bom_components c ON c.bom_id=b.id WHERE b.company_id=? AND b.is_active=1 GROUP BY b.id ORDER BY p.name`,args:[req.identity.companyId]});res.json({boms:r.rows})});
app.post('/api/manufacturing/boms',auth,permit('owner','admin','manager'),async(req,res)=>{const p=z.object({productId:z.string().uuid(),components:z.array(z.object({productId:z.string().uuid(),quantity:z.number().positive().max(1000000)})).min(1).max(100)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Choose an output product and at least one component.'});const ids=[p.data.productId,...p.data.components.map(x=>x.productId)];if(new Set(ids).size!==ids.length)return res.status(400).json({error:'The output and component products must all be different.'});for(const productId of ids){const exists=await db.execute({sql:'SELECT id FROM products WHERE id=? AND company_id=?',args:[productId,req.identity.companyId]});if(!exists.rows.length)return res.status(400).json({error:'Every bill-of-material product must belong to this workspace.'})}const id=randomUUID();await db.batch([{sql:'INSERT INTO bills_of_materials(id,company_id,product_id,version,created_by) VALUES(?,?,?,\'1\',?)',args:[id,req.identity.companyId,p.data.productId,req.identity.sub]},...p.data.components.map(c=>({sql:'INSERT INTO bom_components(id,bom_id,product_id,quantity) VALUES(?,?,?,?)',args:[randomUUID(),id,c.productId,c.quantity]}))],'write');res.status(201).json({bom:{id,productId:p.data.productId}})});
app.get('/api/manufacturing/orders',auth,async(req,res)=>{const scope=branchClause(req.identity,'w.');const r=await db.execute({sql:`SELECT w.id,w.number,w.quantity,w.status,w.created_at,p.name AS product_name FROM work_orders w JOIN products p ON p.id=w.product_id WHERE w.company_id=?${scope.sql} ORDER BY w.created_at DESC`,args:[req.identity.companyId,...scope.args]});res.json({workOrders:r.rows})});
app.post('/api/manufacturing/orders',auth,permit('owner','admin','manager'),async(req,res)=>{const p=z.object({bomId:z.string().uuid(),quantity:z.number().positive().max(1000000)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Choose a bill of materials and positive production quantity.'});const b=await db.execute({sql:'SELECT id,product_id FROM bills_of_materials WHERE id=? AND company_id=? AND is_active=1',args:[p.data.bomId,req.identity.companyId]});if(!b.rows[0])return res.status(404).json({error:'Bill of materials not found.'});const warehouse=await ensureWarehouse(req.identity.companyId,req.identity.branchId||null),id=randomUUID(),number=await numberFor(req.identity.companyId,'work_orders','WO');await db.execute({sql:'INSERT INTO work_orders(id,company_id,branch_id,bom_id,product_id,warehouse_id,number,quantity,created_by) VALUES(?,?,?,?,?,?,?,?,?)',args:[id,req.identity.companyId,req.identity.branchId||null,b.rows[0].id,b.rows[0].product_id,warehouse.id,number,p.data.quantity,req.identity.sub]});res.status(201).json({workOrder:{id,number,status:'planned'}})});
app.post('/api/manufacturing/orders/:id/complete',auth,permit('owner','admin','manager'),async(req,res)=>{
 const p=z.object({serialNumbers:serialNumbersSchema,batchCode:z.string().trim().min(1).max(80).optional(),expiryDate:z.string().date().optional()}).safeParse(req.body||{});
 if(!p.success)return res.status(400).json({error:'Check the serial/batch details for the finished product.'});
 const scope=branchClause(req.identity),r=await db.execute({sql:`SELECT id,number,bom_id,product_id,warehouse_id,quantity,status,branch_id FROM work_orders WHERE id=? AND company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]}),wo=r.rows[0];
 if(!wo||!['planned','in_progress'].includes(wo.status))return res.status(404).json({error:'Open work order not found.'});
 const comps=await db.execute({sql:'SELECT c.product_id,c.quantity,pr.name AS product_name,pr.tracking_mode FROM bom_components c JOIN products pr ON pr.id=c.product_id WHERE c.bom_id=?',args:[wo.bom_id]});
 if(!comps.rows.length)return res.status(400).json({error:'This work order has no bill-of-material components.'});
 const warehouse=(await db.execute({sql:'SELECT id,name,branch_id FROM warehouses WHERE id=? AND company_id=?',args:[wo.warehouse_id,req.identity.companyId]})).rows[0]
  ||{id:wo.warehouse_id,name:'Warehouse',branch_id:wo.branch_id};
 const settings=await getCompanySettings(req.identity.companyId);
 const ops=[];let outputPlan=null,outputProduct=null;
 try{
  for(const c of comps.rows){
   const need=Number(c.quantity)*Number(wo.quantity);
   const stock=await db.execute({sql:'SELECT COALESCE(SUM(quantity),0) AS qty FROM stock_movements WHERE company_id=? AND product_id=? AND warehouse_id=?',args:[req.identity.companyId,c.product_id,wo.warehouse_id]});
   if(Number(stock.rows[0].qty)<need)return res.status(409).json({error:'Insufficient component stock to complete this work order.'});
   const component={id:c.product_id,name:c.product_name,tracking_mode:c.tracking_mode};
   const plan=await planConsumption(req.identity.companyId,warehouse,component,need,{},{purpose:'other',expiredBlocked:settings.expiredStockBlocked!==false});
   ops.push({sql:'INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,reference,created_by) VALUES(?,?,?,?,?,?,'+"'sale'"+',?,?,?)',args:[randomUUID(),req.identity.companyId,c.product_id,wo.warehouse_id,wo.branch_id,-need,`Consumed for ${wo.number}`,wo.number,req.identity.sub]},
    ...consumptionOps(req.identity,component,warehouse,plan,{kind:'manufacturing',sourceType:'work_order',sourceId:wo.id}));
  }
  outputProduct=(await db.execute({sql:'SELECT id,name,tracking_mode FROM products WHERE id=? AND company_id=?',args:[wo.product_id,req.identity.companyId]})).rows[0];
  outputPlan=await planReceiveTracking(req.identity.companyId,outputProduct,Number(wo.quantity),p.data);
 }catch(e){return res.status(e.status||400).json({error:e.message})}
 ops.push({sql:'INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,reference,created_by) VALUES(?,?,?,?,?,?,'+"'receipt'"+',?,?,?)',args:[randomUUID(),req.identity.companyId,wo.product_id,wo.warehouse_id,wo.branch_id,wo.quantity,`Produced by ${wo.number}`,wo.number,req.identity.sub]},
  ...receiveTrackingOps(req.identity,outputProduct,warehouse,Number(wo.quantity),outputPlan),
  {sql:'UPDATE work_orders SET status='+"'completed'"+',completed_at=CURRENT_TIMESTAMP WHERE id=? AND company_id=? AND status IN ('+"'planned','in_progress'"+')',args:[wo.id,req.identity.companyId]});
 await db.batch(ops,'write');
 // Phase 1 money P0: components leave at FIFO cost and finished units
 // enter at that same total cost, so stock value == GL before and after.
 let componentCost=0;
 for(const c of comps.rows){
  const prodCost=(await db.execute({sql:'SELECT cost_price FROM products WHERE id=? AND company_id=?',args:[c.product_id,req.identity.companyId]})).rows[0];
  componentCost+=await fifoConsume(req.identity.companyId,c.product_id,wo.warehouse_id,Number(c.quantity)*Number(wo.quantity),Number(prodCost?.cost_price||0));
 }
 await addCostLayerValue(req.identity.companyId,wo.product_id,wo.warehouse_id,Number(wo.quantity),componentCost,wo.number);
 res.json({ok:true,status:'completed',componentCost,tracking:receiveSummary(outputPlan,Number(wo.quantity))});
});
app.get('/api/quality/checks',auth,async(req,res)=>{const scope=branchClause(req.identity,'q.');const r=await db.execute({sql:`SELECT q.*,u.name AS inspector_name FROM quality_checks q LEFT JOIN users u ON u.id=q.inspected_by WHERE q.company_id=?${scope.sql} ORDER BY q.created_at DESC LIMIT 200`,args:[req.identity.companyId,...scope.args]});res.json({checks:r.rows})});
app.post('/api/quality/checks',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{const p=z.object({subjectType:z.enum(['product','work_order','purchase_order']),subjectId:z.string().uuid(),result:z.enum(['pass','fail','conditional']),details:z.string().trim().min(2).max(1000)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter a valid inspection result and details.'});const table={product:'products',work_order:'work_orders',purchase_order:'purchase_orders'}[p.data.subjectType],scope=p.data.subjectType==='product'?{sql:'',args:[]}:branchClause(req.identity),found=await db.execute({sql:`SELECT id FROM ${table} WHERE id=? AND company_id=?${scope.sql}`,args:[p.data.subjectId,req.identity.companyId,...scope.args]});if(!found.rows.length)return res.status(404).json({error:'Inspection subject not found in this workspace or branch.'});const id=randomUUID();await db.execute({sql:'INSERT INTO quality_checks(id,company_id,branch_id,subject_type,subject_id,result,details,inspected_by) VALUES(?,?,?,?,?,?,?,?)',args:[id,req.identity.companyId,req.identity.branchId||null,p.data.subjectType,p.data.subjectId,p.data.result,p.data.details,req.identity.sub]});res.status(201).json({check:{id,...p.data}})});
app.get('/api/maintenance',auth,async(req,res)=>{const scope=branchClause(req.identity,'m.');const r=await db.execute({sql:`SELECT m.id,m.title,m.note,m.status,m.scheduled_for,m.created_at,e.name AS equipment_name FROM maintenance_orders m JOIN equipment e ON e.id=m.equipment_id AND e.company_id=m.company_id WHERE m.company_id=?${scope.sql} ORDER BY m.scheduled_for`,args:[req.identity.companyId,...scope.args]});res.json({maintenance:r.rows})});
app.get('/api/maintenance/equipment',auth,async(req,res)=>{const scope=branchClause(req.identity);const r=await db.execute({sql:`SELECT id,name,serial_number,location FROM equipment WHERE company_id=? AND is_active=1${scope.sql} ORDER BY name`,args:[req.identity.companyId,...scope.args]});res.json({equipment:r.rows})});
app.post('/api/maintenance/equipment',auth,permit('owner','admin','manager'),async(req,res)=>{const p=z.object({name:z.string().trim().min(2).max(160),serialNumber:z.string().trim().max(120).optional(),location:z.string().trim().max(160).optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter an equipment name.'});const id=randomUUID();await db.execute({sql:'INSERT INTO equipment(id,company_id,branch_id,name,serial_number,location) VALUES(?,?,?,?,?,?)',args:[id,req.identity.companyId,req.identity.branchId||null,p.data.name,p.data.serialNumber||'',p.data.location||'']});res.status(201).json({equipment:{id,...p.data}})});
app.post('/api/maintenance',auth,permit('owner','admin','manager'),async(req,res)=>{const p=z.object({equipmentId:z.string().uuid(),title:z.string().trim().min(2).max(180),note:z.string().trim().max(1000).optional(),scheduledFor:z.string().date()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Enter valid equipment, task and scheduled date.'});const scope=branchClause(req.identity),e=await db.execute({sql:`SELECT id,branch_id FROM equipment WHERE id=? AND company_id=? AND is_active=1${scope.sql}`,args:[p.data.equipmentId,req.identity.companyId,...scope.args]});if(!e.rows[0])return res.status(404).json({error:'Equipment not found in this workspace or branch.'});const id=randomUUID();await db.execute({sql:'INSERT INTO maintenance_orders(id,company_id,branch_id,equipment_id,title,note,scheduled_for,created_by) VALUES(?,?,?,?,?,?,?,?)',args:[id,req.identity.companyId,e.rows[0].branch_id,p.data.equipmentId,p.data.title,p.data.note||'',p.data.scheduledFor,req.identity.sub]});res.status(201).json({maintenance:{id,...p.data,status:'scheduled'}})});
app.patch('/api/maintenance/:id',auth,permit('owner','admin','manager'),async(req,res)=>{const p=z.object({status:z.enum(['scheduled','in_progress','completed','cancelled'])}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Choose a valid maintenance status.'});const scope=branchClause(req.identity),r=await db.execute({sql:`UPDATE maintenance_orders SET status=?,completed_at=CASE WHEN ?='completed' THEN CURRENT_TIMESTAMP ELSE completed_at END WHERE id=? AND company_id=?${scope.sql}`,args:[p.data.status,p.data.status,req.params.id,req.identity.companyId,...scope.args]});if(!r.rowsAffected)return res.status(404).json({error:'Maintenance task not found.'});res.json({ok:true})});
app.get('/api/inventory/scan/:code',auth,async(req,res)=>{const result=await db.execute({sql:'SELECT id,name,sku,barcode,unit,sale_price,tracking_mode FROM products WHERE company_id=? AND is_active=1 AND (barcode=? OR sku=?) LIMIT 1',args:[req.identity.companyId,req.params.code,req.params.code]});const p=result.rows[0];if(!p)return res.status(404).json({error:'No active product matches this barcode or SKU.'});const scope=branchClause(req.identity,'w.');const qty=await db.execute({sql:`SELECT COALESCE(SUM(sm.quantity),0) AS on_hand FROM stock_movements sm JOIN warehouses w ON w.id=sm.warehouse_id WHERE sm.company_id=? AND sm.product_id=?${scope.sql}`,args:[req.identity.companyId,p.id,...scope.args]});res.json({product:{...p,on_hand:qty.rows[0].on_hand}})});
app.post('/api/inventory/transfers',auth,permit('owner','admin','manager'),async(req,res)=>{
 const p=z.object({productId:z.string().uuid(),fromWarehouseId:z.string().uuid(),toWarehouseId:z.string().uuid(),quantity:z.number().positive().max(100000000),
  serialNumbers:serialNumbersSchema,batchAllocations:batchAllocationsSchema}).safeParse(req.body);
 if(!p.success||p.data?.fromWarehouseId===p.data?.toWarehouseId)return res.status(400).json({error:'Choose different warehouses and a positive transfer quantity.'});
 const scope=branchClause(req.identity),
  a=await db.execute({sql:`SELECT id,name,branch_id FROM warehouses WHERE id=? AND company_id=? AND is_active=1${scope.sql}`,args:[p.data.fromWarehouseId,req.identity.companyId,...scope.args]}),
  b=await db.execute({sql:`SELECT id,name,branch_id FROM warehouses WHERE id=? AND company_id=? AND is_active=1${scope.sql}`,args:[p.data.toWarehouseId,req.identity.companyId,...scope.args]});
 if(!a.rows[0]||!b.rows[0])return res.status(400).json({error:'Choose two active warehouses available to your role.'});
 const product=(await db.execute({sql:'SELECT id,name,tracking_mode FROM products WHERE id=? AND company_id=? AND is_active=1',args:[p.data.productId,req.identity.companyId]})).rows[0];
 if(!product)return res.status(404).json({error:'Product not found in this workspace.'});
 const stock=await db.execute({sql:'SELECT COALESCE(SUM(quantity),0) AS qty FROM stock_movements WHERE company_id=? AND product_id=? AND warehouse_id=?',args:[req.identity.companyId,p.data.productId,p.data.fromWarehouseId]});
 if(Number(stock.rows[0].qty)<p.data.quantity)return res.status(409).json({error:'The source warehouse does not have enough stock.'});
 let trackingPlan;
 try{trackingPlan=await planConsumption(req.identity.companyId,a.rows[0],product,p.data.quantity,
   {serialNumbers:p.data.serialNumbers,batchAllocations:p.data.batchAllocations},{purpose:'transfer'})}
 catch(e){return res.status(e.status||400).json({error:e.message})}
 const ref=`TR-${randomBytes(4).toString('hex').toUpperCase()}`;
 await db.batch([
  {sql:'INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,reference,created_by) VALUES(?,?,?,?,?,?,'+"'transfer_out'"+',?,?,?)',
   args:[randomUUID(),req.identity.companyId,product.id,a.rows[0].id,a.rows[0].branch_id,-p.data.quantity,`Transfer ${ref}`,ref,req.identity.sub]},
  {sql:'INSERT INTO stock_movements(id,company_id,product_id,warehouse_id,branch_id,quantity,kind,note,reference,created_by) VALUES(?,?,?,?,?,?,'+"'transfer_in'"+',?,?,?)',
   args:[randomUUID(),req.identity.companyId,product.id,b.rows[0].id,b.rows[0].branch_id,p.data.quantity,`Transfer ${ref}`,ref,req.identity.sub]},
  ...transferTrackingOps(req.identity,product,a.rows[0],b.rows[0],trackingPlan,ref)],'write');
 // Phase 1 money P0: FIFO layers travel with the units; company GL total
 // is unchanged (same 1200 account), so no journal, but per-warehouse
 // valuation must follow the physical stock.
 const prodCost=(await db.execute({sql:'SELECT cost_price FROM products WHERE id=? AND company_id=?',args:[product.id,req.identity.companyId]})).rows[0];
 const movedValue=await fifoConsume(req.identity.companyId,product.id,a.rows[0].id,p.data.quantity,Number(prodCost?.cost_price||0));
 await addCostLayerValue(req.identity.companyId,product.id,b.rows[0].id,p.data.quantity,movedValue,ref);
 res.status(201).json({ok:true,reference:ref,trackingMode:trackingModeOf(product),tracking:consumptionSummary(trackingPlan)});
});
app.get('/api/inbox',auth,async(req,res)=>{await sweepInvoiceReminders(req.identity.companyId).catch(e=>console.error('reminder sweep failed',e));const scope=branchClause(req.identity,'t.');const r=await db.execute({sql:`SELECT t.id,t.channel,t.subject,t.status,t.updated_at,c.name AS contact_name,(SELECT body FROM inbox_messages m WHERE m.thread_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS last_message FROM inbox_threads t LEFT JOIN contacts c ON c.id=t.contact_id AND c.company_id=t.company_id WHERE t.company_id=?${scope.sql} ORDER BY t.updated_at DESC LIMIT 200`,args:[req.identity.companyId,...scope.args]});res.json({threads:r.rows,providerConnected:false})});
app.post('/api/inbox/threads',auth,permit('owner','admin','manager','sales','member'),async(req,res)=>{const p=z.object({contactId:z.string().uuid().nullable().optional(),subject:z.string().trim().max(160).optional(),body:z.string().trim().min(1).max(4000)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Add a message to start the conversation.'});if(!await contactBelongs(req.identity.companyId,p.data.contactId,req.identity))return res.status(400).json({error:'Choose a customer from this workspace.'});const id=randomUUID();await db.batch([{sql:'INSERT INTO inbox_threads(id,company_id,branch_id,contact_id,channel,subject,assigned_to) VALUES(?,?,?, ?,\'manual\',?,?)',args:[id,req.identity.companyId,req.identity.branchId||null,p.data.contactId||null,p.data.subject||null,req.identity.sub]},{sql:'INSERT INTO inbox_messages(id,thread_id,sender_type,sender_id,body) VALUES(?,?,\'staff\',?,?)',args:[randomUUID(),id,req.identity.sub,p.data.body]}],'write');res.status(201).json({thread:{id,channel:'manual',status:'open',body:p.data.body}})});
app.post('/api/inbox/threads/:id/messages',auth,permit('owner','admin','manager','sales','member'),async(req,res)=>{const p=z.object({body:z.string().trim().min(1).max(4000)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Message cannot be empty.'});const scope=branchClause(req.identity);const t=await db.execute({sql:`SELECT id FROM inbox_threads WHERE id=? AND company_id=?${scope.sql}`,args:[req.params.id,req.identity.companyId,...scope.args]});if(!t.rows.length)return res.status(404).json({error:'Conversation not found.'});await db.batch([{sql:'INSERT INTO inbox_messages(id,thread_id,sender_type,sender_id,body) VALUES(?,?,\'staff\',?,?)',args:[randomUUID(),req.params.id,req.identity.sub,p.data.body]},{sql:'UPDATE inbox_threads SET updated_at=CURRENT_TIMESTAMP WHERE id=?',args:[req.params.id]}],'write');res.status(201).json({ok:true})});
app.get('/api/crm/overview',auth,async(req,res)=>{try{res.json(await overviewFor(req.identity))}catch(e){console.error('overview failed',e);res.status(500).json({error:'Could not load workspace overview.'})}});


// ZATCA VAT summary: output VAT collected on invoices less VAT reversed
// by credit notes = amount payable to ZATCA for the period (filed/paid by
// the company through the ZATCA portal; not auto-transferred).
// Phase 2: AR aging — pending customer balances by due-date bucket.
// Void invoices excluded; pending derived from payments/credits.
// No due date (or not yet due) = current. Buckets: current, 1-30,
// 31-60, 61-90, 90+ days overdue.
app.get('/api/reports/ar-aging',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{
 try{
  const scope=branchClause(req.identity,'i.');
  const r=await db.execute({sql:`SELECT i.id,i.number,i.contact_id,i.due_date,i.created_at,i.currency,${pendingDerivedSql('i')} AS balance,c.name AS contact_name,c.credit_limit,CASE WHEN i.due_date IS NULL OR julianday(date('now'))-julianday(i.due_date)<=0 THEN 'current' WHEN julianday(date('now'))-julianday(i.due_date)<=30 THEN '1-30' WHEN julianday(date('now'))-julianday(i.due_date)<=60 THEN '31-60' WHEN julianday(date('now'))-julianday(i.due_date)<=90 THEN '61-90' ELSE '90+' END AS bucket,CAST(MAX(0,julianday(date('now'))-julianday(COALESCE(i.due_date,date('now')))) AS INTEGER) AS days_overdue FROM invoices i LEFT JOIN contacts c ON c.id=i.contact_id AND c.company_id=i.company_id WHERE i.company_id=? AND i.status!='void' AND ${pendingDerivedSql('i')}>0${scope.sql} ORDER BY i.due_date IS NULL,i.due_date,i.created_at`,args:[req.identity.companyId,...scope.args]});
  const buckets={current:0,'1-30':0,'31-60':0,'61-90':0,'90+':0};
  const byCustomer=new Map();
  for(const inv of r.rows){
   const balance=Number(inv.balance);buckets[inv.bucket]+=balance;
   const key=inv.contact_id||'walk-in';
   const cur=byCustomer.get(key)||{contactId:inv.contact_id||null,contactName:inv.contact_name||'Walk-in customer',creditLimit:Number(inv.credit_limit||0),total:0,invoiceCount:0,buckets:{current:0,'1-30':0,'31-60':0,'61-90':0,'90+':0}};
   cur.total+=balance;cur.invoiceCount++;cur.buckets[inv.bucket]+=balance;byCustomer.set(key,cur);
  }
  res.json({invoices:r.rows.map(x=>({...x,balance:Number(x.balance),days_overdue:Number(x.days_overdue)})),buckets,total:Object.values(buckets).reduce((n,x)=>n+x,0),customers:[...byCustomer.values()].sort((a,b)=>b.total-a.total)});
 }catch(e){console.error('ar aging failed',e);res.status(500).json({error:'Could not load the AR aging report.'})}
});
app.get('/api/reports/vat-summary',auth,permit('owner','admin','manager','accountant'),async(req,res)=>{
 try{
  const from=/^\d{4}-\d{2}-\d{2}$/.test(req.query.from||'')?req.query.from:'0000-01-01';
  const to=/^\d{4}-\d{2}-\d{2}$/.test(req.query.to||'')?req.query.to:'9999-12-31';
  const scope=branchClause(req.identity,'i.');
  const inv=await db.execute({sql:`SELECT COUNT(*) AS invoice_count,COALESCE(SUM(i.subtotal-i.discount+i.delivery_charges),0) AS net_sales,COALESCE(SUM(i.tax),0) AS output_vat,COALESCE(SUM(i.total),0) AS gross_total FROM invoices i WHERE i.company_id=? AND i.status<>'void' AND date(i.created_at) BETWEEN ? AND ?${scope.sql}`,args:[req.identity.companyId,from,to,...scope.args]});
  const cnScope=branchClause(req.identity,'c.');
  const cn=await db.execute({sql:`SELECT COUNT(*) AS credit_note_count,COALESCE(SUM(c.tax_amount),0) AS credit_vat FROM credit_notes c WHERE c.company_id=? AND date(c.created_at) BETWEEN ? AND ?${cnScope.sql}`,args:[req.identity.companyId,from,to,...cnScope.args]});
  const byBranch=await db.execute({sql:`SELECT i.branch_id,b.name AS branch_name,COUNT(*) AS invoice_count,COALESCE(SUM(i.tax),0) AS output_vat,COALESCE(SUM(i.total),0) AS gross_total FROM invoices i LEFT JOIN branches b ON b.id=i.branch_id WHERE i.company_id=? AND i.status<>'void' AND date(i.created_at) BETWEEN ? AND ?${scope.sql} GROUP BY i.branch_id,b.name ORDER BY output_vat DESC`,args:[req.identity.companyId,from,to,...scope.args]});
  const billScope=branchClause(req.identity,'b.');
  const bills=await db.execute({sql:`SELECT COUNT(*) AS bill_count,COALESCE(SUM(b.subtotal),0) AS net_purchases,COALESCE(SUM(b.input_vat),0) AS input_vat FROM supplier_bills b WHERE b.company_id=? AND b.status<>'void' AND date(b.created_at) BETWEEN ? AND ?${billScope.sql}`,args:[req.identity.companyId,from,to,...billScope.args]});
  const settings=await getCompanySettings(req.identity.companyId);
  const outputVat=Number(inv.rows[0].output_vat),creditVat=Number(cn.rows[0].credit_vat),inputVat=Number(bills.rows[0].input_vat);
  res.json({vatSummary:{from,to,zatcaEnabled:settings.zatcaEnabled,vatNumber:settings.vatNumber,rateBps:settings.zatcaRateBps,
   invoiceCount:Number(inv.rows[0].invoice_count),netSales:Number(inv.rows[0].net_sales),outputVat,grossTotal:Number(inv.rows[0].gross_total),
   creditNoteCount:Number(cn.rows[0].credit_note_count),creditVat,billCount:Number(bills.rows[0].bill_count),netPurchases:Number(bills.rows[0].net_purchases),inputVat,vatPayable:outputVat-creditVat-inputVat,netVatPayable:outputVat-creditVat-inputVat,
   byBranch:byBranch.rows.map(r=>({branchId:r.branch_id,branchName:r.branch_name||'Main',invoiceCount:Number(r.invoice_count),outputVat:Number(r.output_vat),grossTotal:Number(r.gross_total)}))}});
 }catch(e){console.error('vat summary failed',e);res.status(500).json({error:'Could not load the VAT summary.'})}
});
registerPhaseA(app,{auth,permit,branchClause,postJournal,ensureWarehouse,getCompanySettings,numberFor});
registerPhaseB(app,{auth,permit,branchClause,createDocument,numberFor});
registerPhaseC(app,{auth,permit,branchClause,postJournal,getCompanySettings,numberFor,tokenFor});
registerStorefronts(app,{auth,getCompanySettings,createDocument});
registerPhaseF(app,{auth,permit});
registerPhaseL(app,{auth,permit,branchClause});
registerPhaseN(app,{auth,branchClause});
registerPhaseQ(app,{auth,permit,branchClause,createDocument,getCompanySettings,numberFor});
registerInstallments(app,{auth,permit,branchClause,postJournal,getCompanySettings});
registerTracking(app,{auth,permit,branchClause});
registerCommissions(app,{auth,permit,branchClause});
registerHrSaudi(app,{auth,permit,branchClause});
registerOnlinePayments(app,{auth,permit,branchClause,createDocument,getCompanySettings,postJournal});
registerZatcaPhase2(app,{auth,permit,branchClause,getCompanySettings,notifyRoles,audit});
registerBackup(app,{auth,permit});
registerCompanyDedupe(app,{auth,db,recordActivity,settingsCache});
app.use('/api',(req,res)=>res.status(404).json({error:'API route not found.'}));
app.use((err,req,res,next)=>{console.error('unhandled API error',err);res.status(500).json({error:'Something went wrong. Please try again.'})});
await initializeDatabase();
if(process.env.NODE_ENV==='production'&&!process.env.VERCEL){const {fileURLToPath}=await import('node:url');const {join}=await import('node:path');const root=fileURLToPath(new URL('../dist/',import.meta.url));app.use(express.static(root,{maxAge:'1y',immutable:true,setHeaders:(res,p)=>{if(p.endsWith('index.html')||p.endsWith('sw.js')||p.endsWith('manifest.webmanifest'))res.set('Cache-Control','no-cache')}}));app.get('*',(req,res)=>res.sendFile(join(root,'index.html')))}
export { app };
export default app;
if(!process.env.VERCEL)app.listen(port,()=>console.log(`Fieldnote API listening on :${port}`));
