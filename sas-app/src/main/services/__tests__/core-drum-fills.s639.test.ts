/**
 * @jest-environment node
 *
 * S-639 B7: the drum panel's drum_fills skill on a project of the engine core, driven through the registry with no UI.
 * S-740 (mgmt's Q6 ruling on #73): SERVED since S-726. The core rotates the fills (S-674 part B) and every render bakes
 * one of them (part C), so the skill runs through the core skill host, and the panel's groupTrackAlternatives /
 * removeTrackAlternative are core host methods (core-alt-group-host.ts: one track.setAltGroup batch, the legacy rules).
 * No music DB, no legacy engine; the door forwards the core-served host methods to the core host dispatcher.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), on: jest.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/nonexistent', getVersion: () => '0.0.0-test', getName: () => 'sas-test', isPackaged: false, getAppPath: () => '/nonexistent' },
}));

type Json = Record<string, unknown>;
const REAL = new Set(['setAltGroupPinned', 'getAltGroupPinStates', 'getPluginTracks', 'groupTrackAlternatives', 'removeTrackAlternative']);
const mockDoor: { calls: Array<{ pluginId: string; method: string; args: unknown[]; sceneId: unknown }>; sceneData: Json } = { calls: [], sceneData: {} };
jest.mock('../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[], sceneId: unknown): Promise<unknown> => {
    mockDoor.calls.push({ pluginId, method, args, sceneId });
    if (REAL.has(method)) {
      const { dispatchCoreHostMethod } = jest.requireActual<typeof import('../core-host-methods')>('../core-host-methods');
      const { PROJECT_REF_ID } = jest.requireActual<typeof import('./fixtures/core-s3-transcripts')>('./fixtures/core-s3-transcripts');
      return dispatchCoreHostMethod({ pluginId, activeSceneId: typeof sceneId === 'string' ? sceneId : null, projectRef: PROJECT_REF_ID }, method, args);
    }
    if (method === 'getAllSceneData') return mockDoor.sceneData;
    return undefined;
  },
}));

import type { GeneratorPlugin, PluginHost, PluginManifest, PluginSkill } from '../../../shared/types/plugin-sdk.types';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { PluginRegistry } from '../plugin-registry';
import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import { getSharedEngine } from '../../../audio-engine/engine-client';
import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from './fixtures/core-s6-fake-core';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreTrack } from '../core-document';
import { coreAltMembership } from '../core-alt-groups';
import { CORE_SERVED_PLUGIN_SKILLS, classifyToolForCore, coreUnavailableReason } from '../../tools/tool-core-classification';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { dispatchCoreHostMethod } from '../core-host-methods';

const DRUM = '@signalsandsorcery/drum-generator';
const FILLS = `plugin:${DRUM}:drum_fills`;

class OwnedFake extends FakeCoreS6 {
  own(trackId: string, meta: Json, fields: Json = {}): void {
    const t = this.track(trackId);
    if (!t) throw new Error(`no track ${trackId}`);
    (t.track as Json).meta = meta;
    Object.assign(t.track as Json, fields);
  }
}

function plugin(id: string, skills: string[]): GeneratorPlugin {
  return {
    id, displayName: id, version: '1.0.0', description: id, generatorType: 'midi',
    activate: async (): Promise<void> => undefined,
    deactivate: async (): Promise<void> => undefined,
    getUIComponent: (() => () => null) as unknown as GeneratorPlugin['getUIComponent'],
    getSettingsSchema: (() => null) as unknown as GeneratorPlugin['getSettingsSchema'],
    getSkills: (): PluginSkill[] => skills.map((s) => ({ id: s, description: s, inputSchema: { type: 'object' } })),
  };
}
const manifest = (id: string): PluginManifest => ({ id, displayName: id, version: '1.0.0', description: id, generatorType: 'midi', main: 'index.js' });

/** The direct PluginHostImpl stand-in: on core none of its methods may run. */
function directHost(): { host: PluginHost; called: string[] } {
  const called: string[] = [];
  const host: Json = {};
  for (const m of ['getAllSceneData', 'getPluginTracks', 'groupTrackAlternatives', 'removeTrackAlternative', 'deleteTrack', 'deleteSceneData', 'createTrack']) {
    host[m] = (): never => { called.push(m); throw new Error(`the direct host's ${m} ran`); };
  }
  host.getActiveSceneId = (): string | null => null;
  return { host: host as unknown as PluginHost, called };
}

const fillMeta = (fillId: string, name: string, unitOrder: number, role: string): Json => ({
  version: 1, fillId, fillName: name, fillPrompt: null, unitOrder, role, sourceTrackDbId: IDS.lead, createdAt: 1,
});

const registry = ToolRegistry.getInstance();
const plugins = PluginRegistry.getInstance();
let fake: OwnedFake;
let direct: ReturnType<typeof directHost>;
const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'agent' });
const altOf = (id: string) => {
  const d = activeCoreDocument()?.doc;
  const p = d ? findCoreTrack(d.project, id) : null;
  return p ? coreAltMembership(p.track) : undefined;
};

beforeEach(async () => {
  for (const m of ['log', 'warn'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registry.clear();
  fake = new OwnedFake();
  fake.own(IDS.lead, { 'app.owner': DRUM, 'app.role': 'kick' });
  // two fills already in the scene, grouped as two units in the document (the typed pair, S-674 part A)
  fake.own(IDS.lead2, { 'app.owner': DRUM, 'app.role': 'snare' }, { altGroupId: 'g-fills', altOrder: 0 });
  fake.own(IDS.bass, { 'app.owner': DRUM, 'app.role': 'tom' }, { altGroupId: 'g-fills', altOrder: 1 });
  installFakeCoreS6(fake);
  mockDoor.calls = [];
  mockDoor.sceneData = { [`track:${IDS.lead2}:fill`]: fillMeta('f1', 'Snare rush', 0, 'snare'), [`track:${IDS.bass}:fill`]: fillMeta('f2', 'Tom roll', 1, 'tom') };
  jest.mocked(getSharedEngine).mockClear();
  direct = directHost();
  plugins.clear();
  plugins.register(plugin(DRUM, ['drum_fills']), manifest(DRUM));
  await plugins.activate(DRUM, direct.host);
});

afterEach(() => {
  expect(getSharedEngine).not.toHaveBeenCalled();
  expect(direct.called).toEqual([]);
  uninstallFakeCoreS6();
  registry.clear();
  plugins.clear();
  jest.restoreAllMocks();
});

const call = (pluginId: string = DRUM, activeSceneId: string | null = IDS.verse) => ({ pluginId, activeSceneId, projectRef: PROJECT_REF_ID });
/** Every alt-group write the fake received (a lone track.setAltGroup or a batch of them). */
const altWrites = (): Json[] => fake.submits().filter((x) => x.command === 'track.setAltGroup' || x.command === 'intent.batch');

describe('S-740: drum_fills is served on a core project (after S-726)', () => {
  it('is classified as a served panel skill, listed as available, with no unavailable reason', () => {
    expect(classifyToolForCore(FILLS)).toEqual({ core: 'native', route: 'as-is', why: 'panel-host' });
    expect(CORE_SERVED_PLUGIN_SKILLS.has(FILLS)).toBe(true);
    expect(coreUnavailableReason(FILLS)).toBeNull();
    const listed = registry.listTools({ includeDeferred: true, includeUnavailable: true }).find((t) => t.name === FILLS);
    expect(listed?.unavailable).toBeUndefined();
    for (const m of ['groupTrackAlternatives', 'removeTrackAlternative']) expect(classifyHostMethodForCore(m)).toEqual({ core: 'route' });
  });

  it('action=list runs the handler over the core: the two fills of the scene, nothing written', async () => {
    const before = fake.submits().length;
    const r = await run(FILLS, { action: 'list' });
    expect(r).toMatchObject({ success: true, changes: { fills: [{ number: 1, name: 'Snare rush', sounds: ['snare'] }, { number: 2, name: 'Tom roll', sounds: ['tom'] }] } });
    expect(mockDoor.calls.map((c) => c.method)).toEqual(expect.arrayContaining(['getAllSceneData', 'getPluginTracks']));
    expect(fake.submits().length).toBe(before);
  });

  it('action=remove takes the fill out of the rotation on the core (its unit; one unit left dissolves the group)', async () => {
    const r = await run(FILLS, { action: 'remove', fill: '1' });
    expect(r).toMatchObject({ success: true });
    expect(mockDoor.calls.find((c) => c.method === 'removeTrackAlternative')).toMatchObject({ args: [IDS.lead2, { unit: true }] });
    expect(altOf(IDS.lead2)).toBeNull();
    expect(altOf(IDS.bass)).toBeNull();
    expect(altWrites()).toHaveLength(1);
  });
});

describe('S-740: the panel\'s groupTrackAlternatives / removeTrackAlternative on core', () => {
  it('groups units the panel owns as ONE batch, extending its existing group (orders kept, new units appended)', async () => {
    await dispatchCoreHostMethod(call(), 'groupTrackAlternatives', [[[IDS.lead2], [IDS.bass], [IDS.lead]]]);
    expect(altOf(IDS.lead2)).toEqual({ groupId: 'g-fills', order: 0 });
    expect(altOf(IDS.bass)).toEqual({ groupId: 'g-fills', order: 1 });
    expect(altOf(IDS.lead)).toEqual({ groupId: 'g-fills', order: 2 });
    expect(altWrites()).toHaveLength(1);
    // a regroup of the same units writes nothing (idempotent, as regroupAllFills relies on)
    await dispatchCoreHostMethod(call(), 'groupTrackAlternatives', [[[IDS.lead2], [IDS.bass], [IDS.lead]]]);
    expect(altWrites()).toHaveLength(1);
  });

  it('removes one member, or its whole unit; a track in no group is the legacy no-op', async () => {
    await dispatchCoreHostMethod(call(), 'groupTrackAlternatives', [[[IDS.lead2], [IDS.bass], [IDS.lead]]]);
    await dispatchCoreHostMethod(call(), 'removeTrackAlternative', [IDS.lead]);
    expect(altOf(IDS.lead)).toBeNull();
    expect(altOf(IDS.bass)).toEqual({ groupId: 'g-fills', order: 1 });
    const n = altWrites().length;
    await dispatchCoreHostMethod(call(), 'removeTrackAlternative', [IDS.lead, { unit: true }]);
    expect(altWrites()).toHaveLength(n);
  });

  it('unit: true takes the whole unit out (a fill of two tracks leaves as one); without it only the track leaves', async () => {
    uninstallFakeCoreS6();
    fake.own(IDS.drums, { 'app.owner': DRUM, 'app.role': 'hat' });
    installFakeCoreS6(fake);
    await dispatchCoreHostMethod(call(), 'groupTrackAlternatives', [[[IDS.lead2], [IDS.bass], [IDS.lead, IDS.drums]]]);
    expect(altOf(IDS.lead)).toEqual({ groupId: 'g-fills', order: 2 });
    expect(altOf(IDS.drums)).toEqual({ groupId: 'g-fills', order: 2 });
    await dispatchCoreHostMethod(call(), 'removeTrackAlternative', [IDS.lead]);
    expect(altOf(IDS.lead)).toBeNull();
    expect(altOf(IDS.drums)).toEqual({ groupId: 'g-fills', order: 2 });
    await dispatchCoreHostMethod(call(), 'groupTrackAlternatives', [[[IDS.drums, IDS.lead]]]);
    await dispatchCoreHostMethod(call(), 'removeTrackAlternative', [IDS.lead, { unit: true }]);
    expect(altOf(IDS.lead)).toBeNull();
    expect(altOf(IDS.drums)).toBeNull();
    // two units are left, so the group stands
    expect(altOf(IDS.lead2)).toEqual({ groupId: 'g-fills', order: 0 });
    expect(altOf(IDS.bass)).toEqual({ groupId: 'g-fills', order: 1 });
  });

  it('refuses with the legacy rules, writing nothing: no active scene, too few ids, a track it does not own, bad shapes', async () => {
    fake.own(IDS.drums, { 'app.owner': 'sas-synth' });
    const before = altWrites().length;
    await expect(dispatchCoreHostMethod(call(DRUM, null), 'groupTrackAlternatives', [[IDS.lead, IDS.lead2]])).rejects.toMatchObject({ code: 'NO_ACTIVE_SCENE' });
    await expect(dispatchCoreHostMethod(call(), 'groupTrackAlternatives', [[IDS.lead]])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(dispatchCoreHostMethod(call(), 'groupTrackAlternatives', [[]])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(dispatchCoreHostMethod(call(), 'groupTrackAlternatives', [[IDS.lead, 7]])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(dispatchCoreHostMethod(call(), 'groupTrackAlternatives', [[IDS.lead, IDS.drums]])).rejects.toMatchObject({ code: 'NOT_OWNED' });
    await expect(dispatchCoreHostMethod(call(), 'removeTrackAlternative', [IDS.drums, { unit: true }])).rejects.toMatchObject({ code: 'NOT_OWNED' });
    // the legacy mixin's removeTrackAlternative asserts an active scene too (alt-tracks.ts assertActiveScene, after
    // assertOwned): parity, so the core host refuses the same way (mgmt LOW 1 on #81)
    await expect(dispatchCoreHostMethod(call(DRUM, null), 'removeTrackAlternative', [IDS.lead2, { unit: true }])).rejects.toMatchObject({ code: 'NO_ACTIVE_SCENE' });
    // a unit spanning two existing orders: the legacy AltGroupError words as VALIDATION_ERROR
    await expect(dispatchCoreHostMethod(call(), 'groupTrackAlternatives', [[[IDS.lead2, IDS.bass], [IDS.lead]]])).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { code: 'UNIT_SPANS_ORDERS' },
    });
    expect(altWrites()).toHaveLength(before);
  });
});
