/** What a person reads when the app cannot start; the technical reason is in the log. */
export function startupFailureWords(engine: boolean, logsFolder: string): string {
  const why = engine
    ? 'Signals & Sorcery cannot start, because its audio engine did not start. ' +
      'A virus scanner may have stopped it: check there, or restart the computer, then open Signals & Sorcery again.'
    : 'Signals & Sorcery cannot start. Restart the computer, then open it again.';
  return `${why}\n\nIf that does not help, install it again. Your projects stay where they are.\n\nWhat went wrong is in the log: ${logsFolder}`;
}
