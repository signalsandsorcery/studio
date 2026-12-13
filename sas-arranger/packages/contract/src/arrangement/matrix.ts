/**
 * The legacy matrix ↔ document converter (plan §1.3 "Lowering", J11). The
 * cloud brain's `plan.matrix` is interchange only: an old cloud draft can be
 * IMPORTED as a new local arrangement (never auto-applied), and a document
 * can be exported as a matrix. Positional `Lnn` rows exist only here; the
 * document keys everything by stable track id.
 *
 * matrix → doc: each section becomes an instance with its OWN variant
 * (newLayers 'on'); each layer's slice of the grid becomes its play state —
 * home layers: nothing when fully on, 'off' when silent, a mask otherwise;
 * guests: 'on' / a mask where they play. Fades and gains land on the section
 * variants. The brain's treatments (automatic fills, crashes, hits) are NOT
 * carried: arranging locally is manual (D15) and they stay in the cloud draft.
 * doc → matrix exports the user's placed treatments.
 */
import { applyOps, barsOn, resolveLayerPlay } from './apply';
import { keysBetween, orderedInstances } from './order';
import { sceneLetter } from './lower';
import { scopedIds } from './seed';
import type { ArrangementContract } from '../types';
import type {
  ArrangementDoc,
  ArrangementId,
  IdFactory,
  InstanceId,
  LayerLane,
  Op,
  SceneCatalog,
  SceneId,
  TrackId,
  VariantId,
} from './types';

/** A section of the brain's legacy `plan.matrix` (generator/src/matrix.ts). */
export interface LegacyMatrixSection {
  label: string;
  /** "S1" or a raw scene id. */
  scene: string;
  scene_name?: string;
  handle?: string;
  bars: number;
}

/** The cloud brain's `plan.matrix`: one '0'/'1' string per layer across the whole song. */
export interface LegacyMatrix {
  sections: LegacyMatrixSection[];
  /** Layer id ("L01") → one char per bar of the song. */
  grid: Record<string, string>;
  fades?: Array<{ layer: string; section: number; fade: 'in' | 'out'; beats: number }>;
  /** Per-layer trims in dB. */
  gains?: Record<string, number>;
  treatments?: Array<{
    layer: string;
    section: number | string;
    bar?: number;
    type: string;
    params?: Record<string, number | string>;
  }>;
}

/** One positional matrix row ("L01") and the stable track it stands for. */
export interface MatrixLayer {
  id: string;
  trackId: TrackId;
  sceneId: SceneId;
}

export interface MatrixToDocOptions {
  arrangementId: ArrangementId;
  projectId: string;
  name: string;
  newId?: IdFactory;
  /** "S1" → scene id, for matrices that still use scene keys. */
  sceneKeys?: Record<string, SceneId>;
}

function isAsset(ref: { asset_kind?: string | null }): boolean {
  return ref.asset_kind === 'hit' || ref.asset_kind === 'riser' || ref.asset_kind === 'shot';
}

/**
 * The brain's Lnn table rebuilt from a contract's stem_refs (manifest order,
 * mix-asset stems skipped): L01 = the first layer stem, and so on.
 */
export function layerTableFromContract(contract: Pick<ArrangementContract, 'stem_refs'>): {
  layers: MatrixLayer[];
  sceneKeys: Record<string, SceneId>;
} {
  const layers: MatrixLayer[] = [];
  const sceneKeys: Record<string, SceneId> = {};
  const seen = new Set<string>();
  for (const ref of Object.values(contract.stem_refs)) {
    if (!seen.has(ref.scene_id)) {
      seen.add(ref.scene_id);
      sceneKeys[`S${seen.size}`] = ref.scene_id as SceneId;
    }
    if (isAsset(ref)) continue;
    layers.push({
      id: `L${String(layers.length + 1).padStart(2, '0')}`,
      trackId: ref.track_id as TrackId,
      sceneId: ref.scene_id as SceneId,
    });
  }
  return { layers, sceneKeys };
}

/**
 * Legacy matrix → document: each section becomes an instance with its own
 * variant; each layer's slice of the grid becomes its play state (masks for
 * partial slices), fades and gains carry over; the brain's automatic
 * treatments stay in the cloud (D15). `notes` lists anything not carried.
 */
export function matrixToDoc(
  matrix: LegacyMatrix,
  layers: readonly MatrixLayer[],
  opts: MatrixToDocOptions
): { doc: ArrangementDoc; notes: string[] } {
  const notes: string[] = [];
  const newId = opts.newId ?? scopedIds(opts.arrangementId);
  const byLayerId = new Map(layers.map((layer) => [layer.id, layer]));
  for (const rowId of Object.keys(matrix.grid)) {
    if (!byLayerId.has(rowId)) notes.push(`grid row ${rowId} names no layer — dropped`);
  }
  const sectionIndex = (ref: number | string): number | null => {
    if (typeof ref === 'number') return Number.isInteger(ref) && ref >= 1 && ref <= matrix.sections.length ? ref - 1 : null;
    const i = matrix.sections.findIndex((s) => s.label === ref);
    return i >= 0 ? i : null;
  };

  // Per section: its scene, bar range and the layer overrides.
  let cursor = 0;
  const sections = matrix.sections.map((section) => {
    const sceneId = (opts.sceneKeys?.[section.scene] ?? section.scene) as SceneId;
    const start = cursor;
    cursor += section.bars;
    const lanes = new Map<TrackId, LayerLane>();
    for (const layer of layers) {
      const row = matrix.grid[layer.id] ?? '';
      const slice = [...Array(section.bars).keys()].map((b) => (row[start + b] === '1' ? '1' : '0')).join('');
      const home = layer.sceneId === sceneId;
      if (!slice.includes('0')) {
        if (!home) lanes.set(layer.trackId, { play: 'on' });
      } else if (!slice.includes('1')) {
        if (home) lanes.set(layer.trackId, { play: 'off' });
      } else {
        lanes.set(layer.trackId, { play: { mask: slice } });
      }
    }
    return { section, sceneId, start, lanes, plays: new Set<TrackId>() };
  });
  for (const s of sections) {
    for (const layer of layers) {
      const row = matrix.grid[layer.id] ?? '';
      if (row.slice(s.start, s.start + s.section.bars).includes('1')) s.plays.add(layer.trackId);
    }
  }
  const lane = (i: number, trackId: TrackId): LayerLane => {
    const existing = sections[i].lanes.get(trackId);
    if (existing) return existing;
    const fresh: LayerLane = {};
    sections[i].lanes.set(trackId, fresh);
    return fresh;
  };

  for (const fade of matrix.fades ?? []) {
    const layer = byLayerId.get(fade.layer);
    const i = sectionIndex(fade.section);
    if (!layer || i === null) {
      notes.push(`fade on ${fade.layer} in section ${fade.section} — unknown layer or section, dropped`);
      continue;
    }
    if (fade.fade === 'in') lane(i, layer.trackId).fadeInBeats = fade.beats;
    else lane(i, layer.trackId).fadeOutBeats = fade.beats;
  }
  for (const [layerId, db] of Object.entries(matrix.gains ?? {})) {
    const layer = byLayerId.get(layerId);
    if (!layer) {
      notes.push(`gain on ${layerId} — unknown layer, dropped`);
      continue;
    }
    if (!db) continue;
    sections.forEach((s, i) => {
      if (s.plays.has(layer.trackId)) lane(i, layer.trackId).gainDb = db;
    });
  }
  const left = (matrix.treatments ?? []).length;
  if (left > 0) {
    notes.push(`${left} automatic treatment(s) left in the cloud draft — local arranging places treatments by hand (D15)`);
  }

  const keys = keysBetween(null, null, sections.length);
  const ops: Op[] = [
    { op: 'create_arrangement', arrangementId: opts.arrangementId, projectId: opts.projectId, name: opts.name },
  ];
  sections.forEach((s, i) => {
    const layerRecord = Object.fromEntries(s.lanes) as Record<TrackId, LayerLane>;
    const op: Op = {
      op: 'insert_instance',
      instanceId: newId('instance', i + 1) as InstanceId,
      orderKey: keys[i],
      newVariant: {
        variantId: newId('variant', i + 1) as VariantId,
        sceneId: s.sceneId,
        lengthBars: s.section.bars,
        newLayers: 'on',
        layers: layerRecord,
      },
    };
    if (s.section.label) op.label = s.section.label;
    ops.push(op);
  });
  const result = applyOps(null, ops);
  for (const d of result.dropped) {
    notes.push(`section ${d.index} could not be imported: ${d.reason}${d.detail ? ` (${d.detail})` : ''}`);
  }
  if (!result.doc) throw new Error('matrixToDoc: the arrangement could not be created');
  return { doc: result.doc, notes };
}

/**
 * Document → legacy matrix (interchange): one section per instance, the grid
 * from each layer's effective play state. Lossy where the matrix can't say it
 * (linked variants, per-variant gains, phase overrides): see `notes`.
 * `layers` defaults to the catalog's tracks numbered L01… in catalog order.
 */
export function docToMatrix(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  layers?: readonly MatrixLayer[]
): { matrix: LegacyMatrix; layers: MatrixLayer[]; notes: string[] } {
  const notes: string[] = [];
  const table: MatrixLayer[] = layers
    ? [...layers]
    : catalog.tracks.map((track, i) => ({
        id: `L${String(i + 1).padStart(2, '0')}`,
        trackId: track.id,
        sceneId: track.homeSceneId,
      }));
  const scenes = new Map(catalog.scenes.map((scene, i) => [scene.id, { scene, index: i }]));
  const instances = orderedInstances(doc).filter((instance) => doc.variants[instance.variantId]);
  const ordinals = new Map<string, number>();
  const shared = new Map<string, number>();
  for (const instance of instances) shared.set(instance.variantId, (shared.get(instance.variantId) ?? 0) + 1);
  const linked = [...shared.values()].filter((n) => n > 1).length;
  if (linked > 0) notes.push(`${linked} linked variant(s) exported as independent sections`);

  const sections: LegacyMatrixSection[] = [];
  const grid: Record<string, string> = Object.fromEntries(table.map((layer) => [layer.id, '']));
  const fades: NonNullable<LegacyMatrix['fades']> = [];
  const treatments: NonNullable<LegacyMatrix['treatments']> = [];
  const gains = new Map<string, number[]>();
  let phaseOverrides = 0;

  instances.forEach((instance, i) => {
    const variant = doc.variants[instance.variantId];
    const info = scenes.get(variant.sceneId);
    const ordinal = (ordinals.get(variant.sceneId) ?? 0) + 1;
    ordinals.set(variant.sceneId, ordinal);
    sections.push({
      label: instance.label ?? info?.scene.name ?? variant.sceneId,
      scene: variant.sceneId,
      ...(info ? { scene_name: info.scene.name } : {}),
      handle: `${info ? sceneLetter(info.index) : '?'}${ordinal}`,
      bars: variant.lengthBars,
    });
    if (!info) notes.push(`section ${i + 1}: scene ${variant.sceneId} is missing — exported silent`);

    for (const layer of table) {
      const on = info
        ? barsOn(resolveLayerPlay(variant, { id: layer.trackId, homeSceneId: layer.sceneId }).play, variant.lengthBars)
        : new Array<boolean>(variant.lengthBars).fill(false);
      grid[layer.id] += on.map((b) => (b ? '1' : '0')).join('');
      const lane = variant.layers[layer.trackId];
      if (!lane) continue;
      if (lane.fadeInBeats) fades.push({ layer: layer.id, section: i + 1, fade: 'in', beats: lane.fadeInBeats });
      if (lane.fadeOutBeats) fades.push({ layer: layer.id, section: i + 1, fade: 'out', beats: lane.fadeOutBeats });
      if (lane.phase) phaseOverrides++;
      if (on.some(Boolean)) {
        const list = gains.get(layer.id) ?? [];
        list.push(lane.gainDb ?? 0);
        gains.set(layer.id, list);
      }
      for (const t of lane.treatments ?? []) {
        const out: NonNullable<LegacyMatrix['treatments']>[number] = {
          layer: layer.id,
          section: i + 1,
          bar: t.bar,
          type: t.type,
        };
        if (t.params) out.params = t.params;
        treatments.push(out);
      }
    }
    // Home layers that play with no entry count as gain 0.
    for (const layer of table) {
      if (variant.layers[layer.trackId] || !info) continue;
      const { play } = resolveLayerPlay(variant, { id: layer.trackId, homeSceneId: layer.sceneId });
      if (play !== 'off') {
        const list = gains.get(layer.id) ?? [];
        list.push(0);
        gains.set(layer.id, list);
      }
    }
  });
  if (phaseOverrides > 0) notes.push(`${phaseOverrides} phase override(s) dropped (the matrix has no phase)`);

  const matrix: LegacyMatrix = { sections, grid };
  if (fades.length > 0) matrix.fades = fades;
  const gainRecord: Record<string, number> = {};
  for (const layer of table) {
    const list = gains.get(layer.id);
    if (!list) continue;
    const nonzero = list.filter((db) => db !== 0);
    if (nonzero.length === 0) continue;
    if (nonzero.length !== list.length || new Set(nonzero).size > 1) {
      notes.push(`${layer.id}: per-section gains differ — exported as ${nonzero[0]} dB`);
    }
    gainRecord[layer.id] = nonzero[0];
  }
  if (Object.keys(gainRecord).length > 0) matrix.gains = gainRecord;
  if (treatments.length > 0) matrix.treatments = treatments;
  return { matrix, layers: table, notes };
}

/** Import a cloud draft as a new local arrangement: its `plan.matrix` through `matrixToDoc`. */
export function contractToDoc(
  contract: ArrangementContract,
  opts: MatrixToDocOptions
): { doc: ArrangementDoc; notes: string[] } | null {
  const matrix = (contract.plan as { matrix?: LegacyMatrix } | undefined)?.matrix;
  if (!matrix || !Array.isArray(matrix.sections) || typeof matrix.grid !== 'object') return null;
  const { layers, sceneKeys } = layerTableFromContract(contract);
  return matrixToDoc(matrix, layers, { ...opts, sceneKeys: { ...sceneKeys, ...opts.sceneKeys } });
}
