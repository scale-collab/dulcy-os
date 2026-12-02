/**
 * Keep a bottom box attached to the top of the phone keyboard while typing (Alex 2026-12-02: "keep the bottom of the
 * page attached to the top of the keyboard so you can see the reply box"). On iPhone the keyboard does not shorten the
 * page: Safari slides the visible part (the visual viewport) up instead, so a box stuck to the page bottom ends up
 * under the keyboard. While a field inside the box has focus on a phone-size screen, the box is pinned with
 * position: fixed to the bottom of what is really visible (visualViewport.offsetTop + height), and follows every
 * keyboard move and pan; a same-height spacer holds its place in the page; the bottom menu hides (kb-open). When the
 * field loses focus, everything goes back as it was. Computers (wider than 767 px) are never touched.
 */
import { useEffect, type RefObject } from 'react';

const PHONE = '(max-width: 767px)';

export function useKeyboardDock(box: RefObject<HTMLElement | null>, active = true): void {
  useEffect(() => {
    const el = box.current;
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!el || !vv || !active) return;
    let spacer: HTMLDivElement | null = null;
    let docked = false;
    const root = document.documentElement;

    const place = () => {
      if (!docked) return;
      const h = el.offsetHeight;
      el.style.top = `${Math.max(0, Math.round(vv.offsetTop + vv.height - h))}px`;
      if (spacer) spacer.style.height = `${h}px`;
    };
    const dock = () => {
      if (docked || !window.matchMedia(PHONE).matches) return;
      docked = true;
      spacer = document.createElement('div');
      spacer.setAttribute('aria-hidden', 'true');
      spacer.style.height = `${el.offsetHeight}px`;
      el.parentElement?.insertBefore(spacer, el);
      Object.assign(el.style, { position: 'fixed', left: '0', right: '0', bottom: 'auto', margin: '0', zIndex: '40', transform: 'none' });
      root.classList.add('kb-open');
      place();
      // iOS settles the keyboard over a few frames: place it again as it does.
      requestAnimationFrame(place); window.setTimeout(place, 120); window.setTimeout(place, 350);
    };
    const undock = () => {
      if (!docked) return;
      docked = false;
      for (const k of ['position', 'left', 'right', 'bottom', 'top', 'margin', 'zIndex', 'transform'] as const) el.style[k] = '';
      spacer?.remove(); spacer = null;
      root.classList.remove('kb-open');
    };
    const isField = (t: EventTarget | null) => t instanceof HTMLElement && (t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && !['button', 'submit', 'checkbox', 'radio', 'file'].includes((t as HTMLInputElement).type)) || t.isContentEditable);
    const onIn = (e: FocusEvent) => { if (isField(e.target)) dock(); };
    // Focus moving to a button inside the box (Send, mic) keeps it docked; leaving the box undocks it.
    const onOut = (e: FocusEvent) => { if (!el.contains(e.relatedTarget as Node | null)) window.setTimeout(() => { if (!el.contains(document.activeElement)) undock(); }, 50); };
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : null;
    ro?.observe(el);
    el.addEventListener('focusin', onIn);
    el.addEventListener('focusout', onOut);
    vv.addEventListener('resize', place);
    vv.addEventListener('scroll', place);
    return () => {
      undock(); ro?.disconnect();
      el.removeEventListener('focusin', onIn); el.removeEventListener('focusout', onOut);
      vv.removeEventListener('resize', place); vv.removeEventListener('scroll', place);
    };
  }, [box, active]);
}
