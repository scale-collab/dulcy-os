// Several campaign plans per client at once (Alex, 2026-11-30): "what do you mean a client can only have 1 plan in
// progress at a time? Why? I can't make 3 campaigns at once for the same client? That doesn't make any sense."
// What keeps two plans of one client apart while they run together:
//   - the cap: at most PLANS_PER_CLIENT_MAX plans in progress per client (default 5);
//   - their lists: a company already in a sibling's list (fit, not cut) is excluded from this list's sample and
//     expansion (the bridge passes them as excludedDomains), so no company is contacted twice;
//   - their inboxes: an inbox linked to a sibling campaign that is still on its way to live is never picked again
//     (freeInboxes in agents/campaignPlan.ts treats those campaigns as busy).
// Kept free of imports from the plan code so the Lead List bridge can use it without an import loop.
import type { Db } from '../db/pool.js';

/** Plan states the pipeline still moves on (= campaignPlan.ts ACTIVE; a test keeps them equal). */
export const IN_PROGRESS = ['planning', 'import', 'filters', 'tam', 'sample', 'approval1', 'expand', 'requirements', 'approval_ladder', 'contacts_sample', 'approval_contacts', 'contacts', 'verify', 'enrich', 'enrich_prompt', 'enrich_run', 'qa', 'phones', 'approval2', 'approval2_wait', 'client_review', 'prospect_draft', 'prospect_email', 'prospect_review', 'client_approved', 'spintax', 'warmup_wait', 'need_inboxes', 'building', 'launching'];
/** Hand-built campaigns (hq_auto_launch) still on their way to live. */
const AUTO_LAUNCH_ON_THE_WAY = ['spintax', 'warmup_wait', 'need_inboxes', 'building', 'launching'];
/** At most this many sibling domains go with one list step (the expansion's own limit is 100,000). */
export const SIBLING_DOMAINS_MAX = 50_000;

/** Campaign plans of this client in progress (the plan rows' ws_rec). A list-only plan (2026-12-02) is not a campaign: not counted. */
export async function plansInProgress(db: Db, wsRecs: string[]): Promise<{ id: number; state: string; name: string }[]> {
  if (!wsRecs.length) return [];
  return (await db.query(`SELECT id, state, COALESCE(plan->>'campaign_name', '') AS name FROM campaign_plans WHERE ws_rec = ANY($1) AND state = ANY($2) AND NOT list_only ORDER BY id`, [wsRecs, IN_PROGRESS])).rows
    .map((r) => ({ id: Number(r.id), state: String(r.state), name: String(r.name) }));
}

/** The refusal when a client is at the cap, or null. Pure. */
export function capRefusal(client: string, inProgress: { id: number }[], max: number): string | null {
  if (inProgress.length < Math.max(1, max)) return null;
  return `${client} already has ${inProgress.length} campaign plans in progress (plans ${inProgress.map((p) => `#${p.id}`).join(', ')}; the most at once is ${Math.max(1, max)}, PLANS_PER_CLIENT_MAX). Approve, finish or stop one first.`;
}

/**
 * The usable companies (Tier 1 / Tier 2) already in this client's OTHER plan lists that are in progress or live, for a
 * list step of `listRec`. Empty when the list is not a plan's list or has no siblings. A list-only plan's list (2026-12-02:
 * often for a prospect, not the client's own outreach) neither gives nor takes exclusions. A past-replies list (2026-12-11:
 * people who already replied, written to in their old thread) gives none either: its companies stay open to a new
 * DiscoLike list (the same person is kept out by the import's own check, emails in other lists of the client).
 */
export async function siblingDomains(db: Db, listRec: string): Promise<string[]> {
  const r = await db.query(
    `SELECT DISTINCT c.domain FROM campaign_plans me
       JOIN campaign_plans o ON o.ws_rec = me.ws_rec AND o.id <> me.id AND o.lead_list_rec IS NOT NULL AND o.lead_list_rec <> me.lead_list_rec
        AND (o.state = ANY($2) OR o.state = 'live') AND NOT o.list_only AND o.list_source <> 'past_replies'
       JOIN lead_companies c ON c.list_id = o.lead_list_rec AND c.tier <> 'Cut'
      WHERE me.lead_list_rec = $1 AND NOT me.list_only
      LIMIT $3`, [listRec, IN_PROGRESS, SIBLING_DOMAINS_MAX]);
  return r.rows.map((x) => String(x.domain));
}

/** Campaigns (other than `campaignRec`) the engine is still taking to live: their linked inboxes are taken. */
export async function campaignsOnTheWay(db: Db, campaignRec: string): Promise<Set<string>> {
  const r = await db.query(
    `SELECT campaign_rec FROM campaign_plans WHERE campaign_rec IS NOT NULL AND campaign_rec <> $1 AND state = ANY($2)
     UNION SELECT campaign_rec FROM hq_auto_launch WHERE campaign_rec <> $1 AND state = ANY($3)`, [campaignRec, IN_PROGRESS, AUTO_LAUNCH_ON_THE_WAY]);
  return new Set(r.rows.map((x) => String(x.campaign_rec)));
}
