// Content → Stats (Alex 2026-12-05): "on the content screen I should be able to see the stats of posts", and the
// best-performing videos in the space. Both channels' latest videos with views (YouTube's public feeds), each channel's
// average and best / weakest, and the most viewed creator videos of the last 30 days. Sienna reads the same numbers.
import { useCallback, useEffect, useState } from 'react';
import { api, type ContentPerformance, type PerfVideo } from '../../api';
import { Card, cx, ErrorBox, ExtLink, IconButton, PageSkeleton, Pill, SectionHeader, timeAgo } from '../../ui';

const n = (x: number) => x.toLocaleString('en-US');
const md = (ymd: string) => (/^\d{4}-\d{2}-\d{2}/.test(ymd) ? `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}` : '');

function Row({ v, tag, who }: { v: PerfVideo; tag?: 'best' | 'weak'; who?: boolean }) {
  return (
    <li className="flex items-center gap-3 py-2">
      <span className="tabular w-12 shrink-0 text-xs text-muted">{md(v.published)}</span>
      <div className="min-w-0 flex-1">
        <ExtLink href={v.url} className="block truncate text-sm font-medium text-fg">{v.title}</ExtLink>
        {who && <p className="truncate text-xs text-muted">{v.creator}{v.raw ? ' · Raw topics' : ''}</p>}
      </div>
      {tag === 'best' && <Pill tone="good">Top</Pill>}
      {tag === 'weak' && <Pill tone="warn">Low</Pill>}
      <span className="tabular w-16 shrink-0 text-right text-sm font-semibold text-fg-2">{n(v.views)}</span>
    </li>
  );
}

export default function ContentPerformanceView() {
  const [d, setD] = useState<ContentPerformance | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback((refresh = false) => {
    setBusy(true); setError('');
    api<ContentPerformance>(`/content/performance${refresh ? '?refresh=1' : ''}`).then(setD).catch((e) => setError(e.message)).finally(() => setBusy(false));
  }, []);
  useEffect(() => load(), [load]);
  if (error) return <ErrorBox error={error} retry={() => load()} />;
  if (!d) return <PageSkeleton kind="list" />;
  return (
    <div className="space-y-8">
      <div className="grid gap-4 lg:grid-cols-2">
        {d.channels.map((c) => {
          const best = new Set(c.best.map((v) => v.url)); const weak = new Set(c.worst.map((v) => v.url));
          return (
            <Card key={c.name} className="p-4">
              <SectionHeader title={c.name} icon="stats"
                right={<span className="tabular text-xs text-muted">avg {n(c.average)} · median {n(c.median)} views</span>} />
              {c.failed ? <p className="mt-2 text-sm text-warn">YouTube didn't answer ({c.failed}). Try Refresh.</p> : (
                <ul className="mt-1 divide-y divide-line">
                  {c.videos.map((v) => <Row key={v.url} v={v} tag={best.has(v.url) ? 'best' : weak.has(v.url) ? 'weak' : undefined} />)}
                </ul>
              )}
            </Card>
          );
        })}
      </div>
      <Card className="p-4">
        <SectionHeader title="Top in your space, last 30 days" icon="activity"
          right={<span className="text-xs text-muted">The creators Sienna watches</span>} />
        {d.space.length ? <ul className="mt-1 divide-y divide-line">{d.space.map((v) => <Row key={v.url} v={v} who />)}</ul>
          : <p className="mt-2 text-sm text-muted">No creator videos read yet.</p>}
      </Card>
      <div className="flex items-center gap-2 text-xs text-muted">
        <IconButton icon="refresh" label="Refresh stats" onClick={() => load(true)} className={cx('border border-line bg-surface', busy && '[&_svg]:animate-spin')} />
        <span>Views from YouTube's public channel feeds (latest 15 videos per channel), read {timeAgo(d.readAt) || 'just now'}; kept 1 hour. Top = best 3, Low = weakest 3 (videos under 2 days old not ranked). Sienna uses the same numbers when she picks ideas.{d.failed.length ? ` Not read: ${d.failed.join(', ')}.` : ''}</span>
      </div>
    </div>
  );
}
