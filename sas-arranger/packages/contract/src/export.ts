/**
 * The arrangement EXPORT format (S-309 / S-310, D-120): the `<name> -
 * export.json` the desktop's final export writes beside its audio — the
 * documented, versioned contract a consumer reads instead of the project
 * file. The semantics: export/SPEC.md; the JSON Schemas: export/schema/; the
 * history: export/CHANGELOG.md; fixtures that prove each rule through the
 * real lowering: export/fixtures/.
 *
 * `exportVersion` is the format's own semver: 1.0.0 is the shape shipped on
 * 2026-10-04, 1.1.0 adds optional fields only (a 1.0 reader keeps working),
 * 1.2.0 adds the optional resolved `score` (exportScore.ts, S-311), and
 * 1.3.0 the song's pickup bars (S-385: `arrangement.pickup`, the timing's and
 * the score's `pickup`, runs in section `pickup`), present only when it has some,
 * and 1.4.0 the song's words (S-409: the score's `sections[].lyrics` and
 * `role`, and `lyricsHash`), present only when the song has words, and
 * 1.5.0 the song's harmony (the score's `harmony` — key map, timed
 * chord events, tuning — and `harmonyHash`) and the `exporter` block that
 * says what the writer supports, so "absent" can be told from "unsupported".
 * `contractVersion` names the arranger semantics the export was made under
 * and is informational: it moves for arranger changes that never touch the
 * export.
 *
 * Change detection: `timingHash` and `arrangementHash` are the SHA-256 (lower
 * hex) of the UTF-8 `canonicalJson` of the payloads built here — the same
 * rule as the sync API's doc_hash. The host hashes them; this package stays
 * platform-neutral.
 */
import type { LoweredArrangement } from './arrangement/types';
import type { ExportScoreV1 } from './exportScore';
import { jsRound } from './time';

/** The `schema` string every export carries (unchanged since the first export). */
export const EXPORT_SCHEMA = 'sas-arrangement-export/1' as const;

/** The export format version this package describes (semver; absent in a file = 1.0.0). */
export const EXPORT_VERSION = '1.5.0';

/** The stable URL of an export format version's JSON Schema (it resolves once the contract is mirrored publicly). */
export function exportSchemaUrl(version: string): string {
  return `https://signalsandsorcery.com/contract/arrangement-export/${version}/schema.json`;
}

/** The `$schema` of an export written to EXPORT_VERSION. */
export const EXPORT_SCHEMA_URL = exportSchemaUrl(EXPORT_VERSION);

/**
 * What an exporter can write (1.5.0, `exporter.writes`). A feature listed there but missing from a file means
 * the song has none or the export's options left it out; a feature not listed means the writer can't say.
 */
export const EXPORT_FEATURES = ['mix', 'master', 'stems', 'editableStems', 'pickup', 'score', 'notes', 'roles', 'lyrics', 'harmony', 'tuning'] as const;
export type ExportFeature = (typeof EXPORT_FEATURES)[number];

/** Who wrote the export and what it can write (1.5.0). */
export interface ArrangementExportExporterV1 {
  /** The writing application ("signals-and-sorcery"). */
  name: string;
  /** Its version; null when unknown. */
  version: string | null;
  /** Every feature this writer supports (EXPORT_FEATURES order). */
  writes: ExportFeature[];
}

/** The fade shape a renderer plays when a lane names none (or one it doesn't know). */
const DEFAULT_FADE_CURVE = 'equalPower';

// ---------------------------------------------------------------------------
// The export document, v1 (1.0 fields as shipped; 1.1 fields optional)
// ---------------------------------------------------------------------------

/** A section (one instance on the timeline), in the export's `sampleRate` frames. */
export interface ArrangementExportInstanceV1 {
  instanceId: string;
  /** The instance's label, or "<scene name> <ordinal>" (e.g. "Chorus 2"). */
  label: string | null;
  startFrame: number;
  lengthFrames: number;
}

/** The song's pickup bars (1.3, S-385): before the first section, from the song start (frame 0). */
export interface ArrangementExportPickupV1 {
  bars: number;
  /** Always 0: the song starts with them. */
  startFrame: number;
  lengthFrames: number;
  /** The section they lead in to (= instances[0].instanceId), whose loop they play. */
  instanceId: string;
}

/** What `arrangement.revision` counts (1.1): see SPEC.md "Revision". */
export interface ArrangementExportRevisionV1 {
  /** The arrangement's latest applied edit batch, from the app's op log: increases with every edit, not dense. */
  seq: number;
  /** SHA-256 of the arrangement document's canonical JSON (the sync API's doc_hash). */
  docHash: string;
}

/** One audio file of the bundle. */
export interface ArrangementExportFileV1 {
  kind: 'mix' | 'master' | 'stem' | 'editable';
  label: string;
  /** Bundle-relative path ('/' separators from 1.1). */
  file: string;
  sha256: string;
  /** Length in the file's OWN sample rate. */
  frames: number;
  sampleRate: number;
  bitDepth: number;
  /** Null when the file is silent. */
  peakDbfs: number | null;
  /** 1.1: the layers (catalog track ids) a stem carries; absent on the mix and master (every audible layer). */
  layerIds?: string[];
  /** 1.1: the song frame the file's first sample is at — always 0. */
  startFrame?: number;
  /** 1.1: known UNcompensated latency in ms — 0 (the render compensates every latency a plugin reports). */
  latencyMs?: number;
}

export type ArrangementExportTailV1 = { mode: 'auto'; capSeconds: number; floorDbfs: number } | { mode: 'fixed'; seconds: number };

export interface ArrangementExportOptionsV1 {
  /** Absolute destination folder; absent with `pathFree` (1.1). */
  destination?: string;
  name?: string;
  tail?: { mode: 'auto' } | { mode: 'fixed'; seconds: number };
  mix: boolean;
  master: boolean;
  stems: boolean;
  editableStems: boolean;
  ableton: boolean;
  preset: 'streaming' | 'loud' | 'custom';
  targetLufs?: number;
  ceilingDbtp?: number;
  masterBitDepth: 16 | 24 | 32;
  stemBitDepth: 24 | 32;
  sampleRate?: 44100 | 48000 | 96000;
  renderStale: boolean;
  /** 1.1: leave every absolute path out of the export (SPEC.md "Privacy"). */
  pathFree?: boolean;
  /** 1.2: write the resolved `score` (SPEC.md "Score"). Absent = false. */
  score?: boolean;
  /** 1.2: include each layer's notes in the score. Absent = false. */
  scoreNotes?: boolean;
}

export interface ArrangementExportLoudnessV1 {
  /** Absolute path of the measured file; absent with `pathFree` (1.1). */
  path?: string;
  integratedLufs: number | null;
  lra: number | null;
  truePeakDbtp: number | null;
  samplePeakDbfs: number | null;
  plrDb: number | null;
  durationS: number;
  sampleRate: number;
  channels: number;
  bitDepth: number;
  sampleFormat: 'pcm' | 'float';
}

export interface ArrangementExportMasterV1 {
  elapsedMs: number;
  input: ArrangementExportLoudnessV1;
  output: ArrangementExportLoudnessV1;
  applied: {
    targetLufs: number;
    ceilingDbtp: number;
    preGainDb: number | null;
    trimDb: number | null;
    maxGainReductionDb: number | null;
    meanGainReductionDb: number | null;
    limitingTimePct: number | null;
    iterations: number;
    oversampling: number;
    dither: 'tpdf' | 'none';
    seed: number;
    releaseMode: string;
    releaseMs: number | null;
    lookaheadMs: number | null;
  };
  warnings: Array<{ code: string; message: string }>;
  preset: string;
  resampled: { fromRate: number; toRate: number; resampler: string } | null;
}

export interface ArrangementExportNullTestV1 {
  frames: number;
  residualPeakDbfs: number | null;
  residualRelativeDb: number | null;
  mixPeakDbfs: number | null;
  pass: boolean;
  thresholdDb: number;
  mismatches: string[];
}

/** The whole `export.json`, exportVersion 1.x. */
export interface ArrangementExportV1 {
  /** 1.1: the exact schema version's URL. */
  $schema?: string;
  schema: typeof EXPORT_SCHEMA;
  /** 1.1: the format version (absent = '1.0.0'). */
  exportVersion?: string;
  /** 1.1: a UUID per export. */
  exportId?: string;
  renderedAt: string;
  project: { id: string; name: string; bpm: number };
  arrangement: {
    id: string;
    name: string;
    planId: string;
    instances: ArrangementExportInstanceV1[];
    /** 1.1 */
    revision?: ArrangementExportRevisionV1;
    /** 1.1: the last bar's end, in `sampleRate` frames (the tail runs past it). */
    endFrame?: number;
    /** 1.3: the pickup bars before the first section (`exportPickup`); absent when none. */
    pickup?: ArrangementExportPickupV1;
  };
  contractVersion: string;
  /** 1.1: SHA-256 of `exportTimingPayload`'s canonical JSON. */
  timingHash?: string;
  /** 1.1: SHA-256 of `exportArrangementPayload`'s canonical JSON. */
  arrangementHash?: string;
  /** 1.2: SHA-256 of `exportScorePayload`'s canonical JSON; present with `score`. */
  scoreHash?: string;
  /** 1.4: SHA-256 of `exportLyricsPayload`'s canonical JSON; present when the score carries the song's words. */
  lyricsHash?: string;
  /** 1.5: SHA-256 of `exportHarmonyPayload`'s canonical JSON; present when the score carries harmony. */
  harmonyHash?: string;
  /** 1.5: the writer and what it supports. */
  exporter?: ArrangementExportExporterV1;
  /** 1.2: the resolved score (`exportScore`), when `options.score`. */
  score?: ExportScoreV1;
  engine: { sha256: string | null };
  sampleRate: number;
  lengthSeconds: number;
  options: ArrangementExportOptionsV1;
  name: string;
  tail: ArrangementExportTailV1;
  files: ArrangementExportFileV1[];
  master: ArrangementExportMasterV1 | null;
  nullTest: ArrangementExportNullTestV1 | null;
  monoContent: boolean;
  buses: Array<{ busKey: string; fx: Array<{ name: string; pluginId: string; enabled: boolean; version: string | null }> }>;
  abletonBundle: string | null;
  staleStemsRendered: number;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Change-detection payloads (1.1)
// ---------------------------------------------------------------------------

/** A section as the timing hash covers it. */
export interface ExportSectionV1 {
  id: string;
  label: string;
  /** The section's meter (its scene's), e.g. "4/4". */
  meter: string;
  lengthBars: number;
  startFrame: number;
  lengthFrames: number;
}

/** What `timingHash` covers: the tempo, the frame grid and every section's id, label and frames. */
export interface ExportTimingPayloadV1 {
  v: 1;
  sampleRate: number;
  bpm: number;
  /** The last bar's end frame. */
  endFrame: number;
  sections: ExportSectionV1[];
  /** 1.3 (S-385): the pickup bars, from frame 0; absent when none (so every earlier timingHash stands). */
  pickup?: { bars: number; meter: string; lengthFrames: number };
}

/** One lowered lane of a layer: where in a section it sounds, from which loop position, how loud, how it fades. */
export interface ExportRunV1 {
  /** The section's instance id; `pickup` (1.3) for the pickup bars' block. */
  section: string;
  /** First bar played (1-based, section-local). */
  enterBar: number;
  /** First bar NOT played; null = to the section's end. */
  exitBar: number | null;
  /** Contract 0.12.0 (S-373): the run starts this many quarter notes after enterBar's downbeat. Absent = 0 (every run before). */
  enterInsetBeats?: number;
  /** Contract 0.12.0 (S-373): the run stops this many quarter notes before its exclusive end. Absent = 0. */
  exitInsetBeats?: number;
  /** The loop position (quarter notes) read at enterBar's downbeat. */
  offsetBeats: number;
  /** The lane's level, dB: its gain plus its scene's gain. */
  gainDb: number;
  /** The gain envelope over the lane (section-relative quarter notes, dB on top of gainDb); [] when none. */
  gainPoints: Array<{ beat: number; db: number }>;
  fadeIn: { beats: number; curve: string };
  fadeOut: { beats: number; curve: string };
}

export interface ExportLayerV1 {
  /** The catalog track id (a layer's stable id). */
  layerId: string;
  runs: ExportRunV1[];
}

/** A placed treatment (effect) that sounds. */
export interface ExportTreatmentV1 {
  section: string;
  layerId: string;
  type: string;
  /** 1-based, section-local. */
  bar: number;
  params: Record<string, number | string>;
  gainDb: number;
}

/** What `arrangementHash` covers: the timing, plus what plays — every layer's runs, the treatments, the silenced layers. */
export interface ExportArrangementPayloadV1 {
  v: 1;
  timingHash: string;
  /** Layers muted / not soloed in the arrangement, sorted. */
  silent: string[];
  /** Sorted by layerId; each layer's runs in timeline order. */
  layers: ExportLayerV1[];
  /** In timeline order, then (bar, catalog order, id). */
  treatments: ExportTreatmentV1[];
}

export interface ExportTimingInput {
  /** lowerLiteral(doc, catalog): what the export's plan is built from. */
  lowered: LoweredArrangement;
  /** The export's project.bpm. */
  bpm: number;
  /** The export's top-level sampleRate. */
  sampleRate: number;
  /** The labels the export writes, by instance id (default: each lowered marker's label). */
  labels?: Readonly<Record<string, string>>;
}

/**
 * The timing payload: sections in timeline order with their frames at
 * `sampleRate` — frame = jsRound(beat × sampleRate × 60 / bpm), from the song
 * start (planGeometry's default 'j15' frames, so it equals the export's own
 * instance frames).
 */
export function exportTimingPayload(input: ExportTimingInput): ExportTimingPayloadV1 {
  const { lowered, bpm, sampleRate, labels } = input;
  const fpq = (sampleRate * 60) / bpm;
  const sections = lowered.markers.map((m): ExportSectionV1 => {
    const startFrame = jsRound(m.startBeat * fpq);
    return {
      id: m.instanceId,
      label: labels?.[m.instanceId] ?? m.label,
      meter: m.meter,
      lengthBars: m.lengthBars,
      startFrame,
      lengthFrames: jsRound((m.startBeat + m.lengthBeats) * fpq) - startFrame,
    };
  });
  const payload: ExportTimingPayloadV1 = { v: 1, sampleRate, bpm, endFrame: jsRound(lowered.totalBeats * fpq), sections };
  if (lowered.pickup) payload.pickup = { bars: lowered.pickup.bars, meter: lowered.pickup.block.time_signature, lengthFrames: jsRound(lowered.pickup.beats * fpq) };
  return payload;
}

/** The export's `arrangement.pickup` (1.3, S-385) at `sampleRate`, or undefined when the song has none. */
export function exportPickup(lowered: LoweredArrangement, bpm: number, sampleRate: number): ArrangementExportPickupV1 | undefined {
  if (!lowered.pickup) return undefined;
  const fpq = (sampleRate * 60) / bpm;
  return { bars: lowered.pickup.bars, startFrame: 0, lengthFrames: jsRound(lowered.pickup.beats * fpq), instanceId: lowered.pickup.instanceId };
}

/**
 * The arrangement payload: the timing (by its hash) plus what plays, from the
 * literal lowering — each layer's lanes (enter / exit bar, loop position,
 * level with its scene's gain folded in, gain envelope, fades and their
 * curves), the placed treatments that sound, and the silenced layers. Stem
 * audio, names and mix-bus effects are not covered (the files' sha256 are).
 */
export function exportArrangementPayload(lowered: LoweredArrangement, timingHash: string): ExportArrangementPayloadV1 {
  const layerOf = (stemRef: string): string => lowered.stems[stemRef]?.trackId ?? stemRef;
  const runs = new Map<string, Array<ExportRunV1 & { order: number }>>();
  const treatments: ExportTreatmentV1[] = [];
  // The pickup bars' block (S-385) first: its runs come before the first section's.
  const blocks = lowered.pickup ? [lowered.pickup.block, ...lowered.blocks] : lowered.blocks;
  blocks.forEach((block, blockIndex) => {
    for (const lane of block.lanes) {
      const layerId = layerOf(lane.stem_ref);
      const list = runs.get(layerId) ?? [];
      list.push({
        order: blockIndex * 1e6 + lane.enter_bar,
        section: block.block_id,
        enterBar: lane.enter_bar,
        exitBar: lane.exit_bar ?? null,
        // Beat-resolution edges (S-373): only where present, so every earlier arrangementHash stands.
        ...(lane.enter_inset_beats ? { enterInsetBeats: lane.enter_inset_beats } : {}),
        ...(lane.exit_inset_beats ? { exitInsetBeats: lane.exit_inset_beats } : {}),
        offsetBeats: lane.source_offset_beats ?? 0,
        gainDb: lane.gain_db ?? 0,
        gainPoints: (lane.gain_points ?? []).map((p) => ({ beat: p.beat, db: p.db })),
        fadeIn: { beats: lane.fade_in_beats, curve: lane.fade_in_curve ?? DEFAULT_FADE_CURVE },
        fadeOut: { beats: lane.fade_out_beats ?? 0, curve: lane.fade_out_curve ?? DEFAULT_FADE_CURVE },
      });
      runs.set(layerId, list);
    }
    for (const t of block.treatments ?? []) {
      treatments.push({ section: block.block_id, layerId: layerOf(t.stem_ref), type: t.type, bar: t.bar, params: { ...(t.params ?? {}) }, gainDb: t.gain_db ?? 0 });
    }
  });
  const layers = [...runs.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([layerId, list]): ExportLayerV1 => ({
      layerId,
      runs: list.sort((a, b) => a.order - b.order).map(({ order: _order, ...run }) => run),
    }));
  const silent = [...new Set((lowered.silentStems ?? []).map(layerOf))].sort();
  return { v: 1, timingHash, silent, layers, treatments };
}
