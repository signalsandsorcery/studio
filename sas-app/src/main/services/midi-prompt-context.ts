/**
 * Path B prompt-context renderer — the ONE place the app-tools generation
 * pipeline turns scene context (chords + concurrent tracks) into prompt
 * text. `llm-service.generateMIDI` embeds this section into its system
 * prompt; `generation-midi-tools` supplies the data (assembled from the DB
 * by generation-context-service).
 *
 * REFERENCE pinning: tracks flagged `pinned` (via dsl_generate_midi's
 * `referenceTracks` selectors) render FIRST under a REFERENCE TRACKS header
 * with their FULL notes (start/duration/velocity JSON) — counterpoint needs
 * the rhythm, not just pitch classes — plus an explicit counterpoint
 * instruction. Ambient tracks keep the compact per-chord pitch summary.
 *
 * Pure string building, no I/O — unit-testable without the gateway.
 * (This replaced two drifting copies: an inline builder in
 * llm-service.generateMIDI and a dead `formatGenerationContext` in
 * generation-midi-tools whose output never reached the prompt.)
 */

import { tryParseTimeSignature } from '../../shared/utils/time-signature';
import { isBassRole, isKickRole } from '../../music-engine/constants/instrument-classification';

/**
 * Rhythm-section anchor = the kick/sub family, via the canonical role
 * classifier (never a local role list — see CLAUDE.md § Track Role Taxonomy).
 */
function isRhythmAnchorRole(role: string | null | undefined): boolean {
  return isKickRole(role) || isBassRole(role);
}

export interface MidiPromptNote {
  start_qn: number;
  dur_qn: number;
  pitch: number;
  vel: number;
  chan: number;
}

export interface MidiPromptChordSegment {
  chord: string;
  startQn: number;
  endQn: number;
  notes: MidiPromptNote[];
}

export interface MidiPromptConcurrentTrack {
  role: string;
  category?: string;
  trackId?: string;
  noteCount: number;
  /** Display name — prompt context only, never an identifier. */
  name?: string;
  /** True = pinned REFERENCE material ("write in counterpoint against these"). */
  pinned?: boolean;
  notesByChord?: MidiPromptChordSegment[];
}

export interface MidiPromptChordProgression {
  chordsPerBeat: string[];
  barsPerChord?: number;
  key?: string;
  mode?: string;
  genre?: string | null;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** Slot-unit noun for a chart header ("eighth notes" for /8 meters). */
function chartSlotUnit(den: number): string {
  switch (den) {
    case 2: return 'half notes';
    case 8: return 'eighth notes';
    case 16: return 'sixteenth notes';
    default: return 'quarter notes';
  }
}

function trackHeader(track: MidiPromptConcurrentTrack): string {
  const role = track.role || track.category || 'Unknown';
  const nameStr = track.name ? ` "${track.name}"` : '';
  return `\n\n${role.toUpperCase()} Track${nameStr}${track.category ? ` (${track.category})` : ''}:`;
}

/**
 * Build the `=== CHORD PROGRESSION === / === REFERENCE TRACKS === /
 * === CONCURRENT TRACKS === / === IMPORTANT ===` prompt section. Returns ''
 * when there is nothing to say.
 */
export function buildMidiContextSection(opts: {
  chordProgression?: MidiPromptChordProgression;
  concurrentTracks?: MidiPromptConcurrentTrack[];
  /** Key to display when the chord progression doesn't carry one. */
  fallbackKey?: string;
  /**
   * Scene meter "N/D" (Migration 078): chart rows render one bar of
   * `slotsPerBar` slots (the meter's numerator); denominators ≠ 4 add a
   * single header line naming the slot unit. Absent/'4/4'/unparseable →
   * the byte-identical legacy 4-slot chart.
   */
  timeSignature?: string;
  /**
   * Rendered BAND GROOVE block (groove-digest.ts): the scene's shared
   * accents/rests, rendered after the concurrent tracks and before the
   * IMPORTANT rules. Absent → byte-identical legacy output.
   */
  grooveDigest?: string;
}): string {
  const { chordProgression, concurrentTracks } = opts;
  const meter = tryParseTimeSignature(opts.timeSignature ?? '');
  let contextSection = '';

  if (chordProgression?.chordsPerBeat && chordProgression.chordsPerBeat.length > 0) {
    contextSection += '\n\n=== CHORD PROGRESSION ===';
    contextSection += `\nKey: ${chordProgression.key || opts.fallbackKey || 'C'}`;
    contextSection += '\n\nBeat-by-beat chord progression:';
    contextSection += '\nA bar showing two different chords changes harmony mid-bar — align notes to the exact beat of each change.';
    if (meter && meter.den !== 4) {
      contextSection += `\nSlots are ${chartSlotUnit(meter.den)} (${meter.qnPerSlot} qn each) — ${meter.slotsPerBar} slots per bar.`;
    }

    const beatsPerBar = meter?.slotsPerBar ?? 4;
    for (let i = 0; i < chordProgression.chordsPerBeat.length; i += beatsPerBar) {
      const bar = Math.floor(i / beatsPerBar) + 1;
      const beats = chordProgression.chordsPerBeat.slice(i, i + beatsPerBar);
      contextSection += `\n  Bar ${bar}: ${beats.join(' | ')}`;
    }
  }

  const pinned = (concurrentTracks ?? []).filter(t => t.pinned);
  const ambient = (concurrentTracks ?? []).filter(t => !t.pinned);

  if (concurrentTracks && concurrentTracks.length > 0) {
    if (pinned.length > 0) {
      contextSection += '\n\n=== REFERENCE TRACKS (write in counterpoint against these) ===';
      for (const track of pinned) {
        contextSection += trackHeader(track);
        if (track.notesByChord && track.notesByChord.length > 0) {
          // FULL notes — counterpoint needs the rhythm (onsets, durations,
          // accents), not just which pitch classes sound during each chord.
          for (const segment of track.notesByChord) {
            if (segment.notes.length === 0) continue;
            const notesJson = JSON.stringify(segment.notes.map(n => ({
              start_qn: n.start_qn,
              dur_qn: n.dur_qn,
              pitch: n.pitch,
              vel: n.vel,
            })));
            contextSection += `\n  - During ${segment.chord} (beats ${segment.startQn}-${segment.endQn}): ${notesJson}`;
          }
        } else {
          contextSection += `\n  - ${track.noteCount} notes total`;
        }
      }
    }

    if (ambient.length > 0) {
      contextSection += '\n\n=== CONCURRENT TRACKS ===';
      contextSection += '\nOther tracks currently playing in this arrangement:';

      for (const track of ambient) {
        contextSection += trackHeader(track);

        if (track.notesByChord && track.notesByChord.length > 0) {
          for (const segment of track.notesByChord) {
            if (segment.notes.length === 0) continue;

            const pitchSet = new Set(segment.notes.map((n: { pitch: number }) => n.pitch));
            const pitches = Array.from(pitchSet).sort((a: number, b: number) => a - b);
            const pitchNames = pitches.map((p: number) => {
              const note = NOTE_NAMES[p % 12];
              const octave = Math.floor(p / 12) - 1;
              return `${note}${octave}`;
            });

            contextSection += `\n  - During ${segment.chord}: playing ${pitchNames.join(', ')} (${segment.notes.length} notes)`;
          }
        } else {
          contextSection += `\n  - ${track.noteCount} notes total`;
        }
      }
    }
  }

  if (opts.grooveDigest) {
    contextSection += `\n\n=== BAND GROOVE ===\n${opts.grooveDigest}`;
  }

  if (concurrentTracks && concurrentTracks.length > 0) {
    contextSection += '\n\n=== IMPORTANT ===';
    contextSection += '\nGenerate notes that:';
    contextSection += '\n1. Follow the beat-by-beat chord progression exactly, including mid-bar changes';
    contextSection += '\n2. Complement and harmonize with the concurrent tracks';
    contextSection += '\n3. Use appropriate chord tones for each beat';
    contextSection += '\n4. Avoid clashing with existing melodies';
    if (pinned.length > 0) {
      contextSection += '\n5. Treat the REFERENCE TRACKS as the parts you are writing against: interlock rhythmically (avoid doubling their onsets), favor contrary or oblique motion against their contours, and leave space in the registers where they are busy.';
      // Rhythm-section anchors invert rule 5 — see format-concurrent-tracks.ts.
      // Auto-pinning puts the kick in REFERENCE TRACKS for most generations,
      // and "avoid doubling their onsets" about the kick is how low-end parts
      // ended up displaced off the beat entirely.
      if (pinned.some(t => isRhythmAnchorRole(t.role))) {
        contextSection += '\n6. EXCEPTION for the kick/sub REFERENCE tracks: lock to them instead of avoiding them. Sharing an onset with the rhythm section is the point — do not displace every note off their grid.';
      }
    }
  }

  return contextSection;
}
