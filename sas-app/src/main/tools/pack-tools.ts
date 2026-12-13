/**
 * Sample-pack tools (Phase 5a) — agent twins of the `sample-pack:*` (legacy
 * loop pack, SamplePackDownloadService) and `pack:*` (versioned drum /
 * instrument packs, PackDownloadService) IPC families. One tool set spans
 * both: `family` selects the service, mirroring how the two handler
 * families coexist.
 *
 * Downloads are long (GB-scale) and the services push their own progress to
 * the renderer; the tools return immediately with started/already-running
 * state — poll pack_get_status.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { mkRemediation } from '../services/next-steps-engine';
import type { PackCancelOutcome } from '../services/pack-download-service';
import { requireProjectAsync } from './lib/prerequisites';

type PackFamily = 'loops' | 'versioned';
type PackInstallResult = { success: boolean; error?: string };

function normalizeFamily(raw: unknown): PackFamily {
  return raw === 'versioned' ? 'versioned' : 'loops';
}

function fail(action: string, message: string, retryable = true): OperationResult {
  return {
    success: false,
    action,
    message,
    error: message,
    remediation: mkRemediation('unknown', { retryable }),
  };
}

interface SamplePackServiceSlice {
  getAvailablePacks(): unknown[];
  isPackInstalled(packId: string): boolean;
  getPackInstallInfo(packId: string): unknown;
  getStatus(): unknown;
  startDownload(packId: string, window: unknown): Promise<PackInstallResult>;
  cancelDownload(): Promise<void>;
}

interface VersionedPackServiceSlice {
  getAvailablePacks(): unknown[];
  isCurrent(packId: string): Promise<boolean>;
  getInstalledVersion(packId: string): Promise<string | null>;
  getStatus(packId?: string): unknown;
  startDownload(packId: string, window: unknown): Promise<PackInstallResult>;
  cancelDownload(packId: string): Promise<PackCancelOutcome>;
}

async function getLoopPackService(): Promise<SamplePackServiceSlice> {
  const { SamplePackDownloadService } = await import('../services/sample-pack-download-service');
  return SamplePackDownloadService as unknown as SamplePackServiceSlice;
}

async function getVersionedPackService(): Promise<VersionedPackServiceSlice> {
  const { PackDownloadService } = await import('../services/pack-download-service');
  return PackDownloadService as unknown as VersionedPackServiceSlice;
}

async function getMainWindowOrNull(): Promise<unknown> {
  try {
    const { BrowserWindow } = await import('electron');
    return BrowserWindow.getAllWindows()[0] || null;
  } catch {
    return null;
  }
}

export const pack_list_available: ToolDefinition = {
  name: 'pack_list_available',
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'pack list',
    examples: ['sas pack list', 'sas run pack_list_available -p family=versioned'],
  },
  description: `List downloadable sample packs. family='loops' (legacy loop library pack) or 'versioned' (drum/instrument packs). Omit family to get both.

OUTPUTS: success → { changes: { loops?, versioned? } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      family: { type: 'string', enum: ['loops', 'versioned'] },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    // #608: packs are machine state (installed under userData), not project state: no project needed, on any project kind.
    try {
      const family = typeof params.family === 'string' ? params.family : undefined;
      const changes: Record<string, unknown> = {};
      if (!family || family === 'loops') {
        changes.loops = (await getLoopPackService()).getAvailablePacks();
      }
      if (!family || family === 'versioned') {
        changes.versioned = (await getVersionedPackService()).getAvailablePacks();
      }
      return {
        success: true,
        action: 'pack_list_available',
        message: 'Available packs listed',
        changes,
      };
    } catch (err) {
      return fail('pack_list_available', err instanceof Error ? err.message : String(err));
    }
  },
};

export const pack_get_status: ToolDefinition = {
  name: 'pack_get_status',
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'pack status',
    examples: ['sas run pack_get_status -p packId=drums-large -p family=versioned'],
  },
  description: `Read a pack's install/download state: installed flag (+ version/currency for versioned packs) and live download status.

INPUTS: packId (required), family ('loops'|'versioned', default 'loops').
OUTPUTS: success → { changes: { installed, status, installedVersion?, isCurrent?, installInfo?, libraryIndex? } } (libraryIndex: a library pack's { total, keysAnalysed, running }).`,
  inputSchema: {
    type: 'object',
    properties: {
      packId: { type: 'string', description: 'Pack id (see pack_list_available)' },
      family: { type: 'string', enum: ['loops', 'versioned'] },
    },
    required: ['packId'],
  },
  async handler(params): Promise<OperationResult> {
    const packId = typeof params.packId === 'string' ? params.packId : '';
    if (!packId) {
      return {
        success: false,
        action: 'pack_get_status',
        message: "Requires 'packId'",
        error: 'missing_pack_id',
        remediation: mkRemediation('validation_failed', { retryable: false }),
      };
    }
    try {
      if (normalizeFamily(params.family) === 'versioned') {
        const service = await getVersionedPackService();
        const [isCurrent, installedVersion] = await Promise.all([
          service.isCurrent(packId),
          service.getInstalledVersion(packId),
        ]);
        return {
          success: true,
          action: 'pack_get_status',
          message: `Pack ${packId}: ${installedVersion ? `v${installedVersion}${isCurrent ? ' (current)' : ' (update available)'}` : 'not installed'}`,
          changes: {
            installed: installedVersion !== null,
            installedVersion,
            isCurrent,
            status: service.getStatus(packId),
            // #608: a library pack's key pass (null for a folder pack without a library index)
            libraryIndex: (await import('../services/loop-library')).libraryIndexStatus(packId),
          },
        };
      }
      const service = await getLoopPackService();
      const installed = service.isPackInstalled(packId);
      return {
        success: true,
        action: 'pack_get_status',
        message: `Pack ${packId}: ${installed ? 'installed' : 'not installed'}`,
        changes: {
          installed,
          installInfo: service.getPackInstallInfo(packId),
          status: service.getStatus(),
        },
      };
    } catch (err) {
      return fail('pack_get_status', err instanceof Error ? err.message : String(err));
    }
  },
};

export const pack_download: ToolDefinition = {
  name: 'pack_download',
  scope: 'project',
  deferLoading: true,
  emits: ['pack:download-state'],
  cli: {
    command: 'pack download',
    examples: ['sas run pack_download -p packId=drums-large -p family=versioned'],
  },
  description: `Download a sample pack (multi-GB, with renderer progress). Folder packs (family 'versioned') are available without an open project. Legacy loop-library imports require a project.

INPUTS: packId (required), family ('loops'|'versioned', default 'loops').
OUTPUTS: { changes: { started, result } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      packId: { type: 'string', description: 'Pack id (see pack_list_available)' },
      family: { type: 'string', enum: ['loops', 'versioned'] },
    },
    required: ['packId'],
  },
  async handler(params): Promise<OperationResult> {
    const family = normalizeFamily(params.family);
    if (family === 'loops') {
      const projectCheck = await requireProjectAsync('pack_download');
      if (!projectCheck.ok) return projectCheck.errorResult;
    }
    const packId = typeof params.packId === 'string' ? params.packId : '';
    if (!packId) {
      return {
        success: false,
        action: 'pack_download',
        message: "Requires 'packId'",
        error: 'missing_pack_id',
        remediation: mkRemediation('validation_failed', { retryable: false }),
      };
    }
    try {
      const window = await getMainWindowOrNull();
      const service =
        family === 'versioned' ? await getVersionedPackService() : await getLoopPackService();
      const result = await service.startDownload(packId, window);
      if (!result.success) return fail('pack_download', result.error ?? 'Download failed.');
      return {
        success: true,
        action: 'pack_download',
        message: `Pack ${packId} download started (poll pack_get_status)`,
        changes: { started: true, result },
        events: [makeDomainEvent('pack:download-state', { packId, state: 'started' })],
        nextSteps: [
          {
            description: 'Check download progress',
            cli: `sas run pack_get_status -p packId=${packId} -p family=${family}`,
            mcp: { tool: 'pack_get_status', args: { packId, family } },
            priority: 'primary',
          },
        ],
      };
    } catch (err) {
      return fail('pack_download', err instanceof Error ? err.message : String(err));
    }
  },
};

export const pack_cancel: ToolDefinition = {
  name: 'pack_cancel',
  scope: 'project',
  deferLoading: true,
  emits: ['pack:download-state'],
  cli: {
    command: 'pack cancel',
    examples: ['sas run pack_cancel -p family=versioned -p packId=drums-large'],
  },
  description: `Cancel an in-flight pack download.

INPUTS: family ('loops'|'versioned', default 'loops'); packId (required for versioned).
OUTPUTS: success → { changes: { cancelled: true } }. If a versioned request cannot cancel, changes contains cancelled: false and the outcome.`,
  inputSchema: {
    type: 'object',
    properties: {
      packId: { type: 'string', description: 'Pack id (versioned family only)' },
      family: { type: 'string', enum: ['loops', 'versioned'] },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    try {
      const family = normalizeFamily(params.family);
      if (family === 'versioned') {
        if (typeof params.packId !== 'string' || !params.packId) {
          return fail('pack_cancel', "Requires 'packId'", false);
        }
        const service = await getVersionedPackService();
        const outcome = await service.cancelDownload(params.packId);
        if (outcome.status !== 'cancelled') {
          const message = outcome.status === 'error' ? outcome.error
            : outcome.status === 'complete' ? 'Installation completed before it could be cancelled'
            : 'No download is in progress';
          return {
            ...fail('pack_cancel', message, false),
            changes: { cancelled: false, outcome: outcome.status },
          };
        }
      } else {
        const service = await getLoopPackService();
        await service.cancelDownload();
      }
      return {
        success: true,
        action: 'pack_cancel',
        message: 'Download cancelled',
        changes: { cancelled: true },
        events: [
          makeDomainEvent('pack:download-state', {
            packId: typeof params.packId === 'string' ? params.packId : 'unknown',
            state: 'cancelled',
          }),
        ],
      };
    } catch (err) {
      return fail('pack_cancel', err instanceof Error ? err.message : String(err));
    }
  },
};

export const packTools: ToolDefinition[] = [
  pack_list_available,
  pack_get_status,
  pack_download,
  pack_cancel,
];
