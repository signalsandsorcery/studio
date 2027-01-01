/**
 * User Sample Library Service
 *
 * Owns `<userData>/user-samples/` — the home of sample packs the USER imports
 * (their own collections), strictly separate from stock content:
 *
 *   <userData>/user-samples/            <- this service (never touched by pack
 *     _alias-overrides.json                installs or library sync)
 *     drums/<slug>/                     <- one imported pack = one resolver root
 *       _pack-version.json              <- marker, same shape as stock packs
 *       _import-manifest.json           <- THE pack registry (no DB table)
 *       <role>/<file>.wav (+ .txt)
 *     instruments/<slug>/
 *       _pack-version.json
 *       _import-manifest.json
 *       <category>/<instrument-id>/manifest.json + sample
 *
 *   <userData>/sample-packs/            <- stock packs (PackDownloadService;
 *                                          rm -rf'd on every (re)install)
 *   <userData>/samples/                 <- user clips (sample-ingestion-service)
 *
 * Design notes:
 *  - The `_import-manifest.json` files ARE the registry. Deleting a pack folder
 *    in Finder removes the pack cleanly on next scan (self-healing, mirrors the
 *    stock packs' marker-as-source-of-truth philosophy). Backing up the whole
 *    `user-samples/` tree captures everything, including learned alias
 *    overrides.
 *  - `_pack-version.json` is bumped on EVERY pack mutation — it is the
 *    instrument-resolver's per-root cache key, so bumping invalidates exactly
 *    that pack's cache.
 *  - Library changes broadcast on the EXISTING `pack:progress` channel with
 *    synthetic packIds (`user:drums` / `user:instruments`) so plugin panels
 *    refresh through the same subscription they already hold for stock packs.
 */

import * as fs from 'fs';
import * as fsSync from 'fs';
import { retryOnBusy } from '../../shared/retry-fs';
import * as path from 'path';
import * as crypto from 'crypto';
import archiver from 'archiver';
import yauzl from 'yauzl';
import { BrowserWindow } from 'electron';
import { getConsistentUserDataPath } from '../../shared/paths';
import {
  userSamplesChangedPackId,
  USER_SAMPLE_KINDS,
  type UserSampleKind,
} from '../../shared/constants/user-sample-import';
import type {
  UserImportManifest,
  UserPackVersionMarker,
  RemovedUserPack,
  UserSamplePackSummary,
} from '../../shared/types/user-samples.types';

const VERSION_MARKER_NAME = '_pack-version.json';
const IMPORT_MANIFEST_NAME = '_import-manifest.json';
const PROGRESS_CHANNEL = 'pack:progress';

/** In each kind's folder: the packs that were removed, each as `<its folder>~<the time in ms>`. */
const REMOVED_DIR_NAME = '.removed';

export class UserSampleLibraryService {
  /** Root for ALL user-imported packs. Sibling of sample-packs/ and samples/. */
  static getUserSamplesRoot(): string {
    return path.join(getConsistentUserDataPath(), 'user-samples');
  }

  /** Parent dir of every imported pack of `kind`. */
  static getKindRoot(kind: UserSampleKind): string {
    return path.join(this.getUserSamplesRoot(), kind);
  }

  /** Absolute path where the `_alias-overrides.json` learned mappings live. */
  static getAliasOverridesPath(): string {
    return path.join(this.getUserSamplesRoot(), '_alias-overrides.json');
  }

  /**
   * Learned folder→target overrides, keyed per kind by normalized folder token
   * (see `normalizeFolderToken`). The user's manual mapping corrections from
   * past imports; the classifier consults these first so a folder the user
   * corrected once is suggested correctly forever. Rides with backups.
   */
  static async readAliasOverrides(): Promise<Record<UserSampleKind, Record<string, string>>> {
    const empty = (): Record<UserSampleKind, Record<string, string>> => ({
      drums: {},
      instruments: {},
      loops: {},
    });
    try {
      const raw = await fs.promises.readFile(this.getAliasOverridesPath(), 'utf-8');
      const parsed = JSON.parse(raw) as Partial<Record<UserSampleKind, Record<string, string>>>;
      const out = empty();
      for (const kind of USER_SAMPLE_KINDS) {
        const m = parsed?.[kind];
        if (m && typeof m === 'object') {
          for (const [token, role] of Object.entries(m)) {
            if (typeof token === 'string' && typeof role === 'string') out[kind][token] = role;
          }
        }
      }
      return out;
    } catch {
      return empty();
    }
  }

  /** Merge new learned mappings for `kind` into `_alias-overrides.json`. */
  static async mergeAliasOverrides(
    kind: UserSampleKind,
    additions: Readonly<Record<string, string>>,
  ): Promise<void> {
    if (Object.keys(additions).length === 0) return;
    const all = await this.readAliasOverrides();
    all[kind] = { ...all[kind], ...additions };
    await fs.promises.mkdir(this.getUserSamplesRoot(), { recursive: true });
    await fs.promises.writeFile(
      this.getAliasOverridesPath(),
      JSON.stringify(all, null, 2),
      'utf-8',
    );
  }

  /**
   * Per-pack resolver roots for `kind`, sorted by folder name. A directory
   * counts as a pack iff it carries the `_pack-version.json` marker (matching
   * the stock packs' "marker is the source of truth" discipline) — half-built
   * staging dirs and stray folders are invisible to resolvers.
   */
  static async getPackRoots(kind: UserSampleKind): Promise<string[]> {
    const kindRoot = this.getKindRoot(kind);
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.promises.readdir(kindRoot, { withFileTypes: true });
    } catch {
      return []; // nothing imported yet
    }
    const roots: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
      const packRoot = path.join(kindRoot, entry.name);
      if (fsSync.existsSync(path.join(packRoot, VERSION_MARKER_NAME))) {
        roots.push(packRoot);
      }
    }
    return roots.sort();
  }

  /** Read + validate a pack's `_import-manifest.json`. Null on any problem. */
  static async readImportManifest(packRoot: string): Promise<UserImportManifest | null> {
    try {
      const raw = await fs.promises.readFile(path.join(packRoot, IMPORT_MANIFEST_NAME), 'utf-8');
      const parsed = JSON.parse(raw) as UserImportManifest;
      if (parsed?.schemaVersion !== 1 || typeof parsed.packId !== 'string') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  /** Listing for the Manage Imported Packs UI (and the import dedupe pass). */
  static async listPacks(kind?: UserSampleKind): Promise<UserSamplePackSummary[]> {
    const kinds: readonly UserSampleKind[] = kind ? [kind] : USER_SAMPLE_KINDS;
    const summaries: UserSamplePackSummary[] = [];
    for (const k of kinds) {
      for (const rootPath of await this.getPackRoots(k)) {
        const summary = await this.summarize(k, rootPath);
        if (summary) summaries.push(summary);
      }
    }
    return summaries;
  }

  private static async summarize(kind: UserSampleKind, rootPath: string): Promise<UserSamplePackSummary | null> {
    const manifest = await this.readImportManifest(rootPath);
    if (!manifest) {
      // Marker without manifest = corrupt/hand-made pack. Resolvers still
      // read it (by design), but it can't be listed or managed.
      console.warn(`[UserSampleLibrary] Pack at ${rootPath} has no readable ${IMPORT_MANIFEST_NAME}`);
      return null;
    }
    return {
      packId: manifest.packId,
      kind,
      displayName: manifest.displayName,
      slug: manifest.slug,
      rootPath,
      createdAt: manifest.createdAt,
      updatedAt: manifest.updatedAt,
      fileCount: manifest.stats.fileCount,
      totalBytes: manifest.stats.totalBytes,
      sourcePath: manifest.sourcePath,
    };
  }

  /**
   * Increment the pack's `_pack-version.json` version (creating it if absent).
   * MUST be called after every mutation of a pack's contents — the version is
   * the instrument-resolver's per-root cache key.
   */
  static async bumpPackVersion(packRoot: string, packId: string): Promise<void> {
    const markerPath = path.join(packRoot, VERSION_MARKER_NAME);
    let version = 0;
    try {
      const raw = await fs.promises.readFile(markerPath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<UserPackVersionMarker>;
      const n = parseInt(String(parsed?.version ?? '0'), 10);
      if (Number.isFinite(n)) version = n;
    } catch {
      // missing/corrupt marker — start fresh at 1
    }
    const marker: UserPackVersionMarker = {
      version: String(version + 1),
      userPack: true,
      packId,
    };
    await fs.promises.writeFile(markerPath, JSON.stringify(marker, null, 2), 'utf-8');
  }

  /**
   * Remove an imported pack (whole-pack granularity in v1): its folder moves into its kind's `.removed/`, which no
   * panel and no backup looks into, and waits there for `putBack` or `purgeRemoved`. Caller is
   * responsible for having run the usage check / confirmation UX first.
   */
  static async removePack(packId: string): Promise<{ success: boolean; movedTo?: string; error?: string }> {
    const packs = await this.listPacks();
    const pack = packs.find((p) => p.packId === packId);
    if (!pack) {
      return { success: false, error: `No imported pack with id ${packId}` };
    }
    try {
      if (pack.kind === 'loops') (await import('./loop-library')).cancelLibraryKeyAnalysis(packId);
      const aside = path.join(this.getKindRoot(pack.kind), REMOVED_DIR_NAME);
      await fs.promises.mkdir(aside, { recursive: true });
      // The time is in the name: a move leaves the folder's own times as they were.
      let at = Date.now();
      const named = (): string => path.join(aside, `${path.basename(pack.rootPath)}~${at}`);
      while (fsSync.existsSync(named())) at++;
      const movedTo = named();
      // Retried: Windows refuses to move samples the engine still holds
      // open (EBUSY/EPERM) — transient once playback lets go.
      await retryOnBusy(() => fs.promises.rename(pack.rootPath, movedTo));
      this.broadcastChanged(pack.kind, `Removed ${pack.displayName}`);
      return { success: true, movedTo };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** The packs that were removed and can still be put back, the newest first. */
  static async listRemoved(): Promise<RemovedUserPack[]> {
    const removed: RemovedUserPack[] = [];
    for (const { kind, rootPath, at } of await this.removedFolders()) {
      const summary = await this.summarize(kind, rootPath);
      if (summary) removed.push({ ...summary, removedAt: new Date(at).toISOString() });
    }
    return removed;
  }

  private static async removedFolders(): Promise<Array<{ kind: UserSampleKind; rootPath: string; at: number }>> {
    const folders: Array<{ kind: UserSampleKind; rootPath: string; at: number }> = [];
    for (const kind of USER_SAMPLE_KINDS) {
      const aside = path.join(this.getKindRoot(kind), REMOVED_DIR_NAME);
      const entries = await fs.promises.readdir(aside, { withFileTypes: true }).catch(() => [] as fsSync.Dirent[]);
      for (const entry of entries) {
        const at = /~(\d+)$/.exec(entry.name);
        if (entry.isDirectory() && at) folders.push({ kind, rootPath: path.join(aside, entry.name), at: Number(at[1]) });
      }
    }
    return folders.sort((a, b) => b.at - a.at);
  }

  /** Puts a removed pack back where it was. Of several with this id, the one removed last. */
  static async putBack(packId: string): Promise<{ success: boolean; displayName?: string; error?: string }> {
    const pack = (await this.listRemoved()).find((p) => p.packId === packId);
    if (!pack) return { success: false, error: `No removed pack with id ${packId}` };
    const home = path.join(this.getKindRoot(pack.kind), path.basename(pack.rootPath).replace(/~\d+$/, ''));
    if (fsSync.existsSync(home) || (await this.listPacks()).some((p) => p.packId === packId)) {
      return { success: false, error: `${pack.displayName} was imported again since. Remove that one first, then put this one back.` };
    }
    try {
      await retryOnBusy(() => fs.promises.rename(pack.rootPath, home));
      this.broadcastChanged(pack.kind, `Put back ${pack.displayName}`);
      return { success: true, displayName: pack.displayName };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Deletes removed packs for good: all of them, or those removed at least `olderThanDays` ago. It is the only thing
   * that deletes a pack's sounds, and it never looks outside `.removed/`.
   */
  static async purgeRemoved(olderThanDays = 0): Promise<{ purged: number; failed: Array<{ name: string; error: string }> }> {
    const failed: Array<{ name: string; error: string }> = [];
    let purged = 0;
    for (const { rootPath, at } of await this.removedFolders()) {
      if (Date.now() - at < olderThanDays * 86_400_000) continue;
      try {
        await retryOnBusy(() => fs.promises.rm(rootPath, { recursive: true, force: true }));
        purged++;
      } catch (err) {
        failed.push({ name: path.basename(rootPath), error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { purged, failed };
  }

  /**
   * Notify all renderer windows that the user library for `kind` changed.
   * Rides the existing `pack:progress` channel with a synthetic packId so
   * plugin panels reuse their stock-pack subscription (`status: 'complete'`
   * → resolver re-scan).
   */
  static broadcastChanged(kind: UserSampleKind, message = 'User sample library updated'): void {
    const payload = {
      packId: userSamplesChangedPackId(kind),
      status: 'complete',
      progress: 100,
      message,
    };
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(PROGRESS_CHANNEL, payload);
      }
    }
  }

  /** Same channel, used by long commits so the wizard can show progress. */
  static broadcastProgress(kind: UserSampleKind, progress: number, message: string): void {
    const payload = {
      packId: userSamplesChangedPackId(kind),
      status: 'installing',
      progress: Math.max(0, Math.min(100, Math.round(progress))),
      message,
    };
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(PROGRESS_CHANNEL, payload);
      }
    }
  }

  /**
   * Folder-safe slug from a display name. Never starts with `_` or `.` (the
   * resolvers skip those), never empty, lowercase kebab.
   */
  static slugify(name: string): string {
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .replace(/^[_.]+/u, '');
    return slug.length > 0 ? slug : 'pack';
  }

  /** First free slug for `kind`, suffixing -2, -3, … on collision. */
  static async ensureUniqueSlug(kind: UserSampleKind, displayName: string): Promise<string> {
    const base = this.slugify(displayName);
    const kindRoot = this.getKindRoot(kind);
    let candidate = base;
    let n = 2;
    while (fsSync.existsSync(path.join(kindRoot, candidate))) {
      candidate = `${base}-${n}`;
      n += 1;
    }
    return candidate;
  }

  // ─── Backup / Restore ──────────────────────────────────────────────────

  /**
   * Zip the ENTIRE `user-samples/` tree (audio + manifests + learned aliases)
   * to `destZipPath`. The tree is self-contained, so this is a complete,
   * portable backup. Resolves `{ success: false }` (never throws) on error.
   */
  static async backupToZip(destZipPath: string): Promise<{ success: boolean; bytes?: number; error?: string }> {
    const root = this.getUserSamplesRoot();
    if (!fsSync.existsSync(root)) {
      return { success: false, error: 'No imported samples to back up yet.' };
    }
    return new Promise((resolve) => {
      const output = fsSync.createWriteStream(destZipPath);
      const archive = archiver('zip', { zlib: { level: 6 } });
      output.on('close', () => resolve({ success: true, bytes: archive.pointer() }));
      archive.on('error', (err: Error) => resolve({ success: false, error: err.message }));
      archive.pipe(output);
      // contents of user-samples/ at the zip root, without the removed packs
      archive.directory(root, false, (entry) => (entry.name.split(/[\\/]/).includes(REMOVED_DIR_NAME) ? false : entry));
      void archive.finalize();
    });
  }

  /**
   * Restore packs from a backup zip, MERGING into the live library:
   *  - a pack already present (same packId + same file count/bytes) is skipped
   *  - a slug collision with a DIFFERENT pack gets a `-2`/`-3` suffix (and its
   *    manifest + marker packId are rewritten to match)
   *  - learned alias overrides are unioned in
   * Staged in a sibling temp dir and moved in by rename, so a malformed zip
   * never corrupts the live library.
   */
  static async restoreFromZip(
    zipPath: string,
  ): Promise<{
    success: boolean;
    imported?: number;
    skipped?: number;
    /** packIds of packs actually imported this run (skips excluded) — lets
     *  the agent tool emit one pack:installed domain event per pack. */
    importedPackIds?: string[];
    error?: string;
  }> {
    const staging = path.join(
      getConsistentUserDataPath(),
      `.user-samples-restore-${crypto.randomUUID().slice(0, 8)}`,
    );
    try {
      await this.extractZip(zipPath, staging);
      let imported = 0;
      let skipped = 0;
      const importedPackIds: string[] = [];

      for (const kind of USER_SAMPLE_KINDS) {
        const stagedKindDir = path.join(staging, kind);
        let entries: fsSync.Dirent[];
        try {
          entries = await fs.promises.readdir(stagedKindDir, { withFileTypes: true });
        } catch {
          continue; // backup had no packs of this kind
        }
        const livePacks = await this.listPacks(kind);
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
          const stagedPack = path.join(stagedKindDir, entry.name);
          if (!fsSync.existsSync(path.join(stagedPack, VERSION_MARKER_NAME))) continue;

          const manifest = await this.readImportManifest(stagedPack);
          // Identity skip: same pack already present (packId + stats match).
          const same =
            manifest &&
            livePacks.find(
              (p) =>
                p.packId === manifest.packId &&
                p.fileCount === manifest.stats.fileCount &&
                p.totalBytes === manifest.stats.totalBytes,
            );
          if (same) {
            skipped += 1;
            continue;
          }

          const displayName = manifest?.displayName ?? entry.name;
          const targetSlug = await this.ensureUniqueSlug(kind, displayName);
          await fs.promises.mkdir(this.getKindRoot(kind), { recursive: true });

          // On a slug change, rewrite the manifest + marker packId/slug so the
          // restored pack is internally consistent.
          if (manifest && targetSlug !== manifest.slug) {
            manifest.slug = targetSlug;
            manifest.packId = `user-${kind}-${targetSlug}`;
            await fs.promises.writeFile(
              path.join(stagedPack, IMPORT_MANIFEST_NAME),
              JSON.stringify(manifest, null, 2),
              'utf-8',
            );
            await fs.promises.writeFile(
              path.join(stagedPack, VERSION_MARKER_NAME),
              JSON.stringify({ version: '1', userPack: true, packId: manifest.packId }, null, 2),
              'utf-8',
            );
          }
          await retryOnBusy(() => fs.promises.rename(stagedPack, path.join(this.getKindRoot(kind), targetSlug)));
          imported += 1;
          importedPackIds.push(manifest?.packId ?? `user-${kind}-${targetSlug}`);
        }
      }

      // Merge learned alias overrides from the backup.
      const stagedAliases = path.join(staging, '_alias-overrides.json');
      if (fsSync.existsSync(stagedAliases)) {
        try {
          const parsed = JSON.parse(await fs.promises.readFile(stagedAliases, 'utf-8')) as Partial<
            Record<UserSampleKind, Record<string, string>>
          >;
          for (const kind of USER_SAMPLE_KINDS) {
            if (parsed?.[kind]) await this.mergeAliasOverrides(kind, parsed[kind] as Record<string, string>);
          }
        } catch {
          // ignore a corrupt alias file — packs already restored
        }
      }

      for (const kind of USER_SAMPLE_KINDS) this.broadcastChanged(kind, 'Restored sample library');
      void import('./loop-library').then((m) => m.resumeLibraryKeyAnalysis()).catch(() => undefined);
      return { success: true, imported, skipped, importedPackIds };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Extract `zipPath` into `targetDir` with a path-traversal guard (yauzl). */
  private static extractZip(zipPath: string, targetDir: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      void fs.promises.mkdir(targetDir, { recursive: true }).then(() => {
        const resolvedTarget = path.resolve(targetDir);
        yauzl.open(zipPath, { lazyEntries: true }, (err, zipFile) => {
          if (err || !zipFile) {
            reject(err || new Error('Failed to open backup zip'));
            return;
          }
          zipFile.readEntry();
          zipFile.on('entry', (entry) => {
            const entryPath = path.join(targetDir, entry.fileName);
            if (
              !path.resolve(entryPath).startsWith(resolvedTarget + path.sep) &&
              path.resolve(entryPath) !== resolvedTarget
            ) {
              reject(new Error(`Refusing to extract outside target: ${entry.fileName}`));
              return;
            }
            if (entry.fileName.endsWith('/')) {
              fs.promises.mkdir(entryPath, { recursive: true }).then(() => zipFile.readEntry(), reject);
              return;
            }
            fs.promises.mkdir(path.dirname(entryPath), { recursive: true }).then(() => {
              zipFile.openReadStream(entry, (streamErr, readStream) => {
                if (streamErr || !readStream) {
                  reject(streamErr || new Error(`Failed to read entry: ${entry.fileName}`));
                  return;
                }
                const writeStream = fsSync.createWriteStream(entryPath);
                readStream.pipe(writeStream);
                writeStream.on('close', () => zipFile.readEntry());
                writeStream.on('error', reject);
              });
            }, reject);
          });
          zipFile.on('end', () => resolve());
          zipFile.on('error', reject);
        });
      }, reject);
    });
  }
}
