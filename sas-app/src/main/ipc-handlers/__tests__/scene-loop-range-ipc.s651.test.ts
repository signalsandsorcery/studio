/**
 * @jest-environment node
 *
 * S-651: the loop markers' IPC (`scene:setLoopRange`, the bracket drag; `scene:getLoopRanges`, the hydration) on a
 * core project go to the core (services/core-scene-loops.ts): no SceneLoopRangeService entry, no transport.setLoopRange,
 * no music-DB read, and no `scene:loop-range-changed` from the handler (the core event's relay is the one emitter).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler): void => void handlers.set(channel, fn), on: jest.fn(), removeHandler: jest.fn() },
  BrowserWindow: { getAllWindows: (): unknown[] => [], fromWebContents: (): null => null },
  app: { getPath: (): string => '/tmp/sas-test', getVersion: (): string => '0.0.0-test', isPackaged: false, on: jest.fn(), once: jest.fn() },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []), on: jest.fn() },
}));

import { registerSceneHandlers } from '../scene';
import { DomainEventBus } from '../../services/domain-event-bus';
import { getSceneLoopRangeService } from '../../services/scene-loop-range-service';
import { _setCoreSceneLoopEngineForTests, type CoreSceneLoopEngine } from '../../services/core-scene-loops';
import { installFakeCore, uninstallFakeCore } from '../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../services/__tests__/fixtures/core-s3-transcripts';
import type { SceneLoopRange } from '../../../shared/utils/scene-loop-range';

const calls: Array<{ sceneId: string; range: SceneLoopRange | null }> = [];
const stored = new Map<string, SceneLoopRange>();
const fake: CoreSceneLoopEngine = {
  async sceneSetLoopRange(sceneId, range) {
    calls.push({ sceneId, range });
    if (range) stored.set(sceneId, range);
    else stored.delete(sceneId);
    return { ok: true, data: { success: true, sceneId, startBar: range?.startBar ?? null, endBar: range?.endBar ?? null, sceneBars: 4 } };
  },
  async sceneGetLoopRanges() {
    return { ok: true, data: { ranges: Object.fromEntries(stored) } };
  },
};

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  calls.length = 0;
  stored.clear();
  getSceneLoopRangeService().clearAll();
  installFakeCore();
  _setCoreSceneLoopEngineForTests(async () => fake);
  handlers.clear();
  registerSceneHandlers();
});

afterEach(() => {
  _setCoreSceneLoopEngineForTests(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('the loop markers IPC on a core project', () => {
  it('sets and reads through the core, keeps no app copy and emits nothing itself', async () => {
    const seen: unknown[] = [];
    const off = DomainEventBus.getInstance().subscribe('scene:loop-range-changed', (e) => seen.push(e.payload));
    const set = handlers.get('scene:setLoopRange')!;
    const r = await set({}, IDS.verse, { startBar: 1, endBar: 3 });
    expect(r).toEqual({ success: true, range: { startBar: 1, endBar: 3 }, sceneBars: 4 });
    expect(calls).toEqual([{ sceneId: IDS.verse, range: { startBar: 1, endBar: 3 } }]);
    expect(getSceneLoopRangeService().get(IDS.verse)).toBeNull();
    const get = handlers.get('scene:getLoopRanges')!;
    expect(await get({}, [IDS.verse, IDS.chorus])).toEqual({ success: true, ranges: { [IDS.verse]: { startBar: 1, endBar: 3 }, [IDS.chorus]: null } });
    await set({}, IDS.verse, null);
    expect(calls[1]).toEqual({ sceneId: IDS.verse, range: null });
    expect(seen).toEqual([]);
    off();
  });
});
