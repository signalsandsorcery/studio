/**
 * The piano roll's edit buffer against the document.
 *
 * A track's `editNotes` is an in-memory copy of its notes, read when the Edit tab first opens and carried across
 * every reload of the tracks (`carryTrackViewState`). Until this module the copy was never read again, so notes
 * written by anyone else (an agent's tool, an undo, another window) left an open piano roll showing notes the track
 * no longer had, and the musician's next drag saved that old copy over the new notes.
 *
 * The rule: after every reload of the tracks, the buffer of each track whose piano roll was loaded is read again,
 * unless that buffer is AHEAD of the document (an edit of the musician's own whose save is still waiting or not yet
 * answered). `EditBufferClock` says which; `sameEditBuffer` lets an unchanged read leave the row as it is.
 *
 */
import type { PluginMidiNote } from '../types/plugin-sdk.types';

export class EditBufferClock {
  private readonly edits = new Map<string, number>();
  private readonly unsaved = new Map<string, number>();

  /** The musician edited the track's notes: the buffer is ahead of the document. Returns the edit's number. */
  edited(trackId: string): number {
    const edit = (this.edits.get(trackId) ?? 0) + 1;
    this.edits.set(trackId, edit);
    this.unsaved.set(trackId, edit);
    return edit;
  }

  /** The save of that edit was answered (stored or refused). A newer edit keeps the buffer ahead. */
  saved(trackId: string, edit: number): void {
    if (this.unsaved.get(trackId) === edit) this.unsaved.delete(trackId);
  }

  /** Whether the buffer holds an edit the document does not have yet. */
  ahead(trackId: string): boolean {
    return this.unsaved.has(trackId);
  }

  /** The number of the track's latest edit (0: none). A read that began at another number is out of date. */
  at(trackId: string): number {
    return this.edits.get(trackId) ?? 0;
  }
}

/** The tracks whose buffer is read again after a reload: loaded once, and not ahead of the document. */
export function editBuffersToRefresh(loaded: Iterable<string>, clock: EditBufferClock): string[] {
  return [...loaded].filter((trackId) => !clock.ahead(trackId));
}

/** Whether two note lists are the same notes in the same order. */
export function sameEditBuffer(a: readonly PluginMidiNote[], b: readonly PluginMidiNote[]): boolean {
  return a.length === b.length && a.every((note, i) => {
    const other = b[i]!;
    return note.pitch === other.pitch && note.startBeat === other.startBeat &&
      note.durationBeats === other.durationBeats && note.velocity === other.velocity && note.channel === other.channel;
  });
}
