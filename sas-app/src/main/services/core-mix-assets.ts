/**
 * Which tracks of a project are hits, risers and shots: the arrangement places only those as assets, on any bar. The
 * Mix Assets panel marks each of its tracks with a small stored value; a value's address is made from its content, so
 * one read is good for as long as the app runs. Projects without such a track read nothing.
 */
import { coreAppDataClient, DATA_GET_REFS_MAX, DATA_REF } from './core-app-data';
import { coreScenes, type CoreProjectModel } from './core-document';
import { MIX_ASSETS_PLUGIN_ID, mixAssetTagOf, type MixAssetTag } from './arranger/mix-asset-tags';

const MARK = `${MIX_ASSETS_PLUGIN_ID}/mixAsset`;
/** Ref → what it marks; null: a value that marks nothing. */
const known = new Map<string, MixAssetTag['kind'] | null>();
const KNOWN_MAX = 4096;

export type CoreAssetKinds = ReadonlyMap<string, MixAssetTag['kind']>;

export async function coreAssetKinds(p: CoreProjectModel): Promise<CoreAssetKinds> {
  const marks = new Map<string, string>();
  for (const { scene } of coreScenes(p)) {
    for (const t of scene.tracks) {
      const ref = (t.data?.[MARK] as { ref?: unknown } | undefined)?.ref;
      if (typeof ref === 'string' && DATA_REF.test(ref)) marks.set(t.id, ref);
    }
  }
  const unread = [...new Set(marks.values())].filter((ref) => !known.has(ref));
  if (known.size + unread.length > KNOWN_MAX) known.clear();
  for (let i = 0; i < unread.length; i += DATA_GET_REFS_MAX) {
    const r = await coreAppDataClient().dataGet(unread.slice(i, i + DATA_GET_REFS_MAX));
    if (!r.ok) {
      console.warn(`[CoreMixAssets] the hits, risers and shots could not be read: ${r.error}`);
      break;
    }
    for (const [ref, value] of Object.entries(r.data.values)) known.set(ref, mixAssetTagOf(value)?.kind ?? null);
  }
  const kinds = new Map<string, MixAssetTag['kind']>();
  for (const [id, ref] of marks) {
    const kind = known.get(ref);
    if (kind) kinds.set(id, kind);
  }
  return kinds;
}
