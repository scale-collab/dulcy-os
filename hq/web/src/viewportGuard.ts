/**
 * The bottom bar stuck mid-screen on iPhone (Alex 2026-11-28 after a voice call, again 2026-11-29 on Today).
 * After the keyboard, a call screen or a sheet that locks the page, iOS Safari can keep a stale, shorter
 * layout viewport: `position: fixed; bottom: 0` (and `sticky` bars) then sit at that old bottom edge, mid-
 * screen, with the page showing below. The one-time scroll nudge after a call was not enough.
 *
 * Guard, for the whole app: whenever the visual viewport (what is really on screen) reaches further down
 * than the layout viewport (window.innerHeight), the gap goes into the CSS variable --vv-gap, and the bars
 * with `.vv-shift` move down by it (index.css), so they sit at the real bottom at once. It also nudges the
 * scroll by 1 px once per gap, which usually makes iOS re-measure (then the gap is 0 and nothing moves).
 * Only moves bars down, never up (with the keyboard open the visual viewport is shorter: no change), and
 * not while zoomed in. Computers never have a gap.
 */
export function startViewportGuard(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  let last = 0; let nudged = false;
  const set = () => {
    const gap = vv.scale > 1.01 ? 0 : Math.max(0, Math.round(vv.offsetTop + vv.height - window.innerHeight));
    const use = gap > 2 ? gap : 0;
    if (use !== last) { last = use; root.style.setProperty('--vv-gap', `${use}px`); }
    if (use && !nudged) {
      nudged = true;
      const y = window.scrollY;
      window.scrollTo(window.scrollX, y > 0 ? y - 1 : y + 1); window.scrollTo(window.scrollX, y);
    }
    if (!use) nudged = false;
  };
  const later = () => { set(); window.setTimeout(set, 350); };
  vv.addEventListener('resize', set);
  vv.addEventListener('scroll', set);
  window.addEventListener('resize', set);
  window.addEventListener('scroll', set, { passive: true });
  window.addEventListener('focusout', later);
  window.addEventListener('pageshow', later);
  document.addEventListener('visibilitychange', later);
  // A sheet or the call screen giving the page back (body overflow restored) is a class/style change.
  new MutationObserver(later).observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
  set();
}
