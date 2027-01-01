/**
 * @jest-environment node
 *
 * "Match scene levels" on a core project: the agent's tool (a job) and the arranger's button, over the fake core. The
 * render and the meters are played: a file is as loud as its scene is made, minus the trim; the scene's own fader is not
 * in it, as in the engine's.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../../../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { JobManager } from '../../../services/job-manager';
import { ArrangementDocClient, noteArrangementSessionChanged } from '../../../../audio-engine/arrangement-doc-client';
import { BatchIdMinter } from '../../../../audio-engine/arrangement-batch-ids';
import { ARRANGEMENT_ID, FakeCoreS7, listingWith } from '../../../services/__tests__/fixtures/core-s7-fake-core';
import { installFakeCoreS6, uninstallFakeCoreS6 } from '../../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { coreIpcMatchSceneLevels } from '../../../services/core-arrangement-pane';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests, readCoreArrangement } from '../../../services/core-arrangement-doc';
import { _setCoreEditFollowForTests, openCoreArrangementStore } from '../../../services/core-arrangement-store';
import { _setSceneMatchDepsForTests, autoBalanceScenesAfterFreeze, type SceneMatchDeps } from '../../../services/core-scene-match';
import { kickEventLoudness } from '../../../services/kick-event-loudness';
import { activeCoreDocument, peekCoreDocumentStore } from '../../../services/core-document-runtime';
import { findCoreScene } from '../../../services/core-document';
import { submitCoreIntents } from '../../../services/core-write-context';
import { DomainEventBus } from '../../../services/domain-event-bus';
import { arrangementKickTools } from '../../arrangement-kick-tools';

type Json = Record<string, unknown>;
interface Made {
  lufs: number | null;
  peak: number;
  kick?: number;
}

let fake: FakeCoreS7;
let made: Record<string, Made>;
let playing: boolean;
let currentDeps: Partial<SceneMatchDeps>;
const renders: Array<{ sceneId: string; trackIds?: string[] }> = [];
const follows: string[] = [];
const registry = ToolRegistry.getInstance();

const levelOf = (id: string): number => findCoreScene(activeCoreDocument()!.doc.project, id)!.scene.levelDb;
const setLevel = (scene: string, gainDb: number): Promise<unknown> => registry.execute('arrangement_set_scene_gain', { scene, gainDb }, { provenance: 'user' });
const levelWrites = (): number => fake.calls.filter((c) => JSON.stringify(c.params).includes('mix.setLevel')).length;

async function tool(params: Json = {}): Promise<Json> {
  const r = await registry.execute('arrangement_normalize_kick_levels', params, { provenance: 'user' });
  if (!r.success) throw new Error(`refused: ${r.error}`);
  const job = await JobManager.getInstance().waitForCompletion(String((r.changes as Json).jobId), 5000);
  if (job.status !== 'completed') throw new Error(job.error ?? job.status);
  return (job.result as { changes: Json }).changes;
}

/** The render turns a scene that would clip down, each by its own amount. */
const trimOf = (id: string): number => (id === IDS.verse ? -1.5 : -4);

/** The fixture's song with a kick in both scenes; one bus of the verse may be muted. */
function openSong(mutedBus?: string, plugin = false): void {
  const core = new FakeCoreS7();
  const sceneOf = (id: string): Json => (core as unknown as { scene(id: string): Json }).scene(id);
  for (const x of [...(sceneOf(IDS.verse).tracks as Json[]), ...(sceneOf(IDS.verse).buses as Json[])]) x.chain = [];
  for (const b of sceneOf(IDS.verse).buses as Json[]) b.muted = b.id === mutedBus;
  const verse = sceneOf(IDS.verse).tracks as Json[];
  for (const t of verse) t.role = t.name === 'Drums' ? 'kicks' : 'bass';
  sceneOf(IDS.chorus).tracks = verse.map((t, i) => ({ ...(JSON.parse(JSON.stringify(t)) as Json), id: `cccccccc-0000-4000-8000-00000000000${i}`, busId: null,
    chain: plugin && i === 0 ? [{ id: 'dddddddd-0000-4000-8000-000000000000', type: 'external', enabled: true }] : [] }));
  fake = installFakeCoreS6(core) as FakeCoreS7;
  const client = new ArrangementDocClient(() => fake, { batchIds: new BatchIdMinter('abcdefghijklmnopqrst'), sleep: async () => undefined, log: () => undefined });
  _setCoreArrangementClientForTests(async () => client);
  _setCoreArrangementListingForTests(() => listingWith([ARRANGEMENT_ID]));
  noteArrangementSessionChanged();
}

beforeEach(() => {
  for (const m of ['warn', 'log', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registry.clear();
  registry.registerAll([...arrangementKickTools]);
  openSong();
  follows.length = 0;
  _setCoreEditFollowForTests(async (id: string) => {
    follows.push(id);
    return 'not-playing';
  });
  made = { [IDS.verse]: { lufs: -20, peak: -9 }, [IDS.chorus]: { lufs: -13, peak: -3 } };
  playing = false;
  renders.length = 0;
  const heard = (file: string): { m: Made; add: number } => {
    const [id] = file.split('|');
    return { m: made[id], add: trimOf(id) };
  };
  currentDeps = {
    engine: async () => ({
      sceneRenderOnly: async (sceneId: string, o?: { trackIds?: string[] }) => {
        renders.push({ sceneId, ...(o?.trackIds ? { trackIds: o.trackIds } : {}) });
        return { ok: true, data: { success: true, outputPath: `${sceneId}|${o?.trackIds ? 'some' : 'mix'}`, peakDb: -3, appliedTrimDb: trimOf(sceneId), durationSeconds: 8 } };
      },
    }) as never,
    sampleRate: async () => 48_000,
    isPlaying: async () => playing,
    withRenderLock: (fn) => fn(),
    loudness: async (file) => {
      const { m, add } = heard(file);
      return { success: true, measurement: { lufs: m.lufs === null ? null : m.lufs + add, peakDb: m.peak + add, truePeakDbtp: m.peak + add, lra: null } };
    },
    onsets: async (file) => ({ success: true, detection: { onsets: heard(file).m.kick === undefined ? [] : [0, 0.5, 1] } as never }),
    kickLoudness: (file) => (heard(file).m.kick ?? 0) + heard(file).add,
  };
  _setSceneMatchDepsForTests(currentDeps);
});

afterEach(() => {
  _setSceneMatchDepsForTests(null);
  _setCoreEditFollowForTests(null);
  _setCoreArrangementClientForTests(null);
  _setCoreArrangementListingForTests(null);
  uninstallFakeCoreS6();
  registry.clear();
  jest.restoreAllMocks();
});

const loudnessNow = (id: string): number => made[id].lufs! + levelOf(id);

describe('Match scene levels', () => {
  it('every scene plays equally loud after it, in one write; the arrangement follows and the cards are told', async () => {
    const seen: string[] = [];
    const off = DomainEventBus.getInstance().subscribe('scene:level-changed', (e) => {
      seen.push(String((e.payload as Json).sceneId));
    });
    const c = await tool();
    expect(c).toMatchObject({ status: 'applied', applied: true, match_on: 'overall' });
    expect(loudnessNow(IDS.verse)).toBeCloseTo(loudnessNow(IDS.chorus), 1);
    // As loud as both allow: the verse can rise 6 dB at most, so the chorus comes down to it.
    expect([levelOf(IDS.verse), levelOf(IDS.chorus)]).toEqual([6, -1]);
    expect(levelWrites()).toBe(1);
    expect(follows).toEqual([ARRANGEMENT_ID]);
    expect(seen.sort()).toEqual([IDS.verse, IDS.chorus].sort());
    off();
  });

  it.each([true, false])('0.8 dB off counts as matched only with a plug-in in the arrangement (%s), and the level told is the one the scene has', async plugin => {
    openSong(undefined, plugin);
    await tool();
    await setLevel('Chorus', -1.8);
    const before = levelWrites();
    const again = await tool();
    expect(again).toMatchObject({ status: plugin ? 'already-matched' : 'applied' });
    expect(levelOf(IDS.chorus)).toBe(plugin ? -1.8 : -1);
    expect(JSON.stringify(again)).toContain(plugin ? '−1.8 dB' : '−1.0 dB');
    if (!plugin) return;
    expect(levelWrites()).toEqual(before);
    await setLevel('Chorus', -2.2);
    expect(await tool()).toMatchObject({ status: 'applied' });
    expect(levelOf(IDS.chorus)).toBe(-1);
  });

  it('measures without the levels the scenes have: a second run changes nothing', async () => {
    await setLevel('Verse', -4);
    await setLevel('Chorus', 2);
    await tool();
    const levels = [levelOf(IDS.verse), levelOf(IDS.chorus)];
    expect(levels).toEqual([6, -1]);
    const before = levelWrites();
    expect(await tool()).toMatchObject({ status: 'already-matched', applied: false });
    expect([levelOf(IDS.verse), levelOf(IDS.chorus)]).toEqual(levels);
    expect(levelWrites()).toBe(before);
  });

  it('a trial run and an excluded scene change nothing', async () => {
    expect(await tool({ apply: false })).toMatchObject({ status: 'dry-run', applied: false });
    expect(levelWrites()).toBe(0);
    await setLevel('Verse', -4);
    const c = await tool({ exclude: ['Verse'] });
    expect((c.scenes as Json[]).find((s) => s.scene_id === IDS.verse)).toMatchObject({ basis: 'excluded', flag: 'excluded', gain_db: null });
    expect(levelOf(IDS.verse)).toBe(-4);
  });

  it('a silent scene is left as it is, and said', async () => {
    made[IDS.verse].lufs = null;
    await setLevel('Verse', -4);
    const c = await tool();
    expect((c.scenes as Json[]).find((s) => s.scene_id === IDS.verse)).toMatchObject({ basis: 'excluded', flag: 'unmeasured' });
    expect(levelOf(IDS.verse)).toBe(-4);
  });

  it('on the kick: only the kick tracks are rendered for it, and the kicks end equally loud', async () => {
    made[IDS.verse].kick = -16;
    made[IDS.chorus].kick = -13;
    const c = await tool({ matchOn: 'kick' });
    expect(c).toMatchObject({ status: 'applied', match_on: 'kick' });
    expect(-16 + levelOf(IDS.verse)).toBeCloseTo(-13 + levelOf(IDS.chorus), 1);
    const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    const drums = scene.tracks.find((t) => t.name === 'Drums')!;
    const kick = renders.filter((r) => r.sceneId === IDS.verse)[1];
    expect(kick.trackIds).toEqual([drums.id, ...(drums.busId ? [drums.busId] : [])]);
  });

  it('the kick of a whole kit is its kick drum: its notes say when, not the hats and snares that are heard too', async () => {
    const drums = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene.tracks.find((t) => t.name === 'Drums')!;
    drums.role = 'drums';
    const beat = 48_000;
    const note = (start: number, pitch: number) => ({ start, dur: 100, pitch, vel: 100 });
    jest.spyOn(peekCoreDocumentStore()!, 'getClips').mockImplementation(async (ids) => ({
      ok: true, data: ids.map((id) => ({ id, notes: [note(0, 36), note(beat / 2, 42), note(beat, 38), note(2 * beat, 36), note(2.5 * beat, 42)] })),
    }));
    const onsets = jest.fn(currentDeps.onsets!), kickLoudness = jest.fn(() => -16);
    _setSceneMatchDepsForTests({ ...currentDeps, onsets, kickLoudness });
    await tool({ matchOn: 'kick', apply: false });
    const { tempo } = activeCoreDocument()!.doc.project;
    expect(kickLoudness).toHaveBeenCalledWith(expect.stringContaining(IDS.verse), [0, (2 * 60) / tempo]);
    expect(onsets).not.toHaveBeenCalled();
  });

  it('a scene without a kick goes by its overall loudness and says so; no kick anywhere changes nothing', async () => {
    made[IDS.chorus].kick = -13;
    const c = await tool({ matchOn: 'kick' });
    expect((c.scenes as Json[]).find((s) => s.scene_id === IDS.verse)).toMatchObject({ basis: 'overall', flag: 'no-kick' });
    delete made[IDS.chorus].kick;
    const before = levelWrites();
    expect(await tool({ matchOn: 'kick' })).toMatchObject({ status: 'no-kick', applied: false });
    expect(levelWrites()).toBe(before);
  });

  it('what the arrangement silences is left out: a render plays it unless the others are named', async () => {
    const { tracks } = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    const doc = fake.arrDoc as object;
    const silence = (ids: readonly string[]): void => {
      fake.arrDoc = { ...doc, trackStates: Object.fromEntries(ids.map((id) => [id, { muted: true }])) } as never;
      noteArrangementSessionChanged();
      renders.length = 0;
    };
    const named = (): Array<string[] | undefined> => renders.filter((r) => r.sceneId === IDS.verse).map((r) => r.trackIds);
    silence([]);
    await tool({ apply: false });
    expect(named()).toEqual([undefined]);
    silence([tracks[1].id]);
    await tool({ apply: false });
    expect(named()).toHaveLength(1);
    expect(named()[0]!.filter((id) => tracks.some((t) => t.id === id))).toEqual(tracks.filter((_, i) => i !== 1).map((t) => t.id));
    // A silenced kick is no kick.
    made[IDS.verse].kick = -16;
    made[IDS.chorus].kick = -13;
    silence(tracks.filter((t) => t.role === 'kicks').map((t) => t.id));
    const c = await tool({ matchOn: 'kick', apply: false });
    expect((c.scenes as Json[]).find((x) => x.scene_id === IDS.verse)).toMatchObject({ basis: 'overall', flag: 'no-kick' });
    silence(tracks.map((t) => t.id));
    const none = await tool({ apply: false });
    expect(named()).toEqual([]);
    expect((none.scenes as Json[]).find((x) => x.scene_id === IDS.verse)).toMatchObject({ flag: 'unmeasured' });
  });

  it('a track or a panel muted in its scene counts: the song plays it', async () => {
    const { buses } = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    uninstallFakeCoreS6();
    openSong(buses[0].id);
    const { tracks } = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    expect((await submitCoreIntents([{ command: 'mix.setMute', params: { strip: tracks[1].id, muted: true } }])).ok).toBe(true);
    renders.length = 0;
    await tool({ apply: false });
    expect(renders.filter((r) => r.sceneId === IDS.verse).map((r) => r.trackIds)).toEqual([undefined]);
  });

  it('while something plays nothing is rendered; the button gets words, not a code', async () => {
    playing = true;
    const r = await coreIpcMatchSceneLevels({ apply: true });
    expect(r).toMatchObject({ ok: false, errorCode: 'MEASURE_AFTER_PLAYBACK', userMessage: expect.stringContaining('stop playback') });
    expect(renders).toHaveLength(0);
    playing = false;
    const done = await coreIpcMatchSceneLevels({ apply: true });
    expect(done).toMatchObject({ ok: true, data: { status: 'applied', rows: expect.arrayContaining([expect.objectContaining({ name: 'Verse', gainDb: 6, currentGainDb: 6 })]) } });
  });

  it('a wrong mode is refused before anything runs', async () => {
    expect(await registry.execute('arrangement_normalize_kick_levels', { matchOn: 'snare' }, { provenance: 'user' })).toMatchObject({ success: false });
    expect(renders).toHaveLength(0);
  });
});

describe('kickEventLoudness', () => {
  /** 32-bit float stereo: a 997 Hz tone at `amps[i]` for 100 ms at each half second, silence between. */
  function hits(amps: readonly number[]): string {
    const rate = 48_000;
    const frames = amps.length * (rate / 2);
    const data = Buffer.alloc(frames * 8);
    amps.forEach((a, i) => {
      for (let n = 0; n < rate / 10; n++) {
        const v = a * Math.sin((2 * Math.PI * 997 * n) / rate);
        const at = (i * (rate / 2) + n) * 8;
        data.writeFloatLE(v, at);
        data.writeFloatLE(v, at + 4);
      }
    });
    const head = Buffer.alloc(44);
    head.write('RIFF', 0);
    head.writeUInt32LE(36 + data.length, 4);
    head.write('WAVEfmt ', 8);
    head.writeUInt32LE(16, 16);
    head.writeUInt16LE(3, 20);
    head.writeUInt16LE(2, 22);
    head.writeUInt32LE(rate, 24);
    head.writeUInt32LE(rate * 8, 28);
    head.writeUInt16LE(8, 32);
    head.writeUInt16LE(32, 34);
    head.write('data', 36);
    head.writeUInt32LE(data.length, 40);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kick-loudness-'));
    const file = path.join(dir, 'k.wav');
    fs.writeFileSync(file, Buffer.concat([head, data]));
    return file;
  }
  const at = [0.5, 1, 1.5];

  it('reads a full-scale stereo 997 Hz tone as 0 LUFS, and half the level as 6 dB less', () => {
    // The window starts 5 ms before a hit, except at the start of the file.
    expect(kickEventLoudness(hits([1]), [0])).toBeCloseTo(0, 0);
    expect(kickEventLoudness(hits([1]), [0])! - kickEventLoudness(hits([0.5]), [0])!).toBeCloseTo(6.02, 1);
  });

  it('of an even number of hits it is the middle of the two in the middle', () => {
    const [a, b] = [0.1, 0.2].map((x) => kickEventLoudness(hits([0, x]), [0.5])!);
    expect(kickEventLoudness(hits([0, 0.1, 0.2]), [0.5, 1])).toBeCloseTo((a + b) / 2, 1);
  });

  it('one much louder hit does not change it; silence has none', () => {
    expect(kickEventLoudness(hits([0, 0.1, 0.1, 1]), at)).toBeCloseTo(kickEventLoudness(hits([0, 0.1, 0.1, 0.1]), at)!, 1);
    expect(kickEventLoudness(hits([0]), [0])).toBeNull();
  });

  it('clears legacy doc.sceneGains entries when matching scene levels so stale kick-match offsets do not stack on scene.levelDb', async () => {
    const opened = await openCoreArrangementStore('seed_legacy_gains');
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    await opened.store.apply(
      'seed_legacy_gains',
      [
        { op: 'set_scene_gain', sceneId: IDS.verse as never, gain: { gainDb: 2.9, source: 'kick-match' } as never },
        { op: 'set_scene_gain', sceneId: IDS.chorus as never, gain: { gainDb: -12.0, source: 'kick-match' } as never },
      ],
      'Seed legacy kick-match'
    );
    const beforeDoc = await readCoreArrangement();
    expect(beforeDoc.ok && Object.keys(beforeDoc.data.doc.sceneGains ?? {}).length).toBe(2);

    const c = await tool();
    expect(c).toMatchObject({ status: 'applied', applied: true, match_on: 'overall' });
    expect([levelOf(IDS.verse), levelOf(IDS.chorus)]).toEqual([6, -1]);

    const afterDoc = await readCoreArrangement();
    expect(afterDoc.ok).toBe(true);
    if (afterDoc.ok) {
      expect(Object.keys(afterDoc.data.doc.sceneGains ?? {})).toEqual([]);
    }
  });

  it('autoBalanceScenesAfterFreeze waits until all arranged scenes with freezable tracks are frozen, then balances overall loudness', async () => {
    openSong(undefined, true);
    // Chorus has 1 external plugin track (unfrozen initially) -> should wait
    expect(await autoBalanceScenesAfterFreeze('user')).toBeNull();

    // Mark Chorus external track frozen in meta (`app.freeze`)
    const chorus = findCoreScene(activeCoreDocument()!.doc.project, IDS.chorus)!.scene;
    for (const tr of chorus.tracks) {
      if (tr.chain.length > 0) {
        tr.meta = {
          ...(tr.meta ?? {}),
          'app.freeze': {
            freezeHash: 'c1-00000000-00000000-00000000-00000000',
            wavSha: '0123456789abcdef',
            clipGainDb: 0,
            snapshot: { disabled: [tr.chain[0].id] },
            frozenAt: '2027-01-01T00:00:00Z',
          },
        };
      }
    }
    const balanced = await autoBalanceScenesAfterFreeze('user');
    expect(balanced?.ok).toBe(true);
    expect([levelOf(IDS.verse), levelOf(IDS.chorus)]).toEqual([6, -1]);
  });
});
