// 2026-11-29 (Alex: "our old Campaign Center looked so nice"): the list is the old Campaign Center table (campaign/CampaignTable.tsx).
// Round 9 (2026-11-29): each row has ONE status from the real data (Building · Ready to launch · Live · Paused ·
// Finishing · Completed; legend under the list) and its inboxes as "100 inboxes" + one health chip.
// Campaign Center in HQ (Round 2 rebuild, Alex 2026-11-27): "Make it basically exactly what we have in
// Airtable (Campaign Center + Lead List Center)". The same structure as the Airtable Campaign Center
// (Engine) page, cleaner:
//   - header: Campaign Center, New campaign (Atlas plans it), Refresh;
//   - channel tabs (Email, LinkedIn, AI caller, Direct mail) and Campaigns | Lead lists;
//   - the shared active-client dropdown;
//   - the Sender accounts box, as Airtable shows it (Available, Sending, Releasing Soon, Reserved Next,
//     Disconnected, Warming, total senders; capacity vs used);
//   - new campaigns being made (Atlas plans, with their approvals);
//   - campaigns by stage (Live, Launch ready, Approved, Client review, Internal review, Strategy
//     draft), each row with progress, sent, replies, interested, meetings, bounce and its inboxes;
//   - Past (round 5, Alex 2026-11-28: "an option to see past campaigns (inactive) for past data"):
//     finished campaigns (Completed / Inactive) with their final numbers, newest ended first. Read only.
// Tap a campaign for its page (buttons, copy, lead list, senders, history); tap a lead list for the
// Lead List Center panel. Every button is on those pages and presses the engine path the Airtable
// button presses. Everything is rendered as escaped text.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type CampaignListR2, type CampaignRowR2, type ChannelB3, type PlansR2 } from '../api';
import { Button, Card, cx, Empty, ErrorBox, go, IconButton, PageSkeleton, PageTitle, setCount, timeAgo } from '../ui';
import { ClientPicker, rememberedClient } from '../clientPicker';
import { NewCampaignByHand, NewLeadList, SyncButton } from './campaign/CenterParity';
import { NoteList } from './Inbox';
import { LeadLists } from './LeadLists';
import { SendingBox } from './campaign/SendingBox';
import { NewCampaignSheet, openPlans, PlansSection, waitsOnYou } from './campaign/Plans';
import { CampaignPage } from './campaign/CampaignPage';
import { LeadListPage } from './campaign/LeadListPage';
import { CampaignCards, CampaignTable, PhaseLegend } from './campaign/CampaignTable';
import { useLive } from '../live';

// Alex 2026-12-05: "live and in progress", like the Campaign Center on the PC. Tabs, not a dropdown.
const VIEWS = [
  { key: 'all', label: 'All' }, { key: 'live', label: 'Live' }, { key: 'building', label: 'In progress' }, { key: 'action', label: 'Needs action' }, { key: 'past', label: 'Past' },
] as const;
type View = (typeof VIEWS)[number]['key'];
const isView = (v?: string): v is View => VIEWS.some((x) => x.key === v);
const CHANNEL_KEYS = ['email', 'linkedin', 'caller', 'mail'];
const DEFAULT_CHANNELS: ChannelB3[] = [
  { key: 'email', label: 'Email', live: true, reason: '' }, { key: 'linkedin', label: 'LinkedIn', live: false, reason: '' },
  { key: 'caller', label: 'AI caller', live: false, reason: '' }, { key: 'mail', label: 'Direct mail', live: false, reason: 'Direct mail is not running yet.' },
];
const REC = /^rec[A-Za-z0-9]{14}$/;

/**
 * #/campaigns[/<view | lists | linkedin | caller | mail>[/<client key>]]
 * #/campaigns/<campaign record>[/<tab>]   #/campaigns/list/<lead list record>
 */
export default function Campaigns({ a, b }: { a?: string; b?: string }) {
  if (a && REC.test(a)) return <CampaignPage id={a} tab={b} />;
  if (a === 'list' && b && REC.test(b)) return <LeadListPage id={b} />;
  const channel = a && CHANNEL_KEYS.includes(a) ? a : 'email';
  const client = rememberedClient('campaigns', b && b !== 'all' ? b : undefined);
  if (a === 'lists') return <Shell channel="email" section="lists" client={client} />;
  return <Shell channel={channel} section="campaigns" view={isView(a) ? a : 'all'} client={client} />;
}

function Shell({ channel, section, view = 'all', client }: { channel: string; section: 'campaigns' | 'lists'; view?: View; client: string }) {
  const [d, setD] = useState<CampaignListR2 | null>(null);
  const [plans, setPlans] = useState<PlansR2 | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [creating, setCreating] = useState(false);
  const [byHand, setByHand] = useState(false);
  const [newList, setNewList] = useState(false);
  const load = useCallback((again = false) => {
    setBusy(true); setError('');
    const qs = new URLSearchParams({ ...(client ? { client } : {}), ...(again ? { refresh: '1' } : {}) });
    api<CampaignListR2>(`/campaigns?${qs}`).then((x) => { setD(x); if (!client) setCount('campaigns', x.counts.action); }).catch((e) => setError(e.message)).finally(() => setBusy(false));
    api<PlansR2>(`/campaigns/plans?${new URLSearchParams(client ? { client } : {})}`).then(setPlans).catch(() => setPlans(null));
  }, [client]);
  useEffect(() => load(), [load]);
  useLive(['campaign', 'leadlist'], load, { delayMs: 2_000 });
  const pickClient = useCallback((k: string) => go(`campaigns/${section === 'lists' ? 'lists' : view}${k ? `/${encodeURIComponent(k)}` : ''}`), [section, view]);
  const channels = d?.channels?.length ? d.channels : DEFAULT_CHANNELS;
  const ch = channels.find((x) => x.key === channel);
  const clientName = d?.clients.find((x) => x.key === client)?.name ?? '';
  const options = (d?.clients ?? []).map((x) => ({ key: x.key, name: x.name, count: x.count }));
  return (
    <div>
      <PageTitle title={section === 'lists' ? 'Lead List Center' : 'Campaign Center'}
        kicker={d ? `${d.counts.live} live · ${d.counts.building} building${clientName ? ` · ${clientName}` : ''}` : 'Every campaign, every active client'}
        sub={section === 'lists' ? 'Build, verify, enrich and check lead lists. Tap a list for its steps and buttons.' : 'Plan, approve, launch and watch campaigns. Tap a campaign for its buttons, copy, lead list and inboxes.'}
        right={(
          <div className="flex items-center gap-2 max-sm:flex-wrap">
            {section === 'campaigns' && <Button tone="primary" icon="plus" onClick={() => setCreating(true)} disabled={!plans?.canAct} title={plans?.canAct ? 'Atlas plans a new campaign for a client' : 'The owner starts new campaigns'}>New campaign</Button>}
            {section === 'campaigns' && plans?.canAct && <Button icon="plus" onClick={() => setByHand(true)} title="A Draft campaign and its lead list, made by hand (the Campaign Center's New Campaign)">By hand</Button>}
            {section === 'campaigns' && plans?.canAct && <SyncButton which="campaigns" />}
            {section === 'lists' && plans?.canAct && <Button tone="primary" icon="plus" onClick={() => setNewList(true)}>New lead list</Button>}
            <IconButton icon="refresh" label="Refresh" onClick={() => { setRefresh((x) => x + 1); load(true); }} className={cx('border border-line bg-surface', busy && '[&_svg]:animate-spin')} />
          </div>
        )} />
      <div role="tablist" aria-label="Channel" className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-sunken p-1 sm:inline-grid sm:grid-flow-col sm:auto-cols-fr">
        {channels.map((x) => (
          <button key={x.key} role="tab" aria-selected={channel === x.key} onClick={() => go(x.key === 'email' ? 'campaigns' : `campaigns/${x.key}`)}
            className={cx('flex min-h-10 min-w-0 items-center justify-center gap-1.5 rounded-lg px-1.5 text-[13px] font-semibold transition sm:px-4 sm:text-sm', channel === x.key ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg')}>
            <span className="truncate">{x.label}</span>{!x.live && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-dot-idle" />}{!x.live && <span className="sr-only">(not running)</span>}
          </button>
        ))}
      </div>
      {error && <div className="mt-4"><ErrorBox error={error} retry={() => load()} /></div>}
      {ch && !ch.live && <Card className="mt-4"><Empty icon="pause" title={channel === 'mail' ? 'Direct mail is not running yet' : `${ch.label} is paused`} sub={ch.reason || 'Only cold email works right now.'} /></Card>}
      {channel === 'email' && (
        <>
          <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            <div role="tablist" aria-label="Campaigns or lead lists" className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-sunken p-1 sm:inline-grid">
              {([['campaigns', 'Campaigns'], ['lists', 'Lead lists']] as const).map(([k, label]) => (
                <button key={k} role="tab" aria-selected={section === k} onClick={() => go(`campaigns/${k === 'lists' ? 'lists' : 'all'}${client ? `/${encodeURIComponent(client)}` : ''}`)}
                  className={cx('min-h-9 rounded-lg px-4 text-sm font-semibold transition', section === k ? 'bg-ink text-ink-fg shadow-card' : 'text-muted hover:text-fg')}>{label}</button>
              ))}
            </div>
            <ClientPicker screen="campaigns" value={client} options={options} onChange={pickClient} />
          </div>
          {section === 'campaigns' && <SendingBox client={client} refresh={refresh} onPick={pickClient} />}
          {section === 'campaigns' && !d && !error && <div className="mt-4"><PageSkeleton kind="list" /></div>}
          {section === 'campaigns' && d && <CampaignList d={d} plans={plans} view={view} client={client} canAct={!!plans?.canAct} onChanged={() => load(true)} />}
          {section === 'lists' && <LeadLists client={client} refresh={refresh} />}
        </>
      )}
      {byHand && <NewCampaignByHand clients={options} client={client} onClose={() => setByHand(false)} />}
      {newList && <NewLeadList clients={options} client={client} onClose={() => setNewList(false)} />}
      {creating && <NewCampaignSheet clients={options} client={client} atlasOn={!!plans?.atlasOn} dryRun={!!plans?.planDryRun} onClose={() => setCreating(false)} onDone={() => load(true)} />}
    </div>
  );
}

const HOW: Record<string, string> = { well: 'Performing well', pace: 'On pace', time: 'Needs more time', look: 'Needs a look' };
/** Today links here with ?how=<group> (Performing well / On pace / Needs more time / Needs a look). */
const howFromHash = () => { const h = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('how') ?? ''; return HOW[h] ? h : ''; };

function CampaignList({ d, plans, view, client, canAct, onChanged }: { d: CampaignListR2; plans: PlansR2 | null; view: View; client: string; canAct: boolean; onChanged: () => void }) {
  const how = howFromHash();
  const [q, setQ] = useState('');
  const [tests, setTests] = useState(false);
  const [allNotes, setAllNotes] = useState(false);
  const rows = useMemo(() => {
    const term = q.trim().toLowerCase();
    const base = (view === 'action' ? d.rows.filter((r) => r.needs.length) : view === 'live' ? d.rows.filter((r) => r.group === 'live') : view === 'building' ? d.rows.filter((r) => r.group === 'building') : d.rows)
      .filter((r) => (tests || !r.test) && (!how || r.how === how));
    return term ? base.filter((r) => `${r.name} ${r.client} ${r.stage} ${r.approach}`.toLowerCase().includes(term)) : base;
  }, [d, view, q, tests, how]);
  const testCount = d.rows.filter((r) => r.test).length;
  // Plans being made follow the search too (Alex 2026-12-05: searching "vocational" on the phone hid its Rewrite card).
  // The ones waiting on Alex (an approval, or his notes after a copy ❌) go first, and count as Needs action.
  const planList = useMemo(() => {
    const term = q.trim().toLowerCase();
    const all = openPlans(plans);
    return term ? all.filter((p) => `${p.campaignName} ${p.client} ${p.label}`.toLowerCase().includes(term)) : all;
  }, [plans, q]);
  const yours = planList.filter(waitsOnYou);
  const rest = planList.filter((p) => !waitsOnYou(p));
  const making = openPlans(plans).length;
  const showPlans = (view === 'all' || view === 'building' || view === 'action') && (view === 'action' ? yours.length : planList.length) > 0;
  const count = (k: View) => (k === 'action' ? d.counts.action + openPlans(plans).filter(waitsOnYou).length : k === 'live' ? d.counts.live : k === 'building' ? d.counts.building + making : k === 'past' ? d.counts.past ?? d.past?.length ?? 0 : d.counts.live + d.counts.building + making);
  const past = useMemo(() => {
    const term = q.trim().toLowerCase();
    const base = (d.past ?? []).filter((r) => tests || !r.test);
    return term ? base.filter((r) => `${r.name} ${r.client} ${r.status}`.toLowerCase().includes(term)) : base;
  }, [d, q, tests]);
  const notes = allNotes ? d.notes : d.notes.slice(0, 2);
  const sections = (d.sections ?? []).map((s) => ({ ...s, rows: rows.filter((r) => r.section === s.key) })).filter((s) => s.rows.length);
  // Round 9: each status chip's tooltip says what it means (the legend under the list says it for all).
  const help = Object.fromEntries((d.phases ?? []).map((p) => [p.key, p.help]));
  return (
    <>
      <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <div role="tablist" aria-label="Show" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-0.5">
          {VIEWS.map((x) => (
            <button key={x.key} role="tab" aria-selected={view === x.key} onClick={() => go(`campaigns/${x.key}${client ? `/${encodeURIComponent(client)}` : ''}`)}
              className={cx('inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-sm font-semibold transition', view === x.key ? 'border-ink bg-ink text-ink-fg' : 'border-line bg-surface text-fg-2 hover:text-fg')}>
              {x.label}<span className={cx('tabular text-xs font-normal', view === x.key ? 'opacity-80' : 'text-muted')}>{count(x.key)}</span>
            </button>
          ))}
        </div>
        <label className="relative min-w-0 flex-1 sm:max-w-xs">
          <span className="sr-only">Search campaigns</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search campaigns" maxLength={100}
            className="min-h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-sm text-fg outline-none placeholder:text-faint focus:border-accent focus:ring-4 focus:ring-accent-soft" />
        </label>
        {how && <button onClick={() => go(`campaigns/${view}${client ? `/${encodeURIComponent(client)}` : ''}`)} className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-accent-soft px-3 text-sm font-semibold text-accent-ink" title="Show every campaign again">From Today: {HOW[how]} <span aria-hidden="true">✕</span><span className="sr-only">clear</span></button>}
        {testCount > 0 && <label className="inline-flex min-h-10 items-center gap-2 text-sm text-fg-2"><input type="checkbox" checked={tests} onChange={(e) => setTests(e.target.checked)} className="h-4 w-4 accent-[var(--accent)]" />Show tests ({testCount})</label>}
      </div>
      {d.notes.length > 0 && (
        <div className="mt-4">
          <NoteList notes={notes} />
          {d.notes.length > 2 && <button onClick={() => setAllNotes(!allNotes)} className="mt-1.5 min-h-9 text-sm font-semibold text-accent-ink hover:underline">{allNotes ? 'Show fewer notes' : `Show ${d.notes.length - 2} more data note${d.notes.length - 2 === 1 ? '' : 's'}`}</button>}
        </div>
      )}
      {view === 'past' ? <PastList rows={past} showClient={!client} q={q} help={help} /> : !sections.length && !showPlans ? (
        <Card className="mt-4"><Empty icon={view === 'action' ? 'check' : 'megaphone'} tone={view === 'action' ? 'good' : 'plain'} title={q ? 'No match' : view === 'action' ? 'Nothing needs action' : 'No campaigns here'} sub={q ? `Nothing matches "${q}".` : 'Pick another view or client, or start a New campaign.'} /></Card>
      ) : (
        <>
          {/* Live first, then "In progress" with its stages, nearest launch first, and the plans still being made last. */}
          {sections.filter((s) => s.key === 'live').map((s) => <Stage key={s.key} s={s} big client={client} canAct={canAct} onChanged={onChanged} help={help} />)}
          {(sections.some((s) => s.key !== 'live') || showPlans) && (
            <div className="mt-8">
              <h2 className="flex items-baseline gap-2 border-b border-line pb-2 text-lg font-semibold text-fg">In progress<span className="tabular text-sm font-normal text-muted">{sections.filter((s) => s.key !== 'live').reduce((n, s) => n + s.rows.length, 0) + (showPlans ? (view === 'action' ? yours.length : planList.length) : 0)}</span></h2>
              {showPlans && <PlansSection d={plans} list={yours} title="Waiting on you: list and copy" onDone={onChanged} />}
              {sections.filter((s) => s.key !== 'live').map((s) => <Stage key={s.key} s={s} client={client} canAct={canAct} onChanged={onChanged} help={help} />)}
              {showPlans && view !== 'action' && <PlansSection d={plans} list={rest} onDone={onChanged} />}
            </div>
          )}
        </>
      )}
      <PhaseLegend phases={d.phases ?? []} />
      <p className="mt-4 text-xs leading-5 text-muted">
        Read and the engine, read {timeAgo(d.readAt) || 'just now'}; kept 1 minute. Replies and bounces are % of leads contacted, interested % of replies,
        meetings % of interested (the Campaigns formulas). Pills use the old Campaign Center's bands; — = not known yet. Bounce watch over {d.limits.watch}% · pause over {d.limits.pause}% ·
        agency: 1 interested per {d.agencyPerInterested?.toLocaleString('en-US') ?? 'UNKNOWN'} emails, 1 meeting per {d.agencyPerMeeting?.toLocaleString('en-US') ?? 'UNKNOWN'} emails.
      </p>
    </>
  );
}

/** One stage group of campaigns (cards on a phone, the table on a PC). */
function Stage({ s, big, client, canAct, onChanged, help }: { s: { key: string; label: string; rows: CampaignRowR2[] }; big?: boolean; client: string; canAct: boolean; onChanged: () => void; help: Record<string, string> }) {
  return (
    <section className={big ? 'mt-6' : 'mt-5'}>
      {big ? <h2 className="mb-2 flex items-baseline gap-2 border-b border-line pb-2 text-lg font-semibold text-fg">{s.label}<span className="tabular text-sm font-normal text-muted">{s.rows.length}</span></h2>
        : <h3 className="mb-2 flex items-baseline gap-2 text-[15px] font-semibold text-fg">{s.label}<span className="tabular text-sm font-normal text-muted">{s.rows.length}</span></h3>}
      <CampaignCards rows={s.rows} showClient={!client} canAct={canAct} onChanged={onChanged} help={help} />
      <CampaignTable rows={s.rows} showClient={!client} canAct={canAct} onChanged={onChanged} help={help} />
    </section>
  );
}

/** Past campaigns: final numbers in the same columns, read only (no buttons). */
function PastList({ rows, showClient, q, help }: { rows: CampaignRowR2[]; showClient: boolean; q: string; help: Record<string, string> }) {
  if (!rows.length) return <Card className="mt-4"><Empty icon="history" title={q ? 'No match' : 'No past campaigns'} sub={q ? `Nothing matches "${q}".` : 'Finished campaigns (Completed or Inactive) that sent emails show here with their final numbers.'} /></Card>;
  return (
    <section className="mt-6">
      <h2 className="mb-1 flex items-baseline gap-2 text-[15px] font-semibold text-fg">Past campaigns<span className="tabular text-sm font-normal text-muted">{rows.length}</span></h2>
      <p className="mb-2 text-sm text-muted">Finished (Completed or Inactive), newest ended first. Final numbers, read only.</p>
      <CampaignCards rows={rows} showClient={showClient} canAct={false} past onChanged={() => undefined} help={help} />
      <CampaignTable rows={rows} showClient={showClient} canAct={false} past onChanged={() => undefined} help={help} />
    </section>
  );
}
