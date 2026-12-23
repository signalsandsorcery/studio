/**
 * @jest-environment node
 *
 * S-591C (item 4, the DB layer): the scene-level service read and wrote each scene's level in the retired music DB for
 * the bound legacy project. No legacy project is ever bound (D-672: resolveBoundProject() is null for the whole
 * process), so every DB path stopped at its "no project" check; the DB port is gone and the service answers what
 * production answered (scene-level.s374 pins the answers). These pin that the DB stays out, and the start-up wiring.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

type EngineEvent = { eventName: string; params?: Record<string, unknown> };
let mockEngineListeners: Array<(event: EngineEvent) => void> = [];
const mockEngineCalls: string[] = [];
const mockBindingOn = jest.fn();
const mockGetDatabase = jest.fn((): never => {
  throw new Error('the music DB must not be opened');
});

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { on: mockBindingOn, getCurrentProject: (): null => null, resolveBoundProject: (): null => null },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  onSharedEngineEvent: (fn: (event: EngineEvent) => void): void => {
    mockEngineListeners.push(fn);
  },
  getSharedEngine: async (): Promise<unknown> => ({
    getSceneList: async (): Promise<unknown> => {
      mockEngineCalls.push('scene.list');
      return { ok: true, data: [] };
    },
    sceneGetVolume: async (id: string): Promise<unknown> => {
      mockEngineCalls.push(`scene.getVolume ${id}`);
      return { ok: false, error: 'no scene', errorCode: 'SCENE_NOT_FOUND' };
    },
  }),
}));

const SERVICE = path.join(__dirname, '..', 'scene-level-service.ts');

beforeEach(() => {
  mockEngineListeners = [];
  mockEngineCalls.length = 0;
  mockBindingOn.mockClear();
  mockGetDatabase.mockClear();
});

describe('S-591C: the scene-level service is off the music DB', () => {
  it('imports nothing of the DB layer or the binding store (no require of the database, no better-sqlite3)', () => {
    const src = fs.readFileSync(SERVICE, 'utf8');
    const specs = [...src.matchAll(/(?:\bfrom\s*|\bimport\(\s*|\brequire\(\s*)'([^']+)'/g)].map((m) => m[1]);
    expect([...new Set(specs)].sort()).toEqual(['../../audio-engine/bridge-interface', '../../audio-engine/engine-client', '../../shared/retry-fs', '../utils/wav-mastering', './deck-clone-name', '@signalsandsorcery/arranger-contract', 'fs/promises']);
    expect(src).not.toMatch(/\.prepare\(|getDatabase/);
  });

  it('the app service answers no level, refuses a set, and never opens the DB', async () => {
    let mod!: typeof import('../scene-level-service');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      mod = require('../scene-level-service') as typeof import('../scene-level-service');
    });
    const svc = mod.getSceneLevelService();
    expect(svc.view()).toEqual({ levels: {}, legacy: {}, gains: {} });
    expect(await svc.setLevel('scene-1', -3)).toEqual({ ok: false, reason: 'no_project', message: 'No project is open.' });
    await svc.ensureApplied('scene-1');
    expect(await svc.probe()).toBe('yes');
    expect(mockEngineCalls).toEqual(['scene.getVolume __sas_scene_level_probe__']);
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });

  it('start-up wiring: projectLoaded forgets the engine state (no level to apply); no volume echo, no binding listener', async () => {
    let mod!: typeof import('../scene-level-service');
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      mod = require('../scene-level-service') as typeof import('../scene-level-service');
    });
    await mod.initSceneLevelEvents();
    await mod.initSceneLevelEvents(); // once
    expect(mockEngineListeners).toHaveLength(1);
    expect(mockBindingOn).not.toHaveBeenCalled();

    const svc = mod.getSceneLevelService();
    await svc.probe();
    expect(svc.getSupport()).toBe('yes');
    mockEngineListeners[0]({ eventName: 'sceneStateChanged', params: { sceneId: '1001', property: 'volume', value: -4 } });
    mockEngineListeners[0]({ eventName: 'projectLoaded' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(svc.getSupport()).toBe('unknown');
    expect(mockEngineCalls).toEqual(['scene.getVolume __sas_scene_level_probe__']);
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });
});
