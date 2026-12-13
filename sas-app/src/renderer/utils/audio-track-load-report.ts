/**
 * S-458 S-5 / R-3: what a track load could not do reaches the user as one warning toast, without
 * repeating itself.
 *
 * `audio-track:load-to-engine` reports an unreadable engine track list, a clip that would not add, or a
 * duplicate it could not remove; the synth full reload reports its audio-clip restore failures. The
 * LoopWorkstation callers only logged these. Rules:
 *  - a scene's problems are toasted only when they are NEW since that scene's previous load (a run of
 *    scene switches or undos does not repeat a standing problem; one that clears and comes back does);
 *  - "Audio file missing" lines are left out: `track:file-missing` already surfaces them;
 *  - from the synth result, only the audio-clip lines are taken (its other errors have their own reports).
 */

import type { ToastOptions } from '../types/toast';

export interface TrackLoadResult {
  success?: boolean;
  error?: string;
  errors?: string[];
  skipped?: boolean;
  deferred?: boolean;
}

export type TrackLoadKind = 'audio' | 'synth';

const FILE_MISSING = /^Audio file missing for /;
const SYNTH_AUDIO_CLIP = /^Audio clip /;

/** The problems of one load result worth a toast (before de-duplication). */
export function trackLoadProblems(result: TrackLoadResult | null | undefined, kind: TrackLoadKind): string[] {
  if (!result || result.skipped || result.deferred) return [];
  const list = [
    ...(kind === 'audio' && result.success === false ? [result.error || 'Audio tracks did not load'] : []),
    ...(Array.isArray(result.errors) ? result.errors : []),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  return list.filter((p) => !FILE_MISSING.test(p) && (kind === 'audio' || SYNTH_AUDIO_CLIP.test(p)));
}

/** The warning toast for a list of (new) problems; null when there are none. */
export function trackLoadToastOptions(problems: string[], failed: boolean): ToastOptions | null {
  if (problems.length === 0) return null;
  const shown = problems.slice(0, 3).join('\n');
  const more = problems.length > 3 ? `\n…and ${problems.length - 3} more` : '';
  return {
    type: 'warning',
    title: failed ? 'Audio tracks did not load' : 'Some audio tracks did not load fully',
    message: `${shown}${more}`,
    duration: 8000,
  };
}

/** scope key (kind + scene) → the problems its previous load reported. */
const lastProblems = new Map<string, Set<string>>();

/** Test hook. @internal */
export function _resetTrackLoadReportsForTesting(): void {
  lastProblems.clear();
}

/**
 * Log the result and toast its problems that are new since the previous load of the same scene, through
 * the app's global toast hook.
 */
export function reportTrackLoadResult(
  result: TrackLoadResult | null | undefined,
  kind: TrackLoadKind,
  sceneId: string | null | undefined,
  where: string,
): void {
  if (!result || result.skipped || result.deferred) return;
  const key = `${kind}|${sceneId ?? 'active'}`;
  const problems = trackLoadProblems(result, kind);
  const previous = lastProblems.get(key) ?? new Set<string>();
  lastProblems.set(key, new Set(problems));
  const fresh = problems.filter((p) => !previous.has(p));
  const toast = trackLoadToastOptions(fresh, kind === 'audio' && result.success === false);
  if (!toast) return;
  console.warn(`[LoopWorkstation] ${where}: ${kind} track load problems:`, fresh);
  const show = (window as unknown as { showToast?: (o: ToastOptions) => unknown }).showToast;
  show?.(toast);
}
