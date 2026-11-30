// Approval 2 ("Approve copy + list") as Alex reads it (2026-11-30: "I don't care about any of this. I want
// to see what the scripts are and how many leads we have. That's basically it."). Display only: the stored
// card is never changed. Works on new cards (engine approval2Text: Issue = the leads line + one shortfall
// line, Checked = the copy blocks, Details = the team's notes) and on older cards already in Airtable
// (Checked = "List: …" + ladder lines + "*Email N · Variant M (…)*" blocks + variables + questions; Issue =
// Scribe's note, once just "x"). Pure and import-free: the engine tests load this file as it ships.

export interface CopyEmail { head: string; subject: string | null; body: string }
export interface Approval2View {
  /** "545 leads ready (106 direct, 439 generic), all verified Good" (no link). */
  leads: string;
  /** The lead sheet link ('' when none). */
  sheet: string;
  /** One plain warning when the list is short of its goal ('' when it is not). */
  shortfall: string;
  emails: CopyEmail[];
  /** "Details for the team": everything else, one short line each. */
  team: string[];
  /** How many of the team lines are Scribe's questions. */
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

/** Shortfall line from an old card's ladder lines and its lead count. */
function oldShortfall(lines: string[], leads: number | null): string {
  const all = lines.join('\n');
  const goal = num(/short of the ([\d,]+) goal/i.exec(all)?.[1] ?? /Goal: ([\d,]+)\+/.exec(all)?.[1] ?? /can send ~([\d,]+) leads/.exec(all)?.[1] ?? 'NaN');
  if (!(goal > 0) || leads === null || leads >= goal) return '';
  if (/TAM|no more matching companies/i.test(all)) return `⚠️ Short of the ${fmt(goal)} goal: this market only has ${fmt(leads)}.`;
  if (/said no/i.test(all)) return `⚠️ Short of the ${fmt(goal)} goal: you said no to a bigger list, so it stays at ${fmt(leads)}.`;
  return `⚠️ Short of the ${fmt(goal)} goal: ${fmt(leads)} leads so far.`;
}

/** The card as leads / shortfall / emails / team notes; null when the text has no email blocks (render as before). */
export function approval2View(issue: string, checked: string, details = ''): Approval2View | null {
  const lines = String(checked ?? '').replace(/\r\n?/g, '\n').split('\n');
  const first = lines.findIndex((l) => HEAD.test(l.trim()));
  if (first < 0) return null;
  const team: string[] = [];
  let leads = '', sheet = '', shortfall = '', leadCount: number | null = null;

  // Issue: new cards hold the leads line and the shortfall; old cards hold Scribe's note (or a stray "x").
  for (const raw of String(issue ?? '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean)) {
    const ready = /^([\d,]+) leads ready\b/.exec(raw);
    if (ready) {
      const s = /\s*·\s*Sheet:\s*(https?:\/\/\S+)\s*$/.exec(raw);
      leads = s ? raw.slice(0, s.index).trim() : raw; sheet = s?.[1] ?? ''; leadCount = num(ready[1]);
    } else if (/^Leads: UNKNOWN/.test(raw)) leads = raw;
    else if (/^⚠️ Short of the/.test(raw)) shortfall = raw;
    else if (words(raw) >= 4) team.push(`Scribe's note: ${raw}`);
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

  // The emails, then the tail (variables, flags, questions) to the team notes.
  const emails: CopyEmail[] = [];
  let cur: { head: string; subject: string | null; body: string[] } | null = null;
  let tail = false;
  const close = () => { if (cur) emails.push({ head: cur.head, subject: cur.subject, body: trimBlank(cur.body).join('\n') }); cur = null; };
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
      cur = { head, subject, body: [] };
      continue;
    }
    if (!tail && TAIL.test(t)) { close(); tail = true; }
    if (tail) {
      if (!t || /^\*Variables[^*]*\*$/.test(t)) continue;
      const q = /^Questions for you:\s*(.*)$/.exec(t);
      if (q) { for (const x of q[1].split(/\s+·\s+/).map((s) => s.trim()).filter(Boolean)) team.push(`Question from Scribe: ${x}`); continue; }
      team.push(t);
      continue;
    }
    if (!cur) continue;
    const c: { head: string; subject: string | null; body: string[] } = cur;
    if (c.subject === null && !c.body.some((b) => b.trim()) && /^Subject:\s*/.test(t)) { c.subject = t.replace(/^Subject:\s*/, ''); continue; }
    c.body.push(line.replace(/\s+$/, ''));
  }
  close();

  // New cards keep the team notes in Details (one per line; record ids last).
  for (const l of String(details ?? '').replace(/\r\n?/g, '\n').split('\n').map((x) => x.trim()).filter(Boolean)) if (!team.includes(l)) team.push(l);
  return { leads, sheet, shortfall, emails, team, questions: team.filter((l) => /^Question from Scribe:/.test(l)).length };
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
