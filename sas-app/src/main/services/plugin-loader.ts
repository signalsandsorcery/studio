/**
 * Plugin Loader
 *
 * Discovers, validates, and loads generator plugins from disk.
 * Handles both built-in plugins (shipped with app) and user-installed plugins.
 *
 * Plugin Discovery Order:
 *   1. Scan {userData}/plugins/ for plugin.json manifests
 *   2. If a built-in is missing, copy from app bundle (first launch / update)
 *   3. Load enabled plugins in sort_order from DB
 *   4. Call plugin.activate(host) for each enabled plugin
 */

import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { getConsistentUserDataPath, pluginsDirUnder } from '../../shared/paths';
import { PluginRegistry } from './plugin-registry';
import { PluginHostImpl } from './plugin-host-impl';
import { getPersistedEnabled } from './plugin-enabled-store';
import type {
  GeneratorPlugin,
  PluginManifest,
} from '../../shared/types/plugin-sdk.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/** Directory name inside userData for plugins */

/** File extensions allowed to be served via sas-plugin:// protocol */
export const ALLOWED_EXTENSIONS = new Set([
  '.js', '.css', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.json', '.woff', '.woff2',
]);

/**
 * Validate a parsed plugin.json manifest.
 * Returns an error string if invalid, null if valid.
 */
function validateManifest(manifest: unknown, filePath: string): string | null {
  if (typeof manifest !== 'object' || manifest === null) {
    return `${filePath}: manifest is not an object`;
  }

  const m = manifest as Record<string, unknown>;

  if (typeof m.id !== 'string' || m.id.length === 0) {
    return `${filePath}: missing or empty "id"`;
  }
  if (typeof m.displayName !== 'string' || m.displayName.length === 0) {
    return `${filePath}: missing or empty "displayName"`;
  }
  if (typeof m.version !== 'string') {
    return `${filePath}: missing "version"`;
  }
  if (typeof m.main !== 'string') {
    return `${filePath}: missing "main" entry point`;
  }

  const validTypes = ['midi', 'audio', 'sample', 'hybrid'];
  if (!validTypes.includes(m.generatorType as string)) {
    return `${filePath}: invalid "generatorType" (expected one of: ${validTypes.join(', ')})`;
  }

  // renderer field is optional — if present, must be a string
  if (m.renderer !== undefined && typeof m.renderer !== 'string') {
    return `${filePath}: "renderer" must be a string if provided`;
  }

  return null;
}

/**
 * Get the absolute path to the plugins directory inside userData.
 */
export function getPluginsDirectory(): string {
  // Linux: data, `$XDG_DATA_HOME/<app>/plugins` (shared/paths pluginsDirUnder); elsewhere `<userData>/plugins`.
  return pluginsDirUnder(os.homedir(), getConsistentUserDataPath());
}

/**
 * Scan the plugins directory for plugin.json manifests.
 * Returns an array of validated manifests with their install paths.
 */
export function discoverPlugins(): Array<{
  manifest: PluginManifest;
  installPath: string;
}> {
  const pluginsDir = getPluginsDirectory();

  if (!fs.existsSync(pluginsDir)) {
    console.log(`[PluginLoader] No plugins directory at ${pluginsDir}`);
    return [];
  }

  const discovered: Array<{ manifest: PluginManifest; installPath: string }> = [];

  // Walk one or two levels deep: {pluginsDir}/@scope/plugin-name/ or {pluginsDir}/plugin-name/
  const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const entryPath = path.join(pluginsDir, entry.name);

    if (entry.name.startsWith('@')) {
      // Scoped package: @scope/plugin-name
      const scopeEntries = fs.readdirSync(entryPath, { withFileTypes: true });
      for (const scopeEntry of scopeEntries) {
        if (!scopeEntry.isDirectory()) continue;
        const pluginDir = path.join(entryPath, scopeEntry.name);
        const result = tryLoadManifest(pluginDir);
        if (result) {
          discovered.push(result);
        }
      }
    } else {
      // Non-scoped plugin
      const result = tryLoadManifest(entryPath);
      if (result) {
        discovered.push(result);
      }
    }
  }

  console.log(`[PluginLoader] Discovered ${discovered.length} plugin(s) on disk`);
  return discovered;
}

/**
 * Try to read and validate plugin.json from a directory.
 */
function tryLoadManifest(
  pluginDir: string
): { manifest: PluginManifest; installPath: string } | null {
  const manifestPath = path.join(pluginDir, 'plugin.json');

  if (!fs.existsSync(manifestPath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(manifestPath, 'utf-8');
    const parsed: unknown = JSON.parse(raw);

    const error = validateManifest(parsed, manifestPath);
    if (error) {
      console.warn(`[PluginLoader] Invalid manifest: ${error}`);
      return null;
    }

    return {
      manifest: parsed as PluginManifest,
      installPath: pluginDir,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[PluginLoader] Failed to read ${manifestPath}: ${msg}`);
    return null;
  }
}

/**
 * Dynamically import a plugin's main entry point and return the GeneratorPlugin instance.
 *
 * Expects the module to export a default GeneratorPlugin or a named `plugin` export.
 */
async function importPlugin(
  manifest: PluginManifest,
  installPath: string
): Promise<GeneratorPlugin> {
  const mainPath = path.join(installPath, manifest.main);

  if (!fs.existsSync(mainPath)) {
    throw new Error(`Plugin entry point not found: ${mainPath}`);
  }

  try {
    // Dynamic import for ESM/CJS modules
    const module = await import(/* webpackIgnore: true */ mainPath) as Record<string, unknown>;

    // Try default export first, then named 'plugin' export
    const pluginInstance = (module.default ?? module.plugin) as GeneratorPlugin | undefined;

    if (!pluginInstance) {
      throw new Error(
        `Plugin "${manifest.id}" does not export a default or "plugin" GeneratorPlugin`
      );
    }

    // Basic interface check
    if (typeof pluginInstance.activate !== 'function') {
      throw new Error(`Plugin "${manifest.id}" is missing required activate() method`);
    }
    if (typeof pluginInstance.deactivate !== 'function') {
      throw new Error(`Plugin "${manifest.id}" is missing required deactivate() method`);
    }
    if (typeof pluginInstance.getUIComponent !== 'function') {
      throw new Error(`Plugin "${manifest.id}" is missing required getUIComponent() method`);
    }

    return pluginInstance;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to import plugin "${manifest.id}": ${msg}`);
  }
}

/**
 * Load and activate all discovered external plugins.
 * Built-in plugins should be registered via registerBuiltinPlugins() before calling this.
 */
export async function loadAllPlugins(): Promise<void> {
  const registry = PluginRegistry.getInstance();
  const discovered = discoverPlugins();

  if (discovered.length === 0) {
    console.log('[PluginLoader] No external plugins discovered');
    return;
  }

  // Load each plugin — use loop index for sortOrder (not indexOf on object literal)
  for (let i = 0; i < discovered.length; i++) {
    const { manifest, installPath } = discovered[i];

    // Skip if already registered (e.g., a built-in with the same ID)
    if (registry.has(manifest.id)) {
      console.log(`[PluginLoader] Skipping already-registered plugin: ${manifest.id}`);
      continue;
    }

    // External plugins get sortOrder starting after built-ins (offset by 100)
    const sortOrder = 100 + i;
    // External plugins have a DB row (written by plugin-installer at install
    // time with enabled=1). If the user has since toggled it off, that's
    // reflected here. Default to true on the rare case of a missing row.
    const enabled = getPersistedEnabled(manifest.id) ?? true;

    try {
      // Import the plugin module
      const pluginInstance = await importPlugin(manifest, installPath);

      // Register with the registry
      registry.register(pluginInstance, manifest, { sortOrder, enabled });

      // Create a scoped PluginHost for this plugin
      const host = new PluginHostImpl(manifest.id, {
        generatorType: manifest.generatorType,
        requiresRuntime: pluginInstance.requiresRuntime ?? manifest.requiresRuntime ?? false,
        // Meter gate (SDK 2.50.0): undeclared = 4/4-only.
        supportedTimeSignatures: manifest.supportedTimeSignatures,
      });
      if (manifest.capabilities) {
        host._setCapabilities(manifest.capabilities);
      }

      // Activate the plugin
      await registry.activate(manifest.id, host);

      // Store source_url from manifest if present and DB is available
      if (manifest.repository) {
        try {
          // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
          throw new LegacyDatabaseRetiredError('plugin-loader: the music DB rows');
        } catch {
          // DB not available — skip
        }
      }

      console.log(
        `[PluginLoader] Loaded plugin: ${manifest.displayName} v${manifest.version} (${manifest.id})`
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[PluginLoader] Failed to load plugin ${manifest.id}: ${msg}`);
    }
  }

  const activeCount = registry.getActivePlugins().length;
  console.log(
    `[PluginLoader] Plugin loading complete: ${activeCount} active total`
  );
}

/**
 * Ensure the plugins directory structure exists.
 * Called during app initialization.
 */
export function ensurePluginsDirectory(): void {
  const pluginsDir = getPluginsDirectory();
  if (!fs.existsSync(pluginsDir)) {
    fs.mkdirSync(pluginsDir, { recursive: true });
    console.log(`[PluginLoader] Created plugins directory: ${pluginsDir}`);
  }
}

/**
 * Remove an external plugin's directory from the plugins folder.
 * Deactivates the plugin first if it's active.
 */
export async function removePlugin(pluginId: string): Promise<void> {
  const registry = PluginRegistry.getInstance();

  // Deactivate if active
  if (registry.has(pluginId)) {
    await registry.deactivate(pluginId);
  }

  // Find the install path by scanning
  const discovered = discoverPlugins();
  const match = discovered.find((d) => d.manifest.id === pluginId);

  if (!match) {
    throw new Error(`Plugin "${pluginId}" not found on disk`);
  }

  // Security: ensure path is inside plugins directory
  const pluginsDir = path.resolve(getPluginsDirectory());
  const resolved = path.resolve(match.installPath);
  if (!resolved.startsWith(pluginsDir)) {
    throw new Error(`Plugin path "${resolved}" is outside plugins directory`);
  }

  fs.rmSync(resolved, { recursive: true, force: true });
  console.log(`[PluginLoader] Removed plugin directory: ${resolved}`);
}

/**
 * Copy bundled plugins from the app's resources to the user's plugins directory.
 * Only copies if the plugin doesn't already exist or the bundled version is newer.
 *
 * Bundled plugins live at:
 * - Production: {process.resourcesPath}/bundled-plugins/
 * - Development: {projectRoot}/bundled-plugins/
 */
export function copyBundledPlugins(): void {
  // Lazy import to avoid breaking Jest tests (electron not available in plain Node)
  let isPackaged = false;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron') as { app?: { isPackaged: boolean } };
    isPackaged = electron.app?.isPackaged ?? false;
  } catch {
    // Not in Electron context (e.g., Jest tests)
  }

  const bundledDir = isPackaged
    ? path.join(process.resourcesPath, 'bundled-plugins')
    : path.join(__dirname, '../../../bundled-plugins');

  if (!fs.existsSync(bundledDir)) {
    console.log('[PluginLoader] No bundled-plugins directory found, skipping copy');
    return;
  }

  const pluginsDir = getPluginsDirectory();
  ensurePluginsDirectory();

  const entries = fs.readdirSync(bundledDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const srcDir = path.join(bundledDir, entry.name);

    if (entry.name.startsWith('@')) {
      // Scoped package
      const scopeEntries = fs.readdirSync(srcDir, { withFileTypes: true });
      for (const scopeEntry of scopeEntries) {
        if (!scopeEntry.isDirectory()) continue;
        const srcPluginDir = path.join(srcDir, scopeEntry.name);
        const destPluginDir = path.join(pluginsDir, entry.name, scopeEntry.name);
        copyPluginIfNewer(srcPluginDir, destPluginDir);
      }
    } else {
      const destPluginDir = path.join(pluginsDir, entry.name);
      copyPluginIfNewer(srcDir, destPluginDir);
    }
  }
}

/**
 * Copy a single plugin directory if it doesn't exist or the source version is newer.
 */
function copyPluginIfNewer(srcDir: string, destDir: string): void {
  const srcManifestPath = path.join(srcDir, 'plugin.json');
  if (!fs.existsSync(srcManifestPath)) return;

  try {
    const srcManifest = JSON.parse(fs.readFileSync(srcManifestPath, 'utf-8')) as { id?: string; version?: string };

    // Check if destination already has this plugin
    const destManifestPath = path.join(destDir, 'plugin.json');
    if (fs.existsSync(destManifestPath)) {
      const destManifest = JSON.parse(fs.readFileSync(destManifestPath, 'utf-8')) as { version?: string };
      if (destManifest.version === srcManifest.version) {
        // Same version — skip
        return;
      }
      console.log(`[PluginLoader] Updating bundled plugin ${srcManifest.id}: ${destManifest.version} → ${srcManifest.version}`);
    } else {
      console.log(`[PluginLoader] Installing bundled plugin: ${srcManifest.id}`);
    }

    // Copy directory recursively
    fs.cpSync(srcDir, destDir, { recursive: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[PluginLoader] Failed to copy bundled plugin from ${srcDir}: ${msg}`);
  }
}

/**
 * Resolve the install path for a given plugin ID.
 * Returns null if not found.
 */
export function getPluginInstallPath(pluginId: string): string | null {
  const discovered = discoverPlugins();
  const match = discovered.find((d) => d.manifest.id === pluginId);
  return match?.installPath ?? null;
}
