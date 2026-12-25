// Delay, chorus, filter, drive and tremolo are not Web Audio's own nodes: a small program plays them (WebAssembly,
// built from ../../../../sas-fx-rack), inside the sound's own thread (public/fx-rack/worklet.js). This file brings the
// program to an audio context and makes its nodes.
//
// One program serves a whole context: every track's and every panel's chain. A mix made into a file has a context of
// its own, and so a program of its own, which is gone when the file is made.
import pin from './browserFxRack.pin.json';
import type { RackFx } from './browserPanelFx';
import { sha256Hex } from './browserWavImport';
import { FX_RACK_WORKLET } from './browserWorklets';

/** The module this page was built with: the pinned one, or one that was built from the same source on another computer. */
const SHA256 = process.env.FX_RACK_SHA256 || pin.sha256;
const FETCH_MS = 60_000;
/** A program that has not started in this time will not. */
const START_MS = 10_000;

const options = (processorOptions: object): AudioWorkletNodeOptions =>
  ({ numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', processorOptions });

/** The program's bytes: fetched once for the page, and again after a fetch that failed. */
let fetched: Promise<ArrayBuffer> | undefined;
function program(): Promise<ArrayBuffer> {
  if (fetched) return fetched;
  const fetching = (async () => {
    const reply = await fetch(`./fx-rack/fx_rack.wasm?v=${SHA256.slice(0, 12)}`, { signal: AbortSignal.timeout(FETCH_MS) });
    const bytes = new Uint8Array(await reply.arrayBuffer());
    // The gateway answers a missing file with the app's page and status 200, so the digest is the check.
    if (!reply.ok || await sha256Hex(bytes) !== SHA256) throw Error('the effects of this page were not found');
    return bytes.buffer as ArrayBuffer;
  })();
  fetched = fetching;
  fetching.catch(() => { if (fetched === fetching) fetched = undefined; });
  return fetching;
}

const loading = new WeakMap<BaseAudioContext, Promise<void>>();
const ready = new WeakSet<BaseAudioContext>();

/** Whether this context can play the rack's effects now. */
export const fxRackReady = (ctx: BaseAudioContext): boolean => ready.has(ctx);

/** Brings the program to a context: once, and again after it could not be brought. */
export function loadFxRack(ctx: BaseAudioContext): Promise<void> {
  const held = loading.get(ctx);
  if (held) return held;
  const load = (async () => {
    if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') throw Error('this browser has no AudioWorklet');
    const [wasm] = await Promise.all([program(), ctx.audioWorklet.addModule(FX_RACK_WORKLET)]);
    // The first node starts the program for all that follow. It plays nothing and is closed when it has answered.
    const first = new AudioWorkletNode(ctx, 'fx-rack', options({ wasm }));
    await new Promise<void>((resolve, reject) => {
      const late = setTimeout(() => reject(Error('the effects did not start')), START_MS);
      first.port.onmessage = ({ data }: MessageEvent<{ ready?: boolean; problem?: string }>) => {
        clearTimeout(late);
        if (data.ready) resolve();
        else reject(Error(data.problem ?? 'the effects did not start'));
      };
    });
    first.port.postMessage({ close: true });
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
