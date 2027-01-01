/**
 * The copy that the window waits for (a Save As, or a project that is copied to this computer): how far it is, and its end by the user. The engine tells of each copy by
 * the token it was sent with (`saveAsProgress`), and ends the one of a token (`project.saveAsCancel`).
 */
import { randomUUID } from 'node:crypto';
import type { BridgeResult } from '../../audio-engine/bridge-interface';

export const SAVE_AS_PROGRESS = 'saveAsProgress';
/** How far a copy is, in bytes. */
export interface CopyProgress { doneBytes: number; totalBytes: number }
/** What the window is told while it waits. */
export type SavingState = { loading: true; saving: true; progress?: CopyProgress; here?: true } | { loading: false };

interface Copy { token: string; told: (progress: CopyProgress) => void; ended: boolean; end?: () => void }
let copy: Copy | null = null;

/** Run `save` with the token of a new copy; `tell` hears that it began, how far it is, and that it is over. */
export async function whileCopying<T>(tell: (state: SavingState) => void, save: (cancelToken: string) => Promise<T>): Promise<T> {
  const mine: Copy = { token: randomUUID(), told: (progress) => tell({ loading: true, saving: true, progress }), ended: false };
  copy = mine;
  tell({ loading: true, saving: true });
  try {
    return await save(mine.token);
  } finally {
    mine.ended = true;
    if (copy === mine) copy = null;
    tell({ loading: false });
  }
}

/** The same for a copy that the app makes itself: `run` hears of the Cancel by `signal`, and tells how far it is. */
export async function whileCopyingHere<T>(tell: (state: SavingState) => void, run: (signal: AbortSignal, told: (progress: CopyProgress) => void) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  let last = 0;
  const mine: Copy = {
    token: randomUUID(), ended: false, end: () => stop.abort(new Error('cancelled')),
    told: (progress) => {
      if (mine.ended || (progress.doneBytes < progress.totalBytes && Date.now() - last < 100)) return;
      last = Date.now();
      tell({ loading: true, saving: true, here: true, progress });
    },
  };
  copy = mine;
  tell({ loading: true, saving: true, here: true });
  try {
    return await run(stop.signal, mine.told);
  } finally {
    mine.ended = true;
    if (copy === mine) copy = null;
    tell({ loading: false });
  }
}

const bytes = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** A notice of the engine. True: it was one of a copy, and nobody else needs it. */
export function hearCopyNotice(notice: Record<string, unknown> | undefined): boolean {
  if (notice?.kind !== SAVE_AS_PROGRESS) return false;
  const { cancelToken, doneBytes, totalBytes } = notice;
  if (copy && cancelToken === copy.token && bytes(doneBytes) && bytes(totalBytes)) copy.told({ doneBytes: Math.min(doneBytes, totalBytes), totalBytes });
  return true;
}

export type CopyEnd = { success: true; ended: boolean } | { success: false; error: string };

/**
 * End the copy that is being made. `ended` false: it was finished already, or there is none. The press can come before the engine
 * has the copy: it knows none by that token yet, and is asked again for as long as the copy is waited for.
 */
export async function endCopy(cancel: (token: string) => Promise<BridgeResult<unknown>>, again = 100): Promise<CopyEnd> {
  const mine = copy;
  if (mine?.end) {
    mine.end();
    return { success: true, ended: true };
  }
  while (mine && !mine.ended) {
    const r = await cancel(mine.token);
    if (!r.ok) return { success: false, error: r.errorCode === 'METHOD_NOT_FOUND' ? 'The running engine cannot end a Save As.' : r.error ?? 'Save As could not be ended.' };
    const said = r.data as { cancelled?: unknown; why?: unknown } | null;
    if (said?.cancelled === true) return { success: true, ended: true };
    if (said?.why !== 'notRunning') break;
    await new Promise((resolve) => { setTimeout(resolve, again); });
  }
  return { success: true, ended: false };
}
