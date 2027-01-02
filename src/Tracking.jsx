// Phase Q2: serial + batch/expiry tracking panel (Inventory screen).
// Expiry alerts (expired / 7 days / 30 days), stock-by-batch view in FEFO
// order, serial lookup (status, invoice, customer), and per-product
// tracking-mode changes. All data is tenant/branch scoped by the API.
import { useCallback, useEffect, useState } from 'react';

const fmtDate = s => (s ? String(s).slice(0, 10) : '—');
const bucketLabel = b => (b === 'expired' ? 'Expired' : b === 'within7' ? 'Expires ≤7 days' : b === 'within30' ? 'Expires ≤30 days' : 'OK');

export default function TrackingPanel({ req, products, canManage, onChanged }) {
  const [alerts, setAlerts] = useState(null);
  const [batches, setBatches] = useState([]);
  const [batchQuery, setBatchQuery] = useState('');
  const [serialQuery, setSerialQuery] = useState('');
  const [serialResult, setSerialResult] = useState(null);
  const [serialError, setSerialError] = useState('');
  const [modeProduct, setModeProduct] = useState('');
  const [modeValue, setModeValue] = useState('none');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [a, b] = await Promise.all([
        req('/api/inventory/expiry-alerts'),
        req(`/api/inventory/batches${batchQuery.trim() ? `?q=${encodeURIComponent(batchQuery.trim())}` : ''}`),
      ]);
      setAlerts(a);
      setBatches(b.batches || []);
    } catch (e) { setNote(e.message || 'Could not load tracking data.'); }
  }, [req, batchQuery]);
  useEffect(() => { load(); }, [load]);

  async function lookupSerial(e) {
    e.preventDefault();
    if (!serialQuery.trim()) return;
    setSerialError(''); setSerialResult(null);
    try {
      const d = await req(`/api/inventory/serials/lookup/${encodeURIComponent(serialQuery.trim())}`);
      setSerialResult(d.serial);
    } catch (err) { setSerialError(err.message || 'Serial not found.'); }
  }
  async function saveMode() {
    if (!modeProduct) return;
    setBusy(true); setNote('');
    try {
      const d = await req(`/api/inventory/products/${modeProduct}/tracking`, { method: 'PATCH', body: JSON.stringify({ trackingMode: modeValue }) });
      setNote(`${d.product.name} tracking is now “${d.product.tracking_mode}”.`);
      onChanged?.();
    } catch (e) { setNote(e.message || 'Could not change tracking mode.'); }
    finally { setBusy(false); }
  }
  const summary = alerts?.summary;
  const alertCount = summary ? summary.expired.batches + summary.within7.batches + summary.within30.batches : 0;

  return (
    <section className="panel list-panel tracking-panel">
      <div className="panel-heading">
        <div>
          <div className="section-overline">SERIAL &amp; BATCH TRACKING</div>
          <h2>Expiry alerts, batches &amp; serials</h2>
          <p>Batch stock sells FEFO (earliest expiry first). Expired batches are flagged here and blocked from sale unless turned off in Settings.</p>
        </div>
        {alertCount > 0 && <span className="status-pill negotiation">{alertCount} expiry alert{alertCount === 1 ? '' : 's'}</span>}
      </div>

      {summary && (
        <div className="tracking-badges" role="status" aria-label="Expiry summary">
          <span className={`tracking-badge ${summary.expired.batches ? 'is-alert' : 'is-ok'}`}><b>Expired</b><span>{summary.expired.batches} batch(es) · {summary.expired.quantity} units</span></span>
          <span className={`tracking-badge ${summary.within7.batches ? 'is-alert' : 'is-ok'}`}><b>Expires ≤7 days</b><span>{summary.within7.batches} batch(es) · {summary.within7.quantity} units</span></span>
          <span className="tracking-badge is-soon"><b>Expires ≤30 days</b><span>{summary.within30.batches} batch(es) · {summary.within30.quantity} units</span></span>
        </div>
      )}
      {alerts?.alerts?.length > 0 && (
        <div className="records-table">
          {alerts.alerts.map(a => (
            <div className="record-row" key={a.id}>
              <span className="record-main">
                <b>{a.product_name} · batch {a.batch_code}</b>
                <small>{a.warehouse_name} · expires {fmtDate(a.expiry_date)} · {a.quantity_remaining} {a.unit || 'each'} left</small>
              </span>
              <span className={`status-pill ${a.bucket === 'within30' ? 'proposal' : 'negotiation'}`}>{bucketLabel(a.bucket)}{a.daysLeft >= 0 ? ` (${a.daysLeft}d)` : ''}</span>
            </div>
          ))}
        </div>
      )}

      <div className="tracking-section">
      <div className="tracking-section-head">
        <div><div className="section-overline">STOCK BY BATCH</div><h3>Batches (FEFO order)</h3></div>
        <form className="tracking-search" onSubmit={e => { e.preventDefault(); load(); }}>
          <input value={batchQuery} onChange={e => setBatchQuery(e.target.value)} placeholder="Search batch or product" aria-label="Search batches" />
          <button className="row-action" type="submit">Search</button>
        </form>
      </div>
      {!alerts ? <div className="list-skeleton" aria-label="Loading batches"><i /><i /><i /></div> : batches.length ? (
        <div className="records-table">
          {batches.map(b => (
            <div className="record-row" key={b.id}>
              <span className="record-main">
                <b>{b.product_name} · batch {b.batch_code}</b>
                <small>{b.warehouse_name} · received {b.quantity_received} · expires {fmtDate(b.expiry_date)}</small>
              </span>
              <b className="record-value">{b.quantity_remaining} {b.unit}</b>
              <span className={`status-pill ${b.expiryStatus === 'ok' ? 'won' : b.expiryStatus === 'within30' ? 'proposal' : 'negotiation'}`}>{bucketLabel(b.expiryStatus)}</span>
            </div>
          ))}
        </div>
      ) : <p className="ops-empty">No batch-tracked stock yet. Set a product’s tracking to “Batch / expiry”, then receive stock with a batch code and expiry date.</p>}
      </div>

      <div className="tracking-section">
      <div className="tracking-section-head">
        <div><div className="section-overline">SERIAL LOOKUP</div><h3>Find a serial number</h3></div>
      </div>
      <form className="tracking-search" onSubmit={lookupSerial}>
        <input value={serialQuery} onChange={e => setSerialQuery(e.target.value)} placeholder="Serial number, e.g. SN-1001" aria-label="Serial number" />
        <button className="primary-action" type="submit">Look up serial</button>
      </form>
      {serialError && <p className="scan-error">{serialError}</p>}
      {serialResult && (
        <div className="scan-result tracking-serial-result">
          <b>{serialResult.serial_number} · {serialResult.product_name}</b>
          <span>
            Status: {serialResult.status === 'in_stock' ? `In stock (${serialResult.warehouse_name || 'warehouse'})`
              : serialResult.status === 'sold'
                ? `Sold${serialResult.invoice ? ` on ${serialResult.invoice.number}` : ''}${serialResult.customer ? ` to ${serialResult.customer.name}` : ''}${serialResult.sold_at ? ` · ${fmtDate(serialResult.sold_at)}` : ''}`
                : 'Removed from stock (adjustment)'}
          </span>
          {serialResult.history?.length > 0 && (
            <small>{serialResult.history.map(h => `${h.kind}${h.invoice_number ? ` ${h.invoice_number}` : ''} ${fmtDate(h.created_at)}`).join(' · ')}</small>
          )}
        </div>
      )}

      </div>

      {canManage && (
        <div className="tracking-section">
          <div className="tracking-section-head">
            <div><div className="section-overline">TRACKING MODE</div><h3>Change a product’s tracking</h3>
              <p>Only possible while the product has zero stock on hand, so units are never stranded without serials/batches.</p></div>
          </div>
          <div className="tracking-mode-row">
            <label className="tracking-field"><span>Product</span>
            <select value={modeProduct} aria-label="Product" onChange={e => {
              setModeProduct(e.target.value);
              const prod = (products || []).find(x => x.id === e.target.value);
              setModeValue(prod?.tracking_mode || 'none');
            }}>
              <option value="">Select product</option>
              {(products || []).map(prod => (
                <option key={prod.id} value={prod.id}>{prod.name} · {prod.tracking_mode || 'none'} · on hand {Number(prod.on_hand || 0)}</option>
              ))}
            </select></label>
            <label className="tracking-field"><span>Tracking mode</span>
            <select value={modeValue} aria-label="Tracking mode" onChange={e => setModeValue(e.target.value)}>
              <option value="none">No tracking</option>
              <option value="serial">Serial numbers</option>
              <option value="batch">Batch / expiry</option>
            </select></label>
            <button className="primary-action" disabled={busy || !modeProduct} onClick={saveMode}>Save tracking mode</button>
          </div>
        </div>
      )}
      {note && <p className="ops-msg" role="status" aria-live="polite">{note}</p>}
    </section>
  );
}
