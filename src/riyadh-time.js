// POS business time is always Asia/Riyadh (the operating timezone),
// never the counter device's local timezone or a UTC date slice. A sale
// at 00:30 Riyadh is 21:30 UTC the previous day; slicing created_at or
// formatting locally showed the wrong day/time on receipts and lists.
export const POS_TIME_ZONE = 'Asia/Riyadh';

const dateTimeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: POS_TIME_ZONE, day: '2-digit', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
const dateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: POS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});

// Accepts ISO strings, Date objects, and SQLite 'YYYY-MM-DD HH:mm:ss'
// (stored in UTC). Returns null for empty/invalid input.
export function parseInstant(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const raw = String(value).trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z` : raw;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

// '02 Jan 2027, 18:42 (Riyadh)' — the one POS receipt/list format.
export function formatRiyadhDateTime(value) {
  const d = parseInstant(value);
  return d ? `${dateTimeFmt.format(d)} (Riyadh)` : '';
}

// '2027-01-02' in Riyadh — for provisional receipt numbers/date keys.
export function riyadhDateKey(value = new Date()) {
  const d = parseInstant(value);
  return d ? dateFmt.format(d) : '';
}
