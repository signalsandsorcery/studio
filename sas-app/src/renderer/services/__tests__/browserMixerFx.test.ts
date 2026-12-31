import { BrowserFxInsert } from '../browserFxInsert';
import { BrowserMixer } from '../browserMixer';
import { addPanelFx, type PanelFx } from '../browserPanelFx';

/** Just enough of an audio graph to follow a path and add up its delays. */
class Node {
  /** Told after each step of a change: the sound's own thread can play between any two. */
  static changed = (): void => undefined;
  outs: Node[] = [];
  gain = { value: 1, setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined, cancelScheduledValues: () => undefined };
  delayTime = { value: 0 };
  threshold = { value: 0 }; knee = { value: 0 }; ratio = { value: 0 }; attack = { value: 0 }; release = { value: 0 };
  constructor(readonly lookahead = 0) {}
  connect(to: Node): Node { this.outs.push(to); Node.changed(); return to; }
  disconnect(to?: Node): void { this.outs = to ? this.outs.filter((one) => one !== to) : []; Node.changed(); }
}
const RATE = 48000;
const context = () => ({
  sampleRate: RATE, currentTime: 0,
  createGain: () => new Node(), createDelay: () => new Node(), createDynamicsCompressor: () => new Node(288 / RATE),
});
/** The delay of every path from `from` to `to`, in samples. */
const delays = (from: Node, to: Node): number[] => (from === to ? [0] : from.outs.flatMap((next) =>
  delays(next, to).map((rest) => rest + Math.round((from.delayTime.value + from.lookahead) * RATE))));

const compressor = addPanelFx([], 'web-compressor') as PanelFx[];

function mixer(tracks: Record<string, { pluginId: string; fx: PanelFx[] }>, buses: Record<string, unknown>) {
  jest.useFakeTimers();
  const mix = new BrowserMixer();
  const out = new Node();
  mix.attach(context() as unknown as AudioContext, out as unknown as AudioNode);
  mix.setTrackFx(new Map(Object.entries(tracks)));
  mix.setBuses(buses);
  const arrivals = (): Record<string, number[]> => {
    jest.advanceTimersByTime(1000);
    return Object.fromEntries(Object.entries(tracks).map(([id, { pluginId }]) => {
      const to = mix.trackInput(id, pluginId);
      const insert = mix.trackInsert(id, 'live');
      if (!to || !insert) throw new Error('no path');
      insert.routeTo(to);
      jest.advanceTimersByTime(1000);
      return [id, delays(insert.input as unknown as Node, out)];
    }));
  };
  arrivals();
  return { mix, arrivals };
}

describe('tracks beside a compressor', () => {
  afterEach(() => jest.useRealTimers());

  it('with no effect anywhere nothing waits', () => {
    expect(mixer({ a: { pluginId: 'p', fx: [] }, b: { pluginId: 'q', fx: [] } }, {}).arrivals()).toEqual({ a: [0], b: [0] });
  });

  it('arrive with it: on a track, on a panel, and on both', () => {
    const { arrivals } = mixer(
      { a: { pluginId: 'p', fx: compressor }, b: { pluginId: 'p', fx: [] }, c: { pluginId: 'q', fx: [] } }, { p: { fx: compressor } });
    expect(arrivals()).toEqual({ a: [576], b: [576], c: [576] });
  });

  it('stop waiting when it is switched off, and the replaced effects are closed', () => {
    const { mix, arrivals } = mixer({ a: { pluginId: 'p', fx: [] }, c: { pluginId: 'q', fx: [] } }, { p: { fx: compressor } });
    expect(arrivals()).toEqual({ a: [288], c: [288] });
    mix.setBuses({ p: { fx: [{ ...compressor[0], enabled: false }] } });
    expect(arrivals()).toEqual({ a: [0], c: [0] });
  });
});

describe('a delay that keeps to a note length', () => {
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

  it('is given its time again when the tempo changes, on a track and on a panel', () => {
    const delay = addPanelFx([], 'web-delay') as PanelFx[];
    const { mix } = mixer({ a: { pluginId: 'p', fx: delay } }, { p: { fx: delay } });
    const set = jest.spyOn(BrowserFxInsert.prototype, 'set').mockImplementation(() => undefined);
    mix.setTempo(90);
    const times = set.mock.calls.map(([fx]) => fx[0]?.params.timeMs);
    expect(times.length).toBeGreaterThan(1);
    expect(new Set(times)).toEqual(new Set([500]));
    set.mockClear();
    mix.setTempo(90);
    expect(set).not.toHaveBeenCalled();
  });
});

describe('an effect that comes or goes while the track sounds', () => {
  afterEach(() => { Node.changed = () => undefined; jest.useRealTimers(); });

  /** How often the sound gets from `from` to `to`, each way at the level it has now. */
  const level = (from: Node, to: Node): number => (from === to ? 1 : from.gain.value * from.outs.reduce((sum, next) => sum + level(next, to), 0));

  it.each<[string, PanelFx[], PanelFx[], number]>([
    ['the first effect', [], compressor, 0], ['the last effect', compressor, [], 0], ['a wait for a slower track', [], [], 0.01],
  ])('%s: at each step of the change the sound is heard once, as loud as before', (_, before, after, wait) => {
    jest.useFakeTimers();
    const insert = new BrowserFxInsert(context() as unknown as AudioContext);
    const [input, out] = [insert.input as unknown as Node, new Node()];
    insert.set(before, 0);
    insert.routeTo(out as unknown as AudioNode);
    jest.advanceTimersByTime(1000);
    const heard: number[] = [];
    Node.changed = () => { heard.push(level(input, out)); };
    insert.set(after, wait);
    expect(heard.length).toBeGreaterThan(1);
    expect(new Set(heard)).toEqual(new Set([1]));
  });
});
