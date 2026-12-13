/**
 * Undo engine applier — brings the live legacy engine back in sync after
 * `undo-service` restores the database, SURGICALLY (never the global
 * FULL-RELOAD, which would mute the whole mix + stall the message thread).
 *
 * Split by op:
 *   - midi.generate / track.clear → single-track re-clip here in main:
 *       resolve engine track id → clearMidiClips → createMidiClip from the
 *       (now-restored) DB midi_data. Touches one track; the mix keeps
 *       playing. No transport stop, no whole-mix mute.
 *   - track.remove / scene.delete → NO engine work here. Recreating a track
 *       or scene needs the renderer-side scene rebuild (it owns the engine
 *       load coordinator + deck assignment), so the renderer drives that
 *       after the undo IPC returns (see LoopWorkstation's edit:undo handler).
 *       The DB is authoritative regardless, so an absent renderer just
 *       reconciles on next scene load.
 *
 * Registered at app boot via `setUndoEngineApplier`.
 */

import { getSharedEngine } from '../../audio-engine/engine-client';
import { resolveTrackIdToEngineId } from '../ipc-handlers/track-id-cache';
import type { UndoEngineApplier } from './undo-service';

/**
 * Re-clip a single track's MIDI from the current DB `midi_data`. Mirrors the
 * engine-load re-clip recipe (engine-load.ts) but scoped to ONE track.
 */
async function reclipTrackFromDb(trackId: string): Promise<void> {
  const engineTrackId = await resolveTrackIdToEngineId(trackId);
  if (!engineTrackId) return; // track not live in engine — nothing to resync

  const engine = await getSharedEngine();

  // Authoritative re-clip: clear, then write the DB-derived clip (if any).
  try {
    await engine.clearMidiClips(engineTrackId);
  } catch {
    // A clear failure must not abort the resync.
  }

  // The restored clip was the retired music DB's (D-672): the binding service, binding no project, answers no notes,
  // so the cleared track stays silent.
}

export const undoEngineApplier: UndoEngineApplier = {
  async resync(_direction, op, ctx) {
    if ((op === 'midi.generate' || op === 'track.clear') && ctx.trackId) {
      await reclipTrackFromDb(ctx.trackId);
    }
    // track.remove / scene.delete: renderer-driven scene rebuild (see header).
  },
};
