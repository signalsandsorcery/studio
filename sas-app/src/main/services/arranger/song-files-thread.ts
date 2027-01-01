/** The thread that song-files.ts starts for one file: it runs the writer, and asks the app for what only the app can do. */
import { parentPort, workerData } from 'worker_threads';
import { exportAudioFacts } from './export-audio-facts';
import { songSound, writePlayerSongFile } from './player-song-export';
import type { FromThread, SongFileJob, ToThread } from './song-files';
import { writeStempack } from './stempack-export';

const { writer, input, asks } = workerData as SongFileJob;
const app = parentPort!;
const send = (message: FromThread): void => app.postMessage(message);
const stopped = new AbortController();
const waiting = new Map<number, (failed?: string) => void>();

app.on('message', (message: ToThread) => {
  if (message.kind === 'stop') stopped.abort();
  else {
    waiting.get(message.id)?.(message.failed);
    waiting.delete(message.id);
  }
});

let asked = 0;
const ask = (name: string) => (...args: unknown[]): Promise<void> => new Promise((resolve, reject) => {
  const id = ++asked;
  waiting.set(id, (failed) => (failed === undefined ? resolve() : reject(new Error(failed))));
  send({ kind: 'ask', id, name, args: args.filter((arg) => !(arg instanceof AbortSignal)) }); // the app has its own
});

const write = { writeStempack, writePlayerSongFile, songSound, exportAudioFacts }[writer] as (all: unknown) => Promise<unknown>;
write({
  ...input,
  ...Object.fromEntries(asks.map((name) => [name, ask(name)])),
  signal: stopped.signal,
  onProgress: (...args: unknown[]) => send({ kind: 'progress', args }),
}).then(
  (result) => send({ kind: 'done', result }),
  (error: unknown) => send({ kind: 'failed', message: error instanceof Error ? error.message : String(error) }),
).finally(() => app.close());
