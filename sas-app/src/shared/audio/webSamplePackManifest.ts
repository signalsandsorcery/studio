// Shared compact web sample-pack manifest types & validator (GCS-aligned, zero-Node).
// Reuses PACK_BASE_URL and PackVariantName ('small') from ../constants/sample-packs
// for browser OPFS/Cache-API lazy pack loading while keeping Electron 100% unchanged.

import { PACK_BASE_URL, type PackVariantName } from '../constants/sample-packs';
import { isSafeObjectKey } from '../utils/safe-object-keys';

export { PACK_BASE_URL, type PackVariantName };

export const WEB_SAMPLE_PACK_VARIANT: PackVariantName = 'small';

export type SamplePackFormat = 'opus' | 'ogg' | 'wav' | 'qoa';
export type SamplePackCategory = 'drums' | 'instruments' | 'loops';

export const SAMPLE_PACK_FORMATS: readonly SamplePackFormat[] = ['opus', 'ogg', 'wav', 'qoa'];
export const SAMPLE_PACK_CATEGORIES: readonly SamplePackCategory[] = ['drums', 'instruments', 'loops'];

/** Default mobile-Safari-safe pack ceiling (15 MiB). */
export const DEFAULT_MAX_SAMPLE_PACK_BYTES = 15 * 1024 * 1024;

export interface SamplePackSlice {
  offsetBytes: number;
  lengthBytes: number;
  durationMs?: number;
  rootMidi?: number;
  bpm?: number;
  label?: string;
}

export interface WebSamplePackManifest {
  packId: string;
  category: SamplePackCategory;
  format: SamplePackFormat;
  byteSize: number;
  sha256: string;
  baseUrl: string;
  version?: string;
  displayName?: string;
  description?: string;
  notes?: Record<string, SamplePackSlice>;
  slices?: Record<string, SamplePackSlice>;
}

export type ManifestValidationResult =
  | { ok: true; manifest: WebSamplePackManifest }
  | { ok: false; error: string };

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function isSafeSamplePackId(packId: unknown): packId is string {
  return (
    typeof packId === 'string' &&
    packId.length > 0 &&
    packId.length <= 128 &&
    !packId.includes('..') &&
    !packId.includes('/') &&
    !packId.includes('\\') &&
    // eslint-disable-next-line no-control-regex
    !/[\x00-\x1f]/.test(packId)
  );
}

export function isValidSha256Hex(sha256: unknown): sha256 is string {
  return typeof sha256 === 'string' && SHA256_HEX_RE.test(sha256.trim());
}

function isAllowedBaseUrl(baseUrl: unknown): baseUrl is string {
  if (typeof baseUrl !== 'string') return false;
  const trimmed = baseUrl.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\x00-\x1f\s]/.test(trimmed)) return false;
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function validateSliceMap(
  raw: unknown,
  label: string,
  byteSize: number,
): { ok: true; map?: Record<string, SamplePackSlice> } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: `${label} must be an object map` };
  }
  const map: Record<string, SamplePackSlice> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSafeObjectKey(k)) {
      return { ok: false, error: `${label} contains unsafe key` };
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      return { ok: false, error: `${label}.${k} must be an object` };
    }
    const s = v as Record<string, unknown>;
    const offsetBytes = s.offsetBytes;
    const lengthBytes = s.lengthBytes;
    if (
      typeof offsetBytes !== 'number' ||
      !Number.isInteger(offsetBytes) ||
      offsetBytes < 0
    ) {
      return { ok: false, error: `${label}.${k}.offsetBytes must be a non-negative integer` };
    }
    if (
      typeof lengthBytes !== 'number' ||
      !Number.isInteger(lengthBytes) ||
      lengthBytes <= 0
    ) {
      return { ok: false, error: `${label}.${k}.lengthBytes must be a positive integer` };
    }
    if (offsetBytes + lengthBytes > byteSize) {
      return { ok: false, error: `${label}.${k} exceeds manifest byteSize` };
    }
    const slice: SamplePackSlice = { offsetBytes, lengthBytes };
    if (typeof s.durationMs === 'number' && Number.isFinite(s.durationMs) && s.durationMs > 0) {
      slice.durationMs = s.durationMs;
    }
    if (
      typeof s.rootMidi === 'number' &&
      Number.isInteger(s.rootMidi) &&
      s.rootMidi >= 0 &&
      s.rootMidi <= 127
    ) {
      slice.rootMidi = s.rootMidi;
    }
    if (typeof s.bpm === 'number') {
      if (!Number.isFinite(s.bpm) || s.bpm < 20 || s.bpm > 400) {
        return { ok: false, error: `${label}.${k}.bpm must be a finite number between 20 and 400` };
      }
      slice.bpm = s.bpm;
    } else if (s.bpm !== undefined) {
      return { ok: false, error: `${label}.${k}.bpm must be a number` };
    }
    if (typeof s.label === 'string' && s.label.length > 0 && s.label.length <= 128) {
      slice.label = s.label;
    }
    map[k] = slice;
  }
  return { ok: true, map };
}

export function validateWebSamplePackManifest(
  input: unknown,
  opts?: { maxBytes?: number },
): ManifestValidationResult {
  const maxBytes =
    typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : DEFAULT_MAX_SAMPLE_PACK_BYTES;

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Manifest must be an object' };
  }
  const m = input as Record<string, unknown>;

  if (!isSafeSamplePackId(m.packId)) {
    return { ok: false, error: 'Invalid packId' };
  }
  if (
    typeof m.category !== 'string' ||
    !(SAMPLE_PACK_CATEGORIES as readonly string[]).includes(m.category)
  ) {
    return { ok: false, error: 'Invalid category (expected drums, instruments, or loops)' };
  }
  if (
    typeof m.format !== 'string' ||
    !(SAMPLE_PACK_FORMATS as readonly string[]).includes(m.format)
  ) {
    return { ok: false, error: 'Invalid format (expected opus, ogg, wav, or qoa)' };
  }
  if (typeof m.byteSize !== 'number' || !Number.isInteger(m.byteSize) || m.byteSize <= 0) {
    return { ok: false, error: 'byteSize must be a positive integer' };
  }
  if (m.byteSize > maxBytes) {
    return { ok: false, error: `byteSize (${m.byteSize}) exceeds maxBytes (${maxBytes})` };
  }
  if (!isValidSha256Hex(m.sha256)) {
    return { ok: false, error: 'sha256 must be a 64-character hex string' };
  }
  if (!isAllowedBaseUrl(m.baseUrl)) {
    return { ok: false, error: 'baseUrl must be an https URL, localhost http URL, or root-relative path' };
  }

  const notesRes = validateSliceMap(m.notes, 'notes', m.byteSize);
  if (!notesRes.ok) return notesRes;

  const slicesRes = validateSliceMap(m.slices, 'slices', m.byteSize);
  if (!slicesRes.ok) return slicesRes;

  if (m.category === 'loops' && (!slicesRes.map || Object.keys(slicesRes.map).length === 0)) {
    return { ok: false, error: 'Loop starter packs must include at least one slice' };
  }

  const displayName =
    typeof m.displayName === 'string' && m.displayName.trim().length > 0
      ? m.displayName.trim().slice(0, 128)
      : undefined;
  const description =
    typeof m.description === 'string' && m.description.trim().length > 0
      ? m.description.trim().slice(0, 320)
      : undefined;

  const manifest: WebSamplePackManifest = {
    packId: m.packId,
    category: m.category as SamplePackCategory,
    format: m.format as SamplePackFormat,
    byteSize: m.byteSize,
    sha256: m.sha256.trim().toLowerCase(),
    baseUrl: m.baseUrl.trim(),
    ...(typeof m.version === 'string' && m.version.trim().length > 0 ? { version: m.version.trim() } : {}),
    ...(displayName ? { displayName } : {}),
    ...(description ? { description } : {}),
    ...(notesRes.map ? { notes: notesRes.map } : {}),
    ...(slicesRes.map ? { slices: slicesRes.map } : {}),
  };

  return { ok: true, manifest };
}

export function resolveSamplePackAssetUrl(manifest: WebSamplePackManifest): string {
  const base = manifest.baseUrl.replace(/\/+$/, '');
  return `${base}/${encodeURIComponent(manifest.packId)}.${manifest.format}`;
}

/**
 * Build the canonical Google Cloud Storage base URL for a compact (`small`) web
 * sample pack under `PACK_BASE_URL` (`https://storage.googleapis.com/docs-assets`).
 */
export function buildGcsSmallPackBaseUrl(packId: string, version?: string): string {
  if (!isSafeSamplePackId(packId)) {
    throw new Error('Invalid sample packId');
  }
  const base = PACK_BASE_URL.replace(/\/+$/, '');
  if (version !== undefined) {
    if (!isSafeSamplePackId(version)) {
      throw new Error('Invalid sample pack version');
    }
    return `${base}/${encodeURIComponent(packId)}/${encodeURIComponent(version)}/${WEB_SAMPLE_PACK_VARIANT}`;
  }
  return `${base}/${encodeURIComponent(packId)}/${WEB_SAMPLE_PACK_VARIANT}`;
}

export const DEFAULT_WEB_PACKS_INDEX_URL = `${PACK_BASE_URL.replace(/\/+$/, '')}/web-packs-index.json`;

export interface FetchWebSamplePackIndexOptions {
  fetcher?: (url: string) => Promise<Response>;
  maxBytes?: number;
  /** Called when no list came: no connection, a server in trouble, or an answer that is no list. Not for a 404: that server has none. */
  onNoAnswer?: () => void;
}

/**
 * Fetch and validate the remote web sample-pack index JSON (`WebSamplePackManifest[]`
 * or `{ packs: WebSamplePackManifest[] }`). Rejects unsafe URLs and invalid entries,
 * and returns `[]` gracefully on offline/404/invalid JSON.
 */
export async function fetchWebSamplePackIndex(
  indexUrl?: string,
  options?: FetchWebSamplePackIndexOptions,
): Promise<WebSamplePackManifest[]> {
  const url = indexUrl ?? DEFAULT_WEB_PACKS_INDEX_URL;
  if (!isAllowedBaseUrl(url)) {
    return [];
  }

  const doFetch = options?.fetcher ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) {
    return [];
  }

  let res: Response;
  try {
    res = await doFetch(url);
  } catch {
    options?.onNoAnswer?.();
    return [];
  }

  if (!res || !res.ok || typeof res.json !== 'function') {
    if (res?.status !== 404) options?.onNoAnswer?.();
    return [];
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    options?.onNoAnswer?.();
    return [];
  }

  const candidates = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { packs?: unknown }).packs)
      ? (parsed as { packs: unknown[] }).packs
      : null;

  if (!candidates) {
    options?.onNoAnswer?.();
    return [];
  }

  const valid: WebSamplePackManifest[] = [];
  for (const entry of candidates) {
    const validated = validateWebSamplePackManifest(entry, { maxBytes: options?.maxBytes });
    if (validated.ok) {
      valid.push(validated.manifest);
    }
  }
  return valid;
}
