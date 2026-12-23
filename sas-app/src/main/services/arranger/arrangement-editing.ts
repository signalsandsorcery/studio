/**
 * High-level arrangement edits as contract op batches (S-061): the intent an
 * agent (or a UI gesture outside the shared editor) names — "insert scene b
 * at position 2", "resize the 3rd instance to 8 bars", "bass enters at bar 5
 * of the chorus" — turned into the exact `Op[]` the workspace applies. Pure:
 * no I/O, no ids of its own (the caller passes `newId`), never mutates `doc`.
 *
 * Also the doc SUMMARY agents read (arrangement_get): instances in timeline
 * order with their labels, bars and linked copies, the variants, and every
 * layer's effective play state and placed treatments.
 *
 * Placed treatments (S-094): `placeTreatment` / `removeTreatment` validate
 * with the contract's own rules (TREATMENT_SPECS types and param ranges,
 * replacing treatments never overlapping, asset types only on asset layers)
 * so an agent gets the reason up front instead of a dropped op.
 */
import {
  asInstanceId,
  asSceneId,
  asTrackId,
  asVariantId,
  altGroupUnits,
  barsOn,
  beatQn,
  chosenUnit,
  defaultInstanceLabel,
  effectiveLayerPlay,
  instanceOrdinals,
  isTreatmentType,
  keyForIndex,
  MISSING_SCENE_METER,
  moveSceneOps,
  moveTrackOps,
  normTreatmentParams,
  orderedInstances,
  overlappingTreatments,
  qnPerBar,
  resolveLayerPlay,
  sceneCounts,
  TREATMENT_SPECS,
  treatmentBars,
  variantUsage,
  FADE_CURVES,
  MAX_GAIN_POINTS,
  type ArrangementDoc,
  type CatalogTrack,
  type ClipSettings,
  type FadeCurve,
  type GainPoint,
  type Instance,
  type LayerPhase,
  type LayerPlay,
  type Op,
  type SceneCatalog,
  type SubBarLane,
  type SubBarPhaseSegment,
  type SubBarPoint,
  type Treatment,
  type TreatmentType,
  type Variant,
} from '@signalsandsorcery/arranger-contract';

/** An instance named by id, or by its 0-based position on the timeline. */
export interface InstanceRef {
  instanceId?: string;
  index?: number;
}

export type EditErrorCode = 'unknown_instance' | 'unknown_scene' | 'unknown_track' | 'unknown_variant' | 'invalid';

export interface EditError {
  ok: false;
  code: EditErrorCode;
  message: string;
  /** Valid choices, when the error is "which one?" (ids with names). */
  options?: Array<{ id: string; name: string }>;
}

export interface EditPlan {
  ok: true;
  ops: Op[];
  /** The undo label a UI shows ("Insert Chorus"). */
  label: string;
  /** Ids the batch creates, so the caller can report them. */
  created?: { instanceId?: string; variantId?: string };
  /** Other instances the edit also changes (linked copies share a variant). */
  alsoAffects?: string[];
}

export type EditOutcome = EditPlan | EditError;

const MAX_BARS = 1024;

function fail(code: EditErrorCode, message: string, options?: Array<{ id: string; name: string }>): EditError {
  return { ok: false, code, message, ...(options ? { options } : {}) };
}

function sceneName(catalog: SceneCatalog, sceneId: string): string {
  return catalog.scenes.find((s) => String(s.id) === sceneId)?.name ?? sceneId;
}

/**
 * What the editor calls each instance (S-108, the contract's rule): its own
 * label, else the bare scene name when the scene appears once, "Chorus (1)" /
 * "Chorus (2)" when it repeats.
 */
export function instanceLabels(doc: ArrangementDoc, catalog: SceneCatalog): Map<string, string> {
  const ordinals = new Map<string, number>();
  const counts = sceneCounts(doc);
  const out = new Map<string, string>();
  for (const inst of orderedInstances(doc)) {
    const sceneId = String(doc.variants[inst.variantId]?.sceneId ?? '');
    const n = (ordinals.get(sceneId) ?? 0) + 1;
    ordinals.set(sceneId, n);
    out.set(String(inst.id), inst.label ?? defaultInstanceLabel(sceneName(catalog, sceneId), n, counts.get(sceneId) ?? 1));
  }
  return out;
}

function instanceOptions(doc: ArrangementDoc, catalog: SceneCatalog): Array<{ id: string; name: string }> {
  const labels = instanceLabels(doc, catalog);
  return orderedInstances(doc).map((i, n) => ({ id: String(i.id), name: `#${n} ${labels.get(String(i.id)) ?? ''}` }));
}

export function resolveInstance(doc: ArrangementDoc, catalog: SceneCatalog, ref: InstanceRef): Instance | EditError {
  const ordered = orderedInstances(doc);
  if (ref.instanceId) {
    const found = doc.instances[ref.instanceId as keyof typeof doc.instances];
    return found ?? fail('unknown_instance', `No instance ${ref.instanceId} in this arrangement.`, instanceOptions(doc, catalog));
  }
  if (typeof ref.index === 'number' && Number.isInteger(ref.index) && ref.index >= 0 && ref.index < ordered.length) {
    return ordered[ref.index];
  }
  return fail(
    'unknown_instance',
    ordered.length === 0
      ? 'The arrangement has no instances yet.'
      : `Name an instance by instanceId or index (0..${ordered.length - 1}).`,
    instanceOptions(doc, catalog)
  );
}

function isError<T>(v: T | EditError): v is EditError {
  return typeof v === 'object' && v !== null && (v as EditError).ok === false;
}

function clampIndex(index: number | undefined, length: number): number {
  if (typeof index !== 'number' || !Number.isFinite(index)) return length;
  return Math.max(0, Math.min(length, Math.trunc(index)));
}

function validBars(bars: unknown): bars is number {
  return typeof bars === 'number' && Number.isInteger(bars) && bars >= 1 && bars <= MAX_BARS;
}

export function insertInstance(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  opts: { sceneId?: string; variantId?: string; index?: number; lengthBars?: number; label?: string },
  newId: () => string
): EditOutcome {
  const count = orderedInstances(doc).length;
  const index = clampIndex(opts.index, count);
  const { orderKey, respace } = keyForIndex(doc, index);
  const instanceId = newId();
  if (opts.variantId) {
    const variant = doc.variants[opts.variantId as keyof typeof doc.variants];
    if (!variant) {
      return fail('unknown_variant', `No variant ${opts.variantId}.`, Object.values(doc.variants).map((v) => ({ id: String(v.id), name: v.name ?? sceneName(catalog, String(v.sceneId)) })));
    }
    return {
      ok: true,
      ops: [...respace, { op: 'insert_instance', instanceId: asInstanceId(instanceId), orderKey, variantId: variant.id, ...(opts.label ? { label: opts.label } : {}) }],
      label: `Insert ${variant.name ?? sceneName(catalog, String(variant.sceneId))}`,
      created: { instanceId },
    };
  }
  const scene = catalog.scenes.find((s) => String(s.id) === opts.sceneId);
  if (!scene) {
    return fail('unknown_scene', `No scene ${opts.sceneId ?? '(none given)'} in this project.`, catalog.scenes.map((s) => ({ id: String(s.id), name: s.name })));
  }
  if (opts.lengthBars !== undefined && !validBars(opts.lengthBars)) {
    return fail('invalid', `lengthBars must be a whole number of bars in 1..${MAX_BARS}.`);
  }
  const variantId = newId();
  return {
    ok: true,
    ops: [
      ...respace,
      {
        op: 'insert_instance',
        instanceId: asInstanceId(instanceId),
        orderKey,
        newVariant: { variantId: asVariantId(variantId), sceneId: scene.id, ...(opts.lengthBars ? { lengthBars: opts.lengthBars } : {}) },
        ...(opts.label ? { label: opts.label } : {}),
      },
    ],
    label: `Insert ${scene.name}`,
    created: { instanceId, variantId },
  };
}

export function moveInstance(doc: ArrangementDoc, catalog: SceneCatalog, ref: InstanceRef, toIndex: number): EditOutcome {
  const inst = resolveInstance(doc, catalog, ref);
  if (isError(inst)) return inst;
  const count = orderedInstances(doc).length;
  if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= count) {
    return fail('invalid', `toIndex must be 0..${count - 1}.`);
  }
  const { orderKey, respace } = keyForIndex(doc, toIndex, { exclude: inst.id });
  return {
    ok: true,
    ops: [...respace, { op: 'move_instance', instanceId: inst.id, orderKey }],
    label: `Move ${instanceLabels(doc, catalog).get(String(inst.id))}`,
  };
}

export function duplicateInstance(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  ref: InstanceRef,
  opts: { linked: boolean; toIndex?: number },
  newId: () => string
): EditOutcome {
  const inst = resolveInstance(doc, catalog, ref);
  if (isError(inst)) return inst;
  const ordered = orderedInstances(doc);
  const at = ordered.findIndex((i) => i.id === inst.id);
  const index = clampIndex(opts.toIndex ?? at + 1, ordered.length);
  const { orderKey, respace } = keyForIndex(doc, index);
  const instanceId = newId();
  const variantId = opts.linked ? undefined : newId();
  return {
    ok: true,
    ops: [
      ...respace,
      {
        op: 'duplicate_instance',
        sourceInstanceId: inst.id,
        newInstanceId: asInstanceId(instanceId),
        orderKey,
        linked: opts.linked,
        ...(variantId ? { newVariantId: asVariantId(variantId) } : {}),
      },
    ],
    label: `${opts.linked ? 'Linked copy of' : 'Duplicate'} ${instanceLabels(doc, catalog).get(String(inst.id))}`,
    created: { instanceId, ...(variantId ? { variantId } : {}) },
  };
}

export function deleteInstance(doc: ArrangementDoc, catalog: SceneCatalog, ref: InstanceRef): EditOutcome {
  const inst = resolveInstance(doc, catalog, ref);
  if (isError(inst)) return inst;
  return {
    ok: true,
    ops: [{ op: 'delete_instance', instanceId: inst.id }],
    label: `Delete ${instanceLabels(doc, catalog).get(String(inst.id))}`,
  };
}

/**
 * What a section is called, whether it still shares its layers with its linked copies, and whether they are kept in the
 * library under a name: the editor's Rename, Make unique and Save to library, one Undo step for a call.
 */
export function setInstance(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  ref: InstanceRef,
  opts: { label?: string | null; unlink?: boolean; saveAs?: string },
  newId: () => string
): EditOutcome {
  const inst = resolveInstance(doc, catalog, ref);
  if (isError(inst)) return inst;
  const name = instanceLabels(doc, catalog).get(String(inst.id));
  const ops: Op[] = [];
  const said: string[] = [];
  let variantId = inst.variantId;
  if (opts.label !== undefined) {
    const label = opts.label?.trim() || null;
    ops.push({ op: 'set_instance_label', instanceId: inst.id, label });
    said.push(label ? `Rename ${name} to ${label}` : `Give ${name} its scene's name`);
  }
  if (opts.unlink) {
    if ((variantUsage(doc).get(inst.variantId) ?? []).length < 2) return fail('invalid', `${name} has no linked copy: it is on its own already.`);
    variantId = asVariantId(newId());
    ops.push({ op: 'make_unique', instanceId: inst.id, newVariantId: variantId });
    said.push(`Make ${name} unique`);
  }
  if (opts.saveAs !== undefined) {
    const kept = opts.saveAs.trim();
    if (!kept) return fail('invalid', 'saveAs needs a name.');
    ops.push({ op: 'save_variant_to_library', variantId, name: kept });
    said.push(`Keep ${name} in the library as ${kept}`);
  }
  if (ops.length === 0) return fail('invalid', 'Nothing to change: give label, unlink or saveAs.');
  return { ok: true, ops, label: said.join('; '), ...(opts.unlink ? { created: { variantId: String(variantId) } } : {}) };
}

/** Where a row, or a scene's whole group of rows, stands in the Arranger: 0 is the top. The sound does not change. */
export function moveRow(doc: ArrangementDoc, catalog: SceneCatalog, what: { trackId: string } | { sceneId: string }, toIndex: number): EditOutcome {
  if (!Number.isInteger(toIndex) || toIndex < 0) return fail('invalid', 'toIndex must be a whole number, 0 for the top.');
  const ops = 'trackId' in what ? moveTrackOps(doc, catalog, asTrackId(what.trackId), toIndex) : moveSceneOps(doc, catalog, asSceneId(what.sceneId), toIndex);
  const name = 'trackId' in what ? catalog.tracks.find((t) => String(t.id) === what.trackId)?.name ?? what.trackId : sceneName(catalog, what.sceneId);
  if (ops.length === 0) return fail('invalid', `${name} stands there already.`);
  return { ok: true, ops, label: `Move ${name}` };
}

/**
 * Resize = the instance's VARIANT length. Linked copies share it: with
 * `unlink`, the instance first gets its own copy (make_unique); without it,
 * the linked copies resize too (reported in `alsoAffects`).
 */
export function resizeInstance(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  ref: InstanceRef,
  opts: { lengthBars: number; unlink?: boolean },
  newId: () => string
): EditOutcome {
  const inst = resolveInstance(doc, catalog, ref);
  if (isError(inst)) return inst;
  if (!validBars(opts.lengthBars)) return fail('invalid', `lengthBars must be a whole number of bars in 1..${MAX_BARS}.`);
  const sharing = (variantUsage(doc).get(inst.variantId) ?? []).map(String).filter((id) => id !== String(inst.id));
  const label = `Resize ${instanceLabels(doc, catalog).get(String(inst.id))} to ${opts.lengthBars} bars`;
  if (sharing.length > 0 && opts.unlink) {
    const variantId = newId();
    return {
      ok: true,
      ops: [
        { op: 'make_unique', instanceId: inst.id, newVariantId: asVariantId(variantId) },
        { op: 'set_variant_length', variantId: asVariantId(variantId), lengthBars: opts.lengthBars },
      ],
      label,
      created: { variantId },
    };
  }
  return {
    ok: true,
    ops: [{ op: 'set_variant_length', variantId: inst.variantId, lengthBars: opts.lengthBars }],
    label,
    ...(sharing.length > 0 ? { alsoAffects: sharing } : {}),
  };
}

export type PlayIntent = 'on' | 'off' | 'default' | { mask: string };

/**
 * One layer in one variant: play (on / off / default / a bar mask, or on only
 * for bars fromBar..toBar), fades in quarter notes and their shapes (contract
 * 0.6.0), gain in dB, a gain envelope (dB points in variant-local quarter
 * notes, contract 0.6.0). Linked copies of the instance change too (they
 * share the variant).
 */
export function setLayer(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  target: { instance?: InstanceRef; variantId?: string },
  opts: {
    trackId: string;
    play?: PlayIntent;
    fromBar?: number;
    toBar?: number;
    fadeInBeats?: number | null;
    fadeOutBeats?: number | null;
    /** S-104: the fades' shapes; null = the default (equal power). */
    fadeInCurve?: FadeCurve | null;
    fadeOutCurve?: FadeCurve | null;
    gainDb?: number | null;
    /** S-104: the whole gain envelope; null / [] clears it. */
    gainEnvelope?: GainPoint[] | null;
    /** Where the loop starts from: with the section, or where the layer comes in; null = the default. */
    phase?: LayerPhase | null;
    /** Everything set on this layer here goes first. */
    reset?: boolean;
  }
): EditOutcome {
  let variant: Variant | undefined;
  let sharing: string[] = [];
  if (target.variantId) {
    variant = doc.variants[target.variantId as keyof typeof doc.variants];
    if (!variant) return fail('unknown_variant', `No variant ${target.variantId}.`);
  } else {
    const inst = resolveInstance(doc, catalog, target.instance ?? {});
    if (isError(inst)) return inst;
    variant = doc.variants[inst.variantId];
    sharing = (variantUsage(doc).get(inst.variantId) ?? []).map(String).filter((id) => id !== String(inst.id));
  }
  if (!variant) return fail('unknown_variant', 'The instance has no variant.');
  const track = catalog.tracks.find((t) => String(t.id) === opts.trackId);
  if (!track) {
    return fail(
      'unknown_track',
      `No layer ${opts.trackId} in this project.`,
      catalog.tracks.map((t) => ({ id: String(t.id), name: `${t.name ?? t.id} (${sceneName(catalog, String(t.homeSceneId))})` }))
    );
  }

  const ops: Op[] = [];
  if (opts.reset) ops.push({ op: 'clear_layer', variantId: variant.id, trackId: track.id });
  if (opts.phase !== undefined) ops.push({ op: 'set_layer_phase', variantId: variant.id, trackId: track.id, phase: opts.phase });
  const hasRange = opts.fromBar !== undefined || opts.toBar !== undefined;
  if (hasRange) {
    const from = opts.fromBar ?? 1;
    const to = opts.toBar ?? variant.lengthBars;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to > variant.lengthBars || from > to) {
      return fail('invalid', `fromBar/toBar must satisfy 1 ≤ fromBar ≤ toBar ≤ ${variant.lengthBars} (the variant's length).`);
    }
    let mask = '';
    for (let bar = 1; bar <= variant.lengthBars; bar++) mask += bar >= from && bar <= to ? '1' : '0';
    const play: LayerPlay = /^1+$/.test(mask) ? 'on' : { mask };
    ops.push({ op: 'set_layer_play', variantId: variant.id, trackId: track.id, play });
  } else if (opts.play !== undefined) {
    if (typeof opts.play === 'object') {
      if (!/^[01]+$/.test(opts.play.mask) || opts.play.mask.length !== variant.lengthBars) {
        return fail('invalid', `mask must be ${variant.lengthBars} characters of 0/1 (one per bar).`);
      }
      const m = opts.play.mask;
      ops.push({ op: 'set_layer_play', variantId: variant.id, trackId: track.id, play: /^1+$/.test(m) ? 'on' : /^0+$/.test(m) ? 'off' : { mask: m } });
    } else {
      ops.push({ op: 'set_layer_play', variantId: variant.id, trackId: track.id, play: opts.play === 'default' ? null : opts.play });
    }
  }
  for (const [field, curve] of [['fadeInCurve', opts.fadeInCurve], ['fadeOutCurve', opts.fadeOutCurve]] as const) {
    if (curve !== undefined && curve !== null && !FADE_CURVES.includes(curve)) {
      return fail('invalid', `${field} must be one of ${FADE_CURVES.join(', ')} (or null for the default, equalPower).`);
    }
  }
  if (opts.gainEnvelope !== undefined && opts.gainEnvelope !== null) {
    const env = opts.gainEnvelope;
    if (env.length > MAX_GAIN_POINTS) return fail('invalid', `A gain envelope has at most ${MAX_GAIN_POINTS} points.`);
    const bad = env.find((p) => !Number.isFinite(p.beat) || p.beat < 0 || !Number.isFinite(p.db));
    if (bad) return fail('invalid', 'Each gain envelope point is { beat ≥ 0 (quarter notes from the section start), db (±24, clamped) }.');
    if (new Set(env.map((p) => p.beat)).size !== env.length) return fail('invalid', 'Two gain envelope points share a beat.');
  }
  const fadeFields = {
    ...(opts.fadeInBeats !== undefined ? { fadeInBeats: opts.fadeInBeats } : {}),
    ...(opts.fadeOutBeats !== undefined ? { fadeOutBeats: opts.fadeOutBeats } : {}),
    ...(opts.fadeInCurve !== undefined ? { fadeInCurve: opts.fadeInCurve } : {}),
    ...(opts.fadeOutCurve !== undefined ? { fadeOutCurve: opts.fadeOutCurve } : {}),
  };
  if (Object.keys(fadeFields).length > 0) ops.push({ op: 'set_layer_fade', variantId: variant.id, trackId: track.id, ...fadeFields });
  if (opts.gainDb !== undefined) ops.push({ op: 'set_layer_gain', variantId: variant.id, trackId: track.id, gainDb: opts.gainDb });
  if (opts.gainEnvelope !== undefined) {
    const points = opts.gainEnvelope && opts.gainEnvelope.length > 0 ? opts.gainEnvelope : null;
    ops.push({ op: 'set_layer_gain_envelope', variantId: variant.id, trackId: track.id, points });
  }
  if (ops.length === 0) {
    return fail('invalid', 'Nothing to change: give play, fromBar/toBar, fadeInBeats, fadeOutBeats, fadeInCurve, fadeOutCurve, gainDb, gainEnvelope, phase or reset.');
  }
  return {
    ok: true,
    ops,
    label: `Edit ${track.name ?? track.id}`,
    ...(sharing.length > 0 ? { alsoAffects: sharing } : {}),
  };
}

// ---------------------------------------------------------------------------
// Section fades (S-101) — the editor's "Fade in / out section"
// ---------------------------------------------------------------------------

/** How long a fade is: whole bars (of the instance's meter) or quarter notes; 0 removes. */
export type FadeLength = { bars: number } | { beats: number };

export interface SectionFadePlan extends EditPlan {
  /** Plain-language notes: layers carried across the boundary, shortened fades, linked copies. */
  notes: string[];
  /** The layers faded (track ids). */
  faded: string[];
}

/**
 * Fade a whole section in or out, as the editor's instance menu does
 * (arranger-ui `sectionFadeOps`): a fade on every layer that STARTS at the
 * section's first bar (in) or ENDS at its last (out), as one batch. A layer
 * carrying on across that boundary (it plays on both sides) has no edge
 * there, so it is left alone and named in the notes. Each fade is clamped to
 * its run and set on the lane of the section's variant, so linked copies
 * take it too. Returns no ops (with a note saying why) when nothing changes.
 */
export function sectionFade(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  ref: InstanceRef,
  edge: 'in' | 'out',
  length: FadeLength
): SectionFadePlan | EditError {
  const inst = resolveInstance(doc, catalog, ref);
  if (isError(inst)) return inst;
  const amount = 'bars' in length ? length.bars : length.beats;
  if (!Number.isFinite(amount) || amount < 0) return fail('invalid', 'The fade length must be ≥ 0 (0 removes the fade).');
  const ordered = orderedInstances(doc);
  const ordinals = instanceOrdinals(doc);
  const k = ordered.findIndex((i) => i.id === inst.id);
  const scenes = new Map(catalog.scenes.map((s) => [String(s.id), s]));
  /**
   * Which bars a track plays in the instance at `index` (the contract's effective play state: a resting
   * alternatives take is silent there, S-319 — as the editor's sectionFadeOps reads it).
   */
  const barsAt = (index: number, track: CatalogTrack): boolean[] => {
    const at = ordered[index];
    const variant = doc.variants[at.variantId];
    if (!variant) return [];
    if (!scenes.has(String(variant.sceneId))) return new Array<boolean>(variant.lengthBars).fill(false);
    return barsOn(effectiveLayerPlay(variant, track, at, ordinals.get(at.id) ?? 1, catalog), variant.lengthBars);
  };
  const variant = doc.variants[inst.variantId];
  if (!variant) return fail('unknown_variant', 'The instance has no variant.');
  const qpb = qnPerBar(scenes.get(String(variant.sceneId))?.meter ?? MISSING_SCENE_METER);
  const want = 'bars' in length ? length.bars * qpb : length.beats;

  const ops: Op[] = [];
  const faded: string[] = [];
  let targets = 0;
  let carried = 0;
  let clamped = 0;
  for (const track of catalog.tracks) {
    if (!scenes.has(String(track.homeSceneId))) continue;
    const bars = barsAt(k, track);
    if (bars.length === 0) continue;
    const last = bars.length - 1;
    const atEdge = edge === 'in' ? bars[0] : bars[last];
    if (!atEdge) continue;
    const across =
      edge === 'in' ? k > 0 && barsAt(k - 1, track).slice(-1)[0] === true : k + 1 < ordered.length && barsAt(k + 1, track)[0] === true;
    if (across) {
      carried++;
      continue;
    }
    targets++;
    // The run at that edge: its consecutive playing bars.
    let runBars = 0;
    if (edge === 'in') while (runBars < bars.length && bars[runBars]) runBars++;
    else while (runBars < bars.length && bars[last - runBars]) runBars++;
    const fit = Math.min(want, runBars * qpb);
    if (fit < want - 1e-9) clamped++;
    const beats = Number(Math.max(0, fit).toFixed(3));
    const next = beats > 0 ? beats : null;
    const lane = variant.layers[track.id];
    const current = (edge === 'in' ? lane?.fadeInBeats : lane?.fadeOutBeats) ?? null;
    if (next === current) continue;
    ops.push({ op: 'set_layer_fade', variantId: variant.id, trackId: track.id, ...(edge === 'in' ? { fadeInBeats: next } : { fadeOutBeats: next }) });
    faded.push(String(track.id));
  }

  const sharing = (variantUsage(doc).get(inst.variantId) ?? []).map(String).filter((id) => id !== String(inst.id));
  const notes: string[] = [];
  if (clamped > 0) notes.push(`shortened to fit ${clamped === 1 ? 'the run' : `${clamped} runs`}`);
  if (ops.length > 0 && sharing.length > 0) notes.push(`also changes ${sharing.length} linked cop${sharing.length === 1 ? 'y' : 'ies'}`);
  if (carried > 0) {
    notes.push(
      `${carried} layer${carried === 1 ? '' : 's'} carr${carried === 1 ? 'ies' : 'y'} on ${edge === 'in' ? 'from the previous' : 'into the next'} section: no fade there`
    );
  }
  if (ops.length === 0 && targets > 0) notes.push(amount > 0 ? 'already faded like that' : 'no fade to remove');
  if (targets === 0 && carried === 0) notes.push(`nothing plays at its ${edge === 'in' ? 'first' : 'last'} bar`);
  const label = instanceLabels(doc, catalog).get(String(inst.id)) ?? String(inst.id);
  const unit = 'bars' in length ? `${length.bars} bar${length.bars === 1 ? '' : 's'}` : `${length.beats} beat${length.beats === 1 ? '' : 's'}`;
  return {
    ok: true,
    ops,
    label: amount > 0 ? `Fade ${edge} section ${label}: ${unit}` : `Remove fade ${edge} section ${label}`,
    notes,
    faded,
    ...(ops.length > 0 && sharing.length > 0 ? { alsoAffects: sharing } : {}),
  };
}

// ---------------------------------------------------------------------------
// Placed treatments (S-094)
// ---------------------------------------------------------------------------

/** A variant (by id, or through an instance) with the other instances sharing it. */
function targetVariant(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  target: { instance?: InstanceRef; variantId?: string }
): { variant: Variant; sharing: string[]; instanceLabel: string | null } | EditError {
  if (target.variantId) {
    const variant = doc.variants[target.variantId as keyof typeof doc.variants];
    return variant ? { variant, sharing: [], instanceLabel: null } : fail('unknown_variant', `No variant ${target.variantId}.`);
  }
  const inst = resolveInstance(doc, catalog, target.instance ?? {});
  if (isError(inst)) return inst;
  const variant = doc.variants[inst.variantId];
  if (!variant) return fail('unknown_variant', 'The instance has no variant.');
  const sharing = (variantUsage(doc).get(inst.variantId) ?? []).map(String).filter((id) => id !== String(inst.id));
  return { variant, sharing, instanceLabel: instanceLabels(doc, catalog).get(String(inst.id)) ?? null };
}

function trackOf(catalog: SceneCatalog, trackId: string): CatalogTrack | EditError {
  const track = catalog.tracks.find((t) => String(t.id) === trackId);
  return (
    track ??
    fail(
      'unknown_track',
      `No layer ${trackId} in this project.`,
      catalog.tracks.map((t) => ({ id: String(t.id), name: `${t.name ?? t.id} (${sceneName(catalog, String(t.homeSceneId))})` }))
    )
  );
}

/** "Reverse bar 3" / "High-pass sweep bars 5–8". */
export function describeTreatment(t: Pick<Treatment, 'type' | 'bar' | 'params'>): string {
  const label = isTreatmentType(t.type) ? TREATMENT_SPECS[t.type].label : String(t.type);
  const { startBar, endBar } = treatmentBars(t);
  return endBar > startBar ? `${label} bars ${startBar}–${endBar}` : `${label} bar ${startBar}`;
}

/**
 * Place a treatment on one layer of one variant (linked copies play it too).
 * `bars` sets the span of a sweep or a bar loop (its `bars` param). Asset
 * types (asset_hit / asset_shot / asset_riser) go on a mix-assets layer only.
 */
export function placeTreatment(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  target: { instance?: InstanceRef; variantId?: string },
  opts: { trackId: string; type: string; bar: number; bars?: number; params?: Record<string, unknown>; id: string }
): EditOutcome {
  const at = targetVariant(doc, catalog, target);
  if (isError(at)) return at;
  const track = trackOf(catalog, opts.trackId);
  if (isError(track)) return track;
  if (!isTreatmentType(opts.type)) {
    return fail('invalid', `Unknown treatment type "${opts.type}".`, Object.values(TREATMENT_SPECS).map((s) => ({ id: s.type, name: s.label })));
  }
  const type: TreatmentType = opts.type;
  const spec = TREATMENT_SPECS[type];
  if (spec.source === 'asset' && !track.assetKind) {
    const assets = catalog.tracks.filter((t) => t.assetKind);
    return fail(
      'invalid',
      `${spec.label} places a mix-assets stem: name an asset layer (a hit, shot or riser), not ${track.name ?? track.id}.`,
      assets.map((t) => ({ id: String(t.id), name: `${t.name ?? t.id} (${t.assetKind})` }))
    );
  }
  if (!Number.isInteger(opts.bar) || opts.bar < 1 || opts.bar > at.variant.lengthBars) {
    return fail('invalid', `bar must be a whole bar in 1..${at.variant.lengthBars} (the instance's length).`);
  }
  const raw: Record<string, unknown> = { ...(opts.params ?? {}) };
  if (opts.bars !== undefined) {
    if (!spec.params.bars) return fail('invalid', `bars applies to sweeps and bar loops, not ${spec.label}.`);
    raw.bars = opts.bars;
  }
  let params: Record<string, number | string> | undefined;
  try {
    params = normTreatmentParams(type, Object.keys(raw).length > 0 ? raw : undefined);
  } catch (err) {
    return fail('invalid', `${spec.label}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const treatment: Treatment = { id: opts.id, type, bar: opts.bar, ...(params ? { params } : {}) };
  const lane = at.variant.layers[track.id];
  const clash = overlappingTreatments([...(lane?.treatments ?? []), treatment]);
  if (clash) {
    const other = clash[0].id === treatment.id ? clash[1] : clash[0];
    return fail(
      'invalid',
      `${describeTreatment(treatment)} overlaps ${describeTreatment(other)} (${other.id}) on ${track.name ?? track.id}: replacing treatments on one lane can't overlap. Remove that one first.`
    );
  }
  return {
    ok: true,
    ops: [{ op: 'set_treatment', variantId: at.variant.id, trackId: track.id, treatment }],
    label: `Place ${spec.label} on ${track.name ?? track.id}`,
    ...(at.sharing.length > 0 ? { alsoAffects: at.sharing } : {}),
  };
}

/**
 * Remove a placed treatment from one layer of one variant: by id, or the one
 * covering `bar` (narrowed by `type`); several there → a "which one?" error.
 */
export function removeTreatment(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  target: { instance?: InstanceRef; variantId?: string },
  opts: { trackId: string; treatmentId?: string; bar?: number; type?: string }
): EditOutcome {
  const at = targetVariant(doc, catalog, target);
  if (isError(at)) return at;
  const track = trackOf(catalog, opts.trackId);
  if (isError(track)) return track;
  const placed = at.variant.layers[track.id]?.treatments ?? [];
  const options = placed.map((t) => ({ id: t.id, name: describeTreatment(t) }));
  if (placed.length === 0) return fail('invalid', `${track.name ?? track.id} has no treatments in this instance.`);
  let found: Treatment[];
  if (opts.treatmentId) {
    found = placed.filter((t) => t.id === opts.treatmentId);
    if (found.length === 0) return fail('invalid', `No treatment ${opts.treatmentId} on ${track.name ?? track.id} here.`, options);
  } else if (typeof opts.bar === 'number') {
    const bar = opts.bar;
    found = placed.filter((t) => {
      const { startBar, endBar } = treatmentBars(t);
      return bar >= startBar && bar <= endBar && (!opts.type || t.type === opts.type);
    });
    if (found.length === 0) return fail('invalid', `No treatment${opts.type ? ` of type ${opts.type}` : ''} covers bar ${bar} of ${track.name ?? track.id}.`, options);
  } else {
    return fail('invalid', 'Name the treatment: treatmentId (from arrangement_get), or the bar it covers.', options);
  }
  if (found.length > 1) {
    return fail('invalid', `${found.length} treatments cover bar ${opts.bar} on ${track.name ?? track.id} — which one?`, found.map((t) => ({ id: t.id, name: describeTreatment(t) })));
  }
  const gone = found[0];
  return {
    ok: true,
    ops: [{ op: 'clear_treatment', variantId: at.variant.id, trackId: track.id, treatmentId: gone.id }],
    label: `Remove ${isTreatmentType(gone.type) ? TREATMENT_SPECS[gone.type].label : gone.type} from ${track.name ?? track.id}`,
    ...(at.sharing.length > 0 ? { alsoAffects: at.sharing } : {}),
  };
}

// ---------------------------------------------------------------------------
// Summary (arrangement_get)
// ---------------------------------------------------------------------------

export interface LayerSummary {
  trackId: string;
  name: string;
  /** Composed in this variant's scene (a guest otherwise). */
  home: boolean;
  /** 'on' | 'off' | the bar mask ('00001111' = enters at bar 5). */
  play: string;
  /** Set explicitly (vs the default). */
  explicit: boolean;
  fadeInBeats?: number;
  fadeOutBeats?: number;
  /** S-104: a fade's shape when not the default (equalPower). */
  fadeInCurve?: string;
  fadeOutCurve?: string;
  gainDb?: number;
  /** S-104: the gain envelope, dB points in variant-local quarter notes (contract 0.6.0). */
  gainEnvelope?: Array<{ beat: number; db: number }>;
  /** Clip splits (S-118, contract 0.7.0): variant-local bars where a new clip starts; section starts are always clip edges too. */
  splits?: number[];
  /**
   * S-373 (contract 0.12.0): what changes INSIDE bars — absent when the layer is whole bars. `play`
   * refines the bar mask above: variant-local bar → one '0' / '1' per beat ("0011" = its last two
   * beats). Points are variant-local bar + beat (1-based, the meter's beat: eighths in 6/8).
   */
  subBar?: LayerSubBarSummary;
  /**
   * S-381 (contract 0.13.0): clip edges with fades / a level of their own (arrangement_set_clip), at a
   * variant-local bar + beat (1-based, the meter's beat; the section's end is bar = its length + 1, beat 1).
   * The fade-in and level are the clip's starting there, the fade-out the clip's ending there; what an entry
   * leaves out is the layer's (fadeInBeats … gainDb above).
   */
  clips?: LayerClipSummary[];
  /** Placed treatments (S-094): ids for arrangement_remove_treatment. */
  treatments?: Array<{ id: string; type: string; bar: number; bars: number; label: string; params?: Record<string, number | string> }>;
}

/** One clip edge's own settings (S-381): the contract's ClipSettings with its quarter-note offset as a beat. */
export interface LayerClipSummary {
  bar: number;
  beat: number;
  fadeInBeats?: number;
  fadeOutBeats?: number;
  fadeInCurve?: string;
  fadeOutCurve?: string;
  gainDb?: number;
}

/** A lane's sub-bar detail in beats (S-373): the contract's SubBarLane with its quarter-note offsets as beats. */
export interface LayerSubBarSummary {
  play?: Record<string, string>;
  /** Clip starts off the downbeat. */
  splits?: Array<{ bar: number; beat: number }>;
  /** Phase changes off the downbeat: the loop phase there, quarter notes. */
  phaseSegments?: Array<{ bar: number; beat: number; offsetBeats: number }>;
}

export interface VariantSummary {
  variantId: string;
  sceneId: string;
  sceneName: string;
  name: string | null;
  lengthBars: number;
  newLayers: 'on' | 'off';
  inLibrary: boolean;
  /** Instances playing it, in timeline order (≥ 2 = linked copies). */
  usedBy: string[];
  layers: LayerSummary[];
}

export interface InstanceSummary {
  index: number;
  instanceId: string;
  label: string;
  sceneId: string;
  sceneName: string;
  variantId: string;
  lengthBars: number;
  meter: string;
  /** 1-based bar where the instance starts on the timeline. */
  startBar: number;
  /** Quarter notes from song start. */
  startQn: number;
  linkedWith: string[];
  /**
   * S-319: the take of each alternatives group that plays here (groups of 2+ takes of the instance's
   * scene) — by the instance's position (its ordinal), or its explicit pick.
   */
  takes?: InstanceTakeSummary[];
}

/** S-319: which take (unit) of an alternatives group plays in an instance. */
export interface InstanceTakeSummary {
  groupId: string;
  /** 1-based take playing here, of `of`. */
  take: number;
  of: number;
  /** An explicit pick (arrangement_assign_takes take=N); else by position. */
  picked: boolean;
  /** The group's layers that rest (are silent) here. */
  resting: string[];
}

/** The takes playing in one instance of `sceneId` (empty when the scene has no group of 2+ takes). */
export function instanceTakes(catalog: SceneCatalog, instance: Instance, ordinal: number, sceneId: string): InstanceTakeSummary[] {
  const out: InstanceTakeSummary[] = [];
  const groups = new Map<string, CatalogTrack[]>();
  for (const t of catalog.tracks) {
    if (!t.altGroupId || String(t.homeSceneId) !== sceneId) continue;
    groups.set(t.altGroupId, [...(groups.get(t.altGroupId) ?? []), t]);
  }
  const units = altGroupUnits(catalog);
  for (const [groupId, members] of groups) {
    const u = units.get(groupId) ?? [];
    if (u.length < 2) continue;
    const pick = instance.altPicks?.[groupId];
    const chosen = chosenUnit(u, pick, ordinal);
    out.push({
      groupId,
      take: u.indexOf(chosen) + 1,
      of: u.length,
      picked: pick !== undefined && u.includes(pick),
      resting: members.filter((t) => (t.altOrder ?? 0) !== chosen).map((t) => String(t.id)),
    });
  }
  return out;
}

export interface ArrangementSummaryView {
  arrangementId: string;
  name: string;
  /** The last song bar's number (bar 1 = the first section's downbeat; the pickup's bars are 0, −1 …). */
  totalBars: number;
  /** The whole timeline in quarter notes, from the song start (the pickup included). */
  totalQn: number;
  /** S-385: the song's pickup bars before bar 1 (the doc's; 0 = none). */
  pickupBars: number;
  /** S-385: their length in quarter notes as they play — the first section's meter; 0 while there is no section. */
  pickupQn: number;
  instances: InstanceSummary[];
  variants: VariantSummary[];
  scenes: Array<{ sceneId: string; name: string; loopBars: number; meter: string }>;
}

/** A quarter-note offset inside a bar as its 1-based beat of `meter` (an offset off the beat grid keeps its fraction). */
function beatOfOffset(atBeats: number, meter: string): number {
  return Math.round((1 + atBeats / beatQn(meter)) * 1e6) / 1e6;
}

/** S-373: a lane's sub-bar detail in beats; undefined when it has none (whole bars). */
function subBarSummary(subBar: SubBarLane | undefined, meter: string): LayerSubBarSummary | undefined {
  if (!subBar) return undefined;
  const out: LayerSubBarSummary = {};
  if (subBar.play && Object.keys(subBar.play).length > 0) out.play = { ...subBar.play };
  if (subBar.splits && subBar.splits.length > 0) out.splits = subBar.splits.map((p: SubBarPoint) => ({ bar: p.bar, beat: beatOfOffset(p.atBeats, meter) }));
  if (subBar.phaseSegments && subBar.phaseSegments.length > 0) {
    out.phaseSegments = subBar.phaseSegments.map((seg: SubBarPhaseSegment) => ({ bar: seg.fromBar, beat: beatOfOffset(seg.atBeats, meter), offsetBeats: seg.offsetBeats }));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** S-381: a lane's clip entries in beats; undefined when it has none. */
function clipsSummary(clips: readonly ClipSettings[] | undefined, meter: string): LayerClipSummary[] | undefined {
  if (!clips || clips.length === 0) return undefined;
  return clips.map((c: ClipSettings): LayerClipSummary => ({
    bar: c.bar,
    beat: beatOfOffset(c.atBeats, meter),
    ...(c.fadeInBeats !== undefined ? { fadeInBeats: c.fadeInBeats } : {}),
    ...(c.fadeOutBeats !== undefined ? { fadeOutBeats: c.fadeOutBeats } : {}),
    ...(c.fadeInCurve !== undefined ? { fadeInCurve: c.fadeInCurve } : {}),
    ...(c.fadeOutCurve !== undefined ? { fadeOutCurve: c.fadeOutCurve } : {}),
    ...(c.gainDb !== undefined ? { gainDb: c.gainDb } : {}),
  }));
}

function layerSummary(variant: Variant, track: CatalogTrack, meter: string): LayerSummary {
  const resolved = resolveLayerPlay(variant, track);
  const lane = variant.layers[track.id];
  const subBar = subBarSummary(lane?.subBar, meter);
  const clips = clipsSummary(lane?.clips, meter);
  const bars = barsOn(resolved.play, variant.lengthBars);
  const play = bars.every(Boolean) ? 'on' : bars.every((b) => !b) ? 'off' : bars.map((b) => (b ? '1' : '0')).join('');
  return {
    trackId: String(track.id),
    name: track.name ?? String(track.id),
    home: resolved.home,
    play,
    explicit: resolved.explicit,
    ...(lane?.fadeInBeats ? { fadeInBeats: lane.fadeInBeats } : {}),
    ...(lane?.fadeOutBeats ? { fadeOutBeats: lane.fadeOutBeats } : {}),
    ...(lane?.fadeInCurve && lane.fadeInCurve !== 'equalPower' ? { fadeInCurve: lane.fadeInCurve } : {}),
    ...(lane?.fadeOutCurve && lane.fadeOutCurve !== 'equalPower' ? { fadeOutCurve: lane.fadeOutCurve } : {}),
    ...(lane?.gainDb ? { gainDb: lane.gainDb } : {}),
    ...(lane?.gainEnvelope && lane.gainEnvelope.length > 0 ? { gainEnvelope: lane.gainEnvelope.map((pt) => ({ beat: pt.beat, db: pt.db })) } : {}),
    ...(lane?.splits && lane.splits.length > 0 ? { splits: [...lane.splits] } : {}),
    ...(subBar ? { subBar } : {}),
    ...(clips ? { clips } : {}),
    ...(lane?.treatments && lane.treatments.length > 0
      ? {
          treatments: lane.treatments.map((t) => {
            const { startBar, endBar } = treatmentBars(t);
            return { id: t.id, type: t.type, bar: t.bar, bars: endBar - startBar + 1, label: describeTreatment(t), ...(t.params ? { params: t.params } : {}) };
          }),
        }
      : {}),
  };
}

/**
 * S-385: the song's pickup bars and how long they play, exactly as the contract's lowering fills them
 * (`lowerLiteral`'s pickup): the first instance whose variant exists, in its scene's meter (a missing
 * scene's 4/4); no such instance → they wait, 0 qn.
 */
export function pickupQn(doc: ArrangementDoc, catalog: SceneCatalog): { bars: number; qn: number } {
  const bars = doc.pickupBars ?? 0;
  if (bars <= 0) return { bars: 0, qn: 0 };
  const first = orderedInstances(doc)
    .map((inst) => doc.variants[inst.variantId])
    .find((variant): variant is Variant => variant !== undefined);
  if (!first) return { bars, qn: 0 };
  const meter = catalog.scenes.find((s) => s.id === first.sceneId)?.meter ?? MISSING_SCENE_METER;
  return { bars, qn: bars * qnPerBar(meter) };
}

export function summarizeArrangement(doc: ArrangementDoc, catalog: SceneCatalog): ArrangementSummaryView {
  const labels = instanceLabels(doc, catalog);
  const usage = variantUsage(doc);
  const ordinals = instanceOrdinals(doc);
  const pickup = pickupQn(doc, catalog);
  let bar = 1;
  // S-385: quarter notes count from the song start, so every section starts after the pickup bars
  // (as the lowering, the engine's frames and the loop tools' beats do); song bars stay from 1.
  let qn = pickup.qn;
  const instances: InstanceSummary[] = orderedInstances(doc).map((inst, index): InstanceSummary => {
    const variant = doc.variants[inst.variantId];
    const scene = catalog.scenes.find((s) => s.id === variant?.sceneId);
    const meter = scene?.meter ?? '4/4';
    const lengthBars = variant?.lengthBars ?? 0;
    const out: InstanceSummary = {
      index,
      instanceId: String(inst.id),
      label: labels.get(String(inst.id)) ?? String(inst.id),
      sceneId: String(variant?.sceneId ?? ''),
      sceneName: scene?.name ?? String(variant?.sceneId ?? ''),
      variantId: String(inst.variantId),
      lengthBars,
      meter,
      startBar: bar,
      startQn: Math.round(qn * 1e6) / 1e6,
      linkedWith: (usage.get(inst.variantId) ?? []).map(String).filter((id) => id !== String(inst.id)),
    };
    const takes = variant ? instanceTakes(catalog, inst, ordinals.get(inst.id) ?? 1, String(variant.sceneId)) : [];
    if (takes.length > 0) out.takes = takes;
    bar += lengthBars;
    qn += lengthBars * qnPerBar(meter);
    return out;
  });
  const variants: VariantSummary[] = Object.values(doc.variants).map((variant): VariantSummary => {
    // Home layers always; guests only where the variant names them.
    const tracks = catalog.tracks.filter((t) => t.homeSceneId === variant.sceneId || variant.layers[t.id] !== undefined);
    const meter = catalog.scenes.find((s) => s.id === variant.sceneId)?.meter ?? MISSING_SCENE_METER;
    return {
      variantId: String(variant.id),
      sceneId: String(variant.sceneId),
      sceneName: sceneName(catalog, String(variant.sceneId)),
      name: variant.name ?? null,
      lengthBars: variant.lengthBars,
      newLayers: variant.newLayers,
      inLibrary: variant.inLibrary === true,
      usedBy: (usage.get(variant.id) ?? []).map(String),
      layers: tracks.map((t) => layerSummary(variant, t, meter)),
    };
  });
  return {
    arrangementId: String(doc.id),
    name: doc.name,
    totalBars: bar - 1,
    totalQn: Math.round(qn * 1e6) / 1e6,
    pickupBars: pickup.bars,
    pickupQn: Math.round(pickup.qn * 1e6) / 1e6,
    instances,
    variants,
    scenes: catalog.scenes.map((s) => ({ sceneId: String(s.id), name: s.name, loopBars: s.loopBars, meter: s.meter })),
  };
}
