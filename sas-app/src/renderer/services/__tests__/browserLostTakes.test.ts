/** Takes that a crash left behind: where they go, that they go there once, and what is left alone. The crash itself: tests/e2e-web/recorder-panel.spec.ts. */
import type { RecordingChunkFinalizedEvent } from '../../../shared/types/plugin-sdk.types';
import type { ByteStore } from '../browserByteStore';
import { BrowserLostTakes, takeOffset, type LostTakesHost } from '../browserLostTakes';
import { takeWav } from '../browserTakes';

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
      if (typeof options === 'function') { held.add(name); void (options as () => unknown)(); return undefined; }
      return run?.(held.has(name) ? null : {});
    },
  } });
});

function page(over: Partial<LostTakesHost> = {}) {
  const calls: unknown[][] = [];
  const told: number[] = [];
  let made = 0;
  const lost = new BrowserLostTakes({
    place: () => ({ projectId: 'p', sceneId: 's', bars: 4, bpm: 120, timeSignature: '4/4' }),
    latency: () => ({ frames: 100, known: true }),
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
  const other = page({ place: () => ({ projectId: 'q', sceneId: 's', bars: 4, bpm: 120, timeSignature: '4/4' }), latency: () => ({ frames: 0, known: true }) });
  await other.lost.recover();
  const warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  await page({ invoke: async () => ({ __sasPluginError: { code: 'X', message: 'full' } }) }).lost.recover();
  expect(warned).toHaveBeenCalled();
  warned.mockRestore();
  expect([other.calls, notes().length]).toEqual([[], 1]);
});

it('keeps each recording apart, in the scene it began in, until its takes are placed', async () => {
  let sceneId = 'one';
  const { lost } = page({ place: () => ({ projectId: 'p', sceneId, bars: 4, bpm: 120, timeSignature: '4/4' }), latency: () => ({ frames: 0, known: true }) });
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

describe('the pass that a crash cuts off', () => {
  let files: Map<string, ArrayBuffer>;
  let refuse: boolean;
  const saved: Uint8Array[] = [];
  const store: ByteStore = {
    write: async (name, bytes) => { if (refuse) throw new DOMException('full', 'QuotaExceededError'); files.set(name, bytes); return 'opfs'; },
    read: async (name) => ({ arrayBuffer: async () => files.get(name)! }) as Blob,
    has: async (name) => files.has(name), remove: async (name) => { files.delete(name); },
    written: async () => [...files.keys()].map((name) => ({ name, at: 0 })),
  };
  const pieces = { store, save: async (wav: Uint8Array<ArrayBuffer>) => { saved.push(wav); return `opfs://pass${saved.length}`; } };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  /** Every sample says which frame of the recording it is, so a hole or a shift is seen. */
  const frames = (from: number, to: number) => Int16Array.from({ length: to - from }, (_, i) => ((from + i) % 30000) + 1);
  const play = (lost: BrowserLostTakes, from: number, to: number, place?: number, recording?: object) => {
    for (let at = from; at < to; at += 1024) lost.sound('rec', frames(at, Math.min(to, at + 1024)), RATE, place, recording);
  };
  beforeEach(() => { files = new Map(); refuse = false; saved.length = 0; });

  it('comes back from where it began, to its last whole second, at its place in the scene', async () => {
    const { lost } = page({ pieces });
    lost.begin();
    play(lost, 0, RATE * 9, RATE * 4);
    lost.keep('rec', take(0, 0, RATE * 5 + 777), RATE * 4);
    await settle();
    expect(Math.min(...[...files.keys()].map((name) => Number(name.split('.').at(-1))))).toBeGreaterThan(RATE * 4);
    held.clear();
    const next = page({ pieces });
    await next.lost.recover();
    expect(next.calls.filter(([method]) => method !== 'createTrack' && method !== 'setTrackMute')).toEqual([
      ['writeAudioClip', 't1', 'opfs://0', 's'], ['setAudioOffsetSamples', 't1', RATE * 3 - 777 - 100, 's'],
      ['writeAudioClip', 't2', 'opfs://pass1', 's'], ['setAudioOffsetSamples', 't2', RATE * 4 - 100, 's'],
    ]);
    const length = (saved[0].length - 44) / 2;
    expect(length).toBeGreaterThan(RATE * 9 - (RATE * 5 + 777) - RATE - 1024);
    expect(saved[0]).toEqual(takeWav(frames(RATE * 5 + 777, RATE * 5 + 777 + length), RATE));
    expect([next.told, notes(), files.size]).toEqual([[2], [], 0]);
  });

  it.each([[true, 12000], [false, 480]])('a browser that tells its delay late (does it ever: %s): both the take and the cut-off pass lie where they were played', async (tells, late) => {
    let latency = { frames: 480, known: false };
    const { lost } = page({ pieces, latency: () => latency });
    lost.begin();
    play(lost, 0, RATE, RATE * 4);
    if (tells) latency = { frames: 12000, known: true };
    play(lost, RATE, RATE * 5, RATE * 4);
    const running = () => (JSON.parse(localStorage.getItem(notes()[0])!) as { running: { offset: number } }).running.offset;
    expect(running()).toBe(RATE * 4 - late);
    // From then on it holds for the whole recording: its takes lie as they were played after one another.
    if (tells) latency = { frames: 12100, known: true };
    lost.keep('rec', take(0, 0, RATE * 5), RATE * 4);
    play(lost, RATE * 5, RATE * 9, RATE * 4);
    await settle();
    held.clear();
    const next = page({ pieces });
    await next.lost.recover();
    expect(next.calls.filter(([method]) => method === 'setAudioOffsetSamples').map(([, , offset]) => offset)).toEqual([RATE * 3 - late, RATE * 4 - late]);
  });

  it('leaves nothing when the recording ends by Stop, and nothing worth a take right after a wrap', async () => {
    const { lost } = page({ pieces });
    lost.begin();
    play(lost, 0, RATE * 3);
    lost.keep('rec', take(0, 0, RATE * 3, -1));
    await lost.end();
    expect(files.size).toBe(0);
    lost.placed('opfs://0');
    expect(notes()).toEqual([]);

    lost.begin();
    play(lost, 0, RATE * 3 + 2048);
    lost.keep('rec', take(0, 0, RATE * 2 + 40000));
    await settle();
    held.clear();
    const next = page({ pieces });
    await next.lost.recover();
    expect([next.told, saved.length, files.size]).toEqual([[1], 0, 0]);
  });

  it('a recording that begins while the last take of another is saved keeps its own pieces', async () => {
    const { lost } = page({ pieces });
    const [one, two] = [{}, {}];
    lost.begin(one);
    play(lost, 0, RATE * 2, 0, one);
    lost.begin(two);
    play(lost, 0, RATE * 4, 0, two);
    lost.keep('rec', take(0, 0, RATE * 2, -1), undefined, one);
    await lost.end(one);
    await settle();
    lost.placed('opfs://0');
    held.clear();
    const next = page({ pieces });
    await next.lost.recover();
    expect(next.told).toEqual([1]);
    expect((saved[0].length - 44) / 2).toBeGreaterThan(RATE * 3 - 1024);
  });

  it('a full browser costs the pieces, never the takes', async () => {
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    refuse = true;
    const { lost } = page({ pieces });
    lost.begin();
    play(lost, 0, RATE * 3);
    await settle();
    refuse = false;
    play(lost, RATE * 3, RATE * 6);
    lost.keep('rec', take(0, 0, RATE * 5));
    await settle();
    expect([files.size, warned.mock.calls.length]).toEqual([0, 1]);
    warned.mockRestore();
    held.clear();
    const next = page({ pieces });
    await next.lost.recover();
    expect(next.told).toEqual([1]);
  });

  /** A crash after one finished take and three more seconds. `open`: the page opened again, once more each time. */
  async function crashed(over: Partial<LostTakesHost['pieces'] & object>) {
    const { lost } = page({ pieces });
    lost.begin();
    play(lost, 0, RATE * 6);
    lost.keep('rec', take(0, 0, RATE * 3));
    await settle();
    held.clear();
    const left: string[] = [];
    const open = async () => {
      const next = page({ pieces: { ...pieces, ...over }, tellLeft: (why) => left.push(why) });
      await next.lost.recover();
      await next.lost.recover();
      return next.calls.filter(([method]) => method === 'writeAudioClip').map(([, , file]) => file);
    };
    return { open, left };
  }
  const quietly = () => jest.spyOn(console, 'warn').mockImplementation(() => undefined);

  it('without room for it the finished takes are back at once, and the pass when there is room', async () => {
    const warned = quietly();
    let full = true;
    const { open, left } = await crashed({ save: async (wav) => { if (full) throw new DOMException('full', 'QuotaExceededError'); return pieces.save(wav); } });
    expect(await open()).toEqual(['opfs://0']);
    expect(await open()).toEqual([]);
    expect([left, notes().length, files.size > 0]).toEqual([['room'], 1, true]);
    full = false;
    expect(await open()).toEqual(['opfs://pass1']);
    expect([left, notes(), files.size]).toEqual([['room'], [], 0]);
    warned.mockRestore();
  });

  it('a piece that cannot be read is tried once more, then what comes before it is all there is', async () => {
    const warned = quietly();
    let bad = true;
    const last = () => [...files.keys()].sort((a, b) => Number(a.split('.').at(-1)) - Number(b.split('.').at(-1))).at(-1);
    const read: ByteStore['read'] = async (name, storage) => { if (bad && name === last()) throw new DOMException('gone', 'NotReadableError'); return store.read(name, storage); };
    const once = await crashed({ store: { ...store, read } });
    expect(await once.open()).toEqual(['opfs://0']);
    bad = false;
    expect(await once.open()).toEqual(['opfs://pass1']);
    const whole = saved[0].length;

    bad = true;
    const forGood = await crashed({ store: { ...store, read } });
    expect(await forGood.open()).toEqual(['opfs://0']);
    expect(await forGood.open()).toEqual(['opfs://pass2']);
    expect(saved[1].length).toBeLessThan(whole);
    expect([once.left, forGood.left, notes(), files.size]).toEqual([['damaged'], ['damaged'], [], 0]);
    warned.mockRestore();
  });

  it('storage that cannot be listed is no reason to forget the pass', async () => {
    const warned = quietly();
    let down = true;
    const { open, left } = await crashed({ store: { ...store, written: async () => { if (down) throw Error('down'); return store.written!(); } } });
    expect(await open()).toEqual(['opfs://0']);
    down = false;
    expect(await open()).toEqual(['opfs://pass1']);
    expect(left).toEqual(['other']);
    warned.mockRestore();
  });

  it('a recording that cannot be placed does not keep another from coming back', async () => {
    const warned = quietly();
    const { lost } = page();
    lost.begin();
    lost.keep('bad', take(0, 0, RATE * 8));
    lost.begin();
    lost.keep('rec', take(1, 0, RATE * 8));
    held.clear();
    const next = page({ invoke: async (plugin) => (plugin === 'bad' ? { __sasPluginError: { code: 'X', message: 'no' } } : { id: 't' }) });
    await next.lost.recover();
    expect([next.told, notes().length]).toEqual([[1], 1]);
    warned.mockRestore();
  });
});
