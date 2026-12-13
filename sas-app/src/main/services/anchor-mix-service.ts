/**
 * Anchor Mix — gain-stage a whole scene against one reference track.
 *
 * The user picks an ANCHOR track (auto-selected: the kick; the loudest one
 * when there are several) and a TARGET peak in dBFS. We measure the anchor's
 * true peak, compute the dB distance to the target, and apply that SAME
 * delta to every track in the scene — the anchor included. Relative balance
 * is preserved exactly; only the mix's absolute level moves.
 *
 * Three properties are load-bearing:
 *
 *   1. MEASURE FADER-NEUTRAL. The measurement render passes
 *      `neutralizeVolume: true`, so `rawPeakDb` is independent of where the
 *      fader currently sits. That makes the plan re-computable for any
 *      target without a second render (the modal's target buttons are
 *      instant), and it makes re-planning after an apply consistent.
 *      `neutralizePan` stays FALSE — pan law does affect peak, and pan does
 *      not move when we move faders.
 *
 *   2. BIT-HONEST RENDER. `normaliseByRMS: false` + `peakLimitEnabled: false`
 *      are mandatory. The C++ defaults RMS-normalise every render to
 *      −14 dBFS and brick-limit to −0.3, which would make `peakDb` read
 *      ≈ −0.3 for literally every track. With them off the samples pass
 *      through gain-exact and `peakDb` is a real, un-clamped sample peak.
 *
 *   3. THE HEADROOM CLAMP IS GLOBAL. If the requested move would push the
 *      loudest track past the +6 dB fader ceiling (or the quietest below
 *      −60), the WHOLE delta is clamped — never individual tracks. Clamping
 *      per track would silently destroy the relative balance, which is the
 *      entire point of the feature. A side benefit: because the clamp keeps
 *      every track inside the fader range, the move is exactly invertible,
 *      which is what makes the UI's Undo honest.
 *
 * Buses are read but never written: the anchor's panel-bus fader (already in
 * dB, unlike track volume) is folded into the measured peak so the target
 * describes what actually leaves the bus.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type Database from 'better-sqlite3';

import { DB_MAX, DB_MIN, SLIDER_UNITY, dbToSlider } from '../../shared/utils/volume-conversion';
import {
  DEFAULT_TIME_SIGNATURE,
  tryParseTimeSignature,
} from '../../shared/utils/time-signature';
import {
  clampDeltaToHeadroom,
  isFaderOff,
  trackFaderDb,
} from '../../shared/utils/anchor-mix-math';

export {
  clampDeltaToHeadroom,
  isFaderOff,
  trackFaderDb,
  recomputePlanForTarget,
} from '../../shared/utils/anchor-mix-math';
import { ENGINE_BUSY_PLUGIN_LOADING } from '../../audio-engine/bridge-interface';
import { resolveLiveSceneEngineId, type SceneListSource } from './engine-id-migration-service';
import { LOOPS_PLUGIN_ID } from './panel-bus-route';
import {
  isKickRole,
  normalizePluginRole,
} from '../../music-engine/constants/instrument-classification';
import type {
  AnchorMixPlan,
  AnchorMixSkip,
  AnchorMixTrackMove,
} from '../../shared/types/anchor-mix.types';

export type {
  AnchorMeasurement,
  AnchorMixPlan,
  AnchorMixSkip,
  AnchorMixSkipReason,
  AnchorMixTrackMove,
} from '../../shared/types/anchor-mix.types';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AnchorMixErrorCode =
  | 'no_project'
  | 'no_scene'
  | 'transition_unsupported'
  | 'no_tracks'
  | 'anchor_not_found'
  | 'anchor_ambiguous'
  | 'anchor_silent'
  | 'render_failed';

export class AnchorMixError extends Error {
  constructor(
    readonly code: AnchorMixErrorCode,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'AnchorMixError';
  }
}

/** One track in the scene census, across all three track tables. */
export interface AnchorMixTrackRow {
  id: string;
  display_name: string;
  engine_track_id: string | null;
  role: string | null;
  plugin_id: string | null;
  volume: number | null;
  kind: 'synth' | 'sample' | 'audio';
}

export interface AnchorMixApplyResult {
  sceneId: string;
  deltaDb: number;
  succeeded: Array<{ trackDbId: string; engineTrackId: string; name: string; volume: number }>;
  failed: Array<{ trackDbId: string; name: string; error: string }>;
  skipped: AnchorMixSkip[];
}

/**
 * The slice of EngineClient this service needs. Declared structurally (as
 * `LayerRenderEngine` does) so tests can drive it with a stub and the module
 * never has to import the real engine class.
 */
export interface AnchorMixEngine {
  sceneRenderOnly(
    sceneId: string,
    options?: {
      sampleRate?: number;
      loopBars?: number;
      bpm?: number;
      restorePluginState?: boolean;
      initDelayMs?: number;
      pumpMessageLoop?: boolean;
      messageLoopMs?: number;
      trackIds?: string[];
      neutralizePan?: boolean;
      neutralizeVolume?: boolean;
      normaliseByRMS?: boolean;
      peakLimitEnabled?: boolean;
      endAllowanceSeconds?: number;
      timeSigNumerator?: number;
      timeSigDenominator?: number;
    }
  ): Promise<{
    ok: boolean;
    error?: string;
    data?: {
      success: boolean;
      outputPath: string;
      errorMessage?: string;
      error?: string;
      peakDb?: number;
    };
  }>;
  setTrackVolume(trackId: string, volumeDb: number): Promise<AnchorMixVolumeResult>;
  /**
   * Optional: lets the service validate the cached scene id against the live
   * engine before rendering (see `resolveLiveSceneEngineId`). Stubs without
   * one keep `loop_sections.engine_item_id` as-is.
   */
  getSceneList?: SceneListSource['getSceneList'];
}

/**
 * The `BridgeResult` fields this service branches on. `errorCode`/`retryable`
 * carry the engine's typed rejection (see bridge-interface.ts) — the retry
 * below reads them structurally, never the human `error` text.
 */
export interface AnchorMixVolumeResult {
  ok: boolean;
  error?: string;
  errorCode?: string;
  retryable?: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** A render that comes back at or below this is silence, not a level. */
export const SILENT_PEAK_DB = -90;

/** How many kick candidates we are willing to render before giving up on the tie-break. */
export const MAX_ANCHOR_CANDIDATE_RENDERS = 4;

/** Same generous ceiling the freeze render uses — synth warm-up is slow. */
const RENDER_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Backoff before each RETRY of a fader move the engine rejected as transient.
 *
 * A partially-applied anchor is the ONE outcome this feature must not produce:
 * the delta is uniform precisely so relative balance survives, and a track
 * left behind puts it out by the full delta — invisibly, since the tracks that
 * did move look perfectly fine. So a retryable rejection is retried rather
 * than reported.
 *
 * Two things can reject a `track.setVolume` (it is on StallPolicy.h's
 * fail-fast list):
 *
 *   1. Our OWN measurement render. It blocks the message thread ~2.7s, and the
 *      engine's stall clock is only re-stamped on the next poll() tick — so
 *      for ~10ms after the render's response lands, the engine still reports
 *      the render's own duration as a stall and rejects the first fader moves
 *      of the very apply that render was measured for. That is the bug this
 *      backoff was added for (2026-08-16); the engine-side stamp fix removes
 *      the window, and this keeps old binaries correct.
 *   2. A third-party plugin editor genuinely loading a preset (13-30s+).
 *
 * The delays cover (1) many times over and ride out a short (2); a real 30s
 * Diva scan still exhausts them and reports honestly, rather than parking the
 * UI in a spinner for half a minute.
 */
export const ENGINE_BUSY_RETRY_DELAYS_MS: readonly number[] = [100, 250, 600, 1500];

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * True when the engine said this failure is transient. Structural only: the
 * typed `errorCode`/`retryable` from `error.data`, never the message text.
 */
export function isRetryableVolumeRejection(result: AnchorMixVolumeResult): boolean {
  return result.retryable === true || result.errorCode === ENGINE_BUSY_PLUGIN_LOADING;
}

/** Scene-scoped plugin_data key holding a panel's bus blob (see plugin-host-mixins/bus.ts). */
const PANEL_BUS_KEY = 'panelBus';

/** Scene-scoped plugin_data key holding the Animate blob (see animate-compiler.ts). */
const ANIMATE_KEY = 'animate';
const ANIMATE_PLUGIN_ID = '@signalsandsorcery/animate';

/**
 * Animation types whose engine slot is `volume-curve` — they drive the track's
 * volume fader with an automation curve, so a static fader move would be
 * fought by the curve during playback and wiped by the next
 * `refreshAnimations`. Mirrors `slotForType` in animate-compiler.ts; kept as a
 * local literal so this service does not drag the compiler (and its SDK type
 * graph) into every consumer.
 */
const VOLUME_CURVE_ANIMATION_TYPES: ReadonlySet<string> = new Set(['fade-in', 'fade-out']);

// ---------------------------------------------------------------------------
// Move construction
// ---------------------------------------------------------------------------

/**
 * Build the per-track move list for a delta. Split out from `planAnchorMix`
 * so the renderer can re-derive a preview for a new target with zero I/O.
 */
export function buildMoves(
  rows: AnchorMixTrackRow[],
  deltaDb: number,
  animatedTrackIds: ReadonlySet<string>
): { tracks: AnchorMixTrackMove[]; skipped: AnchorMixSkip[] } {
  const tracks: AnchorMixTrackMove[] = [];
  const skipped: AnchorMixSkip[] = [];

  for (const row of rows) {
    if (!row.engine_track_id) {
      skipped.push({ trackDbId: row.id, name: row.display_name, reason: 'no-engine-id' });
      continue;
    }
    if (isFaderOff(row.volume)) {
      skipped.push({ trackDbId: row.id, name: row.display_name, reason: 'fader-off' });
      continue;
    }
    if (animatedTrackIds.has(row.id)) {
      skipped.push({ trackDbId: row.id, name: row.display_name, reason: 'animated-fade' });
      continue;
    }
    const fromDb = trackFaderDb(row.volume);
    const toDb = Math.max(DB_MIN, Math.min(DB_MAX, fromDb + deltaDb));
    tracks.push({
      trackDbId: row.id,
      engineTrackId: row.engine_track_id,
      name: row.display_name,
      fromDb,
      toDb,
      fromSlider: typeof row.volume === 'number' ? row.volume : SLIDER_UNITY,
      toSlider: dbToSlider(toDb),
    });
  }

  return { tracks, skipped };
}

// ---------------------------------------------------------------------------
// DB reads (every query project-scoped — house rule)
// ---------------------------------------------------------------------------

/**
 * Every track in the scene, across all three track tables. Modelled on
 * `animateSceneTrackRows` (plugin-host-mixins/animate.ts) — the engine-side
 * census (`getSceneInfo().trackIds`) misses sample/audio tracks, and those
 * have faders too.
 */
export function censusSceneTracks(
  db: Database.Database,
  projectId: string,
  sceneId: string
): AnchorMixTrackRow[] {
  return db
    .prepare(
      // `role` and `plugin_id` exist ONLY on `tracks` (Migration 039 added
      // SDK ownership there and nowhere else). The sample leg projects the
      // loops panel as owner (S-027: the loops bus owns every sample track by
      // convention, so its fader folds into a loop's effective level exactly
      // like a drum-bus fader — same convention as the arranger push and
      // heartbeat). The audio leg projects NULL (stems have no panel bus).
      // The anchor is always a `tracks` row in practice — role-based
      // auto-selection has nothing to match on the other two tables — but
      // every table's fader still MOVES.
      `SELECT id, display_name, engine_track_id, role, plugin_id, volume, 'synth' AS kind
         FROM tracks
        WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'
       UNION ALL
       SELECT id, display_name, engine_track_id, NULL AS role, ? AS plugin_id, volume, 'sample' AS kind
         FROM sample_tracks
        WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'
       UNION ALL
       SELECT id, display_name, engine_track_id, NULL AS role, NULL AS plugin_id, volume, 'audio' AS kind
         FROM audio_tracks
        WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'`
    )
    .all(sceneId, projectId, LOOPS_PLUGIN_ID, sceneId, projectId, sceneId, projectId) as AnchorMixTrackRow[];
}

interface SceneRow {
  engine_item_id: string | null;
  length_bars: number;
  scene_type: string | null;
  /** Migration 078: canonical "N/D" text, DB-defaulted to '4/4'. */
  time_signature: string | null;
}

export function readSceneRow(
  db: Database.Database,
  projectId: string,
  sceneId: string
): SceneRow {
  const scene = db
    .prepare(
      `SELECT engine_item_id, length_bars, scene_type, time_signature
         FROM loop_sections WHERE id = ? AND project_id = ?`
    )
    .get(sceneId, projectId) as SceneRow | undefined;

  if (!scene) {
    throw new AnchorMixError('no_scene', `No scene ${sceneId} in this project`, { sceneId });
  }
  // Transition scenes carry LIVE volume-automation fades (the designer's
  // crossfades ride track.setVolumeAutomation). A static fader move there is
  // meaningless — the curve wins. Track freeze refuses transitions for the
  // mirror-image reason; so do we.
  if (scene.scene_type === 'transition') {
    throw new AnchorMixError(
      'transition_unsupported',
      'Anchor Mix does not apply to TRANSITION scenes — their track levels are live volume automation (the designer fades), so a static fader move would be overridden. Anchor the source and target scenes instead.',
      { sceneId }
    );
  }
  if (!scene.engine_item_id) {
    throw new AnchorMixError(
      'no_scene',
      'Scene has no engine binding — reopen the project and retry',
      { sceneId }
    );
  }
  return scene;
}

/**
 * The panel-bus fader for a track's owning panel, in dB (0 when the panel has
 * no engaged bus, or the track has no owner). Bus volume is stored in dB
 * already — unlike track volume, which is a slider position.
 */
export function readBusDb(
  db: Database.Database,
  projectId: string,
  sceneId: string,
  pluginId: string | null
): number {
  if (!pluginId) return 0;
  const row = db
    .prepare(
      `SELECT value FROM plugin_data
        WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
    )
    .get(pluginId, projectId, sceneId, PANEL_BUS_KEY) as { value: string } | undefined;
  if (!row?.value) return 0;
  try {
    const blob = JSON.parse(row.value) as { engaged?: boolean; volume?: number };
    if (blob?.engaged !== true) return 0;
    return typeof blob.volume === 'number' && Number.isFinite(blob.volume) ? blob.volume : 0;
  } catch {
    return 0; // a malformed blob must never break the measurement
  }
}

/**
 * Track DB ids whose volume fader is claimed by an Animate `volume-curve`
 * (fade-in / fade-out). Those faders belong to the automation curve; moving
 * them statically would be fought at playback and wiped on the next refresh.
 */
export function readAnimatedFadeTargets(
  db: Database.Database,
  projectId: string,
  sceneId: string
): Set<string> {
  const claimed = new Set<string>();
  const row = db
    .prepare(
      `SELECT value FROM plugin_data
        WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
    )
    .get(ANIMATE_PLUGIN_ID, projectId, sceneId, ANIMATE_KEY) as { value: string } | undefined;
  if (!row?.value) return claimed;
  try {
    const blob = JSON.parse(row.value) as {
      animations?: Array<{ type?: string; enabled?: boolean; targets?: string[] }>;
    };
    for (const anim of blob?.animations ?? []) {
      if (anim?.enabled === false) continue;
      if (!anim?.type || !VOLUME_CURVE_ANIMATION_TYPES.has(anim.type)) continue;
      for (const target of anim.targets ?? []) claimed.add(target);
    }
  } catch {
    return claimed; // malformed blob ⇒ claim nothing, move everything
  }
  return claimed;
}

// ---------------------------------------------------------------------------
// Anchor selection
// ---------------------------------------------------------------------------

/**
 * Kick tracks in the scene, normalising the role first (panel roles reach the
 * `tracks.role` column raw — see the transition-plugin read-time rule).
 */
export function kickCandidates(rows: AnchorMixTrackRow[]): AnchorMixTrackRow[] {
  return rows.filter(
    (r) => r.engine_track_id && !isFaderOff(r.volume) && isKickRole(normalizePluginRole(r.role))
  );
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

/**
 * Render ONE track fader-neutral and return its true peak in dBFS.
 *
 * The caller owns the render lock — this function deliberately does not take
 * it, so a multi-candidate tie-break renders under a single stop-the-world
 * window instead of one per candidate.
 */
export async function measureRawPeakDb(
  engine: AnchorMixEngine,
  scene: SceneRow,
  engineTrackId: string,
  opts: { sampleRate: number; bpm: number }
): Promise<number> {
  // The meter rides the render options ONLY when non-4/4 — an omitted pair
  // keeps the wire payload (and the engine's render-cache key) byte-identical
  // to the 4/4 default, exactly as layer-render-service does.
  const meter =
    scene.time_signature && scene.time_signature !== DEFAULT_TIME_SIGNATURE
      ? tryParseTimeSignature(scene.time_signature)
      : null;

  const result = await engine.sceneRenderOnly(scene.engine_item_id as string, {
    sampleRate: opts.sampleRate,
    loopBars: scene.length_bars,
    bpm: opts.bpm,
    restorePluginState: true,
    initDelayMs: 500,
    pumpMessageLoop: true,
    messageLoopMs: 300,
    trackIds: [engineTrackId],
    // Fader-neutral so the measurement survives the fader move we are about
    // to make; pan LEFT ALONE because pan law genuinely changes peak.
    neutralizeVolume: true,
    neutralizePan: false,
    // Bit-honest: without these the engine normalises to −14 dBFS RMS and
    // limits to −0.3, and peakDb stops being a measurement.
    normaliseByRMS: false,
    peakLimitEnabled: false,
    endAllowanceSeconds: 0,
    ...(meter ? { timeSigNumerator: meter.num, timeSigDenominator: meter.den } : {}),
  });

  if (!result.ok || !result.data?.success) {
    const msg = result.error || result.data?.errorMessage || result.data?.error || 'render failed';
    throw new AnchorMixError('render_failed', `Anchor measurement render failed: ${msg}`, {
      engineTrackId,
    });
  }
  const peakDb = result.data.peakDb;
  if (typeof peakDb !== 'number' || !Number.isFinite(peakDb)) {
    throw new AnchorMixError(
      'render_failed',
      'The engine did not report a peak level for the anchor render — the audio engine binary may be out of date.',
      { engineTrackId }
    );
  }
  return peakDb;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export interface PlanAnchorMixDeps {
  db: Database.Database;
  engine: AnchorMixEngine;
  projectId: string;
  sceneId: string;
  /** DB uuid of the anchor. Omitted → auto-pick the kick. */
  anchorTrackDbId?: string;
  targetPeakDb: number;
  sampleRate: number;
  bpm: number;
  /** Runs `fn` under the global render lock. Injected so tests need no lock. */
  withRenderLock: <T>(fn: () => Promise<T>) => Promise<T>;
}

export async function planAnchorMix(deps: PlanAnchorMixDeps): Promise<AnchorMixPlan> {
  const { db, engine, projectId, sceneId, targetPeakDb } = deps;

  const scene = readSceneRow(db, projectId, sceneId);
  // The cached engine_item_id goes stale across project reloads (a timed-out
  // load skips the refresh). Same live-id resolution as track freeze — the
  // measurement render is the identical recipe against the identical folder.
  if (engine.getSceneList) {
    const live = await resolveLiveSceneEngineId(
      db,
      sceneId,
      { getSceneList: engine.getSceneList.bind(engine) },
      'AnchorMix'
    );
    if (!live) {
      throw new AnchorMixError('no_scene', 'Scene has no engine binding — reopen the project and retry', {
        sceneId,
      });
    }
    scene.engine_item_id = live;
  }
  const rows = censusSceneTracks(db, projectId, sceneId);
  if (rows.length === 0) {
    throw new AnchorMixError('no_tracks', 'This scene has no tracks to anchor', { sceneId });
  }

  const warnings: string[] = [];
  const candidates = kickCandidates(rows);

  // --- resolve the anchor -------------------------------------------------
  let anchorRow: AnchorMixTrackRow | undefined;
  let measuredRawPeakDb: number | undefined;

  if (deps.anchorTrackDbId) {
    anchorRow = rows.find((r) => r.id === deps.anchorTrackDbId);
    if (!anchorRow) {
      throw new AnchorMixError(
        'anchor_not_found',
        `The anchor track is not in this scene (id ${deps.anchorTrackDbId})`,
        { sceneId, anchorTrackDbId: deps.anchorTrackDbId }
      );
    }
    if (!anchorRow.engine_track_id) {
      throw new AnchorMixError(
        'anchor_not_found',
        `'${anchorRow.display_name}' is not loaded in the audio engine, so it cannot be measured`,
        { sceneId }
      );
    }
    measuredRawPeakDb = await deps.withRenderLock(() =>
      measureRawPeakDb(engine, scene, anchorRow!.engine_track_id as string, {
        sampleRate: deps.sampleRate,
        bpm: deps.bpm,
      })
    );
  } else if (candidates.length === 0) {
    throw new AnchorMixError(
      'anchor_not_found',
      'No kick track in this scene to anchor to — name a track to use as the anchor instead.',
      {
        sceneId,
        availableTracks: rows.filter((r) => r.engine_track_id).map((r) => r.display_name),
      }
    );
  } else if (candidates.length === 1) {
    anchorRow = candidates[0];
    measuredRawPeakDb = await deps.withRenderLock(() =>
      measureRawPeakDb(engine, scene, anchorRow!.engine_track_id as string, {
        sampleRate: deps.sampleRate,
        bpm: deps.bpm,
      })
    );
  } else {
    // Several kicks — measure them and anchor to the loudest, which is what
    // the ear treats as "the" kick. Capped: each candidate is a full render.
    const considered = candidates.slice(0, MAX_ANCHOR_CANDIDATE_RENDERS);
    if (candidates.length > considered.length) {
      warnings.push(
        `${candidates.length} kick tracks found — measured the first ${considered.length} and anchored to the loudest. Name a track explicitly to override.`
      );
    }
    const measured = await deps.withRenderLock(async () => {
      const out: Array<{ row: AnchorMixTrackRow; rawPeakDb: number; effective: number }> = [];
      for (const row of considered) {
        const rawPeakDb = await measureRawPeakDb(
          engine,
          scene,
          row.engine_track_id as string,
          { sampleRate: deps.sampleRate, bpm: deps.bpm }
        );
        const effective =
          rawPeakDb + trackFaderDb(row.volume) + readBusDb(db, projectId, sceneId, row.plugin_id);
        out.push({ row, rawPeakDb, effective });
      }
      return out;
    });
    const loudest = measured.reduce((best, m) => (m.effective > best.effective ? m : best));
    anchorRow = loudest.row;
    measuredRawPeakDb = loudest.rawPeakDb;
  }

  const rawPeakDb = measuredRawPeakDb as number;
  const anchor = anchorRow as AnchorMixTrackRow;

  if (rawPeakDb <= SILENT_PEAK_DB) {
    throw new AnchorMixError(
      'anchor_silent',
      `'${anchor.display_name}' renders silent (peak ${rawPeakDb.toFixed(1)} dBFS), so there is no level to anchor to. Pick a track that makes sound.`,
      { sceneId, anchorTrackDbId: anchor.id, rawPeakDb }
    );
  }

  // --- the math -----------------------------------------------------------
  const faderDb = trackFaderDb(anchor.volume);
  const busDb = readBusDb(db, projectId, sceneId, anchor.plugin_id);
  const effectivePeakDb = rawPeakDb + faderDb + busDb;
  const requestedDeltaDb = targetPeakDb - effectivePeakDb;

  if (busDb !== 0) {
    warnings.push(
      `'${anchor.display_name}' runs through a panel bus at ${busDb > 0 ? '+' : ''}${busDb.toFixed(1)} dB, which is folded into the measurement. Anchor Mix does not move bus faders.`
    );
  }

  const animated = readAnimatedFadeTargets(db, projectId, sceneId);
  const movable = rows.filter(
    (r) => r.engine_track_id && !isFaderOff(r.volume) && !animated.has(r.id)
  );
  const { deltaDb, clamped } = clampDeltaToHeadroom(
    requestedDeltaDb,
    movable.map((r) => trackFaderDb(r.volume))
  );

  const { tracks, skipped } = buildMoves(rows, deltaDb, animated);

  const animatedSkips = skipped.filter((s) => s.reason === 'animated-fade');
  if (animatedSkips.length > 0) {
    warnings.push(
      `${animatedSkips.length} track${animatedSkips.length === 1 ? '' : 's'} left alone — an Animate fade owns that fader: ${animatedSkips.map((s) => s.name).join(', ')}.`
    );
  }

  return {
    sceneId,
    anchor: {
      trackDbId: anchor.id,
      engineTrackId: anchor.engine_track_id as string,
      name: anchor.display_name,
      role: anchor.role,
      rawPeakDb,
      faderDb,
      busDb,
      effectivePeakDb,
    },
    targetPeakDb,
    requestedDeltaDb,
    deltaDb,
    clamped: clamped ? { ...clamped, achievedAnchorPeakDb: effectivePeakDb + deltaDb } : null,
    tracks,
    skipped,
    warnings,
    candidates: candidates.map((c) => ({
      trackDbId: c.id,
      name: c.display_name,
      role: c.role,
    })),
  };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

export interface ApplyAnchorMixDeps {
  engine: AnchorMixEngine;
  plan: AnchorMixPlan;
  /** Persist the slider value for one track. Mirrors `track:setVolume`'s dual path. */
  persistVolume: (trackDbId: string, volume: number) => Promise<void> | void;
  /** Backoff schedule for retryable rejections. Injected so tests never sleep. */
  retryDelaysMs?: readonly number[];
  /** Sleep implementation. Injected so tests never sleep. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * One fader move, retried while the engine keeps calling the rejection
 * transient. Sends the same absolute dB every time, so a retry that lands
 * after an earlier attempt secretly succeeded is a no-op, not a double-apply.
 */
async function setTrackVolumeWithRetry(
  engine: AnchorMixEngine,
  engineTrackId: string,
  toDb: number,
  delaysMs: readonly number[],
  sleep: (ms: number) => Promise<void>
): Promise<AnchorMixVolumeResult> {
  let result = await engine.setTrackVolume(engineTrackId, toDb);
  for (let attempt = 0; attempt < delaysMs.length; attempt++) {
    if (result.ok || !isRetryableVolumeRejection(result)) return result;
    await sleep(delaysMs[attempt]);
    result = await engine.setTrackVolume(engineTrackId, toDb);
  }
  return result;
}

/**
 * Push every planned move to the engine and persist it. Per-track failures are
 * collected, never fatal — the batch partial-success discipline (one bad track never aborts the sweep).
 */
export async function applyAnchorMix(deps: ApplyAnchorMixDeps): Promise<AnchorMixApplyResult> {
  const { engine, plan } = deps;
  const delaysMs = deps.retryDelaysMs ?? ENGINE_BUSY_RETRY_DELAYS_MS;
  const sleep = deps.sleep ?? defaultSleep;
  const succeeded: AnchorMixApplyResult['succeeded'] = [];
  const failed: AnchorMixApplyResult['failed'] = [];

  for (const move of plan.tracks) {
    try {
      const result = await setTrackVolumeWithRetry(
        engine,
        move.engineTrackId,
        move.toDb,
        delaysMs,
        sleep
      );
      if (!result.ok) {
        failed.push({
          trackDbId: move.trackDbId,
          name: move.name,
          error: result.error || 'engine rejected the volume change',
        });
        continue;
      }
      // The engine takes dB; the DB stores the slider position. Persist the
      // slider so the level survives the next project open.
      await deps.persistVolume(move.trackDbId, move.toSlider);
      succeeded.push({
        trackDbId: move.trackDbId,
        engineTrackId: move.engineTrackId,
        name: move.name,
        volume: move.toSlider,
      });
    } catch (err) {
      failed.push({
        trackDbId: move.trackDbId,
        name: move.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { sceneId: plan.sceneId, deltaDb: plan.deltaDb, succeeded, failed, skipped: plan.skipped };
}

// ---------------------------------------------------------------------------
// Production wiring — the tool and the IPC handler both call this
// ---------------------------------------------------------------------------

async function getDb(): Promise<Database.Database> {
  // The scene's track rows were the retired music DB (D-672): its getDatabase() threw here; this refuses the same way.
  throw new LegacyDatabaseRetiredError('anchor mix: the track rows');
}

async function requireProjectId(): Promise<string> {
  const { projectBindingService } = await import(
    '../../music-engine/services/project-binding-service'
  );
  const projectId = projectBindingService.getCurrentProject()?.id;
  if (!projectId) throw new AnchorMixError('no_project', 'No project is bound');
  return projectId;
}

async function requireSceneId(projectId: string): Promise<string> {
  const { projectBindingService } = await import(
    '../../music-engine/services/project-binding-service'
  );
  const sceneId = projectBindingService.getCurrentProject()?.activeSceneId;
  if (!sceneId) {
    throw new AnchorMixError('no_scene', 'No active scene', { projectId });
  }
  return sceneId;
}

/**
 * Persist one track's slider value. Its row was the retired music DB's (D-672): the sample-track read that chose the
 * storage path threw before any write, so this refuses the same way (applyAnchorMix's persist step sees the refusal).
 */
async function persistTrackVolume(_trackDbId: string, _volume: number): Promise<void> {
  throw new LegacyDatabaseRetiredError('anchor-mix-service: the sample track rows');
}

export interface RunAnchorMixArgs {
  targetPeakDb: number;
  /** Engine track id OR DB uuid of the anchor. Omitted → auto-pick the kick. */
  anchorTrackId?: string;
  /** When true, measure and plan but change nothing. */
  dryRun?: boolean;
  /** Overrides the active scene (used by tests and future multi-scene callers). */
  sceneId?: string;
}

export interface RunAnchorMixResult {
  plan: AnchorMixPlan;
  applied: AnchorMixApplyResult | null;
}

/**
 * The production entry point: resolve project/scene/engine, plan under the
 * global render lock, and (unless `dryRun`) apply.
 */
export async function runAnchorMix(args: RunAnchorMixArgs): Promise<RunAnchorMixResult> {
  const db = await getDb();
  const projectId = await requireProjectId();
  const sceneId = args.sceneId ?? (await requireSceneId(projectId));

  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  // Keep the concrete engine around for `scheduleProjectSave`, and hand the
  // planner only the narrow structural slice it declares — the same split
  // layer-render-service uses, so tests can drive a two-method stub.
  const engineClient = await getSharedEngine();
  const engine = engineClient as unknown as AnchorMixEngine;

  const { getEngineSampleRate } = await import('./engine-sample-rate');
  const sampleRate = await getEngineSampleRate();
  const project = db.prepare('SELECT tempo FROM projects WHERE id = ?').get(projectId) as
    | { tempo: number }
    | undefined;

  // An engine track id is what the agent-facing selector resolves to; the
  // planner works in DB uuids. Accept either.
  let anchorTrackDbId: string | undefined;
  if (args.anchorTrackId) {
    const rows = censusSceneTracks(db, projectId, sceneId);
    anchorTrackDbId =
      rows.find((r) => r.id === args.anchorTrackId)?.id ??
      rows.find((r) => r.engine_track_id === args.anchorTrackId)?.id;
    if (!anchorTrackDbId) {
      throw new AnchorMixError(
        'anchor_not_found',
        'The anchor track is not in the active scene',
        { sceneId, anchorTrackId: args.anchorTrackId }
      );
    }
  }

  const { getTransitionRenderLock } = await import('./transition-render-lock');
  const withRenderLock = <T,>(fn: () => Promise<T>): Promise<T> =>
    getTransitionRenderLock().withLock(() => fn(), {
      kind: 'anchor-mix',
      silent: true,
      timeoutMs: RENDER_TIMEOUT_MS,
    });

  const plan = await planAnchorMix({
    db,
    engine,
    projectId,
    sceneId,
    ...(anchorTrackDbId ? { anchorTrackDbId } : {}),
    targetPeakDb: args.targetPeakDb,
    sampleRate,
    bpm: project?.tempo ?? 120,
    withRenderLock,
  });

  if (args.dryRun === true) return { plan, applied: null };

  const applied = await applyAnchorMix({ engine, plan, persistVolume: persistTrackVolume });

  if (applied.succeeded.length > 0) {
    const { scheduleProjectSave } = await import('./debounced-project-save');
    scheduleProjectSave(engineClient);
  }

  return { plan, applied };
}
