import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import type { LanePeaks, StemPeaks } from '@signalsandsorcery/arranger-ui';
import { useEffect, useRef, useState } from 'react';

import type { ArrangementPeaksReply } from '../../../shared/types/arrangement-editor.types';

/** How long the lanes wait for a burst of stem / doc changes to settle before re-asking. */
export const PEAKS_REFRESH_MS = 250;

export interface LanePeaksState {
  peaks: Record<string, StemPeaks>;
  /** The main side's key per track (the stem file + level set) — sent back as `have`. */
  keys: Record<string, string>;
}

export const EMPTY_PEAKS: LanePeaksState = { peaks: {}, keys: {} };

/**
 * Fold a reply into the held peaks: `same` entries keep their object, new
 * ones replace it, tracks missing from the reply drop. Returns `prev` itself
 * when nothing changed, so the timeline only redraws on a real change.
 */
export function mergePeaks(prev: LanePeaksState, reply: ArrangementPeaksReply): LanePeaksState {
  const peaks: Record<string, StemPeaks> = {};
  const keys: Record<string, string> = {};
  let changed = false;
  for (const [trackId, entry] of Object.entries(reply.tracks)) {
    if ('same' in entry) {
      const held = prev.peaks[trackId];
      if (held) {
        peaks[trackId] = held;
        keys[trackId] = entry.key;
      }
      continue;
    }
    peaks[trackId] = { loopFrames: entry.loopFrames, sampleRate: entry.sampleRate, levels: entry.levels };
    keys[trackId] = entry.key;
    changed = true;
  }
  if (!changed && Object.keys(prev.peaks).some((trackId: string): boolean => !(trackId in peaks))) changed = true;
  return changed ? { peaks, keys } : prev;
}

/** The layers a doc can play: its variants' host scenes and guest tracks (the refresh trigger). */
export function docLayerKey(doc: ArrangementDoc | null): string {
  if (!doc) return '';
  const parts = new Set<string>();
  for (const variant of Object.values(doc.variants)) {
    parts.add(`s:${variant.sceneId}`);
    for (const trackId of Object.keys(variant.layers)) parts.add(`t:${trackId}`);
  }
  return [...parts].sort().join(',');
}

/**
 * The lanes' waveforms (S-101): fetched when the project, the layers the
 * doc can play, or the stems (a render, a hot-swap — `stemsToken` is the
 * stems-status object) change; debounced, one request at a time. Unchanged
 * stems come back as `same` and keep their object.
 */
export function useLanePeaks(projectId: string | null, doc: ArrangementDoc | null, stemsToken: unknown): LanePeaks | null {
  const api = typeof window !== 'undefined' ? window.electronAPI?.arrangement : undefined;
  const [state, setState] = useState<LanePeaksState>(EMPTY_PEAKS);
  const held = useRef<LanePeaksState>(EMPTY_PEAKS);
  held.current = state;
  const layers = docLayerKey(doc);

  useEffect(() => {
    setState(EMPTY_PEAKS);
    held.current = EMPTY_PEAKS;
  }, [projectId]);

  useEffect(() => {
    if (!api?.getPeaks || !projectId || !layers) return undefined;
    let alive = true;
    const timer = setTimeout((): void => {
      void api
        .getPeaks({ have: held.current.keys })
        .then((reply): void => {
          if (!alive || !reply?.ok) return;
          setState((prev: LanePeaksState): LanePeaksState => mergePeaks(prev, reply.data));
        })
        .catch((): void => undefined);
    }, PEAKS_REFRESH_MS);
    return (): void => {
      alive = false;
      clearTimeout(timer);
    };
  }, [api, projectId, layers, stemsToken]);

  return Object.keys(state.peaks).length > 0 ? (state.peaks as LanePeaks) : null;
}
