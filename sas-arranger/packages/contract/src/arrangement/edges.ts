/**
 * Exact run edges (S-063c; `planGeometry(…, { edges: 'exact' })`): the last
 * of J14's approximations, replaced by windowed layer renders the desktop
 * engine makes once per stem and loop beat.
 *
 * J14 (the default, and what the cloud compiler keeps) starts every run from
 * the stem's COLD render — a mid-loop entry reads cold[offset…], so notes
 * from bars BEFORE the entry ring into it as ghost tails — and ends a
 * mid-pass run with a de-clicked cut, chopping its decay and FX tail.
 *
 * Exact edges, per lane run:
 * - entry 'cold' at loop beat 0 (the cold sidecar is exact there); 'entry' at
 *   any other loop beat (an ENTRY render: [loopBeat, loop end) from silence);
 *   'cyclic' when it carries on the previous block's run of the same stem;
 * - exit 'tail' on a pass seam (the tail sidecar); 'exitTail' mid-pass (an
 *   EXIT render: the decay after that beat, the notes after it removed);
 *   'continue' when the next block carries it on; 'cut' only where nothing is
 *   left to render — a layer the host can't render from a loop position
 *   (CatalogTrack.edgeRenders false), or a run that fades out to silence;
 *   an 'exit-only' layer (an audio recording) keeps J14's entries but gets
 *   exact exits (its insert-FX tail);
 * - a home run that re-anchors where it would carry on (a phase jump: the
 *   first instance isn't a whole number of loops) is no longer spliced: it
 *   EXITS at its phase and the next run ENTERS at its own — what the layer
 *   would really have sounded like;
 * - after an 'entry' window the next FULL pass plays COLD with the entry
 *   render's own tail summed over it (CYCLIC would wrap in tails of notes
 *   from before the entry); CYCLIC only from the following seam;
 * - a run that is ONE pass from silence ending on its seam (an entry window,
 *   or a full pass from loop beat 0) decays as that pass's own tail — an
 *   entry render's, `tailKey` — not the steady-state TAIL sidecar, which
 *   carries earlier passes' tails too (S-088);
 * - a run that starts AND stops inside one pass (bars 3–6 of an 8-bar loop)
 *   plays one SPAN render: a single pass from silence over [start, exit),
 *   whose decay is its exit tail (`spanKey`) — the steady-state exit render
 *   would assume earlier passes. Exits in later passes keep that one.
 * Every lane run gets `segments`: the renders that play it, in order.
 */
import { jsRound } from '../time';
import { canonicalJson } from './canonical';
import { PHASE_EPS, wrapPhase } from './phase';
import type { EdgeRender, GeometryRun, RunSegment, SceneId, TrackId } from './types';

/**
 * Bump when an edge render's meaning changes (it is part of every key).
 * 2: entry renders carry their tail (layerCut withTail).
 */
export const EDGE_RENDER_VERSION = 2;

function round6(x: number): number {
  const v = Number(x.toFixed(6));
  return v === 0 ? 0 : v;
}

/**
 * An edge render's cache key: canonical JSON of the version, the kind, the
 * loop beat and (a span) its end beat, 6 decimals. The host adds the stem:
 * sha256(stemRecipeHash + '\n' + key).
 */
export function edgeRenderKey(kind: EdgeRender['kind'], loopBeat: number, toBeat?: number): string {
  const key: Record<string, unknown> = { v: EDGE_RENDER_VERSION, kind, loopBeat: round6(loopBeat) };
  if (kind === 'span') key.toBeat = round6(toBeat ?? 0);
  return canonicalJson(key);
}

export interface EdgeLayer {
  stemRef: string;
  trackId?: TrackId;
  sceneId?: SceneId;
  /**
   * Which renders the host can make for this layer (CatalogTrack.edgeRenders):
   * true = all; 'exit-only' = exit renders only (entries keep J14's marks);
   * false = none (J14 entirely).
   */
  renderable: boolean | 'exit-only';
  runs: GeometryRun[];
}

/**
 * A continuing run whose phase isn't where the previous run would carry on (a
 * phase jump: the first instance isn't a whole number of loops, or a pasted
 * run): exact edges exit the previous run there and enter this one at its own
 * phase. planGeometry asks first, so it frames such a run from its own phase.
 */
export function phaseJumps(prev: GeometryRun, run: GeometryRun): boolean {
  const gap = wrapPhase(carriedPhase(prev) - run.sourceOffsetBeats, run.loopBeats);
  return prev.loopBeats !== run.loopBeats || (gap > PHASE_EPS && run.loopBeats - gap > PHASE_EPS);
}

/** The loop beat a run would carry on from at its end. */
function carriedPhase(run: GeometryRun): number {
  return wrapPhase(run.sourceOffsetBeats + run.lengthBeats, run.loopBeats);
}

/** The run fades out to silence at its end: nothing is left to ring. */
function fadesOut(run: GeometryRun): boolean {
  const last = run.envelope?.[run.envelope.length - 1];
  return !!last && last.gain === 0 && Math.abs(last.beat - (run.startBeat + run.lengthBeats)) <= PHASE_EPS;
}

const KIND_ORDER: Record<EdgeRender['kind'], number> = { entry: 0, exit: 1, span: 2 };

/**
 * Re-mark every lane run's edges for exact rendering (runs are edited in
 * place; frames must already be assigned when `fpb` is given) and return the
 * renders they need, once per (stem, kind, beats), in layer order.
 * `carriedFrom` maps a continuing run to the run it carries on.
 *
 * Three passes: the marks (a phase jump can still change an EARLIER run's
 * exit), then which renders each run plays (a run that starts and stops in
 * one pass plays one SPAN render instead of an entry and an exit), then the
 * segments.
 */
export function applyExactEdges(layers: EdgeLayer[], carriedFrom: ReadonlyMap<GeometryRun, GeometryRun>, fpb: number | null): EdgeRender[] {
  const renders = new Map<string, EdgeRender>();
  const need = (layer: EdgeLayer, kind: EdgeRender['kind'], run: GeometryRun, loopBeat: number, toBeat?: number): string => {
    const beat = round6(loopBeat);
    const key = edgeRenderKey(kind, beat, toBeat);
    const id = `${layer.stemRef}\u0000${key}`;
    const known = renders.get(id);
    if (known) {
      known.uses++;
      return key;
    }
    const render: EdgeRender = { kind, stemRef: layer.stemRef, loopBeat: beat, loopBeats: run.loopBeats, uses: 1, key };
    if (kind === 'span') render.toBeat = round6(toBeat ?? 0);
    if (kind !== 'exit') render.withTail = true;
    if (layer.trackId !== undefined) render.trackId = layer.trackId;
    if (layer.sceneId !== undefined) render.sceneId = layer.sceneId;
    if (fpb !== null) {
      const n = jsRound(run.loopBeats * fpb);
      render.loopFrames = n;
      render.loopFrame = n > 0 ? ((jsRound(beat * fpb) % n) + n) % n : 0;
      if (kind === 'span') render.toFrame = jsRound(render.toBeat! * fpb);
    }
    renders.set(id, render);
    return key;
  };

  const markExit = (run: GeometryRun, phase: number): void => {
    delete run.exitLoopBeat;
    if (phase <= PHASE_EPS || run.loopBeats - phase <= PHASE_EPS) {
      run.exit = 'tail';
    } else if (fadesOut(run)) {
      run.exit = 'cut';
    } else {
      run.exit = 'exitTail';
      run.exitLoopBeat = round6(phase);
    }
  };

  /** `entries` false (an exit-only layer): a mid-loop start keeps J14's 'cold' (cold[offset…]). */
  const markEntry = (run: GeometryRun, entries: boolean): void => {
    run.coldEndBeat = run.startBeat + Math.min(run.lengthBeats, run.loopBeats - run.sourceOffsetBeats);
    if (run.startFrame !== undefined && run.endFrame !== undefined && run.loopFrames !== undefined && run.sourceOffsetFrames !== undefined) {
      run.coldEndFrame = Math.min(run.startFrame - run.sourceOffsetFrames + run.loopFrames, run.endFrame);
    }
    delete run.entryLoopBeat;
    if (run.sourceOffsetBeats <= PHASE_EPS || !entries) {
      run.entry = 'cold';
      return;
    }
    run.entry = 'entry';
    run.entryLoopBeat = round6(run.sourceOffsetBeats);
  };

  // 1. The marks.
  for (const layer of layers) {
    if (layer.renderable === false) continue; // its marks stay J14's (segments below)
    const entries = layer.renderable === true;
    for (const run of layer.runs) {
      if (run.kind !== 'lane') continue;
      const prev = run.continues ? carriedFrom.get(run) : undefined;
      if (prev) {
        // A phase jump: the run re-anchors where the previous one would carry on.
        if (phaseJumps(prev, run)) {
          markExit(prev, carriedPhase(prev));
          delete run.continues;
          markEntry(run, entries);
        }
      } else if (run.entry === 'cold') {
        markEntry(run, entries);
      }
      if (run.exit === 'cut') markExit(run, wrapPhase(run.sourceOffsetBeats + run.lengthBeats, run.loopBeats));
    }
  }

  // 2. The renders each run plays (the marks are final now). An exit-only layer gets exit renders only.
  for (const layer of layers) {
    if (layer.renderable === false) continue;
    const all = layer.renderable === true;
    for (const run of layer.runs) {
      if (run.kind !== 'lane') continue;
      delete run.entryKey;
      delete run.exitKey;
      delete run.tailKey;
      delete run.spanKey;
      const fromSilence = run.entry === 'cold' || run.entry === 'entry';
      const onePass = run.passes.length === 1;
      if (all && fromSilence && onePass && run.exit === 'exitTail') {
        // Starts and stops inside one pass: ONE pass from silence over [start, exit), whose decay is its tail.
        run.spanKey = need(layer, 'span', run, run.sourceOffsetBeats, run.exitLoopBeat);
        continue;
      }
      if (run.entry === 'entry') run.entryKey = need(layer, 'entry', run, run.sourceOffsetBeats);
      if (run.exit === 'exitTail') run.exitKey = need(layer, 'exit', run, run.exitLoopBeat!);
      // One pass from silence ending on its seam decays as its own pass's tail.
      if (all && run.exit === 'tail' && onePass && fromSilence) {
        run.tailKey = run.entry === 'entry' ? run.entryKey : need(layer, 'entry', run, 0);
      }
    }
  }

  // 3. The segments.
  for (const layer of layers) {
    for (const run of layer.runs) if (run.kind === 'lane') run.segments = segmentsOf(run, fpb);
  }

  const order = new Map(layers.map((layer, i) => [layer.stemRef, i]));
  return [...renders.values()].sort(
    (a, b) =>
      (order.get(a.stemRef) ?? 0) - (order.get(b.stemRef) ?? 0) ||
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      a.loopBeat - b.loopBeat ||
      (a.toBeat ?? 0) - (b.toBeat ?? 0)
  );
}

/**
 * A lane run as the renders that play it, from its (final) marks. Seams are
 * where its reads wrap: every pass after the first starts on one.
 */
function segmentsOf(run: GeometryRun, fpb: number | null): RunSegment[] {
  const end = run.startBeat + run.lengthBeats;
  const seams = run.passes.slice(1).map((p) => ({ beat: p.startBeat, frame: p.startFrame }));
  const out: RunSegment[] = [];
  const push = (
    source: RunSegment['source'],
    from: { beat: number; frame?: number },
    to: { beat: number; frame?: number } | null,
    offset: { beats: number; frames?: number },
    extra: Partial<RunSegment> = {}
  ): void => {
    const segment: RunSegment = { source, startBeat: from.beat, sourceOffsetBeats: offset.beats, ...extra };
    if (to) segment.endBeat = to.beat;
    if (from.frame !== undefined) segment.startFrame = from.frame;
    if (to?.frame !== undefined) segment.endFrame = to.frame;
    if (offset.frames !== undefined) segment.sourceOffsetFrames = offset.frames;
    out.push(segment);
  };
  const start = { beat: run.startBeat, frame: run.startFrame };
  const stop = { beat: end, frame: run.endFrame };
  const zero = { beats: 0, frames: run.startFrame !== undefined ? 0 : undefined };
  const phase = { beats: run.sourceOffsetBeats, frames: run.sourceOffsetFrames };
  /**
   * An entry render read past its window: its tail. The window is the render's
   * own [start phase, loop end) — loopFrames − loopFrame frames into the file.
   */
  const entryTail = (at: { beat: number; frame?: number }, key: string | undefined): void =>
    push('entry', at, null, {
      beats: run.loopBeats - run.sourceOffsetBeats,
      frames:
        at.frame !== undefined && run.loopFrames !== undefined && run.sourceOffsetFrames !== undefined
          ? run.loopFrames - run.sourceOffsetFrames
          : undefined,
    }, { key });

  if (run.spanKey) {
    // One pass from silence over [start, exit): its window, then its own tail from the exit.
    const windowFrames =
      fpb !== null && run.sourceOffsetFrames !== undefined && run.exitLoopBeat !== undefined
        ? jsRound(run.exitLoopBeat * fpb) - run.sourceOffsetFrames
        : undefined;
    push('span', start, stop, zero, { key: run.spanKey });
    push('span', stop, null, { beats: run.lengthBeats, frames: stop.frame !== undefined ? windowFrames : undefined }, { key: run.spanKey });
    return out;
  }

  if (run.entry === 'cyclic') {
    push('cyclic', start, stop, phase, { loops: true });
  } else if (run.entry === 'entry') {
    push('entry', start, seams[0] ?? stop, zero, { key: run.entryKey });
    if (seams[0]) {
      push('cold', seams[0], seams[1] ?? stop, zero);
      entryTail(seams[0], run.entryKey);
      if (seams[1]) push('cyclic', seams[1], stop, zero, { loops: true });
    }
  } else {
    // 'cold': a pass from silence (at loop beat 0; a layer without edge renders reads cold[offset…]).
    push('cold', start, seams[0] ?? stop, phase);
    if (seams[0]) push('cyclic', seams[0], stop, zero, { loops: true });
  }

  if (run.exit === 'tail') {
    // One pass from silence ending on its seam decays as that pass's own tail; otherwise the steady state's.
    if (run.tailKey) entryTail(stop, run.tailKey);
    else push('tail', stop, null, zero);
  } else if (run.exit === 'exitTail') {
    push('exit', stop, null, zero, { key: run.exitKey });
  }
  return out;
}
