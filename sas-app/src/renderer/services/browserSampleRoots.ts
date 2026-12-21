// Browser-mode helper returning real OPFS / in-memory imported WAV and cached
// sample pack entries for pluginHost `getUserSampleRoots` and `listAudioFiles`.
// Safely handles optional/malformed filtering args (`role`, `packId`, `extension`, `extensions`).

import { getLocalImportedBlobs, type ImportedBlobResult } from './browserWavImport';

export const BROWSER_PACKS_ROOT = 'opfs://browser-packs';
export const BROWSER_IMPORTS_ROOT = 'opfs://browser-imports';

export interface ListBrowserAudioFilesOptions {
  role?: string | null;
  packId?: string | null;
  extension?: string | null;
  extensions?: unknown;
  recursive?: boolean;
}

export interface BrowserSampleRootsDeps {
  getImportedBlobs?: () => ImportedBlobResult[];
  getCachedPackIds?: () => string[];
}

function normalizeString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeExtension(ext: unknown): string | null {
  const s = normalizeString(ext);
  if (!s) return null;
  return s.startsWith('.') ? s : `.${s}`;
}

function collectAllowedExtensions(opts: Record<string, unknown> | null): Set<string> | null {
  if (!opts) return null;
  const collected: string[] = [];
  const single = normalizeExtension(opts.extension);
  if (single) collected.push(single);
  if (Array.isArray(opts.extensions)) {
    for (const raw of opts.extensions) {
      const norm = normalizeExtension(raw);
      if (norm) collected.push(norm);
    }
  }
  return collected.length > 0 ? new Set(collected) : null;
}

function basenameOf(filePath: string): string {
  const slashIdx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath;
}

function extractExtension(fileName: string): string {
  const base = basenameOf(fileName);
  const idx = base.lastIndexOf('.');
  return idx >= 0 ? base.slice(idx).toLowerCase() : '';
}

function matchesRole(fileName: string, role: string): boolean {
  const base = basenameOf(fileName).toLowerCase();
  return base.includes(role);
}

function encodeUriPath(rawPath: string): string {
  let prefix = '';
  let rest = rawPath;
  if (/^[\\/]{2}/.test(rawPath)) {
    prefix = '//';
    rest = rawPath.slice(2);
  } else {
    const driveMatch = /^([A-Za-z]:)[\\/]+(.*)$/.exec(rawPath);
    if (driveMatch) {
      prefix = `${driveMatch[1]}/`;
      rest = driveMatch[2];
    }
  }
  const encoded = rest
    .split(/[\\/]+/)
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${prefix}${encoded}`;
}

function matchesRootPrefix(rootPath: string, expectedRoot: string): boolean {
  const normalized = rootPath.replace(/[\\/]+$/, '');
  return normalized === expectedRoot || normalized.startsWith(`${expectedRoot}/`);
}

function safeImportedBlobs(deps?: BrowserSampleRootsDeps): ImportedBlobResult[] {
  try {
    const list = deps?.getImportedBlobs ? deps.getImportedBlobs() : getLocalImportedBlobs();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function safeCachedPackIds(deps?: BrowserSampleRootsDeps): string[] {
  try {
    const list = deps?.getCachedPackIds ? deps.getCachedPackIds() : [];
    return Array.isArray(list) ? list.filter((id) => typeof id === 'string' && id.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Return OPFS/in-memory sample root URIs available in browser mode.
 * Returns `[]` when no imported blobs or cached packs exist.
 */
export function getBrowserUserSampleRoots(
  _kind?: unknown,
  deps?: BrowserSampleRootsDeps,
): string[] {
  const roots: string[] = [];
  if (safeCachedPackIds(deps).length > 0) {
    roots.push(BROWSER_PACKS_ROOT);
  }
  if (safeImportedBlobs(deps).length > 0) {
    roots.push(BROWSER_IMPORTS_ROOT);
  }
  return roots;
}

/**
 * Return audio file URIs discovered from imported blobs and cached packs.
 * Accepts either `(rootPath, options)` or `(options)` and never throws on
 * `undefined`, `null`, or malformed filter values.
 */
export function listBrowserAudioFiles(
  rootOrOptions?: unknown,
  maybeOptions?: unknown,
  deps?: BrowserSampleRootsDeps,
): string[] {
  const rootPath = typeof rootOrOptions === 'string' ? rootOrOptions.trim() : null;
  const opts = toRecord(maybeOptions) ?? toRecord(rootOrOptions);

  const role = opts ? normalizeString(opts.role) : null;
  const packId = opts ? normalizeString(opts.packId) : null;
  const allowedExts = collectAllowedExtensions(opts);

  const includeImports = !rootPath || matchesRootPrefix(rootPath, BROWSER_IMPORTS_ROOT);
  const includePacks = !rootPath || matchesRootPrefix(rootPath, BROWSER_PACKS_ROOT);

  const results: string[] = [];

  if (includeImports && !packId) {
    for (const blob of safeImportedBlobs(deps)) {
      if (!blob || typeof blob.fileName !== 'string' || !blob.fileName.trim()) continue;
      const name = blob.fileName.trim();
      if (role && !matchesRole(name, role)) continue;
      if (allowedExts && !allowedExts.has(extractExtension(name))) continue;
      results.push(`${BROWSER_IMPORTS_ROOT}/${encodeUriPath(name)}`);
    }
  }

  if (includePacks && !role) {
    for (const id of safeCachedPackIds(deps)) {
      if (packId && id.toLowerCase() !== packId) continue;
      const entryName = `${id}.bin`;
      if (allowedExts && !allowedExts.has(extractExtension(entryName))) continue;
      results.push(`${BROWSER_PACKS_ROOT}/${encodeURIComponent(id)}.bin`);
    }
  }

  return results;
}
