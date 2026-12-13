/**
 * @jest-environment node
 *
 * S-656 (D-499 headless; Steve: "FREEZE FAILED unsupported_in_core_project"): the scene-header ❄ IPC (`freeze:scene`)
 * on a project of the engine core. The channel passes the project write gate (installed exactly as main's index.ts
 * installs it) and its handler runs the SAME batch the `scene_freeze` tool runs (track-freeze-service.ts forks to
 * runCoreSceneFreezeBatch → core-track-freeze.ts, faked here at its entry points, as core-scene-freeze.s638 does).
 * Freeze and unfreeze (`unfreeze: true`) both reach the core; the reply keeps the renderer's shape
 * ({success, done, skipped, failed, refusals}) and a domain event per acted-on track. The music DB and the legacy
 * engine are never touched.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const mockHandlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();

jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>): void => {
      mockHandlers.set(channel, fn);
    },
    removeHandler: jest.fn(),
  },
  app: { getPath: jest.fn().mockReturnValue('/mock/path') },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
  shell: { openExternal: jest.fn() },
  dialog: { showMessageBox: jest.fn() },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
const mockEvents: Array<{ type: string; payload: unknown }> = [];
jest.mock('../../services/domain-event-bus', () => ({
  DomainEventBus: {
    getInstance: (): { emit: (e: { type: string; payload: unknown }) => void } => ({
      emit: (e: { type: string; payload: unknown }): void => {
        mockEvents.push({ type: e.type, payload: e.payload });
      },
    }),
  },
}));
jest.mock('../../services/playback-rule-engine', () => ({ getPlaybackRuleEngine: (): Record<string, never> => ({}) }));
const mockFrozen = new Set<string>();
const mockCalls: string[] = [];
jest.mock('../../services/core-track-freeze', () => {
  const actual = jest.requireActual('../../services/core-track-freeze') as Record<string, unknown>;
  const state = (id: string): Record<string, unknown> => ({ frozen: mockFrozen.has(id), stale: false, staleReasons: [], missingDeps: [], deps: [], latentFreshFreeze: false, freezable: true });
  return {
    ...actual,
    coreTrackFreezeState: async (id: string) => state(id),
    coreFreezeTrack: async (id: string) => {
      mockCalls.push(`freeze:${id}`);
      mockFrozen.add(id);
      return { state: state(id), rendered: true };
    },
    coreUnfreezeTrack: async (id: string) => {
      mockCalls.push(`unfreeze:${id}`);
      mockFrozen.delete(id);
      return state(id);
    },
  };
});
const mockStops: number[] = [];
jest.mock('../../services/core-deck-play', () => {
  const actual = jest.requireActual('../../services/core-deck-play') as Record<string, unknown>;
  return {
    ...actual,
    coreDeckStopAll: async () => {
      mockStops.push(1);
      return { success: true };
    },
  };
});

import { ipcMain } from 'electron';
import { installIpcProjectWriteGate, type IpcHandleRegistrar } from '../../services/project-write-gate';
import { registerProjectBindingHandlers } from '../project-binding';
import { installFakeCore, uninstallFakeCore } from '../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../services/__tests__/fixtures/core-s3-transcripts';

installIpcProjectWriteGate(ipcMain as unknown as IpcHandleRegistrar);

const invoke = async (params: Record<string, unknown>): Promise<Record<string, unknown>> =>
  (await mockHandlers.get('freeze:scene')!({}, params)) as Record<string, unknown>;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockHandlers.clear();
  registerProjectBindingHandlers();
  installFakeCore();
  mockFrozen.clear();
  mockCalls.length = 0;
  mockStops.length = 0;
  mockEvents.length = 0;
});

afterEach(() => {
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('S-656: freeze:scene on a core project reaches the core path', () => {
  it('freeze: passes the write gate, freezes the scene\'s tracks through the core, replies in the renderer\'s shape', async () => {
    const r = await invoke({ sceneId: IDS.verse });
    expect(r.error).not.toBe('unsupported_in_core_project');
    expect(r).toEqual({ success: true, done: ['Bass', 'Drums', 'Synth Lead'], skipped: ['Synth Lead 2'], failed: [], refusals: [] });
    expect(mockStops).toHaveLength(1);
    expect(mockCalls).toEqual([`freeze:${IDS.bass}`, `freeze:${IDS.drums}`, `freeze:${IDS.lead}`]);
    expect(mockEvents.map((e) => e.type)).toEqual(['track:frozen', 'track:frozen', 'track:frozen']);
    expect(mockEvents[0].payload).toEqual({ trackId: IDS.bass, rendered: true });
  });

  it('unfreeze: the same channel with unfreeze=true unfreezes the frozen ones through the core', async () => {
    mockFrozen.add(IDS.bass);
    mockFrozen.add(IDS.lead);
    const r = await invoke({ sceneId: IDS.verse, unfreeze: true });
    expect(r).toEqual({ success: true, done: ['Bass', 'Synth Lead'], skipped: ['Drums', 'Synth Lead 2'], failed: [], refusals: [] });
    expect(mockCalls).toEqual([`unfreeze:${IDS.bass}`, `unfreeze:${IDS.lead}`]);
    expect(mockEvents.map((e) => e.type)).toEqual(['track:unfrozen', 'track:unfrozen']);
  });

  it('a transition scene is refused in the batch\'s words (not by the gate)', async () => {
    const r = await invoke({ sceneId: IDS.transition });
    expect(r.success).toBe(false);
    expect(String(r.error)).toMatch(/Transition scenes cannot be frozen/);
    expect(mockCalls).toEqual([]);
  });

  it('a read-only core document is still refused by the gate (freeze swaps write the document)', async () => {
    uninstallFakeCore();
    installFakeCore(undefined, { readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' });
    const r = await invoke({ sceneId: IDS.verse });
    expect(r).toMatchObject({ success: false, errorCode: 'read_only_project' });
    expect(mockCalls).toEqual([]);
  });
});
