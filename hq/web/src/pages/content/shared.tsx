// Content (Batch 5, 2026-11-27): small pieces shared by the Content screens. Everything is rendered as
// escaped text. The only write is the idea decision (POST /content/ideas/<rec>), the same fields the
// Content Center's "Approve & schedule" / "Reject idea" write.
import { useState, type ReactNode } from 'react';
import { api, type ContentIdea, type ContentNote } from '../../api';
import { Button, cx, ErrorBox, ExtLink, Icon } from '../../ui';

/** "2026-11-27" → "11/27": dates use slashes, no weekday (RULES 2026-11-27 and round 4); the year only when it is not this year. */
export const day = (ymd: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd ?? '');
  if (!m) return '';
  const md = `${Number(m[2])}/${Number(m[3])}`;
  return Number(m[1]) === new Date().getFullYear() ? md : `${md}/${m[1]}`;
};
export const dateOnly = day;
/** The real channel names (round 4, Alex 2026-11-28): "Alex Woung" and "Alex Woung Raw", never "Main" / "Raw". */
export const shortLabel = (ch: string) => ch || 'No channel';
export const todayEt = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
export const HOW: Record<string, string> = { hq: 'In HQ', engine: 'Automatic', field: 'Button in HQ', button: 'Button in HQ', manual: 'By hand' };
/** Where a workflow step happens (round 4). */
export const WHERE: Record<string, string> = { hq: 'In HQ', sienna: 'Sienna, automatic', byHand: 'By hand', notAutomated: 'Not automated yet' };

/** Copy text to the clipboard; true when it worked (a private window or old browser may refuse). */
export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

/** The channel filter, remembered on this device (a per-viewer convenience; never required). */
export type ChannelKey = '' | 'main' | 'raw';
const CH_KEY = 'hq.content.channel';
export function readChannel(): ChannelKey { try { const x = localStorage.getItem(CH_KEY); return x === 'main' || x === 'raw' ? x : ''; } catch { return ''; } }
export function saveChannel(x: ChannelKey) { try { if (x) localStorage.setItem(CH_KEY, x); else localStorage.removeItem(CH_KEY); } catch { /* private window */ } }

/** A labelled dropdown (filters are dropdowns, not rows of buttons: RULES 2026-11-27). */
export function Select<T extends string>({ label, value, options, onChange, className }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; className?: string }) {
  return (
    <label className={cx('relative inline-flex min-h-11 min-w-0 items-center', className)}>
      <span className="sr-only">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value as T)}
        className="min-h-11 w-full min-w-0 appearance-none truncate rounded-xl border border-line bg-surface py-2 pl-3 pr-9 text-sm font-medium text-fg focus:outline-none focus:ring-2 focus:ring-accent">
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <Icon name="chevronDown" size={16} className="pointer-events-none absolute right-3 text-muted" />
    </label>
  );
}

export const CHANNEL_OPTIONS: { value: ChannelKey; label: string }[] = [{ value: '', label: 'Both' }, { value: 'main', label: 'Alex Woung' }, { value: 'raw', label: 'Alex Woung Raw' }];

/** Approve / Reject an idea (the Content Center's "Approve & schedule" / "Reject idea"). */
export function DecideButtons({ id, onDone, className }: { id: string; onDone: (msg: string) => void; className?: string }) {
  const [busy, setBusy] = useState<'' | 'approve' | 'reject'>('');
  const [error, setError] = useState('');
  const decide = async (verdict: 'approve' | 'reject') => {
    setBusy(verdict); setError('');
    try {
      const r = await api<{ decision: string; recording: string; publish: string }>(`/content/ideas/${id}`, { body: { verdict } });
      onDone(verdict === 'approve' ? `Approved. Record ${day(r.recording)}, publish ${day(r.publish)}. Press Generate script on the video (Sienna writes it in about a minute), or Skip script.` : 'Rejected. It stays in the history.');
    } catch (e: any) { setError(e.message); } finally { setBusy(''); }
  };
  return (
    <div className={className}>
      {error && <div className="mb-3"><ErrorBox error={error} /></div>}
      <div className="grid grid-cols-2 gap-2 sm:flex">
        <Button tone="accent" icon="check" disabled={!!busy} onClick={() => decide('approve')}>{busy === 'approve' ? 'Approving…' : 'Approve'}</Button>
        <Button tone="danger" icon="x" disabled={!!busy} onClick={() => decide('reject')}>{busy === 'reject' ? 'Rejecting…' : 'Reject'}</Button>
      </div>
    </div>
  );
}

/** One data problem as Problem → Decision → what supports it (RULES 2026-11-27: insights are short). */
export function Notes({ notes }: { notes: ContentNote[] }) {
  if (!notes.length) return null;
  return (
    <ul className="space-y-2">
      {notes.map((n) => (
        <li key={n.problem} className="rounded-xl border border-warn/25 bg-warn-soft px-4 py-3 text-sm leading-snug">
          <div className="flex gap-2.5">
            <Icon name="alert" size={16} className="mt-0.5 shrink-0 text-warn" />
            <div className="min-w-0 break-words">
              <div className="font-semibold text-fg">{n.problem}</div>
              <div className="mt-1 text-fg-2"><span className="font-medium text-fg">Decision · {n.owner}:</span> {n.fix}</div>
              <div className="mt-1 text-xs text-muted">{n.data}</div>
              {n.why && <details className="mt-1 text-xs text-muted"><summary className="min-h-10 cursor-pointer select-none content-center sm:min-h-0">Why it matters</summary><p className="mt-1">{n.why}</p></details>}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

/** A Content Center status line: done (check) or not yet (empty circle). */
export function StatusLine({ label, done, children }: { label: string; done: boolean; children?: ReactNode }) {
  return (
    <li className="flex min-h-7 items-start gap-2.5 text-sm">
      <span className={cx('mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full border', done ? 'border-good bg-good-soft text-good' : 'border-line-strong text-transparent')} aria-hidden="true">
        <Icon name="check" size={12} strokeWidth={2.6} />
      </span>
      <span className={cx('min-w-0 break-words', done ? 'text-fg' : 'text-muted')}>{label}{children}</span>
      <span className="sr-only">{done ? 'done' : 'not yet'}</span>
    </li>
  );
}

/** Heading + one plain line, for each section of the Content screens. */
export function Head({ title, sub, icon, right }: { title: string; sub?: string; icon?: string; right?: ReactNode }) {
  return (
    <div className="mb-3">
      <div className="flex min-h-6 items-center justify-between gap-3">
        <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold text-fg">{icon && <Icon name={icon} size={17} className="shrink-0 text-muted" />}<span className="truncate">{title}</span></h2>
        {right}
      </div>
      {sub && <p className="mt-0.5 text-sm text-muted">{sub}</p>}
    </div>
  );
}

/**
 * The Gamma slides for an Alex Woung video. Sienna writes the outline with the script. 2026-11-28: the
 * video's page turns it into the resource document, and its Gamma box saves a hand-made Gamma link (in
 * the video's Notes, where "Open Gamma" reads it).
 */
export function GammaBlock({ gamma, gammaUrl, scriptReady }: { gamma: string; gammaUrl: string; scriptReady: boolean }) {
  const [copied, setCopied] = useState('');
  const copy = async () => setCopied((await copyText(gamma)) ? 'Outline copied.' : 'Copy did not work here: select the outline and copy it.');
  return (
    <div>
      <div className="flex flex-wrap gap-2">
        {gamma && <Button icon="file" onClick={() => void copy()}>Copy outline</Button>}
      </div>
      {copied && <p role="status" className="mt-2 text-sm text-good">{copied}</p>}
      <p className="mt-2 text-sm text-fg-2">
        {gamma ? 'Sienna wrote this slide outline. On the video\'s page, "Make the PDF" turns it into your branded slides (Download PDF).'
          : scriptReady ? 'No slide outline: this script came from the Content Center button, which writes none. Ask Sienna for one on the video\'s page.'
            : 'Sienna writes the slide outline with the script.'}
      </p>
      {gamma && <div className="mt-3 whitespace-pre-wrap break-words text-[15px] leading-7 text-fg-2">{gamma}</div>}
    </div>
  );
}


const SOURCE_LABEL: Record<string, string> = { 'dulcy:prospect-reply': 'Dulcy prospect replies', 'dulcy:sales-call': 'Dulcy sales calls' };
const sourceName = (url: string) => SOURCE_LABEL[url] ?? (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } })();

/** An idea's hook, angle, why, the real Dulcy examples it shows, and every source with its signal (Alex 2026-12-04). */
export function IdeaWhy({ idea }: { idea: Pick<ContentIdea, 'hook' | 'angle' | 'why' | 'examples' | 'sources' | 'level'> }) {
  const examples = idea.examples ?? [], sources = idea.sources ?? [];
  if (!idea.level && !idea.hook && !idea.angle && !idea.why && !examples.length && !sources.length) return null;
  return (
    <dl className="mt-3 space-y-1.5 text-sm leading-snug">
      {idea.level && <div><dt className="inline font-medium text-fg">Level: </dt><dd className="inline text-fg-2">{idea.level}</dd></div>}
      {idea.hook && <div><dt className="inline font-medium text-fg">Hook: </dt><dd className="inline text-fg-2">{idea.hook}</dd></div>}
      {idea.angle && <div><dt className="inline font-medium text-fg">Angle: </dt><dd className="inline text-fg-2">{idea.angle}</dd></div>}
      {idea.why && <div><dt className="inline font-medium text-fg">Why now: </dt><dd className="inline text-fg-2">{idea.why}</dd></div>}
      {examples.length > 0 && (
        <div><dt className="font-medium text-fg">Real examples ({examples.length})</dt>
          <dd><ul className="mt-0.5 list-disc space-y-0.5 pl-5 text-fg-2">{examples.map((e, i) => <li key={i} className="break-words">{e}</li>)}</ul></dd></div>
      )}
      {sources.length > 0 && (
        <div><dt className="font-medium text-fg">Sources ({sources.length})</dt>
          <dd><ul className="mt-0.5 space-y-1">{sources.map((x, i) => (
            <li key={i} className="break-words text-fg-2">
              {/^https?:\/\//.test(x.url) ? <ExtLink href={x.url} className="max-sm:inline-flex max-sm:min-h-10 max-sm:items-center">{sourceName(x.url)}</ExtLink> : <span className="font-medium text-fg">{sourceName(x.url)}</span>}
              {x.signal && <span className="text-muted"> · {x.signal}</span>}
            </li>))}</ul></dd></div>
      )}
    </dl>
  );
}
