// Round 6 (Alex 2026-11-28: "Where are the rest of the numbers? I can't edit the sheet, add expenses,
// personal and company"). Every expense line, personal and company, with Edit on each line and Add a
// line under the list. HQ writes the line's name and monthly amount where the list is kept, then
// rereads it; never Xero or a bank. Owner only (the server answers 403 to members).
// Round 9 (Alex 2026-11-29): no M / C / P marks on the names. A company line says which part of the
// month it counts in (client or business operations), and Save waits for the page to reread, so the
// totals, the biggest costs and the monthly split show the new figure the moment the form closes.
import { useState, type FormEvent } from 'react';
import { api, type CostGroup, type ExpenseLine } from '../api';
import { Button, Card, cx, ExtLink, Icon, showToast } from '../ui';
import { field } from './Users';

/** "$32.50": cents shown, so an edit starts from the exact figure. */
export const cents = (x: number | null | undefined) => (x === null || x === undefined ? '–' : `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
export const GROUP_LABEL: Record<CostGroup, string> = { client: 'Client operations', business: 'Business operations', personal: 'Personal' };

export function ExpenseList({ block, lines, canEdit, sheetUrl, onChanged }: {
  block: 'personal' | 'company'; lines: ExpenseLine[]; canEdit: boolean; sheetUrl: string;
  /** Rereads the page; the form stays open (Saving…) until it is done. */
  onChanged: () => Promise<unknown> | void;
}) {
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  return (
    <Card className="p-0">
      <ul className="divide-y divide-line">
        {lines.map((l, i) => {
          const sub = l.aside !== null ? 'coming up: not paying yet' : block === 'company' && l.group ? [GROUP_LABEL[l.group], l.note].filter(Boolean).join(' · ') : l.note;
          return (
            <li key={`${l.row ?? i}-${l.name}`} className="px-4 py-2.5 text-sm sm:px-5">
              {editing === l.row && l.row ? (
                <LineForm block={block} line={l} onSaved={onChanged} onDone={() => setEditing(null)} />
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <span className="min-w-0 flex-1"><span className="block break-words text-fg-2 sm:truncate">{l.name}</span>{sub && <span className="block truncate text-xs text-muted">{sub}</span>}</span>
                  <span className={cx('tabular shrink-0', l.amount === null ? 'text-muted' : 'font-semibold text-fg')}>{cents(l.amount ?? l.aside)}</span>
                  {canEdit && l.row && (
                    <button onClick={() => setEditing(l.row!)} aria-label={`Edit ${l.name}`} title="Edit" className="-my-1 grid h-10 w-10 shrink-0 place-items-center rounded-lg text-muted transition hover:bg-hover hover:text-fg"><Icon name="pen" size={15} /></button>
                  )}
                </div>
              )}
            </li>
          );
        })}
        {!lines.length && <li className="px-5 py-3 text-sm text-muted">No lines yet.</li>}
      </ul>
      <div className="border-t border-line px-4 py-2.5 sm:px-5">
        {editing === 'new' ? <LineForm block={block} onSaved={onChanged} onDone={() => setEditing(null)} />
          : canEdit ? <button onClick={() => setEditing('new')} className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-accent-ink"><Icon name="plus" size={15} />Add a {block === 'personal' ? 'personal expense' : 'company cost'}</button>
            : <span className="text-xs text-muted">Editing is not set up on this server{sheetUrl ? <>: <ExtLink href={sheetUrl}>open the list</ExtLink></> : null}.</span>}
      </div>
    </Card>
  );
}

function LineForm({ block, line, onSaved, onDone }: { block: 'personal' | 'company'; line?: ExpenseLine; onSaved: () => Promise<unknown> | void; onDone: () => void }) {
  const [name, setName] = useState(line?.name ?? '');
  const [amount, setAmount] = useState(line?.amount !== null && line?.amount !== undefined ? String(line.amount) : '');
  const [group, setGroup] = useState<'client' | 'business'>(line?.group === 'client' ? 'client' : 'business');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const r = await api<{ ok: boolean; warning?: string }>('/finances/expenses', { body: { block, name, amount, ...(block === 'company' ? { group } : {}), ...(line?.row ? { row: line.row, expectName: line.name } : {}) } });
      // Saved: reread before closing, so every figure on the page changes at the same moment.
      try { await onSaved(); } catch { /* the page shows its own error; the line is saved */ }
      showToast({ tone: r.warning ? 'plain' : 'good', text: r.warning ?? (line ? `${name} saved.` : `${name} added.`), ms: r.warning ? 9000 : undefined });
      onDone();
    } catch (err) { setError((err as Error).message); setBusy(false); }
  };
  return (
    <form onSubmit={save} className="space-y-2 py-1">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_9rem]">
        <label className="block text-xs font-medium text-muted">Name<input className={cx(field, 'mt-1')} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required autoFocus /></label>
        <label className="block text-xs font-medium text-muted">Every month ($)<input className={cx(field, 'tabular mt-1')} value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="0.00" required /></label>
      </div>
      {block === 'company' && (
        <div role="radiogroup" aria-label="Counts in" className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-sunken p-1">
          {(['client', 'business'] as const).map((g) => (
            <button key={g} type="button" role="radio" aria-checked={group === g} onClick={() => setGroup(g)}
              className={cx('min-h-10 rounded-lg px-2 text-sm font-semibold transition', group === g ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg')}>{GROUP_LABEL[g]}</button>
          ))}
        </div>
      )}
      {error && <p className="text-sm text-bad">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" tone="primary" disabled={busy || !name.trim() || !amount.trim()}>{busy ? 'Saving…' : line ? 'Save' : 'Add'}</Button>
        <Button onClick={onDone} disabled={busy}>Cancel</Button>
      </div>
    </form>
  );
}
