import { useCallback, useMemo, useRef } from 'react';
import { PluginError, type PluginHost } from '../types/plugin-sdk.types';

/** One run of a track's generation. */
export interface GenerationRun {
  /** The panel's host for this run: what it asks the AI service for belongs to the track, and a stop ends it. */
  host: PluginHost;
  /** Whether this error says that the run was stopped, or its track deleted: no failure, and nothing to tell. */
  wasStopped(error: unknown): boolean;
  /** When the run is over. */
  end(): void;
}

export interface GenerationStops {
  begin(trackId: string): GenerationRun;
  /** Stops what is generated for the track; the track keeps what it had. Nothing happens when nothing runs. */
  stop(trackId: string): void;
}

const errorOf = (error: unknown): { code?: unknown; details?: { trackId?: unknown } } => (typeof error === 'object' && error !== null ? error : {});

function runFor(host: PluginHost, trackId: string, signal: AbortSignal): Omit<GenerationRun, 'end'> {
  const options = { trackId, signal };
  // Until its first notes or sound are in the track a run can be stopped, also when it has its answer already. From
  // then on it goes through to its end: a half-written group is worse than a new one.
  let writing = false;
  let stopped = false;
  const isStopped = (): boolean => !writing && (stopped || signal.aborted);
  const goOn = (): void => {
    if (isStopped()) throw new PluginError('CANCELLED', 'Generating was stopped.', { reason: 'STOPPED', trackId });
  };
  /** Remembers a stop: a panel that asks twice goes on without a second answer. */
  const ask = async <T>(answer: Promise<T>): Promise<T> => {
    try {
      return await answer;
    } catch (error: unknown) {
      if (errorOf(error).code === 'CANCELLED') stopped = true;
      throw error;
    }
  };
  const own: Partial<PluginHost> = {
    generateWithLLM: (request) => ask(host.generateWithLLM(request, options)),
    generateWithLLMTools: (request) => ask(host.generateWithLLMTools(request, options)),
    generateAudioTexture: (request) => ask(host.generateAudioTexture(request, options)),
    createTrack: async (...args) => { goOn(); return host.createTrack(...args); },
    writeMidiClip: async (...args) => { goOn(); writing = true; return host.writeMidiClip(...args); },
    writeAudioClip: async (...args) => { goOn(); writing = true; return host.writeAudioClip(...args); },
  };
  return {
    host: Object.create(host, Object.getOwnPropertyDescriptors(own)) as PluginHost,
    wasStopped: (error) => {
      const { code, details } = errorOf(error);
      return isStopped() || (code === 'TRACK_NOT_FOUND' && details?.trackId === trackId);
    },
  };
}

/**
 * Lets a panel stop what it generates, per track:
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
  const begin = useCallback((trackId: string): GenerationRun => {
    const control = new AbortController();
    running.current.set(trackId, control);
    return {
      ...runFor(host, trackId, control.signal),
      end: () => { if (running.current.get(trackId) === control) running.current.delete(trackId); },
    };
  }, [host]);
  const stop = useCallback((trackId: string): void => running.current.get(trackId)?.abort(), []);
  return useMemo(() => ({ begin, stop }), [begin, stop]);
}
