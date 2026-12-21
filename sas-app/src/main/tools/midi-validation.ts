/**
 * MIDI validation and repair utilities
 */

import type { ClipSpec, Note } from '../../shared/types/midi-types';
import { tryParseTimeSignature } from '../../shared/utils/time-signature';
import {
  clampMidiChannel,
  clampMidiPitch,
  clampMidiVelocity,
} from '../../shared/utils/midi-clamp';

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  repaired?: ClipSpec;
}

/**
 * Validate a ClipSpec and attempt to repair common issues
 */
export function validateAndRepairClipSpec(spec: unknown): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!spec || typeof spec !== 'object') {
    errors.push('ClipSpec must be an object');
    return { valid: false, errors, warnings };
  }

  const specObj = spec as Record<string, unknown>;

  const repaired: ClipSpec = {
    meta: {
      role: 'lead',
      key: 'C',
      mode: 'major',
      bars: 4,
      time_signature: '4/4',
      swing: 0
    },
    notes: []
  };

  const metaObj = specObj.meta as Record<string, unknown> | undefined;
  if (!metaObj || typeof metaObj !== 'object') {
    warnings.push('Missing meta, using defaults');
  } else {
    repaired.meta = {
      role: ((metaObj.role as string) || 'lead') as ClipSpec['meta']['role'],
      key: (validateKey(metaObj.key) || 'C') as ClipSpec['meta']['key'],
      mode: (metaObj.mode as string || 'major') as ClipSpec['meta']['mode'],
      bars: validateBars(metaObj.bars) || 4,
      time_signature: (metaObj.time_signature as string) || '4/4',
      swing: validateSwing(metaObj.swing) || 0
    };
  }

  if (!Array.isArray(specObj.notes)) {
    errors.push('notes must be an array');
    return { valid: false, errors, warnings };
  }

  // Clip boundary = bars × qnPerBar of the spec's meter (Migration 078).
  // Double-safe: 7/8 bars are 3.5 qn. Unparseable meters (incl. the legacy
  // 'from_project' sentinel) fall back to 4/4 — the historical bars × 4.
  const specQnPerBar =
    tryParseTimeSignature(repaired.meta.time_signature)?.quarterNotesPerBar ?? 4;
  const maxQN = repaired.meta.bars * specQnPerBar;

  for (const note of specObj.notes as unknown[]) {
    const validatedNote = validateNote(note, maxQN);
    if (validatedNote) {
      repaired.notes.push(validatedNote);
    } else {
      warnings.push(`Invalid note skipped: ${JSON.stringify(note)}`);
    }
  }

  if (repaired.notes.length === 0) {
    warnings.push('No valid notes found, generating placeholder pattern');
    repaired.notes = generatePlaceholderNotes(
      repaired.meta.bars,
      repaired.meta.role,
      repaired.meta.time_signature
    );
  }

  const constraintsObj = specObj.constraints as Record<string, unknown> | undefined;
  if (constraintsObj) {
    repaired.constraints = {
      register: validateRegister(constraintsObj.register),
      density: validateDensity(constraintsObj.density),
      quantize_grid: (constraintsObj.quantize_grid as string || '1/16') as ClipSpec['constraints'] extends { quantize_grid?: infer T } ? T : never,
      humanize: validateHumanize(constraintsObj.humanize)
    };
  }

  if (Array.isArray(specObj.cc)) {
    repaired.cc = (specObj.cc as unknown[]).filter((cc: unknown) => validateCC(cc, maxQN)) as ClipSpec['cc'];
  }

  if (Array.isArray(specObj.pitch_bend)) {
    repaired.pitch_bend = (specObj.pitch_bend as unknown[]).filter((pb: unknown) => validatePitchBend(pb, maxQN)) as ClipSpec['pitch_bend'];
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    repaired
  };
}

function validateKey(key: unknown): string | null {
  if (typeof key !== 'string') return null;
  const validKeys = ['C', 'C#', 'Db', 'D', 'D#', 'Eb', 'E', 'F', 'F#', 'Gb', 'G', 'G#', 'Ab', 'A', 'A#', 'Bb', 'B'];
  return validKeys.includes(key) ? key : null;
}

function validateBars(bars: unknown): number | null {
  const b = Number(bars);
  if (isNaN(b) || b < 1 || b > 32) return null;
  return Math.floor(b);
}

function validateSwing(swing: unknown): number {
  const s = Number(swing);
  if (isNaN(s)) return 0;
  return Math.max(0, Math.min(100, s));
}

function validateNote(note: unknown, maxQN: number): Note | null {
  if (!note || typeof note !== 'object') return null;

  const noteObj = note as Record<string, unknown>;
  const start_qn = Number(noteObj.start_qn);
  const dur_qn = Number(noteObj.dur_qn);
  const pitch = Number(noteObj.pitch);
  const vel = Number(noteObj.vel);

  if (isNaN(start_qn) || isNaN(dur_qn) || isNaN(pitch) || isNaN(vel)) {
    return null;
  }

  const clampedStart = Math.max(0, Math.min(maxQN - 0.0625, start_qn));
  // Duration caps at the remaining clip span (the historical hard 4-qn cap
  // made any sustain longer than a 4/4 bar impossible — pads/drones/gates
  // legitimately hold for multiple bars).
  const maxDur = maxQN - clampedStart;
  const clampedDur = Math.max(0.0625, Math.min(maxDur, dur_qn));

  return {
    start_qn: clampedStart,
    dur_qn: clampedDur,
    pitch: clampMidiPitch(pitch, Math.floor),
    vel: clampMidiVelocity(vel),
    chan: noteObj.chan !== undefined ? clampMidiChannel(Number(noteObj.chan)) : 0,
    // 303 slide flag — generation metadata, preserved through repair so the
    // overlap-removal pass downstream can honor it.
    ...(noteObj.slide === true ? { slide: true } : {})
  };
}

function validateCC(cc: unknown, maxQN: number): boolean {
  if (!cc || typeof cc !== 'object') return false;
  const ccObj = cc as Record<string, unknown>;
  const start_qn = Number(ccObj.start_qn);
  const ccNum = Number(ccObj.cc);
  const val = Number(ccObj.val);

  return !isNaN(start_qn) && start_qn >= 0 && start_qn <= maxQN &&
         !isNaN(ccNum) && ccNum >= 0 && ccNum <= 127 &&
         !isNaN(val) && val >= 0 && val <= 127;
}

function validatePitchBend(pb: unknown, maxQN: number): boolean {
  if (!pb || typeof pb !== 'object') return false;
  const pbObj = pb as Record<string, unknown>;
  const start_qn = Number(pbObj.start_qn);
  const val = Number(pbObj.val);

  return !isNaN(start_qn) && start_qn >= 0 && start_qn <= maxQN &&
         !isNaN(val) && val >= 0 && val <= 16383;
}

function validateRegister(register: unknown): [number, number] | undefined {
  if (!Array.isArray(register) || register.length !== 2) return undefined;
  const min = Number(register[0]);
  const max = Number(register[1]);
  if (isNaN(min) || isNaN(max)) return undefined;
  return [
    clampMidiPitch(min, Math.floor),
    clampMidiPitch(max, Math.floor),
  ];
}

function validateDensity(density: unknown): number | undefined {
  const d = Number(density);
  if (isNaN(d)) return undefined;
  return Math.max(1, Math.min(5, d));
}

function validateHumanize(humanize: unknown): number | undefined {
  const h = Number(humanize);
  if (isNaN(h)) return undefined;
  return Math.max(0, Math.min(100, h));
}

/**
 * Deterministic fallback pattern when the LLM returned zero valid notes.
 * Meter-aware (Migration 078): one SLOT per denominator beat, `slotsPerBar`
 * slots per bar at `qnPerSlot` spacing. The '4/4' default (and any
 * unparseable meter, e.g. the legacy 'from_project' sentinel) reproduces
 * the historical pattern byte-identically: slots are quarter notes, 4 per
 * bar, alternating kick/snare for drums, root+fifth for bass.
 */
function generatePlaceholderNotes(bars: number, role: string, timeSignature: string = '4/4'): Note[] {
  const notes: Note[] = [];
  const meter = tryParseTimeSignature(timeSignature);
  const slotsPerBar = meter?.slotsPerBar ?? 4;
  const qnPerSlot = meter?.qnPerSlot ?? 1;
  const qnPerBar = slotsPerBar * qnPerSlot;

  if (role === 'drums') {
    for (let bar = 0; bar < bars; bar++) {
      for (let slot = 0; slot < slotsPerBar; slot++) {
        const isKick = slot % 2 === 0;
        notes.push({
          start_qn: bar * qnPerBar + slot * qnPerSlot,
          dur_qn: 0.5,
          pitch: isKick ? 36 : 38,
          vel: isKick ? 100 : 90,
          chan: 9
        });
      }
    }
  } else if (role === 'bass') {
    for (let bar = 0; bar < bars; bar++) {
      // Root on the downbeat, fifth mid-bar (beat 2 of a 4/4 bar's back
      // half — slot floor(slotsPerBar/2) generalizes it: 4/4 → beat 3
      // position 2 qn, 6/8 → the second pulse at 1.5 qn).
      notes.push({ start_qn: bar * qnPerBar, dur_qn: 1, pitch: 36, vel: 80 });
      notes.push({
        start_qn: bar * qnPerBar + Math.floor(slotsPerBar / 2) * qnPerSlot,
        dur_qn: 1,
        pitch: 41,
        vel: 75
      });
    }
  } else {
    const pitches = [60, 62, 64, 65];
    for (let bar = 0; bar < bars; bar++) {
      for (let slot = 0; slot < slotsPerBar; slot++) {
        notes.push({
          start_qn: bar * qnPerBar + slot * qnPerSlot,
          dur_qn: 0.5,
          pitch: pitches[slot % pitches.length],
          vel: 70 + Math.floor(Math.random() * 20)
        });
      }
    }
  }

  return notes;
}

/**
 * Extract ClipSpec from LLM response text
 */
export function extractClipSpecFromResponse(response: string): ClipSpec | null {
  const jsonMatches = response.match(/\{[\s\S]*\}/g);

  if (!jsonMatches) {
    return null;
  }

  for (const jsonStr of jsonMatches) {
    try {
      const parsed: unknown = JSON.parse(jsonStr);

      if (parsed && typeof parsed === 'object' &&
          'meta' in (parsed as Record<string, unknown>) &&
          'notes' in (parsed as Record<string, unknown>)) {
        const validation = validateAndRepairClipSpec(parsed);
        if (validation.repaired) {
          return validation.repaired;
        }
      }
    } catch {
      continue;
    }
  }

  return null;
}
