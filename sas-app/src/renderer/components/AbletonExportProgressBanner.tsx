/**
 * AbletonExportProgressBanner
 *
 * A fixed bottom-center banner shown while an "Export to Ableton" render is in
 * progress. It's driven by the render-lock progress channel (kind
 * `'ableton-export'`) — the same `transition:render-lock-event` stream the
 * transition UI uses — so it surfaces progress no matter where the export was
 * triggered (scene card, vertical scene list, or Project menu).
 *
 * Mount ONCE near the app root (WorkstationPage). Renders nothing when idle.
 */

import React from 'react';

import { useTransitionRenderState } from '../hooks/useTransitionRenderState';
import { SorceryProgressBar } from './SorceryProgressBar';

export function AbletonExportProgressBanner(): React.ReactElement | null {
  const { isRendering, kind, progressDetail } = useTransitionRenderState();

  if (!isRendering || kind !== 'ableton-export') return null;

  return (
    <div
      data-testid="ableton-export-progress"
      className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 w-[min(28rem,90vw)] rounded-lg border border-sas-border bg-sas-panel/95 px-4 py-3 shadow-xl"
    >
      <div className="mb-2 font-mono text-xs text-sas-text">
        Exporting to Ableton{progressDetail ? ` — ${progressDetail}` : '…'}
      </div>
      <SorceryProgressBar
        isLoading={true}
        statusText={progressDetail ? progressDetail.toUpperCase() : 'RENDERING…'}
        heightClass="h-6"
        estimatedDurationMs={20000}
      />
    </div>
  );
}
