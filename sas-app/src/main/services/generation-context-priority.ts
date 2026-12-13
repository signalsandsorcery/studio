/**
 * Concurrent-track budget selection for `getGenerationContext`.
 *
 * THE RULE (user-stated): when the concurrent-track MIDI would blow the
 * prompt budget we drop whole TRACKS (layers), never a track's LENGTH. We
 * would never ship "the first 4 bars of 20 tracks" — we ship the FULL length
 * of as many priority tracks as fit, and drop the rest entirely. The user
 * prompt + musical context (key / BPM / chords / contract) live OUTSIDE this
 * budget and are always sent in full; only concurrent-track notes are subject
 * to dropping here.
 *
 * PRIORITY (user-stated): pitched layers are prioritised over drums, but a
 * combination is best. We therefore order each family with its anchor first
 * (bass for pitched, kick for drums) then in scene order, and INTERLEAVE them
 * 2 pitched : 1 drum. Pitched gets the majority of the budget, but the groove
 * almost always survives too. Tracks are then admitted whole, in that order,
 * until the next whole track would exceed the budget (later, smaller tracks
 * may still slip in — best-effort greedy, never a partial track).
 */

import {
  PLUGIN_ID_TO_PROVENANCE,
  DRUM_ROLES,
  BASS_ROLES,
  KICK_ROLES,
} from '../../music-engine/constants/instrument-classification';

/** Pitched-track picks per drum pick in the interleave. */
export const PITCHED_PER_DRUM = 2;
export const DRUMS_PER_ROUND = 1;

export interface BudgetTrackInput {
  /** Stable identifier echoed back on the result (engine track id). */
  trackId: string;
  role: string | null;
  /** `tracks.plugin_id` — maps to a provenance family when known. */
  pluginId: string | null;
  /** FULL note count of the track (never a truncated count). */
  noteCount: number;
}

export interface BudgetResult<T extends BudgetTrackInput> {
  /** Tracks to include, in priority (interleaved) order. */
  included: T[];
  /** Tracks dropped WHOLE to fit the budget (their length is never sliced). */
  dropped: T[];
}

/**
 * Whole-token, separator-insensitive membership test mirroring the
 * classifier's role matching (so "808 bass" matches `bass`).
 */
function roleInSet(role: string | null, set: ReadonlySet<string>): boolean {
  if (!role) return false;
  const normalized = role.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
  if (!normalized) return false;
  if (set.has(normalized)) return true;
  return normalized.split(' ').some(tok => set.has(tok));
}

/**
 * A track is a drum/percussion layer when its generator plugin is the drum
 * generator, or (when provenance is unknown) its role is a drum role. Synth /
 * instrument generators are always pitched, so a drummy role on one of those
 * never reclassifies it.
 */
export function isDrumTrack(t: BudgetTrackInput): boolean {
  const provenance = t.pluginId ? PLUGIN_ID_TO_PROVENANCE[t.pluginId] : undefined;
  if (provenance === 'drum') return true;
  if (provenance === 'harmonic') return false;
  return roleInSet(t.role, DRUM_ROLES);
}

/** Stable: anchors (rank 0) first, original order preserved within a rank. */
function anchorFirst<T extends BudgetTrackInput>(
  tracks: T[],
  anchorSet: ReadonlySet<string>,
): T[] {
  return tracks
    .map((t, i) => ({ t, i, rank: roleInSet(t.role, anchorSet) ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map(x => x.t);
}

function interleave<T>(a: T[], b: T[], na: number, nb: number): T[] {
  const out: T[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    for (let k = 0; k < na && i < a.length; k++) out.push(a[i++]);
    for (let k = 0; k < nb && j < b.length; k++) out.push(b[j++]);
  }
  return out;
}

/**
 * Select which concurrent tracks to include given a total-note budget,
 * dropping WHOLE tracks (never lengths) by the priority described above.
 *
 * @param tracks  every candidate track (already excludes the calling track)
 * @param maxTotalNotes  the cross-track note budget
 */
export function selectTracksWithinBudget<T extends BudgetTrackInput>(
  tracks: readonly T[],
  maxTotalNotes: number,
): BudgetResult<T> {
  const pitched: T[] = [];
  const drums: T[] = [];
  for (const t of tracks) {
    (isDrumTrack(t) ? drums : pitched).push(t);
  }

  const order = interleave(
    anchorFirst(pitched, BASS_ROLES),
    anchorFirst(drums, KICK_ROLES),
    PITCHED_PER_DRUM,
    DRUMS_PER_ROUND,
  );

  const included: T[] = [];
  const dropped: T[] = [];
  let running = 0;
  for (const t of order) {
    // Whole-track admission only: include the FULL track if it fits, else
    // drop it entirely and keep trying lower-priority (often smaller) tracks.
    if (running + t.noteCount <= maxTotalNotes) {
      included.push(t);
      running += t.noteCount;
    } else {
      dropped.push(t);
    }
  }
  return { included, dropped };
}

// ---------------------------------------------------------------------------
// Groove-leader auto-pinning
// ---------------------------------------------------------------------------

/** At most one kick-family + one bass-family leader. */
export const AUTO_PIN_MAX_TRACKS = 2;
/**
 * A leader bigger than this is never auto-pinned: two worst-case pins (800
 * notes) must leave the ambient tracks a real share of the 1000-note budget
 * (`GEN_CTX_MAX_TOTAL_NOTES`), and a 400+-note "kick" is not a groove anchor.
 */
export const AUTO_PIN_MAX_NOTES_PER_TRACK = 400;

export function isGrooveLeaderPinEnabled(): boolean {
  return process.env.SAS_GROOVE_LEADER_PIN !== '0';
}

/**
 * Pick the scene's rhythm-section leaders to auto-pin as REFERENCE tracks
 * when a generation has NO explicit pins: the kick-family anchor first
 * (rhythm outranks harmony), then the bass-family anchor — so new parts see
 * the leaders' full onsets/velocities instead of an ambient summary and can
 * lock to the band's accent skeleton.
 *
 * Family membership reuses the provenance-aware classifier: a drum-plugin
 * `808s` is kick-family while a bass/synth-plugin `808s` is bass-family (the
 * same disambiguation kick-onset-service uses). Within a family the track
 * with the most notes wins (most rhythmic information); ties keep scene
 * order (candidates arrive ordered by track_index).
 */
export function selectGrooveLeaders<T extends BudgetTrackInput & { dbId?: string }>(
  candidates: readonly T[],
): string[] {
  const eligible = candidates.filter(
    (t): t is T & { dbId: string } =>
      t.dbId !== undefined &&
      t.noteCount > 0 &&
      t.noteCount <= AUTO_PIN_MAX_NOTES_PER_TRACK,
  );
  const pickAnchor = (inFamily: (t: T) => boolean): string | null => {
    let best: (T & { dbId: string }) | null = null;
    for (const t of eligible) {
      if (!inFamily(t)) continue;
      if (!best || t.noteCount > best.noteCount) best = t;
    }
    return best?.dbId ?? null;
  };
  // The two families are disjoint (isDrumTrack vs not), so no dedup needed.
  const kick = pickAnchor((t) => isDrumTrack(t) && roleInSet(t.role, KICK_ROLES));
  const bass = pickAnchor((t) => !isDrumTrack(t) && roleInSet(t.role, BASS_ROLES));
  const leaders: string[] = [];
  if (kick) leaders.push(kick);
  if (bass) leaders.push(bass);
  return leaders.slice(0, AUTO_PIN_MAX_TRACKS);
}
