/**
 * S-483 (L5 slice S2, doc 12 §2.5; 09 §3): the library index of core projects.
 *
 * The app owns it: the core's LivePathGuard refuses the app's data folder, and the core has no library code. It is a
 * separate better-sqlite3 file (`<userData>/library.db`), NOT the music DB and not run through migration-runner.ts.
 * It holds no truth: every package-derived column is re-read from the package itself, so `rebuild(roots)` gives the
 * same rows as the live index (09 §7 item 5, pinned by library-index-rebuild.test.ts).
 *
 * One table, `projects`:
 *   path         the package folder, CANONICAL (realpath: the core resolves every symlink, `guard::resolve`, so its
 *                reply path and a scan of a symlinked root must land on the same key; red team S5). The PRIMARY KEY:
 *                a Finder duplicate or a copy left by a failed save-as holds its source's uuid (ADR 0006 C-7
 *                as-built note), so the uuid cannot be the key; it is indexed and a duplicate is reported
 *   uuid         project.json `id`
 *   name         project.json `name`
 *   tempo        project.json `tempo`
 *   updated_at   manifest.json `savedAt` (the last commit)
 *   project_sha  the sha256 the manifest lists for project.json: a refresh whose manifest lists the same hash keeps
 *                name and tempo without re-reading and re-hashing project.json (red team S8)
 *   last_opened  app-local (an open in this app); kept across a rebuild, never derived from the package
 *   thumbnail    app-local; always null for now
 *
 * And `removed_paths` (#139 M2; Steve, D-691 "Remember removals (Recommended)"): the CANONICAL path of every package
 * the user removed from the list (`project_delete` / Remove from list, D-681). `rebuild` skips them, so a removed
 * project whose folder still sits in the default projects folder does not come back by itself at the next launch;
 * opening that folder again (`recordOpened`: File > Open, open_project, a save-as onto it) clears the record. App-local,
 * like `last_opened`: the package folder is never touched by any of it.
 *
 * A reader never locks (09 §2.3): it reads `manifest.json` and only the files it lists, verifies each hash, and falls
 * back to `manifest.prev.json`. A listed file is accepted at its path or in the commit journal, where the core keeps
 * the outgoing version of a replaced file under its hash: `.commit/prev/<sha256>` (`crates/package/src/package.rs`
 * `JOURNAL`, red team S1).
 */

import Database from 'better-sqlite3';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { getConsistentUserDataPath } from '../../shared/paths';
import { isSasprojectPath } from '../../shared/types/project-ref';
import { canonicalPackagePath } from './package-path';

export { canonicalPackagePath };

/** The manifest schema this app reads (`sas_package::SCHEMA`). A newer major is listed but not read. */
export const SUPPORTED_PACKAGE_SCHEMA = 'sas-project/1';

/** The core's commit journal folder inside a package (`package.rs` `JOURNAL`). */
export const COMMIT_JOURNAL = path.join('.commit', 'prev');

/** How deep `rebuild` looks under each root for packages (it never descends into a package). */
export const REBUILD_SCAN_DEPTH = 4;

const INDEX_SCHEMA_VERSION = 1;

export interface LibraryProjectRow {
  path: string;
  uuid: string;
  name: string;
  tempo: number | null;
  updatedAt: string | null;
  lastOpened: string | null;
  thumbnail: string | null;
}

export interface PackageSummary {
  path: string;
  uuid: string;
  name: string;
  tempo: number | null;
  savedAt: string | null;
  formatVersion: number | null;
  generation: number | null;
  /** The sha256 the verifying manifest lists for project.json. */
  projectSha: string;
  /** True when manifest.json did not verify and manifest.prev.json was used. */
  fellBack: boolean;
  /** Why the newest save could not be read although it is there (held by a program, a drive that does not answer): this is an older one. */
  unread?: string;
}

export type PackageReadResult = { ok: true; summary: PackageSummary } | { ok: false; missing: boolean; error: string };

/** What a reader already knows of a package (an index row), so an unchanged project.json is not re-read. */
export interface KnownPackage {
  projectSha: string;
  uuid: string;
  name: string;
  tempo: number | null;
}

/** The fallback a caller knows from the open (the snapshot), for a package whose files cannot be read yet. */
export interface KnownProjectFields {
  uuid: string;
  name: string;
  tempo: number | null;
}

export interface RebuildReport {
  scanned: number;
  upserted: number;
  removed: string[];
  /** Re-read S-E: packages whose folder or volume is absent (an unmounted drive): kept, shown as missing. */
  unavailable: string[];
  unreadable: Array<{ path: string; error: string }>;
  duplicateUuids: string[];
  /** D-691: packages found that the user removed from the list (not listed again until opened). */
  skippedRemoved: string[];
}

type FileTable = Record<string, { sha256?: unknown; size?: unknown }>;

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Why a file that is there gives nothing now, or null: it is not there. No damage, and no sign that the project is gone. */
function unreadWhy(err: unknown): string | null {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return !code || code === 'ENOENT' || code === 'ENOTDIR' ? null : code;
}

/** A listed file's bytes, verified against the manifest entry, at its path or in the journal under its hash. */
function readListedFile(pkg: string, rel: string, files: FileTable, unread: (why: string) => void): Buffer | null {
  const entry = files[rel];
  if (!entry || typeof entry.sha256 !== 'string') return null;
  for (const candidate of [path.join(pkg, rel), path.join(pkg, COMMIT_JOURNAL, entry.sha256)]) {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(candidate);
    } catch (e) {
      const why = unreadWhy(e);
      if (why) unread(why);
      continue;
    }
    if (typeof entry.size === 'number' && bytes.length !== entry.size) continue;
    if (sha256(bytes) === entry.sha256) return bytes;
  }
  return null;
}

function summaryFromManifest(pkg: string, manifest: unknown, fellBack: boolean, unread: (why: string) => void, known?: KnownPackage): PackageSummary | string {
  if (!isRecord(manifest)) return 'manifest is not an object';
  if (manifest.schema !== SUPPORTED_PACKAGE_SCHEMA) return `schema ${String(manifest.schema)} is not ${SUPPORTED_PACKAGE_SCHEMA}`;
  if (!isRecord(manifest.files)) return 'manifest has no file table';
  const files = manifest.files as FileTable;
  const listed = files['project.json'];
  if (!listed || typeof listed.sha256 !== 'string') return 'the manifest lists no project.json';
  const head = {
    path: pkg,
    savedAt: typeof manifest.savedAt === 'string' ? manifest.savedAt : null,
    formatVersion: typeof manifest.formatVersion === 'number' ? manifest.formatVersion : null,
    generation: typeof manifest.generation === 'number' ? manifest.generation : null,
    projectSha: listed.sha256,
    fellBack,
  };
  // S8: the same project.json as last read: its fields are known, nothing is read or hashed.
  if (known && known.projectSha === listed.sha256) return { ...head, uuid: known.uuid, name: known.name, tempo: known.tempo };
  const bytes = readListedFile(pkg, 'project.json', files, unread);
  if (!bytes) return 'project.json is missing or does not match the manifest';
  let doc: unknown;
  try {
    doc = JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return 'project.json is not JSON';
  }
  if (!isRecord(doc) || typeof doc.id !== 'string' || doc.id.length === 0) return 'project.json has no id';
  const tempo = typeof doc.tempo === 'number' && Number.isFinite(doc.tempo) ? doc.tempo : null;
  return { ...head, uuid: doc.id, name: typeof doc.name === 'string' ? doc.name : '', tempo };
}

/**
 * Read a package's identity without the core: manifest.json (then manifest.prev.json), then the project.json it
 * lists, hash-verified, unless `known` says the listed project.json is the one already read. Never writes, never
 * locks. The summary's `path` is canonical.
 */
export function readPackageSummary(packagePath: string, known?: KnownPackage): PackageReadResult {
  const pkg = canonicalPackagePath(packagePath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(pkg);
  } catch (e) {
    const why = unreadWhy(e);
    return why ? { ok: false, missing: false, error: `the package folder cannot be read now (${why})` } : { ok: false, missing: true, error: 'the package folder does not exist' };
  }
  if (!stat.isDirectory()) return { ok: false, missing: false, error: 'not a folder' };
  const errors: string[] = [];
  let unread: string | undefined;
  const note = (why: string): void => { unread ??= why; };
  for (const [name, fellBack] of [['manifest.json', false], ['manifest.prev.json', true]] as const) {
    let manifest: unknown;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(pkg, name), 'utf8')) as unknown;
    } catch (e) {
      const why = unreadWhy(e);
      if (why) note(why);
      errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    const s = summaryFromManifest(pkg, manifest, fellBack, note, known);
    if (typeof s !== 'string') return { ok: true, summary: fellBack && unread ? { ...s, unread } : s };
    errors.push(`${name}: ${s}`);
  }
  return { ok: false, missing: false, error: errors.join('; ') };
}

/**
 * Every `*.sasproject` folder under `root`, up to `depth` levels, never descending into a package or a dot folder.
 * The paths are canonical.
 */
export function scanForPackages(root: string, depth: number = REBUILD_SCAN_DEPTH): string[] {
  const out: string[] = [];
  const walk = (dir: string, left: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (isSasprojectPath(e.name)) out.push(full);
      else if (left > 1) walk(full, left - 1);
    }
  };
  walk(canonicalPackagePath(root), depth);
  return out.sort();
}

interface DbRow {
  path: string;
  uuid: string;
  name: string;
  tempo: number | null;
  updated_at: string | null;
  project_sha: string | null;
  last_opened: string | null;
  thumbnail: string | null;
}

function toRow(r: DbRow): LibraryProjectRow {
  return {
    path: r.path,
    uuid: r.uuid,
    name: r.name,
    tempo: r.tempo,
    updatedAt: r.updated_at,
    lastOpened: r.last_opened,
    thumbnail: r.thumbnail,
  };
}

export class LibraryIndex {
  private readonly db: Database.Database;

  constructor(readonly dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    const version = this.db.pragma('user_version', { simple: true }) as number;
    if (version > INDEX_SCHEMA_VERSION) {
      this.db.close();
      throw new Error(`library index ${dbPath} is version ${version}, newer than this app's ${INDEX_SCHEMA_VERSION}`);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        path        TEXT PRIMARY KEY,
        uuid        TEXT NOT NULL,
        name        TEXT NOT NULL,
        tempo       REAL,
        updated_at  TEXT,
        project_sha TEXT,
        last_opened TEXT,
        thumbnail   TEXT
      );
      CREATE INDEX IF NOT EXISTS projects_uuid ON projects(uuid);
      CREATE TABLE IF NOT EXISTS removed_paths (
        path        TEXT PRIMARY KEY,
        removed_at  TEXT NOT NULL
      );
    `);
    this.db.pragma(`user_version = ${INDEX_SCHEMA_VERSION}`);
  }

  private raw(key: string): DbRow | undefined {
    return this.db.prepare('SELECT * FROM projects WHERE path = ?').get(key) as DbRow | undefined;
  }

  private upsert(s: { path: string; uuid: string; name: string; tempo: number | null; updatedAt: string | null; projectSha: string | null }): void {
    this.db
      .prepare(
        `INSERT INTO projects (path, uuid, name, tempo, updated_at, project_sha)
         VALUES (@path, @uuid, @name, @tempo, @updatedAt, @projectSha)
         ON CONFLICT(path) DO UPDATE SET uuid = excluded.uuid, name = excluded.name, tempo = excluded.tempo,
           updated_at = excluded.updated_at, project_sha = excluded.project_sha`
      )
      .run(s);
  }

  /** Read the package (skipping an unchanged project.json) and upsert its row. */
  private refreshKey(key: string): PackageReadResult {
    const row = this.raw(key);
    const known: KnownPackage | undefined =
      row?.project_sha ? { projectSha: row.project_sha, uuid: row.uuid, name: row.name, tempo: row.tempo } : undefined;
    const r = readPackageSummary(key, known);
    // The list knows the newer save already: its name and time stay until that one can be read again.
    if (r.ok && r.summary.unread && row) return { ok: false, missing: false, error: `the newest save cannot be read now (${r.summary.unread})` };
    if (r.ok) {
      const s = r.summary;
      this.upsert({ path: s.path, uuid: s.uuid, name: s.name, tempo: s.tempo, updatedAt: s.savedAt, projectSha: s.projectSha });
    }
    return r;
  }

  /**
   * Re-read the package and update its row (the live write on open and on `projectCommitted`). Returns false when
   * the package could not be read, or (with `onlyIfPresent`) when it has no row: a project removed from the list
   * while open stays removed (red team N2).
   */
  refreshFromPackage(packagePath: string, opts?: { onlyIfPresent?: boolean }): boolean {
    const key = canonicalPackagePath(packagePath);
    if (opts?.onlyIfPresent && !this.raw(key)) return false;
    return this.refreshKey(key).ok;
  }

  /** The open's write: the package's row (from the package, else from what the open knew) and `last_opened`. */
  recordOpened(packagePath: string, known: KnownProjectFields, openedAtIso: string): LibraryProjectRow {
    const key = canonicalPackagePath(packagePath);
    // D-691: opening the folder again brings a removed project back to the list
    this.db.prepare('DELETE FROM removed_paths WHERE path = ?').run(key);
    if (!this.refreshKey(key).ok) {
      const existing = this.raw(key);
      this.upsert({
        path: key,
        uuid: known.uuid,
        name: known.name,
        tempo: known.tempo,
        updatedAt: existing?.updated_at ?? null,
        projectSha: null,
      });
    }
    this.db.prepare('UPDATE projects SET last_opened = ? WHERE path = ?').run(openedAtIso, key);
    const row = this.get(key);
    if (!row) throw new Error(`library index: no row for ${key} after the open`);
    return row;
  }

  /** Remove a package's row (Remove from list, or a package gone). The folder is never touched. */
  remove(packagePath: string): boolean {
    return this.db.prepare('DELETE FROM projects WHERE path = ?').run(canonicalPackagePath(packagePath)).changes > 0;
  }

  /**
   * D-691 (#139 M2): the user's Remove from list. Removes the row AND remembers the canonical path, so `rebuild` does
   * not list the package again; `recordOpened` of the same folder forgets the record. The folder is never touched.
   */
  removeAndRemember(packagePath: string, removedAtIso: string): boolean {
    const key = canonicalPackagePath(packagePath);
    let removed = false;
    this.db.transaction((): void => {
      removed = this.db.prepare('DELETE FROM projects WHERE path = ?').run(key).changes > 0;
      this.db
        .prepare('INSERT INTO removed_paths (path, removed_at) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET removed_at = excluded.removed_at')
        .run(key, removedAtIso);
    })();
    return removed;
  }

  /** True when the user removed this package from the list and has not opened it since (D-691). */
  isRemembered(packagePath: string): boolean {
    return this.db.prepare('SELECT 1 FROM removed_paths WHERE path = ?').get(canonicalPackagePath(packagePath)) !== undefined;
  }

  /** The remembered removals (canonical paths, sorted). */
  rememberedRemovals(): string[] {
    return (this.db.prepare('SELECT path FROM removed_paths ORDER BY path').all() as Array<{ path: string }>).map((r) => r.path);
  }

  get(packagePath: string): LibraryProjectRow | null {
    const r = this.raw(canonicalPackagePath(packagePath));
    return r ? toRow(r) : null;
  }

  /** Every row, most recently changed first (the later of updated_at and last_opened), then by path. */
  list(): LibraryProjectRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM projects ORDER BY MAX(COALESCE(updated_at, ''), COALESCE(last_opened, '')) DESC, path ASC`)
      .all() as DbRow[];
    return rows.map(toRow);
  }

  /** Uuids held by more than one row (a Finder duplicate, or a save-as copy that kept its source's id). */
  duplicateUuids(): string[] {
    const rows = this.db
      .prepare('SELECT uuid FROM projects GROUP BY uuid HAVING COUNT(*) > 1 ORDER BY uuid')
      .all() as Array<{ uuid: string }>;
    return rows.map((r) => r.uuid);
  }

  /**
   * Rebuild from the packages: every package under `roots` plus every path already indexed. Package-derived columns
   * are re-read (an unchanged project.json is not re-hashed); `last_opened` and `thumbnail` (app-local) are kept for a
   * path already indexed. A package whose PARENT folder exists but which itself is gone is removed. A package whose
   * parent is absent too (an unmounted volume, a folder not there right now) keeps its row (re-read S-E: the list
   * shows it as missing, and its app-local columns survive). An unreadable package keeps its row and is reported.
   * D-691: a package the user removed from the list (`removeAndRemember`) is skipped (`skippedRemoved`) until it is
   * opened again; a remembered path whose folder is gone while its parent exists is forgotten (nothing left to hide).
   */
  rebuild(roots: readonly string[]): RebuildReport {
    const report: RebuildReport = { scanned: 0, upserted: 0, removed: [], unavailable: [], unreadable: [], duplicateUuids: [], skippedRemoved: [] };
    const remembered = new Set(this.rememberedRemovals());
    const paths = new Set<string>();
    for (const root of roots) for (const p of scanForPackages(root)) paths.add(p);
    for (const row of this.db.prepare('SELECT path FROM projects').all() as Array<{ path: string }>) paths.add(row.path);
    const run = this.db.transaction((): void => {
      for (const p of remembered) {
        if (!fs.existsSync(p) && fs.existsSync(path.dirname(p))) this.db.prepare('DELETE FROM removed_paths WHERE path = ?').run(p);
      }
      for (const p of [...paths].sort()) {
        if (remembered.has(p)) {
          report.skippedRemoved.push(p);
          continue;
        }
        report.scanned++;
        const r = this.refreshKey(p);
        if (r.ok) report.upserted++;
        else if (r.missing) {
          if (!fs.existsSync(path.dirname(p))) report.unavailable.push(p);
          else if (this.db.prepare('DELETE FROM projects WHERE path = ?').run(p).changes > 0) report.removed.push(p);
        } else report.unreadable.push({ path: p, error: r.error });
      }
    });
    run();
    report.duplicateUuids = this.duplicateUuids();
    return report;
  }

  /** A canonical text of every row (sorted by path), for the rebuild identity test and diagnostics. */
  dump(): string {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY path').all() as DbRow[];
    return rows
      .map((r) => JSON.stringify([r.path, r.uuid, r.name, r.tempo, r.updated_at, r.project_sha, r.last_opened, r.thumbnail]))
      .join('\n');
  }

  close(): void {
    if (this.db.open) this.db.close();
  }
}

/** `<userData>/library.db` (09 §3). */
export function defaultLibraryIndexPath(): string {
  return path.join(getConsistentUserDataPath(), 'library.db');
}

let shared: LibraryIndex | null = null;
let sharedPathOverride: string | null = null;

/** The app's index, opened on first use (only core-mode paths reach it, so a flag-off run never creates the file). */
export function getLibraryIndex(): LibraryIndex {
  if (!shared) shared = new LibraryIndex(sharedPathOverride ?? defaultLibraryIndexPath());
  return shared;
}

/** The index if it was opened this run (the quit closes it; nothing is created). */
export function peekLibraryIndex(): LibraryIndex | null {
  return shared;
}

export function closeLibraryIndex(): void {
  shared?.close();
  shared = null;
}

/** Test seam: point the shared index at a scratch file (null restores the default). */
export function setLibraryIndexPathForTests(dbPath: string | null): void {
  closeLibraryIndex();
  sharedPathOverride = dbPath;
}
