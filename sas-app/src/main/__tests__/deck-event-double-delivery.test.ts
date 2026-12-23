/**
 * Proves two Desktop deck-event defects that docs/deck-event-ordering.md proposes to fix. The real raw forwarder
 * (ipc.ts) and the real EngineStateManager both listen to the engine, as they do in the app:
 *
 * - one engine `deckStateChanged` reaches the window twice: the raw forward, then EngineStateManager's copy with `deck`;
 * - `allDecksStopped` never reaches the playback rules: nothing calls `syncPlayingState(deck, false)`.
 *
 * The assertions state today's behaviour. The note's step 3 changes the first to one send (EngineStateManager's) and
 * step 4 changes the second to a sync for every deck.
 */

import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';

// ---- Mock state ----

type EngineListener = (event: { eventName: string; params: Record<string, unknown> }) => void;
const mockSharedListeners: EngineListener[] = [];
const mockSyncPlayingState = jest.fn();
const ipcHandlers: Map<string, (...args: unknown[]) => Promise<unknown>> = new Map();
const mockGetUserUsage = jest.fn<() => Promise<unknown>>();
const mockConnectionManager = {
  getStatus: jest.fn(),
  on: jest.fn(),
};

// ---- Jest mocks ----

jest.mock('../services/analytics', () => new Proxy({}, { get: () => jest.fn() }));

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: jest.fn(),
  },
  BrowserWindow: jest.fn(),
  shell: { openExternal: jest.fn() },
  dialog: { showOpenDialog: jest.fn(), showSaveDialog: jest.fn() },
  app: { getPath: jest.fn(() => '/tmp'), getVersion: jest.fn(() => '1.0.0') },
}));

jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => Promise.resolve({})),
  // The raw forwarder in ipc.ts subscribes here: keep its listener so the test can feed it.
  onSharedEngineEvent: jest.fn((listener: EngineListener) => {
    mockSharedListeners.push(listener);
    return () => undefined;
  }),
  EngineClient: jest.fn(),
}));

jest.mock('../services/playback-rule-engine', () => ({
  getPlaybackRuleEngine: jest.fn(() => ({
    prepareForPlayback: jest.fn(),
    getPlayingDeck: jest.fn(() => null),
    setPlaybackMode: jest.fn(),
    setOnPlaybackStalled: jest.fn(),
    isDeckCurrentlyPlaying: jest.fn(() => false),
    syncPlayingState: mockSyncPlayingState,
  })),
}));

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(),
    isHealthy: jest.fn(() => true),
  },
}));

jest.mock('../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn(() => '/tmp/test-user-data'),
}));

jest.mock('../index', () => ({
  store: {
    get: jest.fn(),
    set: jest.fn(),
  },
}));
// The settings store moved to config-store (lazy init, D-660 WIP 9015d221); modules import it from there now.
jest.mock('../config-store', () => jest.requireMock('../index'));


jest.mock('../connection-manager', () => ({
  ConnectionManager: jest.fn().mockImplementation(() => mockConnectionManager),
}));

jest.mock('../services/gateway-client', () => ({
  getUserUsage: (...args: unknown[]) => mockGetUserUsage(...(args as [])),
  getGatewayUser: jest.fn(),
  gatewayChat: jest.fn(),
}));

jest.mock('../services/track-pool-service', () => ({
  getTrackPoolService: jest.fn(() => ({ claimTrack: jest.fn() })),
}));

jest.mock('../../music-engine/services/engine-preset-service', () => ({
  EnginePresetService: jest.fn().mockImplementation(() => ({
    getRandomPreset: jest.fn(),
  })),
}));

jest.mock('../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: jest.fn(),
}));

jest.mock('../../music-engine/services/note-range-analyzer', () => ({
  buildPresetCategory: jest.fn(),
}));

const mockShowToast = jest.fn();
jest.mock('../toast-helper', () => ({ showToast: (t: unknown) => mockShowToast(t) }));

// ---- Tests ----

import type { BrowserWindow } from 'electron';
import type { EngineClient } from '../../audio-engine/engine-client';
import { EngineStateManager } from '../services/engine-state-manager';

const send = jest.fn<(channel: string, payload: unknown) => void>();
const mainWindow = { isDestroyed: (): boolean => false, webContents: { send } } as unknown as BrowserWindow;

/** One engine instance: EngineStateManager subscribes on it with onEvent. */
const instanceListeners: EngineListener[] = [];
const engine = {
  onEvent: (listener: EngineListener) => {
    instanceListeners.push(listener);
    return () => undefined;
  },
  getTrackList: async () => ({ ok: true, data: [] }),
  deckList: async () => ({
    ok: true,
    data: { decks: [{ id: 'loop-a', trackIds: [], state: { isPlaying: true, isMuted: false, bpm: 120, loopBars: 4 } }] },
  }),
  projectGetInfo: async () => ({ ok: true, data: { filePath: null } }),
} as unknown as EngineClient;

/** What the engine client does with one engine event: every shared listener, then every instance listener. */
function engineEmits(eventName: string, params: Record<string, unknown>): void {
  for (const listener of [...mockSharedListeners, ...instanceListeners]) listener({ eventName, params });
}

function sendsOn(channel: string): unknown[] {
  return send.mock.calls.filter(([c]) => c === channel).map(([, payload]) => payload);
}

describe('Desktop deck events today (docs/deck-event-ordering.md)', () => {
  const esm = new EngineStateManager();

  beforeAll(async () => {
    const { setupIPC } = await import('../ipc');
    setupIPC(mainWindow, mockConnectionManager as unknown as import('../connection-manager').ConnectionManager);
    await esm.initialize(engine, mainWindow);
    expect(mockSharedListeners.length).toBeGreaterThan(0);
    expect(instanceListeners).toHaveLength(1);
  });

  afterAll(() => esm.shutdown());

  it('one engine deckStateChanged reaches the window twice: the raw forward, then the copy with a deck snapshot', () => {
    send.mockClear();
    engineEmits('deckStateChanged', { deckId: 'loop-a', property: 'playing', value: false });
    const sent = sendsOn('engine:deckStateChanged');
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({ deckId: 'loop-a', property: 'playing', value: false });
    expect(sent[1]).toMatchObject({ deckId: 'loop-a', property: 'playing', value: false, deck: { id: 'loop-a', playing: false } });
  });

  it('allDecksStopped reaches the window once, raw, and never the playback rules', () => {
    engineEmits('deckStateChanged', { deckId: 'loop-a', property: 'playing', value: true });
    send.mockClear();
    mockSyncPlayingState.mockClear();
    engineEmits('allDecksStopped', {});
    expect(sendsOn('engine:allDecksStopped')).toEqual([{}]);
    expect(esm.getState().decks['loop-a']?.playing).toBe(false);
    expect(mockSyncPlayingState).not.toHaveBeenCalled();
  });
});

describe('a recording the engine had to end', () => {
  it('is told to the musician, once; an ordinary file of a take is not', async () => {
    const chunk = { filePath: '/takes/1/chunk-2.wav', chunkIndex: 2, durationMs: 1000 };
    engineEmits('recording.chunkFinalized', chunk);
    engineEmits('recording.chunkFinalized', { ...chunk, chunkIndex: 3, interrupted: 'noSpace' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockShowToast.mock.calls).toEqual([[expect.objectContaining({ title: 'Recording stopped', message: expect.stringMatching(/^The disk is full\./) })]]);
  });
});
