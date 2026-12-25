/** @jest-environment node */
import type { PluginHost } from '../../../shared/types/plugin-sdk.types';
import type { MadeLoop } from '../../../shared/audio/loops-from-words/cut';
import { LoopMaker } from '../../../shared/audio/loops-from-words/maker';
import { LOOP_SKILLS, loopActions } from '../loops-actions';

const loop = (over: Partial<MadeLoop> = {}): MadeLoop => ({
  passes: [0, 0, 0, 0], wav: Uint8Array.of(1, 2, 3), misses: [], unknown: [], measured: { bpm: 120, offBeatMs: 0, chordFit: 1, wrongBars: [], movedSemitones: 0 }, ...over,
});

function setup({ loops = [loop(), loop()], missed = [loop({ misses: ['Other chords in bar 3.'] })], open = true } = {}) {
  const [lists, files] = [new Map<string, string>(), new Map<string, Uint8Array<ArrayBuffer>>()];
  const asked: Record<string, unknown>[] = [];
  let hold: Promise<void> = Promise.resolve();
  const maker = new LoopMaker({
    signedIn: async () => true,
    request: async (address, init) => {
      if (address === '/v1/me/usage') return Response.json({ audio: { daily_remaining: 14 - asked.length } });
      asked.push(JSON.parse(String(init.body)));
      await Promise.race([hold, new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(Error('stopped'))))]);
      return Response.json({ audio_content: 'UklGRg==', prompt_used: 'as made', audio_usage_info: { daily_remaining: 14 - asked.length } });
    },
    harvest: async () => ({ loops, missed }),
    store: {
      index: async (project) => lists.get(project) ?? null, keepIndex: async (project, text) => { lists.set(project, text); },
      write: async (name, bytes) => { files.set(name, bytes); return 'file'; }, read: async (name) => files.get(name)!, remove: async (name) => { files.delete(name); },
    },
  });
  const listening = { start: jest.fn(async () => undefined), stop: jest.fn(async () => undefined) };
  const place = jest.fn(async () => undefined);
  const music = { key: 'A', mode: 'minor', bpm: 120, bars: 8, timeSignature: '4/4', genre: null, chordProgression: [{ symbol: 'Am', startQn: 0, endQn: 32 }] };
  const host = {
    getActiveSceneId: () => (open ? 's' : null), getMusicalContext: async () => ({ ...music }), getGenerationContext: async () => ({ concurrentTracks: [] }),
    getPluginSampleTracks: async () => [{ track: { id: 't', name: 'low hum 2' }, sample: {} }],
  } as unknown as PluginHost;
  const actions = loopActions({ maker, listening, place, projectId: () => 'p' });
  const run = (id: string, params: Record<string, unknown> = {}) => actions[id]!(params, host) as Promise<{ success: boolean; message: string; changes?: any }>;
  return { run, asked, listening, place, music, files, actions, wait: () => { hold = new Promise(() => undefined); } };
}

it('each action has a handler, and no handler is without its action', () => {
  expect(Object.keys(setup().actions).sort()).toEqual(LOOP_SKILLS.map(({ id }) => id).sort());
});

it('makes loops once for the scene as the panel does, and places one for the whole scene', async () => {
  const { run, asked, place, listening } = setup();
  const made = await run('make_loops', { words: 'warm tape strings', bars: 4 });
  expect(made).toMatchObject({ success: true, message: '2 loops match the scene.', changes: { bars: 4, left: { left: 13 }, missed: [{ notes: [expect.stringContaining('Other chords in bar 3.'), ...made.changes.missed[0].notes.slice(1)] }] } });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatchObject({ bpm: 120, key: 'A minor', instrumental: true });
  expect(asked[0]!.description).toMatch(/warm tape strings\. No drums.*Already playing, leave room for it: low hum/);
  const { loopId } = made.changes.loops[1];
  expect(await run('use_loop', { loopId })).toMatchObject({ success: true, changes: { trackName: 'warm tape strings 2', sceneId: 's' } });
  expect(place).toHaveBeenCalledWith('s', 8, 'warm tape strings 2', expect.objectContaining({ id: made.changes.batchId }), expect.objectContaining({ id: loopId }));
  expect(listening.stop).toHaveBeenCalled();
  expect(await run('list_loops')).toMatchObject({ changes: { batches: [{ batchId: made.changes.batchId, doesNotFit: null, prompt: 'as made', loops: [{}, { loopId }] }], underWay: null, left: { left: 13 } } });
  expect(asked).toHaveLength(1); // looking and placing ask for nothing
});

it('refuses in words what the panel does not offer, and places nothing', async () => {
  const { run, asked, place, music } = setup();
  expect(await run('make_loops', { words: 'x', bars: 3 })).toMatchObject({ success: false, message: 'A loop for this scene can have 8, 4, 2, 1 bars.' });
  expect(await run('make_loops', {})).toMatchObject({ success: false, message: 'Write what the loop should sound like.' });
  expect(asked).toEqual([]);
  const { changes } = await run('make_loops', { words: 'strings' });
  expect(await run('use_loop', { loopId: changes.missed[0].loopId })).toMatchObject({ success: false, message: 'This loop does not match the scene. Other chords in bar 3.' });
  expect(await run('use_loop', { loopId: 'none' })).toMatchObject({ success: false, message: expect.stringContaining('no such loop') });
  music.bpm = 100;
  expect(await run('use_loop', { loopId: changes.loops[0].loopId })).toMatchObject({ success: false, message: expect.stringContaining('another tempo') });
  expect((await run('list_loops')).changes.batches[0].doesNotFit).toContain('another tempo');
  expect(place).not.toHaveBeenCalled();
  expect(await setup({ open: false }).run('list_loops')).toMatchObject({ success: false, message: 'No scene is active.' });
});

it('one that does not match can be listened to, and listening ends', async () => {
  const { run, listening } = setup();
  const { changes } = await run('make_loops', { words: 'strings' });
  const { loopId } = changes.missed[0];
  expect(await run('listen_loop', { loopId })).toMatchObject({ success: true });
  expect(listening.start).toHaveBeenCalledWith(loopId, Uint8Array.of(1, 2, 3), 8);
  await run('listen_loop');
  expect(listening.stop).toHaveBeenCalledTimes(1);
});

it('deletes what one request brought, with its sounds', async () => {
  const { run, files } = setup();
  const { changes } = await run('make_loops', { words: 'strings' });
  expect(await run('delete_loops', { batchId: 'other' })).toMatchObject({ success: false });
  expect(files.size).toBe(3);
  expect(await run('delete_loops', { batchId: changes.batchId })).toMatchObject({ success: true });
  expect([files.size, (await run('list_loops')).changes.batches]).toEqual([0, []]);
});

it('stops waiting, and says so when nothing is waited for', async () => {
  const { run, asked, wait } = setup();
  expect(await run('stop_making_loops')).toMatchObject({ success: false, message: 'No loops are being made.' });
  wait();
  const making = run('make_loops', { words: 'strings' });
  while (!asked.length) await new Promise((done) => setTimeout(done, 1));
  expect((await run('list_loops')).changes.underWay).toMatchObject({ sceneId: 's', stage: 'service' });
  expect(await run('stop_making_loops')).toMatchObject({ success: true });
  expect(await making).toMatchObject({ success: false, message: expect.stringContaining('You stopped waiting') });
});
