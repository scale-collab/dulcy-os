// Email drafts in chat (Alex 2026-11-30: "Cole should be able to send emails for me"). Also Atlas's Slack replies to a
// client (agents watch everything, 2026-11-30): the same card, no subject, posted by the Dulcy bot only on Send. An agent's draft_email shows the
// exact From / To / Subject / Body here; Alex can fix the subject or body, then Send. Only this tap sends (POST
// /chat/sends/<id>/send, owner only, at most once); Cancel drops it. Nothing is sent by the agent.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { Button, cx, ErrorBox, Icon, Pill, showToast, timeAgo } from '../ui';

interface SendView {
  id: number; agent: string; via: 'close' | 'gmail' | 'slack' | 'slack_post' | 'wise' | 'sms'; status: 'draft' | 'sending' | 'sent' | 'failed' | 'cancelled'; result: string; created: string; decidedBy: string | null; decidedAt: string | null;
  email: { to: string; cc?: string; subject: string; body: string; from?: string; fromOptions?: string[]; leadName?: string; client?: string;
    /** Payroll via Wise (2026-11-30): the run on the card. */
    amount?: number; currency?: string; runDate?: string; taskName?: string; missing?: string[];
    /** New post to client channels (2026-12-01): the channels, who was left out, the Drive reminder, each result. */
    targets?: { client: string; channel: string }[]; excluded?: string[]; note?: string;
    results?: { client: string; channel: string; ok: boolean; error?: string }[] };
}

/** The drafts an answer shows (and Ledger's payroll card). */
export function sendsOf(tools: { name: string; card?: string; note: string }[]): number[] {
  const out: number[] = [];
  for (const t of tools) {
    const m = (t.name === 'draft_email' || t.name === 'draft_text' || t.name === 'draft_slack' || t.name === 'draft_slack_post' || t.name === 'payroll_wise') && !t.note.startsWith('error') ? /^send:(\d+)$/.exec(t.card ?? '') : null;
    if (m && !out.includes(Number(m[1]))) out.push(Number(m[1]));
  }
  return out;
}

export function SendCard({ id }: { id: number }) {
  const [v, setV] = useState<SendView | null>(null);
  const [subject, setSubject] = useState('');
  const [from, setFrom] = useState('');
  const [body, setBody] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    api<SendView>(`/chat/sends/${id}`).then((x) => { setV(x); setSubject(x.email.subject); setBody(x.email.body); setFrom(x.email.from ?? ''); setError(''); }).catch((e) => setError(e.message));
  }, [id]);
  useEffect(load, [load]);

  const act = async (what: 'send' | 'cancel') => {
    if (busy) return;
    setBusy(true); setError('');
    const pay = v?.via === 'wise';
    try {
      const r = await api<SendView>(`/chat/sends/${id}/${what}`, { body: what === 'send' && !pay ? { subject, body, ...((v?.via === 'gmail' || v?.via === 'sms') && from ? { from } : {}) } : {} });
      setV(r);
      // Say what actually happened: a Slack reply is "Posted to Slack", never "Email sent" (Alex 2026-12-02).
      const slackReply = v?.via === 'slack';
      const textMsg = v?.via === 'sms';
      showToast({ text: what === 'send' ? (r.status === 'sent' ? (pay ? 'Paid through Wise' : v?.via === 'slack_post' ? r.result : slackReply ? 'Posted to Slack' : textMsg ? 'Text sent' : 'Email sent') : pay ? 'Not paid' : slackReply ? 'The Slack message did not go out' : textMsg ? 'The text did not go out' : 'The email did not go out') : pay ? 'Payroll card cancelled' : 'Draft cancelled', tone: r.status === 'sent' ? 'good' : 'plain' });
    } catch (e) { setError((e as Error).message); if (pay) load(); } finally { setBusy(false); }
  };

  if (!v) return error ? <div className="mt-2"><ErrorBox error={error} /></div> : <div className="mt-2 h-24 rounded-2xl border border-line bg-sunken skeleton" aria-label="Loading the email" />;
  if (v.via === 'wise') return <PayrollCard v={v} busy={busy} error={error} act={act} />;
  if (v.via === 'slack_post') return <SlackPostCard v={v} body={body} setBody={setBody} busy={busy} error={error} act={act} />;
  const open = v.status === 'draft';
  const slack = v.via === 'slack';
  // Texts from Close (2026-12-07): no subject, From is a Close phone number.
  const sms = v.via === 'sms';
  const noSubject = slack || sms;
  const copy = () => { void navigator.clipboard?.writeText(body).then(() => showToast({ text: 'Copied', tone: 'plain' })).catch(() => undefined); };
  const tone = v.status === 'sent' ? 'good' : v.status === 'failed' ? 'bad' : v.status === 'cancelled' ? 'plain' : 'info';
  return (
    <div className="mt-2 overflow-hidden rounded-2xl border-2 border-accent/40 bg-surface shadow-card anim-fade" data-testid="send-card">
      <div className="flex items-center gap-2 border-b border-line bg-sunken px-4 py-2 text-xs font-semibold uppercase tracking-[0.08em] text-muted">
        <Icon name={noSubject ? 'message' : 'mail'} size={14} />{slack ? 'Slack reply · posted by the Dulcy bot' : sms ? 'Text · from your Close number' : `Email draft · ${v.via === 'gmail' ? 'your Gmail' : 'Close'}`}
        <Pill tone={tone} className="ml-auto normal-case tracking-normal">{open ? (slack ? 'Not posted: waiting on you' : 'Not sent: waiting on you') : v.status === 'sent' ? (slack ? 'Posted' : 'Sent') : v.status === 'failed' ? 'Failed' : v.status === 'cancelled' ? 'Cancelled' : 'Sending…'}</Pill>
      </div>
      <dl className="grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-1 px-4 pt-3 text-sm">
        {!slack && <><dt className="text-muted">From</dt><dd className="break-all text-fg">
          {open && (v.via === 'gmail' || v.via === 'close' || sms) && (v.email.fromOptions?.length ?? 0) > 1 ? (
            // Pick the sender (Alex 2026-12-03; every email card, Gmail and Close, 2026-12-04): Gmail's "Send mail as" addresses, e.g. scale@dulcy.io or the alias alex@dulcy.io.
            <select aria-label="Send from" value={from} onChange={(e) => setFrom(e.target.value)}
              className="w-full rounded-lg border border-line-strong bg-surface px-2 py-1 text-sm text-fg outline-none focus:border-accent focus:ring-4 focus:ring-accent-soft">
              {v.email.fromOptions!.map((o) => <option key={o} value={o}>{o}</option>)}
            </select>
          ) : v.email.from}
        </dd></>}
        <dt className="text-muted">To</dt><dd className="break-all text-fg">{v.email.to}{v.email.leadName ? <span className="text-muted"> · {v.email.leadName}</span> : null}</dd>
        {v.email.cc && <><dt className="text-muted">Cc</dt><dd className="break-all text-fg">{v.email.cc}</dd></>}
      </dl>
      <div className="px-4 py-3">
        {open ? (
          <>
            {!noSubject && <>
              <label className="block text-xs font-semibold text-muted" htmlFor={`send-subj-${id}`}>Subject</label>
              <input id={`send-subj-${id}`} value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={200}
                className="mt-1 w-full rounded-xl border border-line-strong bg-surface px-3 py-2 text-base text-fg outline-none focus:border-accent focus:ring-4 focus:ring-accent-soft" />
            </>}
            <label className={noSubject ? 'block text-xs font-semibold text-muted' : 'mt-2 block text-xs font-semibold text-muted'} htmlFor={`send-body-${id}`}>{slack || sms ? 'Message' : 'Body'}{sms ? ` · ${body.length} characters${body.length > 160 ? ` (${Math.ceil(body.length / 153)} texts)` : ''}` : ''}</label>
            <textarea id={`send-body-${id}`} value={body} onChange={(e) => setBody(e.target.value)} rows={sms ? 4 : 8} maxLength={sms ? 1000 : 10000}
              className="mt-1 w-full resize-y rounded-xl border border-line-strong bg-surface px-3 py-2.5 text-base leading-relaxed text-fg outline-none focus:border-accent focus:ring-4 focus:ring-accent-soft" />
          </>
        ) : (
          <>
            {!noSubject && <div className="text-[15px] font-semibold text-fg">{v.email.subject}</div>}
            <div className="mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-fg-2">{v.email.body}</div>
            <div className="mt-2 text-xs text-muted">{v.status === 'failed' ? `Not ${slack ? 'posted' : 'sent'}: ${v.result}` : `${v.status === 'sent' ? (slack ? 'Posted' : 'Sent') : 'Cancelled'} by ${v.decidedBy ?? 'the owner'} ${timeAgo(v.decidedAt)}`}</div>
          </>
        )}
        {error && <p role="alert" className="mt-2 text-sm font-medium text-bad">{error}</p>}
      </div>
      {open && (
        <div className={cx('grid gap-2 border-t border-line px-3 py-3', slack ? 'grid-cols-3' : 'grid-cols-2')}>
          <Button compact icon="x" disabled={busy} onClick={() => void act('cancel')}>Cancel</Button>
          {slack && <Button compact icon="file" disabled={busy} onClick={copy}>Copy</Button>}
          <Button tone="accent" compact icon="send" disabled={busy || (!noSubject && !subject.trim()) || body.trim().length < 2} onClick={() => void act('send')}>{busy ? 'Sending…' : 'Send'}</Button>
        </div>
      )}
    </div>
  );
}

/**
 * A new post to client Slack channels (2026-12-01): the exact message, every channel with its client, Send / Edit /
 * Cancel. Only Send posts it, once per channel, by the Dulcy bot; afterwards each channel says Posted or why it failed.
 */
function SlackPostCard({ v, body, setBody, busy, error, act }: { v: SendView; body: string; setBody: (s: string) => void; busy: boolean; error: string; act: (what: 'send' | 'cancel') => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const p = v.email;
  const open = v.status === 'draft';
  const targets = p.targets ?? [];
  const res = new Map((p.results ?? []).map((r) => [r.channel, r]));
  const tone = v.status === 'sent' ? 'good' : v.status === 'failed' ? 'bad' : v.status === 'cancelled' ? 'plain' : 'info';
  return (
    <div className="mt-2 overflow-hidden rounded-2xl border-2 border-accent/40 bg-surface shadow-card anim-fade" data-testid="slack-post-card">
      <div className="flex items-center gap-2 border-b border-line bg-sunken px-4 py-2 text-xs font-semibold uppercase tracking-[0.08em] text-muted">
        <Icon name="message" size={14} />Slack post · {targets.length} client channel{targets.length === 1 ? '' : 's'} · Dulcy bot
        <Pill tone={tone} className="ml-auto normal-case tracking-normal">{open ? 'Not posted: waiting on you' : v.status === 'sent' ? 'Posted' : v.status === 'failed' ? 'Failed' : v.status === 'cancelled' ? 'Cancelled' : 'Posting…'}</Pill>
      </div>
      <div className="px-4 pt-3">
        {open && editing ? (
          <>
            <label className="block text-xs font-semibold text-muted" htmlFor={`post-body-${v.id}`}>Message</label>
            <textarea id={`post-body-${v.id}`} value={body} onChange={(e) => setBody(e.target.value)} rows={6} maxLength={4000}
              className="mt-1 w-full resize-y rounded-xl border border-line-strong bg-surface px-3 py-2.5 text-base leading-relaxed text-fg outline-none focus:border-accent focus:ring-4 focus:ring-accent-soft" />
          </>
        ) : <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-fg">{open ? body : p.body}</div>}
        {p.note && <p className="mt-2 rounded-xl bg-sunken px-3 py-2 text-sm font-medium text-fg-2">{p.note}</p>}
      </div>
      <ul className="mt-3 divide-y divide-line border-t border-line px-4 text-sm">
        {targets.map((t) => {
          const r = res.get(t.channel);
          return (
            <li key={t.channel} className="flex items-center gap-2 py-1.5">
              <span className="min-w-0 flex-1 truncate text-fg">{t.client}</span>
              <span className="font-mono text-xs text-muted">{t.channel}</span>
              {r && <Pill tone={r.ok ? 'good' : 'bad'} className="normal-case">{r.ok ? 'Posted' : `Failed: ${r.error ?? 'error'}`}</Pill>}
            </li>
          );
        })}
      </ul>
      <div className="px-4 py-2 text-xs text-muted">
        {p.excluded?.length ? <div>Left out: {p.excluded.join(', ')}</div> : null}
        {!open && <div>{v.status === 'cancelled' ? `Cancelled by ${v.decidedBy ?? 'the owner'} ${timeAgo(v.decidedAt)}` : `${v.result}${v.decidedAt ? ` · ${v.decidedBy ?? 'the owner'} ${timeAgo(v.decidedAt)}` : ''}`}</div>}
        {error && <p role="alert" className="mt-1 text-sm font-medium text-bad">{error}</p>}
      </div>
      {open && (
        <div className="grid grid-cols-3 gap-2 border-t border-line px-3 py-3">
          <Button compact icon="x" disabled={busy} onClick={() => void act('cancel')}>Cancel</Button>
          <Button compact icon="file" disabled={busy} onClick={() => setEditing(!editing)}>{editing ? 'Done' : 'Edit'}</Button>
          <Button tone="accent" compact icon="send" disabled={busy || body.trim().length < 2} onClick={() => void act('send')}>{busy ? 'Posting…' : `Send to ${targets.length}`}</Button>
        </div>
      )}
    </div>
  );
}

/**
 * Ledger's payroll card (2026-11-30): amount, recipient, date and Pay. Only this tap pays (through Wise, once per pay
 * date); without WISE_API_TOKEN the card says what is missing and Pay is off. Cancel = Alex paid it himself or skips it.
 */
function PayrollCard({ v, busy, error, act }: { v: SendView; busy: boolean; error: string; act: (what: 'send' | 'cancel') => Promise<void> }) {
  const p = v.email;
  const open = v.status === 'draft';
  const missing = p.missing ?? [];
  const amount = `${p.currency === 'USD' || !p.currency ? '$' : ''}${(p.amount ?? 0).toLocaleString('en-US')}${p.currency && p.currency !== 'USD' ? ` ${p.currency}` : ''}`;
  const tone = v.status === 'sent' ? 'good' : v.status === 'failed' ? 'bad' : v.status === 'cancelled' ? 'plain' : 'info';
  return (
    <div className="mt-2 overflow-hidden rounded-2xl border-2 border-accent/40 bg-surface shadow-card anim-fade" data-testid="payroll-card">
      <div className="flex items-center gap-2 border-b border-line bg-sunken px-4 py-2 text-xs font-semibold uppercase tracking-[0.08em] text-muted">
        <Icon name="dollar" size={14} />Payroll · Wise
        <Pill tone={tone} className="ml-auto normal-case tracking-normal">{open ? 'Not paid: waiting on you' : v.status === 'sent' ? 'Paid' : v.status === 'failed' ? 'Not paid' : v.status === 'cancelled' ? 'Cancelled' : 'Paying…'}</Pill>
      </div>
      <dl className="grid grid-cols-[5rem_1fr] gap-x-2 gap-y-1 px-4 pt-3 text-sm">
        <dt className="text-muted">Amount</dt><dd className="text-lg font-semibold text-fg">{amount}</dd>
        <dt className="text-muted">To</dt><dd className="break-words text-fg">{p.to}</dd>
        <dt className="text-muted">Date</dt><dd className="text-fg">{p.runDate}</dd>
        {p.taskName && <><dt className="text-muted">Task</dt><dd className="break-words text-fg-2">{p.taskName} (marked done after paying)</dd></>}
      </dl>
      <div className="px-4 py-3 text-sm">
        {open && missing.length > 0 && <p className="font-medium text-bad">Can't pay yet: set {missing.join(' and ')} on the server (read -s, never in chat).</p>}
        {open && v.result && <p className="mt-1 text-muted">{v.result}</p>}
        {!open && <p className="text-muted">{v.status === 'sent' ? `${v.result} · ${v.decidedBy ?? 'the owner'} ${timeAgo(v.decidedAt)}` : v.status === 'failed' ? v.result : v.status === 'cancelled' ? `Cancelled by ${v.decidedBy ?? 'the owner'} ${timeAgo(v.decidedAt)}` : 'Paying through Wise…'}</p>}
        {error && <p role="alert" className="mt-2 font-medium text-bad">{error}</p>}
      </div>
      {open && (
        <div className="grid grid-cols-2 gap-2 border-t border-line px-3 py-3">
          <Button compact icon="x" disabled={busy} onClick={() => void act('cancel')}>Cancel</Button>
          <Button tone="accent" compact icon="dollar" disabled={busy || missing.length > 0} onClick={() => void act('send')}>{busy ? 'Paying…' : `Pay ${amount}`}</Button>
        </div>
      )}
    </div>
  );
}
