/**
 * @jest-environment node
 *
 * S-390 GUARD, behavioural half (mgmt's D-185 ruling): sampled REAL IPC mutation handlers — registered by their
 * own register* functions, services mocked — land in the intent log with actor `local:owner`, and every event
 * they emit carries that intent's id. A tool-backed channel's intent is the registry's (the tool's name), still
 * with the owner's actor; legacy provenance stays 'user'. The static half is user-intent-guard.s390.test.ts.
 */
import type { IpcMainInvokeEvent } from 'electron';

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
const mockHandlers = new Map<string, Handler>();
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler): void => {
      mockHandlers.set(channel, fn);
    },
    on: (): void => undefined,
  },
  app: { getPath: () => '/tmp', isPackaged: false },
  shell: {},
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
}));
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({ setTrackVolume: async () => ({ ok: true }) })),
}));
jest.mock('../ipc-handlers/engine-access', () => ({
  getEngineForTransport: jest.fn(async () => ({})),
}));
jest.mock('../services/debounced-project-save', () => ({ scheduleProjectSave: jest.fn() }));
jest.mock('../ipc-handlers/track-id-cache', () => ({
  resolveTrackIdToEngineId: jest.fn(async (id: string) => `eng-${id}`),
  registerTrackIdMappingIfNeeded: jest.fn(),
}));
jest.mock('../services/playback-rule-engine', () => ({
  getPlaybackRuleEngine: () => ({ getAllDeckStates: () => new Map(), setTrackMute: async () => ({ blocked: false }), setTrackSolo: async () => ({ blocked: false }) }),
}));
jest.mock('../ipc-handlers/loop-bars-sync', () => ({
  syncDeckLoopBarsToScene: jest.fn(),
  resyncSceneTimeSignatureToEngine: jest.fn(async () => undefined),
  setSceneLoopRangeAndSync: jest.fn(async (_s: string, range: unknown) => ({ success: true, range })),
}));
jest.mock('../services/scene-loop-range-service', () => ({
  getSceneLoopRangeService: () => ({ clampToBars: () => ({ changed: false, range: null }), getMany: () => ({}) }),
}));
jest.mock('../services/scene-service', () => ({
  setSceneBars: jest.fn(() => ({ success: true, bars: 8 })),
  setSceneTimeSignature: jest.fn(() => ({ success: true })),
  getSceneTimeSignature: jest.fn(() => ({ success: true, timeSignature: '4/4' })),
}));
jest.mock('../services/sample-library-service', () => ({
  getSampleLibraryService: () => ({ getSampleTrackById: () => null, updateSampleTrack: jest.fn() }),
}));
// #601: save-scene-genre writes only through the core (with no project open it refuses), so its sample runs the core fork.
let mockCoreOpen = false;
jest.mock('../services/core-project-state', () => ({
  ...jest.requireActual('../services/core-project-state'),
  isCoreProjectOpen: () => mockCoreOpen,
}));
jest.mock('../services/core-scene-ipc', () => ({
  ...jest.requireActual('../services/core-scene-ipc'),
  coreSaveSceneGenre: jest.fn(async (sceneId: string) => ({ success: true, sceneId, coreSeq: 1 })),
}));
jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => ({ id: 'proj-1' }),
  },
}));

import { describe, it, expect, beforeAll, beforeEach } from '@jest/globals';
import { registerSceneHandlers } from '../ipc-handlers/scene';
import { registerTrackHandlers } from '../ipc-handlers/track';
import { registerProjectBindingHandlers } from '../handlers/project-binding';
import { IntentLog, MemoryIntentStore } from '../services/intent-log';
import { DomainEventBus } from '../services/domain-event-bus';
import { EventStream } from '../services/event-stream';
import { ToolRegistry } from '../services/tool-registry';
import { makeDomainEvent, type DomainEvent } from '../../shared/types/domain-events';
import type { OperationResult } from '../../shared/types/tool-registry.types';

const EVENT = { sender: { id: 1 } } as unknown as IpcMainInvokeEvent;
let events: DomainEvent[];

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const h = mockHandlers.get(channel);
  if (!h) throw new Error(`no handler for ${channel}`);
  return Promise.resolve(h(EVENT, ...args));
}

beforeAll(() => {
  registerSceneHandlers();
  registerTrackHandlers();
  registerProjectBindingHandlers();
  const registry = ToolRegistry.getInstance();
  registry.register({
    name: 'dsl_track_volume',
    description: 'stub',
    inputSchema: { type: 'object', properties: { trackId: { type: 'string' }, volume: { type: 'number' } } },
    handler: async (p: Record<string, unknown>): Promise<OperationResult> => ({
      success: true,
      action: 'track_volume',
      message: 'ok',
      changes: { persisted: true },
      events: [makeDomainEvent('track:volume-changed', { trackId: String(p.trackId), volume: Number(p.volume) })],
    }),
  });
});

beforeEach(() => {
  mockCoreOpen = false;
  IntentLog.resetForTests(new MemoryIntentStore());
  EventStream.resetForTests();
  DomainEventBus.getInstance().clear();
  events = [];
  DomainEventBus.getInstance().subscribeAll((e: DomainEvent) => events.push(e));
});

const OWNER = { participantId: 'local:owner', kind: 'human', surface: 'ui', verified: true };

describe('sampled IPC user mutations land in the intent log (actor local:owner)', () => {
  const samples: Array<[string, unknown[], string]> = [
    ['scene:setBars', ['scene-1', 8], 'scene:bars-changed'],
    ['scene:setTimeSignature', ['scene-1', '3/4'], 'scene:time-signature-changed'],
    ['scene:setLoopRange', ['scene-1', { startBar: 1, endBar: 2 }], 'scene:loop-range-changed'],
    ['project-binding:save-scene-genre', ['scene-1', 'house'], 'scene:musical-context-changed'],
  ];
  it.each(samples)('%s', async (channel: string, args: unknown[], eventType: string) => {
    mockCoreOpen = channel === 'project-binding:save-scene-genre';
    await invoke(channel, ...args);
    const intents = IntentLog.getInstance().query({});
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({ tool: channel, actor: OWNER, projectId: 'proj-1', status: 'applied', eventTypes: [eventType] });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: eventType, provenance: 'user', actor: OWNER, intentId: intents[0].intentId });
  });

  it('track:setVolume (tool-backed): the registry intent, the owner\'s actor, legacy provenance user', async () => {
    expect(await invoke('track:setVolume', { trackId: 'db-1', volume: 0.4 })).toEqual({ success: true, error: undefined });
    const intents = IntentLog.getInstance().query({});
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({ tool: 'dsl_track_volume', actor: OWNER, status: 'applied' });
    expect(events[0]).toMatchObject({ type: 'track:volume-changed', provenance: 'user', intentId: intents[0].intentId });
  });

  it('a failing mutation is logged as failed', async () => {
    // S-591C: off a core project no legacy project is ever bound (D-672), so create-track-with-preset refuses.
    const channel = 'project-binding:create-track-with-preset';
    expect(await invoke(channel, { name: 'Lead' })).toMatchObject({ success: false });
    expect(IntentLog.getInstance().query({})[0]).toMatchObject({ tool: channel, status: 'failed', error: 'Cannot create track - no project bound' });
  });
});
