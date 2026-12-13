/**
 * SceneMeterSelect — the Contract panel's "Meter:" control (Migration 078).
 *
 * A compact labeled <select> over the curated ALLOWED_TIME_SIGNATURES list
 * (11 meters — buttons don't scale the way the 4-option Bars row does).
 * Rendered by LoopWorkstation inside the Bars row block, sharing the EXACT
 * same lock state as the Bars picker (`barsLocked` — the meter is committed
 * once the scene has tracks, mirroring the contract lock). While locked the
 * select is disabled with the 🔒 treatment, and clicking anywhere in the row
 * raises the lock toast (same pattern as the locked Description row).
 *
 * Presentational: the meter-change flow (IPC persist, chord clear, stored-
 * prompt regeneration) lives in the owner's onChange handler
 * (LoopWorkstation.handleTimeSignatureChange → runTimeSignatureChange).
 */

import React from 'react';
import { ALLOWED_TIME_SIGNATURES } from '../../shared/utils/time-signature';

export interface SceneMeterSelectProps {
  /** The scene's current meter (canonical "N/D"; caller defaults '4/4'). */
  value: string;
  /** The Bars picker's exact lock predicate (scene has tracks/audio tracks). */
  locked: boolean;
  /** Fired with the newly picked meter (only reachable while unlocked). */
  onChange: (timeSignature: string) => void;
}

/** Toast raised when a locked meter row is clicked (matches the Bars copy style). */
export function showMeterLockedToast(): void {
  if (typeof window !== 'undefined' && window.toast) {
    window.toast.warning('Meter Locked', 'Delete all tracks in this scene to change the meter');
  }
}

export const SceneMeterSelect: React.FC<SceneMeterSelectProps> = ({
  value,
  locked,
  onChange,
}) => {
  return (
    <div
      className="flex items-center gap-2 p-2 bg-sas-panel-alt rounded-sm border border-sas-border"
      data-testid="scene-timesig-row"
      onClick={locked ? showMeterLockedToast : undefined}
    >
      <span className="text-sas-muted text-xs uppercase tracking-wide whitespace-nowrap">
        Meter:
      </span>
      <select
        value={value}
        disabled={locked}
        data-testid="scene-timesig-select"
        aria-label="Scene time signature"
        onChange={(e) => onChange(e.target.value)}
        className={`px-2 py-1 text-xs font-medium bg-sas-panel border border-sas-border rounded-sm text-sas-text focus:border-sas-accent focus:outline-none ${
          locked ? 'opacity-50 cursor-not-allowed pointer-events-none' : 'hover:border-sas-accent'
        }`}
      >
        {ALLOWED_TIME_SIGNATURES.map((ts) => (
          <option key={ts} value={ts} data-testid={`scene-timesig-option-${ts}`}>
            {ts}
          </option>
        ))}
      </select>
      {locked && (
        <span className="text-yellow-500 text-[10px]" title="Delete tracks to unlock">
          🔒
        </span>
      )}
    </div>
  );
};

export default SceneMeterSelect;
