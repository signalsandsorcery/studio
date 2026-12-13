import type { BridgeResult } from '../bridge-interface';
import type {
  DeckInfo,
  DeckListResult,
  DeckPhase,
  LaunchQuantisationType,
} from '../../shared/types/deck.types';
import type { EngineClientCore } from '../engine-client-core';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';
import { retryWhileEngineBusy, STOP_RETRY } from '../engine-busy';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Deck-control + native Clip Launcher methods (deck.*, clipLauncher.* RPCs) for
 * EngineClient, extracted as a mixin from engine-client.ts (god-file split
 * W8). Self-contained; reaches the transport via the protected callMethod.
 */
export function DeckClipLauncherMethods<TBase extends GConstructor<EngineClientCore>>(Base: TBase) {
  return class extends Base {
  /**
   * Get list of all decks with their current state
   */
  async deckList(): Promise<BridgeResult<DeckListResult>> {
    return this.callMethod<DeckListResult>('deck.list');
  }

  /**
   * Get state of a specific deck
   * @param deckId - Deck identifier (e.g., 'loop-a', 'loop-b')
   */
  async deckGetState(deckId: string): Promise<BridgeResult<DeckInfo>> {
    return this.callMethod<DeckInfo>('deck.getState', { deckId });
  }

  /**
   * Start playback on a deck
   * @param deckId - Deck to play
   */
  async deckPlay(deckId: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('deck.play', { deckId });
  }

  /**
   * Stop playback on a deck
   * @param deckId - Deck to stop
   */
  async deckStop(deckId: string): Promise<BridgeResult<void>> {
    // S-130: a Stop is never refused — retried through an engine stall until it lands.
    return retryWhileEngineBusy(() => this.callMethod<void>('deck.stop', { deckId }), STOP_RETRY);
  }

  /**
   * Stop all decks
   */
  async deckStopAll(): Promise<BridgeResult<void>> {
    return retryWhileEngineBusy(() => this.callMethod<void>('deck.stopAll'), STOP_RETRY); // S-130
  }

  /**
   * Set loop length in bars for a deck
   * @param deckId - Deck to configure
   * @param bars - Loop length in bars (1, 2, 4, 8, 16)
   */
  async deckSetLoopBars(deckId: string, bars: number): Promise<BridgeResult<void>> {
    // Validate bars
    const validBars = [1, 2, 4, 8, 16];
    if (!validBars.includes(bars)) {
      return {
        ok: false,
        error: `Invalid loop bars: ${bars}. Must be one of: ${validBars.join(', ')}`,
      };
    }
    return this.callMethod<void>('deck.setLoopBars', { deckId, bars });
  }

  /**
   * Get current phase within deck's loop
   * @param deckId - Deck to query
   * @returns Phase info (0.0-1.0 within loop)
   */
  async deckGetPhase(deckId: string): Promise<BridgeResult<DeckPhase>> {
    return this.callMethod<DeckPhase>('deck.getPhase', { deckId });
  }

  /**
   * Set the time signature for a specific deck. Stamps the DeckClock and the
   * clip-launcher DeckInfo (the Edit itself is written at launch via the
   * engine's deferred meter write). 4/4 is a no-op engine-side.
   * @param deckId - Deck to configure (e.g. 'loop-a')
   * @param numerator - Time signature numerator (positive integer)
   * @param denominator - Time signature denominator (positive integer)
   */
  async deckSetTimeSignature(
    deckId: string,
    numerator: number,
    denominator: number
  ): Promise<BridgeResult<{ success: boolean }>> {
    if (!Number.isInteger(numerator) || !Number.isInteger(denominator) || numerator <= 0 || denominator <= 0) {
      return {
        ok: false,
        error: `Time signature must be positive integers (got ${numerator}/${denominator})`,
      };
    }
    return this.callMethod<{ success: boolean }>('deck.setTimeSignature', {
      deckId,
      timeSigNumerator: numerator,
      timeSigDenominator: denominator,
    });
  }

  /**
   * Set BPM for a specific deck
   * @param deckId - Deck to configure
   * @param bpm - Beats per minute (20-960)
   */
  async deckSetBPM(deckId: string, bpm: number): Promise<BridgeResult<void>> {
    if (bpm < 20 || bpm > 960) {
      return {
        ok: false,
        error: `BPM must be between 20 and 960 (got ${bpm})`,
      };
    }
    return this.callMethod<void>('deck.setBPM', { deckId, bpm });
  }

  /**
   * Set global BPM (affects all decks)
   * @param bpm - Beats per minute (20-960)
   */
  async deckSetGlobalBPM(bpm: number): Promise<BridgeResult<void>> {
    if (bpm < 20 || bpm > 960) {
      return {
        ok: false,
        error: `BPM must be between 20 and 960 (got ${bpm})`,
      };
    }
    return this.callMethod<void>('deck.setGlobalBPM', { bpm });
  }

  /**
   * Add a track to a deck
   * @param trackId - Track to add
   * @param deckId - Deck to add track to
   */
  async deckAddTrack(trackId: string, deckId: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('deck.addTrack', { trackId, deckId });
  }

  /**
   * Set output device for a deck
   * @param deckId - Deck to configure
   * @param deviceId - Output device ID
   */
  async deckSetOutputDevice(deckId: string, deviceId: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('deck.setOutputDevice', { deckId, deviceId });
  }

  /**
   * Mute a deck
   * @param deckId - Deck to mute
   */
  async deckMute(deckId: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('deck.mute', { deckId });
  }

  /**
   * Unmute a deck
   * @param deckId - Deck to unmute
   */
  async deckUnmute(deckId: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('deck.unmute', { deckId });
  }

  /**
   * Assign a scene to a deck (move scene's FolderTrack into deck's FolderTrack)
   * This creates the proper bus hierarchy: Deck -> Scene -> Tracks
   * so that deck-level muting works correctly.
   *
   * @param sceneId - Scene to assign
   * @param deckId - Deck to assign the scene to
   */
  async assignSceneToDeck(
    sceneId: string,
    deckId: string
  ): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('deck.assignScene', {
      sceneId,
      deckId,
    });
  }

  /**
   * Clone a scene to a deck
   *
   * Unlike assignSceneToDeck which MOVES the scene, this creates a COPY.
   * The original scene stays in its current location (e.g., loop-a for editing)
   * and a clone is created under the target deck with independent routing.
   *
   * @param sourceSceneId - ID of the source scene to clone
   * @param deckId - ID of the deck to clone into (e.g., 'loop-b')
   * @param loopBars - Loop length in bars to apply to all cloned clips. Pass
   *                   the scene's `length_bars`. The C++ side previously read
   *                   this from `deck->getLoopBars()`, which raced with the
   *                   queued `setDeckLoopBars` and pinned 8/16-bar clips at
   *                   4 bars (silence-after-bar-4 bug).
   * @param timeSignature - Optional scene meter as "N/D". Cloned clip loop
   *                        ranges become loopBars × numerator denominator-unit
   *                        Edit beats. Omitted → wire params omitted (engine
   *                        default 4/4; old-engine compatible).
   * @returns The cloned scene's engine itemID
   */
  async cloneSceneToDeck(
    sourceSceneId: string,
    deckId: string,
    loopBars: number,
    timeSignature?: string
  ): Promise<BridgeResult<{ success: boolean; clonedSceneId: string }>> {
    const params: Record<string, unknown> = {
      sourceSceneId,
      deckId,
      loopBars,
    };
    if (timeSignature !== undefined) {
      // Single string→num/den conversion point for this wrapper.
      const meter = tryParseTimeSignature(timeSignature);
      if (!meter) {
        return {
          ok: false,
          error: `Invalid time signature '${timeSignature}' — expected "N/D" (e.g. "3/4")`,
        };
      }
      params.timeSigNumerator = meter.num;
      params.timeSigDenominator = meter.den;
    }
    return this.callMethod<{ success: boolean; clonedSceneId: string }>(
      'deck.cloneScene',
      params
    );
  }

  /**
   * Delete a cloned scene from a deck
   *
   * Removes the cloned FolderTrack and all its child tracks/clips.
   * Used when unloading a scene from a performance deck.
   *
   * @param clonedSceneId - The engine itemID of the cloned scene
   */
  async deleteClonedScene(
    clonedSceneId: string
  ): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('deck.deleteClone', {
      clonedSceneId,
    });
  }

  // ============================================
  // Clip Launcher Methods (the engine's native clip launcher)
  // ============================================

  /**
   * Enable/disable clip launcher mode
   *
   * When enabled, playback uses the engine's native clip launcher (LaunchHandle)
   * instead of the custom DeckClock-based timing.
   */
  async clipLauncherSetEnabled(
    enabled: boolean
  ): Promise<BridgeResult<{ success: boolean; enabled: boolean }>> {
    return this.callMethod<{ success: boolean; enabled: boolean }>(
      'clipLauncher.setEnabled',
      { enabled }
    );
  }

  /**
   * Check if clip launcher mode is enabled
   */
  async clipLauncherIsEnabled(): Promise<BridgeResult<{ enabled: boolean }>> {
    return this.callMethod<{ enabled: boolean }>('clipLauncher.isEnabled');
  }

  /**
   * Set launch quantisation type
   *
   * @param type Quantisation type (e.g., 'bar', 'beat', 'twoBar', 'fourBar')
   */
  async clipLauncherSetQuantisation(
    type: LaunchQuantisationType
  ): Promise<BridgeResult<{ success: boolean; quantisation: string }>> {
    return this.callMethod<{ success: boolean; quantisation: string }>(
      'clipLauncher.setQuantisation',
      { type }
    );
  }

  /**
   * Get current launch quantisation type
   */
  async clipLauncherGetQuantisation(): Promise<
    BridgeResult<{ quantisation: string }>
  > {
    return this.callMethod<{ quantisation: string }>(
      'clipLauncher.getQuantisation'
    );
  }
  };
}
