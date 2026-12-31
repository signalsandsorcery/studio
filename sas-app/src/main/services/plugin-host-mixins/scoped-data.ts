import * as path from 'path';
import * as fs from 'fs';
import {
  PluginError,
  type PluginFileDialogOptions,
  type PluginDownloadOptions,
  type PluginFileEntry,
  type PluginHttpRequestOptions,
  type PluginHttpResponse,
  type PluginWriteFileOptions,
} from '../../../shared/types/plugin-sdk.types';
import { toPosixPath } from '../../../shared/paths';
import { ENGINE_SOUND_EXTENSIONS } from '../sound-file-for-engine';
import type { PluginHostImplCore } from '../plugin-host-impl';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * True when `target` is `dir` itself or lives beneath it. Both must already
 * be resolved absolute paths. A sibling named `..foo` is not a parent
 * reference, hence the separator-aware test rather than a bare
 * startsWith('..').
 */
function isInsideDirectory(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false; // e.g. another drive on Windows
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

/**
 * Resolve a data-dir-relative path (SDK 3.14.0 file methods) and prove it
 * stays inside `dataDir`. Two layers: the textual rule downloadFile applies
 * (no absolute paths, no `..` segments — VALIDATION_ERROR), then a real
 * containment check on the resolved path so nothing that survives the
 * textual rule (a Windows drive-relative `C:foo`, say) can point outside.
 * `''` / `'.'` resolve to the data dir itself.
 */
function resolveInsideDataDir(
  dataDir: string,
  relativePath: string,
  what: string
): { absolutePath: string; relativePath: string } {
  if (typeof relativePath !== 'string') {
    throw new PluginError('VALIDATION_ERROR', `Invalid ${what}: expected a data-dir-relative path string.`);
  }
  if (path.isAbsolute(relativePath) || relativePath.split(/[\\/]/u).some((seg) => seg === '..')) {
    throw new PluginError(
      'VALIDATION_ERROR',
      `Invalid ${what} "${relativePath}": must be a relative path without ".." segments.`
    );
  }
  const absolutePath = path.resolve(dataDir, relativePath);
  if (!isInsideDirectory(dataDir, absolutePath)) {
    throw new PluginError(
      'VALIDATION_ERROR',
      `Invalid ${what} "${relativePath}": resolves outside the plugin's data directory.`
    );
  }
  return { absolutePath, relativePath: toPosixPath(path.relative(dataDir, absolutePath)) };
}

/**
 * Scoped-data (scene/project KV), file-dialog/download/import/http, and
 * encrypted-secret methods for PluginHostImpl, extracted as a mixin from
 * plugin-host-impl.ts (god-file split W8). Electron (dialog/BrowserWindow/
 * safeStorage) is require()d inline as before. Reaches shared state + helpers
 * (assertDataService, getDataDirectory, assertCapability) via protected/public
 * members on PluginHostImplCore.
 */
export function ScopedDataMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  async getSceneData<T = unknown>(sceneId: string, key: string): Promise<T | null> {
    const svc = this.assertDataService();
    return svc.get<T>('scene', sceneId, key);
  }

  async setSceneData(sceneId: string, key: string, value: unknown): Promise<void> {
    const svc = this.assertDataService();
    svc.set('scene', sceneId, key, value);
  }

  async getAllSceneData(sceneId: string): Promise<Record<string, unknown>> {
    const svc = this.assertDataService();
    return svc.getAll('scene', sceneId);
  }

  async deleteSceneData(sceneId: string, key: string): Promise<void> {
    const svc = this.assertDataService();
    svc.delete('scene', sceneId, key);
  }

  async getProjectData<T = unknown>(key: string): Promise<T | null> {
    const svc = this.assertDataService();
    return svc.get<T>('project', null, key);
  }

  async setProjectData(key: string, value: unknown): Promise<void> {
    const svc = this.assertDataService();
    svc.set('project', null, key, value);
  }

  // -------------------------------------------------------------------------
  // File System (Phase 2)
  // -------------------------------------------------------------------------

  async showOpenDialog(options: PluginFileDialogOptions): Promise<string[] | null> {
    this.assertCapability('fileDialog');
    try {
      const { dialog, BrowserWindow } = require('electron') as typeof import('electron');
      const mainWindow = BrowserWindow.getAllWindows()[0];
      // A panel's list of sound files also holds what a browser can read; here only what can be used is offered.
      const filters = options.filters?.map((filter) => (filter.extensions.includes('wav')
        ? { ...filter, extensions: filter.extensions.filter((ext) => ENGINE_SOUND_EXTENSIONS.includes(`.${ext}`)) } : filter));
      const dialogOptions: Electron.OpenDialogOptions = {
        title: options.title,
        defaultPath: options.defaultPath,
        filters,
        properties: [
          'openFile',
          ...(options.multiSelections ? ['multiSelections' as const] : []),
          ...(options.directories ? ['openDirectory' as const] : []),
        ],
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled) return null;
      for (const file of result.filePaths) this.pickedPaths.add(file);
      return result.filePaths;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to show open dialog: ${msg}`);
    }
  }

  async showSaveDialog(options: PluginFileDialogOptions): Promise<string | null> {
    this.assertCapability('fileDialog');
    try {
      const { dialog, BrowserWindow } = require('electron') as typeof import('electron');
      const mainWindow = BrowserWindow.getAllWindows()[0];
      const dialogOptions: Electron.SaveDialogOptions = {
        title: options.title,
        defaultPath: options.defaultPath,
        filters: options.filters,
      };
      const result = mainWindow
        ? await dialog.showSaveDialog(mainWindow, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions);
      return result.canceled ? null : (result.filePath ?? null);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to show save dialog: ${msg}`);
    }
  }

  async downloadFile(url: string, filename: string, options?: PluginDownloadOptions): Promise<string> {
    // Same manifest gate as httpRequest — downloadFile was the one ungated
    // egress path before SDK 3.7.0 (no production plugin used it).
    this.assertHostAllowed(url);

    // The filename is a data-dir-relative path (subdirs like `previews/1.mp3`
    // are allowed and created) — never an escape hatch out of the sandbox.
    if (path.isAbsolute(filename) || filename.split(/[\\/]/u).some((seg) => seg === '..')) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `Invalid download filename "${filename}": must be a relative path without ".." segments.`
      );
    }
    const destPath = path.join(this.getDataDirectory(), filename);

    if (fs.existsSync(destPath) && !options?.overwrite) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `File already exists: ${filename}. Pass { overwrite: true } to replace it.`
      );
    }

    const controller = new AbortController();
    const timeoutMs = options?.timeoutMs ?? 120000;
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        headers: options?.headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      const fsPromises = await import('fs/promises');
      await fsPromises.mkdir(path.dirname(destPath), { recursive: true });
      await fsPromises.writeFile(destPath, buffer);
      return destPath;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('abort')) {
        throw new PluginError('TIMEOUT', `Download timed out after ${timeoutMs}ms`);
      }
      throw new PluginError('ENGINE_ERROR', `Failed to download file: ${msg}`);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async importFile(sourcePath: string, destFilename: string): Promise<string> {
    if (!fs.existsSync(sourcePath)) {
      throw new PluginError('FILE_NOT_FOUND', `Source file not found: ${sourcePath}`);
    }

    const destPath = path.join(this.getDataDirectory(), destFilename);
    const fsPromises = await import('fs/promises');
    await fsPromises.copyFile(sourcePath, destPath);
    return destPath;
  }

  // -------------------------------------------------------------------------
  // Plugin data-directory files (SDK 3.14.0)
  //
  // Sandboxed to getDataDirectory() so a panel that hands files to an
  // external application (Synthesizer V) needs no back door. Both the
  // textual rule and a resolved-path containment check apply — see
  // resolveInsideDataDir / isInsideDirectory above.
  // -------------------------------------------------------------------------

  async writePluginFile(
    relativePath: string,
    contents: string | Uint8Array,
    options?: PluginWriteFileOptions
  ): Promise<string> {
    const dataDir = path.resolve(this.getDataDirectory());
    const { absolutePath } = resolveInsideDataDir(dataDir, relativePath, 'plugin file path');
    if (absolutePath === dataDir) {
      throw new PluginError(
        'VALIDATION_ERROR',
        'Invalid plugin file path: must name a file, not the data directory itself.'
      );
    }
    // ArrayBuffer.isView rather than instanceof: a Uint8Array/Buffer that
    // crossed a realm boundary (IPC structured clone) still qualifies.
    if (typeof contents !== 'string' && !ArrayBuffer.isView(contents)) {
      throw new PluginError('VALIDATION_ERROR', 'writePluginFile contents must be a string or a Uint8Array.');
    }
    if (options?.overwrite === false && fs.existsSync(absolutePath)) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `File already exists: ${relativePath}. Drop { overwrite: false } to replace it.`
      );
    }
    try {
      const fsPromises = await import('fs/promises');
      await fsPromises.mkdir(path.dirname(absolutePath), { recursive: true });
      await fsPromises.writeFile(absolutePath, contents);
      return absolutePath;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to write plugin file "${relativePath}": ${msg}`);
    }
  }

  async listPluginFiles(relativeDir: string): Promise<PluginFileEntry[]> {
    const dataDir = path.resolve(this.getDataDirectory());
    const { absolutePath: dir } = resolveInsideDataDir(dataDir, relativeDir ?? '', 'plugin directory');
    if (!fs.existsSync(dir)) return [];

    const fsPromises = await import('fs/promises');
    let names: string[];
    try {
      if (!(await fsPromises.stat(dir)).isDirectory()) {
        throw new PluginError('VALIDATION_ERROR', `Not a directory: ${relativeDir}`);
      }
      names = (await fsPromises.readdir(dir)).sort();
    } catch (error: unknown) {
      if (error instanceof PluginError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to list plugin directory "${relativeDir}": ${msg}`);
    }

    const entries: PluginFileEntry[] = [];
    for (const name of names) {
      const entryPath = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = await fsPromises.stat(entryPath);
      } catch {
        continue; // vanished mid-listing or a dangling symlink — nothing to report
      }
      entries.push({
        name,
        path: entryPath,
        relativePath: toPosixPath(path.relative(dataDir, entryPath)),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        isDirectory: stat.isDirectory(),
      });
    }
    return entries;
  }

  async openExternalPath(absolutePath: string): Promise<void> {
    if (typeof absolutePath !== 'string' || !path.isAbsolute(absolutePath)) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `openExternalPath expects an absolute path inside the plugin's data directory; got "${String(absolutePath)}".`
      );
    }
    const dataDir = path.resolve(this.getDataDirectory());
    const target = path.resolve(absolutePath);
    if (!isInsideDirectory(dataDir, target)) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `Refusing to open "${absolutePath}": only paths inside the plugin's data directory may be opened.`
      );
    }
    if (!fs.existsSync(target)) {
      throw new PluginError('FILE_NOT_FOUND', `Path not found: ${absolutePath}`);
    }

    let failure: string;
    try {
      const { shell } = require('electron') as typeof import('electron');
      // Resolves to '' on success, otherwise the OS's error message.
      failure = await shell.openPath(target);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to open "${absolutePath}": ${msg}`);
    }
    if (failure) {
      throw new PluginError('ENGINE_ERROR', `Failed to open "${absolutePath}": ${failure}`);
    }
  }

  // -------------------------------------------------------------------------
  // Network (Phase 2, capability-gated)
  // -------------------------------------------------------------------------

  async httpRequest(options: PluginHttpRequestOptions): Promise<PluginHttpResponse> {
    // Manifest-gated: exact-hostname match against network.allowedHosts.
    this.assertHostAllowed(options.url);

    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? 30000;
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const body = options.body
        ? typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
        : undefined;

      const response = await fetch(options.url, {
        method: options.method ?? 'GET',
        headers: options.headers,
        body,
        signal: controller.signal,
      });

      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value: string, key: string) => {
        responseHeaders[key] = value;
      });

      return {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
        body: await response.text(),
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('abort')) {
        throw new PluginError('TIMEOUT', `HTTP request timed out after ${timeoutMs}ms`);
      }
      throw new PluginError('ENGINE_ERROR', `HTTP request failed: ${msg}`);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // -------------------------------------------------------------------------
  // Secure Storage (Phase 2)
  // -------------------------------------------------------------------------

  async storeSecret(key: string, value: string): Promise<void> {
    try {
      const { storePluginSecret } = await import('../plugin-secret-store');
      await storePluginSecret(this.pluginId, key, value);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to store secret: ${msg}`);
    }
  }

  async getSecret(key: string): Promise<string | null> {
    try {
      const { getPluginSecret } = await import('../plugin-secret-store');
      return await getPluginSecret(this.pluginId, key);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to retrieve secret: ${msg}`);
    }
  }

  async deleteSecret(key: string): Promise<void> {
    try {
      const { deletePluginSecret } = await import('../plugin-secret-store');
      deletePluginSecret(this.pluginId, key);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to delete secret: ${msg}`);
    }
  }
  };
}
