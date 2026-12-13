/**
 * @jest-environment jsdom
 *
 * S-167 (D-071): the arranger rows' M / S in the app — live only when this main applies them
 * (`view.rowMuteLive`; disabled under an older main, never a button that does nothing); a row the
 * COMPOSER silences shows the "muted in Compose" hint with its own M unlit; a composer change
 * re-reads the view. Harness: ArrangementPane.playback-notice.test.tsx.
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
    play: jest.fn(() => ok(true)),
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

const muteButton = (name: string): HTMLButtonElement => screen.getByRole('button', { name: `Mute ${name}` }) as HTMLButtonElement;

describe('S-167: the arranger rows\' M / S', () => {
  it('live under a main that applies them: M sends set_track_mute with its label', async () => {
    currentView = viewOf({ rowMuteLive: true });
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    const m = await waitFor(() => muteButton('Kick'));
    expect(m.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(m);
    });
    await waitFor(() => expect(api.applyOps).toHaveBeenCalled());
    expect(JSON.stringify(api.applyOps.mock.calls.at(-1))).toContain('"op":"set_track_mute"');
    expect(JSON.stringify(api.applyOps.mock.calls.at(-1))).toContain('Mute Kick');
  });

  it('disabled under an older main (no rowMuteLive)', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    expect((await waitFor(() => muteButton('Kick'))).disabled).toBe(true);
  });

  it('S-210 (D-090): no "silent in Compose" hint on any row — mute / solo are this view\'s own', async () => {
    currentView = viewOf({ rowMuteLive: true });
    const { container } = render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await waitFor(() => expect(muteButton('Lead')).toBeTruthy());
    expect(container.querySelectorAll('[data-sas-part="external-mute"]').length).toBe(0);
  });
});
