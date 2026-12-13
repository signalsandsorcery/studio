/**
 * RfxChain Preset Service for MCP Server
 * Dynamically reads preset categories from manifest system
 * Supports multiple synthesizers with their own preset collections
 */

import * as fs from 'fs';
import * as path from 'path';
import { getConsistentUserDataPath, presetsDirUnder } from '../shared/paths';

interface ConfigEntry {
  id: string;
  plugin_name: string;
  plugin_format: string;
  plugin_version: string;
  plugin_vendor: string;
  folder: string;
  count: number;
  class: string;
}

interface PluginManifest {
  plugin_name: string;
  plugin_format: string;
  plugin_version: string;
  plugin_vendor: string;
  bundle_id: string;
  class: string;
  folder: string;
  count: number;
  category_counts: Record<string, number>;
  presets: PresetInfo[];
}

interface PresetInfo {
  plugin_identity: string;
  class: string;
  category: string;
  category_display: string;
  preset_name: string;
  rfxchain_path: string;
  tags: string[];
  range?: { min: number; max: number };
  gain_db?: number;
  silent: boolean;
}

interface PluginWithCategories {
  plugin_id: string;
  plugin_name: string;
  categories: string[];
}

export class RfxChainPresetService {
  // Base directory for preset map - configurable via environment variable
  private readonly presetMapDir: string;

  // Cache for available categories and presets
  private pluginPresetsCache: Map<string, Map<string, string[]>> | null = null; // plugin_id -> category -> preset_paths
  private mergedCategoryCache: Map<string, string[]> | null = null; // merged categories across all plugins
  private presetsFullCache: Map<string, Array<{ preset_name: string; tags: string[]; rfxchain_path: string }>> | null = null; // category -> full preset objects
  private fxPresetsCache: Map<string, Array<{ preset_name: string; tags: string[]; rfxchain_path: string }>> | null = null; // FX category -> full preset objects
  private lastCacheTime: number = 0;
  private readonly cacheTimeout = 60000; // 1 minute cache

  constructor(baseDir?: string) {
    // Use provided baseDir, or environment variable, or the app's presets folder under userData (#591)
    const configuredDir = baseDir || process.env.PRESET_MAP_BASE_DIR || presetsDirUnder(getConsistentUserDataPath());
    this.presetMapDir = path.join(configuredDir, 'SAS_Preset_Map');
    console.log(`[RfxChainPresetService] Using preset map directory: ${this.presetMapDir}`);
  }

  /**
   * Load the top-level config file
   */
  private loadConfig(): ConfigEntry[] {
    try {
      const configPath = path.join(this.presetMapDir, 'config.json');
      const content = fs.readFileSync(configPath, 'utf-8');
      return JSON.parse(content);
    } catch (error) {
      console.error(`[RfxChainPresetService] Failed to load config:`, error);
      return [];
    }
  }

  /**
   * Load manifest for a specific plugin
   */
  private loadPluginManifest(pluginFolder: string): PluginManifest | null {
    try {
      const manifestPath = path.join(pluginFolder, 'manifest.json');
      let content = fs.readFileSync(manifestPath, 'utf-8');

      // Fix invalid JSON: -inf is not valid JSON, replace with null or -999
      // Handle various forms: -inf, +inf, inf (with/without quotes)
      content = content.replace(/:\s*"-inf"/gi, ':null');  // Quoted -inf
      content = content.replace(/:\s*"\+?inf"/gi, ':null'); // Quoted +inf or inf
      content = content.replace(/:\s*-inf\b/gi, ':null');   // Unquoted -inf
      content = content.replace(/:\s*\+?inf\b/gi, ':null'); // Unquoted +inf or inf

      // Remove control characters (ASCII 0-31 except newline/tab) from JSON strings
      // These can appear in preset names and break JSON parsing
      // eslint-disable-next-line no-control-regex -- Intentionally matching control characters to strip them from malformed JSON
      content = content.replace(/[\x00-\x08\x0B-\x0C\x0E-\x1F]/g, '');

      return JSON.parse(content);
    } catch (error) {
      console.error(`[RfxChainPresetService] Failed to load plugin manifest from ${pluginFolder}:`, error);
      return null;
    }
  }

  /**
   * Scan all plugins and their categories
   * Scans directory structure directly instead of relying on config.json
   */
  private scanAllPlugins(): Map<string, Map<string, string[]>> {
    const allPlugins = new Map<string, Map<string, string[]>>();

    // Scan Synths, Drums, and FX directories (matching Lua export script logic)
    const classDirectories = ['Synths', 'Drums'];

    for (const classDir of classDirectories) {
      const classDirPath = path.join(this.presetMapDir, classDir);

      if (!fs.existsSync(classDirPath)) {
        console.log(`[RfxChainPresetService] Directory not found: ${classDirPath}`);
        continue;
      }

      // Read all subdirectories (each is a plugin bundle)
      const entries = fs.readdirSync(classDirPath, { withFileTypes: true });

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.')) continue; // Skip .DS_Store etc

        const bundleDir = path.join(classDirPath, entry.name);
        const manifest = this.loadPluginManifest(bundleDir);

        if (!manifest) {
          console.warn(`[RfxChainPresetService] No manifest found in ${bundleDir}`);
          continue;
        }

        const pluginCategories = new Map<string, string[]>();

        // Group presets by category
        for (const preset of manifest.presets) {
          if (!pluginCategories.has(preset.category)) {
            pluginCategories.set(preset.category, []);
          }
          pluginCategories.get(preset.category)!.push(preset.rfxchain_path);
        }

        allPlugins.set(manifest.bundle_id || entry.name, pluginCategories);
        console.error(`[RfxChainPresetService] Loaded ${manifest.plugin_name} (${classDir}) with ${pluginCategories.size} categories and ${manifest.presets.length} presets`);
      }
    }

    return allPlugins;
  }

  /**
   * Get plugin presets with cache
   */
  private getPluginPresets(): Map<string, Map<string, string[]>> {
    const now = Date.now();
    if (!this.pluginPresetsCache || (now - this.lastCacheTime) > this.cacheTimeout) {
      this.pluginPresetsCache = this.scanAllPlugins();
      this.mergedCategoryCache = this.mergeCategoriesAcrossPlugins(this.pluginPresetsCache);
      this.lastCacheTime = now;
    }
    return this.pluginPresetsCache;
  }

  /**
   * Merge categories across all plugins for backward compatibility
   */
  private mergeCategoriesAcrossPlugins(pluginPresets: Map<string, Map<string, string[]>>): Map<string, string[]> {
    const merged = new Map<string, string[]>();

    for (const [, categories] of pluginPresets.entries()) {
      for (const [category, presets] of categories.entries()) {
        const existing = merged.get(category) || [];
        merged.set(category, [...existing, ...presets]);
      }
    }

    console.error(`[RfxChainPresetService] Merged ${merged.size} unique categories across all plugins`);
    return merged;
  }

  /**
   * Get merged categories with cache (backward compatible)
   */
  private getMergedCategories(): Map<string, string[]> {
    const now = Date.now();
    if (!this.mergedCategoryCache || (now - this.lastCacheTime) > this.cacheTimeout) {
      this.pluginPresetsCache = this.scanAllPlugins();
      this.mergedCategoryCache = this.mergeCategoriesAcrossPlugins(this.pluginPresetsCache);
      this.lastCacheTime = now;
    }
    return this.mergedCategoryCache;
  }

  /**
   * Get a random RfxChain file path for a given preset category
   * This searches across ALL plugins
   */
  getRfxChainPath(category: string): string | null {
    console.error(`[RfxChainPresetService] Looking up RfxChain for category: ${category}`);

    const categories = this.getMergedCategories();
    let presets = categories.get(category);

    // Try variations if exact match not found
    if (!presets) {
      // Try without 's' (e.g., "Basses" -> "Bass")
      if (category.endsWith('s')) {
        const singular = category.slice(0, -1);
        presets = categories.get(singular);
      }

      // Try with 's' (e.g., "Bass" -> "Basses")
      if (!presets) {
        const plural = category + 's';
        presets = categories.get(plural);
      }

      // Try case-insensitive match
      if (!presets) {
        const lowerCategory = category.toLowerCase();
        for (const [key, value] of categories.entries()) {
          if (key.toLowerCase() === lowerCategory) {
            presets = value;
            break;
          }
        }
      }
    }

    if (!presets || presets.length === 0) {
      // Fallback to a default category if available
      const fallbackCategories = ['Keys', 'Pads', 'Synths'];
      for (const fallback of fallbackCategories) {
        presets = categories.get(fallback);
        if (presets && presets.length > 0) {
          console.error(`[RfxChainPresetService] No mapping for category "${category}", using ${fallback} as fallback`);
          break;
        }
      }
    }

    if (!presets || presets.length === 0) {
      console.error(`[RfxChainPresetService] No presets found for category "${category}" and no fallback available`);
      return null;
    }

    // Select a random preset from the category
    const randomIndex = Math.floor(Math.random() * presets.length);
    const selectedPreset = presets[randomIndex];

    console.error(`[RfxChainPresetService] Selected preset ${randomIndex + 1}/${presets.length} from ${category}: ${path.basename(selectedPreset)}`);

    // Return absolute path by joining with presetMapDir
    // The manifest stores relative paths like "Synths/SurgeXT-{version}/Basses-low/Preset.RfxChain"
    const absolutePath = path.join(this.presetMapDir, selectedPreset);
    return absolutePath;
  }

  /**
   * Get all available categories across all plugins
   */
  getAvailableCategories(): string[] {
    const categories = this.getMergedCategories();
    return Array.from(categories.keys()).sort();
  }

  /**
   * Get available plugins with their categories
   */
  getAvailablePlugins(): PluginWithCategories[] {
    const pluginPresets = this.getPluginPresets();
    const config = this.loadConfig();
    const result: PluginWithCategories[] = [];

    for (const [pluginId, categories] of pluginPresets.entries()) {
      const pluginInfo = config.find(c => c.id === pluginId);
      if (pluginInfo) {
        result.push({
          plugin_id: pluginId,
          plugin_name: pluginInfo.plugin_name,
          categories: Array.from(categories.keys()).sort()
        });
      }
    }

    return result;
  }

  /**
   * Get presets for a specific plugin and category
   */
  getPluginCategoryPresets(pluginId: string, category: string): string[] {
    const pluginPresets = this.getPluginPresets();
    const plugin = pluginPresets.get(pluginId);

    if (!plugin) {
      console.error(`[RfxChainPresetService] Plugin ${pluginId} not found`);
      return [];
    }

    const presets = plugin.get(category);
    if (!presets) {
      console.error(`[RfxChainPresetService] Category ${category} not found in plugin ${pluginId}`);
      return [];
    }

    return presets;
  }

  /**
   * Get a random preset from a specific plugin and category
   */
  getRandomPluginPreset(pluginId: string, category: string): string | null {
    const presets = this.getPluginCategoryPresets(pluginId, category);

    if (presets.length === 0) {
      return null;
    }

    const randomIndex = Math.floor(Math.random() * presets.length);
    const selectedPreset = presets[randomIndex];

    console.error(`[RfxChainPresetService] Selected ${path.basename(selectedPreset)} from ${pluginId}/${category}`);
    return selectedPreset;
  }

  /**
   * Get all unique categories across all plugins (for LLM selection)
   * Uses caching to avoid expensive file system scans on every call
   */
  getAllUniqueCategories(): string[] {
    // Check cache first
    const now = Date.now();
    if (this.mergedCategoryCache && (now - this.lastCacheTime) < this.cacheTimeout) {
      const cachedCategories = Array.from(this.mergedCategoryCache.keys()).sort();
      console.log(`[RfxChainPresetService] ⚡ Returning cached categories (${cachedCategories.length} categories, cache age: ${Math.round((now - this.lastCacheTime) / 1000)}s)`);
      return cachedCategories;
    }

    // Cache miss or expired - scan file system
    console.log(`[RfxChainPresetService] 🔍 Cache ${this.mergedCategoryCache ? 'expired' : 'empty'}, scanning file system for categories...`);
    const scanStart = Date.now();

    const uniqueCategories = new Set<string>();

    // Scan Synths and Drums directories
    const classDirectories = ['Synths', 'Drums'];

    for (const classDir of classDirectories) {
      const classDirPath = path.join(this.presetMapDir, classDir);

      if (!fs.existsSync(classDirPath)) continue;

      const entries = fs.readdirSync(classDirPath, { withFileTypes: true });

      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;

        const bundleDir = path.join(classDirPath, entry.name);
        const manifest = this.loadPluginManifest(bundleDir);

        if (!manifest) continue;

        // Collect unique categories from this plugin
        for (const preset of manifest.presets) {
          uniqueCategories.add(preset.category);
        }
      }
    }

    const sortedCategories = Array.from(uniqueCategories).sort();

    // Update cache
    this.mergedCategoryCache = new Map(sortedCategories.map(c => [c, []]));
    this.lastCacheTime = now;

    const scanDuration = Date.now() - scanStart;
    console.log(`[RfxChainPresetService] ✅ Found ${sortedCategories.length} unique categories in ${scanDuration}ms (cached for ${this.cacheTimeout / 1000}s)`);

    return sortedCategories;
  }

  /**
   * Get a random drum preset for General MIDI generation
   */
  getRandomDrumPreset(): string | null {
    const config = this.loadConfig();
    const drumPlugins = config.filter(entry => entry.class === 'Drums');

    if (drumPlugins.length === 0) {
      console.error('[RfxChainPresetService] No drum plugins available');
      return null;
    }

    const pluginPresets = this.getPluginPresets();
    const allDrumPresets: string[] = [];

    // Collect all drum presets
    for (const drumPlugin of drumPlugins) {
      const categories = pluginPresets.get(drumPlugin.id);
      if (categories) {
        for (const presets of categories.values()) {
          allDrumPresets.push(...presets);
        }
      }
    }

    if (allDrumPresets.length === 0) {
      console.error('[RfxChainPresetService] No drum presets found');
      return null;
    }

    // Select a random drum preset
    const randomIndex = Math.floor(Math.random() * allDrumPresets.length);
    const selectedPreset = allDrumPresets[randomIndex];

    console.error(`[RfxChainPresetService] Selected drum preset: ${path.basename(selectedPreset)}`);
    return selectedPreset;
  }

  /**
   * Get available drum plugins
   */
  getDrumPlugins(): PluginWithCategories[] {
    const config = this.loadConfig();
    const pluginPresets = this.getPluginPresets();
    const result: PluginWithCategories[] = [];

    const drumPlugins = config.filter(entry => entry.class === 'Drums');

    for (const plugin of drumPlugins) {
      const categories = pluginPresets.get(plugin.id);
      if (categories) {
        result.push({
          plugin_id: plugin.id,
          plugin_name: plugin.plugin_name,
          categories: Array.from(categories.keys()).sort()
        });
      }
    }

    return result;
  }

  /**
   * Get available synth plugins (excluding drums)
   */
  getSynthPlugins(): PluginWithCategories[] {
    const config = this.loadConfig();
    const pluginPresets = this.getPluginPresets();
    const result: PluginWithCategories[] = [];

    const synthPlugins = config.filter(entry => entry.class === 'Synths');

    for (const plugin of synthPlugins) {
      const categories = pluginPresets.get(plugin.id);
      if (categories) {
        result.push({
          plugin_id: plugin.id,
          plugin_name: plugin.plugin_name,
          categories: Array.from(categories.keys()).sort()
        });
      }
    }

    return result;
  }

  /**
   * Get all presets for a specific category with their tags
   * Used by LLM preset selector to choose specific presets within a category
   * Uses caching to avoid expensive file system scans on every call
   */
  getPresetsForCategory(category: string): Array<{ preset_name: string; tags: string[]; rfxchain_path: string }> {
    // Check cache first
    const now = Date.now();
    const cacheValid = this.presetsFullCache && (now - this.lastCacheTime) < this.cacheTimeout;

    if (cacheValid && this.presetsFullCache!.has(category)) {
      console.log(`[RfxChainPresetService] ⚡ Cache hit for category "${category}" (${this.presetsFullCache!.get(category)!.length} presets)`);
      return this.presetsFullCache!.get(category)!;
    }

    // Cache miss or expired - scan and rebuild entire cache
    if (!cacheValid) {
      console.log(`[RfxChainPresetService] 🔍 Cache ${this.presetsFullCache ? 'expired' : 'empty'}, scanning file system for all presets...`);
      const scanStart = Date.now();
      this.presetsFullCache = this.buildPresetsCache();
      this.lastCacheTime = now;
      const scanDuration = Date.now() - scanStart;
      console.log(`[RfxChainPresetService] ✅ Cached ${this.presetsFullCache.size} categories with presets in ${scanDuration}ms`);
    }

    return this.presetsFullCache!.get(category) || [];
  }

  /**
   * Build full presets cache by scanning all manifests
   */
  private buildPresetsCache(): Map<string, Array<{ preset_name: string; tags: string[]; rfxchain_path: string }>> {
    const cache = new Map<string, Array<{ preset_name: string; tags: string[]; rfxchain_path: string }>>();

    const classDirectories = ['Synths', 'Drums'];

    for (const classDir of classDirectories) {
      const classDirPath = path.join(this.presetMapDir, classDir);

      if (!fs.existsSync(classDirPath)) continue;

      const entries = fs.readdirSync(classDirPath, { withFileTypes: true });

      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;

        const bundleDir = path.join(classDirPath, entry.name);
        const manifest = this.loadPluginManifest(bundleDir);

        if (!manifest) continue;

        // Group presets by category
        for (const preset of manifest.presets) {
          if (!cache.has(preset.category)) {
            cache.set(preset.category, []);
          }
          cache.get(preset.category)!.push({
            preset_name: preset.preset_name,
            tags: preset.tags || [],
            rfxchain_path: preset.rfxchain_path
          });
        }
      }
    }

    return cache;
  }

  /**
   * Get all presets for FX categories (EQ, Distortion, Delay, Reverb, Compressor)
   * Loads from the FX/Cockos manifest
   * Uses caching to avoid expensive file reads on every call
   */
  getFXPresetsForCategory(category: string): Array<{ preset_name: string; tags: string[]; rfxchain_path: string }> {
    // Check cache first
    const now = Date.now();
    const cacheValid = this.fxPresetsCache && (now - this.lastCacheTime) < this.cacheTimeout;

    if (cacheValid && this.fxPresetsCache!.has(category)) {
      console.log(`[RfxChainPresetService] ⚡ FX cache hit for category "${category}" (${this.fxPresetsCache!.get(category)!.length} presets)`);
      return this.fxPresetsCache!.get(category)!;
    }

    // Cache miss or expired - load and cache all FX presets
    if (!cacheValid) {
      console.log(`[RfxChainPresetService] 🔍 FX cache ${this.fxPresetsCache ? 'expired' : 'empty'}, loading FX manifest...`);
      const scanStart = Date.now();
      this.fxPresetsCache = this.buildFXPresetsCache();
      this.lastCacheTime = now;
      const scanDuration = Date.now() - scanStart;
      console.log(`[RfxChainPresetService] ✅ Cached ${this.fxPresetsCache.size} FX categories in ${scanDuration}ms`);
    }

    return this.fxPresetsCache!.get(category) || [];
  }

  /**
   * Build FX presets cache by loading the Cockos FX manifest
   */
  private buildFXPresetsCache(): Map<string, Array<{ preset_name: string; tags: string[]; rfxchain_path: string }>> {
    const cache = new Map<string, Array<{ preset_name: string; tags: string[]; rfxchain_path: string }>>();

    const basePath = path.join(this.presetMapDir, 'FX', 'Cockos');

    const manifest = this.loadPluginManifest(basePath);
    if (!manifest) {
      console.error('[RfxChainPresetService] Failed to load FX manifest');
      return cache;
    }

    // Group presets by category
    for (const preset of manifest.presets) {
      if (!cache.has(preset.category)) {
        cache.set(preset.category, []);
      }
      cache.get(preset.category)!.push({
        preset_name: preset.preset_name,
        tags: preset.tags || [],
        rfxchain_path: preset.rfxchain_path
      });
    }

    return cache;
  }
}

// Export singleton instance
export const rfxChainPresetService = new RfxChainPresetService();

// Also export as default for CommonJS compatibility
module.exports = { RfxChainPresetService, rfxChainPresetService };