import { useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, Package, ReceiptText, Trophy, Users } from 'lucide-react';

/**
 * Phase N — Overview graphs. Hand-rolled SVG (no chart library): animated
 * draw-in, hover tooltips, brand colours via CSS variables, empty states.
 * Data comes from one role-scoped endpoint; sections the role cannot view
 * arrive as null and simply do not render.
 */

const fmtDay = day => {
  const d = new Date(`${day}T00:00:00`);
  const lang = typeof document !== 'undefined' ? document.documentElement.lang : undefined;
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString(lang || undefined, { day: 'numeric', month: 'short' });
};

function useGraphs(req, days) {
  const [state, setState] = useState({ loading: true, data: null, error: '' });
  const cache = useRef({});
  useEffect(() => {
    let alive = true;
    if (cache.current[days]) {
      setState({ loading: false, data: cache.current[days], error: '' });
      return undefined;
    }
    setState({ loading: true, data: null, error: '' }); // never paint previous scope graphs while refetching
    // Phase O: KPI cards paint from the login bootstrap first; graphs fetch
    // on idle so they never compete with the first interactive paint.
    const idle = window.requestIdleCallback || (fn => setTimeout(fn, 500));
    const idleId = idle(() => { if (!alive) return;
    req(`/api/crm/overview/graphs?days=${days}`)
      .then(data => { cache.current[days] = data; if (alive) setState({ loading: false, data, error: '' }); })
      .catch(e => { if (alive) setState({ loading: false, data: null, error: e.message || 'Graphs could not load.' }); });
    }, { timeout: 2500 });
    return () => { alive = false; window.cancelIdleCallback?.(idleId); };
  }, [req, days]);
  return state;
}

function TrendChart({ trend, money, showExpenses }) {
  const [hover, setHover] = useState(-1);
  const W = 720, H = 240, PAD = { l: 14, r: 14, t: 14, b: 26 };
  const max = Math.max(1, ...trend.flatMap(r => [r.sales, r.collected, showExpenses ? r.expenses : 0]));
  const x = i => PAD.l + (trend.length <= 1 ? (W - PAD.l - PAD.r) / 2 : i / (trend.length - 1) * (W - PAD.l - PAD.r));
  const y = v => H - PAD.b - (v / max) * (H - PAD.t - PAD.b);
  const line = key => trend.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(r[key]).toFixed(1)}`).join(' ');
  const area = `${line('sales')} L${x(trend.length - 1).toFixed(1)},${H - PAD.b} L${x(0).toFixed(1)},${H - PAD.b} Z`;
  const ticks = [0, 0.5, 1].map(f => ({ v: max * f, yy: y(max * f) }));
  const labelIdx = trend.length <= 8
    ? trend.map((_, i) => i)
    : [0, Math.floor(trend.length / 3), Math.floor(2 * trend.length / 3), trend.length - 1];
  const onMove = e => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = (e.clientX - rect.left) / rect.width;
    const i = Math.round(ratio * (trend.length - 1));
    setHover(Math.max(0, Math.min(trend.length - 1, i)));
  };
  const active = hover >= 0 ? trend[hover] : null;
  return (
    <div className="graph-trend">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Sales and collections trend"
        onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(-1)} style={{touchAction:'pan-y'}}>
        <defs>
          <linearGradient id="graph-sales-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" className="graph-stop-a" />
            <stop offset="100%" className="graph-stop-b" />
          </linearGradient>
        </defs>
        {ticks.map(t => (
          <g key={t.v}>
            <line x1={PAD.l} x2={W - PAD.r} y1={t.yy} y2={t.yy} className="graph-grid" />
            <text x={PAD.l + 2} y={t.yy - 4} className="graph-axis">{money(t.v)}</text>
          </g>
        ))}
        <path d={area} fill="url(#graph-sales-fill)" className="graph-area" />
        <path d={line('sales')} className="graph-line graph-line-sales" pathLength="1" />
        <path d={line('collected')} className="graph-line graph-line-collected" pathLength="1" />
        {showExpenses && <path d={line('expenses')} className="graph-line graph-line-expenses" pathLength="1" />}
        {active && (
          <g>
            <line x1={x(hover)} x2={x(hover)} y1={PAD.t} y2={H - PAD.b} className="graph-hover-line" />
            <circle cx={x(hover)} cy={y(active.sales)} r="4.5" className="graph-dot graph-dot-sales" />
            <circle cx={x(hover)} cy={y(active.collected)} r="4.5" className="graph-dot graph-dot-collected" />
          </g>
        )}
        {labelIdx.map(i => (
          // Edge labels anchor inward so 90-day axis dates never clip.
          <text key={i} x={x(i)} y={H - 6}
            textAnchor={i === 0 ? 'start' : i === trend.length - 1 ? 'end' : 'middle'}
            className="graph-axis">{fmtDay(trend[i].day)}</text>
        ))}
      </svg>
      {active && (
        <div className="graph-tooltip" style={{ left: `clamp(84px, ${hover / Math.max(1, trend.length - 1) * 100}%, calc(100% - 84px))` }}>
          <b>{fmtDay(active.day)}</b>
          <span><i className="dot-sales" />Sales {money(active.sales)}</span>
          <span><i className="dot-collected" />Collected {money(active.collected)}</span>
          {showExpenses && <span><i className="dot-expenses" />Expenses {money(active.expenses)}</span>}
        </div>
      )}
    </div>
  );
}

function Donut({ parts, money }) {
  const total = parts.reduce((s, p) => s + p.count, 0);
  const R = 52, C = 2 * Math.PI * R;
  let offset = 0;
  const segments = parts.filter(p => p.count > 0).map(p => {
    const frac = total ? p.count / total : 0;
    const seg = { ...p, dash: `${Math.max(0, frac * C - 3)} ${C}`, offset: -offset * C };
    offset += frac;
    return seg;
  });
  return (
    <div className="graph-donut-wrap">
      <svg viewBox="0 0 140 140" className="graph-donut" role="img" aria-label="Invoice status">
        <circle cx="70" cy="70" r={R} className="graph-donut-track" />
        {segments.map(s => (
          <circle key={s.key} cx="70" cy="70" r={R} className={`graph-donut-seg seg-${s.key}`}
            strokeDasharray={s.dash} strokeDashoffset={s.offset} />
        ))}
        <text x="70" y="66" textAnchor="middle" className="graph-donut-total">{total}</text>
        <text x="70" y="84" textAnchor="middle" className="graph-donut-label">invoices</text>
      </svg>
      <ul className="graph-legend">
        {parts.map(p => (
          <li key={p.key}>
            <i className={`dot-${p.key}`} />
            <span>{p.label}</span>
            <b>{p.count}</b>
            {p.amount != null && <small>{money(p.amount)}</small>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function RankBars({ items, money, pendingKey }) {
  const max = Math.max(1, ...items.map(i => i.value));
  return (
    <div className="graph-rank">
      {items.map((item, i) => (
        <div className="graph-rank-row" key={`${item.name}-${i}`} style={{ '--rank-delay': `${i * 70}ms` }}>
          <span className="graph-rank-name" title={item.name}>{item.name}</span>
          <div className="graph-rank-track">
            <i style={{ width: `${Math.max(item.value ? 4 : 0, item.value / max * 100)}%` }} />
            {pendingKey && item.pending > 0 && (
              <em style={{ width: `${Math.min(100, item.pending / max * 100)}%` }} title={`Pending ${money(item.pending)}`} />
            )}
          </div>
          <b>{money(item.value)}</b>
          {item.note && <small>{item.note}</small>}
        </div>
      ))}
    </div>
  );
}

function GraphPanel({ overline, title, icon: Icon, children, wide, className }) {
  return (
    <section className={`panel graph-panel${wide ? ' graph-wide' : ''}${className ? ` ${className}` : ''}`}>
      <div className="panel-heading">
        <div>
          <div className="section-overline">{overline}</div>
          <h2>{title}</h2>
        </div>
        {Icon && <span className="graph-panel-icon"><Icon size={17} strokeWidth={1.9} /></span>}
      </div>
      {children}
    </section>
  );
}

const GraphEmpty = ({ text }) => <div className="graph-empty"><BarChart3 size={20} strokeWidth={1.7} /><p>{text}</p></div>;

export default function OverviewGraphs({ req, money, onOpen }) {
  const [days, setDays] = useState(30);
  const { loading, data, error } = useGraphs(req, days);
  const hasTrend = data?.trend?.some(r => r.sales || r.collected || r.expenses);
  const status = data?.invoiceStatus;
  const collectedVsPending = useMemo(() => {
    if (!data || !status) return null;
    const collected = data.totals.collected, pending = status.pendingTotal;
    const max = Math.max(1, collected, pending);
    return { collected, pending, collectedPct: collected / max * 100, pendingPct: pending / max * 100 };
  }, [data, status]);

  if (!loading && !data && error) {
    return <section className="panel graph-panel"><GraphEmpty text={`Graphs could not load — ${error}`} /></section>;
  }
  if (!loading && data && !data.trend.length && !status && !data.inventory) return null;

  return (
    <div className="graphs-section">
      <div className="graphs-head">
        <div>
          <div className="section-overline">PERFORMANCE</div>
          <h2>Your numbers, <em>at a glance.</em></h2>
        </div>
        <div className="graphs-period" role="tablist" aria-label="Graph period">
          {[7, 30, 90].map(d => (
            <button key={d} role="tab" aria-selected={days === d}
              className={days === d ? 'active' : ''} onClick={() => setDays(d)}>
              {d} days
            </button>
          ))}
        </div>
      </div>

      {loading && !data ? (
        <div className="graphs-grid"><div className="panel graph-panel graph-wide graph-skeleton" /><div className="panel graph-panel graph-skeleton" /><div className="panel graph-panel graph-skeleton" /></div>
      ) : data && (
        <div className="graphs-grid">
          <GraphPanel overline={`LAST ${days} DAYS`} title="Sales & collections" icon={BarChart3} wide className="graph-panel-trend">
            {hasTrend ? (
              <>
                <div className="graph-totals">
                  <span><i className="dot-sales" />Sales <b>{money(data.totals.sales)}</b></span>
                  <span><i className="dot-collected" />Collected <b>{money(data.totals.collected)}</b></span>
                  {data.canExpenses && <span><i className="dot-expenses" />Expenses <b>{money(data.totals.expenses)}</b></span>}
                </div>
                <TrendChart trend={data.trend} money={money} showExpenses={data.canExpenses} />
              </>
            ) : <GraphEmpty text="No sales in this period yet — your first invoice will start the line." />}
          </GraphPanel>

          {status && (
            <GraphPanel overline="BILLING HEALTH" title="Invoice status" icon={ReceiptText}>
              {status.paid + status.partial + status.unpaid > 0 ? (
                <Donut money={money} parts={[
                  { key: 'paid', label: 'Paid', count: status.paid, amount: status.paidInvoiceTotal ?? status.paidTotal },
                  // Pending amount belongs to the segment it is pending on:
                  // partial pending under Partially paid, unpaid pending
                  // under Unpaid (was: whole pending total under Unpaid).
                  { key: 'partial', label: 'Partially paid', count: status.partial, amount: status.partialPendingTotal },
                  { key: 'unpaid', label: 'Unpaid', count: status.unpaid, amount: status.unpaidPendingTotal },
                  { key: 'overdue', label: 'Overdue', count: status.overdue, amount: status.overdueTotal },
                ]} />
              ) : <GraphEmpty text="No invoices yet — billing health will appear here." />}
              {collectedVsPending && (collectedVsPending.collected || collectedVsPending.pending) ? (
                <div className="graph-compare">
                  <div><span>Collected ({days}d)</span><div className="graph-compare-track"><i className="is-collected" style={{ width: `${collectedVsPending.collectedPct}%` }} /></div><b>{money(collectedVsPending.collected)}</b></div>
                  <div><span>Still pending</span><div className="graph-compare-track"><i className="is-pending" style={{ width: `${collectedVsPending.pendingPct}%` }} /></div><b>{money(collectedVsPending.pending)}</b></div>
                </div>
              ) : null}
            </GraphPanel>
          )}

          {data.topProducts && (
            <GraphPanel overline={`LAST ${days} DAYS`} title="Top products" icon={Trophy}>
              {data.topProducts.length ? (
                <RankBars money={money} items={data.topProducts.map(p => ({
                  name: p.name, value: p.revenue, note: `${p.quantity} sold`,
                }))} />
              ) : <GraphEmpty text="Product sales will rank here once invoices carry items." />}
            </GraphPanel>
          )}

          {data.topCustomers && (
            <GraphPanel overline={`LAST ${days} DAYS`} title="Top customers" icon={Users}>
              {data.topCustomers.length ? (
                <>
                  <RankBars money={money} pendingKey items={data.topCustomers.map(c => ({
                    name: c.name, value: c.total, pending: c.pending,
                    note: c.pending > 0 ? `${money(c.pending)} pending` : 'settled',
                  }))} />
                  <p className="graph-footnote">Amber segment = still pending. Walk-in sales have no contact linked, so they do not appear in Contacts. <button className="small-link" onClick={() => onOpen?.('Invoices')}>Open invoices</button></p>
                </>
              ) : <GraphEmpty text="Customer billing will rank here after the first invoices." />}
            </GraphPanel>
          )}

          {data.inventory && (
            <GraphPanel overline="STOCK POSITION" title="Inventory" icon={Package}>
              <div className="graph-inventory">
                <div><small>Stock value (cost)</small><b>{money(data.inventory.value)}</b></div>
                <div><small>Units on hand</small><b>{data.inventory.units.toLocaleString()}</b></div>
                <div><small>Products</small><b>{data.inventory.products}</b></div>
                <div className={data.inventory.lowStock ? 'is-warn' : ''}>
                  <small>Low stock</small><b>{data.inventory.lowStock}</b>
                </div>
              </div>
              <button className="small-link" onClick={() => onOpen?.('Inventory')}>Open inventory</button>
            </GraphPanel>
          )}
        </div>
      )}
    </div>
  );
}
