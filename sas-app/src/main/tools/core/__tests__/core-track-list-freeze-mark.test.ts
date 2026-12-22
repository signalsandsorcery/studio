/**
 * @jest-environment node
 *
 * Every track list answers each track's freeze mark (`frozen`, `stale`, `staleReasons`), for every track whoever
 * made it, read-only: `dsl_list_tracks`, `scene_get_tracks`, `sas_inspect_scene` and `sas_inspect_track`, through the
 * real registry gate against the fake core. And an imported freeze, when it is re-based to this app's hash, gets the
 * timing values beside it.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

let mockEngineRate: number | null = null;
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    if (mockEngineRate === null) throw new Error('the legacy engine was called on a core project');
    return { getEngineSampleRate: async () => ({ ok: true, data: { sampleRate: mockEngineRate } }) };
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../../../services/engine-sample-rate', () => ({ getEngineSampleRate: async () => 48000 }));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { peekCoreDocumentStore } from '../../../services/core-document-runtime';
import { CORE_ROUTED_TOOLS } from '../../tool-core-classification';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { findCoreTrack, type CoreDocument, type CoreScene, type CoreTrack } from '../../../services/core-document';
import { CORE_FREEZE_META_KEY, _resetCoreFreezeForTests, freezeHashOf, rebaselineImportedCoreFreezes, type CoreFreezeTempo } from '../../../services/core-track-freeze';
import { V1_FREEZE_HASH } from '../../../services/convert/freeze-carry';

let fake: FakeCore;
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

function open(): CoreDocument {
  const doc = peekCoreDocumentStore()?.getDocument();
  if (!doc) throw new Error('no document');
  return doc;
}

function place(trackId: string): { track: CoreTrack; scene: CoreScene } {
  const p = findCoreTrack(open().project, trackId);
  if (!p) throw new Error(`no track ${trackId}`);
  return p;
}

async function timingNow(trackId: string): Promise<{ notes: Array<{ start: number; dur: number; pitch: number; vel: number }>; timing: CoreFreezeTempo }> {
  const { track, scene } = place(trackId);
  const clips = await peekCoreDocumentStore()!.getClips([track.clipId]);
  if (!clips.ok) throw new Error('the clip could not be read');
  const notes = [...clips.data[0]!.notes].sort((x, y) => x.start - y.start || x.pitch - y.pitch || x.dur - y.dur || x.vel - y.vel);
  return { notes, timing: { bpm: open().project.tempo, bars: scene.lengthBars, num: scene.meter.num, den: scene.meter.den, sampleRate: 48000 } };
}

/** The record a freeze made now would write on this track; `carriesTiming` false: as an older freeze wrote it. */
async function freezeNow(trackId: string, carriesTiming = true): Promise<void> {
  const { track } = place(trackId);
  const { notes, timing } = await timingNow(trackId);
  track.meta[CORE_FREEZE_META_KEY] = {
    freezeHash: freezeHashOf(track, notes, timing), wavSha: 'f'.repeat(64), clipGainDb: 0, snapshot: { disabled: [] },
    frozenAt: '2026-12-22T21:00:00.000Z', ...(carriesTiming ? { timing } : {}),
  };
}

type Listed = { id: string; frozen?: unknown; stale?: unknown; staleReasons?: unknown };
const marksOf = (tracks: unknown): Record<string, unknown> => Object.fromEntries((tracks as Listed[]).map((t) => [t.id, { frozen: t.frozen, stale: t.stale, staleReasons: t.staleReasons }]));

beforeEach(() => {
  jest.spyOn(Math, 'random').mockReturnValue(0.99);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockEngineRate = null;
  IntentLog.resetForTests();
  _resetCoreFreezeForTests();
  registerTools();
  fake = installFakeCore();
});

afterEach(() => {
  uninstallFakeCore();
  registry.clear();
  _resetCoreFreezeForTests();
  jest.restoreAllMocks();
});

const LIVE = { frozen: false, stale: false, staleReasons: [] };
const CURRENT = { frozen: true, stale: false, staleReasons: [] };

describe('the freeze mark on the track lists', () => {
  it('every track of every list says frozen: false while nothing is frozen', async () => {
    const all = (await run('dsl_list_tracks')).changes?.tracks as Listed[];
    expect(all.length).toBe(5);
    for (const t of all) expect({ frozen: t.frozen, stale: t.stale, staleReasons: t.staleReasons }).toEqual(LIVE);
  });

  it('a frozen track reads current on every list, then stale with its reason after the scene is made longer', async () => {
    await freezeNow(IDS.bass);
    await freezeNow(IDS.lead2, false);
    const lists = async (): Promise<Array<Record<string, unknown>>> => [
      marksOf((await run('dsl_list_tracks')).changes?.tracks),
      marksOf((await run('scene_get_tracks', { sceneId: place(IDS.bass).scene.id })).changes?.tracks),
      marksOf((await run('sas_inspect_scene', { sceneId: place(IDS.bass).scene.id })).changes?.tracks),
      marksOf([(await run('sas_inspect_track', { trackId: IDS.bass })).changes?.track]),
    ];
    for (const marks of await lists()) expect(marks[IDS.bass]).toEqual(CURRENT);
    expect((await lists())[0]![IDS.lead2]).toEqual(CURRENT);

    place(IDS.bass).scene.lengthBars += 4;
    for (const marks of await lists()) expect(marks[IDS.bass]).toEqual({ frozen: true, stale: true, staleReasons: ['length'] });

    // The older freeze in the same project says only that the timing moved; every other track is live.
    open().project.tempo += 3;
    const all = (await lists())[0]!;
    expect(all[IDS.bass]).toEqual({ frozen: true, stale: true, staleReasons: ['tempo', 'length'] });
    expect(all[IDS.lead2]).toEqual({ frozen: true, stale: true, staleReasons: ['timing'] });
    expect(Object.values(all).filter((m) => (m as { frozen: boolean }).frozen)).toHaveLength(2);
  });

  it('reading the lists writes nothing', async () => {
    await freezeNow(IDS.bass);
    place(IDS.bass).scene.lengthBars += 4;
    const before = fake.submits().length;
    await run('dsl_list_tracks');
    await run('scene_get_tracks', {});
    await run('sas_inspect_track', { trackId: IDS.bass });
    expect(fake.submits().length).toBe(before);
  });
});

describe('an imported freeze re-based to this hash', () => {
  it('is written with the timing values it was hashed at', async () => {
    await freezeNow(IDS.bass);
    const { track } = place(IDS.bass);
    const { notes, timing } = await timingNow(IDS.bass);
    (track.meta[CORE_FREEZE_META_KEY] as { freezeHash: string; timing?: unknown }).freezeHash = V1_FREEZE_HASH;
    delete (track.meta[CORE_FREEZE_META_KEY] as { timing?: unknown }).timing;
    mockEngineRate = 48000;
    const before = fake.submits().length;
    await rebaselineImportedCoreFreezes();
    const sent = fake.submits().slice(before) as Array<{ command: string; params: { set?: Record<string, { freezeHash: string; timing?: CoreFreezeTempo }> } }>;
    const patch = sent.find((s) => s.command === 'meta.patch');
    expect(patch?.params.set?.[CORE_FREEZE_META_KEY]).toMatchObject({ freezeHash: freezeHashOf(track, notes, timing), timing });
  });
});
