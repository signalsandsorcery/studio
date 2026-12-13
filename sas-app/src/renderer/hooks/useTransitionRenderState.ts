/**
 * useTransitionRenderState — Phase 6
 *
 * Subscribes to transition render-lock broadcasts and exposes whether a
 * render is currently in progress plus the last progress message. Any UI
 * component that offers a "play" button should call this hook and disable
 * playback when `isRendering` is true — the main-process IPC guards will
 * refuse deck-start calls during a render anyway (Phase 4), but disabling
 * the button up-front avoids surprise error toasts.
 *
 * Usage:
 *   const { isRendering, progressStage, progressDetail } = useTransitionRenderState();
 *   <button disabled={isRendering}>Play</button>
 *
 * The hook is safe to call when `window.electronAPI` is undefined (e.g. in
 * storybook / jsdom unit tests without the preload bridge) — it just stays
 * in the "idle" state forever.
 */

import { useEffect, useState, useCallback } from 'react';

import { BACKGROUND_RENDER_KINDS } from './render-lock-kinds';

export { BACKGROUND_RENDER_KINDS } from './render-lock-kinds';

export interface TransitionRenderState {
  /** True between render-started and render-finished broadcasts. */
  isRendering: boolean;
  /**
   * A render the user started holds the lock (a transition, a freeze, an
   * export…): playback controls wait. False for background work, which
   * steps aside when Play is pressed (S-115).
   */
  blocksPlayback: boolean;
  /** Current transition id that holds the lock, or null when idle. */
  transitionId: string | null;
  /** Last progress stage string emitted during the current render. */
  progressStage: string | null;
  /** Optional per-stage detail (e.g. "2/8" for stem rendering). */
  progressDetail: string | null;
  /**
   * Last finish status — cleared on the next render-started. Includes
   * the transition id of the lock holder at finish time so callers can
   * gate toast surfacing on "did MY transition fail" vs. someone
   * else's. Without the id, sibling cards would all toast for the same
   * failure. `transitionId` is null when the broadcast didn't carry one
   * (e.g. force-release with no holder).
   */
  lastFinish: {
    success: boolean;
    error: string | null;
    transitionId: string | null;
  } | null;
  /**
   * What KIND of work is currently holding the lock. The transition UI
   * disables its action buttons for any kind, but only displays per-stage
   * progress for `'transition'` (other kinds, like `'scene-mastering'`,
   * have their own dedicated UI surfaces).
   */
  kind: string | null;
}

type RenderLockEvent = {
  type: 'transition:render-started' | 'transition:render-progress' | 'transition:render-finished';
  transitionId?: string;
  stage?: string;
  detail?: string;
  success?: boolean;
  error?: string;
  kind?: string;
};

interface ElectronAPISurface {
  transition?: {
    onRenderLockEvent?: (callback: (data: RenderLockEvent) => void) => () => void;
  };
}

function readElectronAPI(): ElectronAPISurface | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { electronAPI?: ElectronAPISurface }).electronAPI ?? null;
}

export function useTransitionRenderState(): TransitionRenderState {
  const [state, setState] = useState<TransitionRenderState>({
    isRendering: false,
    blocksPlayback: false,
    transitionId: null,
    progressStage: null,
    progressDetail: null,
    lastFinish: null,
    kind: null,
  });

  const handleEvent = useCallback((ev: RenderLockEvent) => {
    console.log(`[useTransitionRenderState] event=${ev.type} kind=${ev.kind ?? 'transition'} transitionId=${ev.transitionId ?? 'null'} stage=${ev.stage ?? 'null'} success=${ev.success ?? 'n/a'}`);
    if (ev.type === 'transition:render-started') {
      setState({
        isRendering: true,
        blocksPlayback: !BACKGROUND_RENDER_KINDS.has(ev.kind ?? 'transition'),
        transitionId: ev.transitionId ?? null,
        progressStage: null,
        progressDetail: null,
        lastFinish: null,
        kind: ev.kind ?? 'transition',
      });
    } else if (ev.type === 'transition:render-progress') {
      setState((prev) => ({
        ...prev,
        // A progress event implies we're mid-render even if the start event
        // was missed (e.g. UI mounted after render began).
        isRendering: true,
        blocksPlayback: !BACKGROUND_RENDER_KINDS.has(ev.kind ?? prev.kind ?? 'transition'),
        transitionId: ev.transitionId ?? prev.transitionId,
        progressStage: ev.stage ?? prev.progressStage,
        progressDetail: ev.detail ?? null,
        kind: ev.kind ?? prev.kind ?? 'transition',
      }));
    } else {
      setState((prev) => ({
        isRendering: false,
        blocksPlayback: false,
        transitionId: null,
        progressStage: null,
        progressDetail: null,
        lastFinish: {
          success: ev.success === true,
          error: ev.error ?? null,
          // Prefer the broadcast's transitionId; fall back to whatever
          // we last saw mid-render so siblings can still match on it.
          transitionId: ev.transitionId ?? prev.transitionId,
        },
        kind: null,
      }));
    }
  }, []);

  useEffect(() => {
    const api = readElectronAPI();
    const subscribe = api?.transition?.onRenderLockEvent;
    if (!subscribe) return;
    const cleanup = subscribe(handleEvent);
    return () => { cleanup(); };
  }, [handleEvent]);

  return state;
}
