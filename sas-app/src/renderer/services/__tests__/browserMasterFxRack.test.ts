/** The master's listening chain is played like a track's: by the rack, and its controls are the page's. The audio graph and the rack are stand-ins. */
import { BrowserMasterFxStore } from '../browserMasterFx';
import type { RackFx } from '../browserPanelFx';

class Node {
  outs: Node[] = [];
  gain = { value: 1, setValueAtTime: () => undefined, cancelScheduledValues: () => undefined, linearRampToValueAtTime: () => undefined };
  threshold = { value: 0 }; knee = { value: 0 }; ratio = { value: 0 }; attack = { value: 0 }; release = { value: 0 };
  constructor(readonly name = 'gain') {}
  connect(to: Node): Node { this.outs.push(to); return to; }
  disconnect(to?: Node): void { this.outs = to ? this.outs.filter((one) => one !== to) : []; }
}
const sent: unknown[] = [];
const made: (readonly RackFx[])[] = [];
jest.mock('../browserFxRack', () => ({
  fxRackReady: () => true, loadFxRack: async () => undefined, tellFxMissing: () => undefined, fxHeard: () => undefined,
  fxRackNode: (_: unknown, fx: readonly RackFx[]) => { made.push(fx); return Object.assign(new Node('rack'), { port: { postMessage: (data: unknown) => { sent.push(data); } } }); },
}));
const paths = (from: Node, to: Node): string[] => from === to ? [''] : from.outs.flatMap((next) => paths(next, to).map((rest) => (from.name === 'gain' ? rest : `${from.name} ${rest}`.trim())));

let kept: Map<string, string>; let store: BrowserMasterFxStore; let source: Node; let out: Node;
const open = (): BrowserMasterFxStore => new BrowserMasterFxStore({ getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, value), removeItem: (key) => void kept.delete(key) });
const attach = (): void => store.attachAudioContext({ sampleRate: 48000, currentTime: 0, createGain: () => new Node(), createDynamicsCompressor: () => new Node('compressor') } as unknown as BaseAudioContext, source as unknown as AudioNode, out as unknown as AudioNode);
beforeEach(() => {
  jest.useFakeTimers();
  sent.length = made.length = 0;
  kept = new Map(); store = open(); source = new Node(); out = new Node('out');
});
afterEach(() => jest.useRealTimers());

it('a limiter on the master is the rack\'s, and a turned knob is a message to it: it is heard, saved, and needs no new node', async () => {
  attach();
  expect(paths(source, out)).toEqual(['']);
  expect(store.loadFx('web-limiter-2').success).toBe(true);
  jest.advanceTimersByTime(1000);
  expect(paths(source, out)).toEqual(['rack']);
  expect(made).toEqual([[{ kind: 7, bypass: false, values: [-1, 60] }]]);
  expect(store.getStatus().latencySamples).toBe(240); // 5 ms
  const controls = store.editorOf(0, () => 120)!;
  expect(await controls.set('ceilingDb', -6)).toBe(true);
  jest.advanceTimersByTime(1000);
  expect([made.length, sent]).toEqual([1, [{ fx: [{ kind: 7, bypass: false, values: [-6, 60] }] }]]);
  expect(controls.read()?.params.ceilingDb).toBe(-6);
  expect(open().listFx().fx[0]).toMatchObject({ pluginId: 'web-limiter-2', name: 'Limiter', params: { ceilingDb: -6 } });
  store.detachAudioContext();
  expect(paths(source, out)).toEqual([]);
});

it('a limiter saved before keeps its sound until its owner takes the new one, which has what was set', async () => {
  kept.set('sas_browser_master_fx::v1', JSON.stringify({ version: 1, fx: [{ index: 0, id: 'web-limiter', pluginId: 'web-limiter', name: 'Web Audio Brickwall Limiter', enabled: true, params: { ceilingDb: -3, releaseMs: 90 } }] }));
  store = open();
  attach();
  expect(paths(source, out)).toEqual(['compressor']);
  const controls = store.editorOf(0, () => 120)!;
  expect(await controls.renew()).toBe(true);
  jest.advanceTimersByTime(1000);
  expect(paths(source, out)).toEqual(['rack']);
  expect(controls.read()).toMatchObject({ pluginId: 'web-limiter-2', params: { ceilingDb: -3, releaseMs: 90 } });
  // Where the new one is in the chain already, it stays as it is.
  store.loadFx('web-limiter');
  expect(await store.editorOf('web-limiter', () => 120)!.renew()).toBe(true);
  expect(store.listFx().fx.map(({ pluginId, params }) => [pluginId, params.ceilingDb])).toEqual([['web-limiter-2', -3]]);
});

it('an effect of a newer Lab stays in the chain, says that it is not available, and is not heard', () => {
  kept.set('sas_browser_master_fx::v1', JSON.stringify({ version: 1, fx: [{ pluginId: 'web-limiter-9', enabled: true, params: { x: 1 } }] }));
  store = open();
  attach();
  expect(paths(source, out)).toEqual(['']);
  expect(store.getStatus()).toMatchObject({ active: false, fxCount: 1 });
  store.loadFx('web-reverb-2');
  expect(open().listFx().fx.map(({ name }) => name)).toEqual(['web-limiter-9 (not available in this version)', 'Reverb']);
});

it('an effect of a newer Lab keeps its values through every change beside it, a copy of the chain and a new start, and has nothing to renew', async () => {
  const unknown = { pluginId: 'web-limiter-9', enabled: true, params: { ceilingDb: -3.25, lookMs: 7 } };
  kept.set('sas_browser_master_fx::v1', JSON.stringify({ version: 1, fx: [unknown, { pluginId: 'web-equalizer', enabled: true, params: {} }] }));
  store = open();
  const now = (from = open()): unknown => from.captureState().fx.find(({ pluginId }) => pluginId === 'web-limiter-9');
  await store.editorOf('web-equalizer', () => 120)!.set('lowDb', 3);
  store.loadFx('web-reverb-2');
  store.moveFx('web-limiter-9', 2);
  store.setFxEnabled('web-limiter-9', false);
  store.removeFx('web-equalizer');
  expect(now()).toMatchObject({ ...unknown, enabled: false });
  const controls = store.editorOf('web-limiter-9', () => 120)!;
  expect([await controls.renew(), await controls.set('ceilingDb', -1)]).toEqual([false, false]);
  const copy = JSON.parse(JSON.stringify(store.captureState())) as unknown;
  store.removeFx('web-limiter-9');
  expect(store.applyPersisted(copy)).toMatchObject({ success: true, missing: ['web-limiter-9'] });
  expect(now()).toMatchObject({ ...unknown, enabled: false });
});
