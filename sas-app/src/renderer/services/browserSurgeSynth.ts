/**
 * Surge XT WASM runtime voice host (AudioWorklet + offline render).
 *
 * Uses the GPL-3.0-or-later `surge-headless` WebAssembly engine loaded at runtime
 * from `${PAGE_HOME}surge/plugins/` (never bundled into app JS). Falls back cleanly
 * when assets are unavailable so Studio Web tests and dev builds without Surge
 * continue to work.
 */
import type { NormalizedMidiNote } from './browserAudioEngine';
import { createCoreFader, disconnectCoreFader, type CoreFader } from './browserCoreFader';
import {
  fetchSurgePresetData,
  getSurgePresetById,
  resolveDefaultSurgePreset,
  SURGE_BASE,
  SURGE_PRESET_PREFIX,
} from './browserSurgePresets';
import { SURGE_ENGINE_WORKLET, SURGE_WORKLET } from './browserWorklets';

const SURGE_WASM_URL = `${SURGE_BASE}plugins/surge_headless.wasm`;
const SURGE_MJS_URL = `${SURGE_BASE}plugins/surge_headless.mjs`;
const DEFAULT_POLYPHONY = 12;
const READY_TIMEOUT_MS = 15_000;
const RING_FLOOR = 1e-5;
const RING_REST_SECONDS = 0.1;

interface SurgeEmscriptenModule {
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
  _wasm_synth_last_error?: () => number;
  _malloc?: (bytes: number) => number;
  _free?: (ptr: number) => void;
}

type CreateSurgeFn = (opts: {
  instantiateWasm: (
    imports: WebAssembly.Imports,
    done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
  ) => WebAssembly.Exports;
}) => Promise<SurgeEmscriptenModule>;

let wasmModulePromise: Promise<WebAssembly.Module> | null = null;
const workletLoads = new WeakMap<AudioContext, Promise<WebAssembly.Module>>();
let offlineModPromise: Promise<SurgeEmscriptenModule> | null = null;
const offlineStagedAssets = new Set<string>();

/** Downloads and compiles `surge_headless.wasm` once; clears cache on failure so retries work. */
export function surgeWasmModule(): Promise<WebAssembly.Module> {
  if (!wasmModulePromise) {
    wasmModulePromise = (async () => {
      const resp = await fetch(SURGE_WASM_URL);
      if (!resp.ok) {
        throw new Error(`Surge XT engine download failed (${resp.status}).`);
      }
      const bytes = await resp.arrayBuffer();
      return WebAssembly.compile(bytes);
    })().catch((err: unknown) => {
      wasmModulePromise = null;
      throw err;
    });
  }
  return wasmModulePromise;
}

/** Loads Surge XT's registration module and Studio's processor worklet into `ctx`. */
export function loadSurgeWorklets(ctx: AudioContext): Promise<WebAssembly.Module> {
  let promise = workletLoads.get(ctx);
  if (!promise) {
    promise = (async () => {
      const module = await surgeWasmModule();
      await ctx.audioWorklet.addModule(SURGE_ENGINE_WORKLET);
      await ctx.audioWorklet.addModule(SURGE_WORKLET);
      return module;
    })().catch((err: unknown) => {
      workletLoads.delete(ctx);
      console.warn('Surge XT worklet failed to load:', err);
      throw new Error('The Surge XT synth could not be loaded. Check your connection, then try again.');
    });
    workletLoads.set(ctx, promise);
  }
  return promise;
}

export interface SurgeVoice {
  node: AudioWorkletNode;
  fader: CoreFader;
  mixed?: boolean;
}

/** Creates an AudioWorkletNode voice running Surge XT loaded with `presetId`. */
export async function createSurgeVoice(ctx: AudioContext, presetId: string): Promise<SurgeVoice> {
  const [module, payload] = await Promise.all([
    loadSurgeWorklets(ctx),
    fetchSurgePresetData(presetId),
  ]);
  const node = new AudioWorkletNode(ctx, 'surge-xt-synth', {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    processorOptions: {
      module,
      presetBytes: payload.presetBytes.slice(0),
      assets: payload.assets.map((a) => ({ path: a.path, bytes: a.bytes.slice(0) })),
      polyphony: DEFAULT_POLYPHONY,
    },
  });
  const fader = createCoreFader(ctx);
  node.connect(fader.input);
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Surge XT did not start in time. Press Play again; if it keeps failing, reload the page.'));
      }, READY_TIMEOUT_MS);
      node.onprocessorerror = () => {
        clearTimeout(timeout);
        reject(new Error('Surge XT stopped unexpectedly on this track. Try reloading the page.'));
      };
      node.port.onmessage = ({ data }) => {
        if (data?.type === 'ready') {
          clearTimeout(timeout);
          if (data.transport === 1) resolve();
          else reject(new Error('The page is older than its Surge XT worklet. Reload the page.'));
        } else if (data?.type === 'error') {
          clearTimeout(timeout);
          reject(new Error(typeof data.message === 'string' && data.message ? data.message : 'Surge XT failed to load this preset.'));
        }
      };
    });
    return { node, fader };
  } catch (err) {
    try { node.port.postMessage({ type: 'dispose' }); } catch { /* ignore */ }
    try { node.disconnect(); } catch { /* ignore */ }
    disconnectCoreFader(fader);
    try { node.port.close(); } catch { /* ignore */ }
    throw err;
  }
}

/** Auditions a Surge XT preset directly through `ctx.destination` and disposes cleanly. */
export async function auditionSurgePreset(
  ctx: AudioContext,
  presetId?: string,
): Promise<string> {
  const resolved =
    (presetId ? getSurgePresetById(presetId) : null)
    ?? resolveDefaultSurgePreset('synth');
  if (!resolved) {
    throw new Error('No Surge XT preset is available to preview.');
  }
  await ctx.resume();
  const voice = await createSurgeVoice(ctx, resolved.id);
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
  return resolved.id;
}

// ---------------------------------------------------------------------------
// Offline rendering (freeze, scene export, .sasplay publish)
// ---------------------------------------------------------------------------

async function getOfflineModule(): Promise<SurgeEmscriptenModule> {
  if (!offlineModPromise) {
    offlineModPromise = (async () => {
      const [wasmModule, ns] = await Promise.all([
        surgeWasmModule(),
        import(/* @vite-ignore */ SURGE_MJS_URL) as Promise<{ default: CreateSurgeFn }>,
      ]);
      if (typeof ns?.default !== 'function') {
        throw new Error('Surge XT offline module did not export a factory.');
      }
      offlineStagedAssets.clear();
      // Not `new WebAssembly.Instance`: in the page itself, older versions of Chrome (113 on Android 14) refuse that for a module of this size.
      return new Promise<SurgeEmscriptenModule>((resolve, reject) => {
        ns.default({
          instantiateWasm(imports, done) {
            void WebAssembly.instantiate(wasmModule, imports).then((instance) => done(instance, wasmModule)).catch(reject);
            return {};
          },
        }).then(resolve, reject);
      });
    })().catch((err: unknown) => {
      offlineModPromise = null;
      throw err;
    });
  }
  return offlineModPromise;
}

function readCString(mod: SurgeEmscriptenModule, ptr: number): string {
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

export interface SurgeOfflineJob {
  rate: number;
  bpm: number;
  bar: number;
  frames: number;
  most: number;
  loopBeats: number;
  notes: readonly NormalizedMidiNote[];
}

export async function renderSurgeOffline(
  presetId: string,
  job: SurgeOfflineJob,
): Promise<{ left: Float32Array<ArrayBuffer>; right: Float32Array<ArrayBuffer>; heard: number }> {
  const fullId = presetId.startsWith(SURGE_PRESET_PREFIX) ? presetId : `${SURGE_PRESET_PREFIX}${presetId}`;
  const [mod, payload] = await Promise.all([
    getOfflineModule(),
    fetchSurgePresetData(fullId),
  ]);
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
    throw new Error('Surge XT offline module is missing required exports.');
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
    throw new Error(`Could not create Surge XT offline instance${msg ? `: ${msg}` : ''}`);
  }
  const bufL = malloc(blockSize * 4);
  const bufR = malloc(blockSize * 4);
  try {
    let staged = false;
    const enc = new TextEncoder();
    for (const asset of payload.assets) {
      if (offlineStagedAssets.has(asset.path)) continue;
      const pBytes = enc.encode(`${asset.path}\0`);
      const ok = withBytes(pBytes, (pPtr) =>
        withBytes(new Uint8Array(asset.bytes), (bPtr, len) => stage(pPtr, bPtr, len)),
      );
      if (!ok) throw new Error(`Surge XT refused asset ${asset.path}`);
      offlineStagedAssets.add(asset.path);
      staged = true;
    }
    if (staged) refresh(handle);
    setPoly(handle, DEFAULT_POLYPHONY);
    const okPreset = withBytes(new Uint8Array(payload.presetBytes), (bPtr, len) => loadPreset(handle, bPtr, len));
    if (!okPreset) {
      const msg = mod._wasm_synth_last_error ? readCString(mod, mod._wasm_synth_last_error()) : '';
      throw new Error(`Surge XT could not load preset${msg ? `: ${msg}` : ''}`);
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
    }
    return { left, right, heard };
  } finally {
    free(bufL);
    free(bufR);
    destroy(handle);
  }
}
