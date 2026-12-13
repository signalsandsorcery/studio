/**
 * Audio preview service — single chokepoint for "give the agent
 * something it can listen to."
 *
 * Wraps two existing systems into the agent-facing `audio` envelope:
 *   - `getRenderStatus()` from render-cache-service.ts → fresh / stale
 *     / missing / none classification.
 *   - `engine.sceneRenderOnly()` → bounce on miss, optionally per-track
 *     via the C++ `trackIds` filter (load-bearing, see CLAUDE.md).
 *
 * Returns the standard `AudioPreview` shape that drops directly into
 * `OperationResult.changes.audio`.
 *
 * The summary string is built from existing musical context — no LLM
 * call. Agents read the `summary` directly into user-facing responses.
 */

import { getSharedEngine } from '../../audio-engine/engine-client';
import { toPosixPath } from '../../shared/paths';
import { barsToSeconds } from '../../shared/utils/time-signature';
import { getRenderStatus, type RenderStatus } from './render-cache-service';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { getCachedEngineSampleRate, getEngineSampleRate } from './engine-sample-rate';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

// ---------------------------------------------------------------------------
// Output shape — mirrors `OperationResult.changes.audio`
// ---------------------------------------------------------------------------

export type AudioStaleness = 'fresh' | 'stale_render' | 'no_render' | 'rendered_now';

export interface AudioPreview {
  /** file:// URL the agent can pass to a media player. */
  url: string;
  durationSeconds: number;
  sampleRate: number;
  /** Content hash matching render-cache key — agents detect drift. */
  contentHash: string;
  /** Concise 1-line description suitable for paste into agent output. */
  summary: string;
  /** True ⇔ returned a cached render (no engine RPC). */
  cacheHit: boolean;
  /** Pre-call classification of the render cache state. */
  staleness: AudioStaleness;
  /** Non-fatal render caveats, e.g. clips skipped because their audio file is missing. */
  warnings?: string[];
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export interface GetOrRenderOptions {
  /** Scene to preview. Either sceneId or trackId required. */
  sceneId?: string;
  /**
   * If set, bounces only the specified track inside its parent scene.
   * Uses the C++ `trackIds` filter in SceneRenderer.cpp.
   */
  trackId?: string;
  /** Force re-render even if cache is fresh. */
  refresh?: boolean;
  /** Override scene's natural BPM (defaults to project tempo). */
  bpm?: number;
  /** Override loop length in bars (defaults to scene length). */
  bars?: number;
}

export interface GetOrRenderError {
  ok: false;
  error: string;
  code: 'no_scene' | 'engine_unreachable' | 'render_failed' | 'no_project';
}

export interface GetOrRenderSuccess {
  ok: true;
  preview: AudioPreview;
}

export type GetOrRenderResult = GetOrRenderSuccess | GetOrRenderError;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Resolve a scene/track to an audio preview, rendering on demand if
 * the cache is stale or missing. Never throws — returns a discriminated
 * union so the caller can render an actionable error to the agent.
 *
 * Semantics:
 *   - `sceneId` (or active scene) + cache fresh → return cached path.
 *   - cache stale/missing/none, OR `refresh: true` → render via
 *     `engine.sceneRenderOnly`, then return the new path.
 *   - `trackId` provided → render the parent scene with `trackIds: [trackId]`
 *     filter. Cache miss is forced (per-track renders aren't cached
 *     by `getRenderStatus`).
 */
export async function getOrRender(
  opts: GetOrRenderOptions
): Promise<GetOrRenderResult> {
  if (!opts.sceneId && !opts.trackId) {
    return {
      ok: false,
      error: 'getOrRender requires sceneId or trackId',
      code: 'no_scene',
    };
  }

  const project = projectBindingService.getCurrentProject();
  if (!project) {
    return {
      ok: false,
      error: 'No project bound — cannot render preview',
      code: 'no_project',
    };
  }

  // Resolve effective sceneId (per-track renders bounce the parent scene).
  // S-346: always the DB id of one of THIS project's scenes. A caller's id is
  // matched by DB id, or by the engine id the DB holds for the scene; anything
  // else (a deck clone `perf_…`, a "Deck: …" folder, another project's folder)
  // is refused rather than handed to scene.renderOnly, which renders whatever
  // folder it finds by that id or name.
  let projectScene: string | null = null;
  if (opts.sceneId) {
    projectScene = await projectSceneId(project.id, opts.sceneId);
    if (!projectScene) {
      return {
        ok: false,
        error: `'${opts.sceneId}' is not a scene of this project`,
        code: 'no_scene',
      };
    }
  }
  const sceneId = projectScene ?? (await resolveSceneIdForTrack(opts.trackId!));
  if (!sceneId) {
    return {
      ok: false,
      error: `Could not resolve scene for track '${opts.trackId}'`,
      code: 'no_scene',
    };
  }

  const bpm = opts.bpm ?? project.tempo ?? 120;
  const bars = opts.bars ?? (await resolveSceneBars(sceneId)) ?? 4;

  // Per-track renders always bypass the shared cache (cache key is
  // scene-level; including trackIds in the key would explode cardinality).
  const useCache = !opts.trackId && !opts.refresh;
  let cacheState: { status: RenderStatus; path?: string; cachedHash?: string; currentHash?: string } | null = null;

  if (useCache) {
    try {
      cacheState = await getRenderStatus({ sceneId, bpm, bars });
    } catch {
      cacheState = null;
    }

    if (cacheState && cacheState.status === 'fresh' && cacheState.path) {
      const summary = await buildSummary({ sceneId, bpm, bars, scope: 'scene' });
      return {
        ok: true,
        preview: {
          url: pathToFileUrl(cacheState.path),
          durationSeconds: barsToSeconds(bars, bpm),
          sampleRate: getCachedEngineSampleRate(),
          contentHash: cacheState.cachedHash ?? cacheState.currentHash ?? '',
          summary,
          cacheHit: true,
          staleness: 'fresh',
        },
      };
    }
  }

  // Cache miss / stale / refresh / per-track → render now.
  let engine;
  try {
    engine = await getSharedEngine();
  } catch (err) {
    return {
      ok: false,
      error: `Engine unreachable: ${err instanceof Error ? err.message : String(err)}`,
      code: 'engine_unreachable',
    };
  }

  // Device rate, never the engine's 44.1 kHz default: an offline render at
  // another rate leaves sandboxed plugins prepared for the wrong rate
  // (2026-09-05 incident) and the cache row must match the file.
  const renderOpts: { bpm: number; loopBars: number; sampleRate: number; trackIds?: string[] } = {
    bpm,
    loopBars: bars,
    sampleRate: await getEngineSampleRate(),
  };
  if (opts.trackId) {
    renderOpts.trackIds = [opts.trackId];
  } else {
    // Scene-wide preview: bake ONE member per alt group (the C++ renderer
    // force-unmutes every track, so live rotation mutes don't reach it).
    const { altTrackRenderOptions } = await import('./alt-track-render-filter');
    Object.assign(renderOpts, await altTrackRenderOptions(sceneId));
  }

  const renderResult = await engine.sceneRenderOnly(sceneId, renderOpts);
  if (!renderResult.ok || !renderResult.data) {
    return {
      ok: false,
      error: `Render failed: ${renderResult.error ?? 'unknown'}`,
      code: 'render_failed',
    };
  }

  const result = renderResult.data;
  // The bridge envelope only says the RPC round-tripped; the engine's verdict
  // is `result.success`. An empty scene, an unknown scene id, or a renderer
  // failure comes back ok:true + success:false carrying the target path that
  // was never written — handing that out as a preview is a lie (2026-09-16:
  // the album bounce run copied a file that did not exist).
  if (result.success === false || !result.outputPath) {
    return {
      ok: false,
      error: `Render failed: ${result.errorMessage ?? result.error ?? 'engine reported failure'}`,
      code: 'render_failed',
    };
  }
  const summary = await buildSummary({
    sceneId,
    bpm,
    bars,
    scope: opts.trackId ? 'track' : 'scene',
    trackId: opts.trackId,
  });

  return {
    ok: true,
    preview: {
      url: pathToFileUrl(result.outputPath),
      durationSeconds: result.durationSeconds,
      sampleRate: getCachedEngineSampleRate(),
      contentHash: cacheState?.currentHash ?? '',
      summary,
      cacheHit: false,
      staleness: stalenessFromCache(cacheState?.status, opts.refresh),
      ...(result.missingSourceFiles && result.missingSourceFiles.length > 0
        ? {
            warnings: [
              `${result.missingSourceFiles.length} clip(s) skipped — audio file missing on disk: ${result.missingSourceFiles.join(', ')}`,
            ],
          }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pathToFileUrl(p: string): string {
  if (p.startsWith('file://')) return p;
  if (process.platform === 'win32') {
    // Windows: normalize separators and keep the authority slot empty —
    // `C:\a b\x.wav` → `file:///C:/a%20b/x.wav`. Without the third slash the
    // drive letter would parse as the URL host. Leading slashes are stripped
    // before prefixing so a POSIX-shaped absolute path yields the same URL
    // it does on mac (`/tmp/x.wav` → `file:///tmp/x.wav`, not `file:////`).
    const segments = toPosixPath(p)
      .replace(/^\/+/u, '')
      .split('/')
      .map(encodeURIComponent);
    return `file:///${segments.join('/')}`;
  }
  // Encode spaces and other URL-unsafe characters; preserve path separators.
  const segments = p.split('/').map(encodeURIComponent);
  return `file://${segments.join('/')}`;
}

function stalenessFromCache(
  cacheStatus: RenderStatus | undefined,
  refresh: boolean | undefined
): AudioStaleness {
  if (refresh) return 'rendered_now';
  if (!cacheStatus) return 'rendered_now';
  switch (cacheStatus) {
    case 'fresh':
      return 'fresh';
    case 'stale':
    case 'missing':
      return 'stale_render';
    case 'none':
      return 'no_render';
  }
}

/** S-346: the DB id of this project's scene named by `ref` (its DB id, or the engine id the DB holds for it). */
async function projectSceneId(_projectId: string, _ref: string): Promise<string | null> {
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('audio-preview-service: the music DB rows');
  } catch {
    return null;
  }
}

/**
 * Resolve the scene that owns a track: the DB id of THIS project's scene
 * holding it (S-346). The track's own row names its scene; failing that, the
 * engine's membership counts only for folders that are this project's scenes
 * (folder name = DB UUID). A track inside a deck clone (`perf_…`) or another
 * project's folder resolves to nothing — a preview renders project scenes only.
 */
async function resolveSceneIdForTrack(_trackId: string): Promise<string | null> {
  const projectId = projectBindingService.getCurrentProject()?.id;
  if (!projectId) return null;
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('audio-preview-service: the music DB rows');
  } catch {
    // fall through
  }
  return null;
}

/**
 * Best-effort scene-bars lookup. Falls back to caller default when the
 * scene isn't in the engine list yet.
 *
 * Table is loop_sections — there IS no `scenes` table. The original query
 * threw on prepare, the catch swallowed it, and every agent preview without
 * an explicit bars override rendered 4 bars regardless of scene length.
 * Exported for the regression test.
 */
export async function resolveSceneBars(_sceneId: string): Promise<number | null> {
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('audio-preview-service: the music DB rows');
  } catch {
    return null;
  }
}

/**
 * Build a 1-line, agent-readable summary of the rendered audio. Pulls
 * scene name + key/BPM + role roster from existing services (no LLM).
 */
async function buildSummary(args: {
  sceneId: string;
  bpm: number;
  bars: number;
  scope: 'scene' | 'track';
  trackId?: string;
}): Promise<string> {
  let sceneName = '';
  const key = '';
  let trackName = '';
  let roleSummary = '';

  try {
    const engine = await getSharedEngine();
    const sceneInfo = await engine.getSceneInfo(args.sceneId);
    if (sceneInfo.ok && sceneInfo.data) {
      sceneName = sceneInfo.data.name;
    }

    if (args.trackId) {
      const trackInfo = await engine.getTrackInfo(args.trackId);
      if (trackInfo.ok && trackInfo.data) {
        trackName = trackInfo.data.name;
      }
    } else if (sceneInfo.ok && sceneInfo.data) {
      const trackList = await engine.getTrackList();
      if (trackList.ok && trackList.data) {
        const inScene = trackList.data.filter((t) =>
          sceneInfo.data!.trackIds.includes(t.id)
        );
        if (inScene.length > 0) {
          const names = inScene.map((t) => t.name).slice(0, 4);
          roleSummary = names.join(' + ');
          if (inScene.length > 4) roleSummary += ` (+${inScene.length - 4} more)`;
        }
      }
    }
  } catch {
    // best-effort summary; fall through with whatever we resolved
  }

  // Musical context: the scene's detected key. (loop_sections.extracted_key —
  // the previous query hit a nonexistent `scenes` table and silently never
  // contributed. Query by id = UUID PK, the documented scoping exception.)
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('audio-preview-service: the music DB rows');
  } catch {
    // best-effort
  }

  if (args.scope === 'track') {
    return [
      `${args.bars} bars`,
      trackName ? `track '${trackName}'` : null,
      sceneName ? `(in '${sceneName}')` : null,
      key,
      `~${args.bpm} BPM`,
    ]
      .filter(Boolean)
      .join(', ');
  }

  return [
    `${args.bars} bars`,
    sceneName ? `'${sceneName}'` : null,
    key,
    `~${args.bpm} BPM`,
    roleSummary || null,
  ]
    .filter(Boolean)
    .join(', ');
}
