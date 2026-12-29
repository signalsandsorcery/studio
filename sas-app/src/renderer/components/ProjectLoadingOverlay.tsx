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

import React from 'react';
import { ArcaneSpinner } from './ArcaneSpinner';

interface ProjectLoadingOverlayProps {
  visible: boolean;
  /** It waits for a Save As. */
  saving?: boolean;
}

export function ProjectLoadingOverlay({ visible, saving = false }: ProjectLoadingOverlayProps): React.ReactElement | null {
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
          {saving ? 'Saving the project in its new place. With many sounds or a slow drive this can take some minutes.' : 'Loading project...'}
        </p>
      </div>
    </div>
  );
}

export default ProjectLoadingOverlay;
