import { useCallback, useMemo, useRef } from 'react';
import { holdCreation } from './useOneCreation';
import { PluginError, type PluginHost } from '../types/plugin-sdk.types';

/** One run of a generation. */
export interface GenerationRun {
  /** The panel's host for this run: what it asks the AI service for belongs to it, and a stop ends it. */
  host: PluginHost;
  /** From here on the run goes through to its end, as it does from its first notes or sound on. Throws when it is stopped. */
  commit(): void;
  /** Whether Stop was asked for, also when the run goes through to its end: nothing more is to be begun after it. */
  stopAsked(): boolean;
  /** Whether this error says that the run was stopped, or its track deleted: no failure, and nothing to tell. */
  wasStopped(error: unknown): boolean;
  /** When the run is over. */
  end(): void;
}

export interface GenerationStops {
  /** `id`: the track that it generates for; or, for `'panel'`, any name for something that is no track yet. */
  begin(id: string, of?: 'track' | 'panel'): GenerationRun;
  /** Stops what is generated under this id; a track keeps what it had. Nothing happens when nothing runs. */
  stop(id: string): void;
}

const errorOf = (error: unknown): { code?: unknown; details?: { trackId?: unknown } } => (typeof error === 'object' && error !== null ? error : {});

function runFor(host: PluginHost, trackId: string | undefined, signal: AbortSignal): Omit<GenerationRun, 'end'> {
  const options = { ...(trackId ? { trackId } : {}), signal };
  // Until its first notes or sound are in the track a run can be stopped, also when it has its answer already. From
  // then on it goes through to its end: a half-written group is worse than a new one.
  let writing = false;
  let stopped = false;
  const isStopped = (): boolean => !writing && (stopped || signal.aborted);
  const goOn = (): void => {
    if (isStopped()) throw new PluginError('CANCELLED', 'Generating was stopped.', { reason: 'STOPPED', ...(trackId ? { trackId } : {}) });
  };
  const commit = (): void => { goOn(); writing = true; };
  /** Remembers a stop: a panel that asks twice goes on without a second answer. */
  const ask = async <T>(answer: Promise<T>): Promise<T> => {
    try {
      return await answer;
    } catch (error: unknown) {
      if (errorOf(error).code === 'CANCELLED') stopped = true;
      throw error;
    }
  };
  /** `to` with the checks of this run; what it makes for one Undo step has them as well. */
  const checked = (to: PluginHost): PluginHost => Object.create(to, Object.getOwnPropertyDescriptors({
    generateWithLLM: (request) => ask(to.generateWithLLM(request, options)),
    generateWithLLMTools: (request) => ask(to.generateWithLLMTools(request, options)),
    generateAudioTexture: (request) => ask(to.generateAudioTexture(request, options)),
    createTrack: async (...args) => { goOn(); return to.createTrack(...args); },
    writeMidiClip: async (...args) => { commit(); return to.writeMidiClip(...args); },
    writeAudioClip: async (...args) => { commit(); return to.writeAudioClip(...args); },
    asOneUndoStep: () => checked(to.asOneUndoStep?.() ?? to),
  } satisfies Partial<PluginHost>)) as PluginHost;
  return {
    host: checked(host),
    commit,
    stopAsked: () => stopped || signal.aborted,
    wasStopped: (error) => {
      const { code, details } = errorOf(error);
      return isStopped() || (trackId !== undefined && code === 'TRACK_NOT_FOUND' && details?.trackId === trackId);
    },
  };
}

/**
 * Lets a panel stop what it generates, for each track on its own:
 *
 * const run = stops.begin(trackId);
 * try { await run.host.generateWithLLM(request); ... }
 * catch (error) { if (!run.wasStopped(error)) host.showToast('error', 'Generation failed', ...); }
 * finally { run.end(); }
 *
 * @since SDK 3.25.0
 */
export function useGenerationStops(host: PluginHost): GenerationStops {
  const running = useRef(new Map<string, AbortController>());
  const begin = useCallback((id: string, of: 'track' | 'panel' = 'track'): GenerationRun => {
    const control = new AbortController();
    running.current.set(id, control);
    const release = holdCreation(host);
    return {
      ...runFor(host.inThisScene?.() ?? host, of === 'track' ? id : undefined, control.signal),
      end: () => { release(); if (running.current.get(id) === control) running.current.delete(id); },
    };
  }, [host]);
  const stop = useCallback((id: string): void => running.current.get(id)?.abort(), []);
  return useMemo(() => ({ begin, stop }), [begin, stop]);
}
