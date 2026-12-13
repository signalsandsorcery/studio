/**
 * Layer-family resolver — the single place the transition generator asks
 * "is this layer harmonic (must conform to the chord grid) or neutral
 * (drums/perc/fx — crossfade freely), and is it a drum layer?"
 *
 * Precedence (declared intent wins): PROVENANCE → ROLE → CONTENT.
 *   1. provenance (tracks.plugin_id): drum/sample plugins are authoritatively
 *      neutral; the drum generator only ever emits percussion, so an unmapped
 *      future folder ("claps") is neutral here with no mapping-table entry.
 *   2. role: the LLM/user's declared intent from the constrained role vocab.
 *      `role='kicks'` from the synth panel ⇒ neutral (drums-in-synth, by intent);
 *      `role='bass'` with a single sustained note stays harmonic (intent respected).
 *   3. content: only when the role is `unclassified` — MIDI pitch-class shape
 *      (≤1 distinct ⇒ neutral/perc, ≥2 ⇒ harmonic/keys). Matches legacy behavior.
 *
 * The coarse family is persisted on `tracks.layer_family` at write time (stamped
 * in PluginHost.setTrackRole via `familyFromProvenanceAndRole`) and backfilled by
 * migration 068. `resolveLayerFamily` honors that frozen value when present and
 * otherwise re-derives it, so legacy/NULL rows behave exactly as before.
 *
 * Pure module — no DB access. The transition adapter passes in the row fields +
 * pre-extracted pitch classes.
 */

import {
  PLUGIN_ID_TO_PROVENANCE,
  NEUTRAL_ROLES,
  DRUM_ROLES,
  HARMONIC_INSTRUMENT_TYPES,
  normalizePluginRole,
  type InstrumentType,
} from '../constants/instrument-classification';
import { countDistinctPitchClasses } from './midi-pitch-shape';

/** The persisted, finite family. Mirrors the `tracks.layer_family` column. */
export type LayerFamilyTag = 'neutral' | 'harmonic';

/**
 * Role hint precedence, mirroring `pickRoleHint` in transition-plan-adapter.ts:
 * a non-empty `role`, else a non-empty `displayName`, else null. Empty/whitespace
 * strings count as absent (so a blank role falls through to the display name).
 */
function pickHint(role: string | null | undefined, displayName: string | null | undefined): string | null {
  const r = (role ?? '').trim();
  if (r.length > 0) return r;
  const d = (displayName ?? '').trim();
  if (d.length > 0) return d;
  return null;
}

export interface LayerFamilyInput {
  /** tracks.plugin_id — provenance. NULL for legacy/unadopted tracks. */
  pluginId: string | null;
  /** RAW tracks.role (granular folder/category name). */
  role: string | null;
  /** Fallback hint when role is empty (display_name). */
  displayName?: string | null;
  /** TransitionPlanLayer.kind — 'sample' tracks are always neutral. */
  kind?: 'synth' | 'sample';
  /** Frozen tracks.layer_family, when populated. Wins over re-derivation. */
  persistedFamily?: LayerFamilyTag | null;
  /** Per-bar pitch-class sets (from extractPitchClassesByBar). */
  pitchClassesByBar?: Record<string, Set<number>> | null;
}

export type LayerFamilyReason =
  | 'kind-sample'
  | 'persisted-neutral'
  | 'persisted-harmonic'
  | 'derived-neutral'
  | 'derived-harmonic'
  | 'content-percussive'
  | 'content-harmonic'
  | 'unclassified-no-content';

export interface LayerFamily {
  harmonicity: LayerFamilyTag;
  /** True iff this is a drum/percussion layer (DRUM_ROLES family — NOT fx). */
  isDrum: boolean;
  /** Canonical role for the classifier input + UI icon, consistent with `harmonicity`. */
  canonicalRole: InstrumentType;
  /** Pitch classes forwarded to the classifier — only for harmonic layers with content. */
  midiPitchClassesByBar?: Record<string, Set<number>>;
  reason: LayerFamilyReason;
}

/**
 * Pure provenance+role family decision — no MIDI content. Used by the write-time
 * stamp (PluginHost.setTrackRole) and the migration-068 backfill.
 *
 * Returns `null` only when the role is `unclassified` (genuinely needs content):
 * the caller persists NULL and the read-time resolver decides from MIDI shape.
 */
export function familyFromProvenanceAndRole(
  pluginId: string | null,
  role: string | null,
  displayName?: string | null,
  kind?: 'synth' | 'sample',
): LayerFamilyTag | null {
  if (kind === 'sample') return 'neutral';
  const prov = pluginId ? PLUGIN_ID_TO_PROVENANCE[pluginId] : undefined;
  if (prov === 'drum' || prov === 'sample') return 'neutral'; // authoritative
  // provenance 'harmonic' OR unknown/NULL → trust the declared role.
  const canonical = normalizePluginRole(pickHint(role, displayName));
  if (NEUTRAL_ROLES.has(canonical)) return 'neutral';
  if (canonical !== 'unclassified') return 'harmonic';
  return null; // unclassified — defer to content at read time
}

/**
 * Full read-time resolution: honors a persisted family, else derives one, else
 * falls back to MIDI shape for genuinely unclassified roles. Also yields the
 * canonical role + pitch-class passthrough the classifier/scaffolder consume.
 */
export function resolveLayerFamily(input: LayerFamilyInput): LayerFamily {
  if (input.kind === 'sample') {
    return { harmonicity: 'neutral', isDrum: true, canonicalRole: 'perc', reason: 'kind-sample' };
  }

  const canonical = normalizePluginRole(pickHint(input.role, input.displayName));
  const base: LayerFamilyTag | null =
    input.persistedFamily ??
    familyFromProvenanceAndRole(input.pluginId, input.role, input.displayName, input.kind);

  if (base === 'neutral') {
    // Coerce to a neutral-consistent canonical so the classifier short-circuits
    // and the UI icon makes sense. An unmapped drum-plugin folder ("claps")
    // lands here via provenance and becomes 'perc' (drum-scaffolded).
    const role: InstrumentType = NEUTRAL_ROLES.has(canonical) ? (canonical as InstrumentType) : 'perc';
    return {
      harmonicity: 'neutral',
      isDrum: DRUM_ROLES.has(role), // fx ⇒ false (LLM-placed, not drum-scaffolded)
      canonicalRole: role,
      reason: input.persistedFamily ? 'persisted-neutral' : 'derived-neutral',
    };
  }

  if (base === 'harmonic') {
    const role: InstrumentType = HARMONIC_INSTRUMENT_TYPES.has(canonical) ? canonical : 'keys';
    return {
      harmonicity: 'harmonic',
      isDrum: false,
      canonicalRole: role,
      midiPitchClassesByBar: input.pitchClassesByBar ?? undefined,
      reason: input.persistedFamily ? 'persisted-harmonic' : 'derived-harmonic',
    };
  }

  // base === null → unclassified role with no persisted family: decide from
  // MIDI shape (the drum sampler flattens every hit to one pitch ⇒ ≤1 distinct).
  if (input.pitchClassesByBar) {
    const distinct = countDistinctPitchClasses(input.pitchClassesByBar);
    if (distinct <= 1) {
      return { harmonicity: 'neutral', isDrum: true, canonicalRole: 'perc', reason: 'content-percussive' };
    }
    return {
      harmonicity: 'harmonic',
      isDrum: false,
      canonicalRole: 'keys',
      midiPitchClassesByBar: input.pitchClassesByBar,
      reason: 'content-harmonic',
    };
  }

  // No role, no content → unknown harmonic; the classifier marks it
  // harmonic_unknown and excludes it (matches legacy behavior).
  return {
    harmonicity: 'harmonic',
    isDrum: false,
    canonicalRole: 'unclassified',
    reason: 'unclassified-no-content',
  };
}
