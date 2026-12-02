/**
 * Typing on a phone (Alex 2026-12-02: "keep the bottom of the page attached to the top of the keyboard so you can see
 * the reply box"). On iPhone the keyboard does not shorten the page: Safari slides the visible part (the visual
 * viewport) around instead, so a box stuck to the page bottom ends up under the keyboard, and two attempts to move just
 * the box (measuring the keyboard, then pinning the box) still left it hidden until he typed.
 *
 * So while a field in the reply box has focus on a phone-size screen, the whole chat column becomes ONE fixed screen
 * exactly the size of what is visible above the keyboard (visualViewport.offsetTop / height): the messages scroll
 * inside it and the reply box is its last row, so it is always on the keyboard, whatever iOS does with the page. It
 * follows every keyboard move for as long as it is open; the bottom menu hides (kb-open). When the box loses focus,
 * every style goes back exactly as it was. Computers (wider than 767 px) are never touched.
 */
import { useEffect, type RefObject } from 'react';

const PHONE = '(max-width: 767px)';

export function useKeyboardDock(box: RefObject<HTMLElement | null>, active = true, content?: RefObject<HTMLElement | null>, column?: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = box.current;
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!el || !vv || !active) return;
    const root = document.documentElement;
    const saved = new Map<HTMLElement, string | null>();
    let on = false; let frame = 0; let until = 0;
    const col = () => column?.current ?? el.parentElement;
    const keep = (x: HTMLElement | null | undefined, style: Record<string, string>) => {
      if (!x) return;
      if (!saved.has(x)) saved.set(x, x.getAttribute('style'));
      for (const [k, v] of Object.entries(style)) x.style.setProperty(k, v, 'important');
    };
    const size = () => {
      const c = col();
      if (!on || !c) return;
      c.style.setProperty('top', `${Math.round(vv.offsetTop)}px`, 'important');
      c.style.setProperty('height', `${Math.round(vv.height)}px`, 'important');
    };
    const toEnd = () => { const l = content?.current; if (l) l.scrollTop = l.scrollHeight; };
    const settle = () => {
      until = Date.now() + 1500;
      const tick = () => { size(); toEnd(); if (on && Date.now() < until) frame = requestAnimationFrame(tick); };
      cancelAnimationFrame(frame); frame = requestAnimationFrame(tick);
    };
    const enter = () => {
      if (on || !window.matchMedia(PHONE).matches) return;
      const c = col();
      if (!c) return;
      on = true;
      // A page wrapper with an animation, transform or filter (App's .anim-in page fade: "animation … both" keeps it in
      // effect) turns "fixed" into "fixed to that wrapper": the chat then sat one top-menu lower than the screen and the
      // box went under the keyboard (Alex's screenshot 2026-12-02 17:34). Switch those off while typing.
      for (let a = c.parentElement; a && a !== document.documentElement; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (cs.animationName !== 'none' || cs.transform !== 'none' || cs.filter !== 'none' || (cs as any).backdropFilter && (cs as any).backdropFilter !== 'none' || cs.perspective !== 'none' || /transform|filter|perspective/.test(cs.willChange) || /paint|layout|strict|content/.test(cs.contain)) {
          keep(a, { animation: 'none', transform: 'none', filter: 'none', 'backdrop-filter': 'none', '-webkit-backdrop-filter': 'none', perspective: 'none', 'will-change': 'auto', contain: 'none' });
        }
      }
      keep(c, { position: 'fixed', left: '0', right: '0', margin: '0', 'padding-left': '16px', 'padding-right': '16px', 'padding-top': '0', 'padding-bottom': '0', 'min-height': '0', 'z-index': '45', display: 'flex', 'flex-direction': 'column', overflow: 'hidden', background: 'var(--bg, #f6f5f1)' });
      // The agent row is "sticky below the top menu" (3.5 rem down); the menu is covered while typing, so the row would
      // leave that empty band at the top (Alex 2026-12-02 17:52). It sits at the top, under the phone's status bar.
      const head = c.firstElementChild as HTMLElement | null;
      if (head && head !== content?.current && head !== el) keep(head, { position: 'relative', top: 'auto', 'flex': '0 0 auto' });
      c.style.setProperty('padding-top', 'env(safe-area-inset-top)', 'important');
      keep(content?.current, { flex: '1 1 auto', 'min-height': '0', 'overflow-y': 'auto', 'overscroll-behavior': 'contain' });
      keep(el, { position: 'relative', bottom: 'auto', top: 'auto', transform: 'none', margin: '0', flex: '0 0 auto' });
      keep(document.body, { overflow: 'hidden' });
      root.classList.add('kb-open');
      size(); toEnd(); settle();
    };
    const leave = () => {
      if (!on) return;
      on = false; cancelAnimationFrame(frame);
      for (const [x, s] of saved) { if (s) x.setAttribute('style', s); else x.removeAttribute('style'); }
      saved.clear();
      root.classList.remove('kb-open');
      // Back to the page: the end of the conversation, as before typing.
      window.scrollTo({ top: (document.scrollingElement ?? document.documentElement).scrollHeight });
    };
    const isField = (t: EventTarget | null) => t instanceof HTMLElement && (t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && !['button', 'submit', 'checkbox', 'radio', 'file'].includes((t as HTMLInputElement).type)) || t.isContentEditable);
    const onIn = (e: FocusEvent) => { if (isField(e.target)) enter(); };
    // Focus moving to a button inside the box (Send, mic) keeps it; leaving the box ends it.
    const onOut = () => { window.setTimeout(() => { if (!el.contains(document.activeElement)) leave(); }, 80); };
    const onResize = () => { if (on) settle(); };
    el.addEventListener('focusin', onIn);
    el.addEventListener('focusout', onOut);
    vv.addEventListener('resize', onResize);
    vv.addEventListener('scroll', size);
    return () => {
      leave();
      el.removeEventListener('focusin', onIn); el.removeEventListener('focusout', onOut);
      vv.removeEventListener('resize', onResize); vv.removeEventListener('scroll', size);
    };
  }, [box, active, content, column]);
}
