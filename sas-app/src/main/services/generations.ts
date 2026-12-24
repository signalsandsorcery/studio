/**
 * What is being generated right now, and how it is stopped. A panel's request to the AI service runs as a generation:
 * the panel stops it by its signal, an agent by `cancel_job`, and it stops by itself when its track is deleted or the
 * project is closed. A background job is stopped the same way. The request to the service is then really cut off: the
 * code that sends it reads `generationSignal()`, and nobody in between has to hand the signal on.
 */
import { AsyncLocalStorage } from 'async_hooks';
import { PluginError } from '../../shared/types/plugin-sdk.types';

export interface Generation {
  id: string;
  pluginId: string;
  method: string;
  trackId?: string;
  startedAt: string;
}

const running = new Map<string, { about: Generation; stop: AbortController; trackSeen: boolean }>();
const signals = new AsyncLocalStorage<AbortSignal>();

/** The signal of the generation or the job this code runs for. */
export const generationSignal = (): AbortSignal | undefined => signals.getStore();

/** Runs work that a signal stops, also within work that another one stops. */
export function withGenerationSignal<T>(signal: AbortSignal, work: () => T): T {
  const outer = signals.getStore();
  return signals.run(outer ? AbortSignal.any([outer, signal]) : signal, work);
}

/** Waits before another try; a stop ends the wait and throws its reason. */
export async function pauseGeneration(ms: number): Promise<void> {
  const signal = signals.getStore();
  await new Promise<void>((resolve) => {
    const done = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
  signal?.throwIfAborted();
}

/** Why a generation ended early, as its panel gets it. */
export const generationStopped = (message: string, reason: 'STOPPED' | 'TRACK_DELETED', trackId?: string): PluginError =>
  new PluginError('CANCELLED', message, { reason, ...(trackId ? { trackId } : {}) });

export const listGenerations = (): Generation[] => [...running.values()].map(({ about }) => ({ ...about }));

/** Stops what is named; answers what was stopped. */
export function stopGenerations(which: (about: Generation) => boolean, why: (about: Generation) => PluginError): Generation[] {
  const stopped = [...running.values()].filter(({ about, stop }) => !stop.signal.aborted && which(about));
  for (const { about, stop } of stopped) stop.abort(why(about));
  return stopped.map(({ about }) => ({ ...about }));
}

/** A track that was in the project and is there no more, however it went: deleted, undone, or its project closed. */
async function watchTracks(): Promise<() => void> {
  const [{ DomainEventBus }, { activeCoreDocument }, { findCoreTrack }, { onCoreProjectStateChanged }] = await Promise.all([
    import('./domain-event-bus'), import('./core-document-runtime'), import('./core-document'), import('./core-project-state'),
  ]);
  const look = (): void => {
    const project = activeCoreDocument()?.doc.project;
    for (const one of running.values()) {
      if (!one.about.trackId) continue;
      if (project && findCoreTrack(project, one.about.trackId)) one.trackSeen = true;
      else if (one.trackSeen) one.stop.abort(generationStopped('The track was deleted while this was running. Nothing was written.', 'TRACK_DELETED', one.about.trackId));
    }
  };
  const off = [DomainEventBus.getInstance().subscribe('core:document-changed', look), onCoreProjectStateChanged(look)];
  const end = (): void => off.forEach((one) => one());
  try { look(); } catch (error: unknown) { end(); throw error; }
  return end;
}

export async function runGeneration<T>(about: Omit<Generation, 'startedAt'>, work: () => Promise<T>): Promise<T> {
  const stop = new AbortController();
  running.set(about.id, { about: { ...about, startedAt: new Date().toISOString() }, stop, trackSeen: false });
  let end: (() => void) | null = null;
  try {
    if (about.trackId) end = await watchTracks();
    const result = await withGenerationSignal(stop.signal, work);
    stop.signal.throwIfAborted();
    return result;
  } catch (error: unknown) {
    // The reason, not what the cut-off request made of it on its way here.
    throw stop.signal.aborted ? stop.signal.reason : error;
  } finally {
    end?.();
    running.delete(about.id);
  }
}
