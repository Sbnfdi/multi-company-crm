import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { confirmDialog } from './ConfirmDialog.jsx';
import { applyLanguage } from './i18n.js';

// Phase K: storefronts manager + public storefront website.
// Every company adds its own storefront with its own separate link
// (/store/<slug>); multiple storefronts per company are allowed.

const label = v => String(v || '').replaceAll('_', ' ');
const slugify = v => String(v || '').toLowerCase().normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '');
const moneyFmt = (centsValue, code) => { try {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: code || 'SAR' }).format((Number(centsValue) || 0) / 100);
} catch { return `${code || ''} ${((Number(centsValue) || 0) / 100).toFixed(2)}`; } };
const waLink = (number, text) => `https://wa.me/${String(number || '').replace(/[^0-9]/g, '')}${text ? `?text=${encodeURIComponent(text)}` : ''}`;

function Section({ title, sub, children }) {
  return <section className="panel ops-panel"><div className="panel-heading"><div><h2>{title}</h2><p>{sub}</p></div></div>{children}</section>;
}
const Row = ({ main, sub, value, actions }) => <div className="record-row"><span className="record-main"><b>{main}</b><small>{sub}</small></span>
  {value !== undefined && <b className="record-value">{value}</b>}{actions}</div>;

const blankDraft = suggestedSlug => ({
  name: '', slug: suggestedSlug || '', branchId: '', enabled: true, isPrimary: false,
  sectorLabel: '', headline: '', subcopy: '', audience: '', logoDataUrl: null,
  primaryColor: '', accentColor: '', contactWhatsapp: '', contactEmail: '', contactPhone: '',
  contactAddress: '', language: '', productMode: 'all', showPrices: true, showStock: true,
  sections: null, products: [],
});
function draftFrom(sf) {
  return { ...sf, branchId: sf.branchId || '', language: sf.language || '',
    primaryColor: sf.primaryColor || '', accentColor: sf.accentColor || '',
    sections: JSON.parse(JSON.stringify(sf.sections || {})),
    products: (sf.products || []).map(p => ({ ...p })) };
}

/* ---------------- Manager ---------------- */
export function StorefrontManager({ req, data, money, refresh, t = x => x, user = {} }) {
  const [msg, setMsg] = useState(''), [stores, setStores] = useState([]), [loaded, setLoaded] = useState(false), [canManage, setCanManage] = useState(['owner', 'admin'].includes(user.role)),
    [suggestedSlug, setSuggestedSlug] = useState(''), [portalEnabled, setPortalEnabled] = useState(true),
    [orders, setOrders] = useState([]), [links, setLinks] = useState([]), [branches, setBranches] = useState([]),
    [draft, setDraft] = useState(null), [slugCheck, setSlugCheck] = useState(null), [qr, setQr] = useState(null),
    [contactId, setContactId] = useState(''), [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const [s, o, l, b] = await Promise.all([
      req('/api/storefronts').catch(e => ({ _error: e.message })), req('/api/storefront/orders').catch(() => ({})),
      req('/api/portal/links').catch(() => ({})), req('/api/branches').catch(() => ({}))]);
    if (s._error) setMsg(`Could not load storefronts: ${s._error} Pull to retry or reopen this screen.`);
    setStores(s.storefronts || []);
    // Owner/admin can always manage; never let a failed load hide the button.
    setCanManage(s.canManage !== undefined ? !!s.canManage : ['owner', 'admin'].includes(user.role));
    setSuggestedSlug(s.suggestedSlug || ''); setPortalEnabled(s.portalEnabled !== false);
    setOrders(o.orders || []); setLinks(l.links || []); setBranches(b.branches || []); setLoaded(true);
  }, [req, user.role]);
  useEffect(() => { load(); }, [load]);
  const set = (k, v) => setDraft(d => ({ ...d, [k]: v }));
  const setSection = (k, v) => setDraft(d => ({ ...d, sections: { ...(d.sections || {}), [k]: v } }));
  const setPoint = (key, i, field, v) => setDraft(d => {
    const arr = [...((d.sections || {})[key] || [])];
    while (arr.length <= i) arr.push({ title: '', text: '' });
    arr[i] = { ...arr[i], [field]: v };
    return { ...d, sections: { ...(d.sections || {}), [key]: arr } };
  });
  // Live link availability while typing (debounced).
  useEffect(() => {
    if (!draft?.slug) { setSlugCheck(null); return; }
    const id = setTimeout(() => {
      req(`/api/storefronts/slug-check?slug=${encodeURIComponent(draft.slug)}${draft.id ? `&excludeId=${draft.id}` : ''}`)
        .then(setSlugCheck).catch(() => setSlugCheck(null));
    }, 350);
    return () => clearTimeout(id);
  }, [draft?.slug, draft?.id, req]);

  async function act(labelText, fn) {
    setBusy(true);
    try { const r = await fn(); setMsg(typeof r === 'string' ? r : `${labelText}: done`); await load(); refresh?.(); return r; }
    catch (e) { setMsg(`${labelText}: ${e?.message || 'failed'}`); }
    finally { setBusy(false); }
  }
  const post = (path, body = {}) => req(path, { method: 'POST', body: JSON.stringify(body) });
  const put = (path, body = {}) => req(path, { method: 'PUT', body: JSON.stringify(body) });
  const patch = (path, body = {}) => req(path, { method: 'PATCH', body: JSON.stringify(body) });

  async function saveDraft() {
    const body = { ...draft, branchId: draft.branchId || null, language: draft.language || null,
      primaryColor: draft.primaryColor || null, accentColor: draft.accentColor || null,
      slug: slugify(draft.slug) || undefined };
    delete body.id; delete body.url; delete body.stats; delete body.branchName;
    delete body.createdAt; delete body.updatedAt; delete body.companyId;
    if (!body.sections) delete body.sections;
    await act(draft.id ? 'Save storefront' : 'Add storefront', async () => {
      const r = draft.id ? await put(`/api/storefronts/${draft.id}`, body) : await post('/api/storefronts', body);
      setDraft(null);
      return `Storefront saved — public link: ${window.location.origin}${r.storefront.url}`;
    });
  }
  function onLogo(file) {
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 512 * 1024) {
      setMsg('Logo must be a PNG, JPEG or WebP image up to 512 KB.'); return;
    }
    const reader = new FileReader();
    reader.onload = () => set('logoDataUrl', reader.result);
    reader.readAsDataURL(file);
  }
  const productMap = useMemo(() => Object.fromEntries((draft?.products || []).map(p => [p.productId, p])), [draft]);
  function toggleProduct(product, on) {
    setDraft(d => ({ ...d, products: on
      ? [...(d.products || []), { productId: product.id, featured: false, sortOrder: (d.products || []).length }]
      : (d.products || []).filter(p => p.productId !== product.id) }));
  }
  function patchProduct(productId, patchValues) {
    setDraft(d => ({ ...d, products: (d.products || []).map(p => p.productId === productId ? { ...p, ...patchValues } : p) }));
  }

  return <div className="ops-grid sf-manager">
    {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
    <Section title={t('Storefronts')} sub="Each storefront is your company's public website with its own separate link. Add one for the main company, and more for branches or campaigns. Order requests become leads in this workspace; with Moyasar/Stripe keys in Settings → Online payments, customers can also pay online at checkout.">
      {loaded && !canManage && <p className="ops-empty">You can view storefronts and order requests. Only the owner or an admin can add or edit a storefront.</p>}
      {!loaded && <div className="list-skeleton" aria-label="Loading storefronts"><i /><i /></div>}
      {canManage && !draft && <div className="ops-form">
        <button className="primary-action" onClick={() => setDraft(blankDraft(suggestedSlug))}>Add storefront</button>
        <label><input type="checkbox" checked={portalEnabled} onChange={e => act('Customer portal',
          () => put('/api/storefront/settings', { portalEnabled: e.target.checked }).then(() => 'Customer portal setting saved.'))} /> Customer portal on</label>
      </div>}
      {stores.map(sf => {
        const url = `${window.location.origin}${sf.url}`;
        return <div className="sf-card" key={sf.id}>
          <div className="sf-card-main">
            {sf.logoDataUrl && <img src={sf.logoDataUrl} alt="" className="sf-card-logo" />}
            <span className="record-main">
              <b>{sf.name} {sf.isPrimary && <span className="status-pill">Main</span>} {!sf.enabled && <span className="status-pill">Off</span>}</b>
              <small><a href={sf.enabled ? sf.url : undefined} target="_blank" rel="noreferrer">{url}</a>
                {sf.branchName ? ` · ${sf.branchName}` : ''} · {sf.stats.visits} visits · {sf.stats.orders} order requests</small>
            </span>
          </div>
          <div className="sf-card-actions">
            <button className="row-action" onClick={async () => {
              try { await navigator.clipboard.writeText(url); setMsg(`Link copied: ${url}`); }
              catch { setMsg(`Storefront link: ${url}`); } }}>Copy link</button>
            <a className="row-action" href={`${sf.url}?preview=1`} target="_blank" rel="noreferrer">Open</a>
            <button className="row-action" onClick={() => act('QR code', async () => {
              const r = await req(`/api/storefronts/${sf.id}/qr`); setQr({ ...r, name: sf.name }); return 'QR code ready below.';
            })}>QR code</button>
            <a className="row-action" href={`https://wa.me/?text=${encodeURIComponent(`Visit our storefront: ${url}`)}`}
              target="_blank" rel="noreferrer">Share on WhatsApp</a>
            {canManage && <>
              <button className="row-action" onClick={() => setDraft(draftFrom(sf))}>Edit website</button>
              {!sf.isPrimary && <button className="row-action" disabled={busy} onClick={() => act('Set main storefront',
                () => post(`/api/storefronts/${sf.id}/primary`).then(() => `${sf.name} is now the main storefront.`))}>Make main</button>}
              <button className="row-action" disabled={busy} onClick={() => act(sf.enabled ? 'Turn off' : 'Turn on',
                () => put(`/api/storefronts/${sf.id}`, { enabled: !sf.enabled }).then(() => sf.enabled ? 'Storefront turned off — its link now shows “not found”.' : 'Storefront is live.'))}>
                {sf.enabled ? 'Turn off' : 'Turn on'}</button>
              <button className="row-action danger" disabled={busy} onClick={async () => {
                if (await confirmDialog({ title: `Delete "${sf.name}" storefront?`, message: `Its link ${url} will stop working. Order requests already received stay in the CRM.`, confirmLabel: 'Delete', danger: true }))
                  act('Delete storefront', () => req(`/api/storefronts/${sf.id}`, { method: 'DELETE' }).then(() => 'Storefront deleted.'));
              }}>Delete</button>
            </>}
          </div>
        </div>;
      })}
      {loaded && !stores.length && !draft && <p className="ops-empty">No storefront yet. {canManage ? 'Add your first storefront to get a public link for this company.' : 'Ask an admin to add one.'}</p>}
      {qr && <div className="sf-qr">
        <img src={qr.qrDataUrl} alt={`QR code for ${qr.name}`} width="180" height="180" />
        <span><b>{qr.name}</b><small>{qr.url}</small>
          <a className="row-action" href={qr.qrDataUrl} download="storefront-qr.png">Download QR</a>
          <button className="row-action" onClick={() => setQr(null)}>Close</button></span>
      </div>}
    </Section>

    {draft && canManage && <Section title={draft.id ? `Edit storefront — ${draft.name || ''}` : 'Add storefront'}
      sub="Name it, choose its separate link, then shape the website sections. Anything left blank uses your company branding and sensible defaults.">
      <div className="sf-editor">
        <label>Storefront name<input placeholder="e.g. Sarah Food — Wholesale" value={draft.name}
          onChange={e => { set('name', e.target.value); if (!draft.id) set('slug', slugify(e.target.value)); }} /></label>
        <label>Separate public link
          <span className="sf-slug-row"><span>{window.location.origin}/store/</span>
            <input placeholder="company-name" value={draft.slug} onChange={e => set('slug', slugify(e.target.value))} /></span>
          {slugCheck && <small className={slugCheck.available ? 'sf-ok' : 'sf-bad'}>
            {slugCheck.available ? '✓ This link is available.' : `✗ ${slugCheck.reason} Suggestion: ${slugCheck.suggestion}`}
            {draft.id && ' Renaming keeps the old link working as a redirect.'}</small>}
        </label>
        <div className="sf-two">
          <label>Branch (optional)<select value={draft.branchId} onChange={e => set('branchId', e.target.value)}>
            <option value="">Whole company</option>{branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
          <label>Language<select value={draft.language} onChange={e => set('language', e.target.value)}>
            <option value="">Company language</option><option value="en">English</option>
            <option value="ur">Urdu (RTL)</option><option value="ar">Arabic (RTL)</option></select></label>
        </div>
        <div className="sf-checks">
          <label><input type="checkbox" checked={!!draft.enabled} onChange={e => set('enabled', e.target.checked)} /> Storefront on (link live)</label>
          <label><input type="checkbox" checked={!!draft.isPrimary} onChange={e => set('isPrimary', e.target.checked)} /> Main storefront</label>
          <label><input type="checkbox" checked={draft.showPrices !== false} onChange={e => set('showPrices', e.target.checked)} /> Show prices</label>
          <label><input type="checkbox" checked={draft.showStock !== false} onChange={e => set('showStock', e.target.checked)} /> Show stock</label>
        </div>

        <h3>Hero</h3>
        <label>Sector label<input placeholder="e.g. Wholesale food supply" value={draft.sectorLabel} onChange={e => set('sectorLabel', e.target.value)} /></label>
        <label>Headline<input placeholder="What you supply, for whom" value={draft.headline} onChange={e => set('headline', e.target.value)} /></label>
        <label>Sub-copy<textarea rows="2" value={draft.subcopy} onChange={e => set('subcopy', e.target.value)} /></label>
        <label>Audience (separate with ·)<input placeholder="Retailers · Restaurants · Businesses" value={draft.audience} onChange={e => set('audience', e.target.value)} /></label>

        <h3>Branding & contact</h3>
        <div className="sf-two">
          <label>Logo override (PNG/JPEG/WebP ≤512 KB)<input type="file" accept="image/png,image/jpeg,image/webp"
            onChange={e => onLogo(e.target.files?.[0])} /></label>
          <span className="sf-colors">
            <label>Primary<input type="color" value={draft.primaryColor || '#405c3d'} onChange={e => set('primaryColor', e.target.value)} /></label>
            <label>Accent<input type="color" value={draft.accentColor || '#c5dda9'} onChange={e => set('accentColor', e.target.value)} /></label>
          </span>
        </div>
        {draft.logoDataUrl && <p className="ops-empty"><img src={draft.logoDataUrl} alt="" className="sf-card-logo" />
          <button className="row-action" onClick={() => set('logoDataUrl', null)}>Use company logo instead</button></p>}
        <div className="sf-two">
          <label>WhatsApp number<input placeholder="+966…" value={draft.contactWhatsapp} onChange={e => set('contactWhatsapp', e.target.value)} /></label>
          <label>Phone<input value={draft.contactPhone} onChange={e => set('contactPhone', e.target.value)} /></label>
          <label>Email<input value={draft.contactEmail} onChange={e => set('contactEmail', e.target.value)} /></label>
          <label>Address<input value={draft.contactAddress} onChange={e => set('contactAddress', e.target.value)} /></label>
        </div>

        {draft.sections && <>
          <h3>Website sections</h3>
          <label>Trust points (one per line)<textarea rows="3"
            value={(draft.sections.trustPoints || []).join('\n')}
            onChange={e => setSection('trustPoints', e.target.value.split('\n').map(x => x.trim()).filter(Boolean).slice(0, 6))} /></label>
          <div className="sf-two">
            <label>Reach title<input value={draft.sections.reachTitle || ''} onChange={e => setSection('reachTitle', e.target.value)} /></label>
            <label>Why-us title<input value={draft.sections.whyTitle || ''} onChange={e => setSection('whyTitle', e.target.value)} /></label>
          </div>
          <label>Reach text<textarea rows="2" value={draft.sections.reachText || ''} onChange={e => setSection('reachText', e.target.value)} /></label>
          {[0, 1, 2, 3].map(i => <div className="sf-two" key={`why-${i}`}>
            <label>{`Why point ${i + 1} title`}<input value={draft.sections.whyPoints?.[i]?.title || ''}
              onChange={e => setPoint('whyPoints', i, 'title', e.target.value)} /></label>
            <label>{`Why point ${i + 1} text`}<input value={draft.sections.whyPoints?.[i]?.text || ''}
              onChange={e => setPoint('whyPoints', i, 'text', e.target.value)} /></label>
          </div>)}
          <div className="sf-two">
            <label>Offers title<input value={draft.sections.offersTitle || ''} onChange={e => setSection('offersTitle', e.target.value)} /></label>
            <label>Steps title<input value={draft.sections.stepsTitle || ''} onChange={e => setSection('stepsTitle', e.target.value)} /></label>
          </div>
          <label>Offers text<textarea rows="2" value={draft.sections.offersText || ''} onChange={e => setSection('offersText', e.target.value)} /></label>
          {[0, 1, 2, 3].map(i => <div className="sf-two" key={`step-${i}`}>
            <label>{`Step ${i + 1} title`}<input value={draft.sections.steps?.[i]?.title || ''}
              onChange={e => setPoint('steps', i, 'title', e.target.value)} /></label>
            <label>{`Step ${i + 1} text`}<input value={draft.sections.steps?.[i]?.text || ''}
              onChange={e => setPoint('steps', i, 'text', e.target.value)} /></label>
          </div>)}
          <label>Partners / clients (one per line)<textarea rows="3"
            value={(draft.sections.partners || []).join('\n')}
            onChange={e => setSection('partners', e.target.value.split('\n').map(x => x.trim()).filter(Boolean).slice(0, 24))} /></label>
          <label>About title<input value={draft.sections.aboutTitle || ''} onChange={e => setSection('aboutTitle', e.target.value)} /></label>
          <label>About text<textarea rows="3" value={draft.sections.aboutText || ''} onChange={e => setSection('aboutText', e.target.value)} /></label>
        </>}

        <h3>Products on this storefront</h3>
        <div className="sf-checks">
          <label><input type="radio" name="sf-mode" checked={draft.productMode === 'all'}
            onChange={() => set('productMode', 'all')} /> All products</label>
          <label><input type="radio" name="sf-mode" checked={draft.productMode === 'selected'}
            onChange={() => set('productMode', 'selected')} /> Only selected products</label>
        </div>
        <div className="sf-products">
          {(data.products || []).map(p => {
            const sel = productMap[p.id];
            return <div className="sf-product-row" key={p.id}>
              <label><input type="checkbox" disabled={draft.productMode === 'all'} checked={!!sel}
                onChange={e => toggleProduct(p, e.target.checked)} /> {p.name}
                <small>{[p.category, p.pack_size].filter(Boolean).join(' · ')}</small></label>
              {sel && <>
                <label><input type="checkbox" checked={!!sel.featured}
                  onChange={e => patchProduct(p.id, { featured: e.target.checked })} /> Featured offer</label>
                <label>Order <input type="number" min="0" value={sel.sortOrder}
                  onChange={e => patchProduct(p.id, { sortOrder: Number(e.target.value) || 0 })} /></label>
              </>}
            </div>;
          })}
          {!(data.products || []).length && <p className="ops-empty">No products yet — add products in Inventory first (pack size and specification can be set there).</p>}
          {draft.productMode === 'all' && <p className="ops-empty">All active products show. Switch to “Only selected” to choose products, featured offers and order.</p>}
        </div>

        <div className="ops-form">
          <button className="primary-action" disabled={busy || !draft.name || (slugCheck && !slugCheck.available)} onClick={saveDraft}>
            {draft.id ? 'Save storefront' : 'Add storefront'}</button>
          {draft.id && draft.enabled && <a className="row-action" href={`/store/${draft.slug}?preview=1`} target="_blank" rel="noreferrer">Preview website</a>}
          <button className="row-action" onClick={() => setDraft(null)}>Cancel</button>
        </div>
      </div>
    </Section>}

    <Section title="Order requests" sub="Requests from every storefront link of this company. Confirm availability and pricing with the customer.">
      {orders.map(o => <Row key={o.id} main={`${o.customer_name} · ${label(o.status)}${o.storefront_name ? ` · via ${o.storefront_name}` : ''}${o.payment_status ? ` · online payment ${o.payment_status}` : ''}`}
        sub={`${o.items.map(i => `${i.name}${i.packSize ? ` (${i.packSize})` : ''} × ${i.quantity}`).join(', ')} · ${[o.phone, o.email, o.city].filter(Boolean).join(' · ')}${o.note ? ` · ${o.note}` : ''}`}
        value={money(o.total)}
        actions={o.status === 'new' && <span>
          <button className="row-action" onClick={() => act('Confirm order', () => patch(`/api/storefront/orders/${o.id}`, { status: 'confirmed' }).then(() => 'Order confirmed.'))}>Confirm</button>
          <button className="row-action" onClick={() => act('Cancel order', () => patch(`/api/storefront/orders/${o.id}`, { status: 'cancelled' }).then(() => 'Order cancelled.'))}>Cancel</button>
        </span>} />)}
      {loaded && !orders.length && <p className="ops-empty">No storefront order requests yet.</p>}
    </Section>

    <Section title={t('Customer portal')} sub="Secure magic links: each customer sees only their own invoices, quotes, bookings and tickets.">
      <div className="ops-form">
        <select value={contactId} onChange={e => setContactId(e.target.value)}>
          <option value="">Choose customer…</option>{(data.contacts || []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        <button className="primary-action" onClick={() => act('Create portal link', async () => {
          const r = await post('/api/portal/links', { contactId });
          const url = window.location.origin + r.portalUrl;
          try { await navigator.clipboard.writeText(url); return 'Portal link copied — share it with the customer.'; }
          catch { return `Portal link: ${url}`; }
        })}>Create portal link</button>
      </div>
      {links.map(l => <Row key={l.id} main={l.contact_name}
        sub={`Expires ${String(l.expires_at).slice(0, 10)}${l.revoked_at ? ' · revoked' : ''}${l.last_used_at ? ` · last used ${String(l.last_used_at).slice(0, 10)}` : ''}`}
        actions={!l.revoked_at && <button className="row-action" onClick={() => act('Revoke link', () => post(`/api/portal/links/${l.id}/revoke`).then(() => 'Portal link revoked.'))}>Revoke</button>} />)}
    </Section>
  </div>;
}

/* ---------------- Public storefront website ---------------- */
const publicFetch = async (path, options = {}) => {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Something went wrong.');
  return d;
};

export function StorefrontPublic({ slug }) {
  const [store, setStore] = useState(null), [products, setProducts] = useState([]),
    [cart, setCart] = useState({}), [form, setForm] = useState({}), [msg, setMsg] = useState(''),
    [error, setError] = useState(''), [query, setQuery] = useState(''), [category, setCategory] = useState(''),
    [busy, setBusy] = useState(false), [favOnly, setFavOnly] = useState(false),
    // Liquid Heart favourites (2026-12-30): remembered on this device per store.
    [favorites, setFavorites] = useState(() => {
      try { return new Set(JSON.parse(localStorage.getItem(`sf-favorites-${slug}`) || '[]')); }
      catch { return new Set(); }
    });
  const toggleFavorite = id => setFavorites(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    try { localStorage.setItem(`sf-favorites-${slug}`, JSON.stringify([...next])); } catch { /* private mode */ }
    return next;
  });
  const preview = new URLSearchParams(window.location.search).get('preview') === '1';
  useEffect(() => {
    publicFetch(`/api/store/${encodeURIComponent(slug)}${preview ? '?preview=1' : ''}`)
      .then(d => {
        setStore(d.store); setProducts(d.products || []);
        applyLanguage(d.store.language || 'en');
        document.title = `${d.store.name} — ${d.store.headline || 'Storefront'}`;
        if (d.store.redirectedFrom && d.store.canonicalSlug)
          window.history.replaceState({}, '', `/store/${d.store.canonicalSlug}${preview ? '?preview=1' : ''}`);
      }).catch(e => setError(e.message));
  }, [slug, preview]);
  if (error) return <main className="public-shell sf-public"><div className="sf-404">
    <h1>Store not found</h1><p>This storefront link is not available. Please check the link, or contact the company directly.</p></div></main>;
  if (!store) return <main className="public-shell sf-public"><p>Loading storefront…</p></main>;

  const s = store.sections || {};
  const items = Object.entries(cart).filter(([, q]) => q > 0);
  const total = items.reduce((n, [id, q]) => n + (products.find(p => p.id === id)?.sale_price || 0) * q, 0);
  const featured = products.filter(p => p.featured);
  const offers = featured.length ? featured : products.slice(0, 4);
  const visible = products.filter(p => (!favOnly || favorites.has(p.id)) && (!category || p.category === category)
    && (!query || `${p.name} ${p.category} ${p.packSize} ${p.specification} ${p.sku || ''}`.toLowerCase().includes(query.toLowerCase())));
  const setQty = (id, q) => setCart(c => ({ ...c, [id]: Math.max(0, Math.min(10000, Number(q) || 0)) }));
  const payOnline = store.onlinePayments?.available && form.paymentMethod === 'online';
  async function order() {
    setBusy(true);
    try {
      const r = await publicFetch(`/api/store/${encodeURIComponent(store.canonicalSlug || slug)}/order`, {
        method: 'POST', body: JSON.stringify({ name: form.name, email: form.email, phone: form.phone,
          whatsapp: form.whatsapp || form.phone, city: form.city, address: form.address, note: form.note,
          website: form.website || '', paymentMethod: payOnline ? 'online' : 'request',
          items: items.map(([productId, quantity]) => ({ productId, quantity })) }) });
      if (r.payment?.checkoutUrl) { window.location.href = r.payment.checkoutUrl; return; }
      setMsg(r.message); setCart({});
    } catch (e) { setMsg(e.message); }
    finally { setBusy(false); }
  }
  const productCard = p => <article key={p.id} className="store-card sf-product">
    <button type="button" className={`liquid-heart${favorites.has(p.id) ? ' is-fav' : ''}`}
      aria-pressed={favorites.has(p.id)}
      aria-label={favorites.has(p.id) ? `Remove ${p.name} from favourites` : `Save ${p.name} as favourite`}
      title={favorites.has(p.id) ? 'Saved as favourite' : 'Save as favourite'}
      onClick={() => toggleFavorite(p.id)}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <defs>
          <clipPath id={`heart-clip-${p.id}`}>
            <path d="M12 20.7C6.4 16.9 3 13.6 3 9.9 3 7.2 5 5 7.6 5c1.7 0 3.3.9 4.4 2.4C13.1 5.9 14.7 5 16.4 5 19 5 21 7.2 21 9.9c0 3.7-3.4 7-9 10.8z" />
          </clipPath>
        </defs>
        <g clipPath={`url(#heart-clip-${p.id})`}>
          <path className="heart-liquid" d="M0 9c2-1.6 4-1.6 6 0s4 1.6 6 0 4-1.6 6 0 4 1.6 6 0v15H0z" />
        </g>
        <path className="heart-outline" d="M12 20.7C6.4 16.9 3 13.6 3 9.9 3 7.2 5 5 7.6 5c1.7 0 3.3.9 4.4 2.4C13.1 5.9 14.7 5 16.4 5 19 5 21 7.2 21 9.9c0 3.7-3.4 7-9 10.8z" />
      </svg>
    </button>
    {p.featured && <span className="sf-badge">Featured offer</span>}
    <b>{p.name}</b>
    <small>{[p.category, p.packSize, p.unit].filter(Boolean).join(' · ')}</small>
    {p.specification && <p className="sf-spec">{p.specification}</p>}
    {store.showPrices && p.sale_price !== null
      ? <span>{moneyFmt(p.sale_price, store.currencyCode)}{p.unit ? ` / ${p.unit}` : ''}</span>
      : <span>Ask for pricing</span>}
    {store.showStock && <small>{p.inStock ? 'In stock' : 'Ask for availability'}</small>}
    <div className="sf-qty">
      <button type="button" aria-label={`Less ${p.name}`} onClick={() => setQty(p.id, (cart[p.id] || 0) - 1)}>−</button>
      <input type="number" min="0" aria-label={`Quantity of ${p.name}`} value={cart[p.id] || 0}
        onChange={e => setQty(p.id, e.target.value)} />
      <button type="button" aria-label={`More ${p.name}`} onClick={() => setQty(p.id, (cart[p.id] || 0) + 1)}>+</button>
    </div>
  </article>;

  return <main className="sf-public" dir={store.dir || 'ltr'} lang={store.language || 'en'}
    style={{ '--brand': store.primaryColor, '--brand-accent': store.accentColor }}>
    <header className="sf-nav">
      <a className="sf-brand" href="#top">
        {store.logoDataUrl ? <img src={store.logoDataUrl} alt="" /> : <span className="sf-brand-mark">{store.name.slice(0, 1)}</span>}
        <span><b>{store.name}</b><small>{store.sectorLabel}</small></span>
      </a>
      <nav>
        <a href="#catalogue">Catalogue</a><a href="#why">Why us</a><a href="#offers">Offers</a><a href="#order">Order</a>
      </nav>
      {store.contactWhatsapp
        ? <a className="sf-cta" href={waLink(store.contactWhatsapp, `Hello ${store.name}, I would like to ask about your products.`)} target="_blank" rel="noreferrer">WhatsApp sales</a>
        : store.contactPhone && <a className="sf-cta" href={`tel:${store.contactPhone}`}>Call sales</a>}
    </header>

    <section className="sf-hero" id="top">
      <div>
        <p className="sf-eyebrow">{store.sectorLabel}</p>
        <h1>{store.headline}</h1>
        <p className="sf-sub">{store.subcopy}</p>
        {store.audience && <div className="sf-chips">{store.audience.split(/[·,]/).map(x => x.trim()).filter(Boolean)
          .map(x => <span key={x}>{x}</span>)}</div>}
        <div className="sf-hero-actions">
          <a className="sf-cta" href="#catalogue">Browse catalogue</a>
          <a className="sf-cta ghost" href="#order">Send order request</a>
        </div>
        {!!(s.trustPoints || []).length && <ul className="sf-trust">{s.trustPoints.map(x => <li key={x}>{x}</li>)}</ul>}
      </div>
      <aside className="sf-hero-card">
        <b>{products.length} products</b>
        <span>{(store.categories || []).length} categories{store.branchName ? ` · ${store.branchName}` : ''}</span>
        {store.contactAddress && <p>{store.contactAddress}</p>}
        {store.vat?.note && <small>{store.vat.note}</small>}
      </aside>
    </section>

    <section className="sf-section sf-reach">
      <p className="sf-eyebrow">Our reach</p><h2>{s.reachTitle}</h2><p>{s.reachText}</p>
      {store.contactAddress && <p className="sf-address">{store.contactAddress}</p>}
    </section>

    <section className="sf-section" id="catalogue">
      <p className="sf-eyebrow">Catalogue</p><h2>Choose a category and compare varieties and pack sizes</h2>
      <div className="sf-filters">
        <input placeholder="Search products…" value={query} onChange={e => setQuery(e.target.value)} />
        <button className={!category && !favOnly ? 'active' : ''} onClick={() => { setCategory(''); setFavOnly(false); }}>All</button>
        {favorites.size > 0 && <button className={favOnly ? 'active' : ''} onClick={() => setFavOnly(v => !v)}>♥ Favourites ({favorites.size})</button>}
        {(store.categories || []).map(c => <button key={c} className={category === c ? 'active' : ''}
          onClick={() => setCategory(category === c ? '' : c)}>{c}</button>)}
      </div>
      <div className="store-grid">{visible.map(productCard)}</div>
      {!visible.length && <p className="ops-empty">No products match your search yet. Contact our sales team — we may still be able to supply it.</p>}
    </section>

    <section className="sf-section" id="why">
      <p className="sf-eyebrow">Partnership begins with trust</p><h2>{s.whyTitle}</h2>
      <div className="sf-why">{(s.whyPoints || []).map((p, i) => <article key={i}>
        <span>{String(i + 1).padStart(2, '0')}</span><h3>{p.title}</h3><p>{p.text}</p></article>)}</div>
    </section>

    {!!offers.length && <section className="sf-section sf-offers" id="offers">
      <p className="sf-eyebrow">Opportunities for your business</p><h2>{s.offersTitle}</h2><p>{s.offersText}</p>
      <div className="store-grid">{offers.map(productCard)}</div>
    </section>}

    <section className="sf-section">
      <h2>{s.stepsTitle}</h2>
      <div className="sf-steps">{(s.steps || []).map((p, i) => <article key={i}>
        <span>{String(i + 1).padStart(2, '0')}</span><h3>{p.title}</h3><p>{p.text}</p></article>)}</div>
    </section>

    {!!(s.partners || []).length && <section className="sf-section">
      <p className="sf-eyebrow">Trusted partners</p><h2>Our clients</h2>
      <div className="sf-partners">{s.partners.map(x => <span key={x}>{x}</span>)}</div>
    </section>}

    <section className="sf-section"><h2>{s.aboutTitle}</h2><p>{s.aboutText}</p></section>

    <section className="sf-section sf-order" id="order">
      <h2>{store.onlinePayments?.available ? 'Order & pay online, or send a request' : 'Send your order request'}</h2>
      <p>{store.onlinePayments?.available
        ? <>Pay online now through {store.onlinePayments.gateways.map(g => g.label).join(' / ')}
            {store.onlinePayments.gateways.some(g => g.mode === 'test') ? ' (test mode — no real money moves)' : ''},
            or send an order request and our sales team confirms availability, pricing and delivery first.</>
        : <>No account and no payment now — online payment is not set up for this store yet.
            Our sales team reviews your request and contacts you to confirm availability, pricing and delivery.</>}
        {store.showPrices && items.length
          ? <> Estimated total: <b>{moneyFmt(total, store.currencyCode)}</b>{store.vat?.note ? ` (${store.vat.note})` : ''}</> : ''}</p>
      {!!items.length && <ul className="sf-summary">{items.map(([id, q]) => {
        const p = products.find(x => x.id === id);
        return p && <li key={id}>{p.name}{p.packSize ? ` (${p.packSize})` : ''} × {q}</li>;
      })}</ul>}
      {msg && <p className="ops-msg" role="status" aria-live="polite">{msg}</p>}
      <form className="sf-order-form" onSubmit={e => { e.preventDefault(); order(); }}>
        <input required placeholder="Your name / business name" value={form.name || ''} onChange={e => setForm({ ...form, name: e.target.value })} />
        <input required placeholder="Phone / WhatsApp" value={form.phone || ''} onChange={e => setForm({ ...form, phone: e.target.value })} />
        <input placeholder="Email (optional)" value={form.email || ''} onChange={e => setForm({ ...form, email: e.target.value })} />
        <input placeholder="City" value={form.city || ''} onChange={e => setForm({ ...form, city: e.target.value })} />
        <input placeholder="Delivery address" value={form.address || ''} onChange={e => setForm({ ...form, address: e.target.value })} />
        <input placeholder="Note (optional)" value={form.note || ''} onChange={e => setForm({ ...form, note: e.target.value })} />
        <input className="sf-honeypot" tabIndex="-1" autoComplete="off" aria-hidden="true" placeholder="Website"
          value={form.website || ''} onChange={e => setForm({ ...form, website: e.target.value })} />
        {store.onlinePayments?.available && <div className="sf-pay-choice" role="radiogroup" aria-label="Payment method">
          <label><input type="radio" name="paymentMethod" checked={form.paymentMethod !== 'online'}
            onChange={() => setForm({ ...form, paymentMethod: 'request' })} /> Send order request (pay later)</label>
          <label><input type="radio" name="paymentMethod" checked={form.paymentMethod === 'online'}
            onChange={() => setForm({ ...form, paymentMethod: 'online' })} /> Pay online now
            via {store.onlinePayments.gateways.map(g => g.label).join(' / ')}</label>
        </div>}
        <button className="sf-cta" disabled={busy || !items.length || !form.name || !form.phone}>
          {busy ? 'Sending…' : !items.length ? 'Choose products above first'
            : payOnline ? `Pay online (${items.length} item${items.length > 1 ? 's' : ''})`
            : `Send request (${items.length} item${items.length > 1 ? 's' : ''})`}</button>
      </form>
    </section>

    <footer className="sf-footer">
      <b>{store.name}</b>
      <span>{[store.contactAddress, store.contactPhone, store.contactEmail].filter(Boolean).join(' · ')}</span>
      <span>
        {store.contactWhatsapp && <a href={waLink(store.contactWhatsapp)} target="_blank" rel="noreferrer">WhatsApp</a>}
        {store.contactPhone && <a href={`tel:${store.contactPhone}`}>Call</a>}
        {store.contactEmail && <a href={`mailto:${store.contactEmail}`}>Email</a>}
      </span>
    </footer>
    {!!items.length && <a className="sf-sticky-order" href="#order">
      {items.length} item{items.length > 1 ? 's' : ''}{store.showPrices ? ` · ${moneyFmt(total, store.currencyCode)}` : ''} — Send request</a>}
  </main>;
}
