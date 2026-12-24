/** What Publish makes of the arrangement's sections, and what it says when the music site does not take the song. The way through the page is tests/e2e-web/song-publish.spec.ts. */
import { describe, expect, it, jest } from '@jest/globals';
import type { SongPlan } from '../browserSongMix';
import { BrowserSongPublish, refusalWords, songPieces, transitionRefusal, type PublishHost } from '../browserSongPublish';

const RATE = 48_000;
const marker = (sceneId: string, label: string, startBeat: number, meter = '4/4') => ({ instanceId: `${sceneId}-${startBeat}`, sceneId, label, startBeat, meter });
const plan = (markers: object[], seconds = 8, bpm = 120) => ({
  project: { projectId: 'p', scenes: { a: { name: 'Verse' }, b: { name: 'Drop' } } }, bpm, frames: seconds * RATE, lowered: { markers },
}) as unknown as SongPlan;

describe('the sections as the player’s scenes', () => {
  it('begin where they are heard, the pickup with the first and the tail with the last', () => {
    const pieces = songPieces(plan([marker('a', 'Verse 1', 1), marker('b', 'Drop 1', 9, '3/4'), marker('a', 'Bridge', 15)]), 500_000);
    expect(pieces).toEqual([
      { name: 'Verse', start: 0, end: 9 * RATE / 2, bar: 2 * RATE },
      { name: 'Drop', start: 9 * RATE / 2, end: 15 * RATE / 2, bar: 1.5 * RATE },
      { name: 'Bridge', start: 15 * RATE / 2, end: 500_000, bar: 2 * RATE },
    ]);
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

  it('a song the site no longer has leaves the list as one that was taken down does', async () => {
    const kept = { id: 'abcdefghij012345', title: 'x', link: 'https://songs.test/s/abcdefghij012345', publishedAt: '2026-01-01T00:00:00Z', listed: false };
    localStorage.setItem('sas-published-songs:p', JSON.stringify([kept, { id: 'broken' }]));
    const page = publish({ request: async () => ({ ok: false, status: 404, json: async () => ({}) }) as Response });
    expect(await page.context()).toMatchObject({ ok: true, data: { songs: [kept], seconds: 8 } });
    expect(await page.takeDown(kept.id)).toEqual({ ok: true, data: true });
    expect(await page.context()).toMatchObject({ data: { songs: [] } });
  });

  it.each([
    [429, /tomorrow/], [502, /does not count/], [503, /does not count/], [422, /another kind/], [401, /Sign in/],
  ])('no transition: %i', (status, words) => expect(transitionRefusal(status)).toMatch(words));

  it.each<[string, SongPlan, RegExp | undefined]>([
    ['two sections of a bar or more', plan([marker('a', 'A', 0), marker('b', 'B', 8)]), undefined],
    ['another time signature', plan([marker('a', 'A', 0), marker('b', 'B', 8, '3/4')]), /time signature/],
    ['a tempo between two numbers', plan([marker('a', 'A', 0), marker('b', 'B', 8)], 8, 120.5), /whole tempo/],
    ['less than a bar', plan([marker('a', 'A', 0), marker('b', 'B', 2)]), /shorter than a bar/],
  ])('a place for a transition: %s', async (_, song, blocked) => {
    const page = new BrowserSongPublish({
      read: async () => ({ ok: true, data: { project: song.project, catalog: { scenes: [], tracks: [] }, bpm: song.bpm, name: 'Song' } }),
      signedIn: async () => true, request: jest.fn<PublishHost['request']>(), origin: () => '',
    }, undefined, () => song);
    const reply = await page.joins();
    if (!reply.ok) throw Error(reply.error);
    expect(reply.data).toHaveLength(1);
    if (blocked) expect(reply.data[0].blocked).toMatch(blocked);
    else expect(reply.data[0]).toMatchObject({ blocked: undefined, bars: [1, 2, 4], made: [], chosen: null });
  });

  it('a song that could not be taken down stays in the list', async () => {
    const kept = { id: 'abcdefghij012345', title: 'x', link: 'https://songs.test/s/abcdefghij012345', publishedAt: '2026-01-01T00:00:00Z', listed: false };
    localStorage.setItem('sas-published-songs:p', JSON.stringify([kept]));
    const page = publish({ request: async () => { throw new TypeError('Failed to fetch'); } });
    expect(await page.takeDown(kept.id)).toMatchObject({ ok: false });
    expect(await page.context()).toMatchObject({ data: { songs: [kept] } });
  });
});
