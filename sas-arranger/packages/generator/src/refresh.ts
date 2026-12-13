/**
 * Refresh — carry an existing draft's ARRANGEMENT onto a newer bundle
 * (brain-0.11.0, Steve 2026-08-08: "it should not create a new random mix —
 * if I have not provided any feedback we should assume it's more-or-less
 * fine the way it is, but now we need to re-arrange somewhat because we
 * have new assets").
 *
 * Mechanism: the validated matrix snapshotted in the parent contract's
 * plan.matrix IS the record of the arrangement. Refresh remaps its layer
 * rows onto the new manifest by STABLE IDENTITY (scene_id + track_id — Lnn
 * ids shift when layers are added/removed), then re-lowers with the SAME
 * seed. No LLM call, no re-roll: the only audible changes are whatever
 * actually changed in the project — new mix assets get auto-placed at the
 * existing seams, edited layers re-render, removed layers drop with a
 * repair note.
 *
 * Because mix-asset stems get no layer rows at all, the assets-only case
 * remaps 1:1: same sections, same grid, same fades — plus the hits/risers.
 *
 * Parents without a matrix (procedural/flat drafts) refresh by re-running
 * the procedural brain with the parent's seed — the path RNG reproduces
 * the same template/assignments on the same scenes, so structure is
 * preserved there too.
 */
import type { BundleManifest } from './manifest';
import type { NormalizedBrief } from './brief';
import { buildContract } from './generate';
import type { Priors } from './priors';
import {
  layerTable,
  lowerMatrix,
  type ArrangementMatrix,
  type MatrixLayerInfo,
  type MatrixTreatment,
} from './matrix';

export interface RefreshOptions {
  aiSeams?: boolean;
  seamHits?: boolean;
  assets?: boolean;
  /** Provenance stamped into plan.refresh. */
  parentDraftId?: string;
  /**
   * Duel priors (P3): the project's Bradley–Terry blob, or absent. Refresh
   * used to be the one mode that never saw them; absent ⇒ byte-identical
   * output, exactly as on generate / remix / lower-matrix.
   */
  priors?: Priors | null;
  /**
   * Theme brief (brain-0.18.0): stamps plan.brief (+ violations) on the
   * refreshed contract. Peak fill stays OFF on refresh by design — a refresh
   * keeps the parent's arrangement; new layers stay silent until edited in.
   */
  brief?: NormalizedBrief | null;
}

export interface RefreshedContract {
  contract: Record<string, unknown>;
  repairs: string[];
}

/** `${scene_id}|${track_id}` — the push-stable layer identity. */
function identityOf(layer: MatrixLayerInfo, manifest: BundleManifest): string | null {
  const scene = manifest.scenes.find((s) => s.scene_id === layer.sceneId);
  const idx = Number(layer.stemRef.slice(layer.stemRef.lastIndexOf('_') + 1));
  const stem = scene?.stems[idx];
  return stem ? `${layer.sceneId}|${stem.track_id}` : null;
}

const LNN_RE = /^L\d+$/u;

/**
 * Remap a parent matrix's layer references (grid rows, fades, gains,
 * treatments) onto the new manifest's Lnn ids by stable identity. Non-Lnn
 * layer refs (asset handles like "hit1") pass through verbatim — the
 * lowering re-resolves them against the NEW palette and drops unknowns
 * with its own repairs.
 */
export function remapMatrix(
  parentMatrix: ArrangementMatrix,
  parentManifest: BundleManifest,
  newManifest: BundleManifest,
  repairs: string[]
): ArrangementMatrix {
  const parentLayers = layerTable(parentManifest).layers;
  const newLayers = layerTable(newManifest).layers;
  const newIdByIdentity = new Map<string, string>();
  for (const l of newLayers) {
    const identity = identityOf(l, newManifest);
    if (identity) newIdByIdentity.set(identity, l.id);
  }
  const lnnMap = new Map<string, string>();
  for (const pl of parentLayers) {
    const identity = identityOf(pl, parentManifest);
    const newId = identity ? newIdByIdentity.get(identity) : undefined;
    if (newId) lnnMap.set(pl.id, newId);
  }

  const grid: Record<string, string> = {};
  for (const [key, cells] of Object.entries(parentMatrix.grid ?? {})) {
    const mapped = lnnMap.get(key);
    if (mapped) {
      grid[mapped] = cells;
    } else {
      repairs.push(`refresh: layer ${key} no longer exists — its row dropped`);
    }
  }

  const mapLayerRef = (ref: string): string | null => {
    const mapped = lnnMap.get(ref);
    if (mapped) return mapped;
    if (LNN_RE.test(ref)) return null; // a real layer that vanished
    return ref; // asset handle / friendly handle — let lowering resolve it
  };

  const fades = (parentMatrix.fades ?? []).flatMap((f) => {
    const layer = mapLayerRef(f.layer);
    if (!layer) {
      repairs.push(`refresh: fade on vanished layer ${f.layer} dropped`);
      return [];
    }
    return [{ ...f, layer }];
  });

  const gains: Record<string, number> = {};
  for (const [key, db] of Object.entries(parentMatrix.gains ?? {})) {
    const layer = mapLayerRef(key);
    if (layer) gains[layer] = db;
    else repairs.push(`refresh: gain on vanished layer ${key} dropped`);
  }

  const treatments: MatrixTreatment[] = (parentMatrix.treatments ?? []).flatMap((t) => {
    const layer = mapLayerRef(t.layer);
    if (!layer) {
      repairs.push(`refresh: treatment ${t.type} on vanished layer ${t.layer} dropped`);
      return [];
    }
    return [{ ...t, layer, ...(t.params ? { params: { ...t.params } } : {}) }];
  });

  // New real layers with no parent row: silent by construction (their rows
  // are absent → padded '0' at lowering). Note it so the repairs surface
  // explains why a freshly-added layer isn't playing in the refreshed mix.
  for (const l of newLayers) {
    const identity = identityOf(l, newManifest);
    const inParent = identity && [...lnnMap.values()].includes(l.id);
    if (!inParent) {
      repairs.push(
        `refresh: new layer ${l.handle} was not in the parent mix — silent until ` +
          'you edit it in (or create a fresh mix)'
      );
    }
  }

  return {
    sections: parentMatrix.sections.map((s) => ({ ...s })),
    grid,
    ...(fades.length > 0 ? { fades } : {}),
    ...(Object.keys(gains).length > 0 ? { gains } : {}),
    ...(treatments.length > 0 ? { treatments } : {}),
  };
}

export function refreshContract(
  newManifest: BundleManifest,
  newBundleHash: string,
  seed: number,
  parentContract: Record<string, unknown>,
  parentManifest: BundleManifest | undefined,
  opts?: RefreshOptions
): RefreshedContract {
  const repairs: string[] = [];
  const parentPlan = (parentContract.plan ?? {}) as Record<string, unknown>;
  const parentMatrix = parentPlan.matrix as ArrangementMatrix | undefined;
  const style = typeof parentPlan.style === 'string' ? parentPlan.style : undefined;
  const parentGenerator = (parentContract.generator ?? {}) as Record<string, unknown>;
  const llmInfo = parentGenerator.llm as Record<string, unknown> | undefined;

  let contract: Record<string, unknown>;
  if (parentMatrix && parentMatrix.sections && parentMatrix.grid) {
    // Matrix parent: identity-remap when we have the parent manifest;
    // without it, trust Lnn stability (same-layers pushes) — still
    // deterministic, and the lowering repairs anything that drifted.
    const matrix = parentManifest
      ? remapMatrix(parentMatrix, parentManifest, newManifest, repairs)
      : parentMatrix;
    if (!parentManifest) {
      repairs.push('refresh: parent manifest unavailable — layer ids trusted as-is');
    }
    const lowered = lowerMatrix(newManifest, newBundleHash, seed, matrix, llmInfo, {
      style,
      aiSeams: opts?.aiSeams,
      seamHits: opts?.seamHits,
      assets: opts?.assets,
      priors: opts?.priors ?? null,
      brief: opts?.brief ?? null,
    });
    contract = lowered.contract;
    repairs.push(...lowered.repairs);
  } else {
    // Procedural parent: same seed on the new manifest reproduces the
    // structure deterministically (path RNG); assets auto-place.
    contract = buildContract(newManifest, newBundleHash, seed, {
      aiSeams: opts?.aiSeams,
      seamHits: opts?.seamHits,
      assets: opts?.assets,
      priors: opts?.priors ?? null,
      brief: opts?.brief ?? null,
    });
    repairs.push('refresh: parent had no matrix — structure reproduced from its seed');
  }

  const plan = (contract.plan ?? {}) as Record<string, unknown>;
  plan.refresh = {
    ...(opts?.parentDraftId ? { parent_draft_id: opts.parentDraftId } : {}),
    ...(repairs.length > 0 ? { repairs } : {}),
  };
  contract.plan = plan;
  return { contract, repairs };
}
