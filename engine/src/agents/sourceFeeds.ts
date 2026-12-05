// Sienna's idea sources, read directly (Alex 2026-12-05): the 24-idea run found 1 creator link in 13 ideas
// because web search returned nothing usable, so every idea fell back on Dulcy's own replies. Now the
// creators' newest YouTube videos (their public channel feeds: title, date, views; read-only, no key)
// and the top Reddit threads are fetched and handed to Sienna as a list she must cite from.

/** The creators Alex's audience watches (roster 2026-11-25 + 2026-12-04), with their YouTube channel ids (checked 2026-12-05). */
export const CREATOR_CHANNELS: { name: string; id: string; raw?: boolean }[] = [
  { name: 'Nick Abraham', id: 'UC_qSyKExMf1DPr8CeMmaLxw' },
  { name: 'Mitchell Keller', id: 'UCFyROaMf9dSZJ5kt56Ntdjg' },
  { name: 'Eric Nowoslawski', id: 'UC6ef5yDFz7gm8rARwX3HaDw' },
  { name: 'Daniel Fazio', id: 'UCAZYWlcFd2zcmAwwIxhHjRA' },
  { name: 'Cold Email Chris', id: 'UCpemlhj4JGC6X4BAsBWFd6g' },
  { name: 'Matt Lucero', id: 'UCBBQzPKqgtoKWhTvL-OyJHA' },
  { name: 'Leevi Eerola', id: 'UC2Ga3PE2tdbp4LofPwTFDMw' },
  { name: 'Alex Hormozi', id: 'UCrvchO1h6lWZAuGaa1LqX9Q', raw: true },
];
/** Communities Alex's audience asks in (Reddit, public JSON; may be refused from a server, then skipped). */
export const SUBREDDITS = ['coldemail', 'agency', 'EmailOutreach', 'sales', 'Entrepreneur'];

export type FeedVideo = { creator: string; raw: boolean; title: string; url: string; published: string; views: number };
export type Thread = { sub: string; title: string; url: string; ups: number; comments: number; created: string };

const unescape = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** A YouTube channel feed → its videos (title, link, published day, views). Pure. */
export function parseFeed(xml: string, creator: string, raw = false): FeedVideo[] {
  const out: FeedVideo[] = [];
  for (const e of String(xml ?? '').match(/<entry>[\s\S]*?<\/entry>/g) ?? []) {
    const id = /<yt:videoId>([A-Za-z0-9_-]{11})<\/yt:videoId>/.exec(e)?.[1];
    const title = /<title>([^<]*)<\/title>/.exec(e)?.[1];
    const published = /<published>([^<]+)<\/published>/.exec(e)?.[1] ?? '';
    if (!id || !title) continue;
    out.push({ creator, raw, title: unescape(title).trim(), url: `https://www.youtube.com/watch?v=${id}`, published: published.slice(0, 10), views: Number(/views="(\d+)"/.exec(e)?.[1] ?? 0) });
  }
  return out;
}

/** A subreddit's top.json → its threads (title, link, upvotes, comments, day). Pure. */
export function parseReddit(json: unknown, sub: string): Thread[] {
  const kids = (json as { data?: { children?: { data?: Record<string, unknown> }[] } })?.data?.children ?? [];
  return kids.map((k) => k.data ?? {}).filter((d) => d.title && d.permalink && !d.stickied).map((d) => ({
    sub, title: String(d.title).trim(), url: `https://www.reddit.com${String(d.permalink)}`,
    ups: Number(d.ups) || 0, comments: Number(d.num_comments) || 0,
    created: Number(d.created_utc) ? new Date(Number(d.created_utc) * 1000).toISOString().slice(0, 10) : '',
  }));
}

/** The list Sienna reads: newest first within the window, most viewed first, one line each with its link. Pure. */
export function videoLines(videos: FeedVideo[], now: Date, days = 60, max = 60): string[] {
  const since = now.getTime() - days * 86_400_000;
  return videos.filter((v) => !v.published || Date.parse(v.published) >= since)
    .sort((a, b) => b.views - a.views).slice(0, max)
    .map((v) => `- ${v.creator}${v.raw ? ' (Raw channel only)' : ''}: "${v.title}" · ${v.views.toLocaleString('en-US')} views · ${v.published} · ${v.url}`);
}
export function threadLines(threads: Thread[], max = 40): string[] {
  return threads.sort((a, b) => b.ups + b.comments * 3 - (a.ups + a.comments * 3)).slice(0, max)
    .map((t) => `- r/${t.sub}: "${t.title}" · ${t.ups} upvotes · ${t.comments} comments · ${t.created} · ${t.url}`);
}

type Get = (url: string) => Promise<string>;
const plainGet: Get = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`${new URL(url).hostname} answered ${r.status}`);
  return (await r.text()).slice(0, 3_000_000);
};

/** Reads every creator feed and subreddit; a source that fails is skipped and named in `failed`. */
export async function readSources(opts: { baseUrl?: string; get?: Get } = {}): Promise<{ videos: FeedVideo[]; threads: Thread[]; failed: string[] }> {
  const get = opts.get ?? plainGet;
  const yt = opts.baseUrl ? `${opts.baseUrl}/yt` : 'https://www.youtube.com';
  const rd = opts.baseUrl ? `${opts.baseUrl}/reddit` : 'https://www.reddit.com';
  const failed: string[] = [];
  const videos = (await Promise.all(CREATOR_CHANNELS.map(async (c) => {
    try { return parseFeed(await get(`${yt}/feeds/videos.xml?channel_id=${c.id}`), c.name, !!c.raw); }
    catch (e) { failed.push(`${c.name} (${(e as Error).message})`); return []; }
  }))).flat();
  const threads = (await Promise.all(SUBREDDITS.map(async (s) => {
    try { return parseReddit(JSON.parse(await get(`${rd}/r/${s}/top.json?t=month&limit=15`)), s); }
    catch (e) { failed.push(`r/${s} (${(e as Error).message})`); return []; }
  }))).flat();
  return { videos, threads, failed };
}

const STOP = new Set('the and for you your with what how why when that this from are was were have has into they them their our out not but can its get got about any every other just than then here there who will would should does did done more most some very'.split(' '));
/** A title's meaningful words, lightly stemmed ("replied", "replies" → "repli"). Pure. */
export function titleWords(t: string): Set<string> {
  return new Set(String(t ?? '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .map((w) => w.replace(/(ies|ied)$/, 'i').replace(/(ing|ed|es|s)$/, ''))
    .filter((w) => w.length > 2 && !STOP.has(w)));
}
/** Two titles on the same topic by their words (backstop for the meaning check). Pure. */
export function sameTopic(a: string, b: string): boolean {
  const A = titleWords(a), B = titleWords(b);
  if (A.size < 2 || B.size < 2) return false;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  return n / Math.min(A.size, B.size) >= 0.6;
}

/** Names after a greeting ("Hey Maria," → "Hey [name],"), for examples shown on screen. Pure. */
export const stripGreetingNames = (s: string) => String(s ?? '').replace(/\b(Hi|Hey|Hello|Dear|Thanks|Thank you)\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?\b/g, '$1 [name]');

/** Reply and objection topics belong on the main (cold email) channel (RULES 2026-12-04). Pure. */
export const isReplyTopic = (title: string) => /\b(repl(y|ies|ied|ying)|objection|prospects?|interested|not now|no thanks)\b/i.test(title);
