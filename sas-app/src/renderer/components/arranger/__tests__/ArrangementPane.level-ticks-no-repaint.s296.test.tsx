/**
 * @jest-environment jsdom
 *
 * S-296 (O0, D-137): while the arrangement plays, its meters stream ~11×/s (90 ms throttle) and re-render
 * the pane. useArrangementEditor returns a NEW object every render, and ArrangementPane's `onOps` was keyed
 * on it — so every meter tick handed the timeline a new `onOps`, its `can` changed, and its layout effect
 * re-ran the FULL canvas paint (lanes, every waveform column, the ruler): the ~8 repaints/s S-283 profiled.
 * Now `onOps` is keyed on the editor's stable callback: level ticks update the meters and paint nothing.
 * A paint is counted by `getContext` (paintNow asks the lane and ruler canvases for one each).
 * S-331: since the meters became a store (`levelsStore`), a tick renders nothing at all — not even the meters.
 * Harness: ArrangementPane.remote-flash.test.tsx.
 */
const getContext = jest.fn(() => null);

import { asArrangementId, asSceneId, asTrackId, seedDoc, type ArrangementDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { act, render, screen } from '@testing-library/react';
import React from 'react';

import type { ArrangementViewState } from '../../../../shared/types/arrangement-editor.types';

const setDeckScene = jest.fn();
jest.mock('../../../contexts/DeckContext', () => ({
  useDeck: (): { setDeckScene: jest.Mock } => ({ setDeckScene }),
}));

import { ArrangementPane } from '../ArrangementPane';

const catalog: SceneCatalog = {
  scenes: [
    { id: asSceneId('verse'), name: 'Verse', loopBars: 4, meter: '4/4' },
    { id: asSceneId('hook'), name: 'Hook', loopBars: 2, meter: '4/4' },
  ],
  tracks: [
    { id: asTrackId('kick'), homeSceneId: asSceneId('verse'), panelId: 'drum', name: 'Kick' },
    { id: asTrackId('lead'), homeSceneId: asSceneId('hook'), panelId: 'synth', name: 'Lead' },
  ],
};

let n = 0;
function doc(name = 'Song'): ArrangementDoc {
  return seedDoc(catalog, null, { arrangementId: asArrangementId('arr-1'), projectId: 'p1', name, newId: () => `s${++n}` });
}

function viewOf(overrides: Partial<ArrangementViewState> = {}): ArrangementViewState {
  return {
    projectId: 'p1',
    arrangements: [{ id: 'arr-1', name: 'Song', instanceCount: 2, updatedAt: '2026-09-29' }],
    selectedId: 'arr-1',
    doc: doc(),
    catalog,
    undo: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null },
    stems: { kick: 'fresh', lead: 'stale' },
    stemCounts: { total: 2, stale: 1, rendering: 0, upToDate: false, busy: false },
    newLayers: [],
    buildProgress: null,
    arrangeMode: false,
    built: false,
    owner: null,
    playing: false,
    positionSeconds: 0,
    bpm: 120,
    loopInstanceId: null,
    ...overrides,
  };
}

type Listener = (payload: unknown) => void;
let listeners: Map<string, Set<Listener>>;
let api: Record<string, jest.Mock>;
let currentView: ArrangementViewState;

const ok = <T,>(data: T): Promise<{ ok: true; data: T }> => Promise.resolve({ ok: true, data });

beforeAll(() => {
  // jsdom: no PointerEvent (shim on MouseEvent), no canvas 2D context, no ResizeObserver.
  if (typeof window.PointerEvent === 'undefined') {
    class PointerEventShim extends MouseEvent {
      readonly pointerId: number;
      readonly pointerType: string;
      readonly isPrimary: boolean;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
        this.pointerType = init.pointerType ?? 'mouse';
        this.isPrimary = init.isPrimary ?? true;
      }
    }
    (window as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventShim;
    (globalThis as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventShim;
  }
  HTMLCanvasElement.prototype.getContext = getContext as never;
  // The lane viewport needs a size, or the timeline never paints (jsdom lays nothing out).
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 300 });
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
});

beforeEach(() => {
  n = 0;
  setDeckScene.mockClear();
  listeners = new Map();
  currentView = viewOf();
  const editResult = { ok: true, doc: currentView.doc, dropped: [], undo: { canUndo: true, canRedo: false, undoLabel: 'Insert Hook', redoLabel: null } };
  api = {
    getView: jest.fn(() => ok(currentView)),
    applyOps: jest.fn(() => ok(editResult)),
    undo: jest.fn(() => ok({ ...editResult, undo: { canUndo: false, canRedo: true, undoLabel: null, redoLabel: 'Insert Hook' } })),
    redo: jest.fn(() => ok(editResult)),
    create: jest.fn(() => ok(currentView)),
    rename: jest.fn(() => ok(editResult)),
    remove: jest.fn(() => ok(currentView)),
    select: jest.fn(() => ok(currentView)),
    enterMode: jest.fn(() => ok({ ...currentView, arrangeMode: true, built: true })),
    leaveMode: jest.fn(() => ok({ ...currentView, arrangeMode: false })),
    play: jest.fn(() => ok(true)),
    stop: jest.fn(() => ok(true)),
    seek: jest.fn(() => ok(true)),
    setLoop: jest.fn(() => ok(true)),
    setLevelStreaming: jest.fn(() => ok(true)),
    acknowledgeNewLayer: jest.fn(() => ok(true)),
    renderStale: jest.fn(() => ok({ started: true, stale: 1 })),
    undoRemote: jest.fn(() => ok({ ...editResult, keptRemote: 1 })),
    on: jest.fn((channel: string, cb: Listener) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)?.add(cb);
      return (): void => {
        listeners.get(channel)?.delete(cb);
      };
    }),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = { arrangement: api };
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});




const emitLevels = (tracks: Record<string, number>): void => {
  act(() => {
    const payload = {
      master: { leftDb: -12, rightDb: -12 },
      tracks: Object.fromEntries(Object.entries(tracks).map(([k, db]) => [k, { peakDb: db, clipped: false, leftDb: db, rightDb: db }])),
      buses: {},
    };
    for (const cb of listeners.get('engine:arrangementLevels') ?? []) cb(payload);
  });
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('S-296: arrangement meter ticks never repaint the timeline canvas', () => {
  it('six level ticks: the gutter meters move, the lanes and ruler are not repainted', async () => {
    const { container } = render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      await sleep(50);
    });
    expect(getContext).toHaveBeenCalled(); // the timeline did paint once it had a size
    const paintsBefore = getContext.mock.calls.length;

    for (let i = 0; i < 6; i++) {
      emitLevels({ 'verse|kick': -30 + i * 3, 'hook|lead': -20 });
      await act(async () => {
        await sleep(100); // past the 90 ms meter throttle: every tick reaches React
      });
    }

    const meters = container.querySelectorAll('[data-sas-part="level"]');
    expect(meters.length).toBeGreaterThan(0); // the ticks did re-render the meters
    expect(getContext.mock.calls.length).toBe(paintsBefore);
  });

  it('control: a real document change still repaints (the counter sees paints)', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      await sleep(50);
    });
    const paintsBefore = getContext.mock.calls.length;

    act(() => {
      for (const cb of listeners.get('arrangement:doc-changed') ?? []) {
        cb({ projectId: 'p1', arrangementId: 'arr-1', source: 'test', doc: doc('Song 2'), undo: currentView.undo });
      }
    });
    await act(async () => {
      await sleep(20);
    });

    expect(getContext.mock.calls.length).toBeGreaterThan(paintsBefore);
  });
});

describe('S-331: level ticks render nothing — the gutter meters move through a store', () => {
  const kickMeter = (container: HTMLElement): HTMLElement | null =>
    container.querySelector<HTMLElement>('[data-track-id="kick"] > [data-sas-part="level"]');

  it('six level ticks: 0 React commits of the pane, and the kick meter shows and scales', async () => {
    let commits = 0;
    const { container } = render(
      <React.Profiler id="pane" onRender={(): void => void (commits += 1)}>
        <ArrangementPane boundProjectId="p1" />
      </React.Profiler>
    );
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      await sleep(50);
    });
    expect(kickMeter(container)?.style.display).toBe('none'); // no level yet: no meter
    const commitsBefore = commits;
    const paintsBefore = getContext.mock.calls.length;

    const scales: string[] = [];
    for (let i = 0; i < 6; i++) {
      emitLevels({ 'verse|kick': -30 + i * 3, 'hook|lead': -20 });
      await act(async () => {
        await sleep(100); // past the 90 ms meter throttle, and a frame for the store's writer
      });
      scales.push((kickMeter(container)?.firstElementChild as HTMLElement | null)?.style.transform ?? '');
    }

    expect(commits).toBe(commitsBefore); // before S-331: one pane render per tick
    expect(getContext.mock.calls.length).toBe(paintsBefore);
    expect(kickMeter(container)?.style.display).not.toBe('none');
    expect(scales[0]).toBe('scaleX(0.5)'); // -30 dB on the -60 dB floor
    expect(scales[5]).toBe('scaleX(0.75)'); // -15 dB
  });

  it('the arrangement stopping clears the meters (still without a render of the pane)', async () => {
    let commits = 0;
    const { container } = render(
      <React.Profiler id="pane" onRender={(): void => void (commits += 1)}>
        <ArrangementPane boundProjectId="p1" />
      </React.Profiler>
    );
    await screen.findByTestId('arrangement-mode');
    emitLevels({ 'verse|kick': -12 });
    await act(async () => {
      await sleep(100);
    });
    expect(kickMeter(container)?.style.display).not.toBe('none');

    const commitsBefore = commits;
    act(() => {
      for (const cb of listeners.get('engine:playbackOwnerChanged') ?? []) cb({ owner: 'composition' });
    });
    await act(async () => {
      await sleep(50);
    });
    expect(kickMeter(container)?.style.display).toBe('none');
    // The owner change itself updates the view (one render); the meters add none.
    expect(commits - commitsBefore).toBeLessThanOrEqual(1);
  });
});
