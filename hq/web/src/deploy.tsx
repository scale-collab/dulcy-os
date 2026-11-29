// "Deploy needed" (Alex 2026-11-29: he did not know when merged code was waiting to deploy). Owner only;
// the server sends it only to the owner. To-do shows the full item (who made what, up to 8 PR titles
// with links, the command to copy); Today shows a small banner at the top. Both disappear by themselves
// after a deploy (the live channel reloads the page when the server catches up).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type DeployView } from './api';
import { Button, cx, go, Icon } from './ui';
import { useLive } from './live';

async function copy(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

/** "Copy command" → "Copied" for 2 seconds. If the browser refuses, the command is selectable below. */
export function CopyCommand({ command, label = 'Copy command', className, tone = 'accent' }: { command: string; label?: string; className?: string; tone?: 'accent' | 'quiet' }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const run = () => { void copy(command).then((ok) => { setState(ok ? 'ok' : 'fail'); window.setTimeout(() => setState('idle'), 2_000); }); };
  return (
    <Button tone={tone} icon={state === 'ok' ? 'check' : 'terminal'} onClick={run} className={className} title={command}>
      {state === 'ok' ? 'Copied' : state === 'fail' ? 'Select it below' : label}
    </Button>
  );
}

/** The command on its own line (selectable, wraps on a phone). */
export function CommandLine({ command }: { command: string }) {
  return (
    <code className="block select-all break-all rounded-xl border border-line bg-sunken px-3 py-2.5 font-mono text-[12.5px] leading-relaxed text-fg">{command}</code>
  );
}

const WHO_DOT: Record<string, string> = { Riley: 'bg-dot-warn', Sienna: 'bg-dot-good', Claude: 'bg-accent', Other: 'bg-dot-idle' };

/** To-do: who made what, the PRs (newest first, at most 8), the command and Copy. */
export function DeployDetails({ d }: { d: DeployView }) {
  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap gap-1.5">
        {d.groups.map((g) => (
          <span key={g.who} className="inline-flex min-h-7 items-center gap-1.5 rounded-full border border-line bg-raised px-2.5 text-[13px] font-medium text-fg-2">
            <span aria-hidden="true" className={cx('h-2 w-2 rounded-full', WHO_DOT[g.who] ?? 'bg-dot-idle')} />{g.label}
          </span>
        ))}
      </div>
      <ul className="divide-y divide-line rounded-xl border border-line">
        {d.items.map((c) => (
          <li key={c.sha} className="flex min-w-0 items-start gap-2.5 px-3 py-2.5 text-sm">
            <span aria-hidden="true" className={cx('mt-1.5 h-2 w-2 shrink-0 rounded-full', WHO_DOT[c.who] ?? 'bg-dot-idle')} />
            <a href={c.url} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1 break-words leading-snug text-fg hover:underline">
              {c.title}
              <span className="ml-1.5 whitespace-nowrap text-xs text-muted">{c.who}{c.pr ? ` · #${c.pr}` : ''}</span>
            </a>
            <Icon name="external" size={14} className="mt-0.5 shrink-0 text-muted" />
          </li>
        ))}
        {d.more > 0 && <li className="px-3 py-2 text-xs text-muted">+{d.more} more on GitHub</li>}
      </ul>
      <CommandLine command={d.command} />
      <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
        <Button tone="ghost" icon="external" onClick={() => window.open(d.compareUrl, '_blank', 'noopener,noreferrer')} className="border border-line sm:border-transparent">See on GitHub</Button>
        <CopyCommand command={d.command} className="w-full sm:w-auto" />
      </div>
      <p className="text-xs text-muted">Run it on the server (ssh in first). This item goes away by itself once the server runs the new code.</p>
    </div>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Today: one small banner at the top. Phone: text on top, the two buttons side by side under it. */
export function DeployBanner({ d }: { d: DeployView }) {
  return (
    <section aria-label="Deploy needed" className="mb-6 rounded-2xl border border-line-strong bg-warn-soft px-4 py-3 sm:flex sm:items-center sm:gap-4 sm:px-5">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span aria-hidden="true" className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-surface text-warn"><Icon name="terminal" size={16} strokeWidth={2} /></span>
        <div className="min-w-0">
          <div className="text-[15px] font-semibold leading-snug text-fg">Deploy needed: {plural(d.changes, 'change', 'changes')} waiting</div>
          <div className="mt-0.5 break-words text-[13px] leading-snug text-fg-2">{d.summary}</div>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:mt-0 sm:flex sm:shrink-0">
        <Button onClick={() => go('needs')} icon="list">Details</Button>
        <CopyCommand command={d.command} label="Copy command" />
      </div>
    </section>
  );
}

/**
 * Today's banner, loading itself (2026-11-29: Alex got the push "Deploy needed: 1 change waiting" but Today
 * showed no banner). The banner came only inside Today's own answer, which took 30-45 s and was read before
 * the GitHub look had stored the batch, so the banner waited for the next whole Today load. Now it asks
 * GET /deploy itself (one Postgres read) when the page opens, and again within a second of the live
 * "today" / "needs" event the server sends when the batch appears or goes away: no reload, never blocked
 * by the rest of the page (Today's own, slower answer is not used for it: an older one could hide a newer
 * banner). Owner only (members never ask). After a deploy the live stream reconnects and it hides itself.
 */
export function LiveDeployBanner({ owner }: { owner: boolean }) {
  const [d, setD] = useState<DeployView | null>(null);
  const seq = useRef(0);
  const load = useCallback(() => {
    if (!owner) return;
    const n = ++seq.current;
    api<{ deploy: DeployView | null }>('/deploy').then((x) => { if (n === seq.current) setD(x.deploy ?? null); }).catch(() => { /* never a false alarm: keep what was shown */ });
  }, [owner]);
  useEffect(load, [load]);
  useLive(['today', 'needs'], load, { delayMs: 400, enabled: owner });
  if (!owner || !d || d.changes <= 0) return null;
  return <DeployBanner d={d} />;
}
