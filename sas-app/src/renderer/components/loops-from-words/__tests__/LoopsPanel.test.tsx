import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PluginUIProps } from '@signalsandsorcery/plugin-sdk';

import type { MadeLoop } from '../../../../shared/audio/loops-from-words/cut';
import { LoopMaker, type KeptLoop, type LoopBatch, type LoopMakerHost } from '../../../../shared/audio/loops-from-words/maker';
import { madeWav } from '../../../../shared/audio/loops-from-words/__tests__/made-sound';
import type { LoopsStudio } from '../../../../shared/audio/loops-from-words/studio';
import { loopLengths } from '../../../../shared/audio/loops-from-words/scene';
import { createLoopsPanel, leftWords } from '../LoopsPanel';

const textOf = (one: HTMLElement): string => (one.textContent ?? '').replace(/\s+/g, ' ');
const off = (one: HTMLElement): boolean => (one as HTMLButtonElement).disabled;

const CHORDS = ['Am', 'F', 'C', 'G'];
const short = madeWav({ chords: ['Am'], passes: 1, bpm: 240 });
const loop = (over: Partial<MadeLoop> = {}): MadeLoop => ({
  passes: [0, 0, 0, 0], wav: short, misses: [], unknown: [], measured: { bpm: 120, offBeatMs: 0, chordFit: 1, wrongBars: [], movedSemitones: 0 }, ...over,
});

function setup({ loops = [loop()], missed = [], refuse, placed = [] }: { loops?: MadeLoop[]; missed?: MadeLoop[]; refuse?: number; placed?: string[] } = {}) {
  const [lists, files] = [new Map<string, string>(), new Map<string, Uint8Array<ArrayBuffer>>()];
  const request = jest.fn(async (path: string, _init: RequestInit): Promise<Response> => {
    if (path === '/v1/me/usage') return { ok: true, json: async () => ({ audio: { daily_remaining: 14, monthly_remaining: 90 } }) } as Response;
    return { ok: !refuse, status: refuse ?? 200, json: async () => ({ audio_content: 'UklGRg==', audio_usage_info: { daily_remaining: 13 } }) } as Response;
  });
  const host: LoopMakerHost = {
    signedIn: async () => true, request, harvest: async () => ({ loops, missed }),
    store: {
      index: async (project) => lists.get(project) ?? null, keepIndex: async (project, text) => { lists.set(project, text); },
      write: async (name, bytes) => { files.set(name, bytes); return 'opfs'; }, read: async (name) => files.get(name)!, remove: async (name) => { files.delete(name); },
    },
  };
  let over = (): void => undefined;
  const maker = new LoopMaker(host);
  const studio = {
    state: () => ({ underWay: maker.underWay, left: maker.left }), watch: maker.watch, askUsage: () => maker.askUsage(), stop: maker.stop,
    batches: (scene: string) => maker.batches('p', scene), make: (scene, wish) => maker.make('p', scene, wish), remove: (id: string) => maker.remove('p', id),
    place: jest.fn(async () => undefined), silence: jest.fn(async () => undefined),
    listen: jest.fn(async (_batch: LoopBatch, _loop: KeptLoop, ended: () => void) => { over = ended; }),
  } satisfies LoopsStudio;
  const music = { key: 'A', mode: 'minor', bpm: 120, bars: 8, timeSignature: '4/4', genre: null, chordProgression: CHORDS.map((symbol, bar) => ({ symbol, startQn: 4 * bar, endQn: 4 * bar + 4 })) };
  const plugin = {
    getMusicalContext: async () => ({ ...music }), getGenerationContext: async () => ({ concurrentTracks: [] }), getPluginSampleTracks: async () => placed.map((name) => ({ track: { id: name, name }, sample: { filePath: `/x/${name}.wav` } })),
    getTrackInfo: async () => ({ muted: false, soloed: false, volume: 1, pan: 0 }), showToast: jest.fn(),
  } as unknown as PluginUIProps['host'];
  const Panel = createLoopsPanel(() => studio);
  const props = { host: plugin, activeSceneId: 's', isAuthenticated: true, isConnected: true, sceneContext: null };
  const view = render(<Panel {...props} />);
  return { studio, request, music, view, again: () => view.rerender(<Panel {...props} sceneContext={{} as PluginUIProps['sceneContext']} />), end: () => act(() => over()) };
}
async function create(): Promise<void> {
  fireEvent.change(screen.getByTestId('word-loops-words'), { target: { value: 'warm tape strings' } });
  await waitFor(() => expect(off(screen.getByTestId('word-loops-create'))).toBe(false));
  fireEvent.click(screen.getByTestId('word-loops-create'));
}
const paid = (request: jest.Mock): unknown[][] => request.mock.calls.filter(([path]) => path === '/v1/lyria/generate');

it('shows what a loop is made for and what is left, and Use asks for the whole scene', async () => {
  const { studio, request } = setup();
  await waitFor(() => expect(textOf(screen.getByTestId('word-loops-music'))).toContain('A minor, 120 BPM, 4/4, its chords.'));
  await waitFor(() => expect(textOf(screen.getByTestId('word-loops-left'))).toContain("Each request uses 1 of today's audio generations. 14 left."));
  expect(off(screen.getByTestId('word-loops-create'))).toBe(true);
  await create();
  fireEvent.click(await screen.findByTestId('word-loop-use'));
  await waitFor(() => expect(studio.place).toHaveBeenCalledTimes(1));
  const [batch] = await studio.batches('s');
  expect(studio.place).toHaveBeenCalledWith('s', 8, 'warm tape strings 1', batch, batch.loops[0]);
  expect(paid(request)).toHaveLength(1);
});

it('without a match it says so and why, one more click away, and offers none of them', async () => {
  const { request } = setup({ loops: [], missed: [loop({ misses: ['Its tempo is 118 BPM, not 120.'] })] });
  await create();
  expect(textOf(await screen.findByTestId('word-loops-none'))).toContain('None of the loops that came back matches the scene.');
  expect(textOf(screen.getByTestId('word-loops-misses'))).toContain('1 that does not match');
  const miss = screen.getByTestId('word-loop-missed');
  expect(miss.closest('details')!.open).toBe(false);
  expect(textOf(miss)).toContain('Its tempo is 118 BPM, not 120.');
  expect(within(miss).queryByTestId('word-loop-use')).toBeNull();
  expect(paid(request)).toHaveLength(1);
});

it('a second loop is asked to leave room for the one that is in the scene', async () => {
  const { request } = setup({ placed: ['deep bass pulse 2'] });
  await waitFor(() => expect(textOf(screen.getByTestId('word-loops-music'))).toContain('beside 1 other part.'));
  await create();
  await screen.findByTestId('word-loop');
  const [[, { body }]] = paid(request) as Array<[string, { body: string }]>;
  expect(body).toContain('Already playing, leave room for it: deep bass pulse"');
  expect(body).toContain('No bass line');
});

it('says beside a loop what was not checked and what it is put together from', async () => {
  setup({ loops: [loop({ passes: [0, 0, 1, 1], unknown: ['A voice cannot be checked.'] })] });
  await create();
  expect(textOf(await screen.findByTestId('word-loop-notes'))).toContain('A voice cannot be checked. Put together from two passes.');
});

it('Listen turns into Stop until the sound is over', async () => {
  const { studio, end } = setup();
  await create();
  const button = await screen.findByTestId('word-loop-listen');
  fireEvent.click(button);
  await waitFor(() => expect(studio.listen).toHaveBeenCalledWith(expect.objectContaining({ bars: 8 }), expect.objectContaining({ misses: [] }), expect.any(Function)));
  expect(textOf(button)).toContain('Stop');
  end();
  expect(textOf(button)).toContain('Listen');
});

it('loops made for another tempo are not offered for use', async () => {
  const { music, again } = setup();
  await create();
  expect(off(await screen.findByTestId('word-loop-use'))).toBe(false);
  music.bpm = 100;
  again();
  await waitFor(() => expect(off(screen.getByTestId('word-loop-use'))).toBe(true));
  expect(screen.queryByTestId('word-loops-outdated')).not.toBeNull();
});

it('a refusal is said in words, and nothing is asked again', async () => {
  const { request } = setup({ refuse: 503 });
  await create();
  expect(textOf(await screen.findByRole('alert'))).toContain('this does not count for today');
  expect(paid(request)).toHaveLength(1);
});

it('offers the lengths that fill the scene a whole number of times', () => {
  expect(loopLengths(8, 120, '4/4')).toEqual([8, 4, 2, 1]);
  expect(loopLengths(6, 120, '4/4')).toEqual([6, 3]);
  expect(leftWords({ left: 14, songsLeft: 2 })).toContain('2 left.');
  expect(leftWords({ left: 3, songsLeft: 0 })).toContain('Nothing is left');
});
