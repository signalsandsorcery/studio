import { ipcMain } from 'electron';
import { getEngineForTransport } from './engine-access';
import { resolveTrackIdToEngineId, registerTrackIdMappingIfNeeded } from './track-id-cache';
import { getPlaybackRuleEngine } from '../services/playback-rule-engine';
import { ToolRegistry } from '../services/tool-registry';
import { scheduleProjectSave } from '../services/debounced-project-save';
import type { DeckId } from '../../shared/types/deck.types';
import { toolBackedIpcHandler, userExecuteOptions } from '../services/user-intent';
import { isCoreProjectOpen } from '../services/core-project-state';
import { coreIpcTrackSlider, coreIpcViaTool } from '../services/core-ipc-tool-fork';

export function registerTrackHandlers(): void {
  // ==========================================
  // Track Mute/Solo Handlers
  // ==========================================

  /**
   * Set track mute state
   * Calls the legacy engine directly to mute/unmute a track
   * @param trackId - Database track UUID
   * @param muted - Mute state
   * @param deckContext - Optional deck context for scoped mute (PlaybackRuleEngine)
   */
  ipcMain.handle('track:setMute', toolBackedIpcHandler('track:setMute', async (_, { trackId, muted, deckContext }: { trackId: string; muted: boolean; deckContext?: DeckId }) => {
    try {
      // J17 (S-871): on a core project the Mute is dsl_track_mute's core body (one mix.setMute; no rule engine, no DB)
      if (isCoreProjectOpen()) return await coreIpcViaTool('dsl_track_mute', { trackId, mute: muted }, userExecuteOptions());
      console.log(`[IPC] track:setMute called - trackId: "${trackId}", muted: ${muted}, deckContext: ${deckContext}`);

      // Resolve database UUID to engine track name (engine_track_id) so
      // the rule-engine and the tool both operate on the same identifier.
      const resolvedEngineId = await resolveTrackIdToEngineId(trackId);

      // Deck-context gating stays in the IPC layer — it depends on which
      // deck the user clicked from, which the tool doesn't know about.
      const ruleEngine = getPlaybackRuleEngine();
      const contextCheck = await ruleEngine.setTrackMute(resolvedEngineId, muted, deckContext);
      if (contextCheck.blocked) {
        console.log(`[IPC] track:setMute BLOCKED by PlaybackRuleEngine: ${contextCheck.blockReason}`);
        return { success: false, blocked: true, reason: contextCheck.blockReason };
      }

      // Engine-id mapping for downstream event translation.
      registerTrackIdMappingIfNeeded(resolvedEngineId, trackId);

      // Delegate the actual mutation to the registered tool. Provenance
      // is 'user' — the UIOrchestrator skips auto-navigation for these.
      const result = await ToolRegistry.getInstance().execute(
        'dsl_track_mute',
        { trackId: resolvedEngineId, mute: muted },
        userExecuteOptions()
      );

      // Debounced .sas auto-save (engine owns runtime audio state).
      if (result.success) {
        const engine = await getEngineForTransport();
        scheduleProjectSave(engine);

        // The track's mute / solo / volume / pan row was the retired music DB's (D-672): the sample-track read threw
        // before any write, so nothing persisted here; the engine state above and the project save carry it.
      }

      return { success: result.success, error: result.error };
    } catch (error) {
      console.error('[IPC] track:setMute error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  /**
   * Set track solo state
   * Calls the legacy engine directly to solo/unsolo a track
   * @param trackId - Database track UUID
   * @param solo - Solo state
   * @param deckContext - Optional deck context for scoped solo (PlaybackRuleEngine)
   */
  ipcMain.handle('track:setSolo', toolBackedIpcHandler('track:setSolo', async (_, { trackId, solo, deckContext }: { trackId: string; solo: boolean; deckContext?: DeckId }) => {
    try {
      // J17 (S-871): on a core project the Solo is dsl_track_solo's core body (one mix.setSolo; no rule engine, no DB)
      if (isCoreProjectOpen()) return await coreIpcViaTool('dsl_track_solo', { trackId, solo }, userExecuteOptions());
      console.log(`[IPC] track:setSolo called - trackId: "${trackId}", solo: ${solo}, deckContext: ${deckContext}`);

      const resolvedEngineId = await resolveTrackIdToEngineId(trackId);

      const ruleEngine = getPlaybackRuleEngine();
      const contextCheck = await ruleEngine.setTrackSolo(resolvedEngineId, solo, deckContext);
      if (contextCheck.blocked) {
        console.log(`[IPC] track:setSolo BLOCKED by PlaybackRuleEngine: ${contextCheck.blockReason}`);
        return { success: false, blocked: true, reason: contextCheck.blockReason };
      }

      registerTrackIdMappingIfNeeded(resolvedEngineId, trackId);

      const result = await ToolRegistry.getInstance().execute(
        'dsl_track_solo',
        { trackId: resolvedEngineId, solo },
        userExecuteOptions()
      );

      if (result.success) {
        const engine = await getEngineForTransport();
        scheduleProjectSave(engine);

        // The track's mute / solo / volume / pan row was the retired music DB's (D-672): the sample-track read threw
        // before any write, so nothing persisted here; the engine state above and the project save carry it.
      }

      return { success: result.success, error: result.error };
    } catch (error) {
      console.error('[IPC] track:setSolo error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  /**
   * Set track volume
   * Calls the legacy engine to set volume in dB
   * @param trackId - Track identifier
   * @param volume - Volume from 0-1 (will be converted to dB)
   */
  ipcMain.handle('track:setVolume', toolBackedIpcHandler('track:setVolume', async (_, { trackId, volume, undoStep }: { trackId: string; volume: number; undoStep?: string }) => {
    try {
      // J17 (S-871): on a core project the fader is dsl_track_volume's core body (one mix.setLevel; no DB)
      if (isCoreProjectOpen()) return await coreIpcTrackSlider('vol', trackId, volume, userExecuteOptions(), undoStep);
      console.log(`[IPC] track:setVolume called - trackId: "${trackId}", volume: ${volume}`);

      const resolvedEngineId = await resolveTrackIdToEngineId(trackId);
      registerTrackIdMappingIfNeeded(resolvedEngineId, trackId);

      // Delegate the engine mutation (slider→dB conversion lives in the tool).
      const result = await ToolRegistry.getInstance().execute(
        'dsl_track_volume',
        { trackId: resolvedEngineId, volume },
        userExecuteOptions()
      );

      if (result.success) {
        const engine = await getEngineForTransport();
        scheduleProjectSave(engine);

        // The track's mute / solo / volume / pan row was the retired music DB's (D-672): the sample-track read threw
        // before any write, so nothing persisted here; the engine state above and the project save carry it.
      }

      return { success: result.success, error: result.error };
    } catch (error) {
      console.error('[IPC] track:setVolume error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  /**
   * Set track pan
   * Calls the legacy engine to set stereo pan position
   * @param trackId - Track identifier
   * @param pan - Pan from -1 (left) to 1 (right), 0 = center
   */
  ipcMain.handle('track:setPan', toolBackedIpcHandler('track:setPan', async (_, { trackId, pan, undoStep }: { trackId: string; pan: number; undoStep?: string }) => {
    try {
      // J17 (S-871): on a core project the pan knob is dsl_track_pan's core body (one mix.setPan; no DB)
      if (isCoreProjectOpen()) return await coreIpcTrackSlider('pan', trackId, pan, userExecuteOptions(), undoStep);
      console.log(`[IPC] track:setPan called - trackId: ${trackId}, pan: ${pan}`);

      const resolvedEngineId = await resolveTrackIdToEngineId(trackId);
      registerTrackIdMappingIfNeeded(resolvedEngineId, trackId);

      const result = await ToolRegistry.getInstance().execute(
        'dsl_track_pan',
        { trackId: resolvedEngineId, pan },
        userExecuteOptions()
      );

      if (result.success) {
        const engine = await getEngineForTransport();
        scheduleProjectSave(engine);

        // The track's mute / solo / volume / pan row was the retired music DB's (D-672): the sample-track read threw
        // before any write, so nothing persisted here; the engine state above and the project save carry it.
      }

      return { success: result.success, error: result.error };
    } catch (error) {
      console.error('[IPC] track:setPan error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));
}
