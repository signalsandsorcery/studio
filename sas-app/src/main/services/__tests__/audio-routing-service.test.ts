/**
 * audio-routing-service — the single read/persist/apply chokepoint for the
 * one-output routing config, plus the audioRouting:* IPC handlers that sit
 * on it.
 *
 * Locks down:
 *   - persist-FIRST, then engine apply, then sample-rate invalidation +
 *     monitor-channel sync (the agent path used to skip the sync);
 *   - legacy cue/main configs are normalized on read AND before persisting;
 *   - engine failure keeps the persisted config and skips post-apply steps;
 *   - the IPC handler emits `audio-routing:applied { outputPair }` — the
 *     old handler compared pair objects by reference and always said
 *     'performance'.
 */

import { describe, it, expect, beforeAll, beforeEach, jest } from '@jest/globals';

const storeData = new Map<string, unknown>();
const mockStoreSet = jest.fn((key: string, value: unknown): void => {
  storeData.set(key, value);
});
const mockStoreGet = jest.fn((key: string): unknown => storeData.get(key));

jest.mock('../../index', () => ({
  store: {
    get: (key: string): unknown => mockStoreGet(key),
    set: (key: string, value: unknown): void => mockStoreSet(key, value),
  },
}));

const mockInvalidate = jest.fn((): void => undefined);
jest.mock('../engine-sample-rate', () => ({
  invalidateEngineSampleRateCache: (): void => mockInvalidate(),
}));

const mockSyncMonitorChannels = jest.fn(async (): Promise<void> => undefined);
jest.mock('../master-monitor-service', () => ({
  syncMonitorChannels: (): Promise<void> => mockSyncMonitorChannels(),
}));

type ApplyResult = { ok: boolean; data?: { success: boolean }; error?: string };
const mockApply = jest.fn(async (_config: unknown): Promise<ApplyResult> => ({
  ok: true,
  data: { success: true },
}));
const fakeEngine = {
  applyAudioRoutingConfig: (config: unknown): Promise<ApplyResult> => mockApply(config),
};

// IPC handler harness: capture every ipcMain.handle registration.
const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>): void => {
      handlers.set(channel, fn);
    },
  },
}));
jest.mock('../../ipc-handlers/engine-access', () => ({
  getEngineForTransport: async (): Promise<unknown> => fakeEngine,
}));

import {
  persistAndApplyAudioRoutingConfig,
  readAudioRoutingConfig,
  readStoredAudioRoutingConfig,
} from '../audio-routing-service';
import { registerAudioRoutingHandlers } from '../../ipc-handlers/audio-routing';
import { DomainEventBus } from '../domain-event-bus';
import type { DomainEvent } from '../../../shared/types/domain-events';
import type { AudioRoutingConfig } from '../../../shared/types/audio-routing.types';

const NEW_CONFIG: AudioRoutingConfig = {
  outputDeviceId: 'interface',
  outputPair: { left: 3, right: 4 },
  inputDeviceId: '',
  recordingLatencyOffsetSamples: 0,
  recordingInputGainDb: 0,
  followSystemDefault: true,
};

const LEGACY_AUDIENCE = {
  mode: 'audience',
  outputDeviceId: 'interface',
  soloOutputPair: { left: 1, right: 2 },
  cueOutputPair: { left: 1, right: 2 },
  masterOutputPair: { left: 3, right: 4 },
  deckAssignments: { 'loop-a': 'cue', 'loop-b': 'main' },
  inputDeviceId: '',
  recordingLatencyOffsetSamples: 0,
  recordingInputGainDb: 0,
};

const getEngine = async (): Promise<typeof fakeEngine> => fakeEngine;

beforeEach(() => {
  jest.clearAllMocks();
  storeData.clear();
  mockApply.mockImplementation(async () => ({ ok: true, data: { success: true } }));
});

describe('readAudioRoutingConfig', () => {
  it('returns null / the default when nothing was stored', async () => {
    expect(await readStoredAudioRoutingConfig()).toBeNull();
    expect((await readAudioRoutingConfig()).outputPair).toEqual({ left: 1, right: 2 });
  });

  it('migrates a stored legacy audience config to its cue pair', async () => {
    storeData.set('audioRouting', { ...LEGACY_AUDIENCE, cueOutputPair: { left: 3, right: 4 } });
    const config = await readAudioRoutingConfig();
    expect(config.outputPair).toEqual({ left: 3, right: 4 });
    expect(config).not.toHaveProperty('mode');
  });
});

describe('persistAndApplyAudioRoutingConfig', () => {
  it('persists BEFORE applying, then invalidates the rate cache and syncs monitor channels', async () => {
    storeData.set('audioRouting', { ...NEW_CONFIG, outputPair: { left: 1, right: 2 } });

    const result = await persistAndApplyAudioRoutingConfig(NEW_CONFIG, getEngine);

    expect(result.ok).toBe(true);
    expect(result.persisted).toBe(true);
    expect(result.previous.outputPair).toEqual({ left: 1, right: 2 });
    expect(mockStoreSet).toHaveBeenCalledWith('audioRouting', NEW_CONFIG);
    expect(mockApply).toHaveBeenCalledWith(NEW_CONFIG);
    expect(mockStoreSet.mock.invocationCallOrder[0]).toBeLessThan(
      mockApply.mock.invocationCallOrder[0]
    );
    expect(mockInvalidate).toHaveBeenCalledTimes(1);
    expect(mockSyncMonitorChannels).toHaveBeenCalledTimes(1);
  });

  it('normalizes a legacy payload before persisting and applying', async () => {
    await persistAndApplyAudioRoutingConfig(LEGACY_AUDIENCE, getEngine);
    const persisted = storeData.get('audioRouting') as Record<string, unknown>;
    expect(persisted.outputPair).toEqual({ left: 1, right: 2 });
    expect(persisted).not.toHaveProperty('masterOutputPair');
    expect(mockApply).toHaveBeenCalledWith(expect.objectContaining({ outputPair: { left: 1, right: 2 } }));
  });

  it('keeps the persisted config but skips post-apply steps when the engine refuses', async () => {
    mockApply.mockImplementation(async () => ({ ok: false, error: 'engine down' }));
    const result = await persistAndApplyAudioRoutingConfig(NEW_CONFIG, getEngine);

    expect(result).toMatchObject({ ok: false, persisted: true, error: 'engine down' });
    expect(storeData.get('audioRouting')).toEqual(NEW_CONFIG);
    expect(mockInvalidate).not.toHaveBeenCalled();
    expect(mockSyncMonitorChannels).not.toHaveBeenCalled();
  });

  it('still persists when the engine is unreachable (getEngine throws)', async () => {
    const result = await persistAndApplyAudioRoutingConfig(NEW_CONFIG, async () => {
      throw new Error('no engine');
    });
    expect(result).toMatchObject({ ok: false, persisted: true, error: 'no engine' });
    expect(storeData.get('audioRouting')).toEqual(NEW_CONFIG);
  });
});

describe('audioRouting:* IPC handlers', () => {
  beforeAll(() => {
    registerAudioRoutingHandlers();
  });

  it('applyConfig emits audio-routing:applied with the output pair', async () => {
    const events: DomainEvent[] = [];
    const unsubscribe = DomainEventBus.getInstance().subscribeAll((event: DomainEvent): void => {
      events.push(event);
    });
    try {
      const result = await handlers.get('audioRouting:applyConfig')!({}, NEW_CONFIG);
      expect(result).toEqual({ success: true });
    } finally {
      unsubscribe();
    }
    const applied = events.find((e: DomainEvent): boolean => e.type === 'audio-routing:applied');
    expect(applied?.payload).toEqual({ outputPair: { left: 3, right: 4 } });
    expect(mockSyncMonitorChannels).toHaveBeenCalledTimes(1);
  });

  it('applyConfig reports engine failure without emitting', async () => {
    mockApply.mockImplementation(async () => ({ ok: false, error: 'engine down' }));
    const events: DomainEvent[] = [];
    const unsubscribe = DomainEventBus.getInstance().subscribeAll((event: DomainEvent): void => {
      events.push(event);
    });
    try {
      const result = await handlers.get('audioRouting:applyConfig')!({}, NEW_CONFIG);
      expect(result).toEqual({ success: false, error: 'engine down' });
    } finally {
      unsubscribe();
    }
    expect(events.some((e: DomainEvent): boolean => e.type === 'audio-routing:applied')).toBe(false);
  });

  it('applyConfig hands on what the engine refused for', async () => {
    mockApply.mockImplementation(async () => ({ ok: false, error: 'No.', errorCode: 'INTERNAL_ERROR', details: { cause: 'noOutputDevice' } }));
    expect(await handlers.get('audioRouting:applyConfig')!({}, NEW_CONFIG)).toEqual({ success: false, error: 'No.', cause: 'noOutputDevice' });
  });

  it('getConfig returns the normalized (migrated) config', async () => {
    storeData.set('audioRouting', LEGACY_AUDIENCE);
    const result = (await handlers.get('audioRouting:getConfig')!({})) as {
      success: boolean;
      data: AudioRoutingConfig;
    };
    expect(result.success).toBe(true);
    expect(result.data.outputPair).toEqual({ left: 1, right: 2 });
    expect(result.data).not.toHaveProperty('deckAssignments');
  });
});
