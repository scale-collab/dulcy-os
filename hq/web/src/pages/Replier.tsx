// AI replier settings for one client: what Echo follows. One clear page that matches Alex's Airtable "Dulcy Reply
// Agent" (Inbox Manager) setup section by section (Alex 2026-11-30 "replicate … what I had before"; 2026-12-01 "make it
// match my Airtable setup exactly"):
//   Overview · Handoff control · Reply controls (Alex's five classifications, each type settable) · Same-day call
//   instructions · Automatic reply limits · Company and agent (+ objective) · Calendar (connection, availability and
//   booking controls, meeting time and date format) · Follow-ups · Response style (+ not interested response) ·
//   CC, BCC and delegated replies · Knowledge (+ the onboarding answers, read only) · Approved links · Example replies.
//   Advanced (collapsed): default send mode, the settings check, the change log.
// Every control writes the old Airtable fields Echo already reads (engine/src/hq/replier.ts); each type's choice
// is shown by asking Echo's own functions what they would do. The owner and members (Josh) edit; the calendar
// link stays the owner's. Save sends only what changed; the server checks and logs it.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, CALENDAR_PROVIDERS, type CalendarProvider, type OnboardingKnowledge, type ReplierCalendarPrefs, type ReplierChange, type ReplierDetail, type ReplierExtras, type ReplierFollowupStep, type ReplierMore, type ReplierValues, type ReplyCategory } from '../api';
import { BackLink, Button, Card, cx, ErrorBox, go, Icon, Label, PageSkeleton, Pill, timeAgo } from '../ui';
import { NoteList } from './Inbox';
import { replierBack } from '../replierNav';

const HANDOFF: Record<string, string> = { Disabled: 'Dulcy answers (Echo drafts)', 'After First Agent Reply': 'Dulcy answers first, then the client', 'All Replies': 'The client answers all of them' };
const MODE: Record<string, string> = { 'Approval Required': 'Wait for an OK', 'Auto High Confidence': 'Send by itself when Echo is sure', Autopilot: 'Send by itself' };
/** One line per reply type (what the prospect wrote). */
const TYPE_HELP: Record<string, string> = {
  Interested: 'They want to hear more.', 'Info Request': 'They ask a question or for details.', 'Meeting Request': 'They ask for a call or a time.',
  'Cost Objection': 'They push back on price.', 'Process Objection': 'They push back on how it works or the timing.', 'Not Interested': 'They say no. Echo sends one polite courtesy reply.',
  'Out of Office': 'An away message. Nothing right away: one message the day after they are back.', 'Check Back Later': 'Not now. Nothing right away: one message on the date they named, or in 7 days.', Referred: 'They point you to someone else. Echo copies that person on the reply.', 'Wrong Person': 'They are not the right contact.',
};
const CATS: { key: ReplyCategory; label: string; short: string }[] = [
  { key: 'auto', label: 'Auto-send', short: 'Auto' }, { key: 'draft', label: 'Draft for approval', short: 'Draft' }, { key: 'skip', label: 'Skip', short: 'Skip' },
];
type CheckItem = NonNullable<ReplierDetail['check']>[number];
const MODE_TONE: Record<string, 'good' | 'warn' | 'plain' | 'info'> = { auto: 'good', approval: 'info', 'draft-only': 'warn', off: 'plain' };
const TZS = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Phoenix', 'America/Toronto', 'Europe/London', 'Europe/Dublin', 'Europe/Berlin', 'Australia/Sydney', 'UTC'];
const isTime = (t: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
const isTz = (tz: string) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(tz); } catch { return false; } };
const isUrl = (u: string) => !u || /^https?:\/\/\S+$/.test(u);
type MoreKey = keyof ReplierMore;
const show = (v: unknown) => (Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : typeof v === 'boolean' ? (v ? 'on' : 'off') : v === '' || v === null || v === undefined ? 'empty' : String(v));

/** First problem with the values, in plain words ('' = fine). Mirrors the server's checks. */
function problem(v: ReplierValues, x: ReplierExtras | null): string {
  if (!isTime(v.officeStart) || !isTime(v.officeEnd)) return 'Office hours need a time like 09:00.';
  if (v.officeStart >= v.officeEnd) return 'Office end must be after office start.';
  if (!isTz(v.timezone)) return 'Timezone must be an IANA name like America/New_York.';
  if (!(v.minConfidence >= 0 && v.minConfidence <= 100)) return 'How sure Echo must be is a percent from 0 to 100.';
  if (!Number.isInteger(v.maxAuto) || v.maxAuto < 0 || v.maxAuto > 20) return 'Most automatic replies is a whole number from 0 to 20.';
  if (!isUrl(v.companyUrl) || !isUrl(v.calendarLink)) return 'Links must start with https://';
  if (x?.assets.some((a) => (a.url || a.description) && !/^https?:\/\/\S+$/.test(a.url))) return 'Each approved link must start with https://';
  if (x) {
    if (x.followups.enabled && !x.followups.steps.length) return 'Add a follow-up step or turn the follow-up plan off.';
    const i = x.followups.steps.findIndex((st) => !(st.delay > 0 && st.delay <= 90) || !st.message.trim());
    if (i >= 0) return `Follow-up ${i + 1} needs a delay from 1 to 90 and instructions.`;
    for (const k of ['cc', 'bcc'] as const) {
      if (x.copies[`${k}Enabled`] && !x.copies[k].length) return `Add at least one ${k.toUpperCase()} email or turn Auto ${k.toUpperCase()} off.`;
      if (x.copies[k].some((e) => !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(e))) return `Auto ${k.toUpperCase()}: one of the emails is not an email.`;
    }
    if (x.objective.goal === 'Other' && !x.objective.customGoal.trim()) return 'Describe your custom objective before saving.';
    if (!Number.isInteger(x.limits.autoDeactivateGeneration) || x.limits.autoDeactivateGeneration < 0 || x.limits.autoDeactivateGeneration > 50) return 'Stop generating after N agent replies: a whole number from 0 to 50.';
  }
  return '';
}

/** #/clients/<id>/replier: the page with its own Back (to where you came from) and the client's name on top. */
export function ReplierPage({ clientId }: { clientId: string }) {
  const back = replierBack();
  return (
    <>
      <BackLink label={back.label} onClick={() => go(back.path)} />
      <ReplierPanel clientId={clientId} />
    </>
  );
}

export default function ReplierPanel({ clientId }: { clientId: string }) {
  const [d, setD] = useState<ReplierDetail | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => { setError(''); api<ReplierDetail>(`/clients/${encodeURIComponent(clientId)}/replier`).then(setD).catch((e) => setError(e.message)); }, [clientId]);
  useEffect(load, [load]);
  if (error && !d) return <ErrorBox error={error} retry={load} />;
  if (!d) return <PageSkeleton kind="list" />;
  return <ReplierForm key={`${d.rowId}:${d.lastUpdated}:${d.history.length}`} d={d} reload={load} />;
}

function ReplierForm({ d, reload }: { d: ReplierDetail; reload: () => void }) {
  const base = d.values;
  const baseX = d.extras ?? null;
  const [v, setV] = useState<ReplierValues | null>(base);
  const [x, setX] = useState<ReplierExtras | null>(baseX);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<ReplierChange[] | null>(null);
  const ro = !d.canEdit;
  const dirty = useMemo(() => (v && base ? (Object.keys(v) as (keyof ReplierValues)[]).filter((k) => JSON.stringify(v[k]) !== JSON.stringify(base[k])) : []), [v, base]);
  const dirtyX = useMemo(() => (x && baseX ? (Object.keys(x) as (keyof ReplierExtras)[]).filter((k) => JSON.stringify(x[k]) !== JSON.stringify(baseX[k])) : []), [x, baseX]);
  const count = dirty.length + (x && baseX ? Object.keys(x.categories).filter((t) => x.categories[t] !== baseX.categories[t]).length : 0) + dirtyX.filter((k) => k !== 'categories').length;
  const bad = v ? problem(v, x) : '';
  const set = <K extends keyof ReplierValues>(k: K, val: ReplierValues[K]) => { setV((o) => (o ? { ...o, [k]: val } : o)); setSaved(null); };
  const setExtra = <K extends keyof ReplierExtras>(k: K, val: ReplierExtras[K]) => { setX((o) => (o ? { ...o, [k]: val } : o)); setSaved(null); };
  /** One key of a block (calendar, copies, …). */
  const setIn = <K extends MoreKey>(k: K, patch: Partial<ReplierExtras[K]>) => { setX((o) => (o ? { ...o, [k]: { ...(o[k] as object), ...patch } } : o)); setSaved(null); };

  const save = async () => {
    if (!v || !count || bad) return;
    setBusy(true); setError('');
    try {
      const r = await api<{ changes: ReplierChange[] }>(`/clients/${encodeURIComponent(d.client.id)}/replier`, {
        body: { values: Object.fromEntries(dirty.map((k) => [k, v[k]])), ...(x && dirtyX.length ? { extras: Object.fromEntries(dirtyX.map((k) => [k, x[k]])) } : {}) },
      });
      setSaved(r.changes); reload();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const checks = d.check ?? [];
  const autoTypes = x ? Object.values(x.categories).filter((c) => c === 'auto').length : 0;
  const o = d.moreOptions;
  const fx = d.fixed;

  return (
    <div className="mx-auto max-w-3xl">
      <header className="mb-4">
        <div className="text-xs font-semibold uppercase tracking-wide text-muted">AI replier settings</div>
        <h1 className="mt-0.5 text-[24px] font-bold leading-tight tracking-tight text-fg" data-testid="replier-client">{d.client.name}</h1>
        {d.mode && (
          <div className="mt-2 flex flex-wrap items-start gap-2 text-sm text-fg-2">
            <Pill tone={MODE_TONE[d.mode.mode] ?? 'plain'}>{d.mode.label}</Pill>
            <span className="min-w-0 flex-1 leading-snug">{d.mode.why}</span>
          </div>
        )}
      </header>
      <NoteList notes={d.notes} />
      {saved && <div role="status" className="mt-3 flex items-center gap-2 rounded-xl bg-good-soft px-4 py-3 text-sm font-medium text-good"><Icon name="check" size={15} />{saved.length ? `Saved ${saved.length} change${saved.length === 1 ? '' : 's'}. Echo uses them from the next draft.` : 'Nothing changed.'}</div>}

      {!d.found || !v || !x ? null : (
        <div className="mt-4 space-y-4">
          <Section id="overview" title="Overview" help="Whether Echo writes replies for this client.">
            <Toggle label={v.enabled ? 'On: Echo writes replies' : 'Off: Echo writes nothing'} on={v.enabled} set={(b) => set('enabled', b)} ro={ro} />
          </Section>

          <Section id="handoff" title="Handoff control" help="Use this when the client takes the email conversation over themselves.">
            <Select label="Who answers" help="Who writes back to this client's prospects." value={v.handoff} options={d.options.handoff} names={HANDOFF} set={(s) => set('handoff', s)} ro={ro} />
          </Section>

          <Section id="reply-controls" title="Reply controls" help="The five reply classifications. Auto-send goes out by itself. Draft waits for a team member to send it. Skip gets no reply. Unsubscribe and hostile replies always stop.">
            <ClassControls classes={d.classes ?? []} types={d.options.replyTypes} value={x.categories} set={(c) => setExtra('categories', c)} ro={ro} />
            <div className="grid gap-3 border-t border-line pt-4 sm:grid-cols-2">
              <Num label="Auto-send only when Echo is this sure (%)" help="Under this, an auto-send reply waits for an OK." value={v.minConfidence} min={0} max={100} step={1} set={(n) => set('minConfidence', n)} ro={ro} note={checks.filter((c) => c.setting === 'Minimum confidence')} />
            </div>
            {autoTypes > 0 && d.mode && d.mode.mode !== 'auto' && <p className="text-xs text-muted">Note: {d.mode.lines.find((l) => /automatic sending is off on the engine/i.test(l)) ? 'automatic sending is off on the engine, so these wait for an OK for now.' : 'replies send by themselves only once the reply sender is live.'}</p>}
          </Section>

          <Section id="same-day" title="Same-day call instructions" help="When a prospect asks to talk today, the client is told at once so they can call. This never calls the prospect or sends an email.">
            <Toggle label="Alert about same-day call requests" help="One alert per prospect message that asks for a call today." on={x.sameDay.sameDayAlerts} set={(b) => setIn('sameDay', { sameDayAlerts: b })} ro={ro} />
            <SameDayOwner owner={x.sameDay.alertOwner} resolved={fx?.alertOwnerResolved ?? ''} set={(s) => setIn('sameDay', { alertOwner: s })} ro={ro} />
            <p className="text-xs text-muted">Round robin (rotating alerts between several people) is not used: each alert goes to the one owner above.</p>
          </Section>

          <Section id="limits" title="Automatic reply limits" help="Where Echo stops by itself on one conversation.">
            <div className="space-y-3">
              <Num label="Stop drafting after this many of our replies" help="Our replies in the conversation, follow-ups included. Then a person takes over. 0 = no limit." value={x.limits.autoDeactivateGeneration} min={0} max={50} step={1} set={(n) => setIn('limits', { autoDeactivateGeneration: n })} ro={ro} />
              <Num label="Most replies sent by themselves per conversation" help="After this, every reply waits for a person. 0 = never by itself." value={v.maxAuto} min={0} max={20} step={1} set={(n) => set('maxAuto', n)} ro={ro} note={checks.filter((c) => c.setting === 'Max automatic replies')} />
            </div>
          </Section>

          <Section id="company" title="Company and agent" help="Who the replies come from, and what every reply is for.">
            {!ro && d.fill && (!v.firstName || !v.companyName || !v.companyUrl) && (d.fill.firstName || d.fill.companyName || d.fill.companyUrl) && (
              <div className="flex flex-wrap items-center gap-2 rounded-xl bg-sunken px-3.5 py-2.5 text-sm" data-testid="fill-from-record">
                <span className="min-w-0 flex-1 text-fg-2">Some fields are empty. Fill them from {d.fill.from.join(' and ') || 'the client record'} (change them before saving if needed).</span>
                <Button icon="sparkles" onClick={() => { const fl = d.fill!; setV((o) => (o ? { ...o, firstName: o.firstName || fl.firstName, lastName: o.firstName ? o.lastName : (o.lastName || fl.lastName), companyName: o.companyName || fl.companyName, companyUrl: o.companyUrl || fl.companyUrl } : o)); setSaved(null); }}>Fill from client record</Button>
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Text label="Agent first name" value={v.firstName} max={60} set={(s) => set('firstName', s)} ro={ro} />
              <Text label="Agent last name (optional)" value={v.lastName} max={60} set={(s) => set('lastName', s)} ro={ro} />
              <Text label="Company name" value={v.companyName} max={120} set={(s) => set('companyName', s)} ro={ro} />
              <Text label="Company URL" value={v.companyUrl} max={300} type="url" set={(s) => set('companyUrl', s)} ro={ro} />
              <Select label="Primary objective" value={x.objective.goal} options={o?.goal ?? ['Schedule a Meeting', 'Other']} set={(s) => setIn('objective', { goal: s })} ro={ro} />
              <Select label="Language" value={x.objective.language} options={[...new Set([...(o?.language ?? ['English']), x.objective.language])]} set={(s) => setIn('objective', { language: s })} ro={ro} />
            </div>
            {x.objective.goal === 'Other' && <Area label="Define the custom objective" help="For example: signup, free trial, application, assessment." value={x.objective.customGoal} max={2000} set={(s) => setIn('objective', { customGoal: s })} ro={ro} />}
            {x.objective.goal === 'Other' && (
              <div className="space-y-3 rounded-xl border border-line p-3.5" data-testid="stop-list">
                <Toggle label="Connect a sign-up sheet (optional)" help="For goals like sign-ups: when someone signs up they are added to this Google Sheet, and Echo stops replying to them and following up. The sheet must be shared with Dulcy's Google account." on={x.stopList.enabled} set={(b) => setIn('stopList', { enabled: b })} ro={ro} />
                {x.stopList.enabled && (
                  <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
                    <Text label="Google Sheet link" help="Paste the sheet's link (docs.google.com/spreadsheets/…)." value={x.stopList.url} max={500} type="url" set={(s) => setIn('stopList', { url: s })} ro={ro} />
                    <Text label="Email column name" help="The column that holds the sign-up's email." value={x.stopList.column} max={80} set={(s) => setIn('stopList', { column: s })} ro={ro} />
                  </div>
                )}
              </div>
            )}
          </Section>

          <CalendarGroup d={d} v={v} set={(s) => set('calendarLink', s)} ro={ro} note={checks.filter((c) => c.setting === 'Booking link')}>
            <BookingControls p={x.calendar} set={(p) => setIn('calendar', p)} ro={ro} requiredFields={fx?.requiredFields ?? []} />
            <TimeFormat p={x.calendar} set={(p) => setIn('calendar', p)} ro={ro} tz={v.timezone} o={o} />
          </CalendarGroup>

          <Section id="followups" title="Follow-ups" help="Follow-ups Echo prepares after a reply when the prospect goes quiet. Booked meetings, opt-outs, handed-off and closed threads are left out; a new reply cancels the old follow-up.">
            <Toggle label="Follow-up plan" help={fx && !fx.planSaved ? 'No plan saved yet: Echo uses the default steps shown below.' : undefined} on={x.followups.enabled} set={(b) => setIn('followups', { enabled: b })} ro={ro} />
            <div className="grid gap-2 sm:grid-cols-2">
              <Toggle label="Keep follow-ups within weekdays" on={x.followups.skipWeekends} set={(b) => setIn('followups', { skipWeekends: b })} ro={ro} />
              <Toggle label="Exclude US holidays" on={x.followups.skipHolidays} set={(b) => setIn('followups', { skipHolidays: b })} ro={ro} />
            </div>
            <p className="text-xs text-muted">The client's calendar is always checked before a follow-up offers times.</p>
            <Steps steps={x.followups.steps} set={(steps) => setIn('followups', { steps })} ro={ro} />
            <Area label="Follow-up instructions" help="Extra rules for every follow-up email." value={v.followupInstructions} max={4000} set={(s) => set('followupInstructions', s)} ro={ro} />
          </Section>

          <Section id="response-style" title="Response style" help="How the replies sound, and when automatic replies may go out.">
            <div className="grid gap-3 sm:grid-cols-2">
              <Select label="Response tone" help="Default: plain, warm and direct, like a person who knows the business." value={v.tone} options={['', ...d.options.tone]} names={{ '': 'Default: friendly and direct' }} set={(s) => set('tone', s)} ro={ro} />
              <Select label="Response length" help="Default: short, a few lines that still answer their question with specifics." value={v.length} options={['', ...d.options.length]} names={{ '': 'Default: short', 'Very Brief': 'Very brief (1-2 lines)', Brief: 'Brief (under 60 words)', Standard: 'Standard (under 120 words)' }} set={(s) => set('length', s)} ro={ro} />
            </div>
            <div>
              <Label>Office hours for automatic replies</Label>
              <p className="mt-0.5 text-xs text-muted">Auto-send waits for these (weekends and US holidays follow the follow-up switches). A reply you approve goes out at once.</p>
              <div className="mt-2 grid gap-3 sm:grid-cols-3">
                <Text label="Time zone" value={v.timezone} max={60} list="hq-tz" set={(s) => set('timezone', s)} ro={ro} />
                <Text label="Starts" value={v.officeStart} max={5} type="time" set={(s) => set('officeStart', s)} ro={ro} />
                <Text label="Ends" value={v.officeEnd} max={5} type="time" set={(s) => set('officeEnd', s)} ro={ro} />
              </div>
              <datalist id="hq-tz">{TZS.map((z) => <option key={z} value={z} />)}</datalist>
            </div>
            <div className="space-y-3 rounded-xl border border-line p-3.5" data-testid="not-interested">
              <Label>Not interested response</Label>
              <Toggle label={'Reply once to "No thanks"'} help="A light final nudge or feedback request, never an argument. Same switch as Soft no → Not Interested above." on={x.categories['Not Interested'] !== 'skip'}
                set={(b) => setExtra('categories', { ...x.categories, 'Not Interested': b ? (baseX?.categories['Not Interested'] !== 'skip' ? baseX!.categories['Not Interested'] : 'draft') : 'skip' })} ro={ro} />
              <div className="grid gap-3 sm:grid-cols-2">
                <Select label="Generation" value={x.notInterested.mode} options={o?.notInterestedMode ?? ['Dynamic AI', 'Template']} set={(s) => setIn('notInterested', { mode: s })} ro={ro} />
                <Select label="Sales aggressiveness" value={String(x.notInterested.aggressiveness)} options={['1', '2']} names={{ 1: '1 (gentle)', 2: '2 (firmer)' }} set={(s) => setIn('notInterested', { aggressiveness: Number(s) })} ro={ro} />
              </div>
              <Area label="Instructions" value={x.notInterested.instructions} max={4000} set={(s) => setIn('notInterested', { instructions: s })} ro={ro} />
              <Toggle label="Final courtesy nudge" help="Guidance for the one permitted final reply. It does not schedule another message." on={x.notInterested.finalCourtesyNudge} set={(b) => setIn('notInterested', { finalCourtesyNudge: b })} ro={ro} />
            </div>
          </Section>

          <Section id="copies" title="CC, BCC and delegated replies" help="Copies are added when a reply is sent. They do not notify anyone when an email arrives.">
            <CopyControls c={x.copies} set={(p) => setIn('copies', p)} ro={ro} types={o?.copyTypes ?? d.options.replyTypes} />
          </Section>

          <Section id="knowledge" title="Knowledge" help="What Echo knows about this client. It follows these over its usual style and never invents facts.">
            <Area label="Instructions and FAQ" help="What they sell, prices Echo may quote, answers to common questions, what never to say. These win over the onboarding answers." value={v.context} max={10000} set={(s) => set('context', s)} ro={ro} />
            <OnboardingSource k={d.onboarding} />
          </Section>

          <Section id="approved-links" title="Approved links" help="Case studies, videos, pricing pages Echo may share. Adding a link does not approve a promise.">
            <Toggle label="Allow Echo to share approved links" on={x.shareAssets} set={(b) => setExtra('shareAssets', b)} ro={ro} />
            <Assets value={x.assets} set={(a) => setExtra('assets', a)} ro={ro} />
          </Section>

          <Section id="examples" title="Example replies" help="Optional. Echo starts from these for that reply type and fills them in from the thread.">
            <Examples types={d.options.replyTypes} value={x.templates} set={(t) => setExtra('templates', t)} ro={ro} />
          </Section>

          <details className="group rounded-2xl border border-line bg-surface" data-testid="advanced">
            <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-2 px-5 text-[15px] font-semibold text-fg">Advanced<Icon name="chevronDown" size={16} className="text-muted transition group-open:rotate-180" /></summary>
            <div className="space-y-4 border-t border-line px-5 py-4">
              <Select label="Default for types not set above" help="Only used by reply types an older setting left without a choice." value={v.defaultMode} options={d.options.defaultMode} names={MODE} set={(s) => set('defaultMode', s)} ro={ro} />
              {checks.length > 0 && <div><Label>Settings check</Label><CheckLines items={checks} className="mt-1.5" /></div>}
              <History d={d} />
            </div>
          </details>
        </div>
      )}

      {error && <div className="mt-4"><ErrorBox error={error} /></div>}
      {!ro && count > 0 && (
        <div className="vv-shift vv-kb sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-10 -mx-4 mt-4 bg-bg/90 px-4 py-3 backdrop-blur-md sm:-mx-6 sm:px-6 md:bottom-0 md:mx-0 md:rounded-2xl md:px-0">
          {bad && <div className="mb-2 text-sm font-medium text-bad">{bad}</div>}
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm text-fg-2"><span className="font-semibold">{count} change{count === 1 ? '' : 's'}</span> · not saved</span>
            <Button onClick={() => { setV(base); setX(baseX); setError(''); }} icon="undo">Undo</Button>
            <Button tone="accent" disabled={busy || !!bad} onClick={() => void save()} icon="check">{busy ? 'Saving…' : 'Save'}</Button>
          </div>
        </div>
      )}
      {ro && d.found && <p className="mt-4 flex items-center gap-2 text-xs text-muted"><Icon name="lock" size={13} />Read only.</p>}
    </div>
  );
}

/** Alex's five classifications (Airtable reply controls), each with its reply types; one tap sets the whole group. */
function ClassControls({ classes, types, value, set, ro }: { classes: { name: string; intents: string[] }[]; types: string[]; value: Record<string, ReplyCategory>; set: (c: Record<string, ReplyCategory>) => void; ro: boolean }) {
  const groups = classes.length ? classes.map((c) => ({ name: c.name, types: c.intents.filter((t) => types.includes(t)) })).filter((g) => g.types.length) : [{ name: 'Reply types', types }];
  const loose = types.filter((t) => !groups.some((g) => g.types.includes(t)));
  if (loose.length) groups.push({ name: 'Other reply types', types: loose });
  return (
    <ul className="space-y-3" data-testid="reply-types">
      {groups.map((g) => {
        const vals = [...new Set(g.types.map((t) => value[t] ?? 'draft'))];
        // Out of office / check back later: nothing is sent right away; the choice is for the ONE later message
        // (Alex 2026-12-02: "I'd rather it go back to auto-send, draft or skip").
        const later = g.types.every((t) => t === 'Out of Office' || t === 'Check Back Later');
        return (
          <li key={g.name} className="rounded-xl border border-line p-3" data-testid="reply-class">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="min-w-0"><div className="text-[15px] font-semibold text-fg">{g.name}</div><div className="text-xs text-muted">{g.types.join(', ')}</div></div>
              <Segmented label={g.name} value={vals.length === 1 ? vals[0] : null} set={(c) => set({ ...value, ...Object.fromEntries(g.types.map((t) => [t, c])) })} ro={ro} />
            </div>
            {later && <p className="mt-1.5 text-xs text-muted">Nothing is sent right away. One message goes out later: the day after they're back, the date they asked for, or in 7 days.</p>}
            {g.types.length > 1 && (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs font-semibold text-accent-ink">{vals.length > 1 ? 'Mixed: set each reply type' : 'Set each reply type'}</summary>
                <ul className="mt-2 divide-y divide-line">
                  {g.types.map((t) => (
                    <li key={t} className="flex flex-col gap-2 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                      <div className="min-w-0"><div className="text-sm font-semibold text-fg">{t}</div><div className="text-xs text-muted">{TYPE_HELP[t] ?? ''}</div></div>
                      <Segmented label={t} value={value[t] ?? 'draft'} set={(c) => set({ ...value, [t]: c })} ro={ro} />
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Availability and booking controls (Calendar Settings JSON), next to the calendar connection. */
function BookingControls({ p, set, ro, requiredFields }: { p: ReplierCalendarPrefs; set: (p: Partial<ReplierCalendarPrefs>) => void; ro: boolean; requiredFields: string[] }) {
  return (
    <div className="space-y-3 rounded-xl border border-line p-3.5" data-testid="booking-controls">
      <Label>Availability and booking controls</Label>
      <div className="grid gap-2 sm:grid-cols-2">
        <Toggle label="Disable suggested meeting times" help="Echo does not offer two times from the calendar." on={p.disableTimes} set={(b) => set({ disableTimes: b })} ro={ro} />
        <Toggle label="Disable booking links" help="Echo does not share the booking link. Approved links are not affected." on={p.disableLinks} set={(b) => set({ disableLinks: b })} ro={ro} />
        <Toggle label="Auto-book from the prospect's calendar link" help="Saved for when it is connected: nothing books this way yet." on={p.autoBookProspectLink} set={(b) => set({ autoBookProspectLink: b })} ro={ro} />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Text label="Book on behalf of (optional name)" value={p.bookingOnBehalfName} max={120} set={(s) => set({ bookingOnBehalfName: s })} ro={ro} />
        <Text label="Designation / role (optional)" value={p.bookingOnBehalfTitle} max={120} set={(s) => set({ bookingOnBehalfTitle: s })} ro={ro} />
      </div>
      {requiredFields.length > 0 && <p className="text-xs text-warn">The booking page asks for: {requiredFields.join(', ')}. Collect these before booking.</p>}
    </div>
  );
}

/** Meeting time and date format (Calendar Settings JSON), with the same preview as Airtable. */
function TimeFormat({ p, set, ro, tz, o }: { p: ReplierCalendarPrefs; set: (p: Partial<ReplierCalendarPrefs>) => void; ro: boolean; tz: string; o: ReplierDetail['moreOptions'] }) {
  return (
    <div className="space-y-3 rounded-xl border border-line p-3.5" data-testid="time-format">
      <Label>Meeting time and date format</Label>
      <Toggle label="Use a custom format" help="How offered times are written in replies." on={p.customFormat} set={(b) => set({ customFormat: b })} ro={ro} />
      {p.customFormat && (
        <div className="grid gap-3 sm:grid-cols-5">
          <Select label="Day" value={p.day} options={o?.day ?? ['Short', 'Full', 'None']} set={(s) => set({ day: s })} ro={ro} />
          <Select label="Date" value={p.date} options={o?.date ?? ['MM/DD', 'Month D', 'None']} set={(s) => set({ date: s })} ro={ro} />
          <Select label="Joiner" value={p.joiner} options={o?.joiner ?? ['@', 'at', '-']} set={(s) => set({ joiner: s })} ro={ro} />
          <Select label="AM/PM" value={p.ampm} options={o?.ampm ?? ['Lowercase', 'Uppercase']} set={(s) => set({ ampm: s })} ro={ro} />
          <Select label="Time zone" value={p.timezoneStyle} options={o?.timezoneStyle ?? ['Lowercase', 'Uppercase', 'None']} set={(s) => set({ timezoneStyle: s })} ro={ro} />
        </div>
      )}
      {p.customFormat && <Toggle label="Omit :00 when the time is on the hour" on={p.omitZero} set={(b) => set({ omitZero: b })} ro={ro} />}
      <p className="text-sm text-fg-2"><span className="font-semibold">Preview:</span> {formatMeetingTime(p, isTz(tz) ? tz : 'America/New_York')} <span className="text-xs text-muted">(example only, not real availability)</span></p>
    </div>
  );
}

function Steps({ steps, set, ro }: { steps: ReplierFollowupStep[]; set: (s: ReplierFollowupStep[]) => void; ro: boolean }) {
  const put = (i: number, p: Partial<ReplierFollowupStep>) => set(steps.map((s, j) => (j === i ? { ...s, ...p } : s)));
  return (
    <div className="space-y-3" data-testid="followup-steps">
      {steps.map((s, i) => (
        <div key={i} className="space-y-2 rounded-xl border border-line p-3.5">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-semibold text-fg">Follow-up {i + 1}</span><span className="text-muted">after</span>
            <input aria-label={`Follow-up ${i + 1} delay`} type="number" min={1} max={90} value={s.delay} disabled={ro} onChange={(e) => put(i, { delay: Number(e.target.value) })} className={cx(inputCls.replace('w-full ', ''), 'w-20 tabular')} />
            <select aria-label={`Follow-up ${i + 1} unit`} value={s.unit} disabled={ro} onChange={(e) => put(i, { unit: e.target.value as 'hours' | 'days' })} className={cx(inputCls.replace('w-full ', ''), 'w-auto')}><option>hours</option><option>days</option></select>
            {!ro && <Button icon="x" className="ml-auto min-h-10" onClick={() => set(steps.filter((_, j) => j !== i))}>Remove</Button>}
          </div>
          <div className="flex flex-wrap gap-4 text-sm text-fg-2">
            <label className="inline-flex items-center gap-2"><input type="checkbox" checked={s.calendar} disabled={ro} onChange={(e) => put(i, { calendar: e.target.checked })} />Allow calendar link</label>
            <label className="inline-flex items-center gap-2"><input type="checkbox" checked={s.slots} disabled={ro} onChange={(e) => put(i, { slots: e.target.checked })} />Allow two verified slots</label>
          </div>
          <textarea aria-label={`Follow-up ${i + 1} instructions`} value={s.message} maxLength={2000} disabled={ro} rows={3} onChange={(e) => put(i, { message: e.target.value })} className={cx(inputCls, 'resize-y py-2.5 leading-relaxed')} />
        </div>
      ))}
      {!steps.length && <p className="text-sm text-muted">No follow-up steps.</p>}
      {!ro && steps.length < 10 && <Button icon="plus" onClick={() => set([...steps, { delay: 2, unit: 'days', calendar: false, slots: false, message: '' }])}>Add follow-up</Button>}
    </div>
  );
}

function CopyControls({ c, set, ro, types }: { c: ReplierExtras['copies']; set: (p: Partial<ReplierExtras['copies']>) => void; ro: boolean; types: string[] }) {
  const [text, setText] = useState({ cc: c.cc.join(', '), bcc: c.bcc.join(', ') });
  const list = (s: string) => s.split(/[;,\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {(['cc', 'bcc'] as const).map((kind) => (
          <div key={kind} className="space-y-2 rounded-xl border border-line p-3.5">
            <Toggle label={`Enable Auto ${kind.toUpperCase()}`} on={c[`${kind}Enabled`]} set={(b) => set({ [`${kind}Enabled`]: b })} ro={ro} />
            <Text label={`Auto ${kind.toUpperCase()} recipients`} help="Emails, separated by commas." value={text[kind]} max={2000} set={(s) => { setText((t) => ({ ...t, [kind]: s })); set({ [kind]: list(s) }); }} ro={ro} />
            {c[`${kind}Enabled`] && (
              <>
                <Select label={`${kind.toUpperCase()} reply types`} value={c[`${kind}Scope`]} options={['all', 'selected']} names={{ all: 'All replies', selected: 'Only selected reply types' }}
                  set={(s) => set({ [`${kind}Scope`]: s as 'all' | 'selected', [`${kind}Types`]: c[`${kind}Types`].length ? c[`${kind}Types`] : ['Interested', 'Meeting Request'] })} ro={ro} />
                {c[`${kind}Scope`] === 'selected' && (
                  <div className="grid grid-cols-2 gap-1 text-sm text-fg-2">
                    {types.map((t) => (
                      <label key={t} className="inline-flex min-h-8 items-center gap-2"><input type="checkbox" aria-label={`${kind.toUpperCase()} ${t}`} disabled={ro} checked={c[`${kind}Types`].includes(t)}
                        onChange={(e) => set({ [`${kind}Types`]: e.target.checked ? [...c[`${kind}Types`], t] : c[`${kind}Types`].filter((x) => x !== t) })} />{t}</label>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        ))}
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <Toggle label={c.delegatedEnabled ? 'Email the referred person: ON' : 'Email the referred person: OFF'} help="When a prospect points us to someone else, Echo's reply thanks them and copies that person in. It sends by itself or waits for approval, like the Delegated reply type above." on={c.delegatedEnabled} set={(b) => set({ delegatedEnabled: b })} ro={ro} />
        <Toggle label="Do not delegate out-of-office replies" help="A contact named in an away message is not treated as a referral." on={c.disableDelegatedOOO} set={(b) => set({ disableDelegatedOOO: b })} ro={ro} />
      </div>
    </div>
  );
}

/** The client's onboarding form answers: read only, and Echo reads them with every draft. */
function OnboardingSource({ k }: { k?: OnboardingKnowledge }) {
  if (!k) return null;
  return (
    <div className="rounded-xl bg-sunken px-3.5 py-3" data-testid="onboarding-source">
      <Label>From the onboarding form (read only)</Label>
      {!k.found ? <p className="mt-1 text-sm text-muted">No onboarding form is linked to this client's workspace, so Echo has only the instructions above.</p> : (
        <details className="mt-1">
          <summary className="cursor-pointer text-sm text-fg-2">Echo reads these answers with every draft ({k.sections.reduce((a, s) => a + s.rows.length, 0)} answers). Pricing is left out. Show them</summary>
          <div className="mt-2 space-y-3">
            {k.sections.map((s) => (
              <div key={s.heading}><div className="text-xs font-semibold uppercase tracking-wide text-muted">{s.heading}</div>
                <ul className="mt-1 space-y-1 text-sm">{s.rows.map((r) => <li key={r.q} className="break-words"><span className="text-muted">{r.q}</span> <span className="text-fg">{r.a}</span></li>)}</ul></div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

/** Who gets a same-day call alert: the client by default (2026-12-01); an older saved owner label is kept until changed. */
function SameDayOwner({ owner, resolved, set, ro }: { owner: string; resolved: string; set: (s: string) => void; ro: boolean }) {
  const toClient = !owner.trim() || /\bclient\b/i.test(owner);
  const other = toClient ? '' : owner;
  return (
    <Select label="Who gets the alert" value={toClient ? 'Client' : other} options={['Client', ...(other ? [other] : [])]} names={{ Client: 'The client (their Slack channel + portal)' }} set={set} ro={ro}
      help={toClient ? "The client's Slack channel and a notification in their portal." : `Kept as saved ("${other}"): the internal inbox channel${resolved ? `, mentioning ${resolved}` : ''}. Choose the client to alert them directly.`} />
  );
}

/** One meeting time written the client's way (engine replierMore.ts formatMeetingTime: the Airtable preview). */
function formatMeetingTime(p: ReplierCalendarPrefs, timezone: string, at = '2026-10-12T17:00:00Z'): string {
  try {
    const date = new Date(at);
    if (!p.customFormat) return 'Default format, for example Mon, Oct 12, 1:00 PM EDT';
    // Weekday, month name and time read separately (HQ lint: no weekday option next to a month option).
    const parts = [
      ...new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: p.day === 'Full' ? 'long' : 'short' }).formatToParts(date),
      ...new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'long', day: 'numeric' }).formatToParts(date),
      ...new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short' }).formatToParts(date),
    ];
    const value = (t: string) => parts.find((x) => x.type === t)?.value || '';
    const weekday = p.day === 'None' ? '' : value('weekday');
    const numeric = new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'numeric', day: 'numeric' }).format(date);
    const calendarDate = p.date === 'None' ? '' : p.date === 'Month D' ? `${value('month')} ${value('day')}` : numeric;
    const dayLabel = [weekday, calendarDate].filter(Boolean).join(', ');
    const meridiem = p.ampm === 'Uppercase' ? value('dayPeriod').toUpperCase() : value('dayPeriod').toLowerCase();
    const time = value('hour') + (p.omitZero && value('minute') === '00' ? '' : `:${value('minute')}`) + meridiem;
    const zone = p.timezoneStyle === 'None' ? '' : p.timezoneStyle === 'Uppercase' ? value('timeZoneName').toUpperCase() : value('timeZoneName').toLowerCase();
    return [dayLabel, dayLabel ? p.joiner || '@' : '', time, zone].filter(Boolean).join(' ');
  } catch { return ''; }
}

/** Auto-send / Draft / Skip for one reply type: big tap targets, one tap. */
function Segmented({ label, value, set, ro }: { label: string; value: ReplyCategory | null; set: (c: ReplyCategory) => void; ro: boolean }) {
  return (
    <div role="radiogroup" aria-label={`${label}: what Echo does`} className="grid w-full shrink-0 grid-cols-3 rounded-xl border border-line bg-sunken p-0.5 sm:w-auto">
      {CATS.map((c) => {
        const on = value === c.key;
        return (
          <button key={c.key} type="button" role="radio" aria-checked={on} disabled={ro} onClick={() => set(c.key)} title={c.label}
            className={cx('min-h-10 rounded-[10px] px-3 text-sm font-semibold transition disabled:cursor-default',
              on ? (c.key === 'auto' ? 'bg-good-soft text-good shadow-card' : c.key === 'skip' ? 'bg-surface text-muted shadow-card' : 'bg-surface text-accent-ink shadow-card') : 'text-fg-2 hover:text-fg')}>
            <span className="sm:hidden">{c.short}</span><span className="hidden sm:inline">{c.key === 'draft' ? 'Draft' : c.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function Assets({ value, set, ro }: { value: ReplierExtras['assets']; set: (a: ReplierExtras['assets']) => void; ro: boolean }) {
  const rows = value.length ? value : [];
  return (
    <div>
      <Label>Approved links Echo may share</Label>
      <p className="mt-0.5 text-xs text-muted">Only these links count as approved (case studies, videos, pricing page). Echo never makes one up.</p>
      <ul className="mt-2 space-y-2">
        {rows.map((a, i) => (
          <li key={i} className="grid gap-2 sm:grid-cols-[1fr_1.4fr_auto]">
            <input aria-label="What it is" value={a.description} disabled={ro} maxLength={200} placeholder="What it is, e.g. Case study" onChange={(e) => set(rows.map((r, j) => (j === i ? { ...r, description: e.target.value } : r)))} className={inputCls} />
            <input aria-label="Link" type="url" value={a.url} disabled={ro} maxLength={500} placeholder="https://" onChange={(e) => set(rows.map((r, j) => (j === i ? { ...r, url: e.target.value } : r)))} className={inputCls} />
            {!ro && <Button icon="x" onClick={() => set(rows.filter((_, j) => j !== i))} className="min-h-11">Remove</Button>}
          </li>
        ))}
      </ul>
      {!rows.length && <p className="mt-2 text-sm text-muted">No approved links yet.</p>}
      {!ro && <Button icon="plus" className="mt-2" onClick={() => set([...rows, { description: '', url: '' }])}>Add a link</Button>}
    </div>
  );
}

function Examples({ types, value, set, ro }: { types: string[]; value: Record<string, string>; set: (t: Record<string, string>) => void; ro: boolean }) {
  const [adding, setAdding] = useState('');
  const shown = types.filter((t) => t in value);
  const free = types.filter((t) => !(t in value));
  return (
    <div className="space-y-3">
      {shown.map((t) => (
        <Area key={t} label={t} value={value[t]} max={3000} set={(s) => set({ ...value, [t]: s })} ro={ro}
          extra={!ro ? <button type="button" onClick={() => { const n = { ...value }; delete n[t]; set(n); }} className="text-xs font-semibold text-muted hover:text-bad">Remove</button> : undefined} />
      ))}
      {!shown.length && <p className="text-sm text-muted">No example replies yet.</p>}
      {!ro && free.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Reply type for a new example" value={adding} onChange={(e) => setAdding(e.target.value)} className={cx(inputCls, 'w-auto')}>
            <option value="">Choose a reply type…</option>
            {free.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
          <Button icon="plus" disabled={!adding} onClick={() => { set({ ...value, [adding]: '' }); setAdding(''); }}>Add example</Button>
        </div>
      )}
    </div>
  );
}

function History({ d }: { d: ReplierDetail }) {
  return (
    <div>
      <Label>Changes</Label>
      {d.history.length ? (
        <ul className="mt-1.5 divide-y divide-line rounded-xl border border-line">
          {d.history.map((h, i) => (
            <li key={i} className="px-4 py-2.5 text-sm">
              <div className="text-xs text-muted"><span className="font-semibold text-fg-2">{h.by}</span> · {timeAgo(h.at)} · {h.action === 'save' ? 'saved' : 'asked for a calendar link'}</div>
              {Array.isArray(h.changes)
                ? <ul className="mt-1 space-y-0.5">{h.changes.map((c) => <li key={c.field} className="break-words text-fg-2"><span className="font-medium text-fg">{c.field}</span>: {show(c.from)} → {show(c.to)}</li>)}</ul>
                : <div className="mt-1 text-fg-2">{h.changes.provider} · {h.changes.email}</div>}
            </li>
          ))}
        </ul>
      ) : <p className="mt-1 text-sm text-muted">No changes from HQ yet.{d.lastUpdated ? ` Last updated outside HQ ${timeAgo(d.lastUpdated)}.` : ''}</p>}
    </div>
  );
}

function CalendarGroup({ d, v, set, ro, note, children }: { d: ReplierDetail; v: ReplierValues; set: (x: string) => void; ro: boolean; note?: CheckItem[]; children?: ReactNode }) {
  const c = d.summaries?.calendar;
  const [provider, setProvider] = useState(d.invite.provider);
  const [email, setEmail] = useState(d.invite.email);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [link, setLink] = useState<{ url: string; expiresAt: string; email: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const connected = c?.status === 'Connected' || c?.jsonStatus === 'connected';
  const ask = async () => {
    setBusy(true); setError('');
    try { setLink(await api<{ url: string; expiresAt: string; email: string }>(`/clients/${encodeURIComponent(d.client.id)}/calendar-invite`, { body: { provider, email } })); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const mail = link ? `mailto:${encodeURIComponent(link.email)}?subject=${encodeURIComponent('Connect your calendar')}&body=${encodeURIComponent(`Hi,\n\nConnect your calendar so we can offer your prospects two real times: ${link.url}\n\nIt reads your free times and books only the meetings your prospects agree to; it never changes other events. The link works once and expires ${new Date(link.expiresAt).toLocaleDateString()}.`)}` : '';
  return (
    <Section id="calendar" title="Calendar" help="How prospects book a call: two real times from the client's calendar, else the booking link.">
      {c && (
        <div className="flex flex-wrap items-center gap-1.5 text-sm">
          <Pill tone={connected ? 'good' : 'warn'} icon={connected ? 'check' : 'alert'}>{connected ? 'Connected' : 'Not connected'}</Pill>
          {!['Not Connected', 'Not set'].includes(c.provider) && <Pill>{c.provider}</Pill>}
          <Pill tone={c.timesOff ? 'warn' : 'good'}>{c.timesOff ? 'Times off' : 'Offers two times'}</Pill>
          {c.linksOff && <Pill>Links off</Pill>}
        </div>
      )}
      <Text label="Booking link" help="Used when no open time can be read from the calendar, or they ask for a link." value={v.calendarLink} max={500} type="url" set={set} ro={ro} note={note} />
      <div className="rounded-xl border border-line bg-sunken p-3.5">
        <Label>Connect the client's calendar</Label>
        {!d.invite.ready && d.invite.why === 'Only the owner can ask for a calendar link' && <p className="mt-1 text-xs text-muted">The owner sends the connect link.</p>}
        <div className="mt-2 grid gap-2 sm:grid-cols-[auto_1fr]">
          <select aria-label="Calendar provider" value={provider} onChange={(e) => setProvider(e.target.value as CalendarProvider)} disabled={!d.invite.ready}
            className="min-h-11 rounded-xl border border-line bg-surface px-3 text-[15px] text-fg disabled:opacity-60">
            {CALENDAR_PROVIDERS.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
          <input aria-label="Client's calendar email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="client@company.com" disabled={!d.invite.ready} maxLength={200}
            className="min-h-11 min-w-0 rounded-xl border border-line bg-surface px-3 text-[15px] text-fg outline-none placeholder:text-faint focus:border-accent disabled:opacity-60" />
        </div>
        <Button tone="primary" className="mt-2 w-full sm:w-auto" icon="link" disabled={!d.invite.ready || busy || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)} onClick={() => void ask()}>{busy ? 'Asking…' : 'Get calendar link'}</Button>
        {!d.invite.ready && <p className="mt-2 text-xs text-muted">{d.invite.why}</p>}
        {c?.lastRequest && !link && <p className="mt-2 text-xs text-muted">Last asked for {c.lastRequest.email} ({CALENDAR_PROVIDERS.find(([k]) => k === c.lastRequest?.provider)?.[1] ?? c.lastRequest.provider}){c.lastRequest.at ? ` ${timeAgo(c.lastRequest.at)}` : ''}{c.lastResult?.expiresAt ? `; link ${Date.parse(c.lastResult.expiresAt) < Date.now() ? 'expired' : 'valid until'} ${new Date(c.lastResult.expiresAt).toLocaleDateString()}` : ''}.</p>}
        {error && <div className="mt-2"><ErrorBox error={error} /></div>}
        {link && (
          <div className="mt-3 space-y-2">
            <div className="break-all rounded-lg border border-line bg-surface px-3 py-2 font-mono text-xs text-fg">{link.url}</div>
            <div className="flex flex-wrap gap-2">
              <Button icon={copied ? 'check' : 'file'} onClick={() => { void navigator.clipboard?.writeText(link.url).then(() => setCopied(true)).catch(() => setCopied(false)); }}>{copied ? 'Copied' : 'Copy'}</Button>
              <a href={mail} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-line-strong bg-surface px-4 text-[15px] font-semibold text-fg hover:bg-hover"><Icon name="send" size={17} />Email to client</a>
            </div>
            <p className="text-xs text-muted">One-time link for {link.email}, expires {new Date(link.expiresAt).toLocaleString()}. HQ never sends the email: it opens in your mail app.</p>
          </div>
        )}
      </div>
      {d.calendarLive ? <p className="text-xs text-muted">Live from the calendar service: {d.calendarLive.label || d.calendarLive.status}{d.calendarLive.status === 'Selection Required' ? '. The client still has to pick the meeting type on the link page.' : ''}</p>
        : c && !connected && <p className="text-xs text-muted">Status on record: {c.status}{c.jsonStatus ? ` (${c.jsonStatus})` : ''}.</p>}
      {children}
    </Section>
  );
}

// ---------- Small form parts ----------
function Section({ id, title, help, children }: { id?: string; title: string; help?: string; children: ReactNode }) {
  return (
    <Card className="min-w-0 space-y-4">
      <div data-section={id}><h2 className="text-[17px] font-semibold tracking-tight text-fg">{title}</h2>{help && <p className="mt-0.5 text-sm text-muted">{help}</p>}</div>
      {children}
    </Card>
  );
}
const LEVEL: Record<CheckItem['level'], { word: string; cls: string }> = {
  invalid: { word: 'Fix', cls: 'text-bad' }, missing: { word: 'Empty', cls: 'text-warn' }, warning: { word: 'Look', cls: 'text-fg-2' },
};
/** The settings check lines (one short line each): "Empty: …", "Fix: …", "Look: …". */
function CheckLines({ items, className }: { items?: CheckItem[]; className?: string }) {
  if (!items?.length) return null;
  return (
    <ul className={cx('space-y-1 text-xs leading-snug', className)}>
      {items.map((c) => <li key={c.setting + c.text} className="flex gap-1.5"><Icon name="alert" size={13} className={cx('mt-px shrink-0', LEVEL[c.level].cls)} /><span className="min-w-0"><span className={cx('font-semibold', LEVEL[c.level].cls)}>{LEVEL[c.level].word}:</span> <span className="text-fg-2">{c.text}</span></span></li>)}
    </ul>
  );
}
function Field({ label, help, children, htmlFor, note, extra }: { label: string; help?: string; children: ReactNode; htmlFor?: string; note?: CheckItem[]; extra?: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="flex items-center justify-between gap-2"><label htmlFor={htmlFor} className="block text-sm font-semibold text-fg">{label}</label>{extra}</div>
      {help && <div className="mt-0.5 text-xs text-muted">{help}</div>}
      <div className="mt-1.5">{children}</div>
      <CheckLines items={note} className="mt-1.5" />
    </div>
  );
}
const inputCls = 'min-h-11 w-full min-w-0 rounded-xl border border-line bg-surface px-3 text-[15px] text-fg outline-none transition placeholder:text-faint focus:border-accent focus:ring-4 focus:ring-accent-soft disabled:bg-sunken disabled:text-fg-2';
let uid = 0;
const useId = () => useState(() => `rf${++uid}`)[0];
type Base = { label: string; help?: string; ro: boolean; note?: CheckItem[] };
function Text({ label, help, value, set, ro, max, type = 'text', list, note }: Base & { value: string; set: (x: string) => void; max: number; type?: string; list?: string }) {
  const id = useId();
  return <Field label={label} help={help} htmlFor={id} note={note}><input id={id} type={type} list={list} value={value} maxLength={max} disabled={ro} onChange={(e) => set(e.target.value)} className={inputCls} /></Field>;
}
function Area({ label, help, value, set, ro, max, note, extra }: Base & { value: string; set: (x: string) => void; max: number; extra?: ReactNode }) {
  const id = useId();
  return (
    <Field label={label} help={help} htmlFor={id} note={note} extra={extra}>
      <textarea id={id} value={value} maxLength={max} disabled={ro} onChange={(e) => set(e.target.value)} rows={Math.min(12, Math.max(4, value.split('\n').length + 1))} className={cx(inputCls, 'resize-y py-2.5 leading-relaxed')} />
      <div className="mt-1 text-right text-[11px] text-faint tabular">{value.length.toLocaleString()} / {max.toLocaleString()}</div>
    </Field>
  );
}
function Num({ label, help, value, set, ro, min, max, step, note }: Base & { value: number; set: (x: number) => void; min: number; max: number; step: number }) {
  const id = useId();
  return <Field label={label} help={help} htmlFor={id} note={note}><input id={id} type="number" inputMode="decimal" value={Number.isFinite(value) ? value : ''} min={min} max={max} step={step} disabled={ro} onChange={(e) => set(e.target.value === '' ? NaN : Number(e.target.value))} className={cx(inputCls, 'tabular')} /></Field>;
}
function Select({ label, help, value, options, names, set, ro, note }: Base & { value: string; options: string[]; names?: Record<string, string>; set: (x: string) => void }) {
  const id = useId();
  return (
    <Field label={label} help={help} htmlFor={id} note={note}>
      <select id={id} value={value} disabled={ro} onChange={(e) => set(e.target.value)} className={inputCls}>
        {options.map((o) => <option key={o} value={o}>{names?.[o] ?? o}</option>)}
      </select>
    </Field>
  );
}
function Toggle({ label, help, on, set, ro, note }: Omit<Base, 'ro'> & { ro: boolean; on: boolean; set: (x: boolean) => void }) {
  return (
    <div className="min-w-0">
      <button type="button" role="switch" aria-checked={on} disabled={ro} onClick={() => set(!on)} className="flex min-h-10 w-full items-start gap-3 rounded-xl text-left disabled:cursor-default sm:min-h-0">
        <span aria-hidden="true" className={cx('relative mt-0.5 h-6 w-10 shrink-0 rounded-full transition', on ? 'bg-accent' : 'bg-line-strong', ro && 'opacity-60')}><span className={cx('absolute top-0.5 h-5 w-5 rounded-full bg-surface shadow transition-all', on ? 'left-[18px]' : 'left-0.5')} /></span>
        <span className="min-w-0"><span className="block text-sm font-semibold text-fg">{label}</span>{help && <span className="block text-xs text-muted">{help}</span>}</span>
      </button>
      <CheckLines items={note} className="mt-1.5 pl-[52px]" />
    </div>
  );
}
function ReadOnly({ label, lines }: { label: string; lines: string[] }) {
  if (!lines.length) return null;
  return <div className="rounded-xl bg-sunken px-3.5 py-3"><Label>{label}</Label><ul className="mt-1.5 space-y-1 text-sm text-fg-2">{lines.map((l) => <li key={l} className="break-words">{l}</li>)}</ul></div>;
}
