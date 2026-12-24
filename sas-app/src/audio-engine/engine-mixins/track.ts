import { METHOD_NOT_FOUND, type BridgeResult, type MaterializeChainOutcome, type SoundChainToggleResult, type TrackInfo } from '../bridge-interface';
import type { EngineClientCore } from '../engine-client-core';
import { mixQueueOf } from '../engine-busy';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Track-operations methods (track.* RPCs) for EngineClient, extracted as a
 * mixin from engine-client.ts (god-file split W8). Self-contained: reaches the
 * transport via the protected callMethod; getTrackList is used internally.
 */
export function TrackMethods<TBase extends GConstructor<EngineClientCore>>(Base: TBase) {
  return class extends Base {
  /**
   * Create a track in the engine.
   * @param name - Display name for the track
   * @param index - Optional position (-1 = append)
   * @param sceneId - Scene to assign the track to. Required — every track must belong to a scene.
   *                  Creation + assignment is atomic; the track is rolled back if assignment fails.
   * @param appTrackId - App-owned stable id (the DB UUID) to stamp on the track so it can be
   *                  re-linked after reopen WITHOUT matching on the display name. Strongly
   *                  recommended for every persisted track; omit only for throwaway tracks.
   */
  async createTrack(name: string, index?: number, sceneId?: string, appTrackId?: string): Promise<BridgeResult<string>> {
    const params: Record<string, unknown> = { name };
    if (index !== undefined) {
      params.index = index;
    }
    if (sceneId !== undefined) {
      params.sceneId = sceneId;
    }
    if (appTrackId !== undefined && appTrackId !== '') {
      params.appTrackId = appTrackId;
    }
    return this.callMethod<string>('track.create', params);
  }

  /**
   * Stamp the app-owned stable id (DB UUID) onto an EXISTING engine track.
   * Persists on the track's ValueTree (survives save/reload). Used to heal a
   * legacy track that was reconnected by name, or to assign an id to a pooled
   * track. `createTrack` sets it at birth via the `appTrackId` param.
   */
  async setTrackAppId(trackId: string, appId: string): Promise<BridgeResult<boolean>> {
    const result = await this.callMethod<{ success: boolean }>('track.setAppId', { trackId, appId });
    if (!result.ok) {
      return { ...result, ok: false, data: undefined };
    }
    return { ok: true, data: result.data?.success ?? false };
  }

  /**
   * Delete a track from the engine.
   * IMPORTANT: This method checks the engine response's `success` field
   * to ensure the track was actually deleted.
   * @returns BridgeResult with success status - ok=true only if track was deleted
   */
  async deleteTrack(trackId: string): Promise<BridgeResult<boolean>> {
    const result = await this.callMethod<{ success: boolean }>('track.delete', { trackId });

    if (!result.ok) {
      return { ...result, ok: false, data: undefined };
    }

    // Check the actual success field of the engine response
    const success = result.data?.success ?? false;
    if (!success) {
      return {
        ok: false,
        error: `Track ${trackId} not found in audio engine or deletion failed`,
        errorCode: 'TRACK_NOT_FOUND',
      };
    }

    console.log(`[EngineClient] ✓ Successfully deleted track ${trackId} from audio engine`);
    return { ok: true, data: true };
  }

  /**
   * Delete all tracks from the engine.
   * Uses the engine's track.deleteAll method, which deletes every track without addressing them by ID,
   * so it works correctly even with duplicate track IDs from corrupted .sas files.
   * @returns Result with number of tracks deleted
   */
  async deleteAllTracks(): Promise<BridgeResult<{ deleted: number; total: number; errors: string[] }>> {
    try {
      // Get count before deletion for reporting
      const listResult = await this.getTrackList();
      const totalBefore = listResult.ok && listResult.data ? listResult.data.length : 0;

      if (totalBefore === 0) {
        console.log('[EngineClient] No tracks to delete');
        return {
          ok: true,
          data: { deleted: 0, total: 0, errors: [] },
        };
      }

      console.log(`[EngineClient] Deleting all ${totalBefore} tracks via track.deleteAll...`);

      // One engine call that deletes every track (handles duplicate IDs)
      const result = await this.callMethod<{ deleted: number }>('track.deleteAll');

      if (!result.ok) {
        return {
          ok: false,
          error: result.error,
          data: { deleted: 0, total: totalBefore, errors: [result.error || 'Unknown error'] },
        };
      }

      const deletedCount = result.data?.deleted ?? 0;

      // Verify all tracks are gone
      const verifyResult = await this.getTrackList();
      const remainingCount = verifyResult.ok && verifyResult.data ? verifyResult.data.length : 0;

      if (remainingCount > 0) {
        console.warn(`[EngineClient] ⚠️ ${remainingCount} tracks still remain after deleteAll`);
        return {
          ok: false,
          data: { deleted: deletedCount, total: totalBefore, errors: [`${remainingCount} tracks remain`] },
          error: `${remainingCount} tracks still remain after deleteAll`
        };
      }

      console.log(`[EngineClient] ✓ Deleted all ${deletedCount} tracks successfully`);
      return {
        ok: true,
        data: { deleted: deletedCount, total: totalBefore, errors: [] },
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async getTrackList(): Promise<BridgeResult<TrackInfo[]>> {
    return this.callMethod<TrackInfo[]>('track.list');
  }

  async getTrackInfo(trackId: string): Promise<BridgeResult<TrackInfo>> {
    return this.callMethod<TrackInfo>('track.info', { trackId });
  }

  async setTrackName(trackId: string, name: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('track.setName', { trackId, name });
  }

  // S-130: mute / solo / volume / pan are absolute, so a set the engine refuses
  // while stalled (ENGINE_BUSY_*) is queued and re-sent — the LATEST value per
  // track + property wins — and the caller hears "accepted", never an error.
  async setTrackMute(trackId: string, muted: boolean): Promise<BridgeResult<void>> {
    return mixQueueOf(this).set(`${trackId}|mute`, () => this.callMethod<void>('track.setMute', { trackId, muted }));
  }

  async setTrackSolo(trackId: string, solo: boolean): Promise<BridgeResult<void>> {
    return mixQueueOf(this).set(`${trackId}|solo`, () => this.callMethod<void>('track.setSolo', { trackId, solo }));
  }

  /**
   * Enable/disable a track's SOUND chain in one structural sweep — every
   * plugin except the mixer surface (Volume & Pan, Level Meter; identified
   * engine-side by built-in type, never by name). Track freeze uses this so
   * the frozen stem plays through the live fader while the instrument/FX are
   * silent (deep-freeze-and-export.md §5.2). Returns the toggled count.
   */
  async setTrackSoundChainEnabled(trackId: string, enabled: boolean): Promise<BridgeResult<SoundChainToggleResult>> {
    // S-161 (engine L1.1): an enable of a still-dormant chain replies at once with `materializing` > 0
    // and switches the chain on later, with `trackChainMaterialized`. A disable cancels pending wakes.
    return this.callMethod<SoundChainToggleResult>('track.setSoundChainEnabled', {
      trackId,
      enabled,
    });
  }

  /**
   * S-151 (engine L1.1): wake a track's dormant plugins while its chain stays disabled — a frozen
   * track keeps playing its stem. Replies at once; `trackChainMaterialized {…, reason: 'prefetch'}`
   * follows the last plugin. Never throws: an engine that predates it is 'unsupported'
   * (METHOD_NOT_FOUND), and the caller keeps today's order.
   */
  async materializeChain(trackId: string): Promise<MaterializeChainOutcome> {
    const result = await this.callMethod<{ materializing?: unknown; deferredUntilStop?: unknown }>('track.materializeChain', { trackId });
    if (result.ok) {
      if (result.data?.materializing !== true) return { status: 'live' };
      // S-164: playing → the wakes wait for stop (trackChainWakeDeferred, then the event after stop).
      return result.data?.deferredUntilStop === true ? { status: 'materializing', deferred: true } : { status: 'materializing' };
    }
    if (result.errorCode === METHOD_NOT_FOUND) return { status: 'unsupported' };
    return { status: 'failed', error: result.error ?? 'unknown engine error', ...(result.errorCode ? { errorCode: result.errorCode } : {}) };
  }

  async clearAllSolos(deckId: string): Promise<BridgeResult<void>> {
    return this.callMethod<void>('track.clearAllSolos', { deckId });
  }

  async setTrackVolume(trackId: string, volumeDb: number): Promise<BridgeResult<void>> {
    return mixQueueOf(this).set(`${trackId}|volume`, () => this.callMethod<void>('track.setVolume', { trackId, volumeDb })); // S-130
  }

  async setTrackVolumeAutomation(
    trackId: string,
    points: Array<{ time: number; db: number }>,
  ): Promise<BridgeResult<void>> {
    return this.callMethod<void>('track.setVolumeAutomation', { trackId, points });
  }

  async setTrackPan(trackId: string, pan: number): Promise<BridgeResult<void>> {
    // Validate pan range
    if (pan < -1.0 || pan > 1.0) {
      return {
        ok: false,
        error: `Pan must be between -1.0 and 1.0 (got ${pan})`,
      };
    }
    return mixQueueOf(this).set(`${trackId}|pan`, () => this.callMethod<void>('track.setPan', { trackId, pan })); // S-130
  }

  /**
   * Set the audio output device for a specific track.
   * Used for dual-deck DJ mode to route different scenes to different outputs.
   * @param trackId The track to route
   * @param deviceId The target audio output device ID
   */
  async setTrackOutputDevice(trackId: string, deviceId: string): Promise<BridgeResult<void>> {
    if (!trackId) {
      return { ok: false, error: 'trackId is required' };
    }
    if (!deviceId) {
      return { ok: false, error: 'deviceId is required' };
    }
    return this.callMethod<void>('track.setOutputDevice', { trackId, deviceId });
  }

  /**
   * Move a track to be immediately after another track within the same parent folder.
   * @param trackId The track to move
   * @param afterTrackId The track to place it after (empty string = first position)
   */
  async moveTrack(trackId: string, afterTrackId: string): Promise<BridgeResult<{ success: boolean }>> {
    if (!trackId) {
      return { ok: false, error: 'trackId is required' };
    }
    return this.callMethod<{ success: boolean }>('track.move', { trackId, afterTrackId });
  }
  };
}
