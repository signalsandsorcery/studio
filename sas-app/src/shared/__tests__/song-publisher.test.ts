/** @jest-environment node */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { plainError } from '../plain-error';
import { refusalReason, refusalWords, SongPublisher } from '../sasplay/song-publisher';
import { MOST_SONG_BYTES, MOST_SONG_SECONDS } from '../types/song-publish.types';

const ID = 'abcdefghij012345';
const publish = async (answer: object): Promise<string> => {
  const publisher = new SongPublisher({
    song: async () => ({ ok: true, data: { projectId: 'p', name: 'Song', glyphs: async () => [], length: async () => ({ seconds: 1, transitions: 0 }), make: async () => ({ bytes: new Uint8Array(3), seconds: 1, changed: false }) } }),
    signedIn: async () => true, online: () => true, origin: () => 'https://service.test',
    request: async () => Response.json({ id: ID, ...answer }, { status: 201 }),
    list: { read: async () => null, write: async () => undefined, putAside: async () => undefined },
  });
  const reply = await publisher.publish({ title: 'Song', listed: false }, () => undefined, new AbortController().signal);
  if (!reply.ok) throw Error(reply.error);
  return reply.data.song.link;
};

describe('the link of a published song', () => {
  it('is the page that the service tells', async () => {
    expect(await publish({ pageUrl: `https://music.test/s/${ID}` })).toBe(`https://music.test/s/${ID}`);
  });

  it.each([
    ['nothing is told', {}],
    ['not secure', { pageUrl: `http://music.test/s/${ID}` }],
    ['another song', { pageUrl: 'https://music.test/s/zzzzzzzzzz012345' }],
    ['more behind it', { pageUrl: `https://music.test/s/${ID}/edit` }],
    ['another folder', { pageUrl: `https://music.test/x/s/${ID}` }],
    ['a script', { pageUrl: `javascript:/s/${ID}` }],
    ['no address', { pageUrl: 'music' }],
    ['no text', { pageUrl: 7 }],
  ])('is on the service itself when the page cannot be used: %s', async (_, answer) => {
    expect(await publish(answer)).toBe(`https://service.test/s/${ID}`);
  });
});

describe('the list of published songs', () => {
  const older = ['olderolderolder1', 'olderolderolder2'].map((id) => ({ id, title: id, link: `https://music.test/s/${id}`, publishedAt: '2026-01-01T00:00:00.000Z', listed: true }));
  let text: string | null, aside: string[], reads: () => void, site: { title: string; visibility: string } | null, status: number, gone: boolean;
  const make = (): SongPublisher => new SongPublisher({
    song: async () => ({ ok: true, data: { projectId: 'p', name: 'Project', glyphs: async () => [], length: async () => ({ seconds: 1, transitions: 0 }), make: async () => ({ bytes: new Uint8Array(3), seconds: 1, changed: false }) } }),
    signedIn: async () => true, online: () => true, origin: () => 'https://music.test',
    request: async (_, init) => {
      const headers = new Headers(init.headers);
      if (init.method === 'PATCH') { Object.assign(site!, JSON.parse(init.body as string)); return Response.json({}); }
      if (init.method === 'DELETE') return new Response(null, { status: gone ? 404 : 204 });
      if (status === 201) site = { title: headers.get('X-Song-Title') ?? '', visibility: headers.get('X-Song-Visibility') ?? '' };
      return Response.json({ id: ID }, { status });
    },
    list: {
      read: async () => { reads(); await Promise.resolve(); return text; },
      write: async (_, now) => { await Promise.resolve(); text = now; },
      putAside: async () => { aside.push(text!); },
    },
  });
  const send = (publisher: SongPublisher, request: { title?: string; listed?: boolean } = {}) => publisher.publish(request, () => undefined, new AbortController().signal);
  const ids = (): string[] => (JSON.parse(text!) as { id: string }[]).map(({ id }) => id);

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    [text, aside, reads, site, status, gone] = [JSON.stringify(older), [], () => undefined, null, 201, false];
  });

  it('that cannot be read is not written: the link is shown, and it is said', async () => {
    reads = () => { throw Error('held'); };
    const publisher = make();
    expect(await send(publisher)).toMatchObject({ ok: true, data: { song: { link: `https://music.test/s/${ID}` } }, userMessage: 'It could not be added to the list of your published songs here. Keep its link.' });
    expect(await publisher.takeDown(older[0].id)).toMatchObject({ ok: true, userMessage: expect.stringMatching(/^The song is taken down\. /) });
    expect(await publisher.context()).toMatchObject({ ok: true, data: { songs: [], songsUnread: true } });
    expect(text).toBe(JSON.stringify(older));
    reads = () => undefined;
    expect(await send(publisher)).not.toHaveProperty('userMessage');
    expect(ids()).toEqual([ID, ...older.map(({ id }) => id)]);
  });

  it('that is damaged is put aside, not overwritten', async () => {
    const damaged = text = JSON.stringify(older).slice(0, -20);
    expect(await make().context()).toMatchObject({ data: { songs: [], songsUnread: true } });
    expect(await send(make())).toMatchObject({ ok: true });
    expect([aside, ids()]).toEqual([[damaged], [ID]]);
  });

  it('tells a song that is gone already from an id that the site does not know', async () => {
    gone = true;
    reads = () => { throw Error('held'); };
    const publisher = make();
    expect(await publisher.takeDown('mistypedmistype1')).toMatchObject({ ok: false, error: 'The music site has no song of yours with this id.', errorCode: 'song_not_found' });
    reads = () => undefined;
    expect(await publisher.takeDown(older[0].id)).toMatchObject({ ok: true });
    expect(ids()).toEqual([older[1].id]);
  });

  it('loses nothing when two songs change it at once', async () => {
    const publisher = make();
    await Promise.all(older.map(({ id }) => publisher.takeDown(id)));
    expect(ids()).toEqual([]);
  });

  it('a song that the site has already keeps what was not named, and it is told who can hear it', async () => {
    const publisher = make();
    await send(publisher, { title: 'Night Drive', listed: true });
    status = 200;
    expect(await send(publisher)).toMatchObject({ data: { again: true, song: { title: 'Night Drive', listed: true } } });
    expect(site).toEqual({ title: 'Night Drive', visibility: 'public' });
    expect(await send(publisher, { listed: false })).toMatchObject({ data: { song: { title: 'Night Drive', listed: false } } });
    expect(site).toEqual({ title: 'Night Drive', visibility: 'unlisted' });
    text = null; // another computer
    expect(await send(publisher)).toMatchObject({ data: { song: { title: 'Project', listed: null } } });
    expect(site).toEqual({ title: 'Night Drive', visibility: 'unlisted' });
  });

  it('a new song is for people with the link when nothing is said', async () => {
    expect(await send(make())).toMatchObject({ data: { again: false, song: { title: 'Project', listed: false } } });
    expect(site).toEqual({ title: 'Project', visibility: 'unlisted' });
  });
});

describe('how a published song is', () => {
  const ask = (request: (init: RequestInit) => Promise<Response>) => new SongPublisher({
    song: async () => ({ ok: false, error: 'not needed' }), signedIn: async () => true, online: () => true, origin: () => 'https://music.test',
    request: (_, init) => request(init), list: { read: async () => null, write: async () => undefined, putAside: async () => undefined },
  }, 20).state(ID);

  it.each([
    ['does not answer in its time', (init: RequestInit) => new Promise<Response>((_, refuse) => { init.signal?.addEventListener('abort', () => refuse(init.signal?.reason)); })],
    ['cannot be reached', async () => { throw Error('no line'); }],
    ['is too busy', async () => Response.json({}, { status: 500 })],
  ])('is not known when the site %s, and nothing is said about publishing', async (_, request) => {
    expect(await ask(request)).toMatchObject({ ok: false, error: 'The music site could not be asked about this song just now.' });
  });

  it('is given up after its time also when the host itself waits for something else, and so is Take down, which does not say that the song is still there', async () => {
    const publisher = new SongPublisher({
      song: async () => ({ ok: true, data: { projectId: 'p', name: 'Song' } as never }), signedIn: async () => true, online: () => true, origin: () => 'https://music.test',
      request: () => new Promise(() => undefined), list: { read: async () => null, write: async () => undefined, putAside: async () => undefined },
    }, 20);
    expect(await publisher.state(ID)).toMatchObject({ ok: false, errorCode: 'CONNECTION' });
    expect(await publisher.takeDown(ID)).toMatchObject({ ok: false, errorCode: 'CONNECTION', error: expect.stringContaining('it is not known whether the song was taken down') });
  });

  it('is gone only when the site says so', async () => {
    expect(await ask(async () => Response.json({}, { status: 404 }))).toMatchObject({ ok: true, data: { state: 'gone' } });
    expect(await ask(async () => Response.json({}, { status: 401 }))).toMatchObject({ ok: false, errorCode: 'SIGNED_OUT' });
  });
});

describe('the Glyphs of a published song', () => {
  const GLYPHS = [{ id: 's1', name: 'Dawn', camelotKey: '8A' }, { id: 's2', name: 'Dusk', camelotKey: '9B' }];
  const answered = (body: object): Response => Response.json({ id: ID, scenes: [{ id: 's1', name: 'Dawn', ...body }] });
  let sent: { path: string; method?: string; body: unknown }[], answer: () => Response | Promise<Response>, made: () => readonly unknown[], own: string | null;
  const publisher = (answerMs?: number): SongPublisher => new SongPublisher({
    song: async () => ({ ok: true, data: { projectId: 'p', name: 'Song', glyphs: async () => made(), length: async () => ({ seconds: 1, transitions: 0 }), make: async () => { throw Error('no song is made for its Glyphs'); } } }),
    signedIn: async () => true, online: () => true, origin: () => 'https://music.test',
    request: async (path, init) => { sent.push({ path, method: init.method, body: JSON.parse(init.body as string) }); return answer(); },
    list: { read: async () => own, write: async () => { throw Error('the list stays as it is'); }, putAside: async () => undefined },
  }, answerMs);

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    [sent, answer, made, own] = [[], () => answered({ glyph: {} }), () => GLYPHS, JSON.stringify([{ id: ID, title: 'Song', link: `https://music.test/s/${ID}`, publishedAt: '2026-01-01T00:00:00.000Z', listed: true }])];
  });

  it('are the ones that its scenes have now; nothing else of the song is sent', async () => {
    expect(await publisher().updateGlyphs(ID)).toEqual({ ok: true, data: { scenes: 2 } });
    expect(sent).toEqual([{ path: `/v1/songs/${ID}`, method: 'PATCH', body: { sceneGlyphs: GLYPHS } }]);
  });

  it('can be given back to the site, also for a song of another project', async () => {
    own = null;
    answer = () => answered({});
    expect(await publisher().updateGlyphs(ID, true)).toEqual({ ok: true, data: { scenes: 0 } });
    expect(sent.map(({ body }) => body)).toEqual([{ sceneGlyphs: null }]);
  });

  it('are not put on a song of another project, and none are sent when they could not be made', async () => {
    expect(await publisher().updateGlyphs('zzzzzzzzzz012345')).toMatchObject({ ok: false, errorCode: 'song_not_found' });
    for (const broken of [() => [], () => { throw Error('no scenes'); }]) {
      made = broken;
      expect(await publisher().updateGlyphs(ID)).toMatchObject({ ok: false, errorCode: 'NO_GLYPHS' });
    }
    expect(sent).toEqual([]);
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    ['a site that knows no Glyphs and changes nothing', () => answered({}), 'NOT_TAKEN'],
    ['a refusal', () => Response.json({}, { status: 422 }), 'NOT_TAKEN'],
    ['the song of another account', () => Response.json({}, { status: 403 }), 'song_not_found'],
    ['a song that is gone', () => Response.json({}, { status: 404 }), 'song_not_found'],
    ['a sign-in that is over', () => Response.json({}, { status: 401 }), 'SIGNED_OUT'],
    ['a broken line', () => { throw Error('offline'); }, 'CONNECTION'],
    ['no answer', () => new Promise<Response>(() => undefined), 'CONNECTION'],
  ])('are not said to be updated after %s', async (_, given, errorCode) => {
    answer = given;
    expect(await publisher(50).updateGlyphs(ID)).toMatchObject({ ok: false, errorCode });
  });
});

describe('size and duration limits', () => {
  const publisherFor = (plannedSeconds: number, make: () => Promise<{ bytes: Uint8Array<ArrayBuffer>; seconds: number; changed: boolean }>) => {
    const request = jest.fn(async () => Response.json({ id: ID }, { status: 201 }));
    const publisher = new SongPublisher({
      song: async () => ({ ok: true, data: { projectId: 'p', name: 'Song', glyphs: async () => [], length: async () => ({ seconds: plannedSeconds, transitions: 0 }), make } }),
      signedIn: async () => true, online: () => true, origin: () => 'https://service.test', request,
      list: { read: async () => null, write: async () => undefined, putAside: async () => undefined },
    });
    return { publisher, request };
  };

  it('refuses a song longer than 30 minutes before rendering it', async () => {
    const make = jest.fn(async () => ({ bytes: new Uint8Array(3), seconds: MOST_SONG_SECONDS + 1, changed: false }));
    const { publisher, request } = publisherFor(MOST_SONG_SECONDS + 1, make);
    const reply = await publisher.publish({ title: 'Long', listed: false }, () => undefined, new AbortController().signal);
    expect(reply).toMatchObject({ ok: false, errorCode: 'TOO_LONG', error: expect.stringContaining('30 minutes') });
    expect(make).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('a title that the music site never takes is said before the song is mixed', async () => {
    const make = jest.fn(async () => ({ bytes: new Uint8Array(3), seconds: 60, changed: false }));
    const { publisher, request } = publisherFor(60, make);
    const publish = (title: string) => publisher.publish({ title }, () => undefined, new AbortController().signal);
    expect(await publish('I <3 you')).toMatchObject({ ok: false, errorCode: 'invalid_song_metadata', error: expect.stringMatching(/“<” or “>”/) });
    expect(make).not.toHaveBeenCalled();
    expect(await publish('One\u0000\nTwo')).toMatchObject({ ok: true, data: { song: { title: 'One Two' } } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('accepts a song between 16 MB and 64 MB and under 30 minutes', async () => {
    const fakeBytes = { length: 20 * 1024 ** 2 } as Uint8Array<ArrayBuffer>;
    const { publisher, request } = publisherFor(180, async () => ({ bytes: fakeBytes, seconds: 180, changed: false }));
    const reply = await publisher.publish({ title: 'Medium', listed: false }, () => undefined, new AbortController().signal);
    expect(reply).toMatchObject({ ok: true, data: { song: { id: ID } } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('refuses a song larger than 64 MB without sending it', async () => {
    const fakeBytes = { length: MOST_SONG_BYTES + 1 } as Uint8Array<ArrayBuffer>;
    const { publisher, request } = publisherFor(600, async () => ({ bytes: fakeBytes, seconds: 600, changed: false }));
    const reply = await publisher.publish({ title: 'Huge', listed: false }, () => undefined, new AbortController().signal);
    expect(reply).toMatchObject({ ok: false, errorCode: 'TOO_LARGE', error: expect.stringContaining('64 MB') });
    expect(request).not.toHaveBeenCalled();
  });

  // The codes and sentences are what sas-platform's publish_check.py answers.
  it.each([
    ['UNKNOWN_REQUIRED_FEATURE', "UNKNOWN_REQUIRED_FEATURE: this song needs the feature 'future-v9', which this reader doesn't have. Update the player.", /Lab is newer than the music site.*Try again later\.$/],
    ['UNSUPPORTED_FORMAT_VERSION', 'UNSUPPORTED_FORMAT_VERSION: this reader plays .sasplay version 3; this song is version 9. Update the player.', /Lab is newer/],
    ['ARCHIVE_MALFORMED', 'ARCHIVE_MALFORMED: scene-1-to-scene-3: invalid frame count', /The transition from scene 1 to scene 3 has a length .* fewer bars/],
    ['ARCHIVE_MALFORMED', 'ARCHIVE_MALFORMED: silence-to-scene-1: invalid frame count', /The intro of scene 1 has a length/],
    ['ARCHIVE_MALFORMED', 'ARCHIVE_MALFORMED: scene-4-to-silence: invalid frame count', /The outro of scene 4 has a length/],
    ['MEMBER_HASH_MISMATCH', 'MEMBER_HASH_MISMATCH: clip-scene-1 arrived but does not match its sha256', /arrived damaged\. Publish it again\.$/],
    ['SONG_VISUAL_INVALID', "SONG_VISUAL_INVALID: scene 'scene-1': stage.inMs must be a whole number, at least 0", /Its reason: “scene 'scene-1': stage\.inMs must be a whole number, at least 0”\. Please report this\.$/],
    [null, 'bridge-7 has no chunks', /Its reason: “bridge-7 has no chunks”\. Please report this\.$/],
    ['ARCHIVE_TOO_LARGE', 'ARCHIVE_TOO_LARGE: archive exceeds the experimental local bound', /64 MB/],
    [null, 'the song is 70000000 bytes, more than 67108864', /64 MB/],
    [null, 'A published song needs at least three scenes.', /needs at least three scenes\. Add one .*publish again\.$/],
  ])('says why the song was refused: %s %s', (code, message, words) => {
    const text = refusalWords(422, 'song_refused', code, message);
    expect(text).toMatch(/^The music site did not accept the song, so it was not published\. /);
    expect(text).toMatch(words);
    expect(text).not.toMatch(/[A-Z]+_[A-Z]+/);
    expect(plainError(text)).toBe(text);
  });

  it('a song that was damaged on its way may be sent again; one with a fault of its own gets the same answer', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { publisher, request } = publisherFor(60, async () => ({ bytes: new Uint8Array(3), seconds: 60, changed: false }));
    const code = async (name: string): Promise<unknown> => {
      request.mockImplementation(async () => Response.json({ error: 'song_refused', code: name, message: `${name}: a` }, { status: 422 }));
      return (await publisher.publish({ title: 'Song' }, () => undefined, new AbortController().signal) as { errorCode?: string }).errorCode;
    };
    expect(await code('MEMBER_HASH_MISMATCH')).toBe('DAMAGED');
    expect(await code('CHUNK_TABLE_INVALID')).toBe('song_refused');
  });

  it('says no reason when there is none, and keeps a long or odd one short and on one line', () => {
    for (const [code, message] of [[undefined, undefined], [7, {}], ['a\nb', ' '], ['FLAC_DECODE_MISMATCH', '']]) expect(refusalWords(422, 'song_refused', code, message)).toMatch(/not published\. Please report this\.$/);
    expect(refusalWords(422, 'something_else', 'X_CODE', 'words')).not.toContain('words');
    const long = refusalReason('ARCHIVE_MALFORMED', `a\n\u0000b ${'x'.repeat(900)}`)!;
    expect(long).toMatch(/^Its reason: “a b x+…”\.$/);
    expect(long.length).toBeLessThan(260);
  });

  it('tells it where the song is sent, and for a song that the site refused only later', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { publisher, request } = publisherFor(60, async () => ({ bytes: new Uint8Array(3), seconds: 60, changed: false }));
    const refused = { error: 'song_refused', code: 'ARCHIVE_MALFORMED', message: 'ARCHIVE_MALFORMED: scene-1-to-scene-2: invalid frame count' };
    request.mockImplementation(async () => Response.json(refused, { status: 422 }));
    expect(await publisher.publish({ title: 'Song' }, () => undefined, new AbortController().signal)).toMatchObject({ ok: false, errorCode: 'song_refused', error: expect.stringContaining('from scene 1 to scene 2') });
    expect(await publisher.state(ID)).toMatchObject({ ok: true, data: { state: 'refused', why: expect.stringContaining('from scene 1 to scene 2') } });
    request.mockImplementation(async () => Response.json({}, { status: 422 }));
    expect((await publisher.state(ID) as { data: object }).data).not.toHaveProperty('why');
  });

  it('explains server size and length refusals in plain words', () => {
    expect(refusalWords(422, 'song_too_long')).toContain('30 minutes');
    expect(refusalWords(413, 'song_too_large')).toContain('64 MB');
  });
});

it('without a connection nothing is mixed: the musician hears it at once', async () => {
  let online = false;
  const [make, request] = [jest.fn(async () => { online = false; return { bytes: new Uint8Array(8), seconds: 60, changed: false }; }), jest.fn()];
  const publisher = new SongPublisher({
    song: async () => ({ ok: true, data: { projectId: 'p', name: 'Song', length: async () => ({ seconds: 60, transitions: 0 }), make, glyphs: async () => [] } }),
    signedIn: async () => true, online: () => online, origin: () => 'https://music.test', request: request as never,
    list: { read: async () => null, write: async () => undefined, putAside: async () => undefined },
  });
  const publish = () => publisher.publish({}, () => undefined, new AbortController().signal);
  expect(await publish()).toMatchObject({ ok: false, errorCode: 'OFFLINE' });
  expect(make).not.toHaveBeenCalled();
  online = true; // and lost while it was mixed
  expect(await publish()).toMatchObject({ ok: false, errorCode: 'OFFLINE' });
  expect(make).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
});
