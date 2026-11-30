// "Turn on desktop alerts" (Alex 2026-11-30: every kind this person has switched on under Notifications, not only replies). Shown
// on a computer when this person's desktop alerts are off, or on but not allowed in this browser yet. The click asks
// the browser (it only asks in answer to a click), then switches the alerts on for this person. desktopAlerts.ts does
// the rest (each item → a desktop notification; a click opens it).
import { useState } from 'react';
import { viewingAsMember } from '../api';
import { turnOnDesktopAlerts, useDesktopAlerts } from '../desktopAlerts';
import { Button, Card, Icon, showToast } from '../ui';

export function DesktopAlertsBanner() {
  const { supported, enabled, permission } = useDesktopAlerts();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [hidden, setHidden] = useState(() => { try { return sessionStorage.getItem('hq.desktopAlerts.hide') === '1'; } catch { return false; } });
  if (!supported || enabled === null || viewingAsMember() || hidden) return null;
  if (enabled && permission === 'granted') return null;
  const blocked = permission === 'denied';
  const on = async () => {
    setBusy(true); setNote('');
    try {
      const r = await turnOnDesktopAlerts();
      if (r === 'on') showToast({ text: 'Desktop alerts are on: everything you get pinged for shows on this computer.', tone: 'good' });
      else if (r === 'denied') setNote('The browser blocked notifications for HQ. Click the lock icon left of the address, set Notifications to Allow, reload, then try again.');
      else if (r === 'dismissed') setNote('Notifications were not allowed. Click again and choose Allow.');
    } catch (e) { setNote((e as Error).message); } finally { setBusy(false); }
  };
  const hide = () => { try { sessionStorage.setItem('hq.desktopAlerts.hide', '1'); } catch { /* private window */ } setHidden(true); };
  return (
    <div data-testid="desktop-alerts-banner"><Card className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center">
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-line bg-sunken text-fg-2"><Icon name="bell" size={18} /></span>
      <div className="min-w-0 flex-1">
        <div className="text-[15px] font-semibold text-fg">{enabled ? 'Allow desktop alerts on this computer' : 'Get desktop alerts on this computer'}</div>
        <div className="text-sm text-muted">{blocked ? 'Notifications are blocked for HQ in this browser: click the lock icon left of the address, set Notifications to Allow, then reload.' : 'While HQ is open on this computer, everything you get pinged for (Notifications) pops up on your screen. Click it to open it.'}</div>
        {note && <div className="mt-1 text-sm text-warn">{note}</div>}
      </div>
      <div className="flex shrink-0 gap-2">
        {!blocked && <Button tone="accent" icon="bell" onClick={() => void on()} disabled={busy}>{busy ? 'Turning on…' : 'Turn on desktop alerts'}</Button>}
        <Button tone="ghost" onClick={hide}>Not now</Button>
      </div>
    </Card></div>
  );
}
