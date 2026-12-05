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
/** The coming Friday (content day), as YYYY-MM-DD in ET. */
export function nextFriday(now: Date): string {
  const et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const add = (5 - et.getDay() + 7) % 7 || 7;
  return etYmd(new Date(now.getTime() + add * DAY));
}
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

export const Ideas = z.object({
  ideas: z.array(z.object({
    title: z.string().describe('YouTube title in Alex\'s plain style: specific, no clickbait, no emojis'),
    angle: z.string().describe('The one point of view Alex takes, from his own experience running Dulcy'),
    hook: z.string().describe('First 10 seconds, spoken'),
    why_now: z.string().describe('Why people want this now, from the research'),
    evidence: z.array(z.object({ url: z.string().describe('The creator video/post, Reddit thread, community post or official update URL; or "dulcy:prospect-reply" / "dulcy:sales-call" for a question from the Dulcy data given'), signal: z.string().describe('What shows demand: views, comments, upvotes, date, the question people asked') })),
    examples: z.array(z.string()).default([]).describe('The real Dulcy examples this video shows, quoted from the Dulcy data given (anonymized). Empty only for a Raw talking-point idea'),
    pillar: z.enum(['cold outbound', 'agency operations', 'proof and experiments', 'founder lessons', 'AI and modern GTM']),
    level: z.enum(['Beginner', 'Intermediate', 'Expert']).default('Intermediate').describe('Who it teaches, on the learning funnel: Beginner (new to cold email / just starting an agency), Intermediate (running campaigns or clients, fixing results), Expert (scaling, systems, advanced tactics)'),
    type: z.enum(['Education', 'Value', 'Credibility']),
    score: z.number().int().describe('0-100: demand strength × fit with Dulcy × how well Alex can speak to it'),
    channel: z.enum(['Alex Woung', 'Alex Woung Raw']).default('Alex Woung').describe('Alex Woung = main channel, everything about cold email. Alex Woung Raw = agency-owner and founder topics (niches, offers, upsells, sales calls, clients, systems, workdays, mindset); may touch cold email but is not about it'),
    source: z.string().default('').describe('Where the demand came from: Reddit, Agency Ignition, social comments, client/prospect questions, new update, forum, YouTube, LinkedIn, X'),
  })),
});
export const Repeats = z.object({
  repeats: z.array(z.number().int()).describe('Numbers of the new ideas that repeat an old idea or an earlier new one'),
  weak: z.array(z.number().int()).default([]).describe('Numbers of the new ideas that are weak (see the rules given)'),
});
/** What a weak idea is (Alex 2026-12-05: "the weak ones sucks": Hormozi micro-reactions, generic AI tips, a stretched source). */
export const WEAK_IDEA_RULES = `A new idea is WEAK when any of these is true:
- it rests on one small creator video (under 1,000 views) or on a video about a different topic stretched to fit;
- it is a generic AI housekeeping tip (saving prompts, anonymizing data, picking a model) instead of using AI to win clients or run outreach;
- it is about hiring, equity, funding or managing staff, with no Dulcy reply or call behind it;
- it is a reaction to one creator's video rather than Alex's own lesson.`;
export const Script = z.object({
  title_options: z.array(z.string()).describe('3 title options'),
  hook_options: z.array(z.string()).describe('3 spoken opening lines (first 3-10 seconds)'),
  script: z.string().describe('Full teleprompter script in Alex\'s voice, short lines, with [B-ROLL] / [SCREEN] cues where a demo helps'),
  thumbnail: z.string().describe('Thumbnail idea: image + 2-4 words of text'),
  gamma_outline: z.string().describe('Slide-by-slide outline for a Gamma doc to show on screen (5-8 slides)'),
  description: z.string().describe('YouTube description, first 2 lines strongest'),
  facts_to_check: z.array(z.string()).describe('Any number, result or claim in the script Alex must confirm before recording'),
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

/** Sienna's instructions with Alex's voice profile (Talk like Alex, 2026-11-30): scripts and posts in his speech pattern. */
export const siennaSystem = (dir: string) => `${VOICE}\n\n${alexVoice(dir)}`;

function knowledge(dir: string): string {
  const k = (rel: string) => readKnowledge(dir, rel);
  return [k('skills/sienna-social-content/SKILL.md'), k('skills/sienna-social-content/references/organic-content-content-strategy.md'), k('skills/sienna-social-content/references/organic-content-platform-playbook.md')].join('\n\n').slice(0, 60_000);
}

/** A one-off bigger run (CLI --count=N, Alex 2026-12-04 "double the ideas just this once"): each channel's quota scaled to about N in total. */
/** Output room for the ideas answer: always the full 64k (Alex 2026-12-05: "we keep running into Claude ran out of room").
 *  Her thinking uses the same room and grows with what she reads (feeds, replies, 55+ old titles), not with the idea
 *  count: a 6-idea run (job 16455) ran out at 37k while 24-idea runs fit in 56k. The cap costs nothing; only the
 *  tokens used are billed. Always streamed (over 20k). */
export function ideasMaxTokens(_want?: number): number { return 64000; }

export function scaledQuota(quota: Record<string, number>, count: number): Record<string, number> {
  const total = Object.values(quota).reduce((a, b) => a + b, 0);
  if (!count || count <= 0 || !total) return quota;
  return Object.fromEntries(Object.entries(quota).map(([c, n]) => [c, Math.max(1, Math.round((n * Math.min(count, 60)) / total))]));
}

/** Ideas per channel: the videos it needs that week plus a handful more to choose from. */
export const ideaQuota = (perWeek: number) => perWeek + Math.max(2, Math.ceil(perWeek / 2));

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

/** Sienna's research brief (Alex 2026-12-04): model ideas on the cold email creators his audience watches, not web articles. */
export const researchSystem = () => `${VOICE}
You research YouTube video demand for Alex's two channels. Find what his audience is watching and asking right now. Sources, in this order:
1. The creators Alex's audience follows: their newest YouTube videos (title, views, date), their LinkedIn and X posts, and the questions in their comment sections. ${CONTENT_CREATORS.join('; ')}. For the Raw channel also: ${RAW_CREATORS.join('; ')}.
2. Real Reddit threads with their upvotes and comment counts (r/coldemail, r/agency, r/Entrepreneur, r/EmailOutreach, r/sales, r/b2bmarketing).
3. Agency Ignition (Alex's Discord) and Dulcy's own client, prospect and sales-call questions (given below).
4. New updates in the space: Google, Microsoft and Yahoo sender rules, cold email tool and AI tool changes (official sources).
Vendor blogs, listicles, SEO articles and AI-summary sites are NOT demand: never cite them. Every topic needs the URL of the creator post, thread or official update, with its signal.`;

export function researchAsk(want: number, titles: string[], community: string, questions: string, calls: string[]): string {
  return `Find ${want + 6} video topics from the last 60 days. Model them on what is working for those creators (example of the kind: "How I booked 59 sales calls in 8 days with cold email"), what people ask in their comments, and the questions below. Two kinds:
- Main channel (Alex Woung): cold email only: deliverability, copy, lists and targeting, offers in cold email, reply handling, infrastructure and tools, campaign breakdowns and results.
- Raw channel (Alex Woung Raw): agency owner and founder topics: niches, offers and pricing, upsells, sales calls, clients, systems and automation, how to run the week, mindset. It may touch cold email but is not about it.
Cover every level of the learning funnel: Beginner (new to cold email or just starting an agency), Intermediate (running campaigns or clients, fixing results), Expert (scaling, systems, advanced tactics). For each: the question people ask, the level, the channel, where you saw it (URL + signal: views, comments, upvotes, date), the source type, and why it is rising now. Skip anything close to these existing titles:
${titles.slice(0, 80).map((t) => `- ${t}`).join('\n')}${community ? `\n\nQuestions members asked in the last 30 days in Agency Ignition (Alex's own Discord community; anonymous; a strong source):\n${community}` : ''}${questions ? `\n\nQuestions Dulcy's own prospects asked in the last 60 days (no names; a strong source, keep them anonymous):\n${questions}` : ''}${calls.length ? `\n\nQuestions prospects and clients asked on Dulcy's recorded calls in the last 30 days (no names; a strong source):\n${calls.map((q) => `- ${q}`).join('\n')}` : ''}`;
}

export function ideasAsk(quota: Record<string, number>): string {
  return `Return ${Object.values(quota).reduce((a, b) => a + b, 0) + 4} ideas, best first, at least: ${Object.entries(quota).map(([c, n]) => `${n} for "${c}"`).join(', ')}.
How to pick (Alex 2026-12-04): take in everything below (what the creators are posting and what their comments ask, Reddit, Agency Ignition, what is happening in Dulcy's own campaigns, replies and calls) and decide which videos would teach Alex's audience the most. The topic is Alex's own video, not a copy of a creator's. Each idea is educational, social proof, or otherwise useful to someone learning this, and is a lesson many people at that level need, never one prospect's odd reply.
Learning funnel: spread each channel's ideas across Beginner, Intermediate and Expert (about a third each), so someone at every stage has a video to watch.
Channels: Alex Woung (main) = everything about cold email, including replies and objections. Alex Woung Raw = agency owner and founder topics (niches, offers, pricing, sales calls, clients, systems, workdays, mindset); not cold-email-centric.
Evidence: what informed the idea (never invent a URL): a link from the creators' videos or Reddit threads listed below, a creator post or official update from the research notes, "community:agency-ignition" for an Agency Ignition question, or "dulcy:prospect-reply" / "dulcy:sales-call". Vendor blogs and articles do not count. At least half the ideas must cite a creator video, Reddit thread or Agency Ignition question; Dulcy data then supplies the real examples. At most half may rest only on Dulcy data.
Never repeat a topic in the "Already made or rejected" list, even with new words: Alex archived most of those, and some are videos already posted.
Alex's own channels come first: favor topics like his BEST videos and stay away from topics like his WEAKEST ones (2026-12-05: offers, niches, AI and "keep it simple" did best; sales-call tips, upsells and how-to frameworks did worst). Your own topic, never a reaction to one creator's video.
Strong sources only (Alex 2026-12-05: "the weak ones sucks"): each idea needs a creator video with 1,000+ views on the same topic, a Reddit or Agency Ignition question, or real Dulcy examples. Never stretch a loosely related video, never build on one small video (under 1,000 views), no generic AI housekeeping tips (saving prompts, anonymizing data, picking a model; AI ideas are about using AI to win clients or run outreach), and no hiring, equity or staff-management topics unless Dulcy data shows the question.
Titles: a short claim or opinion like his best videos ("Keep Your Free Outreach Offer Simple", "Why 'We Serve Everyone' Loses Clients"), about 8 words, not "What I'd..." or "How I'd...".
Every Alex Woung (main) idea shows at least one real Dulcy example (a reply or call line) in "examples".
Ready to record: put the real Dulcy examples the video shows in "examples", quoted from the Dulcy data given, anonymized. Never a client's name, product, prices, revenue or other detail that points to one client. Never write "[ALEX: ...]" or any placeholder.`;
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
  const quota = scaledQuota(Object.fromEntries(channels.map((c) => [c.name, ideaQuota(c.perWeek || 1)])), Number(ctx.job.input.count) || 0);
  const want = Object.values(quota).reduce((a, b) => a + b, 0);
  const dulcy = await dulcyReplies(at);
  // Questions prospects and clients asked on recorded calls (Alex 2026-12-04: "if someone asks me an interesting question, that's a video").
  let calls: string[] = [];
  if (cfg.fathomApiKey && !ctx.dryRun) {
    try { calls = callQuestionsOf(await createFathomClient({ apiKey: cfg.fathomApiKey, baseUrl: cfg.fathomBaseUrl }).meetings(new Date(now.getTime() - 30 * DAY).toISOString(), 2)); }
    catch (e) { await ctx.log('Fathom calls not read', { err: String((e as Error).message) }, 'warn'); }
  }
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
    const vids = videoLines(src.videos, now), threads = threadLines(src.threads);
    feeds = [vids.length ? `Creators' newest YouTube videos, last 60 days, most viewed first (real, from their channel feeds):\n${vids.join('\n')}` : '',
      threads.length ? `Top Reddit threads this month:\n${threads.join('\n')}` : ''].filter(Boolean).join('\n\n');
    await ctx.log('Idea sources read', { videos: vids.length, threads: threads.length });
  }
  // Alex 2026-12-05: "what does the system think based on the videos I've been posting?" His own channels' best and
  // weakest videos steer the ideas, and his posted titles count as made (no repeat of a video already out).
  let own = ''; let posted: string[] = [];
  if (!ctx.dryRun) {
    try {
      const perf = await readPerformance({ baseUrl: cfg.sourceFeedsBaseUrl, refresh: true });
      own = ownChannelLines(perf.channels);
      posted = perf.channels.flatMap((c) => c.videos.map((x) => x.title));
    } catch (e) { await ctx.log('Own channels not read', { err: String((e as Error).message) }, 'warn'); }
  }
  const recent = await at.list(CONTENT, `IS_AFTER(CREATED_TIME(),DATEADD(NOW(),-120,'days'))`, [CF.title], 200, { sortField: 'Date', sortDesc: true });
  const titles = [...posted, ...recent.map((r) => v(r.fields[CF.title])).filter(Boolean)];
  if (ctx.dryRun) return { message: `Would research and add ${want} ideas (dry run: Claude not called)`, existing: titles.length };
  const claude = createClaude({ tag: { agent: 'Sienna', job: 'content ideas' }, apiKey: cfg.anthropicApiKey, model: cfg.lightModel, baseURL: cfg.anthropicBaseUrl });
  const research = await ctx.paid({
    callKey: `sienna-research:${etYmd(now)}:${ctx.job.id}`, provider: 'anthropic', units: 1, scope: 'record',
    run: () => claude.research(researchSystem(), researchAsk(want, titles, community, dulcy.questions, calls) + (feeds ? `\n\nAlready read for you (start from these; search for their comment-section questions, LinkedIn and X posts):\n${feeds}` : ''), 15),
    dryRunResult: () => '',
  });
  const ideas = await ctx.paid({
    callKey: `sienna-ideas:${etYmd(now)}:${ctx.job.id}`, provider: 'anthropic', units: 1, scope: 'record',
    run: () => claude.structured(Ideas, [siennaSystem(cfg.knowledgeDir), knowledge(cfg.knowledgeDir)], ideasAsk(quota),
      `${own ? `Alex's own channels, last 15 videos each (lean toward topics and title styles like BEST; avoid topics like WEAKEST):\n${own}\n\n` : ''}${feeds ? `${feeds}\n\n` : ''}${community ? `Agency Ignition questions, last 30 days (cite as "community:agency-ignition"):\n${community}\n\n` : ''}Already made or rejected (last 120 days; do not repeat these topics):\n${titles.slice(0, 150).map((t) => `- ${t}`).join('\n')}\n\nResearch notes:\n${research}${dulcy.examples ? `\n\nReal Dulcy prospect replies, last 60 days, by type (anonymized; the only source of real examples):\n${dulcy.examples}` : ''}${calls.length ? `\n\nQuestions asked on Dulcy's recorded calls, last 30 days (anonymized):\n${calls.map((q) => `- ${q}`).join('\n')}` : ''}`, 'high', ideasMaxTokens(want)),
    dryRunResult: () => ({ ideas: [] }),
  });
  const friday = nextFriday(now); const made: string[] = [];
  const existingKeys = new Set((await at.list(CONTENT, `LEFT({Idea Source Key},7)='sienna:'`, [CF.ideaKey], 500)).map((r) => v(r.fields[CF.ideaKey])));
  const taken: Record<string, number> = {};
  let dulcyOnly = 0;
  // Repeats by meaning (Alex 2026-12-05: 8 of 13 ideas repeated kept or archived ones under new words).
  const repeats = new Set<number>(); const weak = new Set<number>();
  if (ideas.ideas.length) {
    try {
      const check = await ctx.paid({
        callKey: `sienna-repeats:${etYmd(now)}:${ctx.job.id}`, provider: 'anthropic', units: 1, scope: 'record',
        run: () => claude.structured(Repeats, [], `You check video ideas. A new idea repeats an old one when a viewer would see the same lesson or the same question answered, even with different words. Two new ideas citing the same creator video for the same lesson also repeat.\n${WEAK_IDEA_RULES}`,
          `Old ideas:\n${titles.slice(0, 200).map((t) => `- ${t}`).join('\n')}\n\nNew ideas (with their sources):\n${ideas.ideas.map((x, n) => `${n}. ${x.title}${x.examples.length ? ' [has real Dulcy examples]' : ''}\n   ${x.evidence.map((e) => `${e.url}: ${e.signal}`).join(' | ').slice(0, 400)}`).join('\n')}\n\nMark repeats (also of an earlier new idea; keep the first) and weak ideas.`, 'low'),
        dryRunResult: () => ({ repeats: [] as number[], weak: [] as number[] }),
      });
      for (const n of check.repeats) repeats.add(n);
      for (const n of check.weak ?? []) weak.add(n);
    } catch (e) { await ctx.log('Repeat check not run', { err: String((e as Error).message) }, 'warn'); }
  }
  const madeTitles: string[] = [];
  for (const [n, raw] of ideas.ideas.entries()) {
    if (repeats.has(n) || [...titles, ...madeTitles].some((t) => sameTopic(t, raw.title))) { await ctx.log('Idea dropped: repeats an earlier idea', { title: raw.title }); continue; }
    if (weak.has(n)) { await ctx.log('Idea dropped: weak (small or stretched source, generic tip, off-topic)', { title: raw.title }); continue; }
    // Alex 2026-12-04: an idea counts only with real demand (creators, community threads, Dulcy's own data); vendor blogs are dropped.
    const i = { ...raw, evidence: raw.evidence.filter((e) => evidenceOk(e.url)) };
    if (!i.evidence.length) { await ctx.log('Idea dropped: no creator, community or Dulcy source', { title: i.title, urls: raw.evidence.map((e) => e.url) }); continue; }
    // At most half rest only on Dulcy's own data (2026-12-04: a run of only prospect replies was too narrow).
    const onlyDulcy = i.evidence.every((e) => e.url.startsWith('dulcy:'));
    if (onlyDulcy && dulcyOnly >= Math.ceil(want / 2)) { await ctx.log('Idea dropped: already half the ideas from Dulcy data only', { title: i.title }); continue; }
    // Reply and objection topics go on the main (cold email) channel (RULES 2026-12-04).
    const ch = isReplyTopic(i.title) && quota['Alex Woung'] !== undefined ? 'Alex Woung' : quota[i.channel] !== undefined ? i.channel : channels[0].name;
    if ((taken[ch] ?? 0) >= (quota[ch] ?? want) || made.length >= want) continue;
    const key = `sienna:${friday}:${slug(i.title)}`;
    if (existingKeys.has(key) || titles.some((t) => slug(t) === slug(i.title))) continue;
    await ctx.step(`idea:${key}`, async () => at.create(CONTENT, {
      [CF.title]: i.title, [CF.status]: 'Review', [CF.ideaDecision]: 'Needs Review', [CF.source]: 'Generated Idea', [CF.channel]: ch, [CF.platform]: ['YouTube'], ...(ch === 'Alex Woung' ? { [CF.style]: 'Long Form' } : {}), [CF.type]: i.type,
      [CF.date]: friday, [CF.ideaScore]: Math.max(0, Math.min(100, Math.round(i.score))), [CF.ideaUrl]: i.evidence.find((e) => /^https?:/.test(e.url))?.url ?? '', [CF.ideaCommunity]: i.source ? `Sienna: ${i.source}` : 'Sienna web research', [CF.ideaKey]: key,
      [CF.description]: `**Angle:** ${i.angle}\n\n**Hook:** ${i.hook}\n\n**Level:** ${i.level}\n\n**Pillar:** ${i.pillar}`,
      [CF.ideaReason]: ideaReasonText(i.why_now, i.examples.map(stripGreetingNames), i.evidence),
    }));
    taken[ch] = (taken[ch] ?? 0) + 1;
    if (onlyDulcy) dulcyOnly++;
    madeTitles.push(i.title);
    made.push(`${ch === 'Alex Woung Raw' ? '[Raw] ' : ''}[${i.level}] ${i.title} (${Math.round(i.score)})`);
  }
  const ideasText = `*Sienna: ${made.length} video ideas for Friday ${friday}* (in the Content Center, Status "Review")\n${made.map((m, n) => `${n + 1}. ${m}`).join('\n')}\nApprove the ones you want in the Content Center with a recording date. Thursday I'll write the scripts for those.`;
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
      run: () => claude.structured(Script, [siennaSystem(cfg.knowledgeDir), knowledge(cfg.knowledgeDir), samples ? `# How Alex actually talks (recent videos)\n${samples}` : '',
        dulcy.examples ? `# Real Dulcy prospect replies, last 60 days (anonymized; the only source of real examples; show them on screen as [SCREEN] cues)\n${dulcy.examples}` : ''],
        v(f[CF.channel]) === 'Alex Woung Raw'
          ? 'Format: Raw channel video: unpolished talking head, one point, about 3-6 minutes. Write short talking points in Alex\'s words (not a word-for-word script), one strong opening line, no B-roll cues.'
          : `Format: ${v(f[CF.style]) || 'Long Form'} YouTube video, about 8-12 minutes for Long Form, under 60 seconds for Shorts.`,
        `Title: ${v(f[CF.title])}\n\n${v(f[CF.description])}\n\nWhy people want it:\n${v(f[CF.ideaReason])}`, 'high'),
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
