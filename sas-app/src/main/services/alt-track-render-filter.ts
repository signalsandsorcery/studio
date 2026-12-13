/**
 * Alt-track render filter — the ONE helper every whole-scene render spreads
 * into its options so a scene with alternatives bakes exactly ONE UNIT per
 * group (members sharing an alt_group_order sound together — a multi-sound
 * drum fill; unique orders degenerate to single members).
 *
 * WHY THIS IS REQUIRED: the C++ SceneRenderer force-unmutes every track
 * before rendering (SceneRenderer.cpp — it saves mute/solo, unmutes all,
 * renders, restores). So the engine mutes that implement live round-robin
 * are INVISIBLE to renders: without this filter, loop-b bakes, previews and
 * exports would stack every alternative simultaneously — exactly what the
 * feature forbids. The renderer's existing `trackIds` include-list (built for
 * per-layer stem rendering) is the fix; no C++ change needed.
 *
 * Which unit gets baked is DB-deterministic (lowest `alt_group_order`,
 * preferring non-DB-muted) — never the in-memory rotation pointer or pin,
 * because the render cache hash is computed from the DB alone and cached
 * artifacts must stay reproducible.
 *
 * Scenes with no multi-member alt group return `{}` — the render payload
 * stays byte-identical to before this feature, so every existing cache entry
 * and golden render is untouched.
 *
 * NOT for per-layer/per-track renders that already pass their own `trackIds`
 * (arranger stem push, track freeze, single-track bounce): those are already
 * exactly one track.
 *
 * PANEL BUSES RIDE THE LIST TOO (2026-08-16). The include-list is an
 * include-list for FOLDERS as well as leaves: `findSceneTracks` sets a render
 * bit for every submix folder in the scene so leaves sum THROUGH the bus FX
 * chain (`SceneRenderer.cpp` folder-bit block; `docs/panel-bus.md` §4 fact 2),
 * and the C++ `trackIds` filter then keeps only the ids WE list. A leaf-only
 * list therefore dropped the bus folder bit and silently baked every whole-mix
 * render DRY of every panel bus — the loop-b bake, exports and previews of any
 * scene that had both alternatives and a bus.
 * `busFolderIdsWithSurvivingLeaf()` below puts them back.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { PerformanceDeckRenderOptions } from '../../audio-engine/engine-client';
import type { PanelBusInfo } from '../../audio-engine/bridge-interface';
import { resolveLiveSceneEngineId } from './engine-id-migration-service';

interface SceneRow {
  id: string;
  engine_item_id: string | null;
}

/**
 * Resolve a scene reference — a DB scene UUID or the engine folder itemID
 * (render call sites pass both) — to the DB row.
 */
function liveDb(): import('better-sqlite3').Database {
  // The scene and alt-group rows were the retired music DB (D-672): its getDatabase() threw here; this refuses the same way.
  throw new LegacyDatabaseRetiredError('alt-track render filter: the scene rows');
}

function resolveSceneRow(projectId: string, sceneRef: string): SceneRow | undefined {
  return liveDb()
    .prepare(
      `SELECT id, engine_item_id FROM loop_sections
       WHERE (id = ? OR engine_item_id = ?) AND project_id = ?`
    )
    .get(sceneRef, sceneRef, projectId) as SceneRow | undefined;
}

/**
 * The scene's panel-bus folder ids, restricted to buses that still have at
 * least one SURVIVING leaf in `keptLeafIds`.
 *
 * The restriction is load-bearing because the legacy desktop engine’s
 * `addImplicitSubmixChildTracks` (`tracktion_EditNodeBuilder.cpp:170-215`,
 * live because `implicitlyIncludeSubmixChildTracks` defaults to true) re-adds
 * ALL of a submix's children when the folder is allowed and NONE of its
 * children are — which would resurrect the very alternatives this filter
 * exists to exclude. With one surviving leaf in the list it skips that folder
 * and `createNodeForSubmixTrack` (`:1550-1575`) sums only allowed children,
 * so the excluded members stay out and the bus FX applies exactly once.
 */
function busFolderIdsWithSurvivingLeaf(
  buses: PanelBusInfo[],
  keptLeafIds: ReadonlySet<string>
): string[] {
  return buses
    .filter((bus) => bus.trackIds.some((leafId) => keptLeafIds.has(leafId)))
    .map((bus) => bus.engineFolderId);
}

/**
 * Render options for `sceneRenderOnly` / `performanceDeckLoadScene` that
 * exclude the non-bake-unit members of every alt group in the scene. Spread into
 * the existing options object:
 *
 * ```ts
 * const renderResult = await engine.sceneRenderOnly(sceneId, {
 *   loopBars, bpm, sampleRate,
 *   ...(await altTrackRenderOptions(sceneId)),
 * });
 * ```
 *
 * Returns `{}` (no filter) when the scene has no alternatives, when no
 * project is bound, or on ANY failure — a broken filter must never break a
 * render.
 */
export async function altTrackRenderOptions(
  sceneRef: string,
  projectIdOverride?: string
): Promise<Pick<PerformanceDeckRenderOptions, 'trackIds'>> {
  try {
    let projectId = projectIdOverride;
    if (!projectId) {
      const { projectBindingService } = await import(
        '../../music-engine/services/project-binding-service'
      );
      projectId = projectBindingService.getCurrentProject()?.id;
    }
    if (!projectId) return {};

    const sceneRow = resolveSceneRow(projectId, sceneRef);
    if (!sceneRow) return {};

    const { getAltTrackPlaybackService } = await import('./alt-track-playback-service');
    const service = getAltTrackPlaybackService();
    const excluded = service.computeRenderExclusions(projectId, sceneRow.id);
    if (excluded.size === 0) return {};

    // Membership from the ENGINE when reachable (authoritative: it includes
    // tracks whose DB row has no engine_track_id yet), unioned with the DB's
    // view so neither source alone can drop a track from the render.
    const include = new Set<string>(service.sceneEngineTrackIdsFromDb(projectId, sceneRow.id));
    let buses: PanelBusInfo[] = [];
    try {
      const { getSharedEngine } = await import('../../audio-engine/engine-client');
      const engine = await getSharedEngine();
      // The cached engine_item_id goes stale across project reloads (see
      // resolveLiveSceneEngineId); a stale ref here would silently drop the
      // panel buses from the bake. Validate it, fall back to the UUID name.
      const engineSceneRef =
        (await resolveLiveSceneEngineId(liveDb(), sceneRow.id, engine, 'AltTrackRenderFilter')) ??
        sceneRow.id;
      const info = await engine.getSceneInfo(engineSceneRef);
      if (info.ok && info.data?.trackIds) {
        for (const id of info.data.trackIds) include.add(id);
      }
      const busResult = await engine.listPanelBuses(engineSceneRef);
      if (busResult.ok && busResult.data) buses = busResult.data;
    } catch {
      // Engine unreachable — the DB view alone still filters correctly. Bus
      // folders stay out of the list, so the bake is dry of the bus; baking
      // exactly ONE alt member is the invariant that matters more, and this
      // path only runs when the engine can't answer at all.
    }

    for (const id of excluded) include.delete(id);
    // An empty include-list means "render everything" to the C++ filter —
    // never emit that; it would silently undo the exclusion. Checked on LEAVES
    // ONLY, before the bus folders join: a list of nothing but folders would
    // sail past this guard and render silence.
    if (include.size === 0) return {};

    const busFolders = busFolderIdsWithSurvivingLeaf(buses, include);

    console.log(
      `[AltTrackRenderFilter] scene ${sceneRow.id}: rendering ${include.size} track(s)` +
        (busFolders.length > 0 ? ` through ${busFolders.length} panel bus(es)` : '') +
        `, excluding ${excluded.size} non-bake alternative(s)`
    );
    return { trackIds: [...include, ...busFolders] };
  } catch (error: unknown) {
    console.warn('[AltTrackRenderFilter] failed (rendering unfiltered):', error);
    return {};
  }
}

/**
 * Render options that leave `excludeTrackIds` (engine leaf ids) OUT of a
 * whole-scene render, on top of the alt-track filter. This include-list is the
 * ONLY lever: the C++ SceneRenderer force-unmutes every track before rendering,
 * so muting a track first changes nothing (2026-09-05: the Synth V reference
 * mix muted its own vocal lanes and still got them in the bounce). Panel-bus
 * folders ride along exactly as in `altTrackRenderOptions`, so the survivors
 * still sum through their bus FX.
 *
 * Throws when nothing would be left — an EMPTY include-list means "render
 * everything" to the engine, which would silently undo the exclusion.
 */
export async function renderTrackFilterExcluding(
  sceneRef: string,
  excludeTrackIds: readonly string[],
  projectIdOverride?: string
): Promise<Pick<PerformanceDeckRenderOptions, 'trackIds'>> {
  const alt = await altTrackRenderOptions(sceneRef, projectIdOverride);
  const exclude = new Set(excludeTrackIds.filter((id) => typeof id === 'string' && id.length > 0));
  if (exclude.size === 0) return alt;

  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  const engine = await getSharedEngine();

  // Same stale-engine-id discipline as the alt filter; fall back to the
  // caller's ref (the renderer resolves a scene by id OR name).
  let engineSceneRef = sceneRef;
  try {
    let projectId = projectIdOverride;
    if (!projectId) {
      const { projectBindingService } = await import(
        '../../music-engine/services/project-binding-service'
      );
      projectId = projectBindingService.getCurrentProject()?.id;
    }
    const row = projectId ? resolveSceneRow(projectId, sceneRef) : undefined;
    if (row) {
      engineSceneRef =
        (await resolveLiveSceneEngineId(liveDb(), row.id, engine, 'RenderTrackFilter')) ?? row.id;
    }
  } catch {
    // keep the caller's ref
  }

  const busResult = await engine.listPanelBuses(engineSceneRef);
  const buses: PanelBusInfo[] = busResult.ok && busResult.data ? busResult.data : [];
  const folderIds = new Set(buses.map((b) => b.engineFolderId));

  let leaves: string[];
  if (alt.trackIds) {
    leaves = alt.trackIds.filter((id) => !folderIds.has(id));
  } else {
    const info = await engine.getSceneInfo(engineSceneRef);
    if (!info.ok || !info.data?.trackIds) {
      throw new Error(
        `could not list the tracks of scene ${sceneRef}: ${info.error ?? 'engine returned nothing'}`
      );
    }
    leaves = info.data.trackIds;
  }

  const kept = leaves.filter((id) => !exclude.has(id));
  if (kept.length === 0) throw new Error('excludeTrackIds leaves no track to render');
  const keptSet = new Set(kept);
  return { trackIds: [...kept, ...busFolderIdsWithSurvivingLeaf(buses, keptSet)] };
}
