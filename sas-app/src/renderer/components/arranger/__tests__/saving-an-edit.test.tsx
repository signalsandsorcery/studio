/** An edit that waits long for a busy disk: the page says it is being saved, until the last one is answered. */
import { act, renderHook } from '@testing-library/react';
import { SAVING_AFTER_MS, useArrangementEditor } from '../useArrangementEditor';

const answers: Array<(reply: unknown) => void> = [];
const later = jest.fn(() => new Promise((answer) => { answers.push(answer); }));
const made = { ok: true, data: { ok: true, doc: null, dropped: [], undo: { canUndo: true, canRedo: false, undoLabel: null, redoLabel: null } } };

beforeEach(() => {
  jest.useFakeTimers();
  answers.length = 0;
  const view = { projectId: 'core:/song', arrangements: [], selectedId: 'arr', doc: null, catalog: { scenes: [], tracks: [] }, undo: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null }, stems: {}, stemCounts: { total: 0, stale: 0, rendering: 0, upToDate: true, busy: false }, newLayers: [], buildProgress: null, arrangeMode: true, built: true, owner: null, playing: false, positionSeconds: 0, bpm: 120, loopInstanceId: null };
  (window as unknown as { electronAPI: unknown }).electronAPI = { arrangement: {
    getView: () => Promise.resolve({ ok: true, data: view }), setLevelStreaming: () => Promise.resolve({ ok: true, data: true }), on: () => () => undefined,
    applyOps: later, undo: later, redo: later,
  } };
});
afterEach(() => jest.useRealTimers());

const after = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

it('says so after two seconds, and stops when every edit is answered', async () => {
  const { result, unmount } = renderHook(() => useArrangementEditor('core:/song'));
  await after(10);
  act(() => { void result.current.applyOps([], 'Move'); });
  await after(SAVING_AFTER_MS - 100);
  expect(result.current.saving).toBe(false);
  act(() => { void result.current.undo(); });
  await after(200);
  expect(result.current.saving).toBe(true);
  await act(async () => answers[0]!(made));
  expect(result.current.saving).toBe(true);
  await act(async () => answers[1]!({ ok: false, error: 'busy', userMessage: 'Not made.' }));
  expect(result.current.saving).toBe(false);
  expect(result.current.error).toBe('Not made.');

  act(() => { void result.current.redo(); });
  await after(300);
  await act(async () => answers[2]!(made));
  await after(SAVING_AFTER_MS);
  expect(result.current.saving).toBe(false);
  unmount();
});
