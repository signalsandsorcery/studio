import { BrowserMixer } from '../browserMixer';
import { addPanelFx, type PanelFx } from '../browserPanelFx';

/** Just enough of an audio graph to follow a path and add up its delays. */
class Node {
  outs: Node[] = [];
  gain = { value: 1, setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined, cancelScheduledValues: () => undefined };
  delayTime = { value: 0 };
  threshold = { value: 0 }; knee = { value: 0 }; ratio = { value: 0 }; attack = { value: 0 }; release = { value: 0 };
  constructor(readonly lookahead = 0) {}
  connect(to: Node): Node { this.outs.push(to); return to; }
  disconnect(to?: Node): void { this.outs = to ? this.outs.filter((one) => one !== to) : []; }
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
