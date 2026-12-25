/**
 * @jest-environment node
 *
 * The file that carries sound to the effects' program and back (public/fx-rack/worklet.js), with a program made here
 * in place of the real one: this test is about the carrying. The program has its own tests (sas-fx-rack), and a
 * browser test hears both together (tests/e2e-web/rack-effects.spec.ts).
 */
import { readFileSync } from 'fs';
import { join } from 'path';

type Data = { ready?: boolean; ms?: number; compiled?: number; grew?: number; problem?: string };
type Processor = { port: { onmessage: (event: { data: unknown }) => void }; process(input: Float32Array[][], output: Float32Array[][]): boolean };

/** A program that doubles the left side and halves the right, and writes down what it is asked. */
function fake(options: { refuses?: boolean; racks?: number; kept?: number } = {}) {
  const calls: string[] = [];
  let memory = { buffer: new ArrayBuffer(64 * 1024) };
  let racks = 0;
  const exports = {
    get memory() { return memory; },
    fx_start: (rate: number) => { calls.push(`start ${rate}`); return options.refuses ? 0 : 1; },
    fx_buffer: (side: number) => 1024 + side * 4096,
    fx_rack_new: () => { racks += 1; return racks > (options.racks ?? 9) ? 0 : racks; },
    fx_rack_drop: (rack: number) => { calls.push(`drop ${rack}`); },
    fx_insert: (rack: number, at: number, kind: number) => {
      calls.push(`insert ${rack} ${at} ${kind}`);
      // A delay takes memory that was kept for it, and when none is left the memory grows.
      if (kind === 0 && options.kept !== undefined) {
        if (options.kept > 0) options.kept -= 1;
        else grow();
      }
      return 1;
    },
    fx_bypass: (rack: number, at: number, bypass: number) => { calls.push(`bypass ${rack} ${at} ${Number(bypass)}`); return 1; },
    fx_set: (rack: number, at: number, knob: number, value: number) => { calls.push(`set ${rack} ${at} ${knob} ${value}`); return 1; },
    fx_process: (rack: number, frames: number) => {
      calls.push(`process ${rack} ${frames}`);
      const left = new Float32Array(memory.buffer, 1024, frames);
      const right = new Float32Array(memory.buffer, 1024 + 4096, frames);
      for (let i = 0; i < frames; i += 1) { left[i] *= 2; right[i] *= 0.5; }
    },
  };
  /** The memory grows, as when a delay is made: what was in it is in the new one. */
  function grow(): void {
    const next = new ArrayBuffer(memory.buffer.byteLength * 2);
    new Uint8Array(next).set(new Uint8Array(memory.buffer));
    memory = { buffer: next };
  }
  return { exports, calls, grow };
}

/** The file loaded once, as an audio context loads it: every node made from it shares what it holds. */
function scope(program: ReturnType<typeof fake>, rate = 48_000) {
  let Made: (new (options: unknown) => Processor) | undefined;
  const heard: Data[] = [];
  class Base { port = { onmessage: (): void => {}, postMessage: (data: Data) => { heard.push(data); } }; }
  /** Every module that is made in this scope was compiled on the sound's thread, and is written down. */
  class Module { constructor(readonly bytes: unknown) { program.calls.push(`module ${String(bytes)}`); } }
  const wasm = {
    Module,
    Instance: class { exports = program.exports; constructor(module: unknown) { if (!(module instanceof Module)) throw Error('not a module'); } },
  };
  const code = readFileSync(join(__dirname, '../../../../public/fx-rack/worklet.js'), 'utf8');
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', 'WebAssembly', code)(
    Base, (name: string, c: typeof Made) => { if (name === 'fx-rack') Made = c; }, rate, wasm);
  /** A module as the page hands it over: compiled elsewhere, so nothing is written down for it. */
  const compiled = (): unknown => Object.create(Module.prototype);
  return { node: (options: unknown): Processor => new Made!({ processorOptions: options }), heard, compiled };
}

const block = (value: number, frames = 128): Float32Array => new Float32Array(frames).fill(value);
function through(node: Processor, input: Float32Array[]): [number, number, boolean] {
  const out = [block(9), block(9)];
  const open = node.process([input], [out]);
  return [out[0][5], out[1][5], open];
}
const delay = { kind: 0, bypass: false, values: [250, 0.5] };
const tremolo = { kind: 4, bypass: true, values: [5] };

it('before the program is here a node lets the sound pass as it came, and says why', () => {
  const { node, heard } = scope(fake());
  const early = node({ fx: [delay] });
  expect(heard).toEqual([{ problem: 'the effects have not been loaded' }]);
  expect(through(early, [block(0.25), block(0.5)])).toEqual([0.25, 0.5, true]);
});

it('the first node with the bytes starts the program once, at the context\'s rate, for every node after it', () => {
  const program = fake();
  const { node, heard } = scope(program, 44_100);
  node({ wasm: 'bytes' });
  node({ wasm: 'bytes again' });
  node({});
  expect(program.calls.filter((call) => /module|start/.test(call))).toEqual(['module bytes', 'start 44100']);
  // Each says how long it was made for, in milliseconds of the sound's thread, and what it compiled there: the bytes.
  expect(heard).toEqual([1, 0, 0].map((compiled) => ({ ready: true, ms: expect.any(Number), compiled, grew: expect.any(Number) })));
  expect(heard.every(({ ms }) => ms! >= 0 && ms! < 1000)).toBe(true);
});

it('compiles nothing on the sound\'s thread when the page hands the compiled module over', () => {
  const program = fake();
  const { node, heard, compiled } = scope(program);
  node({ module: compiled(), fx: [delay] });
  node({ fx: [tremolo] });
  expect(program.calls.filter((call) => /module|start/.test(call))).toEqual(['start 48000']);
  expect(heard.map((answer) => answer.compiled)).toEqual([0, 0]);
  // The module is the first choice where both are given.
  const both = scope(fake());
  both.node({ module: both.compiled(), wasm: 'bytes' });
  expect(both.heard[0].compiled).toBe(0);
});

it('says by how many bytes the memory grew while a node was made: nothing while delays find memory kept for them', () => {
  const program = fake({ kept: 2 });
  const { node, heard, compiled } = scope(program);
  // The first node brings the program, and with it all of its memory.
  node({ module: compiled() });
  node({ fx: [delay, tremolo] });
  node({ fx: [tremolo, delay] });
  node({ fx: [delay] });
  node({ fx: [tremolo] });
  expect(heard.map((answer) => answer.grew)).toEqual([64 * 1024, 0, 0, 64 * 1024, 0]);
});

it('a node puts its effects in, in order, with every knob, before its first block', () => {
  const program = fake();
  const { node } = scope(program);
  node({ wasm: 'bytes', fx: [delay, tremolo] });
  expect(program.calls.slice(2)).toEqual([
    'insert 1 0 0', 'insert 1 1 4', 'bypass 1 0 0', 'set 1 0 0 250', 'set 1 0 1 0.5', 'bypass 1 1 1', 'set 1 1 0 5',
  ]);
});

it('carries both sides to the program and back, each node through its own rack', () => {
  const program = fake();
  const { node } = scope(program);
  const first = node({ wasm: 'bytes' });
  const second = node({});
  expect(through(first, [block(0.25), block(0.5)])).toEqual([0.5, 0.25, true]);
  expect(through(second, [block(0.1), block(0.2)])).toEqual([Math.fround(0.2), Math.fround(0.1), true]);
  expect(program.calls.slice(-2)).toEqual(['process 1 128', 'process 2 128']);
});

it('gives one side to both, and silence when nothing is connected: a delay still rings out', () => {
  const program = fake();
  const { node } = scope(program);
  const made = node({ wasm: 'bytes' });
  expect(through(made, [block(0.25)])).toEqual([0.5, 0.125, true]);
  expect(through(made, [])).toEqual([0, 0, true]);
  expect(program.calls.at(-1)).toBe('process 1 128');
});

it('finds its place again after the program\'s memory has grown, and takes a block of another length', () => {
  const program = fake();
  const { node } = scope(program);
  const made = node({ wasm: 'bytes' });
  expect(through(made, [block(0.25), block(0.5)])).toEqual([0.5, 0.25, true]);
  program.grow();
  expect(through(made, [block(0.25), block(0.5)])).toEqual([0.5, 0.25, true]);
  const out = [block(9, 64), block(9, 64)];
  made.process([[block(1, 64), block(1, 64)]], [out]);
  expect([out[0][63], out[1][63], program.calls.at(-1)]).toEqual([2, 0.5, 'process 1 64']);
});

it('sends a block that is longer than the program\'s buffers through in parts, each to its place', () => {
  const program = fake();
  const { node } = scope(program);
  const made = node({ wasm: 'bytes' });
  const ramp = (frames: number): Float32Array => Float32Array.from({ length: frames }, (_, i) => i / 4096);
  const out = [block(9, 2500), block(9, 2500)];
  made.process([[ramp(2500), ramp(2500)]], [out]);
  expect(program.calls.slice(-3)).toEqual(['process 1 1024', 'process 1 1024', 'process 1 452']);
  for (const frame of [0, 1023, 1024, 2047, 2048, 2499]) {
    expect([frame, out[0][frame], out[1][frame]]).toEqual([frame, (frame / 4096) * 2, (frame / 4096) * 0.5]);
  }
});

it('takes new values and a switch by message, and ends by one', () => {
  const program = fake();
  const { node } = scope(program);
  const made = node({ wasm: 'bytes', fx: [delay] });
  program.calls.length = 0;
  made.port.onmessage({ data: { fx: [{ bypass: true, values: [300, 0.6] }] } });
  expect(program.calls).toEqual(['bypass 1 0 1', 'set 1 0 0 300', 'set 1 0 1 0.6']);
  made.port.onmessage({ data: { close: true } });
  expect(program.calls.at(-1)).toBe('drop 1');
  expect(through(made, [block(0.25), block(0.5)])[2]).toBe(false);
  // A message after the end reaches no rack.
  program.calls.length = 0;
  made.port.onmessage({ data: { fx: [{ bypass: false, values: [1] }] } });
  expect(program.calls).toEqual([]);
});

it('says so when the program does not start or has no room, and lets the sound pass', () => {
  const refused = scope(fake({ refuses: true }), 4_000);
  const quiet = refused.node({ wasm: 'bytes' });
  expect(refused.heard).toEqual([{ problem: 'the effects do not run at 4000 Hz' }]);
  expect(through(quiet, [block(0.25), block(0.5)])).toEqual([0.25, 0.5, true]);

  const full = scope(fake({ racks: 1 }));
  full.node({ wasm: 'bytes' });
  const over = full.node({ fx: [delay] });
  expect(full.heard[1]).toEqual({ problem: 'there is no room for one more chain of effects' });
  expect(through(over, [block(0.25), block(0.5)])).toEqual([0.25, 0.5, true]);
});
