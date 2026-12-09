// Draft cards close themselves (Alex 2026-12-09: "can we make it where the reply card goes away if i reply to it in
// slack/gmail/sms?" … "im talking about cole and atlas"). Every 5 minutes (agentWatch.ts), each open Send card from
// the last 14 days (hq_chat_sends status 'draft': Gmail, Close email, Close text, Slack reply) is checked against
// the real conversation. When Alex already answered it himself, the card is cancelled (never sent) and reads
// "Cancelled by Alex (answered in Gmail)". Read only: nothing is ever sent or changed outside HQ.
//   • Gmail: a message Alex SENT in the card's Gmail thread after the card (or, with no thread, sent to the address).
//   • Close email / text: an outgoing email, text or call on the Close lead after the card (Close email cards also
//     count a Gmail sent to the address, since Alex may answer from Gmail).
//   • Slack: a reply by a Dulcy person (not a bot) in the card's thread, or a new channel message by Alex himself.
// "After the card" allows 10 minutes before it was made: a reply Alex sent while the agent was still drafting counts.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { CloseActivity } from '../providers/close.js';
import type { SlackMessage } from '../providers/slack.js';
import type { SlackReader } from './slackWatch.js';
import type { GmailMsg } from './gmail.js';
import type { HqAirtable } from './decisions.js';

export const DRAFT_ANSWERED = { everyMs: 5 * 60_000, maxAgeMs: 14 * 86_400_000, perRun: 40, graceMs: 10 * 60_000 } as const;

export interface AnsweredGmail {
  thread(threadId: string): Promise<GmailMsg[]>;
  /** Ids of mail Alex sent to this address after the time (seconds). */
  sentTo(to: string, afterSec: number): Promise<{ id: string }[]>;
}
export interface DraftAnsweredDeps {
  gmail?: AnsweredGmail | null;
  close?: { activities(leadId: string, limit?: number): Promise<CloseActivity[]> } | null;
  slack?: SlackReader | null;
  at?: Pick<HqAirtable, 'list'> | null;
}
export interface DraftAnsweredResult { checked: number; closed: number; reasons: string[] }

const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const tsMs = (ts: string) => Math.round(Number(ts) * 1000) || 0;

/** An outgoing email, text or call in Close (an email still a draft / scheduled is not one). Pure. */
export function isOutgoing(a: Pick<CloseActivity, 'type' | 'direction' | 'status'>): boolean {
  if (a.direction !== 'outgoing') return false;
  if (a.type === 'Email') return !['draft', 'scheduled', 'outbox', 'error'].includes(String(a.status ?? '').toLowerCase());
  return a.type === 'SMS' || a.type === 'Call';
}

/** A message Alex really sent (in Sent, not a draft) after the time. Pure. */
export function gmailAnswered(msgs: Pick<GmailMsg, 'labels' | 'internalMs'>[], sinceMs: number): boolean {
  return msgs.some((m) => m.labels.includes('SENT') && !m.labels.includes('DRAFT') && m.internalMs > sinceMs);
}

async function defaults(db: Db, cfg: Config, deps: DraftAnsweredDeps): Promise<Required<Omit<DraftAnsweredDeps, 'at'>>> {
  let gmail = deps.gmail;
  if (gmail === undefined) {
    const { gmailMailbox, gmailThreadMessages, gmailListIds } = await import('./gmail.js');
    gmail = (await gmailMailbox(db)) ? {
      thread: (t) => gmailThreadMessages(db, cfg, t),
      sentTo: (to, afterSec) => gmailListIds(db, cfg, `in:sent to:${to} after:${afterSec}`, 5),
    } : null;
  }
  let close = deps.close;
  if (close === undefined) {
    if (cfg.closeApiKey) { const { createCloseClient } = await import('../providers/close.js'); close = createCloseClient(cfg.closeApiKey); }
    else close = null;
  }
  let slack = deps.slack;
  if (slack === undefined) {
    const { defaultSlackReader } = await import('./slackWatch.js');
    // The channel list (Airtable) is not needed here: only history, replies and who wrote.
    slack = defaultSlackReader(cfg, deps.at ?? { list: async () => [] } as unknown as Pick<HqAirtable, 'list'>);
  }
  return { gmail: gmail ?? null, close: close ?? null, slack: slack ?? null };
}

/**
 * Close the open draft cards Alex already answered himself. Bounded: 40 cards a run, 14 days back. A card whose
 * system is not connected, or whose check fails, stays as it is.
 */
export async function draftAnsweredWatch(db: Db, cfg: Config, deps: DraftAnsweredDeps = {}, now = new Date()): Promise<DraftAnsweredResult> {
  const out: DraftAnsweredResult = { checked: 0, closed: 0, reasons: [] };
  const rows = (await db.query(
    `SELECT id, channel, payload, created_at FROM hq_chat_sends WHERE status='draft' AND channel IN ('gmail','close','sms','slack') AND created_at > $1 ORDER BY id DESC LIMIT $2`,
    [new Date(now.getTime() - DRAFT_ANSWERED.maxAgeMs), DRAFT_ANSWERED.perRun])).rows as { id: number; channel: string; payload: any; created_at: Date }[];
  if (!rows.length) return out;
  const { gmail, close, slack } = await defaults(db, cfg, deps);

  // Slack: who is Dulcy (same rule as Atlas's watch: listed people, or our own workspace and not a guest; never a bot).
  const dulcyIds = new Set([...cfg.slackApprovers, ...cfg.slackDulcyUsers]);
  const alexIds = new Set(cfg.slackApprovers);
  let team: string | null = null;
  const dulcyPerson = async (m: SlackMessage): Promise<boolean> => {
    if (m.bot || !m.user || !slack) return false;
    if (dulcyIds.has(m.user)) return true;
    team ??= await slack.team().catch(() => '');
    if (m.userTeam && team && m.userTeam !== team) return false;
    const u = await slack.user(m.user).catch(() => null);
    return !!u && !u.bot && !!team && u.teamId === team && !u.guest;
  };

  for (const r of rows) {
    const p = r.payload ?? {};
    const since = new Date(r.created_at).getTime() - DRAFT_ANSWERED.graceMs;
    const to = String(p.to ?? '').trim().toLowerCase();
    let where = '';
    try {
      if (r.channel === 'gmail' && gmail) {
        out.checked++;
        if (p.threadId) { if (gmailAnswered(await gmail.thread(String(p.threadId)), since)) where = 'Gmail'; }
        else if (EMAIL.test(to) && (await gmail.sentTo(to, Math.floor(since / 1000))).length) where = 'Gmail';
      } else if ((r.channel === 'close' || r.channel === 'sms') && (close || gmail)) {
        out.checked++;
        if (close && /^lead_[A-Za-z0-9]+$/.test(String(p.leadId ?? ''))) {
          const hit = (await close.activities(String(p.leadId), 20)).find((a) => isOutgoing(a) && Date.parse(a.at) > since);
          if (hit) where = hit.type === 'SMS' ? 'a text' : hit.type === 'Call' ? 'a call' : 'Close';
        }
        if (!where && r.channel === 'close' && gmail && EMAIL.test(to) && (await gmail.sentTo(to, Math.floor(since / 1000))).length) where = 'Gmail';
      } else if (r.channel === 'slack' && slack && /^[CG][A-Z0-9]{8,}$/.test(String(p.channel ?? ''))) {
        out.checked++;
        const ch = String(p.channel);
        if (p.threadTs) {
          for (const m of await slack.replies(ch, String(p.threadTs), 100)) {
            if (tsMs(m.ts) > since && (await dulcyPerson(m))) { where = 'Slack'; break; }
          }
        }
        if (!where) {
          const top = await slack.history(ch, (since / 1000).toFixed(6), 50);
          if (top.some((m) => !m.bot && alexIds.has(m.user) && tsMs(m.ts) > since)) where = 'Slack';
        }
      }
    } catch (e) {
      out.reasons.push(`#${r.id}: check failed (${String((e as Error).message ?? e).slice(0, 80)})`);
      continue;
    }
    if (!where) continue;
    const done = await db.query(
      `UPDATE hq_chat_sends SET status='cancelled', result=$2, decided_by=$3, decided_at=$4 WHERE id=$1 AND status='draft'`,
      [r.id, `Not sent: Alex already answered in ${where}`, `Alex (answered in ${where})`, now]);
    if (done.rowCount) { out.closed++; out.reasons.push(`#${r.id}: answered in ${where}`); }
  }
  return out;
}
