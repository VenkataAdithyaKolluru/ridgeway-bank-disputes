import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type DisputeCase } from './api';
import { Icon } from './icons';
import { statusText } from './ui';

export interface PaletteAction { id: string; label: string; hint?: string; icon: string; run: () => void; group: 'Go to' | 'Actions' }

/** Command palette (Ctrl+K or /): jump to a page or case, or run an action, from the keyboard. */
export function CommandPalette({ open, onClose, actions }: { open: boolean; onClose: () => void; actions: PaletteAction[] }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [cases, setCases] = useState<DisputeCase[] | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!open) return;
    setQ(''); setSel(0);
    window.setTimeout(() => input.current?.focus(), 0);
    api<DisputeCase[]>('GET', '/v1/disputes?view=all').then(setCases).catch(() => setCases([]));
  }, [open]);

  const results = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const acts = actions.filter((a) => !needle || a.label.toLowerCase().includes(needle));
    const cs: PaletteAction[] = (cases ?? [])
      .filter((c) => needle && [c.id, c.merchant?.tradingName ?? '', c.merchant?.descriptorOnStatement ?? '', statusText(c.status)].some((s) => s.toLowerCase().includes(needle)))
      .slice(0, 8)
      .map((c) => ({ id: c.id, label: `${c.id} · ${c.merchant?.tradingName ?? c.intake.transactionId}`, hint: statusText(c.status), icon: 'file', group: 'Go to', run: () => { location.hash = `#/case/${encodeURIComponent(c.id)}`; } }));
    return [...cs, ...acts];
  }, [q, cases, actions]);

  useEffect(() => { setSel(0); }, [q]);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [sel]);
  if (!open) return null;

  const choose = (a: PaletteAction | undefined) => { if (!a) return; onClose(); a.run(); };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(s + 1, results.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(results[sel]); }
  };
  let lastGroup = '';
  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette" onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKey}>
        <div className="palette-search">
          <Icon name="search" />
          <label htmlFor="palette-q" className="sr-only">Search cases, pages and actions</label>
          <input id="palette-q" ref={input} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search cases by id or merchant, or jump to a page…" autoComplete="off" role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={results[sel] ? `pal-${sel}` : undefined} />
          <kbd>Esc</kbd>
        </div>
        <ul id="palette-list" ref={list} className="palette-list" role="listbox" aria-label="Results">
          {results.length === 0 && <li className="palette-empty">{cases === null ? 'Loading cases…' : 'No matches'}</li>}
          {results.map((r, i) => {
            const head = r.group !== lastGroup ? (lastGroup = r.group) : null;
            return (
              <li key={`${r.group}-${r.id}`} role="presentation">
                {head && <div className="palette-group" aria-hidden="true">{head}</div>}
                <div id={`pal-${i}`} role="option" aria-selected={i === sel} className="palette-item" onMouseEnter={() => setSel(i)} onClick={() => choose(r)}>
                  <Icon name={r.icon} size={16} />
                  <span className="palette-label">{r.label}</span>
                  {r.hint && <span className="palette-hint">{r.hint}</span>}
                  <Icon name="arrowRight" size={14} />
                </div>
              </li>
            );
          })}
        </ul>
        <div className="palette-foot"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>Enter</kbd> open</span><span><kbd>Ctrl</kbd><kbd>K</kbd> toggle</span></div>
      </div>
    </div>
  );
}
