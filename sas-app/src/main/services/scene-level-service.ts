/**
 * S-374 (D-166) — a scene's LEVEL, heard everywhere the scene plays, like a panel bus's volume.
 *
 * On a core project (.sasproject) a scene's level is the document's scene strip: the scene card, scene_set_level and
 * arrangement_set_scene_gain go to the core (ipc-handlers/scene.ts `coreSceneCard*`, the core tool handlers), never here.
 *
 * S-591C (item 4, the DB layer): this service kept each scene's level in the retired music DB (scene-level-store.ts, a
 * 'sas.scene' plugin_data row), for the bound LEGACY project. No legacy project is ever bound once the DB is retired at
 * start-up (D-672: the binding store's resolveBoundProject() is null for the whole process), so every path that read or
 * wrote a level stopped at its "no project" check: the cards read no levels, a set is refused 'no_project', no level is
 * ever applied (every scene plays at 0 dB, which needs no engine call). The DB port and every path behind that check
 * are gone; the answers are the ones production gave:
 *   - view() / levels(): nothing (absent = 0 dB);
 *   - setLevel() / setLevels(): { ok: false, reason: 'no_project', message: 'No project is open.' };
 *   - ensureApplied(): nothing to apply (a 0 dB scene needs no call);
 *   - onProjectLoaded(): forgets what the engine was told (the probe and the meter stream's id map); nothing to apply.
 * What still talks to the engine is what ran without a project: the support probe (scene:getLevels' `supported`) and
 * the meter stream's engine id → scene id map (translateEngineIds).
 *
 * An engine from before S-374 answers METHOD_NOT_FOUND: logged once, the control is disabled (`support === 'no'`).
 */
import * as fs from 'fs/promises';
import { retryOnBusy } from '../../shared/retry-fs';

import type { BridgeResult, SceneInfo } from '../../audio-engine/bridge-interface';
import type { SceneGain, SceneGainMatch } from '@signalsandsorcery/arranger-contract';
import { isDeckCloneName } from './deck-clone-name';

/** The engine calls the service makes (a EngineClient satisfies it). */
export interface SceneLevelEngine {
  getSceneList(): Promise<BridgeResult<SceneInfo[]>>;
  sceneGetVolume(sceneId: string): Promise<BridgeResult<{ volumeDb: number }>>;
}

export interface SceneLevelServiceDeps {
  engine(): Promise<SceneLevelEngine>;
  now?(): number;
}

/** What the cards read (scene:getLevels): the level each scene plays at, and what it is made of. */
export interface SceneLevelView {
  /** Scene id → the level it plays at (L + any legacy G); absent = 0 dB. */
  levels: Record<string, number>;
  /** Scene id → its legacy scene gain G (heard in the arrangement only), when it has one. */
  legacy: Record<string, number>;
  /**
   * Scene id → its level as the contract's SceneGain (the total, and who set it — L's provenance, else
   * G's — with Match's evidence): what the arrangement's section badge shows.
   */
  gains: Record<string, SceneGain>;
}

/** One level to set: `levelDb` is the level the scene should play at (any legacy gain is absorbed). */
export interface SceneLevelWrite {
  sceneId: string;
  levelDb: number;
  /** Set by Match (with its evidence); absent = by hand. */
  provenance?: { source: 'kick-match'; match?: SceneGainMatch };
}

/** Who to announce a change as (a `scene:level-changed` the service emits itself); absent = nobody (the tool emits its own). */
export type SceneLevelAnnounce = 'user' | 'agent' | 'system';

/** Whether the running engine plays scene levels. */
export type SceneLevelSupport = 'unknown' | 'yes' | 'no';

/** What reached the engine (the DB is written either way, except on 'unsupported'). */
export type SceneLevelEngineOutcome = 'applied' | 'not-in-engine' | 'unsupported' | 'failed';

export type SetSceneLevelResult =
  | {
      ok: true;
      levelDb: number;
      /** The level it played at before (L + any legacy G). */
      previousDb: number;
      engine: SceneLevelEngineOutcome;
      /** D-167: the legacy scene gain this set absorbed (cleared from the arrangement), when there was one. */
      absorbedLegacyDb?: number;
    }
  | { ok: false; reason: 'no_project' | 'not_found' | 'unsupported' | 'failed'; message: string };

export type SetSceneLevelsResult =
  | { ok: true; results: Array<{ sceneId: string; levelDb: number; previousDb: number; engine: SceneLevelEngineOutcome; absorbedLegacyDb?: number }> }
  | { ok: false; reason: 'no_project' | 'not_found' | 'unsupported' | 'failed'; message: string };

const PROBE_SCENE_ID = '__sas_scene_level_probe__';
/** An engine id the scene list did not map is asked about again only after this long (a new scene maps at once). */
const UNMAPPED_RECHECK_MS = 30_000;

/** Engine folders that stream scene levels but are not scenes: deck clones (`perf_…`), the pool, deck folders. */
function isNotAScene(name: string): boolean {
  return isDeckCloneName(name) || name.startsWith('__') || name.startsWith('Deck: ');
}

export class SceneLevelService {
  private support: SceneLevelSupport = 'unknown';
  private loggedUnsupported = false;
  /** Scene id → engine scene id (engine scene names ARE the scene ids). */
  private engineIds = new Map<string, string>();
  private lastRefreshRequest = 0;
  /** Engine folder ids the scene list names as NOT scenes (deck clones, the pool, deck folders). */
  private nonSceneIds = new Set<string>();
  /** Engine ids a scene-list refresh did not map, and when (the stream re-asks for them at most every 30 s). */
  private unmappedAt = new Map<string, number>();

  constructor(private readonly deps: SceneLevelServiceDeps) {}

  getSupport(): SceneLevelSupport {
    return this.support;
  }

  /** Every scene's level as the cards show it: none (no legacy project is bound; absent = 0 dB). */
  levels(): Record<string, number> {
    return this.view().levels;
  }

  /** The cards' read off a core project: no legacy project is bound, so no scene has a level. */
  view(): SceneLevelView {
    return { levels: {}, legacy: {}, gains: {} };
  }

  /**
   * Ask the engine once whether it knows scene.getVolume (an unknown id answers SCENE_NOT_FOUND on
   * an S-374 engine, METHOD_NOT_FOUND on an older one). An unreachable engine stays 'unknown'.
   */
  async probe(): Promise<SceneLevelSupport> {
    if (this.support !== 'unknown') return this.support;
    try {
      const engine = await this.deps.engine();
      const result = await engine.sceneGetVolume(PROBE_SCENE_ID);
      if (result.ok || result.errorCode !== 'METHOD_NOT_FOUND') this.support = 'yes';
      else this.markUnsupported();
    } catch {
      // engine down: ask again next time
    }
    return this.support;
  }

  /** Set a scene's level: refused, no legacy project is bound (a core project's level is set through the core). */
  async setLevel(
    sceneId: string,
    levelDb: number,
    opts: { provenance?: SceneLevelWrite['provenance']; announce?: SceneLevelAnnounce } = {}
  ): Promise<SetSceneLevelResult> {
    const result = await this.setLevels([{ sceneId, levelDb, ...(opts.provenance ? { provenance: opts.provenance } : {}) }], opts.announce);
    if (!result.ok) return result;
    const [one] = result.results;
    return {
      ok: true,
      levelDb: one.levelDb,
      previousDb: one.previousDb,
      engine: one.engine,
      ...(one.absorbedLegacyDb !== undefined ? { absorbedLegacyDb: one.absorbedLegacyDb } : {}),
    };
  }

  /** Set several scenes' levels at once (Match): refused, no legacy project is bound. */
  async setLevels(_writes: readonly SceneLevelWrite[], _announce?: SceneLevelAnnounce): Promise<SetSceneLevelsResult> {
    return { ok: false, reason: 'no_project', message: 'No project is open.' };
  }

  /** Before a scene plays: a scene with no level (all of them, no legacy project being bound) needs nothing. */
  async ensureApplied(_sceneId: string): Promise<void> {
    return;
  }

  /** A (re)loaded project or a restarted engine: forget what this engine was told (no level to re-apply). */
  async onProjectLoaded(): Promise<void> {
    this.support = 'unknown';
    this.engineIds.clear();
    this.nonSceneIds.clear();
    this.unmappedAt.clear();
  }

  /**
   * For the 15 Hz meter stream: engine scene id → scene id from the cached map, no engine call.
   * An unknown id (a scene made since the last lookup) schedules one map refresh, at most every 2 s;
   * deck clones stay unknown (they are not scenes).
   */
  translateEngineIds(engineIds: readonly string[]): Map<string, string> {
    const byEngine = new Map<string, string>();
    for (const [sceneId, id] of this.engineIds) byEngine.set(id, sceneId);
    const out = new Map<string, string>();
    const missing: string[] = [];
    const now = this.now();
    for (const id of engineIds) {
      const sceneId = byEngine.get(id);
      if (sceneId) out.set(id, sceneId);
      // A deck clone / the pool streams too (S-374 engine): never a scene, never a reason to re-read the list.
      else if (!this.nonSceneIds.has(id) && now - (this.unmappedAt.get(id) ?? -Infinity) > UNMAPPED_RECHECK_MS) missing.push(id);
    }
    if (missing.length > 0 && now - this.lastRefreshRequest > 2000) {
      this.lastRefreshRequest = now;
      void this.deps
        .engine()
        .then((engine) => this.refreshEngineIds(engine))
        .then((): void => {
          const mapped = new Set(this.engineIds.values());
          for (const id of missing) if (!mapped.has(id)) this.unmappedAt.set(id, this.now());
        })
        .catch(() => undefined);
    }
    return out;
  }

  // -------------------------------------------------------------------------

  private async refreshEngineIds(engine: SceneLevelEngine): Promise<void> {
    const list = await engine.getSceneList();
    if (!list.ok || !list.data) return;
    this.engineIds.clear();
    for (const scene of list.data) {
      if (isNotAScene(scene.name)) {
        this.nonSceneIds.add(scene.id);
        continue;
      }
      this.engineIds.set(scene.name, scene.id);
    }
  }

  private markUnsupported(): void {
    this.support = 'no';
    if (this.loggedUnsupported) return;
    this.loggedUnsupported = true;
    console.warn('[SceneLevel] this engine has no scene.setVolume (older than S-374): scene levels are off until it is updated');
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }
}

/**
 * Apply a scene's level to a WAV the user exports (the cached render stays level-free; the file
 * written is what you hear). 0 dB leaves the file untouched; no limiter (the fader's +6 dB may clip,
 * exactly as the live scene does).
 */
export async function applySceneLevelToFile(filePath: string, levelDb: number): Promise<void> {
  if (levelDb === 0) return;
  const { applyMasteringChain } = await import('../utils/wav-mastering');
  const tmp = `${filePath}.scene-level.tmp`;
  try {
    await applyMasteringChain(filePath, tmp, {
      gainDb: levelDb,
      limiter: { enabled: false, ceilingDbfs: -0.3, softKneeFactor: 0.9 },
    });
    await retryOnBusy(() => fs.rename(tmp, filePath));
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

let shared: SceneLevelService | null = null;

/** The app's service (the real engine). */
export function getSceneLevelService(): SceneLevelService {
  if (shared) return shared;
  shared = new SceneLevelService({
    engine: async (): Promise<SceneLevelEngine> => {
      const { getSharedEngine } = await import('../../audio-engine/engine-client');
      return getSharedEngine();
    },
  });
  return shared;
}

/** Test-only. */
export function __setSceneLevelServiceForTests(service: SceneLevelService | null): void {
  shared = service;
}

let eventsWired = false;

/**
 * Wire once at startup: a (re)loaded project or a restarted engine makes the service forget what that engine was told.
 * S-591C: the engine's `sceneStateChanged` volume echo was adopted as the bound legacy project's stored level, and the
 * binding's 'bound' re-applied every level; with no legacy project ever bound neither did anything (and 'bound' has no
 * emitter since the binding split), so neither is wired.
 */
export async function initSceneLevelEvents(): Promise<void> {
  if (eventsWired) return;
  eventsWired = true;
  const { onSharedEngineEvent } = await import('../../audio-engine/engine-client');
  onSharedEngineEvent((event): void => {
    if (event.eventName === 'projectLoaded') {
      void getSceneLevelService().onProjectLoaded().catch(() => undefined);
    }
  });
}
