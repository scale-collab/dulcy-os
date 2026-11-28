// Readable agent text (Alex, 2026-11-28, round 6: "Issue / Check / Proposal as short readable lines or
// bullets, not one big paragraph"). The agents' existing text is formatted on screen, never rewritten:
// split on line breaks, then long lines on numbered parts, semicolons, " · " and sentence ends; a short
// "Label: text" start is bold; numbers, money, percents and dates stand out. Several lines = bullets.
import { Marked } from './ui';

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

/** One line with its numbers in bold (links left alone). */
function Numbers({ text }: { text: string }) {
  const bits = text.split(/(https?:\/\/\S+)/);
  return (
    <>
      {bits.map((b, i) => (i % 2 === 1
        ? <span key={i} className="break-all">{b}</span>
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
