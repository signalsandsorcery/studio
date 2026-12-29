/**
 * CreateTransitionModal — configure + create a transition/bridge SCENE.
 *
 * A transition is a special kind of scene that bridges a SOURCE scene → a TARGET
 * scene. It takes the TARGET scene's key AND time signature (Migration 078 —
 * shown read-only here; there is deliberately no meter picker). Self-transitions
 * (source === target) are valid. The bar length defaults to the current GUI
 * selection but is editable here; the user is shown the length prominently
 * before creating.
 *
 * Follows the inline-Tailwind `open`-prop modal pattern (cf. UserSampleImportWizard).
 */

import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { Scene } from '../../music-engine/models/LoopProject';
import { getSceneDisplayName } from '../../shared/utils/scene-display-name';
import { keyCompatHint } from '../utils/key-compat-hint';
// The canonical scene bar-count list (transition-bars.ts) — this used to be a
// stray inline [2, 4, 8, 16] copy.
import { ALLOWED_SCENE_BARS } from '../../music-engine/services/transition-bars';
import { plainError } from '../../shared/plain-error';
import { useModalEscape } from '../hooks/useModalEscape';
import { ArcaneSpinner } from './ArcaneSpinner';

const BAR_OPTIONS = ALLOWED_SCENE_BARS;

export interface CreateTransitionModalProps {
  open: boolean;
  scenes: Scene[];
  /** Default bar length (the current GUI bar selection). */
  defaultBarLength: number;
  onClose: () => void;
  /** Create the transition. Should reject on failure so the modal can show it. */
  onCreate: (fromSceneId: string, toSceneId: string, barLength: number) => Promise<void>;
  testIdPrefix?: string;
}

export function CreateTransitionModal({
  open,
  scenes,
  defaultBarLength,
  onClose,
  onCreate,
  testIdPrefix = 'create-transition-modal',
}: CreateTransitionModalProps): React.ReactElement | null {
  const [sourceId, setSourceId] = useState<string>('');
  const [targetId, setTargetId] = useState<string>('');
  const [barLength, setBarLength] = useState<number>(defaultBarLength);
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Re-initialize each time the modal opens: source = first scene, target =
  // second scene (or first if only sources differ), bars = current GUI default.
  useEffect(() => {
    if (open) {
      setSourceId(scenes[0]?.id ?? '');
      setTargetId(scenes[1]?.id ?? scenes[0]?.id ?? '');
      setBarLength(defaultBarLength);
      setIsCreating(false);
      setError(null);
    }
  }, [open, scenes, defaultBarLength]);

  useModalEscape(open, onClose, isCreating);

  if (!open) return null;

  const sourceScene = scenes.find((s) => s.id === sourceId) ?? null;
  const targetScene = scenes.find((s) => s.id === targetId) ?? null;
  const sourceKey = sourceScene?.chordProgression?.key ?? null;
  const targetKey = targetScene?.chordProgression?.key ?? null;
  const compat = keyCompatHint(sourceKey, targetKey);

  const canCreate = !isCreating && !!sourceId && !!targetId;

  const handleCreate = async (): Promise<void> => {
    setError(null);
    setIsCreating(true);
    try {
      await onCreate(sourceId, targetId, barLength);
      onClose();
    } catch (e) {
      setError(plainError(e, 'The transition was not made. Try again.'));
    } finally {
      setIsCreating(false);
    }
  };

  const selectClass =
    'w-full mb-2.5 px-2.5 py-1.5 min-h-[36px] sm:min-h-0 text-base sm:text-xs bg-sas-panel-alt border border-sas-border rounded text-sas-text focus:border-sas-accent focus:outline-none';
  const labelClass = 'block text-[10px] font-mono text-sas-muted uppercase tracking-wider mb-1';

  return (
    <div
      className="fixed inset-0 bg-black/70 sas-modal-backdrop flex items-center justify-center z-[60] p-4"
      data-testid={`${testIdPrefix}-overlay`}
      onClick={isCreating ? undefined : onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Create a transition"
    >
      <div
        className="sas-modal-frame bg-sas-panel border border-sas-border rounded-lg shadow-2xl w-full max-w-md max-h-[90dvh] overflow-y-auto p-5"
        onClick={(e) => e.stopPropagation()}
        data-testid={testIdPrefix}
      >
        <div className="flex items-start justify-between gap-3 mb-3 pb-2.5 border-b border-sas-border/70">
          <div>
            <p className="text-[10px] font-mono uppercase tracking-[0.18em] text-sas-brass mb-0.5">Scene Bridge</p>
            <h2 className="font-display text-base text-sas-text tracking-wide">Create Transition</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isCreating}
            aria-label="Dismiss transition dialog"
            className="min-h-[32px] min-w-[32px] sm:min-h-0 sm:min-w-0 p-1.5 rounded text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* SOURCE */}
        <label className={labelClass} htmlFor={`${testIdPrefix}-source`}>
          From (source scene)
        </label>
        <select
          id={`${testIdPrefix}-source`}
          data-testid={`${testIdPrefix}-source-select`}
          value={sourceId}
          onChange={(e) => setSourceId(e.target.value)}
          className={selectClass}
        >
          {scenes.map((s) => (
            <option key={s.id} value={s.id}>
              {getSceneDisplayName(s)}
            </option>
          ))}
        </select>

        <div className="flex items-center gap-2.5 my-1.5" aria-hidden="true">
          <div className="flex-1 h-px bg-gradient-to-r from-transparent via-sas-border to-sas-brass/40" />
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sas-panel-alt border border-sas-brass/35 text-[11px] font-mono text-sas-brass">
            ✦ ↓ ✦
          </span>
          <div className="flex-1 h-px bg-gradient-to-l from-transparent via-sas-border to-sas-brass/40" />
        </div>

        {/* TARGET */}
        <label className={labelClass} htmlFor={`${testIdPrefix}-target`}>
          To (target scene)
        </label>
        <select
          id={`${testIdPrefix}-target`}
          data-testid={`${testIdPrefix}-target-select`}
          value={targetId}
          onChange={(e) => setTargetId(e.target.value)}
          className={selectClass}
        >
          {scenes.map((s) => (
            <option key={s.id} value={s.id}>
              {getSceneDisplayName(s)}
            </option>
          ))}
        </select>

        {/* BAR LENGTH */}
        <label className={labelClass}>Transition length</label>
        <div className="flex gap-1 mb-1" data-testid={`${testIdPrefix}-bars`}>
          {BAR_OPTIONS.map((b) => (
            <button
              key={b}
              type="button"
              onClick={() => setBarLength(b)}
              aria-pressed={barLength === b}
              data-testid={`${testIdPrefix}-bars-option-${b}`}
              aria-label={`${b} bars`}
              className={`min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 px-2 py-1 text-xs font-medium rounded-sm border transition-colors ${
                barLength === b
                  ? 'bg-sas-accent border-sas-accent text-sas-bg'
                  : 'bg-sas-panel border-sas-border text-sas-text hover:border-sas-accent'
              }`}
            >
              {b}
            </button>
          ))}
        </div>
        <p className="text-[11px] text-sas-text mb-3" data-testid={`${testIdPrefix}-length-note`}>
          This transition will be <span className="font-semibold text-sas-accent">{barLength} bars</span> long.
        </p>

        {/* DERIVED: target key + time signature (both inherited from the
            TARGET scene — Migration 078; read-only, no meter picker) */}
        {targetKey && (
          <p className="text-[11px] text-sas-muted mb-1" data-testid={`${testIdPrefix}-target-key`}>
            Transition will be in{' '}
            <span className="text-sas-text font-medium">
              {targetKey.tonic} {targetKey.mode}
            </span>
            {' · '}
            <span className="text-sas-text font-medium" data-testid={`${testIdPrefix}-target-meter`}>
              {targetScene?.timeSignature ?? '4/4'}
            </span>{' '}
            (takes the target scene&apos;s key and time signature)
          </p>
        )}

        {/* KEY COMPATIBILITY HINT */}
        {compat && (
          <p
            data-testid={`${testIdPrefix}-compat-hint`}
            className={`text-[11px] mb-3 ${
              compat.tone === 'good' ? 'text-green-400' : compat.tone === 'ok' ? 'text-yellow-400' : 'text-sas-danger'
            }`}
          >
            {compat.label} · compatibility {compat.score}/100
            {compat.tone === 'warn' && ' — distant keys; the bridge will modulate to land in the target.'}
          </p>
        )}

        {error && (
          <p className="text-[11px] text-sas-danger mb-2" data-testid={`${testIdPrefix}-error`}>
            {error}
          </p>
        )}

        {/* ACTIONS */}
        <div className="flex justify-end gap-2 mt-2 pt-3 border-t border-sas-border/70">
          <button
            type="button"
            onClick={onClose}
            disabled={isCreating}
            data-testid={`${testIdPrefix}-cancel-btn`}
            className="min-h-[36px] sm:min-h-0 px-3 py-1.5 text-xs rounded border border-sas-border text-sas-muted hover:text-sas-text hover:border-sas-accent transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleCreate()}
            disabled={!canCreate}
            data-testid={`${testIdPrefix}-create-btn`}
            className={`min-h-[36px] sm:min-h-0 inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded border transition-colors ${
              canCreate
                ? 'bg-sas-accent border-sas-accent text-sas-bg hover:bg-sas-accent-hover'
                : 'bg-sas-panel-alt border-sas-border text-sas-muted cursor-not-allowed'
            }`}
          >
            {isCreating && <ArcaneSpinner size="xs" />}
            {isCreating ? 'Generating…' : 'Create'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default CreateTransitionModal;
