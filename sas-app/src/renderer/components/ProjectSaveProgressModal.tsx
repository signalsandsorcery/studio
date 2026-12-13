/**
 * ProjectSaveProgressModal
 *
 * Full-screen blocking modal shown while a `.sas` document write is in flight
 * (⌘S / Save / Save As / quit-prompt save / agent project_save). The write is
 * a multi-second export (engine flush → DB snapshot → ZIP → atomic rename);
 * without this the UI looks idle mid-save and a user can quit believing the
 * save already finished.
 *
 * Driven by the `project:save-progress` broadcasts via useProjectSaveProgress.
 * Two timing softeners so it never flashes:
 *   - appears only if the save is still running after SHOW_DELAY_MS
 *     (sub-quarter-second saves never show it);
 *   - once shown, stays at least MIN_VISIBLE_MS (the bar completes to
 *     "SAVED" during the linger instead of vanishing mid-frame).
 *
 * Mount ONCE near the app root (WorkstationPage). Renders nothing when idle.
 */

import React, { useEffect, useRef, useState } from 'react';

import { useProjectSaveProgress } from '../hooks/useProjectSaveProgress';
import { SorceryProgressBar } from './SorceryProgressBar';

const SHOW_DELAY_MS = 250;
const MIN_VISIBLE_MS = 700;

export function ProjectSaveProgressModal(): React.ReactElement | null {
  const { saving, filePath } = useProjectSaveProgress();
  const [visible, setVisible] = useState(false);
  const visibleRef = useRef(false);
  const shownAtRef = useRef(0);

  useEffect(() => {
    if (saving) {
      if (visibleRef.current) return undefined; // already up (back-to-back saves)
      const timer = setTimeout(() => {
        visibleRef.current = true;
        shownAtRef.current = Date.now();
        setVisible(true);
      }, SHOW_DELAY_MS);
      return () => clearTimeout(timer);
    }
    if (!visibleRef.current) return undefined;
    const remaining = Math.max(0, MIN_VISIBLE_MS - (Date.now() - shownAtRef.current));
    const timer = setTimeout(() => {
      visibleRef.current = false;
      setVisible(false);
    }, remaining);
    return () => clearTimeout(timer);
  }, [saving]);

  if (!visible) return null;

  return (
    <div
      data-testid="project-save-progress-modal"
      role="alertdialog"
      aria-modal="true"
      aria-label="Saving project"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 backdrop-blur-sm"
    >
      <div className="w-[min(26rem,90vw)] rounded-lg border border-sas-border bg-sas-panel p-5 shadow-xl">
        <div className="mb-1 font-mono text-sm text-sas-text">
          {saving ? 'Saving Project…' : 'Project Saved'}
        </div>
        {filePath && (
          <div className="mb-3 truncate font-mono text-[11px] text-sas-muted" title={filePath}>
            {filePath}
          </div>
        )}
        <SorceryProgressBar
          isLoading={saving}
          statusText="WRITING PROJECT FILE…"
          completeText="SAVED"
          heightClass="h-6"
          estimatedDurationMs={8000}
        />
        <div className="mt-3 font-mono text-[11px] text-sas-muted">
          Please keep the app open until saving finishes.
        </div>
      </div>
    </div>
  );
}
