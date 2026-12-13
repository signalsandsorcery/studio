/**
 * S-372 (D-164) — the arranger pane survives the BIND WINDOW. Steve restarted the app, loaded
 * "the-endless-stair", and saw "No project is bound." / "The arrangement is unavailable.": the window
 * knew the project ~1 s before main had bound it, the one view request failed, and the pane (loading
 * once per project) never asked again. Over a fake `window.electronAPI`:
 *   - the race: getView fails NO_PROJECT, then the retry (bounded backoff) loads it — "Loading…"
 *     meanwhile, never "unavailable", never an error banner; every request names the window's project;
 *   - "unavailable" only after the retries run out, with a Retry that loads it;
 *   - the engine's project-loaded event reloads at once (no waiting for the next backoff step);
 *   - a view of ANOTHER project (a switch in flight) is never shown; a switch drops the old project's
 *     pending retries (SecondRain → the-endless-stair shows the-endless-stair's arrangement);
 *   - nothing is written while there is no view (no applyOps / enterMode / undo; no "Start arrangement").
 */
import { asArrangementId, asSceneId, asTrackId, seedDoc, type ArrangementDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';

import type { ArrangementIpcReply, ArrangementViewState } from '../../../../shared/types/arrangement-editor.types';

jest.mock('../../../contexts/DeckContext', () => ({
  useDeck: (): { setDeckScene: jest.Mock } => ({ setDeckScene: jest.fn() }),
}));

import { ArrangementPane } from '../ArrangementPane';
import { VIEW_RETRY_DELAYS_MS } from '../useArrangementEditor';
import { resetSessionToolForTests } from '../useArrangementClipboard';

const catalog: SceneCatalog = {
  scenes: [{ id: asSceneId('verse'), name: 'Verse', loopBars: 4, meter: '4/4' }],
  tracks: [{ id: asTrackId('kick'), homeSceneId: asSceneId('verse'), panelId: 'drum', name: 'Kick' }],
};
let n = 0;
function docOf(projectId: string, name: string): ArrangementDoc {
  return seedDoc(catalog, null, { arrangementId: asArrangementId(`arr-${projectId}`), projectId, name, newId: () => `s${++n}` });
}
function viewOf(projectId: string, name: string): ArrangementViewState {
  return {
    projectId,
    arrangements: [{ id: `arr-${projectId}`, name, instanceCount: 1, updatedAt: '2026-10-20' }],
    selectedId: `arr-${projectId}`,
    doc: docOf(projectId, name),
    catalog,
    undo: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null },
    stems: {},
    stemCounts: { total: 0, stale: 0, rendering: 0, upToDate: true, busy: false },
    newLayers: [],
    buildProgress: null,
    arrangeMode: false,
    built: false,
    owner: null,
    playing: false,
    positionSeconds: 0,
    bpm: 120,
    loopInstanceId: null,
  };
}

const NO_PROJECT: ArrangementIpcReply<ArrangementViewState> = { ok: false, error: 'No project is bound.', errorCode: 'NO_PROJECT' };
const MISMATCH: ArrangementIpcReply<ArrangementViewState> = { ok: false, error: 'The project is still switching.', errorCode: 'PROJECT_MISMATCH' };

let api: Record<string, jest.Mock>;
/** getView answers from this queue, then from `fallback`. */
let replies: Array<ArrangementIpcReply<ArrangementViewState> | Error>;
let fallback: (projectId: string) => ArrangementIpcReply<ArrangementViewState>;
let projectLoaded: Set<() => void>;

beforeAll(() => {
  if (typeof window.PointerEvent === 'undefined') {
    (window as unknown as { PointerEvent: unknown }).PointerEvent = class extends MouseEvent {};
  }
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
});

beforeEach(() => {
  jest.useFakeTimers();
  n = 0;
  resetSessionToolForTests();
  replies = [];
  fallback = (projectId) => ({ ok: true, data: viewOf(projectId, projectId === 'endless' ? 'the-endless-stair arrangement' : 'SecondRain arrangement') });
  projectLoaded = new Set();
  const ok = <T,>(data: T): Promise<{ ok: true; data: T }> => Promise.resolve({ ok: true, data });
  api = {
    getView: jest.fn((projectId: string) => {
      const next = replies.shift();
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next ?? fallback(projectId));
    }),
    applyOps: jest.fn(() => ok(null)),
    undo: jest.fn(() => ok(null)),
    redo: jest.fn(() => ok(null)),
    enterMode: jest.fn((projectId: string) => ok({ ...viewOf(projectId, 'seeded'), arrangeMode: true })),
    leaveMode: jest.fn(() => ok(null)),
    play: jest.fn(() => ok(true)),
    stop: jest.fn(() => ok(true)),
    seek: jest.fn(() => ok(true)),
    setLoop: jest.fn(() => ok(true)),
    setLevelStreaming: jest.fn(() => ok(true)),
    acknowledgeNewLayer: jest.fn(() => ok(true)),
    renderStale: jest.fn(() => ok({ started: true, stale: 0 })),
    on: jest.fn(() => (): void => undefined),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    arrangement: api,
    engine: {
      onProjectLoaded: (cb: () => void): (() => void) => {
        projectLoaded.add(cb);
        return (): void => void projectLoaded.delete(cb);
      },
    },
  };
});
afterEach(() => {
  jest.useRealTimers();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

/** Let the fake timers run `ms` and the promises they start settle. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}
const settle = (): Promise<void> => advance(0);
const empty = (): string => screen.getByTestId('arrangement-empty').textContent ?? '';
const shown = (): string | null => document.querySelector('[data-sas-part="arranger"]') ? 'timeline' : null;
const writes = (): number => api.applyOps.mock.calls.length + api.enterMode.mock.calls.length + api.undo.mock.calls.length + api.redo.mock.calls.length;

describe('the bind window after a restart', () => {
  it('NO_PROJECT twice, then the view: "Loading…" meanwhile — never unavailable, no error — and every request names the project', async () => {
    replies = [NO_PROJECT, NO_PROJECT];
    render(<ArrangementPane boundProjectId="endless" />);
    await settle();
    expect(empty()).toContain('Loading…');
    expect(screen.queryByTestId('arrangement-retry')).toBeNull();
    await advance(VIEW_RETRY_DELAYS_MS[0]);
    expect(empty()).toContain('Loading…');
    await advance(VIEW_RETRY_DELAYS_MS[1]);
    expect(shown()).toBe('timeline');
    expect(api.getView).toHaveBeenCalledTimes(3);
    expect(api.getView.mock.calls.every(([id]) => id === 'endless')).toBe(true);
    expect(document.body.textContent).not.toContain('No project is bound');
    expect(writes()).toBe(0);
  });

  it('an IPC that throws is retried the same way', async () => {
    replies = [new Error('ipc closed')];
    render(<ArrangementPane boundProjectId="endless" />);
    await settle();
    await advance(VIEW_RETRY_DELAYS_MS[0]);
    expect(shown()).toBe('timeline');
  });

  it('the engine\'s project-loaded event reloads at once (no waiting for the backoff)', async () => {
    replies = [NO_PROJECT];
    render(<ArrangementPane boundProjectId="endless" />);
    await settle();
    expect(projectLoaded.size).toBe(1);
    await act(async () => {
      for (const cb of projectLoaded) cb();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(shown()).toBe('timeline');
    // The pending retry was dropped: no extra request when its timer would have fired.
    const calls = api.getView.mock.calls.length;
    await advance(VIEW_RETRY_DELAYS_MS[0]);
    expect(api.getView).toHaveBeenCalledTimes(calls);
  });
});

describe('unavailable only after the retries — with a Retry', () => {
  it('every attempt fails → "The arrangement is unavailable." + Retry; Retry loads it', async () => {
    replies = Array.from({ length: VIEW_RETRY_DELAYS_MS.length + 1 }, () => NO_PROJECT);
    render(<ArrangementPane boundProjectId="endless" />);
    await settle();
    for (const ms of VIEW_RETRY_DELAYS_MS.slice(0, -1)) {
      await advance(ms);
      expect(empty()).toContain('Loading…');
    }
    await advance(VIEW_RETRY_DELAYS_MS[VIEW_RETRY_DELAYS_MS.length - 1]);
    expect(empty()).toContain('The arrangement is unavailable.');
    expect(api.getView).toHaveBeenCalledTimes(VIEW_RETRY_DELAYS_MS.length + 1);
    expect(writes()).toBe(0);
    expect(screen.queryByTestId('arrangement-start')).toBeNull(); // nothing that could seed

    fireEvent.click(screen.getByTestId('arrangement-retry'));
    await settle();
    expect(shown()).toBe('timeline');
    expect(screen.queryByText('No project is bound.')).toBeNull(); // the error went with the Retry
  });

  it('the project-loaded event recovers an unavailable pane too', async () => {
    replies = Array.from({ length: VIEW_RETRY_DELAYS_MS.length + 1 }, () => NO_PROJECT);
    render(<ArrangementPane boundProjectId="endless" />);
    await settle();
    for (const ms of VIEW_RETRY_DELAYS_MS) await advance(ms);
    expect(empty()).toContain('unavailable');
    await act(async () => {
      for (const cb of projectLoaded) cb();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    expect(shown()).toBe('timeline');
  });
});

describe('a switch: SecondRain → the-endless-stair', () => {
  it('a view of another project is never shown (main mid-switch); it is asked again until it is this one', async () => {
    replies = [{ ok: true, data: viewOf('secondrain', 'SecondRain arrangement') }, MISMATCH];
    render(<ArrangementPane boundProjectId="endless" />);
    await settle();
    expect(shown()).toBeNull();
    expect(document.body.textContent).not.toContain('SecondRain arrangement');
    await advance(VIEW_RETRY_DELAYS_MS[0]);
    expect(shown()).toBeNull();
    await advance(VIEW_RETRY_DELAYS_MS[1]);
    expect(shown()).toBe('timeline');
    expect(api.getView).toHaveBeenLastCalledWith('endless');
  });

  it('switching drops the old project\'s pending retries; the new project\'s arrangement loads', async () => {
    replies = [NO_PROJECT];
    const { rerender } = render(<ArrangementPane boundProjectId="secondrain" />);
    await settle();
    rerender(<ArrangementPane boundProjectId="endless" />);
    await settle();
    expect(shown()).toBe('timeline');
    const asked = api.getView.mock.calls.map(([id]) => id);
    expect(asked).toEqual(['secondrain', 'endless']);
    // SecondRain's retry timer never fires a request for it.
    await advance(VIEW_RETRY_DELAYS_MS[0] * 4);
    expect(api.getView.mock.calls.map(([id]) => id)).toEqual(['secondrain', 'endless']);
  });

  it('"Start arrangement" names the window\'s project (main refuses another)', async () => {
    fallback = (projectId) => ({ ok: true, data: { ...viewOf(projectId, 'x'), doc: null, selectedId: null, arrangements: [] } });
    render(<ArrangementPane boundProjectId="endless" />);
    await settle();
    fireEvent.click(screen.getByTestId('arrangement-start'));
    await settle();
    expect(api.enterMode).toHaveBeenCalledWith('endless');
  });
});
