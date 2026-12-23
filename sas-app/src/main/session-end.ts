/**
 * The computer shuts down, restarts or signs the user out while a song is open. Windows then never sends Electron's
 * `before-quit`, so the save that Quit makes would not happen. Here it is made at the first word of it: Windows' question
 * to every window (`query-session-end`), its announcement (`session-end`), and `shutdown` on macOS and Linux.
 *
 * Nothing is asked and nothing is held up: the system goes on whether the save is done or not. What did not make it is
 * in the project's log and comes back at the next open; a take that is still running is kept the same way. The song
 * is saved, not closed, because another program may still call the shutdown off.
 */

/** Windows gives a program 5 seconds before it may end it. Until this has passed, a quit is the system's. */
export const SESSION_END_MS = 30_000;

interface Source {
  on(event: string, listener: () => void): unknown;
}

export interface SessionEnd {
  /** The system is ending the session: a quit that comes now must not ask anything. */
  ending(): boolean;
  watch(source: Source, ...events: string[]): void;
}

export function sessionEnd(save: () => Promise<unknown>, warn: (message: string, error: unknown) => void, now: () => number = () => performance.now()): SessionEnd {
  let since: number | undefined;
  let saving = false;
  const begin = (): void => {
    since = now();
    if (saving) return; // the question and the announcement come right after each other
    saving = true;
    void Promise.resolve()
      .then(save)
      .catch((error: unknown) => warn('[Main] The save at the end of the session failed (the project keeps its log):', error))
      .finally(() => { saving = false; });
  };
  return {
    ending: () => since !== undefined && now() - since < SESSION_END_MS,
    watch: (source, ...events) => { for (const event of events) source.on(event, begin); },
  };
}
