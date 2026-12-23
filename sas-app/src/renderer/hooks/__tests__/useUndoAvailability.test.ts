/**
 * #683 row 83: the Undo and Redo buttons follow the history whichever door made the edit. On Desktop the state was
 * read again only after an undo or a redo, so after an edit the Undo button stayed grey.
 */
import { renderHook, act, waitFor } from '@testing-library/react';
import { useUndoAvailability } from '../useUndoAvailability';

type Listener = () => void;

function host(history = { depth: 0, redoDepth: 0 }) {
  const documentListeners = new Set<Listener>();
  const toolListeners = new Set<Listener>();
  const canUndo = jest.fn(async () => history.depth > 0);
  const canRedo = jest.fn(async () => history.redoDepth > 0);
  Object.assign(window, { electronAPI: {
    undo: { canUndo, canRedo },
    mutations: { onToolExecuted: (cb: Listener) => { toolListeners.add(cb); return () => toolListeners.delete(cb); } },
    events: { onDomainEvent: (type: string, cb: Listener) => {
      if (type !== 'core:document-changed') throw new Error(`unexpected subscription: ${type}`);
      documentListeners.add(cb);
      return () => documentListeners.delete(cb);
    } },
  } });
  return {
    history, canUndo, canRedo, documentListeners, toolListeners,
    documentChanged: () => documentListeners.forEach(cb => cb()),
    toolExecuted: () => toolListeners.forEach(cb => cb()),
  };
}

afterEach(() => { Reflect.deleteProperty(window, 'electronAPI'); });

describe('useUndoAvailability', () => {
  it('is grey in a new project', async () => {
    const h = host();
    const { result } = renderHook(() => useUndoAvailability());
    await waitFor(() => expect(h.canUndo).toHaveBeenCalledTimes(1));
    expect(result.current).toMatchObject({ canUndo: false, canRedo: false });
  });

  it('an edit made through any door (the document changed) lights Undo without an undo or a click', async () => {
    const h = host();
    const { result } = renderHook(() => useUndoAvailability());
    await waitFor(() => expect(h.canUndo).toHaveBeenCalledTimes(1));
    h.history.depth = 1;
    act(() => h.documentChanged());
    await waitFor(() => expect(result.current).toMatchObject({ canUndo: true, canRedo: false }));
  });

  it('an agent\u2019s tool (the older tool-executed signal) lights Undo too', async () => {
    const h = host();
    const { result } = renderHook(() => useUndoAvailability());
    await waitFor(() => expect(h.canUndo).toHaveBeenCalledTimes(1));
    h.history.depth = 1;
    act(() => h.toolExecuted());
    await waitFor(() => expect(result.current).toMatchObject({ canUndo: true, canRedo: false }));
  });

  it('asks only when something happened: no poll', async () => {
    jest.useFakeTimers();
    try {
      const h = host();
      renderHook(() => useUndoAvailability());
      await act(async () => { await Promise.resolve(); });
      jest.advanceTimersByTime(60_000);
      expect(h.canUndo).toHaveBeenCalledTimes(1);
      expect(h.canRedo).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['edit:undo-changed', 'projectSwitched'])('reads the history again on %s', async name => {
    const h = host({ depth: 1, redoDepth: 0 });
    const { result } = renderHook(() => useUndoAvailability());
    await waitFor(() => expect(result.current).toMatchObject({ canUndo: true, canRedo: false }));
    Object.assign(h.history, name === 'projectSwitched' ? { depth: 0, redoDepth: 0 } : { depth: 0, redoDepth: 1 });
    act(() => { window.dispatchEvent(new CustomEvent(name)); });
    await waitFor(() => expect(result.current).toMatchObject({ canUndo: false, canRedo: name !== 'projectSwitched' }));
  });

  it('shows the answer to the newest question when an older one comes back last', async () => {
    const h = host();
    const answers: Array<(v: boolean) => void> = [];
    h.canUndo.mockImplementation(() => new Promise<boolean>(resolve => { answers.push(resolve); }));
    const { result } = renderHook(() => useUndoAvailability());
    act(() => h.documentChanged());
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => { answers[1](true); await Promise.resolve(); });
    await waitFor(() => expect(result.current.canUndo).toBe(true));
    await act(async () => { answers[0](false); await Promise.resolve(); });
    expect(result.current.canUndo).toBe(true);
  });

  it('stops listening when the page goes away', async () => {
    const h = host();
    const { unmount } = renderHook(() => useUndoAvailability());
    await waitFor(() => expect(h.canUndo).toHaveBeenCalledTimes(1));
    expect(h.documentListeners.size).toBe(1);
    expect(h.toolListeners.size).toBe(1);
    unmount();
    expect(h.documentListeners.size).toBe(0);
    expect(h.toolListeners.size).toBe(0);
    window.dispatchEvent(new CustomEvent('edit:undo-changed'));
    window.dispatchEvent(new CustomEvent('projectSwitched'));
    expect(h.canUndo).toHaveBeenCalledTimes(1);
  });

  it('a grey Undo knows why when older steps were dropped; a lit one does not ask', async () => {
    const h = host({ depth: 1, redoDepth: 0 });
    const olderStepsGone = jest.fn(async () => 'The older steps are no longer kept.');
    Object.assign(window.electronAPI.undo, { olderStepsGone });
    const { result } = renderHook(() => useUndoAvailability());
    await waitFor(() => expect(result.current.canUndo).toBe(true));
    expect([result.current.olderGone, olderStepsGone.mock.calls.length]).toEqual([null, 0]);
    h.history.depth = 0;
    act(() => h.documentChanged());
    await waitFor(() => expect(result.current).toEqual({ canUndo: false, canRedo: false, olderGone: 'The older steps are no longer kept.' }));
  });
});
