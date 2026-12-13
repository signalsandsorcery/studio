/**
 * Unit coverage for the SDK's useSoundHistory hook (powers the drawer "History"
 * tab: restore, favorites, and persistence via onChange). sas-app consumes the
 * built SDK via the @signalsandsorcery/plugin-sdk file: dep, so this exercises
 * the shipped dist exactly as the drum/instrument/synth panels do.
 */
import { renderHook, act } from '@testing-library/react';
import { useSoundHistory } from '@signalsandsorcery/plugin-sdk';

describe('useSoundHistory', () => {
  it('records sounds, steps back with undo, and restores any entry by index', async () => {
    const applySound = jest.fn(async (_trackId: string, _descriptor: unknown) => {});
    const { result } = renderHook(() => useSoundHistory(applySound));

    // Empty history → nothing to undo, undo is a no-op.
    expect(result.current.canUndo('t1')).toBe(false);
    await act(async () => {
      expect(await result.current.undo('t1')).toBe(false);
    });

    // Record three sounds; cursor tracks the newest.
    act(() => { result.current.record('t1', 'A', 'A'); });
    act(() => { result.current.record('t1', 'B', 'B'); });
    act(() => { result.current.record('t1', 'C', 'C'); });
    expect(result.current.list('t1').entries.map((e) => e.label)).toEqual(['A', 'B', 'C']);
    expect(result.current.list('t1').cursor).toBe(2);
    expect(result.current.canUndo('t1')).toBe(true);

    // Undo → re-applies B (the previous sound).
    await act(async () => { await result.current.undo('t1'); });
    expect(applySound).toHaveBeenLastCalledWith('t1', 'B');
    expect(result.current.list('t1').cursor).toBe(1);

    // Undo again → re-applies A (the original); now nothing left to undo.
    await act(async () => { await result.current.undo('t1'); });
    expect(applySound).toHaveBeenLastCalledWith('t1', 'A');
    expect(result.current.canUndo('t1')).toBe(false);
    await act(async () => {
      expect(await result.current.undo('t1')).toBe(false);
    });

    // restoreTo jumps to any entry (the History tab path).
    await act(async () => { await result.current.restoreTo('t1', 2); });
    expect(applySound).toHaveBeenLastCalledWith('t1', 'C');
    expect(result.current.list('t1').cursor).toBe(2);
  });

  it('skips a re-applied identical sound, isolates tracks, and reset() clears all', () => {
    const applySound = jest.fn(async () => {});
    const { result } = renderHook(() => useSoundHistory(applySound));

    act(() => { result.current.record('t1', 'A', 'A'); });
    act(() => { result.current.record('t1', 'A', 'A again'); }); // same descriptor → ignored
    expect(result.current.list('t1').entries).toHaveLength(1);

    // Separate track keeps its own history.
    act(() => { result.current.record('t2', 'X', 'X'); });
    expect(result.current.list('t2').entries.map((e) => e.label)).toEqual(['X']);
    expect(result.current.list('t1').entries).toHaveLength(1);

    act(() => { result.current.reset(); });
    expect(result.current.list('t1').entries).toHaveLength(0);
    expect(result.current.list('t2').entries).toHaveLength(0);
  });

  it('restore() seeds without notifying; mutations notify onChange (persistence)', async () => {
    const applySound = jest.fn(async () => {});
    const onChange = jest.fn();
    const { result } = renderHook(() => useSoundHistory(applySound, { onChange }));

    // restore() seeds full state from persistence and must NOT fire onChange.
    act(() => {
      result.current.restore('t1', {
        entries: [{ label: 'A', descriptor: 'A' }, { label: 'B', descriptor: 'B' }],
        cursor: 1,
      });
    });
    expect(result.current.list('t1').entries.map((e) => e.label)).toEqual(['A', 'B']);
    expect(result.current.list('t1').cursor).toBe(1);
    expect(onChange).not.toHaveBeenCalled();

    // record notifies with the new state (this is what panels persist).
    act(() => { result.current.record('t1', 'C', 'C'); });
    expect(onChange).toHaveBeenCalledWith('t1', expect.objectContaining({ cursor: 2 }));

    // restoreTo + toggleFavorite also notify.
    onChange.mockClear();
    await act(async () => { await result.current.restoreTo('t1', 0); });
    expect(onChange).toHaveBeenCalledTimes(1);
    act(() => { result.current.toggleFavorite('t1', 0); });
    expect(result.current.list('t1').entries[0].favorite).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('cap evicts the oldest NON-favorited entry; favorites are kept', () => {
    const applySound = jest.fn(async () => {});
    const { result } = renderHook(() => useSoundHistory(applySound, { max: 3 }));

    act(() => { result.current.record('t1', 'A', 'A'); });
    act(() => { result.current.toggleFavorite('t1', 0); }); // star A (the oldest)
    act(() => { result.current.record('t1', 'B', 'B'); });
    act(() => { result.current.record('t1', 'C', 'C'); });
    act(() => { result.current.record('t1', 'D', 'D'); }); // over cap → evict oldest NON-fav (B, not A)

    const labels = result.current.list('t1').entries.map((e) => e.label);
    expect(labels).toEqual(['A', 'C', 'D']); // favorite A survived; oldest non-fav B evicted
  });
});
