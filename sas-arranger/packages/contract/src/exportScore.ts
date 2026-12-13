/**
 * The export's resolved SCORE (S-311, phase C, D-130 / D-131; exportVersion
 * 1.2.0): everything a visual tool needs to follow the music, resolved by the
 * arrangement's own code so no consumer reads a project file — the tempo and
 * meter maps, the bar grid, the sections, and per layer where it sounds (its
 * spans, with level and fades), the effects placed on it, and, when the user
 * asks for them, the notes it plays in arrangement frames.
 *
 * - Spans are the lowering's lanes (the runs `exportArrangementPayload`
 *   hashes), one each, placed on the song grid.
 * - Notes are each layer's loop MIDI read through the geometry's runs
 *   (`planGeometry`, carve 'all', j15 frames): the looped-source rule the
 *   audio plays by, so loop wraps, phase offsets and segments, guests carried
 *   across sections and bar loops all land where the audio does. Bars an
 *   effect replaces carry no notes.
 *
 * Every frame is at the export's `sampleRate`: frame(beat) = jsRound(beat ×
 * 60 × sampleRate / bpm), from the song start (export/SPEC.md "Timing").
 * Pickup bars (S-385, exportVersion 1.3.0) are song bars 0, −1 … before bar
 * 1: the song starts at the first of them (frame 0), the bar grid, the maps
 * and the spans begin there, and `pickup` says which section they lead in to.
 * The song's words (S-409, exportVersion 1.4.0) ride on the sections: the host
 * passes each placement's lines and role from its song lyric document, and
 * when the song has any words every section carries `lyrics` (no lines = no
 * words there).
 * `scoreHash` is the SHA-256 of `exportScorePayload`'s canonical JSON and
 * `lyricsHash` of `exportLyricsPayload`'s; the host hashes them (this package
 * stays platform-neutral).
 */
import { planGeometry } from './arrangement/geometry';
import type { GeometryRun, LoweredArrangement, SceneCatalog, TreatmentJob } from './arrangement/types';
import { loopRange } from './loops';
import { jsRound, qnPerBar } from './time';

/** The order of a note tuple's fields (`score.noteFields`). */
export const SCORE_NOTE_FIELDS = ['frame', 'pitch', 'velocity', 'durationFrames'] as const;

/** A layer's part of the band. */
export type ScoreBucket = 'drums' | 'bass' | 'harmony' | 'top';
/** A drum-kit piece. */
export type DrumClass = 'kick' | 'snare' | 'hat' | 'perc' | 'cymbal' | 'unknown';

export interface ScoreTempoV1 {
  /** 1-based song bar where this tempo starts. */
  bar: number;
  /** Quarter notes from the song start. */
  beat: number;
  frame: number;
  /** Quarter notes per minute. */
  bpm: number;
}

export interface ScoreMeterV1 {
  bar: number;
  beat: number;
  frame: number;
  numerator: number;
  denominator: number;
}

export interface ScoreBarV1 {
  /** Song bar: 1-based from the first section's downbeat; the pickup's bars (1.3.0) are 0, −1 … */
  index: number;
  startFrame: number;
  lengthFrames: number;
}

/** The song's pickup bars (S-385, 1.3.0): before bar 1, filled by the first section's loop. */
export interface ScorePickupV1 {
  /** Its first song bar: 1 − bars. */
  firstBar: number;
  bars: number;
  /** The section it leads in to (= sections[0].instanceId) and the scene whose loop it plays. */
  instanceId: string;
  sourceSceneId: string;
}

export interface ScoreSectionV1 {
  /** = arrangement.instances[].instanceId. */
  instanceId: string;
  /** The scene this section plays (an instance of it). */
  sourceSceneId: string;
  /** Its first song bar (1-based). */
  firstBar: number;
  lengthBars: number;
  /** The section's part in the song form (1.4.0: the host's reading, lower-case: verse, chorus, bridge …); absent when it gives none. */
  role?: string;
  /** The words sung here (1.4.0); on every section when the song has words, absent on all when it has none. */
  lyrics?: ScoreLyricsV1;
}

/** A section's words (S-409, 1.4.0). */
export interface ScoreLyricsV1 {
  /** One line per sung phrase, in order, as written; [] when nothing is sung here. A repeat (a chorus) carries its words in full. */
  lines: string[];
}

export interface ScoreFadeV1 {
  frames: number;
  /** As export/SPEC.md "Fades" (equalPower · linear · exponential · sCurve). */
  curve: string;
}

/** Where a layer sounds in one section: one lane of the arrangement, on the song grid. */
export interface ScoreSpanV1 {
  /** The section's instance id; `pickup` (1.3.0) in the pickup bars. */
  section: string;
  /** First song bar played (1-based; ≤ 0 in the pickup). Since contract 0.12.0 (S-373) a span may start inside it: `startFrame` says where. */
  startBar: number;
  /** First song bar NOT played. A span may stop inside the bar before it: `endFrame` says where. */
  endBar: number;
  startFrame: number;
  /** Exclusive. */
  endFrame: number;
  /** It carries on the previous section's span without a seam (same run: no restart, no fade). */
  continues?: true;
  /** The lane's level, dB: its gain plus its scene's gain. */
  gainDb: number;
  /** Its gain envelope: dB on top of gainDb, linear in dB between points; [] when none. */
  gainPoints: Array<{ frame: number; db: number }>;
  fadeIn?: ScoreFadeV1;
  fadeOut?: ScoreFadeV1;
}

/** An effect placed on the layer that sounds. */
export interface ScoreTreatmentV1 {
  section: string;
  type: string;
  /** Section-local, 1-based; `bars` long. */
  bar: number;
  bars: number;
  /** 'replace': the layer's own audio is replaced there (no notes); 'add': it plays on top. */
  mode: 'replace' | 'add';
  /** Its bars, widened to where it sounds (a riser starts before its bar, a hit can ring past it). */
  startFrame: number;
  endFrame: number;
  params: Record<string, number | string>;
  gainDb: number;
}

/** [frame, pitch 0–127, velocity 1–127, durationFrames] — `SCORE_NOTE_FIELDS`. */
export type ScoreNoteV1 = [frame: number, pitch: number, velocity: number, durationFrames: number];

export interface ScoreLayerV1 {
  /** The catalog track id (= files[].layerIds). */
  layerId: string;
  name: string | null;
  /** The layer's instrument role (kicks, bass, pads, lead …), or null. */
  role: string | null;
  bucket: ScoreBucket | null;
  /** A drum-kit piece; 'kit' = a whole kit on one layer, its pieces in `drumMap`. */
  drumClass?: DrumClass | 'kit';
  /** 'kit' only, with notes: each played pitch's piece (General MIDI). */
  drumMap?: Record<string, DrumClass>;
  /** The arrangement's mute / solo silences it: no spans, effects or notes. */
  silent?: true;
  /** In timeline order. */
  spans: ScoreSpanV1[];
  /** In timeline order. */
  treatments: ScoreTreatmentV1[];
  /** Only when the export includes notes and the layer has MIDI; sorted. */
  notes?: ScoreNoteV1[];
}

export interface ExportScoreV1 {
  v: 1;
  /** Present when the score includes notes. */
  noteFields?: typeof SCORE_NOTE_FIELDS;
  /** One entry today: the tempo is constant. */
  tempoMap: ScoreTempoV1[];
  /** An entry at bar 1 and wherever a section's meter differs from the previous section's. */
  meterMap: ScoreMeterV1[];
  bars: ScoreBarV1[];
  sections: ScoreSectionV1[];
  /** The pickup bars (S-385, 1.3.0); absent when the song has none. */
  pickup?: ScorePickupV1;
  /** Sorted by layerId. */
  layers: ScoreLayerV1[];
  /** The song's key and chords through time (1.5.0); absent when the host gives no scene harmony (every file before 1.5). */
  harmony?: ScoreHarmonyV1;
}

/** A key: tonic as the scene spells it (C, F#, Bb …) and its mode, lower-case (major, minor, dorian …). */
export interface ScoreKeyV1 {
  tonic: string;
  mode: string;
}

/** Where a key starts (1.5.0); `key` null = no key is known from there on. */
export interface ScoreKeyChangeV1 {
  /** Song bar (the pickup's are 0, −1 …). */
  bar: number;
  /** Quarter notes from the song start. */
  beat: number;
  frame: number;
  key: ScoreKeyV1 | null;
}

/**
 * One chord event (1.5.0): the chord the section's scene plans from `beat` to `endBeat`. The events partition
 * the song from frame 0 to the last bar's end. `symbol` null = no chord is known there (the scene has no chord
 * plan, or none at those beats) — never "silence" and never a guess.
 */
export interface ScoreChordV1 {
  /** The section's instance id; `pickup` in the pickup bars. */
  section: string;
  /** The song bar it starts in. */
  bar: number;
  /** Quarter notes from the song start; exclusive end. */
  beat: number;
  endBeat: number;
  startFrame: number;
  /** Exclusive. */
  endFrame: number;
  /** As the app spells it: C, Cm, C7, Cmaj7, Cm7b5, Csus4 …; null = unknown. */
  symbol: string | null;
  root: string | null;
  /** The chord type: maj, min, 7, maj7, min7, m7b5, dim, dim7, aug, sus2, sus4, 6, m6, 9, maj9, min9, add9, m(add9) — or the stored name. */
  quality: string | null;
  /** A named bass note (a slash chord); null when the plan names none. */
  bass: string | null;
  /** The chord's pitch classes (0 = C … 11 = B): the root first, then upward by interval; null when unknown. */
  pitchClasses: number[] | null;
}

/** The song's harmony as its scenes plan it (1.5.0). */
export interface ScoreHarmonyV1 {
  /** Where it comes from: each section's scene chord plan, tiled through its loop as its home layers play it. Not detected from audio. */
  source: 'scene-chords';
  /** The song's one key: set when every section with a key agrees (keyStatus single or partial); null when the key changes or none is known. */
  key: ScoreKeyV1 | null;
  /** single: one key, every section; partial: one key, but some sections have none; changes: more than one; unknown: none. */
  keyStatus: 'single' | 'partial' | 'changes' | 'unknown';
  /** An entry at the song's first bar and wherever the key (or knowing it) changes. */
  keyMap: ScoreKeyChangeV1[];
  /** Contiguous from frame 0 to the last bar's end, in song order. */
  chords: ScoreChordV1[];
  /** The concert pitch the instruments are tuned to. */
  tuning: ScoreTuningV1;
}

export interface ScoreTuningV1 {
  /** A4 in Hz. */
  a4Hz: number;
  /** authored: the project sets it; assumed: the instruments' default, not checked against the audio (recordings and loops may differ). */
  status: 'authored' | 'assumed';
}

/** One chord of a scene's plan, in quarter notes from the scene loop's start (1.5.0). */
export interface ScoreChordInput {
  startQn: number;
  endQn: number;
  root: string;
  quality: string;
  /** Default `${root}${quality}`. */
  symbol?: string;
  bass?: string | null;
  pitchClasses?: readonly number[] | null;
}

/** A scene's harmony as the host stores it (1.5.0): its key and its chord plan; absent / null = not known. */
export interface ScoreSceneHarmonyInput {
  key?: ScoreKeyV1 | null;
  chords?: readonly ScoreChordInput[] | null;
}

/** One loop note, as the project stores a layer's MIDI: quarter notes from the loop's start. */
export interface LoopNote {
  startTime: number;
  duration: number;
  pitch: number;
  velocity: number;
}

export interface ScoreTrackInput {
  /** The layer's instrument role, normalised by the host (kicks, snares, bass, pads, …). */
  role?: string | null;
  /** Its loop's notes; absent for an audio layer. */
  notes?: readonly LoopNote[] | null;
}

/** What the host knows of a section beyond the arrangement (S-409): from the song's lyric document. */
export interface ScoreSectionInput {
  /** Its part in the song form, as the host reads it (verse, chorus, bridge …); trimmed and lower-cased; empty = none. */
  role?: string | null;
  /** The words sung in this placement, one line per phrase; a repeat's words already resolved. */
  lyrics?: readonly string[] | null;
}

export interface ExportScoreInput {
  /** lowerLiteral(doc, catalog) — the same lowering as the export's hashes. */
  lowered: LoweredArrangement;
  catalog: SceneCatalog;
  bpm: number;
  sampleRate: number;
  /** Per catalog track id. */
  tracks?: Readonly<Record<string, ScoreTrackInput>>;
  /** Include the notes (the export's `options.scoreNotes`). Default false. */
  notes?: boolean;
  /** Per instance id (1.4.0): each section's role and words; ids not in the arrangement are ignored. */
  sections?: Readonly<Record<string, ScoreSectionInput>>;
  /**
   * Per scene id (1.5.0): each scene's key and chord plan. Given (even `{}`), the score carries `harmony`, with
   * every section of a scene the host says nothing about unknown; absent, it carries none (a 1.4-shaped score).
   */
  scenes?: Readonly<Record<string, ScoreSceneHarmonyInput>>;
  /** The concert pitch (1.5.0). Default `{ a4Hz: 440, status: 'assumed' }`. */
  tuning?: ScoreTuningV1;
}

const BUCKETS: Record<ScoreBucket, readonly string[]> = {
  drums: ['drums', 'kicks', 'snares', 'hats', 'perc', 'cymbals'],
  bass: ['bass', '808s'],
  harmony: ['keys', 'pads', 'chords', 'strings', 'brass', 'winds', 'plucked', 'atmospheres'],
  top: ['lead', 'arp', 'bells', 'vocals', 'fx'],
};
const BUCKET_OF = new Map<string, ScoreBucket>(
  (Object.entries(BUCKETS) as Array<[ScoreBucket, readonly string[]]>).flatMap(([bucket, roles]) => roles.map((r): [string, ScoreBucket] => [r, bucket]))
);
const DRUM_CLASS_OF: Readonly<Record<string, DrumClass | 'kit'>> = {
  kicks: 'kick',
  snares: 'snare',
  hats: 'hat',
  perc: 'perc',
  cymbals: 'cymbal',
  drums: 'kit',
};

/** A role's bucket (export/SPEC.md "Score"); null for an unknown or absent role. */
export function scoreBucket(role: string | null | undefined): ScoreBucket | null {
  return (role && BUCKET_OF.get(role)) || null;
}

/** A role's drum class: one kit piece, 'kit' (a whole kit), or null (not drums; 808s are bass). */
export function scoreDrumClass(role: string | null | undefined): DrumClass | 'kit' | null {
  return (role && DRUM_CLASS_OF[role]) || null;
}

/** A General MIDI drum note's piece. */
export function gmDrumClass(pitch: number): DrumClass {
  if (pitch === 35 || pitch === 36) return 'kick';
  if (pitch >= 37 && pitch <= 40) return 'snare';
  if (pitch === 42 || pitch === 44 || pitch === 46) return 'hat';
  if ([49, 51, 52, 53, 55, 57, 59].includes(pitch)) return 'cymbal';
  if (pitch >= 35 && pitch <= 81) return 'perc';
  return 'unknown';
}

/** Effects that replace their lane's audio (the render compiler's carving types, as planGeometry's); the rest play on top. */
const REPLACING = new Set(['fill_roll8', 'fill_roll16', 'fill_accel', 'stutter', 'reverse_bar', 'gap', 'hp_sweep', 'lp_sweep', 'tape_stop', 'loop']);

const mod = (a: number, n: number): number => ((a % n) + n) % n;
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** The score of a lowered arrangement (see the module comment). */
export function exportScore(input: ExportScoreInput): ExportScoreV1 {
  const { lowered, catalog, bpm, sampleRate } = input;
  const withNotes = input.notes === true;
  const fpq = (sampleRate * 60) / bpm;
  const frame = (beat: number): number => jsRound(beat * fpq);
  // The pickup bars (S-385) sit before bar 1 as a block of their own: placed like a section, starting the song.
  const pickup = lowered.pickup;
  const pickupMarker = pickup
    ? { blockId: pickup.block.block_id, startBar: 1 - pickup.bars, startBeat: 0, lengthBars: pickup.bars, meter: pickup.block.time_signature }
    : null;
  const markers = lowered.markers;
  const placed = pickupMarker ? [pickupMarker, ...markers] : markers;
  const markerOf = new Map<string, { startBar: number; startBeat: number }>(placed.map((m) => [m.blockId, m]));
  const blocksInOrder = pickup ? [pickup.block, ...lowered.blocks] : lowered.blocks;

  // --- timing: tempo, meters, bars, sections ---------------------------------
  const tempoMap: ScoreTempoV1[] = [{ bar: pickup ? 1 - pickup.bars : 1, beat: 0, frame: 0, bpm }];
  const meterMap: ScoreMeterV1[] = [];
  const bars: ScoreBarV1[] = [];
  const sections: ScoreSectionV1[] = [];
  let meter: string | null = null;
  for (const m of placed) {
    const qpb = qnPerBar(m.meter);
    if (m.meter !== meter) {
      meter = m.meter;
      const [numerator, denominator] = m.meter.split('/').map(Number);
      meterMap.push({ bar: m.startBar, beat: m.startBeat, frame: frame(m.startBeat), numerator, denominator });
    }
    for (let b = 0; b < m.lengthBars; b++) {
      const start = frame(m.startBeat + b * qpb);
      bars.push({ index: m.startBar + b, startFrame: start, lengthFrames: frame(m.startBeat + (b + 1) * qpb) - start });
    }
  }
  // The host's roles and words (S-409): a song with words gives every section its lines, so no lines means none sung there.
  const extra = input.sections ?? {};
  const own = (id: string): ScoreSectionInput | undefined => (Object.prototype.hasOwnProperty.call(extra, id) ? extra[id] : undefined);
  const hasWords = markers.some((m) => (own(m.instanceId)?.lyrics?.length ?? 0) > 0);
  for (const m of markers) {
    const section: ScoreSectionV1 = { instanceId: m.instanceId, sourceSceneId: m.sceneId, firstBar: m.startBar, lengthBars: m.lengthBars };
    const role = own(m.instanceId)?.role?.trim().toLowerCase();
    if (role) section.role = role;
    if (hasWords) section.lyrics = { lines: [...(own(m.instanceId)?.lyrics ?? [])] };
    sections.push(section);
  }

  // --- spans: one per lowered lane --------------------------------------------
  const layerOf = (stemRef: string): string => lowered.stems[stemRef]?.trackId ?? stemRef;
  const spans = new Map<string, ScoreSpanV1[]>();
  /** stem_ref → it plays to the end of block i with no fade-out (the next block's bar-1 lane may carry it on). */
  let reachingEnd = new Set<string>();
  for (const block of blocksInOrder) {
    const m = markerOf.get(block.block_id);
    if (!m) continue;
    const qpb = qnPerBar(block.time_signature);
    const lengthBars = Math.trunc(block.length_bars);
    const next = new Set<string>();
    for (const lane of block.lanes) {
      const enter = Math.max(1, Math.trunc(lane.enter_bar ?? 1));
      const end = Math.min(lengthBars + 1, lane.exit_bar ? Math.trunc(lane.exit_bar) : lengthBars + 1);
      if (end <= enter) continue;
      // Beat-resolution edges (S-373): the bars stay the ones it touches; its frames say where inside them it starts and stops.
      const enterInset = lane.enter_inset_beats ?? 0;
      const exitInset = lane.exit_inset_beats ?? 0;
      const startBeat = m.startBeat + (enter - 1) * qpb + enterInset;
      const endBeat = m.startBeat + (end - 1) * qpb - exitInset;
      if (endBeat <= startBeat) continue;
      const startFrame = frame(startBeat);
      const endFrame = frame(endBeat);
      const fadeInBeats = Math.min(Number(lane.fade_in_beats ?? 0), endBeat - startBeat);
      const fadeOutBeats = Math.min(Number(lane.fade_out_beats ?? 0), endBeat - startBeat);
      const span: ScoreSpanV1 = {
        section: block.block_id,
        startBar: m.startBar + enter - 1,
        endBar: m.startBar + end - 1,
        startFrame,
        endFrame,
        gainDb: lane.gain_db ?? 0,
        gainPoints: (lane.gain_points ?? []).map((p) => ({ frame: frame(m.startBeat + Number(p.beat)), db: Number(p.db) })),
      };
      if (enter === 1 && !enterInset && !(fadeInBeats > 0) && reachingEnd.has(lane.stem_ref)) span.continues = true;
      if (fadeInBeats > 0) span.fadeIn = { frames: frame(startBeat + fadeInBeats) - startFrame, curve: lane.fade_in_curve || 'equalPower' };
      if (fadeOutBeats > 0) span.fadeOut = { frames: endFrame - frame(endBeat - fadeOutBeats), curve: lane.fade_out_curve || 'equalPower' };
      if (end === lengthBars + 1 && !exitInset && !(fadeOutBeats > 0)) next.add(lane.stem_ref);
      const id = layerOf(lane.stem_ref);
      const list = spans.get(id) ?? [];
      list.push(span);
      spans.set(id, list);
    }
    reachingEnd = next;
  }

  // --- geometry: treatment windows and the runs notes are read through -------
  const geometry = planGeometry(lowered, catalog, { bpm, sampleRate }, { carve: 'all', frames: 'j15' });
  const jobs = [...(geometry.treatments ?? [])];
  const takeJob = (blockId: string, stemRef: string, type: string, bar: number): TreatmentJob | undefined => {
    const k = jobs.findIndex((j) => j.blockId === blockId && j.stemRef === stemRef && j.type === type && j.bar === bar);
    return k < 0 ? undefined : jobs.splice(k, 1)[0];
  };
  const treatments = new Map<string, ScoreTreatmentV1[]>();
  for (const block of lowered.blocks) {
    const m = markerOf.get(block.block_id);
    if (!m) continue;
    const qpb = qnPerBar(block.time_signature);
    const lengthBars = Math.trunc(block.length_bars);
    for (const t of block.treatments ?? []) {
      const bar = Math.trunc(t.bar);
      let first = bar;
      let count = 1;
      if (t.type === 'loop') {
        const range = loopRange(t, lengthBars);
        if (!range) continue;
        first = range.startBar;
        count = range.endBar - range.startBar + 1;
      } else if (t.type === 'hp_sweep' || t.type === 'lp_sweep') {
        count = Math.max(1, Math.trunc(Number(t.params?.bars ?? 1)));
      }
      count = Math.max(1, Math.min(count, lengthBars - first + 1));
      const job = t.type === 'loop' ? undefined : takeJob(block.block_id, t.stem_ref, t.type, bar);
      const at = job?.bar ?? first;
      const bars = job?.bars ?? count;
      // Its bars, widened to where its audio sounds (a riser starts before its bar, a hit can ring past it).
      let startFrame = frame(m.startBeat + (at - 1) * qpb);
      let endFrame = frame(m.startBeat + (at - 1 + bars) * qpb);
      if (job?.startFrame !== undefined && job.lengthFrames !== undefined && job.lengthFrames > 0) {
        startFrame = Math.min(startFrame, job.startFrame);
        endFrame = Math.max(endFrame, job.startFrame + job.lengthFrames);
      }
      const entry: ScoreTreatmentV1 = {
        section: block.block_id,
        type: t.type,
        bar: at,
        bars,
        mode: job?.mode ?? (REPLACING.has(t.type) ? 'replace' : 'add'),
        startFrame,
        endFrame,
        params: { ...(t.params ?? {}) },
        gainDb: t.gain_db ?? 0,
      };
      const id = layerOf(t.stem_ref);
      const list = treatments.get(id) ?? [];
      list.push(entry);
      treatments.set(id, list);
    }
  }
  const runsOf = new Map<string, GeometryRun[]>();
  for (const layer of geometry.layers) runsOf.set(layer.trackId ?? layerOf(layer.stemRef), layer.runs.filter((r) => r.kind === 'lane' || r.kind === 'loop'));

  // --- layers ------------------------------------------------------------------
  const silent = new Set((lowered.silentStems ?? []).map(layerOf));
  const names = new Map(catalog.tracks.map((t) => [t.id as string, t.name ?? null]));
  const ids = [...new Set([...spans.keys(), ...treatments.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const layers = ids.map((layerId): ScoreLayerV1 => {
    const track = input.tracks?.[layerId];
    const role = track?.role ?? null;
    const drumClass = scoreDrumClass(role);
    const layer: ScoreLayerV1 = { layerId, name: names.get(layerId) ?? null, role, bucket: scoreBucket(role), spans: [], treatments: [] };
    if (drumClass) layer.drumClass = drumClass;
    if (silent.has(layerId)) {
      layer.silent = true;
      return layer;
    }
    layer.spans = spans.get(layerId) ?? [];
    layer.treatments = treatments.get(layerId) ?? [];
    if (withNotes && track?.notes) {
      layer.notes = placeNotes(track.notes, runsOf.get(layerId) ?? [], fpq);
      if (drumClass === 'kit') layer.drumMap = Object.fromEntries([...new Set(layer.notes.map((n) => n[1]))].sort((a, b) => a - b).map((p) => [String(p), gmDrumClass(p)]));
    }
    return layer;
  });

  const score: ExportScoreV1 = { v: 1, tempoMap, meterMap, bars, sections, layers };
  if (pickup) {
    score.pickup = { firstBar: 1 - pickup.bars, bars: pickup.bars, instanceId: pickup.instanceId, sourceSceneId: pickup.block.scene_id };
  }
  if (withNotes) score.noteFields = SCORE_NOTE_FIELDS;
  if (input.scenes) {
    const places: HarmonyPlace[] = [];
    if (pickup && pickupMarker) {
      // The pickup plays the first section's loop up to its downbeat: anchored there, read backwards (SPEC.md "Pickup bars").
      places.push({ section: 'pickup', sceneId: pickup.block.scene_id, startBar: pickupMarker.startBar, startBeat: 0, endBeat: pickup.bars * qnPerBar(pickup.block.time_signature), anchorBeat: pickup.bars * qnPerBar(pickup.block.time_signature), meter: pickup.block.time_signature });
    }
    for (const m of markers) {
      places.push({ section: m.instanceId, sceneId: m.sceneId, startBar: m.startBar, startBeat: m.startBeat, endBeat: m.startBeat + m.lengthBars * qnPerBar(m.meter), anchorBeat: m.startBeat, meter: m.meter });
    }
    score.harmony = placeHarmony(places, catalog, input.scenes, input.tuning ?? { a4Hz: 440, status: 'assumed' }, frame);
  }
  return score;
}

interface HarmonyPlace {
  section: string;
  sceneId: string;
  startBar: number;
  startBeat: number;
  endBeat: number;
  /** The song beat of loop position 0 (the section's downbeat; the first section's for the pickup). */
  anchorBeat: number;
  meter: string;
}

const sameKey = (a: ScoreKeyV1 | null, b: ScoreKeyV1 | null): boolean => (a === null || b === null ? a === b : a.tonic === b.tonic && a.mode === b.mode);

/** A scene's stored key, cleaned: blank tonic = unknown; mode lower-cased (blank = unknown). */
function cleanKey(key: ScoreKeyV1 | null | undefined): ScoreKeyV1 | null {
  const tonic = typeof key?.tonic === 'string' ? key.tonic.trim() : '';
  const mode = typeof key?.mode === 'string' ? key.mode.trim().toLowerCase() : '';
  return tonic && mode ? { tonic, mode } : null;
}

/**
 * The song's key map and chord events: each place (section, or the pickup) reads its scene's chord plan as its
 * home layers read the loop — loop position 0 at the anchor, wrapping every loop — so a 4-bar plan repeats through
 * an 8-bar section and the pickup plays the plan's last bars. Beats the plan doesn't cover are unknown.
 */
function placeHarmony(
  places: readonly HarmonyPlace[],
  catalog: SceneCatalog,
  scenes: Readonly<Record<string, ScoreSceneHarmonyInput>>,
  tuning: ScoreTuningV1,
  frame: (beat: number) => number
): ScoreHarmonyV1 {
  const EPS = 1e-9;
  const sceneOf = new Map(catalog.scenes.map((s) => [s.id as string, s]));
  const own = (id: string): ScoreSceneHarmonyInput | undefined => (Object.prototype.hasOwnProperty.call(scenes, id) ? scenes[id] : undefined);
  const keyMap: ScoreKeyChangeV1[] = [];
  const chords: ScoreChordV1[] = [];
  const unknown = { symbol: null, root: null, quality: null, bass: null, pitchClasses: null };
  type ChordFields = Pick<ScoreChordV1, 'symbol' | 'root' | 'quality' | 'bass' | 'pitchClasses'>;
  const push = (place: HarmonyPlace, beat: number, endBeat: number, fields: ChordFields): void => {
    if (endBeat - beat <= EPS) return;
    const prev = chords[chords.length - 1];
    if (prev && prev.section === place.section && Math.abs(prev.endBeat - beat) <= EPS && prev.symbol === fields.symbol && prev.root === fields.root && prev.quality === fields.quality && prev.bass === fields.bass) {
      prev.endBeat = endBeat;
      prev.endFrame = frame(endBeat);
      return;
    }
    const qpb = qnPerBar(place.meter);
    const bar = place.startBar + Math.floor((beat - place.startBeat) / qpb + EPS);
    chords.push({ section: place.section, bar, beat, endBeat, startFrame: frame(beat), endFrame: frame(endBeat), ...fields, pitchClasses: fields.pitchClasses ? [...fields.pitchClasses] : null });
  };
  const known = new Map<string, ScoreKeyV1>();
  let unknownPlaces = 0;
  for (const place of places) {
    const harmony = own(place.sceneId);
    const key = cleanKey(harmony?.key);
    if (key) known.set(`${key.tonic}|${key.mode}`, key);
    else unknownPlaces++;
    if (keyMap.length === 0 || !sameKey(keyMap[keyMap.length - 1].key, key)) keyMap.push({ bar: place.startBar, beat: place.startBeat, frame: frame(place.startBeat), key });

    const scene = sceneOf.get(place.sceneId);
    const loopBeats = scene ? scene.loopBars * qnPerBar(scene.meter) : 0;
    const plan = (harmony?.chords ?? [])
      .filter((c) => finite(c.startQn) && finite(c.endQn) && c.endQn > c.startQn && typeof c.root === 'string' && c.root.trim() !== '')
      .map((c) => ({ start: Math.max(0, c.startQn), end: Math.min(loopBeats, c.endQn), c }))
      .filter((c) => c.end - c.start > EPS)
      .sort((a, b) => a.start - b.start);
    if (!(loopBeats > 0) || plan.length === 0) {
      push(place, place.startBeat, place.endBeat, unknown);
      continue;
    }
    // One pass of the loop as segments (chords, and the gaps between them as unknown), then tiled from the anchor.
    const pass: Array<{ start: number; end: number; fields: ChordFields }> = [];
    let at = 0;
    for (const { start, end, c } of plan) {
      if (end <= at + EPS) continue;
      const from = Math.max(start, at);
      if (from - at > EPS) pass.push({ start: at, end: from, fields: unknown });
      const root = c.root.trim();
      const quality = typeof c.quality === 'string' ? c.quality.trim() : '';
      const pcs = Array.isArray(c.pitchClasses) && c.pitchClasses.every((p) => Number.isInteger(p) && p >= 0 && p <= 11) ? [...c.pitchClasses] : null;
      pass.push({ start: from, end, fields: { symbol: c.symbol?.trim() || `${root}${quality}`, root, quality: quality || null, bass: c.bass?.trim() || null, pitchClasses: pcs } });
      at = end;
    }
    if (loopBeats - at > EPS) pass.push({ start: at, end: loopBeats, fields: unknown });
    const firstLoop = Math.floor((place.startBeat - place.anchorBeat) / loopBeats + EPS);
    for (let k = firstLoop; place.anchorBeat + k * loopBeats < place.endBeat - EPS; k++) {
      const base = place.anchorBeat + k * loopBeats;
      for (const seg of pass) push(place, Math.max(place.startBeat, base + seg.start), Math.min(place.endBeat, base + seg.end), seg.fields);
    }
  }
  const distinct = [...known.values()];
  const keyStatus: ScoreHarmonyV1['keyStatus'] = distinct.length === 0 ? 'unknown' : distinct.length > 1 ? 'changes' : unknownPlaces > 0 ? 'partial' : 'single';
  return {
    source: 'scene-chords',
    key: distinct.length === 1 ? { ...distinct[0] } : null,
    keyStatus,
    keyMap,
    chords,
    tuning: { a4Hz: tuning.a4Hz, status: tuning.status },
  };
}

/**
 * A layer's loop notes through its runs, in arrangement frames.
 * - WHICH notes a run plays is decided in beats: the run reads loop positions
 *   [sourceOffsetBeats, + lengthBeats), wrapping — runs partition the
 *   timeline exactly, so a note on a run boundary is struck once.
 * - WHERE it sounds is the audio's rule: the run plays its looped source from
 *   `sourceOffsetFrames` with period N = `loopFrames` (the stem's whole
 *   frames), so the note at loop frame nf lands at startFrame + ((nf −
 *   sourceOffsetFrames) mod N) + k·N — taken nearest its beat position, inside
 *   the run.
 * Only notes struck inside a run count; a note's length stops where its run
 * (with the runs it carries on into) ends.
 */
function placeNotes(notes: readonly LoopNote[], runs: readonly GeometryRun[], fpq: number): ScoreNoteV1[] {
  const out: ScoreNoteV1[] = [];
  const ordered = [...runs].sort((a, b) => a.startFrame! - b.startFrame!);
  // Where each run's chain of carried-on runs ends.
  const chainEnd = new Array<number>(ordered.length);
  for (let i = ordered.length - 1; i >= 0; i--) {
    const run = ordered[i];
    const carried = run.exit === 'continue' && i + 1 < ordered.length && ordered[i + 1].continues && ordered[i + 1].startFrame === run.endFrame;
    chainEnd[i] = carried ? chainEnd[i + 1] : run.endFrame!;
  }
  const EPS = 1e-9;
  ordered.forEach((run, i) => {
    const n = run.loopFrames!;
    const loopBeats = run.loopBeats;
    if (!(n > 0) || !(loopBeats > 0)) return;
    const start = run.startFrame!;
    const end = run.endFrame!;
    for (const note of notes) {
      if (!finite(note.startTime) || !finite(note.duration) || !finite(note.pitch) || !finite(note.velocity)) continue;
      if (note.startTime < 0 || note.startTime >= loopBeats) continue;
      const pitch = Math.trunc(note.pitch);
      const velocity = Math.trunc(note.velocity);
      if (pitch < 0 || pitch > 127 || velocity < 1 || velocity > 127) continue;
      // Beats into the run of its first strike there.
      let first = mod(note.startTime - run.sourceOffsetBeats, loopBeats);
      if (first > loopBeats - EPS) first = 0;
      // Frames into the run, by the looped source — the one nearest that beat position.
      let offset = mod(mod(jsRound(note.startTime * fpq), n) - run.sourceOffsetFrames!, n);
      if (offset - first * fpq > n / 2) offset -= n;
      else if (first * fpq - offset > n / 2) offset += n;
      const length = Math.max(1, jsRound(note.duration * fpq));
      for (let k = 0; first + k * loopBeats < run.lengthBeats - EPS; k++) {
        const f = Math.min(Math.max(start + offset + k * n, start), end - 1);
        out.push([f, pitch, velocity, Math.min(length, chainEnd[i] - f)]);
      }
    }
  });
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3]);
}

/** What `scoreHash` covers: the timing (by its hash), the sections' scenes and roles, and every layer as the score has it, names aside. */
export interface ExportScorePayloadV1 {
  v: 1;
  timingHash: string;
  sections: Array<{ id: string; sourceSceneId: string; role: string | null }>;
  layers: Array<{
    layerId: string;
    role: string | null;
    bucket: ScoreBucket | null;
    drumClass: DrumClass | 'kit' | null;
    drumMap: Record<string, DrumClass> | null;
    silent: boolean;
    spans: ScoreSpanV1[];
    treatments: ScoreTreatmentV1[];
    /** null when the export left notes out: compare scoreHash only between exports with the same `options.scoreNotes`. */
    notes: ScoreNoteV1[] | null;
  }>;
}

/** The scoreHash payload (tempo, meters and bars are covered by `timingHash`, which they derive from). */
export function exportScorePayload(score: ExportScoreV1, timingHash: string): ExportScorePayloadV1 {
  return {
    v: 1,
    timingHash,
    sections: score.sections.map((s) => ({ id: s.instanceId, sourceSceneId: s.sourceSceneId, role: s.role ?? null })),
    layers: score.layers.map((l) => ({
      layerId: l.layerId,
      role: l.role,
      bucket: l.bucket,
      drumClass: l.drumClass ?? null,
      drumMap: l.drumMap ?? null,
      silent: l.silent === true,
      spans: l.spans,
      treatments: l.treatments,
      notes: l.notes ?? null,
    })),
  };
}

/** What `lyricsHash` (1.4.0) covers: each section's words, by section id, in playing order. */
export interface ExportLyricsPayloadV1 {
  v: 1;
  sections: Array<{ id: string; lines: string[] }>;
}

/** The lyricsHash payload; null when the score carries no words (the export then has no lyricsHash). */
export function exportLyricsPayload(score: ExportScoreV1): ExportLyricsPayloadV1 | null {
  if (!score.sections.some((s) => s.lyrics)) return null;
  return { v: 1, sections: score.sections.map((s) => ({ id: s.instanceId, lines: s.lyrics?.lines ?? [] })) };
}

/** What `harmonyHash` (1.5.0) covers: the score's harmony as written (its frames follow the timing). */
export interface ExportHarmonyPayloadV1 {
  v: 1;
  harmony: ScoreHarmonyV1;
}

/** The harmonyHash payload; null when the score carries no harmony (the export then has no harmonyHash). */
export function exportHarmonyPayload(score: ExportScoreV1): ExportHarmonyPayloadV1 | null {
  return score.harmony ? { v: 1, harmony: score.harmony } : null;
}
