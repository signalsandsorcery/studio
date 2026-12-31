/**
 * Surge XT WASM factory preset catalog, role/category mapping, SHA-256 verified
 * lazy `.fxp`/wavetable fetcher with IndexedDB caching, and shuffle logic.
 *
 * Runtime assets are loaded from `${PAGE_HOME}surge/patches/preset-manifest.json`
 * (from `signalsandsorcery/surge-wasm-headless`, tag `wasm-v0.1.0`, GPL-3.0-or-later).
 * When the manifest is unavailable (e.g., standalone dev build or unit tests that
 * have not loaded it), `isSurgeAvailable()` returns `false` and Studio Web falls
 * back cleanly to the built-in Web Poly Synth.
 */
import { PAGE_HOME } from './browserWorklets';

export const SURGE_PRESET_PREFIX = 'surge:';
export const SURGE_INSTRUMENT_ID = 'Surge XT';
export const SURGE_BASE = `${PAGE_HOME}surge/`;
export const SURGE_MANIFEST_URL = `${SURGE_BASE}patches/preset-manifest.json`;
export const SURGE_MANIFEST_SCHEMA = 1;

export const SURGE_ATTRIBUTION = {
  name: 'Surge XT',
  license: 'GPL-3.0-or-later',
  tag: 'wasm-v0.1.0',
  sourceUrl: 'https://github.com/signalsandsorcery/surge-wasm-headless/tree/wasm-v0.1.0',
} as const;

export interface SurgeManifestAsset {
  path: string;
  sizeBytes: number;
  sha256: string;
}

export interface SurgeManifestPreset {
  id: string;
  name: string;
  source?: string;
  folder?: string;
  category?: string;
  role?: string;
  author?: string;
  comment?: string;
  fxpPath: string;
  sizeBytes?: number;
  sha256?: string;
  requiredAssets?: string[];
  shuffleEligible?: boolean;
}

export interface SurgePresetManifest {
  schemaVersion: number;
  engine?: unknown;
  bootPack?: unknown;
  stats?: unknown;
  assets?: Record<string, SurgeManifestAsset>;
  presets: SurgeManifestPreset[];
}

export interface SurgePresetSummary {
  /** Studio preset id (`surge:<manifestId>`). */
  id: string;
  /** Raw manifest id (`factory/basses/attacky`). */
  manifestId: string;
  name: string;
  role: string;
  folder: string;
  category: string;
  displayCategory: string;
  description: string;
  shuffleEligible: boolean;
}

export interface SurgePresetPayload {
  entry: SurgeManifestPreset;
  presetBytes: ArrayBuffer;
  assets: Array<{ path: string; bytes: ArrayBuffer }>;
}

const MANIFEST_STORAGE_KEY = 'sas-surge-manifest-v1';
const IDB_NAME = 'sas-surge-presets';
const IDB_STORE = 'blobs';

/** Clean, musical factory defaults per role (all zero-external-asset factory presets). */
const PREFERRED_DEFAULT_IDS: Readonly<Record<string, readonly string[]>> = {
  lead: ['factory/leads/asymptote', 'factory/leads/banter', 'factory/leads/acidofil'],
  bass: ['factory/basses/attacky', 'factory/basses/bass-1', 'factory/basses/deep-end'],
  pad: ['factory/pads/bell-pad', 'factory/pads/bright', 'factory/pads/bells-and-sweep'],
  pluck: ['factory/plucks/bell-1', 'factory/plucks/80s-gliss', 'factory/plucks/acme'],
  poly: ['factory/polysynths/anthemish-1', 'factory/polysynths/1804', 'factory/polysynths/boss'],
  keys: ['factory/keys/dx-ep', 'factory/keys/ep-1', 'factory/keys/church'],
  brass: ['factory/brass/synth-brass-1', 'factory/brass/synth-brass-2', 'factory/brass/crisp-noise-brass'],
  chord: ['factory/chords/major-7', 'factory/chords/maj-min-saw'],
  wind: ['factory/winds/flute-1', 'factory/winds/flute'],
  sequence: ['factory/sequences/acid-seq-1', 'factory/sequences/bell-seq'],
};

/** Maps Surge manifest `role` to Desktop-aligned display category names. */
const ROLE_TO_DISPLAY_CATEGORY: Readonly<Record<string, string>> = {
  bass: 'Basses',
  brass: 'Brass',
  chord: 'Chords',
  fx: 'FX',
  keys: 'Keys',
  lead: 'Leads',
  mpe: 'MPE',
  pad: 'Pads',
  percussion: 'Percussion',
  pluck: 'Plucks',
  poly: 'Polysynths',
  sequence: 'Sequences',
  split: 'Splits',
  template: 'Templates',
  tutorial: 'Tutorials',
  vocoder: 'Vocoder',
  wind: 'Winds',
};

const FOLDER_TO_ROLE: Readonly<Record<string, string>> = {
  basses: 'bass',
  brass: 'brass',
  chords: 'chord',
  fx: 'fx',
  keys: 'keys',
  leads: 'lead',
  mpe: 'mpe',
  pads: 'pad',
  percussion: 'percussion',
  plucks: 'pluck',
  polysynths: 'poly',
  sequences: 'sequence',
  splits: 'split',
  winds: 'wind',
};

function displayCategoryOf(p: SurgeManifestPreset): string {
  const role = (p.role ?? '').trim().toLowerCase();
  if (role && ROLE_TO_DISPLAY_CATEGORY[role]) return ROLE_TO_DISPLAY_CATEGORY[role];
  const folder = (p.folder ?? '').trim();
  if (folder) return folder;
  return (p.category ?? 'Synths').trim() || 'Synths';
}

function toSummary(p: SurgeManifestPreset): SurgePresetSummary {
  const role = (p.role ?? FOLDER_TO_ROLE[(p.folder ?? '').toLowerCase()] ?? 'poly').toLowerCase();
  const displayCategory = displayCategoryOf(p);
  const author = p.author ? ` by ${p.author}` : '';
  const description = (p.comment?.trim() || `${displayCategory} factory patch${author}`).trim();
  return {
    id: p.id.startsWith(SURGE_PRESET_PREFIX) ? p.id : `${SURGE_PRESET_PREFIX}${p.id}`,
    manifestId: p.id.startsWith(SURGE_PRESET_PREFIX) ? p.id.slice(SURGE_PRESET_PREFIX.length) : p.id,
    name: p.name,
    role,
    folder: p.folder ?? displayCategory,
    category: p.category ?? displayCategory,
    displayCategory,
    description,
    shuffleEligible: p.shuffleEligible !== false,
  };
}

let activeManifest: SurgePresetManifest | null = null;
let byManifestId = new Map<string, SurgeManifestPreset>();
let summaryById = new Map<string, SurgePresetSummary>();
let allSummaries: SurgePresetSummary[] = [];

function applyManifest(manifest: SurgePresetManifest | null): boolean {
  if (!manifest || manifest.schemaVersion !== SURGE_MANIFEST_SCHEMA || !Array.isArray(manifest.presets)) {
    activeManifest = null;
    byManifestId = new Map();
    summaryById = new Map();
    allSummaries = [];
    return false;
  }
  activeManifest = manifest;
  byManifestId = new Map();
  summaryById = new Map();
  const list: SurgePresetSummary[] = [];
  for (const preset of manifest.presets) {
    if (!preset || typeof preset.id !== 'string' || typeof preset.name !== 'string' || typeof preset.fxpPath !== 'string') {
      continue;
    }
    const rawId = preset.id.startsWith(SURGE_PRESET_PREFIX) ? preset.id.slice(SURGE_PRESET_PREFIX.length) : preset.id;
    const normalized: SurgeManifestPreset = { ...preset, id: rawId };
    byManifestId.set(rawId, normalized);
    const summary = toSummary(normalized);
    summaryById.set(summary.id, summary);
    list.push(summary);
  }
  allSummaries = list;
  return list.length > 0;
}

function readCachedManifest(): SurgePresetManifest | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(MANIFEST_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SurgePresetManifest;
    return parsed?.schemaVersion === SURGE_MANIFEST_SCHEMA && Array.isArray(parsed.presets) ? parsed : null;
  } catch {
    return null;
  }
}

function writeCachedManifest(manifest: SurgePresetManifest): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(MANIFEST_STORAGE_KEY, JSON.stringify(manifest));
  } catch {
    // Storage full or disabled: manifest is fetched on next session.
  }
}

/** True when Surge XT factory presets have been loaded and are available. */
export function isSurgeAvailable(): boolean {
  return activeManifest !== null && allSummaries.length > 0;
}

/** Test helper to install or clear a manifest synchronously. */
export function useSurgeManifestForTests(manifest: SurgePresetManifest | null): boolean {
  return applyManifest(manifest);
}

/**
 * Fetches Surge XT `preset-manifest.json` metadata only (no `.fxp` audio patches
 * are downloaded until a preset is played or previewed). Returns `false` silently
 * when Surge assets are not served so Web Synth remains available as fallback.
 */
export async function initSurgeCatalog(fetcher?: typeof fetch): Promise<boolean> {
  if (isSurgeAvailable()) return true;
  const doFetch = fetcher ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  let loaded: SurgePresetManifest | null = null;
  if (doFetch) {
    try {
      const resp = await doFetch(SURGE_MANIFEST_URL, {
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(5000)
          : undefined,
      });
      if (resp.ok) {
        const json = (await resp.json()) as SurgePresetManifest;
        if (json?.schemaVersion === SURGE_MANIFEST_SCHEMA && Array.isArray(json.presets)) {
          loaded = json;
          writeCachedManifest(json);
        }
      }
    } catch {
      // Offline or not served; try cached manifest below.
    }
  }
  const candidate = loaded ?? readCachedManifest();
  const ok = applyManifest(candidate);
  if (ok && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('sas:surge-catalog-ready'));
  }
  return ok;
}

/**
 * Maps a track's role (preferred) or owning panel id to ordered Surge XT manifest
 * roles, aligned with Desktop's `INSTRUMENT_TO_ROLE` in `note-range-analyzer.ts`.
 */
export function surgeRolesForPanel(pluginId?: string | null, role?: string | null): string[] {
  const r = (role ?? '').trim().toLowerCase();
  if (r) {
    if (r === 'bass' || r === 'basses' || r === '808' || r === '808s' || r === 'sub') return ['bass'];
    if (
      r === 'pad' || r === 'pads' || r === 'string' || r === 'strings'
      || r === 'atmosphere' || r === 'atmospheres' || r === 'drone' || r === 'drones'
      || r === 'soundscape' || r === 'soundscapes'
    ) {
      return ['pad', 'poly'];
    }
    if (
      r === 'pluck' || r === 'plucks' || r === 'plucked'
      || r === 'bell' || r === 'bells' || r === 'mallet' || r === 'mallets'
      || r === 'guitar' || r === 'guitars'
    ) {
      return ['pluck'];
    }
    if (
      r === 'keys' || r === 'key' || r === 'piano' || r === 'pianos'
      || r === 'organ' || r === 'organs' || r === 'chord' || r === 'chords'
    ) {
      return ['keys', 'chord'];
    }
    if (r === 'brass') return ['brass'];
    if (r === 'wind' || r === 'winds') return ['wind'];
    if (r === 'arp' || r === 'arps' || r === 'sequence' || r === 'sequences' || r === 'rhythm' || r === 'rhythms') {
      // Prefer plucks/polys/leads for arpeggiated notes so the patch doesn't double-arp.
      return ['pluck', 'poly', 'lead', 'sequence'];
    }
    if (r === 'fx') return ['fx'];
    if (r === 'lead' || r === 'leads' || r === 'synth' || r === 'synths' || r === 'melody') {
      return ['lead', 'poly'];
    }
    if (r === 'poly' || r === 'polysynth' || r === 'polysynths' || r === 'ensemble') {
      return ['poly', 'pad', 'brass', 'keys'];
    }
  }
  const p = (pluginId ?? '').toLowerCase();
  if (p.includes('bass')) return ['bass'];
  if (p.includes('pad')) return ['pad'];
  if (p.includes('arp')) return ['pluck', 'poly', 'lead'];
  if (p.includes('ensemble')) return ['poly', 'pad', 'brass', 'keys'];
  return ['lead', 'poly'];
}

/** Ordered display category labels for a panel/role (matching categories placed first). */
export function surgePreferredCategories(pluginId?: string | null, role?: string | null): string[] {
  const roles = surgeRolesForPanel(pluginId, role);
  return roles.map((r) => ROLE_TO_DISPLAY_CATEGORY[r]).filter((c): c is string => Boolean(c));
}

export function isSurgePresetId(id?: string | null): boolean {
  return typeof id === 'string' && id.startsWith(SURGE_PRESET_PREFIX);
}

/** Looks up a Surge XT preset by `surge:<manifestId>` or raw `<manifestId>`. */
export function getSurgePresetById(id?: string | null): SurgePresetSummary | null {
  if (!id || !isSurgeAvailable()) return null;
  const full = id.startsWith(SURGE_PRESET_PREFIX) ? id : `${SURGE_PRESET_PREFIX}${id}`;
  return summaryById.get(full) ?? null;
}

/** Unique sorted display categories across all shuffle-eligible Surge XT presets. */
export function getSurgeCategories(): string[] {
  if (!isSurgeAvailable()) return [];
  const set = new Set<string>();
  for (const p of allSummaries) {
    if (p.shuffleEligible) set.add(p.displayCategory);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

function matchingRolesForCategory(category: string): Set<string> | null {
  const key = category.trim().toLowerCase();
  if (!key) return null;
  if (key === 'synths' || key === 'synth') return new Set(['lead', 'poly']);
  if (key === 'basses' || key === 'bass') return new Set(['bass']);
  if (key === 'pads' || key === 'pad') return new Set(['pad']);
  if (key === 'leads' || key === 'lead') return new Set(['lead']);
  if (key === 'plucks' || key === 'pluck') return new Set(['pluck']);
  if (key === 'polysynths' || key === 'poly' || key === 'polysynth') return new Set(['poly']);
  if (key === 'keys' || key === 'key' || key === 'pianos' || key === 'piano') return new Set(['keys', 'chord']);
  if (key === 'chords' || key === 'chord') return new Set(['chord', 'keys']);
  if (key === 'brass') return new Set(['brass']);
  if (key === 'winds' || key === 'wind') return new Set(['wind']);
  if (key === 'sequences' || key === 'sequence' || key === 'arp' || key === 'arps') return new Set(['sequence', 'pluck']);
  if (key === 'fx') return new Set(['fx']);
  if (key === 'percussion' || key === 'drums') return new Set(['percussion']);
  if (key === 'mpe') return new Set(['mpe']);
  if (key === 'splits' || key === 'split') return new Set(['split']);
  return null;
}

/** Lists Surge XT presets, optionally filtered by display category, folder, or role. */
export function getSurgePresets(
  category?: string | null,
  options?: { includeIneligible?: boolean },
): SurgePresetSummary[] {
  if (!isSurgeAvailable()) return [];
  const includeIneligible = options?.includeIneligible === true;
  const base = includeIneligible ? allSummaries : allSummaries.filter((p) => p.shuffleEligible);
  if (!category || !category.trim()) return base.slice();
  const normalized = category.trim().toLowerCase();
  const direct = base.filter(
    (p) =>
      p.displayCategory.toLowerCase() === normalized
      || p.role.toLowerCase() === normalized
      || p.folder.toLowerCase() === normalized
      || p.category.toLowerCase() === normalized,
  );
  if (direct.length > 0) return direct;
  const roles = matchingRolesForCategory(normalized);
  if (roles) return base.filter((p) => roles.has(p.role));
  return [];
}

/** Deterministic musical default Surge XT preset for a panel and optional role. */
export function resolveDefaultSurgePreset(pluginId?: string | null, role?: string | null): SurgePresetSummary | null {
  if (!isSurgeAvailable()) return null;
  const roles = surgeRolesForPanel(pluginId, role);
  const eligible = allSummaries.filter((p) => p.shuffleEligible);
  for (const r of roles) {
    const preferred = PREFERRED_DEFAULT_IDS[r] ?? [];
    for (const rawId of preferred) {
      const hit = summaryById.get(`${SURGE_PRESET_PREFIX}${rawId}`);
      if (hit && hit.shuffleEligible) return hit;
    }
    const zeroAsset = eligible.find((p) => {
      const raw = byManifestId.get(p.manifestId);
      return p.role === r && (!raw?.requiredAssets || raw.requiredAssets.length === 0);
    });
    if (zeroAsset) return zeroAsset;
    const anyInRole = eligible.find((p) => p.role === r);
    if (anyInRole) return anyInRole;
  }
  return eligible[0] ?? allSummaries[0] ?? null;
}

/**
 * Picks a random shuffle-eligible Surge XT preset for the track's role/category,
 * excluding `currentId` and any names in `excludeNames`. Throws the exact exhaustion
 * message panels recognize (`isExhaustedError`).
 */
export function shuffleSurgePreset(opts: {
  pluginId?: string | null;
  role?: string | null;
  currentId?: string | null;
  excludeNames?: readonly string[];
  category?: string | null;
  random?: () => number;
}): SurgePresetSummary {
  if (!isSurgeAvailable()) {
    throw new Error('No presets available: Surge XT catalog is not loaded.');
  }
  const rng = opts.random ?? Math.random;
  let pool: SurgePresetSummary[] = [];
  if (opts.category && opts.category.trim()) {
    pool = getSurgePresets(opts.category);
  } else {
    const roles = new Set(surgeRolesForPanel(opts.pluginId, opts.role));
    pool = allSummaries.filter((p) => p.shuffleEligible && roles.has(p.role));
  }
  if (pool.length === 0) {
    pool = allSummaries.filter((p) => p.shuffleEligible);
  }
  const currentFull = opts.currentId
    ? (opts.currentId.startsWith(SURGE_PRESET_PREFIX) ? opts.currentId : `${SURGE_PRESET_PREFIX}${opts.currentId}`)
    : null;
  const others = pool.filter((p) => p.id !== currentFull);
  if (others.length === 0) {
    throw new Error('There is no other sound of this kind to change to.');
  }
  const excluded = new Set((opts.excludeNames ?? []).filter((n): n is string => typeof n === 'string'));
  const choices = others.filter((p) => !excluded.has(p.name));
  if (choices.length === 0) {
    throw new Error('No presets available: every sound of this kind was tried.');
  }
  const idx = Math.min(choices.length - 1, Math.max(0, Math.floor(rng() * choices.length)));
  return choices[idx];
}

// ---------------------------------------------------------------------------
// SHA-256 verified lazy preset + asset download with IndexedDB caching
// ---------------------------------------------------------------------------

export function isSafeSurgeAssetPath(rel: string): boolean {
  return (
    typeof rel === 'string'
    && rel.length > 0
    && !rel.startsWith('/')
    && !rel.includes('\\')
    && !rel.includes('\0')
    && rel.split('/').every((seg) => seg.length > 0 && seg !== '..')
  );
}

export async function sha256Hex(
  bytes: ArrayBuffer | Uint8Array,
  subtle: SubtleCrypto | undefined = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : undefined,
): Promise<string | null> {
  if (!subtle || typeof subtle.digest !== 'function') return null;
  const raw = bytes instanceof Uint8Array
    ? bytes.slice().buffer
    : bytes;
  const digest = new Uint8Array(await subtle.digest('SHA-256', raw));
  let hex = '';
  for (const b of digest) hex += b.toString(16).padStart(2, '0');
  return hex;
}

const memoryBlobCache = new Map<string, ArrayBuffer>();
let idbPromise: Promise<IDBDatabase | null> | null = null;

function openBlobDb(): Promise<IDBDatabase | null> {
  if (idbPromise) return idbPromise;
  if (typeof indexedDB === 'undefined') {
    idbPromise = Promise.resolve(null);
    return idbPromise;
  }
  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) {
          req.result.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return idbPromise;
}

async function idbGet(sha: string): Promise<ArrayBuffer | null> {
  const db = await openBlobDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(sha);
      tx.oncomplete = () => resolve(req.result instanceof ArrayBuffer ? req.result : null);
      tx.onerror = tx.onabort = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut(sha: string, bytes: ArrayBuffer): Promise<void> {
  const db = await openBlobDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(bytes.slice(0), sha);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function fetchVerifiedSurgeBlob(
  relPath: string,
  expectedSha256?: string,
  opts?: { fetch?: typeof fetch; subtle?: SubtleCrypto; skipIdb?: boolean },
): Promise<ArrayBuffer> {
  if (!isSafeSurgeAssetPath(relPath)) {
    throw new Error(`Unsafe Surge asset path: ${relPath}`);
  }
  const sha = expectedSha256?.trim().toLowerCase();
  if (sha) {
    const mem = memoryBlobCache.get(sha);
    if (mem) return mem.slice(0);
    if (!opts?.skipIdb) {
      const cached = await idbGet(sha);
      if (cached) {
        memoryBlobCache.set(sha, cached.slice(0));
        return cached;
      }
    }
  }
  const doFetch = opts?.fetch ?? fetch.bind(globalThis);
  const url = `${SURGE_BASE}patches/${relPath.split('/').map(encodeURIComponent).join('/')}`;
  const resp = await doFetch(url);
  if (!resp.ok) {
    throw new Error(`Surge asset download failed (${resp.status}): ${relPath}`);
  }
  const bytes = await resp.arrayBuffer();
  if (sha) {
    const actual = await sha256Hex(bytes, opts?.subtle);
    if (actual !== null && actual !== sha) {
      throw new Error(`Surge asset integrity check failed for ${relPath}`);
    }
    memoryBlobCache.set(sha, bytes.slice(0));
    if (!opts?.skipIdb) {
      void idbPut(sha, bytes);
    }
  }
  return bytes;
}

/** Downloads and verifies a Surge XT preset `.fxp` and any required wavetable assets. */
export async function fetchSurgePresetData(
  presetId: string,
  opts?: { fetch?: typeof fetch; subtle?: SubtleCrypto; skipIdb?: boolean },
): Promise<SurgePresetPayload> {
  if (!isSurgeAvailable() || !activeManifest) {
    throw new Error('Surge XT preset catalog is not available.');
  }
  const rawId = presetId.startsWith(SURGE_PRESET_PREFIX)
    ? presetId.slice(SURGE_PRESET_PREFIX.length)
    : presetId;
  const entry = byManifestId.get(rawId);
  if (!entry) {
    throw new Error(`Unknown Surge XT preset: ${presetId}`);
  }
  const assetMeta = activeManifest.assets ?? {};
  const required = Array.isArray(entry.requiredAssets) ? entry.requiredAssets : [];
  const [presetBytes, ...assetBytes] = await Promise.all([
    fetchVerifiedSurgeBlob(entry.fxpPath, entry.sha256, opts),
    ...required.map((assetPath) => fetchVerifiedSurgeBlob(assetPath, assetMeta[assetPath]?.sha256, opts)),
  ]);
  const assets = required.map((path, i) => ({ path, bytes: assetBytes[i] }));
  return { entry, presetBytes, assets };
}
