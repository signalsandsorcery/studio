/**
 * Layer Classifier — Phase 3 of the v1 transition generator.
 *
 * Decides whether each source layer is:
 *   harmonic_neutral  — drums/percussion/FX; valid for ANY chord
 *   harmonic_typed    — MIDI content or sample with chord metadata; valid_for
 *                       can be computed per source bar from content
 *   harmonic_unknown  — harmonic intent but opaque content; excluded from v1
 *                       catalog with a surfaced warning
 *
 * The classifier is a PURE function that takes its content inputs explicitly
 * (not via the DB) so it's fast to unit-test and reusable across both
 * MIDI-based tracks and sample-based tracks.
 *
 * See docs-ai-planning/signals_and_sorcery_transition_generator_proposal.md
 * §"Layer-kind strategy" and the canonical rules in sas-app/CLAUDE.md.
 */

import { parseChordString } from '../song-schema';
import { CHORD_TYPES, chordPitchClasses, notePc } from '../music-theory-constants';
import { NEUTRAL_ROLES } from '../constants/instrument-classification';

import type {
  BarIndex,
  LayerClassification,
} from '../../shared/types/transition-plan.types';

/**
 * Inputs to the classifier. Each track/sample layer is described with its
 * role + whichever content is available:
 *  - `midiPitchesByBar` — when the layer is a MIDI track, per-bar sorted pitch
 *    classes (0..11). Caller is responsible for extracting this from the
 *    tracks table + MIDI clip content.
 *  - `sampleChordsByBar` — when the layer is a chord-tagged sample, per-bar
 *    chord strings (v1 canonical "Root:type"). One or more per bar.
 *
 * If BOTH are undefined and the role is harmonic, the layer is classified as
 * `harmonic_unknown` (excluded from the catalog).
 */
export interface LayerClassifierInput {
  layerId: string;
  role: string | null;
  /**
   * Source scene's bar count. Determines how many keys appear in the
   * resulting `validForByBar` map for neutral/unknown classifications.
   * Defaults to 4 for back-compat with existing tests/fixtures.
   */
  sourceBarCount?: number;
  /** sourceBarCount bars × pitch classes present in that bar (0..11). */
  midiPitchClassesByBar?: Record<string, Set<number>>;
  /** sourceBarCount bars × chord strings valid for that bar. */
  sampleChordsByBar?: Record<string, string[]>;
}

export interface LayerClassification_Result {
  layerId: string;
  classification: LayerClassification;
  /**
   * Per-bar list of destination chord strings this layer's bar is valid against.
   * Keys are stringified bar indices ('1', '2', ...) sized to the source
   * scene's `bar_count` (so a 2-bar source has keys '1','2'; 8-bar has
   * '1'..'8'). For `harmonic_neutral`, every bar gets the special marker
   * `'*'` (valid for any chord). For `harmonic_unknown`, bars are empty —
   * the layer is excluded from the catalog.
   */
  validForByBar: Record<string, string[]>;
  /** Non-fatal notes (e.g. "excluded harmonic_unknown") for surfacing to UI. */
  warnings: string[];
}

/** Special marker in `validForByBar` meaning "valid for any chord". */
export const NEUTRAL_WILDCARD = '*';

/** Universe of destination chord strings tested per bar when computing `valid_for`. */
function buildChordUniverse(): string[] {
  const universe: string[] = [];
  const sharpRoots = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const flatRoots = ['Db', 'Eb', 'Gb', 'Ab', 'Bb'];
  const roots = [...sharpRoots, ...flatRoots];
  for (const type of Object.values(CHORD_TYPES)) {
    for (const root of roots) {
      universe.push(`${root}:${type.symbol}`);
    }
  }
  return universe;
}

const CHORD_UNIVERSE = buildChordUniverse();

/**
 * Classify a single layer.
 */
export function classifyLayer(input: LayerClassifierInput): LayerClassification_Result {
  const role = (input.role ?? '').toLowerCase().trim();
  const isPercussive = isNeutralRole(role);
  const barCount = input.sourceBarCount ?? 4;
  const wildcardMap: Record<string, string[]> = {};
  const emptyMap: Record<string, string[]> = {};
  for (let i = 1; i <= barCount; i++) {
    wildcardMap[String(i)] = [NEUTRAL_WILDCARD];
    emptyMap[String(i)] = [];
  }

  // Neutral: drums/percussion/FX → wildcard every bar.
  if (isPercussive) {
    return {
      layerId: input.layerId,
      classification: 'harmonic_neutral',
      validForByBar: wildcardMap,
      warnings: [],
    };
  }

  // Typed via MIDI content.
  if (input.midiPitchClassesByBar) {
    const validForByBar = computeValidForFromMidi(input.midiPitchClassesByBar);
    return {
      layerId: input.layerId,
      classification: 'harmonic_typed',
      validForByBar,
      warnings: [],
    };
  }

  // Typed via sample chord metadata.
  if (input.sampleChordsByBar) {
    const validForByBar = computeValidForFromSampleChords(input.sampleChordsByBar);
    return {
      layerId: input.layerId,
      classification: 'harmonic_typed',
      validForByBar,
      warnings: [],
    };
  }

  // Harmonic role but no content → excluded.
  return {
    layerId: input.layerId,
    classification: 'harmonic_unknown',
    validForByBar: emptyMap,
    warnings: [
      `Excluded layer "${input.layerId}" (role=${input.role ?? 'unknown'}) — ` +
      'harmonic content is opaque. Tag the role as drums/percussion/fx to include it, ' +
      'or future v1.1 will allow manual chord tagging.',
    ],
  };
}

/**
 * Classify many layers at once. Convenience wrapper that collects warnings.
 */
export function classifyLayers(
  inputs: LayerClassifierInput[]
): { results: LayerClassification_Result[]; warnings: string[] } {
  const results: LayerClassification_Result[] = [];
  const warnings: string[] = [];
  for (const input of inputs) {
    const r = classifyLayer(input);
    results.push(r);
    warnings.push(...r.warnings);
  }
  return { results, warnings };
}

/** Best-effort role → neutral classification. Case- and whitespace-insensitive. */
function isNeutralRole(role: string): boolean {
  if (!role) return false;
  const normalized = role.replace(/[\s_-]+/g, ' ').trim();
  if (NEUTRAL_ROLES.has(normalized)) return true;
  // Generous: "808 drums" → drums; "kit" alone does NOT imply drums (too ambiguous).
  for (const token of normalized.split(/\s+/)) {
    if (NEUTRAL_ROLES.has(token)) return true;
  }
  return false;
}

/**
 * Compute per-bar valid_for from MIDI pitch-class sets. HYBRID matching:
 *
 *  1. STRICT pass — a chord is valid for a bar iff EVERY pitch class sounded in
 *     that bar is a chord tone (strictest interpretation per proposal §14).
 *  2. RELAX pass — runs ONLY when strict finds nothing for a non-empty bar
 *     (e.g. a busy phrase with passing tones / extensions that no single chord
 *     fully covers). Keeps the best-fit chords, provided the best fit still
 *     covers at least half (ceil(size/2)) of the bar's distinct pitch classes.
 *     This keeps melodic layers PRESENT across the transition while staying
 *     chord-aware, instead of dropping the bar. If even the best chord covers
 *     fewer than half the notes, the bar stays excluded (genuinely non-tonal).
 *
 * Output keys are exactly the keys present in `byBar` — for a 2-bar source
 * scene this is {'1','2'}, for 8-bar it's {'1'..'8'}.
 */
function computeValidForFromMidi(
  byBar: Record<string, Set<number>>
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  const bars = Object.keys(byBar).sort((a, b) => Number(a) - Number(b));
  for (const bar of bars) result[bar] = [];

  for (const bar of bars) {
    const pcs = byBar[bar] ?? new Set<number>();
    if (pcs.size === 0) {
      // An empty bar is vacuously valid for any chord — treat as wildcard to
      // avoid losing material on silent bars.
      result[bar] = [NEUTRAL_WILDCARD];
      continue;
    }

    const strict: string[] = [];
    // Best-fit tracking for the relax fallback (only used if strict is empty).
    let bestOverlap = 0;
    const overlapByChord: Array<{ chord: string; overlap: number }> = [];

    for (const chord of CHORD_UNIVERSE) {
      let parsed: { root: string; type: string };
      try {
        parsed = parseChordString(chord);
      } catch {
        continue;
      }
      const chordDef = Object.values(CHORD_TYPES).find((c) => c.symbol === parsed.type);
      if (!chordDef) continue;
      const tones = chordPitchClasses(parsed.root, chordDef);
      let overlap = 0;
      for (const pc of pcs) {
        if (tones.has(pc)) overlap++;
      }
      if (overlap === pcs.size) strict.push(chord);
      if (overlap > 0) {
        overlapByChord.push({ chord, overlap });
        if (overlap > bestOverlap) bestOverlap = overlap;
      }
    }

    if (strict.length > 0) {
      result[bar] = dedupeByNormalizedKey(strict);
      continue;
    }

    // Relax: keep the best-fit chords iff they cover a majority of the bar's
    // distinct pitch classes. Otherwise leave the bar excluded.
    const majority = Math.ceil(pcs.size / 2);
    if (bestOverlap >= majority) {
      const relaxed = overlapByChord
        .filter((o) => o.overlap === bestOverlap)
        .map((o) => o.chord);
      result[bar] = dedupeByNormalizedKey(relaxed);
    } else {
      result[bar] = [];
    }
  }

  return result;
}

/**
 * Compute per-bar valid_for from sample chord-tag metadata. We normalize chord
 * strings through parseChordString + notePc so enharmonic spellings collapse —
 * caller can use either "C#:min" or "Db:min" interchangeably.
 */
function computeValidForFromSampleChords(
  byBar: Record<string, string[]>
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  const bars = Object.keys(byBar).sort((a, b) => Number(a) - Number(b));
  for (const bar of bars) {
    const raw = byBar[bar] ?? [];
    result[bar] = dedupeByNormalizedKey(
      raw.filter((c): c is string => typeof c === 'string' && c.length > 0)
    );
  }
  return result;
}

/**
 * Dedupe chord strings by their enharmonic-normalized form so the same chord
 * spelled differently (C#:min / Db:min) collapses to a single canonical entry.
 * Preserves the caller's original spelling for the kept entry.
 */
function dedupeByNormalizedKey(chords: string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const chord of chords) {
    const key = normalizeChordKey(chord);
    if (key === null) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(chord);
  }
  return kept;
}

function normalizeChordKey(chord: string): string | null {
  try {
    const { root, type } = parseChordString(chord);
    return `${notePc(root)}:${type}`;
  } catch {
    return null;
  }
}

/** Small helper for callers that want to check whether a bar is a wildcard. */
export function isWildcardBar(validFor: string[]): boolean {
  return validFor.length === 1 && validFor[0] === NEUTRAL_WILDCARD;
}

/**
 * Iterate the bar keys for a chord grid. Default returns ['1','2','3','4']
 * (legacy 4-bar callers); pass an explicit `barCount` for per-scene
 * variable-length grids.
 */
export function getBarKeys(barCount: number = 4): readonly string[] {
  return Array.from({ length: barCount }, (_, i) => String(i + 1));
}

/**
 * @deprecated Legacy 4-bar literal — kept for callers that genuinely
 * iterate a 4-bar grid. Prefer `getBarKeys(grid)` or
 * `Object.keys(grid)` for variable-length grids.
 */
export const BAR_KEYS: ReadonlyArray<string> = ['1', '2', '3', '4'];

// Re-export for convenience (keeps callers from importing from two places).
export type { BarIndex };
