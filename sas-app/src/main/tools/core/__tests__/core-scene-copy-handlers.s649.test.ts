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
import { activeCoreDocument, peekCoreDocumentStore } from '../../../services/core-document-runtime';
import { stepCore, submitCoreIntents } from '../../../services/core-write-context';
import { findCoreScene, findCoreTrack } from '../../../services/core-document';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { _setSceneCopyEngineForTests } from '../core-scene-copy-handlers';
import { _setCoreIntentClientForTests, makeCoreIntentClient } from '../../../services/core-intents';
import { _setCoreAppDataClientForTests, makeCoreAppDataClient } from '../../../services/core-app-data';
import { writeCoreSceneContract } from '../../../services/core-scene-contract-service';
import { observeCoreMutations } from '../../../services/core-mutation-evidence';
import { IntentInFlightStore, _setIntentInFlightStoreForTests } from '../../../services/core-intent-inflight';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { runInCoreOperationGuard } from '../../../services/core-operation-guard';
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
  _setIntentInFlightStoreForTests(null);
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

describe('a plug-in is slow to hand over its settings', () => {
  it('the copy is refused in plain words, nothing is left behind, and the next press makes it', async () => {
    fake.failNextFacade = { method: 'scene.duplicate', errorCode: 'ENGINE_BUSY',
      error: "An effect's latest edit is not captured yet (its chain is being rebuilt); nothing was copied; retry", details: { retryable: true, sourceSlotIds: ['slot-1'] } };
    const before = loopA().length;
    const depth = doc().undo.depth;
    const r = await run('scene_duplicate', { sceneId: IDS.verse });
    expect(r).toMatchObject({ success: false, message: 'A plug-in is still handing over its latest settings, so nothing was copied. Try again in a moment.', error: 'engine_busy', remediation: { retryable: true } });
    expect(loopA()).toHaveLength(before);
    expect(doc().undo.depth).toBe(depth);
    expect((await run('scene_duplicate', { sceneId: IDS.verse })).success).toBe(true);
    expect(loopA()).toHaveLength(before + 1);
  });
});

describe('S-1118 (B1): a refused duplicate leaves history and the document alone', () => {
  const tempo = async (bpm: number): Promise<void> => {
    expect((await submitCoreIntents([{ command: 'project.setTempo', params: { bpm } }])).ok).toBe(true);
  };

  it.each([
    ['SEQ_CONFLICT', 'the document moved on'],
    ['COPY_TIMEOUT', 'the copy did not finish in time'],
  ])('%s: nothing is read or changed, and the next undo undoes the edit before it', async (errorCode, error) => {
    await tempo(90);
    const before = JSON.stringify(doc());
    const resync = jest.spyOn(peekCoreDocumentStore()!, 'resync');
    fake.failNextFacade = { method: 'scene.duplicate', errorCode, error };
    const r = await run('scene_duplicate', { sceneId: IDS.chorus });
    expect(r.success).toBe(false);
    expect(JSON.stringify(doc())).toBe(before);
    expect(resync).not.toHaveBeenCalled();
    expect((await stepCore(true)).ok).toBe(true);
    expect(doc().project.tempo).toBe(120);
  });

  it('a duplicate whose reply was lost (UNCERTAIN) re-reads the document once', async () => {
    const resync = jest.spyOn(peekCoreDocumentStore()!, 'resync');
    fake.failNextFacade = { method: 'scene.duplicate', error: "socket hang up ('scene.duplicate' may already have been applied)" };
    const r = await run('scene_duplicate', { sceneId: IDS.chorus });
    expect(r.success).toBe(false);
    expect(resync).toHaveBeenCalledTimes(1);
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

describe('mixed audio scene duplication', () => {
  const epoch = '1122334455667788';
  const source = 'audio/' + 'a'.repeat(64) + '.wav';
  const audioId = '01234567-89ab-4cde-8123-456789abcdef';
  const note = { pitch: 60, start: 0, dur: 12000, vel: 96 };
  let snapshotReads = 0;
  let race = false;
  let incomplete = false;
  let panelData = false;
  let unknownNote = false;
  let readback = '';

  beforeEach(() => {
    snapshotReads = 0;
    race = incomplete = panelData = unknownNote = false;
    const decks = fake.project.decks as Array<{ scenes: Array<{ tracks: Record<string, unknown>[] }> }>;
    const pad = decks[0].scenes.flatMap(s => s.tracks).find(t => t.id === IDS.chorusPad)!;
    pad.audioClips = [{ id: audioId, source, rate: 44100, startFrames: 120, offsetFrames: 35, lengthFrames: 900, gainDb: -3 }];
    pad.meta = {};
    pad.data = {};
    const original = fake.initialSnapshot.bind(fake);
    fake.initialSnapshot = () => ({ ...original(), openEpoch: epoch });
    readback = '';
    const projectClient = fake.projectClient.bind(fake);
    fake.projectClient = () => {
      const client = projectClient();
      if (!client.snapshot) throw new Error('Missing snapshot fixture');
      const snapshot = client.snapshot.bind(client);
      client.snapshot = async () => {
        const result = await snapshot();
        if (!result.ok) return result;
        const raw = result.data.raw as Record<string, unknown>;
        raw.openEpoch = readback === 'epoch' ? '9988776655443322' : epoch;
        if (readback === 'audio' || readback === 'offset') {
          const project = raw.project as { decks: Array<{ scenes: Array<{ name: string; tracks: Array<{ audioClips: Array<{ offsetFrames: number }> }> }> }> };
          const clips = project.decks[0].scenes.find(s => s.name.endsWith(' (copy)'))?.tracks[0].audioClips;
          if (clips?.length && readback === 'audio') clips.splice(0);
          if (clips?.length && readback === 'offset') clips[0].offsetFrames++;
        }
        return result;
      };
      return client;
    };
    _setIntentInFlightStoreForTests(new IntentInFlightStore(join(tmpdir(), randomUUID() + '.json')));
    installFakeCore(fake, { openEpoch: epoch });
    const reader = {
      coreHostingCall: fake.coreHostingCall.bind(fake),
      coreProjectSnapshot: async () => {
        const data = fake.initialSnapshot();
        if (++snapshotReads > 1 && race) data.openEpoch = '9988776655443322';
        if (panelData) {
          const decks = (data.project as { decks: Array<{ scenes: Array<{ id: string; data: object }> }> }).decks;
          decks[0].scenes.find(s => s.id === IDS.chorus)!.data = { panel: { ref: 'opaque' } };
        }
        return { ok: true as const, data };
      },
      coreProjectClips: async (ids: string[]) => ({
        ok: true as const, data: { clips: incomplete ? [] : ids.map(id => ({ id, notes: [unknownNote ? { ...note, extra: 1 } : note] })) },
      }),
    };
    _setSceneCopyEngineForTests(async () => reader);
  });

  it('submits both kinds of clips in one revision-bound insert', async () => {
    const seq = fake.seq;
    const r = await run('scene_duplicate', { sceneId: IDS.chorus });
    expect(r.success).toBe(true);
    expect(fake.duplicates).toHaveLength(0);
    expect(fake.submits()).toHaveLength(1);
    const sent = fake.submits()[0];
    expect(sent).toMatchObject({ command: 'scene.insert', baseSeq: seq });
    const copy = findCoreScene(doc().project, String(r.changes?.newSceneId))!.scene;
    expect(copy.tracks[0].audioClips[0]).toMatchObject({ source, offsetFrames: 35, startFrames: 120, lengthFrames: 900, gainDb: -3 });
    expect(copy.tracks[0].audioClips[0].id).not.toBe(audioId);
    expect(sent.params).toMatchObject({ clips: [{ id: copy.tracks[0].clipId, notes: [note] }] });
    expect(fake.seq).toBe(seq + 1);
    expect(r.events?.map(e => e.type)).toEqual(['scene:created']);
  });

  it.each(['panel data', 'a frozen track', 'layers'])('copies a scene with a recording and %s: Core\'s copy, then the recording, one undo step', async (what) => {
    const decks = fake.project.decks as Array<{ scenes: Array<{ id: string; data: object; tracks: Record<string, unknown>[] }> }>;
    const chorus = decks[0].scenes.find((s) => s.id === IDS.chorus)!;
    const pad = chorus.tracks[0];
    if (what === 'panel data') chorus.data = { panel: { ref: 'opaque' } };
    if (what === 'layers') Object.assign(pad, { altGroupId: 'g', altOrder: 0 });
    if (what === 'a frozen track') {
      chorus.tracks.push({ ...pad, id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1', name: 'Frozen', clipId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
        audioClips: [{ ...(pad.audioClips as object[])[0], id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3' }], meta: { 'app.freeze': {} } });
    }
    installFakeCore(fake, { openEpoch: epoch });
    const r = await run('scene_duplicate', { sceneId: IDS.chorus });
    expect(r).toMatchObject({ success: true });
    const copy = findCoreScene(doc().project, String(r.changes?.newSceneId))!.scene;
    expect(copy.tracks[0].audioClips).toEqual([expect.objectContaining({ source, offsetFrames: 35, startFrames: 120, lengthFrames: 900, gainDb: -3 })]);
    expect(copy.tracks[0].audioClips[0].id).not.toBe(audioId);
    // a frozen track's own recordings come with Core's copy; its rendered stem never does
    expect(copy.tracks.slice(1).flatMap((t) => t.audioClips)).toEqual([]);
    expect(fake.duplicates).toHaveLength(1);
    expect(fake.submits().map((x) => x.group)).toEqual(fake.submits().map(() => fake.duplicates[0].group));
    expect(fake.duplicates[0].group).toEqual(expect.any(String));
  });

  it('keeps the order of the tracks', async () => {
    const decks = fake.project.decks as Array<{ scenes: Array<{ id: string; tracks: Record<string, unknown>[] }> }>;
    const chorus = decks[0].scenes.find((s) => s.id === IDS.chorus)!;
    chorus.tracks.push({ ...chorus.tracks[0], id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1', name: 'Last', clipId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2', chain: [], audioClips: [] });
    installFakeCore(fake, { openEpoch: epoch });
    const r = await run('scene_duplicate', { sceneId: IDS.chorus });
    expect(r.success).toBe(true);
    const copy = findCoreScene(doc().project, String(r.changes?.newSceneId))!.scene;
    expect(copy.tracks.map((t) => t.name)).toEqual([`${String(chorus.tracks[0].name)} (copy)`, 'Last (copy)']);
  });

  it('takes the copy out again when its recordings cannot be placed', async () => {
    const decks = fake.project.decks as Array<{ scenes: Array<{ id: string; data: object }> }>;
    decks[0].scenes.find((s) => s.id === IDS.chorus)!.data = { panel: { ref: 'opaque' } };
    fake.failAfterCopy = { errorCode: 'ENGINE_BUSY', error: 'busy' };
    installFakeCore(fake, { openEpoch: epoch });
    const before = doc().project.decks[0].scenes.map((s) => s.id);
    const r = await run('scene_duplicate', { sceneId: IDS.chorus });
    expect(r.success).toBe(false);
    expect(doc().project.decks[0].scenes.map((s) => s.id)).toEqual(before);
  });

  it.each([IDS.verse, IDS.chorus])('accounts for contract upload on %s independently from the panel queue', async sceneId => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    const client = makeCoreAppDataClient(async () => ({ coreAppDataCall: async () => {
      entered = true;
      await gate;
      return { ok: false, errorCode: 'INVALID_PARAMS', error: 'mock refusal' };
    } }));
    _setCoreAppDataClientForTests(client);
    const pending = writeCoreSceneContract(sceneId, 'A new prompt');
    try {
      const r = await run('scene_duplicate', { sceneId: IDS.chorus });
      expect(entered).toBe(true);
      expect(r.success).toBe(sceneId !== IDS.chorus);
      expect(fake.submits()).toHaveLength(sceneId === IDS.chorus ? 0 : 1);
    } finally {
      release();
      await pending;
      _setCoreAppDataClientForTests(null);
    }
  });

  it.each([true, false])('checks final admission after engine acquisition and retains observation, edited=%s', async edited => {
    let ready = true;
    registerCorePanelDataPort({
      get: async () => null, getAll: async () => ({}), set: async () => undefined, delete: async () => undefined,
      captureSceneCopy: () => () => ready,
    });
    const submit = fake.coreIntentSubmit.bind(fake);
    fake.coreIntentSubmit = async params => {
      const result = await submit(params);
      if (result.ok) result.data = { ...result.data as object, openEpoch: epoch };
      return result;
    };
    _setCoreIntentClientForTests(makeCoreIntentClient(async () => {
      ready = !edited;
      return fake;
    }));
    const guard = (): void => undefined;
    const outcomes: string[] = [];
    observeCoreMutations(guard, event => outcomes.push(event.outcome));
    const r = await runInCoreOperationGuard(guard, () => run('scene_duplicate', { sceneId: IDS.chorus }));
    if (!edited && !r.success) throw new Error(JSON.stringify({ r, outcomes }));
    expect(r.success).toBe(!edited);
    expect(fake.submits()).toHaveLength(edited ? 0 : 1);
    expect(outcomes).toEqual(edited ? [] : ['unknown', 'accepted']);
    if (!edited) expect(fake.submits()[0]).not.toHaveProperty('beforeSingleSubmit');
  });

  it.each([0, 2])('rejects pending panel data after %s snapshot reads without writing', async limit => {
    registerCorePanelDataPort({
      get: async () => null, getAll: async () => ({}), set: async () => undefined, delete: async () => undefined,
      captureSceneCopy: () => () => snapshotReads < limit,
    });
    const r = await run('scene_duplicate', { sceneId: IDS.chorus });
    expect(r.success).toBe(false);
    expect(fake.submits()).toHaveLength(0);
    expect(r.events ?? []).toHaveLength(0);
  });

  it.each(['epoch', 'audio', 'offset', 'drop', 'timeout'])('does not announce a copy on %s ambiguity or replay the write', async mode => {
    if (mode === 'drop') fake.dropAfterSend = true;
    else if (mode === 'timeout') fake.failNext = { errorCode: 'RPC_TIMEOUT', error: 'No reply' };
    else readback = mode;
    const r = await run('scene_duplicate', { sceneId: IDS.chorus });
    expect(fake.submits()).toHaveLength(1);
    expect(fake.duplicates).toHaveLength(0);
    expect(r.success).toBe(false);
    expect(r.remediation?.retryable).toBe(false);
    expect(r.events ?? []).toHaveLength(0);
  });

  it.each(['reopen', 'missing', 'panel', 'unknown'])('refuses %s before any scene is written', async mode => {
    race = mode === 'reopen';
    incomplete = mode === 'missing';
    panelData = mode === 'panel';
    unknownNote = mode === 'unknown';
    const r = await run('scene_duplicate', { sceneId: IDS.chorus });
    expect(r.success).toBe(false);
    expect(fake.duplicates).toHaveLength(0);
    expect(fake.submits()).toHaveLength(0);
  });
});
