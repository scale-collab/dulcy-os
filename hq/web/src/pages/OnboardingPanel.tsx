// Atlas runs new-client onboarding (Alex 2026-11-29): the client page's live checklist. Every line is read from the real
// sources by the engine (atlas.onboard_prepare); UNKNOWN when it could not be read. The bar fills only from the real
// steps ("Step 6 of 11"), never a percentage. Buying is only the Onboard card's ✅ in Decisions; this page never buys.
// Owner: Start / Check now, set the package (domains), mark the onboarding call done, copy a form reminder.
import { useState } from 'react';
import { api, ApiError, type OnboardingChecklist } from '../api';
import { Button, Card, cx, go, Icon, Label, Pill, showToast, timeAgo } from '../ui';
import { slashDate } from '../dates';

/** The exact quote (cents kept: it is what the ✅ approves). */
const usd = (x: number) => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const TONE: Record<string, { icon: string; cls: string; word: string }> = {
  done: { icon: 'check', cls: 'text-good', word: 'Done' },
  waiting: { icon: 'clock', cls: 'text-muted', word: 'Open' },
  missing: { icon: 'alert', cls: 'text-warn', word: 'Missing' },
  unknown: { icon: 'alert', cls: 'text-warn', word: 'UNKNOWN' },
  failed: { icon: 'x', cls: 'text-bad', word: 'Problem' },
};

export function OnboardingPanel({ wsRec, data, owner, reload }: { wsRec: string; data: OnboardingChecklist | null; owner: boolean; reload: () => void }) {
  const [busy, setBusy] = useState('');
  const [domains, setDomains] = useState('');
  const act = async (action: string, extra: Record<string, unknown> = {}) => {
    setBusy(action);
    try {
      const r = await api<{ message: string }>(`/clients/${encodeURIComponent(wsRec)}/onboarding`, { body: { action, ...extra } });
      showToast({ text: r.message, tone: 'good' }); reload();
    } catch (e) { showToast({ text: e instanceof ApiError ? e.message : String(e), tone: 'bad' }); }
    setBusy('');
  };
  if (!data) {
    return (
      <Card className="flex flex-col gap-3 text-sm sm:flex-row sm:items-center sm:justify-between">
        <div className="text-muted">No onboarding checklist for this client. Atlas makes one for every new client (signed in the last 45 days).</div>
        {owner && <Button icon="play" onClick={() => act('start')} disabled={!!busy} className="w-full sm:w-auto">Start onboarding</Button>}
      </Card>
    );
  }
  const q = data.quote;
  const callOpen = data.items.find((i) => i.key === 'call')?.status !== 'done';
  const ready = data.reminders.filter((r) => r.status === 'ready');
  return (
    <Card className="p-0">
      <div className="px-5 pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[15px] font-semibold text-fg">Step {data.step} of {data.total}</span>
          <span className="text-sm text-muted">· {data.state === 'done' ? 'Onboarding done' : `next: ${data.next}`}</span>
          {data.state === 'duplicate' && <Pill tone="bad" icon="alert">two client records</Pill>}
        </div>
        <div role="img" aria-label={`Step ${data.step} of ${data.total}`} className="mt-2 flex h-1.5 w-full gap-[3px]">
          {data.items.map((i) => <span key={i.key} className={cx('h-full min-w-0 flex-1 rounded-full', i.status === 'done' ? 'bg-accent' : i.status === 'failed' ? 'bg-dot-bad' : 'bg-line-strong/70')} />)}
        </div>
      </div>
      <ol className="mt-3 divide-y divide-line">
        {data.items.map((i) => {
          const t = TONE[i.status] ?? TONE.waiting;
          return (
            <li key={i.key} className="flex items-start gap-3 px-5 py-2.5">
              <Icon name={t.icon} size={16} strokeWidth={2.2} className={cx('mt-0.5 shrink-0', t.cls)} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2"><span className="text-[15px] font-medium text-fg">{i.label}</span><span className={cx('text-xs font-semibold', t.cls)}>{t.word}</span></div>
                <div className="break-words text-sm text-fg-2">{i.text}</div>
              </div>
            </li>
          );
        })}
      </ol>
      <div className="grid gap-3 border-t border-line px-5 py-4 text-sm sm:grid-cols-2">
        <div className="min-w-0">
          <Label>Purchase</Label>
          {q ? (
            <div className="mt-1 text-fg-2">
              {q.domains ?? '?'} domains × 2 = {q.inboxes ?? '?'} inboxes · {q.status}
              {owner && q.total !== undefined && q.total !== null ? <> · <span className="font-semibold text-fg">{usd(q.total)}</span> today{q.monthly ? `, ${usd(q.monthly)} a month` : ''}</> : null}
              {q.expires && q.fresh ? <div className="text-xs text-muted">Quote good until {new Date(q.expires).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })} ET</div> : null}
            </div>
          ) : <div className="mt-1 text-muted">No quote yet{data.package ? ` (package ${data.package.domains} domains / ${data.package.inboxes} inboxes${data.package.isDefault ? ', default: confirm' : ''})` : ''}.</div>}
          {data.decision && <button onClick={() => go('decisions/Campaigns')} className="mt-1 inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-accent-ink hover:underline">Open the Onboard card <Icon name="chevronRight" size={14} /></button>}
        </div>
        <div className="min-w-0">
          <Label>Standard emails and Slack (n8n Pt1)</Label>
          <div className="mt-1 text-fg-2">Thank-you email: {data.emails?.thanks ?? 'UNKNOWN (Close not read)'}</div>
          <div className="text-fg-2">Portal sign-up email: {data.emails?.portal ?? 'UNKNOWN (Close not read)'}</div>
          <div className="text-fg-2">Slack channel: {data.slackChannel ? 'made' : 'not made'}</div>
          <div className="text-fg-2">Mailbox password: {data.passwordSet ? 'one random password set by Atlas (never shown)' : 'not set by Atlas yet'}</div>
        </div>
      </div>
      {ready.length > 0 && (
        <div className="border-t border-line px-5 py-4 text-sm">
          <Label>Form reminders ready to send ({ready.length})</Label>
          <p className="mt-1 text-xs text-muted">Send = it goes from your Gmail to the contract signer (a reply in your thread with them when there is one, your signature added, never twice). They stop when the form is in (every 3 days, at most 4).</p>
          {ready.slice(-1).map((r) => (
            <div key={r.n} className="mt-2 rounded-xl bg-sunken px-4 py-3">
              <div className="text-xs text-muted">Reminder {r.n} · due {slashDate(r.due)}</div>
              <pre className="mt-1 whitespace-pre-wrap break-words font-sans text-sm text-fg-2">{r.text}</pre>
              {r.sentAt ? <div className="mt-2 text-xs font-semibold text-fg-2">Sent {slashDate(r.sentAt.slice(0, 10))} from your Gmail</div>
                : owner && <Button icon="check" className="mt-2 w-full sm:w-auto" disabled={!!busy} onClick={() => act('send_reminder', { n: r.n })}>Send from my Gmail</Button>}
            </div>
          ))}
        </div>
      )}
      {owner && (
        <div className="flex flex-col gap-2 border-t border-line px-5 py-4 sm:flex-row sm:flex-wrap sm:items-center">
          <Button icon="refresh" onClick={() => act('refresh')} disabled={!!busy} className="w-full sm:w-auto">Check now</Button>
          {callOpen && <Button icon="check" onClick={() => act('call_done')} disabled={!!busy} className="w-full sm:w-auto">Mark onboarding call done</Button>}
          <div className="flex w-full gap-2 sm:w-auto">
            <label className="sr-only" htmlFor="onb-domains">Domains to buy</label>
            <input id="onb-domains" inputMode="numeric" placeholder={`Domains (${data.package?.domains ?? 50})`} value={domains} onChange={(e) => setDomains(e.target.value.replace(/[^0-9]/g, '').slice(0, 3))}
              className="min-h-11 w-full min-w-0 rounded-xl border border-line-strong bg-surface px-3 text-[15px] sm:w-40" />
            <Button onClick={() => act('package', { domains: Number(domains) })} disabled={!!busy || !domains} className="shrink-0">Set package</Button>
          </div>
        </div>
      )}
      <p className="px-5 pb-4 text-xs text-muted">Checked {timeAgo(data.updated) || 'just now'} by Atlas{data.notes.length ? ` · ${data.notes.join(' · ')}` : ''}. Nothing is bought here: buying is the ✅ on the Onboard card.</p>
    </Card>
  );
}
