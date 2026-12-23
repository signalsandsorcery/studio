/** Takes that a crash left behind: where they go, that they go there once, and what is left alone. The crash itself: tests/e2e-web/recorder-panel.spec.ts. */
import type { RecordingChunkFinalizedEvent } from '../../../shared/types/plugin-sdk.types';
import { BrowserLostTakes, takeOffset, type LostTakesHost } from '../browserLostTakes';

const RATE = 48000;
const take = (chunkIndex: number, from: number, to: number, boundary = 1): RecordingChunkFinalizedEvent => ({
  filePath: `opfs://${chunkIndex}`, chunkIndex, durationMs: 0, sampleRate: RATE, channels: 1, recorderSampleStart: from, recorderSampleEnd: to, boundaryHostTimeNs: boundary,
}) as RecordingChunkFinalizedEvent;
const notes = () => Object.keys(localStorage).filter((key) => key.startsWith('sas-recording:'));

/** `held`: names of locks that a living page has. */
let held: Set<string>;
beforeEach(() => {
  localStorage.clear();
  held = new Set();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (name: string, options: unknown, run?: (lock: object | null) => unknown) => {
      if (typeof options === 'function') { held.add(name); return undefined; }
      return run?.(held.has(name) ? null : {});
    },
  } });
});

function page(over: Partial<LostTakesHost> = {}) {
  const calls: unknown[][] = [];
  const told: number[] = [];
  let made = 0;
  const lost = new BrowserLostTakes({
    place: () => ({ projectId: 'p', sceneId: 's', bars: 4, bpm: 120, timeSignature: '4/4', latency: 100 }),
    hasScene: () => true, tell: (count) => told.push(count),
    invoke: async (_plugin, method, args, sceneId) => { calls.push([method, ...args, sceneId]); return method === 'createTrack' ? { id: `t${++made}` } : null; },
    ...over,
  });
  return { lost, calls, told };
}

it('puts a take where the panel would: its end on the loop end, or its start on the loop start', () => {
  const first = take(0, 0, RATE * 5);
  expect(takeOffset(first, null, 8, 100)).toBe(RATE * 3 - 100);
  expect(takeOffset(take(1, RATE * 5, RATE * 13), first, 8, 100)).toBe(-100);
  expect(takeOffset(take(0, 0, 10, -1), null, 8, 0)).toBe(0);
  // Where the recording said the take begins comes first.
  expect(takeOffset({ ...first, deckPositionFrames: 0 }, null, 8, 100)).toBe(-100);
  expect(takeOffset({ ...first, deckPositionFrames: RATE * 2 }, null, 8, 100)).toBe(RATE * 2 - 100);
});

it('places the takes of a page that is gone once, muted, and says so', async () => {
  const gone = page();
  gone.lost.begin();
  gone.lost.keep('rec', take(0, 0, RATE * 5));
  gone.lost.keep('rec', take(1, RATE * 5, RATE * 13));
  const next = page();
  await next.lost.recover();
  expect(next.calls).toEqual([]);
  held.clear();
  await Promise.all([next.lost.recover(), next.lost.recover()]);
  expect(next.calls.map(([method, ...rest]) => [method, ...rest])).toEqual([
    ['createTrack', { name: 'Recovered take 1' }, 's'], ['writeAudioClip', 't1', 'opfs://0', 's'], ['setTrackMute', 't1', true, 's'], ['setAudioOffsetSamples', 't1', RATE * 3 - 100, 's'],
    ['createTrack', { name: 'Recovered take 2' }, 's'], ['writeAudioClip', 't2', 'opfs://1', 's'], ['setTrackMute', 't2', true, 's'], ['setAudioOffsetSamples', 't2', -100, 's'],
  ]);
  expect(next.told).toEqual([2]);
  expect(notes()).toEqual([]);
});

it('waits for the takes\' own project, and keeps what could not be placed', async () => {
  const { lost } = page();
  lost.begin();
  lost.keep('rec', take(0, 0, RATE * 8));
  held.clear();
  const other = page({ place: () => ({ projectId: 'q', sceneId: 's', bars: 4, bpm: 120, timeSignature: '4/4', latency: 0 }) });
  await other.lost.recover();
  const warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  await page({ invoke: async () => ({ __sasPluginError: { code: 'X', message: 'full' } }) }).lost.recover();
  expect(warned).toHaveBeenCalled();
  warned.mockRestore();
  expect([other.calls, notes().length]).toEqual([[], 1]);
});

it('keeps each recording apart, in the scene it began in, until its takes are placed', async () => {
  let sceneId = 'one';
  const { lost } = page({ place: () => ({ projectId: 'p', sceneId, bars: 4, bpm: 120, timeSignature: '4/4', latency: 0 }) });
  const scenes = () => notes().map((key) => (JSON.parse(localStorage.getItem(key)!) as { sceneId: string; takes: unknown[] })).map((n) => `${n.sceneId} ${n.takes.length}`).sort();
  lost.begin();
  sceneId = 'two';
  lost.keep('rec', take(0, 0, 10));
  lost.keep('rec', take(1, 10, 20));
  lost.begin();
  lost.keep('rec', { ...take(0, 0, 10), filePath: 'opfs://b' });
  expect(scenes()).toEqual(['one 2', 'two 1']);
  window.dispatchEvent(new Event('pagehide'));
  lost.placed('opfs://0');
  expect(scenes()).toEqual(['one 1', 'two 1']);
  lost.placed('opfs://1');
  lost.placed('opfs://b');
  expect(scenes()).toEqual([]);
});
