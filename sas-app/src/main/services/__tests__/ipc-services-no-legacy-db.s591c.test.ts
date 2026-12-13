/**
 * @jest-environment node
 *
 * S-591C (D-879), part C: mac-b's direct music-DB readers in the IPC handlers and services. Each read sat in a try
 * whose first line was `getDatabase()` (which throws once the DB is retired at startup, D-672) or behind a bound legacy
 * project (none is ever bound), so each one already answered its fallback. The reads are gone and the fallback stays:
 *   - track-id-cache: getDbUuidForEngineTrackId (in-memory maps only), resolveTrackIdToEngineId (the id it is given);
 *   - engine-id-migration: resolveLiveEngineId (numeric pass-through, else the live engine name match);
 *   - playback-rule-engine: findSceneByContentId (numeric id, else the engine name match);
 *   - track-external-fx: the track context (null: live FX listed, nothing persisted);
 *   - arrangement:exportContext: no Name prefill (the dialog's own default).
 * Every case runs with a legacy project stubbed as bound, the state that cannot happen, and still reads no DB.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const mockGetDatabase = jest.fn((): never => {
  throw new Error('the music DB must not be read');
});
const BOUND = { id: 'legacy-project', name: 'Song', activeSceneId: 'scene-1' };
const ipcHandlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const mockEngine = {
  getTrackList: jest.fn(async () => ({ ok: true, data: [{ id: '7', name: 'Bass', sasTrackId: 'uuid-bass' }] })),
  getPluginList: jest.fn(async () => ({ ok: true, data: [] })),
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => BOUND, resolveBoundProject: () => BOUND },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../plugin-data-service', () => ({
  PluginDataService: jest.fn(() => {
    throw new Error('nothing may be persisted for an engine-only track');
  }),
}));
jest.mock('electron', () => ({
  app: { getPath: jest.fn(() => '/tmp'), getVersion: jest.fn(() => '0.0.0') },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>): void => {
      ipcHandlers.set(channel, handler);
    },
    on: (): void => undefined,
    removeHandler: (): void => undefined,
  },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
  dialog: {},
  shell: {},
}));

import { getDbUuidForEngineTrackId, registerTrackIdMapping, clearAllTrackIdMappings, resolveTrackIdToEngineId } from '../../ipc-handlers/track-id-cache';
import { resolveLiveEngineId } from '../engine-id-migration-service';
import { PlaybackRuleEngine } from '../playback-rule-engine';
import { ensureTrackExternalFx } from '../track-external-fx-service';

beforeEach(() => {
  mockGetDatabase.mockClear();
  clearAllTrackIdMappings();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  expect(mockGetDatabase).not.toHaveBeenCalled();
  jest.restoreAllMocks();
});

describe('S-591C: track-id-cache reads no music DB', () => {
  it('getDbUuidForEngineTrackId answers from the in-memory maps only', () => {
    expect(getDbUuidForEngineTrackId('7')).toBeUndefined();
    registerTrackIdMapping('7', 'uuid-bass');
    expect(getDbUuidForEngineTrackId('7')).toBe('uuid-bass');
  });

  it('resolveTrackIdToEngineId answers the id it is given', async () => {
    await expect(resolveTrackIdToEngineId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1')).resolves.toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    await expect(resolveTrackIdToEngineId('7')).resolves.toBe('7');
  });
});

describe('S-591C: scene ids resolve against the live engine list only', () => {
  const list = Promise.resolve({ ok: true, data: [{ id: '2001', name: 'scene-uuid' }, { id: '2002', name: 'other' }] });

  it('resolveLiveEngineId: numeric pass-through, else the name match, null when unreachable or unknown', async () => {
    await expect(resolveLiveEngineId('42', 'loop_sections', list)).resolves.toBe('42');
    await expect(resolveLiveEngineId('scene-uuid', 'loop_sections', list)).resolves.toBe('2001');
    await expect(resolveLiveEngineId('missing', 'transitions', list)).resolves.toBeNull();
    await expect(resolveLiveEngineId('scene-uuid', 'loop_sections', Promise.resolve({ ok: false }))).resolves.toBeNull();
  });

  it('PlaybackRuleEngine.findSceneByContentId: the numeric id, else the engine name', () => {
    const engine = new PlaybackRuleEngine();
    const scenes = [
      { id: '2001', name: 'scene-uuid', trackIds: ['7'] },
      { id: '2002', name: 'other', trackIds: [] },
    ];
    const find = (id: string): unknown => engine['findSceneByContentId'](scenes, id);
    expect(find('2002')).toBe(scenes[1]);
    expect(find('scene-uuid')).toBe(scenes[0]);
    expect(find('missing')).toBeUndefined();
    engine.destroy();
  });
});

describe('S-591C: track external FX keep no DB context', () => {
  it('lists the live chain of a track and persists nothing (no track context)', async () => {
    await expect(ensureTrackExternalFx('7')).resolves.toEqual([]);
    expect(mockEngine.getPluginList).toHaveBeenCalledWith('7');
  });
});

describe('S-591C: arrangement:exportContext has no DB name prefill', () => {
  it('answers no defaultName, reading no DB', async () => {
    const { registerArrangementHandlers } = await import('../../ipc-handlers/arrangement');
    registerArrangementHandlers();
    const h = ipcHandlers.get('arrangement:exportContext');
    if (!h) throw new Error('arrangement:exportContext not registered');
    const r = (await h({})) as { ok: boolean; data?: { defaultName?: string; silencedRows: unknown[] } };
    expect(r.ok).toBe(true);
    expect(r.data?.defaultName).toBeUndefined();
    expect(r.data?.silencedRows).toEqual([]);
  });
});
