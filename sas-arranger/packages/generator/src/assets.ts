/**
 * Mix-asset palette (brain-0.11.0) — one-shot stems pushed by the mix-assets
 * panel, tagged `asset_kind` in the manifest.
 *
 * Asset stems are scene-length freezes of ordinary tracks (VST FX baked in):
 * a HIT stem carries its transient at beat 0 then silence; a RISER stem is
 * silence with the riser occupying the tail, ending exactly at the stem's
 * final frame; a SHOT is a misc one-shot at its authored offset. They are
 * NEVER loop-tiled as lanes — every module that enumerates "layers"
 * (profiling, the Lnn grid, rosters, handles, seam pools) filters them out,
 * and placement happens exclusively through the additive asset_hit /
 * asset_riser / asset_shot treatments with per-kind exclusivity.
 *
 * Variant identity is the CONTENT HASH: the same palette slot re-frozen in
 * several scenes (rotation) contributes one variant per distinct sample, so
 * the brain's pool is exactly "the sounds that exist", deduped.
 */
import type { BundleManifest } from './manifest';
import type { Rng } from './rng';

export type AssetKind = 'hit' | 'riser' | 'shot';

export const ASSET_KINDS: readonly AssetKind[] = ['hit', 'riser', 'shot'];

export interface AssetVariant {
  /** Canonical stem ref id (first manifest occurrence of this content hash). */
  refId: string;
  kind: AssetKind;
  /** Palette handle — hit1, riser2 … (the LLM/verbal-edit vocabulary). */
  handle: string;
  contentHash: string;
  /** Sample basename from the push tagging, when known. */
  sampleName: string | null;
}

export interface AssetPalette {
  variants: AssetVariant[];
  byKind: Map<AssetKind, AssetVariant[]>;
  byHandle: Map<string, AssetVariant>;
  /** EVERY asset stem-ref id, duplicates included — the lane-exclusion set. */
  assetRefIds: Set<string>;
  isEmpty: boolean;
}

function isAssetKind(v: unknown): v is AssetKind {
  return v === 'hit' || v === 'riser' || v === 'shot';
}

/** True when this manifest stem is a mix asset (not an ordinary layer). */
export function isAssetStem(stem: { asset_kind?: AssetKind | null }): boolean {
  return isAssetKind(stem.asset_kind);
}

export function buildAssetPalette(manifest: BundleManifest): AssetPalette {
  const variants: AssetVariant[] = [];
  const byKind = new Map<AssetKind, AssetVariant[]>();
  const byHandle = new Map<string, AssetVariant>();
  const assetRefIds = new Set<string>();
  const seenHashes = new Set<string>();
  const counts = new Map<AssetKind, number>();

  for (const scene of manifest.scenes) {
    scene.stems.forEach((stem, i) => {
      if (!isAssetKind(stem.asset_kind)) return;
      const refId = `s_${scene.scene_id}_${i}`;
      assetRefIds.add(refId);
      if (seenHashes.has(stem.content_hash)) return; // rotation duplicate
      seenHashes.add(stem.content_hash);
      const kind = stem.asset_kind;
      const n = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, n);
      const variant: AssetVariant = {
        refId,
        kind,
        handle: `${kind}${n}`,
        contentHash: stem.content_hash,
        sampleName: stem.asset?.sample_name ?? null,
      };
      variants.push(variant);
      byHandle.set(variant.handle, variant);
      const list = byKind.get(kind) ?? [];
      list.push(variant);
      byKind.set(kind, list);
    });
  }

  return { variants, byKind, byHandle, assetRefIds, isEmpty: variants.length === 0 };
}

/**
 * Deterministic per-seam variant rotation: pick the next variant of a kind,
 * avoiding the immediately-previous pick, keyed by (arrival scene, nth
 * arrival into it) — rerolling one block never reshuffles the others.
 */
export function pickPaletteVariant(
  palette: AssetPalette,
  kind: AssetKind,
  rng: Rng,
  lastHandle: string | null,
  toSceneId: string,
  nthArrival: number
): { refId: string; handle: string } | null {
  const pool = palette.byKind.get(kind);
  if (!pool || pool.length === 0) return null;
  const handle = rng.pick(
    pool.map((v) => v.handle),
    lastHandle,
    'asset',
    kind,
    toSceneId,
    nthArrival
  );
  const variant = palette.byHandle.get(handle);
  return variant ? { refId: variant.refId, handle: variant.handle } : null;
}
