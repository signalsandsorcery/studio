/** The arrangement's line stands where the sound is that leaves the speaker, from the engine's own words to the line. */
import { act, renderHook } from '@testing-library/react';
import { HeardDelay } from '../../../../main/services/heard-delay';
import type { EnginePerformanceMetrics } from '../../../../audio-engine/engine-client';
import { useArrangementEditor } from '../useArrangementEditor';

const RATE = 48_000;
let handlers: Map<string, (event: unknown) => void>;

beforeEach(() => {
  jest.useFakeTimers();
  handlers = new Map();
  const view = {
    projectId: 'song', arrangements: [], selectedId: null, doc: null, catalog: { scenes: [], tracks: [] }, stems: {}, newLayers: [], buildProgress: null, arrangeMode: true, built: true,
    undo: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null }, stemCounts: { total: 0, stale: 0, rendering: 0, upToDate: true, busy: false }, owner: null, playing: false, positionSeconds: 0, bpm: 120, loopInstanceId: null,
  };
  Object.assign(window, { electronAPI: { arrangement: {
    getView: () => Promise.resolve({ ok: true, data: view }),
    setLevelStreaming: () => Promise.resolve({ ok: true, data: true }),
    on: (channel: string, handler: (event: unknown) => void) => { handlers.set(channel, handler); return () => undefined; },
  } } });
});
afterEach(() => { jest.useRealTimers(); delete (window as { electronAPI?: unknown }).electronAPI; });

it('1650 frames of the device put the line that much behind the engine, also when they are measured only after Play', async () => {
  const { result, unmount } = renderHook(() => useArrangementEditor('song'));
  await act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
  const delay = new HeardDelay((event) => handlers.get('arrangement:playback-event')!(event));
  const metrics = (outputLatencySamples: number) => ({ sampleRate: RATE, outputLatencySamples }) as EnginePerformanceMetrics;
  const seconds = (): number => result.current.playhead.get() / 2; // 120 beats a minute
  const play = (outputLatencySamples: number): void => act(() => delay.advancing({ owner: 'arrangement', positionSeconds: 2, atSample: 2 * RATE, blockFrames: 0, outputLatencySamples }));

  play(1650);
  act(() => { jest.advanceTimersByTime(20); });
  expect(seconds()).toBeCloseTo(2, 3); // nothing of it is heard yet
  act(() => { jest.advanceTimersByTime(480); });
  expect(seconds()).toBeCloseTo(2.5 - 1650 / RATE, 3);

  play(0); // the first Play after the device was opened
  act(() => { jest.advanceTimersByTime(500); });
  expect(seconds()).toBeCloseTo(2.5, 3);
  act(() => delay.read(metrics(1650)));
  expect(seconds()).toBeCloseTo(2.5 - 1650 / RATE, 3);
  unmount();
});

/**
 * An engine as it is: it renders whole blocks, and its position is the end of the last one. The first frame of a block
 * leaves the speaker `device` frames after the block was asked for. The line is looked at on every frame of the screen.
 */
it.each([[2048, 2048 + 600], [512, 512 + 600], [2048, 2048]])('blocks of %i frames, %i to the speaker: the line begins with the sound and stays with it', async (block, device) => {
  const { result, unmount } = renderHook(() => useArrangementEditor('song'));
  await act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
  const send = (channel: string, event: unknown): void => handlers.get(channel)!(event);
  const delay = new HeardDelay((event) => send('arrangement:playback-event', event));
  const start = 3 * RATE;
  const t0 = performance.now();
  const frames = (): number => ((performance.now() - t0) * RATE) / 1000;
  const engine = (): number => start + (Math.floor(frames() / block) + 1) * block;
  const heard = (): number => Math.max(start, start + frames() - device);
  const off: number[] = [];
  for (let ms = 1; ms <= 4000; ms += 1) {
    act(() => { jest.advanceTimersByTime(1); });
    // The engine looks every 5 ms whether the sound has begun to move, and says 15 times a second where it is.
    if (ms === 3) act(() => delay.advancing({ owner: 'arrangement', positionSeconds: engine() / RATE, atSample: engine(), blockFrames: block, outputLatencySamples: device }));
    if (ms > 3 && ms % 67 === 0) act(() => send('engine:arrangementLevels', { positionSeconds: engine() / RATE, master: { leftDb: -12, rightDb: -12 }, tracks: {}, buses: {} }));
    if (ms > 3 && ms % 16 === 0) off.push((result.current.playhead.get() / 2 - heard() / RATE) * 1000);
  }
  const first = off.slice(0, 18); // 0.3 s, before the stream has a say
  expect(Math.max(...first.map(Math.abs))).toBeLessThan(6);
  const rest = off.slice(18);
  expect(Math.abs(rest.reduce((sum, one) => sum + one, 0) / rest.length)).toBeLessThan(6);
  expect(Math.max(...rest.map(Math.abs))).toBeLessThan((block / 2 / RATE) * 1000 + 6);
  unmount();
});

it('a position set elsewhere moves the line at once, and the ruler\'s own move is told once', async () => {
  const seek = jest.fn(() => Promise.resolve({ ok: true, data: true }));
  Object.assign((window as unknown as { electronAPI: { arrangement: object } }).electronAPI.arrangement, { seek });
  const { result, unmount } = renderHook(() => useArrangementEditor('song'));
  await act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
  const moved = (positionSeconds: number): void => act(() => handlers.get('arrangement:playback-event')!({ type: 'moved', positionSeconds }));
  const line: number[] = [];
  result.current.playhead.subscribe((beat) => line.push(beat));

  moved(3);
  expect(line).toEqual([6]);
  await act(() => result.current.seekBeat(4));
  moved(2); // the engine's word for the ruler's move
  expect(seek).toHaveBeenCalledWith(2);
  expect(line).toEqual([6, 4]);
  moved(0);
  expect(line).toEqual([6, 4, 0]);
  unmount();
});

it('a loop set elsewhere moves the markers and holds the line, without reading the arrangement again', async () => {
  const { electronAPI } = window as unknown as { electronAPI: { arrangement: { getView: () => Promise<unknown> } } };
  const getView = jest.spyOn(electronAPI.arrangement, 'getView');
  const { result, unmount } = renderHook(() => useArrangementEditor('song'));
  await act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
  const send = (event: object): void => act(() => handlers.get('arrangement:playback-event')!(event));
  getView.mockClear();

  send({ type: 'loop-changed', loop: { startBeat: 4, endBeat: 8 } });
  expect(result.current.view?.loop).toEqual({ startBeat: 4, endBeat: 8, enabled: true });
  send({ type: 'advancing', startSeconds: 3.5, positionSeconds: 3.5, latencySeconds: 0 });
  act(() => { jest.advanceTimersByTime(1000); }); // from beat 7 two beats on, and round at 8
  expect(result.current.playhead.get()).toBeCloseTo(5, 1);

  send({ type: 'loop-changed', loop: null });
  expect(result.current.view?.loop).toEqual({ startBeat: 4, endBeat: 8, enabled: false });
  expect(getView).not.toHaveBeenCalled();
  unmount();
});

it('a line that is made while the song plays has the delay at once', async () => {
  const { electronAPI } = window as unknown as { electronAPI: { arrangement: { getView: () => Promise<{ ok: true; data: object }> } } };
  const { data } = await electronAPI.arrangement.getView();
  electronAPI.arrangement.getView = () => Promise.resolve({ ok: true, data: { ...data, playing: true, owner: 'arrangement', positionSeconds: 5, latencySeconds: 0.04 } });
  const { result, unmount } = renderHook(() => useArrangementEditor('song'));
  await act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
  act(() => { jest.advanceTimersByTime(500); });
  expect(result.current.playhead.get() / 2).toBeCloseTo(5.5 - 0.04, 2);
  unmount();
});

it('says a delay once, and nothing for the composition or an engine that does not name one', () => {
  const told: unknown[] = [];
  const delay = new HeardDelay((event) => told.push(event));
  delay.advancing({ owner: 'composition', positionSeconds: 1, atSample: RATE, outputLatencySamples: 1650 });
  delay.read({ sampleRate: RATE } as EnginePerformanceMetrics);
  expect(told).toEqual([]);
  delay.advancing({ owner: 'arrangement', positionSeconds: 1, atSample: 44_100, outputLatencySamples: 441 });
  delay.read({ sampleRate: 44_100, outputLatencySamples: 441 } as EnginePerformanceMetrics);
  expect(told).toEqual([{ type: 'advancing', startSeconds: 1, positionSeconds: 1, latencySeconds: 0.01 }]);
});
