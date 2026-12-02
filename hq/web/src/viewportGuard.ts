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
  // Pulling past the top or the end of the page (iOS rubber-band bounce) also makes the visual viewport
  // reach past the layout one for a moment: not the bug (Alex 2026-11-29: the bar dropped and lost its
  // labels when he scrolled past the last chat message). So: no gap while the page is bounced, and the gap
  // is only taken once scrolling has stopped.
  const bounced = () => {
    const max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    return window.scrollY < 0 || window.scrollY > max + 1;
  };
  // The keyboard (Alex 2026-12-02: on the phone the chat box went behind the keyboard, so he could not paste). iOS keeps
  // the layout viewport full height while the keyboard is up, so a box stuck above the bottom menu sits under the
  // keyboard. While it is open: --kb = its height and the class kb-open, and boxes with .vv-kb move up onto it (index.css).
  const setKeyboard = () => {
    const kb = vv.scale > 1.01 ? 0 : Math.max(0, Math.round(window.innerHeight - (vv.offsetTop + vv.height)));
    const open = kb > 120;
    root.style.setProperty('--kb', `${open ? kb : 0}px`);
    root.classList.toggle('kb-open', open);
  };
  const set = () => {
    setKeyboard();
    const gap = vv.scale > 1.01 || bounced() ? 0 : Math.max(0, Math.round(vv.offsetTop + vv.height - window.innerHeight));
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
  // While scrolling: only clear a gap at once (never add one mid-scroll); 200 ms after the last scroll, check.
  let t = 0;
  const onScroll = () => {
    setKeyboard();
    if (last && bounced()) { last = 0; root.style.setProperty('--vv-gap', '0px'); }
    window.clearTimeout(t); t = window.setTimeout(set, 200);
  };
  vv.addEventListener('resize', set);
  vv.addEventListener('scroll', onScroll);
  window.addEventListener('resize', set);
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('focusout', later);
  window.addEventListener('pageshow', later);
  document.addEventListener('visibilitychange', later);
  // A sheet or the call screen giving the page back (body overflow restored) is a class/style change.
  new MutationObserver(later).observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
  set();
}
