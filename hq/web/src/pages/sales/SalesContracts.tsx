// Round 9 (Alex 2026-11-29: "make it obvious where to create contracts and agreements"): a Contracts tab
// in Sales. It lists the deals of the last 90 days by where their agreement is: ready for one (no
// contract yet), out for signature, signed. "Draft contract" opens the existing draft page
// (SalesContract.tsx: a DRAFT in Dulcy Sign, never sent). No new write exists here.
import { useEffect, useState } from 'react';
import { api, type SalesDealLite4a, type SalesView4a } from '../../api';
import { Button, Card, cx, Empty, ErrorBox, go, Icon, PageSkeleton, Pill, SectionHeader, usd } from '../../ui';
import { slashDate } from '../../dates';

const STATE: Record<string, { word: string; tone: 'good' | 'info' | 'warn' | 'bad' | 'plain' }> = {
  draft: { word: 'Draft, not sent', tone: 'plain' }, sent: { word: 'Sent', tone: 'info' }, viewed: { word: 'Opened', tone: 'info' }, signed: { word: 'Signed', tone: 'good' },
  declined: { word: 'Declined', tone: 'bad' }, expired: { word: 'Expired', tone: 'bad' }, error: { word: 'Error', tone: 'bad' },
};
const canDraft = (r: Pick<SalesDealLite4a, 'lost' | 'stage' | 'agreementState'>) => !r.lost && !['signed', 'paid', 'onboarded'].includes(r.stage) && (!r.agreementState || r.agreementState === 'draft' || r.agreementState === 'none');

export default function SalesContracts() {
  const [d, setD] = useState<SalesView4a | null>(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const load = () => { setError(''); api<SalesView4a>('/sales?days=90').then(setD).catch((e) => setError(e.message)); };
  useEffect(load, []);
  if (error && !d) return <ErrorBox error={error} retry={load} />;
  if (!d) return <PageSkeleton kind="list" />;
  const all = [...new Map([...d.action, ...d.pipeline.stages.flatMap((s) => s.deals)].map((x) => [x.id, x])).values()];
  const find = q.trim().toLowerCase();
  const deals = find ? all.filter((x) => `${x.name} ${x.company} ${x.client}`.toLowerCase().includes(find)) : all;
  const ready = deals.filter((x) => canDraft(x)).sort((a, b) => (b.callDate || '').localeCompare(a.callDate || ''));
  const out = deals.filter((x) => !x.lost && x.agreementState && ['sent', 'viewed', 'declined', 'expired', 'error'].includes(x.agreementState) && !['signed', 'paid', 'onboarded'].includes(x.stage));
  const signed = deals.filter((x) => ['signed', 'paid', 'onboarded'].includes(x.stage));
  return (
    <div className="space-y-5">
      <Card className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent-ink"><Icon name="file" size={19} /></span>
          <div className="min-w-0 text-sm leading-snug">
            <div className="text-[15px] font-semibold text-fg">Contracts and agreements</div>
            <div className="text-fg-2">Pick a deal and press <span className="font-semibold">Draft contract</span>: the form fills from Close, makes a draft in Dulcy Sign, and nothing is sent until you send it there.</div>
          </div>
        </div>
        <label className="sm:w-64"><span className="sr-only">Find a deal</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a deal or company" className="min-h-11 w-full rounded-xl border border-line bg-surface px-3 text-[15px] text-fg outline-none focus:border-accent focus:ring-4 focus:ring-accent-soft" />
        </label>
      </Card>
      <Group title="Ready for a contract" icon="pen" rows={ready} empty="No open deal without a contract in the last 90 days." action />
      <Group title="Out for signature" icon="send" rows={out} empty="No contract waiting for a signature." />
      <Group title="Signed" icon="check" rows={signed} empty="No deal signed in the last 90 days." />
      <p className="text-xs text-muted">Deals with a call or an agreement in the last 90 days, from Sales Data and the contract records. A deal outside that window: open it from Needs action or Pipeline, or search it in Close first.</p>
    </div>
  );
}

function Group({ title, icon, rows, empty, action }: { title: string; icon: string; rows: SalesDealLite4a[]; empty: string; action?: boolean }) {
  return (
    <section>
      <SectionHeader title={title} icon={icon} right={<span className="text-xs text-muted">{rows.length}</span>} />
      {!rows.length ? <Card><Empty icon={icon} title={empty} /></Card> : (
        <Card className="overflow-hidden p-0">
          <ul className="divide-y divide-line">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 sm:flex-nowrap sm:px-5">
                <button onClick={() => go(`sales/${r.id}`)} className="group flex min-w-0 flex-1 basis-full items-center gap-2 text-left sm:basis-0">
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-[15px] font-semibold text-fg">{r.name}{r.company && <span className="font-normal text-muted"> · {r.company.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/.*$/, '')}</span>}</span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">
                      {r.agreementState && STATE[r.agreementState] && <Pill tone={STATE[r.agreementState].tone}>{STATE[r.agreementState].word}</Pill>}
                      <span>{r.stageLabel}</span>
                      {r.callDate && <span>· call {slashDate(r.callDate.slice(0, 10))}</span>}
                      {r.monthly ? <span className="tabular">· {usd(r.monthly)}/mo</span> : null}
                    </span>
                  </span>
                  <Icon name="chevronRight" size={16} className="shrink-0 text-faint group-hover:text-muted" />
                </button>
                {action && <Button tone="accent" icon="file" onClick={() => go(`sales/${r.id}/contract`)} className={cx('min-h-10 shrink-0 px-3 text-sm')}>Draft contract</Button>}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}
