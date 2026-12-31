/**
 * The Scenes title-bar ❄ "Freeze ALL" button — the project level of the freeze hierarchy
 * (all ⊃ scene ⊃ track), its counts derived from the scenes', never stored.
 *
 * S-157/S-158: one toggle rule (freeze-toggle.ts). The click does exactly what the face says:
 * n<m freezes the rest, m/m unfreezes all, a stuck freeze pass reads "Unfreeze all (1 track
 * can't freeze)" ON THE BUTTON, and while a batch runs it is disabled and reads "n/m…".
 */
import React from 'react';

import { ALL_SCENES, freezeToggleView, type FreezeCounts, type FreezeDirection } from '../utils/freeze-toggle';

export interface FreezeAllButtonProps {
  totals: FreezeCounts;
  /** The project-wide batch runs. */
  freezingAll: boolean;
  /** A scene's own batch runs. */
  busyElsewhere: boolean;
  onToggle: (direction: FreezeDirection) => void;
}

export function FreezeAllButton({ totals, freezingAll, busyElsewhere, onToggle }: FreezeAllButtonProps): React.ReactElement | null {
  if (!totals || !Number.isFinite(totals.freezable) || totals.freezable <= 0) return null;
  const safeTotals: FreezeCounts = {
    frozen: Number.isFinite(totals.frozen) ? totals.frozen : 0,
    freezable: totals.freezable,
  };
  const view = freezeToggleView(safeTotals, ALL_SCENES, 'ALL scenes', { here: freezingAll, elsewhere: !freezingAll && busyElsewhere });
  return (
    <button
      data-testid="freeze-all-btn"
      disabled={view.disabled}
      aria-label={view.busyLabel ?? view.stuckLabel ?? view.title}
      onClick={(e: React.MouseEvent<HTMLButtonElement>): void => {
        e.stopPropagation();
        if (view.intent) onToggle(view.intent);
      }}
      className={`px-1.5 py-0.5 text-xs rounded-sm transition-colors flex items-center gap-1 ${
        freezingAll
          ? 'text-sas-muted/40 cursor-wait animate-pulse'
          : view.intent === 'unfreeze'
            ? 'text-sas-accent hover:bg-sas-accent/10'
            : safeTotals.frozen > 0
              ? 'text-sas-accent/70 hover:text-sas-accent hover:bg-sas-accent/10'
              : 'text-sas-muted hover:text-sas-accent hover:bg-sas-accent/10'
      }`}
      title={view.title}
    >
      <span>❄</span>
      {/* S-124: during a batch the count shows from 0/N, ticking per track. */}
      {(safeTotals.frozen > 0 || freezingAll || busyElsewhere) && (
        <span className="text-[9px] leading-none" data-testid="freeze-all-count">
          {safeTotals.frozen}/{safeTotals.freezable}
          {freezingAll ? '…' : ''}
        </span>
      )}
      {view.stuckLabel && (
        <span className="text-[9px] leading-none whitespace-nowrap" data-testid="freeze-all-stuck">
          {view.stuckLabel}
        </span>
      )}
    </button>
  );
}
