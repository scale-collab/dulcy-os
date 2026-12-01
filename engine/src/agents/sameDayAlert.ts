// Same-day call requests go to the CLIENT (Alex 2026-12-01: "a prospect asking for a same-day call is routed to the
// client, not the inbox manager"). When the AI replier's same-day alerts are on and the default owner is the client (the
// default), Echo's draft run tells the client at once, through the client notification path the portal already uses:
//   - one Client Notifications row (Type Lead): the portal's notification list shows it (n8n's portal summary too);
//   - one message in the client's own Slack channel (Workspace IDs → Slack Channel), posted by the Dulcy bot.
// It never calls or emails the prospect; Echo's reply still waits for a person (or the client's own send mode).
// Once per prospect message (the draft run's step key), only for a message that plainly asks to talk today.
import type { Config } from '../config.js';
import type { AirtableClient } from '../providers/airtable.js';
import { createSlackClient } from '../providers/slack.js';
import { ownWords } from './laterFollowup.js';

const WORKSPACES = 'tblcjRBGJEWh5KgOt';
const NOTIFICATIONS = 'tblwJK1VB7affamrz';
const NOTE = { title: 'fldiwUMk8RoJFV4wJ', message: 'fldqpuxQEANRIdb4C', client: 'fld42VOgZrdKqcVM8', type: 'fldByGNugWy5XO0Br' } as const;
/** Dulcy's own Workspace IDs record: no client portal (its alerts go to its Slack channel only). */
const DULCY_WS = 'recJx0WwHsdsvcVIN';

/** Words that mean "today" in the prospect's own message (not the quoted history). */
const TODAY = /\b(?:today|this (?:morning|afternoon|evening)|tonight|right now|asap|as soon as possible|in (?:an|the next) (?:hour|couple (?:of )?hours)|later today|now if you can)\b/i;
const STOP = /\b(?:unsubscribe|stop emailing|remove me|not interested)\b/i;

/** The prospect plainly asks for a call today (Echo's flag AND their own words). Conservative. Pure. */
export function wantsSameDay(flag: boolean, prospectText: string): boolean {
  const own = ownWords(prospectText);
  return flag === true && TODAY.test(own) && !STOP.test(own);
}

/** Who gets the alert: the client unless the replier's default owner names someone else. Pure. */
export function sameDayToClient(s: { alerts: boolean; owner: string }): boolean {
  return s.alerts && (!s.owner.trim() || /\bclient\b/i.test(s.owner));
}

/** The alert text (no internal names, nothing the client can't act on). Pure. */
export function sameDayText(x: { prospect: string; company: string; email: string; phone: string; latest: string }): { title: string; message: string } {
  const who = [x.prospect, x.company && `at ${x.company}`].filter(Boolean).join(' ') || 'A prospect';
  const said = ownWords(x.latest).replace(/\s+/g, ' ').trim().slice(0, 400);
  const reach = [x.email, x.phone].filter(Boolean).join(' · ');
  return {
    title: `Same-day call request: ${who}`.slice(0, 200),
    message: `${who} wants to talk today.${said ? `\nTheir message: "${said}"` : ''}${reach ? `\nReach them: ${reach}` : ''}\nIf you can take the call today, reach out to them directly. Our reply to them is being handled as usual.`,
  };
}

/** Tell the client now: one portal notification + one Slack message. Never throws; says what happened. */
export async function alertClient(cfg: Pick<Config, 'slackBotToken' | 'slackBaseUrl'>, at: Pick<AirtableClient, 'get' | 'create'>, wsRec: string, x: Parameters<typeof sameDayText>[0], fetchImpl?: typeof fetch): Promise<{ portal: boolean; slack: boolean; why: string }> {
  const t = sameDayText(x);
  let portal = false, slack = false;
  const why: string[] = [];
  if (!/^rec[A-Za-z0-9]{14}$/.test(wsRec)) return { portal, slack, why: 'no client record on the thread' };
  if (wsRec !== DULCY_WS) {
    try { await at.create(NOTIFICATIONS, { [NOTE.title]: t.title, [NOTE.message]: t.message, [NOTE.client]: [wsRec], [NOTE.type]: 'Lead' }); portal = true; }
    catch (e) { why.push(`portal notification not saved: ${String((e as Error).message ?? e).slice(0, 120)}`); }
  }
  try {
    const ws = await at.get(WORKSPACES, wsRec, ['Slack Channel']);
    const channel = /\b([CG][A-Z0-9]{8,})\b/.exec(String(ws?.fields['Slack Channel'] ?? ''))?.[1] ?? '';
    if (!channel) why.push('no Slack channel on the client record');
    else if (!cfg.slackBotToken) why.push('no Slack bot token on the server');
    else { await createSlackClient({ token: cfg.slackBotToken, baseUrl: cfg.slackBaseUrl, fetchImpl, timeoutMs: 15_000 }).post(channel, `:telephone_receiver: *${t.title}*\n${t.message}`); slack = true; }
  } catch (e) { why.push(`Slack not posted: ${String((e as Error).message ?? e).slice(0, 120)}`); }
  return { portal, slack, why: why.join('; ') };
}
