/**
 * S-729: the scene card's level fader on a core project (IPC `scene:getLevels` / `scene:setLevel`).
 *
 * Before: `scene:setLevel` is a mutating channel (tool-coverage-ledger.ts) that was not in project-write-gate.ts
 * `CORE_AWARE_IPC_CHANNELS`, so on a core project the gate refused every drag tick with `unsupported_in_core_project`
 * before its handler ran (S-704's core route of `scene_set_level` was never reached from the card), and the card
 * re-read `scene:getLevels`, which answered the music DB's levels (none for a core song): the fader snapped back.
 *
 * Now, on a core project only (the legacy path in ipc-handlers/scene.ts is unchanged):
 *   - a drag tick joins the scene's lane in core-fader-coalescer.ts, exactly as the panel faders' ticks do
 *     (ipc-plugin-host.ts `coalescedFaderTick`): only the latest value per ~30 ms is sent, the final value always
 *     lands, every caller gets the answer of the send that carried its value or a later one;
 *   - each send is ONE `scene_set_level` through the registry (the API door's tool, its core handler: one
 *     `mix.setLevel {strip: <scene uuid>, levelDb}`), with the drag's D26 gesture token `ui:scene:<sceneId>:<drag>`,
 *     so one drag is one undo step;
 *   - a programmatic set of the scene's level (the agent / API doors `scene_set_level`, `arrangement_set_scene_gain`)
 *     ends the card's drag (r3 R4 of S-497): the card's next tick starts a new gesture;
 *   - `scene:getLevels` answers the core document's scene levels (never the music DB).
 */
import { pageUndoStep } from './core-write-context';
import { AsyncLocalStorage } from 'async_hooks';
import type { SceneGain } from '@signalsandsorcery/arranger-contract';

import { coalesceFaderTick, endFaderDrag } from './core-fader-coalescer';
import { coreGroupToken } from './core-intents';
import { getCurrentExecuteContext } from './execute-context';
import { getCurrentCoreProject } from './core-project-state';
import { activeCoreDocument } from './core-document-runtime';
import { coreScenes } from './core-document';
import type { Provenance } from '../../shared/types/domain-events';

/** The tick's registry options (user-intent.ts `userExecuteOptions()`). */
type ExecuteOptions = { provenance?: Provenance };

/** The scene card's reply shape (preload `scene.setLevel`). */
export interface SceneCardLevelReply {
  success: boolean;
  levelDb?: number;
  error?: string;
}

/** The scene card's read (preload `scene.getLevels`). */
export interface SceneCardLevelsReply {
  success: boolean;
  supported?: 'yes';
  levels?: Record<string, number>;
  legacy?: Record<string, number>;
  gains?: Record<string, SceneGain>;
  error?: string;
}

/** The coalescer's fader key of a scene's level (one per scene; the card is the only ticking caller). */
export function sceneLevelFaderKey(sceneId: string): string {
  return `scene-level\u0000${sceneId}`;
}

/** A scene level drag's D26 gesture token: `ui:scene:<sceneId>:<drag>`, one per drag. */
export function sceneLevelGestureGroup(sceneId: string, drag: number): string | undefined {
  return coreGroupToken(`ui:scene:${sceneId}:${drag.toString(36)}`) ?? undefined;
}

/** The scene whose card send is running in this async context (its own handler call must not end its drag). */
const cardSend = new AsyncLocalStorage<string>();

/**
 * R4: called by the core scene level handlers on every write. A write that is not the card's own coalesced send (an
 * agent, the API, the arrangement pane) ends the card's drag on that scene: the next tick is a new gesture.
 */
export function endSceneCardDragUnlessCard(sceneId: string): void {
  if (cardSend.getStore() === sceneId) return;
  endFaderDrag(sceneLevelFaderKey(sceneId));
}

/**
 * `scene:setLevel` on a core project: one fader tick, coalesced; resolves with the answer of the send that carried it.
 * `executeOptions` are the tick's user-intent options (`userExecuteOptions()`, taken inside the IPC handler's wrapper);
 * a send runs with its latest tick's.
 */
export async function coreSceneCardSetLevel(sceneId: string, levelDb: number, executeOptions: ExecuteOptions, undoStep?: unknown): Promise<SceneCardLevelReply> {
  const named = pageUndoStep(undoStep);
  const startedOn = getCurrentCoreProject()?.id ?? 'legacy';
  // R1: the caller context names the lane (an agent's ui.* command vs the person at the card).
  const context = getCurrentExecuteContext()?.intentId ?? 'card';
  const send = async (latest: unknown[], drag: number, step?: string): Promise<SceneCardLevelReply> => {
    const [id, db, opts] = latest as [string, number, ExecuteOptions];
    // S1: a tick of the project that was open when it arrived never lands in another one.
    if ((getCurrentCoreProject()?.id ?? 'legacy') !== startedOn) {
      return { success: false, error: 'The project changed before the scene level was sent; nothing was written' };
    }
    const { ToolRegistry } = await import('./tool-registry');
    const gesture = step ?? sceneLevelGestureGroup(id, drag);
    const result = await cardSend.run(id, () =>
      ToolRegistry.getInstance().execute('scene_set_level', { scene: id, levelDb: db }, {
        ...opts,
        ...(gesture !== undefined ? { coreGroup: gesture } : {}),
      })
    );
    if (!result.success) return { success: false, error: result.error ?? result.message };
    const changes = (result.changes ?? {}) as { levelDb?: number };
    return { success: true, levelDb: changes.levelDb ?? db };
  };
  return (await coalesceFaderTick(sceneLevelFaderKey(sceneId), context, [sceneId, levelDb, executeOptions], send, named)) as SceneCardLevelReply;
}

/** `scene:getLevels` on a core project: every scene's level from the document (D-167: one level; no legacy part). */
export function coreSceneCardLevels(): SceneCardLevelsReply {
  const active = activeCoreDocument();
  if (!active) return { success: false, error: 'The project document is not loaded yet.' };
  const levels: Record<string, number> = {};
  const gains: Record<string, SceneGain> = {};
  for (const { scene } of coreScenes(active.doc.project)) {
    if (scene.levelDb === 0) continue;
    levels[scene.id] = scene.levelDb;
    gains[scene.id] = { gainDb: scene.levelDb, source: 'manual' };
  }
  return { success: true, supported: 'yes', levels, legacy: {}, gains };
}
