// The Request changes lock (Alex, 2026-12-02: "if you request changes, it takes away the ability to approve or
// reject"). A card with a revision still working (hq_card_revisions, state 'working') is locked: HQ's Approve / Reject,
// the chat card, a Slack ✅/❌ and auto-approve all refuse it until the revised card comes back (or the wait runs out).
// Postgres only (no Airtable call), so every decide path can check it cheaply. The revisers live in cardRevise.ts.
import type { Db } from '../db/pool.js';

/** The plain refusal Approve / Reject get on a locked card. Pure. */
export function lockedText(agent: string): string {
  return `${agent || 'The agent'} is making the changes you asked for: this card is locked until the revised card comes back. Approve or reject that one.`;
}

/** null = the card may be decided; else the refusal (409). A missing table (an old database) never blocks. */
export async function lockRefusal(db: Db | null | undefined, rec: string): Promise<{ status: number; error: string } | null> {
  if (!db) return null;
  const r = await db.query(`SELECT agent FROM hq_card_revisions WHERE decision_rec=$1 AND state='working' LIMIT 1`, [rec]).catch(() => ({ rows: [] as any[] }));
  return r.rows.length ? { status: 409, error: lockedText(String(r.rows[0].agent ?? '')) } : null;
}

/** Every locked card (for the loops that read many cards at once: Slack reactions, auto-approve). */
export async function lockedRecs(db: Db | null | undefined): Promise<Set<string>> {
  if (!db) return new Set();
  const r = await db.query(`SELECT decision_rec FROM hq_card_revisions WHERE state='working'`).catch(() => ({ rows: [] as any[] }));
  return new Set(r.rows.map((x) => String(x.decision_rec)));
}
