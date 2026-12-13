/**
 * Audio path portability helpers — relative-path storage + runtime resolution
 * for audio_tracks file paths ('./…' project-relative, '~app/…'
 * userData-relative, legacy absolute).
 *
 * Deliberately a LIGHT module (path + shared/paths only): the canonical home
 * was audio-texture-service.ts, whose import chain (audio-tool-installer →
 * electron-store) crashes at module load inside non-mocking jest tests — the
 * same class of problem bundle-integrity.ts / zip-utils.ts were extracted to
 * avoid. audio-texture-service re-exports both functions so its callers are
 * unchanged.
 */

import * as path from 'path';
import { getConsistentUserDataPath, toPosixPath } from '../../shared/paths';

/**
 * Prefix test for "is this file under this directory".
 *
 * win32 needs case- and separator-insensitivity: the same directory
 * legitimately arrives as `C:\Users\…` from one API and `c:/users/…` from
 * another, and an exact startsWith silently fell through to storing an
 * ABSOLUTE path — a document that breaks on every other machine.
 * `platform` is injectable for cross-platform unit tests only.
 */
function isPathPrefix(
  child: string,
  parent: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform === 'win32') {
    const canon = (s: string): string => s.toLowerCase().replace(/\//gu, '\\');
    return canon(child).startsWith(canon(parent));
  }
  return child.startsWith(parent);
}

/**
 * A stored relative path back to native separators. Stored form is posix
 * ('/') going forward; rows written by Windows builds before the
 * normalization used '\'. Both are OUR generated separators — never user
 * filenames containing literal backslashes — so treating either as a
 * separator is safe, and is what lets a Windows-authored .sasproj open on
 * macOS.
 */
function storedRelToNative(rel: string, sep: string): string {
  return rel.split(/[\\/]/u).join(sep);
}

/**
 * Convert absolute path to relative path for database storage.
 * This makes paths portable when project folders are moved — and, because the
 * stored form is ALWAYS posix-separated, when a document moves across OSes.
 */
export function toRelativePath(
  absolutePath: string,
  projectDir: string | null,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  // Project-relative paths (preferred)
  if (projectDir && isPathPrefix(absolutePath, projectDir, platform)) {
    return './' + toPosixPath(p.relative(projectDir, absolutePath), platform);
  }
  // App-relative paths (fallback for when no project is bound) - use consistent path for dev/prod
  const userData = getConsistentUserDataPath();
  if (isPathPrefix(absolutePath, userData, platform)) {
    return '~app/' + toPosixPath(p.relative(userData, absolutePath), platform);
  }
  // Shouldn't happen, but return as-is
  return absolutePath;
}

/**
 * Resolve relative path to absolute path at runtime
 * Handles legacy absolute paths for backwards compatibility
 */
export function resolveAudioPath(
  relativePath: string,
  projectDir: string | null,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!relativePath) return '';
  const p = platform === 'win32' ? path.win32 : path.posix;

  // Project-relative paths
  if (relativePath.startsWith('./')) {
    if (!projectDir) {
      console.warn('[AudioPath] Project-relative path but no project bound:', relativePath);
      return ''; // Can't resolve without project
    }
    return p.join(projectDir, storedRelToNative(relativePath.substring(2), p.sep));
  }

  // App-relative paths - use consistent path for dev/prod
  if (relativePath.startsWith('~app/')) {
    return p.join(getConsistentUserDataPath(), storedRelToNative(relativePath.substring(5), p.sep));
  }

  // Legacy absolute path (for existing data) - return as-is
  return relativePath;
}
