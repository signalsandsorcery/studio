/**
 * AnchorMixModal — pick an anchor track and a target peak, then move every
 * fader in the scene by the same dB delta.
 *
 * Two-phase by design:
 *   MEASURE  — `anchorMixPlan` bounces the anchor track fader-neutral and
 *              returns a plan. This stops playback for a few seconds, so it
 *              runs once per anchor track, not once per target.
 *   PREVIEW  — changing the target re-derives the whole plan locally via
 *              `recomputePlanForTarget`. Instant, no engine round-trip. This
 *              only works because the measurement is fader-independent.
 *
 * Follows the inline-Tailwind `open`-prop modal pattern (cf.
 * CreateTransitionModal).
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ANCHOR_MIX_TARGET_MAX_DB,
  ANCHOR_MIX_TARGET_MIN_DB,
  ANCHOR_MIX_TARGET_PRESETS,
  type AnchorMixPlan,
  type AnchorMixSceneTrack,
} from '../../shared/types/anchor-mix.types';
import { formatDb, recomputePlanForTarget } from '../../shared/utils/anchor-mix-math';
import { plainError } from '../../shared/plain-error';

export interface AnchorMixModalProps {
  open: boolean;
  /** Every track in the active scene, for the anchor picker. */
  tracks: AnchorMixSceneTrack[];
  onClose: () => void;
  /** Measure an anchor and return the plan. Should reject so the modal can show why. */
  onPlan: (params: { targetPeakDb: number; anchorTrackId?: string }) => Promise<AnchorMixPlan>;
  /** Commit the move. Should reject so the modal can show why. */
  onApply: (params: { targetPeakDb: number; anchorTrackId?: string }) => Promise<void>;
  /** Default target, so the modal can remember the last one the user picked. */
  defaultTargetPeakDb?: number;
  testIdPrefix?: string;
}

const DEFAULT_TARGET_DB = -8;

export function AnchorMixModal({
  open,
  tracks,
  onClose,
  onPlan,
  onApply,
  defaultTargetPeakDb = DEFAULT_TARGET_DB,
  testIdPrefix = 'anchor-mix-modal',
}: AnchorMixModalProps): React.ReactElement | null {
  // '' = "auto-pick the kick"; anything else is a DB track id.
  const [anchorTrackId, setAnchorTrackId] = useState<string>('');
  const [targetPeakDb, setTargetPeakDb] = useState<number>(defaultTargetPeakDb);
  const [basePlan, setBasePlan] = useState<AnchorMixPlan | null>(null);
  const [isMeasuring, setIsMeasuring] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // `onPlan` and `defaultTargetPeakDb` are read through refs so `measure` — and
  // therefore the measure-on-open effect — can depend on `open` ALONE. The
  // parent (LoopWorkstation) re-renders on every meter tick and hands us a
  // fresh `onPlan` identity each time; an effect that listed it fired one full
  // stop-the-world bounce PER PARENT RENDER, hundreds back to back, with the
  // global render lock held throughout until the modal was closed.
  const onPlanRef = useRef(onPlan);
  const defaultTargetRef = useRef(defaultTargetPeakDb);
  useEffect(() => {
    onPlanRef.current = onPlan;
    defaultTargetRef.current = defaultTargetPeakDb;
  }, [onPlan, defaultTargetPeakDb]);

  const measure = useCallback(
    async (trackId: string, target: number): Promise<void> => {
      setError(null);
      setIsMeasuring(true);
      setBasePlan(null);
      try {
        const plan = await onPlanRef.current({
          targetPeakDb: target,
          ...(trackId ? { anchorTrackId: trackId } : {}),
        });
        setBasePlan(plan);
        // The service may have auto-picked (or tie-broken) the anchor. Reflect
        // its choice in the picker so a later Apply targets the same track —
        // otherwise re-measuring could silently land on a different kick.
        setAnchorTrackId(plan.anchor.trackDbId);
      } catch (e) {
        setError(plainError(e, 'The track could not be measured. Try again.'));
      } finally {
        setIsMeasuring(false);
      }
    },
    // Deliberately empty: `measure` MUST keep one identity for the whole
    // lifetime of the modal, or the effect below re-fires a bounce.
    []
  );

  // Measure once per OPEN. Re-measuring is an explicit gesture (changing the
  // anchor track) because it stops playback — so `open` is the only thing this
  // effect may react to.
  useEffect(() => {
    if (!open) return;
    const target = defaultTargetRef.current;
    setAnchorTrackId('');
    setTargetPeakDb(target);
    setBasePlan(null);
    setIsApplying(false);
    setError(null);
    void measure('', target);
  }, [open, measure]);

  if (!open) return null;

  // The live preview: the measured plan re-solved for the current target.
  const plan = basePlan ? recomputePlanForTarget(basePlan, targetPeakDb) : null;
  const busy = isMeasuring || isApplying;
  const canApply = !busy && !!plan && plan.tracks.length > 0;

  const handleAnchorChange = (trackId: string): void => {
    setAnchorTrackId(trackId);
    void measure(trackId, targetPeakDb);
  };

  const handleApply = async (): Promise<void> => {
    if (!plan) return;
    setError(null);
    setIsApplying(true);
    try {
      await onApply({ targetPeakDb, anchorTrackId: plan.anchor.trackDbId });
      onClose();
    } catch (e) {
      setError(plainError(e, 'The mix was not anchored. Try again.'));
    } finally {
      setIsApplying(false);
    }
  };

  const selectClass =
    'w-full mb-3 px-2 py-1 text-xs bg-sas-panel-alt border border-sas-border rounded-sm text-sas-text focus:border-sas-accent focus:outline-none disabled:opacity-50';
  const labelClass = 'block text-[10px] text-sas-muted uppercase tracking-wide mb-1';

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60] p-4"
      data-testid={`${testIdPrefix}-overlay`}
      onClick={busy ? undefined : onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Anchor mix"
    >
      <div
        className="bg-sas-panel border border-sas-border rounded-md shadow-xl w-full max-w-md p-4"
        onClick={(e) => e.stopPropagation()}
        data-testid={testIdPrefix}
      >
        <h2 className="text-sm font-medium text-sas-text uppercase tracking-wide mb-1">Anchor Mix</h2>
        <p className="text-[11px] text-sas-muted mb-3">
          Every track moves by the same amount, so the balance you have stays exactly as it is.
        </p>

        {/* ANCHOR TRACK */}
        <label className={labelClass} htmlFor={`${testIdPrefix}-anchor`}>
          Anchor track
        </label>
        <select
          id={`${testIdPrefix}-anchor`}
          data-testid={`${testIdPrefix}-anchor-select`}
          value={anchorTrackId}
          disabled={busy}
          onChange={(e) => handleAnchorChange(e.target.value)}
          className={selectClass}
        >
          <option value="">Auto — the kick</option>
          {tracks.map((t) => (
            <option key={t.trackDbId} value={t.trackDbId}>
              {t.name}
              {t.role ? ` · ${t.role}` : ''}
            </option>
          ))}
        </select>

        {/* TARGET PEAK */}
        <label className={labelClass}>Target peak</label>
        <div className="flex gap-1 mb-2" data-testid={`${testIdPrefix}-targets`}>
          {ANCHOR_MIX_TARGET_PRESETS.map((db) => (
            <button
              key={db}
              type="button"
              disabled={busy}
              onClick={() => setTargetPeakDb(db)}
              aria-pressed={targetPeakDb === db}
              data-testid={`${testIdPrefix}-target-option-${Math.abs(db)}`}
              className={`px-2 py-1 text-xs font-medium rounded-sm border transition-colors disabled:opacity-50 ${
                targetPeakDb === db
                  ? 'bg-sas-accent border-sas-accent text-sas-bg'
                  : 'bg-sas-panel border-sas-border text-sas-text hover:border-sas-accent'
              }`}
            >
              {db}
            </button>
          ))}
          <input
            type="number"
            aria-label="Custom target peak in dBFS"
            data-testid={`${testIdPrefix}-target-custom`}
            value={targetPeakDb}
            disabled={busy}
            min={ANCHOR_MIX_TARGET_MIN_DB}
            max={ANCHOR_MIX_TARGET_MAX_DB}
            step={0.5}
            onChange={(e) => {
              const next = Number(e.target.value);
              if (!Number.isFinite(next)) return;
              setTargetPeakDb(
                Math.max(ANCHOR_MIX_TARGET_MIN_DB, Math.min(ANCHOR_MIX_TARGET_MAX_DB, next))
              );
            }}
            className="w-16 px-2 py-1 text-xs bg-sas-panel-alt border border-sas-border rounded-sm text-sas-text focus:border-sas-accent focus:outline-none disabled:opacity-50"
          />
        </div>

        {/* MEASUREMENT + DELTA */}
        {isMeasuring && (
          <p className="text-[11px] text-sas-muted mb-3" data-testid={`${testIdPrefix}-measuring`}>
            Measuring… (this bounces one track, so playback stops for a moment)
          </p>
        )}

        {plan && !isMeasuring && (
          <>
            <p className="text-[11px] text-sas-text mb-2" data-testid={`${testIdPrefix}-summary`}>
              <span className="font-semibold text-sas-accent">{plan.anchor.name}</span> peaks at{' '}
              <span className="font-semibold">{formatDb(plan.anchor.effectivePeakDb)}</span> → target{' '}
              <span className="font-semibold">{formatDb(plan.targetPeakDb)}</span>
              {' ⇒ '}
              <span className="font-semibold text-sas-accent">{formatDb(plan.deltaDb)}</span> across{' '}
              {plan.tracks.length} track{plan.tracks.length === 1 ? '' : 's'}
            </p>

            {plan.clamped && (
              <p className="text-[11px] text-yellow-400 mb-2" data-testid={`${testIdPrefix}-clamp-warning`}>
                Not enough headroom for the full move — the{' '}
                {plan.clamped.reason === 'ceiling' ? 'loudest' : 'quietest'} track would leave the
                fader range. Applying {formatDb(plan.deltaDb)} instead, which lands{' '}
                {plan.anchor.name} at {formatDb(plan.clamped.achievedAnchorPeakDb)}.
              </p>
            )}

            {plan.warnings.map((w, i) => (
              <p
                key={i}
                className="text-[11px] text-sas-muted mb-2"
                data-testid={`${testIdPrefix}-warning-${i}`}
              >
                {w}
              </p>
            ))}

            {/* BEFORE → AFTER */}
            <div
              className="max-h-40 overflow-y-auto border border-sas-border rounded-sm mb-3"
              data-testid={`${testIdPrefix}-preview`}
            >
              {plan.tracks.map((t) => (
                <div
                  key={t.trackDbId}
                  data-testid={`${testIdPrefix}-preview-row`}
                  className="flex items-center justify-between px-2 py-1 text-[11px] border-b border-sas-border/40 last:border-b-0"
                >
                  <span className="text-sas-text truncate mr-2">{t.name}</span>
                  <span className="text-sas-muted whitespace-nowrap tabular-nums">
                    {t.fromDb.toFixed(1)} → <span className="text-sas-text">{t.toDb.toFixed(1)}</span> dB
                  </span>
                </div>
              ))}
              {plan.skipped.map((s) => (
                <div
                  key={s.trackDbId}
                  data-testid={`${testIdPrefix}-skipped-row`}
                  className="flex items-center justify-between px-2 py-1 text-[11px] border-b border-sas-border/40 last:border-b-0 opacity-60"
                >
                  <span className="text-sas-muted truncate mr-2">{s.name}</span>
                  <span className="text-sas-muted whitespace-nowrap">
                    {s.reason === 'fader-off'
                      ? 'fader off — left alone'
                      : s.reason === 'animated-fade'
                        ? 'animated fade — left alone'
                        : 'not in the engine'}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}

        {error && (
          <p className="text-[11px] text-sas-danger mb-2" data-testid={`${testIdPrefix}-error`}>
            {error}
          </p>
        )}

        {/* ACTIONS */}
        <div className="flex justify-end gap-2 mt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            data-testid={`${testIdPrefix}-cancel-btn`}
            className="px-3 py-1 text-xs rounded-sm border border-sas-border text-sas-muted hover:text-sas-text disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleApply()}
            disabled={!canApply}
            data-testid={`${testIdPrefix}-apply-btn`}
            className={`px-3 py-1 text-xs rounded-sm border transition-colors ${
              canApply
                ? 'bg-sas-accent border-sas-accent text-sas-bg hover:opacity-90'
                : 'bg-sas-panel border-sas-border text-sas-muted cursor-not-allowed'
            }`}
          >
            {isApplying ? 'Anchoring…' : 'Anchor'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default AnchorMixModal;
