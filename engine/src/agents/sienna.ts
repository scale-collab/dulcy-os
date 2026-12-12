// Sienna, content (Alex 2026-11-24/25): Alex's week is Mon campaigns … Fri content day.
//   • sienna.ideas (Friday 7 AM ET, for the next Friday): researches what B2B founders and agency owners are asking right now
//     (web search across YouTube, LinkedIn, X, Reddit, forums; Reddit alone is not enough), then
//     adds ideas to the Content Center (Content Channels) with Status "Review" and Idea Decision
//     "Needs Review" for Alex to approve there (with a recording date).
//   • sienna.prep (every 30 min): for every idea Alex approved in the last 14 days with no script
//     yet (or the old "Record This Week" tick), writes a teleprompter script in Alex's voice, title
//     options, hook options, a thumbnail idea and a Gamma outline, and sets Production Stage "Script"
//     (the same stage the Content Center uses; one script writer, Alex 2026-11-25).
// Drafts only: Sienna never posts, schedules or publishes anything.
import { z } from 'zod';
import type { Stage } from '../stages/index.js';
import { PermanentError } from '../errors.js';
import { EMAILS, EF } from './emailsFields.js';
import { createDiscordClient, communityQuestions } from '../providers/discord.js';
import { createAirtableClient, type AirtableClient } from '../providers/airtable.js';
import { createClaude } from '../providers/claude.js';
import { createFathomClient, type FathomMeeting } from '../providers/fathom.js';
import { createSlackClient } from '../providers/slack.js';
import { readKnowledge } from './knowledge.js';
import { saveReport, slackReports } from '../hq/reports.js';
import { alexVoice } from './alexVoice.js';
import { readSources, readPerformance, ownChannelLines, videoLines, threadLines, sameTopic, stripGreetingNames, isReplyTopic } from './sourceFeeds.js';

export const CONTENT = 'tblcSzvicm3wivvhh';
export const SETTINGS = 'tblbG7YbCpi84tQYM';
export const CF = {
  title: 'fld0dz5F0ROLEE4Wy', description: 'fld3Dynj1W5bNh5O7', script: 'fldFj3EasjFxxkwCn', platform: 'fld5Imj57Jokq4tri', style: 'fld6SJanf19cAlQTt',
  type: 'fldHg1dEikmbBG7JZ', status: 'fldWcMXU2M3xAwYjF', notes: 'fldd38VZyWwchpGjI', stage: 'fldQk3w4PUVrXwYaT', recordThisWeek: 'flddmHkAA7iDy5EQj',
  date: 'fldaLQaUuJz0Afu6h', source: 'fldveCswHhxiscD1I', channel: 'fldpcwymoqz8mtBh9', ytTitle: 'fld3xEJ5687C30cJL', transcript: 'fld13f1hP9c5zAxVS',
  ideaScore: 'fldooc7Qygr1b6Tz5', ideaUrl: 'fldrXemrcvGx4u0Mm', ideaCommunity: 'fld6ZkQRBdCHfV7Qp', ideaReason: 'fldhiGRSmlMdQxHYn', ideaKey: 'fldcSWXaLW8a9NYOq',
  ideaDecision: 'fld3M7y7fHCbahSxD', recordingDate: 'fldJwxvRX4WxfcASD',
  /** Checkbox (2026-12-04): Alex pressed "Skip script" in HQ; this video needs no script. */
  scriptSkipped: 'fldoIHDEp0FGkkZ0g',
} as const;

const v = (x: unknown): string => (Array.isArray(x) ? v(x[0]) : x === undefined || x === null ? '' : typeof x === 'object' ? String((x as any).name ?? (x as any).id ?? '') : String(x)).trim();
const DAY = 86_400_000;
const etYmd = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
/** Alex's past uploads per channel, newest first, no duplicates (Alex 2026-12-05: "looking at my past uploads is the
 *  #1 differentiator: how do I make more content just like this"). Pure. */
export function pastUploadLines(rows: { title: string; channel: string }[], max = 60): string {
  const by: Record<string, string[]> = {}; const seen = new Set<string>();
  for (const r of rows) {
    const t = r.title.trim(); const k = t.toLowerCase();
    if (!t || seen.has(k)) continue; seen.add(k);
    const l = (by[r.channel || 'Alex Woung'] ??= []); if (l.length < max) l.push(t);
  }
  return Object.entries(by).map(([c, l]) => `${c} (${l.length} uploads):\n${l.map((t) => `- ${t}`).join('\n')}`).join('\n\n');
}

/** The coming Friday (content day), as YYYY-MM-DD in ET. */
export function nextFriday(now: Date): string {
  const et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const add = (5 - et.getDay() + 7) % 7 || 7;
  return etYmd(new Date(now.getTime() + add * DAY));
}
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

export const Ideas = z.object({
  ideas: z.array(z.object({
    title: z.string().describe('YouTube title people click, written like the top videos in this space (under 70 characters, no emojis, no invented results)'),
    angle: z.string().describe('The one point of view Alex takes, from his own experience running his agency'),
    hook: z.string().describe('First 10 seconds, spoken'),
    why_now: z.string().describe('Why people want this now, from the research'),
    evidence: z.array(z.object({ url: z.string().describe('Alex\'s own video, a creator video/post, Reddit thread, community post or official update URL; or "community:agency-ignition" / "dulcy:prospect-reply" for a question from the data given'), signal: z.string().describe('What shows demand: views, comments, upvotes, date, the question people asked. Start with "Alex\'s own video:" when the URL is one of his uploads') })),
    examples: z.array(z.string()).default([]).describe('Optional: real lines from the Dulcy prospect questions given (anonymized), only when they make the video clearer. Usually empty'),
    pillar: z.enum(['cold outbound', 'agency operations', 'proof and experiments', 'founder lessons', 'AI and modern GTM']),
    level: z.enum(['Beginner', 'Intermediate', 'Expert']).default('Intermediate').describe('Who it teaches, on the learning funnel: Beginner (new to cold email / just starting an agency), Intermediate (running campaigns or clients, fixing results), Expert (scaling, systems, advanced tactics)'),
    type: z.enum(['Education', 'Value', 'Credibility']),
    score: z.number().int().describe('0-100: demand strength × fit with Dulcy × how well Alex can speak to it'),
    channel: z.enum(['Alex Woung', 'Alex Woung Raw']).default('Alex Woung').describe('Alex Woung = main channel: cold email and outbound, plus the AI system and agency operations behind Dulcy. Alex Woung Raw = looser business and founder content anyone can discover (agency growth, offers, pricing, clients, mindset, workdays); not cold-email-centric'),
    source: z.string().default('').describe('Where the demand came from: Reddit, Agency Ignition, social comments, client/prospect questions, new update, forum, YouTube, LinkedIn, X'),
  })),
});
// Each mark names its reason, so the job log shows why an idea was dropped (2026-12-06: job 18487 dropped 11 of 12 with no way to tell why).
const RepeatMark = z.union([z.number().int().transform((n) => ({ n, old: '' })), z.object({ n: z.number().int(), old: z.string().describe('The exact old (or earlier new) title it repeats') })]);
const WeakMark = z.union([z.number().int().transform((n) => ({ n, rule: '' })), z.object({ n: z.number().int(), rule: z.string().describe('Which weak rule, in a few words') })]);
export const Repeats = z.object({
  repeats: z.array(RepeatMark).describe('New ideas that repeat one specific old idea or an earlier new one'),
  weak: z.array(WeakMark).default([]).describe('New ideas that are weak by one of the rules given'),
});
/** The repeat checker's rules (2026-12-06: job 18487 called 8 of 12 repeats, including "Best Cold Email Offers for Web
 *  Design Agencies", the kind of video Alex asked for). A repeat is the same lesson, not the same subject. */
export const REPEAT_RULES = `A new idea REPEATS only when a viewer of the old video would learn nothing new from it: the same lesson or the same question answered, even in other words. Name that one old title.
It is NOT a repeat when it shares a subject but teaches a different lesson, answers a different question, or is for a different niche, audience or level (a series like "Best Cold Email Offers for Web Design Agencies" after "... for Influencer Agencies" is wanted). When unsure, it is not a repeat.
Two new ideas with the same lesson: keep the first, mark the second.`;
/** What a weak idea is (Alex 2026-12-05: "the weak ones sucks" and "I don't want AI slop"). */
export const WEAK_IDEA_RULES = `A new idea is WEAK when any of these is true:
- AI slop: a normal viewer would not get it in one read, or would not learn something new or be able to act on it (tiny or meaningless numbers like "reply rate went from 0.02% to 0.01%", jargon, vague advice);
- it rests on one small creator video (under 1,000 views) or on a video about a different topic stretched to fit (Alex's own videos, marked "Alex's own video", are a strong source at any view count: his channels are small);
- it is a copy of a creator's video (their title or exact angle) or a reaction to one, instead of Alex's own lesson;
- it is a generic AI housekeeping tip (saving prompts, anonymizing data, picking a model) instead of using AI to win clients or run outreach;
- it is about hiring, equity, funding or managing staff when nobody in the sources is asking about it;
- it is too narrow: one small tip or one setting (like "turn off open tracking") instead of a whole video a broad audience would click (Alex 2026-12-06).`;
export const Script = z.object({
  title_options: z.array(z.string()).describe('3 title options'),
  hook_options: z.array(z.string()).describe('3 spoken opening lines (first 3-10 seconds)'),
  script: z.string().describe('Full teleprompter script in Alex\'s voice, short lines, with [B-ROLL] / [SCREEN] cues where a demo helps'),
  thumbnail: z.string().describe('Thumbnail idea: image + 2-4 words of text'),
  gamma_outline: z.string().describe('Slide-by-slide outline for the video\'s PDF guide (5-8 slides): "Slide N: Headline." then "- Label: text" bullets. When the video reviews real examples (emails, scripts, pages), put the full anonymized original on its slide ("- Subject: …", "- Before: …" or "- The email: …", "- What\'s wrong: …", "- Lesson: …"), keeping its real line breaks: write " // " between its paragraphs and lines (greeting, each paragraph, each list item, sign-off). Never put the rewritten version ("After") on a slide: Alex writes it live on camera (Alex 2026-12-08)'),
  description: z.string().describe('YouTube description, first 2 lines strongest'),
  facts_to_check: z.array(z.string()).max(3).describe('At most 3, often none: only a real Dulcy number, result, story or client detail Alex must confirm. Never standard best practice or anything in the Dulcy facts given (Alex 2026-12-07: "no need to ask me that question")'),
});

const VOICE = `You are Sienna, content lead for Alex Woung (founder of Dulcy, a B2B growth agency: AI omnichannel outreach, cold email first).
Alex's voice: plain, direct, first person, operator lessons from actually running campaigns. Short sentences. No hype, no "game-changer", no emojis, no AI-sounding filler ("In today's fast-paced world", "Let's dive in"). Never invent results, client names, numbers or stories. Real examples come only from the Dulcy data given (anonymized: never a person's name, company, email or phone). Never write a placeholder such as "[ALEX: add real example]": a point with no real example in the data is left out, and a number Alex must confirm goes in facts_to_check as one plain question (Alex 2026-12-04: videos arrive ready to record).`;

/**
 * Who Alex's audience watches (Alex 2026-11-25 roster + 2026-12-04): their videos, posts and comment sections are
 * the main idea source, with real Reddit threads, Agency Ignition, client and sales-call questions and official updates.
 * Hormozi-type videos feed the Raw channel only. Handles marked UNKNOWN: search the name.
 */
export const CONTENT_CREATORS = [
  'Nick Abraham / Leadbird (YouTube UC_qSyKExMf1DPr8CeMmaLxw, X @NickAbraham12)',
  'Mitchell Keller (YouTube @MitchellKeller_, X @MitchellKeller_)',
  'Eric Nowoslawski / Growth Engine X (handles UNKNOWN: search the name)',
  'Daniel Fazio / Cold Email Wizard (YouTube @danielfazio, X @danielfazio)',
  'Cold Email Chris / Christian Plascencia (YouTube @coldemailchris, X @coldemailchris)',
  'Aaron Shepherd / GrowthFlare (X @AaronxShepherd)',
  'Matt Lucero (handles UNKNOWN: search the name)',
  'Helani Taylor (spelling as Alex said it; handles UNKNOWN: search the name with "cold email")',
  'Leevi Erola (spelling as Alex said it; handles UNKNOWN)',
  '"Lee Jen J" (as Alex said it; name UNKNOWN: search with "cold email")',
];
export const RAW_CREATORS = ['Alex Hormozi (agency/business owner lessons; Raw channel only)'];

/** Evidence Sienna may cite (Alex 2026-12-04): creators' own posts, real community threads, official updates, Dulcy's own data. Vendor blogs and SEO articles are not demand. */
const EVIDENCE_HOSTS = /(^|\.)(youtube\.com|youtu\.be|reddit\.com|redd\.it|linkedin\.com|x\.com|twitter\.com|instagram\.com|tiktok\.com|threads\.net|discord\.com|discord\.gg|skool\.com|support\.google\.com|blog\.google|workspace\.google\.com|developers\.google\.com|senders\.yahooinc\.com|techcommunity\.microsoft\.com|learn\.microsoft\.com|support\.microsoft\.com)$/i;
export function evidenceOk(url: string): boolean {
  if (/^(dulcy:(prospect-reply|sales-call)|community:agency-ignition)$/.test(url.trim())) return true;
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) && EVIDENCE_HOSTS.test(u.hostname); } catch { return false; }
}

/** An idea's "why" with its real examples and sources, as HQ reads it back (content.ts ideaParts of ideaReason). */
export function ideaReasonText(why: string, examples: string[], evidence: { url: string; signal: string }[]): string {
  return [why.trim(), examples.length ? `Real Dulcy examples:\n${examples.map((e) => `- ${e.replace(/\s+/g, ' ').trim()}`).join('\n')}` : '',
    `Evidence:\n${evidence.map((e) => `- ${e.url}: ${e.signal.replace(/\s+/g, ' ').trim()}`).join('\n')}`].filter(Boolean).join('\n\n');
}

/** How a script sounds (Alex 2026-12-07): his voice mixed with how the top creators in his space talk on camera.
 *  A guide he talks from, not a word-for-word read; it must be good enough to be worth his time. */
export const SCRIPT_STYLE = `How the script sounds (Alex 2026-12-07: "I don't want it to not sound like me", and it must match how the other creators in the space sound):
- Alex first: use "How Alex actually talks" and his voice profile. His words, his rhythm, first person, real stories from running Dulcy.
- Mixed with the top creators in his space on camera: Nick Abraham's dead-simple delivery (one idea per line, plain words), and the casual, direct style of Eric Nowoslawski, Matt Lucero and Daniel Fazio ("here's exactly what I do", "let me show you", show the screen, real numbers, quick payoff).
- Spoken, not written: contractions, "you", "so", "here's the thing". No essay phrasing, no corporate words.
- The first 10 seconds deliver the title's promise. Show something real early (screen, system, example). Deliver exactly what the title promised. Short recap, one call to action.
- A guide Alex talks from, not a word-for-word read: each section opens with the one line he must hit, then the points in his words.
- It has to be worth recording: if a section is generic advice any creator could say, replace it with how Dulcy actually does it (the Dulcy facts below).`;

/** What Dulcy really does (rules/RULES.md, engine/PLAN.md launch checks). Scripts use these instead of generic advice and never ask Alex to confirm them. */
export const DULCY_FACTS = `Dulcy facts (true; use them, never ask Alex to confirm them):
- Cold email never goes from the main domain: separate sending domains, SPF, DKIM and DMARC set up and passing.
- A campaign launches only when every launch check passes; if one fails, nothing sends and the system shows which check failed.
- Launch checks: the client approved the copy; every claim in the copy is in the client's approved proof (no invented results); the lead list is verified and QA'd (a catch-all counts only when it comes back verified); the lead count matches with every variable filled; the spam check passes; senders, schedule, time zone, daily limits and days between emails (default 2) are set; the client is active and within its spend caps.
- Bounce over 2.5% = watch; over 4% = the campaign pauses and is investigated.
- An inbox manager owns the replies and moves every one toward a booked meeting. The goal is booked meetings, not replies.
- Channels: cold email works now; LinkedIn, direct mail and the AI caller are being fixed or rethought. Never claim a client count or results not given.`;

/** Sienna's instructions with Alex's voice profile (Talk like Alex, 2026-11-30): scripts and posts in his speech pattern. */
export const siennaSystem = (dir: string) => `${VOICE}\n\n${alexVoice(dir)}`;

function knowledge(dir: string): string {
  const k = (rel: string) => readKnowledge(dir, rel);
  return [k('skills/sienna-social-content/SKILL.md'), k('skills/sienna-social-content/references/organic-content-content-strategy.md'), k('skills/sienna-social-content/references/organic-content-platform-playbook.md')].join('\n\n').slice(0, 60_000);
}

/** A one-off bigger run (CLI --count=N, Alex 2026-12-04 "double the ideas just this once"): each channel's quota scaled to about N in total. */
/** Output room for the ideas answer (Alex 2026-12-05: "she's thinking a little too much ... this is not making a
 *  campaign"). The ideas call now runs at medium effort on simpler inputs, so 32k is plenty; over 20k it streams. */
export function ideasMaxTokens(want = 0): number { return want > 8 ? 48000 : 32000; }
/** How many ideas to ask for one channel: the ones wanted plus as many spares (at least 2, at most 6). Per channel,
 *  so a full channel's spares can't leave the other short (2026-12-06: jobs 18430 and 18471 kept 2 and 4 of 6). Pure. */
export const ideasAskCount = (want: number) => want + Math.min(Math.max(want, 2), 6);
/** Alex's level mix 3 Beginner : 2 Intermediate : 1 Expert (2026-12-05), as counts for n ideas. Pure. */
export function levelTargets(n: number): Record<'Beginner' | 'Intermediate' | 'Expert', number> {
  const b = Math.round(n / 2), i = Math.round(n / 3);
  return { Beginner: b, Intermediate: i, Expert: Math.max(0, n - b - i) };
}
/** The n ideas to keep for one channel, best first, keeping the level mix when the spares allow it; then the best
 *  of the rest, so a run is never short only because of levels (job 18471: 4 ideas, all Beginner). Pure. */
export function pickIdeas<T extends { level: string }>(cands: T[], n: number): T[] {
  const target: Record<string, number> = levelTargets(n); const have: Record<string, number> = {}; const out: T[] = [];
  for (const c of cands) if (out.length < n && (have[c.level] ?? 0) < (target[c.level] ?? 0)) { out.push(c); have[c.level] = (have[c.level] ?? 0) + 1; }
  for (const c of cands) if (out.length < n && !out.includes(c)) out.push(c);
  return cands.filter((c) => out.includes(c));
}

export function scaledQuota(quota: Record<string, number>, count: number): Record<string, number> {
  const total = Object.values(quota).reduce((a, b) => a + b, 0);
  if (!count || count <= 0 || !total) return quota;
  return Object.fromEntries(Object.entries(quota).map(([c, n]) => [c, Math.max(1, Math.round((n * Math.min(count, 60)) / total))]));
}

/** Ideas per channel: the videos it needs that week plus 2 spares (Alex 2026-12-11: "give like 4 ideas for the main
 *  channel and maybe like 6 ideas for the raw channel at least... if I had 5 ideas and I didn't like 2 of them, I'm gonna
 *  be short-handed"; main 4, Raw 6; was plus 1). */
export const IDEA_FLOOR: Record<string, number> = { 'Alex Woung': 4, 'Alex Woung Raw': 6 };
/** At least 4 main and 6 Raw ideas every week, whatever the video count (Alex 2026-12-12: "in the future it should be at
 *  least 4 main and 6 raw"). */
export const ideaQuota = (perWeek: number, channel?: string) => Math.max(perWeek + 2, (channel && IDEA_FLOOR[channel]) || 0);

/** A prospect's reply with no name, company, email, phone, link or signature (content examples are shown on screen). */
export function anonymizeReply(text: string, name = '', company = ''): string {
  let t = String(text ?? '').split(/\n\s*(?:On .{0,120}wrote:|-{2,}|_{3,}|From:|Sent from)/i)[0];
  t = t.split(/\n\s*(?:thanks|thank you|best|regards|cheers|sincerely)\b[^\n]{0,30}\n/i)[0];
  for (const w of [name, ...name.split(/\s+/), company].map((x) => x.trim()).filter((x) => x.length > 2)) t = t.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), w === company ? '[company]' : '[name]');
  return stripGreetingNames(t).replace(/\S+@\S+/g, '[email]').replace(/https?:\/\/\S+|www\.\S+/gi, '[link]').replace(/\+?\d[\d\s().-]{7,}\d/g, '[phone]').replace(/\s+/g, ' ').trim().slice(0, 300);
}

/**
 * Dulcy's own data for ideas and scripts (Alex 2026-12-04: real examples, like the "Yes, Send It" video's real replies):
 * prospect replies in the last 60 days by intent (anonymized), and the questions among them.
 */
export async function dulcyReplies(at: Pick<AirtableClient, 'list'>): Promise<{ questions: string; examples: string }> {
  try {
    const rows = await at.list(EMAILS, `AND(IS_AFTER({Latest Reply Time},DATEADD(NOW(),-60,'days')),OR(${['Interested', 'Meeting Request', 'Info Request', 'Cost Objection', 'Process Objection', 'Not Interested', 'Referred', 'Check Back Later'].map((i) => `{Dulcy Reply Agent Intent}='${i}'`).join(',')},{Lead Status}='Interested',{Lead Status}='Info Request',{Lead Status}='Information Request'))`,
      [EF.latestReply, EF.intent, EF.leadStatus, EF.leadName, EF.company], 120, { sortField: 'Latest Reply Time', sortDesc: true });
    const seen = new Set<string>(); const byIntent: Record<string, string[]> = {}; const questions: string[] = [];
    for (const r of rows) {
      const t = anonymizeReply(v(r.fields[EF.latestReply]), v(r.fields[EF.leadName]), v(r.fields[EF.company]));
      if (t.length < 8 || seen.has(t.toLowerCase())) continue;
      seen.add(t.toLowerCase());
      const intent = v(r.fields[EF.intent]) || v(r.fields[EF.leadStatus]) || 'Other';
      (byIntent[intent] ??= []).length < 8 && byIntent[intent].push(t);
      if (t.includes('?') && questions.length < 25) questions.push(t);
    }
    return {
      questions: questions.map((t) => `- ${t}`).join('\n'),
      examples: Object.entries(byIntent).map(([i, l]) => `${i}:\n${l.map((t) => `- "${t}"`).join('\n')}`).join('\n\n'),
    };
  } catch { return { questions: '', examples: '' }; }
}

/** Questions prospects and clients asked on recorded calls (Fathom, last 30 days; speakers outside Dulcy, no names). */
export function callQuestionsOf(meetings: FathomMeeting[]): string[] {
  const out: string[] = []; const seen = new Set<string>();
  for (const m of meetings) {
    const outside = new Set(m.invitees.filter((i) => i.external).map((i) => i.email.toLowerCase()));
    for (const l of m.transcript) {
      const ext = l.email ? outside.has(l.email.toLowerCase()) : l.speaker !== m.recordedBy;
      if (!ext || !l.text.includes('?')) continue;
      const q = anonymizeReply(l.text, l.speaker);
      if (q.length < 30 || seen.has(q.toLowerCase())) continue;
      seen.add(q.toLowerCase()); out.push(q);
    }
  }
  return out.slice(0, 30);
}

/** Sienna's research (Alex 2026-12-05): find the questions people ask where they ask honestly (Reddit, forums, comments),
 *  "the place you go to ask questions you don't want to ask someone you know". Creator videos are read directly. */
export const researchSystem = () => `${VOICE}
You find what Alex's audience is asking right now, so each answer can become a video. Look where people ask questions they would not ask someone they know: Reddit (r/coldemail, r/agency, r/sales, r/Entrepreneur, r/EmailOutreach, r/b2bmarketing), forums and communities, the comments under these creators' YouTube videos, and their LinkedIn and X posts: ${CONTENT_CREATORS.join('; ')}. For the Raw channel also: ${RAW_CREATORS.join('; ')}.
Vendor blogs, listicles, SEO articles and AI-summary sites are NOT demand: never cite them. Never invent a URL.`;

export function researchAsk(want: number, titles: string[]): string {
  return `Find ${Math.min(20, want + 8)} real questions or discussions from the last 60 days that would make a useful video for someone learning cold email or running an agency. For each: the question in plain words, the URL, the signal (upvotes, comments, views, date) and who is asking (just starting, running campaigns or clients, scaling). Skip anything close to these:
${titles.slice(0, 40).map((t) => `- ${t}`).join('\n')}`;
}

export function ideasAsk(quota: Record<string, number>): string {
  return `Return ${Object.values(quota).reduce((a, n) => a + ideasAskCount(n), 0)} ideas, best first: ${Object.entries(quota).map(([c, n]) => `${ideasAskCount(n)} for "${c}"`).join(', ')}.
How to find ideas (Alex 2026-12-06: keep it high level, "what is currently on the social media space, then our own ideas of that concept with the resources we find"). Three steps:
1. What's hot right now: the concepts pulling the most views in this space this month (the creators' most viewed videos and the top threads given). A concept is the big idea behind a video (AI builds my lead gen, speedrun from zero, offers signing clients right now, how I'd scale an agency, ranked worst to best, I tested X vs Y), not its exact title.
2. Our own version: the same concept made with what Alex really has: his AI system that runs Dulcy (HQ, agents, the lead engine), Dulcy's real campaigns and replies, his "Building Dulcy back to $30K/month" story, his own tests. Inspired by, never copied: not their title.
3. A title people click: written like the top videos in this space, using formats like "I tested X vs Y. Here's what won", "How I'd ...", "Every ... ranked worst to best", "I let AI build my ...", "Speedrunning ...", "... (full walkthrough)", "... right now". Under 70 characters. A number in a title is either Alex's real number from the data given or a number the video itself will show; never an invented result.
Each idea is a whole video a broad audience would click, never one small tip or one setting (like "turn off open tracking": that belongs inside a video).
Channels:
- Alex Woung (main) = cold email and outbound, plus the AI system and agency operations behind Dulcy (walkthroughs of his system go here). This is where people learn what Alex does.
- Alex Woung Raw = looser business and founder content anyone can discover (growing an agency, offers, pricing, clients, mindset, workdays, his $30K journey). Not cold-email-centric. Viewers find him here, wonder what he does for work, and move to the main channel.
Level mix for each channel: 3 Beginner : 2 Intermediate : 1 Expert (Beginner = new to cold email or just starting an agency; Intermediate = running campaigns or clients, fixing results; Expert = scaling, systems).
No AI slop: every idea makes sense to a normal viewer in one read. No tiny or meaningless numbers (like "reply rate went from 0.02% to 0.01%"), no jargon.
Alex's past uploads are already made: never repeat one. They show his topics, not a title style to copy (his long videos get few views).
Skip: ideas that rest on one small video (under 1,000 views) or a stretched source, generic AI housekeeping tips (saving prompts, anonymizing data, picking a model), and hiring, equity or staff topics nobody is asking about.
Evidence: the hot video or thread the concept came from (never invent a URL), Alex's own video, "community:agency-ignition", or "dulcy:prospect-reply". Vendor blogs and articles do not count.
Never repeat a topic in "Already made or rejected", even with new words.
Never a client's name, product, prices, revenue or other detail that points to one client. Never write "[ALEX: ...]" or any placeholder.`;
}

export const siennaIdeasStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const now = new Date();
  // Alex records Friday morning: enough finished videos for each channel (Settings → Videos Per Week:
  // main 2, Raw 5), plus a handful more ideas to choose from (Alex 2026-11-25).
  const settings = await at.list(SETTINGS, `{Enabled}`, ['Channel', 'Videos Per Week'], 10, { byName: true });
  const channels = settings.map((r) => ({ name: v(r.fields['Channel']), perWeek: Number(v(r.fields['Videos Per Week'])) || 0 }))
    .filter((c) => c.name === 'Alex Woung' || c.name === 'Alex Woung Raw');
  if (!channels.length) channels.push({ name: 'Alex Woung', perWeek: 2 });
  const quota = scaledQuota(Object.fromEntries(channels.map((c) => [c.name, ideaQuota(c.perWeek || 1, c.name)])), Number(ctx.job.input.count) || 0);
  const want = Object.values(quota).reduce((a, b) => a + b, 0);
  const dulcy = await dulcyReplies(at);
  // Agency Ignition (Alex's Discord): what members asked this week.
  let community = '';
  if (cfg.discordBotToken && !ctx.dryRun) {
    const dc = createDiscordClient({ token: cfg.discordBotToken, baseUrl: cfg.discordBaseUrl });
    const lines: string[] = [];
    let chans = cfg.siennaDiscordChannels;
    if (!chans.length) { try { chans = await dc.allChannels(); } catch (e) { await ctx.log('Discord channels not listed', { err: String((e as Error).message) }, 'warn'); } }
    for (const ch of chans) {
      try { lines.push(...communityQuestions(await dc.recent(ch), now, 30)); } catch (e) { await ctx.log('Discord channel not read', { channel: ch, err: String((e as Error).message) }, 'warn'); }
    }
    community = lines.slice(0, 40).map((t) => `- ${t}`).join('\n');
  }
  // Alex 2026-12-05: the creators' newest videos and the top Reddit threads, read directly (web search found almost none).
  let feeds = '';
  if (!ctx.dryRun) {
    const src = await readSources({ baseUrl: cfg.sourceFeedsBaseUrl });
    if (src.failed.length) await ctx.log('Idea sources not read', { failed: src.failed }, 'warn');
    const vids = videoLines(src.videos, now, 60, 40), threads = threadLines(src.threads);
    feeds = [vids.length ? `Creators' newest YouTube videos, last 60 days, most viewed first (real, from their channel feeds):\n${vids.join('\n')}` : '',
      threads.length ? `Top Reddit threads this month:\n${threads.join('\n')}` : ''].filter(Boolean).join('\n\n');
    await ctx.log('Idea sources read', { videos: vids.length, threads: threads.length });
  }
  // Alex 2026-12-05: "what does the system think based on the videos I've been posting?" His own channels' best and
  // weakest videos steer the ideas, and his posted titles count as made (no repeat of a video already out).
  let own = ''; let posted: string[] = []; let feedUploads: { title: string; channel: string }[] = [];
  if (!ctx.dryRun) {
    try {
      const perf = await readPerformance({ baseUrl: cfg.sourceFeedsBaseUrl, refresh: true });
      own = ownChannelLines(perf.channels);
      posted = perf.channels.flatMap((c) => c.videos.map((x) => x.title));
      feedUploads = perf.channels.flatMap((c) => c.videos.map((x) => ({ title: x.title, channel: c.name })));
    } catch (e) { await ctx.log('Own channels not read', { err: String((e as Error).message) }, 'warn'); }
  }
  // Every video Alex has posted (Content Center rows with a YouTube link) plus the latest from his channel feeds.
  let uploads = '';
  try {
    const up = await at.list(CONTENT, `{YouTube URL}!=''`, [CF.title, CF.ytTitle, CF.channel], 300, { sortField: 'Date', sortDesc: true });
    uploads = pastUploadLines([...feedUploads,
      ...up.map((r) => ({ title: v(r.fields[CF.ytTitle]) || v(r.fields[CF.title]), channel: v(r.fields[CF.channel]) }))]);
  } catch (e) { await ctx.log('Past uploads not read', { err: String((e as Error).message) }, 'warn'); }
  const recent = await at.list(CONTENT, `IS_AFTER(CREATED_TIME(),DATEADD(NOW(),-120,'days'))`, [CF.title], 200, { sortField: 'Date', sortDesc: true });
  // Every title made or rejected, in full, to both the ideas call and the repeat check (2026-12-06: the ideas call saw only 100 of them).
  const titles = [...new Set([...posted, ...recent.map((r) => v(r.fields[CF.title])).filter(Boolean)])].slice(0, 300);
  if (ctx.dryRun) return { message: `Would research and add ${want} ideas (dry run: Claude not called)`, existing: titles.length };
  const claude = createClaude({ tag: { agent: 'Sienna', job: 'content ideas' }, apiKey: cfg.anthropicApiKey, model: cfg.lightModel, baseURL: cfg.anthropicBaseUrl });
  const research = await ctx.paid({
    callKey: `sienna-research:${etYmd(now)}:${ctx.job.id}`, provider: 'anthropic', units: 1, scope: 'record',
    run: () => claude.research(researchSystem(), researchAsk(want, titles), 8),
    dryRunResult: () => '',
  });
  const friday = nextFriday(now); const made: string[] = [];
  const existingKeys = new Set((await at.list(CONTENT, `LEFT({Idea Source Key},7)='sienna:'`, [CF.ideaKey], 500)).map((r) => v(r.fields[CF.ideaKey])));
  const taken: Record<string, number> = {};
  let dulcyOnly = 0;
  const sources = [
    feeds ? `What's hot right now (step 1):\n${feeds}` : '',
    research ? `Questions people are asking (research notes):\n${research}` : '',
    uploads ? `Alex's past uploads (already made: never repeat; his topics, not a title style to copy):\n${uploads}` : '',
    own ? `How his latest videos did (his best show what his audience likes):\n${own}` : '',
    community ? `Agency Ignition questions, last 30 days (cite as "community:agency-ignition"):\n${community}` : '',
    `Already made or rejected (do not repeat these lessons, even with new words):\n${titles.map((t) => `- ${t}`).join('\n')}`,
    dulcy.questions ? `Secondary: Dulcy prospect questions, last 60 days (anonymized; use only when one fits):\n${dulcy.questions.split('\n').slice(0, 10).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
  const madeTitles: string[] = []; const droppedTitles: string[] = [];
  type Idea = z.infer<typeof Ideas>['ideas'][number];
  type Cand = Omit<Idea, 'evidence'> & { evidence: { url: string; signal: string }[]; ch: string; onlyDulcy: boolean };
  const byChannel: Record<string, Cand[]> = {};
  // One round: ask, check repeats and weak ones, keep the rest as candidates per channel.
  const round = async (ask: Record<string, number>, r: number) => {
    const suffix = r === 1 ? '' : `:r${r}`;
    const extra = r === 1 ? '' : `\n\nThis run so far. Kept (do not repeat): ${madeTitles.join(' | ') || 'none'}. Dropped as repeats or weak (do not send again, find different lessons): ${droppedTitles.join(' | ') || 'none'}.`;
    const ideas = await ctx.paid({
      callKey: `sienna-ideas:${etYmd(now)}:${ctx.job.id}${suffix}`, provider: 'anthropic', units: 1, scope: 'record',
      run: () => claude.structured(Ideas, [siennaSystem(cfg.knowledgeDir), knowledge(cfg.knowledgeDir)], ideasAsk(ask), sources + extra, 'medium', ideasMaxTokens(Object.values(ask).reduce((x, y) => x + y, 0))),
      dryRunResult: () => ({ ideas: [] as Idea[] }),
    });
    const repeats = new Map<number, string>(); const weak = new Map<number, string>();
    if (ideas.ideas.length) {
      try {
        const check = await ctx.paid({
          callKey: `sienna-repeats:${etYmd(now)}:${ctx.job.id}${suffix}`, provider: 'anthropic', units: 1, scope: 'record',
          run: () => claude.structured(Repeats, [], `You check video ideas.\n${REPEAT_RULES}\n${WEAK_IDEA_RULES}`,
            `Old ideas:\n${[...titles, ...madeTitles].map((t) => `- ${t}`).join('\n')}\n\nNew ideas (with their sources):\n${ideas.ideas.map((x, n) => `${n}. ${x.title}${x.examples.length ? ' [has real Dulcy examples]' : ''}\n   ${x.evidence.map((e) => `${e.url}: ${e.signal}`).join(' | ').slice(0, 400)}`).join('\n')}\n\nMark repeats (with the old title) and weak ideas (with the rule).`, 'low'),
          dryRunResult: () => Repeats.parse({ repeats: [], weak: [] }),
        });
        for (const m of check.repeats) repeats.set(m.n, m.old);
        for (const m of check.weak ?? []) weak.set(m.n, m.rule);
      } catch (e) { await ctx.log('Repeat check not run', { err: String((e as Error).message) }, 'warn'); }
    }
    for (const [n, raw] of ideas.ideas.entries()) {
      const word = [...titles, ...madeTitles].find((t) => sameTopic(t, raw.title));
      if (repeats.has(n) || word) { droppedTitles.push(raw.title); await ctx.log('Idea dropped: repeats an earlier idea', { title: raw.title, of: repeats.get(n) || word }); continue; }
      if (weak.has(n)) { droppedTitles.push(raw.title); await ctx.log('Idea dropped: weak', { title: raw.title, rule: weak.get(n) }); continue; }
      // Alex 2026-12-04: an idea counts only with real demand (creators, community threads, Dulcy's own data); vendor blogs are dropped.
      const i = { ...raw, evidence: raw.evidence.filter((e) => evidenceOk(e.url)) };
      if (!i.evidence.length) { droppedTitles.push(raw.title); await ctx.log('Idea dropped: no creator, community or Dulcy source', { title: i.title, urls: raw.evidence.map((e) => e.url) }); continue; }
      // At most half rest only on Dulcy's own data (2026-12-04: a run of only prospect replies was too narrow).
      const onlyDulcy = i.evidence.every((e) => e.url.startsWith('dulcy:'));
      if (onlyDulcy && dulcyOnly >= Math.ceil(want / 2)) { await ctx.log('Idea dropped: already half the ideas from Dulcy data only', { title: i.title }); continue; }
      if (onlyDulcy) dulcyOnly++;
      const key = `sienna:${friday}:${slug(i.title)}`;
      if (existingKeys.has(key) || titles.some((t) => slug(t) === slug(i.title))) continue;
      // Reply and objection topics go on the main (cold email) channel (RULES 2026-12-04).
      const ch = isReplyTopic(i.title) && quota['Alex Woung'] !== undefined ? 'Alex Woung' : quota[i.channel] !== undefined ? i.channel : channels[0].name;
      (byChannel[ch] ??= []).push({ ...i, ch, onlyDulcy });
      madeTitles.push(i.title);
    }
  };
  await round(quota, 1);
  // One refill round for the channels still short (2026-12-06: runs kept 2, 4 and 1 of 6). Bounded: at most one more paid call pair.
  const short = Object.fromEntries(Object.entries(quota).map(([c, n]) => [c, n - (byChannel[c]?.length ?? 0)]).filter(([, n]) => (n as number) > 0)) as Record<string, number>;
  if (Object.keys(short).length && !ctx.dryRun) {
    await ctx.log('Refill round for short channels', { short });
    // Best effort: a failed refill keeps what the first round found.
    try { await round(short, 2); } catch (e) { await ctx.log('Refill round failed', { err: String((e as Error).message) }, 'warn'); }
  }
  // Each channel keeps its own count, best first, in the 3:2:1 level mix when the spares allow it.
  const keep: Cand[] = [];
  for (const [ch, n] of Object.entries(quota)) {
    const all = byChannel[ch] ?? []; const picked = pickIdeas(all, n);
    for (const x of all) if (!picked.includes(x)) await ctx.log('Idea not kept: spare (channel full)', { title: x.title, channel: ch, level: x.level });
    if (picked.length < n) await ctx.log('Channel short of ideas', { channel: ch, wanted: n, kept: picked.length }, 'warn');
    keep.push(...picked);
  }
  for (const i of keep) {
    const ch = i.ch; const key = `sienna:${friday}:${slug(i.title)}`;
    await ctx.step(`idea:${key}`, async () => at.create(CONTENT, {
      [CF.title]: i.title, [CF.status]: 'Review', [CF.ideaDecision]: 'Needs Review', [CF.source]: 'Generated Idea', [CF.channel]: ch, [CF.platform]: ['YouTube'], ...(ch === 'Alex Woung' ? { [CF.style]: 'Long Form' } : {}), [CF.type]: i.type,
      [CF.date]: friday, [CF.ideaScore]: Math.max(0, Math.min(100, Math.round(i.score))), [CF.ideaUrl]: i.evidence.find((e) => /^https?:/.test(e.url))?.url ?? '', [CF.ideaCommunity]: i.source ? `Sienna: ${i.source}` : 'Sienna web research', [CF.ideaKey]: key,
      [CF.description]: `**Angle:** ${i.angle}\n\n**Hook:** ${i.hook}\n\n**Level:** ${i.level}\n\n**Pillar:** ${i.pillar}`,
      [CF.ideaReason]: ideaReasonText(i.why_now, i.examples.map(stripGreetingNames), i.evidence),
    }));
    taken[ch] = (taken[ch] ?? 0) + 1;
    made.push(`${ch === 'Alex Woung Raw' ? '[Raw] ' : ''}[${i.level}] ${i.title} (${Math.round(i.score)})`);
  }
  const ideasText = `*Sienna: ${made.length} video ideas for Friday ${friday}* (in HQ → Content, waiting for your decision)\n${made.map((m, n) => `${n + 1}. ${m}`).join('\n')}\nApprove the ones you want in HQ → Content, then press Generate script on each (about a minute).`;
  if (made.length) await saveReport(ctx.db, { agent: 'Sienna', kind: 'content_ideas', title: `Sienna: ${made.length} video ideas for Friday ${friday}`, body: ideasText.split('\n').slice(1).join('\n'), summary: made.slice(0, 2).join(' · '), dryRun: ctx.dryRun, jobId: ctx.job.id, dedupeKey: `sienna-ideas:${ctx.job.id}` });
  if (cfg.slackBotToken && made.length && slackReports(cfg)) {
    const slack = createSlackClient({ token: cfg.slackBotToken, baseUrl: cfg.slackBaseUrl });
    const text = ideasText;
    await ctx.paid({ callKey: `sienna-ideas-post:${etYmd(now)}:${ctx.job.id}`, provider: 'slack', units: 0, scope: 'record', run: () => slack.post(cfg.siennaChannel, text), dryRunResult: () => ({ channel: '', ts: '' }) });
  }
  return { message: `${made.length} ideas added for ${friday}`, ideas: made };
};

async function voiceSamples(at: Pick<AirtableClient, 'list'>): Promise<string> {
  const recs = await at.list(CONTENT, `AND({Content Channel}='Alex Woung',OR({YouTube Transcript}!='',{Script}!=''))`, [CF.title, CF.transcript, CF.script], 3, { sortField: 'Date', sortDesc: true });
  return recs.map((r) => `## ${v(r.fields[CF.title])}\n${(v(r.fields[CF.transcript]) || v(r.fields[CF.script])).slice(0, 4000)}`).join('\n\n');
}

/**
 * Ideas Sienna writes a script for: approved in the Content Center (Idea Decision = Approved) with a
 * Recording Date from yesterday to 8 days out, or the old "Record This Week" tick. No script yet.
 */
// Airtable's TODAY() is UTC (a day ahead after 7 PM ET); this is today in New York (Alex 2026-12-04).
const ET_TODAY = `DATETIME_PARSE(DATETIME_FORMAT(SET_TIMEZONE(NOW(),'America/New_York'),'YYYY-MM-DD'),'YYYY-MM-DD')`;
export function prepFormula(): string {
  // Alex 2026-11-25: as soon as he approves an idea, Sienna prepares it (script, hooks, titles,
  // thumbnail idea, Gamma outline) so everything is ready for Friday morning. Only ideas approved in
  // the last 14 days (old approvals never get a surprise script) and not recorded in the past.
  return `AND({Script}='',OR({Record This Week},AND({Idea Decision}='Approved',`
    + `IS_AFTER(LAST_MODIFIED_TIME({Idea Decision}),DATEADD(NOW(),-14,'days')),`
    + `OR({Recording Date}='',IS_AFTER({Recording Date},DATEADD(${ET_TODAY},-2,'days'))))))`;
}

/** A Content row's record id (the one video HQ's "Generate script" names). */
export const isVideoId = (x: string) => /^rec[A-Za-z0-9]{14}$/.test(x);

/** Alex's script notes (HQ's "Tell Sienna what you want in this script", Alex 2026-12-07) sit in the Description
 * under this label. When present they lead the prompt and outrank the angle/hook. */
export const SCRIPT_NOTE_LABEL = "Alex's notes for the script";
export const scriptNotePriority = (description: string): string => description.includes(SCRIPT_NOTE_LABEL)
  ? `TOP PRIORITY: the description below has "${SCRIPT_NOTE_LABEL}". Follow them first; where they conflict with the angle, hook or anything else here, the notes win. If there are several, the newest (last) wins.\n\n`
  : '';

/**
 * Sienna's script writer. Alex 2026-12-04: scripts are on demand and instant, never timed. HQ's "Generate script"
 * queues this job with the video's record id and the worker starts it at once: Sienna writes THAT video's script
 * (and clears "Script Skipped"). No approval and no timer starts it any more. The old sweep (record id
 * "sienna-prep": every approved idea in prepFormula's window) is kept for the CLI only (`agent sienna.prep`).
 */
export const siennaPrepStage: Stage = async (ctx) => {
  const cfg = ctx.cfg;
  if (!cfg.airtableApiKey) throw new PermanentError('no AIRTABLE_API_KEY on the server');
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const fields = [CF.title, CF.description, CF.ideaReason, CF.style, CF.channel];
  const one = isVideoId(String(ctx.job.record_id ?? ''));
  let picked: Awaited<ReturnType<typeof at.list>>;
  // HQ "Regenerate script" (input.regenerate): a fresh script over the old one; the video keeps its stage.
  let hadScript = false;
  if (one) {
    const r = await at.get(CONTENT, String(ctx.job.record_id), [...fields, CF.script]);
    if (!r) throw new PermanentError(`video ${ctx.job.record_id} not found in Content`);
    hadScript = !!v(r.fields[CF.script]);
    if (hadScript && ctx.job.input?.regenerate !== true) return { message: 'This video already has a script', written: 0 };
    picked = [r];
  } else {
    picked = await at.list(CONTENT, prepFormula(), fields, 20);
  }
  if (!picked.length) return { message: 'No approved ideas recording in the next 8 days without a script', written: 0 };
  if (ctx.dryRun) return { message: `Would write ${picked.length} script(s) (dry run: Claude not called)`, titles: picked.map((r) => v(r.fields[CF.title])) };
  const claude = createClaude({ tag: { agent: 'Sienna', job: 'scripts' }, apiKey: cfg.anthropicApiKey, model: cfg.lightModel, baseURL: cfg.anthropicBaseUrl });
  const samples = await voiceSamples(at);
  // Real examples for the script (Alex 2026-12-04): anonymized Dulcy replies, never "[ALEX: add example]".
  const dulcy = await dulcyReplies(at);
  const done: string[] = [];
  for (const r of picked) {
    const f = r.fields;
    const s = await ctx.paid({
      // One press = one fresh script (the job id is in the key); a retry of the same job reuses its answer.
      callKey: one ? `sienna-script:${r.id}:${ctx.job.id}` : `sienna-script:${r.id}`, provider: 'anthropic', units: 1, scope: 'record',
      run: () => claude.structured(Script, [siennaSystem(cfg.knowledgeDir), knowledge(cfg.knowledgeDir), SCRIPT_STYLE, DULCY_FACTS, samples ? `# How Alex actually talks (recent videos)\n${samples}` : '',
        dulcy.examples ? `# Real Dulcy prospect replies, last 60 days (anonymized; the only source of real examples; show them on screen as [SCREEN] cues)\n${dulcy.examples}` : ''],
        v(f[CF.channel]) === 'Alex Woung Raw'
          ? 'Format: Raw channel video: unpolished talking head, one point, about 3-6 minutes. Write short talking points in Alex\'s words (not a word-for-word script), one strong opening line, no B-roll cues.'
          : `Format: ${v(f[CF.style]) || 'Long Form'} YouTube video, about 8-12 minutes for Long Form, under 60 seconds for Shorts.`,
        `${scriptNotePriority(v(f[CF.description]))}Title: ${v(f[CF.title])}\n\n${v(f[CF.description])}\n\nWhy people want it:\n${v(f[CF.ideaReason])}`, 'high'),
      dryRunResult: () => ({}) as z.infer<typeof Script>,
    });
    await ctx.step(`script:${r.id}`, async () => at.update(CONTENT, r.id, {
      [CF.script]: s.script, ...(hadScript ? {} : { [CF.stage]: 'Script' }), [CF.scriptSkipped]: false,
      [CF.notes]: `**Title options**\n${s.title_options.map((t) => `- ${t}`).join('\n')}\n\n**Hook options**\n${s.hook_options.map((t) => `- ${t}`).join('\n')}\n\n**Thumbnail:** ${s.thumbnail}\n\n**Gamma outline**\n${s.gamma_outline}\n\n**YouTube description**\n${s.description}\n\n**Check before recording**\n${s.facts_to_check.map((t) => `- ${t}`).join('\n') || '- nothing flagged'}`,
    }));
    done.push(v(f[CF.title]));
  }
  // One video at a time (HQ's button): the script shows on its page; no report or Slack post per press.
  if (one) return { message: `Script written: ${done[0]}`, titles: done };
  const scriptsText = `*Sienna: Friday is ready* · ${done.length} script${done.length === 1 ? '' : 's'} written (Content Center → Script; title, hook, thumbnail and Gamma outline in Notes)\n${done.map((t, n) => `${n + 1}. ${t}`).join('\n')}\nCheck the "Check before recording" list in each one.`;
  if (done.length) await saveReport(ctx.db, { agent: 'Sienna', kind: 'content_scripts', title: `Sienna: ${done.length} script${done.length === 1 ? '' : 's'} ready for Friday`, body: scriptsText.split('\n').slice(1).join('\n'), summary: done.slice(0, 2).join(' · '), jobId: ctx.job.id, dedupeKey: `sienna-prep:${ctx.job.id}` });
  if (cfg.slackBotToken && done.length && slackReports(cfg)) {
    const slack = createSlackClient({ token: cfg.slackBotToken, baseUrl: cfg.slackBaseUrl });
    const text = scriptsText;
    await ctx.paid({ callKey: `sienna-prep-post:${ctx.job.id}`, provider: 'slack', units: 0, scope: 'record', run: () => slack.post(cfg.siennaChannel, text), dryRunResult: () => ({ channel: '', ts: '' }) });
  }
  return { message: `${done.length} script(s) written`, titles: done };
};
