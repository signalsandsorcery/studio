/**
 * S-270 (Steve, D-106 / D-107) / S-321 (D-129) — "Match scene levels": what the desktop flow asks for
 * and answers. Shared by the IPC, the agent tool and the arranger's button / Details panel. One gain per
 * scene, so every scene plays at the same perceived (overall) loudness — the default — or the same kick
 * loudness ('kick', the S-270 mode); the balance of the tracks inside a scene is never touched.
 */

/** What the scenes are matched on (contract `KickMatchOn`): whole-scene loudness, or the kick. */
export type KickLevelsMatchOn = 'overall' | 'kick';

/** The solver's knobs (contract `KickMatchOptions`, the ones a person or an agent may set). */
export interface KickLevelsRequest {
  /** false = a dry run: measure and solve, change nothing. Default true. */
  apply?: boolean;
  /** S-321: match every scene's overall loudness (default) or the kick scenes' kick. */
  matchOn?: KickLevelsMatchOn;
  /** The most a scene may be raised (dB ≥ 0). Default 6. */
  maxBoostDb?: number;
  /** The most a scene may be lowered (dB, positive). Default 12. */
  maxCutDb?: number;
  /** The pre-master ceiling's floor (dBTP). Default −1. */
  ceilingDbtp?: number;
  /** Scene ids left exactly as they are. */
  exclude?: string[];
}

/** One scene in the result (the Details table and the tool's reply). */
export interface KickLevelsRow {
  sceneId: string;
  name: string;
  /** How it was matched: on its kick, on its overall loudness, or not at all (overall in 'overall' mode). */
  basis: 'kick' | 'overall' | 'excluded';
  /** Why overall (no kick / unclear) or excluded (asked to / not measurable). */
  reason?: 'no-kick' | 'low-confidence' | 'excluded' | 'unmeasured';
  /** The layers judged to be the kick (display names), the dominant one first. */
  kickLayers: string[];
  /** Kick event loudness (LUFS units) — null without a kick. */
  kickLufs: number | null;
  /** The scene's integrated loudness (LUFS). */
  overallLufs: number | null;
  confidence: number | null;
  /** The scene's pre-master true peak (dBTP), without scene gain. */
  peakDbtp: number | null;
  /** Headroom to the ceiling before the gain (dB). */
  headroomDb: number | null;
  /** The gain the match gives (dB, 0.1 steps); null = left as it is. */
  gainDb: number | null;
  /** The scene's gain in the arrangement now (after an apply: the new one). */
  currentGainDb: number | null;
  /** Who set the current gain. */
  source: 'kick-match' | 'manual' | null;
  capped?: 'cut' | 'boost' | 'headroom';
  /** Target − result (dB): + = under the target. Present when capped. */
  residualDb?: number;
  /** The analysis's reasons (low confidence) and caveats. */
  notes: string[];
  /** Its stored kick match was measured from other stems / levels than today's. */
  stale: boolean;
}

/**
 * A layer the match did not hear (S-270c): it is in an arranged scene but was not measured.
 *  - not-loaded: a loop of a scene not opened since the project was opened. Loops load per scene,
 *    and until then the arrangement leaves it out (it does not play there either). Opening the
 *    scene loads it.
 *  - no-stem: it plays, but its stem did not render (a failed or refused render).
 */
export interface KickLevelsUnmeasured {
  trackId: string;
  name: string;
  sceneId: string;
  scene: string;
  reason: 'not-loaded' | 'no-stem';
}

export interface KickLevelsOutcome {
  /**
   * applied · already-matched (nothing to change) · dry-run · no-kick (no confident kick scene:
   * nothing changed) · empty (no scenes in the arrangement).
   */
  status: 'applied' | 'already-matched' | 'dry-run' | 'no-kick' | 'empty';
  /** One sentence or two, in the mode's words ("Scene levels matched …" / "Kicks matched …"). */
  summary: string;
  kickTargetLufs: number | null;
  overallTargetLufs: number | null;
  /** The pre-master ceiling the headrooms are measured to (dBTP). */
  ceilingDbtp: number;
  rows: KickLevelsRow[];
  /** Layers in arranged scenes that were not measured, and why (none = everything was heard). */
  notMeasured?: KickLevelsUnmeasured[];
  /** The options the solve used (defaults filled in; `matchOn` = the mode it matched on). */
  options: Required<Omit<KickLevelsRequest, 'apply'>>;
  /** The analysis version (kp-1 / kp-2) and the verify pass that produced the gains. */
  analysis: string;
  pass: number;
}
