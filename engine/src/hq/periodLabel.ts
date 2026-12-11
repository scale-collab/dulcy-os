// Money numbers carry the dates they cover (Alex 2026-12-10). Ledger read Xero's P&L for Sep 1 – Nov 30 (3 months)
// and headed the answer "November breakdown" (3 months of revenue shown as one month). The agent may pick any
// period; the LABEL comes from what was actually read. Each Xero report read in chat is stamped with its exact dates,
// and the finished answer is checked: a month named for numbers that came from a longer period gets a correction line.
// Pure.

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHORT = MONTHS.map((m) => m.slice(0, 3));

export interface Period { from: string; to: string }

const ymd = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** "1 September 2026" or "30 Nov 2026" → 2026-09-01. */
function parseDay(s: string): string | null {
  const m = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/.exec(s.trim());
  if (!m) return null;
  const mi = SHORT.indexOf(m[2].slice(0, 3).replace(/^./, (c) => c.toUpperCase()));
  return mi < 0 ? null : ymd(Number(m[3]), mi + 1, Number(m[1]));
}
const isYmd = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v);

/**
 * The period a Xero report covers. Xero's own title wins ("1 September 2026 to 30 November 2026", "For the month
 * ended 30 November 2026"); else the fromDate/toDate asked for. null for anything that is not a dated report.
 */
export function xeroPeriod(path: string, params: Record<string, unknown>, data: unknown): Period | null {
  if (!/\/Reports\//i.test(path)) return null;
  const titles: unknown[] = (data as any)?.Reports?.[0]?.ReportTitles ?? [];
  for (const t of titles) {
    const range = /(\d{1,2}\s+[A-Za-z]+\s+\d{4})\s+to\s+(\d{1,2}\s+[A-Za-z]+\s+\d{4})/i.exec(String(t));
    if (range) { const from = parseDay(range[1]); const to = parseDay(range[2]); if (from && to) return { from, to }; }
    const ended = /month ended\s+(\d{1,2}\s+[A-Za-z]+\s+\d{4})/i.exec(String(t));
    if (ended) { const to = parseDay(ended[1]); if (to) return { from: `${to.slice(0, 8)}01`, to }; }
  }
  const q = new URLSearchParams(path.split('?')[1] ?? '');
  const from = params.fromDate ?? q.get('fromDate'); const to = params.toDate ?? q.get('toDate');
  return isYmd(from) && isYmd(to) ? { from: String(from).slice(0, 10), to: String(to).slice(0, 10) } : null;
}

/** Months a period touches, as [year, month 1-12]. */
function monthsOf(p: Period): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let [y, m] = p.from.split('-').map(Number);
  const [ty, tm] = p.to.split('-').map(Number);
  while ((y < ty || (y === ty && m <= tm)) && out.length < 60) { out.push([y, m]); m++; if (m > 12) { m = 1; y++; } }
  return out;
}

/** "Sep 1 – Nov 30, 2026 (3 months: Sep, Oct, Nov)", "Nov 1 – Nov 30, 2026 (all of November)". */
export function periodLabel(p: Period): string {
  const [fy, fm, fd] = p.from.split('-').map(Number); const [ty, tm, td] = p.to.split('-').map(Number);
  const range = `${SHORT[fm - 1]} ${fd}${fy !== ty ? `, ${fy}` : ''} to ${SHORT[tm - 1]} ${td}, ${ty}`;
  const ms = monthsOf(p);
  if (ms.length === 1) return `${range} (${fd === 1 && td === lastDay(ty, tm) ? `all of ${MONTHS[tm - 1]}` : `part of ${MONTHS[tm - 1]} only`})`;
  return `${range} (${ms.length} months: ${ms.map(([, m]) => SHORT[m - 1]).join(', ')})`;
}

/** What the agent is told next to the report. */
export function periodStamp(p: Period): string {
  return `These numbers cover ${periodLabel(p)}. Label them with exactly this period; never call them one month unless they are one month.`;
}

/** Months named in an answer (capitalised names, "Sept", "Nov"), as month numbers 1-12. */
function monthsNamed(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of text.matchAll(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b\.?/g)) {
    out.add(SHORT.indexOf(m[1].slice(0, 3)) + 1);
  }
  return out;
}

/**
 * The check on a finished answer. A month named in the answer is fine when a report read for it sits inside that
 * month. It is wrong when the only reports covering it are longer periods (and the answer does not name that period:
 * both its first and last month, or "3 months", "quarter", "90 days", "year to date"). Returns the correction line,
 * or null when the labels match what was read.
 */
export function labelCheck(answer: string, periods: Period[]): string | null {
  if (!periods.length) return null;
  const named = monthsNamed(answer);
  if (!named.size) return null;
  const spoken = /\b(\d+|two|three|four|five|six|twelve)\s+months\b|\bquarter\b|\bQ[1-4]\b|\b\d+\s+days\b|\byear[- ]to[- ]date\b|\bYTD\b|\bso far this year\b/i.test(answer);
  const wrong: Period[] = [];
  for (const mo of named) {
    const single = periods.some((p) => { const ms = monthsOf(p); return ms.length === 1 && ms[0][1] === mo; });
    if (single) continue;
    for (const p of periods) {
      const ms = monthsOf(p);
      if (ms.length < 2 || !ms.some(([, m]) => m === mo)) continue;
      const saidRange = named.has(ms[0][1]) && named.has(ms[ms.length - 1][1]);
      if (!saidRange && !spoken && !wrong.includes(p)) wrong.push(p);
    }
  }
  if (!wrong.length) return null;
  return `⚠️ Check the period: the Xero numbers in this answer cover ${wrong.map(periodLabel).join(' and ')}, not a single month. Ask for one month by name to get that month alone.`;
}
