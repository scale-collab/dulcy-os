/**
 * Phone app shell (Alex, 2026-12-08: "the bottom bar that's supposed to stay attached to the bottom" kept floating
 * mid-screen when he scrolled up). On a phone the page no longer scrolls the window: the screen is a fixed frame
 * (top bar · #scroller · bottom bar) and only #scroller scrolls, so iOS's stale layout height can never move the bar.
 * Computers still scroll the window. These helpers read and move whichever one is scrolling.
 */
const isShell = (el: HTMLElement | null): el is HTMLElement => {
  if (!el) return false;
  const o = getComputedStyle(el).overflowY;
  return o === 'auto' || o === 'scroll';
};

/** The scrolling element on screen: #scroller on a phone, else the document. */
export function scrollEl(): HTMLElement {
  const s = typeof document === 'undefined' ? null : document.getElementById('scroller');
  return isShell(s) ? s : ((document.scrollingElement ?? document.documentElement) as HTMLElement);
}

/** Where scroll events fire: #scroller on a phone, else window. */
export function scrollTarget(): HTMLElement | Window {
  const s = document.getElementById('scroller');
  return isShell(s) ? s : window;
}

export const scrollY = (): number => (scrollTarget() === window ? window.scrollY : scrollEl().scrollTop);
export const viewH = (): number => (scrollTarget() === window ? window.innerHeight : scrollEl().clientHeight);

export function scrollToY(top: number, smooth = false): void {
  const t = scrollTarget();
  const opts: ScrollToOptions = { top, behavior: smooth ? 'smooth' : 'auto' };
  if (t === window) window.scrollTo(opts); else (t as HTMLElement).scrollTo(opts);
}
