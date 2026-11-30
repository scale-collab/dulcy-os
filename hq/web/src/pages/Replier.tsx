// AI replier settings for one client: what Echo follows. One clear page (Alex 2026-11-30: "the screen looks a
// little confusing. It's like menus everywhere", and it "should replicate RevReply as close as possible and/or what
// I had before [the Airtable Reply Agent settings]"):
//   1. On / off and who answers.
//   2. Each reply type: Auto-send / Draft for approval / Skip (RevReply style), with the confidence bar.
//   3. Voice: tone, length, who Echo writes as, the company.
//   4. Booking: the booking link and the client's calendar.
//   5. Knowledge: instructions / FAQ and the approved links Echo may share.
//   6. Example replies per type.
//   Advanced (collapsed): default send mode, office hours, follow-ups, copies, the settings check, the change log.
// Every control writes the old Airtable fields Echo already reads (engine/src/hq/replier.ts); each type's choice
// is shown by asking Echo's own functions what they would do. The owner and members (Josh) edit; the calendar
// link stays the owner's. Save sends only what changed; the server checks and logs it.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, CALENDAR_PROVIDERS, type CalendarProvider, type ReplierChange, type ReplierDetail, type ReplierExtras, type ReplierValues, type ReplyCategory } from '../api';
import { BackLink, Button, Card, cx, ErrorBox, go, Icon, Label, PageSkeleton, Pill, timeAgo } from '../ui';
import { NoteList } from './Inbox';
import { replierBack } from '../replierNav';

const HANDOFF: Record<string, string> = { Disabled: 'Dulcy answers (Echo drafts)', 'After First Agent Reply': 'Dulcy answers first, then the client', 'All Replies': 'The client answers all of them' };
const MODE: Record<string, string> = { 'Approval Required': 'Wait for an OK', 'Auto High Confidence': 'Send by itself when Echo is sure', Autopilot: 'Send by itself' };
/** One line per reply type (what the prospect wrote). */
const TYPE_HELP: Record<string, string> = {
  Interested: 'They want to hear more.', 'Info Request': 'They ask a question or for details.', 'Meeting Request': 'They ask for a call or a time.',
  'Cost Objection': 'They push back on price.', 'Process Objection': 'They push back on how it works or the timing.', 'Not Interested': 'They say no. Echo sends one polite courtesy reply.',
  'Out of Office': 'An away message. Echo sends a short "no rush" note.', 'Check Back Later': 'Not now, maybe later.', Referred: 'They point you to someone else.', 'Wrong Person': 'They are not the right contact.',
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
          <Section title="AI replier" help="Whether Echo writes replies for this client, and who answers.">
            <Toggle label={v.enabled ? 'On: Echo writes replies' : 'Off: Echo writes nothing'} on={v.enabled} set={(b) => set('enabled', b)} ro={ro} />
            <Select label="Who answers" help="Who writes back to this client's prospects." value={v.handoff} options={d.options.handoff} names={HANDOFF} set={(s) => set('handoff', s)} ro={ro} />
          </Section>

          <Section title="What Echo does with each reply" help="Auto-send goes out by itself. Draft waits for Josh or Alex. Skip gets no reply.">
            <ul className="divide-y divide-line" data-testid="reply-types">
              {d.options.replyTypes.map((t) => (
                <li key={t} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                  <div className="min-w-0"><div className="text-[15px] font-semibold text-fg">{t}</div><div className="text-xs text-muted">{TYPE_HELP[t] ?? ''}</div></div>
                  <Segmented label={t} value={x.categories[t] ?? 'draft'} set={(c) => setExtra('categories', { ...x.categories, [t]: c })} ro={ro} />
                </li>
              ))}
            </ul>
            <div className="grid gap-3 border-t border-line pt-4 sm:grid-cols-2">
              <Num label="Auto-send only when Echo is this sure (%)" help="Under this, an auto-send reply waits for an OK." value={v.minConfidence} min={0} max={100} step={1} set={(n) => set('minConfidence', n)} ro={ro} note={checks.filter((c) => c.setting === 'Minimum confidence')} />
              <Num label="Most automatic replies per conversation" help="After this, a person answers. 0 = never by itself." value={v.maxAuto} min={0} max={20} step={1} set={(n) => set('maxAuto', n)} ro={ro} note={checks.filter((c) => c.setting === 'Max automatic replies')} />
            </div>
            {autoTypes > 0 && d.mode && d.mode.mode !== 'auto' && <p className="text-xs text-muted">Note: {d.mode.lines.find((l) => /SEAN_AUTO_SEND/.test(l)) ? 'automatic sending is off on the engine, so these wait for an OK for now.' : 'replies send by themselves only once the reply sender is live.'}</p>}
          </Section>

          <Section title="Voice" help="How the replies sound and who they come from.">
            <div className="grid gap-3 sm:grid-cols-2">
              <Select label="Tone" value={v.tone} options={['', ...d.options.tone]} names={{ '': 'Echo\'s usual' }} set={(s) => set('tone', s)} ro={ro} />
              <Select label="Length" value={v.length} options={['', ...d.options.length]} names={{ '': 'Echo\'s usual', 'Very Brief': 'Very brief (1-2 lines)', Brief: 'Brief (under 60 words)', Standard: 'Standard (under 120 words)' }} set={(s) => set('length', s)} ro={ro} />
              <Text label="Writes as: first name" value={v.firstName} max={60} set={(s) => set('firstName', s)} ro={ro} />
              <Text label="Last name (optional)" value={v.lastName} max={60} set={(s) => set('lastName', s)} ro={ro} />
              <Text label="Company name" value={v.companyName} max={120} set={(s) => set('companyName', s)} ro={ro} />
              <Text label="Company website" value={v.companyUrl} max={300} type="url" set={(s) => set('companyUrl', s)} ro={ro} />
            </div>
          </Section>

          <CalendarGroup d={d} v={v} set={(s) => set('calendarLink', s)} ro={ro} note={checks.filter((c) => c.setting === 'Booking link')} />

          <Section title="Knowledge" help="What Echo knows about this client. It follows these over its usual style and never invents facts.">
            <Area label="Instructions and FAQ" help="What they sell, prices Echo may quote, answers to common questions, what never to say." value={v.context} max={10000} set={(s) => set('context', s)} ro={ro} />
            <Assets value={x.assets} set={(a) => setExtra('assets', a)} ro={ro} />
          </Section>

          <Section title="Example replies" help="Optional. Echo starts from these for that reply type and fills them in from the thread.">
            <Examples types={d.options.replyTypes} value={x.templates} set={(t) => setExtra('templates', t)} ro={ro} />
          </Section>

          <details className="group rounded-2xl border border-line bg-surface" data-testid="advanced">
            <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-2 px-5 text-[15px] font-semibold text-fg">Advanced<Icon name="chevronDown" size={16} className="text-muted transition group-open:rotate-180" /></summary>
            <div className="space-y-4 border-t border-line px-5 py-4">
              <Select label="Default for types not set above" help="Only used by reply types an older setting left without a choice." value={v.defaultMode} options={d.options.defaultMode} names={MODE} set={(s) => set('defaultMode', s)} ro={ro} />
              <div>
                <Label>Office hours for automatic replies</Label>
                <p className="mt-0.5 text-xs text-muted">Auto-send waits for these. A reply you approve goes out at once.</p>
                <div className="mt-2 grid gap-3 sm:grid-cols-3">
                  <Text label="Time zone" value={v.timezone} max={60} list="hq-tz" set={(s) => set('timezone', s)} ro={ro} />
                  <Text label="Starts" value={v.officeStart} max={5} type="time" set={(s) => set('officeStart', s)} ro={ro} />
                  <Text label="Ends" value={v.officeEnd} max={5} type="time" set={(s) => set('officeEnd', s)} ro={ro} />
                </div>
                <datalist id="hq-tz">{TZS.map((z) => <option key={z} value={z} />)}</datalist>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  <Toggle label="Skip weekends" on={v.noWeekends} set={(b) => set('noWeekends', b)} ro={ro} />
                  <Toggle label="Skip US holidays" on={v.noHolidays} set={(b) => set('noHolidays', b)} ro={ro} />
                </div>
              </div>
              <Area label="Follow-up instructions" help="Extra rules for follow-up emails only." value={v.followupInstructions} max={4000} set={(s) => set('followupInstructions', s)} ro={ro} />
              {d.summaries && <ReadOnly label="Set in Airtable (read only)" lines={[`Follow-ups: ${d.summaries.plan}`, `Copies: ${d.summaries.copies}`, d.summaries.goal ? `Goal: ${d.summaries.goal}` : '', d.summaries.language && d.summaries.language !== 'English' ? `Language: ${d.summaries.language}` : ''].filter(Boolean)} />}
              {checks.length > 0 && <div><Label>Settings check</Label><CheckLines items={checks} className="mt-1.5" /></div>}
              <History d={d} />
            </div>
          </details>
        </div>
      )}

      {error && <div className="mt-4"><ErrorBox error={error} /></div>}
      {!ro && count > 0 && (
        <div className="vv-shift sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-10 -mx-4 mt-4 bg-bg/90 px-4 py-3 backdrop-blur-md sm:-mx-6 sm:px-6 md:bottom-0 md:mx-0 md:rounded-2xl md:px-0">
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

/** Auto-send / Draft / Skip for one reply type: big tap targets, one tap. */
function Segmented({ label, value, set, ro }: { label: string; value: ReplyCategory; set: (c: ReplyCategory) => void; ro: boolean }) {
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
      ) : <p className="mt-1 text-sm text-muted">No changes from HQ yet.{d.lastUpdated ? ` Last updated in Airtable ${timeAgo(d.lastUpdated)}.` : ''}</p>}
    </div>
  );
}

function CalendarGroup({ d, v, set, ro, note }: { d: ReplierDetail; v: ReplierValues; set: (x: string) => void; ro: boolean; note?: CheckItem[] }) {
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
  const mail = link ? `mailto:${encodeURIComponent(link.email)}?subject=${encodeURIComponent('Connect your calendar')}&body=${encodeURIComponent(`Hi,\n\nConnect your calendar so we can offer your prospects two real times: ${link.url}\n\nIt reads your free times and books only the meetings your prospects agree to; it never changes other events. The link works once and expires ${new Date(link.expiresAt).toLocaleDateString()}.\n\nAlex`)}` : '';
  return (
    <Section title="Booking" help="How prospects book a call: two real times from the client's calendar, else the booking link.">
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
        {!d.invite.ready && d.invite.why === 'Only the owner can ask for a calendar link' && <p className="mt-1 text-xs text-muted">Alex sends the connect link.</p>}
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
      {c && !connected && <p className="text-xs text-muted">Status from Airtable: {c.status}{c.jsonStatus ? ` (${c.jsonStatus})` : ''}.</p>}
    </Section>
  );
}

// ---------- Small form parts ----------
function Section({ title, help, children }: { title: string; help?: string; children: ReactNode }) {
  return (
    <Card className="min-w-0 space-y-4">
      <div><h2 className="text-[17px] font-semibold tracking-tight text-fg">{title}</h2>{help && <p className="mt-0.5 text-sm text-muted">{help}</p>}</div>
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
