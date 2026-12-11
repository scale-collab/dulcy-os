// Dulcy HQ: the 9 active agents (Alex, 2026-11-24), what each does, who it reports to, which
// engine jobs are its runs, and which Decisions pile its decisions go in (the same piles as the
// Airtable Daily Run deck).
// Org chart (RULES 2026-11-30 "Org chart: who reports to whom"): Ada reports to Alex; Atlas, Riley, Cole, Ledger and
// Sienna report to Ada; Scout, Scribe and Echo report to Atlas. company/org-chart.md is generated from this file
// (orgChartMarkdown; test/orgChart.test.ts fails when they drift).

export const AGENT_NAMES = ['Ada', 'Atlas', 'Scribe', 'Scout', 'Echo', 'Riley', 'Cole', 'Ledger', 'Sienna'] as const;
export type AgentName = (typeof AGENT_NAMES)[number];

export interface AgentInfo {
  name: AgentName;
  role: string;
  /** One line: what it does. */
  does: string;
  reportsTo: AgentName | 'Alex';
  manages: AgentName[];
  /** Peers it hands work to or gets work from most (not its boss or its reports). */
  worksWith: AgentName[];
  /** Skill file (under KNOWLEDGE_DIR) used as the chat system prompt. */
  skill: string;
  /** Money and content are owner-only (Alex, 2026-11-25): members do not see this agent, its reports or chats. */
  ownerOnly?: boolean;
}

export const AGENTS: Record<AgentName, AgentInfo> = {
  Ada: { name: 'Ada', role: 'COO', does: 'Runs the team: routes work to one owner, writes the morning brief, checks every agent did its job.', reportsTo: 'Alex', manages: ['Atlas', 'Riley', 'Cole', 'Ledger', 'Sienna'], worksWith: [], skill: 'skills/ada-router/SKILL.md' },
  Atlas: { name: 'Atlas', role: 'Client success + campaigns', does: 'Leads every client account and campaign: health, next campaign, bounce and inbox fixes.', reportsTo: 'Ada', manages: ['Scribe', 'Scout', 'Echo'], worksWith: ['Riley', 'Cole', 'Ledger'], skill: 'skills/atlas-campaign-operator/SKILL.md' },
  Scribe: { name: 'Scribe', role: 'Copy and offers', does: 'Writes campaign copy and offers from real client facts, for review only.', reportsTo: 'Atlas', manages: [], worksWith: ['Scout', 'Echo'], skill: 'skills/scribe-cold-email-copywriter/SKILL.md' },
  Scout: { name: 'Scout', role: 'Lead lists', does: 'Builds and checks lead lists: ICP, sources, fit, verification.', reportsTo: 'Atlas', manages: [], worksWith: ['Scribe'], skill: 'skills/scout-lead-list-builder/SKILL.md' },
  Echo: { name: 'Echo', role: 'Inbox', does: 'Turns prospect replies into booked calls: drafts every reply for approval.', reportsTo: 'Atlas', manages: [], worksWith: ['Scribe', 'Cole'], skill: 'skills/echo-reply-handling/SKILL.md' },
  Riley: { name: 'Riley', role: 'Automation and fixes', does: 'Watches the systems, finds why things break and prepares the fix for your OK.', reportsTo: 'Ada', manages: [], worksWith: ['Atlas', 'Echo', 'Sienna'], skill: 'skills/riley-systems-repair/SKILL.md' },
  Cole: { name: 'Cole', role: 'Sales', does: 'Reviews your sales calls: score, 3 fixes with better lines, a follow-up draft.', reportsTo: 'Ada', manages: [], worksWith: ['Echo', 'Atlas', 'Ledger'], skill: 'skills/cole-sales-closing/SKILL.md' },
  Ledger: { name: 'Ledger', role: 'Accountant', does: 'Money report, purchase yes/no, Xero reconciliation checks, payroll (a one-tap Wise card) and money tasks (marks them done).', reportsTo: 'Ada', manages: [], worksWith: ['Cole', 'Atlas'], skill: 'skills/ledger-finance/SKILL.md', ownerOnly: true },
  Sienna: { name: 'Sienna', role: 'Content', does: 'Finds video ideas with real demand and writes the scripts. Posts nothing.', reportsTo: 'Ada', manages: [], worksWith: ['Riley'], skill: 'skills/sienna-social-content/SKILL.md', ownerOnly: true },
};

/** Who to go to, in order, when the agent is stuck: its boss, their boss, … up to Alex. */
export function escalationChain(agent: AgentName): (AgentName | 'Alex')[] {
  const out: (AgentName | 'Alex')[] = [];
  let at: AgentName | 'Alex' = AGENTS[agent].reportsTo;
  while (at !== 'Alex' && !out.includes(at)) { out.push(at); at = AGENTS[at].reportsTo; }
  out.push('Alex');
  return out;
}

const names = (xs: string[]) => (xs.length ? xs.join(', ') : 'none');
/** "You report to X. Your reports: Y. You work with: Z. Escalate to X, then Ada, then Alex." Pure. */
export function orgLine(agent: AgentName): string {
  const a = AGENTS[agent];
  const chain = escalationChain(agent);
  return `You report to ${a.reportsTo}. Your reports: ${names(a.manages)}. You work with: ${names(a.worksWith)}. Escalate to ${chain.join(', then ')}.`;
}

/** The whole team, one line each, with who each reports to (the chat's Team block). Pure. */
export function teamRoster(): string {
  return AGENT_NAMES.map((n) => `- ${n} (${AGENTS[n].role}, reports to ${AGENTS[n].reportsTo}): ${AGENTS[n].does}`).join('\n');
}

/** company/org-chart.md, generated from AGENTS (test/orgChart.test.ts writes it with UPDATE_ORG_CHART=1). Pure. */
export function orgChartMarkdown(): string {
  const tree = (n: AgentName | 'Alex', depth: number): string[] => {
    const kids = n === 'Alex' ? AGENT_NAMES.filter((a) => AGENTS[a].reportsTo === 'Alex') : AGENTS[n].manages;
    const label = n === 'Alex' ? 'Alex (owner)' : `${n} (${AGENTS[n].role})`;
    return [`${'  '.repeat(depth)}- ${label}`, ...kids.flatMap((k) => tree(k, depth + 1))];
  };
  return ['# Dulcy org chart',
    '',
    'Generated from `engine/src/hq/agents.ts` (do not edit by hand: change agents.ts, then run `UPDATE_ORG_CHART=1 npx tsx --test test/orgChart.test.ts` in `engine/`). Source rule: `rules/RULES.md` → "Org chart: who reports to whom" (Alex, 2026-11-30).',
    '',
    '## Who reports to whom',
    ...tree('Alex', 0),
    '',
    '## Each agent',
    '',
    '| Agent | Role | Reports to | Reports | Works with | Escalates to |',
    '|---|---|---|---|---|---|',
    ...AGENT_NAMES.map((n) => { const a = AGENTS[n]; return `| ${n} | ${a.role} | ${a.reportsTo} | ${names(a.manages)} | ${names(a.worksWith)} | ${escalationChain(n).join(' → ')} |`; }),
    '',
  ].join('\n');
}

/** Agents only the owner sees (money: Ledger; content: Sienna). */
export const OWNER_ONLY: string[] = Object.values(AGENTS).filter((a) => a.ownerOnly).map((a) => a.name);

export const isAgent = (x: unknown): x is AgentName => typeof x === 'string' && (AGENT_NAMES as readonly string[]).includes(x);

/** Accepts "ada", "Ada", "ADA". */
export function agentByName(x: string): AgentName | null {
  const n = String(x ?? '').trim().toLowerCase().replace(/^sean$/, 'echo');
  return AGENT_NAMES.find((a) => a.toLowerCase() === n) ?? null;
}

/**
 * Which agent an engine job belongs to, by its kind. sean.*, reply.*, echo.*, decision.send_reply → Echo;
 * atlas.*, campaign.*, bounce.*, account.* → Atlas; scribe.* → Scribe; leadlist.* → Scout;
 * riley.* → Riley; ledger.* → Ledger; cole.* → Cole; sienna.* → Sienna; ada.* and hq.* → Ada.
 */
export function agentForJob(kind: string): AgentName | null {
  const k = String(kind ?? '');
  const p = k.split('.')[0];
  if (p === 'sean' || p === 'reply' || p === 'echo' || k === 'decision.send_reply' || k === 'calendar.book' || k === 'inbox.reconcile') return 'Echo';
  if (p === 'atlas' || p === 'campaign' || p === 'bounce' || p === 'account') return 'Atlas';
  if (p === 'scribe') return 'Scribe';
  if (p === 'leadlist') return 'Scout';
  if (p === 'riley') return 'Riley';
  if (p === 'ledger') return 'Ledger';
  if (p === 'cole') return 'Cole';
  if (p === 'sienna') return 'Sienna';
  if (p === 'ada' || p === 'hq') return 'Ada';
  return null;
}

/** SQL LIKE patterns for an agent's job kinds (the inverse of agentForJob). */
export function jobPatternsFor(agent: AgentName): string[] {
  switch (agent) {
    case 'Echo': return ['sean.%', 'reply.%', 'echo.%', 'decision.send_reply', 'inbox.reconcile'];
    case 'Atlas': return ['atlas.%', 'campaign.%', 'bounce.%', 'account.%'];
    case 'Scribe': return ['scribe.%'];
    case 'Scout': return ['leadlist.%'];
    case 'Riley': return ['riley.%'];
    case 'Ledger': return ['ledger.%'];
    case 'Cole': return ['cole.%'];
    case 'Sienna': return ['sienna.%'];
    case 'Ada': return ['ada.%', 'hq.%'];
  }
}

/**
 * The Decisions piles (Alex, 2026-11-27: no "Other"). Money (Ledger) and Content (Sienna) are
 * owner-only: members never get those piles.
 */
// Same order as the team (Team / Chat): Ada, Atlas·Scribe·Scout, Echo, Riley, Cole, Ledger, Sienna (Alex 2026-11-27).
export const PILES = ['Orchestrator', 'Campaigns', 'Replies', 'Fixes', 'Sales', 'Money', 'Content'] as const;
export type Pile = (typeof PILES)[number];
export const OWNER_PILES: readonly Pile[] = ['Money', 'Content'];
/** The piles this person sees, in order. */
/**
 * A member's piles (Josh 2026-12-01: "only Ada's and Echo's cards"): Ada's (Orchestrator) and Echo's (Replies, which
 * HQ shows as one "replies waiting in the Inbox" line). Campaigns, Fixes and Sales are Alex's.
 */
export const MEMBER_PILES: readonly Pile[] = ['Orchestrator', 'Replies'];
export const pilesFor = (owner: boolean): Pile[] => PILES.filter((p) => (owner ? true : MEMBER_PILES.includes(p)));

/**
 * Echo → Replies; Atlas, Scribe, Scout → Campaigns; Riley → Fixes; Ledger → Money; Cole → Sales;
 * Sienna → Content; Ada (and a decision with no known agent: Ada routes it) → Orchestrator.
 */
export function pileFor(agent: string): Pile {
  const a = String(agent ?? '').trim();
  if (a === 'Echo') return 'Replies';
  if (a === 'Atlas' || a === 'Scribe' || a === 'Scout') return 'Campaigns';
  if (a === 'Riley') return 'Fixes';
  if (a === 'Ledger') return 'Money';
  if (a === 'Cole') return 'Sales';
  if (a === 'Sienna') return 'Content';
  return 'Orchestrator';
}
