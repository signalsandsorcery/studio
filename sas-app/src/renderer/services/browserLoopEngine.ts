import { PAGE_HOME } from './browserWorklets';
import { buildWav, decodeSamples, parseWavHeader } from '../../shared/audio/loop-wav';
import pin from './browserLoopEngine.pin.json';
import { sha256Hex } from './browserWavImport';

/** The desktop audio tool's tempo detection and time stretch, and the engine's file reader, as WebAssembly in a worker. */
export interface LoopEngine {
  /** The tempo of a WAV in beats per minute, or null when it has none. */
  bpm(wav: Uint8Array): Promise<number | null>;
  /** The WAV at `speed` times its tempo, pitch kept, as 32-bit float at the same sample rate. */
  stretch(wav: Uint8Array, speed: number): Promise<Uint8Array>;
  /** Any WAV or AIFF as a 32-bit float WAV at its own sample rate, or null when the file is not one the engine reads. */
  read(file: Uint8Array): Promise<Uint8Array | null>;
}

type Reply = {
  id: number; error?: string; bpm?: number; stretched?: Float32Array;
  samples?: Float32Array; channels?: number; rate?: number;
};
type Call = { call: 'read'; file: Uint8Array }
  | { call: 'bpm' | 'stretch'; samples: Float32Array; channels: number; rate: number; speed: number };

const FOLDER = `${PAGE_HOME}loop-web/`;
const TIMEOUT_MS = 60_000;

/** The module this page was built with: the pinned one, or one that was built from the same source on another computer. */
const SHA256 = process.env.LOOP_ENGINE_SHA256 || pin.sha256;

const NOT_LOADED = 'the part of Studio that reads and fits loops could not be loaded. Check your internet connection and try again';

async function loadModule(): Promise<WebAssembly.Module> {
  const reply = await fetch(`${FOLDER}loop_web.wasm?v=${SHA256.slice(0, 12)}`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
    .catch(() => { throw Error(NOT_LOADED); });
  const bytes = new Uint8Array(await reply.arrayBuffer());
  // The gateway answers a missing file with the app's page and status 200, so the digest is the check.
  if (!reply.ok || await sha256Hex(bytes) !== SHA256) throw Error(NOT_LOADED);
  return WebAssembly.compile(bytes);
}

let worker: Promise<Worker> | undefined;
let serial = 0;
/** One call at a time: the module's memory holds one loop. */
let queue: Promise<unknown> = Promise.resolve();

function start(): Promise<Worker> {
  return worker ??= loadModule().then(module => {
    const next = new Worker(`${FOLDER}worker.js?v=${SHA256.slice(0, 12)}`);
    next.postMessage({ module });
    return next;
  }).catch((error: unknown) => {
    worker = undefined;
    throw error;
  });
}

function askOf(call: 'bpm' | 'stretch', wav: Uint8Array, speed = 1): Promise<Reply> {
  return ask(() => {
    const fmt = parseWavHeader(wav);
    const samples = Float32Array.from(decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt));
    return [{ call, samples, channels: fmt.channels, rate: fmt.sampleRate, speed }, [samples.buffer]];
  });
}

function floatWav(samples: Float32Array, channels: number, sampleRate: number): Uint8Array {
  return buildWav({
    audioFormat: 3, channels, sampleRate, byteRate: sampleRate * channels * 4, blockAlign: channels * 4,
    bitsPerSample: 32, dataStart: 44, dataSize: samples.byteLength, fmtChunkSize: 16,
  }, new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
}

function ask(message: () => [Call, Transferable[]]): Promise<Reply> {
  const run = async (): Promise<Reply> => {
    const [call, given] = message();
    const engine = await start();
    const id = ++serial;
    return new Promise<Reply>((resolve, reject) => {
      const stop = (error: Error): void => {
        clearTimeout(timer);
        engine.terminate();
        worker = undefined;
        reject(error);
      };
      const timer = setTimeout(() => stop(Error('the loop engine took too long')), TIMEOUT_MS);
      engine.onerror = event => stop(Error(event.message || 'the loop engine stopped'));
      engine.onmessage = ({ data }: MessageEvent<Reply>) => {
        if (data.id !== id) return;
        clearTimeout(timer);
        if (data.error) {
          // The worker closes itself after a trap. Starting again is cheap, so do so after any refusal.
          engine.terminate();
          worker = undefined;
          reject(Error(data.error));
        } else resolve(data);
      };
      engine.postMessage({ id, ...call }, given);
    });
  };
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}

export const browserLoopEngine: LoopEngine = {
  async bpm(wav) {
    const { bpm } = await askOf('bpm', wav);
    return bpm && Number.isFinite(bpm) && bpm > 0 ? bpm : null;
  },
  async stretch(wav, speed) {
    const { stretched } = await askOf('stretch', wav, speed);
    if (!stretched) throw Error('the loop engine gave no audio');
    const { channels, sampleRate } = parseWavHeader(wav);
    return floatWav(stretched, channels, sampleRate);
  },
  async read(file) {
    // The page keeps the file: it may still give it to the browser.
    const { samples, channels, rate } = await ask(() => [{ call: 'read', file }, []]);
    return samples && channels && rate ? floatWav(samples, channels, rate) : null;
  },
};
