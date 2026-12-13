/**
 * S-680 part 2: the S-655 large-value offload (core-data-blobs.ts `offloadLargeFields`), for the copy converter's plan.
 *
 * v1 panel values over D27's 1 MiB (a Surge panel's `soundHistory`: 1.1-5.4 MB, 106 values in 21 album songs) are
 * dropped by stage B today. The live app keeps them by putting every large base64 field in its own `data/` blob and
 * leaving `{"$blob": "data/<sha>.json", "enc": "base64"}` in the value. This module makes the same value for the plan,
 * synchronously and with no core client: a part's ref is the one the core's `data.put` gives it, `data/<sha256 of the
 * part's compact JSON>.json` (`entity_data::check_value`'s bytes; a base64 string's JSON is `"<s>"`). A guard test
 * runs both implementations over the same values and requires the same output.
 *
 * Stage B cannot store a part on its own yet (the plan has no `data.put`): the parts ride the plan only when the core
 * serves `convert.putData` (see plan-builder.ts `PLAN_DATA_PUT`). Pure.
 */

import { createHash } from 'crypto';

/** The live app's thresholds (core-data-blobs.ts), restated: a guard test pins them equal. */
export const OFFLOAD_VALUE_BYTES = 256 * 1024;
export const OFFLOAD_FIELD_BYTES = 64 * 1024;
export const BLOB_CHUNK_CHARS = 768 * 1024;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const DATA_REF = /^data\/[0-9a-f]{64}\.json$/;

function isBlobMarker(v: unknown): boolean {
  if (!isRecord(v)) return false;
  const keys = Object.keys(v);
  if (keys.length !== 2 || v.enc !== 'base64' || !('$blob' in v)) return false;
  const b = v.$blob;
  if (typeof b === 'string') return DATA_REF.test(b);
  return Array.isArray(b) && b.length > 0 && b.every((r: unknown) => typeof r === 'string' && DATA_REF.test(r));
}

function isLiteralEscape(v: unknown): boolean {
  return isRecord(v) && Object.keys(v).length === 1 && '$lit' in v;
}

function isLookalike(v: unknown): boolean {
  return isBlobMarker(v) || isLiteralEscape(v);
}

function hasLookalike(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasLookalike);
  if (!isRecord(v)) return false;
  return isLookalike(v) || Object.values(v).some(hasLookalike);
}

function escapeLookalikes(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(escapeLookalikes);
  if (!isRecord(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = escapeLookalikes(x);
  return isLookalike(v) ? { $lit: out } : out;
}

function isOffloadable(s: string): boolean {
  return s.length >= OFFLOAD_FIELD_BYTES && BASE64.test(s);
}

/** The core's `data/` ref of a part (its compact JSON's sha-256). */
export function dataRefOf(part: string): string {
  return `data/${createHash('sha256').update(JSON.stringify(part), 'utf8').digest('hex')}.json`;
}

export interface PlanOffload {
  /** The value to store (markers in place of the large fields; the look-alike escape applied). */
  value: unknown;
  /** Every distinct part to put first, in order, with its ref. */
  parts: Array<{ ref: string; part: string }>;
}

/** `offloadLargeFields` for the plan: the same value, the parts listed instead of put. */
export function planOffload(raw: unknown): PlanOffload {
  const value = hasLookalike(raw) ? escapeLookalikes(raw) : raw;
  if (value === null || value === undefined || Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8') <= OFFLOAD_VALUE_BYTES) return { value, parts: [] };
  const fields = new Set<string>();
  const collect = (v: unknown): void => {
    if (typeof v === 'string') {
      if (isOffloadable(v)) fields.add(v);
    } else if (Array.isArray(v)) for (const x of v) collect(x);
    else if (isRecord(v)) for (const x of Object.values(v)) collect(x);
  };
  collect(value);
  if (fields.size === 0) return { value, parts: [] };
  const parts: Array<{ ref: string; part: string }> = [];
  const seen = new Map<string, string>();
  const markers = new Map<string, { $blob: string | string[]; enc: 'base64' }>();
  for (const s of fields) {
    const refs: string[] = [];
    for (let i = 0; i < s.length; i += BLOB_CHUNK_CHARS) {
      const part = s.slice(i, i + BLOB_CHUNK_CHARS);
      let ref = seen.get(part);
      if (ref === undefined) {
        ref = dataRefOf(part);
        seen.set(part, ref);
        parts.push({ ref, part });
      }
      refs.push(ref);
    }
    markers.set(s, { $blob: refs.length === 1 ? (refs[0] as string) : refs, enc: 'base64' });
  }
  const replace = (v: unknown): unknown => {
    if (typeof v === 'string') return markers.get(v) ?? v;
    if (Array.isArray(v)) return v.map(replace);
    if (isRecord(v)) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = replace(x);
      return out;
    }
    return v;
  };
  return { value: replace(value), parts };
}
