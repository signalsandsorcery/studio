/**
 * The layers of an arrangement that this computer cannot play although their file is right. An engine says why beside
 * each layer it has no sound for (`cause`); for these a new render gives the same file again, so nobody renders them,
 * and the musician reads what helps. An engine that names no cause, or one the app does not know, is read as before.
 *
 * A layer that is too long to be held in memory is still in an export: that reads it from the disk piece by piece.
 */
const HELP = {
  tooLong: [(one: boolean): string => `${one ? 'it is' : 'they are'} too long to be played in the arrangement on this computer`, 'Make the scene shorter, and place it more often if it should last'],
  noRoom: [(one: boolean): string => `${one ? 'it does' : 'they do'} not fit into this computer's memory beside the song's other long layers`, 'Make one of the long scenes shorter'],
  unreadable: [(one: boolean): string => `this computer could not read ${one ? 'its file' : 'their files'}, or had no memory for ${one ? 'it' : 'them'}`, 'Close other programs, then open the project again'],
} as const;
export type NotPlayedCause = keyof typeof HELP;
const EXPORTED: readonly NotPlayedCause[] = ['tooLong', 'noRoom'];

/** The cause if it is one of these, else undefined. */
export function notPlayedCause(cause: unknown): NotPlayedCause | undefined {
  return (Object.keys(HELP) as NotPlayedCause[]).find((one) => one === cause);
}

/** What the musician reads about these layers (null: there are none): that they are silent, or that there is no export. */
export function notPlayedWords(layers: ReadonlyArray<{ name: string; cause: NotPlayedCause }>, instead: 'silent' | 'export' = 'silent'): string | null {
  const said: string[] = [];
  for (const cause of Object.keys(HELP) as NotPlayedCause[]) {
    const names = [...new Set(layers.filter((l) => l.cause === cause).map((l) => `"${l.name}"`))];
    if (names.length === 0 || (instead === 'export' && EXPORTED.includes(cause))) continue;
    const one = names.length === 1;
    const more = names.length > 5 ? ` and ${names.length - 5} more` : '';
    const what = instead === 'export' ? 'cannot be exported' : one ? 'is silent' : 'are silent';
    said.push(`${names.slice(0, 5).join(', ')}${more} ${what}: ${HELP[cause][0](one)}. ${HELP[cause][1]}.`);
  }
  return said.length > 0 ? said.join(' ') : null;
}
