// Delay, chorus, filter, drive and tremolo are not Web Audio's own nodes: a small program plays them (WebAssembly,
// built from ../../../../sas-fx-rack), inside the sound's own thread (public/fx-rack/worklet.js). This file brings the
// program to an audio context and makes its nodes.
//
// One program serves a whole context: every track's and every panel's chain. A mix made into a file has a context of
// its own, and so a program of its own, which is gone when the file is made.
//
// The page compiles the program and hands the compiled module to the sound's thread, which then only starts it:
// compiling there stops the sound for as long as it takes. A browser that cannot hand a module over gets the bytes.
import pin from './browserFxRack.pin.json';
import type { RackFx } from './browserPanelFx';
import { sha256Hex } from './browserWavImport';
import { FX_RACK_WORKLET, PAGE_HOME } from './browserWorklets';

/** The module this page was built with: the pinned one, or one that was built from the same source on another computer. */
const SHA256 = process.env.FX_RACK_SHA256 || pin.sha256;
const FETCH_MS = 60_000;
/** A program that has not started in this time will not. */
const START_MS = 10_000;
/** What a node answers that was given nothing to start the program from (public/fx-rack/worklet.js). */
const NOT_HERE = 'the effects have not been loaded';

const options = (processorOptions: object): AudioWorkletNodeOptions =>
  ({ numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', processorOptions });

/** The program as it goes to the sound's thread: its bytes, and the module compiled from them if that could be done. */
type Program = { wasm: ArrayBuffer; module: WebAssembly.Module | null };

/** Fetched and compiled once for the page, and again after a fetch that failed. */
let fetched: Promise<Program> | undefined;
function program(): Promise<Program> {
  if (fetched) return fetched;
  const fetching = (async () => {
    const reply = await fetch(`${PAGE_HOME}fx-rack/fx_rack.wasm?v=${SHA256.slice(0, 12)}`, { signal: AbortSignal.timeout(FETCH_MS) });
    const bytes = new Uint8Array(await reply.arrayBuffer());
    // The gateway answers a missing file with the app's page and status 200, so the digest is the check.
    if (!reply.ok || await sha256Hex(bytes) !== SHA256) throw Error('the effects of this page were not found');
    const wasm = bytes.buffer as ArrayBuffer;
    // Bytes that do not compile here go as they are: the sound's thread says what is wrong with them.
    const module = await Promise.resolve().then(() => WebAssembly.compile(wasm)).catch(() => null);
    return { wasm, module };
  })();
  fetched = fetching;
  fetching.catch(() => { if (fetched === fetching) fetched = undefined; });
  return fetching;
}

/**
 * Fetches and compiles the program ahead of its start, while the page has nothing else to do. The start then waits
 * for neither. If it cannot be fetched now nothing is said: the start fetches again, and says so if that fails too.
 */
export function fetchFxRackAhead(): void {
  if (typeof fetch === 'function') void program().catch(() => undefined);
}

const loading = new WeakMap<BaseAudioContext, Promise<void>>();
const ready = new WeakSet<BaseAudioContext>();

/** Whether this context can play the rack's effects now. */
export const fxRackReady = (ctx: BaseAudioContext): boolean => ready.has(ctx);

/** What a context needs before the program can start in it: the program on the page, and the worklet's script in the context. */
const brought = new WeakMap<BaseAudioContext, Promise<Program>>();
function bring(ctx: BaseAudioContext): Promise<Program> {
  const held = brought.get(ctx);
  if (held) return held;
  const bringing = (async () => {
    if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') throw Error('this browser has no AudioWorklet');
    const [fetched] = await Promise.all([program(), ctx.audioWorklet.addModule(FX_RACK_WORKLET)]);
    return fetched;
  })();
  brought.set(ctx, bringing);
  bringing.catch(() => { if (brought.get(ctx) === bringing) brought.delete(ctx); });
  return bringing;
}

/**
 * Everything before the start, for one context: the program fetched and compiled, the worklet's small script read. The
 * sound's thread reads that script and does nothing else. After this, loadFxRack makes its first node in the same turn
 * of the page, so one who looked that nothing plays can start the program before anything else happens.
 */
export const prepareFxRack = (ctx: BaseAudioContext): Promise<void> => bring(ctx).then(() => undefined);

/** Brings the program to a context: once, and again after it could not be brought. */
export function loadFxRack(ctx: BaseAudioContext): Promise<void> {
  const held = loading.get(ctx);
  if (held) return held;
  const load = (async () => {
    const { wasm, module } = await bring(ctx);
    // The first node starts the program for all that follow. It plays nothing and is closed when it has answered.
    const start = async (from: { module: WebAssembly.Module } | { wasm: ArrayBuffer }): Promise<void> => {
      let first: AudioWorkletNode;
      // A browser that cannot hand a module over refuses here, or tells the node that nothing arrived.
      try { first = new AudioWorkletNode(ctx, 'fx-rack', options(from)); } catch { throw Error(NOT_HERE); }
      try {
        await new Promise<void>((resolve, reject) => {
          const late = setTimeout(() => reject(Error('the effects did not start')), START_MS);
          const no = (words: string): void => {
            clearTimeout(late);
            reject(Error(words));
          };
          first.port.onmessage = ({ data }: MessageEvent<{ ready?: boolean; problem?: string }>) => {
            clearTimeout(late);
            if (data.ready) resolve();
            else no(data.problem ?? 'the effects did not start');
          };
          first.onprocessorerror = () => no(NOT_HERE);
        });
      } finally {
        first.port.postMessage({ close: true });
      }
    };
    // The bytes are the second way, and only where the module did not arrive: any other trouble is the same with them.
    if (module) await start({ module }).catch((error: Error) => { if (error.message !== NOT_HERE) throw error; return start({ wasm }); });
    else await start({ wasm });
    ready.add(ctx);
  })();
  loading.set(ctx, load);
  load.catch(() => { if (loading.get(ctx) === load) loading.delete(ctx); });
  return load;
}

/** A node that plays these effects in this order, each with its knobs as given. Only on a context that is ready. */
export function fxRackNode(ctx: BaseAudioContext, fx: readonly RackFx[]): AudioWorkletNode {
  const node = new AudioWorkletNode(ctx, 'fx-rack', options({ fx }));
  node.port.onmessage = ({ data }: MessageEvent<{ problem?: string }>) => { if (data.problem) tellFxMissing(); };
  return node;
}

/** Whether the musician was told: once, however many chains wait for the same program. */
let told = false;
export function tellFxMissing(): void {
  if (told) return;
  told = true;
  window.dispatchEvent(new CustomEvent('sas:plugin-toast', { detail: {
    pluginId: 'studio', type: 'warning', title: 'Delay, Chorus, Filter, Drive and Tremolo are not heard',
    message: 'This part of Studio could not be loaded. Check your internet connection: they come back when you change an effect.',
  } }));
}
/** The program is here: a later failure is told again. */
export const fxHeard = (): void => { told = false; };
