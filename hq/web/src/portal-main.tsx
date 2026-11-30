import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import PortalApp from './portal/PortalApp';
import { softrRoute } from './portal/softrLinks';
import { startViewportGuard } from './viewportGuard';

// Keeps the bottom bar at the real bottom on iPhone (viewportGuard.ts).
startViewportGuard();

/** The portal's opaque key for a record (the server's opaque(): sha256("portal:" + id), base64url, 12 characters). */
async function opaqueKey(rec: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`portal:${rec}`)));
  let b = ''; for (const x of d) b += String.fromCharCode(x);
  return btoa(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 12);
}

/**
 * An old Softr link (portal.dulcy.io/campaign-calendar?modal=...recordId=rec..., /pipeline, ...) becomes
 * the portal's own route before the app starts (softrLinks.ts). A link that already has a #/route wins.
 */
async function openOldSoftrLink(): Promise<void> {
  const { pathname, search, hash } = window.location;
  if (hash.replace(/^#\/?/, '')) return;
  const route = softrRoute(pathname, search);
  if (route === null) return;
  let target = route;
  if (route.startsWith('campaign-rec/')) {
    try { target = `campaign/${await opaqueKey(route.slice('campaign-rec/'.length))}/review`; } catch { target = 'home'; }
  }
  window.history.replaceState(null, '', `/#/${target}`);
}

// The client portal's own entry (portal.html): only the portal screens are bundled here.
void openOldSoftrLink().finally(() => createRoot(document.getElementById('root')!).render(<StrictMode><PortalApp /></StrictMode>));
