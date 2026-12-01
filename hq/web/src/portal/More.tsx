// v3 (2026-11-26): pages under Home (our past calls, Book a call, all tasks) and the Account sheets
// (onboarding answers, documents, access & logins, billing, notifications, getting started, profile).
// Booked meetings and call feedback moved to the Leads tab (Leads.tsx, the "Meetings" chip).
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../api';
import { Button, Card, cx, Empty, ErrorBox, go, Icon, Markdown, Pill, Progress, SectionHeader, Skeleton } from '../ui';
import { BackTo, Done, Field, Files, inputCls, money, niceDate, Page, TextArea, Updated, useLoad, useReadOnly } from './kit';
import type { Bill, Doc, Note, NotifyChannel, NotifyChannels, OnbField, OurMeeting, Session, Task } from './types';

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
    { title: 'Strategy call', sub: 'Strategy, results and anything about your campaigns.', href: session.go.meeting },
    { title: 'Sales training', sub: 'Sales training for you and your team.', href: session.go.training ?? '' },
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
    <Page title="Onboarding answers" sub="The questions from your onboarding form and your answers: what we build your campaigns from. Keep them up to date." state={s} loading="Loading your answers…"
      right={s.d?.ready && !edit && !ro ? <Button icon="pen" onClick={() => { setSaved(false); setEdit(Object.fromEntries(s.d!.fields.map((f) => [f.key, f.value]))); }}>Edit answers</Button> : undefined}>
      {(d) => !d.ready ? <Card><Empty icon="file" title="Your onboarding form is not set up yet" sub="Your Dulcy team will add it. Then your answers show up here and you can update them." /></Card> : (
        <form onSubmit={save} className="space-y-6">
          {saved && <div role="status" className="rounded-xl border border-good/40 bg-good-soft px-4 py-3 text-sm font-medium text-good">Saved. Thank you!</div>}
          {groups.map(([g, fields]) => (
            <Card key={g}>
              <SectionHeader title={g} />
              <QaList editing={!!edit}>
                {fields.map((f) => f.kind === 'files' ? (
                  <div key={f.key} data-qa="">
                    <dt className="text-[13px] leading-snug text-muted">{f.label}</dt>
                    <dd className="mt-1.5 rounded-xl bg-sunken px-3.5 py-2.5 text-[15px]">{f.files?.length ? <Files files={f.files} /> : <span className="italic text-faint">No file yet. Share one in Documents.</span>}</dd>
                  </div>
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
                  // 2026-12-01 (Alex): the question in small muted text, the answer below it in its own block, normal weight.
                  <div key={f.key} data-qa="">
                    <dt className="text-[13px] leading-snug text-muted">{f.label}</dt>
                    <dd className={cx('mt-1.5 whitespace-pre-wrap rounded-xl bg-sunken px-3.5 py-2.5 text-[15px] font-normal leading-relaxed [overflow-wrap:anywhere]', f.value ? 'text-fg' : 'italic text-faint')}>{f.value || 'Not answered yet'}</dd>
                  </div>
                ))}
              </QaList>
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

/** The answers as a definition list (question = dt, answer = dd); a plain stack while editing (form fields). */
function QaList({ editing, children }: { editing: boolean; children: ReactNode }) {
  return editing ? <div className="space-y-4">{children}</div> : <dl className="space-y-6">{children}</dl>;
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
// 2026-11-30 (Alex): the bell shows only the notifications, newest first, plus Dismiss all; the settings open from the gear.
// 2026-12-01 (Alex: "I can't find the X"): every row has a visible Dismiss (X) button and a View button (a tap on the row
// opens it too): an interested lead opens that lead, a meeting the meeting, a campaign its review page. Nothing is
// hover-only, on the phone or on a computer.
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
      className={cx('grid h-11 w-11 shrink-0 place-items-center rounded-xl border transition', settings ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line-strong bg-surface text-fg-2 hover:bg-hover')}>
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
            <Card>
              <SectionHeader title="Where you get each notification" icon="settings" right={<button className="min-h-11 px-2 text-sm font-semibold text-accent-ink hover:underline" onClick={() => setSettings(false)}>Done</button>} />
              <ChannelSettings />
            </Card>
          ) : !d.items.length ? <Card><Empty icon="bell" tone="good" title="You're all caught up" /></Card> : [...d.items].sort((a, b) => b.date.localeCompare(a.date)).map((n) => (
            <Card key={n.key} className="p-0" >
              <div className="flex items-start gap-3 p-4">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent-ink"><Icon name={NOTE_ICON[n.kind] ?? 'bell'} size={18} /></span>
                {/* The text is a button too when there is something to open (a tap on the row opens it). */}
                {n.open ? (
                  <button type="button" onClick={() => go(n.open!.path)} className="min-w-0 flex-1 rounded-lg text-left outline-none focus-visible:ring-4 focus-visible:ring-accent-soft" aria-label={`${n.open.label}: ${n.title}`}>
                    <NoteText n={n} />
                  </button>
                ) : <div className="min-w-0 flex-1"><NoteText n={n} /></div>}
                {!ro && (
                  <button onClick={() => void dismissOne(n.key)} disabled={!!busy} aria-label={`Dismiss: ${n.title}`} title="Dismiss"
                    className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-line-strong bg-surface text-fg-2 transition hover:border-bad-line hover:bg-bad-soft hover:text-bad disabled:opacity-50">
                    <Icon name="x" size={18} strokeWidth={2.2} />
                  </button>
                )}
              </div>
              {n.open && (
                <div className="flex justify-end border-t border-line px-4 py-2.5">
                  <Button tone="accent" icon="external" onClick={() => go(n.open!.path)}>{n.open.label}</Button>
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
    </Page>
  );
}
function NoteText({ n }: { n: Note }) {
  return (
    <>
      <div className="font-semibold text-fg [overflow-wrap:anywhere]">{n.title}</div>
      {n.message && <div className="mt-0.5 whitespace-pre-wrap text-[15px] text-fg-2">{n.message}</div>}
      <div className="mt-1 text-xs text-muted">{niceDate(n.date)}</div>
    </>
  );
}

/**
 * Where each notification goes (Alex 2026-12-01): per login, per type: Text, Email, Slack, and the portal always.
 * Text goes to this login's own mobile number (asked for once any type has Text on), when texting is set up on the
 * server ("Text not set up yet" otherwise); Email goes to this login's own address; Slack is the team's shared channel.
 */
export function ChannelSettings() {
  const [d, setD] = useState<NotifyChannels | null>(null);
  const [error, setError] = useState(''); const [busy, setBusy] = useState('');
  const [mobile, setMobile] = useState(''); const [mobileMsg, setMobileMsg] = useState('');
  const load = () => { setError(''); api<NotifyChannels>('/portal/notify-prefs').then((x) => { setD(x); setMobile(x.mobile ?? ''); }).catch((e) => setError((e as Error).message)); };
  useEffect(load, []);
  const saveMobile = async (e: FormEvent) => {
    e.preventDefault();
    if (!d?.canChange || busy) return;
    setBusy('mobile'); setError(''); setMobileMsg('');
    try { const x = await api<NotifyChannels>('/portal/notify-prefs', { body: { mobile: mobile.trim() } }); setD(x); setMobile(x.mobile ?? ''); setMobileMsg(x.mobile ? 'Saved.' : 'Removed.'); }
    catch (er) { setError((er as Error).message); }
    finally { setBusy(''); }
  };
  const flip = async (type: string, ch: NotifyChannel, on: boolean) => {
    if (!d?.canChange || busy) return;
    const id = `${type}:${ch}`;
    setBusy(id); setError('');
    setD({ ...d, types: d.types.map((t) => (t.key === type ? { ...t, channels: { ...t.channels, [ch]: on } } : t)) });
    try { setD(await api<NotifyChannels>('/portal/notify-prefs', { body: { prefs: { [type]: { [ch]: on } } } })); }
    catch (e) { setError((e as Error).message); load(); }
    finally { setBusy(''); }
  };
  if (error && !d) return <ErrorBox error={error} retry={load} />;
  if (!d) return <Skeleton className="h-64 w-full" />;
  const cols = d.channels;
  const smsCol = cols.find((c) => c.key === 'sms');
  const textOn = !!smsCol?.available && d.types.some((t) => t.channels.sms);
  return (
    <div>
      {error && <div className="mb-3"><ErrorBox error={error} /></div>}
      <table className="w-full table-fixed border-collapse text-left">
        <caption className="sr-only">For each notification, where you get it</caption>
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className="pb-2 text-xs font-medium text-muted">Notification</th>
            {cols.map((c) => (
              <th key={c.key} scope="col" className="w-14 pb-2 text-center align-bottom text-xs font-semibold text-fg-2 sm:w-20">
                {c.label}{!c.available && <span className="block text-[10px] font-medium leading-tight text-faint">{c.note || 'Not available'}</span>}
              </th>
            ))}
            <th scope="col" className="w-14 pb-2 text-center align-bottom text-xs font-semibold text-fg-2 sm:w-20">Portal<span className="block text-[10px] font-medium leading-tight text-faint">Always</span></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {d.types.map((t) => (
            <tr key={t.key}>
              <th scope="row" className="py-3 pr-2 align-middle font-normal">
                <div className="text-[15px] font-medium text-fg">{t.label}</div>
                <div className="hidden text-sm text-muted sm:block">{t.sub}</div>
              </th>
              {cols.map((c) => {
                const on = !!t.channels[c.key] && c.available;
                const off = !c.available || !d.canChange;
                return (
                  <td key={c.key} className="py-2 text-center align-middle">
                    <button type="button" role="checkbox" aria-checked={on} disabled={off || busy === `${t.key}:${c.key}`} onClick={() => void flip(t.key, c.key, !on)}
                      aria-label={`${t.label} by ${c.label}${c.available ? '' : ` (${(c.note || 'not available').toLowerCase()})`}`}
                      className={cx('mx-auto grid h-11 w-11 place-items-center rounded-xl border-2 transition disabled:cursor-not-allowed', on ? 'border-accent bg-accent text-accent-fg' : 'border-line-strong bg-surface text-transparent hover:bg-hover', !c.available && 'border-dashed opacity-45')}>
                      <Icon name="check" size={18} strokeWidth={2.6} />
                    </button>
                  </td>
                );
              })}
              <td className="py-2 text-center align-middle"><span className="mx-auto grid h-11 w-11 place-items-center rounded-xl bg-sunken text-muted" aria-label={`${t.label} in the portal: always`} role="img"><Icon name="check" size={18} /></span></td>
            </tr>
          ))}
        </tbody>
      </table>
      {textOn && (
        <form onSubmit={(e) => void saveMobile(e)} className="mt-4 rounded-xl border border-line p-3">
          <Field label="Mobile number">
            <div className="flex gap-2">
              <input className={inputCls} type="tel" inputMode="tel" autoComplete="tel" placeholder="(555) 123-4567" maxLength={30} value={mobile} disabled={!d.canChange || busy === 'mobile'}
                onChange={(e) => { setMobile(e.target.value); setMobileMsg(''); }} aria-describedby="mobile-help" />
              <Button type="submit" tone="accent" disabled={!d.canChange || busy === 'mobile' || mobile.trim() === (d.mobile ?? '')}>Save</Button>
            </div>
          </Field>
          <p id="mobile-help" className="mt-1.5 text-xs text-muted">
            {d.mobile ? `Texts go to ${d.mobile}.` : 'Add your US mobile number to get texts. No number, no texts.'} Reply STOP to any text to stop them.
            {mobileMsg && <span className="ml-1 font-medium text-fg-2">{mobileMsg}</span>}
          </p>
        </form>
      )}
      <ul className="mt-3 space-y-1 text-xs text-muted">
        <li>Email goes to {d.email}{cols.find((c) => c.key === 'email')?.available ? '' : ' (not available yet)'}.</li>
        <li>Slack posts go to your team's shared channel with us: they are on when anyone on your team keeps them on.</li>
        <li>{smsCol?.available ? 'Texts go only to your own mobile number, once per notification.' : 'Text not set up yet.'} Everything always shows here in the portal.</li>
      </ul>
    </div>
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
