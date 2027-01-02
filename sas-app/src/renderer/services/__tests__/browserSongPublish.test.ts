/** What Publish makes of the arrangement's sections, and what it says when the music site does not take the song. The way through the page is tests/e2e-web/song-publish.spec.ts. */
import { webcrypto } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { SongPlan } from '../browserSongMix';
import { refusalWords } from '../../../shared/sasplay/song-publisher';
import { getBrowserPluginStateStore } from '../browserPluginState';
import { BrowserSongPublish, songPieces, transitionSong, type PublishHost } from '../browserSongPublish';

const RATE = 48_000;
const marker = (sceneId: string, label: string, startBeat: number, meter = '4/4') => ({ instanceId: `${sceneId}-${startBeat}`, sceneId, label, startBeat, meter });
const plan = (markers: object[], seconds = 8, bpm = 120) => ({
  project: { projectId: 'p', scenes: { a: { name: 'Verse' }, b: { name: 'Drop' } } }, bpm, frames: seconds * RATE, lowered: { markers },
}) as unknown as SongPlan;

describe('the sections as the player’s scenes', () => {
  it('begin where they are heard, the pickup with the first and the tail with the last', () => {
    const pieces = songPieces(plan([marker('a', 'Verse 1', 1), marker('b', 'Drop 1', 9, '3/4'), marker('a', 'Bridge', 15)]), 500_000);
    expect(pieces).toEqual([
      { name: 'Verse', enter: 'a', leave: 'a', start: 0, end: 9 * RATE / 2, bar: 2 * RATE, meter: { num: 4, den: 4 } },
      { name: 'Drop', enter: 'b', leave: 'b', start: 9 * RATE / 2, end: 15 * RATE / 2, bar: 1.5 * RATE, meter: { num: 3, den: 4 } },
      { name: 'Bridge', enter: 'a', leave: 'a', start: 15 * RATE / 2, end: 500_000, bar: 2 * RATE, meter: { num: 4, den: 4 } },
    ]);
  });
});

describe('the song as its transitions see it', () => {
  it('has the scenes with their tracks, a chord for each bar, and the ways between the sections', () => {
    const song = plan([marker('a', 'Verse 1', 0), marker('b', 'Drop 1', 8), marker('a', 'Verse 2', 12)]);
    Object.assign(song, { layers: [] });
    Object.assign(song.project.scenes.a, { key: { tonic: 'A', mode: 'minor' }, chords: ['A:min', 'A:min', 'A:min', 'A:min', 'F:maj', 'F:maj', 'F:maj', 'F:maj'] });
    const track = (homeSceneId: string, role: string) => ({ id: role, homeSceneId, name: role, panelId: null, role });
    const { sections, scenes, bpm } = transitionSong(song, {
      scenes: [{ id: 'a', name: 'Verse', loopBars: 4, meter: '4/4' }, { id: 'b', name: 'Drop', loopBars: 2, meter: '4/4' }], tracks: [track('a', 'bass'), track('b', 'bass'), track('b', 'kick')],
    } as unknown as Parameters<typeof transitionSong>[1]);
    expect(bpm).toBe(120);
    expect(sections.map(({ sceneId, start, end }) => [sceneId, start / RATE, end / RATE])).toEqual([['a', 0, 4], ['b', 4, 6], ['a', 6, 8]]);
    expect(scenes).toMatchObject([{ id: 'a', layers: 1, drums: false, key: 'A minor', chords: ['A:min', 'F:maj'] }, { id: 'b', layers: 2, drums: true, key: 'C major', chords: [] }]);
  });
});

describe('what the musician is told', () => {
  it.each([
    [409, 'song_limit_reached', /Take one down first/],
    [429, 'publish_rate_limited', /tomorrow/],
    [503, 'publish_unavailable', /paused/],
    [503, 'song_check_unavailable', /in a minute/],
    [403, 'unauthenticated', /Sign in/],
    [413, 'song_too_large', /shorter sections/],
    [422, 'song_refused', /not accept/],
  ])('%i %s', (status, error, words) => expect(refusalWords(status, error)).toMatch(words));

  const publish = (over: Partial<PublishHost>, render = jest.fn<() => Promise<never>>()) => new BrowserSongPublish({
    read: async () => ({ ok: true, data: { project: { projectId: 'p' } as never, catalog: { scenes: [], tracks: [] }, bpm: 120, name: 'Song' } }),
    signedIn: async () => true, request: jest.fn<PublishHost['request']>(), origin: () => 'https://songs.test', ...over,
  }, render as never, () => plan([marker('a', 'Verse 1', 0)]));

  it('without an account nothing is made', async () => {
    const render = jest.fn<() => Promise<never>>();
    const reply = await publish({ signedIn: async () => false }, render).publish({ title: 'x', listed: false }, () => undefined, new AbortController().signal);
    expect(reply).toMatchObject({ ok: false, errorCode: 'SIGNED_OUT' });
    expect(render).not.toHaveBeenCalled();
  });

  it('without chosen transitions publishing is blocked before rendering or uploading', async () => {
    const render = jest.fn<() => Promise<never>>();
    const request = jest.fn<PublishHost['request']>();
    const twoScenes = new BrowserSongPublish({
      read: async () => ({
        ok: true,
        data: {
          project: { projectId: 'p', scenes: { a: { name: 'Verse' }, b: { name: 'Drop' } } } as never,
          catalog: { scenes: [], tracks: [] },
          bpm: 120,
          name: 'Song',
        },
      }),
      signedIn: async () => true,
      request,
      origin: () => 'https://songs.test',
    }, render as never, () => ({ ...plan([marker('a', 'Verse 1', 0), marker('b', 'Drop 1', 8)]), layers: [] } as unknown as SongPlan));
    const reply = await twoScenes.publish({ title: 'x', listed: false }, () => undefined, new AbortController().signal);
    expect(reply).toMatchObject({ ok: false, errorCode: 'TRANSITIONS_REQUIRED' });
    expect(render).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  describe('by the site, in the words of Desktop', () => {
    const scenes = { a: { name: 'Verse' }, b: { name: 'Drop' } };
    /** Two scenes with one chosen transition, mixed to three bytes. */
    const ready = (request: PublishHost['request'], planned: () => object = () => ({ ...plan([marker('a', 'Verse 1', 0), marker('b', 'Drop 1', 8)]), layers: [] })) => {
      const page = new BrowserSongPublish({
        read: async () => ({ ok: true, data: { project: { projectId: 'p', scenes } as never, catalog: { scenes: [], tracks: [] }, bpm: 120, name: 'Song' } }),
        signedIn: async () => true, request, origin: () => 'https://songs.test',
      }, jest.fn() as never, planned as never);
      jest.spyOn(page.transitions, 'chosen').mockResolvedValue({ count: 1, frames: 0 } as never);
      jest.spyOn(page as never as { write: () => Promise<object> }, 'write').mockResolvedValue({ bytes: new Uint8Array(3), seconds: 8, changed: false });
      return page;
    };
    const send = (page: BrowserSongPublish) => page.publish({ title: 'x', listed: false }, () => undefined, new AbortController().signal);
    beforeEach(() => { localStorage.clear(); jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
    afterEach(() => { jest.restoreAllMocks(); });

    it.each([
      [422, { error: 'song_refused', code: 'ARCHIVE_MALFORMED', message: 'ARCHIVE_MALFORMED: scene-1-to-scene-2: invalid frame count' }, /transition from scene 1 to scene 2 has a length/],
      [422, { error: 'song_refused', code: 'UNKNOWN_REQUIRED_FEATURE', message: 'UNKNOWN_REQUIRED_FEATURE: x' }, /Lab is newer than the music site/],
      [422, { error: 'song_refused', code: 'SONG_VISUAL_INVALID', message: 'SONG_VISUAL_INVALID: stage.inMs must be a whole number' }, /Its reason: “stage\.inMs must be a whole number”/],
      [409, { error: 'song_limit_reached' }, /Take one down first/],
    ])('%i %j', async (status, body, words) => {
      const reply = await send(ready(async () => ({ ok: false, status, headers: new Headers(), json: async () => body }) as Response));
      expect(reply).toMatchObject({ ok: false, errorCode: body.error, error: expect.stringMatching(words) });
      const { code, message } = body as { code?: string; message?: string };
      expect((reply as { error: string }).error).toBe(refusalWords(status, body.error, code, message));
    });

    it('a song that cannot be planned is told as an answer, and nothing is sent', async () => {
      const request = jest.fn<PublishHost['request']>();
      const reply = await send(ready(request, () => { throw Error('The arrangement has no sections.'); }));
      expect(reply).toMatchObject({ ok: false, error: 'The arrangement has no sections.' });
      expect(request).not.toHaveBeenCalled();
    });

    it('a song whose Glyphs cannot be made is published without them', async () => {
      const request = jest.fn<PublishHost['request']>().mockResolvedValue({ ok: true, status: 201, headers: new Headers(), json: async () => ({ id: 'abcdefghij012345' }) } as Response);
      jest.spyOn(getBrowserPluginStateStore(), 'listAllTracks').mockImplementation(() => { throw Error('no Glyph'); });
      expect(await send(ready(request))).toMatchObject({ ok: true });
      expect(console.warn).toHaveBeenCalledWith('[publish] the scene Glyphs could not be made', expect.any(Error));
      expect(request.mock.calls[0][1].headers).not.toHaveProperty('X-Song-Glyphs');
    });
  });

  it('a song the site no longer has leaves the list as one that was taken down does', async () => {
    const kept = { id: 'abcdefghij012345', title: 'x', link: 'https://songs.test/s/abcdefghij012345', publishedAt: '2026-01-01T00:00:00Z', listed: false };
    localStorage.setItem('sas-published-songs:p', JSON.stringify([kept, { id: 'broken' }]));
    const page = publish({ request: async () => ({ ok: false, status: 404, json: async () => ({}) }) as Response });
    expect(await page.context()).toMatchObject({ ok: true, data: { songs: [kept], seconds: 8 } });
    expect(await page.takeDown(kept.id)).toEqual({ ok: true, data: true });
    expect(await page.context()).toMatchObject({ data: { songs: [] } });
  });

  it('a song that could not be taken down stays in the list', async () => {
    const kept = { id: 'abcdefghij012345', title: 'x', link: 'https://songs.test/s/abcdefghij012345', publishedAt: '2026-01-01T00:00:00Z', listed: false };
    localStorage.setItem('sas-published-songs:p', JSON.stringify([kept]));
    const page = publish({ request: async () => { throw new TypeError('Failed to fetch'); } });
    expect(await page.takeDown(kept.id)).toMatchObject({ ok: false });
    expect(await page.context()).toMatchObject({ data: { songs: [kept] } });
  });
});

describe('the song file', () => {
  // The test page has no checksums of its own.
  const own = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  beforeAll(() => { Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true }); });
  afterAll(() => { if (own) Object.defineProperty(globalThis, 'crypto', own); });

  const song = (markers: object[], seconds: number, render: unknown) => {
    const planned = () => ({ ...plan(markers, seconds), project: { projectId: 'p', scenes: { a: { name: 'Verse', levelDb: 0 }, b: { name: 'Drop', levelDb: 0 } } }, layers: [] }) as unknown as SongPlan;
    const made = new BrowserSongPublish({ read: async () => { throw Error('not asked'); }, signedIn: async () => true, request: async () => new Response(), origin: () => '' },
      render as never, planned as never, { index: async () => null } as never);
    return made.makeSongBytes({ project: { projectId: 'p', scenes: {} }, bpm: 120 } as never, { scenes: [], tracks: [] } as never, () => undefined, new AbortController().signal);
  };

  it('a song that the player cannot carry is refused before it is mixed', async () => {
    const render = jest.fn();
    await expect(song([marker('a', 'Verse', 0)], 15 * 120 + 60, render)).rejects.toThrow('too long to publish');
    expect(render).not.toHaveBeenCalled();
  });

  it('tells how many scenes the file has, not how many sections the arrangement has', async () => {
    const sound = (frames: number) => Float32Array.from({ length: frames }, (_, i) => 0.2 * Math.sin(i / 20));
    const render = async ({ frames }: SongPlan) => ({ audio: { getChannelData: () => sound(frames) }, from: 0, frames });
    // Two sections are cut into three scenes, the fewest that a player takes.
    expect(await song([marker('a', 'Verse', 0), marker('b', 'Drop', 2)], 2, render)).toMatchObject({ scenes: 3, large: false, transitions: 0 });
  }, 30_000);
});

describe('how loud the scenes are for the player', () => {
  const scene = (sceneId: string, levelDb?: number) => [sceneId, { id: sceneId, name: sceneId, ...(levelDb === undefined ? {} : { levelDb }) }] as const;
  const arranged = (b?: number) => ({
    projectId: 'p', scenes: Object.fromEntries([scene('a'), scene('b', b)]),
    arrangement: {
      instances: { i: { id: 'i', orderKey: 'a0', variantId: 'v' }, j: { id: 'j', orderKey: 'a1', variantId: 'w' } },
      variants: { v: { id: 'v', sceneId: 'a', lengthBars: 4, newLayers: 'on', layers: {} }, w: { id: 'w', sceneId: 'b', lengthBars: 4, newLayers: 'on', layers: {} } },
    },
  });
  /** Makes the song twice with a mixer that only says which levels it was given. */
  const levelsOf = async (project: object) => {
    const heard: unknown[] = [];
    const match = jest.fn(async () => ({ rows: [{ sceneId: 'a', gainDb: -4.5 }, { sceneId: 'b', gainDb: null }] }));
    const catalog = { scenes: [{ id: 'a', loopBars: 4 }, { id: 'b', loopBars: 4 }], tracks: [] } as never;
    const render = async ({ project: { scenes } }: SongPlan) => { heard.push([scenes.a.levelDb, scenes.b.levelDb]); throw Error('far enough'); };
    const planned = (given: unknown) => ({ ...plan([marker('a', 'Verse', 0), marker('b', 'Drop', 8)]), project: given, layers: [] }) as unknown as SongPlan;
    const store = { index: async () => null } as never;
    const song = new BrowserSongPublish({ read: async () => { throw Error('not asked'); }, signedIn: async () => true, request: async () => new Response(), origin: () => '' }, render as never, planned as never, store, match as never);
    for (let i = 0; i < 2; i += 1) await expect(song.makeSongBytes({ project, bpm: 120 } as never, catalog, () => undefined, new AbortController().signal)).rejects.toThrow('far enough');
    return { heard, match };
  };

  it('the scenes of a song without levels are measured once and made equally loud; the project keeps none', async () => {
    const project = arranged();
    const { heard, match } = await levelsOf(project);
    expect(heard).toEqual([[-4.5, undefined], [-4.5, undefined]]);
    expect(match).toHaveBeenCalledTimes(1);
    expect(match).toHaveBeenCalledWith(project, expect.anything(), 120, { matchOn: 'overall', apply: false }, expect.any(Function));
    expect(project).toEqual(arranged());
  });

  it('where somebody has set a level, all stay as they are', async () => {
    const { heard, match } = await levelsOf(arranged(-2));
    expect(heard[0]).toEqual([undefined, -2]);
    expect(match).not.toHaveBeenCalled();
  });
});
