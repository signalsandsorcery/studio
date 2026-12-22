/**
 * What an Undo or Redo step is called when it is answered: in the Undo button's toast, in the undo tools' answers.
 *
 * The engine answers a step with the sequence numbers it moved and nothing about what they were, so a step of
 * several writes reads "<n> changes" and a single one "change <seq>". A writer that knows what its write means to
 * the musician names it here when the engine acknowledges it, and the step that holds that write is called by the
 * name. Names live as long as this process and are kept per open of a project (the open epoch the document store
 * holds, read the same way when naming and when labelling), so a number from another project never borrows one; a
 * step made before a restart reads as it did before.
 */
import type { CoreStepReply } from './core-intents';
import { peekCoreDocumentStore } from './core-document-runtime';

/** The name of the step that stores a scene's description, the same words on every host. */
export const DESCRIBE_SCENE_STEP = 'Describe scene';

const KEPT = 512;
const names = new Map<string, string>();
const keyOf = (seq: number): string => `${peekCoreDocumentStore()?.basePoint()?.openEpoch ?? ''}#${seq}`;

/** Name the step that holds the write the engine acknowledged as `seq`. */
export function nameCoreStep(seq: number, name: string): void {
  names.delete(keyOf(seq));
  names.set(keyOf(seq), name);
  while (names.size > KEPT) {
    const oldest = names.keys().next();
    if (oldest.done) break;
    names.delete(oldest.value);
  }
}

/** The label of an answered step: its name when one of its writes was named (the newest wins), else the count. */
export function coreStepLabel(step: Pick<CoreStepReply, 'steps' | 'target'>): string {
  for (const seq of [...step.steps].sort((a, b) => b - a)) {
    const name = names.get(keyOf(seq));
    if (name !== undefined) return name;
  }
  return step.steps.length > 1 ? `${step.steps.length} changes` : `change ${step.target}`;
}

/** Tests only. */
export function forgetCoreStepNames(): void {
  names.clear();
}
