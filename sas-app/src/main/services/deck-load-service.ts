/**
 * deck-load-service — load a scene / transition onto a deck (Phase 4.5).
 *
 * Clone-to-deck for loop-a, including the cross-deck mute rule and GUID
 * bookkeeping. D-674: Deck B (loop-b) is retired; its render-cache-aware
 * SimpleLoopPlayer load is gone and a loop-b load is refused with
 * DECK_B_RETIRED before any work. Bodies
 * moved VERBATIM from the `deck-assignment:load-*-to-deck` handlers in
 * `handlers/engine-load.ts` so the IPC surface and the `deck_load_*`
 * agent tools share ONE battle-tested implementation. The IPC handlers
 * remain thin wrappers (and the pre-existing deck-assignment integration
 * tests exercise this code through them unchanged).
 *
 * `opts.emitEvents === false` suppresses the internal domain-event emit —
 * the agent tools return the event through the ToolRegistry instead so it
 * is stamped with agent provenance exactly once.
 */

import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { DeckId } from '../../shared/types/deck.types';
import { DomainEventBus } from './domain-event-bus';
import { makeDomainEvent, type Provenance } from '../../shared/types/domain-events';
import { isDeckCloneName } from './deck-clone-name';
import { runUserIntent, userEventOptions } from './user-intent';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { isCoreProjectOpen } from './core-project-state';
import { DECK_B_RETIRED_CODE, DECK_B_RETIRED_MESSAGE } from '../tools/lib/deck-b-retired';

export interface DeckLoadOptions {
  /** Set false to suppress the internal domain-event emit (tool path). */
  emitEvents?: boolean;
  /** Provenance for the emitted event. Default 'user' (IPC behavior). */
  provenance?: Provenance;
}

export type DeckLoadResult = { success: boolean; error?: string } & Record<string, unknown>;

// ── S-346: the deck clones this app made — the only folders it ever deletes ──

/**
 * The folder ids `deck.cloneScene` handed back to this process. `deck.deleteClone` deletes ANY folder with the given
 * itemID, children included (DeckManager::deleteClonedScene has no clone check), so a deck record holding a real
 * scene's id deleted that scene — the loop-b record held one after an agent's deck_load_scene (S-346 F1).
 */
const clonesMadeHere = new Set<string>();

/** Records a clone id `deck.cloneScene` returned: the only way a folder becomes deletable as a deck clone. */
export function rememberDeckClone(clonedSceneId: string): void {
  clonesMadeHere.add(clonedSceneId);
}

/** The engine slice the guarded delete needs. */
export interface DeckCloneEngine {
  getSceneInfo(sceneId: string): Promise<{ ok: boolean; data?: { name: string } }>;
  deleteClonedScene(clonedSceneId: string): Promise<{ ok: boolean; error?: string; errorCode?: string }>;
  /** S-512: the unmute of the clone's source before the delete (absent: no unmute, as before). */
  setSceneMute?: DeckSourceMuteEngine['setSceneMute'];
}

// ── S-516 (core l2-package 7a2b00e, R2-S2): a clone an arrangement used is kept by the core as a user scene ──

/**
 * The engine core's refusal of `deck.deleteClone` for a clone it converted to a user scene (renamed `<source> (deck)`,
 * its tracks out of `perf_`): the scene is the user's now. The app forgets its clone record and never retries; C++
 * never answers it.
 */
export const CLONE_CONVERTED = 'CLONE_CONVERTED';

/** What the user is told when a deck's unload finds its clone kept as a scene. */
export type CloneConvertedNotifier = (notice: { kind: 'deckClonesConverted'; sceneIds: string[]; names?: string[] }) => void;

const defaultCloneConvertedNotifier: CloneConvertedNotifier = (notice) => {
  void (async (): Promise<void> => {
    try {
      const [{ noticeBanner }, { showToast }] = await Promise.all([import('./core-project-notices'), import('../toast-helper')]);
      const b = noticeBanner(notice);
      if (b) showToast({ type: b.severity, title: b.title, message: b.message, duration: 6000 });
    } catch (err) {
      console.warn(`[DeckLoad] the deckClonesConverted notice could not be shown: ${err instanceof Error ? err.message : String(err)}`);
    }
  })();
};

let cloneConvertedNotifier: CloneConvertedNotifier = defaultCloneConvertedNotifier;

/** Test seam: how the CLONE_CONVERTED notice is shown (null: a toast). */
export function _setCloneConvertedNotifierForTests(next: CloneConvertedNotifier | null): void {
  cloneConvertedNotifier = next ?? defaultCloneConvertedNotifier;
}

// ── S-512 (D-383, Steve: "Keep it out of undo"): the deck's mute of a clone's SOURCE scene is a deck line ──

/** The engine slice the deck's source mute needs. */
export interface DeckSourceMuteEngine {
  setSceneMute(sceneId: string, muted: boolean, opts?: { deckLoad?: boolean }): Promise<BridgeResult<void>>;
}

/**
 * What a clone deck load did to its source scene, by clone id: the engine ref the mute landed on, and whether the
 * deck's unload must undo it (the source was audible before the load). A source that was already muted (another
 * scene active on the composition deck), or whose state could not be read, is left muted on unload, as before S-512.
 */
const deckSourceMutes = new Map<string, { sceneRef: string; sourceSceneId: string; unmuteOnUnload: boolean }>();

let warnedDeckLoadWithoutClone = false;

/** The core's refusal of `deckLoad` for a scene no marked clone was made from (-32602, details.reason). */
function refusedWithoutClone(r: BridgeResult<void>): boolean {
  if (r.ok) return false;
  const reason = (r.details as { reason?: unknown } | null | undefined)?.reason;
  return reason === 'deckLoadWithoutClone' || String(r.error ?? '').includes('deckLoadWithoutClone');
}

/**
 * The deck's mute (or unmute) of a clone's source scene: `deckLoad: true`, the same call to both engines (the core
 * keeps it off the undo stack, C++ ignores the param). Sent only while the clone exists. Should the core still refuse
 * it (`deckLoadWithoutClone`), that is logged once per run and the call is re-sent without the flag: an ordinary
 * undo step, but the source is never left audible beside its clone.
 */
export async function setDeckSourceMute(
  engine: DeckSourceMuteEngine,
  sceneRef: string,
  muted: boolean,
  context: string,
): Promise<BridgeResult<void>> {
  const flagged = await engine.setSceneMute(sceneRef, muted, { deckLoad: true });
  if (!refusedWithoutClone(flagged)) return flagged;
  if (!warnedDeckLoadWithoutClone) {
    warnedDeckLoadWithoutClone = true;
    console.warn(
      `[DeckLoad] ${context}: the engine refused deckLoad for scene ${sceneRef} (deckLoadWithoutClone); ` +
        `re-sending the ${muted ? 'mute' : 'unmute'} without it (an undo step). Logged once per run.`,
    );
  }
  return engine.setSceneMute(sceneRef, muted);
}

/**
 * Deletes a deck clone — only one this app made, and only while the engine still names that folder as a clone (a
 * project load deletes every clone, and the id may then name another folder). Returns whether the engine deleted it.
 */
export async function deleteDeckClone(
  engine: DeckCloneEngine,
  engineFolderId: string | null | undefined,
  context: string,
  opts?: { keepSourceMuted?: boolean },
): Promise<boolean> {
  if (!engineFolderId) return false;
  if (!clonesMadeHere.has(engineFolderId)) {
    console.warn(`[DeckLoad] ${context}: not deleting folder ${engineFolderId}: it is not a deck clone this app made`);
    return false;
  }
  const info = await engine.getSceneInfo(engineFolderId);
  const name = info.ok ? info.data?.name : undefined;
  if (!name || !isDeckCloneName(name)) {
    clonesMadeHere.delete(engineFolderId);
    deckSourceMutes.delete(engineFolderId);
    console.warn(
      `[DeckLoad] ${context}: not deleting folder ${engineFolderId}: the engine no longer names it a deck clone (${name ?? 'not found'})`,
    );
    return false;
  }
  // S-512: undo the load's mute of the source WHILE the clone exists (the core honours deckLoad only then).
  const sourceMute = deckSourceMutes.get(engineFolderId);
  if (sourceMute?.unmuteOnUnload && !opts?.keepSourceMuted && engine.setSceneMute) {
    const unmute = await setDeckSourceMute(
      { setSceneMute: engine.setSceneMute.bind(engine) },
      sourceMute.sceneRef,
      false,
      context,
    );
    if (!unmute.ok) {
      console.warn(`[DeckLoad] ${context}: failed to unmute source scene ${sourceMute.sceneRef}: ${unmute.error}`);
    }
  }
  const result = await engine.deleteClonedScene(engineFolderId);
  if (!result.ok && result.errorCode === CLONE_CONVERTED) {
    // S-516: the core kept it as a user scene (an arrangement uses it): it is no longer this app's clone. Forget the
    // record (a later unload never names it again), never retry, and say what became of it.
    clonesMadeHere.delete(engineFolderId);
    deckSourceMutes.delete(engineFolderId);
    console.warn(`[DeckLoad] ${context}: the engine kept clone ${engineFolderId} as a scene (CLONE_CONVERTED): an arrangement uses it`);
    let kept: string | undefined;
    try {
      const now = await engine.getSceneInfo(engineFolderId);
      kept = now.ok ? now.data?.name : undefined;
    } catch {
      kept = undefined;
    }
    cloneConvertedNotifier({ kind: 'deckClonesConverted', sceneIds: [engineFolderId], ...(kept ? { names: [kept] } : {}) });
    return false;
  }
  if (!result.ok) {
    console.warn(`[DeckLoad] ${context}: failed to delete cloned scene ${engineFolderId}: ${result.error}`);
    return false;
  }
  clonesMadeHere.delete(engineFolderId);
  deckSourceMutes.delete(engineFolderId);
  return true;
}

/** Test seam: forget every remembered clone. */
export function _resetDeckClonesForTests(): void {
  clonesMadeHere.clear();
  deckSourceMutes.clear();
  warnedDeckLoadWithoutClone = false;
}

/** `loadSceneToDeck` on a core project (the Load button's IPC; the deck_load_scene tool has its own core handler). */
async function coreLoadSceneToDeck(params: { deckId: DeckId; sceneId: string }, opts?: DeckLoadOptions): Promise<DeckLoadResult> {
  const { coreDeckSetActiveScene } = await import('./core-deck-play');
  const r = await coreDeckSetActiveScene({ deckId: params.deckId, contentId: params.sceneId });
  const result: DeckLoadResult = r.success
    ? { success: true, engineAssigned: true, selected: true, coreProject: true }
    : { success: false, error: r.error ?? 'The scene could not be selected', ...(r.code ? { code: r.code } : {}) };
  if (result.success && opts?.emitEvents !== false) {
    void runUserIntent('deck:scene-loaded', { deckId: params.deckId, sceneId: params.sceneId }, () => {
      DomainEventBus.getInstance().emit(
        makeDomainEvent('deck:scene-loaded', { deckId: params.deckId, sceneId: params.sceneId }, opts?.provenance ? { provenance: opts.provenance } : userEventOptions())
      );
    });
  }
  return result;
}

export async function loadSceneToDeck(
  params: { deckId: DeckId; sceneId: string },
  opts?: DeckLoadOptions,
): Promise<DeckLoadResult> {
    // D-674: Deck B (loop-b, the performance deck) is retired: a loop-b load is refused before any work (no render
    // lock wait, no project read, no engine call, no deck assignment), with deck:play's refusal (ipc-handlers/deck.ts).
    if (params.deckId === 'loop-b') {
      console.log(`[IPC] load-scene-to-deck refused for "${params.deckId}": ${DECK_B_RETIRED_MESSAGE}`);
      return { success: false, error: DECK_B_RETIRED_MESSAGE, code: DECK_B_RETIRED_CODE };
    }

    // Phase 4 — stop-the-world guard.
    {
      const { isTransitionRenderInProgress, getActiveRenderKind, describeActiveRender, yieldBackgroundRender } = await import(
        '../services/transition-render-lock'
      );
      await yieldBackgroundRender(); // S-115: background work steps aside for the user
      if (isTransitionRenderInProgress()) {
        return { success: false, error: describeActiveRender(getActiveRenderKind()) };
      }
    }

    // S-642 (D-499): a core project loads from its document on the core's deck wire: deck A selects the scene.
    // Nothing below (the music DB, the C++ scene folders) runs there.
    if (isCoreProjectOpen()) return coreLoadSceneToDeck(params, opts);

    try {
      const project = projectBindingService.getCurrentProject();
      if (!project) {
        return { success: false, error: 'No project bound' };
      }

      const { logMetricsEvent } = await import('../services/metrics-logger');
      logMetricsEvent('sceneToDeck:start', { deckId: params.deckId, sceneId: params.sceneId });

      // Force-sync engine globalBPM to project.tempo before loading.
      // The DB and engine can diverge if project.tempo was set by a path
      // that bypasses handleTempoChange (e.g. project load, contract apply,
      // CLI scene generation). When that happens loop-a plays at the stale
      // engine BPM. Syncing here makes the deck-load idempotent w.r.t. the
      // source of truth.
      const projectBpm = project.tempo ?? 120;
      try {
        const { getSharedEngine } = await import('../../audio-engine/engine-client');
        const syncEngine = await getSharedEngine();
        const syncResult = await syncEngine.deckSetGlobalBPM(projectBpm);
        if (!syncResult.ok) {
          console.warn(
            `[IPC] load-scene-to-deck: deckSetGlobalBPM(${projectBpm}) failed: ${syncResult.error}`
          );
        } else {
          console.log(
            `[IPC] load-scene-to-deck: synced engine globalBPM to project.tempo=${projectBpm}`
          );
        }
      } catch (err) {
        console.warn('[IPC] load-scene-to-deck: BPM sync threw (non-fatal):', err);
      }

      // ========================================================================
      // loop-a: clone-based architecture (Deck B's render + SimpleLoopPlayer
      // load went with D-674)
      // ========================================================================
      console.log(`[IPC] Loading scene ${params.sceneId} to deck ${params.deckId} (via cloning)`);

      // 1. The deck's assignment was the retired music DB's (D-672): thrown inside the try, so the caught envelope is
      // unchanged. A core project loads from its document above (coreLoadSceneToDeck).
      throw new LegacyDatabaseRetiredError(`load-scene-to-deck: ${params.deckId} <- ${params.sceneId} (${project.id})`);
    } catch (error) {
      console.error('[IPC] Failed to load scene to deck:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
}

// ── end of deck-load flows ──
