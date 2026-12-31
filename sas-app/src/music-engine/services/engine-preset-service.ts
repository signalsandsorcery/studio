/**
 * The legacy engine Preset Service
 *
 * Loads Surge XT presets from pre-extracted JSON files.
 * These JSON files are extracted from
 * Signals and Sorcery .sas project files (the legacy engine format).
 *
 * The preset state is in base64-encoded XML format that can be passed
 * directly to sas-audio-engine's plugin.setState() method.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { getConsistentUserDataPath } from '../../shared/paths';

/**
 * Manifest structure from manifest.json
 */
interface EnginePresetManifest {
  plugin: string;
  version: string;
  presets: Array<{
    name: string;
    category: string;
  }>;
}

/**
 * Category JSON structure - maps preset names to base64 states
 */
type CategoryPresets = Record<string, string>;

/**
 * Information about a loaded preset
 */
export interface EnginePresetInfo {
  name: string;
  category: string;
  state: string; // Base64-encoded XML state for sas-audio-engine
}

/**
 * Base path for the legacy engine presets (extracted JSON files)
 * These files are extracted from Waveform projects
 * and installed by EnginePresetInstallerService on app startup.
 */
export const ENGINE_PRESET_BASE_PATH = path.join(
  getConsistentUserDataPath(),
  'presets',
  'SurgeXT'
);

/**
 * EnginePresetService - loads presets from extracted JSON files
 */
export class EnginePresetService {
  private manifestCache: EnginePresetManifest | null = null;
  private categoryCache: Map<string, CategoryPresets> = new Map();
  private cacheTimestamp: number = 0;
  private readonly cacheTtlMs = 5 * 60 * 1000; // 5 minutes

  constructor(private basePath: string = ENGINE_PRESET_BASE_PATH) {}

  /**
   * Load the manifest file
   */
  private async loadManifest(): Promise<EnginePresetManifest> {
    const now = Date.now();

    // Return cached manifest if still valid
    if (this.manifestCache && now - this.cacheTimestamp < this.cacheTtlMs) {
      return this.manifestCache;
    }

    try {
      const manifestPath = path.join(this.basePath, 'manifest.json');
      const content = await fs.readFile(manifestPath, 'utf-8');
      this.manifestCache = JSON.parse(content) as EnginePresetManifest;
      this.cacheTimestamp = now;

      console.log(
        `[EnginePresetService] Loaded manifest with ${this.manifestCache.presets.length} presets`
      );

      return this.manifestCache;
    } catch (error) {
      console.error('[EnginePresetService] Failed to load manifest:', error);
      throw new Error(`Failed to load preset manifest: ${error}`);
    }
  }

  /**
   * Normalize category name to match manifest format (e.g., 'basses-low' -> 'Basses-Low')
   */
  private normalizeCategoryName(category: string): string {
    // Split by hyphen, capitalize each part, rejoin
    return category
      .split('-')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
      .join('-');
  }

  /**
   * The category file's actual path. The request is normalized ('fx-hi' -> 'Fx-Hi.json'), but the shipped files keep
   * their own spelling (FX-Hi.json), so the name is matched case-insensitively against the directory listing. That
   * works on case-sensitive filesystems (Linux, case-sensitive APFS) and resolves to the same file elsewhere; two
   * names that differ only by case are refused as ambiguous.
   */
  private async resolveCategoryPath(fileName: string): Promise<string> {
    const foldedName = fileName.toLowerCase();
    const entries = await fs.readdir(this.basePath, { withFileTypes: true });
    const matches = entries.filter((entry) => entry.name.toLowerCase() === foldedName);
    if (matches.length > 1) {
      throw new Error(`Ambiguous preset category filename: ${fileName}`);
    }

    const [entry] = matches;
    if (!entry) {
      throw new Error(`Preset category file not found: ${fileName}`);
    }
    if (!entry.isFile()) {
      throw new Error(`Preset category path is not a regular file: ${entry.name}`);
    }
    return path.join(this.basePath, entry.name);
  }

  /**
   * Load a category's preset data (case-insensitive)
   */
  private async loadCategory(category: string): Promise<CategoryPresets> {
    const normalizedCategory = this.normalizeCategoryName(category);
    const fileName = `${normalizedCategory}.json`;

    try {
      // Check the file's actual spelling before returning cached category data.
      const categoryPath = await this.resolveCategoryPath(fileName);
      const cached = this.categoryCache.get(categoryPath);
      if (cached !== undefined) {
        return cached;
      }

      const content = await fs.readFile(categoryPath, 'utf-8');
      const presets = JSON.parse(content) as CategoryPresets;

      this.categoryCache.set(categoryPath, presets);

      console.log(
        `[EnginePresetService] Loaded category ${normalizedCategory} with ${Object.keys(presets).length} presets`
      );

      return presets;
    } catch (error) {
      console.error(`[EnginePresetService] Failed to load category ${normalizedCategory}:`, error);
      throw new Error(`Failed to load category ${normalizedCategory}: ${error}`);
    }
  }

  /**
   * Get all available categories
   */
  async getCategories(): Promise<string[]> {
    const manifest = await this.loadManifest();
    const categories = new Set(manifest.presets.map((p) => p.category));
    return Array.from(categories);
  }

  /**
   * Get all presets in a category (case-insensitive)
   */
  async getPresetsForCategory(category: string): Promise<string[]> {
    const manifest = await this.loadManifest();
    const normalizedCategory = this.normalizeCategoryName(category);
    return manifest.presets
      .filter((p) => p.category.toLowerCase() === normalizedCategory.toLowerCase())
      .map((p) => p.name);
  }

  /**
   * Get a specific preset by category and name
   */
  async getPreset(category: string, name: string): Promise<EnginePresetInfo | null> {
    try {
      const categoryData = await this.loadCategory(category);
      const state = categoryData[name];

      if (!state) {
        console.warn(`[EnginePresetService] Preset not found: ${name} in ${category}`);
        return null;
      }

      return {
        name,
        category,
        state,
      };
    } catch (error) {
      console.error(`[EnginePresetService] Error getting preset:`, error);
      return null;
    }
  }

  /**
   * Get a random preset from a category.
   * When `category` is an unsplit base category (e.g. `'basses'` or `'Basses'`) and the on-disk
   * manifest still uses legacy `-Hi` / `-Low` bucket files, pools all matching register buckets
   * uniformly and returns the preset under the clean merged category name.
   */
  async getRandomPreset(
    category: string,
    excludeNames?: string | string[]
  ): Promise<EnginePresetInfo | null> {
    try {
      const exactNames = await this.getPresetsForCategory(category);
      let entries: Array<{ bucket: string; name: string; returnCategory: string }> = exactNames.map(
        (name) => ({ bucket: category, name, returnCategory: category })
      );

      if (entries.length === 0) {
        const asked = category.trim().toLowerCase().replace(/-(hi|low?|mid)$/i, '');
        if (asked) {
          const manifest = await this.loadManifest();
          const mergedCategory =
            asked === 'fx'
              ? 'FX'
              : asked.charAt(0).toUpperCase() + asked.slice(1);
          entries = manifest.presets
            .filter((p) => {
              const lower = p.category.toLowerCase();
              if (lower === asked) return true;
              const m = /^(.+)-(hi|low?|mid)$/i.exec(p.category);
              return m ? m[1].toLowerCase() === asked : false;
            })
            .map((p) => ({ bucket: p.category, name: p.name, returnCategory: mergedCategory }));
        }
      }

      if (entries.length === 0) {
        console.warn(`[EnginePresetService] No presets found in category: ${category}`);
        return null;
      }

      // Filter out excluded presets if specified
      const excludeSet = excludeNames
        ? new Set(Array.isArray(excludeNames) ? excludeNames : [excludeNames])
        : null;
      const availableEntries = excludeSet
        ? entries.filter((e) => !excludeSet.has(e.name))
        : entries;

      const pool = availableEntries.length > 0 ? availableEntries : entries;
      if (availableEntries.length === 0) {
        console.warn(
          `[EnginePresetService] All presets excluded, using original list`
        );
      }

      const selected = pool[Math.floor(Math.random() * pool.length)];

      console.log(
        `[EnginePresetService] Selected random preset: ${selected.name} from ${selected.returnCategory}`
      );

      const loaded = await this.getPreset(selected.bucket, selected.name);
      return loaded ? { ...loaded, category: selected.returnCategory } : null;
    } catch (error) {
      console.error(`[EnginePresetService] Error getting random preset:`, error);
      return null;
    }
  }

  /**
   * Clear the cache
   */
  clearCache(): void {
    this.manifestCache = null;
    this.categoryCache.clear();
    this.cacheTimestamp = 0;
  }

  /**
   * Check if preset files are properly set up
   */
  async verifySetup(): Promise<{ valid: boolean; missing: string[]; details: string }> {
    try {
      const manifest = await this.loadManifest();
      const categories = await this.getCategories();

      // Check if we have any presets
      if (manifest.presets.length === 0) {
        return {
          valid: false,
          missing: ['presets'],
          details: 'No presets found in manifest',
        };
      }

      // Verify each category file exists
      const missing: string[] = [];
      for (const category of categories) {
        try {
          await this.loadCategory(category);
        } catch {
          missing.push(`${category}.json`);
        }
      }

      return {
        valid: missing.length === 0,
        missing,
        details: `Found ${manifest.presets.length} presets in ${categories.length} categories`,
      };
    } catch (error) {
      return {
        valid: false,
        missing: ['manifest.json'],
        details: `Failed to verify setup: ${error}`,
      };
    }
  }

  /**
   * Get statistics about available presets
   */
  async getStats(): Promise<Record<string, number>> {
    const manifest = await this.loadManifest();
    const stats: Record<string, number> = {};

    for (const preset of manifest.presets) {
      stats[preset.category] = (stats[preset.category] || 0) + 1;
    }

    return stats;
  }
}

// Export singleton instance
export const enginePresetService = new EnginePresetService();

// Also export as default for ES module compatibility
export default enginePresetService;
