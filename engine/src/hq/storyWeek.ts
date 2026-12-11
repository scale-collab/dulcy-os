// Stories are a weekly job, not part of each video (Alex 2026-12-11: "it should be 1 weekly job… she draws from your
// videos for about the last 4 weeks… just make sure that there's no overlap"). Every Friday from 6 PM New York time
// Sienna writes next week's sequences (Mon, Tue, Wed, Thu, Sat, Sun; Friday off), each day from one of the main
// channel's videos of the last 4 weeks (least used first, never the same video two days running); the writer is told
// everything the last 4 weeks covered, so nothing repeats. When all are written, ONE Decision card asks Alex to approve
// the week ("I don't want to approve individual stories or individual days"). ✅ approves every sequence (Sienna then
// posts each frame at its time). Request changes naming a day ("Sunday: make it about X") rewrites only that day; the
// same card updates when it is back. Nothing is posted before the ✅.
import type { Config } from '../config.js';
import type { Db } from '../db/pool.js';
import { createAirtableClient } from '../providers/airtable.js';
import { DECISIONS, DF } from '../decisions/fields.js';
import type { HqAirtable } from './decisions.js';
import { CF, CONTENT } from '../agents/sienna.js';
import { XF, _resetContentCache } from './content.js';
import { CF_STORIES, FRAMEWORKS, SQ, STORY_CHANNEL, STORY_SEQ, decideStory, startWriter, storySettings, type StoryDeps } from './contentStories.js';
import { dayType } from './contentStoryJob.js';

export const WEEK_ACTION = 'Approve Story Week';
export const WEEK_AGENT = 'Sienna';
const BY = 'Sienna (weekly stories)';
const s = (v: unknown): string => (Array.isArray(v) ? s(v[0]) : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as any).name ?? (v as any).id ?? '') : String(v)).trim();
const ids = (v: unknown): string[] => (Array.isArray(v) ? v : []).map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x));
const addDays = (ymd: string, n: number) => { const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const dayName = (ymd: string) => DAY_NAMES[new Date(`${ymd}T12:00:00Z`).getUTCDay()];
export const shortDate = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

/**
 * The Monday of the week Sienna should be writing now: from Friday 6 PM New York time through Sunday, next week's;
 * other days, none (null). Pure.
 */
export function weekToWrite(nowMs: number): string | null {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', weekday: 'short' })
    .formatToParts(new Date(nowMs)).map((x) => [x.type, x.value]));
  const ymd = `${p.year}-${p.month}-${p.day}`;
  const wd = p.weekday as string, hour = Number(p.hour);
  if (wd === 'Fri' && hour >= 18) return addDays(ymd, 3);
  if (wd === 'Sat') return addDays(ymd, 2);
  if (wd === 'Sun') return addDays(ymd, 1);
  return null;
}
/** The story days of the week starting `monday` (Friday off). Pure. */
export const weekDays = (monday: string) => [0, 1, 2, 3, 5, 6].map((i) => addDays(monday, i));

export interface WeekVideo { id: string; title: string; publish: string; used: number }
/**
 * One video per day: only videos out by that day, least used in stories over the last 4 weeks first (then newest),
 * never the same video as the day before when another one fits. Pure.
 */
export function assignVideos(days: string[], videos: WeekVideo[]): Map<string, WeekVideo> {
  const used = new Map(videos.map((v) => [v.id, v.used]));
  const out = new Map<string, WeekVideo>();
  let prev = '';
  for (const day of days) {
    const ok = videos.filter((v) => v.publish <= day)
      .sort((a, b) => (used.get(a.id)! - used.get(b.id)!) || b.publish.localeCompare(a.publish) || a.id.localeCompare(b.id));
    const pick = ok.find((v) => v.id !== prev) ?? ok[0];
    if (!pick) continue;
    out.set(day, pick);
    used.set(pick.id, used.get(pick.id)! + 1);
    prev = pick.id;
  }
  return out;
}

/** The days a Request changes note is about (weekday names or "Dec 20"); none named = every day. Pure. */
export function daysInNotes(notes: string, days: string[]): string[] {
  const t = notes.toLowerCase();
  const re: Record<number, RegExp> = { 0: /\bsun(day)?s?\b/, 1: /\bmon(day)?s?\b/, 2: /\btue(s|sday)?s?\b/, 3: /\bwed(nesday)?s?\b/, 4: /\bthu(r|rs|rsday)?s?\b/, 6: /\bsat(urday)?s?\b/ };
  const hit = days.filter((d) => {
    const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
    const md = new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).toLowerCase(); // "dec 20"
    const day = Number(d.slice(8, 10));
    return re[wd]?.test(t) || t.includes(md) || new RegExp(`\\b${md.split(' ')[0]}\\w*\\.? ${day}(st|nd|rd|th)?\\b`).test(t);
  });
  return hit.length ? hit : days;
}

export interface WeekSeq { id: string; date: string; status: string; topic: string; video: string; frames: number; notes: string; error: string }
/** The card's text for the week. Pure. */
export function weekCard(monday: string, seqs: WeekSeq[]): { title: string; issue: string; checked: string; fix: string; details: string } {
  const sorted = [...seqs].sort((a, b) => a.date.localeCompare(b.date));
  const bad = sorted.filter((x) => x.status !== 'Needs Review');
  return {
    title: `Stories for the week of ${shortDate(monday).replace(/^\w+, /, '')} (${sorted.length})`,
    issue: `Sienna wrote next week's Instagram stories: ${sorted.length} days, 5 frames each, finished images in HQ (Content → Stories).${bad.length ? `\n⚠️ Not ready: ${bad.map((x) => `${dayName(x.date)} (${x.status}${x.error ? `: ${x.error.slice(0, 120)}` : ''})`).join(', ')}.` : ''}`,
    checked: 'Each day follows the SOP type. Numbers only from the videos. Not a repeat of the last 4 weeks. Photos checked by Sienna (crop to you, no strangers), none used in the last 4 weeks. Text white with a black outline.',
    fix: [...sorted.map((x) => `${shortDate(x.date)} · ${dayType(x.date).type}: ${x.topic || '(being written)'}${x.video ? ` (from "${x.video}")` : ''}`),
      '', '✅ approves all of them; Sienna posts each frame at its time.', 'Request changes: name the day ("Sunday: make it about X"); only that day is rewritten and this card updates.'].join('\n'),
    details: `Week ${monday}. Sequences: ${sorted.map((x) => `${dayName(x.date)} ${x.id}`).join(', ')}.`,
  };
}

type At = Pick<HqAirtable, 'get' | 'list' | 'create' | 'update'>;
export interface WeekDeps { at: At; db: Db; cfg: Config; now?: number; engine?: StoryDeps['engine'] }
const storyDeps = (d: WeekDeps, by = BY): StoryDeps => ({ at: d.at as any, db: d.db, cfg: d.cfg as any, by, now: d.now, engine: d.engine });

/** The week's sequences as the card shows them. */
export async function weekSeqs(d: WeekDeps, seqIds: string[]): Promise<WeekSeq[]> {
  const out: WeekSeq[] = [];
  for (const id of seqIds) {
    const r = await d.at.get(STORY_SEQ, id, [SQ.date, SQ.status, SQ.notes, SQ.error, SQ.parent, SQ.frameLinks, SQ.name]);
    if (!r) continue;
    const notes = s(r.fields[SQ.notes]);
    out.push({ id, date: s(r.fields[SQ.date]).slice(0, 10), status: s(r.fields[SQ.status]), topic: notes.match(/Topic: "([^"]+)"/)?.[1] ?? '', video: s(r.fields[SQ.name]).split(' · ').slice(1).join(' · '),
      frames: ids(r.fields[SQ.frameLinks]).length, notes, error: s(r.fields[SQ.error]) });
  }
  return out;
}

/**
 * Write the week starting `monday` (once): a sequence for each story day that has none yet, each from a video of the
 * last 4 weeks. Returns the week's sequence ids (new and already there).
 */
export async function planWeek(d: WeekDeps, monday: string): Promise<{ seqs: string[]; made: number; note: string }> {
  const days = weekDays(monday);
  const set = await storySettings(d.at as any);
  const all = await d.at.list(STORY_SEQ, 'TRUE()', [SQ.name, SQ.date, SQ.channel, SQ.status, SQ.parent], 3000);
  const main = all.filter((x) => s(x.fields[SQ.channel]) === STORY_CHANNEL && !/^(live )?test\b|\btest$/i.test(s(x.fields[SQ.name])) && s(x.fields[SQ.status]) !== 'Failed');
  const have = new Map(main.filter((x) => days.includes(s(x.fields[SQ.date]).slice(0, 10))).map((x) => [s(x.fields[SQ.date]).slice(0, 10), x.id]));
  const need = days.filter((x) => !have.has(x));
  // Videos of the last 4 weeks (out by the week's last day), with something to write from.
  const from = addDays(monday, -28), last = days[days.length - 1];
  const usedBy = new Map<string, number>();
  for (const x of main) { const dt = s(x.fields[SQ.date]).slice(0, 10); if (dt >= from) for (const v of ids(x.fields[SQ.parent])) usedBy.set(v, (usedBy.get(v) ?? 0) + 1); }
  const rows = need.length ? await d.at.list(CONTENT, 'TRUE()', [CF.title, CF.channel, XF.publishDate, CF_STORIES], 5000) : [];
  const videos: WeekVideo[] = [];
  for (const r of rows) {
    const pub = s(r.fields[XF.publishDate]).slice(0, 10);
    if (s(r.fields[CF.channel]) !== STORY_CHANNEL || !pub || pub < from || pub > last) continue;
    const v = await d.at.get(CONTENT, r.id, [CF.transcript, CF.script, CF.description]);
    if (![CF.transcript, CF.script, CF.description].some((k) => s(v?.fields[k]))) continue;
    videos.push({ id: r.id, title: s(r.fields[CF.title]) || 'Untitled', publish: pub, used: usedBy.get(r.id) ?? 0 });
    if (videos.length >= 12) break;
  }
  const pick = assignVideos(need, videos);
  const made: string[] = [];
  for (const [i, day] of need.entries()) {
    const v = pick.get(day);
    if (!v) continue;
    const id = await d.at.create(STORY_SEQ, {
      [SQ.name]: `${shortDate(day)} · ${v.title}`.slice(0, 200), [SQ.parent]: [v.id], [SQ.date]: day, [SQ.channel]: STORY_CHANNEL, [SQ.mode]: 'Evergreen',
      [SQ.framework]: FRAMEWORKS[(new Date(`${day}T12:00:00Z`).getUTCDay() + i) % FRAMEWORKS.length], [SQ.frames]: set.frames, [SQ.status]: 'Generating', [SQ.generate]: true,
    });
    made.push(id);
    const w = await startWriter(storyDeps(d), id, v.id);
    if (!w.ok) await d.at.update(STORY_SEQ, id, { [SQ.status]: 'Failed', [SQ.generate]: false, [SQ.error]: `The story writer did not start (${w.via}). Press "Write again".`.slice(0, 500) });
  }
  _resetContentCache();
  const seqs = days.map((x) => have.get(x) ?? made[need.filter((n) => pick.has(n)).indexOf(x)]).filter((x): x is string => !!x);
  const missing = need.filter((x) => !pick.has(x));
  return { seqs, made: made.length, note: missing.length ? `No video of the last 4 weeks for ${missing.map(dayName).join(', ')}.` : '' };
}

/** The card is waiting while any of the week's sequences is still being written. */
const writing = (x: WeekSeq) => x.status === 'Generating' || (x.status === 'Needs Review' && !/^Written v9/.test(x.notes)); // an older draft waits for the catch-up rewrite

/**
 * One pass (every 5 minutes): from Friday 6 PM plan next week once; when the week is written, post its card; while
 * the card waits, keep it in step with the sequences (a day rewritten after Request changes updates the card, which
 * also ends the revision lock).
 */
export async function storyWeekPass(d: WeekDeps): Promise<string> {
  const monday = weekToWrite(d.now ?? Date.now());
  if (monday && !(await d.db.query(`SELECT 1 FROM story_weeks WHERE monday=$1`, [monday])).rowCount) {
    // Claim the week first, so two passes never plan it twice.
    const claim = await d.db.query(`INSERT INTO story_weeks (monday, state) VALUES ($1,'planning') ON CONFLICT (monday) DO NOTHING RETURNING monday`, [monday]);
    if (claim.rowCount) {
      try {
        const p = await planWeek(d, monday);
        await d.db.query(`UPDATE story_weeks SET state='writing', seq_ids=$2, note=$3, updated_at=now() WHERE monday=$1`, [monday, JSON.stringify(p.seqs), p.note]);
      } catch (e) {
        await d.db.query(`DELETE FROM story_weeks WHERE monday=$1`, [monday]); // tried again next pass
        throw e;
      }
    }
  }
  const out: string[] = [];
  for (const w of (await d.db.query(`SELECT monday::text AS monday, state, seq_ids, decision_rec FROM story_weeks WHERE state IN ('writing','card') AND monday >= (now() - interval '8 days')::date ORDER BY monday`)).rows) {
    const seqIds: string[] = Array.isArray(w.seq_ids) ? w.seq_ids : [];
    if (!seqIds.length) continue;
    const seqs = await weekSeqs(d, seqIds);
    if (seqs.some(writing)) continue;
    const c = weekCard(w.monday, seqs);
    if (w.state === 'writing') {
      const rec = await d.at.create(DECISIONS, { [DF.title]: c.title, [DF.agent]: WEEK_AGENT, [DF.status]: 'New', [DF.client]: 'Dulcy (content)', [DF.issue]: c.issue, [DF.checked]: c.checked,
        [DF.fix]: c.fix, [DF.details]: c.details, [DF.action]: WEEK_ACTION, [DF.actionInput]: JSON.stringify({ monday: w.monday, seqs: seqIds }) });
      await d.db.query(`UPDATE story_weeks SET state='card', decision_rec=$2, updated_at=now() WHERE monday=$1`, [w.monday, rec]);
      out.push(`card ${w.monday}`);
      continue;
    }
    // The card waits: keep its text in step (only while it is pending).
    const r = /^rec/.test(String(w.decision_rec ?? '')) ? await d.at.get(DECISIONS, String(w.decision_rec), [DF.status, DF.fix, DF.issue]) : null;
    if (!r) continue;
    const st = s(r.fields[DF.status]);
    if (!['New', 'Waiting', 'Pending'].includes(st)) {
      await d.db.query(`UPDATE story_weeks SET state='decided', updated_at=now() WHERE monday=$1`, [w.monday]);
      continue;
    }
    if (s(r.fields[DF.fix]) !== c.fix || s(r.fields[DF.issue]) !== c.issue) {
      await d.at.update(DECISIONS, String(w.decision_rec), { [DF.title]: c.title, [DF.issue]: c.issue, [DF.fix]: c.fix, [DF.details]: c.details });
      out.push(`card updated ${w.monday}`);
    }
  }
  return out.join(', ');
}

/** ✅ on the week's card: every sequence of the week approved (Sienna then posts each frame at its time). */
export async function approveWeek(d: WeekDeps, input: { seqs?: unknown }, by: string): Promise<string> {
  const seqIds = (Array.isArray(input.seqs) ? input.seqs : []).filter((x): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x));
  if (!seqIds.length) throw new Error('No story sequences on this card: nothing approved.');
  const seqs = await weekSeqs(d, seqIds);
  // Check every day first, so a week is approved whole or not at all.
  const notReady = seqs.filter((x) => !['Needs Review', 'Approved', 'Posted'].includes(x.status) || (x.status === 'Needs Review' && !x.frames));
  if (notReady.length) throw new Error(`Not ready, nothing approved: ${notReady.map((x) => `${dayName(x.date)} is ${x.status || 'empty'}`).join(', ')}. Wait for it (or press Write again on it in HQ), then approve again.`);
  let n = 0;
  for (const x of seqs.filter((y) => y.status === 'Needs Review')) {
    const r = await decideStory(storyDeps(d, by), x.id, 'approve');
    if (r.status !== 200) throw new Error(`${dayName(x.date)}: ${r.error ?? r.status}`);
    n++;
  }
  return `${n} story sequences approved (${seqs.map((x) => dayName(x.date).slice(0, 3)).join(', ')}). Sienna posts each frame at its time.`;
}

/**
 * Request changes on the week's card: the days the notes name (none named = all) are rewritten with the notes as
 * their brief; the others stay as they are.
 */
export async function reviseWeek(d: WeekDeps, input: { seqs?: unknown }, notes: string, by: string): Promise<{ days: string[]; started: number }> {
  const seqIds = (Array.isArray(input.seqs) ? input.seqs : []).filter((x): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x));
  const seqs = await weekSeqs(d, seqIds);
  const target = new Set(daysInNotes(notes, seqs.map((x) => x.date)));
  let started = 0;
  const days: string[] = [];
  for (const x of seqs.filter((y) => target.has(y.date) && y.status !== 'Posted')) {
    await d.at.update(STORY_SEQ, x.id, { [SQ.brief]: `Alex's notes on this week (apply what is about ${dayName(x.date)}; the rest is for other days): ${notes}`.slice(0, 2000) });
    const r = await decideStory(storyDeps(d, by), x.id, 'rewrite');
    if (r.status === 200) { started++; days.push(dayName(x.date)); }
  }
  return { days, started };
}

/** The scheduler's pass (CONTENT_ENGINE=on: the engine writes the stories). */
export async function storyWeekTick(db: Db, cfg: Config): Promise<void> {
  const { contentEngineOn, contentJobActive, startContentJob } = await import('./contentJobs.js');
  if (!contentEngineOn(cfg) || !cfg.airtableApiKey) return;
  const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
  const engine = { start: (kind: any, vid: string, input?: Record<string, unknown>) => startContentJob(db, kind, vid, input ?? {}, BY), active: (vid: string) => contentJobActive(db, vid) };
  const r = await storyWeekPass({ at: at as any, db, cfg, engine });
  if (r) console.log(JSON.stringify({ level: 'info', message: 'weekly stories', did: r }));
}

/** The ✅ job (sienna.story_week_approve): record = the card, input = its Action Input. */
export async function storyWeekApproveStage(ctx: { db: Db; cfg: Config; job: { input?: any } }): Promise<{ message: string }> {
  const { contentEngineOn } = await import('./contentJobs.js');
  if (!contentEngineOn(ctx.cfg)) throw new Error('CONTENT_ENGINE is off: nothing approved.');
  const at = createAirtableClient({ apiKey: ctx.cfg.airtableApiKey!, baseId: ctx.cfg.airtableBaseId, baseUrl: ctx.cfg.airtableBaseUrl });
  return { message: await approveWeek({ at: at as any, db: ctx.db, cfg: ctx.cfg }, ctx.job.input ?? {}, 'Alex (weekly stories card)') };
}
