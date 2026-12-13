/**
 * S-550 slice A2 (note §1 S11, §2.5 S5): the PURE part of kick-onset-service.ts, extracted so the copy converter's
 * stage A (which holds no DB writer and no runtime client, T2) derives a ducker's onsets from a scene's kick MIDI with
 * the same rules the live panel uses. kick-onset-service.ts keeps its SQL and calls these; behaviour is unchanged.
 */

import { isKickRole, normalizePluginRole } from '../../music-engine/constants/instrument-classification';

export interface KickOnsetResult {
  /** Sorted, deduped kick-note onsets in quarter-notes from scene start. */
  onsetsQn: number[];
  /**
   * Parallel to `onsetsQn`: each hit's velocity relative to the loudest hit
   * in the set, in 0..1. All 1.0 when the source carries no velocities (ghost
   * grids) or every hit is equally loud.
   */
  onsetVels: number[];
  /** Number of trigger tracks that contributed (for the "no kicks" UI hint). */
  kickTrackCount: number;
}

export interface KickTrackRow {
  id: string;
  role: string | null;
  plugin_id: string | null;
  midi_data: string | null;
}

export interface MidiNote {
  pitch?: number;
  startTime?: number;
  duration?: number;
  velocity?: number;
}

/** Onsets closer than this (qn) collapse into one duck trigger. */
const ONSET_EPSILON_QN = 1e-3;

/**
 * GM kick-drum pitches, used ONLY to pick the kicks out of a whole-kit
 * ('drums'-role) lane. Dedicated 'kicks'/'808s' lanes never consult this —
 * their notes are kicks by definition, at whatever pitch the sampler maps.
 */
const GM_KICK_PITCHES: ReadonlySet<number> = new Set([35, 36]);

/** MIDI velocity is 1..127; a note with none stated counts as a full hit. */
const MAX_MIDI_VELOCITY = 127;

export interface RawOnset {
  qn: number;
  velocity: number; // raw MIDI 1..127
}

/** Sort, collapse near-simultaneous hits (keeping the loudest of each), and
 *  normalize velocities against the loudest hit in the whole set. */
export function finalizeOnsets(raw: RawOnset[], kickTrackCount: number): KickOnsetResult {
  raw.sort((a, b) => a.qn - b.qn);

  const merged: RawOnset[] = [];
  for (const onset of raw) {
    const last = merged[merged.length - 1];
    if (last && onset.qn - last.qn <= ONSET_EPSILON_QN) {
      // Two layered kicks on the same beat duck as one hit, at the strength
      // of the harder of the two.
      last.velocity = Math.max(last.velocity, onset.velocity);
      continue;
    }
    merged.push({ ...onset });
  }

  const peak = merged.reduce((max, onset) => Math.max(max, onset.velocity), 0);
  return {
    onsetsQn: merged.map((onset) => onset.qn),
    // Loop-relative, so a flat loop yields all 1.0 and ducks exactly as it
    // did before velocities existed (see the engine's duckerVelocityScale).
    onsetVels: merged.map((onset) => (peak > 0 ? onset.velocity / peak : 1)),
    kickTrackCount,
  };
}

/** Read a note's velocity, defaulting to a full hit when absent/malformed. */
export function noteVelocity(note: MidiNote): number {
  const raw = note?.velocity;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return MAX_MIDI_VELOCITY;
  return Math.min(raw, MAX_MIDI_VELOCITY);
}

/** Parse a track's midi_data, or null when it is absent/malformed. */
export function parseNotes(midiData: string | null): MidiNote[] | null {
  if (!midiData) return null;
  try {
    const parsed: unknown = JSON.parse(midiData);
    return Array.isArray(parsed) ? (parsed as MidiNote[]) : null;
  } catch {
    return null; // malformed blob — skip the track, never fail the derivation
  }
}

/**
 * The kick onsets of a scene's track rows (the rows deriveKickOnsets reads: the scene's, project-scoped, not
 * deleted): every kick-role track but `excludePluginId`'s, whole-kit lanes filtered to GM kicks.
 */
export function kickOnsetsFromRows(rows: readonly KickTrackRow[], excludePluginId: string): KickOnsetResult {
  const onsets: RawOnset[] = [];
  let kickTrackCount = 0;

  for (const row of rows) {
    if (row.plugin_id === excludePluginId) continue;
    const role = normalizePluginRole(row.role);
    if (!isKickRole(role)) continue;

    const notes = parseNotes(row.midi_data);
    if (!notes) continue;

    const usable = notes.filter(
      (note) =>
        typeof note?.startTime === 'number' &&
        Number.isFinite(note.startTime) &&
        note.startTime >= 0
    );

    // Whole-kit lane: keep only the kicks, so hats and snares stop triggering
    // the pump. Off-GM kits (no 35/36 anywhere) keep every note.
    let triggers = usable;
    if (role === 'drums') {
      const kicksOnly = usable.filter(
        (note) => typeof note.pitch === 'number' && GM_KICK_PITCHES.has(note.pitch)
      );
      if (kicksOnly.length > 0) triggers = kicksOnly;
    }

    if (triggers.length === 0) continue;
    for (const note of triggers) {
      onsets.push({ qn: note.startTime as number, velocity: noteVelocity(note) });
    }
    kickTrackCount++;
  }

  return finalizeOnsets(onsets, kickTrackCount);
}

/**
 * Synthetic "ghost" onsets for kick-free pumping: a grid of duck triggers
 * every `stepQn` quarter-notes across the scene loop (four-on-the-floor =
 * 1 qn, eighths = 0.5 qn). Same domain as deriveKickOnsets — the ducker
 * neither knows nor cares that no kicks exist.
 */
export function deriveGhostOnsets(loopLengthQn: number, stepQn: number): number[] {
  if (!(loopLengthQn > 0) || !(stepQn > 0)) return [];
  const onsets: number[] = [];
  for (let qn = 0; qn < loopLengthQn - 1e-9; qn += stepQn) {
    onsets.push(qn);
  }
  return onsets;
}

export function parseMeterToBarQn(meter: string | null): number {
  let numerator = 4;
  let denominator = 4;
  if (meter && /^\d+\/\d+$/.test(meter)) {
    const [num, den] = meter.split('/').map((v) => parseInt(v, 10));
    if (num > 0 && den > 0) {
      numerator = num;
      denominator = den;
    }
  }
  return numerator * (4 / denominator);
}
