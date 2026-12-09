// HQ chat: fathom_meetings, read Fathom call recordings (Alex 2026-12-09: "how is he supposed to review the calls").
// Cole answered "no recording" for a 9/28 call because the chat had no Fathom search, only the auto review job had it.
// Search by words (title / attendee names / emails), attendee, and date range; returns title, date, attendees and the
// share link. Give recording_id for one call's summary and transcript. Read-only: never changes anything in Fathom.
import type { Config } from '../config.js';
import { createFathomClient, type FathomMeeting } from '../providers/fathom.js';

const DAY = 86_400_000;
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** Does this meeting match the words and the attendee? Every word must appear in the title or an attendee. Pure. */
export function fathomMatch(m: Pick<FathomMeeting, 'title' | 'invitees' | 'recordedBy' | 'recordedByEmail'>, search = '', attendee = ''): boolean {
  const people = [m.recordedBy, m.recordedByEmail, ...m.invitees.flatMap((i) => [i.name, i.email])].join(' ');
  const hay = norm(`${m.title} ${people}`);
  const words = norm(search).split(' ').filter(Boolean);
  if (words.some((w) => !hay.includes(w))) return false;
  const a = norm(attendee);
  return !a || norm(people).includes(a);
}

function dayStart(v: unknown, fallback: number): number {
  const s = String(v ?? '').trim();
  const t = s ? Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s) : NaN;
  return Number.isFinite(t) ? t : fallback;
}

export async function fathomMeetings(cfg: Pick<Config, 'fathomApiKey' | 'fathomBaseUrl'>, input: { search?: unknown; attendee?: unknown; from?: unknown; to?: unknown; recording_id?: unknown; limit?: unknown }, fetchImpl?: typeof fetch) {
  if (!cfg.fathomApiKey) throw new Error('Fathom is not connected on this server (no FATHOM_API_KEY)');
  const fathom = createFathomClient({ apiKey: cfg.fathomApiKey, baseUrl: cfg.fathomBaseUrl, fetchImpl });
  const now = Date.now();
  const to = dayStart(input.to, now) + (input.to && /^\d{4}-\d{2}-\d{2}$/.test(String(input.to).trim()) ? DAY : 0);
  const from = Math.max(dayStart(input.from, to - 30 * DAY), to - 366 * DAY);
  const limit = Math.min(50, Math.max(1, Math.trunc(Number(input.limit) || 20)));
  const light = await fathom.meetings(new Date(from).toISOString(), 40, { light: true, createdBefore: new Date(to).toISOString() });
  const id = String(input.recording_id ?? '').trim();
  const hits = (id ? light.filter((m) => m.id === id) : light.filter((m) => fathomMatch(m, String(input.search ?? ''), String(input.attendee ?? ''))))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const row = (m: FathomMeeting) => ({ recording_id: m.id, title: m.title, when: m.createdAt, link: m.url, recorded_by: m.recordedBy || m.recordedByEmail, attendees: m.invitees.map((i) => i.name ? `${i.name} <${i.email}>` : i.email) });
  const scope = `Fathom, ${new Date(from).toISOString().slice(0, 10)} to ${new Date(to).toISOString().slice(0, 10)}, ${light.length} recordings checked`;
  if (!id) {
    return {
      source: scope,
      note: hits.length ? `${hits.length} matching call${hits.length === 1 ? '' : 's'}` : 'no matching call in this window. Try a wider date range or fewer words, then check Gmail for a Fathom recap before saying there is no recording.',
      data: { meetings: hits.slice(0, limit).map(row) },
    };
  }
  const m = hits[0];
  if (!m) return { source: scope, note: `no recording ${id} in this window; give from/to around the call date`, data: { meetings: [] } };
  // One call in full: re-read a 2-minute window around it with its summary and transcript.
  const at = Date.parse(m.createdAt);
  const full = (await fathom.meetings(new Date(at - 60_000).toISOString(), 2, { createdBefore: new Date(at + 60_000).toISOString() })).find((x) => x.id === id) ?? m;
  const transcript = full.transcript.map((l) => `[${l.t}] ${l.speaker}: ${l.text}`).join('\n');
  return {
    source: scope,
    note: 'one call in full',
    data: { ...row(full), summary: full.summary, transcript: transcript.length > 60_000 ? `${transcript.slice(0, 60_000)}… (HQ shortened this transcript; Fathom has it whole)` : transcript },
  };
}

export const FATHOM_TOOL = {
  name: 'fathom_meetings',
  description: 'Read Fathom call recordings (read-only): search by words in the title or attendee names/emails, by attendee, and by date (default the last 30 days, up to a year). Returns each call\'s title, date, attendees and share link. Give recording_id for that call\'s summary and full transcript. Use it BEFORE saying a call has no recording or before reviewing a call.',
  input_schema: {
    type: 'object',
    properties: {
      search: { type: 'string', description: 'Words in the meeting title or an attendee name/email (e.g. a company or person)' },
      attendee: { type: 'string', description: 'A person\'s name or email who was on the call' },
      from: { type: 'string', description: 'Start date YYYY-MM-DD (default 30 days ago)' },
      to: { type: 'string', description: 'End date YYYY-MM-DD, inclusive (default today)' },
      recording_id: { type: 'string', description: 'One call in full: its summary and transcript' },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
    },
    additionalProperties: false,
  },
} as const;
