/**
 * Generic Browser Host for Headless `WEB_INSTRUMENT_ABI_V1` WebAssembly Synthesizers
 * (`plaits-wasm`, `msfa-dx7-wasm`, `open303-wasm`, `obxf-wasm`, `sfizz-wasm`).
 *
 * Dynamically fetches each instrument's `.wasm` and `.worklet.mjs` from
 * `${PAGE_HOME}instruments/<folder>/plugins/`, drives live playback and audition
 * through `public/instruments/worklet.js`, and renders offline freeze/export buffers
 * sample-synchronously. Leaves `browserSurgeSynth.ts` completely untouched.
 */
import type { NormalizedMidiNote } from './browserAudioEngine';
import { createCoreFader, disconnectCoreFader, type CoreFader } from './browserCoreFader';
import {
  fetchWasmInstrumentPresetData,
  getWasmInstrumentSpec,
  getWasmPresetById,
  resolveDefaultPresetForInstrument,
  unwrapPlayablePresetId,
  type WasmInstrumentSpec,
} from './browserWasmInstruments';
import { PAGE_HOME, WASM_INSTRUMENT_WORKLET } from './browserWorklets';

const DEFAULT_POLYPHONY = 12;
const READY_TIMEOUT_MS = 15_000;
const RING_FLOOR = 1e-5;
const RING_REST_SECONDS = 0.1;

interface WasmSynthEmscriptenModule {
  HEAPU8: Uint8Array;
  HEAPF32: Float32Array;
  _wasm_synth_get_block_size?: () => number;
  _wasm_synth_create?: (sampleRate: number) => number;
  _wasm_synth_destroy?: (handle: number) => void;
  _wasm_synth_stage_asset?: (pathPtr: number, bytesPtr: number, bytesLen: number) => number;
  _wasm_synth_refresh_assets?: (handle: number) => void;
  _wasm_synth_set_polyphony?: (handle: number, voices: number) => void;
  _wasm_synth_load_preset?: (handle: number, bytesPtr: number, bytesLen: number) => number;
  _wasm_synth_midi_event?: (handle: number, status: number, data1: number, data2: number) => void;
  _wasm_synth_process_32?: (handle: number, outL: number, outR: number) => void;
  _wasm_synth_source_info?: () => number;
  _wasm_synth_last_error?: () => number;
  _malloc?: (bytes: number) => number;
  _free?: (ptr: number) => void;
}

type CreateWasmSynthFn = (opts: {
  instantiateWasm: (
    imports: WebAssembly.Imports,
    done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
  ) => WebAssembly.Exports;
}) => Promise<WasmSynthEmscriptenModule>;

const modulePromises = new Map<string, Promise<WebAssembly.Module>>();
const workletContextLoads = new WeakMap<AudioContext, Map<string, Promise<WebAssembly.Module>>>();
const offlineModules = new Map<string, Promise<WasmSynthEmscriptenModule>>();
const offlineStagedByInstrument = new Map<string, Set<string>>();
const offlineRenderQueues = new Map<string, Promise<void>>();

function withOfflineInstrumentLock<T>(instrumentId: string, task: () => Promise<T>): Promise<T> {
  const previous = offlineRenderQueues.get(instrumentId) ?? Promise.resolve();
  const result = previous.then(task, task);
  const tail = result.then(() => undefined, () => undefined);
  offlineRenderQueues.set(instrumentId, tail);
  return result;
}

function yieldToMainThread(): Promise<void> {
  if (typeof MessageChannel !== 'undefined') {
    return new Promise<void>((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        resolve();
      };
      port2.postMessage(null);
    });
  }
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function wasmUrlFor(spec: WasmInstrumentSpec): string {
  return `${PAGE_HOME}instruments/${spec.folderName}/plugins/${spec.binaryBaseName}.wasm`;
}

function mjsUrlFor(spec: WasmInstrumentSpec): string {
  return `${PAGE_HOME}instruments/${spec.folderName}/plugins/${spec.binaryBaseName}.mjs`;
}

function workletMjsUrlFor(spec: WasmInstrumentSpec): string {
  return `${PAGE_HOME}instruments/${spec.folderName}/plugins/${spec.binaryBaseName}.worklet.mjs`;
}

export function loadWasmInstrumentModule(spec: WasmInstrumentSpec): Promise<WebAssembly.Module> {
  let promise = modulePromises.get(spec.id);
  if (!promise) {
    promise = (async () => {
      const resp = await fetch(wasmUrlFor(spec));
      if (!resp.ok) {
        throw new Error(`${spec.name} engine download failed (${resp.status}).`);
      }
      const bytes = await resp.arrayBuffer();
      return WebAssembly.compile(bytes);
    })().catch((err: unknown) => {
      modulePromises.delete(spec.id);
      throw err;
    });
    modulePromises.set(spec.id, promise);
  }
  return promise;
}

export function loadWasmInstrumentWorklets(
  ctx: AudioContext,
  spec: WasmInstrumentSpec,
): Promise<WebAssembly.Module> {
  let ctxMap = workletContextLoads.get(ctx);
  if (!ctxMap) {
    ctxMap = new Map();
    workletContextLoads.set(ctx, ctxMap);
  }
  let promise = ctxMap.get(spec.id);
  if (!promise) {
    promise = (async () => {
      const module = await loadWasmInstrumentModule(spec);
      await ctx.audioWorklet.addModule(workletMjsUrlFor(spec));
      await ctx.audioWorklet.addModule(WASM_INSTRUMENT_WORKLET);
      return module;
    })().catch((err: unknown) => {
      ctxMap!.delete(spec.id);
      console.warn(`${spec.name} worklet failed to load:`, err);
      throw new Error(`The ${spec.name} synth could not be loaded. Check your connection, then try again.`);
    });
    ctxMap.set(spec.id, promise);
  }
  return promise;
}

export interface WasmInstrumentVoice {
  node: AudioWorkletNode;
  fader: CoreFader;
  sourceInfo?: string | null;
  mixed?: boolean;
}

export async function createWasmInstrumentVoice(
  ctx: AudioContext,
  presetId: string,
): Promise<WasmInstrumentVoice> {
  const payload = await fetchWasmInstrumentPresetData(presetId);
  const module = await loadWasmInstrumentWorklets(ctx, payload.spec);
  const node = new AudioWorkletNode(ctx, 'wasm-instrument-synth', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions: {
      instrumentId: payload.spec.id,
      module,
      presetBytes: payload.presetBytes.slice(0),
      assets: payload.assets.map((a) => ({ path: a.path, bytes: a.bytes.slice(0) })),
      polyphony: DEFAULT_POLYPHONY,
    },
  });
  const fader = createCoreFader(ctx);
  node.connect(fader.input);
  try {
    const sourceInfo = await new Promise<string | null>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`${payload.spec.name} did not start in time. Press Play again; if it keeps failing, reload the page.`));
      }, READY_TIMEOUT_MS);
      node.onprocessorerror = () => {
        clearTimeout(timeout);
        reject(new Error(`${payload.spec.name} stopped unexpectedly on this track. Try reloading the page.`));
      };
      node.port.onmessage = ({ data }) => {
        if (data?.type === 'ready') {
          clearTimeout(timeout);
          if (data.transport === 1) resolve(typeof data.sourceInfo === 'string' ? data.sourceInfo : null);
          else reject(new Error(`The page is older than its ${payload.spec.name} worklet. Reload the page.`));
        } else if (data?.type === 'error') {
          clearTimeout(timeout);
          reject(new Error(typeof data.message === 'string' && data.message ? data.message : `${payload.spec.name} failed to load this preset.`));
        }
      };
    });
    return { node, fader, sourceInfo };
  } catch (err) {
    try { node.port.postMessage({ type: 'dispose' }); } catch { /* ignore */ }
    try { node.disconnect(); } catch { /* ignore */ }
    disconnectCoreFader(fader);
    try { node.port.close(); } catch { /* ignore */ }
    throw err;
  }
}

export async function auditionWasmInstrumentPreset(
  ctx: AudioContext,
  presetId: string,
): Promise<string> {
  const unwrapped = unwrapPlayablePresetId(presetId) ?? presetId;
  const resolved =
    getWasmPresetById(unwrapped)
    ?? (() => {
      const spec = getWasmInstrumentSpec(unwrapped);
      return spec ? resolveDefaultPresetForInstrument(spec.id, 'synth') : null;
    })();
  if (!resolved) {
    throw new Error('No preset is available to preview for this WebAssembly synthesizer.');
  }
  await ctx.resume();
  const voice = await createWasmInstrumentVoice(ctx, resolved.sourcePresetId);
  voice.fader.output.connect(ctx.destination);
  const startFrame = Math.ceil((ctx.currentTime + 0.04) * ctx.sampleRate);
  const endFrame = startFrame + Math.round(ctx.sampleRate * 0.75);
  const keys =
    resolved.role === 'bass'
      ? [40]
      : resolved.role === 'pad' || resolved.role === 'chord' || resolved.role === 'keys' || resolved.role === 'poly'
        ? [60, 64, 67]
        : [64];
  voice.node.port.postMessage({
    type: 'notes',
    notes: keys.map((key, idx) => ({
      id: idx + 1,
      key,
      velocity: keys.length > 1 ? 0.58 : 0.78,
      frame: startFrame,
      end: endFrame,
    })),
  });
  setTimeout(() => {
    try { voice.node.port.postMessage({ type: 'dispose' }); } catch { /* ignore */ }
    try { voice.node.disconnect(); } catch { /* ignore */ }
    disconnectCoreFader(voice.fader);
    try { voice.node.port.close(); } catch { /* ignore */ }
  }, 1900);
  return presetId;
}

async function getOfflineWasmModule(spec: WasmInstrumentSpec): Promise<WasmSynthEmscriptenModule> {
  let promise = offlineModules.get(spec.id);
  if (!promise) {
    promise = (async () => {
      const [wasmModule, ns] = await Promise.all([
        loadWasmInstrumentModule(spec),
        import(/* @vite-ignore */ mjsUrlFor(spec)) as Promise<{ default: CreateWasmSynthFn }>,
      ]);
      if (typeof ns?.default !== 'function') {
        throw new Error(`${spec.name} offline module did not export a factory.`);
      }
      offlineStagedByInstrument.set(spec.id, new Set());
      // Not `new WebAssembly.Instance`: on the main thread, Android Chrome (e.g. Chrome 113 on Android 14) refuses
      // synchronous instantiation for larger Wasm binaries. Zero-import Rust modules (Simulacrum) can pre-instantiate
      // before entering the loader; Emscripten C++ modules (Plaits, Open303, MSFA, OB-Xf, Sfizz) pass their `imports`
      // table into async `WebAssembly.instantiate(wasmModule, imports)`.
      const preInstance = WebAssembly.Module.imports(wasmModule).length === 0
        ? await WebAssembly.instantiate(wasmModule, {})
        : null;
      return new Promise<WasmSynthEmscriptenModule>((resolve, reject) => {
        ns.default({
          instantiateWasm(imports, done) {
            if (preInstance) {
              done(preInstance, wasmModule);
              return preInstance.exports;
            }
            void WebAssembly.instantiate(wasmModule, imports)
              .then((instance) => done(instance, wasmModule))
              .catch(reject);
            return {};
          },
        }).then(resolve, reject);
      });
    })().catch((err: unknown) => {
      offlineModules.delete(spec.id);
      throw err;
    });
    offlineModules.set(spec.id, promise);
  }
  return promise;
}

function readCString(mod: WasmSynthEmscriptenModule, ptr: number): string {
  if (!ptr) return '';
  const heap = mod.HEAPU8;
  let end = ptr;
  while (heap[end] !== 0) end++;
  return new TextDecoder().decode(heap.subarray(ptr, end));
}

function midiVel(v: number): number {
  const n = Math.round(v * 127);
  return n < 1 ? 1 : n > 127 ? 127 : n;
}

export interface WasmOfflineRenderJob {
  rate: number;
  bpm: number;
  bar: number;
  frames: number;
  most: number;
  loopBeats: number;
  notes: readonly NormalizedMidiNote[];
}

export async function renderWasmInstrumentOffline(
  presetId: string,
  job: WasmOfflineRenderJob,
): Promise<{ left: Float32Array<ArrayBuffer>; right: Float32Array<ArrayBuffer>; heard: number }> {
  const payload = await fetchWasmInstrumentPresetData(presetId);
  return withOfflineInstrumentLock(payload.spec.id, async () => {
    const mod = await getOfflineWasmModule(payload.spec);
    const blockSize = mod._wasm_synth_get_block_size?.() ?? 32;
    const create = mod._wasm_synth_create;
    const destroy = mod._wasm_synth_destroy;
    const stage = mod._wasm_synth_stage_asset;
    const refresh = mod._wasm_synth_refresh_assets;
    const setPoly = mod._wasm_synth_set_polyphony;
    const loadPreset = mod._wasm_synth_load_preset;
    const midi = mod._wasm_synth_midi_event;
    const process32 = mod._wasm_synth_process_32;
    const malloc = mod._malloc;
    const free = mod._free;
    if (!create || !destroy || !stage || !refresh || !setPoly || !loadPreset || !midi || !process32 || !malloc || !free) {
      throw new Error(`${payload.spec.name} offline module is missing required exports.`);
    }

    const withBytes = <T,>(bytes: Uint8Array, fn: (ptr: number, len: number) => T): T => {
      const ptr = malloc(Math.max(1, bytes.length));
      try {
        mod.HEAPU8.set(bytes, ptr);
        return fn(ptr, bytes.length);
      } finally {
        free(ptr);
      }
    };

    const handle = create(job.rate);
    if (!handle) {
      const msg = mod._wasm_synth_last_error ? readCString(mod, mod._wasm_synth_last_error()) : '';
      throw new Error(`Could not create ${payload.spec.name} offline instance${msg ? `: ${msg}` : ''}`);
    }
    const bufL = malloc(blockSize * 4);
    const bufR = malloc(blockSize * 4);
    try {
      let stagedSet = offlineStagedByInstrument.get(payload.spec.id);
      if (!stagedSet) {
        stagedSet = new Set();
        offlineStagedByInstrument.set(payload.spec.id, stagedSet);
      }
      let staged = false;
      const enc = new TextEncoder();
      for (const asset of payload.assets) {
        if (stagedSet.has(asset.path)) continue;
        const pBytes = enc.encode(`${asset.path}\0`);
        const ok = withBytes(pBytes, (pPtr) =>
          withBytes(new Uint8Array(asset.bytes), (bPtr, len) => stage(pPtr, bPtr, len)),
        );
        if (!ok) throw new Error(`${payload.spec.name} refused asset ${asset.path}`);
        stagedSet.add(asset.path);
        staged = true;
      }
      if (staged) refresh(handle);
      setPoly(handle, DEFAULT_POLYPHONY);
      const okPreset = withBytes(new Uint8Array(payload.presetBytes), (bPtr, len) => loadPreset(handle, bPtr, len));
      if (!okPreset) {
        const msg = mod._wasm_synth_last_error ? readCString(mod, mod._wasm_synth_last_error()) : '';
        throw new Error(`${payload.spec.name} could not load preset${msg ? `: ${msg}` : ''}`);
      }

      const total = job.frames + job.most;
      const left = new Float32Array(new ArrayBuffer(total * 4));
      const right = new Float32Array(new ArrayBuffer(total * 4));
      const framesPerBeat = (job.rate * 60) / (job.bpm > 0 ? job.bpm : 120);
      const safeBar = job.bar > 0 ? job.bar : 4;
      let maxEnd = safeBar;
      for (const n of job.notes) {
        if (n.startBeat + n.durationBeats > maxEnd) maxEnd = n.startBeat + n.durationBeats;
      }
      const loopBeats = job.loopBeats > 0 ? job.loopBeats : Math.max(safeBar, Math.ceil(maxEnd / safeBar) * safeBar);

      const events: Array<{ frame: number; status: number; d1: number; d2: number }> = [];
      for (let cycleStart = 0; cycleStart * framesPerBeat < job.frames; cycleStart += loopBeats) {
        for (const n of job.notes) {
          const key = Math.round(n.pitch);
          if (key < 0 || key > 127 || !(n.durationBeats > 0) || n.startBeat < 0) continue;
          const onBeat = cycleStart + n.startBeat;
          const onFrame = Math.floor(onBeat * framesPerBeat);
          if (onFrame >= job.frames) continue;
          const offFrame = Math.min(job.frames - 1, Math.floor((onBeat + n.durationBeats) * framesPerBeat));
          if (offFrame <= onFrame) continue;
          events.push({ frame: onFrame, status: 0x90, d1: key, d2: midiVel(Math.min(1, Math.max(0.01, n.velocity))) });
          events.push({ frame: offFrame, status: 0x80, d1: key, d2: 0 });
        }
      }
      events.sort((a, b) => a.frame - b.frame || (a.status === 0x80 ? -1 : 1));

      let evIdx = 0;
      const rest = Math.max(1, RING_REST_SECONDS * job.rate);
      let heard = job.frames;
      const lOff = bufL >> 2;
      const rOff = bufR >> 2;
      const yieldEveryFrames = 24_000;
      let sinceYield = 0;
      for (let frame = 0; frame < total && frame - heard < rest; frame += blockSize) {
        const end = frame + blockSize;
        while (evIdx < events.length && events[evIdx].frame < end) {
          const ev = events[evIdx++];
          midi(handle, ev.status, ev.d1, ev.d2);
        }
        process32(handle, bufL, bufR);
        const heap = mod.HEAPF32;
        const take = Math.min(blockSize, total - frame);
        let active = false;
        for (let i = 0; i < take; i++) {
          const a = heap[lOff + i];
          const b = heap[rOff + i];
          const sa = Number.isFinite(a) ? a : 0;
          const sb = Number.isFinite(b) ? b : 0;
          left[frame + i] = sa;
          right[frame + i] = sb;
          if (Math.abs(sa) > RING_FLOOR || Math.abs(sb) > RING_FLOOR) active = true;
        }
        if (frame + take > job.frames && active) heard = frame + take;
        sinceYield += take;
        if (sinceYield >= yieldEveryFrames) {
          sinceYield = 0;
          await yieldToMainThread();
        }
      }
      return { left, right, heard };
    } finally {
      free(bufL);
      free(bufR);
      destroy(handle);
    }
  });
}
