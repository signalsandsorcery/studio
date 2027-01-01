/**
 * ProjectLoadingOverlay - Full-screen spinner shown during project load
 *
 * Displayed when the main process is loading a project in the audio engine.
 * Covers the entire app with a semi-transparent backdrop and centered spinner.
 *
 * STACKING (load-bearing): this overlay is rendered BEFORE the page tree in
 * App.tsx, so at the same z-index a later sibling paints on top of it. The
 * project selector / binding modal (`.binding-modal-overlay`, z-50) did exactly
 * that — it stayed clickable while a project was loading, and a second open
 * could be started mid-load (2026-08-30). The overlay therefore sits at z-[60]:
 * above every z-50 modal, below the Saving-Project modal (z-[70]) and toasts.
 * Pinned by ProjectLoadingOverlay.stacking.test.tsx.
 */

import React, { useState } from 'react';
import type { SavingProgress } from '../contexts/EngineContext';
import { ArcaneSpinner } from './ArcaneSpinner';

interface ProjectLoadingOverlayProps {
  visible: boolean;
  /** It waits for a Save As. */
  saving?: boolean;
  /** The copy it waits for is one of a project in a cloud folder, made on this computer to be opened. */
  here?: boolean;
  /** How far that is. */
  progress?: SavingProgress | null;
}

/** One size for both numbers, so that they can be compared. */
function sizes({ doneBytes, totalBytes }: SavingProgress): string {
  const [unit, name] = totalBytes >= 1e9 ? [1e9, 'GB'] : [1e6, 'MB'];
  const shown = (value: number): string => (value / unit).toFixed(totalBytes >= 1e8 && totalBytes < 1e9 ? 0 : 1);
  return `${shown(doneBytes)} of ${shown(totalBytes)} ${name}`;
}

/** What the copy has done so far, and its end. */
const Saving: React.FC<{ progress: SavingProgress | null; here: boolean }> = ({ progress, here }) => {
  const [ending, setEnding] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const cancel = window.electronAPI?.binding?.cancelSaveAs;
  // The copy is whole, and gets its name now: that is no longer ended.
  const whole = progress !== null && progress.totalBytes > 0 && progress.doneBytes >= progress.totalBytes;
  const percent = progress && progress.totalBytes > 0 ? Math.floor((100 * progress.doneBytes) / progress.totalBytes) : 0;
  const end = async (): Promise<void> => {
    setEnding(true);
    setProblem(null);
    const said = await cancel!().catch((error: unknown) => ({ success: false, error: String(error) }));
    if (said.success) return; // the window closes with the Save As, ended or finished
    setProblem(said.error ?? `${here ? 'The copy' : 'Save As'} could not be ended.`);
    setEnding(false);
  };
  return (
    <div className="mt-4 flex flex-col items-center gap-3">
      {progress && (
        <div className="w-full">
          <div role="progressbar" aria-label={here ? 'Copying' : 'Saving'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 w-full rounded bg-sas-panel-alt overflow-hidden">
            <div className="h-full bg-sas-accent" style={{ width: `${percent}%` }} />
          </div>
          <p className="mt-1 text-[11px] tabular-nums text-sas-muted" data-testid="project-saving-progress">{whole ? 'Finishing…' : sizes(progress)}</p>
        </div>
      )}
      {cancel && (
        <button type="button" data-testid="project-saving-cancel" disabled={ending || whole} onClick={() => void end()}
          className="min-h-[36px] px-3 py-1 rounded border border-sas-border text-sas-text text-xs hover:border-sas-accent disabled:opacity-40 disabled:cursor-not-allowed">
          {ending ? 'Cancelling…' : 'Cancel'}
        </button>
      )}
      {problem && <p role="alert" className="text-xs text-sas-text">{problem}</p>}
    </div>
  );
};

export function ProjectLoadingOverlay({ visible, saving = false, here = false, progress = null }: ProjectLoadingOverlayProps): React.ReactElement | null {
  if (!visible) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-[60] sas-modal-backdrop flex flex-col items-center justify-center p-4 overflow-y-auto"
      data-testid="project-loading-overlay"
    >
      <div className="sas-modal-frame rounded-xl sm:rounded-lg px-8 py-6 max-w-md text-center">
        <ArcaneSpinner size="lg" className="mx-auto mb-4" />
        <p className="text-sas-text font-mono text-xs sm:text-sm leading-relaxed">
          {here ? 'Copying the project to this computer. Files that are only in the cloud are downloaded first, which can take some minutes.'
            : saving ? 'Saving the project in its new place. With many sounds or a slow drive this can take some minutes.' : 'Loading project...'}
        </p>
        {saving && <Saving progress={progress} here={here} />}
      </div>
    </div>
  );
}

export default ProjectLoadingOverlay;
