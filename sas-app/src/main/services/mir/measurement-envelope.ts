/**
 * S-389: building `Measurement` envelopes (shared/types/measurement.types.ts).
 *
 * One constructor so every producer stamps the same fields the same way: `paramsHash` is the sha256
 * of the canonical (key-sorted) JSON of `params` — the same canonical form the arranger manifest uses
 * (manifest-builder.ts `canonicalJson`) — so it is stable across key order and process restarts.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';

import type {
  Measurement,
  MeasurementId,
  MeasurementNoiseFloor,
  MeasurementProducer,
  MeasurementStatus,
  MeasurementSubject,
  MeasurementValues,
} from '../../../shared/types/measurement.types';
import { canonicalJson, sha256OfJson } from '../arranger/manifest-builder';

export { canonicalJson };

/** sha256 of the canonical JSON of a measurement's params. */
export function paramsHashOf(params: MeasurementValues): string {
  return sha256OfJson(params);
}

/** The subject key of a DB read: sha256 of the canonical JSON of the facts read. */
export function sha256OfFacts(facts: MeasurementValues): string {
  return sha256OfJson(facts);
}

/** sha256 of a file's bytes (streamed). */
export function sha256OfFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk: Buffer | string) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export interface MeasurementInput {
  id: MeasurementId;
  subject: MeasurementSubject;
  producedBy: MeasurementProducer;
  params: MeasurementValues;
  status: MeasurementStatus;
  values: MeasurementValues | null;
  confidence?: number | null;
  noiseFloor?: MeasurementNoiseFloor | null;
  reason?: string;
  /** ISO-8601; defaults to now. */
  measuredAt?: string;
}

export function buildMeasurement(input: MeasurementInput): Measurement {
  return {
    id: input.id,
    subject: input.subject,
    producedBy: input.producedBy,
    params: input.params,
    paramsHash: paramsHashOf(input.params),
    status: input.status,
    values: input.values,
    confidence: input.confidence ?? null,
    noiseFloor: input.noiseFloor ?? null,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    measuredAt: input.measuredAt ?? new Date().toISOString(),
  };
}

/** A measurement that could not be produced (unsupported / error) — values null. */
export function failedMeasurement(
  id: MeasurementId,
  subject: MeasurementSubject,
  producedBy: MeasurementProducer,
  params: MeasurementValues,
  status: Exclude<MeasurementStatus, 'ok'>,
  reason: string
): Measurement {
  return buildMeasurement({ id, subject, producedBy, params, status, values: null, reason });
}
