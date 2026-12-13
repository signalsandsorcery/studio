/**
 * S-550 slice A4 (note §2.0 B1a, R2-S2): fresh ids and the one remap table.
 *
 *   - Every scene, track, clip, bus, slot, audio clip, arrangement, alternative group (S-674) and the project gets a fresh uuid:
 *     v4(sha256("sas-convert/1\0" ‖ runId ‖ "\0" ‖ kind ‖ "\0" ‖ legacyId)[..16]). runId is fresh per run, so two
 *     copies share no id and nothing is shared with v1 (render-cache names, layer stems, the cloud). Tests inject it.
 *   - Instance ids are KEPT (lyrics sections key by them; they are scoped inside one arrangement doc with a fresh id).
 *   - {@link remapDeep}, the generic scan: every string and object key of a value; each uuid of a remapped entity, in
 *     any letter case (S-718: the table is keyed in lower case, so every case of one legacy id gets the same fresh id,
 *     always lower case), is replaced; objects are re-sorted. A uuid not in the table is left exactly as written and
 *     counted (dangling). A value it cannot read (base64-like, a compressed payload, a string over 1 MiB) is reported
 *     per key as opaque.
 *
 * Pure.
 */

import { createHash } from 'crypto';

export type EntityKind = 'project' | 'scene' | 'track' | 'clip' | 'bus' | 'slot' | 'audioClip' | 'arrangement' | 'altGroup';

/** A dashed uuid in any letter case (S-718: v1 and imports can store upper case; sas-convert T15 ignores case). */
export const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
export const OPAQUE_MAX = 1024 * 1024;

/** The fresh id of `legacyId` of `kind` for `runId` (note §2.0). */
export function freshId(runId: string, kind: string, legacyId: string): string {
  const b = createHash('sha256').update(`sas-convert/1\0${runId}\0${kind}\0${legacyId}`, 'utf8').digest().subarray(0, 16);
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = Buffer.from(b).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export class RemapTable {
  private readonly map = new Map<string, string>();
  private readonly legacy = new Set<string>();

  constructor(readonly runId: string) {}

  /** The fresh id of a legacy entity (stable within the run). The legacy id joins `legacyIds` (T15). */
  add(kind: EntityKind, legacyId: string, alsoMatch: readonly string[] = []): string {
    const key = legacyId.toLowerCase();
    const known = this.map.get(key);
    if (known) return known;
    const id = freshId(this.runId, kind, legacyId);
    this.map.set(key, id);
    this.legacy.add(legacyId);
    for (const a of alsoMatch) {
      this.map.set(a.toLowerCase(), id);
      this.legacy.add(a);
    }
    return id;
  }

  /** A derived id with no legacy counterpart (an empty clip for an audio track, a tile). */
  derived(kind: string, seed: string): string {
    return freshId(this.runId, kind, seed);
  }

  get(legacyId: string): string | undefined {
    return this.map.get(legacyId.toLowerCase());
  }

  /** Every legacy id replaced (plan.legacyIds: verify fails if any appears in any byte of the package). */
  legacyIds(): string[] {
    return [...this.legacy].sort();
  }

  /** The uuid-to-fresh pairs (for the generic scan). */
  entries(): Array<[string, string]> {
    return [...this.map.entries()];
  }
}

export interface ScanReport {
  replaced: number;
  /** uuid-shaped strings found that are not in the table (soft references left as they are). */
  dangling: number;
  /** JSON pointers of values the scan could not read. */
  opaque: string[];
}

export function emptyScanReport(): ScanReport {
  return { replaced: 0, dangling: 0, opaque: [] };
}

function looksOpaque(s: string): boolean {
  if (s.length > OPAQUE_MAX) return true;
  if (s.length >= 64 && /^[A-Za-z0-9+/=_\r\n-]+$/.test(s) && !UUID_RE.test(s)) {
    UUID_RE.lastIndex = 0;
    return true;
  }
  UUID_RE.lastIndex = 0;
  return false;
}

function remapString(s: string, table: RemapTable, rep: ScanReport): string {
  return s.replace(UUID_RE, (u: string): string => {
    const id = table.get(u);
    if (id) {
      rep.replaced += 1;
      return id;
    }
    rep.dangling += 1;
    return u;
  });
}

/**
 * S-718 AMEND: the stage-A refusal when two keys of one object remap to the same key: two letter cases of one legacy
 * id (`ABC…` and `abc…` both become the one fresh id). Merging them would drop one value silently; before S-718 the
 * upper-case key passed unchanged and sas-convert T15 refused the copy. Only object keys can merge: arrays keep every
 * item, and a string never merges two values.
 */
export const KEY_CASE_COLLISION = 'stage A refused the copy: two keys of one object name the same id in different letter case (one value would be lost)';

const ID_IN_SEGMENT = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}|[0-9a-f]{32}/i;

/** The place of a {@link KEY_CASE_COLLISION}: `what` (when given) and the object's JSON pointer, never an id. */
export class RemapKeyCollision extends Error {
  constructor(readonly place: string) {
    super(`${KEY_CASE_COLLISION}: ${place}`);
    this.name = 'RemapKeyCollision';
  }

  /** The same refusal with `what` (an arrangement, panel data) in front of its place. */
  within(what: string): RemapKeyCollision {
    return new RemapKeyCollision(`${what} ${this.place}`);
  }
}

/** A pointer with every segment that holds an id (a uuid, dashed or 32 hex, or a legacy id; case ignored) as `<id>`. */
function placeOf(pointer: string, table: RemapTable): string {
  if (pointer === '') return '/';
  const legacy = table.legacyIds().map((l) => l.toLowerCase()).filter((l) => l !== '');
  return pointer
    .split('/')
    .map((seg) => {
      const low = seg.toLowerCase();
      return ID_IN_SEGMENT.test(seg) || legacy.some((l) => low.includes(l)) ? '<id>' : seg;
    })
    .join('/');
}

/**
 * The generic uuid scan over a JSON value: strings, object keys, nested arrays and objects; objects re-sorted.
 * Throws {@link RemapKeyCollision} when two keys of one object remap to the same key (place only).
 */
export function remapDeep(value: unknown, table: RemapTable, rep: ScanReport, pointer = ''): unknown {
  if (typeof value === 'string') {
    if (looksOpaque(value)) {
      rep.opaque.push(pointer || '/');
      return value;
    }
    return remapString(value, table, rep);
  }
  if (Array.isArray(value)) return value.map((v: unknown, i: number) => remapDeep(v, table, rep, `${pointer}/${i}`));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).map(([k, v]): [string, unknown] => [
      remapString(k, table, rep),
      remapDeep(v, table, rep, `${pointer}/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`),
    ]);
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (let i = 1; i < entries.length; i++) {
      if ((entries[i] as [string, unknown])[0] === (entries[i - 1] as [string, unknown])[0]) throw new RemapKeyCollision(placeOf(pointer, table));
    }
    for (const [k, v] of entries) out[k] = v;
    return out;
  }
  return value;
}

/** Canonical JSON: object keys sorted at every depth (the plan's and report's byte form). */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v !== null && typeof v === 'object') {
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) o[k] = norm((v as Record<string, unknown>)[k]);
      return o;
    }
    return v;
  };
  return JSON.stringify(norm(value));
}
