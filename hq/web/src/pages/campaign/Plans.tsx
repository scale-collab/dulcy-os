// New campaigns (Round 2, 2026-11-27): "How do I create campaigns? There's no button for that."
// New campaign = Atlas's campaign plan for a client (the same flow as his 60% / new-client trigger):
// plan → campaign + lead list records → filters → first-100 sample → your approval 1 → the full list
// and Scribe's copy → your approval 2 → the client → build → launch (only if every check passes).
import { useState } from 'react';
import { api, type PlanR2, type PlansR2, type PressR2 } from '../../api';
import { Avatar, Button, Card, cx, go, Pill, showToast } from '../../ui';
import { ActionBar, Sheet, slash } from './shared';
import { Readable, ThesisView } from '../../readable';

const WAIT: Record<string, string> = { plan: 'Waiting for your OK: the plan and the first 100 companies', contacts: 'Waiting for your OK: the contact sample is low', size: 'Waiting for your OK: a bigger list (the next rung is past 4,000 companies)', copy: 'Waiting for your OK: the copy and the list', email: 'Waiting for your OK: the email to the prospect (free campaign)', prospect: "Waiting for the prospect's answer to your email: mark it below" };

// short (the Campaigns list, Alex 2026-12-05 "too long on mobile"): name, status, what it waits on and the buttons;
// the brief, plan and questions open with "Show details" (tap the name too). The campaign page shows it all.
export function PlanCard({ p, onDone, compact, short }: { p: PlanR2; onDone: () => void; compact?: boolean; short?: boolean }) {
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState(!short);
  const hide = short && !open;
  return (
    <Card className={cx('p-4', p.waiting && 'border-accent')}>
      <div className="flex items-start gap-3">
        <Avatar name={p.waiting === 'copy' ? 'Scribe' : 'Atlas'} size="sm" />
        <div className="min-w-0 flex-1">
          <div onClick={short ? () => setOpen(!open) : undefined} className={cx('break-words text-[15px] font-semibold leading-snug text-fg', hide && 'line-clamp-2 cursor-pointer')}>{p.campaignName || (p.listOnly ? `Lead list for ${p.client}` : `New campaign for ${p.client}`)}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">
            <span>{p.client}</span><span>· started {slash(p.created)}</span>
            <Pill tone={p.ended ? (p.state === 'live' || p.state === 'list_ready' ? 'good' : 'bad') : p.waiting ? 'accent' : 'info'}>{p.label}</Pill>
            {p.listOnly && <Pill tone="accent">List only{p.listCap ? `, up to ${p.listCap.toLocaleString('en-US')}` : ''}</Pill>}
            {p.copyState === 'queued' && <Pill tone="info">Scribe writing (round {p.copyRound})</Pill>}
          </div>
          {p.waiting && <div className="mt-2 text-sm font-semibold text-accent-ink">{WAIT[p.waiting]}</div>}
          {p.error && <div className="mt-2 break-words text-sm text-bad">{p.error}</div>}
          {!hide && p.reviewNote && <div className="mt-2 text-sm text-fg-2">{p.reviewNote}</div>}
          {!hide && p.prospectEmail && (
            <div className="mt-2 rounded-lg border border-line bg-sunken px-3 py-2 text-sm text-fg-2">
              <div className="font-semibold text-fg">{p.prospectEmail.status === 'handed_to_alex' ? 'Email for you to send' : 'Draft email'} to {p.prospectEmail.to}</div>
              <div className="mt-0.5">Subject: {p.prospectEmail.subject}</div>
              {!compact && <div className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words">{p.prospectEmail.body}</div>}
            </div>
          )}
          {!hide && p.brief && <div className="mt-2 rounded-lg border border-accent/30 bg-accent-soft/40 px-3 py-2 text-sm text-fg-2"><span className="font-semibold text-fg">Your brief: </span><span className="whitespace-pre-wrap break-words">{p.brief}</span></div>}
          {!hide && p.changes && <div className="mt-2 rounded-lg border border-info/30 bg-info-soft px-3 py-2 text-sm text-fg-2"><span className="font-semibold text-info">Your changes: </span><span className="whitespace-pre-wrap break-words">{p.changes}</span></div>}
          {/* The campaign thesis (Alex 2026-11-30): the same sections as the approval card; the old Move + why when a plan has none. */}
          {hide ? null : !compact && p.summary ? <div className="mt-3 rounded-xl bg-sunken p-4" data-testid="plan-thesis"><ThesisView text={p.summary} /></div>
            : p.move && <div className="mt-2 text-sm text-fg-2"><div className="font-semibold text-fg">Move: {p.move}</div><Readable text={p.why} className="mt-0.5" /></div>}
          {!hide && p.goal && <div className="mt-2 text-sm font-semibold text-fg">{p.goal}</div>}
          {!hide && p.ladder?.note && <div className="mt-0.5 text-sm text-fg-2">{p.ladder.note}</div>}
          {!hide && p.ladder?.flag && <div className="mt-1 text-sm text-warn">⚠️ {p.ladder.flag}</div>}
          {!hide && p.questions.length > 0 && <div className="mt-2 text-sm text-warn">Questions for you: {p.questions.join(' · ')}</div>}
          {!hide && !compact && (p.full || p.thesis) && (
            <>
              <button onClick={() => setMore(!more)} className="mt-1.5 min-h-8 text-sm font-semibold text-accent-ink hover:underline">{more ? 'Hide full plan' : p.summary ? 'Show full plan' : 'Read the plan'}</button>
              {more && <div className="mt-1 rounded-xl bg-sunken p-4"><ThesisView text={p.full || p.thesis} /></div>}
            </>
          )}
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {short && <button onClick={() => setOpen(!open)} className="min-h-8 font-semibold text-accent-ink hover:underline">{open ? 'Hide details' : 'Show details'}</button>}
            {p.campaignRec && <button onClick={() => go(`campaigns/${p.campaignRec}`)} className="min-h-8 font-semibold text-accent-ink hover:underline">Open the campaign</button>}
            {p.leadListRec && <button onClick={() => go(`campaigns/list/${p.leadListRec}`)} className="min-h-8 font-semibold text-accent-ink hover:underline">Open the lead list</button>}
          </div>
        </div>
      </div>
      {(!p.ended || p.state === 'copy_rejected' || p.state === 'stuck') && <ActionBar className="mt-3" actions={p.actions.filter((a) => p.state === 'copy_rejected' || p.state === 'stuck' ? a.key === 'rewrite' && (p.state !== 'stuck' || a.enabled) : a.enabled || a.key !== 'rewrite' || p.waiting === 'copy')} what={p.campaignName || (p.listOnly ? `Lead list for ${p.client}` : `New campaign for ${p.client}`)} endpoint={`/campaigns/plans/${p.id}/action`} onDone={onDone} />}
    </Card>
  );
}

/** Plans still being made (list and copy). A copy ❌ waits for your notes: it stays here so "Rewrite copy with notes" is reachable (2026-12-05). */
// A stuck plan shows too (2026-12-05: the stuck Vocational plan was invisible): its card says why it stopped.
export const openPlans = (d: PlansR2 | null) => (d?.plans ?? []).filter((p) => !p.ended || p.state === 'copy_rejected' || p.state === 'stuck');

/** One stage of "In progress" on the Campaigns list: the campaigns Atlas and Scribe are still making. */
/** A plan waiting on Alex: his ✅/❌ (approval card) or his notes after a copy ❌ (Alex 2026-12-05: "I don't see it" on the phone). */
export const waitsOnYou = (p: PlansR2['plans'][number]) => p.state === 'copy_rejected' || p.state === 'stuck' || !!p.waiting;

export function PlansSection({ d, onDone, list, title = 'Being made: list and copy' }: { d: PlansR2 | null; onDone: () => void; list?: PlansR2['plans']; title?: string }) {
  const open = list ?? openPlans(d);
  if (!open.length) return null;
  return (
    <section className="mt-5">
      <h3 className="mb-2 flex items-baseline gap-2 text-[15px] font-semibold text-fg">{title}<span className="tabular text-sm font-normal text-muted">{open.length}</span></h3>
      <ul className="grid gap-3 lg:grid-cols-2">{open.map((p) => <li key={p.id}><PlanCard p={p} onDone={onDone} short /></li>)}</ul>
    </section>
  );
}

/** The "New campaign" sheet: pick a client, see what happens and what it spends, confirm. */
export function NewCampaignSheet({ clients, client, atlasOn, dryRun, onClose, onDone }: { clients: { key: string; name: string }[]; client: string; atlasOn: boolean; dryRun: boolean; onClose: () => void; onDone: () => void }) {
  const [pick, setPick] = useState(client || clients[0]?.key || '');
  const [brief, setBrief] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const start = async () => {
    setBusy(true); setError('');
    try {
      const r = await api<PressR2>('/campaigns/plans', { body: { client: pick, brief: brief.trim(), confirm: true } });
      showToast({ text: r.message, tone: 'good', ms: 8000 }); onDone(); onClose();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Sheet label="New campaign" onClose={onClose}>
      <h2 className="text-[20px] font-bold leading-tight text-fg">New campaign</h2>
      <p className="mt-1 text-sm text-muted">Atlas plans it from the client's offer, past campaigns and real replies (the agency's SOP), then builds it step by step. You approve twice; the client approves the copy.</p>
      <label className="mt-5 block">
        <span className="text-xs font-semibold uppercase tracking-wide text-muted">Client</span>
        <select value={pick} onChange={(e) => setPick(e.target.value)} className="mt-1.5 min-h-11 w-full rounded-xl border border-line bg-surface px-3 text-[15px] text-fg focus:outline-none focus:ring-2 focus:ring-accent">
          {clients.map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
        </select>
      </label>
      {/* Round 6 (Alex, 2026-11-28): say what the campaign is about before Atlas plans it. Optional. */}
      <label className="mt-5 block">
        <span className="text-[15px] font-semibold text-fg">What should this campaign be about?</span>
        <span className="mt-0.5 block text-sm text-muted">Audience, offer, angle, anything. Atlas plans from it. Optional: empty = Atlas picks from the client's numbers.</span>
        <textarea value={brief} onChange={(e) => setBrief(e.target.value)} rows={4} maxLength={2000}
          placeholder="e.g. US roofing companies with 11-50 staff. Offer: the free missed-call audit. Angle: jobs lost to slow callbacks."
          className="mt-2 w-full resize-y rounded-xl border-2 border-line-strong bg-surface px-3.5 py-3 text-base leading-relaxed text-fg outline-none transition focus:border-accent focus:ring-4 focus:ring-accent-soft" />
        <span className="mt-1 block text-right text-xs text-muted tabular">{brief.length ? `${brief.length.toLocaleString('en-US')} / 2,000` : ''}</span>
      </label>
      <ol className="mt-5 space-y-2 text-[15px] leading-6 text-fg-2">
        {[
          'Atlas writes the plan (following your brief, if you wrote one): the move (top off, new vertical, new offer), ICP, one pain, proof, 2 Email-1 angles. Proof it cannot find is marked UNKNOWN, never made up.',
          'It makes the campaign and lead list records, presses Generate filters, then the first-100 company sample.',
          'Approval 1 comes to you here (and in Decisions): the plan and the sample.',
          'After your OK: the full list (expand, contacts, verify, QA) and Scribe writes the copy.',
          'Approval 2: copy + list. Then the client approves in the portal; then spintax, free healthy inboxes, Build, Launch (only if every launch check passes).',
        ].map((t, i) => <li key={i} className="flex gap-2.5"><span className="tabular mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-sunken text-xs font-bold text-muted">{i + 1}</span><span>{t}</span></li>)}
      </ol>
      <div className="mt-5 rounded-xl bg-sunken px-3.5 py-2.5 text-sm text-fg-2"><span className="font-semibold">Spends before approval 1:</span> 1 AI call for the plan, about $1 of DiscoLike for the filters and $1 for the first 100 companies. Nothing more until you approve.</div>
      {!atlasOn && <div className="mt-3 rounded-xl bg-warn-soft px-3.5 py-2.5 text-sm text-warn">Atlas campaign planning is off on the server (ATLAS_CAMPAIGNS). The owner switches it on; until then this button cannot start a plan.</div>}
      {atlasOn && dryRun && <div className="mt-3 rounded-xl bg-info-soft px-3.5 py-2.5 text-sm text-info">Dry run: atlas.plan is not in LIVE_STAGES, so Atlas only says what he would do.</div>}
      {error && <div role="alert" className="mt-3 rounded-xl bg-bad-soft px-3.5 py-2.5 text-sm text-bad">{error}</div>}
      <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button onClick={onClose}>Cancel</Button>
        <Button tone="primary" icon="plus" disabled={busy || !pick || !atlasOn} onClick={start}>{busy ? 'Starting…' : 'Confirm: start the plan'}</Button>
      </div>
    </Sheet>
  );
}
