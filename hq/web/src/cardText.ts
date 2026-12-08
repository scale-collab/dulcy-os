// Approval 2 ("Approve copy + list") as Alex reads it (2026-11-30: "I don't care about any of this. I want
// to see what the scripts are and how many leads we have. That's basically it."). Display only: the stored
// card is never changed. Works on new cards (engine approval2Text: Issue = the leads line + one shortfall
// line, Checked = the copy blocks, Details = the team's notes) and on older cards already in Airtable
// (Checked = "List: …" + ladder lines + "*Email N · Variant M (…)*" blocks + variables + questions; Issue =
// Scribe's note, once just "x"). Pure and import-free: the engine tests load this file as it ships.

/** One variant inside an email block (round 3, 2026-11-30: Email 1 is one block with Variant A and B labelled inside). */
export interface CopyVariant { label: string; subject: string | null; body: string }
export interface CopyEmail { head: string; subject: string | null; body: string; variants?: CopyVariant[] }
/** One funnel line of approval 2 (Alex 2026-11-30 evening: "If you say you have 400 leads, how do I know if it's good or not?"). */
export interface FunnelLine { label: string; text: string; score: '' | 'Good' | 'OK' | 'Low' }
export interface Approval2View {
  /** Atlas's take on the copy and the list, 1-3 sentences (round 3; '' on older cards). */
  take: string;
  /** "Market: ~31,854 matching companies (Check TAM)" ('' when the card does not say). */
  market: string;
  /** "Requirements: Shopify: Required (filter) · Meta pixel: 1,240 of 7,033 companies" (2026-12-02; older cards: "Signals checked: …"); '' when the plan names none. */
  signals: string;
  /** The list funnel: Companies → Contacts → Emails verified → Final leads, each with its score (new cards). */
  funnel: FunnelLine[];
  /** "Goal 7,000 = what the client's inboxes can send in one run" ('' when the card does not say). */
  goal: string;
  /** "545 leads ready (106 direct, 439 generic), all verified Good" (no link; older cards without the funnel). */
  leads: string;
  /** The lead sheet link ('' when none). */
  sheet: string;
  /** One plain warning when the list is short of its goal ('' when it is not). */
  shortfall: string;
  emails: CopyEmail[];
  /** "Details for the team": everything else, one short line each. */
  team: string[];
  /** How many of the team lines are copy questions (Scribe's, brought by Atlas). */
  questions: number;
}

/** Is this Decision card approval 2? */
export function isApproval2(d: { action?: string; title?: string }): boolean {
  return d.action === 'Approve Campaign Copy' || /^Approve copy \+ list/i.test(d.title ?? '');
}

const HEAD = /^\*(Email\s+\d+[^*]*)\*(.*)$/;
const TAIL = /^(?:\*Variables[^*]*\*|⚠️ Still flagged:|Questions for you:)/;
const num = (s: string) => Number(String(s).replace(/,/g, ''));
const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
const words = (s: string) => s.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
const trimBlank = (ls: string[]) => { let a = 0, b = ls.length; while (a < b && !ls[a].trim()) a++; while (b > a && !ls[b - 1].trim()) b--; return ls.slice(a, b); };

/** "Email 1 · Variant 1 (A - 2 creators for {COMPANY} (tests offer))" → "Email 1 · Variant A · tests offer". */
function cleanHead(head: string): string {
  const m = /^Email\s+(\d+)\s*·\s*Variant\s+(\d+|[A-J])\s*(?:\((.*)\))?\s*(.*)$/.exec(head.trim());
  if (!m) return head.trim();
  const letter = /^\d+$/.test(m[2]) ? String.fromCharCode(64 + Number(m[2])) : m[2];
  const angle = (m[3] ?? '').trim();
  const tests = /\(tests ([^()]+)\)\s*$/i.exec(angle)?.[1]?.trim();
  const what = m[4]?.trim().replace(/^·\s*/, '') || (tests ? `tests ${tests}` : angle.replace(/^[A-J]\s*[-–:]\s*/, '').trim());
  return `Email ${m[1]} · Variant ${letter}${what ? ` · ${what}` : ''}`;
}

/**
 * Shortfall line from an old card's ladder lines and its lead count. Never "this market only has N" (Alex
 * 2026-11-30 evening): an old card cannot show the market was really used up, so it says how far short it is.
 */
function oldShortfall(lines: string[], leads: number | null): string {
  const all = lines.join('\n');
  const goal = num(/short of the ([\d,]+) goal/i.exec(all)?.[1] ?? /Goal: ([\d,]+)\+/.exec(all)?.[1] ?? /can send ~([\d,]+) leads/.exec(all)?.[1] ?? 'NaN');
  if (!(goal > 0) || leads === null || leads >= goal) return '';
  return `⚠️ Short of goal by ${fmt(goal - leads)}${/said no/i.test(all) ? ': you said no to a bigger list' : ''}.`;
}
/** Where an old card's goal came from, in Alex's words ("where did you get a 7,000 goal from?"). */
function oldGoal(lines: string[]): string {
  const all = lines.join('\n');
  const cap = /can send ~([\d,]+) leads/.exec(all)?.[1];
  if (cap) return `Goal ${cap} = what the client's inboxes can send in one run`;
  const test = /Goal: ([\d,]+)\+/.exec(all)?.[1];
  if (test) return `Goal ${test}+ = ${num(test) > 2000 ? 'the size in the plan' : 'the minimum for a new industry test'}`;
  return '';
}
/** An approval 2 card posted earlier on 2026-11-30 said "this market only has N": the same line, honest. */
function honestShort(line: string): string {
  const m = /^⚠️ Short of the ([\d,]+) goal: (?:this market only has ([\d,]+)|you said no to a bigger list, so it stays at ([\d,]+)|([\d,]+) leads so far)/.exec(line);
  if (!m) return line;
  const goal = num(m[1]); const leads = num(m[2] ?? m[3] ?? m[4]);
  return `⚠️ Short of goal by ${fmt(goal - leads)}${m[3] ? ': you said no to a bigger list' : ''}.`;
}
const FUNNEL = /^(Companies|Contacts|Emails verified|Final leads):\s*(.*)$/;
/** A variant label line inside an email block: "Variant A · tests offer". */
const VARIANT = /^Variant\s+[A-J](?:\s*·\s*.*)?$/;
/**
 * Older cards hold one block per variant ("Email 1 · Variant A · tests offer", "Email 1 · Variant B · …"): grouped into
 * one "Email 1" block with the variants inside, as new cards are (Alex 2026-11-30, round 3). Pure.
 */
function groupVariants(emails: CopyEmail[]): CopyEmail[] {
  const out: CopyEmail[] = [];
  for (const e of emails) {
    const m = /^(Email\s+\d+)\s*·\s*(Variant\s+[A-J].*)$/.exec(e.head);
    if (!m) { out.push(e); continue; }
    const last = out.at(-1);
    const v = { label: m[2].trim(), subject: e.subject, body: e.body };
    if (last && last.head === m[1] && last.variants) last.variants.push(v);
    else out.push({ head: m[1], subject: null, body: '', variants: [v] });
  }
  return out;
}

/** The card as leads / shortfall / emails / team notes; null when the text has no email blocks (render as before). */
export function approval2View(issue: string, checked: string, details = ''): Approval2View | null {
  const lines = String(checked ?? '').replace(/\r\n?/g, '\n').split('\n');
  const first = lines.findIndex((l) => HEAD.test(l.trim()));
  if (first < 0) return null;
  const team: string[] = [];
  const funnel: FunnelLine[] = [];
  let leads = '', sheet = '', shortfall = '', goal = '', take = '', market = '', signals = '', leadCount: number | null = null;

  // Issue: new cards hold the funnel, the goal and the shortfall; earlier ones the leads line; old ones Scribe's note (or a stray "x").
  for (const raw of String(issue ?? '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean)) {
    const f = FUNNEL.exec(raw);
    if (f) {
      let rest = f[2];
      const s = /\s*·\s*Sheet:\s*(https?:\/\/\S+)\s*$/.exec(rest);
      if (s) { sheet = s[1]; rest = rest.slice(0, s.index); }
      const sc = /\s*·\s*(Good|OK|Low)\s*$/.exec(rest);
      if (sc) rest = rest.slice(0, sc.index);
      funnel.push({ label: f[1], text: rest.trim(), score: (sc?.[1] ?? '') as FunnelLine['score'] });
      continue;
    }
    if (/^Atlas's take:/.test(raw)) { take = raw.replace(/^Atlas's take:\s*/, ''); continue; }
    if (/^Market:/.test(raw)) { market = raw; continue; }
    if (/^(?:Requirements|Signals checked):/.test(raw)) { signals = raw; continue; }
    if (/^Goal\b/.test(raw)) { goal = raw; continue; }
    if (/^(?:⚠️ Short of goal by|List still growing)/.test(raw)) { shortfall = raw; continue; }
    const ready = /^([\d,]+) leads ready\b/.exec(raw);
    if (ready) {
      const s = /\s*·\s*Sheet:\s*(https?:\/\/\S+)\s*$/.exec(raw);
      leads = s ? raw.slice(0, s.index).trim() : raw; sheet = s?.[1] ?? ''; leadCount = num(ready[1]);
    } else if (/^Leads: UNKNOWN/.test(raw)) leads = raw;
    else if (/^⚠️ Short of the/.test(raw)) shortfall = honestShort(raw);
    else if (words(raw) >= 4) team.push(`Copy note (Scribe): ${raw}`);
  }

  // Old cards: the list line and the ladder lines before the first email.
  const pre = lines.slice(0, first).map((l) => l.trim()).filter(Boolean);
  for (const l of pre) {
    const m = /^List: ([\d,]+) leads \(([\d,]+) direct, ([\d,]+) generic; ([\d,]+) good, ([\d,]+) risky emails\)/.exec(l);
    if (m) {
      const [n, d, g, good, risky] = m.slice(1).map(num);
      if (!leads) { leads = `${fmt(n)} leads ready (${fmt(d)} direct, ${fmt(g)} generic), ${good >= n ? 'all verified Good' : `${fmt(good)} verified Good`}`; leadCount = n; }
      if (!sheet) sheet = /Sheet: (https?:\/\/\S+)/.exec(l)?.[1] ?? '';
      void risky;
    }
    // The ladder lines (goal, measured yield, TAM used up, provider tips and costs) are dropped (Alex 2026-11-30:
    // "no garbage lines"); only the one shortfall line below comes from them.
  }
  if (!shortfall && pre.length) shortfall = oldShortfall(pre, leadCount);
  if (!goal && pre.length) goal = oldGoal(pre);

  // The emails, then the tail (variables, flags, questions) to the team notes.
  const emails: CopyEmail[] = [];
  type Open = { head: string; subject: string | null; body: string[]; variants: { label: string; subject: string | null; body: string[] }[] };
  let cur: Open | null = null;
  let tail = false;
  const close = () => {
    const o = cur as Open | null;
    if (o) emails.push(o.variants.length
      ? { head: o.head, subject: null, body: '', variants: o.variants.map((v) => ({ label: v.label, subject: v.subject, body: trimBlank(v.body).join('\n') })) }
      : { head: o.head, subject: o.subject, body: trimBlank(o.body).join('\n') });
    cur = null;
  };
  for (const line of lines.slice(first)) {
    const t = line.trim();
    const h = !tail ? HEAD.exec(t) : null;
    if (h) {
      close();
      const rest = h[2].trim();
      let head = cleanHead(h[1]); let subject: string | null = null;
      // Old follow-up heads: "*Email 2* (same thread) · purpose" / "*Email 2* (subject: x) · purpose".
      const r = /^\((same thread|subject:\s*(.*?))\)\s*(?:·\s*(.*))?$/.exec(rest);
      if (r) { if (r[1] === 'same thread') head += ' · same thread'; else subject = r[2] ?? ''; if (r[3]?.trim()) team.push(`${head.replace(/ · same thread$/, '')} purpose: ${r[3].trim()}`); }
      cur = { head, subject, body: [], variants: [] };
      continue;
    }
    if (!tail && TAIL.test(t)) { close(); tail = true; }
    if (tail) {
      if (!t || /^\*Variables[^*]*\*$/.test(t)) continue;
      const q = /^Questions for you:\s*(.*)$/.exec(t);
      if (q) { for (const x of q[1].split(/\s+·\s+/).map((s) => s.trim()).filter(Boolean)) team.push(`Copy question: ${x}`); continue; }
      team.push(t);
      continue;
    }
    if (!cur) continue;
    const c: Open = cur;
    // Round 3: "Variant A · tests offer" inside an "Email N" block opens a variant (its own subject and body).
    const vm = !/·\s*Variant\b/.test(c.head) ? VARIANT.exec(t) : null;
    if (vm && (c.variants.length || !c.body.some((b) => b.trim()))) { c.variants.push({ label: vm[0].trim(), subject: null, body: [] }); continue; }
    const into = c.variants.at(-1) ?? c;
    if (into.subject === null && !into.body.some((b) => b.trim()) && /^Subject:\s*/.test(t)) { into.subject = t.replace(/^Subject:\s*/, ''); continue; }
    into.body.push(line.replace(/\s+$/, ''));
  }
  close();

  // New cards keep the team notes in Details (one per line; record ids last).
  for (const l of String(details ?? '').replace(/\r\n?/g, '\n').split('\n').map((x) => x.trim()).filter(Boolean)) if (!team.includes(l)) team.push(l);
  return { take, market, signals, funnel, goal, leads, sheet, shortfall, emails: groupVariants(emails), team, questions: team.filter((l) => /^(?:Copy question|Question from Scribe):/.test(l)).length };
}

// ---------- Approval 1 ("Approve campaign plan"), Alex 2026-11-30 evening: "should be simple and explain where it
// wants to go… where it is that we're going." New cards: Issue = where we're going · who · offer · proof · why this
// market (3 bullets) · list goal · 2 angles; Checked = the first 100 companies (and questions); Details = the rest.
// Older cards (Issue with "Your brief", "Results so far", Client/Market lines; Checked with Move / Why / 15 bullets)
// keep only the plan's facts on the card; the brief echo, past results and the SOP reasoning go to the team details. ----------

export interface Approval1View {
  /** Atlas's take: why it will work (2026-11-30 thesis cards; '' on older cards). */
  take: string;
  /** The plan, one labelled fact per line (shown as sections, never collapsed). */
  plan: string;
  /** The first 100 companies and Atlas's questions. */
  checked: string;
  /** "Details for the team". */
  team: string[];
}

export function isApproval1(d: { action?: string; title?: string }): boolean {
  return d.action === 'Approve Campaign Plan' || /^Approve campaign plan/i.test(d.title ?? '');
}

/** The plan lines an older card keeps on its face. */
const A1_KEEP = /^(?:What we learned|Where we're going|Campaign thesis|Who we're going after|Market opportunity|What success looks like|List|Who|Market|Offer|Proof|Why this market|List goal|Signals checked|Requirements|Angle [A-J](?: \([^)]*\))?):/;
const linesOf = (t: string) => String(t ?? '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);

/** Approval 1 as plan / checked / team details. Pure. */
export function approval1View(issue: string, checked: string, details = ''): Approval1View {
  const all = linesOf(issue);
  // The campaign thesis (Alex 2026-11-30): Atlas's take on top, then the thesis sections.
  const take = (all.find((l) => /^Atlas's take:/.test(l)) ?? '').replace(/^Atlas's take:\s*/, '');
  const iss = all.filter((l) => !/^Atlas's take:/.test(l));
  const extra = linesOf(details);
  if (/^(?:What we learned|Where we're going):/.test(iss[0] ?? '')) return { take, plan: iss.join('\n'), checked: linesOf(checked).join('\n'), team: extra };
  const plan: string[] = [], team: string[] = [];
  // "Angle B (tests pain point): Empty seats" → "Angle B: Empty seats (tests pain point)": a short label, one row per angle.
  for (const l of iss) (A1_KEEP.test(l) ? plan : team).push(l.replace(/^(Angle [A-J]) \((tests [^)]*)\):\s*(.*)$/, '$1: $3 ($2)'));
  if (!plan.length) plan.push(...team.splice(0, Math.min(6, team.length)));
  const keep: string[] = [];
  let inQuestions = false;
  for (const l of linesOf(checked)) {
    if (/^First 100 companies:/.test(l)) { keep.push(l); inQuestions = false; continue; }
    if (/^Questions? for you:/.test(l)) { keep.push(l); inQuestions = true; continue; }
    if (inQuestions && /^[-*•]\s/.test(l)) { keep.push(l); continue; }
    inQuestions = false;
    team.push(l);
  }
  return { take, plan: plan.join('\n'), checked: keep.join('\n'), team: [...team, ...extra] };
}

// ---------- Any card's Issue / Checked text (Alex 2026-11-30: "any time it creates one of these issues and
// checks, it needs to be bullet pointed", short meaningful bullets, never "subject line is a bullet, first
// name is a bullet"). Email copy inside a card (a "Subject:" line and its body, or an "*Email N …*" block)
// is one readable block with its paragraphs; everything else is bullets. ----------

export type CardSegment = { kind: 'bullets'; text: string } | { kind: 'email'; email: CopyEmail };

/** A bold header line that opens an email: "*Email 2 · same thread*", "*Follow-up draft (…)*". */
const EMAIL_HEAD = /^\*(Email\s+\d+[^*]*|Follow-up draft[^*]*)\*:?\s*(.*)$/i;
const SUBJECT = /^\*?Subject:\*?\s*(.*)$/i;
/** A line that ends an email body: another bold header on its own, a flag or a question line. */
const STOP = /^(?:\*[^*]+\*:?$|⚠️|Questions? for you:|Question from Scribe:)/;

/** The text as bullet runs and email blocks, in order. Pure. */
export function cardSegments(text: string): CardSegment[] {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out: CardSegment[] = [];
  let bullets: string[] = [];
  const flush = () => { const t = bullets.join('\n').trim(); if (t) out.push({ kind: 'bullets', text: t }); bullets = []; };
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    const h = EMAIL_HEAD.exec(t);
    const s = SUBJECT.exec(t);
    // An email starts at a bold email header, or at a "Subject:" line with a body under it.
    if (h || (s && lines.slice(i + 1).some((l) => l.trim()))) {
      flush();
      let head = h ? cleanHead(h[1]) : '';
      let subject: string | null = null;
      if (h) {
        const r = /^\((same thread|subject:\s*(.*?))\)/i.exec(h[2].trim());
        if (r) { if (/same thread/i.test(r[1])) head += ' · same thread'; else subject = r[2] ?? ''; }
        i++;
        while (i < lines.length && !lines[i].trim()) i++;
        const s2 = i < lines.length ? SUBJECT.exec(lines[i].trim()) : null;
        if (s2 && subject === null) { subject = s2[1]; i++; }
      } else { subject = s![1]; i++; }
      const body: string[] = [];
      while (i < lines.length) {
        const u = lines[i].trim();
        if (EMAIL_HEAD.test(u) || (SUBJECT.test(u) && body.some((b) => b.trim())) || STOP.test(u)) break;
        body.push(lines[i].replace(/\s+$/, '')); i++;
      }
      out.push({ kind: 'email', email: { head, subject, body: trimBlank(body).join('\n') } });
      continue;
    }
    bullets.push(lines[i]); i++;
  }
  flush();
  return out;
}

/** A list longer than BULLETS_COLLAPSE shows BULLETS_SHOWN bullets, then "Show N more" (a short card shows all). */
export const BULLETS_SHOWN = 6;
export const BULLETS_COLLAPSE = 8;

/** A copy-change card (Alex 2026-12-08: "any copy should just use the format of the normal campaign process card"). */
export interface CopyChangeView { rest: string; campaigns: { name: string; emails: CopyEmail[] }[] }
/**
 * A Run Change card whose Checked holds "### <campaign>" sections of email blocks (engine campaign/copyCard.ts):
 * the agent's own text before them, then each campaign's emails parsed like approval 2. null when there are none. Pure.
 */
export function copyChangeView(checked: string): CopyChangeView | null {
  const lines = String(checked ?? '').replace(/\r\n?/g, '\n').split('\n');
  const starts = lines.map((l, i) => (/^### /.test(l.trim()) ? i : -1)).filter((i) => i >= 0);
  if (!starts.length) return null;
  const campaigns: CopyChangeView['campaigns'] = [];
  starts.forEach((s, k) => {
    const body = lines.slice(s + 1, starts[k + 1] ?? lines.length).join('\n');
    const v = approval2View('', body);
    if (v?.emails.length) campaigns.push({ name: lines[s].trim().replace(/^###\s*/, ''), emails: v.emails });
  });
  return campaigns.length ? { rest: lines.slice(0, starts[0]).join('\n').trim(), campaigns } : null;
}
