/**
 * Literal lowering (plan §1.2, D15): the document → the contract's section
 * blocks. What you paint is what plays: no blends, seam hits, mid-tile fades
 * or alt rotation, and hard cuts between instances unless you placed a fade.
 *
 * - One section block per instance, in timeline order (block_id = the
 *   instance id), in its HOST scene's meter.
 * - Each on-run of a layer becomes one lane per block it touches: a layer
 *   that is on at the end of one instance and at the start of the next is
 *   ONE continuous run (no restart, no fade at the boundary). A mask can give
 *   a stem several lanes in one block.
 * - Fades apply at the run's own start (the fade-in of the variant where the
 *   run begins) and end (the fade-out of the variant where it ends).
 * - Every lane carries an explicit `source_offset_beats`, so desktop lanes
 *   never take the compiler's legacy block-anchored path:
 *     home layers ('host'): anchored to each instance's downbeat — bar n of
 *       the instance plays loop bar n. A home run continuing into the next
 *       instance re-anchors there; when the phase actually moves, that's a
 *       `phaseJumps` entry (the UI's marker).
 *     guests ('run'): the phase starts at 0 where the run starts and carries
 *       on across boundaries, so a guest never restarts mid-run.
 *   A lane's `phase` override swaps the rule, and its `phaseOffsetBeats`
 *   shifts the anchor (a pasted run plays the loop bars it was copied from).
 * - An instance whose scene the catalog doesn't know is kept, silent: a
 *   block with no lanes (4/4 when its meter is unknown), `missing` marker.
 * - Tracks the catalog doesn't know are ignored (deleted tracks, §4.3).
 * - Placed treatments (Phase 6) lower into their block's `treatments` in the
 *   compiler's own shape (block-local bar, the layer's stem_ref, its lane
 *   gain as `gain_db`), ordered by (bar, catalog track order, id), whether or
 *   not the layer plays there: what you place is what plays. A layer with
 *   only treatments still gets its stem_ref. Ones that can't sound are
 *   listed in `deferred` (past a shortened variant's end, or a missing scene).
 * - Pickup bars (S-385): the arrangement's `pickupBars` lower into their own
 *   block before the first instance's (`pickup`, see `lowerPickup`), and every
 *   absolute position counts from its start. None = exactly as before.
 */
import { qnPerBar } from '../time';
import type { ArrangementContract, ContractTreatment, SectionBlock, SectionLane, StemRef, StemSidecar } from '../types';
import { barsOn, isTrackAudible, resolveLayerPlay, variantUsage } from './apply';
import { orderedInstances } from './order';
import { PHASE_EPS, wrapPhase } from './phase';
import { clipFadeIn, clipFadeOut, clipGain, clipStartAt, clipStartsIn, hasClipSettings, type ClipEdgeFade } from './clips';
import { onIntervals, phaseAnchors, type PhaseAnchor } from './subBar';
import { altChoice } from './takes';
import { FADE_CURVES, PICKUP_BLOCK_ID } from './types';
import { lowerTreatment } from './treatments';
import type {
  ArrangementDoc,
  CatalogScene,
  DeferredTreatment,
  Instance,
  InstanceMarker,
  LoweredArrangement,
  LoweredPickup,
  PhaseJump,
  GainPoint,
  SceneCatalog,
  SceneId,
  Variant,
} from './types';

/** The meter of an instance whose scene is missing from the catalog. */
export const MISSING_SCENE_METER = '4/4';

interface Slot {
  instance: Instance;
  /** Its ordinal among its scene's instances (the handle number): which alternative unit plays (S-319). */
  ordinal: number;
  variant: Variant;
  scene: CatalogScene | null;
  qpb: number;
  lengthBars: number;
  lanes: SectionLane[];
  treatments: Array<{ t: ContractTreatment; track: number; id: string }>;
}

/** A gain envelope's dB at `beat`: linear between points, the first and last held beyond. */
export function gainEnvelopeDb(points: readonly GainPoint[], beat: number): number {
  if (points.length === 0) return 0;
  if (beat <= points[0].beat) return points[0].db;
  for (let i = 1; i < points.length; i++) {
    const b = points[i];
    if (beat <= b.beat) {
      const a = points[i - 1];
      return a.db + ((beat - a.beat) / (b.beat - a.beat)) * (b.db - a.db);
    }
  }
  return points[points.length - 1].db;
}

/** A gain envelope over [start, end] (block beats): its value at both ends and every point strictly between (6 dp). */
function clipGainPoints(points: readonly GainPoint[], start: number, end: number): Array<{ beat: number; db: number }> {
  const r6 = (x: number): number => {
    const v = Number(x.toFixed(6));
    return v === 0 ? 0 : v;
  };
  const out = [{ beat: r6(start), db: r6(gainEnvelopeDb(points, start)) }];
  for (const p of points) if (p.beat > start && p.beat < end) out.push({ beat: p.beat, db: p.db });
  if (end > start) out.push({ beat: r6(end), db: r6(gainEnvelopeDb(points, end)) });
  return out;
}

/** Float noise on block-local quarter notes (positions are dyadic: beats of x/2^n qn). */
const QN_EPS = 1e-9;

const round6 = (x: number): number => {
  const v = Number(x.toFixed(6));
  return v === 0 ? 0 : v;
};

/** The phase change in force at block-local `at` (the last one at or before it), if any. */
function activeAnchor(anchors: readonly PhaseAnchor[], at: number): PhaseAnchor | undefined {
  let found: PhaseAnchor | undefined;
  for (const a of anchors) if (a.at <= at + QN_EPS) found = a;
  return found;
}

/** Set a lowered lane's end at block-local quarter note `to`: its covering exit bar, plus an inset when it stops inside a bar (S-373). */
function setLaneEnd(out: SectionLane, to: number, slot: Pick<Slot, 'qpb' | 'lengthBars'>): void {
  const endBar = Math.ceil(to / slot.qpb - QN_EPS);
  const inset = round6(endBar * slot.qpb - to);
  if (endBar < slot.lengthBars) out.exit_bar = endBar + 1;
  else delete out.exit_bar;
  if (inset > 0) out.exit_inset_beats = inset;
  else delete out.exit_inset_beats;
}

/**
 * A lowered lane's audible span in block-local quarter notes: its covering
 * bars [enter_bar, exit_bar) less its insets (S-373).
 */
export function laneSpanQn(lane: Pick<SectionLane, 'enter_bar' | 'exit_bar' | 'enter_inset_beats' | 'exit_inset_beats'>, qpb: number, lengthBars: number): [number, number] {
  const enter = Math.max(1, Math.trunc(lane.enter_bar ?? 1));
  const exit = lane.exit_bar ? Math.trunc(lane.exit_bar) : lengthBars + 1;
  return [(enter - 1) * qpb + (lane.enter_inset_beats ?? 0), (exit - 1) * qpb - (lane.exit_inset_beats ?? 0)];
}

/** Two loop phases are the same point of the loop (float noise aside). */
function samePhase(a: number, b: number, loop: number): boolean {
  const d = wrapPhase(a - b, loop);
  return d <= PHASE_EPS || loop - d <= PHASE_EPS;
}

/**
 * An instance's default label for people (S-108): the scene's name when the
 * scene appears once in the arrangement, else "Name (n)" — default names end
 * in a number ("Scene 1"), so a bare ordinal ("Scene 1 1") read badly. The
 * section handle (A1, B2) and the lowered markers' `label` keep "Name n".
 */
export function defaultInstanceLabel(sceneName: string, ordinal: number, sceneCount: number): string {
  return sceneCount > 1 ? `${sceneName} (${ordinal})` : sceneName;
}

/** How many instances each scene has in the arrangement (for `defaultInstanceLabel`). */
export function sceneCounts(doc: ArrangementDoc): Map<string, number> {
  const counts = new Map<string, number>();
  for (const instance of Object.values(doc.instances)) {
    const sceneId = doc.variants[instance.variantId]?.sceneId;
    if (sceneId !== undefined) counts.set(sceneId, (counts.get(sceneId) ?? 0) + 1);
  }
  return counts;
}

/** Section-handle letter for the scene at `index` in catalog order: A … Z, AA, AB … */
export function sceneLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function lowerLiteral(doc: ArrangementDoc, catalog: SceneCatalog): LoweredArrangement {
  const sceneIndex = new Map<SceneId, number>(catalog.scenes.map((scene, i) => [scene.id, i]));
  const usage = variantUsage(doc);
  const ordinals = new Map<SceneId, number>();
  const slots: Slot[] = [];
  const markers: InstanceMarker[] = [];
  let startBar = 1;
  let startBeat = 0;

  for (const instance of orderedInstances(doc)) {
    const variant = doc.variants[instance.variantId];
    if (!variant) continue; // dangling reference: validateDoc reports it
    const index = sceneIndex.get(variant.sceneId);
    const scene = index === undefined ? null : catalog.scenes[index];
    const meter = scene?.meter ?? MISSING_SCENE_METER;
    const qpb = qnPerBar(meter);
    const ordinal = (ordinals.get(variant.sceneId) ?? 0) + 1;
    ordinals.set(variant.sceneId, ordinal);
    const lengthBars = variant.lengthBars;
    const marker: InstanceMarker = {
      instanceId: instance.id,
      variantId: variant.id,
      blockId: instance.id,
      blockIndex: slots.length,
      sceneId: variant.sceneId,
      label: instance.label ?? `${scene?.name ?? 'Missing scene'} ${ordinal}`,
      handle: `${index === undefined ? '?' : sceneLetter(index)}${ordinal}`,
      startBar,
      lengthBars,
      startBeat,
      lengthBeats: lengthBars * qpb,
      meter,
      linked: (usage.get(variant.id)?.length ?? 0) > 1,
      missing: scene === null,
    };
    if (instance.color !== undefined) marker.color = instance.color;
    markers.push(marker);
    slots.push({ instance, ordinal, variant, scene, qpb, lengthBars, lanes: [], treatments: [] });
    startBar += lengthBars;
    startBeat += lengthBars * qpb;
  }

  const homeScenes = new Map(catalog.scenes.map((scene) => [scene.id, scene]));
  const stems: LoweredArrangement['stems'] = {};
  const phaseJumps: PhaseJump[] = [];
  const deferred: Array<DeferredTreatment & { slot: number; order: number }> = [];

  catalog.tracks.forEach((track, trackIndex) => {
    const home = homeScenes.get(track.homeSceneId);
    const stemRef = track.stemRef ?? track.id;
    const loopBeats = home ? home.loopBars * qnPerBar(home.meter) : 0;
    const playable = loopBeats > 0;
    // Scene gains (S-270): every lane and treatment of the track's HOME scene, wherever it plays (a guest included),
    // on top of its lane gain. None → the lane gain exactly as before (bit-identical lowering).
    const sceneGainDb = doc.sceneGains?.[track.homeSceneId]?.gainDb ?? 0;
    const withSceneGain = (laneGainDb: number | undefined): number | undefined =>
      sceneGainDb ? Math.round(((laneGainDb ?? 0) + sceneGainDb) * 1e4) / 1e4 : laneGainDb;

    // The gain at a bar's downbeat (S-381): the clip sounding there, else the lane's (a treatment plays at its clip's level).
    const gainAtBar = (slot: Slot, bar: number): number | undefined => {
      const lane = slot.variant.layers[track.id];
      if (!hasClipSettings(lane)) return lane?.gainDb;
      const play = resolveLayerPlay(slot.variant, track).play;
      const at = (bar - 1) * slot.qpb;
      for (const [enter, end] of onIntervals(barsOn(play, slot.lengthBars), play === 'off' ? undefined : lane?.subBar?.play, slot.qpb)) {
        if (at < enter - QN_EPS || at >= end - QN_EPS) continue;
        const starts = clipStartsIn(lane, slot.qpb, enter, end);
        return clipGain(lane, starts, clipStartAt(starts, at), slot.qpb);
      }
      return lane?.gainDb;
    };

    // Placed treatments, instance by instance.
    let placed = false;
    slots.forEach((slot, slotIndex) => {
      const lane = slot.variant.layers[track.id];
      (lane?.treatments ?? []).forEach((t, order) => {
        const base = { instanceId: slot.instance.id, trackId: track.id, treatmentId: t.id, type: t.type, slot: slotIndex, order };
        if (!slot.scene || !playable) {
          deferred.push({ ...base, reason: 'missing_scene' });
          return;
        }
        // An alternatives member whose unit rests in this instance doesn't sound (S-319).
        if (altChoice(catalog, track, slot.instance, slot.ordinal, slot.variant.sceneId) === 'resting') {
          deferred.push({ ...base, reason: 'alt_resting' });
          return;
        }
        const lowered = lowerTreatment(t, stemRef, slot.lengthBars, withSceneGain(gainAtBar(slot, t.bar)));
        if (!lowered) {
          deferred.push({ ...base, reason: 'past_end' });
          return;
        }
        slot.treatments.push({ t: lowered, track: trackIndex, id: t.id });
        placed = true;
      });
    });
    if (!home || !playable) return;

    // Every on-interval of this layer, instance by instance, in block-local
    // quarter notes (S-373: beat-resolution regions; bar-aligned content gives
    // exactly the bar intervals it always did) — split where a phase segment
    // starts inside it (S-098; merged back below if the phase happens to continue).
    // A piece knows the clip starts of its on-interval (S-381), so its edges can be read as clip edges.
    const pieces: Array<{ slot: number; from: number; to: number; split?: true; starts: number[] }> = [];
    slots.forEach((slot, k) => {
      if (!slot.scene) return; // missing scene: silent
      // An alternatives member rests where another unit of its group plays (S-319).
      const play = altChoice(catalog, track, slot.instance, slot.ordinal, slot.variant.sceneId) === 'resting' ? 'off' : resolveLayerPlay(slot.variant, track).play;
      const lane = slot.variant.layers[track.id];
      const cuts = phaseAnchors(lane, slot.qpb).map((a) => a.at);
      for (const [enter, end] of onIntervals(barsOn(play, slot.lengthBars), play === 'off' ? undefined : lane?.subBar?.play, slot.qpb)) {
        const starts = clipStartsIn(lane, slot.qpb, enter, end);
        // A fade at a clip edge inside the audio, or a gain that differs on its two sides, makes it a real edge (S-381): the run is cut there too.
        const faded = hasClipSettings(lane)
          ? starts.filter(
              (c, i) =>
                i > 0 &&
                (clipFadeIn(lane, c, slot.qpb, false).beats > 0 ||
                  clipFadeOut(lane, c, slot.qpb, false).beats > 0 ||
                  (clipGain(lane, starts, starts[i - 1], slot.qpb) ?? 0) !== (clipGain(lane, starts, c, slot.qpb) ?? 0))
            )
          : [];
        const here = faded.length > 0 ? [...cuts, ...faded].sort((a, b) => a - b) : cuts;
        let from = enter;
        for (const cut of here) {
          if (cut <= from + QN_EPS || cut >= end - QN_EPS) continue;
          pieces.push(from === enter ? { slot: k, from, to: cut, starts } : { slot: k, from, to: cut, split: true, starts });
          from = cut;
        }
        pieces.push(from === enter ? { slot: k, from, to: end, starts } : { slot: k, from, to: end, split: true, starts });
      }
    });

    // Chain pieces that touch across an instance boundary (or at a split) into runs.
    const runs: Array<typeof pieces> = [];
    for (const piece of pieces) {
      const run = runs[runs.length - 1];
      const prev = run?.[run.length - 1];
      const across =
        prev && prev.slot === piece.slot - 1 && Math.abs(prev.to - slots[prev.slot].lengthBars * slots[prev.slot].qpb) <= QN_EPS && piece.from <= QN_EPS;
      const atSplit = prev && piece.split && prev.slot === piece.slot && Math.abs(prev.to - piece.from) <= QN_EPS;
      if (across || atSplit) {
        run.push(piece);
      } else {
        runs.push([piece]);
      }
    }

    // Lowered lanes with a gain envelope: their points are clipped once every merge has settled (S-102).
    const enveloped: Array<{ out: SectionLane; points: GainPoint[]; qpb: number; lengthBars: number }> = [];
    for (const run of runs) {
      const laneOf = (piece: (typeof run)[number]) => slots[piece.slot].variant.layers[track.id];
      const none: ClipEdgeFade = { beats: 0 };
      // The fades at the edge before piece j (S-381): only a clip edge has any — a clip start in the piece's
      // own interval, or the section start a run plays through — and only a clip's own entry sets them there.
      const edgeBefore = (j: number): { out: ClipEdgeFade; in: ClipEdgeFade } => {
        const prev = run[j - 1];
        const piece = run[j];
        if (!piece.starts.some((at) => Math.abs(at - piece.from) <= QN_EPS)) return { out: none, in: none };
        return {
          out: clipFadeOut(laneOf(prev), prev.to, slots[prev.slot].qpb, false),
          in: clipFadeIn(laneOf(piece), piece.from, slots[piece.slot].qpb, false),
        };
      };
      // The gain of the clip a piece plays (S-381: its entry's, else the lane's).
      const gainOf = (piece: (typeof run)[number]) => clipGain(laneOf(piece), piece.starts, clipStartAt(piece.starts, piece.from), slots[piece.slot].qpb);
      // A real edge before piece j: a fade there, or (inside a section) a clip edge whose two sides differ in gain.
      const cutBefore = (j: number): boolean => {
        const edge = edgeBefore(j);
        if (edge.out.beats > 0 || edge.in.beats > 0) return true;
        const prev = run[j - 1];
        const piece = run[j];
        // Levels compare as played: no gain and an explicit 0 dB are both unity (no cut).
        return prev.slot === piece.slot && piece.starts.some((at) => Math.abs(at - piece.from) <= QN_EPS) && (gainOf(prev) ?? 0) !== (gainOf(piece) ?? 0);
      };
      // A run's own start and end take the clip's entry, else the lane's fades (exactly the pre-0.13.0 fades).
      const fadeInOf = (j: number): ClipEdgeFade =>
        j === 0 ? clipFadeIn(laneOf(run[0]), run[0].from, slots[run[0].slot].qpb, true) : edgeBefore(j).in;
      const fadeOutOf = (j: number): ClipEdgeFade => {
        if (j < run.length - 1) return edgeBefore(j + 1).out;
        const piece = run[j];
        return clipFadeOut(laneOf(piece), piece.to, slots[piece.slot].qpb, true);
      };
      // A shape on the wire is a known one (S-381): a name this contract doesn't know (a newer peer's, kept in the doc)
      // plays equal-power — the compiler's rule — so it is left off, lane and clip alike.
      const shape = (fade: ClipEdgeFade): string | undefined =>
        fade.curve && fade.curve !== 'equalPower' && FADE_CURVES.includes(fade.curve) ? fade.curve : undefined;
      let prevOffset = 0;
      let prevBeats = 0;
      let prevOut: SectionLane | null = null;
      run.forEach((piece, j) => {
        const slot = slots[piece.slot];
        const lane = slot.variant.layers[track.id];
        const mode = lane?.phase ?? (track.homeSceneId === slot.variant.sceneId ? 'host' : 'run');
        const shift = lane?.phaseOffsetBeats ?? 0;
        const beats = piece.to - piece.from;
        // A phase segment in force at the piece's start overrides the anchor (S-098; S-373 off the downbeat too).
        const seg = activeAnchor(phaseAnchors(lane, slot.qpb), piece.from);
        let offset: number;
        if (seg) offset = wrapPhase(seg.offsetBeats + (piece.from - seg.at), loopBeats);
        else if (mode === 'host') offset = wrapPhase(piece.from + shift, loopBeats);
        else offset = j === 0 ? wrapPhase(shift, loopBeats) : wrapPhase(prevOffset + prevBeats, loopBeats);
        if (j > 0) {
          const continued = wrapPhase(prevOffset + prevBeats, loopBeats);
          const faded = cutBefore(j);
          if (piece.split && prevOut && !faded && samePhase(continued, offset, loopBeats)) {
            // The segment continues the run: no split after all.
            setLaneEnd(prevOut, piece.to, slot);
            const fadeOut = fadeOutOf(j);
            if (fadeOut.beats > 0) {
              prevOut.fade_out_beats = fadeOut.beats;
              const curve = shape(fadeOut);
              if (curve) prevOut.fade_out_curve = curve;
            }
            prevBeats += beats;
            return;
          }
          // A faded clip edge inside a section carries the phase on (S-381): a jump only if it really moves.
          const jumped =
            seg || (faded && piece.split) ? !samePhase(continued, offset, loopBeats) : mode === 'host' && continued !== offset;
          if (jumped) {
            phaseJumps.push({
              trackId: track.id,
              instanceId: slot.instance.id,
              beat: markers[piece.slot].startBeat + piece.from,
              fromOffsetBeats: continued,
            });
          }
        }
        // The covering whole bars, plus insets where the piece starts or ends inside a bar (S-373).
        const enter = Math.floor(piece.from / slot.qpb + QN_EPS) + 1;
        const enterInset = round6(piece.from - (enter - 1) * slot.qpb);
        const fadeIn = fadeInOf(j);
        const fadeOut = fadeOutOf(j);
        const out: SectionLane = {
          stem_ref: stemRef,
          enter_bar: enter,
          fade_in_beats: fadeIn.beats,
        };
        setLaneEnd(out, piece.to, slot);
        if (enterInset > 0) out.enter_inset_beats = enterInset;
        if (fadeOut.beats > 0) out.fade_out_beats = fadeOut.beats;
        // The phase at enter_bar's downbeat (the wire's anchor), wherever inside the bar the lane starts.
        out.source_offset_beats = enterInset > 0 ? wrapPhase(offset - enterInset, loopBeats) : offset;
        const gainDb = withSceneGain(gainOf(piece));
        if (gainDb) out.gain_db = gainDb;
        // Fade shapes and the gain envelope (contract 0.6.0): only when present.
        if (out.fade_in_beats > 0 && shape(fadeIn)) out.fade_in_curve = shape(fadeIn)!;
        if (fadeOut.beats > 0 && shape(fadeOut)) out.fade_out_curve = shape(fadeOut)!;
        if (lane?.gainEnvelope && lane.gainEnvelope.length > 0) {
          enveloped.push({ out, points: lane.gainEnvelope, qpb: slot.qpb, lengthBars: slot.lengthBars });
        }
        slot.lanes.push(out);
        prevOut = out;
        prevOffset = offset;
        prevBeats = beats;
      });
    }
    for (const { out, points, qpb, lengthBars } of enveloped) {
      const [start, end] = laneSpanQn(out, qpb, lengthBars);
      out.gain_points = clipGainPoints(points, start, end);
    }
    if (runs.length > 0 || placed) {
      stems[stemRef] = { trackId: track.id, sceneId: home.id, loopBars: home.loopBars, meter: home.meter };
    }
  });

  const blocks: SectionBlock[] = slots.map((slot, k) => {
    const block: SectionBlock = {
      block_id: slot.instance.id,
      kind: 'section',
      scene_id: slot.variant.sceneId,
      ...(slot.scene ? { scene_name: slot.scene.name } : {}),
      section_handle: markers[k].handle,
      length_bars: slot.lengthBars,
      time_signature: markers[k].meter,
      lanes: slot.lanes,
    };
    if (slot.treatments.length > 0) {
      block.treatments = slot.treatments
        .sort((a, b) => a.t.bar - b.t.bar || a.track - b.track || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((entry) => entry.t);
    }
    return block;
  });

  const pickup = lowerPickup(doc, slots, markers, stems);
  if (pickup) {
    // Everything after the pickup starts that much later: the first heard beat is the timeline's 0.
    for (const marker of markers) marker.startBeat += pickup.beats;
    for (const jump of phaseJumps) jump.beat += pickup.beats;
    startBeat += pickup.beats;
  }

  const lowered: LoweredArrangement = {
    blocks,
    markers,
    stems,
    phaseJumps,
    // Instance order, then track id, then the lane's own (bar, id) order.
    deferred: deferred
      .sort((a, b) => a.slot - b.slot || (a.trackId < b.trackId ? -1 : a.trackId > b.trackId ? 1 : 0) || a.order - b.order)
      .map(({ slot: _slot, order: _order, ...entry }) => entry),
    totalBars: startBar - 1,
    totalBeats: startBeat,
  };
  if (pickup) lowered.pickup = pickup;
  // Mute / solo (S-166): a MIX state — the blocks above are the same either way;
  // the stems it silences are named for the host's live gain and the contract's mix.
  const silent = Object.entries(stems)
    .filter(([, stem]) => !isTrackAudible(doc, stem.trackId, catalog))
    .map(([ref]) => ref)
    .sort();
  if (silent.length > 0) lowered.silentStems = silent;
  return lowered;
}

/**
 * The song's pickup bars (S-385) as a block of their own, before the first
 * instance's: that section's scene and meter, `pickupBars` of its bars. A
 * layer sounding at the section's downbeat (its lowered lane enters bar 1 on
 * the downbeat) carries back into the pickup from its start: the loop
 * stretch just before that downbeat, so it plays straight on into the section
 * in phase — a home layer the loop's last bars, a guest the bars before its
 * run's phase there — at the clip's level (and the gain envelope's value at
 * the downbeat). The lane's fade-in moves with its start to the pickup's,
 * no longer than the pickup. A layer silent at the downbeat (resting, starting
 * later or inside bar 1) stays silent; a missing first scene gives a silent
 * pickup. No pickup without a section to fill it.
 */
function lowerPickup(doc: ArrangementDoc, slots: readonly Slot[], markers: readonly InstanceMarker[], stems: LoweredArrangement['stems']): LoweredPickup | undefined {
  const bars = doc.pickupBars ?? 0;
  const first = slots[0];
  if (bars <= 0 || !first) return undefined;
  const beats = bars * first.qpb;
  const lanes = carryIntoPickup(first.lanes, beats, (ref) => {
    const stem = stems[ref];
    return stem ? stem.loopBars * qnPerBar(stem.meter) : undefined;
  });
  const block: SectionBlock = {
    block_id: PICKUP_BLOCK_ID,
    kind: 'section',
    scene_id: first.variant.sceneId,
    ...(first.scene ? { scene_name: first.scene.name } : {}),
    length_bars: bars,
    time_signature: markers[0].meter,
    lanes,
  };
  return { block, bars, beats, instanceId: first.instance.id };
}

/**
 * The pickup's lanes (S-385) from the section it leads in to — the rule
 * `lowerLiteral` plays and the brain refills by (`refillPickup`): each of
 * the section's lanes entering bar 1 on the downbeat carries back `beats`
 * quarter notes earlier in its loop (`loopBeatsOf` its stem; a stem it can't
 * place is left out), at its level; its fade-in moves to the pickup's start,
 * no longer than the pickup (taken off the section's lane, in place).
 */
export function carryIntoPickup(sectionLanes: SectionLane[], beats: number, loopBeatsOf: (stemRef: string) => number | undefined): SectionLane[] {
  const lanes: SectionLane[] = [];
  for (const lane of sectionLanes) {
    if ((lane.enter_bar ?? 1) !== 1 || (lane.enter_inset_beats ?? 0) > 0) continue;
    const loopBeats = loopBeatsOf(lane.stem_ref);
    if (!loopBeats || !(loopBeats > 0)) continue;
    const out: SectionLane = { stem_ref: lane.stem_ref, enter_bar: 1, fade_in_beats: 0 };
    if (lane.fade_in_beats > 0) {
      out.fade_in_beats = Math.min(lane.fade_in_beats, beats);
      if (lane.fade_in_curve) out.fade_in_curve = lane.fade_in_curve;
      lane.fade_in_beats = 0;
      delete lane.fade_in_curve;
    }
    out.source_offset_beats = wrapPhase((lane.source_offset_beats ?? 0) - beats, loopBeats);
    if (lane.gain_db) out.gain_db = lane.gain_db;
    if (lane.gain_points && lane.gain_points.length > 0) {
      const db = lane.gain_points[0].db;
      out.gain_points = [
        { beat: 0, db },
        { beat: round6(beats), db },
      ];
    }
    lanes.push(out);
  }
  return lanes;
}

/** A contract block is the pickup bars' (S-385): a section block, but no section of the song — never rerolled, duelled, a neighbour or a seam's end. */
export function isPickupBlock(block: { kind?: unknown; block_id?: unknown } | null | undefined): boolean {
  return !!block && block.kind === 'section' && block.block_id === PICKUP_BLOCK_ID;
}

/**
 * A contract's pickup block refilled from the section after it (S-385), for
 * a caller that changed that section's lanes (a remix reroll, a duel win):
 * the same blocks, the pickup's lanes rebuilt by `carryIntoPickup` and the
 * section's fade-ins moved into it. Its length and meter stay. Stems loop by
 * their `stem_refs` bars in their own meter (else the section's). Blocks
 * without a leading pickup and section come back unchanged.
 */
export function refillPickup<B extends { kind: string; block_id: string }>(blocks: readonly B[], stemRefs: Readonly<Record<string, { bars?: number; time_signature?: string | null }>>): B[] {
  const out = [...blocks];
  const pickup = out[0] as unknown as SectionBlock | undefined;
  const section = out[1] as unknown as SectionBlock | undefined;
  if (!isPickupBlock(pickup) || !section || section.kind !== 'section' || isPickupBlock(section)) return out;
  const fresh: SectionBlock = { ...section, lanes: section.lanes.map((lane) => ({ ...lane })) };
  const beats = pickup!.length_bars * qnPerBar(pickup!.time_signature);
  const lanes = carryIntoPickup(fresh.lanes, beats, (ref) => {
    const stem = stemRefs[ref];
    return stem && typeof stem.bars === 'number' ? stem.bars * qnPerBar(stem.time_signature ?? section.time_signature) : undefined;
  });
  out[0] = { ...pickup!, lanes } as unknown as B;
  out[1] = fresh as unknown as B;
  return out;
}

/** Provenance stamped on contracts made by literal lowering (drafts say what made them). */
export const LITERAL_GENERATOR = { name: 'sas-local-arranger', version: 'literal-1', seed: 0 } as const;

/** The per-stem facts only the desktop knows: its content address and labels. */
export interface LiteralStemInfo {
  content_hash: string;
  role?: string | null;
  family?: string | null;
  /** Friendly handle (kick1 …); default: the catalog track name. */
  name?: string | null;
  cold?: StemSidecar;
  tail?: StemSidecar;
}

/**
 * A complete arrangement/0 contract from a literal lowering: the blocks, plus
 * stem_refs built from the catalog (bars + the stem's own `time_signature`,
 * so cross-meter guests loop by their own length) and the desktop's stem
 * facts. For publishing a desktop arrangement (Phase 7) and for parity
 * fixtures the render compiler can run.
 */
export function toContract(
  lowered: LoweredArrangement,
  catalog: SceneCatalog,
  opts: {
    bpm: number;
    sampleRate: number;
    bundleHash: string;
    stems: Record<string, LiteralStemInfo>;
    stemGainDb?: Record<string, number>;
    stemPan?: Record<string, number>;
    master?: { target_lufs_i: number; limiter_ceiling_dbfs: number };
  }
): ArrangementContract {
  const tracks = new Map(catalog.tracks.map((track) => [track.id, track]));
  const stemRefs: ArrangementContract['stem_refs'] = {};
  for (const [ref, stem] of Object.entries(lowered.stems)) {
    const info = opts.stems[ref];
    if (!info) throw new Error(`toContract: no stem info for ${ref}`);
    const track = tracks.get(stem.trackId);
    const entry: StemRef = {
      content_hash: info.content_hash,
      scene_id: stem.sceneId,
      track_id: stem.trackId,
      role: info.role ?? track?.role ?? null,
      family: info.family ?? null,
      name: info.name ?? track?.name ?? null,
      source_name: track?.name ?? null,
      bars: stem.loopBars,
      time_signature: stem.meter,
    };
    if (info.cold) entry.cold = info.cold;
    if (info.tail) entry.tail = info.tail;
    stemRefs[ref] = entry;
  }
  const mix: ArrangementContract['mix'] = {
    stem_gain_db: opts.stemGainDb ?? {},
    master: opts.master ?? { target_lufs_i: -14, limiter_ceiling_dbfs: -1 },
  };
  if (opts.stemPan && Object.keys(opts.stemPan).length > 0) mix.stem_pan = opts.stemPan;
  if (lowered.silentStems && lowered.silentStems.length > 0) mix.stem_muted = [...lowered.silentStems]; // S-166
  return {
    contract_version: 'arrangement/0',
    bundle_hash: opts.bundleHash,
    project_bpm: opts.bpm,
    sample_rate: opts.sampleRate,
    generator: { ...LITERAL_GENERATOR },
    stem_refs: stemRefs,
    blocks: lowered.pickup ? [lowered.pickup.block, ...lowered.blocks] : lowered.blocks,
    mix,
  };
}
