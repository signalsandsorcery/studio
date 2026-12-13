/**
 * S-258 — ONE single-track bounce recipe, shared by the `export_track_audio` tool and the SDK's
 * PluginHost.exportTrackAudio. Before it, the host method muted the siblings live and rendered the
 * ACTIVE scene without a trackIds filter; the engine force-unmutes every track for a render, so a
 * "single-track" export was the whole scene's first 4 bars, RMS-normalised + limited, in 4/4 — while
 * the live mutes could be heard. And the tool, otherwise right, rendered a 3/4 scene in 4/4.
 *
 * The recipe: the track's OWN scene (never the active one); only that track (`trackIds`); the scene's
 * bars and METER; the device sample rate (a mismatched rate renders a silent graph — 2026-07-25); the
 * transport bpm; "as heard" (no RMS normalise, no peak limiter, no end allowance; volume / pan stay
 * live — unlike the freeze recipe's fader-neutral flags); plugin state restored; under the render
 * lock (kind `track-bounce-export`). It never mutes anything live: the render is offline.
 */
import type Database from 'better-sqlite3';

import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { PerformanceDeckRenderOptions, PerformanceDeckRenderResult } from '../../audio-engine/engine-client';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';

const DEFAULT_BPM = 120;

/** The scene row a bounce needs (project-scoped). */
export interface TrackSceneRow {
  id: string;
  display_name: string | null;
  engine_item_id: string | null;
  length_bars: number | null;
  time_signature: string | null;
}

/**
 * The scene a track belongs to — its own, never the active one. Looks in tracks, audio_tracks and
 * sample_tracks by engine id, always scoped to the project (engine ids are not globally unique).
 */
export function findTrackScene(
  db: Database.Database,
  projectId: string,
  engineTrackId: string
): { found: boolean; scene: TrackSceneRow | null } {
  for (const table of ['tracks', 'audio_tracks', 'sample_tracks'] as const) {
    const row = db.prepare(`SELECT scene_id FROM ${table} WHERE engine_track_id = ? AND project_id = ?`).get(engineTrackId, projectId) as
      | { scene_id: string | null }
      | undefined;
    if (!row) continue;
    if (!row.scene_id) return { found: true, scene: null };
    const scene = db
      .prepare('SELECT id, display_name, engine_item_id, length_bars, time_signature FROM loop_sections WHERE id = ? AND project_id = ?')
      .get(row.scene_id, projectId) as TrackSceneRow | undefined;
    return { found: true, scene: scene ?? null };
  }
  return { found: false, scene: null };
}

export interface TrackBounceEngine {
  sceneRenderOnly(sceneId: string, options?: PerformanceDeckRenderOptions): Promise<BridgeResult<PerformanceDeckRenderResult>>;
  transportGetBPM(): Promise<BridgeResult<number>>;
}

export interface TrackBounceRequest {
  /** The LIVE engine id of the track's own scene (resolveLiveSceneEngineId). */
  engineSceneId: string;
  engineTrackId: string;
  /** The scene's loop length (loop_sections.length_bars); null = the engine's default. */
  lengthBars: number | null;
  /** The scene's meter ("3/4"); null = the engine's default 4/4. */
  timeSignature: string | null;
  /**
   * S-411: checked by the render lock AT its acquire, before it stops anything. True → nothing is stopped and the
   * bounce rejects with UserPlaybackActiveError (a background reader never stops the user's playback). Absent → the
   * user-invoked export behaviour: the lock stops both decks.
   */
  stepAsideIf?: () => boolean;
}

export interface TrackBounce {
  /** The engine's render (its own cache path — copy it out before relying on it). */
  renderedPath: string;
  durationSeconds: number;
  peakDb?: number;
  bpm: number;
  sampleRate: number;
}

/** Renders one track of its own scene, as heard. Throws an Error with the engine's reason on failure. */
export async function bounceTrack(engine: TrackBounceEngine, req: TrackBounceRequest): Promise<TrackBounce> {
  const { getEngineSampleRate } = await import('./engine-sample-rate');
  const sampleRate = await getEngineSampleRate();
  const bpmResult = await engine.transportGetBPM();
  const bpm = bpmResult.ok && bpmResult.data ? bpmResult.data : DEFAULT_BPM;
  const meter = req.timeSignature ? tryParseTimeSignature(req.timeSignature) : null;

  const { getTransitionRenderLock } = await import('./transition-render-lock');
  let bounce: TrackBounce | null = null;
  await getTransitionRenderLock().withLock(
    async () => {
      const renderResult = await engine.sceneRenderOnly(req.engineSceneId, {
        sampleRate,
        loopBars: req.lengthBars ?? undefined,
        bpm,
        // The scene's meter (the engine defaults to 4/4 without it) — as the freeze path does (S-259).
        ...(meter ? { timeSigNumerator: meter.num, timeSigDenominator: meter.den } : {}),
        restorePluginState: true,
        initDelayMs: 500,
        pumpMessageLoop: true,
        messageLoopMs: 300,
        trackIds: [req.engineTrackId],
        normaliseByRMS: false,
        peakLimitEnabled: false,
        endAllowanceSeconds: 0,
      });
      if (!renderResult.ok || !renderResult.data?.success || !renderResult.data.outputPath) {
        throw new Error(renderResult.error || renderResult.data?.errorMessage || renderResult.data?.error || 'render failed');
      }
      bounce = {
        renderedPath: renderResult.data.outputPath,
        durationSeconds: renderResult.data.durationSeconds ?? 0,
        ...(typeof renderResult.data.peakDb === 'number' ? { peakDb: renderResult.data.peakDb } : {}),
        bpm,
        sampleRate,
      };
    },
    { kind: 'track-bounce-export', timeoutMs: 120_000, ...(req.stepAsideIf ? { stepAsideIf: req.stepAsideIf } : {}) }
  );
  if (!bounce) throw new Error('render failed');
  return bounce;
}
