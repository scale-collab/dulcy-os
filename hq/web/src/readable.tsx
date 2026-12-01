// Readable agent text (Alex, 2026-11-28, round 6: "Issue / Check / Proposal as short readable lines or
// bullets, not one big paragraph"). The agents' existing text is formatted on screen, never rewritten:
// split on line breaks, then long lines on numbered parts, semicolons, " · " and sentence ends; a short
// "Label: text" start is bold; numbers, money, percents and dates stand out. Several lines = bullets.
import { useState } from 'react';
import { cx, Marked } from './ui';
import { BULLETS_COLLAPSE, BULLETS_SHOWN, cardSegments, type CopyEmail } from './cardText';

/** Sentence ends that are not the end of a sentence. */
const ABBREV = /(?:\b(?:e\.g|i\.e|vs|etc|inc|no|approx|est|mr|mrs|ms|dr|st|jr|sr|co|corp|ltd|u\.s|a\.m|p\.m)\.|\b[A-Z]\.)$/i;
/** A line longer than this is split into its parts. */
const LONG = 110;

/** Sentences (not after "e.g.", "vs.", an initial, a lone "2.", or inside a number like 2.5). No look-behind: older iPhone Safari cannot parse it. */
function sentences(line: string): string[] {
  const raw = line.replace(/([.!?])\s+(?=["“(]?[A-Z0-9$])/g, '$1\u0000').split('\u0000');
  const out: string[] = [];
  for (const p of raw) {
    const prev = out[out.length - 1];
    if (prev !== undefined && (ABBREV.test(prev) || /^\(?\d{1,2}[.)]$/.test(prev))) out[out.length - 1] = `${prev} ${p}`;
    else out.push(p);
  }
  return out.map((x) => x.trim()).filter(Boolean);
}

/** A long part split on semicolons or " · " (else kept whole). */
function bySeparator(line: string): string[] {
  if (line.length <= LONG) return [line];
  for (const sep of [/\s*;\s+/, /\s+·\s+/]) {
    const parts = line.split(sep).map((x) => x.trim()).filter(Boolean);
    if (parts.length >= 2) return parts;
  }
  return [line];
}

function splitLong(line: string): string[] {
  if (line.length <= LONG) return [line];
  // Inline numbered parts: "1) … 2) …" or "(1) … (2) …" (two or more).
  const numbered = line.split(/\s+(?=\(?\d{1,2}\)\s)/);
  if (numbered.length >= 2) return numbered.flatMap(splitLong);
  // Then sentences; a sentence still long splits on its semicolons.
  const ss = sentences(line);
  return (ss.length >= 2 ? ss : [line]).flatMap(bySeparator);
}

/** The text as short lines (bullet markers dropped; blank lines dropped). Pure. */
export function readableParts(text: string): string[] {
  return String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
    .map((l) => l.trim().replace(/^(?:[-*•–]\s+)/, ''))
    .filter(Boolean)
    .flatMap(splitLong);
}

/** "Label: rest" with a short label (1-4 words, no link). Pure. */
export function labelOf(line: string): { label: string; rest: string } | null {
  const m = /^([A-Z][A-Za-z0-9 /&'()+#-]{0,32}?):\s+(\S[\s\S]*)$/.exec(line);
  if (!m || m[1].trim().split(/\s+/).length > 4 || /https?$/i.test(m[1])) return null;
  return { label: m[1].trim(), rest: m[2] };
}

const NUM = /(\$\s?\d[\d,]*(?:\.\d+)?(?:\s?[kKmM]\b)?|\d[\d,]*(?:[./]\d+)*\s?%|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\b\d[\d,]*(?:\.\d+)?\b)/g;

/** A short name for a link (2026-11-30: a long sheet URL on a card is noise): "Google Sheet", else the host. Pure. */
export function linkName(url: string): string {
  if (/docs\.google\.com\/spreadsheets/i.test(url)) return 'Google Sheet';
  if (/docs\.google\.com\/document/i.test(url)) return 'Google Doc';
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

/** One line with its numbers in bold; a link is a short tappable name. */
export function Numbers({ text }: { text: string }) {
  const bits = text.split(/(https?:\/\/[^\s)]+)/);
  return (
    <>
      {bits.map((b, i) => (i % 2 === 1
        ? <a key={i} href={b} target="_blank" rel="noopener noreferrer" className="break-all font-medium text-accent-ink underline decoration-accent-ink/30 underline-offset-2">{linkName(b)}</a>
        : b.split(NUM).map((x, j) => (j % 2 === 1 ? <strong key={`${i}-${j}`} className="tabular font-semibold text-fg">{x}</strong> : <span key={`${i}-${j}`}>{x}</span>))))}
    </>
  );
}

function Line({ line }: { line: string }) {
  const l = labelOf(line);
  return l ? <><span className="font-semibold text-fg">{l.label}:</span> <Numbers text={l.rest} /></> : <Numbers text={line} />;
}

/**
 * Agent text as short readable lines. `marks` (unfilled placeholders in a message that would be sent)
 * keeps the exact text with the placeholders highlighted instead.
 */
export function Readable({ text, marks = [], className }: { text: string; marks?: string[]; className?: string }) {
  if (marks.length) return <div className={`whitespace-pre-wrap break-words ${className ?? ''}`}><Marked text={text} marks={marks} /></div>;
  const parts = readableParts(text);
  if (!parts.length) return null;
  if (parts.length === 1) return <p className={`break-words ${className ?? ''}`}><Line line={parts[0]} /></p>;
  return (
    <ul className={`space-y-1 break-words ${className ?? ''}`}>
      {parts.map((p, i) => (
        <li key={i} className="flex gap-2"><span aria-hidden="true" className="mt-[0.6em] h-1.5 w-1.5 shrink-0 rounded-full bg-faint" /><span className="min-w-0"><Line line={p} /></span></li>
      ))}
    </ul>
  );
}

/** One email inside a card: its head, the subject, and the body with its paragraphs (never one bullet per line). */
export function EmailBlock({ email }: { email: CopyEmail }) {
  // Round 3 (Alex 2026-11-30): one block per email; Email 1's variants sit inside it, each labelled.
  if (email.variants?.length) return (
    <article className="rounded-xl border border-line bg-surface px-4 py-3.5 shadow-card" data-testid="copy-email">
      {email.head && <div className="text-sm font-semibold text-fg">{email.head}</div>}
      <div className="mt-2 space-y-3">
        {email.variants.map((v, i) => (
          <section key={i} className={cx(i > 0 && 'border-t border-line pt-3')} data-testid="copy-variant">
            <div className="text-xs font-semibold uppercase tracking-wide text-accent-ink">{v.label}</div>
            {v.subject !== null && <div className="mt-1 text-sm text-fg-2"><span className="font-medium text-muted">Subject: </span>{v.subject || '(empty)'}</div>}
            <div className="mt-2 whitespace-pre-wrap break-words text-[15px] leading-relaxed text-fg">{v.body}</div>
          </section>
        ))}
      </div>
    </article>
  );
  return (
    <article className="rounded-xl border border-line bg-surface px-4 py-3.5 shadow-card" data-testid="copy-email">
      {email.head && <div className="text-sm font-semibold text-fg">{email.head}</div>}
      {email.subject !== null && <div className={cx('text-sm text-fg-2', email.head && 'mt-1')}><span className="font-medium text-muted">Subject: </span>{email.subject || '(empty)'}</div>}
      <div className={cx('whitespace-pre-wrap break-words text-[15px] leading-relaxed text-fg', (email.head || email.subject !== null) && 'mt-2.5')}>{email.body}</div>
    </article>
  );
}

/** Short bullets; a long list shows the first few and "Show N more" (Alex 2026-11-30). */
function Bullets({ text, className }: { text: string; className?: string }) {
  const [all, setAll] = useState(false);
  const parts = readableParts(text);
  if (!parts.length) return null;
  if (parts.length === 1) return <p className={`break-words ${className ?? ''}`}><Line line={parts[0]} /></p>;
  const long = parts.length > BULLETS_COLLAPSE;
  const shown = all || !long ? parts : parts.slice(0, BULLETS_SHOWN);
  return (
    <div className={className}>
      <ul className="space-y-1 break-words">
        {shown.map((p, i) => (
          <li key={i} className="flex gap-2"><span aria-hidden="true" className="mt-[0.6em] h-1.5 w-1.5 shrink-0 rounded-full bg-faint" /><span className="min-w-0"><Line line={p} /></span></li>
        ))}
      </ul>
      {long && (
        <button onClick={() => setAll(!all)} className="mt-1 inline-flex min-h-10 items-center text-sm font-semibold text-accent-ink hover:underline">
          {all ? 'Show less' : `Show ${parts.length - BULLETS_SHOWN} more`}
        </button>
      )}
    </div>
  );
}

/** A Decision card's Issue / Checked: short bullets, email copy as readable blocks, long lists collapsed. */
export function CardText({ text, className }: { text: string; className?: string }) {
  const segs = cardSegments(text);
  if (!segs.length) return null;
  return (
    <div className={cx('space-y-3', className)}>
      {segs.map((s, i) => (s.kind === 'email' ? <EmailBlock key={i} email={s.email} /> : <Bullets key={i} text={s.text} />))}
    </div>
  );
}

// ---------- Thesis / strategy as labelled sections (round 7, Alex 2026-11-28: "clean up campaign
// filters and thesis so it's easier to read", "spaced out better") ----------
// Display only: the stored text is never changed. Sections come from what the text already has:
// "Label: text" lines (Atlas writes Move / ICP / Pain / Dream outcome / Proof / Structure / Angles /
// Who to contact), headings (# Offer, **Offer**, "Offer:" alone, a short title line), and the same
// labels inside one long line (older theses were saved as one paragraph).

/** Labels found even mid-line, after a sentence end ("... vertical. ICP: US roofers ..."). */
const SECTION_WORDS = ['Angles to test in Email 1', 'Objections to answer early', 'Who to contact', 'Dream outcome', 'Why now', 'Lead goal', 'Objections', 'Positioning', 'Structure', 'Targeting', 'Audience', 'Approach', 'Persona', 'Problem', 'Outcome', 'Angles', 'Target', 'Offer', 'Angle', 'Proof', 'Move', 'Pain', 'Hook', 'Goal', 'Who', 'ICP', 'CTA'];
const INLINE = new RegExp(`([.!?;)]|\\s·)\\s+(?=(?:${SECTION_WORDS.join('|')}):\\s)`, 'g');

export interface ThesisSection { label: string; parts: string[] }

/** A heading line ("# Offer", "**Offer**", "Offer:", or a short title line before its text), else null. Pure. */
function headingOf(line: string, next: string | undefined): string | null {
  const md = /^#{1,6}\s+(.+?)[:\s]*$/.exec(line) ?? /^\*\*([^*]{1,40})\*\*:?$/.exec(line) ?? /^([A-Z][^:.!?]{0,38}):$/.exec(line);
  if (md) return md[1].trim();
  // A bare short title ("Offer", "Why now") followed by its own unlabelled text.
  if (next !== undefined && /^[A-Z][A-Za-z /&'-]{1,30}$/.test(line) && line.split(/\s+/).length <= 4 && !labelOf(next) && !/^#|^\*\*/.test(next)) return line;
  return null;
}

/** The text as labelled sections, each a few short parts (max ~2 lines each). Pure. */
export function thesisSections(text: string): ThesisSection[] {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').replace(INLINE, '$1\n').split('\n').map((l) => l.trim()).filter(Boolean);
  const out: { label: string; lines: string[] }[] = [];
  const open = (label: string) => { out.push({ label, lines: [] }); return out[out.length - 1]; };
  let cur: { label: string; lines: string[] } | null = null;
  lines.forEach((line, i) => {
    const h = headingOf(line, lines[i + 1]);
    if (h) { cur = open(h); return; }
    const l = /^[-*•–]\s|^\d{1,2}[.)]\s/.test(line) ? null : labelOf(line);
    if (l) { cur = open(l.label); cur.lines.push(l.rest); return; }
    (cur ?? (cur = open(''))).lines.push(line);
  });
  return out
    .map((x) => ({ label: x.label, parts: x.lines.flatMap((l) => {
      // "1. Name (tests X): ... 2. Name ..." on one line → one part each.
      const n = l.split(/\s+(?=\d{1,2}\.\s+[A-Z(])/);
      return (n.length >= 2 ? n : [l]).flatMap(readableParts);
    }) }))
    .filter((x) => x.label || x.parts.length);
}

/** One part: a numbered item's name ("1. Missed calls (tests pain point):") in bold, numbers stand out. */
function ThesisLine({ line }: { line: string }) {
  const m = /^(\d{1,2}[.)]\s+)?([^:]{2,70}?):\s+(\S[\s\S]*)$/.exec(line);
  if (m && (m[1] || labelOf(line))) return <><span className="font-semibold text-fg">{m[1] ?? ''}{m[2]}:</span> <Numbers text={m[3]} /></>;
  return <Numbers text={line} />;
}

/**
 * A campaign thesis / strategy as short labelled sections with room between them: the label in its own
 * column on a computer (on its own line on a phone), bold; one bullet per short part; numbers in bold;
 * "Show full text" shows the original exactly as saved.
 */
export function ThesisView({ text, className }: { text: string; className?: string }) {
  const [full, setFull] = useState(false);
  const secs = thesisSections(text);
  if (!secs.length) return null;
  const simple = secs.length === 1 && !secs[0].label && secs[0].parts.length === 1;
  return (
    <div className={cx('min-w-0 text-[15px] leading-[1.6] text-fg-2', className)}>
      {simple ? <p className="break-words"><Numbers text={secs[0].parts[0]} /></p> : (
        <dl className="divide-y divide-line">
          {secs.map((s, i) => (
            <div key={i} className="py-3.5 first:pt-0 last:pb-0 sm:grid sm:grid-cols-[136px_minmax(0,1fr)] sm:gap-x-5">
              {s.label ? <dt className="break-words text-sm font-semibold leading-[1.6] text-fg">{s.label}</dt> : <dt className="sr-only">Summary</dt>}
              <dd className={cx('min-w-0 break-words', s.label ? 'mt-1 sm:mt-0' : 'sm:col-span-2')}>
                {s.parts.length === 1 ? <p><ThesisLine line={s.parts[0]} /></p> : (
                  <ul className="space-y-1.5">
                    {s.parts.map((p, j) => <li key={j} className="flex gap-2.5">{!/^\d{1,2}[.)]\s/.test(p) && <span aria-hidden="true" className="mt-[0.7em] h-1.5 w-1.5 shrink-0 rounded-full bg-faint" />}<span className="min-w-0"><ThesisLine line={p} /></span></li>)}
                  </ul>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {!simple && (
        <>
          <button onClick={() => setFull(!full)} className="mt-3 inline-flex min-h-10 items-center text-sm font-semibold text-accent-ink hover:underline">{full ? 'Hide full text' : 'Show full text'}</button>
          {full && <div className="mt-1 whitespace-pre-wrap break-words rounded-xl border border-line bg-sunken p-3.5 text-sm leading-6 text-fg-2">{text}</div>}
        </>
      )}
    </div>
  );
}
