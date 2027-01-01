/**
 * User-sample tools (Phase 5) — agent twins of the `user-samples:*` IPC
 * handlers (src/main/handlers/user-samples.ts). The user imports their OWN
 * sample packs into the drum / instrument plugins, strictly separated from
 * stock content under `<userData>/user-samples/`.
 *
 * Each tool reuses the exact service calls the IPC handlers make
 * (UserSampleImportService / UserSampleLibraryService /
 * UserSampleUsageService / PackDownloadService, all lazy-imported), so both
 * surfaces run the identical flow. Like the handlers, none of these gate on
 * a bound project — the user-sample library is project-independent.
 *
 * Consent: `user_sample_scan` reads an ARBITRARY user folder and
 * `user_sample_import` copies files from it, so both go through
 * `requireConsent()` first (same discipline as the fs_* capability tools).
 * The list / usage / remove / disable tools operate purely inside the app's
 * own library dirs and mirror the consent-free handlers; remove + disable
 * are `irreversible: true` instead, so agent calls hit the approval gate.
 */

import path from 'path';
import os from 'os';
import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { requireConsent } from '../services/agent-consent';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import {
  FACTORY_PACK_OF,
  USER_SAMPLE_KINDS,
  type UserSampleKind,
} from '../../shared/constants/user-sample-import';
import type { UserSampleImportCommit } from '../../shared/types/user-samples.types';

/** Expand `~` and resolve to an absolute path (mirrors fs-tools). */
function resolvePath(p: string): string {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function consentDenied(action: string, details: Record<string, unknown>): OperationResult {
  return {
    success: false,
    action,
    message: `User denied consent for ${action}`,
    error: 'consent_denied',
    changes: details,
    suggestion:
      'The user clicked Cancel on the consent dialog. Ask the user what they want to do instead, or try a less invasive approach.',
  };
}

function isUserSampleKind(v: unknown): v is UserSampleKind {
  return typeof v === 'string' && (USER_SAMPLE_KINDS as readonly string[]).includes(v);
}

function invalidKind(action: string, got: unknown, kinds: readonly string[] = USER_SAMPLE_KINDS): OperationResult {
  const remediation = mkRemediation('unsupported_value', {
    reason: `kind must be one of: ${kinds.join(', ')} (got ${JSON.stringify(got)}).`,
    fix: `Pass ${kinds.map((kind) => `kind="${kind}"`).join(' or ')}.`,
  });
  return {
    success: false,
    action,
    message: `Invalid kind ${JSON.stringify(got)}`,
    error: 'unsupported_value',
    remediation,
    suggestion: remediationToSuggestion(remediation),
    changes: { validKinds: [...kinds] },
  };
}

// ---------------------------------------------------------------------------
// user_sample_scan
// ---------------------------------------------------------------------------

export const user_sample_scan: ToolDefinition = {
  name: 'user_sample_scan',
  // S-392 (mgmt ruling): reads the user's files outside the project → the 'read_local' consent class.
  consentClass: 'read_local',
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'user-samples scan',
    examples: [
      'sas run user_sample_scan -p sourcePath="~/Music/My Drum Pack" -p kind=drums',
      'sas run user_sample_scan -p sourcePath=~/Downloads/keys-pack -p kind=instruments',
    ],
  },
  description: `Scan a folder of the user's OWN samples for import into the drum or instrument library. Asks the user for consent (modal dialog) before reading anything — the folder is arbitrary user disk, outside the app sandbox. Read-only: nothing is copied until user_sample_import.

WHEN TO USE: First step of "import my sample pack" — the scan groups WAV and FLAC files by folder, suggests a role/category per folder, flags duplicates, and returns a scanId the import step references.
WHEN NOT TO USE: To list ALREADY-imported packs, use user_sample_list.
INPUTS: sourcePath="~/Music/My Pack" (required — supports tilde). kind="drums"|"instruments"|"loops" (required; loops join the Loop & Sample library, with the tempo from a folder such as 124 or 110bpm, or from the file name).
OUTPUTS: success → { changes: { scanId, groups: [{sourceFolder, folderName, suggestedRole, fileCount, duplicateCount}], validTargets, totalImportableFiles, skipped, suggestedPackName } }. WAV and FLAC files are importable; skipped counts other audio. Failure → { error: 'consent_denied' } when the user cancels.
NEXT: build folderRoles from groups (sourceFolder → a role from validTargets; leave a folder out to skip it) and call user_sample_import with the scanId.`,
  inputSchema: {
    type: 'object',
    properties: {
      sourcePath: {
        type: 'string',
        description: 'Folder to scan. Supports ~ for home dir.',
      },
      kind: {
        type: 'string',
        enum: [...USER_SAMPLE_KINDS],
        description: 'Which library the pack targets: "drums", "instruments" or "loops".',
      },
    },
    required: ['sourcePath', 'kind'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'user_sample_scan';
    const rawPath = params.sourcePath;
    if (!rawPath || typeof rawPath !== 'string') {
      return {
        success: false,
        action,
        message: 'user_sample_scan requires a string sourcePath',
        error: 'missing_sourcePath',
      };
    }
    if (!isUserSampleKind(params.kind)) return invalidKind(action, params.kind);
    const kind = params.kind;
    const resolved = resolvePath(rawPath);

    const { approved } = await requireConsent({
      action: 'Scan folder for samples',
      reason:
        'The chat-plugin agent wants to scan a folder on your machine for importable samples (read-only — nothing is copied yet).',
      details: { path: resolved, kind },
    });
    if (!approved) return consentDenied(action, { path: resolved, kind });

    try {
      const { UserSampleImportService } = await import('../services/user-sample-import-service');
      const result = await UserSampleImportService.scanSource(resolved, kind);
      return {
        success: true,
        action,
        message: `Scanned ${resolved}: ${result.totalImportableFiles} importable file(s) in ${result.groups.length} folder group(s)`,
        changes: { ...result },
        nextSteps: [
          {
            description:
              'Import the scanned files as a new pack (map each sourceFolder to a role from validTargets)',
            cli: `sas run user_sample_import -p scanId=${result.scanId} -p packName="${result.suggestedPackName}" -p folderRoles=<json>`,
            mcp: {
              tool: 'user_sample_import',
              args: {
                scanId: result.scanId,
                packName: result.suggestedPackName,
                folderRoles: {},
              },
            },
            priority: 'primary',
          },
        ],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: `Failed to scan ${resolved}`,
        error: err instanceof Error ? err.message : String(err),
        suggestion:
          'Check the path exists, is a directory, and the app has permission to read it.',
      };
    }
  },
};

// ---------------------------------------------------------------------------
// user_sample_import
// ---------------------------------------------------------------------------

export const user_sample_import: ToolDefinition = {
  name: 'user_sample_import',
  // S-392 (mgmt ruling): reads the user's files outside the project → the 'read_local' consent class.
  consentClass: 'read_local',
  scope: 'project',
  deferLoading: true,
  emits: ['pack:installed'],
  cli: {
    command: 'user-samples import',
    examples: [
      'sas run user_sample_import -p scanId=<id> -p packName="My Pack" -p folderRoles=\'{"Kicks":"kick"}\'',
    ],
  },
  description: `Commit a reviewed scan into a new user sample pack: copies the mapped WAV and FLAC files (a FLAC as a WAV with the same samples) into the app's user-samples library. Asks the user for consent before copying. NOT irreversible — user_sample_remove deletes the pack again.

WHEN TO USE: After user_sample_scan, once folderRoles maps each source folder to a target role/category. This is the "Import" button of the wizard.
WHEN NOT TO USE: Without a prior scan — the scanId references a main-process scan cache (bounded; a stale scanId fails with "Scan expired", just re-run user_sample_scan).
INPUTS: scanId (required — from user_sample_scan). packName (required — display name for the new pack). folderRoles (required object — sourceFolder → role, using values from the scan's validTargets; omit a folder to skip it). skipDuplicates=true (optional — drop files whose md5 already exists in an imported pack). analyzePitch=false (optional, instruments only — estimate root notes via detect-key for files that don't reveal one).
OUTPUTS: success → { changes: { packId, slug, displayName, importedFiles, skippedDuplicates, warnings } } and a pack:installed event. warnings names each file that was left out because it could not be read, and each that was imported although it is cut short. Failure → { error: 'consent_denied' } when the user cancels, or the service error (e.g. scan expired, nothing mapped).`,
  inputSchema: {
    type: 'object',
    properties: {
      scanId: { type: 'string', description: 'Scan id returned by user_sample_scan.' },
      packName: { type: 'string', description: 'Display name for the new pack.' },
      folderRoles: {
        type: 'object',
        description:
          'Map of sourceFolder (from the scan\'s groups) → target role/category (from the scan\'s validTargets). Folders not listed are skipped.',
      },
      skipDuplicates: {
        type: 'boolean',
        description: 'Drop files whose md5 already exists in an imported pack. Default true.',
      },
      analyzePitch: {
        type: 'boolean',
        description:
          'Instruments only — run bounded pitch detection for files whose root note is unknown. Default false.',
      },
    },
    required: ['scanId', 'packName', 'folderRoles'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'user_sample_import';
    const scanId = typeof params.scanId === 'string' ? params.scanId : '';
    const packName = typeof params.packName === 'string' ? params.packName : '';
    const folderRoles = params.folderRoles;

    const isRoleMap = (v: unknown): v is Record<string, string> =>
      typeof v === 'object' &&
      v !== null &&
      !Array.isArray(v) &&
      Object.values(v as Record<string, unknown>).every((r) => typeof r === 'string');

    if (!scanId || !packName || !isRoleMap(folderRoles) || Object.keys(folderRoles).length === 0) {
      const remediation = mkRemediation('validation_failed', {
        reason:
          'user_sample_import needs scanId + packName + a non-empty folderRoles map (sourceFolder → role).',
        fix: 'Run user_sample_scan first, then map each returned group.sourceFolder to a role from validTargets.',
        cli: 'sas run user_sample_scan -p sourcePath=<folder> -p kind=drums',
        mcp: { tool: 'user_sample_scan', args: { sourcePath: '<folder>', kind: 'drums' } },
      });
      return {
        success: false,
        action,
        message: 'Missing or invalid scanId / packName / folderRoles',
        error: 'validation_failed',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    const commit: UserSampleImportCommit = {
      scanId,
      packName,
      folderRoles,
      skipDuplicates: params.skipDuplicates !== false,
      ...(typeof params.analyzePitch === 'boolean' ? { analyzePitch: params.analyzePitch } : {}),
    };

    const { approved } = await requireConsent({
      action: 'Import samples into library',
      reason:
        "The chat-plugin agent wants to copy the scanned sample files into the app's user-samples library as a new pack.",
      details: {
        packName,
        scanId,
        mappedFolders: Object.keys(folderRoles).length,
        skipDuplicates: commit.skipDuplicates,
      },
      destructive: true,
    });
    if (!approved) return consentDenied(action, { scanId, packName });

    try {
      const { UserSampleImportService } = await import('../services/user-sample-import-service');
      const result = await UserSampleImportService.commitImport(commit);
      if (!result.success || !result.packId) {
        const expired = /scan expired/i.test(result.error ?? '');
        return {
          success: false,
          action,
          message: `Import failed: ${result.error ?? 'unknown error'}`,
          error: result.error ?? 'Import failed',
          suggestion: expired
            ? 'The scan cache entry is gone. Re-run user_sample_scan on the same folder and retry with the fresh scanId.'
            : 'Check the folderRoles map uses roles from the scan\'s validTargets and that at least one folder is mapped.',
        };
      }
      const warnings = [...(result.unreadable ?? []).map((why) => `Left out: ${why}`), ...(result.notes ?? []).map((what) => `Imported: ${what}`)];
      return {
        success: true,
        action,
        message: `Imported ${result.importedFiles ?? 0} file(s) as pack '${result.displayName ?? packName}'${warnings.length ? `. ${warnings.join(' ')}` : ''}`,
        changes: {
          packId: result.packId,
          slug: result.slug,
          displayName: result.displayName,
          importedFiles: result.importedFiles,
          skippedDuplicates: result.skippedDuplicates,
          ...(warnings.length ? { warnings } : {}),
        },
        events: [makeDomainEvent('pack:installed', { packId: result.packId })],
        nextSteps: [
          {
            description: 'Confirm the pack is listed in the user-sample library',
            cli: 'sas run user_sample_list',
            mcp: { tool: 'user_sample_list', args: {} },
            priority: 'primary',
          },
          {
            description: 'Put one of the imported drum samples on a track',
            cli: 'sas run dsl_set_drum_kit -p track=<selector> -p sample=<name>',
            mcp: { tool: 'dsl_set_drum_kit', args: { track: '<selector>', sample: '<name>' } },
            priority: 'secondary',
          },
        ],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Import failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// user_sample_list
// ---------------------------------------------------------------------------

export const user_sample_list: ToolDefinition = {
  name: 'user_sample_list',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'user-samples list',
    examples: ['sas run user_sample_list', 'sas run user_sample_list -p kind=drums'],
  },
  description: `List the user's imported sample packs (drums, instruments, loops) with their pack ids, on-disk roots, and file counts.

WHEN TO USE: "what packs have I imported?", before user_sample_usage / user_sample_remove, or to confirm an import landed.
WHEN NOT TO USE: For the shared loop/sample library, use search_samples. For stock/factory pack status, use pack_get_status.
INPUTS: kind="drums"|"instruments"|"loops" (optional — omit for all).
OUTPUTS: success → { changes: { packs: [{packId, kind, displayName, rootPath, fileCount, totalBytes}], count, removed: [the same, and removedAt] } }. "removed" are packs that were removed and can be put back with user_sample_put_back.`,
  inputSchema: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: [...USER_SAMPLE_KINDS],
        description: 'Optional filter: "drums", "instruments" or "loops".',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'user_sample_list';
    let kind: UserSampleKind | undefined;
    if (params.kind !== undefined) {
      if (!isUserSampleKind(params.kind)) return invalidKind(action, params.kind);
      kind = params.kind;
    }
    try {
      const { UserSampleLibraryService } = await import('../services/user-sample-library-service');
      const packs = await UserSampleLibraryService.listPacks(kind);
      return {
        success: true,
        action,
        message: `Found ${packs.length} imported pack(s)${kind ? ` (${kind})` : ''}`,
        changes: { packs, count: packs.length, removed: (await UserSampleLibraryService.listRemoved()).filter((p) => !kind || p.kind === kind) },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to list imported packs',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// user_sample_usage
// ---------------------------------------------------------------------------

export const user_sample_usage: ToolDefinition = {
  name: 'user_sample_usage',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'user-samples usage',
    examples: ['sas run user_sample_usage -p packId=user-drums-my-pack'],
  },
  description: `Report where an imported pack is used: how many tracks (across ALL projects) reference it, and how many would fall silent if it were removed. Run this BEFORE user_sample_remove.

WHEN TO USE: The pre-removal safety check — "what breaks if I delete this pack?".
INPUTS: packId (required — from user_sample_list).
OUTPUTS: success → { changes: { usage: { packId, referencingTrackCount, currentlyArmedCount, projectCount, projects[] } } }. currentlyArmedCount is the number of tracks whose CURRENT sound comes from the pack.`,
  inputSchema: {
    type: 'object',
    properties: {
      packId: { type: 'string', description: 'Imported pack id (from user_sample_list).' },
    },
    required: ['packId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'user_sample_usage';
    const packId = typeof params.packId === 'string' ? params.packId : '';
    if (!packId) {
      return {
        success: false,
        action,
        message: 'user_sample_usage requires a packId',
        error: 'missing_packId',
        suggestion: 'Call user_sample_list first and pass one of the returned packIds.',
      };
    }
    try {
      const { UserSampleUsageService } = await import('../services/user-sample-usage-service');
      const usage = await UserSampleUsageService.checkUsage(packId);
      return {
        success: true,
        action,
        message: `Pack ${packId}: ${usage.referencingTrackCount} referencing track(s) across ${usage.projectCount} project(s); ${usage.currentlyArmedCount} currently armed`,
        changes: { usage },
        nextSteps: [
          {
            description:
              usage.currentlyArmedCount > 0
                ? `Remove the pack anyway (${usage.currentlyArmedCount} track(s) will fall silent)`
                : 'Remove the pack (no tracks currently use it)',
            cli: `sas run user_sample_remove -p packId=${packId}`,
            mcp: { tool: 'user_sample_remove', args: { packId } },
            priority: usage.currentlyArmedCount > 0 ? 'secondary' : 'primary',
          },
        ],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: `Failed to check usage for ${packId}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// user_sample_remove
// ---------------------------------------------------------------------------

export const user_sample_remove: ToolDefinition = {
  name: 'user_sample_remove',
  scope: 'project',
  deferLoading: true,
  // It can be put back, but an agent still asks first
  irreversible: true,
  emits: ['pack:removed'],
  cli: {
    command: 'user-samples remove',
    examples: ['sas run user_sample_remove -p packId=user-drums-my-pack'],
  },
  description: `Remove an imported user sample pack (whole-pack granularity). Its folder is set aside, not deleted: user_sample_put_back brings it back, and user_sample_purge_removed deletes it for good. Projects keep their own copy of every sound they use, so no track falls silent; the pack's sounds can no longer be picked.

WHEN TO USE: The user asks to remove one of their imported packs, after they confirmed it.
WHEN NOT TO USE: To silence the stock/factory content, use user_sample_disable_factory. To remove a single sample, v1 only supports whole packs.
INPUTS: packId (required — from user_sample_list).
OUTPUTS: success → { changes: { packId, removed: true, movedTo } } and a pack:removed event. Unknown packId → failure listing the fix.`,
  inputSchema: {
    type: 'object',
    properties: {
      packId: { type: 'string', description: 'Imported pack id (from user_sample_list).' },
    },
    required: ['packId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'user_sample_remove';
    const packId = typeof params.packId === 'string' ? params.packId : '';
    if (!packId) {
      return {
        success: false,
        action,
        message: 'user_sample_remove requires a packId',
        error: 'missing_packId',
        suggestion: 'Call user_sample_list first and pass one of the returned packIds.',
      };
    }
    try {
      const { UserSampleLibraryService } = await import('../services/user-sample-library-service');
      const result = await UserSampleLibraryService.removePack(packId);
      if (!result.success) {
        const remediation = mkRemediation('unsupported_value', {
          reason: result.error ?? `No imported pack with id ${packId}.`,
          fix: 'List the imported packs and pass one of their packIds.',
          cli: 'sas run user_sample_list',
          mcp: { tool: 'user_sample_list', args: {} },
        });
        return {
          success: false,
          action,
          message: result.error ?? `Failed to remove pack ${packId}`,
          error: result.error ?? 'remove failed',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      return {
        success: true,
        action,
        message: `Removed imported pack ${packId}. It is kept aside until the removed packs are deleted for good`,
        changes: { packId, removed: true, movedTo: result.movedTo },
        events: [makeDomainEvent('pack:removed', { packId })],
        nextSteps: [
          {
            description: 'Confirm the remaining imported packs',
            cli: 'sas run user_sample_list',
            mcp: { tool: 'user_sample_list', args: {} },
            priority: 'secondary',
          },
          {
            description: 'Put it back',
            cli: `sas run user_sample_put_back -p packId=${packId}`,
            mcp: { tool: 'user_sample_put_back', args: { packId } },
            priority: 'secondary',
          },
        ],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: `Failed to remove pack ${packId}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// user_sample_disable_factory
// ---------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// user_sample_backup / user_sample_restore — explicit-path twins of the
// Settings dialogs (user-samples:backup / :restore keep their save/open
// dialogs; the agent passes paths instead).
// -----------------------------------------------------------------------------

export const user_sample_backup: ToolDefinition = {
  name: 'user_sample_backup',
  scope: 'project',
  // Writes a zip outside the app sandbox (may overwrite) — approval-gated.
  irreversible: true,
  deferLoading: true,
  cli: {
    command: 'samples backup',
    examples: ['sas run user_sample_backup -p output=~/Backups/my-samples.zip'],
  },
  description: `Back up the ENTIRE imported user-sample library (every user pack) to a zip at a user-specified path — "back up my samples before I reinstall".

WHEN TO USE: The user wants a portable archive of their imported packs (user-samples/ tree).
WHEN NOT TO USE: For project archives use project_save_as (.sas). Factory packs are re-downloadable (pack_download) and are not included.
INPUTS: output="~/Backups/my-samples.zip" (required — tilde-expanded, .zip auto-appended), overwrite=false (must be true to overwrite an existing file).
OUTPUTS: success → { changes: { outputPath, bytes } }. Failure → { suggestion } (nothing imported yet, bad path, existing file without overwrite, zip failure).`,
  inputSchema: {
    type: 'object',
    properties: {
      output: {
        type: 'string',
        description: 'Destination zip path. Tilde is expanded; .zip auto-appended when missing.',
      },
      overwrite: {
        type: 'boolean',
        description: 'Must be true to overwrite an existing file (default false).',
      },
    },
    required: ['output'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'user_sample_backup';
    const outputRaw = typeof params.output === 'string' ? params.output.trim() : '';
    if (!outputRaw) {
      return {
        success: false,
        action,
        message: 'user_sample_backup requires an output path',
        error: 'missing output',
        suggestion: 'Pass output="~/Backups/my-samples.zip" (or any writable path).',
      };
    }
    const fs = await import('fs');
    const expanded = outputRaw.startsWith('~/') || outputRaw === '~'
      ? path.join(os.homedir(), outputRaw.slice(1))
      : outputRaw;
    const outputPath = expanded.toLowerCase().endsWith('.zip') ? expanded : `${expanded}.zip`;
    if (!path.isAbsolute(outputPath)) {
      return {
        success: false,
        action,
        message: 'Output path must be absolute',
        error: `relative path: ${outputPath}`,
        suggestion: 'Pass an absolute path (or ~/…).',
      };
    }
    if (fs.existsSync(outputPath) && params.overwrite !== true) {
      return {
        success: false,
        action,
        message: `File already exists: ${outputPath}`,
        error: 'file exists',
        suggestion: 'Pass overwrite=true to replace it, or choose a different output path.',
      };
    }
    try {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action,
        message: `Cannot create output directory: ${msg}`,
        error: msg,
        suggestion: 'Choose a writable destination directory.',
      };
    }

    const { UserSampleLibraryService } = await import('../services/user-sample-library-service');
    const res = await UserSampleLibraryService.backupToZip(outputPath);
    if (!res.success) {
      return {
        success: false,
        action,
        message: res.error ?? 'Backup failed',
        error: res.error ?? 'backup failed',
        suggestion:
          res.error?.includes('No imported samples')
            ? 'Nothing to back up yet — import packs first via user_sample_scan → user_sample_import.'
            : 'Check the destination is writable and retry.',
      };
    }
    return {
      success: true,
      action,
      message: `Backed up the user-sample library to ${outputPath} (${res.bytes ?? 0} bytes)`,
      changes: { outputPath, bytes: res.bytes ?? 0 },
      nextSteps: [
        {
          description: 'Restore on another machine (or after a reinstall) with user_sample_restore',
          cli: `sas run user_sample_restore -p input="${outputPath}"`,
          mcp: { tool: 'user_sample_restore', args: { input: outputPath } },
          priority: 'secondary',
        },
      ],
    };
  },
};

export const user_sample_restore: ToolDefinition = {
  name: 'user_sample_restore',
  scope: 'project',
  // Merges packs into the live library — approval-gated (user_sample_remove
  // is the per-pack undo).
  irreversible: true,
  deferLoading: true,
  emits: ['pack:installed'],
  cli: {
    command: 'samples restore',
    examples: ['sas run user_sample_restore -p input=~/Backups/my-samples.zip'],
  },
  description: `Restore user sample packs from a backup zip (made by user_sample_backup) into the live library — merge semantics: packs that already exist are skipped, new ones import.

WHEN TO USE: Bringing an imported-sample library back after a reinstall, or onto a new machine.
WHEN NOT TO USE: For fresh imports from loose folders use user_sample_scan → user_sample_import. Factory packs come from pack_download.
INPUTS: input="~/Backups/my-samples.zip" (required — tilde-expanded path to the backup zip).
OUTPUTS: success → { changes: { imported, skipped } }. Failure → { suggestion } (missing/invalid zip, unzip failure).`,
  inputSchema: {
    type: 'object',
    properties: {
      input: {
        type: 'string',
        description: 'Path to a backup zip created by user_sample_backup. Tilde is expanded.',
      },
    },
    required: ['input'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'user_sample_restore';
    const inputRaw = typeof params.input === 'string' ? params.input.trim() : '';
    if (!inputRaw) {
      return {
        success: false,
        action,
        message: 'user_sample_restore requires an input zip path',
        error: 'missing input',
        suggestion: 'Pass input="~/Backups/my-samples.zip".',
      };
    }
    const fs = await import('fs');
    const inputPath = inputRaw.startsWith('~/') || inputRaw === '~'
      ? path.join(os.homedir(), inputRaw.slice(1))
      : inputRaw;
    if (!fs.existsSync(inputPath)) {
      const remediation = mkRemediation('fs_path_invalid', {
        reason: `No file at ${inputPath}.`,
        fix: 'Point input= at a backup zip created by user_sample_backup.',
      });
      return {
        success: false,
        action,
        message: `Backup zip not found: ${inputPath}`,
        error: 'file not found',
        suggestion: remediationToSuggestion(remediation),
        remediation,
      };
    }

    const { UserSampleLibraryService } = await import('../services/user-sample-library-service');
    const res = await UserSampleLibraryService.restoreFromZip(inputPath);
    if (!res.success) {
      return {
        success: false,
        action,
        message: res.error ?? 'Restore failed',
        error: res.error ?? 'restore failed',
        suggestion: 'Confirm the zip was created by user_sample_backup and is not corrupted.',
      };
    }
    return {
      success: true,
      action,
      message: `Restored user sample packs: ${res.imported ?? 0} imported, ${res.skipped ?? 0} already present`,
      changes: { imported: res.imported ?? 0, skipped: res.skipped ?? 0 },
      events: (res.importedPackIds ?? []).map((packId) =>
        makeDomainEvent('pack:installed', { packId }),
      ),
      nextSteps: [
        {
          description: 'List the library to confirm what came back',
          cli: 'sas run user_sample_list',
          mcp: { tool: 'user_sample_list', args: {} },
          priority: 'primary',
        },
      ],
    };
  },
};

export const user_sample_disable_factory: ToolDefinition = {
  name: 'user_sample_disable_factory',
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  emits: ['pack:removed'],
  cli: {
    command: 'user-samples disable-factory',
    examples: ['sas run user_sample_disable_factory -p kind=drums'],
  },
  description: `Disable the stock/factory sample pack for a kind by renaming its install dir to a "-backup" sibling, so ONLY the user's imported packs resolve. Takes effect after an app restart. user_sample_enable_factory undoes it. WARNING: any project that references stock samples will go silent for those tracks.

WHEN TO USE: The user explicitly wants a "my samples only" setup after importing their own packs.
WHEN NOT TO USE: To remove one of the USER's packs, use user_sample_remove.
INPUTS: kind="drums"|"instruments" (required).
OUTPUTS: success → { changes: { packId, movedTo?, alreadyDisabled? } } and a pack:removed event.`,
  inputSchema: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: Object.keys(FACTORY_PACK_OF),
        description: 'Which factory pack to disable: "drums" or "instruments".',
      },
    },
    required: ['kind'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'user_sample_disable_factory';
    if (!isUserSampleKind(params.kind)) return invalidKind(action, params.kind);
    const kind = params.kind;
    const packId = FACTORY_PACK_OF[kind];
    if (!packId) return invalidKind(action, kind, Object.keys(FACTORY_PACK_OF));
    try {
      const { PackDownloadService } = await import('../services/pack-download-service');
      const result = await PackDownloadService.disableStockPack(packId);
      if (!result.success) {
        return {
          success: false,
          action,
          message: `Failed to disable factory pack for ${kind}: ${result.error ?? 'unknown error'}`,
          error: result.error ?? 'disable failed',
        };
      }
      return {
        success: true,
        action,
        message: result.alreadyDisabled
          ? `Factory ${kind} pack was already disabled`
          : `Disabled factory ${kind} pack (moved to ${result.movedTo ?? 'backup'}); restart the app for it to take effect`,
        changes: {
          packId,
          ...(result.movedTo ? { movedTo: result.movedTo } : {}),
          ...(result.alreadyDisabled ? { alreadyDisabled: true } : {}),
        },
        events: [makeDomainEvent('pack:removed', { packId })],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: `Failed to disable factory pack for ${kind}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

export const user_sample_enable_factory: ToolDefinition = {
  name: 'user_sample_enable_factory',
  scope: 'project',
  deferLoading: true,
  emits: ['pack:installed'],
  cli: {
    command: 'user-samples enable-factory',
    examples: ['sas run user_sample_enable_factory -p kind=drums'],
  },
  description: `Bring back the stock/factory sample pack for a kind that user_sample_disable_factory set aside. Takes effect after an app restart. Refused, with nothing moved, when the pack was downloaded again since.

WHEN TO USE: The user wants the factory drums or instruments back after a "my samples only" setup.
WHEN NOT TO USE: To install a pack that is not on this machine, use pack_download.
INPUTS: kind="drums"|"instruments" (required).
OUTPUTS: success → { changes: { packId, restoredFrom?, nothingToRestore? } } and, when it came back, a pack:installed event.`,
  inputSchema: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: Object.keys(FACTORY_PACK_OF),
        description: 'Which factory pack to bring back: "drums" or "instruments".',
      },
    },
    required: ['kind'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'user_sample_enable_factory';
    if (!isUserSampleKind(params.kind)) return invalidKind(action, params.kind);
    const kind = params.kind;
    const packId = FACTORY_PACK_OF[kind];
    if (!packId) return invalidKind(action, kind, Object.keys(FACTORY_PACK_OF));
    try {
      const { PackDownloadService } = await import('../services/pack-download-service');
      const { success, restoredFrom, nothingToRestore, error } = await PackDownloadService.enableStockPack(packId);
      if (!success) {
        return { success: false, action, message: `The factory ${kind} pack was not brought back: ${error ?? 'unknown error'}`, error: error ?? 'enable failed' };
      }
      return {
        success: true,
        action,
        message: nothingToRestore
          ? `No factory ${kind} pack is set aside`
          : `The factory ${kind} pack is back; restart the app for it to take effect`,
        changes: { packId, ...(restoredFrom ? { restoredFrom } : {}), ...(nothingToRestore ? { nothingToRestore } : {}) },
        events: nothingToRestore ? [] : [makeDomainEvent('pack:installed', { packId })],
      };
    } catch (err) {
      return { success: false, action, message: `The factory ${kind} pack was not brought back`, error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const user_sample_put_back: ToolDefinition = {
  name: 'user_sample_put_back',
  scope: 'project',
  deferLoading: true,
  emits: ['pack:installed'],
  cli: {
    command: 'user-samples put-back',
    examples: ['sas run user_sample_put_back -p packId=user-drums-my-pack'],
  },
  description: `Put an imported pack that user_sample_remove set aside back into the library. Its sounds can be picked again at once. Refused when the same pack was imported again since.

WHEN TO USE: The user removed a pack by mistake, or wants it back.
WHEN NOT TO USE: For a backup zip, use user_sample_restore.
INPUTS: packId (required — from "removed" of user_sample_list).
OUTPUTS: success → { changes: { packId } } and a pack:installed event.`,
  inputSchema: {
    type: 'object',
    properties: { packId: { type: 'string', description: 'Id of a removed pack (from user_sample_list).' } },
    required: ['packId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'user_sample_put_back';
    const packId = typeof params.packId === 'string' ? params.packId : '';
    const suggestion = 'Call user_sample_list and pass the packId of one of its removed packs.';
    if (!packId) return { success: false, action, message: 'user_sample_put_back requires a packId', error: 'missing_packId', suggestion };
    try {
      const { UserSampleLibraryService } = await import('../services/user-sample-library-service');
      const { success, displayName, error = 'put back failed' } = await UserSampleLibraryService.putBack(packId);
      if (!success) return { success: false, action, message: error, error, suggestion };
      return {
        success: true,
        action,
        message: `${displayName ?? packId} is back in the library`,
        changes: { packId },
        events: [makeDomainEvent('pack:installed', { packId })],
      };
    } catch (err) {
      return { success: false, action, message: `Pack ${packId} was not put back`, error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const user_sample_purge_removed: ToolDefinition = {
  name: 'user_sample_purge_removed',
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  cli: {
    command: 'user-samples purge-removed',
    examples: ['sas run user_sample_purge_removed', 'sas run user_sample_purge_removed -p olderThanDays=30'],
  },
  description: `Delete the packs that user_sample_remove set aside for good, which frees their disk space. IRREVERSIBLE. Never touches a pack that is in the library.

WHEN TO USE: Only when the user asks to free the space of packs they removed.
WHEN NOT TO USE: To remove a pack from the library, use user_sample_remove.
INPUTS: olderThanDays (optional): only those removed at least so many days ago. Without it, all of them.
OUTPUTS: { changes: { purged: number, failed: [{ name, error }] } }.`,
  inputSchema: {
    type: 'object',
    properties: { olderThanDays: { type: 'number', minimum: 0, description: 'Keep the packs removed fewer days ago than this.' } },
  },
  async handler(params): Promise<OperationResult> {
    const action = 'user_sample_purge_removed';
    const days = params.olderThanDays ?? 0;
    if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) {
      return { success: false, action, message: 'olderThanDays must be a number of days, 0 or more', error: 'invalid_olderThanDays' };
    }
    try {
      const { UserSampleLibraryService } = await import('../services/user-sample-library-service');
      const { purged, failed } = await UserSampleLibraryService.purgeRemoved(days);
      return {
        success: failed.length === 0,
        action,
        message: `Deleted ${purged} removed pack${purged === 1 ? '' : 's'} for good${failed.length ? `; ${failed.length} could not be deleted` : ''}`,
        changes: { purged, failed },
        ...(failed.length ? { error: 'purge_incomplete' } : {}),
      };
    } catch (err) {
      return { success: false, action, message: 'The removed packs were not deleted', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const userSampleTools: ToolDefinition[] = [
  user_sample_scan,
  user_sample_import,
  user_sample_list,
  user_sample_usage,
  user_sample_remove,
  user_sample_put_back,
  user_sample_purge_removed,
  user_sample_disable_factory,
  user_sample_enable_factory,
  user_sample_backup,
  user_sample_restore,
];
