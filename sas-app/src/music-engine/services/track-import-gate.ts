/**
 * Track-import gate — the single deterministic decision for "can this track be
 * imported from another scene into the active scene, and if so does its MIDI
 * need tiling?"
 *
 * Mirrors the harmonic guardrail the transition generator uses: neutral layers
 * (drums/perc/fx) are always safe; harmonic layers (bass/keys/pads/lead…) are
 * only importable when the source scene's key is compatible with the
 * destination's. Length policy is content-aware:
 *   - MIDI: copy across scene lengths; tile a shorter pattern to fill a longer
 *     loop; reject a source longer than the destination.
 *   - Audio / sample (stems / loops): strict — require matching length AND
 *     tempo so the baked audio still lines up (no time-stretch in v1).
 *
 * Pure function — no DB, no engine (EntityResolver discipline). The caller
 * pre-loads the track row + both scenes' musical context and passes them in.
 */

import type { Key } from '../models/LoopProject';
import type { QuarterBarChordGrid } from '../../shared/types/transition-plan.types';
import {
  computeKeyCompatibility,
  parseSceneKey,
} from './transition-key-compatibility';
import {
  familyFromProvenanceAndRole,
  type LayerFamilyTag,
} from './layer-family-resolver';

export interface ImportGateSource {
  /** RAW tracks.role (granular folder/category name), if any. */
  role: string | null;
  /** tracks.plugin_id — provenance for the neutral/harmonic decision. */
  pluginId: string | null;
  /** Frozen tracks.layer_family when populated; wins over re-derivation. */
  layerFamily: LayerFamilyTag | null;
  /** 'sample' for loops (always neutral); 'synth' otherwise. */
  kind?: 'synth' | 'sample';
  /** 'midi' (default), 'audio' (stems), or 'sample' (loops). */
  contentType: string | null;
  /** Source pattern length in bars. */
  bars: number;
}

export interface ImportGateScene {
  /** Free-ish key string ("C major", "c# minor") — parsed defensively. */
  key: string | null;
  chords?: QuarterBarChordGrid;
}

export interface ImportGateInput {
  source: ImportGateSource;
  sourceScene: ImportGateScene;
  destScene: ImportGateScene & {
    /** Destination scene loop length in bars. */
    bars: number;
    /** Destination scene tempo (project-global). */
    tempo: number;
  };
  /** Source scene tempo (project-global — equal within a project, checked defensively). */
  sourceTempo: number;
}

export interface ImportGateResult {
  allowed: boolean;
  /** Human-readable reason when `allowed` is false — surfaced as a tooltip. */
  reason?: string;
  /** True when the MIDI pattern must be tiled to fill the destination loop. */
  requiresTiling?: boolean;
  /** Repeat count when tiling (destBars / sourceBars). */
  tileFactor?: number;
}

function isAudioContent(contentType: string | null): boolean {
  return contentType === 'audio' || contentType === 'sample';
}

function formatKey(parsed: Key | null, raw: string | null): string {
  if (parsed) return `${parsed.tonic} ${parsed.mode}`;
  return raw && raw.trim().length > 0 ? raw : 'an unknown key';
}

/**
 * Decide whether `source` (from `sourceScene`) can be imported into `destScene`.
 * Never throws. Checks harmonic compatibility first (a key clash is the most
 * important reason to block), then the content-specific length/tempo policy.
 */
export function evaluateTrackImport(input: ImportGateInput): ImportGateResult {
  const { source, sourceScene, destScene, sourceTempo } = input;

  // 1. Harmonicity: persisted family wins, else derive from provenance+role.
  //    A null derivation (genuinely unclassified) defaults to harmonic — the
  //    safe choice, since it then requires a key match rather than waving it
  //    through.
  const harmonicity: LayerFamilyTag =
    source.layerFamily ??
    familyFromProvenanceAndRole(source.pluginId, source.role, null, source.kind) ??
    'harmonic';

  // 2. Harmonic layers must land in a key-compatible scene. Neutral layers
  //    (drums/perc/fx, all sample tracks) skip this entirely.
  if (harmonicity === 'harmonic') {
    const compat = computeKeyCompatibility(
      sourceScene.key,
      destScene.key,
      sourceScene.chords,
      destScene.chords,
    );
    if (!compat.compatible) {
      const from = formatKey(compat.keyA, sourceScene.key);
      const to = formatKey(compat.keyB, destScene.key);
      return {
        allowed: false,
        reason: `Key ${from} isn't compatible with ${to} (compatibility ${compat.score}/100)`,
      };
    }
  }

  // 3. Length / tempo policy.
  if (isAudioContent(source.contentType)) {
    // Audio is baked at a fixed length + tempo — v1 requires an exact match so
    // it lines up without time-stretching.
    if (source.bars !== destScene.bars) {
      return {
        allowed: false,
        reason: `Audio is ${source.bars} bars but this scene is ${destScene.bars} — audio import needs a matching length`,
      };
    }
    if (sourceTempo !== destScene.tempo) {
      return {
        allowed: false,
        reason: `Audio is baked at ${sourceTempo} BPM but this scene is ${destScene.tempo} BPM`,
      };
    }
    return { allowed: true };
  }

  // MIDI: tile a shorter pattern, reject a longer one.
  if (source.bars > destScene.bars) {
    return {
      allowed: false,
      reason: `Source is ${source.bars} bars but this scene is only ${destScene.bars}`,
    };
  }
  if (source.bars < destScene.bars) {
    return {
      allowed: true,
      requiresTiling: true,
      tileFactor: Math.floor(destScene.bars / source.bars),
    };
  }
  return { allowed: true };
}

// Re-export for callers that want to format keys consistently with the gate.
export { parseSceneKey };

/** What a panel imports: loops take sample tracks, stems take audio tracks, every other panel takes MIDI tracks. */
export function importFamilyOfPanel(pluginId: string): 'midi' | 'sample' | 'audio' {
  if (pluginId === '@signalsandsorcery/loops') return 'sample';
  if (pluginId === '@signalsandsorcery/stems' || pluginId === '@signalsandsorcery/prompt2audio') return 'audio';
  return 'midi';
}

const DRUM_PANEL = '@signalsandsorcery/drum-generator';
const MELODIC_PANELS = new Set(['@signalsandsorcery/synth-generator', '@signalsandsorcery/instrument-generator']);
export const DRUM_NEEDS_PERCUSSION = 'The Drum panel needs a percussive role — a melodic part has no drum kit.';

/** The drum panel cannot take over a melodic part of the same scene; every other pairing is allowed. */
export function sameScenePartBlocked(destPluginId: string, part: { owner: string | null; layerFamily: LayerFamilyTag | null; role: string | null }): boolean {
  if (destPluginId !== DRUM_PANEL || part.owner === DRUM_PANEL) return false;
  if (part.owner && MELODIC_PANELS.has(part.owner)) return true;
  return (part.layerFamily ?? familyFromProvenanceAndRole(null, part.role, null) ?? 'harmonic') !== 'neutral';
}

/** The imported track's name: its own, else "<name> (imported)", "<name> (imported 3)", ... */
export function importedTrackName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base} (imported${i === 2 ? '' : ` ${i}`})`;
    if (!taken.has(candidate)) return candidate;
  }
}
