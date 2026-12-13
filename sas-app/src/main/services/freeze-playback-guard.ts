/**
 * Freeze Playback Guard — freezing NEVER happens under a running deck.
 *
 * A freeze/unfreeze is engine surgery on a live track: it clears the track's
 * clips, installs (or removes) the stem, and flips the whole sound chain
 * on/off. Doing that while a deck is playing produces exactly the artefacts
 * you'd expect — a dropout, a doubled voice (stem + live chain for the window
 * between `addAudioClip` and `setTrackSoundChainEnabled(false)`), or stuck
 * notes from an instrument that got disabled mid-note.
 *
 * The render lock already stops both decks for the RENDER (`withLock` in
 * transition-render-lock.ts), but a freeze reaches the engine on paths that
 * never acquire it:
 *   - re-using a cached stem (`freeze_hash` hit ⇒ no render, straight to the
 *     clip swap),
 *   - the clip swap + chain disable, which run AFTER the render lock released,
 *   - unfreeze, which never takes the lock at all.
 *
 * So the guard is a separate, cheap pre-flight at the top of every freeze
 * entry point: if any deck is playing (or mid-start), stop it, tell the user
 * why (toast), and only then proceed. If playback cannot be stopped, the
 * caller REFUSES the freeze — the user is asked to stop playback themselves
 * rather than getting silent engine surgery under live audio.
 *
 * Dependencies are injected (the `transition-render-lock` pattern) so tests
 * drive it without electron or a live engine. Unconfigured = no-op: freeze
 * still works in headless contexts (tests, CLI) where there is no playback.
 */

import type { DeckId } from '../../shared/types/deck.types';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Which side of the freeze primitive asked for the stop (drives toast copy). */
export type FreezeGuardOperation = 'freeze' | 'unfreeze';

export interface FreezePlaybackStopper {
  /**
   * Decks that are playing OR mid-start right now. "Mid-start" counts: a deck
   * in `preparing`/`starting` is about to make sound, and letting the freeze
   * race it is the same bug one beat later.
   */
  activeDecks(): DeckId[] | Promise<DeckId[]>;
  /** Stop everything. Must be safe to call when nothing is playing. */
  stopAll(): Promise<void>;
  /**
   * S-165: what the ENGINE says plays right now (the transport / the loop player), or null when it
   * can't tell. The app's flags (above) can be stale; this is the truth the guard refuses on.
   */
  engineActiveDecks?(): Promise<DeckId[] | null>;
  /** S-165: clear the app's stale "playing" flags for these decks (the engine says stopped). */
  reconcile?(decks: readonly DeckId[]): void;
}

export interface FreezePlaybackStoppedPayload {
  operation: FreezeGuardOperation;
  /** What is being frozen — a track name, or a scene name for the batch. */
  label: string;
  /** Decks that were stopped. */
  decks: DeckId[];
}

export type FreezePlaybackNotifier = (payload: FreezePlaybackStoppedPayload) => void;

export interface FreezePlaybackGuardOptions {
  stopper: FreezePlaybackStopper;
  /** Defaults to the BrowserWindow broadcast (`freeze:playback-stopped`). */
  notify?: FreezePlaybackNotifier;
}

export interface FreezePlaybackGuardResult {
  /** Decks found active when the guard ran (empty = nothing to do). */
  decks: DeckId[];
  /** True when the guard actually stopped playback for this operation. */
  stopped: boolean;
  /**
   * Set when playback was active and could NOT be stopped. The caller MUST
   * refuse the freeze in that case — the whole point of the guard is that no
   * freeze reaches the engine under live audio.
   */
  error?: string;
}

// ---------------------------------------------------------------------------
// Module-scoped configuration
// ---------------------------------------------------------------------------

let options: FreezePlaybackGuardOptions | null = null;
let warnedUnconfigured = false;

/** Wire production dependencies. Call once at bootstrap (main/index.ts). */
export function configureFreezePlaybackGuard(opts: FreezePlaybackGuardOptions): void {
  options = opts;
  warnedUnconfigured = false;
}

/** Drop the configuration (tests, shutdown). */
export function resetFreezePlaybackGuardForTests(): void {
  options = null;
  warnedUnconfigured = false;
}

/** True once `configureFreezePlaybackGuard` has run. */
export function isFreezePlaybackGuardConfigured(): boolean {
  return options !== null;
}

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

/**
 * Stop playback so a freeze/unfreeze can touch the engine safely.
 *
 * Never throws: a failure comes back as `error` so the caller can map it onto
 * its own error taxonomy (track-freeze-service raises `playback_active`).
 *
 * @param operation which half of the primitive is asking (toast copy)
 * @param label     the track (or scene) name to name in the toast
 */
export async function ensurePlaybackStoppedForFreeze(
  operation: FreezeGuardOperation,
  label: string
): Promise<FreezePlaybackGuardResult> {
  if (!options) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.warn(
        '[FreezePlaybackGuard] not configured — freeze/unfreeze will not stop playback. ' +
          'Call configureFreezePlaybackGuard({ stopper }) at bootstrap.'
      );
    }
    return { decks: [], stopped: false };
  }

  let active: DeckId[];
  try {
    active = await options.stopper.activeDecks();
  } catch (err) {
    // We could not even ASK whether playback is running. Treat that as "not
    // playing": refusing every freeze because a status probe glitched would
    // be worse than the race it protects against, and the render lock still
    // stops the decks on the render path.
    console.warn('[FreezePlaybackGuard] activeDecks() failed — proceeding without a stop:', err);
    return { decks: [], stopped: false };
  }
  if (active.length === 0) return { decks: [], stopped: false };

  console.log(
    `[FreezePlaybackGuard] ${operation} of "${label}" requested while ${active.join(', ')} ` +
      'active — stopping playback first'
  );
  try {
    await options.stopper.stopAll();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { decks: active, stopped: false, error: message };
  }

  // Verify the stop actually landed. An engine that accepted the RPC but kept
  // playing must not be handed a freeze — the caller refuses instead.
  try {
    const stillActive = await options.stopper.activeDecks();
    if (stillActive.length > 0) {
      // S-165: the app's flags can outlive the audio (a Play that confirmed after a Stop). Refuse only
      // what the ENGINE still plays; a stale flag is cleared and the freeze goes ahead.
      const engineActive = (await options.stopper.engineActiveDecks?.().catch((): null => null)) ?? null;
      const reallyPlaying = engineActive === null ? stillActive : stillActive.filter((d) => engineActive.includes(d));
      if (reallyPlaying.length > 0) {
        return {
          decks: active,
          stopped: false,
          error: `${reallyPlaying.join(', ')} still playing after the stop request`,
        };
      }
      console.warn(
        `[FreezePlaybackGuard] the app still marked ${stillActive.join(', ')} playing, but the engine has stopped — stale state cleared`
      );
      options.stopper.reconcile?.(stillActive);
    }
  } catch {
    /* post-stop probe is best-effort — the stop itself reported success */
  }

  const payload: FreezePlaybackStoppedPayload = { operation, label, decks: active };
  try {
    (options.notify ?? defaultFreezePlaybackNotifier)(payload);
  } catch (err) {
    console.warn('[FreezePlaybackGuard] notifier failed (non-fatal):', err);
  }
  return { decks: active, stopped: true };
}

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

/** Best-effort renderer poke → the "Playback stopped" toast. */
export function defaultFreezePlaybackNotifier(payload: FreezePlaybackStoppedPayload): void {
  void (async (): Promise<void> => {
    try {
      const { BrowserWindow } = await import('electron');
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send('freeze:playback-stopped', payload);
      }
    } catch {
      /* headless (tests, CI) — no window to poke */
    }
  })();
}

/**
 * The production stopper: the DeckOperationManager FSM plus the
 * PlaybackRuleEngine's own `isPlaying` bookkeeping, unioned. Two sources
 * because they can legitimately disagree — the FSM knows about a deck that is
 * still `preparing` (no audio yet, but about to), while the rule engine is the
 * one that survives paths which bypass the FSM (tool-driven `deck_play`, the
 * render lock's own deckController).
 *
 * Stopping goes through `PlaybackRuleEngine.stopAllDecks()` — the complete
 * path (mutes active scenes, uses `performanceDeckStopAndReset` for loop-b per
 * the deck rules, clears its queue) — then forces both FSM slots to idle and
 * stops the transport, mirroring what the `deck:stop` IPC handler does so the
 * UI's play buttons don't stay lit over silence.
 */
export function createDefaultFreezePlaybackStopper(): FreezePlaybackStopper {
  const DECKS: DeckId[] = ['loop-a', 'loop-b'];
  return {
    async activeDecks(): Promise<DeckId[]> {
      const active = new Set<DeckId>();
      try {
        const { getDeckOperationManager } = await import('./deck-operation-manager');
        const manager = getDeckOperationManager();
        for (const deckId of DECKS) {
          const state = manager.getState(deckId);
          if (state !== 'idle' && state !== 'error') active.add(deckId);
        }
      } catch (err) {
        console.warn('[FreezePlaybackGuard] deck FSM probe failed:', err);
      }
      try {
        const { getPlaybackRuleEngine } = await import('./playback-rule-engine');
        for (const [deckId, state] of getPlaybackRuleEngine().getAllDeckStates()) {
          if (state.isPlaying) active.add(deckId);
        }
      } catch (err) {
        console.warn('[FreezePlaybackGuard] rule-engine probe failed:', err);
      }
      return DECKS.filter((d) => active.has(d));
    },

    async engineActiveDecks(): Promise<DeckId[] | null> {
      // S-165: the engine's own word — the same reads as the rule engine's playback watchdog.
      try {
        const { getSharedEngine } = await import('../../audio-engine/engine-client');
        const engine = await getSharedEngine();
        const [transport, loopB] = await Promise.all([engine.transportGetState(), engine.performanceDeckGetState()]);
        if (!transport.ok || !transport.data || !loopB.ok || !loopB.data) return null;
        return DECKS.filter((d) => (d === 'loop-b' ? loopB.data?.isPlaying === true : transport.data?.isPlaying === true));
      } catch {
        return null;
      }
    },

    reconcile(decks: readonly DeckId[]): void {
      void (async (): Promise<void> => {
        const { getPlaybackRuleEngine } = await import('./playback-rule-engine');
        const { getDeckOperationManager } = await import('./deck-operation-manager');
        for (const d of decks) {
          getPlaybackRuleEngine().syncPlayingState(d, false);
          getDeckOperationManager().forceIdle(d);
        }
      })();
    },

    async stopAll(): Promise<void> {
      const { getPlaybackRuleEngine } = await import('./playback-rule-engine');
      const result = await getPlaybackRuleEngine().stopAllDecks();
      if (!result.success) {
        throw new Error(result.error ?? 'stopAllDecks failed');
      }

      const { getDeckOperationManager } = await import('./deck-operation-manager');
      const manager = getDeckOperationManager();
      for (const deckId of DECKS) manager.forceIdle(deckId);

      // Transport + panic, exactly as `deck:stop` does: stopping the decks
      // leaves the legacy engine's transport running (and stuck notes behind it) when
      // another deck was sharing it.
      try {
        const { getSharedEngine } = await import('../../audio-engine/engine-client');
        const engine = await getSharedEngine();
        // S-468 (R10): both replies are read; a refusal is a returned {ok:false}, which the catch never saw.
        const stopped = await engine.transportStop();
        if (!stopped.ok) console.warn(`[FreezePlaybackGuard] transport stop failed (non-fatal): ${stopped.error ?? 'engine error'}`);
        const { sendMidiPanic } = await import('./deck-stop-service');
        await sendMidiPanic(engine, 'freeze stopAll');
      } catch (err) {
        console.warn('[FreezePlaybackGuard] transport stop / midiPanic failed (non-fatal):', err);
      }
    },
  };
}
