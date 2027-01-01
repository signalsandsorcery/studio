/**
 * User Sample Import Service — scan a folder of the user's own samples and
 * commit them into `<userData>/user-samples/<kind>/<slug>/` in the exact layout
 * the plugin resolvers read.
 *
 * WAV files are copied, and a FLAC file is written into the pack as a WAV with
 * the same samples, because the plugins list WAV files. Any other audio is
 * REPORTED by the scan (count + formats), so nothing drops silently. A file
 * that cannot be read is named in the result, and the others are imported.
 *
 * Atomicity: a commit stages the whole pack in a sibling `.staging-*` dir and
 * `fs.rename`s it into place only once fully written. A failure before the
 * rename leaves the library untouched (the half-built staging dir is removed).
 */

import * as fs from 'fs';
import { retryOnBusy } from '../../shared/retry-fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { computeMD5 } from './sample-ingestion-service';
import { isFlac, writeFlacAsWav } from './sound-file-for-engine';
import { UserSampleLibraryService } from './user-sample-library-service';
import { wavDamage } from './wav-damage';
import {
  normalizeFolderToken,
  suggestDrumRole,
  suggestInstrumentCategory,
  buildDrumSidecarPrompt,
  buildInstrumentPrompt,
  resolveRootNoteFromChunks,
  parseRootNoteFromFilename,
  pitchClassFromName,
  pitchClassToNearest60,
} from '../../shared/audio/sample-import-classifier';
import { readWavChunks } from '../../shared/audio/wav-chunk-reader';
import { buildInitialIndex, writeLibraryIndex } from './loop-library-index';
import { parseFilenameBpm, parseFolderBpm } from '../../shared/audio/loop-bpm-label';
import {
  DRUM_FOLDER_TO_INSTRUMENT,
  INSTRUMENT_CATEGORY_TO_INSTRUMENT,
} from '../../music-engine/constants/instrument-classification';
import { UNMAPPED_ROLE, type UserSampleKind } from '../../shared/constants/user-sample-import';
import type {
  ScanFolderGroup,
  UserSampleScanResult,
  UserSampleImportCommit,
  UserSampleImportResult,
  UserImportManifest,
  UserImportManifestFile,
  UserPackVersionMarker,
} from '../../shared/types/user-samples.types';

const IMPORTABLE_EXTS: ReadonlySet<string> = new Set(['.wav', '.flac']);
/** Other audio we recognise but cannot import: reported, not imported. */
const KNOWN_AUDIO_EXTS: ReadonlySet<string> = new Set([
  '.aif', '.aiff', '.mp3', '.ogg', '.m4a', '.aac', '.wv', '.caf',
]);
const MAX_WALK_DEPTH = 10;
const COPY_CONCURRENCY = 8;
const VERSION_MARKER_NAME = '_pack-version.json';
const IMPORT_MANIFEST_NAME = '_import-manifest.json';

/** Refusals of the audio tool that are about the one file. Any other, such as a full disk, ends the import. */
const ABOUT_THE_FILE: ReadonlySet<unknown> = new Set(['AUDIO_FILE_ERROR', 'TIMEOUT']);

/** The file as the WAV `dest` of the pack; its size there. What the person should know of a file that is used goes to `notes`. */
async function putAsWav(source: string, dest: string, notes: string[]): Promise<number> {
  if (isFlac(source)) await writeFlacAsWav(source, dest);
  else {
    const { refused, note } = await wavDamage(source);
    if (refused) throw Object.assign(new Error(refused), { code: 'AUDIO_FILE_ERROR' });
    await fs.promises.copyFile(source, dest);
    if (note) notes.push(note);
  }
  return (await fs.promises.stat(dest)).size;
}

/** Per-file detail held main-side between scan and commit (never serialized). */
interface ScannedFile {
  absPath: string;
  /** Forward-slash folder path relative to the source root. */
  sourceFolder: string;
  folderName: string;
  filename: string;
  md5: string;
  sizeBytes: number;
  isDuplicate: boolean;
}

interface ScannedSource {
  scanId: string;
  kind: UserSampleKind;
  sourcePath: string;
  files: ScannedFile[];
}

/** Run an async fn over items with a bounded concurrency window. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers: Promise<void>[] = [];
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i], i);
    }
  };
  for (let w = 0; w < Math.min(limit, items.length); w += 1) workers.push(worker());
  await Promise.all(workers);
  return results;
}

/** A loop needs no role: every folder is offered as this, and its type is read from its name later. */
const LOOPS_TARGET = 'loops';

/** A loop's tempo as its folders say it, the nearest first and the picked folder last, else its file name; or null. */
function loopBpm(absPath: string, sourcePath: string): number | null {
  for (let at = absPath; at !== sourcePath && at !== path.dirname(at); at = path.dirname(at)) {
    const bpm = parseFolderBpm(at);
    if (bpm !== null) return bpm;
  }
  return parseFilenameBpm(absPath);
}

export class UserSampleImportService {
  /**
   * Short-lived cache of scanned sources keyed by scanId. The wizard scans
   * once, the user reviews, then commits referencing the scanId — so the
   * (expensive) md5 pass runs once and the large per-file detail never crosses
   * IPC. Bounded so an abandoned scan can't leak memory.
   */
  private static scanCache = new Map<string, ScannedSource>();
  private static readonly MAX_CACHED_SCANS = 8;

  /** Canonical target roles/categories for `kind` (v1 restricts to existing). */
  static validTargetsForKind(kind: UserSampleKind): string[] {
    if (kind === 'loops') return [LOOPS_TARGET];
    return kind === 'drums'
      ? Object.keys(DRUM_FOLDER_TO_INSTRUMENT).sort()
      : Object.keys(INSTRUMENT_CATEGORY_TO_INSTRUMENT).sort();
  }

  /**
   * Recursively walk `root` collecting importable audio files plus a tally of
   * what was skipped. Dot/underscore dirs and symlinked dirs are skipped.
   */
  private static async walk(
    root: string,
  ): Promise<{
    files: Array<{ absPath: string; sourceFolder: string; folderName: string; filename: string }>;
    nonWavAudio: number;
    nonWavFormats: Set<string>;
    other: number;
  }> {
    const files: Array<{ absPath: string; sourceFolder: string; folderName: string; filename: string }> = [];
    const nonWavFormats = new Set<string>();
    let nonWavAudio = 0;
    let other = 0;

    const recurse = async (dir: string, depth: number): Promise<void> => {
      if (depth > MAX_WALK_DEPTH) return;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
        const abs = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue; // avoid loops + outside-tree refs
        if (entry.isDirectory()) {
          await recurse(abs, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (IMPORTABLE_EXTS.has(ext)) {
          const rel = path.relative(root, path.dirname(abs)).split(path.sep).join('/');
          files.push({
            absPath: abs,
            sourceFolder: rel === '' ? '.' : rel,
            folderName: path.basename(path.dirname(abs)),
            filename: entry.name,
          });
        } else if (KNOWN_AUDIO_EXTS.has(ext)) {
          nonWavAudio += 1;
          nonWavFormats.add(ext.replace('.', ''));
        } else {
          other += 1;
        }
      }
    };

    await recurse(root, 0);
    return { files, nonWavAudio, nonWavFormats, other };
  }

  /**
   * Scan a source folder: hash every importable file, group by immediate
   * parent folder, suggest a role per group, flag md5 duplicates against
   * already-imported packs, and report what was skipped. Caches the per-file
   * detail under the returned scanId for a later `commitImport`.
   */
  static async scanSource(sourcePath: string, kind: UserSampleKind): Promise<UserSampleScanResult> {
    const walked = await this.walk(sourcePath);

    // Hash every importable file (bounded concurrency).
    const hashed: ScannedFile[] = await mapWithConcurrency(
      walked.files,
      COPY_CONCURRENCY,
      async (f) => {
        let md5 = '';
        let sizeBytes = 0;
        try {
          const stat = await fs.promises.stat(f.absPath);
          sizeBytes = stat.size;
          md5 = await computeMD5(f.absPath);
        } catch {
          // Unreadable file — keep it with empty md5 so it still imports; it
          // just won't dedupe.
        }
        return { ...f, md5, sizeBytes, isDuplicate: false };
      },
    );

    // Duplicate detection vs existing imported packs of this kind.
    const existingMd5s = await this.collectExistingMd5s(kind);
    for (const f of hashed) {
      if (f.md5 && existingMd5s.has(f.md5)) f.isDuplicate = true;
    }

    // Group by source folder, suggest a role per group.
    const overrides = (await UserSampleLibraryService.readAliasOverrides())[kind];
    const byFolder = new Map<string, ScannedFile[]>();
    for (const f of hashed) {
      const list = byFolder.get(f.sourceFolder);
      if (list) list.push(f);
      else byFolder.set(f.sourceFolder, [f]);
    }

    const groups: ScanFolderGroup[] = [];
    for (const [sourceFolder, list] of byFolder) {
      const folderName = list[0].folderName || path.basename(sourcePath);
      const suggestion =
        kind === 'loops'
          ? { role: LOOPS_TARGET, source: 'alias' }
          : kind === 'drums'
          ? suggestDrumRole(folderName, overrides)
          : suggestInstrumentCategory(folderName, overrides);
      groups.push({
        sourceFolder,
        folderName,
        suggestedRole: suggestion.role,
        suggestionSource: suggestion.source,
        fileCount: list.length,
        totalBytes: list.reduce((s, f) => s + f.sizeBytes, 0),
        duplicateCount: list.filter((f) => f.isDuplicate).length,
        exampleFilenames: list.slice(0, 4).map((f) => f.filename),
      });
    }
    groups.sort((a, b) => a.folderName.localeCompare(b.folderName));

    const scanId = crypto.randomUUID();
    this.rememberScan({ scanId, kind, sourcePath, files: hashed });

    return {
      scanId,
      kind,
      sourcePath,
      groups,
      validTargets: this.validTargetsForKind(kind),
      totalImportableFiles: hashed.length,
      totalImportableBytes: hashed.reduce((s, f) => s + f.sizeBytes, 0),
      skipped: {
        nonWavAudio: walked.nonWavAudio,
        nonWavFormats: Array.from(walked.nonWavFormats).sort(),
        other: walked.other,
      },
      suggestedPackName: path.basename(sourcePath) || 'My Samples',
    };
  }

  /**
   * Commit a reviewed scan into a new pack. Stages everything under a sibling
   * `.staging-*` dir and atomically renames it in; persists any user role
   * corrections as learned aliases.
   */
  static async commitImport(commit: UserSampleImportCommit): Promise<UserSampleImportResult> {
    const scanned = this.scanCache.get(commit.scanId);
    if (!scanned) {
      return { success: false, error: 'Scan expired — please re-scan the folder and try again.' };
    }
    const { kind, sourcePath } = scanned;

    // Resolve the files to actually import: folder mapped to a real role, and
    // (optionally) not a known duplicate.
    const planned: Array<{ file: ScannedFile; role: string }> = [];
    for (const f of scanned.files) {
      const role = commit.folderRoles[f.sourceFolder];
      if (!role || role === UNMAPPED_ROLE) continue;
      if (commit.skipDuplicates && f.isDuplicate) continue;
      planned.push({ file: f, role });
    }
    if (planned.length === 0) {
      const anyMapped = scanned.files.some((f) => {
        const r = commit.folderRoles[f.sourceFolder];
        return r && r !== UNMAPPED_ROLE;
      });
      return {
        success: false,
        error: anyMapped
          ? 'All mapped files are already imported (duplicates).'
          : 'Nothing to import — map at least one folder to a role.',
      };
    }

    const displayName = commit.packName.trim() || path.basename(sourcePath) || 'My Samples';
    const slug = await UserSampleLibraryService.ensureUniqueSlug(kind, displayName);
    const packId = `user-${kind}-${slug}`;
    const kindRoot = UserSampleLibraryService.getKindRoot(kind);
    const finalRoot = path.join(kindRoot, slug);
    const stagingRoot = path.join(kindRoot, `.staging-${slug}-${crypto.randomUUID().slice(0, 8)}`);

    let skippedDuplicates = 0;
    for (const f of scanned.files) {
      if (commit.skipDuplicates && f.isDuplicate && commit.folderRoles[f.sourceFolder]) {
        skippedDuplicates += 1;
      }
    }

    try {
      await fs.promises.mkdir(stagingRoot, { recursive: true });

      // Collision tracker: per-role filenames (drums) / per-category
      // instrument-ids (instruments), so two source folders mapped to the same
      // target don't clobber each other.
      const used = new Map<string, Set<string>>();
      const manifestFiles: UserImportManifestFile[] = [];
      const analyzePitch = !!commit.analyzePitch;
      const unreadable: string[] = [];
      const notes: string[] = [];
      let copied = 0;
      // What ends the import. No copy may still run when the staging folder is removed: it would make it again.
      let ended: { why: unknown } | null = null;

      await mapWithConcurrency(planned, COPY_CONCURRENCY, async ({ file, role }) => {
        if (ended) return;
        try {
          manifestFiles.push(
            kind === 'instruments'
              ? await this.materializeInstrumentFile(stagingRoot, file, role, used, notes, analyzePitch)
              : kind === 'loops'
              ? await this.materializeLoopFile(stagingRoot, file, sourcePath, used, notes)
              : await this.materializeDrumFile(stagingRoot, file, role, used, notes),
          );
        } catch (err) {
          if (!ABOUT_THE_FILE.has((err as { code?: unknown } | null)?.code)) {
            ended ??= { why: err };
            return;
          }
          unreadable.push(err instanceof Error ? err.message : String(err));
        }

        copied += 1;
        if (copied % 25 === 0) {
          UserSampleLibraryService.broadcastProgress(
            kind,
            (copied / planned.length) * 100,
            `Copying ${copied}/${planned.length}…`,
          );
        }
      });

      const stopped = ended as { why: unknown } | null; // the compiler does not see that the copies set it
      if (stopped) throw stopped.why;
      if (manifestFiles.length === 0) throw new Error(`Nothing was imported. ${unreadable.join(' ')}`);
      // A role whose files could all not be read has no folder in the pack.
      if (unreadable.length > 0) {
        for (const role of new Set(planned.map((p) => p.role))) {
          if (!manifestFiles.some((f) => f.target === role)) await fs.promises.rm(path.join(stagingRoot, role), { recursive: true, force: true });
        }
      }

      // Build the folder→role mapping actually used (for the manifest).
      const mapping: Record<string, string> = {};
      for (const { file, role } of planned) mapping[file.sourceFolder] = role;

      const now = new Date().toISOString();
      const manifest: UserImportManifest = {
        schemaVersion: 1,
        packId,
        kind,
        displayName,
        slug,
        createdAt: now,
        updatedAt: now,
        appVersion: getAppVersionSafe(),
        sourcePath,
        mapping,
        files: manifestFiles,
        stats: {
          fileCount: manifestFiles.length,
          totalBytes: manifestFiles.reduce((s, f) => s + f.sizeBytes, 0),
        },
      };
      await fs.promises.writeFile(
        path.join(stagingRoot, IMPORT_MANIFEST_NAME),
        JSON.stringify(manifest, null, 2),
        'utf-8',
      );

      const marker: UserPackVersionMarker = { version: '1', userPack: true, packId };
      await fs.promises.writeFile(
        path.join(stagingRoot, VERSION_MARKER_NAME),
        JSON.stringify(marker, null, 2),
        'utf-8',
      );

      if (kind === 'loops') writeLibraryIndex(stagingRoot, buildInitialIndex(stagingRoot, packId, marker.version));

      // Atomic publish: rename staging → final. The slug is unique, so the
      // destination does not exist.
      await retryOnBusy(() => fs.promises.rename(stagingRoot, finalRoot));

      // Persist the user's role corrections so future scans suggest them.
      await this.persistLearnedAliases(kind, scanned, commit);

      this.scanCache.delete(commit.scanId);
      UserSampleLibraryService.broadcastChanged(kind, `Imported ${displayName}`);
      if (kind === 'loops') void import('./loop-library').then((m) => m.startLibraryKeyAnalysis(packId)).catch(() => undefined);

      return {
        success: true,
        packId,
        slug,
        displayName,
        importedFiles: manifestFiles.length,
        skippedDuplicates,
        ...(unreadable.length > 0 ? { unreadable } : {}),
        ...(notes.length > 0 ? { notes } : {}),
      };
    } catch (err) {
      // Roll back the half-built staging dir; the library is untouched.
      await fs.promises.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // --- helpers -----------------------------------------------------------

  private static rememberScan(scan: ScannedSource): void {
    this.scanCache.set(scan.scanId, scan);
    while (this.scanCache.size > this.MAX_CACHED_SCANS) {
      const oldest = this.scanCache.keys().next().value;
      if (oldest === undefined) break;
      this.scanCache.delete(oldest);
    }
  }

  /** All md5s already present in imported packs of `kind` (dup detection). */
  private static async collectExistingMd5s(kind: UserSampleKind): Promise<Set<string>> {
    const set = new Set<string>();
    for (const rootPath of await UserSampleLibraryService.getPackRoots(kind)) {
      const manifest = await UserSampleLibraryService.readImportManifest(rootPath);
      if (manifest) for (const f of manifest.files) if (f.md5) set.add(f.md5);
    }
    return set;
  }

  /** A loop, in its own folders. Its tempo is kept as the folder's name, where the index reads it. */
  private static async materializeLoopFile(
    stagingRoot: string,
    file: ScannedFile,
    sourcePath: string,
    used: Map<string, Set<string>>,
    notes: string[],
  ): Promise<UserImportManifestFile> {
    const from = file.sourceFolder === '.' ? '' : file.sourceFolder;
    const bpm = loopBpm(file.absPath, sourcePath);
    const folder = bpm === null || parseFolderBpm(path.posix.join(from, file.filename)) === bpm ? from : path.posix.join(from, String(bpm));
    const relPath = path.posix.join(folder, this.uniqueName(used, folder.toLowerCase(), isFlac(file.filename) ? file.filename.replace(/\.[^.]+$/u, '.wav') : file.filename));
    const target = path.join(stagingRoot, ...relPath.split('/'));
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const sizeBytes = await putAsWav(file.absPath, target, notes);
    return {
      relPath,
      originalPath: `${file.sourceFolder}/${file.filename}`,
      md5: file.md5,
      sizeBytes,
      target: LOOPS_TARGET,
    };
  }

  /** Pick a collision-free filename within a role folder. */
  private static uniqueName(used: Map<string, Set<string>>, role: string, filename: string): string {
    let set = used.get(role);
    if (!set) {
      set = new Set<string>();
      used.set(role, set);
    }
    const ext = path.extname(filename);
    const base = filename.slice(0, filename.length - ext.length);
    let candidate = filename;
    let n = 2;
    while (set.has(candidate.toLowerCase())) {
      candidate = `${base} (${n})${ext}`;
      n += 1;
    }
    set.add(candidate.toLowerCase());
    return candidate;
  }

  /** A drum one-shot: put into `<role>/` as WAV + write a `.txt` prompt sidecar. */
  private static async materializeDrumFile(
    stagingRoot: string,
    file: ScannedFile,
    role: string,
    used: Map<string, Set<string>>,
    notes: string[],
  ): Promise<UserImportManifestFile> {
    const roleDir = path.join(stagingRoot, role);
    await fs.promises.mkdir(roleDir, { recursive: true });
    const safeName = this.uniqueName(used, role, isFlac(file.filename) ? file.filename.replace(/\.[^.]+$/u, '.wav') : file.filename);
    const sizeBytes = await putAsWav(file.absPath, path.join(roleDir, safeName), notes);
    const sidecarName = safeName.replace(/\.[^.]+$/u, '.txt');
    const prompt = buildDrumSidecarPrompt(role, file.folderName, file.filename);
    await fs.promises.writeFile(path.join(roleDir, sidecarName), `${prompt}\n`, 'utf-8');
    return {
      relPath: `${role}/${safeName}`,
      originalPath: `${file.sourceFolder}/${file.filename}`,
      md5: file.md5,
      sizeBytes,
      target: role,
    };
  }

  /**
   * A pitched instrument: put into `<category>/<instrument-id>/<id>.wav` and
   * write a single-zone `manifest.json` (exactly the shape the instrument
   * resolver reads), with a root note resolved from the WAV chunks / filename /
   * optional detect-key.
   */
  private static async materializeInstrumentFile(
    stagingRoot: string,
    file: ScannedFile,
    category: string,
    used: Map<string, Set<string>>,
    notes: string[],
    analyzePitch: boolean,
  ): Promise<UserImportManifestFile> {
    const baseName = file.filename.replace(/\.[^.]+$/u, '');
    const instrumentId = this.uniqueId(used, category, UserSampleLibraryService.slugify(baseName));
    const instDir = path.join(stagingRoot, category, instrumentId);
    await fs.promises.mkdir(instDir, { recursive: true });

    const sampleName = `${instrumentId}.wav`;
    const samplePath = path.join(instDir, sampleName);
    let sizeBytes: number;
    try {
      sizeBytes = await putAsWav(file.absPath, samplePath, notes);
    } catch (err) {
      await fs.promises.rm(instDir, { recursive: true, force: true });
      throw err;
    }

    const root = await this.detectRootNote(samplePath, file.filename, analyzePitch);

    const manifest = {
      schema_version: 1 as const,
      instrument_id: instrumentId,
      category_id: category,
      category_display: titleCaseToken(category),
      prompt: buildInstrumentPrompt(category, file.folderName, file.filename),
      sources: [{ file: sampleName, target_pitch_midi: root.rootMidi }],
      loop: null,
      open_ended: false,
      zones: [{ sample: sampleName, root_midi: root.rootMidi, min_midi: 0, max_midi: 127 }],
    };
    await fs.promises.writeFile(
      path.join(instDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2),
      'utf-8',
    );

    return {
      relPath: `${category}/${instrumentId}/${sampleName}`,
      originalPath: `${file.sourceFolder}/${file.filename}`,
      md5: file.md5,
      sizeBytes,
      target: category,
      rootMidi: root.rootMidi,
      rootSource: root.source,
    };
  }

  /** Resolve a pitched sample's root note: chunks → filename → detect-key → 60. */
  private static async detectRootNote(
    absPath: string,
    filename: string,
    analyzePitch: boolean,
  ): Promise<{ rootMidi: number; source: import('../../shared/types/user-samples.types').RootNoteSource }> {
    // Read just the file head — the smpl/inst/acid chunks sit before audio data.
    try {
      const fd = await fs.promises.open(absPath, 'r');
      try {
        const buf = Buffer.alloc(65536);
        const { bytesRead } = await fd.read(buf, 0, 65536, 0);
        const fromChunks = resolveRootNoteFromChunks(readWavChunks(buf.subarray(0, bytesRead)));
        if (fromChunks) return fromChunks;
      } finally {
        await fd.close();
      }
    } catch {
      // unreadable head — fall through to filename / default
    }

    const fromName = parseRootNoteFromFilename(filename);
    if (fromName !== null) return { rootMidi: fromName, source: 'filename' };

    if (analyzePitch) {
      try {
        const { detectKey } = await import('./audio-feature-service');
        const res = await detectKey(absPath);
        if (res.success && res.estimate && res.estimate.confidence >= 0.4) {
          const pc = pitchClassFromName(res.estimate.key);
          if (pc !== null) return { rootMidi: pitchClassToNearest60(pc), source: 'detect-key' };
        }
      } catch {
        // tool missing / failed — fall through to default
      }
    }

    return { rootMidi: 60, source: 'default' };
  }

  /** Pick a collision-free instrument-id (folder name) within a category. */
  private static uniqueId(used: Map<string, Set<string>>, category: string, idBase: string): string {
    let set = used.get(category);
    if (!set) {
      set = new Set<string>();
      used.set(category, set);
    }
    let candidate = idBase;
    let n = 2;
    while (set.has(candidate)) {
      candidate = `${idBase}-${n}`;
      n += 1;
    }
    set.add(candidate);
    return candidate;
  }

  /**
   * Record any folder whose chosen target differs from what the classifier
   * would have suggested (i.e. a real user correction) as a learned alias.
   */
  private static async persistLearnedAliases(
    kind: UserSampleKind,
    scanned: ScannedSource,
    commit: UserSampleImportCommit,
  ): Promise<void> {
    if (kind === 'loops') return;
    const overrides = (await UserSampleLibraryService.readAliasOverrides())[kind];
    const suggest = kind === 'drums' ? suggestDrumRole : suggestInstrumentCategory;
    const additions: Record<string, string> = {};
    const seenFolders = new Set<string>();
    for (const f of scanned.files) {
      if (seenFolders.has(f.sourceFolder)) continue;
      seenFolders.add(f.sourceFolder);
      const chosen = commit.folderRoles[f.sourceFolder];
      if (!chosen || chosen === UNMAPPED_ROLE) continue;
      const token = normalizeFolderToken(f.folderName);
      if (!token) continue;
      const suggested = suggest(f.folderName, overrides).role;
      if (chosen !== suggested) additions[token] = chosen;
    }
    await UserSampleLibraryService.mergeAliasOverrides(kind, additions);
  }
}

/** "pianos" → "Pianos"; "reese-bass" → "Reese Bass". For category_display. */
function titleCaseToken(token: string): string {
  return token
    .split(/[^a-z0-9]+/iu)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** App version for the manifest; resilient when Electron isn't present (tests). */
function getAppVersionSafe(): string {
  try {
    // Lazy + guarded: jest runs without a real Electron app.
    const electron = require('electron') as { app?: { getVersion?: () => string } };
    return electron.app?.getVersion?.() ?? 'unknown';
  } catch {
    return 'unknown';
  }
}
