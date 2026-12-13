/**
 * The lanes' waveforms follow a stem render (Steve: "the arrangement is playing back, but I don't see rendered
 * waveforms"). The lanes re-ask `getPeaks` when the view's `stems` change. A Play on the core renders the missing
 * stems, the main pushes `arrangement:stems-status`, and the engine's playing event follows: both can land before
 * the next render. Each push changes the view as it stands then, so the stems change survives the playing event and
 * the lanes ask again.
 */
import { act, renderHook } from '@testing-library/react';
import { asArrangementId, asSceneId, asTrackId, seedDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';

import type { ArrangementPeaksReply, ArrangementStemsStatusEvent, ArrangementViewState } from '../../../../shared/types/arrangement-editor.types';
import { useArrangementEditor } from '../useArrangementEditor';
import { PEAKS_REFRESH_MS, useLanePeaks } from '../useLanePeaks';

const catalog: SceneCatalog = {
  scenes: [{ id: asSceneId('verse'), name: 'Verse', loopBars: 4, meter: '4/4' }],
  tracks: [{ id: asTrackId('kick'), homeSceneId: asSceneId('verse'), panelId: 'drum', name: 'Kick' }],
};

function view(): ArrangementViewState {
  let n = 0;
  return {
    projectId: 'core:/song',
    arrangements: [{ id: 'arr', name: 'A', instanceCount: 1, updatedAt: '' }],
    selectedId: 'arr',
    doc: seedDoc(catalog, null, { arrangementId: asArrangementId('arr'), projectId: 'core:/song', name: 'A', newId: () => `s${++n}` }),
    catalog,
    undo: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null },
    stems: { kick: 'missing' },
    stemCounts: { total: 1, stale: 1, rendering: 0, upToDate: false, busy: false },
    newLayers: [],
    buildProgress: null,
    arrangeMode: true,
    built: true,
    owner: null,
    playing: false,
    positionSeconds: 0,
    bpm: 120,
    loopInstanceId: null,
  };
}

const levels = [{ samplesPerPeak: 64, min: new Float32Array(2), max: new Float32Array(2) }];
let handlers: Map<string, (e: unknown) => void>;
let peaksReply: ArrangementPeaksReply;
let getPeaks: jest.Mock;
let unmounts: Array<() => void>;

beforeEach(() => {
  jest.useFakeTimers();
  handlers = new Map();
  unmounts = [];
  peaksReply = { tracks: {} };
  getPeaks = jest.fn(() => Promise.resolve({ ok: true, data: peaksReply }));
  const ok = <T,>(data: T): Promise<{ ok: true; data: T }> => Promise.resolve({ ok: true, data });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    arrangement: {
      getView: jest.fn(() => ok(view())),
      getPeaks,
      setLevelStreaming: jest.fn(() => ok(true)),
      on: jest.fn((channel: string, cb: (e: unknown) => void) => {
        handlers.set(channel, cb);
        return (): void => void handlers.delete(channel);
      }),
    },
  };
});
afterEach(() => {
  act(() => {
    for (const u of unmounts) u();
  });
  jest.useRealTimers();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const settle = async (): Promise<void> => {
  for (let round = 0; round < 2; round++) {
    await act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
      jest.advanceTimersByTime(PEAKS_REFRESH_MS + 1);
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
  }
};

function useBoth(): { view: ArrangementViewState | null; peaks: unknown } {
  const editor = useArrangementEditor('core:/song');
  const peaks = useLanePeaks('core:/song', editor.view?.doc ?? null, editor.view?.stems);
  return { view: editor.view, peaks };
}

it('a stems-status push then the playing event before a render: the stems change stays and the lanes re-ask', async () => {
  const { result, unmount } = renderHook(() => useBoth());
  unmounts.push(unmount);
  await settle();
  expect(result.current.view?.stems).toEqual({ kick: 'missing' });
  expect(getPeaks).toHaveBeenCalledTimes(1);
  expect(result.current.peaks).toBeNull();

  peaksReply = { tracks: { kick: { key: 'k1', loopFrames: 128, sampleRate: 48000, levels } } };
  const pushed: ArrangementStemsStatusEvent = {
    projectId: 'core:/song',
    layers: [{ trackId: 'kick', sceneId: 'verse', name: 'Kick', state: 'fresh' }],
    staleCount: 0,
    renderingCount: 0,
    upToDate: true,
    rendering: false,
  };
  act(() => {
    handlers.get('arrangement:stems-status')?.(pushed);
    handlers.get('engine:arrangementStateChanged')?.({ property: 'playing', value: true });
  });
  expect(result.current.view).toMatchObject({ stems: { kick: 'fresh' }, playing: true });
  expect(result.current.view?.stemCounts).toMatchObject({ stale: 0, upToDate: true });
  await settle();
  expect(getPeaks).toHaveBeenCalledTimes(2);
  expect(result.current.peaks).toMatchObject({ kick: { loopFrames: 128 } });
});

it('a stems-status push for another project changes nothing', async () => {
  const { result, unmount } = renderHook(() => useBoth());
  unmounts.push(unmount);
  await settle();
  act(() => {
    handlers.get('arrangement:stems-status')?.({ projectId: 'core:/other', layers: [{ trackId: 'kick', sceneId: 'verse', name: 'Kick', state: 'fresh' }], staleCount: 0, renderingCount: 0, upToDate: true, rendering: false });
  });
  expect(result.current.view?.stems).toEqual({ kick: 'missing' });
  await settle();
  expect(getPeaks).toHaveBeenCalledTimes(1);
});
