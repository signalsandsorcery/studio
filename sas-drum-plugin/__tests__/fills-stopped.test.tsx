/** Fills are stopped while they are made: the request is cut off, fills that are there stay, and no fault is told. */
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { PluginHost, PluginTrackHandle, PluginUIProps } from '@signalsandsorcery/plugin-sdk';

// ---------------------------------------------------------------------------
// SDK stubs. The factory runs when the panel module is first required, so it
// may only reference the `mock*` values lazily (inside functions).
// ---------------------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyFn = (...args: any[]) => any;

// Swapped per test: what usePanelBus returns. One object for the whole mount,
// so notifyTracksChanged keeps one identity, like the real hook's callback.
let mockPanelBus: Record<string, unknown> = {};

// Stable across renders: loadTracks lists soundHistory in its deps, so a new
// object per render would re-create loadTracks (and re-load) every render.
const mockSoundHistory = {
  record: (): void => {},
  undo: async (): Promise<boolean> => false,
  restoreTo: async (): Promise<boolean> => false,
  list: () => ({ entries: [], cursor: -1 }),
  canUndo: (): boolean => false,
  clear: (): void => {},
  reset: (): void => {},
  restore: (): void => {},
  toggleFavorite: (): void => {},
};
/** What the last drawn row was given. */
let mockRow: { drawerOpen: boolean; onToggleFxDrawer: () => void } | null = null;
const mockReorder = { dragPropsFor: () => ({}), draggingIndex: null, dragOverIndex: null };
const mockTrackLevels = { getLevel: (): null => null, subscribe: () => (): void => {} };

// Stable across renders, as the real hook's: loadTracks lists it in its deps. Nothing is unsaved here.
const mockSoundEdits = {
  run: (_dbId: string, work: () => Promise<unknown>) => work(),
  beginLoad: () => () => false,
};
const mockPromptDrafts = {
  type: jest.fn(),
  beginLoad: () => (_dbId: string, loaded: string) => loaded,
  flush: jest.fn(),
  forget: jest.fn(),
};

jest.mock('@signalsandsorcery/plugin-sdk', () => {
  const actual = jest.requireActual('@signalsandsorcery/plugin-sdk') as Record<string, unknown>;
  const R = jest.requireActual('react') as typeof import('react');
  const row = (props: typeof mockRow): React.ReactElement => {
    mockRow = props;
    return R.createElement('div', { 'data-testid': 'track-row' });
  };
  const nothing = (): null => null;
  return {
    ...actual,
    usePanelBus: () => mockPanelBus,
    useSoundHistory: () => mockSoundHistory,
    useTrackReorder: () => mockReorder,
    useTrackLevels: () => mockTrackLevels,
    useAnySolo: () => false,
    usePromptDrafts: () => mockPromptDrafts,
    useSoundEdits: () => mockSoundEdits,
    useSceneState: <T,>(_sceneId: string | null, initial: T) => {
      const [value, setValue] = R.useState<T>(initial);
      const setForScene = R.useCallback((_scene: string, next: T | ((prev: T) => T)) => setValue(next), []);
      return [value, setValue, setForScene];
    },
    TrackRow: row,
    PanelMasterStrip: nothing,
    PanelMasterStripPlace: nothing,
    SorceryProgressBar: nothing,
    ImportTrackModal: nothing,
    CrossfadeTrackRow: nothing,
    FadeTrackRow: nothing,
    TransitionDesigner: nothing,
    SamplePackCTACard: nothing,
  };
});

import { DrumGeneratorPanel } from '../DrumGeneratorPanel';
import { parseFills } from '../src/fills/fill-meta';
import { regenerateFill } from '../src/fills/materialize-fills';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------
// Mock host: explicit answers for the load and add paths; any other method is
// a no-op (a subscription hands back an unsubscribe, the rest resolve).
// ---------------------------------------------------------------------------

function handle(id: string): PluginTrackHandle {
  return { id, name: `drum-${id}`, dbId: `db-${id}`, role: 'kick' } as PluginTrackHandle;
}

type HostFns = Record<string, jest.Mock<AnyFn>>;

function makeHost(overrides: Record<string, AnyFn> = {}): { host: PluginHost; fns: HostFns } {
  const defaults: Record<string, AnyFn> = {
    // Stock pack installed and current, so the normal panel (with Add Track) renders.
    isSamplePackCurrent: async () => true,
    getSamplePackRoot: async () => '/packs/drums',
    getUserSampleRoots: async () => [],
    getSamplePackInfo: async () => null,
    listAudioFiles: async () => [],
    getAvailableInstruments: async () => [],
    // Track load.
    adoptSceneTracks: async () => undefined,
    getPluginTracks: async () => [handle('t1')],
    getAllSceneData: async () => ({}),
    getTrackInfo: async (id: string) => ({
      id, name: `drum-${id}`, muted: false, soloed: false, volume: 0.75, pan: 0, hasMidi: false,
    }),
    // Add Track.
    createTrack: async () => handle('t2'),
    showToast: () => undefined,
  };
  const fns: HostFns = {};
  for (const [name, impl] of Object.entries({ ...defaults, ...overrides })) {
    fns[name] = jest.fn<AnyFn>(impl);
  }
  const host = new Proxy(fns, {
    get(target, prop) {
      if (typeof prop !== 'string' || prop === 'then' || prop === 'toJSON' || prop === 'inThisScene' || prop === 'asOneUndoStep' || prop.startsWith('$$')) {
        return undefined;
      }
      if (!(prop in target)) {
        // Memoised, so a method keeps one identity across renders.
        target[prop] = /^on[A-Z]/.test(prop)
          ? jest.fn<AnyFn>(() => () => undefined)
          : jest.fn<AnyFn>(async () => undefined);
      }
      return target[prop];
    },
  }) as unknown as PluginHost;
  return { host, fns };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// Stable props: the panel's header effect lists sceneContext and
// onHeaderContent in its deps, so fresh objects per render would re-fire it.
const SCENE_CONTEXT = { hasContract: true, sceneType: 'normal' } as unknown as PluginUIProps['sceneContext'];

let container: HTMLDivElement;
let headerContainer: HTMLDivElement;
let root: Root;
let headerRoot: Root;
let header: React.ReactNode = null;
const onHeaderContent = (node: React.ReactNode | null): void => { header = node; };

/** Let pending promise chains, and the React commits they cause, settle. */
async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderPanel(host: PluginHost, sceneId: string | null = 'scene-1', sceneContext = SCENE_CONTEXT): Promise<void> {
  await act(async () => {
    root.render(
      <DrumGeneratorPanel
        host={host}
        activeSceneId={sceneId}
        isAuthenticated
        isConnected
        onHeaderContent={onHeaderContent}
        sceneContext={sceneContext}
        isExpanded={false}
      />,
    );
  });
  await settle();
}

let notify: jest.Mock<() => void>;

beforeEach(() => {
  jest.useRealTimers();
  header = null;
  notify = jest.fn<() => void>();
  mockPanelBus = { supported: false, bus: null, notifyTracksChanged: notify };
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  container = document.createElement('div');
  headerContainer = document.createElement('div');
  document.body.append(container, headerContainer);
  root = createRoot(container);
  headerRoot = createRoot(headerContainer);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    headerRoot.unmount();
  });
  container.remove();
  headerContainer.remove();
  jest.restoreAllMocks();
});

const GROOVE = {
  getTrackInfo: async (id: string) => ({ id, name: `drum-${id}`, muted: false, soloed: false, volume: 0.75, pan: 0, hasMidi: true }),
  getMusicalContext: async () => ({ bars: 4, bpm: 120, timeSignature: '4/4', key: 'C', mode: 'minor', chords: [] }),
  getGenerationContext: async () => ({ concurrentTracks: [] }),
  postProcessMidi: async (notes: unknown) => notes,
  groupTrackAlternatives: async () => undefined,
  removeTrackAlternative: async () => undefined,
};
const fill = (fillId: string, role: string) => ({ version: 1, fillId, fillName: 'Rush', fillPrompt: null, unitOrder: 0, role, sourceTrackDbId: 'db-t1', createdAt: 1 });
const answer = (role: string) => ({ content: JSON.stringify({ name: 'Roll', lengthBars: 1, parts: [{ role, notes: [{ pitch: 60, startBeat: 14, durationBeats: 0.5, velocity: 100 }] }] }) });

/** A service that thinks until it is stopped; `first` answers go before. */
function service(...first: { content: string }[]) {
  const signals: AbortSignal[] = [];
  const generateWithLLM = (_request: unknown, { signal }: { signal: AbortSignal }): Promise<unknown> => {
    signals.push(signal);
    const now = first.shift();
    if (now) return Promise.resolve(now);
    return new Promise((_, reject) => { signal.addEventListener('abort', () => reject(Object.assign(Error('Generating was stopped.'), { code: 'CANCELLED' }))); });
  };
  return { signals, generateWithLLM };
}
const press = async (selector: string): Promise<void> => {
  const button = container.querySelector(selector);
  expect(button).not.toBeNull();
  await act(async () => { button!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await settle();
};
const STOP = '[data-testid="sdk-stop-generating"]';
const told = (fns: HostFns, kind: string): number => fns.showToast.mock.calls.filter(([one]) => one === kind).length;

describe('Stop, while fills are made', () => {
  it('ends the one that is asked for and those after it; one that was made stays', async () => {
    let n = 1;
    const made: Record<string, unknown> = {};
    const { signals, generateWithLLM } = service(answer('kick'));
    const { host, fns } = makeHost({
      ...GROOVE, generateWithLLM,
      getAllSceneData: async () => ({ ...made }),
      setSceneData: async (_scene: string, key: string, value: unknown) => { made[key] = value; },
      createTrack: async () => handle(`t${n += 1}`),
    });
    await renderPanel(host);
    await press('[data-testid="drum-fills-cta"]');
    expect(signals).toHaveLength(2);
    await press(STOP);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, true]);
    expect(fns.createTrack).toHaveBeenCalledTimes(1);
    expect(fns.deleteTrack ?? { mock: { calls: [] } }).toHaveProperty('mock.calls', []);
    expect([told(fns, 'error'), told(fns, 'success')]).toEqual([0, 1]);
    expect(container.querySelector(STOP)).toBeNull();
  });

  it('lets a fill that is being written come to its end, and begins no other', async () => {
    let n = 1;
    const { signals, generateWithLLM } = service(answer('kick'), answer('kick'), answer('kick'));
    const { host, fns } = makeHost({
      ...GROOVE, generateWithLLM, createTrack: async () => handle(`t${n += 1}`),
      writeMidiClip: async () => { container.querySelector(STOP)!.dispatchEvent(new MouseEvent('click', { bubbles: true })); },
    });
    await renderPanel(host);
    await press('[data-testid="drum-fills-cta"]');
    expect([signals.length, fns.createTrack.mock.calls.length, told(fns, 'error'), told(fns, 'success')]).toEqual([1, 1, 0, 1]);
  });

  it('leaves the fill that was to be made anew as it is', async () => {
    const { signals, generateWithLLM } = service();
    const { host, fns } = makeHost({
      ...GROOVE, generateWithLLM,
      getPluginTracks: async () => [handle('t1'), handle('f1')],
      getAllSceneData: async () => ({ 'track:db-f1:fill': fill('one', 'kick') }),
    });
    await renderPanel(host);
    await press('[data-testid="drum-fill-regen-one"]');
    await press('[data-testid="drum-fill-regen-go-one"]');
    expect(signals).toHaveLength(1);
    await press(STOP);
    expect(signals[0].aborted).toBe(true);
    expect(told(fns, 'error')).toBe(0);
    for (const change of ['deleteTrack', 'createTrack', 'writeMidiClip']) expect(fns[change]?.mock.calls ?? []).toEqual([]);
    expect(container.querySelector('[data-testid="drum-fill-regen-one"]')).toHaveProperty('disabled', false);
  });

  it('keeps the old fill also where it has to make room before the new one is made', async () => {
    const deleteTrack = jest.fn(async () => undefined);
    const host = { ...GROOVE, deleteTrack, deleteSceneData: async () => undefined, generateWithLLM: async () => answer('snare') } as unknown as PluginHost;
    const context = {
      sceneId: 's', mc: await GROOVE.getMusicalContext(), grooveTracks: [{ dbId: 'g', role: 'snare', samplePath: '/s.wav' }, { dbId: 'k', role: 'kick', samplePath: '/k.wav' }],
      concurrentBlock: '', existingFills: [], prompt: null, currentTrackCount: 16, maxTracks: 16,
    } as unknown as Parameters<typeof regenerateFill>[1];
    const [old] = parseFills({ 'track:db-f1:fill': fill('one', 'kick') });
    const stopped = (): void => { throw Error('stopped'); };
    await expect(regenerateFill(host, context, old, new Map([['db-f1', 'f1']]), stopped)).rejects.toThrow('stopped');
    expect(deleteTrack).not.toHaveBeenCalled();
  });

  it.each([[16, 0], [15, 1]])('with %i of 16 track slots used, the service is asked %i times for fills that have no room', async (used, asked) => {
    const [kick] = JSON.parse(answer('kick').content).parts;
    const two = { content: JSON.stringify({ name: 'Roll', lengthBars: 1, parts: [kick, { ...kick, role: 'snare' }] }) };
    const generateWithLLM = jest.fn(async () => two);
    const { host, fns } = makeHost({ ...GROOVE, generateWithLLM, getPluginTracks: async () => Array.from({ length: used }, (_, i) => ({ ...handle(`t${i}`), role: i ? 'kick' : 'snare' })) });
    await renderPanel(host);
    await press('[data-testid="drum-fills-cta"]');
    expect([generateWithLLM.mock.calls.length, fns.createTrack?.mock.calls.length ?? 0, told(fns, 'error')]).toEqual([asked, 0, 1]);
  });
});

describe('The light of a fill', () => {
  it('is on for the one whose turn it is, and moves with the turn', async () => {
    const listeners: ((id: string, state: unknown) => void)[] = [];
    const info = (id: string) => ({ id, name: id, muted: false, soloed: false, volume: 0.75, pan: 0, hasMidi: true, ...(id === 't1' ? {} : { waiting: id !== 'f1' }) });
    const { host } = makeHost({
      ...GROOVE, getTrackInfo: async (id: string) => info(id),
      getPluginTracks: async () => [handle('t1'), handle('f1'), handle('f2')],
      getAllSceneData: async () => ({ 'track:db-f1:fill': fill('one', 'kick'), 'track:db-f2:fill': { ...fill('two', 'kick'), unitOrder: 1 } }),
      onTrackStateChange: (listener: (id: string, state: unknown) => void) => { listeners.push(listener); return () => undefined; },
    });
    await renderPanel(host);
    const lit = (): boolean[] => ['one', 'two'].map((id) => container.querySelector(`[data-testid="drum-fill-row-${id}"] [title="Plays this loop pass"]`) !== null);
    expect(lit()).toEqual([true, false]);
    const tell = (id: string, waiting: boolean): void => listeners.forEach((listener) => listener(id, { id, muted: false, solo: false, volume: 0.75, pan: 0, waiting }));
    await act(async () => { tell('f1', true); tell('f2', false); });
    expect(lit()).toEqual([false, true]);
  });
});
