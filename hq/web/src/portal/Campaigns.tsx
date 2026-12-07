// Campaigns (Softr: Campaign Overview, Campaign Details, Campaign Review, Campaign Calendar). v3: under
// Home. Home lists the active ones; "All campaigns" is every campaign with a List / Calendar switch.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api';
import { Button, Card, cx, Empty, ErrorBox, go, Icon, Label, Markdown, SectionHeader } from '../ui';
import { CampaignTable, StatePill } from './Results';
import { BackTo, Choice, Done, Field, HealthPill, niceDate, num, Page, Segmented, TextArea, Updated, useLoad, useReadOnly } from './kit';
import type { Calendar, CampaignDetail, CampaignGroupRow, CampaignRow } from './types';
import { answerKey, recentAnswer, reviewThanks, submitGate } from './reviewThanks';

export function Campaigns({ view }: { view: 'list' | 'calendar' }) {
  return (
    <div>
      <BackTo tab="home" />
      <div className="mb-5"><Segmented label="Show" value={view} onChange={(v) => go(v === 'calendar' ? 'calendar' : 'campaigns')} options={[['list', 'All campaigns'], ['calendar', 'Launch calendar']] as const} /></div>
      {view === 'calendar' ? <CalendarPage /> : <CampaignList />}
    </div>
  );
}

function CampaignList() {
  const s = useLoad<{ campaigns: CampaignRow[]; groups: CampaignGroupRow[]; readAt: string }>('/portal/campaigns');
  return (
    <Page title="All campaigns" sub="Every campaign we run for you: what waits for your approval, what is live, what we are preparing, and what is done." state={s} kind="list" loading="Loading your campaigns…">
      {(d) => {
        const groups = d.groups.filter((g) => g.campaigns.length > 0);
        if (!groups.length) return <Card><Empty icon="megaphone" title="Your first campaign is being prepared" sub="It shows up here as soon as it is ready for your review." /></Card>;
        return (
          <div className="space-y-6">
            {groups.map((g) => <CampaignGroup key={g.key} g={g} />)}
            <Updated at={d.readAt} />
          </div>
        );
      }}
    </Page>
  );
}

/**
 * One group of the Campaigns page (round 1, 2026-11-30): Waiting for your approval · Live · Being prepared ·
 * Paused / Completed (collapsed until opened). The mapping from Campaign Status / Workflow Stage is the engine's
 * campaignState() (portal.ts).
 */
function CampaignGroup({ g }: { g: CampaignGroupRow }) {
  const [open, setOpen] = useState(!g.collapsed);
  const head = <>{g.label} <span className="tabular font-normal text-muted">· {g.campaigns.length}</span></>;
  if (g.key === 'approval') return (
    <section aria-label={g.label}>
      <SectionHeader title={head} icon="flag" />
      <div className="grid gap-3 md:grid-cols-2">
        {g.campaigns.map((c) => (
          <Card key={c.key} onClick={() => go(`campaign/${c.key}/review`)} className="flex items-center gap-3 border-accent/50" label={`Review ${c.name}`}>
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent-ink"><Icon name="megaphone" size={20} /></span>
            <div className="min-w-0 flex-1"><div className="font-semibold text-fg [overflow-wrap:anywhere]">{c.name}</div><div className="text-sm text-muted">Read the plan and the emails, then approve or ask for changes.</div></div>
            <span className="flex shrink-0 items-center gap-0.5 text-sm font-semibold text-accent-ink">Review<Icon name="chevronRight" size={15} /></span>
          </Card>
        ))}
      </div>
    </section>
  );
  return (
    <section aria-label={g.label}>
      {g.collapsed ? (
        <button onClick={() => setOpen(!open)} aria-expanded={open} className="mb-3 flex min-h-11 w-full items-center gap-2 rounded-xl text-left text-[15px] font-semibold text-fg hover:bg-hover">
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={17} className="text-muted" />{head}
        </button>
      ) : <SectionHeader title={head} icon={g.key === 'live' ? 'activity' : 'clock'} />}
      {open && <CampaignTable rows={g.campaigns} />}
    </section>
  );
}

export function CampaignPage({ id, review, name }: { id: string; review?: boolean; name?: string }) {
  const s = useLoad<CampaignDetail>(`/portal/campaign/${encodeURIComponent(id)}`);
  // Round 2: the owner viewing another client's portal sees the review, never answers it.
  const ro = useReadOnly();
  // Approve / Request changes at the top pick the answer in the review form and bring the form into view.
  const [pick, setPick] = useState<{ v: string; n: number }>({ v: '', n: 0 });
  const toReview = (v: string) => { setPick((p) => ({ v, n: p.n + 1 })); window.setTimeout(() => document.getElementById('review')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 30); };
  return (
    <div>
      <BackTo tab="home" />
      <Page title={s.d?.name ?? 'Campaign'} kicker={s.d ? <StatePill c={s.d} /> : undefined} state={s} kind="list" loading="Loading the campaign…">
        {(d) => (
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
            <div className="min-w-0 space-y-6">
              {d.canReview && ro && <Card className="border-accent/50 text-[15px] text-fg-2">This campaign is waiting for the client's approval. Read only: you are viewing their portal.</Card>}
              {d.canReview && !ro && (
                <Card className="flex flex-col gap-3 border-accent/50 sm:flex-row sm:items-center">
                  <div className="min-w-0 flex-1 text-[15px] text-fg-2"><span className="font-semibold text-fg">This campaign is waiting for your approval.</span> Read the plan and the emails, then answer.</div>
                  <div className="flex flex-wrap gap-2">
                    <Button tone="accent" icon="check" onClick={() => toReview('Approve Campaign')}>Approve</Button>
                    <Button icon="pen" onClick={() => toReview('Request Changes')}>Request changes</Button>
                  </div>
                </Card>
              )}
              {d.state !== 'review' && d.state !== 'building' && (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {([['Sent', d.sent], ['Replies', d.replies], ['Interested', d.interested], ['Booked', d.booked]] as const).map(([k, v]) => (
                    <Card key={k} className="p-4"><div className="text-xs text-muted">{k}</div><div className={cx('tabular mt-1 text-2xl font-bold', k === 'Booked' ? 'text-accent-ink' : 'text-fg')}>{num(v)}</div></Card>
                  ))}
                </div>
              )}
              {d.thesis && <Card><SectionHeader title="The plan" icon="target" /><Markdown text={d.thesis} /></Card>}
              {d.list && (
                <Card>
                  <SectionHeader title="Your lead list" icon="list" />
                  {/* The old Softr review's rows (Alex 2026-12-04). "-" = not set. */}
                  <dl className="divide-y divide-line">
                    {([
                      ['Lead List Name', d.list.name],
                      ['Number of leads', d.list.leads ? num(d.list.leads) : ''],
                      ['Lead List', d.list.link],
                      ['Target Industries', d.list.industries],
                      ['Geographic Targeting', d.list.geo],
                      ['Company Size', d.list.size],
                      ['Target Titles', d.list.titles],
                    ] as const).map(([k, v]) => (
                      <div key={k} className="grid gap-1 py-3 sm:grid-cols-[180px_minmax(0,1fr)] sm:gap-4">
                        <dt className="text-sm text-muted">{k}</dt>
                        <dd className="min-w-0 break-words text-[15px] text-fg-2">
                          {k === 'Lead List' && v
                            ? <a href={v} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 font-semibold text-accent-ink hover:underline"><Icon name="external" size={15} />Open the Google Sheet</a>
                            : v && CHIP[k] ? <Chips text={v} {...CHIP[k]} /> : v || '-'}
                        </dd>
                      </div>
                    ))}
                  </dl>
                  {d.list.link && <p className="mt-2 text-sm text-muted">To download a CSV: open the sheet, then File → Download → Comma-separated values.</p>}
                  {d.list.icp && <div className="mt-4"><Label>Ideal customer</Label><p className="mt-1 text-[15px] leading-6 text-fg-2">{d.list.icp}</p></div>}
                </Card>
              )}
              {!d.list && d.targeting.length > 0 && (
                <Card>
                  <SectionHeader title="Who we are reaching" icon="users" />
                  <dl className="grid gap-3 sm:grid-cols-2">{d.targeting.map((t) => <div key={t.what}><dt><Label>{t.what}</Label></dt><dd className="mt-1 text-[15px] text-fg-2">{t.value}</dd></div>)}</dl>
                </Card>
              )}
              {d.emails.length > 0 && (
                <Card>
                  <SectionHeader title={`The emails · ${d.emails.length}`} icon="mail" />
                  <ol className="space-y-4">
                    {d.emails.map((e) => (
                      <li key={e.step} className="rounded-xl border border-line bg-sunken p-4">
                        <div className="text-xs font-semibold uppercase tracking-wide text-muted">Email {e.step}</div>
                        {e.subject && <div className="mt-1 font-semibold text-fg">Subject: {e.subject}</div>}
                        <div className="mt-2 whitespace-pre-wrap text-[15px] leading-6 text-fg-2">{e.body}</div>
                      </li>
                    ))}
                  </ol>
                </Card>
              )}
              {!d.thesis && !d.emails.length && !d.targeting.length && <Card><Empty icon="megaphone" title="The plan for this campaign is being written" sub="It shows up here as soon as it is ready for you." /></Card>}
            </div>
            <aside className="space-y-4">
              <Card>
                <SectionHeader title="Details" icon="list" />
                <dl className="space-y-2 text-sm">
                  {d.approach && <Row k="Approach" v={d.approach} />}
                  {d.launch && !d.started && <Row k="Planned launch" v={niceDate(d.launch)} />}
                  {d.started && <Row k="Started sending" v={niceDate(d.started)} />}
                  {d.finished && <Row k="Finished" v={niceDate(d.finished)} />}
                  {d.contacted > 0 && <Row k="People contacted" v={num(d.contacted)} />}
                  {d.deliverability && <div className="flex items-center justify-between gap-3"><dt className="text-muted">Deliverability</dt><dd><HealthPill h={d.deliverability} /></dd></div>}
                </dl>
              </Card>
              {d.canReview && !ro ? <ReviewForm d={d} focus={review} pick={pick} name={name} /> : d.answer.feedback ? (
                <Card><SectionHeader title="Your answer" icon="check" /><div className="text-[15px] font-semibold text-fg">{d.answer.feedback}</div>{d.answer.changes && <div className="text-sm text-muted">Change: {d.answer.changes}</div>}{d.answer.comments && <p className="mt-2 whitespace-pre-wrap text-sm text-fg-2">{d.answer.comments}</p>}</Card>
              ) : null}
            </aside>
          </div>
        )}
      </Page>
    </div>
  );
}
const Row = ({ k, v }: { k: string; v: string }) => <div className="flex items-center justify-between gap-3"><dt className="text-muted">{k}</dt><dd className="text-right font-medium text-fg">{v}</dd></div>;

// Alex 2026-12-06: each "What should change?" option says what it covers, with common examples.
const CHANGE_HINTS = {
  'Copy': { text: 'Subject line, email body, messaging or tone.', examples: ['Subject line needs more impact', 'Email body too long', 'Call to action needs improvement'] },
  'Lead List': { text: 'Target criteria, lead selection or data quality.', examples: ['Wrong industries targeted', 'Company size not right', 'Geographic targeting off'] },
  'Entire Campaign': { text: 'Both the copy and the targeting need a full review.', examples: ['Complete campaign strategy overhaul needed'] },
} as const;
function ReviewForm({ d, focus, pick, name }: { d: CampaignDetail; focus?: boolean; pick?: { v: string; n: number }; name?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  // Opened from Home's "Needs you" on a computer: the form is beside the plan, so bring it into view.
  useEffect(() => { if (focus && window.matchMedia('(min-width: 1024px)').matches) ref.current?.scrollIntoView({ block: 'start' }); }, [focus]);
  const [f, setF] = useState({ feedback: '', changes: '', reviewCopy: '', size: '', geo: '', industry: '', title: '', context: '' });
  const [busy, setBusy] = useState(false);
  const gate = useRef(submitGate());
  const [error, setError] = useState('');
  // Alex 2026-12-07: like a form you submit. After sending, the form is replaced by a thank-you, also when the client
  // comes back to the page in the next 10 minutes (the campaign stays "waiting" until n8n moves it on, ~1 minute).
  // Not locked: "Send a different answer" opens the form again.
  const [sent, setSent] = useState(() => { try { return recentAnswer(sessionStorage.getItem(answerKey(d.key)), Date.now()); } catch { return ''; } });
  const set = (k: keyof typeof f) => (v: string) => setF({ ...f, [k]: v });
  useEffect(() => { if (pick?.v && d.choices.feedback.includes(pick.v)) setF((x) => ({ ...x, feedback: pick.v })); }, [pick?.n, pick?.v, d.choices.feedback]);
  const changes = f.feedback === 'Request Changes';
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!gate.current.start()) return; // a second tap while sending does nothing
    setBusy(true); setError('');
    try {
      await api(`/portal/campaign/${d.key}/review`, { body: f });
      try { sessionStorage.setItem(answerKey(d.key), JSON.stringify({ decision: f.feedback, at: Date.now() })); } catch { /* private mode: the thank-you still shows */ }
      setSent(f.feedback);
    }
    catch (err) { setError((err as Error).message); }
    finally { gate.current.end(); setBusy(false); }
  };
  const again = () => { try { sessionStorage.removeItem(answerKey(d.key)); } catch { /* ignore */ } setSent(''); };
  if (sent) {
    const t = reviewThanks(sent, name);
    return <Card><Done title={t.title} sub={t.sub}><button type="button" onClick={again} className="min-h-11 text-sm font-semibold text-accent-ink hover:underline">Send a different answer</button></Done></Card>;
  }
  return (
    <div id="review" ref={ref} className="scroll-mt-24">
    <Card className="border-accent/50">
      <SectionHeader title="Your review" icon="flag" />
      <form onSubmit={submit} className="space-y-4">
        <Choice label="What do you think?" value={f.feedback as never} options={d.choices.feedback as never[]} onChange={(v) => setF({ ...f, feedback: v })} columns={1} />
        {changes && <Choice label="What should change?" value={f.changes as never} options={d.choices.changes as never[]} onChange={(v) => setF({ ...f, changes: v })} columns={1} hints={CHANGE_HINTS} />}
        {changes && <Field label="Your notes on the emails"><TextArea value={f.reviewCopy} onChange={set('reviewCopy')} placeholder="What to change, add or remove" /></Field>}
        <details className="rounded-xl border border-line p-3" open={changes}>
          <summary className="min-h-8 cursor-pointer text-sm font-semibold text-fg">Targeting (optional)</summary>
          <div className="mt-3 space-y-3">
            {([['size', 'Company size'], ['geo', 'Locations'], ['industry', 'Industries'], ['title', 'Job titles']] as const).map(([k, label]) => (
              <Field key={k} label={label}>
                <select className="mt-1.5 w-full min-h-12 rounded-xl border border-line-strong bg-surface px-3 text-[15px] text-fg" value={f[k]} onChange={(e) => set(k)(e.target.value)}>
                  <option value="">No comment</option>
                  {d.choices.targeting.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </Field>
            ))}
          </div>
        </details>
        <Field label="Anything else?"><TextArea rows={3} value={f.context} onChange={set('context')} /></Field>
        {error && <ErrorBox error={error} />}
        <Button type="submit" tone="accent" size="lg" className="w-full" disabled={busy || !f.feedback || (changes && !f.changes)}>{busy ? 'Sending…' : f.feedback === 'Approve Campaign' ? 'Approve campaign' : 'Send my review'}</Button>
      </form>
    </Card>
    </div>
  );
}

function CalendarPage() {
  const s = useLoad<Calendar>('/portal/calendar');
  return (
    <Page title="Launch calendar" sub="When each campaign launched, launches next, and finished." state={s}>
      {(d) => {
        if (!d.events.length) return <Card><Empty icon="calendar" title="Nothing on the calendar yet" sub="Planned launches show up here as soon as they are set." /></Card>;
        const months = new Map<string, Calendar['events']>();
        for (const e of d.events) { const m = e.day.slice(0, 7); months.set(m, [...(months.get(m) ?? []), e]); }
        return (
          <div className="space-y-6">
            {[...months.entries()].map(([m, list]) => (
              <section key={m}>
                <SectionHeader title={new Date(`${m}-01T12:00:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })} icon="calendar" />
                <Card className="divide-y divide-line p-0">
                  {list.map((e, i) => (
                    <button key={`${e.key}-${i}`} onClick={() => go(`campaign/${e.key}`)} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-hover sm:px-5">
                      <div className="w-14 shrink-0 text-center"><div className="text-xs uppercase text-muted">{new Date(`${e.day}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short' })}</div><div className="tabular text-xl font-bold text-fg">{Number(e.day.slice(8, 10))}</div></div>
                      <div className="min-w-0 flex-1"><div className="truncate font-semibold text-fg">{e.name}</div><div className={cx('text-sm', e.what === 'launch' ? 'text-accent-ink' : 'text-muted')}>{e.label}</div></div>
                      <Icon name="chevronRight" className="text-muted" />
                    </button>
                  ))}
                </Card>
              </section>
            ))}
            <Updated at={d.readAt} />
          </div>
        );
      }}
    </Page>
  );
}

/** The filter rows as bubbles, like the old Softr review (Alex 2026-12-04: "bubbles / colors, easier to read"). */
const CHIP: Record<string, { split: RegExp; cls: string }> = {
  'Target Industries': { split: /,\s*/, cls: 'rounded-full bg-info-soft text-info' },
  'Geographic Targeting': { split: /\s+·\s+/, cls: 'rounded-lg bg-sunken text-fg-2 border border-line' },
  'Company Size': { split: /\s+·\s+/, cls: 'rounded-full bg-good-soft text-good' },
  'Target Titles': { split: /,\s*/, cls: 'rounded-full bg-accent-soft text-accent-ink' },
};
function Chips({ text, split, cls }: { text: string; split: RegExp; cls: string }) {
  const items = text.split(split).map((x) => x.trim()).filter(Boolean);
  return <div className="flex flex-wrap gap-1.5">{items.map((x, i) => <span key={i} className={`${cls} px-2.5 py-1 text-[13px] font-medium leading-5`}>{x}</span>)}</div>;
}
