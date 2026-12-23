/**
 * One action by the musician is one Undo (D-1013, #683 row 85).
 *
 * A page action that is several saves (a contract description: length, meter, tempo, key with chords and genre,
 * prompt, the scene's first name, the extraction audit) names its undo step: the page mints one token when the action
 * starts and passes it with every save of that action. Saves that carry the same token are one step of the history,
 * however long they take; a save without a token is its own step, as before.
 *
 * On Desktop the token is the Core's group of those writes (ADR 0006 D26). It starts with `plan:` because a plain
 * group joins only writes within 1.5 s, and with `plan:page-` so that it can never be an agent run's group
 * (`plan:<runId>`) or a single tool call's (`plan:call-<id>`): a page cannot put its edits into an agent's step.
 */
export const PAGE_UNDO_STEP_PREFIX = 'plan:page-';

/** The Core's group grammar is 1 to 64 bytes of `[A-Za-z0-9._:-]`. */
const PAGE_UNDO_STEP = /^plan:page-[A-Za-z0-9._-]{1,54}$/;

export function newPageUndoStep(): string {
  return `${PAGE_UNDO_STEP_PREFIX}${crypto.randomUUID()}`;
}

export function isPageUndoStep(value: unknown): value is string {
  return typeof value === 'string' && PAGE_UNDO_STEP.test(value);
}
