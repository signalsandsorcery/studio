/**
 * Settings → Diagnostics (S-484, ADR 0011; Steve D-421 "Accept all defaults (Recommended)", D-422).
 *
 * Off / Normal / Verbose for the engine core's diagnostic log (the C++ engine is unchanged, D-418). Verbose is
 * time-boxed (the core returns to its launch levels by itself). "Save diagnostics bundle…" zips the log folders for
 * Steve to hand over; names and paths are hashed unless "Include names and paths" is ticked for that one bundle.
 * The choice applies at once (no Save needed).
 */
import React, { useCallback, useEffect, useState } from 'react';
import { SYSTEM_WORDS } from '../../../shared/system-words';
import { plainError } from '../../../shared/plain-error';

type DiagMode = 'off' | 'normal' | 'verbose';

interface DiagState {
  mode: DiagMode;
  verboseUntil: number | null;
  folder: string;
  coreRunning: boolean;
  hasLogs: boolean;
}

const MODES: ReadonlyArray<{ mode: DiagMode; label: string; help: string }> = [
  { mode: 'off', label: 'Off', help: 'Warnings and errors only.' },
  { mode: 'normal', label: 'Normal', help: 'What the engine core does, without per-call detail.' },
  { mode: 'verbose', label: 'Verbose', help: 'Every call, for one hour, then back to Normal.' },
];

export const DiagnosticsSection: React.FC = () => {
  const api = typeof window !== 'undefined' ? window.electronAPI?.diagnostics : undefined;
  const [state, setState] = useState<DiagState | null>(null);
  const [includeNames, setIncludeNames] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void api?.getState().then((s) => {
      if (live) setState(s);
    });
    return (): void => {
      live = false;
    };
  }, [api]);

  const choose = useCallback(
    async (mode: DiagMode): Promise<void> => {
      if (!api) return;
      const r = await api.setMode(mode);
      setState(r.state);
      setNote(r.ok ? null : 'Saved. It applies the next time Studio starts.');
    },
    [api]
  );

  const save = useCallback(async (): Promise<void> => {
    if (!api) return;
    setBusy(true);
    try {
      const r = await api.saveBundle({ includeNames });
      if (r.ok) setNote(`Saved ${r.fileCount ?? 0} log files to ${r.path ?? ''}`);
      else if (!r.cancelled) setNote(`The report was not saved. ${plainError(r.error)}`);
    } finally {
      setBusy(false);
      setIncludeNames(false); // the tick is for one bundle only
    }
  }, [api, includeNames]);

  if (!state) return <p className="text-xs text-sas-muted" data-testid="settings-diagnostics-loading">Loading…</p>;
  return (
    <div className="space-y-3" data-testid="settings-diagnostics">
      <p className="text-xs text-sas-muted leading-relaxed">
        Logs for the engine core, kept on {SYSTEM_WORDS.thisComputer} in <span className="font-mono text-sas-text">{state.folder}</span>. Nothing is sent anywhere.
      </p>
      <div className="flex flex-wrap gap-4" role="radiogroup" aria-label="Diagnostics">
        {MODES.map((m) => (
          <label key={m.mode} className="flex items-center gap-2 text-xs sm:text-sm text-sas-text cursor-pointer" title={m.help}>
            <input
              type="radio"
              name="diagnostics-mode"
              data-testid={`settings-diagnostics-${m.mode}`}
              checked={state.mode === m.mode}
              onChange={(): void => void choose(m.mode)}
            />
            {m.label}
          </label>
        ))}
      </div>
      <p className="text-xs text-sas-muted" data-testid="settings-diagnostics-help">
        {MODES.find((m) => m.mode === state.mode)?.help}
        {state.mode === 'verbose' && state.verboseUntil ? ` Until ${new Date(state.verboseUntil).toLocaleTimeString()}.` : ''}
        {state.coreRunning ? '' : ' Applies when the engine core runs.'}
      </p>
      <div className="flex flex-wrap items-center gap-4">
        <button
          type="button"
          data-testid="settings-diagnostics-save"
          disabled={busy || !state.hasLogs}
          title={state.hasLogs ? undefined : `No engine core logs on ${SYSTEM_WORDS.thisComputer} yet`}
          onClick={(): void => void save()}
          className="px-3 py-1.5 text-xs font-mono font-semibold text-sas-bg bg-sas-accent rounded hover:bg-sas-accent-hover disabled:opacity-50 transition-colors"
        >
          Save diagnostics bundle…
        </button>
        <label className="flex items-center gap-2 text-xs text-sas-text cursor-pointer">
          <input
            type="checkbox"
            data-testid="settings-diagnostics-include-names"
            checked={includeNames}
            onChange={(e): void => setIncludeNames(e.target.checked)}
          />
          Include names and paths
        </label>
      </div>
      {!state.hasLogs && (
        <p className="text-xs text-sas-muted" data-testid="settings-diagnostics-nologs">
          No engine core logs on {SYSTEM_WORDS.thisComputer} yet.
        </p>
      )}
      {note && (
        <p className="text-xs text-sas-accent font-mono" data-testid="settings-diagnostics-note">
          {note}
        </p>
      )}
    </div>
  );
};
