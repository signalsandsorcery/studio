/**
 * A chain with an effect that the rack plays: the rack's node stays while knobs turn. The audio graph and the rack's
 * loader are stand-ins here; a browser test hears the real ones (tests/e2e-web/rack-effects.spec.ts).
 */
import { BrowserFxInsert } from '../browserFxInsert';
import { BrowserMixer } from '../browserMixer';
import { addPanelFx, enablePanelFx, movePanelFx, setPanelFxParam, type PanelFx, type RackFx } from '../browserPanelFx';

/** Just enough of an audio graph to follow a path. */
class Node {
  outs: Node[] = [];
  ramps: number[] = [];
  gain = {
    value: 1, setValueAtTime: () => undefined, cancelScheduledValues: () => undefined,
    linearRampToValueAtTime: (value: number) => { this.ramps.push(value); },
  };
  delayTime = { value: 0 };
  threshold = { value: 0 }; knee = { value: 0 }; ratio = { value: 0 }; attack = { value: 0 }; release = { value: 0 };
  type = ''; frequency = { value: 0 }; Q = { value: 0 };
  constructor(readonly name = 'gain') {}
  connect(to: Node): Node { this.outs.push(to); return to; }
  disconnect(to?: Node): void { this.outs = to ? this.outs.filter((one) => one !== to) : []; }
}
class RackNode extends Node {
  messages: unknown[] = [];
  port = { postMessage: (data: unknown) => { this.messages.push(data); } };
  constructor(readonly made: readonly RackFx[]) { super('rack'); }
}

const rack = {
  ready: false,
  nodes: [] as RackNode[],
  asked: 0,
  told: 0,
  arrive: (): void => undefined,
  fail: (): void => undefined,
};
jest.mock('../browserFxRack', () => ({
  fxRackReady: () => rack.ready,
  loadFxRack: () => {
    rack.asked += 1;
    return new Promise<void>((resolve, reject) => {
      rack.arrive = () => { rack.ready = true; resolve(); };
      rack.fail = () => reject(Error('no connection'));
    });
  },
  fxRackNode: (_: unknown, fx: readonly RackFx[]) => {
    const node = new RackNode(fx);
    rack.nodes.push(node);
    return node;
  },
  tellFxMissing: () => { rack.told += 1; },
  fxHeard: () => undefined,
}));

const ctx = {
  sampleRate: 48000, currentTime: 0,
  createGain: () => new Node(), createDelay: () => new Node('delay'), createDynamicsCompressor: () => new Node('compressor'),
  createBiquadFilter: () => new Node('eq'),
};
/** The names of what the sound passes on each path from the insert to its end, without the plain gains. */
function paths(from: Node, to: Node): string[] {
  if (from === to) return [''];
  return from.outs.flatMap((next) => paths(next, to).map((rest) => (from.name === 'gain' ? rest : `${from.name} ${rest}`.trim())));
}
const chainOf = (...ids: string[]): PanelFx[] => ids.reduce<PanelFx[]>((chain, id) => addPanelFx(chain, id) as PanelFx[], []);

function insert() {
  const made = new BrowserFxInsert(ctx as unknown as BaseAudioContext);
  const out = new Node('out');
  made.routeTo(out as unknown as AudioNode);
  const heard = (): string[] => paths(made.input as unknown as Node, out);
  return { made, heard, out };
}
/** Past the fade and the pause between two builds. */
const settle = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  jest.advanceTimersByTime(1000);
};

beforeEach(() => {
  jest.useFakeTimers();
  Object.assign(rack, { ready: true, nodes: [], asked: 0, told: 0 });
  ctx.currentTime = 0;
});
afterEach(() => jest.useRealTimers());

describe('a chain with a delay', () => {
  it('has one node of the rack between Web Audio\'s effects, made with the delay\'s knobs', () => {
    const { made, heard } = insert();
    made.set(chainOf('web-compressor', 'web-delay', 'web-eq-3band'), 0);
    expect(heard()).toEqual(['compressor rack eq eq eq']);
    expect(rack.nodes[0].made).toEqual([{ kind: 0, bypass: false, values: [375, 0.35, 0.2, 0.3, 0] }]);
  });

  it('keeps that node while its knob turns: a turn is a message', async () => {
    const { made, heard } = insert();
    const chain = chainOf('web-delay');
    made.set(chain, 0);
    for (const feedback of [0.4, 0.5, 0.6]) made.set(setPanelFxParam(chain, 0, 'feedback', feedback) as PanelFx[], 0);
    await settle();
    expect(rack.nodes).toHaveLength(1);
    expect(heard()).toEqual(['rack']);
    expect(rack.nodes[0].messages).toEqual([0.4, 0.5, 0.6].map((feedback) => ({ fx: [{ kind: 0, bypass: false, values: [375, feedback, 0.2, 0.3, 0] }] })));
  });

  it('keeps that node while an effect beside it changes, moves to its other side, or is switched off', async () => {
    const { made, heard } = insert();
    const chain = chainOf('web-eq-3band', 'web-delay');
    made.set(chain, 0);
    made.set(setPanelFxParam(chain, 0, 'lowGainDb', 6) as PanelFx[], 0);
    await settle();
    made.set(movePanelFx(chain, 0, 1) as PanelFx[], 0);
    await settle();
    expect(heard()).toEqual(['rack eq eq eq']);
    made.set(enablePanelFx(chain, 0, false) as PanelFx[], 0);
    await settle();
    expect(rack.nodes).toHaveLength(1);
    expect(rack.nodes[0].messages).toEqual([]);
  });

  it('switches the delay off and on by a message: the rack fades it', async () => {
    const { made } = insert();
    const chain = chainOf('web-delay');
    made.set(chain, 0);
    made.set(enablePanelFx(chain, 0, false) as PanelFx[], 0);
    await settle();
    expect(rack.nodes).toHaveLength(1);
    expect(rack.nodes[0].messages).toEqual([{ fx: [{ kind: 0, bypass: true, values: [375, 0.35, 0.2, 0.3, 0] }] }]);
  });

  it('puts two of the rack\'s effects that follow each other into one node, and the wait at the end', () => {
    const { made, heard } = insert();
    made.set(chainOf('web-delay', 'web-tremolo', 'web-compressor', 'web-chorus'), 0.006);
    expect(heard()).toEqual(['rack compressor rack delay']);
    expect(rack.nodes.map((node) => node.made.map(({ kind }) => kind))).toEqual([[0, 4], [1]]);
  });

  it('builds anew, with a fade, when another effect of the rack comes: the old node is ended', async () => {
    const { made, heard } = insert();
    const chain = chainOf('web-delay');
    made.set(chain, 0);
    made.set(addPanelFx(chain, 'web-drive') as PanelFx[], 0);
    expect(heard()).toEqual(['rack', 'rack']);
    await settle();
    expect(heard()).toEqual(['rack']);
    expect(rack.nodes.map((node) => node.messages)).toEqual([[{ close: true }], []]);
    expect(rack.nodes[1].made.map(({ kind }) => kind)).toEqual([0, 3]);
  });

  it('ends its node when the path is closed, and takes apart what stood behind it', () => {
    const { made } = insert();
    made.set(chainOf('web-delay', 'web-compressor'), 0);
    const [behind] = rack.nodes[0].outs;
    expect(behind.outs).toHaveLength(1);
    made.close();
    expect(rack.nodes[0].messages).toEqual([{ close: true }]);
    expect(rack.nodes[0].outs).toEqual([]);
    expect(behind.outs).toEqual([]);
  });
});

describe('before the rack\'s program is here', () => {
  beforeEach(() => { rack.ready = false; });

  it('the rest of the chain plays, and the program is asked for once', () => {
    const { made, heard } = insert();
    const chain = chainOf('web-compressor', 'web-delay');
    made.set(chain, 0);
    made.set(setPanelFxParam(chain, 1, 'mix', 0.5) as PanelFx[], 0);
    expect(heard()).toEqual(['compressor']);
    expect([rack.asked, rack.nodes.length]).toEqual([1, 0]);
  });

  it('a chain that has not played yet gets its delay at once, with no fade: a file starts with all its effects', async () => {
    const { made, heard, out } = insert();
    made.set(chainOf('web-compressor', 'web-delay'), 0);
    rack.arrive();
    await Promise.resolve();
    await Promise.resolve();
    expect(heard()).toEqual(['compressor rack']);
    const ends = (made.input as unknown as Node).outs.flatMap(function last(node: Node): Node[] { return node.outs.includes(out) ? [node] : node.outs.flatMap(last); });
    expect(ends.map((end) => [end.gain.value, end.ramps])).toEqual([[1, []]]);
  });

  it('a chain that plays fades its delay in', async () => {
    const { made, heard } = insert();
    made.set(chainOf('web-compressor', 'web-delay'), 0);
    ctx.currentTime = 2;
    rack.arrive();
    await Promise.resolve();
    await Promise.resolve();
    expect(heard().sort()).toEqual(['compressor', 'compressor rack']);
    await settle();
    expect(heard()).toEqual(['compressor rack']);
  });

  it('says once that it could not be loaded, and asks again at the next change', async () => {
    const { made, heard } = insert();
    const chain = chainOf('web-delay');
    made.set(chain, 0);
    rack.fail();
    await settle();
    expect([rack.told, rack.asked, heard()]).toEqual([1, 1, ['']]);
    made.set(chain, 0);
    expect(rack.asked).toBe(2);
    rack.arrive();
    await settle();
    expect(heard()).toEqual(['rack']);
  });

  it('a chain without such an effect asks for nothing', () => {
    const { made } = insert();
    made.set(chainOf('web-compressor', 'web-reverb'), 0);
    expect(rack.asked).toBe(0);
  });
});

describe('a mix that is made into a file', () => {
  const delay = chainOf('web-delay');
  const mixers: BrowserMixer[] = [];
  afterEach(() => { for (const mix of mixers.splice(0)) mix.dispose(); });
  function mixer(tracks: Record<string, PanelFx[]>, buses: Record<string, { fx: PanelFx[] }>): BrowserMixer {
    const mix = new BrowserMixer();
    mixers.push(mix);
    mix.attach(ctx as unknown as AudioContext, new Node('out') as unknown as AudioNode);
    mix.setTrackFx(new Map(Object.entries(tracks).map(([id, fx]) => [id, { pluginId: 'p', fx }])));
    mix.setBuses(buses);
    for (const id of Object.keys(tracks)) mix.trackInsert(id, 'live');
    return mix;
  }
  const answer = async (ready: Promise<boolean>): Promise<boolean | string> => {
    const first = await Promise.race([ready, Promise.resolve('waits')]);
    return first;
  };
  beforeEach(() => { rack.ready = false; });

  it('waits for nothing when no effect of the rack is in it', async () => {
    const mix = mixer({ a: chainOf('web-compressor') }, { p: { fx: chainOf('web-reverb') } });
    expect(await mix.effectsReady()).toBe(true);
    expect(rack.asked).toBe(0);
  });

  it.each([
    ['a track', { a: delay }, {}],
    ['a panel', { a: [] }, { p: { fx: delay } }],
  ])('waits for the program when %s has a delay, and learns whether it came', async (_, tracks, buses) => {
    const mix = mixer(tracks, buses);
    const ready = mix.effectsReady();
    expect(await answer(ready)).toBe('waits');
    rack.arrive();
    expect(await ready).toBe(true);
    const other = mixer(tracks, buses);
    rack.ready = false;
    const lost = other.effectsReady();
    rack.fail();
    expect(await lost).toBe(false);
  });

  it('asks for the program again when the connection is back', async () => {
    mixer({ a: delay }, {});
    rack.fail();
    await settle();
    const before = rack.asked;
    globalThis.dispatchEvent(new Event('online'));
    expect(rack.asked).toBe(before + 1);
  });
});
