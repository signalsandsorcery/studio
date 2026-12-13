/**
 * S-310 — the arrangement export's 1.1 fields (exportVersion 1.1.0 of the arrangement export contract:
 * sas-arranger packages/contract/export — SPEC.md, the JSON Schemas, CHANGELOG). Every 1.1 field is optional,
 * and 1.0 readers ignore them. Pure helpers the export composes into export.json (the core export, through export-score; S-591C removed the legacy exporter):
 *  - the revision {seq, docHash};
 *  - the timing / arrangement hashes: the contract builds the payloads (exportTimingPayload /
 *    exportArrangementPayload), the host hashes them (sha256 hex of canonicalJson);
 *  - each file's layer ids and alignment, with "/" separators;
 *  - the path-free rewrite (options.pathFree): no absolute path anywhere in the file.
 */
import { createHash } from 'crypto';
import * as path from 'path';
import {
  canonicalJson,
  exportArrangementPayload,
  exportTimingPayload,
  type ArrangementDoc,
  type ExportSectionV1,
  type LoweredArrangement,
} from '@signalsandsorcery/arranger-contract';

import { layerIdOfTrackKey } from './arrangement-planner-keys';
import { docHash } from './sync/sync-ops';

/** Lowercase hex SHA-256 of the UTF-8 canonical JSON (sorted keys, no whitespace) of a contract payload. */
export function contractSha256(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

export interface ExportRevision {
  /** MAX(arrangement_ops.seq) for the arrangement when the plan loads it; 0 = no edit recorded. */
  seq: number;
  /** sha256(canonicalJson(doc)) — the sync API's doc_hash. */
  docHash: string;
}

export function exportRevision(seq: number | null | undefined, doc: ArrangementDoc): ExportRevision {
  return { seq: typeof seq === 'number' && Number.isInteger(seq) && seq > 0 ? seq : 0, docHash: docHash(doc) };
}

export interface ExportArrangementHashes {
  /** The last bar's end frame at the export's sampleRate. */
  endFrame: number;
  timingHash: string;
  arrangementHash: string;
  /** The timing payload's sections (timeline order): their frames equal the plan's instance frames (j15). */
  sections: ExportSectionV1[];
}

export function exportArrangementHashes(input: {
  lowered: LoweredArrangement;
  bpm: number;
  sampleRate: number;
  /** The labels the export writes, by instance id (only the ones it sets). */
  labels?: Readonly<Record<string, string>>;
}): ExportArrangementHashes {
  const timing = exportTimingPayload({
    lowered: input.lowered,
    bpm: input.bpm,
    sampleRate: input.sampleRate,
    ...(input.labels && Object.keys(input.labels).length > 0 ? { labels: input.labels } : {}),
  });
  const timingHash = contractSha256(timing);
  return {
    endFrame: timing.endFrame,
    timingHash,
    arrangementHash: contractSha256(exportArrangementPayload(input.lowered, timingHash)),
    sections: timing.sections,
  };
}

/** A file's path inside the bundle, always with "/" separators (1.1). */
export function bundlePath(folder: string, file: string): string {
  return path.relative(folder, file).split(path.sep).join('/');
}

/** The plan's facts about one exported file (from the export plan's PlannedFile). */
export interface PlannedFileKeys {
  kind: string;
  trackKeys?: readonly string[];
  busKeys?: readonly string[];
}

/** The plan tracks a stem can draw from. */
export interface PlanTrackKeys {
  trackKey: string;
  busKey?: string | null;
  muted: boolean;
}

/**
 * The layer ids (catalog track ids) a stem carries: its own track keys (a treatment companion folded into its
 * layer), or, for a panel stem, the audible layers on its buses. Plan order, each once. Mix / master: undefined.
 */
export function fileLayerIds(planned: PlannedFileKeys, planTracks: readonly PlanTrackKeys[]): string[] | undefined {
  if (planned.kind !== 'stem' && planned.kind !== 'editable') return undefined;
  let keys: readonly string[] = planned.trackKeys ?? [];
  if (keys.length === 0 && planned.busKeys && planned.busKeys.length > 0) {
    const buses = new Set(planned.busKeys);
    keys = planTracks.filter((t: PlanTrackKeys) => !t.muted && !!t.busKey && buses.has(t.busKey)).map((t: PlanTrackKeys) => t.trackKey);
  }
  const ids: string[] = [];
  for (const key of keys) {
    const id = layerIdOfTrackKey(key);
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

export interface PathFreeContext {
  /** The export's folder (absolute). */
  folder: string;
  /** The user's home directory (absolute). */
  home: string;
}

/** Free text without absolute paths: paths inside the bundle become bundle-relative, the home shows as "~". */
export function pathFreeText(text: string, ctx: PathFreeContext): string {
  let out = text.split(`${ctx.folder}${path.sep}`).join('');
  if (ctx.home) out = out.split(ctx.home).join('~');
  return out;
}

/** The loudness report without its absolute file path (master.input / master.output, path-free). */
export function withoutPath<T extends { path?: unknown }>(side: T): Omit<T, 'path'> {
  const { path: omitted, ...rest } = side;
  void omitted;
  return rest;
}
