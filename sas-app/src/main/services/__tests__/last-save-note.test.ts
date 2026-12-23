import { noteQuitWithoutLastSave, takeLastSaveNote, type NoteStore } from '../last-save-note';

const memory = (): NoteStore & { kept: Map<string, unknown> } => {
  const kept = new Map<string, unknown>();
  return { kept, get: key => kept.get(key), set: (key, value) => { kept.set(key, value); }, delete: key => { kept.delete(key); } };
};

describe('the note about a quit without a last save', () => {
  it('is told once, by name, and leaves the settings', () => {
    const store = memory();
    expect(takeLastSaveNote(store)).toBeNull();
    noteQuitWithoutLastSave(store, 'Night Song', false);
    expect(takeLastSaveNote(store)?.message).toBe('"Night Song" closed without a last save. Your changes are kept, and are there when you open it.');
    expect(store.kept.size).toBe(0);
    expect(takeLastSaveNote(store)).toBeNull();
  });

  it('does not promise the changes when a write failed', () => {
    const store = memory();
    noteQuitWithoutLastSave(store, 'Night Song', true);
    expect(takeLastSaveNote(store)?.message).toBe('"Night Song" closed without a last save. Open it and check your last changes.');
  });

  it('drops a note it cannot read', () => {
    const store = memory();
    store.set('closedWithoutLastSave', 'broken');
    expect(takeLastSaveNote(store)).toBeNull();
    expect(store.kept.size).toBe(0);
  });
});
