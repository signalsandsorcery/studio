/**
 * Project-integrity tools — verify a `.sasproj` backup WITHOUT importing it.
 *
 * Recomputes the per-file md5 checksums that export stamps into
 * `manifest.checksums` (see bundle-integrity.ts) and reports corruption: the
 * proactive counterpart to the import-time integrity gate. Read-only — never
 * touches the project database or audio engine. Aimed squarely at "is my
 * Google Drive / archived backup still intact?".
 *
 * S-871 P4b: on a project of the engine core `project_verify_backup` runs as it is (classified `machine`: it reads only
 * the file it is given) and also takes a `.sasproject` folder, verified read-only through its manifest
 * (services/core-package-verify.ts); `project_dependencies` is served from the document by its core handler
 * (tools/core/core-project-integrity-handlers.ts). `project_export` on a core project is core-routed (core-api-gap-handlers.ts).
 */
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import { existsSync } from 'fs';

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { mkRemediation } from '../services/next-steps-engine';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';
import { requireProjectAsync } from './lib/prerequisites';
import { md5OfFile, TRUST_ANCHOR_PATH } from '../services/bundle-integrity';
import { COLLIDING_AUDIO_DIR, extractZip, locateArchive, zipEntryDiskRelPath } from '../services/zip-utils';
import type { PackageVerifyReport } from '../services/core-package-verify';
import type { SasProjManifest } from '../../shared/types/sasproj.types';
import { isProjectArchivePath, isSasprojectPath } from '../../shared/types/project-ref';

/** Expand a leading `~` to the user's home directory (mirrors fs-tools). */
function expandTilde(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** S-871 P4b: the zip verify's scratch folders: `mkdtemp(<tmpdir>/sasproj-verify-XXXXXX)`, and nothing else is removed. */
export const VERIFY_SCRATCH_PREFIX = 'sasproj-verify-';

/**
 * Remove a zip verify's scratch folder, and only that: a folder directly under the OS temp dir whose name has the
 * scratch prefix. Anything else is refused (returns false, removes nothing) — a bug that hands this another path can
 * never delete a project, a backup or a home folder.
 */
export async function removeVerifyScratch(dir: string, tmpRoot: string = os.tmpdir()): Promise<boolean> {
  const abs = path.resolve(dir);
  const root = path.resolve(tmpRoot);
  if (path.dirname(abs) !== root || !path.basename(abs).startsWith(VERIFY_SCRATCH_PREFIX) || path.basename(abs) === VERIFY_SCRATCH_PREFIX) {
    return false;
  }
  try {
    if ((await fs.lstat(abs)).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  await fs.rm(abs, { recursive: true, force: true });
  return true;
}

/** S-871 P4b: a `.sasproject` package (the engine core's project folder), verified read-only through its manifest. */
async function verifyPackage(action: string, filePath: string): Promise<OperationResult> {
  const { verifySasprojectPackage } = await import('../services/core-package-verify');
  const r = await verifySasprojectPackage(filePath);
  if (!r.ok) {
    return {
      success: false,
      action,
      message: r.message,
      error: r.error === 'not_found' ? 'not_found' : 'unsupported_value',
      remediation: mkRemediation('unsupported_value'),
    };
  }
  return verdictOf(action, filePath, r.report, 'sasproject');
}

/** A project exported as one file (`.sasproject.zip`): unpacked in the temp folder, verified there, taken away again. */
async function verifyProjectFile(action: string, filePath: string): Promise<OperationResult> {
  const { verifyProjectArchive } = await import('../services/project-archive');
  const r = await verifyProjectArchive(filePath, os.tmpdir());
  if (!r.ok) return { success: false, action, message: r.error, error: 'unsupported_value', remediation: mkRemediation('unsupported_value') };
  return verdictOf(action, filePath, r.report, 'zip');
}

function verdictOf(action: string, filePath: string, v: PackageVerifyReport, format: 'sasproject' | 'zip'): OperationResult {
  const name = path.basename(filePath.replace(/[/\\]+$/u, ''));
  const where =
    v.opensAt === 'current'
      ? ' The in-package open checks select the latest save.'
      : v.opensAt === 'previous'
        ? ' The in-package open checks select the previous save (the latest changes may be lost).'
        : ' Neither save passes the in-package open checks (read-only recovery).';
  const lazyDamage = v.openCandidateBlobErrors.length > 0
    ? ` ${v.openCandidateBlobErrors.length} blob(s) in that save have hash mismatches that can cause failure on first read.`
    : '';
  const message = v.ok
    ? `✓ "${name}" is intact — ${v.filesChecked} file(s) verified (${v.blobsChecked} blob(s), ${v.logsChecked} log(s)).`
    : v.changedDuringVerify
      ? `"${name}" was saved while it was being verified; run the verify again.`
      : `✗ "${name}" has integrity problems (${v.manifest}): ${v.structureOk ? '' : 'project structure CORRUPT; '}${v.corruptFiles.length} corrupt, ${v.missingFiles.length} missing${
          v.refusedPaths.length > 0 ? `, ${v.refusedPaths.length} refused` : ''
        } file(s).${where}${lazyDamage}`;
  return {
    success: true, // the verification ran; the verdict is in `changes.ok`
    action,
    message,
    changes: { ...v, hasChecksums: true, format },
  };
}

const IMPORT_DATA_COLLECTIONS = ['scenes', 'tracks', 'chordProgressions', 'audioTracks', 'sampleTracks'] as const;

function hasReadableProjectData(data: unknown): data is Record<string, unknown> {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false;
  const project = data as Record<string, unknown>;
  return IMPORT_DATA_COLLECTIONS.every(key => Array.isArray(project[key]));
}

/** Every asset path the manifest and project data declare: disk-relative path -> the archive path as written. */
function declaredZipAssetPaths(manifest: SasProjManifest, data: Record<string, unknown> | null): Map<string, string> {
  const paths = new Map<string, string>();
  const add = (entries: unknown, ...fields: string[]) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue;
      for (const field of fields) {
        const candidate: unknown = entry[field];
        if (typeof candidate === 'string' && candidate.length > 0) paths.set(zipEntryDiskRelPath(candidate), candidate);
      }
    }
  };
  add(manifest.assets?.samples, 'archivePath');
  add(manifest.assets?.audioTracks, 'rawArchivePath', 'processedArchivePath');
  add(manifest.assets?.referencedFiles, 'archivePath');
  add(manifest.frozenAudio, 'archivePath');
  add(data?.trackFreezes, 'archivePath');
  return paths;
}

async function countUncheckedZipFiles(dir: string, checked: ReadonlySet<string>, prefix = ''): Promise<number> {
  let unchecked = 0;
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const relative = prefix + entry.name;
    if (relative === COLLIDING_AUDIO_DIR) continue; // recordings whose disk name was taken: counted by their archive path
    if (entry.isDirectory()) {
      unchecked += await countUncheckedZipFiles(path.join(dir, entry.name), checked, relative + '/');
    } else if (relative !== 'manifest.json' && !checked.has(relative)) {
      unchecked += 1;
    }
  }
  return unchecked;
}

export const project_verify_backup: ToolDefinition = {
  name: 'project_verify_backup',
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'project verify-backup',
    examples: ['sas project_verify_backup --path ~/Backups/MySong.sasproj'],
  },
  description: `Verify a project backup's integrity WITHOUT importing or opening it — recompute checksums and report corruption (e.g. a cloud sync that truncated a file). Takes a .sasproj archive, a .sasproject folder (a new-engine project) or a project exported as one file (.sasproject.zip). Read-only: never writes, never opens the project, never touches the project database or engine.

WHEN TO USE: "check my backup is OK", "is this project corrupt", before relying on an archived / cloud-stored project.
INPUTS: path (string) — path to the .sasproj file, .sasproject folder or .sasproject.zip file (absolute or ~).
OUTPUTS: success → { changes: { ok, structureOk, filesChecked, corruptFiles[], missingFiles[], hasChecksums, builtWith } }. ZIP results also include intact (true only when ok AND every file was verified: complete checksum coverage and no recording name listed twice with different bytes; check intact, not ok, before treating a backup as healthy), checksumCoverage ('none', 'partial' or 'complete') and uncheckedFiles (the count of present extracted files with no checksum, excluding manifest.json. Declared file paths that are physically absent appear in missingFiles regardless of checksum coverage). A readable ZIP with none or partial coverage can report ok=true when the available checks pass. Only complete coverage can report that the ZIP is intact. ok=false with structureOk=false means the project structure (project-data.json / project.json) is corrupt; corruptFiles / missingFiles list damaged assets. A .sasproject also reports format:'sasproject', blobsChecked, logsChecked, refusedPaths[], problems[] ({path, kind, detail}), manifest, opensAt ('current' | 'previous' | 'recovery'), generation, openCandidateGeneration, openCandidateBlobErrors[], externalAudio[] and changedDuringVerify (re-run when true). opensAt is an in-package prediction. generation describes the checked manifest. openCandidateGeneration describes the selected save. openCandidateBlobErrors names blobs that can fail the core's first-read hash check.`,
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Path to the .sasproj file to verify (absolute or ~).',
      },
    },
    required: ['path'],
  },
  async handler(params: Record<string, unknown>): Promise<OperationResult> {
    const action = 'project_verify_backup';
    const rawPath = typeof params.path === 'string' ? params.path.trim() : '';
    if (!rawPath) {
      return {
        success: false,
        action,
        message: 'A `path` to a .sasproj file is required.',
        error: 'unsupported_value',
        remediation: mkRemediation('unsupported_value'),
      };
    }

    const filePath = expandTilde(rawPath);
    if (!existsSync(filePath)) {
      return {
        success: false,
        action,
        message: `No file at: ${filePath}`,
        error: 'not_found',
        remediation: mkRemediation('unsupported_value'),
      };
    }

    if (isSasprojectPath(filePath)) return verifyPackage(action, filePath);
    if (isProjectArchivePath(filePath)) return verifyProjectFile(action, filePath);

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), VERIFY_SCRATCH_PREFIX));
    try {
      let extracted: Awaited<ReturnType<typeof extractZip>>;
      try {
        extracted = await extractZip(filePath, tempDir);
      } catch {
        return {
          success: false,
          action,
          message: `"${path.basename(filePath)}" is not a readable .sasproj archive (it may be corrupt or not a zip).`,
          error: 'unsupported_value',
        };
      }

      let manifest: SasProjManifest;
      try {
        const raw = await fs.readFile(path.join(tempDir, 'manifest.json'), 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid manifest shape');
        manifest = parsed as SasProjManifest;
      } catch {
        return {
          success: false,
          action,
          message: `"${path.basename(filePath)}" is missing a readable manifest.json — not a valid .sasproj.`,
          error: 'unsupported_value',
        };
      }

      const builtWith = manifest.appVersion
        ? `app ${manifest.appVersion}${manifest.exportedAt ? ` · exported ${manifest.exportedAt.slice(0, 10)}` : ''}`
        : null;

      // The ZIP's own checksums: they cover every file, also in a backup that lists none of its own.
      const corruptFiles = new Set<string>(extracted.damaged);
      const missingFiles = new Set<string>();
      let projectData: Record<string, unknown> | null = null;
      try {
        const data: unknown = JSON.parse(await fs.readFile(path.join(tempDir, TRUST_ANCHOR_PATH), 'utf-8'));
        if (hasReadableProjectData(data)) projectData = data;
        else corruptFiles.add(TRUST_ANCHOR_PATH);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') missingFiles.add(TRUST_ANCHOR_PATH);
        else corruptFiles.add(TRUST_ANCHOR_PATH);
      }

      const checksums = manifest.checksums && typeof manifest.checksums === 'object' && !Array.isArray(manifest.checksums)
        ? Object.entries(manifest.checksums)
        : [];
      // Resolve paths as the restore does: a name listed twice with different bytes is the copy matching its checksum.
      const archive = await locateArchive(extracted, Object.fromEntries(checksums));
      const checkedPaths = new Set<string>();
      for (const [archivePath, expectedMd5] of checksums) {
        // Match extraction and restore, including Windows filename projection.
        const relative = zipEntryDiskRelPath(archivePath);
        checkedPaths.add(relative);
        let actualMd5: string | null = null;
        try {
          actualMd5 = await md5OfFile(archive.locate(archivePath));
        } catch {
          actualMd5 = null;
        }
        if (actualMd5 === expectedMd5) continue;
        if (actualMd5 === null) missingFiles.add(relative);
        else corruptFiles.add(relative);
      }

      const filesChecked = checksums.length;
      let missingWithoutChecksum = false;
      for (const [relative, archivePath] of declaredZipAssetPaths(manifest, projectData)) {
        if (checkedPaths.has(relative)) continue; // a missing checked file was already reported
        const present = await fs.stat(archive.locate(archivePath)).then(stat => stat.isFile(), () => false);
        if (!present) {
          missingFiles.add(relative);
          missingWithoutChecksum = true;
        }
      }
      // Unchecked: files nobody vouches for, the set-aside copies of a twice-listed name, and recordings that only
      // reached the disk under their entry index without a checksum.
      let uncheckedFiles = await countUncheckedZipFiles(tempDir, checkedPaths) + archive.extraEntries;
      for (const [name, files] of extracted.audio) {
        const overflowed = files.some(file => path.relative(tempDir, file).split(path.sep)[0] === COLLIDING_AUDIO_DIR);
        if (overflowed && files.length === 1 && !checkedPaths.has(zipEntryDiskRelPath(name))) uncheckedFiles += 1;
      }
      const checksumCoverage = filesChecked === 0 ? 'none'
        : uncheckedFiles > 0 || missingWithoutChecksum || !checkedPaths.has(TRUST_ANCHOR_PATH) ? 'partial' : 'complete';
      const structureOk = !corruptFiles.has(TRUST_ANCHOR_PATH) && !missingFiles.has(TRUST_ANCHOR_PATH);
      const ok = structureOk && corruptFiles.size === 0 && missingFiles.size === 0;
      // `ok` says nothing is known to be wrong; `intact` says every byte was verified (D-499: an agent must not take an
      // unverified backup for a healthy one). A recording name listed twice with different bytes is never intact: the
      // set-aside copies count as unchecked files (`extraEntries` above), so coverage is not complete.
      const intact = ok && checksumCoverage === 'complete';
      const name = path.basename(filePath);
      const coverage = checksumCoverage === 'none'
        ? 'No file checksums were available. File contents were not verified.'
        : checksumCoverage === 'partial'
          ? `Partial checksum coverage: ${filesChecked} listed file(s) checked, ${uncheckedFiles} file(s) unchecked.`
          : '';
      const missingExamples = [...missingFiles].slice(0, 3).map(file => JSON.stringify(file)).join(', ');
      const detail = missingExamples ? ` Missing files include ${missingExamples}.` : '';
      const message = ok
        ? checksumCoverage === 'complete'
          ? `✓ "${name}" is intact — ${filesChecked} file(s) verified.`
          : `"${name}" has readable project data. ${coverage}`
        : `✗ "${name}" has integrity problems: ${structureOk ? '' : 'project structure CORRUPT; '}${
          corruptFiles.size} corrupt, ${missingFiles.size} missing file(s).${detail}${coverage ? ' ' + coverage : ''}`;

      return {
        success: true, // the verification ran; the verdict is in `changes.ok`
        action,
        message,
        changes: {
          ok,
          intact,
          structureOk,
          filesChecked,
          corruptFiles: [...corruptFiles],
          missingFiles: [...missingFiles],
          hasChecksums: filesChecked > 0,
          checksumCoverage,
          uncheckedFiles,
          builtWith,
        },
      };
    } finally {
      await removeVerifyScratch(tempDir).catch(() => {
        /* best-effort temp cleanup */
      });
    }
  },
};

export const project_dependencies: ToolDefinition = {
  name: 'project_dependencies',
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'project dependencies',
    examples: ['sas project_dependencies'],
  },
  description: `List everything the bound project needs to open on another machine — third-party synths (and whether each is installed on THIS machine), Signals & Sorcery plugins, sample-track count, and which tracks carry embedded patches. The same inventory is written as DEPENDENCIES.md inside every export.

WHEN TO USE: "what do I need for this project", "which synths does this use", "is anything missing".
INPUTS: none (operates on the bound project).
OUTPUTS: success → { changes: { thirdPartyInstruments[] (each with an installed flag and an availability of 'installed' | 'not_installed' | 'blacklisted' | 'incompatible'), generatorPlugins[], sampleCount, missingCount } }. 'blacklisted' means the plugin IS on this machine but crashed a scan probe — the remedy is a plugin rescan (which clears the blacklist), not an install. 'incompatible' means the installed build cannot run in this app (wrong CPU architecture, e.g. an Intel-only build on Apple Silicon) — the remedy is installing the vendor's native (arm64/Universal) build.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'project_dependencies';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    // S-591C (D-879): no legacy project is ever bound, and on a core project the registry runs this tool's core handler
    // (core/core-project-integrity-handlers.ts / core-api-gap-handlers.ts), so the gate above always answered; the
    // legacy body (the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

export const project_export: ToolDefinition = {
  name: 'project_export',
  scope: 'project',
  deferLoading: true,
  emits: [],
  emitsNone: 'Writes a copy of the project to another place; the open project, its unsaved mark and everything the page shows stay as they are, so there is nothing to announce.',
  cli: {
    command: 'project export',
    examples: [
      'sas project_export --output-path ~/Backups/song.sasproject',
      'sas project_export --output-path ~/Backups/song.sasproject.zip',
    ],
  },
  description: `Copy the open project, with everything in it (MIDI, patches, samples, recordings), to outputPath. The project you have open stays open where it is.

WHEN TO USE: "back up this project", "export a portable copy", "send this project to someone" (one file: end the name in .zip).
INPUTS: outputPath (string, absolute or ~). A name that ends in .zip (best: "Song.sasproject.zip") writes ONE file, which project_open opens as a new project and any computer can unpack. Any other name writes a project folder and gets the ending .sasproject when it has none. A name that is taken is refused.
OUTPUTS: success → { changes: { filePath, frozen, warnings } }, for one file also { format: 'zip', bytes, notes } (notes: sounds kept outside the project, which are not in the file). An audio copy that plays without the plugins (freeze) is not available: refused (freeze_unsupported).`,
  inputSchema: {
    type: 'object',
    properties: {
      outputPath: {
        type: 'string',
        description: 'Path to write the copy to, ending in .sasproject (a folder) or .sasproject.zip (one file); absolute or ~.',
      },
      freeze: {
        type: 'boolean',
        description: 'Not available: true is refused.',
      },
    },
    required: ['outputPath'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'project_export';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    // S-591C (D-879): no legacy project is ever bound, and on a core project the registry runs this tool's core handler
    // (core/core-project-integrity-handlers.ts / core-api-gap-handlers.ts), so the gate above always answered; the
    // legacy body (the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

export const projectIntegrityTools: ToolDefinition[] = [
  project_verify_backup,
  project_dependencies,
  project_export,
];
