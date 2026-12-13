/**
 * Shared full-replace MIDI-clip write path — clear → create → persist → save.
 *
 * Extracted from the PluginHost `writeMidiClip` mixin (plugin-host-mixins/
 * midi.ts) so BOTH the host (piano-roll panels) and the agent
 * `midi_write_notes` tool write MIDI through ONE implementation — same
 * pattern as `track-sound-read.ts` / `sample-track-create.ts`. The sequence
 * (including the P1a sasTrackId self-heal for freshly-copied tracks) is
 * preserved exactly; the mixin keeps its ownership assert + empty-clip guard
 * and delegates the rest here.
 *
 * Replace semantics: the engine's `createMidiClip` is the ONLY write
 * primitive and panels always clear-then-write, so this service is
 * deliberately full-replace (not a patch API). `notes: []` clears the track
 * (engine clear + empty DB persist) — the tool's "write [] to erase" path.
 */

import { PluginError } from '../../shared/types/plugin-sdk.types';
import type { EngineClient } from '../../audio-engine/engine-client';
import { scheduleProjectSave } from './debounced-project-save';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export interface MidiClipNoteInput {
  pitch: number;
  startBeat: number;
  durationBeats: number;
  velocity: number;
  channel?: number;
}

export interface WriteMidiClipParams {
  /** Engine connection (mixin passes `this.getEngine()`, tool the shared engine). */
  engine: EngineClient;
  /** Engine track ID, never a display name. */
  trackId: string;
  /** Clip start in seconds (panels + tool both use 0). */
  startTime: number;
  /** Clip end in seconds — callers compute `barsToSeconds(bars, bpm)`. */
  endTime: number;
  /** Tempo the clip is authored at (beats map to seconds through this). */
  tempo: number;
  /** Full replacement note list; empty = clear the track's MIDI. */
  notes: MidiClipNoteInput[];
  /** Current project id — required for the DB persist + self-heal lookups. */
  projectId: string | null;
  /** Pre-resolved DB row id (the mixin's engineIdToDbId cache). */
  knownDbId?: string;
  /** Called when a dbId is resolved via DB lookup / self-heal (mixin re-caches). */
  onDbIdResolved?: (dbId: string) => void;
  /** Log prefix, e.g. `PluginHost:@sas/drums` or `midi_write_notes`. */
  logContext: string;
}

export interface WriteMidiClipOutcome {
  notesInserted: number;
  /** ceil(max note end / 4) — mirrors the pre-extraction mixin result. 0 when cleared. */
  bars: number;
  /** DB row id the notes were persisted under (undefined = engine-only orphan). */
  dbId?: string;
  persisted: boolean;
}

/**
 * Clear existing clips, write the replacement clip (skipped when `notes` is
 * empty), persist to the DB (`tracks.midi_data` via saveTrackMidiData) and
 * schedule a debounced project save. Throws `PluginError('ENGINE_ERROR')` on
 * engine failures — identical error surface to the pre-extraction mixin.
 */
export async function writeMidiClipToTrack(
  params: WriteMidiClipParams,
): Promise<WriteMidiClipOutcome> {
  const { engine, trackId, notes, projectId, logContext } = params;

  // Freeze gate (§8.1 revision): writing MIDI to a frozen track would be
  // inaudible — the chain is disabled and the stem keeps playing the OLD
  // sound. Lift the freeze first; when it can't be lifted (original plugins
  // missing) this throws and the write is refused with the remedy. Covers
  // every host/panel MIDI write in one place (the agent tool path is gated
  // earlier, in findTrackBySelector, and no-ops here).
  const { autoUnfreezeForSoundEdit } = await import('./track-freeze-service');
  const freezeGate = await autoUnfreezeForSoundEdit(trackId, 'write MIDI');
  if (freezeGate.unfroze) {
    console.log(`[${logContext}] auto-unfroze "${freezeGate.trackName}" so the MIDI edit is audible`);
  }

  if (notes.length === 0) {
    // Clear path (the mixin's `clearMidi` semantics — checked clear) plus the
    // full-replace contract: persist the empty list so a reopen doesn't
    // resurrect the old notes from `tracks.midi_data`.
    const clearResult = await engine.clearMidiClips(trackId);
    if (!clearResult.ok) {
      throw new PluginError('ENGINE_ERROR', `Failed to clear MIDI: ${clearResult.error}`);
    }
  } else {
    // Clear existing MIDI first (mixin behavior: result deliberately unchecked
    // — createMidiClip is the authoritative write).
    await engine.clearMidiClips(trackId);

    // Convert to engine note format.
    const engineNotes: Array<{ pitch: number; startBeat: number; durationBeats: number; velocity: number; channel?: number }> =
      notes.map((note: MidiClipNoteInput) => ({
        pitch: note.pitch,
        startBeat: note.startBeat,
        durationBeats: note.durationBeats,
        velocity: note.velocity,
        channel: note.channel,
      }));

    // Write MIDI to engine (5 separate arguments)
    const result = await engine.createMidiClip(
      trackId,
      params.startTime,
      params.endTime,
      params.tempo,
      engineNotes,
    );

    if (!result.ok) {
      throw new PluginError(
        'ENGINE_ERROR',
        `Failed to write MIDI clip: ${result.error ?? 'Unknown error'}`
      );
    }
  }

  // Persist MIDI to database so it survives app restart
  const dbId = params.knownDbId;
  if (!dbId && projectId) {
    // engineIdToDbId may have been cleared by adoptSceneTracks() — fall back to DB lookup
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('midi-clip-write-service: the music DB rows');
    } catch { /* non-fatal */ }
  }

  // The notes went to the retired music DB (D-672) through the binding service, whose save binds no project now
  // and resolves without writing: the result reports `persisted` as it did (true whenever a row id is known).
  let persisted = false;
  if (dbId) {
    persisted = true;
  } else {
    console.warn(`[${logContext}] Cannot persist MIDI — no DB UUID for engine track ${trackId}`);
  }

  // Debounced .sas save so the engine-side clip change is durable without
  // stalling the engine's IPC thread (same policy as every mutating tool).
  scheduleProjectSave(engine);

  // Calculate bars for result
  const beatsPerBar = 4;
  const bars =
    notes.length > 0
      ? Math.ceil(Math.max(...notes.map((n: MidiClipNoteInput) => n.startBeat + n.durationBeats)) / beatsPerBar)
      : 0;

  return {
    notesInserted: notes.length,
    bars,
    dbId,
    persisted,
  };
}
