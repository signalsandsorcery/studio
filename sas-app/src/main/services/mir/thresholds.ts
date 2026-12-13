/**
 * S-389: the versioned thresholds file (`resources/mir/thresholds-v1.json`) — the ONLY home of the
 * tolerances and thresholds the outcome verifier and the measurements use (no hardcoded heuristics).
 *
 * Every leaf is `{ value, basis, provenance }`; `validateThresholdsDocument` refuses a file with a
 * number outside a leaf, a leaf without provenance, or an unknown basis, so provenance completeness is
 * structural, not a convention. Outcome evidence reaches a leaf as `ref: "thresholds-v1:<dotted path>"`;
 * `approx` tolerances live under `tolerances.<measurement id>.<field>`.
 *
 * Where the file is: `SAS_MIR_THRESHOLDS_PATH` (tests, tools) → `<process.resourcesPath>/mir/` (a
 * packaged app: package.json build.extraResources ships `resources/mir/`) → `<sas-app>/resources/mir/`
 * (dev and jest, resolved from this module's own directory like AudioToolInstaller does). The first
 * that exists wins.
 */

import * as fs from 'fs';
import * as path from 'path';

import type { MeasurementValue } from '../../../shared/types/measurement.types';

export const THRESHOLDS_VERSION = 'thresholds-v1' as const;
export const THRESHOLDS_FILENAME = `${THRESHOLDS_VERSION}.json`;
export const THRESHOLDS_REF_PREFIX = `${THRESHOLDS_VERSION}:`;

export const THRESHOLD_BASES = ['mirrors_code', 'spec', 'design', 'provisional'] as const;
export type ThresholdBasis = (typeof THRESHOLD_BASES)[number];

export interface ThresholdLeaf {
  value: MeasurementValue;
  basis: ThresholdBasis;
  provenance: string;
}

/** A validated thresholds document plus lookups. */
export interface Thresholds {
  version: string;
  /** Where it was read from ('' for an in-memory document). */
  sourcePath: string;
  /** Every leaf by dotted path. */
  leaves: ReadonlyMap<string, ThresholdLeaf>;
}

export type ThresholdsValidation = { ok: true; leaves: Map<string, ThresholdLeaf>; version: string } | { ok: false; errors: string[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLeafShaped(value: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(value, 'value');
}

function isJsonValue(value: unknown): value is MeasurementValue {
  if (value === null) return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (isPlainObject(value)) return Object.values(value).every(isJsonValue);
  return false;
}

/** Collect every number anywhere under `value` (to prove no number sits outside a leaf). */
function containsNumber(value: unknown): boolean {
  if (typeof value === 'number') return true;
  if (Array.isArray(value)) return value.some(containsNumber);
  if (isPlainObject(value)) return Object.values(value).some(containsNumber);
  return false;
}

/**
 * Validate a parsed thresholds document. Top-level `version` must be `thresholds-v1`; top-level
 * `about` is free text; every other key is a tree whose leaves are `{value, basis, provenance}`.
 */
export function validateThresholdsDocument(doc: unknown): ThresholdsValidation {
  const errors: string[] = [];
  if (!isPlainObject(doc)) return { ok: false, errors: ['the document is not a JSON object'] };
  if (doc.version !== THRESHOLDS_VERSION) {
    errors.push(`version must be "${THRESHOLDS_VERSION}" (got ${JSON.stringify(doc.version)})`);
  }
  const leaves = new Map<string, ThresholdLeaf>();

  const walk = (node: unknown, at: string): void => {
    if (!isPlainObject(node)) {
      if (containsNumber(node)) errors.push(`${at}: a number outside a {value, basis, provenance} leaf`);
      else errors.push(`${at}: expected an object (a group or a leaf)`);
      return;
    }
    if (isLeafShaped(node)) {
      const errorsBefore = errors.length;
      const extra = Object.keys(node).filter((k) => k !== 'value' && k !== 'basis' && k !== 'provenance');
      if (extra.length > 0) errors.push(`${at}: unexpected leaf keys ${extra.join(', ')}`);
      if (!isJsonValue(node.value)) errors.push(`${at}: value is not finite JSON`);
      if (typeof node.basis !== 'string' || !(THRESHOLD_BASES as readonly string[]).includes(node.basis)) {
        errors.push(`${at}: basis must be one of ${THRESHOLD_BASES.join(' | ')}`);
      }
      if (typeof node.provenance !== 'string' || node.provenance.trim() === '') {
        errors.push(`${at}: provenance is missing`);
      }
      if (errors.length === errorsBefore) {
        leaves.set(at, {
          value: node.value as MeasurementValue,
          basis: node.basis as ThresholdBasis,
          provenance: node.provenance as string,
        });
      }
      return;
    }
    const keys = Object.keys(node);
    if (keys.length === 0) errors.push(`${at}: an empty group`);
    for (const key of keys) walk(node[key], at === '' ? key : `${at}.${key}`);
  };

  for (const [key, node] of Object.entries(doc)) {
    if (key === 'version' || key === 'about') continue;
    walk(node, key);
  }
  if (typeof doc.about !== 'string' || doc.about.trim() === '') errors.push('about: a description of the file is missing');
  return errors.length > 0 ? { ok: false, errors } : { ok: true, leaves, version: THRESHOLDS_VERSION };
}

/** Build a Thresholds from an already-parsed document (throws on an invalid one). */
export function thresholdsFromDocument(doc: unknown, sourcePath = ''): Thresholds {
  const validation = validateThresholdsDocument(doc);
  if (!validation.ok) {
    throw new Error(`invalid ${THRESHOLDS_FILENAME}${sourcePath ? ` (${sourcePath})` : ''}: ${validation.errors.join('; ')}`);
  }
  return { version: validation.version, sourcePath, leaves: validation.leaves };
}

/** The candidate locations of the thresholds file, in precedence order. */
export function thresholdsFileCandidates(): string[] {
  const candidates: string[] = [];
  const override = process.env.SAS_MIR_THRESHOLDS_PATH;
  if (typeof override === 'string' && override.trim() !== '') candidates.push(override);
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === 'string' && resourcesPath !== '') {
    candidates.push(path.join(resourcesPath, 'mir', THRESHOLDS_FILENAME));
  }
  // src/main/services/mir (ts-jest) and dist/main/services/mir (tsc) are both four levels below sas-app/.
  candidates.push(path.resolve(__dirname, '..', '..', '..', '..', 'resources', 'mir', THRESHOLDS_FILENAME));
  return candidates;
}

/** Read and validate the thresholds file from disk (throws when none exists or it is invalid). */
export function loadThresholdsFile(filePath?: string): Thresholds {
  const candidates = filePath ? [filePath] : thresholdsFileCandidates();
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error(`${THRESHOLDS_FILENAME} not found (looked in: ${candidates.join(', ')})`);
  const parsed: unknown = JSON.parse(fs.readFileSync(found, 'utf8'));
  return thresholdsFromDocument(parsed, found);
}

let cached: Thresholds | null = null;

/** The app's thresholds (read once). */
export function getThresholds(): Thresholds {
  if (!cached) cached = loadThresholdsFile();
  return cached;
}

/** Test hook. */
export function _resetThresholdsCacheForTesting(): void {
  cached = null;
}

export type ThresholdRefResolution =
  | { ok: true; path: string; value: MeasurementValue; leaf: ThresholdLeaf }
  | { ok: false; reason: string };

/** Resolve `thresholds-v1:<dotted path>` to its leaf. */
export function resolveThresholdRef(thresholds: Thresholds, ref: string): ThresholdRefResolution {
  const prefix = `${thresholds.version}:`;
  if (!ref.startsWith(prefix)) {
    return { ok: false, reason: `ref "${ref}" does not name ${thresholds.version} (expected "${prefix}<path>")` };
  }
  const leafPath = ref.slice(prefix.length);
  const leaf = thresholds.leaves.get(leafPath);
  if (!leaf) return { ok: false, reason: `ref "${ref}": no such leaf in ${thresholds.version}` };
  return { ok: true, path: leafPath, value: leaf.value, leaf };
}

export interface Tolerance {
  abs: number;
  multiples?: number[];
  /** The thresholds path of `abs`. */
  path: string;
}

/** The `approx` tolerance for one measurement field, or null when the file defines none. */
export function toleranceFor(thresholds: Thresholds, measurementId: string, field: string): Tolerance | null {
  const base = `tolerances.${measurementId}.${field}`;
  const abs = thresholds.leaves.get(`${base}.abs`);
  if (!abs || typeof abs.value !== 'number') return null;
  const multiplesLeaf = thresholds.leaves.get(`${base}.multiples`);
  const multiples =
    multiplesLeaf && Array.isArray(multiplesLeaf.value) && multiplesLeaf.value.every((m): m is number => typeof m === 'number')
      ? (multiplesLeaf.value as number[])
      : undefined;
  return { abs: abs.value, ...(multiples ? { multiples } : {}), path: `${base}.abs` };
}

/** The default minimum confidence for evidence from one measurement id, or null. */
export function minConfidenceFor(thresholds: Thresholds, measurementId: string): { value: number; path: string } | null {
  const leafPath = `confidence.${measurementId}.min`;
  const leaf = thresholds.leaves.get(leafPath);
  return leaf && typeof leaf.value === 'number' ? { value: leaf.value, path: leafPath } : null;
}

/** A numeric leaf by path (for measurement code that needs one threshold), or null. */
export function numericThreshold(thresholds: Thresholds, leafPath: string): number | null {
  const leaf = thresholds.leaves.get(leafPath);
  return leaf && typeof leaf.value === 'number' ? leaf.value : null;
}
