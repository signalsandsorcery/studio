/**
 * S-655: large base64 fields of entity data values live in their own blobs on a project of the engine core.
 *
 * Why: D27 caps one entity data value at 1 MiB (`entity_data::caps::VALUE_BYTES`). A Surge panel's sound history holds
 * up to 12 whole instrument states (about 300 KB of base64 each) in ONE value (`<pluginId>/soundHistory` on the
 * track), so from the 4th shuffle on the core refused it (`MODEL_LIMIT_EXCEEDED`, count 3,435,981 in output.log).
 *
 * How (the core's own D27/D30 mechanism, the core data handler,
 * `crates/model/src/entity_data.rs`; no core change):
 *   - `data.put {value}` puts any JSON value (a string too) in the package's `data/` store as `data/<sha256>.json`
 *     and answers its ref; a dedup put returns the same ref and touches the blob's mtime.
 *   - A data value that names a store path in one of its strings lists it in its entry's `blobs` (the writer's scan).
 *     GC never trashes a blob the open document, either manifest (so a save and a reopen) or a kept log line (so undo
 *     and redo) names, and a fresh put is protected for one grace before anything names it. A façade copy
 *     (`scene.duplicate`, `track.copyToScene`) shares a blob that holds no copied uuid. So a ref inside a value keeps
 *     its blob alive exactly as long as the value can be reached.
 *   - The put of a value naming a `data/` path is refused `BLOB_MISSING` unless the core knows that blob, so the field
 *     blobs are put first, then the value that names them.
 *
 * The rule (write side, {@link offloadLargeFields}):
 *   - A value whose JSON is at most {@link OFFLOAD_VALUE_BYTES} (256 KiB) is sent as it is: every ordinary panel value
 *     keeps its one blob and its one round trip, byte for byte as before.
 *   - In a larger value, every string of at least {@link OFFLOAD_FIELD_BYTES} (64 KiB) that is wholly STANDARD base64
 *     (`[A-Za-z0-9+/]`, `=` padding) is put as its own blob and replaced by `{"$blob": "data/<sha>.json", "enc":
 *     "base64"}` (a string over {@link BLOB_CHUNK_CHARS} is split, and `$blob` is the array of its parts' refs).
 *     Base64 only, because the standard alphabet has no `-`, so such a string can never hold a canonical uuid: D23's
 *     remap of a copy rewrites the uuids of the VALUE (its `ids`), and a uuid moved into a separate blob would escape
 *     it. Other long strings (lyrics, prompts) stay inline and keep the 1 MiB cap's refusal.
 *   - A history rewrite then logs about 1 KB plus the one new state, not 12 states (D27's horizon bound), and equal
 *     states across entries, tracks and copies share one blob.
 *
 * The read side ({@link rehydrateValues}) puts every field back before a caller sees the value: the panels
 * (`getSceneData`, `getAllSceneData`) and any headless reader of the S6 storage get the value they wrote. A value
 * stored inline before this change has no marker and reads as it was. A ref the package does not hold is refused in
 * words (`BLOB_MISSING`), never read as an absent value (so a panel never writes its default over real data).
 *
 * Look-alikes (red team NIT): a caller's own object that has a marker's shape, or the escape's own shape `{"$lit": x}`,
 * is sent as `{"$lit": <that object>}` (its children still processed as usual) and unwrapped on read, so no value a
 * caller writes is ever mistaken for a marker. The escape runs on every write, small values included; a value with no
 * look-alike is sent unchanged.
 *
 * The legacy engine (v1) projects never reach this module: it is called only by the core entity-data writer and reader
 * (core-entity-data.ts); the music-DB `plugin_data` path is unchanged (D-418, D-452), and nothing here writes the
 * music DB (D-488).
 */

import { coreAppDataClient, DATA_GET_REFS_MAX, DATA_REF, type DataGetReply, type DataPutReply } from './core-app-data';
import type { CoreWriteResult } from './core-intents';

/** A value whose JSON is at most this many bytes is stored inline (unchanged). */
export const OFFLOAD_VALUE_BYTES = 256 * 1024;
/** In a larger value, a base64 string of at least this many characters becomes its own blob. */
export const OFFLOAD_FIELD_BYTES = 64 * 1024;
/** One blob's most characters: its JSON (the string plus two quotes) stays well under D27's 1 MiB. */
export const BLOB_CHUNK_CHARS = 768 * 1024;
/** The app's cache of field blobs by ref (content-addressed, so never stale), in characters. */
export const BLOB_CACHE_CHARS = 32 * 1024 * 1024;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The marker a field blob leaves in its value. */
export interface BlobMarker {
  $blob: string | string[];
  enc: 'base64';
}

/** The blob calls this module makes (the core app-data client by default; tests pass a fake). */
export interface CoreBlobPort {
  dataPut(value: unknown): Promise<CoreWriteResult<DataPutReply>>;
  dataGet(refs: readonly string[]): Promise<CoreWriteResult<DataGetReply>>;
}

function defaultPort(): CoreBlobPort {
  return coreAppDataClient();
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Exactly `{$blob, enc: "base64"}`, `$blob` a data ref or a non-empty array of them. */
export function isBlobMarker(v: unknown): v is BlobMarker {
  if (!isRecord(v)) return false;
  const keys = Object.keys(v);
  if (keys.length !== 2 || v.enc !== 'base64' || !('$blob' in v)) return false;
  const b = v.$blob;
  if (typeof b === 'string') return DATA_REF.test(b);
  return Array.isArray(b) && b.length > 0 && b.every((r: unknown) => typeof r === 'string' && DATA_REF.test(r));
}

/** Exactly `{$lit: x}`: the escape of a caller's look-alike object. */
export function isLiteralEscape(v: unknown): v is { $lit: unknown } {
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

/** `v` with every look-alike object wrapped as `{$lit: object}` (its children escaped too). */
function escapeLookalikes(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(escapeLookalikes);
  if (!isRecord(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = escapeLookalikes(x);
  return isLookalike(v) ? { $lit: out } : out;
}

function refsOf(m: BlobMarker): string[] {
  return typeof m.$blob === 'string' ? [m.$blob] : m.$blob;
}

/** Whether `s` moves to its own blob (in a value over the threshold). */
export function isOffloadable(s: string): boolean {
  return s.length >= OFFLOAD_FIELD_BYTES && BASE64.test(s);
}

// ---------------------------------------------------------------------------------------------------------------
// The cache (field blobs are immutable: a ref always names the same bytes)
// ---------------------------------------------------------------------------------------------------------------

const cache = new Map<string, string>();
let cacheChars = 0;

function cacheGet(ref: string): string | undefined {
  const s = cache.get(ref);
  if (s !== undefined) {
    cache.delete(ref);
    cache.set(ref, s);
  }
  return s;
}

function cacheSet(ref: string, s: string): void {
  if (s.length > BLOB_CACHE_CHARS) return;
  const had = cache.get(ref);
  if (had !== undefined) {
    cache.delete(ref);
    cacheChars -= had.length;
  }
  cache.set(ref, s);
  cacheChars += s.length;
  for (const [k, v] of cache) {
    if (cacheChars <= BLOB_CACHE_CHARS) break;
    cache.delete(k);
    cacheChars -= v.length;
  }
}

/** Test seam: forget every cached field blob (a reopen in a test must read from the core). */
export function _clearBlobCacheForTests(): void {
  cache.clear();
  cacheChars = 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Write: offload
// ---------------------------------------------------------------------------------------------------------------

function jsonBytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8');
}

/**
 * The value to send for `value`: itself when it is small or holds no large base64 string, else a copy with every
 * large base64 string put as its own blob and replaced by its marker. A put's refusal (busy, read-only, closing,
 * a full project) is returned as it is, so the writer's retry and its words apply to it.
 */
export async function offloadLargeFields(raw: unknown, port: CoreBlobPort = defaultPort()): Promise<CoreWriteResult<unknown>> {
  const value = hasLookalike(raw) ? escapeLookalikes(raw) : raw;
  if (value === null || value === undefined || jsonBytes(value) <= OFFLOAD_VALUE_BYTES) return { ok: true, data: value };
  const fields = new Set<string>();
  const collect = (v: unknown): void => {
    if (typeof v === 'string') {
      if (isOffloadable(v)) fields.add(v);
    } else if (Array.isArray(v)) {
      for (const x of v) collect(x);
    } else if (isRecord(v)) {
      for (const x of Object.values(v)) collect(x);
    }
  };
  collect(value);
  if (fields.size === 0) return { ok: true, data: value };

  // Put each distinct part once (equal states share a blob), before the value that names them.
  const markers = new Map<string, BlobMarker>();
  const putRefs = new Map<string, string>();
  for (const s of fields) {
    const parts: string[] = [];
    for (let i = 0; i < s.length; i += BLOB_CHUNK_CHARS) parts.push(s.slice(i, i + BLOB_CHUNK_CHARS));
    const refs: string[] = [];
    for (const part of parts) {
      let ref = putRefs.get(part);
      if (ref === undefined) {
        const r = await port.dataPut(part);
        if (!r.ok) return r;
        ref = r.data.ref;
        putRefs.set(part, ref);
        cacheSet(ref, part);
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
  return { ok: true, data: replace(value) };
}

// ---------------------------------------------------------------------------------------------------------------
// Read: rehydrate
// ---------------------------------------------------------------------------------------------------------------

/** Every field-blob ref the markers in `v` name; true when `v` holds a `$lit` escape. */
function collectRefs(v: unknown, into: Set<string>): boolean {
  let lit = false;
  if (Array.isArray(v)) {
    for (const x of v) lit = collectRefs(x, into) || lit;
  } else if (isRecord(v)) {
    if (isLiteralEscape(v)) {
      // The escaped object itself is never a marker; its children are read as usual.
      const inner = v.$lit;
      if (isRecord(inner)) for (const x of Object.values(inner)) collectRefs(x, into);
      else collectRefs(inner, into);
      return true;
    }
    if (isBlobMarker(v)) {
      for (const r of refsOf(v)) into.add(r);
      return false;
    }
    for (const x of Object.values(v)) lit = collectRefs(x, into) || lit;
  }
  return lit;
}

/**
 * Fetch every ref (cache first, then `data.get` in pages of at most 1024). A ref the core answers `missing` is asked
 * for again (it may only have missed the reply budget) while a round brings at least one ref; a round that brings
 * none ends the read with `BLOB_MISSING`.
 */
async function fetchAll(refs: Set<string>, port: CoreBlobPort): Promise<CoreWriteResult<Map<string, string>>> {
  const got = new Map<string, string>();
  let want: string[] = [];
  for (const r of refs) {
    const c = cacheGet(r);
    if (c !== undefined) got.set(r, c);
    else want.push(r);
  }
  while (want.length > 0) {
    const page = want.slice(0, DATA_GET_REFS_MAX);
    const r = await port.dataGet(page);
    if (!r.ok) return r;
    let brought = 0;
    for (const ref of page) {
      if (r.data.missing.includes(ref) || !(ref in r.data.values)) continue;
      const v = r.data.values[ref];
      if (typeof v !== 'string') {
        return { ok: false, errorCode: 'BLOB_INVALID', error: `The stored part ${ref} of a panel value is not base64 text; the value cannot be read.`, details: { ref }, retryable: false };
      }
      got.set(ref, v);
      cacheSet(ref, v);
      brought++;
    }
    if (brought === 0) {
      const lost = page.filter((ref) => !got.has(ref));
      return {
        ok: false,
        errorCode: 'BLOB_MISSING',
        error: `A saved panel value names ${lost.length === 1 ? 'a stored part' : `${lost.length} stored parts`} (${lost.slice(0, 3).join(', ')}${lost.length > 3 ? ', ...' : ''}) that this project does not hold, so the value cannot be read. Nothing was changed.`,
        details: { missing: lost },
        retryable: false,
      };
    }
    want = want.filter((ref) => !got.has(ref));
  }
  return { ok: true, data: got };
}

/**
 * `values` (key -> value, as the core answered them) with every marker replaced by its field. A value with no marker
 * (every value stored before S-655, and every small one) is returned as it is.
 */
export async function rehydrateValues(values: Record<string, unknown>, port: CoreBlobPort = defaultPort()): Promise<CoreWriteResult<Record<string, unknown>>> {
  const refs = new Set<string>();
  let lit = false;
  for (const v of Object.values(values)) lit = collectRefs(v, refs) || lit;
  if (refs.size === 0 && !lit) return { ok: true, data: values };
  const got: CoreWriteResult<Map<string, string>> = refs.size === 0 ? { ok: true, data: new Map() } : await fetchAll(refs, port);
  if (!got.ok) return got;
  const fill = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(fill);
    if (isRecord(v)) {
      if (isLiteralEscape(v)) {
        const inner = v.$lit;
        if (!isRecord(inner)) return fill(inner);
        const lo: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(inner)) lo[k] = fill(x);
        return lo;
      }
      if (isBlobMarker(v)) return refsOf(v).map((r) => got.data.get(r) as string).join('');
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = fill(x);
      return out;
    }
    return v;
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) out[k] = fill(v);
  return { ok: true, data: out };
}
