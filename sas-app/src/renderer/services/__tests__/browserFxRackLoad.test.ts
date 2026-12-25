/**
 * Bringing the effects' program to an audio context (browserFxRack.ts). The network, the digest and the audio context
 * are stand-ins here.
 */
import pin from '../browserFxRack.pin.json';
import { FX_RACK_WORKLET } from '../browserWorklets';

const net = { digest: pin.sha256, ok: true, fetched: [] as string[], down: false };
jest.mock('../browserWavImport', () => ({ sha256Hex: async () => net.digest }));

type Answer = { ready?: boolean; problem?: string };
type Given = { module?: unknown; wasm?: ArrayBuffer };
/** A module that the page compiled: the bytes it was made from. */
class FakeModule { constructor(readonly from: ArrayBuffer) {} }
class FakeNode {
  static made: FakeNode[] = [];
  /** What the sound's thread answers a new node, or nothing. */
  static answer: Answer | null = { ready: true };
  /** What this browser does with a module that is handed over: takes it, refuses the node, loses it on the way, or fails in the worklet. */
  static module: 'arrives' | 'refused' | 'lost' | 'error' = 'arrives';
  sent: unknown[] = [];
  port = { onmessage: null as null | ((event: { data: Answer }) => void), postMessage: (data: unknown) => { this.sent.push(data); } };
  onprocessorerror: null | (() => void) = null;
  constructor(readonly ctx: unknown, readonly name: string, readonly options: AudioWorkletNodeOptions) {
    const given = (options.processorOptions ?? {}) as Given;
    const how = given.module ? FakeNode.module : 'arrives';
    if (how === 'refused') throw new DOMException('a module cannot be cloned', 'DataCloneError');
    FakeNode.made.push(this);
    const answer = how === 'lost' ? { problem: 'the effects have not been loaded' } : FakeNode.answer;
    if (how === 'error') setTimeout(() => this.onprocessorerror?.(), 5);
    else if (answer) setTimeout(() => this.port.onmessage?.({ data: answer }), 5);
  }
}
const given = (node: FakeNode): Given => node.options.processorOptions as Given;
const context = () => {
  const modules: string[] = [];
  return { modules, audioWorklet: { addModule: async (address: string) => { modules.push(address); } } };
};
const as = (ctx: unknown): BaseAudioContext => ctx as BaseAudioContext;

/** What the page compiled, and whether compiling fails. */
const compiles: ArrayBuffer[] & { fails?: boolean } = [];

/** The file under test, new for each test: it remembers what it fetched. */
let rack: typeof import('../browserFxRack');
const toasts: Array<{ title: string }> = [];
const onToast = (event: Event): void => { toasts.push((event as CustomEvent<{ title: string }>).detail); };

beforeEach(() => {
  jest.useFakeTimers();
  jest.resetModules();
  Object.assign(net, { digest: pin.sha256, ok: true, fetched: [], down: false });
  FakeNode.made = [];
  FakeNode.answer = { ready: true };
  FakeNode.module = 'arrives';
  compiles.length = 0;
  compiles.fails = false;
  toasts.length = 0;
  Object.assign(globalThis, {
    AudioWorkletNode: FakeNode,
    WebAssembly: {
      compile: async (bytes: ArrayBuffer) => {
        compiles.push(bytes);
        if (compiles.fails) throw Error('these bytes are no program');
        return new FakeModule(bytes);
      },
    },
    fetch: async (address: string) => {
      net.fetched.push(address);
      if (net.down) throw Error('no connection');
      return { ok: net.ok, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    },
  });
  if (!('timeout' in AbortSignal)) Object.assign(AbortSignal, { timeout: () => new AbortController().signal });
  window.addEventListener('sas:plugin-toast', onToast);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  rack = require('../browserFxRack') as typeof rack;
});
afterEach(() => {
  window.removeEventListener('sas:plugin-toast', onToast);
  jest.useRealTimers();
});

/** The promise's end, with the stand-in clock moved on. */
async function outcome(load: Promise<void>, ms = 20): Promise<string> {
  const end = load.then(() => 'ready', (error: Error) => error.message);
  await jest.advanceTimersByTimeAsync(ms);
  return end;
}

it('fetches the module by its digest, loads the worklet, and starts the program with a first node that it then ends', async () => {
  const ctx = context();
  expect(rack.fxRackReady(as(ctx))).toBe(false);
  expect(await outcome(rack.loadFxRack(as(ctx)))).toBe('ready');
  expect(net.fetched).toEqual([`/studio/fx-rack/fx_rack.wasm?v=${pin.sha256.slice(0, 12)}`]);
  expect(ctx.modules).toEqual([FX_RACK_WORKLET]);
  const [first] = FakeNode.made;
  expect(first.name).toBe('fx-rack');
  // The page compiled the bytes, once, and the node got the module and not the bytes: nothing is left to compile on
  // the sound's thread.
  expect(compiles.map((bytes) => [...new Uint8Array(bytes)])).toEqual([[1, 2, 3]]);
  expect(given(first)).toEqual({ module: new FakeModule(compiles[0]) });
  expect(first.sent).toEqual([{ close: true }]);
  expect(FakeNode.made).toHaveLength(1);
  expect(rack.fxRackReady(as(ctx))).toBe(true);
});

it.each([
  ['refuses a node that is given a module', 'refused', 1],
  ['loses the module on the way to the sound\'s thread', 'lost', 2],
  ['fails on the sound\'s thread with it', 'error', 2],
] as const)('gives the bytes to a browser that %s', async (_, how, nodes) => {
  const ctx = context();
  FakeNode.module = how;
  expect(await outcome(rack.loadFxRack(as(ctx)))).toBe('ready');
  expect(FakeNode.made).toHaveLength(nodes);
  expect([...new Uint8Array(given(FakeNode.made[nodes - 1]).wasm!)]).toEqual([1, 2, 3]);
  // The node that got no program is ended too: it would go on passing sound that nobody sends.
  expect(FakeNode.made.map((node) => node.sent)).toEqual(FakeNode.made.map(() => [{ close: true }]));
  expect(rack.fxRackReady(as(ctx))).toBe(true);
});

it('gives the bytes as they are when the page cannot compile them: the sound\'s thread says what is wrong', async () => {
  const ctx = context();
  compiles.fails = true;
  FakeNode.answer = { problem: 'WebAssembly.Module(): expected magic word' };
  expect(await outcome(rack.loadFxRack(as(ctx)))).toBe('WebAssembly.Module(): expected magic word');
  expect(FakeNode.made.map((node) => Object.keys(given(node)))).toEqual([['wasm']]);
});

it('does not try the bytes after trouble that they would have too', async () => {
  const ctx = context();
  FakeNode.answer = { problem: 'the effects do not run at 4000 Hz' };
  expect(await outcome(rack.loadFxRack(as(ctx)))).toBe('the effects do not run at 4000 Hz');
  expect(FakeNode.made).toHaveLength(1);
});

it('fetches and compiles ahead when asked, with no context and no node, and the start then fetches nothing more', async () => {
  rack.fetchFxRackAhead();
  rack.fetchFxRackAhead();
  await jest.advanceTimersByTimeAsync(20);
  expect([net.fetched.length, compiles.length, FakeNode.made.length]).toEqual([1, 1, 0]);
  const ctx = context();
  expect(await outcome(rack.loadFxRack(as(ctx)))).toBe('ready');
  expect([net.fetched.length, compiles.length, FakeNode.made.length]).toEqual([1, 1, 1]);
});

it('prepares a context without making a node, and the start then makes its node in the same turn', async () => {
  const ctx = context();
  await outcome(rack.prepareFxRack(as(ctx)));
  expect([net.fetched.length, compiles.length, ctx.modules.length, FakeNode.made.length]).toEqual([1, 1, 1, 0]);
  const starting = rack.loadFxRack(as(ctx));
  await Promise.resolve(); // no timer, no fetch: only the promise that is already kept
  await Promise.resolve();
  expect(FakeNode.made).toHaveLength(1);
  expect(await outcome(starting)).toBe('ready');
  expect([net.fetched.length, ctx.modules.length]).toEqual([1, 1]);
});

it('says nothing when it cannot fetch ahead: the start fetches again', async () => {
  net.down = true;
  rack.fetchFxRackAhead();
  await jest.advanceTimersByTimeAsync(20);
  expect([net.fetched.length, toasts.length]).toEqual([1, 0]);
  net.down = false;
  expect(await outcome(rack.loadFxRack(as(context())))).toBe('ready');
  expect(net.fetched).toHaveLength(2);
});

it('does it once for a context however often it is asked, and fetches once for the page', async () => {
  const ctx = context();
  const other = context();
  const loads = [rack.loadFxRack(as(ctx)), rack.loadFxRack(as(ctx)), rack.loadFxRack(as(other))];
  expect(loads[0]).toBe(loads[1]);
  expect(await outcome(Promise.all(loads).then(() => undefined))).toBe('ready');
  expect([net.fetched.length, ctx.modules.length, other.modules.length, FakeNode.made.length]).toEqual([1, 1, 1, 2]);
  expect(rack.fxRackReady(as(other))).toBe(true);
});

it.each([
  ['another file than this page was built with', { digest: 'f'.repeat(64) }, 'the effects of this page were not found'],
  ['an answer that is no file', { ok: false }, 'the effects of this page were not found'],
  ['no connection', { down: true }, 'no connection'],
])('refuses %s, and fetches again the next time', async (_, how, words) => {
  const ctx = context();
  Object.assign(net, how);
  expect(await outcome(rack.loadFxRack(as(ctx)))).toBe(words);
  expect([rack.fxRackReady(as(ctx)), FakeNode.made.length]).toEqual([false, 0]);
  Object.assign(net, { digest: pin.sha256, ok: true, down: false });
  expect(await outcome(rack.loadFxRack(as(ctx)))).toBe('ready');
  expect(net.fetched).toHaveLength(2);
});

it('is not ready when the program says that it did not start, or says nothing for ten seconds', async () => {
  const ctx = context();
  FakeNode.answer = { problem: 'the effects do not run at 4000 Hz' };
  expect(await outcome(rack.loadFxRack(as(ctx)))).toBe('the effects do not run at 4000 Hz');
  FakeNode.answer = null;
  const silent = rack.loadFxRack(as(ctx));
  expect(await Promise.race([outcome(silent, 9_000), 'still waiting'])).toBe('still waiting');
  expect(await outcome(silent, 1_100)).toBe('the effects did not start');
  expect(rack.fxRackReady(as(ctx))).toBe(false);
});

it('needs a browser with an AudioWorklet', async () => {
  expect(await outcome(rack.loadFxRack(as({})))).toBe('this browser has no AudioWorklet');
  expect(net.fetched).toEqual([]);
});

it('makes a node for both sides with the effects it is given', () => {
  const fx = [{ kind: 0, bypass: false, values: [375, 0.35, 0.2, 0.3, 0] }];
  const node = rack.fxRackNode(as(context()), fx) as unknown as FakeNode;
  expect(node.options).toEqual({
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', processorOptions: { fx },
  });
});

it('tells the musician once that the five effects are not heard, and again after they were', async () => {
  FakeNode.answer = { problem: 'there is no room for one more chain of effects' };
  rack.fxRackNode(as(context()), []);
  rack.fxRackNode(as(context()), []);
  await jest.advanceTimersByTimeAsync(20);
  expect(toasts.map(({ title }) => title)).toEqual(['Delay, Chorus, Filter, Drive and Tremolo are not heard']);
  rack.tellFxMissing();
  expect(toasts).toHaveLength(1);
  rack.fxHeard();
  rack.tellFxMissing();
  expect(toasts).toHaveLength(2);
});
