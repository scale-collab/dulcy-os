// Instagram Story sequences on a main video (Alex 2026-12-06: 6 a week, 3 per main video, 5 frames, Sunday
// off). "Approve & post everywhere" makes them; this shows each day's sequence with its frames (copy, time,
// the Frame.io photo, the sticker and the CTA) and the buttons: Approve, Needs changes (with a note),
// Write again, Posted. Alex posts stories from his phone. The engine does the work (contentStories.ts).
// Everything is escaped text; photo links are https only.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
import { Button, Card, ErrorBox, ExtLink, Pill } from '../../ui';
import { copyText, day, Head } from './shared';

interface Frame { id: string; number: number; role: string; copy: string; photo: string; image?: string; interactive: string; cta: string; at: string; status: string }
interface Seq { id: string; name: string; date: string; status: string; framework: string; approved: boolean; notes: string; error: string; asset?: string; frames: Frame[] }

// The weekday matters here (which day to post it), so "Monday 12/7" (RULES 2026-11-28: dates as 12/7).
const dayName = (ymd: string) => (/^\d{4}-\d{2}-\d{2}$/.test(ymd) ? `${new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })} ${day(ymd)}` : 'No date');
// The n8n story writer saves the planned New York clock time as if it were UTC (09:00Z = 9 AM), so it is shown in
// UTC to read as written (2026-12-06 bug check: it showed 4 AM). n8n's own fix is Riley's.
const time = (iso: string) => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }) : ''; };
const tone = (s: string) => (s === 'Posted' ? 'good' : s === 'Approved' ? 'accent' : s === 'Failed' ? 'bad' : s === 'Needs Changes' ? 'bad' : s === 'Generating' ? 'info' : 'plain') as 'good' | 'accent' | 'bad' | 'info' | 'plain';
const label = (s: string) => (s === 'Needs Review' ? 'To review' : s === 'Generating' ? 'Being written…' : s);

export function Stories({ id }: { id: string }) {
  const [list, setList] = useState<Seq[] | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setList((await api<{ stories: Seq[] }>(`/content/items/${id}/stories`)).stories); setError(''); } catch (e) { setError((e as Error).message); }
  }, [id]);
  useEffect(() => { void load(); }, [load]);
  const make = async () => {
    setBusy(true); setError('');
    try { setMsg((await api<{ message: string }>(`/content/items/${id}/stories`, { body: {} })).message); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  if (list === null && !error) return null;
  return (
    <section>
      <Head title="Instagram stories" icon="image" sub="3 story sequences from this video, starting on its publish day (6 a week across your 2 main videos, Sunday off). Approve each one, post it from your phone on its day, then press Posted. If one is still being written after 15 minutes, press Try again."
        right={<Button icon="refresh" onClick={() => void load()}>Refresh</Button>} />
      {error && <div className="mb-2"><ErrorBox error={error} retry={() => void load()} /></div>}
      {msg && <p className="mb-2 text-sm text-fg">{msg}</p>}
      {list && !list.length && (
        <Card className="p-4">
          <p className="text-sm text-fg-2">No story sequences yet. They are made when you press "Approve & post everywhere", or now:</p>
          <div className="mt-2"><Button tone="primary" icon="plus" disabled={busy} onClick={() => void make()}>{busy ? 'Making…' : 'Make story sequences'}</Button></div>
        </Card>
      )}
      <div className="space-y-2">{list?.map((s) => <SeqCard key={s.id} s={s} reload={load} />)}</div>
    </section>
  );
}

function SeqCard({ s, reload }: { s: Seq; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState('');
  const act = async (verdict: 'approve' | 'changes' | 'posted' | 'rewrite', extra: Record<string, unknown> = {}) => {
    setBusy(true); setError('');
    try { setMsg((await api<{ message: string }>(`/content/stories/${s.id}`, { body: { verdict, ...extra } })).message); setNoting(false); await reload(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const allText = s.frames.map((f) => `${f.number}. ${f.copy}${f.cta ? `\n${f.cta}` : ''}`).join('\n\n');
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold text-fg">{dayName(s.date)}</div>
          <div className="text-xs text-muted">{s.framework || 'Auto'} · {s.frames.length} frame{s.frames.length === 1 ? '' : 's'}</div>
        </div>
        <Pill tone={tone(s.status)}>{label(s.status)}</Pill>
      </div>
      {s.error && <p className="mt-2 text-sm text-bad">{s.error}</p>}
      {s.asset && <p className="mt-2 text-sm">Guide for replies (send it to anyone who replies GUIDE): <a className="underline" href={s.asset} target="_blank" rel="noreferrer">open the Google Doc</a></p>}
      {s.frames.length > 0 && (
        <ol className="mt-3 space-y-2">
          {s.frames.map((f) => (
            <li key={f.id} className="rounded-lg bg-sunken p-2.5 text-sm">
              <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted"><b className="text-fg">Frame {f.number}</b>{f.role && <span>{f.role}</span>}{time(f.at) && <span>{time(f.at)}</span>}{f.interactive && f.interactive !== 'None' && <span>Sticker: {f.interactive}</span>}</div>
              <p className="mt-1 whitespace-pre-wrap text-fg">{f.copy}</p>
              {f.cta && <p className="mt-1 text-fg-2">{f.cta}</p>}
              {f.image && <a href={f.image} target="_blank" rel="noreferrer"><img src={f.image.replace(/^https:\/\/[^/]+(?=\/story-image\/)/, '')} alt={`Story frame ${f.number}`} className="mt-2 w-40 rounded border border-line" loading="lazy" /></a>}
              {f.photo && <div className="mt-1"><ExtLink href={f.photo}>Photo in Frame.io</ExtLink></div>}
            </li>
          ))}
        </ol>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {s.frames.length > 0 && <Button icon="copy" onClick={() => void copyText(allText)}>Copy all text</Button>}
        {s.status !== 'Posted' && s.status !== 'Generating' && s.status !== 'Approved' && s.frames.length > 0 && <Button tone="primary" icon="check" disabled={busy} onClick={() => void act('approve')}>Approve</Button>}
        {s.status === 'Approved' && <Button tone="primary" icon="check" disabled={busy} onClick={() => void act('posted')}>Posted</Button>}
        {s.status !== 'Posted' && s.status !== 'Generating' && !noting && <Button icon="pen" disabled={busy} onClick={() => setNoting(true)}>Needs changes</Button>}
        {s.status !== 'Posted' && <Button icon="refresh" disabled={busy} onClick={() => void act('rewrite')}>{s.status === 'Generating' ? 'Try again' : 'Write again'}</Button>}
      </div>
      {noting && (
        <div className="mt-2 space-y-2">
          <textarea className="min-h-20 w-full rounded-xl border border-line bg-surface px-3 py-2 text-[15px] text-fg focus:outline-none focus:ring-2 focus:ring-accent" placeholder="What to change (used when it is written again)" value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} />
          <div className="flex gap-2"><Button tone="primary" disabled={busy} onClick={() => void act('changes', { note })}>Save note</Button><Button disabled={busy} onClick={() => setNoting(false)}>Cancel</Button></div>
        </div>
      )}
      {msg && <p className="mt-2 text-sm text-fg">{msg}</p>}
      {error && <div className="mt-2"><ErrorBox error={error} /></div>}
    </Card>
  );
}
