/**
 * When the Contract input takes the active scene's stored description.
 *
 * The input holds what the musician is typing, so a refresh of the project must not rewrite it. It is rewritten
 * only when what it stands for changes:
 *
 * - another scene is shown;
 * - the scene's Core contract view changes (Desktop: its session, ref, status or prompt);
 * - the scene has no Core contract view (Web) and its stored description changes, for example because it was saved
 *   through the page API. Typing changes nothing that is stored, so it survives; storing the text already in the
 *   input rewrites the input with the same text.
 */
export interface ContractInputSeen {
  /** The scene the input was last filled for. */
  sceneId: string | null;
  /** The Core contract view the input was last filled for; null when the scene had none. */
  view: string | null;
  /** The scene's stored description when the rule last ran. */
  stored: string;
}

export const CONTRACT_INPUT_UNSEEN: ContractInputSeen = { sceneId: null, view: null, stored: '' };

export function contractInputRestore(
  seen: ContractInputSeen,
  sceneId: string | null,
  view: string | null,
  stored: string,
): { restore: boolean; seen: ContractInputSeen } {
  const sceneChanged = sceneId !== seen.sceneId;
  const viewChanged = view !== null && view !== seen.view;
  const storedChanged = view === null && seen.view === null && stored !== seen.stored;
  if (sceneChanged || viewChanged || storedChanged) return { restore: true, seen: { sceneId, view, stored } };
  // Not filled again: keep what it was filled for, and remember the stored text so that only a later change counts.
  return { restore: false, seen: { ...seen, stored } };
}
