/**
 * Cutting and measuring a recording takes seconds of work, so both hosts do it away from what draws and answers: Web in a
 * worker of the page, Desktop in a thread. Only the stretch comes back to the host, which has the engine for it.
 */
import type { StretchWav } from '../loop-fit';
import { toErrorMessage } from '../../utils/error-message';
import { harvestLoops, type LoopHarvest } from './cut';
import type { LoopPlan } from './wish';

export type ToAway = { kind: 'harvest'; audio: string; plan: LoopPlan } | { kind: 'stretched'; id: number; wav?: Uint8Array; error?: string };
export type FromAway = { kind: 'done'; harvest: LoopHarvest } | { kind: 'failed'; error: string } | { kind: 'stretch'; id: number; wav: Uint8Array; speed: number };

/** The worker or thread, as the host started it. */
export interface Away {
  post(message: ToAway): void;
  hear(message: (message: FromAway) => void, broken: (error: Error) => void): void;
  end(): void;
}

const LONGEST = 120_000;

/** The host's side. One is started for each recording: when it ends, its memory is free again. */
export function harvestAway(start: () => Away, audio: string, plan: LoopPlan, stretch: StretchWav, signal: AbortSignal): Promise<LoopHarvest> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const away = start();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = (): void => undefined;
  return new Promise<LoopHarvest>((resolve, reject) => {
    stopped = (): void => reject(signal.reason);
    signal.addEventListener('abort', stopped, { once: true });
    timer = setTimeout(() => reject(Error('Measuring the loops took too long.')), LONGEST);
    away.hear((message) => {
      if (message.kind === 'done') resolve(message.harvest);
      else if (message.kind === 'failed') reject(Error(message.error));
      else {
        const { id } = message;
        stretch(message.wav, message.speed).then(
          (wav) => away.post({ kind: 'stretched', id, wav }),
          (error: unknown) => away.post({ kind: 'stretched', id, error: toErrorMessage(error) }),
        );
      }
    }, reject);
    away.post({ kind: 'harvest', audio, plan });
  }).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener('abort', stopped);
    away.end();
  });
}

/** The worker's side: gives back what is to be called with each message. */
export function answerHost(post: (message: FromAway) => void): (message: ToAway) => void {
  const waiting = new Map<number, { resolve(wav: Uint8Array): void; reject(error: Error): void }>();
  let count = 0;
  const stretch: StretchWav = (wav, speed) => new Promise((resolve, reject) => {
    count += 1;
    waiting.set(count, { resolve, reject });
    post({ kind: 'stretch', id: count, wav, speed });
  });
  return (message) => {
    if (message.kind === 'stretched') {
      const asked = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.wav) asked?.resolve(message.wav);
      else asked?.reject(Error(message.error ?? 'The loop could not be brought to the tempo.'));
      return;
    }
    const text = atob(message.audio);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
    harvestLoops(bytes, message.plan, { stretch, pace: () => undefined }).then(
      (harvest) => post({ kind: 'done', harvest }),
      (error: unknown) => post({ kind: 'failed', error: toErrorMessage(error) }),
    );
  };
}
