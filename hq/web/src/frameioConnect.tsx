// Connect Frame.io (owner, 2026-12-07): the Content Center's Frame.io work (Sync Frame.io, the OpusClip share links) runs
// in the engine instead of n8n. One button: Adobe's sign-in. The token stays sealed on the server.
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { Button, Card, Icon, Pill, SectionHeader, showToast, timeAgo } from './ui';

interface FrameioStatus { available: boolean; connected: boolean; account: string | null; connectedBy: string | null; connectedAt: string | null; engine: boolean; opusclip: boolean }

export function FrameioConnect({ readOnly }: { readOnly: boolean }) {
  const [s, setS] = useState<FrameioStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { api<FrameioStatus>('/frameio/status').then((x) => { setS(x); setError(''); }).catch((e) => setError(e.message)); }, []);
  useEffect(load, [load]);
  // Adobe's redirect back lands here with a notice or an error.
  useEffect(() => {
    const q = new URLSearchParams(window.location.hash.split('?')[1] ?? '');
    const msg = q.get('notice') ?? q.get('error');
    if (!msg || !q.get('frameio')) return;
    if (q.get('notice')) showToast({ text: msg, tone: 'good' });
    else { setError(`Frame.io did not connect: ${msg}`); showToast({ text: `Frame.io did not connect: ${msg}`, tone: 'plain' }); }
  }, []);
  const disconnect = async () => {
    setBusy(true);
    try { await api('/frameio/disconnect', { body: {} }); load(); showToast({ text: 'Frame.io disconnected', tone: 'plain' }); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Card className="p-5" label="Frame.io">
      <SectionHeader title="Frame.io and OpusClip" icon="film" right={s ? <Pill tone={s.connected ? 'good' : 'plain'}>{s.connected ? 'Connected' : 'Not connected'}</Pill> : null} />
      <p className="mt-2 text-sm text-muted">The Content Center's Sync Frame.io, full-video edit and short clips run in the engine. Nothing is posted.</p>
      {s?.connected && <p className="mt-2 text-sm text-fg">{s.account} · connected {timeAgo(s.connectedAt)}</p>}
      {s && <p className="mt-2 text-sm text-muted">OpusClip key: {s.opusclip ? 'set' : 'not set (OPUSCLIP_API_KEY)'} · Engine path: {s.engine ? 'on' : 'off (CONTENT_ENGINE=on), n8n still runs these'}</p>}
      {s && !s.available && <p className="mt-2 text-sm text-muted">Frame.io is not set up on the server yet (FRAMEIO_CLIENT_ID / FRAMEIO_CLIENT_SECRET).</p>}
      {error && <p role="alert" className="mt-2 text-sm font-medium text-bad">{error}</p>}
      {s?.available && !readOnly && (
        <div className="mt-3 flex gap-2">
          {s.connected
            ? <Button icon="x" disabled={busy} onClick={() => void disconnect()}>Disconnect</Button>
            : <Button tone="accent" icon="film" onClick={() => { window.location.href = '/hq/api/frameio/connect'; }}>Connect Frame.io<Icon name="external" size={14} /></Button>}
        </div>
      )}
    </Card>
  );
}
