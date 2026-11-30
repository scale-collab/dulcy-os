// HQ Chat files (Alex 2026-11-29): attach documents, photos and PDFs to a message, and see what an agent
// sends back (a report, a CSV) with Open and Download. Owner only; files stay in HQ.
// The server decides the type from the content; the checks here only give a quick, clear answer first.
// iPhone: the 📎 input accepts image/*, so Safari offers Take Photo / Photo Library and hands HEIC photos
// over as JPEG. A HEIC that still arrives (desktop drag) is turned into JPEG when the browser can show it
// (Safari), else refused with a clear message. Big photos are made smaller (2400 px, JPEG) before upload.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, chatFileUrl, uploadChatFile, type ChatFile, type ChatFileLimits } from '../api';
import { cx, Icon } from '../ui';

const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
export const CHAT_FILE_EXT = [...IMAGE_EXT, 'pdf', 'docx', 'xlsx', 'csv', 'txt', 'md'];
/** No .heic in the list: with it iPhone hands over HEIC instead of JPEG. */
export const CHAT_FILE_ACCEPT = ['image/*', 'application/pdf', ...CHAT_FILE_EXT.map((e) => `.${e}`)].join(',');
const DEFAULT_LIMITS: ChatFileLimits = { maxBytes: 20 * 1024 * 1024, perMessage: 5, extensions: CHAT_FILE_EXT };
const RESIZE_OVER_BYTES = 4.5 * 1024 * 1024;
const RESIZE_EDGE = 2400;

export const fileSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const extOf = (name: string) => (/\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1] ?? '').toLowerCase();
const isHeic = (f: File) => /^(heic|heif)$/.test(extOf(f.name)) || /heic|heif/i.test(f.type);

/** Draw the image on a canvas and get a JPEG back (null = this browser cannot read it). */
// HQ's page rules allow data: images, not blob: ones, so the fallback reads the file as a data URL.
async function toJpeg(file: Blob, maxEdge: number): Promise<Blob | null> {
  try {
    let src: CanvasImageSource; let w = 0; let h = 0;
    try { const bm = await createImageBitmap(file); src = bm; w = bm.width; h = bm.height; } catch {
      const url = await new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => bad(new Error('unreadable')); r.readAsDataURL(file); });
      const img = new Image();
      await new Promise<void>((ok, bad) => { img.onload = () => ok(); img.onerror = () => bad(new Error('unreadable')); img.src = url; });
      src = img; w = img.naturalWidth; h = img.naturalHeight;
    }
    if (!w || !h) return null;
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale)); c.height = Math.max(1, Math.round(h * scale));
    const g = c.getContext('2d'); if (!g) return null;
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(src, 0, 0, c.width, c.height);
    return await new Promise<Blob | null>((r) => c.toBlob((b) => r(b), 'image/jpeg', 0.86));
  } catch { return null; }
}

/** What will be uploaded for this file (maybe a JPEG made from it), or why not. */
export async function prepareFile(f: File, limits: ChatFileLimits): Promise<{ blob: Blob; name: string } | { error: string }> {
  const ext = extOf(f.name) || (f.type === 'image/png' ? 'png' : f.type === 'image/jpeg' ? 'jpg' : '');
  // A pasted screenshot has no real name ("image.png").
  const name = extOf(f.name) ? f.name : `${f.name || 'pasted'}.${ext || 'bin'}`;
  if (isHeic(f)) {
    const jpg = await toJpeg(f, RESIZE_EDGE);
    if (!jpg) return { error: `${f.name}: HEIC photos cannot be read here. Use the 📎 button on the iPhone (it sends JPEG), or export the photo as JPEG.` };
    return { blob: jpg, name: name.replace(/\.(heic|heif)$/i, '.jpg') };
  }
  if (!limits.extensions.includes(ext)) return { error: `${name}: this type cannot be attached. Images, PDF, Word (.docx), Excel (.xlsx), CSV, TXT or Markdown.` };
  if (IMAGE_EXT.includes(ext) && ext !== 'gif' && f.size > RESIZE_OVER_BYTES) {
    const jpg = await toJpeg(f, RESIZE_EDGE);
    if (jpg && jpg.size < f.size) return { blob: jpg, name: name.replace(/\.(png|jpe?g|webp)$/i, '.jpg') };
  }
  if (f.size > limits.maxBytes) return { error: `${name} is ${fileSize(f.size)}: the limit is ${fileSize(limits.maxBytes)} per file.` };
  return { blob: f, name };
}

export interface Attachment { key: string; name: string; size: number; status: 'uploading' | 'ready' | 'error'; error?: string; file?: ChatFile }

/** The files waiting in the composer: add (uploads at once), remove, clear after sending. */
export function useAttachments(enabled: boolean) {
  const [items, setItems] = useState<Attachment[]>([]);
  const [limits, setLimits] = useState<ChatFileLimits>(DEFAULT_LIMITS);
  const seq = useRef(0);
  const itemsRef = useRef(items); itemsRef.current = items;
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    api<ChatFileLimits>('/chat/files/limits').then((l) => { if (live) setLimits(l); }).catch(() => undefined);
    return () => { live = false; };
  }, [enabled]);
  const patch = (key: string, p: Partial<Attachment>) => setItems((xs) => xs.map((x) => (x.key === key ? { ...x, ...p } : x)));
  const add = useCallback(async (list: FileList | File[] | null | undefined) => {
    if (!enabled || !list) return;
    const files = Array.from(list);
    const room = limits.perMessage - itemsRef.current.filter((x) => x.status !== 'error').length;
    files.forEach(async (f, i) => {
      const key = `a${++seq.current}`;
      if (i >= room) { setItems((xs) => [...xs, { key, name: f.name || 'file', size: f.size, status: 'error', error: `At most ${limits.perMessage} files per message.` }]); return; }
      setItems((xs) => [...xs, { key, name: f.name || 'file', size: f.size, status: 'uploading' }]);
      const prep = await prepareFile(f, limits);
      if ('error' in prep) { patch(key, { status: 'error', error: prep.error }); return; }
      patch(key, { name: prep.name, size: prep.blob.size });
      try { const file = await uploadChatFile(prep.blob, prep.name); patch(key, { status: 'ready', file, name: file.name, size: file.size }); }
      catch (e) { patch(key, { status: 'error', error: (e as Error).message }); }
    });
  }, [enabled, limits]);
  const remove = useCallback((key: string) => {
    const x = itemsRef.current.find((i) => i.key === key);
    setItems((xs) => xs.filter((i) => i.key !== key));
    if (x?.file) void api(`/chat/files/${x.file.id}/remove`, { body: {} }).catch(() => undefined);
  }, []);
  const clear = useCallback(() => setItems([]), []);
  /** A message that was not sent: its files come back as chips. */
  const restore = useCallback((files: ChatFile[]) => {
    if (files.length) setItems((xs) => [...files.map((file) => ({ key: `a${++seq.current}`, name: file.name, size: file.size, status: 'ready' as const, file })), ...xs]);
  }, []);
  const ready = items.filter((x) => x.status === 'ready' && x.file).map((x) => x.file!);
  return { items, add, remove, clear, restore, ready, busy: items.some((x) => x.status === 'uploading'), limits };
}

/** The chips above the message box: name, size, remove. */
export function AttachmentChips({ items, onRemove }: { items: Attachment[]; onRemove: (key: string) => void }) {
  if (!items.length) return null;
  return (
    <ul className="flex flex-wrap gap-1.5 px-1 pb-1.5 pt-0.5" aria-label="Attached files">
      {items.map((x) => (
        <li key={x.key} className={cx('flex min-h-9 max-w-full items-center gap-1.5 rounded-lg border px-2 text-xs', x.status === 'error' ? 'border-red-300 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200' : 'border-line bg-sunken text-fg-2')}>
          {x.status === 'ready' && x.file?.kind === 'image'
            ? <img src={chatFileUrl(x.file.id, true)} alt="" className="h-6 w-6 shrink-0 rounded object-cover" />
            : <Icon name={x.status === 'error' ? 'alert' : extOf(x.name) === 'pdf' ? 'file' : IMAGE_EXT.includes(extOf(x.name)) ? 'image' : 'file'} size={14} className="shrink-0" />}
          <span className="min-w-0 truncate" title={x.error ?? x.name}><span className="font-medium">{x.error ?? x.name}</span>{!x.error && <span className="text-muted"> · {x.status === 'uploading' ? 'uploading…' : fileSize(x.size)}</span>}</span>
          <button type="button" onClick={() => onRemove(x.key)} aria-label={`Remove ${x.name}`} className="-mr-1 grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted transition hover:bg-hover hover:text-fg"><Icon name="x" size={13} /></button>
        </li>
      ))}
    </ul>
  );
}

const OPENABLE = new Set<ChatFile['kind']>(['image', 'pdf', 'txt', 'md', 'csv']);
const KIND_LABEL: Record<ChatFile['kind'], string> = { image: 'Image', pdf: 'PDF', docx: 'Word', xlsx: 'Excel', csv: 'CSV', txt: 'Text', md: 'Markdown' };

/** The files on one message: photos as thumbnails, everything else as a card with Open and Download. */
export function MessageFiles({ files, mine }: { files?: ChatFile[]; mine?: boolean }) {
  if (!files?.length) return null;
  const images = files.filter((f) => f.kind === 'image');
  const others = files.filter((f) => f.kind !== 'image');
  return (
    <div className={cx('mt-2 flex flex-col gap-2', mine && 'items-end')}>
      {images.length > 0 && (
        <div className={cx('flex flex-wrap gap-2', mine && 'justify-end')}>
          {images.map((f) => (
            <a key={f.id} href={chatFileUrl(f.id, true)} target="_blank" rel="noopener" title={`${f.name} · ${fileSize(f.size)}`} className="block overflow-hidden rounded-xl border border-line bg-sunken shadow-card transition hover:opacity-90">
              <img src={chatFileUrl(f.id, true)} alt={f.name} loading="lazy" className="h-28 w-28 object-cover sm:h-36 sm:w-36" />
            </a>
          ))}
        </div>
      )}
      {others.map((f) => (
        <div key={f.id} className="flex w-full max-w-sm items-center gap-3 rounded-xl border border-line bg-surface px-3 py-2 text-left shadow-card">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-sunken text-fg-2"><Icon name="file" size={18} /></span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-fg" title={f.name}>{f.name}</span>
            <span className="block text-xs text-muted">{KIND_LABEL[f.kind]} · {fileSize(f.size)}{f.direction === 'out' ? ` · from ${f.uploader}` : ''}</span>
          </span>
          {OPENABLE.has(f.kind) && <a href={chatFileUrl(f.id, true)} target="_blank" rel="noopener" className="inline-flex min-h-10 items-center rounded-lg px-2 text-sm font-semibold text-accent-ink transition hover:bg-hover">Open</a>}
          <a href={chatFileUrl(f.id)} download={f.name} aria-label={`Download ${f.name}`} className="inline-flex min-h-10 items-center gap-1 rounded-lg px-2 text-sm font-semibold text-accent-ink transition hover:bg-hover"><Icon name="download" size={15} /><span className="hidden sm:inline">Download</span></a>
        </div>
      ))}
    </div>
  );
}
