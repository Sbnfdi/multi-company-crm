import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, Camera, Check, Download, FileText, Printer, X } from 'lucide-react';
import { DrawerPanel } from './MoneyActions.jsx';
import { formatRiyadhDateTime, riyadhDateKey } from './riyadh-time.js';

export async function downloadAuthed(token, path, filename) {
  const r = await fetch(path, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error('Download failed.');
  const blob = await r.blob(), url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = filename; a.click(); URL.revokeObjectURL(url);
}

export function NotificationsBell({ req, onNavigate, initialUnread = 0 }) {
  const [items, setItems] = useState([]), [unread, setUnread] = useState(initialUnread), [open, setOpen] = useState(false);
  const load = useCallback(() => { req('/api/notifications').then(d => { setItems(d.notifications || []); setUnread(d.unread || 0); }).catch(() => {}); }, [req]);
  useEffect(() => { const idle = window.requestIdleCallback || (fn => setTimeout(fn, 1500)); const id = idle(load, { timeout: 4000 }); const t = setInterval(load, 60000); return () => { window.cancelIdleCallback?.(id); clearInterval(t); }; }, [load]);
  async function markAll() { setUnread(0); setItems(xs => xs.map(x => ({ ...x, read_at: x.read_at || new Date().toISOString() }))); await req('/api/notifications/read-all', { method: 'POST', body: '{}' }).catch(() => {}); }
  async function openItem(n) {
    await req(`/api/notifications/${n.id}/read`, { method: 'POST', body: '{}' }).catch(() => {});
    setOpen(false); load(); if (n.link_view) onNavigate(n.link_view);
  }
  return <span className="bell-wrap">
    <button className="icon-button" aria-label="Notifications" onClick={() => { setOpen(!open); load(); }}>
      <Bell size={17} />{unread > 0 && <i className="bell-count">{unread}</i>}
    </button>
    {open && <div className="bell-pop">
      <div className="bell-head"><b>Notifications</b><button className="small-link" onClick={markAll}>Mark all read</button></div>
      {items.length ? items.map(n => <button key={n.id} className={`bell-item ${n.read_at ? '' : 'unread'}`} onClick={() => openItem(n)}>
        <b>{n.title}</b>{n.body && <small>{n.body}</small>}<small>{new Date(`${String(n.created_at).replace(' ', 'T')}Z`).toLocaleString()}</small>
      </button>) : <p className="bell-empty">Nothing new. Follow-up reminders and assignments will appear here.</p>}
    </div>}
  </span>;
}

export function CameraScan({ onCode }) {
  const videoRef = useRef(null), [state, setState] = useState('idle'), [msg, setMsg] = useState('');
  async function start() {
    if (!('BarcodeDetector' in window) || !navigator.mediaDevices?.getUserMedia) {
      setState('unsupported'); setMsg('Camera barcode scanning is not supported in this browser. Use manual or keyboard-scanner entry above.'); return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      setState('scanning'); setMsg('Point the camera at a barcode…');
      const video = videoRef.current; video.srcObject = stream; await video.play();
      const detector = new window.BarcodeDetector();
      const tick = async () => {
        if (!video.srcObject) return;
        try { const codes = await detector.detect(video);
          if (codes.length) { stop(stream); onCode(codes[0].rawValue); return; } } catch {}
        requestAnimationFrame(tick);
      };
      tick();
    } catch { setState('unsupported'); setMsg('Camera permission was not granted. Use manual entry above.'); }
  }
  function stop(stream) { (stream || videoRef.current?.srcObject)?.getTracks?.().forEach(t => t.stop()); if (videoRef.current) videoRef.current.srcObject = null; setState('idle'); }
  return <div className="camera-scan">
    <button type="button" className="small-link" onClick={state === 'scanning' ? () => stop() : start}><Camera size={14} /> {state === 'scanning' ? 'Stop camera' : 'Scan with camera'}</button>
    {state === 'scanning' && <video ref={videoRef} className="camera-video" muted playsInline />}
    {msg && <p className="scan-error">{msg}</p>}
  </div>;
}

function Section({ title, sub, children }) {
  return <section className="panel ops-panel"><div className="panel-heading"><div><h2>{title}</h2><p>{sub}</p></div></div>{children}</section>;
}
const Row = ({ main, sub, value, actions }) => <div className="record-row"><span className="record-main"><b>{main}</b><small>{sub}</small></span>
  {value !== undefined && <b className="record-value">{value}</b>}{actions}</div>;

export function Operations({ req, data, money, token, user, refresh, onNavigate }) {
  const [state, setState] = useState({}), [msg, setMsg] = useState(''), [form, setForm] = useState({});
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const load = useCallback(async () => {
    const paths = { notifications: '/api/notifications', members: '/api/members', creditNotes: '/api/credit-notes',
      reminders: '/api/invoices/reminders/list', reservations: '/api/inventory/reservations', lowStock: '/api/inventory/low-stock',
      drawer: '/api/pos/drawer/current', audit: '/api/audit-log', vatSummary: '/api/reports/vat-summary', qualityActions: '/api/quality/actions',
      maintenanceHistory: '/api/maintenance/history', queue: '/api/delivery-queue', costLayers: '/api/inventory/cost-layers' };
    // Paint each section as its endpoint lands - never gate the whole
    // screen (or flash empty sections) on the slowest of 13 requests.
    await Promise.all(Object.entries(paths).map(async ([k, p]) => {
      try { const d = await req(p); setState(prev => ({ ...prev, [k]: d })); }
      catch { setState(prev => ({ ...prev, [k]: {} })); }
    }));
  }, [req]);
  useEffect(() => { load(); }, [load]);
  async function act(label, fn) { try { const r = await fn(); setMsg(`${label}: done`); await load(); refresh?.(); return r; } catch (e) { setMsg(`${label}: ${e.message}`); } }
  const post = (path, body = {}) => req(path, { method: 'POST', body: JSON.stringify(body) });
  const invoices = data.invoices || [], products = data.products || [], pos = data.purchaseOrders || [], expenses = data.expenses || [];
  const month = new Date().toISOString().slice(0, 7);
  const [checklist, setChecklist] = useState(null);
  const cnIdemRef = useRef(''); // one idempotency key per credit-note attempt; a double-click/retry replays, never double-credits
  const [receipt, setReceipt] = useState(null);
  return <div className="ops-grid">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title="Notifications" sub="Assignments, follow-ups due and approval requests for you.">
      {(state.notifications?.notifications || []).slice(0, 8).map(n => <Row key={n.id} main={n.title} sub={n.body || n.kind}
        actions={!n.read_at && <button className="row-action" onClick={() => act('Mark read', () => post(`/api/notifications/${n.id}/read`))}>Mark read</button>} />)}
      {!state.notifications ? <div className="list-skeleton" aria-label="Loading notifications"><i /><i /></div> : !state.notifications?.notifications?.length && <p className="bell-empty">No notifications.</p>}
    </Section>
    <Section title="Assign work" sub="Assign a contact, opportunity or follow-up to a team member.">
      <div className="ops-form">
        <select value={form.assignKind || 'contacts'} onChange={e => set('assignKind', e.target.value)}>
          <option value="contacts">Contact</option><option value="opportunities">Opportunity</option><option value="follow-ups">Follow-up</option></select>
        <select value={form.assignId || ''} onChange={e => set('assignId', e.target.value)} aria-label="Choose record"><option value="">Choose record…</option>
          {((form.assignKind === 'opportunities' ? data.opportunities : form.assignKind === 'follow-ups' ? data.followUps : data.contacts) || [])
            .map(x => <option key={x.id} value={x.id}>{x.name || x.title}</option>)}</select>
        <select value={form.assignTo || ''} onChange={e => set('assignTo', e.target.value)} aria-label="Choose member"><option value="">Choose member…</option>
          {(state.members?.members || []).map(m => <option key={m.id} value={m.id}>{m.name} ({m.role})</option>)}</select>
        <button className="primary-action" onClick={() => act('Assignment', () => req(`/api/${form.assignKind || 'contacts'}/${form.assignId}/assign`, { method: 'PATCH', body: JSON.stringify({ assignedTo: form.assignTo || null }) }))}>Assign</button>
      </div>
    </Section>
    <Section title="Credit notes & reminders" sub="Issue a credit note against an invoice, or queue a payment reminder (delivery pending provider).">
      <div className="ops-form">
        <select value={form.cnInvoice || ''} onChange={e => { const inv = invoices.find(i => i.id === e.target.value);
          const pending = inv ? Math.max(0, Number(inv.total) - Number(inv.paid || 0) - Number(inv.credited || 0)) : 0;
          setForm(f => ({ ...f, cnInvoice: e.target.value, cnAmount: '' })); }} aria-label="Choose invoice"><option value="">Choose invoice…</option>
          {invoices.filter(i => i.status !== 'void').map(i => <option key={i.id} value={i.id}>{i.number} · total {money(i.total)} · pending {money(Math.max(0, Number(i.total) - Number(i.paid || 0) - Number(i.credited || 0)))}</option>)}</select>
        <input type="number" min="0" step="0.01" placeholder="Credit amount" aria-label="Credit amount" value={form.cnAmount || ''} onChange={e => set('cnAmount', e.target.value)} />
        <input placeholder="Reason" aria-label="Reason" value={form.cnReason || ''} onChange={e => set('cnReason', e.target.value)} />
        <input placeholder="Returned serials (serial products, optional)" aria-label="Returned serials (serial products, optional)" value={form.cnSerials || ''} onChange={e => set('cnSerials', e.target.value)} />
        <button className="primary-action" disabled={!form.cnInvoice || !(Number(form.cnAmount) > 0)} onClick={async () => {
          if (!form.cnInvoice) { setMsg('Choose an invoice first.'); return; }
          if (!(Number(form.cnAmount) > 0)) { setMsg('Enter a credit amount above zero.'); return; }
          if (!cnIdemRef.current) cnIdemRef.current = 'cn-' + (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2));
          const r = await act('Credit note', () => post(`/api/invoices/${form.cnInvoice}/credit-notes`, { amount: Number(form.cnAmount), reason: form.cnReason || '', apply: true, restock: true, idempotencyKey: cnIdemRef.current, ...(form.cnSerials?.trim() ? { serialNumbers: form.cnSerials } : {}) }));
          if (r) { cnIdemRef.current = ''; setForm(f => ({ ...f, cnAmount: '', cnReason: '', cnSerials: '' })); setMsg(`Credit note issued and applied: ${money(Math.round(Number(form.cnAmount) * 100))}.`); }
        }}>Issue & apply (restock)</button>
      </div>
      {(state.creditNotes?.creditNotes || []).slice(0, 5).map(c => <Row key={c.id} main={`${c.number} · ${c.invoice_number}`} sub={`${c.status} · ${c.reason || ''}`} value={money(c.amount)} />)}
      {(state.reminders?.reminders || []).map(i => <Row key={i.id} main={`${i.number} · ${i.contact_name || 'Customer'}`}
        sub={`${i.reminder_state.replace('_', ' ')} · due ${i.due_date}`} value={money(Number(i.total) - Number(i.paid) - Number(i.credited || 0))}
        actions={<button className="row-action" onClick={() => act('Reminder queued', () => post(`/api/invoices/${i.id}/remind`, { channel: 'email' }))}>Queue reminder</button>} />)}
    </Section>
    <Section title="POS drawer, refunds & receipts" sub="Open/close the cash drawer with reconciliation, refund a sale, print a receipt.">
      <DrawerPanel req={req} money={money} onChanged={() => { load(); refresh?.(); }} />
      <div className="ops-form">
        <select value={form.refundInvoice || ''} onChange={e => set('refundInvoice', e.target.value)} aria-label="Choose sale"><option value="">Choose sale…</option>
          {invoices.map(i => <option key={i.id} value={i.id}>{i.number} · paid {money(i.paid)}</option>)}</select>
        <input type="number" min="0" step="0.01" placeholder="Refund amount" aria-label="Refund amount" value={form.refundAmount || ''} onChange={e => set('refundAmount', e.target.value)} />
        <input placeholder="Returned serials (optional)" aria-label="Returned serials (optional)" value={form.refundSerials || ''} onChange={e => set('refundSerials', e.target.value)} />
        <button className="primary-action" onClick={() => act('Refund', () => post('/api/pos/refunds', { invoiceId: form.refundInvoice, amount: Number(form.refundAmount), method: 'cash', restock: true, ...(form.refundSerials?.trim() ? { serialNumbers: form.refundSerials } : {}) }))}>Refund cash (restock)</button>
        <button className="row-action" onClick={() => act('Receipt', async () => { const r = await req(`/api/pos/sales/${form.refundInvoice}/receipt`); setReceipt(r.receipt); setMsg(`Receipt ${r.receipt.invoice.number}: total ${money(r.receipt.invoice.total)} incl. VAT ${money(r.receipt.invoice.tax)}`); })}><Printer size={13} /> Receipt</button>
      </div>
      {receipt && <div className="print-area doc-receipt" style={{ marginTop: 16 }}>
        <div><small>Seller / البائع</small></div>
        <b>{(receipt.invoice.seller_name && receipt.invoice.seller_name !== receipt.settings.displayName
          ? receipt.invoice.seller_name : '')
          || receipt.settings.sellerLegalName || receipt.invoice.seller_name
          || receipt.settings.displayName}</b>
        {(receipt.invoice.seller_address || receipt.settings.address) &&
          <div><small>{receipt.invoice.seller_address || receipt.settings.address}</small></div>}
        {(receipt.invoice.seller_vat_number || receipt.settings.vatNumber) &&
          <div><small>VAT No. / الرقم الضريبي: {receipt.invoice.seller_vat_number || receipt.settings.vatNumber}</small></div>}
        {(receipt.invoice.seller_cr_number || receipt.settings.crNumber) &&
          <div><small>CR No. / السجل التجاري: {receipt.invoice.seller_cr_number || receipt.settings.crNumber}</small></div>}
        {(receipt.invoice.seller_iban || receipt.settings.iban) &&
          <div><small>IBAN: {receipt.invoice.seller_iban || receipt.settings.iban}</small></div>}
        <div><small>{receipt.invoice.number} · {formatRiyadhDateTime(receipt.invoice.created_at)}</small></div>
        {receipt.invoice.status === 'void' && <Row main="VOID — nothing to collect" />}
        {receipt.lines.map((l, i) => <Row key={i} main={`${l.description} × ${Number(l.quantity)}`}
          sub={`net ${money(l.line_total)} · VAT ${money(l.tax_amount || 0)}`} value={money(Number(l.line_total) + Number(l.tax_amount || 0))} />)}
        {(receipt.tracking || []).filter(t => t.kind === 'sale').map((t, i) => <Row key={`trk-${i}`}
          main={t.serial_number ? `Serial ${t.serial_number}` : `Batch ${t.batch_code} · expires ${t.expiry_date}`}
          sub={t.product_name} value={t.serial_number ? undefined : `× ${Number(t.quantity)}`} />)}
        <Row main="Subtotal (net)" value={money(receipt.invoice.subtotal)} />
        {Number(receipt.invoice.discount) > 0 && <Row main="Discount" value={`−${money(receipt.invoice.discount)}`} />}
        {Number(receipt.invoice.delivery_charges) > 0 && <Row main="Delivery charges" value={money(receipt.invoice.delivery_charges)} />}
        <Row main={`VAT (${(Number(receipt.invoice.tax_rate_bps || 0) / 100).toFixed(2).replace(/\.00$/, '')}%) / ضريبة القيمة المضافة`} value={money(receipt.invoice.tax)} />
        <Row main="Total" value={money(receipt.invoice.total)} />
        {receipt.invoice.status !== 'void' && Number(receipt.paymentSummary?.pending ?? (Number(receipt.invoice.total) - Number(receipt.invoice.paid) - Number(receipt.invoice.credited || 0))) > 0 && <>
          <Row main="UNPAID" />
          {(receipt.invoice.due_date || receipt.invoice.payment_deadline) && <Row main="Please pay by (payment due)" value={receipt.invoice.due_date || riyadhDateKey(receipt.invoice.payment_deadline)} />}
        </>}
        {receipt.invoice.zatca_qr_image && <div style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
          <img src={receipt.invoice.zatca_qr_image} alt="ZATCA QR code" width="110" height="110" />
          <small>ZATCA QR code / رمز الاستجابة السريعة — scan to verify. VAT payable to ZATCA: {money(receipt.invoice.tax)} (filed via ZATCA portal).</small>
        </div>}
        <button className="row-action" onClick={() => window.print()}><Printer size={13} /> Print receipt</button>
      </div>}
    </Section>
    <Section title="ZATCA VAT summary" sub="Output VAT collected on invoices less credit-note VAT and input VAT on supplier bills = net VAT payable to ZATCA. File and pay through the ZATCA portal; nothing is sent automatically.">
      {state.vatSummary?.vatSummary ? <>
        <Row main="Net sales (excl. VAT)" value={money(state.vatSummary.vatSummary.netSales)} />
        <Row main={`Output VAT collected (${state.vatSummary.vatSummary.invoiceCount} invoices)`} value={money(state.vatSummary.vatSummary.outputVat)} />
        <Row main={`Less credit-note VAT (${state.vatSummary.vatSummary.creditNoteCount})`} value={`−${money(state.vatSummary.vatSummary.creditVat)}`} />
        <Row main="Net purchases (excl. VAT)" value={money(state.vatSummary.vatSummary.netPurchases || 0)} />
        <Row main={`Less input VAT on supplier bills (${state.vatSummary.vatSummary.billCount || 0})`} value={`−${money(state.vatSummary.vatSummary.inputVat || 0)}`} />
        <Row main="Net VAT payable to ZATCA" sub={state.vatSummary.vatSummary.vatNumber ? `VAT No. ${state.vatSummary.vatSummary.vatNumber}` : 'Add your VAT registration number in Settings'} value={money(state.vatSummary.vatSummary.netVatPayable ?? state.vatSummary.vatSummary.vatPayable)} />
        {(state.vatSummary.vatSummary.byBranch || []).map(b => <Row key={b.branchId || 'main'} main={b.branchName} sub={`${b.invoiceCount} invoices`} value={money(b.outputVat)} />)}
      </> : <p className="bell-empty">VAT summary unavailable for your role.</p>}
    </Section>
    <Section title="Stock reservations, returns & low stock" sub="Reserve stock for a quote/order, restock customer returns, watch reorder points.">
      <div className="ops-form">
        <select value={form.resProduct || ''} onChange={e => set('resProduct', e.target.value)} aria-label="Choose product"><option value="">Choose product…</option>
          {products.map(p => <option key={p.id} value={p.id}>{p.name} · on hand {p.on_hand ?? ''}{p.tracking_mode && p.tracking_mode !== 'none' ? ` · ${p.tracking_mode}` : ''}</option>)}</select>
        <input type="number" min="0" step="1" placeholder="Quantity" aria-label="Quantity" value={form.resQty || ''} onChange={e => set('resQty', e.target.value)} />
        <input placeholder="Returned serials (serial products)" aria-label="Returned serials (serial products)" value={form.returnSerials || ''} onChange={e => set('returnSerials', e.target.value)} />
        <input placeholder="Batch code (batch products)" aria-label="Batch code (batch products)" value={form.returnBatch || ''} onChange={e => set('returnBatch', e.target.value)} />
        <input type="date" aria-label="Batch expiry date" value={form.returnExpiry || ''} onChange={e => set('returnExpiry', e.target.value)} />
        <button className="primary-action" onClick={() => act('Reservation', () => post('/api/inventory/reservations', { productId: form.resProduct, quantity: Number(form.resQty), referenceType: 'manual' }))}>Reserve</button>
        <button className="row-action" onClick={() => act('Customer return', () => post('/api/inventory/returns', { productId: form.resProduct, quantity: Number(form.resQty),
          ...(form.returnSerials?.trim() ? { serialNumbers: form.returnSerials } : {}),
          ...(form.returnBatch?.trim() ? { batchCode: form.returnBatch.trim(), expiryDate: form.returnExpiry || undefined } : {}) }))}>Return / restock</button>
      </div>
      {(state.reservations?.reservations || []).filter(r => r.status === 'active').slice(0, 6).map(r => <Row key={r.id}
        main={`${r.product_name} · ${r.quantity}`} sub={`${r.warehouse_name} · ${r.reference_type}`}
        actions={<><button className="row-action" onClick={() => act('Release', () => post(`/api/inventory/reservations/${r.id}/release`))}>Release</button>
        <button className="row-action" onClick={() => act('Fulfil', () => post(`/api/inventory/reservations/${r.id}/fulfil`))}>Fulfil</button></>} />)}
      {(state.lowStock?.lowStock || []).map(p => <Row key={p.id} main={`Low stock: ${p.name}`} sub={`on hand ${p.on_hand} · reserved ${p.reserved} · reorder at ${p.reorder_point}`} />)}
      <p className="bell-empty">Costing: FIFO cost layers ({(state.costLayers?.costLayers || []).length} open layers); legacy stock falls back to weighted-average cost.</p>
    </Section>
    <Section title="Purchase approvals & vendor balances" sub="Orders above the Settings threshold need manager approval before ordering.">
      {pos.slice(0, 8).map(po => <Row key={po.id} main={`${po.number} · ${po.supplier_name || ''}`} sub={`${po.status} · approval: ${po.approval_status || 'not_required'}`} value={money(po.total)}
        actions={<><button className="row-action" onClick={() => act('Submit approval', () => post(`/api/purchase-orders/${po.id}/submit-approval`))}>Submit</button>
        <button className="row-action" onClick={() => act('Approve PO', () => post(`/api/purchase-orders/${po.id}/approve`, {}))}><Check size={13} /></button>
        <button className="row-action" onClick={() => act('Reject PO', () => post(`/api/purchase-orders/${po.id}/reject`, {}))}><X size={13} /></button>
        {po.supplier_id && <button className="row-action" onClick={() => act('Vendor balance', async () => { const r = await req(`/api/suppliers/${po.supplier_id}/reconciliation`); setMsg(`${r.supplier.name}: billed ${money(r.totals.billed)}, paid ${money(r.totals.paid)}, balance ${money(r.totals.balance)}`); })}>Balance</button>}</>} />)}
    </Section>
    <Section title="Expense receipts" sub="Attach a receipt photo (PNG/JPEG/WebP, 512 KB) to an expense claim.">
      <div className="ops-form">
        <select value={form.expId || ''} onChange={e => set('expId', e.target.value)} aria-label="Choose expense"><option value="">Choose expense…</option>
          {expenses.map(e => <option key={e.id} value={e.id}>{e.category} · {money(e.amount)} · {e.status}{e.policy_flag ? ' · policy flag' : ''}</option>)}</select>
        <input type="file" accept="image/png,image/jpeg,image/webp" onChange={async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return;
          if (!form.expId) { setMsg('Choose an expense first, then attach its receipt.'); return; }
          if (!['image/png', 'image/jpeg', 'image/webp'].includes(f.type)) { setMsg('Receipt must be a PNG, JPEG or WebP image.'); return; }
          try {
            const bmp = await window.createImageBitmap(f);
            const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
            canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
            let dataUrl = canvas.toDataURL('image/jpeg', 0.82);
            if (dataUrl.length > 512 * 1024 * 1.37) dataUrl = canvas.toDataURL('image/jpeg', 0.6);
            if (dataUrl.length > 512 * 1024 * 1.37) { setMsg('That receipt photo is still too large after compression. Please take a closer photo and try again.'); return; }
            const r = await act('Receipt upload', () => post(`/api/expenses/${form.expId}/receipt`, { receiptDataUrl: dataUrl }));
            if (r) setMsg('Receipt attached to the expense.');
          } catch { setMsg('Could not read that image. Please choose another receipt photo.'); }
        }} aria-label="Choose a file to upload" />
      </div>
    </Section>
    <Section title="Reports, audit & period close" sub="CSV exports, the immutable audit log, and the month-end checklist.">
      <div className="ops-form">
        {['trial-balance', 'profit-loss', 'balance-sheet', 'ap-aging', 'ar-aging'].map(k =>
          <button key={k} className="row-action" onClick={() => act('CSV export', () => downloadAuthed(token, `/api/reports/export/${k}.csv`, `${k}.csv`))}><Download size={13} /> {k}</button>)}
        <button className="row-action" onClick={() => act('Checklist', async () => setChecklist(await req(`/api/accounting/periods/${month}/checklist`)))}>Close checklist ({month})</button>
        <span>Backup CSV:</span>
        {[['backup-contacts','Contacts'],['backup-products','Products & stock'],['backup-invoices','Invoices'],['credit-notes','Credit notes'],['backup-expenses','Expenses'],['backup-suppliers','Suppliers'],['backup-employees','Employees']].map(([k, label]) =>
          <button key={k} className="row-action" onClick={() => act('Backup CSV', () => downloadAuthed(token, `/api/reports/export/${k}.csv`, `${k}.csv`))}><Download size={13} /> {label}</button>)}
      </div>
      <p className="ops-msg" role="status" aria-live="polite">Full backup, fresh-start reset and restore live in Settings → “Backup, fresh-start reset &amp; restore” (owner only).{' '}
        {user?.role === 'owner' && onNavigate && <button className="row-action" onClick={() => onNavigate('Settings')}>Open backup &amp; restore</button>}</p>
      {checklist && checklist.items.map(i => <Row key={i.key} main={`${i.done ? '✓' : '○'} ${i.label}`} sub={`count ${i.count}`} />)}
      {(state.audit?.auditLog || []).slice(0, 8).map(a => <Row key={a.id} main={`${a.action} · ${a.entity_type}`} sub={`${a.user_name || 'System'} · ${a.details || ''} · ${a.created_at}`} />)}
    </Section>
    <Section title="Quality actions & maintenance history" sub="Corrective actions from failed checks and preventive-maintenance completions.">
      {(state.qualityActions?.actions || []).slice(0, 6).map(a => <Row key={a.id} main={a.action} sub={a.status}
        actions={a.status === 'open' && <button className="row-action" onClick={() => act('Resolve action', () => post(`/api/quality/actions/${a.id}/resolve`))}>Resolve</button>} />)}
      {(state.maintenanceHistory?.history || []).slice(0, 6).map(h => <Row key={h.id} main={`${h.equipment_name} serviced`} sub={`${h.completed_by_name || ''} · ${h.note || ''} · next ${h.next_due || '—'}`} />)}
      {!state.qualityActions?.actions?.length && !state.maintenanceHistory?.history?.length && <p className="bell-empty">No corrective actions or service history yet.</p>}
    </Section>
    <Section title="Delivery queue" sub="Queued means not sent yet — a message only leaves when its WhatsApp/email/SMS channel is connected. Sent means handed to the provider; delivery receipts are not tracked.">
      {(state.queue?.queue || []).slice(0, 8).map(q => <Row key={q.id} main={`${q.kind} · ${q.channel}`} sub={`${q.recipient || 'no recipient'} · ${q.status === 'pending_provider' ? 'queued — not sent yet' : q.status === 'sent' ? 'sent to provider' : q.status}`} />)}
      {!state.queue?.queue?.length && <p className="bell-empty">Queue is empty.</p>}
    </Section>
  </div>;
}
