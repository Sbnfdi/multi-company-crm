import { useEffect, useMemo, useState } from 'react';
import { Printer, X } from 'lucide-react';
import { encodeBarcode } from '../shared/barcode.js';

// Locally rendered barcode (SVG bars from the shared EAN-13/CODE128
// encoder — no library, crisp at any print size). Quiet zones are part
// of the viewBox so scanners can lock on.
export function BarcodeSvg({ code, className = '' }) {
  const encoded = useMemo(() => encodeBarcode(code), [code]);
  if (!encoded) return <div className={`barcode-missing ${className}`}>No barcode</div>;
  const quiet = 10;
  const width = encoded.bits.length + quiet * 2;
  const bars = [];
  let run = 0;
  for (let i = 0; i <= encoded.bits.length; i++) {
    if (encoded.bits[i] === '1') { run++; continue; }
    if (run) bars.push(<rect key={i} x={quiet + i - run} y="0" width={run} height="40" />);
    run = 0;
  }
  return (
    <svg className={`barcode-svg ${className}`} viewBox={`0 0 ${width} 40`} preserveAspectRatio="none"
      role="img" aria-label={`${encoded.format} barcode ${encoded.text}`}>
      <rect x="0" y="0" width={width} height="40" fill="#fff" />
      <g fill="#111">{bars}</g>
    </svg>
  );
}

export const LABEL_SIZES = [
  { id: '38x25', label: '38 × 25 mm (thermal roll)', widthMm: 38, heightMm: 25, page: '38mm 25mm', margin: '0', perPage: 1 },
  { id: '50x30', label: '50 × 30 mm (thermal roll)', widthMm: 50, heightMm: 30, page: '50mm 30mm', margin: '0', perPage: 1 },
  { id: 'a4', label: 'A4 sheet grid (3 × 8 labels)', widthMm: 63.5, heightMm: 33.9, page: 'A4', margin: '8mm 7mm', perPage: 24 },
];

// Label print modal: choose size + copies per product, preview the exact
// sheet, then print. Print CSS (styles.css, body.label-print-open) hides
// the app and prints only .label-sheet at exact millimetre sizes; the
// @page rule is injected per selected size.
export function BarcodeLabelModal({ products, companyName, money, onClose }) {
  const [sizeId, setSizeId] = useState('50x30');
  const [copies, setCopies] = useState(() => Object.fromEntries(products.map(p => [p.id, 1])));
  const size = LABEL_SIZES.find(s => s.id === sizeId) || LABEL_SIZES[1];

  useEffect(() => {
    document.body.classList.add('label-print-open');
    return () => document.body.classList.remove('label-print-open');
  }, []);

  const labels = useMemo(() => products.flatMap(p =>
    Array.from({ length: Math.min(500, Math.max(0, Math.floor(Number(copies[p.id]) || 0))) },
      (_, i) => ({ product: p, key: `${p.id}-${i}` }))), [products, copies]);
  const total = labels.length;

  function print() {
    const style = document.createElement('style');
    style.id = 'label-page-rule';
    style.textContent = `@page{size:${size.page};margin:${size.margin}}`;
    document.head.appendChild(style);
    const cleanup = () => { style.remove(); window.removeEventListener('afterprint', cleanup); };
    window.addEventListener('afterprint', cleanup);
    window.print();
    setTimeout(cleanup, 1000);
  }

  return (
    <div className="modal-scrim label-scrim" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="work-modal label-modal" role="dialog" aria-modal="true" aria-label="Print barcode labels" onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
        <div className="modal-heading">
          <div><span className="section-overline">BARCODE LABELS</span><h2>Print labels</h2></div>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        <div className="label-controls">
          <label className="work-field"><span>Label size</span>
            <select value={sizeId} onChange={e => setSizeId(e.target.value)}>
              {LABEL_SIZES.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select></label>
          <label className="work-field"><span>Copies for all</span>
            <input type="number" min="1" max="500" defaultValue="1"
              onChange={e => {
                const n = Math.min(500, Math.max(1, Math.floor(Number(e.target.value) || 1)));
                setCopies(Object.fromEntries(products.map(p => [p.id, n])));
              }} /></label>
        </div>
        <div className="label-copies">
          {products.map(p => (
            <div className="label-copy-row" key={p.id}>
              <span className="record-main"><b>{p.name}</b><small>{p.barcode || p.sku || 'No code'} · {money(p.sale_price)}</small></span>
              <label>Copies
                <input type="number" min="0" max="500" value={copies[p.id] ?? 1}
                  onChange={e => setCopies(prev => ({ ...prev, [p.id]: e.target.value }))} />
              </label>
            </div>
          ))}
        </div>
        <p className="modal-note">
          {total} label{total === 1 ? '' : 's'} at {size.widthMm} × {size.heightMm} mm
          {size.id === 'a4' ? ` — ${Math.ceil(total / size.perPage) || 0} A4 sheet(s), 24 labels each.` : ' — one label per page on the thermal roll.'}
          {' '}In the print dialog choose the label printer, scale 100% / Actual size, margins None.
        </p>
        <div className="label-preview" aria-label="Label preview">
          <div className={`label-sheet label-sheet-${size.id}`}>
            {labels.slice(0, 48).map(({ product: p, key }) => (
              <div className="barcode-label" key={key}
                style={{ width: `${size.widthMm}mm`, height: `${size.heightMm}mm` }}>
                <div className="barcode-label-company">{companyName}</div>
                <div className="barcode-label-name">{p.name}</div>
                <BarcodeSvg code={p.barcode || p.sku} />
                <div className="barcode-label-code">{p.barcode || p.sku}</div>
                <div className="barcode-label-price">{money(p.sale_price)}</div>
              </div>
            ))}
            {total > 48 && <p className="modal-note">Preview shows the first 48 of {total} labels — all {total} will print.</p>}
            {!total && <p className="modal-note">Set copies above zero to preview labels.</p>}
          </div>
        </div>
        {/* Print-only full sheet: every label, exact mm, no preview cap. */}
        <div className={`label-sheet label-sheet-print label-sheet-${size.id}`} aria-hidden="true">
          {labels.map(({ product: p, key }) => (
            <div className="barcode-label" key={key}
              style={{ width: `${size.widthMm}mm`, height: `${size.heightMm}mm` }}>
              <div className="barcode-label-company">{companyName}</div>
              <div className="barcode-label-name">{p.name}</div>
              <BarcodeSvg code={p.barcode || p.sku} />
              <div className="barcode-label-code">{p.barcode || p.sku}</div>
              <div className="barcode-label-price">{money(p.sale_price)}</div>
            </div>
          ))}
        </div>
        <div className="modal-actions">
          <button type="button" className="quiet-action" onClick={onClose}>Cancel</button>
          <button type="button" className="primary-action" disabled={!total} onClick={print}>
            <Printer size={15} /> Print {total || ''} label{total === 1 ? '' : 's'}
          </button>
        </div>
      </div>
    </div>
  );
}
