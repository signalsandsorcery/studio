/**
 * @jest-environment node
 *
 * S-649 (sas-engine-core ADR 0006 D34): scene_duplicate, scene_move_track and a panel's row order on a core project,
 * through the registry (the HTTP / MCP / CLI door) and the panel host:
 *   - scene_duplicate: ONE `scene.duplicate {sourceSceneId, newName "<name> (copy)", targetDeckId, index}` with the
 *     call's actor and group, the copy landing LAST among the deck's user scenes (Q2);
 *   - scene_move_track: ONE `track.move` to the end of the target scene, out of its bus (Q4); an arrangement layer on the
 *     track is the core's TRACK_IN_USE (D34(f)), nothing moved and the reason in the reply;
 *   - reorderTracks: the scene's `panelTrackOrder` through the panel data port, read back by getPluginTracks; its undo
 *     class is the ledger's `undo: false` (Q3).
 * The legacy handlers never run; the legacy engine and the music DB are never touched (D-452).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { findCoreScene, findCoreTrack } from '../../../services/core-document';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { _setSceneCopyEngineForTests } from '../core-scene-copy-handlers';
import { classifyHostMethodForCore } from '../../../services/plugin-host-core-classification';
import { dispatchCoreHostMethod, PANEL_TRACK_ORDER_KEY } from '../../../services/core-host-methods';
import { registerCorePanelDataPort, type CorePanelDataPort } from '../../../services/core-panel-data-port';
import { undoClassForPanelKey } from '../../../services/core-data-undo-ledger';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import type { PluginTrackHandle } from '../../../../shared/types/plugin-sdk.types';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { FakeSceneCopyCore } from '../../../services/__tests__/fixtures/core-scene-copy-fake';
import { IDS, PROJECT_REF_ID } from '../../../services/__tests__/fixtures/core-s3-transcripts';

let fake: FakeSceneCopyCore;
const registry = ToolRegistry.getInstance();

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
}

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const doc = () => activeCoreDocument()!.doc;
const loopA = () => doc().project.decks.find((d) => d.id === 'loop-a')!.scenes;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  fake = new FakeSceneCopyCore();
  installFakeCore(fake);
  _setSceneCopyEngineForTests(async () => fake);
});

afterEach(() => {
  _setSceneCopyEngineForTests(null);
  registerCorePanelDataPort(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('the ledgers', () => {
  it('routes scene_duplicate, scene_move_track and reorderTracks on core projects', () => {
    expect(classifyToolForCore('scene_duplicate')).toEqual({ core: 'native', route: 'core' });
    expect(classifyToolForCore('scene_move_track')).toEqual({ core: 'native', route: 'core' });
    expect(CORE_TOOL_HANDLERS.scene_duplicate).toBeDefined();
    expect(CORE_TOOL_HANDLERS.scene_move_track).toBeDefined();
    expect(classifyHostMethodForCore('reorderTracks')).toEqual({ core: 'route' });
    // Q3: the row order is bookkeeping, never undone.
    expect(undoClassForPanelKey('sas-synth', PANEL_TRACK_ORDER_KEY)).toBe(false);
  });
});

describe('scene_duplicate', () => {
  it('sends ONE scene.duplicate that lands the copy last in its deck, with the call\'s actor and group', async () => {
    const users = loopA().length;
    const r = await run('scene_duplicate', { sceneId: IDS.verse });
    expect(r.success).toBe(true);
    expect(fake.duplicates).toHaveLength(1);
    const sent = fake.duplicates[0]!;
    expect(sent).toMatchObject({ sourceSceneId: IDS.verse, newName: 'Verse (copy)', targetDeckId: 'loop-a', index: users });
    expect(typeof sent.actor).toBe('string');
    expect(String(sent.group)).toMatch(/^plan:/);
    const c = r.changes as Record<string, unknown>;
    expect(c.newSceneId).toEqual(c.newSceneDbId);
    expect(c.sourceSceneDbId).toBe(IDS.verse);
    expect(c.position).toBe(users);
    const last = loopA()[loopA().length - 1]!;
    expect(last.id).toBe(c.newSceneId);
    expect(last.name).toBe('Verse (copy)');
    expect(c.tracksCopied).toBe(findCoreScene(doc().project, IDS.verse)!.scene.tracks.length);
    expect((r.events ?? []).map((e) => e.type)).toEqual(['scene:created']);
  });

  it('duplicates the active scene when no scene is named', async () => {
    const r = await run('scene_duplicate', {});
    expect(r.success).toBe(true);
    expect(fake.duplicates[0]).toMatchObject({ sourceSceneId: IDS.verse });
  });

  it('answers the core\'s refusal as a failure, nothing added', async () => {
    fake.failNextFacade = { method: 'scene.duplicate', errorCode: 'INVALID_PARAMS', error: 'Invalid params: /index' };
    const before = loopA().length;
    const r = await run('scene_duplicate', { sceneId: IDS.chorus });
    expect(r.success).toBe(false);
    expect(loopA()).toHaveLength(before);
  });
});

describe('scene_move_track', () => {
  it('is ONE track.move to the end of the target scene, out of its bus', async () => {
    const dest = findCoreScene(doc().project, IDS.chorus)!.scene;
    const count = dest.tracks.length;
    const before = fake.submits().length;
    const r = await run('scene_move_track', { trackId: IDS.lead, targetSceneId: IDS.chorus });
    expect(r.success).toBe(true);
    const sent = fake.submits().slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ command: 'track.move', params: { trackId: IDS.lead, sceneId: IDS.chorus, index: count, busId: null } });
    const place = findCoreTrack(doc().project, IDS.lead)!;
    expect(place.scene.id).toBe(IDS.chorus);
    const t = findCoreScene(doc().project, IDS.chorus)!.scene.tracks;
    expect(t[t.length - 1]!.id).toBe(IDS.lead);
  });

  it('takes a bussed track out of its bus (a bus is its scene\'s)', async () => {
    expect(findCoreTrack(doc().project, IDS.drums)!.track.busId).toBe(IDS.drumBus);
    const before = fake.submits().length;
    const r = await run('scene_move_track', { trackId: IDS.drums, targetSceneId: IDS.chorus });
    expect(r.success).toBe(true);
    expect(fake.submits().slice(before)[0]).toMatchObject({ command: 'track.move', params: { trackId: IDS.drums, sceneId: IDS.chorus, busId: null } });
  });

  it('leaves a track already in the target scene in place, sending nothing', async () => {
    const before = fake.submits().length;
    const r = await run('scene_move_track', { trackId: IDS.lead, targetSceneId: IDS.verse });
    expect(r.success).toBe(true);
    expect((r.changes as Record<string, unknown>).alreadyInScene).toBe(true);
    expect(fake.submits().length).toBe(before);
  });

  it('answers TRACK_IN_USE when an arrangement layer references the track: nothing moves, the reason is named', async () => {
    fake.layered.add(IDS.lead);
    const r = await run('scene_move_track', { trackId: IDS.lead, targetSceneId: IDS.chorus });
    expect(r.success).toBe(false);
    expect(r.error).toBe('track_in_use');
    expect(r.message).toMatch(/arrangement plays it/);
    expect(findCoreTrack(doc().project, IDS.lead)!.scene.id).toBe(IDS.verse);
  });
});

describe('scene_move_track: the pin (NIT 1)', () => {
  it('a document that moved on under the {baseSeq, baseEpoch} pin is a retryable refusal that says try again; nothing moves', async () => {
    fake.failNext = { errorCode: 'SEQ_CONFLICT', error: 'baseSeq 3 is not the head (4)', details: { seq: 4 } };
    const r = await run('scene_move_track', { trackId: IDS.lead, targetSceneId: IDS.chorus });
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/project changed.*try again/);
    expect(r.remediation).toMatchObject({ category: 'concurrent_mutation_rejected', retryable: true });
    expect(findCoreTrack(doc().project, IDS.lead)!.scene.id).toBe(IDS.verse);
    // the same call again lands
    expect((await run('scene_move_track', { trackId: IDS.lead, targetSceneId: IDS.chorus })).success).toBe(true);
  });
});

describe('reorderTracks (the panel host)', () => {
  function recordingPort(): { port: CorePanelDataPort; sets: Array<{ scope: unknown; key: string; value: unknown }> } {
    const store = new Map<string, unknown>();
    const sets: Array<{ scope: unknown; key: string; value: unknown }> = [];
    const k = (scope: unknown, key: string): string => `${JSON.stringify(scope)}|${key}`;
    const port: CorePanelDataPort = {
      get: async (_c, scope, key) => store.get(k(scope, key)) ?? null,
      getAll: async () => ({}),
      set: async (_c, scope, key, value) => {
        sets.push({ scope, key, value });
        store.set(k(scope, key), value);
      },
      delete: async (_c, scope, key) => {
        store.delete(k(scope, key));
      },
    };
    return { port, sets };
  }
  const call = { pluginId: 'sas-synth', activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID };

  it('stores the order as the scene\'s panelTrackOrder and getPluginTracks reads it back', async () => {
    const { port, sets } = recordingPort();
    registerCorePanelDataPort(port);
    const first = (await dispatchCoreHostMethod(call, 'getPluginTracks', [])) as PluginTrackHandle[];
    expect(first.map((h) => h.id)).toEqual([IDS.lead, IDS.lead2]);
    await dispatchCoreHostMethod(call, 'reorderTracks', [[IDS.lead2, IDS.lead]]);
    expect(sets).toEqual([{ scope: { kind: 'scene', sceneId: IDS.verse }, key: PANEL_TRACK_ORDER_KEY, value: [IDS.lead2, IDS.lead] }]);
    const again = (await dispatchCoreHostMethod(call, 'getPluginTracks', [])) as PluginTrackHandle[];
    expect(again.map((h) => h.id)).toEqual([IDS.lead2, IDS.lead]);
    // No intent: the order is panel data, never a document write of its own.
    expect(fake.submits().filter((s) => s.command === 'track.move')).toHaveLength(0);
  });

  it('keeps unsaved tracks after the saved ones, and refuses an order that is not a list of ids', async () => {
    const { port } = recordingPort();
    registerCorePanelDataPort(port);
    await dispatchCoreHostMethod(call, 'reorderTracks', [[IDS.lead2]]);
    const got = (await dispatchCoreHostMethod(call, 'getPluginTracks', [])) as PluginTrackHandle[];
    expect(got.map((h) => h.id)).toEqual([IDS.lead2, IDS.lead]);
    await expect(dispatchCoreHostMethod(call, 'reorderTracks', ['x'])).rejects.toThrow(/array of track ids/);
  });
});
