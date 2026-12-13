/**
 * @jest-environment jsdom
 *
 * S-255 (Steve, D-104): "you can't press Play until it completes or errors". While main reports a
 * freeze operation, the arranger's Play is disabled and says how far the freeze is ("Freezing
 * 2/3…"), Space doesn't start it, and it comes back when the freeze ends — also when the pane
 * mounts mid-freeze. A playing arrangement keeps its Stop. Harness:
 * ArrangementPane.play-pending-button.test.tsx (+ the freeze-operation push).
 * S-419: Space is the window's transport key now (useKeyboardShortcuts → ui.transport.toggle → ui.arrangement.*,
 * which carries the S-255 rule); the arrangement row is the active context here.
 */
import { asArrangementId, asSceneId, asTrackId, seedDoc, type ArrangementDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import type { ArrangementViewState } from '../../../../shared/types/arrangement-editor.types';
import type { FreezeOperationSnapshot } from '../../../../shared/types/freeze-operation.types';

const setDeckScene = jest.fn();
jest.mock('../../../contexts/DeckContext', () => ({
  useDeck: (): { setDeckScene: jest.Mock } => ({ setDeckScene }),
}));

import { ArrangementPane } from '../ArrangementPane';
import { useKeyboardShortcuts } from '../../../hooks/useKeyboardShortcuts';
import { transportContext } from '../../../commands/transport-context';

const Shortcuts = (): null => {
  useKeyboardShortcuts();
  return null;
};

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
let projectBinding: Record<string, jest.Mock>;
let freezeState: FreezeOperationSnapshot;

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
  freezeState = IDLE;
  projectBinding = {
    getFreezeOperation: jest.fn(() => Promise.resolve(freezeState)),
    onFreezeOperation: jest.fn((cb: Listener) => {
      if (!listeners.has('freeze:operation')) listeners.set('freeze:operation', new Set());
      listeners.get('freeze:operation')?.add(cb);
      return (): void => {
        listeners.get('freeze:operation')?.delete(cb);
      };
    }),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = { arrangement: api, projectBinding };
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});


const IDLE: FreezeOperationSnapshot = { busy: false, progress: null, outer: null };
const FREEZING: FreezeOperationSnapshot = {
  busy: true,
  progress: { label: 'Verse', current: 2, total: 3, item: 'Pad' },
  outer: null,
};
const playButton = (): HTMLElement => screen.getByTestId('arrangement-play');

describe('S-255: the arranger Play during a freeze', () => {
  it('disabled with "Freezing 2/3…" while busy; a click and Space start nothing; Play again when it ends', async () => {
    currentView = viewOf({ arrangeMode: true, built: true });
    // Two Space presses far apart (never a double press): the clock the keyboard hook reads.
    let clock = 1_000;
    const now = jest.spyOn(Date, 'now').mockImplementation(() => clock);
    transportContext().set('arrangement');
    render(
      <>
        <Shortcuts />
        <ArrangementPane boundProjectId="p1" />
      </>
    );
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      emit('freeze:operation', FREEZING);
    });
    await waitFor(() => expect(playButton().textContent).toBe('Freezing 2/3…'));
    expect((playButton() as HTMLButtonElement).disabled).toBe(true);
    expect(playButton().getAttribute('data-freezing')).toBe('true');
    expect(playButton().getAttribute('title')).toBe('Freezing 2/3… Play works again when the freeze ends.');

    await act(async () => {
      fireEvent.click(playButton());
      fireEvent.keyDown(screen.getByTestId('arrangement-pane'), { key: ' ' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(api.play).not.toHaveBeenCalled();

    await act(async () => {
      emit('freeze:operation', IDLE);
    });
    await waitFor(() => expect(playButton().textContent).toBe('Play'));
    expect((playButton() as HTMLButtonElement).disabled).toBe(false);
    clock = 10_000;
    await act(async () => {
      fireEvent.keyDown(screen.getByTestId('arrangement-pane'), { key: ' ' });
    });
    await waitFor(() => expect(api.play).toHaveBeenCalledTimes(1));
    now.mockRestore();
    transportContext().set('scene');
  });

  it('mounted mid-freeze: the state is read, not waited for', async () => {
    freezeState = FREEZING;
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await waitFor(() => expect(playButton().textContent).toBe('Freezing 2/3…'));
    expect((playButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('a playing arrangement keeps its Stop', async () => {
    currentView = viewOf({ arrangeMode: true, built: true, playing: true, owner: 'arrangement' });
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      emit('freeze:operation', FREEZING);
    });
    await waitFor(() => expect(playButton().textContent).toBe('Stop'));
    expect((playButton() as HTMLButtonElement).disabled).toBe(false);
  });
});
