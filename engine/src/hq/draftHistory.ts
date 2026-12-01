// Draft history (Inbox redevelopment, Alex 2026-11-28: "you can see the AI-generated responses, and if
// you don't like one you can tweak/change it"). Every version of a reply draft and who did what with it,
// kept in hq_draft_events (one row per event, oldest first):
//   echo_draft      Echo wrote a draft (auto = the client's settings send it by itself)
//   rewrite_ask     a person asked Echo to rewrite it ("shorter", "offer Tuesday", free text)
//   rewrite_done    Echo's rewrite landed (text = the new draft)
//   rewrite_failed  Echo could not rewrite it (text = why)
//   sent / edit_sent / skipped   a person pressed Send / Send edited / Skip in HQ (text = what went out)
// Writing an event never fails the caller (a draft or a send must not fail because history could not be kept).
// Nothing here sends: it only records what the existing send paths did.
import type { Db } from '../db/pool.js';

export const DRAFT_EVENT_KINDS = ['echo_draft', 'rewrite_ask', 'rewrite_done', 'rewrite_failed', 'sent', 'edit_sent', 'skipped'] as const;
export type DraftEventKind = (typeof DRAFT_EVENT_KINDS)[number];

export interface DraftEventIn {
  rec: string; kind: DraftEventKind; by?: string; role?: string; text?: string; ask?: string; jobId?: number | null; auto?: boolean;
}
export interface DraftEvent {
  id: number; kind: DraftEventKind; by: string; role: string; text: string; ask: string; jobId: number | null; auto: boolean; at: string;
  /** "Echo", "AI auto", "Josh (VA)", "Alex": who did it, in plain words. */
  who: string;
}

const REC = /^rec[A-Za-z0-9]{14}$/;

/** Who did it, in plain words: Echo / AI auto / "<name> (VA)" for a member / the owner's name. Pure. */
export function whoLabel(by: string, role: string, auto = false): string {
  const name = String(by ?? '').trim();
  if (auto) return 'AI auto';
  if (!name || name === 'Echo' || /^sean$/i.test(name)) return 'Echo'; // the old agent name reads as Echo (2026-12-01)
  return role === 'member' ? `${name} (VA)` : name;
}

/** Record one event. Never throws; returns the new id (null = not saved). */
export async function recordDraftEvent(db: Db, e: DraftEventIn): Promise<number | null> {
  if (!REC.test(e.rec) || !(DRAFT_EVENT_KINDS as readonly string[]).includes(e.kind)) return null;
  try {
    const r = await db.query(
      `INSERT INTO hq_draft_events (email_record, kind, by_name, by_role, text, ask, job_id, auto) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [e.rec, e.kind, String(e.by ?? '').slice(0, 120), String(e.role ?? '').slice(0, 20), String(e.text ?? '').slice(0, 20_000), String(e.ask ?? '').slice(0, 400), e.jobId ?? null, e.auto === true],
    );
    return Number(r.rows[0].id);
  } catch (err) {
    console.error(JSON.stringify({ level: 'warn', message: 'draft event not saved', kind: e.kind, err: String((err as Error).message ?? err).slice(0, 200) }));
    return null;
  }
}

/** Every event of one thread, oldest first (at most 200). */
export async function draftEvents(db: Db, rec: string): Promise<DraftEvent[]> {
  if (!REC.test(rec)) return [];
  const r = await db.query(`SELECT id, kind, by_name, by_role, text, ask, job_id, auto, created_at FROM hq_draft_events WHERE email_record = $1 ORDER BY id LIMIT 200`, [rec]);
  return r.rows.map((x: any) => ({
    id: Number(x.id), kind: x.kind, by: String(x.by_name), role: String(x.by_role), text: String(x.text), ask: String(x.ask), jobId: x.job_id === null ? null : Number(x.job_id),
    auto: x.auto === true, at: new Date(x.created_at).toISOString(), who: whoLabel(String(x.by_name), String(x.by_role), x.auto === true),
  }));
}

/** Rewrite asks in the last `ms` (all threads by this person, or one thread by anyone): the limits on Claude calls. */
export async function recentAsks(db: Db, q: { by?: string; rec?: string; ms: number }): Promise<number> {
  const since = new Date(Date.now() - q.ms).toISOString();
  const r = q.rec
    ? await db.query(`SELECT count(*)::int AS n FROM hq_draft_events WHERE kind = 'rewrite_ask' AND email_record = $1 AND created_at > $2`, [q.rec, since])
    : await db.query(`SELECT count(*)::int AS n FROM hq_draft_events WHERE kind = 'rewrite_ask' AND by_name = $1 AND created_at > $2`, [String(q.by ?? ''), since]);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * The versions of a draft, oldest first, from the events: each Echo draft or rewrite, and each text a
 * person sent. `current` (the Airtable draft now) is added at the end when the history does not have it
 * (a draft written before the history was kept). Pure.
 */
export function draftVersions(events: DraftEvent[], current: string): { n: number; text: string; who: string; at: string; how: 'echo' | 'rewrite' | 'edited' | 'sent' | 'now'; ask: string }[] {
  const out: { n: number; text: string; who: string; at: string; how: 'echo' | 'rewrite' | 'edited' | 'sent' | 'now'; ask: string }[] = [];
  let lastAsk = '';
  for (const e of events) {
    if (e.kind === 'rewrite_ask') { lastAsk = e.ask; continue; }
    if (!e.text.trim()) continue;
    if (e.kind === 'echo_draft') out.push({ n: 0, text: e.text, who: e.auto ? 'AI auto' : 'Echo', at: e.at, how: 'echo', ask: '' });
    else if (e.kind === 'rewrite_done') { out.push({ n: 0, text: e.text, who: 'Echo', at: e.at, how: 'rewrite', ask: lastAsk }); lastAsk = ''; }
    else if (e.kind === 'edit_sent') out.push({ n: 0, text: e.text, who: e.who, at: e.at, how: 'edited', ask: '' });
  }
  const now = String(current ?? '').trim();
  if (now && !out.some((v) => v.text.trim() === now)) out.push({ n: 0, text: now, who: 'Echo', at: '', how: 'now', ask: '' });
  // Echo's draft and the rewrite stage both write: the same text twice in a row is one version.
  const dedup = out.filter((v, i) => i === 0 || v.text.trim() !== out[i - 1].text.trim());
  return dedup.map((v, i) => ({ ...v, n: i + 1 }));
}
