/**
 * Plugin Installer Service
 *
 * Handles installing plugins from GitHub repositories via git clone.
 * Validates manifests, checks for conflicts, and places plugins in the
 * user's plugins directory.
 *
 * Security:
 * - Uses execFile (not exec) to prevent shell injection
 * - Only allows https://github.com/ URLs
 * - --depth 1 limits download size
 * - 60s timeout on clone operations
 * - Path traversal checks before moving to plugins dir
 * - No npm install or script execution
 */

import * as path from 'path';
import { retryOnBusySync } from '../../shared/retry-fs';
import * as fs from 'fs';
import * as os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { getPluginsDirectory, ensurePluginsDirectory } from './plugin-loader';
import { PluginRegistry } from './plugin-registry';
import type { PluginManifest } from '../../shared/types/plugin-sdk.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

const execFileAsync = promisify(execFile);

/** Regex matching https://github.com/<owner>/<repo> (with optional .git suffix and trailing slash) */
const GITHUB_URL_REGEX = /^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(\.git)?\/?$/;

/** Maximum time for a git clone operation (ms) */
const CLONE_TIMEOUT_MS = 60_000;

export interface PluginInstallResult {
  success: boolean;
  pluginId?: string;
  displayName?: string;
  version?: string;
  error?: string;
  requiresRestart: boolean; // always true for now
}

/**
 * Install a plugin from a GitHub repository URL.
 *
 * Flow:
 * 1. Validate URL format (GitHub HTTPS only)
 * 2. Check git is available
 * 3. Clone to temp dir (shallow, with timeout)
 * 4. Read & validate plugin.json manifest
 * 5. Check for ID conflicts
 * 6. Move to plugins directory
 * 7. Update DB with source tracking
 * 8. Clean up temp dir
 */
export async function installFromGitHub(repoUrl: string): Promise<PluginInstallResult> {
  const fail = (error: string): PluginInstallResult => ({
    success: false,
    error,
    requiresRestart: true,
  });

  // 1. Validate URL
  const normalizedUrl = repoUrl.trim().replace(/\/$/, '');
  if (!GITHUB_URL_REGEX.test(normalizedUrl)) {
    return fail('Invalid URL. Only GitHub HTTPS URLs are supported (e.g., https://github.com/user/repo)');
  }

  // 2. Check git is available
  try {
    await execFileAsync('git', ['--version']);
  } catch {
    return fail('Git is not installed or not in PATH. Please install git and try again.');
  }

  // 3. Clone to temp dir
  const tempDir = path.join(os.tmpdir(), `sas-plugin-install-${Date.now()}`);

  try {
    await execFileAsync('git', ['clone', '--depth', '1', normalizedUrl, tempDir], {
      timeout: CLONE_TIMEOUT_MS,
    });
  } catch (err: unknown) {
    cleanup(tempDir);
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('timed out') || msg.includes('TIMEOUT')) {
      return fail('Clone timed out after 60 seconds. Check the URL and your network connection.');
    }
    return fail(`Git clone failed: ${msg}`);
  }

  try {
    // 4. Read & validate plugin.json
    const manifestPath = path.join(tempDir, 'plugin.json');
    if (!fs.existsSync(manifestPath)) {
      return fail('No plugin.json found in repository root. Is this a valid S&S plugin?');
    }

    let manifest: PluginManifest;
    try {
      const raw = fs.readFileSync(manifestPath, 'utf-8');
      manifest = JSON.parse(raw) as PluginManifest;
    } catch (parseErr: unknown) {
      const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      return fail(`Failed to parse plugin.json: ${msg}`);
    }

    // Basic manifest validation
    const validationError = validateManifestFields(manifest, manifestPath);
    if (validationError) {
      return fail(validationError);
    }

    // 4b. Write repository URL into manifest if not present
    if (!manifest.repository) {
      manifest.repository = normalizedUrl;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
    }

    // 5. Check for ID conflicts
    const registry = PluginRegistry.getInstance();
    if (registry.has(manifest.id)) {
      return fail(`Plugin "${manifest.id}" is already installed. Remove it first to reinstall.`);
    }

    if (!fs.existsSync(path.join(tempDir, manifest.main))) {
      return fail(`This repository has no built plugin: "${manifest.main}" is missing. Its author has to add the built files, or you build it yourself and copy the folder into the plugins folder.`);
    }

    // 6. Move to plugins directory
    ensurePluginsDirectory();
    const pluginsDir = getPluginsDirectory();

    // Determine destination directory based on plugin ID
    // Scoped: @scope/name → plugins/@scope/name/
    // Unscoped: name → plugins/name/
    let destDir: string;
    if (manifest.id.startsWith('@')) {
      const parts = manifest.id.split('/');
      if (parts.length !== 2) {
        return fail(`Invalid scoped plugin ID: "${manifest.id}". Expected @scope/name format.`);
      }
      destDir = path.join(pluginsDir, parts[0], parts[1]);
    } else {
      destDir = path.join(pluginsDir, manifest.id);
    }

    // Security: verify resolved path is inside plugins dir
    const resolvedDest = path.resolve(destDir);
    const resolvedPluginsDir = path.resolve(pluginsDir);
    if (!resolvedDest.startsWith(resolvedPluginsDir)) {
      return fail('Plugin ID resolves to a path outside the plugins directory.');
    }

    if (fs.existsSync(resolvedDest)) {
      return fail(`Destination directory already exists: ${resolvedDest}. Remove it first.`);
    }

    // Create parent directory for scoped plugins
    const parentDir = path.dirname(resolvedDest);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    // Remove .git directory before moving (no need to keep git history)
    const gitDir = path.join(tempDir, '.git');
    if (fs.existsSync(gitDir)) {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }

    // Move from temp to plugins dir
    retryOnBusySync(() => fs.renameSync(tempDir, resolvedDest));

    // 7. Update DB with source tracking
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-installer: the music DB rows');
    } catch (dbErr: unknown) {
      // DB update is non-critical — plugin is already on disk
      const msg = dbErr instanceof Error ? dbErr.message : String(dbErr);
      console.warn(`[PluginInstaller] DB update failed (non-critical): ${msg}`);
    }

    return {
      success: true,
      pluginId: manifest.id,
      displayName: manifest.displayName,
      version: manifest.version,
      requiresRestart: true,
    };
  } finally {
    // Clean up temp dir if it still exists (e.g., if rename succeeded, it won't)
    cleanup(tempDir);
  }
}

/**
 * Validate essential manifest fields.
 * Returns error string if invalid, null if valid.
 */
function validateManifestFields(manifest: PluginManifest, filePath: string): string | null {
  if (typeof manifest !== 'object' || manifest === null) {
    return `${filePath}: manifest is not an object`;
  }

  if (typeof manifest.id !== 'string' || manifest.id.length === 0) {
    return 'plugin.json: missing or empty "id"';
  }
  if (typeof manifest.displayName !== 'string' || manifest.displayName.length === 0) {
    return 'plugin.json: missing or empty "displayName"';
  }
  if (typeof manifest.version !== 'string') {
    return 'plugin.json: missing "version"';
  }
  if (typeof manifest.main !== 'string') {
    return 'plugin.json: missing "main" entry point';
  }

  const validTypes = ['midi', 'audio', 'sample', 'hybrid'];
  if (!validTypes.includes(manifest.generatorType as string)) {
    return `plugin.json: invalid "generatorType" (expected one of: ${validTypes.join(', ')})`;
  }

  return null;
}

/** Silently remove a directory if it exists */
function cleanup(dir: string): void {
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Ignore cleanup errors
  }
}
