/** Hands a recording to loops-worker.ts and gives back its loops. A worker for each: when it ends, its memory is free again. */
import type { LoopHarvest } from '../../../shared/audio/loops-from-words/cut';
import type { LoopPlan } from '../../../shared/audio/loops-from-words/wish';
import type { StretchWav } from '../../../shared/audio/loop-fit';
import type { FromWorker, ToWorker } from './loops-worker';

const LONGEST = 120_000;

export function harvestAway(audio: string, plan: LoopPlan, stretch: StretchWav, signal: AbortSignal): Promise<LoopHarvest> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const worker = new Worker(new URL('./loops-worker.ts', import.meta.url), { type: 'module' });
  const tell = (message: ToWorker): void => worker.postMessage(message);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = (): void => undefined;
  return new Promise<LoopHarvest>((resolve, reject) => {
    stopped = (): void => reject(signal.reason);
    signal.addEventListener('abort', stopped, { once: true });
    timer = setTimeout(() => reject(Error('Measuring the loops took too long.')), LONGEST);
    worker.onerror = (event): void => reject(Error(event.message || 'The loops could not be measured.'));
    worker.onmessage = ({ data }: MessageEvent<FromWorker>): void => {
      if (data.kind === 'done') resolve(data.harvest);
      else if (data.kind === 'failed') reject(Error(data.error));
      else {
        const { id } = data;
        stretch(data.wav, data.speed).then(
          (wav) => tell({ kind: 'stretched', id, wav }),
          (error: unknown) => tell({ kind: 'stretched', id, error: error instanceof Error ? error.message : String(error) }),
        );
      }
    };
    tell({ kind: 'harvest', audio, plan });
  }).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener('abort', stopped);
    worker.terminate();
  });
}
