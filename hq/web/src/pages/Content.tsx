// Content. Batch 5 (2026-11-27): laid out like the Airtable Content Center, cleaner.
//   Needs you — what Alex must decide (ideas per channel, final clips, other steps), most important first.
//   Content   — the Content Center's main view: every item with its Next step, its script and all its steps.
//   Calendar  — the Content Center's recording, publishing and posted calendar.
//   Friday    — recording day: one idea per screen with the script and hooks.
// Round 4 (Alex, 2026-11-28): the "This week" tab is gone (its data problems are one line on Needs you,
// with one "Have Sienna fix it"); the ideas per channel fold closed; the real channel names ("Alex Woung",
// "Alex Woung Raw"); dates with slashes. Old #/content/week links open Needs you.
// Round 5 (Alex, 2026-11-28): the Content Center's buttons are HQ buttons (on each video's page), with
// Distribution per platform; Friday walks each idea step by step (hook, script, teleprompter, upload).
// No Airtable record links (RULES 2026-11-27). 2026-11-28: the final-clip approval moved into HQ too (on
// the video's page: Approve / Request changes), and #/content/items/<rec>/resource is the resource document.
// Everything is rendered as escaped text.
// 2026-12-07 (Alex): talk to Sienna beside Needs you and Content, like Ledger on Finances. "Ask Sienna" on an idea
// (or opening one video) pins that video in the box, so a tweak (title, hook, script…) is about that one.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api, type ContentCenterView, type ContentIdea, type FridayIdea } from '../api';
import { Button, Card, cx, Empty, ErrorBox, ExtLink, go, Icon, IconButton, Label, PageSkeleton, PageTitle, Pill, SectionHeader, setCount, timeAgo } from '../ui';
import { FixItButton } from '../fixIt';
import ContentItems from './content/ContentItems';
import ContentCalendar from './content/ContentCalendar';
import ContentResource from './content/ContentResource';
import ContentPerformanceView from './content/ContentPerformance';
import { DecideButtons, GammaBlock, Head, IdeaWhy, Notes, dateOnly, day, shortLabel } from './content/shared';
import { RunButton } from './content/ContentActions';
import { AddIdea, ChannelPicker, ContentSettings } from './content/ContentCenterParts';
import { useLive } from '../live';
import AgentChatBox, { type ChatAbout } from './AgentChatBox';

const VIEWS = [
  { key: 'needs', label: 'Needs you', short: 'Needs' },
  { key: 'items', label: 'Content', short: 'Content' },
  { key: 'calendar', label: 'Calendar', short: 'Calendar' },
  { key: 'friday', label: 'Friday', short: 'Friday' },
  { key: 'stats', label: 'Stats', short: 'Stats' },
] as const;
type View = (typeof VIEWS)[number]['key'];
const isView = (x?: string): x is View => VIEWS.some((v) => v.key === x);

/** #/content[/needs | items[/<rec>] | calendar | friday[/main|raw[/<n>]] | settings]; the old #/content/pipeline opens Content, #/content/week opens Needs you. */
export default function Content({ a, b, c }: { a?: string; b?: string; c?: string }) {
  const settings = a === 'settings';
  const view: View = a === 'pipeline' ? 'items' : isView(a) ? a : settings ? 'items' : 'needs';
  const [d, setD] = useState<ContentCenterView | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Parity: the Content Center's "Hide older and completed history" (unticked = history=1: rejected and older items too).
  const [history, setHistory] = useState(false);
  const load = useCallback((refresh = false) => {
    setBusy(true); setError('');
    const q = [refresh ? 'refresh=1' : '', history ? 'history=1' : ''].filter(Boolean).join('&');
    api<ContentCenterView>(`/content${q ? `?${q}` : ''}`).then((x) => { setD(x); setCount('content', x.counts.total); }).catch((e) => setError(e.message)).finally(() => setBusy(false));
  }, [history]);
  useEffect(() => load(), [load]);
  useLive(['content'], load, { delayMs: 1_500 });
  // The video Sienna's chat is about: picked with "Ask Sienna", or the video page you are on.
  const [about, setAbout] = useState<ChatAbout | null>(null);
  const pageVideo = view === 'items' && b && c !== 'resource' ? d?.pipeline.rows.find((r) => r.id === b) : undefined;
  useEffect(() => { if (pageVideo) setAbout({ id: pageVideo.id, title: pageVideo.title }); }, [pageVideo?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const ask = (x: ChatAbout) => { setAbout(x); if (!window.matchMedia('(min-width: 1280px)').matches) document.getElementById('sienna-chat')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  const chat = view === 'needs' || view === 'items';

  const fri = d?.friday;
  const kicker = fri ? `Recording ${dateOnly(fri.date)} · ${fri.channels.map((x) => `${x.label} ${x.ready}/${x.target} ready`).join(' · ')}` : 'Alex Woung and Alex Woung Raw';
  return (
    <div>
      <PageTitle title="Content" kicker={kicker} sub="Ideas, recording, editing, publishing and clips in one place."
        right={<div className="flex gap-2">
          <IconButton icon="wrench" label="Content settings" active={settings} onClick={() => go(settings ? 'content/items' : 'content/settings')} className="border border-line bg-surface" />
          <IconButton icon="refresh" label="Refresh" onClick={() => load(true)} className={cx('border border-line bg-surface', busy && '[&_svg]:animate-spin')} />
        </div>} />
      <div role="tablist" aria-label="Content views" className="grid grid-cols-5 gap-1 rounded-2xl border border-line bg-sunken p-1 sm:inline-flex">
        {VIEWS.map((x) => {
          const on = x.key === view && !settings;
          const n = x.key === 'needs' ? d?.counts.total ?? 0 : 0;
          return (
            <button key={x.key} role="tab" aria-selected={on} onClick={() => go(`content/${x.key}`)} aria-label={n ? `${x.label}, ${n}` : undefined}
              className={cx('relative flex min-h-11 min-w-0 items-center justify-center gap-1.5 rounded-xl px-0.5 text-[13px] font-semibold transition sm:px-3.5 sm:text-sm', on ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg')}>
              <span className="truncate sm:hidden">{x.short}</span><span className="hidden sm:inline">{x.label}</span>
              {/* On a phone the count sits on the corner so "Needs" is not cut off. */}
              {x.key === 'needs' && n > 0 && <span className="tabular absolute -right-0.5 -top-1 min-w-5 rounded-full bg-accent px-1 text-center text-[11px] leading-5 text-accent-fg sm:static sm:px-1.5 sm:text-xs sm:leading-normal">{n}</span>}
            </button>
          );
        })}
      </div>
      {error && <div className="mt-4"><ErrorBox error={error} retry={() => load()} /></div>}
      {!d && !error && <div className="mt-4"><PageSkeleton kind="list" /></div>}
      {settings && <div className="mt-5"><ContentSettings /></div>}
      {d && !settings && (
        <div className={cx('mt-5', chat && 'xl:grid xl:grid-cols-[minmax(0,1fr)_340px] xl:items-start xl:gap-6')}>
        <div className="min-w-0">
          {view === 'needs' && <NeedsView d={d} onChanged={() => load(true)} onAsk={ask} />}
          {view === 'items' && (c === 'resource' && b ? <ContentResource id={b} /> : <ContentItems d={d} id={b} onChanged={() => load(true)} history={history} onHistory={setHistory} />)}
          {view === 'calendar' && <ContentCalendar d={d} />}
          {view === 'friday' && <FridayView d={d} channel={b} index={Number(c) || 1} />}
          {view === 'stats' && <ContentPerformanceView />}
          <p className="mt-8 text-xs text-muted">From the Content OS tables, read {timeAgo(d.readAt) || 'just now'}; kept for 1 minute. HQ never posts on its own: it schedules a post only when you press Schedule. A record is deleted only when you type DELETE, and never once the video is posted.</p>
        </div>
        {chat && <AgentChatBox id="sienna-chat" agent="Sienna" role="Content" about={about} onClearAbout={() => setAbout(null)}
          intro={'Ask Sienna about your content, or press "Ask Sienna" on an idea to tweak it: the title, angle, hook, level, script or title options. She makes the change herself (logged, and you can undo it); approving and posting stay on the buttons.'}
          className="mt-10 h-[34rem] max-h-[calc(100dvh-9rem)] min-h-[26rem] scroll-mt-4 xl:sticky xl:top-6 xl:mt-0 xl:h-[calc(100dvh-14rem)] xl:max-h-[48rem] xl:min-h-[26rem]" />}
        </div>
      )}
    </div>
  );
}

/* ---------- Needs you: Alex's to-do for content, most important first ---------- */
function NeedsView({ d, onChanged, onAsk }: { d: ContentCenterView; onChanged: () => void; onAsk: (x: ChatAbout) => void }) {
  const [gone, setGone] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false);
  const nIdeas = d.needs.ideas.reduce((a, g) => a + g.items.filter((i) => !gone[i.id]).length, 0);
  const nothing = !nIdeas && !d.needs.finals.length && !d.needs.alexSteps.length;
  return (
    <div className="space-y-8">
      {/* The data problems (they were the "This week" tab): one line; open it for the list and one Fix it button. */}
      {d.notes.length > 0 && (
        <details className="group rounded-xl border border-warn/25 bg-warn-soft text-sm">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-4 py-2 font-medium text-fg sm:py-0 [&::-webkit-details-marker]:hidden">
            <Icon name="alert" size={16} className="shrink-0 text-warn" />
            <span className="min-w-0 flex-1 sm:truncate">{d.notes.length} data problem{d.notes.length === 1 ? '' : 's'} · {d.notes[0].problem}</span>
            <Icon name="chevronDown" size={16} className="shrink-0 text-muted transition group-open:rotate-180" />
          </summary>
          <div className="space-y-3 border-t border-warn/20 px-3 pb-3 pt-3">
            <Notes notes={d.notes} />
            <FixItButton agent="Sienna" title={`Content data problems (${d.notes.length})`} detail={d.notes.map((x) => `${x.problem}: ${x.data}. Fix (${x.owner}): ${x.fix}`).join('\n')} />
          </div>
        </details>
      )}
      {nothing && <Card><Empty icon="check" tone="good" title="Nothing needs you" sub="No ideas to decide and no final videos to check. Sienna adds ideas Friday at 7 AM." /></Card>}
      {adding ? <AddIdea onClose={() => setAdding(false)} onAdded={() => { setAdding(false); onChanged(); }} /> : <Button icon="plus" onClick={() => setAdding(true)}>Add content idea</Button>}

      {/* Ideas per channel: one dropdown each, closed (Alex, round 4: "one big list is elongated to read"). */}
      {d.needs.ideas.some((g) => g.items.length) && (
        <section>
          <Head title="Ideas to approve" icon="sparkles" sub="Open a channel. Approve puts the idea on the calendar; then press Generate script on the video (about a minute) or Skip script. Reject keeps it in the history." />
          <div className="space-y-2">
            {d.needs.ideas.filter((g) => g.items.length).map((g) => {
              const left = g.items.filter((i) => !gone[i.id]).length;
              return (
                <details key={g.key} className="group rounded-2xl border border-line bg-surface shadow-card">
                  <summary className="flex min-h-14 cursor-pointer list-none items-center gap-3 px-4 sm:px-5 [&::-webkit-details-marker]:hidden">
                    <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-fg">{g.label}</span>
                    <span className={cx('tabular shrink-0 rounded-full px-2 text-xs font-semibold leading-6', left ? 'bg-accent-soft text-accent-ink' : 'bg-sunken text-muted')}>{left} to approve</span>
                    <Icon name="chevronDown" size={18} className="shrink-0 text-muted transition group-open:rotate-180" />
                  </summary>
                  <div className="space-y-3 border-t border-line p-3 sm:p-4">
                    {g.items.map((i) => <IdeaCard key={i.id} idea={i} noChannel={g.key === 'none'} onChanged={onChanged} onAsk={onAsk} done={gone[i.id]} onDone={(msg) => setGone((x) => ({ ...x, [i.id]: msg }))} />)}
                  </div>
                </details>
              );
            })}
          </div>
        </section>
      )}

      {d.needs.finals.length > 0 && (
        <section>
          <Head title="Final videos to check" icon="film" sub="Sienna checked these clips. Open the video to watch each one and approve it or say what to change."
            right={<span className="tabular shrink-0 text-xs text-muted">{(() => { const k = d.needs.finals.reduce((a, f) => a + f.clips.length, 0); return `${k} clip${k === 1 ? '' : 's'}`; })()}</span>} />
          <div className="space-y-3">
            {d.needs.finals.map((f) => (
              <Card key={f.parentId} className="p-0">
                <button onClick={() => f.parentId && go(`content/items/${f.parentId}`)} className="flex w-full items-start justify-between gap-3 border-b border-line px-4 py-3 text-left hover:bg-hover sm:px-5">
                  <div className="min-w-0"><div className="break-words text-[15px] font-semibold text-fg">{f.title}</div><div className="text-xs text-muted">{shortLabel(f.channel)} · {f.clips.length} clip{f.clips.length === 1 ? '' : 's'}</div></div>
                  <Icon name="chevronRight" size={16} className="mt-1 shrink-0 text-muted" />
                </button>
                <ul className="divide-y divide-line">
                  {f.clips.map((c) => (
                    <li key={c.id} className="px-4 py-3 sm:px-5">
                      <div className="flex items-start justify-between gap-2"><div className="min-w-0 break-words text-[15px] font-medium text-fg">{c.name}</div>{c.score !== null && <Pill>Score {c.score}</Pill>}</div>
                      {c.qa && <div className="mt-1 text-sm text-good">{c.qa}</div>}
                      {c.hook && <div className="mt-1 break-words text-sm text-fg-2">Hook: {c.hook}</div>}
                      {c.watchUrl && <a href={c.watchUrl} target="_blank" rel="noopener noreferrer" className="mt-3 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-line-strong bg-surface px-4 text-[15px] font-semibold text-fg hover:bg-hover sm:w-auto"><Icon name="play" size={16} />Watch</a>}
                    </li>
                  ))}
                </ul>
                <div className="border-t border-line px-4 py-3 sm:px-5">
                  <Button tone="primary" icon="check" className="w-full sm:w-auto" onClick={() => f.parentId && go(`content/items/${f.parentId}`)}>Review and approve</Button>
                </div>
              </Card>
            ))}
          </div>
        </section>
      )}
      {d.needs.waitingForSienna > 0 && <p className="text-sm text-muted"><Icon name="clock" size={14} className="mr-1 inline align-[-2px]" />{d.needs.waitingForSienna} more clip{d.needs.waitingForSienna === 1 ? '' : 's'} wait for Sienna's check first.</p>}

      {d.needs.alexSteps.length > 0 && (
        <section>
          <Head title="Other steps waiting on you" icon="list" sub="Tap one: the video's page has the button for it." right={<span className="tabular shrink-0 text-xs text-muted">{d.needs.alexSteps.length}</span>} />
          <Card className="overflow-hidden p-0">
            <ul className="divide-y divide-line">
              {d.needs.alexSteps.map((s) => (
                <li key={s.id}>
                  <button onClick={() => go(`content/items/${s.id}`)} className="group flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-hover sm:px-5">
                    <div className="min-w-0 flex-1"><div className="text-[15px] font-semibold text-fg">{s.step}</div><div className="break-words text-sm text-fg-2">{s.title} <span className="text-muted">· {shortLabel(s.channel)}</span></div></div>
                    <Icon name="chevronRight" size={16} className="mt-1 shrink-0 text-faint group-hover:text-muted" />
                  </button>
                </li>
              ))}
            </ul>
          </Card>
        </section>
      )}

      {d.log.length > 0 && (
        <details className="rounded-2xl border border-line bg-surface px-4 py-3 text-sm shadow-card sm:px-5">
          <summary className="flex min-h-9 cursor-pointer items-center gap-2 font-semibold text-fg"><Icon name="history" size={16} className="text-muted" />Changes from HQ ({d.log.length})</summary>
          <ul className="mt-2 divide-y divide-line">
            {d.log.map((l, n) => (
              <li key={n} className="py-2">
                <div className="text-fg-2"><span className="font-medium text-fg">{l.by}</span> {logVerb(l.action)} "{l.title}" · <span className="text-muted">{timeAgo(l.at)}</span></div>
                <div className="break-words text-xs text-muted">{l.changes.map((c) => `${c.field}: ${String(c.from || 'empty')} → ${String(c.to ?? 'empty')}`).join(' · ')}</div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** What a Changes-from-HQ line did (hq_content_log action). */
const LOG_VERB: Record<string, string> = {
  idea_approve: 'approved', idea_reject: 'rejected', idea_add: 'added the idea', set_channel: 'set the channel of', set_recording_date: 'changed the recording date of',
  set_publish_date: 'changed the publish date of', youtube_save: 'saved the YouTube details of', delete: 'deleted', settings_save: 'saved', draft_approve: 'approved the post',
  draft_changes: 'asked for changes to', draft_schedule: 'scheduled', draft_published: 'recorded the post', post_stats: 'recorded the stats of',
};
const logVerb = (a: string) => LOG_VERB[a] ?? (a.startsWith('run_') ? `pressed ${a.slice(4)} on` : a.startsWith('draft_') ? 'updated the post' : 'changed');

function IdeaCard({ idea, done, onDone, noChannel, onChanged, onAsk }: { idea: ContentIdea; done?: string; onDone: (msg: string) => void; noChannel?: boolean; onChanged?: () => void; onAsk?: (x: ChatAbout) => void }) {
  if (done) return <Card className="flex items-start gap-3 py-4"><Icon name="check" size={18} className="mt-0.5 text-good" /><div className="min-w-0"><div className="break-words font-semibold text-fg">{idea.title}</div><div className="text-sm text-fg-2">{done}</div></div></Card>;
  return (
    <Card className="p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <button onClick={() => go(`content/items/${idea.id}`)} className="min-w-0 break-words text-left text-[17px] font-semibold leading-snug text-fg hover:underline">{idea.title}</button>
        {idea.score !== null && <Pill tone={idea.score >= 80 ? 'accent' : 'plain'}>{idea.score}</Pill>}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        <span>By {idea.by}</span>
        {idea.proposed && <span>· {timeAgo(idea.proposed)}</span>}
        {idea.decision !== 'Needs Review' && <Pill tone="info">{idea.decision}</Pill>}
        {idea.sourceUrl && !(idea.sources ?? []).length && <ExtLink href={idea.sourceUrl} className="max-sm:inline-flex max-sm:min-h-10 max-sm:items-center">{idea.source || 'Source'}</ExtLink>}
      </div>
      <IdeaWhy idea={idea} />
      {noChannel && <div className="mt-4"><ChannelPicker id={idea.id} channel="" onDone={() => onChanged?.()} /></div>}
      <DecideButtons id={idea.id} onDone={onDone} className="mt-4" />
      {onAsk && <button onClick={() => onAsk({ id: idea.id, title: idea.title })} className="mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-xl px-2 text-sm font-semibold text-accent-ink transition hover:bg-hover"><Icon name="sparkles" size={15} />Ask Sienna to tweak it</button>}
    </Card>
  );
}

/* ---------- Friday: one idea per screen ---------- */
function FridayView({ d, channel, index }: { d: ContentCenterView; channel?: string; index: number }) {
  const chans = d.friday.channels;
  const ch = chans.find((x) => x.key === channel) ?? chans.find((x) => x.items.length) ?? chans[0];
  const items = ch?.items ?? [];
  const i = Math.min(Math.max(1, index), Math.max(1, items.length));
  const it = items[i - 1];
  const to = (n: number) => go(`content/friday/${ch.key}/${n}`);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input,textarea,select')) return;
      // The teleprompter (a modal) uses the arrows for speed: never change idea under it (stress test 2026-12-04).
      if (e.defaultPrevented || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (e.key === 'ArrowRight' && i < items.length) to(i + 1);
      if (e.key === 'ArrowLeft' && i > 1) to(i - 1);
    };
    window.addEventListener('keydown', on); return () => window.removeEventListener('keydown', on);
  });
  if (!ch) return null;
  return (
    <div>
      <Head title={`Recording day · ${dateOnly(d.friday.date)}`} icon="film" sub="This Friday's approved ideas in recording order. One per screen, step by step: hook, script, teleprompter, upload." />
      <div role="tablist" aria-label="Channel" className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-sunken p-1 sm:inline-grid sm:min-w-80">
        {chans.map((x) => (
          <button key={x.key} role="tab" aria-selected={x.key === ch.key} onClick={() => go(`content/friday/${x.key}`)}
            className={cx('flex min-h-11 items-center justify-center gap-2 rounded-lg px-3 text-[15px] font-semibold transition', x.key === ch.key ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg')}>
            {x.label}<span className={cx('tabular text-sm', x.ready >= x.target ? 'text-good' : 'text-warn')}>{x.ready}/{x.target}</span>
          </button>
        ))}
      </div>
      <div className="mt-3 text-sm text-fg-2">
        {ch.ready} of {ch.target} ready to record{ch.approved > ch.ready ? ` · ${ch.approved - ch.ready} still without a script` : ''}{ch.approved < ch.target ? ` · ${ch.target - ch.approved} more to approve` : ''}
      </div>
      {!it ? (
        <Card className="mt-4"><Empty icon="film" title={`No approved ${ch.label} ideas for Friday`} sub="Approve ideas in Needs you, then press Generate script on each video (or Skip script)."><Button onClick={() => go('content/needs')} icon="sparkles">Needs you</Button></Empty></Card>
      ) : (
        <>
          {items.length > 1 && (
            <div aria-label="Ideas" className="mt-3 flex flex-wrap gap-1.5">
              {items.map((x, n) => (
                <button key={x.id} onClick={() => to(n + 1)} aria-current={n + 1 === i ? 'true' : undefined} aria-label={`Idea ${n + 1}: ${x.title}`}
                  className={cx('tabular grid h-10 min-w-10 place-items-center rounded-full border text-sm font-semibold', n + 1 === i ? 'border-accent bg-accent-soft text-accent-ink' : x.scriptReady ? 'border-line bg-surface text-fg-2' : 'border-warn/40 bg-warn-soft text-warn')}>{n + 1}</button>
              ))}
            </div>
          )}
          <FridayCard key={it.id} it={it} n={i} of={items.length} raw={ch.key === 'raw'} onNextIdea={i < items.length ? () => to(i + 1) : undefined} />
          <div className="sticky bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-10 mt-4 grid grid-cols-2 gap-2 rounded-2xl border border-line bg-surface/95 p-2 shadow-pop backdrop-blur md:bottom-4">
            <Button size="lg" icon="arrowLeft" disabled={i <= 1} onClick={() => to(i - 1)}>Previous</Button>
            <Button size="lg" tone="primary" disabled={i >= items.length} onClick={() => to(i + 1)}>Next<Icon name="arrowRight" size={19} strokeWidth={2.1} /></Button>
          </div>
        </>
      )}
    </div>
  );
}

function Block({ label, children, tone }: { label: string; children: ReactNode; tone?: 'warn' }) {
  return (
    <section className={cx('mt-6', tone === 'warn' && 'rounded-xl border border-warn/30 bg-warn-soft p-4')}>
      <Label>{label}</Label>
      <div className="mt-2">{children}</div>
    </section>
  );
}
/**
 * One Friday idea, walked through step by step (Alex, round 5: "Friday is fine if it walks me through the
 * scripts step by step"): 1 pick a hook, 2 read the script, 3 record with the teleprompter (the hook you
 * picked, then the script, scrolling), 4 upload and press Sync Frame.io. Next step / Next idea at the bottom.
 */
const FRIDAY_STEPS = ['Hook', 'Script', 'Teleprompter', 'Upload'] as const;
function FridayCard({ it, n, of, raw, onNextIdea }: { it: FridayIdea; n: number; of: number; raw: boolean; onNextIdea?: () => void }) {
  const [step, setStep] = useState(0);
  const [hook, setHook] = useState(0);
  const [prompter, setPrompter] = useState(false);
  const [synced, setSynced] = useState('');
  const hooks = it.hooks.length ? it.hooks : it.ideaHook ? [it.ideaHook] : [];
  const spoken = [hooks[hook] ?? '', it.script].filter(Boolean).join('\n\n');
  return (
    <Card className="mt-4 p-5 sm:p-8">
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
        <span className="tabular font-semibold text-fg-2">{n} of {of}</span>
        {it.recordingDate && <span>· record {day(it.recordingDate)}</span>}
        {it.publishDate && <span>· publish {day(it.publishDate)}</span>}
        {it.late && <Pill tone="warn">From an earlier week</Pill>}
        {!it.scriptReady && <Pill tone="warn">No script yet</Pill>}
      </div>
      <h2 className="mt-2 break-words text-2xl font-bold leading-tight tracking-tight text-fg sm:text-[32px]">{it.title}</h2>

      {/* The four steps of recording this idea */}
      <ol aria-label="Recording steps" className="mt-5 grid grid-cols-4 gap-1 rounded-xl border border-line bg-sunken p-1">
        {FRIDAY_STEPS.map((label, k) => (
          <li key={label}>
            <button onClick={() => setStep(k)} aria-current={k === step ? 'step' : undefined}
              className={cx('flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg px-1 text-[13px] font-semibold transition sm:text-sm', k === step ? 'bg-surface text-fg shadow-card' : k < step ? 'text-good' : 'text-muted hover:text-fg')}>
              <span className={cx('tabular hidden h-5 w-5 shrink-0 place-items-center rounded-full text-[11px] sm:grid', k === step ? 'bg-accent text-accent-fg' : k < step ? 'bg-good-soft text-good' : 'border border-line-strong')}>{k < step ? <Icon name="check" size={11} strokeWidth={2.8} /> : k + 1}</span>
              <span className="truncate sm:hidden">{label === 'Teleprompter' ? 'Prompter' : label}</span><span className="hidden truncate sm:inline">{label}</span>
            </button>
          </li>
        ))}
      </ol>

      {step === 0 && (
        <Block label={hooks.length > 1 ? 'Step 1 · Pick the hook you will say first' : 'Step 1 · The hook'}>
          {hooks.length ? (
            <div role="radiogroup" aria-label="Hooks" className="space-y-2">
              {hooks.map((h, k) => (
                <button key={h} role="radio" aria-checked={k === hook} onClick={() => setHook(k)}
                  className={cx('flex w-full items-start gap-3 rounded-xl border p-4 text-left text-lg leading-7 text-fg sm:text-xl sm:leading-8', k === hook ? 'border-accent bg-accent-soft' : 'border-line bg-surface hover:border-line-strong')}>
                  <span className={cx('mt-1.5 h-4 w-4 shrink-0 rounded-full border-2', k === hook ? 'border-accent bg-accent' : 'border-line-strong')} aria-hidden="true" />{h}
                </button>
              ))}
            </div>
          ) : <p className="text-[15px] text-muted">No hook written. Open with the main point.{it.angle ? ` Angle: ${it.angle}` : ''}</p>}
        </Block>
      )}

      {step === 1 && (
        <>
          <Block label={`Step 2 · ${raw ? 'Talking points' : 'Script'}`}>
            {it.script ? <div className="whitespace-pre-wrap break-words text-lg leading-8 text-fg sm:text-xl sm:leading-9">{it.script}</div>
              : <p className="text-[15px] text-muted">Not written yet. Press Generate script on the video's page (about a minute), or Skip script if it needs none.{it.angle ? ` Angle: ${it.angle}` : ''}</p>}
          </Block>
          {it.checks.length > 0 && <Block label="Check before recording" tone="warn"><ul className="list-disc space-y-1 pl-5 text-[15px] text-fg">{it.checks.map((c) => <li key={c}>{c}</li>)}</ul></Block>}
          {it.titles.length > 0 && <Block label="Title options"><ul className="list-disc space-y-1 pl-5 text-[17px] text-fg">{it.titles.map((t) => <li key={t}>{t}</li>)}</ul></Block>}
          {it.thumbnail && <Block label="Thumbnail idea"><p className="text-[17px] text-fg">{it.thumbnail}</p></Block>}
          {!raw && <Block label="PDF slides (on screen)"><GammaBlock gamma={it.gamma} gammaUrl={it.gammaUrl} scriptReady={it.scriptReady} /></Block>}
        </>
      )}

      {step === 2 && (
        <Block label="Step 3 · Record with the teleprompter">
          <p className="text-[15px] text-fg-2">Full screen, large text, scrolling at your pace: {hooks[hook] ? 'the hook you picked, then ' : ''}the {raw ? 'talking points' : 'script'}. Space starts and stops it; the arrows change the speed; Esc closes it.</p>
          <Button className="mt-3" size="lg" tone="primary" icon="play" disabled={!spoken} onClick={() => setPrompter(true)}>Start teleprompter</Button>
          {!spoken && <p className="mt-2 text-sm text-warn">Nothing to read yet: the script is not written.</p>}
        </Block>
      )}

      {step === 3 && (
        <Block label="Step 4 · Upload, then Sync Frame.io">
          <ol className="list-decimal space-y-1.5 pl-5 text-[15px] text-fg">
            <li>Upload the recording to this video's Raw folder in Frame.io.</li>
            <li>Press "Sync Frame.io": it finds the file and marks the video Recorded.</li>
          </ol>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {it.rawFolderUrl && <a href={it.rawFolderUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line-strong bg-surface px-4 text-[15px] font-semibold text-fg hover:bg-hover"><Icon name="external" size={16} />Upload to the Raw folder</a>}
            {synced ? <span role="status" className="text-sm text-good">{synced}</span> : <RunButton id={it.id} b={{ kind: 'run', run: it.rawFolderUrl ? 'syncFrame' : 'setupFrame', label: it.rawFolderUrl ? 'Sync Frame.io' : 'Set up Frame.io' }} primary onDone={setSynced} />}
          </div>
          {!it.rawFolderUrl && <p className="mt-2 text-sm text-fg-2">No Raw folder yet: "Set up Frame.io" makes it, then upload and press Sync Frame.io.</p>}
          <div className="mt-4"><Button icon="list" onClick={() => go(`content/items/${it.id}`)}>See this video's steps</Button></div>
        </Block>
      )}

      <div className="mt-6 flex flex-wrap gap-2 border-t border-line pt-4">
        {step > 0 && <Button icon="arrowLeft" onClick={() => setStep(step - 1)}>Back</Button>}
        {step < FRIDAY_STEPS.length - 1
          ? <Button tone="accent" onClick={() => setStep(step + 1)}>Next: {FRIDAY_STEPS[step + 1]}<Icon name="arrowRight" size={17} strokeWidth={2.1} /></Button>
          : onNextIdea ? <Button tone="accent" onClick={onNextIdea}>Next idea<Icon name="arrowRight" size={17} strokeWidth={2.1} /></Button> : <span className="self-center text-sm text-good">Last idea for this channel.</span>}
      </div>
      {prompter && <Teleprompter title={it.title} text={spoken} onClose={() => setPrompter(false)} />}
    </Card>
  );
}

/** Full-screen teleprompter: large text that scrolls by itself. Space = start / stop, arrows = speed, Esc = close. */
function Teleprompter({ title, text, onClose }: { title: string; text: string; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(3); // 1–10
  const [size, setSize] = useState(40);
  useEffect(() => {
    if (!playing) return;
    let raf = 0; let last = performance.now(); let pos = box.current?.scrollTop ?? 0;
    // Keep the position as a float: at slow speeds one frame moves under a pixel, and scrollTop rounds that away (it stalled).
    const tick = (t: number) => { const el = box.current; if (el) { if (Math.abs(el.scrollTop - pos) > 2) pos = el.scrollTop; pos += ((t - last) / 1000) * speed * 12; el.scrollTop = pos; if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) setPlaying(false); } last = t; raf = requestAnimationFrame(tick); };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed]);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (['Escape', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) e.stopImmediatePropagation();
      if (e.key === 'Escape') onClose();
      else if (e.key === ' ') { e.preventDefault(); setPlaying((x) => !x); }
      else if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); setSpeed((x) => Math.min(10, x + 1)); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); setSpeed((x) => Math.max(1, x - 1)); }
    };
    window.addEventListener('keydown', on, true); // capture: runs before the Friday page's arrow keys
    const prev = document.body.style.overflow; document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', on, true); document.body.style.overflow = prev; };
  }, [onClose]);
  // On <body> (phone pass 2026-11-28): inside the page's fade-in it sat under the sticky header and the bottom bar.
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={`Teleprompter: ${title}`} className="fixed inset-0 z-50 flex flex-col bg-black pt-[env(safe-area-inset-top)] text-white">
      {/* The 30vh / 60vh room is on the text, not the scroll box: as box padding it pushed Close and the size buttons off a phone screen. */}
      <div ref={box} onClick={() => setPlaying((x) => !x)} className="min-h-0 flex-1 overflow-y-auto px-5 sm:px-16">
        <div className="mx-auto max-w-4xl whitespace-pre-wrap break-words pb-[60vh] pt-[30vh] font-semibold" style={{ fontSize: `${size}px`, lineHeight: 1.45 }}>{text}</div>
      </div>
      <div className="pointer-events-none absolute inset-x-0 top-[30vh] h-0.5 bg-white/25" aria-hidden="true" />
      <div className="flex flex-wrap items-center justify-center gap-2 border-t border-white/15 bg-black/90 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
        <button onClick={() => setPlaying((x) => !x)} className="inline-flex min-h-12 min-w-28 items-center justify-center gap-2 rounded-xl bg-white px-4 font-semibold text-black"><Icon name={playing ? 'pause' : 'play'} size={18} />{playing ? 'Pause' : 'Start'}</button>
        <span className="tabular inline-flex items-center gap-1 rounded-xl border border-white/25 px-1">
          <button aria-label="Slower" onClick={() => setSpeed((x) => Math.max(1, x - 1))} className="grid h-11 w-11 place-items-center text-xl">−</button>
          <span className="w-16 text-center text-sm">Speed {speed}</span>
          <button aria-label="Faster" onClick={() => setSpeed((x) => Math.min(10, x + 1))} className="grid h-11 w-11 place-items-center text-xl">+</button>
        </span>
        <span className="tabular inline-flex items-center gap-1 rounded-xl border border-white/25 px-1">
          <button aria-label="Smaller text" onClick={() => setSize((x) => Math.max(24, x - 4))} className="grid h-11 w-11 place-items-center text-sm">A−</button>
          <button aria-label="Larger text" onClick={() => setSize((x) => Math.min(80, x + 4))} className="grid h-11 w-11 place-items-center text-lg">A+</button>
        </span>
        <button onClick={() => { if (box.current) box.current.scrollTop = 0; setPlaying(false); }} className="inline-flex min-h-12 items-center gap-2 rounded-xl border border-white/25 px-4 font-semibold"><Icon name="undo" size={16} />Top</button>
        <button onClick={onClose} className="inline-flex min-h-12 items-center gap-2 rounded-xl border border-white/25 px-4 font-semibold"><Icon name="x" size={16} />Close</button>
      </div>
    </div>,
    document.body,
  );
}

/** Today's card: what content needs and Friday's count vs target. */
export function ContentCard() {
  const [d, setD] = useState<import('../api').ContentSummary | null>(null);
  useEffect(() => { api<import('../api').ContentSummary>('/content/summary').then((x) => { setD(x); setCount('content', x.counts.total); }).catch(() => setD(null)); }, []);
  if (!d) return null;
  const lines = [
    d.counts.ideas ? `${d.counts.ideas} idea${d.counts.ideas === 1 ? '' : 's'} to approve` : '',
    d.counts.finals ? `${d.counts.finals} final clip${d.counts.finals === 1 ? '' : 's'} to check` : '',
    d.counts.steps ? `${d.counts.steps} other step${d.counts.steps === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return (
    <section>
      <SectionHeader title="Content" icon="film" />
      <Card onClick={() => go(d.counts.total ? 'content/needs' : 'content/friday')} label="Open Content" className="p-4">
        <div className="text-[15px] font-semibold text-fg">{lines.length ? lines.join(' · ') : 'Nothing needs you'}</div>
        <div className="mt-1 text-sm text-fg-2">Recording {dateOnly(d.friday.date)}: {d.friday.channels.map((c) => `${c.label} ${c.ready}/${c.target} ready`).join(' · ')}</div>
        <div className="mt-2 flex items-center gap-1 text-sm font-semibold text-accent-ink">Open Content<Icon name="chevronRight" size={16} /></div>
      </Card>
    </section>
  );
}
