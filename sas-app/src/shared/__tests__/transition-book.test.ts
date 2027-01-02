/**
 * The transitions between the scenes, by command, with a stand-in for the account's service: from the list of ways to the
 * song file.
 * @jest-environment node
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { runTransitionCall } from '../../main/tools/lib/song-transition-calls';
import { isSinging, proposeTransitions, scenePairs, singingOf, type TransitionScene } from '../sasplay/scene-pairs';
import { readStereoWav, stereoWav } from '../sasplay/song-bridge';
import { writePlayerSong } from '../sasplay/player-song';
import { bookendChordsForPair, bridgeChordsForPair, TransitionBook, TransitionHeld, transitionRefusal, type TransitionSong } from '../sasplay/transition-book';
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
function service(answers: (number | undefined)[] = [], refusedWith: unknown = {}) {
  const heard: [Int16Array, Int16Array][] = [];
  const asked: { type: string; bars: { gap: number }; gapFrames: [number, number]; chords: string[] }[] = [];
  let used = 0;
  const request = jest.fn(async (path: string, { body }: RequestInit) => {
    expect(path).toBe('/v1/lyria/transitions');
    const refusal = answers.shift();
    if (refusal) return { ok: false, status: refusal, json: async () => refusedWith } as Response;
    const words = Buffer.from(body as Uint8Array).toString('latin1');
    const wish = JSON.parse(words.slice(words.lastIndexOf('\r\n\r\n', words.lastIndexOf('\r\n--')) + 4, words.lastIndexOf('\r\n--'))) as (typeof asked)[number];
    asked.push(wish);
    const wav = Buffer.from(body as Uint8Array);
    heard.push(readStereoWav(new Uint8Array(wav.subarray(wav.indexOf('RIFF'), wav.indexOf('\r\n--', wav.indexOf('RIFF'))))));
    used += 1;
    const totalFrames = readStereoWav(new Uint8Array(wav.subarray(wav.indexOf('RIFF'), wav.indexOf('\r\n--', wav.indexOf('RIFF')))))[0].length;
    const [first, last] = [Math.max(0, wish.gapFrames[0] - BAR), Math.min(totalFrames, wish.gapFrames[1] + BAR)];
    const side = Int16Array.from({ length: last - first }, (_, i) => Math.round(5000 * Math.sin((i * used) / 40)));
    return { ok: true, status: 200, json: async () => ({
      audio_content: Buffer.from(stereoWav([side, side])).toString('base64'), clip_frames: [first, last], model: 'stand-in', prompt_used: wish.type,
      result_sha256: 'a'.repeat(64), audio_usage_info: { daily_transitions_used: used, daily_transition_limit: 30 },
    }) } as unknown as Response;
  });
  return { asked, heard, request };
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

it('a project that comes back to a place it had is read anew: elsewhere it may have got more', async () => {
  const kept = disk();
  const index = jest.fn(kept.store.index);
  const one = book({ ...kept, store: { ...kept.store, index } }, service());
  for (const place of ['E', 'E', 'F', 'E']) {
    song = { ...song, place };
    await one.list();
  }
  expect(index.mock.calls.map(([place]) => place)).toEqual(['E', 'F', 'E']);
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
    ['into a fuller scene with drums', VERSE, DROP, ['inpaint', 'riser', 'drum-fill', 'filter-sweep']],
    ['out of the drums', DROP, BREAK, ['inpaint', 'breakdown', 'filter-sweep']],
    ['between two that are alike, with drums', DROP, { ...DROP, id: 'x' }, ['inpaint', 'drum-fill', 'filter-sweep']],
    ['between two that are alike, without', VERSE, { ...VERSE, id: 'x' }, ['inpaint', 'filter-sweep', 'riser']],
    ['into an emptier one, without drums', VERSE, OUTRO, ['inpaint', 'filter-sweep']],
  ])('are proposed by what the two scenes are: %s', (_, from, to, kinds) => {
    const proposals = proposeTransitions(from, to, [1, 2, 4]);
    expect(proposals.map(({ type }) => type)).toEqual(kinds);
    expect(proposals.every(({ type, bars, why }) => bars === (type === 'inpaint' ? 4 : 2) && why.length > 10)).toBe(true);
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
    // Asked for side by side: in which order they arrive is not fixed. Every pair now defaults to Inpaint + surrounding harmonic bookends.
    expect(answers.asked.map(({ type }) => type)).toEqual(['inpaint', 'inpaint', 'inpaint', 'inpaint', 'inpaint', 'inpaint']);
    for (const wish of answers.asked) {
      expect(wish).toMatchObject({ bars: { before: 2, gap: 4, after: 2 }, chords: [] });
      expect((wish as unknown as { beforeChords: string[]; afterChords: string[] }).beforeChords).toHaveLength(2);
      expect((wish as unknown as { beforeChords: string[]; afterChords: string[] }).afterChords).toHaveLength(2);
    }
    // The song is mixed once for all six.
    expect(sound).toHaveBeenCalledTimes(1);
    expect(sound.mock.calls[0][0]).toEqual([2 * BAR, 4 * BAR]);

    const { bridges, inSong, changed } = await calls.bridges(song);
    expect([bridges.size, inSong.map(({ from, to }) => from + to), changed]).toEqual([6, ['vd', 'db'], false]);
    expect(await calls.chosen(song)).toEqual({ count: 6, frames: 8 * BAR });
    const { bytes } = await writePlayerSong({
      channels: tone(6 * BAR + 5000), frames: 6 * BAR, bpm: 120, bridges,
      pieces: song.sections.map(({ sceneId, start, end, bar }, i) => ({ name: sceneId, enter: sceneId, leave: sceneId, start, end: i === 2 ? end + 5000 : end, bar, meter: { num: 4, den: 4 } })),
    });
    const text = Buffer.from(bytes).toString('latin1');
    for (const { provenance } of [...bridges.values()].flat()) expect(text).toContain(provenance.approvedBridgeSha256);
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
    expect(pair.chosen).toEqual(pair.made.map(({ id }) => id));
    const listen = await again.sound(pair.made[0].id);
    if (!listen.ok) throw Error(listen.error);
    expect(listen.data.length).toBe(44 + 5 * BAR * 4);

    const select = (option: string) => runTransitionCall(again, 'select_transition', { from: 'Verse', to: 'Drop', option });
    expect(await select('none')).toMatchObject({ success: true, changes: { chosen: [] } });
    expect((await again.bridges(song)).bridges.size).toBe(0);
    expect(await select(pair.made[0].id)).toMatchObject({ success: true, changes: { chosen: [pair.made[0].id] } });
    expect((await book(kept, answers).bridges(song)).bridges.get('v>d')?.map(({ channels }) => channels[0].length)).toEqual([BAR]);
    expect(await select('other')).toMatchObject({ success: false, error: 'NO_OPTION' });

    const removed = await runTransitionCall(again, 'remove_transition_option', { option: pair.made[0].id });
    expect(pairsOf(removed.changes)[0]).toMatchObject({ chosen: [], made: [{ id: pair.made[1].id }] });
    expect(kept.files.size).toBe(2);
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('several of one way go into the song file in the order of the list, each can be left out, and one alone is stored as it always was', async () => {
    const kept = disk();
    const calls = book(kept, service());
    for (const type of ['riser', 'drum-fill', 'inpaint']) await runTransitionCall(calls, 'generate_transition_options', { pair: 'v>d', type, bars: type === 'riser' ? 1 : 2 });
    const now = async () => { const list = await book(kept, service()).list(); if (!list.ok) throw Error(list.error); return list.data.pairs[0]; };
    const stored = () => (JSON.parse(kept.lists.get('p')!) as { version: number; pairs: Record<string, { chosen: unknown }> }).pairs['v>d'].chosen;
    const [one, two, three] = (await now()).made.map(({ id }) => id);
    expect((await now()).chosen).toEqual([one, two, three]);
    expect(stored()).toEqual([one, two, three]);

    const select = (option: unknown) => runTransitionCall(calls, 'select_transition', { pair: 'v>d', option });
    expect(await select(` ${three}, ${one},`)).toMatchObject({ success: true, message: expect.stringContaining('These 2 transitions'), changes: { chosen: [three, one] } });
    expect((await now()).chosen).toEqual([one, three]);
    const { bridges, inSong } = await calls.bridges(song);
    expect(bridges.get('v>d')!.map(({ channels }) => channels[0].length)).toEqual([BAR, 2 * BAR]);
    // The song is as long as with the first of them.
    expect(inSong).toEqual([{ from: 'v', to: 'd', frames: BAR, times: 1 }]);
    expect(await calls.chosen(song)).toEqual({ count: 2, frames: BAR });

    for (const option of ['', ' , ', `none,${one}`]) expect(await select(option)).toMatchObject({ success: false, error: 'validation_failed' });
    expect(await select([one, 'other'])).toMatchObject({ success: false, error: 'NO_OPTION' });
    expect(await runTransitionCall(calls, 'remove_transition_option', { option: `${one},${two}` })).toMatchObject({ success: false, error: 'validation_failed' });
    expect((await now()).chosen).toEqual([one, three]);
    expect(await select([two, three])).toMatchObject({ success: true });
    await calls.remove(two);
    expect((await now()).chosen).toEqual([three]);
    expect(stored()).toBe(three);
    await select('none');
    expect(stored()).toBeNull();
  }, 60_000);

  it('one of two that are chosen is made again: the other stays, the new one takes its place, and the old one is still in the list', async () => {
    const calls = book(disk(), service());
    await calls.make([{ pair: 'v>d', type: 'riser', bars: 1 }]);
    await calls.make([{ pair: 'v>d', type: 'drum-fill', bars: 1 }]);
    const now = async () => { const list = await calls.list(); if (!list.ok) throw Error(list.error); return list.data.pairs[0]; };
    const [one, two] = (await now()).made.map(({ id }) => id);
    const reply = await calls.make([{ pair: 'v>d', type: 'riser', bars: 1, instead: one }]);
    const made = reply.ok ? reply.data.made[0].option : '';
    expect(await now()).toMatchObject({ chosen: [two, made], made: [{ id: one }, { id: two }, { id: made }] });
    await calls.remove(two);
    expect((await now()).chosen).toEqual([made]);
  }, 60_000);

  it('a list from before there could be several is read as it was', async () => {
    const kept = disk();
    await runTransitionCall(book(kept, service()), 'generate_transition_options', { pair: 'v>d' });
    const chosen = async () => { const list = await book(kept, service()).list(); return list.ok && list.data.pairs[0].chosen; };
    const list = JSON.parse(kept.lists.get('p')!) as { pairs: Record<string, { chosen: unknown; all: { id: string }[] }> };
    const [{ id }] = list.pairs['v>d'].all;
    for (const [old, now] of [[id, [id]], [null, []], [undefined, []], [[id], [id]]] as const) {
      list.pairs['v>d'].chosen = old;
      kept.lists.set('p', JSON.stringify(list));
      expect(await chosen()).toEqual(now);
    }
  });

  it('two of one way whose scenes have changed are both made again, each in the place of its own', async () => {
    const answers = service();
    const calls = book(disk(), answers);
    await calls.make([{ pair: 'v>d', type: 'riser', bars: 1 }]);
    await calls.make([{ pair: 'v>d', type: 'drum-fill', bars: 2 }]);
    song.scenes = song.scenes.map((scene) => (scene.id === 'v' ? { ...scene, content: `${JSON.stringify(scene.content)} louder` } : scene));
    await calls.make([{ pair: 'v>d', type: 'inpaint', bars: 2 }]);
    let making: string[] = [];
    calls.onProgress((now) => { making = now.making; });
    const { changes } = await runTransitionCall(calls, 'generate_transition_options', { changed: true, count: 2 });
    const [pair] = pairsOf(changes);
    expect(pair.made.map(({ changed }) => Boolean(changed))).toEqual([true, true, false, false, false]);
    expect(pair.made.slice(3).map(({ type, bars }) => [type, bars]).sort()).toEqual([['drum-fill', 2], ['riser', 1]]);
    expect(pair.chosen).toEqual(pair.made.slice(2).map(({ id }) => id));
    expect(making).toEqual([]);
    expect(answers.asked).toHaveLength(5);
  }, 60_000);

  it('those whose scenes have changed are made again in their own kind and length, only when their number is said, and the older ones stay', async () => {
    const answers = service();
    const calls = book(disk(), answers);
    const run = (params: Record<string, unknown>) => runTransitionCall(calls, 'generate_transition_options', params);
    await run({ pair: 'v>d', type: 'riser', bars: 1 });
    await run({ pair: 'd>b' });
    expect(await run({ changed: true, count: 1 })).toMatchObject({ success: true, message: expect.stringContaining('Nothing was made.'), changes: { made: [] } });
    song.scenes = song.scenes.map((scene) => (scene.id === 'v' ? { ...scene, content: `${JSON.stringify(scene.content)} louder` } : scene));
    expect(await run({ changed: true })).toMatchObject({ success: false, error: 'count_needed', message: expect.stringContaining('1 would be made again: Verse to Drop.'), changes: { wouldMake: 1 } });
    expect(await run({ changed: true, count: 1, bars: 4 })).toMatchObject({ success: false, error: 'validation_failed' });
    expect(await run({ changed: true, missing: true, count: 1 })).toMatchObject({ success: false, error: 'validation_failed' });
    expect(answers.asked).toHaveLength(2);
    const [pair] = pairsOf((await run({ changed: true, count: 1 })).changes);
    expect(answers.asked.slice(2).map(({ type, bars }) => [type, bars.gap])).toEqual([['riser', 1]]);
    expect(pair).toMatchObject({ chosen: [pair.made[1].id], made: [{ changed: true }, { type: 'riser', bars: 1 }] });
    expect(await run({ changed: true, count: 1 })).toMatchObject({ success: true, changes: { made: [] } });
  }, 60_000);

  it('the third one fails: those under way with it stay, no further one is asked for, and the answer says so', async () => {
    const answers = service([undefined, undefined, 429]);
    const calls = book(disk(), answers);
    const reply = await runTransitionCall(calls, 'generate_transition_options', { missing: true, count: 6 });
    const { count } = await calls.chosen(song);
    expect(reply).toMatchObject({ success: false, error: 'DAILY_LIMIT', message: expect.stringMatching(new RegExp(`^${count} of 6 were made\\. .*tomorrow`)) });
    expect(answers.request.mock.calls.length).toBe(count + 1);
    expect([2, 3]).toContain(count);
  });

  it('one of several fails: its chosen one stays as it is, and making just that one again changes nothing at the others', async () => {
    const answers = service([undefined, undefined, undefined, undefined, undefined, 502]);
    const calls = book(disk(), answers);
    const all = ['v>d', 'd>b', 'b>v'].map((pair) => ({ pair }));
    const now = async () => {
      const read = await calls.list();
      if (!read.ok) throw Error(read.error);
      return new Map(read.data.pairs.filter(({ id }) => all.some(({ pair }) => pair === id)).map(({ id, made, chosen }) => [id, { made: made.map((one) => one.id), chosen }]));
    };
    expect(await calls.make(all)).toMatchObject({ ok: true });
    const before = await now();
    expect(await calls.make(all)).toMatchObject({ ok: false, error: expect.stringMatching(/^2 of 3 were made\./) });
    const after = await now();
    const failed = all.filter(({ pair }) => after.get(pair)!.made.length === 1);
    expect(failed).toHaveLength(1);
    expect(after.get(failed[0].pair)).toEqual(before.get(failed[0].pair));
    for (const [pair, { made, chosen }] of after) expect([made.slice(0, 1), chosen]).toEqual([before.get(pair)!.made, made]);

    expect(await calls.make(failed)).toMatchObject({ ok: true });
    const last = await now();
    for (const [pair, one] of last) {
      if (pair === failed[0].pair) expect([one.made.length, one.chosen]).toEqual([2, one.made]);
      else expect(one).toEqual(after.get(pair));
    }
  }, 60_000);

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

describe('several at the same time', () => {
  /** A service that answers only when it is told to. */
  function slow() {
    const [answers, open] = [service(), [] as (() => void)[]];
    const request = jest.fn(async (path: string, init: RequestInit) => {
      await new Promise<void>((resolve, reject) => {
        open.push(resolve);
        init.signal?.addEventListener('abort', () => reject(Error('stopped')));
      });
      return answers.request(path, init);
    });
    return { ...answers, request: request as unknown as typeof answers.request, open };
  }
  const until = async (is: () => boolean): Promise<void> => { for (let i = 0; i < 400 && !is(); i += 1) await new Promise((resolve) => { setTimeout(resolve, 5); }); expect(is()).toBe(true); };
  const kept6 = ['v>d', 'v>b', 'd>v', 'd>b', 'b>v', 'b>d'];

  it('one is asked for while another is being made; only the same way is refused, and both are kept', async () => {
    const [kept, answers] = [disk(), slow()];
    const calls = book(kept, answers);
    let making: string[] = [];
    calls.onProgress((now) => { making = now.making; });
    const first = calls.make([{ pair: 'v>d' }]);
    const second = calls.make([{ pair: 'd>b' }]);
    expect(making).toEqual(['v>d', 'd>b']);
    expect(await calls.make([{ pair: 'v>d' }])).toMatchObject({ ok: false, errorCode: 'BUSY' });
    await until(() => answers.open.length === 2);
    expect(await calls.list()).toMatchObject({ data: { making: ['v>d', 'd>b'] } });
    // Both answers come at the same moment.
    answers.open.forEach((answer) => answer());
    expect([(await first).ok, (await second).ok, making]).toEqual([true, true, []]);
    expect((await book(kept, answers).chosen(song)).count).toBe(2);
    expect(await calls.list()).toMatchObject({ data: { left: 28, making: [] } });
  }, 30_000);

  it('two lists that are written at the same moment do not lose one another', async () => {
    const kept = disk();
    const { keepIndex } = kept.store;
    kept.store.keepIndex = async (project, text) => { await new Promise((resolve) => { setTimeout(resolve, 10); }); await keepIndex(project, text); };
    const calls = book(kept, service());
    await Promise.all(kept6.map((pair) => calls.make([{ pair }])));
    await Promise.all(kept6.slice(0, 3).map((pair) => calls.choose(pair, [])));
    const list = await book(kept, service()).list();
    expect(list.ok && list.data.pairs.map(({ made, chosen }) => [made.length, chosen.length > 0])).toEqual([...Array(3).fill([1, false]), ...Array(3).fill([1, true])]);
  }, 30_000);

  it('of six, four are asked for together, and the next one when one has ended', async () => {
    const answers = slow();
    const calls = book(disk(), answers);
    const messages = new Map<string, string>();
    calls.onProgress(({ pair, message }) => { messages.set(pair, message); });
    const all = calls.make(kept6.map((pair) => ({ pair })));
    await until(() => answers.open.length === 4);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(answers.open).toHaveLength(4);
    expect([...messages.values()].filter((message) => message === 'Waiting for its turn')).toHaveLength(2);
    answers.open[0]();
    await until(() => answers.open.length === 5);
    answers.open[1]();
    await until(() => answers.open.length === 6);
    answers.open.forEach((answer) => answer());
    const reply = await all;
    expect(reply.ok && reply.data.made.map(({ pair }) => pair)).toEqual(kept6);
    expect(sound).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('share one mix while the song is the same, and never mix two at once', async () => {
    let [now, most] = [0, 0];
    sound.mockImplementation(async () => {
      now += 1;
      most = Math.max(most, now);
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      now -= 1;
      return tone(song.sections.length * 2 * BAR + 5000);
    });
    song = { ...song, state: 'one' };
    const calls = book(disk(), service());
    await Promise.all([calls.make([{ pair: 'v>d' }]), calls.make([{ pair: 'd>b' }])]);
    expect(sound).toHaveBeenCalledTimes(1);
    const before = calls.make([{ pair: 'v>d' }]);
    await until(() => now === 1);
    song = { ...song, state: 'two' };
    await Promise.all([before, calls.make([{ pair: 'd>b' }])]);
    expect([sound.mock.calls.length, most]).toEqual([3, 1]);
  }, 30_000);

  it('one is stopped by itself: the others of the same call are made, and stopping all leaves nothing', async () => {
    const answers = slow();
    const calls = book(disk(), answers);
    const both = calls.make([{ pair: 'v>d' }, { pair: 'd>b' }]);
    await until(() => answers.open.length === 2);
    await calls.stop('v>d');
    await until(() => answers.open.length === 2);
    answers.open.forEach((answer) => answer());
    const reply = await both;
    expect(reply.ok && reply.data.made.map(({ pair }) => pair)).toEqual(['d>b']);
    const six = calls.make(kept6.map((pair) => ({ pair })));
    await until(() => answers.open.length === 6);
    await calls.stop();
    expect(await six).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect((await calls.chosen(song)).count).toBe(1);
  }, 30_000);

  it('a call that is stopped by its own signal leaves the others, also while they wait for the same mix', async () => {
    let mixed = (): void => undefined;
    sound.mockImplementation(() => new Promise((resolve) => { mixed = () => resolve(tone(song.sections.length * 2 * BAR + 5000)); }));
    song = { ...song, state: 'one' };
    const calls = book(disk(), service());
    const mine = new AbortController();
    const [first, second] = [calls.make([{ pair: 'v>d' }], mine.signal), calls.make([{ pair: 'd>b' }])];
    await until(() => sound.mock.calls.length === 1);
    mine.abort();
    expect(await first).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect(sound.mock.calls[0][2].aborted).toBe(false);
    mixed();
    expect((await second).ok).toBe(true);
  }, 30_000);

  it('the service wants a pause: that is not the end of the day', async () => {
    const calls = book(disk(), service([429], { detail: 'Lyria API rate limit exceeded' }));
    expect(await calls.make([{ pair: 'v>d' }])).toMatchObject({ ok: false, errorCode: 'TOO_FAST', error: expect.stringContaining('does not count against your day. Try again in a minute.') });
  });
});

describe('what changes afterwards', () => {
  it('a scene that sounds different now: it is said, and the transition can still be used', async () => {
    const calls = book(disk(), service());
    await calls.make([{ pair: 'v>d' }]);
    song.scenes = [VERSE, { ...DROP, content: 'another bass' }, BREAK, OUTRO];
    const list = await calls.list();
    if (!list.ok) throw Error(list.error);
    expect(list.data.pairs[0]).toMatchObject({ chosen: [expect.any(String)], made: [{ changed: true }] });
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

  it('a sound that another program holds stops it too, and nobody is told to make another one', async () => {
    const kept = disk();
    const calls = book(kept, service());
    await calls.make([{ pair: 'v>d' }]);
    kept.store.read = async () => { throw new TransitionHeld(); };
    await expect(calls.bridges(song)).rejects.toThrow('The transition from Verse to Drop cannot be read just now: another program may be using it. Try again in a moment.');
  });
});

describe('singing, which the service refuses', () => {
  const [BAND, VOICE] = [100, 1000];
  /** How strong a tone of this height is in it. */
  const strength = (side: Int16Array, hertz: number): number => {
    const [sin, cos] = [Math.sin, Math.cos].map((wave) => side.reduce((sum, value, i) => sum + value * wave((2 * Math.PI * hertz * i) / RATE), 0));
    return (2 * Math.hypot(sin, cos)) / side.length;
  };
  const mixed = (voice: boolean): [Int16Array, Int16Array] => {
    const side = Int16Array.from({ length: song.sections.length * 2 * BAR + 5000 }, (_, i) => Math.round(1500 * Math.sin((2 * Math.PI * BAND * i) / RATE) + (voice ? 9000 * Math.sin((2 * Math.PI * VOICE * i) / RATE) : 0)));
    return [side, side.slice()];
  };
  const sungDrop = (): void => {
    song.scenes = [{ ...VERSE, files: ['Old record'] }, { ...DROP, singing: 'some' }, BREAK, OUTRO];
    sound.mockImplementation(async (_cuts, _say, _signal, unsung) => mixed(!unsung));
  };

  it.each<[string, Parameters<typeof isSinging>[0], boolean]>([
    ['the voice panel, whatever its role', { panelId: '@signalsandsorcery/text2voice-generator', role: 'lead' }, true],
    ['the vocals panel', { panelId: '@signalsandsorcery/synthv-generator' }, true],
    ['a role', { panelId: '@signalsandsorcery/loops', role: 'Vocals' }, true],
    ['split off from a file', { panelId: '@signalsandsorcery/stems', name: 'Chorus (vocals)' }, true],
    ['only a name', { role: 'pads', name: 'Vocal pad' }, false],
    ['nothing said', { name: 'Take 1' }, false],
  ])('is known by %s', (_, track, sings) => expect(isSinging(track)).toBe(sings));

  it('of a scene is some of it, all of it or none, and the other sound files are named', () => {
    const [voice, file, notes] = [{ role: 'vocals', name: 'Ann', file: true }, { name: 'Take 1', file: true }, { name: 'Bass', file: false }];
    expect([[voice, file, notes], [voice], [file, notes], []].map(singingOf)).toEqual([{ singing: 'some', files: ['Take 1'] }, { singing: 'only', files: [] }, { files: ['Take 1'] }, { files: [] }]);
  });

  it('is not in what is sent, and is in what the musician listens to', async () => {
    sungDrop();
    const answers = service();
    const calls = book(disk(), answers);
    const reply = await calls.make([{ pair: 'v>d' }, { pair: 'v>b' }]);
    if (!reply.ok) throw Error(reply.error);
    // Each of the two mixes once, in whatever order the two ways come to them.
    const mixes = sound.mock.calls.map(([, , , unsung, around]) => unsung && [[...unsung], [...around!].sort()]);
    expect(mixes).toHaveLength(2);
    expect(mixes).toEqual(expect.arrayContaining([[['d'], ['d', 'v']], undefined]));
    const [first, second] = answers.heard.map(([side]) => side).sort((a, b) => strength(a.subarray(0, 2 * BAR), VOICE) - strength(b.subarray(0, 2 * BAR), VOICE));
    expect(strength(first.subarray(0, 2 * BAR), BAND)).toBeCloseTo(1500, -1);
    expect(strength(first.subarray(0, 2 * BAR), VOICE)).toBeLessThan(5);
    expect(strength(second.subarray(0, 2 * BAR), VOICE)).toBeCloseTo(9000, -1);
    const listen = await calls.sound(reply.data.made[0].option);
    if (!listen.ok) throw Error(listen.error);
    expect(strength(readStereoWav(listen.data)[0].subarray(0, 2 * BAR), VOICE)).toBeCloseTo(9000, -1);
  });

  it('counts for the level: what comes back is held against the song as it is heard', async () => {
    sungDrop();
    const calls = book(disk(), service());
    await calls.make([{ pair: 'v>d' }]);
    // Louder than the band alone and softer than the song: it stays as it came.
    expect((await calls.bridges(song)).bridges.get('v>d')![0].provenance).not.toHaveProperty('approveGainDb');
  });

  it.each<[string, () => void]>([
    ['its tracks say so', () => { song.scenes = [VERSE, { ...DROP, singing: 'only' }, BREAK]; }],
    ['nothing sounds without it', () => { sungDrop(); sound.mockImplementation(async (_cuts, _say, _signal, unsung) => { const mix = mixed(true); if (unsung) mix.forEach((side) => side.fill(0, 2 * BAR)); return mix; }); }],
  ])('alone in a scene: nothing is sent (%s)', async (_, how) => {
    how();
    const answers = service();
    expect(await book(disk(), answers).make([{ pair: 'v>d' }])).toMatchObject({ ok: false, errorCode: 'ONLY_SINGING', error: expect.stringMatching(/^Drop has nothing but singing here/) });
    expect(answers.request).not.toHaveBeenCalled();
  });

  it('alone in a scene leaves the other ways: all that are missing are made without that one', async () => {
    song.scenes = [VERSE, DROP, { ...BREAK, singing: 'only' }];
    const calls = book(disk(), service());
    const list = await calls.list();
    expect(list.ok && list.data.pairs.map(({ from, to, blocked }) => `${from}>${to}${blocked ? ' no' : ''}`)).toEqual(['Verse>Drop', 'Verse>Break no', 'Drop>Verse', 'Drop>Break no', 'Break>Verse no', 'Break>Drop no']);
    expect(await runTransitionCall(calls, 'generate_transition_options', { missing: true, count: 2 })).toMatchObject({ success: true, changes: { missing: 0 } });
  });

  /** The service's sentence as it is, letter by letter: by it an answer without a code is known. */
  const DECLINED = { detail: 'Lyria declined this prompt (content filter)' };
  const today = (used: number) => ({ audio_usage_info: { daily_transition_limit: 30, daily_transitions_used: used } });
  it.each([
    ['nothing about the day', DECLINED, 'may count', null],
    ['that it counts', { ...DECLINED, error: 'content_filter', counted: true, ...today(2) }, 'counts', 28],
    ['that it does not count', { ...DECLINED, error: 'content_filter', counted: false, ...today(1) }, 'does not count', 29],
    ['only the code', { detail: 'Something else', error: 'content_filter' }, 'may count', null],
  ])('that nobody has named: the refusal says so, with the files it may be in, and about the day what the service says: %s', async (_, refusal, counts, left) => {
    sungDrop();
    const calls = book(disk(), service([undefined, 422], refusal));
    await calls.make([{ pair: 'v>d' }]);
    expect(await calls.list()).toMatchObject({ data: { left: 29 } });
    expect(await calls.make([{ pair: 'v>d' }])).toMatchObject({ ok: false, errorCode: 'CONTENT_REFUSED', error: expect.stringContaining(`does not take singing, so singing in a sound file or a recording is the likely reason. Mute it in the Arranger, then try again: Old record. This try ${counts} as one of your day.`) });
    expect(await calls.list()).toMatchObject({ data: { left } });
  });

  it('that is refused for one way does not stop the ways between other scenes; its own two scenes are not paid for again', async () => {
    song.sections = sections(['v', 'd', 'b', 'o']);
    const answers = service([422], { ...DECLINED, error: 'content_filter', counted: true });
    const calls = book(disk(), answers);
    const all = ['v>d', 'v>b', 'v>o', 'd>v', 'd>b', 'd>o', 'b>v', 'b>d', 'b>o', 'o>v', 'o>d', 'o>b'];
    const reply = await calls.make(all.map((pair) => ({ pair })));
    const { count } = await calls.chosen(song);
    expect(reply).toMatchObject({ ok: false, errorCode: 'CONTENT_REFUSED', error: expect.stringMatching(new RegExp(`^${count} of 12 were made\\. Verse to Drop: `)) });
    const list = await calls.list();
    const made = list.ok ? list.data.pairs.filter((one) => one.made.length).map(({ id }) => id) : [];
    expect(made).toEqual(expect.arrayContaining(['b>o', 'o>b']));
    // Besides those two only what was under way with the refused one.
    expect(made.length).toBeLessThanOrEqual(5);
    expect(answers.request).toHaveBeenCalledTimes(made.length + 1);
  }, 60_000);

  it('a day that is used up says that none is left, whatever was known before', async () => {
    const calls = book(disk(), service([undefined, 429], { detail: { error: 'daily_transition_limit_exceeded', message: '', daily_transitions_used: 30, daily_transition_limit: 30 } }));
    await calls.make([{ pair: 'v>d' }]);
    await calls.make([{ pair: 'v>d' }]);
    expect(await calls.list()).toMatchObject({ data: { left: 0 } });
  });

  it('is not blamed for a request of the wrong form', () => {
    for (const error of ['invalid_transition_request', 'context_mismatch']) expect(transitionRefusal(422, { detail: { error, message: 'content filter' } })).toMatch(/another kind/);
  });
});

it.each([
  [429, /tomorrow/], [502, /does not count/], [503, /does not count/], [422, /another kind/], [401, /Sign in/],
])('no transition: %i', (status, words) => expect(transitionRefusal(status)).toMatch(words));

describe('bridgeChordsForPair', () => {
  it('loops from.chords when both scenes share a key or bars < 2', () => {
    expect(bridgeChordsForPair({ key: 'A minor', chords: ['A:min', 'F:maj'] }, { key: 'a minor', chords: ['C:maj'] }, 4)).toEqual(['Am', 'F', 'Am', 'F']);
    expect(bridgeChordsForPair({ key: 'A minor', chords: ['A:min'] }, { key: 'C major', chords: ['C:maj'] }, 1)).toEqual(['Am']);
  });

  it('splits chords across from and to scenes on cross-key modulations', () => {
    expect(bridgeChordsForPair(
      { key: 'A minor', chords: ['A:min', 'F:maj'] },
      { key: 'C major', chords: ['G:maj', 'C:maj'] },
      4,
    )).toEqual(['Am', 'F', 'G', 'C']);
    expect(bridgeChordsForPair(
      { key: 'A minor', chords: ['A:min', 'D:min'] },
      { key: 'E minor', chords: [] },
      3,
    )).toEqual(['Am', 'Dm', 'Em']);
  });
});

describe('bookendChordsForPair', () => {
  it('extracts the exact tail bars of Scene A and head bars of Scene B around the gap', () => {
    const from16 = {
      key: 'F minor',
      chords: [
        'Fm', 'Fm', 'Fm', 'Fm',
        'Fm', 'Fm', 'Fm', 'Fm',
        'Fm', 'Fm', 'Fm', 'Fm',
        'Fm', 'Fm', 'Gb', 'Gb',
      ],
    };
    const to32 = {
      key: 'Ab major',
      chords: ['Ab:maj', 'Ab:maj', 'Ab:maj', 'Ab:maj', 'Eb:maj', 'Fm'],
    };
    const bar = 96_000;
    expect(
      bookendChordsForPair(from16, to32, { before: 4, after: 4 }, { start: 0, at: 16 * bar, next: 16 * bar, end: 48 * bar, bar }),
    ).toEqual({
      beforeChords: ['Fm', 'Fm', 'Gb', 'Gb'],
      afterChords: ['Ab', 'Ab', 'Ab', 'Ab'],
    });
  });
});

describe('Silence-to-Scene intros and Scene-to-Silence outros', () => {
  it('lists 2N intro and outro ways separately from scene pairs, generates them, and packs generated-entrances-v1 into the .sasplay file', async () => {
    const [kept, answers] = [disk(), service()];
    const calls = book(kept, answers);
    const listed = await calls.list();
    if (!listed.ok) throw Error(listed.error);
    expect(listed.data.pairs).toHaveLength(6);
    expect(listed.data.ends?.map(({ id, edge, proposals }) => [id, edge, proposals[0]?.type, proposals[0]?.bars])).toEqual([
      ['SILENCE>v', 'intro', 'inpaint', 2],
      ['v>SILENCE', 'outro', 'inpaint', 4],
      ['SILENCE>d', 'intro', 'inpaint', 2],
      ['d>SILENCE', 'outro', 'inpaint', 4],
      ['SILENCE>b', 'intro', 'inpaint', 2],
      ['b>SILENCE', 'outro', 'inpaint', 4],
    ]);

    const made = await calls.make([{ pair: 'SILENCE>v' }, { pair: 'b>SILENCE' }]);
    expect(made.ok).toBe(true);
    expect(answers.asked).toHaveLength(2);
    const introWish = answers.asked.find((w) => (w as unknown as { edge?: { from: string } }).edge?.from === 'silence') as unknown as {
      type: string;
      bars: { before: number; gap: number; after: number };
      key: { from: string | null; to: string | null };
      afterChords?: string[];
      beforeChords?: string[];
    };
    const outroWish = answers.asked.find((w) => (w as unknown as { edge?: { to: string } }).edge?.to === 'silence') as unknown as typeof introWish;
    expect(introWish).toMatchObject({ type: 'inpaint', bars: { before: 0, gap: 2, after: 2 }, key: { from: null, to: 'A minor' }, afterChords: ['Am', 'F'] });
    expect(introWish.beforeChords).toBeUndefined();
    expect(outroWish).toMatchObject({ type: 'inpaint', bars: { before: 2, gap: 4, after: 0 }, key: { from: 'A minor', to: null }, beforeChords: ['Am', 'F'] });
    expect(outroWish.afterChords).toBeUndefined();

    const { bridges } = await calls.bridges(song);
    expect([...bridges.keys()].sort()).toEqual(['SILENCE>v', 'b>SILENCE']);

    const { bytes } = await writePlayerSong({
      channels: tone(6 * BAR + 5000),
      frames: 6 * BAR,
      bpm: 120,
      bridges,
      pieces: song.sections.map(({ sceneId, start, end, bar }, i) => ({
        name: sceneId,
        enter: sceneId,
        leave: sceneId,
        start,
        end: i === 2 ? end + 5000 : end,
        bar,
        meter: { num: 4, den: 4 },
      })),
    });
    const text = Buffer.from(bytes).toString('latin1');
    expect(text).toContain('generated-entrances-v1');
    expect(text).toContain('"silence-to-scene-1":{"codec":"flac","frames":192480');
    expect(text).toContain('"scene-3-to-silence":{"codec":"flac","frames":384000');
    for (const { provenance } of [...bridges.values()].flat()) expect(text).toContain(provenance.approvedBridgeSha256);
  }, 60_000);

  it('by command, too: several can be chosen for an intro and for an outro', async () => {
    const calls = book(disk(), service());
    const run = (name: string, params: Record<string, unknown>) => runTransitionCall(calls, name, params);
    const endsOf = (changes: unknown): TransitionPair[] => (changes as { ends: TransitionPair[] }).ends;
    await run('generate_transition_options', { from: 'silence', to: 'Verse', type: 'inpaint', bars: 1 });
    await run('generate_transition_options', { from: 'Silence', to: 'Verse', type: 'inpaint', bars: 2 });
    const made = await run('generate_transition_options', { from: 'Break', to: 'Silence', type: 'inpaint', bars: 2 });
    const intro = endsOf(made.changes).find(({ id }) => id === 'SILENCE>v')!;
    expect(intro.chosen).toEqual(intro.made.map(({ id }) => id));
    expect(intro.chosen).toHaveLength(2);
    expect(await calls.chosen(song)).toMatchObject({ count: 3 });
    const { bridges } = await calls.bridges(song);
    expect([...bridges].map(([way, all]) => [way, all.length])).toEqual([['SILENCE>v', 2], ['b>SILENCE', 1]]);
    const one = await run('select_transition', { pair: 'SILENCE>v', option: intro.made[1].id });
    expect(endsOf(one.changes).find(({ id }) => id === 'SILENCE>v')!.chosen).toEqual([intro.made[1].id]);
    expect(await run('select_transition', { from: 'Silence', to: 'Silence', option: 'none' })).toMatchObject({ success: false, error: 'pair_not_found' });
  }, 60_000);
});
