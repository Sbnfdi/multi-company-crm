import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ViewErrorBoundary, lazyWithRetry } from './ErrorBoundary.jsx';
const OrbitalScene = lazyWithRetry(() => import('./OrbitalScene.jsx'));
const OverviewGraphs = lazyWithRetry(() => import('./OverviewGraphs.jsx'));
import { Activity, ArrowDownRight, ArrowRight, ArrowUpRight, Bell, Building2, CalendarCheck, Check, ChevronDown, ContactRound, FileText, Gauge, Globe2, LayoutGrid, LockKeyhole, LogOut, MessageSquareText, Plus, ReceiptText, Search, Settings2, ShoppingBag, Users, Warehouse, Package, ScanLine, Wallet, BookOpen, BarChart3, Factory, ClipboardCheck, Truck, Wrench, Repeat, CalendarRange, ChevronsUpDown, Megaphone, Zap, FolderKanban, LifeBuoy, UserRound, Banknote, FolderOpen, Store, Stamp, PlugZap, Printer } from 'lucide-react';
import { readJsonResponse } from './api.js';
import { cacheKey, cacheGet, cacheSet, cacheInvalidate, cacheClear, dedupe, optimisticInsert, optimisticReplace, optimisticRemove, shellLoad, shellSave, storageGet, storageSet, storageRemove } from './cache.js';
// Phase J: heavy module screens load on demand, not with the shell.
const lazyNamed=(loader,name)=>lazyWithRetry(()=>loader().then(m=>({default:m[name]})));
const CompanySettings=lazyWithRetry(()=>import('./CompanySettings.jsx'));
const DocumentPreview=lazyNamed(()=>import('./CompanySettings.jsx'),'DocumentPreview');
import { translator, applyLanguage } from './i18n.js';
import { alertDialog, confirmDialog, promptDialog, HoldConfirmButton } from './ConfirmDialog.jsx';
import { BarcodeLabelModal } from './BarcodeLabels.jsx';
import CompanyDedupe from './CompanyDedupe.jsx';
import { formatRiyadhDateTime, riyadhDateKey } from './riyadh-time.js';
import { offlineScope, isUnsynced, buildOfflineSale, enqueueSale, listQueue, removeSale, clearScope, saveCatalog, loadCatalog, syncQueue, printReceipt, registerServiceWorker, deviceId } from './offline-pos.js';
const NotificationsBell=lazyNamed(()=>import('./PhaseA.jsx'),'NotificationsBell');
const CameraScan=lazyNamed(()=>import('./PhaseA.jsx'),'CameraScan');
const Operations=lazyNamed(()=>import('./PhaseA.jsx'),'Operations');
const Contracts=lazyNamed(()=>import('./PhaseB.jsx'),'Contracts');
const Rentals=lazyNamed(()=>import('./PhaseB.jsx'),'Rentals');
const Campaigns=lazyNamed(()=>import('./PhaseB.jsx'),'Campaigns');
const Automation=lazyNamed(()=>import('./PhaseB.jsx'),'Automation');
const Projects=lazyNamed(()=>import('./PhaseB.jsx'),'Projects');
const Helpdesk=lazyNamed(()=>import('./PhaseB.jsx'),'Helpdesk');
const Employees=lazyNamed(()=>import('./PhaseC.jsx'),'Employees');
const Payroll=lazyNamed(()=>import('./PhaseC.jsx'),'Payroll');
const Documents=lazyNamed(()=>import('./PhaseC.jsx'),'Documents');
const Storefront=lazyNamed(()=>import('./Storefronts.jsx'),'StorefrontManager');
const Approvals=lazyNamed(()=>import('./PhaseC.jsx'),'Approvals');
const Integrations=lazyNamed(()=>import('./PhaseC.jsx'),'Integrations');
const RecurringInvoices=lazyWithRetry(()=>import('./RecurringInvoices.jsx'));
const TrackingPanel=lazyWithRetry(()=>import('./Tracking.jsx'));
const InstallmentsReport=lazyWithRetry(()=>import('./Installments.jsx'));
const InstallmentPlanPanel=lazyNamed(()=>import('./Installments.jsx'),'InstallmentPlanPanel');
const Commissions=lazyWithRetry(()=>import('./Commissions.jsx'));
import { CreditNoteButton, ExportCsvButton, DrawerPanel } from './MoneyActions.jsx';
import { hydrateDocVat, applyInvoiceMoney, applyInvoiceMoneyToList, adjustOverviewMoney, normalizeDocRow, settingsVatRateBps } from './ui-sync.js';
const CommissionLeaderboard=lazyNamed(()=>import('./Commissions.jsx'),'CommissionLeaderboard');

const nav=[['Overview',Gauge],['Contacts',ContactRound],['Follow-ups',CalendarCheck],['Opportunities',LayoutGrid],['Quotes',FileText],['Invoices',ReceiptText],['Inbox',MessageSquareText],['Inventory',Package],['Purchasing',Truck],['Supplier bills',FileText],['Expenses',Wallet],['Accounting',BookOpen],['Reports',BarChart3],['Manufacturing',Factory],['Quality & maintenance',ClipboardCheck],['Point of sale',ShoppingBag],['Operations',Activity],['Contracts',Repeat],['Rentals',CalendarRange],['Campaigns',Megaphone],['Automation',Zap],['Projects',FolderKanban],['Helpdesk',LifeBuoy],['Employees',UserRound],['Payroll',Banknote],['Commissions',Banknote],['Documents',FolderOpen],['Storefront',Store],['Approvals',Stamp],['Integrations',PlugZap],['Companies & branches',Building2],['Settings',Settings2]];
const navModule={Contacts:'crm','Follow-ups':'crm',Opportunities:'crm',Quotes:'quotes',Invoices:'invoices',Inbox:'inbox',Inventory:'inventory',Purchasing:'purchasing','Supplier bills':'purchasing',Expenses:'expenses',Accounting:'accounting',Reports:'accounting',Manufacturing:'manufacturing','Quality & maintenance':'quality','Point of sale':'pos',Operations:'operations',Contracts:'contracts',Rentals:'rentals',Campaigns:'campaigns',Automation:'automation',Projects:'projects',Helpdesk:'helpdesk',Employees:'hr',Payroll:'payroll',Commissions:'commissions',Documents:'documents',Storefront:'storefront',Approvals:'approvals',Integrations:'integrations'};
const navGroups=[['Workspace',['Overview','Inbox','Operations']],['Sell',['Contacts','Follow-ups','Opportunities','Quotes','Invoices','Point of sale','Contracts','Rentals','Campaigns','Automation']],['Operate',['Inventory','Purchasing','Supplier bills','Manufacturing','Quality & maintenance','Projects','Helpdesk']],['Finance',['Expenses','Accounting']],['People & documents',['Employees','Payroll','Commissions','Documents']],['Company',['Storefront','Approvals','Integrations','Companies & branches']]];
const navGroupIcons={Workspace:LayoutGrid,Sell:ShoppingBag,Operate:Warehouse,Finance:Wallet,'People & documents':Users,Company:Building2};
const landingByRole={owner:'Overview',admin:'Overview',manager:'Overview',cashier:'Point of sale',hr:'Employees',accountant:'Accounting',sales:'Opportunities',viewer:'Overview',member:'Overview'};
const defaultSettings={displayName:'',logoDataUrl:null,primaryColor:'#405c3d',accentColor:'#c5dda9',language:'en',currencyCode:'SAR',currencySymbol:'ر.س',dateFormat:'DD MMM YYYY',invoiceFooter:'',taxLabel:'Tax',address:'',phone:'',email:'',website:'',taxRateBps:0,poApprovalThresholdCents:0,expensePolicy:{},zatcaEnabled:true,vatNumber:'',sellerLegalName:'',crNumber:'',iban:'',zatcaRateBps:1500,pricesIncludeVat:false,paymentCountdownEnabled:true,paymentCountdownValue:7,paymentCountdownUnit:'days',paymentAutoWhatsapp:true,paymentReminderTemplate:'',paymentRepeatDays:0,paymentRepeatMax:0,expiredStockBlocked:true};
let activeSettings=defaultSettings;
const money=(n,currency)=>{const code=currency||activeSettings.currencyCode||'SAR';try{return new Intl.NumberFormat(activeSettings.language||undefined,{style:'currency',currency:code,maximumFractionDigits:2}).format((Number(n)||0)/100)}catch{return `${activeSettings.currencySymbol||code} ${((Number(n)||0)/100).toFixed(2)}`}};
const date=s=>{if(!s)return '—';const d=new Date(`${String(s).slice(0,10)}T00:00:00`);if(Number.isNaN(d.getTime()))return '—';const dd=String(d.getDate()).padStart(2,'0'),mm=String(d.getMonth()+1).padStart(2,'0'),yyyy=d.getFullYear(),mon=d.toLocaleDateString(activeSettings.language||undefined,{month:'short'});return {'DD MMM YYYY':`${dd} ${mon} ${yyyy}`,'DD/MM/YYYY':`${dd}/${mm}/${yyyy}`,'MM/DD/YYYY':`${mm}/${dd}/${yyyy}`,'YYYY-MM-DD':`${yyyy}-${mm}-${dd}`}[activeSettings.dateFormat]||`${dd} ${mon} ${yyyy}`};
const statusColor=s=>({lead:'new-lead',qualified:'qualified',customer:'customer',inactive:'inactive',proposal:'proposal',negotiation:'negotiation',won:'won',lost:'lost',draft:'draft',sent:'proposal',accepted:'won',declined:'lost',converted:'converted',unpaid:'unpaid',partial:'negotiation',paid:'won',open:'qualified',pending:'proposal',approved:'won',rejected:'lost',ordered:'proposal',received:'converted',planned:'draft',scheduled:'proposal',in_progress:'negotiation',completed:'won',cancelled:'inactive',closed:'inactive'}[String(s||'').toLowerCase()]||'new-lead');
const titleCase=s=>String(s||'').replaceAll('_',' ').replace(/\b\w/g,x=>x.toUpperCase());
// Money inputs: digits + one dot + max 2 decimals, so a float like
// 64.9800033 can never be typed/pasted into a payment field.
const sanitizeMoneyInput=v=>{let s=String(v??'').replace(/[^0-9.]/g,'');const i=s.indexOf('.');if(i>=0)s=s.slice(0,i+1)+s.slice(i+1).replaceAll('.','').slice(0,2);return s};
const round2=v=>Math.round(Number(v||0)*100)/100;
// Incl-VAT document total mirroring server computeDocumentTax for the
// single-line create form, so SALE/INVOICE TOTAL matches the issued
// invoice (ex-VAT subtotal + VAT line shown separately in the modal).
const docTotals=(settings,quantity,unitPrice)=>{
 const qty=Number(quantity||0),priceCents=Math.round(Number(unitPrice||0)*100);
 const entered=Math.round(qty*priceCents);
 const rateBps=settings?.zatcaEnabled!==false?Number(settings?.zatcaRateBps??1500):Number(settings?.taxRateBps||0);
 const inclusive=!!settings?.pricesIncludeVat&&settings?.zatcaEnabled!==false;
 if(inclusive&&rateBps>0){const net=Math.round(entered*10000/(10000+rateBps));return{subtotal:net,tax:entered-net,total:entered,rateBps,inclusive:true}}
 const tax=Math.round(entered*rateBps/10000);
 return{subtotal:entered,tax,total:entered+tax,rateBps,inclusive:false};
};
const plusDaysISO=n=>riyadhDateKey(new Date(Date.now()+n*86400000)); // payment due dates are Riyadh business dates
// Phase 2: multi-line totals mirroring server computeDocumentTax.
// Line prices/discounts/delivery are entered in the price basis
// (gross when prices include VAT, net otherwise); returned
// subtotal/discount/delivery are net ex-VAT cents.
const docTotalsLines=(settings,lines,discountInput,deliveryInput)=>{
 const rateBps=settings?.zatcaEnabled!==false?Number(settings?.zatcaRateBps??1500):Number(settings?.taxRateBps||0);
 const inclusive=!!settings?.pricesIncludeVat&&settings?.zatcaEnabled!==false;
 const toNet=c=>inclusive&&rateBps>0?Math.round(c*10000/(10000+rateBps)):c;
 let subtotal=0,lineDiscountTotal=0,enteredSubtotal=0,enteredLineDiscount=0;
 const rows=(lines||[]).map(l=>{
  const entered=Math.round(Number(l.quantity||0)*Math.round(Number(l.unitPrice||0)*100));
  const enteredDiscount=Math.min(entered,Math.round(Number(l.discount||0)*100));
  enteredSubtotal+=entered;enteredLineDiscount+=enteredDiscount;
  const net=toNet(entered),netDiscount=toNet(enteredDiscount);
  subtotal+=net;lineDiscountTotal+=netDiscount;
  return{entered,enteredDiscount,net,netDiscount,after:net-netDiscount,tax:0};
 });
 const enteredDocDiscount=Math.min(Math.max(0,enteredSubtotal-enteredLineDiscount),Math.round(Number(discountInput||0)*100));
 const documentDiscount=Math.min(Math.max(0,subtotal-lineDiscountTotal),toNet(enteredDocDiscount));
 const enteredDelivery=Math.round(Number(deliveryInput||0)*100);
 const deliveryCharges=toNet(enteredDelivery);
 // Allocate document discount pro-rata (remainder on last line), then
 // VAT per line on the discounted net amount — same as the server.
 const afterTotal=rows.reduce((n,r)=>n+r.after,0);let allocated=0;
 rows.forEach((r,i)=>{r.share=i===rows.length-1?documentDiscount-allocated:(afterTotal>0?Math.round(documentDiscount*r.after/afterTotal):0);allocated+=r.share});
 const deliveryVat=inclusive&&rateBps>0?enteredDelivery-deliveryCharges:Math.round(deliveryCharges*rateBps/10000);
 let tax=deliveryVat;
 for(const r of rows){const taxable=Math.max(0,r.after-r.share);r.tax=inclusive&&rateBps>0?Math.round((r.entered-r.enteredDiscount)*(rateBps/(10000+rateBps))*((r.after-r.share)/Math.max(1,r.after))):Math.round(taxable*rateBps/10000);tax+=r.tax}
 const discount=lineDiscountTotal+documentDiscount;
 const total=subtotal-discount+deliveryCharges+tax;
 return{subtotal,lineDiscountTotal,documentDiscount,discount,deliveryCharges,deliveryVat,tax,total,rateBps,inclusive,rows};
};
// Phase 2: PO/bill lines are net ex-VAT.
const buyTotalsLines=(lines,discountInput,deliveryInput)=>{
 let subtotal=0,lineDiscountTotal=0;
 const rows=(lines||[]).map(l=>{const gross=Math.round(Number(l.quantity||0)*Math.round(Number(l.unitCost||0)*100));const discount=Math.min(gross,Math.round(Number(l.discount||0)*100));subtotal+=gross;lineDiscountTotal+=discount;return{gross,discount,net:gross-discount}});
 const documentDiscount=Math.min(Math.max(0,subtotal-lineDiscountTotal),Math.round(Number(discountInput||0)*100));
 const deliveryCharges=Math.round(Number(deliveryInput||0)*100);
 const discount=lineDiscountTotal+documentDiscount;
 return{subtotal,lineDiscountTotal,documentDiscount,discount,deliveryCharges,total:subtotal-discount+deliveryCharges,rows};
};
const blankLine=()=>({productId:'',description:'',quantity:'1',unitPrice:'',unitCost:'',discount:'',serialNumbers:'',batchOverrideId:''});
const sellerMissingList=settings=>[
 ...(settings?.zatcaEnabled!==false&&!/^3\d{13}3$/.test(settings?.vatNumber||'')?['VAT number (15 digits, starts/ends 3)']:[]),
 ...(!settings?.sellerLegalName?['seller legal name']:[]),
 ...(!/^\d{10}$/.test(settings?.crNumber||'')?['CR number (10 digits)']:[]),...(!settings?.address?['address']:[]),
 ...(!/^SA\d{22}$/.test(String(settings?.iban||'').replace(/\s+/g,''))?['IBAN (valid Saudi IBAN)']:[]),
];
const blankForm={installmentEnabled:false,installmentCount:'4',installmentFrequency:'monthly',installmentFirstDue:plusDaysISO(30),name:'',email:'',phone:'',customerPhone:'',updateContactPhone:false,organization:'',city:'',address:'',shopName:'',stage:'lead',title:'',amount:'',contactId:'',description:'',quantity:'1',unitPrice:'',method:'cash',paymentMode:'paid',paidAmount:'',cashAmount:'',cardAmount:'',body:'',sku:'',barcode:'',category:'',packSize:'',specification:'',unit:'each',costPrice:'',salePrice:'',reorderPoint:'0',openingQuantity:'0',productId:'',adjustmentQuantity:'',adjustmentNote:'',supplierId:'',vendorReference:'',dueDate:'',categoryExpense:'',memo:'',occurredOn:new Date().toISOString().slice(0,10),dueOn:new Date().toISOString().slice(0,10),memberRole:'sales',accountDebit:'',accountCredit:'',journalAmount:'',journalDescription:'',budgetMonth:new Date().toISOString().slice(0,7),bomId:'',componentId:'',componentQuantity:'1',subjectType:'product',subjectId:'',qualityResult:'pass',qualityDetails:'',equipmentId:'',serialNumber:'',location:'',scheduledFor:new Date().toISOString().slice(0,10),branchId:'',fromWarehouseId:'',toWarehouseId:'',trackingMode:'none',serialNumbers:'',batchCode:'',expiryDate:'',batchOverrideId:'',salespersonId:'',discount:'',deliveryCharges:'',terms:'',inputVat:'',creditLimit:'',paymentTermsDays:'',vatNumber:'',lines:[blankLine()]};
const asArray=v=>Array.isArray(v)?v:[];
const guardValue=(key,val)=>Array.isArray(blankData[key])?asArray(val):(val??blankData[key]);
const blankData={overview:{contacts:[],opportunities:[],activities:[],invoiceTotals:{invoiced:0,paid:0,pending:0},quotes:0,invoices:0,unpaidInvoices:0},contacts:[],followUps:[],opportunities:[],quotes:[],invoices:[],threads:[],paymentReminders:[],products:[],movements:[],warehouses:[],suppliers:[],purchaseOrders:[],bills:[],expenses:[],accounts:[],journals:[],financial:{accounts:[],inventoryValue:0},statements:null,cashFlow:[],apAging:{bills:[],buckets:{},total:0},arAging:{invoices:[],buckets:{},total:0,customers:[]},periods:[],budgets:[],boms:[],workOrders:[],checks:[],maintenance:[],equipment:[],batches:[],serials:[]};
export default function CRMWorkspace({token,user,bootstrap,onSession,logout}){
 const [salespeople,setSalespeople]=useState([]);
 const [searchOpen,setSearchOpen]=useState(false); const [signOutOpen,setSignOutOpen]=useState(false),[signOutPending,setSignOutPending]=useState(0),[signingOut,setSigningOut]=useState(false);
 const [active,setActive]=useState(()=>bootstrap?.landingView||'Overview'),[data,setData]=useState(()=>bootstrap?.overview?{...blankData,overview:bootstrap.overview}:blankData),[loading,setLoading]=useState(!bootstrap?.overview),[error,setError]=useState(''),[query,setQuery]=useState(''),[modal,setModal]=useState(''),[saving,setSaving]=useState(false),[toast,setToast]=useState(''),[workspaces,setWorkspaces]=useState(()=>Array.isArray(bootstrap?.workspaces)?bootstrap.workspaces:[]),[branches,setBranches]=useState(()=>Array.isArray(bootstrap?.branches)?bootstrap.branches:[]),[branchId,setBranchId]=useState(user.branchId||''),[switchOpen,setSwitchOpen]=useState(false);
 const [form,setForm]=useState(blankForm);
 const [loadedViews,setLoadedViews]=useState(()=>new Set(bootstrap?.overview?['Overview']:[]));const [modules,setModules]=useState(()=>Array.isArray(bootstrap?.modules)?bootstrap.modules:null); const [openGroup,setOpenGroup]=useState(()=>{const saved=storageGet('fieldnote-nav-group');return saved==='none'?'':saved||'Workspace'});useEffect(()=>{storageSet('fieldnote-nav-group',openGroup||'none')},[openGroup]);const prevActiveRef=useRef(active);useEffect(()=>{if(prevActiveRef.current===active)return;prevActiveRef.current=active;const g=(navGroups.find(([,labels])=>labels.includes(active))||[])[0];if(g)setOpenGroup(g)},[active]);
 const [settings,setSettings]=useState(()=>{if(bootstrap?.settings)return{...defaultSettings,...bootstrap.settings};const cachedSettings=cacheGet(cacheKey(user.id,user.companyId,user.branchId||'','/api/company-settings'))?.value?.settings;if(cachedSettings)return{...defaultSettings,...cachedSettings};const sh=shellLoad();return sh?.settings&&sh.user?.companyId===user.companyId?{...defaultSettings,...sh.settings}:{...defaultSettings,displayName:user.companyName}}),[docPreview,setDocPreview]=useState(null);
 const t=translator(settings.language);
 activeSettings=settings;
 const companyName=settings.displayName||user.companyName;
 useEffect(()=>{if(bootstrap?.overview)cacheSet(cacheKey(user.id,user.companyId,user.branchId||'','/api/crm/overview'),bootstrap.overview)},[bootstrap?.overview,user.id,user.companyId,user.branchId]);
 const req=useCallback(async(path,options={})=>{const method=(options.method||'GET').toUpperCase(),key=cacheKey(user.id,user.companyId,user.branchId||'',path);const run=async(attempt=0)=>{let r;try{r=await fetch(path,{...options,cache:'no-store',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`,...options.headers}})}catch(e){/* A cold serverless start can drop the first request ("Failed to fetch"); reads are safe to retry once, writes are not. */if(method==='GET'&&attempt<1){await new Promise(done=>setTimeout(done,800));return run(attempt+1)}const ne=new Error('Could not reach the server. Check your connection and try again.');ne.code='NETWORK';throw ne}if(r.status===204)return null;if(r.status===304&&method==='GET'&&attempt<2)return run(attempt+1);const d=await readJsonResponse(r);if(r.status===401){storageRemove('fieldnote-token');logout()}if(!r.ok){const e=new Error(d.error||'Something went wrong.');e.code=d.code;e.credit=d.credit;e.existing=d.existing;throw e}if(method==='GET')cacheSet(key,d);else{cacheInvalidate(':'+path.split('?')[0].split('/').slice(0,3).join('/'));
 // Phase 1 money P0: every save invalidates the money surfaces (overview
 // badge/pending, reports, accounting, POS unpaid) so no screen can keep
 // showing pre-save numbers until a reload.
 for(const pre of[':/api/crm',':/api/reports',':/api/accounting',':/api/pos',':/api/invoices',':/api/inventory',':/api/supplier-bills',':/api/purchase-orders',':/api/quotes',':/api/installment-plans',':/api/payment-reminders'])cacheInvalidate(pre)}return d};return method==='GET'&&!options.fresh?dedupe(key,run):run()},[token,user.id,user.companyId,user.branchId]);
 // Salesperson picker data (Q4). NOTE: this effect must stay AFTER the
 // `req` definition above — its dependency array reads `req` during
 // render, and referencing it earlier is a TDZ crash that bricks the
 // whole workspace (Phase Q live incident, 2026-12-30).
 useEffect(()=>{if(['quote','invoice','sale'].includes(modal)&&['owner','admin','manager'].includes(user.role)&&!salespeople.length)req('/api/commissions/salespeople').then(d=>setSalespeople(d.salespeople||[])).catch(()=>{})},[modal,req,user.role,salespeople.length]);
 const viewEndpoints=useCallback(view=>{const today=new Date().toISOString().slice(0,10),from=`${today.slice(0,4)}-01-01`;const map={
  Overview:[['overview','/api/crm/overview',d=>d]],
  Contacts:[['contacts','/api/contacts?limit=100',d=>d.contacts]],
  'Follow-ups':[['followUps','/api/follow-ups',d=>d.followUps],['contacts','/api/contacts?limit=100',d=>d.contacts]],
  Opportunities:[['opportunities','/api/opportunities',d=>d.opportunities],['contacts','/api/contacts?limit=100',d=>d.contacts]],
  Quotes:[['quotes','/api/quotes',d=>d.quotes],['contacts','/api/contacts?limit=100',d=>d.contacts],['products','/api/inventory/products?limit=200',d=>d.products]],
  Invoices:[['invoices','/api/invoices?limit=100',d=>d.invoices],['contacts','/api/contacts?limit=100',d=>d.contacts],['products','/api/inventory/products?limit=200',d=>d.products]],
  Inbox:[['threads','/api/inbox',d=>d.threads],['paymentReminders','/api/payment-reminders',d=>d.reminders],['contacts','/api/contacts?limit=100',d=>d.contacts]],
  Inventory:[['products','/api/inventory/products?limit=200',d=>d.products],['movements','/api/inventory/movements',d=>d.movements],['warehouses','/api/inventory/warehouses',d=>d.warehouses],['batches','/api/inventory/batches',d=>d.batches]],
  Purchasing:[['purchaseOrders','/api/purchase-orders',d=>d.purchaseOrders],['suppliers','/api/suppliers',d=>d.suppliers],['products','/api/inventory/products?limit=200',d=>d.products]],
  'Supplier bills':[['bills','/api/supplier-bills',d=>d.bills],['suppliers','/api/suppliers',d=>d.suppliers],['products','/api/inventory/products?limit=200',d=>d.products]],
  Expenses:[['expenses','/api/expenses',d=>d.expenses]],
  Accounting:[['accounts','/api/accounting/accounts',d=>d.accounts],['journals','/api/accounting/journals',d=>d.journals],['budgets','/api/budgets',d=>d.budgets],['periods','/api/accounting/periods',d=>d.periods]],
  Reports:[['arAging','/api/reports/ar-aging',d=>d.buckets?d:{invoices:[],buckets:{},total:0,customers:[]}],['financial','/api/reports/financial',d=>d.accounts?d:{accounts:[],inventoryValue:0,balanced:true}],['cashFlow','/api/reports/cash-flow',d=>d.cashFlow],['apAging','/api/reports/ap-aging',d=>d.buckets?d:{bills:[],buckets:{},total:0}],['statements',`/api/reports/statements?from=${from}&to=${today}`,d=>d.accounts?d:null],['budgets','/api/budgets',d=>d.budgets]],
  Manufacturing:[['boms','/api/manufacturing/boms',d=>d.boms],['workOrders','/api/manufacturing/orders',d=>d.workOrders],['products','/api/inventory/products?limit=200',d=>d.products]],
  'Quality & maintenance':[['checks','/api/quality/checks',d=>d.checks],['maintenance','/api/maintenance',d=>d.maintenance],['equipment','/api/maintenance/equipment',d=>d.equipment],['products','/api/inventory/products?limit=200',d=>d.products],['workOrders','/api/manufacturing/orders',d=>d.orders||d.workOrders],['purchaseOrders','/api/purchase-orders',d=>d.purchaseOrders]],
  'Point of sale':[['invoices','/api/invoices?limit=100',d=>d.invoices],['products','/api/inventory/products?limit=200',d=>d.products],['contacts','/api/contacts?limit=100',d=>d.contacts],['serials','/api/inventory/serials?status=in_stock',d=>d.serials],['batches','/api/inventory/batches',d=>d.batches]],
  Operations:[['overview','/api/crm/overview',d=>d],['contacts','/api/contacts?limit=100',d=>d.contacts],['products','/api/inventory/products?limit=200',d=>d.products],['invoices','/api/invoices?limit=100',d=>d.invoices],['expenses','/api/expenses',d=>d.expenses]],
  Contracts:[['contacts','/api/contacts?limit=100',d=>d.contacts],['products','/api/inventory/products?limit=200',d=>d.products]],
  Rentals:[['contacts','/api/contacts?limit=100',d=>d.contacts]],
  Campaigns:[['contacts','/api/contacts?limit=100',d=>d.contacts]],
  Automation:[['contacts','/api/contacts?limit=100',d=>d.contacts]],
  Projects:[['contacts','/api/contacts?limit=100',d=>d.contacts]],
  Helpdesk:[['contacts','/api/contacts?limit=100',d=>d.contacts]],
  Storefront:[['products','/api/inventory/products?limit=200',d=>d.products],['contacts','/api/contacts?limit=100',d=>d.contacts]],
  Approvals:[['quotes','/api/quotes',d=>d.quotes],['invoices','/api/invoices?limit=100',d=>d.invoices],['expenses','/api/expenses',d=>d.expenses],['purchaseOrders','/api/purchase-orders',d=>d.purchaseOrders]],
 };return map[view]||[]},[]);
 const scopeKey=`${user.id}:${user.companyId}:${user.branchId||''}`,scopeRef=useRef(scopeKey);scopeRef.current=scopeKey;const docCacheRef=useRef(new Map());const activeRef=useRef(active);activeRef.current=active;
 const loadView=useCallback(async(view,{silent=false,force=false}={})=>{const eps=viewEndpoints(view),scopeAtStart=scopeKey;if(!eps.length){if(view===activeRef.current)setLoading(false);setLoadedViews(prev=>new Set(prev).add(view));return}
  // Paint cached data instantly, then revalidate in background (SWR).
  // Cache is keyed user+company+branch, so a paint can never be another
  // company's figures; force (after a save) always revalidates.
  let painted=false,allFresh=eps.length>0;const cachedPatch={};for(const [key,path,pick] of eps){const hit=cacheGet(cacheKey(user.id,user.companyId,user.branchId||'',path));if(hit){cachedPatch[key]=guardValue(key,pick(hit.value));painted=true;if(!hit.fresh)allFresh=false}else allFresh=false}
  if(painted)setData(prev=>({...prev,...cachedPatch}));
  if(allFresh&&painted&&!force){if(view===activeRef.current)setLoading(false);setLoadedViews(prev=>new Set(prev).add(view));return} // fresh cache paints instantly, zero requests
  // Phase 2: loading stays on until every endpoint settles, so secondary
  // lists skeleton instead of flashing empty; lists that already have
  // rows (cached or primary landed) keep showing them.
  else if(!silent&&view===activeRef.current)setLoading(true);
  try{let failures=0;
   // Phase 6: paint each endpoint the moment it lands instead of
   // gating the whole list on the slowest request (the 5-15s list).
   await Promise.all(eps.map(async([key,path,pick],idx)=>{try{const d=await req(path,force?{fresh:true}:{});const val=guardValue(key,pick(d));
     // Company/branch switched while loading: discard the old scope's
     // figures instead of painting them over the new workspace.
     if(scopeRef.current!==scopeAtStart)return;
     setData(prev=>({...prev,[key]:val})); // paint each list as it lands; skeleton guards the rest
   }catch(e){failures++}}));
   if(scopeRef.current!==scopeAtStart)return;
   // Never present a failed load as real zeros/empty (reports/team lesson):
   if(failures&&!painted)setError('Some records could not load. Check your connection and reopen this screen — figures may be incomplete.');
   else if(!failures)setError('');
  }catch(e){if(scopeRef.current===scopeAtStart&&!painted)setError(e.message)}finally{if(scopeRef.current===scopeAtStart){if(view===activeRef.current)setLoading(false);setLoadedViews(prev=>new Set(prev).add(view))}}},[req,viewEndpoints,user.id,user.companyId,user.branchId,scopeKey]);
 const refresh=useCallback((opts)=>loadView(active,opts),[loadView,active]);
 const prefetchView=useCallback(view=>{for(const[,path]of viewEndpoints(view)){if(!cacheGet(cacheKey(user.id,user.companyId,user.branchId||'',path))?.fresh)req(path).catch(()=>{})}},[req,viewEndpoints,user.id,user.companyId,user.branchId]);
 // Phase O: after a save the list is already patched optimistically, so
 // revalidation waits for idle instead of firing 2-3 GETs immediately and
 // competing with the next user action on a slow connection.
 const revalidateTimer=useRef(null);
 // Phase 1 money P0: after a save, sync NOW (150ms coalesce only) and
 // force past the fresh-cache shortcut; overview reloads too so the
 // unpaid badge + dashboard pending match the list without a reload.
 // Phase 6: badges move the instant a mutation lands locally; the
 // overview revalidation then confirms the exact server count.
 const adjustBadges=useCallback(({unpaidDelta=0,followUpDelta=0}={})=>{if(!unpaidDelta&&!followUpDelta)return;setData(prev=>({...prev,overview:{...prev.overview,unpaidInvoices:Math.max(0,Number(prev.overview?.unpaidInvoices||0)+unpaidDelta),followUpsOverdue:Math.max(0,Number(prev.overview?.followUpsOverdue||0)+followUpDelta)}}))},[]);
 const revalidateSoon=useCallback(()=>{clearTimeout(revalidateTimer.current);revalidateTimer.current=setTimeout(()=>{loadView(active,{silent:true,force:true});if(active!=='Overview')loadView('Overview',{silent:true,force:true})},150)},[loadView,active]);
 // Phase 2: one sync point for every payment/credit/void/delete outcome.
 // The invoice row (incl. paymentSummary), overview totals, contact
 // pending and the cached document preview all move in the same tick;
 // revalidation then confirms exact server figures. Optimistic payloads
 // skip revalidation so a pre-payment GET cannot repaint stale numbers.
 const syncInvoiceMoney=useCallback(payload=>{
  if(!payload||typeof payload!=='object'||!payload.invoiceId){revalidateSoon();return}
  const {invoiceId}=payload;
  setData(prev=>{
   const row=(prev.invoices||[]).find(i=>i.id===invoiceId);
   const rowPaid=Number(row?.paymentSummary?.paidSoFar??row?.paid??0),rowCredited=Number(row?.paymentSummary?.credited??row?.credited??0);
   const rowPending=row?(row.status==='void'?0:Math.max(0,Number(row.total||0)-rowPaid-rowCredited)):null;
   let invoices=prev.invoices,paidDelta=0,creditedDelta=0,pendingDelta=0,unpaidDelta=0,invoicedDelta=0,collectionsDelta=null;
   if(payload.deleted||payload.voided){
    invoices=payload.deleted?(prev.invoices||[]).filter(i=>i.id!==invoiceId):applyInvoiceMoneyToList(prev.invoices,invoiceId,{status:'void',pending:0});
    pendingDelta=-(rowPending||0);unpaidDelta=rowPending>0?-1:0;
    invoicedDelta=-Number(row?.total||0);paidDelta=-rowPaid;creditedDelta=-rowCredited;collectionsDelta=0;
   }else{
    const paid=payload.paid!==undefined?Number(payload.paid):rowPaid+Number(payload.amountCents||0);
    const credited=payload.credited!==undefined?Number(payload.credited):rowCredited+Number(payload.creditedDelta||0);
    paidDelta=paid-rowPaid;creditedDelta=credited-rowCredited;
    invoices=applyInvoiceMoneyToList(prev.invoices,invoiceId,{paid,credited,status:payload.status,pending:payload.pending});
    const next=invoices.find(i=>i.id===invoiceId);
    const nextPending=next?Number(next.pending):(payload.pending!==undefined?Number(payload.pending):Math.max(0,(rowPending||0)-paidDelta-creditedDelta));
    pendingDelta=rowPending!==null?nextPending-rowPending:-(paidDelta+creditedDelta);
    unpaidDelta=rowPending!==null?((rowPending>0&&nextPending===0)?-1:(rowPending===0&&nextPending>0)?1:0):0;
   }
   const contacts=pendingDelta&&row?.contact_id?(prev.contacts||[]).map(c=>c.id===row.contact_id?{...c,pending_total:Math.max(0,Number(c.pending_total??c.pendingTotal??0)+pendingDelta),pendingTotal:Math.max(0,Number(c.pendingTotal??c.pending_total??0)+pendingDelta)}:c):prev.contacts;
   return{...prev,invoices,contacts,overview:adjustOverviewMoney(prev.overview,{paidDelta,creditedDelta,pendingDelta,unpaidDelta,invoicedDelta,collectionsDelta:collectionsDelta??paidDelta})};
  });
  const cached=docCacheRef.current.get('invoice:'+invoiceId);
  if(cached?.doc){
   if(payload.deleted||payload.voided)docCacheRef.current.delete('invoice:'+invoiceId);
   else docCacheRef.current.set('invoice:'+invoiceId,{at:Date.now(),doc:applyInvoiceMoney(cached.doc,{paid:payload.paid,credited:payload.credited!==undefined?payload.credited:(payload.creditedDelta?Number(cached.doc.paymentSummary?.credited??cached.doc.credited??0)+Number(payload.creditedDelta):undefined),status:payload.status,pending:payload.pending})});
  }
  if(!payload.optimistic)revalidateSoon();
 },[revalidateSoon]);
 useEffect(()=>{activeSettings=settings;applyLanguage(settings.language||'en')},[settings]);
 useEffect(()=>{if(bootstrap?.modules){const landing=bootstrap.landingView||landingByRole[user.role]||'Overview';const allowed=label=>label==='Overview'||(['Settings','Companies & branches'].includes(label)?['owner','admin'].includes(user.role):(bootstrap.modules||[]).find(m=>m.key===navModule[label])?.view);setActive(prev=>prev!=='Overview'&&allowed(prev)?prev:(allowed(landing)?landing:(nav.map(([l])=>l).find(allowed)||'Overview')))}if(bootstrap?.modules)return;req('/api/modules').then(x=>{setModules(x.modules||[]);const allowed=label=>label==='Overview'||(['Settings','Companies & branches'].includes(label)?['owner','admin'].includes(user.role):(x.modules||[]).find(m=>m.key===navModule[label])?.view);const landing=x.landingView||landingByRole[user.role]||'Overview';setActive(prev=>{if(prev!=='Overview'&&allowed(prev))return prev;return allowed(landing)?landing:(nav.map(([l])=>l).find(allowed)||'Overview')})}).catch(()=>setModules([]))},[req,user.companyId,user.role]);
 const modPerm=key=>(modules||[]).find(m=>m.key===key)||{};
 const canViewLabel=label=>label==='Overview'?true:['Settings','Companies & branches'].includes(label)?['owner','admin'].includes(user.role):!modules||!!modPerm(navModule[label]).view;
 const canEditLabel=label=>['Settings','Companies & branches'].includes(label)?['owner','admin'].includes(user.role):!!modPerm(navModule[label]).edit;
 useEffect(()=>{if(modules&&!canViewLabel(active)){const first=nav.map(([l])=>l).find(canViewLabel)||'Overview';setActive(first);setToast('That module is not part of your role, so we opened your workspace instead.')}},[modules,active]);
 useEffect(()=>{if(bootstrap?.settings){const next={...defaultSettings,...bootstrap.settings};setSettings(next)}
  // Bootstrap/shell settings can be stale (saved seller details, then
  // reload): always revalidate from the server so Settings, dashboard
  // warning and invoice preview show the saved truth, never an old shell.
  let live=true;req('/api/company-settings').then(x=>{if(!live||!x.settings)return;const next={...defaultSettings,...x.settings};setSettings(next);shellSave({user,bootstrap,settings:next})}).catch(()=>{});return()=>{live=false}},[req,user.companyId]);
 useEffect(()=>{if(modules)loadView(active)},[active,modules,loadView]);
 // Phase 1 money P0: company/branch switch resets every view's data and
 // loaded flag, so Accounting/Reports/all views reload for the new scope
 // instead of showing the previous company's figures (or its zeros).
 const prevScopeRef=useRef(scopeKey);
 useEffect(()=>{if(prevScopeRef.current===scopeKey)return;prevScopeRef.current=scopeKey;
  cacheClear();docCacheRef.current.clear();setSalespeople([]);setError('');setQuery('');
  setData(bootstrap?.overview?{...blankData,overview:bootstrap.overview}:blankData);
  setLoadedViews(new Set(bootstrap?.overview?['Overview']:[]));setLoading(!bootstrap?.overview);
 },[scopeKey]);
 // Switching modules always starts at the top (scroll position was
 // retained, landing mid-list / below the helpdesk detail).
 useEffect(()=>{window.scrollTo({top:0,left:0});document.querySelector('.main-area')?.scrollTo?.({top:0})},[active]);
 // Toasts expire — a stale "sale recorded" must not linger into the next task.
 useEffect(()=>{if(!toast)return;const id=setTimeout(()=>setToast(''),6000);return()=>clearTimeout(id)},[toast]);
 useEffect(()=>{let live=true;
  // Always revalidate: a company archived after login must vanish from
  // the switcher/Companies even when a stale shell bootstrap lists it.
  req('/api/workspaces').then(x=>{if(live)setWorkspaces((x.workspaces||[]).filter(w=>!w.archivedAt&&!w.archived_at))}).catch(()=>{});
  if(!bootstrap)req('/api/branches').then(x=>{if(live)setBranches(x.branches||[])}).catch(()=>{});
  return()=>{live=false}},[req,user.companyId]);
 useEffect(()=>{const q=query.trim();if(q.length<2||!['Contacts','Inventory','Invoices'].includes(active))return;const id=setTimeout(()=>{const path=active==='Contacts'?`/api/contacts?limit=100&q=${encodeURIComponent(q)}`:active==='Inventory'?`/api/inventory/products?limit=200&q=${encodeURIComponent(q)}`:`/api/invoices?limit=100&q=${encodeURIComponent(q)}`;const key=active==='Contacts'?'contacts':active==='Inventory'?'products':'invoices';req(path).then(d=>setData(prev=>({...prev,[key]:Array.isArray(d[key])?d[key]:prev[key]}))).catch(()=>{})},250);return()=>clearTimeout(id)},[query,active,req]);
 const filtered=useMemo(()=>{const arr=active==='Contacts'?data.contacts:active==='Follow-ups'?data.followUps:active==='Opportunities'?data.opportunities:active==='Quotes'?data.quotes:active==='Invoices'?data.invoices:active==='Inbox'?data.threads:active==='Inventory'?data.products:active==='Purchasing'?data.purchaseOrders:active==='Supplier bills'?data.bills:active==='Expenses'?data.expenses:active==='Accounting'?data.journals:active==='Manufacturing'?data.workOrders:active==='Quality & maintenance'?[...asArray(data.checks),...asArray(data.maintenance)]:[];const q=query.toLowerCase().trim();const rows=q?asArray(arr).filter(x=>JSON.stringify(x).toLowerCase().includes(q)):asArray(arr);return rows.slice(0,200)},[active,data,query]);

 // --- Phase Q7 offline POS: queue/catalog scoped user+company ---
 const scope=offlineScope(user.id,user.companyId);
 const [online,setOnline]=useState(()=>typeof navigator==='undefined'||navigator.onLine!==false);
 const [offlineQueue,setOfflineQueue]=useState([]);
 const [catalogCachedAt,setCatalogCachedAt]=useState(null);
 const [swUpdate,setSwUpdate]=useState(null);
 const [installPrompt,setInstallPrompt]=useState(null);
 useEffect(()=>{const onPrompt=e=>{e.preventDefault();setInstallPrompt(()=>e)};window.addEventListener('beforeinstallprompt',onPrompt);return()=>window.removeEventListener('beforeinstallprompt',onPrompt)},[]);
 const syncingRef=useRef(false);
 const unsyncedCount=offlineQueue.filter(isUnsynced).length;
 const refreshQueue=useCallback(async()=>{const q=await listQueue(scope);setOfflineQueue(q);return q},[scope]);
 const syncNow=useCallback(async(manual=false)=>{
  if(syncingRef.current)return;
  const q=await listQueue(scope);
  if(!q.some(isUnsynced)){setOfflineQueue(q);if(manual)setToast('Offline queue is empty — everything is synced.');return}
  syncingRef.current=true;
  try{
   const data=await syncQueue(scope,req,setOfflineQueue);
   if(data.synced)setToast(`${data.synced} offline sale(s) synced${data.failed?`, ${data.failed} still need attention`:''}.`);
   else if(data.failed)setToast('Offline sales could not sync yet — see Point of sale → Offline queue.');
   revalidateSoon();
  }catch(e){if(manual)setToast('Still offline or server unreachable — sales stay queued on this device.')}
  finally{syncingRef.current=false;refreshQueue()}
 },[scope,req,refreshQueue]);
 useEffect(()=>{registerServiceWorker(apply=>setSwUpdate(()=>apply))},[]);
 useEffect(()=>{
  const onOn=()=>{setOnline(true);syncNow()};
  const onOff=()=>setOnline(false);
  window.addEventListener('online',onOn);window.addEventListener('offline',onOff);
  return()=>{window.removeEventListener('online',onOn);window.removeEventListener('offline',onOff)};
 },[syncNow]);
 useEffect(()=>{refreshQueue().then(q=>{if(navigator.onLine!==false&&q.some(isUnsynced))syncNow()}).catch(()=>{})},[scope]);
 // Hydrate catalog from device first (offline reload), then refresh it
 // from the server whenever POS is reachable so prices/stock stay fresh.
 useEffect(()=>{let alive=true;loadCatalog(scope).then(cat=>{
   if(!alive||!cat)return;
   setCatalogCachedAt(cat.cachedAt||null);
   setData(prev=>({...prev,
    products:prev.products?.length?prev.products:(cat.products||[]),
    contacts:prev.contacts?.length?prev.contacts:(cat.contacts||[]),
    serials:prev.serials?.length?prev.serials:(cat.serials||[]),
    batches:prev.batches?.length?prev.batches:(cat.batches||[])}));
   if(navigator.onLine===false&&cat.settings)setSettings(prev=>({...prev,...cat.settings}));
  }).catch(()=>{});return()=>{alive=false}},[scope]);
 const refreshCatalog=useCallback(async()=>{
  if(!['owner','admin','manager','cashier','sales','accountant'].includes(user.role))return;
  try{const d=await req('/api/pos/catalog');if(d.catalog){await saveCatalog(scope,d.catalog);setCatalogCachedAt(d.catalog.cachedAt)}}catch{/* offline: keep cached catalog */}
 },[req,scope,user.role]);
 useEffect(()=>{if(modules&&canViewLabel('Point of sale'))refreshCatalog()},[modules,active==='Point of sale']);
 // Sign out is ONE action: sidebar profile button (desktop) / topbar
 // profile avatar (mobile, sidebar hidden). Both open this in-app
 // confirm popup — never an instant sign-out, never browser confirm.
 async function askSignOut(){
  const q=await listQueue(scope).catch(()=>[]);
  setSignOutPending(q.filter(isUnsynced).length);
  setSignOutOpen(true);
 }
 async function confirmSignOut(){
  if(signingOut)return;setSigningOut(true);
  await clearScope(scope).catch(()=>{});
  logout();
 }
 function openCreate(which,product=null){setToast('');setForm({...blankForm,lines:[blankLine()],installmentFirstDue:plusDaysISO(30),_idem:(crypto.randomUUID?crypto.randomUUID():'idem-'+Date.now()+'-'+Math.random().toString(36).slice(2)),...(which==='adjustment'&&product?{productId:product.id,adjustmentQuantity:String(Number(product.on_hand||0)),warehouseId:data.warehouses?.[0]?.id||''}: {}),...(which==='warehouse'&&user.branchId?{branchId:user.branchId}:{})});setModal(which)}
 async function save(e){e.preventDefault();if(saving)return;setSaving(true);setToast('');setError('');let path,body;
  if(modal==='workspace'){path='/api/workspaces';body={companyName:form.name}}
  else if(modal==='member-invite'){path='/api/workspaces/invitations';body={email:form.email,role:form.memberRole}}
  else if(modal==='branch'){path='/api/branches';body={name:form.name,address:form.organization}}
  else if(modal==='contact'){path='/api/contacts';body={name:form.name,email:form.email,phone:form.phone,organization:form.organization,city:form.city||'',address:form.address||'',shopName:form.shopName||'',stage:form.stage,vatNumber:form.vatNumber||'',creditLimit:Number(form.creditLimit||0),paymentTermsDays:Math.floor(Number(form.paymentTermsDays||0))}}
  else if(modal==='follow-up'){path='/api/follow-ups';body={contactId:form.contactId||null,title:form.title,notes:form.memo,dueOn:form.dueOn}}
  else if(modal==='opportunity'){path='/api/opportunities';body={title:form.title,contactId:form.contactId||null,amount:Number(form.amount||0),stage:form.stage}}
  else if(modal==='product'){path='/api/inventory/products';body={name:form.name,sku:form.sku,barcode:form.barcode,generateBarcode:!String(form.barcode||'').trim(),category:form.category,packSize:form.packSize,specification:form.specification,unit:form.unit,costPrice:Number(form.costPrice||0),salePrice:Number(form.salePrice||0),reorderPoint:Number(form.reorderPoint||0),openingQuantity:Number(form.openingQuantity||0),trackingMode:form.trackingMode||'none',...(form.trackingMode==='serial'&&form.serialNumbers?.trim()?{serialNumbers:form.serialNumbers}:{}),...(form.trackingMode==='batch'&&form.batchCode?.trim()?{batchCode:form.batchCode.trim(),expiryDate:form.expiryDate||undefined}:{})}}
  else if(modal==='adjustment'){path='/api/inventory/movements';body={productId:form.productId,warehouseId:form.warehouseId||undefined,setToQuantity:Number(form.adjustmentQuantity),note:form.adjustmentNote,idempotencyKey:form._idem,...(form.serialNumbers?.trim()?{serialNumbers:form.serialNumbers}:{}),...(form.batchCode?.trim()?{batchCode:form.batchCode.trim(),expiryDate:form.expiryDate||undefined}:{})}}
  else if(modal==='warehouse'){path='/api/inventory/warehouses';body={name:form.name,branchId:form.branchId||null}}
  else if(modal==='transfer'){path='/api/inventory/transfers';body={productId:form.productId,fromWarehouseId:form.fromWarehouseId,toWarehouseId:form.toWarehouseId,quantity:Number(form.quantity)}}
  else if(modal==='supplier'){path='/api/suppliers';body={name:form.name,email:form.email,phone:form.phone,paymentTerms:form.organization}}
  else if(modal==='purchase-order'){path='/api/purchase-orders';body={supplierId:form.supplierId,note:form.memo,discount:Number(form.discount||0),deliveryCharges:Number(form.deliveryCharges||0),terms:form.terms||'',lines:(form.lines||[]).filter(l=>l.productId).map(l=>({productId:l.productId,quantity:Number(l.quantity),unitCost:Number(l.unitCost),discount:Number(l.discount||0)}))}}
  else if(modal==='bill'){path='/api/supplier-bills';body={supplierId:form.supplierId,vendorReference:form.vendorReference,dueDate:form.dueDate||null,...(form.inputVat===''||form.inputVat===undefined?{inputVatRateBps:Number(settings.zatcaRateBps??1500)}:{inputVat:Number(form.inputVat||0)}),lines:(form.lines||[]).filter(l=>l.description||l.productId).map(l=>({productId:l.productId||null,description:l.description||'Supplier service',quantity:Number(l.quantity),unitCost:Number(l.unitCost),discount:Number(l.discount||0)}))}}
  else if(modal==='expense'){path='/api/expenses';body={category:form.categoryExpense,memo:form.memo,amount:Number(form.amount),occurredOn:form.occurredOn}}
  else if(modal==='journal'){path='/api/accounting/journals';body={date:form.occurredOn,description:form.journalDescription,lines:[{accountId:form.accountDebit,debit:Number(form.journalAmount),credit:0},{accountId:form.accountCredit,debit:0,credit:Number(form.journalAmount)}]}}
  else if(modal==='budget'){path='/api/budgets';body={accountId:form.accountDebit,month:form.budgetMonth,amount:Number(form.journalAmount)}}
  else if(modal==='bom'){path='/api/manufacturing/boms';body={productId:form.productId,components:[{productId:form.componentId,quantity:Number(form.componentQuantity)}]}}
  else if(modal==='work-order'){path='/api/manufacturing/orders';body={bomId:form.bomId,quantity:Number(form.quantity)}}
  else if(modal==='quality'){path='/api/quality/checks';body={subjectType:form.subjectType,subjectId:form.subjectId,result:form.qualityResult,details:form.qualityDetails}}
  else if(modal==='equipment'){path='/api/maintenance/equipment';body={name:form.name,serialNumber:form.serialNumber,location:form.location}}
  else if(modal==='maintenance'){path='/api/maintenance';body={equipmentId:form.equipmentId,title:form.title,note:form.memo,scheduledFor:form.scheduledFor}}
  else if(['quote','invoice','sale'].includes(modal)){path=modal==='quote'?'/api/quotes':modal==='invoice'?'/api/invoices':'/api/pos/sales';body={contactId:form.contactId||null,...(form.salespersonId?{salespersonId:form.salespersonId}:{}),...(modal!=='quote'?{customerPhone:form.customerPhone||'',updateContactPhone:!!form.updateContactPhone}:{}),...(modal!=='quote'?{idempotencyKey:form._idem}:{}),discount:Number(form.discount||0),deliveryCharges:Number(form.deliveryCharges||0),terms:form.terms||'',lines:(form.lines||[]).filter(l=>l.description||l.productId).map(l=>({description:l.description,quantity:Number(l.quantity),unitPrice:Number(l.unitPrice),discount:Number(l.discount||0),productId:l.productId||null,...(l.serialNumbers?.trim()?{serialNumbers:l.serialNumbers}:{}),...(l.batchOverrideId?{batchAllocations:[{batchId:l.batchOverrideId,quantity:Number(l.quantity)}]}:{})})),...(modal==='quote'?{}:modal==='invoice'?{dueDate:form.dueDate||null}:{paymentMode:form.paymentMode||'paid',method:form.method,dueDate:form.dueDate||undefined,...(form.paymentMode==='partial'&&!(Number(form.cashAmount||0)+Number(form.cardAmount||0)>0)?{paidAmount:Number(form.paidAmount||0)}:{}),...(form.paymentMode!=='unpaid'&&(Number(form.cashAmount||0)+Number(form.cardAmount||0)>0)?{tenders:[...(Number(form.cashAmount)>0?[{method:'cash',amount:Number(form.cashAmount)}]:[]),...(Number(form.cardAmount)>0?[{method:'card',amount:Number(form.cardAmount)}]:[])]}:{}),...(form.installmentEnabled&&form.paymentMode!=='paid'?{installmentPlan:{installments:Math.min(60,Math.max(2,Math.floor(Number(form.installmentCount)||2))),frequency:form.installmentFrequency==='weekly'?'weekly':'monthly',firstDueDate:form.installmentFirstDue||plusDaysISO(30)}}:{})})}}
  else if(modal==='thread'){path='/api/inbox/threads';body={contactId:form.contactId||null,subject:form.name,body:form.body}}
  // Phase 3: huge-amount warning (extra zeros are the classic typo).
  {const lineTotal=(form.lines||[]).reduce((n,l)=>n+Number(l.quantity||0)*Number(l.unitPrice??l.unitCost??0),0);
   const big=Math.max(Number(form.amount||0),Number(form.journalAmount||0),lineTotal);
   if(big>=1000000&&['quote','invoice','sale','purchase-order','bill','expense','opportunity','journal'].includes(modal)){
    const ok=await confirmDialog({title:'Very large amount',message:`This amount is ${big.toLocaleString()} — over one million. Please check the zeros. Save anyway?`,confirmLabel:'Yes, save it'});
    if(!ok){setSaving(false);return}}}
  // Phase 2 credit limit: warn + confirm (override) before saving an
  // invoice / unpaid POS balance that takes the customer over limit.
  if(['invoice','sale'].includes(modal)&&form.contactId){
   const contact=data.contacts.find(c=>c.id===form.contactId);
   const totalsNow=docTotalsLines(settings,form.lines,form.discount,form.deliveryCharges);
   const tenderNow=modal==='sale'?(form.paymentMode==='unpaid'?0:form.paymentMode==='paid'?totalsNow.total:Math.min(totalsNow.total,Math.round((Number(form.paidAmount||0)+Number(form.cashAmount||0)+Number(form.cardAmount||0))*100))):0;
   const exposure=modal==='invoice'?totalsNow.total:Math.max(0,totalsNow.total-tenderNow);
   if(contact&&Number(contact.creditLimit||0)>0&&exposure>0&&Number(contact.pendingTotal||0)+exposure>Number(contact.creditLimit)){
    const ok=await confirmDialog({title:'Credit limit exceeded',message:`${contact.name} will be over their credit limit: pending ${money(contact.pendingTotal||0)} + new credit ${money(exposure)} is over the ${money(contact.creditLimit)} limit. Save anyway?`,confirmLabel:'Save anyway'});
    if(!ok){setSaving(false);return}
    body.creditLimitOverride=true;
   }
  }
  // Duplicate contact: name+phone/email = hard stop with open-existing;
  // name only = soft warning, save allowed (server re-checks both).
  if(modal==='contact'){
   const normName=v=>String(v||'').trim().toLowerCase().replace(/\s+/g,' ');
   const normPhone=v=>{let d=String(v||'').replace(/\D/g,'');if(d.startsWith('966'))d=d.slice(3);if(d.startsWith('0'))d=d.slice(1);return d};
   const sameName=(data.contacts||[]).find(c=>normName(c.name)===normName(form.name)&&normName(form.name));
   if(sameName){
    const phoneMatch=form.phone&&normPhone(form.phone).length>=7&&normPhone(sameName.phone)===normPhone(form.phone);
    const emailMatch=form.email&&String(sameName.email||'').trim().toLowerCase()===String(form.email).trim().toLowerCase();
    if(phoneMatch||emailMatch){
     const open=await confirmDialog({title:'This contact already exists',message:`"${sameName.name}" is already in this company with the same ${phoneMatch?'phone':'email'}. Open the existing contact instead of creating a duplicate?`,confirmLabel:'Open existing'});
     setSaving(false);
     if(open){setModal('');setQuery(sameName.name);setActive('Contacts')}
     return;
    }
    const ok=await confirmDialog({title:'Same name already exists',message:`A contact named "${sameName.name}" already exists in this company. Save this as a separate contact anyway?`,confirmLabel:'Save anyway'});
    if(!ok){setSaving(false);return}
   }
  }
  // Phase J optimistic UI: record appears in the list instantly (temp id),
  // modal closes at once, server response reconciles, error rolls back.
  const centsOf=v=>Math.round(Number(v||0)*100),tempId='temp-'+Math.random().toString(36).slice(2),nowIso=new Date().toISOString();
  const contactName=data.contacts.find(c=>c.id===form.contactId)?.name||'';
  const optimistic={
   product:['products',{id:tempId,name:form.name,sku:form.sku,barcode:form.barcode,category:form.category,pack_size:form.packSize,specification:form.specification,unit:form.unit,cost_price:centsOf(form.costPrice),sale_price:centsOf(form.salePrice),reorder_point:Number(form.reorderPoint||0),on_hand:Number(form.openingQuantity||0),tracking_mode:form.trackingMode||'none',created_at:nowIso}],
   contact:['contacts',{id:tempId,name:form.name,email:form.email,phone:form.phone,organization:form.organization,city:form.city||'',address:form.address||'',shopName:form.shopName||'',stage:form.stage,createdAt:nowIso}],
   opportunity:['opportunities',{id:tempId,title:form.title,amount:centsOf(form.amount),stage:form.stage,contact_name:contactName}],
   'follow-up':['followUps',{id:tempId,title:form.title,due_on:form.dueOn,status:'open',contact_name:contactName}],
   quote:['quotes',(()=>{const tt=docTotalsLines(settings,form.lines,form.discount,form.deliveryCharges);return{id:tempId,number:'Saving…',subtotal:tt.subtotal,discount:tt.discount,delivery_charges:tt.deliveryCharges,tax:tt.tax,tax_rate_bps:tt.rateBps,total:tt.total,status:'draft',contact_name:contactName,created_at:nowIso}})()],
   invoice:['invoices',(()=>{const tt=docTotalsLines(settings,form.lines,form.discount,form.deliveryCharges);return applyInvoiceMoney({id:tempId,number:'Saving…',subtotal:tt.subtotal,discount:tt.discount,delivery_charges:tt.deliveryCharges,tax:tt.tax,tax_rate_bps:tt.rateBps,total:tt.total,paid:0,credited:0,status:'unpaid',source:'manual',contact_name:contactName,contact_id:form.contactId||null,created_at:nowIso},{paid:0})})()],
   sale:['invoices',(()=>{const tt=docTotalsLines(settings,form.lines,form.discount,form.deliveryCharges);const paidNow=form.paymentMode==='unpaid'?0:form.paymentMode==='partial'?Math.min(tt.total,centsOf(Number(form.paidAmount||0)+Number(form.cashAmount||0)+Number(form.cardAmount||0))):tt.total;return applyInvoiceMoney({id:tempId,number:'Saving…',subtotal:tt.subtotal,discount:tt.discount,delivery_charges:tt.deliveryCharges,tax:tt.tax,tax_rate_bps:tt.rateBps,total:tt.total,paid:paidNow,credited:0,status:form.paymentMode==='unpaid'?'unpaid':form.paymentMode==='partial'?'partial':'paid',source:'pos',contact_name:contactName,contact_id:form.contactId||null,customer_phone:form.customerPhone||'',created_at:nowIso},{paid:paidNow})})()],
   expense:['expenses',{id:tempId,category:form.categoryExpense,memo:form.memo,amount:centsOf(form.amount),status:'pending',occurred_on:form.occurredOn}],
   supplier:['suppliers',{id:tempId,name:form.name,email:form.email,phone:form.phone}],
   warehouse:['warehouses',{id:tempId,name:form.name}],
   thread:['threads',{id:tempId,subject:form.name,status:'open',contact_name:contactName,created_at:nowIso}],
  }[modal];
  const stockSnapshot=data.products;
  if(modal==='adjustment'&&form.productId)setData(prev=>({...prev,products:prev.products.map(pr=>pr.id===form.productId?{...pr,on_hand:Number(form.adjustmentQuantity)}:pr)}));
  else if(['invoice','sale'].includes(modal)){const sold={};for(const l of (form.lines||[]))if(l.productId)sold[l.productId]=(sold[l.productId]||0)+Number(l.quantity||0);if(Object.keys(sold).length)setData(prev=>({...prev,products:prev.products.map(pr=>sold[pr.id]?{...pr,on_hand:Number(pr.on_hand||0)-sold[pr.id]}:pr)}))}
  if(optimistic)setData(prev=>({...prev,[optimistic[0]]:optimisticInsert(prev[optimistic[0]],optimistic[1])}));
  const modalKind=modal;setModal('');setSaving(false);
  // Phase Q7: offline (or network dropped mid-save) counter sale queues
  // on the device with a provisional receipt number instead of being
  // lost; sync is idempotent, so a sale that secretly landed online
  // still becomes exactly one invoice.
  const queueOfflineSale=async()=>{
   const sale=buildOfflineSale({body,totals:docTotalsLines(settings,form.lines,form.discount,form.deliveryCharges),contactName,catalogCachedAt,deviceId:deviceId()});
   await enqueueSale(scope,sale);await refreshQueue();
   if(optimistic)setData(prev=>({...prev,[optimistic[0]]:optimisticReplace(prev[optimistic[0]],tempId,{id:'offline:'+sale.idempotencyKey,number:sale.provisionalNumber,total:sale.expectedTotalCents,paid:sale.paymentMode==='unpaid'?0:sale.paymentMode==='partial'?centsOf(Number(form.paidAmount||0)+Number(form.cashAmount||0)+Number(form.cardAmount||0)):sale.expectedTotalCents,status:sale.paymentMode,source:'pos',contact_name:contactName,created_at:nowIso,offline:true})}));
   const prod=(form.lines||[]).map(l=>data.products.find(x=>x.id===l.productId)).find(x=>x&&x.tracking_mode&&x.tracking_mode!=='none');
   setToast(`Offline — sale queued as ${sale.provisionalNumber} and will sync automatically when the connection returns.${prod?' Serial/batch details will be validated at sync and flagged if they no longer match stock.':''} Print the receipt from Point of sale → Offline queue.`);
  };
  if(modalKind==='sale'&&!online){
   try{await queueOfflineSale()}catch(e){
    if(optimistic)setData(prev=>({...prev,[optimistic[0]]:optimisticRemove(prev[optimistic[0]],tempId)}));setData(prev=>({...prev,products:stockSnapshot}));
    setError(e.message);setToast('Could not queue this offline sale. '+e.message);
   }
   return;
  }
  try{
   const result=await req(path,{method:'POST',body:JSON.stringify(body)});
   if(modalKind==='member-invite'){try{await navigator.clipboard.writeText(result.invitation.inviteUrl);setToast('Invitation link copied. Share it with the invited teammate.')}catch{await promptDialog({title:'Copy this invitation link',message:'Copy the link below and share it with the invited teammate.',defaultValue:result.invitation.inviteUrl,confirmLabel:'Done'});setToast('Invitation created. Share the link with the invited teammate.')}}
   else if(result?.warning)setToast(result.warning);
   else setToast((modalKind==='sale'&&result?.sale?`${result.sale.number} · ${money(result.sale.total)} incl. VAT — ${result.sale.status==='unpaid'?'unpaid, see Unpaid invoices.':result.sale.status==='partial'?`partially paid, ${money(result.sale.pending??result.sale.balance)} pending.`:'paid in full.'}${result.sale.installmentPlan?` Qiston plan ${result.sale.installmentPlan.number}: ${result.sale.installmentPlan.installmentCount} ${result.sale.installmentPlan.frequency} installments, first due ${result.sale.installmentPlan.firstDueDate}.`:''}`:modalKind==='invoice'&&result?.invoice?`${result.invoice.number} created · ${money(result.invoice.total)} incl. VAT.`:modalKind==='quote'&&result?.quote?`${result.quote.number} created · ${money(result.quote.total)} incl. VAT.`:modalKind==='adjustment'?'Stock adjustment recorded.':`${titleCase(modalKind)} saved.`)+((result?.invoice?.sellerDetailsMissing||result?.sale?.sellerDetailsMissing||result?.quote?.sellerDetailsMissing)?.length?` Warning: seller ${(result.invoice?.sellerDetailsMissing||result.sale?.sellerDetailsMissing||result.quote?.sellerDetailsMissing).join(', ')} missing in Settings.`:'') );
   if(optimistic){const entity=result?.[modalKind==='sale'?'invoice':modalKind]||result?.sale||result?.product||result?.contact||result?.opportunity||result?.quote||result?.invoice||result?.expense||result?.supplier||result?.warehouse||result?.thread||result?.followUp;
    if(entity)setData(prev=>({...prev,[optimistic[0]]:optimisticReplace(prev[optimistic[0]],tempId,['invoice','sale','quote'].includes(modalKind)?normalizeDocRow(entity,optimistic[1]):entity)}));}
   if(['invoice','sale'].includes(modalKind)){const doc=result?.invoice||result?.sale;if(doc){const paidNow=Number(doc.paid??(modalKind==='sale'&&doc.status==='paid'?doc.total:0));setData(prev=>({...prev,overview:adjustOverviewMoney(prev.overview,{invoicedDelta:Number(doc.total||0),paidDelta:paidNow,pendingDelta:Math.max(0,Number(doc.total||0)-paidNow),collectionsDelta:paidNow})}))}}
   if(modalKind==='branch'){setBranches(prev=>[...prev,result.branch].filter(Boolean));req('/api/branches').then(x=>setBranches(x.branches||[])).catch(()=>{})}
   if(modalKind==='workspace'){setBranchId('');cacheClear();docCacheRef.current.clear();setSalespeople([]);setData(result.bootstrap?.overview?{...blankData,overview:result.bootstrap.overview}:blankData);setLoadedViews(new Set(result.bootstrap?.overview?['Overview']:[]));if(result.bootstrap){setModules(result.bootstrap.modules);setWorkspaces(result.bootstrap.workspaces||[]);setBranches(result.bootstrap.branches||[]);if(result.bootstrap.settings)setSettings({...defaultSettings,...result.bootstrap.settings})}onSession(result.token,result.user,result.bootstrap)}
   if((modalKind==='invoice'&&result?.invoice&&Number(result.invoice.total)-Number(result.invoice.paid||0)>0)||(modalKind==='sale'&&result?.sale&&result.sale.status!=='paid'))adjustBadges({unpaidDelta:1});
   setForm({...blankForm,lines:[blankLine()]});revalidateSoon();
  }catch(e){
   if(modalKind==='sale'&&e.code==='NETWORK'){
    try{await queueOfflineSale();return}catch{/* fall through to rollback */}
   }
   if(optimistic)setData(prev=>({...prev,[optimistic[0]]:optimisticRemove(prev[optimistic[0]],tempId)}));setData(prev=>({...prev,products:stockSnapshot}));
   if(modalKind==='contact'&&e.code==='DUPLICATE_CONTACT'&&e.existing){
    const open=await confirmDialog({title:'This contact already exists',message:`${e.message} Open the existing contact?`,confirmLabel:'Open existing'});
    if(open){setModal('');setQuery(e.existing.name);setActive('Contacts');return}
   }
   setError(e.message);setToast('Could not save — your entries are still in the form. '+e.message);setModal(modalKind);
  }}
 async function update(path,body){
  const id=path.split('/')[3];
  if(path.startsWith('/api/follow-ups/')&&['completed','cancelled'].includes(body.status)){
   const fu=(data.followUps||[]).find(x=>x.id===id);
   if(fu&&fu.status==='open'&&fu.due_on<new Date(Date.now()+3*3600e3).toISOString().slice(0,10))adjustBadges({followUpDelta:-1});
  }
  const snapshot=data;
  setData(prev=>{const next={...prev};for(const k of['opportunities','quotes','followUps','checks','maintenance'])if(Array.isArray(next[k]))next[k]=next[k].map(x=>x.id===id?{...x,...body}:x);return next});
  try{
   const result=await req(path,{method:'PATCH',body:JSON.stringify(body)});
   // Verify against the server's saved row (opportunity stage "Lost"
   // appeared to revert to "Won" when a stale cached list repainted).
   if(result?.opportunity)setData(prev=>({...prev,opportunities:prev.opportunities.map(x=>x.id===id?{...x,...result.opportunity}:x)}));
   if(body.stage)setToast(`Stage saved: ${titleCase(body.stage)}.`);
   else if(body.status)setToast(`Saved: ${titleCase(body.status)}.`);
   // Fresh revalidation, never a cached repaint over the saved value.
   loadView(active,{silent:true,force:true});if(active!=='Overview')loadView('Overview',{silent:true,force:true});
  }catch(e){
   setData(snapshot);
   setError(`Could not save that change — it was reverted. ${e.message}`);
   setToast('Change not saved — reverted.');
  }
 }
 const convertingRef=useRef(new Set());
 async function convertQuote(id){
  if(convertingRef.current.has(id))return;convertingRef.current.add(id);
  const quote=(data.quotes||[]).find(q=>q.id===id),tempInvId='temp-'+Math.random().toString(36).slice(2);
  // Immediate UI: quote shows converted + invoice appears at once.
  setData(prev=>({...prev,quotes:prev.quotes.map(q=>q.id===id?{...q,status:'converted'}:q),invoices:optimisticInsert(prev.invoices,applyInvoiceMoney({id:tempInvId,number:'Saving…',subtotal:quote?.subtotal,discount:quote?.discount,delivery_charges:quote?.delivery_charges,tax:quote?.tax,tax_rate_bps:quote?.tax_rate_bps??settingsVatRateBps(settings),total:quote?.total||0,paid:0,credited:0,status:'unpaid',source:'manual',contact_name:quote?.contact_name||'',contact_id:quote?.contact_id||null,created_at:new Date().toISOString()},{paid:0}))}));
  const rollback=()=>{convertingRef.current.delete(id);setData(prev=>({...prev,quotes:prev.quotes.map(q=>q.id===id?{...q,status:'accepted'}:q),invoices:optimisticRemove(prev.invoices,tempInvId)}))};
  const done=d=>{convertingRef.current.delete(id);setToast(`${d.invoice.number} created from the accepted quote.`);setData(prev=>({...prev,invoices:optimisticReplace(prev.invoices,tempInvId,normalizeDocRow(d.invoice,{contact_name:quote?.contact_name||'',contact_id:quote?.contact_id||null,tax_rate_bps:quote?.tax_rate_bps})),quotes:prev.quotes.map(q=>q.id===id?{...q,status:'converted'}:q),overview:adjustOverviewMoney(prev.overview,{invoicedDelta:Number(d.invoice.total||0),pendingDelta:Number(d.invoice.total||0),unpaidDelta:1})}));revalidateSoon()};
  let creditOverride=false;
  try{done(await req(`/api/quotes/${id}/convert`,{method:'POST',body:'{}'}))}
  catch(e){
   if(e.code==='CREDIT_LIMIT_EXCEEDED'){
    if(!(await confirmDialog({title:'Credit limit exceeded',message:`${e.message} Convert anyway?`,confirmLabel:'Convert anyway'}))){rollback();return}
    creditOverride=true;
    try{done(await req(`/api/quotes/${id}/convert`,{method:'POST',body:JSON.stringify({creditLimitOverride:true})}));return}catch(e2){if(!/serial-tracked/.test(e2.message||'')){rollback();setError(e2.message);return}}
   }else if(!/serial-tracked/.test(e.message||'')){rollback();setError(e.message);return}
   // Serial-tracked quote lines need the exact serials at conversion.
   try{
    const detail=await req(`/api/quotes/${id}`,{fresh:true});
    const tracking=[];
    for(const line of (detail.quote.lines||[])){
     if(!line.product_id)continue;
     const prod=(data.products||[]).find(x=>x.id===line.product_id);
     if(prod?.tracking_mode!=='serial')continue;
     const serialNumbers=await promptDialog({title:'Serial numbers',message:`Serial numbers for ${line.quantity} × ${line.description} (one per line or comma separated):`,confirmLabel:'Continue'});
     if(serialNumbers===null){rollback();return}
     tracking.push({productId:line.product_id,serialNumbers});
    }
    done(await req(`/api/quotes/${id}/convert`,{method:'POST',body:JSON.stringify({tracking,creditLimitOverride:creditOverride})}));
   }catch(e2){rollback();setError(e2.message)}
  }
 }
 const payingRef=useRef(new Set());
 async function recordPayment(item){
  if(item.status==='void'||payingRef.current.has(item.id))return;
  payingRef.current.add(item.id);
  try{
  // Fresh remaining (total - paid - credited) from the server, never a
  // stale list row or a carried-over amount from the last payment.
  let freshItem=item;
  try{const d=await req(`/api/invoices/${item.id}`,{fresh:true});if(d.invoice)freshItem={...item,...d.invoice,paid:d.invoice.paymentSummary?.paidSoFar??d.invoice.paid,credited:d.invoice.paymentSummary?.credited??d.invoice.credited}}catch{}
  item=freshItem;
  const balance=Math.max(0,Number(item.total)-Number(item.paid)-Number(item.credited||0));
  if(balance<=0)return;
  // Phase 6: amount is typed, never prefilled with the full balance —
  // a partial collection must not become a full payment by one Enter.
  const typed=await promptDialog({title:`Record payment — ${item.number}`,message:`Pending ${money(balance)} of ${money(item.total)} (paid ${money(item.paid)}). Type the cash amount received.`,placeholder:'Amount received, e.g. 25.00',confirmLabel:'Continue'});
  if(typed===null)return;
  const amount=Number(String(typed).replace(/[^0-9.]/g,''));
  if(!(amount>0)||Math.round(amount*100)>balance){await alertDialog({title:'Check the amount',message:`Enter an amount above zero and no more than the pending ${money(balance)}.`});return}
  const amountCents=Math.round(amount*100),remaining=balance-amountCents;
  if(!(await confirmDialog({title:'Record cash payment?',message:`Record ${money(amountCents)} cash against ${item.number}? ${remaining>0?`${money(remaining)} stays pending.`:'Invoice becomes paid in full.'}`,confirmLabel:'Record payment'})))return;
  syncInvoiceMoney({invoiceId:item.id,amountCents,paid:Number(item.paid)+amountCents,pending:remaining,status:remaining===0?'paid':'partial',optimistic:true});
  try{const d=await req(`/api/invoices/${item.id}/payments`,{method:'POST',body:JSON.stringify({amount,method:'cash',idempotencyKey:'list-'+(crypto.randomUUID?crypto.randomUUID():Date.now()+'-'+Math.random().toString(36).slice(2))})});const freshRemaining=Number(d.pending??d.balance??remaining);syncInvoiceMoney({invoiceId:item.id,paid:Number(d.paid??Number(item.paid)+amountCents),pending:freshRemaining,status:d.status});setToast(`Payment of ${money(amountCents)} recorded${freshRemaining>0?` — ${money(freshRemaining)} pending`:' — paid in full'}.`)}catch(e){setError(e.message);loadView(active,{silent:true,force:true});loadView('Overview',{silent:true,force:true})}
  }finally{payingRef.current.delete(item.id)}
 }
 async function post(path,body){try{await req(path,{method:'POST',body:JSON.stringify(body)});revalidateSoon()}catch(e){setError(e.message)}}
 async function placeOrder(id){
  const prev=(data.purchaseOrders||[]).find(x=>x.id===id);
  setData(p=>({...p,purchaseOrders:p.purchaseOrders.map(x=>x.id===id?{...x,status:'ordered'}:x)}));
  try{await req(`/api/purchase-orders/${id}/order`,{method:'POST',body:'{}'});setToast(`${prev?.number||'Purchase order'} marked ordered — use Receive stock when goods arrive.`);revalidateSoon()}
  catch(e){setData(p=>({...p,purchaseOrders:p.purchaseOrders.map(x=>x.id===id?{...x,status:prev?.status||'draft'}:x)}));setError(e.message)}
 }
 const [grn,setGrn]=useState(null);
 async function submitGrn(){
  const po=grn.po,lines=[];
  for(const line of po.lines||[]){
   const qty=Number(grn.qty[line.id]||0);if(qty<=0)continue;
   const entry={lineId:line.id,quantity:qty};
   const prod=(data.products||[]).find(x=>x.id===line.product_id);
   if(prod?.tracking_mode==='serial'){
    const serials=await promptDialog({title:'Serial numbers',message:`Serial numbers for ${qty} × ${line.product_name} (one per line or comma separated):`,confirmLabel:'Continue'});
    if(serials===null)return;entry.serialNumbers=serials;
   }else if(prod?.tracking_mode==='batch'){
    const batchCode=await promptDialog({title:'Batch / lot code',message:`Batch / lot code for ${line.product_name}:`,confirmLabel:'Continue'});
    if(batchCode===null)return;
    const expiryDate=await promptDialog({title:'Expiry date',message:`Expiry date for batch ${batchCode} (YYYY-MM-DD):`,confirmLabel:'Continue'});
    if(expiryDate===null)return;entry.batchCode=batchCode.trim();entry.expiryDate=expiryDate.trim();
   }
   lines.push(entry);
  }
  if(!lines.length){setError('Enter a quantity to receive for at least one line.');return}
  setGrn(null);
  try{await req(`/api/purchase-orders/${po.id}/receive`,{method:'POST',body:JSON.stringify({lines})});
   const full=(po.lines||[]).every(l=>Number(l.received_quantity||0)+Number(grn.qty[l.id]||0)>=Number(l.quantity));
   setToast(full?`${po.number} fully received into stock.`:`Partial receipt saved for ${po.number} — remaining quantity is still on order.`);revalidateSoon()}
  catch(e){setError(e.message)}
 }
 // Phase 3 GRN: choose partial/full quantities per line.
 function receiveOrder(id){
  const po=(data.purchaseOrders||[]).find(x=>x.id===id);if(!po)return;
  const qty={};for(const l of po.lines||[])qty[l.id]=String(Math.max(0,Number(l.quantity)-Number(l.received_quantity||0)));
  setGrn({po,qty});
 }
 async function receiveOrderFull(id){
  const po=(data.purchaseOrders||[]).find(x=>x.id===id);
  const lines=[];
  for(const line of (po?.lines||[])){
   const remaining=Number(line.quantity)-Number(line.received_quantity||0);
   if(remaining<=0)continue;
   const prod=(data.products||[]).find(x=>x.id===line.product_id);
   const entry={lineId:line.id,quantity:remaining};
   if(prod?.tracking_mode==='serial'){
    const serials=await promptDialog({title:'Serial numbers',message:`Serial numbers for ${remaining} × ${line.product_name} (one per line or comma separated):`,confirmLabel:'Continue'});
    if(serials===null)return; entry.serialNumbers=serials;
   }else if(prod?.tracking_mode==='batch'){
    const batchCode=await promptDialog({title:'Batch / lot code',message:`Batch / lot code for ${line.product_name}:`,confirmLabel:'Continue'});
    if(batchCode===null)return;
    const expiryDate=await promptDialog({title:'Expiry date',message:`Expiry date for batch ${batchCode} (YYYY-MM-DD):`,confirmLabel:'Continue'});
    if(expiryDate===null)return;
    entry.batchCode=batchCode.trim(); entry.expiryDate=expiryDate.trim();
   }
   lines.push(entry);
  }
  await post(`/api/purchase-orders/${id}/receive`,lines.length?{lines}:{});
 }
 async function completeWorkOrder(id){
  try{await req(`/api/manufacturing/orders/${id}/complete`,{method:'POST',body:'{}'});revalidateSoon()}
  catch(e){
   const msg=e.message||'';
   if(/serial-tracked/.test(msg)){
    const serialNumbers=await promptDialog({title:'Serial numbers',message:`${msg}\n\nSerial numbers for the finished units (one per line or comma separated):`,confirmLabel:'Continue'});
    if(serialNumbers===null)return;
    await post(`/api/manufacturing/orders/${id}/complete`,{serialNumbers});
   }else if(/batch-tracked/.test(msg)){
    const batchCode=await promptDialog({title:'Batch / lot code',message:`${msg}\n\nBatch / lot code for the finished units:`,confirmLabel:'Continue'});
    if(batchCode===null)return;
    const expiryDate=await promptDialog({title:'Expiry date',message:`Expiry date for batch ${batchCode} (YYYY-MM-DD):`,confirmLabel:'Continue'});
    if(expiryDate===null)return;
    await post(`/api/manufacturing/orders/${id}/complete`,{batchCode:batchCode.trim(),expiryDate:expiryDate.trim()});
   }else setError(msg);
  }
 }
 const closePeriod=async month=>{if(await confirmDialog({title:`Close accounting period ${month}?`,message:'New ledger entries dated in this month will be rejected.',confirmLabel:'Close period',danger:true}))post(`/api/accounting/periods/${month}/close`,{})};
 const reopenPeriod=async month=>{const reason=await promptDialog({title:`Reopen period ${month}?`,message:`Why should accounting period ${month} be reopened?`,confirmLabel:'Reopen period'});if(reason?.trim())post(`/api/accounting/periods/${month}/reopen`,{reason:reason.trim()})};
 async function paySupplierBill(bill){
  if(!['open','partial'].includes(bill.status))return;
  const balance=Number(bill.balance??(Number(bill.total)-Number(bill.paid)));
  if(balance<=0)return;
  const typed=await promptDialog({title:`Pay supplier bill — ${bill.number}`,message:`Pending ${money(balance)}. Type the bank payment amount.`,placeholder:'Amount paid, e.g. 25.00',confirmLabel:'Continue'});
  if(typed===null)return;
  const amount=Number(String(typed).replace(/[^0-9.]/g,''));
  if(!(amount>0)||Math.round(amount*100)>balance){await alertDialog({title:'Check the amount',message:`Enter an amount above zero and no more than the pending ${money(balance)}.`});return}
  if(!(await confirmDialog({title:'Record bank payment?',message:`Record a bank payment of ${money(Math.round(amount*100))} for ${bill.number}? ${balance-Math.round(amount*100)>0?`${money(balance-Math.round(amount*100))} stays pending.`:'Bill becomes paid in full.'}`,confirmLabel:'Record payment'})))return;
  const billCents=Math.round(amount*100),billRemaining=balance-billCents;
  setData(prev=>({...prev,bills:(prev.bills||[]).map(b=>b.id===bill.id?{...b,paid:Number(b.paid||0)+billCents,balance:billRemaining,status:billRemaining===0?'paid':'partial'}:b)}));
  try{await req(`/api/supplier-bills/${bill.id}/payments`,{method:'POST',body:JSON.stringify({amount,method:'bank'})});revalidateSoon()}
  catch(e){setData(prev=>({...prev,bills:(prev.bills||[]).map(b=>b.id===bill.id?bill:b)}));setError(e.message)}
 }
 const decideExpense=(id,decision)=>post(`/api/expenses/${id}/decision`,{decision}),payExpense=id=>post(`/api/expenses/${id}/payments`,{});
 async function switchWorkspace(id){try{const d=await req('/api/workspaces/switch',{method:'POST',body:JSON.stringify({companyId:id})});setBranchId('');cacheClear();docCacheRef.current.clear();
  // Reset ALL view data for the new company (not just overview): stale
  // Accounting/Reports figures from the previous company must not paint.
  setData(d.bootstrap?.overview?{...blankData,overview:d.bootstrap.overview}:blankData);
  setLoadedViews(new Set(d.bootstrap?.overview?['Overview']:[]));setLoading(!d.bootstrap?.overview);setError('');
  if(d.bootstrap){setModules(d.bootstrap.modules);setWorkspaces(d.bootstrap.workspaces||[]);setBranches(d.bootstrap.branches||[]);if(d.bootstrap.settings)setSettings({...defaultSettings,...d.bootstrap.settings})}onSession(d.token,d.user,d.bootstrap)}catch(e){setError(e.message)}}
 async function switchBranch(id){try{const d=await req('/api/branches/switch',{method:'POST',body:JSON.stringify({branchId:id||null})});setBranchId(id);cacheClear();docCacheRef.current.clear();
  setData(d.bootstrap?.overview?{...blankData,overview:d.bootstrap.overview}:blankData);
  setLoadedViews(new Set(d.bootstrap?.overview?['Overview']:[]));setLoading(!d.bootstrap?.overview);setError('');
  if(d.bootstrap){setModules(d.bootstrap.modules);setWorkspaces(d.bootstrap.workspaces||[]);setBranches(d.bootstrap.branches||[]);if(d.bootstrap.settings)setSettings({...defaultSettings,...d.bootstrap.settings})}
  onSession(d.token,{...user,branchId:id||null},d.bootstrap);setActive('Overview');setToast(id?`Now viewing branch: ${branches.find(b=>b.id===id)?.name||'selected branch'}. Records below are only for this branch.`:'Now viewing all branches.')}catch(e){setError(e.message)}}
 async function saveSettings(next){const prev=settings;setSettings({...defaultSettings,...next});try{const d=await req('/api/company-settings',{method:'PUT',body:JSON.stringify(next)});const saved={...defaultSettings,...d.settings};setSettings(saved);shellSave({user,bootstrap,settings:saved});if(saved.displayName)setWorkspaces(ws=>ws.map(w=>w.id===user.companyId?{...w,name:saved.displayName}:w));setToast(t('Settings saved.'));return d.settings}catch(e){setSettings(prev);throw e}}
 function prefetchDocument(kind,item){if(!item?.id)return;import('./CompanySettings.jsx').catch(()=>{});const key=kind+':'+item.id,c=docCacheRef.current.get(key);if(c&&(c.promise||Date.now()-c.at<30000))return;const promise=req(`/api/${kind==='quote'?'quotes':'invoices'}/${item.id}`,{fresh:true}).then(d=>{docCacheRef.current.set(key,{at:Date.now(),doc:d[kind]});return d[kind]}).catch(e=>{docCacheRef.current.delete(key);throw e});docCacheRef.current.set(key,{at:Date.now(),promise})}
 useEffect(()=>{if(!['Invoices','Quotes','Point of sale'].includes(active))return;const id=window.requestIdleCallback?requestIdleCallback(()=>import('./CompanySettings.jsx').catch(()=>{}),{timeout:1500}):setTimeout(()=>import('./CompanySettings.jsx').catch(()=>{}),600);return()=>{if(window.cancelIdleCallback)cancelIdleCallback(id);else clearTimeout(id)}},[active]);
 async function openDocument(kind,item){const key=kind+':'+item.id,cached=docCacheRef.current.get(key);if(cached?.doc&&Date.now()-cached.at<30000){const merged=item.paid!==undefined?applyInvoiceMoney(cached.doc,{paid:item.paymentSummary?.paidSoFar??item.paid,credited:item.paymentSummary?.credited??item.credited,status:item.status}):cached.doc;setDocPreview({kind,doc:hydrateDocVat(merged,settings)});return}setDocPreview({kind,doc:hydrateDocVat({...item,lines:item.lines||[],_loading:true},settings)});try{const doc=cached?.promise?await cached.promise:await (prefetchDocument(kind,item),docCacheRef.current.get(key).promise);setDocPreview(prev=>prev&&prev.doc.id===item.id?{kind,doc}:prev)}catch(e){setDocPreview(prev=>prev&&prev.doc.id===item.id?{kind,doc:{...prev.doc,_loading:false,_error:e.message}}:prev)}}
 const viewLoading=loading||!loadedViews.has(active);
 const today=new Date().toLocaleDateString(undefined,{weekday:'long',month:'long',day:'numeric',year:'numeric'}).toUpperCase();
 return <div className="app-shell" style={{'--brand-primary':settings.primaryColor,'--brand-accent':settings.accentColor,'--green':settings.primaryColor,'--lime':settings.accentColor}}>
  <aside className="sidebar">
   <header className="side-brand">{settings.logoDataUrl?<img className="side-logo" src={settings.logoDataUrl} alt={companyName}/>:<span className="brand-mark"><span/><span/><span/></span>}<span className="side-brand-name">Fieldnote</span><span className="side-brand-sep" aria-hidden="true"/><span className="side-tag">{t('Workspace')}</span></header>
   <button className="org-switch" onClick={()=>setSwitchOpen(v=>!v)} aria-expanded={switchOpen}><span className="org-icon">{settings.logoDataUrl?<img className="org-logo" src={settings.logoDataUrl} alt=""/>:companyName.slice(0,1).toUpperCase()}</span><span className="org-label"><b>{companyName}</b><small>{branchId?branches.find(b=>b.id===branchId)?.name||t('Branch'):t('All branches')} · {titleCase(user.role)}</small></span><ChevronsUpDown size={16}/></button>
   {switchOpen&&<div className="company-pop"><span className="pop-label">{t('COMPANY WORKSPACES')}</span>{workspaces.map(w=><button key={w.id} onClick={()=>{setSwitchOpen(false);if(w.id!==user.companyId)switchWorkspace(w.id)}}><span className="org-icon">{w.name.slice(0,1).toUpperCase()}</span><span><b>{w.name}</b><small>{w.role}</small></span>{w.id===user.companyId&&<Check size={14}/>}</button>)}<div className="branch-picker"><span className="pop-label">{t('BRANCH VIEW')}</span>{['owner','admin'].includes(user.role)&&<button onClick={()=>{setSwitchOpen(false);switchBranch('')}}><span><b>{t('All branches')}</b><small>{t('Workspace overview')}</small></span>{!branchId&&<Check size={14}/>}</button>}{branches.map(b=><button key={b.id} onClick={()=>{setSwitchOpen(false);switchBranch(b.id)}}><span><b>{b.name}</b><small>{b.address||t('Branch workspace')}</small></span>{branchId===b.id&&<Check size={14}/>}</button>)}</div></div>}
    <nav className="nav-section" aria-label="Workspace">{navGroups.map(([group,labels])=>{const items=nav.filter(([label])=>labels.includes(label)&&canViewLabel(label));if(!items.length)return null;const GroupIcon=navGroupIcons[group]||LayoutGrid;const open=openGroup===group;const badges={'Follow-ups':Number.isFinite(data.overview?.followUpsOverdue)?data.overview.followUpsOverdue:data.followUps.filter(x=>x.status==='open'&&x.due_on<new Date(Date.now()+3*3600e3).toISOString().slice(0,10)).length,Inbox:data.threads.length,Invoices:Number.isFinite(data.overview?.unpaidInvoices)?data.overview.unpaidInvoices:data.invoices.filter(x=>x.status!=='void'&&Number(x.total)-Number(x.paid)-Number(x.credited||0)>0).length,Inventory:data.products.filter(x=>Number(x.on_hand||0)<=Number(x.reorder_point||0)).length};return <div className={`nav-group${open?' open':''}`} key={group}><button type="button" className="nav-group-head" aria-expanded={open} title={t(group)} onClick={()=>setOpenGroup(open?'':group)}><GroupIcon size={17} strokeWidth={1.9}/><span>{t(group)}</span><ChevronDown size={15} className="nav-group-chevron"/></button><div className="nav-group-body"><div className="nav-items">{items.map(([label,Icon])=><button key={label} title={t(label)} className={`nav-item ${active===label?'active':''}`} onMouseEnter={()=>prefetchView(label)} onFocus={()=>prefetchView(label)} onClick={()=>{setActive(label);setQuery('')}}><Icon size={16} strokeWidth={1.9}/><span>{t(label)}</span>{badges[label]>0?<i className="nav-count">{badges[label]}</i>:(!loadedViews.has('Overview')&&['Invoices','Follow-ups'].includes(label)?<i className="nav-count nav-count-skeleton" aria-hidden="true">…</i>:null)}</button>)}</div></div></div>})}
     <div className="nav-quick">{[['Settings',Settings2],['Reports',BarChart3],['Helpdesk',LifeBuoy]].filter(([label])=>canViewLabel(label)).map(([label,Icon])=><button key={label} title={label==='Helpdesk'?t('Help & Support'):t(label)} className={`nav-quick-item ${active===label?'active':''}`} onMouseEnter={()=>prefetchView(label)} onFocus={()=>prefetchView(label)} onClick={()=>{setActive(label);setQuery('')}}><Icon size={17} strokeWidth={1.9}/><span>{label==='Helpdesk'?t('Help & Support'):t(label)}</span></button>)}</div>
    </nav>
    <div className="sidebar-spacer"/>
   <div className="side-bottom"><div className="profile"><span className="profile-avatar">{user.name.split(' ').map(x=>x[0]).slice(0,2).join('')}</span><span className="profile-data"><b>{user.name}</b><small>{user.email||(user.username?`@${user.username}`:titleCase(user.role))}</small></span><button type="button" className="sign-out-button" onClick={askSignOut} title={t('Sign out')} aria-label={t('Sign out')}><LogOut size={15}/><span>{t('Sign out')}</span></button></div></div>
  </aside>
  <main className="main-area"><header className="topbar"><div className="breadcrumb"><span className="crumb-company">{companyName}</span><span>/</span><b>{t(active)}</b></div><div className="top-actions"><button type="button" className="icon-button top-search-toggle" aria-label={t('Search')} aria-expanded={searchOpen} onClick={()=>setSearchOpen(v=>!v)}><Search size={17}/></button><div className={`top-search${searchOpen?' is-open':''}`}><Search size={15}/><input aria-label={`${t('Search')} ${t(active)}`} placeholder={`${t('Search')} ${t(active)}…`} value={query} onChange={e=>setQuery(e.target.value)}/><kbd>⌘ F</kbd></div><ViewErrorBoundary fallback={<span className="icon-button"/>}><Suspense fallback={<span className="icon-button"/>}><NotificationsBell req={req} onNavigate={setActive} initialUnread={bootstrap?.unreadNotifications||0}/></Suspense></ViewErrorBoundary><button type="button" className="top-avatar" onClick={askSignOut} title={`${user.name} · ${t('Sign out')}`} aria-label={`${user.name} · ${t('Sign out')}`}>{user.name.split(' ').map(x=>x[0]).slice(0,2).join('')}</button></div></header>
    <div className="content"><div className="view-enter" key={active}><div className="workspace-heading" data-group={(navGroups.find(([,labels])=>labels.includes(active))||['Workspace'])[0]}><span className="heading-ambient" aria-hidden="true"><i/><i/><i/></span><div className="heading-copy"><div className="date-line"><span className="live-dot"/>{today}</div><h1>{active==='Overview'?<>A clearer view,<br/><em>{user.name.split(' ')[0]}.</em></>:<>{t(active)}<br/><em>{active==='Inbox'?'keep every thread.':active==='Inventory'?'know what’s on hand.':active==='Purchasing'?'plan every delivery.':active==='Accounting'?'make every amount traceable.':'in one place.'}</em></>}</h1><p className="welcome-sub">{active==='Overview'?<>Your workspace at <b>{companyName}</b>. Live records from your team.</>: `Your ${t(active)} · ${companyName}.`}</p></div>{canEditLabel(active)&&!['Point of sale','Accounting','Follow-ups','Settings','Reports','Contracts','Rentals','Campaigns','Automation','Projects','Helpdesk','Employees','Payroll','Commissions','Documents','Storefront','Approvals','Integrations'].includes(active)&&(active!=='Companies & branches'||['owner','admin'].includes(user.role))&&(active!=='Inventory'||['owner','admin','manager','accountant'].includes(user.role))&&(!['Purchasing','Supplier bills','Accounting','Manufacturing','Quality & maintenance'].includes(active)||['owner','admin','manager','accountant'].includes(user.role))?<button className="primary-action" onClick={()=>openCreate(({Contacts:'contact','Follow-ups':'follow-up',Opportunities:'opportunity',Quotes:'quote',Invoices:'invoice',Inbox:'thread',Inventory:'product',Purchasing:'purchase-order','Supplier bills':'bill',Expenses:'expense',Accounting:'journal',Manufacturing:'bom','Quality & maintenance':'quality','Point of sale':'sale','Companies & branches':'branch'})[active]||'contact')}><Plus size={16}/>{active==='Point of sale'?'New sale':active==='Inbox'?'New conversation':active==='Inventory'?'Add product':active==='Follow-ups'?'Schedule follow-up':active==='Purchasing'?'New purchase order':active==='Supplier bills'?'Add bill':active==='Expenses'?'Submit expense':active==='Accounting'?'Journal entry':active==='Manufacturing'?'New bill of materials':active==='Quality & maintenance'?'New inspection':`Add ${{Overview:'contact','Companies & branches':'branch',Opportunities:'opportunity',Contacts:'contact',Quotes:'quote',Invoices:'invoice',Expenses:'expense'}[active]||active.toLowerCase().replace(/ies$/,'y').replace(/s$/,'')}`}</button>:null}</div>
    {(!online||unsyncedCount>0||swUpdate||installPrompt)&&<div className={`offline-banner${!online?' is-offline':''}`} role="status">
      <span>{!online?`You're offline — counter sales queue safely on this device${catalogCachedAt?` (catalog cached ${formatRiyadhDateTime(catalogCachedAt)})`:''}.`:unsyncedCount?`${unsyncedCount} offline sale(s) waiting to sync.`:swUpdate?'A new Fieldnote version is ready.':'Install Fieldnote on this device for offline counter sales.'}
      {unsyncedCount>0&&` ${unsyncedCount} queued.`}</span>
      {online&&unsyncedCount>0&&<button type="button" className="row-action" onClick={()=>syncNow(true)}>Sync now</button>}
      {swUpdate&&<button type="button" className="row-action" onClick={()=>swUpdate()}>Refresh to update</button>}
      {installPrompt&&<button type="button" className="row-action" onClick={async()=>{installPrompt.prompt();await installPrompt.userChoice.catch(()=>{});setInstallPrompt(null)}}>Install app</button>}
     </div>}
    {error&&<div className="workspace-error"><LockKeyhole size={15}/>{error}<button onClick={()=>{setError('');refresh()}}>Retry</button></div>}
    <ViewErrorBoundary key={active} label={t(active)} onRetry={()=>refresh()}><Suspense fallback={<div className="list-loading">Loading…</div>}>{active==='Overview'?<Overview data={data.overview} loading={viewLoading} onOpen={setActive} modules={modules} role={user.role} req={req} settings={settings} onOpenSettings={()=>{try{localStorage.setItem('fieldnote-settings-open','tax')}catch{} setActive('Settings')}}/>:active==='Contacts'?<Contacts items={filtered} loading={viewLoading} req={req} user={user} token={token} canEdit={canEditLabel('Contacts')} onChanged={()=>loadView('Contacts',{silent:true})}/>:active==='Follow-ups'?<FollowUps items={filtered} loading={viewLoading} canCreate={canEditLabel('Follow-ups')} onCreate={()=>openCreate('follow-up')} update={update}/>:active==='Opportunities'?<Opportunities items={filtered} loading={viewLoading} update={update}/>:active==='Quotes'?<Quotes items={filtered} loading={viewLoading} update={update} convert={convertQuote} onView={item=>openDocument('quote',item)} onPrefetch={item=>prefetchDocument('quote',item)} t={t}/>:active==='Invoices'?<Invoices items={filtered} loading={viewLoading} pay={recordPayment} token={token} onView={item=>openDocument('invoice',item)} onPrefetch={item=>prefetchDocument('invoice',item)} t={t} settings={settings} req={req} onChanged={syncInvoiceMoney} contacts={data.contacts} products={data.products} userRole={user.role} canEdit={canEditLabel('Invoices')&&['owner','admin','manager','accountant','sales'].includes(user.role)} onSettled={delta=>adjustBadges({unpaidDelta:delta})}/>:active==='Inbox'?<Inbox items={filtered} loading={viewLoading} connected={data.providerConnected} reminders={data.paymentReminders} req={req} onChanged={revalidateSoon} canSend={['owner','admin','manager','sales','accountant'].includes(user.role)}/>:active==='Inventory'?<Inventory items={filtered} loading={viewLoading} canAdjust={['owner','admin','manager','accountant'].includes(user.role)} onAdjust={product=>openCreate('adjustment',product)} movements={data.movements} onScan={code=>req(`/api/inventory/scan/${encodeURIComponent(code)}`)} warehouses={data.warehouses} onWarehouse={()=>openCreate('warehouse')} onTransfer={()=>openCreate('transfer')} canManage={['owner','admin','manager'].includes(user.role)} req={req} products={data.products} companyName={companyName} token={token} userRole={user.role} onChanged={()=>loadView('Inventory',{silent:true})}/>:active==='Purchasing'?<Purchasing loading={viewLoading} items={filtered} suppliers={data.suppliers} onCreateSupplier={()=>openCreate('supplier')} placeOrder={placeOrder} receiveOrder={receiveOrder} canManage={['owner','admin','manager','accountant'].includes(user.role)}/>:active==='Supplier bills'?<SupplierBills loading={viewLoading} items={filtered} pay={paySupplierBill} canPay={['owner','admin','manager','accountant'].includes(user.role)}/>:active==='Expenses'?<Expenses loading={viewLoading} items={filtered} decide={decideExpense} pay={payExpense} user={user}/>:active==='Accounting'?<Accounting loading={viewLoading} accounts={data.accounts} journals={data.journals} budgets={data.budgets} periods={data.periods} onJournal={()=>openCreate('journal')} onBudget={()=>openCreate('budget')} closePeriod={closePeriod} reopenPeriod={reopenPeriod} canClose={!user.branchId&&['owner','admin','accountant'].includes(user.role)} canView={['owner','admin','accountant'].includes(user.role)} canEdit={['owner','admin','accountant'].includes(user.role)} canReopen={['owner','admin'].includes(user.role)} req={req} onChanged={revalidateSoon}/>:active==='Reports'?<Reports loading={viewLoading} report={data.financial} budgets={data.budgets} cashFlow={data.cashFlow} apAging={data.apAging} arAging={data.arAging} statements={data.statements} canView={['owner','admin','accountant'].includes(user.role)} req={req} onChanged={revalidateSoon} token={token} userRole={user.role} onOpenSettings={()=>{try{localStorage.setItem('fieldnote-settings-open','backup')}catch{} setActive('Settings')}}/>:active==='Manufacturing'?<Manufacturing loading={viewLoading} boms={data.boms} orders={data.workOrders} products={data.products} onNewOrder={()=>openCreate('work-order')} complete={completeWorkOrder} canManage={['owner','admin','manager'].includes(user.role)}/>:active==='Quality & maintenance'?<QualityMaintenance loading={viewLoading} checks={data.checks} maintenance={data.maintenance} equipment={data.equipment} onEquipment={()=>openCreate('equipment')} onMaintenance={()=>openCreate('maintenance')} update={update} canManage={['owner','admin','manager'].includes(user.role)}/>:active==='Point of sale'?<POS loading={viewLoading} onNew={()=>openCreate('sale')} invoices={data.invoices.filter(x=>x.source==='pos')} req={req} settings={settings} onView={item=>openDocument('invoice',item)} onPrefetch={item=>prefetchDocument('invoice',item)} canCollect={['owner','admin','manager','cashier','accountant'].includes(user.role)} userRole={user.role} onChanged={syncInvoiceMoney} onSettled={delta=>adjustBadges({unpaidDelta:delta})} offlineQueue={offlineQueue} online={online} catalogCachedAt={catalogCachedAt} onSyncNow={()=>syncNow(true)} onQueueChanged={refreshQueue} scope={scope} companyName={companyName}/>:active==='Operations'?<Operations req={req} data={data} money={money} token={token} user={user} refresh={refresh} onNavigate={label=>{if(label==='Settings'){try{localStorage.setItem('fieldnote-settings-open','backup')}catch{}} setActive(label)}}/>:active==='Contracts'?<Contracts req={req} data={data} money={money} user={user} refresh={refresh} settings={settings}/>:active==='Rentals'?<Rentals req={req} data={data} money={money} user={user} refresh={refresh}/>:active==='Campaigns'?<Campaigns req={req} data={data} money={money} user={user} refresh={refresh}/>:active==='Automation'?<Automation req={req} data={data} money={money} user={user} refresh={refresh}/>:active==='Projects'?<Projects req={req} data={data} money={money} user={user} refresh={refresh}/>:active==='Helpdesk'?<Helpdesk req={req} data={data} money={money} user={user} refresh={refresh}/>:active==='Employees'?<Employees req={req} money={money} refresh={refresh} t={t} user={user}/>:active==='Payroll'?<Payroll req={req} money={money} token={token} refresh={refresh} t={t}/>:active==='Commissions'?<Commissions req={req} money={money} user={user} t={t}/>:active==='Documents'?<Documents req={req} token={token} refresh={refresh} t={t}/>:active==='Storefront'?<Storefront req={req} data={data} money={money} refresh={refresh} t={t} user={user}/>:active==='Approvals'?<Approvals req={req} money={money} user={user} refresh={refresh} t={t}/>:active==='Integrations'?<Integrations req={req} refresh={refresh} t={t}/>:active==='Settings'?<CompanySettings settings={settings} user={user} t={t} money={money} date={date} onSave={saveSettings} req={req} onModules={setModules}/>:active==='Companies & branches'?<CompanyView workspaces={workspaces} branches={branches} branchId={branchId} user={user} req={req} onWorkspacesChanged={()=>req('/api/workspaces').then(x=>setWorkspaces(x.workspaces||[])).catch(()=>{})} switchWorkspace={switchWorkspace} switchBranch={switchBranch} createWorkspace={()=>openCreate('workspace')} createInvitation={()=>openCreate('member-invite')}/>:<Roadmap active={active}/>}</Suspense></ViewErrorBoundary>
    <footer className="main-foot"><span>One company, one private workspace.</span><span>{companyName} <i>·</i> ALL 26 MODULES LIVE</span></footer></div>
   </div>
  </main>
  <nav className="mobile-nav">{nav.filter(([label])=>canViewLabel(label)).map(([label,Icon])=><button key={label} className={active===label?'selected':''} onMouseEnter={()=>prefetchView(label)} onFocus={()=>prefetchView(label)} aria-current={active===label?'page':undefined} ref={el=>{if(el&&active===label)el.scrollIntoView({inline:'center',block:'nearest'})}} onClick={()=>{setActive(label);setQuery('');setSearchOpen(false)}}><Icon size={17}/><span>{label==='Point of sale'?t('POS'):label==='Companies & branches'?t('Companies'):t(label)}</span></button>)}</nav>
   {modal&&<WorkspaceModal modal={modal} setModal={setModal} form={form} setForm={setForm} data={data} branches={branches} user={user} saving={saving} save={save} settings={settings} salespeople={salespeople} online={online} req={req}/>}
  {grn&&<div className="modal-scrim" onMouseDown={e=>{if(e.target===e.currentTarget)setGrn(null)}}><div className="work-modal" role="dialog" aria-modal="true" aria-label="Receive stock" onKeyDown={e=>{if(e.key==='Escape')setGrn(null)}}><div className="modal-heading"><div><span className="section-overline">GOODS RECEIVED NOTE</span><h2>Receive stock · {grn.po.number}</h2><p>Enter how much arrived now. Partial receipt keeps the rest on order.</p></div><button type="button" className="modal-close" onClick={()=>setGrn(null)}>×</button></div>
   {(grn.po.lines||[]).map(l=>{const remaining=Math.max(0,Number(l.quantity)-Number(l.received_quantity||0));return <div className="record-row" key={l.id}><span className="record-main"><b>{l.product_name}</b><small>Ordered {l.quantity} · already received {l.received_quantity||0} · remaining {remaining}</small></span><label>Receive now<input type="number" min="0" max={remaining} step="any" value={grn.qty[l.id]??''} disabled={remaining<=0} onChange={e=>setGrn(g=>({...g,qty:{...g.qty,[l.id]:e.target.value}}))}/></label></div>})}
   <div className="modal-actions"><button type="button" className="row-action" onClick={()=>setGrn(null)}>Cancel</button><button type="button" className="primary-action" onClick={submitGrn}>Save receipt</button></div></div></div>}
  {docPreview&&<ViewErrorBoundary fallback={null}><Suspense fallback={<div className="modal-scrim doc-scrim"><div className="doc-modal doc-modal-skeleton" role="status" aria-label="Opening document"><div className="doc-skeleton-head"><b>{docPreview.doc.number||'Document'}</b><span>{docPreview.doc.contact_name||''}</span></div><div className="list-skeleton"><i/><i/><i/></div><p className="ops-msg" role="status" aria-live="polite">Opening {docPreview.kind}…</p></div></div>}><DocumentPreview kind={docPreview.kind} doc={docPreview.doc} settings={settings} t={t} money={money} date={date} token={token} req={req} canPay={['owner','admin','manager','cashier','accountant'].includes(user.role)} userRole={user.role} onChanged={syncInvoiceMoney} onClose={()=>setDocPreview(null)}/></Suspense></ViewErrorBoundary>}
  {signOutOpen&&<div className="modal-scrim sign-out-scrim" onMouseDown={e=>{if(e.target===e.currentTarget&&!signingOut)setSignOutOpen(false)}}><div className="sign-out-modal" role="alertdialog" aria-modal="true" aria-labelledby="sign-out-title" aria-describedby="sign-out-desc" onKeyDown={e=>{if(e.key==='Escape'&&!signingOut)setSignOutOpen(false)}}><span className="sign-out-icon"><LogOut size={20}/></span><h2 id="sign-out-title">{t('Are you sure you want to sign out?')}</h2><p id="sign-out-desc">{user.name}{user.email?` · ${user.email}`:''} · {companyName}</p>{signOutPending>0&&<p className="sign-out-warning">{signOutPending} offline sale(s) have not synced yet. Signing out deletes them from this device and they will be lost.</p>}<div className="sign-out-actions"><button type="button" autoFocus className="sign-out-no" disabled={signingOut} onClick={()=>setSignOutOpen(false)}>{t('No, stay')}</button>{signOutPending>0&&!signingOut?<HoldConfirmButton label={t('Yes, sign out')} onConfirm={confirmSignOut}/>:<button type="button" className="sign-out-yes" disabled={signingOut} onClick={confirmSignOut}>{signingOut?t('Signing out…'):t('Yes, sign out')}</button>}</div></div></div>}
  {toast&&<div className="toast"><span className="toast-check"><Check size={15}/></span>{toast}<button type="button" aria-label="Dismiss" onClick={()=>setToast('')}>×</button></div>}
 </div>;
}

// Phase 2: shared multi-line editor for quote/invoice/POS cart,
// purchase orders and supplier bills. kind: 'sale' | 'po' | 'bill'.
function LineEditor({form,setForm,data,settings,kind}){
 const lines=form.lines?.length?form.lines:[blankLine()];
 const update=(i,patch)=>setForm({...form,lines:lines.map((l,j)=>j===i?{...l,...patch}:l)});
 const add=()=>setForm({...form,lines:[...lines,blankLine()]});
 const remove=i=>setForm({...form,lines:lines.length>1?lines.filter((_,j)=>j!==i):[blankLine()]});
 const priceField=kind==='sale'?'unitPrice':'unitCost';
 return <div className="line-editor">
  <div className="line-editor-head"><span>Line items</span><button type="button" className="small-link" onClick={add}><Plus size={13}/>Add line</button></div>
  {lines.map((line,i)=>{
   const prod=data.products.find(x=>x.id===line.productId);
   const lineAmount=Math.max(0,Math.round(Number(line.quantity||0)*Math.round(Number(line[priceField]||0)*100))-Math.round(Number(line.discount||0)*100));
   return <div className="line-row" key={i}>
    <div className="line-row-head"><b>Line {i+1}</b><b className="line-row-amount">{money(lineAmount)}</b>{lines.length>1&&<button type="button" className="row-action" onClick={()=>remove(i)}>Remove line</button>}</div>
    <Field label={kind==='po'?'Product':kind==='bill'?'Product (optional)':'Catalog product (stock will be deducted)'}>
     <select required={kind==='po'} value={line.productId||''} onChange={e=>{const product=data.products.find(x=>x.id===e.target.value);update(i,{productId:e.target.value,description:product?.name||line.description,unitPrice:product?String(Number(product.sale_price)/100):line.unitPrice,unitCost:product?String(Number(product.cost_price)/100):line.unitCost,serialNumbers:'',batchOverrideId:''})}}>
      <option value="">{kind==='po'?'Select product':kind==='bill'?'Service or non-stock cost':'No product — service / free-form (no stock change)'}</option>
      {data.products.map(pr=><option key={pr.id} value={pr.id}>{pr.name} · {pr.sku||pr.barcode||'no code'} · {new Intl.NumberFormat().format(Number(pr.on_hand||0))} {pr.unit}</option>)}
     </select></Field>
    {kind!=='po'&&<Field label={kind==='bill'?'Line description':'Item or service'} required><input required value={line.description||''} onChange={e=>update(i,{description:e.target.value})} placeholder={kind==='bill'?'Goods or service':'Describe the product or service'}/></Field>}
    <div className="form-two">
     <Field label="Quantity"><input required type="number" min="0.001" step="any" value={line.quantity} onChange={e=>update(i,{quantity:e.target.value})}/></Field>
     <Field label={kind==='sale'?`Unit price (${settings?.currencyCode||''}${settings?.pricesIncludeVat&&settings?.zatcaEnabled!==false?', incl. VAT':', ex-VAT'})`:`Unit cost (${settings?.currencyCode||''}, ex-VAT)`}><input required type="number" min="0" step="0.01" value={line[priceField]} onChange={e=>update(i,{[priceField]:sanitizeMoneyInput(e.target.value)})} placeholder="0.00"/></Field>
    </div>
    <Field label="Line discount"><input type="number" min="0" step="0.01" value={line.discount||''} onChange={e=>update(i,{discount:sanitizeMoneyInput(e.target.value)})} placeholder="0.00"/></Field>
    {kind==='sale'&&prod?.tracking_mode==='serial'&&(()=>{const chosen=new Set(String(line.serialNumbers||'').split(/[\n,;]+/).map(x=>x.trim()).filter(Boolean));const available=(data.serials||[]).filter(x=>x.product_id===prod.id);const toggle=sn=>{const next=new Set(chosen);next.has(sn)?next.delete(sn):next.add(sn);update(i,{serialNumbers:[...next].join('\n')})};return <Field label={`Serial numbers to sell (${chosen.size} chosen, quantity ${line.quantity||0})`}><div className="serial-picker">{available.length?available.slice(0,100).map(x=><label key={x.id}><input type="checkbox" checked={chosen.has(x.serial_number)} onChange={()=>toggle(x.serial_number)}/>{x.serial_number}</label>):<small>No serials in stock for this product.</small>}</div><textarea rows="2" value={line.serialNumbers||''} onChange={e=>update(i,{serialNumbers:e.target.value})} placeholder="Or scan / type serials, one per line"/></Field>})()}
    {kind==='sale'&&prod?.tracking_mode==='batch'&&<Field label="Batch (FEFO automatic — earliest expiry first)"><select value={line.batchOverrideId||''} onChange={e=>update(i,{batchOverrideId:e.target.value})}><option value="">Automatic FEFO</option>{(data.batches||[]).filter(b=>b.product_id===prod.id&&Number(b.quantity_remaining)>0).map(b=><option key={b.id} value={b.id}>Batch {b.batch_code} · expires {b.expiry_date} · {b.quantity_remaining} left{b.expiryStatus==='expired'?' · EXPIRED':''}</option>)}</select></Field>}
   </div>})}
 </div>;
}
function DocExtraFields({form,setForm,showTerms=true}){
 return <><div className="form-two">
  <Field label="Total discount"><input type="number" min="0" step="0.01" value={form.discount||''} onChange={e=>setForm({...form,discount:sanitizeMoneyInput(e.target.value)})} placeholder="0.00"/></Field>
  <Field label="Delivery charges"><input type="number" min="0" step="0.01" value={form.deliveryCharges||''} onChange={e=>setForm({...form,deliveryCharges:sanitizeMoneyInput(e.target.value)})} placeholder="0.00"/></Field>
 </div>
 {showTerms&&<Field label="Terms"><textarea rows="2" value={form.terms||''} onChange={e=>setForm({...form,terms:e.target.value})} placeholder="Payment and delivery terms printed on the document"/></Field>}</>;
}
 function WorkspaceModal({modal,setModal,form,setForm,data,branches,user,saving,save,settings,salespeople=[],online=true,req}){const [genBusy,setGenBusy]=useState(false),[genError,setGenError]=useState('');
 async function generateBarcode(){if(genBusy||!req)return;setGenBusy(true);setGenError('');try{const d=await req('/api/inventory/barcode/generate',{method:'POST',body:'{}'});setForm(prev=>({...prev,barcode:d.barcode}))}catch(e){setGenError(e.message||'Could not generate a barcode.')}finally{setGenBusy(false)}}
 return <div className="modal-scrim" onMouseDown={e=>{if(e.target===e.currentTarget)setModal('')}}><form className={`work-modal${['quote','invoice','sale','purchase-order','bill'].includes(modal)?' work-modal-wide':''}`} onSubmit={save} role="dialog" aria-modal="true" aria-label={titleCase(modal)} onKeyDown={e=>{if(e.key==='Escape')setModal('')}}><div className="modal-heading"><div><span className="section-overline">{user.companyName} · {titleCase(modal)}</span><h2>{modal==='member-invite'?'Invite a teammate':modal==='workspace'?'Create a company workspace':modal==='branch'?'Add a branch':modal==='contact'?'Add a relationship':modal==='opportunity'?'Create opportunity':modal==='product'?'Add a product':modal==='adjustment'?'Adjust warehouse stock':modal==='warehouse'?'Add a warehouse':modal==='transfer'?'Transfer stock':modal==='supplier'?'Add a supplier':modal==='purchase-order'?'Create purchase order':modal==='bill'?'Record supplier bill':modal==='expense'?'Submit expense':modal==='journal'?'Post journal entry':modal==='budget'?'Set monthly budget':modal==='bom'?'Create bill of materials':modal==='work-order'?'Create work order':modal==='quality'?'Log quality check':modal==='equipment'?'Add equipment':modal==='maintenance'?'Schedule maintenance':modal==='quote'?'Build a quote':modal==='invoice'?'Create an invoice':modal==='sale'?'Counter sale':'Start a conversation'}</h2></div><button type="button" className="modal-close" onClick={()=>setModal('')}>×</button></div>
  {modal==='member-invite'&&<><Field label="Teammate work email" required><input autoFocus type="email" required value={form.email} onChange={e=>setForm({...form,email:e.target.value})} placeholder="name@company.com"/></Field><Field label="Workspace role"><select value={form.memberRole} onChange={e=>setForm({...form,memberRole:e.target.value})}><option value="manager">Manager</option><option value="hr">HR</option><option value="member">Member</option><option value="sales">Sales</option><option value="cashier">Cashier</option><option value="accountant">Accountant</option><option value="viewer">Viewer</option><option value="admin">Administrator</option></select></Field><p className="modal-note">The invite link expires in seven days and only works for this email address. Share the copied link with the teammate.</p></>}
  {modal==='follow-up'&&<><Field label="Follow-up title" required><input autoFocus required value={form.title} onChange={e=>setForm({...form,title:e.target.value})} placeholder="Send the revised proposal"/></Field><Field label="Customer"><select value={form.contactId} onChange={e=>setForm({...form,contactId:e.target.value})}><option value="">General reminder</option>{data.contacts.map(c=><option value={c.id} key={c.id}>{c.name}</option>)}</select></Field><div className="form-two"><Field label="Due date" required><input type="date" required value={form.dueOn} onChange={e=>setForm({...form,dueOn:e.target.value})}/></Field><Field label="Notes"><input value={form.memo} onChange={e=>setForm({...form,memo:e.target.value})} placeholder="Context for the next step"/></Field></div></>}
  {modal==='workspace'&&<><Field label="Company name" required><input autoFocus required value={form.name} onChange={e=>setForm({...form,name:e.target.value})} placeholder="Company or brand name"/></Field><p className="modal-note">A new private workspace will be created under your account. Its customer, sales and billing records stay separate.</p></>}
  {modal==='branch'&&<><Field label="Branch name" required><input autoFocus required value={form.name} onChange={e=>setForm({...form,name:e.target.value})} placeholder="Downtown showroom"/></Field><Field label="Address"><input value={form.organization} onChange={e=>setForm({...form,organization:e.target.value})} placeholder="Street, city"/></Field><p className="modal-note">New branches begin with owner and admin access. Assign staff to this branch from team administration.</p></>}
  {modal==='contact'&&<><Field label="Full name" required><input autoFocus required value={form.name} onChange={e=>setForm({...form,name:e.target.value})} placeholder="Customer name"/></Field><div className="form-two"><Field label="Email"><input type="email" value={form.email} onChange={e=>setForm({...form,email:e.target.value})} placeholder="name@company.com"/></Field><Field label="WhatsApp / phone (for payment reminders)"><input value={form.phone} onChange={e=>setForm({...form,phone:e.target.value})} placeholder="+966 5x xxx xxxx (05… also works)"/></Field></div><Field label="Company"><input value={form.organization} onChange={e=>setForm({...form,organization:e.target.value})} placeholder="Company name"/></Field><div className="form-two"><Field label="Shop name"><input value={form.shopName||''} onChange={e=>setForm({...form,shopName:e.target.value})} placeholder="Shop name"/></Field><Field label="City"><input value={form.city||''} onChange={e=>setForm({...form,city:e.target.value})} placeholder="City"/></Field></div><Field label="Address"><input value={form.address||''} onChange={e=>setForm({...form,address:e.target.value})} placeholder="Street, area, city"/></Field><Field label="Buyer VAT number (B2B, 15 digits)"><input value={form.vatNumber||''} inputMode="numeric" maxLength={15} onChange={e=>setForm({...form,vatNumber:e.target.value.replace(/[^0-9]/g,'')})} placeholder="300000000000003"/></Field><div className="form-two"><Field label="Credit limit"><input type="number" min="0" step="0.01" value={form.creditLimit||''} onChange={e=>setForm({...form,creditLimit:sanitizeMoneyInput(e.target.value)})} placeholder="0 = no limit"/></Field><Field label="Payment terms (days)"><input type="number" min="0" max="365" step="1" value={form.paymentTermsDays||''} onChange={e=>setForm({...form,paymentTermsDays:e.target.value})} placeholder="e.g. 30"/></Field></div><Field label="Relationship stage"><select value={form.stage} onChange={e=>setForm({...form,stage:e.target.value})}><option value="lead">New lead</option><option value="qualified">Qualified</option><option value="customer">Customer</option></select></Field></>}
  {modal==='opportunity'&&<><Field label="Opportunity name" required><input autoFocus required value={form.title} onChange={e=>setForm({...form,title:e.target.value})} placeholder="What could you work on together?"/></Field><div className="form-two"><Field label={`Potential value (${settings?.currencyCode||''})`}><input type="number" min="0" step="0.01" value={form.amount} onChange={e=>setForm({...form,amount:e.target.value})} placeholder="0.00"/></Field><Field label="Stage"><select value={form.stage} onChange={e=>setForm({...form,stage:e.target.value})}><option value="lead">Lead</option><option value="qualified">Qualified</option><option value="proposal">Proposal</option><option value="negotiation">Negotiation</option></select></Field></div><Field label="Customer"><select value={form.contactId} onChange={e=>setForm({...form,contactId:e.target.value})}><option value="">No customer linked</option>{data.contacts.map(c=><option value={c.id} key={c.id}>{c.name}</option>)}</select></Field></>}
  {modal==='product'&&<><Field label="Product name" required><input autoFocus required value={form.name} onChange={e=>setForm({...form,name:e.target.value})} placeholder="Product or material name"/></Field><div className="form-two"><Field label="SKU"><input value={form.sku} onChange={e=>setForm({...form,sku:e.target.value})} placeholder="Optional unique code"/></Field><Field label="Barcode"><span className="barcode-field"><input value={form.barcode} onChange={e=>setForm({...form,barcode:e.target.value})} placeholder="Scan/type, or Generate"/><button type="button" className="row-action" disabled={genBusy} onClick={generateBarcode}>{genBusy?'Generating…':'Generate'}</button></span></Field></div><div className="form-two"><Field label="Category"><input value={form.category} onChange={e=>setForm({...form,category:e.target.value})} placeholder="Category"/></Field><Field label="Pack size"><input value={form.packSize} onChange={e=>setForm({...form,packSize:e.target.value})} placeholder="e.g. 40 kg bag, 12 × 500 g"/></Field></div><Field label="Specification (shown on storefront)"><input value={form.specification} onChange={e=>setForm({...form,specification:e.target.value})} placeholder="Grade, origin, shelf life…"/></Field><div className="form-two"><Field label="Unit"><input required value={form.unit} onChange={e=>setForm({...form,unit:e.target.value})} placeholder="each, kg, box"/></Field></div><div className="form-two"><Field label={`Cost (${settings?.currencyCode||''})`}><input type="number" min="0" step="0.01" value={form.costPrice} onChange={e=>setForm({...form,costPrice:e.target.value})}/></Field><Field label={`Sale price (${settings?.currencyCode||''})`}><input type="number" min="0" step="0.01" value={form.salePrice} onChange={e=>setForm({...form,salePrice:e.target.value})}/></Field></div><div className="form-two"><Field label="Low-stock threshold"><input type="number" min="0" step="any" value={form.reorderPoint} onChange={e=>setForm({...form,reorderPoint:e.target.value})}/></Field><Field label="Opening quantity"><input type="number" min="0" step="any" value={form.openingQuantity} onChange={e=>setForm({...form,openingQuantity:e.target.value})}/></Field></div><Field label="Stock tracking"><select value={form.trackingMode||'none'} onChange={e=>setForm({...form,trackingMode:e.target.value})}><option value="none">No tracking</option><option value="serial">Serial numbers (one per unit)</option><option value="batch">Batch / lot + expiry date</option></select></Field>{form.trackingMode==='serial'&&<Field label="Opening serial numbers (one per line, must match opening quantity)"><textarea rows="4" value={form.serialNumbers||''} onChange={e=>setForm({...form,serialNumbers:e.target.value})} placeholder={'SN-1001\nSN-1002'}/></Field>}{form.trackingMode==='batch'&&<div className="form-two"><Field label="Opening batch / lot code"><input value={form.batchCode||''} onChange={e=>setForm({...form,batchCode:e.target.value})} placeholder="LOT-2026-01"/></Field><Field label="Expiry date"><input type="date" value={form.expiryDate||''} onChange={e=>setForm({...form,expiryDate:e.target.value})}/></Field></div>}<p className="modal-note">Opening quantity is saved as an auditable stock movement. Serial-tracked sales must name the exact serials; batch stock sells FEFO (earliest expiry first) and expired batches are blocked by default. Leave Barcode blank and one is auto-generated (internal EAN-13) when the product is saved — print its label from Inventory.</p>{genError&&<p className="form-error">{genError}</p>}</>}
  {modal==='adjustment'&&<><Field label="Product"><select required value={form.productId} onChange={e=>{const pr=data.products.find(x=>x.id===e.target.value);setForm({...form,productId:e.target.value,adjustmentQuantity:String(Number(pr?.on_hand||0))})}}>{data.products.map(p=><option key={p.id} value={p.id}>{p.name} · on hand {Number(p.on_hand||0)} {p.unit}</option>)}</select></Field>{data.warehouses.length>1&&<Field label="Warehouse"><select value={form.warehouseId||''} onChange={e=>setForm({...form,warehouseId:e.target.value})}>{data.warehouses.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select></Field>}<Field label="New quantity on hand" required><input autoFocus required type="number" min="0" step="any" value={form.adjustmentQuantity} onChange={e=>setForm({...form,adjustmentQuantity:e.target.value})} placeholder="e.g. 60 if 60 pieces are left"/></Field><Field label="Reason" required><input required minLength="2" value={form.adjustmentNote} onChange={e=>setForm({...form,adjustmentNote:e.target.value})} placeholder="Cycle count, damage, correction…"/></Field>{(()=>{const prod=data.products.find(x=>x.id===form.productId);if(prod?.tracking_mode==='serial')return <Field label="Serial numbers (restocking: the new serials, one per line · reducing: serials to remove, blank = oldest first)"><textarea rows="3" value={form.serialNumbers||''} onChange={e=>setForm({...form,serialNumbers:e.target.value})} placeholder={'SN-1001\nSN-1002'}/></Field>;if(prod?.tracking_mode==='batch')return <div className="form-two"><Field label="Batch / lot code (when restocking)"><input value={form.batchCode||''} onChange={e=>setForm({...form,batchCode:e.target.value})} placeholder="LOT-2026-01"/></Field><Field label="Expiry date (when restocking)"><input type="date" value={form.expiryDate||''} onChange={e=>setForm({...form,expiryDate:e.target.value})}/></Field></div>;return null})()}<p className="modal-note">Enter how many pieces are left now — for example 60 after selling 20 of 80. Batch reductions consume FEFO (expired first, for write-offs).</p></>}
  {modal==='warehouse'&&<><Field label="Warehouse name" required><input autoFocus required value={form.name} onChange={e=>setForm({...form,name:e.target.value})} placeholder="North warehouse"/></Field><Field label="Branch (optional)"><select value={form.branchId} onChange={e=>setForm({...form,branchId:e.target.value})}><option value="" disabled={!!user.branchId}>Company-wide</option>{branches.filter(b=>!user.branchId||b.id===user.branchId).map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select></Field><p className="modal-note">Warehouse balances remain inside this company workspace.</p></>}
  {modal==='transfer'&&<><Field label="Product" required><select required value={form.productId} onChange={e=>setForm({...form,productId:e.target.value})}><option value="">Select product</option>{data.products.map(p=><option key={p.id} value={p.id}>{p.name} · {p.unit}</option>)}</select></Field><div className="form-two"><Field label="From warehouse"><select required value={form.fromWarehouseId} onChange={e=>setForm({...form,fromWarehouseId:e.target.value})}><option value="">Choose source</option>{data.warehouses.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select></Field><Field label="To warehouse"><select required value={form.toWarehouseId} onChange={e=>setForm({...form,toWarehouseId:e.target.value})}><option value="">Choose destination</option>{data.warehouses.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select></Field></div><Field label="Quantity" required><input required type="number" min="0.001" step="any" value={form.quantity} onChange={e=>setForm({...form,quantity:e.target.value})}/></Field></>}
  {modal==='supplier'&&<><Field label="Supplier name" required><input autoFocus required value={form.name} onChange={e=>setForm({...form,name:e.target.value})} placeholder="Supplier or vendor"/></Field><div className="form-two"><Field label="Email"><input type="email" value={form.email} onChange={e=>setForm({...form,email:e.target.value})}/></Field><Field label="Phone"><input value={form.phone} onChange={e=>setForm({...form,phone:e.target.value})}/></Field></div><Field label="Payment terms"><input value={form.organization} onChange={e=>setForm({...form,organization:e.target.value})} placeholder="Net 30"/></Field></>}
  {modal==='purchase-order'&&<><Field label="Supplier" required><select required value={form.supplierId} onChange={e=>setForm({...form,supplierId:e.target.value})}><option value="">Select supplier</option>{data.suppliers.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></Field><LineEditor form={form} setForm={setForm} data={data} settings={settings} kind="po"/><DocExtraFields form={form} setForm={setForm}/><Field label="Note"><input value={form.memo} onChange={e=>setForm({...form,memo:e.target.value})} placeholder="Internal note"/></Field>{(()=>{const bt=buyTotalsLines(form.lines,form.discount,form.deliveryCharges);return <div className="modal-totals"><div className="modal-total-line"><span>Subtotal (ex-VAT)</span><b>{money(bt.subtotal)}</b></div>{bt.discount>0&&<div className="modal-total-line"><span>Discount</span><b>-{money(bt.discount)}</b></div>}{bt.deliveryCharges>0&&<div className="modal-total-line"><span>Delivery charges</span><b>{money(bt.deliveryCharges)}</b></div>}<div className="modal-total"><span>ORDER TOTAL (ex-VAT)</span><b>{money(bt.total)}</b></div></div>})()}<p className="modal-note">Create the order, mark it ordered, then receive it into the current branch warehouse. Line prices are net of VAT; the supplier bill records input VAT separately.</p></>}
  {modal==='bill'&&<><Field label="Supplier" required><select required value={form.supplierId} onChange={e=>setForm({...form,supplierId:e.target.value})}><option value="">Select supplier</option>{data.suppliers.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></Field><div className="form-two"><Field label="Vendor reference"><input value={form.vendorReference} onChange={e=>setForm({...form,vendorReference:e.target.value})}/></Field><Field label="Due date"><input type="date" value={form.dueDate} onChange={e=>setForm({...form,dueDate:e.target.value})}/></Field></div><LineEditor form={form} setForm={setForm} data={data} settings={settings} kind="bill"/><Field label="Input VAT (recoverable)"><input type="number" min="0" step="0.01" value={form.inputVat||''} onChange={e=>setForm({...form,inputVat:sanitizeMoneyInput(e.target.value)})} placeholder={`Blank = ${(Number(settings?.zatcaRateBps??1500)/100)}% of net`}/></Field>{(()=>{const bt=buyTotalsLines(form.lines,0,0);const net=bt.subtotal-bt.lineDiscountTotal;const vat=form.inputVat===''||form.inputVat===undefined?Math.round(net*Number(settings?.zatcaRateBps??1500)/10000):Math.round(Number(form.inputVat||0)*100);return <div className="modal-totals"><div className="modal-total-line"><span>Net amount (ex-VAT)</span><b>{money(net)}</b></div><div className="modal-total-line"><span>Input VAT</span><b>{money(vat)}</b></div><div className="modal-total"><span>TOTAL PAYABLE</span><b>{money(net+vat)}</b></div></div>})()}<p className="modal-note">Enter line costs net of VAT. Input VAT is booked to Input VAT recoverable and reduces VAT payable in the VAT report. Type 0 if the bill has no VAT.</p></>}
  {modal==='expense'&&<><div className="form-two"><Field label="Category" required><input required value={form.categoryExpense} onChange={e=>setForm({...form,categoryExpense:e.target.value})} placeholder="Travel, supplies…"/></Field><Field label="Date" required><input required type="date" value={form.occurredOn} onChange={e=>setForm({...form,occurredOn:e.target.value})}/></Field></div><Field label={`Amount (${settings?.currencyCode||''})`} required><input required type="number" min="0.01" step="0.01" value={form.amount} onChange={e=>setForm({...form,amount:e.target.value})}/></Field><Field label="Description" required><textarea required rows="3" value={form.memo} onChange={e=>setForm({...form,memo:e.target.value})} placeholder="What was this expense for?"/></Field><p className="modal-note">Submitted expenses remain pending until an authorized reviewer approves or rejects them.</p></>}
  {modal==='journal'&&<><Field label="Journal date" required><input required type="date" value={form.occurredOn} onChange={e=>setForm({...form,occurredOn:e.target.value})}/></Field><Field label="Description" required><input required minLength="3" value={form.journalDescription} onChange={e=>setForm({...form,journalDescription:e.target.value})}/></Field><div className="form-two"><Field label="Debit account"><select required value={form.accountDebit} onChange={e=>setForm({...form,accountDebit:e.target.value})}><option value="">Select account</option>{data.accounts.map(a=><option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></Field><Field label="Credit account"><select required value={form.accountCredit} onChange={e=>setForm({...form,accountCredit:e.target.value})}><option value="">Select account</option>{data.accounts.map(a=><option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></Field></div><Field label={`Amount (${settings?.currencyCode||''})`} required><input required type="number" min="0.01" step="0.01" value={form.journalAmount} onChange={e=>setForm({...form,journalAmount:e.target.value})}/></Field><p className="modal-note">The two lines post at the same amount. Posted journals are immutable.</p></>}
  {modal==='budget'&&<><Field label="Month" required><input required type="month" value={form.budgetMonth} onChange={e=>setForm({...form,budgetMonth:e.target.value})}/></Field><Field label="Expense account" required><select required value={form.accountDebit} onChange={e=>setForm({...form,accountDebit:e.target.value})}><option value="">Select account</option>{data.accounts.filter(a=>a.type==='expense').map(a=><option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}</select></Field><Field label={`Budget (${settings?.currencyCode||''})`} required><input required type="number" min="0" step="0.01" value={form.journalAmount} onChange={e=>setForm({...form,journalAmount:e.target.value})}/></Field></>}
  {modal==='bom'&&<><Field label="Finished product" required><select required value={form.productId} onChange={e=>setForm({...form,productId:e.target.value})}><option value="">Select output</option>{data.products.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></Field><Field label="Component product" required><select required value={form.componentId} onChange={e=>setForm({...form,componentId:e.target.value})}><option value="">Select component</option>{data.products.filter(p=>p.id!==form.productId).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></Field><Field label="Component units per finished unit" required><input required type="number" min="0.001" step="any" value={form.componentQuantity} onChange={e=>setForm({...form,componentQuantity:e.target.value})}/></Field></>}
  {modal==='work-order'&&<><Field label="Bill of materials" required><select required value={form.bomId} onChange={e=>setForm({...form,bomId:e.target.value})}><option value="">Select production recipe</option>{data.boms.map(b=><option key={b.id} value={b.id}>{b.product_name} · {b.component_count} components</option>)}</select></Field><Field label="Production quantity" required><input required type="number" min="0.001" step="any" value={form.quantity} onChange={e=>setForm({...form,quantity:e.target.value})}/></Field></>}
  {modal==='quality'&&<><div className="form-two"><Field label="Record type"><select value={form.subjectType} onChange={e=>setForm({...form,subjectType:e.target.value,subjectId:''})}><option value="product">Product</option><option value="work_order">Work order</option><option value="purchase_order">Purchase order</option></select></Field><Field label="Record" required><select required value={form.subjectId} onChange={e=>setForm({...form,subjectId:e.target.value})}><option value="">Choose a record…</option>{(form.subjectType==='product'?data.products:form.subjectType==='work_order'?data.workOrders:data.purchaseOrders).map(r=><option key={r.id} value={r.id}>{r.number?`${r.number} · `:''}{r.name||r.product_name||r.supplier_name||r.title||r.id}</option>)}</select></Field></div><Field label="Result"><select value={form.qualityResult} onChange={e=>setForm({...form,qualityResult:e.target.value})}><option value="pass">Pass</option><option value="conditional">Conditional</option><option value="fail">Fail</option></select></Field><Field label="Inspection details" required><textarea required rows="3" value={form.qualityDetails} onChange={e=>setForm({...form,qualityDetails:e.target.value})}/></Field></>}
  {modal==='equipment'&&<><Field label="Equipment name" required><input required autoFocus value={form.name} onChange={e=>setForm({...form,name:e.target.value})}/></Field><div className="form-two"><Field label="Serial number"><input value={form.serialNumber} onChange={e=>setForm({...form,serialNumber:e.target.value})}/></Field><Field label="Location"><input value={form.location} onChange={e=>setForm({...form,location:e.target.value})}/></Field></div></>}
  {modal==='maintenance'&&<><Field label="Equipment" required><select required value={form.equipmentId} onChange={e=>setForm({...form,equipmentId:e.target.value})}><option value="">Select equipment</option>{data.equipment.map(e=><option key={e.id} value={e.id}>{e.name} · {e.location||'No location'}</option>)}</select></Field><Field label="Maintenance task" required><input required value={form.title} onChange={e=>setForm({...form,title:e.target.value})}/></Field><Field label="Scheduled for" required><input required type="date" value={form.scheduledFor} onChange={e=>setForm({...form,scheduledFor:e.target.value})}/></Field><Field label="Notes"><textarea rows="3" value={form.memo} onChange={e=>setForm({...form,memo:e.target.value})}/></Field></>}
  {['quote','invoice','sale'].includes(modal)&&<><Field label={modal==='quote'?'Customer':'Customer (optional)'}><select value={form.contactId} onChange={e=>{const c=data.contacts.find(x=>x.id===e.target.value);setForm({...form,contactId:e.target.value,customerPhone:c?.phone||form.customerPhone||'',dueDate:modal!=='quote'&&Number(c?.paymentTermsDays||0)>0?plusDaysISO(Number(c.paymentTermsDays)):form.dueDate})}}><option value="">Walk-in / no customer linked</option>{data.contacts.map(c=><option value={c.id} key={c.id}>{c.name}{c.organization?` · ${c.organization}`:''}</option>)}</select></Field>{['owner','admin','manager'].includes(user.role)&&<Field label="Salesperson (commission attribution)"><select value={form.salespersonId||''} onChange={e=>setForm({...form,salespersonId:e.target.value})}><option value="">Me (creator)</option>{salespeople.map(s=><option value={s.id} key={s.id}>{s.name} ({s.role})</option>)}</select></Field>}{modal!=='quote'&&<><Field label="Customer WhatsApp number (optional — saved on this invoice)"><input value={form.customerPhone||''} onChange={e=>setForm({...form,customerPhone:e.target.value})} placeholder="+966 5x xxx xxxx" inputMode="tel"/></Field>{settings?.paymentCountdownEnabled!==false&&settings?.paymentAutoWhatsapp!==false&&String(form.customerPhone||'').replace(/[^0-9]/g,'').length<7&&<p className="modal-note">Customer and WhatsApp number are optional. Add a number if you want the payment reminder sent automatically when the reminder countdown ends.</p>}{form.contactId&&<label className="work-field" style={{display:'flex',gap:8,alignItems:'center'}}><input type="checkbox" checked={!!form.updateContactPhone} onChange={e=>setForm({...form,updateContactPhone:e.target.checked})}/><span>Also update this number on the customer contact</span></label>}{modal==='invoice'&&<Field label="Payment due date (optional — reminder countdown never ends before it)"><input type="date" value={form.dueDate||''} onChange={e=>setForm({...form,dueDate:e.target.value})}/></Field>}</>}{modal==='quote'&&<p className="modal-note">Catalog product stock deducted only when converted to an invoice.</p>}<LineEditor form={form} setForm={setForm} data={data} settings={settings} kind="sale"/><DocExtraFields form={form} setForm={setForm}/>{modal==='sale'&&<Field label="Payment due date (optional)"><input type="date" value={form.dueDate||''} onChange={e=>setForm({...form,dueDate:e.target.value})}/></Field>}{(()=>{const missing=sellerMissingList(settings);const contact=data.contacts.find(c=>c.id===form.contactId);return <>{missing.length>0&&<p className="modal-note seller-warning">Warning: seller {missing.join(', ')} missing in Settings — add before issuing this document.</p>}{contact&&Number(contact.creditLimit||0)>0&&<p className="modal-note">Credit limit {money(contact.creditLimit)} · pending {money(contact.pendingTotal||0)} · available credit {money(Math.max(0,Number(contact.creditLimit)-Number(contact.pendingTotal||0)))}{Number(contact.paymentTermsDays||0)>0?` · payment terms ${contact.paymentTermsDays} days`:''}. Over-limit invoices ask for confirmation.</p>}</>})()}{modal==='sale'&&!online&&<p className="modal-note offline-note">You are offline. This sale will queue on this device at the cached catalog price with a provisional receipt number, then sync automatically when the connection returns. Serial/batch products are queued too — their serials/batches are validated at sync and flagged if stock has changed.</p>}{modal==='sale'&&<><Field label="Payment"><div className="pos-pay-modes" role="radiogroup" aria-label="Payment option">{[['paid','Paid now'],['partial','Partial'],['unpaid','Unpaid (pay later)']].map(([v,label])=><button type="button" key={v} role="radio" aria-checked={(form.paymentMode||'paid')===v} className={`pos-pay-mode ${(form.paymentMode||'paid')===v?'selected':''}`} onClick={()=>setForm({...form,paymentMode:v})}>{label}</button>)}</div></Field>{form.paymentMode==='unpaid'&&<p className="modal-note">This sale will be saved as an unpaid invoice with a reminder countdown. Customer is optional — add one{String(form.customerPhone||'').replace(/[^0-9]/g,'').length<7?' with a WhatsApp number if you want the reminder sent automatically':''}.</p>}{form.paymentMode==='partial'&&<p className="modal-note">The remaining balance stays pending on this invoice with a reminder countdown. Customer is optional.</p>}{form.paymentMode==='partial'&&<Field label="Amount paid now" required><input required type="number" min="0.01" step="0.01" value={form.paidAmount||''} onChange={e=>setForm({...form,paidAmount:sanitizeMoneyInput(e.target.value)})} placeholder="0.00"/></Field>}{['partial','unpaid'].includes(form.paymentMode)&&<div className="pos-installments"><label className="work-field pos-installments-toggle"><input type="checkbox" checked={!!form.installmentEnabled} onChange={e=>setForm({...form,installmentEnabled:e.target.checked})}/><span>Installments (qiston) — split the pending balance</span></label>{form.installmentEnabled&&(()=>{const dt=docTotalsLines(settings,form.lines,form.discount,form.deliveryCharges);const paidNow=form.paymentMode==='unpaid'?0:Math.round((Number(form.paidAmount||0)+Number(form.cashAmount||0)+Number(form.cardAmount||0))*100);const pending=Math.max(0,dt.total-paidNow);const count=Math.min(60,Math.max(2,Math.floor(Number(form.installmentCount)||2)));const each=Math.floor(pending/count);const last=pending-each*(count-1);return <><div className="form-two"><Field label="Number of installments" required><input required type="number" min="2" max="60" step="1" value={form.installmentCount} onChange={e=>setForm({...form,installmentCount:e.target.value})}/></Field><Field label="Interval"><select value={form.installmentFrequency||'monthly'} onChange={e=>setForm({...form,installmentFrequency:e.target.value})}><option value="weekly">Weekly</option><option value="monthly">Monthly</option></select></Field></div><Field label="First installment due" required><input required type="date" value={form.installmentFirstDue||''} onChange={e=>setForm({...form,installmentFirstDue:e.target.value})}/></Field><p className="modal-note pos-installments-preview">{pending>0?<>Pending {money(pending)} → {count} qists of {money(each)}{last!==each?` (last ${money(last)})`:''}, {form.installmentFrequency==='weekly'?'weekly':'monthly'} from {form.installmentFirstDue||'—'}. Overdue qists remind by inbox{String(form.customerPhone||'').replace(/[^0-9]/g,'').length>=7?' and WhatsApp':''}.{!online?' You are offline — the plan is created when this sale syncs.':''}</>:'Enter the sale amount first — the pending balance will split into qists here.'}</p></>})()}</div>}{form.paymentMode!=='unpaid'&&<><Field label="Cash amount (split tender, optional)"><input type="number" min="0" step="0.01" value={form.cashAmount||''} onChange={e=>setForm({...form,cashAmount:sanitizeMoneyInput(e.target.value)})}/></Field><Field label="Card amount (split tender, optional)"><input type="number" min="0" step="0.01" value={form.cardAmount||''} onChange={e=>setForm({...form,cardAmount:sanitizeMoneyInput(e.target.value)})}/></Field><Field label="Payment method"><select value={form.method} onChange={e=>setForm({...form,method:e.target.value})}><option value="cash">Cash</option><option value="card">Card</option><option value="bank">Bank transfer</option><option value="other">Other</option></select></Field></>}</>}{(()=>{const dt=docTotalsLines(settings,form.lines,form.discount,form.deliveryCharges);const vatLabel=settings?.zatcaEnabled!==false?'VAT':(settings?.taxLabel||'Tax');return <div className="modal-totals">
<div className="modal-total-line"><span>Subtotal (ex-{vatLabel})</span><b>{money(dt.subtotal)}</b></div>
{dt.lineDiscountTotal>0&&<div className="modal-total-line"><span>Line discounts</span><b>-{money(dt.lineDiscountTotal)}</b></div>}
{dt.documentDiscount>0&&<div className="modal-total-line"><span>Total discount</span><b>-{money(dt.documentDiscount)}</b></div>}
{dt.deliveryCharges>0&&<div className="modal-total-line"><span>Delivery charges</span><b>{money(dt.deliveryCharges)}</b></div>}
{dt.rateBps>0&&<div className="modal-total-line"><span>{vatLabel} ({(dt.rateBps/100).toFixed(2).replace(/\.00$/,'')}%){dt.inclusive?' — included in unit price':''}</span><b>{money(dt.tax)}</b></div>}
<div className="modal-total"><span>{modal==='quote'?'QUOTE TOTAL':modal==='sale'?'SALE TOTAL':'INVOICE TOTAL'} (incl. {vatLabel})</span><b>{money(dt.total)}</b></div>
</div>})()}</>}
  {modal==='thread'&&<><Field label="Customer"><select value={form.contactId} onChange={e=>setForm({...form,contactId:e.target.value})}><option value="">General conversation</option>{data.contacts.map(c=><option value={c.id} key={c.id}>{c.name}</option>)}</select></Field><Field label="Subject"><input value={form.name} onChange={e=>setForm({...form,name:e.target.value})} placeholder="Optional subject"/></Field><Field label="Message" required><textarea autoFocus required rows="4" value={form.body} onChange={e=>setForm({...form,body:e.target.value})} placeholder="Add the first team note…"/></Field><p className="modal-note">This starts an internal CRM conversation. Official WhatsApp messaging needs the company’s provider setup.</p></>}
  <div className="modal-actions"><button type="button" className="quiet-action" onClick={()=>setModal('')}>Cancel</button><button className="primary-action" disabled={saving}>{saving?'Saving…':modal==='sale'?(form.installmentEnabled&&form.paymentMode!=='paid'?'Save sale + qiston plan':form.paymentMode==='unpaid'?'Save unpaid sale':form.paymentMode==='partial'?'Save partial sale':'Complete sale'):modal==='thread'?'Create conversation':modal==='adjustment'?'Record adjustment':modal==='product'?'Save product':modal==='journal'?'Post journal':modal==='work-order'?'Create work order':`Save ${modal}`}</button></div>
 </form></div>}
function Field({label,required,children}){return <label className="work-field"><span>{label}{required?' *':''}</span>{children}</label>}
function Overview({data,loading:rawLoading,onOpen,modules,role,req,settings,onOpenSettings}){const loading=rawLoading&&!(data.contacts?.length||data.opportunities?.length||data.activities?.length||Number(data.invoiceTotals?.invoiced||0)>0||Number(data.unpaidInvoices||0)>0);const sellerMissing=sellerMissingList(settings);const can=k=>!modules||!!modules.find(m=>m.key===k)?.view,canEdit=k=>!!modules?.find(m=>m.key===k)?.edit;const pipe=asArray(data.opportunities).filter(x=>!['won','lost'].includes(x.stage)).reduce((s,x)=>s+Number(x.total||0),0), stages=asArray(data.opportunities);return <><section className="overview-hero"><div className="overview-hero-copy"><span className="section-overline">TODAY AT A GLANCE</span><h2>Everything moving,<br/><em>in one calm view.</em></h2><p>Pipeline, billing and team activity — live from your company records.</p></div><ViewErrorBoundary fallback={<div className="orbital orbital-ambient orbital-fallback" aria-hidden="true"/>}><Suspense fallback={<div className="orbital orbital-ambient orbital-fallback" aria-hidden="true"/>}><OrbitalScene variant="ambient"/></Suspense></ViewErrorBoundary></section>{sellerMissing.length>0&&<section className="panel sf-dashboard-link expiry-banner seller-banner"><div><div className="section-overline">SELLER DETAILS INCOMPLETE</div><h2>Missing: {sellerMissing.join(', ')}</h2><p>ZATCA tax invoices and the QR code need the seller legal name, 15-digit VAT number, CR number and address; customers pay to your IBAN. Invoices can still be created, but they will print with a warning until these are added in Settings → Tax / ZATCA VAT.</p></div>{['owner','admin'].includes(role)&&<span><button className="small-link" onClick={onOpenSettings}>Add seller details <ArrowRight size={14}/></button></span>}</section>}{can('inventory')&&data.expiryAlerts&&(data.expiryAlerts.expired?.batches>0||data.expiryAlerts.within7?.batches>0||data.expiryAlerts.within30?.batches>0)&&<section className="panel sf-dashboard-link expiry-banner"><div><div className="section-overline">STOCK EXPIRY ALERTS</div><h2>{data.expiryAlerts.expired.batches>0?`${data.expiryAlerts.expired.quantity} expired unit(s) in stock`:data.expiryAlerts.within7.batches>0?`${data.expiryAlerts.within7.quantity} unit(s) expire within 7 days`:`${data.expiryAlerts.within30.quantity} unit(s) expire within 30 days`}</h2><p>Expired {data.expiryAlerts.expired.batches} batch(es) · ≤7 days {data.expiryAlerts.within7.batches} · ≤30 days {data.expiryAlerts.within30.batches}. Expired stock is blocked from sale by default.</p></div><span><button className="small-link" onClick={()=>onOpen('Inventory')}>Review batches <ArrowRight size={14}/></button></span></section>}{can('storefront')&&data.storefront&&<section className="panel sf-dashboard-link"><div><div className="section-overline">YOUR STOREFRONT WEBSITE</div><h2>{data.storefront.name}{data.storefront.enabled?'':' (off)'}</h2><p>{typeof window!=='undefined'?window.location.origin:''}{data.storefront.url} · {data.storefront.visits} visits</p></div><span><button className="row-action" onClick={async()=>{try{await navigator.clipboard.writeText(window.location.origin+data.storefront.url)}catch{}}}>Copy link</button><button className="small-link" onClick={()=>onOpen('Storefront')}>Manage storefronts <ArrowRight size={14}/></button></span></section>}<div className="stats-grid" aria-busy={loading||undefined}>{can('crm')&&<Stat loading={loading} title="Open pipeline" value={money(pipe)} icon={Banknote} tone="green" note={`${stages.filter(x=>!['won','lost'].includes(x.stage)).reduce((s,x)=>s+Number(x.count||0),0)} open opportunities`}/>}{can('crm')&&<Stat loading={loading} title="Recent relationships" value={String(data.contacts?.length||0)} icon={Users} tone="peach" note="Latest workspace contacts"/>}{can('invoices')&&<Stat loading={loading} title="Pending to collect" value={money(Number(data.invoiceTotals?.pending??(Number(data.invoiceTotals?.invoiced||0)-Number(data.invoiceTotals?.paid||0)-Number(data.invoiceTotals?.credited||0))))} icon={ReceiptText} tone="lilac" note={`Paid ${money(data.invoiceTotals?.paid||0)} · collected today ${money(data.invoiceTotals?.collectionsToday||0)}`}/>}</div><ViewErrorBoundary fallback={null}><Suspense fallback={<div className="panel graph-panel graph-skeleton" aria-hidden="true"/>}><OverviewGraphs req={req} money={money} onOpen={onOpen}/></Suspense></ViewErrorBoundary>{can('commissions')&&<ViewErrorBoundary fallback={null}><Suspense fallback={null}><CommissionLeaderboard req={req} money={money} onOpen={onOpen}/></Suspense></ViewErrorBoundary>}<div className="core-grid">{can('crm')&&<section className="panel"><div className="panel-heading"><div><div className="section-overline">LIVE WORKSPACE</div><h2>Sales pipeline</h2><p>Current opportunity value by stage.</p></div><button className="small-link" onClick={()=>onOpen('Opportunities')}>Open pipeline <ArrowRight size={14}/></button></div>{loading&&!stages.length?<div className="list-skeleton" aria-label="Loading pipeline"><i/><i/></div>:stages.length?<div className="stage-bars">{['lead','qualified','proposal','negotiation','won','lost'].map(s=>{const x=stages.find(v=>v.stage===s),v=Number(x?.total||0),max=Math.max(1,...stages.map(a=>Number(a.total||0)));return <div className="stage-bar-row" key={s}><span>{titleCase(s)}</span><div><i style={{width:`${Math.max(v?5:0,Math.round(v/max*100))}%`}}/></div><b>{money(v)}</b></div>})}</div>:<Empty title="Your pipeline starts here" text="Add an opportunity after you save a lead."/>}<div className="panel-divider"/><div className="panel-heading lower"><div><div className="section-overline">RECENT RELATIONSHIPS</div><h2>People your team is working with</h2></div><button className="small-link" onClick={()=>onOpen('Contacts')}>View contacts <ArrowRight size={14}/></button></div>{loading&&!data.contacts?.length?<div className="list-skeleton" aria-label="Loading contacts"><i/><i/></div>:data.contacts?.length?<div className="live-list">{data.contacts.slice(0,5).map(c=><div className="live-row" key={c.id}><Avatar name={c.name}/><span className="live-person"><b>{c.name}</b><small>{c.organization||c.email||'No company details yet'}</small></span><span className={`status-pill ${statusColor(c.stage)}`}>{titleCase(c.stage)}</span><time>{date(c.createdAt?.slice(0,10))}</time></div>)}</div>:<Empty title="No contacts yet" text="Create a lead or customer to begin building your company’s relationship history."/>}</section>}<aside className="panel activity-panel"><div className="panel-heading"><div><div className="section-overline">TEAM ACTIVITY</div><h2>What’s moving</h2></div><Activity size={17} className="panel-mark"/></div>{loading&&!data.activities?.length?<div className="list-skeleton" aria-label="Loading activity"><i/><i/></div>:data.activities?.length?<div className="timeline">{data.activities.map(a=><div className="timeline-item" key={a.id}><span className="timeline-mark"><ArrowUpRight size={13}/></span><div><p><b>{titleCase(a.kind)}</b> {a.body}</p><small>{a.user_name||'Team'} · {new Date(`${a.created_at?.replace(' ','T')}Z`).toLocaleString()}</small></div></div>)}</div>:<Empty title="A fresh start" text="Your team’s updates will show here as the work gets going."/>}<div className="rollout-note"><span><Globe2 size={16}/></span><div><b>One workspace per company</b><p>Each workspace keeps its own people, opportunities and billing records.</p></div></div></aside></div><section className="quick-grid">{canEdit('crm')&&<Quick icon={ContactRound} label="New relationship" desc="Save a lead or customer" action={()=>onOpen('Contacts')}/>}{canEdit('quotes')&&<Quick icon={FileText} label="Prepare a quote" desc="Price products or services" action={()=>onOpen('Quotes')}/>}{canEdit('pos')&&<Quick icon={ShoppingBag} label="Counter sale" desc="Record a paid POS sale" action={()=>onOpen('Point of sale')}/>}{can('inbox')&&<Quick icon={MessageSquareText} label="Team inbox" desc="Keep customer context together" action={()=>onOpen('Inbox')}/>}</section></>}
function Stat({title,value,icon:Icon,tone,note,loading}){if(loading)return <article className="stat-card stat-skeleton" aria-busy="true" aria-label={`Loading ${title}`}><div className="stat-head"><span>{title}</span><span className={`stat-icon ${tone}`}><Icon size={16}/></span></div><div className="skeleton-bar skeleton-value"/><div className="skeleton-bar skeleton-note"/></article>;return <article className="stat-card tilt-card" onMouseMove={e=>{const r=e.currentTarget.getBoundingClientRect();e.currentTarget.style.setProperty('--tilt-x',`${((e.clientX-r.left)/r.width-.5)*7}deg`);e.currentTarget.style.setProperty('--tilt-y',`${(.5-(e.clientY-r.top)/r.height)*7}deg`);e.currentTarget.style.setProperty('--shine-x',`${(e.clientX-r.left)/r.width*100}%`)}} onMouseLeave={e=>{e.currentTarget.style.setProperty('--tilt-x','0deg');e.currentTarget.style.setProperty('--tilt-y','0deg')}}><div className="stat-head"><span>{title}</span><span className={`stat-icon ${tone}`}><Icon size={16}/></span></div><div className="stat-value"><CountUp value={value}/></div><div className="stat-foot"><span>{note}</span></div></article>}
function CountUp({value}){const [shown,setShown]=useState(value);const prev=useRef(value);useEffect(()=>{const parse=v=>{const m=String(v).match(/^([^\d-]*)(-?[\d,]*\.?\d+)(.*)$/);if(!m)return null;return{pre:m[1],num:parseFloat(m[2].replaceAll(',','')),dec:(m[2].split('.')[1]||'').length,suf:m[3]}};const from=parse(prev.current),to=parse(value);prev.current=value;if(!to||window.matchMedia('(prefers-reduced-motion: reduce)').matches){setShown(value);return}const startNum=from?from.num:0;if(startNum===to.num){setShown(value);return}let raf;const t0=performance.now(),dur=750;const tick=now=>{const k=Math.min(1,(now-t0)/dur),e=1-Math.pow(1-k,3),n=startNum+(to.num-startNum)*e;setShown(to.pre+n.toLocaleString(undefined,{minimumFractionDigits:to.dec,maximumFractionDigits:to.dec})+to.suf);if(k<1)raf=requestAnimationFrame(tick);else setShown(value)};raf=requestAnimationFrame(tick);return()=>cancelAnimationFrame(raf)},[value]);return <>{shown}</>}
function Quick({icon:Icon,label,desc,action}){return <button className="quick-card tilt-card" onClick={action} onMouseMove={e=>{const r=e.currentTarget.getBoundingClientRect();e.currentTarget.style.setProperty('--tilt-x',`${((e.clientX-r.left)/r.width-.5)*7}deg`);e.currentTarget.style.setProperty('--tilt-y',`${(.5-(e.clientY-r.top)/r.height)*7}deg`);e.currentTarget.style.setProperty('--shine-x',`${(e.clientX-r.left)/r.width*100}%`)}} onMouseLeave={e=>{e.currentTarget.style.setProperty('--tilt-x','0deg');e.currentTarget.style.setProperty('--tilt-y','0deg')}}><span className="quick-icon"><Icon size={16}/></span><span><b>{label}</b><small>{desc}</small></span><ArrowRight size={14}/></button>}
function Avatar({name}){return <span className="person-avatar">{String(name||'?').split(' ').slice(0,2).map(x=>x[0]).join('').toUpperCase()}</span>}
function Empty({title,text}){return <div className="empty-state"><span><ArrowDownRight size={16}/></span><b>{title}</b><p>{text}</p></div>}
function ListPanel({label,title,items,loading,children,empty='Nothing here yet'}){return <section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">{label}</div><h2>{title}</h2><p>{loading&&!items.length?'Loading records…':`${items.length} ${items.length===1?'record':'records'} in this view.`}</p></div></div>{loading&&!items.length?<div className="list-skeleton" aria-label="Loading records"><i/><i/><i/><i/></div>:items.length?<div className="records-table">{children}</div>:<Empty title={empty} text="Add the first record to this workspace."/>}</section>}
function Contacts({items,loading,req,user,canEdit,onChanged,token}){
 const stages=['lead','qualified','customer','inactive'];
 const [q,setQ]=useState(''),[detail,setDetail]=useState(null),[edit,setEdit]=useState(null),[busy,setBusy]=useState(false),[note,setNote]=useState('');
 const canDelete=['owner','admin','manager'].includes(user?.role);
 const shown=q.trim()?items.filter(c=>`${c.name} ${c.email||''} ${c.phone||''} ${c.organization||''} ${c.shopName||''} ${c.city||''} ${c.address||''}`.toLowerCase().includes(q.trim().toLowerCase())):items;
 async function openDetail(c){
  setDetail({contact:c,summary:null,loading:true});setNote('');
  try{const d=await req(`/api/contacts/${c.id}`,{fresh:true});setDetail({contact:d.contact,summary:d.summary,loading:false})}
  catch(e){setDetail({contact:c,summary:null,loading:false,error:e.message})}
 }
 async function saveEdit(e){
  e.preventDefault();if(busy)return;setBusy(true);
  try{
   await req(`/api/contacts/${edit.id}`,{method:'PATCH',body:JSON.stringify({name:edit.name,email:edit.email||'',phone:edit.phone||'',organization:edit.organization||'',city:edit.city||'',address:edit.address||'',shopName:edit.shopName||'',stage:edit.stage,vatNumber:edit.vatNumber||'',notes:edit.notes||'',creditLimit:Number(edit.creditLimit||0),paymentTermsDays:Math.floor(Number(edit.paymentTermsDays||0))})});
   setEdit(null);setNote(`${edit.name} saved.`);onChanged?.();
   if(detail?.contact?.id===edit.id)openDetail({...detail.contact,...edit});
  }catch(err){setNote(err.message||'Could not save this contact.')}
  finally{setBusy(false)}
 }
 async function remove(c){
  if(!(await confirmDialog({title:`Delete contact "${c.name}"?`,message:'Their invoices and history stay, unlinked from this contact.',confirmLabel:'Delete',danger:true})))return;
  setBusy(true);
  try{await req(`/api/contacts/${c.id}`,{method:'DELETE'});setDetail(null);setNote(`${c.name} deleted.`);onChanged?.()}
  catch(err){setNote(err.message||'Could not delete this contact.')}
  finally{setBusy(false)}
 }
 return <section className="panel list-panel">
  <div className="panel-heading"><div><div className="section-overline">CUSTOMER DIRECTORY</div><h2>Relationships by stage</h2>
  <p>Move a lead through qualification into an active customer relationship. Tap a card for details.</p></div></div>
  <div className="pos-unpaid-tools"><input aria-label="Search contacts" placeholder="Search name, email, phone, company, shop or city…" value={q} onChange={e=>setQ(e.target.value)}/><ExportCsvButton token={token} kind="contacts" label="Export contacts CSV" role={user?.role}/></div>
  {note&&<p className="ops-msg" role="status" aria-live="polite">{note}</p>}
  {loading&&!items.length?<div className="list-skeleton" aria-label="Loading contacts"><i/><i/><i/><i/></div>
  :shown.length?<div className="records-table">{stages.map(stage=>{const rows=shown.filter(c=>c.stage===stage);return <section key={stage} className="lead-stage">
    <div className="lead-stage-heading"><span>{titleCase(stage)}</span><b>{rows.length}</b></div>
    {rows.length?rows.map(c=><div className="record-row contact-record contact-clickable" key={c.id} role="button" tabIndex={0}
      onClick={()=>openDetail(c)} onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openDetail(c)}}}>
      <Avatar name={c.name}/><span className="record-main"><b>{c.name}</b><small>{[c.shopName,c.organization,c.city].filter(Boolean).join(' · ')||c.email||c.phone||'No contact details yet'}{c.phone&&(c.organization||c.shopName)?` · ${c.phone}`:''}</small></span>
      <span className="record-date">{date(c.createdAt?.slice(0,10))}</span>
      {canEdit&&<button type="button" className="row-action" onClick={e=>{e.stopPropagation();setEdit({...c,vatNumber:c.vatNumber||'',creditLimit:c.creditLimit?String(Number(c.creditLimit)/100):'',paymentTermsDays:c.paymentTermsDays||''})}}>Edit</button>}
      {canDelete&&<button type="button" className="row-action danger" disabled={busy} onClick={e=>{e.stopPropagation();remove(c)}}>Delete</button>}
    </div>):<div className="lead-stage-empty">No {stage} records{q.trim()?' match your search':''}</div>}
   </section>})}</div>
  :<Empty title={q.trim()?'No contacts match your search':'No relationships yet'} text={q.trim()?'Try a different name, email, phone or company.':'Create a lead or customer to begin building your company’s relationship history.'}/>}
  {detail&&<div className="modal-scrim" onMouseDown={e=>{if(e.target===e.currentTarget)setDetail(null)}}><div className="work-modal contact-detail-modal" role="dialog" aria-modal="true" aria-label="Contact details" onKeyDown={e=>{if(e.key==='Escape')setDetail(null)}}>
   <div className="modal-heading"><div><span className="section-overline">CONTACT · {titleCase(detail.contact.stage)}</span><h2>{detail.contact.name}</h2></div>
   <button type="button" className="modal-close" onClick={()=>setDetail(null)}>×</button></div>
   <div className="contact-detail-grid">
    <span><small>Company</small><b>{detail.contact.organization||'—'}</b></span>
    <span><small>Shop name</small><b>{detail.contact.shopName||'—'}</b></span>
    <span><small>City</small><b>{detail.contact.city||'—'}</b></span>
    <span><small>Address</small><b>{detail.contact.address||'—'}</b></span>
    <span><small>Email</small><b>{detail.contact.email||'—'}</b></span>
    <span><small>Phone / WhatsApp</small><b>{detail.contact.phone||'—'}</b></span>
    <span><small>VAT number</small><b>{detail.contact.vatNumber||'—'}</b></span>
    <span><small>Credit limit</small><b>{Number(detail.contact.creditLimit||0)>0?money(detail.contact.creditLimit):'No limit set'}</b></span>
    <span><small>Payment terms</small><b>{Number(detail.contact.paymentTermsDays||0)>0?`${detail.contact.paymentTermsDays} days`:'—'}</b></span>
    {Number(detail.contact.creditLimit||0)>0&&<span><small>Available credit</small><b>{money(Math.max(0,Number(detail.contact.creditLimit)-Number(detail.summary?.pendingTotal??detail.contact.pendingTotal??0)))}</b></span>}
    <span><small>Customer since</small><b>{date(detail.contact.createdAt?.slice(0,10))}</b></span>
    {detail.summary&&<><span><small>Invoices</small><b>{detail.summary.invoiceCount} · {money(detail.summary.invoicedTotal)}</b></span>
    <span><small>Pending to collect</small><b>{money(detail.summary.pendingTotal)}</b></span></>}
   </div>
   {detail.contact.notes&&<p className="ops-msg" role="status" aria-live="polite">{detail.contact.notes}</p>}
   {detail.loading?<div className="list-skeleton" aria-label="Loading contact details"><i/><i/></div>
   :detail.error?<p className="form-error">Could not load full details: {detail.error}</p>
   :detail.summary&&<div className="contact-detail-lists">
     {!!detail.summary.invoices.length&&<><h4>Recent invoices</h4>{detail.summary.invoices.map(i=><div className="record-row" key={i.id}><span className="record-main"><b>{i.number}</b><small>{titleCase(i.status)} · {date(i.created_at?.slice(0,10))}</small></span><b className="record-value">{money(i.total)}</b></div>)}</>}
     {!!detail.summary.opportunities.length&&<><h4>Opportunities</h4>{detail.summary.opportunities.map(o=><div className="record-row" key={o.id}><span className="record-main"><b>{o.title}</b><small>{titleCase(o.stage)}</small></span><b className="record-value">{money(o.amount)}</b></div>)}</>}
     {!!detail.summary.quotes.length&&<><h4>Quotes</h4>{detail.summary.quotes.map(x=><div className="record-row" key={x.id}><span className="record-main"><b>{x.number}</b><small>{titleCase(x.status)}</small></span><b className="record-value">{money(x.total)}</b></div>)}</>}
     {!!detail.summary.followUps.length&&<><h4>Follow-ups</h4>{detail.summary.followUps.map(f=><div className="record-row" key={f.id}><span className="record-main"><b>{f.title}</b><small>Due {date(f.due_on)} · {titleCase(f.status)}</small></span></div>)}</>}
     {!detail.summary.invoices.length&&!detail.summary.opportunities.length&&!detail.summary.quotes.length&&!detail.summary.followUps.length&&<p className="ops-empty">No invoices, quotes, opportunities or follow-ups linked yet.</p>}
   </div>}
   <div className="modal-actions">
    {canDelete&&<button type="button" className="quiet-action danger" disabled={busy} onClick={()=>remove(detail.contact)}>Delete contact</button>}
    {canEdit&&<button type="button" className="primary-action" onClick={()=>setEdit({...detail.contact,creditLimit:detail.contact.creditLimit?String(Number(detail.contact.creditLimit)/100):'',paymentTermsDays:detail.contact.paymentTermsDays||''})}>Edit contact</button>}
   </div>
  </div></div>}
  {edit&&<div className="modal-scrim" onMouseDown={e=>{if(e.target===e.currentTarget)setEdit(null)}}><form className="work-modal" onSubmit={saveEdit} role="dialog" aria-modal="true" aria-label="Edit record" onKeyDown={e=>{if(e.key==='Escape')setEdit(null)}}>
   <div className="modal-heading"><div><span className="section-overline">EDIT CONTACT</span><h2>{edit.name}</h2></div>
   <button type="button" className="modal-close" onClick={()=>setEdit(null)}>×</button></div>
   <Field label="Full name" required><input autoFocus required value={edit.name||''} onChange={e=>setEdit({...edit,name:e.target.value})}/></Field>
   <div className="form-two">
    <Field label="Email"><input type="email" value={edit.email||''} onChange={e=>setEdit({...edit,email:e.target.value})}/></Field>
    <Field label="Phone / WhatsApp"><input value={edit.phone||''} onChange={e=>setEdit({...edit,phone:e.target.value})} inputMode="tel"/></Field>
   </div>
   <Field label="Company / organization"><input value={edit.organization||''} onChange={e=>setEdit({...edit,organization:e.target.value})}/></Field>
   <div className="form-two">
    <Field label="Shop name"><input value={edit.shopName||''} onChange={e=>setEdit({...edit,shopName:e.target.value})} placeholder="Shop name"/></Field>
    <Field label="City"><input value={edit.city||''} onChange={e=>setEdit({...edit,city:e.target.value})} placeholder="City"/></Field>
   </div>
   <Field label="Address"><input value={edit.address||''} onChange={e=>setEdit({...edit,address:e.target.value})} placeholder="Street, area, city"/></Field>
   <div className="form-two">
    <Field label="Stage"><select value={edit.stage||'lead'} onChange={e=>setEdit({...edit,stage:e.target.value})}>{stages.map(x=><option key={x} value={x}>{titleCase(x)}</option>)}</select></Field>
    <Field label="VAT number (15 digits)"><input value={edit.vatNumber||''} inputMode="numeric" maxLength={15} onChange={e=>setEdit({...edit,vatNumber:e.target.value.replace(/[^0-9]/g,'')})}/></Field>
   </div>
   <div className="form-two">
    <Field label="Credit limit"><input type="number" min="0" step="0.01" value={edit.creditLimit||''} onChange={e=>setEdit({...edit,creditLimit:sanitizeMoneyInput(e.target.value)})} placeholder="0 = no limit"/></Field>
    <Field label="Payment terms (days)"><input type="number" min="0" max="365" step="1" value={edit.paymentTermsDays||''} onChange={e=>setEdit({...edit,paymentTermsDays:e.target.value})} placeholder="e.g. 30"/></Field>
   </div>
   <Field label="Notes"><textarea rows="3" value={edit.notes||''} onChange={e=>setEdit({...edit,notes:e.target.value})}/></Field>
   <div className="modal-actions"><button type="button" className="quiet-action" onClick={()=>setEdit(null)}>Cancel</button>
   <button className="primary-action" disabled={busy}>{busy?'Saving…':'Save contact'}</button></div>
  </form></div>}
 </section>}
function FollowUps({items,loading,onCreate,update,canCreate=true}){return <><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">RELATIONSHIP MOMENTUM</div><h2>Scheduled follow-ups</h2><p>Keep the next customer action visible to the team.</p></div>{canCreate&&<button className="primary-action" onClick={onCreate}><Plus size={14}/>Schedule follow-up</button>}</div>{loading&&!items.length?<div className="list-skeleton" aria-label="Loading follow-ups"><i/><i/><i/></div>:items.length?items.map(f=><div className="record-row" key={f.id}><span className="pipeline-symbol"><CalendarCheck size={15}/></span><span className="record-main"><b>{f.title}</b><small>{f.contact_name||'General reminder'} · {f.notes||f.owner_name||'No notes'}</small></span><b className="record-date">Due {date(f.due_on)}</b>{f.status==='open'&&f.due_on<new Date(Date.now()+3*3600e3).toISOString().slice(0,10)&&<span className="status-pill lost">Overdue</span>}<span className={`status-pill ${statusColor(f.status)}`}>{titleCase(f.status)}</span>{f.status==='open'&&<button className="row-action" onClick={()=>update(`/api/follow-ups/${f.id}`,{status:'completed'})}>Complete</button>}</div>):<Empty title="No follow-ups scheduled" text="Schedule a next step so customer relationships keep moving."/>}</section></>}
function Opportunities({items,loading,update}){const stages=['lead','qualified','proposal','negotiation','won','lost'];return <ListPanel label="SALES BOARD" title="Opportunities" items={items} loading={loading} empty="No opportunities yet">{items.map(o=><div className="record-row" key={o.id}><span className="pipeline-symbol"><LayoutGrid size={15}/></span><span className="record-main"><b>{o.title}</b><small>{o.contact_name||'No customer linked'}</small></span><b className="record-value">{money(o.amount)}</b><select className={`status-select ${statusColor(o.stage)}`} value={o.stage} onChange={e=>update(`/api/opportunities/${o.id}`,{stage:e.target.value})} aria-label={`Stage for ${o.title}`}>{stages.map(s=><option key={s} value={s}>{titleCase(s)}</option>)}</select></div>)}</ListPanel>}
function Quotes({items,loading,update,convert,onView,onPrefetch,t}){return <ListPanel label="SALES DOCUMENTS" title="Quotes" items={items} loading={loading} empty="No quotes created yet"><div className="doc-head" aria-hidden="true"><span>Quote / customer</span><span>Total</span><span>Status</span><span>Actions</span></div>{items.map(q=><div className="record-row doc-row" key={q.id}><span className="pipeline-symbol"><FileText size={15}/></span><span className="record-main"><b>{q.number} · {q.contact_name||'Walk-in customer'}</b><small>{q.valid_until?`Valid until ${date(q.valid_until)}`:'No expiry set'} · {date(q.created_at?.slice(0,10))}</small></span><b className="record-value">{money(q.total)}</b><span className={`status-pill ${statusColor(q.status)}`}>{titleCase(q.status)}</span><span className="row-actions">{['draft','sent'].includes(q.status)&&<select className="row-action" value="" onChange={e=>e.target.value&&update(`/api/quotes/${q.id}/status`,{status:e.target.value})} aria-label={`Update quote ${q.number}`}><option value="">Update…</option>{q.status==='draft'&&<option value="sent">Mark sent</option>}<option value="accepted">Accept</option><option value="declined">Decline</option></select>}{q.status==='accepted'&&<button className="row-action" onClick={()=>convert(q.id)}>Create invoice</button>}<button className="row-action" onClick={()=>onView(q)} onMouseEnter={()=>onPrefetch?.(q)} onTouchStart={()=>onPrefetch?.(q)} onFocus={()=>onPrefetch?.(q)}>{t('View')}</button></span></div>)}</ListPanel>}
function countdownLabel(deadline, now){
  if(!deadline) return null;
  const diff=new Date(deadline).getTime()-now;
  const abs=Math.abs(diff), d=Math.floor(abs/86400000), h=Math.floor(abs%86400000/3600000), m=Math.floor(abs%3600000/60000);
  const span=d>0?`${d}d ${h}h`:h>0?`${h}h ${m}m`:`${m}m`;
  return diff>=0?{text:`⏳ Reminder countdown: ${span} left`,tone:diff<86400000?'amber':'green'}:{text:`⚠ Reminder countdown ended ${span} ago`,tone:'red'};
}
function Invoices({items,loading,pay,onView,onPrefetch,t,settings,req,onChanged,contacts,products,canEdit,userRole,token,onSettled}){
  const [now,setNow]=useState(Date.now()),[onlyUnpaid,setOnlyUnpaid]=useState(false);
  const [tab,setTab]=useState('invoices'),[sourceInvoice,setSourceInvoice]=useState(null);
  const unpaidItems=items.filter(i=>i.status!=='void'&&Number(i.total)-Number(i.paid)-Number(i.credited||0)>0);
  const shown=onlyUnpaid?unpaidItems:items;
  useEffect(()=>{const id=setInterval(()=>setNow(Date.now()),30000);return()=>clearInterval(id)},[]);
  const [busyId,setBusyId]=useState('');
  const managerPlus=['owner','admin','manager'].includes(userRole);
  async function voidInvoice(i){
    const hasMoney=Number(i.paid)>0||Number(i.credited||0)>0;
    if(hasMoney&&!managerPlus){await alertDialog({title:'Manager approval needed',message:`${i.number} already has payments or credits, so only a manager, admin or owner can void it.`});return}
    const reason=await promptDialog({title:`Void ${i.number}?`,message:`Stock returns to inventory and the sale journal is reversed.${hasMoney?' Collected money becomes a refund payable.':''} Reason (optional):`,confirmLabel:'Void invoice',danger:true});
    if(reason===null)return;
    setBusyId(i.id);
    try{const d=await req(`/api/invoices/${i.id}/void`,{method:'POST',body:JSON.stringify({reason:reason.trim()})});
      onChanged?.({invoiceId:i.id,voided:true});
      await alertDialog({title:'Invoice voided',message:`${d.invoice.number} voided.${d.restocked?.length?` Stock returned: ${d.restocked.map(r=>`${r.quantity} × ${r.name}`).join(', ')}.`:' '}${d.refundPayable?` Refund payable: ${money(d.refundPayable)}.`:' '}`});
    }catch(e){await alertDialog({title:'Could not void invoice',message:e.message||'Could not void this invoice.'})}
    finally{setBusyId('')}
  }
  async function deleteInvoice(i){
    if(!(await confirmDialog({title:`Delete ${i.number} permanently?`,message:'Only unpaid invoices with no payments can be deleted. Stock and journal entries are reversed first.',confirmLabel:'Delete',danger:true})))return;
    setBusyId(i.id);
    try{await req(`/api/invoices/${i.id}`,{method:'DELETE'});onChanged?.({invoiceId:i.id,deleted:true})}
    catch(e){await alertDialog({title:'Could not delete invoice',message:e.message||'Could not delete this invoice.'})}
    finally{setBusyId('')}
  }
  async function addNumber(i){
    const phone=await promptDialog({title:'Customer WhatsApp number',message:`Customer WhatsApp number for ${i.number} (with country code):`,defaultValue:i.customer_phone||i.contact_phone||'',confirmLabel:'Save number'});
    if(!phone) return;
    try{await req(`/api/invoices/${i.id}/customer-phone`,{method:'POST',body:JSON.stringify({phone})});onChanged?.();}
    catch(e){await alertDialog({title:'Could not save number',message:e.message||'Could not save the number.'});}
  }
  return <><div className="pos-tabs"><button type="button" className={tab==='invoices'&&!onlyUnpaid?'selected':''} onClick={()=>{setTab('invoices');setOnlyUnpaid(false)}}>All invoices</button><button type="button" className={tab==='invoices'&&onlyUnpaid?'selected':''} onClick={()=>{setTab('invoices');setOnlyUnpaid(true)}}>Unpaid ({loading&&!items.length?'…':unpaidItems.length})</button><button type="button" className={tab==='recurring'?'selected':''} onClick={()=>setTab('recurring')}>Recurring schedules</button><button type="button" className={tab==='installments'?'selected':''} onClick={()=>setTab('installments')}>Installments (qiston)</button><ExportCsvButton token={token} kind="invoices" label="Export invoices CSV" role={userRole}/><ExportCsvButton token={token} kind="credit-notes" label="Credit notes CSV" role={userRole}/>{tab==='invoices'&&onlyUnpaid&&<span className="pos-unpaid-total">{money(unpaidItems.reduce((n,i)=>n+Number(i.total)-Number(i.paid)-Number(i.credited||0),0))} outstanding</span>}</div>
  {tab==='installments'?<ViewErrorBoundary fallback={<p className="ops-msg" role="status" aria-live="polite">Installment plans could not load. Reopen Invoices to retry.</p>}><Suspense fallback={<div className="list-skeleton" aria-label="Loading installment plans"><i/><i/></div>}><InstallmentsReport req={req} money={money} date={date} onView={onView}/></Suspense></ViewErrorBoundary>:tab==='recurring'?<ViewErrorBoundary fallback={<p className="ops-msg" role="status" aria-live="polite">Recurring schedules could not load. Reopen Invoices to retry.</p>}><Suspense fallback={<div className="list-skeleton" aria-label="Loading recurring schedules"><i/><i/></div>}><RecurringInvoices req={req} contacts={contacts} products={products} money={money} date={date} canEdit={canEdit} sourceInvoice={sourceInvoice} clearSource={()=>setSourceInvoice(null)} onChanged={onChanged}/></Suspense></ViewErrorBoundary>:<>
  <ListPanel label="BILLING" title="Invoices & receipts" items={shown} loading={loading} empty={onlyUnpaid?'No unpaid invoices':'No invoices yet'}><div className="doc-head invoice-head" aria-hidden="true"><span>Invoice / customer</span><span>Total · paid / pending</span><span>Status</span><span>Actions</span></div>{shown.map(i=>{
    const balance=i.status==='void'?0:Number(i.total)-Number(i.paid)-Number(i.credited||0);
    const cd=balance>0&&settings?.paymentCountdownEnabled!==false?countdownLabel(i.payment_deadline,now):null;
    const phone=String(i.customer_phone||i.contact_phone||'').replace(/[^0-9]/g,'');
    return <div className="record-row doc-row invoice-row" key={i.id}><span className="pipeline-symbol"><ReceiptText size={15}/></span>
      <span className="record-main"><b>{i.number} · {i.contact_name||'Walk-in customer'}</b>
      <small>{i.source==='pos'?`Counter sale · ${formatRiyadhDateTime(i.created_at)}`:date(i.created_at?.slice(0,10))}{i.due_date?` · Payment due ${date(i.due_date)}`:' · No payment due date'}{phone?` · WhatsApp +${phone}`:''}</small>
      {(cd||(balance>0&&settings?.paymentCountdownEnabled!==false&&settings?.paymentAutoWhatsapp!==false&&phone.length<7)||(i.reminder_whatsapp_status&&balance>0)||i.recurring_schedule_id||i.installment_plan_number)&&<span className="countdown-row">
        {cd&&<span className={`countdown-chip ${cd.tone}`}>{cd.text}</span>}
        {balance>0&&settings?.paymentCountdownEnabled!==false&&settings?.paymentAutoWhatsapp!==false&&phone.length<7&&<><span className="countdown-chip amber">No WhatsApp number</span><button type="button" className="row-action" onClick={()=>addNumber(i)}>Add number</button></>}
        {i.reminder_whatsapp_status&&balance>0&&<span className="countdown-chip neutral">Reminder: {String(i.reminder_whatsapp_status).replaceAll('_',' ')}</span>}
        {i.recurring_schedule_id&&<span className="countdown-chip neutral">Recurring {i.recurring_schedule_number||''} · {i.recurring_period||''}</span>}{i.installment_plan_number&&<span className={`countdown-chip ${Number(i.installment_overdue_count)>0?'red':'amber'}`}>Qiston {i.installment_plan_number}{Number(i.installment_overdue_count)>0?` · ${i.installment_overdue_count} overdue`:''}</span>}
      </span>}</span>
      <span className="invoice-balance"><b>{money(i.total)}</b><small>{i.status==='void'?'Void — nothing to collect':balance>0?`Paid ${money(i.paymentSummary?.paidSoFar??i.paid)} · Pending ${money(balance)}`:'Paid in full'}</small></span>
      <span className={`status-pill ${statusColor(i.status)}`}>{titleCase(i.status)}</span><span className="row-actions">
      {i.status!=='void'&&balance>0&&<button className="row-action" title="Record cash payment" onClick={()=>pay(i)}>Record payment</button>}
      {['owner','admin','manager','accountant'].includes(userRole)&&i.status!=='void'&&<CreditNoteButton invoice={i} req={req} money={money} onChanged={cn=>onChanged?.({invoiceId:i.id,creditedDelta:Number(cn?.amount||0),pending:cn?.pending})}/>}{canEdit&&i.status!=='void'&&<button className="row-action" title="Make recurring" onClick={()=>{setSourceInvoice(i);setTab('recurring')}}>Recurring</button>}
      {canEdit&&i.status!=='void'&&<button className="row-action danger" disabled={busyId===i.id} onClick={()=>voidInvoice(i)}>Void</button>}
      {managerPlus&&i.status==='unpaid'&&Number(i.paid)===0&&!Number(i.credited||0)&&<button className="row-action danger" disabled={busyId===i.id} onClick={()=>deleteInvoice(i)}>Delete</button>}
      <button className="row-action" onClick={()=>onView(i)} onMouseEnter={()=>onPrefetch?.(i)} onTouchStart={()=>onPrefetch?.(i)} onFocus={()=>onPrefetch?.(i)}>{t('View')}</button></span></div>})}</ListPanel></>}</>}
function Inbox({items,loading,connected,reminders,req,onChanged,canSend}){
  const [composer,setComposer]=useState(null),[busy,setBusy]=useState(false),[note,setNote]=useState('');
  async function act(path,body){
    setBusy(true);
    try{const d=await req(path,{method:'POST',body:JSON.stringify(body||{})});onChanged?.();return d;}
    catch(e){await alertDialog({title:'Something went wrong',message:e.message||'Something went wrong.'});return null;}
    finally{setBusy(false);}
  }
  async function send(){
    if(!composer) return;
    const d=await act(`/api/payment-reminders/${composer.id}/send-whatsapp`,{phone:composer.phone,message:composer.message});
    if(!d) return;
    if(d.connected){setNote('WhatsApp reminder queued — it will be delivered by the company WhatsApp connection.');setComposer(null);}
    else setComposer({...composer,waMeUrl:d.waMeUrl,notConnected:true});
  }
  return <><div className="inbox-status"><span className={connected?'connected-dot':'offline-dot'}/><div><b>{connected?'WhatsApp Business connected':'WhatsApp Business not connected'}</b><small>{connected?'Messages stay linked with their customer records.':'Connect the company’s official number and webhook to receive customer messages here.'}</small></div><span className="status-pill proposal">{connected?'Live':'Setup needed'}</span></div>
  {note&&<p className="ops-msg" role="status" aria-live="polite">{note}</p>}
  {!!reminders?.length&&<section className="panel list-panel payment-reminders"><div className="panel-heading"><div><div className="section-overline">REMINDER COUNTDOWN EXPIRED</div><h2>Overdue payment reminders</h2><p>The reminder countdown ended with a balance still unpaid. Payment due is the date the customer had to pay by; the reminder countdown is only the internal alert.</p></div></div>
    {reminders.map(r=><div className="record-row" key={r.id}><span className="pipeline-symbol"><ReceiptText size={15}/></span>
      <span className="record-main"><b>⚠ {r.customerName} · {r.invoiceNumber}</b>
      <small>Paid {r.currency} {(Number(r.paid||0)/100).toFixed(2)} · Pending {r.currency} {(Number(r.pending??r.balance)/100).toFixed(2)} payment due {r.dueDate?date(r.dueDate):'not set'} · reminder countdown ended {formatRiyadhDateTime(r.paymentDeadline)} · {r.hasNumber?`WhatsApp +${r.phone}`:'No WhatsApp number — add it to send'} · reminder {String(r.whatsappStatus||'').replaceAll('_',' ')}{r.status==='snoozed'?` · snoozed until ${String(r.snoozedUntil||'').slice(0,10)}`:''}</small></span>
      {canSend&&<><button className="primary-action" onClick={()=>setComposer({id:r.id,phone:r.phone||'',message:r.message,customerName:r.customerName,invoiceNumber:r.invoiceNumber,connected:r.whatsappConnected})}>{r.hasNumber?'Send WhatsApp reminder':'Add number & send'}</button>
      <button className="row-action" disabled={busy} onClick={()=>act(`/api/payment-reminders/${r.id}/snooze`,{days:3})}>Snooze 3d</button>
      <button className="row-action" disabled={busy} onClick={()=>act(`/api/payment-reminders/${r.id}/dismiss`)}>Dismiss</button></>}
    </div>)}
  </section>}
  <ListPanel label="TEAM CONVERSATIONS" title="Shared inbox" items={items} loading={loading} empty="No conversations yet">{items.map(t=><div className="record-row" key={t.id}><span className="pipeline-symbol"><MessageSquareText size={15}/></span><span className="record-main"><b>{t.contact_name||t.subject||'General conversation'}</b><small>{t.last_message||'Conversation started'} · {titleCase(t.channel)}</small></span><span className={`status-pill ${statusColor(t.status)}`}>{titleCase(t.status)}</span><span className="record-date">{new Date(`${t.updated_at?.replace(' ','T')}Z`).toLocaleDateString()}</span></div>)}</ListPanel>
  {composer&&<div className="modal-scrim" onMouseDown={e=>{if(e.target===e.currentTarget)setComposer(null)}}><div className="work-modal" role="dialog" aria-modal="true" aria-label="Payment reminder" onKeyDown={e=>{if(e.key==='Escape')setComposer(null)}}>
    <div className="modal-heading"><div><span className="section-overline">PAYMENT REMINDER · {composer.invoiceNumber}</span><h2>WhatsApp {composer.customerName}</h2></div><button type="button" className="modal-close" onClick={()=>setComposer(null)}>×</button></div>
    <Field label="Customer WhatsApp number (with country code)" required><input autoFocus value={composer.phone} onChange={e=>setComposer({...composer,phone:e.target.value})} placeholder="+966 5x xxx xxxx" inputMode="tel"/></Field>
    <Field label="Message" required><textarea rows="5" value={composer.message} onChange={e=>setComposer({...composer,message:e.target.value})}/></Field>
    {composer.notConnected&&<p className="form-error">WhatsApp is not connected for this company, so it cannot send automatically. Open WhatsApp with this message ready, or copy it.</p>}
    <div className="modal-actions">
      <button type="button" className="quiet-action" onClick={async()=>{try{await navigator.clipboard.writeText(composer.message);setNote('Reminder message copied.');}catch{}}}>Copy message</button>
      {composer.waMeUrl&&<a className="row-action" href={composer.waMeUrl} target="_blank" rel="noreferrer" onClick={async()=>{await act(`/api/payment-reminders/${composer.id}/mark-sent`);setComposer(null);}}>Open WhatsApp</a>}
      <button type="button" className="primary-action" disabled={busy} onClick={send}>{busy?'Sending…':'Send WhatsApp'}</button>
    </div>
  </div></div>}
  </>}
function Inventory({items,loading,canAdjust,onAdjust,movements,onScan,warehouses,onWarehouse,onTransfer,canManage,req,products,companyName,onChanged,token,userRole}){
 items=asArray(items);movements=asArray(movements);warehouses=asArray(warehouses);
 const [edit,setEdit]=useState(null),[busy,setBusy]=useState(false),[note,setNote]=useState(''),
 [selected,setSelected]=useState(()=>new Set()),[labelProducts,setLabelProducts]=useState(null);
 const toggleSelected=id=>setSelected(prev=>{const next=new Set(prev);next.has(id)?next.delete(id):next.add(id);return next});
 async function openLabels(list){
  if(busy||!list.length)return;setBusy(true);
  try{
   const ready=[];
   for(const prod of list){
    if(prod.barcode){ready.push(prod);continue}
    if(!canAdjust)throw new Error(`"${prod.name}" has no barcode yet — a manager or accountant can generate one from Edit.`);
    const d=await req('/api/inventory/barcode/generate',{method:'POST',body:'{}'});
    await req(`/api/inventory/products/${prod.id}`,{method:'PATCH',body:JSON.stringify({barcode:d.barcode})});
    ready.push({...prod,barcode:d.barcode});
   }
   setLabelProducts(ready);onChanged?.();
  }catch(err){setNote(err.message||'Could not prepare barcode labels.')}
  finally{setBusy(false)}
 }
 async function generateEditBarcode(){
  if(busy)return;setBusy(true);
  try{const d=await req('/api/inventory/barcode/generate',{method:'POST',body:'{}'});setEdit(prev=>({...prev,barcode:d.barcode}))}
  catch(err){setNote(err.message||'Could not generate a barcode.')}
  finally{setBusy(false)}
 }
 async function saveEdit(e){
  e.preventDefault();if(busy)return;setBusy(true);
  try{
   await req(`/api/inventory/products/${edit.id}`,{method:'PATCH',body:JSON.stringify({name:edit.name,sku:edit.sku||'',barcode:edit.barcode||'',category:edit.category||'',packSize:edit.pack_size||'',specification:edit.specification||'',unit:edit.unit||'each',costPrice:round2(edit.costPrice),salePrice:round2(edit.salePrice),reorderPoint:Number(edit.reorder_point||0)})});
   setNote(`${edit.name} saved.`);setEdit(null);onChanged?.();
  }catch(err){setNote(err.message||'Could not save this product.')}
  finally{setBusy(false)}
 }
 async function archiveProduct(prod){
  if(!(await confirmDialog({title:`Archive "${prod.name}"?`,message:'It disappears from the catalog, POS and storefront, but its stock and sales history stay.',confirmLabel:'Archive',danger:true})))return;
  setBusy(true);
  try{await req(`/api/inventory/products/${prod.id}/deactivate`,{method:'POST',body:'{}'});setNote(`${prod.name} archived.`);onChanged?.()}
  catch(err){setNote(err.message||'Could not archive this product.')}
  finally{setBusy(false)}
 }
 async function deleteProduct(prod){
  if(!(await confirmDialog({title:`Delete "${prod.name}" permanently?`,message:'This only works with no stock on hand and no sales history.',confirmLabel:'Delete',danger:true})))return;
  setBusy(true);
  try{await req(`/api/inventory/products/${prod.id}`,{method:'DELETE'});setNote(`${prod.name} deleted.`);onChanged?.()}
  catch(err){
   setNote(err.message||'Could not delete this product.');
   if(/Archive it instead/.test(err.message||'')&&await confirmDialog({title:`Archive "${prod.name}" instead?`,message:'It will disappear from the catalog and POS, history kept.',confirmLabel:'Archive',danger:true})){
    try{await req(`/api/inventory/products/${prod.id}/deactivate`,{method:'POST',body:'{}'});setNote(`${prod.name} archived.`);onChanged?.()}
    catch(e2){setNote(e2.message||'Could not archive this product.')}
   }
  }
  finally{setBusy(false)}
 }
const units=items.reduce((n,p)=>n+Number(p.on_hand||0),0),low=items.filter(p=>Number(p.on_hand||0)<=Number(p.reorder_point||0));return <><div className="inventory-tools"><ExportCsvButton token={token} kind="inventory" label="Export inventory CSV" role={userRole}/><span>{warehouses.length} active warehouse{warehouses.length===1?"":"s"}</span>{canManage&&<button className="small-link" onClick={onWarehouse}><Plus size={14}/>New warehouse</button>}{canManage&&warehouses.length>1&&<button className="primary-action" onClick={onTransfer}><ArrowRight size={14}/>Transfer stock</button>}</div>{note&&<p className="ops-msg" role="status" aria-live="polite">{note}</p>}<ScanLookup onScan={onScan}/><div className="stats-grid inventory-stats"><Stat title="Active products" value={loading?'…':String(items.length)} icon={Package} tone="green" note="Company catalog"/><Stat title="Units on hand" value={loading?'…':new Intl.NumberFormat().format(units)} icon={Warehouse} tone="peach" note="Current branch or workspace"/><Stat title="At reorder point" value={loading?'…':String(low.length)} icon={ScanLine} tone="lilac" note="Products at or below threshold"/><Stat title="Expiry alerts" value={loading?'…':String(items.filter(p=>Number(p.expired_quantity||0)>0||Number(p.expiring_30_quantity||0)>0).length)} icon={Package} tone="peach" note="Products expired or expiring ≤30 days"/></div><section className="panel inventory-panel"><div className="panel-heading"><div><div className="section-overline">STOCK CONTROL</div><h2>Product catalog</h2><p>Balances are calculated from the append-only movement ledger.</p></div></div>{loading?<div className="list-loading">Loading inventory…</div>:items.length?<div className="inventory-table">{selected.size>0&&<div className="label-bulk-bar"><b>{selected.size} selected</b><button className="primary-action" disabled={busy} onClick={()=>openLabels(items.filter(p=>selected.has(p.id)))}><Printer size={14}/>Print labels</button><button className="row-action" onClick={()=>setSelected(new Set())}>Clear</button></div>}<div className="inventory-head"><span className="inventory-select-head"><input type="checkbox" aria-label="Select all products" checked={items.length>0&&items.every(p=>selected.has(p.id))} onChange={e=>setSelected(e.target.checked?new Set(items.map(p=>p.id)):new Set())}/>PRODUCT</span><span>SKU / CATEGORY</span><span className="inv-num">ON HAND</span><span className="inv-num">COST PRICE</span><span className="inv-num">SELLING PRICE</span><span>STATUS</span><span className="inv-num">ACTIONS</span></div>{items.map(p=>{const qty=Number(p.on_hand||0),isLow=qty<=Number(p.reorder_point||0);return <div className="inventory-row" key={p.id}><span className="inventory-product"><input type="checkbox" aria-label={`Select ${p.name} for labels`} checked={selected.has(p.id)} onChange={()=>toggleSelected(p.id)}/><i><Package size={15}/></i><b title={p.name}>{p.name}</b></span><span className="inventory-meta"><b title={p.sku||'No SKU'}>{p.sku||'No SKU'}</b><small title={`${p.barcode?`Barcode ${p.barcode} · `:''}${p.category||'Uncategorized'}${p.tracking_mode&&p.tracking_mode!=='none'?` · ${p.tracking_mode==='serial'?'Serial tracked':'Batch tracked'}`:''}${p.nearest_expiry?` · nearest expiry ${date(p.nearest_expiry)}`:''}`}>{p.barcode?`Barcode ${p.barcode} · `:''}{p.category||'Uncategorized'}{p.tracking_mode&&p.tracking_mode!=='none'?` · ${p.tracking_mode==='serial'?'Serial tracked':'Batch tracked'}`:''}{p.nearest_expiry?` · nearest expiry ${date(p.nearest_expiry)}`:''}</small></span><span className="inventory-qty"><b>{new Intl.NumberFormat().format(qty)}</b><small>{p.unit}</small></span><span className="inventory-price inv-cost"><small>Cost price</small><b className="record-value">{money(p.cost_price)}</b></span><span className="inventory-price inv-selling"><small>Selling price</small><b className="record-value">{money(p.sale_price)}</b>{Number(p.cost_price)>0&&Number(p.sale_price)>0&&<em className={Number(p.sale_price)>=Number(p.cost_price)?'inv-margin':'inv-margin negative'}>{Math.round((Number(p.sale_price)-Number(p.cost_price))/Number(p.sale_price)*100)}% margin</em>}</span><span className={`status-pill ${Number(p.expired_quantity||0)>0?'negotiation':isLow?'negotiation':'won'}`}>{Number(p.expired_quantity||0)>0?`Expired ${p.expired_quantity}`:Number(p.expiring_30_quantity||0)>0?`Expiring ≤30d`:isLow?'Reorder':'In stock'}</span><span className="inventory-actions"><button className="row-action inv-act-label" disabled={busy} onClick={()=>openLabels([p])}><Printer size={13}/>Print label</button>{canAdjust&&<button className="row-action inv-act-adjust" onClick={()=>onAdjust(p)}>Adjust</button>}{canManage&&<><button className="row-action inv-act-edit" onClick={()=>setEdit({...p,costPrice:(Number(p.cost_price||0)/100).toFixed(2),salePrice:(Number(p.sale_price||0)/100).toFixed(2)})}>Edit</button><button className="row-action inv-act-archive" disabled={busy} onClick={()=>archiveProduct(p)}>Archive</button><button className="row-action danger inv-act-delete" disabled={busy} onClick={()=>deleteProduct(p)}>Delete</button></>}</span></div>})}</div>:<Empty title="Your catalog is ready" text="Add a product and its opening quantity to begin tracking stock."/>}</section><section className="panel list-panel inventory-history"><div className="panel-heading"><div><div className="section-overline">AUDIT TRAIL</div><h2>Recent stock movements</h2><p>Each balance change remains visible with its reason and author.</p></div></div>{loading&&!movements.length?<div className="list-skeleton" aria-label="Loading stock movements"><i/><i/></div>:movements.length?<div className="records-table">{movements.slice(0,8).map(m=><div className="record-row" key={m.id}><span className="pipeline-symbol"><ArrowUpRight size={15}/></span><span className="record-main"><b>{m.product_name} · {m.note||titleCase(m.kind)}</b><small>{m.warehouse_name} · {m.user_name||'System'} · {date(m.created_at?.slice(0,10))}</small></span><b className={`inventory-delta ${Number(m.quantity)<0?'negative':''}`}>{Number(m.quantity)>0?'+':''}{new Intl.NumberFormat().format(Number(m.quantity))}</b><span className="status-pill converted">{titleCase(m.kind)}</span></div>)}</div>:<Empty title="No movements yet" text="Opening balances and stock adjustments appear here."/>}</section>{edit&&<div className="modal-scrim" onMouseDown={e=>{if(e.target===e.currentTarget)setEdit(null)}}><form className="work-modal" onSubmit={saveEdit} role="dialog" aria-modal="true" aria-label="Edit record" onKeyDown={e=>{if(e.key==='Escape')setEdit(null)}}>
 <div className="modal-heading"><div><span className="section-overline">EDIT PRODUCT</span><h2>{edit.name}</h2></div>
 <button type="button" className="modal-close" onClick={()=>setEdit(null)}>×</button></div>
 <Field label="Product name" required><input autoFocus required value={edit.name||''} onChange={e=>setEdit({...edit,name:e.target.value})}/></Field>
 <div className="form-two">
  <Field label="SKU"><input value={edit.sku||''} onChange={e=>setEdit({...edit,sku:e.target.value})}/></Field>
  <Field label="Barcode"><span className="barcode-field"><input value={edit.barcode||''} onChange={e=>setEdit({...edit,barcode:e.target.value})} placeholder="Scan/type, or Generate"/><button type="button" className="row-action" disabled={busy} onClick={generateEditBarcode}>Generate</button></span></Field>
 </div>
 <div className="form-two">
  <Field label="Category"><input value={edit.category||''} onChange={e=>setEdit({...edit,category:e.target.value})}/></Field>
  <Field label="Pack size"><input value={edit.pack_size||''} onChange={e=>setEdit({...edit,pack_size:e.target.value})}/></Field>
 </div>
 <Field label="Specification"><textarea rows="2" value={edit.specification||''} onChange={e=>setEdit({...edit,specification:e.target.value})}/></Field>
 <div className="form-two">
  <Field label="Unit"><input value={edit.unit||'each'} onChange={e=>setEdit({...edit,unit:e.target.value})}/></Field>
  <Field label="Reorder point"><input type="number" min="0" step="any" value={edit.reorder_point??0} onChange={e=>setEdit({...edit,reorder_point:e.target.value})}/></Field>
 </div>
 <div className="form-two">
  <Field label="Cost price"><input type="number" min="0" step="0.01" value={edit.costPrice} onChange={e=>setEdit({...edit,costPrice:sanitizeMoneyInput(e.target.value)})}/></Field>
  <Field label="Sale price (ex-VAT)"><input type="number" min="0" step="0.01" value={edit.salePrice} onChange={e=>setEdit({...edit,salePrice:sanitizeMoneyInput(e.target.value)})}/></Field>
 </div>
 <p className="modal-note">Stock on hand is changed with Adjust, not here, so the movement ledger stays accurate.</p>
 <div className="modal-actions"><button type="button" className="quiet-action" onClick={()=>setEdit(null)}>Cancel</button>
 <button className="primary-action" disabled={busy}>{busy?'Saving…':'Save product'}</button></div>
</form></div>}
{labelProducts&&<BarcodeLabelModal products={labelProducts} companyName={companyName} money={money} onClose={()=>setLabelProducts(null)}/>}{req&&<ViewErrorBoundary fallback={<p className="ops-msg" role="status" aria-live="polite">Tracking panel could not load. Reopen Inventory to retry.</p>}><Suspense fallback={<div className="list-loading">Loading tracking…</div>}><TrackingPanel req={req} products={products||items} canManage={canManage} onChanged={onChanged}/></Suspense></ViewErrorBoundary>}</>}
function ScanLookup({onScan}){const[code,setCode]=useState(''),[product,setProduct]=useState(null),[error,setError]=useState('');async function lookup(e){e.preventDefault();if(!code.trim())return;setError('');try{const result=await onScan(code.trim());setProduct(result.product)}catch(e){setProduct(null);setError(e.message)}}return <section className="panel scan-panel"><div><div className="section-overline">QUICK SCAN</div><h2>Find a product</h2><p>Scan a barcode or enter an SKU.</p></div><form onSubmit={lookup}><ScanLine size={16}/><input value={code} onChange={e=>setCode(e.target.value)} aria-label="Barcode or SKU" placeholder="Barcode / SKU"/><button className="small-link">Look up</button></form><ViewErrorBoundary fallback={null}><Suspense fallback={null}><CameraScan onCode={async code=>{setCode(code);try{const result=await onScan(code);setProduct(result.product)}catch(e){setError(e.message)}}}/></Suspense></ViewErrorBoundary>{product&&<div className="scan-result"><b>{product.name}</b><span>{product.sku||product.barcode||'Product'} · {new Intl.NumberFormat().format(Number(product.on_hand||0))} {product.unit} · {money(product.sale_price)}</span></div>}{error&&<p className="scan-error">{error}</p>}</section>}

function OfflineQueuePanel({queue,online,catalogCachedAt,onSyncNow,onQueueChanged,scope,settings,companyName,req,userRole}){
  const [exceptions,setExceptions]=useState([]);
  const [note,setNote]=useState('');
  const unsynced=queue.filter(isUnsynced).length;
  const loadExceptions=useCallback(async()=>{
    if(!online)return;
    try{const d=await req('/api/pos/offline-exceptions');setExceptions(d.exceptions||[])}catch{/* keep last */}
  },[req,online]);
  useEffect(()=>{loadExceptions()},[loadExceptions,queue.length]);
  async function discard(sale){
    if(!(await confirmDialog({title:`Discard offline sale ${sale.provisionalNumber}?`,message:'It has not synced and will be permanently removed from this device.',confirmLabel:'Discard',danger:true})))return;
    await removeSale(scope,sale);onQueueChanged?.();
  }
  async function clearSynced(){
    for(const sale of queue.filter(x=>x.status==='synced'))await removeSale(scope,sale);
    onQueueChanged?.();setNote('Synced sales cleared from this device. Their invoices stay in Fieldnote.');
  }
  async function resolve(x){
    try{await req(`/api/pos/offline-exceptions/${x.id}/resolve`,{method:'PATCH',body:'{}'});setNote(`Exception on ${x.invoice_number} marked resolved.`);loadExceptions()}
    catch(e){await alertDialog({title:'Could not resolve exception',message:e.message||'Could not resolve this exception.'})}
  }
  return <section className="panel list-panel">
    <div className="panel-heading"><div><div className="section-overline">OFFLINE POS</div>
      <h2>Offline queue{unsynced?` (${unsynced} waiting)`:''}</h2>
      <p>{online?'Sales made offline sync automatically; you can also sync now.':'You are offline. New counter sales queue here with a provisional receipt number and sync when the connection returns.'}
      {catalogCachedAt?` Catalog cached ${formatRiyadhDateTime(catalogCachedAt)} — offline prices come from that snapshot.`:' Open Point of sale once while online to cache the catalog for offline selling.'}</p></div>
      <div className="offline-queue-actions">
        <button type="button" className="primary-action" disabled={!online||!unsynced} onClick={onSyncNow}>Sync now</button>
        {queue.some(x=>x.status==='synced')&&<button type="button" className="row-action" onClick={clearSynced}>Clear synced</button>}
      </div></div>
    {note&&<p className="ops-msg" role="status" aria-live="polite">{note}</p>}
    {!queue.length?<Empty title="No offline sales queued" text="When the connection drops, counter sales will wait here safely until they sync."/>
    :queue.map(sale=>{const total=sale.invoice?.total??sale.expectedTotalCents??0;
      return <div className="record-row" key={sale.idempotencyKey}>
        <span className="pipeline-symbol"><ReceiptText size={15}/></span>
        <span className="record-main"><b>{sale.provisionalNumber}{sale.invoice?.number?` → ${sale.invoice.number}`:''} · {sale.contactName||'Walk-in customer'}</b>
        <small>{formatRiyadhDateTime(sale.soldAt)} · {titleCase(sale.paymentMode||'paid')} · {(sale.lines||[]).map(l=>`${l.quantity} × ${l.description}`).join(', ')}
        {sale.status==='failed'&&sale.lastError?` · ${sale.lastError}`:''}
        {(sale.stockExceptions||[]).length?` · Stock check: ${sale.stockExceptions.map(x=>x.detail||x.kind).join(' ')}`:''}</small></span>
        <b className="record-value">{money(total)}</b>
        <span className={`status-pill ${sale.status==='synced'?'won':sale.status==='failed'?'lost':'negotiation'}`}>{titleCase(sale.status)}</span>
        <button type="button" className="row-action" onClick={async()=>{if(!printReceipt(sale,{companyName,currencySymbol:settings?.currencySymbol||'',seller:{name:settings?.sellerLegalName||companyName,vatNumber:settings?.vatNumber||'',crNumber:settings?.crNumber||'',address:settings?.address||'',iban:settings?.iban||''}}))await alertDialog({title:'Allow pop-ups',message:'Allow pop-ups to print the receipt.'})}}>Print receipt</button>
        {sale.status==='failed'&&<button type="button" className="row-action" onClick={()=>discard(sale)}>Discard</button>}
      </div>})}
    {exceptions.length>0&&<><div className="panel-heading"><div><div className="section-overline">NEEDS A STOCK CHECK</div>
      <h2>Sync exceptions ({exceptions.length})</h2>
      <p>These offline sales are recorded and paid as taken; stock could not fully match at sync. Correct the stock, then mark resolved.</p></div></div>
      {exceptions.map(x=><div className="record-row" key={x.id}>
        <span className="record-main"><b>{x.invoice_number} · {x.product_name||'Sale'} · {String(x.kind).replaceAll('_',' ')}</b>
        <small>{x.detail}{x.provisional_number?` (offline ${x.provisional_number})`:''}</small></span>
        {['owner','admin','manager'].includes(userRole)&&<button type="button" className="row-action" onClick={()=>resolve(x)}>Mark resolved</button>}
      </div>)}</>}
  </section>;
}
function POS({loading,onNew,invoices,req,settings,onView,onPrefetch,canCollect,onChanged,onSettled,userRole,offlineQueue=[],online=true,catalogCachedAt=null,onSyncNow,onQueueChanged,scope,companyName}){
  invoices=asArray(invoices);
  const [tab,setTab]=useState('sales'),[unpaid,setUnpaid]=useState(null),[q,setQ]=useState(''),[overdueOnly,setOverdueOnly]=useState(false);
  const [collect,setCollect]=useState(null),[busy,setBusy]=useState(false),[note,setNote]=useState(''),[now,setNow]=useState(Date.now()),[planInvoice,setPlanInvoice]=useState(null);
  useEffect(()=>{const id=setInterval(()=>setNow(Date.now()),30000);return()=>clearInterval(id)},[]);
  async function loadUnpaid(){
    try{const d=await req(`/api/pos/unpaid-invoices${overdueOnly?'?overdue=1':''}`,{fresh:true});setUnpaid(d);}catch(e){setNote(e.message||'Could not load unpaid invoices.');}
  }
  useEffect(()=>{loadUnpaid()},[overdueOnly]);
  const list=(unpaid?.invoices||[]).filter(i=>i.status!=='void'&&Number(i.balance??i.pending)>0).filter(i=>!q.trim()||`${i.number} ${i.contact_name||''} ${i.phone||''}`.toLowerCase().includes(q.trim().toLowerCase()));
  async function addNumber(i){
    const phone=await promptDialog({title:'Customer WhatsApp number',message:`Customer WhatsApp number for ${i.number} (with country code):`,defaultValue:i.phone?`+${i.phone}`:'',confirmLabel:'Save number'});
    if(!phone)return;
    try{await req(`/api/invoices/${i.id}/customer-phone`,{method:'POST',body:JSON.stringify({phone})});setNote(`Number saved on ${i.number}.`);loadUnpaid();onChanged?.();}
    catch(e){await alertDialog({title:'Could not save number',message:e.message||'Could not save the number.'});}
  }
  async function remind(i){
    let phone=i.phone||'';
    if(!i.hasNumber){phone=(await promptDialog({title:'Customer WhatsApp number',message:`Customer WhatsApp number for ${i.number} (with country code):`,confirmLabel:'Send reminder'}))||'';if(!phone)return;}
    setBusy(true);
    try{
      const d=await req(`/api/invoices/${i.id}/whatsapp-reminder`,{method:'POST',body:JSON.stringify({phone})});
      if(d.connected)setNote(`WhatsApp reminder queued for ${i.number} to +${d.phone}.`);
      else{setNote(`WhatsApp is not connected for this company — opening WhatsApp with the reminder for ${i.number}.`);window.open(d.waMeUrl,'_blank','noopener');}
      loadUnpaid();
    }catch(e){await alertDialog({title:'Could not send reminder',message:e.message||'Could not send the reminder.'});}
    finally{setBusy(false);}
  }
  const collectBusyRef=useRef(false);
  async function submitCollect(e){
    e.preventDefault();if(!collect||busy||collectBusyRef.current||!(Number(collect.amount)>0))return;
    collectBusyRef.current=true;setBusy(true);
    try{
      // Fresh remaining before recording: a stale collect row must not
      // carry the previous remaining into a second payment.
      try{const f=await req(`/api/invoices/${collect.invoice.id}`,{fresh:true});
        const freshPending=Number(f.invoice?.paymentSummary?.pending??f.invoice?.pending??collect.invoice.balance);
        if(Math.round(Number(collect.amount)*100)>freshPending){
          setCollect(c=>c?{...c,amount:'',invoice:{...c.invoice,balance:freshPending,pending:freshPending,paid:f.invoice?.paymentSummary?.paidSoFar??c.invoice.paid}}:c);
          await alertDialog({title:'Balance changed',message:`Pending is now ${money(freshPending)}. The amount was cleared — type the amount received again.`});
          return;
        }}catch{}
      const collectCents=Math.round(round2(collect.amount)*100);
      const optimisticBalance=Math.max(0,Number(collect.invoice.balance??collect.invoice.pending??0)-collectCents);
      setUnpaid(prev=>prev?{...prev,totalOutstanding:Math.max(0,Number(prev.totalOutstanding||0)-collectCents),count:Math.max(0,Number(prev.count||0)-(optimisticBalance===0?1:0)),invoices:(prev.invoices||[]).map(i=>i.id===collect.invoice.id?applyInvoiceMoney(i,{paid:Number(i.paid||0)+collectCents,pending:optimisticBalance,status:optimisticBalance===0?'paid':'partial'}):i)}:prev);
      onChanged?.({invoiceId:collect.invoice.id,amountCents:collectCents,paid:Number(collect.invoice.paid||0)+collectCents,pending:optimisticBalance,status:optimisticBalance===0?'paid':'partial',optimistic:true});
      const d=await req(`/api/invoices/${collect.invoice.id}/payments`,{method:'POST',body:JSON.stringify({amount:round2(collect.amount),method:collect.method,note:collect.note||undefined,reference:collect.reference||undefined,paymentDate:collect.paymentDate||undefined,idempotencyKey:collect.idem})});
      setNote(d.balance>0?`Collected — ${money(d.balance)} still due on ${collect.invoice.number}.`:`${collect.invoice.number} fully paid.`);
      setCollect(null);loadUnpaid();onChanged?.({invoiceId:collect.invoice.id,paid:d.paid,pending:d.balance??d.pending,status:d.status});
    }catch(err){await alertDialog({title:'Could not record payment',message:err.message||'Could not record the payment.'});loadUnpaid();}
    finally{collectBusyRef.current=false;setBusy(false);}
  }
  return <>
    <div className="pos-callout"><span><ShoppingBag size={18}/></span><div><b>Simple counter sales</b><p>Record what was sold and how it was paid — paid now, partial, or unpaid (pay later). Choosing a catalog product deducts its stock instantly. No connection? Sales queue on this device with a provisional receipt and sync automatically.</p></div><button className="primary-action" onClick={onNew}><Plus size={15}/>New counter sale</button></div>
    <DrawerPanel req={req} money={money} onChanged={onChanged}/>
    <div className="pos-tabs" role="tablist">
      <button type="button" role="tab" aria-selected={tab==='sales'} className={tab==='sales'?'selected':''} onClick={()=>{setTab('sales');setNote('')}}>Counter sales</button>
      <button type="button" role="tab" aria-selected={tab==='unpaid'} className={tab==='unpaid'?'selected':''} onClick={()=>{setTab('unpaid');setNote('');loadUnpaid();}}>Unpaid invoices{unpaid?.count?` (${unpaid.count})`:''}</button>
      <button type="button" role="tab" aria-selected={tab==='offline'} className={tab==='offline'?'selected':''} onClick={()=>{setTab('offline');setNote('')}}>Offline queue{offlineQueue.filter(isUnsynced).length?` (${offlineQueue.filter(isUnsynced).length})`:''}{!online?' · offline':''}</button>
      {tab==='unpaid'&&unpaid&&<span className="pos-unpaid-total">{money(unpaid.totalOutstanding)} outstanding{unpaid.overdueCount?` · ${unpaid.overdueCount} overdue`:''}</span>}
    </div>
    {note&&<p className="ops-msg" role="status" aria-live="polite">{note}</p>}
    {tab==='offline'
      ? <OfflineQueuePanel queue={offlineQueue} online={online} catalogCachedAt={catalogCachedAt} onSyncNow={onSyncNow} onQueueChanged={onQueueChanged} scope={scope} settings={settings} companyName={companyName} req={req} userRole={userRole}/>
      : tab==='sales'
      ? <ListPanel label="TODAY’S COUNTER" title="POS receipts" items={invoices} loading={loading} empty="No counter sales yet"> {invoices.map(i=>{const bal=i.status==='void'?0:Number(i.pending??(Number(i.total)-Number(i.paid)-Number(i.credited||0)));return <div className="record-row doc-row invoice-row" key={i.id}><span className="pipeline-symbol"><ReceiptText size={15}/></span><span className="record-main"><b>{i.number} · {i.contact_name||'Walk-in customer'}</b><small>Counter sale · {formatRiyadhDateTime(i.created_at)}{i.due_date?` · Payment due ${date(i.due_date)}`:''}</small></span><span className="invoice-balance"><b>{money(i.total)}</b><small>{i.status==='void'?'Void — nothing to collect':bal>0?`Paid ${money(i.paid)} · Pending ${money(bal)}`:'Paid in full'}</small></span><span className={`status-pill ${statusColor(i.status)}`}>{titleCase(i.status)}</span><span className="row-actions">{i.status!=='void'&&bal>0&&<button className="row-action" onClick={()=>setTab('unpaid')}>Collect</button>}</span></div>})}</ListPanel>
      : <section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">PAY LATER</div><h2>Unpaid invoices</h2><p>Counter and manual invoices with a balance still to collect.</p></div></div>
        <div className="pos-unpaid-tools">
          <input aria-label="Search unpaid invoices" placeholder="Search invoice, customer or number…" value={q} onChange={e=>setQ(e.target.value)}/>
          <label><input type="checkbox" checked={overdueOnly} onChange={e=>setOverdueOnly(e.target.checked)}/> Overdue only</label>
          <button type="button" className="row-action" onClick={loadUnpaid}>Refresh</button>
        </div>
        {!unpaid?<div className="list-loading">Loading unpaid invoices…</div>
        :!list.length?<Empty title={overdueOnly?'No overdue invoices':'No unpaid invoices'} text="Every invoice is paid up. Unpaid and partial sales will appear here."/>
        :list.map(i=>{const cd=settings?.paymentCountdownEnabled!==false?countdownLabel(i.payment_deadline,now):null;return <div className="record-row doc-row invoice-row" key={i.id}>
          <span className="pipeline-symbol"><ReceiptText size={15}/></span>
          <span className="record-main"><b>{i.number} · {i.contact_name||'Walk-in customer'}</b>
          <small>{i.source==='pos'?'Counter sale':'Manual invoice'} · {formatRiyadhDateTime(i.created_at)}{i.due_date?` · Payment due ${date(i.due_date)}`:' · No payment due date'}{Number(i.paid)>0?' · Partially paid':''}{i.hasNumber?` · WhatsApp +${i.phone}`:''}</small>
          <span className="countdown-row">
            {cd&&<span className={`countdown-chip ${cd.tone}`}>{cd.text}</span>}
            {!i.hasNumber&&<><span className="countdown-chip amber">No WhatsApp number</span><button type="button" className="row-action" onClick={()=>addNumber(i)}>Add number</button></>}
            {i.reminder_whatsapp_status&&<span className="countdown-chip neutral">Reminder: {String(i.reminder_whatsapp_status).replaceAll('_',' ')}</span>}{i.installment_plan_number&&<span className="countdown-chip amber">Qiston {i.installment_plan_number}</span>}
          </span></span>
          <span className="invoice-balance"><b>{money(i.total)}</b><small>Paid {money(i.paid)} · Pending {money(i.pending??i.balance)}</small></span>
          <span className={`status-pill ${statusColor(i.status)}`}>{titleCase(i.status)}</span><span className="row-actions">
          {canCollect&&<button className="primary-action" onClick={()=>setCollect({invoice:i,amount:'',method:'cash',idem:(crypto.randomUUID?crypto.randomUUID():'collect-'+Date.now()+'-'+Math.random().toString(36).slice(2))})}>Collect payment</button>}
          <button className="row-action" onClick={()=>setPlanInvoice(i)}>{i.installment_plan_number?'Qiston plan':'Make qiston plan'}</button><button className="row-action" disabled={busy} onClick={()=>remind(i)}>WhatsApp reminder</button>
          <button className="row-action" onClick={()=>onView(i)} onMouseEnter={()=>onPrefetch?.(i)} onTouchStart={()=>onPrefetch?.(i)} onFocus={()=>onPrefetch?.(i)}>View</button></span>
        </div>})}
      </section>}
    {planInvoice&&<div className="modal-scrim" onMouseDown={e=>{if(e.target===e.currentTarget)setPlanInvoice(null)}}><div className="work-modal installment-modal" role="dialog" aria-modal="true" aria-label="Installment plan" onKeyDown={e=>{if(e.key==='Escape')setPlanInvoice(null)}}>
      <div className="modal-heading"><div><span className="section-overline">INSTALLMENTS · {planInvoice.number}</span><h2>{planInvoice.contact_name||'Walk-in customer'} — {money(planInvoice.pending??planInvoice.balance)} pending</h2></div><button type="button" className="modal-close" onClick={()=>setPlanInvoice(null)}>×</button></div>
      <ViewErrorBoundary fallback={<p className="ops-msg" role="status" aria-live="polite">Installment plan could not load.</p>}><Suspense fallback={<div className="list-loading">Loading installments…</div>}><InstallmentPlanPanel req={req} money={money} date={date} invoice={planInvoice} canEdit={canCollect} canManage={['owner','admin','manager','accountant'].includes(userRole)} onChanged={payload=>{loadUnpaid();onChanged?.(payload);}}/></Suspense></ViewErrorBoundary>
    </div></div>}
    {collect&&<div className="modal-scrim" onMouseDown={e=>{if(e.target===e.currentTarget)setCollect(null)}}><form className="work-modal" onSubmit={submitCollect} role="dialog" aria-modal="true" aria-label="Collect payment" onKeyDown={e=>{if(e.key==='Escape')setCollect(null)}}>
      <div className="modal-heading"><div><span className="section-overline">COLLECT PAYMENT · {collect.invoice.number}</span><h2>{collect.invoice.contact_name||'Walk-in customer'} — {money(collect.invoice.balance)} due</h2></div><button type="button" className="modal-close" onClick={()=>setCollect(null)}>×</button></div>
      <Field label="Amount received" required><input autoFocus required type="number" min="0.01" step="0.01" max={(collect.invoice.balance/100).toFixed(2)} placeholder={`Type amount — pending ${money(collect.invoice.pending??collect.invoice.balance)}`} value={collect.amount} onChange={e=>setCollect({...collect,amount:sanitizeMoneyInput(e.target.value)})} onBlur={e=>setCollect(c=>c?{...c,amount:e.target.value===''?'':round2(e.target.value).toFixed(2)}:c)}/></Field>
      <p className="modal-note">Invoice total {money(collect.invoice.total)} · Paid so far {money(collect.invoice.paid)} · Pending {money(collect.invoice.pending??collect.invoice.balance)}{Number(collect.amount)>0?` · After this payment: ${money(Math.max(0,Number(collect.invoice.pending??collect.invoice.balance)-Math.round(Number(collect.amount)*100)))} pending`:''} <button type="button" className="row-action" onClick={()=>setCollect({...collect,amount:(collect.invoice.balance/100).toFixed(2)})}>Pay full balance {money(collect.invoice.balance)}</button></p>
      <Field label="Method"><select value={collect.method} onChange={e=>setCollect({...collect,method:e.target.value})}><option value="cash">Cash</option><option value="card">Card</option><option value="bank">Bank transfer</option><option value="other">Other</option></select></Field>
      <div className="form-two"><Field label="Date received"><input type="date" value={collect.paymentDate||new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Riyadh',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date())} onChange={e=>setCollect({...collect,paymentDate:e.target.value})}/></Field><Field label="Reference"><input value={collect.reference||''} onChange={e=>setCollect({...collect,reference:e.target.value})} placeholder="Optional"/></Field></div>
      <Field label="Note"><input value={collect.note||''} onChange={e=>setCollect({...collect,note:e.target.value})} placeholder="Optional note"/></Field>
      <div className="modal-actions"><button type="button" className="quiet-action" onClick={()=>setCollect(null)}>Cancel</button><button className="primary-action" disabled={busy}>{busy?'Recording…':'Record payment'}</button></div>
    </form></div>}
  </>}
function Purchasing({loading,items,suppliers,onCreateSupplier,placeOrder,receiveOrder,canManage}){items=asArray(items);suppliers=asArray(suppliers);return <><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">VENDOR DIRECTORY</div><h2>Suppliers</h2><p>Company scoped supplier records for purchasing and accounts payable.</p></div>{canManage&&<button className="small-link" onClick={onCreateSupplier}><Plus size={14}/>Add supplier</button>}</div>{loading&&!suppliers.length?<div className="list-skeleton" aria-label="Loading suppliers"><i/><i/></div>:suppliers.length?<div className="records-table">{suppliers.map(s=><div className="record-row" key={s.id}><span className="pipeline-symbol"><Truck size={15}/></span><span className="record-main"><b>{s.name}</b><small>{s.email||s.phone||s.payment_terms||'No contact details'}</small></span></div>)}</div>:<Empty title="No suppliers yet" text="Add a supplier before creating your first purchase order."/>}</section><ListPanel label="PROCUREMENT" title="Purchase orders" items={items} loading={loading} empty="No purchase orders yet">{items.map(po=><div className="record-row" key={po.id}><span className="pipeline-symbol"><FileText size={15}/></span><span className="record-main"><b>{po.number} · {po.supplier_name}</b><small>{po.line_count} line items · {date(po.created_at?.slice(0,10))}{(po.lines||[]).length?` · received ${(po.lines||[]).reduce((n,l)=>n+Number(l.received_quantity||0),0)} of ${(po.lines||[]).reduce((n,l)=>n+Number(l.quantity||0),0)}`:''}{Number(po.discount)>0?` · discount ${money(po.discount)}`:''}{Number(po.delivery_charges)>0?` · delivery ${money(po.delivery_charges)}`:''}{po.terms?` · ${po.terms}`:''}</small></span><b className="record-value">{money(po.total)}</b><span className={`status-pill ${statusColor(po.status)}`}>{po.status==='ordered'&&(po.lines||[]).some(l=>Number(l.received_quantity||0)>0)?'Partially received':titleCase(po.status)}</span>{canManage&&po.status==='draft'&&<button className="row-action" onClick={()=>placeOrder(po.id)}>Mark ordered</button>}{canManage&&po.status==='ordered'&&<button className="row-action" onClick={()=>receiveOrder(po.id)}>Receive stock</button>}</div>)}</ListPanel></>}
function SupplierBills({loading,items,pay,canPay}){return <ListPanel label="ACCOUNTS PAYABLE" title="Supplier bills" items={items} loading={loading} empty="No supplier bills yet">{items.map(b=><div className="record-row" key={b.id}><span className="pipeline-symbol"><ReceiptText size={15}/></span><span className="record-main"><b>{b.number} · {b.supplier_name}</b><small>{b.vendor_reference||'No vendor reference'} · due {date(b.due_date)} · net {money(b.subtotal??b.total)}{Number(b.input_vat)>0?` + input VAT ${money(b.input_vat)}`:''}</small></span><b className="record-value">{money(b.total)}</b><span className={`status-pill ${statusColor(b.status)}`}>{titleCase(b.status)}</span>{canPay&&['open','partial'].includes(b.status)&&Number(b.balance??(Number(b.total)-Number(b.paid)))>0&&<button className="row-action" onClick={()=>pay(b)}>Pay balance {money(b.balance??(Number(b.total)-Number(b.paid)))}</button>}</div>)}</ListPanel>}
function Expenses({loading,items,decide,pay,user}){const canApprove=['owner','admin','manager','accountant'].includes(user.role);return <ListPanel label="TEAM SPEND" title="Expense claims" items={items} loading={loading} empty="No expenses submitted">{items.map(e=><div className="record-row" key={e.id}><span className="pipeline-symbol"><Wallet size={15}/></span><span className="record-main"><b>{e.category} · {e.memo}</b><small>{e.submitter_name||'Team member'} · {date(e.occurred_on)}</small></span><b className="record-value">{money(e.amount)}</b><span className={`status-pill ${statusColor(e.status)}`}>{titleCase(e.status)}</span>{e.status==='pending'&&canApprove&&<><button className="row-action" onClick={()=>decide(e.id,'approved')}>Approve</button><button className="row-action" onClick={()=>decide(e.id,'rejected')}>Reject</button></>}{e.status==='approved'&&canApprove&&<button className="row-action" onClick={()=>pay(e.id)}>Mark paid</button>}</div>)}</ListPanel>}
function Accounting({loading,accounts,journals,budgets,periods,onJournal,onBudget,closePeriod,reopenPeriod,canClose,canEdit,canView,canReopen,req,onChanged}){if(loading&&!accounts.length&&!journals.length)return <section className="panel list-panel"><div className="list-skeleton" aria-label="Loading accounting"><i/><i/><i/><i/></div></section>;if(!canView)return <Empty title="Ledger access is restricted" text="An owner, administrator or accountant can view this company’s accounting records."/>;const currentMonth=new Date().toISOString().slice(0,7),closed=new Set(periods.filter(p=>p.status==='closed').map(p=>p.month));return <><div className="pos-callout"><span><BookOpen size={18}/></span><div><b>Double entry ledger</b><p>Journal entries require equal debits and credits. Closed periods reject new entries.</p></div>{canEdit&&<button className="primary-action" onClick={onJournal}><Plus size={14}/>Journal entry</button>}{canEdit&&<button className="small-link" onClick={onBudget}>Set budget</button>}{canEdit&&req&&<button className="small-link" onClick={async()=>{try{const d=await req('/api/accounting/repair-journals',{method:'POST',body:'{}'});await alertDialog({title:'Repair missing journals',message:d.message});onChanged?.()}catch(e){await alertDialog({title:'Repair missing journals',message:e.message})}}}>Repair missing journals</button>}{canClose&&!closed.has(currentMonth)&&<button className="small-link" onClick={()=>closePeriod(currentMonth)}>Close {currentMonth}</button>}</div><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">PERIOD CONTROL</div><h2>Accounting periods</h2><p>Closing a month blocks all future journal postings dated in that month.</p></div></div>{periods.length?periods.map(p=><div className="record-row" key={p.month}><span className="record-main"><b>{p.month}</b><small>{p.status==='closed'?`Closed ${date(p.closed_at?.slice(0,10))}`:'Open'}</small></span><span className={`status-pill ${p.status==='closed'?'won':'proposal'}`}>{titleCase(p.status)}</span>{p.status==='closed'&&canReopen&&<button className="row-action" onClick={()=>reopenPeriod(p.month)}>Reopen with reason</button>}</div>):<Empty title="No periods closed" text="Close a month after its journal balances have been reviewed."/>}</section><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">CHART OF ACCOUNTS</div><h2>Account balances</h2></div></div><div className="records-table">{accounts.map(a=>{const net=Number(a.debit)-Number(a.credit);return <div className="record-row" key={a.id}><span className="record-main"><b>{a.code} · {a.name}</b><small>{titleCase(a.type)}</small></span><span className="record-value">{money(Math.abs(net))} {net<0?'CR':'DR'}</span></div>})}</div></section><ListPanel label="AUDITABLE LEDGER" title="Posted journal entries" items={journals} loading={loading} empty="No journal entries posted yet">{journals.map(j=><div className="record-row" key={j.id}><span className="pipeline-symbol"><BookOpen size={15}/></span><span className="record-main"><b>{j.description}</b><small>{j.source_type} · {date(j.entry_date)}</small></span><b className="record-value">{money(j.debit)}</b><span className="status-pill won">Posted</span></div>)}</ListPanel><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">PLANNING</div><h2>Monthly budgets</h2></div></div>{budgets.length?budgets.map(b=><div className="record-row" key={b.id}><span className="record-main"><b>{b.month} · {b.code} {b.name}</b><small>Actual {money(b.actual)}</small></span><b className="record-value">{money(b.amount)}</b></div>):<Empty title="No budgets set" text="Add monthly budgets to compare plans with financial activity."/>}</section></>}function Reports({loading,report,budgets,cashFlow,canView,statements,apAging,arAging,req,onChanged,token,userRole,onOpenSettings}){if(loading&&!report?.accounts?.length)return <section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">FINANCIAL CONTROL</div><h2>Loading reports…</h2><p>Figures appear once the ledger data has loaded — never as zeros.</p></div></div><div className="list-skeleton" aria-label="Loading reports"><i/><i/><i/><i/></div></section>;if(!canView)return <Empty title="Reports are restricted" text="An owner, administrator or accountant can view company financial reports."/>;const accounts=report?.accounts||[],income=accounts.filter(a=>a.type==='revenue').reduce((n,a)=>n+Number(a.credit)-Number(a.debit),0),expenses=accounts.filter(a=>a.type==='expense').reduce((n,a)=>n+Number(a.debit)-Number(a.credit),0);return <><div className="pos-tabs report-exports"><ExportCsvButton token={token} kind="trial-balance" label="Trial balance CSV" role={userRole} finance/><ExportCsvButton token={token} kind="profit-loss" label="Profit & loss CSV" role={userRole} finance/><ExportCsvButton token={token} kind="balance-sheet" label="Balance sheet CSV" role={userRole} finance/><ExportCsvButton token={token} kind="ar-aging" label="AR aging CSV" role={userRole} finance/><ExportCsvButton token={token} kind="ap-aging" label="AP aging CSV" role={userRole} finance/><ExportCsvButton token={token} kind="invoices" label="Invoices CSV" role={userRole}/>{userRole==='owner'&&<button type="button" className="row-action" onClick={onOpenSettings}>Full backup &amp; restore (Settings)</button>}</div><div className="stats-grid"><Stat title="Recognized revenue" value={money(income)} icon={BarChart3} tone="green" note="Posted journal activity"/><Stat title="Posted expenses" value={money(expenses)} icon={Wallet} tone="peach" note="Posted journal activity"/><Stat title="Inventory at cost" value={money(report?.inventoryValue||0)} icon={Warehouse} tone="lilac" note={report?.inventoryReconciled===false?`GL ${money(report?.inventoryGlBalance||0)} · difference ${money(report?.inventoryDifference||0)}`:'FIFO stock value · reconciles with GL'}/></div><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">INVENTORY RECONCILIATION</div><h2>Stock value vs ledger</h2><p>Stock (FIFO) {money(report?.inventoryValue||0)} · Inventory GL {money(report?.inventoryGlBalance||0)} · Goods received not invoiced {money(report?.grniPayable||0)}</p></div><span className={`status-pill ${report?.inventoryReconciled?'won':'negotiation'}`}>{report?.inventoryReconciled?'Reconciled':`Difference ${money(report?.inventoryDifference||0)}`}</span></div>{report?.inventoryReconciled===false&&req&&<button className="small-link" onClick={async()=>{try{const d=await req('/api/accounting/reconcile-inventory',{method:'POST',body:'{}'});await alertDialog({title:'Inventory reconciliation',message:d.message});onChanged?.()}catch(e){await alertDialog({title:'Inventory reconciliation',message:e.message})}}}>Post reconciliation adjustment</button>}</section><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">AR RECONCILIATION</div><h2>Customer balances vs ledger</h2><p>AR subledger {money(report?.arSubledger||0)} · Receivables GL {money(report?.arGlBalance||0)}</p></div><span className={`status-pill ${report?.arReconciled?'won':'negotiation'}`}>{report?.arReconciled?'Reconciled':`Difference ${money(report?.arDifference||0)}`}</span></div>{report?.arReconciled===false&&req&&<button className="small-link" onClick={async()=>{try{const d=await req('/api/accounting/reconcile-ar',{method:'POST',body:'{}'});await alertDialog({title:'AR reconciliation',message:d.message});onChanged?.()}catch(e){await alertDialog({title:'AR reconciliation',message:e.message})}}}>Post AR reconciliation adjustment</button>}</section><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">PROFIT & LOSS · {statements?.from} — {statements?.to}</div><h2>Current year summary</h2></div></div><div className="stats-grid"><Stat title="Revenue" value={money(statements?.profitLoss?.revenue||0)} icon={BarChart3} tone="green" note="Posted in selected period"/><Stat title="Expenses" value={money(statements?.profitLoss?.expenses||0)} icon={Wallet} tone="peach" note="Posted in selected period"/><Stat title="Net income" value={money(statements?.profitLoss?.netIncome||0)} icon={Banknote} tone="lilac" note="Revenue less expenses"/></div><div className="record-row"><span className="record-main"><b>Balance sheet</b><small>Assets {money(statements?.balanceSheet?.assets||0)} · liabilities {money(statements?.balanceSheet?.liabilities||0)} · equity with unclosed earnings {money(statements?.balanceSheet?.equity||0)}</small></span><span className={`status-pill ${statements?.balanceSheet?.balanced?'won':'negotiation'}`}>{statements?.balanceSheet?.balanced?'Balanced':'Needs review'}</span></div></section><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">FINANCIAL CONTROL</div><h2>Trial balance</h2><p>{report?.balanced?'Posted debits and credits balance.':'The ledger currently needs review.'}</p></div><span className={`status-pill ${report?.balanced?'won':'negotiation'}`}>{report?.balanced?'Balanced':'Out of balance'}</span></div><div className="records-table">{accounts.map(a=><div className="record-row" key={a.code}><span className="record-main"><b>{a.code} · {a.name}</b><small>{titleCase(a.type)}</small></span><b className="record-value">{money(a.debit)}</b><b className="record-value">{money(a.credit)}</b></div>)}</div></section><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">CASH FLOW</div><h2>Monthly movement</h2></div></div>{loading&&!cashFlow.length?<div className="list-skeleton" aria-label="Loading cash flow"><i/><i/></div>:cashFlow.length?cashFlow.map(c=><div className="record-row" key={c.month}><span className="record-main"><b>{c.month}</b><small>Posted cash account movement</small></span><b className={`record-value ${Number(c.net_change)<0?'negative':''}`}>{money(Math.abs(Number(c.net_change)))} {Number(c.net_change)<0?'out':'in'}</b></div>):<Empty title="No cash activity" text="Cash flow appears when paid invoices, bills and expenses post to the ledger."/>}</section><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">BUDGETS</div><h2>Budget versus actual</h2></div></div>{budgets.map(b=><div className="record-row" key={b.month+b.code}><span className="record-main"><b>{b.month} · {b.name}</b><small>Budget {money(b.amount)} · actual {money(b.actual)}</small></span><b className="record-value">{money(Number(b.amount)-Number(b.actual))} left</b></div>)}{!budgets.length&&<Empty title="No budget data" text="Create budgets from the Accounting workspace."/>}</section><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">ACCOUNTS RECEIVABLE</div><h2>AR aging</h2><p>Pending customer balances grouped by due date. Void invoices are excluded.</p></div><b className="record-value">{money(arAging?.total||0)}</b></div><div className="stats-grid"><Stat title="Current" value={money(arAging?.buckets?.current||0)} icon={ReceiptText} tone="green" note="Not overdue"/><Stat title="1–30 days" value={money(arAging?.buckets?.['1-30']||0)} icon={ReceiptText} tone="peach" note="Past due"/><Stat title="31–60 days" value={money(arAging?.buckets?.['31-60']||0)} icon={ReceiptText} tone="peach" note="Past due"/><Stat title="61–90 days" value={money(arAging?.buckets?.['61-90']||0)} icon={ReceiptText} tone="lilac" note="Needs follow-up"/><Stat title="90+ days" value={money(arAging?.buckets?.['90+']||0)} icon={ReceiptText} tone="lilac" note="Needs review"/></div>{arAging?.customers?.length?arAging.customers.map(c=><div className="record-row" key={c.contactId||c.contactName}><span className="record-main"><b>{c.contactName}</b><small>{c.invoiceCount} invoice(s){Number(c.creditLimit)>0?` · credit limit ${money(c.creditLimit)}`:''} · current {money(c.buckets.current)} · 1–30 {money(c.buckets['1-30'])} · 31–60 {money(c.buckets['31-60'])} · 61–90 {money(c.buckets['61-90'])} · 90+ {money(c.buckets['90+'])}</small></span><b className="record-value">{money(c.total)}</b></div>):<Empty title="No pending customer balances" text="Unpaid invoice balances will appear here by due date."/>}{arAging?.invoices?.length?arAging.invoices.map(i=><div className="record-row" key={i.id}><span className="record-main"><b>{i.number} · {i.contact_name||'Walk-in customer'}</b><small>{i.due_date?`Due ${date(i.due_date)}`:'No due date'} · {i.bucket==='current'?'Current':`${i.bucket} days overdue`}</small></span><b className="record-value">{money(i.balance)}</b></div>):null}</section><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">ACCOUNTS PAYABLE</div><h2>Supplier bill aging</h2><p>Outstanding balances grouped by due date.</p></div><b className="record-value">{money(apAging?.total||0)}</b></div><div className="stats-grid"><Stat title="Current" value={money(apAging?.buckets?.current||0)} icon={ReceiptText} tone="green" note="Not overdue"/><Stat title="1–30 days" value={money(apAging?.buckets?.['1-30']||0)} icon={ReceiptText} tone="peach" note="Past due"/><Stat title="31+ days" value={money((apAging?.buckets?.['31-60']||0)+(apAging?.buckets?.['61+']||0))} icon={ReceiptText} tone="lilac" note="Needs review"/></div>{apAging?.bills?.length?apAging.bills.map(b=><div className="record-row" key={b.id}><span className="record-main"><b>{b.number} · {b.supplier_name}</b><small>Due {date(b.due_date)} · {b.bucket==='current'?'Current':`${b.bucket} days overdue`}</small></span><b className="record-value">{money(b.balance)}</b></div>):<Empty title="No outstanding supplier bills" text="Open payable balances will appear here."/>}</section></>}
function Manufacturing({loading,boms,orders,products,onNewOrder,complete,canManage}){return <><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">RECIPES</div><h2>Bills of materials</h2><p>Each recipe describes one finished product and its component quantities.</p></div></div>{loading&&!boms.length?<div className="list-skeleton" aria-label="Loading recipes"><i/><i/></div>:boms.length?boms.map(b=><div className="record-row" key={b.id}><span className="pipeline-symbol"><Factory size={15}/></span><span className="record-main"><b>{b.product_name}</b><small>Version {b.version} · {b.component_count} components</small></span></div>):<Empty title="No production recipes" text={products.length<2?'Add at least two products to define a recipe.':'Create a bill of materials from the workspace action.'}/>}</section><ListPanel label="PRODUCTION" title="Work orders" items={orders} loading={loading} empty="No work orders yet">{orders.map(w=><div className="record-row" key={w.id}><span className="pipeline-symbol"><Factory size={15}/></span><span className="record-main"><b>{w.number} · {w.product_name}</b><small>{new Intl.NumberFormat().format(Number(w.quantity))} units · {date(w.created_at?.slice(0,10))}</small></span><span className={`status-pill ${statusColor(w.status)}`}>{titleCase(w.status)}</span>{canManage&&w.status!=='completed'&&w.status!=='cancelled'&&<button className="row-action" onClick={()=>complete(w.id)}>Complete</button>}</div>)}</ListPanel>{canManage&&boms.length>0&&<button className="primary-action" onClick={onNewOrder}><Plus size={14}/>New work order</button>}</>}
function QualityMaintenance({loading,checks,maintenance,equipment,onEquipment,onMaintenance,update,canManage}){return <><div className="pos-callout"><span><Wrench size={18}/></span><div><b>Equipment register</b><p>{equipment.length} active assets · {maintenance.filter(m=>m.status==='scheduled').length} scheduled maintenance tasks</p></div>{canManage&&<button className="small-link" onClick={onEquipment}><Plus size={14}/>Add equipment</button>}{canManage&&<button className="primary-action" onClick={onMaintenance}><Plus size={14}/>Schedule maintenance</button>}</div><ListPanel label="QUALITY ASSURANCE" title="Inspection records" items={checks} loading={loading} empty="No quality checks logged">{checks.map(c=><div className="record-row" key={c.id}><span className="pipeline-symbol"><ClipboardCheck size={15}/></span><span className="record-main"><b>{titleCase(c.subject_type)} inspection · {c.details}</b><small>{c.inspector_name||'Team member'} · {date(c.created_at?.slice(0,10))}</small></span><span className={`status-pill ${c.result==='pass'?'won':c.result==='fail'?'lost':'negotiation'}`}>{titleCase(c.result)}</span></div>)}</ListPanel><ListPanel label="ASSET CARE" title="Maintenance schedule" items={maintenance} loading={loading} empty="No maintenance scheduled">{maintenance.map(m=><div className="record-row" key={m.id}><span className="pipeline-symbol"><Wrench size={15}/></span><span className="record-main"><b>{m.equipment_name} · {m.title}</b><small>{m.note||'No notes'} · {date(m.scheduled_for)}</small></span>{canManage?<select className="row-action" value={m.status} onChange={e=>update(`/api/maintenance/${m.id}`,{status:e.target.value})}><option value="scheduled">Scheduled</option><option value="in_progress">In progress</option><option value="completed">Completed</option><option value="cancelled">Cancelled</option></select>:<span className={`status-pill ${statusColor(m.status)}`}>{titleCase(m.status)}</span>}</div>)}</ListPanel></>}
function CompanyView({workspaces,branches,branchId,user,req,onWorkspacesChanged,switchWorkspace,switchBranch,createWorkspace,createInvitation}){return <><CompanyDedupe req={req} user={user} workspaces={workspaces} onChanged={onWorkspacesChanged}/><section className="panel list-panel"><div className="panel-heading"><div><div className="section-overline">PRIVATE COMPANY ROOMS</div><h2>Your workspaces</h2><p>Company data is separated by workspace membership.</p></div>{['owner','admin'].includes(user.role)&&<div className="accounting-actions"><button className="small-link" onClick={createInvitation}><Plus size={14}/>Invite teammate</button><button className="small-link" onClick={createWorkspace}><Plus size={14}/>New company workspace</button></div>}</div><div className="records-table">{workspaces.map(w=><div className="record-row" key={w.id}><span className="org-icon">{w.name.slice(0,1)}</span><span className="record-main"><b>{w.name}</b><small>{titleCase(w.role)} · {w.id===user.companyId?'Current workspace':'Switch into this workspace'}</small></span>{w.id!==user.companyId&&<button className="row-action" onClick={()=>switchWorkspace(w.id)}>Switch workspace</button>}</div>)}</div></section><section className="panel list-panel branch-panel"><div className="panel-heading"><div><div className="section-overline">WORK LOCATIONS</div><h2>Branches</h2><p>Branch records remain scoped to this company. Staff access can be assigned by an administrator.</p></div></div>{branches.length?<div className="records-table">{branches.map(b=><div className="record-row" key={b.id}><span className="pipeline-symbol"><Building2 size={15}/></span><span className="record-main"><b>{b.name}</b><small>{branchId===b.id?'Currently viewing this branch':(b.address||'No address recorded')}</small></span>{branchId===b.id?<span className="status-pill won">Current branch</span>:<button className="row-action" onClick={()=>switchBranch(b.id)}>View branch</button>}</div>)}</div>:<Empty title="One workspace, no branches yet" text="A single-company workspace works without branch setup. Create branches as the team expands."/>}</section></>}function Roadmap({active}){const items=[['Stage 2 · Operations','Warehouse stock, barcode scans, purchasing, supplier bills, expenses, ledger and financial reports.'],['Stage 3 · Complete suite','Contracts, rentals, projects, support, HR, payroll, documents, customer portal and approvals.']];return <section className="panel roadmap-panel"><div className="section-overline">PLANNED MODULES</div><h2>{active}</h2><p>This part belongs to a later rollout stage in the proposal.</p><div className="roadmap-cards">{items.map(([h,p])=><article key={h}><span><Warehouse size={15}/></span><div><b>{h}</b><p>{p}</p></div></article>)}</div><small>We’ll enable each module when its data model and workflows are ready to use.</small></section>}
