/**
 * @jest-environment node
 *
 * S-658 (D-499 headless; one implementation): the renderer IPC channels the write gate used to refuse on a project of
 * the engine core although their agent-tool twin already runs there. Every case goes through the REAL gate, installed
 * on a fake `ipcMain` exactly as main's index.ts installs it, then the real handler:
 *   - the Scenes list's create / delete / duplicate / select reach the core handlers of scene_create / scene_delete /
 *     scene_duplicate / scene_activate (core-scene-ipc.ts) and answer in the legacy reply shapes;
 *   - the Scenes list's Export (`audio:exportScene`) runs export_audio's core path (coreExportSceneToFile);
 *   - the settings store, the plugin manager and the pack-download cancel write no document: they reach their handlers
 *     on a core project, read-only documents included.
 * The music DB and the legacy engine are never touched.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockHandlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();

jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>): void => {
      mockHandlers.set(channel, fn);
    },
    removeHandler: jest.fn(),
  },
  app: { getPath: jest.fn().mockReturnValue('/mock/path'), getVersion: (): string => '0.0.0-test', getName: (): string => 'sas-test' },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
  shell: { openExternal: jest.fn() },
  dialog: {
    showMessageBox: jest.fn(),
  },
}));
jest.mock('electron-store', () =>
  jest.fn().mockImplementation(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn(), has: jest.fn(() => false) }))
);
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(() => null),
  },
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
const mockActivations: string[] = [];
const mockOwners: Array<number | undefined> = [];
const mockDeckStopsS658: string[] = [];
jest.mock('../../services/core-deck-play', () => {
  const actual = jest.requireActual('../../services/core-deck-play') as Record<string, unknown>;
  return {
    ...actual,
    coreDeckStop: async (deckId: string) => {
      mockDeckStopsS658.push(deckId);
      return { success: true };
    },
    coreDeckSetActiveScene: async (req: { deckId: string; contentId: string; playbackOwner?: number }) => {
      mockOwners.push(req.playbackOwner);
      mockActivations.push(`${req.deckId}:${req.contentId}`);
      return { success: true, sceneId: req.contentId };
    },
  };
});

import { ipcMain } from 'electron';
import {
  installIpcProjectWriteGate,
  shouldGateIpcChannel,
  CORE_AWARE_IPC_CHANNELS,
  type IpcHandleRegistrar,
} from '../../services/project-write-gate';
import { registerProjectBindingHandlers } from '../project-binding';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreScenes, findCoreScene } from '../../services/core-document';
import { _setSceneCopyEngineForTests } from '../../tools/core/core-scene-copy-handlers';
import { _setCoreExportDepsForTests, coreExportSceneIpc } from '../../services/core-scene-export';
import { installFakeCore, uninstallFakeCore } from '../../services/__tests__/fixtures/core-s4-fake-core';
import { FakeSceneCopyCore } from '../../services/__tests__/fixtures/core-scene-copy-fake';
import { IDS } from '../../services/__tests__/fixtures/core-s3-transcripts';

installIpcProjectWriteGate(ipcMain as unknown as IpcHandleRegistrar);

const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => {
  const h = mockHandlers.get(channel);
  if (!h) throw new Error(`no handler for ${channel}`);
  return h({}, ...args);
};

let fake: FakeSceneCopyCore;
let dir: string;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockHandlers.clear();
  registerProjectBindingHandlers();
  fake = new FakeSceneCopyCore();
  installFakeCore(fake);
  _setSceneCopyEngineForTests(async () => fake);
  mockEvents.length = 0;
  mockActivations.length = 0;
  mockOwners.length = 0;
  mockDeckStopsS658.length = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's658-'));
});

afterEach(() => {
  uninstallFakeCore();
  _setSceneCopyEngineForTests(null);
  _setCoreExportDepsForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

const doc = () => activeCoreDocument()!.doc;

describe('S-658: the Scenes list on a core project reaches the core handlers of its tool twins', () => {
  it('project-binding:create-scene: scene_create (one scene.insert), the new id in the legacy row shape; "" gets the default name', async () => {
    const before = coreScenes(doc().project).length;
    const r = (await invoke('project-binding:create-scene', '', '#ff0000')) as Record<string, unknown>;
    expect(r.error).toBeUndefined();
    expect(r).toEqual(expect.objectContaining({ success: true, name: `Scene ${before + 1}` }));
    const id = r.id as string;
    expect(findCoreScene(doc().project, id)?.scene.name).toBe(`Scene ${before + 1}`);
    expect(coreScenes(doc().project)).toHaveLength(before + 1);
    expect(mockEvents).toEqual([{ type: 'scene:created', payload: { sceneId: id, name: `Scene ${before + 1}` } }]);
  });

  it('project-binding:delete-scene: scene_delete (scene.remove), {success, newActiveSceneId}', async () => {
    expect(findCoreScene(doc().project, IDS.chorus)).not.toBeNull();
    const r = (await invoke('project-binding:delete-scene', IDS.chorus)) as Record<string, unknown>;
    expect(r).toEqual(expect.objectContaining({ success: true }));
    expect('newActiveSceneId' in r).toBe(true);
    expect(findCoreScene(doc().project, IDS.chorus)).toBeNull();
    expect(mockEvents).toEqual([{ type: 'scene:deleted', payload: { sceneId: IDS.chorus } }]);
  });

  it('create-scene keeps the colour as the scene\'s meta app.color, and the project DTO shows it', async () => {
    const r = (await invoke('project-binding:create-scene', 'Bridge', '#ff8800')) as Record<string, unknown>;
    expect(r.success).toBe(true);
    const scene = findCoreScene(doc().project, r.id as string)!.scene;
    expect(scene.meta['app.color']).toBe('#ff8800');
    const { coreCurrentProjectResponse } = await import('../../services/core-document-runtime');
    const dto = coreCurrentProjectResponse() as unknown as { project: { scenes: Array<{ id: string; color: string | null }> } };
    expect(dto.project.scenes.find((s) => s.id === r.id)?.color).toBe('#ff8800');
  });

  it('deleting the scene deck A has active stops deck A first (v1\'s rule), then removes it; another scene leaves deck A alone', async () => {
    const active = doc().session.decks['loop-a'].activeSceneId;
    expect(active).not.toBeNull();
    const other = coreScenes(doc().project).map((p) => p.scene.id).find((id) => id !== active)!;
    expect((await invoke('project-binding:delete-scene', other)) as Record<string, unknown>).toMatchObject({ success: true });
    expect(mockDeckStopsS658).toEqual([]);
    const r = (await invoke('project-binding:delete-scene', active)) as Record<string, unknown>;
    expect(r).toMatchObject({ success: true });
    expect(mockDeckStopsS658).toEqual(['loop-a']);
    expect(findCoreScene(doc().project, active as string)).toBeNull();
  });

  it('project-binding:duplicate-scene: scene_duplicate (scene.duplicate), {success, dbScene, …}', async () => {
    const r = (await invoke('project-binding:duplicate-scene', IDS.verse)) as { success: boolean; dbScene?: { id: string; displayName: string } };
    expect(r.success).toBe(true);
    expect(fake.duplicates).toHaveLength(1);
    expect(fake.duplicates[0]).toEqual(expect.objectContaining({ sourceSceneId: IDS.verse, newName: 'Verse (copy)' }));
    const copyId = r.dbScene!.id;
    expect(r.dbScene!.displayName).toBe('Verse (copy)');
    expect(findCoreScene(doc().project, copyId)).not.toBeNull();
    expect(mockEvents.map((e) => e.type)).toEqual(['scene:created']);
  });

  it('project-binding:switch-active-scene: scene_activate (loop-a\'s active scene), a boolean, the legacy body never runs', async () => {
    const r = await invoke('project-binding:switch-active-scene', IDS.chorus);
    expect(r).toBe(true);
    expect(mockActivations).toEqual([`loop-a:${IDS.chorus}`]);
    expect(mockEvents).toEqual([{ type: 'scene:activated', payload: { sceneId: IDS.chorus } }]);
  });

  it('discards an accepted reply if the same song reopened during selection', async () => {
    const { playbackOwnerId } = await import('../../services/core-project-state');
    const { coreSwitchActiveScene } = await import('../../services/core-scene-ipc');
    const old = playbackOwnerId(activeCoreDocument()!.store.getPlaybackSession()!);
    const ok = await coreSwitchActiveScene(IDS.chorus, async (action, params) => {
      expect(params).toEqual({ sceneId: IDS.chorus, playbackOwner: old, byPage: true });
      uninstallFakeCore();
      installFakeCore(new FakeSceneCopyCore());
      return { action, success: true, message: 'accepted' };
    }, old);
    expect(ok).toBe(false);
    expect(mockEvents).toEqual([]);
  });

  it('refuses a stale bound activation after reopening identical scene IDs', async () => {
    const { playbackOwnerId } = await import('../../services/core-project-state');
    const owner = () => playbackOwnerId(activeCoreDocument()!.store.getPlaybackSession()!);
    const old = owner();
    uninstallFakeCore();
    installFakeCore(new FakeSceneCopyCore());
    const current = owner();
    expect(current).not.toBe(old);
    expect(await invoke('project-binding:switch-active-scene', IDS.chorus, old)).toBe(false);
    expect(mockActivations).toEqual([]);
    expect(mockEvents).toEqual([]);
    expect(await invoke('project-binding:switch-active-scene', IDS.chorus, current)).toBe(true);
    expect(mockOwners).toEqual([current]);
    expect(mockEvents).toHaveLength(1);
  });

  it('a read-only document: create / delete / duplicate are refused by the gate; the selection still runs', async () => {
    uninstallFakeCore();
    installFakeCore(new FakeSceneCopyCore(), { readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' });
    for (const [ch, arg] of [
      ['project-binding:create-scene', 'X'],
      ['project-binding:delete-scene', IDS.chorus],
      ['project-binding:duplicate-scene', IDS.verse],
    ] as const) {
      expect(await invoke(ch, arg)).toEqual(expect.objectContaining({ success: false, errorCode: 'read_only_project' }));
    }
    expect(await invoke('project-binding:switch-active-scene', IDS.chorus)).toBe(true);
  });
});

describe('S-658: audio:exportScene on a core project runs export_audio\'s core path', () => {
  // engine-load.ts's handler forks to coreExportSceneIpc on a core project (its import chain loads main/index.ts, so
  // the body is driven here with the save dialog as its argument); the gate lets the channel through.
  it('the gate lets audio:exportScene through on a core project, read-only too (it writes no document)', () => {
    expect(shouldGateIpcChannel('audio:exportScene')).toBe(true);
    expect(CORE_AWARE_IPC_CHANNELS.has('audio:exportScene')).toBe(true);
  });

  it('renders the scene through the core, copies it to the chosen file, no legacy engine or DB', async () => {
    const rendered = path.join(dir, 'render.wav');
    fs.writeFileSync(rendered, Buffer.from('RIFF0000WAVEfake'));
    const calls: string[] = [];
    _setCoreExportDepsForTests({
      engine: async () => ({
        sceneRenderOnly: async (sceneId: string) => {
          calls.push(sceneId);
          return { ok: true, data: { success: true, outputPath: rendered, durationSeconds: 8, fileSizeBytes: 16 } };
        },
      }),
      sampleRate: async () => 48_000,
      withRenderLock: async (_k, fn) => fn(),
    });
    const out = path.join(dir, 'out.wav');
    const asked: string[] = [];
    const r = await coreExportSceneIpc(IDS.verse, 'Verse', async (p: string) => {
      asked.push(p);
      return out;
    });
    expect(asked).toEqual(['Verse.wav']);
    expect(r).toEqual({ success: true, filePath: out });
    expect(calls).toEqual([IDS.verse]);
    expect(fs.readFileSync(out).toString()).toBe('RIFF0000WAVEfake');
  });

  it.each(['dialog', 'render', 'copy'])('retains the existing WAV when a same-ID document reopens during %s', async phase => {
    const rendered = path.join(dir, 'render.wav');
    const target = path.join(dir, 'out.wav');
    fs.writeFileSync(rendered, Buffer.from('RIFF0000WAVEfake'));
    fs.writeFileSync(target, 'existing');
    const { updateCurrentCoreProject } = await import('../../services/core-project-state');
    const change = () => updateCurrentCoreProject({ openEpoch: 'different-session' });
    const renders: string[] = [];
    _setCoreExportDepsForTests({
      engine: async () => ({
        sceneRenderOnly: async (sceneId: string) => {
          renders.push(sceneId);
          if (phase === 'render') change();
          return { ok: true, data: { success: true, outputPath: rendered, durationSeconds: 8, fileSizeBytes: 16 } };
        },
      }),
      sampleRate: async () => 48_000,
      withRenderLock: async (_k, fn) => fn(),
    });
    if (phase === 'copy') {
      const promises = jest.requireActual<typeof import('fs/promises')>('fs/promises');
      const copy = promises.copyFile;
      jest.spyOn(promises, 'copyFile').mockImplementationOnce(async (...args) => {
        await copy(...args);
        change();
      });
    }
    const result = await coreExportSceneIpc(IDS.verse, 'Verse', async () => {
      if (phase === 'dialog') change();
      return target;
    });
    expect(fs.readFileSync(target, 'utf8')).toBe('existing');
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/project changed/i) });
    expect(renders).toEqual(phase === 'dialog' ? [] : [IDS.verse]);
    expect(fs.readdirSync(dir).sort()).toEqual(['out.wav', 'render.wav']);
  });

  it.each(['warning', 'replacement', 'copy refusal'])('cleans staged output and preserves the WAV contract on %s', async scenario => {
    const rendered = path.join(dir, 'render.wav');
    const target = path.join(dir, 'out.wav');
    if (scenario !== 'copy refusal') fs.writeFileSync(rendered, 'RIFF0000WAVEfake');
    fs.writeFileSync(target, 'previous');
    if (scenario === 'warning') {
      findCoreScene(doc().project, IDS.verse)!.scene.levelDb = -3;
      const levels = await import('../../services/scene-level-service');
      jest.spyOn(levels, 'applySceneLevelToFile').mockRejectedValueOnce(new Error('mock level failure'));
    }
    _setCoreExportDepsForTests({
      engine: async () => ({
        sceneRenderOnly: async () => ({ ok: true, data: { success: true, outputPath: rendered, durationSeconds: 8, fileSizeBytes: 16 } }),
      }),
      sampleRate: async () => 48_000,
      withRenderLock: async (_k, fn) => fn(),
    });
    const result = await coreExportSceneIpc(IDS.verse, 'Verse', async () => target);
    if (scenario === 'copy refusal') {
      expect(result).toMatchObject({ success: false });
      expect(fs.readFileSync(target, 'utf8')).toBe('previous');
    } else {
      expect(result).toMatchObject({ success: true, filePath: target });
      if (scenario === 'warning') expect(result).toMatchObject({ warning: expect.stringContaining('mock level failure') });
      expect(fs.readFileSync(target, 'utf8')).toBe('RIFF0000WAVEfake');
    }
    expect(fs.readdirSync(dir).filter(name => name.startsWith('.scene-export-'))).toEqual([]);
  });

  it('a cancelled dialog renders nothing', async () => {
    const calls: string[] = [];
    _setCoreExportDepsForTests({
      engine: async () => ({
        sceneRenderOnly: async (sceneId: string) => {
          calls.push(sceneId);
          return { ok: false, error: 'not expected' };
        },
      }),
    });
    expect(await coreExportSceneIpc(IDS.verse, undefined, async () => null)).toEqual({ success: false, canceled: true });
    expect(calls).toEqual([]);
  });
});

describe('S-658: the channels that write no document run on a core project (read-only too)', () => {
  const NO_DOCUMENT: ReadonlyArray<readonly [string, unknown[]]> = [
    ['store:set', ['appSettings', { a: 1 }]],
    ['store:delete', ['appSettings']],
    ['plugin:setEnabled', ['sas-drum-plugin', false]],
    ['plugin:install', ['https://github.com/x/y']],
    ['plugin:installMissing', [[]]],
    ['plugin:remove', ['x']],
    ['plugin:reorder', [['a', 'b']]],
    ['pack:cancel-download', ['pack-1']],
    ['sample-pack:cancel-download', ['pack-1']],
  ];

  for (const [channel, args] of NO_DOCUMENT) {
    it(`${channel} reaches its handler through the real gate`, async () => {
      expect(shouldGateIpcChannel(channel)).toBe(true);
      expect(CORE_AWARE_IPC_CHANNELS.has(channel)).toBe(true);
      const seen: unknown[][] = [];
      (ipcMain as unknown as IpcHandleRegistrar).handle(channel, async (_e: unknown, ...a: unknown[]) => {
        seen.push(a);
        return { success: true };
      });
      expect(await invoke(channel, ...args)).toEqual({ success: true });
      uninstallFakeCore();
      installFakeCore(new FakeSceneCopyCore(), { readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' });
      expect(await invoke(channel, ...args)).toEqual({ success: true });
      expect(seen).toEqual([args, args]);
    });
  }
});
