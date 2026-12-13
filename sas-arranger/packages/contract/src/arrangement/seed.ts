/**
 * "Start arrangement" (plan §1.3): deterministic, never AI. One instance per
 * scene, each a fresh all-on variant of the scene's loop length.
 */
import { applyOps } from './apply';
import { keysBetween } from './order';
import type {
  ArrangementDoc,
  ArrangementId,
  IdFactory,
  InstanceId,
  Op,
  SceneCatalog,
  SceneId,
  VariantId,
} from './types';

export interface SeedOptions {
  arrangementId: ArrangementId;
  projectId: string;
  /** Default "Arrangement". */
  name?: string;
  /** Default: `<arrangementId>:i<n>` / `<arrangementId>:v<n>` (deterministic). */
  newId?: IdFactory;
}

/** The default id factory: deterministic and scoped to the arrangement. */
export function scopedIds(arrangementId: string): IdFactory {
  return (kind, index) => `${arrangementId}:${kind === 'instance' ? 'i' : 'v'}${index}`;
}

/**
 * "Start arrangement" as ops: create_arrangement, then one insert_instance
 * per scene — a fresh all-on variant of the scene's loop length. Order: the
 * catalog's scene-list order, or `order` (e.g. the old performance_nodes
 * order; repeats allowed, unknown scenes skipped). Deterministic, never AI.
 */
export function seedOps(
  catalog: SceneCatalog,
  order: readonly SceneId[] | null | undefined,
  opts: SeedOptions
): Op[] {
  const newId = opts.newId ?? scopedIds(opts.arrangementId);
  const byId = new Map(catalog.scenes.map((scene) => [scene.id, scene]));
  const scenes = (order ?? catalog.scenes.map((scene) => scene.id))
    .map((id) => byId.get(id))
    .filter((scene): scene is NonNullable<typeof scene> => scene !== undefined);
  const keys = keysBetween(null, null, scenes.length);
  const ops: Op[] = [
    {
      op: 'create_arrangement',
      arrangementId: opts.arrangementId,
      projectId: opts.projectId,
      name: opts.name ?? 'Arrangement',
    },
  ];
  scenes.forEach((scene, i) => {
    ops.push({
      op: 'insert_instance',
      instanceId: newId('instance', i + 1) as InstanceId,
      orderKey: keys[i],
      newVariant: {
        variantId: newId('variant', i + 1) as VariantId,
        sceneId: scene.id,
        lengthBars: scene.loopBars,
        newLayers: 'on',
      },
    });
  });
  return ops;
}

/** `seedOps` applied to an empty slot. */
export function seedDoc(
  catalog: SceneCatalog,
  order: readonly SceneId[] | null | undefined,
  opts: SeedOptions
): ArrangementDoc {
  const result = applyOps(null, seedOps(catalog, order, opts), { catalog });
  if (!result.doc || result.dropped.length > 0) {
    const why = result.dropped.map((d) => `${d.reason}${d.detail ? ` (${d.detail})` : ''}`).join(', ');
    throw new Error(`seedDoc: ${why || 'no document'}`);
  }
  return result.doc;
}
