// Dates in HQ use slashes (Alex, 2026-11-27: "11/27"). The year only when it is not this year.
const parse = (x: string): Date | null => {
  if (!x) return null;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(x) ? `${x}T12:00:00` : x);
  return Number.isFinite(d.getTime()) ? d : null;
};
/** "2026-11-27" or an ISO time → "11/27" (this year) or "11/27/2025". */
export function slashDate(x: string, opts: { year?: boolean } = {}): string {
  const d = parse(x);
  if (!d) return '';
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return opts.year || d.getFullYear() !== new Date().getFullYear() ? `${md}/${d.getFullYear()}` : md;
}
/** "Friday 11/27". */
export const dayAndDate = (d = new Date()) => `${d.toLocaleDateString(undefined, { weekday: 'long' })} ${slashDate(d.toISOString())}`;
/** HQ Today's greeting by the viewer's local time, shared with the client portal (2026-11-30): "Good morning". */
export const greeting = (d = new Date()) => { const h = d.getHours(); return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; };
/** "11/27, 3:05 PM". */
export function slashDateTime(x: string): string {
  const d = parse(x);
  return d ? `${slashDate(x)}, ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : '';
}
/** The Inbox shows every time in New York time (Alex 2026-11-28): "11/27, 3:05 PM ET" (year only when not this year). */
export function nyDateTime(x: string, opts: { zone?: boolean } = {}): string {
  const d = parse(x);
  if (!d) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }).formatToParts(d).map((x) => [x.type, x.value]));
  const thisYear = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric' }).format(new Date());
  return `${p.month}/${p.day}${p.year !== thisYear ? `/${p.year}` : ''}, ${p.hour}:${p.minute} ${p.dayPeriod}${opts.zone === false ? '' : ' ET'}`;
}
