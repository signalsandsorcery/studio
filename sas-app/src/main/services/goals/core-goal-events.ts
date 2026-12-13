/**
 * S-652: the leaf the core session forwards its events through to the open project's goal-ledger fold
 * (core-goal-ledger.ts registers itself when it makes a fold), so the session never loads the fold's SQLite module.
 */

type Listener = (name: string, params: Record<string, unknown>) => void;

let listener: Listener | null = null;

/** core-goal-ledger.ts: the open fold's event handler (null when none is open). */
export function setCoreGoalsEventListener(next: Listener | null): void {
  listener = next;
}

/** core-project-session.ts: every core event (only `goalsAppended` is read). */
export function coreGoalsOnEvent(name: string, params: Record<string, unknown>): void {
  if (name === 'goalsAppended') listener?.(name, params);
}
