import type { LoopHarvest, MadeLoop } from '../cut';
import { parseWavHeader } from '../../loop-wav';
import { LoopMaker, loopRefusal, sceneLong, usageOf, type LoopMakerHost } from '../maker';
import type { LoopWish } from '../wish';
import { madeWav, RATE } from './made-sound';

const wish: LoopWish = {
  words: ' warm tape strings ', bars: 4, bpm: 120, meter: '4/4', key: 'A', mode: 'minor', genre: null, around: [], drums: false, voice: false,
  chords: ['Am', 'F', 'C', 'G'].map((symbol, bar) => ({ symbol, startQn: 4 * bar, endQn: 4 * bar + 4 })),
};
const RIFF = Buffer.from('RIFF____WAVE').toString('base64');
const usage = (over: object = {}): object => ({ daily_remaining: 14, monthly_remaining: 90, ...over });
const answer = { audio_content: RIFF, prompt_used: 'A minor', audio_usage_info: usage({ daily_remaining: 13 }) };
const loop = (misses: string[] = []): MadeLoop => ({
  passes: [0, 0, 0, 0], wav: Uint8Array.of(1, 2, 3), misses, unknown: [], measured: { bpm: 120, offBeatMs: 0, chordFit: 1, wrongBars: [], movedSemitones: 0 },
});

function setup(over: { reply?: () => Promise<Response>; harvest?: LoopMakerHost['harvest']; signedIn?: boolean } = {}) {
  const lists = new Map<string, string>();
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const sent: { path: string; init: RequestInit }[] = [];
  const room = { full: false };
  const host: LoopMakerHost = {
    signedIn: async () => over.signedIn ?? true,
    request: async (path, init) => {
      sent.push({ path, init });
      return over.reply ? over.reply() : { ok: true, status: 200, json: async () => answer } as Response;
    },
    harvest: over.harvest ?? (async (): Promise<LoopHarvest> => ({ loops: [loop(), loop()], missed: [loop(['Other chords in bar 3.'])] })),
    store: {
      index: async (project) => lists.get(project) ?? null,
      keepIndex: async (project, text) => { lists.set(project, text); },
      write: async (name, bytes) => { if (room.full) throw Error('no room'); files.set(name, bytes); return 'opfs'; },
      read: async (name) => { const file = files.get(name); if (!file) throw Error('gone'); return file; },
      remove: async (name) => { files.delete(name); },
    },
  };
  return { maker: new LoopMaker(host), sent, files, room, host };
}
const reply = (status: number, body: unknown): (() => Promise<Response>) => async () => ({ ok: status < 400, status, json: async () => body } as Response);

it('one press is one request, and what came is there again for this scene alone', async () => {
  const { maker, sent, host } = setup();
  const made = await maker.make('p', 's', wish);
  expect(made).toMatchObject({ ok: true, data: { words: 'warm tape strings', bars: 4, bpm: 120, prompt: 'A minor' } });
  expect(sent.map(({ path }) => path)).toEqual(['/v1/lyria/generate']);
  expect(JSON.parse(String(sent[0].init.body))).toMatchObject({ generation: 'song', bpm: 120 });
  const [batch] = await new LoopMaker(host).batches('p', 's');
  expect([batch.loops.length, batch.missed[0].misses]).toEqual([2, ['Other chords in bar 3.']]);
  expect(await maker.sound(batch.loops[0])).toEqual(Uint8Array.of(1, 2, 3));
  expect(await maker.batches('p', 'other')).toEqual([]);
  expect(await maker.batches('other', 's')).toEqual([]);
  expect(maker.left).toEqual({ left: 13, songsLeft: null });
});

it('a loop that does not match brings no second request', async () => {
  const { maker, sent } = setup({ harvest: async () => ({ loops: [], missed: [loop(['Its tempo is 118 BPM, not 120.'])] }) });
  expect(await maker.make('p', 's', wish)).toMatchObject({ ok: true, data: { loops: [], missed: [{}] } });
  expect(sent).toHaveLength(1);
});

it('says what a refusal means, and asks nothing when it cannot', async () => {
  const cases: [number, unknown, RegExp][] = [
    [401, {}, /^Sign in/], [422, { detail: 'x' }, /did not take these words/], [429, { detail: { message: 'Daily song limit reached.' } }, /^Daily song limit reached\.$/],
    [429, null, /what one day allows/], [503, null, /does not count/],
  ];
  for (const [status, body, words] of cases) {
    const { maker } = setup({ reply: reply(status, body) });
    expect(await maker.make('p', 's', wish)).toEqual({ ok: false, error: expect.stringMatching(words) });
    expect(loopRefusal(status, body)).toMatch(words);
  }
  const out = setup({ signedIn: false });
  expect(await out.maker.make('p', 's', wish)).toEqual({ ok: false, error: 'Sign in to make loops.' });
  expect((await out.maker.make('p', 's', { ...wish, words: '' })).ok).toBe(false);
  expect(out.sent).toEqual([]);
  expect(await setup({ reply: async () => { throw TypeError('cut'); } }).maker.make('p', 's', wish)).toEqual({ ok: false, error: expect.stringContaining('connection broke') });
  expect(await setup({ reply: reply(200, { ok: 1 }) }).maker.make('p', 's', wish)).toEqual({ ok: false, error: expect.stringContaining('does not know') });
});

it('one at a time, and Stop ends the waiting', async () => {
  const { maker, host } = setup();
  host.request = (_path, init) => new Promise((_resolve, reject) => { init.signal!.addEventListener('abort', () => reject(init.signal!.reason)); });
  const first = maker.make('p', 's', wish);
  expect(maker.underWay).toMatchObject({ sceneId: 's', stage: 'service' });
  expect(await maker.make('p', 's', wish)).toMatchObject({ ok: false, error: expect.stringContaining('being made already') });
  await Promise.resolve();
  maker.stop();
  expect(await first).toEqual({ ok: false, error: 'You stopped waiting. This try may still count for today.' });
  expect(maker.underWay).toBeNull();
});

it('a recording that cannot be cut can still be listened to; an answer that is no sound cannot', async () => {
  const harvest = async (): Promise<LoopHarvest> => { throw Error('Measuring the loops took too long.'); };
  const made = await setup({ harvest }).maker.make('p', 's', wish);
  expect(made).toMatchObject({ ok: true, data: { loops: [], missed: [{ misses: ['This is the whole recording. Measuring the loops took too long.'] }] } });
  const text = reply(200, { ...answer, audio_content: Buffer.from('<html>').toString('base64') });
  expect(await setup({ harvest, reply: text }).maker.make('p', 's', wish)).toEqual({ ok: false, error: 'Measuring the loops took too long.' });
});

it('loops that find no room are kept in the page, for they were paid for', async () => {
  const { maker, room } = setup();
  room.full = true;
  await maker.make('p', 's', wish);
  const [batch] = await maker.batches('p', 's');
  expect(batch.loops[0].place).toBe('page');
  expect(await maker.sound(batch.loops[0])).toEqual(Uint8Array.of(1, 2, 3));
});

it('deleting one request takes its sounds along and leaves the others', async () => {
  const { maker, files } = setup();
  await maker.make('p', 's', wish);
  await maker.make('p', 's', wish);
  const [newest, oldest] = await maker.batches('p', 's');
  await maker.remove('p', newest.id);
  expect((await maker.batches('p', 's')).map(({ id }) => id)).toEqual([oldest.id]);
  expect([...files.keys()].every((name) => name.startsWith(oldest.id))).toBe(true);
  expect(files.size).toBe(3);
});

it('fills a scene to the frame, also at a tempo that does not divide evenly', () => {
  const { dataSize, blockAlign } = parseWavHeader(sceneLong(madeWav({ chords: ['Am'], passes: 1, bpm: 92.5 }), { bpm: 92.5, quartersPerBar: 4 }, 8));
  expect(dataSize / blockAlign).toBe(Math.round((8 * 4 * 60 * RATE) / 92.5));
});

it('counts what is left from the tighter limit, and claims nothing it was not told', () => {
  expect(usageOf(usage({ monthly_remaining: 2, daily_songs_used: 9, daily_song_limit: 10 }))).toEqual({ left: 2, songsLeft: 1 });
  expect(usageOf({})).toBeNull();
});
