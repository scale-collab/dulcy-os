// Echo learns from people's changes (HQ round 9, Alex 2026-11-29: "confirm Echo learns from edits/rewrites over time").
// Two kinds of lesson, kept per client in echo_lessons:
//   edit     a person sent an edited version of Echo's draft from HQ Inbox (the draft as it stood → what went out)
//   rewrite  a person asked Echo to rewrite a draft with a note ("shorter", "offer Tuesday")
// Echo's drafting prompt for that client (first replies and follow-ups) carries the newest few, after the real examples,
// so the next drafts start closer to what Alex and Josh send. Copy the style, never another thread's facts.
// Recording never fails the caller (a send or a rewrite must not fail because a lesson could not be kept). Sends nothing.
import type { Db } from '../db/pool.js';

/** How many of a client's newest lessons go into Echo's prompt. */
export const LESSONS_IN_PROMPT = 6;
const REC = /^rec[A-Za-z0-9]{14}$/;

export interface LessonIn { wsRec: string; rec: string; kind: 'edit' | 'rewrite'; echoDraft?: string; finalText?: string; note?: string; by?: string }
export interface Lesson { kind: 'edit' | 'rewrite'; rec: string; echoDraft: string; finalText: string; note: string; by: string; at: string }

const norm = (s: string) => String(s ?? '').replace(/\r\n/g, '\n').trim();

/** Keep one lesson. Skipped: no client, not a thread id, an edit that changed nothing, a rewrite with no note. Never throws. */
export async function recordLesson(db: Db, l: LessonIn): Promise<boolean> {
  const draft = norm(l.echoDraft ?? ''), final = norm(l.finalText ?? ''), note = norm(l.note ?? '');
  if (!REC.test(l.wsRec) || !REC.test(l.rec)) return false;
  if (l.kind === 'edit' && (!final || final === draft)) return false;
  if (l.kind === 'rewrite' && !note) return false;
  try {
    await db.query(`INSERT INTO echo_lessons (ws_rec, email_record, kind, echo_draft, final_text, note, by_name) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [l.wsRec, l.rec, l.kind, draft.slice(0, 5000), final.slice(0, 5000), note.slice(0, 400), String(l.by ?? '').slice(0, 120)]);
    return true;
  } catch (err) {
    console.error(JSON.stringify({ level: 'warn', message: 'echo lesson not saved', kind: l.kind, err: String((err as Error).message ?? err).slice(0, 200) }));
    return false;
  }
}

/** A client's newest lessons, newest first. */
export async function recentLessons(db: Db, wsRec: string, n = LESSONS_IN_PROMPT): Promise<Lesson[]> {
  if (!REC.test(wsRec)) return [];
  const r = await db.query(`SELECT kind, email_record, echo_draft, final_text, note, by_name, created_at FROM echo_lessons WHERE ws_rec = $1 ORDER BY id DESC LIMIT $2`, [wsRec, Math.max(1, Math.min(20, n))]);
  return r.rows.map((x: any) => ({ kind: x.kind, rec: String(x.email_record), echoDraft: String(x.echo_draft), finalText: String(x.final_text), note: String(x.note), by: String(x.by_name), at: new Date(x.created_at).toISOString() }));
}

/**
 * The prompt block: what people changed in this client's drafts lately (newest first). `skipRecs`: threads already shown
 * as "Reply Alex approved" examples (Reply Learning), so the same edit is not shown twice. '' = nothing to add. Pure.
 */
export function lessonsBlock(lessons: Lesson[], skipRecs: Set<string> = new Set()): string {
  const out: string[] = [];
  for (const l of lessons) {
    if (l.kind === 'edit' && skipRecs.has(l.rec)) continue;
    const who = l.by || 'A person';
    if (l.kind === 'edit') out.push(`## ${who} edited your draft before sending\nYour draft: ${l.echoDraft.slice(0, 600)}\nWhat went out: ${l.finalText.slice(0, 600)}`);
    else out.push(`## ${who} asked you to rewrite a draft\nTheir note: "${l.note.slice(0, 300)}"${l.echoDraft ? `\nThe draft they wanted changed: ${l.echoDraft.slice(0, 500)}` : ''}`);
  }
  if (!out.length) return '';
  return `# What people changed in your drafts for this client lately (newest first)\nLearn the style and the corrections (length, tone, how they ask for a call). Never copy another thread's facts, names or times.\n\n${out.join('\n\n')}`;
}
