// Money needs Google sign-in (MONEY_REQUIRES_GOOGLE, Alex 2026-11-28 for Plaid's security review). The server
// answers 403 { error: 'sign in with Google to see money', moneyLock } to a password session on every money
// route; this card replaces the money pages (Finances, Sales, the agency numbers on Clients).
import { useState } from 'react';
import { api, type MoneyLock } from '../api';
import { Button, Card, Icon, PageTitle } from '../ui';

/** Sign out, then straight into Google sign-in (the session that comes back can see money). */
async function signOutToGoogle(google: boolean) {
  try { await api('/auth/logout', { body: {} }); } catch { /* signed out anyway */ }
  if (google) window.location.href = '/hq/api/auth/google/start';
  else { window.location.hash = '#/login'; window.location.reload(); }
}

export function MoneyGoogleCard({ lock }: { lock: MoneyLock }) {
  const [busy, setBusy] = useState(false);
  const google = lock === 'google';
  return (
    <Card className="mb-4">
      <div className="flex items-start gap-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent-ink"><Icon name="lock" size={19} /></span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold text-fg">Finances need Google sign-in (2-step).</h2>
          <p className="mt-1 text-sm text-fg-2">
            {google
              ? 'Sign out and use Sign in with Google.'
              : "Google sign-in isn't set up on this server yet, so money pages stay locked. Set up Google sign-in first (HQ_GOOGLE_CLIENT_ID and HQ_GOOGLE_CLIENT_SECRET), then sign out and use Sign in with Google."}
          </p>
          <div className="mt-3">
            <Button tone="primary" icon="shield" disabled={busy} onClick={() => { setBusy(true); void signOutToGoogle(google); }}>
              {google ? 'Sign out and sign in with Google' : 'Sign out'}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}

/** A whole money page (Finances, Sales) when the session cannot see money. */
export default function MoneyGooglePage({ title, lock }: { title: string; lock: MoneyLock }) {
  return <><PageTitle title={title} sub="Money pages are protected by Google 2-step verification." /><MoneyGoogleCard lock={lock} /></>;
}
