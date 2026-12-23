/**
 * Sample-library tools (Phase 1d).
 *
 *   - search_samples — filter/list the library
 *   - import_samples — ingest files/dirs from disk into the library
 *   - add_sample_track — drop a library sample into the active scene
 *
 * Each wraps an existing service method with agent-first envelope shaping:
 * semantic names, suggestion on failure, domain events on mutation.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { getSampleLibraryService } from '../services/sample-library-service';
import { getSampleIngestionService } from '../services/sample-ingestion-service';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import {
  requireActiveScene,
  requireProject,
  findSceneBySelector,
  findSampleBySelector,
} from './lib/prerequisites';
import { fitSampleToBars } from '../services/sample-bars-fit-service';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { playRefusalRemediation } from './lib/play-takeover-remediation';
import {
  FILE_TOO_LONG_FOR_PREVIEW,
  PREVIEW_TOO_LONG_MESSAGE,
  previewTooLong,
} from '../services/preview-file-too-long';
import {
  dbSceneIdFromAnyId,
  getSceneBars,
  ALLOWED_SCENE_BARS,
} from '../services/scene-service';
import { getSharedEngine } from '../../audio-engine/engine-client';
import type { DbSample } from '../../shared/types/sample-library.types';

// -----------------------------------------------------------------------------
// Types / helpers
// -----------------------------------------------------------------------------

interface DbSampleShape {
  id: string;
  filename?: string;
  file_path?: string;
  filePath?: string;
  duration_seconds?: number;
  durationSeconds?: number;
  duration_bars?: number;
  durationBars?: number;
  bpm?: number | null;
  key_tonic?: string | null;
  keyTonic?: string | null;
  key_mode?: string | null;
  keyMode?: string | null;
  category?: string | null;
}

function parseKey(raw: string): { tonic: string; mode?: string } {
  const m = raw.trim().match(/^([A-G][#b]?)(?:\s+(major|minor))?$/i);
  if (m) {
    return { tonic: m[1].toUpperCase(), mode: m[2]?.toLowerCase() };
  }
  return { tonic: raw.trim().toUpperCase() };
}

function formatKey(tonic: string | null | undefined, mode: string | null | undefined): string | null {
  if (!tonic) return null;
  return mode ? `${tonic} ${mode}` : tonic;
}

function toSemanticSample(s: DbSampleShape): Record<string, unknown> {
  const filePath = s.filePath ?? s.file_path ?? '';
  const duration = s.durationSeconds ?? s.duration_seconds ?? null;
  const tonic = s.keyTonic ?? s.key_tonic ?? null;
  const mode = s.keyMode ?? s.key_mode ?? null;
  return {
    id: s.id,
    name: s.filename ?? path.basename(filePath),
    path: filePath,
    bpm: s.bpm ?? null,
    key: formatKey(tonic, mode),
    category: s.category ?? null,
    durationSeconds: duration,
  };
}

// =============================================================================
// search_samples
// =============================================================================

const DEFAULT_SEARCH_LIMIT = 20;

export const search_samples: ToolDefinition = {
  name: 'search_samples',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'sample search',
    examples: [
      'sas sample search --query kick --bpm 90',
      'sas run search_samples -p query=kick -p bpm=90',
    ],
  },
  description: `Search the sample library by BPM, key, category, or text. Read-only. Returns a ranked match list with semantic names + path + metadata so the agent can pick one and call add_sample_track.

WHEN TO USE: User asks "what samples do I have?", "find breakbeats at 90 BPM", "list A-minor drums", or before calling add_sample_track when the user names a sample by keyword. Also call when deciding whether to import new samples (empty result → suggest import_samples).
WHEN NOT TO USE: To add a sample to a scene, use add_sample_track. To ingest new samples from disk, use import_samples.
INPUTS: query="breakbeat" (optional text search), bpm=136 (optional ±2 BPM match), key="A minor" (optional), category="drums" (optional — drums, bass, synth, vocal, fx, perc, keys, guitar, other), limit=20 (optional, max results; default 20).
OUTPUTS: success → { changes: { samples: [{id, name, path, bpm, key, category, durationSeconds}], count } }. Empty list is success=true with a suggestion. Failure → { error } on DB issues.`,
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Text search (matches filename).' },
      bpm: { type: 'number', description: 'Match this BPM (±2 tolerance).' },
      key: { type: 'string', description: 'Key to match e.g. "A minor", "C", "F# major".' },
      category: { type: 'string', description: 'Category: drums, bass, synth, vocal, fx, perc, keys, guitar, other.' },
      limit: { type: 'number', description: 'Max results returned (default 20).' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    try {
      const limit = typeof params.limit === 'number' ? Math.max(1, Math.floor(params.limit)) : DEFAULT_SEARCH_LIMIT;

      const filter: Record<string, unknown> = {};
      if (typeof params.query === 'string' && params.query.length > 0) {
        filter.searchQuery = params.query;
      }
      if (typeof params.bpm === 'number') filter.bpm = params.bpm;
      if (typeof params.category === 'string' && params.category.length > 0) {
        filter.category = params.category;
      }
      if (typeof params.key === 'string' && params.key.length > 0) {
        filter.key = parseKey(params.key);
      }

      // A file imported into the project is not in the library. It has a name and a tempo, but no key and no category.
      const { projectSampleInfo, projectSamplesNamed } = await import('../services/core-project-samples');
      const imported = filter.key || filter.category ? [] : (await projectSamplesNamed(String(filter.searchQuery ?? '')))
        .map(projectSampleInfo).filter(({ bpm }) => typeof params.bpm !== 'number' || (bpm != null && Math.abs(bpm - params.bpm) <= 2));
      const all: unknown[] = [...imported, ...getSampleLibraryService().getFilteredSamples(filter as never)];
      const samples = all.slice(0, limit).map((s) => toSemanticSample(s as DbSampleShape));

      if (all.length === 0) {
        return {
          success: true,
          action: 'search_samples',
          message: 'No samples match those filters (0 samples)',
          changes: { samples, count: 0 },
          suggestion:
            'Broaden the filters (drop bpm/key/category), or call import_samples to add new audio files.',
        };
      }

      return {
        success: true,
        action: 'search_samples',
        message: `Found ${all.length} sample${all.length === 1 ? '' : 's'} (returning ${samples.length})`,
        changes: { samples, count: all.length },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'search_samples',
        message: 'Failed to search sample library',
        error: msg,
      };
    }
  },
};

// =============================================================================
// import_samples
// =============================================================================

export const import_samples: ToolDefinition = {
  name: 'import_samples',
  deferLoading: true,
  cli: {
    command: 'sample import',
    examples: [
      'sas sample import --paths /Users/me/drum-loops',
      'sas run import_samples --json-body \'{"paths":["/Users/me/drum-loops"]}\'',
    ],
  },
  description: `Import audio files (and/or whole directories) into the sample library. Hashes for dedup, analyzes BPM/key via the audio processor, categorizes by filename heuristics, and copies into the library storage dir.

WHEN TO USE: User points at a file or directory of audio to bring into the library ("import these samples", "I have samples in ~/drum-loops, use them", "add amen.wav to my library"). Run before add_sample_track when the sample isn't in the library yet.
WHEN NOT TO USE: To use a sample already in the library, skip this and go straight to add_sample_track. For processing an existing audio file without adding to the library, use the sas-audio-tool MCP tools.
INPUTS: paths=["/path/to/dir", "/path/to/file.wav"] (required — array of absolute paths; mix of files and dirs allowed).
OUTPUTS: success → { changes: { imported, skipped, failed: [{file, error}], samples: [{id, filename, ...}] (into the open project; into the library: [id...]) }, events: [sample:imported] }. Partial: success=true with failed[] populated. Failure → { error } when no paths given or all paths invalid.`,
  inputSchema: {
    type: 'object',
    properties: {
      paths: {
        type: 'array',
        description: 'Absolute paths to audio files or directories to import.',
        items: { type: 'string' },
      },
    },
    required: ['paths'],
  },
  async handler(params): Promise<OperationResult> {
    const paths = Array.isArray(params.paths) ? (params.paths as string[]) : [];
    if (paths.length === 0) {
      return {
        success: false,
        action: 'import_samples',
        message: 'import_samples requires at least one path',
        error: 'paths is empty',
        suggestion: 'Pass paths=["/path/to/file.wav"] or ["/path/to/directory/"].',
      };
    }

    const ingestion = getSampleIngestionService();
    let imported = 0;
    let skipped = 0;
    const failed: Array<{ file: string; error: string }> = [];
    const sampleIds: string[] = [];

    for (const p of paths) {
      let st: { isDirectory: () => boolean; isFile: () => boolean };
      try {
        st = (await fs.stat(p)) as { isDirectory: () => boolean; isFile: () => boolean };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          success: false,
          action: 'import_samples',
          message: `Path not found: ${p}`,
          error: `Path not found: ${p} (${msg})`,
          suggestion: 'Check the path exists and is readable. Use an absolute path.',
        };
      }

      if (st.isDirectory()) {
        const result = await ingestion.importFromDirectory(p);
        imported += result.imported ?? 0;
        skipped += result.skipped ?? 0;
        if (Array.isArray(result.errors)) {
          for (const e of result.errors) failed.push(e);
        }
        if (Array.isArray(result.samples)) {
          for (const s of result.samples) sampleIds.push(s.id);
        }
      } else if (st.isFile()) {
        const s = await ingestion.importSingleFile(p);
        if (s) {
          imported += 1;
          sampleIds.push(s.id);
        } else {
          failed.push({ file: p, error: 'importSingleFile returned null (unsupported format or hash collision)' });
        }
      } else {
        failed.push({ file: p, error: 'path is neither file nor directory' });
      }
    }

    return {
      success: true,
      action: 'import_samples',
      message:
        failed.length === 0
          ? `Imported ${imported} sample${imported === 1 ? '' : 's'}${skipped > 0 ? ` (skipped ${skipped} duplicates)` : ''}`
          : `Imported ${imported} sample${imported === 1 ? '' : 's'}, ${failed.length} failed${skipped > 0 ? `, ${skipped} skipped` : ''}`,
      changes: {
        imported,
        skipped,
        failed,
        sampleIds,
      },
      events:
        sampleIds.length > 0
          ? [makeDomainEvent('sample:imported', { sampleIds })]
          : undefined,
      suggestion:
        failed.length > 0
          ? `Some files failed to import. Check the failed[] list for details. Common causes: unsupported format (only wav/mp3/aiff/flac/ogg), duplicate hash, missing read permission.`
          : undefined,
    };
  },
};

// =============================================================================
// add_sample_track
// =============================================================================

export const add_sample_track: ToolDefinition = {
  name: 'add_sample_track',
  deferLoading: true,
  cli: {
    command: 'sample add',
    examples: [
      'sas sample add --sample-id <sampleId>',
      'sas run add_sample_track -p sampleId=<sampleId>',
    ],
  },
  description: `Add a sample from the library as a track in the active scene. Creates a DB record for the sample-track; the engine-side clip loading happens via the existing scene-load pipeline.

WHEN TO USE: User wants a sample played as part of a scene ("use amen.wav as my drum loop", "drop this 808 into the verse", "add this vocal chop"). Pair with search_samples when the user names a sample by keyword you need to resolve.
WHEN NOT TO USE: To import a file from disk that's NOT yet in the library, use import_samples first. To discover what's available, use search_samples. For a sample-based composition, compose_scene currently focuses on synth MIDI — this tool is the manual sample path.
INPUTS: sampleId="smp-abc" (required if sampleName not given) OR sampleName="amen" (string, matches filename; first match wins if multiple). At least one of the two is required.
OUTPUTS: success → { changes: { trackId, trackName, sampleId, sampleName }, events: [sample-track:created] }. Failure → { suggestion } pointing at search_samples / import_samples / scene_create as appropriate.`,
  inputSchema: {
    type: 'object',
    properties: {
      sampleId: { type: 'string', description: 'Library sample id (exact). Preferred when known.' },
      sampleName: { type: 'string', description: 'Filename substring to resolve to an id via search.' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const sampleId = typeof params.sampleId === 'string' ? params.sampleId : '';
    const sampleName = typeof params.sampleName === 'string' ? params.sampleName : '';

    if (!sampleId && !sampleName) {
      return {
        success: false,
        action: 'add_sample_track',
        message: 'add_sample_track requires either sampleId or sampleName',
        error: 'missing selector',
        suggestion: 'Pass sampleId="smp-..." (exact) or sampleName="amen" (keyword match via search_samples).',
      };
    }

    const sceneCheck = requireActiveScene('add_sample_track');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const library = getSampleLibraryService();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let sample: any = null;

    if (sampleId) {
      sample = library.getSampleById(sampleId);
      if (!sample) {
        return {
          success: false,
          action: 'add_sample_track',
          message: `Sample not found: id='${sampleId}'`,
          error: 'Sample not found',
          suggestion:
            'Use search_samples to find valid ids, or import_samples to add the file to the library first.',
          remediation: mkRemediation('sample_not_found', {
            reason: `No sample matched id '${sampleId}' in the library.`,
            fix: 'Search the sample library for a valid id or import the source file first.',
            cli: `sas sample search`,
            mcp: { tool: 'search_samples', args: {} },
          }),
        };
      }
    } else {
      // Resolve by name via search
      const matches = library.getFilteredSamples({ searchQuery: sampleName } as never);
      if (matches.length === 0) {
        return {
          success: false,
          action: 'add_sample_track',
          message: `No sample matches name: '${sampleName}'`,
          error: 'No match',
          suggestion:
            'Try search_samples with broader filters, or call import_samples to add the file to the library.',
        };
      }
      sample = matches[0];
    }

    try {
      // Resolve scene DB UUID — addSampleTrackWithAutoFit needs the
      // loop_sections.id to look up length_bars.
      const dbSceneId = dbSceneIdFromAnyId(sceneCheck.sceneId, sceneCheck.project.id);
      if (!dbSceneId) {
        return {
          success: false,
          action: 'add_sample_track',
          message: 'Active scene is not linked to a database row',
          error: 'Could not resolve engine sceneId to DB UUID via engine_item_id mapping',
        };
      }

      const displayName = (sample.filename as string)
        ?? path.basename((sample.filePath as string) ?? 'sample');

      const { addSampleTrackWithAutoFit } = await import('../services/sample-track-add-service');
      const result = await addSampleTrackWithAutoFit({
        projectId: sceneCheck.project.id,
        sceneId: dbSceneId,
        sampleId: sample.id as string,
        displayName,
      });
      const trackName = result.track.displayName;
      const trackId = result.track.id;
      // The ATTACHED sample — a fit produces a new library row, so this is
      // what actually plays. `originalSampleId` keeps the agent's requested
      // id addressable for follow-up calls.
      const sampleIdResolved = result.attachedSample.id;
      const sampleNameResolved = (sample.filename as string) ?? trackName;

      return {
        success: true,
        action: 'add_sample_track',
        message: `Added sample track '${trackName}' to scene (${result.operation})`,
        changes: {
          trackId,
          trackName,
          sampleId: sampleIdResolved,
          originalSampleId: sample.id as string,
          sampleName: sampleNameResolved,
          operation: result.operation,
        },
        events: [
          makeDomainEvent('sample-track:created', {
            trackId,
            sampleId: sampleIdResolved,
          }),
        ],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'add_sample_track',
        message: 'Failed to create sample track',
        error: msg,
        suggestion: 'Check the active scene still exists (scene_get_all) and retry.',
      };
    }
  },
};

// =============================================================================
// fit_sample_to_scene
// =============================================================================

export const fit_sample_to_scene: ToolDefinition = {
  name: 'fit_sample_to_scene',
  cli: {
    command: 'sample fit',
    examples: [
      'sas sample fit --sample-id <sampleId> --scene-id Verse',
      'sas run fit_sample_to_scene -p sampleId=<sampleId> -p sceneId=Verse',
    ],
  },
  description: `Fit a library sample to a scene's loop length and tempo. Time-stretches the sample to the project BPM, then chops or loop-stitches the result to exactly the scene's bar count (2, 4, 8, or 16). Returns the fitted sample as a new library entry — it is NOT automatically added to the scene.

WHEN TO USE: User wants a sample to "fit the scene", "match the loop length", "be the right length", or before calling add_sample_track when sample.duration_bars doesn't match scene.barLength. Idempotent — repeated calls reuse the cached fit.
WHEN NOT TO USE: To put a sample in a scene without bar-fitting (already the right length), use add_sample_track directly. To change the scene's bar length, use scene_set_bars. To change project tempo, use dsl_set_tempo.
INPUTS: sampleId="smp-abc" (required if sampleName not given) OR sampleName="amen" (filename keyword), sceneId="Verse" (required, name/engine id/DB UUID).
OUTPUTS: success → { changes: { fittedSampleId, fittedSampleName, originalSampleId, sceneBars, projectBpm, operation } } where operation is one of {passthrough, chop, loop-stitch, stretch+passthrough, stretch+chop, stretch+loop-stitch}. Failure → { error, suggestion }.`,
  inputSchema: {
    type: 'object',
    properties: {
      sampleId: { type: 'string', description: 'Library sample id (exact). Preferred when known.' },
      sampleName: { type: 'string', description: 'Filename substring to resolve to an id via search.' },
      sceneId: { type: 'string', description: 'Scene selector — name, engine sceneId, or DB UUID' },
    },
    required: ['sceneId'],
  },
  async handler(params): Promise<OperationResult> {
    const sampleId = typeof params.sampleId === 'string' ? params.sampleId : '';
    const sampleName = typeof params.sampleName === 'string' ? params.sampleName : '';
    const sceneSelector = params.sceneId as string;

    if (!sampleId && !sampleName) {
      return {
        success: false,
        action: 'fit_sample_to_scene',
        message: 'fit_sample_to_scene requires either sampleId or sampleName',
        error: 'missing selector',
        suggestion: 'Pass sampleId="smp-..." (exact) or sampleName="amen" (keyword match via search_samples).',
      };
    }

    const projectCheck = requireProject('fit_sample_to_scene');
    if (!projectCheck.ok) return projectCheck.errorResult;

    // Resolve scene
    const sceneCheck = await findSceneBySelector(sceneSelector, 'fit_sample_to_scene');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const project = projectBindingService.getCurrentProject();
    if (!project?.id) {
      return {
        success: false,
        action: 'fit_sample_to_scene',
        message: 'No project bound',
        error: 'No active project after sceneCheck — project unbound mid-call?',
      };
    }

    const dbSceneId = dbSceneIdFromAnyId(sceneCheck.sceneId, project.id);
    if (!dbSceneId) {
      return {
        success: false,
        action: 'fit_sample_to_scene',
        message: `Scene '${sceneCheck.sceneName}' is not linked to a database row`,
        error: 'Could not resolve engine sceneId to DB UUID via engine_item_id mapping',
      };
    }

    const barsResult = getSceneBars(dbSceneId);
    if (!barsResult.success || barsResult.bars === undefined) {
      return {
        success: false,
        action: 'fit_sample_to_scene',
        message: `Failed to read bars for '${sceneCheck.sceneName}'`,
        error: barsResult.error ?? 'Unknown error',
      };
    }
    const sceneBars = barsResult.bars;
    if (!ALLOWED_SCENE_BARS.includes(sceneBars)) {
      return {
        success: false,
        action: 'fit_sample_to_scene',
        message: `Scene has unsupported barLength=${sceneBars}`,
        error: `Bar length must be one of ${ALLOWED_SCENE_BARS.join(', ')}`,
        suggestion: 'Call scene_set_bars to normalize the scene before fitting.',
      };
    }

    // Resolve sample
    const library = getSampleLibraryService();
    let originalSample: DbSample | null = null;
    if (sampleId) {
      originalSample = library.getSampleById(sampleId);
      if (!originalSample) {
        return {
          success: false,
          action: 'fit_sample_to_scene',
          message: `Sample not found: id='${sampleId}'`,
          error: 'Sample not found',
          suggestion: 'Use search_samples to find valid ids, or import_samples to add the file to the library first.',
          remediation: mkRemediation('sample_not_found', {
            reason: `No sample matched id '${sampleId}' in the library.`,
            fix: 'Search the sample library for a valid id or import the source file first.',
            cli: `sas sample search`,
            mcp: { tool: 'search_samples', args: {} },
          }),
        };
      }
    } else {
      const matches = library.getFilteredSamples({ searchQuery: sampleName } as never);
      if (matches.length === 0) {
        return {
          success: false,
          action: 'fit_sample_to_scene',
          message: `No sample matches name: '${sampleName}'`,
          error: 'No match',
          suggestion: 'Try search_samples with broader filters, or call import_samples first.',
        };
      }
      originalSample = matches[0];
    }

    if (originalSample.bpm == null) {
      return {
        success: false,
        action: 'fit_sample_to_scene',
        message: `Sample '${originalSample.filename}' has no BPM metadata — cannot fit to bars`,
        error: 'sample.bpm is null',
        suggestion: 'Re-import the sample with BPM tagged, or use a different sample.',
      };
    }

    // Get project tempo
    const engine = await getSharedEngine();
    const bpmResult = await engine.transportGetBPM();
    if (!bpmResult.ok || typeof bpmResult.data !== 'number') {
      return {
        success: false,
        action: 'fit_sample_to_scene',
        message: 'Failed to read project BPM',
        error: bpmResult.error ?? 'transportGetBPM returned no data',
        suggestion: 'Check that the audio engine is reachable.',
      };
    }
    const projectBpm = bpmResult.data;

    // Fit
    const fitResult = await fitSampleToBars(
      originalSample,
      projectBpm,
      sceneBars as 2 | 4 | 8,
    );
    if (!fitResult.success || !fitResult.sample) {
      return {
        success: false,
        action: 'fit_sample_to_scene',
        message: `Fit failed for '${originalSample.filename}'`,
        error: fitResult.error ?? 'Unknown error',
      };
    }

    const fitted = fitResult.sample;
    return {
      success: true,
      action: 'fit_sample_to_scene',
      message: `Fitted '${originalSample.filename}' to ${sceneBars} bars @ ${projectBpm} BPM (${fitResult.operation})`,
      changes: {
        fittedSampleId: fitted.id,
        fittedSampleName: fitted.filename,
        originalSampleId: originalSample.id,
        sceneId: sceneCheck.sceneId,
        sceneName: sceneCheck.sceneName,
        sceneBars,
        projectBpm,
        operation: fitResult.operation,
      },
    };
  },
};

// -----------------------------------------------------------------------------
// edit_sample
// -----------------------------------------------------------------------------

export const edit_sample: ToolDefinition = {
  name: 'edit_sample',
  deferLoading: true,
  cli: {
    command: 'samples edit',
    examples: [
      'sas run edit_sample --json-body \'{"sampleId":"<uuid>","operations":[{"tool":"trim","params":{"start":0.5,"end":4}}]}\'',
      'sas run edit_sample --json-body \'{"sampleName":"kick_loop","operations":[{"tool":"normalize"},{"tool":"gain","params":{"db":-3}}]}\'',
    ],
  },
  description: `Apply a chain of audio operations to a library sample and register the result as a new library sample. The original is preserved.

WHEN TO USE: User asks "trim the first half-second off this kick", "normalize the bass loop", "pitch-shift this sample down a fifth", "make a louder version of X". One-shot edits that should add a new entry to the sample library.
WHEN NOT TO USE: To time-stretch a sample to fit a scene's bar count, use fit_sample_to_scene (that path also chops/loop-stitches and caches by content hash). For file-in/file-out processing without registering the result in the library, use process_audio. To preview a sample, use the loops plugin's audition affordance.
INPUTS: sampleId="<uuid>" (mutually exclusive with sampleName). sampleName="kick_loop" (keyword match on filename — uses first hit). operations=[{tool:"trim",params:{start:0.5,end:4}}, {tool:"normalize"}] (required, at least one). newName="kick_loop_short.wav" (optional override; default appends "-edit.wav" to the original).
Supported ops: normalize, compress, eq, reverb, pitch-shift, time-stretch, filter, gain, limit, trim (seconds-based). Each runs as a separate sas-audio-tool subprocess; output of each feeds the next.
OUTPUTS: success → { changes: { originalSampleId, newSampleId, newSampleName, opsApplied, bpm, durationSeconds }, events: [sample:imported] }. Failure → typed remediation pointing at search_samples / process_audio.`,
  inputSchema: {
    type: 'object',
    properties: {
      sampleId: { type: 'string', description: 'UUID of the library sample.' },
      sampleName: { type: 'string', description: 'Filename keyword (first match wins).' },
      operations: {
        type: 'array',
        description: 'Ordered list of operations to apply to the sample.',
        items: {
          type: 'object',
          properties: {
            tool: { type: 'string' },
            params: { type: 'object' },
          },
          required: ['tool'],
        },
      },
      newName: { type: 'string', description: 'Optional name for the resulting sample.' },
    },
    required: ['operations'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = requireProject('edit_sample');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const sampleIdParam = params.sampleId as string | undefined;
    const sampleNameParam = params.sampleName as string | undefined;
    const operations = params.operations as unknown;
    const newName = (params.newName as string | undefined)?.trim();

    if (!sampleIdParam && !sampleNameParam) {
      return {
        success: false,
        action: 'edit_sample',
        message: 'edit_sample requires either sampleId or sampleName',
        error: 'missing_selector',
        remediation: mkRemediation('unsupported_value', {
          fix: 'Pass sampleId="<uuid>" or sampleName="<keyword>". Use search_samples to find ids.',
        }),
        suggestion: 'Pass sampleId or sampleName. Use search_samples to find ids.',
      };
    }
    if (!Array.isArray(operations) || operations.length === 0) {
      return {
        success: false,
        action: 'edit_sample',
        message: 'edit_sample requires a non-empty operations array',
        error: 'missing_operations',
        remediation: mkRemediation('unsupported_value', {
          fix: 'Pass operations=[{tool:"normalize"}, ...]. See process_audio for supported tools.',
        }),
        suggestion: 'Pass operations=[{tool:"normalize"}, ...].',
      };
    }

    const libService = getSampleLibraryService();
    let sample: DbSample | null = null;
    if (sampleIdParam) {
      sample = libService.getSampleById(sampleIdParam);
    } else if (sampleNameParam) {
      const matches = libService.getFilteredSamples({ searchQuery: sampleNameParam });
      sample = matches.length > 0 ? matches[0] : null;
    }
    if (!sample) {
      return {
        success: false,
        action: 'edit_sample',
        message: `Sample not found: ${sampleIdParam ?? sampleNameParam}`,
        error: 'sample_not_found',
        remediation: mkRemediation('unsupported_value', {
          fix: 'Use search_samples to find valid ids, or import_samples to add the file first.',
        }),
        suggestion: 'Use search_samples to find valid ids, or import_samples first.',
      };
    }
    const sourcePath = (sample as DbSampleShape).filePath ?? (sample as DbSampleShape).file_path ?? '';
    if (!sourcePath) {
      return {
        success: false,
        action: 'edit_sample',
        message: `Sample ${sample.id} has no file path on disk`,
        error: 'missing_file_path',
        suggestion: 'The library entry is broken. Re-import the source file.',
      };
    }

    // Reuse process_audio's handler so we benefit from its chain semantics,
    // temp-dir management, and intermediate cleanup. Avoids duplicating the
    // op-dispatch loop.
    const tmpOutDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-edit-sample-'));
    let processResult: OperationResult;
    try {
      const { process_audio } = await import('./audio-bridge-tools');
      processResult = await process_audio.handler({
        inputPath: sourcePath,
        operations,
      });
    } catch (err) {
      await fs.rm(tmpOutDir, { recursive: true, force: true }).catch(() => {});
      return {
        success: false,
        action: 'edit_sample',
        message: `process_audio threw: ${err instanceof Error ? err.message : String(err)}`,
        error: 'process_audio_error',
      };
    }
    if (!processResult.success) {
      await fs.rm(tmpOutDir, { recursive: true, force: true }).catch(() => {});
      return {
        success: false,
        action: 'edit_sample',
        message: `edit_sample: ${processResult.message ?? 'process_audio failed'}`,
        error: processResult.error ?? 'process_audio_failed',
        suggestion: processResult.suggestion,
      };
    }
    const processedPath = (processResult.changes as { outputPath?: string } | undefined)?.outputPath;
    const opsApplied =
      (processResult.changes as { opsApplied?: string[] } | undefined)?.opsApplied ?? [];
    if (!processedPath) {
      return {
        success: false,
        action: 'edit_sample',
        message: 'edit_sample: process_audio did not return an outputPath',
        error: 'missing_output_path',
      };
    }

    // Hand the processed file to SampleIngestionService — it will compute
    // md5, dedupe, copy into ~/sas-app/samples/, re-detect BPM/duration,
    // and create the DB row. importSingleFile returns null when the md5
    // collides with an existing sample (unlikely for a trimmed/processed
    // file, but we handle it).
    const ingestion = getSampleIngestionService();
    let imported: DbSample | null;
    try {
      // Override the filename so the new sample's display_name reflects the
      // edit instead of the random temp basename. Pass via metadata.
      const desiredName =
        newName ??
        (() => {
          const base = path.basename(sourcePath, path.extname(sourcePath));
          const ext = path.extname(processedPath); // process_audio produces .wav
          return `${base}-edit${ext}`;
        })();
      imported = await ingestion.importSingleFile(processedPath, {
        category: sample.category ?? undefined,
        tags: sample.tags ?? undefined,
      });
      // ingestion uses the basename of the source path for `filename` — we
      // rename the DB row's display filename if `newName` differs.
      if (imported && desiredName && imported.filename !== desiredName) {
        // The rename was the retired music DB's (D-672): thrown inside the try, so the caught envelope is unchanged.
        throw new LegacyDatabaseRetiredError(`edit_sample: rename ${imported.id}`);
      }
    } catch (err) {
      return {
        success: false,
        action: 'edit_sample',
        message: `Failed to register edited sample: ${err instanceof Error ? err.message : String(err)}`,
        error: 'registration_failed',
      };
    }
    if (!imported) {
      return {
        success: false,
        action: 'edit_sample',
        message: 'edit_sample: importSingleFile returned null (md5 collision or unsupported format)',
        error: 'registration_failed',
        suggestion: 'The processed file may already exist in the library, or the op chain produced an empty file.',
      };
    }

    return {
      success: true,
      action: 'edit_sample',
      message: `Edited sample ${sample.filename} → ${imported.filename} (${opsApplied.join(' → ')})`,
      changes: {
        originalSampleId: sample.id,
        newSampleId: imported.id,
        newSampleName: imported.filename,
        opsApplied,
        bpm: imported.bpm ?? null,
        durationSeconds: imported.durationSeconds ?? null,
      },
      events: [
        makeDomainEvent('sample:imported', { sampleIds: [imported.id] }),
      ],
    };
  },
};

// =============================================================================
// dsl_sample_add — Universal Domain Handle (Phase 1)
// =============================================================================

export const dsl_sample_add: ToolDefinition = {
  name: 'dsl_sample_add',
  cli: {
    command: 'sample add-by-description',
    examples: [
      'sas sample add-by-description --selector "disco kick"',
      'sas run dsl_sample_add -p selector="lo-fi piano" -p targetBpm=85',
    ],
  },
  description: `Add a sample to the active scene by DESCRIPTION ("disco kick", "lo-fi piano") rather than an opaque sampleId. Resolves the selector against the sample library via EntityResolver: category + tag + filename + optional BPM/key fit.

WHEN TO USE: User says "find a disco kick and add it", "add a lo-fi piano sample", "drop in an 808 around 90 bpm". The tool finds the best matching sample in the library and adds it to the active scene in one shot.
WHEN NOT TO USE: When the caller already has the exact sampleId, use add_sample_track (id-based, faster, no resolver overhead). To import a new file from disk, import_samples comes first. To browse without adding, use search_samples.
INPUTS: selector="disco kick" (required — natural-language description). targetBpm=120 (optional, ±2 BPM tolerance, biases scoring toward tempo-matched samples). targetKey="C" (optional, tonic match boosts samples in the same key).
OUTPUTS: success → { changes: { trackId, trackName, sampleId, sampleName } }. Failure → 'no_project_bound', 'no_active_scene', 'sample_not_found', 'sample_lib_not_indexed', or 'clarification_needed' (when multiple samples are equally good matches — payload includes the candidate list with filename + category + bpm + key per option).`,
  inputSchema: {
    type: 'object',
    properties: {
      selector: {
        type: 'string',
        description:
          'Natural-language sample description ("disco kick", "lo-fi piano", "vocal chop").',
      },
      targetBpm: {
        type: 'number',
        description:
          'Optional BPM hint — samples within ±2 BPM get a scoring bonus. Pass the active scene\'s BPM when known.',
      },
      targetKey: {
        type: 'string',
        description:
          'Optional key hint (tonic only, e.g. "C", "F#"). Samples with a matching keyTonic get a scoring bonus.',
      },
    },
    required: ['selector'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string', description: 'DB id of the new sample track row' },
      trackName: { type: 'string', description: 'Display name of the new sample track' },
      sampleId: { type: 'string', description: 'Library sample id that was resolved' },
      sampleName: { type: 'string', description: 'Filename of the resolved sample' },
    },
    required: ['trackId', 'sampleId'],
  },
  scope: 'scene',
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_sample_add';
    const selector = String(params.selector ?? '').trim();
    const targetBpm =
      typeof params.targetBpm === 'number' && Number.isFinite(params.targetBpm)
        ? params.targetBpm
        : undefined;
    const targetKey =
      typeof params.targetKey === 'string' && params.targetKey.trim().length > 0
        ? params.targetKey.trim()
        : undefined;

    if (!selector) {
      const base = mkRemediation('validation_failed', {
        reason: '`selector` is required (e.g. "disco kick").',
      });
      return {
        success: false,
        action,
        message: '`selector` is required',
        error: 'Invalid input',
        remediation: base,
      };
    }

    const sceneGate = requireActiveScene(action);
    if (!sceneGate.ok) return sceneGate.errorResult;

    const sampleGate = await findSampleBySelector(selector, action, {
      targetBpm,
      targetKey,
    });
    if (!sampleGate.ok) return sampleGate.errorResult;

    try {
      const library = getSampleLibraryService();
      const track = library.createSampleTrack({
        projectId: sceneGate.project.id,
        sceneId: sceneGate.sceneId,
        sampleId: sampleGate.sampleId,
        displayName: sampleGate.sampleFilename,
      });

      return {
        success: true,
        action,
        message: `Added '${sampleGate.sampleFilename}' to active scene`,
        changes: {
          trackId: track.id,
          trackName: track.displayName,
          sampleId: sampleGate.sampleId,
          sampleName: sampleGate.sampleFilename,
        },
        events: [
          makeDomainEvent('sample-track:created', {
            trackId: track.id,
            sampleId: sampleGate.sampleId,
          }),
        ],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action,
        message: 'Failed to create sample track',
        error: msg,
        suggestion: 'Check the active scene still exists (scene_get_all) and retry.',
      };
    }
  },
};


// -----------------------------------------------------------------------------
// sample_preview / sample_preview_stop — agent-triggered audition on the
// output (host previewSample/stopPreview parity). The dedicated preview
// player: no track or clip is created, loop-b is untouched, and starts
// quantize to loop-a's next bar when it is playing (same rules as clicking
// ▶ on a library row).
// -----------------------------------------------------------------------------

export const sample_preview: ToolDefinition = {
  name: 'sample_preview',
  deferLoading: true,
  cli: {
    command: 'samples preview',
    examples: [
      'sas run sample_preview -p sample="lo-fi kick"',
      'sas run sample_preview -p path=/Users/me/loops/break.wav',
    ],
  },
  description: `Play a sample aloud for the USER on the audio output — "play me that kick", "let me hear a few options". Nothing is added to the project; playback loops until sample_preview_stop, a new preview supersedes it, or the user previews from a panel.

WHEN TO USE: Auditioning candidates before committing — pair with search_samples ("play me 3 kick options" = search → preview → ask_user → preview next → dsl_sample_add the winner).
WHEN NOT TO USE: To place a sample in the scene use dsl_sample_add. For rendered scene audio use play_scene / sas_render_preview. You cannot hear this yourself — sas_audition is your analysis path.
INPUTS: sample="lo-fi kick" (library selector — filename/category/tags, BPM/key aware) OR path="/abs/file.wav" (explicit file). Exactly one required.
OUTPUTS: success → { changes: { filename, path, quantized } } (quantized=true when the start is deferred to loop-a's next bar). Failure → clarification (ambiguous selector) / remediation (not found, missing file, engine failure).`,
  inputSchema: {
    type: 'object',
    properties: {
      sample: {
        type: 'string',
        description: 'Sample-library selector (filename, category words, tags — e.g. "808 sub", "lo-fi kick").',
      },
      path: {
        type: 'string',
        description: 'Explicit audio file path (alternative to sample=). Tilde is expanded.',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'sample_preview';
    const selector = typeof params.sample === 'string' ? params.sample.trim() : '';
    const rawPath = typeof params.path === 'string' ? params.path.trim() : '';
    if ((selector === '') === (rawPath === '')) {
      return {
        success: false,
        action,
        message: 'Pass exactly one of sample= (library selector) or path= (explicit file)',
        error: 'need sample XOR path',
        suggestion: 'e.g. sample="lo-fi kick" — or path=/abs/file.wav for a file outside the library.',
      };
    }

    let filePath: string;
    let filename: string;
    if (selector) {
      const gate = await findSampleBySelector(selector, action);
      if (!gate.ok) return gate.errorResult;
      const all = getSampleLibraryService().getAllSamples() as unknown as DbSampleShape[];
      const rec = all.find((s) => s.id === gate.sampleId);
      const p = rec?.filePath ?? rec?.file_path ?? '';
      if (!p) {
        const remediation = mkRemediation('sample_not_found', {
          reason: `Library entry "${gate.sampleFilename}" has no file path on record.`,
          fix: 'Re-index the library (library_sync) and retry.',
        });
        return {
          success: false,
          action,
          message: 'Sample file path missing',
          error: 'no file path',
          suggestion: remediationToSuggestion(remediation),
          remediation,
        };
      }
      filePath = p;
      filename = gate.sampleFilename;
    } else {
      filePath = rawPath.startsWith('~/') || rawPath === '~'
        ? path.join(os.homedir(), rawPath.slice(1))
        : rawPath;
      filename = path.basename(filePath);
    }
    try {
      await fs.access(filePath);
    } catch {
      const remediation = mkRemediation('fs_path_invalid', {
        reason: `No audio file at ${filePath}.`,
        fix: 'Check the path (or use a sample= library selector).',
      });
      return {
        success: false,
        action,
        message: `File not found: ${filePath}`,
        error: 'file not found',
        suggestion: remediationToSuggestion(remediation),
        remediation,
      };
    }

    // Same start sequence as PluginHost.previewSample (samples mixin is the
    // twin): supersede a pending quantized start, stop the current preview,
    // load, then start now or on loop-a's next bar boundary.
    const engine = await getSharedEngine();
    const { cancelPendingPreviewStart, deferPreviewStart, secondsUntilNextBoundary } =
      await import('../services/preview-quantize');
    cancelPendingPreviewStart();
    await engine.previewStopAndReset();
    const loadResult = await engine.previewLoadFile(filePath);
    // S-512 (D-384): the core refuses a file over its player cap by name; say so plainly (not an engine fault).
    if (previewTooLong(loadResult)) {
      const remediation = mkRemediation('unsupported_value', {
        reason: PREVIEW_TOO_LONG_MESSAGE,
        fix: 'Preview a shorter sample, or add this one to the scene (dsl_sample_add) to hear it there.',
        retryable: false,
      });
      return {
        success: false,
        action,
        message: PREVIEW_TOO_LONG_MESSAGE,
        error: FILE_TOO_LONG_FOR_PREVIEW,
        suggestion: remediationToSuggestion(remediation),
        remediation,
      };
    }
    if (!loadResult.ok || !loadResult.data?.success) {
      const remediation = mkRemediation('engine_unreachable', {
        reason: `The engine could not load the preview file: ${loadResult.error ?? 'unknown'}`,
      });
      return {
        success: false,
        action,
        message: 'Preview load failed',
        error: loadResult.error ?? 'preview load failed',
        suggestion: remediationToSuggestion(remediation),
        remediation,
      };
    }

    let delaySeconds = 0;
    try {
      const deckState = await engine.deckGetState('loop-a');
      if (deckState.ok && deckState.data) {
        delaySeconds = secondsUntilNextBoundary(deckState.data.state);
      }
    } catch {
      // clock query is best-effort — play immediately
    }
    if (delaySeconds > 0) {
      // S-333: the caller has returned by the boundary — a refused start is reported there, never dropped.
      const { reportDeferredPreviewStart } = await import('../services/preview-start-refusal');
      deferPreviewStart(
        delaySeconds,
        async () => {
          reportDeferredPreviewStart(await engine.previewPlay());
        },
        (err: unknown) => console.warn('[sample_preview] deferred preview start failed:', err),
      );
    } else {
      const playResult = await engine.previewPlay();
      if (!playResult.ok) {
        // S-333: refused while audio renders / a plugin loads — busy (retry later), not unreachable.
        const remediation =
          playRefusalRemediation(playResult.errorCode) ??
          mkRemediation('engine_unreachable', {
            reason: `Preview playback failed: ${playResult.error ?? 'unknown'}`,
          });
        return {
          success: false,
          action,
          message: 'Preview play failed',
          error: playResult.errorCode ?? playResult.error ?? 'preview play failed',
          suggestion: remediationToSuggestion(remediation),
          remediation,
        };
      }
    }

    return {
      success: true,
      action,
      message:
        `Previewing "${filename}"` +
        (delaySeconds > 0 ? ` (starting on loop-a's next bar)` : ''),
      changes: { filename, path: filePath, quantized: delaySeconds > 0 },
      nextSteps: [
        {
          description: 'Add it to the active scene',
          cli: `sas run dsl_sample_add -p sample="${filename}"`,
          mcp: { tool: 'dsl_sample_add', args: { sample: filename } },
          priority: 'primary',
        },
        {
          description: 'Stop the preview',
          cli: 'sas run sample_preview_stop',
          mcp: { tool: 'sample_preview_stop', args: {} },
          priority: 'secondary',
        },
      ],
    };
  },
};

export const sample_preview_stop: ToolDefinition = {
  name: 'sample_preview_stop',
  deferLoading: true,
  cli: {
    command: 'samples preview-stop',
    examples: ['sas run sample_preview_stop'],
  },
  description: `Stop the sample preview started by sample_preview (also cancels a bar-quantized start that has not fired yet). Safe no-op when nothing is previewing.

WHEN TO USE: The user says "stop", "that's enough", or picks a candidate and the audition should end.
WHEN NOT TO USE: To stop SCENE playback use dsl_stop / deck_stop — this only silences the preview player.
INPUTS: none.
OUTPUTS: always success → { changes: { stopped: true } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const { cancelPendingPreviewStart } = await import('../services/preview-quantize');
    cancelPendingPreviewStart();
    try {
      const engine = await getSharedEngine();
      await engine.previewStopAndReset();
    } catch {
      // stop is best-effort — never fail a stop
    }
    return {
      success: true,
      action: 'sample_preview_stop',
      message: 'Preview stopped',
      changes: { stopped: true },
    };
  },
};

export const sampleTools: ToolDefinition[] = [
  search_samples,
  import_samples,
  add_sample_track,
  dsl_sample_add,
  fit_sample_to_scene,
  edit_sample,
  sample_preview,
  sample_preview_stop,
];
