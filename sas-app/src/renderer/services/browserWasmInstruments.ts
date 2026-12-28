/**
 * Multi-Synth WebAssembly Instrument Catalog, Role-Aware Preset Resolution,
 * Favorites, and User Preset CRUD for Browser Mode.
 *
 * Works alongside Surge XT (`browserSurgePresets.ts` — kept completely untouched)
 * and the built-in `Web Poly Synth` (`webSynthPresets.ts`). Every additional
 * headless WebAssembly synthesizer implementing `WEB_INSTRUMENT_ABI_V1`
 * registers its Schema-v1 `preset-manifest.json` here.
 */
import {
  getWebSynthPresetById,
  getWebSynthPresetCategories,
  getWebSynthPresets,
  resolveDefaultWebSynthPreset,
} from '../../shared/audio/webSynthPresets';
import { newBrowserEntityId } from '../../shared/utils/browser-ids';
import { presetCategoryOf } from '../../shared/utils/preset-category';
import {
  getSurgeCategories,
  getSurgePresetById,
  getSurgePresets,
  isSurgeAvailable,
  isSurgePresetId,
  resolveDefaultSurgePreset,
  shuffleSurgePreset,
  SURGE_INSTRUMENT_ID,
  surgePreferredCategories,
} from './browserSurgePresets';
import { PAGE_HOME } from './browserWorklets';

export const SIMULACRUM_INSTRUMENT_ID = 'simulacrum-wasm';
export const WEB_SYNTH_INSTRUMENT_ID = 'web-synth';
export const WASM_INSTRUMENTS_READY_EVENT = 'sas:wasm-instruments-ready';
export const SYNTH_PRESET_CRUD_EVENT = 'sas:synth-preset-crud-changed';

const USER_PRESET_PREFIX = 'user-preset:';
const USER_PRESETS_STORAGE_KEY = 'sas-web-user-synth-presets-v1';
const FAVORITE_PRESETS_STORAGE_KEY = 'sas-web-favorite-synth-presets-v1';
const HIDDEN_PRESETS_STORAGE_KEY = 'sas-web-hidden-synth-presets-v1';
const SYNTH_STATE_FORMAT = 'sas-web-synth';
const IDB_NAME = 'sas-wasm-instrument-presets-v1';
const IDB_STORE = 'blobs';

export interface WasmInstrumentSpec {
  id: string;
  name: string;
  shortLabel: string;
  manufacturer: string;
  license: string;
  sourceUrl: string;
  nonAffiliationNotice?: string;
  presetPrefix: string;
  folderName: string;
  binaryBaseName: string;
}

export const WASM_INSTRUMENT_SPECS: readonly WasmInstrumentSpec[] = [
  {
    id: SIMULACRUM_INSTRUMENT_ID,
    name: 'Simulacrum',
    shortLabel: 'Simulacrum',
    manufacturer: 'Signals & Sorcery',
    license: 'MIT',
    sourceUrl: 'https://signalsandsorcery.com/open-source-notices/',
    presetPrefix: 'simulacrum:',
    folderName: 'simulacrum',
    binaryBaseName: 'simulacrum_headless',
  },
  {
    id: 'plaits-wasm',
    name: 'Plaits 16-Model Synth',
    shortLabel: 'Plaits',
    manufacturer: 'Émilie Gillet (MIT Wasm Port)',
    license: 'MIT',
    sourceUrl: 'https://github.com/signalsandsorcery/eurorack-wasm-headless',
    nonAffiliationNotice: 'Independent headless WebAssembly port — not affiliated with or endorsed by Mutable Instruments.',
    presetPrefix: 'plaits:',
    folderName: 'plaits',
    binaryBaseName: 'plaits_headless',
  },
  {
    id: 'msfa-dx7-wasm',
    name: 'MSFA DX7 6-Op FM',
    shortLabel: 'MSFA DX7',
    manufacturer: 'Google / Raph Levien (Apache-2.0 Wasm Port)',
    license: 'Apache-2.0',
    sourceUrl: 'https://github.com/signalsandsorcery/msfa-wasm-headless',
    nonAffiliationNotice: 'Independent FM synthesis engine — not affiliated with or endorsed by Google LLC or Yamaha Corporation.',
    presetPrefix: 'msfa:',
    folderName: 'msfa',
    binaryBaseName: 'msfa_headless',
  },
  {
    id: 'open303-wasm',
    name: 'Open303 Acid Bass',
    shortLabel: 'Open303',
    manufacturer: 'Robin Schmidt (MIT Wasm Port)',
    license: 'MIT',
    sourceUrl: 'https://github.com/signalsandsorcery/open303-wasm-headless',
    presetPrefix: 'open303:',
    folderName: 'open303',
    binaryBaseName: 'open303_headless',
  },
  {
    id: 'obxf-wasm',
    name: 'OB-Xf Analog Polysynth',
    shortLabel: 'OB-Xf',
    manufacturer: 'Surge Synth Team Contributors (Unofficial GPL-3.0 Wasm Port)',
    license: 'GPL-3.0-or-later',
    sourceUrl: 'https://github.com/signalsandsorcery/obxf-wasm-headless',
    nonAffiliationNotice: 'Independent headless WebAssembly port — not affiliated with or endorsed by the Surge Synth Team or Oberheim.',
    presetPrefix: 'obxf:',
    folderName: 'obxf',
    binaryBaseName: 'obxf_headless',
  },
  {
    id: 'sfizz-wasm',
    name: 'sfizz SFZ Sampler',
    shortLabel: 'sfizz',
    manufacturer: 'SFZTools (BSD-2-Clause Wasm Port)',
    license: 'BSD-2-Clause',
    sourceUrl: 'https://github.com/signalsandsorcery/sfizz-wasm-headless',
    presetPrefix: 'sfizz:',
    folderName: 'sfizz',
    binaryBaseName: 'sfizz_headless',
  },
];

const SPEC_BY_ID = new Map(WASM_INSTRUMENT_SPECS.map((s) => [s.id, s]));

export interface WasmManifestEntry {
  id: string;
  name: string;
  category: string;
  folder?: string;
  role: string;
  registers?: Array<'Low' | 'Hi'>;
  desktopCategories?: string[];
  fxpPath?: string;
  sfzPath?: string;
  presetPath?: string;
  patchPath?: string;
  sha256?: string;
  sizeBytes?: number;
  requiredAssets?: string[];
  acousticFingerprint?: string;
  styleVector?: string;
  shuffleEligible?: boolean;
  description?: string;
}

export interface WasmPresetManifest {
  schemaVersion: number;
  assets?: Record<string, { sha256?: string; sizeBytes?: number }>;
  presets: WasmManifestEntry[];
}

export interface UnifiedSynthPreset {
  id: string;
  manifestId: string;
  instrumentId: string;
  name: string;
  category: string;
  role: string;
  desktopCategories?: string[];
  description: string;
  shuffleEligible: boolean;
  isUserPreset: boolean;
  isFavorite: boolean;
  sourcePresetId: string;
}

export interface UserSynthPresetRecord {
  id: string;
  instrumentId: string;
  name: string;
  category: string;
  role: string;
  sourcePresetId: string;
  createdAt: string;
  updatedAt: string;
}

export interface BrowserSynthEngineDescriptor {
  id: string;
  pluginId: string;
  name: string;
  shortLabel: string;
  manufacturer: string;
  license: string;
  sourceUrl: string;
  nonAffiliationNotice?: string;
  format: 'wasm' | 'web-audio';
  isDefault: boolean;
  presetCount: number;
}

export interface WasmPresetPayload {
  instrumentId: string;
  spec: WasmInstrumentSpec;
  entry: WasmManifestEntry;
  presetBytes: ArrayBuffer;
  assets: Array<{ path: string; bytes: ArrayBuffer }>;
}

export interface ParsedSimilarityFeatures {
  voiceModeBits: number;
  erbDb: Float32Array;
  envNorm: Float32Array;
  styleNorm: Float32Array;
  normalizedStem: string;
}

interface LoadedCatalog {
  spec: WasmInstrumentSpec;
  manifest: WasmPresetManifest;
  byFullId: Map<string, UnifiedSynthPreset>;
  rawByManifestId: Map<string, WasmManifestEntry>;
  similarityByFullId: Map<string, ParsedSimilarityFeatures>;
  categories: string[];
}

const loadedCatalogs = new Map<string, LoadedCatalog>();

function notifyCatalogChange(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(WASM_INSTRUMENTS_READY_EVENT));
  }
}

function notifyCrudChange(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(SYNTH_PRESET_CRUD_EVENT));
  }
}

export function getWasmInstrumentSpec(instrumentId?: string | null): WasmInstrumentSpec | null {
  if (!instrumentId) return null;
  return SPEC_BY_ID.get(instrumentId) ?? null;
}

export function isWasmInstrumentLoaded(instrumentId?: string | null): boolean {
  if (!instrumentId) return false;
  return loadedCatalogs.has(instrumentId);
}

export function isSimulacrumAvailable(): boolean {
  return loadedCatalogs.has(SIMULACRUM_INSTRUMENT_ID);
}

/** Resolves the default browser synthesizer: Simulacrum when loaded, else Surge XT, else Web Poly Synth. */
export function resolveDefaultBrowserSynthInstrumentId(): string {
  if (isSimulacrumAvailable()) return SIMULACRUM_INSTRUMENT_ID;
  if (isSurgeAvailable()) return SURGE_INSTRUMENT_ID;
  return WEB_SYNTH_INSTRUMENT_ID;
}

export function getLoadedWasmInstrumentSpecs(): WasmInstrumentSpec[] {
  return WASM_INSTRUMENT_SPECS.filter((s) => loadedCatalogs.has(s.id));
}

export function normalizeInstrumentAlias(rawId?: string | null): string | null {
  if (typeof rawId !== 'string') return null;
  const trimmed = rawId.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'simulacrum' || lower === 'simulacrum-wasm' || lower === 'simulacrum synth') {
    return SIMULACRUM_INSTRUMENT_ID;
  }
  if (trimmed === SURGE_INSTRUMENT_ID || lower === 'surge-xt' || lower === 'surge-xt-wasm') {
    return SURGE_INSTRUMENT_ID;
  }
  if (trimmed === WEB_SYNTH_INSTRUMENT_ID || lower === 'web poly synth') {
    return WEB_SYNTH_INSTRUMENT_ID;
  }
  const direct = SPEC_BY_ID.get(trimmed);
  if (direct) return direct.id;
  for (const spec of WASM_INSTRUMENT_SPECS) {
    if (spec.id.toLowerCase() === lower || spec.name.toLowerCase() === lower || spec.shortLabel.toLowerCase() === lower) {
      return spec.id;
    }
  }
  return null;
}

const ERB_BAND_WEIGHTS = [1.2, 1.3, 1.3, 1.2, 1.1, 1.1, 1.25, 1.3, 1.3, 1.25, 1.15, 1.0, 0.85, 0.75, 0.65, 0.55] as const;
const ERB_WEIGHT_SUM = ERB_BAND_WEIGHTS.reduce((a, b) => a + b, 0);
const STYLE_WEIGHTS = [2.2, 1.4, 1.2, 1.0, 1.3, 1.6, 1.6, 2.4, 0.9, 0.8, 1.3, 1.0] as const;
const STYLE_WEIGHT_SUM = STYLE_WEIGHTS.reduce((a, b) => a + b, 0);

export function normalizePresetStem(name: string): string {
  return name
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\b(low|hi|high|ii|iii|2|3)\b/g, '')
    .replace(/[^a-z0-9]+/g, '');
}

export function parseSimulacrumSimilarityFeatures(
  name: string,
  acousticFingerprint?: string,
  styleVector?: string,
): ParsedSimilarityFeatures | null {
  if (typeof acousticFingerprint !== 'string' || !acousticFingerprint.startsWith('afp1:')) return null;
  const parts = acousticFingerprint.split(':');
  if (parts.length !== 4 || parts[2].length !== 32 || parts[3].length !== 8) return null;

  const erbDb = new Float32Array(16);
  for (let i = 0; i < 16; i++) {
    const byte = Number.parseInt(parts[2].slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(byte)) return null;
    erbDb[i] = byte * 0.25;
  }

  const envBytes = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const byte = Number.parseInt(parts[3].slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(byte)) return null;
    envBytes[i] = byte;
  }
  const voiceModeBits = envBytes[0] & 0xc0;
  const envNorm = new Float32Array([
    ((envBytes[0] & 0x3f) * 4.0) / 252.0,
    envBytes[1] / 255.0,
    envBytes[2] / 255.0,
    envBytes[3] / 255.0,
  ]);

  const styleNorm = new Float32Array(12);
  if (typeof styleVector === 'string' && styleVector.startsWith('s12:') && styleVector.length === 28) {
    const hex = styleVector.slice(4);
    for (let i = 0; i < 12; i++) {
      const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      styleNorm[i] = Number.isFinite(byte) ? byte / 255.0 : 0.5;
    }
  } else {
    // Fallback spectral-tilt features derived directly from ERB bands if styleVector is absent
    const lowE = (erbDb[0] + erbDb[1] + erbDb[2] + erbDb[3] + erbDb[4]) / 5.0;
    const biteE = (erbDb[6] + erbDb[7] + erbDb[8] + erbDb[9] + erbDb[10] + erbDb[11]) / 6.0;
    const airE = (erbDb[12] + erbDb[13] + erbDb[14] + erbDb[15]) / 4.0;
    styleNorm[0] = Math.max(0, Math.min(1, (biteE - lowE + 32.0) / 64.0));
    styleNorm[1] = Math.max(0, Math.min(1, (airE - lowE + 32.0) / 64.0));
    for (let i = 2; i < 12; i++) styleNorm[i] = 0.35;
  }

  return {
    voiceModeBits,
    erbDb,
    envNorm,
    styleNorm,
    normalizedStem: normalizePresetStem(name),
  };
}

export function computeSimulacrumAcousticDistance(
  a: ParsedSimilarityFeatures,
  b: ParsedSimilarityFeatures,
): { total: number; erbRmsd: number } {
  const modePen = a.voiceModeBits === b.voiceModeBits ? 0.0 : 30.0;
  let erbAcc = 0.0;
  for (let i = 0; i < 16; i++) {
    const d = a.erbDb[i] - b.erbDb[i];
    erbAcc += ERB_BAND_WEIGHTS[i] * d * d;
  }
  const erbRmsd = Math.sqrt(erbAcc / ERB_WEIGHT_SUM);

  let envAcc = 0.0;
  for (let i = 0; i < 4; i++) {
    const d = a.envNorm[i] - b.envNorm[i];
    envAcc += d * d;
  }
  const envRmsd = Math.sqrt(envAcc / 4.0) * 6.5;

  let stAcc = 0.0;
  for (let i = 0; i < 12; i++) {
    const d = a.styleNorm[i] - b.styleNorm[i];
    stAcc += STYLE_WEIGHTS[i] * d * d;
  }
  const styleRmsd = Math.sqrt(stAcc / STYLE_WEIGHT_SUM) * 7.5;

  return {
    total: modePen + erbRmsd + envRmsd + styleRmsd,
    erbRmsd,
  };
}

function buildCatalog(spec: WasmInstrumentSpec, manifest: WasmPresetManifest): LoadedCatalog {
  const byFullId = new Map<string, UnifiedSynthPreset>();
  const rawByManifestId = new Map<string, WasmManifestEntry>();
  const similarityByFullId = new Map<string, ParsedSimilarityFeatures>();
  const categorySet = new Set<string>();
  for (const entry of manifest.presets ?? []) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.name !== 'string') continue;
    const category = (entry.category || entry.folder || 'General').trim() || 'General';
    const role = (entry.role || 'lead').trim().toLowerCase() || 'lead';
    const fullId = entry.id.startsWith(spec.presetPrefix) ? entry.id : `${spec.presetPrefix}${entry.id}`;
    const rawId = fullId.slice(spec.presetPrefix.length);
    const desktopCategories = Array.isArray(entry.desktopCategories)
      ? entry.desktopCategories.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : undefined;
    rawByManifestId.set(rawId, entry);
    const parsedSim = parseSimulacrumSimilarityFeatures(entry.name, entry.acousticFingerprint, entry.styleVector);
    if (parsedSim) {
      similarityByFullId.set(fullId, parsedSim);
    }
    categorySet.add(category);
    const defaultDesc =
      spec.id === SIMULACRUM_INSTRUMENT_ID
        ? (desktopCategories?.length ? desktopCategories.join(', ') : category)
        : `${spec.shortLabel} ${category} (${role})`;
    byFullId.set(fullId, {
      id: fullId,
      manifestId: rawId,
      instrumentId: spec.id,
      name: entry.name,
      category,
      role,
      desktopCategories,
      description: entry.description ?? defaultDesc,
      shuffleEligible: entry.shuffleEligible !== false,
      isUserPreset: false,
      isFavorite: false,
      sourcePresetId: fullId,
    });
  }
  return {
    spec,
    manifest,
    byFullId,
    rawByManifestId,
    similarityByFullId,
    categories: [...categorySet].sort((a, b) => a.localeCompare(b)),
  };
}

/** Test & runtime hook to register a Schema-v1 manifest for a Wasm instrument. */
export function useWasmInstrumentManifestForTests(
  instrumentId: string,
  manifest: WasmPresetManifest | null,
): void {
  const spec = SPEC_BY_ID.get(instrumentId);
  if (!spec) throw new Error(`Unknown Wasm instrument id: ${instrumentId}`);
  if (!manifest) {
    loadedCatalogs.delete(instrumentId);
  } else {
    loadedCatalogs.set(instrumentId, buildCatalog(spec, manifest));
  }
  notifyCatalogChange();
}

export function clearWasmInstrumentManifestsForTests(): void {
  loadedCatalogs.clear();
  notifyCatalogChange();
}

/** Probes `${PAGE_HOME}instruments/<folder>/patches/preset-manifest.json` for deployed Wasm synths. */
export async function initWasmInstrumentCatalogs(fetcher?: typeof fetch): Promise<string[]> {
  const doFetch = fetcher ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  if (!doFetch) return [];
  const loaded: string[] = [];
  await Promise.all(
    WASM_INSTRUMENT_SPECS.map(async (spec) => {
      const url = `${PAGE_HOME}instruments/${spec.folderName}/patches/preset-manifest.json`;
      try {
        const resp = await doFetch(url);
        if (!resp.ok) return;
        const json = (await resp.json()) as WasmPresetManifest;
        if (json && json.schemaVersion === 1 && Array.isArray(json.presets) && json.presets.length > 0) {
          loadedCatalogs.set(spec.id, buildCatalog(spec, json));
          loaded.push(spec.id);
        }
      } catch {
        // Optional instrument bundle not deployed in this environment; silently skip.
      }
    }),
  );
  if (loaded.length > 0) notifyCatalogChange();
  return loaded;
}

// ---------------------------------------------------------------------------
// Favorites & User Preset CRUD (works across Surge XT, Web Synth, & Wasm Synths)
// ---------------------------------------------------------------------------

function readFavoriteSet(): Set<string> {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(FAVORITE_PRESETS_STORAGE_KEY) : null;
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function writeFavoriteSet(favs: Set<string>): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(FAVORITE_PRESETS_STORAGE_KEY, JSON.stringify([...favs]));
    }
  } catch {
    // Ignore storage quota issues for favorites
  }
}

export function isFavoriteSynthPreset(presetId?: string | null): boolean {
  if (!presetId) return false;
  return readFavoriteSet().has(presetId);
}

export function toggleFavoriteSynthPreset(presetId: string): boolean {
  if (!presetId || typeof presetId !== 'string') {
    throw new Error('presetId is required');
  }
  const favs = readFavoriteSet();
  let nextState: boolean;
  if (favs.has(presetId)) {
    favs.delete(presetId);
    nextState = false;
  } else {
    favs.add(presetId);
    nextState = true;
  }
  writeFavoriteSet(favs);
  notifyCrudChange();
  return nextState;
}

export function listFavoriteSynthPresetIds(): string[] {
  return [...readFavoriteSet()];
}

export function setFavoriteSynthPreset(presetId: string, favorite: boolean): boolean {
  if (!presetId || typeof presetId !== 'string') {
    throw new Error('presetId is required');
  }
  const favs = readFavoriteSet();
  if (favorite) favs.add(presetId);
  else favs.delete(presetId);
  writeFavoriteSet(favs);
  notifyCrudChange();
  return favorite;
}

function readHiddenSet(): Set<string> {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(HIDDEN_PRESETS_STORAGE_KEY) : null;
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function writeHiddenSet(hidden: Set<string>): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(HIDDEN_PRESETS_STORAGE_KEY, JSON.stringify([...hidden]));
    }
  } catch {
    // Ignore quota failures
  }
}

export function isHiddenSynthPreset(presetId?: string | null): boolean {
  if (!presetId) return false;
  return readHiddenSet().has(presetId);
}

export function toggleHiddenSynthPreset(presetId: string): boolean {
  if (!presetId || typeof presetId !== 'string') {
    throw new Error('presetId is required');
  }
  const hidden = readHiddenSet();
  let nextState: boolean;
  if (hidden.has(presetId)) {
    hidden.delete(presetId);
    nextState = false;
  } else {
    hidden.add(presetId);
    nextState = true;
  }
  writeHiddenSet(hidden);
  notifyCrudChange();
  return nextState;
}

export function listHiddenSynthPresetIds(): string[] {
  return [...readHiddenSet()];
}

export function clearHiddenSynthPresets(): void {
  writeHiddenSet(new Set());
  notifyCrudChange();
}

export interface BrowserFavoritePresetSummary {
  presetId: string;
  label: string;
  category: string;
  role: string;
  descriptor: { state: string; stateType: 'raw' };
}

function extractPresetIdFromSoundDescriptor(descriptor: unknown): string | null {
  if (!descriptor || typeof descriptor !== 'object') return null;
  const state = (descriptor as { state?: unknown }).state;
  if (typeof state !== 'string' || !state) return null;
  try {
    const decodeBase64 =
      typeof atob === 'function'
        ? atob
        : (s: string) => Buffer.from(s, 'base64').toString('utf8');
    const parsed = JSON.parse(decodeBase64(state)) as {
      format?: unknown;
      version?: unknown;
      presetId?: unknown;
    } | null;
    if (parsed?.format === SYNTH_STATE_FORMAT && parsed.version === 1 && typeof parsed.presetId === 'string') {
      return unwrapPlayablePresetId(parsed.presetId) ?? parsed.presetId;
    }
  } catch {
    // Not a web synth descriptor
  }
  return null;
}

function encodePresetIdToSoundDescriptor(presetId: string): { state: string; stateType: 'raw' } {
  const payload = JSON.stringify({ format: SYNTH_STATE_FORMAT, version: 1, presetId });
  const encodeBase64 =
    typeof btoa === 'function'
      ? btoa
      : (s: string) => Buffer.from(s, 'utf8').toString('base64');
  return { state: encodeBase64(payload), stateType: 'raw' };
}

export function listFavoriteSynthPresetSummaries(): BrowserFavoritePresetSummary[] {
  const favIds = listFavoriteSynthPresetIds();
  const out: BrowserFavoritePresetSummary[] = [];
  for (const id of favIds) {
    const hit = getAnySynthPresetById(id);
    if (!hit) continue;
    const label =
      hit.instrumentId === SIMULACRUM_INSTRUMENT_ID
        ? formatSimulacrumPresetBadge(hit.name, hit.category, hit.category)
        : hit.name;
    out.push({
      presetId: hit.id,
      label,
      category: hit.category,
      role: hit.role,
      descriptor: encodePresetIdToSoundDescriptor(hit.id),
    });
  }
  return out;
}

export function installBrowserPresetPrefsBridge(): void {
  if (typeof globalThis === 'undefined') return;
  (globalThis as unknown as { __sasPresetPrefs?: unknown }).__sasPresetPrefs = {
    extractPresetId: extractPresetIdFromSoundDescriptor,
    isFavoriteDescriptor: (descriptor: unknown): boolean => {
      const id = extractPresetIdFromSoundDescriptor(descriptor);
      return id ? isFavoriteSynthPreset(id) : false;
    },
    toggleFavoriteDescriptor: (descriptor: unknown): boolean | null => {
      const id = extractPresetIdFromSoundDescriptor(descriptor);
      return id ? toggleFavoriteSynthPreset(id) : null;
    },
    setFavoriteDescriptor: (descriptor: unknown, fav: boolean): void => {
      const id = extractPresetIdFromSoundDescriptor(descriptor);
      if (id) setFavoriteSynthPreset(id, fav);
    },
    isHiddenDescriptor: (descriptor: unknown): boolean => {
      const id = extractPresetIdFromSoundDescriptor(descriptor);
      return id ? isHiddenSynthPreset(id) : false;
    },
    toggleHiddenDescriptor: (descriptor: unknown): boolean | null => {
      const id = extractPresetIdFromSoundDescriptor(descriptor);
      return id ? toggleHiddenSynthPreset(id) : null;
    },
    hiddenCount: (): number => readHiddenSet().size,
    resetHidden: (): void => clearHiddenSynthPresets(),
    listFavorites: (): BrowserFavoritePresetSummary[] => listFavoriteSynthPresetSummaries(),
    unfavoriteById: (presetId: string): void => {
      if (presetId) setFavoriteSynthPreset(presetId, false);
    },
    subscribe: (listener: () => void): (() => void) => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
        return () => {};
      }
      window.addEventListener(SYNTH_PRESET_CRUD_EVENT, listener);
      window.addEventListener(WASM_INSTRUMENTS_READY_EVENT, listener);
      return () => {
        window.removeEventListener(SYNTH_PRESET_CRUD_EVENT, listener);
        window.removeEventListener(WASM_INSTRUMENTS_READY_EVENT, listener);
      };
    },
  };
}

installBrowserPresetPrefsBridge();

function readUserPresets(): UserSynthPresetRecord[] {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(USER_PRESETS_STORAGE_KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r): r is UserSynthPresetRecord =>
        Boolean(r)
        && typeof r.id === 'string'
        && r.id.startsWith(USER_PRESET_PREFIX)
        && typeof r.instrumentId === 'string'
        && typeof r.name === 'string'
        && typeof r.category === 'string'
        && typeof r.sourcePresetId === 'string',
    );
  } catch {
    return [];
  }
}

function writeUserPresets(records: readonly UserSynthPresetRecord[]): void {
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(USER_PRESETS_STORAGE_KEY, JSON.stringify(records));
  }
}

export function isUserSynthPresetId(presetId?: string | null): boolean {
  return typeof presetId === 'string' && presetId.startsWith(USER_PRESET_PREFIX);
}

export function getUserSynthPresetById(presetId?: string | null): UserSynthPresetRecord | null {
  if (!isUserSynthPresetId(presetId)) return null;
  return readUserPresets().find((p) => p.id === presetId) ?? null;
}

export function listUserSynthPresets(instrumentId?: string | null): UserSynthPresetRecord[] {
  const all = readUserPresets();
  if (!instrumentId) return all;
  const norm = normalizeInstrumentAlias(instrumentId) ?? instrumentId;
  return all.filter((p) => p.instrumentId === norm);
}

/** Resolves a user preset ID recursively to its underlying playable factory/Wasm/WebSynth preset ID. */
export function unwrapPlayablePresetId(presetId?: string | null): string | undefined {
  if (typeof presetId !== 'string' || !presetId) return undefined;
  if (!isUserSynthPresetId(presetId)) return presetId;
  const rec = getUserSynthPresetById(presetId);
  return rec ? rec.sourcePresetId : undefined;
}

export function saveUserSynthPreset(input: {
  name: string;
  sourcePresetId: string;
  category?: string;
  role?: string;
  instrumentId?: string;
}): UserSynthPresetRecord {
  const trimmedName = (input.name ?? '').trim();
  if (!trimmedName) throw new Error('Preset name cannot be empty.');
  const unwrappedSource = unwrapPlayablePresetId(input.sourcePresetId) ?? input.sourcePresetId;
  const baseInfo = getAnySynthPresetById(unwrappedSource);
  if (!baseInfo) {
    throw new Error(`Cannot save preset: unknown source preset "${input.sourcePresetId}".`);
  }
  const instrumentId = normalizeInstrumentAlias(input.instrumentId) ?? baseInfo.instrumentId;
  const category = (input.category ?? '').trim() || 'My Presets';
  const role = (input.role ?? '').trim().toLowerCase() || baseInfo.role || 'lead';
  const now = new Date().toISOString();
  const record: UserSynthPresetRecord = {
    id: `${USER_PRESET_PREFIX}${newBrowserEntityId()}`,
    instrumentId,
    name: trimmedName,
    category,
    role,
    sourcePresetId: baseInfo.sourcePresetId,
    createdAt: now,
    updatedAt: now,
  };
  const current = readUserPresets();
  writeUserPresets([...current, record]);
  notifyCrudChange();
  return record;
}

export function renameUserSynthPreset(
  presetId: string,
  updates: { name?: string; category?: string },
): UserSynthPresetRecord {
  const current = readUserPresets();
  const idx = current.findIndex((p) => p.id === presetId);
  if (idx < 0) throw new Error(`User preset not found: ${presetId}`);
  const existing = current[idx];
  const nextName = updates.name !== undefined ? updates.name.trim() : existing.name;
  if (!nextName) throw new Error('Preset name cannot be empty.');
  const nextCategory = updates.category !== undefined ? (updates.category.trim() || 'My Presets') : existing.category;
  const updated: UserSynthPresetRecord = {
    ...existing,
    name: nextName,
    category: nextCategory,
    updatedAt: new Date().toISOString(),
  };
  const copy = [...current];
  copy[idx] = updated;
  writeUserPresets(copy);
  notifyCrudChange();
  return updated;
}

export function deleteUserSynthPreset(presetId: string): boolean {
  const current = readUserPresets();
  const filtered = current.filter((p) => p.id !== presetId);
  if (filtered.length === current.length) return false;
  writeUserPresets(filtered);
  const favs = readFavoriteSet();
  if (favs.delete(presetId)) writeFavoriteSet(favs);
  notifyCrudChange();
  return true;
}

// ---------------------------------------------------------------------------
// Unified Multi-Synth Preset Discovery & Role Mapping
// ---------------------------------------------------------------------------

export function instrumentIdFromPresetId(presetId?: string | null): string | null {
  if (typeof presetId !== 'string' || !presetId) return null;
  if (isUserSynthPresetId(presetId)) {
    const rec = getUserSynthPresetById(presetId);
    return rec?.instrumentId ?? null;
  }
  if (isSurgePresetId(presetId)) return SURGE_INSTRUMENT_ID;
  for (const spec of WASM_INSTRUMENT_SPECS) {
    if (presetId.startsWith(spec.presetPrefix)) return spec.id;
  }
  if (getWebSynthPresetById(presetId)) return WEB_SYNTH_INSTRUMENT_ID;
  return null;
}

export function isWasmInstrumentPresetId(presetId?: string | null): boolean {
  const unwrapped = unwrapPlayablePresetId(presetId);
  if (!unwrapped) return false;
  return WASM_INSTRUMENT_SPECS.some((s) => unwrapped.startsWith(s.presetPrefix));
}

export function getWasmPresetById(presetId?: string | null): UnifiedSynthPreset | null {
  const unwrapped = unwrapPlayablePresetId(presetId);
  if (!unwrapped) return null;
  for (const spec of WASM_INSTRUMENT_SPECS) {
    if (unwrapped.startsWith(spec.presetPrefix)) {
      const cat = loadedCatalogs.get(spec.id);
      const hit = cat?.byFullId.get(unwrapped);
      if (!hit) return null;
      return { ...hit, isFavorite: isFavoriteSynthPreset(presetId) };
    }
  }
  return null;
}

export function getAnySynthPresetById(presetId?: string | null): UnifiedSynthPreset | null {
  if (typeof presetId !== 'string' || !presetId) return null;
  const favs = readFavoriteSet();
  if (isUserSynthPresetId(presetId)) {
    const rec = getUserSynthPresetById(presetId);
    if (!rec) return null;
    return {
      id: rec.id,
      manifestId: rec.id,
      instrumentId: rec.instrumentId,
      name: rec.name,
      category: rec.category,
      role: rec.role,
      description: `Saved user preset (${rec.category})`,
      shuffleEligible: true,
      isUserPreset: true,
      isFavorite: favs.has(rec.id),
      sourcePresetId: rec.sourcePresetId,
    };
  }
  if (isSurgePresetId(presetId)) {
    const s = getSurgePresetById(presetId);
    if (!s) return null;
    return {
      id: s.id,
      manifestId: s.manifestId,
      instrumentId: SURGE_INSTRUMENT_ID,
      name: s.name,
      category: s.displayCategory,
      role: s.role,
      description: s.description,
      shuffleEligible: s.shuffleEligible,
      isUserPreset: false,
      isFavorite: favs.has(s.id),
      sourcePresetId: s.id,
    };
  }
  const wasmHit = getWasmPresetById(presetId);
  if (wasmHit) return { ...wasmHit, isFavorite: favs.has(wasmHit.id) };
  const webHit = getWebSynthPresetById(presetId);
  if (webHit) {
    return {
      id: webHit.id,
      manifestId: webHit.id,
      instrumentId: WEB_SYNTH_INSTRUMENT_ID,
      name: webHit.name,
      category: webHit.category,
      role: webHit.category,
      description: webHit.description,
      shuffleEligible: true,
      isUserPreset: false,
      isFavorite: favs.has(webHit.id),
      sourcePresetId: webHit.id,
    };
  }
  return null;
}

function preferredRolesForPanel(pluginId?: string | null, role?: string | null): string[] {
  const r = (role ?? '').trim().toLowerCase();
  const out: string[] = [];
  const push = (...items: string[]) => {
    for (const item of items) {
      if (item && !out.includes(item)) out.push(item);
    }
  };
  if (r.includes('bass') || pluginId === '@signalsandsorcery/bass-generator') {
    push('bass', 'lead', 'pluck');
  } else if (r.includes('pad') || pluginId === '@signalsandsorcery/pad-generator') {
    push('pad', 'chord', 'keys', 'poly');
  } else if (r.includes('arp') || pluginId === '@signalsandsorcery/arp-generator') {
    push('arp', 'pluck', 'lead', 'keys');
  } else if (r.includes('chord') || r.includes('ensemble') || pluginId === '@signalsandsorcery/ensemble-generator') {
    push('chord', 'pad', 'brass', 'keys', 'poly');
  } else if (r.includes('key') || r.includes('piano')) {
    push('keys', 'pluck', 'chord', 'lead');
  } else if (r.includes('brass')) {
    push('brass', 'lead', 'chord');
  } else if (r.includes('drum')) {
    push('drum', 'fx');
  } else {
    push('lead', 'keys', 'pluck', 'poly', 'pad', 'bass');
  }
  return out;
}

export function resolveDefaultPresetForInstrument(
  instrumentId: string,
  pluginId?: string | null,
  role?: string | null,
): UnifiedSynthPreset | null {
  const norm = normalizeInstrumentAlias(instrumentId) ?? instrumentId;
  if (norm === SURGE_INSTRUMENT_ID && isSurgeAvailable()) {
    const s = resolveDefaultSurgePreset(pluginId, role);
    return s ? getAnySynthPresetById(s.id) : null;
  }
  if (norm === WEB_SYNTH_INSTRUMENT_ID) {
    const w = resolveDefaultWebSynthPreset(pluginId ?? undefined, role ?? undefined);
    return getAnySynthPresetById(w.id);
  }
  const catalog = loadedCatalogs.get(norm);
  if (!catalog) return null;
  const all = [...catalog.byFullId.values()];
  const eligible = all.filter((p) => p.shuffleEligible);
  const roles = preferredRolesForPanel(pluginId, role);
  for (const targetRole of roles) {
    const hit = eligible.find((p) => p.role === targetRole);
    if (hit) return hit;
  }
  return eligible[0] ?? all[0] ?? null;
}

const OFFICIAL_SANDS_CATEGORIES = [
  '808s', 'Atmospheres', 'Basses', 'Bells', 'Brass', 'Drones',
  'FX', 'Guitars', 'Hats', 'Keys', 'Kicks', 'Mallets',
  'Organs', 'Pads', 'Percussion', 'Pianos', 'Plucks', 'Rhythms',
  'Snares', 'Soundscapes', 'Strings', 'Synths', 'Vocals', 'Winds',
] as const;

const SANDS_CATEGORY_BY_LOWER = new Map<string, string>(
  OFFICIAL_SANDS_CATEGORIES.map((c) => [c.toLowerCase(), c]),
);

const NON_SPLIT_SANDS_CATEGORIES = new Set<string>(['808s', 'Kicks', 'Snares', 'Hats']);

const SANDS_REGISTER_CUTOFFS: Readonly<Record<string, number>> = {
  Basses: 41,
  Drones: 48,
  Pads: 66,
  Bells: 72,
  Mallets: 72,
};

function classifySimulacrumBaseCategoryFromText(text: string): string | null {
  const s = text.trim();
  if (!s) return null;
  if (/\b808s?\b/i.test(s)) return '808s';
  if (/\b(marimba|vibraphone|vibes|xylophone|kalimba|balafon|mallet)s?\b/i.test(s)) return 'Mallets';
  if (/\b(bell|chime|glock|glockenspiel|celesta|tubular|music\s*box)s?\b/i.test(s)) return 'Bells';
  if (/\b(brass|horn|trumpet|trombone|tuba|flugel|fanfare)s?\b/i.test(s)) return 'Brass';
  if (/\b(rhodes|wurlitzer|wurli|clav|clavinet|electric\s*piano|e\.?\s*piano)\b/i.test(s)) return 'Keys';
  if (/\b(grand\s*piano|upright\s*piano|felt\s*piano|piano)\b/i.test(s)) return 'Pianos';
  if (/\b(organ|hammond|b3|farfisa|pipe\s*organ)s?\b/i.test(s)) return 'Organs';
  if (/\b(guitar|strat|telecaster|nylon|acoustic\s*gtr)s?\b/i.test(s)) return 'Guitars';
  if (/\b(violin|viola|cello|contrabass|orchestral\s*string|strings)\b/i.test(s)) return 'Strings';
  if (/\b(choir|vocal|voice|vox|chant|soprano|alto|tenor)s?\b/i.test(s)) return 'Vocals';
  if (/\b(flute|clarinet|oboe|bassoon|sax|saxophone|wind|woodwind|ocarina|pan\s*flute)s?\b/i.test(s)) return 'Winds';
  if (/\bdrones?\b/i.test(s)) return 'Drones';
  if (/\bsoundscapes?\b/i.test(s)) return 'Soundscapes';
  if (/\b(atmosphere|ambient|ethereal|airy)s?\b/i.test(s)) return 'Atmospheres';
  if (/\b(sfx|riser|impact|sweep|whoosh|downlifter|fx)\b/i.test(s)) return 'FX';
  if (/\b(303|acid|reese|sub\s*bass|synth\s*bass|bass|bassline)\b/i.test(s)) return 'Basses';
  if (/\b(pad|lush|warm\s*chord)s?\b/i.test(s)) return 'Pads';
  if (/\b(pluck|pizz|pizzicato|koto|harp|arp|arpeggio)s?\b/i.test(s)) return 'Plucks';
  if (/\b(rhythmic|gated|pulse|sequence)s?\b/i.test(s)) return 'Rhythms';
  if (/\bkeys?\b/i.test(s)) return 'Keys';
  const official = presetCategoryOf(s);
  return SANDS_CATEGORY_BY_LOWER.get(official.toLowerCase()) ?? null;
}

function classifySimulacrumBaseCategoryFromRole(pluginId?: string | null, role?: string | null): string {
  const r = (role ?? '').trim().toLowerCase();
  if (r === '808s') return '808s';
  if (r === 'kicks') return 'Kicks';
  if (r === 'snares') return 'Snares';
  if (r === 'hats') return 'Hats';
  if (r.includes('bass') || pluginId === '@signalsandsorcery/bass-generator') return 'Basses';
  if (r.includes('brass')) return 'Brass';
  if (r.includes('mallet')) return 'Mallets';
  if (r.includes('bell')) return 'Bells';
  if (r.includes('organ')) return 'Organs';
  if (r.includes('piano')) return 'Pianos';
  if (r.includes('key')) return 'Keys';
  if (r.includes('guitar')) return 'Guitars';
  if (r.includes('string')) return 'Strings';
  if (r.includes('vocal') || r.includes('choir')) return 'Vocals';
  if (r.includes('wind') || r.includes('flute')) return 'Winds';
  if (r.includes('atmo')) return 'Atmospheres';
  if (r.includes('drone')) return 'Drones';
  if (r.includes('fx')) return 'FX';
  if (r.includes('perc')) return 'Percussion';
  if (r.includes('pad') || pluginId === '@signalsandsorcery/pad-generator') return 'Pads';
  if (r.includes('pluck') || r.includes('arp') || pluginId === '@signalsandsorcery/arp-generator') return 'Plucks';
  if (r.includes('chord') || r.includes('ensemble') || pluginId === '@signalsandsorcery/ensemble-generator') return 'Pads';
  return 'Synths';
}

/** Resolves one of Signals & Sorcery's 44 `-Low`/`-Hi` Desktop register buckets (or 4 unsplit percussion buckets). */
export function resolveSimulacrumTargetBucket(opts: {
  pluginId?: string | null;
  role?: string | null;
  description?: string | null;
  category?: string | null;
  midiPitches?: readonly number[];
  currentBucket?: string | null;
}): string {
  const rawCat = (opts.category ?? '').trim();
  if (rawCat) {
    const splitMatch = /^([A-Za-z0-9]+)-(Low|Hi)$/i.exec(rawCat);
    if (splitMatch) {
      const base = SANDS_CATEGORY_BY_LOWER.get(splitMatch[1].toLowerCase());
      if (base) {
        if (NON_SPLIT_SANDS_CATEGORIES.has(base)) return base;
        const reg = splitMatch[2].toLowerCase() === 'low' ? 'Low' : 'Hi';
        return `${base}-${reg}`;
      }
    }
  }

  // On manual Shuffle (no new prompt description or explicit category), preserve the track's active bucket!
  if (!rawCat && !(opts.description ?? '').trim() && opts.currentBucket && opts.currentBucket.trim()) {
    return opts.currentBucket.trim();
  }

  const baseCategory =
    (rawCat ? (SANDS_CATEGORY_BY_LOWER.get(rawCat.toLowerCase()) ?? classifySimulacrumBaseCategoryFromText(rawCat)) : null)
    ?? (opts.description ? classifySimulacrumBaseCategoryFromText(opts.description) : null)
    ?? classifySimulacrumBaseCategoryFromRole(opts.pluginId, opts.role);

  if (NON_SPLIT_SANDS_CATEGORIES.has(baseCategory)) {
    return baseCategory;
  }

  const cutoff = SANDS_REGISTER_CUTOFFS[baseCategory] ?? 60;
  const validPitches = (opts.midiPitches ?? [])
    .filter((p): p is number => typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 127)
    .slice()
    .sort((a, b) => a - b);

  let reg: 'Low' | 'Hi';
  if (validPitches.length > 0) {
    const mid = Math.floor(validPitches.length / 2);
    const median =
      validPitches.length % 2 === 1
        ? validPitches[mid]
        : 0.5 * (validPitches[mid - 1] + validPitches[mid]);
    reg = median < cutoff ? 'Low' : 'Hi';
  } else {
    const desc = (opts.description ?? '').toLowerCase();
    if (/\b(sub|deep|low|bottom|dark|rumble)\b/.test(desc)) {
      reg = 'Low';
    } else if (/\b(high|bright|upper|screaming|sparkle|shimmer)\b/.test(desc)) {
      reg = 'Hi';
    } else {
      reg = baseCategory === 'Basses' || baseCategory === 'Drones' || baseCategory === 'Pads' ? 'Low' : 'Hi';
    }
  }
  return `${baseCategory}-${reg}`;
}

/**
 * Formats a Simulacrum preset badge strictly as `"<Patch Name> (<Bucket>)"` (e.g. `"TUC Funk Buzzes (Basses-Hi)"`),
 * NEVER exposing any source synthesizer name.
 */
export function formatSimulacrumPresetBadge(
  patchName: string,
  desktopBucket?: string | null,
  fallbackCategory?: string | null,
): string {
  const bucket = (desktopBucket ?? '').trim() || (fallbackCategory ?? '').trim();
  let clean = patchName.trim() || 'Preset';
  if (!bucket) return clean;
  const baseCat = bucket.replace(/-(Low|Hi)$/i, '');
  if (baseCat) {
    const baseSuffix = ` (${baseCat})`;
    if (clean.toLowerCase().endsWith(baseSuffix.toLowerCase())) {
      clean = clean.slice(0, clean.length - baseSuffix.length).trim();
    }
  }
  const suffix = ` (${bucket})`;
  if (clean.toLowerCase().endsWith(suffix.toLowerCase())) {
    return clean;
  }
  return `${clean}${suffix}`;
}

export function listBrowserSynthEngines(pluginId?: string | null): BrowserSynthEngineDescriptor[] {
  const engines: BrowserSynthEngineDescriptor[] = [];
  const simulacrumReady = isSimulacrumAvailable();
  const surgeReady = isSurgeAvailable();
  const simulacrumSpec = SPEC_BY_ID.get(SIMULACRUM_INSTRUMENT_ID);
  const simulacrumCat = loadedCatalogs.get(SIMULACRUM_INSTRUMENT_ID);
  if (simulacrumReady && simulacrumSpec && simulacrumCat) {
    engines.push({
      id: simulacrumSpec.id,
      pluginId: simulacrumSpec.id,
      name: simulacrumSpec.name,
      shortLabel: simulacrumSpec.shortLabel,
      manufacturer: simulacrumSpec.manufacturer,
      license: simulacrumSpec.license,
      sourceUrl: simulacrumSpec.sourceUrl,
      format: 'wasm',
      isDefault: true,
      presetCount: simulacrumCat.byFullId.size,
    });
  }
  if (surgeReady) {
    engines.push({
      id: SURGE_INSTRUMENT_ID,
      pluginId: SURGE_INSTRUMENT_ID,
      name: 'Surge XT',
      shortLabel: 'Surge XT',
      manufacturer: 'Surge Synth Team (Unofficial Headless Wasm Port)',
      license: 'GPL-3.0-or-later',
      sourceUrl: 'https://github.com/signalsandsorcery/surge-wasm-headless',
      nonAffiliationNotice: 'Not affiliated with or endorsed by the Surge Synth Team.',
      format: 'wasm',
      isDefault: !simulacrumReady,
      presetCount: getSurgePresets().length,
    });
  }
  for (const spec of WASM_INSTRUMENT_SPECS) {
    if (spec.id === SIMULACRUM_INSTRUMENT_ID) continue;
    const cat = loadedCatalogs.get(spec.id);
    if (!cat) continue;
    engines.push({
      id: spec.id,
      pluginId: spec.id,
      name: spec.name,
      shortLabel: spec.shortLabel,
      manufacturer: spec.manufacturer,
      license: spec.license,
      sourceUrl: spec.sourceUrl,
      nonAffiliationNotice: spec.nonAffiliationNotice,
      format: 'wasm',
      isDefault: false,
      presetCount: cat.byFullId.size,
    });
  }
  engines.push({
    id: WEB_SYNTH_INSTRUMENT_ID,
    pluginId: WEB_SYNTH_INSTRUMENT_ID,
    name: 'Web Poly Synth',
    shortLabel: 'Web Synth',
    manufacturer: 'Signals & Sorcery',
    license: 'MIT',
    sourceUrl: 'https://github.com/signalsandsorcery/cantrips-audio-dsp',
    format: 'web-audio',
    isDefault: !simulacrumReady && !surgeReady && engines.length === 0,
    presetCount: getWebSynthPresets().length,
  });
  void pluginId;
  return engines;
}

export function getOrderedCategoriesForInstrument(
  instrumentId: string,
  pluginId?: string | null,
  role?: string | null,
): string[] {
  const norm = normalizeInstrumentAlias(instrumentId) ?? instrumentId;
  if (norm === SURGE_INSTRUMENT_ID && isSurgeAvailable()) {
    const all = getSurgeCategories();
    const pref = surgePreferredCategories(pluginId ?? undefined, role ?? null);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const c of pref) {
      if (all.includes(c) && !seen.has(c)) {
        seen.add(c);
        out.push(c);
      }
    }
    for (const c of all) {
      if (!seen.has(c)) out.push(c);
    }
    return out;
  }
  if (norm === WEB_SYNTH_INSTRUMENT_ID) {
    return getWebSynthPresetCategories();
  }
  const cat = loadedCatalogs.get(norm);
  if (!cat) return [];
  const roles = preferredRolesForPanel(pluginId, role);
  const roleRank = new Map<string, number>();
  for (const preset of cat.byFullId.values()) {
    const idx = roles.indexOf(preset.role);
    const rank = idx >= 0 ? idx : 999;
    const prev = roleRank.get(preset.category);
    if (prev === undefined || rank < prev) {
      roleRank.set(preset.category, rank);
    }
  }
  return [...cat.categories].sort((a, b) => {
    const ra = roleRank.get(a) ?? 999;
    const rb = roleRank.get(b) ?? 999;
    return ra !== rb ? ra - rb : a.localeCompare(b);
  });
}

export function listPresetsForInstrument(opts: {
  instrumentId: string;
  category?: string | null;
  query?: string | null;
  favoritesOnly?: boolean;
  userOnly?: boolean;
  pluginId?: string | null;
  role?: string | null;
}): UnifiedSynthPreset[] {
  const norm = normalizeInstrumentAlias(opts.instrumentId) ?? opts.instrumentId;
  const favs = readFavoriteSet();
  const userRecords = listUserSynthPresets(norm).map<UnifiedSynthPreset>((rec) => ({
    id: rec.id,
    manifestId: rec.id,
    instrumentId: rec.instrumentId,
    name: rec.name,
    category: rec.category,
    role: rec.role,
    description: `Saved user preset (${rec.category})`,
    shuffleEligible: true,
    isUserPreset: true,
    isFavorite: favs.has(rec.id),
    sourcePresetId: rec.sourcePresetId,
  }));

  let factory: UnifiedSynthPreset[] = [];
  if (!opts.userOnly) {
    if (norm === SURGE_INSTRUMENT_ID && isSurgeAvailable()) {
      const orderedCats = getOrderedCategoriesForInstrument(norm, opts.pluginId, opts.role);
      for (const catName of orderedCats) {
        for (const p of getSurgePresets(catName)) {
          factory.push({
            id: p.id,
            manifestId: p.manifestId,
            instrumentId: SURGE_INSTRUMENT_ID,
            name: p.name,
            category: p.displayCategory,
            role: p.role,
            description: p.description,
            shuffleEligible: p.shuffleEligible,
            isUserPreset: false,
            isFavorite: favs.has(p.id),
            sourcePresetId: p.id,
          });
        }
      }
    } else if (norm === WEB_SYNTH_INSTRUMENT_ID) {
      factory = getWebSynthPresets().map((p) => ({
        id: p.id,
        manifestId: p.id,
        instrumentId: WEB_SYNTH_INSTRUMENT_ID,
        name: p.name,
        category: p.category,
        role: p.category,
        description: p.description,
        shuffleEligible: true,
        isUserPreset: false,
        isFavorite: favs.has(p.id),
        sourcePresetId: p.id,
      }));
    } else {
      const cat = loadedCatalogs.get(norm);
      if (cat) {
        const orderedCats = getOrderedCategoriesForInstrument(norm, opts.pluginId, opts.role);
        const rank = new Map(orderedCats.map((c, i) => [c, i]));
        factory = [...cat.byFullId.values()]
          .map((p) => ({ ...p, isFavorite: favs.has(p.id) }))
          .sort((a, b) => {
            const ra = rank.get(a.category) ?? 999;
            const rb = rank.get(b.category) ?? 999;
            return ra !== rb ? ra - rb : a.name.localeCompare(b.name);
          });
      }
    }
  }

  let combined = [...userRecords, ...factory];
  if (opts.favoritesOnly) {
    combined = combined.filter((p) => p.isFavorite);
  }
  if (opts.category && opts.category.trim()) {
    const target = opts.category.trim().toLowerCase();
    if (target === 'my presets') {
      combined = combined.filter((p) => p.isUserPreset);
    } else if (target === 'favorites') {
      combined = combined.filter((p) => p.isFavorite);
    } else {
      combined = combined.filter(
        (p) => p.category.toLowerCase() === target || p.role.toLowerCase() === target,
      );
    }
  }
  if (opts.query && opts.query.trim()) {
    const q = opts.query.trim().toLowerCase();
    combined = combined.filter(
      (p) =>
        p.name.toLowerCase().includes(q)
        || p.category.toLowerCase().includes(q)
        || p.role.toLowerCase().includes(q),
    );
  }
  return combined;
}

export function shufflePresetForInstrument(opts: {
  instrumentId: string;
  pluginId?: string | null;
  role?: string | null;
  currentId?: string | null;
  anchorId?: string | null;
  mode?: 'random' | 'similar';
  excludeNames?: readonly string[];
  category?: string | null;
  description?: string | null;
  midiPitches?: readonly number[];
  currentBucket?: string | null;
  random?: () => number;
}): { id: string; name: string; category: string; desktopBucket?: string } {
  const norm = normalizeInstrumentAlias(opts.instrumentId) ?? opts.instrumentId;
  const shuffleMode = opts.mode === 'similar' ? 'similar' : 'random';
  const hiddenSet = readHiddenSet();
  if (norm === SURGE_INSTRUMENT_ID && isSurgeAvailable()) {
    const next = shuffleSurgePreset({
      pluginId: opts.pluginId,
      role: opts.role,
      currentId: unwrapPlayablePresetId(opts.currentId) ?? opts.currentId,
      excludeNames: opts.excludeNames,
      category: opts.category,
      random: opts.random,
    });
    return { id: next.id, name: next.name, category: next.displayCategory };
  }
  const rng = opts.random ?? Math.random;
  if (norm === WEB_SYNTH_INSTRUMENT_ID) {
    const fallback = resolveDefaultWebSynthPreset(opts.pluginId ?? undefined, opts.role ?? undefined);
    const targetCat = opts.category?.trim() || fallback.category;
    const currentId = unwrapPlayablePresetId(opts.currentId) ?? fallback.id;
    let pool = getWebSynthPresets(targetCat);
    if (!pool.length) pool = getWebSynthPresets(fallback.category);
    const unhidden = pool.filter((p) => !hiddenSet.has(p.id));
    if (unhidden.length > 0) pool = unhidden;
    const others = pool.filter((p) => p.id !== currentId);
    if (!others.length) throw new Error('There is no other sound of this kind to change to.');
    const excluded = new Set((opts.excludeNames ?? []).filter((n): n is string => typeof n === 'string'));
    const choices = others.filter((p) => !excluded.has(p.name));
    if (!choices.length) throw new Error('No presets available: every sound of this kind was tried.');
    const pick = shuffleMode === 'similar'
      ? choices[0]
      : choices[Math.min(choices.length - 1, Math.max(0, Math.floor(rng() * choices.length)))];
    return { id: pick.id, name: pick.name, category: pick.category };
  }

  const catalog = loadedCatalogs.get(norm);
  if (!catalog) {
    throw new Error(`No presets available: ${norm} catalog is not loaded.`);
  }
  const allEligibleRaw = [...catalog.byFullId.values()].filter((p) => p.shuffleEligible);
  const allUnhidden = allEligibleRaw.filter((p) => !hiddenSet.has(p.id));
  const allEligible = allUnhidden.length > 0 ? allUnhidden : allEligibleRaw;
  const unwrappedCurrent = unwrapPlayablePresetId(opts.currentId) ?? opts.currentId;
  const unwrappedAnchor =
    unwrapPlayablePresetId(opts.anchorId) ?? opts.anchorId ?? unwrappedCurrent;
  const excluded = new Set((opts.excludeNames ?? []).filter((n): n is string => typeof n === 'string'));

  if (norm === SIMULACRUM_INSTRUMENT_ID) {
    const anchorPreset = unwrappedAnchor ? catalog.byFullId.get(unwrappedAnchor) : undefined;
    const currentPreset = unwrappedCurrent ? catalog.byFullId.get(unwrappedCurrent) : undefined;
    const referencePreset = shuffleMode === 'similar' ? (anchorPreset ?? currentPreset) : currentPreset;
    const inferredCurrentBucket =
      opts.currentBucket
      ?? (referencePreset ? (referencePreset.desktopCategories?.[0] ?? `${referencePreset.category}-Hi`) : null);
    const targetBucket = resolveSimulacrumTargetBucket({
      pluginId: opts.pluginId,
      role: opts.role,
      description: opts.description,
      category: opts.category,
      midiPitches: opts.midiPitches,
      currentBucket: inferredCurrentBucket,
    });
    const baseCat = targetBucket.replace(/-(Low|Hi)$/i, '');
    let pool = allEligible.filter((p) => p.desktopCategories?.includes(targetBucket));
    if (!pool.length) {
      pool = allEligible.filter((p) => p.category.toLowerCase() === baseCat.toLowerCase());
    }
    if (!pool.length) {
      const roles = new Set(preferredRolesForPanel(opts.pluginId, opts.role));
      pool = allEligible.filter((p) => roles.has(p.role));
    }
    if (!pool.length) pool = allEligible;

    const others = pool.filter(
      (p) => p.id !== unwrappedCurrent && (shuffleMode !== 'similar' || p.id !== unwrappedAnchor),
    );
    if (!others.length) {
      throw new Error('There is no other sound of this kind to change to.');
    }
    const choices = others.filter((p) => {
      const badged = formatSimulacrumPresetBadge(p.name, targetBucket, p.category);
      return !excluded.has(p.name) && !excluded.has(badged);
    });
    if (!choices.length) {
      throw new Error('No presets available: every sound of this kind was tried.');
    }

    let pick: UnifiedSynthPreset;
    if (shuffleMode === 'similar') {
      const anchorFeat = unwrappedAnchor ? catalog.similarityByFullId.get(unwrappedAnchor) : undefined;
      if (anchorFeat) {
        const distinctCousins: Array<{ preset: UnifiedSynthPreset; dist: number }> = [];
        const closeClonesOrUnindexed: Array<{ preset: UnifiedSynthPreset; dist: number }> = [];
        for (const cand of choices) {
          const candFeat = catalog.similarityByFullId.get(cand.id);
          if (!candFeat) {
            closeClonesOrUnindexed.push({ preset: cand, dist: 999 });
            continue;
          }
          const { total, erbRmsd } = computeSimulacrumAcousticDistance(anchorFeat, candFeat);
          if (candFeat.normalizedStem !== anchorFeat.normalizedStem && erbRmsd >= 0.45) {
            distinctCousins.push({ preset: cand, dist: total });
          } else {
            closeClonesOrUnindexed.push({ preset: cand, dist: total + 50 });
          }
        }
        distinctCousins.sort((a, b) => a.dist - b.dist);
        closeClonesOrUnindexed.sort((a, b) => a.dist - b.dist);
        pick = (distinctCousins[0] ?? closeClonesOrUnindexed[0]).preset;
      } else {
        pick = choices[0];
      }
    } else {
      pick = choices[Math.min(choices.length - 1, Math.max(0, Math.floor(rng() * choices.length)))];
    }

    const displayBucket = pick.desktopCategories?.includes(targetBucket)
      ? targetBucket
      : (pick.desktopCategories?.[0] ?? pick.category);
    return {
      id: pick.id,
      name: formatSimulacrumPresetBadge(pick.name, displayBucket, pick.category),
      category: displayBucket,
      desktopBucket: displayBucket,
    };
  }

  let pool: UnifiedSynthPreset[] = [];
  if (opts.category && opts.category.trim()) {
    const catLower = opts.category.trim().toLowerCase();
    pool = allEligible.filter(
      (p) => p.category.toLowerCase() === catLower || p.role.toLowerCase() === catLower,
    );
  } else {
    const roles = new Set(preferredRolesForPanel(opts.pluginId, opts.role));
    pool = allEligible.filter((p) => roles.has(p.role));
  }
  if (!pool.length) pool = allEligible;
  const others = pool.filter((p) => p.id !== unwrappedCurrent);
  if (!others.length) {
    throw new Error('There is no other sound of this kind to change to.');
  }
  const choices = others.filter((p) => !excluded.has(p.name));
  if (!choices.length) {
    throw new Error('No presets available: every sound of this kind was tried.');
  }
  const pick = choices[Math.min(choices.length - 1, Math.max(0, Math.floor(rng() * choices.length)))];
  return { id: pick.id, name: pick.name, category: pick.category };
}

// ---------------------------------------------------------------------------
// SHA-256 verified lazy preset + asset download for Wasm Instruments
// ---------------------------------------------------------------------------

function isSafeRelativePath(rel: string): boolean {
  return (
    typeof rel === 'string'
    && rel.length > 0
    && !rel.startsWith('/')
    && !rel.includes('\\')
    && !rel.includes('\0')
    && rel.split('/').every((seg) => seg.length > 0 && seg !== '..')
  );
}

async function sha256Hex(
  bytes: ArrayBuffer | Uint8Array,
  subtle: SubtleCrypto | undefined = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : undefined,
): Promise<string | null> {
  if (!subtle || typeof subtle.digest !== 'function') return null;
  const raw = bytes instanceof Uint8Array ? bytes.slice().buffer : bytes;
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

export async function fetchVerifiedWasmInstrumentBlob(
  spec: WasmInstrumentSpec,
  relPath: string,
  expectedSha256?: string,
  opts?: { fetch?: typeof fetch; subtle?: SubtleCrypto; skipIdb?: boolean },
): Promise<ArrayBuffer> {
  if (!isSafeRelativePath(relPath)) {
    throw new Error(`Unsafe ${spec.shortLabel} asset path: ${relPath}`);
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
  const url = `${PAGE_HOME}instruments/${spec.folderName}/patches/${relPath.split('/').map(encodeURIComponent).join('/')}`;
  const resp = await doFetch(url);
  if (!resp.ok) {
    throw new Error(`${spec.shortLabel} asset download failed (${resp.status}): ${relPath}`);
  }
  const bytes = await resp.arrayBuffer();
  if (sha) {
    const actual = await sha256Hex(bytes, opts?.subtle);
    if (actual !== null && actual !== sha) {
      throw new Error(`${spec.shortLabel} asset integrity check failed for ${relPath}`);
    }
    memoryBlobCache.set(sha, bytes.slice(0));
    if (!opts?.skipIdb) void idbPut(sha, bytes);
  }
  return bytes;
}

export async function fetchWasmInstrumentPresetData(
  presetId: string,
  opts?: { fetch?: typeof fetch; subtle?: SubtleCrypto; skipIdb?: boolean },
): Promise<WasmPresetPayload> {
  const unwrapped = unwrapPlayablePresetId(presetId) ?? presetId;
  const spec = WASM_INSTRUMENT_SPECS.find((s) => unwrapped.startsWith(s.presetPrefix));
  if (!spec) {
    throw new Error(`Unknown Wasm instrument preset prefix: ${presetId}`);
  }
  const cat = loadedCatalogs.get(spec.id);
  if (!cat) {
    throw new Error(`${spec.name} preset catalog is not loaded.`);
  }
  const rawId = unwrapped.slice(spec.presetPrefix.length);
  const entry = cat.rawByManifestId.get(rawId);
  if (!entry) {
    throw new Error(`Unknown ${spec.name} preset: ${presetId}`);
  }
  const relPath = entry.fxpPath ?? entry.sfzPath ?? entry.presetPath ?? entry.patchPath;
  if (!relPath) {
    throw new Error(`Missing patch path for ${spec.name} preset: ${presetId}`);
  }
  const assetMeta = cat.manifest.assets ?? {};
  const required = Array.isArray(entry.requiredAssets) ? entry.requiredAssets : [];
  const [presetBytes, ...assetBytes] = await Promise.all([
    fetchVerifiedWasmInstrumentBlob(spec, relPath, entry.sha256, opts),
    ...required.map((assetPath) =>
      fetchVerifiedWasmInstrumentBlob(spec, assetPath, assetMeta[assetPath]?.sha256, opts),
    ),
  ]);
  const assets = required.map((path, i) => ({ path, bytes: assetBytes[i] }));
  return { instrumentId: spec.id, spec, entry, presetBytes, assets };
}
