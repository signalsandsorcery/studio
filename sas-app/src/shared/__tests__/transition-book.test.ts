/**
 * The transitions between the scenes, by command, with a stand-in for the account's service: from the list of ways to the
 * song file.
 * @jest-environment node
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { runTransitionCall } from '../../main/tools/lib/song-transition-calls';
import { proposeTransitions, scenePairs, type TransitionScene } from '../sasplay/scene-pairs';
import { stereoWav } from '../sasplay/song-bridge';
import { writePlayerSong } from '../sasplay/player-song';
import { TransitionBook, transitionRefusal, type TransitionSong } from '../sasplay/transition-book';
import type { TransitionPair } from '../types/song-transitions.types';

const RATE = 48_000;
const BAR = 2 * RATE;
const scene = (id: string, name: string, layers: number, drums: boolean, content = id): TransitionScene => ({ id, name, layers, drums, key: 'A minor', chords: ['A:min', 'F:maj'], content });
const VERSE = scene('v', 'Verse', 3, false);
const DROP = scene('d', 'Drop', 5, true);
const BREAK = scene('b', 'Break', 2, false);
const OUTRO = scene('o', 'Outro', 1, false);
const sections = (order: string[], bars = 2) => order.map((sceneId, i) => ({ sceneId, start: i * bars * BAR, end: (i + 1) * bars * BAR, bar: BAR, meter: '4/4' }));

const tone = (frames: number): [Int16Array, Int16Array] => {
  const side = Int16Array.from({ length: frames }, (_, i) => Math.round(6000 * Math.sin(i / 8)));
  return [side, side.slice()];
};

/** The service: a tone of another height for each request, with a bar of each side around it. */
function service(answers: (number | undefined)[] = []) {
  const asked: { type: string; bars: { gap: number }; gapFrames: [number, number]; chords: string[] }[] = [];
  let used = 0;
  const request = jest.fn(async (path: string, { body }: RequestInit) => {
    expect(path).toBe('/v1/lyria/transitions');
    const refusal = answers.shift();
    if (refusal) return { ok: false, status: refusal, json: async () => ({}) } as Response;
    const words = Buffer.from(body as Uint8Array).toString('latin1');
    const wish = JSON.parse(words.slice(words.lastIndexOf('\r\n\r\n', words.lastIndexOf('\r\n--')) + 4, words.lastIndexOf('\r\n--'))) as (typeof asked)[number];
    asked.push(wish);
    used += 1;
    const [first, last] = [wish.gapFrames[0] - BAR, wish.gapFrames[1] + BAR];
    const side = Int16Array.from({ length: last - first }, (_, i) => Math.round(5000 * Math.sin((i * used) / 40)));
    return { ok: true, status: 200, json: async () => ({
      audio_content: Buffer.from(stereoWav([side, side])).toString('base64'), clip_frames: [first, last], model: 'stand-in', prompt_used: wish.type,
      result_sha256: 'a'.repeat(64), audio_usage_info: { daily_transitions_used: used, daily_transition_limit: 30 },
    }) } as unknown as Response;
  });
  return { asked, request };
}

/** What the computer keeps: it is still there for the next book. */
function disk() {
  const [files, lists] = [new Map<string, Uint8Array<ArrayBuffer>>(), new Map<string, string>()];
  return { files, lists, store: {
    index: async (project: string) => lists.get(project) ?? null,
    keepIndex: async (project: string, text: string) => { lists.set(project, text); },
    write: async (name: string, bytes: Uint8Array<ArrayBuffer>) => { files.set(name, bytes); return 'here'; },
    read: async (name: string) => { const bytes = files.get(name); if (!bytes) throw Error('gone'); return bytes; },
    remove: async (name: string) => { files.delete(name); },
  } };
}

let song: Omit<TransitionSong, 'sound'>;
let sound: jest.Mock<TransitionSong['sound']>;
beforeEach(() => {
  song = { projectId: 'p', bpm: 120, sections: sections(['v', 'd', 'b']), scenes: [VERSE, DROP, BREAK, OUTRO] };
  sound = jest.fn<TransitionSong['sound']>(async () => tone(song.sections.length * 2 * BAR + 5000));
});
const book = (kept: ReturnType<typeof disk>, { request }: ReturnType<typeof service>, signedIn = true) => new TransitionBook({
  store: kept.store, request, signedIn: async () => signedIn, song: async () => ({ ok: true, data: { ...song, sound } }),
});
const pairsOf = (changes: unknown): TransitionPair[] => (changes as { pairs: TransitionPair[] }).pairs;

describe('the ways between the scenes', () => {
  it('are every scene to every other one, with how often the song goes there', async () => {
    song.sections = sections(['v', 'd', 'v', 'd', 'b']);
    const list = await book(disk(), service()).list();
    if (!list.ok) throw Error(list.error);
    expect(list.data.pairs.map(({ from, to, inSong }) => `${from}>${to} ${inSong}`)).toEqual(['Verse>Drop 2', 'Verse>Break 0', 'Drop>Verse 1', 'Drop>Break 1', 'Break>Verse 0', 'Break>Drop 0']);
    expect(list.data).toMatchObject({ notInSong: ['Outro'], left: null, signedIn: true });
  });

  it('are made at the place in the song, or from the end of the last to the start of the first', () => {
    const pairs = scenePairs(sections(['v', 'd', 'v', 'b']), song.scenes, 120);
    const place = (id: string) => pairs.find((pair) => pair.id === id)!.place;
    expect(place('v>d')).toMatchObject({ start: 0, at: 2 * BAR, next: 2 * BAR, end: 4 * BAR });
    expect(place('b>d')).toMatchObject({ start: 6 * BAR, at: 8 * BAR, next: 2 * BAR, end: 4 * BAR });
  });

  it.each<[string, TransitionScene, TransitionScene, string[]]>([
    ['into a fuller scene with drums', VERSE, DROP, ['riser', 'drum-fill', 'filter-sweep']],
    ['out of the drums', DROP, BREAK, ['breakdown', 'filter-sweep']],
    ['between two that are alike, with drums', DROP, { ...DROP, id: 'x' }, ['drum-fill', 'filter-sweep']],
    ['between two that are alike, without', VERSE, { ...VERSE, id: 'x' }, ['filter-sweep', 'riser']],
    ['into an emptier one, without drums', VERSE, OUTRO, ['filter-sweep']],
  ])('are proposed by what the two scenes are: %s', (_, from, to, kinds) => {
    const proposals = proposeTransitions(from, to, [1, 2, 4]);
    expect(proposals.map(({ type }) => type)).toEqual(kinds);
    expect(proposals.every(({ bars, why }) => bars === 2 && why.length > 10)).toBe(true);
    expect(proposeTransitions(from, to, [1]).map(({ type }) => type)).toEqual(kinds.filter((kind) => kind !== 'breakdown'));
  });

  it.each<[string, () => void, RegExp]>([
    ['another time signature', () => { song.sections[1].meter = '3/4'; }, /time signature/],
    ['a tempo between two numbers', () => { song.bpm = 120.5; }, /whole tempo/],
    ['less than a bar', () => { song.sections[1].end = song.sections[1].start + BAR / 2; }, /shorter than a bar/],
  ])('say why none can be made: %s', async (_, change, words) => {
    change();
    const answers = service();
    const calls = book(disk(), answers);
    expect(await runTransitionCall(calls, 'generate_transition_options', { from: 'Verse', to: 'Drop' })).toMatchObject({ success: false, message: expect.stringMatching(words) });
    expect(answers.request).not.toHaveBeenCalled();
  });
});

describe('by command', () => {
  it('all that are missing are made, only when their number is said, and all go into the song file', async () => {
    const [kept, answers] = [disk(), service()];
    const calls = book(kept, answers);
    const run = (name: string, params: Record<string, unknown> = {}) => runTransitionCall(calls, name, params);
    for (const params of [{ missing: true }, { missing: true, count: 5 }]) {
      expect(await run('generate_transition_options', params)).toMatchObject({ success: false, error: 'count_needed', message: expect.stringContaining('6 would be made: Verse to Drop'), changes: { wouldMake: 6 } });
    }
    expect(answers.request).not.toHaveBeenCalled();
    const made = await run('generate_transition_options', { missing: true, count: 6 });
    expect(made).toMatchObject({ success: true, changes: { missing: 0, left: 24 } });
    expect(answers.asked.map(({ type }) => type)).toEqual(['riser', 'filter-sweep', 'breakdown', 'breakdown', 'riser', 'riser']);
    expect(answers.asked[0]).toMatchObject({ bars: { before: 2, gap: 2, after: 2 }, chords: ['Am', 'F'] });
    // The song is mixed once for all six.
    expect(sound).toHaveBeenCalledTimes(1);
    expect(sound.mock.calls[0][0]).toEqual([2 * BAR, 4 * BAR]);

    const { bridges, inSong, changed } = await calls.bridges(song);
    expect([bridges.size, inSong.map(({ from, to }) => from + to), changed]).toEqual([6, ['vd', 'db'], false]);
    expect(await calls.chosen(song)).toEqual({ count: 6, frames: 4 * BAR });
    const { bytes } = await writePlayerSong({
      channels: tone(6 * BAR + 5000), frames: 6 * BAR, bpm: 120, bridges,
      pieces: song.sections.map(({ sceneId, start, end, bar }, i) => ({ name: sceneId, enter: sceneId, leave: sceneId, start, end: i === 2 ? end + 5000 : end, bar })),
    });
    const text = Buffer.from(bytes).toString('latin1');
    for (const { provenance } of bridges.values()) expect(text).toContain(provenance.approvedBridgeSha256);
    expect(await run('generate_transition_options', { missing: true, count: 6 })).toMatchObject({ success: true, changes: { made: [] } });
    expect(answers.request).toHaveBeenCalledTimes(6);
  }, 60_000);

  it('one is made, chosen, left out, taken again and deleted, and the next start of the app knows it', async () => {
    const [kept, answers] = [disk(), service()];
    const first = book(kept, answers);
    const heard = jest.fn();
    first.onChanged(heard);
    await runTransitionCall(first, 'generate_transition_options', { from: 'verse', to: 'drop', type: 'drum-fill', bars: 1 });
    await runTransitionCall(first, 'generate_transition_options', { pair: 'v>d', type: 'riser' });
    expect(answers.asked.map(({ type, bars }) => [type, bars.gap])).toEqual([['drum-fill', 1], ['riser', 2]]);

    const again = book(kept, answers);
    const listed = await runTransitionCall(again, 'list_transition_pairs', {});
    const [pair] = pairsOf(listed.changes);
    expect(pair.made.map(({ type, bars }) => [type, bars])).toEqual([['drum-fill', 1], ['riser', 2]]);
    expect(pair.chosen).toBe(pair.made[1].id);
    const listen = await again.sound(pair.made[0].id);
    if (!listen.ok) throw Error(listen.error);
    expect(listen.data.length).toBe(44 + 5 * BAR * 4);

    const select = (option: string) => runTransitionCall(again, 'select_transition', { from: 'Verse', to: 'Drop', option });
    expect(await select('none')).toMatchObject({ success: true, changes: { chosen: null } });
    expect((await again.bridges(song)).bridges.size).toBe(0);
    expect(await select(pair.made[0].id)).toMatchObject({ success: true, changes: { chosen: pair.made[0].id } });
    expect((await book(kept, answers).bridges(song)).bridges.get('v>d')?.channels[0].length).toBe(BAR);
    expect(await select('other')).toMatchObject({ success: false, error: 'NO_OPTION' });

    const removed = await runTransitionCall(again, 'remove_transition_option', { option: pair.made[0].id });
    expect(pairsOf(removed.changes)[0]).toMatchObject({ chosen: null, made: [{ id: pair.made[1].id }] });
    expect(kept.files.size).toBe(2);
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('the third one fails: the first two stay, and the answer says so', async () => {
    const calls = book(disk(), service([undefined, undefined, 429]));
    const reply = await runTransitionCall(calls, 'generate_transition_options', { missing: true, count: 6 });
    expect(reply).toMatchObject({ success: false, error: 'DAILY_LIMIT', message: expect.stringMatching(/^2 of 6 were made\. .*tomorrow/) });
    expect((await calls.chosen(song)).count).toBe(2);
  });

  it('stopped while the service works: nothing is kept, and the next one can be made', async () => {
    const answers = service();
    const calls = book(disk(), answers);
    answers.request.mockImplementationOnce((_, { signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Error('stopped')));
      void calls.stop();
    }));
    expect(await calls.make([{ pair: 'v>d' }])).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect((await calls.chosen(song)).count).toBe(0);
    expect(await calls.make([{ pair: 'v>d' }])).toMatchObject({ ok: true });
  });

  it('without an account, or for a scene that is not there, nothing is asked for', async () => {
    const answers = service();
    expect(await runTransitionCall(book(disk(), answers, false), 'generate_transition_options', { from: 'Verse', to: 'Drop' })).toMatchObject({ success: false, error: 'SIGNED_OUT' });
    expect(await runTransitionCall(book(disk(), answers), 'generate_transition_options', { from: 'Verse', to: 'Outro' })).toMatchObject({ success: false, error: 'scene_not_found' });
    expect(answers.request).not.toHaveBeenCalled();
  });
});

describe('what changes afterwards', () => {
  it('a scene that sounds different now: it is said, and the transition can still be used', async () => {
    const calls = book(disk(), service());
    await calls.make([{ pair: 'v>d' }]);
    song.scenes = [VERSE, { ...DROP, content: 'another bass' }, BREAK, OUTRO];
    const list = await calls.list();
    if (!list.ok) throw Error(list.error);
    expect(list.data.pairs[0]).toMatchObject({ chosen: expect.any(String), made: [{ changed: true }] });
    expect(await calls.bridges(song)).toMatchObject({ changed: true });
  });

  it('at another tempo it is off the beat, so it is not in the song, and it comes back with the tempo', async () => {
    const calls = book(disk(), service());
    await calls.make([{ pair: 'v>d' }]);
    const then = song.sections;
    song.sections = then.map((one) => ({ ...one, bar: one.bar / 2 }));
    expect((await calls.bridges(song)).bridges.size).toBe(0);
    song.sections = then;
    expect((await calls.bridges(song)).bridges.size).toBe(1);
  });

  it('a sound that is gone from the computer stops the song file: it is never left out in silence', async () => {
    const kept = disk();
    const calls = book(kept, service());
    await calls.make([{ pair: 'v>d' }]);
    kept.files.clear();
    await expect(calls.bridges(song)).rejects.toThrow('The transition from Verse to Drop cannot be read any more');
  });
});

it.each([
  [429, /tomorrow/], [502, /does not count/], [503, /does not count/], [422, /another kind/], [401, /Sign in/],
])('no transition: %i', (status, words) => expect(transitionRefusal(status)).toMatch(words));
