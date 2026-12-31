/**
 * Desktop Simulacrum Preset Service
 *
 * Serves the 3,369-preset obfuscated Simulacrum catalog (`preset-manifest.json` +
 * `patches/sim_*.json`) across all 24 unified Signals & Sorcery categories with:
 *   - zero `-Hi` / `-Low` MIDI pitch register splitting (unsplit base categories only),
 *   - `afp1` + `s12` acoustic-fingerprint & style-vector Shuffle Similar (matching Web Lab 1:1),
 *   - collision-free SHA-256 reverse lookup from raw `PatchSpec` base64 state to `simulacrum:sim_<16-hex>`,
 *   - cross-project persistent Favorites, Hide from Shuffle, and User Preset CRUD under `<userData>/presets/Simulacrum/user-prefs.json`.
 */

import { randomUUID } from 'crypto';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { getConsistentUserDataPath } from '../../shared/paths';
import { presetCategoryOf } from '../../shared/utils/preset-category';
import { base64ToUint8Array, sha256HexSync } from '../../shared/utils/sha256-sync';

export const SIMULACRUM_PRESET_PREFIX = 'simulacrum:';
export const USER_SIMULACRUM_PRESET_PREFIX = 'user-preset:';
export const SIMULACRUM_EXPECTED_PRESET_COUNT = 3369;

export const OFFICIAL_SIMULACRUM_CATEGORIES = [
  '808s', 'Atmospheres', 'Basses', 'Bells', 'Brass', 'Drones',
  'FX', 'Guitars', 'Hats', 'Keys', 'Kicks', 'Mallets',
  'Organs', 'Pads', 'Percussion', 'Pianos', 'Plucks', 'Rhythms',
  'Snares', 'Soundscapes', 'Strings', 'Synths', 'Vocals', 'Winds',
] as const;

const SANDS_CATEGORY_BY_LOWER = new Map<string, string>(
  OFFICIAL_SIMULACRUM_CATEGORIES.map((c) => [c.toLowerCase(), c]),
);

const ERB_BAND_WEIGHTS = [1.2, 1.3, 1.3, 1.2, 1.1, 1.1, 1.25, 1.3, 1.3, 1.25, 1.15, 1.0, 0.85, 0.75, 0.65, 0.55] as const;
const ERB_WEIGHT_SUM = ERB_BAND_WEIGHTS.reduce((a, b) => a + b, 0);
const STYLE_WEIGHTS = [2.2, 1.4, 1.2, 1.0, 1.3, 1.6, 1.6, 2.4, 0.9, 0.8, 1.3, 1.0] as const;
const STYLE_WEIGHT_SUM = STYLE_WEIGHTS.reduce((a, b) => a + b, 0);

export interface SimulacrumManifestEntry {
  id: string;
  name: string;
  category: string;
  role: string;
  patchPath?: string;
  sha256?: string;
  sizeBytes?: number;
  acousticFingerprint?: string;
  styleVector?: string;
  shuffleEligible?: boolean;
  description?: string;
}

export interface SimulacrumPresetManifest {
  schemaVersion: number;
  engine?: string;
  presets: SimulacrumManifestEntry[];
}

export interface ParsedSimulacrumSimilarityFeatures {
  voiceModeBits: number;
  erbDb: Float32Array;
  envNorm: Float32Array;
  styleNorm: Float32Array;
  normalizedStem: string;
}

export interface SimulacrumPresetSummary {
  id: string;
  manifestId: string;
  name: string;
  badgeName: string;
  category: string;
  role: string;
  patchPath: string;
  sha256: string;
  shuffleEligible: boolean;
  isUserPreset: boolean;
  isFavorite: boolean;
  isHidden: boolean;
  sourcePresetId: string;
}

export interface LoadedSimulacrumPreset extends SimulacrumPresetSummary {
  patchJson: string;
  stateBase64: string;
  /** Alias for `stateBase64` so callers migrating from `EnginePresetService` work seamlessly. */
  state: string;
}

export interface UserSimulacrumPresetRecord {
  id: string;
  name: string;
  category: string;
  role: string;
  sourcePresetId: string;
  patchJson?: string;
  sha256?: string;
  createdAt: string;
  updatedAt: string;
}

interface SimulacrumUserPrefsFile {
  schemaVersion: 1;
  favorites: string[];
  hidden: string[];
  userPresets: UserSimulacrumPresetRecord[];
}

export type SimulacrumPresetSelection =
  | { status: 'resolved'; preset: SimulacrumPresetSummary }
  | { status: 'ambiguous'; matches: Array<{ id: string; name: string; badgeName: string; category: string }> }
  | { status: 'not_found'; categories: string[] }
  | { status: 'unavailable'; error: string };

/** Strips any legacy `-Hi` / `-Low` register suffix from a saved or caller-provided category name. */
export function stripLegacyRegisterSuffix(value?: string | null): string {
  return (value ?? '').trim().replace(/-(Low|Hi|Mid)$/i, '');
}

export function normalizeSimulacrumPresetStem(name: string): string {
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
): ParsedSimulacrumSimilarityFeatures | null {
  if (typeof acousticFingerprint !== 'string' || !acousticFingerprint.startsWith('afp1:')) return null;
  const parts = acousticFingerprint.split(':');
  if (parts.length !== 4 || parts[2]!.length !== 32 || parts[3]!.length !== 8) return null;

  const erbDb = new Float32Array(16);
  for (let i = 0; i < 16; i++) {
    const byte = Number.parseInt(parts[2]!.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(byte)) return null;
    erbDb[i] = byte * 0.25;
  }

  const envBytes = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const byte = Number.parseInt(parts[3]!.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(byte)) return null;
    envBytes[i] = byte;
  }
  const voiceModeBits = envBytes[0]! & 0xc0;
  const envNorm = new Float32Array([
    ((envBytes[0]! & 0x3f) * 4.0) / 252.0,
    envBytes[1]! / 255.0,
    envBytes[2]! / 255.0,
    envBytes[3]! / 255.0,
  ]);

  const styleNorm = new Float32Array(12);
  if (typeof styleVector === 'string' && styleVector.startsWith('s12:') && styleVector.length === 28) {
    const hex = styleVector.slice(4);
    for (let i = 0; i < 12; i++) {
      const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      styleNorm[i] = Number.isFinite(byte) ? byte / 255.0 : 0.5;
    }
  } else {
    const lowE = (erbDb[0]! + erbDb[1]! + erbDb[2]! + erbDb[3]! + erbDb[4]!) / 5.0;
    const biteE = (erbDb[6]! + erbDb[7]! + erbDb[8]! + erbDb[9]! + erbDb[10]! + erbDb[11]!) / 6.0;
    const airE = (erbDb[12]! + erbDb[13]! + erbDb[14]! + erbDb[15]!) / 4.0;
    styleNorm[0] = Math.max(0, Math.min(1, (biteE - lowE + 32.0) / 64.0));
    styleNorm[1] = Math.max(0, Math.min(1, (airE - lowE + 32.0) / 64.0));
    for (let i = 2; i < 12; i++) styleNorm[i] = 0.35;
  }

  return {
    voiceModeBits,
    erbDb,
    envNorm,
    styleNorm,
    normalizedStem: normalizeSimulacrumPresetStem(name),
  };
}

export function computeSimulacrumAcousticDistance(
  a: ParsedSimulacrumSimilarityFeatures,
  b: ParsedSimulacrumSimilarityFeatures,
): { total: number; erbRmsd: number } {
  const modePen = a.voiceModeBits === b.voiceModeBits ? 0.0 : 30.0;
  let erbAcc = 0.0;
  for (let i = 0; i < 16; i++) {
    const d = a.erbDb[i]! - b.erbDb[i]!;
    erbAcc += ERB_BAND_WEIGHTS[i]! * d * d;
  }
  const erbRmsd = Math.sqrt(erbAcc / ERB_WEIGHT_SUM);

  let envAcc = 0.0;
  for (let i = 0; i < 4; i++) {
    const d = a.envNorm[i]! - b.envNorm[i]!;
    envAcc += d * d;
  }
  const envRmsd = Math.sqrt(envAcc / 4.0) * 6.5;

  let stAcc = 0.0;
  for (let i = 0; i < 12; i++) {
    const d = a.styleNorm[i]! - b.styleNorm[i]!;
    stAcc += STYLE_WEIGHTS[i]! * d * d;
  }
  const styleRmsd = Math.sqrt(stAcc / STYLE_WEIGHT_SUM) * 7.5;

  return {
    total: modePen + erbRmsd + envRmsd + styleRmsd,
    erbRmsd,
  };
}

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
  if (r === '808s' || r === '808') return '808s';
  if (r === 'kicks' || r === 'kick') return 'Kicks';
  if (r === 'snares' || r === 'snare') return 'Snares';
  if (r === 'hats' || r === 'hat' || r === 'hihat' || r === 'hi-hat') return 'Hats';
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
  if (r.includes('soundscape')) return 'Soundscapes';
  if (r.includes('rhythm')) return 'Rhythms';
  if (r.includes('fx')) return 'FX';
  if (r.includes('perc') || r === 'drums' || r === 'tom' || r === 'toms') return 'Percussion';
  if (r.includes('pad') || pluginId === '@signalsandsorcery/pad-generator') return 'Pads';
  if (r.includes('pluck') || r.includes('arp') || pluginId === '@signalsandsorcery/arp-generator') return 'Plucks';
  if (r.includes('chord') || r.includes('ensemble') || pluginId === '@signalsandsorcery/ensemble-generator') return 'Pads';
  return 'Synths';
}

function preferredRolesForPanel(pluginId?: string | null, role?: string | null): string[] {
  const r = (role ?? '').trim().toLowerCase();
  if (r.includes('bass') || pluginId === '@signalsandsorcery/bass-generator') return ['bass', 'lead', 'plucked'];
  if (r.includes('pad') || pluginId === '@signalsandsorcery/pad-generator') return ['pads', 'keys', 'strings'];
  if (r.includes('arp') || pluginId === '@signalsandsorcery/arp-generator') return ['plucked', 'lead', 'keys'];
  if (r.includes('chord') || r.includes('ensemble') || pluginId === '@signalsandsorcery/ensemble-generator') {
    return ['pads', 'brass', 'keys', 'strings'];
  }
  if (r.includes('key') || r.includes('piano')) return ['keys', 'plucked', 'lead'];
  if (r.includes('brass')) return ['brass', 'lead', 'pads'];
  if (r.includes('drum') || r.includes('perc')) return ['perc', 'kicks', 'snares', 'hats', '808s', 'fx'];
  return ['lead', 'keys', 'plucked', 'pads', 'bass'];
}

/** Resolves one of Signals & Sorcery's 24 unified preset categories (with zero `-Hi`/`-Low` suffixing). */
export function resolveSimulacrumTargetCategory(opts: {
  pluginId?: string | null;
  role?: string | null;
  description?: string | null;
  category?: string | null;
  currentCategory?: string | null;
}): string {
  const rawCat = stripLegacyRegisterSuffix(opts.category);
  if (rawCat) {
    const exact = SANDS_CATEGORY_BY_LOWER.get(rawCat.toLowerCase());
    if (exact) return exact;
    const fromText = classifySimulacrumBaseCategoryFromText(rawCat);
    if (fromText) return fromText;
  }

  const activeCat = stripLegacyRegisterSuffix(opts.currentCategory);
  if (!rawCat && !(opts.description ?? '').trim() && activeCat) {
    return SANDS_CATEGORY_BY_LOWER.get(activeCat.toLowerCase()) ?? activeCat;
  }

  return (
    (opts.description ? classifySimulacrumBaseCategoryFromText(opts.description) : null)
    ?? classifySimulacrumBaseCategoryFromRole(opts.pluginId, opts.role)
  );
}

/**
 * Formats a Simulacrum preset badge strictly as `"<Patch Name> (<Category>)"`,
 * stripping any legacy `-Hi`/`-Low` suffix and never exposing source synth names.
 */
export function formatSimulacrumPresetBadge(
  patchName: string,
  category?: string | null,
  fallbackCategory?: string | null,
): string {
  const cat = stripLegacyRegisterSuffix(category) || stripLegacyRegisterSuffix(fallbackCategory);
  let clean = patchName.trim() || 'Preset';
  if (!cat) return clean;
  const escapedCat = cat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  clean = clean.replace(new RegExp(`\\s*\\(${escapedCat}(?:-(?:Low|Hi|Mid))?\\)$`, 'i'), '').trim() || 'Preset';
  return `${clean} (${cat})`;
}

export function resolveDefaultSimulacrumLibraryPath(): string {
  const candidates: string[] = [];
  if (process.env.SAS_SIMULACRUM_LIBRARY_DIR) {
    candidates.push(path.resolve(process.env.SAS_SIMULACRUM_LIBRARY_DIR));
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    candidates.push(path.join(resourcesPath, 'presets', 'Simulacrum'));
  }
  const sasAppCandidates = [
    path.resolve(__dirname, '..', '..', '..'),
    path.resolve(__dirname, '..', '..', '..', '..'),
    process.cwd(),
    path.join(process.cwd(), 'sas-app'),
  ];
  for (const root of sasAppCandidates) {
    candidates.push(
      path.join(root, 'resources', 'presets', 'Simulacrum'),
      path.join(root, 'public', 'instruments', 'simulacrum', 'patches'),
      path.resolve(root, '..', '..', '..', 'simulacrum-synth', 'library'),
      path.resolve(root, '..', '..', 'simulacrum-synth', 'library'),
    );
  }
  for (const dir of candidates) {
    try {
      if (
        fsSync.existsSync(path.join(dir, 'preset-manifest.json')) &&
        fsSync.existsSync(path.join(dir, 'patches'))
      ) {
        return dir;
      }
    } catch {
      // keep probing candidates
    }
  }
  return path.join(sasAppCandidates[0]!, 'resources', 'presets', 'Simulacrum');
}

export function isSimulacrumDesktopLibraryInstalled(basePath?: string): boolean {
  const dir = basePath ?? resolveDefaultSimulacrumLibraryPath();
  try {
    return (
      fsSync.existsSync(path.join(dir, 'preset-manifest.json')) &&
      fsSync.existsSync(path.join(dir, 'patches'))
    );
  } catch {
    return false;
  }
}

interface CatalogIndex {
  manifest: SimulacrumPresetManifest;
  byFullId: Map<string, SimulacrumManifestEntry>;
  byManifestId: Map<string, SimulacrumManifestEntry>;
  fullIdBySha256: Map<string, string>;
  similarityByFullId: Map<string, ParsedSimulacrumSimilarityFeatures>;
  categories: string[];
}

export class SimulacrumPresetService {
  private indexCache: CatalogIndex | null = null;
  private patchTextCache = new Map<string, { patchJson: string; stateBase64: string; sha256: string }>();

  constructor(
    private readonly basePath: string = resolveDefaultSimulacrumLibraryPath(),
    private readonly prefsFilePath?: string,
  ) {}

  private resolvePrefsPath(): string {
    if (this.prefsFilePath) return this.prefsFilePath;
    return path.join(getConsistentUserDataPath(), 'presets', 'Simulacrum', 'user-prefs.json');
  }

  private readPrefsSync(): SimulacrumUserPrefsFile {
    const file = this.resolvePrefsPath();
    try {
      if (!fsSync.existsSync(file)) {
        return { schemaVersion: 1, favorites: [], hidden: [], userPresets: [] };
      }
      const parsed = JSON.parse(fsSync.readFileSync(file, 'utf8')) as Partial<SimulacrumUserPrefsFile>;
      return {
        schemaVersion: 1,
        favorites: Array.isArray(parsed.favorites)
          ? parsed.favorites.filter((x): x is string => typeof x === 'string')
          : [],
        hidden: Array.isArray(parsed.hidden)
          ? parsed.hidden.filter((x): x is string => typeof x === 'string')
          : [],
        userPresets: Array.isArray(parsed.userPresets)
          ? parsed.userPresets.filter(
              (r): r is UserSimulacrumPresetRecord =>
                Boolean(r) &&
                typeof r.id === 'string' &&
                r.id.startsWith(USER_SIMULACRUM_PRESET_PREFIX) &&
                typeof r.name === 'string' &&
                typeof r.category === 'string' &&
                typeof r.sourcePresetId === 'string',
            )
          : [],
      };
    } catch {
      return { schemaVersion: 1, favorites: [], hidden: [], userPresets: [] };
    }
  }

  private writePrefsSync(prefs: SimulacrumUserPrefsFile): void {
    const file = this.resolvePrefsPath();
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fsSync.writeFileSync(tmp, JSON.stringify(prefs, null, 2), 'utf8');
    fsSync.renameSync(tmp, file);
  }

  private buildIndex(manifest: SimulacrumPresetManifest): CatalogIndex {
    if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.presets)) {
      throw new Error(`Invalid Simulacrum preset-manifest.json at ${this.basePath}`);
    }
    const byFullId = new Map<string, SimulacrumManifestEntry>();
    const byManifestId = new Map<string, SimulacrumManifestEntry>();
    const fullIdBySha256 = new Map<string, string>();
    const similarityByFullId = new Map<string, ParsedSimulacrumSimilarityFeatures>();
    const catSet = new Set<string>();

    for (const entry of manifest.presets) {
      if (!entry || typeof entry.id !== 'string' || typeof entry.name !== 'string') continue;
      const rawId = entry.id.startsWith(SIMULACRUM_PRESET_PREFIX)
        ? entry.id.slice(SIMULACRUM_PRESET_PREFIX.length)
        : entry.id;
      const fullId = `${SIMULACRUM_PRESET_PREFIX}${rawId}`;
      const category =
        SANDS_CATEGORY_BY_LOWER.get(stripLegacyRegisterSuffix(entry.category).toLowerCase()) ??
        (stripLegacyRegisterSuffix(entry.category) || 'Synths');
      const normalized: SimulacrumManifestEntry = {
        ...entry,
        id: rawId,
        category,
        role: (entry.role || 'lead').trim().toLowerCase() || 'lead',
        patchPath: entry.patchPath || `patches/${rawId}.json`,
      };
      byFullId.set(fullId, normalized);
      byManifestId.set(rawId, normalized);
      if (typeof normalized.sha256 === 'string' && normalized.sha256.length === 64) {
        fullIdBySha256.set(normalized.sha256.toLowerCase(), fullId);
      }
      const sim = parseSimulacrumSimilarityFeatures(
        normalized.name,
        normalized.acousticFingerprint,
        normalized.styleVector,
      );
      if (sim) similarityByFullId.set(fullId, sim);
      catSet.add(category);
    }

    const orderedOfficial = OFFICIAL_SIMULACRUM_CATEGORIES.filter((c) => catSet.has(c));
    const extras = [...catSet].filter((c) => !SANDS_CATEGORY_BY_LOWER.has(c.toLowerCase())).sort();
    return {
      manifest,
      byFullId,
      byManifestId,
      fullIdBySha256,
      similarityByFullId,
      categories: [...orderedOfficial, ...extras],
    };
  }

  private loadIndexSync(): CatalogIndex {
    if (this.indexCache) return this.indexCache;
    const manifestPath = path.join(this.basePath, 'preset-manifest.json');
    const raw = fsSync.readFileSync(manifestPath, 'utf8');
    this.indexCache = this.buildIndex(JSON.parse(raw) as SimulacrumPresetManifest);
    return this.indexCache;
  }

  private async loadIndex(): Promise<CatalogIndex> {
    if (this.indexCache) return this.indexCache;
    const manifestPath = path.join(this.basePath, 'preset-manifest.json');
    const raw = await fs.readFile(manifestPath, 'utf8');
    this.indexCache = this.buildIndex(JSON.parse(raw) as SimulacrumPresetManifest);
    return this.indexCache;
  }

  clearCache(): void {
    this.indexCache = null;
    this.patchTextCache.clear();
  }

  private toSummary(
    entry: SimulacrumManifestEntry,
    favs: ReadonlySet<string>,
    hidden: ReadonlySet<string>,
  ): SimulacrumPresetSummary {
    const fullId = `${SIMULACRUM_PRESET_PREFIX}${entry.id}`;
    return {
      id: fullId,
      manifestId: entry.id,
      name: entry.name,
      badgeName: formatSimulacrumPresetBadge(entry.name, entry.category, entry.category),
      category: entry.category,
      role: entry.role,
      patchPath: entry.patchPath || `patches/${entry.id}.json`,
      sha256: (entry.sha256 ?? '').toLowerCase(),
      shuffleEligible: entry.shuffleEligible !== false,
      isUserPreset: false,
      isFavorite: favs.has(fullId),
      isHidden: hidden.has(fullId),
      sourcePresetId: fullId,
    };
  }

  private userRecordToSummary(
    rec: UserSimulacrumPresetRecord,
    favs: ReadonlySet<string>,
    hidden: ReadonlySet<string>,
  ): SimulacrumPresetSummary {
    return {
      id: rec.id,
      manifestId: rec.id,
      name: rec.name,
      badgeName: formatSimulacrumPresetBadge(rec.name, rec.category, rec.category),
      category: rec.category,
      role: rec.role,
      patchPath: '',
      sha256: (rec.sha256 ?? '').toLowerCase(),
      shuffleEligible: true,
      isUserPreset: true,
      isFavorite: favs.has(rec.id),
      isHidden: hidden.has(rec.id),
      sourcePresetId: rec.sourcePresetId,
    };
  }

  normalizePresetId(rawId?: string | null): string | null {
    if (typeof rawId !== 'string') return null;
    const trimmed = rawId.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith(USER_SIMULACRUM_PRESET_PREFIX)) return trimmed;
    if (trimmed.startsWith(SIMULACRUM_PRESET_PREFIX)) return trimmed;
    if (trimmed.startsWith('sim_')) return `${SIMULACRUM_PRESET_PREFIX}${trimmed}`;
    return trimmed;
  }

  unwrapPlayablePresetIdSync(presetId?: string | null): string | null {
    const norm = this.normalizePresetId(presetId);
    if (!norm) return null;
    if (!norm.startsWith(USER_SIMULACRUM_PRESET_PREFIX)) return norm;
    const prefs = this.readPrefsSync();
    const rec = prefs.userPresets.find((u) => u.id === norm);
    return rec ? (this.normalizePresetId(rec.sourcePresetId) ?? rec.sourcePresetId) : null;
  }

  /**
   * Resolves a raw base64 `PatchSpec` state back to its exact `simulacrum:sim_<16-hex>`
   * (or `user-preset:<uuid>`) preset ID by SHA-256 content hash, avoiding collisions
   * across duplicate display names.
   */
  extractPresetIdFromRawStateSync(stateBase64?: string | null): string | null {
    if (typeof stateBase64 !== 'string' || !stateBase64.trim()) return null;
    try {
      const bytes = base64ToUint8Array(stateBase64.trim());
      if (bytes.length === 0) return null;
      // Support Web Lab's `{ format: 'sas-web-synth', version: 1, presetId }` wrapper too
      if (bytes[0] === 0x7b) {
        const head = Buffer.from(bytes.subarray(0, Math.min(256, bytes.length))).toString('utf8');
        if (head.includes('"sas-web-synth"')) {
          const parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as { presetId?: unknown };
          if (typeof parsed.presetId === 'string') return this.normalizePresetId(parsed.presetId);
        }
      }
      const sha = sha256HexSync(bytes);
      const prefs = this.readPrefsSync();
      const userHit = prefs.userPresets.find((u) => u.sha256?.toLowerCase() === sha);
      if (userHit) return userHit.id;
      const idx = this.loadIndexSync();
      return idx.fullIdBySha256.get(sha) ?? null;
    } catch {
      return null;
    }
  }

  /** Returns the `sha256 -> presetId` map for synchronous renderer-side descriptor identification. */
  getSha256ToPresetIdMapSync(): Record<string, string> {
    const idx = this.loadIndexSync();
    const out: Record<string, string> = {};
    for (const [sha, id] of idx.fullIdBySha256.entries()) {
      out[sha] = id;
    }
    for (const rec of this.readPrefsSync().userPresets) {
      if (rec.sha256) out[rec.sha256.toLowerCase()] = rec.id;
    }
    return out;
  }

  async getCategories(): Promise<string[]> {
    const idx = await this.loadIndex();
    return [...idx.categories];
  }

  async getPresetsForCategory(category: string): Promise<string[]> {
    const idx = await this.loadIndex();
    const stripped = stripLegacyRegisterSuffix(category);
    const target = (SANDS_CATEGORY_BY_LOWER.get(stripped.toLowerCase()) ?? stripped).toLowerCase();
    const out: string[] = [];
    for (const entry of idx.byFullId.values()) {
      if (entry.category.toLowerCase() === target) {
        out.push(entry.name);
      }
    }
    return out;
  }

  async listPresets(opts: {
    category?: string | null;
    search?: string | null;
    favoritesOnly?: boolean;
    userOnly?: boolean;
  } = {}): Promise<SimulacrumPresetSummary[]> {
    const idx = await this.loadIndex();
    const prefs = this.readPrefsSync();
    const favs = new Set(prefs.favorites);
    const hidden = new Set(prefs.hidden);

    const userList = prefs.userPresets.map((u) => this.userRecordToSummary(u, favs, hidden));
    const factoryList = opts.userOnly
      ? []
      : [...idx.byFullId.values()].map((e) => this.toSummary(e, favs, hidden));

    let combined = [...userList, ...factoryList];
    if (opts.favoritesOnly) {
      combined = combined.filter((p) => p.isFavorite);
    }
    if (opts.category && opts.category.trim()) {
      const stripped = stripLegacyRegisterSuffix(opts.category);
      const lower = stripped.toLowerCase();
      if (lower === 'my presets') {
        combined = combined.filter((p) => p.isUserPreset);
      } else if (lower === 'favorites') {
        combined = combined.filter((p) => p.isFavorite);
      } else {
        const canonical = (SANDS_CATEGORY_BY_LOWER.get(lower) ?? stripped).toLowerCase();
        combined = combined.filter(
          (p) => p.category.toLowerCase() === canonical || p.role.toLowerCase() === lower,
        );
      }
    }
    if (opts.search && opts.search.trim()) {
      const q = opts.search.trim().toLowerCase();
      combined = combined.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.badgeName.toLowerCase().includes(q) ||
          p.category.toLowerCase().includes(q) ||
          p.id.toLowerCase().includes(q),
      );
    }
    return combined;
  }

  async getPresetSummaryById(presetId: string): Promise<SimulacrumPresetSummary | null> {
    const norm = this.normalizePresetId(presetId);
    if (!norm) return null;
    const prefs = this.readPrefsSync();
    const favs = new Set(prefs.favorites);
    const hidden = new Set(prefs.hidden);
    if (norm.startsWith(USER_SIMULACRUM_PRESET_PREFIX)) {
      const rec = prefs.userPresets.find((u) => u.id === norm);
      return rec ? this.userRecordToSummary(rec, favs, hidden) : null;
    }
    const idx = await this.loadIndex();
    const entry = idx.byFullId.get(norm);
    return entry ? this.toSummary(entry, favs, hidden) : null;
  }

  async loadPresetById(presetId: string): Promise<LoadedSimulacrumPreset | null> {
    const norm = this.normalizePresetId(presetId);
    if (!norm) return null;
    const prefs = this.readPrefsSync();
    const favs = new Set(prefs.favorites);
    const hidden = new Set(prefs.hidden);

    if (norm.startsWith(USER_SIMULACRUM_PRESET_PREFIX)) {
      const rec = prefs.userPresets.find((u) => u.id === norm);
      if (!rec) return null;
      if (typeof rec.patchJson === 'string' && rec.patchJson.trim().startsWith('{')) {
        const bytes = Buffer.from(rec.patchJson, 'utf8');
        const stateBase64 = bytes.toString('base64');
        const sha256 = rec.sha256 ?? sha256HexSync(new Uint8Array(bytes));
        const summary = this.userRecordToSummary({ ...rec, sha256 }, favs, hidden);
        return { ...summary, patchJson: rec.patchJson, stateBase64, state: stateBase64 };
      }
      const baseLoaded = await this.loadPresetById(rec.sourcePresetId);
      if (!baseLoaded) return null;
      const summary = this.userRecordToSummary(rec, favs, hidden);
      return {
        ...summary,
        patchJson: baseLoaded.patchJson,
        stateBase64: baseLoaded.stateBase64,
        state: baseLoaded.stateBase64,
        sha256: baseLoaded.sha256,
      };
    }

    const idx = await this.loadIndex();
    const entry = idx.byFullId.get(norm);
    if (!entry) return null;

    let cached = this.patchTextCache.get(norm);
    if (!cached) {
      const rel = entry.patchPath || `patches/${entry.id}.json`;
      if (rel.startsWith('/') || rel.includes('\\') || rel.includes('..')) {
        throw new Error(`Unsafe Simulacrum patch path: ${rel}`);
      }
      const fullPath = path.join(this.basePath, rel);
      const rawBytes = await fs.readFile(fullPath);
      const actualSha = sha256HexSync(new Uint8Array(rawBytes));
      if (entry.sha256 && entry.sha256.toLowerCase() !== actualSha) {
        throw new Error(`Simulacrum patch integrity check failed for ${rel}`);
      }
      const patchJson = rawBytes.toString('utf8');
      const stateBase64 = rawBytes.toString('base64');
      cached = { patchJson, stateBase64, sha256: actualSha };
      this.patchTextCache.set(norm, cached);
    }

    const summary = this.toSummary(entry, favs, hidden);
    return {
      ...summary,
      sha256: cached.sha256,
      patchJson: cached.patchJson,
      stateBase64: cached.stateBase64,
      state: cached.stateBase64,
    };
  }

  /**
   * Resolves a preset query (preset ID `simulacrum:sim_...` / `sim_...` / `user-preset:...`,
   * badged name `"Temple (Guitars)"`, or raw patch name `"Temple"`) with optional category filter.
   */
  async resolvePresetSelection(
    presetQuery: string,
    categoryInput?: string,
  ): Promise<SimulacrumPresetSelection> {
    let all: SimulacrumPresetSummary[];
    let categories: string[];
    try {
      categories = await this.getCategories();
      all = await this.listPresets({});
    } catch (err: unknown) {
      return { status: 'unavailable', error: err instanceof Error ? err.message : String(err) };
    }

    const trimmed = presetQuery.trim();
    if (!trimmed) return { status: 'not_found', categories };

    // 1. Direct stable ID lookup (`simulacrum:sim_...`, `sim_...`, `user-preset:...`)
    const normId = this.normalizePresetId(trimmed);
    if (
      normId &&
      (normId.startsWith(SIMULACRUM_PRESET_PREFIX) || normId.startsWith(USER_SIMULACRUM_PRESET_PREFIX))
    ) {
      const exactById = all.find((p) => p.id.toLowerCase() === normId.toLowerCase());
      if (exactById) return { status: 'resolved', preset: exactById };
    }

    // 2. Optional category scope (accepting legacy `-Hi`/`-Low` suffixes cleanly)
    let pool = all;
    if (categoryInput && categoryInput.trim()) {
      const strippedCat = stripLegacyRegisterSuffix(categoryInput);
      const canonical =
        categories.find((c) => c.toLowerCase() === strippedCat.toLowerCase()) ?? strippedCat;
      pool = all.filter((p) => p.category.toLowerCase() === canonical.toLowerCase());
      const exactInCat = pool.filter(
        (p) => p.name === trimmed || p.badgeName === trimmed,
      );
      if (exactInCat.length === 1) return { status: 'resolved', preset: exactInCat[0]! };
      if (exactInCat.length > 1) {
        return {
          status: 'ambiguous',
          matches: exactInCat.map((p) => ({
            id: p.id,
            name: p.id,
            badgeName: `${p.badgeName} [${p.id}]`,
            category: p.category,
          })),
        };
      }
      return { status: 'not_found', categories };
    }

    const lower = trimmed.toLowerCase();
    const ciExact = pool.filter(
      (p) => p.name.toLowerCase() === lower || p.badgeName.toLowerCase() === lower,
    );
    if (ciExact.length === 1) return { status: 'resolved', preset: ciExact[0]! };
    if (ciExact.length > 1) {
      const distinctCats = new Set(ciExact.map((p) => p.category.toLowerCase()));
      return {
        status: 'ambiguous',
        matches: ciExact.map((p) => ({
          id: p.id,
          name: distinctCats.size === ciExact.length ? p.name : p.id,
          badgeName: p.badgeName,
          category: p.category,
        })),
      };
    }

    const substr = pool.filter(
      (p) => p.name.toLowerCase().includes(lower) || p.badgeName.toLowerCase().includes(lower),
    );
    if (substr.length === 1) return { status: 'resolved', preset: substr[0]! };
    if (substr.length > 1) {
      return {
        status: 'ambiguous',
        matches: substr.map((p) => ({
          id: p.id,
          name: p.name,
          badgeName: p.badgeName,
          category: p.category,
        })),
      };
    }

    return { status: 'not_found', categories };
  }

  /**
   * Compatibility helper matching `EnginePresetService.getPreset(category, name)`.
   */
  async getPreset(category: string, nameOrId: string): Promise<LoadedSimulacrumPreset | null> {
    const sel = await this.resolvePresetSelection(nameOrId, category);
    if (sel.status === 'resolved') return this.loadPresetById(sel.preset.id);
    // If multiple presets in the same category share a display name, pick the first deterministically
    if (sel.status === 'ambiguous' && sel.matches.length > 0) {
      return this.loadPresetById(sel.matches[0]!.id);
    }
    return null;
  }

  /**
   * Compatibility helper matching `EnginePresetService.getRandomPreset(category, excludeNames)`.
   */
  async getRandomPreset(
    category: string,
    excludeNames?: string | readonly string[],
  ): Promise<LoadedSimulacrumPreset | null> {
    try {
      const excluded = excludeNames
        ? Array.isArray(excludeNames)
          ? excludeNames
          : [excludeNames as string]
        : [];
      return await this.shufflePreset({
        category,
        excludeNames: excluded,
        mode: 'random',
      });
    } catch {
      return null;
    }
  }

  /**
   * Unified Random & Pinned-Anchor Acoustic-Distance (`afp1` + `s12`) Shuffle Similar,
   * matching Web Lab's `shufflePresetForInstrument` 1:1.
   */
  async shufflePreset(opts: {
    pluginId?: string | null;
    role?: string | null;
    currentId?: string | null;
    anchorId?: string | null;
    mode?: 'random' | 'similar';
    excludeNames?: readonly string[];
    category?: string | null;
    description?: string | null;
    currentCategory?: string | null;
    random?: () => number;
  }): Promise<LoadedSimulacrumPreset> {
    const idx = await this.loadIndex();
    const prefs = this.readPrefsSync();
    const hiddenSet = new Set(prefs.hidden);
    const favSet = new Set(prefs.favorites);
    const shuffleMode = opts.mode === 'similar' ? 'similar' : 'random';
    const rng = opts.random ?? Math.random;

    const allEligibleRaw = [...idx.byFullId.entries()]
      .filter(([, e]) => e.shuffleEligible !== false)
      .map(([fullId, e]) => ({ fullId, entry: e }));
    if (allEligibleRaw.length === 0) {
      throw new Error('No Simulacrum presets available in manifest.');
    }
    const allUnhidden = allEligibleRaw.filter((x) => !hiddenSet.has(x.fullId));
    const allEligible = allUnhidden.length > 0 ? allUnhidden : allEligibleRaw;

    const unwrappedCurrent = this.unwrapPlayablePresetIdSync(opts.currentId);
    const unwrappedAnchor = this.unwrapPlayablePresetIdSync(opts.anchorId) ?? unwrappedCurrent;

    const anchorEntry = unwrappedAnchor ? idx.byFullId.get(unwrappedAnchor) : undefined;
    const currentEntry = unwrappedCurrent ? idx.byFullId.get(unwrappedCurrent) : undefined;
    const refEntry = shuffleMode === 'similar' ? (anchorEntry ?? currentEntry) : currentEntry;

    const inferredCurrentCategory =
      stripLegacyRegisterSuffix(opts.currentCategory) || refEntry?.category || null;
    const targetCategory = resolveSimulacrumTargetCategory({
      pluginId: opts.pluginId,
      role: opts.role,
      description: opts.description,
      category: opts.category,
      currentCategory: inferredCurrentCategory,
    });

    let pool = allEligible.filter(
      (x) => x.entry.category.toLowerCase() === targetCategory.toLowerCase(),
    );
    if (pool.length === 0) {
      const roles = new Set(preferredRolesForPanel(opts.pluginId, opts.role));
      pool = allEligible.filter((x) => roles.has(x.entry.role));
    }
    if (pool.length === 0) pool = allEligible;

    const others = pool.filter(
      (x) =>
        x.fullId !== unwrappedCurrent &&
        (shuffleMode !== 'similar' || x.fullId !== unwrappedAnchor),
    );
    const candidateBase = others.length > 0 ? others : pool;
    if (others.length === 0 && pool.length <= 1) {
      throw new Error('There is no other sound of this kind to change to.');
    }

    const excluded = new Set(
      (opts.excludeNames ?? [])
        .filter((n): n is string => typeof n === 'string' && n.length > 0)
        .map((n) => n.replace(/-(?:Low|Hi|Mid)\)$/i, ')')),
    );
    const choices = candidateBase.filter(({ fullId, entry }) => {
      const badged = formatSimulacrumPresetBadge(entry.name, targetCategory, entry.category);
      return !excluded.has(entry.name) && !excluded.has(badged) && !excluded.has(fullId);
    });
    if (choices.length === 0) {
      throw new Error('No presets available: every sound of this kind was tried.');
    }

    let picked: { fullId: string; entry: SimulacrumManifestEntry };
    if (shuffleMode === 'similar') {
      const anchorFeat = unwrappedAnchor ? idx.similarityByFullId.get(unwrappedAnchor) : undefined;
      if (anchorFeat) {
        const distinctCousins: Array<{ item: { fullId: string; entry: SimulacrumManifestEntry }; dist: number }> = [];
        const closeClonesOrUnindexed: Array<{ item: { fullId: string; entry: SimulacrumManifestEntry }; dist: number }> = [];
        for (const item of choices) {
          const candFeat = idx.similarityByFullId.get(item.fullId);
          if (!candFeat) {
            closeClonesOrUnindexed.push({ item, dist: 999 });
            continue;
          }
          const { total, erbRmsd } = computeSimulacrumAcousticDistance(anchorFeat, candFeat);
          if (candFeat.normalizedStem !== anchorFeat.normalizedStem && erbRmsd >= 0.45) {
            distinctCousins.push({ item, dist: total });
          } else {
            closeClonesOrUnindexed.push({ item, dist: total + 50 });
          }
        }
        distinctCousins.sort((a, b) => a.dist - b.dist);
        closeClonesOrUnindexed.sort((a, b) => a.dist - b.dist);
        picked = (distinctCousins[0] ?? closeClonesOrUnindexed[0])!.item;
      } else {
        picked = choices[0]!;
      }
    } else {
      picked = choices[Math.min(choices.length - 1, Math.max(0, Math.floor(rng() * choices.length)))]!;
    }

    const loaded = await this.loadPresetById(picked.fullId);
    if (!loaded) {
      throw new Error(`Failed to load Simulacrum patch for ${picked.fullId}`);
    }
    const displayCategory =
      loaded.category.toLowerCase() === targetCategory.toLowerCase() ? targetCategory : loaded.category;
    const badgeName = formatSimulacrumPresetBadge(loaded.name, displayCategory, loaded.category);
    return {
      ...loaded,
      category: displayCategory,
      badgeName,
      isFavorite: favSet.has(loaded.id),
      isHidden: hiddenSet.has(loaded.id),
    };
  }

  // -------------------------------------------------------------------------
  // Persistent Cross-Project Favorites, Hide from Shuffle, & User Preset CRUD
  // -------------------------------------------------------------------------

  isFavorite(presetId?: string | null): boolean {
    const norm = this.normalizePresetId(presetId);
    if (!norm) return false;
    return this.readPrefsSync().favorites.includes(norm);
  }

  setFavorite(presetId: string, favorite: boolean): boolean {
    const norm = this.normalizePresetId(presetId);
    if (!norm) throw new Error('presetId is required');
    const prefs = this.readPrefsSync();
    const set = new Set(prefs.favorites);
    if (favorite) set.add(norm);
    else set.delete(norm);
    prefs.favorites = [...set];
    this.writePrefsSync(prefs);
    return favorite;
  }

  toggleFavorite(presetId: string): boolean {
    const norm = this.normalizePresetId(presetId);
    if (!norm) throw new Error('presetId is required');
    return this.setFavorite(norm, !this.isFavorite(norm));
  }

  listFavoriteIds(): string[] {
    return [...this.readPrefsSync().favorites];
  }

  async listFavoriteSummaries(): Promise<
    Array<{
      presetId: string;
      label: string;
      category: string;
      role: string;
      descriptor: { state: string; stateType: 'raw'; instrumentId: string };
    }>
  > {
    const ids = this.listFavoriteIds();
    const out: Array<{
      presetId: string;
      label: string;
      category: string;
      role: string;
      descriptor: { state: string; stateType: 'raw'; instrumentId: string };
    }> = [];
    for (const id of ids) {
      const loaded = await this.loadPresetById(id).catch(() => null);
      if (!loaded) continue;
      out.push({
        presetId: loaded.id,
        label: loaded.badgeName,
        category: loaded.category,
        role: loaded.role,
        descriptor: {
          state: loaded.stateBase64,
          stateType: 'raw',
          instrumentId: 'internal:simulacrum',
        },
      });
    }
    return out;
  }

  isHidden(presetId?: string | null): boolean {
    const norm = this.normalizePresetId(presetId);
    if (!norm) return false;
    return this.readPrefsSync().hidden.includes(norm);
  }

  setHidden(presetId: string, hidden: boolean): boolean {
    const norm = this.normalizePresetId(presetId);
    if (!norm) throw new Error('presetId is required');
    const prefs = this.readPrefsSync();
    const set = new Set(prefs.hidden);
    if (hidden) set.add(norm);
    else set.delete(norm);
    prefs.hidden = [...set];
    this.writePrefsSync(prefs);
    return hidden;
  }

  toggleHidden(presetId: string): boolean {
    const norm = this.normalizePresetId(presetId);
    if (!norm) throw new Error('presetId is required');
    return this.setHidden(norm, !this.isHidden(norm));
  }

  listHiddenIds(): string[] {
    return [...this.readPrefsSync().hidden];
  }

  clearHidden(): void {
    const prefs = this.readPrefsSync();
    prefs.hidden = [];
    this.writePrefsSync(prefs);
  }

  listUserPresets(): UserSimulacrumPresetRecord[] {
    return [...this.readPrefsSync().userPresets];
  }

  async saveUserPreset(input: {
    name: string;
    sourcePresetId: string;
    category?: string;
    role?: string;
    patchJson?: string;
  }): Promise<UserSimulacrumPresetRecord> {
    const trimmedName = (input.name ?? '').trim();
    if (!trimmedName) throw new Error('Preset name cannot be empty.');
    const unwrappedSource = this.unwrapPlayablePresetIdSync(input.sourcePresetId);
    const baseSummary = unwrappedSource ? await this.getPresetSummaryById(unwrappedSource) : null;
    if (!baseSummary && !input.patchJson) {
      throw new Error(`Cannot save preset: unknown source preset "${input.sourcePresetId}".`);
    }
    const rawCat = stripLegacyRegisterSuffix(input.category);
    const category =
      (rawCat ? SANDS_CATEGORY_BY_LOWER.get(rawCat.toLowerCase()) ?? rawCat : '') || 'My Presets';
    const role = (input.role ?? '').trim().toLowerCase() || baseSummary?.role || 'lead';
    const now = new Date().toISOString();
    let patchJson: string | undefined;
    let sha256: string | undefined;
    if (typeof input.patchJson === 'string' && input.patchJson.trim()) {
      JSON.parse(input.patchJson); // Validate JSON syntax before persisting
      patchJson = input.patchJson;
      sha256 = sha256HexSync(new Uint8Array(Buffer.from(patchJson, 'utf8')));
    }
    const record: UserSimulacrumPresetRecord = {
      id: `${USER_SIMULACRUM_PRESET_PREFIX}${randomUUID()}`,
      name: trimmedName,
      category,
      role,
      sourcePresetId: baseSummary?.sourcePresetId ?? (unwrappedSource || `${SIMULACRUM_PRESET_PREFIX}custom`),
      ...(patchJson ? { patchJson, sha256 } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const prefs = this.readPrefsSync();
    prefs.userPresets = [...prefs.userPresets, record];
    this.writePrefsSync(prefs);
    return record;
  }

  renameUserPreset(
    presetId: string,
    updates: { name?: string; category?: string },
  ): UserSimulacrumPresetRecord {
    const norm = this.normalizePresetId(presetId);
    const prefs = this.readPrefsSync();
    const idx = prefs.userPresets.findIndex((p) => p.id === norm);
    if (idx < 0) throw new Error(`User preset not found: ${presetId}`);
    const existing = prefs.userPresets[idx]!;
    const nextName = updates.name !== undefined ? updates.name.trim() : existing.name;
    if (!nextName) throw new Error('Preset name cannot be empty.');
    const rawCat = updates.category !== undefined ? stripLegacyRegisterSuffix(updates.category) : undefined;
    const nextCategory =
      rawCat !== undefined
        ? (rawCat ? SANDS_CATEGORY_BY_LOWER.get(rawCat.toLowerCase()) ?? rawCat : 'My Presets')
        : existing.category;
    const updated: UserSimulacrumPresetRecord = {
      ...existing,
      name: nextName,
      category: nextCategory,
      updatedAt: new Date().toISOString(),
    };
    prefs.userPresets[idx] = updated;
    this.writePrefsSync(prefs);
    return updated;
  }

  deleteUserPreset(presetId: string): boolean {
    const norm = this.normalizePresetId(presetId);
    const prefs = this.readPrefsSync();
    const filtered = prefs.userPresets.filter((p) => p.id !== norm);
    if (filtered.length === prefs.userPresets.length) return false;
    prefs.userPresets = filtered;
    prefs.favorites = prefs.favorites.filter((id) => id !== norm);
    prefs.hidden = prefs.hidden.filter((id) => id !== norm);
    this.writePrefsSync(prefs);
    return true;
  }
}

export const simulacrumPresetService = new SimulacrumPresetService();
export default simulacrumPresetService;
