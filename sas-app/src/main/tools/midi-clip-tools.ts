/**
 * MIDI clip tools — piano-roll parity for agents (Phase 2).
 *
 * `midi_read_notes` / `midi_write_notes` are the agent twins of the panels'
 * piano-roll editor (`host.readMidiNotes` / `host.writeMidiClip`). The read
 * mirrors the host method EXACTLY: it reads the ENGINE's live clip state
 * (`engine.getTrackMidiNotes`), deliberately NOT the DB — so it reflects
 * unsaved generator output. The write is FULL-REPLACE (the engine primitive
 * is replace-semantics; panels do clear-then-write) and goes through the
 * shared `midi-clip-write-service` so panels and agents write identically
 * (engine clear+create → DB persist incl. P1a self-heal → debounced save).
 *
 * AST/prereq contract (see sas-app/CLAUDE.md): `requireProjectAsync` +
 * `findTrackBySelector` are called inline in each handler so the walker
 * records:
 *   midi_read_notes  → ['project_bound', 'track_exists']
 *   midi_write_notes → ['project_bound', 'track_exists']
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { barsToQn, barsToSeconds } from '../../shared/utils/time-signature';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { findTrackBySelector, requireProjectAsync } from './lib/prerequisites';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { writeMidiClipToTrack, type MidiClipNoteInput } from '../services/midi-clip-write-service';

/** Payload cap on the READ side — beyond this the clips payload is truncated. */
const READ_NOTE_PAYLOAD_CAP = 2000;
/** Hard cap on the WRITE side — more notes than this is a validation failure. */
const WRITE_NOTE_CAP = 4000;
/** Scene loop lengths used when defaulting `bars` from note extents. */
const BAR_DEFAULT_STEPS: readonly number[] = [2, 4, 8, 16];

interface ReadClip {
  startTime: number;
  endTime: number;
  notes: Array<{
    pitch: number;
    startBeat: number;
    durationBeats: number;
    velocity: number;
    channel: number;
  }>;
}

/** Round a raw bar count UP to the nearest scene-style length (2/4/8/16, capped at 16). */
function roundBarsUp(rawBars: number): number {
  for (const step of BAR_DEFAULT_STEPS) {
    if (rawBars <= step) return step;
  }
  return BAR_DEFAULT_STEPS[BAR_DEFAULT_STEPS.length - 1];
}

export const midi_read_notes: ToolDefinition = {
  name: 'midi_read_notes',
  cli: {
    command: 'midi read',
    examples: [
      'sas midi read --track Bass',
      'sas run midi_read_notes -p track=Bass',
    ],
  },
  description: `Read a track's current MIDI notes from the audio engine — the agent equivalent of opening the piano-roll editor. Reads the engine's LIVE clip state (not the database), so it reflects freshly generated, unsaved MIDI too.

WHEN TO USE: Before editing notes with midi_write_notes (read → transform → write is the editing loop), or to answer "what notes are on the bass?". Also to verify what dsl_generate_midi actually produced.
WHEN NOT TO USE: To read another scene's track for import (use import_track_from_scene). For audio/sample tracks — they have no MIDI.
INPUTS: track="Bass" (selector: name, GUID, or engine id; required).
OUTPUTS: success → { changes: { track, trackId, bpm, clips: [{ startTime, endTime, notes: [{ pitch, startBeat, durationBeats, velocity, channel }] }], noteCount, bars } }. A track with no MIDI still succeeds with clips: [] (generate or write next). When the track holds more than ${READ_NOTE_PAYLOAD_CAP} notes the clips payload is truncated (truncated: true) but noteCount stays accurate. Failure → 'no_project_bound', 'track_not_found' / 'clarification_needed', or 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine ID; also accepts `trackId` / `trackGuid` from `sas track list`)',
      },
    },
    required: ['track'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Resolved track name' },
      trackId: { type: 'string', description: 'Engine track id' },
      bpm: { type: 'number', description: 'Current engine tempo (beats map to seconds through this)' },
      clips: { type: 'array', description: 'MIDI clips with beat-based notes' },
      noteCount: { type: 'number', description: 'TOTAL notes on the track (accurate even when truncated)' },
      bars: { type: 'number', description: 'ceil(max note end / 4) — content extent in 4/4 bars' },
      truncated: { type: 'boolean', description: 'true when the clips payload was cut at the note cap' },
    },
    required: ['track', 'trackId', 'bpm', 'clips', 'noteCount', 'bars'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'midi_read_notes';
    const trackSelector = params.track as string;

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const trackGate = await findTrackBySelector(trackSelector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    const engine = await getSharedEngine();

    // Mirror the host `readMidiNotes` read exactly: live engine state, and a
    // failed/empty read degrades to `clips: []` rather than an error.
    const midiResult = await engine.getTrackMidiNotes(engineTrackId);
    const clips: ReadClip[] =
      midiResult.ok && midiResult.data
        ? midiResult.data.clips.map((c) => ({
            startTime: c.startTime,
            endTime: c.endTime,
            notes: c.notes.map((n) => ({
              pitch: n.pitch,
              startBeat: n.startBeat,
              durationBeats: n.durationBeats,
              velocity: n.velocity,
              channel: n.channel ?? 0,
            })),
          }))
        : [];

    const noteCount = clips.reduce((sum: number, c: ReadClip) => sum + c.notes.length, 0);
    const maxBeat = clips.reduce(
      (max: number, c: ReadClip) =>
        c.notes.reduce((m: number, n) => Math.max(m, n.startBeat + n.durationBeats), max),
      0,
    );
    const bars = noteCount > 0 ? Math.ceil(maxBeat / 4) : 0;

    const bpmResult = await engine.transportGetBPM();
    const bpm = bpmResult.ok && typeof bpmResult.data === 'number' ? bpmResult.data : 120;

    // Truncate the PAYLOAD (not the count) when the track is huge, so the
    // envelope stays LLM-context-sized.
    let truncated = false;
    let payloadClips: ReadClip[] = clips;
    if (noteCount > READ_NOTE_PAYLOAD_CAP) {
      truncated = true;
      let budget = READ_NOTE_PAYLOAD_CAP;
      payloadClips = [];
      for (const clip of clips) {
        if (budget <= 0) break;
        const kept = clip.notes.slice(0, budget);
        budget -= kept.length;
        payloadClips.push({ ...clip, notes: kept });
      }
    }

    if (noteCount === 0) {
      return {
        success: true,
        action,
        message: `"${trackName}" has no MIDI notes yet`,
        changes: { track: trackName, trackId: engineTrackId, bpm, clips: [], noteCount: 0, bars: 0 },
        nextSteps: [
          {
            description: 'Generate MIDI for this track with AI',
            cli: `sas run dsl_generate_midi -p track=${engineTrackId} -p description=<style>`,
            mcp: { tool: 'dsl_generate_midi', args: { track: engineTrackId } },
            priority: 'primary',
          },
          {
            description: 'Write an explicit note list yourself',
            cli: `sas run midi_write_notes -p track=${engineTrackId} -p notes=<json>`,
            mcp: { tool: 'midi_write_notes', args: { track: engineTrackId, notes: [] } },
            priority: 'secondary',
          },
        ],
      };
    }

    return {
      success: true,
      action,
      message: truncated
        ? `Read ${noteCount} notes (${bars} bars) from "${trackName}" — payload truncated to the first ${READ_NOTE_PAYLOAD_CAP} notes`
        : `Read ${noteCount} notes (${bars} bars) from "${trackName}"`,
      changes: {
        track: trackName,
        trackId: engineTrackId,
        bpm,
        clips: payloadClips,
        noteCount,
        bars,
        ...(truncated ? { truncated: true } : {}),
      },
      nextSteps: [
        {
          description: 'Edit the notes: send back the COMPLETE transformed list (full replace)',
          cli: `sas run midi_write_notes -p track=${engineTrackId} -p notes=<json>`,
          mcp: { tool: 'midi_write_notes', args: { track: engineTrackId } },
          priority: 'primary',
        },
      ],
    };
  },
};

interface NoteViolation {
  index: number;
  problems: string[];
}

export const midi_write_notes: ToolDefinition = {
  name: 'midi_write_notes',
  emits: ['track:midi-written'],
  cli: {
    command: 'midi write',
    examples: [
      `sas run midi_write_notes -p track=Bass -p notes='[{"pitch":36,"startBeat":0,"durationBeats":1}]'`,
      `sas run midi_write_notes -p track=Bass -p notes='[]'`,
    ],
  },
  description: `Replace a track's MIDI with an explicit note list — the agent equivalent of hand-editing in the piano-roll. FULL REPLACE: call midi_read_notes first, transform, then send back the COMPLETE new note list — this REPLACES all existing MIDI on the track (notes=[] clears it). Reversible via history undo (an auto-checkpoint covers agent mutations).

WHEN TO USE: Precise note-level edits the generator can't express — "raise every note an octave", "delete the off-beat hits", "quantize starts to the beat", programmatic patterns. Also to clear a track (notes=[]).
WHEN NOT TO USE: For "make me a bassline"-style creative generation (use dsl_generate_midi / dsl_generate_drums — they inherit the scene's key/chords). For stutter/reverse gestures (dsl_midi_stutter / dsl_midi_reverse). For audio/sample tracks — no MIDI.
INPUTS: track="Bass" (selector, required); notes=[{ pitch: 0-127, startBeat: >=0, durationBeats: >0, velocity: 1-127 (default 96), channel: 0-15 (optional) }] (required — may be [] to clear; max ${WRITE_NOTE_CAP}); bars=4 (optional clip span — defaults to the track's scene length, else the note extent rounded up to 2/4/8/16; note ends must fit within bars×4 beats +1 beat tolerance).
OUTPUTS: success → { changes: { track, trackId, notesWritten, bars, bpm, cleared } } and emits track:midi-written. Failure → 'validation_failed' listing EVERY offending note index, 'no_project_bound', 'track_not_found' / 'clarification_needed', or 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine ID; also accepts `trackId` / `trackGuid` from `sas track list`)',
      },
      notes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            pitch: { type: 'number', description: 'MIDI pitch, integer 0-127' },
            startBeat: { type: 'number', description: 'Note start in beats from clip start, >= 0' },
            durationBeats: { type: 'number', description: 'Note length in beats, > 0' },
            velocity: { type: 'number', description: 'Integer 1-127; defaults to 96 when omitted' },
            channel: { type: 'number', description: 'MIDI channel 0-15 (optional, default 0)' },
          },
          required: ['pitch', 'startBeat', 'durationBeats'],
        },
        description: `COMPLETE replacement note list (this is a full replace, not a patch). [] clears the track. Max ${WRITE_NOTE_CAP} notes.`,
      },
      bars: {
        type: 'number',
        description: 'Clip span in bars (optional). Defaults to the scene loop length, else the note extent rounded up to 2/4/8/16.',
      },
    },
    required: ['track', 'notes'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Resolved track name' },
      trackId: { type: 'string', description: 'Engine track id' },
      notesWritten: { type: 'number', description: 'Notes now on the track' },
      bars: { type: 'number', description: 'Clip span used for the write' },
      bpm: { type: 'number', description: 'Tempo the clip was authored at' },
      cleared: { type: 'boolean', description: 'true when notes=[] erased the track' },
    },
    required: ['track', 'trackId', 'notesWritten', 'bars'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'midi_write_notes';
    const trackSelector = params.track as string;

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const trackGate = await findTrackBySelector(trackSelector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    // ── Validation (pre-engine; collect ALL violations) ────────────────────
    const rawNotes = params.notes;
    if (!Array.isArray(rawNotes)) {
      const remediation = mkRemediation('validation_failed', {
        reason: '`notes` must be an array of note objects ([] clears the track).',
        fix: 'Pass notes=[{ pitch, startBeat, durationBeats, velocity? }, …].',
      });
      return {
        success: false,
        action,
        message: 'notes must be an array',
        error: 'Invalid notes parameter',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    const violations: NoteViolation[] = [];
    if (rawNotes.length > WRITE_NOTE_CAP) {
      violations.push({
        index: -1,
        problems: [`note count ${rawNotes.length} exceeds the cap of ${WRITE_NOTE_CAP}`],
      });
    }

    const prepared: MidiClipNoteInput[] = [];
    /** preparedIndexes[p] = index into rawNotes for prepared[p] (violation reporting). */
    const preparedIndexes: number[] = [];
    let maxNoteEnd = 0;
    for (let i = 0; i < rawNotes.length; i++) {
      const raw = rawNotes[i] as Record<string, unknown> | null;
      const problems: string[] = [];
      if (typeof raw !== 'object' || raw === null) {
        violations.push({ index: i, problems: ['not an object'] });
        continue;
      }
      const pitch = raw.pitch;
      const startBeat = raw.startBeat;
      const durationBeats = raw.durationBeats;
      const velocity = raw.velocity;
      const channel = raw.channel;

      if (typeof pitch !== 'number' || !Number.isInteger(pitch) || pitch < 0 || pitch > 127) {
        problems.push(`pitch must be an integer 0-127 (got ${JSON.stringify(pitch)})`);
      }
      if (typeof startBeat !== 'number' || !Number.isFinite(startBeat) || startBeat < 0) {
        problems.push(`startBeat must be >= 0 (got ${JSON.stringify(startBeat)})`);
      }
      if (typeof durationBeats !== 'number' || !Number.isFinite(durationBeats) || durationBeats <= 0) {
        problems.push(`durationBeats must be > 0 (got ${JSON.stringify(durationBeats)})`);
      }
      if (
        velocity !== undefined &&
        velocity !== null &&
        (typeof velocity !== 'number' || !Number.isInteger(velocity) || velocity < 1 || velocity > 127)
      ) {
        problems.push(`velocity must be an integer 1-127 when provided (got ${JSON.stringify(velocity)})`);
      }
      if (
        channel !== undefined &&
        channel !== null &&
        (typeof channel !== 'number' || !Number.isInteger(channel) || channel < 0 || channel > 15)
      ) {
        problems.push(`channel must be an integer 0-15 when provided (got ${JSON.stringify(channel)})`);
      }

      if (problems.length > 0) {
        violations.push({ index: i, problems });
        continue;
      }

      const end = (startBeat as number) + (durationBeats as number);
      if (end > maxNoteEnd) maxNoteEnd = end;
      prepared.push({
        pitch: pitch as number,
        startBeat: startBeat as number,
        durationBeats: durationBeats as number,
        velocity: (velocity as number | undefined | null) ?? 96,
        channel: (channel as number | undefined | null) ?? 0,
      });
      preparedIndexes.push(i);
    }

    // ── bars: explicit → scene length_bars → note extent rounded up ────────
    const barsParam = params.bars;
    let bars: number | null = null;
    if (barsParam !== undefined && barsParam !== null) {
      if (typeof barsParam !== 'number' || !Number.isInteger(barsParam) || barsParam <= 0) {
        violations.push({
          index: -1,
          problems: [`bars must be a positive integer when provided (got ${JSON.stringify(barsParam)})`],
        });
      } else {
        bars = barsParam;
      }
    }
    // No scene length to read here (it was the retired music DB's, D-672): fit the notes.
    if (bars === null) {
      bars = rawNotes.length > 0 ? roundBarsUp(Math.ceil(maxNoteEnd / 4)) : 4;
    }

    // Note-end fit check (+1 beat tolerance) — only meaningful once bars is known.
    const beatCapacity = barsToQn(bars) + 1;
    for (let p = 0; p < prepared.length; p++) {
      const note = prepared[p];
      const end = note.startBeat + note.durationBeats;
      if (end > beatCapacity) {
        violations.push({
          index: preparedIndexes[p],
          problems: [
            `note end ${end} beats exceeds the clip capacity of ${bars} bars (${barsToQn(bars)} beats, +1 beat tolerance)`,
          ],
        });
      }
    }

    if (violations.length > 0) {
      const listing = violations
        .map((v) => (v.index >= 0 ? `note[${v.index}]: ${v.problems.join('; ')}` : v.problems.join('; ')))
        .join(' | ');
      const remediation = mkRemediation('validation_failed', {
        reason: `Invalid MIDI note list — ${listing}`,
        fix: 'Fix every listed note (pitch int 0-127, velocity int 1-127, startBeat >= 0, durationBeats > 0, ends within bars×4 beats) and resend the COMPLETE list.',
      });
      return {
        success: false,
        action,
        message: `MIDI validation failed for ${violations.length} entr${violations.length === 1 ? 'y' : 'ies'}`,
        error: 'Invalid MIDI notes',
        remediation,
        suggestion: remediationToSuggestion(remediation),
        changes: { violations, bars },
      };
    }

    // ── Write through the shared service (same path as the panels) ─────────
    const engine = await getSharedEngine();
    const bpmResult = await engine.transportGetBPM();
    const bpm = bpmResult.ok && typeof bpmResult.data === 'number' ? bpmResult.data : 120;
    const endTime = barsToSeconds(bars, bpm);

    try {
      const outcome = await writeMidiClipToTrack({
        engine,
        trackId: engineTrackId,
        startTime: 0,
        endTime,
        tempo: bpm,
        notes: prepared,
        projectId: projectGate.project.id,
        logContext: action,
      });

      const cleared = prepared.length === 0;
      return {
        success: true,
        action,
        message: cleared
          ? `Cleared all MIDI on "${trackName}"`
          : `Wrote ${outcome.notesInserted} notes (${bars} bars) to "${trackName}" — previous MIDI replaced`,
        changes: {
          track: trackName,
          trackId: engineTrackId,
          notesWritten: outcome.notesInserted,
          bars,
          bpm,
          cleared,
        },
        events: [
          makeDomainEvent('track:midi-written', {
            trackId: engineTrackId,
            noteCount: prepared.length,
          }),
        ],
        nextSteps: [
          {
            description: 'Listen to the edited scene',
            cli: 'sas run play_scene',
            mcp: { tool: 'play_scene', args: {} },
            priority: 'primary',
          },
          {
            description: 'Render + analyze to verify the edit objectively',
            cli: 'sas run sas_audition',
            mcp: { tool: 'sas_audition', args: {} },
            priority: 'secondary',
          },
        ],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const remediation = mkRemediation('engine_unreachable', {
        reason: `Failed to write MIDI to '${trackName}': ${msg}`,
      });
      return {
        success: false,
        action,
        message: 'Failed to write MIDI',
        error: msg,
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }
  },
};

export const midiClipTools: ToolDefinition[] = [midi_read_notes, midi_write_notes];
