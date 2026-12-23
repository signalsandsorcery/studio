/**
 * S-639 B5 (D-499 headless parity): `dsl_midi_stutter` / `dsl_midi_reverse` (fill-tools.ts) on a project of the engine
 * core. Their ONE handler body runs (lib/core-shared-route.ts: the project and the track resolve from the document);
 * only the ratchet's backend is the core's:
 *   - the notes are read from the document's clip (the store), in beats;
 *   - the legacy transform (fills/midi-stutter.ts stutterNotes / reverseNotes), unchanged;
 *   - the write is the core's `midi_write_notes` (core-tool-handlers.ts): ONE `clip.editNotes` full replace, its
 *     checks (the notes must end inside the scene), a frozen track's freeze lifted, in the call's plan group;
 *   - the sound-history entry the legacy appended (`{midi: {notes}}`, cap 12) goes to the owning panel's own
 *     `track:<id>:soundHistory` (getSceneData / setSceneData, as S-657's core sound history reads it), never the DB.
 * The reply is the legacy one (fill-tools.ts ratchetSuccess).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { activeCoreDocument, peekCoreDocumentStore } from '../../services/core-document-runtime';
import { TICKS_PER_QUARTER, findCoreTrack } from '../../services/core-document';
import { normalizeHistory, soundHistoryKey, withAppended } from '../../services/sound-history-store';
import { NO_NOTES_LEFT, noNotes, NOTHING_TO_REPEAT, WINDOW_AGAIN } from '../lib/no-notes';
import { familyFromPluginId } from '../lib/track-sound-context';
import { hostErrorText, invokeOwnerHost } from './core-panel-route';

const HISTORY_CAP = 12;

function fail(action: string, message: string, error: string, reason: string, code: 'engine_unreachable' | 'validation_failed', extra: Record<string, unknown> = {}): OperationResult {
  const remediation = mkRemediation(code, { reason, ...extra });
  return { success: false, action, message, error, remediation, suggestion: remediationToSuggestion(remediation) };
}

export async function coreApplyRatchet(
  mode: 'stutter' | 'reverse',
  action: string,
  trackId: string,
  trackName: string,
  windowBeats: number,
  repeats: number
): Promise<OperationResult> {
  const doc = activeCoreDocument()?.doc;
  const store = peekCoreDocumentStore();
  const place = doc ? findCoreTrack(doc.project, trackId) : null;
  if (!doc || !store || !place) {
    return fail(action, 'Failed to read track MIDI', 'Engine unreachable', `Failed to read MIDI from '${trackName}': the project document is not loaded.`, 'engine_unreachable');
  }
  const read = await store.getClips([place.track.clipId]);
  if (!read.ok) {
    return fail(action, 'Failed to read track MIDI', read.error ?? 'Engine unreachable', `Failed to read MIDI from '${trackName}': ${read.error ?? 'the engine did not respond'}.`, 'engine_unreachable');
  }
  const notes = (read.data[0]?.notes ?? []).map((n) => ({ pitch: n.pitch, startBeat: n.start / TICKS_PER_QUARTER, durationBeats: n.dur / TICKS_PER_QUARTER, velocity: n.vel, channel: 0 }));
  if (notes.length === 0) {
    return fail(action, `No MIDI to ${mode} on '${trackName}'`, 'Track has no MIDI', `Track '${trackName}' has no MIDI notes to ${mode}. (Sample/audio tracks aren't supported by this tool.)`, 'validation_failed', {
      fix: 'Generate MIDI for this track first, or pick a track that already has notes.',
      cli: `sas run dsl_generate_midi -p track=${trackId} -p description=<style>`,
      mcp: { tool: 'dsl_generate_midi', args: { track: trackId } },
    });
  }
  const { stutterNotes, reverseNotes } = await import('../../../music-engine/fills/midi-stutter');
  const transformed = mode === 'stutter' ? stutterNotes(notes, windowBeats, repeats) : reverseNotes(notes, windowBeats);
  if (transformed.length === 0) return noNotes(action, mode === 'stutter' ? NOTHING_TO_REPEAT : NO_NOTES_LEFT, WINDOW_AGAIN);
  const engineNotes = transformed.map((n) => ({ pitch: n.pitch, startBeat: n.startBeat, durationBeats: n.durationBeats, velocity: n.velocity, channel: n.channel ?? 0 }));

  const { CORE_TOOL_HANDLERS } = await import('./core-tool-handlers');
  const write = CORE_TOOL_HANDLERS.midi_write_notes;
  if (!write) return fail(action, `Failed to write ${mode}ed MIDI`, 'unsupported', 'The core note write is missing.', 'engine_unreachable');
  const w = await write({ track: trackId, notes: engineNotes });
  if (!w.success) {
    return { ...w, action, message: `Failed to write ${mode}ed MIDI: ${w.message}` };
  }

  // the sound-history entry, in the owning panel's own history (best effort, as the legacy's)
  const owner = typeof place.track.meta['app.owner'] === 'string' ? (place.track.meta['app.owner'] as string) : null;
  if (owner && familyFromPluginId(owner) !== null) {
    try {
      const key = soundHistoryKey(trackId);
      const h = normalizeHistory(await invokeOwnerHost<unknown>(owner, 'getSceneData', [place.scene.id, key]));
      const next = withAppended(h, { midi: { notes: engineNotes } }, `${mode} (${windowBeats}-beat${mode === 'stutter' ? ` ×${repeats}` : ''})`, HISTORY_CAP);
      if (next !== h) await invokeOwnerHost<void>(owner, 'setSceneData', [place.scene.id, key, next]);
    } catch (err: unknown) {
      console.warn(`[${action}] Recording sound history failed (non-fatal): ${hostErrorText(err)}`);
    }
  }

  const { ratchetSuccess } = await import('../fill-tools');
  return ratchetSuccess(mode, action, trackId, trackName, notes.length, transformed.length, windowBeats, repeats);
}

/** The two tools' core handlers: their one handler body (fill-tools.ts), which branches to the core above. */
function shared(name: 'dsl_midi_stutter' | 'dsl_midi_reverse'): (params: Record<string, unknown>) => Promise<OperationResult> {
  return async (params) => {
    const { fillTools } = await import('../fill-tools');
    const tool = fillTools.find((t) => t.name === name);
    if (!tool) return fail(name, `${name} has no shared handler`, 'unsupported_in_core_project', `${name} has no shared handler.`, 'validation_failed');
    return tool.handler(params);
  };
}

/** The S-639 B5 transform tools' core handlers (spread into CORE_TOOL_HANDLERS). */
export const CORE_MIDI_TRANSFORM_TOOL_HANDLERS: Readonly<Record<string, (params: Record<string, unknown>) => Promise<OperationResult>>> = {
  dsl_midi_stutter: shared('dsl_midi_stutter'),
  dsl_midi_reverse: shared('dsl_midi_reverse'),
};
