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

export function useKeyboardDock(box: RefObject<HTMLElement | null>, active = true, content?: RefObject<HTMLElement | null>): void {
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
      settle();
    };
    // iOS slides the keyboard up and pans the page for ~0.5-1 s after the tap (Alex 2026-12-02: the box only showed once
    // he started typing). Re-place every frame for 1.2 s, then line the last messages up right above the box (no gap).
    let until = 0; let frame = 0;
    const settle = () => {
      until = Date.now() + 1200;
      const tick = () => { place(); if (Date.now() < until && docked) frame = requestAnimationFrame(tick); else align(); };
      cancelAnimationFrame(frame); frame = requestAnimationFrame(tick);
      window.setTimeout(align, 450);
    };
    const align = () => {
      const list = content?.current;
      if (!docked || !list) return;
      const boxTop = vv.offsetTop + vv.height - el.offsetHeight;
      // The last message (the list itself can be taller than its messages: it fills the screen).
      const last = (list.lastElementChild as HTMLElement | null) ?? list;
      const gap = boxTop - 12 - last.getBoundingClientRect().bottom;
      // Content ends above the box (a blank gap) or under it: scroll by the difference so it ends right above the box.
      if (Math.abs(gap) > 8) window.scrollBy(0, -gap);
      place();
    };
    const undock = () => {
      if (!docked) return;
      docked = false;
      cancelAnimationFrame(frame);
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
    const onResize = () => { if (docked) settle(); };
    el.addEventListener('input', place);
    vv.addEventListener('resize', onResize);
    vv.addEventListener('scroll', place);
    return () => {
      undock(); ro?.disconnect();
      el.removeEventListener('focusin', onIn); el.removeEventListener('focusout', onOut);
      el.removeEventListener('input', place); vv.removeEventListener('resize', onResize); vv.removeEventListener('scroll', place);
    };
  }, [box, active, content]);
}
