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
import { giveHostModules } from './plugin-host-modules';
import { pluginFromModule } from '../../shared/utils/plugin-from-module';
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

/** The folder each plugin of this run came from, by id. */
const loadedFrom = new Map<string, string>();

/** The file behind `<plugin id>/<file>`: in the folder that plugin was found in, whose name need not be its id. */
export function pluginFile(address: string): string {
  const id = address.split('/', address.startsWith('@') ? 2 : 1).join('/');
  const folder = loadedFrom.get(id);
  return folder === undefined ? path.join(getPluginsDirectory(), address) : path.join(folder, address.slice(id.length));
}

interface FoundPlugin {
  manifest: PluginManifest;
  installPath: string;
  /** Why it can't be loaded. Its manifest then has only what could be read. */
  refused?: string;
}

/** Every folder in the plugins folder that holds a plugin, also one that can't be loaded: `name` or `@scope/name`. */
function scanPlugins(): FoundPlugin[] {
  const pluginsDir = getPluginsDirectory();
  if (!fs.existsSync(pluginsDir)) {
    console.log(`[PluginLoader] No plugins directory at ${pluginsDir}`);
    return [];
  }
  const look = (dir: string, scope: string): FoundPlugin[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry): FoundPlugin[] => {
    const at = path.join(dir, entry.name);
    const name = `${scope}${entry.name}`;
    // A plugin runs with the app's rights, and no file is read through a link that leads out of this folder.
    if (!entry.isDirectory()) return entry.isSymbolicLink?.() ? [refusedPlugin(name, at, 'This is a link to another folder, and Studio does not follow it. Copy the folder here instead.')] : [];
    if (!scope && entry.name.startsWith('@')) return look(at, `${entry.name}/`);
    const found = readManifest(name, at);
    return found ? [found] : [];
  });
  const found = look(pluginsDir, '');
  console.log(`[PluginLoader] Discovered ${found.length} plugin(s) on disk`);
  return found;
}

/** The plugins that can be loaded, with their folders. */
export function discoverPlugins(): Array<{ manifest: PluginManifest; installPath: string }> {
  return scanPlugins().filter(({ refused }) => refused === undefined);
}

/** A plugin that can't be loaded, under its folder's name where its manifest does not say better. */
function refusedPlugin(folder: string, installPath: string, refused: string, known: Partial<PluginManifest> = {}): FoundPlugin {
  const text = (value: unknown, otherwise: string): string => (typeof value === 'string' && value !== '' ? value : otherwise);
  console.warn(`[PluginLoader] ${installPath}: ${refused}`);
  return { installPath, refused, manifest: { id: text(known.id, folder), displayName: text(known.displayName, folder), version: text(known.version, '?'), description: text(known.description, ''), generatorType: 'midi', main: text(known.main, '') } };
}

/** Null for a folder without a plugin.json. */
function readManifest(folder: string, installPath: string): FoundPlugin | null {
  const manifestPath = path.join(installPath, 'plugin.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    const error = validateManifest(parsed, 'plugin.json');
    return error ? refusedPlugin(folder, installPath, error, (parsed ?? {}) as Partial<PluginManifest>) : { manifest: { ...(parsed as PluginManifest), builtIn: false }, installPath };
  } catch (err: unknown) {
    return refusedPlugin(folder, installPath, `plugin.json can't be read: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Dynamically import a plugin's main entry point and return the GeneratorPlugin instance.
 *
 * The module exports it as its default or as `plugin`: an instance, or its class.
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
    giveHostModules(installPath);
    // Dynamic import for ESM/CJS modules
    const module = await import(/* webpackIgnore: true */ mainPath) as Record<string, unknown>;

    const pluginInstance = pluginFromModule(module) ?? (module.default ?? module.plugin) as GeneratorPlugin | undefined;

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

    if (pluginInstance.id !== manifest.id) throw new Error(`its code says it is "${pluginInstance.id}", and plugin.json says "${manifest.id}"`);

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
  const discovered = scanPlugins();

  if (discovered.length === 0) {
    console.log('[PluginLoader] No external plugins discovered');
    return;
  }

  // Load each plugin — use loop index for sortOrder (not indexOf on object literal)
  for (let i = 0; i < discovered.length; i++) {
    const { installPath } = discovered[i];
    let { manifest, refused } = discovered[i];

    // Another plugin has this id, a built-in one or one from another folder: the first stays, and the list says so.
    if (registry.has(manifest.id) && loadedFrom.get(manifest.id) !== installPath) {
      refused = `Its id "${manifest.id}" belongs to another plugin already.`;
      manifest = { ...manifest, id: `${manifest.id} (${path.relative(getPluginsDirectory(), installPath)})` };
    }
    // Loaded before. One that could not be loaded is tried again: "Refresh" after a mend.
    if (registry.has(manifest.id) && !registry.isNotLoaded(manifest.id)) continue;
    loadedFrom.set(manifest.id, installPath);

    // External plugins get sortOrder starting after built-ins (offset by 100)
    const sortOrder = 100 + i;
    if (refused !== undefined) {
      registry.registerFailed(manifest, refused, { sortOrder });
      continue;
    }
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
      // In the list of plugins with its reason, not only in the log.
      registry.registerFailed(manifest, msg, { sortOrder });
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
  const match = scanPlugins().find((d) => d.manifest.id === pluginId);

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
  await registry.remove(pluginId);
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
