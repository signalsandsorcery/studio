import { ipcMain } from 'electron';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { DomainEventBus } from '../services/domain-event-bus';
import { makeDomainEvent } from '../../shared/types/domain-events';
import {
  resyncSceneTimeSignatureToEngine,
  setSceneLoopRangeAndSync,
} from './loop-bars-sync';
import { getSceneLoopRangeService } from '../services/scene-loop-range-service';
import { toolBackedIpcHandler, userEventOptions, userExecuteOptions, userIntentHandler } from '../services/user-intent';
import { coreSceneBarsResponse, coreSceneTimeSignatureResponse } from '../services/core-document-runtime';
import { isCoreProjectOpen } from '../services/core-project-state';
import { sceneEditOwner } from '../services/core-scene-edit-owner';
// S-729: static, so a tick's project is read when it arrives (no await before the coalescer).
import { coreSceneCardLevels, coreSceneCardSetLevel } from '../services/core-scene-level-ipc';

/**
 * Scene config IPC handlers (scene:getBars / setBars / getRenderConfig + render-
 * config / mastering writes). Logic lives in scene-service.ts /
 * scene-render-config-service.ts so the same rules apply when an AI agent calls
 * the equivalent tools. Extracted verbatim from ipc.ts (god-file split W8);
 * relative import paths bumped one level for the new ipc-handlers/ depth.
 */
export function registerSceneHandlers(): void {
  // Logic lives in scene-service.ts so the same rules apply when an AI
  // agent calls scene_set_bars / scene_get_bars via the tool surface.
  ipcMain.handle('scene:getBars', async (_, sceneId: string) => {
    try {
      // S-485 (doc 12 §2.3): a core project's scenes are read from its document.
      const core = coreSceneBarsResponse(sceneId);
      if (core) return core;
      const { getSceneBars } = await import('../services/scene-service');
      return getSceneBars(sceneId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[IPC] scene:getBars failed:', err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('scene:setBars', userIntentHandler('scene:setBars', async (_, sceneId: string, bars: number, undoStep?: string) => {
    try {
      // Trial 1 round 2: a core project's scene length is the core's (core-scene-ipc.ts), never the music DB.
      if (isCoreProjectOpen()) {
        const owner = sceneEditOwner();
        const { coreSetSceneBars } = await import('../services/core-scene-ipc');
        const { runInPageUndoStep } = await import('../services/core-write-context');
        const core = await runInPageUndoStep(undoStep, () => owner.run(() => coreSetSceneBars(sceneId, bars)));
        if (core.success && owner.canPublish()) DomainEventBus.getInstance().emit(makeDomainEvent('scene:bars-changed', { sceneId, bars }, userEventOptions()));
        return core;
      }
      const { setSceneBars } = await import('../services/scene-service');
      const result = setSceneBars(sceneId, bars);
      if (result.success) {
        DomainEventBus.getInstance().emit(
          makeDomainEvent(
            'scene:bars-changed',
            { sceneId, bars },
            userEventOptions()
          )
        );
      }

      // After updating the scene's length_bars, mirror the new value onto any
      // deck that has this scene live, so the engine deck + transport loop stay
      // in sync with the DB. Consider BOTH decks with a clip ASSIGNMENT for the
      // scene AND the deck whose ACTIVE CONTENT is this scene — the latter covers
      // a brand-new/empty scene with no clip assignments yet. (Without it, the
      // deck kept its old loopBars and a later BPM change sized the transport
      // loop from that stale value — "16-bar scene only loops 4 bars". It also
      // covers the older symptom: "2-bar scene plays 2 bars + 2 bars of silence
      // + repeats" when deck.loopBars was 4 from an earlier assignment.)
      // A bar-count change can strand an ephemeral sub-loop window (loop
      // markers) outside the new length — re-fit it BEFORE the deck sync so
      // the transport resize below sees the clamped window. Emits the
      // loop-range event only when the clamp actually changed something.
      if (result.success) {
        const clamp = getSceneLoopRangeService().clampToBars(sceneId, bars);
        if (clamp.changed) {
          DomainEventBus.getInstance().emit(
            makeDomainEvent(
              'scene:loop-range-changed',
              {
                sceneId,
                startBar: clamp.range?.startBar ?? null,
                endBar: clamp.range?.endBar ?? null,
              },
              { provenance: 'system' }
            )
          );
        }
      }

      if (result.success && [2, 4, 8, 16].includes(bars)) {
        try {
          const { projectBindingService } = await import(
            '../../music-engine/services/project-binding-service'
          );
          const project = projectBindingService.getCurrentProject();
          if (project) {
            // The decks with a clip assignment for the scene were the retired music DB's (D-672): thrown here, as that
            // read did, into the best-effort warning below.
            throw new LegacyDatabaseRetiredError(`scene:setBars: deck assignments of ${sceneId} (${bars} bars)`);
          }
        } catch (syncErr: unknown) {
          // Sync is best-effort — never fail the setBars call because of it.
          console.warn(
            '[IPC] scene:setBars deck sync threw (continuing):',
            syncErr
          );
        }
      }

      return result;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[IPC] scene:setBars failed:', err);
      return { success: false, error: msg };
    }
  }));

  // Per-scene time signature (Migration 078). Logic lives in scene-service.ts
  // so the same rules apply when an AI agent calls scene_set_time_signature /
  // scene_get_bars via the tool surface.
  ipcMain.handle('scene:getTimeSignature', async (_, sceneId: string) => {
    try {
      const core = coreSceneTimeSignatureResponse(sceneId);
      if (core) return core;
      const { getSceneTimeSignature } = await import('../services/scene-service');
      return getSceneTimeSignature(sceneId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[IPC] scene:getTimeSignature failed:', err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('scene:setTimeSignature', userIntentHandler('scene:setTimeSignature', async (_, sceneId: string, timeSignature: string, undoStep?: string) => {
    try {
      // Trial 1 round 2: a core project's scene meter is the core's (core-scene-ipc.ts), never the music DB.
      if (isCoreProjectOpen()) {
        const owner = sceneEditOwner();
        const { coreSetSceneTimeSignature } = await import('../services/core-scene-ipc');
        const { runInPageUndoStep } = await import('../services/core-write-context');
        const core = await runInPageUndoStep(undoStep, () => owner.run(() => coreSetSceneTimeSignature(sceneId, timeSignature)));
        if (core.success && owner.canPublish()) {
          DomainEventBus.getInstance().emit(
            makeDomainEvent('scene:time-signature-changed', { sceneId, timeSignature: core.timeSignature ?? timeSignature }, userEventOptions())
          );
        }
        return core;
      }
      const { setSceneTimeSignature } = await import('../services/scene-service');
      const result = setSceneTimeSignature(sceneId, timeSignature);
      if (result.success) {
        DomainEventBus.getInstance().emit(
          makeDomainEvent(
            'scene:time-signature-changed',
            { sceneId, timeSignature },
            userEventOptions()
          )
        );

        // Mirror the new meter onto the engine (Edit transport when this is
        // the ACTIVE scene + any deck holding the scene) — the meter twin of
        // scene:setBars' deck sync above. The scene
        // is track-free (the service's has_tracks gate guarantees it), so
        // failures are warn-only inside the helper.
        await resyncSceneTimeSignatureToEngine(sceneId, timeSignature);
      }
      return result;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[IPC] scene:setTimeSignature failed:', err);
      return { success: false, error: msg };
    }
  }));

  // ============================================================
  // S-374 (D-166): scene LEVEL — one gain for a whole scene, heard everywhere it plays. The set
  // runs the scene_set_level tool (provenance 'user'), so the card and agents share one path.
  // ============================================================

  // Every scene's level (absent = 0 dB) + whether this engine plays them (the card disables its
  // fader on an engine from before S-374). D-167: `levels` is what each scene plays at (in the
  // arrangement, its level + any legacy scene gain); `legacy` names that legacy part, `gains` each
  // level as the contract's SceneGain (who set it; Match's evidence) for the arrangement's badge.
  ipcMain.handle('scene:getLevels', async () => {
    try {
      // S-729: a core project's scene levels are its document's (never the music DB).
      if (isCoreProjectOpen()) {
        return coreSceneCardLevels();
      }
      const { getSceneLevelService } = await import('../services/scene-level-service');
      const service = getSceneLevelService();
      const supported = await service.probe();
      const view = service.view();
      return { success: true, supported, levels: view.levels, legacy: view.legacy, gains: view.gains };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[IPC] scene:getLevels failed:', err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('scene:setLevel', toolBackedIpcHandler('scene:setLevel', async (_, sceneId: string, levelDb: number, undoStep?: string) => {
    try {
      // S-729: on a core project a drag tick is coalesced (core-fader-coalescer.ts, one D26 gesture per drag) and each
      // send is the same scene_set_level (one mix.setLevel) as below; the legacy path is unchanged.
      if (isCoreProjectOpen()) {
        return await coreSceneCardSetLevel(sceneId, levelDb, userExecuteOptions(), undoStep);
      }
      const { ToolRegistry } = await import('../services/tool-registry');
      const result = await ToolRegistry.getInstance().execute(
        'scene_set_level',
        { scene: sceneId, levelDb },
        userExecuteOptions()
      );
      if (!result.success) return { success: false, error: result.error ?? result.message };
      const changes = (result.changes ?? {}) as { levelDb?: number };
      return { success: true, levelDb: changes.levelDb ?? levelDb };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[IPC] scene:setLevel failed:', err);
      return { success: false, error: msg };
    }
  }));

  // The scene cards' meters: one acquisition per mounted meter set (released when the renderer
  // reloads or goes); the window's visibility gates the engine stream.
  ipcMain.handle('scene:acquireLevelStream', async (event) => {
    const { BrowserWindow } = await import('electron');
    const { getSceneLevelStream } = await import('../services/scene-level-stream');
    const stream = getSceneLevelStream();
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) stream.wireWindow(win);
    stream.acquireFor(event.sender);
    return { success: true };
  });

  ipcMain.handle('scene:releaseLevelStream', async (event) => {
    const { getSceneLevelStream } = await import('../services/scene-level-stream');
    getSceneLevelStream().releaseFor(event.sender);
    return { success: true };
  });

  // ============================================================
  // Scene loop range (loop markers) — EPHEMERAL sub-scene loop window,
  // session-only playback state (never persisted, never touches renders/
  // freeze/bounce). Logic lives in setSceneLoopRangeAndSync so the same
  // rules apply when an AI agent calls scene_set_loop_range.
  // ============================================================

  ipcMain.handle(
    'scene:setLoopRange',
    userIntentHandler('scene:setLoopRange', async (_, sceneId: string, range: { startBar: number; endBar: number } | null) => {
      try {
        // S-651: a core project's loop range is the core's (core-scene-loops.ts); its scene:loop-range-changed is the
        // relay of the core's own event (ipc.ts), so nothing is emitted here.
        if (isCoreProjectOpen()) {
          const { setCoreSceneLoopRange } = await import('../services/core-scene-loops');
          return await setCoreSceneLoopRange(sceneId, range);
        }
        const result = await setSceneLoopRangeAndSync(sceneId, range);
        if (result.success) {
          DomainEventBus.getInstance().emit(
            makeDomainEvent(
              'scene:loop-range-changed',
              {
                sceneId,
                startBar: result.range?.startBar ?? null,
                endBar: result.range?.endBar ?? null,
              },
              userEventOptions()
            )
          );
        }
        return result;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[IPC] scene:setLoopRange failed:', err);
        return { success: false, error: msg };
      }
    })
  );

  // Batch read for renderer hydration (the ranges are main-process memory —
  // a fresh renderer needs to pull them once per project load).
  ipcMain.handle('scene:getLoopRanges', async (_, sceneIds: string[]) => {
    try {
      const ids = Array.isArray(sceneIds) ? sceneIds.filter((id) => typeof id === 'string') : [];
      // S-651: a core project's ranges are the core's.
      if (isCoreProjectOpen()) {
        const { getCoreSceneLoopRanges } = await import('../services/core-scene-loops');
        return { success: true, ranges: await getCoreSceneLoopRanges(ids) };
      }
      return { success: true, ranges: getSceneLoopRangeService().getMany(ids) };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[IPC] scene:getLoopRanges failed:', err);
      return { success: false, error: msg };
    }
  });

  // ============================================================
  // Scene Render Config (Migration 058) — per-scene mastering chain
  // applied destructively on top of the legacy-engine-rendered WAV. The
  // dropdown panel on PerformanceSceneCard drives these.
  // ============================================================

  ipcMain.handle('scene:getRenderConfig', async (_, projectId: string, sceneId: string) => {
    try {
      // S-643 (F1): a core project's config is its scene's meta and the core's render record, never a DB row.
      if (isCoreProjectOpen()) {
        const { getCoreSceneRenderConfig } = await import('../services/core-render-mastering');
        return { success: true, snapshot: await getCoreSceneRenderConfig(sceneId) };
      }
      const { getSceneRenderConfig } = await import('../services/scene-render-config-service');
      const snapshot = getSceneRenderConfig(projectId, sceneId);
      return { success: true, snapshot };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[IPC] scene:getRenderConfig failed:', err);
      return { success: false, error: msg };
    }
  });


}
