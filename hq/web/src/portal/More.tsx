// v3 (2026-11-26): pages under Home (our past calls, Book a call, all tasks) and the Account sheets
// (onboarding answers, documents, access & logins, billing, notifications, getting started, profile).
// Booked meetings and call feedback moved to the Leads tab (Leads.tsx, the "Meetings" chip).
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../api';
import { Button, Card, cx, Empty, ErrorBox, go, Icon, Markdown, Pill, Progress, SectionHeader, Skeleton } from '../ui';
import { BackTo, Done, Field, Files, inputCls, money, niceDate, Page, TextArea, Updated, useLoad, useReadOnly } from './kit';
import type { Bill, Doc, Note, OnbField, OurMeeting, Session, Task } from './types';
import { NotifyPrefsList } from '../notifyPrefs';

/* ---------- Under Home: our calls with you, booking, all tasks ---------- */
export function OurMeetings() {
  const s = useLoad<{ upcoming: OurMeeting[]; past: OurMeeting[]; readAt: string }>('/portal/our-meetings');
  return (
    <>
    <BackTo tab="home" />
    <Page title="Calls with Dulcy" sub="Our calls with you: summaries and recordings." right={<Button icon="calendar" onClick={() => go('schedule')}>Book a call</Button>} state={s} loading="Loading your calls…">
      {(d) => (
        <div className="space-y-6">
          {d.upcoming.length > 0 && <section><SectionHeader title="Coming up" icon="calendar" /><div className="space-y-3">{d.upcoming.map((m) => <MeetingCard key={m.key} m={m} />)}</div></section>}
          <section>
            <SectionHeader title={`Past meetings · ${d.past.length}`} icon="history" />
            {!d.past.length ? <Card><Empty icon="calendar" title="No meeting notes yet" sub="After each call with us, the summary shows up here." /></Card> : <div className="space-y-3">{d.past.map((m) => <MeetingCard key={m.key} m={m} />)}</div>}
          </section>
          <Updated at={d.readAt} />
        </div>
      )}
    </Page>
    </>
  );
}
function MeetingCard({ m }: { m: OurMeeting }) {
  const [open, setOpen] = useState(false);
  return (
    <Card>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0"><div className="font-semibold text-fg">{m.title}</div><div className="text-sm text-muted">{niceDate(m.day, { weekday: true }) || 'Date not set'}</div></div>
        {m.recording && <a href={m.recording} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-xl border border-line px-3 text-sm font-medium text-fg-2 hover:bg-hover"><Icon name="film" size={15} />Recording</a>}
      </div>
      {m.summary && (
        <div className="mt-3">
          <div className={cx('text-[15px]', !open && 'line-clamp-3')}><Markdown text={m.summary} /></div>
          {m.summary.length > 200 && <button onClick={() => setOpen(!open)} className="mt-1 min-h-10 text-sm font-semibold text-accent-ink">{open ? 'Show less' : 'Read the summary'}</button>}
        </div>
      )}
    </Card>
  );
}

/** Round 2: the two kinds of call clients book with Alex (Talk with Alexander, Sales training), each its own page. */
export function Schedule({ session }: { session: Session }) {
  const links = [
    { title: 'Call with Alexander', sub: 'Strategy, results and anything about your campaigns.', href: session.go.meeting },
    { title: 'Sales training', sub: 'Sales training with Alexander for you and your team.', href: session.go.training ?? '' },
  ].filter((x) => x.href);
  return (
    <div>
      <BackTo tab="home" />
      <h1 className="mb-1 text-[26px] font-bold leading-tight tracking-tight text-fg sm:text-[28px]">Book a call with us</h1>
      <p className="mb-6 text-[15px] text-muted">Pick a time that suits you. The booking page opens in a new tab.</p>
      {!links.length ? <Card className="max-w-xl"><Empty icon="calendar" title="Booking page coming soon" sub="For now, reply to any email from your Dulcy team and we will find a time." /></Card> : (
        <div className="grid max-w-3xl gap-3 sm:grid-cols-2">
          {links.map((x) => (
            <Card key={x.title} className="flex flex-col">
              <div className="font-semibold text-fg">{x.title}</div>
              <p className="mt-1 flex-1 text-sm text-muted">{x.sub}</p>
              <a href={x.href} target="_blank" rel="noopener noreferrer" className="mt-4 inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-accent px-4 font-semibold text-accent-fg shadow-card hover:bg-accent-hover"><Icon name="calendar" size={17} />Book<Icon name="external" size={14} /></a>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------- Tasks & onboarding ---------- */
export function Tasks({ onChange }: { onChange?: () => void }) {
  const s = useLoad<{ tasks: Task[]; readAt: string }>('/portal/tasks');
  const ro = useReadOnly();
  const [busy, setBusy] = useState(''); const [error, setError] = useState('');
  const done = async (t: Task) => {
    setBusy(t.key); setError('');
    try { await api(`/portal/task/${t.key}/done`, { body: {} }); s.setD((d) => d && { ...d, tasks: d.tasks.map((x) => (x.key === t.key ? { ...x, stage: 'done' as const } : x)) }); onChange?.(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  return (
    <>
    <BackTo tab="home" />
    <Page title="Tasks for you" sub="What we need from you. When you finish one, mark it done here." state={s} loading="Loading your tasks…">
      {(d) => {
        const open = d.tasks.filter((t) => t.stage !== 'done'); const closed = d.tasks.filter((t) => t.stage === 'done');
        return (
          <div className="space-y-6">
            {error && <ErrorBox error={error} />}
            {!open.length ? <Card><Empty icon="check" tone="good" title="Nothing needed from you" sub="New requests from your Dulcy team show up here." /></Card> : (
              <div className="space-y-3">
                {open.map((t) => (
                  <Card key={t.key}>
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2"><span className="text-[17px] font-semibold text-fg">{t.name}</span>{t.stage === 'blocked' && <Pill tone="warn">Blocked</Pill>}</div>
                        {t.details && <div className="mt-1 text-[15px]"><Markdown text={t.details} /></div>}
                        <Files files={t.files} />
                      </div>
                      <Button tone="accent" icon="check" disabled={busy === t.key || ro} onClick={() => done(t)} className="w-full sm:w-auto">{busy === t.key ? 'Saving…' : 'Mark done'}</Button>
                    </div>
                  </Card>
                ))}
              </div>
            )}
            {closed.length > 0 && (
              <details className="group">
                <summary className="min-h-11 cursor-pointer list-none text-sm font-semibold text-muted"><Icon name="chevronRight" size={15} className="mr-1 inline transition group-open:rotate-90" />Done · {closed.length}</summary>
                <Card className="mt-2 divide-y divide-line p-0">{closed.map((t) => <div key={t.key} className="flex items-center gap-3 px-4 py-3 text-fg-2 sm:px-5"><Icon name="check" size={16} className="text-good" /><span className="min-w-0 flex-1 truncate line-through decoration-faint">{t.name}</span></div>)}</Card>
              </details>
            )}
            <Updated at={d.readAt} />
          </div>
        );
      }}
    </Page>
    </>
  );
}

export function Onboarding() {
  const s = useLoad<{ ready: boolean; fields: OnbField[] }>('/portal/onboarding');
  const ro = useReadOnly();
  const [edit, setEdit] = useState<Record<string, string> | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [saved, setSaved] = useState(false);
  const groups = useMemo(() => { const m = new Map<string, OnbField[]>(); for (const f of s.d?.fields ?? []) m.set(f.group, [...(m.get(f.group) ?? []), f]); return [...m.entries()]; }, [s.d]);
  const save = async (e: FormEvent) => {
    e.preventDefault(); if (!edit || !s.d) return;
    const values = Object.fromEntries(Object.entries(edit).filter(([k, v]) => { const f = s.d!.fields.find((x) => x.key === k); return !!f && f.kind !== 'files' && f.value !== v; }));
    setBusy(true); setError('');
    try { await api('/portal/onboarding', { body: { values } }); s.setD({ ...s.d, fields: s.d.fields.map((f) => ({ ...f, value: edit[f.key] ?? f.value })) }); setEdit(null); setSaved(true); }
    catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  return (
    <Page title="Onboarding answers" sub="Your company, offer and ideal clients: what we build your campaigns from. Keep it up to date." state={s} loading="Loading your answers…"
      right={s.d?.ready && !edit && !ro ? <Button icon="pen" onClick={() => { setSaved(false); setEdit(Object.fromEntries(s.d!.fields.map((f) => [f.key, f.value]))); }}>Edit answers</Button> : undefined}>
      {(d) => !d.ready ? <Card><Empty icon="file" title="Your onboarding form is not set up yet" sub="Your Dulcy team will add it. Then your answers show up here and you can update them." /></Card> : (
        <form onSubmit={save} className="space-y-6">
          {saved && <div role="status" className="rounded-xl border border-good/40 bg-good-soft px-4 py-3 text-sm font-medium text-good">Saved. Thank you!</div>}
          {groups.map(([g, fields]) => (
            <Card key={g}>
              <SectionHeader title={g} />
              <div className="space-y-4">
                {fields.map((f) => f.kind === 'files' ? (
                  <div key={f.key}><div className="text-sm font-medium text-muted">{f.label}</div>{f.files?.length ? <Files files={f.files} /> : <div className="mt-0.5 text-[15px] text-faint">No file yet. Share one in Documents.</div>}</div>
                ) : edit && f.kind === 'multi' ? (
                  <Multi key={f.key} f={f} value={edit[f.key] ?? ''} onChange={(v) => setEdit({ ...edit, [f.key]: v })} />
                ) : edit ? (
                  <Field key={f.key} label={f.label}>
                    {f.kind === 'long' ? <TextArea value={edit[f.key] ?? ''} onChange={(v) => setEdit({ ...edit, [f.key]: v })} />
                      : f.kind === 'select' ? (
                        <select className={inputCls} value={edit[f.key] ?? ''} onChange={(e) => setEdit({ ...edit, [f.key]: e.target.value })}>
                          <option value="">Not set</option>{f.choices.map((c) => <option key={c} value={c}>{c}</option>)}
                        </select>
                      ) : <input className={inputCls} type={f.kind === 'url' ? 'url' : f.kind === 'email' ? 'email' : 'text'} value={edit[f.key] ?? ''} onChange={(e) => setEdit({ ...edit, [f.key]: e.target.value })} />}
                  </Field>
                ) : (
                  <div key={f.key}><div className="text-sm font-medium text-muted">{f.label}</div><div className={cx('mt-0.5 whitespace-pre-wrap text-[15px] [overflow-wrap:anywhere]', f.value ? 'text-fg' : 'text-faint')}>{f.value || 'Not answered yet'}</div></div>
                ))}
              </div>
            </Card>
          ))}
          {edit && (
            <div className="sticky bottom-3 z-10 flex flex-col gap-2 rounded-2xl border border-line bg-surface/95 p-3 shadow-pop backdrop-blur sm:flex-row sm:justify-end">
              {error && <div className="flex-1"><ErrorBox error={error} /></div>}
              <Button onClick={() => setEdit(null)}>Cancel</Button>
              <Button type="submit" tone="accent" disabled={busy}>{busy ? 'Saving…' : 'Save answers'}</Button>
            </div>
          )}
        </form>
      )}
    </Page>
  );
}

/** Several choices (an Airtable multiple select), sent as "a, b". */
function Multi({ f, value, onChange }: { f: OnbField; value: string; onChange: (v: string) => void }) {
  const picked = value.split(/\s*,\s*/).filter(Boolean);
  const flip = (c: string) => onChange((picked.includes(c) ? picked.filter((x) => x !== c) : [...picked, c]).join(', '));
  return (
    <fieldset>
      <legend className="text-sm font-medium text-fg-2">{f.label}</legend>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {f.choices.map((c) => (
          <button type="button" key={c} role="checkbox" aria-checked={picked.includes(c)} onClick={() => flip(c)}
            className={cx('min-h-9 rounded-full border px-3 text-sm transition', picked.includes(c) ? 'border-accent bg-accent-soft font-semibold text-accent-ink' : 'border-line-strong bg-surface text-fg-2 hover:bg-hover')}>{c}</button>
        ))}
      </div>
    </fieldset>
  );
}

export function Pathway() {
  const s = useLoad<{ steps: { step: string; done: boolean }[]; done: number; next?: string }>('/portal/pathway');
  return (
    <Page title="Getting started" sub="The road from signing up to your first meetings." state={s}>
      {(d) => (
        <Card className="max-w-2xl">
          {d.next && <p className="mb-3 text-[15px] text-fg-2">Next: <span className="font-semibold text-fg">{d.next}</span></p>}
          <Progress done={d.done} total={d.steps.length} />
          <ol className="mt-5 space-y-1">
            {d.steps.map((x, i) => (
              <li key={x.step} className="flex items-center gap-3 rounded-xl px-2 py-2.5">
                <span className={cx('grid h-8 w-8 shrink-0 place-items-center rounded-full text-sm font-bold', x.done ? 'bg-accent text-accent-fg' : 'border border-line-strong text-muted')}>{x.done ? <Icon name="check" size={16} strokeWidth={2.6} /> : i + 1}</span>
                <span className={cx('text-[15px]', x.done ? 'font-medium text-fg' : 'text-fg-2')}>{x.step}</span>
              </li>
            ))}
          </ol>
        </Card>
      )}
    </Page>
  );
}

/* ---------- Docs & access ---------- */
interface Upload { key: string; name: string; kind: string; size: number; by: string; created: string }
const UPLOAD_TYPES = '.pdf,.docx,.xlsx,.csv,.txt,.md,.png,.jpg,.jpeg,.webp,.gif';
/** Files the client shares with Dulcy (kept by Dulcy; the team and its agents use them). */
function Uploads() {
  const [docs, setDocs] = useState<Upload[] | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const load = () => api<{ docs: Upload[] }>('/portal/files').then((x) => setDocs(x.docs)).catch(() => setDocs([]));
  useEffect(() => { void load(); }, []);
  const send = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true); setError('');
    try {
      for (const f of Array.from(files).slice(0, 10)) {
        const res = await fetch(`/hq/api/portal/files?name=${encodeURIComponent(f.name)}`, { method: 'POST', credentials: 'same-origin', body: f, headers: { 'content-type': 'application/octet-stream' } });
        if (!res.ok) { let m = `Upload failed (${res.status})`; try { m = (await res.json()).error ?? m; } catch { /* not JSON */ } throw new Error(m); }
      }
      await load();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Card>
      <SectionHeader title="Share a file with us" icon="paperclip" />
      <p className="text-sm text-muted">PDF, Word, Excel, CSV, text or images, up to 20 MB each. We keep everything you share.</p>
      <label className={cx('mt-3 flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-line-strong px-4 text-sm font-semibold text-fg hover:bg-hover', busy && 'pointer-events-none opacity-60')}>
        <Icon name="paperclip" size={16} />{busy ? 'Uploading…' : 'Choose files'}
        <input type="file" multiple accept={UPLOAD_TYPES} className="sr-only" disabled={busy} onChange={(e) => { void send(e.target.files); e.target.value = ''; }} />
      </label>
      {error && <div className="mt-3"><ErrorBox error={error} /></div>}
      {docs === null && <div aria-hidden="true" className="mt-3 space-y-2"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-1/2" /></div>}
      {docs && docs.length > 0 && (
        <ul className="mt-3 divide-y divide-line">
          {docs.map((x) => (
            <li key={x.key} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2 text-sm">
              <a className="min-w-0 font-medium text-accent-ink [overflow-wrap:anywhere] hover:underline" href={`/hq/api/portal/file/${x.key}`}>{x.name}</a>
              <span className="text-xs text-muted">{x.by} · {niceDate(x.created)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function Documents() {
  const s = useLoad<{ documents: Doc[]; readAt: string }>('/portal/documents');
  const ro = useReadOnly();
  const [who, setWho] = useState<'all' | 'dulcy' | 'you'>('all');
  return (
    <Page title="Documents" sub="Scripts, decks, case studies and everything else we share with each other." state={s}>
      {(d) => {
        const rows = d.documents.filter((x) => who === 'all' || x.by === who);
        return (
          <div className="space-y-4">
            <div role="radiogroup" aria-label="Shared by" className="inline-flex gap-1 rounded-xl border border-line bg-sunken p-1">
              {([['all', 'All'], ['dulcy', 'From Dulcy'], ['you', 'From you']] as const).map(([k, l]) => <button key={k} role="radio" aria-checked={who === k} onClick={() => setWho(k)} className={cx('min-h-10 rounded-lg px-3 text-sm font-medium', who === k ? 'bg-surface text-fg shadow-card' : 'text-muted')}>{l}</button>)}
            </div>
            {!rows.length ? <Card><Empty icon="folder" title="No documents here yet" sub="Anything we share with you shows up here." /></Card> : (
              <div className="grid gap-3 md:grid-cols-2">
                {rows.map((x) => (
                  <Card key={x.key} className="flex flex-col">
                    <div className="flex items-start gap-3">
                      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-sunken text-muted"><Icon name="file" size={18} /></span>
                      <div className="min-w-0 flex-1"><div className="font-semibold text-fg [overflow-wrap:anywhere]">{x.title}</div><div className="text-xs text-muted">{x.by === 'you' ? 'From you' : 'From Dulcy'}{x.updated && ` · ${niceDate(x.updated)}`}</div></div>
                    </div>
                    {x.details && <div className="mt-2 text-sm"><Markdown text={x.details} small /></div>}
                    <Files files={x.files} />
                  </Card>
                ))}
              </div>
            )}
            {!ro && <Uploads />}
            <Updated at={d.readAt} />
          </div>
        );
      }}
    </Page>
  );
}

export function Access() {
  const s = useLoad<{ blocks: { label: string; text: string }[] }>('/portal/access');
  const [shown, setShown] = useState(false);
  return (
    <Page title="Access & logins" sub="The sending accounts, domains and tool logins we keep for you. Only people with your portal login can see this." state={s}>
      {(d) => !d.blocks.length ? <Card><Empty icon="key" title="No logins stored yet" sub="When we create sending accounts for you, their logins show up here." /></Card> : (
        <div className="space-y-4">
          {!shown ? (
            <Card className="flex flex-col items-center py-10 text-center">
              <span className="grid h-14 w-14 place-items-center rounded-2xl bg-sunken text-muted"><Icon name="lock" size={26} /></span>
              <div className="mt-4 font-semibold text-fg">Logins are hidden</div>
              <div className="mt-1 max-w-sm text-sm text-muted">Make sure no one is looking at your screen.</div>
              <Button tone="accent" icon="key" className="mt-5" onClick={() => setShown(true)}>Show logins</Button>
            </Card>
          ) : d.blocks.map((b, i) => (
            <Card key={i}>
              {b.label && <SectionHeader title={b.label} icon="key" />}
              <div className="select-text text-[15px]"><Markdown text={b.text} /></div>
            </Card>
          ))}
          {shown && <Button icon="lock" onClick={() => setShown(false)}>Hide logins</Button>}
        </div>
      )}
    </Page>
  );
}

/* ---------- Billing ---------- */
/**
 * Round 2 (Alex: "a little staple of proof of payment"): every invoice has "View receipt": it opens Xero's online copy
 * when the invoice has one (Client Invoices → Xero Invoice ID), else it is greyed out with "not available".
 */
function Receipt({ b }: { b: Bill }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  if (b.view !== 'invoice') return <span className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-line px-2.5 text-xs font-medium text-faint" title="Not available for this invoice yet"><Icon name="file" size={13} />Receipt not available</span>;
  const open = async () => {
    // A tab opened now (before the answer), so the browser does not block it.
    const w = window.open('', '_blank');
    setBusy(true); setError('');
    try { const r = await api<{ url: string }>(`/portal/invoice/${b.key}`); if (w) { w.opener = null; w.location.href = r.url; } else window.location.href = r.url; }
    catch (e) { w?.close(); setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <span className="inline-flex flex-col items-end gap-1">
      <button onClick={open} disabled={busy} className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-line-strong bg-surface px-2.5 text-xs font-semibold text-accent-ink hover:bg-hover disabled:opacity-50"><Icon name="file" size={13} />{busy ? 'Opening…' : 'View receipt'}</button>
      {error && <span role="alert" className="max-w-[14rem] text-right text-xs text-bad">{error}</span>}
    </span>
  );
}
export function Billing() {
  const s = useLoad<{ items: Bill[]; readAt: string }>('/portal/billing');
  return (
    <Page title="Billing" sub="Your invoices and payments." state={s} loading="Loading your invoices…">
      {(d) => !d.items.length ? <Card><Empty icon="dollar" title="No invoices yet" /></Card> : (
        <>
          <Card className="divide-y divide-line p-0">
            {d.items.map((b) => (
              <div key={b.key} className="flex items-center gap-3 px-4 py-3 sm:px-5">
                <span className={cx('grid h-10 w-10 shrink-0 place-items-center rounded-xl', b.state === 'Paid' ? 'bg-good-soft text-good' : b.state === 'Cancelled' ? 'bg-sunken text-muted' : 'bg-warn-soft text-warn')}><Icon name={b.state === 'Paid' ? 'check' : 'dollar'} size={18} /></span>
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-fg">{b.number || 'Invoice'}</div>
                  <div className="text-sm text-muted">{niceDate(b.day)}{b.from && b.to ? ` · for ${niceDate(b.from)} to ${niceDate(b.to)}` : ''}</div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1 text-right"><div className="tabular font-semibold text-fg">{money(b.amount, b.currency)}</div><Pill tone={b.state === 'Paid' ? 'good' : b.state === 'Cancelled' ? 'plain' : 'warn'}>{b.state}</Pill><Receipt b={b} /></div>
              </div>
            ))}
          </Card>
          <p className="mt-3 text-sm text-muted">Questions about an invoice? Reply to any email from your Dulcy team.</p>
          <Updated at={d.readAt} />
        </>
      )}
    </Page>
  );
}

/* ---------- Notifications ---------- */
// 2026-11-30 (Alex): the bell shows only the notifications, newest first; each has its own X, plus Dismiss all; the
// settings ("what we tell you about") open from the gear left of Dismiss all, in a small view of their own.
export function Notifications({ onChange }: { onChange: () => void }) {
  const s = useLoad<{ items: Note[]; readAt: string }>('/portal/notifications');
  const ro = useReadOnly();
  const [busy, setBusy] = useState(''); const [error, setError] = useState('');
  const [settings, setSettings] = useState(false);
  const dismissAll = async () => {
    setBusy('all'); setError('');
    try { await api('/portal/notifications/dismiss', { body: {} }); s.setD((d) => d && { ...d, items: [] }); onChange(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const dismissOne = async (key: string) => {
    setBusy(key); setError('');
    try { await api(`/portal/notification/${encodeURIComponent(key)}/dismiss`, { body: {} }); s.setD((d) => d && { ...d, items: d.items.filter((x) => x.key !== key) }); onChange(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  const gear = (
    <button onClick={() => setSettings((v) => !v)} aria-pressed={settings} aria-label="Notification settings" title="Notification settings"
      className={cx('grid h-10 w-10 shrink-0 place-items-center rounded-xl border transition', settings ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line-strong bg-surface text-fg-2 hover:bg-hover')}>
      <Icon name="settings" size={18} />
    </button>
  );
  return (
    <Page title="Notifications" state={s} loading="Loading your notifications…"
      right={<div className="flex items-center gap-2">{gear}{!settings && s.d?.items.length ? <Button icon="check" disabled={!!busy || ro} onClick={dismissAll}>{busy === 'all' ? 'Clearing…' : 'Dismiss all'}</Button> : null}</div>}>
      {(d) => (
        <div className="space-y-3">
          {error && <ErrorBox error={error} />}
          {settings ? (
            // Notification settings (Alex 2026-11-30): per client, all on by default; a type switched off leaves this list and Slack.
            <Card>
              <SectionHeader title="What we tell you about" icon="settings" right={<button className="min-h-10 px-2 text-sm text-muted hover:text-fg" onClick={() => setSettings(false)}>Done</button>} />
              <NotifyPrefsList path="/portal/notify-prefs" onSaved={() => { s.load(); onChange(); }} />
            </Card>
          ) : !d.items.length ? <Card><Empty icon="bell" tone="good" title="You're all caught up" /></Card> : [...d.items].sort((a, b) => b.date.localeCompare(a.date)).map((n) => (
            <Card key={n.key} className="flex items-start gap-3">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent-ink"><Icon name={NOTE_ICON[n.kind] ?? 'bell'} size={18} /></span>
              <div className="min-w-0 flex-1"><div className="font-semibold text-fg">{n.title}</div>{n.message && <div className="mt-0.5 whitespace-pre-wrap text-[15px] text-fg-2">{n.message}</div>}<div className="mt-1 text-xs text-muted">{niceDate(n.date)}</div></div>
              {!ro && (
                <button onClick={() => void dismissOne(n.key)} disabled={!!busy} aria-label={`Dismiss: ${n.title}`} title="Dismiss"
                  className="-mr-1 -mt-1 grid h-10 w-10 shrink-0 place-items-center rounded-lg text-muted hover:bg-hover hover:text-fg disabled:opacity-50"><Icon name="x" size={16} /></button>
              )}
            </Card>
          ))}
        </div>
      )}
    </Page>
  );
}
const NOTE_ICON: Record<string, string> = { Task: 'list', Lead: 'reply', Campaign: 'megaphone', 'Booked Meeting': 'calendar', Document: 'file', 'Call Feedback': 'star', System: 'bell' };

/* ---------- Account ---------- */
export function Profile({ session, onRenamed }: { session: Session; onRenamed: (name: string) => void }) {
  const [name, setName] = useState(session.user.name);
  const [pw, setPw] = useState({ current: '', password: '', password2: '' });
  const [msg, setMsg] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState('');
  const run = async (what: 'name' | 'password', body: Record<string, string>) => {
    setBusy(what); setError(''); setMsg('');
    try { await api('/portal/account', { body }); if (what === 'name') onRenamed(name.trim()); else setPw({ current: '', password: '', password2: '' }); setMsg(what === 'name' ? 'Name saved.' : 'Password changed. Other devices are signed out.'); }
    catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };
  return (
    <div className="max-w-xl">
      <h1 className="mb-1 text-[26px] font-bold leading-tight tracking-tight text-fg sm:text-[28px]">Profile & password</h1>
      <p className="mb-6 text-[15px] text-muted">{session.user.email} · {session.client.name}</p>
      {msg && <Done title={msg} />}
      {error && <div className="mb-4"><ErrorBox error={error} /></div>}
      <Card className="mb-4">
        <SectionHeader title="Your name" icon="users" />
        <form onSubmit={(e) => { e.preventDefault(); run('name', { name }); }} className="space-y-3">
          <Field label="Name"><input className={inputCls} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoComplete="name" /></Field>
          <Button type="submit" disabled={busy === 'name' || !name.trim() || name.trim() === session.user.name}>Save name</Button>
        </form>
      </Card>
      <Card>
        <SectionHeader title="Password" icon="lock" />
        <form onSubmit={(e) => { e.preventDefault(); run('password', pw); }} className="space-y-3">
          <Field label="Current password" hint="Leave empty if you sign in with Google and never set one."><input className={inputCls} type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} /></Field>
          <Field label="New password" hint="At least 12 characters."><input className={inputCls} type="password" autoComplete="new-password" value={pw.password} onChange={(e) => setPw({ ...pw, password: e.target.value })} /></Field>
          <Field label="New password again"><input className={inputCls} type="password" autoComplete="new-password" value={pw.password2} onChange={(e) => setPw({ ...pw, password2: e.target.value })} /></Field>
          <Button type="submit" disabled={busy === 'password' || pw.password.length < 12 || pw.password !== pw.password2}>Change password</Button>
        </form>
      </Card>
    </div>
  );
}
