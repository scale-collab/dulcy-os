// Chat scroll like iMessage / ChatGPT (Alex 2026-12-01, on the phone: "opening a thread shows the TOP of the
// conversation"). The chat page scrolls the window (the top menu and the reply box are sticky), so:
//   - a chat opens at its newest message (the bottom of the page), after the messages, cards and images render;
//   - while you are at the bottom it stays there as anything grows (a new message, the typing line, an image that
//     loads late, a card): a ResizeObserver on the message list scrolls again after every layout change;
//   - once you scroll up to read, nothing moves; when something new comes in, "↓ New messages" shows;
//   - your own message always takes you back to the bottom.
// The reply box sits after the list in the page, so the bottom of the page is the last message just above it.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Within this many px of the end counts as "at the bottom" (a finger never lands on exactly 0). */
export const NEAR_BOTTOM_PX = 120;

/** Pixels between what is on screen and the end of the page. */
export function gapToBottom(): number {
  const el = document.scrollingElement ?? document.documentElement;
  return el.scrollHeight - (window.scrollY + window.innerHeight);
}

export function useStickToBottom(list: RefObject<HTMLElement | null>, resetKey: string) {
  const stuck = useRef(true);
  const [unseen, setUnseen] = useState(false);
  // While our own smooth scroll runs, its in-between positions are not the person scrolling up.
  const ownUntil = useRef(0);

  const toBottom = useCallback((smooth = false) => {
    stuck.current = true; setUnseen(false);
    const el = document.scrollingElement ?? document.documentElement;
    if (smooth) ownUntil.current = Date.now() + 900;
    window.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  // A new chat on screen: start at the bottom, before the first paint, and again on the next frames (fonts, cards).
  useLayoutEffect(() => {
    stuck.current = true; setUnseen(false);
    toBottom();
    const a = requestAnimationFrame(() => { if (stuck.current) toBottom(); });
    const b = window.setTimeout(() => { if (stuck.current) toBottom(); }, 250);
    return () => { cancelAnimationFrame(a); window.clearTimeout(b); };
  }, [resetKey, toBottom]);

  // The person scrolling: up = leave it where it is; back near the end = stick again.
  useEffect(() => {
    const onScroll = () => {
      if (Date.now() < ownUntil.current) return;
      const near = gapToBottom() <= NEAR_BOTTOM_PX;
      stuck.current = near;
      if (near) setUnseen(false);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Anything in the list grows (a message, streamed text, an image or card rendering late): follow it, or flag it.
  useEffect(() => {
    const el = list.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let last = el.getBoundingClientRect().height;
    const ro = new ResizeObserver(() => {
      const h = el.getBoundingClientRect().height;
      const grew = h > last + 1; last = h;
      if (stuck.current) toBottom();
      else if (grew) setUnseen(true);
    });
    ro.observe(el);
    // Images inside the list finishing late (iOS lays them out after load) also re-stick.
    const onLoad = (e: Event) => { if ((e.target as HTMLElement)?.tagName === 'IMG' && stuck.current) toBottom(); };
    el.addEventListener('load', onLoad, true);
    return () => { ro.disconnect(); el.removeEventListener('load', onLoad, true); };
  }, [list, toBottom]);

  return { unseen, toBottom, isStuck: () => stuck.current };
}
