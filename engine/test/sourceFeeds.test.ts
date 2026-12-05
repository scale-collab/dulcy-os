import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeed, parseReddit, videoLines, threadLines, readSources, sameTopic, stripGreetingNames, isReplyTopic, CREATOR_CHANNELS } from '../src/agents/sourceFeeds.js';
import { evidenceOk, anonymizeReply } from '../src/agents/sienna.js';

const FEED = `<feed><entry><yt:videoId>abcdefghijk</yt:videoId><title>How I booked 59 calls in 8 days &amp; why</title><published>2026-11-20T10:00:00+00:00</published><media:statistics views="12345"/></entry>
<entry><yt:videoId>zzzzzzzzzzz</yt:videoId><title>Old one</title><published>2026-01-01T10:00:00+00:00</published><media:statistics views="999999"/></entry></feed>`;

test('Creator feeds (2026-12-05): titles, links, dates and views; old videos left out; most viewed first', () => {
  const v = parseFeed(FEED, 'Mitchell Keller');
  assert.equal(v.length, 2);
  assert.deepEqual(v[0], { creator: 'Mitchell Keller', raw: false, title: 'How I booked 59 calls in 8 days & why', url: 'https://www.youtube.com/watch?v=abcdefghijk', published: '2026-11-20', views: 12345 });
  const lines = videoLines(v, new Date('2026-12-05T12:00:00Z'));
  assert.equal(lines.length, 1, 'older than 60 days dropped');
  assert.match(lines[0], /Mitchell Keller: "How I booked 59 calls in 8 days & why" · 12,345 views · 2026-11-20 · https:\/\/www\.youtube\.com\/watch\?v=abcdefghijk/);
  assert.ok(evidenceOk('https://www.youtube.com/watch?v=abcdefghijk'));
  assert.ok(CREATOR_CHANNELS.every((c) => /^UC[A-Za-z0-9_-]{22}$/.test(c.id)));
});

test('Reddit threads: link, upvotes, comments; stickied posts skipped', () => {
  const t = parseReddit({ data: { children: [
    { data: { title: 'Rules thread', permalink: '/r/coldemail/x/', stickied: true, ups: 5 } },
    { data: { title: 'My reply rate dropped to 0.5%', permalink: '/r/coldemail/comments/1/', ups: 120, num_comments: 40, created_utc: 1764000000 } },
  ] } }, 'coldemail');
  assert.equal(t.length, 1);
  assert.match(threadLines(t)[0], /r\/coldemail: "My reply rate dropped to 0\.5%" · 120 upvotes · 40 comments · .* · https:\/\/www\.reddit\.com\/r\/coldemail\/comments\/1\//);
  assert.ok(evidenceOk(t[0].url));
});

test('A source that fails is skipped and named; the rest are read', async () => {
  const r = await readSources({ get: async (u) => { if (u.includes('reddit')) throw new Error('reddit answered 403'); return FEED; } });
  assert.equal(r.videos.length, CREATOR_CHANNELS.length * 2);
  assert.equal(r.threads.length, 0);
  assert.ok(r.failed.some((f) => /r\/coldemail \(reddit answered 403\)/.test(f)));
});

test('Repeats by words: the 2026-12-05 run\'s repeats are caught, different topics are not', () => {
  assert.ok(sameTopic('I offer a free list of 1,000 contacts instead of asking for a call. Here is the email and the replies', "I offered a free list of 1,000 leads. Here's what people replied."));
  // Reworded repeats ("no skin in the game" told two ways) are left to Sienna's meaning check, not the word match.
  assert.ok(!sameTopic('Budget replies tell you who not to email', 'A prospect sent their own booking link. Use theirs'));
  // Shared subject words alone are not a repeat (job 17325 dropped these).
  assert.ok(!sameTopic('No Clients After 250 Cold Emails? How to Fix Your Offer, Targeting, and Follow-Up', 'Best Cold Email Offers for Agencies'));
  assert.ok(!sameTopic('No Clients After 250 Cold Emails? How to Fix Your Offer, Targeting, and Follow-Up', 'Cold Email Targeting: Narrow vs Broad'));
});

test('Names after a greeting are removed; Agency Ignition is a valid source; reply topics go to main', () => {
  assert.equal(stripGreetingNames('Hey Maria, I saw you booked a time'), 'Hey [name], I saw you booked a time');
  assert.match(anonymizeReply('Hi John Smith, thanks for the note'), /^Hi \[name\], thanks/);
  assert.ok(evidenceOk('community:agency-ignition'));
  assert.ok(isReplyTopic('How to answer \'why are you different\' when a prospect asks'));
  assert.ok(isReplyTopic('A plain "no thanks." Reply or let it go?'));
  assert.ok(!isReplyTopic('The unsexy parts of running an outbound agency'));
});

test('Stats (2026-12-05): each channel\'s posts with views, average, median, top 3 and low 3; Sienna gets best and weakest', async () => {
  const { channelStats, ownChannelLines, readPerformance, OWN_CHANNELS } = await import('../src/agents/sourceFeeds.js');
  const now = new Date('2026-12-05T12:00:00Z');
  const vids = [962, 635, 309, 116, 109, 54, 27, 23, 17].map((views, k) => ({ creator: 'Alex Woung', raw: false, title: `V${views}`, url: `https://www.youtube.com/watch?v=${String(k).padStart(11, 'a')}`, published: `2026-11-${String(10 + k).padStart(2, '0')}`, views }));
  vids.push({ creator: 'Alex Woung', raw: false, title: 'Fresh', url: 'https://www.youtube.com/watch?v=freshfreshf', published: '2026-12-04', views: 2 });
  const c = channelStats('Alex Woung', vids, now);
  assert.deepEqual(c.best.map((v) => v.views), [962, 635, 309]);
  assert.deepEqual(c.worst.map((v) => v.views), [17, 23, 27], 'a video under 2 days old is not called weak');
  assert.equal(c.median, 109); assert.equal(c.average, Math.round((962 + 635 + 309 + 116 + 109 + 54 + 27 + 23 + 17) / 9));
  assert.equal(c.videos[0].title, 'Fresh', 'newest first');
  const lines = ownChannelLines([c]);
  assert.match(lines, /BEST: "V962" · 962 views/); assert.match(lines, /WEAKEST: "V17" · 17 views/);
  const p = await readPerformance({ now, get: async (u) => { if (u.includes('reddit')) throw new Error('403'); return FEED.replace('2026-11-20', '2026-11-25'); } });
  assert.equal(p.channels.length, OWN_CHANNELS.length);
  assert.ok(p.space.length > 0 && p.space.every((v) => v.published >= '2026-11-05'), 'space = creator videos of the last 30 days');
  assert.ok(!p.failed.some((f) => f.startsWith('r/')), 'Reddit is not part of the stats');
});
