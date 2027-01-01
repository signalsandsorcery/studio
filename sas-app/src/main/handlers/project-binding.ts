import { dispatchCoreTempo } from '../services/core-tempo-command';
import { writeCoreSceneContract } from '../services/core-scene-contract-service';
import { DESCRIBE_SCENE_STEP } from '../services/core-step-labels';
import { runInPageUndoStep } from '../services/core-write-context';
import { ipcMain } from 'electron';
import { DomainEventBus } from '../services/domain-event-bus';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { userEventOptions, userIntentHandler } from '../services/user-intent';
import { coreCurrentProjectResponse } from '../services/core-document-runtime';
import { sceneEditOwner } from '../services/core-scene-edit-owner';
import { isCoreProjectOpen } from '../services/core-project-state';

/**
 * S-591C #601 (D-872: never a silent success): what a scene write answers when no core project is open. No legacy
 * project is ever bound (the legacy binding store is retired, D-672), so there is nowhere to write: the typed
 * no-project refusal (the tool layer's `no_project_bound`), in the `{success, errorCode, error}` shape of the core forks.
 */
export function noProjectRefusal(what: string): { success: false; errorCode: 'no_project_bound'; error: string } {
  return { success: false, errorCode: 'no_project_bound', error: `${what} was not saved: no project is open.` };
}

/**
 * project-binding:* IPC handlers — the renderer's read/write surface over the
 * bound project: tracks, tempo, and scene
 * CRUD (create/delete/duplicate + chord-progression/genre/contract-prompt/
 * generation-status).
 *
 * Extracted verbatim from setup-handlers.ts (god-file split W8). Relative import
 * paths bumped one level for the new handlers/ depth. This block holds no
 * engine-load closure state, so it moves cleanly.
 */
export function registerProjectBindingHandlers(): void {
  // Handler for getting project tracks
  ipcMain.handle('project-binding:get-tracks', async () => {
    // S-591C: no legacy project is ever bound (the legacy binding store is retired, D-672): getProjectTracks() opened the
    // store for its fallback, which threw, and answered [] (a core project included: this channel has no core fork).
    return { success: true, tracks: [] };
  });

  // Handler for creating a track with preset state atomically (prevents partial saves)
  ipcMain.handle('project-binding:create-track-with-preset', userIntentHandler('project-binding:create-track-with-preset', async (
    event,
    trackInfo: {
      name: string;
      guid?: string;
      index?: number;
      role?: string;
      prompt?: string;
      sceneId?: string;
      parentFolderGuid?: string;
    },
    _presetState?: {
      pluginState: string;
      synth?: { category: string; name: string };
      version: number;
      updated_at: number;
    }
  ) => {
    console.log(`[IPC] create-track-with-preset called for track ${trackInfo.name}`);
    // S-591C: no legacy project is ever bound (the legacy binding store is retired, D-672): createTrackWithPreset() threw
    // this before any write (a core project included: this channel has no core fork), so no track:created was emitted.
    console.error('[IPC] Failed to create track with preset: no legacy project is bound');
    return { success: false, error: 'Cannot create track - no project bound' };
  }));

  // Handler for saving the project tempo. BPM is locked when scenes/transitions exist to maintain audio consistency
  // (the core's own lock, core-scene-ipc).
  ipcMain.handle('project-binding:save-tempo', userIntentHandler('project-binding:save-tempo', async (event, tempo: number, projectId?: string, revision?: string, undoStep?: string) => {
    console.log(`[IPC] save-tempo called with tempo: ${tempo}, projectId: ${projectId || 'not provided'}`);
    // Trial 1 r4: a core project's tempo is the core's `project.setTempo` (never the music DB).
    if (isCoreProjectOpen()) {
      return runInPageUndoStep(undoStep, () => dispatchCoreTempo(tempo, projectId, revision));
    }
    // S-591C: no legacy project is ever bound (the legacy binding store is retired, D-672). The music-DB write (and its
    // render-cache cleanup) opened that store first, which threw; its message was the answer, and still is.
    return { success: false, error: 'Database not available for ProjectBindingService' };
  }));

  // Migration 005: Multi-scene support handlers (moved to line ~623)
  // ipcMain.handle('project-binding:create-scene') - REMOVED DUPLICATE

  ipcMain.handle('project-binding:switch-active-scene', userIntentHandler('project-binding:switch-active-scene', async (event, sceneId: string, playbackOwner?: number) => {
    try {
      // S-658: on a core project the selection is loop-a's active scene (scene_activate's core handler; no DB row).
      if (!isCoreProjectOpen()) return false;
      const owner = sceneEditOwner();
      const { coreSwitchActiveScene } = await import('../services/core-scene-ipc');
      const success = await owner.run(() => coreSwitchActiveScene(sceneId, undefined, playbackOwner));
      if (!owner.canPublish()) return false;
      console.log(`[IPC] ${success ? '✓' : '✗'} Switched active scene to: ${sceneId}`);
      if (success) {
        DomainEventBus.getInstance().emit(
          makeDomainEvent('scene:activated', { sceneId }, userEventOptions())
        );
      }
      return success;
    } catch (error) {
      console.error('[IPC] Failed to switch active scene:', error);
      return false;
    }
  }));

  // Handler for getting current project data
  ipcMain.handle('project-binding:get-current-project', async () => {
    try {
      // S-485 (L5 S3, doc 12 §2.3): a core project is served from its document (the adapter), never from the DB.
      const core = coreCurrentProjectResponse();
      if (core) return core;
      // S-591C: no legacy project is ever bound (the legacy binding store is retired, D-672):
      // getCurrentProjectWithFallback() answered null without a read, so the DB-backed project payload never ran.
      return { success: false, message: 'No project currently bound' };
    } catch (error) {
      console.error('Failed to get current project:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Create a new scene in the database + engine via shared service
  ipcMain.handle('project-binding:create-scene', userIntentHandler('project-binding:create-scene', async (_event, name: string, color?: string) => {
    try {
      console.log(`[IPC] Creating scene: ${name} with color: ${color || 'default'}`);
      // S-658: on a core project the scene is the core's (scene_create's core handler); the reply keeps the row's `id`.
      if (isCoreProjectOpen()) {
        const owner = sceneEditOwner();
        const { coreCreateScene } = await import('../services/core-scene-ipc');
        const created = await owner.run(() => coreCreateScene(name, color));
        if (!owner.canPublish()) return created;
        if (created.success) {
          DomainEventBus.getInstance().emit(makeDomainEvent('scene:created', { sceneId: created.id, name: created.name }, userEventOptions()));
        }
        return created;
      }
      const { createSceneWithEngine } = await import('../services/scene-service');
      const { dbScene } = await createSceneWithEngine(name, color);
      // Emit a typed domain event so the UIOrchestrator sees this user-driven
      // mutation. Provenance='user' tells the orchestrator NOT to auto-navigate
      // (the user clicked the button — they already control the UI).
      DomainEventBus.getInstance().emit(
        makeDomainEvent(
          'scene:created',
          { sceneId: (dbScene as { id?: string })?.id ?? '', name },
          userEventOptions()
        )
      );
      return dbScene;
    } catch (error) {
      console.error('[IPC] Failed to create scene:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  // Create a transition SCENE (transition-as-scene, Migration 073): a scene
  // marked scene_type='transition' that bridges fromSceneId → toSceneId in the
  // TARGET scene's key, with a relaxed/target-anchored chord progression.
  ipcMain.handle(
    'project-binding:create-transition-scene',
    userIntentHandler('project-binding:create-transition-scene', async (_event, fromSceneId: string, toSceneId: string, barLength: number) => {
      try {
        console.log(`[IPC] Creating transition scene: ${fromSceneId} → ${toSceneId} (${barLength} bars)`);
        // J3 (S-871): on a core project the transition is the core's scene (core-transitions.ts), never the music DB
        const owner = isCoreProjectOpen() ? sceneEditOwner() : null;
        const transition = owner ? await import('../services/core-transitions') : null;
        const result = owner && transition
          ? await owner.run(() => transition.coreCreateTransitionScene(fromSceneId, toSceneId, barLength))
          : await (await import('../services/transition-scene-service')).createTransitionScene(fromSceneId, toSceneId, barLength);
        if (result.success && result.scene && (!owner || owner.canPublish())) {
          // Same user-provenance domain event as create-scene so the orchestrator
          // reacts without auto-navigating (the user clicked the button).
          DomainEventBus.getInstance().emit(
            makeDomainEvent(
              'scene:created',
              { sceneId: result.scene.id, name: result.scene.name },
              userEventOptions()
            )
          );
        }
        return result;
      } catch (error) {
        console.error('[IPC] Failed to create transition scene:', error);
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    })
  );

  // Delete a scene from the database + stop decks via shared service
  ipcMain.handle('project-binding:delete-scene', userIntentHandler('project-binding:delete-scene', async (_event, sceneId: string) => {
    try {
      console.log(`[IPC] Deleting scene: ${sceneId}`);
      // S-658: on a core project, scene_delete's core handler (`scene.remove`).
      if (isCoreProjectOpen()) {
        const owner = sceneEditOwner();
        const { coreDeleteScene } = await import('../services/core-scene-ipc');
        const deleted = await owner.run(() => coreDeleteScene(sceneId));
        if (!owner.canPublish()) return deleted;
        if (deleted.success) DomainEventBus.getInstance().emit(makeDomainEvent('scene:deleted', { sceneId }, userEventOptions()));
        return deleted;
      }
      const { deleteSceneWithEngine } = await import('../services/scene-service');
      const result = await deleteSceneWithEngine(sceneId);

      if (result.success) {
        console.log(`[IPC] Scene deleted successfully, new active scene: ${result.newActiveSceneId}`);
        DomainEventBus.getInstance().emit(
          makeDomainEvent('scene:deleted', { sceneId }, userEventOptions())
        );
        return { success: true, newActiveSceneId: result.newActiveSceneId };
      } else {
        console.log(`[IPC] Scene deletion failed`);
        return { success: false, error: 'Failed to delete scene' };
      }
    } catch (error) {
      console.error('[IPC] Failed to delete scene:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  console.log('[Setup] ✓ project-binding:delete-scene handler registered');

  // Duplicate a scene (clone engine + DB records)
  ipcMain.handle('project-binding:duplicate-scene', userIntentHandler('project-binding:duplicate-scene', async (_event, sourceSceneId: string) => {
    try {
      console.log(`[IPC] Duplicating scene: ${sourceSceneId}`);
      // S-658: on a core project, scene_duplicate's core handler (`scene.duplicate`).
      if (isCoreProjectOpen()) {
        const owner = sceneEditOwner();
        const { coreDuplicateScene } = await import('../services/core-scene-ipc');
        const dup = await owner.run(() => coreDuplicateScene(sourceSceneId));
        if (!owner.canPublish()) return dup;
        if (dup.success) {
          DomainEventBus.getInstance().emit(makeDomainEvent('scene:created', { sceneId: dup.dbScene.id, name: dup.dbScene.name }, userEventOptions()));
        }
        return dup;
      }
      const { duplicateSceneWithEngine } = await import('../services/scene-service');
      const result = await duplicateSceneWithEngine(sourceSceneId);
      // Same shape as create — orchestrator just sees a new scene appear.
      DomainEventBus.getInstance().emit(
        makeDomainEvent(
          'scene:created',
          {
            sceneId: (result.dbScene as { id?: string; name?: string })?.id ?? '',
            name: (result.dbScene as { id?: string; name?: string })?.name ?? '',
          },
          userEventOptions()
        )
      );
      return {
        success: true,
        dbScene: result.dbScene,
        engineSceneId: result.engineSceneId,
        tracksCopied: result.tracksCopied,
        sampleTracksCopied: result.sampleTracksCopied,
        audioTracksCopied: result.audioTracksCopied,
      };
    } catch (error) {
      console.error('[IPC] Failed to duplicate scene:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  console.log('[Setup] ✓ project-binding:duplicate-scene handler registered');

  // ── Track freeze — scene-header ❄ button (deep-freeze-and-export.md §9).
  // Scene freeze is a BATCH over the per-track primitive; the batch
  // implementation is shared verbatim with the scene_freeze agent tool
  // (track-freeze-service.freezeSceneTracksByDbSceneId), so UI and agents
  // cannot drift. Scene ❄ state is derived from tracks, never stored.

  ipcMain.handle('freeze:scene-states', async () => {
    try {
      // S-578: a core project's ❄ counts come from its document (the freeze record is track meta; no DB row). #591 C:
      // a core project is the only kind the app opens; with none open there are no scenes.
      if (!isCoreProjectOpen()) return { success: true, states: {} };
      const { coreSceneFreezeStates } = await import('../services/core-track-freeze');
      return { success: true, states: coreSceneFreezeStates() };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  const freezeOpsNeedingBalance = new Set<string>();

  ipcMain.handle('freeze:scene', userIntentHandler('freeze:scene', async (_event, params: { sceneId: string; unfreeze?: boolean; operationId?: string }) => {
    try {
      // S-656 (D-499): on a core project the batch forks to the core inside freezeSceneTracksByDbSceneId
      // (runCoreSceneFreezeBatch: the document's tracks, each through core-track-freeze.ts), the same path the
      // scene_freeze tool runs (core-export-handlers.ts); the sceneId is the document's scene id and no music-DB row is
      // read or written. Freeze and unfreeze alike; the reply and the domain events below are the same on both kinds.
      const { freezeSceneTracksByDbSceneId } = await import('../services/track-freeze-service');
      const unfreeze = params.unfreeze === true;
      // S-255: a Freeze ALL scene nests in the batch's outer operation (Play blocked across scenes).
      const batch = await freezeSceneTracksByDbSceneId(
        params.sceneId,
        unfreeze,
        undefined,
        typeof params.operationId === 'string' ? { parentOperationId: params.operationId } : undefined
      );
      // Domain events per acted-on track — document-dirty + agent observers
      // see UI-initiated freezes exactly like tool-initiated ones.
      for (const d of batch.done) {
        DomainEventBus.getInstance().emit(
          unfreeze
            ? makeDomainEvent('track:unfrozen', { trackId: d.engineTrackId }, userEventOptions())
            : makeDomainEvent('track:frozen', { trackId: d.engineTrackId, rendered: d.rendered }, userEventOptions())
        );
      }
      if (!unfreeze && batch.failed.length === 0 && batch.done.length > 0 && isCoreProjectOpen()) {
        if (typeof params.operationId === 'string') {
          freezeOpsNeedingBalance.add(params.operationId);
        } else {
          const { autoBalanceScenesAfterFreeze } = await import('../services/core-scene-match');
          await autoBalanceScenesAfterFreeze('user');
        }
      }
      // What the stems' renders named, never a failure.
      const warnings = batch.done.flatMap((d) => d.warnings ?? []);
      if (warnings.length > 0) {
        const [{ toast }, { warningWords }] = await Promise.all([import('../toast-helper'), import('../services/core-scene-export')]);
        toast.warning('Scene frozen', warningWords(warnings), 12_000);
      }
      return {
        success: batch.failed.length === 0,
        done: batch.done.map((d) => d.label),
        skipped: batch.skipped,
        failed: batch.failed.map((f) => `${f.label}: ${f.error}`),
        // S-040: the typed refusal per failed track (e.g. 'duplicate_sampler'),
        // so the UI can offer "Open repair box" without reading the text.
        refusals: batch.failed.flatMap((f) =>
          f.code ? [{ label: f.label, code: f.code, engineTrackId: f.engineTrackId ?? null }] : []
        ),
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  // ── S-255 (Steve, D-104): the freeze-operation busy state. Main owns it; every
  // Play surface reads it (and gets `freeze:operation` pushes). Freeze ALL runs
  // scene by scene from the renderer, so it holds an OUTER operation across its
  // scenes — never released between them; each scene batch nests inside. A
  // window that goes away releases what it held; an idle one times out.
  ipcMain.handle('freeze:operation-state', async () => {
    const { getFreezeOperationSnapshot } = await import('../services/freeze-operation-state');
    return getFreezeOperationSnapshot();
  });

  ipcMain.handle('freeze:operation-begin', async (event, params: { label?: unknown; total?: unknown }) => {
    const { beginFreezeOperation, endFreezeOperation } = await import('../services/freeze-operation-state');
    const total = typeof params?.total === 'number' && Number.isFinite(params.total) ? params.total : 0;
    const label = typeof params?.label === 'string' && params.label ? params.label : 'Freeze all';
    const handle = beginFreezeOperation({ label, total, heldBy: 'renderer' });
    event.sender.once('destroyed', (): void => {
      endFreezeOperation(handle.id);
    });
    return { success: true, operationId: handle.id };
  });

  ipcMain.handle('freeze:operation-end', async (_event, operationId: unknown) => {
    if (typeof operationId === 'string' && freezeOpsNeedingBalance.delete(operationId) && isCoreProjectOpen()) {
      const { autoBalanceScenesAfterFreeze } = await import('../services/core-scene-match');
      await autoBalanceScenesAfterFreeze('user');
    }
    const { endFreezeOperation } = await import('../services/freeze-operation-state');
    return { success: typeof operationId === 'string' && endFreezeOperation(operationId) };
  });

  console.log('[Setup] ✓ freeze:scene handlers registered');

  // ── Anchor Mix — the ⚓ button beside ❄ (anchor-mix-service.ts).
  // Both handlers share `runAnchorMix` verbatim with the `anchor_mix` agent
  // tool, so the modal and the chat agent cannot drift. `plan` is the
  // measurement leg (renders one track fader-neutral, changes nothing);
  // `apply` is the same call without dryRun. Domain events are emitted here
  // for the UI path exactly as freeze:scene does — that is what marks the
  // document dirty and lets agent observers see UI-initiated anchoring.

  ipcMain.handle(
    'anchorMix:plan',
    async (_event, params: { targetPeakDb: number; anchorTrackId?: string }) => {
      try {
        // J17 (S-871): on a core project the measure is anchor_mix's core body (the document, the core's render)
        if (isCoreProjectOpen()) {
          const { coreAnchorMixIpc } = await import('../tools/core/core-anchor-mix-handler');
          return (await coreAnchorMixIpc(params, true)).reply;
        }
        const { runAnchorMix } = await import('../services/anchor-mix-service');
        const { plan } = await runAnchorMix({
          targetPeakDb: params.targetPeakDb,
          ...(params.anchorTrackId ? { anchorTrackId: params.anchorTrackId } : {}),
          dryRun: true,
        });
        return { success: true, plan };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  );

  ipcMain.handle(
    'anchorMix:apply',
    userIntentHandler('anchorMix:apply', async (_event, params: { targetPeakDb: number; anchorTrackId?: string }) => {
      try {
        // J17 (S-871): on a core project the apply is anchor_mix's core body (one mix.setLevel batch, one undo step)
        if (isCoreProjectOpen()) {
          const { coreAnchorMixIpc } = await import('../tools/core/core-anchor-mix-handler');
          const { reply, events } = await coreAnchorMixIpc(params, false);
          for (const event of events) DomainEventBus.getInstance().emit({ ...event, ...userEventOptions() });
          return reply;
        }
        const { runAnchorMix } = await import('../services/anchor-mix-service');
        const { plan, applied } = await runAnchorMix({
          targetPeakDb: params.targetPeakDb,
          ...(params.anchorTrackId ? { anchorTrackId: params.anchorTrackId } : {}),
        });
        for (const moved of applied?.succeeded ?? []) {
          DomainEventBus.getInstance().emit(
            makeDomainEvent(
              'track:volume-changed',
              { trackId: moved.engineTrackId, volume: moved.volume },
              userEventOptions()
            )
          );
        }
        return {
          success: (applied?.failed.length ?? 0) === 0,
          plan,
          moved: applied?.succeeded.map((s) => s.name) ?? [],
          failed: applied?.failed.map((f) => `${f.name}: ${f.error}`) ?? [],
        };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    })
  );

  console.log('[Setup] ✓ anchorMix handlers registered');

  // Save chord progression to a specific scene
  ipcMain.handle('project-binding:save-scene-chord-progression', userIntentHandler('project-binding:save-scene-chord-progression', async (_event, params: {
    sceneId?: string;
    chordProgression: {
      key: { tonic: string; mode: string };
      chords: Array<{ root: string; quality: string; position: number }>;
      barsPerChord?: number;
      locked?: boolean;
      seed?: number;
    };
    /** The genre of the same contract description, written in the same batch (#683 row 76). */
    genre?: string | null;
    /** The undo step of the page action this save belongs to (#683 row 85). */
    undoStep?: string;
  }) => {
    try {
      // S-496 (L5 S6): a core project's chords and key are the core's typed scene fields (never the music DB).
      if (isCoreProjectOpen()) {
        const { coreSaveSceneChordProgression } = await import('../services/core-scene-ipc');
        const r = await runInPageUndoStep(params.undoStep, () => coreSaveSceneChordProgression(params));
        if (r.success && r.sceneId && !r.unchanged) {
          DomainEventBus.getInstance().emit(
            makeDomainEvent(
              'scene:musical-context-changed',
              {
                sceneId: r.sceneId,
                key: params.chordProgression.key ? `${params.chordProgression.key.tonic} ${params.chordProgression.key.mode}` : undefined,
                chords: params.chordProgression.chords.map((c) => `${c.root}:${c.quality}`),
                ...(params.genre ? { genre: params.genre } : {}),
              },
              userEventOptions()
            )
          );
        }
        return r;
      }
      // S-591C #601 (D-872): no core project is open, and no legacy project is ever bound (D-672), so there is nothing
      // to write to: a typed refusal, never a success (and no musical-context event for a change that did not happen).
      return noProjectRefusal('The chord progression');
    } catch (error) {
      console.error('[IPC] Failed to save scene chord progression:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  console.log('[Setup] ✓ project-binding:save-scene-chord-progression handler registered');

  // Save scene genre (Migration 037: Scene genre)
  ipcMain.handle('project-binding:save-scene-genre', userIntentHandler('project-binding:save-scene-genre', async (_event, sceneId: string, genre: string | null, undoStep?: string) => {
    try {
      // S-496 (L5 S6): a core project's genre is the scene's `meta` `app.genre`.
      if (isCoreProjectOpen()) {
        const { coreSaveSceneGenre } = await import('../services/core-scene-ipc');
        const r = await runInPageUndoStep(undoStep, () => coreSaveSceneGenre(sceneId, genre));
        if (r.success && !r.unchanged) {
          DomainEventBus.getInstance().emit(makeDomainEvent('scene:musical-context-changed', { sceneId, genre: genre ?? undefined }, userEventOptions()));
        }
        return r;
      }
      // S-591C #601 (D-872): no core project is open (no legacy project is ever bound, D-672): a typed refusal, no event.
      return noProjectRefusal('The scene genre');
    } catch (error) {
      console.error('[IPC] Failed to save scene genre:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  console.log('[Setup] ✓ project-binding:save-scene-genre handler registered');

  // Save scene contract prompt (Migration 043: Contract prompt persistence)
  ipcMain.handle('project-binding:save-scene-contract-prompt', async (_event, sceneId: string, prompt: string | null, undoStep?: string) => {
    try {
      console.log(`[IPC] Saving contract prompt for scene: ${sceneId}, length: ${prompt?.length ?? 0}`);
      // Trial 1 r4: no home on a core project yet (D27: prompts are entity data); never the music DB.
      if (isCoreProjectOpen()) {
        return await runInPageUndoStep(undoStep, () => writeCoreSceneContract(sceneId, prompt, { stepName: DESCRIBE_SCENE_STEP }));
      }
      // S-591C #601 (D-872): no core project is open (no legacy project is ever bound, D-672): a typed refusal.
      return noProjectRefusal('The contract prompt');
    } catch (error) {
      console.error('[IPC] Failed to save scene contract prompt:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  console.log('[Setup] ✓ project-binding:save-scene-contract-prompt handler registered');

  // Save scene extraction audit values (Migration 038: Extraction audit)
  ipcMain.handle('project-binding:save-scene-extraction-audit', async (
    _event,
    sceneId: string,
    extracted: {
      key: string | null;
      progression: string | null;
      bpm: string | null;
      genre: string | null;
    },
    undoStep?: string
  ) => {
    try {
      console.log(`[IPC] Saving extraction audit for scene: ${sceneId}`, extracted);
      // Trial 1 r4: on a core project the audit is the scene's meta['app.extracted'] (D23's registry).
      if (isCoreProjectOpen()) {
        const { coreSaveSceneExtractionAudit } = await import('../services/core-scene-ipc');
        return await runInPageUndoStep(undoStep, () => coreSaveSceneExtractionAudit(sceneId, extracted));
      }
      // S-591C #601 (D-872): no core project is open (no legacy project is ever bound, D-672): a typed refusal.
      return noProjectRefusal('The extraction audit');
    } catch (error) {
      console.error('[IPC] Failed to save extraction audit:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  console.log('[Setup] ✓ project-binding:save-scene-extraction-audit handler registered');

  // Save target scene ID to project (Migration 016: Target scene for right deck)
  ipcMain.handle('project-binding:save-target-scene', async (_event, targetSceneId: string | null) => {
    try {
      console.log(`[IPC] Saving target scene: ${targetSceneId}`);

      // S-591C: no legacy project is ever bound (the legacy binding store is retired, D-672): the music-DB write had no
      // project to write to. (A core project keeps no deck-B target: deck B is retired, D-674.)
      return { success: false, error: 'No project bound' };
    } catch (error) {
      console.error('[IPC] Failed to save target scene:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  console.log('[Setup] ✓ project-binding:save-target-scene handler registered');

  // Update scene generation status (Migration 024)
  ipcMain.handle('project-binding:update-scene-generation-status', async (
    _event,
    sceneId: string,
    status: 'in_progress' | 'success' | 'failed' | null,
    _error?: string | null
  ) => {
    // Trial 1 r4: runtime status is never carried in a core project's document (core-meta.ts); never the music DB.
    if (isCoreProjectOpen()) {
      const { coreNotStored } = await import('../services/core-scene-ipc');
      return coreNotStored('The scene generation status', sceneId);
    }
    console.log(`[IPC] Updating scene generation status: ${sceneId} -> ${status}`);
    // S-591C: no legacy project is ever bound (the legacy binding store is retired, D-672): updateSceneGenerationStatus()
    // found no store and answered false.
    return { success: false };
  });

  console.log('[Setup] ✓ project-binding:update-scene-generation-status handler registered');
}
