// A reply that needs Alex → the right agent tells him in HQ chat, with the draft (Alex 2026-11-30: "with ChatGPT,
// anytime something important came into my email I got a notification saying 'hey, they said this, I drafted a reply
// for you', or 'this happened but it needs you'"). Called by Echo (sean.ts) when a reply needs Alex's input (ask_alex:
// a question Echo must not answer alone, e.g. "Nick at ProTech: can we change something before signing?") or says they
// are ready to sign. Dulcy's own prospects (Dulcy's workspace: Alex's sales) come from Cole; clients' from Echo.
// Nothing is sent: the message carries Echo's draft and the Decision card (Approve / Request changes / Reject).
import type { Db } from '../db/pool.js';
import { agentMessageSafe, type PostedMessage } from '../hq/agentMessages.js';
import { ownWords } from '../hq/urgentQueue.js';

export interface ReplyFacts {
  emailsRec: string; replyAt: string; who: string; client: string; campaign: string; latest: string; theySaid: string;
  action: 'reply' | 'ask_alex'; question: string; draft: string; ready: boolean; decisionId: string; wsRec: string;
}

const quote = (t: string) => t.split('\n').map((l) => `> ${l}`).join('\n');

/** Who tells Alex: Cole for Dulcy's own prospects (his sales), Echo for a client's. Pure. */
export const tellerFor = (wsRec: string, dulcyWs: string) => (wsRec && wsRec === dulcyWs ? 'Cole' : 'Echo');

/** The chat message: who, what they said, the campaign, what is needed, and the draft. Pure. */
export function replyMessage(f: ReplyFacts): string {
  const said = ownWords(f.latest).replace(/\n{3,}/g, '\n\n').trim().slice(0, 700) || f.theySaid;
  const where = [f.client && `${f.client} campaign`, f.campaign && `"${f.campaign}"`].filter(Boolean).join(' ');
  const need = f.ready
    ? `**They're ready to sign:** they need the contract and onboarding next.${f.action === 'ask_alex' && f.question ? ` I also need you for the reply: ${f.question}` : ''}`
    : `**Needs you:** ${f.question || 'I need your input before this reply goes.'}`;
  return [
    `**${f.who}**${where ? ` (${where})` : ''} replied:`,
    quote(said || '(no text)'),
    need,
    f.draft ? `My suggested reply (nothing is sent until you approve it${f.decisionId ? ' in the card below' : ''} or in the Inbox):\n${quote(f.draft.trim().slice(0, 1500))}` : 'No draft yet: tell me what to say and I\'ll write it.',
  ].join('\n\n');
}

/** Post it (never throws). */
export async function tellAlexAboutReply(db: Db, f: ReplyFacts, now = new Date()): Promise<PostedMessage[]> {
  const { DULCY_WS } = await import('../hq/salesInsights.js');
  return agentMessageSafe(db, tellerFor(f.wsRec, DULCY_WS), replyMessage(f), {
    kind: 'needs_you', push: 'client', thread: 'new', link: `thread/${f.emailsRec}`,
    title: `${f.who}: ${f.theySaid || (f.ready ? 'ready to sign' : 'needs you')}`.slice(0, 80),
    ...(f.decisionId ? { card: f.decisionId } : {}), dedupeKey: `reply-needs-alex:${f.emailsRec}:${f.replyAt}`,
  }, now);
}
