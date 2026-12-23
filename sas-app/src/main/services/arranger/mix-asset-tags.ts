/**
 * Mix-assets tagging — the plugin side of this contract is
 * sas-mix-assets/src/mix-asset-meta.ts (MixAssetMeta): one scene-scoped
 * plugin_data key per member track, `track:<tracks.id>:mixAsset`. Read
 * directly from the table (the plugin need not be running); malformed or
 * missing metadata means "untagged", never a failure.
 *
 * Shared by the arranger push (manifest `asset_kind`) and the local
 * arrangement catalog (`CatalogTrack.assetKind`).
 */
import type Database from 'better-sqlite3';

export const MIX_ASSETS_PLUGIN_ID = '@signalsandsorcery/mix-assets';
const MIX_ASSET_KEY_RE = /^track:(.+):mixAsset$/u;
const MIX_ASSET_KINDS = new Set(['hit', 'riser', 'shot']);

export interface MixAssetTag {
  kind: 'hit' | 'riser' | 'shot';
  sampleName?: string;
}

/** What one stored value marks its track as; null when it marks nothing. */
export function mixAssetTagOf(value: unknown): MixAssetTag | null {
  const meta = (value ?? {}) as { kind?: unknown; sampleName?: unknown };
  if (typeof meta.kind !== 'string' || !MIX_ASSET_KINDS.has(meta.kind)) return null;
  return {
    kind: meta.kind as MixAssetTag['kind'],
    ...(typeof meta.sampleName === 'string' ? { sampleName: meta.sampleName } : {}),
  };
}

export function loadMixAssetTags(
  db: Database.Database,
  projectId: string,
  sceneId: string
): Map<string, MixAssetTag> {
  const tags = new Map<string, MixAssetTag>();
  let rows: Array<{ key: string; value: string }>;
  try {
    rows = db
      .prepare(
        `SELECT key, value FROM plugin_data
         WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ?`
      )
      .all(MIX_ASSETS_PLUGIN_ID, projectId, sceneId) as Array<{ key: string; value: string }>;
  } catch {
    return tags; // plugin_data table absent (minimal test DBs) — untagged
  }
  for (const row of rows) {
    const match = MIX_ASSET_KEY_RE.exec(row.key);
    if (!match) continue;
    try {
      const tag = mixAssetTagOf(JSON.parse(row.value));
      if (tag) tags.set(match[1], tag);
    } catch {
      // malformed value → untagged
    }
  }
  return tags;
}
