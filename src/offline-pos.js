// Phase Q7: offline POS queue + catalog cache + PWA registration.
//
// Storage: IndexedDB (survives reloads/restarts), scoped by
// user+company so a shared counter device never mixes one company's
// queued sales into another's — switching workspace/user only ever
// shows and syncs that scope's queue. localStorage is the fallback
// where IndexedDB is unavailable (older WebViews); the boot-fallback
// reset in index.html deliberately preserves these keys.
//
// A queued sale carries everything the counter receipt promised:
// lines at cached-catalog prices, payment mode/tenders, customer
// (optional), an idempotency key (server dedupes re-syncs to one
// invoice, stock deducted once) and a provisional receipt number.
// Status lifecycle: queued -> syncing -> synced | failed (with reason;
// failed stays on device for retry/discard, never silently dropped).

import { formatRiyadhDateTime, riyadhDateKey } from './riyadh-time.js';

export const offlineScope = (userId, companyId) => `${userId || ''}:${companyId || ''}`;
export const QUEUE_STATUSES = ['queued', 'syncing', 'synced', 'failed'];
export const isUnsynced = sale => sale && ['queued', 'syncing', 'failed'].includes(sale.status);

export function provisionalNumberFor(idempotencyKey, soldAt = new Date()) {
  // Receipt date is the Riyadh business date, not the device date.
  const ymd = riyadhDateKey(soldAt).replaceAll('-', '') || '00000000';
  const suffix = String(idempotencyKey || '').replace(/[^a-zA-Z0-9]/g, '').slice(-6).toUpperCase().padStart(6, '0');
  return `OFF-${ymd}-${suffix}`;
}

const METHODS = ['cash', 'card', 'bank', 'other'];
const MODES = ['paid', 'partial', 'unpaid'];

// Pure payload validation shared by the UI (before queueing) and smoke
// tests. Returns { ok, errors[] } — never throws.
export function validateOfflineSale(sale) {
  const errors = [];
  if (!sale || typeof sale !== 'object') return { ok: false, errors: ['Sale is missing.'] };
  if (!sale.idempotencyKey || String(sale.idempotencyKey).trim().length < 8) errors.push('Sale needs an idempotency key.');
  if (!sale.provisionalNumber || !/^[A-Za-z0-9][A-Za-z0-9-]{2,39}$/.test(sale.provisionalNumber)) errors.push('Sale needs a provisional receipt number.');
  if (!MODES.includes(sale.paymentMode || 'paid')) errors.push('Payment mode must be paid, partial or unpaid.');
  if (sale.method && !METHODS.includes(sale.method)) errors.push('Payment method is invalid.');
  if (!Array.isArray(sale.lines) || !sale.lines.length) errors.push('Sale needs at least one line.');
  else for (const [i, l] of sale.lines.entries()) {
    if (!l?.description || !String(l.description).trim()) errors.push(`Line ${i + 1} needs a description.`);
    if (!(Number(l?.quantity) > 0)) errors.push(`Line ${i + 1} quantity must be more than zero.`);
    if (!(Number(l?.unitPrice) >= 0)) errors.push(`Line ${i + 1} unit price is invalid.`);
    if (l?.discount != null && !(Number(l.discount) >= 0)) errors.push(`Line ${i + 1} discount is invalid.`);
  }
  const tenders = Array.isArray(sale.tenders) ? sale.tenders : [];
  for (const t of tenders) {
    if (!METHODS.includes(t?.method)) errors.push('A tender method is invalid.');
    if (!(Number(t?.amount) > 0)) errors.push('A tender amount must be more than zero.');
  }
  const tenderTotal = tenders.reduce((n, t) => n + Math.round(Number(t.amount || 0) * 100), 0);
  const mode = sale.paymentMode || 'paid';
  if (mode === 'unpaid' && tenderTotal > 0) errors.push('An unpaid sale cannot include a payment.');
  if (mode === 'partial' && tenderTotal <= 0 && !(Number(sale.paidAmount) > 0)) errors.push('Partial sale needs an amount paid now.');
  if (sale.discount != null && !(Number(sale.discount) >= 0)) errors.push('Total discount is invalid.');
  if (sale.deliveryCharges != null && !(Number(sale.deliveryCharges) >= 0)) errors.push('Delivery charges are invalid.');
  if (sale.expectedTotalCents != null && (!Number.isInteger(sale.expectedTotalCents) || sale.expectedTotalCents < 0)) errors.push('Expected total is invalid.');
  if (sale.installmentPlan != null) {
    const plan = sale.installmentPlan;
    if (mode === 'paid') errors.push('Installments need a Partial or Unpaid sale.');
    if (!Number.isInteger(plan.installments) || plan.installments < 2 || plan.installments > 60) errors.push('Installments must be between 2 and 60.');
    if (!['weekly', 'monthly'].includes(plan.frequency || 'monthly')) errors.push('Installment interval must be weekly or monthly.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(plan.firstDueDate || '')) errors.push('Installments need a first due date.');
  }
  return { ok: errors.length === 0, errors };
}

// Build the queue record from the POS form body (same shape the online
// endpoint takes) + receipt totals computed from cached settings.
export function buildOfflineSale({ body, totals, contactName = '', catalogCachedAt = null, deviceId = '' }) {
  const soldAt = new Date().toISOString();
  const sale = {
    idempotencyKey: body.idempotencyKey,
    provisionalNumber: provisionalNumberFor(body.idempotencyKey, soldAt),
    soldAt,
    deviceId,
    catalogCachedAt,
    contactId: body.contactId || null,
    contactName: contactName || 'Walk-in customer',
    salespersonId: body.salespersonId || null,
    customerPhone: body.customerPhone || '',
    updateContactPhone: !!body.updateContactPhone,
    paymentMode: body.paymentMode || 'paid',
    method: body.method || 'cash',
    paidAmount: body.paidAmount,
    tenders: body.tenders,
    ...(body.installmentPlan ? { installmentPlan: body.installmentPlan } : {}),
    discount: Number(body.discount || 0),
    deliveryCharges: Number(body.deliveryCharges || 0),
    terms: body.terms || '',
    dueDate: body.dueDate || undefined,
    creditLimitOverride: !!body.creditLimitOverride,
    lines: body.lines,
    expectedTotalCents: totals?.total,
    expectedTaxCents: totals?.tax,
    status: 'queued',
    attempts: 0,
    lastError: '',
    invoice: null,
    stockExceptions: [],
  };
  const check = validateOfflineSale(sale);
  if (!check.ok) throw new Error(check.errors[0]);
  return sale;
}

// ---- storage (IndexedDB with localStorage fallback) ----
const DB_NAME = 'fieldnote-offline-pos';
const LS_PREFIX = 'fieldnote-offline:';
let dbPromise = null;
function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise(resolve => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('catalog')) db.createObjectStore('catalog', { keyPath: 'scope' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch { resolve(null); }
    });
  }
  return dbPromise;
}
const idb = (store, mode, run) => openDb().then(db => {
  if (!db) return null;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(store, mode);
      const req = run(tx.objectStore(store));
      tx.oncomplete = () => resolve(req?.result ?? true);
      tx.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    } catch { resolve(null); }
  });
});
const lsGet = key => { try { const raw = localStorage.getItem(LS_PREFIX + key); return raw ? JSON.parse(raw) : null; } catch { return null; } };
const lsSet = (key, value) => { try { localStorage.setItem(LS_PREFIX + key, JSON.stringify(value)); return true; } catch { return false; } };
const lsDel = key => { try { localStorage.removeItem(LS_PREFIX + key); } catch { /* noop */ } };

const queueId = (scope, sale) => `${scope}:${sale.idempotencyKey}`;

export async function enqueueSale(scope, sale) {
  const record = { ...sale, id: queueId(scope, sale), scope };
  const stored = await idb('queue', 'readwrite', s => s.put(record));
  if (!stored) {
    const list = lsGet(`queue:${scope}`) || [];
    lsSet(`queue:${scope}`, [...list.filter(x => x.id !== record.id), record]);
  }
  return record;
}
export async function listQueue(scope) {
  const all = await idb('queue', 'readonly', s => s.getAll());
  const byId = new Map();
  for (const row of [...(lsGet(`queue:${scope}`) || []), ...(Array.isArray(all) ? all.filter(x => x.scope === scope) : [])]) {
    if (row?.id) byId.set(row.id, row); // IndexedDB wins over any localStorage fallback copy
  }
  const rows = [...byId.values()];
  // A sale left 'syncing' by a reload/crash mid-sync goes back to queued;
  // re-sync is safe because the server dedupes on the idempotency key.
  return rows
    .map(x => (x.status === 'syncing' ? { ...x, status: 'queued' } : x))
    .sort((a, b) => String(a.soldAt).localeCompare(String(b.soldAt)));
}
export async function updateSale(scope, sale) {
  const record = { ...sale, id: queueId(scope, sale), scope };
  const stored = await idb('queue', 'readwrite', s => s.put(record));
  if (!stored) {
    const list = lsGet(`queue:${scope}`) || [];
    lsSet(`queue:${scope}`, list.map(x => (x.id === record.id ? record : x)));
  }
  return record;
}
export async function removeSale(scope, sale) {
  const id = queueId(scope, sale);
  const done = await idb('queue', 'readwrite', s => s.delete(id));
  if (!done) lsSet(`queue:${scope}`, (lsGet(`queue:${scope}`) || []).filter(x => x.id !== id));
}
// Logout: drop this scope's queue + catalog from the device. Callers
// must warn first when unsynced sales exist (see CRMWorkspace).
export async function clearScope(scope) {
  const rows = await listQueue(scope);
  for (const row of rows) await removeSale(scope, row);
  await idb('catalog', 'readwrite', s => s.delete(scope));
  lsDel(`queue:${scope}`); lsDel(`catalog:${scope}`);
}
export async function saveCatalog(scope, catalog) {
  const record = { scope, catalog, savedAt: new Date().toISOString() };
  const stored = await idb('catalog', 'readwrite', s => s.put(record));
  if (!stored) lsSet(`catalog:${scope}`, record);
  return record;
}
export async function loadCatalog(scope) {
  const hit = await idb('catalog', 'readonly', s => s.get(scope));
  return hit?.catalog || lsGet(`catalog:${scope}`)?.catalog || null;
}
export function deviceId() {
  try {
    let id = localStorage.getItem('fieldnote-offline:device');
    if (!id) { id = `dev-${Math.random().toString(36).slice(2, 10)}`; localStorage.setItem('fieldnote-offline:device', id); }
    return id;
  } catch { return ''; }
}

// ---- sync ----
// Sends every queued/failed sale for the scope in one batch; per-sale
// results update statuses. Network failure leaves sales queued (the
// batch may or may not have landed — idempotency makes retry safe).
export async function syncQueue(scope, req, onChange) {
  const queue = await listQueue(scope);
  const pending = queue.filter(isUnsynced);
  if (!pending.length) return { synced: 0, failed: 0, results: [] };
  for (const sale of pending) await updateSale(scope, { ...sale, status: 'syncing', attempts: (sale.attempts || 0) + 1 });
  onChange?.(await listQueue(scope));
  let data = { results: [], synced: 0, failed: 0 };
  try {
    for (let i = 0; i < pending.length; i += 50) {
      const chunk = pending.slice(i, i + 50);
      const part = await req('/api/pos/offline-sync', {
        method: 'POST',
        body: JSON.stringify({
          sales: chunk.map(({ id, scope: _scope, status, attempts, lastError, invoice, stockExceptions, contactName, expectedTaxCents, ...payload }) => payload),
        }),
      });
      data.results.push(...(part.results || []));
      data.synced += part.synced || 0;
      data.failed += part.failed || 0;
    }
  } catch (e) {
    for (const sale of pending) await updateSale(scope, { ...sale, status: 'queued', lastError: e.message || 'Sync failed — will retry.' });
    onChange?.(await listQueue(scope));
    throw e;
  }
  const byKey = new Map((data.results || []).map(r => [r.idempotencyKey, r]));
  for (const sale of pending) {
    const r = byKey.get(sale.idempotencyKey);
    if (r?.status === 'synced') {
      await updateSale(scope, { ...sale, status: 'synced', lastError: '', invoice: r.invoice, stockExceptions: r.stockExceptions || [], syncedAt: new Date().toISOString() });
    } else {
      await updateSale(scope, { ...sale, status: 'failed', lastError: r?.error || 'Server did not confirm this sale.' });
    }
  }
  onChange?.(await listQueue(scope));
  return data;
}

// ---- offline receipt print ----
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function receiptHtml(sale, { companyName = 'Fieldnote', currencySymbol = '', seller = null } = {}) {
  const money = cents => `${currencySymbol}${(Number(cents || 0) / 100).toFixed(2)}`;
  const total = sale.invoice?.total ?? sale.expectedTotalCents ?? 0;
  const paid = sale.invoice?.paid ?? (sale.paymentMode === 'unpaid' ? 0
    : sale.tenders?.length ? sale.tenders.reduce((n, t) => n + Math.round(Number(t.amount) * 100), 0)
    : sale.paymentMode === 'partial' ? Math.round(Number(sale.paidAmount || 0) * 100) : total);
  const pending = Math.max(0, total - paid);
  const lines = (sale.lines || []).map(l => `<tr><td>${esc(l.description)}${l.serialNumbers ? `<br><small>${esc([].concat(l.serialNumbers).join(', '))}</small>` : ''}${Number(l.discount) > 0 ? `<br><small>Line discount −${Number(l.discount).toFixed(2)}</small>` : ''}</td><td style="text-align:right">${esc(l.quantity)} × ${(Number(l.unitPrice) || 0).toFixed(2)}</td><td style="text-align:right">${(Number(l.quantity) * Number(l.unitPrice) - Number(l.discount || 0)).toFixed(2)}</td></tr>`).join('');
  const exceptions = (sale.stockExceptions || []).length
    ? `<p style="border:1px dashed #b45309;padding:8px">Stock check needed: ${sale.stockExceptions.map(x => esc(x.detail || x.kind)).join(' ')}</p>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><title>Receipt ${esc(sale.invoice?.number || sale.provisionalNumber)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:380px;margin:24px auto;padding:28px 26px;color:#202920;background:#fff;border:1px solid #e7eae2;border-top:6px solid #405c3d;border-radius:4px;box-shadow:0 14px 36px rgba(32,41,32,.12)}h2{font-size:19px}table{width:100%;border-collapse:collapse;margin-top:14px}td{padding:8px 0;border-bottom:1px solid #eef1ea;font-variant-numeric:tabular-nums}.tot td{border:0;background:#405c3d;color:#fff;font-weight:700;padding:12px 10px;border-radius:8px}small{color:#5c665c}@media print{button{display:none}body{box-shadow:none;border:0;border-top:6px solid #405c3d;margin:0;max-width:none}}</style></head>
<body><p style="margin:0"><small>Seller</small></p><h2 style="margin:0">${esc(seller?.name || companyName)}</h2>
${seller?.address ? `<p style="margin:2px 0"><small>${esc(seller.address)}</small></p>` : ''}
${seller?.vatNumber ? `<p style="margin:2px 0"><small>VAT No.: ${esc(seller.vatNumber)}</small></p>` : ''}
${seller?.crNumber ? `<p style="margin:2px 0"><small>CR No.: ${esc(seller.crNumber)}</small></p>` : ''}
${seller?.iban ? `<p style="margin:2px 0"><small>IBAN: ${esc(seller.iban)}</small></p>` : ''}
<p>${sale.invoice?.number
    ? `Invoice <b>${esc(sale.invoice.number)}</b><br><small>Offline receipt ${esc(sale.provisionalNumber)}</small>`
    : `<b>Offline receipt ${esc(sale.provisionalNumber)}</b><br><small>Provisional number — the final invoice number is issued when this sale syncs.</small>`}
<br><small>${esc(formatRiyadhDateTime(sale.soldAt))} · ${esc(sale.contactName || 'Walk-in customer')}</small></p>
<table>${lines}
${Number(sale.discount) > 0 ? `<tr><td>Total discount</td><td></td><td style="text-align:right">−${Number(sale.discount).toFixed(2)}</td></tr>` : ''}
${Number(sale.deliveryCharges) > 0 ? `<tr><td>Delivery charges</td><td></td><td style="text-align:right">${Number(sale.deliveryCharges).toFixed(2)}</td></tr>` : ''}
<tr class="tot"><td>Total (incl. tax)</td><td></td><td style="text-align:right">${money(total)}</td></tr>
<tr><td>Paid (${esc(sale.paymentMode || 'paid')}${sale.method ? ` · ${esc(sale.method)}` : ''})</td><td></td><td style="text-align:right">${money(paid)}</td></tr>
${pending > 0 ? `<tr><td>Pending</td><td></td><td style="text-align:right">${money(pending)}</td></tr>` : ''}
${pending > 0 && sale.dueDate ? `<tr><td>Please pay by (payment due)</td><td></td><td style="text-align:right">${esc(sale.dueDate)}</td></tr>` : ''}
</table>${sale.terms ? `<p><small>Terms: ${esc(sale.terms)}</small></p>` : ''}${exceptions}<p><small>Thank you.</small></p>
<button onclick="window.print()">Print</button><script>window.addEventListener('load',()=>setTimeout(()=>window.print(),250))</script>
</body></html>`;
}
export function printReceipt(sale, opts) {
  const win = typeof window !== 'undefined' ? window.open('', '_blank', 'width=420,height=640') : null;
  if (!win) return false;
  win.document.write(receiptHtml(sale, opts));
  win.document.close();
  return true;
}

// ---- service worker registration + update prompt ----
// Registers only in production builds on secure contexts. The SW itself
// skipWaiting+claims on install (stuck-watchdog fix 2026-12-31) so the
// next navigation always gets the fresh shell; this page is reloaded
// ONLY when the user taps the update prompt (applyUpdate), never by a
// bare controllerchange — a counter sale is never interrupted, and the
// first-install claim no longer causes a pointless reload.
export function registerServiceWorker(onUpdate) {
  try {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    if (!import.meta.env?.PROD) return;
    let reloading = false;
    let updateApplied = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!updateApplied || reloading) return;
      reloading = true; window.location.reload();
    });
    // updateViaCache 'none': sw.js is never served from HTTP cache, so a
    // deploy's new worker is seen on the very next check.
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).then(reg => {
      const offer = worker => {
        if (worker && navigator.serviceWorker.controller) {
          onUpdate?.(() => { updateApplied = true; worker.postMessage({ type: 'SKIP_WAITING' }); });
        }
      };
      if (reg.waiting) offer(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const worker = reg.installing;
        worker?.addEventListener('statechange', () => {
          if (worker.state === 'installed') offer(worker);
        });
      });
      // Warm the asset cache with the chunks this session loaded.
      navigator.serviceWorker.ready.then(ready => {
        try {
          const urls = performance.getEntriesByType('resource')
            .map(r => new URL(r.name).pathname)
            .filter(path => path.startsWith('/assets/'));
          (ready.active || reg.active)?.postMessage({ type: 'CACHE_ASSETS', urls: [...new Set(urls)] });
        } catch { /* noop */ }
      }).catch(() => {});
      // Check for a new version now, when the counter comes back
      // online, and when the tab regains focus (deploys land while a
      // tab sits open all day).
      reg.update().catch(() => {});
      window.addEventListener('online', () => reg.update().catch(() => {}));
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });
    }).catch(() => { /* PWA is progressive enhancement; app works without it */ });
  } catch { /* noop */ }
}
