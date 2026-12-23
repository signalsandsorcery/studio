/**
 * @jest-environment jsdom
 *
 * S-192 #6 / #7 (sas-docs): a refused Play showed twice (the yellow notice AND a red error banner),
 * and while a Play waited for the audio prep the button still read "Play" with no visible cancel.
 * Now a refused Play is one calm notice, and a queued Play shows on the button ("Starting…
 * (cancel)") — a click (or Space) cancels it. Harness: ArrangementPane.queued-play.test.tsx.
 */
import { asArrangementId, asSceneId, asTrackId, seedDoc, type ArrangementDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
const emit = (channel: string, payload: unknown): void => {
  for (const l of listeners.get(channel) ?? []) l(payload);
};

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
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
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
    play: jest.fn(() => ok('pending')),
    stop: jest.fn(() => ok(true)),
    seek: jest.fn(() => ok(true)),
    setLoop: jest.fn(() => ok(true)),
    setLevelStreaming: jest.fn(() => ok(true)),
    acknowledgeNewLayer: jest.fn(() => ok(true)),
    renderStale: jest.fn(() => ok({ started: true, stale: 1 })),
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

const FREEZE = 'A track is being frozen right now — press Play again in a few seconds, when it finishes.';
const playButton = (): HTMLElement => screen.getByTestId('arrangement-play');

describe('S-192 #6: a refused Play is one message', () => {
  it('the reply\'s words and the service\'s error event: one yellow notice, no red banner', async () => {
    api.play.mockImplementation(() => {
      // The service's event arrives before the reply (one IPC channel, in order).
      emit('arrangement:playback-event', { type: 'error', stage: 'play', errorCode: 'RENDER_IN_PROGRESS', message: 'A render holds the engine (track-freeze).', userMessage: FREEZE });
      return Promise.resolve({ ok: false, error: 'A render holds the engine (track-freeze).', errorCode: 'RENDER_IN_PROGRESS', userMessage: FREEZE });
    });
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      fireEvent.click(playButton());
    });
    expect((await screen.findByTestId('arrangement-notice')).textContent).toContain(FREEZE);
    expect(screen.queryByTestId('arrangement-error')).toBeNull();
  });

  it('an agent\'s refused Play (no reply here): the same single notice', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      emit('arrangement:playback-event', { type: 'error', stage: 'play', errorCode: 'RENDER_IN_PROGRESS', message: 'x', userMessage: FREEZE });
    });
    expect((await screen.findByTestId('arrangement-notice')).textContent).toContain(FREEZE);
    expect(screen.queryByTestId('arrangement-error')).toBeNull();
  });

  it('a non-Play failure still shows as an error', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      emit('arrangement:playback-event', { type: 'error', stage: 'build', message: 'boom', userMessage: 'The arrangement could not be built.' });
    });
    expect((await screen.findByTestId('arrangement-error')).textContent).toContain('could not be built');
  });
});

describe('S-192 #7: a queued Play shows on the button, with its cancel', () => {
  it('pending → "Starting… (cancel)"; a click cancels (Stop); then "Play" again', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      fireEvent.click(playButton()); // the reply is 'pending'
    });
    await waitFor(() => expect(playButton().textContent).toBe('Starting… (cancel)'));
    expect(playButton().getAttribute('data-pending')).toBe('true');
    await act(async () => {
      fireEvent.click(playButton());
    });
    expect(api.stop).toHaveBeenCalled();
    await waitFor(() => expect(playButton().textContent).toBe('Play'));
  });

  it('pending, then playback really starts: the button is Stop', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      emit('arrangement:playback-event', { type: 'play-pending', message: 'Preparing the arrangement\'s audio… playback starts automatically when it\'s ready.' });
    });
    await waitFor(() => expect(playButton().textContent).toBe('Starting… (cancel)'));
    await act(async () => {
      emit('engine:arrangementStateChanged', { property: 'playing', value: true });
    });
    await waitFor(() => expect(playButton().textContent).toBe('Stop'));
    expect(playButton().getAttribute('data-pending')).toBeNull();
  });

  it('cancelled elsewhere (an agent\'s arrangement_stop): back to Play', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      emit('arrangement:playback-event', { type: 'play-pending', message: 'Preparing…' });
    });
    await act(async () => {
      emit('arrangement:playback-event', { type: 'play-cancelled' });
    });
    await waitFor(() => expect(playButton().textContent).toBe('Play'));
  });
});

describe('a press on Stop as the song ends', () => {
  const state = (value: boolean): void => emit('engine:arrangementStateChanged', { property: 'playing', value });
  it('stays a Stop when it comes just late, and is a Play again a moment later', async () => {
    const clock = jest.spyOn(performance, 'now');
    clock.mockReturnValue(10_000);
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    act(() => state(true));
    expect(playButton().textContent).toBe('Stop');
    act(() => { state(false); emit('engine:arrangementEnded', {}); });
    clock.mockReturnValue(10_020);
    await act(async () => { fireEvent.click(playButton()); });
    expect(api.play).not.toHaveBeenCalled();
    clock.mockReturnValue(10_300);
    await act(async () => { fireEvent.click(playButton()); });
    expect(api.play).toHaveBeenCalledTimes(1);
    clock.mockRestore();
  });

  it('after a Stop from elsewhere (a tool, a project that closes), Play plays at once', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    act(() => state(true));
    act(() => state(false));
    await act(async () => { fireEvent.click(playButton()); });
    expect(api.play).toHaveBeenCalledTimes(1);
  });

  it('a project that opens as the song ends plays at the first press', async () => {
    let opened: () => void = () => undefined;
    (window as unknown as { electronAPI: { engine?: unknown } }).electronAPI.engine = { onProjectLoaded: (told: () => void) => { opened = told; return () => undefined; } };
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    act(() => state(true));
    act(() => { emit('engine:arrangementEnded', {}); state(false); });
    act(() => opened());
    await act(async () => { fireEvent.click(playButton()); });
    expect(api.play).toHaveBeenCalledTimes(1);
  });

  it('after a Stop by hand, Play plays at once', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    act(() => state(true));
    await act(async () => { fireEvent.click(playButton()); });
    expect(api.stop).toHaveBeenCalledTimes(1);
    act(() => state(false));
    await act(async () => { fireEvent.click(playButton()); });
    expect(api.play).toHaveBeenCalledTimes(1);
  });
});
