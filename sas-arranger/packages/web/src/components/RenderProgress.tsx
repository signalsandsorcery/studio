/**
 * Cloud-render progress.
 *
 * A draft render is a multi-minute job — stems download, the plan compiles,
 * every block mixes, the master bounces, LUFS + peaks measure, then an AAC
 * encode and three uploads. The old UI said "Cloud worker is rendering…" and
 * left the user guessing whether it had hung.
 *
 * Honesty rules this component:
 *   - The PHASES are the ones the gateway actually reports (`queued` →
 *     `rendering` → ready). We never invent sub-step completion.
 *   - The bar is labelled an ESTIMATE and never reaches 100% before the
 *     render actually lands; past the estimate it says so instead of sitting
 *     at a fake 99%.
 *   - The wait is stated up front, in minutes, before the user wonders.
 */
import { useEffect, useState } from 'react';
import { formatTime, type DraftStatus } from '@signalsandsorcery/arranger-contract';

import { elapsedSecondsSince } from '../lib/serverTime';

/**
 * Display-only expectation for a full render, in seconds. Not a timeout and
 * not a promise — it only shapes the estimated bar and the copy. Tune it if
 * typical renders move.
 */
export const RENDER_ESTIMATE_SEC = 240;

/** The bar stops here until the render actually reports ready. */
const MAX_ESTIMATED_FRACTION = 0.95;

export interface RenderProgressProps {
  status: DraftStatus;
  /** Draft `created_at` (naive UTC from the gateway). */
  createdAt: string | null;
  /** Set while a verbal edit is being applied — names it in the caption. */
  pendingInstruction?: string | null;
}

interface Phase {
  key: string;
  label: string;
  detail: string;
}

/** What the worker really does, in the order it really does it. */
const PHASES: Phase[] = [
  { key: 'queued', label: 'Queued', detail: 'waiting for a cloud render worker' },
  {
    key: 'rendering',
    label: 'Mixing & rendering',
    detail: 'fetching layers → mixing every block → bouncing the master → encoding',
  },
  { key: 'ready', label: 'Ready', detail: 'streaming to this player' },
];

export function RenderProgress({
  status,
  createdAt,
  pendingInstruction,
}: RenderProgressProps): JSX.Element {
  // Local fallback clock: used when created_at is unusable (clock skew, or a
  // draft whose timestamp the gateway did not send).
  const [firstSeen] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const elapsedSec = elapsedSecondsSince(createdAt, now) ?? (now - firstSeen) / 1000;
  const activeIndex = status === 'queued' ? 0 : 1;
  const overEstimate = elapsedSec > RENDER_ESTIMATE_SEC;
  const fraction = Math.min(MAX_ESTIMATED_FRACTION, elapsedSec / RENDER_ESTIMATE_SEC);

  return (
    <div className="render-progress" role="status" aria-live="polite">
      <div className="render-progress-head">
        <span className="render-progress-title">
          {pendingInstruction ? `Applying "${pendingInstruction}"` : 'Rendering this mix in the cloud'}
        </span>
        <span className="render-progress-clock">{formatTime(elapsedSec)} elapsed</span>
      </div>

      <div
        className={`render-bar ${status === 'queued' ? 'indeterminate' : ''}`}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        {...(status === 'queued' ? {} : { 'aria-valuenow': Math.round(fraction * 100) })}
      >
        <div
          className="render-bar-fill"
          style={status === 'queued' ? undefined : { width: `${fraction * 100}%` }}
        />
      </div>

      <ol className="render-phases">
        {PHASES.map((phase, index) => {
          const state = index < activeIndex ? 'done' : index === activeIndex ? 'active' : 'todo';
          return (
            <li key={phase.key} className={`render-phase ${state}`}>
              <span className="render-phase-mark">
                {state === 'done' ? '✓' : state === 'active' ? '▸' : '·'}
              </span>
              <span className="render-phase-label">{phase.label}</span>
              <span className="render-phase-detail">{phase.detail}</span>
            </li>
          );
        })}
      </ol>

      <p className="render-progress-note">
        {overEstimate
          ? 'Still going — long arrangements and cold caches can push past the usual few minutes. ' +
            'It keeps rendering whether or not this stays open.'
          : 'This usually takes a few minutes. The bar is an estimate from elapsed time, not a ' +
            'measurement — you can leave this open or come back later.'}
      </p>
    </div>
  );
}
