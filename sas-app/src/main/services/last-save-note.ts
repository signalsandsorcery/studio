/**
 * A project whose last save could not be done while Studio quit. Nothing is asked or shown while quitting; the note
 * waits in the app's own settings, and the next start tells it, once. The project file is not touched.
 */
const KEY = 'closedWithoutLastSave';

export interface NoteStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

/** `failed`: a write to the disk failed, or the engine did not confirm the save, so nothing is promised about the changes. */
export function noteQuitWithoutLastSave(store: NoteStore, projectName: string, failed: boolean): void {
  store.set(KEY, { projectName, failed });
}

/** The line for this start, or null. It leaves the settings here, so it is told once. */
export function takeLastSaveNote(store: NoteStore): { title: string; message: string } | null {
  const note = store.get(KEY);
  if (note === undefined) return null;
  store.delete(KEY);
  if (!note || typeof note !== 'object' || !('projectName' in note) || typeof note.projectName !== 'string') return null;
  const name = note.projectName ? `"${note.projectName}"` : 'Your project';
  const failed = 'failed' in note && note.failed === true;
  return {
    title: 'Closed without a last save',
    message: failed
      ? `${name} closed without a last save. Open it and check your last changes.`
      : `${name} closed without a last save. Your changes are kept, and are there when you open it.`,
  };
}
