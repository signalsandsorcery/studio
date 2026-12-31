/**
 * MIDI Post-Processing Utilities
 * Handles quantization, validation, and cleanup of MIDI data
 */

import { ClipSpec, Note } from '../schemas/clip-spec.schema';
import { MusicTheory } from '../theory/music-theory';
import { tryParseTimeSignature } from '../../../shared/utils/time-signature';

export interface ProcessingOptions {
  quantize?: boolean;
  quantizeGrid?: string;
  quantizeStrength?: number;  // 0-100%. 100=full snap (default). 75=DAW recommended.
  swing?: number;
  humanize?: number;
  enforceScale?: boolean;
  clampRegister?: boolean;
  removeOverlaps?: boolean;
  normalizeVelocity?: boolean;
}

export class MidiProcessor {
  /**
   * Process a ClipSpec with all post-processing steps
   */
  static processClipSpec(
    spec: ClipSpec, 
    options: ProcessingOptions = {}
  ): ClipSpec {
    let processedSpec = { ...spec };
    
    // Apply processing in order
    if (options.quantize) {
      const requestedGrid = options.quantizeGrid || spec.constraints.quantize_grid;
      const bestGrid = this.detectBestGrid(processedSpec.notes, requestedGrid);
      const strength = options.quantizeStrength ?? 100;
      processedSpec = this.quantizeNotes(processedSpec, bestGrid, strength);
    }

    if (options.swing !== undefined && options.swing > 0) {
      processedSpec = this.applySwing(processedSpec, options.swing);
    }

    if (options.enforceScale) {
      processedSpec = this.enforceScale(processedSpec);
    }

    if (options.clampRegister && spec.constraints.register) {
      processedSpec = this.clampToRegister(
        processedSpec, 
        spec.constraints.register[0], 
        spec.constraints.register[1]
      );
    }

    if (options.removeOverlaps) {
      processedSpec = this.removeOverlaps(processedSpec);
    }

    if (options.humanize) {
      processedSpec = this.humanize(processedSpec, options.humanize);
    }

    if (options.normalizeVelocity) {
      processedSpec = this.normalizeVelocities(processedSpec);
    }

    return processedSpec;
  }

  /**
   * Grid size values in quarter notes (straight + triplet)
   */
  private static readonly GRID_VALUES: Record<string, number> = {
    '1/1': 4.0,
    '1/2': 2.0,
    '1/4': 1.0,
    '1/8': 0.5,
    '1/16': 0.25,
    '1/32': 0.125,
    '1/64': 0.0625,
    '1/4T': 2 / 3,
    '1/8T': 1 / 3,
    '1/16T': 1 / 6,
    '1/32T': 1 / 12
  };

  /**
   * Detect the best quantization grid for a set of notes.
   * Compares how well notes align with straight vs triplet grids
   * and returns the grid that minimizes total quantization error.
   */
  static detectBestGrid(notes: Note[], defaultGrid: string): string {
    if (notes.length <= 1) {
      return defaultGrid;
    }

    const straightGridQN = 0.25;  // 1/16 grid
    const triplet8thQN = 1 / 3;   // 1/8T grid
    const triplet16thQN = 1 / 6;  // 1/16T grid

    let straightError = 0;
    let triplet8thError = 0;
    let triplet16thError = 0;

    // Count notes that fall on non-straight triplet positions
    // (positions that are on triplet grid but NOT on the straight grid)
    let tripletOnlyCount = 0;

    for (const note of notes) {
      const t = note.start_qn;

      const sErr = Math.abs(t - Math.round(t / straightGridQN) * straightGridQN);
      const t8Err = Math.abs(t - Math.round(t / triplet8thQN) * triplet8thQN);
      const t16Err = Math.abs(t - Math.round(t / triplet16thQN) * triplet16thQN);

      straightError += sErr;
      triplet8thError += t8Err;
      triplet16thError += t16Err;

      // A note is on a "triplet-only" position if it's close to a triplet grid
      // but NOT close to the straight grid
      if (t16Err < 0.02 && sErr > 0.02) {
        tripletOnlyCount++;
      }
    }

    // Normalize by note count
    const count = notes.length;
    straightError /= count;
    triplet8thError /= count;
    triplet16thError /= count;

    // Require: (a) triplet grid has meaningfully less error than straight, AND
    //          (b) a significant portion of notes are on triplet-only positions
    const THRESHOLD = 0.7;
    const MIN_TRIPLET_RATIO = 0.3; // At least 30% of notes must be on triplet-only positions
    const hasTripletContent = tripletOnlyCount / count >= MIN_TRIPLET_RATIO;

    if (!hasTripletContent) {
      return defaultGrid;
    }

    // Prefer 1/8T over 1/16T when notes align with both (1/8T is a subset of 1/16T)
    // Check if notes specifically need the finer 1/16T grid by seeing if any notes
    // fall between 1/8T positions (i.e., on odd multiples of 1/6)
    let needs16T = false;
    for (const note of notes) {
      const t = note.start_qn;
      const nearestT8 = Math.round(t / triplet8thQN) * triplet8thQN;
      const nearestT16 = Math.round(t / triplet16thQN) * triplet16thQN;
      // If note is close to 1/16T grid but NOT close to 1/8T grid, we need the finer grid
      if (Math.abs(t - nearestT16) < 0.02 && Math.abs(t - nearestT8) > 0.02) {
        needs16T = true;
        break;
      }
    }

    if (needs16T && triplet16thError < straightError * THRESHOLD) {
      return '1/16T';
    }
    if (triplet8thError < straightError * THRESHOLD) {
      return '1/8T';
    }

    return defaultGrid;
  }

  /**
   * Quantize notes to grid with optional strength (partial quantization).
   * @param strength 0-100. 100=full snap (default), 75=DAW recommended, 0=no movement.
   *   Formula: newPos = original + (gridPos - original) * (strength / 100)
   */
  static quantizeNotes(spec: ClipSpec, gridSize: string, strength: number = 100): ClipSpec {
    const clampedStrength = Math.max(0, Math.min(100, strength));
    const factor = clampedStrength / 100;
    const minDuration = MidiProcessor.GRID_VALUES[gridSize] || 0.25; // Minimum is one grid unit

    const quantizedNotes: Note[] = spec.notes.map((note: Note): Note => {
      const gridStart = MusicTheory.quantizeToGrid(note.start_qn, gridSize);
      const gridDur = MusicTheory.quantizeToGrid(note.dur_qn, gridSize);

      const newStart = note.start_qn + (gridStart - note.start_qn) * factor;
      const newDur = note.dur_qn + (gridDur - note.dur_qn) * factor;

      return {
        ...note,
        start_qn: newStart,
        dur_qn: Math.max(minDuration, newDur)
      };
    });

    return {
      ...spec,
      notes: quantizedNotes
    };
  }

  /**
   * Apply swing to notes
   */
  static applySwing(spec: ClipSpec, swingPercent: number): ClipSpec {
    const swungNotes = spec.notes.map(note => ({
      ...note,
      start_qn: MusicTheory.applySwing(
        note.start_qn, 
        swingPercent, 
        spec.constraints.quantize_grid
      )
    }));

    return {
      ...spec,
      notes: swungNotes
    };
  }

  /**
   * Enforce scale constraints
   */
  static enforceScale(spec: ClipSpec): ClipSpec {
    if (spec.constraints.allow_nondiatonic) {
      return spec;
    }

    const scalePitches = MusicTheory.getScalePitches(
      spec.meta.key,
      spec.meta.mode,
      0, // Start from octave 0
      11 // Cover all octaves
    );

    const constrainedNotes = spec.notes.map(note => {
      if (!MusicTheory.isInScale(note.pitch, spec.meta.key, spec.meta.mode)) {
        // Find nearest scale pitch
        const nearestPitch = this.findNearestPitch(note.pitch, scalePitches);
        return { ...note, pitch: nearestPitch };
      }
      return note;
    });

    return {
      ...spec,
      notes: constrainedNotes
    };
  }

  /**
   * Find nearest pitch in a set of allowed pitches
   */
  private static findNearestPitch(pitch: number, allowedPitches: number[]): number {
    let nearest = allowedPitches[0];
    let minDistance = Math.abs(pitch - nearest);

    for (const p of allowedPitches) {
      const distance = Math.abs(pitch - p);
      if (distance < minDistance) {
        minDistance = distance;
        nearest = p;
      }
    }

    return nearest;
  }

  /**
   * Clamp notes to register
   */
  static clampToRegister(spec: ClipSpec, minPitch: number, maxPitch: number): ClipSpec {
    const clampedNotes = spec.notes.map(note => ({
      ...note,
      pitch: MusicTheory.clampPitch(note.pitch, minPitch, maxPitch)
    }));

    return {
      ...spec,
      notes: clampedNotes
    };
  }

  /**
   * Remove overlapping notes of the same pitch on the same channel.
   *
   * Grouping by `(channel, pitch)` preserves simultaneous polyphonic chords
   * (different pitches on the same channel) while preventing stuck/overlapping
   * re-triggers of the same note. Same-pitch overlaps are trimmed to end at the
   * next note's onset (clamped to a minimum 1/64th duration).
   *
   * Different-pitch 303 `slide: true` notes are unaffected because they live in
   * separate pitch groups; same-pitch slides still trim because a repeated
   * pitch can't glide, it just double-triggers.
   */
  static removeOverlaps(spec: ClipSpec): ClipSpec {
    // Group notes by (channel, pitch) so polyphonic chords are preserved.
    const voiceNotes = new Map<string, Note[]>();

    for (const note of spec.notes) {
      const key = `${note.chan}:${note.pitch}`;
      if (!voiceNotes.has(key)) {
        voiceNotes.set(key, []);
      }
      voiceNotes.get(key)!.push(note);
    }

    const processedNotes: Note[] = [];

    // Process each (channel, pitch) group separately
    for (const notes of voiceNotes.values()) {
      // Sort by start time
      const sorted = [...notes].sort((a, b) => a.start_qn - b.start_qn);

      for (let i = 0; i < sorted.length; i++) {
        const current = sorted[i];

        // Check if next same-pitch note overlaps
        if (i < sorted.length - 1) {
          const next = sorted[i + 1];
          const currentEnd = current.start_qn + current.dur_qn;

          if (currentEnd > next.start_qn) {
            // Shorten current note to not overlap
            current.dur_qn = Math.max(0.0625, next.start_qn - current.start_qn);
          }
        }

        processedNotes.push(current);
      }
    }

    processedNotes.sort((a, b) => a.start_qn - b.start_qn || a.chan - b.chan || a.pitch - b.pitch);

    return {
      ...spec,
      notes: processedNotes
    };
  }

  /**
   * Apply humanization
   */
  static humanize(spec: ClipSpec, amount: number): ClipSpec {
    const humanizedNotes = spec.notes.map(note => ({
      ...note,
      start_qn: MusicTheory.humanizeTiming(note.start_qn, amount),
      vel: MusicTheory.humanizeVelocity(note.vel, amount)
    }));

    return {
      ...spec,
      notes: humanizedNotes
    };
  }

  /**
   * Normalize velocities to a reasonable range
   */
  static normalizeVelocities(spec: ClipSpec, targetVel: number = 80, variance: number = 20): ClipSpec {
    const normalizedNotes = spec.notes.map(note => {
      const deviation = (Math.random() - 0.5) * variance;
      const newVel = Math.round(targetVel + deviation);
      return {
        ...note,
        vel: Math.max(1, Math.min(127, newVel))
      };
    });

    return {
      ...spec,
      notes: normalizedNotes
    };
  }

  /**
   * Validate a ClipSpec for common issues.
   *
   * `timeSignature` (Migration 078, optional "N/D") sizes the density check's
   * clip duration — the ClipSpec's own meta.time_signature is pinned to the
   * literal 'from_project' by the schema, so the real meter must arrive as a
   * parameter. Absent/unparseable → 4/4 (the legacy math).
   */
  static validate(spec: ClipSpec, timeSignature?: string): {
    valid: boolean;
    issues: string[]
  } {
    const issues: string[] = [];

    // Check for empty notes
    if (spec.notes.length === 0) {
      issues.push('No notes in clip');
    }

    // Check for invalid pitches
    for (const note of spec.notes) {
      if (note.pitch < 0 || note.pitch > 127) {
        issues.push(`Invalid pitch: ${note.pitch}`);
      }
      if (note.vel < 1 || note.vel > 127) {
        issues.push(`Invalid velocity: ${note.vel}`);
      }
      if (note.dur_qn <= 0) {
        issues.push(`Invalid duration: ${note.dur_qn}`);
      }
      if (note.start_qn < 0) {
        issues.push(`Invalid start time: ${note.start_qn}`);
      }
    }

    // Check for notes outside specified register
    if (spec.constraints.register) {
      const [min, max] = spec.constraints.register;
      for (const note of spec.notes) {
        if (note.pitch < min || note.pitch > max) {
          issues.push(`Note pitch ${note.pitch} outside register [${min}, ${max}]`);
        }
      }
    }

    // Check for excessive density. Duration = bars × qnPerBar of the real
    // meter (fractional-safe: 7/8 → 3.5 qn/bar); default 4/4.
    const qnPerBar = tryParseTimeSignature(timeSignature ?? '')?.quarterNotesPerBar ?? 4;
    const duration = spec.meta.bars * qnPerBar;
    const noteDensity = spec.notes.length / duration;
    if (noteDensity > 20) { // More than 20 notes per bar is very dense
      issues.push(`Very high note density: ${noteDensity.toFixed(1)} notes per bar`);
    }

    return {
      valid: issues.length === 0,
      issues
    };
  }

  /**
   * Sort notes by start time
   */
  static sortNotes(spec: ClipSpec): ClipSpec {
    const sortedNotes = [...spec.notes].sort((a, b) => {
      if (a.start_qn !== b.start_qn) {
        return a.start_qn - b.start_qn;
      }
      return a.pitch - b.pitch;
    });

    return {
      ...spec,
      notes: sortedNotes
    };
  }

  /**
   * Shift all notes by a time offset
   */
  static shiftNotes(spec: ClipSpec, offsetQn: number): ClipSpec {
    const shiftedNotes = spec.notes.map(note => ({
      ...note,
      start_qn: note.start_qn + offsetQn
    }));

    return {
      ...spec,
      notes: shiftedNotes
    };
  }

  /**
   * Transpose all notes by semitones
   */
  static transpose(spec: ClipSpec, semitones: number): ClipSpec {
    const transposedNotes = spec.notes.map(note => ({
      ...note,
      pitch: MusicTheory.transpose(note.pitch, semitones)
    }));

    return {
      ...spec,
      notes: transposedNotes
    };
  }
}