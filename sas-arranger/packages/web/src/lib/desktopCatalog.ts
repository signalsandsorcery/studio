/**
 * The composition a desktop arrangement is edited over (the contract's
 * SceneCatalog). The gateway's own catalog (built from the draft's bundle
 * manifest) is the truth; until a response carries it, derive the best we can
 * from what the web already has: the project's scenes (manifest order), the
 * draft contract's stem_refs (every stem that PLAYS, with its own meter), and
 * the meters of the placed blocks. A track that is silent everywhere is then
 * missing — the page says so (`complete: false`).
 */
import type {
  ArrangementContract,
  CatalogScene,
  CatalogTrack,
  ProjectScene,
  SceneCatalog,
  SceneId,
  TrackId,
} from '@signalsandsorcery/arranger-contract';

export interface ResolvedCatalog {
  catalog: SceneCatalog;
  /** True when it came from the gateway (every pushed track), false when derived. */
  complete: boolean;
}

export function resolveCatalog(input: {
  gateway?: SceneCatalog | null;
  scenes?: ProjectScene[] | null;
  contract?: ArrangementContract | null;
}): ResolvedCatalog {
  if (input.gateway) return { catalog: input.gateway, complete: true };
  const contract = input.contract ?? null;
  const meters = new Map<string, string>();
  const loopBars = new Map<string, number>();
  for (const ref of Object.values(contract?.stem_refs ?? {})) {
    if (ref.time_signature && !meters.has(ref.scene_id)) meters.set(ref.scene_id, ref.time_signature);
    if (!loopBars.has(ref.scene_id)) loopBars.set(ref.scene_id, ref.bars);
  }
  for (const block of contract?.blocks ?? []) {
    if (block.kind === 'section' && !meters.has(block.scene_id)) meters.set(block.scene_id, block.time_signature);
  }
  const scenes: CatalogScene[] = [];
  const seen = new Set<string>();
  const addScene = (id: string, name: string | null | undefined, bars: number | null | undefined): void => {
    if (seen.has(id)) return;
    seen.add(id);
    scenes.push({
      id: id as SceneId,
      name: name || id,
      loopBars: bars ?? loopBars.get(id) ?? 4,
      meter: meters.get(id) ?? '4/4',
    });
  };
  for (const scene of input.scenes ?? []) addScene(scene.scene_id, scene.name, scene.bars);
  // Scenes the contract plays but the project list lacks (an older bundle): keep their order of appearance.
  for (const block of contract?.blocks ?? []) {
    if (block.kind === 'section') addScene(block.scene_id, block.scene_name, loopBars.get(block.scene_id));
  }
  const tracks: CatalogTrack[] = [];
  for (const [key, ref] of Object.entries(contract?.stem_refs ?? {})) {
    if (ref.asset_kind || !seen.has(ref.scene_id)) continue;
    tracks.push({
      id: ref.track_id as TrackId,
      homeSceneId: ref.scene_id as SceneId,
      role: ref.role,
      name: ref.name ?? ref.source_name ?? null,
      stemRef: key,
    });
  }
  // Group tracks by scene order (stable within a scene).
  const order = new Map(scenes.map((s, i) => [s.id as string, i]));
  tracks.sort((a, b) => (order.get(a.homeSceneId) ?? 0) - (order.get(b.homeSceneId) ?? 0));
  return { catalog: { scenes, tracks }, complete: false };
}
