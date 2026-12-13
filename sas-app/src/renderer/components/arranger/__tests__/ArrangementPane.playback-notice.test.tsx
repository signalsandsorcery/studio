/**
 * @jest-environment jsdom
 *
 * S-168: a failed arrangement update (the yapyap STEM_MISMATCH) reaches the editor as a CALM notice
 * — the service's userMessage naming the silent layers, shown whole (wrapping, never truncated) —
 * and goes away when a later patch lands. Harness: ArrangementPane.test.tsx.
 */
/**
 * ArrangementPane (S-061) over a fake `window.electronAPI.arrangement`: the
 * empty states, the header (arrangement switcher, compose ⇄ arrange, play,
 * the stems indicator, build progress, labelled undo / redo, rename), the
 * editor's own Cmd-Z (global shortcuts stand down inside it), push events
 * (doc-changed, stems-status, arrangement levels → the position readout),
 * the Cloud tab, and a palette gesture reaching applyOps with its label.
 */
import { asArrangementId, asSceneId, asTrackId, seedDoc, type ArrangementDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { act, render, screen, waitFor } from '@testing-library/react';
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

describe('S-168: the playback failure notice', () => {
  it('shows the calm sentence (whole, wrapping) and clears it when a later patch lands', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    const userMessage =
      '"Lead" and "Pad" can\'t play in the arrangement: their rendered audio doesn\'t line up with the arrangement\'s timing. This is an app issue, not your project (nothing was changed). They stay silent until it\'s fixed; the rest of the arrangement plays.';
    await act(async () => {
      emit('arrangement:playback-event', {
        type: 'error',
        stage: 'patch',
        errorCode: 'STEM_MISMATCH',
        message: '2 stem(s) disagree with the plan: s|t clips[0] (cold): plays frames [0, 2071012) of a 2071011-frame stem',
        userMessage,
        silentTrackIds: ['t_lead', 't_pad'],
      });
    });
    const banner = await screen.findByTestId('arrangement-error');
    expect(banner.textContent).toContain(userMessage);
    expect(banner.textContent).not.toMatch(/2071012|clips\[0\]/);
    expect(banner.querySelector('.truncate')).toBeNull();

    await act(async () => {
      emit('arrangement:playback-event', { type: 'patched', planId: 'p2', tracks: 2 });
    });
    await waitFor(() => expect(screen.queryByTestId('arrangement-error')).toBeNull());
  });

  it('an error without a userMessage still shows (stage: message), as before', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      emit('arrangement:playback-event', { type: 'error', stage: 'play', message: 'locked' });
    });
    expect((await screen.findByTestId('arrangement-error')).textContent).toContain('play: locked');
  });
});

describe('S-278: a layer with notes that is silent for good — ONE notice', () => {
  it("the prep's no-sound verdict shows its sentence; an ordinary failure or a retry does not", async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    await act(async () => {
      emit('arrangement:prep-progress', { type: 'track-failed', index: 1, total: 2, sceneId: 's1', trackId: 't1', reason: 'silent', message: 'retrying' });
      emit('arrangement:prep-progress', { type: 'track-failed', index: 2, total: 2, sceneId: 's1', trackId: 't2', reason: 'error', message: 'boom' });
    });
    expect(screen.queryByTestId('arrangement-notice')).toBeNull();
    const sentence = 'Kontakt 8 on "Ensemble v3" made no sound for its notes. Is an instrument or patch loaded?';
    await act(async () => {
      emit('arrangement:prep-progress', { type: 'track-failed', index: 1, total: 1, sceneId: 's1', trackId: 't3', reason: 'no-sound', message: sentence });
    });
    expect((await screen.findByTestId('arrangement-notice')).textContent).toContain(sentence);
  });
});
