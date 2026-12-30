// Micro-interactions (2026-12-30, Abdullah's list of 10), implemented
// tastefully for a professional CRM and optimized: transform/opacity only,
// one delegated pointer listener + rAF, no libraries. Everything here is
// desktop-hover only where relevant and fully off for reduced motion /
// touch, so phones and accessibility settings never pay for it.
//
//  1 Search Expand      — CSS (:focus-within width/flex growth)
//  2 Skeleton Handoff   — CSS (skeleton fade + content rise-in)
//  3 Tab Pill Glide     — here: a pill slides behind the selected tab
//  4 Toggle Squash      — CSS (switch knob squash/stretch)
//  5 Origin-Aware Menu  — CSS (popovers/modals scale from their origin)
//  6 Magnetic Button    — here: primary buttons lean ≤3px toward cursor
//  7 Button to Progress — here+CSS: busy buttons get a progress bar
//  8 Velocity Tilt      — here: cards tilt a touch with pointer velocity
//  9 Hold to Confirm    — ConfirmDialog.jsx (danger dialogs)
// 10 Liquid Heart       — Storefronts.jsx (product favourites)

const TAB_GROUPS = '.pos-tabs, .graphs-period, .pos-pay-modes, .sf-filters';
const MAGNETIC = '.primary-action, .submit-button, .sf-cta';
const TILT = '.tilt-card, .store-card';
const BUSY_TEXT = /(…|\.\.\.)\s*$|please wait|saving|sending|recording|loading/i;

export function installMicroInteractions() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const fineHover = window.matchMedia?.('(hover: hover) and (pointer: fine)').matches;

  // --- 3. Tab Pill Glide -------------------------------------------------
  // Insert one pill per tab group; it slides (transform) to the selected
  // button. Selected buttons keep their text colour; the pill supplies the
  // filled background once .has-glide is on the group.
  const positionPill = group => {
    const pill = group.querySelector(':scope > .tab-glide');
    const active = group.querySelector(':scope > button.selected, :scope > button.active');
    if (!pill || !active) { group.classList.remove('has-glide'); return; }
    group.classList.add('has-glide');
    pill.style.width = `${active.offsetWidth}px`;
    pill.style.height = `${active.offsetHeight}px`;
    pill.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
  };
  const setupTabs = root => {
    root.querySelectorAll?.(TAB_GROUPS).forEach(group => {
      if (!group.querySelector(':scope > .tab-glide')) {
        const pill = document.createElement('span');
        pill.className = 'tab-glide';
        pill.setAttribute('aria-hidden', 'true');
        group.prepend(pill);
      }
      positionPill(group);
    });
  };

  // --- 7. Button to Progress --------------------------------------------
  // A disabled button whose label says it is working (Saving…, Please
  // wait…) becomes a progress button; merely-invalid disabled buttons
  // (no busy label) are left alone.
  const markBusyButtons = root => {
    root.querySelectorAll?.('button.primary-action, button.submit-button, button.sign-out-yes').forEach(btn => {
      const busy = btn.disabled && BUSY_TEXT.test(btn.textContent || '');
      btn.classList.toggle('is-progress', !!busy);
      if (busy) btn.setAttribute('aria-busy', 'true'); else btn.removeAttribute('aria-busy');
    });
  };

  const scan = () => { setupTabs(document); markBusyButtons(document); };
  let scanQueued = false;
  const queueScan = () => {
    if (scanQueued) return;
    scanQueued = true;
    requestAnimationFrame(() => { scanQueued = false; scan(); });
  };
  // React re-renders swap tab selection / button labels without navigation;
  // a light observer keeps pills and progress states in sync. Our own pill
  // insertion is ignored by checking the mutated nodes.
  const observer = new MutationObserver(mutations => {
    const relevant = mutations.some(m =>
      m.type === 'attributes' || [...m.addedNodes].some(n => n.nodeType === 1 && !n.classList?.contains('tab-glide')));
    if (relevant) queueScan();
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'disabled'] });
  window.addEventListener('resize', queueScan, { passive: true });
  queueScan();

  if (reduced || !fineHover) return; // magnetic + velocity tilt are hover-only

  // --- 6. Magnetic Button + 8. Velocity Tilt ----------------------------
  // One delegated pointermove, rAF-throttled, transform-only via CSS vars.
  let raf = 0;
  let lastEvent = null;
  let lastX = 0;
  let lastT = 0;
  let magnetEl = null;
  let tiltEl = null;

  const clearMagnet = () => {
    if (magnetEl) { magnetEl.style.removeProperty('--mx'); magnetEl.style.removeProperty('--my'); magnetEl = null; }
  };
  const clearTilt = () => {
    if (tiltEl) {
      tiltEl.style.removeProperty('--vel-tilt');
      tiltEl.style.removeProperty('--card-tilt-x');
      tiltEl.style.removeProperty('--card-tilt-y');
      tiltEl = null;
    }
  };

  const applyPointer = () => {
    raf = 0;
    const e = lastEvent;
    if (!e) return;

    const magnet = e.target.closest?.(MAGNETIC);
    if (magnet && !magnet.disabled) {
      if (magnetEl && magnetEl !== magnet) clearMagnet();
      magnetEl = magnet;
      const r = magnet.getBoundingClientRect();
      const dx = (e.clientX - (r.left + r.width / 2)) / Math.max(r.width / 2, 1);
      const dy = (e.clientY - (r.top + r.height / 2)) / Math.max(r.height / 2, 1);
      magnet.style.setProperty('--mx', `${(dx * 3).toFixed(2)}px`);
      magnet.style.setProperty('--my', `${(dy * 2).toFixed(2)}px`);
    } else if (magnetEl) clearMagnet();

    const card = e.target.closest?.(TILT);
    if (card) {
      if (tiltEl && tiltEl !== card) clearTilt();
      tiltEl = card;
      const now = performance.now();
      const dt = Math.max(now - lastT, 1);
      const velocity = (e.clientX - lastX) / dt; // px per ms
      lastX = e.clientX; lastT = now;
      // Velocity adds a whisper of lean (≤1.2deg) on top of the positional
      // tilt the stat cards already do; store cards get positional tilt too.
      const lean = Math.max(-1.2, Math.min(1.2, velocity * 0.9));
      card.style.setProperty('--vel-tilt', `${lean.toFixed(2)}deg`);
      if (card.classList.contains('store-card')) {
        const r = card.getBoundingClientRect();
        card.style.setProperty('--card-tilt-x', `${(((e.clientX - r.left) / r.width) - 0.5) * 4}deg`);
        card.style.setProperty('--card-tilt-y', `${(0.5 - ((e.clientY - r.top) / r.height)) * 4}deg`);
      }
    } else if (tiltEl) clearTilt();
  };

  document.addEventListener('pointermove', e => {
    lastEvent = e;
    if (!raf) raf = requestAnimationFrame(applyPointer);
  }, { passive: true });
  document.addEventListener('pointerleave', () => { clearMagnet(); clearTilt(); }, { passive: true });
}
