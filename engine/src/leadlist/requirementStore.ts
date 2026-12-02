// The per-company requirement checks of a list (Alex 2026-12-02, leadlist/requirements.ts): one verdict per company per
// requirement (never paid twice), and the soft-cut decision per requirement (the card's "nobody cut: …" note).
import type { Db } from '../db/pool.js';
import type { CheckCounts, CheckRow } from './requirements.js';

/** Save verdicts (upsert: a later, clearer answer replaces an older one). */
export async function saveChecks(db: Db, listId: string, key: string, rows: CheckRow[], source: string): Promise<void> {
  if (!rows.length) return;
  await db.query(
    `INSERT INTO lead_requirement_checks (list_id, domain, key, verdict, value, source, checked_by)
       SELECT $1, d, $2, v, val, src, $7 FROM unnest($3::text[], $4::text[], $5::text[], $6::text[]) AS t(d, v, val, src)
     ON CONFLICT (list_id, domain, key) DO UPDATE SET verdict=EXCLUDED.verdict, value=EXCLUDED.value, source=EXCLUDED.source, checked_by=EXCLUDED.checked_by, checked_at=now()`,
    [listId, key, rows.map((r) => r.domain.toLowerCase()), rows.map((r) => r.verdict), rows.map((r) => r.value.slice(0, 300)), rows.map((r) => r.source.slice(0, 300)), source]);
}

/** Per requirement key: pass / fail / unknown over the list's companies, and how many of the failing ones are cut. */
export async function checkCounts(db: Db, listId: string | null): Promise<Record<string, CheckCounts>> {
  if (!listId) return {};
  const rows = (await db.query(
    `SELECT rc.key, COUNT(*) FILTER (WHERE rc.verdict='pass')::int AS pass, COUNT(*) FILTER (WHERE rc.verdict='fail')::int AS fail,
            COUNT(*) FILTER (WHERE rc.verdict='unknown')::int AS unknown, COUNT(*) FILTER (WHERE rc.verdict='fail' AND c.tier='Cut')::int AS cut
       FROM lead_requirement_checks rc JOIN lead_companies c ON c.list_id=rc.list_id AND c.domain=rc.domain
      WHERE rc.list_id=$1 GROUP BY rc.key`, [listId])).rows;
  return Object.fromEntries(rows.map((r) => [r.key, { pass: r.pass, fail: r.fail, unknown: r.unknown, cut: r.cut }]));
}

/** The soft-cut notes per requirement key ('_error' = why the last check could not run). */
export async function requirementNotes(db: Db, listId: string | null): Promise<Record<string, string>> {
  if (!listId) return {};
  return Object.fromEntries((await db.query(`SELECT key, note FROM lead_requirement_notes WHERE list_id=$1`, [listId])).rows.map((r) => [r.key, r.note]));
}
export async function setNote(db: Db, listId: string, key: string, note: string): Promise<void> {
  if (!note) { await db.query(`DELETE FROM lead_requirement_notes WHERE list_id=$1 AND key=$2`, [listId, key]); return; }
  await db.query(`INSERT INTO lead_requirement_notes (list_id, key, note) VALUES ($1,$2,$3) ON CONFLICT (list_id, key) DO UPDATE SET note=EXCLUDED.note, updated_at=now()`, [listId, key, note.slice(0, 500)]);
}

/** The usable companies of a list not yet checked for this requirement (in list order). */
export async function uncheckedDomains(db: Db, listId: string, key: string): Promise<string[]> {
  return (await db.query(
    `SELECT c.domain FROM lead_companies c WHERE c.list_id=$1 AND c.tier <> 'Cut'
        AND NOT EXISTS (SELECT 1 FROM lead_requirement_checks rc WHERE rc.list_id=c.list_id AND rc.domain=c.domain AND rc.key=$2)
      ORDER BY c.seq`, [listId, key])).rows.map((r) => r.domain);
}
