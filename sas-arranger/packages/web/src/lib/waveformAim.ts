/**
 * Waveform aim — what a click (or a hovering mouse) on the waveform at time
 * `sec` would select. Steve 2026-08-28: "put your mouse over the waveform,
 * click, and the feedback view comes into focus for that section."
 *
 * The rule is the now-playing chip's rule (targetAtTime): a seam is hit
 * inside its CORE blend window, otherwise the section under the cursor. The
 * hover overlay and the click share this ONE function, so the window you
 * see lit up under the mouse is exactly the window a click aims at.
 *
 * Selection stays EXPLICIT (Player.tsx header): the playhead never selects;
 * a click is the user saying what they are talking about.
 */
import { targetAtTime, type FeedbackTarget } from './feedbackTargets';

export interface AimWindow {
  target: FeedbackTarget;
  startSec: number;
  endSec: number;
}

export function aimAtTime(targets: FeedbackTarget[], sec: number): AimWindow | null {
  const target = targetAtTime(targets, sec);
  if (!target) return null;
  return target.kind === 'seam'
    ? {
        target,
        startSec: target.coreStartSec ?? target.startSec,
        endSec: target.coreEndSec ?? target.endSec,
      }
    : { target, startSec: target.startSec, endSec: target.endSec };
}
