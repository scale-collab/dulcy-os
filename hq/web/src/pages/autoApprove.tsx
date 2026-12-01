// Auto-approve per agent (Alex 2026-11-30): the owner's toggle on the agent's page (Team → the agent), and the
// Decisions banner / "Auto-approved" list. While it is on, the agent's cards (also those already waiting) are approved for Alex, except
// purchases, payments and deletes (those still wait). The server only sends any of this to the owner.
import { useState } from 'react';
import { api, type AutoApproveChange, type AutoApprovedCard, type AutoApproveState } from '../api';
import { Button, Card, cx, Icon, Pill, SectionHeader, showToast, timeAgo } from '../ui';

const STILL_WAITS = 'Purchases, payments and deletes still wait for you.';

/** Tomorrow 6 pm in the browser's own time (Alex is on Eastern), as a datetime-local value. */
function defaultEnd(): string {
  const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(18, 0, 0, 0);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The switch, bottom right of the agent's card. Off → on asks "until when" (no end, or a date and time). */
export function AutoApproveToggle({ agent, state, log, onChange }: { agent: string; state: AutoApproveState; log?: AutoApproveChange[]; onChange: () => void }) {
  const [asking, setAsking] = useState(false);
  const [mode, setMode] = useState<'none' | 'until'>('until');
  const [end, setEnd] = useState(defaultEnd);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const send = async (body: { on: boolean; until?: string | null }) => {
    setBusy(true); setError('');
    try {
      const r = await api<{ ok: true; state: AutoApproveState }>(`/agents/${encodeURIComponent(agent)}/auto-approve`, { body });
      setAsking(false);
      showToast({ tone: 'good', text: r.state.on ? `Auto-approve on for ${agent} ${r.state.label}. ${STILL_WAITS}` : `Auto-approve off for ${agent}: every card waits for you again.` });
      onChange();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const flip = () => { if (busy) return; if (state.on) void send({ on: false }); else setAsking((v) => !v); };
  const turnOn = () => {
    if (mode === 'none') return void send({ on: true, until: null });
    const t = new Date(end);
    if (!end || !Number.isFinite(t.getTime())) { setError('Pick a date and time.'); return; }
    void send({ on: true, until: t.toISOString() });
  };
  const last = log?.[0];
  return (
    <div className="w-full sm:ml-auto sm:w-auto" data-testid="auto-approve">
      <div className="flex items-center justify-end gap-2.5">
        <span className="text-right text-xs text-muted">{state.on ? <span className="font-medium text-good">On {state.label}</span> : 'Off'}</span>
        <button type="button" role="switch" aria-checked={state.on} aria-label={`Auto-approve ${agent}'s cards`} onClick={flip} disabled={busy}
          className="inline-flex min-h-11 items-center gap-2 rounded-xl px-1 text-sm font-semibold text-fg disabled:opacity-60">
          Auto-approve
          <span className={cx('relative inline-block h-6 w-11 rounded-full transition', state.on ? 'bg-accent' : 'bg-line-strong')}>
            <span className={cx('absolute top-0.5 h-5 w-5 rounded-full bg-surface shadow transition-all', state.on ? 'left-[22px]' : 'left-0.5')} />
          </span>
        </button>
      </div>
      {asking && !state.on && (
        <div className="mt-2 rounded-xl border border-line bg-sunken px-3 py-3 text-sm sm:w-80">
          <div className="font-semibold text-fg">Approve {agent}'s cards for you (also the ones waiting now)</div>
          <div className="mt-0.5 text-xs text-muted">{STILL_WAITS}</div>
          <div className="mt-2 space-y-1.5">
            <label className="flex min-h-9 items-center gap-2"><input type="radio" name={`aa-${agent}`} checked={mode === 'until'} onChange={() => setMode('until')} />Until
              <input type="datetime-local" value={end} onChange={(e) => { setEnd(e.target.value); setMode('until'); }} className="min-h-9 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 text-sm text-fg" /></label>
            <label className="flex min-h-9 items-center gap-2"><input type="radio" name={`aa-${agent}`} checked={mode === 'none'} onChange={() => setMode('none')} />Until I turn it off</label>
          </div>
          {error && <div className="mt-1.5 text-xs text-bad">{error}</div>}
          <div className="mt-2 flex justify-end gap-2">
            <Button tone="ghost" compact onClick={() => setAsking(false)}>Cancel</Button>
            <Button tone="primary" compact onClick={turnOn} disabled={busy}>Turn on</Button>
          </div>
        </div>
      )}
      {!asking && error && <div className="mt-1 text-right text-xs text-bad">{error}</div>}
      {last && <div className="mt-0.5 text-right text-[11px] text-faint">Last change: {last.on ? 'on' : 'off'} by {last.by}, {timeAgo(last.at)}</div>}
    </div>
  );
}

/** Decisions: "Auto-approve on for Riley until Tue 6 pm (…)" for each agent with it on. */
export function AutoApproveBanner({ on }: { on: AutoApproveState[] }) {
  if (!on.length) return null;
  return (
    <div className="mb-4 space-y-2" data-testid="auto-approve-banner">
      {on.map((a) => (
        <div key={a.agent} className="flex items-start gap-2.5 rounded-xl border border-accent/30 bg-accent-soft px-4 py-2.5 text-sm text-fg">
          <Icon name="check" size={16} className="mt-0.5 shrink-0 text-accent-ink" />
          <span className="min-w-0 break-words">{a.banner ?? `Auto-approve on for ${a.agent} ${a.label}`}</span>
        </div>
      ))}
    </div>
  );
}

/** Decisions: the cards the toggle approved in the last 24 h, each marked "Auto-approved". */
export function AutoApprovedList({ cards }: { cards: AutoApprovedCard[] }) {
  if (!cards.length) return null;
  return (
    <section className="mt-8" aria-label="Auto-approved">
      <SectionHeader title={`Auto-approved · ${cards.length}`} icon="check" right={<span className="text-xs text-muted">Last 24 h, for you</span>} />
      <Card className="divide-y divide-line p-0">
        {cards.map((c) => (
          <div key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3">
            <Pill tone="good" icon="check">Auto-approved</Pill>
            <span className="min-w-0 flex-1 break-words text-[15px] text-fg">{c.title}</span>
            <span className="text-xs text-muted">{[c.agent, c.client, timeAgo(c.at)].filter(Boolean).join(' · ')}</span>
          </div>
        ))}
      </Card>
    </section>
  );
}
