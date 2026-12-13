/**
 * S-223 / 2B (D-094): the instrument pack scan, done in MAIN and cached there.
 *
 * The instrument panel used to walk its pack from the renderer — one `listAudioFiles` (a v3 pack is
 * ~68K audio paths) plus one `readTextFile` per flat prompt and per manifest (~5.5K) — and cached the
 * result in renderer memory, so every page load rescanned (S-219: twice in 28 minutes, minutes each).
 * `scanInstrumentLibrary` does the same walk and reads here, once per pack version, and every later
 * call (a reload, a relaunch of the window) is answered from this cache.
 *
 * Equivalence with the plugin's own walk (sas-instrument-plugin `walkLibrary`) is the contract:
 *   - the SAME walker as `listAudioFiles` (`walkAudioFiles`): flat entries come in walk order, folders
 *     in first-seen order (the library's `all` is not sorted);
 *   - paths relative to the root; < 2 segments ignored; any `_`-prefixed segment skipped;
 *     2 segments → flat (its `<name>.txt` read as-is); ≥ 3 → a `<category>/<subdir>` manifest folder;
 *   - a manifest is trimmed to the fields the plugin uses, but NOT validated: `schema_version` and
 *     `zones` are copied as they are (the plugin validates).
 * Pure fs + an in-process cache; never throws for one bad folder.
 */
// 'fs/promises', exactly as listAudioFiles always imported it (the same module — and the same mock target).
import * as fs from 'fs/promises';
import * as path from 'path';
import { toPosixPath } from '../../shared/paths';
import type { InstrumentLibraryScan, InstrumentManifestFields } from '../../shared/types/plugin-sdk.types';

/**
 * Every file under `rootPath` with one of `extensions`, as posix paths, in walk order (readdir order,
 * depth-first as directories are met). THE walker of `listAudioFiles` and of the scan — one order.
 */
export async function walkAudioFiles(rootPath: string, extensions: readonly string[], recursive: boolean): Promise<string[]> {
  const exts = extensions.map((e) => e.toLowerCase());
  const results: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable / missing — degrade silently
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recursive) await walk(full);
      } else if (entry.isFile()) {
        if (exts.includes(path.extname(entry.name).toLowerCase())) {
          // Plugins string-parse these paths assuming '/' separators — the same shape on every OS.
          results.push(toPosixPath(full));
        }
      }
    }
  }
  await walk(rootPath);
  return results;
}

/** The plugin's path join: '/'-separated, no doubled or trailing separators. */
function joinPosix(...segments: string[]): string {
  return segments
    .map((s, i) => (i === 0 ? s.replace(/\/+$/, '') : s.replace(/^\/+|\/+$/g, '')))
    .filter((s) => s.length > 0)
    .join('/');
}

function relativeTo(absPath: string, rootPath: string): string | null {
  // The walker answers posix paths; a native win32 root (`C:\…`) must match them too.
  const root = toPosixPath(rootPath).replace(/\/+$/, '');
  if (!absPath.startsWith(`${root}/`)) return null;
  return absPath.slice(root.length + 1);
}

async function readText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

/** The fields the plugin uses — copied as they are (present keys only), never validated. */
export function trimManifest(parsed: unknown): InstrumentManifestFields | null {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const m = parsed as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['schema_version', 'instrument_id', 'category_display', 'open_ended', 'prompt', 'zones']) {
    if (key in m) out[key] = m[key];
  }
  return out as unknown as InstrumentManifestFields;
}

async function packVersion(root: string): Promise<string> {
  const raw = await readText(joinPosix(root, '_pack-version.json'));
  if (!raw) return '';
  try {
    const v = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

/** Run `fn` over `items` with at most `limit` in flight, keeping order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()));
  return out;
}

const READ_CONCURRENCY = 32;

/** The uncached scan (see the module doc for the rules). */
export async function scanInstrumentLibraryUncached(root: string): Promise<InstrumentLibraryScan> {
  const version = await packVersion(root);
  const samplePaths = await walkAudioFiles(root, ['.wav', '.flac'], true);
  const flatSpecs: Array<{ categoryId: string; filename: string }> = [];
  const folderKeys = new Set<string>(); // "<category>/<subdir>", first-seen order
  for (const samplePath of samplePaths) {
    const rel = relativeTo(samplePath, root);
    if (!rel) continue;
    const segments = rel.split('/').filter(Boolean);
    if (segments.length < 2) continue;
    if (segments.some((s) => s.startsWith('_'))) continue;
    if (segments.length === 2) flatSpecs.push({ categoryId: segments[0], filename: segments[1] });
    else folderKeys.add(`${segments[0]}/${segments[1]}`);
  }
  const flat = await mapLimited(flatSpecs, READ_CONCURRENCY, async ({ categoryId, filename }) => ({
    categoryId,
    filename,
    prompt: await readText(joinPosix(root, categoryId, `${filename.replace(/\.(wav|flac)$/i, '')}.txt`)),
  }));
  const folders = await mapLimited([...folderKeys], READ_CONCURRENCY, async (key): Promise<InstrumentLibraryScan['folders'][number]> => {
    const [categoryId, subdir] = key.split('/');
    const raw = await readText(joinPosix(root, categoryId, subdir, 'manifest.json'));
    if (raw === null) return { categoryId, subdir, manifest: null, error: 'no readable manifest.json' };
    try {
      return { categoryId, subdir, manifest: trimManifest(JSON.parse(raw)) };
    } catch (err) {
      return { categoryId, subdir, manifest: null, error: (err as Error).message };
    }
  });
  return { root, version, flat, folders };
}

/**
 * The cache key of a root: its pack version, or — a root without `_pack-version.json` (a user pack) —
 * the mtimes of the root and its category directories (an instrument added or removed moves them).
 */
async function cacheKeyOf(root: string): Promise<string> {
  const version = await packVersion(root);
  if (version) return `v:${version}`;
  const stamps: string[] = [];
  try {
    stamps.push(String((await fs.stat(root)).mtimeMs));
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const st = await fs.stat(path.join(root, entry.name)).catch(() => null);
      stamps.push(`${entry.name}:${st ? st.mtimeMs : 'x'}`);
    }
  } catch {
    stamps.push('missing');
  }
  return `m:${stamps.join('|')}`;
}

const cache = new Map<string, { key: string; scan: Promise<InstrumentLibraryScan> }>();

/**
 * The scan of `root`, from main's cache when its key still holds (single-flight: concurrent first calls
 * share one scan; a failed scan is evicted). `refresh` scans again.
 */
export async function scanInstrumentLibrary(root: string, opts: { refresh?: boolean } = {}): Promise<InstrumentLibraryScan> {
  const normalized = root.replace(/\/+$/, '') || root;
  const key = await cacheKeyOf(normalized);
  const cached = cache.get(normalized);
  if (cached && cached.key === key && opts.refresh !== true) return cached.scan;
  const scan = scanInstrumentLibraryUncached(normalized);
  const entry = { key, scan };
  cache.set(normalized, entry);
  scan.catch(() => {
    if (cache.get(normalized) === entry) cache.delete(normalized);
  });
  const result = await scan;
  return { ...result, root };
}

/** Tests: forget every cached scan. */
export function resetInstrumentLibraryScanCache(): void {
  cache.clear();
}
