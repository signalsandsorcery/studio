/** @jest-environment node */
/**
 * S-733 (S-674 app follow-up #3, D-499 headless parity): on a project of the engine core, alt-group pins and status are
 * the core's: `track_alternatives` pin / unpin / status and the panels' `setAltGroupPinned` / `getAltGroupPinStates` go
 * to `altGroups.setPinned` / `altGroups.getState` (sas-engine-core l2-package 47ec4151, alt_rotation.rs), never v1's
 * in-memory store. Driven through the registry (the HTTP / MCP / CLI door) and the core host dispatcher, with no UI,
 * music DB, legacy engine or socket; the core's rotation is a fake in the core's exact shapes, over the fake core's
 * own model (core-alt-rotation-fake.ts).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('legacy engine forbidden');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => null, listScenesInCurrentProject: () => [] },
}));
jest.mock('electron-store', () => class { get(): undefined { return undefined; } set(): void {} });
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), on: jest.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/nonexistent', getVersion: () => 'test', getName: () => 'sas-test', isPackaged: false, getAppPath: () => '/nonexistent' },
}));

import type { OperationResult } from '../../../../shared/types/tool-registry.types';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { FakeCoreS7 } from '../../../services/__tests__/fixtures/core-s7-fake-core';
import { installFakeCoreS6, uninstallFakeCoreS6 } from '../../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS, PROJECT_REF_ID } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { FakeCoreAltRotation } from '../../../services/__tests__/fixtures/core-alt-rotation-fake';
import { coreAppDataOnClose, coreAppDataOnEvent } from '../../../services/core-app-data';
import { dispatchCoreHostMethod } from '../../../services/core-host-methods';
import { _setCoreAltRotationEngineForTests } from '../../../services/core-alt-rotation';
import { AltTrackPlaybackService } from '../../../services/alt-track-playback-service';
import type { CoreScene } from '../../../services/core-document';
import { track_alternatives } from '../../track-alternatives-tools';
import { getSharedEngine } from '../../../../audio-engine/engine-client';

type Json = Record<string, unknown>;
const SYNTH = 'sas-synth';
const registry = ToolRegistry.getInstance();
let fake: FakeCoreS7;
let rotation: FakeCoreAltRotation;
const run = (params: Json): Promise<OperationResult> => registry.execute('track_alternatives', params, { provenance: 'agent' });
const call = (activeSceneId: string | null = IDS.verse) => ({ pluginId: SYNTH, activeSceneId, projectRef: PROJECT_REF_ID });
/** The fake core's own model of a track (what the core compiles from). */
const coreTrack = (id: string): Json => {
  const t = (fake as unknown as { track(id: string): { track: Json } | null }).track(id);
  if (!t) throw new Error(`no track ${id}`);
  return t.track;
};
/** The fake core's own model of a scene. */
const coreScene = (id: string): CoreScene => {
  const sc = (fake as unknown as { scene(id: string): CoreScene | null }).scene(id);
  if (!sc) throw new Error(`no scene ${id}`);
  return sc;
};
/** The bus lead 1 sits on (FakeCoreS7 puts it on a muted bass bus). */
const leadBus = (): CoreScene['buses'][number] => {
  const busId = coreScene(IDS.verse).tracks.find((t) => t.id === IDS.lead)?.busId;
  const bus = coreScene(IDS.verse).buses.find((b) => b.id === busId);
  if (!bus) throw new Error('lead 1 has no bus');
  return bus;
};
const statusGroup = (r: OperationResult, sceneId: string = IDS.verse): Json => {
  const scenes = (r.changes as { scenes: Array<{ sceneId: string; groups: Json[] }> }).scenes;
  const s = scenes.find((x) => x.sceneId === sceneId);
  if (!s || s.groups.length !== 1) throw new Error(`no single group in ${sceneId}`);
  return s.groups[0];
};

async function group(): Promise<string> {
  const g = await run({ action: 'group', tracks: [IDS.lead, IDS.lead2] });
  expect(g).toMatchObject({ success: true });
  return String(g.changes!.groupId);
}

beforeEach(() => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  IntentLog.resetForTests();
  fake = new FakeCoreS7();
  // both leads heard (the transcript mutes lead 2), so the group's pool holds two units and the core rotates it
  coreTrack(IDS.lead2).muted = false;
  installFakeCoreS6(fake);
  leadBus().muted = false;
  fake.forwardEventsTo(coreAppDataOnEvent);
  rotation = new FakeCoreAltRotation((id) => (fake as unknown as { scene(id: string): CoreScene | null }).scene(id));
  rotation.deckAScene = IDS.verse;
  _setCoreAltRotationEngineForTests(async () => rotation);
  registry.clear();
  registry.register(track_alternatives);
  jest.mocked(getSharedEngine).mockClear();
});

afterEach(() => {
  expect(getSharedEngine).not.toHaveBeenCalled();
  coreAppDataOnClose();
  _setCoreAltRotationEngineForTests(null);
  uninstallFakeCoreS6();
  registry.clear();
  jest.restoreAllMocks();
});

describe('S-733: a core pin goes to altGroups.setPinned and is read back from altGroups.getState', () => {
  it('the tool pins on the core (no intent, never v1\'s store); status and the panels read the core\'s pin', async () => {
    const groupId = await group();
    const v1Pin = jest.spyOn(AltTrackPlaybackService.prototype, 'setPinned');
    const v1Read = jest.spyOn(AltTrackPlaybackService.prototype, 'getPinStates');
    const submits = fake.submits().length;

    const pin = await run({ action: 'pin', track: IDS.lead });
    expect(pin).toMatchObject({ success: true, changes: { groupId, pinned: true }, events: [{ type: 'track:alt-group-pin-changed' }] });
    expect(rotation.calls.filter((c) => c.method === 'altGroups.setPinned')).toEqual([
      { method: 'altGroups.setPinned', params: { sceneId: IDS.verse, groupId, pinned: true } },
    ]);
    expect(statusGroup(await run({ action: 'status' }))).toMatchObject({ groupId, pinned: true, held: 'pin' });
    expect(await dispatchCoreHostMethod(call(), 'getAltGroupPinStates', [])).toEqual({ [groupId]: true });

    expect(await run({ action: 'unpin', track: IDS.lead })).toMatchObject({ success: true, changes: { groupId, pinned: false } });
    expect(statusGroup(await run({ action: 'status' }))).toMatchObject({ pinned: false, held: null });
    expect(await dispatchCoreHostMethod(call(), 'getAltGroupPinStates', [])).toEqual({});

    expect(fake.submits().length).toBe(submits);
    expect(v1Pin).not.toHaveBeenCalled();
    expect(v1Read).not.toHaveBeenCalled();
  });

  it('a panel pin (setAltGroupPinned) is the core\'s too: the agent tool sees it, and the reverse', async () => {
    const groupId = await group();
    await dispatchCoreHostMethod(call(), 'setAltGroupPinned', [groupId, true]);
    expect(rotation.calls.at(-1)).toEqual({ method: 'altGroups.setPinned', params: { sceneId: IDS.verse, groupId, pinned: true } });
    expect(statusGroup(await run({ action: 'status' }))).toMatchObject({ pinned: true, held: 'pin' });
    await run({ action: 'unpin', track: IDS.lead2 });
    expect(await dispatchCoreHostMethod(call(), 'getAltGroupPinStates', [])).toEqual({});
    expect(rotation.calls.at(-1)).toEqual({ method: 'altGroups.getState', params: { sceneId: IDS.verse } });
  });
});

describe('S-733 (AMEND 4): a refused altGroups call says whether a retry can help', () => {
  const cases: Array<[string, { error: string; errorCode?: string }, { category: string; retryable: boolean; error: string }]> = [
    ['the trial guard', { error: 'altGroups.setPinned is not on the trial allowlist', errorCode: 'TRIAL_METHOD_REFUSED' }, { category: 'engine_feature_unavailable', retryable: false, error: 'engine_refused' }],
    ['a bad parameter', { error: 'pinned is required (a boolean)', errorCode: 'INVALID_PARAMS' }, { category: 'validation_failed', retryable: false, error: 'engine_refused' }],
    ['a missing groupId', { error: 'groupId is required', errorCode: 'INTERNAL_ERROR' }, { category: 'validation_failed', retryable: false, error: 'engine_refused' }],
    ['an unknown scene', { error: `No scene '${IDS.verse}'`, errorCode: 'SCENE_NOT_FOUND' }, { category: 'scene_not_found', retryable: false, error: 'engine_refused' }],
    ['a group the core does not hold', { error: 'No alt group in scene', errorCode: 'ALT_GROUP_NOT_FOUND' }, { category: 'validation_failed', retryable: false, error: 'engine_refused' }],
    ['no playback', { error: 'playback is not running', errorCode: 'INTERNAL_ERROR' }, { category: 'engine_feature_unavailable', retryable: false, error: 'engine_refused' }],
    ['an older core (no such method)', { error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' }, { category: 'engine_feature_unavailable', retryable: false, error: 'engine_refused' }],
    ['no answer (a dropped socket)', { error: 'Not connected to the audio engine.' }, { category: 'engine_unreachable', retryable: true, error: 'engine_error' }],
  ];
  it.each(cases)('%s', async (_what, refusal, want) => {
    await group();
    jest.spyOn(rotation, 'altGroupsSetPinned').mockResolvedValue({ ok: false, ...refusal });
    const r = await run({ action: 'pin', track: IDS.lead });
    expect(r).toMatchObject({ success: false, error: want.error, message: refusal.error, remediation: { category: want.category, retryable: want.retryable } });
    if (refusal.errorCode) expect(r.changes).toEqual({ coreErrorCode: refusal.errorCode });
  });
});

describe('S-733 (AMEND 5): a pool of one plays its unit (v1 parity)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { coreActiveDbId, coreActiveOrder } = require('../../../services/core-alt-rotation') as typeof import('../../../services/core-alt-rotation');
  const A = '0a000000-0000-4000-8000-000000000000';
  const B = '0b000000-0000-4000-8000-000000000000';
  const C = '0c000000-0000-4000-8000-000000000000';
  const one = (units: number[], members: Array<[string, number, boolean]>) => ({
    groupId: 'g', units, current: null, pinned: false, held: null,
    members: members.map(([trackId, order, eligible]) => ({ trackId, order, eligible })),
  });
  it('current is null (no rotor), units holds one order: its representative, the lowest-id eligible member', () => {
    expect(coreActiveDbId(one([1], [[C, 1, true], [A, 0, false], [B, 1, true]]))).toBe(B);
    expect(coreActiveOrder(one([1], [[C, 1, true], [A, 0, false], [B, 1, true]]))).toBe(1);
    expect(coreActiveDbId(one([0], [[C, 0, true], [A, 0, false], [B, 1, false]]))).toBe(C);
  });
  it('an empty pool (every take muted) plays nothing', () => {
    expect(coreActiveDbId(one([], [[A, 0, false], [B, 1, false]]))).toBeNull();
    expect(coreActiveOrder(one([], [[A, 0, false], [B, 1, false]]))).toBeNull();
  });
});

describe('S-733: status shows the real unit, the pin and the held reason', () => {
  it('reports the unit the core is sounding (activeDbId / activeOrder follow the core pointer), with the pool', async () => {
    const groupId = await group();
    const first = statusGroup(await run({ action: 'status' }));
    expect(first).toEqual({
      groupId,
      pinned: false,
      activeDbId: IDS.lead,
      activeOrder: 0,
      held: null,
      units: [0, 1],
      members: [
        { dbId: IDS.lead, trackId: IDS.lead, name: expect.any(String), order: 0, userMuted: false, eligible: true },
        { dbId: IDS.lead2, trackId: IDS.lead2, name: expect.any(String), order: 1, userMuted: false, eligible: true },
      ],
    });
    // the core's rotor wrapped (control read the pointer back): the next unit sounds
    rotation.setPointer(IDS.verse, groupId, 1);
    expect(statusGroup(await run({ action: 'status' }))).toMatchObject({ activeDbId: IDS.lead2, activeOrder: 1 });
    const s = await run({ action: 'status' });
    expect(s.changes).not.toHaveProperty('rotation');
    expect(s.changes).not.toHaveProperty('note');
  });

  it('held: a solo (over a pin), a loop window, the pin; no static hold off deck A; a pool of one plays its unit, held by nothing', async () => {
    const groupId = await group();
    await run({ action: 'pin', track: IDS.lead });
    coreTrack(IDS.bass).soloed = true;
    expect(statusGroup(await run({ action: 'status' }))).toMatchObject({ held: 'solo', pinned: true, activeDbId: IDS.lead });
    coreTrack(IDS.bass).soloed = false;
    rotation.loopWindow = true;
    expect(statusGroup(await run({ action: 'status' }))).toMatchObject({ held: 'loopRange', pinned: true });
    // deck A plays another scene: the schedule's hold is not this scene's
    rotation.deckAScene = IDS.chorus;
    expect(statusGroup(await run({ action: 'status' }))).toMatchObject({ held: 'pin' });
    // a muted take leaves the pool: one unit left, no rotor and nothing held, but that unit plays (v1 parity: a sole
    // eligible unit always plays), so status names it
    coreTrack(IDS.lead2).muted = true;
    expect(statusGroup(await run({ action: 'status' }))).toMatchObject({
      pinned: true,
      activeDbId: IDS.lead,
      activeOrder: 0,
      held: null,
      units: [0],
      members: [{ dbId: IDS.lead, eligible: true }, { dbId: IDS.lead2, eligible: false }],
    });
    expect(groupId).toBeTruthy();
  });

  it('declared difference 1 (ADR S-674 §14): a take on a muted bus is not eligible on core (v1 reads only the track mute)', async () => {
    await group();
    leadBus().muted = true;
    expect(statusGroup(await run({ action: 'status' }))).toMatchObject({
      // the pool of one is lead 2's unit, so it plays
      activeDbId: IDS.lead2,
      activeOrder: 1,
      units: [1],
      members: [{ dbId: IDS.lead, userMuted: false, eligible: false }, { dbId: IDS.lead2, eligible: true }],
    });
  });

  it('a core that cannot answer (no playback): status still lists the groups and says why; pins refuse in words', async () => {
    const groupId = await group();
    rotation.playing = false;
    const s = await run({ action: 'status' });
    expect(s).toMatchObject({ success: true, changes: { scenes: [{ sceneId: IDS.verse, rotationUnavailable: { error: 'playback is not running', coreErrorCode: 'INTERNAL_ERROR' } }] } });
    expect(statusGroup(s)).toMatchObject({ groupId, pinned: false, activeDbId: null, activeOrder: null, held: null, units: [] });
    expect(await run({ action: 'pin', track: IDS.lead })).toMatchObject({
      success: false,
      error: 'engine_refused',
      message: 'playback is not running',
      changes: { coreErrorCode: 'INTERNAL_ERROR' },
      remediation: { category: 'engine_feature_unavailable', retryable: false },
    });
    await expect(dispatchCoreHostMethod(call(), 'setAltGroupPinned', [groupId, true])).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    expect(await dispatchCoreHostMethod(call(), 'getAltGroupPinStates', [])).toEqual({});
  });

  it('a group the core does not hold is a validation error; an unknown group is refused before the core is asked', async () => {
    await group();
    const before = rotation.calls.length;
    await expect(dispatchCoreHostMethod(call(), 'setAltGroupPinned', ['nope', true])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(rotation.calls.length).toBe(before);
    // the document holds the group but the core answers ALT_GROUP_NOT_FOUND (a stale view): VALIDATION_ERROR too
    const realPin = rotation.altGroupsSetPinned.bind(rotation);
    jest.spyOn(rotation, 'altGroupsSetPinned').mockImplementation(async (scene, _g, pinned) => realPin(scene, 'gone', pinned));
    const groupId = String((statusGroup(await run({ action: 'status' })) as { groupId: string }).groupId);
    await expect(dispatchCoreHostMethod(call(), 'setAltGroupPinned', [groupId, true])).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining("No alt group 'gone'") });
  });
});

describe('S-733 red team: coreActiveDbId names v1\'s representative of a multi-member unit', () => {
  // v1 (shared/alt-tracks/rotation.ts): the pointer is the lowest-dbId ELIGIBLE member of the unit (dbIds compared as strings).
  const A = '0a000000-0000-4000-8000-000000000000';
  const B = '0b000000-0000-4000-8000-000000000000';
  const C = '0c000000-0000-4000-8000-000000000000';
  const g = (current: number | null, members: Array<[string, number, boolean]>) => ({
    groupId: 'g', units: [0, 1], current, pinned: false, held: null,
    members: members.map(([trackId, order, eligible]) => ({ trackId, order, eligible })),
  });
  it('the lowest track id among the unit\'s eligible members, whatever the scene\'s track order', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { coreActiveDbId } = require('../../../services/core-alt-rotation') as typeof import('../../../services/core-alt-rotation');
    expect(coreActiveDbId(g(0, [[C, 0, true], [A, 0, true], [B, 1, true]]))).toBe(A);
    // the lowest id is muted (or on a muted bus): the next eligible member of the SAME unit, never another unit's
    expect(coreActiveDbId(g(0, [[C, 0, true], [A, 0, false], [B, 1, true]]))).toBe(C);
    expect(coreActiveDbId(g(1, [[C, 0, true], [A, 0, true], [B, 1, true]]))).toBe(B);
    expect(coreActiveDbId(g(null, [[A, 0, true]]))).toBeNull();
  });
});
