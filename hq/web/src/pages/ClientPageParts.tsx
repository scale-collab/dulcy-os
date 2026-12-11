// Client page, Alex's final walkthrough (2026-12-01): Atlas's notes on the client, the KPI with how its target is worked
// out (owner edits it), the onboarding answers as question → answer pairs in their own folded section, and the client's
// documents (the portal's Documents rows and the files the client uploaded), always shown with open links.
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, type Client, type ClientNotes } from '../api';
import { Avatar, Button, Card, cx, Icon, Pill, SectionHeader, showToast, timeAgo } from '../ui';
import { field } from './Users';

/** Atlas's notes on this client: what to know about them. Everyone reads; the owner edits (then the owner's text stays). */
export function AtlasNotes({ id, owner }: { id: string; owner: boolean }) {
  const [n, setN] = useState<ClientNotes | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback((refresh = false) => {
    setError('');
    api<{ notes: ClientNotes }>(`/clients/${encodeURIComponent(id)}/notes${refresh ? '?refresh=1' : ''}`).then((x) => setN(x.notes)).catch((e) => setError((e as Error).message));
  }, [id]);
  useEffect(() => load(), [load]);
  const save = async (e: FormEvent | null, value: string) => {
    e?.preventDefault(); setBusy(true);
    try {
      const r = await api<{ notes: ClientNotes }>(`/clients/${encodeURIComponent(id)}/notes`, { body: { text: value } });
      setN(r.notes); setEditing(false);
      showToast({ tone: 'good', text: value.trim() ? 'Notes saved.' : "Back to Atlas's notes." });
    } catch (err) { showToast({ tone: 'bad', text: (err as Error).message }); }
    setBusy(false);
  };
  const lines = (n?.text ?? '').split('\n').map((l) => l.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean);
  return (
    <Card className="mt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2"><Avatar name="Atlas" size="sm" /><h2 className="text-[15px] font-semibold text-fg">Atlas's notes on this client</h2></div>
        {n && <span className="text-xs text-muted">{n.source === 'owner' ? `edited${n.updatedAt ? ` ${timeAgo(n.updatedAt)}` : ''}` : `Atlas${n.atlasAt ? ` · read ${timeAgo(n.atlasAt)}` : ''}`}</span>}
      </div>
      {error && <p className="mt-2 text-sm text-bad">{error}</p>}
      {!n && !error && <p className="mt-2 text-sm text-muted">Atlas is reading the client file…</p>}
      {n && !editing && (
        lines.length ? <ul className="mt-2 space-y-1.5 text-[15px] leading-snug text-fg-2">{lines.map((l, i) => <li key={i} className="flex gap-2"><span aria-hidden="true" className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-line-strong" /><span className="min-w-0 [overflow-wrap:anywhere]">{l}</span></li>)}</ul>
          : <p className="mt-2 text-sm text-muted">Nothing to know yet. {owner ? 'Add what matters (e.g. "very particular about the tone of the emails").' : ''}</p>
      )}
      {n && editing && (
        <form onSubmit={(e) => save(e, text)} className="mt-2 space-y-2">
          <textarea className={cx(field, 'min-h-40 py-2 leading-snug')} value={text} onChange={(e) => setText(e.target.value)} maxLength={4000} autoFocus aria-label="Notes on this client" placeholder="One line each: what to know about this client." />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" tone="primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
            <Button onClick={() => setEditing(false)} disabled={busy}>Cancel</Button>
          </div>
        </form>
      )}
      {n && owner && !editing && (
        <div className="mt-3 flex flex-wrap gap-2 border-t border-line pt-3">
          <Button icon="pen" compact onClick={() => { setText(n.text); setEditing(true); }}>Edit</Button>
          {n.source === 'owner' && n.atlasText && <Button compact onClick={() => save(null, '')} disabled={busy}>Use Atlas's notes</Button>}
          <Button icon="refresh" compact onClick={() => load(true)}>Atlas: read again</Button>
        </div>
      )}
      {n?.source === 'owner' && n.atlasText && !editing && (
        <details className="mt-2 text-xs text-muted"><summary className="cursor-pointer">Atlas's latest read</summary><pre className="mt-1 whitespace-pre-wrap font-sans">{n.atlasText}</pre></details>
      )}
    </Card>
  );
}

/** The KPI and how its target is worked out; the owner edits the meetings KPI (client record) or a hand-set interested target. */
export function KpiBox({ c, owner, id, reload }: { c: Client; owner: boolean; id: string; reload: () => void }) {
  const k = c.kpiCalc;
  const [editing, setEditing] = useState(false);
  const [meetings, setMeetings] = useState('');
  const [interested, setInterested] = useState('');
  const [busy, setBusy] = useState(false);
  if (!k || k.mode === 'none') return null;
  const self = k.mode === 'interested';
  const open = () => { setMeetings(k.meetings ? String(k.meetings) : ''); setInterested(k.interestedFrom === 'hand' && k.interested ? String(k.interested) : ''); setEditing(true); };
  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true);
    try {
      const body: Record<string, unknown> = {};
      if (meetings.trim() !== (k.meetings ? String(k.meetings) : '')) body.meetings = meetings.trim() === '' ? null : Number(meetings);
      if (self && interested.trim() !== (k.interestedFrom === 'hand' && k.interested ? String(k.interested) : '')) body.interestedTarget = interested.trim() === '' ? null : Number(interested);
      if (!Object.keys(body).length) { setEditing(false); setBusy(false); return; }
      await api(`/clients/${encodeURIComponent(id)}/kpi`, { body });
      showToast({ tone: 'good', text: 'KPI saved.' }); setEditing(false); reload();
    } catch (err) { showToast({ tone: 'bad', text: (err as Error).message }); }
    setBusy(false);
  };
  const from = (x: string) => <Pill tone={x === 'hand' ? 'accent' : 'plain'}>{x === 'hand' ? 'set by hand' : x === 'computed' ? 'computed' : x === 'onboarding' ? 'from the onboarding form' : x === 'internal' ? 'internal KPI' : x === 'target' ? "Dulcy's target" : 'not set'}</Pill>;
  return (
    <Card className="mt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold text-fg"><Icon name="target" size={16} />{self ? 'KPI: interested leads a month' : 'KPI: meetings a month'}</h2>
        {owner && !editing && k.mode !== 'dulcy' && <Button icon="pen" compact onClick={open}>Edit</Button>}
      </div>
      {!editing ? (
        <div className="mt-2 space-y-1.5 text-sm">
          <div className="flex flex-wrap items-center gap-2"><span className="tabular text-[22px] font-bold text-fg">{self ? (k.interested ?? 'n/a') : (k.meetings ?? 'n/a')}</span>{from(self ? k.interestedFrom : k.meetingsFrom)}</div>
          <div className="text-fg-2">{k.line}</div>
          {self && <div className="text-xs text-muted">The client answers its own replies, so HQ judges it on interested leads: meetings KPI ÷ the book rate ({Math.round(k.bookRate * 100)}%), unless a target is set by hand.</div>}
        </div>
      ) : (
        <form onSubmit={save} className="mt-2 space-y-2">
          <label className="block text-xs font-medium text-muted">Meetings a month (the client record's Calls Booked KPI; empty clears it)
            <input className={cx(field, 'tabular mt-1 sm:max-w-48')} value={meetings} onChange={(e) => setMeetings(e.target.value)} inputMode="numeric" placeholder="e.g. 10" autoFocus />
          </label>
          {self && (
            <label className="block text-xs font-medium text-muted">Interested leads a month, set by hand (empty = computed{k.computedInterested ? `: ${k.computedInterested}` : ''})
              <input className={cx(field, 'tabular mt-1 sm:max-w-48')} value={interested} onChange={(e) => setInterested(e.target.value)} inputMode="numeric" placeholder={k.computedInterested ? String(k.computedInterested) : 'e.g. 50'} />
            </label>
          )}
          <div className="flex gap-2"><Button type="submit" tone="primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button><Button onClick={() => setEditing(false)} disabled={busy}>Cancel</Button></div>
        </form>
      )}
    </Card>
  );
}

/** The onboarding form, folded: question → answer pairs, grouped by section. */
export function OnboardingAnswers({ answers, linked }: { answers: { label: string; question?: string; section?: string; text: string }[]; linked: boolean }) {
  const sections = [...new Set(answers.map((a) => a.section || 'Answers'))];
  return (
    <section className="mt-6">
      <details className="group rounded-2xl border border-line bg-surface shadow-card">
        <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 px-5 py-3">
          <span className="flex items-center gap-2 text-[15px] font-semibold text-fg"><Icon name="list" size={16} />Onboarding answers<span className="text-xs font-normal text-muted">{answers.length ? `${answers.length} answers` : linked ? 'none read' : 'no form linked'}</span></span>
          <Icon name="chevronRight" size={16} className="text-faint transition group-open:rotate-90" />
        </summary>
        <div className="border-t border-line px-5 py-4">
          {!answers.length ? <p className="text-sm text-muted">{linked ? 'The form is linked, but no answers were read.' : 'No onboarding form linked to this client.'}</p> : sections.map((s) => (
            <div key={s} className="mb-5 last:mb-0">
              <div className="mb-2 text-xs font-semibold uppercase tracking-[0.08em] text-muted">{s}</div>
              <dl className="space-y-3">
                {answers.filter((a) => (a.section || 'Answers') === s).map((a) => (
                  <div key={a.label}>
                    <dt className="text-sm font-medium text-fg">{a.question || a.label}</dt>
                    <dd className="mt-0.5 whitespace-pre-wrap text-[15px] leading-snug text-fg-2 [overflow-wrap:anywhere]">{a.text}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      </details>
    </section>
  );
}

/** "What the client hears about (Slack + portal)": one line of help (2026-12-01). */
export const NOTIFY_HELP = "Each switch sends that update to the client's Slack channel and shows it on their portal Home. The client changes these in their portal; this is what they chose.";
export { SectionHeader };
