/**
 * Dependency-free file:// URL helpers, shared by main AND renderer code
 * (CrashInfo builds a file URL in the renderer, where node:url is
 * unavailable). `platform` is injectable so Windows behavior is unit-testable
 * from macOS/Linux — same pattern as toPosixPath in shared/paths.ts.
 *
 * Semantics mirror node:url's fileURLToPath/pathToFileURL; a parity test in
 * __tests__/file-url.win32-sim.test.ts pins the host-platform branch against
 * the real node:url implementation so the two can't drift.
 *
 * Why this exists: `url.slice('file://'.length)` — the pattern these helpers
 * replace — yields `/C:/a b/x.wav` on Windows (leading slash before the drive
 * letter), and string-concatenated `file://${winPath}` parses the drive
 * letter as the URL host. Both break every consumer on win32.
 */

export function isFileUrl(value: string): boolean {
  return /^file:\/\//iu.test(value);
}

/**
 * Percent-encode a path for the pathname slot of a file:// URL.
 * encodeURI covers spaces/unicode/controls and escapes literal '%'; '?' and
 * '#' are URI delimiters encodeURI leaves alone, so they get escaped here —
 * matching node's pathToFileURL output.
 */
function encodeFileUrlPath(p: string): string {
  return encodeURI(p).replace(/[?#]/gu, (c: string) => (c === '?' ? '%3F' : '%23'));
}

/**
 * Convert an absolute filesystem path to a file:// URL.
 *
 * - POSIX: `/a b/x.wav` → `file:///a%20b/x.wav`
 * - win32 drive: `C:\a b\x.wav` → `file:///C:/a%20b/x.wav` (three slashes —
 *   without the empty authority the drive letter would parse as the host)
 * - win32 UNC: `\\host\share\x.wav` → `file://host/share/x.wav`
 * - Already a file:// URL: returned unchanged (pass-through convenience).
 *
 * Throws TypeError on relative paths: a silently-wrong URL is worse than a
 * loud error at the call site.
 */
export function pathToFileUrl(
  inputPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (isFileUrl(inputPath)) return inputPath;

  if (platform === 'win32') {
    const posix = inputPath.replace(/\\/gu, '/');
    if (posix.startsWith('//')) {
      // UNC //host/share/... → file://host/share/...
      return `file:${encodeFileUrlPath(posix)}`;
    }
    if (/^[A-Za-z]:/u.test(posix)) {
      return `file:///${encodeFileUrlPath(posix)}`;
    }
    if (posix.startsWith('/')) {
      // POSIX-shaped absolute path on win32 (drive-relative): same URL shape
      // it would get on mac, matching audio-preview-service's historical
      // behavior.
      return `file://${encodeFileUrlPath(posix)}`;
    }
    throw new TypeError(`pathToFileUrl requires an absolute path, got: ${inputPath}`);
  }

  if (!inputPath.startsWith('/')) {
    throw new TypeError(`pathToFileUrl requires an absolute path, got: ${inputPath}`);
  }
  return `file://${encodeFileUrlPath(inputPath)}`;
}

/**
 * Convert a file:// URL to a filesystem path.
 *
 * - POSIX: `file:///a%20b/x.wav` → `/a b/x.wav` (host must be empty or
 *   `localhost`)
 * - win32 drive: `file:///C:/a%20b/x.wav` → `C:\a b\x.wav`
 * - win32 UNC: `file://host/share/x.wav` → `\\host\share\x.wav`
 * - Lenient on the malformed two-slash drive form legacy call sites produced
 *   (`file://C:/...` / `file://C:\...`): canonicalized before parsing.
 *
 * Throws TypeError on non-file URLs, foreign hosts (POSIX), and
 * percent-encoded path separators (%2F, and %5C on win32) — mirroring
 * node:url, which rejects those because decoding them would silently change
 * the directory structure.
 */
export function fileUrlToPath(
  fileUrl: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!isFileUrl(fileUrl)) {
    throw new TypeError(`Not a file URL: ${fileUrl}`);
  }
  // file://C:/... → file:///C:/... so the drive doesn't parse as a host.
  const canonical = fileUrl.replace(/^file:\/\/(?=[A-Za-z]:)/iu, 'file:///');

  // WHATWG URL treats '\' as '/' in file URLs, so backslash forms parse too.
  const parsed = new URL(canonical);

  if (/%2f/iu.test(parsed.pathname) || (platform === 'win32' && /%5c/iu.test(parsed.pathname))) {
    throw new TypeError(`File URL must not include encoded path separators: ${fileUrl}`);
  }

  const decoded = decodeURIComponent(parsed.pathname);

  if (platform === 'win32') {
    if (parsed.hostname && parsed.hostname !== 'localhost') {
      // UNC: file://host/share/... → \\host\share\...
      return `\\\\${parsed.hostname}${decoded.replace(/\//gu, '\\')}`;
    }
    // Strip the authority-slot slash in front of a drive letter, then flip
    // separators. A drive-less (POSIX-shaped) path keeps its leading slash.
    return decoded.replace(/^\/(?=[A-Za-z]:)/u, '').replace(/\//gu, '\\');
  }

  if (parsed.hostname && parsed.hostname !== 'localhost') {
    throw new TypeError(`File URL host must be "localhost" or empty on this platform: ${fileUrl}`);
  }
  return decoded;
}

/**
 * Non-throwing variant for tool handlers fed agent-supplied strings: returns
 * null when the input is not a file:// URL or fails to parse, so callers can
 * fall back instead of erroring mid-handler.
 */
export function tryFileUrlToPath(
  fileUrl: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!isFileUrl(fileUrl)) return null;
  try {
    return fileUrlToPath(fileUrl, platform);
  } catch {
    return null;
  }
}
