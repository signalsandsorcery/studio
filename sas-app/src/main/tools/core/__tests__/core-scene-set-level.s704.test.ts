/**
 * @jest-environment node
 *
 * S-704 (plan S-699 §13.4 change 3): the scene card's level fader on a core project. `scene_set_level` is core-routed
 * and shares arrangement_set_scene_gain's body: ONE `mix.setLevel {strip: <scene uuid>, levelDb}` on the core's scene
 * strip, with scene_set_level's own result shape (`levelDb`, `previousDb`). The core path never reads or writes the
 * music DB or scene-level-store (both throw here); the `scene:setLevel` IPC on a core project lands on it. The legacy
 * handler is unchanged (scene-level-ipc.s374.test.ts covers it on the legacy engine).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler): void => void handlers.set(channel, fn) },
  BrowserWindow: { getAllWindows: (): unknown[] => [], fromWebContents: (): null => null },
  app: { getPath: (): string => '/tmp/sas-test', on: jest.fn(), once: jest.fn() },
}));
jest.mock('electron-store', () => ({
  __esModule: true,
  default: function MockStore(): { get: () => undefined; set: () => void; delete: () => void } {
    return { get: (): undefined => undefined, set: (): void => undefined, delete: (): void => undefined };
  },
}));
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []), on: jest.fn() },
}));
jest.mock('../../../services/scene-level-store', () => {
  const actual = jest.requireActual('../../../services/scene-level-store') as Record<string, unknown>;
  const touched = (): never => {
    throw new Error('scene-level-store was used on a core project');
  };
  return {
    ...actual,
    readSceneLevelDb: touched,
    readSceneLevels: touched,
    readSceneLevelEntries: touched,
    writeSceneLevelDb: touched,
    readSceneLevelRaw: touched,
    writeSceneLevelRaw: touched,
  };
});
jest.mock('../../../services/scene-level-service', () => ({
  getSceneLevelService: (): never => {
    throw new Error('the legacy scene-level service was used on a core project');
  },
}));
jest.mock('../../../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';
import { installFakeCoreS6, uninstallFakeCoreS6, FakeCoreS6 } from '../../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { _setCoreEditFollowForTests } from '../../../services/core-arrangement-store';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { findCoreScene } from '../../../services/core-document';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { scene_set_level } from '../../scene-level-tools';
import { arrangementEditTools } from '../../arrangement-edit-tools';
import { arrangementKickTools } from '../../arrangement-kick-tools';
import { registerSceneHandlers } from '../../../ipc-handlers/scene';

let fake: FakeCoreS6;
const registry = ToolRegistry.getInstance();
const run = (name: string, params: Record<string, unknown>): Promise<OperationResult> => registry.execute(name, params, { provenance: 'agent' });
const submits = (): Array<Record<string, unknown>> => fake.submits() as Array<Record<string, unknown>>;
const sceneLevel = (id: string): number | undefined => findCoreScene(activeCoreDocument()!.doc.project, id)?.scene.levelDb;
const ipc = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn({ sender: { id: 1 } }, ...args);
};

beforeAll(() => {
  registerSceneHandlers();
});

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registry.clear();
  registry.registerAll([scene_set_level, ...arrangementEditTools, ...arrangementKickTools]);
  fake = installFakeCoreS6(new FakeCoreS6());
  _setCoreEditFollowForTests(async () => 'not-playing');
});

afterEach(() => {
  _setCoreEditFollowForTests(null);
  uninstallFakeCoreS6();
  registry.clear();
  jest.restoreAllMocks();
});

describe('scene_set_level on a core project (S-704 change 3)', () => {
  it('is core-routed with a core handler (no longer refused as unclassified)', () => {
    expect(CORE_ROUTED_TOOLS).toContain('scene_set_level');
    expect(classifyToolForCore('scene_set_level')).toEqual({ core: 'native', route: 'core' });
    expect(typeof CORE_TOOL_HANDLERS.scene_set_level).toBe('function');
  });

  it('submits exactly one mix.setLevel on the scene strip, answers levelDb + previousDb, emits scene:level-changed', async () => {
    const before = sceneLevel(IDS.chorus);
    const r = await run('scene_set_level', { scene: 'Chorus', levelDb: -3 });
    expect(r.success).toBe(true);
    expect(r.changes).toEqual({ sceneId: IDS.chorus, sceneName: 'Chorus', levelDb: -3, previousDb: before, engine: 'applied' });
    expect(r.message).toBe("'Chorus' set to −3.0 dB");
    expect(r.events?.map((e) => e.type)).toEqual(['scene:level-changed']);
    expect(submits()).toHaveLength(1);
    expect(submits()[0]).toMatchObject({ command: 'mix.setLevel', params: { strip: IDS.chorus, levelDb: -3 } });
    expect(Object.keys(submits()[0]?.params as Record<string, unknown>).sort()).toEqual(['levelDb', 'strip']);
    expect(sceneLevel(IDS.chorus)).toBe(-3);
    // a second set reports the first as its previous level
    const again = await run('scene_set_level', { scene: IDS.chorus, levelDb: 1.5 });
    expect(again.changes).toMatchObject({ levelDb: 1.5, previousDb: -3 });
    expect(again.message).toBe("'Chorus' set to +1.5 dB");
  });

  it('the same body as arrangement_set_scene_gain: the same single core request for the same level', async () => {
    expect((await run('arrangement_set_scene_gain', { scene: 'Chorus', gainDb: -6 })).success).toBe(true);
    expect(sceneLevel(IDS.chorus)).toBe(-6);
    expect((await run('arrangement_set_scene_gain', { scene: 'Chorus', gainDb: 0 })).success).toBe(true);
    expect((await run('scene_set_level', { scene: 'Chorus', levelDb: -6 })).success).toBe(true);
    const [a, , c] = submits();
    expect(submits()).toHaveLength(3);
    expect(a?.command).toBe('mix.setLevel');
    expect(c?.command).toBe('mix.setLevel');
    expect(a?.params).toEqual(c?.params);
  });

  it('refuses out of range / not a number with the legacy words; nothing sent', async () => {
    for (const levelDb of [7, -61, Number.NaN, 'loud', null, undefined]) {
      const r = await run('scene_set_level', { scene: 'Chorus', ...(levelDb === undefined ? {} : { levelDb }) });
      expect(r.success).toBe(false);
      expect(r.error).toBe('validation_failed');
      expect(r.message).toContain('levelDb must be a number from -60 to +6');
    }
    expect(submits()).toHaveLength(0);
  });

  it('an unknown scene: the selector refusal; nothing sent', async () => {
    const r = await run('scene_set_level', { scene: 'No Such Scene', levelDb: -3 });
    expect(r.success).toBe(false);
    expect(submits()).toHaveLength(0);
  });

  it('never reads or writes the music DB or scene-level-store (both throw here)', async () => {
    const r = await run('scene_set_level', { scene: 'Verse', levelDb: -2 });
    expect(r.success).toBe(true);
  });

  it('the scene:setLevel IPC (the scene card) on a core project lands on the core handler', async () => {
    const r = (await ipc('scene:setLevel', IDS.verse, -4.5)) as { success: boolean; levelDb?: number };
    expect(r).toEqual({ success: true, levelDb: -4.5 });
    expect(submits()).toHaveLength(1);
    expect(submits()[0]).toMatchObject({ command: 'mix.setLevel', params: { strip: IDS.verse, levelDb: -4.5 } });
    expect(sceneLevel(IDS.verse)).toBe(-4.5);
  });
});
