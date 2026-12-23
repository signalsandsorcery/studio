/**
 * Round-trip persistence coverage for the sound-history feature.
 *
 * The drum/synth/instrument panels persist each track's history to project
 * scene-data via the hook's `onChange` callback (key `track:<dbId>:soundHistory`)
 * and re-seed it with `restore()` on the next project open (after a `reset()`).
 * The sibling sdk-sound-history.test.tsx covers the hook's in-memory state
 * machine; this exercises the full save → reopen → restore loop against a fake
 * scene-data store that mirrors host.setSceneData / getAllSceneData (JSON in,
 * JSON out), so a regression in the persist/restore CONTRACT (key/shape drift,
 * or restore() dropping favorites/cursor) is caught at the source level.
 *
 * NOTE: this cannot catch a STALE PLUGIN DIST — source tests run against src/.
 * That failure mode (the original bug) is guarded by scripts/verify-plugin-dists.ts.
 */
import { renderHook, act } from '@testing-library/react';
import { useSoundHistory, type TrackSoundHistory } from '@signalsandsorcery/plugin-sdk';

// Stand-in for the project's scene-data KV. JSON-clones like SQLite does, so the
// round-trip matches production (host.setSceneData JSON-encodes the value).
function makeSceneDataStore() {
  const store: Record<string, unknown> = {};
  const keyFor = (dbId: string): string => `track:${dbId}:soundHistory`;
  return {
    // persistSoundHistory equivalent (DrumGeneratorPanel.tsx:135-143, etc.).
    persist: (dbId: string, state: TrackSoundHistory): void => {
      store[keyFor(dbId)] = JSON.parse(JSON.stringify(state));
    },
    // getAllSceneData[key] equivalent used by the panels' restore-on-load.
    read: (dbId: string): TrackSoundHistory | undefined =>
      store[keyFor(dbId)] as TrackSoundHistory | undefined,
  };
}

describe('useSoundHistory — scene-data persistence round-trip', () => {
  it('a sound starred while an earlier one is loaded again keeps its star', async () => {
    const scene = makeSceneDataStore();
    let loaded = (): void => undefined;
    const slow = (): Promise<void> => new Promise((done) => { loaded = done; });
    const { result } = renderHook(() => useSoundHistory(slow, { onChange: scene.persist }));
    act(() => { result.current.record('t1', { state: 'A' }, 'Acid Bass'); });
    act(() => { result.current.record('t1', { state: 'B' }, 'Sub Bass'); });
    let undone: Promise<boolean> = Promise.resolve(false);
    act(() => { undone = result.current.undo('t1'); });
    act(() => { result.current.toggleFavorite('t1', 1); });
    await act(async () => { loaded(); await undone; });
    expect(scene.read('t1')).toMatchObject({ entries: [{ label: 'Acid Bass' }, { label: 'Sub Bass', favorite: true }], cursor: 0 });
  });

  it('history recorded in one session is restored verbatim after reopen', () => {
    const scene = makeSceneDataStore();
    const applySound = jest.fn(async () => {});

    // --- Session 1: user shuffles three sounds and stars the first. ---
    const s1 = renderHook(() => useSoundHistory(applySound, { onChange: scene.persist }));
    act(() => { s1.result.current.record('t1', { state: 'A' }, 'Acid Bass'); });
    act(() => { s1.result.current.record('t1', { state: 'B' }, 'Sub Bass'); });
    act(() => { s1.result.current.record('t1', { state: 'C' }, 'Reese'); });
    act(() => { s1.result.current.toggleFavorite('t1', 0); }); // ⭐ Acid Bass

    // Each mutation persisted via onChange → scene-data holds the latest state.
    const persisted = scene.read('t1');
    expect(persisted).toBeDefined();
    expect(persisted!.entries.map((e) => e.label)).toEqual(['Acid Bass', 'Sub Bass', 'Reese']);
    expect(persisted!.cursor).toBe(2);
    expect(persisted!.entries[0].favorite).toBe(true);

    // --- Session 2: project reopened → fresh hook re-seeds from scene-data. ---
    s1.unmount();
    const onChange2 = jest.fn();
    const s2 = renderHook(() => useSoundHistory(applySound, { onChange: onChange2 }));
    expect(s2.result.current.list('t1').entries).toHaveLength(0); // empty before restore

    act(() => { s2.result.current.restore('t1', scene.read('t1')); });

    const restored = s2.result.current.list('t1');
    expect(restored.entries.map((e) => e.label)).toEqual(['Acid Bass', 'Sub Bass', 'Reese']);
    expect(restored.cursor).toBe(2);
    expect(restored.entries[0].favorite).toBe(true);
    // Re-seeding must stay silent (panels reset()+restore on load and must not
    // re-persist a no-op), or every reopen would rewrite scene-data.
    expect(onChange2).not.toHaveBeenCalled();
  });

  it('a track with no persisted history restores to empty without crashing', () => {
    const scene = makeSceneDataStore();
    const applySound = jest.fn(async () => {});
    const { result } = renderHook(() => useSoundHistory(applySound, { onChange: scene.persist }));
    // Panels guard with `if (persisted && typeof persisted === 'object')`, but
    // restore() itself tolerates a missing blob defensively.
    act(() => { result.current.restore('t1', scene.read('t1') ?? null); });
    expect(result.current.list('t1').entries).toHaveLength(0);
  });
});
