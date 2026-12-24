/**
 * Notes an edit that is stored a moment later, so that a page that is gone before then does not take it along. Only Web's
 * page can vanish: elsewhere this does nothing. `path` and `args` are the call that will store it. The result takes the
 * note back.
 */
export function noteEdit(path: string, args: unknown[]): () => void {
  const { noteEdit: note } = (window as unknown as { electronAPI?: { noteEdit?: (path: string, args: unknown[]) => () => void } }).electronAPI ?? {};
  return note?.(path, args) ?? (() => {});
}
