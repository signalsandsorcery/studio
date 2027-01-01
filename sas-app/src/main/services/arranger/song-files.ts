/**
 * What takes long, writing a stem pack or a song for the player and reading back an export's audio, is done in a thread of
 * its own, so the app answers meanwhile. What the writers ask for (resampling, loudness) runs here, where the audio tool is started;
 * a stop goes to the thread, which clears away what it had begun.
 */
import * as path from 'path';
import { Worker } from 'worker_threads';
import type { exportAudioFacts } from './export-audio-facts';
import type { songSound, writePlayerSongFile } from './player-song-export';
import type { writeStempack } from './stempack-export';

export interface SongFileWriters {
  writeStempack: typeof writeStempack;
  writePlayerSongFile: typeof writePlayerSongFile;
  songSound: typeof songSound;
  exportAudioFacts: typeof exportAudioFacts;
}

/** What the thread is started with: the writer, what it writes, and which of the caller's functions it may ask for. */
export interface SongFileJob { writer: keyof SongFileWriters; input: Record<string, unknown>; asks: string[] }
export type FromThread =
  | { kind: 'progress'; args: unknown[] }
  | { kind: 'ask'; id: number; name: string; args: unknown[] }
  | { kind: 'done'; result: unknown }
  | { kind: 'failed'; message: string };
export type ToThread = { kind: 'stop' } | { kind: 'answer'; id: number; failed?: string };

type AnyFunction = (...args: unknown[]) => unknown;
const wordsOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Runs one writer in a thread. It takes and answers what the writer does; an error comes with its words. */
export function writeInThread<K extends keyof SongFileWriters>(writer: K, input: Parameters<SongFileWriters[K]>[0]): Promise<Awaited<ReturnType<SongFileWriters[K]>>> {
  const { signal, onProgress, ...rest } = input as unknown as { signal?: AbortSignal; onProgress?: AnyFunction } & Record<string, unknown>;
  const asks = Object.keys(rest).filter((name) => typeof rest[name] === 'function');
  const job: SongFileJob = { writer, asks, input: Object.fromEntries(Object.entries(rest).filter(([name]) => !asks.includes(name))) };
  const worker = new Worker(path.join(__dirname, 'song-files-thread.js'), { workerData: job });
  const send = (message: ToThread): void => worker.postMessage(message);
  const stop = (): void => send({ kind: 'stop' });
  return new Promise<Awaited<ReturnType<SongFileWriters[K]>>>((resolve, reject) => {
    worker.on('message', (message: FromThread) => {
      if (message.kind === 'progress') onProgress?.(...message.args);
      else if (message.kind === 'done') resolve(message.result as Awaited<ReturnType<SongFileWriters[K]>>);
      else if (message.kind === 'failed') reject(new Error(message.message));
      else {
        const { id, name, args } = message;
        void Promise.resolve()
          .then(() => (rest[name] as AnyFunction)(...args, signal))
          .then(() => send({ kind: 'answer', id }), (error: unknown) => send({ kind: 'answer', id, failed: wordsOf(error) }));
      }
    });
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('The file was not finished.'))); // no news after an answer
    signal?.addEventListener('abort', stop);
    if (signal?.aborted) stop();
  }).finally(() => signal?.removeEventListener('abort', stop));
}
