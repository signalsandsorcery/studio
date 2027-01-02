/** The edits an open set aside because a file they need was missing: a short list, and a button that brings them back. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { pickEdit, type SetAsideList, type SetAsideSet } from '../../shared/types/set-aside';
import { useDialogFocus } from '../hooks/useKeptFocus';
import { useModalEscape } from '../hooks/useModalEscape';
import { runTool } from '../utils/run-tool';
import { ArcaneSpinner } from './ArcaneSpinner';

type Picked = Readonly<Record<string, ReadonlySet<number>>>;
const comesBack = ({ edits }: SetAsideSet): Set<number> => new Set(edits.filter((e) => e.canRestore).map((e) => e.seq));
const when = (at: number): string => (at > 0 ? new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
const plural = (n: number): string => (n === 1 ? '1 Edit' : `${n} Edits`);

export function SetAsideModal({ onClose }: { onClose: () => void }): React.ReactElement {
  const [list, setList] = useState<SetAsideList | null>(null);
  const [picked, setPicked] = useState<Picked>({});
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; failed: boolean } | null>(null);
  const mounted = useRef(true);
  const box = useRef<HTMLDivElement>(null);

  const read = useCallback(async (): Promise<void> => {
    const r = await runTool('project_set_aside_list');
    if (!mounted.current) return;
    if (!r.success || !r.changes) {
      setList(null);
      setSaid({ text: r.message ?? r.error ?? 'The list could not be read.', failed: true });
      return;
    }
    setList(r.changes);
    setPicked(Object.fromEntries(r.changes.sets.map((s) => [s.saved, comesBack(s)])));
  }, []);
  useEffect(() => {
    mounted.current = true;
    void read();
    return (): void => { mounted.current = false; };
  }, [read]);
  useDialogFocus(box);
  useModalEscape(true, onClose, busy);

  const bringBack = async (set: SetAsideSet): Promise<void> => {
    setBusy(true);
    setSaid(null);
    const r = await runTool('project_set_aside_restore', { saved: set.saved, seqs: [...(picked[set.saved] ?? [])].sort((a, b) => a - b) });
    if (!mounted.current) return;
    setSaid({ text: r.message ?? r.error ?? 'The edits could not be brought back.', failed: !r.success });
    await read();
    if (mounted.current) setBusy(false);
  };

  const button = 'min-h-[36px] sm:min-h-0 px-3 py-1.5 rounded text-xs border border-sas-border text-sas-text hover:border-sas-accent transition-colors disabled:opacity-40';
  const primary = 'min-h-[36px] sm:min-h-0 px-3.5 py-1.5 rounded text-xs font-semibold bg-sas-accent text-sas-bg hover:bg-sas-accent-hover transition-colors disabled:opacity-40';
  return (
    <div className="fixed inset-0 bg-sas-bg/70 sas-modal-backdrop flex items-center justify-center z-[60] p-4" data-testid="set-aside-modal" role="dialog" aria-modal="true" aria-label="Set-Aside Edits" onClick={busy ? undefined : onClose}>
      <div ref={box} tabIndex={-1} className="sas-modal-frame bg-sas-panel border border-sas-border rounded-lg shadow-2xl w-full max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto p-5 focus:outline-none" onClick={(e): void => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 mb-2">
          <div className="min-w-0">
            <p className="text-[10px] font-mono uppercase tracking-[0.18em] text-sas-brass mb-0.5">✦ Project</p>
            <h2 className="font-display text-base text-sas-text tracking-wide">Set-Aside Edits</h2>
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close set-aside edits" className="p-1.5 rounded text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors disabled:opacity-40">
            <X className="w-4 h-4" />
          </button>
        </div>
        <p className="text-[11px] text-sas-muted leading-relaxed mb-3.5 pb-3 border-b border-sas-border/70">When this project was opened, a file was missing, so the edits that need it were set aside. Is the file there again? Then you can bring them back. Newer work always stays.</p>

        {list === null && !said && <p className="flex items-center gap-2 text-xs text-sas-muted"><ArcaneSpinner size="xs" /> Reading the edits…</p>}
        {list?.sets.every((s) => s.edits.length === 0) && <p className="text-xs text-sas-text mb-3" data-testid="set-aside-none">No edit here can be brought back. Set-aside edits of the arrangement cannot be brought back yet.</p>}
        {list && !list.writable && <p className="text-xs text-sas-brass mb-3">This project is read-only, so nothing can be brought back.</p>}
        {list && list.unread > 0 && <p className="text-xs text-sas-brass mb-3">{list.unread === 1 ? 'One set of edits' : `${list.unread} sets of edits`} could not be read.</p>}

        {list?.sets.filter((s) => s.edits.length > 0).map((set) => {
          const chosen = picked[set.saved] ?? new Set<number>();
          return (
            <section key={set.saved} className="mb-4" data-testid="set-aside-set">
              <ul className="max-h-64 overflow-y-auto border border-sas-border rounded divide-y divide-sas-border/70 mb-2">
                {set.edits.map((e) => (
                  <li key={e.seq} className="px-3 py-2" data-testid="set-aside-edit">
                    <label className={`flex items-baseline gap-2 text-xs ${e.canRestore ? 'text-sas-text cursor-pointer' : 'text-sas-muted'}`}>
                      <input
                        type="checkbox"
                        checked={chosen.has(e.seq)}
                        disabled={!e.canRestore || !list.writable || busy}
                        onChange={(c): void => setPicked((p) => ({ ...p, [set.saved]: pickEdit(set.edits.filter((x) => x.canRestore), p[set.saved] ?? new Set(), e.seq, c.target.checked) }))}
                      />
                      <span className="flex-1 min-w-0">{e.what}</span>
                      <span className="text-[10px] text-sas-muted tabular-nums whitespace-nowrap">{when(e.at)}</span>
                    </label>
                    {e.reason && <p className="text-[11px] text-sas-muted pl-5 mt-0.5">{e.reason}</p>}
                  </li>
                ))}
              </ul>
              <div className="flex justify-end">
                <button type="button" className={primary} data-testid="set-aside-bring-back" disabled={busy || !list.writable || chosen.size === 0} onClick={(): void => void bringBack(set)}>
                  {busy ? 'Bringing Back…' : chosen.size === 0 ? 'Bring Back' : `Bring Back ${plural(chosen.size)}`}
                </button>
              </div>
            </section>
          );
        })}

        {said && <p className={`text-xs mb-3 ${said.failed ? 'text-sas-danger' : 'text-sas-text'}`} role={said.failed ? 'alert' : 'status'} data-testid="set-aside-said">{said.text}</p>}
        <div className="flex justify-end pt-3 border-t border-sas-border/70">
          <button type="button" className={button} disabled={busy} onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
