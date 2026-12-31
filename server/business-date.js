// Business dates are Asia/Riyadh dates (the company's operating
// timezone), not UTC. A payment taken at 00:30 Riyadh on 1 December is
// still 30 November in UTC; defaulting payment_date from
// toISOString() filed it in November, so December commission sales
// went missing at every month boundary.
const fmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit',
});
export function riyadhDate(date = new Date()) {
  return fmt.format(date); // YYYY-MM-DD
}
export function riyadhMonth(date = new Date()) {
  return riyadhDate(date).slice(0, 7); // YYYY-MM
}
