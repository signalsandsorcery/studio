/**
 * What the phone plays (S-198, D-081 point 9): the arrangement AS IT IS on
 * this device — synced or not — planned the way the cloud compiler reads it
 * (`planGeometry`, compiler frames, every treatment carved), so an edit is
 * heard at once and sounds like the cloud preview. Then every voice that
 * plays, in timeline frames: each run cut at its loop seams (source(t) =
 * (sourceOffsetFrames + t − startFrame) mod N), each treatment clip; the
 * engine schedules the ones near the playhead. Pure, tested.
 *
 * The synced head's push gain and pan ride along (stem_gain_db, stem_pan).
 * Not on the phone (the desktop and the cloud have them): exact edge renders
 * and stem tails (a run reads its loop stem throughout), bus FX, track FX and
 * faders.
 */
import {
  lowerLiteral,
  planGeometry,
  type ArrangementContract,
  type ArrangementDoc,
  type ArrangementGeometry,
  type SceneCatalog,
  type TrackId,
} from '@signalsandsorcery/arranger-contract';

export interface LivePlan {
  geometry: ArrangementGeometry;
  bpm: number;
  sampleRate: number;
  /** stem ref → content hash (what to fetch), from the synced head's contract. */
  hashOf: Record<string, string>;
  /** Rows silent now: the arrangement's M / S, and what the desktop composer silences. */
  silent: ReadonlySet<TrackId>;
  /** The artist's pan per row (−1..1), from the synced mix; absent = centre. */
  pan: Partial<Record<TrackId, number>>;
  totalFrames: number;
}

export interface Voice {
  /** Stable across replans of the same plan region (the engine schedules each once). */
  id: string;
  /** A stem (by content hash), or a treatment job's rendered output. */
  hash?: string;
  job?: string;
  output?: string;
  trackId?: TrackId;
  /** Timeline frames: [startFrame, startFrame + lengthFrames). */
  startFrame: number;
  lengthFrames: number;
  /** Where in its source it starts. */
  offsetFrame: number;
  /** Static linear gain (lane gain, a clip's gain). */
  gain: number;
  /** Gain automation in TIMELINE frames, linear between points, held after the last. */
  envelope?: Array<{ frame: number; gain: number }>;
}

const dbToGain = (db: number): number => (db === 0 ? 1 : Math.pow(10, db / 20));
/** Each plan's push gains by stem ref (kept beside the plan, so a LivePlan stays plain data). */
const stemGains = new WeakMap<LivePlan, Record<string, number>>();

export function livePlan(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  opts: {
    bpm: number;
    sampleRate: number;
    stemRefs?: ArrangementContract['stem_refs'] | null;
    /** The synced head's mix: the artist's push gain and pan per stem (as the cloud preview applies them). */
    mix?: Pick<ArrangementContract['mix'], 'stem_gain_db' | 'stem_pan'> | null;
    /** Legacy bundles carried composer-side silences; ignored for parity with desktop and cloud renders. */
    composerSilenced?: Iterable<TrackId>;
  }
): LivePlan {
  const lowered = lowerLiteral(doc, catalog);
  const geometry = planGeometry(lowered, catalog, { bpm: opts.bpm, sampleRate: opts.sampleRate }, { frames: 'compiler', carve: 'all' });
  const refs = opts.stemRefs ?? {};
  const hashOf: Record<string, string> = {};
  const want = new Map<string, { trackId?: string; sceneId?: string }>();
  for (const layer of geometry.layers) want.set(layer.stemRef, { trackId: layer.trackId, sceneId: layer.sceneId });
  for (const job of geometry.treatments ?? []) if (!want.has(job.stemRef)) want.set(job.stemRef, { trackId: job.trackId, sceneId: job.sceneId });
  for (const [stemRef, at] of want) {
    const ref = refs[stemRef] ?? Object.values(refs).find((r) => r.track_id === at.trackId && (!at.sceneId || r.scene_id === at.sceneId));
    if (ref?.content_hash) hashOf[stemRef] = ref.content_hash;
  }
  const silent = new Set<TrackId>();
  for (const ref of lowered.silentStems ?? []) {
    const trackId = lowered.stems[ref]?.trackId;
    if (trackId) silent.add(trackId);
  }
  // The push gain rides on every voice of the stem; pan is per row (the engine's panner).
  const stemGain: Record<string, number> = {};
  const pan: Partial<Record<TrackId, number>> = {};
  for (const [ref, db] of Object.entries(opts.mix?.stem_gain_db ?? {})) if (Number.isFinite(db) && db !== 0) stemGain[ref] = dbToGain(db);
  for (const [ref, value] of Object.entries(opts.mix?.stem_pan ?? {})) {
    const trackId = refs[ref]?.track_id as TrackId | undefined;
    if (trackId && Number.isFinite(value) && value !== 0) pan[trackId] = Math.max(-1, Math.min(1, value));
  }
  const plan: LivePlan = { geometry, bpm: opts.bpm, sampleRate: opts.sampleRate, hashOf, silent, pan, totalFrames: geometry.totalFrames ?? 0 };
  stemGains.set(plan, stemGain);
  return plan;
}

/** Every voice of the plan, sorted by start. Stems without a hash (not uploaded yet) are left out. */
export function liveVoices(plan: LivePlan): Voice[] {
  const voices: Voice[] = [];
  const push = stemGains.get(plan) ?? {};
  for (const layer of plan.geometry.layers) {
    const hash = plan.hashOf[layer.stemRef];
    if (!hash) continue;
    layer.runs.forEach((run, r) => {
      const n = run.loopFrames ?? 0;
      const start = run.startFrame ?? 0;
      const end = run.endFrame ?? start;
      if (n <= 0 || end <= start) return;
      const envelope = run.envelope?.filter((p) => p.frame !== undefined).map((p) => ({ frame: p.frame!, gain: p.gain }));
      let t = start;
      let s = ((run.sourceOffsetFrames ?? 0) % n + n) % n;
      let k = 0;
      while (t < end) {
        const length = Math.min(end - t, n - s);
        voices.push({
          id: `${layer.stemRef}|${r}|${run.startFrame}|${k}`,
          hash,
          trackId: layer.trackId,
          startFrame: t,
          lengthFrames: length,
          offsetFrame: s,
          gain: dbToGain(run.gainDb) * (run.crescendo ?? 1) * (push[layer.stemRef] ?? 1),
          envelope: envelope && envelope.length > 0 ? envelope : undefined,
        });
        t += length;
        s = 0;
        k++;
      }
    });
  }
  for (const job of plan.geometry.treatments ?? []) {
    if (!plan.hashOf[job.stemRef]) continue;
    const base = job.startFrame ?? Math.round((job.startBeat * 60 * plan.sampleRate) / plan.bpm);
    job.clips.forEach((clip, i) => {
      const offset = clip.offsetFrames ?? Math.round((clip.offsetBeats * 60 * plan.sampleRate) / plan.bpm);
      const length = clip.lengthFrames ?? Math.round((clip.lengthBeats * 60 * plan.sampleRate) / plan.bpm);
      if (length <= 0) return;
      voices.push({
        id: `t|${job.key}|${base}|${i}`,
        job: job.key,
        output: clip.source,
        trackId: job.trackId,
        startFrame: base + offset,
        lengthFrames: length,
        offsetFrame: 0,
        gain: clip.gain * (push[job.stemRef] ?? 1),
        envelope: clip.envelope?.map((p) => ({ frame: base + offset + p.frame, gain: p.gain })),
      });
    });
  }
  return voices.sort((a, b) => a.startFrame - b.startFrame || (a.id < b.id ? -1 : 1));
}

/** The voices sounding anywhere in [from, to) (timeline frames). */
export function voicesBetween(voices: readonly Voice[], from: number, to: number): Voice[] {
  return voices.filter((v) => v.startFrame < to && v.startFrame + v.lengthFrames > from);
}

/**
 * The timeline stretches the next `look` frames of playback cover from
 * `position`, given a loop ([start, end) frames, or null): wrapping at the
 * loop's end back to its start. Each: [from, to) and how far into the look
 * it begins (to place it in context time).
 */
export function lookAhead(position: number, look: number, loop: { start: number; end: number } | null): Array<{ from: number; to: number; after: number }> {
  if (!loop || loop.end <= loop.start || position >= loop.end || position < loop.start) return [{ from: position, to: position + look, after: 0 }];
  const out: Array<{ from: number; to: number; after: number }> = [];
  let at = position;
  let after = 0;
  while (after < look) {
    const to = Math.min(loop.end, at + (look - after));
    out.push({ from: at, to, after });
    after += to - at;
    at = loop.start;
    if (loop.end - loop.start <= 0) break;
  }
  return out;
}

/** Linear gain of an envelope at a timeline frame (held before the first point and after the last). */
export function envelopeAt(envelope: ReadonlyArray<{ frame: number; gain: number }>, frame: number): number {
  if (envelope.length === 0) return 1;
  if (frame <= envelope[0].frame) return envelope[0].gain;
  for (let i = 1; i < envelope.length; i++) {
    const a = envelope[i - 1];
    const b = envelope[i];
    if (frame <= b.frame) return b.frame === a.frame ? b.gain : a.gain + ((b.gain - a.gain) * (frame - a.frame)) / (b.frame - a.frame);
  }
  return envelope[envelope.length - 1].gain;
}
