/**
 * A chain with an effect that this version does not have: it makes no node, so it is not heard, and it costs nothing.
 * The audio graph is a stand-in.
 */
import { BrowserFxInsert } from '../browserFxInsert';
import { addPanelFx, type PanelFx } from '../browserPanelFx';

/** Just enough of an audio graph to follow a path. */
class Node {
  outs: Node[] = [];
  gain = { value: 1, setValueAtTime: () => undefined, cancelScheduledValues: () => undefined, linearRampToValueAtTime: () => undefined };
  delayTime = { value: 0 };
  threshold = { value: 0 }; knee = { value: 0 }; ratio = { value: 0 }; attack = { value: 0 }; release = { value: 0 };
  constructor(readonly name = 'gain') {}
  connect(to: Node): Node { this.outs.push(to); return to; }
  disconnect(to?: Node): void { this.outs = to ? this.outs.filter((one) => one !== to) : []; }
}
const ctx = { sampleRate: 48000, currentTime: 0, createGain: () => new Node(), createDelay: () => new Node('delay'), createDynamicsCompressor: () => new Node('compressor') };
/** The names of what the sound passes on each path from the insert to its end, without the plain gains. */
function paths(from: Node, to: Node): string[] {
  if (from === to) return [''];
  return from.outs.flatMap((next) => paths(next, to).map((rest) => (from.name === 'gain' ? rest : `${from.name} ${rest}`.trim())));
}
const compressor = addPanelFx([], 'web-compressor') as PanelFx[];
function insert() {
  const made = new BrowserFxInsert(ctx as unknown as BaseAudioContext);
  const out = new Node('out');
  made.routeTo(out as unknown as AudioNode);
  return { made, heard: (): string[] => paths(made.input as unknown as Node, out) };
}
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('an effect this version does not have', () => {
  const newer: PanelFx = { pluginId: 'web-shimmer-9', enabled: true, params: { size: 3 } };

  it('makes no node, and switching it changes nothing in the sound\'s path', () => {
    const { made, heard } = insert();
    made.set([...compressor, newer], 0);
    const before = (made.input as unknown as Node).outs.slice();
    expect(heard()).toEqual(['compressor']);
    made.set([...compressor, { ...newer, enabled: false }], 0);
    jest.advanceTimersByTime(1000);
    expect((made.input as unknown as Node).outs).toEqual(before);
  });

  it('alone, leaves the path as short as one with no effect', () => {
    const empty = insert();
    empty.made.set([], 0);
    const one = insert();
    one.made.set([newer], 0);
    const count = (node: Node): number => 1 + node.outs.reduce((sum, next) => sum + count(next), 0);
    expect(count(one.made.input as unknown as Node)).toBe(count(empty.made.input as unknown as Node));
  });
});
