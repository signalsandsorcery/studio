/** Cuts and measures a recording away from the page. The stretch is the page's: it has a worker of its own. */
import { harvestLoops, type LoopHarvest } from '../../../shared/audio/loops-from-words/cut';
import type { LoopPlan } from '../../../shared/audio/loops-from-words/wish';

export type ToWorker = { kind: 'harvest'; audio: string; plan: LoopPlan } | { kind: 'stretched'; id: number; wav?: Uint8Array; error?: string };
export type FromWorker = { kind: 'done'; harvest: LoopHarvest } | { kind: 'failed'; error: string } | { kind: 'stretch'; id: number; wav: Uint8Array; speed: number };

const page = self as unknown as { onmessage: ((event: MessageEvent<ToWorker>) => void) | null; postMessage(message: FromWorker): void };
const waiting = new Map<number, { resolve(wav: Uint8Array): void; reject(error: Error): void }>();
let count = 0;

const stretch = (wav: Uint8Array, speed: number): Promise<Uint8Array> => new Promise((resolve, reject) => {
  count += 1;
  waiting.set(count, { resolve, reject });
  page.postMessage({ kind: 'stretch', id: count, wav, speed });
});

page.onmessage = ({ data }): void => {
  if (data.kind === 'stretched') {
    const asked = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.wav) asked?.resolve(data.wav);
    else asked?.reject(Error(data.error ?? 'The loop could not be brought to the tempo.'));
    return;
  }
  const text = atob(data.audio);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  harvestLoops(bytes, data.plan, { stretch, pace: () => undefined }).then(
    (harvest) => page.postMessage({ kind: 'done', harvest }),
    (error: unknown) => page.postMessage({ kind: 'failed', error: error instanceof Error ? error.message : String(error) }),
  );
};
