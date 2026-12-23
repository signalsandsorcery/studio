/**
 * A song always has a scene selected. When Undo (or Redo) takes the selected scene away, the scene it was copied from
 * is selected, else the one before it; when the scene comes back and the musician has not gone elsewhere, it is
 * selected again. Which scene is selected is no part of the song: this makes no Undo step.
 */
import { activeCoreDocument } from './core-document-runtime';
import { coreScenes, type CoreDocument } from './core-document';

const copiedFrom = new Map<string, string>();
/** A selected scene that was taken away, and the one selected in its place. */
const replaced = new Map<string, string>();

export function noteSceneCopy(copyId: string, sourceId: string): void {
  copiedFrom.set(copyId, sourceId);
}

/** The scene to select now that `before` has become `after`; null: nothing to do. */
export function sceneToSelect(before: CoreDocument, after: CoreDocument): string | null {
  const ids = (doc: CoreDocument): string[] => coreScenes(doc.project).map((s) => s.scene.id);
  const was = ids(before), now = ids(after), selected = before.session.decks['loop-a'].activeSceneId;
  if (selected === null) return null;
  if (!now.includes(selected)) {
    const source = copiedFrom.get(selected);
    const neighbour = source !== undefined && now.includes(source) ? source
      : was.slice(0, Math.max(0, was.indexOf(selected))).reverse().find((id) => now.includes(id)) ?? now[0];
    if (neighbour === undefined) return null;
    replaced.set(selected, neighbour);
    return neighbour;
  }
  const back = now.find((id) => !was.includes(id) && replaced.get(id) === selected);
  if (back !== undefined) replaced.delete(back);
  return back ?? null;
}

/** After an Undo or a Redo that the held document shows; `before` is the document it started from. */
export async function keepSceneSelected(before: CoreDocument): Promise<void> {
  const after = activeCoreDocument()?.doc;
  if (!after || after.project.id !== before.project.id || after.openEpoch !== before.openEpoch) return;
  const sceneId = sceneToSelect(before, after);
  if (sceneId === null) return;
  try {
    const [{ coreHandlerExecute }, { DomainEventBus }] = await Promise.all([import('./core-scene-ipc'), import('./domain-event-bus')]);
    const r = await coreHandlerExecute('scene_activate', { sceneId, byPage: true });
    if (!r.success) console.warn(`[Undo] scene ${sceneId} could not be selected: ${r.message}`);
    for (const event of r.events ?? []) DomainEventBus.getInstance().emit(event);
  } catch (err: unknown) {
    // The step itself is done: a scene is one press away.
    console.warn(`[Undo] scene ${sceneId} could not be selected: ${err instanceof Error ? err.message : String(err)}`);
  }
}
