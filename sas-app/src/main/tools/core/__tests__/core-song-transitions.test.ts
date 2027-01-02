/**
 * @jest-environment node
 *
 * The transitions between the scenes on Desktop, by command, with a stand-in for the account's service: from the engine's
 * render to the song file. The fake engine lets every scene ring through the whole song.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockHome = { dir: '' };
jest.mock('../../../../shared/paths', () => ({ ...jest.requireActual<object>('../../../../shared/paths'), getConsistentUserDataPath: () => mockHome.dir }));
jest.mock('electron', () => ({ ipcMain: { handle: (): void => undefined, on: (): void => undefined, removeHandler: (): void => undefined } }));
jest.mock('worker_threads', () => jest.requireActual<object>('../../../services/arranger/__tests__/song-files-thread-source'));
const mockToken: { now: string | null } = { now: 'a-token' };
jest.mock('../../../auth/token-storage', () => ({ hasToken: () => mockToken.now !== null }));
jest.mock('../../../auth/clerk-oauth', () => ({ getValidAuthToken: async () => mockToken.now }));

import * as fs from 'fs';
import * as path from 'path';
import { readSong, spoiled } from '../../../../../tests/e2e-electron/player-file';
import { TransitionBook } from '../../../../shared/sasplay/transition-book';
import type { TransitionPair } from '../../../../shared/types/song-transitions.types';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';
import { decodeFlac } from '../../../services/arranger/__tests__/flac-decode-fixture';
import { stemSignal } from '../../../services/arranger/__tests__/stempack-fixtures';
import { coreScenes } from '../../../services/core-document';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { JobManager } from '../../../services/job-manager';
import { FakeCoreTransport } from '../../../services/__tests__/fixtures/core-s522-fake-transport';
import { BAR, songRig, transitionService, type SongRig } from './fixtures/core-song-rig';
import { coreTransitionHost, CORE_SONG_TRANSITION_TOOL_HANDLERS as H } from '../core-song-transitions';
import { CORE_TRANSPORT_TOOL_HANDLERS } from '../core-transport-handlers';

const realFetch = global.fetch;
let dir: string;
let fake: FakeCoreTransport;
let rig: SongRig;
let service: jest.Mock<(url: string, init: RequestInit) => Promise<Response>>;

async function ended(answer: OperationResult): Promise<{ status: string; result?: unknown; error?: string }> {
  const { jobId } = (answer.changes ?? {}) as { jobId?: string };
  if (!jobId) throw Error(answer.message ?? 'no job');
  for (;;) {
    const job = JobManager.getInstance().getJob(jobId);
    if (job && ['completed', 'failed', 'cancelled'].includes(job.status)) return job;
    await new Promise((turn) => { setTimeout(turn, 10); });
  }
}
const exported = async (): Promise<{ folder: string; warnings?: string[]; sasplay: { path: string; frames: number; scenes: number; transitions: number } }> => {
  const job = await ended(await CORE_TRANSPORT_TOOL_HANDLERS.arrangement_export({ path: path.join(dir, 'out'), name: 'Song', outputs: ['sasplay'] }));
  if (job.status !== 'completed') throw Error(job.error);
  const result = job.result as { changes?: unknown };
  return (result.changes ?? result) as Awaited<ReturnType<typeof exported>>;
};
/** A level that somebody set for a scene: then the song's scenes are left as loud as they are, and it is rendered in one piece. */
const setSceneLevel = (): void => { (coreScenes(activeCoreDocument()!.doc.project)[0].scene as { levelDb: number }).levelDb = -3; };
const pairs = async (): Promise<TransitionPair[]> => ((await H.list_transition_pairs({})).changes as { pairs: TransitionPair[] }).pairs;
/** The sound of one of the song's scenes, as the player gets it. */
function sceneSound(file: string, index: number): ArrayLike<number>[] {
  const song = readSong(fs.readFileSync(file));
  const { scenes, arrangement } = song.manifest.song;
  const flac = path.join(dir, `scene-${index}.flac`);
  fs.writeFileSync(flac, song.files.get(song.manifest.assets[scenes[arrangement[index].scene].asset].path)!);
  return decodeFlac(flac).samples;
}

beforeEach(() => {
  rig = songRig();
  ({ dir, fake } = rig);
  // Another folder each time is another computer: nothing is made yet.
  mockHome.dir = path.join(dir, 'app');
  mockToken.now = 'a-token';
  const answer = transitionService();
  service = jest.fn(async (_url, { body }) => answer(body));
  global.fetch = service as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = realFetch;
  rig.end();
});

describe('transitions between the scenes, by command', () => {
  it('all that are missing are made in a job, are kept on this computer, and are in the song file', async () => {
    const all = await pairs();
    expect(all.map(({ from, to, inSong }) => `${from}>${to} ${inSong}`)).toEqual([
      'Verse>Chorus 1', 'Verse>Verse to Chorus 0', 'Chorus>Verse 0', 'Chorus>Verse to Chorus 1', 'Verse to Chorus>Verse 0', 'Verse to Chorus>Chorus 0']);
    expect(all.every(({ proposals, blocked }) => proposals.length > 0 && !blocked)).toBe(true);
    expect(await H.generate_transition_options({ missing: true })).toMatchObject({ success: false, error: 'count_needed', changes: { wouldMake: 6 } });
    expect([service.mock.calls.length, fake.methods().includes('arrangement.renderStart')]).toEqual([0, false]);

    const made = await ended(await H.generate_transition_options({ missing: true, count: 6 }));
    expect([made.error, made.status]).toEqual([undefined, 'completed']);
    expect(made.result).toMatchObject({ changes: { missing: 0, made: Array(6).fill({ pair: expect.any(String), option: expect.any(String) }) } });
    expect(service).toHaveBeenCalledTimes(6);
    expect(service.mock.calls[0]).toEqual([expect.stringMatching(/\/v1\/lyria\/transitions$/), expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer a-token' }) })]);
    expect(fake.methods().filter((method) => method === 'arrangement.renderStart')).toHaveLength(1);

    const { folder, sasplay, warnings } = await exported();
    expect(fs.readdirSync(folder)).toEqual(['Song.sasplay']);
    expect(sasplay).toMatchObject({ scenes: 3, transitions: 6 });
    expect(warnings ?? []).not.toContainEqual(expect.stringContaining('has changed'));
    const bytes = fs.readFileSync(sasplay.path);
    expect(spoiled(readSong(bytes))).toEqual([]);
    const index = JSON.parse(fs.readFileSync(path.join(mockHome.dir, 'song-transitions', fs.readdirSync(path.join(mockHome.dir, 'song-transitions')).find((name) => name.endsWith('.json'))!), 'utf8')) as { pairs: Record<string, { all: { provenance: { approvedBridgeSha256: string } }[] }> };
    const sounds = Object.values(index.pairs).flatMap(({ all: options }) => options.map(({ provenance }) => provenance.approvedBridgeSha256));
    expect([sounds.length, sounds.filter((sound) => !bytes.includes(sound))]).toEqual([6, []]);

    // The app started again reads them from there.
    const again = await new TransitionBook(coreTransitionHost).list();
    if (!again.ok) throw Error(again.error);
    expect(again.data.pairs.map(({ chosen, made: options }) => options.length === 1 && options[0].id === chosen.join() && !options[0].changed)).toEqual(Array(6).fill(true));
  }, 60_000);

  it('a scene behind a transition begins without what rang on before it; without one the mix is as it was', async () => {
    setSceneLevel();
    const at = [0, 5000, 40_000];
    const chorus = (file: string) => { const [left] = sceneSound(file, 1); return at.map((frame) => left[frame]); };
    const level = (index: number, frame: number) => stemSignal(index, 4 * BAR + frame, 0, 0.15) * 16_384;

    expect((await ended(await H.generate_transition_options({ from: 'Verse', to: 'Chorus' }))).error).toBeUndefined();
    const { sasplay } = await exported();
    const own = rig.outputs.findIndex(({ busKeys = [], trackKeys = [] }) => [...busKeys, ...trackKeys].some((key) => key.startsWith(`${coreScenes(activeCoreDocument()!.doc.project)[1].scene.id}|`)));
    const heard = chorus(sasplay.path);
    at.forEach((frame, i) => expect(Math.abs(heard[i] - level(own, frame))).toBeLessThanOrEqual(1));

    const [{ id, chosen }] = await pairs();
    expect(await H.select_transition({ pair: id, option: 'none' })).toMatchObject({ success: true, changes: { chosen: [] } });
    const plain = await exported();
    expect([plain.sasplay.transitions, rig.outputs.length]).toEqual([0, 1]);
    chorus(plain.sasplay.path).forEach((value, i) => expect(Math.abs(value - level(0, at[i]))).toBeLessThanOrEqual(1));

    expect(await H.select_transition({ pair: id, option: chosen.join() })).toMatchObject({ success: true });
    expect(await H.remove_transition_option({ option: chosen.join() })).toMatchObject({ success: true, changes: { missing: 6 } });
    expect(fs.readdirSync(path.join(mockHome.dir, 'song-transitions')).filter((name) => name.endsWith('.wav'))).toEqual([]);
  }, 60_000);

  it('a sound that is gone stops the export with words, before anything is rendered', async () => {
    await ended(await H.generate_transition_options({ from: 'Verse', to: 'Chorus' }));
    const folder = path.join(mockHome.dir, 'song-transitions');
    for (const name of fs.readdirSync(folder)) if (name.endsWith('.wav')) fs.rmSync(path.join(folder, name));
    const before = fake.methods().filter((method) => method === 'arrangement.renderStart').length;
    await expect(exported()).rejects.toThrow('The transition from Verse to Chorus cannot be read any more. Make another one, or choose none. Nothing was exported.');
    expect(fake.methods().filter((method) => method === 'arrangement.renderStart')).toHaveLength(before);
    expect(fs.readdirSync(path.join(dir, 'out'))).toEqual([]);
  }, 60_000);

  it('a sound that another program holds is waited for, and never said to be gone', async () => {
    const { store } = coreTransitionHost;
    const busy = (): NodeJS.ErrnoException => Object.assign(Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    const rename = jest.spyOn(fs.promises, 'rename').mockRejectedValueOnce(busy());
    await store.write('one', new Uint8Array([1, 2, 3]));
    expect(rename).toHaveBeenCalledTimes(2);
    const read = jest.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(busy());
    expect([...await store.read('one', '')]).toEqual([1, 2, 3]);
    read.mockRejectedValue(busy());
    await expect(store.read('one', '')).rejects.toThrow('This transition cannot be read just now: another program may be using it. Try again in a moment.');
    read.mockRestore();
    rename.mockRestore();
    await store.remove('one', '');
    await expect(store.read('one', '')).rejects.toThrow('This transition is not on this computer any more. Make another one.');
  }, 20_000);

  it('a job that is cancelled waits for nothing more, and signed out none is asked for', async () => {
    let asked = (): void => undefined;
    const waiting = new Promise<void>((resolve) => { asked = resolve; });
    service.mockImplementation((_url, { signal }) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason as Error));
      asked();
    }));
    const answer = await H.generate_transition_options({ from: 'Verse', to: 'Chorus' });
    await waiting;
    JobManager.getInstance().cancel((answer.changes as { jobId: string }).jobId);
    expect((await ended(answer)).status).not.toBe('completed');
    expect((await pairs())[0].made).toEqual([]);
    mockToken.now = null;
    expect(await H.generate_transition_options({ from: 'Verse', to: 'Chorus' })).toMatchObject({ success: false, error: 'SIGNED_OUT' });
    expect(service).toHaveBeenCalledTimes(1);
    process.env.CLERK_AUTH_TOKEN = 'from-outside';
    try { expect(await coreTransitionHost.signedIn()).toBe(true); }
    finally { delete process.env.CLERK_AUTH_TOKEN; }
  }, 60_000);

  describe('with singing in the chorus', () => {
    const [BUS, BAND, VOICE] = ['aaaaaaaa-0000-4000-8000-000000000000', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002'];
    /** The chorus has a band and a voice, on one bus or each by itself. */
    const chorus = (busId: string | null, tracks: ('band' | 'voice')[] = ['band', 'voice']): string => {
      const { scene } = coreScenes(activeCoreDocument()!.doc.project)[1];
      const like = scene.tracks[0];
      Object.assign(scene, { tracks: tracks.map((kind) => ({ ...like, id: kind === 'band' ? BAND : VOICE, name: kind === 'band' ? 'Band' : 'Ann', role: kind === 'band' ? 'pads' : 'vocals', meta: {}, busId, audioClips: [], altGroupId: undefined })) });
      return scene.id;
    };
    const rendered = () => fake.calls.flatMap(({ method, params }) => (method === 'arrangement.renderStart' ? [(params as { outputs: typeof rig.outputs }).outputs] : []));
    const make = async () => (await ended(await H.generate_transition_options({ from: 'Verse', to: 'Chorus' }))).error;

    it('a voice by itself is left out of what the transition is made from, and stays in the song', async () => {
      const scene = chorus(null);
      expect(await make()).toBeUndefined();
      const [unsung, whole] = rendered().map((all) => all.map(({ busKeys = [], trackKeys = [] }) => [...busKeys, ...trackKeys]).filter((keys) => keys.some((key) => key.startsWith(scene))));
      expect([unsung, whole]).toEqual([[[`${scene}|${BAND}`]], [[`${scene}|${BAND}`, `${scene}|${VOICE}`]]]);
      expect(rendered().flat().some(({ exceptTrackKeys }) => exceptTrackKeys)).toBe(false);
      expect((await exported()).sasplay.transitions).toBe(1);
      expect(rig.outputs.flatMap(({ trackKeys = [] }) => trackKeys)).toContain(`${scene}|${VOICE}`);
    }, 60_000);

    it('the mix without singing has only the scenes that somebody listens to', async () => {
      const scene = chorus(null);
      setSceneLevel();
      const song = await coreTransitionHost.song();
      if (!song.ok) throw Error(song.error);
      await song.data.sound([], () => undefined, new AbortController().signal, new Set([scene]), new Set([scene]));
      expect(rendered()).toEqual([[expect.objectContaining({ trackKeys: [`${scene}|${BAND}`] })]]);
    }, 60_000);

    it('a mix of some scenes, without singing, is as loud as they are in the whole song: that is measured once, of all scenes with their singing', async () => {
      const scene = chorus(null);
      // As after a change, which nothing was measured of yet.
      Object.assign(activeCoreDocument()!.doc, { seq: 1000 });
      const song = await coreTransitionHost.song();
      if (!song.ok) throw Error(song.error);
      const some = () => song.data.sound([], () => undefined, new AbortController().signal, new Set([scene]), new Set([scene]));
      await some();
      await some();
      const [BAND_ONLY, SUNG] = [[`${scene}|${BAND}`], [`${scene}|${BAND}`, `${scene}|${VOICE}`]];
      const [first, second] = rendered().map((all) => all.map(({ trackKeys = [] }) => trackKeys));
      expect(first).toHaveLength(3);
      expect(first).toEqual(expect.arrayContaining([BAND_ONLY, SUNG]));
      expect(second).toEqual([BAND_ONLY]);
    }, 60_000);

    it('a voice beside others on a bus is left out by an engine that can; with an older one nothing is sent, and it is said which track stands in the way', async () => {
      const scene = chorus(BUS);
      const before = await make();
      expect(before).toMatch(/does not take singing, and Ann cannot be left out here.*Mute it in the Arranger.*another role/);
      expect([rendered().length, service.mock.calls.length]).toEqual([0, 0]);
      fake.renderExcept = true;
      expect(await make()).toBeUndefined();
      expect(rendered().map((all) => all.filter(({ busKeys = [] }) => busKeys.some((key) => key.startsWith(scene))).map(({ exceptTrackKeys }) => exceptTrackKeys))).toEqual([[[`${scene}|${VOICE}`]], [undefined]]);
    }, 60_000);

    it('a voice that is muted in the Arranger stands in nobody\'s way', async () => {
      chorus(BUS);
      fake.mutedRows.add(VOICE);
      expect(await make()).toBeUndefined();
      expect(service).toHaveBeenCalledTimes(1);
    }, 60_000);

    it('a voice alone: nothing is rendered or sent', async () => {
      chorus(null, ['voice']);
      const answer = await H.generate_transition_options({ from: 'Verse', to: 'Chorus' });
      expect(answer.success ? (await ended(answer)).error : answer.message).toMatch(/^Chorus has nothing but singing here/);
      expect([rendered().length, service.mock.calls.length]).toEqual([0, 0]);
    });
  });
});
