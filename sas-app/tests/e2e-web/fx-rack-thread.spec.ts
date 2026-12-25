/**
 * What the effects' program costs the sound's own thread when it starts and when a chain is made, counted in a real
 * browser. That thread plays every sound of the page, and while it compiles a program or asks the browser for memory
 * it plays nothing: long enough, that is a gap.
 *
 * Nothing is timed here. A new node of the program says what it did (public/fx-rack/worklet.js): how many programs it
 * compiled, and by how many bytes the program's memory grew while it was made.
 *
 * This file needs no Studio page: it serves the worklet and the program itself, and its audio context renders into
 * memory, so no sound device is opened. No microphone and no MIDI device either: both doors are the test's own before
 * the page's first script, and each test looks before it does anything.
 */
import { readFile } from 'fs/promises';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { join } from 'path';
import { test, expect, type Page } from '@playwright/test';

const RACK = join(__dirname, '../../public/fx-rack');
const FILES: Record<string, [string, string]> = {
  '/worklet.js': ['text/javascript', 'worklet.js'],
  '/fx_rack.wasm': ['application/wasm', 'fx_rack.wasm'],
};
/** What a new node answered: the two counts, or what went wrong. */
type Answer = { compiled?: number; grew?: number; problem?: string; refused?: string; processorerror?: boolean } | null;

let server: Server;
let address = '';

test.beforeAll(async () => {
  server = createServer((ask, answer) => {
    const file = FILES[(ask.url ?? '').split('?')[0]];
    if (!file) {
      answer.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>The effects alone</title>');
      return;
    }
    readFile(join(RACK, file[1])).then(
      (bytes) => answer.writeHead(200, { 'content-type': file[0] }).end(bytes),
      () => answer.writeHead(404).end(),
    );
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
test.afterAll(async () => {
  await new Promise((closed) => server.close(closed));
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const refuse = Object.assign(() => Promise.reject(new DOMException('not in a test', 'NotAllowedError')), { ours: true });
    Object.defineProperty(navigator, 'requestMIDIAccess', { value: refuse, configurable: true });
    if (typeof MediaDevices !== 'undefined') Object.defineProperty(MediaDevices.prototype, 'getUserMedia', { value: refuse, configurable: true });
  });
  await page.goto(address);
  const foreign = await page.evaluate(() => {
    const ours = (door: unknown): boolean => (door as { ours?: boolean } | undefined)?.ours === true;
    return !ours(navigator.requestMIDIAccess) || !(navigator.mediaDevices === undefined || ours(navigator.mediaDevices.getUserMedia));
  });
  if (foreign) throw new Error('The doors to MIDI and to the microphone are not the test\'s own. Stopped before anything was done.');
});

/**
 * One audio context that renders into memory. Its first node is given the program, compiled by the page (`module`)
 * or as bytes; after it comes one node for each chain, a chain being the kinds of its effects (0 is a delay, 4 a
 * tremolo). Returns what each node answered, in the order they were made.
 */
function answers(page: Page, how: 'module' | 'bytes', chains: number[][]): Promise<Answer[]> {
  return page.evaluate(async ([given, kinds]) => {
    const bytes = await (await fetch('/fx_rack.wasm')).arrayBuffer();
    const first = given === 'module' ? { module: await WebAssembly.compile(bytes) } : { wasm: bytes };
    const ctx = new OfflineAudioContext(2, 4800, 48000);
    await ctx.audioWorklet.addModule('/worklet.js');
    const heard: Answer[] = [];
    const make = (processorOptions: object): void => {
      const at = heard.push(null) - 1;
      let node: AudioWorkletNode;
      try {
        node = new AudioWorkletNode(ctx, 'fx-rack', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], processorOptions });
      } catch (error) {
        heard[at] = { refused: (error as Error).name };
        return;
      }
      node.port.onmessage = ({ data }: MessageEvent<{ ready?: boolean; compiled?: number; grew?: number; problem?: string }>) => {
        heard[at] = data.ready ? { compiled: data.compiled, grew: data.grew } : { problem: data.problem };
      };
      node.onprocessorerror = () => { heard[at] = { processorerror: true }; };
      node.connect(ctx.destination);
    };
    make(first);
    for (const chain of kinds) make({ fx: chain.map((kind) => ({ kind, bypass: false, values: [] })) });
    await ctx.startRendering();
    // The answers come as messages: after the rendering, a moment for the last of them.
    await new Promise((later) => setTimeout(later, 300));
    return heard;
  }, [how, chains] as const);
}

const DELAY = 0;
const TREMOLO = 4;

test('a program that the page compiled is only started on the sound\'s thread: nothing is compiled there', async ({ page }) => {
  const handed = await answers(page, 'module', [[DELAY], [TREMOLO]]);
  expect(handed.map((answer) => answer?.compiled)).toEqual([0, 0, 0]);
  // The other way, for a browser that cannot hand a module over: the first node compiles the bytes, there.
  const brought = await answers(page, 'bytes', [[DELAY], [TREMOLO]]);
  expect(brought.map((answer) => answer?.compiled)).toEqual([1, 0, 0]);
});

test('four delays find memory that the start kept for them, and each one more asks the browser while its node is made', async ({ page }) => {
  // Six delays in seven chains. A delay holds 3 s of sound for each side: 1,152,000 bytes at 48 kHz.
  const chains = [[DELAY], [DELAY, TREMOLO], [TREMOLO, DELAY], [DELAY], [DELAY], [TREMOLO], [DELAY]];
  const grew = (await answers(page, 'module', chains)).map((answer) => answer?.grew);
  // The start takes all it needs at once: its own memory and that of four delays.
  expect(grew[0]).toBeGreaterThan(4 * 1_152_000);
  expect(grew.slice(1, 5)).toEqual([0, 0, 0, 0]);
  // The fifth and the sixth delay: this is the growth that still happens on the sound's thread. A chain of other
  // effects between them asks for nothing.
  expect(grew[5]).toBeGreaterThanOrEqual(1_152_000);
  expect(grew[6]).toBe(0);
  expect(grew[7]).toBeGreaterThanOrEqual(1_152_000);
});
