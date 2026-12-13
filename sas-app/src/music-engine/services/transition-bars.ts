/**
 * Transition bar-count policy.
 *
 * Pure helpers that map scene bar counts to transition bar counts.
 * Scenes are `{2, 4, 8, 16}`; transitions stay `{2, 4, 8}`. A 16-bar
 * destination scene resolves to an 8-bar transition (the longest still-
 * allowed length, so the transition feels proportional to the long
 * destination).
 *
 * Single source of truth — used by:
 *   - the transition planner / generator to set `ab.bar_count`
 *   - the transition validator to verify `ab.bar_count` against `sceneB.bar_count`
 *   - the fill synthesizer to size the fill MIDI clip
 *   - main-process resolver (`transition-bars-resolver.ts`) re-exports this
 */

/** Scene bar counts that the app supports. */
export const ALLOWED_SCENE_BARS = [2, 4, 8, 16] as const;
export type AllowedSceneBars = (typeof ALLOWED_SCENE_BARS)[number];

/** Transition bar counts. Note: 16 is intentionally NOT here. */
export const ALLOWED_TRANSITION_BARS = [2, 4, 8] as const;
export type AllowedTransitionBars = (typeof ALLOWED_TRANSITION_BARS)[number];

export function isAllowedSceneBars(n: number): n is AllowedSceneBars {
  return n === 2 || n === 4 || n === 8 || n === 16;
}

export function isAllowedTransitionBars(n: number): n is AllowedTransitionBars {
  return n === 2 || n === 4 || n === 8;
}

/**
 * Map a destination scene's bar count to the transition's bar count.
 * 2/4/8 pass through; 16 → 8.
 */
export function resolveTransitionBarsForScene(sceneBars: number): AllowedTransitionBars {
  if (sceneBars === 2 || sceneBars === 4 || sceneBars === 8) return sceneBars;
  if (sceneBars === 16) return 8;
  throw new Error(
    `resolveTransitionBarsForScene: sceneBars must be one of {2, 4, 8, 16}, got ${sceneBars}`,
  );
}
