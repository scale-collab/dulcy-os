// Connect Gmail (owner, 2026-11-30): every agent reads Alex's mailbox in his own chats; Ada, Cole, Echo and Atlas draft emails he sends
// with a tap. One button: Google's consent screen (gmail.readonly + gmail.send). The token stays sealed on the server.
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { Button, Card, Icon, Pill, SectionHeader, showToast, timeAgo } from './ui';

interface GmailStatus { available: boolean; connected: boolean; email: string | null; scopes: string[]; connectedBy: string | null; connectedAt: string | null }

export function GmailConnect({ readOnly }: { readOnly: boolean }) {
  const [s, setS] = useState<GmailStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { api<GmailStatus>('/gmail/status').then((x) => { setS(x); setError(''); }).catch((e) => setError(e.message)); }, []);
  useEffect(load, [load]);
  // Google's redirect back lands here with a notice or an error.
  useEffect(() => {
    const q = new URLSearchParams(window.location.hash.split('?')[1] ?? '');
    // Every result of a Gmail connect is shown (2026-11-30: "Google did not accept the connection." has no "Gmail" in it
    // and was hidden, so a failed connect looked fine). A failure stays on the card until the next try.
    const msg = q.get('notice') ?? q.get('error');
    if (!msg || !(q.get('gmail') || /gmail/i.test(msg))) return;
    if (q.get('notice')) showToast({ text: msg, tone: 'good' });
    else { setError(`Gmail did not connect: ${msg}`); showToast({ text: `Gmail did not connect: ${msg}`, tone: 'plain' }); }
  }, []);
  const disconnect = async () => {
    setBusy(true);
    try { setS(await api<GmailStatus>('/gmail/disconnect', { body: {} })); showToast({ text: 'Gmail disconnected', tone: 'plain' }); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Card className="p-5" label="Gmail">
      <SectionHeader title="Your Gmail" icon="mail" right={s ? <Pill tone={s.connected ? 'good' : 'plain'}>{s.connected ? 'Connected' : 'Not connected'}</Pill> : null} />
      <p className="mt-2 text-sm text-muted">Every agent can read and search your Gmail in your own chats. Ada, Cole, Echo and Atlas can draft replies. Nothing is sent until you tap Send on the draft.</p>
      {s?.connected && <p className="mt-2 text-sm text-fg">{s.email} · {s.scopes.join(', ')} · connected {timeAgo(s.connectedAt)}</p>}
      {s && !s.available && <p className="mt-2 text-sm text-muted">Google is not set up on the server yet (GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET, or the sign-in HQ_GOOGLE_CLIENT_ID / HQ_GOOGLE_CLIENT_SECRET).</p>}
      {error && <p role="alert" className="mt-2 text-sm font-medium text-bad">{error}</p>}
      {s?.available && !readOnly && (
        <div className="mt-3 flex gap-2">
          {s.connected
            ? <Button icon="x" disabled={busy} onClick={() => void disconnect()}>Disconnect</Button>
            : <Button tone="accent" icon="mail" onClick={() => { window.location.href = '/hq/api/gmail/connect'; }}>Connect Gmail<Icon name="external" size={14} /></Button>}
        </div>
      )}
    </Card>
  );
}
