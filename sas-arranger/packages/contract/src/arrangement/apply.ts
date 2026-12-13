/**
 * The ops engine: `applyOps` is the ONLY way an ArrangementDoc changes
 * (plan §1.3, D7, D12). Pure and immutable: the input doc is never mutated;
 * every write builds new objects (records stay key-sorted and objects keep a
 * fixed field order, so equal documents serialize to equal JSON).
 *
 * Each op either applies — yielding its normalized form (`applied`) and its
 * exact inverse — or is dropped with a reason, leaving the doc untouched.
 * The batch inverse is the per-op inverses in reverse order, so undo/redo is
 * "apply the inverse" and a sync peer replaying `applied` reaches the same doc.
 *
 * Variant GC (plan §1.3 "Delete an instance"): a variant is deleted when an
 * op removes its last reference (delete_instance, make_unique,
 * set_instance_variant) or unsaves it (remove_variant_from_library) and it
 * is not saved in the library.
 */
import { canonicalJson } from './canonical';
import { isValidOrderKey, orderedInstances } from './order';
import { isTreatmentType, MAX_LANE_TREATMENTS, normTreatmentParams, overlappingTreatments } from './treatments';
import {
  ARRANGEMENT_SCHEMA,
  FADE_CURVES,
  MAX_GAIN_POINTS,
  MAX_LANE_CLIPS,
  MAX_PICKUP_BARS,
  type ClipSettings,
  type ApplyContext,
  type ApplyResult,
  type ArrangementDoc,
  type ArrangementId,
  type CatalogTrack,
  type DropReason,
  type DroppedOp,
  type Instance,
  type InstanceId,
  type LayerLane,
  type LayerPhase,
  type LayerPlay,
  type FadeCurve,
  type GainPoint,
  type ArrangementLayout,
  type Op,
  type PhaseSegment,
  type SceneCatalog,
  type SubBarLane,
  type SubBarPhaseSegment,
  type SubBarPoint,
  type SceneGain,
  type SceneGainMatch,
  type TrackState,
  type SceneId,
  type TrackId,
  type Treatment,
  type Variant,
  type VariantId,
  type VariantInit,
} from './types';

/** Longest variant, in bars (a mask is one char per bar). */
export const MAX_VARIANT_BARS = 4096;
/** Layer gain range, dB (plan §1.3: ±24). */
export const MAX_LAYER_GAIN_DB = 24;
const MAX_FADE_BEATS = 1 << 16;
const MAX_TEXT = 512;
const MAX_ID = 256;

class Drop extends Error {
  constructor(
    readonly reason: DropReason,
    readonly detail?: string
  ) {
    super(detail ?? reason);
  }
}

const invalid = (detail: string): Drop => new Drop('invalid', detail);

// ---------------------------------------------------------------------------
// Canonical records and value normalization
// ---------------------------------------------------------------------------

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `record` with `key` set to `value` (undefined removes it); keys stay sorted. */
function withEntry<K extends string, V>(record: Record<K, V>, key: K, value: V | undefined): Record<K, V> {
  const keys = Object.keys(record) as K[];
  if (value !== undefined && !Object.prototype.hasOwnProperty.call(record, key)) keys.push(key);
  keys.sort(codeUnitCompare);
  const out = {} as Record<K, V>;
  for (const k of keys) {
    if (k === key) {
      if (value !== undefined) out[k] = value;
    } else {
      out[k] = record[k];
    }
  }
  return out;
}

function sortedRecord<K extends string, V>(entries: Array<[K, V]>): Record<K, V> {
  const out = {} as Record<K, V>;
  for (const [k, v] of [...entries].sort((a, b) => codeUnitCompare(a[0], b[0]))) out[k] = v;
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normId<T extends string>(value: unknown, field: string): T {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID) {
    throw invalid(`${field} must be a non-empty string`);
  }
  return value as T;
}

/** Optional text: '' / null / undefined → undefined. */
function normText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > MAX_TEXT) throw invalid(`${field} must be a string`);
  return value;
}

function normLength(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_VARIANT_BARS) {
    throw invalid(`lengthBars must be a whole number of bars from 1 to ${MAX_VARIANT_BARS}`);
  }
  return value;
}

/** The song's pickup bars (S-385): absent, null or 0 = none; else a whole number from 1 to MAX_PICKUP_BARS. */
function normPickupBars(value: unknown): number | undefined {
  if (value === undefined || value === null || value === 0) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_PICKUP_BARS) {
    throw invalid(`pickupBars must be a whole number of bars from 0 to ${MAX_PICKUP_BARS}`);
  }
  return value;
}

function normNewLayers(value: unknown): 'on' | 'off' {
  if (value !== 'on' && value !== 'off') throw invalid(`newLayers must be 'on' or 'off'`);
  return value;
}

/** A mask fitted to `length`: truncated, or padded with its last state. */
export function fitMask(mask: string, length: number): string {
  if (mask.length >= length) return mask.slice(0, length);
  return mask + mask[mask.length - 1].repeat(length - mask.length);
}

/** A play state fitted to a variant length and made canonical (all-1 → 'on', all-0 → 'off'). */
function normPlay(value: unknown, lengthBars: number): LayerPlay {
  if (value === 'on' || value === 'off') return value;
  if (!isRecord(value) || typeof value.mask !== 'string' || !/^[01]+$/.test(value.mask)) {
    throw invalid(`play must be 'on', 'off' or { mask: '0'/'1' per bar }`);
  }
  const mask = fitMask(value.mask, lengthBars);
  if (!mask.includes('0')) return 'on';
  if (!mask.includes('1')) return 'off';
  return { mask };
}

function samePlay(a: LayerPlay | undefined, b: LayerPlay | undefined): boolean {
  if (a === undefined || b === undefined || typeof a === 'string' || typeof b === 'string') return a === b;
  return a.mask === b.mask;
}

function clonePlay(play: LayerPlay): LayerPlay {
  return typeof play === 'string' ? play : { mask: play.mask };
}

/** A fade length: null / 0 → undefined (cleared). */
function normFade(value: unknown, field: string): number | undefined {
  if (value === null || value === undefined || value === 0) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_FADE_BEATS) {
    throw invalid(`${field} must be a finite number of beats ≥ 0`);
  }
  return value;
}

/** A gain in dB, clamped to ±24: null / 0 → undefined (cleared). */
function normGain(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid('gainDb must be a finite number');
  const clamped = Math.max(-MAX_LAYER_GAIN_DB, Math.min(MAX_LAYER_GAIN_DB, value));
  return clamped === 0 ? undefined : clamped;
}

/** A loop-phase offset in quarter notes: null / 0 → undefined (cleared). */
function normPhaseOffset(value: unknown): number | undefined {
  if (value === null || value === undefined || value === 0) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_FADE_BEATS) {
    throw invalid('phase offset must be a finite number of beats ≥ 0');
  }
  return value;
}

/** A fade shape in an op: a known curve; null / 'equalPower' → undefined (the default). */
function normFadeCurve(value: unknown, field: string): FadeCurve | undefined {
  if (value === null || value === undefined || value === 'equalPower') return undefined;
  if (!FADE_CURVES.includes(value as FadeCurve)) throw invalid(`${field} must be one of ${FADE_CURVES.join(', ')} or null`);
  return value as FadeCurve;
}

/**
 * A fade shape stored on a lane: a known curve, or — forward compatibility —
 * any short name a newer peer wrote (kept, played equal-power).
 */
function laneFadeCurve(value: unknown): FadeCurve | undefined {
  if (value === null || value === undefined || value === 'equalPower') return undefined;
  if (typeof value !== 'string' || value === '' || value.length > 32) throw invalid('a fade curve must be a short name');
  return value as FadeCurve;
}

/** A gain envelope: ≤ MAX_GAIN_POINTS points, beats finite ≥ 0 and strictly increasing, dB clamped to ±24. null / [] → undefined. */
function normGainEnvelope(value: unknown): GainPoint[] | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalid('gain envelope points must be a list');
  if (value.length > MAX_GAIN_POINTS) throw invalid(`at most ${MAX_GAIN_POINTS} gain envelope points`);
  const out = value.map((p): GainPoint => {
    if (!isRecord(p)) throw invalid('a gain envelope point must be an object');
    const { beat, db } = p;
    if (typeof beat !== 'number' || !Number.isFinite(beat) || beat < 0 || beat > MAX_FADE_BEATS) {
      throw invalid('a gain envelope point beat must be a finite number of beats ≥ 0');
    }
    if (typeof db !== 'number' || !Number.isFinite(db)) throw invalid('a gain envelope point db must be a finite number');
    return { beat, db: Math.max(-MAX_LAYER_GAIN_DB, Math.min(MAX_LAYER_GAIN_DB, db)) };
  });
  out.sort((a, b) => a.beat - b.beat);
  for (let i = 1; i < out.length; i++) if (out[i].beat === out[i - 1].beat) throw invalid(`two gain envelope points at beat ${out[i].beat}`);
  return out.length > 0 ? out : undefined;
}

const TRACK_STATE_KEYS: ReadonlySet<string> = new Set(['muted', 'soloed']);

/** A row's state (S-166): only `true` flags kept, unknown keys carried; null when nothing is left. */
function makeTrackState(fields: { [extra: string]: unknown; muted?: unknown; soloed?: unknown }): TrackState | null {
  const out: TrackState = {};
  if (fields.muted === true) out.muted = true;
  if (fields.soloed === true) out.soloed = true;
  Object.assign(out, extrasOf(fields, TRACK_STATE_KEYS));
  return Object.keys(out).length > 0 ? out : null;
}

/** Rows' mute / solo (S-166): keyed by track id, flags boolean; empty → undefined. */
function normTrackStates(value: unknown): Record<TrackId, TrackState> | undefined {
  if (value === null || value === undefined) return undefined;
  if (!isRecord(value)) throw invalid('trackStates must be an object keyed by track id');
  const entries: Array<[TrackId, TrackState]> = [];
  for (const [trackId, raw] of Object.entries(value)) {
    normId(trackId, 'trackStates track id');
    if (!isRecord(raw)) throw invalid('a track state must be an object');
    for (const flag of ['muted', 'soloed'] as const) {
      if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') throw invalid(`${flag} must be true or false`);
    }
    const state = makeTrackState(raw);
    if (state) entries.push([trackId as TrackId, state]);
  }
  return entries.length > 0 ? sortedRecord(entries) : undefined;
}

/** `doc` with one row's state replaced (null removes it; an empty map goes). */
function putTrackState(doc: ArrangementDoc, trackId: TrackId, state: TrackState | null): ArrangementDoc {
  const states = { ...(doc.trackStates ?? {}) } as Record<TrackId, TrackState>;
  if (state) states[trackId] = state;
  else delete states[trackId];
  const next: ArrangementDoc = { ...doc };
  if (Object.keys(states).length > 0) next.trackStates = sortedRecord(Object.entries(states) as Array<[TrackId, TrackState]>);
  else delete next.trackStates;
  return next;
}

const SCENE_GAIN_KEYS: ReadonlySet<string> = new Set(['gainDb', 'source', 'match']);
/** A scene gain's range (S-270): as a lane's. */
const MAX_SCENE_GAIN_DB = 24;

/**
 * One scene's gain (S-270): gainDb finite, clamped to ±24 dB and rounded to
 * 0.1 dB; `source` a short non-empty string; `match` (the evidence) an object,
 * carried as given; unknown keys carried. Throws on a malformed value.
 */
function normSceneGain(value: unknown): SceneGain {
  if (!isRecord(value)) throw invalid('a scene gain must be an object');
  if (typeof value.gainDb !== 'number' || !Number.isFinite(value.gainDb)) throw invalid('gainDb must be a number');
  if (typeof value.source !== 'string' || value.source === '' || value.source.length > 32) throw invalid('source must be a short string');
  if (value.match !== undefined && !isRecord(value.match)) throw invalid('match must be an object');
  const gainDb = Math.round(Math.max(-MAX_SCENE_GAIN_DB, Math.min(MAX_SCENE_GAIN_DB, value.gainDb)) * 10) / 10 + 0; // + 0: no −0
  const out: SceneGain = { gainDb, source: value.source };
  if (value.match !== undefined) out.match = value.match as unknown as SceneGainMatch;
  Object.assign(out, extrasOf(value, SCENE_GAIN_KEYS));
  return out;
}

/** Scene gains (S-270): keyed by scene id; empty → undefined. */
function normSceneGains(value: unknown): Record<SceneId, SceneGain> | undefined {
  if (value === null || value === undefined) return undefined;
  if (!isRecord(value)) throw invalid('sceneGains must be an object keyed by scene id');
  const entries: Array<[SceneId, SceneGain]> = [];
  for (const [sceneId, raw] of Object.entries(value)) {
    normId(sceneId, 'sceneGains scene id');
    entries.push([sceneId as SceneId, normSceneGain(raw)]);
  }
  return entries.length > 0 ? sortedRecord(entries) : undefined;
}

/** The most ids one order list may name (S-284): far more rows than any arrangement has. */
const MAX_ORDER_IDS = 1024;
const LAYOUT_KEYS: ReadonlySet<string> = new Set(['sceneOrder', 'trackOrder']);

/**
 * One order list (S-284 / S-285): distinct ids, top to bottom; null, absent
 * or [] → null (the catalog's order). Ids the catalog doesn't (yet) know are
 * kept — readers skip them — so a peer with an older catalog never drops a
 * reorder. Throws on a malformed list.
 */
function normOrder<T extends string>(value: unknown, field: string): T[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw invalid(`${field} must be a list of ids`);
  if (value.length > MAX_ORDER_IDS) throw invalid(`${field} names more than ${MAX_ORDER_IDS} ids`);
  const ids = value.map((id) => normId<T>(id, field));
  if (new Set(ids).size !== ids.length) throw invalid(`${field} names an id twice`);
  return ids.length > 0 ? ids : null;
}

/** The Arrange view's row order (S-284 / S-285); nothing in it → undefined. Unknown keys (a newer peer's) are carried. */
function normLayout(value: unknown): ArrangementLayout | undefined {
  if (value === null || value === undefined) return undefined;
  if (!isRecord(value)) throw invalid('layout must be an object');
  const out: ArrangementLayout = {};
  const scenes = normOrder<SceneId>(value.sceneOrder, 'sceneOrder');
  if (scenes) out.sceneOrder = scenes;
  if (value.trackOrder !== undefined && value.trackOrder !== null) {
    if (!isRecord(value.trackOrder)) throw invalid('trackOrder must be an object keyed by scene id');
    const lists: Array<[SceneId, TrackId[]]> = [];
    for (const [sceneId, raw] of Object.entries(value.trackOrder)) {
      normId(sceneId, 'trackOrder scene id');
      const order = normOrder<TrackId>(raw, `trackOrder ${sceneId}`);
      if (order) lists.push([sceneId as SceneId, order]);
    }
    if (lists.length > 0) out.trackOrder = sortedRecord(lists);
  }
  Object.assign(out, extrasOf(value, LAYOUT_KEYS));
  return Object.keys(out).length > 0 ? out : undefined;
}

/** `doc` with its layout replaced by `layout` (an empty one goes). */
function putLayout(doc: ArrangementDoc, layout: ArrangementLayout): ArrangementDoc {
  const next: ArrangementDoc = { ...doc };
  const normal = normLayout(layout);
  if (normal) next.layout = normal;
  else delete next.layout;
  return next;
}

/** `doc` with one scene's gain replaced (null removes it; an empty map goes). */
function putSceneGain(doc: ArrangementDoc, sceneId: SceneId, gain: SceneGain | null): ArrangementDoc {
  const gains = { ...(doc.sceneGains ?? {}) } as Record<SceneId, SceneGain>;
  if (gain) gains[sceneId] = gain;
  else delete gains[sceneId];
  const next: ArrangementDoc = { ...doc };
  if (Object.keys(gains).length > 0) next.sceneGains = sortedRecord(Object.entries(gains) as Array<[SceneId, SceneGain]>);
  else delete next.sceneGains;
  return next;
}

/** Clip boundaries (S-117): whole bars 1…MAX_VARIANT_BARS, sorted and unique; null / [] → undefined. */
function normSplits(value: unknown): number[] | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_VARIANT_BARS) throw invalid('splits must be a list of bars');
  const bars = value.map((bar) => {
    if (typeof bar !== 'number' || !Number.isInteger(bar) || bar < 1 || bar > MAX_VARIANT_BARS) throw invalid('a split must be a whole bar ≥ 1');
    return bar;
  });
  const out = [...new Set(bars)].sort((a, b) => a - b);
  if (out.length !== bars.length) throw invalid('two splits at one bar');
  return out.length > 0 ? out : undefined;
}

/** The most steps one bar of `SubBarLane.play` may have (S-373). */
export const MAX_SUB_BAR_STEPS = 64;

const round6 = (x: number): number => {
  const v = Number(x.toFixed(6));
  return v === 0 ? 0 : v;
};

function normAtBeats(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_FADE_BEATS) {
    throw invalid(`${field} must be a finite number of beats > 0 (inside its bar)`);
  }
  return round6(value);
}

function normWholeBar(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_VARIANT_BARS) throw invalid(`${field} must be a whole bar ≥ 1`);
  return value;
}

/**
 * A lane's sub-bar detail (S-373): validated, sorted, entries past
 * `lengthBars` dropped (a resize truncates them). null / {} → undefined.
 */
function normSubBar(value: unknown, lengthBars: number): SubBarLane | undefined {
  if (value === null || value === undefined) return undefined;
  if (!isRecord(value)) throw invalid('subBar must be an object');
  const out: SubBarLane = {};
  if (value.play !== undefined && value.play !== null) {
    if (!isRecord(value.play)) throw invalid('subBar.play must map bars to beats');
    const entries: Array<[number, string]> = [];
    for (const [key, steps] of Object.entries(value.play)) {
      if (!/^[1-9][0-9]*$/.test(key) || Number(key) > MAX_VARIANT_BARS) throw invalid('subBar.play keys must be whole bars ≥ 1');
      if (typeof steps !== 'string' || !/^[01]+$/.test(steps) || steps.length < 2 || steps.length > MAX_SUB_BAR_STEPS) {
        throw invalid(`subBar.play must be '0'/'1' per beat (2 … ${MAX_SUB_BAR_STEPS})`);
      }
      if (!steps.includes('0') || !steps.includes('1')) throw invalid('subBar.play must change inside its bar (all-0 / all-1 is the bar mask)');
      if (Number(key) <= lengthBars) entries.push([Number(key), steps]);
    }
    entries.sort((a, b) => a[0] - b[0]);
    if (entries.length > 0) out.play = Object.fromEntries(entries.map(([bar, steps]) => [String(bar), steps]));
  }
  if (value.splits !== undefined && value.splits !== null) {
    if (!Array.isArray(value.splits) || value.splits.length > MAX_VARIANT_BARS) throw invalid('subBar.splits must be a list');
    const points = value.splits.map((p): SubBarPoint => {
      if (!isRecord(p)) throw invalid('a sub-bar split must be { bar, atBeats }');
      return { bar: normWholeBar(p.bar, 'a sub-bar split bar'), atBeats: normAtBeats(p.atBeats, 'a sub-bar split atBeats') };
    });
    points.sort((a, b) => a.bar - b.bar || a.atBeats - b.atBeats);
    for (let i = 1; i < points.length; i++) {
      if (points[i].bar === points[i - 1].bar && points[i].atBeats === points[i - 1].atBeats) throw invalid('two sub-bar splits at one point');
    }
    const kept = points.filter((p) => p.bar <= lengthBars);
    if (kept.length > 0) out.splits = kept;
  }
  if (value.phaseSegments !== undefined && value.phaseSegments !== null) {
    if (!Array.isArray(value.phaseSegments) || value.phaseSegments.length > MAX_VARIANT_BARS) throw invalid('subBar.phaseSegments must be a list');
    const segs = value.phaseSegments.map((seg): SubBarPhaseSegment => {
      if (!isRecord(seg)) throw invalid('a sub-bar phase segment must be an object');
      const offsetBeats = seg.offsetBeats;
      if (typeof offsetBeats !== 'number' || !Number.isFinite(offsetBeats) || offsetBeats < 0 || offsetBeats > MAX_FADE_BEATS) {
        throw invalid('a sub-bar phase segment offsetBeats must be a finite number of beats ≥ 0');
      }
      return { fromBar: normWholeBar(seg.fromBar, 'a sub-bar phase segment fromBar'), atBeats: normAtBeats(seg.atBeats, 'a sub-bar phase segment atBeats'), offsetBeats };
    });
    segs.sort((a, b) => a.fromBar - b.fromBar || a.atBeats - b.atBeats);
    for (let i = 1; i < segs.length; i++) {
      if (segs[i].fromBar === segs[i - 1].fromBar && segs[i].atBeats === segs[i - 1].atBeats) throw invalid('two sub-bar phase segments at one point');
    }
    const kept = segs.filter((seg) => seg.fromBar <= lengthBars);
    if (kept.length > 0) out.phaseSegments = kept;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** `subBar` with its play entries kept only under bars `play` has on (an explicit mask / 'off'); undefined when empty. */
function fitSubBar(subBar: SubBarLane | undefined, play: LayerPlay | undefined): SubBarLane | undefined {
  if (!subBar) return undefined;
  const out: SubBarLane = {};
  if (subBar.play) {
    const entries = Object.entries(subBar.play).filter(([bar]) =>
      play === 'off' ? false : play === undefined || play === 'on' ? true : play.mask[Number(bar) - 1] === '1'
    );
    if (entries.length > 0) out.play = Object.fromEntries(entries);
  }
  if (subBar.splits && subBar.splits.length > 0) out.splits = subBar.splits.map((p) => ({ ...p }));
  if (subBar.phaseSegments && subBar.phaseSegments.length > 0) out.phaseSegments = subBar.phaseSegments.map((seg) => ({ ...seg }));
  return Object.keys(out).length > 0 ? out : undefined;
}

const CLIP_KEYS: ReadonlySet<string> = new Set(['bar', 'atBeats', 'gainDb', 'fadeInBeats', 'fadeOutBeats', 'fadeInCurve', 'fadeOutCurve']);

/** A clip's gain (S-381): null / undefined → undefined (follow the lane); clamped to ±24 dB; 0 kept (an explicit 0 dB). */
function normClipGain(value: unknown, field: string): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(`${field} must be a finite number`);
  return Math.max(-MAX_LAYER_GAIN_DB, Math.min(MAX_LAYER_GAIN_DB, value)) + 0; // + 0: no −0
}

/** A clip edge point inside its bar (S-381): quarter notes after the downbeat, ≥ 0 (0 = the downbeat). */
function normClipAt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_FADE_BEATS) {
    throw invalid(`${field} must be a finite number of beats ≥ 0 (inside its bar)`);
  }
  return round6(value);
}

/** A clip's fade length (S-381): null / undefined → undefined (follow the lane); 0 is kept (an explicit "no fade"). */
function normClipFade(value: unknown, field: string): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_FADE_BEATS) {
    throw invalid(`${field} must be a finite number of beats ≥ 0`);
  }
  return value + 0; // + 0: no −0
}

/** A clip's stored fade shape: any short name ('equalPower' kept: it overrides the lane's shape). */
function clipFadeCurve(value: unknown, field: string): FadeCurve | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string' || value === '' || value.length > 32) throw invalid(`${field} must be a short name`);
  return value as FadeCurve;
}

/** No shape, or one an op may name (a stored newer peer's name is neither). */
function knownCurve(value: string | undefined): boolean {
  return value === undefined || FADE_CURVES.includes(value as FadeCurve);
}

/** A clip fade shape an op sets: a known curve ('equalPower' included: it overrides the lane's). */
function normClipCurve(value: unknown, field: string): FadeCurve {
  if (!FADE_CURVES.includes(value as FadeCurve)) throw invalid(`${field} must be one of ${FADE_CURVES.join(', ')} or null`);
  return value as FadeCurve;
}

/** The fields one clip entry sets (the extras a newer peer wrote count). */
function clipHasSettings(clip: ClipSettings): boolean {
  return Object.keys(clip).some((key) => key !== 'bar' && key !== 'atBeats');
}

/** Is a clip edge point inside a variant of `lengthBars` (its end — bar lengthBars + 1 at 0 — included)? */
function clipPointFits(clip: Pick<ClipSettings, 'bar' | 'atBeats'>, lengthBars: number): boolean {
  return clip.bar <= lengthBars || (clip.bar === lengthBars + 1 && clip.atBeats === 0);
}

/**
 * A lane's clip entries (S-381): validated, sorted by (bar, atBeats), one per
 * point, entries past the variant's end dropped (a resize truncates them)
 * and ones that set nothing dropped. null / [] → undefined.
 */
function normClips(value: unknown, lengthBars: number): ClipSettings[] | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_LANE_CLIPS) throw invalid(`clips must be a list of at most ${MAX_LANE_CLIPS}`);
  const out = value.map((raw): ClipSettings => {
    if (!isRecord(raw)) throw invalid('a clip entry must be an object');
    const clip: ClipSettings = { bar: normWholeBar(raw.bar, 'a clip bar'), atBeats: normClipAt(raw.atBeats, 'a clip atBeats') };
    const gain = normClipGain(raw.gainDb, 'a clip gainDb');
    if (gain !== undefined) clip.gainDb = gain;
    const fadeIn = normClipFade(raw.fadeInBeats, 'a clip fadeInBeats');
    const fadeOut = normClipFade(raw.fadeOutBeats, 'a clip fadeOutBeats');
    const inCurve = clipFadeCurve(raw.fadeInCurve, 'a clip fadeInCurve');
    const outCurve = clipFadeCurve(raw.fadeOutCurve, 'a clip fadeOutCurve');
    if (fadeIn !== undefined) clip.fadeInBeats = fadeIn;
    if (fadeOut !== undefined) clip.fadeOutBeats = fadeOut;
    if (inCurve !== undefined) clip.fadeInCurve = inCurve;
    if (outCurve !== undefined) clip.fadeOutCurve = outCurve;
    return Object.assign(clip, extrasOf(raw, CLIP_KEYS));
  });
  out.sort((a, b) => a.bar - b.bar || a.atBeats - b.atBeats);
  for (let i = 1; i < out.length; i++) {
    if (out[i].bar === out[i - 1].bar && out[i].atBeats === out[i - 1].atBeats) throw invalid('two clip entries at one point');
  }
  const kept = out.filter((clip) => clipPointFits(clip, lengthBars) && clipHasSettings(clip));
  return kept.length > 0 ? kept : undefined;
}

/** Phase segments, sorted by bar: null / [] → undefined (cleared). */
function normPhaseSegments(value: unknown): PhaseSegment[] | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_VARIANT_BARS) throw invalid('phase segments must be a list');
  const out = value.map((seg): PhaseSegment => {
    if (!isRecord(seg)) throw invalid('a phase segment must be an object');
    const fromBar = seg.fromBar;
    if (typeof fromBar !== 'number' || !Number.isInteger(fromBar) || fromBar < 1 || fromBar > MAX_VARIANT_BARS) {
      throw invalid('a phase segment fromBar must be a whole bar ≥ 1');
    }
    const offsetBeats = seg.offsetBeats;
    if (typeof offsetBeats !== 'number' || !Number.isFinite(offsetBeats) || offsetBeats < 0 || offsetBeats > MAX_FADE_BEATS) {
      throw invalid('a phase segment offsetBeats must be a finite number of beats ≥ 0');
    }
    return { fromBar, offsetBeats };
  });
  out.sort((a, b) => a.fromBar - b.fromBar);
  for (let i = 1; i < out.length; i++) if (out[i].fromBar === out[i - 1].fromBar) throw invalid(`two phase segments at bar ${out[i].fromBar}`);
  return out.length > 0 ? out : undefined;
}

function normPhase(value: unknown): LayerPhase | undefined {
  if (value === null || value === undefined) return undefined;
  if (value !== 'host' && value !== 'run') throw invalid(`phase must be 'host', 'run' or null`);
  return value;
}

/**
 * Forward compatibility (S-098): the keys of `value` this contract doesn't
 * know, deep-copied, so a lane / variant / instance / treatment a NEWER peer
 * wrote keeps its new fields through every op and inverse here. The known
 * keys are always rebuilt (normalised) on top.
 */
function extrasOf(value: object, known: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (known.has(key) || v === undefined || typeof v === 'function') continue;
    out[key] = v !== null && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v;
  }
  return out;
}

const TREATMENT_KEYS: ReadonlySet<string> = new Set(['id', 'type', 'bar', 'params']);
const LANE_KEYS: ReadonlySet<string> = new Set([
  'play',
  'fadeInBeats',
  'fadeOutBeats',
  'gainDb',
  'phase',
  'phaseOffsetBeats',
  'phaseSegments',
  'fadeInCurve',
  'fadeOutCurve',
  'gainEnvelope',
  'splits',
  'treatments',
  'subBar',
  'clips',
]);
const VARIANT_KEYS: ReadonlySet<string> = new Set(['id', 'sceneId', 'name', 'lengthBars', 'newLayers', 'layers', 'inLibrary']);
const VARIANT_INIT_KEYS: ReadonlySet<string> = new Set(['variantId', 'sceneId', 'name', 'lengthBars', 'newLayers', 'layers', 'inLibrary']);
const INSTANCE_KEYS: ReadonlySet<string> = new Set(['id', 'orderKey', 'variantId', 'label', 'color', 'altPicks']);

/** The largest unit order a take pick may name, and the most picks one instance holds (S-319). */
const MAX_ALT_ORDER = 1023;
const MAX_ALT_PICKS = 64;

/** One take pick's unit (S-319): a whole number 0 … MAX_ALT_ORDER. */
function normAltOrder(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_ALT_ORDER) {
    throw invalid(`${field} must be a whole number 0–${MAX_ALT_ORDER}`);
  }
  return value;
}

/** An instance's take picks (S-319): groupId → unit order, sorted by group; none → undefined. */
function normAltPicks(value: unknown): Record<string, number> | undefined {
  if (value === null || value === undefined) return undefined;
  if (!isRecord(value)) throw invalid('altPicks must be an object keyed by alternatives group id');
  const entries = Object.entries(value);
  if (entries.length > MAX_ALT_PICKS) throw invalid(`altPicks holds at most ${MAX_ALT_PICKS} picks`);
  const picks: Array<[string, number]> = entries.map(([groupId, order]) => [normId(groupId, 'altPicks group id'), normAltOrder(order, `altPicks ${groupId}`)]);
  return picks.length > 0 ? sortedRecord(picks) : undefined;
}

/** A known type, a whole bar ≥ 1, and params valid for the type (treatments.ts). */
function normTreatment(value: unknown): Treatment {
  if (!isRecord(value)) throw invalid('treatment must be an object');
  const id = normId<string>(value.id, 'treatment id');
  const type = value.type;
  if (!isTreatmentType(type)) throw invalid(`unknown treatment type ${JSON.stringify(type)}`);
  const bar = value.bar;
  if (typeof bar !== 'number' || !Number.isInteger(bar) || bar < 1 || bar > MAX_VARIANT_BARS) {
    throw invalid('treatment bar must be a whole bar number ≥ 1');
  }
  let params: Record<string, number | string> | undefined;
  try {
    params = normTreatmentParams(type, value.params);
  } catch (err) {
    throw invalid((err as Error).message);
  }
  const treatment: Treatment = params ? { id, type, bar, params } : { id, type, bar };
  return Object.assign(treatment, extrasOf(value, TREATMENT_KEYS));
}

/** A lane's treatments: unique ids, at most MAX_LANE_TREATMENTS, replacing ones never overlapping. */
function checkTreatments(list: readonly Treatment[]): void {
  if (list.length > MAX_LANE_TREATMENTS) throw invalid(`at most ${MAX_LANE_TREATMENTS} treatments on one lane`);
  const ids = new Set<string>();
  for (const t of list) {
    if (ids.has(t.id)) throw invalid(`duplicate treatment id ${t.id}`);
    ids.add(t.id);
  }
  const clash = overlappingTreatments(list);
  if (clash) throw invalid(`treatment ${clash[1].id} (${clash[1].type}) overlaps ${clash[0].id} (${clash[0].type})`);
}

function compareTreatments(a: Treatment, b: Treatment): number {
  return a.bar - b.bar || codeUnitCompare(a.id, b.id);
}

/** A canonical lane, or null when nothing is left in it. Unknown keys in `fields` are kept. */
function makeLane(fields: {
  [extra: string]: unknown;
  play?: LayerPlay;
  fadeInBeats?: number;
  fadeOutBeats?: number;
  gainDb?: number;
  phase?: LayerPhase;
  phaseOffsetBeats?: number;
  phaseSegments?: PhaseSegment[];
  fadeInCurve?: FadeCurve;
  fadeOutCurve?: FadeCurve;
  gainEnvelope?: GainPoint[];
  splits?: number[];
  treatments?: Treatment[];
  subBar?: SubBarLane;
  clips?: ClipSettings[];
}): LayerLane | null {
  const lane: LayerLane = {};
  if (fields.play !== undefined) lane.play = clonePlay(fields.play);
  if (fields.fadeInBeats !== undefined) lane.fadeInBeats = fields.fadeInBeats;
  if (fields.fadeOutBeats !== undefined) lane.fadeOutBeats = fields.fadeOutBeats;
  if (fields.gainDb !== undefined) lane.gainDb = fields.gainDb;
  if (fields.phase !== undefined) lane.phase = fields.phase;
  if (fields.phaseOffsetBeats !== undefined) lane.phaseOffsetBeats = fields.phaseOffsetBeats;
  if (fields.phaseSegments && fields.phaseSegments.length > 0) lane.phaseSegments = fields.phaseSegments.map((s) => ({ ...s }));
  if (fields.fadeInCurve !== undefined) lane.fadeInCurve = fields.fadeInCurve;
  if (fields.fadeOutCurve !== undefined) lane.fadeOutCurve = fields.fadeOutCurve;
  if (fields.gainEnvelope && fields.gainEnvelope.length > 0) lane.gainEnvelope = fields.gainEnvelope.map((p) => ({ ...p }));
  if (fields.splits && fields.splits.length > 0) lane.splits = [...fields.splits];
  if (fields.treatments && fields.treatments.length > 0) {
    checkTreatments(fields.treatments);
    lane.treatments = [...fields.treatments].sort(compareTreatments);
  }
  const subBar = fitSubBar(fields.subBar, fields.play);
  if (subBar) lane.subBar = subBar;
  if (fields.clips && fields.clips.length > 0) lane.clips = fields.clips.map((c) => ({ ...c }));
  Object.assign(lane, extrasOf(fields, LANE_KEYS));
  return Object.keys(lane).length > 0 ? lane : null;
}

function normLane(value: unknown, lengthBars: number): LayerLane | null {
  if (!isRecord(value)) throw invalid('a layer lane must be an object');
  let treatments: Treatment[] | undefined;
  if (value.treatments !== undefined && value.treatments !== null) {
    if (!Array.isArray(value.treatments)) throw invalid('treatments must be an array');
    treatments = value.treatments.map(normTreatment);
  }
  return makeLane({
    ...value,
    play: value.play === undefined || value.play === null ? undefined : normPlay(value.play, lengthBars),
    fadeInBeats: normFade(value.fadeInBeats, 'fadeInBeats'),
    fadeOutBeats: normFade(value.fadeOutBeats, 'fadeOutBeats'),
    gainDb: normGain(value.gainDb),
    phase: normPhase(value.phase),
    phaseOffsetBeats: normPhaseOffset(value.phaseOffsetBeats),
    phaseSegments: normPhaseSegments(value.phaseSegments),
    fadeInCurve: laneFadeCurve(value.fadeInCurve),
    fadeOutCurve: laneFadeCurve(value.fadeOutCurve),
    gainEnvelope: normGainEnvelope(value.gainEnvelope),
    splits: normSplits(value.splits),
    treatments,
    subBar: normSubBar(value.subBar, lengthBars),
    clips: normClips(value.clips, lengthBars),
  });
}

function normLayers(value: unknown, lengthBars: number): Record<TrackId, LayerLane> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw invalid('layers must be an object keyed by track id');
  const entries: Array<[TrackId, LayerLane]> = [];
  for (const [trackId, lane] of Object.entries(value)) {
    normId(trackId, 'layer track id');
    const norm = normLane(lane, lengthBars);
    if (norm) entries.push([trackId as TrackId, norm]);
  }
  return sortedRecord(entries);
}

function makeVariant(fields: {
  [extra: string]: unknown;
  id: VariantId;
  sceneId: SceneId;
  name?: string;
  lengthBars: number;
  newLayers: 'on' | 'off';
  layers: Record<TrackId, LayerLane>;
  inLibrary?: boolean;
}): Variant {
  const variant: Variant = { id: fields.id, sceneId: fields.sceneId } as Variant;
  if (fields.name !== undefined) variant.name = fields.name;
  variant.lengthBars = fields.lengthBars;
  variant.newLayers = fields.newLayers;
  variant.layers = fields.layers;
  if (fields.inLibrary) variant.inLibrary = true;
  return Object.assign(variant, extrasOf(fields, VARIANT_KEYS));
}

function normVariant(value: unknown): Variant {
  if (!isRecord(value)) throw invalid('a variant must be an object');
  const lengthBars = normLength(value.lengthBars);
  if (value.inLibrary !== undefined && value.inLibrary !== true && value.inLibrary !== false) {
    throw invalid('inLibrary must be true or absent');
  }
  return makeVariant({
    ...value,
    id: normId<VariantId>(value.id, 'variant id'),
    sceneId: normId<SceneId>(value.sceneId, 'sceneId'),
    name: normText(value.name, 'variant name'),
    lengthBars,
    newLayers: normNewLayers(value.newLayers),
    layers: normLayers(value.layers, lengthBars),
    inLibrary: value.inLibrary === true,
  });
}

function makeInstance(fields: {
  [extra: string]: unknown;
  id: InstanceId;
  orderKey: string;
  variantId: VariantId;
  label?: string;
  color?: string;
  altPicks?: Record<string, number>;
}): Instance {
  const instance: Instance = { id: fields.id, orderKey: fields.orderKey, variantId: fields.variantId };
  if (fields.label !== undefined) instance.label = fields.label;
  if (fields.color !== undefined) instance.color = fields.color;
  if (fields.altPicks !== undefined && Object.keys(fields.altPicks).length > 0) instance.altPicks = { ...fields.altPicks };
  return Object.assign(instance, extrasOf(fields, INSTANCE_KEYS));
}

function normOrderKey(value: unknown): string {
  if (!isValidOrderKey(value)) throw invalid(`invalid order key ${JSON.stringify(value)}`);
  return value;
}

function normInstance(value: unknown): Instance {
  if (!isRecord(value)) throw invalid('an instance must be an object');
  return makeInstance({
    ...value,
    id: normId<InstanceId>(value.id, 'instance id'),
    orderKey: normOrderKey(value.orderKey),
    variantId: normId<VariantId>(value.variantId, 'variantId'),
    label: normText(value.label, 'label'),
    color: normText(value.color, 'color'),
    altPicks: normAltPicks(value.altPicks),
  });
}

function variantInitOf(variant: Variant): VariantInit {
  const init: VariantInit = {
    variantId: variant.id,
    sceneId: variant.sceneId,
    lengthBars: variant.lengthBars,
    newLayers: variant.newLayers,
  };
  if (variant.name !== undefined) init.name = variant.name;
  if (Object.keys(variant.layers).length > 0) init.layers = variant.layers;
  if (variant.inLibrary) init.inLibrary = true;
  return Object.assign(init, extrasOf(variant, VARIANT_KEYS));
}

/**
 * A variant as a `newVariant` for an independent copy (no id, not in the
 * library), deep-copied — unknown fields included, so a copy loses nothing.
 */
export function copyVariantInit(variant: Variant): Omit<VariantInit, 'variantId'> {
  const init = variantInitOf(JSON.parse(JSON.stringify(variant)) as Variant) as Partial<VariantInit>;
  delete init.variantId;
  delete init.inLibrary;
  return init as Omit<VariantInit, 'variantId'>;
}

// ---------------------------------------------------------------------------
// Document helpers
// ---------------------------------------------------------------------------

/** An empty arrangement (no instances). */
export function emptyDoc(init: {
  arrangementId: ArrangementId;
  projectId: string;
  name: string;
}): ArrangementDoc {
  return {
    schema: ARRANGEMENT_SCHEMA,
    id: init.arrangementId,
    projectId: init.projectId,
    name: init.name,
    instances: {},
    variants: {},
  };
}

function referenceCount(doc: ArrangementDoc, variantId: VariantId): number {
  let n = 0;
  for (const instance of Object.values(doc.instances)) if (instance.variantId === variantId) n++;
  return n;
}

/** Delete `variantId` when nothing references it and it isn't in the library. */
function collect(doc: ArrangementDoc, variantId: VariantId): { doc: ArrangementDoc; removed: Variant | null } {
  const variant = doc.variants[variantId];
  if (!variant || variant.inLibrary || referenceCount(doc, variantId) > 0) return { doc, removed: null };
  return { doc: { ...doc, variants: withEntry(doc.variants, variantId, undefined) }, removed: variant };
}

function getInstance(doc: ArrangementDoc, id: unknown): Instance {
  const instanceId = normId<InstanceId>(id, 'instanceId');
  const instance = doc.instances[instanceId];
  if (!instance) throw new Drop('unknown_instance', instanceId);
  return instance;
}

function getVariant(doc: ArrangementDoc, id: unknown): Variant {
  const variantId = normId<VariantId>(id, 'variantId');
  const variant = doc.variants[variantId];
  if (!variant) throw new Drop('unknown_variant', variantId);
  return variant;
}

function putInstance(doc: ArrangementDoc, instance: Instance): ArrangementDoc {
  return { ...doc, instances: withEntry(doc.instances, instance.id, instance) };
}

function putVariant(doc: ArrangementDoc, variant: Variant): ArrangementDoc {
  return { ...doc, variants: withEntry(doc.variants, variant.id, variant) };
}

function putLane(doc: ArrangementDoc, variant: Variant, trackId: TrackId, lane: LayerLane | null): ArrangementDoc {
  return putVariant(doc, { ...variant, layers: withEntry(variant.layers, trackId, lane ?? undefined) });
}

/**
 * A layer's effective play state in a variant: its override, else the
 * default (home layer → `newLayers`, guest → 'off').
 */
export function resolveLayerPlay(
  variant: Variant,
  track: Pick<CatalogTrack, 'id' | 'homeSceneId'>
): { play: LayerPlay; home: boolean; explicit: boolean } {
  const home = track.homeSceneId === variant.sceneId;
  const override = variant.layers[track.id]?.play;
  if (override !== undefined) return { play: override, home, explicit: true };
  return { play: home ? variant.newLayers : 'off', home, explicit: false };
}

/** Per-bar on/off of a play state over `lengthBars` bars (masks fitted like a resize). */
export function barsOn(play: LayerPlay, lengthBars: number): boolean[] {
  if (play === 'on' || play === 'off') return new Array<boolean>(lengthBars).fill(play === 'on');
  return [...fitMask(play.mask, lengthBars)].map((c) => c === '1');
}

/** variantId → the instances playing it, in timeline order (≥ 2 = linked). */
export function variantUsage(doc: ArrangementDoc): Map<VariantId, InstanceId[]> {
  const usage = new Map<VariantId, InstanceId[]>();
  for (const instance of orderedInstances(doc)) {
    const list = usage.get(instance.variantId);
    if (list) list.push(instance.id);
    else usage.set(instance.variantId, [instance.id]);
  }
  return usage;
}

/**
 * Is a row audible (S-166)? Not muted, and — when any row is soloed — soloed
 * itself. Mute wins over solo. With a catalog, solos on rows it no longer has
 * don't count (a deleted track can't silence the rest).
 */
export function isTrackAudible(doc: ArrangementDoc, trackId: TrackId, catalog?: Pick<SceneCatalog, 'tracks'>): boolean {
  const states = doc.trackStates ?? {};
  const state = states[trackId];
  if (state?.muted) return false;
  const known = catalog ? new Set<string>(catalog.tracks.map((t) => t.id)) : null;
  const anySolo = Object.entries(states).some(([id, s]) => s.soloed && (!known || known.has(id)));
  return !anySolo || state?.soloed === true;
}

/** The catalog's rows that mute / solo silence (S-166), in catalog order. */
export function silentTracks(doc: ArrangementDoc, catalog: Pick<SceneCatalog, 'tracks'>): TrackId[] {
  if (!doc.trackStates) return [];
  return catalog.tracks.filter((t) => !isTrackAudible(doc, t.id, catalog)).map((t) => t.id);
}

/** Structural problems of a document read from storage or the wire ([] = valid). */
export function validateDoc(value: unknown): string[] {
  const problems: string[] = [];
  if (!isRecord(value)) return ['not an object'];
  if (value.schema !== ARRANGEMENT_SCHEMA) problems.push(`schema must be '${ARRANGEMENT_SCHEMA}'`);
  for (const field of ['id', 'projectId'] as const) {
    if (typeof value[field] !== 'string' || value[field] === '') problems.push(`${field} must be a non-empty string`);
  }
  if (typeof value.name !== 'string') problems.push('name must be a string');
  try {
    normTrackStates(value.trackStates);
  } catch (err) {
    problems.push(`trackStates: ${(err as Error).message}`);
  }
  try {
    normSceneGains(value.sceneGains);
  } catch (err) {
    problems.push(`sceneGains: ${(err as Error).message}`);
  }
  try {
    normLayout(value.layout);
  } catch (err) {
    problems.push(`layout: ${(err as Error).message}`);
  }
  try {
    normPickupBars(value.pickupBars);
  } catch (err) {
    problems.push((err as Error).message);
  }
  const variantIds = new Set<string>();
  if (!isRecord(value.variants)) {
    problems.push('variants must be an object');
  } else {
    for (const [key, raw] of Object.entries(value.variants)) {
      try {
        const variant = normVariant(raw);
        if (variant.id !== key) problems.push(`variant ${key}: id ${variant.id} doesn't match its key`);
        variantIds.add(key);
        const lanes = (raw as Record<string, unknown>).layers;
        if (isRecord(lanes)) {
          for (const [trackId, lane] of Object.entries(lanes)) {
            const mask = isRecord(lane) && isRecord(lane.play) ? lane.play.mask : undefined;
            if (typeof mask === 'string' && mask.length !== variant.lengthBars) {
              problems.push(`variant ${key}: layer ${trackId} mask is ${mask.length} bars, the variant ${variant.lengthBars}`);
            }
          }
        }
      } catch (err) {
        problems.push(`variant ${key}: ${(err as Error).message}`);
      }
    }
  }
  const referenced = new Set<string>();
  if (!isRecord(value.instances)) {
    problems.push('instances must be an object');
  } else {
    for (const [key, raw] of Object.entries(value.instances)) {
      try {
        const instance = normInstance(raw);
        if (instance.id !== key) problems.push(`instance ${key}: id ${instance.id} doesn't match its key`);
        if (!variantIds.has(instance.variantId)) {
          problems.push(`instance ${key}: unknown variant ${instance.variantId}`);
        }
        referenced.add(instance.variantId);
      } catch (err) {
        problems.push(`instance ${key}: ${(err as Error).message}`);
      }
    }
  }
  if (isRecord(value.variants)) {
    for (const [key, raw] of Object.entries(value.variants)) {
      if (isRecord(raw) && raw.inLibrary !== true && !referenced.has(key)) {
        problems.push(`variant ${key}: unreferenced and not in the library (should have been collected)`);
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// applyOps
// ---------------------------------------------------------------------------

interface Step {
  doc: ArrangementDoc | null;
  applied: Op;
  /** Ops that undo this one, in apply order. */
  inverse: Op[];
}

/**
 * Apply a batch of ops. Pure: `doc` is never mutated. Invalid ops are
 * skipped and reported in `dropped`; the rest apply in order.
 */
export function applyOps(
  doc: ArrangementDoc | null,
  ops: readonly Op[],
  ctx: ApplyContext = {}
): ApplyResult {
  const trackIds = ctx.catalog ? new Set<string>(ctx.catalog.tracks.map((t) => t.id)) : null;
  const sceneLoops = new Map<string, number>((ctx.catalog?.scenes ?? []).map((s) => [s.id, s.loopBars]));
  const env: Env = {
    requireTrack(trackId: TrackId): void {
      if (trackIds && !trackIds.has(trackId)) throw new Drop('unknown_track', trackId);
    },
    sceneLoopBars: (sceneId: SceneId) => sceneLoops.get(sceneId),
    requireScene(sceneId: SceneId): void {
      if (ctx.catalog && !sceneLoops.has(sceneId)) throw new Drop('unknown_scene', sceneId);
    },
  };

  let current = doc;
  const applied: Op[] = [];
  const inverses: Op[][] = [];
  const dropped: DroppedOp[] = [];
  ops.forEach((op, index) => {
    try {
      const step = applyOne(current, op, env);
      current = step.doc;
      applied.push(step.applied);
      inverses.push(step.inverse);
    } catch (err) {
      if (!(err instanceof Drop)) throw err;
      dropped.push(err.detail !== undefined ? { index, op, reason: err.reason, detail: err.detail } : { index, op, reason: err.reason });
    }
  });
  const inverse: Op[] = [];
  for (let i = inverses.length - 1; i >= 0; i--) inverse.push(...inverses[i]);
  return { doc: current, applied, inverse, dropped };
}

interface Env {
  requireTrack(trackId: TrackId): void;
  sceneLoopBars(sceneId: SceneId): number | undefined;
  /** With a catalog: a scene it doesn't know is dropped ('unknown_scene'). */
  requireScene(sceneId: SceneId): void;
}

function requireDoc(doc: ArrangementDoc | null): ArrangementDoc {
  if (!doc) throw new Drop('no_arrangement');
  return doc;
}

function applyOne(docIn: ArrangementDoc | null, op: Op, env: Env): Step {
  if (!isRecord(op) || typeof op.op !== 'string') throw invalid('an op must be an object with an `op` name');
  switch (op.op) {
    case 'create_arrangement': {
      if (docIn) throw new Drop('arrangement_exists', docIn.id);
      const id = normId<ArrangementId>(op.arrangementId, 'arrangementId');
      const projectId = normId<string>(op.projectId, 'projectId');
      if (typeof op.name !== 'string' || op.name.length > MAX_TEXT) throw invalid('name must be a string');
      const variants: Array<[VariantId, Variant]> = [];
      if (op.variants !== undefined) {
        if (!isRecord(op.variants)) throw invalid('variants must be an object');
        for (const raw of Object.values(op.variants)) {
          const variant = normVariant(raw);
          variants.push([variant.id, variant]);
        }
      }
      const variantIds = new Set<string>(variants.map(([vid]) => vid));
      const instances: Array<[InstanceId, Instance]> = [];
      if (op.instances !== undefined) {
        if (!isRecord(op.instances)) throw invalid('instances must be an object');
        for (const raw of Object.values(op.instances)) {
          const instance = normInstance(raw);
          if (!variantIds.has(instance.variantId)) throw new Drop('unknown_variant', instance.variantId);
          instances.push([instance.id, instance]);
        }
      }
      const doc: ArrangementDoc = {
        ...emptyDoc({ arrangementId: id, projectId, name: op.name }),
        instances: sortedRecord(instances),
        variants: sortedRecord(variants),
      };
      const trackStates = normTrackStates(op.trackStates);
      if (trackStates) doc.trackStates = trackStates;
      const sceneGains = normSceneGains(op.sceneGains);
      if (sceneGains) doc.sceneGains = sceneGains;
      const layout = normLayout(op.layout);
      if (layout) doc.layout = layout;
      const pickupBars = normPickupBars(op.pickupBars);
      if (pickupBars) doc.pickupBars = pickupBars;
      const applied: Op = { op: 'create_arrangement', arrangementId: id, projectId, name: op.name };
      if (instances.length > 0) applied.instances = doc.instances;
      if (variants.length > 0) applied.variants = doc.variants;
      if (trackStates) applied.trackStates = trackStates;
      if (sceneGains) applied.sceneGains = sceneGains;
      if (layout) applied.layout = layout;
      if (pickupBars) applied.pickupBars = pickupBars;
      return { doc, applied, inverse: [{ op: 'delete_arrangement', arrangementId: id }] };
    }

    case 'rename_arrangement': {
      const doc = requireDoc(docIn);
      if (op.arrangementId !== doc.id) throw new Drop('wrong_arrangement', String(op.arrangementId));
      if (typeof op.name !== 'string' || op.name.length > MAX_TEXT) throw invalid('name must be a string');
      return {
        doc: { ...doc, name: op.name },
        applied: { op: 'rename_arrangement', arrangementId: doc.id, name: op.name },
        inverse: [{ op: 'rename_arrangement', arrangementId: doc.id, name: doc.name }],
      };
    }

    case 'delete_arrangement': {
      const doc = requireDoc(docIn);
      if (op.arrangementId !== doc.id) throw new Drop('wrong_arrangement', String(op.arrangementId));
      const restore: Op = { op: 'create_arrangement', arrangementId: doc.id, projectId: doc.projectId, name: doc.name };
      if (Object.keys(doc.instances).length > 0) restore.instances = doc.instances;
      if (Object.keys(doc.variants).length > 0) restore.variants = doc.variants;
      if (doc.trackStates && Object.keys(doc.trackStates).length > 0) restore.trackStates = doc.trackStates;
      if (doc.sceneGains && Object.keys(doc.sceneGains).length > 0) restore.sceneGains = doc.sceneGains;
      if (doc.layout) restore.layout = doc.layout;
      if (doc.pickupBars) restore.pickupBars = doc.pickupBars;
      return { doc: null, applied: { op: 'delete_arrangement', arrangementId: doc.id }, inverse: [restore] };
    }

    case 'insert_instance': {
      let doc = requireDoc(docIn);
      const instanceId = normId<InstanceId>(op.instanceId, 'instanceId');
      if (doc.instances[instanceId]) throw new Drop('instance_exists', instanceId);
      const orderKey = normOrderKey(op.orderKey);
      const label = normText(op.label, 'label');
      const color = normText(op.color, 'color');
      const altPicks = normAltPicks(op.altPicks);
      if ((op.variantId === undefined) === (op.newVariant === undefined)) {
        throw invalid('insert_instance needs exactly one of variantId or newVariant');
      }
      const inverse: Op[] = [{ op: 'delete_instance', instanceId }];
      let applied: Op;
      let variantId: VariantId;
      if (op.variantId !== undefined) {
        variantId = getVariant(doc, op.variantId).id;
        applied = { op: 'insert_instance', instanceId, orderKey, variantId };
      } else {
        const init = op.newVariant;
        if (!isRecord(init)) throw invalid('newVariant must be an object');
        variantId = normId<VariantId>(init.variantId, 'newVariant.variantId');
        if (doc.variants[variantId]) throw new Drop('variant_exists', variantId);
        const sceneId = normId<SceneId>(init.sceneId, 'newVariant.sceneId');
        const length = init.lengthBars ?? env.sceneLoopBars(sceneId);
        if (length === undefined) throw new Drop('unknown_scene', `${sceneId}: no lengthBars and no catalog loop length`);
        if (init.inLibrary !== undefined && init.inLibrary !== true) throw invalid('newVariant.inLibrary must be true or absent');
        const lengthBars = normLength(length);
        const variant = makeVariant({
          ...extrasOf(init, VARIANT_INIT_KEYS),
          id: variantId,
          sceneId,
          name: normText(init.name, 'newVariant.name'),
          lengthBars,
          newLayers: init.newLayers === undefined ? 'on' : normNewLayers(init.newLayers),
          layers: normLayers(init.layers, lengthBars),
          inLibrary: init.inLibrary === true,
        });
        doc = putVariant(doc, variant);
        applied = { op: 'insert_instance', instanceId, orderKey, newVariant: variantInitOf(variant) };
        if (variant.inLibrary) inverse.push({ op: 'delete_variant', variantId });
      }
      if (label !== undefined) applied.label = label;
      if (color !== undefined) applied.color = color;
      if (altPicks) applied.altPicks = altPicks;
      if (op.extra !== undefined && op.extra !== null && !isRecord(op.extra)) throw invalid('extra must be an object');
      const extra = isRecord(op.extra) ? extrasOf(op.extra, INSTANCE_KEYS) : {};
      if (Object.keys(extra).length > 0) applied.extra = extra;
      doc = putInstance(doc, makeInstance({ ...extra, id: instanceId, orderKey, variantId, label, color, altPicks }));
      return { doc, applied, inverse };
    }

    case 'move_instance': {
      const doc = requireDoc(docIn);
      const instance = getInstance(doc, op.instanceId);
      const orderKey = normOrderKey(op.orderKey);
      return {
        doc: putInstance(doc, { ...instance, orderKey }),
        applied: { op: 'move_instance', instanceId: instance.id, orderKey },
        inverse: [{ op: 'move_instance', instanceId: instance.id, orderKey: instance.orderKey }],
      };
    }

    case 'delete_instance': {
      const before = requireDoc(docIn);
      const instance = getInstance(before, op.instanceId);
      const { doc, removed } = collect(
        { ...before, instances: withEntry(before.instances, instance.id, undefined) },
        instance.variantId
      );
      const restore: Op = removed
        ? { op: 'insert_instance', instanceId: instance.id, orderKey: instance.orderKey, newVariant: variantInitOf(removed) }
        : { op: 'insert_instance', instanceId: instance.id, orderKey: instance.orderKey, variantId: instance.variantId };
      if (instance.label !== undefined) restore.label = instance.label;
      if (instance.color !== undefined) restore.color = instance.color;
      if (instance.altPicks) restore.altPicks = instance.altPicks;
      const extra = extrasOf(instance, INSTANCE_KEYS);
      if (Object.keys(extra).length > 0) restore.extra = extra;
      return { doc, applied: { op: 'delete_instance', instanceId: instance.id }, inverse: [restore] };
    }

    case 'duplicate_instance': {
      let doc = requireDoc(docIn);
      const source = getInstance(doc, op.sourceInstanceId);
      const newInstanceId = normId<InstanceId>(op.newInstanceId, 'newInstanceId');
      if (doc.instances[newInstanceId]) throw new Drop('instance_exists', newInstanceId);
      const orderKey = normOrderKey(op.orderKey);
      if (typeof op.linked !== 'boolean') throw invalid('linked must be true or false');
      let variantId = source.variantId;
      const applied: Op = {
        op: 'duplicate_instance',
        sourceInstanceId: source.id,
        newInstanceId,
        orderKey,
        linked: op.linked,
      };
      if (!op.linked) {
        variantId = normId<VariantId>(op.newVariantId, 'newVariantId (an independent copy needs one)');
        if (doc.variants[variantId]) throw new Drop('variant_exists', variantId);
        const original = doc.variants[source.variantId];
        doc = putVariant(doc, makeVariant({ ...original, id: variantId, inLibrary: false }));
        applied.newVariantId = variantId;
      }
      doc = putInstance(doc, makeInstance({ ...source, id: newInstanceId, orderKey, variantId }));
      return { doc, applied, inverse: [{ op: 'delete_instance', instanceId: newInstanceId }] };
    }

    case 'make_unique': {
      let doc = requireDoc(docIn);
      const instance = getInstance(doc, op.instanceId);
      const newVariantId = normId<VariantId>(op.newVariantId, 'newVariantId');
      if (doc.variants[newVariantId]) throw new Drop('variant_exists', newVariantId);
      const original = doc.variants[instance.variantId];
      doc = putVariant(doc, makeVariant({ ...original, id: newVariantId, inLibrary: false }));
      doc = putInstance(doc, { ...instance, variantId: newVariantId });
      const { doc: collected, removed } = collect(doc, instance.variantId);
      const inverse: Op[] = removed ? [{ op: 'put_variant', variant: removed }] : [];
      inverse.push({ op: 'set_instance_variant', instanceId: instance.id, variantId: instance.variantId });
      return { doc: collected, applied: { op: 'make_unique', instanceId: instance.id, newVariantId }, inverse };
    }

    case 'set_instance_variant': {
      const before = requireDoc(docIn);
      const instance = getInstance(before, op.instanceId);
      const target = getVariant(before, op.variantId);
      const applied: Op = { op: 'set_instance_variant', instanceId: instance.id, variantId: target.id };
      if (target.id === instance.variantId) return { doc: before, applied, inverse: [] };
      const { doc, removed } = collect(putInstance(before, { ...instance, variantId: target.id }), instance.variantId);
      const inverse: Op[] = removed ? [{ op: 'put_variant', variant: removed }] : [];
      inverse.push({ op: 'set_instance_variant', instanceId: instance.id, variantId: instance.variantId });
      return { doc, applied, inverse };
    }

    case 'set_instance_alt_pick': {
      const doc = requireDoc(docIn);
      const instance = getInstance(doc, op.instanceId);
      const groupId = normId<string>(op.groupId, 'groupId');
      const order = op.order === null || op.order === undefined ? null : normAltOrder(op.order, 'order');
      const before = instance.altPicks?.[groupId] ?? null;
      const applied: Op = { op: 'set_instance_alt_pick', instanceId: instance.id, groupId, order };
      if (before === order) return { doc, applied, inverse: [] };
      const picks = { ...(instance.altPicks ?? {}) };
      if (order === null) delete picks[groupId];
      else picks[groupId] = order;
      const altPicks = Object.keys(picks).length > 0 ? sortedRecord(Object.entries(picks)) : undefined;
      const next = makeInstance({ ...instance, altPicks });
      if (!altPicks) delete next.altPicks;
      return { doc: putInstance(doc, next), applied, inverse: [{ op: 'set_instance_alt_pick', instanceId: instance.id, groupId, order: before }] };
    }

    case 'set_instance_label':
    case 'set_instance_color': {
      const doc = requireDoc(docIn);
      const instance = getInstance(doc, op.instanceId);
      const field = op.op === 'set_instance_label' ? 'label' : 'color';
      const raw = op.op === 'set_instance_label' ? op.label : op.color;
      const value = normText(raw, field);
      const next: Instance = makeInstance({ ...instance, [field]: value });
      const prev = instance[field] ?? null;
      return op.op === 'set_instance_label'
        ? {
            doc: putInstance(doc, next),
            applied: { op: 'set_instance_label', instanceId: instance.id, label: value ?? null },
            inverse: [{ op: 'set_instance_label', instanceId: instance.id, label: prev }],
          }
        : {
            doc: putInstance(doc, next),
            applied: { op: 'set_instance_color', instanceId: instance.id, color: value ?? null },
            inverse: [{ op: 'set_instance_color', instanceId: instance.id, color: prev }],
          };
    }

    case 'set_variant_length': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const lengthBars = normLength(op.lengthBars);
      const restores: Op[] = [];
      const lanes: Array<[TrackId, LayerLane]> = [];
      const subRestores: Op[] = [];
      for (const [trackId, lane] of Object.entries(variant.layers) as Array<[TrackId, LayerLane]>) {
        // Sub-bar detail past the new end goes with the bars (S-373); the undo puts it back.
        const subBar = lane.subBar ? normSubBar(lane.subBar, lengthBars) : undefined;
        const fitted = lane.play === undefined || typeof lane.play === 'string' ? lane.play : normPlay(lane.play, lengthBars);
        let next: LayerLane = fitted === lane.play ? lane : { ...lane, play: fitted };
        if (lane.subBar) {
          const kept = fitSubBar(subBar, fitted);
          if (canonicalJson(kept ?? null) !== canonicalJson(lane.subBar)) {
            next = { ...next };
            if (kept) next.subBar = kept;
            else delete next.subBar;
            subRestores.push({ op: 'set_layer_sub_bar', variantId: variant.id, trackId, subBar: JSON.parse(JSON.stringify(lane.subBar)) });
          }
        }
        // Clip entries past the new end go with the bars (S-381); the undo puts each back.
        if (lane.clips) {
          const kept = lane.clips.filter((c) => clipPointFits(c, lengthBars));
          if (kept.length !== lane.clips.length) {
            next = { ...next };
            if (kept.length > 0) next.clips = kept;
            else delete next.clips;
            for (const c of lane.clips) {
              if (clipPointFits(c, lengthBars)) continue;
              const restore: Op = { op: 'set_clip_fade', variantId: variant.id, trackId, bar: c.bar, atBeats: c.atBeats };
              for (const f of ['fadeInBeats', 'fadeOutBeats', 'fadeInCurve', 'fadeOutCurve'] as const) if (c[f] !== undefined) (restore as unknown as Record<string, unknown>)[f] = c[f];
              if (Object.keys(restore).length > 5) subRestores.push(restore);
              if (c.gainDb !== undefined) subRestores.push({ op: 'set_clip_gain', variantId: variant.id, trackId, bar: c.bar, atBeats: c.atBeats, gainDb: c.gainDb });
            }
          }
        }
        lanes.push([trackId, next]);
        if (lane.play !== undefined && typeof lane.play !== 'string' && !samePlay(fitted, lane.play)) {
          restores.push({ op: 'set_layer_play', variantId: variant.id, trackId, play: clonePlay(lane.play) });
        }
      }
      restores.push(...subRestores);
      return {
        doc: putVariant(doc, { ...variant, lengthBars, layers: sortedRecord(lanes) }),
        applied: { op: 'set_variant_length', variantId: variant.id, lengthBars },
        inverse: [{ op: 'set_variant_length', variantId: variant.id, lengthBars: variant.lengthBars }, ...restores],
      };
    }

    case 'set_variant_new_layers': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const newLayers = normNewLayers(op.newLayers);
      return {
        doc: putVariant(doc, { ...variant, newLayers }),
        applied: { op: 'set_variant_new_layers', variantId: variant.id, newLayers },
        inverse: [{ op: 'set_variant_new_layers', variantId: variant.id, newLayers: variant.newLayers }],
      };
    }

    case 'save_variant_to_library': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const name = op.name === undefined ? variant.name : normText(op.name, 'name');
      const applied: Op = { op: 'save_variant_to_library', variantId: variant.id };
      if (op.name !== undefined && name !== undefined) applied.name = name;
      const inverse: Op[] = [];
      if (name !== variant.name) inverse.push({ op: 'rename_variant', variantId: variant.id, name: variant.name ?? null });
      if (!variant.inLibrary) inverse.push({ op: 'remove_variant_from_library', variantId: variant.id });
      return { doc: putVariant(doc, makeVariant({ ...variant, name, inLibrary: true })), applied, inverse };
    }

    case 'remove_variant_from_library': {
      const before = requireDoc(docIn);
      const variant = getVariant(before, op.variantId);
      const applied: Op = { op: 'remove_variant_from_library', variantId: variant.id };
      if (!variant.inLibrary) return { doc: before, applied, inverse: [] };
      const { doc, removed } = collect(putVariant(before, makeVariant({ ...variant, inLibrary: false })), variant.id);
      const inverse: Op[] = removed
        ? [{ op: 'put_variant', variant }]
        : [{ op: 'save_variant_to_library', variantId: variant.id }];
      return { doc, applied, inverse };
    }

    case 'rename_variant': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const name = normText(op.name, 'name');
      return {
        doc: putVariant(doc, makeVariant({ ...variant, name })),
        applied: { op: 'rename_variant', variantId: variant.id, name: name ?? null },
        inverse: [{ op: 'rename_variant', variantId: variant.id, name: variant.name ?? null }],
      };
    }

    case 'put_variant': {
      const doc = requireDoc(docIn);
      const variant = normVariant(op.variant);
      const prev = doc.variants[variant.id];
      return {
        doc: putVariant(doc, variant),
        applied: { op: 'put_variant', variant },
        inverse: prev ? [{ op: 'put_variant', variant: prev }] : [{ op: 'delete_variant', variantId: variant.id }],
      };
    }

    case 'delete_variant': {
      const doc = requireDoc(docIn);
      const variantId = normId<VariantId>(op.variantId, 'variantId');
      const applied: Op = { op: 'delete_variant', variantId };
      const variant = doc.variants[variantId];
      if (!variant) return { doc, applied, inverse: [] }; // idempotent
      if (referenceCount(doc, variantId) > 0) throw new Drop('variant_in_use', variantId);
      return {
        doc: { ...doc, variants: withEntry(doc.variants, variantId, undefined) },
        applied,
        inverse: [{ op: 'put_variant', variant }],
      };
    }

    case 'set_layer_play': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const lane = variant.layers[trackId];
      let play: LayerPlay | undefined;
      if (op.play !== null && op.play !== undefined) {
        env.requireTrack(trackId);
        play = normPlay(op.play, variant.lengthBars);
      }
      const next = makeLane({ ...lane, play });
      const inverse: Op[] = [{ op: 'set_layer_play', variantId: variant.id, trackId, play: lane?.play ? clonePlay(lane.play) : null }];
      // Sub-bar play under a bar it turned off is dropped (S-373): the undo puts it back.
      if (lane?.subBar && canonicalJson(next?.subBar ?? null) !== canonicalJson(lane.subBar)) {
        inverse.push({ op: 'set_layer_sub_bar', variantId: variant.id, trackId, subBar: JSON.parse(JSON.stringify(lane.subBar)) });
      }
      return {
        doc: putLane(doc, variant, trackId, next),
        applied: { op: 'set_layer_play', variantId: variant.id, trackId, play: play ?? null },
        inverse,
      };
    }

    case 'set_layer_fade': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const lane = variant.layers[trackId];
      const hasIn = op.fadeInBeats !== undefined;
      const hasOut = op.fadeOutBeats !== undefined;
      // The shapes (contract 0.6.0): absent = unchanged, null = the default.
      const hasInCurve = op.fadeInCurve !== undefined;
      const hasOutCurve = op.fadeOutCurve !== undefined;
      if (!hasIn && !hasOut && !hasInCurve && !hasOutCurve) throw invalid('set_layer_fade needs a fade length or shape');
      const fadeIn = hasIn ? normFade(op.fadeInBeats, 'fadeInBeats') : lane?.fadeInBeats;
      const fadeOut = hasOut ? normFade(op.fadeOutBeats, 'fadeOutBeats') : lane?.fadeOutBeats;
      const inCurve = hasInCurve ? normFadeCurve(op.fadeInCurve, 'fadeInCurve') : lane?.fadeInCurve;
      const outCurve = hasOutCurve ? normFadeCurve(op.fadeOutCurve, 'fadeOutCurve') : lane?.fadeOutCurve;
      if ((hasIn && fadeIn !== undefined) || (hasOut && fadeOut !== undefined) || (hasInCurve && inCurve) || (hasOutCurve && outCurve)) {
        env.requireTrack(trackId);
      }
      const applied: Op = { op: 'set_layer_fade', variantId: variant.id, trackId };
      const inverse: Op = { op: 'set_layer_fade', variantId: variant.id, trackId };
      if (hasIn) {
        applied.fadeInBeats = fadeIn ?? null;
        inverse.fadeInBeats = lane?.fadeInBeats ?? null;
      }
      if (hasOut) {
        applied.fadeOutBeats = fadeOut ?? null;
        inverse.fadeOutBeats = lane?.fadeOutBeats ?? null;
      }
      if (hasInCurve) {
        applied.fadeInCurve = inCurve ?? null;
        inverse.fadeInCurve = lane?.fadeInCurve ?? null;
      }
      if (hasOutCurve) {
        applied.fadeOutCurve = outCurve ?? null;
        inverse.fadeOutCurve = lane?.fadeOutCurve ?? null;
      }
      // A shape a newer peer stored, which no op may name (S-381): the undo puts the whole lane back instead.
      const unknownShape = (hasInCurve && !knownCurve(lane?.fadeInCurve)) || (hasOutCurve && !knownCurve(lane?.fadeOutCurve));
      return {
        doc: putLane(
          doc,
          variant,
          trackId,
          makeLane({ ...lane, fadeInBeats: fadeIn, fadeOutBeats: fadeOut, fadeInCurve: inCurve, fadeOutCurve: outCurve })
        ),
        applied,
        inverse: [unknownShape ? { op: 'put_layer', variantId: variant.id, trackId, lane: lane ?? null } : inverse],
      };
    }

    case 'set_clip_fade': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const lane = variant.layers[trackId];
      const bar = normWholeBar(op.bar, 'bar');
      const atBeats = normClipAt(op.atBeats, 'atBeats');
      if (!clipPointFits({ bar, atBeats }, variant.lengthBars)) throw invalid(`${bar}+${atBeats} is past the variant's end (${variant.lengthBars} bars)`);
      const fields = ['fadeInBeats', 'fadeOutBeats', 'fadeInCurve', 'fadeOutCurve'] as const;
      if (!fields.some((f) => op[f] !== undefined)) throw invalid('set_clip_fade needs a fade length or shape');
      const list = lane?.clips ?? [];
      const index = list.findIndex((c) => c.bar === bar && c.atBeats === atBeats);
      const before: ClipSettings | undefined = index >= 0 ? list[index] : undefined;
      const next: ClipSettings = before ? { ...before } : { bar, atBeats };
      const applied: Op = { op: 'set_clip_fade', variantId: variant.id, trackId, bar, atBeats };
      const inverse: Op = { op: 'set_clip_fade', variantId: variant.id, trackId, bar, atBeats };
      for (const f of fields) {
        if (op[f] === undefined) continue;
        const value = f === 'fadeInBeats' || f === 'fadeOutBeats' ? normClipFade(op[f], f) : op[f] === null ? undefined : normClipCurve(op[f], f);
        if (value === undefined) delete next[f];
        else (next as unknown as Record<string, unknown>)[f] = value;
        (applied as unknown as Record<string, unknown>)[f] = value ?? null;
        (inverse as unknown as Record<string, unknown>)[f] = before?.[f] ?? null;
      }
      if (clipHasSettings(next)) env.requireTrack(trackId);
      const clips = list.filter((_, i) => i !== index);
      if (clipHasSettings(next)) clips.push(next);
      clips.sort((a, b) => a.bar - b.bar || a.atBeats - b.atBeats);
      if (clips.length > MAX_LANE_CLIPS) throw invalid(`at most ${MAX_LANE_CLIPS} clip entries on one lane`);
      if (canonicalJson(before ?? null) === canonicalJson(clipHasSettings(next) ? next : null)) return { doc, applied, inverse: [] };
      // A shape a newer peer stored, which no op may name: the undo puts the whole lane back instead.
      const unknownShape = !knownCurve(before?.fadeInCurve) || !knownCurve(before?.fadeOutCurve);
      return {
        doc: putLane(doc, variant, trackId, makeLane({ ...lane, clips })),
        applied,
        inverse: [unknownShape ? { op: 'put_layer', variantId: variant.id, trackId, lane: lane ?? null } : inverse],
      };
    }

    case 'set_clip_gain': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const lane = variant.layers[trackId];
      const bar = normWholeBar(op.bar, 'bar');
      const atBeats = normClipAt(op.atBeats, 'atBeats');
      if (!clipPointFits({ bar, atBeats }, variant.lengthBars)) throw invalid(`${bar}+${atBeats} is past the variant's end (${variant.lengthBars} bars)`);
      if (op.gainDb === undefined) throw invalid('set_clip_gain needs gainDb (null clears it)');
      const gainDb = normClipGain(op.gainDb, 'gainDb');
      const list = lane?.clips ?? [];
      const index = list.findIndex((c) => c.bar === bar && c.atBeats === atBeats);
      const before: ClipSettings | undefined = index >= 0 ? list[index] : undefined;
      const next: ClipSettings = before ? { ...before } : { bar, atBeats };
      if (gainDb === undefined) delete next.gainDb;
      else next.gainDb = gainDb;
      const applied: Op = { op: 'set_clip_gain', variantId: variant.id, trackId, bar, atBeats, gainDb: gainDb ?? null };
      const inverse: Op = { op: 'set_clip_gain', variantId: variant.id, trackId, bar, atBeats, gainDb: before?.gainDb ?? null };
      if (clipHasSettings(next)) env.requireTrack(trackId);
      const clips = list.filter((_, i) => i !== index);
      if (clipHasSettings(next)) clips.push(next);
      clips.sort((a, b) => a.bar - b.bar || a.atBeats - b.atBeats);
      if (clips.length > MAX_LANE_CLIPS) throw invalid(`at most ${MAX_LANE_CLIPS} clip entries on one lane`);
      if (canonicalJson(before ?? null) === canonicalJson(clipHasSettings(next) ? next : null)) return { doc, applied, inverse: [] };
      return { doc: putLane(doc, variant, trackId, makeLane({ ...lane, clips })), applied, inverse: [inverse] };
    }

    case 'set_layer_gain': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const lane = variant.layers[trackId];
      const gainDb = normGain(op.gainDb);
      if (gainDb !== undefined) env.requireTrack(trackId);
      return {
        doc: putLane(doc, variant, trackId, makeLane({ ...lane, gainDb })),
        applied: { op: 'set_layer_gain', variantId: variant.id, trackId, gainDb: gainDb ?? null },
        inverse: [{ op: 'set_layer_gain', variantId: variant.id, trackId, gainDb: lane?.gainDb ?? null }],
      };
    }

    case 'set_track_mute':
    case 'set_track_solo': {
      const doc = requireDoc(docIn);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const flag = op.op === 'set_track_mute' ? 'muted' : 'soloed';
      const value = (op as unknown as Record<string, unknown>)[flag];
      if (typeof value !== 'boolean') throw invalid(`${flag} must be true or false`);
      if (value) env.requireTrack(trackId);
      const before = doc.trackStates?.[trackId];
      const was = before?.[flag] === true;
      const state = makeTrackState({ ...before, [flag]: value });
      const make = (v: boolean): Op =>
        op.op === 'set_track_mute' ? { op: 'set_track_mute', trackId, muted: v } : { op: 'set_track_solo', trackId, soloed: v };
      const applied = make(value);
      const inverse = make(was);
      return { doc: was === value ? doc : putTrackState(doc, trackId, state), applied, inverse: was === value ? [] : [inverse] };
    }

    case 'set_scene_gain': {
      const doc = requireDoc(docIn);
      const sceneId = normId<SceneId>(op.sceneId, 'sceneId');
      const gain = op.gain === null || op.gain === undefined ? null : normSceneGain(op.gain);
      if (gain) env.requireScene(sceneId);
      const before = doc.sceneGains?.[sceneId] ?? null;
      const applied: Op = { op: 'set_scene_gain', sceneId, gain };
      if (canonicalJson(before) === canonicalJson(gain)) return { doc, applied, inverse: [] };
      return { doc: putSceneGain(doc, sceneId, gain), applied, inverse: [{ op: 'set_scene_gain', sceneId, gain: before }] };
    }

    case 'set_pickup_bars': {
      const doc = requireDoc(docIn);
      const pickupBars = normPickupBars(op.pickupBars) ?? null;
      const before = doc.pickupBars ?? null;
      const applied: Op = { op: 'set_pickup_bars', pickupBars };
      if (before === pickupBars) return { doc, applied, inverse: [] };
      const next: ArrangementDoc = { ...doc };
      if (pickupBars) next.pickupBars = pickupBars;
      else delete next.pickupBars;
      return { doc: next, applied, inverse: [{ op: 'set_pickup_bars', pickupBars: before }] };
    }

    case 'set_scene_order': {
      const doc = requireDoc(docIn);
      const order = normOrder<SceneId>(op.order, 'order');
      const before = doc.layout?.sceneOrder ?? null;
      const applied: Op = { op: 'set_scene_order', order };
      if (canonicalJson(before) === canonicalJson(order)) return { doc, applied, inverse: [] };
      const layout: ArrangementLayout = { ...doc.layout };
      if (order) layout.sceneOrder = order;
      else delete layout.sceneOrder;
      return { doc: putLayout(doc, layout), applied, inverse: [{ op: 'set_scene_order', order: before }] };
    }

    case 'set_track_order': {
      const doc = requireDoc(docIn);
      const sceneId = normId<SceneId>(op.sceneId, 'sceneId');
      const order = normOrder<TrackId>(op.order, 'order');
      if (order) env.requireScene(sceneId);
      const before = doc.layout?.trackOrder?.[sceneId] ?? null;
      const applied: Op = { op: 'set_track_order', sceneId, order };
      if (canonicalJson(before) === canonicalJson(order)) return { doc, applied, inverse: [] };
      const lists = { ...(doc.layout?.trackOrder ?? {}) } as Record<SceneId, TrackId[]>;
      if (order) lists[sceneId] = order;
      else delete lists[sceneId];
      const layout: ArrangementLayout = { ...doc.layout, trackOrder: lists };
      return { doc: putLayout(doc, layout), applied, inverse: [{ op: 'set_track_order', sceneId, order: before }] };
    }

    case 'set_layer_splits': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const lane = variant.layers[trackId];
      const splits = normSplits(op.splits);
      if (splits !== undefined) env.requireTrack(trackId);
      return {
        doc: putLane(doc, variant, trackId, makeLane({ ...lane, splits })),
        applied: { op: 'set_layer_splits', variantId: variant.id, trackId, splits: splits ?? null },
        inverse: [{ op: 'set_layer_splits', variantId: variant.id, trackId, splits: lane?.splits ?? null }],
      };
    }

    case 'set_layer_sub_bar': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const lane = variant.layers[trackId];
      const given = normSubBar(op.subBar, variant.lengthBars);
      if (given !== undefined) env.requireTrack(trackId);
      const next = makeLane({ ...lane, subBar: given });
      const subBar = next?.subBar;
      return {
        doc: putLane(doc, variant, trackId, next),
        applied: { op: 'set_layer_sub_bar', variantId: variant.id, trackId, subBar: subBar ? JSON.parse(JSON.stringify(subBar)) : null },
        inverse: [{ op: 'set_layer_sub_bar', variantId: variant.id, trackId, subBar: lane?.subBar ? JSON.parse(JSON.stringify(lane.subBar)) : null }],
      };
    }

    case 'set_layer_gain_envelope': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const lane = variant.layers[trackId];
      const points = normGainEnvelope(op.points);
      if (points !== undefined) env.requireTrack(trackId);
      return {
        doc: putLane(doc, variant, trackId, makeLane({ ...lane, gainEnvelope: points })),
        applied: { op: 'set_layer_gain_envelope', variantId: variant.id, trackId, points: points ?? null },
        inverse: [{ op: 'set_layer_gain_envelope', variantId: variant.id, trackId, points: lane?.gainEnvelope ?? null }],
      };
    }

    case 'set_layer_phase': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const lane = variant.layers[trackId];
      const phase = normPhase(op.phase);
      // offsetBeats absent: unchanged (old op logs replay byte-identically).
      const withOffset = op.offsetBeats !== undefined;
      const offset = withOffset ? normPhaseOffset(op.offsetBeats) : lane?.phaseOffsetBeats;
      // segments absent: unchanged (S-098).
      const withSegments = op.segments !== undefined;
      const segments = withSegments ? normPhaseSegments(op.segments) : lane?.phaseSegments;
      if (phase !== undefined || offset !== undefined || segments !== undefined) env.requireTrack(trackId);
      const applied: Op = { op: 'set_layer_phase', variantId: variant.id, trackId, phase: phase ?? null };
      const inverse: Op = { op: 'set_layer_phase', variantId: variant.id, trackId, phase: lane?.phase ?? null };
      if (withOffset) {
        applied.offsetBeats = offset ?? null;
        inverse.offsetBeats = lane?.phaseOffsetBeats ?? null;
      }
      if (withSegments) {
        applied.segments = segments ?? null;
        inverse.segments = lane?.phaseSegments ?? null;
      }
      return {
        doc: putLane(doc, variant, trackId, makeLane({ ...lane, phase, phaseOffsetBeats: offset, phaseSegments: segments })),
        applied,
        inverse: [inverse],
      };
    }

    case 'clear_layer': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const lane = variant.layers[trackId];
      const applied: Op = { op: 'clear_layer', variantId: variant.id, trackId };
      if (!lane) return { doc, applied, inverse: [] };
      return {
        doc: putLane(doc, variant, trackId, null),
        applied,
        inverse: [{ op: 'put_layer', variantId: variant.id, trackId, lane }],
      };
    }

    case 'put_layer': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const prev = variant.layers[trackId] ?? null;
      const lane = op.lane === null || op.lane === undefined ? null : normLane(op.lane, variant.lengthBars);
      if (lane) env.requireTrack(trackId);
      return {
        doc: putLane(doc, variant, trackId, lane),
        applied: { op: 'put_layer', variantId: variant.id, trackId, lane },
        inverse: [{ op: 'put_layer', variantId: variant.id, trackId, lane: prev }],
      };
    }

    case 'set_treatment': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      env.requireTrack(trackId);
      const treatment = normTreatment(op.treatment);
      const lane = variant.layers[trackId];
      const list = lane?.treatments ?? [];
      const prev = list.find((t) => t.id === treatment.id);
      const treatments = [...list.filter((t) => t.id !== treatment.id), treatment];
      return {
        doc: putLane(doc, variant, trackId, makeLane({ ...lane, treatments })),
        applied: { op: 'set_treatment', variantId: variant.id, trackId, treatment },
        inverse: [
          prev
            ? { op: 'set_treatment', variantId: variant.id, trackId, treatment: prev }
            : { op: 'clear_treatment', variantId: variant.id, trackId, treatmentId: treatment.id },
        ],
      };
    }

    case 'clear_treatment': {
      const doc = requireDoc(docIn);
      const variant = getVariant(doc, op.variantId);
      const trackId = normId<TrackId>(op.trackId, 'trackId');
      const treatmentId = normId<string>(op.treatmentId, 'treatmentId');
      const lane = variant.layers[trackId];
      const prev = lane?.treatments?.find((t) => t.id === treatmentId);
      const applied: Op = { op: 'clear_treatment', variantId: variant.id, trackId, treatmentId };
      if (!lane || !prev) return { doc, applied, inverse: [] };
      const treatments = lane.treatments!.filter((t) => t.id !== treatmentId);
      return {
        doc: putLane(doc, variant, trackId, makeLane({ ...lane, treatments })),
        applied,
        inverse: [{ op: 'set_treatment', variantId: variant.id, trackId, treatment: prev }],
      };
    }

    default:
      throw invalid(`unknown op ${JSON.stringify((op as { op: unknown }).op)}`);
  }
}
