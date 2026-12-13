/**
 * Sample-track + library + audio-track tools (Phase 5a) — agent twins of the
 * `sample-track:*` / `sample-library:*` / `audio-track:*` IPC handlers,
 * wrapping the same services (sample-library-service, sample-ingestion-service).
 * The two audio-track tools answer only their project gate off a core project (S-591C).
 *
 * `sample_track_delete` mirrors the handler's ENGINE-FIRST discipline:
 * the engine track is deleted before the DB row, so a failed engine call
 * never leaves an orphaned engine track playing a deleted row.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { mkRemediation } from '../services/next-steps-engine';
import { requireProjectAsync } from './lib/prerequisites';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';

function fail(
  action: string,
  message: string,
  category: Parameters<typeof mkRemediation>[0] = 'unknown',
  retryable = true,
): OperationResult {
  return {
    success: false,
    action,
    message,
    error: message,
    remediation: mkRemediation(category, { retryable }),
  };
}

// ── Sample tracks ────────────────────────────────────────────────────────────

interface SampleLibraryServiceSlice {
  getSampleTrackById(id: string): { id: string; engineTrackId: string | null } | null;
  deleteSampleTrack(id: string): boolean;
  updateSampleTrack(
    id: string,
    updates: Record<string, unknown>,
  ): unknown;
  getSampleTracksForScene(sceneId: string, projectId: string): unknown[];
}

async function getSampleLibrarySlice(): Promise<SampleLibraryServiceSlice> {
  const { getSampleLibraryService } = await import('../services/sample-library-service');
  return getSampleLibraryService() as unknown as SampleLibraryServiceSlice;
}

export const sample_track_list: ToolDefinition = {
  name: 'sample_track_list',
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'sample-track list',
    examples: ['sas run sample_track_list -p sceneId=<id>'],
  },
  description: `List sample tracks for a scene (audio-sample-backed tracks, distinct from synth/MIDI tracks — those are dsl_list_tracks).

INPUTS: sceneId (required).
OUTPUTS: success → { changes: { tracks } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'Scene DB id' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sample_track_list');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const sceneId = typeof params.sceneId === 'string' ? params.sceneId : '';
    if (!sceneId) {
      return fail(
        'sample_track_list',
        "Pass 'sceneId'",
        'validation_failed',
        false,
      );
    }
    try {
      const service = await getSampleLibrarySlice();
      const tracks = service.getSampleTracksForScene(sceneId, projectCheck.project.id);
      return {
        success: true,
        action: 'sample_track_list',
        message: `${tracks.length} sample track(s)`,
        changes: { tracks },
      };
    } catch (err) {
      return fail('sample_track_list', err instanceof Error ? err.message : String(err));
    }
  },
};

export const sample_track_update: ToolDefinition = {
  name: 'sample_track_update',
  scope: 'project',
  deferLoading: true,
  emits: ['sample-track:updated'],
  cli: {
    command: 'sample-track update',
    examples: ['sas run sample_track_update -p trackId=<id> -p displayName="Kick loop"'],
  },
  description: `Update a sample track's metadata (display name, color, mute/solo flags).

INPUTS: trackId (required) + any of displayName, color, muted, soloed.
OUTPUTS: success → { changes: { track } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string', description: 'Sample-track DB id (see sample_track_list)' },
      displayName: { type: 'string' },
      color: { type: 'string' },
      muted: { type: 'boolean' },
      soloed: { type: 'boolean' },
    },
    required: ['trackId'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sample_track_update');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const trackId = typeof params.trackId === 'string' ? params.trackId : '';
    if (!trackId) {
      return fail('sample_track_update', "Requires 'trackId'", 'validation_failed', false);
    }
    const updates: Record<string, unknown> = {};
    for (const key of ['displayName', 'color', 'muted', 'soloed']) {
      if (params[key] !== undefined) updates[key] = params[key];
    }
    if (Object.keys(updates).length === 0) {
      return fail(
        'sample_track_update',
        'Nothing to update — pass displayName, color, muted, or soloed',
        'validation_failed',
        false,
      );
    }
    try {
      const service = await getSampleLibrarySlice();
      if (!service.getSampleTrackById(trackId)) {
        return fail('sample_track_update', `No sample track ${trackId}`, 'track_not_found', false);
      }
      const track = service.updateSampleTrack(trackId, updates);
      return {
        success: true,
        action: 'sample_track_update',
        message: `Sample track ${trackId} updated`,
        changes: { track },
        events: [makeDomainEvent('sample-track:updated', { trackId })],
      };
    } catch (err) {
      return fail('sample_track_update', err instanceof Error ? err.message : String(err));
    }
  },
};

export const sample_track_delete: ToolDefinition = {
  name: 'sample_track_delete',
  scope: 'project',
  deferLoading: true,
  emits: ['sample-track:deleted'],
  cli: {
    command: 'sample-track delete',
    examples: ['sas run sample_track_delete -p trackId=<id>'],
  },
  description: `Delete a sample track. ENGINE-FIRST: removes the engine track before the DB row so a failed engine call never orphans live audio.

INPUTS: trackId (required).
OUTPUTS: success → { changes: { trackId } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string', description: 'Sample-track DB id (see sample_track_list)' },
    },
    required: ['trackId'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('sample_track_delete');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const trackId = typeof params.trackId === 'string' ? params.trackId : '';
    if (!trackId) {
      return fail('sample_track_delete', "Requires 'trackId'", 'validation_failed', false);
    }
    try {
      const service = await getSampleLibrarySlice();
      const sampleTrack = service.getSampleTrackById(trackId);
      if (!sampleTrack) {
        return fail('sample_track_delete', `No sample track ${trackId}`, 'track_not_found', false);
      }
      if (sampleTrack.engineTrackId) {
        const { getSharedEngine } = await import('../../audio-engine/engine-client');
        const engine = await getSharedEngine();
        const deleteResult = await engine.deleteTrack(sampleTrack.engineTrackId);
        if (!deleteResult.ok) {
          return fail(
            'sample_track_delete',
            `Engine refused to delete the track: ${deleteResult.error}`,
            'engine_unreachable',
          );
        }
      }
      if (!service.deleteSampleTrack(trackId)) {
        return fail('sample_track_delete', 'Failed to delete the DB row');
      }
      return {
        success: true,
        action: 'sample_track_delete',
        message: `Sample track ${trackId} deleted`,
        changes: { trackId },
        events: [makeDomainEvent('sample-track:deleted', { trackId })],
      };
    } catch (err) {
      return fail('sample_track_delete', err instanceof Error ? err.message : String(err));
    }
  },
};

// ── Library ──────────────────────────────────────────────────────────────────

export const library_import_directory: ToolDefinition = {
  name: 'library_import_directory',
  scope: 'project',
  deferLoading: true,
  emits: ['sample:imported'],
  cli: {
    command: 'library import',
    examples: ['sas run library_import_directory -p path="~/Music/breaks"'],
  },
  description: `Recursively import audio files from a directory into the sample library (MIR analysis runs per file: BPM, key, category).

INPUTS: path (string, required; supports ~).
OUTPUTS: success → { changes: { imported, skipped, errors, sampleIds } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Directory to import (supports ~)' },
    },
    required: ['path'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('library_import_directory');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const rawPath = typeof params.path === 'string' ? params.path.trim() : '';
    if (!rawPath) {
      return fail('library_import_directory', "Requires 'path'", 'fs_path_invalid', false);
    }
    try {
      const os = await import('os');
      const path = await import('path');
      const sourcePath = rawPath.startsWith('~')
        ? path.join(os.homedir(), rawPath.slice(1))
        : rawPath;
      const { getSampleIngestionService } = await import('../services/sample-ingestion-service');
      const service = getSampleIngestionService() as unknown as {
        importFromDirectory(p: string): Promise<{
          success?: boolean;
          imported: number;
          skipped: number;
          errors: unknown[];
          samples?: Array<{ id?: string }>;
          error?: string;
        }>;
      };
      const result = await service.importFromDirectory(sourcePath);
      const sampleIds = (result?.samples ?? [])
        .map((s) => s.id)
        .filter((id): id is string => typeof id === 'string');
      return {
        success: result.success !== false,
        action: 'library_import_directory',
        message: `Imported ${result.imported}, skipped ${result.skipped}`,
        ...(result.success === false ? { error: result.error ?? 'import_failed' } : {}),
        changes: {
          imported: result.imported,
          skipped: result.skipped,
          errors: result.errors,
          sampleIds,
        },
        ...(sampleIds.length > 0
          ? { events: [makeDomainEvent('sample:imported', { sampleIds })] }
          : {}),
      };
    } catch (err) {
      return fail('library_import_directory', err instanceof Error ? err.message : String(err));
    }
  },
};

export const library_sync: ToolDefinition = {
  name: 'library_sync',
  scope: 'project',
  deferLoading: true,
  emits: ['library:synced'],
  cli: {
    command: 'library sync',
    examples: ['sas library sync'],
  },
  description: `Reconcile the sample library with the filesystem: prune rows whose files vanished and re-index orphan audio files found on disk.

OUTPUTS: success → { changes: { missing, orphaned, reindexed, errors } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('library_sync');
    if (!projectCheck.ok) return projectCheck.errorResult;
    try {
      const { getSampleIngestionService } = await import('../services/sample-ingestion-service');
      const service = getSampleIngestionService() as unknown as {
        syncLibraryWithFilesystem(opts: { reindexOrphanFiles: boolean }): Promise<{
          success?: boolean;
          missing: number;
          orphaned: number;
          reindexed: number;
          errors: unknown[];
          error?: string;
        }>;
      };
      const result = await service.syncLibraryWithFilesystem({ reindexOrphanFiles: true });
      return {
        success: result.success !== false,
        action: 'library_sync',
        message: `Library synced: ${result.missing} missing, ${result.reindexed} re-indexed`,
        ...(result.success === false ? { error: result.error ?? 'sync_failed' } : {}),
        changes: {
          missing: result.missing,
          orphaned: result.orphaned,
          reindexed: result.reindexed,
          errors: result.errors,
        },
        events: [
          makeDomainEvent('library:synced', {
            added: result.reindexed,
            removed: result.missing,
          }),
        ],
      };
    } catch (err) {
      return fail('library_sync', err instanceof Error ? err.message : String(err));
    }
  },
};

// ── Audio (stem) tracks ──────────────────────────────────────────────────────

export const audio_track_list: ToolDefinition = {
  name: 'audio_track_list',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'audio-track list',
    examples: ['sas audio-track list'],
  },
  description: `List the project's audio (stem/long-form) tracks — distinct from synth tracks (dsl_list_tracks) and sample tracks (sample_track_list).

OUTPUTS: success → { changes: { audioTracks } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'audio_track_list';
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck.errorResult;
    // S-591C (D-879): no legacy project is ever bound, and on a core project the registry runs this tool's core handler
    // (core/core-sample-handlers.ts), so the gate above always answered; the legacy body (the binding store's audio-track
    // read, the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

export const audio_track_delete: ToolDefinition = {
  name: 'audio_track_delete',
  scope: 'project',
  deferLoading: true,
  emits: ['track:deleted'],
  cli: {
    command: 'audio-track delete',
    examples: ['sas run audio_track_delete -p trackId=<id>'],
  },
  description: `Delete an audio (stem) track: removes the engine track first when one is live, then the DB row.

INPUTS: trackId (required — see audio_track_list); engineTrackId (optional — pass when the row carries one to also remove the live engine track).
OUTPUTS: success → { changes: { trackId } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string', description: 'Audio-track DB id' },
      engineTrackId: { type: 'string', description: 'Live engine track id, when known' },
    },
    required: ['trackId'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'audio_track_delete';
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck.errorResult;
    // S-591C (D-879): no legacy project is ever bound, and on a core project the registry runs this tool's core handler
    // (core/core-clip-edit-handlers.ts), so the gate above always answered (before the trackId check); the legacy body
    // (the engine delete, then the binding store's row delete in the music DB) is gone.
    return legacyArrangementRefusal(action);
  },
};

export const sampleLibraryTools: ToolDefinition[] = [
  sample_track_list,
  sample_track_update,
  sample_track_delete,
  library_import_directory,
  library_sync,
  audio_track_list,
  audio_track_delete,
];
