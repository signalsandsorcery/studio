/**
 * Trial 1 (Steve's first new-engine trial, 2026-11-12: "I would have expected to see a default scene?"): a project made
 * with "New project (new engine)" starts with one scene, the way a legacy New does (project-lifecycle.ts
 * `binding:bindWithPath`: one 4-bar scene at position 0 with a randomized I-IV-V-I / i-iv-v-i progression in a random
 * key, the project's active scene, assigned to loop-a).
 *
 * On the core this is:
 *   1. ONE `scene.insert {deckId: 'loop-a', index: 0, clips: [], scene}` intent; the scene carries its key and chords
 *      (a client's params take the app-data fields as defaults when absent, sas-engine-core `types.rs` `de_scene`), so
 *      the seed is one write and one undo step;
 *   2. `scene.activate {sceneId}`, the core's session method (`crates/core/src/session.rs`: no seq, no undo), so loop-a's
 *      active scene is the new scene and the panels and the deck have a scene to work on.
 *
 * The scene is named "Scene 1": the legacy New names its scene by its uuid and shows `Scene <position + 1>`; on a core
 * project the DTO shows the core's name (core-dto-adapter.ts), so the user sees the same label.
 *
 * Pure apart from the injected deps: nothing here reads the music DB, and a project that already holds a scene is left
 * as it is (a New whose create raced another writer, or a reopen, never gets a second scene).
 */

import { coreChordsFromLegacy, type LegacyProgression } from './core-chords';
import { coreScenes, type CoreDocument, type CoreMeter } from './core-document';
import type { CoreIntent, CoreWriteResult } from './core-intents';

/** The default scene's name (what a legacy New shows for its first scene). */
export const DEFAULT_CORE_SCENE_NAME = 'Scene 1';
/** The default scene's length (the legacy New's `length_bars`). */
export const DEFAULT_CORE_SCENE_BARS = 4;

const TONICS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const MODES = ['major', 'minor'] as const;

/**
 * The legacy New's randomized progression, unchanged: a random tonic and mode, then I-IV-V-I (major) or i-iv-v-i
 * (minor), each chord on four consecutive beat slots (16 entries for 4 bars of 4/4), and a seed below 100000.
 * `random` is `Math.random` in the app (injected for the tests).
 */
export function defaultSceneProgression(random: () => number): LegacyProgression {
  const pick = <T>(xs: readonly T[]): T => xs[Math.min(xs.length - 1, Math.floor(random() * xs.length))] as T;
  const tonic = pick(TONICS);
  const mode = pick(MODES);
  const degree = (semitones: number): string => TONICS[(TONICS.indexOf(tonic) + semitones) % 12] as string;
  const quality = mode === 'major' ? 'maj' : 'min';
  const pattern = [tonic, degree(5), degree(7), tonic];
  const chords = pattern.flatMap((root, chordIndex) =>
    [0, 1, 2, 3].map((beat) => ({ root, quality, position: chordIndex * 4 + beat }))
  );
  return { key: { tonic, mode }, chords, barsPerChord: 1, locked: false, seed: Math.floor(random() * 100000) };
}

export interface DefaultSceneInsert {
  sceneId: string;
  intent: CoreIntent;
  /** Chord entries the scene's grid could not hold (a meter with fewer than 16 slots in 4 bars). */
  dropped: string[];
}

/**
 * The `scene.insert` intent of the default scene in the project's meter. A progression the core would refuse is left
 * out (the scene is still made, with no chords): the scene matters more than its chords.
 */
export function defaultSceneInsert(sceneId: string, meter: CoreMeter, progression: LegacyProgression): DefaultSceneInsert {
  const scene: Record<string, unknown> = {
    id: sceneId,
    name: DEFAULT_CORE_SCENE_NAME,
    lengthBars: DEFAULT_CORE_SCENE_BARS,
    meter: { num: meter.num, den: meter.den },
    levelDb: 0,
    muted: false,
    buses: [],
    tracks: [],
  };
  let dropped: string[] = [];
  const conv = coreChordsFromLegacy(progression, { lengthBars: DEFAULT_CORE_SCENE_BARS, meter });
  if (conv.ok) {
    dropped = conv.dropped;
    if (conv.key) scene.key = { tonic: conv.key.tonic, mode: conv.key.mode };
    if (conv.chords.segments.length > 0) {
      scene.chords = { locked: conv.chords.locked, seed: conv.chords.seed, segments: conv.chords.segments.map((s) => ({ ...s })) };
    }
  } else {
    dropped = [`the progression (${conv.error})`];
  }
  return { sceneId, intent: { command: 'scene.insert', params: { deckId: 'loop-a', index: 0, clips: [], scene } }, dropped };
}

/** The same scene for `project.new {scene}` (#683): a new project's meter is the core's default, 4/4. */
export function newProjectScene(sceneId: string, random: () => number): Record<string, unknown> {
  return defaultSceneInsert(sceneId, { num: 4, den: 4 }, defaultSceneProgression(random)).intent.params.scene as Record<string, unknown>;
}

export interface SeedDefaultSceneDeps {
  /** The held document of the project just made, or null while none is held. */
  document(): CoreDocument | null;
  /** submitCoreIntents (the write lane, read-your-writes). */
  submit(intents: readonly CoreIntent[], opts: { baseSeq?: number; baseEpoch?: string | null }): Promise<CoreWriteResult<unknown>>;
  /** `scene.activate {sceneId}` on the core (the session; no undo step). */
  activate(sceneId: string): Promise<{ ok: boolean; error?: string }>;
  /** Re-read the document so the session's active scene is in it before the renderer reloads. */
  resync?(): Promise<void>;
  newId(): string;
  random(): number;
  log(message: string): void;
  warn(message: string): void;
}

export type SeedDefaultSceneResult =
  | { seeded: true; sceneId: string; activated: boolean }
  | { seeded: false; reason: string };

/** Make the default scene of a fresh core project (see the header). Never throws; a failure is logged and returned. */
export async function seedCoreDefaultScene(deps: SeedDefaultSceneDeps): Promise<SeedDefaultSceneResult> {
  try {
    const doc = deps.document();
    if (!doc) return { seeded: false, reason: 'the project document is not loaded' };
    if (doc.readOnly !== null || doc.mode !== 'readWrite') return { seeded: false, reason: 'the project is read-only' };
    if (coreScenes(doc.project).length > 0) return { seeded: false, reason: 'the project already holds a scene' };
    const ins = defaultSceneInsert(deps.newId(), doc.project.meter, defaultSceneProgression(deps.random));
    if (ins.dropped.length > 0) deps.warn(`[CoreProject] default scene: left out ${ins.dropped.join('; ')}`);
    // baseSeq: a scene another writer inserted since the read refuses this one (SEQ_CONFLICT), never a second scene.
    const w = await deps.submit([ins.intent], { baseSeq: doc.seq, baseEpoch: doc.openEpoch ?? null });
    if (!w.ok) {
      deps.warn(`[CoreProject] default scene not made: ${w.errorCode}: ${w.error}`);
      return { seeded: false, reason: `${w.errorCode}: ${w.error}` };
    }
    // S-561 NIT: the insert awaited the write lane; another open may have replaced the project since. Re-read the held
    // document and activate only on the same open of the same project (the activate goes to whatever core project is
    // current, and a scene id it does not hold would be refused at best). The scene stands in its own project.
    const now = deps.document();
    if (!now || now.project.id !== doc.project.id || now.openEpoch !== doc.openEpoch) {
      deps.warn(`[CoreProject] default scene ${ins.sceneId} made, not activated: the project changed before scene.activate`);
      return { seeded: true, sceneId: ins.sceneId, activated: false };
    }
    let activated = false;
    try {
      const a = await deps.activate(ins.sceneId);
      activated = a.ok;
      if (!a.ok) deps.warn(`[CoreProject] default scene ${ins.sceneId} made but not activated: ${a.error ?? 'scene.activate refused'}`);
    } catch (err) {
      deps.warn(`[CoreProject] default scene ${ins.sceneId} made but not activated: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await deps.resync?.();
    } catch (err) {
      deps.warn(`[CoreProject] re-read after the default scene failed (the store catches up on its own): ${err instanceof Error ? err.message : String(err)}`);
    }
    deps.log(`[CoreProject] default scene ${ins.sceneId} (${DEFAULT_CORE_SCENE_NAME}, ${DEFAULT_CORE_SCENE_BARS} bars)${activated ? ', active on loop-a' : ''}`);
    return { seeded: true, sceneId: ins.sceneId, activated };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    deps.warn(`[CoreProject] default scene not made: ${why}`);
    return { seeded: false, reason: why };
  }
}
