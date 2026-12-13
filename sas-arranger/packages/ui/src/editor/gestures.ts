/**
 * Gestures → contract op batches (plan §1.3 "Gestures → ops"). Pure: each
 * returns the exact batch a gesture emits (empty = nothing to do); the host
 * applies it (desktop: the workspace over IPC; web: applyOps + CAS). New ids
 * come from an IdSource, so tests and replays are deterministic.
 *
 * | Gesture                                   | Ops                                              |
 * |-------------------------------------------|--------------------------------------------------|
 * | drag a scene from the palette             | insert_instance (new variant, all on)            |
 * | drag a library variant (Alt = linked)     | insert_instance (a copy, or linked)              |
 * | drag instance header(s)                   | move_instance per instance (+ respace)           |
 * | Cmd/Ctrl-drag · copy/paste                | duplicate_instance {linked: false} per instance  |
 * | Alt-drag                                  | duplicate_instance {linked: true} per instance   |
 * | drag an instance's right edge             | set_variant_length (linked copies follow)        |
 * | Alt-drag a LINKED instance's right edge   | make_unique + set_variant_length on the new copy |
 * | Delete / Backspace                        | delete_instance per instance                     |
 * | "Make unique"                             | make_unique                                      |
 * | click a layer cell                        | set_layer_play (the whole instance)              |
 * | paint bars (across instances too)         | ONE set_layer_play per variant crossed           |
 * | drag a clip's fade handle (S-381)         | clipEditOps (contract): set_clip_fade, that clip |
 * | drag a clip's start / end edge (S-286)    | clipEdgeOps (contract): set_layer_play + phase   |
 * |   · Alt+⇧+← / → · Alt+← / →               |   segments + splits on the lane — reveal, a trim |
 * | drag a group header / track name (S-284/5) | moveSceneOps / moveTrackOps (contract): ONE      |
 * |   · Move up / down · Alt(+⇧)+↑ / ↓         |   set_scene_order / set_track_order (view only)  |
 * | run menu: Fade in / out ▸, Remove fades   | clipEditOps: the selected clips' edges (S-381)   |
 * | run menu: Gain ▸ · Alt + wheel on a clip  | clipEditOps: set_clip_gain on those clips        |
 * | section menu: Fade in / out section ▸     | clipEditOps: each layer's clip at its first / last |
 * |                                           |   bar (plan §1.3's shortcut)                     |
 * | lane gain (the inspector's lane default)  | set_layer_gain                                   |
 * | "Turn off in arranged sections" (J4)      | set_layer_play off per carved variant            |
 * | drop a treatment on a lane cell           | set_treatment (+ clear_treatment of any replacing |
 * |                                           |   treatment it would overlap on that lane)       |
 * | drop an asset on a cell / instance header | set_treatment on the ASSET track's lane (a hit on |
 * |                                           |   bar 1, a riser on the last bar)                |
 * | drag a placed treatment                   | set_treatment (same variant) or clear + set      |
 * | Delete on a selected treatment            | clear_treatment                                  |
 * | edit its params in the inspector          | set_treatment (same id)                          |
 */
import {
  clipEditOps,
  assetTreatmentType,
  placementKeys,
  MAX_LAYER_GAIN_DB,
  MAX_VARIANT_BARS,
  MAX_PICKUP_BARS,
  orderedInstances,
  resolveLayerPlay,
  barsOn,
  treatmentBars,
  TREATMENT_SPECS,
  copyVariantInit,
  type ArrangementDoc,
  type CatalogTrack,
  type Instance,
  type InstanceId,
  type LayerPhase,
  type LayerPlay,
  type Op,
  type RegionSelection,
  type SceneCatalog,
  type SceneId,
  type TrackId,
  type Treatment,
  type TreatmentType,
  type Variant,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

import { beatAt } from './beatGrid';
import type { CellRef, LaneRun, TimelineModel, TreatmentRef } from './model';
import { formatFadeLength } from './waveform';

/** Where new instance / variant / treatment ids come from (the desktop passes uuids). */
export interface IdSource {
  instance(): InstanceId;
  variant(): VariantId;
  treatment(): string;
}

/** An IdSource over one string factory (e.g. `crypto.randomUUID`). */
export function idSource(next: () => string): IdSource {
  return { instance: () => next() as InstanceId, variant: () => next() as VariantId, treatment: () => next() };
}

/** Deterministic ids for tests: `i1, i2 …` / `v1, v2 …` / `t1, t2 …` under a prefix. */
export function counterIds(prefix = 'new'): IdSource {
  let i = 0;
  let v = 0;
  let t = 0;
  return {
    instance: () => `${prefix}:i${++i}` as InstanceId,
    variant: () => `${prefix}:v${++v}` as VariantId,
    treatment: () => `${prefix}:t${++t}`,
  };
}

/** `n` order keys for instances placed at `index` (moved to the contract, S-096; re-exported for hosts). */
export { placementKeys };

/** Timeline-ordered instances among `ids` (unknown ids dropped). */
function inOrder(doc: ArrangementDoc, ids: readonly InstanceId[]): Instance[] {
  const wanted = new Set(ids);
  return orderedInstances(doc).filter((inst) => wanted.has(inst.id));
}

/** Drop a scene from the palette at `index` (0 … n): a fresh all-on variant of its loop length. */
export function insertSceneOps(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  sceneId: SceneId,
  index: number,
  ids: IdSource
): Op[] {
  const scene = catalog.scenes.find((s) => s.id === sceneId);
  if (!scene) return [];
  const { keys, respace } = placementKeys(doc, 1, index);
  return [
    ...respace,
    {
      op: 'insert_instance',
      instanceId: ids.instance(),
      orderKey: keys[0],
      newVariant: { variantId: ids.variant(), sceneId, lengthBars: scene.loopBars, newLayers: 'on' },
    },
  ];
}

/** Drop a library variant at `index`: an independent copy, or `linked` to the library variant itself. */
export function insertVariantOps(
  doc: ArrangementDoc,
  variantId: VariantId,
  index: number,
  opts: { linked: boolean },
  ids: IdSource
): Op[] {
  const variant = doc.variants[variantId];
  if (!variant) return [];
  const { keys, respace } = placementKeys(doc, 1, index);
  if (opts.linked) return [...respace, { op: 'insert_instance', instanceId: ids.instance(), orderKey: keys[0], variantId }];
  return [
    ...respace,
    {
      op: 'insert_instance',
      instanceId: ids.instance(),
      orderKey: keys[0],
      newVariant: { variantId: ids.variant(), ...copyVariantInit(variant) },
    },
  ];
}

/**
 * Move instances (a multi-selection moves as one block, keeping its order) so
 * they land before `beforeIndex` of the CURRENT order (0 … n). Empty when
 * nothing would change.
 */
export function moveInstancesOps(doc: ArrangementDoc, instanceIds: readonly InstanceId[], beforeIndex: number): Op[] {
  const order = orderedInstances(doc);
  const moving = inOrder(doc, instanceIds);
  if (moving.length === 0) return [];
  const movingIds = new Set(moving.map((i) => i.id));
  const remainingIndex = order.slice(0, Math.max(0, beforeIndex)).filter((i) => !movingIds.has(i.id)).length;
  const remaining = order.filter((i) => !movingIds.has(i.id));
  const after = [...remaining.slice(0, remainingIndex), ...moving, ...remaining.slice(remainingIndex)];
  if (after.every((inst, k) => inst.id === order[k].id)) return [];
  const { keys, respace } = placementKeys(doc, moving.length, remainingIndex, movingIds);
  return [
    ...respace,
    ...moving.map((inst, k): Op => ({ op: 'move_instance', instanceId: inst.id, orderKey: keys[k] })),
  ];
}

/** Copy instances to `beforeIndex` (0 … n): independent copies, or linked ones. */
export function duplicateInstancesOps(
  doc: ArrangementDoc,
  instanceIds: readonly InstanceId[],
  beforeIndex: number,
  opts: { linked: boolean },
  ids: IdSource
): Op[] {
  const sources = inOrder(doc, instanceIds);
  if (sources.length === 0) return [];
  const { keys, respace } = placementKeys(doc, sources.length, beforeIndex);
  return [
    ...respace,
    ...sources.map((inst, k): Op =>
      opts.linked
        ? { op: 'duplicate_instance', sourceInstanceId: inst.id, newInstanceId: ids.instance(), orderKey: keys[k], linked: true }
        : {
            op: 'duplicate_instance',
            sourceInstanceId: inst.id,
            newInstanceId: ids.instance(),
            orderKey: keys[k],
            linked: false,
            newVariantId: ids.variant(),
          }
    ),
  ];
}

export function deleteInstancesOps(doc: ArrangementDoc, instanceIds: readonly InstanceId[]): Op[] {
  return inOrder(doc, instanceIds).map((inst): Op => ({ op: 'delete_instance', instanceId: inst.id }));
}

/** Resize an instance's variant (linked copies resize with it). Whole bars, 1 … MAX. */
export function resizeOps(doc: ArrangementDoc, instanceId: InstanceId, lengthBars: number): Op[] {
  const inst = doc.instances[instanceId];
  const variant = inst && doc.variants[inst.variantId];
  if (!variant) return [];
  const bars = Math.max(1, Math.min(MAX_VARIANT_BARS, Math.round(lengthBars)));
  return bars === variant.lengthBars ? [] : [{ op: 'set_variant_length', variantId: variant.id, lengthBars: bars }];
}

/**
 * Resize ONE instance: a linked instance first gets its own copy of the
 * variant (make_unique), then that copy is resized — one batch, one undo; its
 * linked copies keep their length. An unlinked instance just resizes.
 */
export function unlinkResizeOps(doc: ArrangementDoc, instanceId: InstanceId, lengthBars: number, ids: IdSource): Op[] {
  const inst = doc.instances[instanceId];
  const variant = inst && doc.variants[inst.variantId];
  if (!variant) return [];
  const bars = Math.max(1, Math.min(MAX_VARIANT_BARS, Math.round(lengthBars)));
  if (bars === variant.lengthBars) return [];
  const linked = Object.values(doc.instances).some((other) => other.id !== instanceId && other.variantId === variant.id);
  if (!linked) return resizeOps(doc, instanceId, bars);
  const copy = ids.variant();
  return [
    { op: 'make_unique', instanceId, newVariantId: copy },
    { op: 'set_variant_length', variantId: copy, lengthBars: bars },
  ];
}

/**
 * The song's pickup bars (S-385) changed by `delta`, kept within 0 …
 * MAX_PICKUP_BARS: one set_pickup_bars, or [] when nothing changes. Works on
 * an empty arrangement too (the slot waits for a first section).
 */
export function pickupBarsOps(doc: ArrangementDoc, delta: number): Op[] {
  const now = doc.pickupBars ?? 0;
  const next = Math.max(0, Math.min(MAX_PICKUP_BARS, now + delta));
  return next === now ? [] : [{ op: 'set_pickup_bars', pickupBars: next > 0 ? next : null }];
}

export function makeUniqueOps(doc: ArrangementDoc, instanceId: InstanceId, ids: IdSource): Op[] {
  return doc.instances[instanceId] ? [{ op: 'make_unique', instanceId, newVariantId: ids.variant() }] : [];
}

export function labelOps(doc: ArrangementDoc, instanceId: InstanceId, label: string | null): Op[] {
  const inst = doc.instances[instanceId];
  if (!inst || (inst.label ?? null) === (label || null)) return [];
  return [{ op: 'set_instance_label', instanceId, label: label || null }];
}

/** Save the instance's variant to the library under `name`. */
export function saveToLibraryOps(doc: ArrangementDoc, instanceId: InstanceId, name: string): Op[] {
  const inst = doc.instances[instanceId];
  return inst ? [{ op: 'save_variant_to_library', variantId: inst.variantId, name }] : [];
}

function trackOf(catalog: SceneCatalog, trackId: TrackId): CatalogTrack | undefined {
  return catalog.tracks.find((t) => t.id === trackId);
}

/** Bars → a canonical play value, or null when it is the variant's default for this track. */
function playFor(bars: boolean[], variant: Variant, track: CatalogTrack): LayerPlay | null {
  const play: LayerPlay = bars.every(Boolean) ? 'on' : bars.some(Boolean) ? { mask: bars.map((b) => (b ? '1' : '0')).join('') } : 'off';
  const fallback = track.homeSceneId === variant.sceneId ? variant.newLayers : 'off';
  return typeof play === 'string' && play === fallback ? null : play;
}

/** Click a layer cell: the layer on / off for the WHOLE instance (back to the default when that's what it becomes). */
export function toggleLayerOps(doc: ArrangementDoc, catalog: SceneCatalog, instanceId: InstanceId, trackId: TrackId): Op[] {
  const inst = doc.instances[instanceId];
  const variant = inst && doc.variants[inst.variantId];
  const track = trackOf(catalog, trackId);
  if (!variant || !track) return [];
  const on = barsOn(resolveLayerPlay(variant, track).play, variant.lengthBars).some(Boolean);
  const bars = new Array<boolean>(variant.lengthBars).fill(!on);
  return [{ op: 'set_layer_play', variantId: variant.id, trackId, play: playFor(bars, variant, track) }];
}

/**
 * Paint a layer across a bar range — within one instance or across several
 * (a's kick through b and c): ONE set_layer_play per variant crossed (linked
 * instances merge into their shared variant), as one batch. Instances of a
 * missing scene are skipped; unchanged variants emit nothing.
 */
export function paintOps(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  trackId: TrackId,
  from: CellRef,
  to: CellRef,
  value: boolean
): Op[] {
  const track = trackOf(catalog, trackId);
  if (!track) return [];
  const scenes = new Set(catalog.scenes.map((s) => s.id));
  const order = orderedInstances(doc);
  const [a, b] =
    from.instanceIndex < to.instanceIndex || (from.instanceIndex === to.instanceIndex && from.bar <= to.bar) ? [from, to] : [to, from];
  const touched = new Map<VariantId, { variant: Variant; before: boolean[]; after: boolean[] }>();
  for (let k = a.instanceIndex; k <= b.instanceIndex; k++) {
    const inst = order[k];
    const variant = inst && doc.variants[inst.variantId];
    if (!variant || !scenes.has(variant.sceneId)) continue;
    let entry = touched.get(variant.id);
    if (!entry) {
      const before = barsOn(resolveLayerPlay(variant, track).play, variant.lengthBars);
      entry = { variant, before, after: [...before] };
      touched.set(variant.id, entry);
    }
    const first = k === a.instanceIndex ? a.bar : 1;
    const last = k === b.instanceIndex ? b.bar : variant.lengthBars;
    for (let bar = Math.max(1, first); bar <= Math.min(variant.lengthBars, last); bar++) entry.after[bar - 1] = value;
  }
  const ops: Op[] = [];
  for (const { variant, before, after } of touched.values()) {
    if (after.every((on, i) => on === before[i])) continue;
    ops.push({ op: 'set_layer_play', variantId: variant.id, trackId, play: playFor(after, variant, track) });
  }
  return ops;
}

/** Set a lane's fades in one instance's variant (null or 0 clears). Beats snap to 1/4. */
export function fadeOps(
  doc: ArrangementDoc,
  instanceId: InstanceId,
  trackId: TrackId,
  fades: { fadeInBeats?: number | null; fadeOutBeats?: number | null },
  /**
   * snap: false keeps the length as given (to 1/1000 beat) — a handle dragged
   * with Alt; `step` is the grid otherwise (default 1/4 beat; the wave editor
   * uses 1/16).
   */
  opts: { snap?: boolean; step?: number } = {}
): Op[] {
  const inst = doc.instances[instanceId];
  const variant = inst && doc.variants[inst.variantId];
  if (!variant) return [];
  const lane = variant.layers[trackId];
  const step = opts.step ?? 0.25;
  const round = opts.snap === false ? (v: number): number => Number(v.toFixed(3)) : (v: number): number => Number((Math.round(v / step) * step).toFixed(6));
  const snap = (v: number | null | undefined): number | null | undefined =>
    v === undefined ? undefined : v === null || v <= 0 ? null : round(v) || null;
  const fadeIn = snap(fades.fadeInBeats);
  const fadeOut = snap(fades.fadeOutBeats);
  const op: Op = { op: 'set_layer_fade', variantId: variant.id, trackId };
  let changed = false;
  if (fadeIn !== undefined && fadeIn !== (lane?.fadeInBeats ?? null)) {
    op.fadeInBeats = fadeIn;
    changed = true;
  }
  if (fadeOut !== undefined && fadeOut !== (lane?.fadeOutBeats ?? null)) {
    op.fadeOutBeats = fadeOut;
    changed = true;
  }
  return changed ? [op] : [];
}

/** A lane's gain in one instance's variant, ±24 dB in 0.1 dB steps (null / 0 clears). */
export function gainOps(doc: ArrangementDoc, instanceId: InstanceId, trackId: TrackId, gainDb: number | null): Op[] {
  const inst = doc.instances[instanceId];
  const variant = inst && doc.variants[inst.variantId];
  if (!variant) return [];
  const value =
    gainDb === null || !Number.isFinite(gainDb)
      ? null
      : Math.round(Math.max(-MAX_LAYER_GAIN_DB, Math.min(MAX_LAYER_GAIN_DB, gainDb)) * 10) / 10 || null;
  if (value === (variant.layers[trackId]?.gainDb ?? null)) return [];
  return [{ op: 'set_layer_gain', variantId: variant.id, trackId, gainDb: value }];
}

export function phaseOps(doc: ArrangementDoc, instanceId: InstanceId, trackId: TrackId, phase: LayerPhase | null): Op[] {
  const inst = doc.instances[instanceId];
  const variant = inst && doc.variants[inst.variantId];
  if (!variant || (variant.layers[trackId]?.phase ?? null) === phase) return [];
  return [{ op: 'set_layer_phase', variantId: variant.id, trackId, phase }];
}

/** Back to the defaults for a lane in one instance's variant. */
export function clearLayerOps(doc: ArrangementDoc, instanceId: InstanceId, trackId: TrackId): Op[] {
  const inst = doc.instances[instanceId];
  const variant = inst && doc.variants[inst.variantId];
  return variant?.layers[trackId] ? [{ op: 'clear_layer', variantId: variant.id, trackId }] : [];
}

/**
 * A track new to its scene plays in every variant with newLayers 'on' (J4).
 * This turns it off, in one batch, in each of its home scene's CARVED variants
 * (ones the user has already arranged: any other layer override) that don't
 * mention it yet. Fresh, untouched drops keep it.
 */
export function newLayerOffInCarvedOps(doc: ArrangementDoc, catalog: SceneCatalog, trackId: TrackId): Op[] {
  const track = trackOf(catalog, trackId);
  if (!track) return [];
  return Object.values(doc.variants)
    .filter(
      (v) =>
        v.sceneId === track.homeSceneId &&
        v.newLayers === 'on' &&
        v.layers[trackId]?.play === undefined &&
        Object.keys(v.layers).some((other) => other !== trackId)
    )
    .map((v): Op => ({ op: 'set_layer_play', variantId: v.id, trackId, play: 'off' }));
}

// ---------------------------------------------------------------------------
// Treatments (Phase 6): user-placed, never automatic (D15)
// ---------------------------------------------------------------------------

function variantOf(doc: ArrangementDoc, instanceId: InstanceId): Variant | undefined {
  const inst = doc.instances[instanceId];
  return inst && doc.variants[inst.variantId];
}

/** clear_treatment for every REPLACING treatment on the lane that `t` would overlap (t itself excluded). */
function clearOverlaps(variant: Variant, trackId: TrackId, t: Treatment): Op[] {
  if (TREATMENT_SPECS[t.type].mode !== 'replace') return [];
  const range = treatmentBars(t);
  return (variant.layers[trackId]?.treatments ?? [])
    .filter((other) => other.id !== t.id && TREATMENT_SPECS[other.type]?.mode === 'replace')
    .filter((other) => {
      const r = treatmentBars(other);
      return r.startBar <= range.endBar && range.startBar <= r.endBar;
    })
    .map((other): Op => ({ op: 'clear_treatment', variantId: variant.id, trackId, treatmentId: other.id }));
}

/**
 * Drop a treatment on a lane cell: the layer's own treatment on that bar of
 * the instance's variant (linked copies get it too). A replacing treatment
 * takes the place of any it would overlap — one batch, one undo.
 */
export function placeTreatmentOps(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  at: { instanceId: InstanceId; trackId: TrackId; bar: number },
  type: TreatmentType,
  ids: IdSource,
  params?: Record<string, number | string>
): Op[] {
  const variant = variantOf(doc, at.instanceId);
  if (!variant || !trackOf(catalog, at.trackId) || at.bar < 1 || at.bar > variant.lengthBars) return [];
  const treatment: Treatment = { id: ids.treatment(), type, bar: Math.trunc(at.bar) };
  if (params && Object.keys(params).length > 0) treatment.params = { ...params };
  return [...clearOverlaps(variant, at.trackId, treatment), { op: 'set_treatment', variantId: variant.id, trackId: at.trackId, treatment }];
}

/**
 * Drop a mix-assets stem (by its track) on an instance: its asset treatment
 * on that asset track's lane — a hit or shot on `bar` (default 1), a riser on
 * `bar` (default the LAST bar: it resolves into whatever follows).
 */
export function placeAssetOps(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  instanceId: InstanceId,
  assetTrackId: TrackId,
  ids: IdSource,
  bar?: number
): Op[] {
  const track = trackOf(catalog, assetTrackId);
  const variant = variantOf(doc, instanceId);
  if (!track?.assetKind || !variant) return [];
  const type = assetTreatmentType(track.assetKind);
  const at = bar ?? (type === 'asset_riser' ? variant.lengthBars : 1);
  return placeTreatmentOps(doc, catalog, { instanceId, trackId: assetTrackId, bar: at }, type, ids);
}

function treatmentOf(doc: ArrangementDoc, ref: TreatmentRef): { variant: Variant; treatment: Treatment } | null {
  const variant = variantOf(doc, ref.instanceId);
  const treatment = variant?.layers[ref.trackId]?.treatments?.find((t) => t.id === ref.treatmentId);
  return variant && treatment ? { variant, treatment } : null;
}

/**
 * Move a placed treatment to another bar of its layer — in the same variant
 * (set_treatment, same id) or another instance's (clear here, set there).
 * Whatever replacing treatment it lands on gives way.
 */
export function moveTreatmentOps(doc: ArrangementDoc, ref: TreatmentRef, to: { instanceId: InstanceId; bar: number }, ids: IdSource): Op[] {
  const found = treatmentOf(doc, ref);
  const target = variantOf(doc, to.instanceId);
  if (!found || !target || to.bar < 1 || to.bar > target.lengthBars) return [];
  const { variant, treatment } = found;
  if (target.id === variant.id) {
    if (treatment.bar === to.bar) return [];
    const moved: Treatment = { ...treatment, bar: to.bar };
    return [...clearOverlaps(variant, ref.trackId, moved), { op: 'set_treatment', variantId: variant.id, trackId: ref.trackId, treatment: moved }];
  }
  const taken = (target.layers[ref.trackId]?.treatments ?? []).some((t) => t.id === treatment.id);
  const moved: Treatment = { ...treatment, id: taken ? ids.treatment() : treatment.id, bar: to.bar };
  return [
    { op: 'clear_treatment', variantId: variant.id, trackId: ref.trackId, treatmentId: treatment.id },
    ...clearOverlaps(target, ref.trackId, moved),
    { op: 'set_treatment', variantId: target.id, trackId: ref.trackId, treatment: moved },
  ];
}

export function deleteTreatmentOps(doc: ArrangementDoc, ref: TreatmentRef): Op[] {
  const found = treatmentOf(doc, ref);
  return found ? [{ op: 'clear_treatment', variantId: found.variant.id, trackId: ref.trackId, treatmentId: ref.treatmentId }] : [];
}

/**
 * Edit a placed treatment's params (null removes one: back to its default).
 * Numbers are clamped to the type's range and whole where the type wants
 * whole numbers; an unchanged result emits nothing.
 */
export function treatmentParamsOps(doc: ArrangementDoc, ref: TreatmentRef, changes: Record<string, number | string | null>): Op[] {
  const found = treatmentOf(doc, ref);
  if (!found) return [];
  const { variant, treatment } = found;
  const specs = TREATMENT_SPECS[treatment.type].params;
  const params: Record<string, number | string> = { ...(treatment.params ?? {}) };
  for (const [key, raw] of Object.entries(changes)) {
    const spec = specs[key];
    if (!spec) continue;
    if (raw === null) {
      delete params[key];
      continue;
    }
    if (spec.kind === 'enum') {
      if (typeof raw === 'string' && spec.values.includes(raw)) params[key] = raw;
      continue;
    }
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(n)) continue;
    let v = Math.max(spec.min, Math.min(spec.max, spec.kind === 'int' ? Math.round(n) : n));
    if (spec.kind === 'number' && spec.minExclusive && v <= spec.min) v = spec.step ?? spec.max;
    params[key] = v;
  }
  const next: Treatment = { id: treatment.id, type: treatment.type, bar: treatment.bar };
  const keys = Object.keys(params).sort();
  if (keys.length > 0) next.params = Object.fromEntries(keys.map((k) => [k, params[k]]));
  if (JSON.stringify(next.params ?? {}) === JSON.stringify(treatment.params ?? {})) return [];
  return [
    ...clearOverlaps(variant, ref.trackId, next),
    { op: 'set_treatment', variantId: variant.id, trackId: ref.trackId, treatment: next },
  ];
}

// ---------------------------------------------------------------------------
// Fades on runs and sections (S-100)
// ---------------------------------------------------------------------------

/** A fade length: in beats (quarter notes), or in bars of each target's own meter. */
export type FadeAmount = { beats: number } | { bars: number };

/** A fade edit: its batch, its undo label, and anything worth saying. */
export interface FadeEdit {
  ops: Op[];
  label: string;
  notes: string[];
}

const fadeAmountText = (amount: FadeAmount): string =>
  'bars' in amount ? `${amount.bars} bar${amount.bars === 1 ? '' : 's'}` : formatFadeLength(amount.beats, Infinity);

/** The first / last piece of the run `run` belongs to (a run carrying on across instances fades at its true edges). */
export function runEdgePiece(model: TimelineModel, run: LaneRun, edge: 'in' | 'out'): LaneRun {
  const list = model.runs.get(run.trackId) ?? [];
  let i = list.findIndex((r) => r.instanceIndex === run.instanceIndex && r.startBeat === run.startBeat);
  if (i < 0) return run;
  if (edge === 'in') while (i > 0 && list[i].continuesIn) i--;
  else while (i < list.length - 1 && list[i].continuesOut) i++;
  return list[i];
}

/** The clips of a run (S-381), in time order. */
export function runClips(model: TimelineModel, run: LaneRun): LaneRun[] {
  return (model.clips.get(run.trackId) ?? []).filter(
    (c) => c.instanceIndex === run.instanceIndex && c.startBeat >= run.startBeat - 1e-9 && c.endBeat <= run.endBeat + 1e-9
  );
}

/** Where a clip is for the contract's clip edits: the song bar and beat it starts on. */
export function clipAt(model: TimelineModel, clip: LaneRun): { trackId: TrackId; bar: number; beat: number } | null {
  const at = beatAt(model, clip.startBeat + 1e-6);
  return at ? { trackId: clip.trackId, bar: at.bar, beat: at.beat } : null;
}

/**
 * Set or remove fades on clips' edges as ONE batch (S-381: each clip its
 * own — no other clip, and no linked copy beyond its variant, changes).
 * Without `within`, each run fades at its TRUE edges (a run carrying on
 * across instances: the clip it starts with in the first, ends with in the
 * last). With `within` (the menu's selection), every clip of these runs whose
 * edge falls inside it — but never a section edge the layer plays on across
 * (it says so: a clip's own handle cuts there on purpose). Each fade is
 * clamped to its clip. `null` removes; absent leaves that edge alone.
 */
export function runFadeOps(
  model: TimelineModel,
  runs: readonly LaneRun[],
  change: { in?: FadeAmount | null; out?: FadeAmount | null },
  /** The selection the menu acts on (S-120): the clip edges inside it fade. */
  opts: { within?: RegionSelection | null } = {}
): FadeEdit {
  type Target = { at: { trackId: TrackId; bar: number; beat: number }; in?: number | null; out?: number | null };
  const targets = new Map<string, Target>();
  let clamped = 0;
  const carried = { in: 0, out: 0 };
  const asked = { in: false, out: false };
  for (const run of runs) {
    for (const edge of ['in', 'out'] as const) {
      const amount = change[edge];
      if (amount === undefined) continue;
      let picked: LaneRun[];
      if (opts.within) {
        const clips = runClips(model, run);
        const inst = model.instances[run.instanceIndex];
        let across = 0;
        picked = clips.filter((c, k) => {
          const bar = inst.startBar + (edge === 'in' ? c.enterBar : c.endBar) - 1;
          if (!opts.within!.spans.some((sp) => sp.trackId === c.trackId && bar >= sp.fromBar && bar <= sp.toBar)) return false;
          const plays = edge === 'in' ? k === 0 && run.continuesIn : k === clips.length - 1 && run.continuesOut;
          if (plays) across++;
          return !plays;
        });
        // None of its clips has that edge inside the selection: the layer plays on into / past it (and it says so).
        if (picked.length === 0) carried[edge] += across > 0 ? across : 1;
      } else {
        const clips = runClips(model, runEdgePiece(model, run, edge));
        picked = clips.length === 0 ? [] : [edge === 'in' ? clips[0] : clips[clips.length - 1]];
      }
      for (const clip of picked) {
        const inst = model.instances[clip.instanceIndex];
        const at = clipAt(model, clip);
        if (!at) continue;
        const key = `${clip.trackId}|${clip.startBeat}`;
        const t = targets.get(key) ?? { at };
        if (amount === null) t[edge] = null;
        else {
          const want = 'bars' in amount ? amount.bars * inst.qpb : amount.beats;
          const fit = Math.min(want, clip.endBeat - clip.startBeat);
          if (fit < want - 1e-9) clamped++;
          t[edge] = Number(Math.max(0, fit).toFixed(3));
        }
        asked[edge] = true;
        targets.set(key, t);
      }
    }
  }
  const edit = clipEditOps(
    model.doc,
    model.catalog,
    [...targets.values()].map((t) => ({
      ...t.at,
      ...(t.in !== undefined ? { fadeIn: { beats: t.in } } : {}),
      ...(t.out !== undefined ? { fadeOut: { beats: t.out } } : {}),
    }))
  );
  const ops = edit.ops;

  // Say what was done.
  const did = { in: change.in !== undefined && asked.in, out: change.out !== undefined && asked.out };
  const verb =
    did.in && did.out && change.in === null && change.out === null
      ? 'Remove fades'
      : did.in && change.in === null
        ? 'Remove fade in'
        : did.out && change.out === null
          ? 'Remove fade out'
          : change.in
            ? 'Fade in'
            : 'Fade out';
  // Name the lanes the batch changes (else the ones asked about).
  const changed = [...new Set(ops.flatMap((op) => ('trackId' in op ? [op.trackId as TrackId] : [])))];
  const names = changed.length > 0 ? changed : [...new Set(runs.map((r) => r.trackId))];
  const who = names.length === 1 ? (model.trackById.get(names[0])?.name ?? names[0]) : `${names.length} layers`;
  const amount = change.in ?? change.out;
  const notes: string[] = [];
  if (clamped > 0) notes.push(`shortened to fit ${clamped === 1 ? 'the clip' : `${clamped} clips`}`);
  if (carried.in > 0) notes.push('no fade in there: the layer plays on into the selection — a fade in sits where it starts');
  if (carried.out > 0) notes.push('no fade out there: the layer plays on past the selection — a fade out sits where it stops');
  const linked = edit.notes.find((n) => n.startsWith('also changes')) ?? null;
  if (linked) notes.push(linked);
  if (ops.length === 0 && runs.length > 0 && carried.in + carried.out === 0) notes.push(targets.size > 0 ? 'already faded like that' : 'no clip edge there to fade');
  return { ops, label: `${verb} ${who}${amount ? `: ${fadeAmountText(amount)}` : ''}${linked ? ` — ${linked}` : ''}`, notes };
}

/**
 * Set clips' gain as ONE batch (S-381): each clip in `within` (or each of
 * the runs' clips) plays at `gainDb` (null = 0 dB) — only those clips.
 */
export function runGainOps(model: TimelineModel, runs: readonly LaneRun[], gainDb: number | null, opts: { within?: RegionSelection | null } = {}): FadeEdit {
  const targets: Array<{ trackId: TrackId; bar: number; beat: number; gainDb: number | null }> = [];
  for (const run of runs) {
    const inst = model.instances[run.instanceIndex];
    for (const clip of runClips(model, run)) {
      if (opts.within) {
        const first = inst.startBar + clip.enterBar - 1;
        const last = inst.startBar + clip.endBar - 1;
        if (!opts.within.spans.some((sp) => sp.trackId === clip.trackId && first <= sp.toBar && last >= sp.fromBar)) continue;
      }
      const at = clipAt(model, clip);
      if (at) targets.push({ ...at, gainDb });
    }
  }
  const edit = clipEditOps(model.doc, model.catalog, targets);
  const names = [...new Set(targets.map((t) => t.trackId))];
  const who = names.length === 1 ? (model.trackById.get(names[0])?.name ?? names[0]) : `${names.length} layers`;
  const linked = edit.notes.find((n) => n.startsWith('also changes')) ?? null;
  const level = gainDb ? `${gainDb > 0 ? '+' : ''}${gainDb} dB` : '0 dB';
  const notes = linked ? [linked] : [];
  if (edit.ops.length === 0 && targets.length > 0) notes.push('already at that level');
  return { ops: edit.ops, label: `Gain ${who}: ${level}${linked ? ` — ${linked}` : ''}`, notes };
}

/**
 * Fade a whole section in or out (plan §1.3's shortcut): a fade on every
 * layer that STARTS at its first bar (in) or ENDS at its last (out), as one
 * batch. A layer carrying on across that boundary has no edge there to fade.
 */
export function sectionFadeOps(model: TimelineModel, instanceId: InstanceId, edge: 'in' | 'out', amount: FadeAmount): FadeEdit {
  const inst = model.byId.get(instanceId);
  if (!inst) return { ops: [], label: '', notes: [] };
  const targets: LaneRun[] = [];
  let carried = 0;
  for (const list of model.runs.values()) {
    for (const run of list) {
      if (run.instanceIndex !== inst.index) continue;
      const atEdge = edge === 'in' ? run.enterBar === 1 : run.endBar === inst.lengthBars;
      if (!atEdge) continue;
      if (edge === 'in' ? run.continuesIn : run.continuesOut) carried++;
      else targets.push(run);
    }
  }
  const edit = runFadeOps(model, targets, { [edge]: amount });
  const notes = edit.notes.filter((n) => n !== 'already faded like that');
  if (carried > 0) {
    notes.push(
      `${carried} layer${carried === 1 ? '' : 's'} carr${carried === 1 ? 'ies' : 'y'} on ${edge === 'in' ? 'from the previous' : 'into the next'} section: no fade there`
    );
  }
  if (edit.ops.length === 0 && targets.length > 0) notes.push('already faded like that');
  if (targets.length === 0 && carried === 0) notes.push(`nothing plays at its ${edge === 'in' ? 'first' : 'last'} bar`);
  const linked = notes.find((n) => n.startsWith('also changes'));
  return {
    ops: edit.ops,
    label: `Fade ${edge} section ${inst.label}: ${fadeAmountText(amount)}${linked ? ` — ${linked}` : ''}`,
    notes,
  };
}

