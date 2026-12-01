// Reactions on chat messages (Alex 2026-11-30: "react to chats with emojis ... yes, no, maybe so"). Computer: on hover,
// a smiley and a reply arrow beside the message, vertically centered ("like ChatGPT", same day); the smiley opens the
// row ❤️ 👍 👎 ‼️ 😂 ✅ and + opens more. Phone: a long-press opens a sheet with the same, and Reply (a side thread). Reactions
// show under the message with counts; tap one again to remove yours. The agent reads them next turn as feedback
// (👍 / ✅ = yes, 👎 = no). A reaction never approves a send or spend: that stays the tap on the card.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type TouchEvent } from 'react';
import { createPortal } from 'react-dom';
import { api, type ChatReaction } from '../api';
import { cx, Icon } from '../ui';

/** How long the buttons stay after the pointer leaves the message and its buttons (ms). */
export const HIDE_DELAY_MS = 350;
export const QUICK_REACTIONS = ['❤️', '👍', '👎', '‼️', '😂', '✅'];
/** The picker: "maybe" first (Alex: "yes, no, maybe so"), then common ones. */
export const MORE_REACTIONS = ['🤔', '🙏', '🔥', '👀', '❓', '🎉', '💯', '🙌', '👏', '🚀', '😮', '😢', '😅', '🤝', '💪', '⏳', '📌', '💡', '⚠️', '❌', '🟢', '🟡', '🔴', '⭐'];
const LABEL: Record<string, string> = { '👍': 'Yes', '✅': 'Yes, go ahead', '👎': 'No', '🤔': 'Maybe', '❤️': 'Love it', '‼️': 'Important', '😂': 'Funny' };
export const reactionLabel = (e: string) => LABEL[e] ?? e;

/** Add or remove (tap again) this person's emoji. The server answers with the message's reactions. */
export async function toggleReaction(messageId: number, emoji: string): Promise<ChatReaction[]> {
  const r = await api<{ on: boolean; reactions: ChatReaction[] }>(`/chat/messages/${messageId}/react`, { body: { emoji } });
  return r.reactions;
}
/** The same toggle on the screen at once (before the server answers). Pure. */
export function toggledLocally(list: ChatReaction[] | undefined, emoji: string, me: string): ChatReaction[] {
  const out = (list ?? []).map((r) => ({ ...r, by: [...r.by] }));
  const i = out.findIndex((r) => r.emoji === emoji);
  if (i < 0) return [...out, { emoji, count: 1, mine: true, by: [me] }];
  const r = out[i];
  if (r.mine) { r.count--; r.mine = false; r.by = r.by.filter((b) => b !== me); return r.count > 0 ? out : out.filter((_, j) => j !== i); }
  r.count++; r.mine = true; r.by.push(me); return out;
}

/** The reactions under a message: emoji + count; yours are highlighted; tap to add yours or take it back. */
export function ReactionPills({ items, onToggle, align = 'left' }: { items?: ChatReaction[]; onToggle?: (emoji: string) => void; align?: 'left' | 'right' }) {
  if (!items?.length) return null;
  return (
    <div className={cx('mt-1.5 flex flex-wrap gap-1', align === 'right' && 'justify-end')} data-testid="reactions">
      {items.map((r) => (
        <button key={r.emoji} type="button" disabled={!onToggle} onClick={() => onToggle?.(r.emoji)} aria-pressed={r.mine}
          title={`${reactionLabel(r.emoji)}${r.by.length ? ` · ${r.by.join(', ')}` : ''}`}
          aria-label={`${reactionLabel(r.emoji)}: ${r.count}${r.mine ? ', yours. Tap to remove' : ''}`}
          className={cx('inline-flex h-7 items-center gap-1 rounded-full border px-2 text-sm leading-none transition anim-fade disabled:cursor-default',
            r.mine ? 'border-accent bg-accent-soft text-accent-ink' : 'border-line bg-surface text-fg-2 hover:border-line-strong')}>
          <span aria-hidden="true">{r.emoji}</span><span className="tabular text-xs font-semibold">{r.count}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * Copy (Alex 2026-12-01: "I can't copy my own message or the agents' on my phone"): the plain text of a message to the
 * clipboard. navigator.clipboard first; an old Safari or a page without it uses a hidden box + execCommand. True = copied.
 */
export async function copyText(text: string): Promise<boolean> {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* fall back */ }
  try {
    const box = document.createElement('textarea');
    box.value = text; box.setAttribute('readonly', ''); box.style.position = 'fixed'; box.style.top = '-1000px'; box.style.opacity = '0';
    document.body.appendChild(box); box.select(); box.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy'); box.remove(); return ok;
  } catch { return false; }
}

/** The text a person sees in a message (the element marked data-copy-text), else the raw text given. */
export function messageText(box: HTMLElement | null, fallback = ''): string {
  const el = box?.querySelector<HTMLElement>('[data-copy-text]');
  const seen = (el?.innerText ?? el?.textContent ?? '').trim();
  return seen || fallback.trim();
}

/** A touch screen with no mouse (a phone): where bubbles are not selectable until "Select text". */
const touchOnly = () => { try { return window.matchMedia('(hover: none) and (pointer: coarse)').matches; } catch { return false; } };

/** Select a message's text (phone: "Select text" in the sheet), so the phone's own handles and Copy show. */
function selectText(box: HTMLElement | null) {
  const el = box?.querySelector<HTMLElement>('[data-copy-text]'); const sel = window.getSelection();
  if (!el || !sel) return;
  const r = document.createRange(); r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r);
}

/**
 * Long-press on a phone (a small buzz). A move cancels it, so scrolling never opens the bar. iPhone (2026-12-01): a
 * bubble is not selectable on a touch screen (index.css [data-msg-box]: user-select none, no touch callout), so a
 * long-press shows only our sheet, never iOS's own highlight and Copy / Look Up bar. "Select text" in the sheet makes
 * that one message selectable (data-selecting) until a tap elsewhere; while it is, a long-press is left to the phone.
 */
function useLongPress(onLong: () => void, box: { current: HTMLElement | null }, selecting = false, ms = 420) {
  const timer = useRef<number | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const clear = () => { if (timer.current !== null) window.clearTimeout(timer.current); timer.current = null; start.current = null; };
  useEffect(() => clear, []);
  return {
    onTouchStart: (e: TouchEvent) => {
      if ((e.target as HTMLElement).closest('button, a, input, textarea, [data-no-longpress]')) return;
      if (selecting) return; // "Select text" is on: the phone's own handles and Copy work on this message
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.anchorNode && box.current?.contains(sel.anchorNode)) return;
      start.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      fired.current = false;
      timer.current = window.setTimeout(() => {
        timer.current = null; fired.current = true;
        // A highlight the phone may have started anyway is dropped: only our sheet shows.
        try { const s = window.getSelection(); if (s && !s.isCollapsed && s.anchorNode && box.current?.contains(s.anchorNode)) s.removeAllRanges(); } catch { /* no selection API */ }
        try { navigator.vibrate?.(10); } catch { /* no vibration */ }
        onLong();
      }, ms);
    },
    onTouchMove: (e: TouchEvent) => {
      const s = start.current; if (!s) return;
      if (Math.abs(e.touches[0].clientX - s.x) > 10 || Math.abs(e.touches[0].clientY - s.y) > 10) clear();
    },
    // The finger lifting after the sheet opened must not count as a tap on the sheet's backdrop (it closed it at once).
    onTouchEnd: (e: TouchEvent) => { if (fired.current) { fired.current = false; if (e.cancelable) e.preventDefault(); } clear(); },
    onTouchCancel: clear,
  };
}

/**
 * A message with its action bar: on a computer it shows on hover (or keyboard focus), on a phone on a long-press.
 * onReact: an emoji was picked; onReply: open the thread (left out inside a thread).
 */
export function MessageActions({ children, head, align = 'left', place = 'beside', onReact, onReply, copy, label, className }: {
  children: ReactNode;
  /** Shown above the bubble (author · time). Part of the hover area, but the buttons center on the bubble, not on it. */
  head?: ReactNode;
  align?: 'left' | 'right';
  /** beside = next to the message (the chat); inside = on its edge, for a narrow panel with no room beside it (a thread). */
  place?: 'beside' | 'inside';
  onReact?: (emoji: string) => void; onReply?: () => void; label: string; className?: string;
  /** The message's raw text: Copy is on every message (2026-12-01). It copies what is on screen (data-copy-text), else this. */
  copy?: string;
}) {
  const [open, setOpen] = useState(false);
  const [picker, setPicker] = useState(false);
  const [row, setRow] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  // Hover (computer, 2026-11-30: "they disappear when the mouse moves toward them"): one hover area holds the message AND
  // the buttons (they are inside it, joined to the bubble by a padding bridge, no gap), and leaving it hides them only
  // after a short delay, so a slightly crooked path from the message to a button never loses them.
  const [hot, setHot] = useState(false);
  const hideTimer = useRef<number | null>(null);
  const clearHide = () => { if (hideTimer.current !== null) window.clearTimeout(hideTimer.current); hideTimer.current = null; };
  useEffect(() => clearHide, []);
  const enter = (e: ReactPointerEvent) => { if (e.pointerType === 'touch') return; clearHide(); setHot(true); };
  const leave = (e: ReactPointerEvent) => { if (e.pointerType === 'touch') return; clearHide(); hideTimer.current = window.setTimeout(() => { hideTimer.current = null; setHot(false); }, HIDE_DELAY_MS); };
  // A long-press (phone) opens a sheet from the bottom: big reactions, more, and Reply in thread.
  // "Select text" (phone): only this message becomes selectable, until a tap elsewhere (2026-12-01).
  const [selecting, setSelecting] = useState(false);
  useEffect(() => {
    if (!selecting) return;
    const away = (e: Event) => {
      if (box.current?.contains(e.target as Node)) return;
      setSelecting(false);
      try { const s = window.getSelection(); if (s?.anchorNode && box.current?.contains(s.anchorNode)) s.removeAllRanges(); } catch { /* no selection API */ }
    };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [selecting]);
  const lp = useLongPress(() => { setPicker(false); setCopied(false); setOpen(true); }, box, selecting);
  // Copy: the button says "Copied" for a moment; in the phone sheet, the sheet then closes.
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);
  useEffect(() => () => { if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current); }, []);
  const doCopy = async (closeAfter = false) => {
    const ok = await copyText(messageText(box.current, copy));
    if (!ok) return;
    setCopied(true);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => { copiedTimer.current = null; setCopied(false); if (closeAfter) setOpen(false); }, closeAfter ? 700 : 1500);
  };
  const canCopy = copy !== undefined;
  useEffect(() => {
    if (!open && !picker && !row) return;
    const away = (e: Event) => { const t = e.target as Node; if (!box.current?.contains(t) && !sheet.current?.contains(t)) { setOpen(false); setPicker(false); setRow(false); } };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); setPicker(false); setRow(false); } };
    document.addEventListener('pointerdown', away); window.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', away); window.removeEventListener('keydown', key); };
  }, [open, picker, row]);
  if (!onReact && !onReply && !canCopy) return <div className={className}>{head}{children}</div>;
  const pick = (e: string) => { setOpen(false); setPicker(false); setRow(false); onReact?.(e); };
  // The row opens toward the room: beside an agent's message to the right, beside yours to the left; inside, the other way.
  const anchor = (align === 'right') === (place === 'inside') ? 'left-0' : 'right-0';
  const shown = picker;
  return (
    <div ref={box} className={cx('group/msg relative rounded-2xl transition', open && 'ring-2 ring-accent-soft', className)} {...lp}
      data-msg-box="" data-selecting={selecting ? 'true' : undefined}
      onPointerEnter={enter} onPointerLeave={leave} data-hot={hot ? 'true' : undefined}
      // A touch long-press must not open the phone's own menu (Android's contextmenu); a mouse right-click stays the browser's.
      onContextMenu={open || (!selecting && touchOnly()) ? (e) => e.preventDefault() : undefined}>
      {head}
      {/* The buttons center on the bubble itself (2026-11-30: they sat too high, centered on author line + bubble). */}
      <div className="relative" data-testid="msg-bubble">
      {children}
      {/*
        Computer (Alex 2026-11-30, "like ChatGPT"): on hover, a small smiley and a reply arrow BESIDE the message,
        vertically centered on the bubble (to its right; an own message sits at the right edge, so its buttons sit just
        left of it). The smiley opens the emoji row (❤️ 👍 👎 ‼️ 😂 ✅) and + opens more. The toolbar's padding touches the
        bubble (a bridge: no gap where the pointer leaves the hover area).
      */}
      <div role="toolbar" aria-label={`${onReact || onReply ? 'React, reply or copy' : 'Copy'} ${label}`} data-testid="msg-actions" data-open={shown || row ? 'true' : undefined}
        className={cx('absolute top-1/2 z-20 hidden -translate-y-1/2 items-center gap-0.5 transition-opacity duration-150 sm:flex',
          place === 'inside' ? (align === 'right' ? 'left-1 rounded-full border border-line bg-surface p-0.5 shadow-pop' : 'right-1 rounded-full border border-line bg-surface p-0.5 shadow-pop')
            : align === 'right' ? 'right-full flex-row-reverse py-2 pl-2 pr-1.5' : 'left-full py-2 pl-1.5 pr-2',
          shown || row || hot ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100')}>
        {onReact && (
          <button type="button" onClick={() => { setRow((v) => !v); setPicker(false); }} aria-label="Add a reaction" aria-expanded={row} title="React"
            className={cx('grid h-8 w-8 place-items-center rounded-full text-muted transition hover:bg-hover hover:text-fg', row && 'bg-hover text-fg')}>
            <Icon name="smilePlus" size={17} />
          </button>
        )}
        {onReply && (
          <button type="button" onClick={() => { setOpen(false); setPicker(false); setRow(false); onReply(); }} aria-label="Reply in thread" title="Reply in thread"
            className="grid h-8 w-8 place-items-center rounded-full text-muted transition hover:bg-hover hover:text-fg">
            <Icon name="reply" size={16} />
          </button>
        )}
        {canCopy && (
          <button type="button" onClick={() => void doCopy()} aria-label={copied ? 'Copied' : 'Copy text'} title={copied ? 'Copied' : 'Copy'} data-testid="msg-copy"
            className={cx('inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-full text-muted transition hover:bg-hover hover:text-fg', copied && 'bg-hover px-2 text-xs font-semibold text-fg')}>
            <Icon name={copied ? 'check' : 'copy'} size={15} />{copied && <span>Copied</span>}
          </button>
        )}
        {row && onReact && (
          <div role="dialog" aria-label="Pick a reaction" data-testid="reaction-row"
            className={cx('absolute bottom-full z-30 mb-1.5 flex items-center gap-0.5 rounded-full border border-line bg-surface p-0.5 shadow-pop anim-fade', anchor)}>
            {QUICK_REACTIONS.map((e) => (
              <button key={e} type="button" onClick={() => pick(e)} aria-label={`React ${reactionLabel(e)}`} title={reactionLabel(e)}
                className="grid h-9 w-9 place-items-center rounded-full text-[18px] leading-none transition hover:scale-110 hover:bg-hover active:scale-95">{e}</button>
            ))}
            <button type="button" onClick={() => setPicker((v) => !v)} aria-label="More reactions" aria-expanded={picker} title="More"
              className={cx('grid h-9 w-9 place-items-center rounded-full text-fg-2 transition hover:bg-hover hover:text-fg', picker && 'bg-hover text-fg')}>
              <Icon name="plus" size={16} />
            </button>
            {picker && (
              <div role="dialog" aria-label="More reactions" className={cx('absolute bottom-full z-40 mb-1.5 grid w-[17.5rem] grid-cols-8 gap-0.5 rounded-2xl border border-line bg-surface p-1.5 shadow-pop anim-fade', anchor)}>
                {MORE_REACTIONS.map((e) => (
                  <button key={e} type="button" onClick={() => pick(e)} aria-label={`React ${reactionLabel(e)}`} title={reactionLabel(e)}
                    className="grid h-8 w-8 place-items-center rounded-lg text-[18px] leading-none transition hover:bg-hover active:scale-95">{e}</button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      </div>
      {open && createPortal(
        <div className="fixed inset-0 z-50" data-testid="msg-sheet">
          <button type="button" aria-label="Close" tabIndex={-1} onClick={() => setOpen(false)} className="absolute inset-0 h-full w-full cursor-default bg-black/30 anim-fade" />
          <div ref={sheet} role="dialog" aria-modal="true" aria-label={`Actions for ${label}`}
            className="sheet-panel safe-bottom absolute inset-x-0 bottom-0 rounded-t-3xl border border-line bg-bg px-3 pb-4 pt-2 shadow-pop">
            <div aria-hidden="true" className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-line-strong" />
            {onReact && (
              <>
                <div className="flex justify-between gap-1 px-1">
                  {QUICK_REACTIONS.map((e) => (
                    <button key={e} type="button" onClick={() => pick(e)} aria-label={`React ${reactionLabel(e)}`}
                      className="grid h-12 w-12 place-items-center rounded-full border border-line bg-surface text-[24px] leading-none shadow-card transition active:scale-90">{e}</button>
                  ))}
                </div>
                <div className="mt-3 grid grid-cols-8 gap-1 px-1" aria-label="More reactions">
                  {MORE_REACTIONS.map((e) => (
                    <button key={e} type="button" onClick={() => pick(e)} aria-label={`React ${reactionLabel(e)}`}
                      className="grid h-10 place-items-center rounded-xl text-[21px] leading-none transition active:scale-90 active:bg-hover">{e}</button>
                  ))}
                </div>
              </>
            )}
            <div className={cx(onReact && 'mt-3 border-t border-line pt-2')}>
              {canCopy && (
                <button type="button" onClick={() => void doCopy(true)} data-testid="sheet-copy"
                  className="flex min-h-12 w-full items-center gap-3 rounded-2xl px-3 text-left text-[16px] font-medium text-fg transition active:bg-hover">
                  <Icon name={copied ? 'check' : 'copy'} size={19} className={copied ? 'text-good' : 'text-muted'} />{copied ? 'Copied' : 'Copy'}
                </button>
              )}
              {canCopy && (
                <button type="button" onClick={() => { setOpen(false); setSelecting(true); window.setTimeout(() => selectText(box.current), 50); }}
                  className="flex min-h-12 w-full items-center gap-3 rounded-2xl px-3 text-left text-[16px] font-medium text-fg transition active:bg-hover">
                  <Icon name="pen" size={18} className="text-muted" />Select text
                </button>
              )}
              {onReply && (
                <button type="button" onClick={() => { setOpen(false); onReply(); }}
                  className="flex min-h-12 w-full items-center gap-3 rounded-2xl px-3 text-left text-[16px] font-medium text-fg transition active:bg-hover">
                  <Icon name="reply" size={19} className="text-muted" />Reply in thread
                </button>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
