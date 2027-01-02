/**
 * @jest-environment node
 *
 * The arrangement on a made-up music site, from Desktop: by the dialog's calls and by command, from the engine's render to the
 * bytes that arrive. The fake engine lets every scene ring through the whole song.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockHome = { dir: '' };
const mockLine = { online: true };
const mockToken: { now: string | null } = { now: null };
jest.mock('../../../../shared/paths', () => ({ ...jest.requireActual<object>('../../../../shared/paths'), getConsistentUserDataPath: () => mockHome.dir }));
jest.mock('electron', () => ({ ipcMain: { handle: (): void => undefined, on: (): void => undefined, removeHandler: (): void => undefined }, net: { isOnline: () => mockLine.online } }));
jest.mock('worker_threads', () => jest.requireActual<object>('../../../services/arranger/__tests__/song-files-thread-source'));
jest.mock('../../../auth/token-storage', () => ({ hasToken: () => mockToken.now !== null, getToken: () => mockToken.now }));
jest.mock('../../../auth/clerk-oauth', () => ({
  getValidAuthToken: async () => mockToken.now, decodeJWT: (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as unknown,
}));

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { readSong } from '../../../../../tests/e2e-electron/player-file';
import { glyphsLost } from '../../../../../tests/e2e-web/helpers/gateway-rules';
import { MOST_SONG_BYTES } from '../../../../shared/types/song-publish.types';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';
import { coreScenes } from '../../../services/core-document';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import * as sceneGlyphs from '../../../services/core-scene-glyphs';
import { JobManager } from '../../../services/job-manager';
import { CORE_SONG_PUBLISH_TOOL_HANDLERS as H, coreSongPublishHost, coreSongPublisher as publisher } from '../core-song-publish';
import { coreSongTransitions } from '../core-song-transitions';
import { CORE_TRANSPORT_TOOL_HANDLERS } from '../core-transport-handlers';
import { openAs, songRig, transitionService, type SongRig } from './fixtures/core-song-rig';

// A song is mixed, mastered and written here, some two seconds each time.
jest.setTimeout(60_000);

const signedInAs = (sub: string): string => `x.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.y`;
const realFetch = global.fetch;
let rig: SongRig;
/** The made-up site: what it has, by id, and what it was asked. */
let site: Map<string, { bytes: Buffer; title: string; visibility: string; glyphs: string | null }>;
let asked: { method: string; path: string; token: string | null }[];
/** What the site answers instead, once. */
let instead: (() => Response | Promise<Response>) | null;

beforeEach(() => {
  rig = songRig();
  mockHome.dir = path.join(rig.dir, 'app');
  mockToken.now = signedInAs('ann');
  mockLine.online = true;
  site = new Map();
  asked = [];
  instead = null;
  const transition = transitionService();
  global.fetch = (async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url);
    const headers = new Headers(init.headers);
    asked.push({ method: init.method ?? 'GET', path: pathname, token: headers.get('Authorization') });
    if (pathname === '/v1/lyria/transitions') return transition(init.body);
    if (pathname === '/v1/me') return Response.json({ email: 'ben of the band' });
    if (init.method === 'POST') {
      const bytes = Buffer.from(init.body as Uint8Array);
      const id = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
      const known = site.has(id);
      if (!known) site.set(id, { bytes, title: headers.get('X-Song-Title') ?? '', visibility: headers.get('X-Song-Visibility') ?? '', glyphs: headers.get('X-Song-Glyphs') });
      const special = instead;
      instead = null;
      return special ? special() : Response.json({ id }, { status: known ? 200 : 201 });
    }
    const id = pathname.split('/').pop()!;
    const song = site.get(id);
    if (!song) return Response.json({}, { status: 404 });
    if (init.method === 'DELETE') site.delete(id);
    if (init.method === 'PATCH') {
      const { sceneGlyphs, ...values } = JSON.parse(init.body as string) as { sceneGlyphs?: unknown[] | null };
      Object.assign(song, values);
      if (sceneGlyphs !== undefined) {
        song.glyphs = sceneGlyphs && encodeURIComponent(JSON.stringify(sceneGlyphs));
        return Response.json({ id, scenes: (sceneGlyphs ?? [{}]).map((glyph) => (sceneGlyphs ? { glyph } : {})) });
      }
    }
    return Response.json({});
  }) as typeof fetch;
});
afterEach(() => {
  publisher.stop();
  global.fetch = realFetch;
  rig.end();
});

const publish = (request: { title?: string; listed?: boolean } = {}, signal: AbortSignal | null = null, progress: (percent: number, message: string) => void = () => undefined) =>
  publisher.start({ title: 'Night Drive', listed: false, ...request }, progress, signal);
const songs = async (): Promise<string[]> => {
  const context = await publisher.context();
  if (!context.ok) throw Error(context.error);
  return context.data.songs.map(({ title, listed }) => `${title}${listed ? ' for everybody' : ''}`);
};
async function ended(answer: OperationResult): Promise<{ status: string; result?: unknown; error?: string }> {
  const { jobId } = (answer.changes ?? {}) as { jobId?: string };
  if (!jobId) throw Error(answer.message ?? 'no job');
  for (;;) {
    const job = JobManager.getInstance().getJob(jobId);
    if (job && ['completed', 'failed', 'cancelled'].includes(job.status)) return job;
    await new Promise((turn) => { setTimeout(turn, 10); });
  }
}

const exported = async () => ended(await CORE_TRANSPORT_TOOL_HANDLERS.arrangement_export({ path: path.join(rig.dir, 'out'), name: 'Song', outputs: ['sasplay'] }));

describe('publishing the open song', () => {
  it('sends the file that an export writes, tells the link, and leaves nothing on the way', async () => {
    const said: number[] = [];
    const reply = await publish({}, null, (percent) => said.push(percent));
    expect(reply).toMatchObject({ ok: true, data: { again: false, song: { title: 'Night Drive', listed: false, link: expect.stringMatching(/^https:.*\/s\/[0-9a-f]{16}$/) } } });
    const [[id, sent]] = [...site];
    expect(sent).toMatchObject({ title: 'Night Drive', visibility: 'unlisted' });
    // Nobody set a scene level, so each scene that has tracks is a file of its own, to be made as loud as the other.
    expect(rig.outputs.map(({ busKeys = [], trackKeys = [] }) => busKeys.length + trackKeys.length > 0)).toEqual([true, true]);
    expect(said).toEqual([...said].sort((a, b) => a - b));
    expect(said[said.length - 1]).toBe(95);
    expect(asked.every(({ token }) => token === `Bearer ${mockToken.now}`)).toBe(true);

    const { changes } = (await exported()).result as { changes: { sasplay: { path: string } } };
    expect(sent.bytes.equals(fs.readFileSync(changes.sasplay.path))).toBe(true);
    // Nothing of this computer or of the plug-ins that made the sound.
    const { manifest } = readSong(sent.bytes);
    expect(JSON.stringify(manifest)).not.toMatch(/VST3|\.vst|\/private|\/Users|\.component/i);
    expect(sent.bytes.includes(rig.dir)).toBe(false);
    expect(await publisher.state(id)).toMatchObject({ ok: true, data: { state: 'live' } });
    expect(await songs()).toEqual(['Night Drive']);
  });

  it('carries the Glyph of each scene that it plays, and goes without them when they cannot be made', async () => {
    await publish();
    const [{ glyphs }] = [...site.values()];
    const recipes = JSON.parse(decodeURIComponent(glyphs!)) as { id: string; name: string; tracks: unknown[]; chords: unknown[] }[];
    const { doc } = activeCoreDocument()!;
    expect(recipes.map(({ id, name }) => [id, name])).toEqual(coreScenes(doc.project).map(({ scene }) => [scene.id, scene.name]));
    expect([recipes[0].tracks.length, recipes[0].chords.length]).toEqual([3, 3]);
    expect(glyphs).toMatch(/^[\x20-\x7e]+$/);

    site.clear();
    jest.spyOn(sceneGlyphs, 'publishedCoreSceneGlyphs').mockRejectedValueOnce(new Error('no'));
    expect(await publish()).toMatchObject({ ok: true });
    expect([...site.values()]).toMatchObject([{ glyphs: null }]);
  });

  it('of a song with more scenes than fit it carries the first Glyphs, whole and in order', async () => {
    const scenes = Array.from({ length: 30 }, (_, i) => ({ id: `scene-${i}`, name: `\u00c9tude ${i}`, tracks: ['x'.repeat(900)] }));
    jest.spyOn(sceneGlyphs, 'publishedCoreSceneGlyphs').mockResolvedValueOnce(scenes as never);
    const said = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await publish()).toMatchObject({ ok: true });
    const [{ glyphs }] = [...site.values()];
    const sent = JSON.parse(decodeURIComponent(glyphs!)) as unknown[];
    expect(sent).toEqual(scenes.slice(0, sent.length));
    expect(glyphs!.length).toBeLessThanOrEqual(14_000);
    expect(encodeURIComponent(JSON.stringify(scenes.slice(0, sent.length + 1))).length).toBeGreaterThan(14_000);
    expect(said).toHaveBeenCalledWith(expect.stringContaining(`the last ${30 - sent.length} scenes`));
    said.mockRestore();
  });

  it('with a chosen transition the song has it', async () => {
    const list = await coreSongTransitions.list();
    if (!list.ok) throw Error(list.error);
    const way = list.data.pairs.find(({ inSong }) => inSong > 0)!;
    expect(await coreSongTransitions.make([{ pair: way.id }])).toMatchObject({ ok: true });
    expect(await publisher.context()).toMatchObject({ ok: true, data: { transitions: 1 } });
    expect(await publish()).toMatchObject({ ok: true });
    // From each scene alone, in the pieces that an export writes. The fake engine gives each output of a render another sound, and
    // an export has the mix among them: tests/e2e-electron/song-publish.spec.ts compares the bytes.
    expect(rig.outputs).toHaveLength(2);
    const { changes } = (await exported()).result as { changes: { sasplay: { path: string; transitions: number } } };
    const pieces = (bytes: Buffer): string[] => Object.entries(readSong(bytes).manifest.assets).map(([name, { frames }]) => `${name} ${frames}`);
    expect([changes.sasplay.transitions, pieces([...site.values()][0].bytes)]).toEqual([1, pieces(fs.readFileSync(changes.sasplay.path))]);
  });

  it('a connection that breaks after the song arrived: sent again it is the same song with the same link', async () => {
    instead = () => { throw new TypeError('fetch failed'); };
    expect(await publish()).toMatchObject({ ok: false, errorCode: 'CONNECTION', error: expect.stringContaining('you get the same link') });
    expect(await songs()).toEqual([]);
    expect(await publish()).toMatchObject({ ok: true, data: { again: true } });
    expect([site.size, await songs()]).toEqual([1, ['Night Drive']]);
  });

  it('a title in other letters and a song for everybody are written after it arrived', async () => {
    await publish({ title: 'Ночь', listed: true });
    expect([...site.values()]).toMatchObject([{ title: 'Ночь', visibility: 'public' }]);
    expect(await songs()).toEqual(['Ночь for everybody']);
  });

  it('without an account, without a line, or cancelled on the way, nothing arrives', async () => {
    mockToken.now = null;
    expect(await publish()).toMatchObject({ ok: false, errorCode: 'SIGNED_OUT' });
    expect(rig.outputs).toEqual([]);
    mockToken.now = signedInAs('ann');
    mockLine.online = false;
    expect(await publish()).toMatchObject({ ok: false, errorCode: 'OFFLINE' });
    mockLine.online = true;
    expect(await publish({}, null, (percent) => { if (percent > 60) publisher.stop(); })).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect([asked, site.size]).toEqual([[], 0]);
    expect(await publish()).toMatchObject({ ok: true });
  });

  it('a song larger than the site takes is not sent', async () => {
    const read = fs.promises.readFile;
    jest.spyOn(fs.promises, 'readFile').mockImplementation((async (...args: Parameters<typeof read>) => (String(args[0]).endsWith('song') ? Buffer.alloc(MOST_SONG_BYTES + 1) : read(...args))) as typeof read);
    expect(await publish()).toMatchObject({ ok: false, errorCode: 'TOO_LARGE', error: expect.stringMatching(/64\.0 MB.*Take away about 1 seconds/) });
    expect(asked).toEqual([]);
  });

  it('one song at a time', async () => {
    const [first, second] = await Promise.all([publish(), publish()]);
    expect([first.ok, second]).toEqual([true, expect.objectContaining({ ok: false, errorCode: 'BUSY' })]);
  });

  it('each account has its own list: nobody loses a song that somebody else took a look at', async () => {
    await publish();
    mockToken.now = signedInAs('ben');
    expect(await publisher.context()).toMatchObject({ data: { songs: [], switchedTo: 'ben of the band' } });
    mockToken.now = signedInAs('ann');
    expect(await songs()).toEqual(['Night Drive']);
    expect(await publisher.context()).not.toHaveProperty('data.switchedTo');
  });

  it.each([
    ['cancelled', () => { publisher.stop(); }],
    ['whose window is gone', (window: AbortController) => { window.abort(); }],
  ])('a song that is %s makes room for the next one at once', async (_, end) => {
    const window = new AbortController();
    let next: ReturnType<typeof publish> | undefined;
    const first = await publish({}, window.signal, (percent) => {
      if (percent <= 60 || next) return;
      end(window);
      next = publish({ title: 'The next one' });
    });
    expect(first).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect(await next).toMatchObject({ ok: true });
    expect([...site.values()].map(({ title }) => title)).toEqual(['The next one']);
  });

  it('a site that does not answer in time ends it too, and the next song goes', async () => {
    instead = () => { throw new DOMException('The operation timed out.', 'TimeoutError'); };
    expect(await publish()).toMatchObject({ ok: false, errorCode: 'CONNECTION' });
    expect(await publish()).toMatchObject({ ok: true, data: { again: true } });
  });

  it('the list belongs to the project, not to its folder: it is there after the folder has moved', async () => {
    await publish();
    openAs({ folder: '/elsewhere/Song.sasproject' });
    expect(await songs()).toEqual(['Night Drive']);
    openAs({ uuid: '99999999-9999-4999-8999-999999999999' });
    expect(await songs()).toEqual([]);
  });
});

describe('the list with two older songs in it', () => {
  const older = ['olderolderolder1', 'olderolderolder2'].map((id) => ({ id, title: id, link: `https://music.test/s/${id}`, publishedAt: '2026-01-01T00:00:00.000Z', listed: false }));
  let file: string;
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await publish();
    const folder = path.join(mockHome.dir, 'published-songs', 'ann');
    file = path.join(folder, fs.readdirSync(folder)[0]);
    fs.writeFileSync(file, JSON.stringify(older));
  });
  afterEach(() => { jest.restoreAllMocks(); });
  /** Another program holds the list for so many reads. */
  const held = (times: number): void => {
    const { readFile } = fs.promises;
    jest.spyOn(fs.promises, 'readFile').mockImplementation((async (name: string, how: 'utf8') => {
      if (name === file && times-- > 0) throw Object.assign(Error('held'), { code: 'EBUSY' });
      return readFile(name, how);
    }) as typeof readFile);
  };

  it('is waited for when a program holds it for a moment', async () => {
    site.clear(); // a new song reads the list once, to change it
    held(1);
    expect(await publish()).not.toHaveProperty('userMessage');
    expect(await songs()).toEqual(['Night Drive', 'olderolderolder1', 'olderolderolder2']);
  });

  it('is left as it is when it cannot be read', async () => {
    const before = fs.readFileSync(file, 'utf8');
    held(Infinity);
    expect(await publish()).toMatchObject({ ok: true, userMessage: expect.stringMatching(/could not be added to the list/) });
    expect(await H.list_published_songs({})).toMatchObject({ success: false, error: 'list_unreadable' });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('is kept under another name when it is damaged', async () => {
    fs.writeFileSync(file, '[{"id":"older');
    expect(await publish()).not.toHaveProperty('userMessage');
    expect(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.damaged-')).map((name) => fs.readFileSync(path.join(path.dirname(file), name), 'utf8'))).toEqual(['[{"id":"older']);
    expect(await songs()).toEqual(['Night Drive']);
  });
});

describe('by command', () => {
  it('leaves a song that everybody can find as it is when it is published again without a word about it', async () => {
    await publish({ title: 'Night Drive', listed: true });
    expect(await ended(await H.publish_song({}))).toMatchObject({ result: { message: expect.stringMatching(/was published before.* Everybody can find it/) } });
    expect([...site.values()]).toEqual([expect.objectContaining({ title: 'Night Drive', visibility: 'public' })]);
  });

  it('publishes in a job, only for people with the link unless it is asked for, lists it and takes it down', async () => {
    const job = await ended(await H.publish_song({ title: 'Night Drive' }));
    expect(job).toMatchObject({ status: 'completed', result: { message: expect.stringMatching(/^Published: https.*Only people with the link/), changes: { song: { title: 'Night Drive', listed: false }, again: false } } });
    const listed = await H.list_published_songs({});
    expect(listed).toMatchObject({ success: true, changes: { songs: [{ title: 'Night Drive', state: 'live', listed: false }], signedIn: true } });
    const [{ id }] = (listed.changes as { songs: { id: string }[] }).songs;
    expect(await H.take_down_song({ id: 'abcdefghij012345' })).toMatchObject({ success: false, error: 'song_not_found' });
    expect(site.size).toBe(1);
    expect(await H.take_down_song({ id })).toMatchObject({ success: true, changes: { removed: id } });
    expect([site.size, (await H.list_published_songs({})).changes]).toEqual([0, expect.objectContaining({ songs: [] })]);
  });

  it('shows a published song with the Glyphs of its scenes as they are now, and gives them back to the site', async () => {
    await ended(await H.publish_song({ title: 'Night Drive' }));
    const [[id, song]] = [...site];
    const { bytes, glyphs } = song;
    expect(glyphsLost(glyphs ?? undefined)).toEqual([]);
    song.glyphs = null;
    asked = [];
    expect(await H.update_song_glyphs({ id })).toMatchObject({ success: true, message: expect.stringMatching(/Its sound and its link stay/), changes: { id, reset: false } });
    expect(song).toEqual({ bytes, title: 'Night Drive', visibility: 'unlisted', glyphs });
    expect(asked.map(({ method, path }) => `${method} ${path}`)).toEqual([`PATCH /v1/songs/${id}`]);
    expect(await H.update_song_glyphs({ id, reset: true })).toMatchObject({ success: true, changes: { reset: true } });
    expect(song.glyphs).toBeNull();
    expect(await H.update_song_glyphs({})).toMatchObject({ success: false, error: 'validation_failed' });
    expect(await H.update_song_glyphs({ id: 'abcdefghij012345' })).toMatchObject({ success: false, error: 'song_not_found' });
  });

  it('asks after four songs at a time, keeps their order, and does not call one gone that could not be asked', async () => {
    const id = (n: number): string => `song${String(n).padStart(12, '0')}`;
    const list = Array.from({ length: 10 }, (_, n) => ({ id: id(n), title: `Song ${n}`, link: `https://music.test/s/${id(n)}`, publishedAt: '2026-01-01T00:00:00.000Z', listed: false }));
    const read = jest.spyOn(coreSongPublishHost.list, 'read').mockResolvedValue(JSON.stringify(list));
    let [now, most] = [0, 0];
    global.fetch = (async (url: string) => {
      const n = Number(new URL(url).pathname.slice(-12));
      most = Math.max(most, ++now);
      await new Promise((turn) => { setTimeout(turn, 30 - 2 * n); });
      now -= 1;
      if (n === 3) throw Error('no answer');
      return Response.json({}, { status: n === 5 ? 404 : 200 });
    }) as typeof fetch;
    try {
      const { message, changes } = await H.list_published_songs({});
      const found = (changes as { songs: { id: string; state: string | null; problem?: string }[] }).songs;
      expect(found.map((song) => [song.id, song.state])).toEqual(list.map((song, n) => [song.id, n === 3 ? null : n === 5 ? 'gone' : 'live']));
      expect([most, found[3].problem, message]).toEqual([4, expect.stringContaining('could not be asked'), expect.stringMatching(/^10 songs were .* could not be asked about 1 of them just now\.$/)]);
    } finally {
      read.mockRestore();
    }
  });

  it('on a dead line it asks after four songs, not after twenty, and says so', async () => {
    const list = Array.from({ length: 20 }, (_, n) => ({ id: `song${String(n).padStart(12, '0')}`, title: `Song ${n}`, link: `https://music.test/s/song${String(n).padStart(12, '0')}`, publishedAt: '2026-01-01T00:00:00.000Z', listed: false }));
    const read = jest.spyOn(coreSongPublishHost.list, 'read').mockResolvedValue(JSON.stringify(list));
    let questions = 0;
    global.fetch = (async () => { questions += 1; throw Error('no line'); }) as typeof fetch;
    try {
      const { success, message, changes } = await H.list_published_songs({});
      const found = (changes as { songs: { title: string; state: string | null }[] }).songs;
      expect(found.map(({ title, state }) => [title, state])).toEqual(list.map(({ title }) => [title, null]));
      expect([success, questions, message]).toEqual([true, 4, expect.stringMatching(/^20 songs were .* does not answer, .* then list them again\.$/)]);
    } finally {
      read.mockRestore();
    }
  });

  it('starts nothing when nobody is signed in', async () => {
    mockToken.now = null;
    expect(await H.publish_song({})).toMatchObject({ success: false, error: 'SIGNED_OUT' });
  });
});
