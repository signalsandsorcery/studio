/**
 * Bundle manifest builder (Phase 0, "bundle/0") for Freeze & Push.
 *
 * Pure data transformation: gathered project rows + hashed stem files → the
 * manifest the gateway's `validate_manifest` (sas-gateway
 * app/services/arranger/contract.py) accepts. The two sides must agree
 * field-for-field; the gateway is the enforcing end.
 *
 * Canonicalization mirror: `canonicalJson`/`sha256OfJson` reproduce the
 * gateway's canonical form (sorted keys, minimal separators, UTF-8) so the
 * client can log/compare the bundle hash the server will derive.
 *
 * See sas-app/docs/arranger-blueprint.md §4 and §12.
 */
import * as crypto from 'crypto';

import {
  RHYTHM_FEATURE_KEYS,
  type RhythmFeatureKey,
  type RhythmFeatures,
} from '@signalsandsorcery/arranger-contract';

export const MANIFEST_VERSION = 'bundle/0';
const ALLOWED_SCENE_BARS = new Set([2, 4, 8, 16]);

/**
 * One sidecar file of a cyclic stem (S-069): the COLD first pass or the TAIL
 * that rings after the last pass, cut from the same render as the stem.
 */
export interface StemSidecarInput {
  /** sha256 of the sidecar FILE bytes (its storage address). */
  sha256: string;
  sizeBytes: number;
  /** Length in frames at the bundle's canonical sample rate (> 0). */
  frames: number;
}

export interface ArrangerStemInput {
  trackId: string;
  name: string;
  role: string | null;
  family: string | null;
  volume: number;
  pan: number;
  /** sha256 of the stem FILE bytes (storage address), not the render-recipe hash. */
  sha256: string;
  sizeBytes: number;
  /** Freeze-time BS.1770 integrated LUFS — activates the cloud auto-mix role trims. */
  lufsI?: number;
  /** Freeze-time sample peak (dBFS). */
  peakDb?: number;
  /**
   * DB-side render-recipe hash (freeze-hash for synth tracks, sample identity
   * for sample tracks). Computable WITHOUT rendering — the staleness key the
   * metadata heartbeat diffs against (blueprint §7).
   */
  recipeHash?: string;
  /**
   * Artist mix carryover (additive, bundle/0-compatible; 2026-08-12): the
   * exact per-stem dB offset that reproduces the LOCAL audible mix from the
   * bit-honest stem file:
   *
   *   artistGainDb = −appliedTrimDb + fader dB + panel-bus dB
   *
   * The brain uses it as `stem_gain_db` (the starting mix) instead of its
   * role-LUFS auto-mix when present; the compiler applies it per lane, and
   * `pan` (above) is re-applied balance-law as before. Absent ⇒ old
   * behavior (role-LUFS auto-mix) — manifests without it stay byte-identical.
   */
  artistGainDb?: number;
  /**
   * Mix-freshness digest at SEAL time (additive): same hash the snapshot
   * heartbeat carries per track (`trackMixHash` — {fader, pan, bus dB}).
   * The gateway diffs snapshot vs bundle mix_hash exactly like recipe_hash,
   * so a fader move after a push reads as stale (metadata-only: the re-push
   * cache-hits every stem).
   */
  mixHash?: string;
  /**
   * Mix-asset tagging (additive, bundle/0-compatible): present only on
   * tracks owned by @signalsandsorcery/mix-assets, read from that plugin's
   * scene data at push time. Tagged stems are a one-shot placement PALETTE
   * for the cloud brain — never loop-tiled as lanes, at most one of each
   * kind sounding at a time. Untagged manifests stay byte-identical.
   */
  assetKind?: 'hit' | 'riser' | 'shot';
  /** Display/LLM vocabulary only (e.g. the sample's basename). */
  assetSampleName?: string;
  /**
   * Alt-track group (additive, bundle/0-compatible): stems sharing an
   * `altGroupId` are interchangeable ALTERNATIVES of one part — equally good,
   * filling the same role, and NEVER to sound simultaneously. The brain
   * alternates WHICH member plays across sections for variety instead of
   * layering them. Present only for grouped tracks; ungrouped manifests stay
   * byte-identical.
   */
  altGroupId?: string;
  /** Stable order within the group (lowest is the member local renders bake). */
  altGroupOrder?: number;
  /**
   * Lanes of ONE part (additive, bundle/0-compatible; S-316): the stems a
   * multi-lane panel made to sound together share an id, unique in their
   * scene. The brain counts them as one alternative. Not the plug-in's id:
   * two lead tracks made in one synth panel still compete. Absent on
   * ordinary layers, so their manifests stay byte-identical.
   */
  panelId?: string;
  /**
   * Layer-kind tagging (additive, bundle/0-compatible): 'fill' marks a
   * rotating drum FILL — a lane whose audio lives ONLY in the loop's final
   * bars (sas-drum-plugin fills; members of one fill share an altGroupOrder
   * unit). The brain must not read it as groove foundation despite its
   * kit-piece role, and places it approaching section boundaries. Untagged
   * manifests stay byte-identical.
   */
  layerKind?: 'fill';
  /**
   * Rhythm features (additive, bundle/0-compatible; S-010, brain-0.20.0):
   * `sas-audio-tool rhythm` output minus type/success, measured at push on
   * the stem's known grid for NON-harmonic stems only. The brain turns them
   * into a class + strength; the desktop never classifies. Absent when the
   * stem is harmonic, the tool predates the subcommand, or analysis failed —
   * so unmeasured manifests stay byte-identical.
   */
  rhythm?: RhythmFeatures;
  /**
   * Cyclic-stem sidecars (additive, bundle/0-compatible; S-069, J14): the
   * COLD first pass (a run's start → its first seam; frames = the stem's N)
   * and the TAIL (a run ending on a seam; absent when nothing rings). The
   * stem's own `content_hash` stays the CYCLIC loop. Each sidecar also rides
   * `files` as an ordinary stem blob. Absent ⇒ byte-identical manifests.
   */
  cold?: StemSidecarInput;
  tail?: StemSidecarInput;
}

export interface ArrangerSceneInput {
  sceneId: string;
  name: string;
  position: number;
  bars: number;
  timeSignature: string;
  /** Musical metadata (pass-through; the generator uses what it understands). */
  key?: string | null;
  genre?: string | null;
  chords?: unknown;
  stems: ArrangerStemInput[];
}

export interface ArrangerStackNode {
  position: number;
  sceneId: string;
  repeatCount: number;
}

export interface ArrangerProjectInput {
  title: string;
  bpm: number;
  canonicalSampleRate: number;
}

export interface BundleManifestFile {
  sha256: string;
  size_bytes: number;
  logical_path: string;
  kind: 'stem';
}

export interface BundleManifest {
  manifest_version: typeof MANIFEST_VERSION;
  project: { title: string; bpm: number; canonical_sample_rate: number };
  files: BundleManifestFile[];
  scenes: Array<{
    scene_id: string;
    name: string;
    position: number;
    bars: number;
    time_signature: string;
    key?: string | null;
    genre?: string | null;
    chords?: unknown;
    stems: Array<{
      content_hash: string;
      track_id: string;
      name: string;
      role: string | null;
      family: string | null;
      volume: number;
      pan: number;
      lufs_i?: number;
      peak_db?: number;
      recipe_hash?: string;
      /** Artist mix carryover — exact per-stem starting-mix gain (dB). */
      artist_gain_db?: number;
      /** Mix-freshness digest at seal time (diffs against snapshot mix_hash). */
      mix_hash?: string;
      /** Alt-track group membership — present only for grouped stems. */
      alt_group_id?: string;
      alt_group_order?: number;
      /** Lanes of one part share it (brain-0.24.0) — present only on a multi-lane panel's stems. */
      panel_id?: string;
      /** Drum-fill lane tagging (brain-0.15.0) — present only on fill stems. */
      layer_kind?: 'fill';
      asset_kind?: 'hit' | 'riser' | 'shot';
      asset?: { sample_name?: string };
      /** rf rhythm features (S-010) — present only on measured non-harmonic stems. */
      rhythm?: RhythmFeatures;
      /** Cyclic-stem sidecars (S-069) — copied verbatim onto contract StemRef.cold / .tail. */
      cold?: { content_hash: string; frames: number };
      tail?: { content_hash: string; frames: number };
    }>;
  }>;
  performance_stack: Array<{ position: number; scene_id: string; repeat_count: number }>;
  // S-210 (D-090): no composer_silenced — mute / solo are per view; the gateway treats it absent.
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function round3(v: number): number {
  return Math.round(v * 1_000) / 1_000;
}

/**
 * The wire form of a stem's rhythm features: `v` plus exactly the known rf
 * keys, each at 3 decimals (idempotent on the extractor's already-rounded
 * output), so the manifest never carries keys the contract doesn't name.
 */
export function manifestRhythm(features: RhythmFeatures): RhythmFeatures {
  const out = { v: features.v } as RhythmFeatures;
  for (const key of RHYTHM_FEATURE_KEYS) {
    out[key as RhythmFeatureKey] = round3(features[key]);
  }
  return out;
}

export function canonicalJson(obj: unknown): string {
  const sortValue = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortValue);
    if (v !== null && typeof v === 'object') {
      const rec = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(rec).sort()) out[key] = sortValue(rec[key]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sortValue(obj));
}

export function sha256OfJson(obj: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(obj), 'utf8').digest('hex');
}

export function buildBundleManifest(
  project: ArrangerProjectInput,
  scenes: ArrangerSceneInput[],
  stack: ArrangerStackNode[]
): BundleManifest {
  if (scenes.length === 0) {
    throw new Error('Arranger push: project has no pushable scenes');
  }
  const sceneIds = new Set(scenes.map((s) => s.sceneId));

  const files: BundleManifestFile[] = [];
  const manifestScenes: BundleManifest['scenes'] = [];
  for (const scene of scenes) {
    if (!ALLOWED_SCENE_BARS.has(scene.bars)) {
      throw new Error(
        `Arranger push: scene "${scene.name}" has unsupported bar count ${scene.bars}`
      );
    }
    if (scene.stems.length === 0) {
      throw new Error(`Arranger push: scene "${scene.name}" has no renderable layers`);
    }
    for (const stem of scene.stems) {
      if (!/^[0-9a-f]{64}$/.test(stem.sha256)) {
        throw new Error(
          `Arranger push: stem ${stem.trackId} has invalid sha256 "${stem.sha256}"`
        );
      }
      files.push({
        sha256: stem.sha256,
        size_bytes: stem.sizeBytes,
        logical_path: `stems/${scene.sceneId}/${stem.trackId}.wav`,
        kind: 'stem',
      });
      for (const [label, sidecar] of [['cold', stem.cold], ['tail', stem.tail]] as const) {
        if (!sidecar) continue;
        if (!/^[0-9a-f]{64}$/.test(sidecar.sha256)) {
          throw new Error(`Arranger push: stem ${stem.trackId} ${label} has invalid sha256 "${sidecar.sha256}"`);
        }
        if (!Number.isInteger(sidecar.frames) || sidecar.frames <= 0) {
          throw new Error(`Arranger push: stem ${stem.trackId} ${label} has invalid frames ${sidecar.frames}`);
        }
        files.push({
          sha256: sidecar.sha256,
          size_bytes: sidecar.sizeBytes,
          logical_path: `stems/${scene.sceneId}/${stem.trackId}.${label}.wav`,
          kind: 'stem',
        });
      }
    }
    manifestScenes.push({
      scene_id: scene.sceneId,
      name: scene.name,
      position: scene.position,
      bars: scene.bars,
      time_signature: scene.timeSignature,
      ...(scene.key !== undefined ? { key: scene.key } : {}),
      ...(scene.genre !== undefined ? { genre: scene.genre } : {}),
      ...(scene.chords !== undefined ? { chords: scene.chords } : {}),
      stems: scene.stems.map((stem) => ({
        content_hash: stem.sha256,
        track_id: stem.trackId,
        name: stem.name,
        role: stem.role,
        family: stem.family,
        volume: stem.volume,
        pan: stem.pan,
        ...(stem.lufsI !== undefined && Number.isFinite(stem.lufsI)
          ? { lufs_i: round4(stem.lufsI) }
          : {}),
        ...(stem.peakDb !== undefined && Number.isFinite(stem.peakDb)
          ? { peak_db: round4(stem.peakDb) }
          : {}),
        ...(stem.recipeHash ? { recipe_hash: stem.recipeHash } : {}),
        ...(stem.artistGainDb !== undefined && Number.isFinite(stem.artistGainDb)
          ? { artist_gain_db: round4(stem.artistGainDb) }
          : {}),
        ...(stem.mixHash ? { mix_hash: stem.mixHash } : {}),
        ...(stem.altGroupId
          ? { alt_group_id: stem.altGroupId, alt_group_order: stem.altGroupOrder ?? 0 }
          : {}),
        ...(stem.panelId ? { panel_id: stem.panelId } : {}),
        ...(stem.assetKind ? { asset_kind: stem.assetKind } : {}),
        ...(stem.assetKind && stem.assetSampleName
          ? { asset: { sample_name: stem.assetSampleName } }
          : {}),
        ...(stem.layerKind ? { layer_kind: stem.layerKind } : {}),
        ...(stem.rhythm ? { rhythm: manifestRhythm(stem.rhythm) } : {}),
        ...(stem.cold ? { cold: { content_hash: stem.cold.sha256, frames: stem.cold.frames } } : {}),
        ...(stem.tail ? { tail: { content_hash: stem.tail.sha256, frames: stem.tail.frames } } : {}),
      })),
    });
  }

  const filteredStack = stack.filter((n) => sceneIds.has(n.sceneId));
  const effectiveStack =
    filteredStack.length > 0
      ? filteredStack
      : scenes.map((s, i) => ({ position: i, sceneId: s.sceneId, repeatCount: 1 }));

  return {
    manifest_version: MANIFEST_VERSION,
    project: {
      title: project.title,
      bpm: project.bpm,
      canonical_sample_rate: project.canonicalSampleRate,
    },
    files,
    scenes: manifestScenes,
    performance_stack: effectiveStack
      .slice()
      .sort((a, b) => a.position - b.position)
      .map((n, i) => ({
        position: i,
        scene_id: n.sceneId,
        repeat_count: Math.max(1, Math.min(16, Math.floor(n.repeatCount))),
      })),
  };
}
