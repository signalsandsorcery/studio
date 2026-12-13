/**
 * RenderLockToastListener — Phase 3 #4.
 *
 * Renders nothing. Watches the transition render-lock state and fires a
 * toast on every acquire (`isRendering` rising edge) so the user knows
 * playback may have been auto-stopped to make room for the render.
 *
 * The C++ stop-the-world implementation already paused both decks before
 * the render body runs (see `transition-render-lock.ts` deckController),
 * but without a UI signal the user only sees their playback "mysteriously
 * stop" — the toast names the cause.
 *
 * Behavior:
 *   - One toast per acquire. The lock can only be acquired by one render
 *     at a time, so this naturally rate-limits.
 *   - Suppresses the toast on the very first render-started after mount
 *     (a render in flight when the renderer mounts shouldn't surprise the
 *     user with a backdated message).
 *   - Title differs by `kind`: 'transition' uses the transition wording,
 *     'scene-mastering' uses scene wording.
 *   - BACKGROUND work never toasts (S-115): the arranger's stem prep runs only
 *     while nothing plays and steps aside the moment the user needs the
 *     engine — the arrangement pane shows it calmly ("Preparing 3/12…").
 */


import { useEffect, useRef } from 'react';
import { useTransitionRenderState } from '../hooks/useTransitionRenderState';
import { BACKGROUND_RENDER_KINDS } from '../hooks/render-lock-kinds';
import { useToast } from '../contexts/ToastContext';

export function RenderLockToastListener(): null {
  const { isRendering, kind } = useTransitionRenderState();
  const { showToast } = useToast();
  const wasRenderingRef = useRef<boolean>(false);
  const mountSeenInitialRef = useRef<boolean>(false);

  useEffect(() => {
    const wasRendering = wasRenderingRef.current;
    wasRenderingRef.current = isRendering;

    // First effect run: just record the current state. Don't toast a render
    // that started before we mounted — user sees the in-progress UI but
    // doesn't need a toast for an event they "missed".
    if (!mountSeenInitialRef.current) {
      mountSeenInitialRef.current = true;
      return;
    }

    // Rising edge: false → true. Title/message name the ACTUAL lock holder —
    // the lock outgrew transitions (mastering, exports, track freezes all
    // hold it) and "transition render" for a freeze reads as a wrong alert.
    if (!wasRendering && isRendering) {
      if (kind && BACKGROUND_RENDER_KINDS.has(kind)) return;
      const copy: Record<string, { title: string; message: string }> = {
        'scene-mastering': {
          title: 'Scene render in progress',
          message: 'Playback paused while the scene re-renders.',
        },
        'track-freeze': {
          title: 'Freezing track',
          message: 'Playback paused while the freeze stem renders.',
        },
        'ableton-export': {
          title: 'Ableton export in progress',
          message: 'Playback paused while stems render for export.',
        },
        'arrangement-export': {
          title: 'Exporting the arrangement',
          message: 'Playback paused while the arrangement renders.',
        },
        'track-bounce-export': {
          title: 'Bouncing a track',
          message: 'Playback paused while the track renders.',
        },
        'anchor-mix': {
          title: 'Measuring the mix',
          message: 'Playback paused while the anchor mix is measured.',
        },
        'arranger-push': {
          title: 'Preparing the arranger',
          message: 'Playback paused while stems render for the arranger.',
        },
      };
      const chosen = (kind && copy[kind]) || {
        title: 'Transition render in progress',
        message: 'Playback paused while the transition renders.',
      };
      showToast({ type: 'info', ...chosen, duration: 3000 });
    }
  }, [isRendering, kind, showToast]);

  return null;
}
