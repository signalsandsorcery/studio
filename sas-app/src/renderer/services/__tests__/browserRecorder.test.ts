import type { RecordingChunkFinalizedEvent } from '../../../shared/types/plugin-sdk.types';
import { BrowserRecorder, type RecorderHost } from '../browserRecorder';

const RATE = 48000;

class Port extends EventTarget {
  asked: unknown[] = [];
  /** What the tap still holds: it is sent when the page asks for the end. */
  held: object | null = null;
  start(): void {}
  close(): void {}
  postMessage(message: unknown): void {
    this.asked.push(message);
    queueMicrotask(() => { if (this.held) this.say(this.held); this.say({ end: true }); });
  }
  say(data: unknown): void { this.dispatchEvent(new MessageEvent('message', { data })); }
}

function studio(change: Partial<RecorderHost> = {}) {
  const ports: Port[] = [];
  const tracks: { stopped: boolean; end(): void }[] = [];
  const saved: Uint8Array[] = [];
  const modules: string[] = [];
  const opened: unknown[] = [];
  const asked: MediaTrackConstraints[] = [];
  let refuse: DOMException | null = null;
  let opensAfter = 0;
  const node = (): object => ({ connect: jest.fn(), disconnect: jest.fn() });
  const ctx = {
    sampleRate: RATE, currentTime: 0, baseLatency: 0.01, outputLatency: 0.02, destination: {},
    audioWorklet: { addModule: async (url: string) => void modules.push(url) },
    createMediaStreamSource: node,
  };
  Object.assign(globalThis, {
    AudioWorkletNode: class { port = new Port(); context = ctx; connect = jest.fn(); disconnect = jest.fn(); constructor() { ports.push(this.port); } },
  });
  let inputs = [{ kind: 'audioinput', deviceId: 'desk', label: 'Desk' }, { kind: 'audiooutput', deviceId: 'out', label: 'Out' }];
  const media = Object.assign(new EventTarget(), {
    enumerateDevices: async () => inputs,
    getUserMedia: async ({ audio }: { audio: MediaTrackConstraints & { deviceId?: { exact: string } } }) => {
      if (opensAfter) await new Promise((done) => { setTimeout(done, opensAfter); });
      if (refuse) throw refuse;
      opened.push(audio.deviceId?.exact);
      asked.push(audio);
      const target = new EventTarget();
      const track = { stopped: false, end: () => { live.readyState = 'ended'; target.dispatchEvent(new Event('ended')); } };
      tracks.push(track);
      const live = Object.assign(target, { stop: () => { track.stopped = true; }, getSettings: () => ({ latency: 0.005 }), readyState: 'live' });
      return { getAudioTracks: () => [live], getTracks: () => [live] };
    },
  });
  Object.defineProperty(navigator, 'mediaDevices', { value: media, configurable: true });
  const recorder = new BrowserRecorder({
    context: () => ctx as unknown as AudioContext, contextNow: () => ctx as unknown as AudioContext, refusal: () => null,
    save: async (wav) => `file-${saved.push(wav)}`, ...change,
  }, 'worklet.js');
  const events: { panel: string; take: RecordingChunkFinalizedEvent }[] = [];
  recorder.onTakeFinished((panel, take) => void events.push({ panel, take }));
  return {
    ctx, recorder, ports, tracks, saved, modules, opened, asked, events, media,
    hear: (frame: number, length: number, peak = 0.5) => ports.at(-1)!.say({ frame, samples: new Int16Array(length).fill(7), peak }),
    opensAfter: (ms: number) => { opensAfter = ms; },
    refuse: (name: string) => { refuse = new DOMException('no', name); },
    setInputs: (next: typeof inputs) => { inputs = next; media.dispatchEvent(new Event('devicechange')); },
  };
}

beforeEach(() => { localStorage.clear(); jest.useFakeTimers({ doNotFake: ['queueMicrotask'] }); });
afterEach(() => jest.useRealTimers());

describe('recording in a browser', () => {
  it('says once, after the recording, what is missing in it; nothing for a whole one', async () => {
    const s = studio();
    const told: unknown[] = [];
    s.recorder.onGap((gap, rate, passes) => void told.push([gap, rate, passes, s.saved.length]));
    await s.recorder.start('panel', 'desk');
    s.hear(0, 1024); s.hear(1024, 1024);
    await s.recorder.stop();
    expect(told).toEqual([]);
    await s.recorder.start('panel', 'desk');
    s.hear(5000, 1024); s.hear(5000 + 1024 + 4800, 1024);
    expect(told).toEqual([]);
    await s.recorder.stop();
    expect(told).toEqual([[{ lostFrames: 4800, lostAtFrame: 1024 }, RATE, [{ number: 1, start: 0, end: 6848 }], 2]]);
  });

  it('saves a take that did not fit once what is only a second copy has made room', async () => {
    let room = false;
    const s = studio({
      save: async () => { if (!room) throw Object.assign(new Error('The browser has no room.'), { code: 'STORAGE_FULL' }); return 'file'; },
      makeRoom: async () => { room = true; },
    });
    await s.recorder.start('panel', 'desk');
    s.hear(0, 480);
    await expect(s.recorder.stop()).resolves.toMatchObject({ finalChunkPath: 'file' });
    expect(s.events).toHaveLength(1);
  });

  it('has the browser ask before the page closes, from the start until the last take is saved', async () => {
    const asks = (): boolean => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    let saved: () => void = () => undefined;
    const s = studio({ save: () => new Promise((resolve) => { saved = () => resolve('file'); }) });
    expect(asks()).toBe(false);
    await s.recorder.start('panel', 'desk');
    expect(asks()).toBe(true);
    s.hear(0, 480);
    const stopping = s.recorder.stop();
    await jest.advanceTimersByTimeAsync(0);
    expect(asks()).toBe(true);
    saved();
    await stopping;
    expect(asks()).toBe(false);
  });

  it('tells the takes to the panel that records, in order, before Stop answers', async () => {
    let first: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => { first = resolve; });
    let saves = 0;
    const { recorder, events, hear } = studio({ save: async () => { const n = ++saves; if (n === 1) await slow; return `file-${n}`; } });
    await recorder.chooseInput('desk');
    await recorder.start('recorder');
    hear(1000, 480);
    recorder.boundary((1200 / RATE) * 1e9);
    const stopping = recorder.stop();
    first();
    expect(await stopping).toEqual({ finalChunkPath: 'file-2', durationMs: 10 });
    expect(events.map(({ panel, take }) => [panel, take.filePath, take.chunkIndex, take.recorderSampleStart, take.recorderSampleEnd]))
      .toEqual([['recorder', 'file-1', 0, 0, 200], ['recorder', 'file-2', 1, 200, 480]]);
    expect(events[1].take.boundaryHostTimeNs).toBe(-1);
  });

  it('closes the microphone after a take, and after the last meter is gone', async () => {
    const { recorder, tracks, hear, modules } = studio();
    await recorder.chooseInput('desk');
    await recorder.start('recorder');
    hear(0, 100);
    await recorder.stop();
    expect(tracks.map((t) => t.stopped)).toEqual([true]);
    recorder.level();
    await jest.advanceTimersByTimeAsync(100);
    expect(recorder.level().active).toBe(true);
    await jest.advanceTimersByTimeAsync(1500);
    expect(tracks.at(-1)!.stopped).toBe(false);
    await jest.advanceTimersByTimeAsync(3000);
    expect(tracks.map((t) => t.stopped)).toEqual([true, true]);
    expect(modules).toEqual(['worklet.js']);
  });

  it('records from the microphone it was asked for while the meter is still opening another', async () => {
    const { recorder, opened, tracks, hear } = studio();
    await recorder.chooseInput('desk');
    await jest.advanceTimersByTimeAsync(4000);
    recorder.level();
    await recorder.start('recorder', 'booth');
    expect(opened).toEqual(['desk', 'desk', 'booth']);
    expect(tracks.map((t) => t.stopped)).toEqual([true, true, false]);
    hear(0, 100);
    expect((await recorder.stop()).finalChunkPath).toBe('file-1');
  });

  it('takes the sound as it is: the browser may not change it', async () => {
    const { recorder, asked } = studio();
    await recorder.chooseInput('desk');
    expect(asked).toEqual([expect.objectContaining({ echoCancellation: false, noiseSuppression: false, autoGainControl: false })]);
  });

  it('keeps the last sound, which is still on its way when Stop is pressed', async () => {
    const { recorder, ports, hear, events } = studio();
    await recorder.chooseInput('desk');
    await recorder.start('recorder');
    hear(0, 1024);
    ports.at(-1)!.held = { frame: 1024, samples: new Int16Array(300), peak: 0 };
    await recorder.stop();
    expect(events.map(({ take }) => take.recorderSampleEnd)).toEqual([1324]);
  });

  it('closes the microphone when told to, but never under a recording', async () => {
    const { recorder, tracks } = studio();
    await recorder.chooseInput('desk');
    await recorder.release();
    await recorder.start('recorder');
    await recorder.release();
    expect(tracks.map((t) => t.stopped)).toEqual([true, false]);
  });

  it('keeps recording when nobody asks for the level', async () => {
    const { recorder, tracks, hear } = studio();
    await recorder.chooseInput('desk');
    await recorder.start('recorder');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(tracks[0].stopped).toBe(false);
    hear(0, 100);
    expect((await recorder.stop()).finalChunkPath).toBe('file-1');
  });

  it('shows the loudest moment since the last question, and holds the clip light until it is cleared', async () => {
    const { recorder, hear } = studio();
    await recorder.chooseInput('desk');
    hear(0, 128, 0.5);
    hear(128, 128, 0.1);
    expect(recorder.level()).toMatchObject({ active: true, peakLinear: 0.5, clipped: false });
    expect(recorder.level().peakDb).toBe(-120);
    hear(256, 128, 1);
    expect(recorder.level().clipped).toBe(true);
    expect(recorder.level().clipped).toBe(true);
    recorder.clearClip();
    expect(recorder.level().clipped).toBe(false);
  });

  it.each([
    ['NotAllowedError', /does not let this page use the microphone/],
    ['NotFoundError', /is not connected/],
    ['NotReadableError', /Another app is using the microphone/],
  ])('says what to do about %s, and chooses nothing', async (name, words) => {
    const { recorder, refuse } = studio();
    refuse(name);
    await expect(recorder.chooseInput('desk')).rejects.toMatchObject({ code: 'AUDIO_CAPTURE_DENIED', message: expect.stringMatching(words) });
    expect(recorder.chosenInput()).toBeNull();
    await expect(recorder.start('recorder')).rejects.toMatchObject({ code: 'AUDIO_CAPTURE_DENIED' });
  });

  it('refuses a second start, a Stop without a recording, and a new microphone during one', async () => {
    const { recorder, hear } = studio();
    await expect(recorder.stop()).rejects.toThrow('No recording is running.');
    await recorder.chooseInput('desk');
    const both = await Promise.allSettled([recorder.start('a'), recorder.start('b')]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    await expect(recorder.chooseInput('other')).rejects.toThrow('Stop recording');
    hear(0, 10);
    const stops = await Promise.allSettled([recorder.stop(), recorder.stop()]);
    expect(stops.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
  });

  it('keeps what was heard when the microphone is pulled out, and a full browser is an error, not a lost silence', async () => {
    const pulled = studio();
    await pulled.recorder.chooseInput('desk');
    await pulled.recorder.start('recorder');
    pulled.hear(0, 300);
    pulled.tracks[0].end();
    expect(await pulled.recorder.stop()).toMatchObject({ finalChunkPath: 'file-1' });

    const full = studio({ save: async () => { throw Object.assign(new Error('The browser has no room.'), { code: 'STORAGE_FULL' }); } });
    await full.recorder.chooseInput('desk');
    await full.recorder.start('recorder');
    full.hear(0, 300);
    await expect(full.recorder.stop()).rejects.toMatchObject({ code: 'STORAGE_FULL' });
    expect(full.events).toEqual([]);
  });

  it('ends by itself when the microphone is pulled out or the browser is full: the takes come first, once, and Stop is answered', async () => {
    const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
    const watch = (s: ReturnType<typeof studio>): unknown[] => {
      const told: unknown[] = [];
      s.recorder.onTakeFinished((_, take) => void told.push(take.filePath));
      s.recorder.onInterrupted((panel, event) => void told.push([panel, event]));
      return told;
    };
    const pulled = studio();
    const told = watch(pulled);
    await pulled.recorder.start('panel', 'desk');
    pulled.hear(0, 300);
    pulled.tracks[0].end();
    await settle();
    expect(told).toEqual(['file-1', ['panel', { reason: 'deviceLost', empty: false }]]);
    expect(await pulled.recorder.stop()).toMatchObject({ finalChunkPath: 'file-1' });
    await expect(pulled.recorder.stop()).rejects.toThrow('No recording is running.');
    // Before its first sound: no file.
    await pulled.recorder.start('panel', 'desk');
    pulled.tracks[1].end();
    await settle();
    expect(told.slice(2)).toEqual([['panel', { reason: 'deviceLost', empty: true }]]);
    await pulled.recorder.start('panel', 'desk');

    let room = 1;
    const full = studio({ save: async () => { if (room-- > 0) return 'first'; throw new Error('The browser has no room.'); } });
    const heard = watch(full);
    await full.recorder.start('panel', 'desk');
    full.hear(0, RATE);
    full.recorder.boundary(0.25e9);
    full.recorder.boundary(0.5e9);
    await settle();
    expect(heard).toEqual(['first', ['panel', { reason: 'noSpace', empty: false }]]);
    expect(full.tracks[0].stopped).toBe(true);
  });

  it('says where in the scene each take begins, and leaves it out when that is not known', async () => {
    const asked: unknown[] = [];
    const places = async (...from: (number | null)[]): Promise<unknown[]> => {
      // The markers may be moved between one pass and the next.
      const s = studio({ pass: (wrapped) => { asked.push(wrapped); const at = from.length > 1 ? from.shift()! : from[0]; return at === null ? null : { at: 0, from: at }; } });
      await s.recorder.start('panel', 'desk');
      s.hear(4800, 48000);
      s.recorder.boundary(0.5e9);
      s.hear(52800, 100);
      await s.recorder.stop();
      return s.events.map(({ take }) => [take.recorderSampleStart, take.deckPositionFrames]);
    };
    expect(await places(0)).toEqual([[0, 0], [24000, 0]]);
    // The pass that plays, then the one that began at the wrap.
    expect(asked).toEqual([undefined, 0.5]);
    expect(await places(2, 4)).toEqual([[0, 2 * RATE], [24000, 4 * RATE]]);
    // Playback stopped just after the wrap: the last place holds.
    expect(await places(2, null)).toEqual([[0, 2 * RATE], [24000, 2 * RATE]]);
    expect(await places(null)).toEqual([[0, undefined], [19200, undefined]]);
  });

  it('is not cut by a wrap from before its first frame, told before or after the first sound', async () => {
    const s = studio({ pass: () => ({ at: 1, from: 2 }) });
    await s.recorder.start('panel', 'desk');
    s.recorder.boundary(0.5e9);
    s.hear(52_800, RATE);
    s.recorder.boundary(0.9e9);
    s.recorder.boundary(1e9);
    // This one lies in it, though it is told late.
    s.recorder.boundary(1.5e9);
    await s.recorder.stop();
    expect(s.events.map(({ take }) => [take.recorderSampleStart, take.recorderSampleEnd, take.deckPositionFrames]))
      .toEqual([[0, 0.5 * RATE, 2 * RATE], [0.5 * RATE, 52_800, 2 * RATE]]);
  });

  it('does not start on a microphone that went while it was opened', async () => {
    const s = studio();
    const { getUserMedia } = s.media;
    s.media.getUserMedia = async (wanted) => { const stream = await getUserMedia(wanted); queueMicrotask(() => s.tracks[0].end()); return stream; };
    await expect(s.recorder.start('panel', 'desk')).rejects.toThrow('The microphone was disconnected.');
    s.media.getUserMedia = getUserMedia;
    await s.recorder.start('panel', 'desk');
    s.hear(0, 10);
    expect(await s.recorder.stop()).toMatchObject({ finalChunkPath: 'file-1' });
  });

  it('names an input that is gone, and tells the page when one comes or goes', async () => {
    const { recorder, setInputs } = studio();
    await recorder.chooseInput('desk');
    const told = jest.fn();
    recorder.onInputChanged(told);
    expect(await recorder.currentInput()).toMatchObject({ deviceId: 'desk', label: 'Desk' });
    setInputs([{ kind: 'audioinput', deviceId: '', label: '' }]);
    expect(told).toHaveBeenCalledWith('desk');
    await expect(recorder.currentInput()).rejects.toThrow('is not connected');
    expect(await recorder.inputs()).toEqual([{ deviceId: 'default', label: 'Microphone', isDefault: true, channelCount: 1 }]);
  });

  it('takes the latency from the browser until one is set by hand', async () => {
    const { recorder, hear } = studio();
    await recorder.chooseInput('desk');
    await recorder.start('recorder');
    hear(0, 10);
    await recorder.stop();
    // The panel asks after the take, when the microphone is closed again: 20 ms out and 5 ms in.
    expect(recorder.latencySamples()).toBe(1200);
    recorder.setLatencySamples(300.4);
    expect(recorder.latencySamples()).toBe(300);
    expect(() => recorder.setLatencySamples(NaN)).toThrow();
  });

  it('says whether the browser has told its delay: it says 0 while the sound has only just begun', () => {
    const { recorder, ctx } = studio();
    ctx.outputLatency = 0;
    expect([recorder.latencySamples(), recorder.latencyKnown()]).toEqual([480, false]);
    ctx.outputLatency = 0.25;
    expect([recorder.latencySamples(), recorder.latencyKnown()]).toEqual([12000, true]);
    ctx.outputLatency = 0;
    recorder.setLatencySamples(300);
    expect(recorder.latencyKnown()).toBe(true);
  });
});

describe('a take whose scene starts only when the microphone is open', () => {
  const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

  it('has the microphone that was opened for it', async () => {
    const s = studio();
    expect(await s.recorder.prepare('desk')).toEqual({ active: true });
    await pass(8000);
    expect(s.tracks.map((t) => t.stopped)).toEqual([false]);
    await s.recorder.start('panel', 'desk');
    await pass(20_000);
    s.hear(0, 480);
    await expect(s.recorder.stop()).resolves.toMatchObject({ finalChunkPath: 'file-1' });
    expect(s.opened).toEqual(['desk']);
  });

  it('gives it back when the scene did not start: that is no failure, and leaves no file', async () => {
    const s = studio();
    await s.recorder.prepare('desk');
    await expect(s.recorder.stop()).resolves.toEqual({ finalChunkPath: '', durationMs: 0 });
    await pass(3000);
    expect([s.tracks.map((t) => t.stopped), s.saved]).toEqual([[true], []]);
    await expect(s.recorder.stop()).rejects.toThrow('No recording is running.');
  });

  it('that never comes leaves the microphone open for ten seconds', async () => {
    const s = studio();
    await s.recorder.prepare('desk');
    await pass(9000);
    expect(s.tracks[0].stopped).toBe(false);
    await pass(3000);
    expect(s.tracks[0].stopped).toBe(true);
  });

  it('is refused when the microphone is not open after a second, and one that opens later is closed', async () => {
    const s = studio();
    s.opensAfter(1500);
    const answer = s.recorder.prepare('desk');
    await pass(1000);
    expect(await answer).toEqual({ active: false, reason: expect.stringMatching(/^The microphone was not open after a second\. /) });
    await pass(5000);
    expect(s.tracks.map((t) => t.stopped)).toEqual([true]);
  });

  it('is refused in words: no microphone chosen, one the browser forbids, a recording that runs', async () => {
    const s = studio();
    expect(await s.recorder.prepare()).toEqual({ active: false, reason: expect.stringContaining('No microphone is chosen.') });
    s.refuse('NotAllowedError');
    expect(await s.recorder.prepare('desk')).toEqual({ active: false, reason: expect.stringContaining('does not let this page use the microphone') });
    const other = studio();
    await other.recorder.start('panel', 'desk');
    expect(await other.recorder.prepare('desk')).toEqual({ active: false, reason: 'A recording is already running.' });
  });
});
