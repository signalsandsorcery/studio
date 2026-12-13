/**
 * The editor's view model: everything the timeline draws and hit-tests,
 * derived from (doc, catalog) with the contract's own rules — nothing here
 * decides what plays differently from `lowerLiteral`. Pure; rebuilt only when
 * the document or the catalog change.
 *
 * Horizontal axis: quarter-note beats (time-proportional, so mixed meters
 * draw at their real length and a playhead moves linearly). Vertical axis:
 * lane rows grouped by home scene (collapsible), see `buildRowLayout`.
 */
import {
  barsOn,
  clipFadeIn,
  clipFadeOut,
  clipGain,
  clipStartsIn,
  clipStartsQn,
  laneSpanQn,
  onIntervals,
  wrapPhase,
  silentTracks,
  defaultInstanceLabel,
  sceneCounts,
  jsRound,
  lowerLiteral,
  MISSING_SCENE_METER,
  altChoice,
  orderedInstances,
  orderedScenes,
  orderedTracks,
  qnPerBar,
  resolveLayerPlay,
  sceneLetter,
  treatmentBars,
  TREATMENT_SPECS,
  isTreatmentType,
  variantUsage,
  type ArrangementDoc,
  type CatalogScene,
  type CatalogTrack,
  type InstanceId,
  type LayerLane,
  type PhaseJump,
  type SceneCatalog,
  type SceneId,
  type TrackId,
  type Treatment,
  type TreatmentSpec,
  type Variant,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

/** One instance as the timeline lays it out. */
export interface TimelineInstance {
  id: InstanceId;
  variantId: VariantId;
  variant: Variant;
  /** Position in timeline order. */
  index: number;
  sceneId: SceneId;
  scene: CatalogScene | null;
  /** The host scene is not in the catalog: kept, silent. */
  missing: boolean;
  label: string;
  handle: string;
  color?: string;
  /** Other instances share this variant (link badge). */
  linked: boolean;
  /** 1-based absolute bar of the downbeat. */
  startBar: number;
  lengthBars: number;
  startBeat: number;
  lengthBeats: number;
  /** Quarter notes per bar (the host scene's meter). */
  qpb: number;
  meter: string;
  /** The host scene's loop length in bars (loop seams inside the instance), null when missing. */
  loopBars: number | null;
  /** Its position among its scene's instances: the handle number (S-319: which take plays by position). */
  ordinal: number;
  /** Its explicit take picks (S-319): alternatives group id → unit. */
  altPicks?: Record<string, number>;
  /** Alternatives members (S-319) whose unit RESTS here: silent in this instance, drawn dimmed. */
  resting: ReadonlySet<TrackId>;
}

/** A lane group: one home scene's tracks. */
export interface LaneGroup {
  sceneId: SceneId;
  name: string;
  letter: string;
  tracks: CatalogTrack[];
}

/** An instance-local stretch where a layer plays (S-373: it may start and stop on a beat inside a bar). */
export interface LaneRun {
  trackId: TrackId;
  instanceIndex: number;
  /** 1-based bars inside the instance, inclusive: the bars it touches (its beats are startBeat / endBeat). */
  enterBar: number;
  endBar: number;
  startBeat: number;
  endBeat: number;
  /** Plays under another scene's instance. */
  guest: boolean;
  /** This run starts / ends at the instance edge and carries on across it (no fade drawn there). */
  continuesIn: boolean;
  continuesOut: boolean;
  fadeInBeats: number;
  fadeOutBeats: number;
  gainDb: number;
  /** The fades' shapes (contract 0.6.0): 'equalPower' unless the lane names another. */
  fadeInCurve: string;
  fadeOutCurve: string;
  /** The lane's gain envelope in this variant (S-102), in ABSOLUTE beats (this instance's); [] when none. */
  gainPoints: Array<{ beat: number; db: number }>;
  /** The stem's loop in quarter notes (its home scene's), 0 when unknown. */
  loopBeats: number;
  /**
   * What the run plays, as the literal lowering places it (S-100 waveforms):
   * one piece per lowered lane inside it — a phase jump (S-098) starts a new
   * one — each from its loop position `sourceOffsetBeats`.
   */
  pieces: WavePiece[];
}

/** A stretch of a run that reads its stem continuously from one loop position. */
export interface WavePiece {
  startBeat: number;
  endBeat: number;
  /** The loop position (quarter notes) at `startBeat`. */
  sourceOffsetBeats: number;
}

/** A placed treatment as the timeline draws it (one per instance of its variant). */
export interface TimelineTreatment {
  trackId: TrackId;
  instanceIndex: number;
  instanceId: InstanceId;
  variantId: VariantId;
  treatment: Treatment;
  spec: TreatmentSpec;
  mode: 'replace' | 'add';
  /** Absolute beats of the glyph: a replacing treatment's bars, a riser's ramp into its bar's end, else its bar. */
  startBeat: number;
  endBeat: number;
  /** On a resting take (S-319): kept, editable, but silent there. */
  resting?: boolean;
}

/** Addresses one placed treatment (selection, inspector, gestures). */
export interface TreatmentRef {
  instanceId: InstanceId;
  trackId: TrackId;
  treatmentId: string;
}

/**
 * The song's pickup bars (S-385): before bar 1, from beat 0 — so every
 * instance starts `beats` later. Filled by the first instance's loop (each
 * layer sounding at its downbeat, as `lowerLiteral` plays it); empty (4/4,
 * silent) on an arrangement with no sections.
 */
export interface TimelinePickup {
  bars: number;
  beats: number;
  qpb: number;
  meter: string;
  /** The instance it leads in to; null when the arrangement is empty. */
  instanceId: InstanceId | null;
  /** Per track: what the pickup plays (read-only, drawn dimmed), from beat 0 to `beats`. */
  runs: Map<TrackId, LaneRun>;
}

export interface TimelineModel {
  doc: ArrangementDoc;
  catalog: SceneCatalog;
  /** The pickup bars (S-385), or null when the song has none. */
  pickup: TimelinePickup | null;
  instances: TimelineInstance[];
  byId: Map<InstanceId, TimelineInstance>;
  totalBeats: number;
  totalBars: number;
  groups: LaneGroup[];
  trackById: Map<TrackId, CatalogTrack>;
  sceneById: Map<SceneId, CatalogScene>;
  /** Per track: every run, in time order. */
  runs: Map<TrackId, LaneRun[]>;
  /**
   * Per track (S-381): every CLIP of every run, in time order — a run cut at
   * its clip starts, each with its own fades and gain as the lowering plays
   * them (a clip's own, else the lane's at a run's true edges). Every clip
   * edge can be faded, so none of them is marked as carried on.
   */
  clips: Map<TrackId, LaneRun[]>;
  /**
   * Per track (S-319): where a resting take would play — its variant's own
   * on-bars in the instances where another unit of its group plays. Drawn
   * dimmed, never heard.
   */
  restingRuns: Map<TrackId, Array<{ instanceIndex: number; startBeat: number; endBeat: number }>>;
  /** Per home scene: its tracks' GUEST runs (the collapsed-group summary strip). */
  guestSummary: Map<SceneId, LaneRun[]>;
  /** Rows the arrangement's mute / solo silences (S-166): `isTrackAudible` false. */
  silent: Set<TrackId>;
  /**
   * Per track: where a CLIP starts inside continuous content (S-117) — the
   * lanes' splits that count (the bar and the one before both play), as
   * absolute beats, in time order. Drawn as a gap; no audio effect.
   */
  clipStarts: Map<TrackId, number[]>;
  /** Per track: its placed treatments that sound (inside their variant), in time order. */
  treatments: Map<TrackId, TimelineTreatment[]>;
  phaseJumps: PhaseJump[];
  /** Variants saved in the library, by name. */
  library: Variant[];
}

/** Resolved per-bar play of a track in one instance (missing scenes: silent): the bars it touches (S-373: a bar may play only some beats). */
export function instanceBars(model: Pick<TimelineModel, 'instances'>, track: CatalogTrack, index: number): boolean[] {
  const inst = model.instances[index];
  // A missing scene is silent; so is a resting take (S-319) — as lowerLiteral plays it.
  if (inst.missing || inst.resting.has(track.id)) return new Array<boolean>(inst.lengthBars).fill(false);
  return barsOn(resolveLayerPlay(inst.variant, track).play, inst.lengthBars);
}

/**
 * Where a track plays in one instance, in instance-local quarter notes
 * [start, end), merged — its bars with their sub-bar play (S-373), as
 * lowerLiteral plays it.
 */
export function instanceIntervals(model: Pick<TimelineModel, 'instances'>, track: CatalogTrack, index: number): Array<[number, number]> {
  const inst = model.instances[index];
  const play = inst.missing || inst.resting.has(track.id) ? 'off' : resolveLayerPlay(inst.variant, track).play;
  return onIntervals(barsOn(play, inst.lengthBars), play === 'off' ? undefined : inst.variant.layers[track.id]?.subBar?.play, inst.qpb);
}

export function buildTimelineModel(doc: ArrangementDoc, catalog: SceneCatalog): TimelineModel {
  const sceneById = new Map(catalog.scenes.map((s) => [s.id, s]));
  const sceneIndex = new Map(catalog.scenes.map((s, i) => [s.id, i]));
  const trackById = new Map(catalog.tracks.map((t) => [t.id, t]));
  const usage = variantUsage(doc);
  const ordinals = new Map<SceneId, number>();
  const counts = sceneCounts(doc);
  const instances: TimelineInstance[] = [];
  // Pickup bars (S-385) come first: in the first instance's meter (4/4 while there is none).
  const pickupBars = doc.pickupBars ?? 0;
  const firstVariant = orderedInstances(doc)
    .map((i) => doc.variants[i.variantId])
    .find(Boolean);
  const pickupMeter = firstVariant ? (sceneById.get(firstVariant.sceneId)?.meter ?? MISSING_SCENE_METER) : MISSING_SCENE_METER;
  const pickupBeats = pickupBars * qnPerBar(pickupMeter);
  let startBar = 1;
  let startBeat = pickupBeats;
  for (const inst of orderedInstances(doc)) {
    const variant = doc.variants[inst.variantId];
    if (!variant) continue;
    const scene = sceneById.get(variant.sceneId) ?? null;
    const meter = scene?.meter ?? MISSING_SCENE_METER;
    const qpb = qnPerBar(meter);
    const ordinal = (ordinals.get(variant.sceneId) ?? 0) + 1;
    ordinals.set(variant.sceneId, ordinal);
    const index = sceneIndex.get(variant.sceneId);
    const view: TimelineInstance = {
      id: inst.id,
      variantId: variant.id,
      variant,
      index: instances.length,
      sceneId: variant.sceneId,
      scene,
      missing: scene === null,
      label: inst.label ?? defaultInstanceLabel(scene?.name ?? 'Missing scene', ordinal, counts.get(variant.sceneId) ?? 1),
      handle: `${index === undefined ? '?' : sceneLetter(index)}${ordinal}`,
      linked: (usage.get(variant.id)?.length ?? 0) > 1,
      startBar,
      lengthBars: variant.lengthBars,
      startBeat,
      lengthBeats: variant.lengthBars * qpb,
      qpb,
      meter,
      loopBars: scene?.loopBars ?? null,
      ordinal,
      // The alternatives members of this scene whose unit rests here (S-319).
      resting: new Set(
        catalog.tracks
          .filter((t) => t.homeSceneId === variant.sceneId && altChoice(catalog, t, inst, ordinal, variant.sceneId) === 'resting')
          .map((t) => t.id)
      ),
    };
    if (inst.color !== undefined) view.color = inst.color;
    if (inst.altPicks) view.altPicks = { ...inst.altPicks };
    instances.push(view);
    startBar += variant.lengthBars;
    startBeat += variant.lengthBars * qpb;
  }

  // The Arrange view's order (S-284 / S-285): the doc's layout over the catalog's. Letters stay the catalog's (A1, B2).
  const letters = new Map(catalog.scenes.map((scene, i) => [scene.id, sceneLetter(i)]));
  const groups: LaneGroup[] = orderedScenes(doc, catalog).map((scene) => ({
    sceneId: scene.id,
    name: scene.name,
    letter: letters.get(scene.id)!,
    tracks: orderedTracks(doc, catalog, scene.id),
  }));

  const loopBeatsOf = (track: CatalogTrack): number => {
    const home = sceneById.get(track.homeSceneId);
    return home ? home.loopBars * qnPerBar(home.meter) : 0;
  };
  const lowered = lowerLiteral(doc, catalog);
  // The layers the pickup carries on into the first instance (S-385): their run there continues in, like across a boundary.
  const carried = new Set((lowered.pickup?.block.lanes ?? []).map((lane) => (lowered.stems[lane.stem_ref]?.trackId ?? lane.stem_ref) as TrackId));
  const runs = new Map<TrackId, LaneRun[]>();
  const guestSummary = new Map<SceneId, LaneRun[]>(catalog.scenes.map((s) => [s.id, []]));
  for (const track of catalog.tracks) {
    if (!sceneById.has(track.homeSceneId)) continue;
    const list: LaneRun[] = [];
    let previousEndsOn = carried.has(track.id);
    instances.forEach((inst, k) => {
      const spans = instanceIntervals({ instances }, track, k);
      const lane: LayerLane | undefined = inst.variant.layers[track.id];
      const guest = track.homeSceneId !== inst.sceneId;
      const nextInst = instances[k + 1];
      const nextSpans = nextInst ? instanceIntervals({ instances }, track, k + 1) : [];
      const nextStartsOn = nextSpans.length > 0 && nextSpans[0][0] <= 1e-9;
      for (const [from, to] of spans) {
        const run: LaneRun = {
          trackId: track.id,
          instanceIndex: k,
          enterBar: Math.floor(from / inst.qpb + 1e-9) + 1,
          endBar: Math.ceil(to / inst.qpb - 1e-9),
          startBeat: inst.startBeat + from,
          endBeat: inst.startBeat + to,
          guest,
          // A run carries on across a boundary only when it reaches it exactly (S-373: a mid-bar end doesn't).
          continuesIn: from <= 1e-9 && previousEndsOn,
          continuesOut: Math.abs(to - inst.lengthBeats) <= 1e-9 && nextStartsOn,
          fadeInBeats: lane?.fadeInBeats ?? 0,
          fadeOutBeats: lane?.fadeOutBeats ?? 0,
          gainDb: lane?.gainDb ?? 0,
          fadeInCurve: lane?.fadeInCurve ?? 'equalPower',
          fadeOutCurve: lane?.fadeOutCurve ?? 'equalPower',
          gainPoints: (lane?.gainEnvelope ?? []).map((p) => ({ beat: inst.startBeat + p.beat, db: p.db })),
          loopBeats: loopBeatsOf(track),
          pieces: [],
        };
        list.push(run);
        if (guest) guestSummary.get(track.homeSceneId)?.push(run);
      }
      const last = spans[spans.length - 1];
      previousEndsOn = !!last && Math.abs(last[1] - inst.lengthBeats) <= 1e-9;
    });
    runs.set(track.id, list);
  }
  for (const list of guestSummary.values()) list.sort((a, b) => a.startBeat - b.startBeat);

  // Clip boundaries (S-117, S-120): every section start a run carries on through
  // (sections always split clips, D-055), and every user split inside a run.
  const clipStarts = new Map<TrackId, number[]>();
  for (const track of catalog.tracks) {
    if (!sceneById.has(track.homeSceneId)) continue;
    const list = new Set<number>();
    for (const run of runs.get(track.id) ?? []) if (run.continuesIn) list.add(run.startBeat);
    instances.forEach((inst, k) => {
      if (inst.missing) return;
      // Every clip start the lane records — on a downbeat or (S-373) a beat inside a bar — that sits inside continuous content.
      const starts = clipStartsQn(inst.variant.layers[track.id], inst.qpb);
      if (starts.length === 0) return;
      const spans = instanceIntervals({ instances }, track, k);
      const plays = (at: number): boolean => spans.some(([a, b]) => at >= a - 1e-9 && at < b - 1e-9);
      for (const at of starts) if (at > 1e-9 && at < inst.lengthBeats - 1e-9 && plays(at) && plays(at - 1e-6)) list.add(inst.startBeat + at);
    });
    if (list.size > 0) clipStarts.set(track.id, [...list].sort((a, b) => a - b));
  }

  // What each run reads: the lowered lanes, placed in the run that contains them.
  const byInstance = new Map(instances.map((inst) => [inst.id as string, inst]));
  for (const block of lowered.blocks) {
    const inst = byInstance.get(block.block_id);
    if (!inst) continue;
    for (const lane of block.lanes) {
      const trackId = (lowered.stems[lane.stem_ref]?.trackId ?? lane.stem_ref) as TrackId;
      // The lane's audible span (S-373: covering bars less their insets); its loop position at that start.
      const [from, to] = laneSpanQn(lane, inst.qpb, inst.lengthBars);
      const startBeat = inst.startBeat + from;
      const endBeat = inst.startBeat + to;
      const offset = (lane.source_offset_beats ?? 0) + (lane.enter_inset_beats ?? 0);
      const loop = runs.get(trackId)?.[0]?.loopBeats ?? 0;
      const run = runs.get(trackId)?.find((r) => r.instanceIndex === inst.index && startBeat >= r.startBeat - 1e-9 && startBeat < r.endBeat);
      run?.pieces.push({ startBeat, endBeat: Math.min(endBeat, run.endBeat), sourceOffsetBeats: loop > 0 ? wrapPhase(offset, loop) : offset });
    }
  }

  // Each run's clips (S-381): cut at the lane's clip starts, each with its own fades and gain.
  const clips = new Map<TrackId, LaneRun[]>();
  for (const [trackId, list] of runs) {
    const out: LaneRun[] = [];
    for (const run of list) {
      const inst = instances[run.instanceIndex];
      const lane: LayerLane | undefined = inst.variant.layers[trackId];
      const from = run.startBeat - inst.startBeat;
      const to = run.endBeat - inst.startBeat;
      const starts = clipStartsIn(lane, inst.qpb, from, to);
      starts.forEach((s, k) => {
        const e = starts[k + 1] ?? to;
        const fadeIn = clipFadeIn(lane, s, inst.qpb, k === 0 && !run.continuesIn);
        const fadeOut = clipFadeOut(lane, e, inst.qpb, k === starts.length - 1 && !run.continuesOut);
        const startBeat = inst.startBeat + s;
        const endBeat = inst.startBeat + e;
        out.push({
          ...run,
          enterBar: Math.floor(s / inst.qpb + 1e-9) + 1,
          endBar: Math.ceil(e / inst.qpb - 1e-9),
          startBeat,
          endBeat,
          continuesIn: false,
          continuesOut: false,
          fadeInBeats: fadeIn.beats,
          fadeOutBeats: fadeOut.beats,
          fadeInCurve: fadeIn.curve ?? 'equalPower',
          fadeOutCurve: fadeOut.curve ?? 'equalPower',
          gainDb: clipGain(lane, starts, s, inst.qpb) ?? 0,
          pieces: run.pieces
            .filter((p) => p.endBeat > startBeat + 1e-9 && p.startBeat < endBeat - 1e-9)
            .map((p) => {
              const a = Math.max(p.startBeat, startBeat);
              const offset = p.sourceOffsetBeats + (a - p.startBeat);
              return { startBeat: a, endBeat: Math.min(p.endBeat, endBeat), sourceOffsetBeats: run.loopBeats > 0 ? wrapPhase(offset, run.loopBeats) : offset };
            }),
        });
      });
      // The run reads as its edge clips do (a run that carries on keeps no fade there).
      const first = out[out.length - starts.length];
      const last = out[out.length - 1];
      run.fadeInBeats = run.continuesIn ? 0 : first.fadeInBeats;
      run.fadeInCurve = first.fadeInCurve;
      run.fadeOutBeats = run.continuesOut ? 0 : last.fadeOutBeats;
      run.fadeOutCurve = last.fadeOutCurve;
    }
    clips.set(trackId, out);
  }

  const treatments = new Map<TrackId, TimelineTreatment[]>();
  for (const track of catalog.tracks) {
    if (!sceneById.has(track.homeSceneId)) continue;
    const list: TimelineTreatment[] = [];
    for (const inst of instances) {
      if (inst.missing) continue;
      for (const t of inst.variant.layers[track.id]?.treatments ?? []) {
        if (!isTreatmentType(t.type) || t.bar > inst.lengthBars) continue; // past a shortened end: kept, silent
        const spec = TREATMENT_SPECS[t.type];
        const barStart = inst.startBeat + (t.bar - 1) * inst.qpb;
        const instEnd = inst.startBeat + inst.lengthBeats;
        let startBeat = barStart;
        let endBeat = barStart + inst.qpb;
        if (spec.mode === 'replace') {
          endBeat = Math.min(instEnd, inst.startBeat + treatmentBars(t).endBar * inst.qpb);
        } else if (spec.anchor === 'end') {
          const beats = typeof t.params?.beats === 'number' ? t.params.beats : 8;
          startBeat = Math.max(inst.startBeat, endBeat - beats);
        }
        list.push({
          trackId: track.id,
          instanceIndex: inst.index,
          instanceId: inst.id,
          variantId: inst.variantId,
          treatment: t,
          spec,
          mode: spec.mode,
          startBeat,
          endBeat,
          ...(inst.resting.has(track.id) ? { resting: true } : {}),
        });
      }
    }
    if (list.length > 0) treatments.set(track.id, list.sort((a, b) => a.startBeat - b.startBeat));
  }

  // Resting takes (S-319): what each would play where another unit of its group plays.
  const restingRuns = new Map<TrackId, Array<{ instanceIndex: number; startBeat: number; endBeat: number }>>();
  for (const inst of instances) {
    for (const trackId of inst.resting) {
      const track = trackById.get(trackId);
      if (!track) continue;
      const play = resolveLayerPlay(inst.variant, track).play;
      const list = restingRuns.get(trackId) ?? [];
      for (const [from, to] of onIntervals(barsOn(play, inst.lengthBars), play === 'off' ? undefined : inst.variant.layers[trackId]?.subBar?.play, inst.qpb)) {
        list.push({ instanceIndex: inst.index, startBeat: inst.startBeat + from, endBeat: inst.startBeat + to });
      }
      if (list.length > 0) restingRuns.set(trackId, list);
    }
  }

  // The pickup (S-385): what each layer plays there, as the lowering places it.
  let pickup: TimelinePickup | null = null;
  if (pickupBars > 0) {
    const pickupRuns = new Map<TrackId, LaneRun>();
    for (const lane of lowered.pickup?.block.lanes ?? []) {
      const trackId = (lowered.stems[lane.stem_ref]?.trackId ?? lane.stem_ref) as TrackId;
      const track = trackById.get(trackId);
      if (!track) continue;
      const loop = loopBeatsOf(track);
      pickupRuns.set(trackId, {
        trackId,
        instanceIndex: -1,
        enterBar: 1,
        endBar: pickupBars,
        startBeat: 0,
        endBeat: pickupBeats,
        guest: !!firstVariant && track.homeSceneId !== firstVariant.sceneId,
        continuesIn: false,
        continuesOut: true,
        fadeInBeats: lane.fade_in_beats,
        fadeOutBeats: 0,
        gainDb: lane.gain_db ?? 0,
        fadeInCurve: lane.fade_in_curve ?? 'equalPower',
        fadeOutCurve: 'equalPower',
        gainPoints: [],
        loopBeats: loop,
        pieces: [{ startBeat: 0, endBeat: pickupBeats, sourceOffsetBeats: lane.source_offset_beats ?? 0 }],
      });
    }
    pickup = { bars: pickupBars, beats: pickupBeats, qpb: qnPerBar(pickupMeter), meter: pickupMeter, instanceId: instances[0]?.id ?? null, runs: pickupRuns };
  }

  return {
    doc,
    catalog,
    pickup,
    instances,
    byId: new Map(instances.map((i) => [i.id, i])),
    totalBeats: startBeat,
    totalBars: startBar - 1,
    groups,
    trackById,
    sceneById,
    runs,
    clips,
    restingRuns,
    guestSummary,
    silent: new Set(silentTracks(doc, catalog)),
    clipStarts,
    treatments,
    phaseJumps: lowered.phaseJumps,
    library: Object.values(doc.variants).filter((v) => v.inLibrary),
  };
}

// ---------------------------------------------------------------------------
// Horizontal: beats ↔ px ↔ bars ↔ frames
// ---------------------------------------------------------------------------

export const beatToX = (beat: number, pxPerBeat: number): number => beat * pxPerBeat;
export const xToBeat = (x: number, pxPerBeat: number): number => x / pxPerBeat;

/** A bar cell: an instance and a 1-based bar inside it. */
export interface CellRef {
  instanceIndex: number;
  bar: number;
}

/** The instance and bar under a beat; beats past the end clamp to the last bar, before 0 to the first. Null when empty. */
export function locateBeat(
  model: Pick<TimelineModel, 'instances'>,
  beat: number,
  opts: { clamp?: boolean } = { clamp: true }
): (CellRef & { barStartBeat: number; barEndBeat: number }) | null {
  const list = model.instances;
  if (list.length === 0) return null;
  const last = list[list.length - 1];
  const first = list[0];
  // Before the first instance: its pickup bars (S-385), or before 0.
  if (beat < first.startBeat || beat >= last.startBeat + last.lengthBeats) {
    if (!opts.clamp) return null;
    if (beat < first.startBeat) return { instanceIndex: 0, bar: 1, barStartBeat: first.startBeat, barEndBeat: first.startBeat + first.qpb };
    return {
      instanceIndex: last.index,
      bar: last.lengthBars,
      barStartBeat: last.startBeat + (last.lengthBars - 1) * last.qpb,
      barEndBeat: last.startBeat + last.lengthBeats,
    };
  }
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid].startBeat <= beat) lo = mid;
    else hi = mid - 1;
  }
  const inst = list[lo];
  const bar = Math.min(inst.lengthBars, Math.floor((beat - inst.startBeat) / inst.qpb) + 1);
  const barStartBeat = inst.startBeat + (bar - 1) * inst.qpb;
  return { instanceIndex: lo, bar, barStartBeat, barEndBeat: barStartBeat + inst.qpb };
}

/**
 * Where a drop at `beat` inserts, as an index into the timeline (0 … n): the
 * nearest instance boundary — before an instance when the beat is in its
 * first half, after it otherwise.
 */
export function insertionIndexAt(model: Pick<TimelineModel, 'instances'>, beat: number): number {
  const list = model.instances;
  if (list.length === 0 || beat <= list[0].startBeat) return 0;
  const hit = locateBeat(model, beat, { clamp: false });
  if (!hit) return list.length;
  const inst = list[hit.instanceIndex];
  return beat < inst.startBeat + inst.lengthBeats / 2 ? inst.index : inst.index + 1;
}

/** The beat of an insertion index's boundary (for the insertion marker). */
export function boundaryBeat(model: Pick<TimelineModel, 'instances' | 'totalBeats'>, index: number): number {
  // After the pickup bars (S-385), if any: the first instance's start, or the end of an empty pickup.
  if (index >= model.instances.length) return model.totalBeats;
  if (index <= 0) return model.instances[0].startBeat;
  return model.instances[index].startBeat;
}

export interface Tempo {
  bpm: number;
  sampleRate: number;
}

/** J15: frame(beat) = jsRound(beat × 60 · sr / bpm), absolute from the song start. */
export function beatToFrame(beat: number, tempo: Tempo): number {
  return jsRound((beat * 60 * tempo.sampleRate) / tempo.bpm);
}

/** The inverse of beatToFrame (exact, unrounded beats). */
export function frameToBeat(frame: number, tempo: Tempo): number {
  return (frame * tempo.bpm) / (60 * tempo.sampleRate);
}

/** An absolute bar (1-based): its instance and its [start, end) in beats. Null past the end. */
export function barBeats(
  model: Pick<TimelineModel, 'instances'>,
  bar: number
): { instanceIndex: number; startBeat: number; endBeat: number } | null {
  for (const inst of model.instances) {
    if (bar < inst.startBar || bar >= inst.startBar + inst.lengthBars) continue;
    const startBeat = inst.startBeat + (bar - inst.startBar) * inst.qpb;
    return { instanceIndex: inst.index, startBeat, endBeat: startBeat + inst.qpb };
  }
  return null;
}

/** The 1-based absolute bar under a beat (0 when empty). */
export function absoluteBarAt(model: Pick<TimelineModel, 'instances'>, beat: number): number {
  const hit = locateBeat(model, beat);
  return hit ? model.instances[hit.instanceIndex].startBar + hit.bar - 1 : 0;
}

// ---------------------------------------------------------------------------
// Vertical: lane rows
// ---------------------------------------------------------------------------

export type LayoutRow =
  | { kind: 'group'; group: LaneGroup; top: number; height: number; collapsed: boolean }
  | { kind: 'track'; group: LaneGroup; track: CatalogTrack; top: number; height: number }
  | { kind: 'summary'; group: LaneGroup; top: number; height: number };

export interface RowLayout {
  rows: LayoutRow[];
  height: number;
  byTrack: Map<TrackId, Extract<LayoutRow, { kind: 'track' }>>;
}

/**
 * Rows top to bottom: per scene a group header, then its tracks — or, when
 * collapsed, one summary strip that keeps its guest runs visible.
 */
export function buildRowLayout(
  model: Pick<TimelineModel, 'groups'>,
  collapsed: ReadonlySet<SceneId>,
  sizes: { rowHeight: number; groupHeight: number }
): RowLayout {
  const rows: LayoutRow[] = [];
  const byTrack = new Map<TrackId, Extract<LayoutRow, { kind: 'track' }>>();
  let top = 0;
  for (const group of model.groups) {
    const isCollapsed = collapsed.has(group.sceneId);
    rows.push({ kind: 'group', group, top, height: sizes.groupHeight, collapsed: isCollapsed });
    top += sizes.groupHeight;
    if (isCollapsed) {
      rows.push({ kind: 'summary', group, top, height: sizes.rowHeight / 2 });
      top += sizes.rowHeight / 2;
      continue;
    }
    for (const track of group.tracks) {
      const row = { kind: 'track' as const, group, track, top, height: sizes.rowHeight };
      rows.push(row);
      byTrack.set(track.id, row);
      top += sizes.rowHeight;
    }
  }
  return { rows, height: top, byTrack };
}

/** The row under a y (binary search), or null past the end. */
export function rowAt(layout: RowLayout, y: number): LayoutRow | null {
  const rows = layout.rows;
  if (y < 0 || rows.length === 0 || y >= layout.height) return null;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rows[mid].top <= y) lo = mid;
    else hi = mid - 1;
  }
  return rows[lo];
}

/** The treatment drawn under a beat in a track's lane (the last placed wins), or null. */
export function treatmentAt(model: Pick<TimelineModel, 'treatments'>, trackId: TrackId, beat: number): TimelineTreatment | null {
  const list = model.treatments.get(trackId) ?? [];
  for (let k = list.length - 1; k >= 0; k--) {
    if (beat >= list[k].startBeat && beat < list[k].endBeat) return list[k];
  }
  return null;
}

export function findTreatment(model: Pick<TimelineModel, 'treatments'>, ref: TreatmentRef | null): TimelineTreatment | null {
  if (!ref) return null;
  return (
    (model.treatments.get(ref.trackId) ?? []).find((t) => t.instanceId === ref.instanceId && t.treatment.id === ref.treatmentId) ?? null
  );
}

/** The content-space point at the centre of a cell (tests, keyboard focus, hosts). */
export function cellCenter(
  model: Pick<TimelineModel, 'instances'>,
  layout: RowLayout,
  pxPerBeat: number,
  trackId: TrackId,
  cell: CellRef
): { x: number; y: number } {
  const inst = model.instances[cell.instanceIndex];
  const row = layout.byTrack.get(trackId);
  if (!inst || !row) throw new Error(`cellCenter: no cell for ${trackId} @ ${cell.instanceIndex}:${cell.bar}`);
  return {
    x: beatToX(inst.startBeat + (cell.bar - 0.5) * inst.qpb, pxPerBeat),
    y: row.top + row.height / 2,
  };
}
